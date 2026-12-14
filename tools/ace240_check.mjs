/* Целевая приёмка ACE 2.4.0 — Isolated Extension Audio Pipeline (Firefox, mock-cubeb, БЕЗ ЗВУКА).
 *
 * Критерии приёмки (ACE 2.4.0):
 *   0. Доказательство изоляции mock-cubeb ДО первого play() (с реальным block_webaudio=true).
 *   1. Сценарий faststart MP4 через 302 + Set-Cookie + no-store + 32-hex + ?query -> CDN без ACAO и без public):
 *      - реальное сжатие PCM в background (inRange > 15 dB -> outRange <= inRange - 8 dB);
 *      - живое обновление DSP + A/B bypass;
 *      - SOP/приватность: crossOrigin===null, fetch(mode:'cors') отклонён, page captureStream===0;
 *      - 0 повторных полных скачиваний (одна загрузка);
 *      - честный статус workingIso и отсутствие утечек в Copy diagnostics.
 *   2. Non-faststart MP4 (moov-at-EOF через Range 206):
 *      - реальное сжатие PCM без повторной полной загрузки.
 *   3. Lifecycle, синхронизация, память, пауза и сохранение пользовательского mute:
 *      - seek + длинное воспроизведение + playbackRate=1.25 + volume=0.5 -> реальные maxDriftMs / p95DriftMs / resyncCount;
 *      - реальная память: compressedBytes, decodedPcmBytes (<= 1.5 MB), moovTableBytes;
 *      - пользовательский v.muted=true сохраняется при fail-open / выключении isoAudio!
 *      - pause -> через 4.5 с decodedPcmBytes===0 и acState==='suspended' -> resume восстанавливает звук;
 *      - смена src -> чистая перепривязка;
 *      - 2 параллельные вкладки -> независимая работа и чистая очистка при закрытии одной из них.
 *   4. Безопасность, DRM, scope и watchdog / fail-open:
 *      - MP4 с pssh-боксом -> encrypted:true, fail-open, нативный звук цел;
 *      - исключённый сайт / неразрешённый origin -> 0 отфильтрованных запросов;
 *      - имитация зависания background (остановка heartbeat) -> независимый watchdog в capture.js возвращает nativeMuted=false;
 *      - отзыв webRequestBlocking -> мгновенный fail-open и снятие listeners.
 *   5. Already-cached media:
 *      - медиа открыто ДО включения isoAudio -> включение НЕ вызывает повторную загрузку, попап показывает isoCachedHint.
 *   6. Регрессия Auto-CORS:
 *      - 302 + HEAD 405 -> GET 206 с ACAO:* при включённых autoCorsGlobal и isoAudio остаётся на штатном captureStream (isoActive===0).
 *
 * Запуск: node tools/ace240_check.mjs
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { launch, proveIsolation, extensionUuid, trustedClick, flushLog as log, killOwnFirefox } from './ace2_lib.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VER = JSON.parse(fs.readFileSync(path.join(ROOT, 'src', 'version.json'), 'utf8')).version;
const ZIP = path.join(ROOT, 'dist-release', `audio-compressor-everywhere-${VER}-firefox.zip`);
const OUT = path.join(ROOT, 'reports', 'ace240-check.json');
const PORT = 9480;

const out = { date: new Date().toISOString(), version: VER, checks: [], metrics: {} };
let failed = 0;
function check(name, ok, detail) {
  out.checks.push({ name, ok: !!ok, detail });
  log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail !== undefined ? ' — ' + JSON.stringify(detail).slice(0, 300) : ''}`);
  if (!ok) failed++;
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

function makeMoovAtEnd(src) {
  let ftyp = null;
  let moov = null;
  const rest = [];
  let p = 0;
  while (p + 8 <= src.length) {
    const s = src.readUInt32BE(p);
    const t = src.toString('ascii', p + 4, p + 8);
    const slice = Buffer.from(src.subarray(p, p + s));
    if (t === 'ftyp') ftyp = slice;
    else if (t === 'moov') moov = slice;
    else rest.push(slice);
    p += s;
  }
  patchStcoInBuffer(moov, -moov.length);
  return Buffer.concat([ftyp, ...rest, moov]);
}

function makeDrmMp4(src) {
  let moovOff = -1;
  let moovSize = 0;
  let p = 0;
  while (p + 8 <= src.length) {
    const s = src.readUInt32BE(p);
    const t = src.toString('ascii', p + 4, p + 8);
    if (t === 'moov') { moovOff = p; moovSize = s; break; }
    p += s;
  }
  // Валидный пустой pssh-бокс (32 байта: size=32, 'pssh', v/f=0, systemId=16B, dataSize=0)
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

async function waitFor(label, fn, timeout = 12000, every = 200) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    try { last = await fn(); if (last) return last; } catch (e) { last = { __error: e.message }; }
    await sleep(every);
  }
  throw new Error(`TIMEOUT ${label}: last=${JSON.stringify(last).slice(0, 350)}`);
}

// Страница-плеер с контролем состояния (без авто-установки crossorigin)
function playerPageHtml(title) {
  return `<!doctype html><meta charset="utf-8"><title>${title}</title>
  <video id="v" controls loop playsinline></video>
  <script>
    window.__aceStatus = null;
    window.addEventListener('message', e => {
      if (e.data && e.data.__aceOut === true && e.data.type === 'status') window.__aceStatus = e.data;
    });
    window.__pageAudioCheck = async () => {
      const v = document.getElementById('v');
      let corsRejected = false;
      try { await fetch(v.currentSrc || v.src, { mode: 'cors' }); } catch { corsRejected = true; }
      let capPeak = 0;
      try {
        const s = v.captureStream();
        const ac = new AudioContext();
        await ac.resume().catch(() => {});
        const src = ac.createMediaStreamSource(s);
        const an = ac.createAnalyser();
        an.fftSize = 1024;
        src.connect(an);
        const buf = new Float32Array(1024);
        for (let i = 0; i < 10; i++) {
          await new Promise(r => setTimeout(r, 30));
          an.getFloatTimeDomainData(buf);
          for (let j = 0; j < buf.length; j++) if (Math.abs(buf[j]) > capPeak) capPeak = Math.abs(buf[j]);
        }
        src.disconnect();
        await ac.close();
      } catch {}
      const md = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'muted');
      return {
        crossOrigin: v.getAttribute('crossorigin'),
        corsRejected,
        capPeak: +capPeak.toFixed(6),
        virtualMuted: v.muted,
        nativeMuted: md.get.call(v),
        paused: v.paused,
        currentTime: +v.currentTime.toFixed(2),
      };
    };
    window.__snap = () => {
      const v = document.getElementById('v');
      const md = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'muted');
      return {
        status: window.__aceStatus ? window.__aceStatus.reason : null,
        detailReason: window.__aceStatus ? window.__aceStatus.detailReason : null,
        diag: window.__aceStatus ? window.__aceStatus.diag : null,
        virtualMuted: v.muted,
        nativeMuted: md.get.call(v),
        paused: v.paused,
        volume: v.volume,
        playbackRate: v.playbackRate,
        currentTime: +v.currentTime.toFixed(2),
        crossOrigin: v.getAttribute('crossorigin'),
        readyState: v.readyState,
      };
    };
  </script>`;
}

// Замер реального PCM-сжатия в background AudioContext (через inAn/outAn живой IsoSession)
async function measureIsoPcm(run, optCtx, durationMs = 2600) {
  return run.evaluate(optCtx, `(async () => {
    const bg = await browser.runtime.getBackgroundPage();
    const mgr = bg && bg.__aceIsoMgr;
    if (!mgr) return { err: 'no __aceIsoMgr' };
    const sess = [...mgr.sessions.values()].find(s => s.activeAudio && s.inAn && s.outAn);
    if (!sess) return { err: 'no active session', count: mgr.sessions.size };
    const inBuf = new Float32Array(1024);
    const outBuf = new Float32Array(1024);
    const db = x => (x > 1e-6 ? 20 * Math.log10(x) : -120);
    const peak = a => { let m = 0; for (let i = 0; i < a.length; i++) { const v = Math.abs(a[i]); if (v > m) m = v; } return m; };
    const loud = [];
    const quiet = [];
    let minGr = 0;
    const end = performance.now() + ${durationMs};
    while (performance.now() < end) {
      if (!sess.inAn || !sess.outAn) break;
      sess.inAn.getFloatTimeDomainData(inBuf);
      sess.outAn.getFloatTimeDomainData(outBuf);
      const pi = peak(inBuf);
      const po = peak(outBuf);
      const gr = sess.dsp && sess.dsp.comp ? Number(sess.dsp.comp.reduction) || 0 : 0;
      if (gr < minGr) minGr = gr;
      if (pi > 0.35) loud.push([db(pi), db(po)]);
      else if (pi > 0.005 && pi < 0.08) quiet.push([db(pi), db(po)]);
      await new Promise(r => setTimeout(r, 20));
    }
    const avg = a => (a.length ? a.reduce((s, v) => s + v, 0) / a.length : null);
    const inLoud = avg(loud.map(x => x[0]));
    const inQuiet = avg(quiet.map(x => x[0]));
    const outLoud = avg(loud.map(x => x[1]));
    const outQuiet = avg(quiet.map(x => x[1]));
    return {
      nLoud: loud.length,
      nQuiet: quiet.length,
      inRange: inLoud != null && inQuiet != null ? +(inLoud - inQuiet).toFixed(2) : null,
      outRange: outLoud != null && outQuiet != null ? +(outLoud - outQuiet).toFixed(2) : null,
      minGr: +minGr.toFixed(2),
      diag: sess.getDiagSnapshot(),
    };
  })()`, durationMs + 8000);
}

async function getBgIsoDiag(run, optCtx) {
  return run.evaluate(optCtx, `(async () => {
    const r = await browser.runtime.sendMessage({ type: 'ac-iso-diag' });
    return r && r.diag ? r.diag : null;
  })()`);
}

let run = null;
let srvA = null;
let srvB = null;
let srvExcl = null;
const hardTimer = setTimeout(() => {
  log('HARD TIMEOUT');
  if (srvA) try { srvA.close(); } catch {}
  if (srvB) try { srvB.close(); } catch {}
  if (srvExcl) try { srvExcl.close(); } catch {}
  if (run) { killOwnFirefox(run.profile); try { run.proc.kill(); } catch {} }
  process.exit(2);
}, 240000);

try {
  const toneFast = fs.readFileSync(path.join(ROOT, 'test', 'ace2', 'media', 'tone.mp4'));
  const toneMoovEnd = makeMoovAtEnd(toneFast);
  const toneDrm = makeDrmMp4(toneFast);
  const hexSeg = '0123456789abcdef0123456789abcdef';

  const cdnHits = { fast: 0, fast2: 0, moovEnd: 0, drm: 0, cached: 0, autoCors: 0, excl: 0 };
  const cdnBytes = { fast: 0, fast2: 0, moovEnd: 0, cached: 0 };
  const trackRange = (key, req, res, data, extraHeaders) => {
    // Считаем реальные GET-запросы с телом (исключая HEAD и 1-байтовые Range-пробы CORS-зондирования)
    const isProbe = req.method === 'HEAD' || req.headers.range === 'bytes=0-0';
    if (!isProbe) cdnHits[key]++;
    const before = res.writeHead.bind(res);
    let sentLen = 0;
    const origEnd = res.end.bind(res);
    res.end = (chunk, ...rest) => {
      if (chunk && !isProbe && key in cdnBytes) cdnBytes[key] += Buffer.byteLength(chunk);
      return origEnd(chunk, ...rest);
    };
    sendRangeMp4(req, res, data, extraHeaders);
  };

  srvB = http.createServer((req, res) => {
    const u = (req.url || '/').split('?')[0];
    if (u.startsWith('/cdn-fast/')) {
      trackRange('fast', req, res, toneFast, { 'Cache-Control': 'no-store' });
      return;
    }
    if (u.startsWith('/cdn-fast2/')) {
      trackRange('fast2', req, res, toneFast, { 'Cache-Control': 'no-store' });
      return;
    }
    if (u.startsWith('/cdn-moov-end/')) {
      trackRange('moovEnd', req, res, toneMoovEnd, { 'Cache-Control': 'no-store' });
      return;
    }
    if (u.startsWith('/cdn-drm/')) {
      trackRange('drm', req, res, toneDrm, { 'Cache-Control': 'no-store' });
      return;
    }
    if (u.startsWith('/cdn-cached/')) {
      trackRange('cached', req, res, toneFast, { 'Cache-Control': 'public, max-age=3600' });
      return;
    }
    if (u.startsWith('/cdn-autocors/')) {
      if (req.method === 'HEAD') {
        res.writeHead(405, { 'Allow': 'GET' });
        res.end();
        return;
      }
      trackRange('autoCors', req, res, toneFast, { 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' });
      return;
    }
    if (u.startsWith('/cdn-excl/')) {
      trackRange('excl', req, res, toneFast, { 'Cache-Control': 'no-store' });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise(r => srvB.listen(0, '127.0.0.2', r));
  const B_URL = `http://127.0.0.2:${srvB.address().port}`;

  srvA = http.createServer((req, res) => {
    const [u, rawQs] = (req.url || '/').split('?');
    const qs = rawQs ? '?' + rawQs : '';
    if (u === '/silent.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><title>silent</title>');
      return;
    }
    if (u === '/player.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(playerPageHtml('ACE 2.4.0 Player'));
      return;
    }
    if (u.startsWith('/get_file/fast/')) {
      res.writeHead(302, {
        Location: `${B_URL}/cdn-fast/${hexSeg}/tone.mp4${qs}`,
        'Set-Cookie': 'edge_sess=abc123; Path=/; HttpOnly',
        'Cache-Control': 'no-store',
        'Content-Length': '0',
      });
      res.end();
      return;
    }
    if (u.startsWith('/get_file/fast2/')) {
      res.writeHead(302, {
        Location: `${B_URL}/cdn-fast2/${hexSeg}/tone2.mp4${qs}`,
        'Set-Cookie': 'edge_sess=def456; Path=/; HttpOnly',
        'Cache-Control': 'no-store',
        'Content-Length': '0',
      });
      res.end();
      return;
    }
    if (u.startsWith('/get_file/moov-end/')) {
      res.writeHead(302, {
        Location: `${B_URL}/cdn-moov-end/${hexSeg}/tone_eof.mp4${qs}`,
        'Cache-Control': 'no-store',
        'Content-Length': '0',
      });
      res.end();
      return;
    }
    if (u.startsWith('/get_file/drm/')) {
      res.writeHead(302, {
        Location: `${B_URL}/cdn-drm/${hexSeg}/drm.mp4${qs}`,
        'Cache-Control': 'no-store',
        'Content-Length': '0',
      });
      res.end();
      return;
    }
    if (u.startsWith('/get_file/cached/')) {
      res.writeHead(302, {
        Location: `${B_URL}/cdn-cached/tone_cached.mp4`,
        'Cache-Control': 'public, max-age=3600',
        'Content-Length': '0',
      });
      res.end();
      return;
    }
    if (u.startsWith('/get_file/autocors/')) {
      if (req.method === 'HEAD') {
        res.writeHead(405, { 'Allow': 'GET' });
        res.end();
        return;
      }
      res.writeHead(302, {
        Location: `${B_URL}/cdn-autocors/tone.mp4`,
        'Access-Control-Allow-Origin': '*',
        'Content-Length': '0',
      });
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise(r => srvA.listen(0, '127.0.0.1', r));
  const A_URL = `http://127.0.0.1:${srvA.address().port}`;

  // Отдельный незарегистрированный/исключённый сервер (127.0.0.3) для проверки scope
  srvExcl = http.createServer((req, res) => {
    if ((req.url || '/').startsWith('/player.html')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(playerPageHtml('Unallowed / Excluded Site'));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise(r => srvExcl.listen(0, '127.0.0.3', r));
  const EXCL_URL = `http://127.0.0.3:${srvExcl.address().port}`;

  // Запускаем Firefox с mock-cubeb и РЕАЛЬНЫМ media.autoplay.block_webaudio = true!
  run = await launch({
    port: PORT,
    extraPrefs: [['media.autoplay.block_webaudio', true]],
  });

  // 0. Доказательство изоляции ДО первого play()
  const iso = await proveIsolation(run, `${A_URL}/silent.html`);
  out.isolation = iso.proof;
  check('0. mock-cubeb audio isolation proven before any play()', iso.ok, {
    version: iso.proof.prefs?.version,
    mock: iso.proof.prefs?.mock,
    volumeScale: iso.proof.prefs?.volumeScale,
    fakeIn: iso.proof.fakeInputSeen,
    fakeOut: iso.proof.fakeOutputSeen,
  });
  if (!iso.ok) throw new Error('Audio isolation NOT proven — aborting');

  // Установка собранного расширения 2.4.0 (из dist/firefox)
  const addonDir = path.join(ROOT, 'dist', 'firefox');
  await run.conn.cmd('webExtension.install', { extensionData: { type: 'path', path: addonDir } });
  const extInfo = await extensionUuid(run, iso.ctx, 'audio-compressor-everywhere@taminum.addons');
  check('0b. ACE 2.4.0 installed in Firefox', !!(extInfo && extInfo.uuid && extInfo.version === VER), extInfo);
  const EXT = `moz-extension://${extInfo.uuid}`;

  // Открываем options.html (для UI-управления и доступа к background diag)
  const optCtx = await run.open(`${EXT}/options/options.html`);
  await sleep(600);

  // ==================== 1. СЦЕНАРИЙ FASTSTART MP4 ====================
  log('--- 1. Scenario: 302+Set-Cookie+no-store+32hex+?query -> CDN without ACAO ---');
  const tab1 = await run.open(`${A_URL}/player.html`);
  const tab1Id = await run.evaluate(optCtx, `(async () => {
    const tabs = await browser.tabs.query({});
    for (const x of tabs) {
      try {
        const f = await browser.webNavigation.getFrame({ tabId: x.id, frameId: 0 });
        if (f && f.url && f.url.startsWith(${JSON.stringify(A_URL + '/player.html')})) return x.id;
      } catch {}
    }
    return -1;
  })()`);
  const popCtx = await run.open(`${EXT}/popup/popup.html?tabId=${tab1Id}`);
  await sleep(700);

  // Разрешаем сайт через кнопку попапа (#siteBtn)
  await trustedClick(run, popCtx, '#siteBtn');
  await sleep(800);

  // Загружаем и запускаем видео №1 (пока isoAudio выключен → nosignal + кнопка #isoEnableBtn)
  const urlFast = `${A_URL}/get_file/fast/${hexSeg}/clip.mp4?rnd=101`;
  await run.evaluate(tab1, `(async () => { const v = document.getElementById('v'); v.src = ${JSON.stringify(urlFast)}; await v.play(); })()`);
  await waitFor('nosignal before isoAudio', async () => {
    const s = await run.evaluate(tab1, 'window.__snap()');
    return s && s.status === 'nosignal' ? s : null;
  }, 8000);
  await sleep(500);
  const isoBtnVisible = await run.evaluate(popCtx, '(() => { const b = document.getElementById("isoEnableBtn"); return b && !b.hidden; })()');
  check('1a. Popup offers Isolated MP4 button on cross-origin/302 nosignal', isoBtnVisible);

  // Включаем Isolated MP4 через кнопку попапа (#isoEnableBtn) — реальный пользовательский жест!
  await trustedClick(run, popCtx, '#isoEnableBtn');
  await sleep(600);

  // Теперь загружаем свежий URL (имитация следующей загрузки ролика после включения isoAudio)
  const hitsBefore1 = cdnHits.fast;
  const bytesBefore1 = cdnBytes.fast;
  const urlFast2 = `${A_URL}/get_file/fast/${hexSeg}/clip.mp4?rnd=202`;
  await run.evaluate(tab1, `(async () => { const v = document.getElementById('v'); v.src = ${JSON.stringify(urlFast2)}; await v.play(); })()`);
  let st1;
  try {
    st1 = await waitFor('iso active on faststart', async () => {
      const s = await run.evaluate(tab1, 'window.__snap()');
      return s && s.status === 'active' && s.detailReason === 'isolated_mp4_active' ? s : null;
    }, 6000);
  } catch (e) {
    const pSnap = await run.evaluate(tab1, 'window.__snap()');
    const bDiag = await getBgIsoDiag(run, optCtx);
    const perms = await run.evaluate(optCtx, 'browser.permissions.getAll()');
    log('DIAG 1b: page=' + JSON.stringify(pSnap) + ' bg=' + JSON.stringify(bDiag) + ' perms=' + JSON.stringify(perms));
    throw e;
  }
  const pcm1 = await measureIsoPcm(run, optCtx, 2800);
  const hitsDelta1 = cdnHits.fast - hitsBefore1;
  const bytesDelta1 = cdnBytes.fast - bytesBefore1;
  const sop1 = await run.evaluate(tab1, 'window.__pageAudioCheck()');
  out.metrics.faststart = { pcm: pcm1, sop: sop1, cdnHitsDelta: hitsDelta1, cdnBytesDelta: bytesDelta1, fileBytes: toneFast.length };

  check('1b. faststart MP4 compressed in isolated background (real PCM)',
    pcm1 && pcm1.inRange > 15 && pcm1.outRange <= pcm1.inRange - 8 && pcm1.minGr < -5,
    { inRange: pcm1.inRange, outRange: pcm1.outRange, minGr: pcm1.minGr, codec: pcm1.diag?.codec });
  check('1c. SOP & privacy preserved + single download (no ACAO/crossOrigin leak)',
    sop1.crossOrigin === null && sop1.corsRejected === true && sop1.capPeak === 0 && sop1.nativeMuted === true && sop1.virtualMuted === false && hitsDelta1 === 1 && bytesDelta1 <= toneFast.length * 1.15,
    { ...sop1, cdnHitsDelta: hitsDelta1, cdnBytesDelta: bytesDelta1, fileBytes: toneFast.length });

  // Проверка статуса workingIso в попапе и анонимности Copy diagnostics
  await sleep(500);
  const popCheck1 = await run.evaluate(popCtx, `(() => {
    return {
      statusText: document.getElementById('statusText')?.textContent || '',
      statusCls: document.getElementById('status')?.className || '',
    };
  })()`);
  const diagCopy = await run.evaluate(popCtx, `(async () => {
    await document.getElementById('copyDiagBtn')?.click();
    return navigator.clipboard.readText().catch(() => '');
  })()`);
  const noLeaks = !diagCopy || (!diagCopy.includes(hexSeg) && !diagCopy.includes('127.0.0.2') && !diagCopy.includes('edge_sess'));
  check('1d. Popup shows honest isolated MP4 active status & anonymized diagnostics', popCheck1.statusCls.includes('on') && /MP4/i.test(popCheck1.statusText) && noLeaks, { ...popCheck1, noLeaks });

  // Живое обновление DSP-параметра + A/B bypass
  await run.evaluate(optCtx, `browser.storage.sync.set({ ratio: 18, threshold: -55 })`);
  await sleep(400);
  const liveRatio = await run.evaluate(optCtx, `(async () => {
    const bg = await browser.runtime.getBackgroundPage();
    const s = [...bg.__aceIsoMgr.sessions.values()].find(x => x.activeAudio);
    return s && s.dsp ? { ratio: s.dsp.comp.ratio.value, threshold: s.dsp.comp.threshold.value } : null;
  })()`);
  check('1e. Live DSP settings update propagates to active IsoSession', liveRatio && liveRatio.ratio === 18 && liveRatio.threshold === -55, liveRatio);

  // A/B bypass ON -> nativeMuted=false; OFF -> nativeMuted=true
  await trustedClick(run, popCtx, '#abBtn');
  await sleep(500);
  const abOn = await run.evaluate(tab1, 'window.__snap()');
  await trustedClick(run, popCtx, '#abBtn');
  await waitFor('iso active after A/B off', async () => {
    const s = await run.evaluate(tab1, 'window.__snap()');
    return s && s.status === 'active' && s.nativeMuted === true ? s : null;
  }, 8000);
  const abOff = await run.evaluate(tab1, 'window.__snap()');
  check('1f. A/B bypass returns native audio and re-engages cleanly', abOn.nativeMuted === false && abOn.status === 'ab' && abOff.nativeMuted === true && abOff.status === 'active', { abOn: { status: abOn.status, nativeMuted: abOn.nativeMuted }, abOff: { status: abOff.status, nativeMuted: abOff.nativeMuted } });

  // ==================== 2. NON-FASTSTART MP4 (moov-at-EOF) ====================
  log('--- 2. Non-faststart MP4 (moov-at-EOF) ---');
  const hitsBefore2 = cdnHits.moovEnd;
  const urlMoovEnd = `${A_URL}/get_file/moov-end/${hexSeg}/eof.mp4?rnd=303`;
  await run.evaluate(tab1, `(async () => { const v = document.getElementById('v'); v.src = ${JSON.stringify(urlMoovEnd)}; await v.play(); })()`);
  await waitFor('iso active on moov-at-EOF', async () => {
    const s = await run.evaluate(tab1, 'window.__snap()');
    return s && s.status === 'active' && s.detailReason === 'isolated_mp4_active' ? s : null;
  }, 10000);
  const pcm2 = await measureIsoPcm(run, optCtx, 2600);
  const hitsDelta2 = cdnHits.moovEnd - hitsBefore2;
  out.metrics.moovAtEnd = { pcm: pcm2, cdnHitsDelta: hitsDelta2 };
  check('2. Non-faststart (moov-at-EOF) MP4 compressed without full redownload',
    pcm2 && pcm2.inRange > 15 && pcm2.outRange <= pcm2.inRange - 8 && pcm2.diag?.moovOffset > 100000 && hitsDelta2 <= 3,
    { inRange: pcm2.inRange, outRange: pcm2.outRange, moovOffset: pcm2.diag?.moovOffset, cdnHitsDelta: hitsDelta2 });

  // ==================== 3. LIFECYCLE, SYNC, MEMORY, USER MUTE, PAUSE, 2 TABS ====================
  log('--- 3. Lifecycle: seek, playbackRate, volume, drift, memory, user mute, pause/suspend, 2 tabs ---');
  await run.evaluate(tab1, `(async () => {
    const v = document.getElementById('v');
    v.src = ${JSON.stringify(`${A_URL}/get_file/fast/${hexSeg}/sync.mp4?rnd=404`)};
    await v.play();
  })()`);
  await waitFor('iso active for lifecycle', async () => {
    const s = await run.evaluate(tab1, 'window.__snap()');
    return s && s.status === 'active' && s.detailReason === 'isolated_mp4_active' ? s : null;
  }, 10000);

  // Seek + playbackRate=1.25 + volume=0.5 + 5.5s воспроизведения для замера дрифта и памяти
  await sleep(1200);
  await run.evaluate(tab1, `(() => { const v = document.getElementById('v'); v.currentTime = 2.0; v.playbackRate = 1.25; v.volume = 0.5; })()`);
  await sleep(4500);
  const bgSnap3 = await run.evaluate(optCtx, `(async () => {
    const bg = await browser.runtime.getBackgroundPage();
    const s = [...bg.__aceIsoMgr.sessions.values()].find(x => x.activeAudio);
    return s ? {
      diag: s.getDiagSnapshot(),
      outGain: s.outGain ? +s.outGain.gain.value.toFixed(3) : null,
      playbackRate: s.playbackRate,
    } : null;
  })()`);
  out.metrics.lifecycle = bgSnap3;
  check('3a. Seek, playbackRate=1.25, volume=0.5 & bounded drift/RAM',
    bgSnap3 &&
      bgSnap3.diag.activeAudio === true &&
      bgSnap3.playbackRate === 1.25 &&
      Math.abs(bgSnap3.outGain - 0.5) < 0.08 &&
      bgSnap3.diag.maxDecodedPcmBytes <= 1_500_000 &&
      (bgSnap3.diag.p95DriftMs === null || bgSnap3.diag.p95DriftMs < 90),
    {
      outGain: bgSnap3?.outGain,
      playbackRate: bgSnap3?.playbackRate,
      maxDriftMs: bgSnap3?.diag?.maxDriftMs,
      p95DriftMs: bgSnap3?.diag?.p95DriftMs,
      resyncCount: bgSnap3?.diag?.resyncCount,
      decodedPcmBytes: bgSnap3?.diag?.decodedPcmBytes,
      maxDecodedPcmBytes: bgSnap3?.diag?.maxDecodedPcmBytes,
      compressedBytes: bgSnap3?.diag?.mem?.compressedBytes,
      moovTableBytes: bgSnap3?.diag?.mem?.moovTableBytes,
    });

  // 3b. Пауза -> 4.5s suspend -> decodedPcmBytes === 0 & acState === 'suspended' -> play resumes
  await run.evaluate(tab1, `document.getElementById('v').pause()`);
  await sleep(4600);
  const pausedDiag = await getBgIsoDiag(run, optCtx);
  const ps = pausedDiag && pausedDiag.sessions[0];
  await run.evaluate(tab1, `document.getElementById('v').play()`);
  await sleep(1000);
  const resumedDiag = await getBgIsoDiag(run, optCtx);
  const rs = resumedDiag && resumedDiag.sessions[0];
  check('3b. Pause suspends AudioContext and frees decoded PCM; resume recovers cleanly',
    ps && ps.decodedPcmBytes === 0 && ps.acState === 'suspended' && rs && rs.acState === 'running' && rs.activeAudio === true,
    { paused: { pcm: ps?.decodedPcmBytes, acState: ps?.acState }, resumed: { acState: rs?.acState, active: rs?.activeAudio } });

  // 3c. Критический тест user muted=true при fail-open / отключении isoAudio!
  await run.evaluate(tab1, `(() => { const v = document.getElementById('v'); v.muted = true; })()`);
  await sleep(400);
  const mutedDuring = await run.evaluate(optCtx, `(async () => {
    const bg = await browser.runtime.getBackgroundPage();
    const s = [...bg.__aceIsoMgr.sessions.values()].find(x => x.activeAudio);
    return s ? { userMuted: s.userMuted, gain: +s.outGain.gain.value.toFixed(4) } : null;
  })()`);
  // Выключаем isoAudio через consent (fail-open)
  await run.evaluate(optCtx, `browser.runtime.sendMessage({ type: 'ac-consent', op: 'isoAudio', payload: { enabled: false } })`);
  await sleep(600);
  const afterDisable = await run.evaluate(tab1, 'window.__snap()');
  check('3c. User muted=true is preserved on fail-open / isoAudio disable (never unmuted!)',
    mutedDuring && mutedDuring.userMuted === true && mutedDuring.gain < 0.02 && afterDisable.nativeMuted === true && afterDisable.virtualMuted === true,
    { mutedDuring, afterDisable: { nativeMuted: afterDisable.nativeMuted, virtualMuted: afterDisable.virtualMuted } });

  // Возвращаем isoAudio и снимаем пользовательский mute (и заново выдаём webRequestBlocking через options switch)
  await run.evaluate(tab1, `(() => { const v = document.getElementById('v'); v.muted = false; v.volume = 1; v.playbackRate = 1; })()`);
  await sleep(300);
  await trustedClick(run, optCtx, '#isoAudioSw');
  await sleep(800);

  // 3d. Смена src + 2 параллельные вкладки
  await run.evaluate(tab1, `(async () => { const v = document.getElementById('v'); v.src = ${JSON.stringify(`${A_URL}/get_file/fast2/${hexSeg}/t1.mp4?rnd=501`)}; await v.play(); })()`);
  try {
    await waitFor('tab1 active after src change', async () => {
      const s = await run.evaluate(tab1, 'window.__snap()');
      return s && s.status === 'active' && s.detailReason === 'isolated_mp4_active' ? s : null;
    }, 8000);
  } catch (e) {
    const p3d = await run.evaluate(tab1, 'window.__snap()');
    const b3d = await getBgIsoDiag(run, optCtx);
    log('DIAG 3d: page=' + JSON.stringify(p3d) + ' bg=' + JSON.stringify(b3d) + ' cdnHits=' + JSON.stringify(cdnHits));
    throw e;
  }

  const tab2 = await run.open(`${A_URL}/player.html`);
  await run.evaluate(tab2, `(async () => { const v = document.getElementById('v'); v.src = ${JSON.stringify(`${A_URL}/get_file/fast/${hexSeg}/t2.mp4?rnd=502`)}; await v.play(); })()`);
  await waitFor('tab2 active concurrently', async () => {
    const s = await run.evaluate(tab2, 'window.__snap()');
    return s && s.status === 'active' && s.detailReason === 'isolated_mp4_active' ? s : null;
  }, 10000);
  const twoTabsDiag = await getBgIsoDiag(run, optCtx);
  await run.conn.cmd('browsingContext.close', { context: tab2 });
  await sleep(700);
  const afterCloseTab2 = await getBgIsoDiag(run, optCtx);
  const tab1StillOk = await run.evaluate(tab1, 'window.__snap()');
  check('3d. Src change + 2 concurrent tabs isolated & tab close cleans only closed tab',
    twoTabsDiag.sessions.filter(s => s.activeAudio).length === 2 &&
      afterCloseTab2.sessions.filter(s => s.activeAudio).length === 1 &&
      tab1StillOk.status === 'active' && tab1StillOk.nativeMuted === true,
    { twoActive: twoTabsDiag.sessions.length, afterClose: afterCloseTab2.sessions.length, tab1Status: tab1StillOk.status });

  // ==================== 4. БЕЗОПАСНОСТЬ: DRM, SCOPE, WATCHDOG, PERM REVOKE ====================
  log('--- 4. Security: DRM pssh rejection, unallowed scope, watchdog fail-open, permission revoke ---');
  // 4a. Watchdog fail-open при заморозке heartbeat (без единого сообщения от background!)
  const wdStart = Date.now();
  await run.evaluate(optCtx, `(async () => {
    const bg = await browser.runtime.getBackgroundPage();
    for (const s of bg.__aceIsoMgr.sessions.values()) {
      bg.clearInterval(s.hbTimer);
      s.hbTimer = 0;
    }
  })()`);
  const afterWd = await waitFor('watchdog restores nativeMuted=false', async () => {
    const s = await run.evaluate(tab1, 'window.__snap()');
    return s && s.nativeMuted === false ? s : null;
  }, 4500, 150).catch(async () => run.evaluate(tab1, 'window.__snap()'));
  const wdMs = Date.now() - wdStart;
  check('4a. Independent watchdog restores nativeMuted=false if background stops heartbeating',
    afterWd.nativeMuted === false && afterWd.virtualMuted === false,
    { nativeMuted: afterWd.nativeMuted, virtualMuted: afterWd.virtualMuted, status: afterWd.status, recoveryMs: wdMs });

  // 4b. DRM (pssh box) -> encrypted:true, fail-open, native audio untouched
  await run.evaluate(tab1, `(async () => { const v = document.getElementById('v'); v.src = ${JSON.stringify(`${A_URL}/get_file/drm/${hexSeg}/drm.mp4?rnd=601`)}; await v.play(); })()`);
  await sleep(1800);
  const drmSnap = await run.evaluate(tab1, 'window.__snap()');
  const drmBg = await getBgIsoDiag(run, optCtx);
  const drmSess = drmBg && drmBg.sessions.find(s => s.encrypted);
  check('4b. DRM MP4 (pssh) rejected with encrypted=true and native playback untouched',
    !!drmSess && drmSess.encrypted === true && drmSess.activeAudio === false && drmSnap.nativeMuted === false,
    { encrypted: drmSess?.encrypted, failReason: drmSess?.failReason, nativeMuted: drmSnap.nativeMuted });

  // 4c. Неразрешённый origin (127.0.0.3) -> 0 отфильтрованных запросов
  const reqsBeforeExcl = (await getBgIsoDiag(run, optCtx)).sessions.reduce((a, s) => a + s.requestsFiltered, 0);
  const tabExcl = await run.open(`${EXCL_URL}/player.html`);
  await run.evaluate(tabExcl, `(async () => { const v = document.getElementById('v'); v.src = ${JSON.stringify(`${B_URL}/cdn-excl/tone.mp4`)}; await v.play(); })()`);
  await sleep(1200);
  const exclBg = await getBgIsoDiag(run, optCtx);
  const reqsAfterExcl = exclBg.sessions.reduce((a, s) => a + s.requestsFiltered, 0);
  const exclSnap = await run.evaluate(tabExcl, 'window.__snap()');
  await run.conn.cmd('browsingContext.close', { context: tabExcl });
  check('4c. Unallowed origin gets 0 filtered requests and untouched native playback',
    cdnHits.excl >= 1 && reqsAfterExcl === reqsBeforeExcl && exclSnap.nativeMuted === false && exclSnap.status === null,
    { cdnExclHits: cdnHits.excl, reqsDelta: reqsAfterExcl - reqsBeforeExcl, exclStatus: exclSnap.status });

  // 4d. Отзыв webRequestBlocking -> немедленный stop & fail-open
  await run.evaluate(tab1, `(async () => { const v = document.getElementById('v'); v.src = ${JSON.stringify(`${A_URL}/get_file/fast/${hexSeg}/rev.mp4?rnd=604`)}; await v.play(); })()`);
  await waitFor('active before perm revoke', async () => {
    const s = await run.evaluate(tab1, 'window.__snap()');
    return s && s.status === 'active' && s.nativeMuted === true ? s : null;
  }, 10000);
  await run.evaluate(optCtx, `browser.permissions.remove({ permissions: ['webRequest', 'webRequestBlocking'] })`);
  await sleep(900);
  const afterRevokeBg = await getBgIsoDiag(run, optCtx);
  const afterRevokePage = await run.evaluate(tab1, 'window.__snap()');
  check('4d. Revoking webRequestBlocking immediately stops listeners and restores native audio',
    afterRevokeBg.active === false && afterRevokeBg.hooked === false && afterRevokePage.nativeMuted === false,
    { bgActive: afterRevokeBg.active, bgHooked: afterRevokeBg.hooked, nativeMuted: afterRevokePage.nativeMuted });

  // ==================== 5. ALREADY-CACHED MEDIA (БЕЗ ПРИНУДИТЕЛЬНОЙ ПЕРЕЗАГРУЗКИ) ====================
  log('--- 5. Already-cached media: enabling isoAudio must NOT force a redownload ---');
  // Сначала убедимся, что isoAudio выключен
  await run.evaluate(optCtx, `browser.runtime.sendMessage({ type: 'ac-consent', op: 'isoAudio', payload: { enabled: false } })`);
  await sleep(400);
  await run.evaluate(tab1, `(async () => { const v = document.getElementById('v'); v.src = ${JSON.stringify(`${A_URL}/get_file/cached/cached.mp4`)}; await v.play(); })()`);
  await waitFor('cached media nosignal', async () => {
    const s = await run.evaluate(tab1, 'window.__snap()');
    return s && s.status === 'nosignal' ? s : null;
  }, 8000);
  const cachedHitsBefore = cdnHits.cached;
  // Включаем isoAudio через кнопку попапа на уже закэшированном медиа
  await sleep(500);
  await trustedClick(run, popCtx, '#isoEnableBtn');
  await sleep(1400);
  const cachedHitsAfter = cdnHits.cached;
  const cachedNote = await run.evaluate(popCtx, 'document.getElementById("netDiagNote")?.textContent || ""');
  check('5. Already-cached media triggers 0 forced redownloads and shows honest cached hint',
    cachedHitsAfter === cachedHitsBefore && cachedNote.length > 10,
    { hitsBefore: cachedHitsBefore, hitsAfter: cachedHitsAfter, note: cachedNote });

  // ==================== 6. РЕГРЕССИЯ AUTO-CORS (ПРИОРИТЕТ captureStream) ====================
  log('--- 6. Auto-CORS regression (captureStream priority over isoAudio) ---');
  await run.evaluate(optCtx, `browser.runtime.sendMessage({ type: 'ac-consent', op: 'autoCorsGlobal', payload: { enabled: true } })`);
  await sleep(400);
  // Для Auto-CORS странице нужен пользовательский жест (т.к. block_webaudio=true) — делаем trustedClick по видео!
  const tabAuto = await run.open(`${A_URL}/player.html`);
  await run.evaluate(tabAuto, `(() => { const v = document.getElementById('v'); v.src = ${JSON.stringify(`${A_URL}/get_file/autocors/tone.mp4`)}; })()`);
  await trustedClick(run, tabAuto, '#v');
  await run.evaluate(tabAuto, `document.getElementById('v').play().catch(() => {})`);
  const stAuto = await waitFor('Auto-CORS active via native captureStream', async () => {
    const s = await run.evaluate(tabAuto, 'window.__snap()');
    return s && s.status === 'active' ? s : null;
  }, 10000);
  check('6. Auto-CORS (302 + HEAD 405 -> GET 206 ACAO) keeps native captureStream priority over isoAudio',
    stAuto.status === 'active' && stAuto.detailReason !== 'isolated_mp4_active' && stAuto.diag?.isoActive === 0 && stAuto.crossOrigin === 'anonymous',
    { status: stAuto.status, detailReason: stAuto.detailReason, isoActive: stAuto.diag?.isoActive, crossOrigin: stAuto.crossOrigin });

  await run.conn.cmd('browsingContext.close', { context: tabAuto });
} finally {
  clearTimeout(hardTimer);
  if (srvA) try { srvA.close(); } catch {}
  if (srvB) try { srvB.close(); } catch {}
  if (srvExcl) try { srvExcl.close(); } catch {}
  if (run) await run.close();
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2));
  log(`Saved report: ${OUT} (failed=${failed})`);
}

process.exit(failed ? 1 : 0);
