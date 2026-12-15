/* Audio Compressor Everywhere — Chromium MV3 Popup */
(() => {
  'use strict';

  const $ = sel => document.querySelector(sel);
  const els = {
    backendBadge: $('#backendBadge'),
    captureBtn: $('#captureBtn'),
    forceBtn: $('#forceBtn'),
    status: $('#status'),
    statusText: $('#statusText'),
    msgBox: $('#msgBox'),
    msgText: $('#msgText'),
    abRow: $('#abRow'),
    abBtn: $('#abBtn'),
    profRow: $('#profRow'),
    profLabel: $('#profLabel'),
    profBtn: $('#profBtn'),
    preset: $('#preset'),
    presetDesc: $('#presetDesc'),
    presetSaveToggleBtn: $('#presetSaveToggleBtn'),
    presetResetBtn: $('#presetResetBtn'),
    presetSaveForm: $('#presetSaveForm'),
    presetSaveInput: $('#presetSaveInput'),
    presetSaveCancelBtn: $('#presetSaveCancelBtn'),
    presetSaveErr: $('#presetSaveErr'),
    sliders: $('#sliders'),
    grBar: $('#grBar'),
    grVal: $('#grVal'),
    inBar: $('#inBar'),
    inVal: $('#inVal'),
    outBar: $('#outBar'),
    outVal: $('#outVal'),
    clip: $('#clip'),
    limSw: $('#limSw'),
    limCeilRow: $('#limCeilRow'),
    ceilingSlider: $('#p-ceiling'),
    ceilingOut: $('#o-ceiling'),
    langSel: $('#langSel'),
    themeSel: $('#themeSel'),
    copyDiagBtn: $('#copyDiagBtn'),
    optBtn: $('#optBtn'),
  };

  let curTab = null;
  let state = crNormalizeState({});
  let swState = { session: null, offOpen: false, offSnap: null, activeCount: 0, lastStopReason: '' };
  let uiErrMsg = '';
  let presetFormOpen = false;
  let presetFormErr = '';
  let diagCopied = false;
  let meterPort = null;
  let mediaDarkQuery = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;

  function resolveThemeName() {
    if (state.theme === 'light' || state.theme === 'dark') return state.theme;
    return mediaDarkQuery && !mediaDarkQuery.matches ? 'light' : 'dark';
  }

  function applyLocalization() {
    acSetLang(state.lang);
    document.body.dataset.theme = resolveThemeName();
    document.querySelectorAll('[data-i18n]').forEach(el => {
      const k = el.getAttribute('data-i18n');
      if (k) el.textContent = acT(k);
    });
    document.querySelectorAll('[data-i18n-title]').forEach(el => {
      const k = el.getAttribute('data-i18n-title');
      if (k) el.title = acT(k);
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

  function tabUrlNow() {
    if (curTab && typeof curTab.url === 'string' && curTab.url) return curTab.url;
    if (swState.session && swState.session.origin) return swState.session.origin + '/';
    return '';
  }

  function currentHostInfo() {
    return crInspectUrl(tabUrlNow());
  }

  function currentAccess() {
    const u = tabUrlNow();
    if (!u) return { allowed: false, reason: 'missing_url', origin: null, hostname: '', host: '' };
    return crEvaluateTabAccess(u, state, { force: false });
  }

  function activeTarget() {
    const info = currentHostInfo();
    const resolved = info.ok ? acResolveProfileEntry(state.profiles, info.host || info.hostname) : { profile: null, key: null };
    const eff = resolved.profile ? acApplyProfileOver({ ...state, enabled: true }, resolved.profile) : { ...state, enabled: true };
    return { info, resolved, eff };
  }

  function showNotice(txt) {
    uiErrMsg = txt || '';
    if (!uiErrMsg) {
      els.msgBox.hidden = true;
      els.msgText.textContent = '';
    } else {
      els.msgBox.hidden = false;
      els.msgText.textContent = uiErrMsg;
    }
  }

  function stopReasonText(reason) {
    if (!reason) return '';
    if (reason === 'need_gesture') return acT('crNeedGesture');
    if (reason === 'origin_revoked' || reason === 'origin_changed') return acT('crOriginStopped');
    if (reason === 'offscreen_reset') return acT('crOffscreenReset');
    if (reason === 'track_ended' || reason === 'ctx_closed' || reason === 'ctx_suspended' || reason === 'ctx_interrupted') return acT('crTrackEnded');
    if (reason === 'unsupported_url') return acT('crUnsupportedPage');
    if (reason === 'excluded') return acT('crExcludedStopped');
    return acT('crCaptureFailed');
  }

  function updateMeters(m) {
    if (!m) {
      els.grBar.style.width = '0%';
      els.grVal.textContent = `0.0 ${acT('uDb')}`;
      els.inBar.style.width = '0%';
      els.inVal.textContent = '−∞';
      els.outBar.style.width = '0%';
      els.outVal.textContent = '−∞';
      els.clip.hidden = true;
      return;
    }
    const red = Math.max(-40, Math.min(0, Number(m.reduction || 0)));
    els.grBar.style.width = `${(Math.abs(red) / 40) * 100}%`;
    els.grVal.textContent = `${Math.abs(red).toFixed(1)} ${acT('uDb')}`;
    for (const [bar, valEl, raw] of [[els.inBar, els.inVal, m.in], [els.outBar, els.outVal, m.out]]) {
      const d = Math.max(-60, Math.min(0, raw === undefined ? -60 : Number(raw)));
      bar.style.width = `${((d + 60) / 60) * 100}%`;
      valEl.textContent = d <= -59.5 ? '−∞' : d.toFixed(1);
    }
    els.clip.hidden = !m.clip;
  }

  function renderPresetOptions(eff) {
    els.preset.replaceChildren();
    const gBuiltin = document.createElement('optgroup');
    gBuiltin.label = acT('presetGroupBuiltin');
    for (const p of AC_PRESET_CATALOG) {
      const o = document.createElement('option');
      o.value = p.id;
      o.textContent = acT(p.nameKey);
      gBuiltin.append(o);
    }
    els.preset.append(gBuiltin);

    const userNames = Object.keys(state.userPresets || {});
    if (userNames.length) {
      const gUser = document.createElement('optgroup');
      gUser.label = acT('presetGroupUser');
      for (const name of userNames) {
        const o = document.createElement('option');
        o.value = `user:${name}`;
        o.textContent = name;
        gUser.append(o);
      }
      els.preset.append(gUser);
    }

    const customOpt = document.createElement('option');
    customOpt.value = 'custom';
    customOpt.textContent = acT('presetCustom');
    els.preset.append(customOpt);

    els.preset.value = eff.preset || 'custom';
    const bMeta = acGetBuiltinPreset(eff.preset);
    if (bMeta) els.presetDesc.textContent = acT(bMeta.descKey);
    else if ((eff.preset || '').startsWith('user:')) els.presetDesc.textContent = acT('presetDescUser');
    else els.presetDesc.textContent = acT('presetDescCustom');
  }

  function render() {
    applyLocalization();
    const sess = swState.session;
    const access = currentAccess();
    const { info, resolved, eff } = activeTarget();

    els.captureBtn.disabled = false;
    els.forceBtn.hidden = true;

    if (sess) {
      els.captureBtn.textContent = acT('crStopBtn');
      els.captureBtn.classList.add('active');
      els.abRow.hidden = false;
      els.abBtn.textContent = acT(sess.abBypass ? 'abB' : 'abA');
      els.abBtn.className = sess.abBypass ? 'mini warn' : 'mini on';

      let stCls = 'ok';
      let stTxt = acT('crActiveStatus');
      if (sess.muted) {
        stCls = 'warn';
        stTxt = acT('crTabMuted');
      } else if (sess.abBypass) {
        stCls = 'warn';
        stTxt = acT('crAbStatus');
      }
      els.status.className = `status ${stCls}`;
      els.statusText.textContent = stTxt;
    } else {
      els.captureBtn.textContent = acT('crStartBtn');
      els.captureBtn.classList.remove('active');
      els.abRow.hidden = true;
      updateMeters(null);

      if (access.reason === 'excluded') {
        els.captureBtn.disabled = true;
        els.forceBtn.hidden = false;
        els.status.className = 'status warn';
        els.statusText.textContent = acT('excludedStatus');
      } else if (access.reason === 'unsupported_url') {
        els.captureBtn.disabled = true;
        els.status.className = 'status bad';
        els.statusText.textContent = acT('crUnsupportedPage');
      } else {
        els.status.className = 'status';
        els.statusText.textContent = acT('crReadyStatus');
      }
    }

    if (uiErrMsg) showNotice(uiErrMsg);
    else if (swState.lastStopReason && swState.lastStopReason !== 'user_stop' && swState.lastStopReason !== 'tab_closed' && !sess) {
      showNotice(stopReasonText(swState.lastStopReason));
    } else {
      showNotice('');
    }

    if (info.ok) {
      els.profRow.hidden = false;
      els.profLabel.textContent = acT(resolved.profile ? 'profileOwn' : 'profileGlobal');
      els.profBtn.textContent = acT(resolved.profile ? 'profReset' : 'profMake');
    } else {
      els.profRow.hidden = true;
    }

    renderPresetOptions(eff);

    els.sliders.querySelectorAll('input[data-key]').forEach(inp => {
      const k = inp.dataset.key;
      const v = eff[k];
      inp.value = String(v);
      const out = $(`#o-${k}`);
      if (out) out.textContent = fmtSlider(k, v);
    });

    const limOn = !!(eff.limiter && eff.limiter.enabled);
    const limCeil = eff.limiter ? eff.limiter.ceiling : -1;
    els.limSw.checked = limOn;
    els.ceilingSlider.value = String(limCeil);
    els.ceilingSlider.disabled = !limOn;
    els.ceilingOut.textContent = fmtSlider('ceiling', limCeil);
    els.limCeilRow.classList.toggle('disabled', !limOn);

    els.langSel.value = state.lang;
    els.themeSel.value = state.theme;

    els.presetSaveForm.hidden = !presetFormOpen;
    if (presetFormErr) {
      els.presetSaveErr.hidden = false;
      els.presetSaveErr.textContent = presetFormErr;
    } else {
      els.presetSaveErr.hidden = true;
    }

    if (sess && swState.offSnap) {
      updateMeters({
        in: swState.offSnap.inDb,
        out: swState.offSnap.outDb,
        reduction: sess.abBypass ? 0 : swState.offSnap.reduction,
        clip: swState.offSnap.outPeak >= 0.985,
      });
    }
  }

  async function saveState() {
    state = crNormalizeState(state);
    const resp = await chrome.runtime.sendMessage({ type: 'cr:saveSettings', settings: state }).catch(() => null);
    if (resp && resp.settings) state = crNormalizeState(resp.settings);
  }

  function mutateTarget(fn) {
    const { info, resolved, eff } = activeTarget();
    const nextVals = acClonePresetParams(eff);
    nextVals.preset = eff.preset;
    fn(nextVals);
    if (resolved.profile && resolved.key) {
      state.profiles[resolved.key] = { ...resolved.profile, ...nextVals };
    } else {
      Object.assign(state, nextVals);
    }
  }

  async function queryTargetTab() {
    const qs = new URLSearchParams(location.search);
    const explicitId = Number(qs.get('tabId'));
    if (Number.isInteger(explicitId) && explicitId > 0) {
      try {
        return await chrome.tabs.get(explicitId);
      } catch {}
    }
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    return tab || null;
  }

  function syncMeterPort() {
    const need = !!(swState.session && swState.offOpen && curTab && Number.isInteger(curTab.id));
    if (!need) {
      if (meterPort) {
        try { meterPort.disconnect(); } catch {}
        meterPort = null;
      }
      return;
    }
    if (!meterPort) {
      try {
        meterPort = chrome.runtime.connect({ name: 'cr-meter' });
        meterPort.onMessage.addListener(msg => {
          if (!msg || msg.type !== 'cr:meterTick') return;
          if (!swState.session || msg.tabId !== swState.session.tabId) return;
          updateMeters(msg);
        });
        meterPort.onDisconnect.addListener(() => {
          meterPort = null;
        });
      } catch {
        meterPort = null;
        return;
      }
    }
    try {
      meterPort.postMessage({ type: 'watch', tabId: swState.session.tabId });
    } catch {
      meterPort = null;
    }
  }

  async function refreshState() {
    const liveTab = await queryTargetTab();
    if (liveTab) curTab = liveTab;
    const tabId = curTab && Number.isInteger(curTab.id) ? curTab.id : null;
    const resp = await chrome.runtime.sendMessage({ type: 'cr:getState', tabId }).catch(() => null);
    if (resp && resp.ok) {
      state = crNormalizeState(resp.settings);
      swState = {
        session: resp.session || null,
        offOpen: !!resp.offOpen,
        offSnap: resp.offSnap || null,
        activeCount: Number(resp.activeCount || 0),
        lastStopReason: resp.lastStopReason || '',
      };
    }
    syncMeterPort();
    render();
    document.body.dataset.aceReady = '1';
  }

  function requestStreamIdSync(tabId) {
    return new Promise((resolve, reject) => {
      try {
        chrome.tabCapture.getMediaStreamId({ targetTabId: tabId }, id => {
          if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
          else if (!id) reject(new Error('empty_stream_id'));
          else resolve(id);
        });
      } catch (e) {
        reject(e);
      }
    });
  }

  async function handleStartCapture(force) {
    document.body.dataset.aceBusy = '1';
    uiErrMsg = '';
    try {
      if (!curTab || !Number.isInteger(curTab.id)) curTab = await queryTargetTab();
      if (!curTab || !Number.isInteger(curTab.id)) return;

      let streamId = '';
      try {
        streamId = await requestStreamIdSync(curTab.id);
      } catch (e) {
        const m = String(e && e.message ? e.message : e);
        uiErrMsg = /has not been invoked|activeTab/i.test(m) ? acT('crNeedGesture') : acT('crCaptureFailed');
        render();
        return;
      }

      const res = await chrome.runtime
        .sendMessage({
          type: 'cr:startCapture',
          tabId: curTab.id,
          streamId,
          url: curTab.url || '',
          muted: !!(curTab.mutedInfo && curTab.mutedInfo.muted),
          force: !!force,
        })
        .catch(() => null);

      if (!res || !res.ok) {
        uiErrMsg = stopReasonText(res && res.reason ? res.reason : 'capture_failed');
      }
      await refreshState();
    } finally {
      delete document.body.dataset.aceBusy;
    }
  }

  async function handleStopCapture() {
    document.body.dataset.aceBusy = '1';
    uiErrMsg = '';
    try {
      if (!curTab || !Number.isInteger(curTab.id)) return;
      await chrome.runtime.sendMessage({ type: 'cr:stopCapture', tabId: curTab.id, reason: 'user_stop' }).catch(() => {});
      await refreshState();
    } finally {
      delete document.body.dataset.aceBusy;
    }
  }

  els.captureBtn.addEventListener('click', () => {
    if (swState.session) handleStopCapture();
    else handleStartCapture(false);
  });

  els.forceBtn.addEventListener('click', () => handleStartCapture(true));

  els.abBtn.addEventListener('click', async () => {
    if (!swState.session) return;
    const next = !swState.session.abBypass;
    const res = await chrome.runtime.sendMessage({ type: 'cr:setAb', tabId: swState.session.tabId, abBypass: next }).catch(() => null);
    if (res && res.ok) {
      swState.session.abBypass = !!res.abBypass;
      render();
    }
  });

  els.profBtn.addEventListener('click', async () => {
    const { info, resolved, eff } = activeTarget();
    if (!info.ok || !resolved.hostname) return;
    if (resolved.profile) {
      delete state.profiles[resolved.key];
    } else {
      const snap = acClonePresetParams(eff);
      snap.preset = eff.preset;
      state.profiles[resolved.hostname] = snap;
    }
    await saveState();
    render();
  });

  els.preset.addEventListener('change', async () => {
    const id = els.preset.value;
    if (id === 'custom') return;
    const params = acGetPresetParams(id, state.userPresets);
    if (!params) return;
    mutateTarget(t => {
      Object.assign(t, params);
      t.preset = id;
    });
    await saveState();
    render();
  });

  els.presetResetBtn.addEventListener('click', async () => {
    const { eff } = activeTarget();
    const id = eff.preset && eff.preset !== 'custom' ? eff.preset : 'ffz';
    const params = acGetPresetParams(id, state.userPresets) || AC_PRESETS.ffz;
    mutateTarget(t => {
      Object.assign(t, params);
      t.preset = id;
    });
    await saveState();
    render();
  });

  els.presetSaveToggleBtn.addEventListener('click', () => {
    presetFormOpen = !presetFormOpen;
    presetFormErr = '';
    els.presetSaveInput.value = '';
    render();
    if (presetFormOpen) els.presetSaveInput.focus();
  });

  els.presetSaveCancelBtn.addEventListener('click', () => {
    presetFormOpen = false;
    presetFormErr = '';
    render();
  });

  els.presetSaveForm.addEventListener('submit', async ev => {
    ev.preventDefault();
    const v = acValidateUserPresetName(els.presetSaveInput.value, state.userPresets, null);
    if (!v.ok) {
      presetFormErr = acT(v.reason || 'presetErrEmpty');
      render();
      return;
    }
    const { eff } = activeTarget();
    state.userPresets[v.name] = acClonePresetParams(eff);
    mutateTarget(t => {
      t.preset = `user:${v.name}`;
    });
    presetFormOpen = false;
    presetFormErr = '';
    await saveState();
    render();
  });

  els.sliders.addEventListener('input', async ev => {
    const inp = ev.target;
    if (!inp || !inp.dataset || !inp.dataset.key) return;
    const k = inp.dataset.key;
    const [mn, mx] = AC_RANGES[k];
    const val = acClamp(inp.value, mn, mx);
    mutateTarget(t => {
      t[k] = val;
      t.preset = 'custom';
    });
    const out = $(`#o-${k}`);
    if (out) out.textContent = fmtSlider(k, val);
    await saveState();
    renderPresetOptions(activeTarget().eff);
  });

  els.limSw.addEventListener('change', async () => {
    const on = !!els.limSw.checked;
    mutateTarget(t => {
      t.limiter = { enabled: on, ceiling: t.limiter ? t.limiter.ceiling : -1 };
      t.preset = 'custom';
    });
    await saveState();
    render();
  });

  els.ceilingSlider.addEventListener('input', async () => {
    const val = acClamp(els.ceilingSlider.value, AC_LIMITER_RANGES.ceiling[0], AC_LIMITER_RANGES.ceiling[1]);
    mutateTarget(t => {
      t.limiter = { enabled: true, ceiling: val };
      t.preset = 'custom';
    });
    els.ceilingOut.textContent = fmtSlider('ceiling', val);
    await saveState();
    renderPresetOptions(activeTarget().eff);
  });

  els.langSel.addEventListener('change', async () => {
    state.lang = els.langSel.value;
    await saveState();
    render();
  });

  els.themeSel.addEventListener('change', async () => {
    state.theme = els.themeSel.value;
    await saveState();
    render();
  });

  els.copyDiagBtn.addEventListener('click', async () => {
    const sess = swState.session;
    const access = currentAccess();
    const { resolved, eff } = activeTarget();
    const diag = crSanitizeDiag({
      version: chrome.runtime.getManifest().version,
      activeTabCaptured: !!sess,
      abBypass: !!(sess && sess.abBypass),
      tabMuted: !!(sess && sess.muted),
      isExcludedSite: access.reason === 'excluded',
      hasOwnProfile: !!resolved.profile,
      activeSessionsCount: swState.activeCount,
      offscreenOpen: swState.offOpen,
      ctxState: swState.offSnap ? swState.offSnap.ctxState : 'idle',
      preset: eff.preset,
      limiterEnabled: !!(eff.limiter && eff.limiter.enabled),
      lastStopReason: swState.lastStopReason,
    });
    try {
      await navigator.clipboard.writeText(JSON.stringify(diag, null, 2));
    } catch {}
    diagCopied = true;
    els.copyDiagBtn.textContent = acT('diagCopied');
    setTimeout(() => {
      diagCopied = false;
      els.copyDiagBtn.textContent = acT('copyDiagBtn');
    }, 1200);
  });

  els.optBtn.addEventListener('click', () => {
    chrome.runtime.openOptionsPage();
  });

  const closeMeterOnLeave = () => {
    if (meterPort) {
      try { meterPort.disconnect(); } catch {}
      meterPort = null;
    }
  };
  window.addEventListener('pagehide', closeMeterOnLeave);
  window.addEventListener('unload', closeMeterOnLeave);
  window.addEventListener('keydown', ev => {
    if (ev.key === 'Escape' && presetFormOpen) {
      presetFormOpen = false;
      presetFormErr = '';
      render();
    }
  });
  if (mediaDarkQuery && typeof mediaDarkQuery.addEventListener === 'function') {
    mediaDarkQuery.addEventListener('change', () => render());
  }

  refreshState();
})();
