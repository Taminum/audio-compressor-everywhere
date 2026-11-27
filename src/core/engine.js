/* ===== CORE: аудио-движок =====
 * Фрагмент без своей IIFE и без собственных настроек: ждёт `s` (nullable)
 * в общей области видимости; адаптер заполняет его через acSetSettings()
 * и подписывается через acOnStatus / acOnMeter.
 *
 * Граф на каждый медиа-элемент:
 *   MediaElementAudioSourceNode → DynamicsCompressorNode → GainNode → destination
 *
 * Безопасность источников: хукаем blob:/MSE, data:, same-origin, srcObject
 * и cross-origin С атрибутом crossOrigin. Чужой домен без CORS не трогаем:
 * прицепить MediaElementSource можно один раз за жизнь элемента, и несовместимый
 * источник замолчал бы навсегда. Выключение = прозрачные параметры,
 * «физическое отключение» не обещаем.
 */

const AC_HOST = location.hostname;
const acSiteBlocked = AC_BLOCKLIST.some(h => AC_HOST === h || AC_HOST.endsWith('.' + h));
const acSiteDisabled = () =>
  !!s && Array.isArray(s.disabledSites) && s.disabledSites.includes(AC_HOST);
const acActiveHere = () => !!s && s.enabled && !acSiteDisabled() && !acSiteBlocked;

const acStates = new Set(); // { el, ctx, src, comp, gain, released }
const acSkipped = new WeakSet();
const acConflicted = new WeakSet();
let acCtx = null;
let acLastActive = null;
const acStats = { total: 0, hooked: 0, corsSkipped: 0, conflicts: 0, lateCors: 0 };
let acLastStatus = null;
let acOnStatus = null; // подписка адаптера (UI/badge/relay)
let acOnMeter = null;

function acGetCtx() {
  if (!acCtx) {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    acCtx = new AC();
  }
  if (acCtx.state === 'suspended') acCtx.resume().catch(() => {});
  return acCtx;
}

/* Хукабельность источника: MediaStream, MSE/blob, data:, same-origin,
 * cross-origin с явно разрешённым CORS. Пустой src — «ещё не решено»:
 * придёт loadedmetadata/playing, пересмотрим. */
function acCanHook(el) {
  if (el.srcObject) return { ok: true };
  const src = el.currentSrc || el.getAttribute('src') || '';
  if (!src) return { ok: false, why: 'empty' };
  if (src.startsWith('blob:')) return { ok: true };
  if (src.startsWith('data:')) return { ok: true };
  try {
    const u = new URL(src, location.href);
    if (u.origin === location.origin) return { ok: true };
    if (el.crossOrigin) return { ok: true };
    return { ok: false, why: 'cors' };
  } catch {
    return { ok: false, why: 'cors' };
  }
}

function acApplyTo(st) {
  if (acActiveHere()) {
    st.comp.threshold.value = s.threshold;
    st.comp.knee.value = s.knee;
    st.comp.ratio.value = s.ratio;
    st.comp.attack.value = s.attack;
    st.comp.release.value = s.release;
    st.gain.gain.value = acDbToGain(s.makeupGain || 0);
  } else {
    // bypass: прозрачные параметры, ничего не жмём и не усиливаем
    st.comp.threshold.value = 0;
    st.comp.knee.value = 0;
    st.comp.ratio.value = 1;
    st.comp.attack.value = 0.003;
    st.comp.release.value = 0.25;
    st.gain.gain.value = 1;
  }
}

function acApplyAll() {
  acStates.forEach(acApplyTo);
}

const acMark = (el, tag) => {
  try {
    el.dataset.acCompressor = tag;
  } catch {}
};

function acPushStatus() {
  const reason = !s
    ? 'boot'
    : !s.enabled
      ? 'off'
      : acSiteDisabled()
        ? 'site'
        : acSiteBlocked
          ? 'block'
          : 'ok';
  const st = {
    active: reason === 'ok' && acStats.hooked > 0,
    reason,
    stats: { ...acStats },
  };
  acLastStatus = st;
  if (acOnStatus) acOnStatus(st);
}

/* Подключить граф элемента обратно после освобождения (элемент вернулся в DOM).
 * Сам MediaElementSource пересоздавать нельзя — reconnect цепи законен. */
function acReconnect(st) {
  if (!st.released) return;
  try {
    const c = acGetCtx();
    if (!c) return;
    st.src.connect(st.comp);
    st.comp.connect(st.gain);
    st.gain.connect(c.destination);
    st.released = false;
  } catch {}
}

function acRelease(st) {
  if (st.released) return;
  try {
    st.src.disconnect();
    st.comp.disconnect();
    st.gain.disconnect();
  } catch {}
  st.released = true;
}

function acHook(el) {
  for (const st of acStates) {
    if (st.el === el) {
      acReconnect(st); // вернулся в DOM после удаления — вернуть звук
      acApplyTo(st);
      return;
    }
  }
  if (acSkipped.has(el) || acConflicted.has(el)) return;

  const c = acCanHook(el);
  if (c.why === 'empty') return; // источник ещё не назначен — придёт loadedmetadata/playing
  acStats.total++;
  if (!c.ok) {
    acStats.corsSkipped++;
    acSkipped.add(el);
    acMark(el, c.why);
    acPushStatus();
    return;
  }

  let st;
  try {
    const ac = acGetCtx();
    if (!ac) throw new Error('no AudioContext');
    let src;
    try {
      src = new MediaElementAudioSourceNode(ac, { mediaElement: el });
    } catch {
      src = ac.createMediaElementSource(el);
    }
    const comp = ac.createDynamicsCompressor();
    const gain = ac.createGain();
    src.connect(comp);
    comp.connect(gain);
    gain.connect(ac.destination);
    st = { el, ctx: ac, src, comp, gain, released: false };
  } catch {
    // элемент уже прицеплен к чужому графу (сайт / FFZ / другой вариант продукта):
    // второй createMediaElementSource бросает ошибку — чужой звук не ломаем
    acStats.conflicts++;
    acConflicted.add(el);
    acMark(el, 'conflict');
    acPushStatus();
    return;
  }

  acStates.add(st);
  acStats.hooked++;
  acApplyTo(st);
  acMark(el, 'hooked');
  acPushStatus();
}

function acMaybeHook(el) {
  if (!(el instanceof HTMLMediaElement)) return;
  if (acActiveHere()) {
    acGetCtx();
    acHook(el);
  }
}

/* Критический сценарий (ТЗ §2): хукнутый элемент сменил src на
 * cross-origin без CORS. Отвязать граф нельзя, восстановить звук нельзя —
 * честно фиксируем причину и предлагаем перезагрузку. */
function acCheckLateCors(el) {
  for (const st of acStates) {
    if (st.el === el) {
      const c = acCanHook(el);
      if (!c.ok && c.why === 'cors') {
        acStats.lateCors++;
        acMark(el, 'cors-late');
        acPushStatus();
        return true;
      }
      return false;
    }
  }
  return false;
}

/* Медиа-события не всплывают, но в capture-фазе доходят до document.
 * composedPath()[0] — чтобы видеть элементы в открытых shadow DOM. */
function acElFromEvent(e) {
  const path = typeof e.composedPath === 'function' ? e.composedPath() : null;
  return (path && path[0]) || e.target;
}

document.addEventListener(
  'playing',
  e => {
    const el = acElFromEvent(e);
    if (el instanceof HTMLMediaElement) {
      acLastActive = el;
      acMaybeHook(el);
    }
  },
  true,
);

document.addEventListener(
  'loadedmetadata',
  e => {
    const el = acElFromEvent(e);
    if (!(el instanceof HTMLMediaElement)) return;
    if (acCheckLateCors(el)) return; // наш элемент сменил источник на несовместимый
    acMaybeHook(el);
  },
  true,
);

// восстановление AudioContext после возврата вкладки
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && acCtx && acActiveHere()) {
    acCtx.resume().catch(() => {});
  }
});

function acScan(root) {
  if (!acActiveHere()) return;
  if (root instanceof HTMLMediaElement) {
    acHook(root);
  } else if (root && root.querySelectorAll) {
    root.querySelectorAll('audio, video').forEach(acHook);
  }
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => acScan(document));
} else {
  acScan(document);
}

new MutationObserver(muts => {
  for (const m of muts) {
    // освобождение ресурсов удалённых элементов: граф отваливаем (звук
    // удалённого и так не играет), при возврате элемента reconnect
    for (const n of m.removedNodes) {
      if (n.nodeType !== 1) continue;
      const gone =
        n instanceof HTMLMediaElement ? [n] : n.querySelectorAll ? [...n.querySelectorAll('audio, video')] : [];
      for (const el of gone) {
        if (el.isConnected) continue;
        for (const st of acStates) {
          if (st.el === el) acRelease(st);
        }
      }
    }
    for (const n of m.addedNodes) {
      if (n.nodeType === 1) acScan(n);
    }
  }
}).observe(document.documentElement || document, { childList: true, subtree: true });

function acDispatchMeter() {
  let reduction = 0;
  let active = false;
  if (acLastActive && acLastActive.isConnected && acActiveHere()) {
    for (const st of acStates) {
      if (st.el === acLastActive) {
        reduction = st.comp.reduction || 0;
        active = !st.released;
        break;
      }
    }
  }
  if (acOnMeter) acOnMeter(reduction, active);
}

setInterval(acDispatchMeter, 100);

/* Единственная точка входа настроек: нормализация + применение.
 * Данные из хранилища или от страницы считаем недоверенными. */
function acSetSettings(raw) {
  s = acNormalizeSettings(raw);
  acApplySettings();
}

function acApplySettings() {
  acApplyAll();
  if (acActiveHere()) acScan(document);
  acPushStatus();
}

acPushStatus(); // первичный статус (boot) — адаптер узнаёт о нас сразу
