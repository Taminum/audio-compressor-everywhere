/* Целевая приёмка ACE 2.3.5 (Firefox 149+, mock-cubeb, БЕЗ ЗВУКА).
 *
 * Целевые проверки (ACE 2.3.5):
 *   0. Доказательство изоляции mock-cubeb до любого воспроизведения.
 *   1. Разделение публичного контента с длинным 32-hex ID (Cache-Control: public)
 *      и capability/неопределённого ресурса ТОЙ ЖЕ 32-hex формы:
 *      - 1a (Публичный 32-hex + Cache-Control: public): до проверки Allow once скрыта (hex_path_unverified),
 *        после Check redirect -> finalCachePublic=true, Allow once (session) доступен, сжимает PCM на mock-cubeb
 *        без повторных полных загрузок, Forget возвращает нативный звук.
 *      - 1b (Capability 32-hex ТОЙ ЖЕ формы, отдающий анонимный 200/206 БЕЗ Cache-Control: public):
 *        Check redirect НЕ открывает Allow once (blocked_hex_unverified / bridgeErrHexUnverified),
 *        даже прямой вызов bridgeAdd с поддельным publicHexConfirmed=true отклоняется, нативный звук цел.
 *   2. Безусловные блокировки без ослабления границы:
 *      - 2a Именованный сегмент /token/<32hex>/ при Cache-Control: public -> bridgeErrNamedSensitiveSegment (sensitivePathKind=named_segment).
 *      - 2b Скрытый <32hex> только в Location: редиректа -> bridgeErrHiddenRedirectHex (sensitivePathHop=redirect_target).
 *      - 2c В Copy diagnostics нет утечек URL, hex-сегментов и значений заголовков.
 *   3. Короткая регрессия Automatic Compatibility (302 + HEAD 405 -> GET 206 ACAO сжимается без моста).
 *
 * Запуск: node tools/ace235_check.mjs
 */
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { launch, proveIsolation, extensionUuid, trustedClick, flushLog as log, killOwnFirefox } from './ace2_lib.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VER = JSON.parse(fs.readFileSync(path.join(ROOT, 'src', 'version.json'), 'utf8')).version;
const ZIP = path.join(ROOT, 'dist-release', `audio-compressor-everywhere-${VER}-firefox.zip`);
const OUT = path.join(ROOT, 'reports', 'ace235-check.json');
const PORT = 9475;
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

function sendRangeMp4(req, res, data, extraHeaders = {}) {
  const total = data.length;
  let start = 0;
  let end = total - 1;
  let status = 200;
  const rng = req.headers.range;
  if (rng && rng.startsWith('bytes=')) {
    const [a, b] = rng.slice(6).split(',')[0].split('-');
    start = a ? parseInt(a, 10) : Math.max(0, total - parseInt(b, 10));
    end = a && b ? Math.min(parseInt(b, 10), total - 1) : total - 1;
    status = 206;
  }
  const chunk = data.subarray(start, end + 1);
  const hdrs = {
    'Accept-Ranges': 'bytes',
    'Content-Type': 'video/mp4',
    'Content-Length': String(chunk.length),
    ...extraHeaders,
  };
  if (status === 206) hdrs['Content-Range'] = `bytes ${start}-${end}/${total}`;
  res.writeHead(status, hdrs);
  if (req.method === 'HEAD') { res.end(); return; }
  res.end(chunk);
}

let run = null;
let stand = null;
let srvA = null;
let srvB = null;
let workDir = null;
const watchdog = setTimeout(() => {
  log('HARD TIMEOUT');
  if (srvA) try { srvA.close(); } catch {}
  if (srvB) try { srvB.close(); } catch {}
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

  const playerHtml = fs.readFileSync(path.join(ROOT, 'test', 'ace2', 'site', 'player.html'), 'utf8');
  const toneData = fs.readFileSync(path.join(ROOT, 'test', 'ace2', 'media', 'tone.mp4'));
  const hexSeg = '0123456789abcdef0123456789abcdef';

  srvB = http.createServer((req, res) => {
    const u = (req.url || '/').split('?')[0];
    if (u.startsWith('/pub-hex/')) {
      sendRangeMp4(req, res, toneData, { 'Cache-Control': 'public, max-age=3600' });
      return;
    }
    if (u.startsWith('/cap-hex/')) {
      // Анонимный 200/206 БЕЗ Cache-Control: public (модель capability/неопределённого ресурса)
      sendRangeMp4(req, res, toneData, { 'Cache-Control': 'max-age=60' });
      return;
    }
    if (u.startsWith('/prot-pub-setcookie/')) {
      sendRangeMp4(req, res, toneData, { 'Cache-Control': 'public, max-age=3600', 'Set-Cookie': 'sess_cdn=secret; Path=/' });
      return;
    }
    if (u.startsWith('/prot-pub-auth/')) {
      sendRangeMp4(req, res, toneData, { 'Cache-Control': 'public, max-age=3600', 'WWW-Authenticate': 'Bearer realm="media"' });
      return;
    }
    if (u.startsWith('/prot-pub-vary/')) {
      sendRangeMp4(req, res, toneData, { 'Cache-Control': 'public, max-age=3600', 'Vary': 'Cookie, Authorization' });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise(resolve => srvB.listen(0, '127.0.0.2', resolve));
  const B_PORT = srvB.address().port;
  const B_AUX = `http://127.0.0.2:${B_PORT}`;

  srvA = http.createServer((req, res) => {
    const [u, rawQs] = (req.url || '/').split('?');
    const qs = rawQs ? '?' + rawQs : '';
    if (u.startsWith('/player.html')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(playerHtml);
      return;
    }
    if (u.startsWith('/redir-pub-hex/')) {
      res.writeHead(302, { Location: `${B_AUX}/pub-hex/${hexSeg}/tone.mp4${qs}`, 'Set-Cookie': 'edge_affinity=1; Path=/', 'Content-Length': '0' });
      res.end();
      return;
    }
    if (u.startsWith('/redir-cap-hex/')) {
      res.writeHead(302, { Location: `${B_AUX}/cap-hex/${hexSeg}/tone.mp4${qs}`, 'Set-Cookie': 'edge_affinity=1; Path=/', 'Content-Length': '0' });
      res.end();
      return;
    }
    if (u.startsWith('/token/')) {
      res.writeHead(302, { Location: `${B_AUX}/pub-hex/tone.mp4${qs}`, 'Set-Cookie': 'edge_affinity=1; Path=/', 'Content-Length': '0' });
      res.end();
      return;
    }
    if (u.startsWith('/watch-hidden-hex/')) {
      res.writeHead(302, { Location: `${B_AUX}/pub-hex/${hexSeg}/tone.mp4${qs}`, 'Set-Cookie': 'edge_affinity=1; Path=/', 'Content-Length': '0' });
      res.end();
      return;
    }
    if (u.startsWith('/redir-prot-sc/')) {
      res.writeHead(302, { Location: `${B_AUX}/prot-pub-setcookie/${hexSeg}/tone.mp4${qs}`, 'Set-Cookie': 'edge_affinity=1; Path=/', 'Content-Length': '0' });
      res.end();
      return;
    }
    if (u.startsWith('/redir-prot-auth/')) {
      res.writeHead(302, { Location: `${B_AUX}/prot-pub-auth/${hexSeg}/tone.mp4${qs}`, 'Set-Cookie': 'edge_affinity=1; Path=/', 'Content-Length': '0' });
      res.end();
      return;
    }
    if (u.startsWith('/redir-prot-vary/')) {
      res.writeHead(302, { Location: `${B_AUX}/prot-pub-vary/${hexSeg}/tone.mp4${qs}`, 'Set-Cookie': 'edge_affinity=1; Path=/', 'Content-Length': '0' });
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise(resolve => srvA.listen(0, '127.0.0.1', resolve));
  const A_PORT = srvA.address().port;
  const A_AUX = `http://127.0.0.1:${A_PORT}`;

  workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ace235-ext-'));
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
  const closeCtx = async ctx => r.conn.cmd('browsingContext.close', { context: ctx }).catch(() => {});

  // Global + Automatic Compatibility + EN UI
  await r.evaluate(extPage, `(async () => { await browser.storage.sync.set({ lang: 'en' }); })()`);
  await waitFor('options loaded', () => r.evaluate(extPage, `document.querySelectorAll('#exclList .site').length > 0 && document.querySelector('#optLangSel')?.value === 'en'`), 5000);
  await scrollClick(extPage, '.mode-btn[data-mode="global"]');
  await waitFor('global mode enabled', () => r.evaluate(extPage, `browser.storage.sync.get('mode').then(v => v.mode === 'global')`), 6000);
  await scrollClick(extPage, '#autoCorsGlobalSw');
  await waitFor('autoCorsGlobal enabled', () => r.evaluate(extPage, `browser.storage.sync.get('autoCorsGlobal').then(v => v.autoCorsGlobal === true)`), 5000);

  /* === 1a. Публичный 32-hex ID + Cache-Control: public === */
  log('--- 1a. Public 32-hex + Cache-Control: public ---');
  const pubHexUrl = `${A_AUX}/redir-pub-hex/1/${hexSeg}/100/tone.mp4?file=pub1`;
  const pPub = await r.open(`${A_AUX}/player.html?src=${encodeURIComponent(pubHexUrl)}`);
  const sPubBefore = await waitFor('pub hex initial nosignal', async () => {
    const s = await snap(pPub);
    return s && s.status === 'nosignal' && s.el.t > 0.2 && s;
  }, 9000);
  const popPub = await openPopup(pPub);
  const preInspectPub = await r.evaluate(popPub, `({
    btnHidden: document.querySelector('#bridgeBtn').hidden,
    note: document.querySelector('#netDiagNote').textContent,
  })`);
  check('1.1 before Check redirect: unverified 32-hex keeps Allow once hidden and shows verification hint',
    preInspectPub.btnHidden === true &&
    sPubBefore.diag?.sensitivePathKind === 'hex_segment' &&
    sPubBefore.diag?.bridgeSkipReason === 'hex_path_unverified',
    { preInspectPub, kind: sPubBefore.diag?.sensitivePathKind, skip: sPubBefore.diag?.bridgeSkipReason });

  await scrollClick(popPub, '#inspectNetBtn');
  await waitFor('pub hex inspect unlocks session Allow once', () => r.evaluate(popPub, `!document.querySelector('#inspectNetBtn').disabled && !document.querySelector('#bridgeRow').hidden && !document.querySelector('#bridgeBtn').hidden && document.querySelector('#bridgeAlwaysBtn').hidden`), 9000);

  await activate(pPub);
  await scrollClick(popPub, '#bridgeBtn');
  const sPubActive = await waitFor('pub hex compressed', async () => {
    const s = await snap(pPub);
    return s && s.status === 'active' && s.el.t > 0.25 && s;
  }, 9000);
  const loadsBeforeRec = sPubActive.loads;
  await r.evaluate(pPub, `window.__t.buf = []; window.__t.rec = true;`);
  await sleep(4300);
  await r.evaluate(pPub, `window.__t.rec = false;`);
  const sPubAfter = await snap(pPub);
  const lvlPub = levels(await r.evaluate(pPub, `window.__t.buf`), sPubActive.idx);
  check('1.2 public 32-hex (Cache-Control: public) compresses PCM via Allow once with no repeated reloads',
    sPubActive.el.nativeMuted === true &&
    sPubActive.el.crossOrigin === 'anonymous' &&
    lvlPub.inRange > 15 && lvlPub.outRange <= lvlPub.inRange - 8 &&
    sPubAfter.loads === loadsBeforeRec,
    { lvlPub, loadsBeforeRec, loadsAfter: sPubAfter.loads });

  await activate(pPub);
  await scrollClick(popPub, '#bridgeForgetBtn');
  const sPubForget = await waitFor('Forget restores native audio on public hex', async () => {
    const s = await snap(pPub);
    return s && s.status === 'nosignal' && s.el.crossOrigin === null && s.el.nativeMuted === false && !s.el.paused && s;
  }, 9000);
  check('1.3 Forget restores native playback on public 32-hex stream', sPubForget.el.nativeMuted === false, sPubForget.el);
  await closeCtx(popPub);
  await closeCtx(pPub);

  /* === 1b. Capability / неопределённый 32-hex ТОЙ ЖЕ ФОРМЫ (анонимный 200/206 БЕЗ Cache-Control: public) === */
  log('--- 1b. Capability 32-hex (200/206 without Cache-Control: public) ---');
  const capHexUrl = `${A_AUX}/redir-cap-hex/1/${hexSeg}/100/tone.mp4?file=cap1`;
  const pCap = await r.open(`${A_AUX}/player.html?src=${encodeURIComponent(capHexUrl)}`);
  await activate(pCap);
  const sCap = await waitFor('cap hex nosignal native', async () => {
    const s = await snap(pCap);
    return s && s.status === 'nosignal' && s.el.t > 0.2 && s;
  }, 9000);
  const popCap = await openPopup(pCap);
  await scrollClick(popCap, '#inspectNetBtn');
  const resCap = await waitFor('cap hex inspect done', () => r.evaluate(popCap, `(() => {
    if (document.querySelector('#inspectNetBtn').disabled) return null;
    return {
      bridgeRowHidden: document.querySelector('#bridgeRow').hidden,
      btnHidden: document.querySelector('#bridgeBtn').hidden,
      note: document.querySelector('#netDiagNote').textContent,
    };
  })()`), 9000);
  await scrollClick(popCap, '#more summary');
  await r.evaluate(popCap, `(() => { window.__cCap = null; navigator.clipboard.writeText = async t => { window.__cCap = t; }; })()`);
  await scrollClick(popCap, '#copyDiagBtn');
  const diagCapRaw = await waitFor('cap diag copied', () => r.evaluate(popCap, `window.__cCap`), 4000);
  const diagCap = JSON.parse(diagCapRaw);
  const spoofAdd = await r.evaluate(extPage, `(async () => browser.runtime.sendMessage({
    type: 'ac-consent',
    op: 'bridgeAdd',
    payload: { tabId: ${await tabIdOf(pCap)}, page: ${JSON.stringify(A_AUX)}, cdn: ${JSON.stringify(B_AUX)}, scope: 'exact', action: 'allow', persistence: 'session', url: ${JSON.stringify(capHexUrl)}, allowRedirect: true, publicHexConfirmed: true },
  }))()`);
  const noCapLeak = !diagCapRaw.includes(hexSeg) && !/127\.0\.0\.|edge_affinity|pub-hex|cap-hex/i.test(diagCapRaw);
  check('1.4 capability 32-hex without Cache-Control: public stays blocked (even after 206 & spoofed flag), zero leaks',
    sCap.el.nativeMuted === false &&
    resCap.bridgeRowHidden === true &&
    resCap.btnHidden === true &&
    diagCap.sensitivePathKind === 'hex_segment' &&
    diagCap.finalCachePublic === false &&
    diagCap.bridgeBlockReason === 'bridgeErrHexUnverified' &&
    diagCap.networkTrace?.bridgeEligibility === 'blocked_hex_unverified' &&
    spoofAdd && spoofAdd.ok === false && spoofAdd.reason === 'bridgeErrHexUnverified' &&
    noCapLeak,
    { resCap, reason: diagCap.bridgeBlockReason, elig: diagCap.networkTrace?.bridgeEligibility, spoofAdd, noCapLeak });
  await closeCtx(popCap);
  await closeCtx(pCap);

  /* === 2. Жесткие блокировки: /token/ (named_segment) и скрытый hex после 302 (bridgeErrHiddenRedirectHex) === */
  log('--- 2. Unconditional rejections: named_segment & hidden redirect hex ---');
  const tokUrl = `${A_AUX}/token/${hexSeg}/tone.mp4`;
  const pTok = await r.open(`${A_AUX}/player.html?src=${encodeURIComponent(tokUrl)}`);
  await activate(pTok);
  await waitFor('tok nosignal', async () => { const s = await snap(pTok); return s && s.status === 'nosignal' && s.el.t > 0.2; }, 9000);
  const popTok = await openPopup(pTok);
  await scrollClick(popTok, '#inspectNetBtn');
  const resTok = await waitFor('tok inspect done', () => r.evaluate(popTok, `(() => {
    if (document.querySelector('#inspectNetBtn').disabled) return null;
    return { btnHidden: document.querySelector('#bridgeBtn').hidden, note: document.querySelector('#netDiagNote').textContent };
  })()`), 9000);
  await scrollClick(popTok, '#more summary');
  await r.evaluate(popTok, `(() => { window.__cTok = null; navigator.clipboard.writeText = async t => { window.__cTok = t; }; })()`);
  await scrollClick(popTok, '#copyDiagBtn');
  const diagTok = JSON.parse(await waitFor('tok diag copied', () => r.evaluate(popTok, `window.__cTok`), 4000));
  check('2.1 named segment (/token/) rejected even when CDN sends Cache-Control: public',
    resTok.btnHidden === true && diagTok.sensitivePathKind === 'named_segment' && diagTok.bridgeBlockReason === 'bridgeErrNamedSensitiveSegment',
    { resTok, kind: diagTok.sensitivePathKind, reason: diagTok.bridgeBlockReason });
  await closeCtx(popTok);
  await closeCtx(pTok);

  const hidUrl = `${A_AUX}/watch-hidden-hex/tone.mp4?file=pub1`;
  const pHid = await r.open(`${A_AUX}/player.html?src=${encodeURIComponent(hidUrl)}`);
  await activate(pHid);
  await waitFor('hidden hex nosignal', async () => { const s = await snap(pHid); return s && s.status === 'nosignal' && s.el.t > 0.2; }, 9000);
  const popHid = await openPopup(pHid);
  await scrollClick(popHid, '#inspectNetBtn');
  const resHid = await waitFor('hidden hex inspect done', () => r.evaluate(popHid, `(() => {
    if (document.querySelector('#inspectNetBtn').disabled) return null;
    return { btnHidden: document.querySelector('#bridgeBtn').hidden, note: document.querySelector('#netDiagNote').textContent };
  })()`), 9000);
  await scrollClick(popHid, '#more summary');
  await r.evaluate(popHid, `(() => { window.__cHid = null; navigator.clipboard.writeText = async t => { window.__cHid = t; }; })()`);
  await scrollClick(popHid, '#copyDiagBtn');
  const diagHid = JSON.parse(await waitFor('hid diag copied', () => r.evaluate(popHid, `window.__cHid`), 4000));
  check('2.2 hidden 32-hex introduced only after 302 Location rejected (bridgeErrHiddenRedirectHex)',
    resHid.btnHidden === true && diagHid.sensitivePathKind === 'hex_segment' && diagHid.sensitivePathHop === 'redirect_target' && diagHid.bridgeBlockReason === 'bridgeErrHiddenRedirectHex',
    { resHid, hop: diagHid.sensitivePathHop, reason: diagHid.bridgeBlockReason });
  await closeCtx(popHid);
  await closeCtx(pHid);

  /* === 2b. Точечная проверка: защищённый ресурс с Cache-Control: public отклонён === */
  log('--- 2b. Protected resources WITH Cache-Control: public remain rejected ---');
  for (const [label, route, expDiag, expElig, expCachePub] of [
    ['2.3 Cache-Control: public + final Set-Cookie rejected', `/redir-prot-sc/1/${hexSeg}/tone.mp4?file=p1`, 'set_cookie_on_final_response', 'blocked_final_set_cookie', true],
    ['2.4 Cache-Control: public + WWW-Authenticate rejected', `/redir-prot-auth/1/${hexSeg}/tone.mp4?file=p2`, 'auth_in_request', 'blocked_auth', true],
    ['2.5 Cache-Control: public + Vary: Cookie/Authorization rejected', `/redir-prot-vary/1/${hexSeg}/tone.mp4?file=p3`, 'document_or_private_response', 'blocked_private_or_doc', false],
  ]) {
    const protUrl = `${A_AUX}${route}`;
    const pProt = await r.open(`${A_AUX}/player.html?src=${encodeURIComponent(protUrl)}`);
    await activate(pProt);
    const sProt = await waitFor(`${label} nosignal`, async () => {
      const s = await snap(pProt);
      return s && s.status === 'nosignal' && s.el.t > 0.2 && s;
    }, 9000);
    const popProt = await openPopup(pProt);
    await scrollClick(popProt, '#inspectNetBtn');
    const resProt = await waitFor(`${label} inspect`, () => r.evaluate(popProt, `(() => {
      if (document.querySelector('#inspectNetBtn').disabled) return null;
      return { bridgeRowHidden: document.querySelector('#bridgeRow').hidden, btnHidden: document.querySelector('#bridgeBtn').hidden };
    })()`), 9000);
    const stProt = await r.evaluate(popProt, `browser.runtime.sendMessage({ type: 'ac-netdiag-status', tabId: ${await tabIdOf(pProt)} })`);
    const directProt = await r.evaluate(extPage, `(async () => browser.runtime.sendMessage({
      type: 'ac-consent',
      op: 'bridgeAdd',
      payload: { tabId: ${await tabIdOf(pProt)}, page: ${JSON.stringify(A_AUX)}, cdn: ${JSON.stringify(B_AUX)}, scope: 'exact', action: 'allow', persistence: 'session', url: ${JSON.stringify(protUrl)}, allowRedirect: true, publicHexConfirmed: true },
    }))()`);
    check(label,
      sProt.el.nativeMuted === false &&
      resProt.bridgeRowHidden === true &&
      resProt.btnHidden === true &&
      stProt?.trace?.diagnosis === expDiag &&
      stProt?.trace?.bridgeEligibility === expElig &&
      stProt?.trace?.finalCachePublic === expCachePub &&
      directProt && directProt.ok === false,
      { resProt, diag: stProt?.trace?.diagnosis, elig: stProt?.trace?.bridgeEligibility, finalCachePublic: stProt?.trace?.finalCachePublic, directProt });
    await closeCtx(popProt);
    await closeCtx(pProt);
  }

  /* === 3. Короткая регрессия Automatic Compatibility без моста === */
  log('--- 3. Auto-CORS regression ---');
  const pAuto = await r.open(`${A}/player.html?src=${encodeURIComponent(A + '/redir-head405-getcors/tone.mp4?file=r1')}`);
  await activate(pAuto);
  const sAuto = await waitFor('Auto-CORS active without bridge', async () => {
    const s = await snap(pAuto);
    return s && s.status === 'active' && s.el.t > 0.2 && s;
  }, 9000);
  check('3.1 Automatic Compatibility compresses 302+HEAD405->GET206 without bridge',
    sAuto.el.crossOrigin === 'anonymous' && sAuto.el.nativeMuted === true,
    sAuto.el);
  await closeCtx(pAuto);

} catch (e) {
  check('FATAL', false, String((e && e.stack) || e));
} finally {
  clearTimeout(watchdog);
  if (srvA) try { srvA.close(); } catch {}
  if (srvB) try { srvB.close(); } catch {}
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
