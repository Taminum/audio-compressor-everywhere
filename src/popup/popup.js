/*
 * Audio Compressor Everywhere 2.0 — попап: полный пульт.
 *
 * Доступ к сайту — здесь же: «Разрешить на этом сайте» просит у Firefox
 * host-разрешение (optional_permissions) и добавляет точный origin в белый
 * список; «Отключить на этом сайте» — убирает. Список согласий попап сам не
 * пишет — только просит background (единый писатель, см. changeConsent).
 * Пока сайт не разрешён, расширение в страницу вообще не внедряется.
 *
 * Настройки — прямо из storage.sync. Живые данные (статус/метр) — от релеев
 * всех фреймов вкладки: попап пингует вкладку, релеи начинают форвардить
 * 'ac-live', попап агрегирует по фреймам.
 * i18n и темы — тот же словарь ядра (i18n.js собирается из src/core/i18n.js).
 * ?tabId=N — тестовый режим: управлять конкретной вкладкой (скриншоты, BiDi).
 */
(() => {
  'use strict';

  const api = globalThis.browser || globalThis.chrome;

  const DEFAULTS = {
    enabled: true,
    allowedSites: [],
    mode: null,
    lastMode: 'allowlist',
    excludedSites: null,
    autoCorsGlobal: false,
    autoCorsSites: [],
    isoAudio: false,
    voiceDenoise: false,
    corsBridgeRules: [],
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

  const PRESETS = AC_PRESETS;
  const RANGES = AC_RANGES;
  const clamp = acClamp;

  const $ = sel => document.querySelector(sel);
  const els = {
    master: $('#master'),
    siteRow: $('#siteRow'),
    siteHost: $('#siteHost'),
    siteBtn: $('#siteBtn'),
    frameRow: $('#frameRow'),
    frameLabel: $('#frameLabel'),
    frameBtn: $('#frameBtn'),
    bridgeRow: $('#bridgeRow'),
    bridgeLabel: $('#bridgeLabel'),
    bridgeBadge: $('#bridgeBadge'),
    bridgeNote: $('#bridgeNote'),
    bridgeBtn: $('#bridgeBtn'),
    bridgeAlwaysBtn: $('#bridgeAlwaysBtn'),
    bridgeGrantBtn: $('#bridgeGrantBtn'),
    bridgeBlockBtn: $('#bridgeBlockBtn'),
    bridgeForgetBtn: $('#bridgeForgetBtn'),
    bridgeEditBtn: $('#bridgeEditBtn'),
    profRow: $('#profRow'),
    profLabel: $('#profLabel'),
    profBtn: $('#profBtn'),
    denoiseRow: $('#denoiseRow'),
    denoiseSw: $('#denoiseSw'),
    denoiseNote: $('#denoiseNote'),
    denoiseState: $('#denoiseState'),
    abRow: $('#abRow'),
    abBtn: $('#abBtn'),
    forceBtn: $('#forceBtn'),
    corsReloadBtn: $('#corsReloadBtn'),
    notice: $('#notice'),
    noticeOk: $('#noticeOk'),
    redirectDiagRow: $('#redirectDiagRow'),
    netDiagNote: $('#netDiagNote'),
    isoEnableBtn: $('#isoEnableBtn'),
    inspectNetBtn: $('#inspectNetBtn'),
    copyDiagBtn: $('#copyDiagBtn'),
    optBtn: $('#optBtn'),
    autoCorsRow: $('#autoCorsRow'),
    autoCorsSw: $('#autoCorsSw'),
    preset: $('#preset'),
    presetDesc: $('#presetDesc'),
    presetSaveToggleBtn: $('#presetSaveToggleBtn'),
    presetResetBtn: $('#presetResetBtn'),
    presetSaveForm: $('#presetSaveForm'),
    presetSaveInput: $('#presetSaveInput'),
    presetSaveCancelBtn: $('#presetSaveCancelBtn'),
    presetSaveErr: $('#presetSaveErr'),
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
  let origin = null; // точный origin вкладки (http/https) или null
  let host = null; // для показа: hostname[:port]
  let settings = null;
  /** frameId → { meter, status } */
  const frames = new Map();
  let framePending = []; // сторонние origin вкладки, ещё не разрешённые
  let saveTimer = 0;
  const initAt = Date.now();
  let flashUntil = 0;
  let flashMsg = '';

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
    for (const el of document.querySelectorAll('[data-i18n-placeholder]')) {
      el.placeholder = acT(el.dataset.i18nPlaceholder);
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

  /* --- слои настроек: глобальный или профиль сайта (ТЗ §3 P1 / 2.5 hostname parity) --- */

  const profileEntry = () => (host ? acResolveProfileEntry(settings.profiles, host) : { key: null, profile: null });
  const profActive = () => !!profileEntry().profile;
  const layer = () => {
    const pe = profileEntry();
    return pe.profile ? pe.profile : settings;
  };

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
    settings.userPresets = acNormalizeUserPresets(settings.userPresets);
    settings.allowedSites = AceSites.clean(settings.allowedSites);
    settings.autoCorsGlobal = settings.autoCorsGlobal === true;
    settings.isoAudio = settings.isoAudio === true;
    settings.voiceDenoise = settings.voiceDenoise === true;
    settings.autoCorsSites = AceSites.clean(settings.autoCorsSites);
    settings.excludedSites =
      settings.excludedSites === null || !Array.isArray(settings.excludedSites)
        ? [...AceSites.DEFAULT_EXCLUSIONS]
        : AceSites.cleanHosts(settings.excludedSites);
    settings.corsBridgeRules = AceSites.cleanBridgeRules(settings.corsBridgeRules, settings.excludedSites);
    settings.mode =
      settings.mode === 'allowlist' || settings.mode === 'global' || settings.mode === 'disabled'
        ? settings.mode
        : (settings.enabled === false ? 'disabled' : 'allowlist');
    settings.lastMode = settings.lastMode === 'global' ? 'global' : 'allowlist';
    settings.enabled = settings.mode !== 'disabled';
    settings.forceSites = Array.isArray(settings.forceSites) ? settings.forceSites : [];
  }

  const effective = () => {
    const pe = profileEntry();
    if (pe.profile) {
      const p = pe.profile;
      const out = { ...settings, limiter: { ...(settings.limiter || { enabled: false, ceiling: -1 }) } };
      for (const [k, [mn, mx]] of Object.entries(RANGES)) {
        if (p[k] !== undefined) out[k] = clamp(p[k], mn, mx);
      }
      if (p.limiter) {
        out.limiter = acNormalizeLimiter(p.limiter, out.limiter);
      }
      if (typeof p.preset === 'string') {
        out.preset = acIsValidPresetId(p.preset, settings.userPresets) ? p.preset : 'custom';
      }
      if (typeof p.voiceDenoise === 'boolean') {
        out.voiceDenoise = p.voiceDenoise;
      }
      return out;
    }
    return settings;
  };

  /* --- доступ к сайту --- */

  const originOf = AceSites.originOf;
  const allowedSites = () => AceSites.clean(settings.allowedSites);
  const hasAccess = o => api.permissions.contains({ origins: [AceSites.patternFor(o)] }).catch(() => false);
  const hasAllAccess = () => api.permissions.contains({ origins: ['*://*/*'] }).catch(() => false);
  // действует ли host-доступ Firefox на текущий сайт / глобально
  let permHere = false;
  let permAll = false;

  // URL вкладки: без host-доступа и разрешения «tabs» tab.url пуст —
  // берём верхний фрейм из webNavigation
  async function urlOfTab(t) {
    if (!t || t.id == null || t.id < 0) return t && t.url;
    try {
      const f = await api.webNavigation.getFrame({ tabId: t.id, frameId: 0 });
      if (f && f.url) return f.url;
    } catch {}
    return t.url;
  }

  function siteOf(url) {
    const origin = originOf(url);
    return { origin, host: origin ? AceSites.hostOf(origin) : null };
  }

  const effectiveScopeMode = () => {
    const m = settings.mode === 'disabled' ? settings.lastMode : settings.mode;
    return m === 'global' && permAll ? 'global' : 'allowlist';
  };
  const excludedHere = () => !!(origin && AceSites.isExcluded(origin, settings.excludedSites));
  const allowedHere = () => {
    if (!origin) return false;
    if (effectiveScopeMode() === 'global') return !excludedHere();
    return !!(allowedSites().includes(origin) && permHere);
  };

  const flash = msg => {
    flashMsg = msg;
    flashUntil = Date.now() + 3000;
    renderStatus();
    setTimeout(renderStatus, 3100);
  };

  let lastBridgeError = null;
  let lastRedirectBlockedReason = null;

  const translateKey = key => (typeof acHasKey === 'function' && acHasKey(key) ? acT(key) : key);
  const formatBridgeError = e => translateKey(String((e && (e.reason || e.code || e.message)) || 'consent failed'));

  // согласие/режим меняет только background; здесь — запросить доступ и передать волю
  async function consent(op, payload) {
    const r = await api.runtime.sendMessage({ type: 'ac-consent', op, payload });
    if (!r || !r.ok) {
      const err = new Error((r && (r.reason || r.error)) || 'consent failed');
      err.code = (r && r.error) || null;
      err.reason = (r && r.reason) || null;
      throw err;
    }
    if (Array.isArray(r.allowedSites)) settings.allowedSites = AceSites.clean(r.allowedSites);
    if (Array.isArray(r.excludedSites)) settings.excludedSites = AceSites.cleanHosts(r.excludedSites);
    if (Array.isArray(r.autoCorsSites)) settings.autoCorsSites = AceSites.clean(r.autoCorsSites);
    if (Array.isArray(r.corsBridgeRules)) settings.corsBridgeRules = AceSites.cleanBridgeRules(r.corsBridgeRules, settings.excludedSites);
    if (typeof r.isoAudio === 'boolean') settings.isoAudio = r.isoAudio;
    if (r.mode) {
      settings.mode = r.mode;
      settings.enabled = r.mode !== 'disabled';
    }
    if (r.lastMode) settings.lastMode = r.lastMode;
    return r;
  }

  // запросить доступ на один или несколько точных origin и занести в список согласий
  async function allowOrigins(origins) {
    const list = AceSites.clean(origins);
    if (!list.length) return false;
    try {
      const granted = await api.permissions.request({ origins: list.map(AceSites.patternFor) });
      if (!granted) {
        flash(acT('permDenied'));
        return false;
      }
      await consent(list.length > 1 ? 'addBatch' : 'add', list.length > 1 ? list : list[0]);
      return true;
    } catch (e) {
      flash(String((e && e.message) || e));
      return false;
    }
  }

  els.siteBtn.addEventListener('click', async () => {
    if (!origin) return;
    els.siteBtn.disabled = true;
    try {
      if (effectiveScopeMode() === 'global') {
        const h = AceSites.hostEntry(origin);
        if (h) await consent(excludedHere() ? 'excludeRemove' : 'excludeAdd', h);
      } else if (allowedHere()) {
        // «Отключить на этом сайте»: снять согласие (background отзовёт и host-доступ)
        try {
          await consent('remove', origin);
        } catch (e) {
          flash(String((e && e.message) || e));
        }
      } else {
        await allowOrigins([origin]);
      }
      permAll = await hasAllAccess();
      permHere = origin ? await hasAccess(origin) : false;
      renderControls();
      renderFrames();
    } finally {
      els.siteBtn.disabled = false;
    }
  });

  els.frameBtn.addEventListener('click', async () => {
    const list = [...framePending];
    if (!list.length) return;
    els.frameBtn.disabled = true;
    try {
      await allowOrigins(list);
      permHere = origin ? await hasAccess(origin) : false;
      renderControls();
      renderFrames();
    } finally {
      els.frameBtn.disabled = false;
    }
  });

  /* Встроенные плееры: сторонние origin вкладки, не входящие в список.
   * Разрешение родительской страницы их не разрешает — только отдельное.
   * В глобальном режиме отдельные запросы на сторонние фреймы не нужны. */
  async function renderFrames() {
    if (!origin || !allowedHere() || effectiveScopeMode() === 'global' || !tab || tab.id < 0 || !api.webNavigation) {
      els.frameRow.hidden = true;
      framePending = [];
      return;
    }
    let list = [];
    try {
      list = await api.webNavigation.getAllFrames({ tabId: tab.id });
    } catch {}
    const pending = [];
    for (const f of list || []) {
      if (f.parentFrameId === -1) continue; // само верхнее окно
      const o = siteOf(f.url).origin;
      // разрешён = в списке согласий И с действующим host-доступом
      if (o && o !== origin && !pending.includes(o) && !(allowedSites().includes(o) && (await hasAccess(o)))) pending.push(o);
    }
    framePending = pending;
    els.frameRow.hidden = !pending.length;
    renderStatus(); // «на странице нет медиа» может означать неразрешённый встроенный плеер
    if (pending.length) {
      const hosts = pending.map(AceSites.hostOf);
      els.frameLabel.textContent =
        hosts.length === 1
          ? acT('frameEmbed', { h: hosts[0] })
          : acT('frameEmbedList', { list: hosts.slice(0, 2).join(', ') + (hosts.length > 2 ? ` +${hosts.length - 2}` : '') });
      els.frameLabel.title = hosts.join(', ');
      els.frameBtn.textContent = pending.length > 1 ? acT('frameAllowAll', { n: pending.length }) : acT('allowBtnShort');
    }
  }

  /* --- рендер --- */

  const renderMaster = () => {
    els.master.checked = settings.enabled;
  };

  function renderControls() {
    renderMaster();
    renderAb();
    refreshPresetSelect();
    els.preset.value = settings.preset;

    const ok = allowedHere();
    const isGlobal = effectiveScopeMode() === 'global';
    const isExcl = isGlobal && excludedHere();
    if (origin) {
      els.siteRow.hidden = false;
      els.siteHost.textContent = host;
      if (isGlobal) {
        els.siteBtn.textContent = acT(isExcl ? 'unexcludeBtn' : 'excludeBtn');
        els.siteBtn.classList.toggle('on', !isExcl);
        els.siteBtn.title = '';
      } else {
        els.siteBtn.textContent = acT(ok ? 'denyBtn' : 'allowBtn');
        els.siteBtn.classList.toggle('on', ok);
        els.siteBtn.title = acT(ok ? 'denyTitle' : 'allowTitle');
      }
    } else {
      els.siteRow.hidden = true;
    }
    els.profRow.hidden = !ok;
    els.denoiseRow.hidden = !ok;
    els.abRow.hidden = !ok;
    els.autoCorsRow.hidden = !ok;
    if (ok && origin) {
      els.autoCorsSw.checked = !!(settings.autoCorsSites && settings.autoCorsSites.includes(origin));
    }

    renderProf();
    renderDenoise();
    renderLimiter();

    const e = effective();
    for (const input of els.sliders.querySelectorAll('input')) {
      const key = input.dataset.key;
      input.value = e[key];
      $(`#o-${key}`).textContent = fmt[key](e[key]);
    }

    const off = !settings.enabled;
    els.profRow.classList.toggle('disabled', off);
    els.denoiseRow.classList.toggle('disabled', off);
    els.abRow.classList.toggle('disabled', off);
    els.preset.closest('.section').classList.toggle('disabled', off);
    els.sliders.classList.toggle('disabled', off);
    renderStatus();
  }

  // самый «информативный» фрейм: с работающим компрессором; иначе с конфликтом;
  // иначе с отказом захвата; иначе с пробой; иначе какой есть
  let bridgeCandidate = null;
  let bridgeMatchedRule = null;

  function formatResourceLabel(urlStr) {
    try {
      const u = new URL(urlStr);
      const s = u.host + u.pathname + u.search;
      return s.length > 36 ? s.slice(0, 33) + '…' : s;
    } catch {
      return String(urlStr || '');
    }
  }

  let bridgePermissions = { hasAllUrls: false, hasWebReq: false, hasWebReqRead: false, origins: [] };
  let netDiagTrace = null;
  let netDiagOffer = null;

  async function refreshBridgeState() {
    try {
      const br = await api.runtime.sendMessage({ type: 'ac-bridge-state' });
      if (br && Array.isArray(br.corsBridgeRules)) settings.corsBridgeRules = br.corsBridgeRules;
      if (br && br.permissions) bridgePermissions = br.permissions;
    } catch {}
  }

  function hasBridgePermsSync(pageOrigin, cdnOrigin) {
    if (!bridgePermissions || !bridgePermissions.hasWebReq) return false;
    if (bridgePermissions.hasAllUrls) return true;
    const set = new Set(bridgePermissions.origins || []);
    return set.has(AceSites.patternFor(pageOrigin)) && set.has(AceSites.patternFor(cdnOrigin));
  }

  function requestBridgePermsGesture(pageOrigin, cdnOrigin) {
    if (hasBridgePermsSync(pageOrigin, cdnOrigin)) return Promise.resolve(true);
    return api.permissions.request({
      permissions: ['webRequest', 'webRequestBlocking'],
      origins: [AceSites.patternFor(pageOrigin), AceSites.patternFor(cdnOrigin)],
    });
  }

  async function applyBridgeAction(action, persistence) {
    const cand = bridgeCandidate;
    if (!origin || !cand || !cand.cdn || !cand.url) return;
    const effPers = action === 'forget'
      ? persistence
      : (cand.allowRedirect || cand.publicHexConfirmed ? 'session' : persistence);
    const rulePayload = action === 'forget'
      ? null
      : {
          tabId: tab && tab.id >= 0 ? tab.id : -1,
          page: origin,
          cdn: cand.cdn,
          scope: 'exact',
          action,
          persistence: effPers,
          url: cand.url,
          allowRedirect: !!cand.allowRedirect,
          publicHexConfirmed: !!cand.publicHexConfirmed,
        };
    if (rulePayload) {
      const pre = AceSites.validateBridgeRule(rulePayload, settings.excludedSites, effPers);
      if (!pre.ok) {
        lastBridgeError = { url: cand.url, key: pre.reason };
        flash(translateKey(pre.reason));
        renderControls();
        return;
      }
    }
    // ВАЖНО: permissions.request должен вызываться синхронно в клике ДО любого await!
    const permPromise = action === 'allow' ? requestBridgePermsGesture(origin, cand.cdn) : null;
    const btns = [els.bridgeBtn, els.bridgeAlwaysBtn, els.bridgeGrantBtn, els.bridgeBlockBtn, els.bridgeForgetBtn];
    btns.forEach(b => { b.disabled = true; });
    try {
      if (action === 'forget') {
        const target = bridgeMatchedRule || { page: origin, cdn: cand.cdn, scope: 'exact', url: cand.url };
        await consent('bridgeRemove', target);
        lastBridgeError = null;
      } else {
        if (permPromise) {
          const granted = await permPromise;
          if (!granted) {
            flash(acT('permDenied'));
            return;
          }
        }
        await consent('bridgeAdd', rulePayload);
        lastBridgeError = null;
      }
      if (tab && tab.id >= 0) {
        api.tabs.sendMessage(tab.id, { type: 'ac-cors-reload' }).catch(() => {});
      }
    } catch (e) {
      const key = String((e && (e.reason || e.code || e.message)) || 'invalidBridgeRule');
      lastBridgeError = { url: cand.url, key };
      flash(formatBridgeError(e));
    } finally {
      await refreshBridgeState().catch(() => {});
      btns.forEach(b => { b.disabled = false; });
      renderControls();
    }
  }

  els.bridgeBtn.addEventListener('click', () => applyBridgeAction('allow', 'session'));
  els.bridgeAlwaysBtn.addEventListener('click', () => applyBridgeAction('allow', 'local'));
  els.bridgeGrantBtn.addEventListener('click', async () => {
    const cand = bridgeCandidate;
    const r = bridgeMatchedRule;
    if (!origin || !cand || !r) return;
    const permPromise = requestBridgePermsGesture(r.page, r.cdn);
    els.bridgeGrantBtn.disabled = true;
    try {
      const granted = await permPromise;
      if (!granted) {
        flash(acT('permDenied'));
        return;
      }
      await consent('bridgeAdd', { ...r });
      lastBridgeError = null;
      if (tab && tab.id >= 0) {
        api.tabs.sendMessage(tab.id, { type: 'ac-cors-reload' }).catch(() => {});
      }
    } catch (e) {
      const key = String((e && (e.reason || e.code || e.message)) || 'invalidBridgeRule');
      lastBridgeError = { url: cand.url, key };
      flash(formatBridgeError(e));
    } finally {
      await refreshBridgeState().catch(() => {});
      els.bridgeGrantBtn.disabled = false;
      renderControls();
    }
  });
  els.bridgeBlockBtn.addEventListener('click', () => {
    const cand = bridgeCandidate;
    const pers = cand && !cand.allowRedirect && AceSites.isStablePublicExactUrl(cand.url) ? 'local' : 'session';
    applyBridgeAction('block', pers);
  });
  els.bridgeForgetBtn.addEventListener('click', () => applyBridgeAction('forget'));
  els.bridgeEditBtn.addEventListener('click', async () => {
    const cand = bridgeCandidate;
    if (!origin || !cand || !cand.url || !AceSites.isStablePublicExactUrl(cand.url)) return;
    const normUrl = AceSites.normalizeBridgeUrl(cand.url);
    if (!normUrl) return;
    try {
      if (api.storage.session) {
        await api.storage.session.set({
          corsPrefill: { page: origin, cdn: cand.cdn, url: normUrl },
        });
      }
      await api.tabs.create({ url: api.runtime.getURL('options/options.html#cors') });
    } catch {}
  });

  function bestFrame() {
    let best = null;
    let rank = -1;
    for (const f of frames.values()) {
      if (!f.status) continue;
      const r =
        {
          active: 6,
          corsavailable: 5,
          conflict: 4,
          nosignal: 3,
          probing: 2,
          unsupported: 2,
          excluded: 1.5,
          block: 1.5,
          ab: 1,
          idle: 1,
          boot: 1,
          off: 1,
        }[f.status.reason] ?? 0;
      if (r > rank) {
        rank = r;
        best = f.status;
      }
    }
    return best;
  }

  function resolveNoSignalKey(st) {
    if (bridgeMatchedRule && bridgeMatchedRule.action === 'allow' && bridgeMatchedRule.hasPerms === false) {
      return 'detailMissingPerms';
    }
    const dr = st && st.detailReason;
    if (dr === 'auto_cors_failed') return 'detailAutoFailed';
    if (dr === 'redirect_cors_unconfirmed') return 'detailRedirectCorsUnconfirmed';
    if (dr === 'redirect_cross_origin') return 'detailRedirectNoCors';
    if (dr === 'same_origin_no_signal') return 'detailSameOriginNoSignal';
    if (dr === 'outside_rule') return 'detailOutsideRule';
    if (dr === 'rule_blocked') return 'detailRuleBlocked';
    if (dr === 'cors_unconfirmed') return 'detailCorsUnconfirmed';
    if (dr === 'excluded_or_drm') return 'excludedStatus';
    return 'noSignal';
  }

  function renderNetDiag(st, redirectBlockedReason) {
    const isIsoRunning = !!(st && st.reason === 'active' && st.detailReason === 'isolated_mp4_active');
    if (isIsoRunning) {
      // При активном isolated MP4 не показываем противоречивые предупреждения старого CORS-моста
      // и скрываем неактуальную кнопку Check redirect
      els.isoEnableBtn.hidden = true;
      els.inspectNetBtn.hidden = true;
      els.netDiagNote.textContent = '';
      els.netDiagNote.hidden = true;
      els.redirectDiagRow.hidden = true;
      return;
    }
    const showInspect = !!(
      allowedHere() &&
      settings.enabled &&
      tab &&
      tab.id >= 0 &&
      st &&
      st.diag &&
      st.diag.sourceKind === 'http' &&
      (st.reason === 'nosignal' || !!netDiagTrace)
    );
    els.inspectNetBtn.hidden = !showInspect;
    const isoActiveOn = !!(settings.isoAudio && bridgePermissions && bridgePermissions.hasWebReq && bridgePermissions.hasAllUrls);
    const showIsoEnable = !!(
      allowedHere() &&
      settings.enabled &&
      !isoActiveOn &&
      st &&
      st.reason === 'nosignal' &&
      st.diag &&
      st.diag.sourceKind === 'http' &&
      st.diag.originRelation !== 'same-origin'
    );
    els.isoEnableBtn.hidden = !showIsoEnable;
    const activeErrKey = lastBridgeError && (!bridgeCandidate || lastBridgeError.url === bridgeCandidate.url)
      ? lastBridgeError.key
      : null;
    let note = '';
    if (activeErrKey) {
      note = translateKey(activeErrKey);
    } else if (isoActiveOn && !netDiagTrace && st && st.reason === 'nosignal' && st.diag && st.diag.sourceKind === 'http') {
      note = acT('isoCachedHint');
    } else if (redirectBlockedReason) {
      note = translateKey(redirectBlockedReason);
    } else if (netDiagTrace && netDiagTrace.ruleBlockReason) {
      note = translateKey(netDiagTrace.ruleBlockReason);
    } else if (st && st.diag && st.diag.bridgeSkipReason === 'sensitive_named_blocked') {
      note = acT('bridgeErrNamedSensitiveSegment');
    } else if (st && st.diag && st.diag.bridgeSkipReason === 'sensitive_jwt_blocked') {
      note = acT('bridgeErrJwtSegment');
    } else if (st && st.diag && st.diag.bridgeSkipReason === 'sensitive_path_blocked') {
      note = acT('bridgeErrSensitivePath');
    } else if (st && st.diag && st.diag.bridgeSkipReason === 'signed_query_blocked') {
      note = acT('bridgeErrSignedQuery');
    } else if (!netDiagTrace && st && st.diag && st.diag.bridgeSkipReason === 'hex_path_unverified') {
      note = acT('bridgeNoteHexUnverifiedHint');
    } else if (netDiagTrace && netDiagTrace.diagnosis) {
      if (netDiagTrace.diagnosis === 'redirect_set_cookie_only') {
        if (bridgeMatchedRule && bridgeMatchedRule.action === 'allow') {
          note = acT('netDiag_redirect_set_cookie_only_active', { c: netDiagTrace.redirectCount || 0 });
        } else if (!bridgeCandidate) {
          note = acT('netDiag_redirect_set_cookie_only_unavailable', { c: netDiagTrace.redirectCount || 0 });
        } else {
          note = acT('netDiag_redirect_set_cookie_only', { c: netDiagTrace.redirectCount || 0 });
        }
      } else {
        note = acT(`netDiag_${netDiagTrace.diagnosis}`, { c: netDiagTrace.redirectCount || 0 });
      }
    } else if (!bridgeCandidate && st && st.diag && st.diag.bridgeSkipReason === 'opaque_redirect_unknown_target') {
      note = acT('netDiagBridgeOpaque');
    } else if (isoActiveOn && st && st.reason === 'nosignal' && st.diag && st.diag.sourceKind === 'http') {
      note = acT('isoCachedHint');
    }
    els.netDiagNote.textContent = note;
    els.netDiagNote.hidden = !note;
    els.redirectDiagRow.hidden = !(showInspect || showIsoEnable || !!note);
  }

  function buildAnonymizedDiag(isoDiagRaw = null) {
    const st = bestFrame();
    const d = (st && st.diag) || {};
    const eff = effective();
    const pe = profileEntry();
    const activeBackend = st && st.reason === 'active'
      ? (st.detailReason === 'isolated_mp4_active' ? 'isolated_mp4' : 'capture_stream')
      : 'none';
    const isIsoRunning = activeBackend === 'isolated_mp4';
    const autoCompat = settings && settings.autoCorsGlobal
      ? 'global'
      : origin && settings && Array.isArray(settings.autoCorsSites) && settings.autoCorsSites.includes(origin)
        ? 'site'
        : 'off';
    let bridgeRuleStatus = d.bridgeRuleStatus || 'none';
    if (bridgeMatchedRule) {
      if (bridgeMatchedRule.action === 'block') bridgeRuleStatus = 'blocked';
      else if (bridgeMatchedRule.hasPerms === false) bridgeRuleStatus = 'missing_perms';
      else if (bridgeMatchedRule.scope === 'collection') bridgeRuleStatus = 'active_collection';
      else if (bridgeMatchedRule.persistence === 'local') bridgeRuleStatus = 'active_local';
      else bridgeRuleStatus = 'active_session';
    }
    let detailReason = d.detailReason || null;
    if (st && st.reason === 'nosignal' && bridgeMatchedRule && bridgeMatchedRule.action === 'allow' && bridgeMatchedRule.hasPerms === false) {
      detailReason = 'rule_missing_perms';
    }
    const isoSessions = isoDiagRaw && Array.isArray(isoDiagRaw.sessions) ? isoDiagRaw.sessions : [];
    const isoSess = isoSessions.find(x => x.activeAudio) || isoSessions[0] || null;
    const isolatedAudio = isoSess
      ? {
          activeAudio: !!isoSess.activeAudio,
          workletActive: !!isoSess.workletActive,
          recoveryState: isoSess.recoveryState || null,
          recoveriesCount: isoSess.recoveriesCount || 0,
          lastRecoveryMs: isoSess.lastRecoveryMs ?? null,
          seekCount: isoSess.seekCount || 0,
          starvationCount: isoSess.starvationCount || 0,
          rangeRequestsFiltered: isoSess.rangeRequestsFiltered || 0,
          acState: isoSess.acState || null,
          acSampleRate: isoSess.acSampleRate || 0,
          codec: isoSess.codec || null,
          sampleRate: isoSess.sampleRate || 0,
          channels: isoSess.channels || 0,
          bufferedMs: isoSess.bufferedMs || 0,
          decodedPcmBytes: isoSess.decodedPcmBytes || 0,
          maxDecodedPcmBytes: isoSess.maxDecodedPcmBytes || 0,
          compressedBytes: isoSess.mem ? isoSess.mem.compressedBytes : 0,
          underruns: isoSess.underruns || 0,
          overruns: isoSess.overruns || 0,
          clippedSamples: isoSess.clippedSamples || 0,
          resyncCount: isoSess.resyncCount || 0,
          maxDriftMs: isoSess.maxDriftMs ?? null,
          p95DriftMs: isoSess.p95DriftMs ?? null,
          rateAdjust: isoSess.rateAdjust || 0,
          failReason: isoSess.failReason || null,
          nativeMuted: !!d.isoNativeMuted,
        }
      : null;
    return {
      version: api.runtime.getManifest().version,
      mode: effectiveScopeMode(),
      enabled: !!(settings && settings.enabled),
      siteAllowed: !!allowedHere(),
      siteExcluded: !!excludedHere(),
      activeBackend,
      autoCompat,
      isoAudio: !!(settings && settings.isoAudio && bridgePermissions && bridgePermissions.hasWebReq && bridgePermissions.hasAllUrls),
      isoActive: Number(d.isoActive) || 0,
      voiceDenoise: {
        setting: !!(eff && eff.voiceDenoise),
        globalDefault: !!(settings && settings.voiceDenoise),
        profileOverride: pe && pe.profile && typeof pe.profile.voiceDenoise === 'boolean' ? pe.profile.voiceDenoise : null,
        availableForBackend: activeBackend === 'isolated_mp4',
        active: !!(isoSess && isoSess.denoiseActive),
        ready: !!(isoSess && isoSess.denoiseReady),
        failed: !!(isoSess && isoSess.denoiseFailed),
        failReason: (isoSess && isoSess.denoiseFailReason) || null,
        mono: !!(isoSess && isoSess.denoiseMono),
        wasmHeapBytes: (isoSess && isoSess.denoiseWasmBytes) || 0,
      },
      isolatedAudio,
      frameType: d.frameType || (frames.size ? 'top' : 'unknown'),
      sourceKind: d.sourceKind || 'none',
      originRelation: d.originRelation || 'unknown',
      hasQuery: !!d.hasQuery,
      hasCrossOriginAttr: d.hasCrossOriginAttr ?? null,
      captureStreamReady: d.captureStreamReady !== undefined ? !!d.captureStreamReady : null,
      probe: d.probe || null,
      reason: (st && st.reason) || 'unknown',
      detailReason,
      bridgeRuleStatus,
      bridgeSkipReason: isIsoRunning ? null : (d.bridgeSkipReason || null),
      sensitivePathKind: isIsoRunning ? null : (d.sensitivePathKind || (netDiagTrace && netDiagTrace.sensitivePathKind) || null),
      sensitivePathHop: isIsoRunning ? null : ((netDiagTrace && netDiagTrace.sensitivePathHop) || null),
      finalCachePublic: isIsoRunning ? null : (netDiagTrace ? !!netDiagTrace.finalCachePublic : null),
      bridgeBlockReason: isIsoRunning ? null : ((lastBridgeError && lastBridgeError.key) || lastRedirectBlockedReason || (netDiagTrace && netDiagTrace.ruleBlockReason) || null),
      permissions: {
        allUrls: !!permAll,
        siteGranted: !!permHere,
        webRequest: !!(bridgePermissions && bridgePermissions.hasWebReq),
        webRequestRead: !!(bridgePermissions && (bridgePermissions.hasWebReqRead || bridgePermissions.hasWebReq)),
        bridgeOriginsGranted: bridgeCandidate && bridgeMatchedRule
          ? !!hasBridgePermsSync(bridgeMatchedRule.page, bridgeMatchedRule.cdn)
          : null,
      },
      networkTrace: isIsoRunning ? null : (netDiagTrace || null),
      historicalNetworkTrace: isIsoRunning && netDiagTrace ? netDiagTrace : null,
      stats: (st && st.stats) || null,
    };
  }

  function renderStatus() {
    if (!settings) return;
    let [key, cls] = ['noData', 'off'];
    let params;
    const isGlobal = effectiveScopeMode() === 'global';
    const isExcl = isGlobal && excludedHere();
    const st = bestFrame();
    const cand =
      allowedHere() &&
      settings.enabled &&
      st &&
      ((st.reason === 'nosignal' && Array.isArray(st.noCorsResources) && st.noCorsResources[0]) ||
        (Array.isArray(st.bridgedResources) && st.bridgedResources[0])) ||
      null;
    let redirectOfferCand = null;
    let redirectBlockedReason = null;
    const rawOfferUrl = st && (st.redirectCandidateUrl || (netDiagOffer && netDiagOffer.cachePublic === true ? st.hexCandidateUrl : null));
    if (
      !cand &&
      allowedHere() &&
      settings.enabled &&
      st &&
      st.reason === 'nosignal' &&
      rawOfferUrl &&
      netDiagOffer &&
      netDiagOffer.page === origin &&
      netDiagOffer.cdn
    ) {
      const isPublicHexOffer = !!(st.hexCandidateUrl && rawOfferUrl === st.hexCandidateUrl && netDiagOffer.cachePublic === true);
      const isRedirOffer = !!(st.redirectCandidateUrl || (st.diag && st.diag.originRelation === 'unknown_after_redirect'));
      const checkRes = AceSites.validateBridgeRule(
        {
          page: origin,
          cdn: netDiagOffer.cdn,
          scope: 'exact',
          action: 'allow',
          persistence: 'session',
          url: rawOfferUrl,
          allowRedirect: isRedirOffer,
          publicHexConfirmed: isPublicHexOffer,
        },
        settings.excludedSites,
        'session',
      );
      if (checkRes.ok) {
        redirectOfferCand = {
          cdn: netDiagOffer.cdn,
          url: checkRes.rule.url,
          allowRedirect: !!checkRes.rule.allowRedirect,
          publicHexConfirmed: !!checkRes.rule.publicHexConfirmed,
        };
      } else {
        redirectBlockedReason = checkRes.reason;
      }
    }
    lastRedirectBlockedReason = redirectBlockedReason;
    const isIsoActive = !!(st && st.reason === 'active' && st.detailReason === 'isolated_mp4_active');
    bridgeCandidate = isIsoActive ? null : ((cand && cand.url ? cand : null) || redirectOfferCand);
    if (lastBridgeError && bridgeCandidate && lastBridgeError.url !== bridgeCandidate.url) {
      lastBridgeError = null;
    } else if (!bridgeCandidate && (!st || st.reason !== 'nosignal')) {
      lastBridgeError = null;
    }
    bridgeMatchedRule =
      bridgeCandidate && origin
        ? AceSites.resolveBridgeRule(settings.corsBridgeRules, origin, bridgeCandidate.url, settings.excludedSites)
        : null;

    if (!origin) {
      [key, cls] = ['noSite', 'off'];
    } else if (isExcl) {
      [key, cls] = ['excludedStatus', 'off'];
    } else if (!allowedHere()) {
      [key, cls] = ['notAllowed', 'off'];
    } else if (!settings.enabled) {
      [key, cls] = ['offGlobal', 'off'];
    } else {
      if (st && st.reason === 'ab' && !abBypass) {
        abBypass = true; // попап открыли заново, а движок ещё в обходе — показать как есть
        renderAb();
      }
      if (st) {
        const r = st.reason;
        if (r === 'excluded') [key, cls] = ['excludedStatus', 'off'];
        else if (r === 'block') [key, cls] = ['drmSkip', 'off'];
        else if (r === 'ab') [key, cls] = ['abStatus', 'warn'];
        else if (r === 'conflict') [key, cls] = [st.legacy ? 'legacyConflict' : 'conflict', 'warn'];
        else if (r === 'corsavailable') [key, cls] = ['corsAvailable', 'warn'];
        else if (r === 'nosignal') [key, cls] = [resolveNoSignalKey(st), 'warn'];
        else if (r === 'unsupported') [key, cls] = ['unsupported', 'warn'];
        else if (r === 'active') [key, cls, params] = [st.detailReason === 'isolated_mp4_active' ? 'workingIso' : 'working', 'on', { n: st.stats.active, f: acT('playerForms') }];
        else if (r === 'probing') [key, cls] = ['probing', 'warn'];
        else if (r === 'disallowed') [key, cls] = ['notAllowed', 'off'];
        else if (r === 'off') [key, cls] = ['offGlobal', 'off'];
        // своего медиа нет, а встроенный плеер есть и не разрешён — сказать об этом прямо
        else if (r === 'idle') [key, cls] = [st.media ? 'paused' : framePending.length ? 'frameNotAllowed' : 'noMedia', 'off'];
      } else if (Date.now() - initAt > 2500) {
        // ни один фрейм не ответил: страница открыта раньше разрешения,
        // либо расширение перезагрузили — без перезагрузки движок сюда не придёт
        [key, cls] = ['reloadHint', 'warn'];
      }
    }
    if (flashUntil > Date.now()) {
      els.statusText.textContent = flashMsg;
      els.status.className = 'status warn';
    } else {
      els.statusText.textContent = params ? acT(key, params) : acT(key);
      els.status.className = `status ${cls}`;
    }
    els.forceBtn.hidden = !(st && st.reason === 'block');
    const canCorsReload =
      allowedHere() &&
      settings.enabled &&
      !!st &&
      (st.reason === 'corsavailable' ||
        (st.stats && st.stats.corsAvailable > 0) ||
        (st.reason === 'nosignal' && st.detailReason === 'auto_cors_failed'));
    els.corsReloadBtn.hidden = !canCorsReload;
    els.bridgeRow.hidden = !bridgeCandidate;
    if (!bridgeCandidate) {
      els.bridgeBtn.hidden = true;
      els.bridgeAlwaysBtn.hidden = true;
      els.bridgeGrantBtn.hidden = true;
      els.bridgeBlockBtn.hidden = true;
      els.bridgeForgetBtn.hidden = true;
      els.bridgeEditBtn.hidden = true;
    } else {
      els.bridgeLabel.textContent = acT('bridgeOffer', { h: formatResourceLabel(bridgeCandidate.url) });
      els.bridgeLabel.title = bridgeCandidate.url;
      const stable = AceSites.isStablePublicExactUrl(bridgeCandidate.url);
      const mr = bridgeMatchedRule;
      const isBlocked = !!(mr && mr.action === 'block');
      const isMissingPerms = !!(mr && mr.action === 'allow' && mr.hasPerms === false);
      const isActiveAllow = !!(mr && mr.action === 'allow' && mr.hasPerms !== false);

      els.bridgeBadge.hidden = !mr;
      els.bridgeBadge.className = 'badge-pill' + (isBlocked ? ' bad' : isMissingPerms ? ' warn' : isActiveAllow ? ' ok' : '');
      if (mr) {
        els.bridgeBadge.textContent = isBlocked
          ? acT('bridgeBadgeBlock')
          : isMissingPerms
            ? acT('bridgeBadgeNoPerm')
            : mr.scope === 'collection'
              ? acT('bridgeBadgeCol')
              : mr.persistence === 'local'
                ? acT('bridgeBadgeAlways')
                : acT('bridgeBadgeOnce');
      }

      const isRedir = !!(bridgeCandidate.allowRedirect || (mr && mr.allowRedirect));
      const isHexPub = !!(bridgeCandidate.publicHexConfirmed || (mr && mr.publicHexConfirmed));
      const errForCand = lastBridgeError && lastBridgeError.url === bridgeCandidate.url ? lastBridgeError.key : null;
      els.bridgeNote.hidden = !errForCand && stable && !isMissingPerms && !isRedir && !isHexPub;
      els.bridgeNote.textContent = errForCand
        ? translateKey(errForCand)
        : isMissingPerms
          ? acT('bridgeNoteNoPerm')
          : isHexPub
            ? acT('bridgeNotePublicHex')
            : isRedir
              ? acT('bridgeNoteRedirect')
              : !stable
                ? acT('bridgeNoteQuery')
                : '';

      els.bridgeBtn.hidden = !!errForCand || !!(mr && mr.action === 'allow' && mr.persistence === 'session' && !isMissingPerms);
      els.bridgeAlwaysBtn.hidden = !!errForCand || isRedir || isHexPub || !!(mr && mr.action === 'allow' && mr.persistence === 'local');
      els.bridgeAlwaysBtn.disabled = !stable || isRedir || isHexPub;
      if (!stable || isRedir || isHexPub) els.bridgeAlwaysBtn.title = isHexPub ? acT('bridgeNotePublicHex') : isRedir ? acT('bridgeNoteRedirect') : acT('bridgeNoteQuery');
      else els.bridgeAlwaysBtn.title = acT('bridgeAlwaysTip');
      els.bridgeGrantBtn.hidden = !isMissingPerms;
      els.bridgeBlockBtn.hidden = isBlocked;
      els.bridgeForgetBtn.hidden = !mr;
      els.bridgeEditBtn.hidden = !!errForCand || isRedir || isHexPub || !stable || !origin || AceSites.isExcluded(origin, settings.excludedSites) || AceSites.isExcluded(bridgeCandidate.cdn, settings.excludedSites);
    }
    renderNetDiag(st, redirectBlockedReason);
    renderDenoise(st);
    // обходить нечего: на странице ни один плеер не обрабатывается
    const noDsp =
      !!st &&
      (st.reason === 'nosignal' ||
        st.reason === 'corsavailable' ||
        st.reason === 'conflict' ||
        st.reason === 'unsupported' ||
        st.reason === 'excluded');
    els.abRow.hidden = !allowedHere() || noDsp;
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
    if (tab && tab.id >= 0) api.tabs.sendMessage(tab.id, { type: 'ac-ping' }).catch(() => {});
  }

  api.runtime.onMessage.addListener((msg, sender) => {
    if (!msg || msg.type !== 'ac-live' || !sender.tab || !tab || sender.tab.id !== tab.id) return;
    frames.set(sender.frameId ?? 0, msg);
    renderStatus();
    renderMeter();
  });

  /* --- события контролов --- */

  els.master.addEventListener('change', async () => {
    const on = els.master.checked;
    const nextMode = on ? (settings.lastMode === 'global' && permAll ? 'global' : 'allowlist') : 'disabled';
    settings.enabled = on;
    settings.mode = nextMode;
    try {
      await consent('setMode', nextMode);
    } catch {
      save({ enabled: on, mode: nextMode });
    }
    renderControls();
  });

  els.corsReloadBtn.addEventListener('click', () => {
    if (tab && tab.id >= 0) api.tabs.sendMessage(tab.id, { type: 'ac-cors-reload' }).catch(() => {});
  });

  els.autoCorsSw.addEventListener('change', async () => {
    if (!origin) return;
    try {
      await consent('autoCors', { origin, enabled: els.autoCorsSw.checked });
    } catch (e) {
      flash(String((e && e.message) || e));
    }
  });

  /* A/B: сессионный обход эффектов во всех фреймах вкладки */
  let abBypass = false;
  const renderAb = () => {
    els.abBtn.textContent = abBypass ? acT('abB') : acT('abA');
  };
  els.abBtn.addEventListener('click', () => {
    abBypass = !abBypass;
    if (tab && tab.id >= 0) api.tabs.sendMessage(tab.id, { type: 'ac-ab', value: abBypass }).catch(() => {});
    renderAb();
    renderStatus();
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
    const pe = profileEntry();
    if (pe.profile && pe.key) {
      delete settings.profiles[pe.key];
    } else if (pe.hostname) {
      const e = effective();
      settings.profiles = settings.profiles || {};
      settings.profiles[pe.hostname] = {
        preset: e.preset || 'custom',
        threshold: e.threshold,
        knee: e.knee,
        ratio: e.ratio,
        attack: e.attack,
        release: e.release,
        makeupGain: e.makeupGain,
        limiter: { enabled: !!(e.limiter && e.limiter.enabled), ceiling: e.limiter ? e.limiter.ceiling : -1 },
        voiceDenoise: e.voiceDenoise === true,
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

  function renderDenoise(stOverride) {
    if (!els.denoiseRow || !settings) return;
    const e = effective();
    const on = e.voiceDenoise === true;
    els.denoiseSw.checked = on;
    const st = stOverride !== undefined ? stOverride : bestFrame();
    const d = (st && st.diag) || {};
    let msg = '';
    let cls = 'denoise-state';

    if (abBypass || (st && st.reason === 'ab')) {
      msg = acT('denoiseStatusAb');
      cls = 'denoise-state warn';
    } else if (st && st.reason === 'active') {
      if (st.detailReason === 'isolated_mp4_active') {
        if (d.isoDenoiseFailed) {
          msg = acT('denoiseStatusFailed');
          cls = 'denoise-state warn';
        } else if (on && d.isoDenoiseActive) {
          msg = acT('denoiseStatusActive', {
            mode: acT(d.isoDenoiseMono ? 'denoiseStatusActiveMono' : 'denoiseStatusActiveStereo'),
          });
          cls = 'denoise-state ok';
        } else if (on) {
          msg = acT('denoiseStatusWarming');
          cls = 'denoise-state ok';
        }
      } else {
        // Обычный captureStream backend: честно сообщаем о недоступности без авто-переключения на isolated
        msg = acT('denoiseStatusCaptureStream');
        cls = on ? 'denoise-state warn' : 'denoise-state';
      }
    } else if (on && !(settings.isoAudio && bridgePermissions && bridgePermissions.hasWebReq && bridgePermissions.hasAllUrls)) {
      msg = acT('denoiseStatusNeedIso');
      cls = 'denoise-state warn';
    }

    els.denoiseState.textContent = msg;
    els.denoiseState.className = cls;
    els.denoiseState.hidden = !msg;
  }

  els.denoiseSw.addEventListener('change', () => {
    const val = !!els.denoiseSw.checked;
    const L = layer();
    L.voiceDenoise = val;
    save(layerPatch({ voiceDenoise: val }));
    renderDenoise();
  });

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
    L.preset = 'custom';
    save(layerPatch({ limiter: settings.limiter, preset: 'custom' }));
    renderLimiter();
    refreshPresetSelect();
  });

  els.limCeilInput.addEventListener('input', () => {
    const value = clamp(parseFloat(els.limCeilInput.value), -24, -0.1);
    els.limCeilOut.textContent = `${value.toFixed(1)} ${acT('uDb')}`;
    const L = layer();
    L.limiter = { enabled: els.limSw.checked, ceiling: value };
    L.preset = 'custom';
    save(layerPatch({ limiter: settings.limiter, preset: 'custom' }));
    refreshPresetSelect();
  });

  const renderPresetDesc = activeId => {
    if (!els.presetDesc) return;
    const b = acGetBuiltinPreset(activeId);
    if (b) {
      els.presetDesc.textContent = acT(b.descKey);
    } else if (typeof activeId === 'string' && activeId.startsWith('user:')) {
      els.presetDesc.textContent = acT('presetDescUser');
    } else {
      els.presetDesc.textContent = acT('presetDescCustom');
    }
  };

  const refreshPresetSelect = () => {
    const e = effective();
    let activePreset = typeof e.preset === 'string' && acIsValidPresetId(e.preset, settings.userPresets) ? e.preset : 'custom';
    // Если фактические значения (например после миграции 2.4.2) отличаются от эталона — показываем Custom, не меняя звук
    if (activePreset !== 'custom') {
      const refParams = acGetPresetParams(activePreset, settings.userPresets);
      if (!refParams || !acParamsMatchPreset(e, refParams)) activePreset = 'custom';
    }
    els.preset.textContent = '';

    const gBuiltin = document.createElement('optgroup');
    gBuiltin.label = acT('presetGroupBuiltin');
    for (const p of AC_PRESET_CATALOG) {
      const o = document.createElement('option');
      o.value = p.id;
      o.textContent = acT(p.nameKey);
      gBuiltin.appendChild(o);
    }
    els.preset.appendChild(gBuiltin);

    const oCustom = document.createElement('option');
    oCustom.value = 'custom';
    oCustom.textContent = acT('presetCustom');
    els.preset.appendChild(oCustom);

    const names = settings.userPresets ? Object.keys(settings.userPresets).sort() : [];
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
    els.preset.value = [...els.preset.options].some(o => o.value === activePreset) ? activePreset : 'custom';
    renderPresetDesc(els.preset.value);
  };

  function applyPresetToActiveLayer(presetId) {
    const L = layer();
    if (presetId === 'custom') {
      L.preset = 'custom';
      save(layerPatch({ preset: 'custom' }));
      renderPresetDesc('custom');
      return;
    }
    const params = acGetPresetParams(presetId, settings.userPresets);
    if (!params) {
      L.preset = 'custom';
      save(layerPatch({ preset: 'custom' }));
      renderControls();
      return;
    }
    L.preset = presetId;
    for (const k of Object.keys(RANGES)) L[k] = params[k];
    L.limiter = { ...params.limiter };
    save(layerPatch({ preset: presetId, ...params }));
    renderControls();
  }

  els.preset.addEventListener('change', () => {
    applyPresetToActiveLayer(els.preset.value);
  });

  const showPresetSaveErr = msg => {
    if (!els.presetSaveErr) return;
    els.presetSaveErr.textContent = msg || '';
    els.presetSaveErr.hidden = !msg;
  };

  if (els.presetSaveToggleBtn) {
    els.presetSaveToggleBtn.addEventListener('click', () => {
      const show = els.presetSaveForm.hidden;
      els.presetSaveForm.hidden = !show;
      showPresetSaveErr('');
      if (show) {
        els.presetSaveInput.value = '';
        els.presetSaveInput.focus();
      }
    });
  }
  if (els.presetSaveCancelBtn) {
    els.presetSaveCancelBtn.addEventListener('click', () => {
      els.presetSaveForm.hidden = true;
      showPresetSaveErr('');
    });
  }
  if (els.presetSaveInput) {
    els.presetSaveInput.addEventListener('input', () => showPresetSaveErr(''));
  }
  if (els.presetSaveForm) {
    els.presetSaveForm.addEventListener('submit', async ev => {
      ev.preventDefault();
      const check = acValidateUserPresetName(els.presetSaveInput.value, settings.userPresets);
      if (!check.ok) {
        showPresetSaveErr(acT(check.reason));
        els.presetSaveInput.focus();
        return;
      }
      const name = check.name;
      const e = effective();
      const params = acNormalizePresetParams(e, AC_PRESETS.ffz);
      settings.userPresets = { ...(settings.userPresets || {}), [name]: params };
      const pid = 'user:' + name;
      const L = layer();
      L.preset = pid;
      await save(profActive()
        ? { userPresets: settings.userPresets, profiles: settings.profiles }
        : { userPresets: settings.userPresets, preset: pid });
      els.presetSaveForm.hidden = true;
      els.presetSaveInput.value = '';
      showPresetSaveErr('');
      renderControls();
    });
  }
  if (els.presetResetBtn) {
    els.presetResetBtn.addEventListener('click', () => {
      const cur = els.preset.value;
      const target = acGetBuiltinPreset(cur) ? cur : 'ffz';
      applyPresetToActiveLayer(target);
    });
  }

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
      if (els.preset.value !== 'custom') {
        els.preset.value = 'custom';
        renderPresetDesc('custom');
      }
      const L = layer();
      L[key] = value;
      L.preset = 'custom';
      clearTimeout(saveTimer);
      saveTimer = setTimeout(() => save(layerPatch({ [key]: value, preset: 'custom' })), 120);
    });
    input.addEventListener('change', () => {
      // финальное значение при отпускании — сразу, без дебаунса
      clearTimeout(saveTimer);
      const key = input.dataset.key;
      const value = clamp(parseFloat(input.value), RANGES[key][0], RANGES[key][1]);
      const L = layer();
      L[key] = value;
      L.preset = 'custom';
      save(layerPatch({ [key]: value, preset: 'custom' }));
    });
  }

  els.isoEnableBtn.addEventListener('click', async () => {
    const hasPerms = !!(bridgePermissions && bridgePermissions.hasWebReq && bridgePermissions.hasAllUrls);
    const permPromise = hasPerms
      ? Promise.resolve(true)
      : api.permissions.request({ permissions: ['webRequest', 'webRequestBlocking'], origins: ['*://*/*'] });
    els.isoEnableBtn.disabled = true;
    try {
      const granted = await permPromise;
      if (!granted) {
        flash(acT('permDenied'));
        return;
      }
      await consent('isoAudio', { enabled: true });
      await refreshBridgeState();
    } catch (e) {
      flash(formatBridgeError(e));
    } finally {
      els.isoEnableBtn.disabled = false;
      renderControls();
    }
  });

  els.inspectNetBtn.addEventListener('click', async () => {
    if (!tab || tab.id < 0 || !origin) return;
    const hasWR = !!(bridgePermissions && (bridgePermissions.hasWebReqRead || bridgePermissions.hasWebReq));
    const needOrigin = !permAll && !permHere;
    const req = {};
    if (!hasWR) req.permissions = ['webRequest'];
    if (needOrigin) req.origins = [AceSites.patternFor(origin)];
    const permPromise = !req.permissions && !req.origins
      ? Promise.resolve(true)
      : api.permissions.request(req);
    els.inspectNetBtn.disabled = true;
    els.inspectNetBtn.textContent = acT('inspectNetRunning');
    try {
      const granted = await permPromise;
      if (!granted) {
        flash(acT('permDenied'));
        return;
      }
      lastBridgeError = null;
      await refreshBridgeState();
      const start = await api.runtime.sendMessage({ type: 'ac-netdiag-start', tabId: tab.id, pageOrigin: origin }).catch(() => null);
      if (!start || !start.ok) {
        flash((start && start.error) || acT('permDenied'));
        return;
      }
      netDiagTrace = start.trace || null;
      await api.tabs.sendMessage(tab.id, { type: 'ac-netdiag-probe' }).catch(() => {});
      for (const delay of [350, 800, 1500]) {
        await new Promise(r => setTimeout(r, delay));
        const stRes = await api.runtime.sendMessage({ type: 'ac-netdiag-status', tabId: tab.id }).catch(() => null);
        if (stRes && stRes.ok && stRes.trace) {
          netDiagTrace = stRes.trace;
          const offRes = await api.runtime.sendMessage({ type: 'ac-netdiag-bridge-offer', tabId: tab.id }).catch(() => null);
          if (offRes && offRes.ok) netDiagOffer = offRes.offer || null;
          renderStatus();
          if (netDiagTrace.requestsCount >= 2 && netDiagTrace.chains.some(c => c.finalStatus > 0 || c.errored)) {
            break;
          }
        }
      }
      const stopRes = await api.runtime.sendMessage({ type: 'ac-netdiag-stop', tabId: tab.id }).catch(() => null);
      if (stopRes && stopRes.ok && stopRes.trace) netDiagTrace = stopRes.trace;
      const offFinal = await api.runtime.sendMessage({ type: 'ac-netdiag-bridge-offer', tabId: tab.id }).catch(() => null);
      if (offFinal && offFinal.ok) netDiagOffer = offFinal.offer || null;
    } catch (e) {
      flash(String((e && e.message) || e));
    } finally {
      els.inspectNetBtn.disabled = false;
      els.inspectNetBtn.textContent = acT('inspectNetBtn');
      renderStatus();
    }
  });

  els.copyDiagBtn.addEventListener('click', async () => {
    try {
      let isoDiagRaw = null;
      if (tab && tab.id >= 0) {
        const res = await api.runtime.sendMessage({ type: 'ac-iso-diag', tabId: tab.id }).catch(() => null);
        if (res && res.ok && res.diag) isoDiagRaw = res.diag;
      }
      const payload = buildAnonymizedDiag(isoDiagRaw);
      await navigator.clipboard.writeText(JSON.stringify(payload, null, 2));
      els.copyDiagBtn.textContent = acT('diagCopied');
      setTimeout(() => { els.copyDiagBtn.textContent = acT('copyDiagBtn'); }, 1500);
    } catch {}
  });

  els.optBtn.addEventListener('click', () => {
    if (api.runtime.openOptionsPage) api.runtime.openOptionsPage();
  });

  /* --- уведомление миграции: показать один раз, пока не нажали «понятно» --- */

  async function renderNotice() {
    let v = {};
    try {
      v = await api.storage.local.get({ reloadNotice: false });
    } catch {}
    els.notice.hidden = !v.reloadNotice;
  }
  els.noticeOk.addEventListener('click', () => {
    api.storage.local.set({ reloadNotice: false }).then(renderNotice).catch(() => {});
  });

  /* --- метр --- */

  /* --- чужие изменения настроек: страница настроек рядом, синхронизация --- */
  api.storage.onChanged.addListener((ch, area) => {
    if ((area === 'session' && ch.corsSessionRules) || (area === 'local' && ch.corsPersistentRules)) {
      if (settings) refreshBridgeState().then(renderControls);
      return;
    }
    if (area !== 'sync' || !settings) return;
    const keys = Object.keys(ch);
    // собственные правки ползунков сюда же и приходят — не дёргать ползунки под рукой
    if (keys.every(k => k in RANGES || k === 'preset')) return;
    const next = { ...settings };
    for (const k of keys) next[k] = ch[k].newValue;
    normalizeLocal(next);
    if ('theme' in ch) {
      els.themeSel.value = settings.theme || 'dark';
      applyTheme();
    }
    if ('lang' in ch) {
      els.langSel.value = settings.lang || 'auto';
      applyStaticI18n();
    }
    if (!('allowedSites' in ch || 'mode' in ch || 'excludedSites' in ch)) {
      renderControls();
      return;
    }
    Promise.all([hasAllAccess(), origin ? hasAccess(origin) : Promise.resolve(false)])
      .then(([all, here]) => {
        permAll = all;
        permHere = here;
        renderControls();
        renderFrames();
      })
      .catch(() => renderControls());
  });

  if (api.permissions && api.permissions.onAdded) {
    const syncPermsAndRules = () => {
      if (!settings) return;
      Promise.all([refreshBridgeState(), hasAllAccess(), origin ? hasAccess(origin) : Promise.resolve(false)])
        .then(([, all, here]) => {
          permAll = all;
          permHere = here;
          renderControls();
          renderFrames();
        })
        .catch(() => {});
    };
    api.permissions.onAdded.addListener(syncPermsAndRules);
    api.permissions.onRemoved.addListener(syncPermsAndRules);
  }

  function startMeter() {
    setInterval(ping, 800);
    ping();
    setInterval(renderMeter, 150);
  }

  /* --- старт --- */

  async function init() {
    settings = await api.storage.sync.get(DEFAULTS);
    normalizeLocal(settings);
    await refreshBridgeState();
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
        ({ origin, host } = siteOf(await urlOfTab(t)));
      } catch {
        tab = { id: -1 };
        origin = null;
        host = null;
      }
    } else {
      const tabs = await api.tabs.query({ active: true, currentWindow: true });
      tab = tabs[0] || { id: -1 };
      ({ origin, host } = siteOf(await urlOfTab(tab)));
    }

    permAll = await hasAllAccess();
    permHere = origin ? await hasAccess(origin) : false;
    if (tab && tab.id >= 0) {
      const nd = await api.runtime.sendMessage({ type: 'ac-netdiag-status', tabId: tab.id }).catch(() => null);
      if (nd && nd.ok && nd.trace) netDiagTrace = nd.trace;
      const off = await api.runtime.sendMessage({ type: 'ac-netdiag-bridge-offer', tabId: tab.id }).catch(() => null);
      if (off && off.ok) netDiagOffer = off.offer || null;
    }
    renderControls();
    renderFrames();
    renderNotice();
    startMeter();
  }

  init().catch(e => showBootError(String(e && e.message || e)));
})();
