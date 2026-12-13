/* Приёмка ACE 2.2.1 (Firefox 162+, mock cubeb, БЕЗ ЗВУКА).
 *
 * Проверки экспериментального CORS-моста (ACE 2.2):
 *   1. Публичный тестовый MP4 без ACAO (206 Range и 302 редирект) сжимается ТОЛЬКО для
 *      явно согласованного конкретного URL ресурса ({ page, cdn, url }) — другой URL на
 *      том же CDN без согласия остаётся нативным; правила не сохраняются на диск (session-only).
 *   2. При выключенной опции, подписанном URL (?token=...), private / Set-Cookie, fetch()
 *      и ресурсах с уже существующим ACAO — сетевые ответы (включая Cache-Control) не меняются.
 *   3. Отключение правила в Настройках отзывает webRequestBlocking + host-доступ к CDN,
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
  check('1.2 206 Range MP4 without ACAO compressed after explicit resource consent', sActive.el.nativeMuted === true && sActive.el.crossOrigin === 'anonymous' && rng1.inRange > 15 && rng1.outRange <= 8, { el: sActive.el, rng1 });

  const sessionCheck = await run.evaluate(extPage, `(async () => {
    const syncSt = await browser.storage.sync.get(null);
    const listRes = await browser.runtime.sendMessage({ type: 'ac-bridge-list' });
    return { syncHasBridge: 'corsBridgePairs' in syncSt || 'corsBridgeRules' in syncSt, rules: listRes && listRes.corsBridgeRules };
  })()`);
  check('1.2b rules live in session/memory only and are NOT persisted in storage.sync', !sessionCheck.syncHasBridge && Array.isArray(sessionCheck.rules) && sessionCheck.rules.length === 1 && sessionCheck.rules[0].url === B + '/range/tone.mp4?m=1', sessionCheck);

  // Другой URL на ТОМ ЖЕ CDN без явного согласия НЕ должен автоматически попадать под мост!
  await run.evaluate(p1, `window.t.setSrc('${B}/media/tone.mp4?other=1'); 1`);
  const sOtherUrl = await waitFor('other URL on same CDN stays unbridged', async () => {
    const s = await snap(p1);
    return s.status === 'nosignal' && s.el.crossOrigin === null && s.el.t > 0.2 && s;
  }, 9000);
  const psOther = await waitFor('popup offers the exact new resource path', async () => {
    const ps = await popState(pop1);
    return ps.bridgeHidden === false && ps.bridgeLabel.includes('/media/tone.mp4?other=1') && ps;
  }, 8000);
  check('1.3 different URL on same CDN is NOT bridged automatically; popup offers exact new resource', sOtherUrl.el.nativeMuted === false && psOther.bridgeLabel.includes('tone.mp4?other=1'), { sOtherUrl, psOther });

  // Явно согласованный 302-редирект (без ACAO) сжимается только для согласованного URL
  const redirUrl = `${A}/redir-range/tone.mp4?m=2`;
  const addRedirRes = await run.evaluate(extPage, `(async () => browser.runtime.sendMessage({ type: 'ac-consent', op: 'bridgeAdd', payload: { page: ${JSON.stringify(A)}, cdn: ${JSON.stringify(B)}, url: ${JSON.stringify(redirUrl)} } }))()`);
  if (!addRedirRes || !addRedirRes.ok) throw new Error('bridgeAdd redirect failed: ' + JSON.stringify(addRedirRes));
  await run.evaluate(p1, `window.t.setSrc('/redir-range/tone.mp4?m=2'); 1`);
  const sRedir = await waitFor('302 without ACAO compressed for consented redirect URL', async () => {
    const s = await snap(p1);
    return s.status === 'active' && s.el.src.includes('redir-range') && s;
  }, 9000).catch(async e => {
    const s = await snap(p1);
    const diag = await run.evaluate(extPage, `(() => { const bg = browser.extension.getBackgroundPage(); return bg && bg.__aceBridgeDiag; })()`);
    throw new Error(`${e.message} addRedir=${JSON.stringify(addRedirRes)} snap=${JSON.stringify(s)} diag=${JSON.stringify(diag)}`);
  });
  check('1.4 consented 302 redirect URL without ACAO compressed', sRedir.status === 'active' && sRedir.el.nativeMuted === true, sRedir.el);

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

  // Проверка 2.5: Cache-Control: no-store ставится ТОЛЬКО на реально модифицированные ответы
  const hdrRes = await run.evaluate(extPage, `(() => {
    window.__aceObs = [];
    window.__aceObsFn = d => {
      const cc = (d.responseHeaders || []).find(h => h.name.toLowerCase() === 'cache-control');
      const acao = (d.responseHeaders || []).find(h => h.name.toLowerCase() === 'access-control-allow-origin');
      window.__aceObs.push({ url: d.url, cc: cc ? cc.value : null, acao: acao ? acao.value : null });
    };
    browser.webRequest.onCompleted.addListener(window.__aceObsFn, { urls: ['http://127.0.0.2/*'], types: ['media'] }, ['responseHeaders']);
    return true;
  })()`);
  if (!hdrRes) throw new Error('observer setup failed');
  await run.evaluate(p1, `window.t.setSrc('${B}/range/tone.mp4?m=1'); 1`);
  await waitFor('bridged stream observed', async () => {
    return run.evaluate(extPage, `window.__aceObs.some(x => x.url === '${B}/range/tone.mp4?m=1')`);
  }, 8000);
  await run.evaluate(p1, `window.t.setSrc('${B}/cache/tone.mp4?unapproved=1'); 1`);
  await waitFor('unbridged stream observed', () => run.evaluate(extPage, `window.__aceObs.some(x => x.url === '${B}/cache/tone.mp4?unapproved=1')`), 8000);
  const obsList = await run.evaluate(extPage, `(() => {
    browser.webRequest.onCompleted.removeListener(window.__aceObsFn);
    return window.__aceObs;
  })()`);
  const modRow = obsList.find(x => x.url === `${B}/range/tone.mp4?m=1`);
  const unmodRow = obsList.find(x => x.url === `${B}/cache/tone.mp4?unapproved=1`);
  check('2.5 Cache-Control: no-store applied ONLY to modified responses (unmodified keeps original Cache-Control)', !!(modRow && modRow.cc === 'no-store' && modRow.acao === A && unmodRow && unmodRow.cc === 'public, max-age=3600' && unmodRow.acao === null), { modRow, unmodRow, obsList });

  /* === 3. Отзыв правил в Настройках и возврат оригинала === */
  log('--- 3. Отключение правил, отзыв прав и отсутствие загрязнения кэша ---');
  await run.evaluate(p1, `window.t.setSrc('${B}/cache/tone.mp4?k=rev'); 1`);
  await waitFor('cacheable video offers bridge button in popup', async () => {
    const ps = await popState(pop1);
    return ps.bridgeHidden === false && ps.bridgeLabel.includes('tone.mp4?k=rev') && ps;
  }, 9000);
  await activate(p1);
  await scrollClick(pop1, '#bridgeBtn');
  await waitFor('cacheable video active on bridge', async () => (await snap(p1)).status === 'active', 9000);

  // Удаляем все активные правила (триггерим кнопки в #bridgeList до пустого списка)
  for (let guard = 0; guard < 10; guard++) {
    const hasBtn = await run.evaluate(extPage, `!!document.querySelector('#bridgeList .site .mini')`);
    if (!hasBtn) break;
    await scrollClick(extPage, '#bridgeList .site .mini');
    await sleep(250);
  }
  const sRev = await waitFor('bridge removed → native restored', async () => {
    const s = await snap(p1);
    return s.status === 'nosignal' && s.el.crossOrigin === null && s.el.nativeMuted === false && s;
  }, 9000).catch(async e => {
    const s = await snap(p1);
    const rules = await run.evaluate(extPage, `(async () => browser.runtime.sendMessage({ type: 'ac-bridge-list' }))()`);
    throw new Error(`${e.message} snap=${JSON.stringify(s)} rules=${JSON.stringify(rules)}`);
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
