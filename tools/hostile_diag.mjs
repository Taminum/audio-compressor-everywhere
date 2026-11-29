/* Зонд враждебной страницы: сколько хостов, кто видим, куда попадает клик. */
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(ROOT, 'dist', 'userscript', 'audio-compressor.user.js');
const PAGE = 'http://localhost:8000/hostile.html';
const PORT = 9241;

const source = fs.readFileSync(SCRIPT, 'utf8');
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-hdiag-'));
const proc = spawn(
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  ['--remote-debugging-port=9241', `--user-data-dir=${profile}`, '--no-first-run', '--mute-audio',
   '--autoplay-policy=no-user-gesture-required', '--window-size=1280,900', PAGE],
  { stdio: 'ignore' },
);

try {
  let page = null;
  for (let i = 0; i < 40; i++) {
    await sleep(500);
    try {
      const t = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
      page = t.find(x => x.type === 'page' && x.url.includes('hostile'));
      if (page) break;
    } catch {}
  }
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise(r => (ws.onopen = r));
  let mid = 0;
  const pend = new Map();
  ws.onmessage = ev => {
    const m = JSON.parse(ev.data);
    if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); }
  };
  const send = (m, p = {}) =>
    new Promise(res => { const i = ++mid; pend.set(i, res); ws.send(JSON.stringify({ id: i, method: m, params: p })); });

  await send('Runtime.enable');
  await send('Page.enable');
  await send('Page.addScriptToEvaluateOnNewDocument', { source });
  await send('Page.reload');
  await sleep(2500);

  const evl = async expr => {
    const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true });
    const inner = r.result && r.result.result;
    return inner ? inner.value : JSON.stringify(r);
  };

  console.log('hosts:', await evl(`document.querySelectorAll('#ac-everywhere-ui').length`));
  console.log('mountCalled:', await evl(`!!window.__acMountCalled`));

  await evl(`window.__acTogglePanel(); 1`);
  await sleep(300);

  console.log(await evl(`JSON.stringify((() => {
    const hosts = [...document.querySelectorAll('#ac-everywhere-ui')];
    return hosts.map(h => {
      const sr = h.shadowRoot;
      const panel = sr && sr.querySelector('#panel');
      const master = sr && sr.querySelector('#master');
      const pr = panel && panel.getBoundingClientRect();
      const mr = master && master.getBoundingClientRect();
      return { panelHidden: panel ? panel.hidden : 'no-panel', masterAria: master ? master.getAttribute('aria-checked') : '?', panelRect: pr && [Math.round(pr.x), Math.round(pr.y), Math.round(pr.width), Math.round(pr.height)], masterRect: mr && [Math.round(mr.x), Math.round(mr.y)] };
    });
  })())`));

  // серия реальных кликов по master с печатью состояния после каждого
  for (let i = 0; i < 10; i++) {
    const c = JSON.parse(await evl(`JSON.stringify((() => {
      const r = document.getElementById('ac-everywhere-ui').shadowRoot.querySelector('#master').getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    })())`));
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: c.x, y: c.y });
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: c.x, y: c.y, button: 'left', clickCount: 1 });
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: c.x, y: c.y, button: 'left', clickCount: 1 });
    await sleep(250);
    const st = await evl(`JSON.stringify({
      aria: document.getElementById('ac-everywhere-ui').shadowRoot.querySelector('#master').getAttribute('aria-checked'),
      status: document.getElementById('ac-everywhere-ui').shadowRoot.querySelector('#statusText').textContent,
    })`);
    console.log(`клик ${i + 1} @(${Math.round(c.x)},${Math.round(c.y)}):`, st);
  }
} finally {
  proc.kill();
  try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 3 }); } catch {}
}
