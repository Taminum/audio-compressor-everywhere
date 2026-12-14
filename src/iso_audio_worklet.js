/*
 * Audio Compressor Everywhere — Isolated MP4 AudioWorklet Processor.
 *
 * Непрерывный потоковый рендерер на фиксированном кольцевом буфере (<= 1.25 МБ PCM)
 * с 4-точечной кубической интерполяцией Hermite (Catmull-Rom), плавным PLL-подруливанием
 * частоты (без gap/overlap-щелчков) и мягкими 5-мс переходами (fade-in/fade-out) при
 * старте, паузе, перемотке и underrun.
 */

const RING_CAPACITY = 163840; // ~3.41 с при 48 кГц (~1.25 МБ стерео Float32, 0 аллокаций в process())
const FADE_SAMPLES = 240; // ~5 мс при 48 кГц
const UNDERRUN_RESUME_SEC = 0.08; // минимум 80 мс запаса перед выходом из underrun

class AceIsoProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ringL = new Float32Array(RING_CAPACITY);
    this.ringR = new Float32Array(RING_CAPACITY);

    this.seq = 0;
    this.hasStream = false;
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
          }
        }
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

  onPush(msg) {
    if (msg.seq !== this.seq) return;
    const ch0 = msg.ch0;
    if (!ch0 || !ch0.length) return;
    const ch1 = msg.ch1 && msg.ch1.length === ch0.length ? msg.ch1 : ch0;
    const frames = ch0.length;
    const sr = Number(msg.sr) > 0 ? Number(msg.sr) : sampleRate;

    if (!this.hasStream) {
      this.srcSr = sr;
      this.baseSec = Number.isFinite(msg.tsSec) ? msg.tsSec : 0;
      this.writeIdx = 0;
      this.readPos = 0;
      this.hasStream = true;
      this.inUnderrun = false;
      this.underrunStartTime = 0;
      this.fadeGain = 0;
    } else if (sr !== this.srcSr) {
      // Пересчитываем baseSec, чтобы playheadSec остался непрерывным при смене частоты (например SBR)
      this.baseSec = this.baseSec + this.readPos / this.srcSr;
      const shift = Math.floor(this.readPos);
      this.readPos -= shift;
      this.writeIdx -= shift;
      this.srcSr = sr;
    }

    const used = this.writeIdx - Math.floor(this.readPos);
    const free = RING_CAPACITY - used - 4;
    if (frames > free) {
      this.overruns++;
      const drop = Math.min(used, frames - free);
      if (drop > 0) {
        this.readPos += drop;
        this.fadeGain = 0; // мягкий перезаход вместо резкого скачка
      }
      if (frames >= RING_CAPACITY - 4) return;
    }

    const startSlot = this.writeIdx % RING_CAPACITY;
    const firstPart = Math.min(frames, RING_CAPACITY - startSlot);
    this.ringL.set(ch0.subarray(0, firstPart), startSlot);
    this.ringR.set(ch1.subarray(0, firstPart), startSlot);
    if (firstPart < frames) {
      const rem = frames - firstPart;
      this.ringL.set(ch0.subarray(firstPart, frames), 0);
      this.ringR.set(ch1.subarray(firstPart, frames), 0);
    }
    this.writeIdx += frames;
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

  sendTelemetry() {
    const availFrames = this.hasStream ? Math.max(0, this.writeIdx - this.readPos) : 0;
    const bufferedMs = this.srcSr > 0 ? Math.round((availFrames / this.srcSr) * 1000) : 0;
    const playheadSec = this.hasStream ? this.baseSec + this.readPos / this.srcSr : 0;
    const starvedMs = this.inUnderrun && this.playing
      ? Math.max(0, Math.round((currentTime - this.underrunStartTime) * 1000))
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

    for (let n = 0; n < nFrames; n++) {
      const avail = this.writeIdx - this.readPos;

      if (this.inUnderrun) {
        if (avail >= minResumeFrames) {
          this.inUnderrun = false;
          this.underrunStartTime = 0;
          this.fadeGain = 0;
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
