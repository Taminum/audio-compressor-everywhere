/* Диагностика реального ввода в shadow-панель userscript.
   Запуск: node tools/input_diag.mjs  (нужен http-сервер на :8000 с test/) */
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(ROOT, 'userscript', 'audio-compressor.user.js');
const PAGE = 'http://localhost:8000/testpage.html';
const PORT = 9225;

const CHROME_CANDIDATES = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
];
const chromeBin = CHROME_CANDIDATES.find(p => fs.existsSync(p));

const source = fs.readFileSync(SCRIPT, 'utf8');
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-diag-'));
const proc = spawn(
  chromeBin,
  [
    `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${profile}`,
    '--no-first-run', '--no-default-browser-check', '--mute-audio',
    '--autoplay-policy=no-user-gesture-required', '--disable-gpu',
    PAGE,
  ],
  { stdio: 'ignore' },
);

try {
  let page = null;
  for (let i = 0; i < 60; i++) {
    await sleep(500);
    try {
      const targets = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
      page = targets.find(t => t.type === 'page' && t.url.includes('testpage.html'));
      if (page) break;
    } catch {}
  }
  if (!page) throw new Error('страница не найдена');

  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('ws')); });
  let mid = 0;
  const pending = new Map();
  ws.onmessage = ev => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  };
  const send = (method, params = {}) =>
    new Promise((res, rej) => {
      const i = ++mid;
      pending.set(i, m => (m.error ? rej(new Error(m.error.message)) : res(m.result)));
      ws.send(JSON.stringify({ id: i, method, params }));
    });

  await send('Page.enable');
  await send('Runtime.enable');
  await send('Page.addScriptToEvaluateOnNewDocument', { source });
  await send('Page.reload');
  await sleep(2500);

  // логгер: всё, что видно на document (capture) и внутри shadow
  await send('Runtime.evaluate', { expression: `(() => {
    window.__ev = [];
    const host = document.getElementById('ac-everywhere-ui');
    const root = host.shadowRoot;
    for (const t of ['pointerdown','mousedown','pointerup','mouseup','click']) {
      document.addEventListener(t, e => {
        const p = e.composedPath();
        const inUi = p.some(n => n === host);
        window.__ev.push({ t, first: (p[0].id || p[0].tagName || '?'), inUi, dp: e.defaultPrevented });
      }, true);
      root.addEventListener(t, e => {
        window.__ev.push({ t, first: 'SHADOW:' + (e.target.id || e.target.tagName), dp: e.defaultPrevented });
      }, true);
    }
    return 'loggers ok';
  })()`, returnByValue: true });

  const rectOf = sel => send('Runtime.evaluate', {
    expression: `(() => {
      const el = document.getElementById('ac-everywhere-ui').shadowRoot.querySelector('${sel}');
      const r = el.getBoundingClientRect();
      return JSON.stringify({ x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height });
    })()`,
    returnByValue: true,
  }).then(r => JSON.parse(r.result.value));

  async function click(sel) {
    const p = await rectOf(sel);
    console.log(`клик ${sel} в (${Math.round(p.x)}, ${Math.round(p.y)}) size ${p.w}x${p.h}`);
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y });
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: p.x, y: p.y, button: 'left', clickCount: 1 });
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: p.x, y: p.y, button: 'left', clickCount: 1 });
    await sleep(200);
    const ev = await send('Runtime.evaluate', {
      expression: `JSON.stringify(window.__ev.splice(0))`,
      returnByValue: true,
    });
    console.log('  события:', ev.result.value);
  }

  await send('Runtime.evaluate', { expression: `window.__acTogglePanel()` });
  await sleep(200);
  await click('#master');
  await click('#close');
  await click('#gear');
} finally {
  proc.kill();
  try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 3 }); } catch {}
}
