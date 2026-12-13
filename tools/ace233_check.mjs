/* Приёмка ACE 2.3.3 (Firefox 149+, mock cubeb, БЕЗ ЗВУКА).
 *
 * Целевой прогон (ACE 2.3.3):
 *   1. Контролируемый сценарий 302 + ?file= + Set-Cookie на 302 + первая-сторона Cookie + конечный 200/206 без ACAO:
 *      - до согласия: нативный звук цел, Redirect detected — CORS unconfirmed;
 *      - клик Check redirect (read-only): active становится false, диагноз 'redirect_set_cookie_only',
 *        отдельно учтены probeChains/mediaChains, открывается сессионная кнопка Allow once (Always allow скрыта/откл.);
 *      - клик Allow once: сжимает PCM (inRange > 15 -> outRange <= inRange - 8), без цикла и с сохранением звука при перемотке;
 *      - клик Forget rule: возвращает нативный звук и отзывает webRequestBlocking.
 *   2. Отказ закрытым / небезопасным ресурсам (нативный звук сохраняется, мост НЕ предлагается):
 *      - конечный Set-Cookie (/redir-final-setcookie/);
 *      - конечный Cache-Control: private (/redir-private/);
 *      - конечный text/html (/redir-doc/);
 *      - подписанный ?token=secret123;
 *      - Copy diagnostics содержит 0 URL/хостов/Location/cookies/токенов.
 *   3. Короткая регрессия Auto-CORS (штатный CORS через 302 + HEAD 405 -> GET Range без моста).
 *
 * Запуск: node tools/ace233_check.mjs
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
const OUT = path.join(ROOT, 'reports', 'ace233-check.json');
const PORT = 9470;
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

  workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ace233-ext-'));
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

  // Global + Automatic Compatibility + EN UI
  await r.evaluate(extPage, `(async () => { await browser.storage.sync.set({ lang: 'en' }); })()`);
  await waitFor('options loaded', () => r.evaluate(extPage, `document.querySelectorAll('#exclList .site').length > 0 && document.querySelector('#optLangSel')?.value === 'en'`), 5000);
  await scrollClick(extPage, '.mode-btn[data-mode="global"]');
  await waitFor('global mode enabled', () => r.evaluate(extPage, `browser.storage.sync.get('mode').then(v => v.mode === 'global')`), 6000);
  await scrollClick(extPage, '#autoCorsGlobalSw');
  await waitFor('autoCorsGlobal enabled', () => r.evaluate(extPage, `browser.storage.sync.get('autoCorsGlobal').then(v => v.autoCorsGlobal === true)`), 5000);

  /* === 1. Сценарий 302 с Set-Cookie + cookie 1-й стороны + query + конечный 200/206 без ACAO === */
  log('--- Сценарий 1: 302 (Set-Cookie) + query + без ACAO на финале ---');
  // Ставим техническую cookie на origin страницы A перед переходом
  const pRc = await r.open(`${A}/embed.html?k=setcookie`);
  await r.evaluate(pRc, `document.cookie = 'page_edge=secret_only_page; path=/'; 1`);
  await r.evaluate(pRc, `location.href = ${JSON.stringify(A + '/player.html?src=' + encodeURIComponent(A + '/redir-cookie/tone.mp4?file=pub1'))}; 1`);
  const sBefore = await waitFor('redirect_cors_unconfirmed initial', async () => {
    const s = await snap(pRc);
    return s && s.status === 'nosignal' && s.detailReason === 'redirect_cors_unconfirmed' && s.el.t > 0.2 && s;
  }, 9000);
  check('1.1 initial 302 (Set-Cookie) keeps native audio cleanly', sBefore.el.nativeMuted === false && !sBefore.el.paused, sBefore.diag);

  const popRc = await openPopup(pRc);
  await scrollClick(popRc, '#inspectNetBtn');
  await waitFor('read-only finished + Allow once offered', () => r.evaluate(popRc, `(() => {
    const busy = document.querySelector('#inspectNetBtn').disabled;
    const br = !document.querySelector('#bridgeRow').hidden && !document.querySelector('#bridgeBtn').hidden;
    const alwHidden = document.querySelector('#bridgeAlwaysBtn').hidden;
    return !busy && br && alwHidden;
  })()`), 9000);

  await scrollClick(popRc, '#more summary');
  await r.evaluate(popRc, `(() => {
    window.__copiedRc = null;
    navigator.clipboard.writeText = async t => { window.__copiedRc = t; };
  })()`);
  await scrollClick(popRc, '#copyDiagBtn');
  const diagRcRaw = await waitFor('copyDiagBtn wrote JSON', () => r.evaluate(popRc, `window.__copiedRc`), 4000);
  const diagRc = JSON.parse(diagRcRaw);
  const noCookieValLeak = !/page_edge|secret_only_page|edge_affinity|127\.0\.0\.|tone\.mp4|pub1|https?:\/\//i.test(diagRcRaw);
  check('1.2 read-only trace finishes (active=false), diagnoses redirect_set_cookie_only without leaking cookies/URLs',
    noCookieValLeak &&
    diagRc.networkTrace?.active === false &&
    diagRc.networkTrace?.diagnosis === 'redirect_set_cookie_only' &&
    Array.isArray(diagRc.networkTrace?.probeChains) &&
    Array.isArray(diagRc.networkTrace?.mediaChains),
    { net: diagRc.networkTrace });

  // Жмём Allow once (сессионный 302-мост) и замеряем реальный PCM + seek!
  await activate(pRc);
  await scrollClick(popRc, '#bridgeBtn');
  const sActive = await waitFor('redirect bridge compresses audio', async () => {
    const s = await snap(pRc);
    return s && s.status === 'active' && s.el.t > 0.25 && s;
  }, 9000);
  await r.evaluate(pRc, `window.__t.buf = []; window.__t.rec = true;`);
  await sleep(4300);
  await r.evaluate(pRc, `window.__t.rec = false;`);
  const lvlRc = levels(await r.evaluate(pRc, `window.__t.buf`), sActive.idx);
  // Проверка перемотки (seek): последующие 206 запросы на redirected CDN URL остаются активными
  await r.evaluate(pRc, `window.t.el().currentTime = 1.2; 1`);
  await sleep(600);
  const sAfterSeek = await snap(pRc);
  check('1.3 Allow once compresses 302+Set-Cookie+query stream (PCM reduced & seek stays compressed)',
    sActive.el.nativeMuted === true && sActive.el.crossOrigin === 'anonymous' &&
    lvlRc.inRange > 15 && lvlRc.outRange <= lvlRc.inRange - 8 &&
    sAfterSeek.status === 'active' && sAfterSeek.el.nativeMuted === true,
    { lvlRc, sAfterSeek: sAfterSeek.el });

  // 1.3b Даже при наличии правила на 302 -> HTML-ресурс (text/html), onBridgeHeadersReceived НЕ добавляет ACAO
  const docRedirUrl = `${A}/redir-doc/tone.mp4?file=sec3`;
  await r.evaluate(extPage, `(async () => {
    window.__docAcao = [];
    window.__docFn = d => {
      if (d.url && d.url.includes('embed.html')) {
        const h = (d.responseHeaders || []).find(x => x.name.toLowerCase() === 'access-control-allow-origin');
        window.__docAcao.push({ status: d.statusCode, acao: h ? h.value : null });
      }
    };
    await browser.runtime.sendMessage({ type: 'ac-consent', op: 'bridgeAdd', payload: { page: ${JSON.stringify(A)}, cdn: ${JSON.stringify(B)}, url: ${JSON.stringify(docRedirUrl)}, persistence: 'session' } });
    browser.webRequest.onHeadersReceived.addListener(window.__docFn, { urls: ['http://127.0.0.2/*'], types: ['media'] }, ['responseHeaders']);
    return true;
  })()`);
  const pDoc = await r.open(`${A}/player.html?src=${encodeURIComponent(docRedirUrl)}&co=anonymous`);
  await waitFor('text/html response observed without ACAO', () => r.evaluate(extPage, `window.__docAcao.length > 0`), 6000);
  const docRes = await r.evaluate(extPage, `(() => {
    browser.webRequest.onHeadersReceived.removeListener(window.__docFn);
    return window.__docAcao;
  })()`);
  await r.evaluate(extPage, `(async () => browser.runtime.sendMessage({ type: 'ac-consent', op: 'bridgeRemove', payload: { page: ${JSON.stringify(A)}, cdn: ${JSON.stringify(B)}, scope: 'exact', url: ${JSON.stringify(docRedirUrl)} } }))()`);
  check('1.3b HTML target (text/html) never receives Access-Control-Allow-Origin from bridge',
    docRes.length > 0 && docRes.every(x => x.acao === null),
    docRes);

  // Forget rule возвращает нативный звук и отзывает webRequestBlocking
  await activate(pRc);
  await scrollClick(popRc, '#bridgeForgetBtn');
  const sForget = await waitFor('Forget restores native playback', async () => {
    const s = await snap(pRc);
    return s && s.el.crossOrigin === null && s.el.nativeMuted === false && !s.el.paused && s;
  }, 9000);
  const permsAfterForget = await r.evaluate(extPage, `browser.permissions.getAll()`);
  check('1.4 Forget rule restores native playback and revokes webRequestBlocking',
    !permsAfterForget.permissions.includes('webRequestBlocking') && sForget.el.nativeMuted === false,
    { el: sForget.el, perms: permsAfterForget.permissions });

  /* === 2. Отказ закрытым / опасным ресурсам (мост НЕ предлагается, нативный звук сохранён) === */
  log('--- Сценарий 2: отказы конечным Set-Cookie, private, HTML, signed ?token= ---');
  for (const [label, pathUrl, expDiag] of [
    ['2.1 final Set-Cookie rejected', '/redir-final-setcookie/tone.mp4?file=sec1', 'set_cookie_on_final_response'],
    ['2.2 Cache-Control: private rejected', '/redir-private/tone.mp4?file=sec2', 'document_or_private_response'],
  ]) {
    const px = await r.open(`${A}/player.html?src=${encodeURIComponent(A + pathUrl)}`);
    await activate(px);
    await waitFor(`${label} nosignal`, async () => (await snap(px))?.status === 'nosignal', 9000);
    const popX = await openPopup(px);
    await scrollClick(popX, '#inspectNetBtn');
    const resX = await waitFor(`${label} inspect done`, () => r.evaluate(popX, `(() => {
      if (document.querySelector('#inspectNetBtn').disabled) return null;
      return {
        bridgeHidden: document.querySelector('#bridgeRow').hidden,
        note: document.querySelector('#netDiagNote').textContent,
      };
    })()`), 9000);
    const stX = await r.evaluate(popX, `browser.runtime.sendMessage({ type: 'ac-netdiag-status', tabId: ${await tabIdOf(px)} })`);
    const snapX = await snap(px);
    check(label,
      resX.bridgeHidden === true &&
      snapX.el.nativeMuted === false &&
      stX?.trace?.diagnosis === expDiag &&
      stX?.trace?.active === false,
      { resX, diag: stX?.trace?.diagnosis, nativeMuted: snapX.el.nativeMuted });
  }

  // 2.4 Подписанный ?token=secret123 отбрасывается (redirectCandidateUrl === null и bridgeAdd rejected)
  const pTok = await r.open(`${A}/player.html?src=${encodeURIComponent(A + '/redir-cookie/tone.mp4?token=secret123')}`);
  await activate(pTok);
  const sTok = await waitFor('signed token stays nosignal', async () => {
    const s = await snap(pTok);
    return s && s.status === 'nosignal' && s.el.t > 0.2 && s;
  }, 9000);
  const addTok = await r.evaluate(extPage, `(async () => browser.runtime.sendMessage({ type: 'ac-consent', op: 'bridgeAdd', payload: { page: ${JSON.stringify(A)}, cdn: ${JSON.stringify(B)}, url: ${JSON.stringify(A + '/redir-cookie/tone.mp4?token=secret123')} } }))()`);
  check('2.4 signed ?token= keeps native playback and is rejected by bridgeAdd',
    sTok.el.nativeMuted === false && sTok.diag?.bridgeSkipReason === 'signed_query_blocked' && addTok && addTok.ok === false,
    { diag: sTok.diag, addTok });

  /* === 3. Короткая регрессия Automatic Compatibility (без моста, 302 + HEAD 405 -> GET Range) === */
  log('--- Сценарий 3: регрессия Automatic Compatibility без моста ---');
  const pAuto = await r.open(`${A}/player.html?src=${encodeURIComponent(A + '/redir-head405-getcors/tone.mp4?file=r1')}`);
  await activate(pAuto);
  const sAuto = await waitFor('Auto-CORS compresses 302+HEAD405->GET206 without bridge', async () => {
    const s = await snap(pAuto);
    return s && s.status === 'active' && s.el.t > 0.2 && s;
  }, 9000);
  const brRulesNow = await r.evaluate(extPage, `browser.runtime.sendMessage({ type: 'ac-bridge-state' }).then(x => x.corsBridgeRules)`);
  check('3.1 Automatic Compatibility still works without bridge rules',
    sAuto.el.crossOrigin === 'anonymous' && sAuto.el.nativeMuted === true && brRulesNow.length === 0,
    { el: sAuto.el, brRulesNow });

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
