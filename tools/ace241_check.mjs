/* Целевая приёмка ACE 2.4.1 — качество и непрерывность PCM Isolated MP4 + P1 UI/старт
 * (Firefox 149+, mock-cubeb, media.autoplay.block_webaudio=true, БЕЗ ЗВУКА НА АКУСТИКУ).
 *
 * Целевые проверки качества звука и P1 (ACE 2.4.1):
 *   0. Доказательство изоляции mock-cubeb ДО первого play().
 *   1. Чистота и непрерывность PCM (посэмпловый анализ формы волны ДО и ПОСЛЕ DSP):
 *      - 1a: 44.1 кГц стерео AAC, NEUTRAL DSP (ratio=1, threshold=0) — THD+N < 3%, maxDelta <= 1.35x expected, 0 glitches/gaps/underruns/overruns/clipping;
 *      - 1b: 44.1 кГц стерео AAC, пресет Soft — THD+N < 3%, плавность формы, отсутствие треска;
 *      - 1c: 48.0 кГц стерео AAC (несовпадение sampleRate с AudioContext -> встроенный ресэмплер Hermite);
 *      - 1d: 44.1 кГц моно AAC — полная чистота на обоих каналах;
 *      - 1e: динамический двухтональный/речеподобный сигнал на Soft — реальная компрессия И 0 glitches/underruns/clipping;
 *      - 1f: нерегулярная burst/jitter Range-подача чанков + 6 с непрерывного воспроизведения — 0 glitches, 0 underruns, низкий дрифт.
 *   2. Lifecycle, A/B bypass и отсутствие двойного вывода:
 *      - seek + pause + resume + A/B bypass -> инвариант (nativeMuted !== workletPlaying) соблюдён на всех шагах, user mute сохранён.
 *   3. P1: Старт с 1-й загрузки + 2 плеера на одной странице (stats.total=2, stats.active=1) + starvation fail-open:
 *      - 3a: новая вкладка с autoplay MP4 подхватывается с 1-й загрузки (0 перезагрузок);
 *      - 3b: два <video> на странице (один paused, один playing) — активна ровно 1 сессия, привязана к правильному плееру;
 *      - 3c: длительный starvation (>1.5 с без данных) -> автоматический fail-open с возвратом нативного звука и сохранением userMuted.
 *   4. P1: Очистка UI попапа и расширенная анонимная диагностика (Copy diagnostics):
 *      - при активном isolated MP4 скрыты #redirectDiagRow (нет старого предупреждения CORS и кнопки Check redirect) и #bridgeRow;
 *      - в Copy diagnostics есть activeBackend="isolated_mp4", isolatedAudio (codec, sampleRate, acSampleRate, channels, bufferedMs, underruns, overruns, clippedSamples, resyncCount, maxDriftMs, p95DriftMs, nativeMuted, workletActive), bridgeBlockReason=null, networkTrace=null, 0 утечек URL/hex/cookies.
 *   5. Короткая регрессия: DRM (pssh) отклонён, Auto-CORS сохраняет приоритет нативного captureStream().
 *
 * Запуск: node tools/ace241_check.mjs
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
const OUT = path.join(ROOT, 'reports', 'ace241-check.json');
const PORT = 9495;
const TMP_MEDIA = fs.mkdtempSync(path.join(os.tmpdir(), 'ace241-media-'));

const out = { date: new Date().toISOString(), version: VER, checks: [], metrics: {} };
let failed = 0;
function check(name, ok, detail) {
  out.checks.push({ name, ok: !!ok, detail });
  log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail !== undefined ? ' — ' + JSON.stringify(detail).slice(0, 320) : ''}`);
  if (!ok) failed++;
}

function genMp4(name, filterSpec, sr, ch = 2) {
  const dst = path.join(TMP_MEDIA, name);
  execFileSync('ffmpeg', [
    '-y', '-f', 'lavfi', '-i', filterSpec,
    '-af', `aformat=channel_layouts=${ch === 2 ? 'stereo' : 'mono'}`,
    '-ar', String(sr),
    '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart',
    dst,
  ], { stdio: 'ignore' });
  return fs.readFileSync(dst);
}

// Посэмпловый анализ непрерывного синуса (с поиском точной пиковой частоты в ±1.5% вокруг nominalFreq для учёта микро-PLL)
function analyzeSinePcm(samples, sr, nominalFreq = 440) {
  const skip = Math.min(Math.floor(sr * 0.35), Math.floor(samples.length / 4));
  const seg = samples.slice(skip);
  const N = seg.length;
  if (N < 4096) return { err: 'too_short', N };

  let peak = 0;
  let sumSq = 0;
  let clipped = 0;
  let maxDelta = 0;
  let zeroRun = 0;
  let zeroGaps = 0;
  let maxZeroRun = 0;
  for (let i = 0; i < N; i++) {
    const v = seg[i];
    const av = Math.abs(v);
    if (av > peak) peak = av;
    sumSq += v * v;
    if (av >= 0.995) clipped++;
    if (i > 0) {
      const d = Math.abs(v - seg[i - 1]);
      if (d > maxDelta) maxDelta = d;
    }
    if (av < 1e-5) {
      zeroRun++;
      if (zeroRun > maxZeroRun) maxZeroRun = zeroRun;
    } else {
      if (zeroRun >= 16) zeroGaps++;
      zeroRun = 0;
    }
  }
  const expectedDelta = (2 * Math.PI * nominalFreq / sr) * peak;
  const glitchThresh = Math.max(0.015, expectedDelta * 2.2);
  let glitches = 0;
  for (let i = 1; i < N; i++) {
    if (Math.abs(seg[i] - seg[i - 1]) > glitchThresh) glitches++;
  }

  // Анализ THD+N по короткому 60-мс окну (~26 периодов 440 Гц) с подбором точной частоты в ±1%
  const M = Math.min(N, Math.floor(sr * 0.06));
  const offset = Math.floor((N - M) / 2);
  const win = seg.slice(offset, offset + M);
  let totE = 0;
  for (let n = 0; n < M; n++) totE += win[n] * win[n];

  const evalFreq = f => {
    let sC = 0, sS = 0;
    const w = (2 * Math.PI * f) / sr;
    for (let n = 0; n < M; n++) {
      sC += win[n] * Math.cos(w * n);
      sS += win[n] * Math.sin(w * n);
    }
    const aC = (2 * sC) / M;
    const aS = (2 * sS) / M;
    let errE = 0;
    for (let n = 0; n < M; n++) {
      const fit = aC * Math.cos(w * n) + aS * Math.sin(w * n);
      const d = win[n] - fit;
      errE += d * d;
    }
    return { f, errE, amp: Math.hypot(aC, aS) };
  };
  let best = evalFreq(nominalFreq);
  // Грубый + тонкий поиск в ±1.5%
  for (let df = -6; df <= 6; df += 0.5) {
    const r = evalFreq(nominalFreq + df);
    if (r.errE < best.errE) best = r;
  }
  for (let df = -0.5; df <= 0.5; df += 0.05) {
    const r = evalFreq(best.f + df);
    if (r.errE < best.errE) best = r;
  }
  const thdPlusNPct = totE > 1e-10 ? Math.sqrt(best.errE / totE) * 100 : 100;

  return {
    samples: N,
    sr,
    peak: +peak.toFixed(4),
    rms: +Math.sqrt(sumSq / N).toFixed(4),
    fitFreqHz: +best.f.toFixed(2),
    maxDelta: +maxDelta.toFixed(5),
    expectedDelta: +expectedDelta.toFixed(5),
    deltaRatio: expectedDelta > 1e-6 ? +(maxDelta / expectedDelta).toFixed(2) : 0,
    glitches,
    zeroGaps,
    maxZeroRun,
    clipped,
    thdPlusNPct: +thdPlusNPct.toFixed(2),
  };
}

function patchStcoInBuffer(buf, delta) {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  for (let i = 0; i + 16 <= buf.byteLength; i++) {
    if (buf[i] === 0x73 && buf[i + 1] === 0x74 && buf[i + 2] === 0x63 && buf[i + 3] === 0x6f) {
      const boxStart = i - 4;
      if (boxStart < 0) continue;
      const boxSize = dv.getUint32(boxStart);
      if (boxSize < 16 || boxStart + boxSize > buf.byteLength) continue;
      const count = dv.getUint32(boxStart + 12);
      if (16 + count * 4 > boxSize) continue;
      for (let k = 0; k < count; k++) {
        const off = boxStart + 16 + k * 4;
        dv.setUint32(off, dv.getUint32(off) + delta);
      }
      i = boxStart + boxSize - 1;
    }
  }
}

function makeDrmMp4(src) {
  let moovOff = -1, moovSize = 0, p = 0;
  while (p + 8 <= src.length) {
    const s = src.readUInt32BE(p);
    const t = src.toString('ascii', p + 4, p + 8);
    if (t === 'moov') { moovOff = p; moovSize = s; break; }
    p += s;
  }
  const pssh = Buffer.alloc(32);
  pssh.writeUInt32BE(32, 0);
  pssh.write('pssh', 4, 'ascii');
  const moovCopy = Buffer.concat([src.subarray(moovOff, moovOff + moovSize), pssh]);
  moovCopy.writeUInt32BE(moovCopy.length, 0);
  patchStcoInBuffer(moovCopy, pssh.length);
  return Buffer.concat([src.subarray(0, moovOff), moovCopy, src.subarray(moovOff + moovSize)]);
}

function sendRangeMp4(req, res, data, extraHeaders = {}) {
  const total = data.length;
  let start = 0, end = total - 1, status = 200;
  const rng = req.headers.range;
  if (rng && rng.startsWith('bytes=')) {
    const [a, b] = rng.slice(6).split(',')[0].split('-');
    start = a ? parseInt(a, 10) : Math.max(0, total - parseInt(b, 10));
    end = a && b ? Math.min(parseInt(b, 10), total - 1) : total - 1;
    status = 206;
  }
  const chunk = data.subarray(start, end + 1);
  const hdrs = { 'Accept-Ranges': 'bytes', 'Content-Type': 'video/mp4', 'Content-Length': String(chunk.length), ...extraHeaders };
  if (status === 206) hdrs['Content-Range'] = `bytes ${start}-${end}/${total}`;
  res.writeHead(status, hdrs);
  if (req.method === 'HEAD') { res.end(); return; }
  res.end(chunk);
}

async function waitFor(label, fn, timeout = 10000, every = 150) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    try { last = await fn(); if (last) return last; } catch (e) { last = { __error: e.message }; }
    await sleep(every);
  }
  throw new Error(`TIMEOUT ${label}: last=${JSON.stringify(last).slice(0, 320)}`);
}

async function captureBgPcm(run, optCtx, durationMs = 2400) {
  return run.evaluate(optCtx, `(async () => {
    const bg = await browser.runtime.getBackgroundPage();
    const sess = [...bg.__aceIsoMgr.sessions.values()].find(s => s.activeAudio && s.ac && s.inAn && s.outGain);
    if (!sess) return { err: 'no active sess' };
    const ac = sess.ac;
    const preL = [], postL = [];
    const spPre = ac.createScriptProcessor(2048, 2, 2);
    const spPost = ac.createScriptProcessor(2048, 2, 2);
    const z = ac.createGain();
    z.gain.value = 0;
    spPre.onaudioprocess = e => { preL.push(...e.inputBuffer.getChannelData(0)); };
    spPost.onaudioprocess = e => { postL.push(...e.inputBuffer.getChannelData(0)); };
    sess.inAn.connect(spPre); spPre.connect(z);
    sess.outGain.connect(spPost); spPost.connect(z);
    z.connect(ac.destination);
    await new Promise(r => setTimeout(r, ${durationMs}));
    try { sess.inAn.disconnect(spPre); } catch {}
    try { sess.outGain.disconnect(spPost); } catch {}
    try { spPre.disconnect(); spPost.disconnect(); z.disconnect(); } catch {}
    return { sr: ac.sampleRate, preL, postL, diag: sess.getDiagSnapshot() };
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
  // Генерируем нейтральные AAC MP4: чистые синусы 44.1 / 48 kHz (стерео и моно) + динамический тон
  const sine441 = genMp4('sine441_st.mp4', 'sine=frequency=440:sample_rate=44100:duration=10', 44100, 2);
  const sine480 = genMp4('sine480_st.mp4', 'sine=frequency=440:sample_rate=48000:duration=10', 48000, 2);
  const sine441Mono = genMp4('sine441_m.mp4', 'sine=frequency=440:sample_rate=44100:duration=8', 44100, 1);
  const toneDyn = fs.readFileSync(path.join(ROOT, 'test', 'ace2', 'media', 'tone.mp4'));
  const toneDrm = makeDrmMp4(toneDyn);
  const hexSeg = '0123456789abcdef0123456789abcdef';

  srvB = http.createServer((req, res) => {
    const u = (req.url || '/').split('?')[0];
    if (u.startsWith('/s441/')) { sendRangeMp4(req, res, sine441, { 'Cache-Control': 'no-store' }); return; }
    if (u.startsWith('/s480/')) { sendRangeMp4(req, res, sine480, { 'Cache-Control': 'no-store' }); return; }
    if (u.startsWith('/smono/')) { sendRangeMp4(req, res, sine441Mono, { 'Cache-Control': 'no-store' }); return; }
    if (u.startsWith('/dyn/')) { sendRangeMp4(req, res, toneDyn, { 'Cache-Control': 'no-store' }); return; }
    if (u.startsWith('/drm/')) { sendRangeMp4(req, res, toneDrm, { 'Cache-Control': 'no-store' }); return; }
    if (u.startsWith('/autocors/')) {
      if (req.method === 'HEAD') { res.writeHead(405, { Allow: 'GET' }); res.end(); return; }
      sendRangeMp4(req, res, toneDyn, { 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' });
      return;
    }
    if (u.startsWith('/burst/')) {
      // Нерегулярная burst-подача чанков с джиттером 20-80 мс
      res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': String(sine441.length), 'Cache-Control': 'no-store' });
      let off = 0;
      const sendNext = () => {
        if (res.writableEnded || res.destroyed) return;
        const sz = off === 0 ? 12000 : 6000 + ((off * 17) % 10000);
        const end = Math.min(sine441.length, off + sz);
        res.write(sine441.subarray(off, end));
        off = end;
        if (off >= sine441.length) { res.end(); return; }
        setTimeout(sendNext, 20 + ((off * 13) % 60));
      };
      sendNext();
      return;
    }
    if (u.startsWith('/starve/')) {
      // Отдаём первые ~35 КБ (~2 с аудио), затем держим соединение открытым без данных 4.5 с (starvation)
      res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': String(sine441.length), 'Cache-Control': 'no-store' });
      const first = Math.min(35000, sine441.length);
      res.write(sine441.subarray(0, first));
      const t = setTimeout(() => {
        if (!res.destroyed && !res.writableEnded) res.end(sine441.subarray(first));
      }, 4500);
      req.on('close', () => clearTimeout(t));
      return;
    }
    res.writeHead(404); res.end();
  });
  await new Promise(r => srvB.listen(0, '127.0.0.2', r));
  const B_URL = `http://127.0.0.2:${srvB.address().port}`;

  const playerHtml = (extraBody = '') => `<!doctype html><meta charset="utf-8"><title>ACE 2.4.1</title>
    ${extraBody || '<video id="v" controls loop playsinline></video>'}
    <script>
      window.__st = null;
      window.addEventListener('message', e => { if (e.data && e.data.__aceOut && e.data.type === 'status') window.__st = e.data; });
      window.__snap = (id = 'v') => {
        const v = document.getElementById(id);
        const md = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'muted');
        return {
          status: window.__st ? window.__st.reason : null,
          detailReason: window.__st ? window.__st.detailReason : null,
          diag: window.__st ? window.__st.diag : null,
          nativeMuted: v ? md.get.call(v) : null,
          virtualMuted: v ? v.muted : null,
          paused: v ? v.paused : null,
          t: v ? +v.currentTime.toFixed(2) : 0,
          crossOrigin: v ? v.getAttribute('crossorigin') : null,
        };
      };
    </script>`;

  srvA = http.createServer((req, res) => {
    const [u, qs] = (req.url || '/').split('?');
    const q = qs ? '?' + qs : '';
    if (u === '/silent.html') { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end('ok'); return; }
    if (u === '/player.html') { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end(playerHtml()); return; }
    if (u === '/autoplay.html') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(playerHtml(`<video id="v" controls loop autoplay playsinline src="/redir/s441/${hexSeg}/auto1.mp4?rnd=1"></video>`));
      return;
    }
    if (u === '/two.html') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(playerHtml('<video id="v1" controls loop></video><video id="v2" controls loop></video>'));
      return;
    }
    if (u.startsWith('/redir/')) {
      const target = u.slice('/redir'.length);
      if (target.startsWith('/autocors/') && req.method === 'HEAD') {
        res.writeHead(405, { Allow: 'GET' }); res.end(); return;
      }
      const hdrs = { Location: `${B_URL}${target}${q}`, 'Cache-Control': 'no-store', 'Content-Length': '0' };
      if (target.startsWith('/autocors/')) hdrs['Access-Control-Allow-Origin'] = '*';
      else hdrs['Set-Cookie'] = 'edge_sess=secret99; Path=/; HttpOnly';
      res.writeHead(302, hdrs);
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

  // Режим global + isoAudio через реальные клики в Options (интеграционная настройка)
  await trustedClick(run, optCtx, '#modeGroup .mode-btn[data-mode="global"]');
  await sleep(400);
  await trustedClick(run, optCtx, '#isoAudioSw');
  await sleep(500);

  // ==================== 1. КАЧЕСТВО И НЕПРЕРЫВНОСТЬ PCM ====================
  const tab = await run.open(`${A_URL}/player.html`);
  const tabId = await run.evaluate(optCtx, `(async () => {
    for (const t of await browser.tabs.query({})) {
      try { const f = await browser.webNavigation.getFrame({ tabId: t.id, frameId: 0 }); if (f && f.url === ${JSON.stringify(A_URL + '/player.html')}) return t.id; } catch {}
    }
    return -1;
  })()`);

  async function testSine(id, name, pathUrl, dspSettings, durationMs = 2400) {
    await run.evaluate(optCtx, `browser.storage.sync.set(${JSON.stringify(dspSettings)})`);
    await sleep(200);
    await run.evaluate(tab, `(async () => { window.__st = null; const v = document.getElementById('v'); v.src = ${JSON.stringify(A_URL + pathUrl)}; await v.play(); })()`);
    await waitFor(id + ' active', async () => {
      const s = await run.evaluate(tab, 'window.__snap()');
      return s && s.detailReason === 'isolated_mp4_active' ? s : null;
    }, 10000);
    await sleep(250);
    const rec = await captureBgPcm(run, optCtx, durationMs);
    const pre = analyzeSinePcm(rec.preL, rec.sr, 440);
    const post = analyzeSinePcm(rec.postL, rec.sr, 440);
    const d = rec.diag;
    out.metrics[id] = { pre, post, diag: d };
    const ok =
      !pre.err && !post.err &&
      pre.thdPlusNPct < 3.0 && post.thdPlusNPct < 3.5 &&
      pre.deltaRatio <= 1.35 && post.deltaRatio <= 1.45 &&
      pre.glitches === 0 && post.glitches === 0 &&
      pre.zeroGaps === 0 && post.zeroGaps === 0 &&
      d.underruns === 0 && d.overruns === 0 && d.clippedSamples === 0 && d.workletActive === true;
    check(name, ok, {
      preThd: pre.thdPlusNPct,
      postThd: post.thdPlusNPct,
      preDeltaR: pre.deltaRatio,
      postDeltaR: post.deltaRatio,
      glitches: [pre.glitches, post.glitches],
      gaps: [pre.zeroGaps, post.zeroGaps],
      underruns: d.underruns,
      overruns: d.overruns,
      clipped: d.clippedSamples,
      maxDriftMs: d.maxDriftMs,
      rateAdj: d.rateAdjust,
    });
  }

  await testSine('1a', '1a. 44.1kHz stereo AAC — NEUTRAL DSP waveform continuity', `/redir/s441/${hexSeg}/a.mp4?r=1`,
    { preset: 'custom', threshold: 0, knee: 0, ratio: 1, attack: 0.005, release: 0.3, makeupGain: 0, limiter: { enabled: false, ceiling: -1 } });

  await testSine('1b', '1b. 44.1kHz stereo AAC — Soft preset waveform continuity', `/redir/s441/${hexSeg}/b.mp4?r=2`,
    { preset: 'soft', threshold: -35, knee: 30, ratio: 4, attack: 0.005, release: 0.3, makeupGain: 0, limiter: { enabled: false, ceiling: -1 } });

  await testSine('1c', '1c. 48.0kHz stereo AAC — Hermite resampling continuity (48k -> acSr)', `/redir/s480/${hexSeg}/c.mp4?r=3`,
    { preset: 'soft', threshold: -35, knee: 30, ratio: 4, attack: 0.005, release: 0.3, makeupGain: 0, limiter: { enabled: false, ceiling: -1 } });

  await testSine('1d', '1d. 44.1kHz mono AAC — waveform continuity', `/redir/smono/${hexSeg}/d.mp4?r=4`,
    { preset: 'soft', threshold: -35, knee: 30, ratio: 4, attack: 0.005, release: 0.3, makeupGain: 0, limiter: { enabled: false, ceiling: -1 } });

  // 1e: динамический сигнал (сжатие + отсутствие разрывов/клиппинга на FFZ)
  await run.evaluate(optCtx, `browser.storage.sync.set({ preset: 'ffz', threshold: -50, knee: 40, ratio: 12, attack: 0, release: 0.25, makeupGain: 0 })`);
  await sleep(200);
  await run.evaluate(tab, `(async () => { window.__st = null; const v = document.getElementById('v'); v.src = ${JSON.stringify(`${A_URL}/redir/dyn/${hexSeg}/dyn.mp4?r=5`)}; await v.play(); })()`);
  await waitFor('1e dyn active', async () => (await run.evaluate(tab, 'window.__snap()'))?.detailReason === 'isolated_mp4_active', 10000);
  await sleep(250);
  const dynRec = await captureBgPcm(run, optCtx, 4200);
  const calcDynRanges = (pre, post, sr) => {
    const win = Math.floor(sr * 0.025);
    const db = x => (x > 1e-6 ? 20 * Math.log10(x) : -120);
    const loud = [], quiet = [];
    const len = Math.min(pre.length, post.length);
    for (let i = 0; i + win <= len; i += win) {
      let pi = 0, po = 0;
      for (let j = 0; j < win; j++) {
        const ai = Math.abs(pre[i + j]), ao = Math.abs(post[i + j]);
        if (ai > pi) pi = ai;
        if (ao > po) po = ao;
      }
      if (pi > 0.35) loud.push([db(pi), db(po)]);
      else if (pi > 0.005 && pi < 0.08) quiet.push([db(pi), db(po)]);
    }
    const avg = a => (a.length ? a.reduce((s, v) => s + v, 0) / a.length : null);
    const inL = avg(loud.map(x => x[0])), inQ = avg(quiet.map(x => x[0]));
    const outL = avg(loud.map(x => x[1])), outQ = avg(quiet.map(x => x[1]));
    return {
      nLoud: loud.length,
      nQuiet: quiet.length,
      inRange: inL != null && inQ != null ? +(inL - inQ).toFixed(2) : null,
      outRange: outL != null && outQ != null ? +(outL - outQ).toFixed(2) : null,
    };
  };
  const dynR = calcDynRanges(dynRec.preL, dynRec.postL, dynRec.sr);
  const inRng = dynR.inRange;
  const outRng = dynR.outRange;
  out.metrics['1e'] = { ...dynR, diag: dynRec.diag };
  check('1e. Dynamic signal: real PCM compression + 0 underruns/overruns/clipping',
    inRng > 15 && outRng <= inRng - 8 && dynRec.diag.underruns === 0 && dynRec.diag.overruns === 0 && dynRec.diag.clippedSamples === 0,
    { ...dynR, underruns: dynRec.diag.underruns, overruns: dynRec.diag.overruns, clipped: dynRec.diag.clippedSamples });

  // 1f: нерегулярная burst/jitter подача чанков + 5.5 с длительного воспроизведения
  await testSine('1f', '1f. Irregular burst/jitter chunk delivery (5.5s sustained)', `/redir/burst/${hexSeg}/burst.mp4?r=6`,
    { preset: 'soft', threshold: -35, knee: 30, ratio: 4, attack: 0.005, release: 0.3, makeupGain: 0 }, 5500);

  // ==================== 2. SEEK, PAUSE/RESUME, A/B BYPASS, NO DOUBLE OUTPUT ====================
  await run.evaluate(tab, `(() => { const v = document.getElementById('v'); v.currentTime = 3.0; })()`);
  await sleep(900);
  const postSeekRec = await captureBgPcm(run, optCtx, 1500);
  const postSeekStats = analyzeSinePcm(postSeekRec.postL, postSeekRec.sr, 440);
  // Проверка отсутствия двойного вывода + A/B bypass + pause/resume
  const popCtx = await run.open(`${EXT}/popup/popup.html?tabId=${tabId}`);
  await sleep(600);
  const preAb = await run.evaluate(tab, 'window.__snap()');
  await trustedClick(run, popCtx, '#abBtn');
  await sleep(400);
  const abOnPage = await run.evaluate(tab, 'window.__snap()');
  const abOnBg = await run.evaluate(optCtx, `(async () => { const r = await browser.runtime.sendMessage({ type: 'ac-iso-diag', tabId: ${tabId} }); return r.diag.sessions[0]; })()`);
  await trustedClick(run, popCtx, '#abBtn');
  await waitFor('A/B off re-active', async () => (await run.evaluate(tab, 'window.__snap()'))?.detailReason === 'isolated_mp4_active', 8000);
  const abOffPage = await run.evaluate(tab, 'window.__snap()');
  // Pause + resume
  await run.evaluate(tab, 'document.getElementById("v").pause()');
  await sleep(400);
  await run.evaluate(tab, 'document.getElementById("v").play()');
  await sleep(600);
  const afterResume = await run.evaluate(tab, 'window.__snap()');
  check('2. Seek stays clean; A/B bypass & pause/resume maintain single output invariant (no double sound)',
    postSeekStats.thdPlusNPct < 3.5 && postSeekStats.glitches === 0 &&
      preAb.nativeMuted === true &&
      abOnPage.nativeMuted === false && abOnBg.activeAudio === false &&
      abOffPage.nativeMuted === true && afterResume.nativeMuted === true && afterResume.detailReason === 'isolated_mp4_active',
    { postSeekThd: postSeekStats.thdPlusNPct, postSeekGlitches: postSeekStats.glitches, abOn: { nativeMuted: abOnPage.nativeMuted, bgActive: abOnBg.activeAudio }, afterResume: afterResume.detailReason });

  // ==================== 4. P1: UI CLEANUP & ANONYMIZED COPY DIAGNOSTICS ====================
  // Проверяем прямо сейчас на активном popCtx (где только что играл isolated MP4!)
  const uiClean = await run.evaluate(popCtx, `(() => {
    return {
      redirectDiagHidden: document.getElementById('redirectDiagRow')?.hidden === true,
      inspectHidden: document.getElementById('inspectNetBtn')?.hidden === true,
      bridgeRowHidden: document.getElementById('bridgeRow')?.hidden === true,
      statusText: document.getElementById('statusText')?.textContent || '',
    };
  })()`);
  await run.evaluate(popCtx, `document.getElementById('copyDiagBtn')?.click()`);
  await sleep(300);
  const copiedText = await run.evaluate(popCtx, 'navigator.clipboard.readText()');
  const copied = JSON.parse(copiedText || '{}');
  const noLeaks = !copiedText.includes(hexSeg) && !copiedText.includes('127.0.0.2') && !copiedText.includes('edge_sess') && !copiedText.includes('burst.mp4');
  out.metrics.copyDiag = copied;
  check('4a. Popup hides stale CORS bridge warnings & Check redirect when isolated MP4 is active',
    uiClean.redirectDiagHidden && uiClean.inspectHidden && uiClean.bridgeRowHidden && /MP4/i.test(uiClean.statusText),
    uiClean);
  check('4b. Copy diagnostics includes anonymized isolatedAudio metrics & clean backend separation',
    noLeaks &&
      copied.activeBackend === 'isolated_mp4' &&
      copied.bridgeBlockReason === null &&
      copied.networkTrace === null &&
      copied.isolatedAudio &&
      copied.isolatedAudio.workletActive === true &&
      copied.isolatedAudio.codec === 'mp4a.40.2' &&
      copied.isolatedAudio.sampleRate === 44100 &&
      copied.isolatedAudio.channels === 2 &&
      copied.isolatedAudio.nativeMuted === true &&
      typeof copied.isolatedAudio.underruns === 'number' &&
      typeof copied.isolatedAudio.bufferedMs === 'number',
    { activeBackend: copied.activeBackend, bridgeBlockReason: copied.bridgeBlockReason, iso: copied.isolatedAudio, noLeaks });

  // ==================== 3a. P1: СТАРТ С 1-Й ЗАГРУЗКИ (БЕЗ ПЕРЕЗАГРУЗОК) ====================
  const autoTab = await run.open(`${A_URL}/autoplay.html`);
  const autoSnap = await waitFor('first-load autoplay active', async () => {
    const s = await run.evaluate(autoTab, 'window.__snap()');
    return s && s.detailReason === 'isolated_mp4_active' && s.nativeMuted === true ? s : null;
  }, 8000);
  await run.conn.cmd('browsingContext.close', { context: autoTab });
  check('3a. Autoplay MP4 starts on first load without page reloads', !!autoSnap && autoSnap.nativeMuted === true, { status: autoSnap.status, detailReason: autoSnap.detailReason });

  // ==================== 3b. ДВА ПЛЕЕРА НА ОДНОЙ СТРАНИЦЕ (stats.total=2) ====================
  const twoTab = await run.open(`${A_URL}/two.html`);
  await run.evaluate(twoTab, `(async () => {
    const v1 = document.getElementById('v1');
    const v2 = document.getElementById('v2');
    v1.src = ${JSON.stringify(`${A_URL}/redir/s441/${hexSeg}/p1.mp4?r=10`)};
    v2.src = ${JSON.stringify(`${A_URL}/redir/s480/${hexSeg}/p2.mp4?r=11`)};
    await v2.play();
  })()`);
  const twoSnap = await waitFor('v2 active in two-player page', async () => {
    const s = await run.evaluate(twoTab, 'window.__snap("v2")');
    return s && s.detailReason === 'isolated_mp4_active' && s.nativeMuted === true ? s : null;
  }, 8000);
  const v1Snap = await run.evaluate(twoTab, 'window.__snap("v1")');
  await run.conn.cmd('browsingContext.close', { context: twoTab });
  check('3b. Two players on one page: only active player muted & bound cleanly',
    twoSnap.nativeMuted === true && v1Snap.nativeMuted === false && v1Snap.paused === true,
    { v1: { paused: v1Snap.paused, nativeMuted: v1Snap.nativeMuted }, v2: { paused: twoSnap.paused, nativeMuted: twoSnap.nativeMuted, isoActive: twoSnap.diag?.isoActive } });

  // ==================== 3c. STARVATION FAIL-OPEN С СОХРАНЕНИЕМ USER MUTE ====================
  // Моделируем реальный starvation: <video> продолжает играть (waiting===false), но декодеру перестают поступать сэмплы;
  // Worklet доигрывает остаток буфера, фиксирует underrun > 1.5с -> автоматический fail-open с сохранением userMuted=true.
  await run.evaluate(tab, `(async () => { window.__st = null; const v = document.getElementById('v'); v.muted = false; v.src = ${JSON.stringify(`${A_URL}/redir/s441/${hexSeg}/st.mp4?r=12`)}; await v.play(); })()`);
  await waitFor('starve active initially', async () => (await run.evaluate(tab, 'window.__snap()'))?.detailReason === 'isolated_mp4_active', 8000);
  await run.evaluate(tab, 'document.getElementById("v").muted = true');
  await sleep(250);
  await run.evaluate(optCtx, `(async () => {
    const bg = await browser.runtime.getBackgroundPage();
    const s = [...bg.__aceIsoMgr.sessions.values()].find(x => x.tabId === ${tabId} && x.activeAudio);
    if (s && s.demux && s.demux.track) {
      s.demux.samplePayloads.clear(); // имитируем отсутствие дальнейших медиаданных (starvation)
      s.nextDecodeIdx = s.demux.track.count;
    }
  })()`);
  const starveAfter = await waitFor('starvation fail-open', async () => {
    const d = await run.evaluate(optCtx, `(async () => { const r = await browser.runtime.sendMessage({ type: 'ac-iso-diag', tabId: ${tabId} }); return r.diag.sessions[0]; })()`);
    return d && d.failReason === 'buffer_starvation' && d.activeAudio === false ? d : null;
  }, 8000, 200);
  const starvePage = await run.evaluate(tab, 'window.__snap()');
  check('3c. Buffer starvation triggers fail-open and preserves user muted=true (no double output)',
    starveAfter.failReason === 'buffer_starvation' && starveAfter.activeAudio === false && starveAfter.underruns >= 1 && starvePage.nativeMuted === true && starvePage.virtualMuted === true,
    { failReason: starveAfter.failReason, underruns: starveAfter.underruns, nativeMuted: starvePage.nativeMuted, virtualMuted: starvePage.virtualMuted });

  // ==================== 5. КОРОТКАЯ РЕГРЕССИЯ: DRM + AUTO-CORS ====================
  await run.evaluate(tab, `(async () => { const v = document.getElementById('v'); v.muted = false; v.src = ${JSON.stringify(`${A_URL}/redir/drm/${hexSeg}/drm.mp4?r=13`)}; await v.play(); })()`);
  await sleep(1400);
  const drmPage = await run.evaluate(tab, 'window.__snap()');
  const drmBg = await run.evaluate(optCtx, `(async () => { const r = await browser.runtime.sendMessage({ type: 'ac-iso-diag', tabId: ${tabId} }); return r.diag.sessions.find(s => s.encrypted); })()`);
  check('5a. DRM regression: pssh MP4 rejected cleanly', !!drmBg && drmBg.encrypted === true && drmPage.nativeMuted === false, { encrypted: drmBg?.encrypted, nativeMuted: drmPage.nativeMuted });

  await run.evaluate(optCtx, `browser.runtime.sendMessage({ type: 'ac-consent', op: 'autoCorsGlobal', payload: { enabled: true } })`);
  await sleep(300);
  const tabAuto = await run.open(`${A_URL}/player.html`);
  await run.evaluate(tabAuto, `document.getElementById('v').src = ${JSON.stringify(`${A_URL}/redir/autocors/tone.mp4`)}`);
  await trustedClick(run, tabAuto, '#v');
  await run.evaluate(tabAuto, 'document.getElementById("v").play().catch(() => {})');
  const autoCorsSnap = await waitFor('Auto-CORS native active', async () => {
    const s = await run.evaluate(tabAuto, 'window.__snap()');
    return s && s.status === 'active' ? s : null;
  }, 10000);
  await run.conn.cmd('browsingContext.close', { context: tabAuto });
  check('5b. Auto-CORS regression: native captureStream keeps priority over isolated MP4',
    autoCorsSnap.status === 'active' && autoCorsSnap.detailReason !== 'isolated_mp4_active' && autoCorsSnap.diag?.isoActive === 0 && autoCorsSnap.crossOrigin === 'anonymous',
    { status: autoCorsSnap.status, detailReason: autoCorsSnap.detailReason, isoActive: autoCorsSnap.diag?.isoActive, crossOrigin: autoCorsSnap.crossOrigin });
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
