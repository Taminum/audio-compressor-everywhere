/* ===== CORE: обратимый аудио-движок Firefox (captureStream) =====
 * Фрагмент без своей IIFE; ждёт `s` (nullable) и acAllowed из адаптера.
 * Element-hook (узел-источник медиаэлемента Web Audio) здесь не используется
 * ни в каком виде, включая fallback.
 *
 * Схема на элемент:
 *   элемент (играет нативно) ─captureStream()─► MediaStreamAudioSourceNode
 *     ├─► [IN-анализатор]
 *     └─► DSP (dsp.js) ─► outGain (0, пока не слышно) ─► AudioContext.destination
 *                          └─► [OUT-анализатор]
 *
 * Только стандартный captureStream(). Устаревший mozCaptureStream*() не подходит
 * принципиально: в Firefox он отключает элементу собственный вывод звука
 * (HTMLMediaElement::CaptureStreamInternal, AudioOutputConfig::NotNeeded) и
 * не по спецификации — «вернуть нативный звук» после такого захвата нельзя,
 * пока живёт элемент. Стандартный вывод звука элемента сохраняет.
 *
 * Захват на элементе необратим сам по себе: Firefox держит выходной поток до
 * гибели элемента и не даёт его отсоединить. Поэтому на элемент — ровно один
 * захват навсегда (acStreams), он же используется повторно; при возврате к
 * нативному звуку разбирается всё остальное (узлы, контекст, подписки).
 *
 * Жизненный цикл элемента: idle → probe → active.
 *   probe  — нативный звук не тронут, граф собран, но выхода нет; ждём
 *            подтверждения, что в захвате есть сигнал и контекст работает.
 *   active — элемент нативно заглушён (иначе двойной звук), играет DSP.
 * Элемент мьютится ТОЛЬКО после подтверждения сигнала: нулевой PCM в захвате
 * не трактуется как CORS-ошибка и не является поводом что-либо глушить.
 * Любой возврат в idle — полный: узлы разъединены, элементу возвращено его
 * собственное состояние muted.
 */

const AC_HOST = location.hostname;

const AC_SIGNAL_EPS = 1e-4; // −80 dBFS: ниже считается «сигнала нет»
const AC_PROBE_MS = 120; // такт проверки сигнала (только у probe-элементов)
const AC_CORS_PROBE_MS = 400; // когда при тишине проверяем сервер на поддержку CORS через HEAD
const AC_NO_SIGNAL_MS = 1500; // столько играем нативно, прежде чем признать «нет сигнала»
const AC_GIVEUP_MS = 30000; // столько держим пробу без сигнала, затем освобождаем (до следующего playing)
// Живость расширения. При удалении/отключении Firefox уничтожает релей
// (ISOLATED world) молча: Cu.nukeSandbox — ни события, ни ответа. Поэтому
// движок сам стучится к релею каждые AC_PING_MS и ждёт ответ AC_PONG_MS.
// Таймер ставится по отправке: урезание таймеров в фоновой вкладке (до 15 с
// на тик) лишь сдвигает стук, ложного отключения не даёт.
const AC_PING_MS = 2000;
const AC_PONG_MS = 6000;
const AC_RAMP_UP = 0.012; // постоянная времени подъёма outGain, с
const AC_RAMP_DOWN = 0.008; // …спада, с

const AC_MUTED_DESC = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'muted');

let acArmed = false; // разрешение есть, движок следит за медиа страницы
let acAllowed = false; // согласие сайта + верхнего сайта (от адаптера)
let acAbBypass = false; // A/B: сессионный обход (ТЗ §3 P2)
let acCtx = null; // AudioContext ACE (один на фрейм, закрывается в простое)
let acCtxCloseTimer = 0;
let acGestureOn = false;
const acStates = new Map(); // HTMLMediaElement → st (только подключённые)
const acVerdict = new WeakMap(); // el → { key, why }: вердикт для текущего источника
const acRetried = new WeakMap(); // el → srcKey: «нет сигнала» уже перепроверен после фона
const acSkip = new WeakMap(); // el → srcKey: не пытаться до смены источника
const acObjIds = new WeakMap(); // srcObject → id (для ключа источника)
let acObjSeq = 0;
const acCorsProbeCache = new Map(); // exactUrl → 'pending' | 'ok' | 'fail'
const acCorsFailedUrls = new Set(); // exactUrl: загрузка с crossOrigin='anonymous' провалилась
const acCorsReloading = new WeakMap(); // el → savedState во время явной CORS-перезагрузки
const acNoCorsOrigins = new WeakMap(); // el → { key, origin } (кандидат для экспериментального моста)
const acBridgeOwnedCors = new WeakMap(); // el → cdnOrigin (crossOrigin поставлен ради CORS-моста)
const acDetachedSeen = new WeakSet(); // detached-элементы, на которые уже повешен локальный слушатель
const acKnownDetached = new Set(); // Set<WeakRef<HTMLMediaElement>> для учёта статуса detached-элементов
const acStats = { total: 0, active: 0, probing: 0, noSignal: 0, corsAvailable: 0, conflicts: 0, unsupported: 0 };
let acLastStatus = null;
let acOnStatus = null;
let acOnMeter = null;
let acMeterOn = false;
let acMeterTimer = 0;
let acPingTimer = 0;
let acPongTimer = 0;
const acLegacy = window.__acEngine === true; // на странице ещё жив старый ACE 1.x

/* Сайты из встроенного DRM-списка пропускаются в allowlist-режиме, ЕСЛИ
 * владелец явно не добавил их в forceSites («Попробовать всё равно»).
 * В global-режиме исключения (включая DRM) проверяет background через excludedSites. */
function acSiteBlocked() {
  if (s && s.mode === 'global') return false;
  if (!AC_BLOCKLIST.some(h => AC_HOST === h || AC_HOST.endsWith('.' + h))) return false;
  return !(s && Array.isArray(s.forceSites) && s.forceSites.includes(AC_HOST));
}

const acActiveHere = () => !!s && s.enabled && !acSiteBlocked();
const acAutoCorsHere = () => !!(s && (s.autoCorsGlobal === true || (Array.isArray(s.autoCorsSites) && s.autoCorsSites.includes(location.origin))));
const acAutoCorsAttempted = new WeakMap(); // el → key (одна автоматическая попытка на поколение источника)
const acAutoCorsFailedUrls = new Set(); // url, где авто/ручной GET+crossorigin упал
const acCorsProbeMeta = new Map(); // url → { method, status, ok, redirected, crossOrigin, opaqueredirect }

const AC_SENSITIVE_PATH = new Set([
  'token', 'auth', 'sig', 'signature', 'hmac', 'session', 'private',
  'secret', 'signed', 'credential', 'credentials', 'password', 'oauth',
  'jwt', 'account', 'admin', 'billing', 'dm', 'messages',
]);

function acClassifySensitivePath(pathname) {
  if (typeof pathname !== 'string' || !pathname) return 'invalid_path';
  const segs = pathname.split('/').filter(Boolean);
  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i];
    if (AC_SENSITIVE_PATH.has(seg.toLowerCase())) return 'named_segment';
    if (/^eyJ[A-Za-z0-9_-]{16,}/i.test(seg)) return 'jwt_segment';
    if (i < segs.length - 1 && /^[a-f0-9]{32,}$/i.test(seg)) return 'hex_segment';
  }
  return null;
}

function acIsSensitivePath(pathname) {
  return acClassifySensitivePath(pathname) !== null;
}

function acNormalizeBridgeUrl(urlStr) {
  try {
    const u = new URL(urlStr);
    if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password) return null;
    return u.origin + u.pathname + u.search;
  } catch {
    return null;
  }
}

function acBridgeRulesHere() {
  const out = [];
  if (!s || !Array.isArray(s.corsBridgeRules)) return out;
  for (const r of s.corsBridgeRules) {
    if (r && r.page === location.origin && typeof r.cdn === 'string') out.push(r);
  }
  return out;
}

function acRuleMatchesUrl(r, normUrl, u) {
  if (!r || r.page !== location.origin) return false;
  if (r.scope === 'collection') {
    return u.origin === r.cdn && typeof r.pathPrefix === 'string' && u.pathname.startsWith(r.pathPrefix);
  }
  return r.url === normUrl;
}

function acResolveBridgeRule(url) {
  const norm = acNormalizeBridgeUrl(url);
  if (!norm || acHasSignedQuery(norm)) return null;
  let u;
  try {
    u = new URL(norm);
  } catch {
    return null;
  }
  const pathKind = acClassifySensitivePath(u.pathname);
  if (pathKind && pathKind !== 'hex_segment') return null;
  if (!acIsPrivateHost(AC_HOST) && acIsPrivateHost(u.hostname)) return null;

  let allowExact = null;
  let allowCol = null;
  for (const r of acBridgeRulesHere()) {
    if (!acRuleMatchesUrl(r, norm, u)) continue;
    if (pathKind === 'hex_segment') {
      if (r.scope !== 'exact' || r.persistence !== 'session') continue;
      if (r.action === 'allow' && r.publicHexConfirmed !== true) continue;
    }
    if (r.action === 'block') return r;
    if (r.scope === 'collection') {
      if (!allowCol || (r.pathPrefix && r.pathPrefix.length > allowCol.pathPrefix.length)) allowCol = r;
    } else {
      allowExact = r;
    }
  }
  return allowExact || allowCol;
}

function acBridgeRuleForUrl(url) {
  const r = acResolveBridgeRule(url);
  return r && r.action === 'allow' ? r : null;
}

function acHasActiveAllowBridgeHere() {
  return acBridgeRulesHere().some(r => r.action === 'allow');
}

const AC_SIGNED_PARAMS = new Set([
  'token', 'sig', 'signature', 'auth', 'expires', 'x-amz-signature',
  'x-amz-credential', 'x-goog-signature', 'policy', 'key-pair-id', 'hdnts', 'hmac',
]);

function acHasSignedQuery(urlStr) {
  try {
    const u = new URL(urlStr);
    if (u.username || u.password) return true;
    for (const k of u.searchParams.keys()) {
      if (AC_SIGNED_PARAMS.has(k.toLowerCase())) return true;
    }
    return false;
  } catch {
    return true;
  }
}

function acIsPrivateHost(hostname) {
  if (!hostname) return true;
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) return true;
  if (h === '::1' || h === '::' || h.startsWith('fe80:') || h.startsWith('fc') || h.startsWith('fd')) return true;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (m) {
    const [a, b] = [Number(m[1]), Number(m[2])];
    if (a === 127 || a === 10 || a === 0 || (a === 169 && b === 254) || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31)) return true;
  }
  return false;
}

function acEligibleBridgeCdn(url) {
  try {
    const u = new URL(url);
    if (u.origin === location.origin || (u.protocol !== 'http:' && u.protocol !== 'https:')) return null;
    if (acHasSignedQuery(url) || acIsSensitivePath(u.pathname)) return null;
    if (!acIsPrivateHost(AC_HOST) && acIsPrivateHost(u.hostname)) return null;
    if (AC_BLOCKLIST.some(h => u.hostname === h || u.hostname.endsWith('.' + h))) return null;
    return u.origin;
  } catch {
    return null;
  }
}

function acRedirectCandidateCheck(url) {
  const norm = acNormalizeBridgeUrl(url);
  if (!norm) return { ok: false, reason: 'invalid_url', pathKind: 'invalid_path', url: null };
  if (acHasSignedQuery(norm)) return { ok: false, reason: 'signed_query_blocked', pathKind: null, url: null };
  try {
    const u = new URL(norm);
    const pathKind = acClassifySensitivePath(u.pathname);
    if (!acIsPrivateHost(AC_HOST) && acIsPrivateHost(u.hostname)) {
      return { ok: false, reason: 'excluded_or_private_target', pathKind, url: null };
    }
    if (AC_BLOCKLIST.some(h => u.hostname === h || u.hostname.endsWith('.' + h))) {
      return { ok: false, reason: 'excluded_or_private_target', pathKind, url: null };
    }
    if (pathKind === 'named_segment') return { ok: false, reason: 'sensitive_named_blocked', pathKind, url: null };
    if (pathKind === 'jwt_segment') return { ok: false, reason: 'sensitive_jwt_blocked', pathKind, url: null };
    if (pathKind === 'invalid_path') return { ok: false, reason: 'invalid_url', pathKind, url: null };
    if (pathKind === 'hex_segment') return { ok: false, reason: 'hex_path_unverified', pathKind, url: norm };
    return { ok: true, reason: null, pathKind: null, url: norm };
  } catch {
    return { ok: false, reason: 'invalid_url', pathKind: 'invalid_path', url: null };
  }
}

/* --- примитивы --- */

function acCapFn(el) {
  // только стандартный API; на mozCaptureStream*() не переходим никогда (см. шапку)
  return typeof el.captureStream === 'function' ? 'captureStream' : null;
}

// один захват на элемент (см. шапку): повторное использование вместо накопления.
// Кэш переживает перезапуск расширения: новый экземпляр движка принимает его
// через замок window.__ace2 (адаптер), иначе каждый перезапуск добавлял бы
// элементу ещё один захват.
let acStreams = new WeakMap(); // el → MediaStream

function acAdoptStreams(cache) {
  // окно страницы доступно её же скриптам: принимаем только настоящий WeakMap
  if (cache instanceof WeakMap) acStreams = cache;
}

// актуальная звуковая дорожка захвата: после смены источника Firefox подменяет
// дорожки в том же потоке, поэтому берём последнюю живую
function acAudioTrack(stream) {
  const list = stream.getAudioTracks().filter(x => x.readyState === 'live');
  return list.length ? list[list.length - 1] : null;
}

const acPlaying = el => !el.paused && !el.ended && el.readyState >= 2;

function acSrcKey(el) {
  const o = el.srcObject;
  if (o) {
    let id = acObjIds.get(o);
    if (!id) {
      id = ++acObjSeq;
      acObjIds.set(o, id);
    }
    return 'obj:' + id;
  }
  return el.currentSrc || el.getAttribute('src') || '';
}

function acSetVerdict(el, why) {
  acVerdict.set(el, { key: acSrcKey(el), why });
}

function acElFromEvent(e) {
  const path = typeof e.composedPath === 'function' ? e.composedPath() : null;
  return (path && path[0]) || e.target;
}

function acEachMedia(root, fn) {
  if (root instanceof HTMLMediaElement) fn(root);
  else if (root && root.querySelectorAll) root.querySelectorAll('audio, video').forEach(fn);
}

function acPeakOf(an) {
  an.getFloatTimeDomainData(acMeterBuf);
  return acPeak(acMeterBuf);
}

function acResolveHttpUrl(raw) {
  if (typeof raw !== 'string' || !raw) return null;
  try {
    const u = new URL(raw, location.href);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return u.href;
  } catch {
    return null;
  }
}

function acMediaHttpUrl(el) {
  if (!el || el.srcObject) return null;
  return acResolveHttpUrl(el.currentSrc || el.getAttribute('src') || '');
}

function acIsCrossOriginHttp(url) {
  if (!url) return false;
  try {
    return new URL(url).origin !== location.origin;
  } catch {
    return false;
  }
}

function acAllKnownMedia() {
  const seen = new Set();
  const out = [];
  const add = el => {
    if (el instanceof HTMLMediaElement && !seen.has(el)) {
      seen.add(el);
      out.push(el);
    }
  };
  const walk = root => {
    acEachMedia(root, add);
    try {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT, {
        acceptNode: n => (n.shadowRoot ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP),
      });
      for (let n = walker.nextNode(); n; n = walker.nextNode()) walk(n.shadowRoot);
    } catch {}
  };
  walk(document);
  for (const st of acStates.values()) add(st.el);
  for (const ref of [...acKnownDetached]) {
    const el = ref.deref();
    if (!el) {
      acKnownDetached.delete(ref);
      continue;
    }
    add(el);
  }
  return out;
}

/* --- контекст --- */

function acOnCtxState() {
  if (!acCtx) return;
  if (acCtx.state === 'running') {
    acScanPlaying();
  } else if (acCtx.state === 'closed') {
    acCtx = null;
  } else {
    // suspended: DSP молчит, а элементы заглушены — немедленно назад к нативному
    acReleaseAll('ctx');
    acArmGesture();
  }
}

function acGetCtx() {
  if (acCtx && acCtx.state === 'closed') acCtx = null;
  if (!acCtx) {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    acCtx = new AC({ latencyHint: 'playback' });
    acCtx.addEventListener('statechange', acOnCtxState);
  }
  clearTimeout(acCtxCloseTimer);
  acCtxCloseTimer = 0;
  return acCtx;
}

function acMaybeCloseCtx() {
  if (acStates.size || !acCtx) return;
  clearTimeout(acCtxCloseTimer);
  acCtxCloseTimer = setTimeout(() => {
    acCtxCloseTimer = 0;
    if (!acStates.size && acCtx) {
      const c = acCtx;
      acCtx = null;
      c.removeEventListener('statechange', acOnCtxState);
      c.close().catch(() => {});
    }
  }, 3000);
}

/* Пока контекст заблокирован autoplay-политикой (нет жеста пользователя),
 * ждём первый жест. Подписки живут только до жеста. */
const AC_GESTURES = ['pointerdown', 'keydown', 'touchstart'];

function acTryResume() {
  acDisarmGesture();
  let c = null;
  try {
    c = acGetCtx();
  } catch {}
  if (c && c.state === 'suspended') c.resume().catch(() => {});
  // не вышло (жест не зачёлся) — перевооружиться после ответа контекста
  setTimeout(() => {
    if (acArmed && acCtx && acCtx.state !== 'running') acArmGesture();
  }, 1500);
}

function acDisarmGesture() {
  acGestureOn = false;
  for (const t of AC_GESTURES) window.removeEventListener(t, acTryResume, true);
}

function acArmGesture() {
  if (acGestureOn) return;
  acGestureOn = true;
  for (const t of AC_GESTURES) window.addEventListener(t, acTryResume, true);
}

/* --- подключение --- */

function acMaybeAttach(el) {
  if (!acArmed || acAbBypass || acLegacy) return;
  if (!(el instanceof HTMLMediaElement) || !acPlaying(el)) return;
  if (acIsoIsActive(el)) return; // уже обрабатывается изолированным конвейером
  if (acStates.has(el)) return; // повторная обработка одного элемента исключена
  const key = acSrcKey(el);
  if (acSkip.get(el) === key) return; // конфликт с этим источником — не воюем
  const v = acVerdict.get(el);
  if (v && v.key === key) {
    if (v.why === 'nosignal' && acIsoEnabled()) acIsoTrackEl(el);
    return;
  }
  if (el.muted || !el.volume) return; // страница/пользователь выключили звук

  const fn = acCapFn(el);
  if (!fn) {
    acStats.unsupported++;
    acSetVerdict(el, 'unsupported');
    acPushStatus();
    return;
  }
  if (el.mozAudioCaptured === true) {
    // звук элемента уже забрал чужой граф (сайт или другое расширение)
    acStats.conflicts++;
    acSetVerdict(el, 'conflict');
    acPushStatus();
    return;
  }
  // контекст обязан работать ДО мьюта элемента: suspended-граф — это тишина
  let ac;
  try {
    ac = acGetCtx();
  } catch {
    acPushStatus();
    return;
  }
  if (!ac || ac.state !== 'running') {
    // заблокирован autoplay-политикой: ждём жеста пользователя, оригинал играет;
    // изолированный MP4-конвейер в background может работать независимо от autoplay страницы
    if (acIsoEnabled()) acIsoTrackEl(el);
    acArmGesture();
    acMaybeCloseCtx();
    return;
  }
  const urlNow = acMediaHttpUrl(el);
  if (urlNow && !el.hasAttribute('crossorigin') && !acCorsFailedUrls.has(urlNow) && !acCorsReloading.has(el)) {
    const keyNow = acSrcKey(el);
    const metaNow = acCorsProbeMeta.get(urlNow);
    const autoReady = acAutoCorsHere() && acAutoCorsAttempted.get(el) !== keyNow && metaNow && metaNow.ok && metaNow.crossOrigin;
    if (acBridgeRuleForUrl(urlNow)) {
      if (acCorsReloadElement(el, urlNow, 'bridge')) return;
    } else if (autoReady) {
      if (acCorsReloadElement(el, urlNow, 'auto')) return;
    }
  }

  let stream = acStreams.get(el);
  // кэш достаётся через окно страницы: постороннее значение не используем
  if (stream && !(stream instanceof MediaStream)) {
    stream = null;
    acStreams.delete(el);
  }
  if (!stream) {
    try {
      stream = el[fn]();
    } catch {
      // не захватывается — оригинал на месте; повтор при следующем playing
      acMaybeCloseCtx();
      acPushStatus();
      return;
    }
    acStreams.set(el, stream);
  }
  const st = {
    el,
    stream,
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
    nativeMuted: null,
    noSignal: false,
    corsProbed: false,
    corsAvailable: false,
    noCorsOrigin: null,
    wasConnected: el.isConnected,
    zeroFor: 0,
    dead: false,
  };
  acStates.set(el, st);
  acStats.total++;
  // видео ACE не нужно: дорожки видео остановить сразу, чтобы не держать конвейер
  acStopVideo(stream);
  acListen(st);
  const track = acAudioTrack(stream);
  if (track) {
    acWire(st, track);
  } else {
    // дорожка может появиться чуть позже play()
    st.timer = setTimeout(() => {
      st.timer = 0;
      if (!st.track) acRelease(st, 'noaudio');
    }, 1500);
  }
  acPushStatus();
}

function acWire(st, track) {
  const ac = acCtx;
  clearTimeout(st.timer);
  clearInterval(st.timer);
  st.timer = 0;
  try {
    st.track = track;
    st.srcNode = ac.createMediaStreamSource(st.stream);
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
    acRelease(st, 'error');
    return;
  }
  acApplyDsp(st.dsp, acEffectiveSettings(), false);
  acBindTrack(st, track);
  acProbe(st);
  if (!st.dead) st.timer = setInterval(() => acProbe(st), AC_PROBE_MS);
}

function acListen(st) {
  const el = st.el;
  const on = (target, type, fn) => {
    target.addEventListener(type, fn);
    st.offs.push(() => target.removeEventListener(type, fn));
  };
  const stop = () => acRelease(st, 'stopped');
  const changed = () => acRelease(st, 'srcchange');
  on(el, 'volumechange', () => acOnVolume(st));
  on(el, 'pause', stop);
  on(el, 'ended', stop);
  // emptied/loadstart/error: источник сменился — старый захват немедленно
  // прекратить, новый захват только после новой проверки
  on(el, 'emptied', changed);
  on(el, 'loadstart', changed);
  on(el, 'error', changed);
  on(st.stream, 'addtrack', ev => {
    if (st.dead || !ev.track) return;
    if (ev.track.kind === 'audio') {
      if (!st.track) acWire(st, ev.track);
    } else {
      ev.track.stop();
    }
  });
  on(st.stream, 'removetrack', () => {
    const t = acAudioTrack(st.stream);
    if (st.track && t !== st.track) acRelease(st, 'track');
  });
}

function acBindTrack(st, track) {
  const gone = () => acRelease(st, 'track');
  const on = type => {
    track.addEventListener(type, gone);
    st.offs.push(() => track.removeEventListener(type, gone));
  };
  on('mute');
  on('ended');
}

/* --- probe: элемент играет нативно, ищем сигнал в захвате --- */

function acProbeCorsHead(st, el, url) {
  if (!acArmed || !acAllowed || st.dead) return;
  const eligCdn = acEligibleBridgeCdn(url);
  const normUrl = acNormalizeBridgeUrl(url);
  const bridgeRule = acBridgeRuleForUrl(url);
  if (bridgeRule) {
    if (!st.dead && st.el === el && acMediaHttpUrl(el) === url && !el.hasAttribute('crossorigin')) {
      if (!acCorsReloadElement(el, url, 'bridge')) {
        st.corsAvailable = true;
        acPushStatus();
      }
    }
    return;
  }
  const checkMark = () => {
    const curKey = acSrcKey(el);
    if (acMediaHttpUrl(el) !== url || el.hasAttribute('crossorigin')) return;
    if (acAutoCorsHere() && !acCorsFailedUrls.has(url) && acAutoCorsAttempted.get(el) !== curKey) {
      if (acCorsReloadElement(el, url, 'auto')) return;
    }
    if (!st.dead && st.el === el) {
      st.corsAvailable = true;
      acPushStatus();
    } else if (st.dead && acPlaying(el)) {
      const v = acVerdict.get(el);
      if (v && v.key === curKey && v.why === 'nosignal') {
        acSetVerdict(el, 'corsavailable');
        acPushStatus();
      }
    }
  };
  const markNoCors = () => {
    if (eligCdn && normUrl) {
      const res = { cdn: eligCdn, url: normUrl };
      acNoCorsOrigins.set(el, { key: acSrcKey(el), ...res });
      if (!st.dead && st.el === el) st.noCorsResource = res;
    }
    if (acIsoEnabled() && !acCorsReloading.has(el)) acIsoTrackEl(el);
    acPushStatus();
  };
  const cached = acCorsProbeCache.get(url);
  if (cached === 'ok') {
    checkMark();
    return;
  }
  if (cached === 'fail') {
    markNoCors();
    return;
  }
  if (cached === 'pending') return;
  acCorsProbeCache.set(url, 'pending');

  const finalizeProbe = (ok, meta) => {
    acCorsProbeMeta.set(url, meta);
    acCorsProbeCache.set(url, ok ? 'ok' : 'fail');
    acPushStatus();
    if (ok) checkMark();
    else markNoCors();
  };

  const acCorsGetRange = (initialCross, headRedirected, onDone) => {
    fetch(url, { method: 'GET', mode: 'cors', credentials: 'omit', headers: { Range: 'bytes=0-0' } })
      .then(gr => {
        try { if (gr && gr.body) gr.body.cancel().catch(() => {}); } catch {}
        const finalUrl = gr && gr.url ? gr.url : url;
        const gCross = acIsCrossOriginHttp(finalUrl) || (initialCross && !gr?.url);
        const redirected = !!(headRedirected || (gr && gr.redirected));
        if (gr && gr.ok && gCross) {
          onDone(true, { outcome: 'cors_ok', method: 'GET_RANGE', status: gr.status, ok: true, redirected, crossOrigin: true, crossOriginConfirmed: true, opaqueredirect: false });
          return;
        }
        if (gr && gr.ok && !gCross) {
          onDone(false, { outcome: 'same_origin_ok', method: 'GET_RANGE', status: gr.status, ok: false, redirected, crossOrigin: false, crossOriginConfirmed: true, opaqueredirect: false });
          return;
        }
        onDone(false, { outcome: 'http_rejected', method: 'GET_RANGE', status: gr ? gr.status : 0, ok: false, redirected, crossOrigin: gCross, crossOriginConfirmed: true, opaqueredirect: false });
      })
      .catch(() => {
        if (!acIsCrossOriginHttp(url)) {
          // Проверка факта редиректа без раскрытия конечного origin/ACAO (opaque redirect)
          fetch(url, { method: 'HEAD', mode: 'cors', redirect: 'manual', credentials: 'omit' })
            .then(r2 => {
              const opq = !!(r2 && r2.type === 'opaqueredirect');
              onDone(false, {
                outcome: opq ? 'redirect_unknown' : 'network_error',
                method: 'HEAD+GET_RANGE',
                status: r2 ? r2.status : 0,
                ok: false,
                redirected: opq || !!headRedirected,
                crossOrigin: opq ? null : false,
                crossOriginConfirmed: !opq,
                opaqueredirect: opq,
              });
            })
            .catch(() => {
              onDone(false, { outcome: 'network_error', method: 'HEAD+GET_RANGE', status: 0, ok: false, redirected: !!headRedirected, crossOrigin: false, crossOriginConfirmed: false, opaqueredirect: false });
            });
          return;
        }
        onDone(false, { outcome: 'cors_rejected', method: 'HEAD+GET_RANGE', status: 0, ok: false, redirected: !!headRedirected, crossOrigin: true, crossOriginConfirmed: true, opaqueredirect: false });
      });
  };

  fetch(url, { method: 'HEAD', mode: 'cors', credentials: 'omit' })
    .then(res => {
      const finalUrl = res && res.url ? res.url : url;
      const isCross = acIsCrossOriginHttp(finalUrl);
      const redirected = !!(res && res.redirected);
      if (res && res.ok && isCross) {
        finalizeProbe(true, { outcome: 'cors_ok', method: 'HEAD', status: res.status, ok: true, redirected, crossOrigin: true, crossOriginConfirmed: true, opaqueredirect: false });
        return;
      }
      if (res && res.ok && !isCross) {
        finalizeProbe(false, { outcome: 'same_origin_ok', method: 'HEAD', status: res.status, ok: false, redirected, crossOrigin: false, crossOriginConfirmed: true, opaqueredirect: false });
        return;
      }
      // Ряд динамических медиа-скриптов (включая ?file=...) запрещает HEAD (400/403/405/501) при работающем Range GET
      if (res && (res.status === 400 || res.status === 403 || res.status === 405 || res.status === 501)) {
        acCorsGetRange(isCross, redirected, finalizeProbe);
        return;
      }
      finalizeProbe(false, { outcome: 'http_rejected', method: 'HEAD', status: res ? res.status : 0, ok: false, redirected, crossOrigin: isCross, crossOriginConfirmed: true, opaqueredirect: false });
    })
    .catch(() => {
      // HEAD мог упасть из-за отсутствия ACAO на 405/403 ответах HEAD или сброса HEAD сервером — проверяем Range GET
      acCorsGetRange(acIsCrossOriginHttp(url), false, finalizeProbe);
    });
}

function acProbe(st) {
  if (st.dead) return;
  const el = st.el;
  if (!acPlaying(el)) {
    acRelease(st, 'stopped');
    return;
  }
  if (el.isConnected) st.wasConnected = true;
  if (st.wasConnected && !el.isConnected) {
    acSkip.set(el, acSrcKey(el));
    acRelease(st, 'removed');
    return;
  }
  if (el.muted || !el.volume) {
    acRelease(st, 'stopped'); // страницу устроила тишина — вернёмся по volumechange
    return;
  }
  const pin = acPeakOf(st.inAn);
  if (pin <= AC_SIGNAL_EPS) {
    // тишина: пауза в контенте или недоступный источник (cross-origin без CORS)
    // — не одно и то же, по амплитуде CORS не классифицируем. Оригинал играет.
    st.zeroFor = st.zeroFor || performance.now();
    const zeroMs = performance.now() - st.zeroFor;
    if (!st.corsProbed && zeroMs >= AC_CORS_PROBE_MS) {
      st.corsProbed = true;
      const url = acMediaHttpUrl(el);
      if (url && !el.hasAttribute('crossorigin') && !acCorsFailedUrls.has(url)) {
        acProbeCorsHead(st, el, url);
      }
    }
    if (zeroMs >= AC_GIVEUP_MS) {
      // сигнала нет слишком долго: отпустить захват, оригинал продолжает играть;
      // новая проба — при следующем playing (пауза/возобновление, смена источника)
      if (!st.corsAvailable && acIsoEnabled() && !acCorsReloading.has(el)) acIsoTrackEl(el);
      acRelease(st, st.corsAvailable ? 'corsavailable' : 'nosignal');
      return;
    }
    if (zeroMs >= AC_NO_SIGNAL_MS && !st.noSignal) {
      st.noSignal = true;
      acStats.noSignal++;
      if (!st.corsAvailable && acIsoEnabled() && !acCorsReloading.has(el)) acIsoTrackEl(el);
      acPushStatus();
    }
    return;
  }
  st.zeroFor = 0;
  st.corsAvailable = false;
  acActivate(st);
}

/* --- active: элемент нативно заглушён, играет DSP --- */

function acActivate(st) {
  const el = st.el;
  // Нативный captureStream() всегда приоритетнее изолированного конвейера
  acIsoReleaseEl(el);
  clearInterval(st.timer);
  st.timer = 0;
  st.noSignal = false;
  // Виртуальный muted: страница видит и меняет своё состояние как обычно,
  // а нативно элемент заглушён. Без этого плеер показывал бы «выкл», хотя
  // звук идёт, и кнопка mute сайта рассинхронизировалась бы.
  st.virtual = el.muted; // здесь всегда false
  try {
    Object.defineProperty(el, 'muted', {
      configurable: true,
      enumerable: false,
      get: () => st.virtual,
      set: v => acVirtualMute(st, v),
    });
  } catch {
    acRelease(st, 'conflict');
    return;
  }
  acNativeMute(st, true);
  st.phase = 'active';
  acSetGain(st, el.volume);
  acPushStatus();
}

function acVirtualMute(st, v) {
  v = !!v;
  if (st.phase !== 'active' || v === st.virtual) return;
  st.virtual = v;
  acSetGain(st, v ? 0 : st.el.volume); // намеренный mute страницы/пользователя уважаем
  // нативное свойство оповещает страницу volumechange — делаем так же
  setTimeout(() => {
    if (!st.dead) st.el.dispatchEvent(new Event('volumechange'));
  }, 0);
}

function acNativeMute(st, m) {
  if (st.nativeMuted === m) return;
  st.nativeMuted = m;
  AC_MUTED_DESC.set.call(st.el, m);
}

function acSetGain(st, v) {
  // плавный переход от текущего значения: без клиппинга и скачка уровня
  st.outGain.gain.setTargetAtTime(v, acCtx.currentTime, v > 0 ? AC_RAMP_UP : AC_RAMP_DOWN);
}

function acOnVolume(st) {
  const el = st.el;
  if (st.dead || st.phase !== 'active') return;
  if (AC_MUTED_DESC.get.call(el) !== true) {
    // кто-то размьютил элемент в обход нашего свойства — не воюем:
    // уходим и возвращаем странице её звук до смены источника
    acSkip.set(el, acSrcKey(el));
    acRelease(st, 'conflict');
    return;
  }
  acSetGain(st, st.virtual ? 0 : el.volume);
}

/* --- возврат к нативному пути --- */

function acRelease(st, why) {
  if (st.dead) return;
  st.dead = true;
  const el = st.el;
  acStates.delete(el);
  clearTimeout(st.timer);
  clearInterval(st.timer);
  st.timer = 0;
  for (const off of st.offs) {
    try {
      off();
    } catch {}
  }
  st.offs = [];
  if (st.nativeMuted !== null) {
    // вернуть странице её собственное состояние: виртуальное свойство снести,
    // нативное значение выставить тем, что страница считает актуальным
    const v = st.virtual;
    st.nativeMuted = null;
    try {
      delete el.muted;
    } catch {}
    try {
      AC_MUTED_DESC.set.call(el, v);
    } catch {}
  }
  if (st.outGain) {
    // короткий спад пересекается с возвратом нативного звука — без провала
    try {
      st.outGain.gain.setTargetAtTime(0, acCtx.currentTime, AC_RAMP_DOWN);
    } catch {}
  }
  if (st.dsp || st.srcNode) setTimeout(() => acDispose(st), 60);
  acMaybeCloseCtx();
  if (why === 'srcchange' || why === 'track' || why === 'corsreload' || why === 'iso') acVerdict.delete(el);
  else if (why === 'noaudio' || why === 'nosignal' || why === 'corsavailable') acSetVerdict(el, why);
  else if (why === 'conflict') {
    acStats.conflicts++;
    acSetVerdict(el, why);
  }
  acPushStatus();
}

/* --- явная CORS-перезагрузка элемента с сохранением позиции и состояния --- */

function acRestoreElState(el, saved) {
  try {
    el.volume = saved.volume;
    el.muted = saved.muted;
    if (Number.isFinite(saved.playbackRate) && saved.playbackRate > 0) el.playbackRate = saved.playbackRate;
  } catch {}
  if (saved.time > 0) {
    try {
      if (!Number.isFinite(el.duration) || el.duration > saved.time) el.currentTime = saved.time;
    } catch {}
  }
  if (saved.wasPlaying) {
    try {
      el.play().catch(() => {});
    } catch {}
  }
}

function acRevertCorsElement(el, saved) {
  acCorsReloading.delete(el);
  acCorsFailedUrls.add(saved.url);
  acAutoCorsFailedUrls.add(saved.url);
  acBridgeOwnedCors.delete(el);
  acAceOwnedCors.delete(el);
  try {
    if (saved.hadAttr && saved.prevAttr !== null) el.setAttribute('crossorigin', saved.prevAttr);
    else el.removeAttribute('crossorigin');
  } catch {}
  if (saved.key && acSrcKey(el) !== saved.key) {
    acPushStatus();
    return;
  }
  const onMeta = () => {
    if (!saved.key || acSrcKey(el) === saved.key) acRestoreElState(el, saved);
  };
  el.addEventListener('loadedmetadata', onMeta, { once: true });
  acSetVerdict(el, 'nosignal');
  acPushStatus();
  try {
    AC_ORIG_LOAD.call(el);
  } catch {}
}

function acAttachCorsReloadGuards(el, saved) {
  const clean = () => {
    el.removeEventListener('loadedmetadata', onMeta);
    el.removeEventListener('playing', onPlay);
    el.removeEventListener('error', onErr);
  };
  const stale = () => !!(saved.key && acSrcKey(el) !== saved.key);
  const onMeta = () => {
    if (stale()) {
      clean();
      acCorsReloading.delete(el);
      return;
    }
    acRestoreElState(el, saved);
  };
  const onPlay = () => {
    clean();
    acCorsReloading.delete(el);
    if (!stale()) acMaybeAttach(el);
  };
  const onErr = () => {
    clean();
    acRevertCorsElement(el, saved);
  };
  el.addEventListener('loadedmetadata', onMeta, { once: true });
  el.addEventListener('playing', onPlay, { once: true });
  el.addEventListener('error', onErr, { once: true });
}

function acCorsReloadElement(el, explicitUrl, mode) {
  if (!acArmed || !acAllowed) return false;
  const url = explicitUrl || acMediaHttpUrl(el);
  if (!url || acCorsReloading.has(el)) return false;
  if (mode !== 'manual' && mode !== 'bridge' && acCorsFailedUrls.has(url)) return false;
  const key = acSrcKey(el);
  if (mode === 'auto') {
    if (acAutoCorsAttempted.get(el) === key) return false;
    acAutoCorsAttempted.set(el, key);
  }
  const saved = {
    url,
    key,
    time: Number.isFinite(el.currentTime) ? el.currentTime : 0,
    wasPlaying: !el.paused && !el.ended,
    volume: el.volume,
    muted: el.muted,
    playbackRate: el.playbackRate,
    hadAttr: el.hasAttribute('crossorigin'),
    prevAttr: el.getAttribute('crossorigin'),
  };
  const st = acStates.get(el);
  if (st) acRelease(st, 'corsreload');
  acVerdict.delete(el);
  acCorsReloading.set(el, saved);
  const bridgeRule = acBridgeRuleForUrl(url);
  try {
    el.crossOrigin = 'anonymous';
    if (!saved.hadAttr) acAceOwnedCors.add(el);
    if (bridgeRule) acBridgeOwnedCors.set(el, acNormalizeBridgeUrl(url) || url);
  } catch {
    acCorsReloading.delete(el);
    return false;
  }
  acAttachCorsReloadGuards(el, saved);
  try {
    AC_ORIG_LOAD.call(el);
    return true;
  } catch {
    acRevertCorsElement(el, saved);
    return false;
  }
}

function acCorsReload() {
  if (!acArmed || !acAllowed) return false;
  let triggered = false;
  const candidates = new Set();
  for (const st of acStates.values()) {
    const nc = acNoCorsOrigins.get(st.el);
    const url = acMediaHttpUrl(st.el);
    if (st.corsAvailable || (url && acBridgeRuleForUrl(url)) || (nc && nc.key === acSrcKey(st.el) && acBridgeRuleForUrl(nc.url))) {
      candidates.add(st.el);
    }
  }
  for (const el of acAllKnownMedia()) {
    const v = acVerdict.get(el);
    const key = acSrcKey(el);
    const nc = acNoCorsOrigins.get(el);
    const url = acMediaHttpUrl(el);
    if (
      acPlaying(el) &&
      !el.hasAttribute('crossorigin') &&
      ((v && v.key === key && v.why === 'corsavailable') ||
        (nc && nc.key === key && acBridgeRuleForUrl(nc.url)) ||
        (url && acBridgeRuleForUrl(url)))
    ) {
      candidates.add(el);
    }
  }
  for (const el of candidates) {
    if (acCorsReloadElement(el, null, 'manual')) triggered = true;
  }
  acPushStatus();
  return triggered;
}

function acReleaseAll(why) {
  for (const st of [...acStates.values()]) acRelease(st, why);
}

function acStopVideo(stream) {
  try {
    for (const t of stream.getVideoTracks()) t.stop();
  } catch {}
}

function acDispose(st) {
  // звуковую дорожку захвата не останавливаем: она живёт столько же, сколько
  // элемент, и нужна для повторного подключения; видео ACE не нужно
  acStopVideo(st.stream);
  for (const n of [st.srcNode, st.inAn, st.outAn, st.outGain]) {
    try {
      if (n) n.disconnect();
    } catch {}
  }
  if (st.dsp) {
    for (const n of [st.dsp.comp, st.dsp.gain, st.dsp.shaper, st.dsp.dryGain, st.dsp.wetGain, st.dsp.output]) {
      try {
        if (n) n.disconnect();
      } catch {}
    }
  }
}

/* --- наблюдение за страницей (только на вооружённом движке) --- */

function acOnPlaying(e) {
  const el = acElFromEvent(e);
  if (!(el instanceof HTMLMediaElement)) return;
  // «нет сигнала» / потеря трека — вердикт до следующего playing, а не навсегда
  const v = acVerdict.get(el);
  if (v && (v.why === 'track' || v.why === 'nosignal' || v.why === 'corsavailable')) acVerdict.delete(el);
  acMaybeAttach(el);
}

function acOnDocVolume(e) {
  const el = acElFromEvent(e);
  if (el instanceof HTMLMediaElement) acMaybeAttach(el);
}

/* --- detached new Audio() + экспериментальный auto-CORS перед загрузкой --- */

const AC_MEDIA_PROTO = HTMLMediaElement.prototype;
const AC_ORIG_PLAY = AC_MEDIA_PROTO.play;
const AC_ORIG_LOAD = AC_MEDIA_PROTO.load;
const AC_ORIG_SET_ATTR = AC_MEDIA_PROTO.setAttribute;
const AC_SRC_DESC = Object.getOwnPropertyDescriptor(AC_MEDIA_PROTO, 'src');
let acPlayHooked = false;
let acAutoCorsHooked = false;
const acAutoCorsTagged = new WeakMap(); // el → url (auto-CORS поставлен перед загрузкой)
const acAceOwnedCors = new WeakSet(); // el: crossorigin='anonymous' поставлен именно ACE (не страницей)
const acAutoCorsPlayWanted = new WeakSet(); // el: страница вызывала play() на auto-CORS источнике

function acOnDetachedPlaying() {
  if (!acArmed) return;
  const v = acVerdict.get(this);
  if (v && (v.why === 'track' || v.why === 'nosignal' || v.why === 'corsavailable')) acVerdict.delete(this);
  acMaybeAttach(this);
}

function acOnDetachedVolume() {
  if (!acArmed) return;
  acMaybeAttach(this);
}

function acRegisterDetached(el) {
  if (!(el instanceof HTMLMediaElement) || el.isConnected) return;
  if (!acDetachedSeen.has(el)) {
    acDetachedSeen.add(el);
    el.addEventListener('playing', acOnDetachedPlaying);
    el.addEventListener('volumechange', acOnDetachedVolume);
    acKnownDetached.add(new WeakRef(el));
  }
}

function acCandidateUrlForAutoCors(el, explicitRaw) {
  const raw =
    typeof explicitRaw === 'string'
      ? explicitRaw
      : el.getAttribute('src') || (el.querySelector && el.querySelector('source[src]')?.getAttribute('src')) || '';
  const url = acResolveHttpUrl(raw);
  if (!url || acCorsFailedUrls.has(url)) return null;
  if (acBridgeRuleForUrl(url)) return url;
  if (!acIsCrossOriginHttp(url)) return null;
  if (acAutoCorsHere()) return url;
  return null;
}

function acApplyAutoCorsGuard(el, url) {
  if (acAutoCorsTagged.get(el) === url) return;
  if (acCorsReloading.has(el)) return;
  if (el.hasAttribute('crossorigin') && !acAceOwnedCors.has(el)) return;
  const bridgeRule = !acAutoCorsHere() ? acBridgeRuleForUrl(url) : null;
  try {
    if (!el.hasAttribute('crossorigin')) {
      el.crossOrigin = 'anonymous';
      acAceOwnedCors.add(el);
      if (bridgeRule) acBridgeOwnedCors.set(el, acNormalizeBridgeUrl(url) || url);
    }
  } catch {
    return;
  }
  acAutoCorsTagged.set(el, url);
  const cleanup = () => {
    el.removeEventListener('playing', ok);
    el.removeEventListener('loadedmetadata', ok);
    el.removeEventListener('error', onErr);
  };
  const ok = () => {
    cleanup();
    acAutoCorsTagged.delete(el);
    acAutoCorsPlayWanted.delete(el);
  };
  const onErr = () => {
    cleanup();
    const taggedUrl = acAutoCorsTagged.get(el);
    acAutoCorsTagged.delete(el);
    const resume = acAutoCorsPlayWanted.has(el) || el.autoplay || (!el.paused && !el.ended);
    acAutoCorsPlayWanted.delete(el);
    if (!taggedUrl) return;
    acCorsFailedUrls.add(taggedUrl);
    acAutoCorsFailedUrls.add(taggedUrl);
    acAceOwnedCors.delete(el);
    acBridgeOwnedCors.delete(el);
    try {
      el.removeAttribute('crossorigin');
      if (resume) {
        el.addEventListener('loadedmetadata', () => el.play().catch(() => {}), { once: true });
      }
      AC_ORIG_LOAD.call(el);
    } catch {}
  };
  el.addEventListener('playing', ok, { once: true });
  el.addEventListener('loadedmetadata', ok, { once: true });
  el.addEventListener('error', onErr, { once: true });
}

function acPrepAutoCors(el, rawUrl) {
  const url = acCandidateUrlForAutoCors(el, rawUrl);
  if (url) {
    acApplyAutoCorsGuard(el, url);
    return;
  }
  // если на элементе остался наш прошлый auto-CORS/мост, а новый источник другой/провальный — убрать его
  if (acAceOwnedCors.has(el) || acBridgeOwnedCors.has(el)) {
    acAceOwnedCors.delete(el);
    acBridgeOwnedCors.delete(el);
    acAutoCorsTagged.delete(el);
    try {
      el.removeAttribute('crossorigin');
    } catch {}
  }
}

function acSyncHooks() {
  const autoCorsCheck = () => acArmed && (acAutoCorsHere() || acHasActiveAllowBridgeHere());
  const wantPlay = acArmed && !acLegacy;
  if (wantPlay && !acPlayHooked) {
    acPlayHooked = true;
    AC_MEDIA_PROTO.play = function () {
      if (acArmed && !acAbBypass && !acLegacy && this instanceof HTMLMediaElement) {
        if (autoCorsCheck() && !this.hasAttribute('crossorigin')) {
          acPrepAutoCors(this, null);
        }
        if (acAutoCorsTagged.has(this)) {
          acAutoCorsPlayWanted.add(this);
        }
      }
      const res = AC_ORIG_PLAY.apply(this, arguments);
      if (acArmed && !acAbBypass && !acLegacy && this instanceof HTMLMediaElement) {
        if (!this.isConnected) {
          acRegisterDetached(this);
          if (res && typeof res.then === 'function') res.then(() => acMaybeAttach(this), () => {});
        }
        acMaybeAttach(this);
      }
      return res;
    };
  } else if (!wantPlay && acPlayHooked) {
    acPlayHooked = false;
    AC_MEDIA_PROTO.play = AC_ORIG_PLAY;
  }

  const wantAutoCors = acArmed && !acLegacy && (acAutoCorsHere() || acHasActiveAllowBridgeHere());
  if (wantAutoCors && !acAutoCorsHooked) {
    acAutoCorsHooked = true;
    if (AC_SRC_DESC && AC_SRC_DESC.set) {
      Object.defineProperty(AC_MEDIA_PROTO, 'src', {
        configurable: true,
        enumerable: AC_SRC_DESC.enumerable,
        get: AC_SRC_DESC.get,
        set(val) {
          if (autoCorsCheck() && this instanceof HTMLMediaElement) {
            acPrepAutoCors(this, String(val || ''));
          }
          return AC_SRC_DESC.set.call(this, val);
        },
      });
    }
    AC_MEDIA_PROTO.setAttribute = function (name, val) {
      const k = String(name).toLowerCase();
      if (k === 'crossorigin' && this instanceof HTMLMediaElement) {
        acAceOwnedCors.delete(this);
        acBridgeOwnedCors.delete(this);
      } else if (autoCorsCheck() && this instanceof HTMLMediaElement && k === 'src') {
        acPrepAutoCors(this, String(val || ''));
      }
      return AC_ORIG_SET_ATTR.apply(this, arguments);
    };
    AC_MEDIA_PROTO.load = function () {
      if (autoCorsCheck() && this instanceof HTMLMediaElement) {
        acPrepAutoCors(this, null);
      }
      return AC_ORIG_LOAD.apply(this, arguments);
    };
  } else if (!wantAutoCors && acAutoCorsHooked) {
    acAutoCorsHooked = false;
    if (AC_SRC_DESC) Object.defineProperty(AC_MEDIA_PROTO, 'src', AC_SRC_DESC);
    AC_MEDIA_PROTO.setAttribute = AC_ORIG_SET_ATTR;
    AC_MEDIA_PROTO.load = AC_ORIG_LOAD;
  }
}

// Вкладка вернулась на передний план: «нет сигнала» мог быть следствием фона.
// Перепроверяем один раз на источник, чтобы честно неподдающийся источник
// не пробовался заново при каждом переключении вкладок.
function acOnVisible() {
  if (document.visibilityState !== 'visible' || !acArmed) return;
  try {
    for (const el of acAllKnownMedia()) {
      const v = acVerdict.get(el);
      const key = acSrcKey(el);
      if (v && v.key === key && (v.why === 'nosignal' || v.why === 'corsavailable' || v.why === 'noaudio') && acRetried.get(el) !== key) {
        acRetried.set(el, key);
        acVerdict.delete(el);
      }
    }
  } catch {}
  acScanPlaying();
}

function acDeepScan(root) {
  acEachMedia(root, el => acMaybeAttach(el));
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT, {
    acceptNode: n => (n.shadowRoot ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP),
  });
  for (let n = walker.nextNode(); n; n = walker.nextNode()) acDeepScan(n.shadowRoot);
}

function acScanPlaying() {
  if (!acArmed || acAbBypass) return;
  try {
    acDeepScan(document);
  } catch {
    acEachMedia(document, el => acMaybeAttach(el));
  }
  for (const ref of [...acKnownDetached]) {
    const el = ref.deref();
    if (!el) acKnownDetached.delete(ref);
    else acMaybeAttach(el);
  }
}

/* --- вооружение --- */

function acArm() {
  acArmed = true;
  acSyncHooks();
  document.addEventListener('playing', acOnPlaying, true);
  document.addEventListener('volumechange', acOnDocVolume, true);
  document.addEventListener('visibilitychange', acOnVisible);
  acScanPlaying();
}

function acDisarm() {
  acArmed = false;
  acSyncHooks();
  document.removeEventListener('playing', acOnPlaying, true);
  document.removeEventListener('volumechange', acOnDocVolume, true);
  document.removeEventListener('visibilitychange', acOnVisible);
  acDisarmGesture();
  acIsoReleaseAll();
  acReleaseAll('disarm');
  acKnownDetached.clear();
}

function acRevertRemovedBridges() {
  for (const el of acAllKnownMedia()) {
    const bridgedUrl = acBridgeOwnedCors.get(el);
    if (bridgedUrl && (!acArmed || !acBridgeRuleForUrl(bridgedUrl))) {
      acBridgeOwnedCors.delete(el);
      acAceOwnedCors.delete(el);
      const st = acStates.get(el);
      if (st) acRelease(st, 'bridgeoff');
      const saved = {
        time: Number.isFinite(el.currentTime) ? el.currentTime : 0,
        wasPlaying: !el.paused && !el.ended,
        volume: el.volume,
        muted: el.muted,
      };
      try {
        el.removeAttribute('crossorigin');
        el.addEventListener('loadedmetadata', () => acRestoreElState(el, saved), { once: true });
        AC_ORIG_LOAD.call(el);
      } catch {}
    }
  }
}

function acApplySettings() {
  acApplyAll();
  const want = acAllowed && acActiveHere();
  if (want && !acArmed) acArm();
  else if (!want && acArmed) acDisarm();
  else if (want) {
    for (const el of acAllKnownMedia()) {
      const v = acVerdict.get(el);
      const key = acSrcKey(el);
      const url = acMediaHttpUrl(el);
      if (url && acBridgeRuleForUrl(url)) {
        acCorsFailedUrls.delete(url);
        acAutoCorsFailedUrls.delete(url);
        if (v && v.key === key && (v.why === 'nosignal' || v.why === 'corsavailable')) acVerdict.delete(el);
      } else if (acAutoCorsHere() && v && v.key === key && (v.why === 'corsavailable' || v.why === 'nosignal')) {
        const meta = url ? acCorsProbeMeta.get(url) : null;
        if (meta && meta.ok && meta.crossOrigin && acAutoCorsAttempted.get(el) !== key) acVerdict.delete(el);
      }
    }
    acSyncHooks();
    if (!acIsoEnabled()) {
      if (acAbBypass) {
        for (const iso of acIsoMap.values()) acIsoDeactivate(iso);
      } else {
        acIsoReleaseAll();
      }
    }
    acScanPlaying();
  }
  acRevertRemovedBridges();
  acPingSync();
  acPushStatus();
}

function acApplyAll() {
  const e = acEffectiveSettings();
  for (const st of acStates.values()) if (st.dsp) acApplyDsp(st.dsp, e, false);
}

/* A/B (ТЗ §3 P2): сессионный обход. Обход = возврат к нативному пути,
 * а не граф с ratio=1: в обходе звук элемента — оригинальный. */
function acSetAb(bypass) {
  acAbBypass = !!bypass;
  if (acAbBypass) {
    for (const iso of acIsoMap.values()) acIsoDeactivate(iso);
  }
  acReleaseAll('ab');
  acApplySettings();
  if (!acAbBypass) {
    for (const iso of acIsoMap.values()) acIsoSendSync(iso, false);
  }
}

function acTeardown() {
  // отзыв согласия / потеря релея: полный возврат к нативному звуку
  acAllowed = false;
  acApplySettings();
}

/* --- статус и метр --- */

const acMeterBuf = new Float32Array(1024);
let acHoldIn = 0;
let acHoldOut = 0;
let acClipUntil = 0;

function acPushStatus() {
  let active = 0;
  let isoActive = 0;
  let isoNativeMuted = false;
  let isoDenoiseActive = false;
  let isoDenoiseReady = false;
  let isoDenoiseFailed = false;
  let isoDenoiseMono = false;
  let probing = 0;
  let noSignal = 0;
  let corsAvailable = 0;
  for (const st of acStates.values()) {
    if (st.phase === 'active') active++;
    else {
      probing++;
      if (st.corsAvailable) corsAvailable++;
      else if (st.noSignal) noSignal++;
    }
  }
  for (const iso of acIsoMap.values()) {
    if (iso.active && !iso.dead) {
      isoActive++;
      active++;
      if (iso.denoiseActive) isoDenoiseActive = true;
      if (iso.denoiseReady) isoDenoiseReady = true;
      if (iso.denoiseFailed) isoDenoiseFailed = true;
      if (iso.denoiseMono) isoDenoiseMono = true;
      try { if (AC_MUTED_DESC.get.call(iso.el) === true) isoNativeMuted = true; } catch {}
    }
  }
  // элементы, играющие с вердиктом (захват отпущен): статус не должен выдавать их за паузу
  let conflict = 0;
  let unsupported = 0;
  let media = 0;
  let diagEl = null;
  let diagPriority = -1;
  const noCorsMap = new Map();
  const bridgedMap = new Map();
  try {
    for (const el of acAllKnownMedia()) {
      media++;
      const playing = acPlaying(el);
      const key = acSrcKey(el);
      const stForEl = acStates.get(el);
      const prio = (stForEl && stForEl.phase === 'active') || acIsoIsActive(el) ? 4 : playing ? 3 : stForEl ? 2 : 1;
      if (prio > diagPriority) {
        diagPriority = prio;
        diagEl = el;
      }
      const nc = acNoCorsOrigins.get(el);
      if (playing && nc && nc.key === key && nc.url && !acBridgeRuleForUrl(nc.url)) {
        const rr = acResolveBridgeRule(nc.url);
        noCorsMap.set(nc.url, { cdn: nc.cdn, url: nc.url, blocked: !!(rr && rr.action === 'block') });
      }
      const bUrl = acBridgeOwnedCors.get(el);
      if (playing && bUrl) {
        try {
          const rr = acResolveBridgeRule(bUrl);
          bridgedMap.set(bUrl, { cdn: rr ? rr.cdn : new URL(bUrl).origin, url: bUrl, rule: rr || null });
        } catch {}
      }
      const v = acVerdict.get(el);
      if (!playing || !v || v.key !== key) continue;
      if (v.why === 'corsavailable') corsAvailable++;
      else if (v.why === 'nosignal') noSignal++;
      else if (v.why === 'conflict') conflict++;
      else if (v.why === 'noaudio' || v.why === 'unsupported') unsupported++;
    }
  } catch {}
  for (const st of acStates.values()) {
    const r = st.noCorsResource;
    if (r && r.url && !acBridgeRuleForUrl(r.url)) {
      const rr = acResolveBridgeRule(r.url);
      noCorsMap.set(r.url, { cdn: r.cdn, url: r.url, blocked: !!(rr && rr.action === 'block') });
    }
  }
  acStats.active = active;
  acStats.probing = probing;
  acStats.corsAvailable = corsAvailable;
  const reason = !s
    ? 'boot'
    : acLegacy
      ? 'conflict'
      : !acAllowed
        ? 'disallowed'
        : !s.enabled
          ? 'off'
          : acSiteBlocked()
            ? 'block'
            : acAbBypass
              ? 'ab'
              : active
                ? 'active'
                : corsAvailable
                  ? 'corsavailable'
                  : noSignal
                    ? 'nosignal'
                    : probing
                      ? 'probing'
                      : conflict
                        ? 'conflict'
                        : unsupported
                          ? 'unsupported'
                          : 'idle';

  // Обезличенные технические метаданные (без хостов, URL, путей, query и заголовков)
  const dUrl = diagEl ? acMediaHttpUrl(diagEl) : null;
  let sourceKind = 'none';
  let hasQuery = false;
  let originRelation = 'unknown';
  if (diagEl) {
    if (diagEl.srcObject) {
      sourceKind = 'srcObject';
      originRelation = 'same-origin';
    } else {
      const rawSrc = String(diagEl.currentSrc || diagEl.getAttribute('src') || '');
      if (rawSrc.startsWith('blob:')) {
        sourceKind = 'blob_mse';
        originRelation = 'same-origin';
      } else if (dUrl) {
        sourceKind = 'http';
        try {
          const parsed = new URL(dUrl);
          hasQuery = parsed.search.length > 1;
        } catch {}
        originRelation = acIsCrossOriginHttp(dUrl) ? 'cross-origin' : 'same-origin';
      }
    }
  }
  const probeRaw = dUrl ? acCorsProbeMeta.get(dUrl) : null;
  const probe = probeRaw
    ? {
        outcome: probeRaw.outcome || null,
        method: probeRaw.method || 'HEAD',
        status: Number(probeRaw.status) || 0,
        ok: !!probeRaw.ok,
        redirected: !!probeRaw.redirected,
        crossOriginConfirmed: !!probeRaw.crossOriginConfirmed,
        opaqueredirect: !!probeRaw.opaqueredirect,
      }
    : null;
  if (probeRaw) {
    if (probeRaw.crossOrigin === true) originRelation = 'cross-origin';
    else if (probeRaw.opaqueredirect) originRelation = 'unknown_after_redirect';
    else if (probeRaw.crossOriginConfirmed && probeRaw.crossOrigin === false) originRelation = 'same-origin';
  }
  const rrDiag = dUrl ? acResolveBridgeRule(dUrl) : null;
  let bridgeRuleStatus = 'none';
  if (rrDiag) {
    if (rrDiag.action === 'block') bridgeRuleStatus = 'blocked';
    else if (rrDiag.action === 'allow') {
      bridgeRuleStatus =
        rrDiag.scope === 'collection'
          ? 'active_collection'
          : rrDiag.persistence === 'local'
            ? 'active_local'
            : 'active_session';
    }
  } else if (acHasActiveAllowBridgeHere() && originRelation === 'cross-origin') {
    bridgeRuleStatus = 'outside_scope';
  }

  const redirCheck = dUrl ? acRedirectCandidateCheck(dUrl) : null;
  let bridgeSkipReason = 'none';
  if (sourceKind !== 'http') bridgeSkipReason = 'non_http_source';
  else if (originRelation === 'same-origin') bridgeSkipReason = 'same_origin_url';
  else if (dUrl && acHasSignedQuery(dUrl)) bridgeSkipReason = 'signed_query_blocked';
  else if (redirCheck && (redirCheck.reason === 'sensitive_named_blocked' || redirCheck.reason === 'sensitive_jwt_blocked' || redirCheck.reason === 'hex_path_unverified' || redirCheck.reason === 'excluded_or_private_target')) {
    bridgeSkipReason = redirCheck.reason;
  } else if (originRelation === 'unknown_after_redirect') {
    bridgeSkipReason = redirCheck && !redirCheck.ok ? redirCheck.reason : 'opaque_redirect_unknown_target';
  } else if (dUrl && !acEligibleBridgeCdn(dUrl)) bridgeSkipReason = 'excluded_or_private_target';
  else if (hasQuery) bridgeSkipReason = 'query_session_only';
  else bridgeSkipReason = 'eligible';

  let detailReason = null;
  if (reason === 'active' && isoActive && active === isoActive) detailReason = 'isolated_mp4_active';
  else if (reason === 'block' || reason === 'excluded') detailReason = 'excluded_or_drm';
  else if (reason === 'probing') detailReason = 'waiting_signal';
  else if (reason === 'corsavailable') detailReason = 'cors_available';
  else if (reason === 'conflict') detailReason = 'conflict';
  else if (reason === 'unsupported') detailReason = 'unsupported';
  else if (reason === 'nosignal') {
    if (dUrl && acAutoCorsFailedUrls.has(dUrl)) detailReason = 'auto_cors_failed';
    else if (bridgeRuleStatus === 'blocked') detailReason = 'rule_blocked';
    else if (bridgeRuleStatus === 'outside_scope') detailReason = 'outside_rule';
    else if (probe && (probe.outcome === 'redirect_unknown' || probe.opaqueredirect)) detailReason = 'redirect_cors_unconfirmed';
    else if (probe && probe.outcome === 'same_origin_ok') detailReason = 'same_origin_no_signal';
    else if (probe && probe.redirected && !probe.ok && probe.crossOriginConfirmed) detailReason = 'redirect_cross_origin';
    else if (!probe || !probe.ok) detailReason = 'cors_unconfirmed';
    else detailReason = 'waiting_signal';
  }

  const hasCrossOriginAttr = diagEl && diagEl.hasAttribute('crossorigin') ? diagEl.getAttribute('crossorigin') : null;
  const diag = {
    frameType: window === window.top ? 'top' : 'iframe',
    autoCompat: !s ? 'off' : s.autoCorsGlobal ? 'global' : acAutoCorsHere() ? 'site' : 'off',
    isoAudio: !!(s && s.isoAudio),
    voiceDenoise: !!(acEffectiveSettings() && acEffectiveSettings().voiceDenoise),
    isoActive,
    isoNativeMuted,
    isoDenoiseActive,
    isoDenoiseReady,
    isoDenoiseFailed,
    isoDenoiseMono,
    captureStreamReady: typeof HTMLMediaElement !== 'undefined' && typeof HTMLMediaElement.prototype.captureStream === 'function',
    sourceKind,
    originRelation,
    hasQuery,
    hasCrossOriginAttr,
    probe,
    reason,
    detailReason,
    bridgeRuleStatus,
    bridgeSkipReason,
    sensitivePathKind: redirCheck ? redirCheck.pathKind : null,
    stats: { ...acStats },
  };

  const normRedirectUrl =
    !rrDiag && originRelation === 'unknown_after_redirect' && redirCheck && redirCheck.ok
      ? redirCheck.url
      : null;
  const hexCandidateUrl =
    !rrDiag && redirCheck && redirCheck.reason === 'hex_path_unverified' && (originRelation === 'unknown_after_redirect' || originRelation === 'cross-origin')
      ? redirCheck.url
      : null;

  acLastStatus = {
    reason,
    detailReason,
    diag,
    redirectCandidateUrl: normRedirectUrl,
    hexCandidateUrl,
    legacy: acLegacy,
    media,
    noCorsResources: [...noCorsMap.values()],
    bridgedResources: [...bridgedMap.values()],
    stats: { ...acStats },
  };
  if (acOnStatus) acOnStatus(acLastStatus);
}

function acDispatchMeter() {
  let reduction = 0;
  let active = false;
  acHoldIn *= 0.92;
  acHoldOut *= 0.92;
  for (const st of acStates.values()) {
    if (st.phase !== 'active' || !st.dsp) continue;
    active = true;
    reduction = Math.min(reduction, st.dsp.comp.reduction || 0);
    const pin = acPeakOf(st.inAn);
    const pout = acPeakOf(st.outAn);
    // удержание пика: максимум держится и плавно спадает
    acHoldIn = Math.max(acHoldIn, pin);
    acHoldOut = Math.max(acHoldOut, pout);
    if (pout >= 0.999) acClipUntil = performance.now() + 1200;
  }
  if (!active && acIsoHasActive() && acIsoLastMeter && Date.now() - acIsoLastMeterAt < AC_ISO_HB_TIMEOUT_MS) {
    if (acOnMeter) acOnMeter(acIsoLastMeter);
    return;
  }
  if (acOnMeter) {
    acOnMeter({
      reduction,
      active,
      in: acToDb(acHoldIn),
      out: acToDb(acHoldOut),
      clip: performance.now() < acClipUntil,
    });
  }
}

/* Метр работает только пока он нужен (попап открыт). */
function acMeter(on) {
  on = !!on;
  if (on === acMeterOn) return;
  acMeterOn = on;
  clearInterval(acMeterTimer);
  if (on) acMeterTimer = setInterval(acDispatchMeter, 100);
}

/* --- живость расширения: стук движок → релей (см. AC_PING_MS) --- */

function acPingStop() {
  clearInterval(acPingTimer);
  clearTimeout(acPongTimer);
  acPingTimer = 0;
  acPongTimer = 0;
}

function acPingSync() {
  if (!(acArmed || acAllowed)) {
    acPingStop();
    return;
  }
  if (acPingTimer) return;
  acPingTimer = setInterval(() => {
    if (acPongTimer) return; // предыдущий стук ещё без ответа — решает его таймер
    acPost({ type: 'ping' });
    acPongTimer = setTimeout(() => {
      acPongTimer = 0;
      if (acArmed || acAllowed) acTeardown(); // расширения больше нет: звук — странице
    }, AC_PONG_MS);
  }, AC_PING_MS);
}

// любое сообщение релея = релей жив
function acNoteMessage() {
  clearTimeout(acPongTimer);
  acPongTimer = 0;
}

/* Единственная точка входа настроек: нормализация + применение.
 * Данные от страницы считаем недоверенными: всё клампится. */
function acSetSettings(raw) {
  s = acNormalizeSettings(raw);
  acApplySettings();
}

/* Явная read-only диагностика по клику пользователя: по одному легкому запросу
 * HEAD и GET Range: bytes=0-0 (credentials: 'omit') без перезагрузки плеера. */
function acNetDiagProbe() {
  if (!acArmed || !acAllowed) return;
  let targetEl = null;
  let targetUrl = null;
  for (const el of acAllKnownMedia()) {
    const u = acMediaHttpUrl(el);
    if (!u) continue;
    targetEl = el;
    targetUrl = u;
    if (acPlaying(el)) break;
  }
  if (!targetUrl || !targetEl) return;
  acCorsProbeCache.delete(targetUrl);
  fetch(targetUrl, { method: 'HEAD', mode: 'cors', credentials: 'omit' }).catch(() => {});
  setTimeout(() => {
    fetch(targetUrl, { method: 'GET', mode: 'cors', credentials: 'omit', headers: { Range: 'bytes=0-0' } })
      .then(gr => {
        try { if (gr && gr.body) gr.body.cancel().catch(() => {}); } catch {}
        const finalUrl = gr && gr.url ? gr.url : targetUrl;
        const gCross = acIsCrossOriginHttp(finalUrl);
        if (gr && gr.ok && gCross && !targetEl.hasAttribute('crossorigin')) {
          acCorsProbeCache.set(targetUrl, 'ok');
          acCorsProbeMeta.set(targetUrl, {
            outcome: 'cors_ok',
            method: 'GET_RANGE',
            status: gr.status,
            ok: true,
            redirected: !!gr.redirected,
            crossOrigin: true,
            crossOriginConfirmed: true,
            opaqueredirect: false,
          });
          if (acAutoCorsHere() && !acCorsFailedUrls.has(targetUrl)) {
            acCorsReloadElement(targetEl, targetUrl, 'auto');
          } else {
            acSetVerdict(targetEl, 'corsavailable');
          }
          acPushStatus();
        }
      })
      .catch(() => {});
  }, 40);
}

/* --- Isolated Extension Audio Pipeline (MP4 sync + независимый fail-open watchdog) --- */

const AC_ISO_HB_TIMEOUT_MS = 1800;
const acIsoMap = new Map(); // el -> iso
const acIsoById = new Map(); // mediaId -> iso
let acIsoSeq = 0;
let acIsoWatchdogTimer = 0;
let acIsoLastMeter = null;
let acIsoLastMeterAt = 0;

function acIsoEnabled() {
  return !!(acArmed && acAllowed && !acAbBypass && !acLegacy && s && s.isoAudio === true && !acSiteBlocked());
}

function acIsoIsActive(el) {
  const iso = acIsoMap.get(el);
  return !!(iso && iso.active && !iso.dead);
}

function acIsoHasActive() {
  for (const iso of acIsoMap.values()) {
    if (iso.active && !iso.dead) return true;
  }
  return false;
}

function acIsoEnsureWatchdog() {
  if (acIsoWatchdogTimer) return;
  acIsoWatchdogTimer = setInterval(() => {
    const now = Date.now();
    let anyActive = false;
    for (const iso of [...acIsoMap.values()]) {
      if (!iso.active || iso.dead) continue;
      if (now - iso.lastHb > AC_ISO_HB_TIMEOUT_MS) {
        acIsoDeactivate(iso);
      } else {
        anyActive = true;
      }
    }
    if (!anyActive) {
      clearInterval(acIsoWatchdogTimer);
      acIsoWatchdogTimer = 0;
    }
  }, 400);
}

function acIsoStopWatchdogIfIdle() {
  if (!acIsoWatchdogTimer || acIsoHasActive()) return;
  clearInterval(acIsoWatchdogTimer);
  acIsoWatchdogTimer = 0;
}

function acIsoSendSync(iso, seeked, forceSeeking) {
  if (!iso || iso.dead) return;
  const el = iso.el;
  const curKey = acSrcKey(el);
  if (curKey !== iso.srcKey) {
    acIsoReleaseEl(el);
    return;
  }
  if (iso.wasConnected && !el.isConnected) {
    acIsoReleaseEl(el);
    return;
  }
  if (el.isConnected) iso.wasConnected = true;
  const userMuted = iso.active ? iso.virtual : AC_MUTED_DESC.get.call(el);
  const paused = !!(el.paused || el.ended);
  const seeking = !!(el.seeking || forceSeeking);
  const waiting = !paused && (el.readyState < 3 || seeking);
  acPost({
    type: 'iso-sync',
    mediaId: iso.mediaId,
    srcUrl: iso.srcUrl,
    mediaTime: Number.isFinite(el.currentTime) ? el.currentTime : 0,
    paused,
    waiting,
    seeking,
    playbackRate: Number.isFinite(el.playbackRate) && el.playbackRate > 0 ? el.playbackRate : 1,
    volume: Number.isFinite(el.volume) ? el.volume : 1,
    userMuted: !!userMuted,
    seeked: !!seeked,
    wallNow: Date.now(),
  });
}

function acIsoVirtualMute(iso, v) {
  v = !!v;
  if (iso.dead || !iso.active || v === iso.virtual) return;
  iso.virtual = v;
  acIsoSendSync(iso, false);
  setTimeout(() => {
    if (!iso.dead) iso.el.dispatchEvent(new Event('volumechange'));
  }, 0);
}

function acIsoOnVolume(iso) {
  if (iso.dead) return;
  const el = iso.el;
  if (iso.active && AC_MUTED_DESC.get.call(el) !== true) {
    // Кто-то размьютил элемент в обход нашего свойства — уходим без борьбы
    acSkip.set(el, iso.srcKey);
    acIsoReleaseEl(el);
    return;
  }
  acIsoSendSync(iso, false);
}

function acIsoActivate(iso) {
  if (!iso || iso.dead) return;
  if (iso.active) {
    iso.lastHb = Date.now();
    return;
  }
  if (!acIsoEnabled()) {
    acIsoReleaseEl(iso.el);
    return;
  }
  const el = iso.el;
  const st = acStates.get(el);
  if (st) {
    if (st.phase === 'active') {
      acIsoReleaseEl(el);
      return;
    }
    acRelease(st, 'iso');
  }
  iso.virtual = AC_MUTED_DESC.get.call(el);
  try {
    Object.defineProperty(el, 'muted', {
      configurable: true,
      enumerable: false,
      get: () => iso.virtual,
      set: v => acIsoVirtualMute(iso, v),
    });
  } catch {
    acIsoReleaseEl(el);
    return;
  }
  iso.nativeMuted = true;
  AC_MUTED_DESC.set.call(el, true);
  iso.active = true;
  iso.lastHb = Date.now();
  acVerdict.delete(el);
  acIsoEnsureWatchdog();
  acPushStatus();
}

function acIsoDeactivate(iso) {
  if (!iso) return;
  const wasActive = iso.active;
  iso.active = false;
  if (iso.nativeMuted !== null) {
    const v = iso.virtual;
    iso.nativeMuted = null;
    try { delete iso.el.muted; } catch {}
    try { AC_MUTED_DESC.set.call(iso.el, v); } catch {}
  }
  acIsoStopWatchdogIfIdle();
  if (wasActive) acPushStatus();
}

function acIsoTrackEl(el) {
  if (!acIsoEnabled() || !(el instanceof HTMLMediaElement)) return;
  const st = acStates.get(el);
  if (st && st.phase === 'active') return;
  const url = acMediaHttpUrl(el);
  if (!url) return;
  const key = acSrcKey(el);
  if (acSkip.get(el) === key) return;

  const existing = acIsoMap.get(el);
  if (existing && !existing.dead) {
    if (existing.srcKey === key) {
      acIsoSendSync(existing, false);
      return;
    }
    acIsoReleaseEl(el);
  }

  const mediaId = 'm' + (++acIsoSeq);
  const iso = {
    el,
    mediaId,
    srcUrl: url,
    srcKey: key,
    active: false,
    virtual: false,
    nativeMuted: null,
    denoiseActive: false,
    denoiseReady: false,
    denoiseFailed: false,
    denoiseMono: false,
    lastHb: 0,
    syncTimer: 0,
    offs: [],
    wasConnected: el.isConnected,
    dead: false,
  };
  acIsoMap.set(el, iso);
  acIsoById.set(mediaId, iso);

  const on = (type, fn) => {
    el.addEventListener(type, fn);
    iso.offs.push(() => el.removeEventListener(type, fn));
  };
  const syncNormal = () => acIsoSendSync(iso, false, false);
  const syncSeeking = () => acIsoSendSync(iso, false, true);
  const syncSeeked = () => acIsoSendSync(iso, true, false);
  const onSrcMayChange = () => {
    if (acSrcKey(el) !== iso.srcKey) acIsoReleaseEl(el);
  };
  on('play', syncNormal);
  on('playing', syncNormal);
  on('canplay', syncNormal);
  on('canplaythrough', syncNormal);
  on('pause', syncNormal);
  on('waiting', syncNormal);
  on('stalled', syncNormal);
  on('seeking', syncSeeking);
  on('seeked', syncSeeked);
  on('ended', syncNormal);
  on('ratechange', syncNormal);
  on('volumechange', () => acIsoOnVolume(iso));
  on('emptied', onSrcMayChange);
  on('loadstart', onSrcMayChange);

  iso.syncTimer = setInterval(() => {
    if (iso.dead) return;
    if (acSrcKey(el) !== iso.srcKey || (iso.wasConnected && !el.isConnected)) {
      acIsoReleaseEl(el);
      return;
    }
    if (!el.paused && !el.ended) acIsoSendSync(iso, false);
  }, 250);

  acIsoSendSync(iso, false);
}

function acIsoReleaseEl(el) {
  const iso = acIsoMap.get(el);
  if (!iso || iso.dead) return;
  iso.dead = true;
  acIsoMap.delete(el);
  acIsoById.delete(iso.mediaId);
  clearInterval(iso.syncTimer);
  iso.syncTimer = 0;
  for (const off of iso.offs) {
    try { off(); } catch {}
  }
  iso.offs = [];
  acIsoDeactivate(iso);
  acPost({ type: 'iso-drop', mediaId: iso.mediaId });
}

function acIsoReleaseAll() {
  acIsoLastMeter = null;
  acIsoLastMeterAt = 0;
  for (const el of [...acIsoMap.keys()]) acIsoReleaseEl(el);
  if (acIsoWatchdogTimer) {
    clearInterval(acIsoWatchdogTimer);
    acIsoWatchdogTimer = 0;
  }
}

function acIsoOnState(d) {
  if (!d || !d.mediaId) return;
  const iso = acIsoById.get(d.mediaId);
  if (!iso || iso.dead) {
    if (d.active) acPost({ type: 'iso-drop', mediaId: d.mediaId });
    return;
  }
  const prevF = iso.denoiseFailed;
  const prevA = iso.denoiseActive;
  if (typeof d.denoiseActive === 'boolean') iso.denoiseActive = d.denoiseActive;
  if (typeof d.denoiseReady === 'boolean') iso.denoiseReady = d.denoiseReady;
  if (typeof d.denoiseFailed === 'boolean') iso.denoiseFailed = d.denoiseFailed;
  if (typeof d.denoiseMono === 'boolean') iso.denoiseMono = d.denoiseMono;
  if (d.active) {
    acIsoActivate(iso);
    if (prevF !== iso.denoiseFailed || prevA !== iso.denoiseActive) acPushStatus();
  } else {
    acIsoDeactivate(iso);
  }
}

function acIsoOnHb(d) {
  if (!d || !d.mediaId) return;
  const iso = acIsoById.get(d.mediaId);
  if (!iso || iso.dead || !iso.active) return;
  iso.lastHb = Date.now();
  const prevF = iso.denoiseFailed;
  const prevA = iso.denoiseActive;
  if (typeof d.denoiseActive === 'boolean') iso.denoiseActive = d.denoiseActive;
  if (typeof d.denoiseReady === 'boolean') iso.denoiseReady = d.denoiseReady;
  if (typeof d.denoiseFailed === 'boolean') iso.denoiseFailed = d.denoiseFailed;
  if (typeof d.denoiseMono === 'boolean') iso.denoiseMono = d.denoiseMono;
  if (prevF !== iso.denoiseFailed || prevA !== iso.denoiseActive) acPushStatus();
  if (d.meter) {
    acIsoLastMeter = d.meter;
    acIsoLastMeterAt = iso.lastHb;
  }
}
