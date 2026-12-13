/* Приёмка ACE 2.3.2 (Firefox 149+, mock cubeb, БЕЗ ЗВУКА).
 *
 * Сценарии (ACE 2.3.2):
 *   1. HEAD 405 без ACAO (падает в .catch()) + GET Range 206 с ACAO + 302 + ?file=
 *      при autoCompat: должен подхватиться штатно через GET_RANGE fallback и сжать PCM (без циклов).
 *   2. Редирект в пределах одного origin (/redir-same/):
 *      - с аудио: сжимается как same-origin;
 *      - с тишиной (silence.wav): originRelation === 'same-origin', detailReason === 'same_origin_no_signal'
 *        (не ложный cross-origin redirect).
 *   3. Неподтверждённый редирект без ACAO (/redir/tone.mp4?file=public_clip):
 *      - нативный звук цел, detailReason === 'redirect_cors_unconfirmed',
 *        попап показывает "Redirect detected — CORS unconfirmed", объясняет отсутствие CORS rule;
 *      - явный клик "Inspect media requests (read-only)" (#inspectNetBtn) собирает обезличенный networkTrace
 *        (число переходов, originChanged, отсутствие ACAO) без webRequestBlocking и без утечки URL/Location/query;
 *      - Copy diagnostics включает networkTrace и содержит 0 URL/хостов/путей/query.
 *
 * Запуск: node tools/ace232_check.mjs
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
const OUT = path.join(ROOT, 'reports', 'ace232-check.json');
const PORT = 9463;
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
}, 150000);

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

  workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ace232-ext-'));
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

  await r.evaluate(extPage, `(async () => { await browser.storage.sync.set({ lang: 'en' }); })()`);
  await waitFor('options loaded', () => r.evaluate(extPage, `document.querySelectorAll('#exclList .site').length > 0 && document.querySelector('#optLangSel')?.value === 'en'`), 5000);
  await scrollClick(extPage, '.mode-btn[data-mode="global"]');
  await waitFor('global mode enabled', () => r.evaluate(extPage, `browser.storage.sync.get('mode').then(v => v.mode === 'global')`), 6000);
  // Включить autoCors на сайте A (конфиг: mode=global, autoCompat=site)
  await r.evaluate(extPage, `(async () => browser.runtime.sendMessage({ type: 'ac-consent', op: 'autoCors', payload: { origin: ${JSON.stringify(A)}, enabled: true } }))()`);

  /* === 1. Штатная CORS-цепочка через 302 + ?file= + HEAD 405 БЕЗ ACAO -> GET Range 206 С ACAO === */
  log('--- Сценарий 1: HEAD 405 без ACAO (.catch) + GET Range 206 с ACAO ---');
  const pH405 = await r.open(`${A}/player.html?src=${encodeURIComponent(A + '/redir-head405-getcors/tone.mp4?file=r1')}&rate=1`);
  await activate(pH405);
  await r.evaluate(pH405, `(() => { const v = window.t.el(); v.volume = 0.75; v.playbackRate = 1.25; })()`);
  const sH405 = await waitFor('HEAD 405 no-ACAO falls back to GET Range and auto-compresses', async () => {
    const s = await snap(pH405);
    return s && s.status === 'active' && s.el.t > 0.2 && s;
  }, 10000);
  await r.evaluate(pH405, `window.__t.buf = []; window.__t.rec = true;`);
  await sleep(4300);
  await r.evaluate(pH405, `window.__t.rec = false;`);
  const hLvl = levels(await r.evaluate(pH405, `window.__t.buf`), sH405.idx);
  check('1.1 HEAD 405 without ACAO + 302 + GET Range 206 ACAO auto-compresses without loop',
    sH405.el.crossOrigin === 'anonymous' && sH405.el.nativeMuted === true && sH405.el.rate === 1.25 && sH405.el.vol === 0.75 &&
    sH405.diag?.probe?.method === 'GET_RANGE' && sH405.diag?.probe?.outcome === 'cors_ok' && sH405.diag?.probe?.redirected === true &&
    hLvl.inRange > 15 && hLvl.outRange <= hLvl.inRange - 8,
    { el: sH405.el, diag: sH405.diag, hLvl });

  /* === 2. Редирект В ПРЕДЕЛАХ одного origin (/redir-same/) === */
  log('--- Сценарий 2: редирект внутри того же origin ---');
  const pSameTone = await r.open(`${A}/player.html?src=${encodeURIComponent(A + '/redir-same/tone.mp4?file=same1')}`);
  await activate(pSameTone);
  const sSameTone = await waitFor('same-origin redirect tone active', async () => {
    const s = await snap(pSameTone);
    return s && s.status === 'active' && s.el.t > 0.2 && s;
  }, 9000);
  check('2.1 same-origin -> 302 -> same-origin audio captured cleanly without CORS reload',
    sSameTone.el.crossOrigin === null && sSameTone.el.nativeMuted === true && sSameTone.diag?.originRelation === 'same-origin',
    { el: sSameTone.el, diag: sSameTone.diag });

  const pSameSilence = await r.open(`${A}/player.html?src=${encodeURIComponent(A + '/redir-same/silence.wav')}`);
  await activate(pSameSilence);
  const sSameSilence = await waitFor('same-origin silence redirect classified cleanly', async () => {
    const s = await snap(pSameSilence);
    return s && s.status === 'nosignal' && s.detailReason === 'same_origin_no_signal' && s;
  }, 9000);
  check('2.2 same-origin -> 302 -> same-origin silence is NOT misclassified as cross-origin redirect',
    sSameSilence.diag?.originRelation === 'same-origin' && sSameSilence.diag?.probe?.outcome === 'same_origin_ok' && sSameSilence.diag?.probe?.redirected === true,
    sSameSilence.diag);

  /* === 3. Opaque redirect без ACAO + явная read-only диагностика + Copy diagnostics === */
  log('--- Сценарий 3: opaque redirect + read-only диагностика по явному клику ---');
  const pOpq = await r.open(`${A}/player.html?src=${encodeURIComponent(A + '/redir/tone.mp4?file=public_clip')}`);
  await activate(pOpq);
  const sOpq = await waitFor('opaque redirect detected cleanly', async () => {
    const s = await snap(pOpq);
    return s && s.status === 'nosignal' && s.detailReason === 'redirect_cors_unconfirmed' && s.el.t > 0.2 && s;
  }, 9000);
  check('3.1 opaque redirect sets redirect_cors_unconfirmed + unknown_after_redirect and keeps native audio',
    sOpq.el.nativeMuted === false && sOpq.el.crossOrigin === null &&
    sOpq.diag?.originRelation === 'unknown_after_redirect' &&
    sOpq.diag?.bridgeSkipReason === 'opaque_redirect_unknown_target',
    sOpq.diag);

  const popOpq = await openPopup(pOpq);
  const uiBefore = await r.evaluate(popOpq, `({
    status: document.querySelector('#statusText').textContent,
    inspectHidden: document.querySelector('#inspectNetBtn').hidden || document.querySelector('#redirectDiagRow').hidden,
    note: document.querySelector('#netDiagNote').textContent,
  })`);
  check('3.2 popup shows honest "Redirect detected — CORS unconfirmed", opaque bridge note, and read-only button',
    /Redirect detected — CORS unconfirmed/.test(uiBefore.status) && uiBefore.inspectHidden === false && uiBefore.note.length > 0,
    uiBefore);

  await scrollClick(popOpq, '#inspectNetBtn');
  await waitFor('read-only netdiag finished', () => r.evaluate(popOpq, `!document.querySelector('#inspectNetBtn').disabled && /Read-only check:/.test(document.querySelector('#netDiagNote').textContent)`), 8000);
  const uiAfter = await r.evaluate(popOpq, `document.querySelector('#netDiagNote').textContent`);

  await scrollClick(popOpq, '#more summary');
  await r.evaluate(popOpq, `(() => {
    window.__copied = null;
    navigator.clipboard.writeText = async t => { window.__copied = t; };
  })()`);
  await scrollClick(popOpq, '#copyDiagBtn');
  const copiedRaw = await waitFor('copyDiagBtn wrote JSON', () => r.evaluate(popOpq, `window.__copied`), 4000);
  const copied = JSON.parse(copiedRaw);
  const permsNow = await r.evaluate(extPage, `browser.permissions.getAll()`);
  const noBlocking = !permsNow.permissions.includes('webRequestBlocking') && permsNow.permissions.includes('webRequest');
  const zeroLeaks = !/127\.0\.0\.|tone\.mp4|player\.html|public_clip|\/redir\/|location:|https?:\/\//i.test(copiedRaw);
  check('3.3 read-only inspect exports anonymized networkTrace (no webRequestBlocking, zero URLs/hosts/Location/query)',
    zeroLeaks && noBlocking &&
    copied.networkTrace?.hasRedirect === true &&
    copied.networkTrace?.originChanged === true &&
    copied.networkTrace?.distinctOriginsCount >= 2 &&
    copied.networkTrace?.diagnosis === 'no_acao_on_final_response',
    { uiAfter, networkTrace: copied.networkTrace, perms: permsNow.permissions });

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
