/* ===== CORE: лёгкий обратимый движок captureStream() для Userscript =====
 * Фрагмент без своей IIFE; собирается вместе с sites.js, presets.js,
 * settings.js, i18n.js, dsp.js и userscript/storage.js.
 *
 * Принципиальные ограничения:
 *   - Только стандартный обратимый HTMLMediaElement.prototype.captureStream();
 *   - Никакого необратимого element-hook, обхода CORS, загрузки медиа или Isolated MP4;
 *   - Элемент нативно заглушается ТОЛЬКО после подтверждения ненулевого сигнала
 *     и полностью возвращается к исходному звуку при отключении, A/B, паузе,
 *     ошибке, потере дорожки, смене src или обнаружении расширения ACE.
 */

const AC_HOST = typeof location !== 'undefined' ? (location.hostname || '') : '';
const AC_LITE_SIGNAL_EPS = 1e-4; // −80 dBFS
const AC_LITE_PROBE_MS = 100;
const AC_LITE_NO_SIGNAL_MS = 1200;
const AC_LITE_GIVEUP_MS = 15000;
const AC_LITE_RAMP_UP = 0.012;
const AC_LITE_RAMP_DOWN = 0.008;
const AC_LITE_METER_MS = 140;

/* --- чистые функции политики сайтов (переиспользуются и тестируются в Node) --- */

function acLiteOriginOf(url) {
  if (typeof AceSites !== 'undefined' && AceSites && typeof AceSites.originOf === 'function') {
    return AceSites.originOf(url);
  }
  if (typeof url !== 'string') return null;
  try {
    const u = new URL(url);
    if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password) return null;
    return u.origin;
  } catch {
    return null;
  }
}

const AC_LITE_FALLBACK_EXCL = [
  'youtube.com', 'youtu.be', 'youtube-nocookie.com', 'twitch.tv',
  'netflix.com', 'primevideo.com', 'disneyplus.com', 'hulu.com',
  'max.com', 'peacocktv.com', 'hotstar.com', 'crunchyroll.com',
];

function acLiteEffectiveExclusions(settings) {
  if (settings && Array.isArray(settings.excludedSites)) return settings.excludedSites;
  if (typeof AceSites !== 'undefined' && AceSites && Array.isArray(AceSites.DEFAULT_EXCLUSIONS)) {
    return AceSites.DEFAULT_EXCLUSIONS;
  }
  return AC_LITE_FALLBACK_EXCL;
}

function acLiteIsExcluded(origin, excludedList) {
  if (typeof AceSites !== 'undefined' && AceSites && typeof AceSites.isExcluded === 'function') {
    return AceSites.isExcluded(origin, excludedList);
  }
  try {
    const host = new URL(origin).hostname.toLowerCase();
    return excludedList.some(h => host === h || host.endsWith('.' + h));
  } catch {
    return false;
  }
}

function acLiteResolveOrigin(href, actualOrigin) {
  if (actualOrigin !== undefined && actualOrigin !== null) {
    if (actualOrigin === 'null' || actualOrigin === '') return null;
    const act = acLiteOriginOf(actualOrigin);
    if (!act) return null;
    const byHref = acLiteOriginOf(href);
    return byHref && byHref !== act ? act : act;
  }
  return acLiteOriginOf(href);
}

function acLiteIsAncestorExcluded(frameCtx, excludedList) {
  if (!frameCtx || frameCtx.isTop === true) return false;
  if (frameCtx.parentExcluded === true) return true;
  if (!Array.isArray(excludedList) || !excludedList.length) return false;
  const candidates = [];
  if (Array.isArray(frameCtx.ancestorOrigins)) {
    for (const a of frameCtx.ancestorOrigins) candidates.push(a);
  }
  if (frameCtx.topOrigin) candidates.push(frameCtx.topOrigin);
  if (frameCtx.referrer) candidates.push(frameCtx.referrer);
  for (const c of candidates) {
    const o = acLiteOriginOf(c);
    if (o && acLiteIsExcluded(o, excludedList)) return true;
  }
  return false;
}

function acLiteEvaluateFramePermission(frameCtx, settings) {
  const ctx = frameCtx || {};
  const origin = acLiteResolveOrigin(ctx.href, ctx.actualOrigin);
  if (!origin) return { allowed: false, reason: 'opaque_frame', origin: null };
  const base = acLiteEvaluateOrigin(origin, settings);
  if (!base.allowed) return base;
  if (acLiteIsAncestorExcluded(ctx, acLiteEffectiveExclusions(settings))) {
    return { allowed: false, reason: 'excluded', origin };
  }
  return base;
}

function acLiteEvaluateOrigin(urlOrOrigin, settings) {
  const origin = acLiteOriginOf(urlOrOrigin);
  if (!origin) return { allowed: false, reason: 'opaque_frame', origin: null };
  if (!settings || settings.enabled === false || settings.mode === 'disabled') {
    return { allowed: false, reason: 'disabled', origin };
  }
  const excl = acLiteEffectiveExclusions(settings);
  if (acLiteIsExcluded(origin, excl)) {
    return { allowed: false, reason: 'excluded', origin };
  }
  if (settings.mode === 'global') {
    return { allowed: true, reason: 'ok', origin };
  }
  const list = Array.isArray(settings.allowedSites) ? settings.allowedSites : [];
  if (list.includes(origin)) {
    return { allowed: true, reason: 'ok', origin };
  }
  return { allowed: false, reason: 'not_allowed', origin };
}

/* --- браузерный runtime (не инициализируется в Node без DOM) --- */

const AC_LITE_WJS =
  typeof document !== 'undefined' && document.defaultView && document.defaultView.wrappedJSObject
    ? document.defaultView.wrappedJSObject
    : typeof window !== 'undefined' && window.wrappedJSObject
      ? window.wrappedJSObject
      : null;

const AC_LITE_RAW_WIN =
  AC_LITE_WJS ||
  (typeof unsafeWindow !== 'undefined'
    ? unsafeWindow
    : typeof window !== 'undefined'
      ? window
      : globalThis);

const AC_LITE_SANDBOX_PROTO = typeof HTMLMediaElement !== 'undefined' ? HTMLMediaElement.prototype : null;

const AC_LITE_MEDIA_PROTO =
  AC_LITE_WJS && AC_LITE_WJS.HTMLMediaElement
    ? AC_LITE_WJS.HTMLMediaElement.prototype
    : AC_LITE_SANDBOX_PROTO;

const AC_LITE_MUTED_DESC = AC_LITE_SANDBOX_PROTO
  ? Object.getOwnPropertyDescriptor(AC_LITE_SANDBOX_PROTO, 'muted')
  : null;

const AC_LITE_ORIG_PLAY_DESC = AC_LITE_MEDIA_PROTO
  ? Object.getOwnPropertyDescriptor(AC_LITE_MEDIA_PROTO, 'play')
  : null;

function acLiteRawEl(el) {
  return el && el.wrappedJSObject ? el.wrappedJSObject : el;
}

function acLiteCanCapture() {
  return !!(
    (AC_LITE_SANDBOX_PROTO && typeof AC_LITE_SANDBOX_PROTO.captureStream === 'function') ||
    (AC_LITE_MEDIA_PROTO && typeof AC_LITE_MEDIA_PROTO.captureStream === 'function')
  );
}

function acLiteCallCapture(el) {
  if (AC_LITE_SANDBOX_PROTO && typeof AC_LITE_SANDBOX_PROTO.captureStream === 'function') {
    return AC_LITE_SANDBOX_PROTO.captureStream.call(el);
  }
  return el.captureStream();
}

function acLiteIsMediaEl(el) {
  if (!el || typeof el !== 'object') return false;
  if (typeof HTMLMediaElement !== 'undefined' && el instanceof HTMLMediaElement) return true;
  const raw = acLiteRawEl(el);
  if (AC_LITE_WJS && AC_LITE_WJS.HTMLMediaElement && raw instanceof AC_LITE_WJS.HTMLMediaElement) return true;
  if (AC_LITE_RAW_WIN && AC_LITE_RAW_WIN.HTMLMediaElement && raw instanceof AC_LITE_RAW_WIN.HTMLMediaElement) return true;
  return false;
}

function acLiteSupportsCapture() {
  return acLiteCanCapture();
}

function acLiteDetectExtConflict() {
  try {
    if (AC_LITE_RAW_WIN && AC_LITE_RAW_WIN.__ace2 && AC_LITE_RAW_WIN.__ace2.alive === true) return true;
    if (AC_LITE_RAW_WIN && AC_LITE_RAW_WIN.__acEngine === true) return true;
    if (typeof window !== 'undefined' && window.__acEngine === true) return true;
    if (typeof document !== 'undefined' && document.documentElement && document.documentElement.hasAttribute('data-ac-compressor')) {
      return true;
    }
  } catch {}
  return false;
}

/* --- состояние движка в текущем фрейме --- */

let acLiteArmed = false;
let acLiteAbBypass = false;
let acLiteExtConflict = false;
let acLiteParentExcluded = false;
let acLiteCtx = null;
let acLiteCtxCloseTimer = 0;
let acLiteGestureOn = false;
let acLitePlayHooked = false;
let acLiteInstalledPlayFn = null;
let acLiteWatchdogTimer = 0;
let acLiteMeterTimer = 0;
let acLiteMeterWanted = false;
let acLiteOnStatus = null;
let acLiteOnMeter = null;
let acLiteObjSeq = 0;
let acLiteHoldIn = -60;
let acLiteHoldOut = -60;
let acLiteClipUntil = 0;
const acLiteMeterBuf = typeof Float32Array !== 'undefined' ? new Float32Array(1024) : null;

let acLiteStreams = new WeakMap(); // rawEl -> MediaStream (повторное использование)
const acLiteStates = new Map(); // rawEl -> state
const acLiteVerdict = new WeakMap(); // rawEl -> { key, why }
const acLiteSkip = new WeakMap(); // rawEl -> key
const acLiteObjIds = new WeakMap(); // srcObject -> id
const acLiteDrmElements = new WeakSet(); // rawEl -> detected EME/encrypted
const acLiteDetachedSeen = new WeakSet();
const acLiteKnownDetached = new Set();

function acLiteAdoptStreams(cache) {
  try {
    if (cache && typeof cache.get === 'function' && typeof cache.set === 'function') {
      acLiteStreams = cache;
    }
  } catch {}
}

function acLiteSetParentExcluded(flag) {
  acLiteParentExcluded = !!flag;
}

function acLiteGetFrameCtx() {
  if (typeof location === 'undefined') {
    return { href: '', actualOrigin: undefined, isTop: true, ancestorOrigins: [], referrer: '', topOrigin: null, parentExcluded: acLiteParentExcluded };
  }
  let isTop = true;
  try {
    const topMatch = typeof window !== 'undefined' ? window.top === window : true;
    const rawMatch = !AC_LITE_WJS || AC_LITE_WJS.top === AC_LITE_WJS;
    isTop = topMatch && rawMatch;
  } catch {
    isTop = false;
  }
  let actualOrigin = location.origin;
  try {
    if (typeof window !== 'undefined' && typeof window.origin === 'string') actualOrigin = window.origin;
  } catch {}
  const ancestorOrigins = [];
  try {
    if (location.ancestorOrigins && location.ancestorOrigins.length) {
      for (let i = 0; i < location.ancestorOrigins.length; i++) ancestorOrigins.push(location.ancestorOrigins[i]);
    }
  } catch {}
  let topOrigin = null;
  if (!isTop) {
    try { if (window.top && window.top.location) topOrigin = window.top.location.origin; } catch {}
    try { if (!topOrigin && window.parent && window.parent.location) ancestorOrigins.push(window.parent.location.origin); } catch {}
  }
  return {
    href: location.href || '',
    actualOrigin,
    isTop,
    ancestorOrigins,
    referrer: typeof document !== 'undefined' ? document.referrer || '' : '',
    topOrigin,
    parentExcluded: acLiteParentExcluded,
  };
}

function acLiteCurrentOrigin() {
  return acLiteResolveOrigin(
    typeof location !== 'undefined' ? location.href : '',
    typeof location !== 'undefined' ? (typeof window !== 'undefined' && typeof window.origin === 'string' ? window.origin : location.origin) : undefined,
  );
}

function acLitePermissionNow() {
  return acLiteEvaluateFramePermission(acLiteGetFrameCtx(), s);
}

function acLiteIsDrmEl(el) {
  if (!el) return false;
  const raw = acLiteRawEl(el);
  if (acLiteDrmElements.has(raw)) return true;
  try {
    if (el.mediaKeys != null || raw.mediaKeys != null) {
      acLiteDrmElements.add(raw);
      return true;
    }
  } catch {}
  return false;
}

function acLitePlaying(el) {
  return !el.paused && !el.ended && el.readyState >= 2;
}

function acLiteSrcKey(el) {
  const raw = acLiteRawEl(el);
  try {
    const o = raw.srcObject;
    if (o) {
      let id = acLiteObjIds.get(o);
      if (!id) {
        id = ++acLiteObjSeq;
        acLiteObjIds.set(o, id);
      }
      return 'obj:' + id;
    }
    return raw.currentSrc || (typeof raw.getAttribute === 'function' ? raw.getAttribute('src') : '') || '';
  } catch {
    return '';
  }
}

function acLiteAudioTrack(stream) {
  if (!stream || typeof stream.getAudioTracks !== 'function') return null;
  const live = stream.getAudioTracks().filter(t => t && t.readyState === 'live');
  return live.length ? live[live.length - 1] : null;
}

function acLiteWireStream(stream, track) {
  const tracks = stream && typeof stream.getAudioTracks === 'function' ? stream.getAudioTracks() : [];
  if (tracks.length <= 1) return stream;
  try {
    const MS = (typeof window !== 'undefined' && window.MediaStream) || (AC_LITE_RAW_WIN && AC_LITE_RAW_WIN.MediaStream);
    if (MS) return new MS([track]);
  } catch {
    try {
      if (AC_LITE_WJS && AC_LITE_WJS.MediaStream) return new AC_LITE_WJS.MediaStream([track]);
    } catch {}
  }
  return stream;
}

function acLiteAllMedia() {
  if (typeof document === 'undefined') return [];
  const seen = new Set();
  const out = [];
  const add = node => {
    if (!acLiteIsMediaEl(node)) return;
    const raw = acLiteRawEl(node);
    if (!seen.has(raw)) {
      seen.add(raw);
      out.push(node);
    }
  };
  const walk = root => {
    if (!root) return;
    if (acLiteIsMediaEl(root)) add(root);
    else if (root.querySelectorAll) {
      try {
        root.querySelectorAll('audio, video').forEach(add);
      } catch {}
    }
    try {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT, {
        acceptNode: n => (n && n.shadowRoot ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP),
      });
      for (let n = walker.nextNode(); n; n = walker.nextNode()) walk(n.shadowRoot);
    } catch {}
  };
  walk(document);
  for (const st of acLiteStates.values()) {
    if (!seen.has(st.rawEl)) { seen.add(st.rawEl); out.push(st.el); }
  }
  for (const ref of [...acLiteKnownDetached]) {
    const node = ref.deref();
    if (!node) {
      acLiteKnownDetached.delete(ref);
      continue;
    }
    add(node);
  }
  return out;
}

/* --- AudioContext & gesture --- */

const AC_LITE_GESTURES = ['pointerdown', 'keydown', 'touchstart'];

function acLiteOnCtxState() {
  if (!acLiteCtx) return;
  if (acLiteCtx.state === 'running') {
    acLiteDisarmGesture();
    clearTimeout(acLiteCtxCloseTimer);
    acLiteCtxCloseTimer = 0;
    acLiteScanPlaying();
    acLitePushStatus();
  } else if (acLiteCtx.state === 'closed') {
    acLiteCtx = null;
    acLitePushStatus();
  } else {
    acLiteReleaseAll('ctx');
    acLiteArmGesture();
  }
}

function acLiteResumeCtx(c) {
  if (!c || c.state !== 'suspended' || typeof c.resume !== 'function') return;
  c.resume()
    .then(() => {
      if (acLiteArmed && acLiteCtx === c && c.state === 'running') {
        acLiteDisarmGesture();
        clearTimeout(acLiteCtxCloseTimer);
        acLiteCtxCloseTimer = 0;
        acLiteScanPlaying();
        acLitePushStatus();
      }
    })
    .catch(() => {});
}

function acLiteGetCtx() {
  if (acLiteCtx && acLiteCtx.state === 'closed') acLiteCtx = null;
  if (!acLiteCtx) {
    const AC =
      (typeof window !== 'undefined' && (window.AudioContext || window.webkitAudioContext)) ||
      (AC_LITE_RAW_WIN && (AC_LITE_RAW_WIN.AudioContext || AC_LITE_RAW_WIN.webkitAudioContext));
    if (!AC) return null;
    acLiteCtx = new AC({ latencyHint: 'playback' });
    acLiteCtx.addEventListener('statechange', acLiteOnCtxState);
  }
  clearTimeout(acLiteCtxCloseTimer);
  acLiteCtxCloseTimer = 0;
  return acLiteCtx;
}

function acLiteMaybeCloseCtx() {
  if (acLiteStates.size || !acLiteCtx) return;
  clearTimeout(acLiteCtxCloseTimer);
  acLiteCtxCloseTimer = setTimeout(() => {
    acLiteCtxCloseTimer = 0;
    if (!acLiteStates.size && acLiteCtx) {
      const c = acLiteCtx;
      acLiteCtx = null;
      try { c.removeEventListener('statechange', acLiteOnCtxState); } catch {}
      c.close().catch(() => {});
    }
  }, 2500);
}

function acLiteTryResume() {
  acLiteDisarmGesture();
  if (!acLiteArmed || acLiteAbBypass || acLiteExtConflict) return;
  let c = null;
  try { c = acLiteGetCtx(); } catch {}
  if (c && c.state === 'suspended') {
    acLiteResumeCtx(c);
  } else if (c && c.state === 'running') {
    acLiteScanPlaying();
  }
  setTimeout(() => {
    if (acLiteArmed && acLiteCtx && acLiteCtx.state !== 'running') acLiteArmGesture();
  }, 1200);
}

function acLiteDisarmGesture() {
  acLiteGestureOn = false;
  if (typeof window === 'undefined') return;
  for (const ev of AC_LITE_GESTURES) window.removeEventListener(ev, acLiteTryResume, true);
}

function acLiteArmGesture() {
  if (acLiteGestureOn || typeof window === 'undefined') return;
  acLiteGestureOn = true;
  for (const ev of AC_LITE_GESTURES) window.addEventListener(ev, acLiteTryResume, true);
}

/* --- виртуальный muted и DSP граф --- */

function acLiteNativeMutedGet(rawEl) {
  try {
    return AC_LITE_MUTED_DESC ? !!AC_LITE_MUTED_DESC.get.call(rawEl) : !!rawEl.muted;
  } catch {
    return false;
  }
}

function acLiteNativeMutedSet(rawEl, v) {
  try {
    if (AC_LITE_MUTED_DESC && AC_LITE_MUTED_DESC.set) AC_LITE_MUTED_DESC.set.call(rawEl, !!v);
    else rawEl.muted = !!v;
  } catch {}
}

function acLiteVirtualMute(st, v) {
  v = !!v;
  if (st.dead || st.phase !== 'active' || v === st.virtual) return;
  st.virtual = v;
  acLiteSetGain(st, v ? 0 : st.el.volume);
  setTimeout(() => {
    if (!st.dead) {
      try { st.el.dispatchEvent(new Event('volumechange')); } catch {}
    }
  }, 0);
}

function acLiteInstallVirtualMuted(st) {
  const rawEl = st.rawEl;
  st.prevOwnMutedDesc = Object.getOwnPropertyDescriptor(rawEl, 'muted') || null;
  st.virtual = acLiteNativeMutedGet(st.el);
  try {
    if (AC_LITE_WJS && typeof exportFunction === 'function') {
      const desc = new AC_LITE_WJS.Object();
      desc.configurable = true;
      desc.enumerable = false;
      desc.get = exportFunction(() => st.virtual, AC_LITE_WJS);
      desc.set = exportFunction(v => acLiteVirtualMute(st, v), AC_LITE_WJS);
      AC_LITE_WJS.Object.defineProperty(rawEl, 'muted', desc);
    } else {
      Object.defineProperty(rawEl, 'muted', {
        configurable: true,
        enumerable: false,
        get: () => st.virtual,
        set: v => acLiteVirtualMute(st, v),
      });
    }
    return true;
  } catch {
    return false;
  }
}

function acLiteRestoreNativeMuted(st) {
  if (st.nativeMuted === null) return;
  const v = st.virtual;
  const prev = st.prevOwnMutedDesc;
  st.nativeMuted = null;
  st.prevOwnMutedDesc = null;
  try { delete st.rawEl.muted; } catch {}
  if (prev) {
    try { (AC_LITE_WJS ? AC_LITE_WJS.Object : Object).defineProperty(st.rawEl, 'muted', prev); } catch {}
  }
  acLiteNativeMutedSet(st.el, v);
}

function acLiteSetGain(st, vol) {
  if (!st.outGain || !acLiteCtx || st.dead) return;
  const v = Math.max(0, Math.min(1, Number(vol) || 0));
  const now = acLiteCtx.currentTime;
  try {
    if (typeof st.outGain.gain.cancelAndHoldAtTime === 'function') st.outGain.gain.cancelAndHoldAtTime(now);
    st.outGain.gain.setTargetAtTime(v, now, v > 0 ? AC_LITE_RAMP_UP : AC_LITE_RAMP_DOWN);
  } catch {
    st.outGain.gain.value = v;
  }
}

function acLitePeakOf(an) {
  if (!an || !acLiteMeterBuf) return 0;
  an.getFloatTimeDomainData(acLiteMeterBuf);
  return acPeak(acLiteMeterBuf);
}

function acLiteActivate(st) {
  if (st.dead || st.phase === 'active') return;
  clearInterval(st.timer);
  st.timer = 0;
  st.noSignal = false;
  if (!acLiteInstallVirtualMuted(st)) {
    acLiteRelease(st, 'conflict');
    return;
  }
  st.nativeMuted = true;
  acLiteNativeMutedSet(st.el, true);
  st.phase = 'active';
  st.activeAt = performance.now();
  acLiteSetGain(st, st.el.volume);
  acLiteSyncMeterLoop();
  acLitePushStatus();
}

function acLiteProbe(st) {
  if (st.dead) return;
  const el = st.el;
  const rawEl = st.rawEl;
  if (acLiteDetectExtConflict()) {
    acLiteExtConflict = true;
    acLiteDisarm('ext_conflict');
    return;
  }
  if (acLiteIsDrmEl(el)) {
    acLiteRelease(st, 'drm');
    return;
  }
  if (!acLitePlaying(el)) {
    acLiteRelease(st, 'stopped');
    return;
  }
  if (el.isConnected) st.wasConnected = true;
  if (st.wasConnected && !el.isConnected) {
    acLiteSkip.set(rawEl, acLiteSrcKey(el));
    acLiteRelease(st, 'removed');
    return;
  }
  if (acLiteNativeMutedGet(el) || !el.volume) {
    acLiteRelease(st, 'stopped');
    return;
  }
  const pin = acLitePeakOf(st.inAn);
  st.lastPin = pin;
  if (pin <= AC_LITE_SIGNAL_EPS) {
    st.zeroFor = st.zeroFor || performance.now();
    const zeroMs = performance.now() - st.zeroFor;
    if (zeroMs >= AC_LITE_GIVEUP_MS) {
      acLiteRelease(st, 'nosignal');
      return;
    }
    if (zeroMs >= AC_LITE_NO_SIGNAL_MS && !st.noSignal) {
      st.noSignal = true;
      acLitePushStatus();
    }
    return;
  }
  st.zeroFor = 0;
  acLiteActivate(st);
}

function acLiteDispose(st) {
  for (const n of [st.srcNode, st.inAn, st.outAn, st.outGain]) {
    try { if (n) n.disconnect(); } catch {}
  }
  if (st.dsp) {
    for (const n of [st.dsp.comp, st.dsp.gain, st.dsp.shaper, st.dsp.dryGain, st.dsp.wetGain, st.dsp.output]) {
      try { if (n) n.disconnect(); } catch {}
    }
  }
}

function acLiteRelease(st, why) {
  if (!st || st.dead) return;
  st.dead = true;
  const rawEl = st.rawEl;
  acLiteStates.delete(rawEl);
  clearTimeout(st.timer);
  clearInterval(st.timer);
  st.timer = 0;
  for (const off of st.offs) {
    try { off(); } catch {}
  }
  st.offs = [];
  // Сперва полностью обнуляем и отключаем обработанный Web Audio выход,
  // чтобы при возврате натива не возникало одновременного перекрытия звука.
  if (st.outGain) {
    try {
      if (acLiteCtx) {
        const now = acLiteCtx.currentTime;
        if (typeof st.outGain.gain.cancelScheduledValues === 'function') st.outGain.gain.cancelScheduledValues(now);
        st.outGain.gain.setValueAtTime(0, now);
      }
      st.outGain.gain.value = 0;
    } catch {}
  }
  acLiteDispose(st);
  acLiteRestoreNativeMuted(st);
  acLiteMaybeCloseCtx();
  if (why === 'srcchange' || why === 'track' || why === 'ext_conflict' || why === 'ab' || why === 'disabled' || why === 'teardown' || why === 'unload') {
    acLiteVerdict.delete(rawEl);
  } else if (why === 'nosignal' || why === 'nocors' || why === 'conflict' || why === 'unsupported' || why === 'drm') {
    acLiteVerdict.set(rawEl, { key: acLiteSrcKey(rawEl), why });
  }
  acLiteSyncWatchdog();
  acLiteSyncMeterLoop();
  acLitePushStatus();
}

function acLiteReleaseAll(why) {
  for (const st of [...acLiteStates.values()]) acLiteRelease(st, why);
}

function acLiteWire(st, track) {
  const ac = acLiteCtx;
  clearTimeout(st.timer);
  clearInterval(st.timer);
  st.timer = 0;
  try {
    st.track = track;
    const wireStream = acLiteWireStream(st.stream, track);
    st.srcNode = ac.createMediaStreamSource(wireStream);
    st.inAn = ac.createAnalyser();
    st.inAn.fftSize = 1024;
    st.dsp = acCreateDsp(ac);
    st.outGain = ac.createGain();
    st.outGain.gain.value = 0;
    st.outAn = ac.createAnalyser();
    st.outAn.fftSize = 1024;
    st.srcNode.connect(st.inAn);
    st.srcNode.connect(st.dsp.input);
    st.dsp.output.connect(st.outGain);
    st.outGain.connect(ac.destination);
    st.dsp.output.connect(st.outAn);
  } catch {
    acLiteRelease(st, 'error');
    return;
  }
  acApplyDsp(st.dsp, acEffectiveSettings(), false);
  const trackGone = () => acLiteRelease(st, 'track');
  for (const ev of ['mute', 'ended']) {
    track.addEventListener(ev, trackGone);
    st.offs.push(() => track.removeEventListener(ev, trackGone));
  }
  acLiteProbe(st);
  if (!st.dead && st.phase === 'probe') {
    st.timer = setInterval(() => acLiteProbe(st), AC_LITE_PROBE_MS);
  }
  acLiteSyncWatchdog();
}

function acLiteListen(st) {
  const el = st.el;
  const rawEl = st.rawEl;
  const on = (target, type, fn) => {
    target.addEventListener(type, fn);
    st.offs.push(() => target.removeEventListener(type, fn));
  };
  on(el, 'volumechange', () => {
    if (st.dead || st.phase !== 'active') return;
    if (acLiteNativeMutedGet(el) !== true) {
      acLiteSkip.set(rawEl, st.srcKey);
      acLiteRelease(st, 'conflict');
      return;
    }
    acLiteSetGain(st, st.virtual ? 0 : el.volume);
  });
  const stop = () => acLiteRelease(st, 'stopped');
  const changed = () => acLiteRelease(st, 'srcchange');
  const onEnc = () => {
    acLiteDrmElements.add(rawEl);
    acLiteRelease(st, 'drm');
  };
  on(el, 'pause', stop);
  on(el, 'ended', stop);
  on(el, 'emptied', changed);
  on(el, 'loadstart', changed);
  on(el, 'error', changed);
  on(el, 'encrypted', onEnc);
  on(st.stream, 'addtrack', ev => {
    if (st.dead || !ev || !ev.track || ev.track.kind !== 'audio') return;
    if (!st.track) {
      acLiteWire(st, ev.track);
    } else if (st.track !== ev.track) {
      // Chromium при смене src добавляет новую дорожку в прежний поток — переподключаемся заново
      acLiteRelease(st, 'srcchange');
      setTimeout(() => {
        if (acLiteArmed && !acLiteAbBypass && !acLiteExtConflict) acLiteMaybeAttach(el);
      }, 0);
    }
  });
  on(st.stream, 'removetrack', () => {
    const t = acLiteAudioTrack(st.stream);
    if (st.track && t !== st.track) acLiteRelease(st, 'track');
  });
}

function acLiteMaybeAttach(el) {
  if (!acLiteArmed || acLiteAbBypass || acLiteExtConflict) return;
  if (!acLiteIsMediaEl(el)) return;
  const perm = acLitePermissionNow();
  if (!perm.allowed) return;
  if (acLiteDetectExtConflict()) {
    acLiteExtConflict = true;
    acLiteDisarm('ext_conflict');
    return;
  }
  const rawEl = acLiteRawEl(el);
  if (!acLitePlaying(el) || acLiteStates.has(rawEl)) return;
  const key = acLiteSrcKey(el);
  if (acLiteSkip.get(rawEl) === key) return;
  const v = acLiteVerdict.get(rawEl);
  if (v && v.key === key) return;
  if (acLiteNativeMutedGet(el) || !el.volume) return;

  if (acLiteIsDrmEl(el)) {
    acLiteVerdict.set(rawEl, { key, why: 'drm' });
    acLitePushStatus();
    return;
  }
  if (!acLiteSupportsCapture()) {
    acLiteVerdict.set(rawEl, { key, why: 'unsupported' });
    acLitePushStatus();
    return;
  }
  if (el.mozAudioCaptured === true) {
    acLiteVerdict.set(rawEl, { key, why: 'conflict' });
    acLitePushStatus();
    return;
  }

  let ac = null;
  try { ac = acLiteGetCtx(); } catch { acLitePushStatus(); return; }
  if (!ac || ac.state !== 'running') {
    if (ac && ac.state === 'suspended') acLiteResumeCtx(ac);
    acLiteArmGesture();
    acLiteMaybeCloseCtx();
    acLitePushStatus();
    return;
  }

  let stream = acLiteStreams.get(rawEl);
  if (stream && (typeof stream.getAudioTracks !== 'function' || !acLiteAudioTrack(stream))) {
    stream = null;
    acLiteStreams.delete(rawEl);
  }
  if (!stream) {
    try {
      stream = acLiteCallCapture(el);
    } catch (err) {
      // В Chrome/Edge cross-origin без CORS бросает SecurityError — оставляем нативный звук нетронутым
      const why = err && err.name === 'SecurityError' ? 'nocors' : 'unsupported';
      acLiteVerdict.set(rawEl, { key, why });
      acLiteMaybeCloseCtx();
      acLitePushStatus();
      return;
    }
    if (!stream || typeof stream.getAudioTracks !== 'function') {
      acLiteVerdict.set(rawEl, { key, why: 'unsupported' });
      acLiteMaybeCloseCtx();
      acLitePushStatus();
      return;
    }
    acLiteStreams.set(rawEl, stream);
  }

  const st = {
    el,
    rawEl,
    stream,
    srcKey: key,
    phase: 'probe',
    track: null,
    srcNode: null,
    inAn: null,
    outAn: null,
    outGain: null,
    dsp: null,
    timer: 0,
    offs: [],
    virtual: false,
    prevOwnMutedDesc: null,
    nativeMuted: null,
    noSignal: false,
    wasConnected: el.isConnected,
    zeroFor: 0,
    dspDeadSince: 0,
    activeAt: 0,
    dead: false,
  };
  acLiteStates.set(rawEl, st);
  acLiteListen(st);
  const track = acLiteAudioTrack(stream);
  if (track) {
    acLiteWire(st, track);
  } else {
    st.timer = setTimeout(() => {
      st.timer = 0;
      if (!st.track) acLiteRelease(st, 'nocors');
    }, 1500);
  }
  acLitePushStatus();
}

/* --- независимый watchdog активных графов --- */

function acLiteWatchdogTick() {
  if (acLiteDetectExtConflict()) {
    acLiteExtConflict = true;
    acLiteDisarm('ext_conflict');
    return;
  }
  if (!acLiteStates.size) {
    acLiteSyncWatchdog();
    return;
  }
  if (!acLiteCtx || acLiteCtx.state !== 'running') {
    acLiteReleaseAll('ctx');
    return;
  }
  const now = performance.now();
  for (const st of [...acLiteStates.values()]) {
    if (st.dead || st.phase !== 'active') continue;
    const el = st.el;
    const rawEl = st.rawEl;
    if (acLiteIsDrmEl(el)) {
      acLiteRelease(st, 'drm');
      continue;
    }
    if (!acLitePlaying(el) || (st.wasConnected && !el.isConnected)) {
      acLiteRelease(st, !el.isConnected ? 'removed' : 'stopped');
      continue;
    }
    if (acLiteSrcKey(el) !== st.srcKey) {
      acLiteRelease(st, 'srcchange');
      setTimeout(() => { if (acLiteArmed && !acLiteAbBypass) acLiteMaybeAttach(el); }, 0);
      continue;
    }
    if (!st.track || st.track.readyState !== 'live' || st.track.muted) {
      acLiteRelease(st, 'track');
      continue;
    }
    if (acLiteNativeMutedGet(el) !== true) {
      acLiteSkip.set(rawEl, st.srcKey);
      acLiteRelease(st, 'conflict');
      continue;
    }
    // Если вход звучит, пользователь не мьютит и выход DSP упал в 0 дольше 450 мс — срочный откат к нативу
    if (now - st.activeAt > 350 && !st.virtual && el.volume > 0.05) {
      const pin = acLitePeakOf(st.inAn);
      const pout = acLitePeakOf(st.outAn);
      if (pin > 0.01 && pout <= 1e-5) {
        st.dspDeadSince = st.dspDeadSince || now;
        if (now - st.dspDeadSince > 450) acLiteRelease(st, 'error');
      } else {
        st.dspDeadSince = 0;
      }
    }
  }
}

function acLiteSyncWatchdog() {
  if (acLiteStates.size && !acLiteWatchdogTimer) {
    acLiteWatchdogTimer = setInterval(acLiteWatchdogTick, 350);
  } else if (!acLiteStates.size && acLiteWatchdogTimer) {
    clearInterval(acLiteWatchdogTimer);
    acLiteWatchdogTimer = 0;
  }
}

/* --- наблюдатели, detached Audio() и lifecycle --- */

function acLiteElFromEvent(e) {
  try {
    const path = typeof e.composedPath === 'function' ? e.composedPath() : null;
    return (path && path[0]) || e.target;
  } catch {
    return e && e.target;
  }
}

function acLiteOnPlaying(e) {
  const el = acLiteElFromEvent(e);
  if (!acLiteIsMediaEl(el)) return;
  const raw = acLiteRawEl(el);
  const v = acLiteVerdict.get(raw);
  if (v && (v.why === 'track' || v.why === 'nosignal')) acLiteVerdict.delete(raw);
  acLiteMaybeAttach(el);
}

function acLiteOnVolumeEvt(e) {
  const el = acLiteElFromEvent(e);
  if (acLiteIsMediaEl(el)) acLiteMaybeAttach(el);
}

function acLiteOnEncrypted(e) {
  const el = acLiteElFromEvent(e);
  if (!acLiteIsMediaEl(el)) return;
  const raw = acLiteRawEl(el);
  acLiteDrmElements.add(raw);
  const st = acLiteStates.get(raw);
  if (st) {
    acLiteRelease(st, 'drm');
  } else {
    acLiteVerdict.set(raw, { key: acLiteSrcKey(el), why: 'drm' });
    acLitePushStatus();
  }
}

function acLiteRegisterMediaEl(el) {
  if (!acLiteIsMediaEl(el)) return;
  const raw = acLiteRawEl(el);
  if (acLiteDetachedSeen.has(raw)) return;
  const inShadow = raw.isConnected && raw.getRootNode && raw.getRootNode() !== document;
  if (raw.isConnected && !inShadow) return;
  acLiteDetachedSeen.add(raw);
  let target = el;
  if (AC_LITE_WJS && !el.wrappedJSObject && typeof XPCNativeWrapper === 'function') {
    try { target = XPCNativeWrapper(el); } catch {}
  }
  const onPlay = () => { if (acLiteArmed) acLiteMaybeAttach(target); };
  const onVol = () => { if (acLiteArmed) acLiteMaybeAttach(target); };
  if (AC_LITE_WJS && typeof exportFunction === 'function' && el === raw) {
    el.addEventListener('playing', exportFunction(onPlay, AC_LITE_WJS));
    el.addEventListener('volumechange', exportFunction(onVol, AC_LITE_WJS));
  } else {
    el.addEventListener('playing', onPlay);
    el.addEventListener('volumechange', onVol);
  }
  if (!raw.isConnected) acLiteKnownDetached.add(new WeakRef(target));
}

function acLiteHookPlay() {
  if (acLitePlayHooked || !AC_LITE_MEDIA_PROTO || !AC_LITE_ORIG_PLAY_DESC || typeof AC_LITE_ORIG_PLAY_DESC.value !== 'function') return;
  const origPlay = AC_LITE_ORIG_PLAY_DESC.value;
  // Без ...args/apply: cross-compartment массив аргументов в Firefox Xray ломает el.play() на strict CSP ("Permission denied to access property 'length'")
  const wrap = function () {
    if (acLiteArmed) {
      try { acLiteRegisterMediaEl(this); } catch {}
    }
    return origPlay.call(this);
  };
  try {
    if (AC_LITE_WJS && typeof exportFunction === 'function') {
      const desc = new AC_LITE_WJS.Object();
      desc.value = exportFunction(wrap, AC_LITE_WJS);
      desc.configurable = true;
      desc.writable = true;
      desc.enumerable = false;
      AC_LITE_WJS.Object.defineProperty(AC_LITE_MEDIA_PROTO, 'play', desc);
      acLiteInstalledPlayFn = (Object.getOwnPropertyDescriptor(AC_LITE_MEDIA_PROTO, 'play') || {}).value || desc.value;
    } else {
      Object.defineProperty(AC_LITE_MEDIA_PROTO, 'play', {
        value: wrap, configurable: true, writable: true, enumerable: false,
      });
      acLiteInstalledPlayFn = wrap;
    }
    acLitePlayHooked = true;
  } catch {}
}

function acLiteUnhookPlay() {
  if (!acLitePlayHooked || !AC_LITE_MEDIA_PROTO || !AC_LITE_ORIG_PLAY_DESC) return;
  try {
    const curDesc = Object.getOwnPropertyDescriptor(AC_LITE_MEDIA_PROTO, 'play');
    if (acLiteInstalledPlayFn && (!curDesc || curDesc.value !== acLiteInstalledPlayFn)) {
      // Поверх хука ACE уже установлена сторонняя обёртка — не сносим цепочку сайта;
      // при !acLiteArmed обёртка ACE сама работает как прозрачный вызов origPlay.
      acLitePlayHooked = false;
      acLiteInstalledPlayFn = null;
      return;
    }
    if (AC_LITE_WJS) {
      const desc = new AC_LITE_WJS.Object();
      desc.value = AC_LITE_ORIG_PLAY_DESC.value;
      desc.configurable = !!AC_LITE_ORIG_PLAY_DESC.configurable;
      desc.writable = !!AC_LITE_ORIG_PLAY_DESC.writable;
      desc.enumerable = !!AC_LITE_ORIG_PLAY_DESC.enumerable;
      AC_LITE_WJS.Object.defineProperty(AC_LITE_MEDIA_PROTO, 'play', desc);
    } else {
      Object.defineProperty(AC_LITE_MEDIA_PROTO, 'play', AC_LITE_ORIG_PLAY_DESC);
    }
  } catch {}
  acLitePlayHooked = false;
  acLiteInstalledPlayFn = null;
}

function acLiteScanPlaying() {
  if (!acLiteArmed || acLiteAbBypass || acLiteExtConflict) return;
  for (const el of acLiteAllMedia()) {
    if (acLiteIsDrmEl(el)) continue;
    if (acLitePlaying(el)) acLiteMaybeAttach(el);
  }
}

function acLiteArm() {
  if (acLiteArmed || typeof document === 'undefined') return;
  if (acLiteDetectExtConflict()) {
    acLiteExtConflict = true;
    acLitePushStatus();
    return;
  }
  acLiteArmed = true;
  document.addEventListener('playing', acLiteOnPlaying, true);
  document.addEventListener('volumechange', acLiteOnVolumeEvt, true);
  document.addEventListener('encrypted', acLiteOnEncrypted, true);
  acLiteHookPlay();
  acLiteScanPlaying();
  acLitePushStatus();
}

function acLiteDisarm(why) {
  acLiteDisarmGesture();
  if (acLiteArmed && typeof document !== 'undefined') {
    document.removeEventListener('playing', acLiteOnPlaying, true);
    document.removeEventListener('volumechange', acLiteOnVolumeEvt, true);
    document.removeEventListener('encrypted', acLiteOnEncrypted, true);
  }
  acLiteArmed = false;
  acLiteUnhookPlay();
  acLiteReleaseAll(why || 'disabled');
  acLitePushStatus();
}

function acLiteApplyAll() {
  const eff = acEffectiveSettings();
  for (const st of acLiteStates.values()) {
    if (st.dsp) acApplyDsp(st.dsp, eff, false);
  }
}

function acLiteApplySettings() {
  if (acLiteDetectExtConflict()) {
    acLiteExtConflict = true;
    if (acLiteArmed) acLiteDisarm('ext_conflict');
    else acLitePushStatus();
    return;
  }
  acLiteExtConflict = false;
  const perm = acLitePermissionNow();
  const want = perm.allowed && !acLiteAbBypass;
  acLiteApplyAll();
  if (want && !acLiteArmed) acLiteArm();
  else if (!want && acLiteArmed) acLiteDisarm(perm.allowed ? 'ab' : perm.reason);
  else if (want) acLiteScanPlaying();
  acLitePushStatus();
}

function acLiteSetAb(bypass) {
  acLiteAbBypass = !!bypass;
  if (acLiteAbBypass) {
    acLiteReleaseAll('ab');
  }
  acLiteApplySettings();
}

/* --- компактный метр (только при открытой панели) --- */

function acLiteMeterTick() {
  if (!acLiteMeterWanted || typeof acLiteOnMeter !== 'function') return;
  let inMax = 0;
  let outMax = 0;
  let red = 0;
  let anyActive = false;
  for (const st of acLiteStates.values()) {
    if (st.phase !== 'active' || st.dead) continue;
    anyActive = true;
    inMax = Math.max(inMax, acLitePeakOf(st.inAn));
    outMax = Math.max(outMax, acLitePeakOf(st.outAn));
    if (st.dsp && st.dsp.comp && typeof st.dsp.comp.reduction === 'number') {
      red = Math.min(red, st.dsp.comp.reduction);
    }
  }
  const now = performance.now();
  const inDb = anyActive ? acToDb(inMax) : -60;
  const outDb = anyActive ? acToDb(outMax) : -60;
  acLiteHoldIn = Math.max(inDb, acLiteHoldIn - 1.8);
  acLiteHoldOut = Math.max(outDb, acLiteHoldOut - 1.8);
  if (anyActive && outMax >= 0.995) acLiteClipUntil = now + 700;
  acLiteOnMeter({
    active: anyActive,
    in: Math.max(-60, acLiteHoldIn),
    out: Math.max(-60, acLiteHoldOut),
    reduction: anyActive ? red : 0,
    clip: now < acLiteClipUntil,
  });
}

function acLiteSyncMeterLoop() {
  const need = acLiteMeterWanted && acLiteStates.size > 0;
  if (need && !acLiteMeterTimer) {
    acLiteMeterTimer = setInterval(acLiteMeterTick, AC_LITE_METER_MS);
    acLiteMeterTick();
  } else if (!need && acLiteMeterTimer) {
    clearInterval(acLiteMeterTimer);
    acLiteMeterTimer = 0;
  }
}

function acLiteSetMeter(want) {
  acLiteMeterWanted = !!want;
  acLiteSyncMeterLoop();
  if (acLiteMeterWanted && typeof acLiteOnMeter === 'function') acLiteMeterTick();
}

function acLiteGetStatus() {
  const perm = acLitePermissionNow();
  let active = 0;
  let probing = 0;
  let nocors = 0;
  let drm = 0;
  let nosignal = 0;
  let conflict = 0;
  let unsupported = 0;
  for (const st of acLiteStates.values()) {
    if (st.phase === 'active') active++;
    else {
      probing++;
      if (st.noSignal) nosignal++;
    }
  }
  const all = acLiteAllMedia();
  for (const el of all) {
    const raw = acLiteRawEl(el);
    if (!acLitePlaying(el) || acLiteStates.has(raw)) continue;
    if (acLiteIsDrmEl(el)) { drm++; continue; }
    const v = acLiteVerdict.get(raw);
    if (!v || v.key !== acLiteSrcKey(el)) continue;
    if (v.why === 'drm') drm++;
    else if (v.why === 'nocors') nocors++;
    else if (v.why === 'nosignal') nosignal++;
    else if (v.why === 'conflict') conflict++;
    else if (v.why === 'unsupported') unsupported++;
  }
  if (!acLiteSupportsCapture()) unsupported = Math.max(unsupported, all.length ? 1 : 0);

  let reason = 'idle';
  if (acLiteDetectExtConflict() || acLiteExtConflict) reason = 'ext_conflict';
  else if (!perm.origin) reason = 'opaque_frame';
  else if (perm.reason === 'disabled') reason = 'disabled';
  else if (perm.reason === 'excluded') reason = 'excluded';
  else if (perm.reason === 'not_allowed') reason = 'not_allowed';
  else if (acLiteAbBypass) reason = 'ab';
  else if (!acLiteSupportsCapture()) reason = 'unsupported';
  else if (active > 0) reason = 'active';
  else if (drm > 0) reason = 'drm';
  else if (acLiteGestureOn || (acLiteCtx && acLiteCtx.state === 'suspended')) reason = 'gesture';
  else if (probing > 0 && nosignal === 0) reason = 'probing';
  else if (nocors > 0) reason = 'nocors';
  else if (nosignal > 0) {
    // В Firefox cross-origin без CORS даёт тихий поток (0.0); отличаем по наличию внешнего HTTP-источника без crossorigin
    const hasNoCorsHttp = all.some(el => {
      if (!acLitePlaying(el)) return false;
      const src = el.currentSrc || el.getAttribute('src') || '';
      if (!src || el.hasAttribute('crossorigin')) return false;
      try {
        const u = new URL(src, location.href);
        return (u.protocol === 'http:' || u.protocol === 'https:') && u.origin !== perm.origin;
      } catch {
        return false;
      }
    });
    reason = hasNoCorsHttp ? 'nocors' : 'nosignal';
  }
  else if (conflict > 0) reason = 'conflict';
  else if (unsupported > 0) reason = 'unsupported';
  else if (!all.length) reason = 'nomedia';
  else reason = 'paused';

  return {
    reason,
    origin: perm.origin,
    allowed: perm.allowed,
    mode: s ? s.mode : 'allowlist',
    abBypass: acLiteAbBypass,
    active,
    probing,
    media: all.length,
    drm,
    nocors,
    nosignal,
    conflict,
    unsupported,
    extConflict: acLiteExtConflict || acLiteDetectExtConflict(),
    gestureNeeded: acLiteGestureOn,
    ctxState: acLiteCtx ? acLiteCtx.state : 'idle',
  };
}

function acLitePushStatus() {
  if (typeof acLiteOnStatus === 'function') {
    try { acLiteOnStatus(acLiteGetStatus()); } catch {}
  }
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    acLiteOriginOf,
    acLiteResolveOrigin,
    acLiteEffectiveExclusions,
    acLiteIsExcluded,
    acLiteIsAncestorExcluded,
    acLiteEvaluateOrigin,
    acLiteEvaluateFramePermission,
  };
}
