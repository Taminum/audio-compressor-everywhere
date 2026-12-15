/* Audio Compressor Everywhere — Chromium MV3 Options */
(() => {
  'use strict';

  const $ = sel => document.querySelector(sel);
  const els = {
    nav: $('#optNav'),
    langSel: $('#optLangSel'),
    themeSel: $('#optThemeSel'),
    presetSel: $('#optPreset'),
    sliders: $('#optSliders'),
    limSw: $('#optLimSw'),
    limRow: $('#optLimRow'),
    ceilSlider: $('#opt-ceiling'),
    ceilOut: $('#opt-o-ceiling'),
    userPresetsList: $('#userPresetsList'),
    newPresetForm: $('#newPresetForm'),
    newPresetName: $('#newPresetName'),
    presetErr: $('#presetErr'),
    profilesList: $('#profilesList'),
    exclList: $('#exclList'),
    exclInput: $('#exclInput'),
    exclAddBtn: $('#exclAddBtn'),
    exclResetBtn: $('#exclResetBtn'),
    exclErr: $('#exclErr'),
    diagPre: $('#diagPre'),
    copyDiagBtn: $('#optCopyDiagBtn'),
    expBtn: $('#expBackupBtn'),
    impBtn: $('#impBackupBtn'),
    impFile: $('#impFile'),
    backupTxt: $('#backupTxt'),
    impPreview: $('#impPreview'),
    impPreviewText: $('#impPreviewText'),
    impReplaceBtn: $('#impReplaceBtn'),
    impMergeBtn: $('#impMergeBtn'),
    impCancelBtn: $('#impCancelBtn'),
    backupMsg: $('#backupMsg'),
    resetBtn: $('#resetBtn'),
    resetConfirmBtn: $('#resetConfirmBtn'),
    resetCancelBtn: $('#resetCancelBtn'),
  };

  let state = crNormalizeState({});
  let swMeta = { activeCount: 0, offOpen: false };
  let activeNav = 'all';
  let pendingBackup = null;
  let mediaDarkQuery = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;

  function resolveTheme() {
    if (state.theme === 'light' || state.theme === 'dark') return state.theme;
    return mediaDarkQuery && !mediaDarkQuery.matches ? 'light' : 'dark';
  }

  function localizeAll() {
    acSetLang(state.lang);
    document.body.dataset.theme = resolveTheme();
    document.querySelectorAll('[data-i18n]').forEach(el => {
      const k = el.getAttribute('data-i18n');
      if (k) el.textContent = acT(k);
    });
    document.querySelectorAll('[data-i18n-placeholder]').forEach(el => {
      const k = el.getAttribute('data-i18n-placeholder');
      if (k) el.placeholder = acT(k);
    });
  }

  function fmtSlider(key, val) {
    val = Number(val);
    if (key === 'threshold' || key === 'knee' || key === 'ceiling') return `${val} ${acT('uDb')}`;
    if (key === 'ratio') return `${val}:1`;
    if (key === 'makeupGain') return `+${val} ${acT('uDb')}`;
    if (key === 'attack' || key === 'release') {
      return val < 0.1 ? `${Math.round(val * 1000)} ${acT('uMs')}` : `${val.toFixed(2)} ${acT('uS')}`;
    }
    return String(val);
  }

  async function save() {
    state = crNormalizeState(state);
    const resp = await chrome.runtime.sendMessage({ type: 'cr:saveSettings', settings: state }).catch(() => null);
    if (resp && resp.settings) state = crNormalizeState(resp.settings);
  }

  function buildDiag() {
    return crSanitizeDiag({
      version: chrome.runtime.getManifest().version,
      activeTabCaptured: false,
      abBypass: false,
      tabMuted: false,
      isExcludedSite: false,
      hasOwnProfile: Object.keys(state.profiles).length > 0,
      activeSessionsCount: swMeta.activeCount,
      offscreenOpen: swMeta.offOpen,
      ctxState: swMeta.offOpen ? 'active' : 'idle',
      preset: state.preset,
      limiterEnabled: !!(state.limiter && state.limiter.enabled),
      lastStopReason: '',
    });
  }

  function render() {
    localizeAll();
    document.querySelectorAll('.opt-sec').forEach(sec => {
      sec.hidden = activeNav !== 'all' && sec.dataset.sec !== activeNav;
    });
    els.nav.querySelectorAll('.nav-btn').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.nav === activeNav);
    });

    els.langSel.value = state.lang;
    els.themeSel.value = state.theme;

    els.presetSel.replaceChildren();
    for (const p of AC_PRESET_CATALOG) {
      const o = document.createElement('option');
      o.value = p.id;
      o.textContent = acT(p.nameKey);
      els.presetSel.append(o);
    }
    for (const name of Object.keys(state.userPresets)) {
      const o = document.createElement('option');
      o.value = `user:${name}`;
      o.textContent = name;
      els.presetSel.append(o);
    }
    const cust = document.createElement('option');
    cust.value = 'custom';
    cust.textContent = acT('presetCustom');
    els.presetSel.append(cust);
    els.presetSel.value = state.preset;

    els.sliders.querySelectorAll('input[data-key]').forEach(inp => {
      const k = inp.dataset.key;
      inp.value = String(state[k]);
      const out = $(`#opt-o-${k}`);
      if (out) out.textContent = fmtSlider(k, state[k]);
    });

    const limOn = !!(state.limiter && state.limiter.enabled);
    const limCeil = state.limiter ? state.limiter.ceiling : -1;
    els.limSw.checked = limOn;
    els.ceilSlider.value = String(limCeil);
    els.ceilSlider.disabled = !limOn;
    els.ceilOut.textContent = fmtSlider('ceiling', limCeil);
    els.limRow.classList.toggle('disabled', !limOn);

    // User presets
    els.userPresetsList.replaceChildren();
    const uNames = Object.keys(state.userPresets);
    if (!uNames.length) {
      const em = document.createElement('div');
      em.className = 'empty';
      em.textContent = acT('upEmpty');
      els.userPresetsList.append(em);
    } else {
      for (const name of uNames) {
        const row = document.createElement('div');
        row.className = 'site';
        const lbl = document.createElement('span');
        lbl.className = 'host';
        lbl.textContent = name;
        const applyBtn = document.createElement('button');
        applyBtn.type = 'button';
        applyBtn.className = 'mini';
        applyBtn.textContent = acT('upUse');
        applyBtn.addEventListener('click', async () => {
          const params = acGetPresetParams(`user:${name}`, state.userPresets);
          if (params) Object.assign(state, params, { preset: `user:${name}` });
          await save();
          render();
        });
        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'mini danger';
        delBtn.textContent = acT('upDel');
        delBtn.addEventListener('click', async () => {
          delete state.userPresets[name];
          if (state.preset === `user:${name}`) state.preset = 'custom';
          await save();
          render();
        });
        row.append(lbl, applyBtn, delBtn);
        els.userPresetsList.append(row);
      }
    }

    // Site profiles
    els.profilesList.replaceChildren();
    const profKeys = Object.keys(state.profiles || {});
    if (!profKeys.length) {
      const em = document.createElement('div');
      em.className = 'empty';
      em.textContent = acT('profGlobal');
      els.profilesList.append(em);
    } else {
      for (const pk of profKeys) {
        const row = document.createElement('div');
        row.className = 'site';
        const hEl = document.createElement('span');
        hEl.className = 'host';
        hEl.textContent = pk;
        const pBadge = document.createElement('span');
        pBadge.className = 'pill';
        pBadge.textContent = state.profiles[pk].preset || 'custom';
        const del = document.createElement('button');
        del.type = 'button';
        del.className = 'mini danger';
        del.textContent = '×';
        del.addEventListener('click', async () => {
          delete state.profiles[pk];
          await save();
          render();
        });
        row.append(hEl, pBadge, del);
        els.profilesList.append(row);
      }
    }

    // Excluded sites
    els.exclList.replaceChildren();
    const excls = crEffectiveExclusions(state);
    if (!excls.length) {
      const em = document.createElement('div');
      em.className = 'empty';
      em.textContent = acT('optExclEmpty');
      els.exclList.append(em);
    } else {
      for (const host of excls) {
        const row = document.createElement('div');
        row.className = 'site';
        const hEl = document.createElement('span');
        hEl.className = 'host';
        hEl.textContent = host;
        const rm = document.createElement('button');
        rm.type = 'button';
        rm.className = 'mini danger';
        rm.textContent = '×';
        rm.addEventListener('click', async () => {
          state.excludedSites = crEffectiveExclusions(state).filter(x => x !== host);
          await save();
          render();
        });
        row.append(hEl, rm);
        els.exclList.append(row);
      }
    }

    els.diagPre.textContent = JSON.stringify(buildDiag(), null, 2);

    if (pendingBackup && pendingBackup.ok) {
      els.impPreview.hidden = false;
      els.impPreviewText.textContent = `${acT('iePreviewHead')} ${acT('iePreset')}: ${pendingBackup.summary.preset}; ${acT('ieCounts', {
        p: pendingBackup.summary.profilesCount,
        u: pendingBackup.summary.userPresetsCount,
      })}`;
    } else {
      els.impPreview.hidden = true;
    }
  }

  async function init() {
    const resp = await chrome.runtime.sendMessage({ type: 'cr:getState', tabId: null }).catch(() => null);
    if (resp && resp.ok) {
      state = crNormalizeState(resp.settings);
      swMeta = { activeCount: Number(resp.activeCount || 0), offOpen: !!resp.offOpen };
    }
    render();
  }

  els.nav.addEventListener('click', ev => {
    const btn = ev.target.closest('.nav-btn');
    if (!btn) return;
    activeNav = btn.dataset.nav || 'all';
    render();
  });

  els.langSel.addEventListener('change', async () => { state.lang = els.langSel.value; await save(); render(); });
  els.themeSel.addEventListener('change', async () => { state.theme = els.themeSel.value; await save(); render(); });

  els.presetSel.addEventListener('change', async () => {
    const id = els.presetSel.value;
    if (id === 'custom') return;
    const p = acGetPresetParams(id, state.userPresets);
    if (p) Object.assign(state, p, { preset: id });
    await save();
    render();
  });

  els.sliders.addEventListener('input', async ev => {
    const inp = ev.target;
    if (!inp || !inp.dataset || !inp.dataset.key) return;
    const k = inp.dataset.key;
    const [mn, mx] = AC_RANGES[k];
    state[k] = acClamp(inp.value, mn, mx);
    state.preset = 'custom';
    const out = $(`#opt-o-${k}`);
    if (out) out.textContent = fmtSlider(k, state[k]);
    await save();
    els.presetSel.value = 'custom';
  });

  els.limSw.addEventListener('change', async () => {
    state.limiter = { enabled: !!els.limSw.checked, ceiling: state.limiter ? state.limiter.ceiling : -1 };
    state.preset = 'custom';
    await save();
    render();
  });

  els.ceilSlider.addEventListener('input', async () => {
    const v = acClamp(els.ceilSlider.value, AC_LIMITER_RANGES.ceiling[0], AC_LIMITER_RANGES.ceiling[1]);
    state.limiter = { enabled: true, ceiling: v };
    state.preset = 'custom';
    els.ceilOut.textContent = fmtSlider('ceiling', v);
    await save();
    els.presetSel.value = 'custom';
  });

  els.newPresetForm.addEventListener('submit', async ev => {
    ev.preventDefault();
    const v = acValidateUserPresetName(els.newPresetName.value, state.userPresets, null);
    if (!v.ok) {
      els.presetErr.hidden = false;
      els.presetErr.textContent = acT(v.reason || 'presetErrEmpty');
      return;
    }
    els.presetErr.hidden = true;
    state.userPresets[v.name] = acClonePresetParams(state);
    state.preset = `user:${v.name}`;
    els.newPresetName.value = '';
    await save();
    render();
  });

  els.exclAddBtn.addEventListener('click', async () => {
    const raw = (els.exclInput.value || '').split(/[\s,;]+/).filter(Boolean);
    const added = [];
    const bad = [];
    for (const item of raw) {
      const h = AceSites.hostEntry(item);
      if (h) added.push(h);
      else bad.push(item);
    }
    if (!added.length || bad.length) {
      els.exclErr.hidden = false;
      els.exclErr.textContent = acT('optExclBad', { list: bad.join(', ') || els.exclInput.value });
      if (!added.length) return;
    } else {
      els.exclErr.hidden = true;
    }
    state.excludedSites = AceSites.cleanHosts([...crEffectiveExclusions(state), ...added]);
    els.exclInput.value = '';
    await save();
    render();
  });

  els.exclResetBtn.addEventListener('click', async () => {
    state.excludedSites = crDefaultExclusions();
    els.exclErr.hidden = true;
    await save();
    render();
  });

  els.copyDiagBtn.addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(JSON.stringify(buildDiag(), null, 2)); } catch {}
    els.copyDiagBtn.textContent = acT('diagCopied');
    setTimeout(() => { els.copyDiagBtn.textContent = acT('copyDiagBtn'); }, 1200);
  });

  els.expBtn.addEventListener('click', () => {
    const txt = crExportBackup(state, true);
    els.backupTxt.value = txt;
    try {
      const blob = new Blob([txt], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `ace-chromium-backup-${chrome.runtime.getManifest().version}.json`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch {}
  });

  function loadBackupText(txt) {
    const p = crParseBackup(txt);
    if (!p.ok) {
      pendingBackup = null;
      els.backupMsg.hidden = false;
      els.backupMsg.textContent = acT('ieBadFormat');
    } else {
      pendingBackup = p;
      els.backupMsg.hidden = true;
    }
    render();
  }

  els.impBtn.addEventListener('click', () => {
    if ((els.backupTxt.value || '').trim()) {
      loadBackupText(els.backupTxt.value);
    } else {
      els.impFile.click();
    }
  });

  els.impFile.addEventListener('change', async () => {
    const f = els.impFile.files && els.impFile.files[0];
    if (!f) return;
    const txt = await f.text();
    els.backupTxt.value = txt;
    loadBackupText(txt);
    els.impFile.value = '';
  });

  els.impReplaceBtn.addEventListener('click', async () => {
    if (!pendingBackup) return;
    state = crApplyBackup(state, pendingBackup, 'replace');
    pendingBackup = null;
    els.backupMsg.hidden = false;
    els.backupMsg.textContent = acT('ieDone', { mode: 'replace' });
    await save();
    render();
  });

  els.impMergeBtn.addEventListener('click', async () => {
    if (!pendingBackup) return;
    state = crApplyBackup(state, pendingBackup, 'merge');
    pendingBackup = null;
    els.backupMsg.hidden = false;
    els.backupMsg.textContent = acT('ieDone', { mode: 'merge' });
    await save();
    render();
  });

  els.impCancelBtn.addEventListener('click', () => {
    pendingBackup = null;
    render();
  });

  els.resetBtn.addEventListener('click', () => {
    els.resetConfirmBtn.hidden = false;
    els.resetCancelBtn.hidden = false;
  });

  els.resetCancelBtn.addEventListener('click', () => {
    els.resetConfirmBtn.hidden = true;
    els.resetCancelBtn.hidden = true;
  });

  els.resetConfirmBtn.addEventListener('click', async () => {
    state = crNormalizeState({});
    els.resetConfirmBtn.hidden = true;
    els.resetCancelBtn.hidden = true;
    await save();
    render();
  });

  init();
})();
