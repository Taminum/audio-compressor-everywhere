/* Эксперимент: не мешает ли captureStream() воспроизведению чужего медиа.
 *
 * В приёмке (S3) позиция видео на чужом MP4 без CORS останавливалась в момент
 * захвата. Здесь шесть одинаковых элементов в одной странице, каждый — свой
 * случай; позиция пишется каждые 500 мс. Захват (если есть) — на 3-й секунде.
 *
 *   v1 чужой MP4 без CORS, без захвата            — контроль: должно играть
 *   v2 чужой MP4 без CORS + захват                 — треки не трогаем
 *   v3 чужой MP4 без CORS + захват + стоп видео    — как делает движок ACE
 *   v4 чужой MP4 с CORS  + захват + стоп видео
 *   v5 свой MP4          + захват + стоп видео
 *   v6 свой URL → 302 → чужой без CORS + захват + стоп видео
 *
 * Беззвучно: браузер запускается на mock-бэкенде cubeb, изоляция доказывается
 * до первого play() (tools/ace2_lib.mjs → proveIsolation), иначе стоп.
 *
 *   node tools/ace2_capture_stall.mjs   # отчёт reports/ace2-capture-stall.json
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { launch, proveIsolation, flushLog as log, killOwnFirefox } from './ace2_lib.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'reports', 'ace2-capture-stall.json');
const A = 'http://127.0.0.1';
const B = 'http://127.0.0.2';
const CAPTURE_AT = 3000; // мс от загрузки
const TOTAL = 16000; // мс наблюдения

const CASES = [
  ['v1 foreign no-CORS, no capture', `${B}/media/tone.mp4`, null, false],
  ['v2 foreign no-CORS + capture', `${B}/media/tone.mp4`, null, true, false],
  ['v3 foreign no-CORS + capture + stop video', `${B}/media/tone.mp4`, null, true, true],
  ['v4 foreign CORS + capture + stop video', `${B}/cors/tone.mp4`, 'anonymous', true, true],
  ['v5 same-origin + capture + stop video', `/media/tone.mp4`, null, true, true],
  ['v6 same-origin URL → 302 → foreign no-CORS + capture + stop video', `/redir/tone.mp4`, null, true, true],
];

const PAGE = `<!doctype html><meta charset="utf-8"><title>capture stall</title><body>
<script>
  const CASES = ${JSON.stringify(CASES.map(c => ({ src: c[1], co: c[2], capture: !!c[3], stopVideo: !!c[4] })))};
  window.r = { log: [], info: [] };
  const els = CASES.map((c, i) => {
    const v = document.createElement('video');
    v.loop = true; v.muted = false;
    if (c.co) v.crossOrigin = c.co;
    v.src = c.src;
    document.body.appendChild(v);
    v.play().catch(e => { window.r.info[i] = { playErr: String(e) }; });
    return v;
  });
  const peakBuf = new Float32Array(1024);
  const peaks = CASES.map(() => null);
  setTimeout(() => {
    CASES.forEach((c, i) => {
      if (!c.capture) return;
      try {
        const s = els[i].captureStream(); // стандартный API, как в движке
        if (c.stopVideo) for (const t of s.getVideoTracks()) t.stop();
        const ac = new AudioContext();
        const an = ac.createAnalyser();
        ac.createMediaStreamSource(s).connect(an);
        peaks[i] = an;
        window.r.info[i] = { tracks: s.getTracks().map(t => t.kind), state: els[i].readyState };
      } catch (e) { window.r.info[i] = { captureErr: String(e) }; }
    });
  }, ${CAPTURE_AT});
  setInterval(() => {
    window.r.log.push({ t: Math.round(performance.now()), p: els.map(v => +v.currentTime.toFixed(2)), k: peaks.map(an => {
      if (!an) return null;
      an.getFloatTimeDomainData(peakBuf);
      let p = 0; for (let j = 0; j < peakBuf.length; j++) p = Math.max(p, Math.abs(peakBuf[j]));
      return +p.toFixed(4);
    }) });
  }, 500);
</script></body>`;

let run = null;
let stand = null;
const out = { date: new Date().toISOString(), cases: [] };

async function main() {
  stand = spawn('python', ['-I', path.join(ROOT, 'tools', 'ace2_stand.py')], { stdio: 'ignore' });
  let up = false;
  for (let i = 0; i < 15 && !up; i++) {
    await sleep(400);
    try {
      up = (await fetch(A + '/embed.html')).ok;
    } catch {}
  }
  if (!up) throw new Error('стенд не поднялся');
  run = await launch({ port: 9456 });

  /* --- изоляция: ДО любого воспроизведения --- */
  const iso = await proveIsolation(run);
  out.isolation = { ok: iso.ok, fakeInputSeen: iso.proof.fakeInputSeen, fakeOutputSeen: iso.proof.fakeOutputSeen, webAudio: iso.proof.webAudio };
  if (!iso.ok) throw new Error('изоляция не доказана — воспроизведение запрещено');

  // относительные адреса и http-происхождение нужны настоящие: открываем заглушку
  // стенда и переписываем её документ (document.open/write) в тот же origin
  const page = await run.open(`${A}/embed.html`);
  await run.evaluate(page, `document.open(); document.write(${JSON.stringify(PAGE)}); document.close(); 1`);
  await sleep(TOTAL + 1500);
  const r = await run.evaluate(page, 'window.r');

  const at = (log, ms) => log.reduce((best, s) => (Math.abs(s.t - ms) < Math.abs(best.t - ms) ? s : best), log[0]);
  for (let i = 0; i < CASES.length; i++) {
    const before = at(r.log, CAPTURE_AT - 400);
    const after = at(r.log, TOTAL);
    const mid = at(r.log, (CAPTURE_AT + TOTAL) / 2);
    let capturePeak = 0;
    for (const s of r.log) if (s.k && s.k[i]) capturePeak = Math.max(capturePeak, s.k[i]);
    out.cases.push({
      name: CASES[0] && CASES[i][0],
      positionBefore: before.p[i],
      positionMid: mid.p[i],
      positionAfter: after.p[i],
      advancedMs: after.t - before.t,
      // сколько реально проиграно: сумма приростов позиции между соседними замерами
      // (круг — 9 с; замеры каждые 0,5 с, поэтому неоднозначности нет)
      played: +r.log
        .filter((s, j, a) => s.t > before.t && s.t <= after.t && a[j - 1])
        .map((s, j, a) => Math.max(0, s.p[i] - r.log[r.log.indexOf(s) - 1].p[i]))
        .reduce((x, y) => x + y, 0)
        .toFixed(2),
      capturePeak,
      info: r.info[i],
    });
  }
  out.raw = r.log.filter((_, i) => i % 4 === 0).map(s => ({ t: s.t, p: s.p }));
}

const watchdog = setTimeout(() => {
  log('HARD TIMEOUT');
  if (stand) stand.kill();
  if (run) {
    killOwnFirefox(run.profile);
    try {
      run.proc.kill();
    } catch {}
  }
  process.exit(2);
}, 120000);

try {
  await main();
  out.verdict = 'done';
} catch (e) {
  out.verdict = 'error';
  out.error = String((e && e.message) || e);
} finally {
  clearTimeout(watchdog);
  if (run) await run.close();
  if (stand) stand.kill();
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2) + String.fromCharCode(10));
  log(`итог: ${out.verdict} → ${path.relative(ROOT, OUT)}`);
  process.exit(out.verdict === 'done' ? 0 : 1);
}
