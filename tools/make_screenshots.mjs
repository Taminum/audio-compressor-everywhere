/* Реальные скриншоты интерфейса для README (ТЗ §5: «реальные скриншоты после реализации»).
   Панель userscript (эталон UI) с активным метром + плавающая кнопка.
   Запуск: node tools/make_screenshots.mjs  (нужен http-сервер на :8000 с test/) */
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(ROOT, 'dist', 'userscript', 'audio-compressor.user.js');
const PAGE = 'http://localhost:8000/testpage.html';
const PORT = 9231;
const OUT = path.join(ROOT, 'docs', 'screenshots');

const chromeBin =
  process.argv[2] || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';

const source = fs.readFileSync(SCRIPT, 'utf8');
fs.mkdirSync(OUT, { recursive: true });
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-shot-'));
const proc = spawn(
  chromeBin,
  [
    `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${profile}`,
    '--no-first-run', '--no-default-browser-check', '--mute-audio',
    '--autoplay-policy=no-user-gesture-required',
    `--window-size=1200,860`,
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

  await send('Page.enable');
  await send('Runtime.enable');
  await send('Page.addScriptToEvaluateOnNewDocument', { source });
  await send('Page.reload');
  await sleep(2500);

  // убираем «холодные» потери: убеждаемся, что UI смонтирован
  let mounted = false;
  for (let i = 0; i < 10; i++) {
    mounted = (await send('Runtime.evaluate', {
      expression: `!!(${SH})`, returnByValue: true,
    })).result.value;
    if (mounted) break;
    await sleep(1000);
  }
  if (!mounted) throw new Error('UI не смонтировался');

  // открываем панель и запускаем аудио, чтобы метр был живым
  await send('Runtime.evaluate', { expression: `window.__acTogglePanel()` });
  await send('Runtime.evaluate', {
    expression: `document.querySelector('audio').play().catch(() => {})`,
  });
  await sleep(3000);

  // проверяем, что панель показывает работу
  const status = await send('Runtime.evaluate', {
    expression: `(${SH}).querySelector('#statusText').textContent`,
    returnByValue: true,
  });
  console.log('статус панели:', status.result.value);

  const shotClip = async (name, rect, margin = 10) => {
    const clip = {
      x: Math.max(0, rect.x - margin),
      y: Math.max(0, rect.y - margin),
      width: Math.min(1280, rect.width + margin * 2),
      height: Math.min(860, rect.height + margin * 2),
      scale: 1,
    };
    const r = await send('Page.captureScreenshot', { format: 'png', clip });
    fs.writeFileSync(path.join(OUT, name), Buffer.from(r.data, 'base64'));
    console.log('скриншот:', name, `(${Math.round(clip.width)}x${Math.round(clip.height)})`);
  };

  const rectOf = sel => send('Runtime.evaluate', {
    expression: `(() => {
      const r = (${SH}).querySelector('${sel}').getBoundingClientRect();
      return JSON.stringify({ x: r.x, y: r.y, width: r.width, height: r.height });
    })()`,
    returnByValue: true,
  }).then(x => JSON.parse(x.result.value));

  await send('Runtime.evaluate', {
    expression: `(${SH}).querySelector('#panel').style.overflowY = 'hidden'`,
  });
  await shotClip('panel.png', await rectOf('#panel'));

  // закрываем панель, переставляем кнопку в свободное место и снимаем её
  await send('Runtime.evaluate', { expression: `(${SH}).querySelector('#panel').hidden = true` });
  await send('Runtime.evaluate', {
    expression: `(() => {
      const g = (${SH}).querySelector('#gear');
      g.style.left = '560px';
      g.style.top = '640px';
    })()`,
  });
  await sleep(200);
  await shotClip('gear.png', await rectOf('#gear'), 14);

  console.log('готово:', OUT);
} finally {
  proc.kill();
  try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 3 }); } catch {}
}
