/* Приёмка ACE 2.2.0 (Firefox 162+, mock cubeb, БЕЗ ЗВУКА).
 *
 * Три целевых сценария экспериментального CORS-моста (ACE 2.2):
 *   1. Публичный тестовый MP4 без ACAO (206 Range и 302 редирект) сжимается после
 *      явного согласия на пару (page, cdn) через #bridgeBtn в попапе (inRange → outRange).
 *   2. При выключенной опции (даже в Global), подписанном URL (?token=...),
 *      private / Set-Cookie ответах и fetch/XHR со страницы — сетевые ответы не
 *      изменяются, оригинал играет без ошибок.
 *   3. Отключение пары в Настройках отзывает webRequestBlocking + host-доступ к CDN,
 *      возвращает нативное воспроизведение и не оставляет загрязнения кэша в новой вкладке.
 *
 * Запуск: node tools/ace22_check.mjs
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
const OUT = path.join(ROOT, 'reports', 'ace22-check.json');
const PORT = 9455;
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
  const T = window.__t = {
    taps: [], srcTap: new WeakMap(), ctxs: [], status: null, rec: false, buf: [],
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
      construct(t, a, nt) { const c = Reflect.construct(t, a, nt); T.ctxs.push(c); return c; },
    });
    const p = AC.prototype;
    const cmss = p.createMediaStreamSource;
    p.createMediaStreamSource = function (...a) { const n = cmss.apply(this, a); wire(n, 'in'); return n; };
    const disc = AudioNode.prototype.disconnect;
    AudioNode.prototype.disconnect = function (...a) { const t = T.srcTap.get(this); if (t) t.disc = true; return disc.apply(this, a); };
    const conn = AudioNode.prototype.connect;
    AudioNode.prototype.connect = function (d, ...r) { if (d instanceof AudioDestinationNode) wire(this, 'out'); return conn.call(this, d, ...r); };
  }
  window.addEventListener('message', e => {
    const d = e.data;
    if (d && d.__aceOut === true && d.type === 'status') T.status = d;
  });
  setInterval(() => {
    const peaks = [];
    for (const tap of T.taps) {
      tap.an.getFloatTimeDomainData(tap.buf);
      let p = 0;
      for (let i = 0; i < tap.buf.length; i++) { const x = Math.abs(tap.buf[i]); if (x > p) p = x; }
      tap.last = p; if (p > tap.max) tap.max = p;
      peaks.push(+p.toFixed(5));
    }
    const el = document.querySelector('video, audio');
    if (!T.rec || !el) return;
    const md = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'muted');
    T.buf.push({ t: Math.round(performance.now()), p: peaks, nm: md.get.call(el) ? 1 : 0, ps: el.paused ? 1 : 0 });
  }, 10);
  T.snap = () => {
    const el = document.querySelector('video, audio');
    const md = el ? Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'muted') : null;
    const kinds = T.taps.map(x => x.kind);
    return {
      status: T.status ? T.status.reason : null,
      noCorsOrigins: T.status ? T.status.noCorsOrigins : null,
      ctxStates: T.ctxs.map(c => c.state),
      el: el ? {
        paused: el.paused, muted: el.muted, nativeMuted: md.get.call(el),
        t: +el.currentTime.toFixed(2), err: el.error ? el.error.code : null,
        crossOrigin: el.getAttribute('crossorigin'), src: el.currentSrc || el.src,
      } : null,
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
  log('HARD TIMEOUT');
  if (stand) stand.kill();
  if (run) { killOwnFirefox(run.profile); try { run.proc.kill(); } catch {} }
  process.exit(2);
}, 180000);

const snap = ctx => run.evaluate(ctx, 'window.__t ? window.__t.snap() : null');
const activate = ctx => run.conn.cmd('browsingContext.activate', { context: ctx });
const close = ctx => run.conn.cmd('browsingContext.close', { context: ctx }).catch(() => {});
async function waitFor(label, fn, timeout = 9000, every = 200) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    try { last = await fn(); if (last) return last; } catch (e) { last = { __error: e.message }; }
    await sleep(every);
  }
  throw new Error(`TIMEOUT ${label}: last=${JSON.stringify(last).slice(0, 300)}`);
}
async function scrollClick(ctx, sel) {
  await run.evaluate(ctx, `document.querySelector(${JSON.stringify(sel)})?.scrollIntoView({ block: 'center', behavior: 'instant' }); 1`);
  await trustedClick(run, ctx, sel);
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
  if (!up) throw new Error('stand failed');

  run = await launch({ port: PORT });
  const iso = await proveIsolation(run);
  if (!iso.ok) throw new Error('isolation not proven: ' + JSON.stringify(iso.proof));
  check('0. isolation proven before play', true, iso.proof.prefs);

  workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ace22-ext-'));
  const xpi = path.join(workDir, path.basename(ZIP));
  fs.copyFileSync(ZIP, xpi);
  const inst = await run.conn.cmd('webExtension.install', { extensionData: { type: 'path', path: xpi } });
  const info = await extensionUuid(run, iso.ctx, inst.extension);
  check('0b. install 2.2.0: zero host/webRequest perms at install', info.version === VER && info.perms.length === 0, info);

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
    bridgeHidden: document.querySelector('#bridgeRow').hidden,
    bridgeLabel: document.querySelector('#bridgeLabel').textContent,
  })`);

  /* === 1. Внешний MP4 (206 Range и 302) без ACAO === */
  log('--- 1. Внешний MP4 (206 Range / 302) без ACAO ---');
  const p1 = await run.open(`${A}/player.html?src=${encodeURIComponent(B + '/range/tone.mp4?m=1')}`);
  await activate(p1);
  const pop1 = await openPopup(p1);
  await scrollClick(pop1, '#siteBtn');
  await waitFor('nosignal + bridge candidate offered', async () => {
    const ps = await popState(pop1);
    return ps.bridgeHidden === false && /127\.0\.0\.2/.test(ps.bridgeLabel) && ps;
  }, 8000);
  const sBefore = await snap(p1);
  check('1.1 off by default: native plays untouched, bridge pair offered in popup', sBefore.status === 'nosignal' && sBefore.el.nativeMuted === false, { status: sBefore.status, noCorsOrigins: sBefore.noCorsOrigins });

  await activate(p1);
  await scrollClick(pop1, '#bridgeBtn');
  const sActive = await waitFor('active via CORS bridge', async () => {
    const s = await snap(p1);
    return s.status === 'active' && s.el.t > 0.2 && s;
  }, 9000).catch(async e => {
    const ps = await popState(pop1);
    const s = await snap(p1);
    const perms = await run.evaluate(extPage, `(async () => browser.permissions.getAll())()`);
    const syncSt = await run.evaluate(extPage, `(async () => {
      const bg = browser.extension.getBackgroundPage();
      const st = await browser.storage.sync.get(['corsBridgePairs']);
      return {
        pairs: st.corsBridgePairs,
        hasWebReq: !!browser.webRequest,
        diag: bg && bg.__aceBridgeDiag ? { active: bg.__aceBridgeDiag.active, err: bg.__aceBridgeDiag.lastError, pairs: bg.__aceBridgeDiag.pairs } : null,
      };
    })()`);
    throw new Error(`${e.message} pop=${JSON.stringify(ps)} snap=${JSON.stringify(s)} perms=${JSON.stringify(perms)} sync=${JSON.stringify(syncSt)}`);
  });
  const rng1 = levels(await measure(p1, 4500), sActive.idx);
  check('1.2 206 Range MP4 without ACAO compressed after explicit pair consent', sActive.el.nativeMuted === true && sActive.el.crossOrigin === 'anonymous' && rng1.inRange > 15 && rng1.outRange <= 8, { el: sActive.el, rng1 });

  // Проверяем 302 без ACAO с уже согласованной парой
  await run.evaluate(p1, `window.t.setSrc('/redir-range/tone.mp4?m=2'); 1`);
  const sRedir = await waitFor('302 without ACAO compressed', async () => {
    const s = await snap(p1);
    return s.status === 'active' && s.el.src.includes('redir-range') && s;
  }, 9000);
  check('1.3 302 redirect without ACAO compressed for consented pair', sRedir.status === 'active' && sRedir.el.nativeMuted === true, sRedir.el);

  /* === 2. Ограничение области и отказ на чувствительных ответах === */
  log('--- 2. Изоляция fetch/XHR, ?token=, private, Set-Cookie ---');
  const fetchBlocked = await run.evaluate(p1, `(async () => {
    try { await fetch('${B}/range/tone.mp4?m=1', { mode: 'cors' }); return { blocked: false }; }
    catch (e) { return { blocked: true, err: String(e) }; }
  })()`);
  check('2.1 fetch() from page still blocked by CORS (types:[media] + no-store)', fetchBlocked.blocked === true, fetchBlocked);

  await run.evaluate(p1, `window.t.setSrc('${B}/range/tone.mp4?token=secret123'); 1`);
  const sSigned = await waitFor('signed URL skipped by bridge & reverted native', async () => {
    const s = await snap(p1);
    return s.status === 'nosignal' && s.el.crossOrigin === null && s.el.t > 0.2 && s;
  }, 9000);
  const psSigned = await popState(pop1);
  check('2.2 signed URL (?token=) skipped, not offered, original plays natively', sSigned.el.nativeMuted === false && psSigned.bridgeHidden === true, { sSigned, psSigned });

  await run.evaluate(p1, `window.t.setSrc('${B}/private/tone.mp4'); 1`);
  const sPriv = await waitFor('Cache-Control: private reverted native', async () => {
    const s = await snap(p1);
    return s.status === 'nosignal' && s.el.crossOrigin === null && s.el.t > 0.2 && s;
  }, 9000);
  check('2.3 Cache-Control: private skipped and reverted natively', sPriv.el.nativeMuted === false && sPriv.el.err === null, sPriv.el);

  await run.evaluate(p1, `window.t.setSrc('${B}/setcookie/tone.mp4'); 1`);
  const sCook = await waitFor('Set-Cookie reverted native', async () => {
    const s = await snap(p1);
    return s.status === 'nosignal' && s.el.crossOrigin === null && s.el.t > 0.2 && s;
  }, 9000);
  check('2.4 Set-Cookie skipped and reverted natively', sCook.el.nativeMuted === false && sCook.el.err === null, sCook.el);

  /* === 3. Отзыв пары в Настройках и возврат оригинала === */
  log('--- 3. Отключение пары, отзыв прав и отсутствие загрязнения кэша ---');
  await run.evaluate(p1, `window.t.setSrc('${B}/cache/tone.mp4?k=rev'); 1`);
  await waitFor('cacheable video active on bridge', async () => (await snap(p1)).status === 'active', 9000);

  await scrollClick(extPage, '#bridgeList .site .mini');
  const sRev = await waitFor('bridge removed → native restored', async () => {
    const s = await snap(p1);
    return s.status === 'nosignal' && s.el.crossOrigin === null && s.el.nativeMuted === false && s;
  }, 9000).catch(async e => {
    const s = await snap(p1);
    const pairs = await run.evaluate(extPage, `(async () => (await browser.storage.sync.get(['corsBridgePairs'])).corsBridgePairs)()`);
    throw new Error(`${e.message} snap=${JSON.stringify(s)} pairs=${JSON.stringify(pairs)}`);
  });
  const permsAfter = await run.evaluate(extPage, `(async () => browser.permissions.getAll())()`);
  check('3.1 bridge removal restores native audio and revokes webRequestBlocking + CDN host perm', !permsAfter.permissions.includes('webRequestBlocking') && !permsAfter.origins.includes('http://127.0.0.2/*'), { sRev, permsAfter });

  // Новая вкладка не получает отравленный кэш
  const pFresh = await run.open(`${A}/player.html?src=${encodeURIComponent(B + '/cache/tone.mp4?k=rev')}&co=anonymous`);
  await activate(pFresh);
  await sleep(1200);
  const freshErr = await run.evaluate(pFresh, `(() => { const v = document.querySelector('video'); return { err: v.error ? v.error.code : null, t: v.currentTime }; })()`);
  check('3.2 fresh tab after bridge removal gets no poisoned CORS cache', freshErr.err !== null && freshErr.t === 0, freshErr);

  await close(pFresh);
  await close(pop1);
  await close(p1);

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
