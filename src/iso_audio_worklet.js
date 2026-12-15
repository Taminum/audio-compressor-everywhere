/*
 * Audio Compressor Everywhere — Isolated MP4 AudioWorklet Processor.
 *
 * Непрерывный потоковый рендерер на фиксированном кольцевом буфере (<= 1.25 МБ PCM)
 * с 4-точечной кубической интерполяцией Hermite (Catmull-Rom), плавным PLL-подруливанием
 * частоты (без gap/overlap-щелчков) и мягкими 5-мс переходами (fade-in/fade-out) при
 * старте, паузе, перемотке и underrun.
 *
 * ACE 2.6: Опциональное локальное шумоподавление речи RNNoise WASM (OFF по умолчанию).
 * - При voiceDenoise === false: нулевой расход модели (0 B активного WASM instance heap, 0 задержки, 0 CPU).
 * - При voiceDenoise === true: ленивое инстанцирование WebAssembly.Module, всегда 48 кГц
 *   домен (с Hermite-преобразованием без смены sampleRate AudioContext), два независимых
 *   состояния L/R (в true mono обрабатывается только один канал; оба слота кучи создаются при активации для мгновенного переключения), 10 мс фазово-синхронный crossfade за счёт lookahead
 *   в текущем кольцевом буфере (0 мс добавочной A/V задержки), и fail-open в bypass на ошибке.
 */

const RING_CAPACITY = 163840; // ~3.41 с при 48 кГц (~1.25 МБ стерео Float32, 0 аллокаций в process())
const FADE_SAMPLES = 240; // ~5 мс при 48 кГц
const UNDERRUN_RESUME_SEC = 0.08; // минимум 80 мс запаса перед выходом из underrun

const DN_FRAME = 480; // 10 мс @ 48 кГц (фиксированный размер кадра RNNoise)
const DN_OUT_CAP = 2048; // степень двойки для быстрого кольцевого буфера денойзера
const DN_OUT_MASK = DN_OUT_CAP - 1;
const DN_FADE_SEC = 0.010; // 10 мс фазово-синхронный dry/wet кроссфейд

class AceIsoProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ringL = new Float32Array(RING_CAPACITY);
    this.ringR = new Float32Array(RING_CAPACITY);

    this.seq = 0;
    this.hasStream = false;
    this.isMono = false;
    this.srcSr = sampleRate;
    this.baseSec = 0;
    this.writeIdx = 0;
    this.readPos = 0;

    this.playing = false;
    this.playbackRate = 1;
    this.rateAdjust = 0; // целевая PLL-поправка в [-0.005, +0.005]
    this.curRateAdjust = 0; // плавно сглаженная текущая PLL-поправка

    this.fadeGain = 0;
    this.lastL = 0;
    this.lastR = 0;

    this.inUnderrun = false;
    this.underrunStartTime = 0;
    this.underruns = 0;
    this.overruns = 0;
    this.clippedSamples = 0;
    this.framesRendered = 0;
    this.quantaSinceTel = 0;

    // Состояние локального шумоподавления RNNoise (лениво; 0 ресурсов в OFF)
    this.dnWanted = false;
    this.dnFailed = false;
    this.dnFailReason = null;
    this.dnWasm = null;
    this.dnOutL = null;
    this.dnOutR = null;
    this.dnOutWrite = 0;
    this.dnOutRead = 0;
    this.dnFeedPos = 0;
    this.dnWarm = false;
    this.dnWetGain = 0;
    this.dnTailPadded = false;
    this.dnPadWriteIdx = 0;
    this.dnFrames = 0;
    this.dnCrossfades = 0;

    this.port.onmessage = ev => this.onMessage(ev.data);
  }

  onMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    switch (msg.type) {
      case 'push':
        this.onPush(msg);
        break;
      case 'sync':
        this.playing = !!msg.playing;
        if (Number.isFinite(msg.playbackRate) && msg.playbackRate > 0) {
          this.playbackRate = Math.max(0.25, Math.min(4, msg.playbackRate));
        }
        if (Number.isFinite(msg.rateAdjust)) {
          this.rateAdjust = Math.max(-0.005, Math.min(0.005, msg.rateAdjust));
        }
        if (Number.isFinite(msg.alignSec) && this.hasStream) {
          const targetPos = (msg.alignSec - this.baseSec) * this.srcSr;
          if (targetPos > this.readPos && targetPos < this.writeIdx - 64) {
            this.readPos = targetPos;
            this.fadeGain = 0;
            this.resetDenoiseStream();
          }
        }
        break;
      case 'denoise-config':
        this.onDenoiseConfig(msg);
        break;
      case 'flush':
        this.seq = Number(msg.seq) || (this.seq + 1);
        this.hasStream = false;
        this.writeIdx = 0;
        this.readPos = 0;
        this.rateAdjust = 0;
        this.curRateAdjust = 0;
        this.inUnderrun = false;
        this.underrunStartTime = 0;
        this.resetDenoiseStream();
        if (!this.dnWanted && this.dnWetGain <= 0) this.freeDenoise();
        // Не обнуляем fadeGain резко: ветка !hasStream плавно доведёт lastL/lastR до нуля за 5 мс (0 щелчков)
        this.ringL.fill(0);
        this.ringR.fill(0);
        this.sendTelemetry();
        break;
      case 'ping-telemetry':
        this.sendTelemetry();
        break;
    }
  }

  onDenoiseConfig(msg) {
    const enable = !!msg.enabled;
    if (!enable) {
      if (this.dnWanted) this.dnCrossfades++;
      this.dnWanted = false;
      this.dnFailed = false;
      this.dnFailReason = null;
      if (this.dnWetGain <= 0 || !this.playing || !this.hasStream) {
        this.freeDenoise();
      }
      this.sendTelemetry();
      return;
    }

    if (!this.dnWanted) this.dnCrossfades++;
    this.dnWanted = true;
    this.dnFailed = false;
    this.dnFailReason = null;

    if (!this.dnWasm && msg.module) {
      try {
        const inst = new WebAssembly.Instance(msg.module, {});
        const ex = inst.exports;
        const fsz = typeof ex.ace_frame_size === 'function' ? ex.ace_frame_size() : 0;
        if (fsz !== DN_FRAME) throw new Error('bad_frame_size:' + fsz);
        const ptrL = ex.ace_create();
        const ptrR = ex.ace_create();
        if (!ptrL || !ptrR) {
          if (ptrL) try { ex.ace_destroy(ptrL); } catch {}
          if (ptrR) try { ex.ace_destroy(ptrR); } catch {}
          throw new Error('wasm_alloc_null');
        }
        this.dnWasm = { inst, ex, ptrL, ptrR };
        if (!this.dnOutL) this.dnOutL = new Float32Array(DN_OUT_CAP);
        if (!this.dnOutR) this.dnOutR = new Float32Array(DN_OUT_CAP);
        this.resetDenoiseStream();
      } catch (e) {
        this.freeDenoise();
        this.dnWanted = false;
        this.dnFailed = true;
        this.dnFailReason = String((e && e.message) || e);
      }
    } else if (this.dnWasm) {
      this.dnWarm = false;
    }
    this.sendTelemetry();
  }

  resetDenoiseStream() {
    this.dnWarm = false;
    this.dnOutWrite = 0;
    this.dnOutRead = 0;
    this.dnFeedPos = 0;
    this.dnTailPadded = false;
    this.dnPadWriteIdx = 0;
    if (this.dnOutL) this.dnOutL.fill(0);
    if (this.dnOutR) this.dnOutR.fill(0);
    if (this.dnWasm) {
      try {
        this.dnWasm.ex.ace_reset(this.dnWasm.ptrL);
        this.dnWasm.ex.ace_reset(this.dnWasm.ptrR);
      } catch (e) {
        this.dnFailed = true;
        this.dnFailReason = String((e && e.message) || e);
        this.dnWanted = false;
        this.freeDenoise();
      }
    }
  }

  freeDenoise() {
    if (this.dnWasm) {
      try { this.dnWasm.ex.ace_destroy(this.dnWasm.ptrL); } catch {}
      try { this.dnWasm.ex.ace_destroy(this.dnWasm.ptrR); } catch {}
      this.dnWasm = null;
    }
    this.dnOutL = null;
    this.dnOutR = null;
    this.dnWarm = false;
    this.dnWetGain = 0;
    this.dnOutWrite = 0;
    this.dnOutRead = 0;
    this.dnFeedPos = 0;
    this.dnTailPadded = false;
    this.dnPadWriteIdx = 0;
  }

  onPush(msg) {
    if (msg.seq !== this.seq) return;
    const ch0 = msg.ch0;
    if (!ch0 || !ch0.length) return;
    const nextMono = !(msg.ch1 && msg.ch1.length === ch0.length);
    const ch1 = nextMono ? ch0 : msg.ch1;
    const frames = ch0.length;
    const sr = Number(msg.sr) > 0 ? Number(msg.sr) : sampleRate;

    if (nextMono !== this.isMono) {
      this.isMono = nextMono;
      if (this.dnWasm) this.dnWarm = false;
    }

    if (!this.hasStream) {
      this.srcSr = sr;
      this.baseSec = Number.isFinite(msg.tsSec) ? msg.tsSec : 0;
      this.writeIdx = 0;
      this.readPos = 0;
      this.hasStream = true;
      this.inUnderrun = false;
      this.underrunStartTime = 0;
      this.fadeGain = 0;
      this.dnWarm = false;
    } else if (sr !== this.srcSr) {
      // Пересчитываем baseSec, чтобы playheadSec остался непрерывным при смене частоты (например SBR)
      this.baseSec = this.baseSec + this.readPos / this.srcSr;
      const shift = Math.floor(this.readPos);
      this.readPos -= shift;
      this.writeIdx -= shift;
      this.srcSr = sr;
      this.dnWarm = false;
    }

    const used = this.writeIdx - Math.floor(this.readPos);
    const free = RING_CAPACITY - used - 4;
    if (frames > free) {
      this.overruns++;
      const drop = Math.min(used, frames - free);
      if (drop > 0) {
        this.readPos += drop;
        this.fadeGain = 0; // мягкий перезаход вместо резкого скачка
        this.dnWarm = false;
      }
      if (frames >= RING_CAPACITY - 4) return;
    }

    const startSlot = this.writeIdx % RING_CAPACITY;
    const firstPart = Math.min(frames, RING_CAPACITY - startSlot);
    this.ringL.set(ch0.subarray(0, firstPart), startSlot);
    this.ringR.set(ch1.subarray(0, firstPart), startSlot);
    if (firstPart < frames) {
      this.ringL.set(ch0.subarray(firstPart, frames), 0);
      this.ringR.set(ch1.subarray(firstPart, frames), 0);
    }
    this.writeIdx += frames;
    if (this.dnTailPadded && this.writeIdx > this.dnPadWriteIdx) {
      // Пришла догрузка после чтения с краем буфера: перегреемся от реальных сэмплов
      this.dnTailPadded = false;
      this.dnWarm = false;
    }
  }

  sampleHermite(ring, idx, t) {
    const i0 = (idx - 1 + RING_CAPACITY) % RING_CAPACITY;
    const i1 = idx % RING_CAPACITY;
    const i2 = (idx + 1) % RING_CAPACITY;
    const i3 = (idx + 2) % RING_CAPACITY;
    const y0 = ring[i0];
    const y1 = ring[i1];
    const y2 = ring[i2];
    const y3 = ring[i3];
    const c0 = y1;
    const c1 = 0.5 * (y2 - y0);
    const c2 = y0 - 2.5 * y1 + 2 * y2 - 0.5 * y3;
    const c3 = 0.5 * (y3 - y0) + 1.5 * (y1 - y2);
    return ((c3 * t + c2) * t + c1) * t + c0;
  }

  sampleOutHermite(ring, idx, t) {
    const i0 = (idx - 1) & DN_OUT_MASK;
    const i1 = idx & DN_OUT_MASK;
    const i2 = (idx + 1) & DN_OUT_MASK;
    const i3 = (idx + 2) & DN_OUT_MASK;
    const y0 = ring[i0];
    const y1 = ring[i1];
    const y2 = ring[i2];
    const y3 = ring[i3];
    const c0 = y1;
    const c1 = 0.5 * (y2 - y0);
    const c2 = y0 - 2.5 * y1 + 2 * y2 - 0.5 * y3;
    const c3 = 0.5 * (y3 - y0) + 1.5 * (y1 - y2);
    return ((c3 * t + c2) * t + c1) * t + c0;
  }

  readRingChannel(ring, pos) {
    const minValid = Math.max(0, this.writeIdx - RING_CAPACITY + 4);
    if (pos < minValid || pos >= this.writeIdx) {
      if (pos >= this.writeIdx) {
        this.dnTailPadded = true;
        this.dnPadWriteIdx = this.writeIdx;
      }
      return 0;
    }
    const idx = Math.floor(pos);
    const frac = pos - idx;
    if (frac < 1e-6) {
      return ring[idx % RING_CAPACITY];
    }
    if (idx > minValid && idx + 2 < this.writeIdx) {
      return this.sampleHermite(ring, idx, frac);
    }
    const s0 = ring[idx % RING_CAPACITY];
    const s1 = idx + 1 < this.writeIdx ? ring[(idx + 1) % RING_CAPACITY] : 0;
    return s0 + (s1 - s0) * frac;
  }

  runDnFrameFromRing(startPos, stepPer48Sample, writeOutput) {
    const { ex, ptrL, ptrR } = this.dnWasm;
    let mem = ex.memory.buffer;
    let inL = new Float32Array(mem, ex.ace_in_ptr(ptrL), DN_FRAME);
    if (this.isMono) {
      for (let i = 0; i < DN_FRAME; i++) {
        inL[i] = this.readRingChannel(this.ringL, startPos + i * stepPer48Sample);
      }
      ex.ace_process_frame(ptrL);
      if (writeOutput) {
        mem = ex.memory.buffer;
        const outL = new Float32Array(mem, ex.ace_out_ptr(ptrL), DN_FRAME);
        for (let i = 0; i < DN_FRAME; i++) {
          const slot = (this.dnOutWrite + i) & DN_OUT_MASK;
          const v = outL[i];
          this.dnOutL[slot] = v;
          this.dnOutR[slot] = v;
        }
        this.dnOutWrite += DN_FRAME;
      }
    } else {
      const inR = new Float32Array(mem, ex.ace_in_ptr(ptrR), DN_FRAME);
      for (let i = 0; i < DN_FRAME; i++) {
        const p = startPos + i * stepPer48Sample;
        inL[i] = this.readRingChannel(this.ringL, p);
        inR[i] = this.readRingChannel(this.ringR, p);
      }
      ex.ace_process_frame(ptrL);
      ex.ace_process_frame(ptrR);
      if (writeOutput) {
        mem = ex.memory.buffer;
        const outL = new Float32Array(mem, ex.ace_out_ptr(ptrL), DN_FRAME);
        const outR = new Float32Array(mem, ex.ace_out_ptr(ptrR), DN_FRAME);
        for (let i = 0; i < DN_FRAME; i++) {
          const slot = (this.dnOutWrite + i) & DN_OUT_MASK;
          this.dnOutL[slot] = outL[i];
          this.dnOutR[slot] = outR[i];
        }
        this.dnOutWrite += DN_FRAME;
      }
    }
    this.dnFrames++;
  }

  warmDenoise(step48) {
    const { ex, ptrL, ptrR } = this.dnWasm;
    ex.ace_reset(ptrL);
    ex.ace_reset(ptrR);
    this.dnOutWrite = 0;
    this.dnOutRead = 0;
    this.dnTailPadded = false;
    const base = this.readPos;
    // Кадр 1 (пре-контекст) и Кадр 2 (оверлап до base): прогрев GRU без сдвига задержки
    this.runDnFrameFromRing(base - DN_FRAME * step48, step48, false);
    this.runDnFrameFromRing(base, step48, false);
    // Кадр 3 (lookahead +480..+960 @ 48 kHz) выдаёт очищенный выход точно для [base .. base+479]
    this.runDnFrameFromRing(base + DN_FRAME * step48, step48, true);
    this.dnFeedPos = base + 2 * DN_FRAME * step48;
    this.dnWarm = true;
  }

  ensureDenoisedSamples(needFrames48, step48) {
    try {
      if (!this.dnWarm) {
        this.warmDenoise(step48);
      }
      while (this.dnOutWrite - this.dnOutRead < needFrames48) {
        // Плавная привязка конца очередного 480-кадра к readPos + (480 lookahead) компенсирует
        // микро-дрейф при изменении curRateAdjust / playbackRate без разрыва границ overlap-add.
        const endTarget = this.readPos + (this.dnOutWrite - this.dnOutRead + 2 * DN_FRAME) * step48;
        const frameStep = Math.max(0.1 * step48, Math.min(2 * step48, (endTarget - this.dnFeedPos) / DN_FRAME));
        this.runDnFrameFromRing(this.dnFeedPos, frameStep, true);
        this.dnFeedPos += DN_FRAME * frameStep;
      }
      return true;
    } catch (e) {
      // Fail-open внутри Active: при ошибке WASM продолжаем обычный DSP без обрыва звука
      this.dnFailed = true;
      this.dnFailReason = String((e && e.message) || e);
      this.dnWanted = false;
      this.freeDenoise();
      this.sendTelemetry();
      return false;
    }
  }

  sendTelemetry() {
    const availFrames = this.hasStream ? Math.max(0, this.writeIdx - this.readPos) : 0;
    const bufferedMs = this.srcSr > 0 ? Math.round((availFrames / this.srcSr) * 1000) : 0;
    const playheadSec = this.hasStream ? this.baseSec + this.readPos / this.srcSr : 0;
    const starvedMs = this.inUnderrun && this.playing
      ? Math.max(0, Math.round((currentTime - this.underrunStartTime) * 1000))
      : 0;
    const denoiseWasmBytes = this.dnWasm && this.dnWasm.ex && this.dnWasm.ex.memory
      ? this.dnWasm.ex.memory.buffer.byteLength
      : 0;
    this.port.postMessage({
      type: 'telemetry',
      seq: this.seq,
      hasStream: this.hasStream,
      srcSr: this.srcSr,
      playheadSec,
      bufferedMs,
      bufferedBytes: this.hasStream ? Math.round(availFrames) * 8 : 0,
      underruns: this.underruns,
      overruns: this.overruns,
      clippedSamples: this.clippedSamples,
      framesRendered: this.framesRendered,
      starvedMs,
      denoiseReady: !!this.dnWasm,
      denoiseActive: !!(this.dnWasm && (this.dnWanted || this.dnWetGain > 0)),
      denoiseFailed: this.dnFailed,
      denoiseFailReason: this.dnFailReason,
      denoiseMono: this.isMono,
      denoiseWasmBytes,
      denoiseFrames: this.dnFrames,
      denoiseCrossfades: this.dnCrossfades,
    });
  }

  process(_inputs, outputs) {
    const out = outputs[0];
    if (!out || !out.length) return true;
    const outL = out[0];
    const outR = out.length > 1 ? out[1] : null;
    const nFrames = outL.length;
    const fadeInc = 1 / FADE_SAMPLES;

    if (!this.playing || !this.hasStream) {
      for (let n = 0; n < nFrames; n++) {
        if (this.fadeGain > 0) {
          this.fadeGain = Math.max(0, this.fadeGain - fadeInc);
          outL[n] = this.lastL * this.fadeGain;
          if (outR) outR[n] = this.lastR * this.fadeGain;
        } else {
          outL[n] = 0;
          if (outR) outR[n] = 0;
        }
      }
      if (!this.dnWanted && this.dnWasm) {
        this.freeDenoise();
      }
      this.quantaSinceTel++;
      if (this.quantaSinceTel >= 45) {
        this.quantaSinceTel = 0;
        this.sendTelemetry();
      }
      return true;
    }

    // Плавный переход rateAdjust за ~250 мс без скачков частоты
    this.curRateAdjust += (this.rateAdjust - this.curRateAdjust) * 0.025;
    const step = (this.srcSr / sampleRate) * this.playbackRate * (1 + this.curRateAdjust);
    const minResumeFrames = Math.max(256, this.srcSr * UNDERRUN_RESUME_SEC);

    // Нулевая задержка и нагрузка в OFF: выходим в ветку денойзера только при активном или затухающем кроссфейде
    let denoiseRunning = !!(this.dnWasm && (this.dnWanted || this.dnWetGain > 0));
    const exact48 = sampleRate === 48000;
    const outStep48 = exact48 ? 1 : (48000 / sampleRate);
    const step48 = step / outStep48;
    const dnFadeInc = 1 / Math.max(64, Math.round(DN_FADE_SEC * sampleRate));

    for (let n = 0; n < nFrames; n++) {
      const avail = this.writeIdx - this.readPos;

      if (this.inUnderrun) {
        if (avail >= minResumeFrames) {
          this.inUnderrun = false;
          this.underrunStartTime = 0;
          this.fadeGain = 0;
          this.dnWarm = false;
        } else {
          if (this.fadeGain > 0) {
            this.fadeGain = Math.max(0, this.fadeGain - fadeInc);
            outL[n] = this.lastL * this.fadeGain;
            if (outR) outR[n] = this.lastR * this.fadeGain;
          } else {
            outL[n] = 0;
            if (outR) outR[n] = 0;
          }
          continue;
        }
      }

      if (avail < 3) {
        this.inUnderrun = true;
        this.underruns++;
        this.underrunStartTime = currentTime;
        this.dnWarm = false;
        if (this.fadeGain > 0) {
          this.fadeGain = Math.max(0, this.fadeGain - fadeInc);
          outL[n] = this.lastL * this.fadeGain;
          if (outR) outR[n] = this.lastR * this.fadeGain;
        } else {
          outL[n] = 0;
          if (outR) outR[n] = 0;
        }
        continue;
      }

      const idx = Math.floor(this.readPos);
      const frac = this.readPos - idx;

      let l, r;
      if (frac < 1e-6) {
        const slot = idx % RING_CAPACITY;
        l = this.ringL[slot];
        r = this.ringR[slot];
      } else if (idx > 0) {
        l = this.sampleHermite(this.ringL, idx, frac);
        r = this.sampleHermite(this.ringR, idx, frac);
      } else {
        const s0 = idx % RING_CAPACITY;
        const s1 = (idx + 1) % RING_CAPACITY;
        l = this.ringL[s0] + (this.ringL[s1] - this.ringL[s0]) * frac;
        r = this.ringR[s0] + (this.ringR[s1] - this.ringR[s0]) * frac;
      }

      if (denoiseRunning) {
        const rem = nFrames - n;
        const need48 = Math.ceil(rem * outStep48) + 4;
        if (this.ensureDenoisedSamples(need48, step48)) {
          let wl, wr;
          if (exact48) {
            const slot = Math.floor(this.dnOutRead) & DN_OUT_MASK;
            wl = this.dnOutL[slot];
            wr = this.dnOutR[slot];
          } else {
            const dIdx = Math.floor(this.dnOutRead);
            const dFrac = this.dnOutRead - dIdx;
            if (dFrac < 1e-6) {
              const slot = dIdx & DN_OUT_MASK;
              wl = this.dnOutL[slot];
              wr = this.dnOutR[slot];
            } else if (dIdx > 0) {
              wl = this.sampleOutHermite(this.dnOutL, dIdx, dFrac);
              wr = this.sampleOutHermite(this.dnOutR, dIdx, dFrac);
            } else {
              const s0 = dIdx & DN_OUT_MASK;
              const s1 = (dIdx + 1) & DN_OUT_MASK;
              wl = this.dnOutL[s0] + (this.dnOutL[s1] - this.dnOutL[s0]) * dFrac;
              wr = this.dnOutR[s0] + (this.dnOutR[s1] - this.dnOutR[s0]) * dFrac;
            }
          }
          this.dnOutRead += outStep48;

          if (this.dnWanted) {
            if (this.dnWetGain < 1) this.dnWetGain = Math.min(1, this.dnWetGain + dnFadeInc);
          } else if (this.dnWetGain > 0) {
            this.dnWetGain = Math.max(0, this.dnWetGain - dnFadeInc);
          }
          const g = this.dnWetGain;
          if (g >= 1) {
            l = wl;
            r = wr;
          } else if (g > 0) {
            l = l + (wl - l) * g;
            r = r + (wr - r) * g;
          }
          if (!this.dnWanted && this.dnWetGain <= 0) {
            this.freeDenoise();
            denoiseRunning = false;
          }
        } else {
          denoiseRunning = false;
        }
      }

      if (this.fadeGain < 1) {
        this.fadeGain = Math.min(1, this.fadeGain + fadeInc);
        l *= this.fadeGain;
        r *= this.fadeGain;
      }

      if (Math.abs(l) >= 0.995 || Math.abs(r) >= 0.995) this.clippedSamples++;
      this.lastL = l;
      this.lastR = r;
      outL[n] = l;
      if (outR) outR[n] = r;
      this.readPos += step;
      this.framesRendered++;
    }

    this.quantaSinceTel++;
    if (this.quantaSinceTel >= 45) {
      this.quantaSinceTel = 0;
      this.sendTelemetry();
    }
    return true;
  }
}

registerProcessor('ace-iso-processor', AceIsoProcessor);
