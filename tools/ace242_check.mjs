/* Целевая приёмка ACE 2.4.2 — восстановление Isolated MP4 после buffering, seek, Range 206 и starvation
 * (Firefox 149+, mock-cubeb, media.autoplay.block_webaudio=true, БЕЗ ЗВУКА НА АКУСТИКУ).
 *
 * Целевые проверки восстановления после buffering/seek (ACE 2.4.2):
 *   0. Доказательство изоляции mock-cubeb ДО первого play().
 *   1. Forced buffering (ограниченная подача + пауза передачи 2.2 с) -> автоматическое восстановление + чистый PCM.
 *   2. Seek вперёд ЗА пределы уже полученных данных (0:04 -> 0:30, реальный Range 206) -> восстановление + чистый PCM, без полной перезагрузки.
 *   3. Seek назад в уже полученный диапазон (0:32 -> 0:04) -> быстрое восстановление + чистый PCM.
 *   4. Серия из 4 быстрых seek подряд (0:06 -> 0:18 -> 0:28 -> 0:10) -> без зависаний/двойного звука/щелчков.
 *   5. Starvation > 1.5 с (fail-open в waiting_data с сохранением userMuted=true) + приход новых данных Range 206 -> АВТОМАТИЧЕСКОЕ восстановление!
 *   6. Пауза 4.5 с + возобновление + проверка новых обезличенных метрик восстановления в Copy diagnostics (0 утечек).
 *   7. Короткая регрессия Auto-CORS (приоритет captureStream).
 *
 * Запуск: node tools/ace242_check.mjs
 */
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { launch, proveIsolation, extensionUuid, trustedClick, flushLog as log, killOwnFirefox } from './ace2_lib.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VER = JSON.parse(fs.readFileSync(path.join(ROOT, 'src', 'version.json'), 'utf8')).version;
const OUT = path.join(ROOT, 'reports', 'ace242-check.json');
const PORT = 9502;
const TMP_MEDIA = fs.mkdtempSync(path.join(os.tmpdir(), 'ace242-media-'));

const out = { date: new Date().toISOString(), version: VER, checks: [], metrics: {} };
let failed = 0;
function check(name, ok, detail) {
  out.checks.push({ name, ok: !!ok, detail });
  log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail !== undefined ? ' — ' + JSON.stringify(detail).slice(0, 320) : ''}`);
  if (!ok) failed++;
}

// Генерируем 45-секундный progressive MP4 (~2.5 МБ: лёгкий видеопоток + чистый синус 440 Гц AAC 44.1 kHz стерео)
// Видеодорожка (~400 kbps) нужна, чтобы файл был крупнее начального буфера браузера и seek на 0:30 реально вызывал Range 206!
function genLongAvMp4() {
  const dst = path.join(TMP_MEDIA, 'long45_sine440.mp4');
  execFileSync('ffmpeg', [
    '-y',
    '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=15:duration=45',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100:duration=45',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-b:v', '420k', '-maxrate', '420k', '-bufsize', '420k', '-g', '30', '-pix_fmt', 'yuv420p',
    '-af', 'aformat=channel_layouts=stereo',
    '-c:a', 'aac', '-b:a', '128k', '-ar', '44100',
    '-movflags', '+faststart',
    dst,
  ], { stdio: 'ignore' });
  return fs.readFileSync(dst);
}

function analyzeSinePcm(samples, sr, nominalFreq = 440) {
  const skip = Math.min(Math.floor(sr * 0.35), Math.floor(samples.length / 4));
  const seg = samples.slice(skip);
  const N = seg.length;
  if (N < 3000) return { err: 'too_short', N };
  let peak = 0, maxDelta = 0, clipped = 0, zeroRun = 0, zeroGaps = 0;
  for (let i = 0; i < N; i++) {
    const v = seg[i], av = Math.abs(v);
    if (av > peak) peak = av;
    if (av >= 0.995) clipped++;
    if (i > 0) { const d = Math.abs(v - seg[i - 1]); if (d > maxDelta) maxDelta = d; }
    if (av < 1e-5) zeroRun++;
    else { if (zeroRun >= 16) zeroGaps++; zeroRun = 0; }
  }
  const expectedDelta = (2 * Math.PI * nominalFreq / sr) * peak;
  const glitchThresh = Math.max(0.015, expectedDelta * 2.2);
  let glitches = 0;
  for (let i = 1; i < N; i++) if (Math.abs(seg[i] - seg[i - 1]) > glitchThresh) glitches++;

  const M = Math.min(N, Math.floor(sr * 0.06));
  const off = Math.floor((N - M) / 2);
  const win = seg.slice(off, off + M);
  let totE = 0;
  for (let n = 0; n < M; n++) totE += win[n] * win[n];
  const evalFreq = f => {
    let sC = 0, sS = 0;
    const w = (2 * Math.PI * f) / sr;
    for (let n = 0; n < M; n++) { sC += win[n] * Math.cos(w * n); sS += win[n] * Math.sin(w * n); }
    const aC = (2 * sC) / M, aS = (2 * sS) / M;
    let errE = 0;
    for (let n = 0; n < M; n++) { const d = win[n] - (aC * Math.cos(w * n) + aS * Math.sin(w * n)); errE += d * d; }
    return { f, errE };
  };
  let best = evalFreq(nominalFreq);
  for (let df = -6; df <= 6; df += 0.5) { const r = evalFreq(nominalFreq + df); if (r.errE < best.errE) best = r; }
  for (let df = -0.5; df <= 0.5; df += 0.05) { const r = evalFreq(best.f + df); if (r.errE < best.errE) best = r; }
  const thdPlusNPct = totE > 1e-10 ? Math.sqrt(best.errE / totE) * 100 : 100;
  return {
    samples: N,
    peak: +peak.toFixed(4),
    deltaRatio: expectedDelta > 1e-6 ? +(maxDelta / expectedDelta).toFixed(2) : 0,
    glitches,
    zeroGaps,
    clipped,
    thdPlusNPct: +thdPlusNPct.toFixed(2),
  };
}

async function waitFor(label, fn, timeout = 12000, every = 120) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    try { last = await fn(); if (last) return last; } catch (e) { last = { __error: e.message }; }
    await sleep(every);
  }
  throw new Error(`TIMEOUT ${label}: last=${JSON.stringify(last).slice(0, 320)}`);
}

async function captureBgPcm(run, optCtx, durationMs = 1500) {
  return run.evaluate(optCtx, `(async () => {
    const bg = await browser.runtime.getBackgroundPage();
    const sess = [...bg.__aceIsoMgr.sessions.values()].find(s => s.activeAudio && s.ac && s.outGain);
    if (!sess) return { err: 'no active sess' };
    const ac = sess.ac;
    const postL = [];
    const sp = ac.createScriptProcessor(2048, 2, 2);
    const z = ac.createGain(); z.gain.value = 0;
    sp.onaudioprocess = e => { postL.push(...e.inputBuffer.getChannelData(0)); };
    sess.outGain.connect(sp); sp.connect(z); z.connect(ac.destination);
    await new Promise(r => setTimeout(r, ${durationMs}));
    try { sess.outGain.disconnect(sp); sp.disconnect(); z.disconnect(); } catch {}
    return { sr: ac.sampleRate, postL, diag: sess.getDiagSnapshot() };
  })()`, durationMs + 10000);
}

let run = null, srvA = null, srvB = null;
const hardTimer = setTimeout(() => {
  log('HARD TIMEOUT');
  if (srvA) try { srvA.close(); } catch {}
  if (srvB) try { srvB.close(); } catch {}
  if (run) { killOwnFirefox(run.profile); try { run.proc.kill(); } catch {} }
  process.exit(2);
}, 240000);

try {
  log('Generating 45s progressive MP4 (video + 440Hz stereo AAC)...');
  const longMp4 = genLongAvMp4();
  const toneDyn = fs.readFileSync(path.join(ROOT, 'test', 'ace2', 'media', 'tone.mp4'));
  const hexSeg = '0123456789abcdef0123456789abcdef';
  log(`Generated long45_sine440.mp4: ${longMp4.length} bytes`);

  // Контролируемый Range-сервер с троттлингом и паузой передачи (forced buffering)
  const net = {
    paused: false,
    throttleBps: 110000, // ~110 КБ/с (~880 кбит/с — чуть быстрее 550 кбит/с битрейта, чтобы не скачивал весь файл сразу!)
    requests: [],
    totalBytesSent: 0,
    resumeWaiters: [],
  };
  const setNetPaused = v => {
    net.paused = v;
    if (!v) {
      const ws = net.resumeWaiters.splice(0);
      for (const fn of ws) fn();
    }
  };

  srvB = http.createServer((req, res) => {
    const u = (req.url || '/').split('?')[0];
    if (u.startsWith('/autocors/')) {
      if (req.method === 'HEAD') { res.writeHead(405, { Allow: 'GET' }); res.end(); return; }
      const total = toneDyn.length;
      let start = 0, end = total - 1, status = 200;
      const rng = req.headers.range;
      if (rng && rng.startsWith('bytes=')) {
        const [a, b] = rng.slice(6).split(',')[0].split('-');
        start = a ? parseInt(a, 10) : 0;
        end = b ? Math.min(parseInt(b, 10), total - 1) : total - 1;
        status = 206;
      }
      const chunk = toneDyn.subarray(start, end + 1);
      const hdrs = { 'Accept-Ranges': 'bytes', 'Content-Type': 'video/mp4', 'Content-Length': String(chunk.length), 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' };
      if (status === 206) hdrs['Content-Range'] = `bytes ${start}-${end}/${total}`;
      res.writeHead(status, hdrs);
      res.end(chunk);
      return;
    }

    if (u.startsWith('/long/')) {
      const total = longMp4.length;
      let start = 0, end = total - 1, status = 200;
      const rng = req.headers.range;
      if (rng && rng.startsWith('bytes=')) {
        const [a, b] = rng.slice(6).split(',')[0].split('-');
        start = a ? parseInt(a, 10) : Math.max(0, total - parseInt(b, 10));
        end = a && b ? Math.min(parseInt(b, 10), total - 1) : total - 1;
        status = 206;
      }
      const isProbe = req.method === 'HEAD' || rng === 'bytes=0-0';
      if (!isProbe) net.requests.push({ status, start, end, len: end - start + 1, at: Date.now() });
      const hdrs = {
        'Accept-Ranges': 'bytes',
        'Content-Type': 'video/mp4',
        'Content-Length': String(end - start + 1),
        'Cache-Control': 'no-store',
      };
      if (status === 206) hdrs['Content-Range'] = `bytes ${start}-${end}/${total}`;
      res.writeHead(status, hdrs);
      if (req.method === 'HEAD') { res.end(); return; }
      if (isProbe) { res.end(longMp4.subarray(start, end + 1)); return; }

      let cur = start;
      let closed = false;
      req.on('close', () => { closed = true; });
      res.on('close', () => { closed = true; });

      // Первый кусок (moov + ~2с) отдаём быстро, далее с троттлингом и учётом net.paused
      const chunkSz = 16384;
      const burstBytes = start === 0 ? 180000 : 120000;
      const burstEnd = Math.min(end + 1, start + burstBytes);

      const pump = () => {
        if (closed || res.writableEnded || res.destroyed) return;
        if (net.paused) {
          net.resumeWaiters.push(pump);
          return;
        }
        const sz = cur < burstEnd ? Math.min(32768, burstEnd - cur) : Math.min(chunkSz, end + 1 - cur);
        if (sz <= 0) { res.end(); return; }
        const slice = longMp4.subarray(cur, cur + sz);
        cur += sz;
        net.totalBytesSent += sz;
        res.write(slice);
        if (cur > end) { res.end(); return; }
        const delayMs = cur <= burstEnd ? 5 : Math.max(25, Math.round((sz / net.throttleBps) * 1000));
        setTimeout(pump, delayMs);
      };
      pump();
      return;
    }
    res.writeHead(404); res.end();
  });
  await new Promise(r => srvB.listen(0, '127.0.0.2', r));
  const B_URL = `http://127.0.0.2:${srvB.address().port}`;

  srvA = http.createServer((req, res) => {
    const [u, qs] = (req.url || '/').split('?');
    const q = qs ? '?' + qs : '';
    if (u === '/silent.html') { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end('ok'); return; }
    if (u === '/player.html') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`<!doctype html><meta charset="utf-8"><title>ACE 2.4.2 Range/Seek</title>
        <video id="v" controls playsinline></video>
        <script>
          window.__st = null;
          window.__ev = [];
          const v = document.getElementById('v');
          for (const t of ['waiting','stalled','playing','canplay','seeking','seeked']) {
            v.addEventListener(t, () => window.__ev.push({ t, at: Date.now(), ct: +v.currentTime.toFixed(2), rs: v.readyState }));
          }
          window.addEventListener('message', e => { if (e.data && e.data.__aceOut && e.data.type === 'status') window.__st = e.data; });
          window.__snap = () => {
            const md = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'muted');
            return {
              status: window.__st ? window.__st.reason : null,
              detailReason: window.__st ? window.__st.detailReason : null,
              diag: window.__st ? window.__st.diag : null,
              nativeMuted: md.get.call(v),
              virtualMuted: v.muted,
              paused: v.paused,
              seeking: v.seeking,
              readyState: v.readyState,
              t: +v.currentTime.toFixed(2),
              crossOrigin: v.getAttribute('crossorigin'),
            };
          };
        </script>`);
      return;
    }
    if (u.startsWith('/redir-long/')) {
      // Кэшируемый 302 (моделируем случай, когда браузер на Range 206 может пойти напрямую на конечный CDN!)
      res.writeHead(302, {
        Location: `${B_URL}/long/${hexSeg}/clip.mp4${q}`,
        'Set-Cookie': 'edge_sess=s242; Path=/; HttpOnly',
        'Cache-Control': 'no-store',
        'Content-Length': '0',
      });
      res.end();
      return;
    }
    if (u.startsWith('/redir-autocors/')) {
      if (req.method === 'HEAD') { res.writeHead(405, { Allow: 'GET' }); res.end(); return; }
      res.writeHead(302, { Location: `${B_URL}/autocors/tone.mp4`, 'Access-Control-Allow-Origin': '*', 'Content-Length': '0' });
      res.end();
      return;
    }
    res.writeHead(404); res.end();
  });
  await new Promise(r => srvA.listen(0, '127.0.0.1', r));
  const A_URL = `http://127.0.0.1:${srvA.address().port}`;

  run = await launch({ port: PORT, extraPrefs: [['media.autoplay.block_webaudio', true]] });
  const iso = await proveIsolation(run, `${A_URL}/silent.html`);
  out.isolation = iso.proof;
  check('0. mock-cubeb audio isolation proven before any play()', iso.ok, { version: iso.proof.prefs?.version, mock: iso.proof.prefs?.mock, volumeScale: iso.proof.prefs?.volumeScale });
  if (!iso.ok) throw new Error('Audio isolation NOT proven');

  await run.conn.cmd('webExtension.install', { extensionData: { type: 'path', path: path.join(ROOT, 'dist', 'firefox') } });
  const extInfo = await extensionUuid(run, iso.ctx, 'audio-compressor-everywhere@taminum.addons');
  const EXT = `moz-extension://${extInfo.uuid}`;
  const optCtx = await run.open(`${EXT}/options/options.html`);
  await sleep(500);

  await trustedClick(run, optCtx, '#modeGroup .mode-btn[data-mode="global"]');
  await sleep(400);
  await trustedClick(run, optCtx, '#isoAudioSw');
  await sleep(400);
  await run.evaluate(optCtx, `browser.storage.sync.set({ preset: 'soft', threshold: -35, knee: 30, ratio: 4, attack: 0.005, release: 0.3, makeupGain: 0 })`);
  await sleep(300);

  const tab = await run.open(`${A_URL}/player.html`);
  const tabId = await run.evaluate(optCtx, `(async () => {
    for (const t of await browser.tabs.query({})) {
      try { const f = await browser.webNavigation.getFrame({ tabId: t.id, frameId: 0 }); if (f && f.url === ${JSON.stringify(A_URL + '/player.html')}) return t.id; } catch {}
    }
    return -1;
  })()`);
  const getDiag = () => run.evaluate(optCtx, `(async () => { const r = await browser.runtime.sendMessage({ type: 'ac-iso-diag', tabId: ${tabId} }); return r.diag.sessions[0] || null; })()`);

  // Запускаем 45-с ролик
  await run.evaluate(tab, `(async () => { const v = document.getElementById('v'); v.src = ${JSON.stringify(`${A_URL}/redir-long/${hexSeg}/clip.mp4?r=1`)}; await v.play(); })()`);
  await waitFor('initial active', async () => (await run.evaluate(tab, 'window.__snap()'))?.detailReason === 'isolated_mp4_active', 10000);
  await sleep(500);

  // ==================== 1. FORCED BUFFERING + АВТОВОССТАНОВЛЕНИЕ ====================
  log('--- 1. Forced buffering (pause server stream -> waiting -> resume stream) ---');
  setNetPaused(true);
  // Прыгаем чуть вперёд на край буфера (на 0:12), чтобы гарантированно попасть в настоящее waiting на паузе сети!
  await run.evaluate(tab, `document.getElementById('v').currentTime = 12.0`);
  await sleep(1400);
  const midBufPage = await run.evaluate(tab, 'window.__snap()');
  const midBufDiag = await getDiag();
  // Возобновляем подачу сервера и замеряем время автоматического восстановления!
  const tBufResume = Date.now();
  setNetPaused(false);
  await waitFor('recovered after forced buffering', async () => {
    const s = await run.evaluate(tab, 'window.__snap()');
    const d = await getDiag();
    return s && s.detailReason === 'isolated_mp4_active' && s.nativeMuted === true && s.readyState >= 3 && !s.seeking && d && d.recoveryState === 'active' && d.bufferedMs >= 80 ? s : null;
  }, 14000);
  const bufRecoveryMs = Date.now() - tBufResume;
  const pcm1 = await captureBgPcm(run, optCtx, 1500);
  const st1 = analyzeSinePcm(pcm1.postL, pcm1.sr, 440);
  out.metrics.buffering = { midBufState: midBufDiag?.recoveryState, bufRecoveryMs, pcm: st1, diag: pcm1.diag };
  check('1. Forced buffering recovers automatically without reload + clean PCM',
    st1.thdPlusNPct < 3.5 && st1.deltaRatio <= 1.35 && st1.glitches === 0 && pcm1.diag.activeAudio === true && pcm1.diag.recoveryState === 'active',
    { midState: midBufDiag?.recoveryState, midRs: midBufPage.readyState, bufRecoveryMs, thd: st1.thdPlusNPct, deltaR: st1.deltaRatio, glitches: st1.glitches, recoveries: pcm1.diag.recoveriesCount });

  // ==================== 2. SEEK ВПЕРЁД ЗА ПРЕДЕЛЫ ПОЛУЧЕННЫХ ДАННЫХ (0:32, Range 206!) ====================
  log('--- 2. Seek forward beyond buffered data (0:32, real Range 206) ---');
  const reqsBeforeSeekFwd = net.requests.length;
  const tSeekFwd = Date.now();
  await run.evaluate(tab, `document.getElementById('v').currentTime = 32.0`);
  await waitFor('seek forward recovered at >=31.5s', async () => {
    const s = await run.evaluate(tab, 'window.__snap()');
    const d = await getDiag();
    return s && s.t >= 31.5 && s.readyState >= 3 && !s.seeking && s.detailReason === 'isolated_mp4_active' && s.nativeMuted === true && d && d.activeAudio && d.recoveryState === 'active' && d.bufferedMs >= 80 ? { s, d } : null;
  }, 12000);
  const seekFwdMs = Date.now() - tSeekFwd;
  const pcm2 = await captureBgPcm(run, optCtx, 1500);
  const st2 = analyzeSinePcm(pcm2.postL, pcm2.sr, 440);
  const newRangeReqs = net.requests.slice(reqsBeforeSeekFwd).filter(r => r.status === 206 && r.start > 300000);
  out.metrics.seekForward = { seekFwdMs, newRangeReqs, pcm: st2, diag: pcm2.diag };
  check('2. Seek forward beyond buffered bytes (Range 206) recovers automatically + clean PCM',
    newRangeReqs.length >= 1 && pcm2.diag.rangeRequestsFiltered >= 1 && st2.thdPlusNPct < 3.5 && st2.glitches === 0 && pcm2.diag.activeAudio === true,
    { seekFwdMs, rangeReqs: newRangeReqs.length, bgRangeReqs: pcm2.diag.rangeRequestsFiltered, thd: st2.thdPlusNPct, glitches: st2.glitches, driftMax: pcm2.diag.maxDriftMs });

  // ==================== 3. SEEK НАЗАД В УЖЕ ПОЛУЧЕННЫЙ ДИАПАЗОН (0:03) ====================
  log('--- 3. Seek backward into cached/received range (0:03) ---');
  const tSeekBack = Date.now();
  await run.evaluate(tab, `document.getElementById('v').currentTime = 3.0`);
  await waitFor('seek backward recovered at ~3s', async () => {
    const s = await run.evaluate(tab, 'window.__snap()');
    const d = await getDiag();
    return s && s.t >= 2.8 && s.t < 8 && s.readyState >= 3 && !s.seeking && s.detailReason === 'isolated_mp4_active' && s.nativeMuted === true && d && d.activeAudio && d.recoveryState === 'active' && d.bufferedMs >= 80 ? { s, d } : null;
  }, 10000);
  const seekBackMs = Date.now() - tSeekBack;
  const pcm3 = await captureBgPcm(run, optCtx, 1400);
  const st3 = analyzeSinePcm(pcm3.postL, pcm3.sr, 440);
  out.metrics.seekBackward = { seekBackMs, pcm: st3, diag: pcm3.diag };
  check('3. Seek backward recovers cleanly without full redownload + clean PCM',
    st3.thdPlusNPct < 3.5 && st3.glitches === 0 && pcm3.diag.activeAudio === true,
    { seekBackMs, thd: st3.thdPlusNPct, deltaR: st3.deltaRatio, glitches: st3.glitches });

  // ==================== 4. НЕСКОЛЬКО БЫСТРЫХ SEEK ПОДРЯД ====================
  log('--- 4. Rapid consecutive seeks (6 -> 18 -> 28 -> 14) ---');
  for (const targetSec of [6.0, 18.0, 28.0, 14.0]) {
    await run.evaluate(tab, `document.getElementById('v').currentTime = ${targetSec}`);
    await sleep(180);
  }
  const tRapidEnd = Date.now();
  await waitFor('rapid seeks settled & active at ~14s', async () => {
    const s = await run.evaluate(tab, 'window.__snap()');
    const d = await getDiag();
    return s && s.t >= 13.8 && s.t < 20 && s.readyState >= 3 && !s.seeking && s.detailReason === 'isolated_mp4_active' && s.nativeMuted === true && d && d.activeAudio && d.recoveryState === 'active' && d.bufferedMs >= 80 ? { s, d } : null;
  }, 14000);
  const rapidMs = Date.now() - tRapidEnd;
  const pcm4 = await captureBgPcm(run, optCtx, 1400);
  const st4 = analyzeSinePcm(pcm4.postL, pcm4.sr, 440);
  out.metrics.rapidSeeks = { rapidMs, pcm: st4, diag: pcm4.diag };
  check('4. Rapid consecutive seeks settle cleanly without stale PCM, loops or double output',
    st4.thdPlusNPct < 3.5 && st4.glitches === 0 && pcm4.diag.activeAudio === true && pcm4.diag.seekCount >= 5,
    { rapidMs, thd: st4.thdPlusNPct, glitches: st4.glitches, seekCount: pcm4.diag.seekCount, resyncCount: pcm4.diag.resyncCount });

  // ==================== 5. STARVATION > 1.5s + USER MUTE + АВТОВОССТАНОВЛЕНИЕ ПРИ ПРИХОДЕ ДАННЫХ ====================
  log('--- 5. Starvation > 1.5s (fail-open preserving user mute) -> new Range 206 -> auto-recovery ---');
  await run.evaluate(tab, 'document.getElementById("v").muted = true');
  await sleep(200);
  // Имитируем потерю будущих сэмплов в demux -> ждём честного buffer_starvation > 1.5 с
  await run.evaluate(optCtx, `(async () => {
    const bg = await browser.runtime.getBackgroundPage();
    const s = [...bg.__aceIsoMgr.sessions.values()].find(x => x.tabId === ${tabId} && x.activeAudio);
    if (s && s.demux && s.demux.track) {
      s.demux.samplePayloads.clear();
      s.nextDecodeIdx = s.demux.track.count;
    }
  })()`);
  const starvedDiag = await waitFor('starvation waiting_data', async () => {
    const d = await getDiag();
    return d && d.failReason === 'buffer_starvation' && d.recoveryState === 'waiting_data' && d.activeAudio === false ? d : null;
  }, 8000, 150);
  const starvedPage = await run.evaluate(tab, 'window.__snap()');

  // Теперь снимаем user mute и делаем seek на новую область (0:38) -> приходят новые байты Range 206 -> АВТОВОССТАНОВЛЕНИЕ!
  await run.evaluate(tab, `(() => { const v = document.getElementById('v'); v.muted = false; v.currentTime = 38.0; })()`);
  const tStarveRec = Date.now();
  await waitFor('auto-recovered after starvation on new Range data', async () => {
    const s = await run.evaluate(tab, 'window.__snap()');
    const d = await getDiag();
    return s && s.t >= 37.5 && s.detailReason === 'isolated_mp4_active' && s.nativeMuted === true && s.virtualMuted === false && d && d.activeAudio && d.recoveryState === 'active' ? { s, d } : null;
  }, 10000);
  const starveRecMs = Date.now() - tStarveRec;
  const pcm5 = await captureBgPcm(run, optCtx, 1400);
  const st5 = analyzeSinePcm(pcm5.postL, pcm5.sr, 440);
  out.metrics.starvationRecovery = { starvedDiag, starvedPage, starveRecMs, pcm: st5, diag: pcm5.diag };
  check('5a. Starvation (>1.5s) transitions to waiting_data fail-open & preserves user muted=true',
    starvedDiag.failReason === 'buffer_starvation' && starvedDiag.recoveryState === 'waiting_data' && starvedPage.nativeMuted === true && starvedPage.virtualMuted === true,
    { state: starvedDiag.recoveryState, starvationCount: starvedDiag.starvationCount, nativeMuted: starvedPage.nativeMuted, virtualMuted: starvedPage.virtualMuted });
  check('5b. Automatic recovery from starvation when new Range 206 bytes arrive + clean PCM',
    pcm5.diag.activeAudio === true && pcm5.diag.recoveryState === 'active' && pcm5.diag.recoveriesCount >= 1 && st5.thdPlusNPct < 3.5 && st5.glitches === 0,
    { starveRecMs, recoveriesCount: pcm5.diag.recoveriesCount, lastRecoveryMs: pcm5.diag.lastRecoveryMs, thd: st5.thdPlusNPct, glitches: st5.glitches });

  // ==================== 6. PAUSE 4.5s + RESUME + COPY DIAGNOSTICS ====================
  log('--- 6. Pause 4.5s -> resume + Copy diagnostics recovery metrics ---');
  await run.evaluate(tab, 'document.getElementById("v").pause()');
  await sleep(4500);
  const pausedD = await getDiag();
  await run.evaluate(tab, 'document.getElementById("v").play()');
  await waitFor('resumed after long pause', async () => {
    const d = await getDiag();
    return d && d.activeAudio === true && d.acState === 'running' && d.recoveryState === 'active' ? d : null;
  }, 8000);
  const popCtx = await run.open(`${EXT}/popup/popup.html?tabId=${tabId}`);
  await sleep(600);
  await run.evaluate(popCtx, `(() => {
    window.__copiedDiag = null;
    navigator.clipboard.writeText = async txt => { window.__copiedDiag = txt; };
    document.getElementById('copyDiagBtn')?.click();
  })()`);
  const copiedRaw = await waitFor('copied diag payload', () => run.evaluate(popCtx, 'window.__copiedDiag'), 5000, 100);
  const copied = typeof copiedRaw === 'string' ? JSON.parse(copiedRaw || '{}') : {};
  const noLeaks = !copiedRaw.includes(hexSeg) && !copiedRaw.includes('127.0.0.2') && !copiedRaw.includes('edge_sess') && !copiedRaw.includes('clip.mp4');
  out.metrics.copyDiag = copied;
  out.metrics.networkSummary = { fileBytes: longMp4.length, totalBytesSent: net.totalBytesSent, requestsCount: net.requests.length };
  check('6. Pause suspend/resume works + Copy diagnostics exports anonymized recovery metrics (0 leaks)',
    pausedD.acState === 'suspended' && pausedD.decodedPcmBytes === 0 &&
      noLeaks &&
      copied.activeBackend === 'isolated_mp4' &&
      copied.isolatedAudio &&
      copied.isolatedAudio.recoveryState === 'active' &&
      copied.isolatedAudio.recoveriesCount >= 1 &&
      copied.isolatedAudio.seekCount >= 5 &&
      copied.isolatedAudio.starvationCount >= 1 &&
      copied.isolatedAudio.rangeRequestsFiltered >= 1,
    { paused: { acState: pausedD.acState, pcm: pausedD.decodedPcmBytes }, iso: copied.isolatedAudio, noLeaks, totalBytesSent: net.totalBytesSent, fileBytes: longMp4.length });

  // ==================== 7. КОРОТКАЯ РЕГРЕССИЯ AUTO-CORS ====================
  log('--- 7. Auto-CORS priority regression ---');
  await run.evaluate(optCtx, `browser.runtime.sendMessage({ type: 'ac-consent', op: 'autoCorsGlobal', payload: { enabled: true } })`);
  await sleep(300);
  const tabAuto = await run.open(`${A_URL}/player.html`);
  await run.evaluate(tabAuto, `document.getElementById('v').src = ${JSON.stringify(`${A_URL}/redir-autocors/tone.mp4`)}`);
  await trustedClick(run, tabAuto, '#v');
  await run.evaluate(tabAuto, 'document.getElementById("v").play().catch(() => {})');
  const autoSnap = await waitFor('Auto-CORS active', async () => {
    const s = await run.evaluate(tabAuto, 'window.__snap()');
    return s && s.status === 'active' ? s : null;
  }, 10000);
  await run.conn.cmd('browsingContext.close', { context: tabAuto });
  check('7. Auto-CORS regression: native captureStream keeps priority over isolated MP4',
    autoSnap.status === 'active' && autoSnap.detailReason !== 'isolated_mp4_active' && autoSnap.diag?.isoActive === 0 && autoSnap.crossOrigin === 'anonymous',
    { status: autoSnap.status, detailReason: autoSnap.detailReason, isoActive: autoSnap.diag?.isoActive, crossOrigin: autoSnap.crossOrigin });
} finally {
  clearTimeout(hardTimer);
  if (srvA) try { srvA.close(); } catch {}
  if (srvB) try { srvB.close(); } catch {}
  if (run) await run.close();
  try { fs.rmSync(TMP_MEDIA, { recursive: true, force: true }); } catch {}
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2));
  log(`Saved report: ${OUT} (failed=${failed})`);
}

process.exit(failed ? 1 : 0);
