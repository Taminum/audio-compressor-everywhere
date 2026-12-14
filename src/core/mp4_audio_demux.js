/*
 * Audio Compressor Everywhere — потоковый progressive MP4 Audio Demuxer.
 *
 * Извлекает ТОЛЬКО сжатые аудио-сэмплы (soun: mp4a/AAC, MP3, Opus) из входящих
 * байтовых диапазонов (200 OK и 206 Range), полностью отбрасывая видеодорожку.
 * Поддерживает faststart (moov в начале) и non-faststart (moov в конце),
 * 32-bit stco / 64-bit co64, и немедленно отказывается при признаках DRM/шифрования.
 */
const AceMp4AudioDemux = (() => {
  'use strict';

  const MAX_PRE_MOOV_BYTES = 512 * 1024; // 512 КБ для небольших non-faststart файлов
  const MAX_MOOV_BYTES = 8 * 1024 * 1024; // защита от аномального moov
  const SOFT_COMPRESSED_BYTES = 6 * 1024 * 1024; // ~6.5 мин AAC 128k — позволяет мгновенный seek назад без сети
  const MAX_COMPRESSED_BYTES = 12 * 1024 * 1024;
  const MAX_PARTIAL_SAMPLES = 16;

  const DRM_BOXES = new Set(['pssh', 'sinf', 'enca', 'encv', 'schm', 'tenc']);
  const CONTAINER_BOXES = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl']);

  function readU32(u8, o) {
    return ((u8[o] << 24) | (u8[o + 1] << 16) | (u8[o + 2] << 8) | u8[o + 3]) >>> 0;
  }

  function readU16(u8, o) {
    return ((u8[o] << 8) | u8[o + 1]) >>> 0;
  }

  function readU64(u8, o) {
    return readU32(u8, o) * 4294967296 + readU32(u8, o + 4);
  }

  function boxType(u8, o) {
    return String.fromCharCode(u8[o], u8[o + 1], u8[o + 2], u8[o + 3]);
  }

  function isMp4Magic(u8) {
    if (!u8 || u8.byteLength < 12) return false;
    const t = boxType(u8, 4);
    return t === 'ftyp' || t === 'moov' || t === 'free' || t === 'wide' || t === 'mdat';
  }

  function parseEsds(u8, start, end) {
    let p = start + 4; // version + flags
    let objectType = 0x40;
    let asc = null;
    function readLen() {
      let len = 0;
      for (let i = 0; i < 4 && p < end; i++) {
        const b = u8[p++];
        len = (len << 7) | (b & 0x7f);
        if (!(b & 0x80)) break;
      }
      return len;
    }
    while (p < end) {
      const tag = u8[p++];
      const len = readLen();
      const dEnd = Math.min(end, p + len);
      if (tag === 0x03) {
        if (p + 3 > dEnd) break;
        p += 2; // ES_ID
        const flags = u8[p++];
        if (flags & 0x80) p += 2;
        if (flags & 0x40) p += 1 + (u8[p] || 0);
        if (flags & 0x20) p += 2;
        continue;
      }
      if (tag === 0x04) {
        if (p + 13 > dEnd) break;
        objectType = u8[p++];
        p += 12;
        continue;
      }
      if (tag === 0x05) {
        asc = u8.slice(p, dEnd);
        break;
      }
      p = dEnd;
    }
    return { objectType, asc };
  }

  function parseMoovAudio(u8) {
    const end = u8.byteLength;
    let encrypted = false;
    let fragmented = false;
    let audioTrack = null;

    function iterBoxes(s, e, cb) {
      let p = s;
      while (p + 8 <= e) {
        let sz = readU32(u8, p);
        const typ = boxType(u8, p + 4);
        let hdr = 8;
        if (sz === 1 && p + 16 <= e) {
          sz = readU64(u8, p + 8);
          hdr = 16;
        } else if (sz === 0) {
          sz = e - p;
        }
        if (sz < hdr || p + sz > e) break;
        cb(typ, p + hdr, p + sz);
        p += sz;
      }
    }

    function scanDrm(s, e) {
      iterBoxes(s, e, (typ, cs, ce) => {
        if (DRM_BOXES.has(typ)) {
          encrypted = true;
          return;
        }
        if (typ === 'mvex') fragmented = true;
        if (CONTAINER_BOXES.has(typ)) scanDrm(cs, ce);
      });
    }
    scanDrm(8, end);
    if (encrypted) return { encrypted: true, fragmented, audioTrack: null };

    iterBoxes(8, end, (typ, s, e) => {
      if (typ !== 'trak' || audioTrack) return;
      let isAudio = false;
      let timescale = 48000;
      const stts = [];
      const stsc = [];
      let stszFixed = 0;
      let stszList = null;
      let stszCount = 0;
      const stco = [];
      let codec = null;
      let sampleRate = 48000;
      let channels = 2;
      let description = null;

      iterBoxes(s, e, (t2, s2, e2) => {
        if (t2 !== 'mdia') return;
        iterBoxes(s2, e2, (t3, s3, e3) => {
          if (t3 === 'mdhd') {
            const ver = u8[s3];
            if (ver === 1 && s3 + 24 <= e3) timescale = readU32(u8, s3 + 20) || 48000;
            else if (ver === 0 && s3 + 16 <= e3) timescale = readU32(u8, s3 + 12) || 48000;
          } else if (t3 === 'hdlr' && s3 + 12 <= e3) {
            if (boxType(u8, s3 + 8) === 'soun') isAudio = true;
          } else if (t3 === 'minf') {
            iterBoxes(s3, e3, (t4, s4, e4) => {
              if (t4 !== 'stbl') return;
              iterBoxes(s4, e4, (t5, s5, e5) => {
                if (t5 === 'stsd' && s5 + 8 <= e5) {
                  const entryCount = readU32(u8, s5 + 4);
                  let ep = s5 + 8;
                  for (let i = 0; i < entryCount && ep + 8 <= e5; i++) {
                    const esz = readU32(u8, ep);
                    const etyp = boxType(u8, ep + 4);
                    if (esz < 8 || ep + esz > e5) break;
                    if (DRM_BOXES.has(etyp)) {
                      encrypted = true;
                      return;
                    }
                    if (etyp === 'mp4a' && ep + 36 <= ep + esz) {
                      channels = readU16(u8, ep + 24) || 2;
                      sampleRate = (readU32(u8, ep + 32) >>> 16) || timescale;
                      codec = 'mp4a.40.2';
                      let subOff = ep + 36;
                      const ver = readU16(u8, ep + 16);
                      if (ver === 1) subOff += 16;
                      else if (ver === 2) subOff += 36;
                      if (subOff < ep + esz) {
                        iterBoxes(subOff, ep + esz, (st, ss, se) => {
                          if (DRM_BOXES.has(st)) encrypted = true;
                          if (st === 'esds' && ss + 4 < se) {
                            const r = parseEsds(u8, ss, se);
                            if (r.objectType === 0x69 || r.objectType === 0x6b) {
                              codec = 'mp3';
                            } else if (r.asc && r.asc.byteLength >= 2) {
                              description = r.asc;
                              const aot = (r.asc[0] >>> 3) & 0x1f;
                              codec = 'mp4a.40.' + (aot || 2);
                            }
                          }
                        });
                      }
                    } else if ((etyp === 'Opus' || etyp === 'opus') && ep + 36 <= ep + esz) {
                      channels = readU16(u8, ep + 24) || 2;
                      sampleRate = 48000;
                      codec = 'opus';
                    } else if (etyp === '.mp3' && ep + 36 <= ep + esz) {
                      channels = readU16(u8, ep + 24) || 2;
                      sampleRate = (readU32(u8, ep + 32) >>> 16) || timescale;
                      codec = 'mp3';
                    }
                    ep += esz;
                  }
                } else if (t5 === 'stts' && s5 + 8 <= e5) {
                  const cnt = readU32(u8, s5 + 4);
                  for (let i = 0; i < cnt && s5 + 16 + i * 8 <= e5; i++) {
                    stts.push([readU32(u8, s5 + 8 + i * 8), readU32(u8, s5 + 12 + i * 8)]);
                  }
                } else if (t5 === 'stsc' && s5 + 8 <= e5) {
                  const cnt = readU32(u8, s5 + 4);
                  for (let i = 0; i < cnt && s5 + 20 + i * 12 <= e5; i++) {
                    stsc.push([readU32(u8, s5 + 8 + i * 12), readU32(u8, s5 + 12 + i * 12)]);
                  }
                } else if (t5 === 'stsz' && s5 + 12 <= e5) {
                  stszFixed = readU32(u8, s5 + 4);
                  stszCount = readU32(u8, s5 + 8);
                  if (stszFixed === 0 && stszCount > 0 && stszCount < 2_000_000) {
                    stszList = new Uint32Array(stszCount);
                    for (let i = 0; i < stszCount && s5 + 16 + i * 4 <= e5; i++) {
                      stszList[i] = readU32(u8, s5 + 12 + i * 4);
                    }
                  }
                } else if (t5 === 'stco' && s5 + 8 <= e5) {
                  const cnt = readU32(u8, s5 + 4);
                  for (let i = 0; i < cnt && s5 + 12 + i * 4 <= e5; i++) {
                    stco.push(readU32(u8, s5 + 8 + i * 4));
                  }
                } else if (t5 === 'co64' && s5 + 8 <= e5) {
                  const cnt = readU32(u8, s5 + 4);
                  for (let i = 0; i < cnt && s5 + 16 + i * 8 <= e5; i++) {
                    stco.push(readU64(u8, s5 + 8 + i * 8));
                  }
                }
              });
            });
          }
        });
      });

      if (encrypted) return;
      if (isAudio && codec && stco.length > 0 && stszCount > 0 && stszCount < 2_000_000) {
        const offsets = new Float64Array(stszCount);
        const sizes = new Uint32Array(stszCount);
        const tsUs = new Float64Array(stszCount);
        const durUs = new Uint32Array(stszCount);

        let sIdx = 0;
        let stscPtr = 0;
        for (let cIdx = 0; cIdx < stco.length && sIdx < stszCount; cIdx++) {
          const chunkNum = cIdx + 1;
          while (stscPtr + 1 < stsc.length && chunkNum >= stsc[stscPtr + 1][0]) stscPtr++;
          const spc = stsc.length ? stsc[stscPtr][1] : 1;
          let bytePos = stco[cIdx];
          for (let j = 0; j < spc && sIdx < stszCount; j++, sIdx++) {
            const sz = stszFixed > 0 ? stszFixed : stszList[sIdx];
            offsets[sIdx] = bytePos;
            sizes[sIdx] = sz;
            bytePos += sz;
          }
        }

        const count = sIdx;
        let curTick = 0;
        let tIdx = 0;
        for (const [cnt, delta] of stts) {
          const dUs = Math.max(1, Math.round((delta / timescale) * 1e6));
          for (let i = 0; i < cnt && tIdx < count; i++, tIdx++) {
            tsUs[tIdx] = Math.round((curTick / timescale) * 1e6);
            durUs[tIdx] = dUs;
            curTick += delta;
          }
        }
        const durationSec = count > 0 ? (tsUs[count - 1] + durUs[count - 1]) / 1e6 : 0;
        audioTrack = {
          codec,
          sampleRate,
          channels,
          description,
          timescale,
          count,
          durationSec,
          offsets: count === stszCount ? offsets : offsets.subarray(0, count),
          sizes: count === stszCount ? sizes : sizes.subarray(0, count),
          tsUs: count === stszCount ? tsUs : tsUs.subarray(0, count),
          durUs: count === stszCount ? durUs : durUs.subarray(0, count),
        };
      }
    });

    return { encrypted, fragmented, audioTrack };
  }

  class Demuxer {
    constructor() {
      this.totalSize = 0;
      this.nextExpectedBoxOff = 0;
      this.moovOffset = -1;
      this.moovSize = 0;
      this.moovChunks = new Map();
      this.moovBytesBuffered = 0;
      this.preMoovRanges = [];
      this.preMoovBytes = 0;
      this.moovParsed = false;
      this.failed = false;
      this.failReason = null;
      this.encrypted = false;
      this.fragmented = false;
      this.track = null;

      this.samplePayloads = new Map(); // sampleIdx -> Uint8Array
      this.compressedBytes = 0;
      this.maxCompressedBytes = 0;
      this.partialSamples = new Map(); // sampleIdx -> { buf, filled, mask }
      this.samplesExtracted = 0;
      this.bytesSeen = 0;
      this.focusSec = 0;
    }

    setFocusSec(sec) {
      if (Number.isFinite(sec) && sec >= 0) this.focusSec = sec;
    }

    feedRange(byteOffset, u8, totalSize) {
      if (this.failed || this.encrypted || !u8 || !u8.byteLength) return false;
      this.bytesSeen += u8.byteLength;
      if (totalSize > 0) this.totalSize = totalSize;

      let newlyReady = false;
      if (!this.moovParsed) {
        if (byteOffset === 0 && !isMp4Magic(u8)) {
          this.failed = true;
          this.failReason = 'not_mp4';
          this.clearTempBuffers();
          return false;
        }
        if (this.preMoovBytes + u8.byteLength <= MAX_PRE_MOOV_BYTES) {
          this.preMoovRanges.push([byteOffset, u8.slice()]);
          this.preMoovBytes += u8.byteLength;
        } else if (this.preMoovRanges.length) {
          // Крупный non-faststart файл: не копим видео-mdat до прихода moov
          this.preMoovRanges = [];
          this.preMoovBytes = 0;
        }
        this.scanTopLevelBoxes(byteOffset, u8);
        if (this.moovOffset >= 0 && this.moovSize > 0) {
          if (this.moovSize > MAX_MOOV_BYTES) {
            this.failed = true;
            this.failReason = 'moov_too_large';
            this.clearTempBuffers();
            return false;
          }
          const mStart = this.moovOffset;
          const mEnd = mStart + this.moovSize;
          const cEnd = byteOffset + u8.byteLength;
          if (cEnd > mStart && byteOffset < mEnd) {
            const lo = Math.max(byteOffset, mStart);
            const hi = Math.min(cEnd, mEnd);
            const rel = lo - mStart;
            const sl = u8.slice(lo - byteOffset, hi - byteOffset);
            const prev = this.moovChunks.get(rel);
            if (!prev || prev.byteLength < sl.byteLength) {
              if (prev) this.moovBytesBuffered -= prev.byteLength;
              this.moovChunks.set(rel, sl);
              this.moovBytesBuffered += sl.byteLength;
            }
            if (this.tryAssembleMoov()) newlyReady = true;
          }
        }
      }

      if (this.moovParsed && this.track && !this.encrypted && !this.failed) {
        this.extractAudioSamples(byteOffset, u8);
      }
      return newlyReady;
    }

    scanTopLevelBoxes(byteOffset, u8) {
      let p = 0;
      if (byteOffset === 0) {
        while (p + 8 <= u8.byteLength) {
          let sz = readU32(u8, p);
          const typ = boxType(u8, p + 4);
          if (sz === 1 && p + 16 <= u8.byteLength) sz = readU64(u8, p + 8);
          if (sz < 8) break;
          if (typ === 'moov') {
            this.moovOffset = p;
            this.moovSize = sz;
            return;
          }
          this.nextExpectedBoxOff = p + sz;
          if (p + sz > u8.byteLength) break;
          p += sz;
        }
      } else if (this.nextExpectedBoxOff > 0) {
        let target = this.nextExpectedBoxOff;
        while (byteOffset <= target && byteOffset + u8.byteLength >= target + 8) {
          const rel = target - byteOffset;
          let sz = readU32(u8, rel);
          const typ = boxType(u8, rel + 4);
          if (sz === 1 && rel + 16 <= u8.byteLength) sz = readU64(u8, rel + 8);
          if (sz < 8) break;
          if (typ === 'moov') {
            this.moovOffset = target;
            this.moovSize = sz;
            return;
          }
          target += sz;
          this.nextExpectedBoxOff = target;
        }
      }
    }

    tryAssembleMoov() {
      if (this.moovParsed || this.moovOffset < 0 || this.moovSize <= 0) return false;
      if (this.moovBytesBuffered < this.moovSize) return false;
      const full = new Uint8Array(this.moovSize);
      const covered = new Uint8Array(this.moovSize);
      for (const [rel, slice] of this.moovChunks.entries()) {
        if (rel >= 0 && rel + slice.byteLength <= this.moovSize) {
          full.set(slice, rel);
          covered.fill(1, rel, rel + slice.byteLength);
        }
      }
      for (let i = 0; i < covered.length; i++) if (!covered[i]) return false;

      const parsed = parseMoovAudio(full);
      this.moovParsed = true;
      this.moovChunks.clear();
      this.moovBytesBuffered = 0;
      this.encrypted = parsed.encrypted;
      this.fragmented = parsed.fragmented;
      this.track = parsed.audioTrack;

      const early = this.preMoovRanges;
      this.preMoovRanges = [];
      this.preMoovBytes = 0;

      if (this.encrypted) {
        this.failed = true;
        this.failReason = 'drm_encrypted';
        return false;
      }
      if (!this.track || this.track.count === 0) {
        this.failed = true;
        this.failReason = this.fragmented ? 'fragmented_mp4_unsupported' : 'no_supported_audio_track';
        return false;
      }
      for (const [rOff, rBuf] of early) {
        this.extractAudioSamples(rOff, rBuf);
      }
      return true;
    }

    findSampleBySec(sec) {
      if (!this.track || !this.track.count) return 0;
      const targetUs = Math.max(0, sec) * 1e6;
      const arr = this.track.tsUs;
      let lo = 0;
      let hi = arr.length - 1;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (arr[mid] < targetUs) lo = mid + 1;
        else hi = mid;
      }
      if (lo > 0 && Math.abs(arr[lo - 1] - targetUs) < Math.abs(arr[lo] - targetUs)) return lo - 1;
      return lo;
    }

    extractAudioSamples(byteOffset, u8) {
      const cEnd = byteOffset + u8.byteLength;
      const { offsets, sizes, count } = this.track;
      let lo = 0;
      let hi = count;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (offsets[mid] + sizes[mid] <= byteOffset) lo = mid + 1;
        else hi = mid;
      }
      for (let i = lo; i < count; i++) {
        const sStart = offsets[i];
        const sSize = sizes[i];
        if (sStart >= cEnd) break;
        if (!sSize || sSize > 524288 || this.samplePayloads.has(i)) continue;
        const ovStart = Math.max(byteOffset, sStart);
        const ovEnd = Math.min(cEnd, sStart + sSize);
        if (ovStart >= ovEnd) continue;

        if (ovStart === sStart && ovEnd === sStart + sSize) {
          this.storeSample(i, u8.slice(ovStart - byteOffset, ovEnd - byteOffset));
        } else {
          let part = this.partialSamples.get(i);
          if (!part) {
            if (this.partialSamples.size >= MAX_PARTIAL_SAMPLES) {
              const oldest = this.partialSamples.keys().next().value;
              this.partialSamples.delete(oldest);
            }
            part = { buf: new Uint8Array(sSize), mask: new Uint8Array(sSize), filled: 0 };
            this.partialSamples.set(i, part);
          }
          const dstOff = ovStart - sStart;
          const len = ovEnd - ovStart;
          part.buf.set(u8.subarray(ovStart - byteOffset, ovEnd - byteOffset), dstOff);
          for (let k = dstOff; k < dstOff + len; k++) {
            if (!part.mask[k]) {
              part.mask[k] = 1;
              part.filled++;
            }
          }
          if (part.filled >= sSize) {
            this.partialSamples.delete(i);
            this.storeSample(i, part.buf);
          }
        }
      }
      this.evictIfNeeded();
    }

    storeSample(idx, payload) {
      this.samplePayloads.set(idx, payload);
      this.compressedBytes += payload.byteLength;
      if (this.compressedBytes > this.maxCompressedBytes) this.maxCompressedBytes = this.compressedBytes;
      this.samplesExtracted++;
    }

    evictIfNeeded() {
      if (!this.track || this.compressedBytes <= SOFT_COMPRESSED_BYTES) return;
      const pastCutoffUs = Math.max(0, this.focusSec - 30) * 1e6;
      // 1. Сначала удаляем давно проигранные сжатые сэмплы
      for (const [idx, buf] of this.samplePayloads.entries()) {
        if (this.compressedBytes <= SOFT_COMPRESSED_BYTES) return;
        if (this.track.tsUs[idx] < pastCutoffUs) {
          this.samplePayloads.delete(idx);
          this.compressedBytes -= buf.byteLength;
        }
      }
      // 2. Жёсткий потолок: если всё ещё выше MAX_COMPRESSED_BYTES, сбрасываем самые дальние от focusSec
      if (this.compressedBytes <= MAX_COMPRESSED_BYTES) return;
      const focusUs = this.focusSec * 1e6;
      const entries = [...this.samplePayloads.keys()].sort(
        (a, b) => Math.abs(this.track.tsUs[b] - focusUs) - Math.abs(this.track.tsUs[a] - focusUs),
      );
      for (const idx of entries) {
        if (this.compressedBytes <= MAX_COMPRESSED_BYTES * 0.85) break;
        const buf = this.samplePayloads.get(idx);
        if (buf) {
          this.samplePayloads.delete(idx);
          this.compressedBytes -= buf.byteLength;
        }
      }
    }

    getSample(idx) {
      return this.samplePayloads.get(idx) || null;
    }

    hasContiguousSamples(startIdx, minCount = 5) {
      if (!this.track || !this.track.count) return false;
      const idx = Math.max(0, Math.min(this.track.count - 1, startIdx));
      const need = Math.max(1, Math.min(minCount, this.track.count - idx));
      for (let i = 0; i < need; i++) {
        if (!this.samplePayloads.has(idx + i)) return false;
      }
      return true;
    }

    clearTempBuffers() {
      this.moovChunks.clear();
      this.moovBytesBuffered = 0;
      this.preMoovRanges = [];
      this.preMoovBytes = 0;
      this.partialSamples.clear();
    }

    dispose() {
      this.clearTempBuffers();
      this.samplePayloads.clear();
      this.compressedBytes = 0;
      this.track = null;
    }

    getMemoryStats() {
      const moovTableBytes = this.track
        ? this.track.offsets.byteLength + this.track.sizes.byteLength + this.track.tsUs.byteLength + this.track.durUs.byteLength
        : 0;
      let partialBytes = 0;
      for (const p of this.partialSamples.values()) partialBytes += p.buf.byteLength;
      return {
        compressedBytes: this.compressedBytes,
        maxCompressedBytes: this.maxCompressedBytes,
        compressedCount: this.samplePayloads.size,
        moovTableBytes,
        preMoovBytes: this.preMoovBytes,
        moovBytes: this.moovBytesBuffered,
        partialBytes,
      };
    }
  }

  return Object.freeze({
    Demuxer,
    parseMoovAudio,
    isMp4Magic,
    MAX_PRE_MOOV_BYTES,
    SOFT_COMPRESSED_BYTES,
    MAX_COMPRESSED_BYTES,
  });
})();

if (typeof module !== 'undefined' && module.exports) module.exports = AceMp4AudioDemux;
