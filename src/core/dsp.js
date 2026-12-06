/* ===== CORE: общий DSP-граф =====
 * Фрагмент без своей IIFE. Одна и та же цепь для любого бэкенда захвата
 * (element-hook в Chromium/userscript, captureStream в Firefox) — чтобы
 * компрессор, make-up и лимитер не дублировались между движками:
 *   input → DynamicsCompressorNode → GainNode (make-up) → WaveShaperNode (лимитер) → output
 * Узлы не подключены к destination: куда идёт output, решает бэкенд.
 */

/* Лимитер: мягкое ограничение через WaveShaper. Наклон 1 у нуля (тихий звук
 * не меняется), выше потолка — плавная сатурация, |выход| ≤ потолок.
 * Это НЕ brickwall/true-peak лимитер (ТЗ §3): без look-ahead короткие
 * транзиенты смягчаются сатурацией, а не отсекаются. Честно подписано в UI. */
const AC_LINEAR_CURVE = (() => {
  const n = 4096;
  const c = new Float32Array(n);
  for (let i = 0; i < n; i++) c[i] = (i / (n - 1)) * 2 - 1;
  return c;
})();

function acLimiterCurve(ceilingDb) {
  const n = 4096;
  const curve = new Float32Array(n);
  const l = Math.pow(10, ceilingDb / 20); // потолок в линейной шкале (−1 дБ ≈ 0.891)
  for (let i = 0; i < n; i++) {
    const x = (i / (n - 1)) * 2 - 1;
    curve[i] = l * Math.tanh(x / l);
  }
  return curve;
}

function acApplyLimiter(dsp, e) {
  const on = !!(e && e.limiter && e.limiter.enabled);
  const ceiling = e && e.limiter ? e.limiter.ceiling : -1;
  const key = on ? `on:${ceiling}` : 'off';
  if (dsp.limiterKey === key) return;
  dsp.limiterKey = key;
  dsp.shaper.curve = on ? acLimiterCurve(ceiling) : AC_LINEAR_CURVE;
}

/* Создать цепь в контексте ctx. */
function acCreateDsp(ctx) {
  const comp = ctx.createDynamicsCompressor();
  const gain = ctx.createGain();
  const shaper = ctx.createWaveShaper();
  shaper.curve = AC_LINEAR_CURVE;
  comp.connect(gain);
  gain.connect(shaper);
  return { input: comp, comp, gain, shaper, output: shaper, limiterKey: null };
}

/* Применить эффективные настройки e к цепи dsp. bypass = прозрачные
 * параметры: ничего не жмём, не усиливаем, не ограничиваем. */
function acApplyDsp(dsp, e, bypass) {
  if (!bypass) {
    dsp.comp.threshold.value = e.threshold;
    dsp.comp.knee.value = e.knee;
    dsp.comp.ratio.value = e.ratio;
    dsp.comp.attack.value = e.attack;
    dsp.comp.release.value = e.release;
    dsp.gain.gain.value = acDbToGain(e.makeupGain || 0);
    acApplyLimiter(dsp, e);
  } else {
    dsp.comp.threshold.value = 0;
    dsp.comp.knee.value = 0;
    dsp.comp.ratio.value = 1;
    dsp.comp.attack.value = 0.003;
    dsp.comp.release.value = 0.25;
    dsp.gain.gain.value = 1;
    acApplyLimiter(dsp, null);
  }
}

/* --- метринг (общие примитивы): пик буфера и перевод в дБ с полом −60 --- */
const AC_METER_FLOOR = -60;

function acPeak(buf) {
  let p = 0;
  for (let i = 0; i < buf.length; i++) {
    const a = Math.abs(buf[i]);
    if (a > p) p = a;
  }
  return p;
}

function acToDb(v) {
  if (v <= 0) return AC_METER_FLOOR;
  return Math.max(AC_METER_FLOOR, Math.min(0, 20 * Math.log10(v)));
}
