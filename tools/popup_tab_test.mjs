/* Попап как вкладка (?tabId=N) в Edge с загруженным расширением:
   проверяем, что popup.js рендерится полностью (числовой tabId — из
   chrome.tabs.query в service worker'е расширения). */
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXT = path.join(ROOT, 'dist', 'chrome');
const PORT = 9245;
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-pop-'));
const proc = spawn(
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  ['--remote-debugging-port=9245', `--user-data-dir=${profile}`,
   `--load-extension=${EXT}`, `--disable-extensions-except=${EXT}`,
   '--no-first-run', '--mute-audio', '--autoplay-policy=no-user-gesture-required',
   'http://localhost:8000/testpage.html'],
  { stdio: 'ignore' },
);

function connect(wsUrl) {
  const ws = new WebSocket(wsUrl);
  const ready = new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('ws: ' + wsUrl)); });
  let mid = 0;
  const pend = new Map();
  ws.onmessage = ev => {
    const m = JSON.parse(ev.data);
    if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); }
  };
  const send = (method, params = {}) =>
    new Promise((res, rej) => {
      const i = ++mid;
      pend.set(i, m => (m.error ? rej(new Error(m.error.message)) : res(m.result)));
      ws.send(JSON.stringify({ id: i, method, params }));
    });
  return { ready, send, ws };
}

try {
  let page = null;
  for (let i = 0; i < 60; i++) {
    await sleep(500);
    try {
      const t = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
      page = t.find(x => x.type === 'page' && x.url.includes('testpage.html'));
      if (page) break;
    } catch {}
  }
  // релей на странице отправлял runtime-сообщения — service worker расширения проснулся
  let sw = null;
  for (let i = 0; i < 20 && !sw; i++) {
    const list = await fetch(`http://127.0.0.1:${PORT}/json/list`).then(r => r.json());
    sw = list.find(x => x.type === 'service_worker' && x.url.includes('background.js'));
    if (!sw) await sleep(500);
  }
  if (!sw) throw new Error('service worker расширения не найден');
  const ext = connect(sw.webSocketDebuggerUrl);
  await ext.ready;
  await ext.send('Runtime.enable');
  const tabsRes = await ext.send('Runtime.evaluate', {
    expression: `(async () => {
      const ts = await chrome.tabs.query({});
      const ids = await Promise.all(ts.map(t =>
        chrome.tabs.sendMessage(t.id, { type: 'ac-tab-id' }).then(r => ({ id: r, url: t.url })).catch(() => null)
      ));
      return JSON.stringify(ids.filter(Boolean));
    })()`,
    returnByValue: true,
    awaitPromise: true,
  });
  console.log('SW tabs raw:', JSON.stringify(tabsRes).slice(0, 300));
  const tabs = JSON.parse(tabsRes.result.value);
  if (!tabs.length) throw new Error('вкладка не найдена из SW');
  const numericTabId = tabs[0].id;
  const extId = new URL(sw.url).host;
  console.log('numeric tabId:', numericTabId, 'extId:', extId);

  await ext.send('Target.createTarget', { url: `chrome-extension://${extId}/popup/popup.html?tabId=${numericTabId}` });
  await sleep(2500);
  const list2 = await fetch(`http://127.0.0.1:${PORT}/json/list`).then(r => r.json());
  const pop = list2.find(x => x.url.includes('popup.html'));
  const popc = connect(pop.webSocketDebuggerUrl);
  await popc.ready;
  await popc.send('Runtime.enable');
  popc.ws.onmessage = (() => {
    const orig = popc.ws.onmessage;
    return ev => {
      const m = JSON.parse(ev.data);
      if (m.method === 'Runtime.exceptionThrown') {
        console.log('popup exception:', m.params.exceptionDetails?.exception?.description || m.params.exceptionDetails?.text);
      }
      if (orig) orig(ev);
    };
  })();
  await sleep(1800);
  const st = await popc.send('Runtime.evaluate', {
    expression: `JSON.stringify({
      status: document.querySelector('#statusText').textContent,
      presetOpts: document.querySelectorAll('#preset option').length,
      thresholdOut: document.querySelector('#o-threshold').textContent,
      grVal: document.querySelector('#grVal').textContent,
      abBtn: document.querySelector('#abBtn').textContent,
      profBtn: document.querySelector('#profBtn').textContent,
      host: document.querySelector('#siteHost').textContent,
      masterOn: document.querySelector('#master').checked,
    })`,
    returnByValue: true,
  });
  console.log('popup state:', st.result.value);
} finally {
  proc.kill();
  try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 3 }); } catch {}
}
