/* Проверка P1-фич (ТЗ §3): лимитер держит потолок, метринг IN/OUT жив,
   профиль сайта создаётся/редактируется/сбрасывается.
   Запуск: node tools/features_check.mjs  (нужен http-сервер на :8000 с test/) */
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(ROOT, 'dist', 'userscript', 'audio-compressor.user.js');
const PAGE = 'http://localhost:8000/testpage.html';
const PORT = 9232;

const chromeBin =
  process.argv[2] || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';

const source = fs.readFileSync(SCRIPT, 'utf8');
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-feat-'));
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

const SH = "document.getElementById('ac-everywhere-ui').shadowRoot";
let failures = 0;
const check = (name, cond, detail = '') => {
  console.log(`  ${cond ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}`);
  if (!cond) failures++;
};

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

  await send('Runtime.evaluate', { expression: `window.__acTogglePanel()` });
  await send('Runtime.evaluate', {
    expression: `(() => {
      const a = document.querySelector('audio');
      a.loop = true;
      return a.play().catch(() => {});
    })()`,
  });
  await sleep(2600);

  const astate = await send('Runtime.evaluate', {
    expression: `JSON.stringify({
      paused: document.querySelector('audio').paused,
      t: document.querySelector('audio').currentTime,
      err: document.querySelector('audio').error ? document.querySelector('audio').error.code : null,
      ready: document.querySelector('audio').readyState,
    })`,
    returnByValue: true,
  }).then(r => JSON.parse(r.result.value));
  console.log('аудио:', JSON.stringify(astate));

  // метр читаем из DOM панели (userscript-вариант передаёт метр напрямую в UI)
  const readMeter = async () => {
    const r = await send('Runtime.evaluate', {
      expression: `JSON.stringify({
        gr: (${SH}).querySelector('#grVal').textContent,
        in: (${SH}).querySelector('#inVal').textContent,
        out: (${SH}).querySelector('#outVal').textContent,
        clip: !(${SH}).querySelector('#clip').hidden,
      })`,
      returnByValue: true,
    });
    const m = JSON.parse(r.result.value);
    const num = t => (t.includes('∞') ? -61 : parseFloat(t));
    return { gr: num(m.gr), in: num(m.in), out: num(m.out), clip: m.clip };
  };
  const collect = async ms => {
    const arr = [];
    const until = Date.now() + ms;
    while (Date.now() < until) {
      arr.push(await readMeter());
      await sleep(150);
    }
    return arr;
  };

  console.log('--- метринг IN/OUT ---');
  const samples = await collect(2200);
  const ins = samples.map(x => x.in).filter(Number.isFinite);
  const outs = samples.map(x => x.out).filter(Number.isFinite);
  check('метр-сэмплов достаточно', samples.length > 10, String(samples.length));
  check('IN живой (пик синуса ≈ -0.9 дБFS)', ins.length > 0 && Math.max(...ins) > -2 && Math.max(...ins) < -0.5,
    `max IN ${ins.length ? Math.max(...ins).toFixed(1) : '—'} дБFS`);
  check('OUT ниже IN (компрессия жмёт)', outs.length > 0 && Math.max(...outs) < Math.max(...ins) - 1,
    `max OUT ${outs.length ? Math.max(...outs).toFixed(1) : '—'} дБFS`);

  console.log('--- лимитер ---');
  // включаем лимитер и поднимаем «Громкость +» до +22 дБ: без лимитера
  // выход ушёл бы в перегруз (~+14 дБ), с лимитером обязан держаться у -1 дБFS
  await send('Runtime.evaluate', {
    expression: `(${SH}).querySelector('#limSw').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, composed: true })); 1`,
  });
  const mk = await send('Runtime.evaluate', {
    expression: `(() => {
      const r = (${SH}).querySelector('#p-makeupGain').getBoundingClientRect();
      return JSON.stringify({ x: r.x + r.width * 0.92, y: r.y + r.height / 2 });
    })()`,
    returnByValue: true,
  }).then(r => JSON.parse(r.result.value));
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: mk.x, y: mk.y, button: 'left', clickCount: 1 });
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: mk.x, y: mk.y, button: 'left', clickCount: 1 });
  await sleep(2500); // ждём спада удержания пика и стабилизации
  const limited = await collect(2200);
  const louts = limited.map(x => x.out).filter(Number.isFinite);
  check('лимитер включается', louts.length > 0);
  check('OUT удержан у потолка -1 дБFS (±0.4) при перегрузе +22 дБ',
    louts.length > 0 && Math.max(...louts) <= -0.6 && Math.max(...louts) > -3,
    `max OUT ${louts.length ? Math.max(...louts).toFixed(2) : '—'} дБFS (потолок -1.0)`);
  check('клип-индикация не горит на лимитере', !limited.some(x => x.clip));
  const savedLim = await send('Runtime.evaluate', {
    expression: `JSON.parse(localStorage.getItem('__acSettings') || '{}').limiter`,
    returnByValue: true,
  }).then(r => r.result.value);
  check('состояние лимитера сохранено', savedLim && savedLim.enabled === true);
  // выключаем лимитер и возвращаем громкость в 0
  await send('Runtime.evaluate', {
    expression: `(${SH}).querySelector('#limSw').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, composed: true })); 1`,
  });
  const mk0 = await send('Runtime.evaluate', {
    expression: `(() => {
      const r = (${SH}).querySelector('#p-makeupGain').getBoundingClientRect();
      return JSON.stringify({ x: r.x + 2, y: r.y + r.height / 2 });
    })()`,
    returnByValue: true,
  }).then(r => JSON.parse(r.result.value));
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: mk0.x, y: mk0.y, button: 'left', clickCount: 1 });
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: mk0.x, y: mk0.y, button: 'left', clickCount: 1 });
  await sleep(300);

  console.log('--- профиль сайта ---');
  await send('Runtime.evaluate', {
    expression: `(${SH}).querySelector('#profBtn').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, composed: true })); 1`,
  });
  await sleep(200);
  const profLabel = await send('Runtime.evaluate', {
    expression: `(${SH}).querySelector('#profLabel').textContent`,
    returnByValue: true,
  }).then(r => r.result.value);
  check('профиль создан', profLabel === 'Профиль: Свой', profLabel);

  // правка слайдера в активном слое (профиль): порог в 90% дорожки ≈ -6
  const p = await send('Runtime.evaluate', {
    expression: `(() => {
      const r = (${SH}).querySelector('#p-threshold').getBoundingClientRect();
      return JSON.stringify({ x: r.x + r.width * 0.9, y: r.y + r.height / 2 });
    })()`,
    returnByValue: true,
  }).then(r => JSON.parse(r.result.value));
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: p.x, y: p.y, button: 'left', clickCount: 1 });
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: p.x, y: p.y, button: 'left', clickCount: 1 });
  await sleep(300);
  const savedProf = await send('Runtime.evaluate', {
    expression: `JSON.stringify({
      prof: JSON.parse(localStorage.getItem('__acSettings') || '{}').profiles,
      globalThreshold: JSON.parse(localStorage.getItem('__acSettings') || '{}').threshold,
    })`,
    returnByValue: true,
  }).then(r => JSON.parse(r.result.value));
  const th = savedProf.prof && savedProf.prof.localhost;
  check('правка ушла в профиль, не в глобал', !!th && Math.abs(th.threshold - (-6)) < 1.5 && savedProf.globalThreshold === -50,
    `profile.threshold=${th ? th.threshold : '—'}, global=${savedProf.globalThreshold}`);

  // возврат к глобальному
  await send('Runtime.evaluate', {
    expression: `(${SH}).querySelector('#profBtn').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, composed: true })); 1`,
  });
  await sleep(200);
  const afterReset = await send('Runtime.evaluate', {
    expression: `JSON.stringify({
      label: (${SH}).querySelector('#profLabel').textContent,
      prof: JSON.parse(localStorage.getItem('__acSettings') || '{}').profiles,
    })`,
    returnByValue: true,
  }).then(r => JSON.parse(r.result.value));
  check('профиль сброшен', afterReset.label === 'Профиль: Глобальный' && Object.keys(afterReset.prof).length === 0);

  console.log(failures === 0 ? 'FEATURES OK' : `FEATURES: ${failures} провал(ов)`);
  process.exitCode = failures === 0 ? 0 : 2;
} catch (e) {
  console.error('FAIL:', e.message);
  process.exitCode = 1;
} finally {
  proc.kill();
  try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 3 }); } catch {}
}
