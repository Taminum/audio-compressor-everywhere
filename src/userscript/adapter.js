/* ===== АДАПТЕР USERSCRIPT =====
 * Собирается сборщиком: шапка метаданных + IIFE + guard + ядро (settings,
 * i18n, engine) + этот файл. Отвечает за хранилище (GM_*), меню менеджера и
 * плавающую панель в shadow DOM (эталон интерфейса v1.1.0, ТЗ §4).
 * Все контролы на pointer-событиях: работают на страницах, которые
 * глобально глушат mousedown/click через preventDefault.
 * Интерфейс — RU/EN (настройка lang), темы тёмная/светлая/системная
 * (настройка theme, тёмная по умолчанию); смена языка/темы пересобирает
 * панель с сохранением открытого состояния.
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
acSetLang(s.lang);

if (typeof GM_registerMenuCommand === 'function') {
  GM_registerMenuCommand(acT('menuPanel'), () => {
    if (typeof W.__acTogglePanel === 'function') W.__acTogglePanel();
  });
  GM_registerMenuCommand(acT('menuToggle'), () => {
    s.enabled = !s.enabled;
    saveSettings();
    acApplySettings();
    if (typeof W.__acRenderControls === 'function') W.__acRenderControls();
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
    /* theme: 'dark' | 'light' | 'system'; system — по prefers-color-scheme */
    const resolveTheme = () => {
    if (s.theme === 'light') return 'light';
    if (s.theme === 'system')
      return window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches
        ? 'light'
        : 'dark';
    return 'dark';
  };

  const mountUi = () => {
    const theme = resolveTheme();

    const CSS = `
      :host { all: initial; }
      [data-theme="dark"] {
        --bg: #12161f; --panel: #1a1f2c; --panel2: #202736; --border: #2a3245;
        --text: #e8ecf4; --muted: #8d95a8; --accent: #569cff;
        --ok: #2e9e5b; --warn: #c98a00; --bad: #e05555; --sub: #66707f;
        --warn-text: #e5b055; --shadow: rgba(0,0,0,.55);
      }
      [data-theme="light"] {
        --bg: #f3f5f9; --panel: #ffffff; --panel2: #e2e7f0; --border: #c9d2e2;
        --text: #1d2534; --muted: #5d6879; --accent: #2f6fd6;
        --ok: #1e8c4e; --warn: #a87400; --bad: #d64545; --sub: #6b7484;
        --warn-text: #8a5d00; --shadow: rgba(20,30,50,.18);
      }
      * { box-sizing: border-box; font: 13px/1.45 system-ui, "Segoe UI", sans-serif; }
      [hidden] { display: none !important; }
      .gear {
        position: fixed;
        width: 34px; height: 34px;
        border-radius: 50%;
        background: var(--panel);
        border: 1px solid var(--border);
        box-shadow: 0 2px 10px var(--shadow);
        display: flex; align-items: center; justify-content: center;
        cursor: pointer;
        touch-action: none;
        transition: border-color .15s;
      }
      .gear:hover { border-color: var(--accent); }
      .gear svg { width: 20px; height: 20px; pointer-events: none; }
      .gear.off { opacity: .55; }
      .panel {
        position: fixed;
        width: 292px;
        max-height: calc(100vh - 20px);
        overflow-y: auto;
        background: var(--bg);
        color: var(--text);
        border: 1px solid var(--border);
        border-radius: 12px;
        box-shadow: 0 6px 28px var(--shadow);
        padding: 12px;
        user-select: none;
      }
      header { display: flex; align-items: center; gap: 8px; margin-bottom: 9px; }
      header .title { flex: 1; font-weight: 600; font-size: 13px; }
      header .close {
        cursor: pointer; color: var(--muted); padding: 0 4px;
        font-size: 15px; line-height: 1;
      }
      header .close:hover { color: var(--text); }
      .switch {
        position: relative; display: inline-block; flex: none;
        width: 34px; height: 19px;
        background: var(--panel2); border-radius: 10px;
        transition: background .15s;
        cursor: pointer;
        outline: none;
      }
      .switch::after {
        content: ""; position: absolute; top: 3px; left: 3px;
        width: 13px; height: 13px; border-radius: 50%;
        background: var(--muted); transition: transform .15s, background .15s;
      }
      .switch.on { background: var(--accent); }
      .switch.on::after { transform: translateX(15px); background: #fff; }
      .switch:focus-visible { box-shadow: 0 0 0 2px color-mix(in srgb, var(--accent) 40%, transparent); }
      .status {
        display: flex; align-items: center; gap: 7px;
        padding: 6px 9px; background: var(--panel);
        border-radius: 8px; margin-bottom: 7px; min-height: 30px;
      }
      .dot { width: 8px; height: 8px; border-radius: 50%; background: var(--muted); flex: none; }
      .status.on .dot { background: var(--ok); }
      .status.warn .dot { background: var(--warn); }
      .status.warn { color: var(--warn-text); }
      .row {
        display: flex; align-items: center; justify-content: space-between; gap: 8px;
        padding: 5px 9px; background: var(--panel); border-radius: 8px; margin-bottom: 7px;
      }
      .host { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .prof-label { font-size: 12px; color: var(--muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .mini {
        background: var(--panel2); color: var(--text);
        border: 1px solid var(--border); border-radius: 7px;
        padding: 4px 9px; font: 12px/1.2 system-ui, sans-serif;
        cursor: pointer; outline: none; flex: none;
      }
      .mini:hover { border-color: var(--accent); }
      .mini:focus-visible { box-shadow: 0 0 0 2px color-mix(in srgb, var(--accent) 40%, transparent); }
      .lbl { display: block; font-size: 11px; color: var(--muted); margin: 0 0 4px 2px; }
      select, .txt {
        background: var(--panel); color: var(--text);
        border: 1px solid var(--panel2); border-radius: 8px; outline: none;
      }
      select {
        width: 100%; padding: 6px 8px; font: inherit;
      }
      select:focus, .txt:focus { border-color: var(--accent); }
      .section { margin-bottom: 8px; }
      .param { display: grid; grid-template-columns: 84px 1fr 58px; align-items: center; gap: 7px; margin-bottom: 6px; }
      .param label { color: var(--muted); font-size: 12px; }
      .param output { text-align: right; font-variant-numeric: tabular-nums; font-size: 12px; }
      input[type="range"] {
        -webkit-appearance: none; appearance: none;
        width: 100%; height: 4px; background: var(--panel2);
        border-radius: 2px; outline: none;
      }
      input[type="range"]::-webkit-slider-thumb {
        -webkit-appearance: none; appearance: none;
        width: 12px; height: 12px; border-radius: 50%;
        background: var(--accent); cursor: pointer; border: none;
      }
      input[type="range"]::-moz-range-thumb {
        width: 12px; height: 12px; border-radius: 50%;
        background: var(--accent); cursor: pointer; border: none;
      }
      .meter { margin: 9px 0 7px; }
      .meter-head {
        display: flex; justify-content: space-between;
        font-size: 11px; color: var(--muted); margin-bottom: 4px;
      }
      .meter-head output { font-variant-numeric: tabular-nums; color: var(--text); }
      .meter-track { height: 9px; background: var(--panel); border-radius: 5px; overflow: hidden; }
      .grbar {
        height: 100%; width: 0;
        background: linear-gradient(90deg, #35d07f, #e5b055, #e05555);
        transition: width .1s linear; border-radius: 5px;
      }
      .meterrow { display: grid; grid-template-columns: 30px 1fr 40px; align-items: center; gap: 7px; margin-bottom: 5px; }
      .mlbl { color: var(--muted); font-size: 11px; }
      .lvl { height: 5px; background: var(--panel); border-radius: 3px; overflow: hidden; }
      .lvlbar { height: 100%; width: 0; background: var(--accent); border-radius: 3px; }
      .meterrow output { font-variant-numeric: tabular-nums; font-size: 11px; color: var(--muted); text-align: right; }
      .clip { color: var(--bad); font-size: 11px; font-weight: 700; }
      .more { margin: 4px 0 8px; border-top: 1px solid var(--panel2); padding-top: 6px; }
      .more summary { cursor: pointer; color: var(--muted); font-size: 12px; outline: none; }
      .more[open] summary { margin-bottom: 8px; }
      .sub { color: var(--sub); font-size: 11px; }
      .profitem {
        display: flex; align-items: center; justify-content: space-between; gap: 8px;
        padding: 4px 8px; background: var(--panel); border-radius: 7px; margin-bottom: 5px; font-size: 12px;
      }
      .profitem .pname { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .profitem .ren, .profitem .del { cursor: pointer; color: var(--muted); flex: none; padding: 0 2px; }
      .profitem .ren:hover, .profitem .del:hover { color: var(--bad); }
      .txt {
        flex: 1; min-width: 0;
        border-radius: 7px;
        padding: 4px 8px; font: 12px/1.2 system-ui, sans-serif;
      }
      .ieprev, .diag {
        font-size: 11px; color: var(--muted); background: var(--panel);
        padding: 6px 8px; border-radius: 7px; margin-bottom: 6px;
        white-space: pre-wrap; word-break: break-word;
        font-variant-numeric: tabular-nums;
      }
      .hint { font-size: 11px; color: var(--muted); padding-top: 4px; }
      .disabled { opacity: .45; pointer-events: none; }
    `;

    const html = () => `
      <div class="gear" id="gear" title="${acT('appTitle')}">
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
          <span class="title">${acT('appTitle')}</span>
          <span class="switch" id="master" role="switch" aria-checked="true" tabindex="0" title="${acT('masterTitle')}"></span>
          <span class="close" id="close">×</span>
        </header>
        <div class="status" id="status">
          <span class="dot"></span><span id="statusText">…</span>
          <button class="mini" id="forceBtn" hidden title="${acT('forceTitle')}">${acT('forceBtn')}</button>
        </div>
        <div class="row" id="abRow">
          <span class="prof-label">${acT('abLabel')}</span>
          <button class="mini" id="abBtn">${acT('abA')}</button>
        </div>
        <div class="row" id="siteRow">
          <span class="host" id="siteHost">—</span>
          <span class="switch" id="siteOn" role="switch" aria-checked="true" tabindex="0" title="${acT('siteTitle')}"></span>
        </div>
        <div class="row" id="profRow">
          <span class="prof-label" id="profLabel">${acT('profileGlobal')}</span>
          <button class="mini" id="profBtn" title="${acT('profMakeTip')}">${acT('profMake')}</button>
        </div>
        <div class="section">
          <label class="lbl" for="preset">${acT('presetLbl')}</label>
          <select id="preset"></select>
        </div>
        <div id="sliders"></div>
        <div class="meter">
          <div class="meter-head"><span>${acT('meterGr')}</span><output id="grVal">0.0 ${acT('uDb')}</output></div>
          <div class="meter-track"><div class="grbar" id="grBar"></div></div>
        </div>
        <div class="meterrow"><span class="mlbl">IN</span><div class="lvl"><div class="lvlbar" id="inBar"></div></div><output id="inVal">−∞</output></div>
        <div class="meterrow"><span class="mlbl">OUT</span><div class="lvl"><div class="lvlbar" id="outBar"></div></div><output id="outVal">−∞</output><span class="clip" id="clip" hidden>${acT('clipLabel')}</span></div>
        <details class="more" id="more">
          <summary>${acT('more')}</summary>
          <div class="row">
            <span>${acT('limiterLbl')} <span class="sub">${acT('limiterSub')}</span></span>
            <span class="switch" id="limSw" role="switch" aria-checked="false" tabindex="0" title="${acT('limiterLbl')}"></span>
          </div>
          <div class="param" id="limCeilRow">
            <label for="p-ceiling">${acT('pCeiling')}</label>
            <input type="range" id="p-ceiling" min="-24" max="-0.1" step="0.1">
            <output id="o-ceiling"></output>
          </div>
          <div class="lbl" id="profListTitle" hidden>${acT('profListTitle')}</div>
          <div id="profList"></div>
          <div class="lbl" style="margin-top:8px">${acT('upTitle')}</div>
          <div class="row" style="margin-bottom:5px">
            <input id="upName" class="txt" placeholder="${acT('upPlaceholder')}">
            <button class="mini" id="upSave">${acT('upSave')}</button>
          </div>
          <div id="upList"></div>
          <div class="lbl" style="margin-top:8px">${acT('ieTitle')}</div>
          <div class="row" style="margin-bottom:5px">
            <button class="mini" id="ieExport">${acT('ieExport')}</button>
            <button class="mini" id="ieImportBtn">${acT('ieImport')}</button>
            <input type="file" id="ieFile" accept="application/json,.json" hidden>
          </div>
          <label class="lbl" style="margin:0 0 6px 2px"><input type="checkbox" id="ieProfiles" checked> ${acT('ieProfilesChk')}</label>
          <div id="iePreview" class="ieprev" hidden></div>
          <div class="row" id="ieActions" hidden>
            <button class="mini" id="ieReplace">${acT('ieReplace')}</button>
            <button class="mini" id="ieMerge">${acT('ieMerge')}</button>
          </div>
          <div class="lbl" style="margin-top:8px">${acT('diagTitle')}</div>
          <div id="diag" class="diag"></div>
          <button class="mini" id="diagCopy">${acT('diagCopy')}</button>
          <div class="lbl" style="margin-top:8px">${acT('langLbl')}</div>
          <select id="langSel" style="margin-bottom:6px">
            <option value="auto">${acT('langAuto')}</option>
            <option value="ru">Русский</option>
            <option value="en">English</option>
          </select>
          <div class="lbl">${acT('themeLbl')}</div>
          <select id="themeSel">
            <option value="dark">${acT('themeDark')}</option>
            <option value="light">${acT('themeLight')}</option>
            <option value="system">${acT('themeSystem')}</option>
          </select>
          <div class="hint" style="margin-top:8px">${acT('hint')}</div>
        </details>
      </div>
    `;

    const PARAMS = [
      ['threshold', 'pThreshold', -60, 0, 1],
      ['knee', 'pKnee', 0, 40, 1],
      ['ratio', 'pRatio', 1, 20, 0.5],
      ['attack', 'pAttack', 0, 1, 0.005],
      ['release', 'pRelease', 0.05, 1, 0.05],
      ['makeupGain', 'pMakeup', 0, 24, 1],
    ];

    const fmt = {
      threshold: v => `${Math.round(v)} ${acT('uDb')}`,
      knee: v => `${Math.round(v)}`,
      ratio: v => `${(+v).toFixed(1)}:1`,
      attack: v => `${Math.round(v * 1000)} ${acT('uMs')}`,
      release: v => `${Math.round(v * 1000)} ${acT('uMs')}`,
      makeupGain: v => `+${Math.round(v)} ${acT('uDb')}`,
      ceiling: v => `${(+v).toFixed(1)} ${acT('uDb')}`,
    };

    // Открытое состояние панели переживает пересборку (смена языка/темы)
    let reopenPanel = false;

    const buildPanel = () => {
      if (wrap) wrap.remove();
      wrap = document.createElement('div');
      wrap.dataset.theme = resolveTheme();
      root.appendChild(wrap);

      const style = document.createElement('style');
      style.textContent = CSS;
      wrap.appendChild(style);
      const body = document.createElement('div');
      body.innerHTML = html();
      wrap.appendChild(body);

      const $ = id => wrap.querySelector('#' + id);
      gear = $('gear');
      panel = $('panel');
      slidersBox = $('sliders');
      statusBox = $('status');
      statusText = $('statusText');
      grBar = $('grBar');
      grVal = $('grVal');
      inBar = $('inBar');
      inVal = $('inVal');
      outBar = $('outBar');
      outVal = $('outVal');
      clipEl = $('clip');
      master = $('master');
      siteRow = $('siteRow');
      siteHost = $('siteHost');
      siteOn = $('siteOn');
      profRow = $('profRow');
      profLabel = $('profLabel');
      profBtn = $('profBtn');
      presetSel = $('preset');
      limSw = $('limSw');
      limCeilRow = $('limCeilRow');
      limCeilInput = $('p-ceiling');
      limCeilOut = $('o-ceiling');
      profListTitle = $('profListTitle');
      profList = $('profList');
      forceBtn = $('forceBtn');
      abBtn = $('abBtn');
      upName = $('upName');
      upSave = $('upSave');
      upList = $('upList');
      ieExport = $('ieExport');
      ieImportBtn = $('ieImportBtn');
      ieFile = $('ieFile');
      ieProfiles = $('ieProfiles');
      iePreview = $('iePreview');
      ieActions = $('ieActions');
      ieReplace = $('ieReplace');
      ieMerge = $('ieMerge');
      diagBox = $('diag');
      diagCopy = $('diagCopy');
      more = $('more');
      langSel = $('langSel');
      themeSel = $('themeSel');

      bindAll();
      applyGearPos();
      renderAb();
      renderControls();
      if (reopenPanel) {
        panel.hidden = false;
        positionPanel();
        reopenPanel = false;
      }
    };

    /* --- элементы и хост: создаются один раз, контент пересобирается --- */

    let wrap = null;
    let gear, panel, slidersBox, statusBox, statusText, grBar, grVal, inBar, inVal, outBar, outVal, clipEl;
    let master, siteRow, siteHost, siteOn, profRow, profLabel, profBtn, presetSel;
    let limSw, limCeilRow, limCeilInput, limCeilOut, profListTitle, profList;
    let forceBtn, abBtn, upName, upSave, upList;
    let ieExport, ieImportBtn, ieFile, ieProfiles, iePreview, ieActions, ieReplace, ieMerge;
    let diagBox, diagCopy, more, langSel, themeSel;
    let sliderEls = {};
    let abBypass = false;

    const uiHost = document.createElement('div');
    uiHost.id = 'ac-everywhere-ui';
    uiHost.style.cssText = 'all: initial; position: fixed; z-index: 2147483647;';
    // не выпускать события панели на страницу: у некоторых сайтов в globals
    // висит preventDefault() на mousedown/click (защита от выделения/драга),
    // и тогда нативные тумблеры и слайдеры «умирают». Считаем всё сами.
    // Слушатели на хосте — переживают пересборку панели.
    for (const t of ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'click', 'dblclick', 'contextmenu', 'keydown', 'keyup']) {
      uiHost.addEventListener(t, e => e.stopPropagation());
    }
    const root = uiHost.attachShadow({ mode: 'open' });

    /* --- слои настроек: глобальный или профиль сайта (ТЗ §3 P1) --- */

    const profActive = () => !!(s.profiles && s.profiles[AC_HOST]);
    const layer = () => (profActive() ? s.profiles[AC_HOST] : s);

    /* --- рендеры --- */

    function renderStatus(st = acLastStatus) {
      let [key, cls] = ['noMedia', 'off'];
      if (!s.enabled) [key, cls] = ['off', 'off'];
      else if (st) {
        const d = st.stats || {};
        if (st.reason === 'block') [key, cls] = ['drmSkip', 'off'];
        else if (st.reason === 'ab') [key, cls] = ['abStatus', 'warn'];
        else if (st.reason === 'site') [key, cls] = ['offSite', 'off'];
        else if (st.reason === 'off') [key, cls] = ['off', 'off'];
        else if (d.conflicts) [key, cls] = ['conflict', 'warn'];
        else if (d.lateCors) [key, cls] = ['lateCors', 'warn'];
        else if (d.hooked && d.corsSkipped) [key, cls] = ['workingSome', 'warn'];
        else if (d.hooked) [key, cls] = ['working', 'on'];
        else if (d.corsSkipped) [key, cls] = ['corsOnly', 'warn'];
      }
      statusText.textContent =
        key === 'workingSome'
          ? acT('workingSome', { n: st.stats.hooked, s: st.stats.corsSkipped })
          : key === 'working'
            ? acT('working', { n: st.stats.hooked })
            : acT(key);
      statusBox.className = 'status ' + cls;
      forceBtn.hidden = !(st && st.reason === 'block');
    }

    function refreshPresetSelect() {
      const cur = presetSel.value;
      presetSel.innerHTML = `
        <option value="ffz">${acT('presetStandard')}</option>
        <option value="soft">${acT('presetSoft')}</option>
        <option value="hard">${acT('presetFirm')}</option>
        <option value="custom">${acT('presetCustom')}</option>`;
      const names = s.userPresets ? Object.keys(s.userPresets) : [];
      if (names.length) {
        const g = document.createElement('optgroup');
        g.label = acT('presetGroupMine');
        for (const n of names) {
          const o = document.createElement('option');
          o.value = 'user:' + n;
          o.textContent = n;
          g.appendChild(o);
        }
        presetSel.appendChild(g);
      }
      presetSel.value = s.preset;
      if (presetSel.value !== s.preset) presetSel.value = cur;
    }

    function renderControls() {
      renderMaster();
      refreshPresetSelect();
      presetSel.value = s.preset;
      siteHost.textContent = AC_HOST || '—';
      siteRow.hidden = !AC_HOST;
      profRow.hidden = !AC_HOST;
      renderSite();
      renderProf();
      renderLimiter();
      // слайдеры показывают ЭФФЕКТИВНЫЕ значения (что слышно с учётом профиля)
      const e = acEffectiveSettings();
      for (const [key] of PARAMS) {
        sliderEls[key].input.value = e[key];
        sliderEls[key].out.textContent = fmt[key](e[key]);
      }
      gear.classList.toggle('off', !s.enabled);
      const off = !s.enabled;
      siteRow.classList.toggle('disabled', off);
      profRow.classList.toggle('disabled', off);
      presetSel.closest('.section').classList.toggle('disabled', off);
      slidersBox.classList.toggle('disabled', off);
      renderStatus();
    }

    function renderProf() {
      const on = profActive();
      profLabel.textContent = on ? acT('profileOwn') : acT('profileGlobal');
      profBtn.textContent = on ? acT('profReset') : acT('profMake');
      profRow.classList.toggle('disabled', !s.enabled);
      renderProfList();
    }

    function renderProfList() {
      profList.innerHTML = '';
      const hosts = s.profiles ? Object.keys(s.profiles) : [];
      profListTitle.hidden = hosts.length === 0;
      for (const h of hosts) {
        const row = document.createElement('div');
        row.className = 'profitem';
        const pname = document.createElement('span');
        pname.className = 'pname';
        pname.textContent = h;
        const del = document.createElement('span');
        del.className = 'del';
        del.textContent = '×';
        del.title = acT('profDeleteTip');
        del.addEventListener('pointerdown', e => {
          e.preventDefault();
          e.stopPropagation();
          delete s.profiles[h];
          saveSettings();
          acApplySettings();
          renderProf();
        });
        row.append(pname, del);
        profList.appendChild(row);
      }
    }

    function renderLimiter() {
      const e = acEffectiveSettings();
      const on = !!(e.limiter && e.limiter.enabled);
      limSw.classList.toggle('on', on);
      limSw.setAttribute('aria-checked', String(on));
      limCeilRow.classList.toggle('disabled', !on);
      limCeilInput.value = e.limiter ? e.limiter.ceiling : -1;
      limCeilOut.textContent = fmt.ceiling(e.limiter ? e.limiter.ceiling : -1);
    }

    function renderUpList() {
      upList.innerHTML = '';
      const names = s.userPresets ? Object.keys(s.userPresets) : [];
      for (const n of names) {
        const row = document.createElement('div');
        row.className = 'profitem';
        const pname = document.createElement('span');
        pname.className = 'pname';
        pname.textContent = n;
        const ren = document.createElement('span');
        ren.className = 'ren';
        ren.textContent = '✎';
        ren.title = acT('upRenameTip');
        ren.addEventListener('pointerdown', e => {
          e.preventDefault();
          e.stopPropagation();
          const inp = document.createElement('input');
          inp.className = 'txt';
          inp.value = n;
          pname.replaceWith(inp);
          inp.focus();
          inp.select();
          const commit = () => {
            const nn = inp.value.trim();
            if (nn && nn !== n) {
              s.userPresets[nn] = s.userPresets[n];
              delete s.userPresets[n];
              if (s.preset === 'user:' + n) s.preset = 'user:' + nn;
              saveSettings();
              refreshPresetSelect();
            }
            renderUpList();
          };
          inp.addEventListener('keydown', ev => {
            if (ev.key === 'Enter') commit();
            if (ev.key === 'Escape') renderUpList();
          });
          inp.addEventListener('blur', commit);
        });
        const del = document.createElement('span');
        del.className = 'del';
        del.textContent = '×';
        del.title = acT('upDeleteTip');
        del.addEventListener('pointerdown', e => {
          e.preventDefault();
          e.stopPropagation();
          delete s.userPresets[n];
          if (s.preset === 'user:' + n) s.preset = 'custom';
          saveSettings();
          refreshPresetSelect();
          renderUpList();
        });
        row.append(pname, ren, del);
        upList.appendChild(row);
      }
    }

    function renderDiag() {
      const e = acEffectiveSettings();
      const inBl = AC_BLOCKLIST.some(h => AC_HOST === h || AC_HOST.endsWith('.' + h));
      const rows = [
        `${acT('diagVersion')}: ${AC_VERSION}`,
        `${acT('diagSite')}: ${AC_HOST}`,
        `${acT('diagEngine')}: ${acCtx ? acCtx.state : '—'}`,
        `${acT('diagAB')}: ${acAbBypass ? 'B' : 'A'}`,
        `${acT('diagProfile')}: ${profActive() ? acT('profileOwn') : acT('profileGlobal')}`,
        `${acT('limiterLbl')}: ${e.limiter && e.limiter.enabled ? acT('diagLimiterOn', { v: (+e.limiter.ceiling).toFixed(1) }) : acT('diagLimiterOff')}`,
        `${acT('diagMediaFound')}: ${acStats.total}`,
        `${acT('diagHooked')}: ${acStats.hooked}`,
        `${acT('diagSkipped')}: ${acStats.corsSkipped}`,
        `${acT('diagConflicts')}: ${acStats.conflicts}`,
        `${acT('diagLateCors')}: ${acStats.lateCors}`,
        inBl ? (acSiteBlocked() ? acT('diagDrmA') : acT('diagDrmB')) : acT('diagDrmN'),
      ];
      diagBox.textContent = rows.join('\n');
    }

    function renderAb() {
      abBtn.textContent = abBypass ? acT('abB') : acT('abA');
    }

    function renderMaster() {
      master.classList.toggle('on', s.enabled);
      master.setAttribute('aria-checked', String(s.enabled));
    }

    function renderSite() {
      const on = !acSiteDisabled();
      siteOn.classList.toggle('on', on);
      siteOn.setAttribute('aria-checked', String(on));
    }

    /* --- позиции и панель --- */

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

    function togglePanel() {
      panel.hidden = !panel.hidden;
      if (!panel.hidden) {
        renderControls();
        positionPanel();
      }
    }

    /* --- слушатели: attach-фаза каждой сборки --- */

    function bindSwitchCompat(el, flip) {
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

    function setSlider(key, value) {
      const L = layer();
      L[key] = value;
      if (!profActive() && s.preset !== 'custom') s.preset = 'custom';
      saveSettings();
      acApplySettings();
      const { input, out } = sliderEls[key];
      input.value = value;
      out.textContent = fmt[key](value);
    }

    function bindAll() {
      sliderEls = {};
      for (const [key, labelKey, min, max, step] of PARAMS) {
        const row = document.createElement('div');
        row.className = 'param';
        row.innerHTML = `<label for="p-${key}">${acT(labelKey)}</label>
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
        input.addEventListener('input', () => {
          if (dragging) return;
          setSlider(key, parseFloat(input.value));
        });
      }

      // мастер и сайт
      bindSwitchCompat(master, () => {
        s.enabled = !s.enabled;
        saveSettings();
        acApplySettings();
        renderMaster();
        renderProf();
      });
      bindSwitchCompat(siteOn, () => {
        const turnOff = !acSiteDisabled();
        const set = new Set(s.disabledSites);
        if (turnOff) set.add(AC_HOST);
        else set.delete(AC_HOST);
        s.disabledSites = [...set];
        saveSettings();
        acApplySettings();
        renderSite();
      });

      // A/B
      abBtn.addEventListener('pointerdown', e => {
        e.preventDefault();
        e.stopPropagation();
        abBypass = !abBypass;
        acSetAb(abBypass);
        renderAb();
      });

      // «Попробовать всё равно» (forceSites, ТЗ §3 P2)
      forceBtn.addEventListener('pointerdown', e => {
        e.preventDefault();
        e.stopPropagation();
        s.forceSites = s.forceSites || [];
        if (!s.forceSites.includes(AC_HOST)) s.forceSites.push(AC_HOST);
        saveSettings();
        acApplySettings();
      });

      // профиль сайта: явные действия
      profBtn.addEventListener('pointerdown', e => {
        e.preventDefault();
        e.stopPropagation();
        if (profActive()) {
          delete s.profiles[AC_HOST];
        } else {
          s.profiles = s.profiles || {};
          const eff = acEffectiveSettings();
          s.profiles[AC_HOST] = {
            threshold: eff.threshold,
            knee: eff.knee,
            ratio: eff.ratio,
            attack: eff.attack,
            release: eff.release,
            makeupGain: eff.makeupGain,
            limiter: { enabled: !!(eff.limiter && eff.limiter.enabled), ceiling: eff.limiter ? eff.limiter.ceiling : -1 },
          };
        }
        saveSettings();
        acApplySettings();
        renderProf();
        renderControls();
      });

      // пресеты (встроенные + «Мои»); профиль сайта перекрывает значения
      presetSel.addEventListener('change', () => {
        const v = presetSel.value;
        if (v.startsWith('user:')) {
          const name = v.slice(5);
          const p = s.userPresets && s.userPresets[name];
          if (p) {
            for (const k of Object.keys(AC_RANGES)) {
              if (p[k] !== undefined) s[k] = acClamp(p[k], AC_RANGES[k][0], AC_RANGES[k][1]);
            }
            s.preset = v;
          } else {
            s.preset = 'custom';
          }
        } else if (v !== 'custom') {
          Object.assign(s, AC_PRESETS[v]);
          s.preset = v;
        } else {
          s.preset = 'custom';
        }
        saveSettings();
        acApplySettings();
        renderControls();
      });

      // лимитер
      bindSwitchCompat(limSw, () => {
        const cur = acEffectiveSettings().limiter || { enabled: false, ceiling: -1 };
        layer().limiter = { enabled: !cur.enabled, ceiling: cur.ceiling };
        saveSettings();
        acApplySettings();
        renderLimiter();
      });
      {
        const fromX = clientX => {
          const r = limCeilInput.getBoundingClientRect();
          const frac = Math.max(0, Math.min(1, (clientX - r.left) / r.width));
          const raw = -24 + frac * 23.9;
          return parseFloat((Math.round(raw * 10) / 10).toFixed(1));
        };
        let dragging = false;
        const setCeiling = value => {
          const cur = acEffectiveSettings().limiter || { enabled: false, ceiling: -1 };
          layer().limiter = { enabled: cur.enabled, ceiling: value };
          saveSettings();
          acApplySettings();
          limCeilInput.value = value;
          limCeilOut.textContent = fmt.ceiling(value);
        };
        limCeilInput.addEventListener('pointerdown', e => {
          dragging = true;
          try {
            limCeilInput.setPointerCapture(e.pointerId);
          } catch {}
          e.preventDefault();
          setCeiling(fromX(e.clientX));
        });
        limCeilInput.addEventListener('pointermove', e => {
          if (dragging) setCeiling(fromX(e.clientX));
        });
        const stop = () => {
          dragging = false;
        };
        limCeilInput.addEventListener('pointerup', stop);
        limCeilInput.addEventListener('lostpointercapture', stop);
        limCeilInput.addEventListener('input', () => {
          if (dragging) return;
          setCeiling(parseFloat(limCeilInput.value));
        });
      }

      // мои пресеты: сохранение
      upSave.addEventListener('pointerdown', e => {
        e.preventDefault();
        e.stopPropagation();
        const name = upName.value.trim();
        if (!name) {
          upName.focus();
          return;
        }
        s.userPresets = s.userPresets || {};
        s.userPresets[name] = {
          threshold: s.threshold,
          knee: s.knee,
          ratio: s.ratio,
          attack: s.attack,
          release: s.release,
          makeupGain: s.makeupGain,
        };
        s.preset = 'user:' + name;
        upName.value = '';
        saveSettings();
        acApplySettings();
        refreshPresetSelect();
        renderControls();
        renderUpList();
      });

      // импорт/экспорт
      ieExport.addEventListener('pointerdown', e => {
        e.preventDefault();
        e.stopPropagation();
        const data = {
          app: 'audio-compressor-everywhere',
          schemaVersion: 2,
          exportedAt: new Date().toISOString(),
          settings: {
            enabled: s.enabled,
            preset: s.preset,
            threshold: s.threshold,
            knee: s.knee,
            ratio: s.ratio,
            attack: s.attack,
            release: s.release,
            makeupGain: s.makeupGain,
            limiter: s.limiter,
            disabledSites: s.disabledSites,
            forceSites: s.forceSites,
            userPresets: s.userPresets,
            profiles: ieProfiles.checked ? s.profiles : {},
          },
        };
        const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = `audio-compressor-settings-${new Date().toISOString().slice(0, 10)}.json`;
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 5000);
      });

      ieImportBtn.addEventListener('pointerdown', e => {
        e.preventDefault();
        e.stopPropagation();
        ieFile.click();
      });

      ieFile.addEventListener('change', async () => {
        const f = ieFile.files && ieFile.files[0];
        if (!f) return;
        let obj = null;
        try {
          obj = JSON.parse(await f.text());
        } catch {
          obj = null;
        }
        if (!obj || obj.schemaVersion !== 2 || !obj.settings || typeof obj.settings !== 'object') {
          iePreview.hidden = false;
          iePreview.textContent = acT('ieBadFormat');
          ieActions.hidden = true;
          ieFile.value = '';
          return;
        }
        const d = acNormalizeSettings(obj.settings);
        iePreview.hidden = false;
        iePreview.textContent = [
          acT('iePreviewHead'),
          `${d.enabled ? acT('ieEnabledOn') : acT('ieEnabledOff')} · ${acT('iePreset')}: ${d.preset}`,
          `${acT('pThreshold')} ${d.threshold} ${acT('uDb')} · ${acT('pKnee')} ${d.knee} · ${acT('pRatio')} ${d.ratio}:1 · ${acT('pAttack')} ${d.attack} ${acT('uMs')} · ${acT('pRelease')} ${d.release} ${acT('uMs')} · ${acT('pMakeup')} +${d.makeupGain} ${acT('uDb')}`,
          d.limiter.enabled ? acT('ieLimiterOn', { v: d.limiter.ceiling }) : acT('ieLimiterOff'),
          acT('ieCounts', { p: Object.keys(d.profiles).length, u: Object.keys(d.userPresets).length }),
          acT('ieBackupNote'),
        ].join('\n');
        ieActions.hidden = false;
        ieFile.value = '';
      });

      const ieBackup = () => {
        try {
          const raw = JSON.stringify(s);
          if (HAS_GM) GM_setValue('settingsBackup', raw);
          else localStorage.setItem('__acBackup', raw);
        } catch {}
      };
      const ieApply = merge => {
        const incoming = ieIncoming;
        if (!incoming) return;
        ieBackup();
        let merged;
        if (merge) {
          merged = acNormalizeSettings({
            ...s,
            enabled: incoming.enabled,
            preset: incoming.preset,
            threshold: incoming.threshold,
            knee: incoming.knee,
            ratio: incoming.ratio,
            attack: incoming.attack,
            release: incoming.release,
            makeupGain: incoming.makeupGain,
            limiter: incoming.limiter,
            disabledSites: [...new Set([...s.disabledSites, ...incoming.disabledSites])],
            forceSites: [...new Set([...s.forceSites, ...incoming.forceSites])],
            profiles: { ...s.profiles, ...incoming.profiles },
            userPresets: { ...s.userPresets, ...incoming.userPresets },
            uiPos: s.uiPos,
          });
        } else {
          merged = acNormalizeSettings({ ...incoming, uiPos: s.uiPos });
        }
        acSetSettings(merged);
        saveSettings();
        iePreview.hidden = true;
        ieActions.hidden = true;
        refreshPresetSelect();
        renderControls();
      };
      ieReplace.addEventListener('pointerdown', e => {
        e.preventDefault();
        e.stopPropagation();
        ieApply(false);
      });
      ieMerge.addEventListener('pointerdown', e => {
        e.preventDefault();
        e.stopPropagation();
        ieApply(true);
      });

      // диагностика
      diagCopy.addEventListener('pointerdown', e => {
        e.preventDefault();
        e.stopPropagation();
        const text = diagBox.textContent;
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(text).catch(() => {});
        } else {
          const ta = document.createElement('textarea');
          ta.value = text;
          document.body.appendChild(ta);
          ta.select();
          try {
            document.execCommand('copy');
          } catch {}
          ta.remove();
        }
        diagCopy.textContent = acT('diagCopied');
        setTimeout(() => {
          diagCopy.textContent = acT('diagCopy');
        }, 1200);
      });

      // язык и тема: пересборка с сохранением открытого состояния
      langSel.value = s.lang || 'auto';
      themeSel.value = s.theme || 'dark';
      langSel.addEventListener('change', () => {
        s.lang = langSel.value;
        saveSettings();
        acSetLang(s.lang);
        reopenPanel = !panel.hidden;
        buildPanel();
      });
      themeSel.addEventListener('change', () => {
        s.theme = themeSel.value;
        saveSettings();
        reopenPanel = !panel.hidden;
        buildPanel();
      });

      // закрытие панели (pointerdown: click глохнет на враждебных страницах)
      wrap.querySelector('#close').addEventListener('pointerdown', e => {
        e.preventDefault();
        e.stopPropagation();
        panel.hidden = true;
      });
      more.addEventListener('toggle', () => {
        if (more.open) {
          renderDiag();
          // панель выросла — вернуть её целиком в viewport (ТЗ §4.3)
          positionPanel();
        }
      });

      // шестерёнка: drag и клик через pointer-события
      gear.addEventListener('pointerdown', e => {
        gearDrag = { dx: e.clientX - gLeft(), dy: e.clientY - gTop() };
        gearMoved = false;
        try {
          gear.setPointerCapture(e.pointerId);
        } catch {}
        e.preventDefault();
      });
      gear.addEventListener('pointermove', e => {
        if (!gearDrag) return;
        const left = Math.max(0, Math.min((window.innerWidth || 1200) - 34, e.clientX - gearDrag.dx));
        const top = Math.max(0, Math.min((window.innerHeight || 800) - 34, e.clientY - gearDrag.dy));
        if (Math.abs(left - gLeft()) > 2 || Math.abs(top - gTop()) > 2) gearMoved = true;
        gear.style.left = `${left}px`;
        gear.style.top = `${top}px`;
        if (!panel.hidden) positionPanel();
      });
      const endGearDrag = () => {
        if (gearDrag && gearMoved) {
          s.uiPos = { left: gLeft(), top: gTop() };
          saveSettings();
        }
        gearDrag = null;
      };
      gear.addEventListener('pointerup', e => {
        endGearDrag();
        if (!gearMoved) {
          e.preventDefault();
          togglePanel();
        }
        gearMoved = false;
      });
      gear.addEventListener('lostpointercapture', () => {
        if (gearDrag) endGearDrag();
      });
      gear.addEventListener('keydown', e => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          e.stopPropagation();
          togglePanel();
        }
      });
    }

    let gearDrag = null;
    let gearMoved = false;
    let ieIncoming = null;

    // Esc закрывает панель — слушатель один на документ (не дублируется при пересборке)
    document.addEventListener('keydown', e => {
      if (e.key === 'Escape' && panel && !panel.hidden) panel.hidden = true;
    });

    W.__acTogglePanel = togglePanel;

    /* --- живые данные от двигателя (переприсваиваются при пересборке) --- */

    acOnStatus = st => {
      if (panel && !panel.hidden) renderStatus(st);
      if (gear) gear.classList.toggle('off', !s.enabled);
      if (more && more.open) renderDiag();
    };

    acOnMeter = m => {
      if (!panel || panel.hidden) return;
      const db = Math.max(-40, Math.min(0, m.reduction || 0));
      grBar.style.width = `${(Math.abs(db) / 40) * 100}%`;
      grVal.textContent = `${Math.abs(db).toFixed(1)} ${acT('uDb')}${m.active ? '' : acT('meterPaused')}`;
      for (const [bar, val, dbv] of [[inBar, inVal, m.in], [outBar, outVal, m.out]]) {
        const d = Math.max(-60, Math.min(0, dbv === undefined ? -60 : dbv));
        bar.style.width = `${((d + 60) / 60) * 100}%`;
        val.textContent = d <= -59.5 ? '−∞' : d.toFixed(1);
      }
      clipEl.hidden = !m.clip;
    };

    /* --- монтаж --- */

    const mountNow = () => {
      W.__acMountCalled = true;
      document.documentElement.appendChild(uiHost);
      buildPanel();
    };

    if (document.documentElement) {
      mountNow();
    } else {
      document.addEventListener('DOMContentLoaded', mountNow, { once: true });
    }

    /* Горячие клавиши (ТЗ §3 P2): опциональные локальные сочетания, без
     * перехвата ввода текста и системных клавиш; только в верхнем окне. */
    document.addEventListener(
      'keydown',
      e => {
        if (!e.altKey || !e.shiftKey || e.ctrlKey || e.metaKey) return;
        const t = e.target;
        if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName || ''))) return;
        if (e.code === 'KeyC') {
          e.preventDefault();
          s.enabled = !s.enabled;
          saveSettings();
          acApplySettings();
          if (typeof W.__acRenderControls === 'function') W.__acRenderControls();
        } else if (e.code === 'KeyP') {
          e.preventDefault();
          const names = ['ffz', 'soft', 'hard'];
          const i = names.indexOf(s.preset);
          const next = names[(i + 1 + names.length) % names.length] || 'ffz';
          Object.assign(s, AC_PRESETS[next]);
          s.preset = next;
          saveSettings();
          acApplySettings();
          if (typeof W.__acRenderControls === 'function') W.__acRenderControls();
        }
      },
      true,
    );

  };

  if (document.documentElement) {
    mountUi();
  } else {
    document.addEventListener('DOMContentLoaded', mountUi, { once: true });
  }
}
