/* Диагностика №2: сравнение реального клика по:
   1) обычному чекбоксу на странице (вне shadow),
   2) чекбоксу в моей shadow-панели,
   3) слайдеру в панели.
   Плюс: сколько раз срабатывает change, defaultPrevented на bubble-фазе. */
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(ROOT, 'userscript', 'audio-compressor.user.js');
const PAGE = 'http://localhost:8000/testpage.html';
const PORT = 9226;

const CHROME_CANDIDATES = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
];
const chromeBin = CHROME_CANDIDATES.find(p => fs.existsSync(p));

const source = fs.readFileSync(SCRIPT, 'utf8');
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-diag2-'));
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

  // контрольный чекбокс прямо на странице + счётчики change
  await send('Runtime.evaluate', { expression: `(() => {
    const b = document.createElement('input');
    b.type = 'checkbox'; b.id = 'plain-ctl';
    b.style.cssText = 'position:fixed; left:40px; top:40px; width:30px; height:30px; z-index:2147483647;';
    document.body.appendChild(b);
    window.__changes = { plain: 0, master: 0, slider: 0 };
    b.addEventListener('change', () => window.__changes.plain++);
    const root = document.getElementById('ac-everywhere-ui').shadowRoot;
    root.querySelector('#master').addEventListener('change', () => window.__changes.master++);
    root.querySelector('#p-threshold').addEventListener('input', () => window.__changes.slider++);
    return 'ok';
  })()`, returnByValue: true });

  const rectOf = findExpr => send('Runtime.evaluate', {
    expression: `(() => {
      const el = ${findExpr};
      if (!el) return JSON.stringify({ err: 'not found' });
      const r = el.getBoundingClientRect();
      return JSON.stringify({ x: r.x + r.width / 2, y: r.y + r.height / 2 });
    })()`,
    returnByValue: true,
  }).then(r => JSON.parse(r.result.value));

  const SH = "document.getElementById('ac-everywhere-ui').shadowRoot";
  async function click(findExpr) {
    const p = await rectOf(findExpr);
    if (p.err) throw new Error('не найден: ' + findExpr);
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: p.x, y: p.y, button: 'left', clickCount: 1 });
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: p.x, y: p.y, button: 'left', clickCount: 1 });
    await sleep(200);
  }

  await send('Runtime.evaluate', { expression: `window.__acTogglePanel()` });
  await sleep(200);

  console.log('--- обычный чекбокс на странице ---');
  await click(`document.querySelector('#plain-ctl')`);
  console.log((await send('Runtime.evaluate', { expression: `JSON.stringify({
    checked: document.getElementById('plain-ctl').checked,
    changes: window.__changes,
  })`, returnByValue: true })).result.value);

  console.log('--- master в shadow-панели ---');
  await click(`${SH}.querySelector('#master')`);
  console.log((await send('Runtime.evaluate', { expression: `JSON.stringify({
    checked: ${SH}.querySelector('#master').checked,
    changes: window.__changes,
  })`, returnByValue: true })).result.value);

  console.log('--- слайдер threshold в shadow-панели (клик в 90% дорожки) ---');
  const p2 = await send('Runtime.evaluate', {
    expression: `(() => {
      const r = ${SH}.querySelector('#p-threshold').getBoundingClientRect();
      return JSON.stringify({ x: r.x + r.width * 0.9, y: r.y + r.height / 2 });
    })()`,
    returnByValue: true,
  }).then(r => JSON.parse(r.result.value));
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: p.x, y: p.y, button: 'left', clickCount: 1 });
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: p.x, y: p.y, button: 'left', clickCount: 1 });
  await sleep(250);
  console.log((await send('Runtime.evaluate', { expression: `JSON.stringify({
    value: document.getElementById('ac-everywhere-ui').shadowRoot.querySelector('#p-threshold').value,
    changes: window.__changes,
  })`, returnByValue: true })).result.value);
} finally {
  proc.kill();
  try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 3 }); } catch {}
}
