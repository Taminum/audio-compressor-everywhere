/*
 * Audio Compressor Everywhere — попап: полный пульт.
 *
 * Настройки — прямо из storage.sync (значит, работают на любой странице).
 * Живые данные (статус/метр) — от релеев всех фреймов вкладки: попап пингует
 * вкладку, релеи начинают форвардить 'ac-live', попап их агрегирует по фреймам.
 * i18n и темы — тот же словарь ядра (i18n.js собирается из src/core/i18n.js).
 * ?tabId=N — тестовый режим: управлять конкретной вкладкой (для скриншотов).
 */
(() => {
  'use strict';

  const api = globalThis.browser || globalThis.chrome;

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
    limiter: { enabled: false, ceiling: -1 },
    profiles: {},
    userPresets: {},
    forceSites: [],
    lang: 'auto',
    theme: 'dark',
    uiPos: null,
  };

  const PRESETS = {
    ffz: { threshold: -50, knee: 40, ratio: 12, attack: 0, release: 0.25 },
    soft: { threshold: -35, knee: 30, ratio: 4, attack: 0.005, release: 0.3 },
    hard: { threshold: -55, knee: 40, ratio: 16, attack: 0, release: 0.15 },
  };

  const RANGES = {
    threshold: [-60, 0],
    knee: [0, 40],
    ratio: [1, 20],
    attack: [0, 1],
    release: [0.05, 1],
    makeupGain: [0, 24],
  };

  const clamp = (v, mn, mx) => Math.min(mx, Math.max(mn, Number(v)));

  const $ = sel => document.querySelector(sel);
  const els = {
    master: $('#master'),
    siteRow: $('#siteRow'),
    siteHost: $('#siteHost'),
    siteOn: $('#siteOn'),
    profRow: $('#profRow'),
    profLabel: $('#profLabel'),
    profBtn: $('#profBtn'),
    abRow: $('#abRow'),
    abBtn: $('#abBtn'),
    forceBtn: $('#forceBtn'),
    preset: $('#preset'),
    sliders: $('#sliders'),
    status: $('#status'),
    statusText: $('#statusText'),
    grBar: $('#grBar'),
    grVal: $('#grVal'),
    inBar: $('#inBar'),
    inVal: $('#inVal'),
    outBar: $('#outBar'),
    outVal: $('#outVal'),
    clipEl: $('#clip'),
    limSw: $('#limSw'),
    limCeilRow: $('#limCeilRow'),
    limCeilInput: $('#p-ceiling'),
    limCeilOut: $('#o-ceiling'),
    langSel: $('#langSel'),
    themeSel: $('#themeSel'),
  };

  let tab = null;
  let host = null;
  let settings = null;
  /** frameId → { meter, status } */
  const frames = new Map();
  let saveTimer = 0;
  const initAt = Date.now();

  // встроенный показ ошибок старта: любой сбой виден прямо в попапе
  function showBootError(msg) {
    const el = document.querySelector('#statusText');
    if (el) {
      el.textContent = '⚠ ' + msg;
      document.querySelector('#status').className = 'status warn';
    }
  }
  window.addEventListener('error', e => showBootError(String(e.message || 'unknown error')));
  window.addEventListener('unhandledrejection', e => showBootError(String(e.reason && e.reason.message || e.reason || 'unhandled rejection')));

  /* --- i18n и тема --- */

  function applyTheme() {
    let t = settings.theme || 'dark';
    if (t === 'system')
      t = window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches
        ? 'light'
        : 'dark';
    document.body.dataset.theme = t;
  }

  function applyStaticI18n() {
    for (const el of document.querySelectorAll('[data-i18n]')) {
      el.textContent = acT(el.dataset.i18n);
    }
    for (const el of document.querySelectorAll('[data-i18n-title]')) {
      el.title = acT(el.dataset.i18nTitle);
    }
  }

  const fmt = {
    threshold: v => `${Math.round(v)} ${acT('uDb')}`,
    knee: v => `${Math.round(v)}`,
    ratio: v => `${(+v).toFixed(1)}:1`,
    attack: v => `${Math.round(v * 1000)} ${acT('uMs')}`,
    release: v => `${Math.round(v * 1000)} ${acT('uMs')}`,
    makeupGain: v => `+${Math.round(v)} ${acT('uDb')}`,
  };

  const save = patch => api.storage.sync.set(patch);

  /* --- слои настроек: глобальный или профиль сайта (ТЗ §3 P1) --- */

  const profActive = () => !!(settings.profiles && settings.profiles[host]);
  const layer = () => (profActive() ? settings.profiles[host] : settings);

  // возвращает объект для storage.set с учётом активного слоя
  function layerPatch(fields) {
    return profActive() ? { profiles: settings.profiles } : fields;
  }

  // локальная нормализация того, что пришло из storage (ядро делает то же на странице)
  function normalizeLocal(v) {
    settings = { ...DEFAULTS, ...(v && typeof v === 'object' ? v : {}) };
    settings.limiter =
      settings.limiter && typeof settings.limiter === 'object'
        ? { enabled: settings.limiter.enabled === true, ceiling: clamp(settings.limiter.ceiling ?? -1, -24, -0.1) }
        : { enabled: false, ceiling: -1 };
    settings.profiles =
      settings.profiles && typeof settings.profiles === 'object' && !Array.isArray(settings.profiles)
        ? settings.profiles
        : {};
    settings.userPresets =
      settings.userPresets && typeof settings.userPresets === 'object' && !Array.isArray(settings.userPresets)
        ? settings.userPresets
        : {};
    settings.disabledSites = Array.isArray(settings.disabledSites) ? settings.disabledSites : [];
    settings.forceSites = Array.isArray(settings.forceSites) ? settings.forceSites : [];
  }

  const effective = () => {
    if (settings.profiles && settings.profiles[host]) {
      const p = settings.profiles[host];
      const out = { ...settings, limiter: { ...(settings.limiter || { enabled: false, ceiling: -1 }) } };
      for (const [k, [mn, mx]] of Object.entries(RANGES)) {
        if (p[k] !== undefined) out[k] = clamp(p[k], mn, mx);
      }
      if (p.limiter) {
        out.limiter = {
          enabled: p.limiter.enabled === true,
          ceiling: typeof p.limiter.ceiling === 'number' ? p.limiter.ceiling : out.limiter.ceiling,
        };
      }
      return out;
    }
    return settings;
  };

  /* --- рендер --- */

  const renderMaster = () => {
    els.master.checked = settings.enabled;
  };

  function renderControls() {
    renderMaster();
    renderAb();
    refreshPresetSelect();
    els.preset.value = settings.preset;

    if (host) {
      els.siteRow.hidden = false;
      els.profRow.hidden = false;
      els.abRow.hidden = false;
      els.siteHost.textContent = host;
      els.siteOn.checked = !settings.disabledSites.includes(host);
    } else {
      els.siteRow.hidden = true;
      els.profRow.hidden = true;
      els.abRow.hidden = true;
    }
    renderProf();
    renderLimiter();

    const e = effective();
    for (const input of els.sliders.querySelectorAll('input')) {
      const key = input.dataset.key;
      input.value = e[key];
      $(`#o-${key}`).textContent = fmt[key](e[key]);
    }

    const off = !settings.enabled;
    els.siteRow.classList.toggle('disabled', off);
    els.profRow.classList.toggle('disabled', off);
    els.abRow.classList.toggle('disabled', off);
    els.preset.closest('.section').classList.toggle('disabled', off);
    els.sliders.classList.toggle('disabled', off);
    renderStatus();
  }

  // самый «информативный» фрейм: с работающим компрессором; иначе с конфликтом;
  // иначе с пропусками; иначе какой есть
  function bestFrame() {
    let best = null;
    let rank = -1;
    for (const f of frames.values()) {
      if (!f.status) continue;
      const s = f.status.stats || {};
      const r =
        f.status.reason === 'ok'
          ? s.hooked > 0
            ? 4
            : s.conflicts
              ? 3
              : s.corsSkipped
                ? 2
                : 1
          : 0;
      if (r > rank) {
        rank = r;
        best = f.status;
      }
    }
    return best;
  }

  function renderStatus() {
    if (!settings) return;
    let [key, cls] = ['noData', 'off'];
    if (!settings.enabled) {
      [key, cls] = ['offGlobal', 'off'];
    } else {
      const st = bestFrame();
      if (st) {
        const s = st.stats || {};
        if (st.reason === 'block') [key, cls] = ['drmSkip', 'off'];
        else if (st.reason === 'ab') [key, cls] = ['abStatus', 'warn'];
        else if (st.reason === 'site') [key, cls] = ['offSite', 'off'];
        else if (st.reason === 'off') [key, cls] = ['off', 'off'];
        else if (s.conflicts) [key, cls] = ['conflict', 'warn'];
        else if (s.lateCors) [key, cls] = ['lateCors', 'warn'];
        else if (s.hooked && s.corsSkipped) [key, cls] = ['workingSome', 'warn'];
        else if (s.hooked) [key, cls] = ['working', 'on'];
        else if (s.corsSkipped) [key, cls] = ['corsOnly', 'warn'];
        else if (st.reason === 'ok') [key, cls] = ['noMedia', 'off'];
      } else if (host && Date.now() - initAt > 2500) {
        // ни один фрейм не ответил: чаще всего не выдано разрешение на данные сайтов
        [key, cls] = ['grantHint', 'warn'];
      }
    }
    els.statusText.textContent =
      key === 'workingSome'
        ? acT('workingSome', { n: bestFrame().stats.hooked, s: bestFrame().stats.corsSkipped })
        : key === 'working'
          ? acT('working', { n: bestFrame().stats.hooked })
          : acT(key);
    els.status.className = `status ${cls}`;
    const st = bestFrame();
    els.forceBtn.hidden = !(st && st.reason === 'block');
  }

  function renderMeter() {
    let gr = 0;
    let inDb = -60;
    let outDb = -60;
    let clip = false;
    for (const f of frames.values()) {
      const m = f.meter;
      if (!m) continue;
      if (m.active) {
        gr = Math.min(gr, m.reduction || 0);
        inDb = Math.max(inDb, m.in === undefined ? -60 : m.in);
        outDb = Math.max(outDb, m.out === undefined ? -60 : m.out);
      }
      clip = clip || !!m.clip;
    }
    const g = Math.max(-40, Math.min(0, gr));
    els.grBar.style.width = `${(Math.abs(g) / 40) * 100}%`;
    els.grVal.textContent = `${Math.abs(g).toFixed(1)} ${acT('uDb')}`;
    for (const [bar, val, dbv] of [[els.inBar, els.inVal, inDb], [els.outBar, els.outVal, outDb]]) {
      const d = Math.max(-60, Math.min(0, dbv));
      bar.style.width = `${((d + 60) / 60) * 100}%`;
      val.textContent = d <= -59.5 ? '−∞' : d.toFixed(1);
    }
    els.clipEl.hidden = !clip;
  }

  /* --- живые данные --- */

  function ping() {
    // всем фреймам вкладки; где релея нет — там просто промис не резолвится
    api.tabs.sendMessage(tab.id, { type: 'ac-ping' }).catch(() => {});
  }

  api.runtime.onMessage.addListener((msg, sender) => {
    if (!msg || msg.type !== 'ac-live' || !sender.tab || sender.tab.id !== tab.id) return;
    frames.set(sender.frameId ?? 0, msg);
    renderStatus();
    renderMeter();
  });

  /* --- события контролов --- */

  els.master.addEventListener('change', () => {
    settings.enabled = els.master.checked;
    save({ enabled: settings.enabled });
    renderControls();
  });

  els.siteOn.addEventListener('change', () => {
    if (!host) return;
    const set = new Set(settings.disabledSites);
    if (els.siteOn.checked) set.delete(host);
    else set.add(host);
    settings.disabledSites = [...set];
    save({ disabledSites: settings.disabledSites });
    renderStatus();
  });

  /* A/B: сессионный обход эффектов во всех фреймах вкладки */
  let abBypass = false;
  const renderAb = () => {
    els.abBtn.textContent = abBypass ? acT('abB') : acT('abA');
  };
  els.abBtn.addEventListener('click', () => {
    abBypass = !abBypass;
    api.tabs.sendMessage(tab.id, { type: 'ac-ab', value: abBypass }).catch(() => {});
    renderAb();
  });

  els.forceBtn.addEventListener('click', () => {
    if (!host) return;
    settings.forceSites = settings.forceSites || [];
    if (!settings.forceSites.includes(host)) settings.forceSites.push(host);
    save({ forceSites: settings.forceSites });
    renderStatus();
  });

  /* профиль сайта: переопределение и возврат — отдельные явные действия */
  els.profBtn.addEventListener('click', () => {
    if (!host) return;
    if (profActive()) {
      delete settings.profiles[host];
    } else {
      const e = effective();
      settings.profiles = settings.profiles || {};
      settings.profiles[host] = {
        threshold: e.threshold,
        knee: e.knee,
        ratio: e.ratio,
        attack: e.attack,
        release: e.release,
        makeupGain: e.makeupGain,
        limiter: { enabled: !!(e.limiter && e.limiter.enabled), ceiling: e.limiter ? e.limiter.ceiling : -1 },
      };
    }
    save({ profiles: settings.profiles });
    renderControls();
  });

  const renderProf = () => {
    const on = profActive();
    els.profLabel.textContent = on ? acT('profileOwn') : acT('profileGlobal');
    els.profBtn.textContent = on ? acT('profReset') : acT('profMake');
    els.profRow.classList.toggle('disabled', !settings.enabled);
  };

  const renderLimiter = () => {
    const e = effective();
    const on = !!(e.limiter && e.limiter.enabled);
    els.limSw.checked = on;
    els.limCeilRow.classList.toggle('disabled', !on);
    els.limCeilInput.value = e.limiter ? e.limiter.ceiling : -1;
    els.limCeilOut.textContent = `${(+els.limCeilInput.value).toFixed(1)} ${acT('uDb')}`;
  };

  els.limSw.addEventListener('change', () => {
    const e = effective();
    const L = layer();
    L.limiter = { enabled: els.limSw.checked, ceiling: e.limiter ? e.limiter.ceiling : -1 };
    save(layerPatch({ limiter: settings.limiter }));
    renderLimiter();
  });

  els.limCeilInput.addEventListener('input', () => {
    const value = clamp(parseFloat(els.limCeilInput.value), -24, -0.1);
    els.limCeilOut.textContent = `${value.toFixed(1)} ${acT('uDb')}`;
    const L = layer();
    L.limiter = { enabled: els.limSw.checked, ceiling: value };
    save(layerPatch({ limiter: settings.limiter }));
  });

  const refreshPresetSelect = () => {
    const cur = els.preset.value;
    els.preset.innerHTML = `
      <option value="ffz">${acT('presetStandard')}</option>
      <option value="soft">${acT('presetSoft')}</option>
      <option value="hard">${acT('presetFirm')}</option>
      <option value="custom">${acT('presetCustom')}</option>`;
    const names = settings.userPresets ? Object.keys(settings.userPresets) : [];
    if (names.length) {
      const g = document.createElement('optgroup');
      g.label = acT('presetGroupMine');
      for (const n of names) {
        const o = document.createElement('option');
        o.value = 'user:' + n;
        o.textContent = n;
        g.appendChild(o);
      }
      els.preset.appendChild(g);
    }
    els.preset.value = settings.preset;
    if (els.preset.value !== settings.preset) els.preset.value = cur;
  };

  els.preset.addEventListener('change', () => {
    const v = els.preset.value;
    if (v.startsWith('user:')) {
      const name = v.slice(5);
      const p = settings.userPresets && settings.userPresets[name];
      if (p) {
        for (const k of Object.keys(RANGES)) {
          if (p[k] !== undefined) settings[k] = clamp(p[k], RANGES[k][0], RANGES[k][1]);
        }
        settings.preset = v;
        save({ preset: v, threshold: settings.threshold, knee: settings.knee, ratio: settings.ratio, attack: settings.attack, release: settings.release, makeupGain: settings.makeupGain });
      } else {
        settings.preset = 'custom';
        save({ preset: 'custom' });
      }
      renderControls();
      return;
    }
    if (v === 'custom') {
      save({ preset: 'custom' });
      return;
    }
    settings = { ...settings, preset: v, ...PRESETS[v] };
    save({ preset: v, ...PRESETS[v] });
    renderControls();
  });

  /* язык и тема */
  els.langSel.addEventListener('change', () => {
    settings.lang = els.langSel.value;
    acSetLang(settings.lang);
    save({ lang: settings.lang });
    applyStaticI18n();
    renderAb();
    renderControls();
  });
  els.themeSel.addEventListener('change', () => {
    settings.theme = els.themeSel.value;
    save({ theme: settings.theme });
    applyTheme();
  });

  for (const input of els.sliders.querySelectorAll('input')) {
    input.addEventListener('input', () => {
      const key = input.dataset.key;
      const value = clamp(parseFloat(input.value), RANGES[key][0], RANGES[key][1]);
      $(`#o-${key}`).textContent = fmt[key](value);
      if (els.preset.value !== 'custom') els.preset.value = 'custom';
      const L = layer();
      L[key] = value;
      if (!profActive()) settings.preset = 'custom';
      clearTimeout(saveTimer);
      saveTimer = setTimeout(() => save(layerPatch({ [key]: value, preset: settings.preset })), 120);
    });
    input.addEventListener('change', () => {
      // финальное значение при отпускании — сразу, без дебаунса
      clearTimeout(saveTimer);
      const key = input.dataset.key;
      const value = clamp(parseFloat(input.value), RANGES[key][0], RANGES[key][1]);
      const L = layer();
      L[key] = value;
      if (!profActive()) settings.preset = 'custom';
      save(layerPatch({ [key]: value, preset: settings.preset }));
    });
  }

  function setDisabledUi(disabled) {
    els.siteRow.classList.toggle('disabled', disabled);
    els.profRow.classList.toggle('disabled', disabled);
    els.preset.closest('.section').classList.toggle('disabled', disabled);
    els.sliders.classList.toggle('disabled', disabled);
  }

  /* --- метр --- */

  function startMeter() {
    setInterval(ping, 800);
    ping();
    setInterval(renderMeter, 150);
  }

  /* --- старт --- */

  async function init() {
    settings = await api.storage.sync.get(DEFAULTS);
    normalizeLocal(settings);
    acSetLang(settings.lang);
    applyStaticI18n();
    applyTheme();
    els.langSel.value = settings.lang || 'auto';
    els.themeSel.value = settings.theme || 'dark';

    const qp = new URLSearchParams(location.search);
    const tabId = qp.get('tabId') !== null ? Number(qp.get('tabId')) : null;

    if (tabId != null && Number.isFinite(tabId)) {
      // тестовый режим: управлять указанной вкладкой (скриншоты/отладка)
      try {
        const t = await api.tabs.get(tabId);
        tab = { id: t.id };
        host = new URL(t.url).hostname;
      } catch {
        tab = { id: -1 };
        host = null;
      }
    } else {
      const tabs = await api.tabs.query({ active: true, currentWindow: true });
      tab = tabs[0];
      try {
        host = new URL(tab.url).hostname;
      } catch {
        host = null;
      }
    }

    renderControls();
    startMeter();
  }

  init().catch(e => showBootError(String(e && e.message || e)));
})();
