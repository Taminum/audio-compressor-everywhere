/* ===== USERSCRIPT STORAGE, MIGRATION & BACKUP ADAPTER =====
 * Фрагмент без своей IIFE; зависит от AceSites, AC_DEFAULTS, acNormalizeSettings,
 * acNormalizeUserPresets, AC_RANGES, AC_PRESETS, AC_LIMITER_DEFAULT.
 *
 * Разделение схем и граница доверия:
 *   - userscript хранит состояние ТОЛЬКО в защищённом GM storage ('ace_userscript_v1');
 *   - page localStorage не используется для чтения/записи разрешений или global;
 *   - при недоступности или ошибке чтения GM storage — fail closed (захват выключен);
 *   - прежний ключ 1.2.x 'settings' читается только из GM (read-only); старый ключ
 *     page localStorage ('__acSettings') может быть прочитан ТОЛЬКО при явном клике
 *     импорта и переносит лишь параметры DSP и позицию кнопки без прав сайтов.
 */

const AC_US_STORAGE_KEY = 'ace_userscript_v1';
const AC_US_LEGACY_KEY = 'settings';
const AC_US_LEGACY_LS_KEY = '__acSettings';

function acUsDefaultExclusions() {
  return typeof AceSites !== 'undefined' && AceSites && Array.isArray(AceSites.DEFAULT_EXCLUSIONS)
    ? [...AceSites.DEFAULT_EXCLUSIONS]
    : [...AC_BLOCKLIST];
}

function acUsCleanHostList(list) {
  if (typeof AceSites !== 'undefined' && AceSites && typeof AceSites.cleanHosts === 'function') {
    return AceSites.cleanHosts(list);
  }
  if (!Array.isArray(list)) return [];
  return [...new Set(list.filter(x => typeof x === 'string' && x.trim()).map(x => x.trim().toLowerCase()))];
}

function acUsCleanOriginsList(list) {
  if (typeof AceSites !== 'undefined' && AceSites && typeof AceSites.clean === 'function') {
    return AceSites.clean(list);
  }
  if (!Array.isArray(list)) return [];
  return [...new Set(list.filter(x => typeof x === 'string' && /^https?:\/\//i.test(x)))];
}

function acUsNormalizeProfiles(rawProfiles) {
  const out = {};
  if (!rawProfiles || typeof rawProfiles !== 'object' || Array.isArray(rawProfiles)) return out;
  for (const k of Object.keys(rawProfiles)) {
    if (!k || k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    const p = rawProfiles[k];
    if (!p || typeof p !== 'object' || Array.isArray(p)) continue;
    const entry = {};
    for (const [param, [min, max]] of Object.entries(AC_RANGES)) {
      if (p[param] !== undefined) entry[param] = acClamp(p[param], min, max);
    }
    if (p.limiter && typeof p.limiter === 'object') {
      entry.limiter = acNormalizeLimiter(p.limiter, AC_LIMITER_DEFAULT);
    }
    if (typeof p.preset === 'string') entry.preset = p.preset;
    out[k.toLowerCase()] = entry;
  }
  return out;
}

function acUsSanitizeState(raw, fallbackExcludedToDefaults) {
  const norm = acNormalizeSettings(raw);
  const excl = Array.isArray(norm.excludedSites)
    ? acUsCleanHostList(norm.excludedSites)
    : fallbackExcludedToDefaults
      ? acUsDefaultExclusions()
      : null;
  const uiPos =
    norm.uiPos && Number.isFinite(norm.uiPos.left) && Number.isFinite(norm.uiPos.top)
      ? { left: Math.round(norm.uiPos.left), top: Math.round(norm.uiPos.top) }
      : null;

  return {
    usSchema: 1,
    enabled: norm.enabled,
    mode: norm.mode === 'global' || norm.mode === 'disabled' ? norm.mode : 'allowlist',
    lastMode: norm.lastMode === 'global' ? 'global' : 'allowlist',
    allowedSites: acUsCleanOriginsList(norm.allowedSites),
    excludedSites: excl !== null ? excl : acUsDefaultExclusions(),
    preset: norm.preset,
    threshold: norm.threshold,
    knee: norm.knee,
    ratio: norm.ratio,
    attack: norm.attack,
    release: norm.release,
    makeupGain: norm.makeupGain,
    limiter: { ...norm.limiter },
    userPresets: { ...norm.userPresets },
    profiles: acUsNormalizeProfiles(norm.profiles),
    lang: norm.lang,
    theme: norm.theme,
    uiPos,
    panelOpen: !!(raw && raw.panelOpen === true),
    migratedNoticeDismissed: !!(raw && raw.migratedNoticeDismissed === true),
  };
}

function acUsIsLegacyObject(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
  return (
    'threshold' in obj ||
    'preset' in obj ||
    'schemaVersion' in obj ||
    'profiles' in obj ||
    'userPresets' in obj ||
    'disabledSites' in obj
  );
}

function acUsParseJsonRaw(val) {
  if (val === null || val === undefined || val === '') return { empty: true, ok: true, data: null };
  if (typeof val === 'object') return { empty: false, ok: !Array.isArray(val), data: val };
  if (typeof val !== 'string') return { empty: false, ok: false, data: null };
  try {
    const d = JSON.parse(val);
    if (!d || typeof d !== 'object' || Array.isArray(d)) return { empty: false, ok: false, data: null };
    return { empty: false, ok: true, data: d };
  } catch {
    return { empty: false, ok: false, data: null };
  }
}

function acUsSafeFailClosedState() {
  return acUsSanitizeState({ mode: 'disabled', enabled: false, lastMode: 'allowlist', allowedSites: [] }, true);
}

// Явный импорт ТОЛЬКО DSP/UI-позиции из page localStorage (1.2.x) без доверия правам сайтов/global
function acUsReadLegacyPageDsp(ls) {
  if (!ls || typeof ls.getItem !== 'function') return { found: false, corrupt: false, dsp: null };
  let rawStr = null;
  try { rawStr = ls.getItem(AC_US_LEGACY_LS_KEY); } catch { return { found: false, corrupt: false, dsp: null }; }
  const parsed = acUsParseJsonRaw(rawStr);
  if (parsed.empty) return { found: false, corrupt: false, dsp: null };
  if (!parsed.ok || !acUsIsLegacyObject(parsed.data)) return { found: true, corrupt: true, dsp: null };
  const d = parsed.data;
  const safeSan = acUsSanitizeState(
    {
      preset: d.preset,
      threshold: d.threshold,
      knee: d.knee,
      ratio: d.ratio,
      attack: d.attack,
      release: d.release,
      makeupGain: d.makeupGain,
      limiter: d.limiter,
      userPresets: d.userPresets,
      profiles: d.profiles,
      lang: d.lang,
      theme: d.theme,
      uiPos: d.uiPos,
    },
    true,
  );
  return {
    found: true,
    corrupt: false,
    dsp: {
      preset: safeSan.preset,
      threshold: safeSan.threshold,
      knee: safeSan.knee,
      ratio: safeSan.ratio,
      attack: safeSan.attack,
      release: safeSan.release,
      makeupGain: safeSan.makeupGain,
      limiter: safeSan.limiter,
      userPresets: safeSan.userPresets,
      profiles: safeSan.profiles,
      lang: safeSan.lang,
      theme: safeSan.theme,
      uiPos: safeSan.uiPos,
    },
  };
}

function acUsCreateStorage(opts) {
  const o = opts || {};
  const gmGet = typeof o.gmGet === 'function' ? o.gmGet : (k, fb) => (typeof GM_getValue === 'function' ? GM_getValue(k, fb) : fb);
  const gmSet = typeof o.gmSet === 'function' ? o.gmSet : (k, v) => { if (typeof GM_setValue === 'function') GM_setValue(k, v); };
  const hasGm = typeof o.hasGm === 'boolean' ? o.hasGm : typeof GM_getValue === 'function' && typeof GM_setValue === 'function';

  const readGmKey = key => {
    try {
      return { ok: true, value: gmGet(key, null) };
    } catch {
      return { ok: false, value: null };
    }
  };

  const load = () => {
    if (!hasGm) {
      return {
        settings: acUsSafeFailClosedState(),
        migratedFromLegacy: false,
        legacyCorrupt: false,
        primaryCorrupt: false,
        gmUnavailable: true,
        gmReadFailed: false,
      };
    }

    const gmPrim = readGmKey(AC_US_STORAGE_KEY);
    if (!gmPrim.ok) {
      return {
        settings: acUsSafeFailClosedState(),
        migratedFromLegacy: false,
        legacyCorrupt: false,
        primaryCorrupt: false,
        gmUnavailable: false,
        gmReadFailed: true,
      };
    }

    const primary = acUsParseJsonRaw(gmPrim.value);
    if (!primary.empty && primary.ok && primary.data.usSchema === 1) {
      return {
        settings: acUsSanitizeState(primary.data, true),
        migratedFromLegacy: false,
        legacyCorrupt: false,
        primaryCorrupt: false,
        gmUnavailable: false,
        gmReadFailed: false,
      };
    }

    const meta = {
      migratedFromLegacy: false,
      legacyCorrupt: false,
      primaryCorrupt: !primary.empty && !primary.ok,
      gmUnavailable: false,
      gmReadFailed: false,
    };

    const gmLeg = readGmKey(AC_US_LEGACY_KEY);
    if (!gmLeg.ok) {
      return { settings: acUsSafeFailClosedState(), ...meta, gmReadFailed: true };
    }

    const legacyRaw = acUsParseJsonRaw(gmLeg.value);
    if (!legacyRaw.empty) {
      if (!legacyRaw.ok || !acUsIsLegacyObject(legacyRaw.data)) {
        meta.legacyCorrupt = true;
        return { settings: acUsSanitizeState({}, true), ...meta };
      }
      const leg = legacyRaw.data;
      const mergedExcl = acUsCleanHostList([...acUsDefaultExclusions(), ...(Array.isArray(leg.disabledSites) ? leg.disabledSites : [])]);
      const safeMode = leg.enabled === false ? 'disabled' : 'allowlist';
      const migrated = acUsSanitizeState(
        {
          ...leg,
          mode: safeMode,
          lastMode: 'allowlist',
          allowedSites: [],
          excludedSites: mergedExcl,
          panelOpen: false,
        },
        true,
      );
      meta.migratedFromLegacy = true;
      return { settings: migrated, ...meta };
    }

    return { settings: acUsSanitizeState({ mode: 'allowlist', allowedSites: [] }, true), ...meta };
  };

  const save = state => {
    if (!hasGm) return false;
    const clean = acUsSanitizeState(state, true);
    const raw = JSON.stringify(clean);
    try {
      gmSet(AC_US_STORAGE_KEY, raw);
      return true;
    } catch {
      return false;
    }
  };

  return { load, save, hasGm };
}

function acUsExportBackup(settings, includeProfiles) {
  const clean = acUsSanitizeState(settings, true);
  if (!includeProfiles) clean.profiles = {};
  return JSON.stringify(
    {
      aceBackupVersion: 1,
      source: 'ace-userscript',
      exportedAt: new Date().toISOString(),
      settings: clean,
    },
    null,
    2,
  );
}

function acUsParseBackup(jsonText) {
  if (typeof jsonText !== 'string' || !jsonText.trim()) return { ok: false, reason: 'empty' };
  let raw;
  try {
    raw = JSON.parse(jsonText);
  } catch {
    return { ok: false, reason: 'invalid_json' };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, reason: 'bad_format' };
  const body = raw.settings && typeof raw.settings === 'object' && !Array.isArray(raw.settings) ? raw.settings : raw;
  const recognized =
    raw.aceBackupVersion === 1 ||
    body.usSchema === 1 ||
    'preset' in body ||
    'threshold' in body ||
    'userPresets' in body ||
    'profiles' in body ||
    'allowedSites' in body;
  if (!recognized) return { ok: false, reason: 'bad_format' };

  const incoming = acUsSanitizeState(body, false);
  const requestedMode = body.mode === 'global' ? 'global' : incoming.mode;
  return {
    ok: true,
    incoming,
    requestedMode,
    needsGlobalConfirm: requestedMode === 'global',
    summary: {
      preset: incoming.preset,
      enabled: requestedMode !== 'disabled',
      limiter: incoming.limiter,
      profilesCount: Object.keys(incoming.profiles).length,
      userPresetsCount: Object.keys(incoming.userPresets).length,
      allowedCount: incoming.allowedSites.length,
      excludedCount: incoming.excludedSites.length,
    },
  };
}

function acUsApplyBackup(current, parsed, opts) {
  if (!parsed || !parsed.ok) return null;
  const strategy = opts && opts.strategy === 'merge' ? 'merge' : 'replace';
  const confirmGlobal = !!(opts && opts.confirmGlobal === true);
  const inc = parsed.incoming;
  const nextMode = inc.mode === 'global' && !confirmGlobal ? 'allowlist' : inc.mode;

  if (strategy === 'replace') {
    return acUsSanitizeState(
      {
        ...inc,
        mode: nextMode,
        enabled: nextMode !== 'disabled',
        lastMode: nextMode === 'global' ? 'global' : 'allowlist',
      },
      true,
    );
  }

  // merge: дополняем пресеты, профили, белый список и исключения, не затирая существующие ключи пользователя
  const cur = acUsSanitizeState(current, true);
  return acUsSanitizeState(
    {
      ...cur,
      userPresets: { ...inc.userPresets, ...cur.userPresets },
      profiles: { ...inc.profiles, ...cur.profiles },
      allowedSites: acUsCleanOriginsList([...cur.allowedSites, ...inc.allowedSites]),
      excludedSites: acUsCleanHostList([...cur.excludedSites, ...inc.excludedSites]),
      mode: nextMode === 'global' && confirmGlobal ? 'global' : cur.mode,
      enabled: (nextMode === 'global' && confirmGlobal ? 'global' : cur.mode) !== 'disabled',
    },
    true,
  );
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    AC_US_STORAGE_KEY,
    AC_US_LEGACY_KEY,
    acUsSanitizeState,
    acUsReadLegacyPageDsp,
    acUsCreateStorage,
    acUsExportBackup,
    acUsParseBackup,
    acUsApplyBackup,
  };
}
