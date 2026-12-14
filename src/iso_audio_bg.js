/*
 * Audio Compressor Everywhere — Isolated Extension Audio Pipeline (background).
 *
 * Изолированная обработка progressive MP4 аудио внутри контекста расширения
 * (moz-extension://) через webRequest.filterResponseData + WebCodecs AudioDecoder
 * + общий DSP-граф ACE (src/core/dsp.js).
 *
 * Инварианты безопасности и отказоустойчивости:
 *   - НИКОГДА не модифицирует заголовки Access-Control-Allow-Origin для страницы;
 *   - НИКОГДА не передаёт байты, PCM или redirect-URL странице;
 *   - filter.write(ev.data) всегда выполняется сквозным pass-through в try/finally;
 *   - при DRM (pssh/sinf/enca/encv), ошибке декодера, отключении или обрыве связи
 *     немедленно возвращает нативное воспроизведение (fail-open).
 */
const AceIsoAudio = (() => {
  'use strict';

  const api = globalThis.browser || globalThis.chrome;

  const MAX_DECODED_PCM_BYTES = 1_500_000; // жёсткий потолок ~1.5 МБ (~3.9 с стерео Float32 48 кГц)
  const DECODE_AHEAD_SEC = 1.6;
  const SCHEDULE_HORIZON_SEC = 0.55;
  const DRIFT_HARD_RESYNC_SEC = 0.09;
  const DRIFT_SOFT_MIN_SEC = 0.015;
  const PAUSE_SUSPEND_MS = 4000;
  const PENDING_TTL_MS = 20000;
  const MAX_PENDING_DEMUX = 8;

  const ALLOWED_CT = ['video/mp4', 'audio/mp4', 'application/octet-stream', 'binary/octet-stream'];

  function normalizeMediaUrl(raw) {
    if (typeof raw !== 'string') return '';
    try {
      const u = new URL(raw);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
      u.hash = '';
      return u.href;
    } catch {
      return '';
    }
  }

  function effectiveDspSettings(settings, pageOrigin) {
    const base = acNormalizeSettings(settings || {});
    if (!pageOrigin) return base;
    try {
      const host = new URL(pageOrigin).host.toLowerCase();
      const prof = base.profiles && base.profiles[host];
      return prof ? acApplyProfileOver(base, prof) : base;
    } catch {
      return base;
    }
  }

  class IsoSession {
    constructor(mgr, tabId, frameId, mediaId, pageOrigin, srcUrl) {
      this.mgr = mgr;
      this.tabId = tabId;
      this.frameId = frameId;
      this.mediaId = mediaId;
      this.pageOrigin = pageOrigin;
      this.srcUrl = srcUrl;
      this.demux = null;
      this.disposed = false;

      this.ac = null;
      this.dsp = null;
      this.inAn = null;
      this.outAn = null;
      this.outGain = null;
      this.decoder = null;

      this.decodedBuffers = new Map(); // sampleIdx -> { buf: AudioBuffer, sec, dur, bytes }
      this.decodedPcmBytes = 0;
      this.maxDecodedPcmBytes = 0;
      this.decodingSet = new Set();
      this.decodeQueue = []; // FIFO индексов, отправленных в AudioDecoder
      this.scheduledSources = new Set();

      this.mediaPaused = true;
      this.mediaWaiting = false;
      this.mediaTime = 0;
      this.playbackRate = 1;
      this.volume = 1;
      this.userMuted = false;
      this.abBypass = false;

      this.baseAcTime = 0;
      this.nextScheduleIdx = 0;
      this.activeAudio = false;
      this.pumpTimer = 0;
      this.hbTimer = 0;
      this.pauseSuspendTimer = 0;

      this.inBuf = new Float32Array(1024);
      this.outBuf = new Float32Array(1024);
      this.holdIn = 0;
      this.holdOut = 0;
      this.clipUntil = 0;

      this.metrics = {
        acState: null,
        codec: null,
        sampleRate: 0,
        channels: 0,
        samplesDecoded: 0,
        resyncCount: 0,
        driftMs: [],
        decErr: null,
        failReason: null,
        activatedAt: 0,
        firstByteAt: 0,
        bytesFiltered: 0,
        requestsFiltered: 0,
      };
    }

    attachDemux(demux) {
      if (this.demux === demux) return;
      this.demux = demux;
      if (demux) {
        demux.setFocusSec(this.mediaTime);
        if (demux.encrypted || demux.failed) {
          this.metrics.failReason = demux.failReason || 'demux_failed';
          this.failOpen(this.metrics.failReason);
          return;
        }
        if (demux.moovParsed && demux.track) this.onDemuxReady();
      }
    }

    onDemuxReady() {
      if (this.disposed || !this.demux || !this.demux.track || this.demux.encrypted) return;
      this.metrics.codec = this.demux.track.codec;
      this.metrics.sampleRate = this.demux.track.sampleRate;
      this.metrics.channels = this.demux.track.channels;
      if (this.abBypass || !this.mgr.isEnabledForTab(this.tabId)) return;
      this.ensureAudioGraph().then(ok => {
        if (!ok || this.disposed) return;
        this.initDecoder();
        this.pumpDecodeAndSchedule();
      });
    }

    async ensureAudioGraph() {
      if (this.disposed) return false;
      if (this.ac) {
        if (this.ac.state === 'suspended' && !this.mediaPaused && !this.abBypass) {
          try { await this.ac.resume(); } catch {}
        }
        this.metrics.acState = this.ac.state;
        return this.ac.state === 'running';
      }
      if (typeof AudioContext !== 'function' || typeof AudioDecoder !== 'function') {
        this.failOpen('unsupported_webcodecs');
        return false;
      }
      try {
        const ac = new AudioContext();
        if (ac.state === 'suspended') await ac.resume().catch(() => {});
        this.metrics.acState = ac.state;
        if (ac.state !== 'running') {
          try { ac.close(); } catch {}
          this.failOpen('audiocontext_suspended');
          return false;
        }
        const dsp = acCreateDsp(ac);
        const eff = effectiveDspSettings(this.mgr.settings, this.pageOrigin);
        acApplyDsp(dsp, eff, false);
        const inAn = ac.createAnalyser();
        inAn.fftSize = 1024;
        const outAn = ac.createAnalyser();
        outAn.fftSize = 1024;
        const outGain = ac.createGain();
        outGain.gain.value = this.userMuted ? 0 : this.volume;

        inAn.connect(dsp.input);
        dsp.output.connect(outAn);
        outAn.connect(outGain);
        outGain.connect(ac.destination);

        this.ac = ac;
        this.dsp = dsp;
        this.inAn = inAn;
        this.outAn = outAn;
        this.outGain = outGain;
        return true;
      } catch (e) {
        this.failOpen('audiocontext_error:' + String(e));
        return false;
      }
    }

    applySettings(settings) {
      if (!this.dsp) return;
      const eff = effectiveDspSettings(settings, this.pageOrigin);
      acApplyDsp(this.dsp, eff, false);
    }

    initDecoder() {
      if (this.decoder || this.disposed || !this.demux || !this.demux.track || this.demux.encrypted) return;
      const track = this.demux.track;
      const cfg = {
        codec: track.codec,
        sampleRate: track.sampleRate,
        numberOfChannels: track.channels,
      };
      if (track.description) cfg.description = track.description;
      try {
        this.decoder = new AudioDecoder({
          output: audioData => {
            try {
              if (this.disposed || !this.ac || !this.demux || !this.demux.track) return;
              const ch = audioData.numberOfChannels;
              const frames = audioData.numberOfFrames;
              const sr = audioData.sampleRate;
              const ab = this.ac.createBuffer(ch, frames, sr);
              const tmp = new Float32Array(frames);
              for (let c = 0; c < ch; c++) {
                audioData.copyTo(tmp, { planeIndex: c, format: 'f32-planar' });
                ab.copyToChannel(tmp, c);
              }
              const tsSec = audioData.timestamp / 1e6;
              const queuedIdx = this.decodeQueue.length ? this.decodeQueue.shift() : -1;
              const idx = queuedIdx >= 0 ? queuedIdx : this.demux.findSampleBySec(tsSec);
              this.decodingSet.delete(idx);
              const bytes = ch * frames * 4;
              const prev = this.decodedBuffers.get(idx);
              if (prev) this.decodedPcmBytes -= prev.bytes;
              this.decodedBuffers.set(idx, { buf: ab, sec: tsSec, dur: frames / sr, bytes });
              this.decodedPcmBytes += bytes;
              if (this.decodedPcmBytes > this.maxDecodedPcmBytes) this.maxDecodedPcmBytes = this.decodedPcmBytes;
              this.metrics.samplesDecoded++;
              this.evictDecodedPcm();
              if (!this.activeAudio && !this.mediaPaused && !this.mediaWaiting && !this.abBypass && this.mgr.isEnabledForTab(this.tabId)) {
                this.activateOutput();
              } else if (this.activeAudio) {
                this.scheduleAvailable();
              }
            } catch (e) {
              this.metrics.decErr = String(e);
              this.failOpen('decoder_output_error');
            } finally {
              try { audioData.close(); } catch {}
            }
          },
          error: e => {
            this.metrics.decErr = String(e);
            this.failOpen('decoder_error');
          },
        });
        this.decoder.configure(cfg);
      } catch (e) {
        this.metrics.decErr = String(e);
        this.failOpen('decoder_configure_error');
      }
    }

    evictDecodedPcm() {
      if (!this.decodedBuffers.size) return;
      const pastLimit = this.mediaTime - 0.35;
      for (const [idx, item] of this.decodedBuffers.entries()) {
        if (item.sec + item.dur < pastLimit) {
          this.decodedBuffers.delete(idx);
          this.decodedPcmBytes -= item.bytes;
        }
      }
      if (this.decodedPcmBytes <= MAX_DECODED_PCM_BYTES) return;
      const keys = [...this.decodedBuffers.keys()].sort((a, b) => {
        const ia = this.decodedBuffers.get(a);
        const ib = this.decodedBuffers.get(b);
        return Math.abs(ib.sec - this.mediaTime) - Math.abs(ia.sec - this.mediaTime);
      });
      for (const k of keys) {
        if (this.decodedPcmBytes <= MAX_DECODED_PCM_BYTES * 0.75) break;
        const item = this.decodedBuffers.get(k);
        if (item) {
          this.decodedBuffers.delete(k);
          this.decodedPcmBytes -= item.bytes;
        }
      }
    }

    clearDecodedPcm() {
      this.decodedBuffers.clear();
      this.decodedPcmBytes = 0;
      this.decodingSet.clear();
      this.decodeQueue = [];
    }

    onSync(msg) {
      if (this.disposed) return;
      const prevPaused = this.mediaPaused;
      const prevWaiting = this.mediaWaiting;
      const prevRate = this.playbackRate;

      this.mediaPaused = !!msg.paused;
      this.mediaWaiting = !!msg.waiting;
      this.playbackRate = Number.isFinite(msg.playbackRate) && msg.playbackRate > 0 ? msg.playbackRate : 1;
      this.volume = Number.isFinite(msg.volume) ? Math.max(0, Math.min(1, msg.volume)) : 1;
      this.userMuted = !!msg.userMuted;

      const ipcAgeSec = msg.wallNow ? Math.max(0, Math.min(0.15, (Date.now() - msg.wallNow) / 1000)) : 0;
      const rawTime = Number.isFinite(msg.mediaTime) ? Math.max(0, msg.mediaTime) : 0;
      this.mediaTime = rawTime + (this.mediaPaused || this.mediaWaiting ? 0 : ipcAgeSec * this.playbackRate);
      if (this.demux) this.demux.setFocusSec(this.mediaTime);

      if (this.outGain && this.ac) {
        const targetGain = this.userMuted ? 0 : this.volume;
        this.outGain.gain.setTargetAtTime(targetGain, this.ac.currentTime, targetGain > 0 ? 0.015 : 0.01);
      }

      if (this.abBypass || !this.mgr.isEnabledForTab(this.tabId)) return;

      if (this.mediaPaused || this.mediaWaiting) {
        this.stopScheduled();
        if (this.mediaPaused && !this.pauseSuspendTimer) {
          this.pauseSuspendTimer = setTimeout(() => {
            this.pauseSuspendTimer = 0;
            if (this.mediaPaused && !this.disposed) {
              this.clearDecodedPcm();
              if (this.ac && this.ac.state === 'running') this.ac.suspend().catch(() => {});
            }
          }, PAUSE_SUSPEND_MS);
        }
        return;
      }

      if (this.pauseSuspendTimer) {
        clearTimeout(this.pauseSuspendTimer);
        this.pauseSuspendTimer = 0;
      }

      if (this.ac && this.ac.state === 'suspended') {
        this.ac.resume().then(() => {
          if (!this.disposed && !this.mediaPaused && !this.mediaWaiting && !this.abBypass && this.activeAudio) {
            this.resyncClock(this.mediaTime, false);
          }
        }).catch(() => {});
      }

      if (this.activeAudio && this.ac && this.ac.state === 'running') {
        const latency = (this.ac.outputLatency || this.ac.baseLatency || 0);
        const expectedMedia = (this.ac.currentTime - latency - this.baseAcTime) * this.playbackRate;
        const drift = this.mediaTime - expectedMedia;
        const absDrift = Math.abs(drift);
        const jumpedBack = this.mediaTime < expectedMedia - 0.5;
        if (!prevPaused && !prevWaiting && !msg.seeked && !jumpedBack && prevRate === this.playbackRate) {
          if (this.metrics.driftMs.length < 200) this.metrics.driftMs.push(+(absDrift * 1000).toFixed(1));
        }
        if (prevPaused || prevWaiting || msg.seeked || jumpedBack || prevRate !== this.playbackRate || absDrift > DRIFT_HARD_RESYNC_SEC) {
          this.resyncClock(this.mediaTime, !!msg.seeked || jumpedBack);
        } else if (absDrift > DRIFT_SOFT_MIN_SEC) {
          // Плавная подстройка базы на 25% ошибки без разрыва текущего сэмпла
          this.baseAcTime -= (drift * 0.25) / this.playbackRate;
        }
      } else if (this.demux && this.demux.moovParsed && this.demux.track && !this.demux.encrypted) {
        if (!this.ac) this.onDemuxReady();
        else {
          this.initDecoder();
          this.pumpDecodeAndSchedule();
        }
      }
      this.pumpDecodeAndSchedule();
    }

    setAbBypass(on) {
      this.abBypass = !!on;
      if (this.abBypass) {
        this.failOpen('ab_bypass', true);
      } else if (this.demux && this.demux.moovParsed && !this.demux.encrypted && !this.mediaPaused) {
        this.onDemuxReady();
      }
    }

    resyncClock(mediaSec, isSeek) {
      this.stopScheduled();
      if (isSeek) {
        this.clearDecodedPcm();
        if (this.decoder && this.decoder.state === 'configured') {
          try {
            this.decoder.reset();
            const track = this.demux.track;
            const cfg = { codec: track.codec, sampleRate: track.sampleRate, numberOfChannels: track.channels };
            if (track.description) cfg.description = track.description;
            this.decoder.configure(cfg);
          } catch {
            this.failOpen('decoder_reset_error');
            return;
          }
        }
      }
      if (!this.ac || !this.demux || !this.demux.track) return;
      const lead = 0.03 + (this.ac.outputLatency || this.ac.baseLatency || 0);
      this.baseAcTime = this.ac.currentTime + lead - mediaSec / this.playbackRate;
      this.nextScheduleIdx = this.demux.findSampleBySec(mediaSec);
      this.metrics.resyncCount++;
      this.pumpDecodeAndSchedule();
    }

    activateOutput() {
      if (this.disposed || !this.ac || this.ac.state !== 'running' || !this.demux || !this.demux.track) return;
      if (this.mediaPaused || this.mediaWaiting || this.abBypass) return;
      const startIdx = this.demux.findSampleBySec(this.mediaTime);
      if (!this.decodedBuffers.has(startIdx) && !this.decodedBuffers.has(startIdx + 1)) return;

      this.activeAudio = true;
      this.metrics.activatedAt = Date.now();
      const lead = 0.025 + (this.ac.outputLatency || this.ac.baseLatency || 0);
      this.baseAcTime = this.ac.currentTime + lead - this.mediaTime / this.playbackRate;
      this.nextScheduleIdx = startIdx;
      this.scheduleAvailable();
      this.mgr.postToFrame(this.tabId, this.frameId, {
        type: 'iso-state',
        mediaId: this.mediaId,
        active: true,
        codec: this.demux.track.codec,
      });
      if (!this.pumpTimer) {
        this.pumpTimer = setInterval(() => this.pumpDecodeAndSchedule(), 75);
      }
      if (!this.hbTimer) {
        this.hbTimer = setInterval(() => this.sendHeartbeat(), 350);
      }
    }

    sampleMeter() {
      if (!this.activeAudio || !this.inAn || !this.outAn || !this.dsp) return null;
      this.inAn.getFloatTimeDomainData(this.inBuf);
      this.outAn.getFloatTimeDomainData(this.outBuf);
      const pi = acPeak(this.inBuf);
      const po = acPeak(this.outBuf);
      this.holdIn = Math.max(pi, this.holdIn * 0.9);
      this.holdOut = Math.max(po, this.holdOut * 0.9);
      const lim = this.dsp.shaper && this.dsp.limiterKey && this.dsp.limiterKey.startsWith('on:');
      const ceilingDb = lim ? parseFloat(this.dsp.limiterKey.slice(3)) : -1;
      const ceilLin = lim ? Math.pow(10, ceilingDb / 20) * 0.98 : 0.99;
      if (po >= ceilLin) this.clipUntil = Date.now() + 260;
      return {
        reduction: Number(this.dsp.comp.reduction) || 0,
        active: true,
        in: acToDb(this.holdIn),
        out: acToDb(this.holdOut),
        clip: Date.now() < this.clipUntil,
      };
    }

    sendHeartbeat() {
      if (this.disposed || !this.activeAudio) return;
      this.mgr.postToFrame(this.tabId, this.frameId, {
        type: 'iso-hb',
        mediaId: this.mediaId,
        meter: this.sampleMeter(),
      });
    }

    pumpDecodeAndSchedule() {
      if (this.disposed || !this.demux || !this.demux.track || this.demux.encrypted) return;
      if (this.mediaPaused || this.mediaWaiting || this.abBypass) return;
      if (!this.decoder || this.decoder.state !== 'configured') return;

      const track = this.demux.track;
      const startIdx = this.demux.findSampleBySec(Math.max(0, this.mediaTime - 0.1));
      const endSec = this.mediaTime + DECODE_AHEAD_SEC * this.playbackRate;
      for (let i = startIdx; i < track.count; i++) {
        if (track.tsUs[i] / 1e6 > endSec) break;
        if (this.decodedPcmBytes >= MAX_DECODED_PCM_BYTES) break;
        if (this.decodedBuffers.has(i) || this.decodingSet.has(i)) continue;
        const raw = this.demux.getSample(i);
        if (!raw) break;
        this.decodingSet.add(i);
        this.decodeQueue.push(i);
        try {
          this.decoder.decode(new EncodedAudioChunk({
            type: 'key',
            timestamp: track.tsUs[i],
            duration: track.durUs[i],
            data: raw,
          }));
        } catch (e) {
          this.decodingSet.delete(i);
          this.decodeQueue.pop();
          this.metrics.decErr = String(e);
          this.failOpen('decode_chunk_error');
          return;
        }
      }
      this.evictDecodedPcm();
      if (this.activeAudio) this.scheduleAvailable();
    }

    scheduleAvailable() {
      if (!this.activeAudio || this.mediaPaused || this.mediaWaiting || this.abBypass || !this.ac || !this.demux || !this.demux.track) return;
      const track = this.demux.track;
      const now = this.ac.currentTime;
      const horizon = now + SCHEDULE_HORIZON_SEC;

      while (this.nextScheduleIdx < track.count) {
        const idx = this.nextScheduleIdx;
        const dec = this.decodedBuffers.get(idx);
        if (!dec) {
          if (this.decodedBuffers.has(idx + 1) && track.tsUs[idx] / 1e6 < this.mediaTime - 0.04) {
            this.nextScheduleIdx++;
            continue;
          }
          break;
        }
        const when = this.baseAcTime + dec.sec / this.playbackRate;
        if (when > horizon) break;
        this.nextScheduleIdx++;
        if (when + dec.dur / this.playbackRate < now - 0.025) {
          this.decodedBuffers.delete(idx);
          this.decodedPcmBytes -= dec.bytes;
          continue;
        }
        const src = this.ac.createBufferSource();
        src.buffer = dec.buf;
        src.playbackRate.value = this.playbackRate;
        src.connect(this.inAn);
        const offset = when < now ? (now - when) * this.playbackRate : 0;
        const startAt = Math.max(now, when);
        if (offset < dec.dur) {
          src.start(startAt, offset);
          this.scheduledSources.add(src);
          src.onended = () => {
            this.scheduledSources.delete(src);
            try { src.disconnect(); } catch {}
            const cur = this.decodedBuffers.get(idx);
            if (cur) {
              this.decodedBuffers.delete(idx);
              this.decodedPcmBytes -= cur.bytes;
            }
          };
        }
      }
    }

    stopScheduled() {
      for (const src of this.scheduledSources) {
        try { src.stop(); src.disconnect(); } catch {}
      }
      this.scheduledSources.clear();
    }

    failOpen(reason, keepDemux = false) {
      if (reason && !this.metrics.failReason) this.metrics.failReason = reason;
      const wasActive = this.activeAudio;
      this.activeAudio = false;
      if (this.outGain && this.ac) {
        try { this.outGain.gain.setTargetAtTime(0, this.ac.currentTime, 0.012); } catch {}
      }
      this.stopScheduled();
      clearInterval(this.pumpTimer);
      clearInterval(this.hbTimer);
      clearTimeout(this.pauseSuspendTimer);
      this.pumpTimer = 0;
      this.hbTimer = 0;
      this.pauseSuspendTimer = 0;
      if (wasActive || reason) {
        this.mgr.postToFrame(this.tabId, this.frameId, {
          type: 'iso-state',
          mediaId: this.mediaId,
          active: false,
          reason: reason || 'released',
        });
      }
      if (!keepDemux) {
        this.clearDecodedPcm();
      }
    }

    dispose() {
      if (this.disposed) return;
      this.disposed = true;
      this.failOpen('disposed', false);
      if (this.decoder) {
        try { this.decoder.close(); } catch {}
        this.decoder = null;
      }
      if (this.ac) {
        try { this.ac.close(); } catch {}
        this.ac = null;
      }
      this.dsp = null;
      this.inAn = null;
      this.outAn = null;
      this.outGain = null;
      if (this.demux) {
        this.demux.dispose();
        this.demux = null;
      }
    }

    getDiagSnapshot() {
      const dm = this.demux ? this.demux.getMemoryStats() : null;
      const drifts = this.metrics.driftMs;
      const sorted = drifts.length ? [...drifts].sort((a, b) => a - b) : [];
      const maxDriftMs = sorted.length ? sorted[sorted.length - 1] : null;
      const p95DriftMs = sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] : null;
      return {
        tabId: this.tabId,
        frameId: this.frameId,
        mediaId: this.mediaId,
        activeAudio: this.activeAudio,
        abBypass: this.abBypass,
        acState: this.ac ? this.ac.state : this.metrics.acState,
        codec: this.metrics.codec,
        sampleRate: this.metrics.sampleRate,
        channels: this.metrics.channels,
        encrypted: !!(this.demux && this.demux.encrypted),
        moovParsed: !!(this.demux && this.demux.moovParsed),
        moovOffset: this.demux ? this.demux.moovOffset : -1,
        samplesExtracted: this.demux ? this.demux.samplesExtracted : 0,
        samplesDecoded: this.metrics.samplesDecoded,
        decodedPcmBytes: this.decodedPcmBytes,
        maxDecodedPcmBytes: this.maxDecodedPcmBytes,
        scheduledCount: this.scheduledSources.size,
        requestsFiltered: this.metrics.requestsFiltered,
        bytesFiltered: this.metrics.bytesFiltered,
        resyncCount: this.metrics.resyncCount,
        driftSamplesCount: sorted.length,
        maxDriftMs,
        p95DriftMs,
        failReason: this.metrics.failReason,
        mem: dm,
      };
    }
  }

  class Manager {
    constructor() {
      this.active = false;
      this.settings = null;
      this.allowedTabOrigins = new Map(); // tabId -> { topOrigin, allowed }
      this.ports = new Map(); // "tabId:frameId" -> { port, pageOrigin, tabId, frameId }
      this.sessions = new Map(); // "tabId:frameId:mediaId" -> IsoSession
      this.pendingDemux = new Map(); // "tabId:frameId:normUrl" -> { demux, createdAt, requestsFiltered, bytesFiltered }
      this.reqMeta = new Map(); // requestId -> { tabId, frameId, initialUrl }
      this.activeFilters = new Set(); // для чистого отключения при stop()
      this.hooked = false;
      this.stats = { beforeReq: 0, hdrRecv: 0, skipAllow: 0, skipSameOrig: 0, skipCors: 0, skipCt: 0, filtered: 0 };

      this.onBeforeRequest = this.onBeforeRequest.bind(this);
      this.onHeadersReceived = this.onHeadersReceived.bind(this);
      this.onReqDone = this.onReqDone.bind(this);
      this.onConnect = this.onConnect.bind(this);
      this.onTabRemoved = this.onTabRemoved.bind(this);

      if (api.runtime && api.runtime.onConnect) api.runtime.onConnect.addListener(this.onConnect);
      if (api.tabs && api.tabs.onRemoved) api.tabs.onRemoved.addListener(this.onTabRemoved);
    }

    frameKey(tabId, frameId) {
      return `${tabId}:${frameId}`;
    }

    sessionKey(tabId, frameId, mediaId) {
      return `${tabId}:${frameId}:${mediaId}`;
    }

    pendingKey(tabId, frameId, normUrl) {
      return `${tabId}:${frameId}:${normUrl}`;
    }

    isEnabledForTab(tabId) {
      if (!this.active || !this.settings || !this.settings.enabled || this.settings.mode === 'disabled' || !this.settings.isoAudio) {
        return false;
      }
      const info = this.allowedTabOrigins.get(tabId);
      if (info && info.allowed === false) return false;
      return true;
    }

    setTabTopOrigin(tabId, topOrigin) {
      if (!this.settings) return;
      const excl = this.settings.excludedSites || AceSites.DEFAULT_EXCLUSIONS;
      const excluded = !!(topOrigin && AceSites.isExcluded(topOrigin, excl));
      let allowed = !excluded && !!topOrigin;
      if (allowed && this.settings.mode === 'allowlist') {
        allowed = Array.isArray(this.settings.allowedSites) && this.settings.allowedSites.includes(topOrigin);
      }
      const prev = this.allowedTabOrigins.get(tabId);
      this.allowedTabOrigins.set(tabId, { topOrigin, allowed });
      if (prev && prev.allowed && !allowed) {
        this.disposeTab(tabId);
      }
    }

    sync(st, tabTopsMap) {
      this.settings = st;
      const hasPerms = !!(st && st._permSnap && st._permSnap.hasWebReq && st._permSnap.hasAllUrls && api.webRequest && api.webRequest.filterResponseData);
      const want = !!(st && st.enabled && st.mode !== 'disabled' && st.isoAudio === true && hasPerms);

      if (tabTopsMap) {
        for (const [tid, topOrigin] of tabTopsMap.entries()) {
          this.setTabTopOrigin(tid, topOrigin);
        }
      }

      if (!want) {
        this.stop();
        return;
      }

      this.active = true;
      for (const sess of this.sessions.values()) {
        if (!this.isEnabledForTab(sess.tabId)) {
          this.disposeSession(sess);
        } else {
          sess.applySettings(st);
        }
      }

      if (!this.hooked) {
        const filter = { urls: ['<all_urls>'], types: ['media'] };
        try {
          api.webRequest.onBeforeRequest.addListener(this.onBeforeRequest, filter);
          api.webRequest.onHeadersReceived.addListener(this.onHeadersReceived, filter, ['blocking', 'responseHeaders']);
          api.webRequest.onCompleted.addListener(this.onReqDone, filter);
          api.webRequest.onErrorOccurred.addListener(this.onReqDone, filter);
          this.hooked = true;
        } catch (e) {
          console.warn('[ACE] isoAudio listener failed', String(e));
          this.stop();
        }
      }
    }

    stop() {
      this.active = false;
      const wasHooked = this.hooked;
      this.hooked = false;
      if (wasHooked && api.webRequest) {
        try { api.webRequest.onBeforeRequest.removeListener(this.onBeforeRequest); } catch {}
        try { api.webRequest.onHeadersReceived.removeListener(this.onHeadersReceived); } catch {}
        try { api.webRequest.onCompleted.removeListener(this.onReqDone); } catch {}
        try { api.webRequest.onErrorOccurred.removeListener(this.onReqDone); } catch {}
      }
      for (const f of [...this.activeFilters]) {
        try { f.disconnect(); } catch {}
      }
      this.activeFilters.clear();
      this.reqMeta.clear();
      for (const s of [...this.sessions.values()]) this.disposeSession(s);
      for (const p of this.pendingDemux.values()) p.demux.dispose();
      this.pendingDemux.clear();
    }

    disposeSession(sess) {
      const k = this.sessionKey(sess.tabId, sess.frameId, sess.mediaId);
      this.sessions.delete(k);
      sess.dispose();
    }

    disposeTab(tabId) {
      for (const s of [...this.sessions.values()]) {
        if (s.tabId === tabId) this.disposeSession(s);
      }
      for (const [k, p] of [...this.pendingDemux.entries()]) {
        if (k.startsWith(tabId + ':')) {
          p.demux.dispose();
          this.pendingDemux.delete(k);
        }
      }
    }

    onTabRemoved(tabId) {
      this.allowedTabOrigins.delete(tabId);
      this.disposeTab(tabId);
    }

    postToFrame(tabId, frameId, msg) {
      const entry = this.ports.get(this.frameKey(tabId, frameId));
      if (!entry) return;
      try { entry.port.postMessage(msg); } catch {}
    }

    onConnect(port) {
      if (!port || port.name !== 'ace-iso' || !port.sender || !port.sender.tab) return;
      const tabId = port.sender.tab.id;
      const frameId = port.sender.frameId ?? 0;
      const pageOrigin = AceSites.originOf(port.sender.url || '');
      const fKey = this.frameKey(tabId, frameId);

      // Предыдущий порт того же фрейма (если переподключился)
      const prev = this.ports.get(fKey);
      if (prev && prev.port !== port) {
        try { prev.port.disconnect(); } catch {}
      }
      this.ports.set(fKey, { port, pageOrigin, tabId, frameId });

      port.onMessage.addListener(msg => {
        if (!msg || typeof msg !== 'object') return;
        if (msg.type === 'iso-sync') {
          this.handleSync(tabId, frameId, pageOrigin, msg);
        } else if (msg.type === 'iso-drop') {
          const s = this.sessions.get(this.sessionKey(tabId, frameId, msg.mediaId));
          if (s) this.disposeSession(s);
        } else if (msg.type === 'iso-ab') {
          for (const s of this.sessions.values()) {
            if (s.tabId === tabId && s.frameId === frameId) s.setAbBypass(!!msg.value);
          }
        }
      });

      port.onDisconnect.addListener(() => {
        const cur = this.ports.get(fKey);
        if (cur && cur.port === port) this.ports.delete(fKey);
        for (const s of [...this.sessions.values()]) {
          if (s.tabId === tabId && s.frameId === frameId) this.disposeSession(s);
        }
      });
    }

    handleSync(tabId, frameId, pageOrigin, msg) {
      if (!this.isEnabledForTab(tabId) || !msg.mediaId) return;
      const normUrl = normalizeMediaUrl(msg.srcUrl);
      if (!normUrl) return;
      const sKey = this.sessionKey(tabId, frameId, msg.mediaId);
      let sess = this.sessions.get(sKey);
      if (sess && sess.srcUrl !== normUrl) {
        this.disposeSession(sess);
        sess = null;
      }
      if (!sess) {
        sess = new IsoSession(this, tabId, frameId, msg.mediaId, pageOrigin, normUrl);
        this.sessions.set(sKey, sess);
        // Проверяем, не начал ли filterResponseData уже парсить этот URL
        const pKey = this.pendingKey(tabId, frameId, normUrl);
        const pend = this.pendingDemux.get(pKey);
        if (pend) {
          this.pendingDemux.delete(pKey);
          pend.sess = sess;
          sess.metrics.requestsFiltered += pend.requestsFiltered;
          sess.metrics.bytesFiltered += pend.bytesFiltered;
          sess.attachDemux(pend.demux);
        }
      }
      sess.onSync(msg);
    }

    requestAllowed(d) {
      if (!this.active || !this.settings || d.tabId < 0) return false;
      const excl = this.settings.excludedSites || AceSites.DEFAULT_EXCLUSIONS;
      const topInfo = this.allowedTabOrigins.get(d.tabId);
      if (topInfo && !topInfo.allowed) return false;
      const docOrig = AceSites.originOf(d.documentUrl || d.originUrl);
      if (!docOrig || AceSites.isExcluded(docOrig, excl)) return false;
      if (Array.isArray(d.frameAncestors)) {
        for (const a of d.frameAncestors) {
          if (a && a.url && AceSites.isExcluded(a.url, excl)) return false;
        }
      }
      if (this.settings.mode === 'allowlist') {
        const list = this.settings.allowedSites || [];
        if (!list.includes(docOrig)) return false;
        if (topInfo && topInfo.topOrigin && !list.includes(topInfo.topOrigin)) return false;
      }
      // Перехватываем только если в этом фрейме подключён наш доверенный релей или вкладка разрешена
      const fKey = this.frameKey(d.tabId, d.frameId ?? 0);
      if (!this.ports.has(fKey) && !topInfo) return false;
      return true;
    }

    onBeforeRequest(d) {
      if (!this.active || d.type !== 'media' || d.tabId < 0) return;
      this.stats.beforeReq++;
      if (!this.requestAllowed(d)) return;
      const norm = normalizeMediaUrl(d.url);
      if (!norm) return;
      if (!this.reqMeta.has(d.requestId)) {
        this.reqMeta.set(d.requestId, { tabId: d.tabId, frameId: d.frameId ?? 0, initialUrl: norm });
      }
    }

    onReqDone(d) {
      this.reqMeta.delete(d.requestId);
    }

    prunePending() {
      const now = Date.now();
      for (const [k, v] of this.pendingDemux.entries()) {
        if (now - v.createdAt > PENDING_TTL_MS || this.pendingDemux.size > MAX_PENDING_DEMUX) {
          v.demux.dispose();
          this.pendingDemux.delete(k);
        }
      }
    }

    findTargetForMedia(tabId, frameId, initialUrl) {
      // 1. Ищем уже существующую сессию с таким же initialUrl
      for (const s of this.sessions.values()) {
        if (s.tabId === tabId && s.frameId === frameId && s.srcUrl === initialUrl) {
          if (!s.demux) s.attachDemux(new AceMp4AudioDemux.Demuxer());
          return { sess: s, demux: s.demux, requestsFiltered: 0, bytesFiltered: 0 };
        }
      }
      // 2. Иначе кладём в pendingDemux — сессия заберёт сразу при первом iso-sync и привяжет slot.sess
      this.prunePending();
      const pKey = this.pendingKey(tabId, frameId, initialUrl);
      let slot = this.pendingDemux.get(pKey);
      if (!slot) {
        slot = { sess: null, demux: new AceMp4AudioDemux.Demuxer(), createdAt: Date.now(), requestsFiltered: 0, bytesFiltered: 0 };
        this.pendingDemux.set(pKey, slot);
      }
      return slot;
    }

    onHeadersReceived(d) {
      if (!this.active || d.type !== 'media' || d.tabId < 0) return;
      if (d.statusCode !== 200 && d.statusCode !== 206) return;
      this.stats.hdrRecv++;
      if (!this.requestAllowed(d)) { this.stats.skipAllow++; return; }

      const meta = this.reqMeta.get(d.requestId) || {
        tabId: d.tabId,
        frameId: d.frameId ?? 0,
        initialUrl: normalizeMediaUrl(d.url),
      };
      if (!meta.initialUrl) return;

      const docOrig = AceSites.originOf(d.documentUrl || d.originUrl);
      const targetOrig = AceSites.originOf(d.url);
      if (docOrig && targetOrig && docOrig === targetOrig) { this.stats.skipSameOrig++; return; } // same-origin обрабатывает captureStream

      const headers = d.responseHeaders || [];
      const acaoHdr = headers.find(h => h.name && h.name.toLowerCase() === 'access-control-allow-origin');
      const acaoVal = acaoHdr ? String(acaoHdr.value || '').trim() : '';
      const autoCorsOn = !!(
        this.settings.autoCorsGlobal ||
        (docOrig && Array.isArray(this.settings.autoCorsSites) && this.settings.autoCorsSites.includes(docOrig))
      );
      if (autoCorsOn && (acaoVal === '*' || (docOrig && acaoVal === docOrig))) {
        this.stats.skipCors++;
        return; // CORS-ready ресурс при включённом Auto-CORS обработает штатный captureStream
      }

      const ctHdr = headers.find(h => h.name && h.name.toLowerCase() === 'content-type');
      const ct = ctHdr ? String(ctHdr.value || '').split(';')[0].trim().toLowerCase() : '';
      if (ct && !ALLOWED_CT.includes(ct)) { this.stats.skipCt++; return; }

      let startOffset = 0;
      let totalSize = 0;
      const crHdr = headers.find(h => h.name && h.name.toLowerCase() === 'content-range');
      if (crHdr) {
        const m = /bytes\s+(\d+)-(\d+)\/(\d+|\*)/i.exec(String(crHdr.value || ''));
        if (m) {
          startOffset = Number(m[1]) || 0;
          totalSize = m[3] !== '*' ? Number(m[3]) : 0;
        }
      }

      const slot = this.findTargetForMedia(meta.tabId, meta.frameId, meta.initialUrl);
      const demux = slot.demux;
      if (!demux || demux.failed || demux.encrypted) return;
      if (slot.sess) slot.sess.metrics.requestsFiltered++;
      else slot.requestsFiltered++;

      let filter;
      try {
        filter = api.webRequest.filterResponseData(d.requestId);
      } catch {
        return;
      }
      this.activeFilters.add(filter);
      this.stats.filtered++;
      let cursor = startOffset;

      filter.ondata = ev => {
        try {
          if (this.active && demux && !demux.failed && !demux.encrypted) {
            const u8 = new Uint8Array(ev.data);
            const becameReady = demux.feedRange(cursor, u8, totalSize);
            cursor += u8.byteLength;
            const sess = slot.sess;
            if (sess && !sess.disposed) {
              sess.metrics.bytesFiltered += u8.byteLength;
              if (becameReady) sess.onDemuxReady();
              else if (demux.encrypted || demux.failed) sess.failOpen(demux.failReason || 'demux_failed');
              else if (demux.moovParsed) sess.pumpDecodeAndSchedule();
            } else {
              slot.bytesFiltered += u8.byteLength;
            }
          }
        } catch {
          // Ошибка парсинга НИКОГДА не должна прерывать pass-through байт в <video>!
        } finally {
          try { filter.write(ev.data); } catch {}
        }
      };

      const finish = () => {
        this.activeFilters.delete(filter);
        try { filter.disconnect(); } catch {}
      };
      filter.onstop = finish;
      filter.onerror = finish;
    }

    getDiagnostics() {
      const list = [];
      for (const s of this.sessions.values()) list.push(s.getDiagSnapshot());
      return {
        active: this.active,
        hooked: this.hooked,
        portsCount: this.ports.size,
        pendingCount: this.pendingDemux.size,
        activeFiltersCount: this.activeFilters.size,
        stats: { ...this.stats },
        sessions: list,
      };
    }
  }

  return new Manager();
})();

globalThis.__aceIsoMgr = AceIsoAudio;
globalThis.__aceIsoDiag = () => AceIsoAudio.getDiagnostics();
