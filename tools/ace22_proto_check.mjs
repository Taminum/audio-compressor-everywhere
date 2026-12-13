/* Изолированная лабораторная проверка прототипа ACE 2.2 (webRequest + captureStream).
 * Firefox 162+, mock cubeb, БЕЗ ЗВУКА.
 *
 * Проверяет:
 *   P1: внешний MP4 без ACAO (/media/tone.mp4) → реальный PCM и компрессия;
 *   P2: 206 Range (/range/tone.mp4) + seek → сжатие;
 *   P3: 302 без ACAO (/redir-range/tone.mp4 → B /range/tone.mp4) → сжатие;
 *   P4a: кэш no-cors до включения перехвата → поведение при последующем crossorigin=anonymous;
 *   P4b: риск загрязнения кэша (cache poisoning) после отключения/удаления прототипа (с Cache-Control и с no-store);
 *   P5: изоляция fetch/XHR (types:['media']) и отказ на private / Set-Cookie.
 *
 * Запуск: node tools/ace22_proto_check.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { launch, proveIsolation, extensionUuid, flushLog as log, killOwnFirefox } from './ace2_lib.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PROTO_DIR = path.join(ROOT, 'research', 'ace22-cors-proto');
const OUT = path.join(ROOT, 'reports', 'ace22-proto.json');
const PORT = 9454;
const A = 'http://127.0.0.1';
const B = 'http://127.0.0.2';

const out = { date: new Date().toISOString(), checks: [], findings: {} };
let failed = 0;
function check(name, ok, detail) {
  out.checks.push({ name, ok: !!ok, detail });
  log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail !== undefined ? ' — ' + JSON.stringify(detail).slice(0, 260) : ''}`);
  if (!ok) failed++;
}

async function runCompProbe(run, ctx, src, { crossOrigin = 'anonymous', seekTo = null, ms = 4000 } = {}) {
  const prep = await run.evaluate(
    ctx,
    `new Promise(resolve => {
      const v = document.createElement('video');
      v.loop = true;
      v.playsInline = true;
      if (${JSON.stringify(crossOrigin)}) v.crossOrigin = ${JSON.stringify(crossOrigin)};
      v.src = ${JSON.stringify(src)};
      document.body.innerHTML = '';
      document.body.appendChild(v);
      let done = false;
      const finish = info => { if (!done) { done = true; resolve(info); } };
      v.addEventListener('error', () => finish({ error: v.error ? v.error.code : 'err' }), { once: true });
      v.addEventListener('playing', async () => {
        try {
          if (${JSON.stringify(seekTo)} !== null) {
            v.currentTime = ${JSON.stringify(seekTo)};
            await new Promise(r => setTimeout(r, 250));
          }
          const ac = new AudioContext({ latencyHint: 'playback' });
          await ac.resume();
          const stream = v.captureStream();
          const srcNode = ac.createMediaStreamSource(stream);
          const inAn = ac.createAnalyser(); inAn.fftSize = 1024;
          const comp = ac.createDynamicsCompressor();
          comp.threshold.value = -50; comp.knee.value = 40; comp.ratio.value = 12; comp.attack.value = 0; comp.release.value = 0.25;
          const outAn = ac.createAnalyser(); outAn.fftSize = 1024;
          const gain0 = ac.createGain(); gain0.gain.value = 0;
          srcNode.connect(inAn);
          srcNode.connect(comp);
          comp.connect(outAn);
          comp.connect(gain0);
          gain0.connect(ac.destination);
          v.muted = true; // в изолированном профиле проверяем только цифровой PCM
          const bufIn = new Float32Array(1024);
          const bufOut = new Float32Array(1024);
          const peak = an => { an.getFloatTimeDomainData(an === inAn ? bufIn : bufOut); const b = an === inAn ? bufIn : bufOut; let p = 0; for (let i = 0; i < b.length; i++) { const a = Math.abs(b[i]); if (a > p) p = a; } return p; };
          const samples = [];
          const iv = setInterval(() => samples.push({ t: performance.now(), i: peak(inAn), o: peak(outAn) }), 10);
          setTimeout(async () => {
            clearInterval(iv);
            const tNow = v.currentTime;
            try { await ac.close(); } catch {}
            const db = x => (x <= 0 ? -120 : +(20 * Math.log10(x)).toFixed(2));
            const med = a => { const s = [...a].sort((x, y) => x - y); return s.length ? s[s.length >> 1] : NaN; };
            const loud = [], quiet = [];
            let mode = null, since = 0;
            for (const s of samples) {
              const m = s.i > 0.25 ? 'loud' : s.i < 0.1 ? 'quiet' : null;
              if (m !== mode) { mode = m; since = s.t; }
              if (!m || s.t - since < 350) continue;
              (m === 'loud' ? loud : quiet).push(s);
            }
            const inL = db(med(loud.map(x => x.i))), inQ = db(med(quiet.map(x => x.i)));
            const outL = db(med(loud.map(x => x.o))), outQ = db(med(quiet.map(x => x.o)));
            finish({
              error: null, t: +tNow.toFixed(2),
              maxIn: +Math.max(...samples.map(s => s.i)).toFixed(4),
              maxOut: +Math.max(...samples.map(s => s.o)).toFixed(4),
              inLoud: inL, inQuiet: inQ, outLoud: outL, outQuiet: outQ,
              inRange: +(inL - inQ).toFixed(2), outRange: +(outL - outQ).toFixed(2),
              nLoud: loud.length, nQuiet: quiet.length,
            });
          }, ${ms});
        } catch (e) {
          finish({ error: String(e) });
        }
      }, { once: true });
      v.play().catch(e => finish({ error: String(e) }));
    })`,
  );
  return prep;
}

let run = null;
let stand = null;
const watchdog = setTimeout(() => {
  log('HARD TIMEOUT');
  if (stand) stand.kill();
  if (run) { killOwnFirefox(run.profile); try { run.proc.kill(); } catch {} }
  process.exit(2);
}, 180000);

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

  const inst = await run.conn.cmd('webExtension.install', { extensionData: { type: 'path', path: PROTO_DIR } });
  const extId = inst.extension;
  const info = await extensionUuid(run, iso.ctx, extId);
  // В прототипе нет UI-страницы, поэтому откроем фоновую страницу или dummy-страницу расширения?
  // В MV2 у persistent background есть свой контекст, но проще общаться через manifest URL или chrome privileged?
  // В MV2 можно открыть manifest.json как moz-extension://<uuid>/manifest.json — у него полные права расширения и доступ к getBackgroundPage()!
  const bgCtx = await run.open(`moz-extension://${info.uuid}/manifest.json`);
  const ctl = expr => run.evaluate(bgCtx, `browser.extension.getBackgroundPage().__protoCtl.${expr}`);

  /* P1: Direct MP4 without ACAO */
  const p = await run.open(`${A}/embed.html`);
  await run.conn.cmd('browsingContext.activate', { context: p });
  const r1 = await runCompProbe(run, p, `${B}/media/tone.mp4?p1=1`, { crossOrigin: 'anonymous' });
  const logs1 = await ctl('getLogs()');
  await ctl('clearLogs()');
  check('P1 direct MP4 without ACAO: compressed via webRequest+captureStream', !r1.error && r1.maxIn > 0.2 && r1.inRange > 15 && r1.outRange <= 8, { r1, logs1 });

  /* P2: 206 Range + seek */
  const r2 = await runCompProbe(run, p, `${B}/range/tone.mp4?p2=1`, { crossOrigin: 'anonymous', seekTo: 1.2 });
  const logs2 = await ctl('getLogs()');
  await ctl('clearLogs()');
  const has206 = logs2.some(l => l.status === 206 && l.modified);
  check('P2 206 Range + seek without ACAO: compressed and 206 modified', !r2.error && has206 && r2.inRange > 15 && r2.outRange <= 8, { r2, logs2 });

  /* P3: 302 redirect without ACAO */
  const r3 = await runCompProbe(run, p, `${A}/redir-range/tone.mp4?p3=1`, { crossOrigin: 'anonymous' });
  const logs3 = await ctl('getLogs()');
  await ctl('clearLogs()');
  check('P3 302 redirect without ACAO: compressed', !r3.error && r3.inRange > 15 && r3.outRange <= 8, { r3, logs3 });

  /* P4a: no-cors cached BEFORE enabling rewrite */
  await ctl('setState({ enabled: false })');
  const r4pre = await run.evaluate(p, `new Promise(res => {
    const v = document.createElement('video');
    v.src = '${B}/cache/tone.mp4?p4a=1';
    document.body.innerHTML = ''; document.body.appendChild(v);
    v.addEventListener('canplay', () => res({ ok: true }), { once: true });
    v.addEventListener('error', () => res({ err: v.error?.code }), { once: true });
    v.load();
  })`);
  await ctl('setState({ enabled: true })');
  await ctl('clearLogs()');
  const r4a = await runCompProbe(run, p, `${B}/cache/tone.mp4?p4a=1`, { crossOrigin: 'anonymous', ms: 2500 });
  const logs4a = await ctl('getLogs()');
  await ctl('clearLogs()');
  out.findings.p4a_nocors_cached_then_cors = { r4pre, r4a, logs4a };
  log('INFO P4a (no-cors cached → CORS reload): ' + JSON.stringify(out.findings.p4a_nocors_cached_then_cors));

  /* P4b: Cache poisoning AFTER disabling (check same tab AND fresh tab + uninstall) */
  for (const noStore of [false, true]) {
    const key = noStore ? 'poison_nostore' : 'poison_default';
    await ctl(`setState({ enabled: true, bypassCacheHeader: ${noStore} })`);
    const rLoad = await runCompProbe(run, p, `${B}/cache/tone.mp4?k=${key}`, { crossOrigin: 'anonymous', ms: 1800 });
    await ctl('setState({ enabled: false })');
    const pFresh = await run.open(`${A}/embed.html`);
    await run.conn.cmd('browsingContext.activate', { context: pFresh });
    const afterFetchFresh = await run.evaluate(pFresh, `(async () => {
      try {
        const res = await fetch('${B}/cache/tone.mp4?k=${key}', { mode: 'cors', credentials: 'omit' });
        return { leakedToFetch: true, status: res.status, acao: res.headers.get('access-control-allow-origin') };
      } catch (e) {
        return { leakedToFetch: false, err: String(e) };
      }
    })()`);
    const afterVideoSameTab = await runCompProbe(run, p, `${B}/cache/tone.mp4?k=${key}`, { crossOrigin: 'anonymous', ms: 1500 });
    const afterVideoFreshTab = await runCompProbe(run, pFresh, `${B}/cache/tone.mp4?k=${key}`, { crossOrigin: 'anonymous', ms: 1500 });
    await run.conn.cmd('browsingContext.close', { context: pFresh }).catch(() => {});
    await run.conn.cmd('browsingContext.activate', { context: p });
    out.findings[`p4b_${key}`] = {
      rLoadOk: !rLoad.error && rLoad.maxIn > 0.2,
      afterFetchFresh,
      afterVideoSameTab,
      afterVideoFreshTab,
    };
    log(`INFO P4b (${key}): ` + JSON.stringify(out.findings[`p4b_${key}`]));
  }
  await ctl('setState({ enabled: true, bypassCacheHeader: false })');
  await ctl('clearLogs()');

  /* P5: Isolation — fetch/XHR, Cache-Control: private, Set-Cookie */
  const fetchBlocked = await run.evaluate(p, `(async () => {
    try { await fetch('${B}/media/tone.mp4', { mode: 'cors' }); return { blocked: false }; }
    catch (e) { return { blocked: true, err: String(e) }; }
  })()`);
  const privSkip = await runCompProbe(run, p, `${B}/private/tone.mp4?p5=1`, { crossOrigin: 'anonymous', ms: 1500 });
  const cookieSkip = await runCompProbe(run, p, `${B}/setcookie/tone.mp4?p5=1`, { crossOrigin: 'anonymous', ms: 1500 });
  const logs5 = await ctl('getLogs()');
  check('P5a fetch/XHR untouched by types:[media]', fetchBlocked.blocked === true, fetchBlocked);
  check('P5b Cache-Control: private skipped', !!privSkip.error && logs5.some(l => l.skip === 'private-or-set-cookie'), { privSkip, logs5 });
  check('P5c Set-Cookie skipped', !!cookieSkip.error && logs5.filter(l => l.skip === 'private-or-set-cookie').length >= 2, { cookieSkip, logs5 });

  await run.conn.cmd('webExtension.uninstall', { extension: extId });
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
}
process.exit(failed ? 1 : 0);
