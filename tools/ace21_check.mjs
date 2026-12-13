/* Целевая проверка новых возможностей ACE 2.1 (Firefox 162+, mock cubeb, БЕЗ ЗВУКА).
 *
 * Проверяет:
 *   1. CDN без crossorigin:
 *      - сервер отдает ACAO (прямо и через 302): HEAD-проба → статус corsavailable → кнопка «Перезагрузить» → сжатие с сохранением позиции/громкости/состояния;
 *      - кэш Firefox при переходе no-cors → cors;
 *      - HEAD с ACAO, но GET без ACAO (/cors-head-only/): откат crossorigin без зацикливания, оригинал играет;
 *      - сервер без ACAO (/media/): кнопка не появляется, оригинал играет;
 *      - экспериментальный auto-CORS (выкл. по умолчанию): при включении ставит crossorigin до загрузки и откатывается при ошибке.
 *   2. Новые классы плееров:
 *      - about:srcdoc и about:blank iframe на разрешенном сайте → сжимаются;
 *      - sandboxed srcdoc без allow-same-origin (opaque origin 'null') → НЕ наследует доступ;
 *      - detached new Audio() → сжимается через play()-хук, освобождается при pause().
 *   3. Режимы и пакетные права:
 *      - режим по умолчанию = allowlist;
 *      - переключение в global через Options → оба origin работают, исключение сайта (включая iframe с исключенного хоста) останавливает обработку;
 *      - дефолтные исключения (youtube.com, twitch.tv, netflix.com) присутствуют;
 *      - пакетное добавление в Options;
 *      - возврат в allowlist отзывает разрешение на все сайты.
 *
 * Запуск: node tools/ace21_check.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  launch,
  proveIsolation,
  extensionUuid,
  trustedClick,
  flushLog as log,
  killOwnFirefox,
} from './ace2_lib.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VER = JSON.parse(fs.readFileSync(path.join(ROOT, 'src', 'version.json'), 'utf8')).version;
const ZIP = path.join(ROOT, 'dist-release', `audio-compressor-everywhere-${VER}-firefox.zip`);
const OUT = path.join(ROOT, 'reports', 'ace21-check.json');
const PORT = 9453;
const A = 'http://127.0.0.1';
const B = 'http://127.0.0.2';

const out = { date: new Date().toISOString(), version: VER, checks: [] };
let failed = 0;
function check(name, ok, detail) {
  out.checks.push({ name, ok: !!ok, detail });
  log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail !== undefined ? ' — ' + JSON.stringify(detail).slice(0, 240) : ''}`);
  if (!ok) failed++;
}

const PROBE = `() => {
  if (window.__t) return;
  const T = window.__t = {
    taps: [], srcTap: new WeakMap(), ctx: 0, ctxs: [], cap: 0, capStd: 0, capMoz: 0,
    vc: 0, status: null, lastT: null, adv: 0, rec: false, buf: [],
  };
  const wire = (node, kind) => {
    const c = node.context;
    const an = c.createAnalyser();
    an.fftSize = 1024;
    node.connect(an);
    const tap = { kind, type: node.constructor.name, an, buf: new Float32Array(1024), last: 0, max: 0, disc: false };
    T.taps.push(tap);
    T.srcTap.set(node, tap);
  };
  const AC = window.AudioContext;
  if (AC) {
    window.AudioContext = new Proxy(AC, {
      construct(t, a, nt) { const c = Reflect.construct(t, a, nt); T.ctx++; T.ctxs.push(c); return c; },
    });
    const p = AC.prototype;
    const cmss = p.createMediaStreamSource;
    p.createMediaStreamSource = function (...a) { const n = cmss.apply(this, a); wire(n, 'in'); return n; };
    const disc = AudioNode.prototype.disconnect;
    AudioNode.prototype.disconnect = function (...a) { const t = T.srcTap.get(this); if (t) t.disc = true; return disc.apply(this, a); };
    const conn = AudioNode.prototype.connect;
    AudioNode.prototype.connect = function (d, ...r) { if (d instanceof AudioDestinationNode) wire(this, 'out'); return conn.call(this, d, ...r); };
  }
  const MP = HTMLMediaElement.prototype;
  for (const k of ['captureStream', 'mozCaptureStream']) {
    const f = MP[k];
    if (typeof f === 'function') MP[k] = function (...a) { T.cap++; if (k === 'captureStream') T.capStd++; else T.capMoz++; return f.apply(this, a); };
  }
  window.addEventListener('message', e => {
    const d = e.data;
    if (d && d.__aceOut === true && d.type === 'status') T.status = d;
  });
  document.addEventListener('volumechange', () => { T.vc++; }, true);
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
    if (el) { const ct = el.currentTime; if (T.lastT !== null && ct >= T.lastT) T.adv += ct - T.lastT; T.lastT = ct; }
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
      stats: T.status ? T.status.stats : null,
      ctx: T.ctx, cap: T.cap, capStd: T.capStd, capMoz: T.capMoz,
      inLive: T.taps.filter(x => x.kind === 'in' && !x.disc).length,
      outLive: T.taps.filter(x => x.kind === 'out' && x.type === 'GainNode' && !x.disc).length,
      ctxStates: T.ctxs.map(c => c.state),
      ace: !!window.__ace2,
      el: el ? {
        paused: el.paused, muted: el.muted, nativeMuted: md.get.call(el),
        volume: el.volume, t: +el.currentTime.toFixed(2), adv: +T.adv.toFixed(1),
        err: el.error ? el.error.code : null, crossOrigin: el.getAttribute('crossorigin'),
        src: el.currentSrc || el.src, rs: el.readyState,
      } : null,
      taps: T.taps.map(x => ({ kind: x.kind, type: x.type, last: +x.last.toFixed(4), max: +x.max.toFixed(4) })),
      idx: { in: kinds.lastIndexOf('in'), outs: T.taps.map((x, i) => (x.kind === 'out' && x.type === 'GainNode' ? i : -1)).filter(i => i >= 0) },
    };
  };
}`;

const db = v => (v <= 0 ? -120 : +(20 * Math.log10(v)).toFixed(2));
const median = a => { const s = [...a].sort((x, y) => x - y); return s.length ? s[s.length >> 1] : NaN; };
function levels(buf, idx) {
  const loud = [], quiet = [];
  let mode = null, since = 0;
  for (const s of buf) {
    if (s.ps || s.nm !== 1) continue;
    const i = s.p[idx.in];
    let o = 0;
    for (const k of idx.outs) if (s.p[k] > o) o = s.p[k];
    const m = i > 0.25 ? 'loud' : i < 0.1 ? 'quiet' : null;
    if (m !== mode) { mode = m; since = s.t; }
    if (!m || s.t - since < 350) continue;
    (m === 'loud' ? loud : quiet).push({ i, o });
  }
  const inL = db(median(loud.map(x => x.i))), inQ = db(median(quiet.map(x => x.i)));
  const outL = db(median(loud.map(x => x.o))), outQ = db(median(quiet.map(x => x.o)));
  return { inRange: +(inL - inQ).toFixed(2), outRange: +(outL - outQ).toFixed(2), nLoud: loud.length, nQuiet: quiet.length };
}

let run = null;
let stand = null;
let workDir = null;
const watchdog = setTimeout(() => {
  log('HARD TIMEOUT — останавливаю всё');
  if (stand) stand.kill();
  if (run) { killOwnFirefox(run.profile); try { run.proc.kill(); } catch {} }
  process.exit(2);
}, 240000);

const snap = ctx => run.evaluate(ctx, 'window.__t ? window.__t.snap() : null');
const activate = ctx => run.conn.cmd('browsingContext.activate', { context: ctx });
const close = ctx => run.conn.cmd('browsingContext.close', { context: ctx }).catch(() => {});
async function scrollClick(ctx, sel) {
  await run.evaluate(ctx, `document.querySelector(${JSON.stringify(sel)})?.scrollIntoView({ block: 'center', behavior: 'instant' }); 1`);
  await trustedClick(run, ctx, sel);
}
async function waitFor(label, fn, timeout = 9000, every = 200) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    try { last = await fn(); if (last) return last; } catch (e) { last = { __error: e.message }; }
    await sleep(every);
  }
  throw new Error(`TIMEOUT ${label}: last=${JSON.stringify(last).slice(0, 300)}`);
}
async function measure(ctx, ms = 4200) {
  await run.evaluate(ctx, 'window.__t.buf = []; window.__t.rec = true; 1');
  await sleep(ms);
  return run.evaluate(ctx, 'window.__t.rec = false; window.__t.buf');
}

try {
  stand = spawn('python', ['-I', path.join(ROOT, 'tools', 'ace2_stand.py')], { stdio: 'ignore' });
  let up = false;
  for (let i = 0; i < 15 && !up; i++) {
    await sleep(300);
    try { up = (await fetch(A + '/embed.html')).ok; } catch {}
  }
  if (!up) throw new Error('stand failed to start');

  run = await launch({ port: PORT });
  const iso = await proveIsolation(run);
  if (!iso.ok) throw new Error('isolation not proven: ' + JSON.stringify(iso.proof));
  check('0. isolation proven before play', true, iso.proof.prefs);

  workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ace21-ext-'));
  const xpi = path.join(workDir, path.basename(ZIP));
  fs.copyFileSync(ZIP, xpi);
  const inst = await run.conn.cmd('webExtension.install', { extensionData: { type: 'path', path: xpi } });
  const info = await extensionUuid(run, iso.ctx, inst.extension);
  const base = `moz-extension://${info.uuid}/popup/popup.html`;
  const optUrl = `moz-extension://${info.uuid}/options/options.html`;
  const extPage = await run.open(optUrl);
  await run.conn.cmd('script.addPreloadScript', { functionDeclaration: PROBE });

  const tabIdOf = async ctx => {
    const href = await run.evaluate(ctx, 'location.href');
    return run.evaluate(extPage, `(async () => {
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
    const p = await run.open(`${base}?tabId=${tid}`);
    await waitFor('popup ready', () => run.evaluate(p, `document.querySelector('#statusText').textContent !== '…'`), 5000);
    return p;
  };
  const popState = p => run.evaluate(p, `({
    status: document.querySelector('#statusText').textContent,
    siteBtn: document.querySelector('#siteBtn').textContent,
    corsReloadHidden: document.querySelector('#corsReloadBtn').hidden,
    autoCorsHidden: document.querySelector('#autoCorsRow').hidden,
    autoCorsChecked: document.querySelector('#autoCorsSw').checked,
    frameRowHidden: document.querySelector('#frameRow').hidden,
    frameLabel: document.querySelector('#frameLabel').textContent,
    frameBtn: document.querySelector('#frameBtn').textContent,
  })`);

  /* === 1. CDN без crossorigin (сервер отдает ACAO) === */
  log('--- 1. CDN без crossorigin (HEAD + явная перезагрузка + откат + auto-CORS) ---');
  const p1 = await run.open(`${A}/player.html?src=${encodeURIComponent(B + '/cors/tone.mp4')}&k=c1`);
  await activate(p1);
  const pop1 = await openPopup(p1);
  await trustedClick(run, pop1, '#siteBtn');
  await waitFor('corsavailable on direct CDN without crossorigin', async () => {
    const ps = await popState(pop1);
    return ps.corsReloadHidden === false && /CORS/i.test(ps.status) && ps;
  }, 8000);
  const beforeReload = await snap(p1);
  check('1.1 direct cross-origin MP4 without crossorigin (server ACAO): detected via HEAD, native intact', beforeReload.status === 'corsavailable' && beforeReload.el.nativeMuted === false && beforeReload.el.t > 0.2, { status: beforeReload.status, el: beforeReload.el });
  await run.evaluate(p1, `window.t.el().volume = 0.6; 1`);
  await activate(p1);
  await trustedClick(run, pop1, '#corsReloadBtn');
  const afterReload = await waitFor('active after cors reload', async () => {
    const s = await snap(p1);
    return s.status === 'active' && s.el.t > 0.2 && s;
  }, 9000);
  const rng1 = levels(await measure(p1, 4500), afterReload.idx);
  check('1.2 explicit CORS reload: compressed, volume preserved, crossOrigin=anonymous', afterReload.el.crossOrigin === 'anonymous' && Math.abs(afterReload.el.volume - 0.6) < 0.01 && rng1.inRange > 15 && rng1.outRange <= 8, { el: afterReload.el, rng1 });
  await close(pop1);
  await close(p1);

  /* 1b. Redirect 302 (ACAO) без crossorigin */
  const p1r = await run.open(`${A}/player.html?src=${encodeURIComponent('/redir-cors/tone.mp4')}&k=r1`);
  await activate(p1r);
  const pop1r = await openPopup(p1r);
  await waitFor('corsavailable on 302 ACAO without crossorigin', async () => {
    const ps = await popState(pop1r);
    return ps.corsReloadHidden === false && ps;
  }, 8000);
  await activate(p1r);
  await trustedClick(run, pop1r, '#corsReloadBtn');
  const afterRedir = await waitFor('active after 302 cors reload', async () => {
    const s = await snap(p1r);
    return s.status === 'active' && s;
  }, 9000);
  check('1.3 same-origin -> 302 (ACAO) -> cross-origin without crossorigin: reloaded & active', afterRedir.status === 'active' && afterRedir.el.crossOrigin === 'anonymous', { status: afterRedir.status, el: afterRedir.el });
  await close(pop1r);
  await close(p1r);

  /* 1c. HEAD с ACAO, но GET без ACAO (/cors-head-only/) -> откат crossorigin без зацикливания */
  const pFail = await run.open(`${A}/player.html?src=${encodeURIComponent(B + '/cors-head-only/tone.mp4')}&k=f1`);
  await activate(pFail);
  const popFail = await openPopup(pFail);
  await waitFor('corsavailable on cors-head-only', async () => {
    const ps = await popState(popFail);
    return ps.corsReloadHidden === false && ps;
  }, 8000);
  await activate(pFail);
  await trustedClick(run, popFail, '#corsReloadBtn');
  const reverted = await waitFor('reverted after GET CORS failure', async () => {
    const s = await snap(pFail);
    return s.status === 'nosignal' && s.el.crossOrigin === null && s.el.t > 0.3 && s;
  }, 9000);
  const psAfterFail = await popState(popFail);
  check('1.4 HEAD ACAO + GET no-ACAO: reverts crossorigin, restores native, no loop', reverted.el.err === null && reverted.el.nativeMuted === false && psAfterFail.corsReloadHidden === true, { status: reverted.status, el: reverted.el, psAfterFail });
  await close(popFail);
  await close(pFail);

  /* 1d. Экспериментальный auto-CORS (выкл по умолчанию → вкл для 127.0.0.1) */
  const pAuto = await run.open(`${A}/player.html?k=a1`);
  await activate(pAuto);
  const popAuto = await openPopup(pAuto);
  const psAuto0 = await popState(popAuto);
  check('1.5 experimental auto-CORS is OFF by default', psAuto0.autoCorsHidden === false && psAuto0.autoCorsChecked === false, psAuto0);
  await run.evaluate(popAuto, `document.querySelector('#more').open = true; 1`);
  await scrollClick(popAuto, '#autoCorsSw');
  await sleep(300);
  await activate(pAuto);
  await run.evaluate(pAuto, `window.t.setSrc('${B}/cors/tone.mp4'); 1`);
  const autoOk = await waitFor('auto-CORS compresses before load', async () => {
    const s = await snap(pAuto);
    return s.status === 'active' && s.el.crossOrigin === 'anonymous' && s;
  }, 9000);
  check('1.6 auto-CORS enabled: sets crossorigin before load → compresses without manual reload', autoOk.status === 'active' && autoOk.el.crossOrigin === 'anonymous', autoOk.el);
  await run.evaluate(pAuto, `window.t.setSrc('${B}/media/tone.mp4'); 1`);
  const autoFallback = await waitFor('auto-CORS fallback on no-ACAO', async () => {
    const s = await snap(pAuto);
    return s.status === 'nosignal' && s.el.crossOrigin === null && s.el.t > 0.3 && s;
  }, 9000);
  check('1.7 auto-CORS fallback on non-CORS URL: strips crossorigin and plays natively', autoFallback.el.err === null && autoFallback.el.nativeMuted === false, autoFallback.el);
  // отключаем auto-CORS обратно
  await scrollClick(popAuto, '#autoCorsSw');
  await close(popAuto);
  await close(pAuto);

  /* === 2. srcdoc / about:blank / sandbox opaque / detached new Audio() === */
  log('--- 2. srcdoc / about:blank / sandbox / detached Audio ---');
  const pHost = await run.open(`${A}/player.html?src=${encodeURIComponent('/media/silence.wav')}`);
  await activate(pHost);
  const srcdocSetup = await run.evaluate(pHost, `new Promise(resolve => {
    document.body.innerHTML = '';
    const f = document.createElement('iframe');
    f.id = 'srcdoc-ok';
    f.onload = () => resolve({ outer: f.outerHTML, cwUrl: f.contentWindow.location.href, cwHtml: f.contentDocument.body.innerHTML });
    f.srcdoc = '<!doctype html><body><video id="m" src="http://127.0.0.1/media/tone.mp4" autoplay loop playsinline></video></body>';
    document.body.appendChild(f);
  })`);
  log('srcdocSetup: ' + JSON.stringify(srcdocSetup));
  const srcdocCtx = await waitFor('srcdoc frame', async () => {
    const p = (await run.contexts()).find(c => c.url.startsWith(`${A}/player.html`));
    return p && p.children && p.children[0] ? p.children[0].context : null;
  }, 6000);
  let lastDiag = null;
  const srcdocSnap = await waitFor('srcdoc active', async () => {
    const r = await run.evaluate(srcdocCtx, `(() => {
      const v = document.querySelector('video');
      if (!v) return { noVideo: true, url: location.href, html: document.documentElement.innerHTML.slice(0, 120) };
      const md = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'muted');
      return {
        url: location.href, origin: window.origin,
        ace: !!window.__ace2, relay: !!window.__acRelay,
        nativeMuted: md.get.call(v), ownMuted: Object.prototype.hasOwnProperty.call(v, 'muted'),
        t: +v.currentTime.toFixed(2), paused: v.paused,
      };
    })()`);
    lastDiag = r;
    return r && r.ace && r.nativeMuted === true ? r : false;
  }, 6000).catch(async e => {
    const tid = await tabIdOf(pHost);
    const frames = await run.evaluate(extPage, `(async () => browser.webNavigation.getAllFrames({ tabId: ${tid} }))()`);
    throw new Error(`${e.message} diag=${JSON.stringify(lastDiag)} frames=${JSON.stringify(frames)}`);
  });
  check('2.1 about:srcdoc iframe on allowed site: compressed', srcdocSnap.ace && srcdocSnap.nativeMuted === true, srcdocSnap);

  // about:blank iframe, наполняемый родителем (наследует origin http://127.0.0.1)
  await run.evaluate(pHost, `(() => {
    const f = document.createElement('iframe');
    f.id = 'blank-ok';
    f.src = 'about:blank';
    document.body.appendChild(f);
    f.contentDocument.open();
    f.contentDocument.write('<video id="m" src="http://127.0.0.1/media/tone.mp4" autoplay loop playsinline></video>');
    f.contentDocument.close();
    return 1;
  })()`);
  const blankSnap = await waitFor('about:blank active', async () => {
    const p = (await run.contexts()).find(c => c.context === pHost);
    const ch = (p && p.children || []).find(x => x.url === 'about:blank');
    if (!ch) return false;
    const r = await run.evaluate(ch.context, `(() => {
      const v = document.querySelector('video');
      if (!v) return null;
      const md = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'muted');
      return { ace: !!window.__ace2, nativeMuted: md.get.call(v), origin: window.origin };
    })()`);
    return r && r.ace && r.nativeMuted === true ? r : false;
  }, 8000);
  check('2.1b about:blank iframe on allowed site: compressed', blankSnap.ace && blankSnap.nativeMuted === true, blankSnap);

  // sandbox="allow-scripts" без allow-same-origin → непрозрачный origin ('null')
  await run.evaluate(pHost, `new Promise(resolve => {
    const f = document.createElement('iframe');
    f.id = 'srcdoc-sandbox';
    f.setAttribute('sandbox', 'allow-scripts');
    f.onload = () => resolve(1);
    f.srcdoc = '<video id="m" src="http://127.0.0.1/media/tone.mp4" autoplay loop playsinline></video>';
    document.body.appendChild(f);
  })`);
  const sbCtx = await waitFor('sandbox frame', async () => {
    const p = (await run.contexts()).find(c => c.context === pHost);
    return p && p.children && p.children.length >= 3 ? p.children[2].context : null;
  }, 6000);
  await sleep(2000);
  const sbSnap = await run.evaluate(sbCtx, `(() => {
    const v = document.querySelector('video');
    const md = v ? Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'muted') : null;
    return { origin: window.origin, ace: !!window.__ace2, nativeMuted: md ? md.get.call(v) : null, paused: v ? v.paused : null };
  })()`);
  check('2.2 sandboxed srcdoc (opaque origin): NOT injected, native untouched', !sbSnap.ace && sbSnap.origin === 'null' && sbSnap.nativeMuted === false, sbSnap);
  await close(pHost);

  // detached new Audio()
  const pDet = await run.open(`${A}/embed.html`);
  await activate(pDet);
  await run.evaluate(pDet, `(() => {
    document.body.innerHTML = '';
    const a = new Audio('/media/tone.mp4');
    a.loop = true;
    window.t = { el: () => a };
    a.play();
    return 1;
  })()`);
  let lastDet = null;
  const detActive = await waitFor('detached Audio active', async () => {
    const s = await snap(pDet);
    lastDet = s;
    return s && s.status === 'active' && s.el.t > 0.2 && s;
  }, 9000).catch(e => { throw new Error(`${e.message} snap=${JSON.stringify(lastDet)}`); });
  check('2.3 detached new Audio(): compressed without DOM attachment', detActive.status === 'active' && detActive.el.nativeMuted === true && detActive.el.t > 0.2, detActive.el);
  await run.evaluate(pDet, `window.t.el().pause(); 1`);
  const detPaused = await waitFor('detached Audio paused → closed', async () => {
    const s = await snap(pDet);
    return s && s.status === 'idle' && s.ctxStates.every(x => x === 'closed') && s;
  }, 7000);
  check('2.4 detached new Audio() pause: context closed and released', detPaused.status === 'idle', detPaused);
  await close(pDet);

  /* === 3. Режимы, исключения, пакетное добавление и откат в allowlist === */
  log('--- 3. Режимы, исключения и пакетные права ---');
  // чистим allowlist через options
  const opt = await run.open(optUrl);
  await waitFor('options rendered', () => run.evaluate(opt, `document.querySelectorAll('#exclList .site').length > 0`), 5000);
  await scrollClick(opt, '#siteList .site .mini');
  await waitFor('allowlist cleared', () => run.evaluate(opt, `document.querySelectorAll('#siteList .site').length === 0`), 5000);
  // проверяем дефолтные исключения
  const exclTexts = await run.evaluate(opt, `[...document.querySelectorAll('#exclList .site')].map(x => x.textContent)`);
  check('3.1 default global exclusions include youtube.com, twitch.tv, netflix.com', exclTexts.some(t => t.includes('youtube.com')) && exclTexts.some(t => t.includes('twitch.tv')) && exclTexts.some(t => t.includes('netflix.com')), exclTexts);

  // переключаемся в global mode кнопкой
  await scrollClick(opt, '#modeGroup .mode-btn[data-mode="global"]');
  await sleep(600);
  const pGlobalB = await run.open(`${B}/player.html?k=gb`);
  await activate(pGlobalB);
  const gActive = await waitFor('global mode activates B without allowlist', async () => {
    const s = await snap(pGlobalB);
    return s && s.status === 'active' && s;
  }, 9000);
  check('3.2 global mode: processes un-allowlisted site B', gActive.status === 'active', gActive.el);

  // исключаем 127.0.0.2 через попап
  const popB = await openPopup(pGlobalB);
  await trustedClick(run, popB, '#siteBtn');
  const gExcl = await waitFor('excluded site stops', async () => {
    const s = await snap(pGlobalB);
    return s && s.status === 'disallowed' && s.el.nativeMuted === false && s;
  }, 8000);
  const psExcl = await popState(popB);
  check('3.3 excluding site in global mode stops DSP & shows excluded status', gExcl.el.nativeMuted === false && /исключен/i.test(psExcl.status), psExcl);

  // iframe с исключённого 127.0.0.2 внутри разрешённого 127.0.0.1 не обходит исключение
  const frameUrlEx = `${B}/player.html?k=ex`;
  const pEmbExcl = await run.open(`${A}/embed.html?src=${encodeURIComponent(frameUrlEx)}`);
  await activate(pEmbExcl);
  const embChild = await waitFor('embed child', async () => {
    const ctxs = await run.contexts();
    const p = ctxs.find(c => c.context === pEmbExcl);
    const ch = p && (p.children || []).find(x => x.url.startsWith(B));
    return ch ? ch.context : ctxs.find(c => c.url.startsWith(frameUrlEx))?.context || null;
  }, 8000);
  const embSnap = await waitFor('embed child snap', () => snap(embChild), 6000);
  await sleep(1500);
  const embSnap2 = await snap(embChild);
  check('3.4 excluded origin inside iframe on allowed top page: NOT processed', !embSnap2.ace && embSnap2.cap === 0 && embSnap2.el.nativeMuted === false, embSnap2);
  await close(pEmbExcl);
  await close(popB);
  await close(pGlobalB);

  // возвращаемся в allowlist и проверяем отзыв *://*/* + пакетное добавление
  await scrollClick(opt, '#modeGroup .mode-btn[data-mode="allowlist"]');
  await sleep(600);
  const permsAfterBack = await run.evaluate(extPage, `(async () => (await browser.permissions.getAll()).origins)()`);
  check('3.5 switching back to allowlist revokes *://*/*', !permsAfterBack.includes('*://*/*'), permsAfterBack);

  await run.evaluate(opt, `document.querySelector('#addInput').value = '${A}, ${B}'; 1`);
  await scrollClick(opt, '#addBtn');
  await sleep(500);
  const listAfterBatch = await run.evaluate(opt, `[...document.querySelectorAll('#siteList .site .host')].map(x => x.textContent)`);
  check('3.6 batch add in options adds both origins', listAfterBatch.some(x => x.includes('127.0.0.1')) && listAfterBatch.some(x => x.includes('127.0.0.2')), listAfterBatch);
  await close(opt);

  fs.writeFileSync(OUT, JSON.stringify(out, null, 2));
  log(`итог: ${failed ? 'FAIL' : 'PASS'} (${out.checks.length} проверок, ошибок ${failed}) → ${OUT}`);
} finally {
  clearTimeout(watchdog);
  if (stand) stand.kill();
  if (run) {
    killOwnFirefox(run.profile);
    try { run.proc.kill(); } catch {}
    try { fs.rmSync(run.profile, { recursive: true, force: true }); } catch {}
  }
  if (workDir) try { fs.rmSync(workDir, { recursive: true, force: true }); } catch {}
}
process.exit(failed ? 1 : 0);
