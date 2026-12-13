/* Приёмка ACE 2.3.1 (Firefox 149+, mock cubeb, БЕЗ ЗВУКА).
 *
 * Сценарии (ACE 2.3.1):
 *   1. General → Automatic compatibility (autoCorsGlobal, default=false):
 *      - при OFF /cors/tone.mp4 ждёт ручной Reload ('corsavailable');
 *      - включение Automatic compatibility в Options работает без ручного клика;
 *      - динамический <video><source> + смена src + 302 CORS redirect + ?file= + HEAD 405 -> GET Range:
 *        обеспечивает автоматическую перезагрузку один раз, сохраняет playbackRate/volume, жмёт PCM.
 *   2. Откат на HEAD-OK / GET-fail (/cors-head-only/):
 *      - при autoCorsGlobal=true делает ровно 1 попытку, откатывается к нативному звуку,
 *        сохраняет playbackRate/volume/воспроизведение, БЕЗ цикла;
 *      - detailReason === 'auto_cors_failed', попап показывает осмысленную причину и кнопку Reload.
 *   3. Нейтральная модель сценария A (embedded vs direct, ?file=, 302 без ACAO):
 *      - прямое открытие http://127.0.0.2/player.html?src=/media/tone.mp4?file=public_clip -> active + PCM сжат,
 *        в английском UI попап показывает "Working: 1 player" (без "плеер");
 *      - embedded iframe / player с http://127.0.0.1/redir/tone.mp4?file=public_clip (302 -> B/media без ACAO)
 *        и http://127.0.0.2/media/tone.mp4?file=public_clip: нативный звук цел, detailReason точный
 *        ('redirect_cross_origin' / 'cors_unconfirmed'), в More → Copy diagnostics уходит строго обезличенный JSON
 *        без хостов, URL, путей и значений query;
 *      - совместимость старого бэкапа v2 без autoCorsGlobal + префилл редактора CORS-правил в Options.
 *
 * Запуск: node tools/ace231_check.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { launch, proveIsolation, extensionUuid, trustedClick, flushLog as log, killOwnFirefox } from './ace2_lib.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VER = JSON.parse(fs.readFileSync(path.join(ROOT, 'src', 'version.json'), 'utf8')).version;
const ZIP = path.join(ROOT, 'dist-release', `audio-compressor-everywhere-${VER}-firefox.zip`);
const OUT = path.join(ROOT, 'reports', 'ace231-check.json');
const PORT = 9461;
const A = 'http://127.0.0.1';
const B = 'http://127.0.0.2';

const out = { date: new Date().toISOString(), version: VER, checks: [] };
let failed = 0;
function check(name, ok, detail) {
  out.checks.push({ name, ok: !!ok, detail });
  log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail !== undefined ? ' — ' + JSON.stringify(detail).slice(0, 260) : ''}`);
  if (!ok) failed++;
}

const PROBE = `() => {
  if (window.__t) return;
  const T = window.__t = { taps: [], srcTap: new WeakMap(), ctxs: [], status: null, rec: false, buf: [], loads: 0 };
  const wire = (node, kind) => {
    const c = node.context;
    const an = c.createAnalyser();
    an.fftSize = 1024;
    node.connect(an);
    const tap = { kind, type: node.constructor.name, an, buf: new Float32Array(1024), last: 0, max: 0 };
    T.taps.push(tap);
    T.srcTap.set(node, tap);
  };
  const AC = window.AudioContext;
  if (AC) {
    window.AudioContext = new Proxy(AC, { construct(t, a, nt) { const c = Reflect.construct(t, a, nt); T.ctxs.push(c); return c; } });
    const p = AC.prototype;
    const cmss = p.createMediaStreamSource;
    p.createMediaStreamSource = function (...a) { const n = cmss.apply(this, a); wire(n, 'in'); return n; };
    const conn = AudioNode.prototype.connect;
    AudioNode.prototype.connect = function (d, ...r) { if (d instanceof AudioDestinationNode) wire(this, 'out'); return conn.call(this, d, ...r); };
  }
  const origLoad = HTMLMediaElement.prototype.load;
  HTMLMediaElement.prototype.load = function (...a) { T.loads++; return origLoad.apply(this, a); };
  window.addEventListener('message', e => { if (e.data && e.data.__aceOut === true && e.data.type === 'status') T.status = e.data; });
  setInterval(() => {
    const peaks = [];
    for (const tap of T.taps) {
      tap.an.getFloatTimeDomainData(tap.buf);
      let p = 0;
      for (let i = 0; i < tap.buf.length; i++) { const x = Math.abs(tap.buf[i]); if (x > p) p = x; }
      tap.last = p; if (p > tap.max) tap.max = p;
      peaks.push(+p.toFixed(5));
    }
    const el = (window.t && window.t.el && window.t.el()) || document.querySelector('video, audio');
    if (!T.rec || !el) return;
    const md = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'muted');
    T.buf.push({ t: Math.round(performance.now()), p: peaks, nm: md.get.call(el) ? 1 : 0, ps: el.paused ? 1 : 0 });
  }, 10);
  T.snap = () => {
    const el = (window.t && window.t.el && window.t.el()) || document.querySelector('video, audio');
    const md = el ? Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'muted') : null;
    const kinds = T.taps.map(x => x.kind);
    return {
      status: T.status ? T.status.reason : null,
      detailReason: T.status ? T.status.detailReason : null,
      diag: T.status ? T.status.diag : null,
      loads: T.loads,
      el: el ? {
        paused: el.paused,
        nativeMuted: md.get.call(el),
        t: +el.currentTime.toFixed(2),
        rate: +el.playbackRate.toFixed(2),
        vol: +el.volume.toFixed(2),
        err: el.error ? el.error.code : null,
        crossOrigin: el.getAttribute('crossorigin'),
        src: el.currentSrc || el.src,
      } : null,
      idx: { in: kinds.lastIndexOf('in'), outs: kinds.reduce((a, k, i) => (k === 'out' ? [...a, i] : a), []) },
    };
  };
}`;

function levels(buf, idx) {
  const db = x => (x > 1e-6 ? 20 * Math.log10(x) : -120);
  const inCh = idx.in;
  const outChs = idx.outs || [];
  let nLoud = 0;
  let nQuiet = 0;
  const loud = [];
  const quiet = [];
  for (const s of buf) {
    if (s.ps) continue;
    const pi = s.p[inCh] || 0;
    const po = Math.max(0, ...outChs.map(c => s.p[c] || 0));
    if (pi > 0.35) { nLoud++; loud.push([db(pi), db(po)]); }
    else if (pi > 0.005 && pi < 0.08) { nQuiet++; quiet.push([db(pi), db(po)]); }
  }
  const avg = a => (a.length ? a.reduce((s, v) => s + v, 0) / a.length : null);
  const inRange = (avg(loud.map(x => x[0])) ?? 0) - (avg(quiet.map(x => x[0])) ?? 0);
  const outRange = (avg(loud.map(x => x[1])) ?? 0) - (avg(quiet.map(x => x[1])) ?? 0);
  return { inRange: +inRange.toFixed(2), outRange: +outRange.toFixed(2), nLoud, nQuiet };
}

let run = null;
let stand = null;
let workDir = null;
const watchdog = setTimeout(() => {
  log('HARD TIMEOUT');
  if (stand) stand.kill();
  if (run) { killOwnFirefox(run.profile); try { run.proc.kill(); } catch {} }
  process.exit(2);
}, 180000);

async function waitFor(label, fn, timeout = 10000, every = 200) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    try { last = await fn(); if (last) return last; } catch (e) { last = { __error: e.message }; }
    await sleep(every);
  }
  throw new Error(`TIMEOUT ${label}: last=${JSON.stringify(last).slice(0, 350)}`);
}

try {
  stand = spawn('python', ['-I', path.join(ROOT, 'tools', 'ace2_stand.py')], { stdio: 'ignore' });
  let up = false;
  for (let i = 0; i < 15 && !up; i++) {
    await sleep(300);
    try { up = (await fetch(A + '/embed.html')).ok; } catch {}
  }
  if (!up) throw new Error('stand failed');

  workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ace231-ext-'));
  const r = await launch({ port: PORT });
  run = r;
  const iso = await proveIsolation(r);
  if (!iso.ok) throw new Error('isolation not proven: ' + JSON.stringify(iso.proof));
  check('0. mock-cubeb isolation proven before play', true, iso.proof.prefs);

  const xpi = path.join(workDir, path.basename(ZIP));
  fs.copyFileSync(ZIP, xpi);
  const inst = await r.conn.cmd('webExtension.install', { extensionData: { type: 'path', path: xpi } });
  const info = await extensionUuid(r, iso.ctx, inst.extension);
  await r.conn.cmd('script.addPreloadScript', { functionDeclaration: PROBE });

  const popUrl = `moz-extension://${info.uuid}/popup/popup.html`;
  const optUrl = `moz-extension://${info.uuid}/options/options.html`;
  const extPage = await r.open(optUrl);
  const snap = ctx => r.evaluate(ctx, 'window.__t ? window.__t.snap() : null');
  const activate = ctx => r.conn.cmd('browsingContext.activate', { context: ctx });
  const scrollClick = async (ctx, sel) => {
    await r.evaluate(ctx, `document.querySelector(${JSON.stringify(sel)})?.scrollIntoView({ block: 'center', behavior: 'instant' }); 1`);
    await trustedClick(r, ctx, sel);
  };
  const tabIdOf = async ctx => {
    const href = await r.evaluate(ctx, 'location.href');
    return r.evaluate(extPage, `(async () => {
      const f = await browser.tabs.query({});
      for (const t of f) {
        try { const fr = await browser.webNavigation.getFrame({ tabId: t.id, frameId: 0 });
          if (fr && fr.url === ${JSON.stringify(href)}) return t.id;
        } catch {}
      }
      return null;
    })()`);
  };
  const openPopup = async ctx => {
    const tid = await tabIdOf(ctx);
    const p = await r.open(`${popUrl}?tabId=${tid}`);
    await waitFor('popup ready', () => r.evaluate(p, `(() => {
      const t = document.querySelector('#statusText').textContent;
      return t && t !== '…' && !t.startsWith('No data') && !t.startsWith('Нет данных');
    })()`), 6000);
    return p;
  };

  // Перевести язык расширения на 'en', чтобы проверить фикс "Working: 1 player" и EN UI
  await r.evaluate(extPage, `(async () => { await browser.storage.sync.set({ lang: 'en' }); })()`);
  await waitFor('options ready', () => r.evaluate(extPage, `!!document.querySelector('#autoCorsGlobalSw')`), 5000);
  const initUi = await r.evaluate(extPage, `({ sw: document.querySelector('#autoCorsGlobalSw').checked, sync: null })`);
  const initRaw = await r.evaluate(extPage, `browser.storage.sync.get('autoCorsGlobal')`);
  check('1.0 fresh install has autoCorsGlobal === false by default', initUi.sw === false && (initRaw.autoCorsGlobal === undefined || initRaw.autoCorsGlobal === false), { initUi, initRaw });

  /* === 1. Dynamic player + 302 CORS + ?file= + HEAD 405 -> GET Range (Scenario B) === */
  log('--- Сценарий 1: Auto-CORS OFF -> ON (динамический плеер + ?file= + HEAD 405 -> GET Range) ---');
  // Включить Global mode через клик в Options, но autoCorsGlobal ещё OFF
  await scrollClick(extPage, '.mode-btn[data-mode="global"]');
  await waitFor('global mode enabled', () => r.evaluate(extPage, `browser.storage.sync.get('mode').then(v => v.mode === 'global')`), 6000).catch(async e => {
    const d = await r.evaluate(extPage, `({
      modeErr: document.querySelector('#modeError')?.textContent,
      addErr: document.querySelector('#addError')?.textContent,
      btnCls: document.querySelector('.mode-btn[data-mode="global"]')?.className,
    })`);
    const syncAll = await r.evaluate(extPage, `browser.storage.sync.get(null)`);
    throw new Error(`${e.message} ui=${JSON.stringify(d)} sync=${JSON.stringify(syncAll)}`);
  });

  const pOff = await r.open(`${A}/player.html?src=${encodeURIComponent(B + '/cors/tone.mp4')}`);
  await activate(pOff);
  const sOff = await waitFor('corsavailable when autoCorsGlobal=false', async () => {
    const s = await snap(pOff);
    return s && s.status === 'corsavailable' && s;
  }, 8000);
  check('1.1 with autoCorsGlobal=false, cross-origin CORS waits for manual Reload', sOff.el.nativeMuted === false && sOff.el.crossOrigin === null, sOff);

  // Теперь включаем General -> Automatic compatibility в Options (#autoCorsGlobalSw)
  await scrollClick(extPage, '#autoCorsGlobalSw');
  await waitFor('autoCorsGlobal true', () => r.evaluate(extPage, `browser.storage.sync.get('autoCorsGlobal').then(v => v.autoCorsGlobal === true)`), 5000);

  // Динамический <video><source> через DOM на /embed.html + rate=1.25 + volume=0.7
  const pDyn = await r.open(`${A}/embed.html?k=dyn`);
  await activate(pDyn);
  await r.evaluate(pDyn, `(() => {
    const v = document.createElement('video');
    v.loop = true; v.playsInline = true; v.volume = 0.7; v.playbackRate = 1.25;
    const srcEl = document.createElement('source');
    srcEl.src = ${JSON.stringify(B + '/cors/tone.mp4')};
    srcEl.type = 'video/mp4';
    v.appendChild(srcEl);
    document.body.appendChild(v);
    window.t = { el: () => v };
    v.play();
  })()`);
  const sDyn1 = await waitFor('dynamic <source> auto-CORS active without manual Reload', async () => {
    const s = await snap(pDyn);
    return s && s.status === 'active' && s.el.t > 0.25 && s;
  }, 10000);
  await r.evaluate(pDyn, `window.__t.buf = []; window.__t.rec = true;`);
  await sleep(4300);
  await r.evaluate(pDyn, `window.__t.rec = false;`);
  const dynLvl1 = levels(await r.evaluate(pDyn, `window.__t.buf`), sDyn1.idx);
  check('1.2 dynamic <video><source> compresses automatically without Reload (rate/vol preserved)',
    sDyn1.el.crossOrigin === 'anonymous' && sDyn1.el.nativeMuted === true && sDyn1.el.rate === 1.25 && sDyn1.el.vol === 0.7 && dynLvl1.inRange > 15 && dynLvl1.outRange <= dynLvl1.inRange - 8,
    { el: sDyn1.el, dynLvl1 });

  // Смена src на 302 редирект + ?file=demo1 + HEAD 405 -> GET Range (второй ролик)
  await r.evaluate(pDyn, `(() => {
    const v = window.t.el();
    v.src = ${JSON.stringify(A + '/redir-cors-no-head/tone.mp4?file=demo1')};
    v.play();
  })()`);
  const sDyn2 = await waitFor('redirect + HEAD 405 -> GET Range auto-CORS active', async () => {
    const s = await snap(pDyn);
    return s && s.status === 'active' && s.el.src.includes('redir-cors-no-head') && s.el.t > 0.2 && s;
  }, 10000);
  await r.evaluate(pDyn, `window.__t.buf = []; window.__t.rec = true;`);
  await sleep(4300);
  await r.evaluate(pDyn, `window.__t.rec = false;`);
  const dynLvl2 = levels(await r.evaluate(pDyn, `window.__t.buf`), sDyn2.idx);
  check('1.3 src change -> 302 redirect + ?file= + HEAD 405 -> GET Range auto-compresses',
    dynLvl2.inRange > 15 && dynLvl2.outRange <= dynLvl2.inRange - 8 && sDyn2.diag && sDyn2.diag.probe && sDyn2.diag.probe.method === 'GET_RANGE' && sDyn2.diag.probe.redirected === true && sDyn2.diag.hasQuery === true,
    { dynLvl2, diag: sDyn2.diag });

  // Проверяем EN pluralization в попапе на активном плеере ("Working: 1 player", НЕТ "плеер")
  const popDyn = await openPopup(pDyn);
  const popDynText = await waitFor('popup EN active status', () => r.evaluate(popDyn, `(() => {
    const t = document.querySelector('#statusText').textContent;
    return t && !/no media/i.test(t) ? t : null;
  })()`), 5000).catch(() => r.evaluate(popDyn, `document.querySelector('#statusText').textContent`));
  check('1.4 popup EN active status says "Working: 1 player" without Russian word', popDynText === 'Working: 1 player', popDynText);

  /* === 2. HEAD-OK / GET-fail rollback without loop === */
  log('--- Сценарий 2: HEAD-OK / GET-fail (/cors-head-only/) откат без цикла ---');
  const pFail = await r.open(`${A}/player.html?src=${encodeURIComponent(B + '/cors-head-only/tone.mp4')}`);
  await activate(pFail);
  await r.evaluate(pFail, `(() => { const v = window.t.el(); v.volume = 0.8; v.playbackRate = 1.5; })()`);
  const sFail = await waitFor('auto_cors_failed rollback', async () => {
    const s = await snap(pFail);
    return s && s.status === 'nosignal' && s.detailReason === 'auto_cors_failed' && !s.el.paused && s.el.t > 0.3 && s;
  }, 10000);
  const loadsBefore = sFail.loads;
  await sleep(1200);
  const sFailLater = await snap(pFail);
  const popFail = await openPopup(pFail);
  const popFailUi = await r.evaluate(popFail, `({
    status: document.querySelector('#statusText').textContent,
    reloadHidden: document.querySelector('#corsReloadBtn').hidden,
    siteBtn: document.querySelector('#siteBtn').textContent,
  })`);
  check('2.1 HEAD-OK/GET-fail reverts cleanly once, zero loop, rate/vol/audio preserved',
    sFail.el.nativeMuted === false && sFail.el.crossOrigin === null && sFailLater.loads === loadsBefore && sFailLater.el.t > sFail.el.t && sFailLater.el.rate === 1.5 && sFailLater.el.vol === 0.8 && !popFailUi.reloadHidden && /Auto-CORS/.test(popFailUi.status),
    { sFail, sFailLater, popFailUi });

  /* === 3. Neutral Scenario A (direct vs embedded 302/?file= без ACAO) + anonymized Copy diagnostics === */
  log('--- Сценарий 3: нейтральный сценарий A (direct vs embedded) и обезличенная диагностика ---');
  const pDirectB = await r.open(`${B}/player.html?src=${encodeURIComponent('/media/tone.mp4?file=public_clip')}`);
  await activate(pDirectB);
  const sDirect = await waitFor('direct same-origin active even with ?file=', async () => {
    const s = await snap(pDirectB);
    return s && s.status === 'active' && s.el.t > 0.2 && s;
  }, 9000);
  await r.evaluate(pDirectB, `window.__t.buf = []; window.__t.rec = true;`);
  await sleep(4300);
  await r.evaluate(pDirectB, `window.__t.rec = false;`);
  const dirLvl = levels(await r.evaluate(pDirectB, `window.__t.buf`), sDirect.idx);
  check('3.1 direct same-origin ?file= without ACAO is captured and compressed', sDirect.el.nativeMuted === true && dirLvl.inRange > 15 && dirLvl.outRange <= dirLvl.inRange - 8, { sDirect: sDirect.el, dirLvl });

  const pRedirNoCors = await r.open(`${A}/player.html?src=${encodeURIComponent(A + '/redir/tone.mp4?file=public_clip')}`);
  await activate(pRedirNoCors);
  const sRedir = await waitFor('redirect_cors_unconfirmed detected', async () => {
    const s = await snap(pRedirNoCors);
    return s && s.status === 'nosignal' && s.detailReason === 'redirect_cors_unconfirmed' && s.el.t > 0.2 && s;
  }, 9000);
  check('3.2 same-origin -> 302 -> cross-origin without ACAO keeps native audio and sets redirect_cors_unconfirmed',
    sRedir.el.nativeMuted === false && !sRedir.el.paused && sRedir.diag.probe && sRedir.diag.probe.opaqueredirect === true,
    sRedir.diag);

  const pEmbNoCors = await r.open(`${A}/player.html?src=${encodeURIComponent(B + '/media/tone.mp4?file=public_clip')}`);
  await activate(pEmbNoCors);
  const sEmb = await waitFor('cors_unconfirmed on embedded ?file= without ACAO', async () => {
    const s = await snap(pEmbNoCors);
    return s && s.status === 'nosignal' && s.detailReason === 'cors_unconfirmed' && s;
  }, 9000);

  const popDiag = await openPopup(pEmbNoCors);
  // Проверка текста статуса и реального клика Copy diagnostics через перехват writeText перед trustedClick
  await r.evaluate(popDiag, `(() => {
    window.__copiedDiag = null;
    navigator.clipboard.writeText = async txt => { window.__copiedDiag = txt; };
  })()`);
  await scrollClick(popDiag, '#more summary');
  await scrollClick(popDiag, '#copyDiagBtn');
  const diagCopyRes = await waitFor('copyDiagBtn copied', () => r.evaluate(popDiag, `window.__copiedDiag ? ({ txt: window.__copiedDiag, btn: document.querySelector('#copyDiagBtn').textContent, status: document.querySelector('#statusText').textContent }) : null`), 4000);
  let parsedDiag = null;
  try { parsedDiag = JSON.parse(diagCopyRes.txt); } catch {}
  const leakFree =
    !!parsedDiag &&
    !/127\.0\.0\.|tone\.mp4|player\.html|public_clip|file=|https?:\/\//i.test(diagCopyRes.txt) &&
    parsedDiag.detailReason === 'cors_unconfirmed' &&
    parsedDiag.hasQuery === true &&
    parsedDiag.originRelation === 'cross-origin' &&
    parsedDiag.captureStreamReady === true &&
    typeof parsedDiag.permissions?.allUrls === 'boolean';
  check('3.3 Copy diagnostics exports anonymized JSON (zero URLs/hosts/paths/queries)',
    leakFree && diagCopyRes.btn === 'Copied' && /CORS unconfirmed/i.test(diagCopyRes.status),
    { parsedDiag, status: diagCopyRes.status });

  // Также проверим кнопку Copy anonymized JSON в Options -> Diagnostics
  await r.evaluate(extPage, `(() => {
    window.__copiedOptDiag = null;
    navigator.clipboard.writeText = async txt => { window.__copiedOptDiag = txt; };
  })()`);
  await scrollClick(extPage, '[data-nav="diag"]');
  await scrollClick(extPage, '#diagCopyAnonBtn');
  const optDiagTxt = await waitFor('options diagCopyAnonBtn copied', () => r.evaluate(extPage, `window.__copiedOptDiag`), 4000);
  const optLeakFree = !/127\.0\.0\.|tone\.mp4|player\.html|public_clip|https?:\/\//i.test(optDiagTxt);
  check('3.4 Options -> Copy anonymized JSON has zero host/URL/query leaks', optLeakFree, optDiagTxt.slice(0, 220));

  /* === 4. Prefill Options CORS editor + v2 backup backward compatibility === */
  log('--- Сценарий 4: Prefill редактора CORS-правил + обратная совместимость v2 бэкапа ---');
  const pCache = await r.open(`${A}/player.html?src=${encodeURIComponent(B + '/cache/tone.mp4')}`);
  await activate(pCache);
  await waitFor('noCorsResources /cache/', async () => (await snap(pCache))?.status === 'nosignal', 9000);
  const popCache = await openPopup(pCache);
  await waitFor('bridgeEditBtn visible for stable public URL', () => r.evaluate(popCache, `!document.querySelector('#bridgeEditBtn').hidden`), 5000);
  await scrollClick(popCache, '#bridgeEditBtn');
  const prefillCtx = await waitFor('corsPrefill tab opened', async () => {
    const cs = await r.contexts();
    const hit = cs.find(c => c.url && c.url.includes('/options/options.html#cors'));
    return hit ? hit.context : null;
  }, 6000);
  const prefillVals = await waitFor('corsPrefill inputs populated', () => r.evaluate(prefillCtx, `(() => {
    const p = document.querySelector('#rulePageIn')?.value;
    const c = document.querySelector('#ruleCdnIn')?.value;
    const t = document.querySelector('#ruleTargetIn')?.value;
    const navCors = document.querySelector('[data-nav="cors"]')?.classList.contains('active');
    return p && c && t && navCors ? { p, c, t, navCors } : null;
  })()`), 5000);
  const prefillCleared = await r.evaluate(prefillCtx, `browser.storage.session.get('corsPrefill').then(v => v.corsPrefill === undefined)`);
  // Проверим также импорт v2 JSON без autoCorsGlobal
  const v2Back = await r.evaluate(extPage, `(() => {
    const p = window.__aceOptions.parseImportJson(JSON.stringify({ schemaVersion: 2, mode: 'allowlist', preset: 'soft', threshold: -35, knee: 30, ratio: 4, attack: 0.005, release: 0.3, makeupGain: 0 }), false);
    return p && p.kind === 'backup' && p.settings.autoCorsGlobal === false;
  })()`);
  check('4.1 CORS rule prefill opened and v2 backup defaults autoCorsGlobal=false',
    prefillVals.p === A && prefillVals.c === B && prefillVals.t === (B + '/cache/tone.mp4') && prefillCleared && v2Back === true,
    { prefillVals, prefillCleared, v2Back });

} catch (e) {
  check('FATAL', false, String((e && e.stack) || e));
} finally {
  clearTimeout(watchdog);
  if (run) {
    try { await run.close(); } catch {}
    killOwnFirefox(run.profile);
  }
  if (stand) stand.kill();
  if (workDir) { try { fs.rmSync(workDir, { recursive: true, force: true }); } catch {} }
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify({ ...out, failed }, null, 2));
  log(`DONE failed=${failed} total=${out.checks.length}`);
  process.exit(failed ? 1 : 0);
}
