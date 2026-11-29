/* Разовый зонд: поймать исключение монтирования новой панели. */
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(ROOT, 'dist', 'userscript', 'audio-compressor.user.js');
const PAGE = 'http://localhost:8000/testpage.html';
const PORT = 9240;

const source = fs.readFileSync(SCRIPT, 'utf8');
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-debug-'));
const proc = spawn(
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  ['--remote-debugging-port=9240', `--user-data-dir=${profile}`, '--no-first-run', '--mute-audio',
   '--autoplay-policy=no-user-gesture-required', PAGE],
  { stdio: 'ignore' },
);

try {
  let page = null;
  for (let i = 0; i < 40; i++) {
    await sleep(500);
    try {
      const t = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
      page = t.find(x => x.type === 'page' && x.url.includes('testpage'));
      if (page) break;
    } catch {}
  }
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise(r => (ws.onopen = r));
  let mid = 0;
  const pend = new Map();
  const errs = [];
  ws.onmessage = ev => {
    const m = JSON.parse(ev.data);
    if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); }
    else if (m.method === 'Runtime.exceptionThrown') {
      errs.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
    }
  };
  const send = (method, params = {}) =>
    new Promise(res => { const i = ++mid; pend.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });
  await send('Runtime.enable');
  await send('Page.enable');
  // ловушка ВСЕХ ошибок до userscript
  await send('Page.addScriptToEvaluateOnNewDocument', {
    source: `window.addEventListener('error', e => { (window.__errs = window.__errs || []).push((e.message||'?') + ' @' + (e.filename||'inline') + ':' + (e.lineno||'?')); return false; });`,
  });
  await send('Page.addScriptToEvaluateOnNewDocument', { source });
  await send('Page.reload');
  await sleep(3000);
  const probe = await send('Runtime.evaluate', {
    expression: `JSON.stringify({
      ui: !!document.getElementById('ac-everywhere-ui'),
      m1: !!window.__acM1, m2: !!window.__acM2, m3: !!window.__acM3, m4: !!window.__acM4,
      mountCalled: !!window.__acMountCalled,
      errs: window.__errs || null,
    })`,
    returnByValue: true,
  });
  console.log('probe:', probe.result.result?.value ?? JSON.stringify(probe).slice(0, 400));
  console.log('events:', errs.slice(0, 3).join('\n---\n') || '(none)');
} finally {
  proc.kill();
  try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 3 }); } catch {}
}
