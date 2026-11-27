/* Проверка миграции настроек v1.1.0 -> v1.2.0 (ТЗ §2: без сброса).
   Сеем в localStorage настройки старого плоского формата, грузим новый
   userscript и проверяем, что значения и позиция кнопки пережили миграцию. */
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(ROOT, 'dist', 'userscript', 'audio-compressor.user.js');
const PAGE = 'http://localhost:8000/testpage.html';
const PORT = 9229;

const chromeBin =
  process.argv[2] || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';

const source = fs.readFileSync(SCRIPT, 'utf8');
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-mig-'));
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

// настройки в формате v1.1.0: плоские, без schemaVersion/limiter/profiles
const OLD = {
  enabled: true,
  preset: 'soft',
  threshold: -35,
  knee: 30,
  ratio: 4,
  attack: 0.005,
  release: 0.3,
  makeupGain: 6,
  disabledSites: ['Example.COM'],
  uiPos: { left: 111, top: 222 },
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

  // первый reload: Edge в свежем профиле даёт доступ к localStorage только
  // после перезагрузки документа («Access is denied» на первом документе)
  await send('Page.reload');
  await sleep(2000);

  // сеем СТАРЫЕ настройки (формат v1.1.0) на живой странице
  const seed = await send('Runtime.evaluate', {
    expression: `(() => {
      try {
        localStorage.setItem('__acSettings', ${JSON.stringify(JSON.stringify(OLD))});
        return 'written: ' + localStorage.getItem('__acSettings').slice(0, 60);
      } catch (e) {
        return 'err: ' + e.message;
      }
    })()`,
    returnByValue: true,
  });
  console.log('посев:', seed.result.value);
  if (!String(seed.result.value).startsWith('written')) throw new Error('посев не удался');

  // второй reload: новый userscript мигрирует настройки
  await send('Page.reload');
  await sleep(2500);

  const probe = await send('Runtime.evaluate', {
    expression: `JSON.stringify({
      href: location.href,
      ls: (localStorage.getItem('__acSettings') || 'null').slice(0, 100),
      engineFlag: !!window.__acEverywhere,
    })`,
    returnByValue: true,
  });
  console.log('проба после reload:', probe.result.value);

  await send('Runtime.evaluate', { expression: `window.__acTogglePanel()` });
  await sleep(250);

  const r = await send('Runtime.evaluate', {
    expression: `JSON.stringify({
      preset: document.getElementById('ac-everywhere-ui').shadowRoot.querySelector('#preset').value,
      threshold: document.getElementById('ac-everywhere-ui').shadowRoot.querySelector('#p-threshold').value,
      knee: document.getElementById('ac-everywhere-ui').shadowRoot.querySelector('#p-knee').value,
      ratio: document.getElementById('ac-everywhere-ui').shadowRoot.querySelector('#p-ratio').value,
      attack: document.getElementById('ac-everywhere-ui').shadowRoot.querySelector('#p-attack').value,
      release: document.getElementById('ac-everywhere-ui').shadowRoot.querySelector('#p-release').value,
      makeup: document.getElementById('ac-everywhere-ui').shadowRoot.querySelector('#p-makeupGain').value,
      gearPos: (() => {
        const g = document.getElementById('ac-everywhere-ui').shadowRoot.querySelector('#gear').style;
        return [g.left, g.top];
      })(),
      saved: JSON.parse(localStorage.getItem('__acSettings') || '{}'),
      status: document.getElementById('ac-everywhere-ui').shadowRoot.querySelector('#statusText').textContent,
    })`,
    returnByValue: true,
  });
  const m = JSON.parse(r.result.value);
  console.log('после миграции:', JSON.stringify(m, null, 2));

  const saved = m.saved;
  const okValues =
    m.preset === 'soft' &&
    m.threshold === '-35' &&
    m.knee === '30' &&
    Math.abs(parseFloat(m.ratio) - 4) < 0.01 &&
    m.makeup === '6' &&
    parseInt(m.gearPos[0]) === 111 && parseInt(m.gearPos[1]) === 222;

  // одно действие пользователя -> мигрированная схема v2 попадает на диск
  await send('Runtime.evaluate', {
    expression: `document.getElementById('ac-everywhere-ui').shadowRoot.querySelector('#master')
      .dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, composed: true }));
    document.getElementById('ac-everywhere-ui').shadowRoot.querySelector('#master')
      .dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, composed: true })); 1`,
    returnByValue: true,
  });
  await sleep(250);
  const saved2 = await send('Runtime.evaluate', {
    expression: `JSON.parse(localStorage.getItem('__acSettings') || '{}')`,
    returnByValue: true,
  }).then(r => r.result.value);

  const ok =
    okValues &&
    saved2.schemaVersion === 2 &&
    Array.isArray(saved2.disabledSites) && saved2.disabledSites[0] === 'example.com' &&
    saved2.limiter && saved2.limiter.enabled === false &&
    saved2.uiPos && saved2.uiPos.left === 111 &&
    typeof saved2.profiles === 'object';
  console.log(ok ? 'MIGRATION OK (v1.1.0 -> v2 без сброса)' : 'MIGRATION: проверь вывод');
  if (!ok) console.log('saved2:', JSON.stringify(saved2, null, 2));
  process.exitCode = ok ? 0 : 2;
} catch (e) {
  console.error('FAIL:', e.message);
  process.exitCode = 1;
} finally {
  proc.kill();
  try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 3 }); } catch {}
}
