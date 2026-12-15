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

function acApplyLimiter(dsp, e, immediate) {
  const on = !!(e && e.limiter && e.limiter.enabled);
  const ceiling = e && e.limiter ? e.limiter.ceiling : -1;
  const key = on ? `on:${ceiling}` : 'off';
  if (dsp.limiterKey === key) return;
  dsp.limiterKey = key;
  if (on) {
    dsp.shaper.curve = acLimiterCurve(ceiling);
  }
  if (dsp.dryGain && dsp.wetGain) {
    acSetAudioParam(dsp.dryGain.gain, on ? 0 : 1, dsp.ctx, immediate);
    acSetAudioParam(dsp.wetGain.gain, on ? 1 : 0, dsp.ctx, immediate);
  } else {
    dsp.shaper.curve = on ? acLimiterCurve(ceiling) : AC_LINEAR_CURVE;
  }
}

/* Плавная запись AudioParam без накопления старых automation-событий.
 * При первом применении (immediate=true) выставляется мгновенно без разгона,
 * при живых правках и смене пресета/A-B — сглаживается (15 ms time constant). */
const AC_PARAM_SMOOTH_TAU = 0.015;

function acSetAudioParam(param, value, ctx, immediate) {
  if (!param) return;
  if (!ctx || !Number.isFinite(ctx.currentTime) || typeof param.setTargetAtTime !== 'function') {
    param.value = value;
    return;
  }
  const now = ctx.currentTime;
  if (immediate) {
    try {
      if (typeof param.cancelScheduledValues === 'function') param.cancelScheduledValues(now);
      if (typeof param.setValueAtTime === 'function') param.setValueAtTime(value, now);
      else param.value = value;
    } catch {
      param.value = value;
    }
    return;
  }
  try {
    if (typeof param.cancelAndHoldAtTime === 'function') {
      param.cancelAndHoldAtTime(now);
    } else if (typeof param.cancelScheduledValues === 'function') {
      param.cancelScheduledValues(now);
      if (typeof param.setValueAtTime === 'function') param.setValueAtTime(param.value, now);
    }
    param.setTargetAtTime(value, now, AC_PARAM_SMOOTH_TAU);
  } catch {
    param.value = value;
  }
}

/* Создать цепь в контексте ctx.
 * Параллельный dry/wet crossfade вокруг WaveShaperNode обеспечивает плавное
 * включение и выключение мягкого лимитера без щелчка при смене кривой. */
function acCreateDsp(ctx) {
  const comp = ctx.createDynamicsCompressor();
  const gain = ctx.createGain();
  const shaper = ctx.createWaveShaper();
  const dryGain = ctx.createGain();
  const wetGain = ctx.createGain();
  const outMix = ctx.createGain();
  shaper.curve = AC_LINEAR_CURVE;
  dryGain.gain.value = 1;
  wetGain.gain.value = 0;
  comp.connect(gain);
  gain.connect(dryGain);
  gain.connect(shaper);
  shaper.connect(wetGain);
  dryGain.connect(outMix);
  wetGain.connect(outMix);
  return { ctx, input: comp, comp, gain, shaper, dryGain, wetGain, output: outMix, limiterKey: null, initialized: false };
}

/* Применить эффективные настройки e к цепи dsp. bypass = прозрачные
 * параметры: ничего не жмём, не усиливаем, не ограничиваем. */
function acApplyDsp(dsp, e, bypass, opts) {
  const immediate = !dsp.initialized || !!(opts && opts.immediate);
  dsp.initialized = true;
  const ctx = dsp.ctx;
  if (!bypass) {
    acSetAudioParam(dsp.comp.threshold, e.threshold, ctx, immediate);
    acSetAudioParam(dsp.comp.knee, e.knee, ctx, immediate);
    acSetAudioParam(dsp.comp.ratio, e.ratio, ctx, immediate);
    acSetAudioParam(dsp.comp.attack, e.attack, ctx, immediate);
    acSetAudioParam(dsp.comp.release, e.release, ctx, immediate);
    acSetAudioParam(dsp.gain.gain, acDbToGain(e.makeupGain || 0), ctx, immediate);
    acApplyLimiter(dsp, e, immediate);
  } else {
    acSetAudioParam(dsp.comp.threshold, 0, ctx, immediate);
    acSetAudioParam(dsp.comp.knee, 0, ctx, immediate);
    acSetAudioParam(dsp.comp.ratio, 1, ctx, immediate);
    acSetAudioParam(dsp.comp.attack, 0.003, ctx, immediate);
    acSetAudioParam(dsp.comp.release, 0.25, ctx, immediate);
    acSetAudioParam(dsp.gain.gain, 1, ctx, immediate);
    acApplyLimiter(dsp, null, immediate);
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
