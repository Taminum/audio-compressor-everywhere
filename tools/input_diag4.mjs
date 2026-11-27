/* Диагностика №4: скриншоты до/после реального клика + лог событий. */
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(ROOT, 'userscript', 'audio-compressor.user.js');
const PAGE = 'http://localhost:8000/testpage.html';
const PORT = 9228;

const CHROME_CANDIDATES = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
];
const chromeBin = CHROME_CANDIDATES.find(p => fs.existsSync(p));

const source = fs.readFileSync(SCRIPT, 'utf8');
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-diag4-'));
const proc = spawn(
  chromeBin,
  [
    `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${profile}`,
    '--no-first-run', '--no-default-browser-check', '--mute-audio',
    '--autoplay-policy=no-user-gesture-required',
    `--window-size=1280,800`,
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

  const SH = "document.getElementById('ac-everywhere-ui').shadowRoot";
  const evLog = `(() => {
    window.__ev = window.__ev || [];
    return window.__ev;
  })()`;

  await send('Page.enable');
  await send('Runtime.enable');
  await send('Page.addScriptToEvaluateOnNewDocument', { source });
  await send('Page.reload');
  await sleep(2500);

  // логгер всех pointer/mouse/click
  await send('Runtime.evaluate', { expression: `(() => {
    window.__ev = [];
    for (const t of ['pointerdown','mousedown','pointerup','mouseup','click']) {
      document.addEventListener(t, e => {
        const p = e.composedPath();
        window.__ev.push(t + ':' + (p[0].id || p[0].tagName || '?'));
      }, true);
    }
    return 1;
  })()`, returnByValue: true });

  await send('Runtime.evaluate', { expression: `window.__acTogglePanel()` });
  await sleep(300);

  const rectOf = sel => send('Runtime.evaluate', {
    expression: `(() => {
      const el = (${SH}).querySelector('${sel}');
      const r = el.getBoundingClientRect();
      return JSON.stringify({ x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height });
    })()`,
    returnByValue: true,
  }).then(r => JSON.parse(r.result.value));

  const shot = async name => {
    const r = await send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(ROOT, 'tools', name), Buffer.from(r.data, 'base64'));
    console.log('скриншот:', name);
  };

  const p = await rectOf('#close');
  console.log('close центр:', JSON.stringify(p));
  const vis = await send('Runtime.evaluate', {
    expression: `JSON.stringify({
      panelRect: (() => { const r = (${SH}).querySelector('#panel').getBoundingClientRect(); return [r.x, r.y, r.width, r.height]; })(),
      gearRect: (() => { const r = (${SH}).querySelector('#gear').getBoundingClientRect(); return [r.x, r.y, r.width, r.height]; })(),
      topAtClose: (() => { const el = document.elementFromPoint(${p.x}, ${p.y}); return el ? (el.id || el.tagName) : 'null'; })(),
      topAtMaster: (() => { const r = (${SH}).querySelector('#master').getBoundingClientRect(); const el = document.elementFromPoint(r.x + r.width/2, r.y + r.height/2); return el ? (el.id || el.tagName) : 'null'; })(),
    })`,
    returnByValue: true,
  });
  console.log('геометрия/попадание:', vis.result.value);

  await shot('diag_before.png');
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: p.x, y: p.y, button: 'left', clickCount: 1 });
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: p.x, y: p.y, button: 'left', clickCount: 1 });
  await sleep(400);
  await shot('diag_after.png');

  const ev = await send('Runtime.evaluate', { expression: `JSON.stringify(${evLog})`, returnByValue: true });
  console.log('события:', ev.result.value);
  const hidden = await send('Runtime.evaluate', { expression: `(${SH}).querySelector('#panel').hidden`, returnByValue: true });
  console.log('panel.hidden после клика:', hidden.result.value);
} finally {
  proc.kill();
  try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 3 }); } catch {}
}
