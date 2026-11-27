// ==UserScript==
// @name         Audio Compressor Everywhere
// @namespace    taminum.addons
// @version      1.1.0
// @description  Динамический компрессор звука (как Audio Compressor в FrankerFaceZ) для видео и аудио на всех сайтах. Кнопка справа внизу — панель с пресетами, ручками и метром.
// @author       Taminum
// @match        *://*/*
// @run-at       document-start
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @license      MIT
// ==/UserScript==

/*
 * Граф на каждый медиа-элемент:
 *   MediaElementAudioSourceNode → DynamicsCompressorNode → GainNode → destination
 *
 * Хукать можно только «безопасные» источники: blob:/MSE (YouTube, Twitch,
 * hls.js…), same-origin, data:, MediaStream и чужой домен С CORS-атрибутом.
 * Чужой домен без CORS не трогаем — иначе звук замолчит навсегда
 * (MediaElementSource прицепить можно только один раз за жизнь элемента).
 * «Выключить» = прозрачные параметры (ratio 1, threshold 0, gain 1).
 *
 * Двигатель работает во всех фреймах, панель — только в верхнем окне,
 * в shadow DOM (стили страницы её не ломают).
 */
(() => {
  'use strict';

  const W = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;
  if (W.__acEverywhere) return;
  W.__acEverywhere = true;

  /* ============================== настройки ============================== */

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
    uiPos: null, // {left, top} кнопки — null = правый нижний угол
  };

  const PRESETS = {
    ffz: { threshold: -50, knee: 40, ratio: 12, attack: 0, release: 0.25 },
    soft: { threshold: -35, knee: 30, ratio: 4, attack: 0.005, release: 0.3 },
    hard: { threshold: -55, knee: 40, ratio: 16, attack: 0, release: 0.15 },
  };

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

  const HAS_GM =
    typeof GM_getValue === 'function' && typeof GM_setValue === 'function';

  const loadSettings = () => {
    try {
      const raw = HAS_GM ? GM_getValue('settings', null) : localStorage.getItem('__acSettings');
      return raw ? JSON.parse(raw) : {};
    } catch {
      return {};
    }
  };

  const saveSettings = () => {
    try {
      const raw = JSON.stringify(s);
      if (HAS_GM) GM_setValue('settings', raw);
      else localStorage.setItem('__acSettings', raw);
    } catch {}
  };

  let s = { ...DEFAULTS, ...loadSettings() };

  const hostName = location.hostname;
  const siteBlocked = BLOCKLIST.some(
    h => hostName === h || hostName.endsWith('.' + h),
  );
  const siteDisabled = () =>
    Array.isArray(s.disabledSites) && s.disabledSites.includes(hostName);
  const activeHere = () => s.enabled && !siteDisabled() && !siteBlocked;

  /* ============================== двигатель ============================== */

  const states = new Set(); // { el, src, comp, gain }
  const skipped = new WeakSet();
  const conflicted = new WeakSet();
  let ctx = null;
  let lastActive = null;
  const stats = { total: 0, hooked: 0, corsSkipped: 0, conflicts: 0 };
  let lastStatus = null; // кеш — панель может открыться позже события
  let onStatus = null; // подписка панели
  let onMeter = null;

  const dbToGain = db => Math.pow(10, db / 20);

  function getCtx() {
    if (!ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return null;
      ctx = new AC();
    }
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});
    return ctx;
  }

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

  const applyAll = () => states.forEach(applyTo);

  const mark = (el, tag) => {
    try {
      el.dataset.acCompressor = tag;
    } catch {}
  };

  function pushStatus() {
    const reason = !s.enabled
      ? 'off'
      : siteDisabled()
        ? 'site'
        : siteBlocked
          ? 'block'
          : 'ok';
    const st = {
      active: reason === 'ok' && stats.hooked > 0,
      reason,
      stats: { ...stats },
    };
    lastStatus = st;
    if (onStatus) onStatus(st);
  }

  function hook(el) {
    for (const st of states) {
      if (st.el === el) {
        applyTo(st);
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
      // элемент уже занят чужим графом (сайт / другое расширение)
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
  const elFromEvent = e => {
    const path = typeof e.composedPath === 'function' ? e.composedPath() : null;
    return (path && path[0]) || e.target;
  };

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
    if (onMeter) onMeter(reduction, active);
  }

  setInterval(dispatchMeter, 100);

  function applySettings() {
    applyAll();
    if (activeHere()) scan(document);
    pushStatus();
  }

  if (typeof GM_registerMenuCommand === 'function') {
    GM_registerMenuCommand('🎛 Панель компрессора', () => {
      if (typeof W.__acTogglePanel === 'function') W.__acTogglePanel();
    });
    GM_registerMenuCommand('⏻ Вкл/выкл компрессор', () => {
      s.enabled = !s.enabled;
      saveSettings();
      applySettings();
    });
  }

  /* =============================== панель =============================== */
  /* Только в верхнем окне: в iframes двигатель работает молча.
     documentElement при document-start может ещё не существовать —
     монтаж откладываем до DOMContentLoaded. */

  const isTop = (() => {
    try {
      return W === W.top;
    } catch {
      return true;
    }
  })();

  if (isTop) {
    const mountUi = () => {
      const CSS = `
        :host { all: initial; }
        * { box-sizing: border-box; font: 13px/1.45 system-ui, "Segoe UI", sans-serif; }
        .gear {
          position: fixed;
          width: 34px; height: 34px;
          border-radius: 50%;
          background: #1a1f2c;
          border: 1px solid #2a3245;
          box-shadow: 0 2px 10px rgba(0,0,0,.45);
          display: flex; align-items: center; justify-content: center;
          cursor: pointer;
          touch-action: none;
          transition: border-color .15s;
        }
        .gear:hover { border-color: #569cff; }
        .gear svg { width: 20px; height: 20px; pointer-events: none; }
        .gear.off { opacity: .55; }
        .panel {
          position: fixed;
          width: 292px;
          max-height: calc(100vh - 20px);
          overflow-y: auto;
          background: #12161f;
          color: #e8ecf4;
          border: 1px solid #2a3245;
          border-radius: 12px;
          box-shadow: 0 6px 28px rgba(0,0,0,.55);
          padding: 12px;
          user-select: none;
        }
        header { display: flex; align-items: center; gap: 8px; margin-bottom: 9px; }
        header .title { flex: 1; font-weight: 600; font-size: 13px; }
        header .close {
          cursor: pointer; color: #8d95a8; padding: 0 4px;
          font-size: 15px; line-height: 1;
        }
        header .close:hover { color: #e8ecf4; }
        .switch {
          position: relative; display: inline-block; flex: none;
          width: 34px; height: 19px;
          background: #202736; border-radius: 10px;
          transition: background .15s;
          cursor: pointer;
          outline: none;
        }
        .switch::after {
          content: ""; position: absolute; top: 3px; left: 3px;
          width: 13px; height: 13px; border-radius: 50%;
          background: #8d95a8; transition: transform .15s, background .15s;
        }
        .switch.on { background: #569cff; }
        .switch.on::after { transform: translateX(15px); background: #fff; }
        .switch:focus-visible { box-shadow: 0 0 0 2px rgba(86, 156, 255, .4); }
        .status {
          display: flex; align-items: center; gap: 7px;
          padding: 6px 9px; background: #1a1f2c;
          border-radius: 8px; margin-bottom: 7px; min-height: 30px;
        }
        .dot { width: 8px; height: 8px; border-radius: 50%; background: #777e8c; flex: none; }
        .status.on .dot { background: #2e9e5b; }
        .status.warn .dot { background: #c98a00; }
        .status.warn { color: #e5b055; }
        .row {
          display: flex; align-items: center; justify-content: space-between; gap: 8px;
          padding: 5px 9px; background: #1a1f2c; border-radius: 8px; margin-bottom: 7px;
        }
        .host { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
        .lbl { display: block; font-size: 11px; color: #8d95a8; margin: 0 0 4px 2px; }
        select {
          width: 100%; padding: 6px 8px; background: #1a1f2c; color: #e8ecf4;
          border: 1px solid #202736; border-radius: 8px; font: inherit; outline: none;
        }
        select:focus { border-color: #569cff; }
        .section { margin-bottom: 8px; }
        .param { display: grid; grid-template-columns: 84px 1fr 58px; align-items: center; gap: 7px; margin-bottom: 6px; }
        .param label { color: #8d95a8; font-size: 12px; }
        .param output { text-align: right; font-variant-numeric: tabular-nums; font-size: 12px; }
        input[type="range"] {
          -webkit-appearance: none; appearance: none;
          width: 100%; height: 4px; background: #202736;
          border-radius: 2px; outline: none;
        }
        input[type="range"]::-webkit-slider-thumb {
          -webkit-appearance: none; appearance: none;
          width: 12px; height: 12px; border-radius: 50%;
          background: #569cff; cursor: pointer; border: none;
        }
        input[type="range"]::-moz-range-thumb {
          width: 12px; height: 12px; border-radius: 50%;
          background: #569cff; cursor: pointer; border: none;
        }
        .meter { margin: 9px 0 7px; }
        .meter-head {
          display: flex; justify-content: space-between;
          font-size: 11px; color: #8d95a8; margin-bottom: 4px;
        }
        .meter-head output { font-variant-numeric: tabular-nums; color: #e8ecf4; }
        .meter-track { height: 9px; background: #1a1f2c; border-radius: 5px; overflow: hidden; }
        .grbar {
          height: 100%; width: 0;
          background: linear-gradient(90deg, #35d07f, #e5b055, #e05555);
          transition: width .1s linear; border-radius: 5px;
        }
        .hint { font-size: 11px; color: #8d95a8; padding-top: 4px; }
        .disabled { opacity: .45; pointer-events: none; }
      `;

      const HTML = `
        <div class="gear" id="gear" title="Audio Compressor">
          <svg viewBox="0 0 64 32" fill="none">
            <rect width="64" height="32" rx="6" fill="#12161f"/>
            <line x1="6" y1="16" x2="58" y2="16" stroke="#ffffff" stroke-opacity="0.25" stroke-width="1.4"/>
            <polyline points="8,16 13,7 18,25 23,9 28,23 32,13" stroke="#fff" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/>
            <line x1="37" y1="4" x2="37" y2="28" stroke="#569cff" stroke-width="1.6" stroke-dasharray="3 2.4"/>
            <polyline points="41,15 46,13 51,17 56,14 59,16" stroke="#fff" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/>
            <circle cx="8" cy="16" r="2.2" fill="#569cff"/>
            <circle cx="59" cy="16" r="2.2" fill="#569cff"/>
          </svg>
        </div>
        <div class="panel" id="panel" hidden>
          <header>
            <span class="title">Audio Compressor</span>
            <span class="switch" id="master" role="switch" aria-checked="true" tabindex="0" title="Включить везде"></span>
            <span class="close" id="close">×</span>
          </header>
          <div class="status" id="status"><span class="dot"></span><span id="statusText">…</span></div>
          <div class="row" id="siteRow">
            <span class="host" id="siteHost">—</span>
            <span class="switch" id="siteOn" role="switch" aria-checked="true" tabindex="0" title="Компрессор на этом сайте"></span>
          </div>
          <div class="section">
            <label class="lbl" for="preset">Пресет</label>
            <select id="preset">
              <option value="ffz">FFZ · −50 дБ · 12:1</option>
              <option value="soft">Мягкая</option>
              <option value="hard">Крепкая</option>
              <option value="custom">Своя</option>
            </select>
          </div>
          <div id="sliders"></div>
          <div class="meter">
            <div class="meter-head"><span>Компрессия</span><output id="grVal">0.0 дБ</output></div>
            <div class="meter-track"><div class="grbar" id="grBar"></div></div>
          </div>
          <div class="hint">Жмёт MSE/blob, same-origin и CORS-медиа. DRM и чужие домены без CORS пропускает.</div>
        </div>
      `;

      const PARAMS = [
        ['threshold', 'Порог', -60, 0, 1],
        ['knee', 'Колено', 0, 40, 1],
        ['ratio', 'Ratio', 1, 20, 0.5],
        ['attack', 'Атака', 0, 1, 0.005],
        ['release', 'Восстановл.', 0.05, 1, 0.05],
        ['makeupGain', 'Громкость +', 0, 24, 1],
      ];

      const fmt = {
        threshold: v => `${Math.round(v)} дБ`,
        knee: v => `${Math.round(v)}`,
        ratio: v => `${(+v).toFixed(1)}:1`,
        attack: v => `${Math.round(v * 1000)} мс`,
        release: v => `${Math.round(v * 1000)} мс`,
        makeupGain: v => `+${Math.round(v)} дБ`,
      };

      const uiHost = document.createElement('div');
      uiHost.id = 'ac-everywhere-ui';
      uiHost.style.cssText = 'all: initial; position: fixed; z-index: 2147483647;';
      // не выпускать события панели на страницу: у некоторых сайтов в globals
      // висит preventDefault() на mousedown/click (защита от выделения/драга),
      // и тогда нативные тумблеры и слайдеры «умирают». Считаем всё сами.
      for (const t of ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'click', 'dblclick', 'contextmenu', 'keydown', 'keyup']) {
        uiHost.addEventListener(t, e => e.stopPropagation());
      }
      const root = uiHost.attachShadow({ mode: 'open' });
      const style = document.createElement('style');
      style.textContent = CSS;
      root.appendChild(style);
      const wrap = document.createElement('div');
      wrap.innerHTML = HTML;
      root.appendChild(wrap);
      (document.documentElement || document).appendChild(uiHost);

      const $ = id => root.querySelector('#' + id);
      const gear = $('gear');
      const panel = $('panel');
      const slidersBox = $('sliders');
      const statusBox = $('status');
      const statusText = $('statusText');
      const grBar = $('grBar');
      const grVal = $('grVal');
      const master = $('master');
      const siteRow = $('siteRow');
      const siteHost = $('siteHost');
      const siteOn = $('siteOn');
      const presetSel = $('preset');

      // слайдеры: собственный drag на pointer-событиях — нативному перетаскиванию
      // верить нельзя: страницы с preventDefault() на mousedown его глушат
      const sliderEls = {};

      function setSlider(key, value) {
        const { input, out } = sliderEls[key];
        input.value = value;
        out.textContent = fmt[key](value);
        if (presetSel.value !== 'custom') presetSel.value = 'custom';
        s[key] = value;
        s.preset = 'custom';
        saveSettings();
        applySettings();
      }

      for (const [key, label, min, max, step] of PARAMS) {
        const row = document.createElement('div');
        row.className = 'param';
        row.innerHTML = `<label for="p-${key}">${label}</label>
          <input type="range" id="p-${key}" min="${min}" max="${max}" step="${step}">
          <output id="o-${key}"></output>`;
        slidersBox.appendChild(row);
        const input = row.querySelector('input');
        const out = row.querySelector('output');
        sliderEls[key] = { input, out };

        const fromX = clientX => {
          const r = input.getBoundingClientRect();
          const frac = Math.max(0, Math.min(1, (clientX - r.left) / r.width));
          const raw = min + frac * (max - min);
          const v = min + Math.round((raw - min) / step) * step;
          return parseFloat(Math.min(max, Math.max(min, v)).toFixed(4));
        };
        let dragging = false;
        input.addEventListener('pointerdown', e => {
          dragging = true;
          try {
            input.setPointerCapture(e.pointerId);
          } catch {}
          e.preventDefault();
          setSlider(key, fromX(e.clientX));
        });
        input.addEventListener('pointermove', e => {
          if (dragging) setSlider(key, fromX(e.clientX));
        });
        const stopDrag = () => {
          dragging = false;
        };
        input.addEventListener('pointerup', stopDrag);
        input.addEventListener('lostpointercapture', stopDrag);
        // клавиатура и то нативное, что всё-таки дошло
        input.addEventListener('input', () => {
          if (dragging) return;
          setSlider(key, parseFloat(input.value));
        });
      }

      function renderControls() {
        renderMaster();
        presetSel.value = s.preset;
        siteHost.textContent = hostName || '—';
        siteRow.hidden = !hostName;
        renderSite();
        for (const [key] of PARAMS) {
          sliderEls[key].input.value = s[key];
          sliderEls[key].out.textContent = fmt[key](s[key]);
        }
        gear.classList.toggle('off', !s.enabled);
        const off = !s.enabled;
        siteRow.classList.toggle('disabled', off);
        presetSel.closest('.section').classList.toggle('disabled', off);
        slidersBox.classList.toggle('disabled', off);
        renderStatus();
      }

      function renderStatus(st = lastStatus) {
        let [text, cls] = ['На странице нет медиа', 'off'];
        if (!s.enabled) [text, cls] = ['Выключен', 'off'];
        else if (st) {
          const d = st.stats || {};
          if (st.reason === 'block') [text, cls] = ['Сайт в списке исключений (DRM)', 'off'];
          else if (st.reason === 'site') [text, cls] = ['Выключен на этом сайте', 'off'];
          else if (d.conflicts) [text, cls] = ['Плеер уже занят сайтом или другим расширением', 'warn'];
          else if (d.hooked && d.corsSkipped) [text, cls] = [`Работает: ${d.hooked} плеер(ов); ${d.corsSkipped} без CORS`, 'warn'];
          else if (d.hooked) [text, cls] = [`Работает: ${d.hooked} плеер(ов)`, 'on'];
          else if (d.corsSkipped) [text, cls] = ['Здесь не получится: медиа без CORS', 'warn'];
        }
        statusText.textContent = text;
        statusBox.className = 'status ' + cls;
      }

      /* --- позиция кнопки --- */

      const gLeft = () => parseFloat(gear.style.left) || 0;
      const gTop = () => parseFloat(gear.style.top) || 0;

      function gearDefaultPos() {
        return {
          left: Math.max(8, (window.innerWidth || 1200) - 34 - 18),
          top: Math.max(8, (window.innerHeight || 800) - 34 - 18),
        };
      }

      function applyGearPos() {
        const p = s.uiPos || gearDefaultPos();
        gear.style.left = `${Math.round(p.left)}px`;
        gear.style.top = `${Math.round(p.top)}px`;
      }

      function positionPanel() {
        const g = gear.getBoundingClientRect();
        const w = panel.offsetWidth;
        const h = panel.offsetHeight;
        let left = Math.min(g.left, (window.innerWidth || 1200) - w - 8);
        left = Math.max(8, left);
        let top = g.top - h - 10;
        if (top < 8) top = Math.min(g.bottom + 10, (window.innerHeight || 800) - h - 8);
        panel.style.left = `${Math.round(Math.max(8, left))}px`;
        panel.style.top = `${Math.round(Math.max(8, top))}px`;
      }

      applyGearPos();

      let drag = null;
      let dragMoved = false;
      gear.addEventListener('pointerdown', e => {
        drag = { dx: e.clientX - gLeft(), dy: e.clientY - gTop() };
        dragMoved = false;
        try {
          gear.setPointerCapture(e.pointerId);
        } catch {}
        e.preventDefault();
      });
      gear.addEventListener('pointermove', e => {
        if (!drag) return;
        const left = Math.max(0, Math.min((window.innerWidth || 1200) - 34, e.clientX - drag.dx));
        const top = Math.max(0, Math.min((window.innerHeight || 800) - 34, e.clientY - drag.dy));
        if (Math.abs(left - gLeft()) > 2 || Math.abs(top - gTop()) > 2) dragMoved = true;
        gear.style.left = `${left}px`;
        gear.style.top = `${top}px`;
        if (!panel.hidden) positionPanel();
      });
      const endDrag = () => {
        if (drag && dragMoved) {
          s.uiPos = { left: gLeft(), top: gTop() };
          saveSettings();
        }
        drag = null;
      };
      gear.addEventListener('pointerup', e => {
        endDrag();
        if (!dragMoved) {
          e.preventDefault();
          togglePanel(); // клик после pointerdown глохнет на враждебных страницах
        }
        dragMoved = false;
      });
      gear.addEventListener('lostpointercapture', () => {
        if (drag) endDrag();
      });
      gear.addEventListener('keydown', e => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          e.stopPropagation();
          togglePanel();
        }
      });

      function togglePanel() {
        panel.hidden = !panel.hidden;
        if (!panel.hidden) {
          renderControls();
          positionPanel();
        }
      }

      // закрытие: pointerdown (click на враждебных страницах не диспатчится) + Esc
      $('close').addEventListener('pointerdown', e => {
        e.preventDefault();
        e.stopPropagation();
        panel.hidden = true;
      });
      document.addEventListener('keydown', e => {
        if (e.key === 'Escape' && !panel.hidden) panel.hidden = true;
      });

      W.__acTogglePanel = togglePanel;

      /* --- контролы ---
         Тумблеры — свои элементы (role=switch), никаких нативных чекбоксов:
         у Chromium инверсия состояния происходит ДО dispatch клика и
         откатывается при preventDefault — на страницах, глушащих клики,
         нативный тумблер выглядит мёртвым. Свой switch такой проблемы не имеет. */

      const renderMaster = () => {
        master.classList.toggle('on', s.enabled);
        master.setAttribute('aria-checked', String(s.enabled));
      };
      const renderSite = () => {
        const on = !siteDisabled();
        siteOn.classList.toggle('on', on);
        siteOn.setAttribute('aria-checked', String(on));
      };

      function bindSwitch(el, flip) {
        // pointerdown, а не click: отменённый pointerdown (страницы с
        // preventDefault) убивает и compatibility-событие click; сам
        // pointerdown диспатчится всегда
        el.addEventListener('pointerdown', e => {
          e.preventDefault();
          e.stopPropagation();
          flip();
        });
        el.addEventListener('keydown', e => {
          if (e.key === ' ' || e.key === 'Enter') {
            e.preventDefault();
            e.stopPropagation();
            flip();
          }
        });
      }

      bindSwitch(master, () => {
        s.enabled = !s.enabled;
        saveSettings();
        applySettings();
        renderMaster();
      });

      bindSwitch(siteOn, () => {
        const turnOff = !siteDisabled(); // был включён — выключаем
        const set = new Set(s.disabledSites);
        if (turnOff) set.add(hostName);
        else set.delete(hostName);
        s.disabledSites = [...set];
        saveSettings();
        applySettings();
        renderSite();
      });

      presetSel.addEventListener('change', () => {
        const v = presetSel.value;
        if (v !== 'custom') Object.assign(s, PRESETS[v]);
        s.preset = v;
        saveSettings();
        applySettings();
        renderControls();
      });

      /* --- живые данные от двигателя --- */

      onStatus = st => {
        if (!panel.hidden) renderStatus(st);
        gear.classList.toggle('off', !s.enabled);
      };

      onMeter = (reduction, active) => {
        if (panel.hidden) return;
        const db = Math.max(-40, Math.min(0, reduction || 0));
        grBar.style.width = `${(Math.abs(db) / 40) * 100}%`;
        grVal.textContent = `${Math.abs(db).toFixed(1)} дБ${active ? '' : ' · пауза'}`;
      };

      renderControls();
    };

    if (document.documentElement) {
      mountUi();
    } else {
      document.addEventListener('DOMContentLoaded', mountUi, { once: true });
    }
  }
})();
