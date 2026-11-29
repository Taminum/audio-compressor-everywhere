/* Скриншоты UI до/после для приёмки ТЗ §4.5.
   Режимы:
     node tools/make_ui_shots.mjs [browser] before   — замороженная 1.1.0 (docs/screenshots/before)
     node tools/make_ui_shots.mjs [browser] after    — текущая сборка   (docs/screenshots/after)
   Состояния: panel-on (активный плеер), global-off; для after дополнительно:
   site-off, more-open (лимитер/пресеты/диагностика), light-theme, en-locale.
   Нужен http-сервер на :8000 с test/. */
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const MODE = process.argv[3] === 'before' ? 'before' : 'after';
const SCRIPT_PATH =
  MODE === 'before'
    ? path.join(ROOT, 'releases', 'audio-compressor-1.1.0.user.js')
    : path.join(ROOT, 'dist', 'userscript', 'audio-compressor.user.js');
const PAGE = 'http://localhost:8000/testpage.html';
const PORT = 9242;
const OUT = path.join(ROOT, 'docs', 'screenshots', MODE);

const chromeBin =
  process.argv[2] || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';

const source = fs.readFileSync(SCRIPT_PATH, 'utf8');
fs.mkdirSync(OUT, { recursive: true });
const profile = fs.mkdtempSync(path.join(os.tmpdir(), `ac-shot-${MODE}-`));
const proc = spawn(
  chromeBin,
  [
    `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${profile}`,
    '--no-first-run', '--no-default-browser-check', '--mute-audio',
    '--autoplay-policy=no-user-gesture-required',
    '--window-size=1280,900',
    PAGE,
  ],
  { stdio: 'ignore' },
);

const IS_NEW = MODE === 'after';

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
  const pd = e =>
    `new PointerEvent('pointerdown', { bubbles: true, composed: true })`;

  await send('Page.enable');
  await send('Runtime.enable');
  if (IS_NEW) {
    // фиксированный русский язык для сравнимых скриншотов
    await send('Runtime.evaluate', {
      expression: `localStorage.setItem('__acSettings', '{"lang":"ru"}'); 1`,
    });
  }
  await send('Page.addScriptToEvaluateOnNewDocument', { source });
  await send('Page.reload');
  await sleep(2600);
  if (IS_NEW) {
    // язык сеялся до reload текущего документа — на живом документе перезагрузим ещё раз
    await send('Runtime.evaluate', {
      expression: `localStorage.setItem('__acSettings', '{"lang":"ru"}'); 1`,
    });
    await send('Page.reload');
    await sleep(2600);
  }

  let mounted = false;
  for (let i = 0; i < 10; i++) {
    mounted = (await send('Runtime.evaluate', {
      expression: `!!(${SH})`, returnByValue: true,
    })).result.value;
    if (mounted) break;
    await sleep(1000);
  }
  if (!mounted) throw new Error('UI не смонтировался');

  const shotClip = async (name, rect, margin = 10) => {
    const clip = {
      x: Math.max(0, rect.x - margin),
      y: Math.max(0, rect.y - margin),
      width: Math.min(1280, rect.width + margin * 2),
      height: Math.min(900, rect.height + margin * 2),
      scale: 1,
    };
    const r = await send('Page.captureScreenshot', { format: 'png', clip });
    fs.writeFileSync(path.join(OUT, name), Buffer.from(r.data, 'base64'));
    console.log('скриншот:', name);
  };
  const rectOf = sel => send('Runtime.evaluate', {
    expression: `(() => {
      const r = (${SH}).querySelector('${sel}').getBoundingClientRect();
      return JSON.stringify({ x: r.x, y: r.y, width: r.width, height: r.height });
    })()`,
    returnByValue: true,
  }).then(r => JSON.parse(r.result.value));

  const openPanel = async () => {
    await send('Runtime.evaluate', { expression: `window.__acTogglePanel(); 1` });
    await sleep(250);
  };
  const play = async () => {
    // ждём фактического воспроизведения: метр на скриншоте обязан быть живым
    for (let i = 0; i < 12; i++) {
      await send('Runtime.evaluate', {
        expression: `(() => {
          window.__playErr = null;
          const a = document.querySelector('audio');
          if (a) { a.loop = true; a.play().catch(e => { window.__playErr = String(e && e.message || e); }); }
          return 1;
        })()`,
      });
      await sleep(600);
      const st = await send('Runtime.evaluate', {
        expression: `JSON.stringify({
          t: document.querySelector('audio') ? document.querySelector('audio').currentTime : -1,
          paused: document.querySelector('audio') ? document.querySelector('audio').paused : '?',
          ready: document.querySelector('audio') ? document.querySelector('audio').readyState : '?',
          err: window.__playErr,
          netErr: document.querySelector('audio') && document.querySelector('audio').error ? document.querySelector('audio').error.code : null,
        })`,
        returnByValue: true,
      });
      const m = JSON.parse(st.result.value);
      if (Number(m.t) > 0.5) return true;
      if (i === 11) console.log('аудио-диагностика:', st.result.value);
    }
    console.log('ВНИМАНИЕ: аудио не заиграло — метр будет нулевым');
    return false;
  };

  // 1. panel-on: включено, активный плеер, живой метр
  await openPanel();
  await play();
  await shotClip('panel-on.png', await rectOf('#panel'));

  // 2. global-off
  const masterSel = IS_NEW ? '#master' : '#master';
  // в 1.1.0 master — span.switch тоже (pointerdown), в 1.0 не было панели — ок
  await send('Runtime.evaluate', {
    expression: `(${SH}).querySelector('${masterSel}').dispatchEvent(${pd('')}); 1`,
  });
  await sleep(300);
  await shotClip('global-off.png', await rectOf('#panel'));
  await send('Runtime.evaluate', {
    expression: `(${SH}).querySelector('${masterSel}').dispatchEvent(${pd('')}); 1`,
  });
  await sleep(250);

  if (IS_NEW) {
    // 3. site-off и состояния, которых нет в 1.1.0
    await send('Runtime.evaluate', {
      expression: `(${SH}).querySelector('#siteOn').dispatchEvent(${pd('')}); 1`,
    });
    await sleep(300);
    await shotClip('site-off.png', await rectOf('#panel'));
    await send('Runtime.evaluate', {
      expression: `(${SH}).querySelector('#siteOn').dispatchEvent(${pd('')}); 1`,
    });
    await sleep(250);

    // 4. more-open: лимитер, мои пресеты, импорт/экспорт, диагностика, язык/тема
    await send('Runtime.evaluate', { expression: `(${SH}).querySelector('#more').open = true; 1` });
    await sleep(300);
    await shotClip('more-open.png', await rectOf('#panel'));

    // 5. light-theme
    await send('Runtime.evaluate', {
      expression: `(() => {
        const sel = (${SH}).querySelector('#themeSel');
        sel.value = 'light';
        sel.dispatchEvent(new Event('change', { bubbles: true }));
      })()`,
    });
    await sleep(400);
    await shotClip('light-theme.png', await rectOf('#panel'));
    // вернуть тёмную и русский
    await send('Runtime.evaluate', {
      expression: `(() => {
        const sel = (${SH}).querySelector('#themeSel');
        sel.value = 'dark';
        sel.dispatchEvent(new Event('change', { bubbles: true }));
      })()`,
    });
    await sleep(300);

    // 6. en-locale
    await send('Runtime.evaluate', {
      expression: `(() => {
        const sel = (${SH}).querySelector('#langSel');
        sel.value = 'en';
        sel.dispatchEvent(new Event('change', { bubbles: true }));
      })()`,
    });
    await sleep(400);
    await shotClip('en-locale.png', await rectOf('#panel'));
    // вернуть русский
    await send('Runtime.evaluate', {
      expression: `(() => {
        const sel = (${SH}).querySelector('#langSel');
        sel.value = 'ru';
        sel.dispatchEvent(new Event('change', { bubbles: true }));
      })()`,
    });
    await sleep(300);
  }

  // gear.png в after — обновляет README-иконку
  if (IS_NEW) {
    await send('Runtime.evaluate', { expression: `(${SH}).querySelector('#panel').hidden = true; 1` });
    await send('Runtime.evaluate', {
      expression: `(() => {
        const g = (${SH}).querySelector('#gear');
        g.style.left = '560px';
        g.style.top = '700px';
      })()`,
    });
    await sleep(200);
    await shotClip('gear.png', await rectOf('#gear'), 14);
    // обновить корневые README-скриншоты
    fs.copyFileSync(path.join(OUT, 'panel-on.png'), path.join(ROOT, 'docs', 'screenshots', 'panel.png'));
    fs.copyFileSync(path.join(OUT, 'gear.png'), path.join(ROOT, 'docs', 'screenshots', 'gear.png'));
    console.log('README-скриншоты обновлены (panel.png, gear.png)');
  }

  console.log('готово:', OUT);
} finally {
  proc.kill();
  try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 3 }); } catch {}
}
