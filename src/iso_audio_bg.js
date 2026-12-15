/*
 * Audio Compressor Everywhere — Isolated Extension Audio Pipeline (background).
 *
 * Изолированная обработка progressive MP4 аудио внутри контекста расширения
 * (moz-extension://) через webRequest.filterResponseData + WebCodecs AudioDecoder
 * + непрерывный AudioWorklet ring-buffer рендерер (iso_audio_worklet.js) +
 * общий DSP-граф ACE (src/core/dsp.js).
 *
 * Жизненный цикл восстановления (2.4.2):
 *   - Чёткий конечный автомат recoveryState:
 *     init -> ready -> active <-> buffering / paused / waiting_data / ab_bypass -> failed_permanent.
 *   - События seeking/seeked обрабатываются ДО ветки waiting/paused и немедленно сбрасывают
 *     устаревшие PCM-данные, исключая проигрывание старого буфера после перемотки.
 *   - При временном отсутствии данных (seek за пределы скачанного, длительный starvation >1.5с)
 *     сессия переходит в waiting_data (нативный звук возвращается с сохранением userMuted,
 *     без двойного вывода и без зацикливания reset) и автоматически восстанавливается,
 *     как только в demux приходят последовательные сэмплы на текущем mediaTime (включая Range 206
 *     как по исходному URL, так и напрямую по конечному CDN URL после кэшированного 302).
 *
 * Инварианты безопасности и отказоустойчивости:
 *   - НИКОГДА не модифицирует заголовки Access-Control-Allow-Origin для страницы;
 *   - НИКОГДА не передаёт байты, PCM или redirect-URL странице;
 *   - filter.write(ev.data) всегда выполняется сквозным pass-through в try/finally;
 *   - при DRM (pssh/sinf/enca/encv/schm/tenc) немедленно переходит в failed_permanent (fail-open).
 */
const AceIsoAudio = (() => {
  'use strict';

  const api = globalThis.browser || globalThis.chrome;

  const DECODE_TARGET_SEC = 1.35; // целевой запас аудио в ring buffer (в лимите <= 1.25 МБ)
  const MAX_IN_FLIGHT_DECODES = 12;
  const MIN_START_BUFFER_SEC = 0.12; // минимум 120 мс в буфере до мьюта нативного элемента
  const MIN_CONTIGUOUS_SAMPLES = 5; // ~110 мс сжатых сэмплов для чистого старта/восстановления
  const DRIFT_DEADBAND_SEC = 0.018; // ±18 мс — 0% модуляции скорости
  const DRIFT_HARD_RESYNC_SEC = 0.35; // >350 мс — плавный flush + fade-in (меньшие дрифты сводятся мягким PLL)
  const PLL_GAIN = 0.15;
  const PLL_MAX_ADJUST = 0.005; // ±0.5% (< 9 центов — незаметно на слух)
  const STARVATION_FAILOPEN_MS = 1500;
  const RECOVERY_COOLDOWN_MS = 180;
  const PAUSE_SUSPEND_MS = 4000;
  const PENDING_TTL_MS = 60000;
  const MAX_PENDING_DEMUX = 16;
  const MAX_FINAL_URL_MAP = 64;

  const ALLOWED_CT = ['video/mp4', 'audio/mp4', 'application/octet-stream', 'binary/octet-stream'];
  const PERMANENT_REASONS = new Set([
    'drm_encrypted',
    'not_mp4',
    'fragmented_mp4_unsupported',
    'no_supported_audio_track',
    'unsupported_webcodecs',
    'audiocontext_suspended',
    'decoder_configure_error',
    'disposed',
  ]);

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
    const resolved = acResolveProfileEntry(base.profiles, pageOrigin);
    return resolved.profile ? acApplyProfileOver(base, resolved.profile) : base;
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
      this.worklet = null;
      this.dsp = null;
      this.inAn = null;
      this.outAn = null;
      this.outGain = null;
      this.decoder = null;
      this.graphPromise = null;

      this.streamSeq = 1;
      this.recoveringSeq = 0; // защита от повторного resetStream пока набираются первые 120 мс
      this.nextDecodeIdx = 0;
      this.inFlightDecodes = 0;
      this.decodeSeqQueue = [];
      this.streamStartSec = 0;
      this.pushedUntilSec = 0;
      this.streamPushedFrames = 0;
      this.streamSrcSr = 48000;

      // Телеметрия от AudioWorklet
      this.hasTelemetry = false;
      this.lastTelemetryAt = 0;
      this.workletPlayheadSec = 0;
      this.workletBufferedMs = 0;
      this.workletBufferedBytes = 0;
      this.maxDecodedPcmBytes = 0;
      this.underruns = 0;
      this.overruns = 0;
      this.clippedSamples = 0;
      this.framesRendered = 0;

      this.mediaPaused = true;
      this.mediaWaiting = false;
      this.mediaSeeking = false;
      this.mediaTime = 0;
      this.playbackRate = 1;
      this.volume = 1;
      this.userMuted = false;
      this.abBypass = false;

      // Состояние локального шумоподавления речи (ACE 2.6)
      this.voiceDenoiseWanted = false;
      this.denoiseAppliedEnabled = null;
      this.denoiseSentModule = false;
      this.denoiseReady = false;
      this.denoiseActive = false;
      this.denoiseFailed = false;
      this.denoiseFailReason = null;
      this.denoiseMono = false;
      this.denoiseWasmBytes = 0;
      this.denoiseFrames = 0;
      this.denoiseCrossfades = 0;

      // Состояние жизненного цикла и восстановления
      this.recoveryState = 'init';
      this.permanentFail = false;
      this.wasEverActive = false;
      this.pendingSeek = false;
      this.pendingSeekSec = 0;
      this.recoveryStartedAt = 0;
      this.recoveryReadyAt = 0;

      this.filteredDrift = 0;
      this.rateAdjust = 0;
      this.activeAudio = false;
      this.awaitingRefill = false;
      this.emptySince = 0;
      this.suspendedByPause = false;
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
        acSampleRate: 0,
        codec: null,
        sampleRate: 0,
        channels: 0,
        samplesDecoded: 0,
        resyncCount: 0,
        recoveriesCount: 0,
        lastRecoveryMs: null,
        seekCount: 0,
        starvationCount: 0,
        driftMs: [],
        decErr: null,
        failReason: null,
        activatedAt: 0,
        bytesFiltered: 0,
        requestsFiltered: 0,
        rangeRequestsFiltered: 0,
      };
    }

    attachDemux(demux) {
      if (this.demux === demux) return;
      this.demux = demux;
      if (demux) {
        demux.setFocusSec(this.mediaTime);
        if (demux.encrypted || demux.failed) {
          this.failOpen(demux.failReason || 'demux_failed', false);
          return;
        }
        if (demux.moovParsed && demux.track) this.onDemuxReady();
      }
    }

    onDemuxReady() {
      if (this.disposed || this.permanentFail || !this.demux || !this.demux.track || this.demux.encrypted) return;
      this.metrics.codec = this.demux.track.codec;
      this.metrics.sampleRate = this.demux.track.sampleRate;
      this.metrics.channels = this.demux.track.channels;
      if (this.recoveryState === 'init') this.recoveryState = 'ready';
      if (this.abBypass || !this.mgr.isEnabledForTab(this.tabId)) return;
      this.ensureAudioGraph().then(ok => {
        if (!ok || this.disposed || this.permanentFail) return;
        this.initDecoder();
        if (!this.activeAudio) {
          this.tryRecoverIfReady();
        } else {
          this.pumpDecode();
        }
      });
    }

    onDataArrived() {
      if (this.disposed || this.permanentFail || !this.demux || !this.demux.moovParsed || this.demux.encrypted) return;
      if (this.activeAudio) {
        this.pumpDecode();
      } else {
        this.tryRecoverIfReady();
      }
    }

    ensureAudioGraph() {
      if (this.disposed || this.permanentFail) return Promise.resolve(false);
      if (this.ac && this.worklet) {
        if (this.ac.state === 'suspended' && !this.mediaPaused && !this.abBypass) {
          return this.ac.resume().then(() => {
            this.metrics.acState = this.ac ? this.ac.state : null;
            return !!(this.ac && this.ac.state === 'running');
          }).catch(() => false);
        }
        this.metrics.acState = this.ac.state;
        return Promise.resolve(this.ac.state === 'running');
      }
      if (this.graphPromise) return this.graphPromise;

      this.graphPromise = (async () => {
        if (typeof AudioContext !== 'function' || typeof AudioDecoder !== 'function' || typeof AudioWorkletNode !== 'function') {
          this.failOpen('unsupported_webcodecs', false);
          return false;
        }
        let ac = null;
        try {
          ac = new AudioContext();
          if (ac.state === 'suspended') await ac.resume().catch(() => {});
          this.metrics.acState = ac.state;
          this.metrics.acSampleRate = ac.sampleRate;
          if (ac.state !== 'running') {
            try { ac.close(); } catch {}
            this.failOpen('audiocontext_suspended', false);
            return false;
          }
          if (this.disposed) {
            try { ac.close(); } catch {}
            return false;
          }
          await ac.audioWorklet.addModule(api.runtime.getURL('iso_audio_worklet.js'));
          if (this.disposed) {
            try { ac.close(); } catch {}
            return false;
          }
          const worklet = new AudioWorkletNode(ac, 'ace-iso-processor', {
            numberOfInputs: 0,
            numberOfOutputs: 1,
            outputChannelCount: [2],
          });
          worklet.port.onmessage = ev => this.onWorkletMessage(ev.data);

          const dsp = acCreateDsp(ac);
          const eff = effectiveDspSettings(this.mgr.settings, this.pageOrigin);
          acApplyDsp(dsp, eff, false);
          const inAn = ac.createAnalyser();
          inAn.fftSize = 1024;
          const outAn = ac.createAnalyser();
          outAn.fftSize = 1024;
          const outGain = ac.createGain();
          outGain.gain.value = this.userMuted ? 0 : this.volume;

          worklet.connect(inAn);
          inAn.connect(dsp.input);
          dsp.output.connect(outAn);
          outAn.connect(outGain);
          outGain.connect(ac.destination);

          this.ac = ac;
          this.worklet = worklet;
          this.dsp = dsp;
          this.inAn = inAn;
          this.outAn = outAn;
          this.outGain = outGain;
          this.voiceDenoiseWanted = eff.voiceDenoise === true;
          this.denoiseAppliedEnabled = null;
          this.denoiseSentModule = false;
          this.worklet.port.postMessage({ type: 'flush', seq: this.streamSeq });
          this.syncDenoiseConfig();
          return true;
        } catch (e) {
          if (ac) try { ac.close(); } catch {}
          this.failOpen('worklet_init_error:' + String(e), false);
          return false;
        } finally {
          this.graphPromise = null;
        }
      })();
      return this.graphPromise;
    }

    onWorkletMessage(msg) {
      if (this.disposed || !msg || msg.type !== 'telemetry') return;
      if (msg.seq !== this.streamSeq) return;
      this.hasTelemetry = !!msg.hasStream;
      this.lastTelemetryAt = Date.now();
      this.workletPlayheadSec = msg.playheadSec || 0;
      this.workletBufferedMs = msg.bufferedMs || 0;
      this.workletBufferedBytes = msg.bufferedBytes || 0;
      if (this.workletBufferedBytes > this.maxDecodedPcmBytes) {
        this.maxDecodedPcmBytes = this.workletBufferedBytes;
      }
      this.underruns = msg.underruns || 0;
      this.overruns = msg.overruns || 0;
      this.clippedSamples = msg.clippedSamples || 0;
      this.framesRendered = msg.framesRendered || 0;

      const prevDnActive = this.denoiseActive;
      const prevDnFailed = this.denoiseFailed;
      this.denoiseReady = !!msg.denoiseReady;
      this.denoiseActive = !!msg.denoiseActive;
      this.denoiseMono = !!msg.denoiseMono;
      this.denoiseWasmBytes = msg.denoiseWasmBytes || 0;
      this.denoiseFrames = msg.denoiseFrames || 0;
      this.denoiseCrossfades = msg.denoiseCrossfades || 0;
      if (msg.denoiseFailed) {
        this.denoiseFailed = true;
        this.denoiseFailReason = msg.denoiseFailReason || 'worklet_wasm_error';
      } else if (this.denoiseActive || !this.voiceDenoiseWanted) {
        this.denoiseFailed = false;
        this.denoiseFailReason = null;
      }
      if (this.activeAudio && (prevDnActive !== this.denoiseActive || prevDnFailed !== this.denoiseFailed)) {
        this.postIsoState(true);
      }

      if (this.activeAudio && !this.mediaPaused && !this.mediaWaiting && !this.mediaSeeking) {
        if (this.workletBufferedMs === 0 || msg.starvedMs > 0) {
          if (!this.emptySince) this.emptySince = Date.now();
          if (msg.starvedMs > STARVATION_FAILOPEN_MS || Date.now() - this.emptySince >= STARVATION_FAILOPEN_MS) {
            this.metrics.starvationCount++;
            this.suspendToNative('buffer_starvation');
            return;
          }
        } else if (this.workletBufferedMs >= 40) {
          this.emptySince = 0;
        }
      } else {
        this.emptySince = 0;
      }
      if (!this.mediaPaused && !this.mediaWaiting && !this.mediaSeeking && !this.abBypass) {
        this.pumpDecode();
      }
    }

    applySettings(settings) {
      const eff = effectiveDspSettings(settings, this.pageOrigin);
      if (this.dsp) acApplyDsp(this.dsp, eff, false);
      const wantDn = eff.voiceDenoise === true;
      if (wantDn !== this.voiceDenoiseWanted) {
        this.voiceDenoiseWanted = wantDn;
        this.syncDenoiseConfig();
      }
    }

    postIsoState(active, reason = null) {
      const msg = {
        type: 'iso-state',
        mediaId: this.mediaId,
        active: !!active,
        denoiseActive: !!this.denoiseActive,
        denoiseReady: !!this.denoiseReady,
        denoiseFailed: !!this.denoiseFailed,
        denoiseMono: !!this.denoiseMono,
      };
      if (active && this.demux && this.demux.track) msg.codec = this.demux.track.codec;
      if (reason) msg.reason = reason;
      this.mgr.postToFrame(this.tabId, this.frameId, msg);
    }

    syncDenoiseConfig() {
      if (this.disposed || !this.worklet) return;
      if (!this.voiceDenoiseWanted) {
        if (this.denoiseAppliedEnabled !== false) {
          this.denoiseAppliedEnabled = false;
          this.denoiseActive = false;
          this.denoiseFailed = false;
          this.denoiseFailReason = null;
          try { this.worklet.port.postMessage({ type: 'denoise-config', enabled: false }); } catch {}
          if (this.activeAudio) this.postIsoState(true);
        }
        this.mgr.maybeReleaseWasmCache();
        return;
      }

      if (this.denoiseSentModule && this.denoiseAppliedEnabled === true) {
        return;
      }

      this.denoiseAppliedEnabled = true;
      this.mgr.ensureWasmModule().then(mod => {
        if (this.disposed || !this.worklet || !this.voiceDenoiseWanted) return;
        this.denoiseSentModule = true;
        this.denoiseFailed = false;
        this.denoiseFailReason = null;
        this.worklet.port.postMessage({ type: 'denoise-config', enabled: true, module: mod });
      }).catch(e => {
        if (this.disposed) return;
        this.denoiseFailed = true;
        this.denoiseFailReason = String((e && e.message) || e);
        this.denoiseActive = false;
        this.denoiseAppliedEnabled = false;
        if (this.activeAudio) this.postIsoState(true);
      });
    }

    initDecoder() {
      if (this.disposed || this.permanentFail || !this.demux || !this.demux.track || this.demux.encrypted) return;
      if (this.decoder && this.decoder.state === 'configured') return;
      if (this.decoder) {
        try { this.decoder.close(); } catch {}
        this.decoder = null;
      }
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
              const itemSeq = this.decodeSeqQueue.length ? this.decodeSeqQueue.shift() : this.streamSeq;
              this.inFlightDecodes = Math.max(0, this.inFlightDecodes - 1);
              if (this.disposed || !this.worklet || itemSeq !== this.streamSeq) return;

              const ch = audioData.numberOfChannels;
              const frames = audioData.numberOfFrames;
              const sr = audioData.sampleRate;
              const tsSec = audioData.timestamp / 1e6;

              const ch0 = new Float32Array(frames);
              audioData.copyTo(ch0, { planeIndex: 0, format: 'f32-planar' });
              let ch1 = null;
              const transfer = [ch0.buffer];
              if (ch > 1) {
                ch1 = new Float32Array(frames);
                audioData.copyTo(ch1, { planeIndex: 1, format: 'f32-planar' });
                transfer.push(ch1.buffer);
              }

              if (this.streamPushedFrames === 0) {
                this.streamStartSec = tsSec;
                this.streamSrcSr = sr;
                this.metrics.sampleRate = sr;
                this.metrics.channels = ch;
              }
              this.streamPushedFrames += frames;
              this.pushedUntilSec = tsSec + frames / sr;
              const approxBufBytes = Math.min(163840, Math.round(Math.max(0, this.pushedUntilSec - (this.hasTelemetry ? this.workletPlayheadSec : this.streamStartSec)) * sr)) * 8;
              if (approxBufBytes > this.maxDecodedPcmBytes) this.maxDecodedPcmBytes = approxBufBytes;
              this.metrics.samplesDecoded++;

              this.worklet.port.postMessage({
                type: 'push',
                seq: itemSeq,
                ch0,
                ch1,
                sr,
                tsSec,
              }, transfer);

              const minFrames = Math.round(sr * MIN_START_BUFFER_SEC);
              const refillFrames = Math.round(sr * 0.08);
              const nearEnd = this.demux && this.demux.track && this.nextDecodeIdx >= this.demux.track.count;
              if (
                this.activeAudio &&
                this.awaitingRefill &&
                (this.streamPushedFrames >= refillFrames || (nearEnd && this.streamPushedFrames > 0)) &&
                !this.mediaPaused &&
                !this.mediaWaiting &&
                !this.mediaSeeking &&
                !this.abBypass
              ) {
                this.awaitingRefill = false;
                const latency = this.ac ? (this.ac.outputLatency || this.ac.baseLatency || 0) : 0;
                this.postWorkletSync(true, this.mediaTime + latency * this.playbackRate);
              } else if (
                !this.activeAudio &&
                (this.streamPushedFrames >= minFrames || (nearEnd && this.streamPushedFrames > 0)) &&
                !this.mediaPaused &&
                !this.mediaWaiting &&
                !this.mediaSeeking &&
                !this.abBypass &&
                this.mgr.isEnabledForTab(this.tabId)
              ) {
                this.activateOutput();
              }
            } catch (e) {
              this.metrics.decErr = String(e);
              this.suspendToNative('decoder_output_error');
            } finally {
              try { audioData.close(); } catch {}
            }
          },
          error: e => {
            this.metrics.decErr = String(e);
            this.decoder = null;
            this.suspendToNative('decoder_error');
          },
        });
        this.decoder.configure(cfg);
      } catch (e) {
        this.metrics.decErr = String(e);
        this.failOpen('decoder_configure_error', false);
      }
    }

    flushWorkletOnly() {
      this.streamSeq++;
      this.recoveringSeq = 0;
      this.hasTelemetry = false;
      this.streamPushedFrames = 0;
      this.workletBufferedMs = 0;
      this.workletBufferedBytes = 0;
      this.inFlightDecodes = 0;
      this.decodeSeqQueue = [];
      this.filteredDrift = 0;
      this.rateAdjust = 0;
      this.emptySince = 0;
      if (this.worklet) {
        try { this.worklet.port.postMessage({ type: 'flush', seq: this.streamSeq }); } catch {}
      }
    }

    resetStream(mediaSec, countResync) {
      this.flushWorkletOnly();
      this.streamStartSec = mediaSec;
      this.pushedUntilSec = mediaSec;
      this.recoveringSeq = this.streamSeq;

      if (this.demux && this.demux.track && !this.demux.encrypted) {
        if (!this.decoder || this.decoder.state !== 'configured') {
          this.initDecoder();
        } else {
          try {
            this.decoder.reset();
            const track = this.demux.track;
            const cfg = { codec: track.codec, sampleRate: track.sampleRate, numberOfChannels: track.channels };
            if (track.description) cfg.description = track.description;
            this.decoder.configure(cfg);
          } catch {
            this.decoder = null;
            this.initDecoder();
          }
        }
        this.nextDecodeIdx = this.demux.findSampleBySec(mediaSec);
      }
      if (countResync) this.metrics.resyncCount++;
      this.pumpDecode();
    }

    postWorkletSync(playing, alignSec = null) {
      if (!this.worklet) return;
      const msg = {
        type: 'sync',
        playing: !!playing,
        playbackRate: this.playbackRate,
        rateAdjust: this.rateAdjust,
      };
      if (Number.isFinite(alignSec)) msg.alignSec = alignSec;
      this.worklet.port.postMessage(msg);
    }

    // Временный fail-open на нативный звук (при seek за пределы скачанного или starvation):
    // demux сохраняется, при поступлении данных на mediaTime сессия автоматически восстановится.
    suspendToNative(reason) {
      if (reason) this.metrics.failReason = reason;
      const wasActive = this.activeAudio;
      this.activeAudio = false;
      this.awaitingRefill = false;
      this.recoveryState = 'waiting_data';
      this.recoveryStartedAt = Date.now();
      this.recoveryReadyAt = this.recoveryStartedAt + RECOVERY_COOLDOWN_MS;
      this.postWorkletSync(false);
      if (this.outGain && this.ac) {
        try { this.outGain.gain.setTargetAtTime(0, this.ac.currentTime, 0.012); } catch {}
      }
      clearInterval(this.pumpTimer);
      clearInterval(this.hbTimer);
      this.pumpTimer = 0;
      this.hbTimer = 0;
      this.flushWorkletOnly();
      if (wasActive || reason) {
        this.postIsoState(false, reason || 'waiting_data');
      }
    }

    tryRecoverIfReady() {
      if (this.disposed || this.permanentFail || this.activeAudio || this.abBypass) return false;
      if (this.mediaPaused || this.mediaWaiting || this.mediaSeeking) return false;
      if (!this.demux || !this.demux.moovParsed || !this.demux.track || this.demux.encrypted) return false;
      if (!this.mgr.isEnabledForTab(this.tabId)) return false;
      if (Date.now() < this.recoveryReadyAt) return false;

      const startIdx = this.demux.findSampleBySec(this.mediaTime);
      if (!this.demux.hasContiguousSamples(startIdx, MIN_CONTIGUOUS_SAMPLES)) {
        if (this.wasEverActive && this.recoveryState !== 'waiting_data') {
          this.recoveryState = 'waiting_data';
          if (!this.recoveryStartedAt) this.recoveryStartedAt = Date.now();
        }
        return false;
      }

      if (!this.ac || !this.worklet) {
        this.onDemuxReady();
        return true;
      }
      if (this.ac.state === 'suspended') {
        this.ac.resume().then(() => {
          if (!this.disposed) this.tryRecoverIfReady();
        }).catch(() => {});
        return true;
      }

      // Уже запущен набор буфера для этого streamSeq в окрестности mediaTime — просто подкачиваем
      if (
        this.recoveringSeq === this.streamSeq &&
        this.streamPushedFrames > 0 &&
        Math.abs(this.streamStartSec - this.mediaTime) < 0.6
      ) {
        this.pumpDecode();
        return true;
      }

      if (!this.recoveryStartedAt && this.wasEverActive) this.recoveryStartedAt = Date.now();
      this.pendingSeek = false;
      this.resetStream(this.mediaTime + 0.04 * this.playbackRate, this.wasEverActive);
      return true;
    }

    onSync(msg) {
      if (this.disposed || this.permanentFail) return;
      const prevPaused = this.mediaPaused;
      const prevWaiting = this.mediaWaiting;
      const prevRate = this.playbackRate;

      this.mediaPaused = !!msg.paused;
      this.mediaSeeking = !!msg.seeking;
      this.mediaWaiting = !!msg.waiting || this.mediaSeeking;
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

      // КРИТИЧНО: seeking / seeked обрабатываются ДО раннего return при waiting/paused!
      // Никогда не теряем seeked во время буферизации и не проигрываем старый PCM.
      if (msg.seeking && !this.pendingSeek) {
        this.pendingSeek = true;
        this.pendingSeekSec = this.mediaTime;
        this.metrics.seekCount++;
        this.postWorkletSync(false);
        this.flushWorkletOnly();
      }
      if (msg.seeked) {
        if (!this.pendingSeek) this.metrics.seekCount++;
        this.pendingSeek = true;
        this.pendingSeekSec = this.mediaTime;
        this.postWorkletSync(false);
        this.flushWorkletOnly();
      }

      if (this.mediaPaused || this.mediaWaiting) {
        this.postWorkletSync(false);
        this.emptySince = 0;
        if (this.mediaPaused) {
          this.recoveryState = 'paused';
          if (!this.pauseSuspendTimer) {
            this.pauseSuspendTimer = setTimeout(() => {
              this.pauseSuspendTimer = 0;
              if (this.mediaPaused && !this.disposed) {
                this.suspendedByPause = true;
                this.flushWorkletOnly();
                if (this.ac && this.ac.state === 'running') this.ac.suspend().catch(() => {});
              }
            }, PAUSE_SUSPEND_MS);
          }
        } else {
          this.recoveryState = 'buffering';
          if (!this.recoveryStartedAt && this.wasEverActive) this.recoveryStartedAt = Date.now();
        }
        return;
      }

      if (this.pauseSuspendTimer) {
        clearTimeout(this.pauseSuspendTimer);
        this.pauseSuspendTimer = 0;
      }

      if (this.ac && this.ac.state === 'suspended') {
        const wasLongPause = this.suspendedByPause;
        this.suspendedByPause = false;
        this.ac.resume().then(() => {
          if (this.disposed || this.mediaPaused || this.mediaWaiting || this.abBypass) return;
          if (!this.activeAudio) {
            this.tryRecoverIfReady();
          } else if (wasLongPause || this.pendingSeek || this.streamPushedFrames === 0) {
            this.handleActiveSeekOrRefill();
          } else {
            this.recoveryState = 'active';
            this.postWorkletSync(true);
          }
        }).catch(() => {});
        return;
      }

      if (this.activeAudio && this.ac && this.ac.state === 'running') {
        if (this.suspendedByPause || this.pendingSeek || this.streamPushedFrames === 0) {
          this.suspendedByPause = false;
          this.handleActiveSeekOrRefill();
          return;
        }
        if (this.hasTelemetry) {
          const telAgeSec = Math.max(0, Math.min(0.25, (Date.now() - this.lastTelemetryAt) / 1000));
          const latency = (this.ac.outputLatency || this.ac.baseLatency || 0);
          const estPlayhead = this.workletPlayheadSec + (telAgeSec - latency) * this.playbackRate;
          const drift = this.mediaTime - estPlayhead;
          const absDrift = Math.abs(drift);
          const jumpedBack = this.mediaTime < estPlayhead - 0.45;

          if (!prevPaused && !prevWaiting && !jumpedBack && prevRate === this.playbackRate) {
            if (this.metrics.driftMs.length < 240) {
              this.metrics.driftMs.push(+(absDrift * 1000).toFixed(1));
            }
          }

          if (jumpedBack || absDrift > DRIFT_HARD_RESYNC_SEC) {
            const targetIdx = this.demux && this.demux.track ? this.demux.findSampleBySec(this.mediaTime) : -1;
            if (targetIdx >= 0 && this.demux.hasContiguousSamples(targetIdx, MIN_CONTIGUOUS_SAMPLES)) {
              this.awaitingRefill = true;
              this.resetStream(this.mediaTime, true);
              return;
            }
            // Данных в demux на целевую позицию ещё нет — не зацикливаем reset, ждём или временно уходим в waiting_data
            if (!this.emptySince) this.emptySince = Date.now();
            if (Date.now() - this.emptySince >= STARVATION_FAILOPEN_MS) {
              this.metrics.starvationCount++;
              this.suspendToNative('buffer_starvation');
              return;
            }
            this.postWorkletSync(false);
            return;
          }

          this.filteredDrift = prevPaused || prevWaiting ? drift : this.filteredDrift * 0.65 + drift * 0.35;
          if (Math.abs(this.filteredDrift) <= DRIFT_DEADBAND_SEC) {
            this.rateAdjust = 0;
          } else {
            this.rateAdjust = Math.max(-PLL_MAX_ADJUST, Math.min(PLL_MAX_ADJUST, this.filteredDrift * PLL_GAIN));
          }
        }
        this.recoveryState = 'active';
        if (!this.awaitingRefill) this.postWorkletSync(true);
        this.pumpDecode();
      } else {
        this.tryRecoverIfReady();
      }
    }

    handleActiveSeekOrRefill() {
      const targetSec = this.mediaTime;
      const startIdx = this.demux && this.demux.track ? this.demux.findSampleBySec(targetSec) : -1;
      if (startIdx >= 0 && this.demux.hasContiguousSamples(startIdx, MIN_CONTIGUOUS_SAMPLES)) {
        const hadSeek = this.pendingSeek;
        this.pendingSeek = false;
        const wasBuffering = this.recoveryState === 'buffering';
        this.awaitingRefill = true;
        this.resetStream(targetSec + 0.04 * this.playbackRate, hadSeek);
        this.recoveryState = 'active';
        if (wasBuffering && this.recoveryStartedAt) {
          this.metrics.recoveriesCount++;
          this.metrics.lastRecoveryMs = Math.max(0, Date.now() - this.recoveryStartedAt);
          this.recoveryStartedAt = 0;
        }
      } else {
        // После перемотки/буферизации видео уже играет, а новых байтов на targetSec ещё нет:
        // немедленно возвращаем нативный звук (waiting_data), и восстановимся как только придут байты Range 206!
        this.pendingSeek = false;
        this.awaitingRefill = false;
        this.suspendToNative('seeking_wait_data');
      }
    }

    setAbBypass(on) {
      this.abBypass = !!on;
      if (this.abBypass) {
        this.recoveryState = 'ab_bypass';
        this.failOpen('ab_bypass', true);
      } else if (!this.permanentFail && this.demux && this.demux.moovParsed && !this.demux.encrypted) {
        this.metrics.failReason = null;
        this.recoveryState = 'ready';
        this.recoveryReadyAt = 0;
        if (!this.mediaPaused && !this.mediaWaiting) this.tryRecoverIfReady();
      }
    }

    activateOutput() {
      if (this.disposed || this.permanentFail || !this.ac || this.ac.state !== 'running' || !this.worklet || !this.demux || !this.demux.track) return;
      if (this.mediaPaused || this.mediaWaiting || this.mediaSeeking || this.abBypass) return;

      const isRecovery = this.wasEverActive;
      this.wasEverActive = true;
      this.activeAudio = true;
      this.pendingSeek = false;
      this.recoveryState = 'active';
      this.metrics.failReason = null;
      this.metrics.activatedAt = Date.now();
      if (isRecovery) {
        this.metrics.recoveriesCount++;
        if (this.recoveryStartedAt) {
          this.metrics.lastRecoveryMs = Math.max(0, this.metrics.activatedAt - this.recoveryStartedAt);
          this.recoveryStartedAt = 0;
        }
      }
      this.rateAdjust = 0;
      this.filteredDrift = 0;
      const latency = (this.ac.outputLatency || this.ac.baseLatency || 0);
      if (this.outGain) {
        const targetGain = this.userMuted ? 0 : this.volume;
        this.outGain.gain.setTargetAtTime(targetGain, this.ac.currentTime, 0.012);
      }
      this.postWorkletSync(true, this.mediaTime + latency * this.playbackRate);
      this.syncDenoiseConfig();

      this.postIsoState(true);
      if (!this.pumpTimer) {
        this.pumpTimer = setInterval(() => this.pumpDecode(), 80);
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
        denoiseActive: !!this.denoiseActive,
        denoiseReady: !!this.denoiseReady,
        denoiseFailed: !!this.denoiseFailed,
        denoiseMono: !!this.denoiseMono,
      });
    }

    pumpDecode() {
      if (this.disposed || this.permanentFail || !this.demux || !this.demux.track || this.demux.encrypted) return;
      if (this.mediaPaused || this.mediaWaiting || this.mediaSeeking || this.abBypass) return;
      if (!this.decoder || this.decoder.state !== 'configured' || !this.worklet) return;

      const track = this.demux.track;
      const curPlayhead = this.hasTelemetry ? this.workletPlayheadSec : this.streamStartSec;
      const targetSec = Math.max(this.mediaTime, curPlayhead) + DECODE_TARGET_SEC * this.playbackRate;

      while (
        this.nextDecodeIdx < track.count &&
        this.inFlightDecodes < MAX_IN_FLIGHT_DECODES &&
        this.workletBufferedMs < 1800
      ) {
        const idx = this.nextDecodeIdx;
        const sampleSec = track.tsUs[idx] / 1e6;
        if (this.streamPushedFrames > 0 && sampleSec > targetSec) break;
        const raw = this.demux.getSample(idx);
        if (!raw) break;

        this.inFlightDecodes++;
        this.decodeSeqQueue.push(this.streamSeq);
        this.nextDecodeIdx++;
        try {
          this.decoder.decode(new EncodedAudioChunk({
            type: 'key',
            timestamp: track.tsUs[idx],
            duration: track.durUs[idx],
            data: raw,
          }));
        } catch (e) {
          this.inFlightDecodes = Math.max(0, this.inFlightDecodes - 1);
          this.decodeSeqQueue.pop();
          this.metrics.decErr = String(e);
          this.suspendToNative('decode_chunk_error');
          return;
        }
      }
    }

    failOpen(reason, keepDemux = false) {
      const isPermanent = !keepDemux && reason && (PERMANENT_REASONS.has(reason) || String(reason).startsWith('worklet_init_error'));
      if (isPermanent) {
        this.permanentFail = true;
        this.recoveryState = 'failed_permanent';
      }
      if (reason && reason !== 'ab_bypass') this.metrics.failReason = reason;
      const wasActive = this.activeAudio;
      this.activeAudio = false;
      this.awaitingRefill = false;
      this.emptySince = 0;
      this.postWorkletSync(false);
      if (this.outGain && this.ac) {
        try { this.outGain.gain.setTargetAtTime(0, this.ac.currentTime, 0.012); } catch {}
      }
      clearInterval(this.pumpTimer);
      clearInterval(this.hbTimer);
      clearTimeout(this.pauseSuspendTimer);
      this.pumpTimer = 0;
      this.hbTimer = 0;
      this.pauseSuspendTimer = 0;
      if (wasActive || reason) {
        this.postIsoState(false, reason || 'released');
      }
      this.flushWorkletOnly();
    }

    dispose() {
      if (this.disposed) return;
      this.disposed = true;
      this.failOpen('disposed', false);
      if (this.decoder) {
        try { this.decoder.close(); } catch {}
        this.decoder = null;
      }
      if (this.worklet) {
        try { this.worklet.port.onmessage = null; this.worklet.disconnect(); } catch {}
        this.worklet = null;
      }
      if (this.ac) {
        try { this.ac.close(); } catch {}
        this.ac = null;
      }
      this.dsp = null;
      this.inAn = null;
      this.outAn = null;
      this.outGain = null;
      this.denoiseSentModule = false;
      this.denoiseActive = false;
      this.denoiseReady = false;
      this.mgr.maybeReleaseWasmCache();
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
        workletActive: !!this.worklet,
        recoveryState: this.recoveryState,
        recoveriesCount: this.metrics.recoveriesCount,
        lastRecoveryMs: this.metrics.lastRecoveryMs,
        seekCount: this.metrics.seekCount,
        starvationCount: this.metrics.starvationCount,
        abBypass: this.abBypass,
        acState: this.ac ? this.ac.state : this.metrics.acState,
        acSampleRate: this.ac ? this.ac.sampleRate : this.metrics.acSampleRate,
        codec: this.metrics.codec,
        sampleRate: this.metrics.sampleRate,
        channels: this.metrics.channels,
        encrypted: !!(this.demux && this.demux.encrypted),
        moovParsed: !!(this.demux && this.demux.moovParsed),
        moovOffset: this.demux ? this.demux.moovOffset : -1,
        samplesExtracted: this.demux ? this.demux.samplesExtracted : 0,
        samplesDecoded: this.metrics.samplesDecoded,
        bufferedMs: this.workletBufferedMs,
        decodedPcmBytes: this.workletBufferedBytes,
        maxDecodedPcmBytes: this.maxDecodedPcmBytes,
        underruns: this.underruns,
        overruns: this.overruns,
        clippedSamples: this.clippedSamples,
        framesRendered: this.framesRendered,
        requestsFiltered: this.metrics.requestsFiltered,
        rangeRequestsFiltered: this.metrics.rangeRequestsFiltered,
        bytesFiltered: this.metrics.bytesFiltered,
        resyncCount: this.metrics.resyncCount,
        driftSamplesCount: sorted.length,
        maxDriftMs,
        p95DriftMs,
        rateAdjust: +this.rateAdjust.toFixed(5),
        failReason: this.metrics.failReason,
        voiceDenoiseSetting: this.voiceDenoiseWanted,
        denoiseReady: this.denoiseReady,
        denoiseActive: this.denoiseActive,
        denoiseFailed: this.denoiseFailed,
        denoiseFailReason: this.denoiseFailReason,
        denoiseMono: this.denoiseMono,
        denoiseWasmBytes: this.denoiseWasmBytes,
        denoiseFrames: this.denoiseFrames,
        denoiseCrossfades: this.denoiseCrossfades,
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
      this.pendingDemux = new Map(); // "tabId:frameId:normUrl" -> { sess, demux, createdAt, requestsFiltered, rangeRequestsFiltered, bytesFiltered }
      this.finalUrlMap = new Map(); // "tabId:frameId:finalNormUrl" -> initialNormUrl (для Range 206 после кэшированного 302)
      this.reqMeta = new Map(); // requestId -> { tabId, frameId, initialUrl }
      this.activeFilters = new Set();
      this.hooked = false;
      this.wasmModPromise = null;
      this.stats = { beforeReq: 0, hdrRecv: 0, skipAllow: 0, skipSameOrig: 0, skipCors: 0, skipCt: 0, filtered: 0 };

      this.onBeforeRequest = this.onBeforeRequest.bind(this);
      this.onHeadersReceived = this.onHeadersReceived.bind(this);
      this.onReqDone = this.onReqDone.bind(this);
      this.onConnect = this.onConnect.bind(this);
      this.onTabRemoved = this.onTabRemoved.bind(this);

      if (api.runtime && api.runtime.onConnect) api.runtime.onConnect.addListener(this.onConnect);
      if (api.tabs && api.tabs.onRemoved) api.tabs.onRemoved.addListener(this.onTabRemoved);
    }

    ensureWasmModule() {
      if (this.wasmModPromise) return this.wasmModPromise;
      const url = api.runtime.getURL('wasm/ace_rnnoise_wasm.wasm');
      this.wasmModPromise = fetch(url)
        .then(r => {
          if (!r.ok) throw new Error('wasm_http_' + r.status);
          return r.arrayBuffer();
        })
        .then(buf => WebAssembly.compile(buf))
        .catch(e => {
          this.wasmModPromise = null;
          throw e;
        });
      return this.wasmModPromise;
    }

    maybeReleaseWasmCache() {
      const anyNeed = [...this.sessions.values()].some(s => !s.disposed && s.voiceDenoiseWanted);
      const globalWant = !!(this.settings && this.settings.voiceDenoise);
      if (!anyNeed && !globalWant) {
        this.wasmModPromise = null;
      }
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
      this.finalUrlMap.clear();
      for (const s of [...this.sessions.values()]) this.disposeSession(s);
      for (const p of this.pendingDemux.values()) p.demux.dispose();
      this.pendingDemux.clear();
      this.wasmModPromise = null;
    }

    disposeSession(sess) {
      const k = this.sessionKey(sess.tabId, sess.frameId, sess.mediaId);
      this.sessions.delete(k);
      sess.dispose();
    }

    disposeTab(tabId) {
      const prefix = tabId + ':';
      for (const s of [...this.sessions.values()]) {
        if (s.tabId === tabId) this.disposeSession(s);
      }
      for (const [k, p] of [...this.pendingDemux.entries()]) {
        if (k.startsWith(prefix)) {
          p.demux.dispose();
          this.pendingDemux.delete(k);
        }
      }
      for (const k of [...this.finalUrlMap.keys()]) {
        if (k.startsWith(prefix)) this.finalUrlMap.delete(k);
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
        const pKey = this.pendingKey(tabId, frameId, normUrl);
        const pend = this.pendingDemux.get(pKey);
        if (pend) {
          this.pendingDemux.delete(pKey);
          pend.sess = sess;
          sess.metrics.requestsFiltered += pend.requestsFiltered;
          sess.metrics.rangeRequestsFiltered += pend.rangeRequestsFiltered || 0;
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
          const ao = a && a.url ? AceSites.originOf(a.url) : null;
          if (ao && AceSites.isExcluded(ao, excl)) return false;
          if (this.settings.mode === 'allowlist' && ao && !(this.settings.allowedSites || []).includes(ao)) {
            return false;
          }
        }
      }
      if (this.settings.mode === 'allowlist') {
        const list = this.settings.allowedSites || [];
        if (!list.includes(docOrig)) return false;
        if (topInfo && topInfo.topOrigin && !list.includes(topInfo.topOrigin)) return false;
      }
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

    rememberFinalUrl(tabId, frameId, finalUrl, initialUrl) {
      if (!finalUrl || !initialUrl || finalUrl === initialUrl) return;
      const key = this.pendingKey(tabId, frameId, finalUrl);
      if (this.finalUrlMap.size >= MAX_FINAL_URL_MAP && !this.finalUrlMap.has(key)) {
        const oldest = this.finalUrlMap.keys().next().value;
        this.finalUrlMap.delete(oldest);
      }
      this.finalUrlMap.set(key, initialUrl);
    }

    findTargetForMedia(tabId, frameId, initialUrl, finalUrl) {
      const mappedInitial =
        this.finalUrlMap.get(this.pendingKey(tabId, frameId, initialUrl)) ||
        (finalUrl ? this.finalUrlMap.get(this.pendingKey(tabId, frameId, finalUrl)) : null) ||
        initialUrl;

      for (const s of this.sessions.values()) {
        if (s.tabId === tabId && s.frameId === frameId && (s.srcUrl === mappedInitial || s.srcUrl === initialUrl)) {
          if (!s.demux) s.attachDemux(new AceMp4AudioDemux.Demuxer());
          return { sess: s, demux: s.demux, requestsFiltered: 0, rangeRequestsFiltered: 0, bytesFiltered: 0 };
        }
      }
      this.prunePending();
      const pKey = this.pendingKey(tabId, frameId, mappedInitial);
      let slot = this.pendingDemux.get(pKey);
      if (!slot) {
        slot = {
          sess: null,
          demux: new AceMp4AudioDemux.Demuxer(),
          createdAt: Date.now(),
          requestsFiltered: 0,
          rangeRequestsFiltered: 0,
          bytesFiltered: 0,
        };
        this.pendingDemux.set(pKey, slot);
      }
      return slot;
    }

    onHeadersReceived(d) {
      if (!this.active || d.type !== 'media' || d.tabId < 0) return;
      if (d.statusCode !== 200 && d.statusCode !== 206) return;
      this.stats.hdrRecv++;
      if (!this.requestAllowed(d)) { this.stats.skipAllow++; return; }

      const finalNorm = normalizeMediaUrl(d.url);
      const meta = this.reqMeta.get(d.requestId) || {
        tabId: d.tabId,
        frameId: d.frameId ?? 0,
        initialUrl: finalNorm,
      };
      if (!meta.initialUrl) return;

      const docOrig = AceSites.originOf(d.documentUrl || d.originUrl);
      const targetOrig = AceSites.originOf(d.url);
      if (docOrig && targetOrig && docOrig === targetOrig) { this.stats.skipSameOrig++; return; }

      const headers = d.responseHeaders || [];
      const acaoHdr = headers.find(h => h.name && h.name.toLowerCase() === 'access-control-allow-origin');
      const acaoVal = acaoHdr ? String(acaoHdr.value || '').trim() : '';
      const autoCorsOn = !!(
        this.settings.autoCorsGlobal ||
        (docOrig && Array.isArray(this.settings.autoCorsSites) && this.settings.autoCorsSites.includes(docOrig))
      );
      if (autoCorsOn && (acaoVal === '*' || (docOrig && acaoVal === docOrig))) {
        this.stats.skipCors++;
        return;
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

      this.rememberFinalUrl(meta.tabId, meta.frameId, finalNorm, meta.initialUrl);
      const slot = this.findTargetForMedia(meta.tabId, meta.frameId, meta.initialUrl, finalNorm);
      const demux = slot.demux;
      if (!demux || demux.failed || demux.encrypted) return;
      const isRange = d.statusCode === 206;
      if (slot.sess) {
        slot.sess.metrics.requestsFiltered++;
        if (isRange) slot.sess.metrics.rangeRequestsFiltered++;
      } else {
        slot.requestsFiltered++;
        if (isRange) slot.rangeRequestsFiltered++;
      }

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
              else if (demux.encrypted || demux.failed) sess.failOpen(demux.failReason || 'demux_failed', false);
              else if (demux.moovParsed) sess.onDataArrived();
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

    getDiagnostics(filterTabId = null) {
      const list = [];
      for (const s of this.sessions.values()) {
        if (filterTabId !== null && s.tabId !== filterTabId) continue;
        list.push(s.getDiagSnapshot());
      }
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
globalThis.__aceIsoDiag = (tabId = null) => AceIsoAudio.getDiagnostics(tabId);
