/*
 * Audio Compressor Everywhere — попап: полный пульт.
 *
 * Настройки — прямо из storage.sync (значит, работают на любой странице).
 * Живые данные (статус/метр) — от релеев всех фреймов вкладки: попап пингует
 * вкладку, релеи начинают форвардить 'ac-live', попап агрегирует по фреймам.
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
  };

  const PRESETS = {
    ffz: { threshold: -50, knee: 40, ratio: 12, attack: 0, release: 0.25 },
    soft: { threshold: -35, knee: 30, ratio: 4, attack: 0.005, release: 0.3 },
    hard: { threshold: -55, knee: 40, ratio: 16, attack: 0, release: 0.15 },
  };

  const $ = sel => document.querySelector(sel);
  const els = {
    master: $('#master'),
    siteRow: $('#siteRow'),
    siteHost: $('#siteHost'),
    siteOn: $('#siteOn'),
    preset: $('#preset'),
    sliders: $('#sliders'),
    status: $('#status'),
    statusText: $('#statusText'),
    grBar: $('#grBar'),
    grVal: $('#grVal'),
  };

  let tab = null;
  let host = null;
  let settings = null;
  /** frameId → { meter, status } */
  const frames = new Map();
  let saveTimer = 0;

  const fmt = {
    threshold: v => `${Math.round(v)} дБ`,
    knee: v => `${Math.round(v)}`,
    ratio: v => `${(+v).toFixed(1)}:1`,
    attack: v => `${Math.round(v * 1000)} мс`,
    release: v => `${Math.round(v * 1000)} мс`,
    makeupGain: v => `+${Math.round(v)} дБ`,
  };

  const save = patch => api.storage.sync.set(patch);

  /* --- рендер --- */

  function renderControls() {
    els.master.checked = settings.enabled;
    els.preset.value = settings.preset;

    if (host) {
      els.siteRow.hidden = false;
      els.siteHost.textContent = host;
      els.siteOn.checked = !settings.disabledSites.includes(host);
    } else {
      els.siteRow.hidden = true;
    }

    for (const input of els.sliders.querySelectorAll('input')) {
      const key = input.dataset.key;
      input.value = settings[key];
      $(`#o-${key}`).textContent = fmt[key](settings[key]);
    }

    const off = !settings.enabled;
    els.siteRow.classList.toggle('disabled', off);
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
      const r = f.status.reason === 'ok'
        ? s.hooked > 0 ? 4 : s.conflicts ? 3 : s.corsSkipped ? 2 : 1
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
    let [text, cls] = ['Нет данных (перезагрузи страницу после установки)', 'off'];
    if (!settings.enabled) {
      [text, cls] = ['Выключен глобально', 'off'];
    } else {
      const st = bestFrame();
      if (st) {
        const s = st.stats || {};
        if (st.reason === 'block') [text, cls] = ['Сайт в списке исключений (DRM-плееры не жмутся)', 'off'];
        else if (st.reason === 'site') [text, cls] = ['Выключен на этом сайте', 'off'];
        else if (st.reason === 'off') [text, cls] = ['Выключен', 'off'];
        else if (s.conflicts) [text, cls] = ['Плеер уже занят сайтом или другим расширением', 'warn'];
        else if (s.lateCors) [text, cls] = ['Источник сменился на несовместимый — перезагрузи страницу', 'warn'];
        else if (s.hooked && s.corsSkipped) [text, cls] = [`Работает: ${s.hooked} плеер(ов); ${s.corsSkipped} пропущено без CORS`, 'warn'];
        else if (s.hooked) [text, cls] = [`Работает: ${s.hooked} плеер(ов)`, 'on'];
        else if (s.corsSkipped) [text, cls] = ['Здесь не получится: медиа с чужого домена без CORS', 'warn'];
        else if (st.reason === 'ok') [text, cls] = ['На странице нет медиа', 'off'];
      }
    }
    els.statusText.textContent = text;
    els.status.className = `status ${cls}`;
  }

  function renderMeter() {
    let db = 0;
    for (const f of frames.values()) {
      if (f.meter && f.meter.active) {
        db = Math.min(db, f.meter.reduction || 0); // сильнейшее подавление
      }
    }
    db = Math.max(-40, db);
    els.grBar.style.width = `${(Math.abs(db) / 40) * 100}%`;
    els.grVal.textContent = `${Math.abs(db).toFixed(1)} дБ`;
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
    save({ enabled: els.master.checked });
    settings.enabled = els.master.checked;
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

  els.preset.addEventListener('change', () => {
    const v = els.preset.value;
    if (v === 'custom') {
      save({ preset: 'custom' });
      return;
    }
    settings = { ...settings, preset: v, ...PRESETS[v] };
    save({ preset: v, ...PRESETS[v] });
    renderControls();
  });

  for (const input of els.sliders.querySelectorAll('input')) {
    input.addEventListener('input', () => {
      const key = input.dataset.key;
      const value = parseFloat(input.value);
      $(`#o-${key}`).textContent = fmt[key](value);
      if (els.preset.value !== 'custom') els.preset.value = 'custom';
      clearTimeout(saveTimer);
      saveTimer = setTimeout(() => {
        settings[key] = value;
        settings.preset = 'custom';
        save({ [key]: value, preset: 'custom' });
      }, 120);
    });
    input.addEventListener('change', () => {
      // финальное значение при отпускании — сразу, без дебаунса
      clearTimeout(saveTimer);
      const value = parseFloat(input.value);
      settings[input.dataset.key] = value;
      settings.preset = 'custom';
      save({ [input.dataset.key]: value, preset: 'custom' });
    });
  }

  /* --- старт --- */

  async function init() {
    const tabs = await api.tabs.query({ active: true, currentWindow: true });
    tab = tabs[0];
    try {
      host = new URL(tab.url).hostname;
    } catch {
      host = null;
    }

    settings = await api.storage.sync.get(DEFAULTS);
    renderControls();

    setInterval(ping, 800);
    ping();
    setInterval(renderMeter, 150);
  }

  init();
})();
