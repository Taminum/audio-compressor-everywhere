/* Smoke-тест userscript: инъекция через CDP (как делает Violentmonkey),
   JS-проверки панели + РЕАЛЬНЫЕ клики (Input.dispatchMouseEvent).
   Запуск: node tools/userscript_smoke.mjs [браузер] [URL страницы]
   Нужен http-сервер на :8000 с test/. */
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(ROOT, 'dist', 'userscript', 'audio-compressor.user.js');
const PAGE = process.argv[3] || 'http://localhost:8000/testpage.html';
const PORT = 9224;

const CHROME_CANDIDATES = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
];

const chromeBin = process.argv[2] || CHROME_CANDIDATES.find(p => fs.existsSync(p));
if (!chromeBin || !fs.existsSync(chromeBin)) {
  console.error('FAIL: не найден браузер');
  process.exit(1);
}

const source = fs.readFileSync(SCRIPT, 'utf8');
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-usmoke-'));
const proc = spawn(
  chromeBin,
  [
    `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${profile}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--mute-audio',
    '--autoplay-policy=no-user-gesture-required',
    '--disable-gpu',
    PAGE,
  ],
  { stdio: 'ignore' },
);

const SH = "document.getElementById('ac-everywhere-ui').shadowRoot";
let ok = true;

try {
  let page = null;
  for (let i = 0; i < 60; i++) {
    await sleep(500);
    try {
      const targets = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
      page = targets.find(t => t.type === 'page' && t.url.includes(new URL(PAGE).pathname));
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

  const evalJson = async expr => {
    const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: expr.includes('.play()') });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.text);
    return JSON.parse(r.result.value);
  };

  await send('Page.enable');
  await send('Runtime.enable');
  await send('Page.addScriptToEvaluateOnNewDocument', { source });
  await send('Page.reload');
  await sleep(2000);

  /* ---------- JS-проверки ---------- */

  let state = null;
  for (let i = 0; i < 10; i++) {
    state = await evalJson(`JSON.stringify({
      marks: [...document.querySelectorAll('audio,video')].map(el => el.dataset.acCompressor || ''),
      ui: !!document.getElementById('ac-everywhere-ui'),
    })`);
    if (state.marks.filter(Boolean).length >= 3) break;
    await sleep(1000);
  }
  console.log('=== элементы ===');
  state.marks.forEach((m, i) => console.log(`  #${i + 1}: ${m || '(пусто)'}`));
  console.log('=== UI в DOM ===', state.ui);

  // чистые настройки + фиксированный язык интерфейса (RU) для детерминизма
  await send('Runtime.evaluate', { expression: `localStorage.setItem('__acSettings', '{"lang":"ru"}'); 1` });
  await send('Page.reload');
  await sleep(2000);

  await send('Runtime.evaluate', { expression: `window.__acTogglePanel()` });
  await sleep(200);
  const c = await evalJson(`JSON.stringify({
    open: !(${SH}).querySelector('#panel').hidden,
    master: (${SH}).querySelector('#master').getAttribute('aria-checked') === 'true',
    threshold: (${SH}).querySelector('#p-threshold').value,
    preset: (${SH}).querySelector('#preset').value,
    status: (${SH}).querySelector('#statusText').textContent,
  })`);
  console.log('=== панель (JS) ===');
  console.log(JSON.stringify(c));
  ok = ok && c.open && c.master === true && c.threshold === '-50' && c.preset === 'ffz';

  if (state.marks[0] === 'hooked') {
    // есть медиа — проверяем метр под нагрузкой (play не ждём: промис иногда виснет)
    await send('Runtime.evaluate', {
      expression: `document.querySelector('audio').play().catch(() => {})`,
      returnByValue: true,
    });
    await sleep(3000);
    const m = await evalJson(`JSON.stringify({
      t: document.querySelector('audio').currentTime,
      gr: (${SH}).querySelector('#grVal').textContent,
    })`);
    console.log('=== метр ===', JSON.stringify(m));
    ok = ok && m.t > 1 && (parseFloat(m.gr) || 0) > 1;
  }

  /* ---------- реальные клики ---------- */

  const centerOf = async sel => {
    const r = await send('Runtime.evaluate', {
      expression: `(() => {
        const el = (${SH}).querySelector('${sel}');
        const r = el.getBoundingClientRect();
        if (!r.width && !r.height) return JSON.stringify({ err: 'hidden' });
        return JSON.stringify({ x: r.x + r.width / 2, y: r.y + r.height / 2 });
      })()`,
      returnByValue: true,
    });
    const p = JSON.parse(r.result.value);
    if (p.err) throw new Error('элемент не виден: ' + sel);
    return p;
  };
  const realClick = async (sel, dx = 0, dy = 0) => {
    const p = await centerOf(sel);
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x + dx, y: p.y + dy });
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: p.x + dx, y: p.y + dy, button: 'left', clickCount: 1 });
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: p.x + dx, y: p.y + dy, button: 'left', clickCount: 1 });
    await sleep(250);
  };
  // кликать до подтверждения эффекта: ввод в свежем окне иногда теряется
  const clickUntil = async (sel, check, dx = 0, dy = 0) => {
    for (let i = 0; i < 8; i++) {
      await realClick(sel, dx, dy);
      if (await check()) return i + 1;
      await sleep(400);
    }
    // диагностика промаха: что реально находится в точке клика
    try {
      const p = await centerOf(sel);
      const diag = await send('Runtime.evaluate', {
        expression: `JSON.stringify({
          at: (() => { const el = document.elementFromPoint(${p.x}, ${p.y}); return el ? (el.id || el.tagName) : 'null'; })(),
          rect: (() => { const r = (${SH}).querySelector('${sel}').getBoundingClientRect(); return [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)]; })(),
          panelHidden: (${SH}).querySelector('#panel').hidden,
          scroll: [window.scrollX, window.scrollY],
          inner: [window.innerWidth, window.innerHeight],
        })`,
        returnByValue: true,
      });
      console.log(`  [промах ${sel}]`, diag.result.value);
    } catch {}
    return 0;
  };
  // разогрев ввода: пара циклов открыть/закрыть, чтобы «холодные» потери съелись
  await clickUntil('#close', () => evalJson(`(${SH}).querySelector('#panel').hidden`));
  await clickUntil('#gear', () => evalJson(`!(${SH}).querySelector('#panel').hidden`));
  await sleep(300);

  console.log('=== реальные клики ===');

  // 1) закрыть панель крестиком, открыть реальным кликом по шестерёнке
  const closeTries = await clickUntil('#close', () => evalJson(`(${SH}).querySelector('#panel').hidden`));
  const gearTries = await clickUntil('#gear', () => evalJson(`!(${SH}).querySelector('#panel').hidden`));
  console.log(`  крестик закрыл (попыток: ${closeTries}), шестерёнка открыла (попыток: ${gearTries})`);
  ok = ok && closeTries > 0 && gearTries > 0;

  // 2) реальный клик по мастер-тумблеру
  const mTries = await clickUntil('#master', () => evalJson(`(${SH}).querySelector('#master').getAttribute('aria-checked') === 'false'`));
  const m1 = await evalJson(`JSON.stringify({
    on: (${SH}).querySelector('#master').getAttribute('aria-checked') === 'true',
    status: (${SH}).querySelector('#statusText').textContent,
  })`);
  console.log(`  master выключился (попыток: ${mTries}): ${JSON.stringify(m1)}`);
  ok = ok && mTries > 0 && m1.on === false && m1.status.includes('ыключен');
  const mBack = await clickUntil('#master', () => evalJson(`(${SH}).querySelector('#master').getAttribute('aria-checked') === 'true'`));
  console.log(`  master вернулся (попыток: ${mBack})`);
  ok = ok && mBack > 0;

  // 3) реальный клик по слайдеру в 90% дорожки (центр + 0.4 ширины)
  const r0 = await send('Runtime.evaluate', {
    expression: `(() => {
      const r = (${SH}).querySelector('#p-threshold').getBoundingClientRect();
      return JSON.stringify({ w: r.width });
    })()`,
    returnByValue: true,
  });
  const w = JSON.parse(r0.result.value).w;
  const sTries = await clickUntil('#p-threshold', () => evalJson(`Math.abs(parseFloat((${SH}).querySelector('#p-threshold').value) - (-6)) < 1.5`), w * 0.4);
  const s1 = await evalJson(`(${SH}).querySelector('#p-threshold').value`);
  console.log(`  threshold после клика в 90%: ${s1} (ожидалось ≈ -6, попыток: ${sTries})`);
  ok = ok && sTries > 0;

  console.log('=== консоль ===');
  const errs = consoleMsgs.filter(t => t.includes('EXCEPTION'));
  console.log(errs.length ? errs.slice(0, 10).join('\n') : '(чисто)');
  ok = ok && errs.length === 0;

  console.log(ok ? 'SMOKE OK' : 'SMOKE: проверь вывод выше');
  process.exitCode = ok ? 0 : 2;
} catch (e) {
  console.error('FAIL:', e.message);
  process.exitCode = 1;
} finally {
  proc.kill();
  try {
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 3 });
  } catch {}
}
