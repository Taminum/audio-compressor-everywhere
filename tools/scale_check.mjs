/* Проверка масштабов 100–200% (ТЗ §4.5): панель без горизонтального скролла,
   значения не обрезаны, контролы в границах; скриншоты для визуальной приёмки.
   Запуск: node tools/scale_check.mjs  (нужен http-сервер на :8000 с test/) */
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(ROOT, 'dist', 'userscript', 'audio-compressor.user.js');
const PAGE = 'http://localhost:8000/testpage.html';
const OUT = path.join(ROOT, 'docs', 'screenshots', 'scale');

const chromeBin =
  process.argv[2] || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';

const source = fs.readFileSync(SCRIPT, 'utf8');
fs.mkdirSync(OUT, { recursive: true });

const SH = "document.getElementById('ac-everywhere-ui').shadowRoot";
let failures = 0;

async function runScale(factor) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), `ac-scale-`));
  const proc = spawn(
    chromeBin,
    [
      `--remote-debugging-port=9243`,
      `--user-data-dir=${profile}`,
      '--no-first-run', '--no-default-browser-check', '--mute-audio',
      '--autoplay-policy=no-user-gesture-required',
      `--force-device-scale-factor=${factor}`,
      '--window-size=1280,900',
      PAGE,
    ],
    { stdio: 'ignore' },
  );
  try {
    let page = null;
    for (let i = 0; i < 60; i++) {
      await sleep(500);
      try {
        const t = await (await fetch(`http://127.0.0.1:9243/json/list`)).json();
        page = t.find(x => x.type === 'page' && x.url.includes('testpage.html'));
        if (page) break;
      } catch {}
    }
    if (!page) throw new Error('страница не найдена');
    const ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('ws')); });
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

    await send('Runtime.enable');
    await send('Page.enable');
    await send('Runtime.evaluate', {
      expression: `localStorage.setItem('__acSettings', '{"lang":"ru"}'); 1`,
    });
    await send('Page.addScriptToEvaluateOnNewDocument', { source });
    await send('Page.reload');
    await sleep(2500);
    await send('Runtime.evaluate', {
      expression: `localStorage.setItem('__acSettings', '{"lang":"ru"}'); 1`,
    });
    await send('Page.reload');
    await sleep(2500);
    await send('Runtime.evaluate', { expression: `window.__acTogglePanel(); 1` });
    await send('Runtime.evaluate', {
      expression: `(() => { const a = document.querySelector('audio'); if (a) { a.loop = true; a.play().catch(() => {}); } } 1`,
    });
    await sleep(2200);

    const r = await send('Runtime.evaluate', {
      expression: `JSON.stringify((() => {
        const panel = (${SH}).querySelector('#panel');
        const pRect = panel.getBoundingClientRect();
        const clipped = [];
        for (const el of panel.querySelectorAll('output, .mini, select, .prof-label')) {
          if (el.scrollWidth > el.clientWidth + 1) clipped.push(el.id || el.className);
        }
        const inView =
          pRect.x >= 0 && pRect.y >= 0 &&
          pRect.right <= window.innerWidth && pRect.bottom <= window.innerHeight;
        return {
          noHScroll: panel.scrollWidth <= panel.clientWidth + 1,
          clipped,
          inView,
          panelRect: [Math.round(pRect.width), Math.round(pRect.height)],
        };
      })())`,
      returnByValue: true,
    });
    const m = JSON.parse(r.result.value);
    const ok = m.noHScroll && m.clipped.length === 0 && m.inView;
    console.log(`${factor * 100}%: панель ${m.panelRect[0]}x${m.panelRect[1]}, ` +
      `hScroll=${!m.noHScroll}, обрезано=[${m.clipped}], в границах=${m.inView}` +
      (ok ? ' ✓' : ' ✗'));
    if (!ok) failures++;

    const rect = JSON.parse((await send('Runtime.evaluate', {
      expression: `(() => { const r = (${SH}).querySelector('#panel').getBoundingClientRect(); return JSON.stringify({ x: r.x, y: r.y, width: r.width, height: r.height }); })()`,
      returnByValue: true,
    })).result.value);
    const clip = {
      x: Math.max(0, rect.x - 10), y: Math.max(0, rect.y - 10),
      width: Math.min(2000, rect.width + 20), height: Math.min(2000, rect.height + 20),
      scale: 1,
    };
    const shot = await send('Page.captureScreenshot', { format: 'png', clip });
    fs.writeFileSync(path.join(OUT, `scale-${Math.round(factor * 100)}.png`), Buffer.from(shot.data, 'base64'));
  } finally {
    proc.kill();
    try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 3 }); } catch {}
  }
}

for (const f of [1, 1.25, 1.5, 2]) {
  await runScale(f);
}
console.log(failures === 0 ? 'SCALE OK' : `SCALE: ${failures} провал(ов)`);
process.exitCode = failures === 0 ? 0 : 2;
