/*
 * Audio Compressor Everywhere 2.3 — единая компактная страница настроек (uBlock-style).
 * Разделы: General, Audio, Presets, Allowed sites, Excluded sites, CORS rules,
 * Diagnostics, Advanced, Backup & Restore.
 * Постоянные CORS-правила хранятся в storage.local, временные — в storage.session;
 * единственным писателем согласий и правил является background.js.
 */
(() => {
  'use strict';

  const api = globalThis.browser || globalThis.chrome;
  const $ = s => document.querySelector(s);

  const PRESETS = AC_PRESETS;
  const RANGES = AC_RANGES;
  const SYNC_DEFAULTS = {
    enabled: true,
    allowedSites: [],
    mode: null,
    lastMode: 'allowlist',
    excludedSites: null,
    autoCorsGlobal: false,
    autoCorsSites: [],
    isoAudio: false,
    voiceDenoise: false,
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
    lang: 'auto',
    theme: 'dark',
  };

  let state = null;
  let activeNav = 'all';
  let pendingImport = null;

  const clamp = acClamp;

  function fmtParam(key, val) {
    const uDb = acT('uDb');
    const uMs = acT('uMs');
    switch (key) {
      case 'threshold': return `${Math.round(val)} ${uDb}`;
      case 'knee': return `${Math.round(val)} ${uDb}`;
      case 'ratio': return `${Number(val).toFixed(1)}:1`;
      case 'attack': return `${Math.round(val * 1000)} ${uMs}`;
      case 'release': return `${Math.round(val * 1000)} ${uMs}`;
      case 'makeupGain': return `+${Math.round(val)} ${uDb}`;
      case 'ceiling': return `${Number(val).toFixed(1)} ${uDb}`;
      default: return String(val);
    }
  }

  async function load() {
    const v = await api.storage.sync.get(SYNC_DEFAULTS);
    v.allowedSites = AceSites.clean(v.allowedSites);
    v.autoCorsGlobal = v.autoCorsGlobal === true;
    v.isoAudio = v.isoAudio === true;
    v.voiceDenoise = v.voiceDenoise === true;
    v.autoCorsSites = AceSites.clean(v.autoCorsSites);
    v.excludedSites =
      v.excludedSites === null || !Array.isArray(v.excludedSites)
        ? [...AceSites.DEFAULT_EXCLUSIONS]
        : AceSites.cleanHosts(v.excludedSites);
    v.profiles = v.profiles && typeof v.profiles === 'object' && !Array.isArray(v.profiles) ? v.profiles : {};
    v.userPresets = acNormalizeUserPresets(v.userPresets);
    v.limiter = v.limiter && typeof v.limiter === 'object'
      ? { enabled: v.limiter.enabled === true, ceiling: typeof v.limiter.ceiling === 'number' ? Math.min(-0.1, Math.max(-24, v.limiter.ceiling)) : -1 }
      : { enabled: false, ceiling: -1 };
    for (const [k, [mn, mx]] of Object.entries(RANGES)) v[k] = clamp(v[k] ?? SYNC_DEFAULTS[k], mn, mx);

    let mode =
      v.mode === 'allowlist' || v.mode === 'global' || v.mode === 'disabled'
        ? v.mode
        : v.enabled === false ? 'disabled' : 'allowlist';

    try {
      const br = await api.runtime.sendMessage({ type: 'ac-bridge-state' });
      v.corsBridgeRules = br && Array.isArray(br.corsBridgeRules) ? br.corsBridgeRules : [];
      v.permissions = br && br.permissions ? br.permissions : { hasAllUrls: false, hasWebReq: false, origins: [] };
    } catch {
      v.corsBridgeRules = [];
      v.permissions = { hasAllUrls: false, hasWebReq: false, origins: [] };
    }
    if (mode === 'global' && !v.permissions.hasAllUrls) mode = 'allowlist';
    v.mode = mode;
    v.lastMode = v.lastMode === 'global' ? 'global' : 'allowlist';
    state = v;
    return v;
  }

  function applyTheme(theme) {
    let t = theme || 'dark';
    if (t === 'system') {
      t = window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
    }
    document.body.dataset.theme = t;
  }

  function applyStaticI18n() {
    document.title = acT('optTitle');
    for (const el of document.querySelectorAll('[data-i18n]')) el.textContent = acT(el.dataset.i18n);
    for (const el of document.querySelectorAll('[data-i18n-placeholder]')) {
      el.placeholder = acT(el.dataset.i18nPlaceholder);
    }
    for (const el of document.querySelectorAll('[data-i18n-title]')) {
      el.title = acT(el.dataset.i18nTitle);
    }
    syncRuleEditorLabels();
  }

  function setNav(id) {
    activeNav = id || 'all';
    for (const b of document.querySelectorAll('#optNav .nav-btn')) {
      b.classList.toggle('active', b.dataset.nav === activeNav);
    }
    for (const sec of document.querySelectorAll('.opt-sec')) {
      sec.hidden = activeNav !== 'all' && sec.dataset.sec !== activeNav;
    }
    if (activeNav === 'diag') refreshDiagnostics();
  }

  function showErr(sel, msg) {
    const el = $(sel);
    el.textContent = msg || '';
    el.hidden = !msg;
  }

  function showOk(sel, msg) {
    const el = $(sel);
    el.textContent = msg || '';
    el.hidden = !msg;
  }

  const translateKey = key => (typeof acHasKey === 'function' && acHasKey(key) ? acT(key) : key);

  async function sendConsent(op, payload) {
    const r = await api.runtime.sendMessage({ type: 'ac-consent', op, payload });
    if (!r || !r.ok) {
      const err = new Error((r && (r.reason || r.error)) || 'consent failed');
      err.code = (r && r.error) || null;
      err.reason = (r && r.reason) || null;
      throw err;
    }
    return r;
  }

  function hasCachedPerms(req) {
    if (!state || !state.permissions) return false;
    const p = state.permissions;
    if (Array.isArray(req.permissions) && req.permissions.some(x => (x === 'webRequest' || x === 'webRequestBlocking') && !p.hasWebReq)) {
      return false;
    }
    if (Array.isArray(req.origins)) {
      if (p.hasAllUrls) return true;
      const set = new Set(p.origins || []);
      if (req.origins.some(o => !set.has(o))) return false;
    }
    return true;
  }

  function ensurePerms(req) {
    if (hasCachedPerms(req)) return Promise.resolve(true);
    return api.permissions.request(req);
  }

  /* --- Рендер списков --- */

  function renderOriginRows(containerSel, emptySel, origins, filterText, onRemove) {
    const q = String(filterText || '').trim().toLowerCase();
    const list = $(containerSel);
    list.textContent = '';
    const filtered = q ? origins.filter(o => o.toLowerCase().includes(q)) : origins;
    for (const o of filtered) {
      let scheme = '';
      try { scheme = new URL(o).protocol.replace(':', ''); } catch {}
      const host = AceSites.hostOf(o);
      const row = document.createElement('div');
      row.className = 'site';
      const label = document.createElement('span');
      label.className = 'host';
      const sc = document.createElement('span');
      sc.className = 'scheme';
      sc.textContent = scheme;
      label.append(sc, host);
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'mini';
      btn.textContent = acT('optRemove');
      btn.addEventListener('click', () => onRemove(o));
      row.append(label, btn);
      list.appendChild(row);
    }
    $(emptySel).hidden = origins.length > 0;
  }

  function renderExclRows(hosts, filterText) {
    const q = String(filterText || '').trim().toLowerCase();
    const list = $('#exclList');
    list.textContent = '';
    const filtered = q ? hosts.filter(h => h.toLowerCase().includes(q)) : hosts;
    for (const h of filtered) {
      const row = document.createElement('div');
      row.className = 'site';
      const label = document.createElement('span');
      label.className = 'host';
      label.textContent = h;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'mini';
      btn.textContent = acT('optRemove');
      btn.addEventListener('click', () => removeExcl(h));
      row.append(label, btn);
      list.appendChild(row);
    }
    $('#exclEmpty').hidden = hosts.length > 0;
  }

  function formatRuleTarget(r) {
    if (r.scope === 'collection') return `${AceSites.hostOf(r.cdn)}${r.pathPrefix}*`;
    try {
      const u = new URL(r.url);
      return u.host + u.pathname + u.search;
    } catch {
      return String(r.url || '');
    }
  }

  function renderBridgeRows(rules) {
    const list = $('#bridgeList');
    list.textContent = '';
    const missing = rules.filter(r => r.action === 'allow' && r.hasPerms === false);
    $('#grantAllRow').hidden = missing.length === 0;

    for (const r of rules) {
      const row = document.createElement('div');
      row.className = 'site';

      const label = document.createElement('span');
      label.className = 'host';
      label.textContent = `${AceSites.hostOf(r.page)} → ${formatRuleTarget(r)}`;
      label.title = r.url || `${r.cdn}${r.pathPrefix}`;

      const kindPill = document.createElement('span');
      kindPill.className = 'pill';
      kindPill.textContent = r.scope === 'collection'
        ? acT('bridgeBadgeCol')
        : r.persistence === 'local'
          ? acT('bridgeBadgeAlways')
          : acT('bridgeBadgeOnce');

      const stPill = document.createElement('span');
      if (r.action === 'block') {
        stPill.className = 'pill bad';
        stPill.textContent = acT('bridgeBadgeBlock');
      } else if (r.hasPerms === false) {
        stPill.className = 'pill warn';
        stPill.textContent = acT('bridgeBadgeNoPerm');
      } else {
        stPill.className = 'pill ok';
        stPill.textContent = acT('optRuleActAllow');
      }

      row.append(label, kindPill, stPill);

      if (r.action === 'allow' && r.hasPerms === false) {
        const gBtn = document.createElement('button');
        gBtn.type = 'button';
        gBtn.className = 'pill warn';
        gBtn.style.cursor = 'pointer';
        gBtn.textContent = acT('bridgeGrantBtn');
        gBtn.addEventListener('click', () => grantRulePerms([r]));
        row.appendChild(gBtn);
      }

      const canFlipToAllow = r.action === 'block' && (r.scope === 'collection' || r.persistence === 'session' || AceSites.isStablePublicExactUrl(r.url));
      if (r.action === 'allow' || canFlipToAllow) {
        const swBtn = document.createElement('button');
        swBtn.type = 'button';
        swBtn.className = 'pill';
        swBtn.style.cursor = 'pointer';
        const nextAct = r.action === 'block' ? 'allow' : 'block';
        swBtn.textContent = nextAct === 'block' ? acT('optRuleSwitchBlock') : acT('optRuleSwitchAllow');
        swBtn.addEventListener('click', () => switchRuleAction(r, nextAct));
        row.appendChild(swBtn);
      }

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'mini';
      delBtn.textContent = acT('optRemove');
      delBtn.addEventListener('click', () => removeBridge(r));
      row.appendChild(delBtn);

      list.appendChild(row);
    }
    $('#bridgeEmpty').hidden = rules.length > 0;
  }

  function renderAudioAndPresets(v) {
    for (const k of Object.keys(RANGES)) {
      const inp = $(`#opt-${k}`);
      const out = $(`#opt-o-${k}`);
      if (inp && out) {
        inp.value = String(v[k]);
        out.value = fmtParam(k, v[k]);
      }
    }
    $('#optLimSw').checked = !!(v.limiter && v.limiter.enabled);
    const ceil = v.limiter ? v.limiter.ceiling : -1;
    $('#opt-ceiling').value = String(ceil);
    $('#opt-o-ceiling').value = fmtParam('ceiling', ceil);
    $('#optLimCeilRow').classList.toggle('disabled', !$('#optLimSw').checked);
    const denSw = $('#optDenoiseSw');
    if (denSw) denSw.checked = v.voiceDenoise === true;

    const sel = $('#optPresetSel');
    sel.textContent = '';
    const gBuiltin = document.createElement('optgroup');
    gBuiltin.label = acT('presetGroupBuiltin');
    for (const p of AC_PRESET_CATALOG) {
      const o = document.createElement('option');
      o.value = p.id;
      o.textContent = acT(p.nameKey);
      gBuiltin.appendChild(o);
    }
    sel.appendChild(gBuiltin);
    const oCustom = document.createElement('option');
    oCustom.value = 'custom';
    oCustom.textContent = acT('presetCustom');
    sel.appendChild(oCustom);

    const uNames = Object.keys(v.userPresets || {}).sort();
    if (uNames.length) {
      const grp = document.createElement('optgroup');
      grp.label = acT('presetGroupMine');
      for (const n of uNames) {
        const o = document.createElement('option');
        o.value = `user:${n}`;
        o.textContent = n;
        grp.appendChild(o);
      }
      sel.appendChild(grp);
    }
    let activePreset = typeof v.preset === 'string' && acIsValidPresetId(v.preset, v.userPresets) ? v.preset : 'custom';
    if (activePreset !== 'custom') {
      const refParams = acGetPresetParams(activePreset, v.userPresets);
      if (!refParams || !acParamsMatchPreset(v, refParams)) activePreset = 'custom';
    }
    sel.value = [...sel.options].some(o => o.value === activePreset) ? activePreset : 'custom';

    const descEl = $('#optPresetDesc');
    if (descEl) {
      const bp = acGetBuiltinPreset(sel.value);
      descEl.textContent = bp ? acT(bp.descKey) : sel.value.startsWith('user:') ? acT('presetDescUser') : acT('presetDescCustom');
    }

    const biList = $('#builtinPresetList');
    if (biList) {
      biList.textContent = '';
      for (const p of AC_PRESET_CATALOG) {
        const row = document.createElement('div');
        row.className = 'site';
        const lbl = document.createElement('span');
        lbl.className = 'host';
        const limTxt = p.params.limiter.enabled ? `, lim ${p.params.limiter.ceiling} dB` : '';
        lbl.textContent = `${acT(p.nameKey)} — ${acT(p.descKey)}`;
        lbl.title = `${p.params.threshold} dB / ${p.params.ratio}:1 / +${p.params.makeupGain} dB${limTxt}`;
        const applyBtn = document.createElement('button');
        applyBtn.type = 'button';
        applyBtn.className = 'mini';
        applyBtn.textContent = acT('presetApplyBtn');
        applyBtn.addEventListener('click', async () => {
          const params = acGetPresetParams(p.id);
          await api.storage.sync.set({ preset: p.id, ...params });
          render();
        });
        const copyBtn = document.createElement('button');
        copyBtn.type = 'button';
        copyBtn.className = 'mini';
        copyBtn.textContent = acT('presetCopyBtn');
        copyBtn.addEventListener('click', async () => {
          const baseName = acT(p.nameKey).split('·')[0].trim();
          let name = `${baseName} Copy`;
          let idx = 2;
          while (state.userPresets && Object.prototype.hasOwnProperty.call(state.userPresets, name)) {
            name = `${baseName} Copy ${idx++}`;
          }
          const next = { ...(state.userPresets || {}), [name]: acGetPresetParams(p.id) };
          await api.storage.sync.set({ userPresets: next, preset: `user:${name}`, ...acGetPresetParams(p.id) });
          render();
        });
        row.append(lbl, applyBtn, copyBtn);
        biList.appendChild(row);
      }
    }

    const upList = $('#userPresetList');
    upList.textContent = '';
    for (const n of uNames) {
      const row = document.createElement('div');
      row.className = 'site';
      const lbl = document.createElement('span');
      lbl.className = 'host';
      const up = v.userPresets[n];
      const limTag = up && up.limiter && up.limiter.enabled ? `, lim ${up.limiter.ceiling} dB` : '';
      lbl.textContent = n;
      lbl.title = up ? `${up.threshold} dB / ${up.ratio}:1 / +${up.makeupGain} dB${limTag}` : n;

      const applyBtn = document.createElement('button');
      applyBtn.type = 'button';
      applyBtn.className = 'mini';
      applyBtn.textContent = acT('presetApplyBtn');
      applyBtn.addEventListener('click', async () => {
        const params = acGetPresetParams(`user:${n}`, state.userPresets);
        if (params) await api.storage.sync.set({ preset: `user:${n}`, ...params });
        render();
      });

      const renBtn = document.createElement('button');
      renBtn.type = 'button';
      renBtn.className = 'mini';
      renBtn.textContent = acT('presetRenameBtn');
      renBtn.addEventListener('click', () => {
        row.textContent = '';
        const inp = document.createElement('input');
        inp.type = 'text';
        inp.maxLength = 40;
        inp.value = n;
        inp.style.flex = '1';
        const okBtn = document.createElement('button');
        okBtn.type = 'button';
        okBtn.className = 'mini';
        okBtn.textContent = acT('upSave');
        const cancelBtn = document.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.className = 'mini';
        cancelBtn.textContent = acT('presetCancelBtn');
        const doRename = async () => {
          const rawNext = inp.value;
          if (rawNext.trim() === n) { showErr('#upError', ''); render(); return; }
          const check = acValidateUserPresetName(rawNext, state.userPresets, n);
          if (!check.ok) {
            showErr('#upError', acT(check.reason));
            inp.focus();
            return;
          }
          showErr('#upError', '');
          const nextName = check.name;
          const next = { ...(state.userPresets || {}) };
          next[nextName] = next[n];
          delete next[n];
          const patch = { userPresets: next };
          if (state.preset === `user:${n}`) patch.preset = `user:${nextName}`;
          const nextProfs = { ...(state.profiles || {}) };
          let profChanged = false;
          for (const [h, pr] of Object.entries(nextProfs)) {
            if (pr && pr.preset === `user:${n}`) {
              nextProfs[h] = { ...pr, preset: `user:${nextName}` };
              profChanged = true;
            }
          }
          if (profChanged) patch.profiles = nextProfs;
          await api.storage.sync.set(patch);
          render();
        };
        okBtn.addEventListener('click', doRename);
        cancelBtn.addEventListener('click', () => { showErr('#upError', ''); render(); });
        inp.addEventListener('keydown', ev => {
          if (ev.key === 'Enter') { ev.preventDefault(); doRename(); }
          if (ev.key === 'Escape') { ev.preventDefault(); showErr('#upError', ''); render(); }
        });
        row.append(inp, okBtn, cancelBtn);
        inp.focus();
        inp.select();
      });

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'mini';
      btn.textContent = acT('optRemove');
      btn.addEventListener('click', async () => {
        showErr('#upError', '');
        const next = { ...(state.userPresets || {}) };
        delete next[n];
        const nextPreset = state.preset === `user:${n}` ? 'custom' : state.preset;
        const patch = { userPresets: next, preset: nextPreset };
        const nextProfs = { ...(state.profiles || {}) };
        let profChanged = false;
        for (const [h, pr] of Object.entries(nextProfs)) {
          if (pr && pr.preset === `user:${n}`) {
            // Переводим затронутый профиль в custom, сохраняя все его фактические DSP-параметры и limiter
            nextProfs[h] = { ...pr, preset: 'custom' };
            profChanged = true;
          }
        }
        if (profChanged) patch.profiles = nextProfs;
        await api.storage.sync.set(patch);
        render();
      });
      row.append(lbl, applyBtn, renBtn, btn);
      upList.appendChild(row);
    }

    const profList = $('#profileList');
    profList.textContent = '';
    for (const host of Object.keys(v.profiles || {}).sort()) {
      const row = document.createElement('div');
      row.className = 'site';
      const lbl = document.createElement('span');
      lbl.className = 'host';
      const p = v.profiles[host] || {};
      const validProfPreset = p.preset && acIsValidPresetId(p.preset, v.userPresets) ? p.preset : (p.preset ? 'custom' : null);
      const bp = validProfPreset ? acGetBuiltinPreset(validProfPreset) : null;
      const pName = bp
        ? acT(bp.nameKey).split('·')[0].trim()
        : (validProfPreset && validProfPreset.startsWith('user:') ? validProfPreset.slice(5) : (validProfPreset === 'custom' ? acT('presetCustom') : null));
      const tag = pName ? `${pName} · ` : '';
      const dnTag = typeof p.voiceDenoise === 'boolean'
        ? ` · ${acT(p.voiceDenoise ? 'denoiseProfileOn' : 'denoiseProfileOff')}`
        : '';
      lbl.textContent = `${host} (${tag}${p.threshold ?? v.threshold} dB, ${p.ratio ?? v.ratio}:1${dnTag})`;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'mini';
      btn.textContent = acT('optRemove');
      btn.addEventListener('click', async () => {
        const next = { ...(state.profiles || {}) };
        delete next[host];
        await api.storage.sync.set({ profiles: next });
        render();
      });
      row.append(lbl, btn);
      profList.appendChild(row);
    }
  }

  async function refreshDiagnostics() {
    const pre = $('#diagPre');
    if (!pre) return;
    const v = state || (await load());
    let tabs = [];
    try { tabs = await api.tabs.query({}); } catch {}
    const tabLines = [];
    for (const t of tabs.slice(0, 20)) {
      if (t.id == null || t.id < 0) continue;
      let u = t.url || '';
      try {
        const f = await api.webNavigation.getFrame({ tabId: t.id, frameId: 0 });
        if (f && f.url) u = f.url;
      } catch {}
      const o = AceSites.originOf(u);
      if (!o) continue;
      let ping = null;
      try { ping = await api.tabs.sendMessage(t.id, { type: 'ac-ping' }); } catch {}
      const st = ping && ping.ok
        ? `engine=${ping.engine ? 'up' : 'no'}, armed=${!!ping.armed}, excluded=${!!ping.excluded}, reason=${ping.reason || '-'}`
        : 'not-injected';
      tabLines.push(`  [${t.id}] ${AceSites.hostOf(o)} — ${st}`);
    }
    const perm = v.permissions || { hasAllUrls: false, hasWebReq: false, origins: [] };
    const lines = [
      `Version: ${api.runtime.getManifest().version}`,
      `Mode: ${v.mode} (last: ${v.lastMode}, enabled: ${v.enabled}, autoCompatGlobal: ${!!v.autoCorsGlobal}, isoAudio: ${!!v.isoAudio}, voiceDenoise: ${!!v.voiceDenoise})`,
      `Firefox permissions: allUrls=${!!perm.hasAllUrls}, webRequestBlocking=${!!perm.hasWebReq}, origins=${(perm.origins || []).length}`,
      `Rules: local=${v.corsBridgeRules.filter(r => r.persistence === 'local').length}, session=${v.corsBridgeRules.filter(r => r.persistence === 'session').length}, missingPerms=${v.corsBridgeRules.filter(r => r.action === 'allow' && r.hasPerms === false).length}`,
      `Lists: allowed=${v.allowedSites.length}, excluded=${v.excludedSites.length}, autoCors=${v.autoCorsSites.length}, profiles=${Object.keys(v.profiles).length}`,
      `Tabs:`,
      ...(tabLines.length ? tabLines : ['  (no http/https tabs)']),
    ];
    pre.textContent = lines.join('\n');
  }

  async function render() {
    const v = await load();
    for (const btn of document.querySelectorAll('#modeGroup .mode-btn')) {
      btn.classList.toggle('active', btn.dataset.mode === v.mode);
    }
    const gSw = $('#autoCorsGlobalSw');
    if (gSw) gSw.checked = !!v.autoCorsGlobal;
    const isoSw = $('#isoAudioSw');
    if (isoSw) isoSw.checked = !!(v.isoAudio && v.permissions && v.permissions.hasWebReq && v.permissions.hasAllUrls);
    $('#optLangSel').value = v.lang || 'auto';
    $('#optThemeSel').value = v.theme || 'dark';
    renderAudioAndPresets(v);
    renderOriginRows('#siteList', '#siteEmpty', v.allowedSites, $('#siteSearch').value, removeSite);
    renderExclRows(v.excludedSites, $('#exclSearch').value);
    renderOriginRows('#autoCorsList', '#autoCorsEmpty', v.autoCorsSites, '', removeAutoCors);
    renderBridgeRows(v.corsBridgeRules);
    applyTheme(v.theme);
    refreshDiagnostics();
  }

  /* --- Обработчики General / Audio / Presets / Lists --- */

  async function removeSite(origin) {
    try { await sendConsent('remove', origin); } catch (e) { showErr('#addError', String(e.message || e)); }
    render();
  }
  async function removeExcl(host) {
    try { await sendConsent('excludeRemove', host); } catch (e) { showErr('#exclError', String(e.message || e)); }
    render();
  }
  async function removeAutoCors(origin) {
    try { await sendConsent('autoCors', { origin, enabled: false }); } catch {}
    render();
  }
  async function removeBridge(rule) {
    try {
      await sendConsent('bridgeRemove', rule);
      $('#bridgeNotice').hidden = false;
    } catch (e) {
      showErr('#ruleError', String(e.message || e));
    }
    render();
  }

  async function grantRulePerms(rules) {
    showErr('#ruleError', '');
    const origins = [...new Set(rules.flatMap(r => [AceSites.patternFor(r.page), AceSites.patternFor(r.cdn)]))];
    if (!origins.length) return;
    try {
      const granted = await ensurePerms({ permissions: ['webRequest', 'webRequestBlocking'], origins });
      if (!granted) {
        showErr('#ruleError', acT('permDenied'));
        return;
      }
      if (rules[0]) await sendConsent('bridgeAdd', { ...rules[0] });
    } catch (e) {
      showErr('#ruleError', String(e.message || e));
    }
    render();
  }

  async function switchRuleAction(rule, nextAction) {
    showErr('#ruleError', '');
    try {
      if (nextAction === 'allow') {
        const granted = await ensurePerms({
          permissions: ['webRequest', 'webRequestBlocking'],
          origins: [AceSites.patternFor(rule.page), AceSites.patternFor(rule.cdn)],
        });
        if (!granted) {
          showErr('#ruleError', acT('permDenied'));
          return;
        }
      }
      await sendConsent('bridgeAdd', { ...rule, action: nextAction });
    } catch (e) {
      showErr('#ruleError', String(e.message || e));
    }
    render();
  }

  $('#optNav').addEventListener('click', e => {
    const b = e.target.closest('.nav-btn');
    if (b) setNav(b.dataset.nav);
  });

  $('#modeGroup').addEventListener('click', async e => {
    const btn = e.target.closest('.mode-btn');
    if (!btn) return;
    const target = btn.dataset.mode;
    showErr('#modeError', '');
    if (target === 'global') {
      try {
        const granted = await ensurePerms({ origins: ['*://*/*'] });
        if (!granted) {
          showErr('#modeError', acT('modeAllUrlsDenied'));
          return;
        }
      } catch (ex) {
        showErr('#modeError', String(ex.message || ex));
        return;
      }
    }
    try { await sendConsent('setMode', target); } catch (ex) { showErr('#modeError', String(ex.message || ex)); }
    render();
  });

  $('#autoCorsGlobalSw').addEventListener('change', async () => {
    try {
      await sendConsent('autoCorsGlobal', { enabled: $('#autoCorsGlobalSw').checked });
    } catch (ex) {
      showErr('#modeError', String(ex.message || ex));
    }
    render();
  });

  $('#isoAudioSw').addEventListener('change', async () => {
    const sw = $('#isoAudioSw');
    const want = sw.checked;
    showErr('#modeError', '');
    // Запрос optional permissions синхронно в user gesture ДО await
    const permPromise = want ? ensurePerms({ permissions: ['webRequest', 'webRequestBlocking'], origins: ['*://*/*'] }) : null;
    sw.disabled = true;
    try {
      if (permPromise) {
        const granted = await permPromise;
        if (!granted) {
          showErr('#modeError', acT('permDenied'));
          sw.checked = false;
          return;
        }
      }
      await sendConsent('isoAudio', { enabled: want });
    } catch (ex) {
      showErr('#modeError', translateKey(String((ex && (ex.code || ex.message)) || ex)));
    } finally {
      sw.disabled = false;
      render();
    }
  });

  $('#optLangSel').addEventListener('change', async () => {
    const lang = $('#optLangSel').value;
    await api.storage.sync.set({ lang });
    acSetLang(lang);
    applyStaticI18n();
    render();
  });

  $('#optThemeSel').addEventListener('change', async () => {
    const theme = $('#optThemeSel').value;
    await api.storage.sync.set({ theme });
    applyTheme(theme);
  });

  for (const k of Object.keys(RANGES)) {
    $(`#opt-${k}`).addEventListener('input', () => {
      const val = Number($(`#opt-${k}`).value);
      $(`#opt-o-${k}`).value = fmtParam(k, val);
    });
    $(`#opt-${k}`).addEventListener('change', async () => {
      const val = clamp($(`#opt-${k}`).value, RANGES[k][0], RANGES[k][1]);
      await api.storage.sync.set({ [k]: val, preset: 'custom' });
      render();
    });
  }

  $('#optLimSw').addEventListener('change', async () => {
    const nextLim = { ...(state.limiter || { ceiling: -1 }), enabled: $('#optLimSw').checked };
    await api.storage.sync.set({ limiter: nextLim, preset: 'custom' });
    render();
  });
  $('#opt-ceiling').addEventListener('input', () => {
    $('#opt-o-ceiling').value = fmtParam('ceiling', Number($('#opt-ceiling').value));
  });
  $('#opt-ceiling').addEventListener('change', async () => {
    const ceiling = clamp($('#opt-ceiling').value, -24, -0.1);
    const nextLim = { ...(state.limiter || { enabled: false }), ceiling };
    await api.storage.sync.set({ limiter: nextLim, preset: 'custom' });
    render();
  });

  if ($('#optDenoiseSw')) {
    $('#optDenoiseSw').addEventListener('change', async () => {
      await api.storage.sync.set({ voiceDenoise: $('#optDenoiseSw').checked });
      render();
    });
  }

  $('#optPresetSel').addEventListener('change', async () => {
    const val = $('#optPresetSel').value;
    if (val === 'custom') {
      await api.storage.sync.set({ preset: 'custom' });
    } else {
      const params = acGetPresetParams(val, state.userPresets);
      if (params) await api.storage.sync.set({ preset: val, ...params });
    }
    render();
  });

  $('#optRestoreBuiltinBtn').addEventListener('click', async () => {
    const params = acGetPresetParams('ffz');
    await api.storage.sync.set({ preset: 'ffz', ...params });
    render();
  });

  $('#upNameInput').addEventListener('input', () => showErr('#upError', ''));
  $('#upForm').addEventListener('submit', async e => {
    e.preventDefault();
    const check = acValidateUserPresetName($('#upNameInput').value, state.userPresets);
    if (!check.ok) {
      showErr('#upError', acT(check.reason));
      $('#upNameInput').focus();
      return;
    }
    showErr('#upError', '');
    const name = check.name;
    const p = acNormalizePresetParams(state, AC_PRESETS.ffz);
    const next = { ...(state.userPresets || {}), [name]: p };
    await api.storage.sync.set({ userPresets: next, preset: `user:${name}` });
    $('#upNameInput').value = '';
    render();
  });

  $('#siteSearch').addEventListener('input', () => {
    if (state) renderOriginRows('#siteList', '#siteEmpty', state.allowedSites, $('#siteSearch').value, removeSite);
  });
  $('#exclSearch').addEventListener('input', () => {
    if (state) renderExclRows(state.excludedSites, $('#exclSearch').value);
  });

  $('#addInput').addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      $('#addForm').requestSubmit();
    }
  });
  $('#addForm').addEventListener('submit', async e => {
    e.preventDefault();
    const input = $('#addInput');
    showErr('#addError', '');
    const { origins, invalid } = AceSites.parseBatchOrigins(input.value);
    if (!origins.length || invalid.length) {
      showErr('#addError', acT('optBadOrigin', { list: (invalid.length ? invalid : [input.value.trim()]).join(', ') }));
      return;
    }
    try {
      const granted = await ensurePerms({ origins: origins.map(AceSites.patternFor) });
      if (!granted) {
        showErr('#addError', acT('permDenied'));
        return;
      }
      await sendConsent(origins.length > 1 ? 'addBatch' : 'add', origins.length > 1 ? origins : origins[0]);
      input.value = '';
    } catch (ex) {
      showErr('#addError', String(ex.message || ex));
    }
    render();
  });

  $('#exclForm').addEventListener('submit', async e => {
    e.preventDefault();
    const input = $('#exclInput');
    showErr('#exclError', '');
    const tokens = String(input.value || '').split(/[\r\n,;\s]+/).map(s => s.trim()).filter(Boolean);
    const hosts = [];
    const bad = [];
    for (const t of tokens) {
      const h = AceSites.hostEntry(t);
      if (h) { if (!hosts.includes(h)) hosts.push(h); }
      else bad.push(t);
    }
    if (!hosts.length || bad.length) {
      showErr('#exclError', acT('optExclBad', { list: (bad.length ? bad : [input.value.trim()]).join(', ') }));
      return;
    }
    try {
      await sendConsent('excludeAdd', hosts);
      input.value = '';
    } catch (ex) {
      showErr('#exclError', String(ex.message || ex));
    }
    render();
  });

  $('#exclResetBtn').addEventListener('click', async () => {
    showErr('#exclError', '');
    try { await sendConsent('excludeReset', null); } catch (ex) { showErr('#exclError', String(ex.message || ex)); }
    render();
  });

  /* --- CORS rules editor --- */

  function syncRuleEditorLabels() {
    const scope = $('#ruleScopeSel').value;
    $('#ruleTargetIn').placeholder = scope === 'collection' ? acT('optRuleTargetColPh') : acT('optRuleTargetUrlPh');
    if (scope === 'collection') $('#rulePersSel').value = 'local';
    $('#rulePersSel').disabled = scope === 'collection';
  }
  $('#ruleScopeSel').addEventListener('change', syncRuleEditorLabels);

  $('#grantAllBtn').addEventListener('click', () => {
    if (!state) return;
    const missing = state.corsBridgeRules.filter(r => r.action === 'allow' && r.hasPerms === false);
    if (missing.length) grantRulePerms(missing);
  });

  $('#ruleEditorForm').addEventListener('submit', async e => {
    e.preventDefault();
    showErr('#ruleError', '');
    const page = AceSites.originOf($('#rulePageIn').value.trim()) || AceSites.fromUserInput($('#rulePageIn').value.trim());
    const cdn = AceSites.originOf($('#ruleCdnIn').value.trim()) || AceSites.fromUserInput($('#ruleCdnIn').value.trim());
    const scope = $('#ruleScopeSel').value;
    const action = $('#ruleActionSel').value;
    const persistence = scope === 'collection' ? 'local' : $('#rulePersSel').value;
    const rawTarget = $('#ruleTargetIn').value.trim();

    const candidate = {
      page,
      cdn,
      scope,
      action,
      persistence,
      url: scope === 'exact' ? rawTarget : undefined,
      pathPrefix: scope === 'collection' ? rawTarget : undefined,
    };
    const vres = AceSites.validateBridgeRule(candidate, state.excludedSites, persistence);
    if (!vres.ok) {
      showErr('#ruleError', translateKey(vres.reason));
      return;
    }
    const norm = vres.rule;
    try {
      if (norm.action === 'allow') {
        const granted = await ensurePerms({
          permissions: ['webRequest', 'webRequestBlocking'],
          origins: [AceSites.patternFor(norm.page), AceSites.patternFor(norm.cdn)],
        });
        if (!granted) {
          showErr('#ruleError', acT('permDenied'));
          return;
        }
      }
      await sendConsent('bridgeAdd', norm);
      $('#ruleTargetIn').value = '';
    } catch (ex) {
      showErr('#ruleError', translateKey(String((ex && (ex.reason || ex.code || ex.message)) || 'invalidBridgeRule')));
      return;
    }
    render();
  });

  /* --- Diagnostics --- */

  $('#diagRefreshBtn').addEventListener('click', refreshDiagnostics);
  $('#diagCopyBtn').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText($('#diagPre').textContent || '');
      const b = $('#diagCopyBtn');
      b.textContent = acT('diagCopied');
      setTimeout(() => { b.textContent = acT('diagCopy'); }, 1500);
    } catch {}
  });
  $('#diagCopyAnonBtn').addEventListener('click', async () => {
    try {
      const v = state || (await load());
      const perm = v.permissions || { hasAllUrls: false, hasWebReq: false, origins: [] };
      let activeTabDiag = null;
      try {
        const tabs = await api.tabs.query({ active: true, currentWindow: true });
        for (const t of tabs) {
          if (t && t.id >= 0) {
            const ping = await api.tabs.sendMessage(t.id, { type: 'ac-ping' }).catch(() => null);
            if (ping && ping.ok) {
              activeTabDiag = {
                engineUp: !!ping.engine,
                armed: !!ping.armed,
                excluded: !!ping.excluded,
                reason: ping.reason || null,
                diag: (ping.status && ping.status.diag) || null,
              };
              break;
            }
          }
        }
      } catch {}
      const payload = {
        version: api.runtime.getManifest().version,
        mode: v.mode,
        enabled: !!v.enabled,
        autoCompatGlobal: !!v.autoCorsGlobal,
        isoAudio: !!v.isoAudio,
        voiceDenoise: !!v.voiceDenoise,
        permissions: {
          allUrls: !!perm.hasAllUrls,
          webRequest: !!perm.hasWebReq,
          originsCount: (perm.origins || []).length,
        },
        counts: {
          allowed: (v.allowedSites || []).length,
          excluded: (v.excludedSites || []).length,
          autoCorsSites: (v.autoCorsSites || []).length,
          rulesLocal: (v.corsBridgeRules || []).filter(r => r.persistence === 'local').length,
          rulesSession: (v.corsBridgeRules || []).filter(r => r.persistence === 'session').length,
          rulesMissingPerms: (v.corsBridgeRules || []).filter(r => r.action === 'allow' && r.hasPerms === false).length,
        },
        activeTab: activeTabDiag,
      };
      await navigator.clipboard.writeText(JSON.stringify(payload, null, 2));
      const b = $('#diagCopyAnonBtn');
      b.textContent = acT('diagCopied');
      setTimeout(() => { b.textContent = acT('optDiagCopyAnon'); }, 1500);
    } catch {}
  });

  /* --- Backup & Restore / Export & Import rules / Reset --- */

  function downloadJson(filename, data) {
    const blob = new Blob([JSON.stringify(data, null, 2) + '\n'], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function buildSafeBackup(v, rulesOnly) {
    const safeRules = AceSites.cleanBridgeRules(
      (v.corsBridgeRules || []).filter(r => r.persistence === 'local'),
      v.excludedSites,
      'local',
    );
    if (rulesOnly) {
      return {
        schemaVersion: 3,
        kind: 'rules',
        exportedAt: new Date().toISOString(),
        corsPersistentRules: safeRules,
      };
    }
    const base = {
      schemaVersion: 3,
      kind: 'backup',
      exportedAt: new Date().toISOString(),
      mode: v.mode,
      lastMode: v.lastMode,
      enabled: v.mode !== 'disabled',
      autoCorsGlobal: !!v.autoCorsGlobal,
      lang: v.lang,
      theme: v.theme,
      preset: v.preset,
      threshold: v.threshold,
      knee: v.knee,
      ratio: v.ratio,
      attack: v.attack,
      release: v.release,
      makeupGain: v.makeupGain,
      limiter: v.limiter,
      voiceDenoise: !!v.voiceDenoise,
      profiles: v.profiles,
      userPresets: v.userPresets,
      allowedSites: v.allowedSites,
      excludedSites: v.excludedSites,
      autoCorsSites: v.autoCorsSites,
      corsPersistentRules: safeRules,
    };
    return base;
  }

  function parseImportJson(text, expectRulesOnly) {
    let raw;
    try { raw = JSON.parse(String(text || '')); } catch { return { error: acT('ieBadFormat') }; }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { error: acT('ieBadFormat') };
    const sv = raw.schemaVersion;
    if (sv !== 2 && sv !== 3 && sv !== 4) return { error: acT('ieBadFormat') };

    const isRulesFile = raw.kind === 'rules' || (expectRulesOnly && Array.isArray(raw.corsPersistentRules) && raw.threshold === undefined);
    const excl = Array.isArray(raw.excludedSites)
      ? AceSites.cleanHosts(raw.excludedSites)
      : [...AceSites.DEFAULT_EXCLUSIONS];
    const incomingRawRules = Array.isArray(raw.corsPersistentRules) ? raw.corsPersistentRules : [];
    const safeRules = AceSites.cleanBridgeRules(incomingRawRules, excl, 'local');
    const rejectedRules = incomingRawRules.length - safeRules.length;

    if (isRulesFile) {
      return {
        kind: 'rules',
        rules: safeRules,
        rejectedRules,
        summary: acT('ieRulesCount', { c: safeRules.length, bad: rejectedRules }),
      };
    }

    if (expectRulesOnly) return { error: acT('ieBadFormat') };
    const safeMode = raw.mode === 'global' || raw.mode === 'disabled' ? raw.mode : 'allowlist';
    const normUserPresets = acNormalizeUserPresets(raw.userPresets);
    const rawProfiles = raw.profiles && typeof raw.profiles === 'object' && !Array.isArray(raw.profiles) ? raw.profiles : {};
    const normProfiles = {};
    for (const [h, pr] of Object.entries(rawProfiles)) {
      if (!pr || typeof pr !== 'object' || Array.isArray(pr)) continue;
      const copy = { ...pr };
      if (typeof copy.preset === 'string' && !acIsValidPresetId(copy.preset, normUserPresets)) {
        copy.preset = 'custom';
      }
      if ('voiceDenoise' in copy && typeof copy.voiceDenoise !== 'boolean') {
        delete copy.voiceDenoise;
      }
      normProfiles[h] = copy;
    }
    const rawPreset = typeof raw.preset === 'string' ? raw.preset : 'ffz';
    const safePreset = acIsValidPresetId(rawPreset, normUserPresets) ? rawPreset : 'custom';
    const settings = {
      mode: safeMode,
      lastMode: raw.lastMode === 'global' ? 'global' : 'allowlist',
      enabled: safeMode !== 'disabled',
      autoCorsGlobal: raw.autoCorsGlobal === true,
      voiceDenoise: raw.voiceDenoise === true,
      lang: raw.lang === 'ru' || raw.lang === 'en' ? raw.lang : 'auto',
      theme: raw.theme === 'light' || raw.theme === 'system' ? raw.theme : 'dark',
      preset: safePreset,
      limiter: raw.limiter && typeof raw.limiter === 'object'
        ? { enabled: raw.limiter.enabled === true, ceiling: clamp(raw.limiter.ceiling ?? -1, -24, -0.1) }
        : { enabled: false, ceiling: -1 },
      profiles: normProfiles,
      userPresets: normUserPresets,
      allowedSites: AceSites.clean(raw.allowedSites),
      excludedSites: excl,
      autoCorsSites: AceSites.clean(raw.autoCorsSites),
    };
    for (const [k, [mn, mx]] of Object.entries(RANGES)) {
      settings[k] = clamp(raw[k] ?? SYNC_DEFAULTS[k], mn, mx);
    }
    const counts = acT('ieCounts', {
      p: Object.keys(settings.profiles).length,
      u: Object.keys(settings.userPresets).length,
    });
    const rSum = acT('ieRulesCount', { c: safeRules.length, bad: rejectedRules });
    return {
      kind: 'backup',
      settings,
      rules: safeRules,
      rejectedRules,
      summary: `${settings.mode} · ${settings.preset}${settings.voiceDenoise ? ' · denoise' : ''} · ${counts} · ${rSum}`,
    };
  }

  function showImportPreview(parsed) {
    pendingImport = parsed;
    showErr('#backupError', '');
    showOk('#backupOk', '');
    $('#importPreviewText').textContent = parsed.summary;
    const hasAllowRules = (parsed.rules || []).some(r => r.action === 'allow');
    $('#importConfirmCorsRow').hidden = !hasAllowRules;
    $('#importConfirmCorsChk').checked = false;
    $('#importPreviewBox').hidden = false;
  }

  async function applyPendingImport(mode) {
    if (!pendingImport) return;
    const allowCorsConfirmed = $('#importConfirmCorsChk').checked === true;
    const rulesToApply = (pendingImport.rules || []).filter(r => r.action === 'block' || allowCorsConfirmed);

    if (pendingImport.kind === 'backup') {
      const inc = pendingImport.settings;
      if (mode === 'replace') {
        const hasAll = await api.permissions.contains({ origins: ['*://*/*'] }).catch(() => false);
        const effMode = inc.mode === 'global' && !hasAll ? 'allowlist' : inc.mode;
        await api.storage.sync.set({ ...inc, mode: effMode, enabled: effMode !== 'disabled', ace2: true });
      } else {
        await api.storage.sync.set({
          allowedSites: AceSites.clean([...state.allowedSites, ...inc.allowedSites]),
          excludedSites: AceSites.cleanHosts([...state.excludedSites, ...inc.excludedSites]),
          autoCorsSites: AceSites.clean([...state.autoCorsSites, ...inc.autoCorsSites]),
          profiles: { ...state.profiles, ...inc.profiles },
          userPresets: { ...state.userPresets, ...inc.userPresets },
        });
      }
    }

    await sendConsent('bridgeImport', { mode, rules: rulesToApply });
    pendingImport = null;
    $('#importPreviewBox').hidden = true;
    showOk('#backupOk', acT('ieDone', { mode }));
    await render();
  }

  $('#backupBtn').addEventListener('click', () => {
    if (!state) return;
    downloadJson('ace-backup.json', buildSafeBackup(state, false));
  });
  $('#exportRulesBtn').addEventListener('click', () => {
    if (!state) return;
    downloadJson('ace-cors-rules.json', buildSafeBackup(state, true));
  });
  $('#restoreBtn').addEventListener('click', () => {
    $('#restoreFileIn').value = '';
    $('#restoreFileIn').click();
  });
  $('#importRulesBtn').addEventListener('click', () => {
    $('#importRulesFileIn').value = '';
    $('#importRulesFileIn').click();
  });

  async function handleFileSelect(input, expectRulesOnly) {
    const f = input.files && input.files[0];
    if (!f) return;
    const text = await f.text();
    const parsed = parseImportJson(text, expectRulesOnly);
    if (parsed.error) {
      pendingImport = null;
      $('#importPreviewBox').hidden = true;
      showOk('#backupOk', '');
      showErr('#backupError', parsed.error);
      return;
    }
    showImportPreview(parsed);
  }

  $('#restoreFileIn').addEventListener('change', () => handleFileSelect($('#restoreFileIn'), false));
  $('#importRulesFileIn').addEventListener('change', () => handleFileSelect($('#importRulesFileIn'), true));
  $('#importMergeBtn').addEventListener('click', () => applyPendingImport('merge').catch(e => showErr('#backupError', String(e.message || e))));
  $('#importReplaceBtn').addEventListener('click', () => applyPendingImport('replace').catch(e => showErr('#backupError', String(e.message || e))));
  $('#importCancelBtn').addEventListener('click', () => {
    pendingImport = null;
    $('#importPreviewBox').hidden = true;
  });

  $('#resetBtn').addEventListener('click', () => {
    $('#resetConfirmBox').hidden = false;
    showErr('#backupError', '');
    showOk('#backupOk', '');
  });
  $('#resetCancelBtn').addEventListener('click', () => { $('#resetConfirmBox').hidden = true; });
  $('#resetConfirmBtn').addEventListener('click', async () => {
    $('#resetConfirmBox').hidden = true;
    try {
      await sendConsent('resetAll', null);
      showOk('#backupOk', acT('ieDone', { mode: 'reset' }));
    } catch (e) {
      showErr('#backupError', String(e.message || e));
    }
    await render();
  });

  api.storage.onChanged.addListener((ch, area) => {
    if ((area === 'session' && ch.corsSessionRules) || (area === 'local' && ch.corsPersistentRules)) {
      render().catch(e => showErr('#addError', String(e)));
      return;
    }
    if (area !== 'sync') return;
    render().catch(e => showErr('#addError', String(e)));
    if (ch.lang || ch.theme) {
      load().then(v => {
        acSetLang(v.lang);
        applyStaticI18n();
        applyTheme(v.theme);
      }).catch(() => {});
    }
  });

  if (api.permissions && api.permissions.onAdded) {
    const onPerms = () => render().catch(() => {});
    api.permissions.onAdded.addListener(onPerms);
    api.permissions.onRemoved.addListener(onPerms);
  }

  async function renderNotice() {
    let v = {};
    try { v = await api.storage.local.get({ reloadNotice: false }); } catch {}
    $('#notice').hidden = !v.reloadNotice;
  }
  $('#noticeOk').addEventListener('click', () => {
    api.storage.local.set({ reloadNotice: false }).then(renderNotice).catch(() => {});
  });

  // Хелпер для UI-тестов импорта без нативного диалога выбора файлов
  globalThis.__aceOptions = { buildSafeBackup, parseImportJson, showImportPreview, setNav };

  (async () => {
    const v = await load();
    acSetLang(v.lang);
    applyStaticI18n();
    await render();
    renderNotice();
    if (api.storage.session) {
      try {
        const sRes = await api.storage.session.get('corsPrefill');
        const pf = sRes && sRes.corsPrefill;
        if (pf && pf.page && pf.cdn && pf.url) {
          await api.storage.session.remove('corsPrefill').catch(() => {});
          $('#rulePageIn').value = pf.page;
          $('#ruleCdnIn').value = pf.cdn;
          $('#ruleScopeSel').value = 'exact';
          syncRuleEditorLabels();
          $('#ruleTargetIn').value = pf.url;
          setNav('cors');
          return;
        }
      } catch {}
    }
    if (location.hash === '#cors') setNav('cors');
  })().catch(e => showErr('#addError', String((e && e.message) || e)));
})();
