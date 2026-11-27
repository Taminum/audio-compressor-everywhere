/* Smoke-тест расширения: временный профиль Chrome + --load-extension,
   через CDP читаем решения движка на тестовой странице.
   Запуск: node tools/cdp_smoke.mjs  (нужен http-сервер на :8000 с test/) */
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXT = path.join(ROOT, 'dist', 'chrome');
const PAGE = 'http://localhost:8000/testpage.html';
const PORT = 9223;

const CHROME_CANDIDATES = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
];

const chromeBin = process.argv[2] || CHROME_CANDIDATES.find(p => fs.existsSync(p));
if (!chromeBin || !fs.existsSync(chromeBin)) {
  console.error('FAIL: не найден Chrome/Edge');
  process.exit(1);
}

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-smoke-'));
const proc = spawn(
  chromeBin,
  [
    `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${profile}`,
    `--load-extension=${EXT}`,
    `--disable-extensions-except=${EXT}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--mute-audio',
    '--autoplay-policy=no-user-gesture-required',
    '--disable-gpu',
    PAGE,
  ],
  { stdio: 'ignore' },
);

let page = null;
try {
  for (let i = 0; i < 60; i++) {
    await sleep(500);
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/json/list`);
      const targets = await res.json();
      const workers = targets.filter(t => t.type === 'service_worker');
      if (workers.length) {
        console.log('=== загруженные service worker-ы ===');
        workers.forEach(w => console.log('  ' + w.url));
      }
      page = targets.find(t => t.type === 'page' && t.url.includes('testpage.html'));
      if (page) break;
    } catch {}
  }
  if (!page) throw new Error('тестовая страница не найдена в CDP');

  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => {
    ws.onopen = res;
    ws.onerror = () => rej(new Error('websocket error'));
  });

  let mid = 0;
  const pending = new Map();
  const consoleMsgs = [];
  ws.onmessage = ev => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) {
      pending.get(m.id)(m);
      pending.delete(m.id);
    } else if (m.method === 'Runtime.consoleAPICalled') {
      const text = (m.params.args || []).map(a => a.value ?? a.description ?? '').join(' ');
      if (text) consoleMsgs.push(text);
    } else if (m.method === 'Runtime.exceptionThrown') {
      consoleMsgs.push('[EXCEPTION] ' + (m.params.exceptionDetails?.text || ''));
    }
  };
  const send = (method, params = {}) =>
    new Promise((res, rej) => {
      const i = ++mid;
      pending.set(i, m => (m.error ? rej(new Error(m.error.message)) : res(m.result)));
      ws.send(JSON.stringify({ id: i, method, params }));
    });

  await send('Runtime.enable');

  const expr = `JSON.stringify({
    log: (document.getElementById('log')||{}).textContent || '',
    marks: [...document.querySelectorAll('audio,video')].map(el => el.dataset.acCompressor || ''),
  })`;

  let result = null;
  for (let i = 0; i < 20; i++) {
    await sleep(1000);
    const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true });
    result = JSON.parse(r.result.value);
    const marks = result.marks.filter(Boolean);
    if (marks.length >= 3 && result.log.includes('hooked=1')) break;
  }

  console.log('=== marks (acCompressor на каждом элементе) ===');
  result.marks.forEach((m, i) => console.log(`  #${i + 1}: ${m || '(пусто)'}`));
  console.log('=== журнал статуса движка на странице ===');
  console.log(result.log || '(пусто)');
  console.log('=== консоль страницы (ошибки) ===');
  const errs = consoleMsgs.filter(t => t.includes('EXCEPTION') || t.toLowerCase().includes('error'));
  console.log(errs.length ? errs.slice(0, 10).join('\n') : '(чисто)');

  const ok =
    result.marks[0] === 'hooked' &&
    result.marks[1] === 'cors' &&
    result.marks[2] === 'cors' &&
    result.log.includes('hooked=1');

  /* Фаза 2: играет ли граф? Запускаем same-origin аудио и слушаем метр
     (движок шлёт compressor.reduction постами каждые 100 мс). */
  let meterMax = 0;
  let meterActive = false;
  if (ok) {
    await send('Runtime.evaluate', {
      expression: `(() => {
        window.__acMeterLog = [];
        window.addEventListener('message', e => {
          const d = e.data;
          if (d && d.__acOut === true && d.type === 'meter') window.__acMeterLog.push({ r: d.reduction, a: d.active });
        });
        const a = document.querySelector('audio');
        a.loop = true;
        return a.play().then(() => 'playing').catch(e => 'play-failed: ' + e.message);
      })()`,
      returnByValue: true,
      awaitPromise: true,
    });
    await sleep(2500);
    const r2 = await send('Runtime.evaluate', {
      expression: `JSON.stringify({
        n: (window.__acMeterLog||[]).length,
        maxReduction: Math.max(0, ...(window.__acMeterLog||[]).map(x => Math.abs(x.r))),
        anyActive: (window.__acMeterLog||[]).some(x => x.a),
        bad: (window.__acMeterLog||[]).filter(x => !Number.isFinite(x.r)).slice(0, 3),
        currentTime: document.querySelector('audio').currentTime,
      })`,
      returnByValue: true,
    });
    const m = JSON.parse(r2.result.value);
    meterMax = m.maxReduction;
    meterActive = m.anyActive;
    console.log('=== фаза 2: граф под нагрузкой ===');
    console.log(`  метр-постов: ${m.n}, currentTime=${Number(m.currentTime).toFixed(2)} с`);
    console.log(`  активных: ${m.anyActive}, макс. подавление: ${Number(meterMax).toFixed(1)} дБ`);
    if ((m.bad || []).length) console.log('  плохие записи:', JSON.stringify(m.bad));
  }

  const okAll = ok && meterActive && meterMax > 1;
  console.log(okAll ? 'SMOKE OK (включая компрессию)' : ok ? 'SMOKE OK (без метра)' : 'SMOKE: проверь вывод выше');
  process.exitCode = okAll ? 0 : ok ? 0 : 2;
} catch (e) {
  console.error('FAIL:', e.message);
  process.exitCode = 1;
} finally {
  proc.kill();
  try {
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 3 });
  } catch {}
}
