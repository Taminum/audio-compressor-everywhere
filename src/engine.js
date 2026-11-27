/*
 * Audio Compressor Everywhere — движок (MAIN world).
 *
 * Граф на каждый медиа-элемент:
 *   MediaElementAudioSourceNode → DynamicsCompressorNode → GainNode → destination
 *
 * Общение с релеем (ISOLATED world) — через window.postMessage (официальный
 * канал страница↔контент-скрипт в обоих браузерах; CustomEvent.detail
 * в Firefox может не пролезть через Xray):
 *   релей → движок: { __acIn: true, type: 'settings', settings }
 *   движок → релей: { __acOut: true, type: 'meter'|'status', ... }
 *
 * Важно: прицепить MediaElementSource к элементу можно только один раз за жизнь
 * страницы — «отвязать» нельзя. Поэтому:
 *   - несовместимые источники (чужой домен без CORS) НЕ хукаем — иначе звук
 *     замолчит навсегда (то, почему FFZ жмёт только blob:/MSE);
 *   - «выключить» = прозрачные параметры (ratio 1, threshold 0, gain 1).
 */
(() => {
  'use strict';

  if (window.__acEngine) return;
  window.__acEngine = true;

  // Сайты с DRM/EME-плеерами: Web Audio на них молчит — не трогаем вообще.
  const BLOCKLIST = [
    'netflix.com',
    'primevideo.com',
    'disneyplus.com',
    'hulu.com',
    'max.com',
    'peacocktv.com',
    'hotstar.com',
    'crunchyroll.com',
  ];

  const DEFAULTS = {
    enabled: true,
    disabledSites: [],
    preset: 'ffz',
    threshold: -50,
    knee: 40,
    ratio: 12,
    attack: 0,
    release: 0.25,
    makeupGain: 0,
  };

  let s = { ...DEFAULTS };
  let settingsArrived = false; // не хукаем, пока релей не прислал реальные настройки

  const host = location.hostname;
  const siteBlocked = BLOCKLIST.some(h => host === h || host.endsWith('.' + h));
  const siteDisabled = () => Array.isArray(s.disabledSites) && s.disabledSites.includes(host);
  const activeHere = () =>
    settingsArrived && s.enabled && !siteDisabled() && !siteBlocked;

  // state на каждый хукнутый элемент
  const states = new Set();
  // элементы, которые мы сознательно не хукаем/не можем хукать — чтобы не
  // пересчитывать статистику на каждом playing
  const skipped = new WeakSet();
  const conflicted = new WeakSet();
  let ctx = null;
  let lastActive = null; // последний запущенный элемент — источник метра

  const stats = { total: 0, hooked: 0, corsSkipped: 0, conflicts: 0 };

  const dbToGain = db => Math.pow(10, db / 20);

  const post = detail => window.postMessage({ __acOut: true, ...detail }, '*');

  function getCtx() {
    if (!ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return null;
      ctx = new AC();
    }
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});
    return ctx;
  }

  /* Хукабельность источника: MSE/blob, same-origin, data:, MediaStream,
     чужой домен — только если CORS явно разрешён атрибутом crossOrigin. */
  function canHook(el) {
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

  function applyTo(st) {
    if (activeHere()) {
      // рабочий режим: параметры из настроек
      st.comp.threshold.value = s.threshold;
      st.comp.knee.value = s.knee;
      st.comp.ratio.value = s.ratio;
      st.comp.attack.value = s.attack;
      st.comp.release.value = s.release;
      st.gain.gain.value = dbToGain(s.makeupGain || 0);
    } else {
      // bypass: ничего не жмём, ничего не усиливаем
      st.comp.threshold.value = 0;
      st.comp.knee.value = 0;
      st.comp.ratio.value = 1;
      st.comp.attack.value = 0.003;
      st.comp.release.value = 0.25;
      st.gain.gain.value = 1;
    }
  }

  function applyAll() {
    states.forEach(applyTo);
  }

  function mark(el, tag) {
    try {
      el.dataset.acCompressor = tag;
    } catch {}
  }

  function pushStatus() {
    const reason = !settingsArrived
      ? 'boot'
      : !s.enabled
        ? 'off'
        : siteDisabled()
          ? 'site'
          : siteBlocked
            ? 'block'
            : 'ok';
    post({
      type: 'status',
      active: reason === 'ok' && stats.hooked > 0,
      reason,
      stats: { ...stats },
    });
  }

  function hook(el) {
    for (const st of states) {
      if (st.el === el) {
        applyTo(st); // уже наш — просто пересчитать параметры
        return;
      }
    }
    if (skipped.has(el) || conflicted.has(el)) return;

    const c = canHook(el);
    if (c.why === 'empty') return; // источник ещё не назначен — придёт loadedmetadata/playing
    stats.total++;
    if (!c.ok) {
      stats.corsSkipped++;
      skipped.add(el);
      mark(el, c.why);
      pushStatus();
      return;
    }

    let st;
    try {
      const ac = getCtx();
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
      st = { el, src, comp, gain };
    } catch {
      // элемент уже прицеплен к чужому графу (сайт / FFZ / другое расширение):
      // второй createMediaElementSource бросает ошибку — не ломаем чужой звук
      stats.conflicts++;
      conflicted.add(el);
      mark(el, 'conflict');
      pushStatus();
      return;
    }

    states.add(st);
    stats.hooked++;
    applyTo(st);
    mark(el, 'hooked');
    pushStatus();
  }

  function maybeHook(el) {
    if (!(el instanceof HTMLMediaElement)) return;
    if (activeHere()) {
      getCtx();
      hook(el);
    }
  }

  /* Медиа-события не всплывают, но в capture-фазе доходят до document.
     composedPath()[0] — чтобы видеть элементы в открытых shadow DOM. */
  function elFromEvent(e) {
    const path = typeof e.composedPath === 'function' ? e.composedPath() : null;
    return (path && path[0]) || e.target;
  }

  document.addEventListener(
    'playing',
    e => {
      const el = elFromEvent(e);
      if (el instanceof HTMLMediaElement) {
        lastActive = el;
        maybeHook(el);
      }
    },
    true,
  );

  document.addEventListener(
    'loadedmetadata',
    e => {
      const el = elFromEvent(e);
      if (el instanceof HTMLMediaElement) maybeHook(el);
    },
    true,
  );

  function scan(root) {
    if (!activeHere()) return;
    if (root instanceof HTMLMediaElement) {
      hook(root);
    } else if (root && root.querySelectorAll) {
      root.querySelectorAll('audio, video').forEach(hook);
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => scan(document));
  } else {
    scan(document);
  }

  new MutationObserver(muts => {
    for (const m of muts) {
      for (const n of m.addedNodes) {
        if (n.nodeType === 1) scan(n);
      }
    }
  }).observe(document.documentElement || document, { childList: true, subtree: true });

  function dispatchMeter() {
    let reduction = 0;
    let active = false;
    if (lastActive && lastActive.isConnected && activeHere()) {
      for (const st of states) {
        if (st.el === lastActive) {
          reduction = st.comp.reduction || 0;
          active = true;
          break;
        }
      }
    }
    post({ type: 'meter', reduction, active });
  }

  setInterval(dispatchMeter, 100);

  window.addEventListener('message', e => {
    const d = e.data;
    if (!d || d.__acIn !== true) return;
    if (d.type === 'settings') {
      s = { ...s, ...d.settings };
      settingsArrived = true;
      applyAll();
      if (activeHere()) scan(document); // включили — догнать элементы, появившиеся до этого
      pushStatus();
    }
  });

  // страховка: если релей не пришёл (отладка и т.п.) — через 2 с работаем на дефолтах
  setTimeout(() => {
    if (!settingsArrived) {
      settingsArrived = true;
      applyAll();
      scan(document);
      pushStatus();
    }
  }, 2000);

  pushStatus(); // первичный статус (boot) — релей узнаёт о нас сразу
})();
