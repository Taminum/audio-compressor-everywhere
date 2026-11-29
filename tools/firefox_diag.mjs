/* Живой прогон в НАСТОЯЩЕМ Firefox: web-ext run (временная установка) +
   WebDriver BiDi. Читаем: marks движка, базовый URL расширения, состояние
   попапа (popup.html в отдельной вкладке), исключения.
   Запуск: node tools/firefox_diag.mjs  (нужен http-сервер на :8000 с test/) */
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXT = path.join(ROOT, 'dist', 'firefox');
const PORT = 9246;
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-ff-'));

// web-ext run
const WEB_EXT = path.join(ROOT, 'tools', 'node_modules', 'web-ext', 'bin', 'web-ext.js');
const proc = spawn(process.execPath, [
  WEB_EXT, 'run',
  '--source-dir', EXT,
  '--firefox', 'C:\\Program Files\\Mozilla Firefox\\firefox.exe',
  '--firefox-profile', profile,
  '--args=--remote-debugging-port=' + PORT,
  '--start-url', 'http://localhost:8000/testpage.html',
  '--no-config',
], { stdio: ['ignore', 'pipe', 'pipe'] });
let extLog = '';
proc.stdout.on('data', d => { extLog += d; });
proc.stderr.on('data', d => { extLog += d; });

function bidi(wsUrl) {
  const ws = new WebSocket(wsUrl);
  const ready = new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('bidi ws: ' + wsUrl)); });
  let mid = 0;
  const pend = new Map();
  ws.onmessage = ev => {
    const m = JSON.parse(ev.data);
    if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); }
  };
  const cmd = (method, params = {}) =>
    new Promise((res, rej) => {
      const i = ++mid;
      pend.set(i, m => {
        if (m.type === 'error') rej(new Error(m.message + ' ' + JSON.stringify(m.data || '')));
        else res(m);
      });
      ws.send(JSON.stringify({ id: i, method, params }));
    });
  return { ready, cmd, ws };
}

const evalIn = async (bidiConn, context, expr) => {
  const r = await bidiConn.cmd('script.evaluate', {
    expression: expr,
    target: { context },
    awaitPromise: true,
  });
  // result: { type: 'success', result: { type, value } } | { type: 'exception', ... }
  if (r.type === 'exception') {
    return { __exception: (r.exceptionDetails && (r.exceptionDetails.exception?.message || r.exceptionDetails.text)) || 'exception' };
  }
  return r.result && r.result.value;
};

try {
  // ждём поднятия BiDi-порта: Firefox подключается напрямую к /session
  // (CDP-стиль /json/version у Firefox отсутствует — 404)
  let conn = null;
  for (let i = 0; i < 90 && !conn; i++) {
    await sleep(500);
    try {
      conn = bidi(`ws://127.0.0.1:${PORT}/session`);
      await conn.ready;
      await conn.cmd('session.new', { capabilities: { alwaysMatch: { acceptInsecureCerts: true } } });
    } catch {
      conn = null;
    }
  }
  if (!conn) {
    console.error('BiDi-порт не поднялся. Лог web-ext:\n' + extLog.slice(-1500));
    throw new Error('no bidi');
  }

  // ищем вкладку testpage
  let testCtx = null;
  for (let i = 0; i < 20 && !testCtx; i++) {
    await sleep(600);
    const tree = await conn.cmd('browsingContext.getTree', {});
    const find = ctxs => {
      for (const c of ctxs) {
        if ((c.url || '').includes('testpage.html')) return c.context;
        const inner = find(c.children || []);
        if (inner) return inner;
      }
      return null;
    };
    testCtx = find(tree.contexts || []);
  }
  if (!testCtx) throw new Error('вкладка testpage не найдена');
  console.log('вкладка testpage:', testCtx);

  // движок: marks + отладочный ext URL
  const marks = await evalIn(conn, testCtx,
    `JSON.stringify({
      marks: [...document.querySelectorAll('audio,video')].map(el => el.dataset.acCompressor || ''),
      extBase: window.wrappedJSObject && window.wrappedJSObject.__acDebug ? window.wrappedJSObject.__acDebug.extBase : null,
    })`);
  console.log('движок:', marks);
  const parsed = typeof marks === 'string' ? JSON.parse(marks) : marks;
  if (!parsed.extBase) throw new Error('content script не сообщил extBase (не запустился релей?)');

  // открываем попап отдельной вкладкой
  const created = await conn.cmd('browsingContext.createTab', {
    url: parsed.extBase + 'popup/popup.html',
  });
  const popCtx = created.context;
  await sleep(2200);

  const state = await evalIn(conn, popCtx, `JSON.stringify({
    status: document.querySelector('#statusText') ? document.querySelector('#statusText').textContent : '(нет узла)',
    presetOpts: document.querySelectorAll('#preset option').length,
    thresholdOut: document.querySelector('#o-threshold') ? document.querySelector('#o-threshold').textContent : '(нет)',
    grVal: document.querySelector('#grVal') ? document.querySelector('#grVal').textContent : '(нет)',
    abBtn: document.querySelector('#abBtn') ? document.querySelector('#abBtn').textContent : '(нет)',
    profBtn: document.querySelector('#profBtn') ? document.querySelector('#profBtn').textContent : '(нет)',
    siteHidden: document.querySelector('#siteRow') ? document.querySelector('#siteRow').hidden : '(нет)',
    masterOn: document.querySelector('#master') ? document.querySelector('#master').checked : '(нет)',
    langSel: document.querySelector('#langSel') ? document.querySelector('#langSel').value : '(нет)',
  })`);
  console.log('попап:', state);
  console.log('FIREFOX DIAG DONE');
} catch (e) {
  console.error('FAIL:', e.message);
  process.exitCode = 1;
} finally {
  proc.kill();
  await sleep(1000);
  try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 3 }); } catch {}
}
