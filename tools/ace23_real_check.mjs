/* Проверка ACE 2.3.0 на публичных веб-ресурсах + замер CPU/RAM/latency (Firefox mock-cubeb, БЕЗ ЗВУКА).
 *
 * Строго отдельный временный профиль, proveIsolation() до первого play().
 * Проверяет только заведомо публичные тестовые ресурсы без авторизации/DRM/подписанных ссылок:
 *   1. MDN CC0 media (same/CORS) — PCM до/после, работа регулировок;
 *   2. hlsjs.video-dev.org/demo/ (MSE/blob публичный тестовый поток Big Buck Bunny) — PCM до/после;
 *   3. www.w3.org/2010/05/video/mediaevents.html (cross-origin media.w3.org без ACAO) — оригинал сохранён, мост НЕ трогает;
 *   4. Global mode + YouTube — исключение работает, движок не внедряется;
 *   5. Сравнительный замер CPU/RAM/latency (ACE disabled vs allowlist-bypass vs active DSP).
 *
 * Запуск: node tools/ace23_real_check.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { launch, proveIsolation, extensionUuid, trustedClick, flushLog as log, killOwnFirefox } from './ace2_lib.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VER = JSON.parse(fs.readFileSync(path.join(ROOT, 'src', 'version.json'), 'utf8')).version;
const ZIP = path.join(ROOT, 'dist-release', `audio-compressor-everywhere-${VER}-firefox.zip`);
const OUT = path.join(ROOT, 'reports', 'ace23-real-check.json');
const PORT = 9459;

const out = { date: new Date().toISOString(), version: VER, checks: [], metrics: {} };
let failed = 0;
function check(name, ok, detail) {
  out.checks.push({ name, ok: !!ok, detail });
  log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail !== undefined ? ' — ' + JSON.stringify(detail).slice(0, 260) : ''}`);
  if (!ok) failed++;
}

const PROBE = `() => {
  if (window.__t) return;
  const T = window.__t = { taps: [], ctxs: [], status: null, meter: null, rec: false, buf: [] };
  const wire = (node, kind) => {
    const c = node.context;
    const an = c.createAnalyser();
    an.fftSize = 1024;
    node.connect(an);
    T.taps.push({ kind, type: node.constructor.name, an, buf: new Float32Array(1024), c });
  };
  const AC = window.AudioContext;
  if (AC) {
    window.AudioContext = new Proxy(AC, { construct(t, a, nt) { const c = Reflect.construct(t, a, nt); T.ctxs.push(c); return c; } });
    const cmss = AC.prototype.createMediaStreamSource;
    AC.prototype.createMediaStreamSource = function (...a) { const n = cmss.apply(this, a); wire(n, 'in'); return n; };
    const conn = AudioNode.prototype.connect;
    AudioNode.prototype.connect = function (d, ...r) { if (d instanceof AudioDestinationNode) wire(this, 'out'); return conn.call(this, d, ...r); };
  }
  window.addEventListener('message', e => {
    if (e.data && e.data.__aceOut === true) {
      if (e.data.type === 'status') T.status = e.data;
      if (e.data.type === 'meter') T.meter = e.data;
    }
  });
  setInterval(() => {
    const peaks = [];
    for (const tap of T.taps) {
      tap.an.getFloatTimeDomainData(tap.buf);
      let p = 0;
      for (let i = 0; i < tap.buf.length; i++) { const x = Math.abs(tap.buf[i]); if (x > p) p = x; }
      peaks.push(+p.toFixed(5));
    }
    const el = document.querySelector('video, audio');
    if (!T.rec || !el) return;
    const md = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'muted');
    T.buf.push({ t: Math.round(performance.now()), p: peaks, nm: md.get.call(el) ? 1 : 0, ps: el.paused ? 1 : 0 });
  }, 20);
  T.snap = () => {
    const el = document.querySelector('video, audio');
    const md = el ? Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'muted') : null;
    const kinds = T.taps.map(x => x.kind);
    const activeCtx = T.ctxs.find(c => c.state === 'running') || T.ctxs[0] || null;
    return {
      href: location.href,
      origin: location.origin,
      ace: !!window.__ace2,
      status: T.status ? T.status.reason : null,
      meter: T.meter,
      ctx: activeCtx ? { state: activeCtx.state, baseLatencyMs: +(Number(activeCtx.baseLatency || 0) * 1000).toFixed(2), outputLatencyMs: +(Number(activeCtx.outputLatency || 0) * 1000).toFixed(2) } : null,
      el: el ? { paused: el.paused, muted: el.muted, nativeMuted: md.get.call(el), t: +el.currentTime.toFixed(2), err: el.error ? el.error.code : null, crossOrigin: el.getAttribute('crossorigin'), src: String(el.currentSrc || el.src || '').slice(0, 120) } : null,
      idx: { in: kinds.lastIndexOf('in'), outs: kinds.reduce((a, k, i) => (k === 'out' ? [...a, i] : a), []) },
    };
  };
}`;

function pcmStats(buf, idx) {
  const db = x => (x > 1e-6 ? 20 * Math.log10(x) : -120);
  const inCh = idx.in;
  const outChs = idx.outs || [];
  const ins = [];
  const outs = [];
  for (const s of buf) {
    if (s.ps) continue;
    const pi = s.p[inCh] || 0;
    const po = Math.max(0, ...outChs.map(c => s.p[c] || 0));
    if (pi > 1e-5 && po > 1e-5) {
      ins.push(db(pi));
      outs.push(db(po));
    }
  }
  if (!ins.length) return { samples: 0 };
  ins.sort((a, b) => a - b);
  outs.sort((a, b) => a - b);
  const pct = (arr, q) => arr[Math.min(arr.length - 1, Math.floor(arr.length * q))];
  const inRange = +(pct(ins, 0.9) - pct(ins, 0.1)).toFixed(2);
  const outRange = +(pct(outs, 0.9) - pct(outs, 0.1)).toFixed(2);
  const inMean = +(ins.reduce((a, b) => a + b, 0) / ins.length).toFixed(2);
  const outMean = +(outs.reduce((a, b) => a + b, 0) / outs.length).toFixed(2);
  return { samples: ins.length, inMeanDb: inMean, outMeanDb: outMean, inRangeP90P10Db: inRange, outRangeP90P10Db: outRange };
}

function measureProfileTreeCpuRam(profileDir) {
  const tag = path.basename(profileDir).replace(/'/g, "''");
  const ps = `
$procs = Get-CimInstance Win32_Process -Filter "Name='firefox.exe'" | Where-Object { $_.CommandLine -like '*${tag}*' }
$ids = @($procs | ForEach-Object { [int]$_.ProcessId })
$cpu = 0.0; $ws = 0L; $priv = 0L
foreach ($id in $ids) {
  try {
    $p = Get-Process -Id $id -ErrorAction Stop
    $cpu += [double]$p.CPU
    $ws += [int64]$p.WorkingSet64
    $priv += [int64]$p.PrivateMemorySize64
  } catch {}
}
@{ count = $ids.Count; cpuSec = [math]::Round($cpu, 4); wsMB = [math]::Round($ws / 1MB, 2); privMB = [math]::Round($priv / 1MB, 2) } | ConvertTo-Json -Compress
`;
  const raw = execFileSync('powershell', ['-NoProfile', '-Command', ps], { encoding: 'utf8' }).trim();
  return JSON.parse(raw || '{}');
}

let run = null;
let workDir = null;
const watchdog = setTimeout(() => {
  log('HARD TIMEOUT');
  if (run) { killOwnFirefox(run.profile); try { run.proc.kill(); } catch {} }
  process.exit(2);
}, 240000);

async function waitFor(label, fn, timeout = 15000, every = 250) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    try { last = await fn(); if (last) return last; } catch (e) { last = { __error: e.message }; }
    await sleep(every);
  }
  throw new Error(`TIMEOUT ${label}: last=${JSON.stringify(last).slice(0, 300)}`);
}

try {
  run = await launch({ port: PORT });
  const iso = await proveIsolation(run, 'https://example.com');
  if (!iso.ok) throw new Error('isolation not proven: ' + JSON.stringify(iso.proof));
  check('0. isolation proven before play (mock-cubeb + volume_scale=0.0)', true, iso.proof.prefs);

  workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ace23-real-'));
  const xpi = path.join(workDir, path.basename(ZIP));
  fs.copyFileSync(ZIP, xpi);
  const inst = await run.conn.cmd('webExtension.install', { extensionData: { type: 'path', path: xpi } });
  const info = await extensionUuid(run, iso.ctx, inst.extension);

  await run.conn.cmd('script.addPreloadScript', { functionDeclaration: PROBE });
  const optUrl = `moz-extension://${info.uuid}/options/options.html`;
  const popBase = `moz-extension://${info.uuid}/popup/popup.html`;
  const extPage = await run.open(optUrl);
  const snap = ctx => run.evaluate(ctx, 'window.__t ? window.__t.snap() : null');
  const activate = ctx => run.conn.cmd('browsingContext.activate', { context: ctx });
  const close = ctx => run.conn.cmd('browsingContext.close', { context: ctx }).catch(() => {});
  await close(iso.page);
  await close(iso.ctx);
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
    const p = await run.open(`${popBase}?tabId=${tid}`);
    await waitFor('popup ready', () => run.evaluate(p, `document.querySelector('#statusText').textContent !== '…'`), 5000);
    return p;
  };
  const scrollClick = async (ctx, sel) => {
    await run.evaluate(ctx, `document.querySelector(${JSON.stringify(sel)})?.scrollIntoView({ block: 'center', behavior: 'instant' }); 1`);
    await trustedClick(run, ctx, sel);
  };

  /* === 1. Внешнее CORS/CC0 медиа (https://example.com ← https://interactive-examples.mdn.mozilla.net) === */
  log('--- 1. Внешнее cross-origin CORS медиа (MDN t-rex-roar.mp3 на example.com) + CPU/RAM ---');
  const pMdn = await run.open('https://example.com/');
  await activate(pMdn);
  const startMdn = await run.evaluate(pMdn, `(() => {
    const a = document.createElement('audio');
    a.id = 'ace-real-audio';
    a.src = 'https://interactive-examples.mdn.mozilla.net/media/cc0-audio/t-rex-roar.mp3';
    a.loop = true;
    a.controls = true;
    document.body.appendChild(a);
    return a.play().then(() => true).catch(e => String(e));
  })()`);
  await waitFor('MDN CC0 audio playing', () => run.evaluate(pMdn, `(() => {
    const v = document.querySelector('audio');
    return v && !v.paused && v.readyState >= 2;
  })()`), 15000);
  if (startMdn !== true) log('note play promise:', String(startMdn));

  // Замер 1: ACE НЕ разрешён на сайте (нативное воспроизведение)
  const cpu0a = measureProfileTreeCpuRam(run.profile);
  await sleep(4000);
  const cpu0b = measureProfileTreeCpuRam(run.profile);
  const snapIdle = await snap(pMdn);
  out.metrics.idleNoAce = { cpuDeltaSec: +(cpu0b.cpuSec - cpu0a.cpuSec).toFixed(3), wsMB: cpu0b.wsMB, privMB: cpu0b.privMB, procs: cpu0b.count };
  check('1.1 External CORS audio plays untouched when site not allowed', snapIdle.ace === false && snapIdle.el.nativeMuted === false, snapIdle.el);

  // Разрешаем сайт через попап → HEAD-проба находит ACAO → кнопка Перезагрузить → сжатие
  const popMdn = await openPopup(pMdn);
  await scrollClick(popMdn, '#siteBtn');
  await waitFor('corsReloadBtn visible via HEAD probe on real CORS audio', () => run.evaluate(popMdn, `!document.querySelector('#corsReloadBtn').hidden`), 15000).catch(async e => {
    const sn = await snap(pMdn);
    const ps = await run.evaluate(popMdn, `({ tabUrl: location.search, status: document.querySelector('#statusText').textContent, siteBtn: document.querySelector('#siteBtn').textContent, corsHidden: document.querySelector('#corsReloadBtn').hidden, bridgeHidden: document.querySelector('#bridgeRow').hidden })`);
    throw new Error(`${e.message} snap=${JSON.stringify(sn)} pop=${JSON.stringify(ps)}`);
  });
  await scrollClick(popMdn, '#corsReloadBtn');
  const mdnActive = await waitFor('MDN active DSP after CORS reload', async () => {
    const s = await snap(pMdn);
    return s && s.status === 'active' && s.idx.in >= 0 && s.idx.outs.length > 0 && s;
  }, 15000);

  // Замер 2: ACE активен (5s записи PCM + CPU/RAM)
  const cpu1a = measureProfileTreeCpuRam(run.profile);
  await run.evaluate(pMdn, `window.__t.buf = []; window.__t.rec = true; 1`);
  await sleep(5000);
  const bufMdn = await run.evaluate(pMdn, `window.__t.rec = false; window.__t.buf`);
  const cpu1b = measureProfileTreeCpuRam(run.profile);
  const statsMdn = pcmStats(bufMdn, mdnActive.idx);
  const snapActiveMdn = await snap(pMdn);
  out.metrics.activeMdn = {
    cpuDeltaSec: +(cpu1b.cpuSec - cpu1a.cpuSec).toFixed(3),
    wsMB: cpu1b.wsMB,
    privMB: cpu1b.privMB,
    ctxLatency: snapActiveMdn.ctx,
    pcm: statsMdn,
  };
  check('1.2 External CORS audio hooked after HEAD probe + reload and dynamically compressed', mdnActive.el.nativeMuted === true && mdnActive.ctx.state === 'running' && statsMdn.samples > 10 && statsMdn.outRangeP90P10Db < statsMdn.inRangeP90P10Db, { statsMdn, ctx: snapActiveMdn.ctx });

  // Проверка регулировки: поднимаем makeupGain до +12 dB -> выходной средний уровень должен вырасти!
  await run.evaluate(popMdn, `document.querySelector('#p-makeupGain').value = '12'; document.querySelector('#p-makeupGain').dispatchEvent(new Event('input')); 1`);
  await sleep(600);
  await run.evaluate(pMdn, `window.__t.buf = []; window.__t.rec = true; 1`);
  await sleep(3000);
  const bufBoost = await run.evaluate(pMdn, `window.__t.rec = false; window.__t.buf`);
  const statsBoost = pcmStats(bufBoost, mdnActive.idx);
  check('1.3 Adjusting make-up gain (+12 dB) visibly raises output level', typeof statsBoost.outMeanDb === 'number' && typeof statsMdn.outMeanDb === 'number' && statsBoost.outMeanDb > statsMdn.outMeanDb + 4, { beforeDb: statsMdn.outMeanDb, afterBoostDb: statsBoost.outMeanDb });

  // Замер 3: Остановка через A/B bypass (сохранение оригинала + CPU при bypass)
  await scrollClick(popMdn, '#abBtn');
  const mdnBypass = await waitFor('MDN A/B bypass restores native audio', async () => {
    const s = await snap(pMdn);
    return s && s.status === 'ab' && s.el.nativeMuted === false && s;
  }, 8000);
  const cpu2a = measureProfileTreeCpuRam(run.profile);
  await sleep(4000);
  const cpu2b = measureProfileTreeCpuRam(run.profile);
  out.metrics.bypassAb = { cpuDeltaSec: +(cpu2b.cpuSec - cpu2a.cpuSec).toFixed(3), wsMB: cpu2b.wsMB, privMB: cpu2b.privMB };
  check('1.4 Stopping DSP (A/B bypass) restores native unmuted playback', mdnBypass.el.nativeMuted === false && mdnBypass.el.paused === false, mdnBypass.el);
  await close(popMdn);
  await close(pMdn);

  /* === 2. Реальный MSE/blob плеер (https://hlsjs.video-dev.org/demo/) === */
  log('--- 2. MSE / blob публичный плеер (hlsjs.video-dev.org) ---');
  const hlsUrl = 'https://hlsjs.video-dev.org/demo/';
  const pHls = await run.open(hlsUrl);
  await activate(pHls);
  const popHls = await openPopup(pHls);
  await scrollClick(popHls, '#siteBtn');
  await activate(pHls);
  const hlsStarted = await waitFor('hls.js blob video playing with sound', () => run.evaluate(pHls, `(() => {
    const v = document.querySelector('video');
    if (!v || !v.currentSrc) return null;
    v.muted = false; v.volume = 1;
    if (v.paused) v.play().catch(()=>{});
    return String(v.currentSrc).startsWith('blob:') && !v.paused && v.readyState >= 2;
  })()`), 20000).catch(() => false);

  if (hlsStarted) {
    const hlsActive = await waitFor('hls.js MSE active', async () => {
      const s = await snap(pHls);
      return s && s.status === 'active' && s.idx.in >= 0 && s.idx.outs.length > 0 && s;
    }, 15000).catch(() => null);
    if (hlsActive) {
      await run.evaluate(pHls, `window.__t.buf = []; window.__t.rec = true; 1`);
      await sleep(5500);
      const bufHls = await run.evaluate(pHls, `window.__t.rec = false; window.__t.buf`);
      const statsHls = pcmStats(bufHls, hlsActive.idx);
      out.metrics.hlsMse = { src: hlsActive.el.src, ctx: hlsActive.ctx, pcm: statsHls };
      check('2.1 Real MSE/blob stream (hlsjs demo) captured and compressed', hlsActive.el.nativeMuted === true && statsHls.samples > 10 && statsHls.outMeanDb !== statsHls.inMeanDb, { src: hlsActive.el.src, statsHls });
    } else {
      const sn = await snap(pHls);
      check('2.1 Real MSE/blob stream (hlsjs demo) captured and compressed', false, sn);
    }
  } else {
    log('SKIP/FAIL: hlsjs demo did not start blob stream within timeout');
    check('2.1 Real MSE/blob stream (hlsjs demo) captured and compressed', false, { reason: 'stream did not start' });
  }
  await close(popHls);
  await close(pHls);

  /* === 3. Внешнее cross-origin медиа без ACAO (www.w3.org → media.w3.org): натив сохраняется, мост НЕ трогает === */
  log('--- 3. W3C cross-origin без ACAO: оригинал сохранён, мост выкл ---');
  const w3Url = 'https://www.w3.org/2010/05/video/mediaevents.html';
  const pW3 = await run.open(w3Url);
  await activate(pW3);
  const popW3 = await openPopup(pW3);
  await scrollClick(popW3, '#siteBtn');
  await run.evaluate(pW3, `(() => {
    const v = document.querySelector('video');
    if (v) { v.muted = false; v.volume = 1; v.play().catch(()=>{}); }
    return 1;
  })()`);
  const sW3 = await waitFor('W3C no-ACAO video settles to nosignal with native audio intact', async () => {
    const s = await snap(pW3);
    if (s && s.el && s.el.paused && !s.el.ended) {
      await run.evaluate(pW3, `document.querySelector('video')?.play().catch(()=>{}); 1`);
    }
    return s && s.status === 'nosignal' && s.el && s.el.t > 0.2 && s.el.nativeMuted === false && s;
  }, 25000).catch(async e => {
    const sn = await snap(pW3);
    throw new Error(`${e.message} snapW3=${JSON.stringify(sn)}`);
  });
  const psW3 = await waitFor('popup offers exact bridge candidate for W3C media', () => run.evaluate(popW3, `(() => {
    const hidden = document.querySelector('#bridgeRow').hidden;
    if (hidden) return null;
    return { bridgeHidden: hidden, badge: document.querySelector('#bridgeBadge').textContent, label: document.querySelector('#bridgeLabel').textContent };
  })()`), 6000);
  check('3.1 W3C external no-ACAO media (media.w3.org) stays unbridged by default and plays natively', sW3.el.nativeMuted === false && sW3.el.crossOrigin === null && psW3.bridgeHidden === false, { el: sW3.el, pop: psW3 });
  await close(popW3);
  await close(pW3);

  /* === 4. Global mode не трогает YouTube (исключения + перезапуск) === */
  log('--- 4. Global mode + YouTube исключение ---');
  await run.evaluate(extPage, `document.querySelector('#optNav [data-nav="general"]')?.click(); 1`);
  await scrollClick(extPage, '#modeGroup .mode-btn[data-mode="global"]');
  await sleep(600);
  const pYt = await run.open('https://www.youtube.com/robots.txt');
  const sYt = await snap(pYt);
  check('4.1 Global mode excludes youtube.com cleanly (ace=false, not injected)', sYt.ace === false && sYt.origin === 'https://www.youtube.com', sYt);
  await close(pYt);

  // Возвращаем allowlist чтобы не оставлять *://*/* и проверяем smoke Backup & Restore
  await scrollClick(extPage, '#modeGroup .mode-btn[data-mode="allowlist"]');
  await sleep(400);
  const smokeBk = await run.evaluate(extPage, `(() => {
    const bk = window.__aceOptions.buildSafeBackup({
      mode: 'allowlist', lastMode: 'allowlist', enabled: true, lang: 'auto', theme: 'dark',
      preset: 'ffz', threshold: -50, knee: 40, ratio: 12, attack: 0, release: 0.25, makeupGain: 0,
      limiter: { enabled: false, ceiling: -1 }, profiles: {}, userPresets: {},
      allowedSites: ['https://interactive-examples.mdn.mozilla.net'], excludedSites: AceSites.DEFAULT_EXCLUSIONS,
      autoCorsSites: [], corsBridgeRules: [],
    }, false);
    const parsed = window.__aceOptions.parseImportJson(JSON.stringify(bk), false);
    return { v: bk.schemaVersion, ok: !parsed.error, nAllowed: parsed.settings.allowedSites.length };
  })()`);
  check('4.2 Smoke Backup/Restore schema v3 valid', smokeBk.v === 3 && smokeBk.ok && smokeBk.nAllowed === 1, smokeBk);

  fs.writeFileSync(OUT, JSON.stringify(out, null, 2));
  log(`итог: ${failed ? 'FAIL' : 'PASS'} (${out.checks.length} проверок, ошибок ${failed}) → ${OUT}`);
} finally {
  clearTimeout(watchdog);
  if (run) {
    killOwnFirefox(run.profile);
    try { run.proc.kill(); } catch {}
    try { fs.rmSync(run.profile, { recursive: true, force: true }); } catch {}
  }
  if (workDir) try { fs.rmSync(workDir, { recursive: true, force: true }); } catch {}
}
process.exit(failed ? 1 : 0);
