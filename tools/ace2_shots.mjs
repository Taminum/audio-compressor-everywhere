/* Скриншоты попапа и страницы настроек ACE 2.0 — для визуальной проверки.
 *
 * Браузер тот же изолированный (tools/ace2_lib.mjs): на страницах играет медиа,
 * поэтому изоляция физического вывода доказывается до первого play().
 * Попап открыт вкладкой popup.html?tabId=N; кадр вырезается по ширине настоящей
 * панели (330 CSS px) — Firefox BiDi не меняет окно привилегированных вкладок.
 *
 *   node tools/ace2_shots.mjs             # PNG в reports/shots-ace2/
 *   ACE2_DPR=2 node tools/ace2_shots.mjs  # масштаб 200% (как масштабирование Windows)
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { launch, proveIsolation, extensionUuid, trustedClick, flushLog as log, killOwnFirefox } from './ace2_lib.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VER = JSON.parse(fs.readFileSync(path.join(ROOT, 'src', 'version.json'), 'utf8')).version;
const ZIP = path.join(ROOT, 'dist-release', `audio-compressor-everywhere-${VER}-firefox.zip`);
const OUTDIR = path.join(ROOT, 'reports', 'shots-ace2');
const A = 'http://127.0.0.1';
const B = 'http://127.0.0.2';
// язык интерфейса тестового браузера непредсказуем — задаём принудительно
const LANG = process.env.ACE2_LANG || 'ru';
const DPR2 = process.env.ACE2_DPR === '2';
const SFX = DPR2 ? '@2x' : '';

const ext = { uuid: null, base: null };
const made = [];
let run = null;
let stand = null;
let workDir = null;

const boxOf = ctx => run.evaluate(ctx, '({ w: Math.ceil(document.documentElement.getBoundingClientRect().width), h: Math.ceil(document.documentElement.getBoundingClientRect().height) })');
const shot = async (ctx, name, width = null) => {
  const box = await boxOf(ctx);
  const r = await run.conn.cmd('browsingContext.captureScreenshot', {
    context: ctx,
    origin: 'viewport',
    clip: { type: 'box', x: 0, y: 0, width: width ? Math.min(width, box.w) : box.w, height: box.h },
    format: { type: 'image/png' },
  });
  fs.writeFileSync(path.join(OUTDIR, name + SFX + '.png'), Buffer.from(r.data, 'base64'));
  made.push(name + SFX + '.png');
};
// страницу настроек — в заданную ширину: контейнер ограничиваем, как в узком окне
const narrow = async (ctx, width) => {
  await run.evaluate(ctx, `document.documentElement.style.width = '${width}px'; document.documentElement.style['overflow-x'] = 'hidden'; 1`);
  await sleep(250);
};
const activate = ctx => run.conn.cmd('browsingContext.activate', { context: ctx }).catch(() => {});
const close = ctx => run.conn.cmd('browsingContext.close', { context: ctx }).catch(() => {});

async function popupFor(pageUrl) {
  const pctx = await run.open(ext.base);
  const tabId = await run.evaluate(
    pctx,
    `(async () => { for (const x of await browser.tabs.query({})) {
         if (x.id === undefined) continue;
         try { const f = await browser.webNavigation.getFrame({ tabId: x.id, frameId: 0 });
               if (f && f.url.startsWith(${JSON.stringify(pageUrl)})) return x.id; } catch {}
       } return null; })()`,
  );
  await run.navigate(pctx, `${ext.base}?tabId=${tabId}`);
  await sleep(1500);
  return pctx;
}
async function click(pctx, target, selector) {
  await activate(pctx);
  await trustedClick(run, pctx, selector);
  await sleep(300);
  if (target) await activate(target);
}

async function main() {
  stand = spawn('python', ['-I', path.join(ROOT, 'tools', 'ace2_stand.py')], { stdio: 'ignore' });
  for (let i = 0; i < 15; i++) {
    await sleep(400);
    try {
      if ((await fetch(A + '/embed.html')).ok) break;
    } catch {}
  }
  // преф строковый: число Firefox молча игнорирует
  run = await launch({ port: 9460, extraPrefs: DPR2 ? [['layout.css.devPixelsPerPx', '"2.0"']] : [] });
  const iso = await proveIsolation(run);
  if (!iso.ok) throw new Error('изоляция не доказана — воспроизведение запрещено');
  if (DPR2) {
    // при 200% панель не помещается в окно по высоте — окно тестового браузера выше
    await run.evaluate(iso.ctx, `(() => { const w = Services.wm.getMostRecentWindow('navigator:browser'); w.resizeTo(1400, 1700); return w.innerWidth + 'x' + w.innerHeight; })()`);
    await sleep(600);
  }

  workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ace2-shots-'));
  const xpi = path.join(workDir, 'ace2.xpi');
  fs.copyFileSync(ZIP, xpi);
  const inst = await run.conn.cmd('webExtension.install', { extensionData: { type: 'path', path: xpi } });
  const info = await extensionUuid(run, iso.ctx, inst.extension);
  ext.uuid = info.uuid;
  ext.base = `moz-extension://${info.uuid}/popup/popup.html`;

  const pageUrl = `${A}/player.html?k=shots`;
  const page = await run.open(pageUrl);
  await sleep(1800);

  /* 1. сайт не разрешён */
  const p1 = await popupFor(pageUrl);
  await run.evaluate(p1, `(async () => { await browser.storage.sync.set({ lang: ${JSON.stringify(LANG)}, theme: 'dark', enabled: true }); return 1; })()`);
  await sleep(500);
  await shot(p1, 'popup-not-allowed', 330);

  /* 2. разрешаем кнопкой — работает, метр живой */
  await click(p1, page, '#siteBtn');
  await sleep(3500);
  await activate(page);
  await shot(p1, 'popup-active', 330);

  /* 3. светлая тема и раскрытый блок «Ещё» */
  await run.evaluate(p1, `(async () => { await browser.storage.sync.set({ theme: 'light' }); const m = document.querySelector('#more'); if (m) m.open = true; return 1; })()`);
  await sleep(600);
  await shot(p1, 'popup-active-light-more', 330);
  await run.evaluate(p1, `(async () => { await browser.storage.sync.set({ theme: 'dark' }); const m = document.querySelector('#more'); if (m) m.open = false; return 1; })()`);

  /* 4. чужой источник без CORS — честный статус */
  const pageXUrl = `${A}/player.html?src=${encodeURIComponent(B + '/media/tone.mp4')}&k=shotx`;
  const pageX = await run.open(pageXUrl);
  await sleep(1500);
  const p2 = await popupFor(pageXUrl);
  await sleep(3200);
  await activate(pageX);
  await shot(p2, 'popup-no-signal', 330);
  await close(p2);

  /* 5. встроенный сторонний плеер — отдельная строка разрешения */
  const frameUrl = `${B}/player.html?k=shotframe`;
  const pageEUrl = `${A}/embed.html?src=${encodeURIComponent(frameUrl)}&k=shote`;
  const pageE = await run.open(pageEUrl);
  await sleep(1500);
  const p3 = await popupFor(pageEUrl);
  await sleep(2500);
  await activate(pageE);
  await shot(p3, 'popup-embed', 330);
  await close(p3);

  /* 6. страница настроек: обычная, узкая, светлая */
  const opt = await run.open(`moz-extension://${ext.uuid}/options/options.html`);
  await sleep(900);
  await shot(opt, 'options');
  await narrow(opt, 520);
  await shot(opt, 'options-narrow');
  await run.evaluate(opt, `(async () => { await browser.storage.sync.set({ theme: 'light' }); return 1; })()`);
  await sleep(500);
  await shot(opt, 'options-light-narrow');
}

const watchdog = setTimeout(() => {
  if (stand) stand.kill();
  if (run) killOwnFirefox(run.profile);
  process.exit(2);
}, 150000);

try {
  fs.mkdirSync(OUTDIR, { recursive: true });
  await main();
  log('скриншоты: ' + made.join(', '));
} catch (e) {
  log('ОШИБКА: ' + String((e && e.message) || e));
  process.exitCode = 1;
} finally {
  clearTimeout(watchdog);
  if (run) await run.close();
  if (stand) stand.kill();
  if (workDir) {
    try {
      fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 400 });
    } catch {}
  }
}
