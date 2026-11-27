/* ===== АДАПТЕР USERSCRIPT =====
 * Собирается сборщиком: шапка метаданных + IIFE + guard + ядро (settings,
 * engine) + этот файл. Отвечает за хранилище (GM_*), меню менеджера и
 * плавающую панель в shadow DOM (эталон интерфейса v1.1.0, ТЗ §4).
 * Все контролы на pointer-событиях: работают на страницах, которые
 * глобально глушат mousedown/click через preventDefault.
 */

// хранилище: GM_* с запасным localStorage; миграция — в ядре (acNormalizeSettings)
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

// синхронная загрузка: ядро сразу работает с реальными настройками
acSetSettings(loadSettings());

if (typeof GM_registerMenuCommand === 'function') {
  GM_registerMenuCommand('🎛 Панель компрессора', () => {
    if (typeof W.__acTogglePanel === 'function') W.__acTogglePanel();
  });
  GM_registerMenuCommand('⏻ Вкл/выкл компрессор', () => {
    s.enabled = !s.enabled;
    saveSettings();
    acApplySettings();
  });
}

/* =============================== панель =============================== */
/* Только в верхнем окне: в iframes двигатель работает молча.
 * documentElement при document-start может ещё не существовать —
 * монтаж откладываем до DOMContentLoaded. */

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
            <option value="ffz">Стандартный · −50 дБ · 12:1</option>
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

    /* слайдеры: собственный drag на pointer-событиях — нативному
     * перетаскиванию верить нельзя: страницы с preventDefault() на
     * mousedown его глушат */
    const sliderEls = {};

    function setSlider(key, value) {
      const { input, out } = sliderEls[key];
      input.value = value;
      out.textContent = fmt[key](value);
      if (presetSel.value !== 'custom') presetSel.value = 'custom';
      s[key] = value;
      s.preset = 'custom';
      saveSettings();
      acApplySettings();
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
      siteHost.textContent = AC_HOST || '—';
      siteRow.hidden = !AC_HOST;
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

    function renderStatus(st = acLastStatus) {
      let [text, cls] = ['На странице нет медиа', 'off'];
      if (!s.enabled) [text, cls] = ['Выключен', 'off'];
      else if (st) {
        const d = st.stats || {};
        if (st.reason === 'block') [text, cls] = ['Сайт в списке исключений (DRM)', 'off'];
        else if (st.reason === 'site') [text, cls] = ['Выключен на этом сайте', 'off'];
        else if (st.reason === 'off') [text, cls] = ['Выключен', 'off'];
        else if (d.conflicts) [text, cls] = ['Плеер уже занят сайтом или другим расширением', 'warn'];
        else if (d.lateCors) [text, cls] = ['Источник сменился на несовместимый (CORS) — перезагрузи страницу', 'warn'];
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
        togglePanel(); // click после pointerdown глохнет на враждебных страницах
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
     * Тумблеры — свои элементы (role=switch) на pointerdown: нативных
     * чекбоксов нет, preventDefault-страницы им не страшны. */

    const renderMaster = () => {
      master.classList.toggle('on', s.enabled);
      master.setAttribute('aria-checked', String(s.enabled));
    };
    const renderSite = () => {
      const on = !acSiteDisabled();
      siteOn.classList.toggle('on', on);
      siteOn.setAttribute('aria-checked', String(on));
    };

    function bindSwitch(el, flip) {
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
      acApplySettings();
      renderMaster();
    });

    bindSwitch(siteOn, () => {
      const turnOff = !acSiteDisabled(); // был включён — выключаем
      const set = new Set(s.disabledSites);
      if (turnOff) set.add(AC_HOST);
      else set.delete(AC_HOST);
      s.disabledSites = [...set];
      saveSettings();
      acApplySettings();
      renderSite();
    });

    presetSel.addEventListener('change', () => {
      const v = presetSel.value;
      if (v !== 'custom') Object.assign(s, AC_PRESETS[v]);
      s.preset = v;
      saveSettings();
      acApplySettings();
      renderControls();
    });

    /* --- живые данные от двигателя --- */

    acOnStatus = st => {
      if (!panel.hidden) renderStatus(st);
      gear.classList.toggle('off', !s.enabled);
    };

    acOnMeter = (reduction, active) => {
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
