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
const acStats = { total: 0, active: 0, probing: 0, noSignal: 0, conflicts: 0, unsupported: 0 };
let acLastStatus = null;
let acOnStatus = null;
let acOnMeter = null;
let acMeterOn = false;
let acMeterTimer = 0;
let acPingTimer = 0;
let acPongTimer = 0;
const acLegacy = window.__acEngine === true; // на странице ещё жив старый ACE 1.x

/* Сайты из встроенного DRM-списка пропускаются, ЕСЛИ владелец явно не
 * добавил их в forceSites («Попробовать всё равно») — как в 1.x. */
function acSiteBlocked() {
  if (!AC_BLOCKLIST.some(h => AC_HOST === h || AC_HOST.endsWith('.' + h))) return false;
  return !(s && Array.isArray(s.forceSites) && s.forceSites.includes(AC_HOST));
}

const acActiveHere = () => !!s && s.enabled && !acSiteBlocked();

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
  if (acStates.has(el)) return; // повторная обработка одного элемента исключена
  const key = acSrcKey(el);
  if (acSkip.get(el) === key) return; // конфликт с этим источником — не воюем
  const v = acVerdict.get(el);
  if (v && v.key === key) return;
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
    // заблокирован autoplay-политикой: ждём жеста пользователя, оригинал играет
    acArmGesture();
    acMaybeCloseCtx();
    return;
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

function acProbe(st) {
  if (st.dead) return;
  const el = st.el;
  if (!acPlaying(el)) {
    acRelease(st, 'stopped');
    return;
  }
  if (!el.isConnected) {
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
    if (zeroMs >= AC_GIVEUP_MS) {
      // сигнала нет слишком долго: отпустить захват, оригинал продолжает играть;
      // новая проба — при следующем playing (пауза/возобновление, смена источника)
      acRelease(st, 'nosignal');
      return;
    }
    if (zeroMs >= AC_NO_SIGNAL_MS && !st.noSignal) {
      st.noSignal = true;
      acStats.noSignal++;
      acPushStatus();
    }
    return;
  }
  st.zeroFor = 0;
  acActivate(st);
}

/* --- active: элемент нативно заглушён, играет DSP --- */

function acActivate(st) {
  const el = st.el;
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
  if (why === 'srcchange' || why === 'track') acVerdict.delete(el);
  else if (why === 'noaudio' || why === 'nosignal') acSetVerdict(el, why);
  else if (why === 'conflict') {
    acStats.conflicts++;
    acSetVerdict(el, why);
  }
  acPushStatus();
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
    for (const n of [st.dsp.comp, st.dsp.gain, st.dsp.shaper]) {
      try {
        n.disconnect();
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
  if (v && (v.why === 'track' || v.why === 'nosignal')) acVerdict.delete(el);
  acMaybeAttach(el);
}

function acOnDocVolume(e) {
  const el = acElFromEvent(e);
  if (el instanceof HTMLMediaElement) acMaybeAttach(el);
}

// Вкладка вернулась на передний план: «нет сигнала» мог быть следствием фона.
// Перепроверяем один раз на источник, чтобы честно неподдающийся источник
// не пробовался заново при каждом переключении вкладок.
function acOnVisible() {
  if (document.visibilityState !== 'visible' || !acArmed) return;
  try {
    for (const el of document.querySelectorAll('audio, video')) {
      const v = acVerdict.get(el);
      const key = acSrcKey(el);
      if (v && v.key === key && (v.why === 'nosignal' || v.why === 'noaudio') && acRetried.get(el) !== key) {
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
}

/* --- вооружение --- */

function acArm() {
  acArmed = true;
  document.addEventListener('playing', acOnPlaying, true);
  document.addEventListener('volumechange', acOnDocVolume, true);
  document.addEventListener('visibilitychange', acOnVisible);
  acScanPlaying();
}

function acDisarm() {
  acArmed = false;
  document.removeEventListener('playing', acOnPlaying, true);
  document.removeEventListener('volumechange', acOnDocVolume, true);
  document.removeEventListener('visibilitychange', acOnVisible);
  acDisarmGesture();
  acReleaseAll('disarm');
}

function acApplySettings() {
  acApplyAll();
  const want = acAllowed && acActiveHere();
  if (want && !acArmed) acArm();
  else if (!want && acArmed) acDisarm();
  else if (want) acScanPlaying();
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
  acReleaseAll('ab');
  acApplySettings();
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
  let probing = 0;
  let noSignal = 0;
  for (const st of acStates.values()) {
    if (st.phase === 'active') active++;
    else {
      probing++;
      if (st.noSignal) noSignal++;
    }
  }
  // элементы, играющие с вердиктом (захват отпущен): статус не должен выдавать их за паузу
  let conflict = 0;
  let unsupported = 0;
  let media = 0;
  try {
    for (const el of document.querySelectorAll('audio, video')) {
      media++;
      const v = acVerdict.get(el);
      if (!acPlaying(el) || !v || v.key !== acSrcKey(el)) continue;
      if (v.why === 'nosignal') noSignal++;
      else if (v.why === 'conflict') conflict++;
      else if (v.why === 'noaudio' || v.why === 'unsupported') unsupported++;
    }
  } catch {}
  acStats.active = active;
  acStats.probing = probing;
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
                : noSignal
                  ? 'nosignal'
                  : probing
                    ? 'probing'
                    : conflict
                      ? 'conflict'
                      : unsupported
                        ? 'unsupported'
                        : 'idle';
  acLastStatus = { reason, legacy: acLegacy, media, stats: { ...acStats } };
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
