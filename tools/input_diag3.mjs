/* Диагностика №3: userscript в ИЗОЛИРОВАННОМ МИРЕ (как песочница Violentmonkey)
   + реальные клики. Если тумблер здесь мёртв — баг воспроизведён. */
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(ROOT, 'userscript', 'audio-compressor.user.js');
const PAGE = 'http://localhost:8000/testpage.html';
const PORT = 9227;

const CHROME_CANDIDATES = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
];
const chromeBin = CHROME_CANDIDATES.find(p => fs.existsSync(p));

const source = fs.readFileSync(SCRIPT, 'utf8');
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-diag3-'));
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
  await sleep(1000); // даём странице догрузиться без userscript

  // изолированный мир — как песочница VM
  const { contextId } = await send('Page.createIsolatedWorld', {
    frameId: page.frameId || (await send('Page.getFrameTree')).frameTree.frame.id,
    worldName: 'vm-sandbox-sim',
    grantUniversalAccess: true,
  });

  const r = await send('Runtime.evaluate', {
    expression: source,
    contextId,
    returnByValue: false,
  });
  if (r.exceptionDetails) {
    console.log('EXCEPTION в изолированном мире:', r.exceptionDetails.text, r.exceptionDetails.exception?.description || '');
  }
  await sleep(1500);

  const SH = "document.getElementById('ac-everywhere-ui') && document.getElementById('ac-everywhere-ui').shadowRoot";
  const ui = await send('Runtime.evaluate', { expression: `!!(${SH})`, returnByValue: true });
  console.log('UI в DOM:', ui.result.value);

  // открыть панель из того же мира (как делает меню VM)
  await send('Runtime.evaluate', {
    expression: `window.__acTogglePanel && window.__acTogglePanel()`,
    contextId,
  });
  await sleep(200);
  const open = await send('Runtime.evaluate', { expression: `!!(${SH}) && !(${SH}).querySelector('#panel').hidden`, returnByValue: true });
  console.log('панель открыта:', open.result.value);

  // счётчик change из ИЗОЛИРОВАННОГО мира
  await send('Runtime.evaluate', {
    expression: `window.__chg = 0; ${SH}.querySelector('#master').addEventListener('change', () => window.__chg++); 1`,
    contextId,
  });

  // координаты из ГЛАВНОГО мира (DOM один и тот же)
  const p = await send('Runtime.evaluate', {
    expression: `(() => {
      const r = ${SH}.querySelector('#master').getBoundingClientRect();
      return JSON.stringify({ x: r.x + r.width / 2, y: r.y + r.height / 2 });
    })()`,
    returnByValue: true,
  }).then(x => JSON.parse(x.result.value));

  // РЕАЛЬНЫЙ клик
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: p.x, y: p.y, button: 'left', clickCount: 1 });
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: p.x, y: p.y, button: 'left', clickCount: 1 });
  await sleep(300);

  const res = await send('Runtime.evaluate', {
    expression: `JSON.stringify({
      checked: (${SH}).querySelector('#master').checked,
      status: (${SH}).querySelector('#statusText').textContent,
      chgFromIsolated: window.__chg,
    })`,
    returnByValue: true,
  });
  console.log('после реального клика:', res.result.value);
} finally {
  proc.kill();
  try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 3 }); } catch {}
}
