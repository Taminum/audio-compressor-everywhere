/* ===== CHROMIUM MV3: политика вкладок, профили, навигация и совместимый backup =====
 * Работает в Service Worker (importScripts), Popup, Options и в Node unit-тестах.
 * Не хранит историю просмотров, URL или streamId; работает только с текущим origin вкладки.
 */

const AC_CR_STORAGE_KEY = 'ace_chromium_v1';
const AC_CR_SESSION_KEY = 'ace_cr_sessions';

function crDefaultExclusions() {
  return typeof AceSites !== 'undefined' && AceSites && Array.isArray(AceSites.DEFAULT_EXCLUSIONS)
    ? [...AceSites.DEFAULT_EXCLUSIONS]
    : [...AC_BLOCKLIST];
}

function crCleanHostList(list) {
  if (typeof AceSites !== 'undefined' && AceSites && typeof AceSites.cleanHosts === 'function') {
    return AceSites.cleanHosts(list);
  }
  if (!Array.isArray(list)) return [];
  return [...new Set(list.filter(x => typeof x === 'string' && x.trim()).map(x => x.trim().toLowerCase()))];
}

function crEffectiveExclusions(state) {
  if (state && Array.isArray(state.excludedSites)) return crCleanHostList(state.excludedSites);
  return crDefaultExclusions();
}

function crNormalizeProfiles(rawProfiles) {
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

function crNormalizeState(raw) {
  const norm = acNormalizeSettings(raw);
  const excl =
    raw && Array.isArray(raw.excludedSites)
      ? crCleanHostList(raw.excludedSites)
      : crDefaultExclusions();
  return {
    crSchema: 1,
    preset: norm.preset,
    threshold: norm.threshold,
    knee: norm.knee,
    ratio: norm.ratio,
    attack: norm.attack,
    release: norm.release,
    makeupGain: norm.makeupGain,
    limiter: { ...norm.limiter },
    userPresets: { ...norm.userPresets },
    profiles: crNormalizeProfiles(norm.profiles),
    excludedSites: excl,
    lang: norm.lang,
    theme: norm.theme,
  };
}

function crInspectUrl(url) {
  if (typeof url !== 'string' || !url.trim()) {
    return { ok: false, reason: 'missing_url', origin: null, hostname: '', host: '' };
  }
  const origin = typeof AceSites !== 'undefined' && AceSites ? AceSites.originOf(url) : null;
  if (!origin) {
    try {
      const u = new URL(url);
      if (u.protocol === 'http:' || u.protocol === 'https:') {
        if (!u.username && !u.password && u.origin !== 'null') {
          return { ok: true, origin: u.origin, hostname: u.hostname.toLowerCase(), host: u.host.toLowerCase() };
        }
      }
    } catch {}
    return { ok: false, reason: 'unsupported_url', origin: null, hostname: '', host: '' };
  }
  try {
    const u = new URL(origin);
    return { ok: true, origin: u.origin, hostname: u.hostname.toLowerCase(), host: u.host.toLowerCase() };
  } catch {
    return { ok: false, reason: 'unsupported_url', origin: null, hostname: '', host: '' };
  }
}

function crIsExcludedHost(originOrUrl, excludedSites) {
  if (!originOrUrl) return false;
  const info = crInspectUrl(originOrUrl);
  const targetOrigin = info.ok ? info.origin : null;
  if (targetOrigin && typeof AceSites !== 'undefined' && AceSites && typeof AceSites.isExcluded === 'function') {
    return AceSites.isExcluded(targetOrigin, excludedSites);
  }
  const host = info.ok ? info.hostname : String(originOrUrl).toLowerCase();
  if (!host) return false;
  return excludedSites.some(h => host === h || host.endsWith('.' + h));
}

function crEvaluateTabAccess(url, state, opts) {
  const force = !!(opts && opts.force === true);
  const info = crInspectUrl(url);
  if (!info.ok) return { allowed: false, reason: info.reason, origin: null, hostname: '', host: '' };
  const excl = crEffectiveExclusions(state);
  if (!force && crIsExcludedHost(info.origin, excl)) {
    return { allowed: false, reason: 'excluded', origin: info.origin, hostname: info.hostname, host: info.host };
  }
  return { allowed: true, reason: 'ok', origin: info.origin, hostname: info.hostname, host: info.host };
}

function crResolveEffective(state, host) {
  const clean = crNormalizeState(state);
  const resolved = acResolveProfileEntry(clean.profiles, host || '');
  const eff = resolved.profile ? acApplyProfileOver({ ...clean, enabled: true }, resolved.profile) : { ...clean, enabled: true };
  return { eff, isOwnProfile: !!resolved.profile, profileKey: resolved.key || '' };
}

/* Проверка навигации активной захваченной вкладки (activeTab без host_permissions/tabs):
 * - Если вкладка ушла на cross-origin, браузер немедленно отзывает activeTab -> tab.url становится пустым.
 * - Останавливаем захват при отсутствии url на navigation/loading, смене origin, или попадании в excludedSites.
 * - Игнорируем служебное изменение mutedInfo без перехода страницы. */
function crShouldStopOnNav(session, changeInfo, tab, excludedSites) {
  if (!session) return { stop: false, reason: '' };
  const ch = changeInfo || {};
  const hasNavEvent = typeof ch.url === 'string' || ch.status === 'loading' || ch.status === 'complete';
  if (!hasNavEvent) return { stop: false, reason: '' };

  const curUrl = typeof ch.url === 'string' ? ch.url : tab && typeof tab.url === 'string' ? tab.url : '';
  if (!curUrl) {
    // Без activeTab после навигации URL скрыт браузером => ушли с origin сессии (cross-origin или chrome://)
    return { stop: true, reason: 'origin_revoked' };
  }
  const info = crInspectUrl(curUrl);
  if (!info.ok) return { stop: true, reason: 'unsupported_url' };
  if (session.origin && info.origin !== session.origin) {
    return { stop: true, reason: 'origin_changed' };
  }
  if (!session.forced && crIsExcludedHost(info.origin, Array.isArray(excludedSites) ? excludedSites : crDefaultExclusions())) {
    return { stop: true, reason: 'excluded' };
  }
  return { stop: false, reason: '' };
}

function crExportBackup(state, includeProfiles) {
  const clean = crNormalizeState(state);
  if (!includeProfiles) clean.profiles = {};
  return JSON.stringify(
    {
      aceBackupVersion: 1,
      source: 'ace-chromium-mv3',
      exportedAt: new Date().toISOString(),
      settings: clean,
    },
    null,
    2,
  );
}

function crParseBackup(jsonText) {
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
    body.crSchema === 1 ||
    'preset' in body ||
    'threshold' in body ||
    'userPresets' in body ||
    'profiles' in body ||
    'excludedSites' in body;
  if (!recognized) return { ok: false, reason: 'bad_format' };

  const incoming = crNormalizeState(body);
  return {
    ok: true,
    incoming,
    summary: {
      preset: incoming.preset,
      limiter: incoming.limiter,
      profilesCount: Object.keys(incoming.profiles).length,
      userPresetsCount: Object.keys(incoming.userPresets).length,
      excludedCount: incoming.excludedSites.length,
    },
  };
}

function crApplyBackup(current, parsed, strategy) {
  if (!parsed || !parsed.ok) return null;
  const inc = parsed.incoming;
  if (strategy !== 'merge') return crNormalizeState(inc);
  const cur = crNormalizeState(current);
  return crNormalizeState({
    ...cur,
    userPresets: { ...inc.userPresets, ...cur.userPresets },
    profiles: { ...inc.profiles, ...cur.profiles },
    excludedSites: crCleanHostList([...cur.excludedSites, ...inc.excludedSites]),
  });
}

function crSanitizeDiag(raw) {
  const d = raw && typeof raw === 'object' ? raw : {};
  return {
    variant: 'chromium-mv3',
    backend: 'tabCapture-offscreen',
    version: typeof d.version === 'string' ? d.version : '',
    activeTabCaptured: !!d.activeTabCaptured,
    abBypass: !!d.abBypass,
    tabMuted: !!d.tabMuted,
    isExcludedSite: !!d.isExcludedSite,
    hasOwnProfile: !!d.hasOwnProfile,
    activeSessionsCount: Math.max(0, Math.trunc(Number(d.activeSessionsCount) || 0)),
    offscreenOpen: !!d.offscreenOpen,
    ctxState: typeof d.ctxState === 'string' ? d.ctxState : 'idle',
    preset: typeof d.preset === 'string' ? d.preset : 'ffz',
    limiterEnabled: !!d.limiterEnabled,
    lastStopReason: typeof d.lastStopReason === 'string' ? d.lastStopReason : '',
  };
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    AC_CR_STORAGE_KEY,
    AC_CR_SESSION_KEY,
    crDefaultExclusions,
    crNormalizeState,
    crEffectiveExclusions,
    crInspectUrl,
    crIsExcludedHost,
    crEvaluateTabAccess,
    crResolveEffective,
    crShouldStopOnNav,
    crExportBackup,
    crParseBackup,
    crApplyBackup,
    crSanitizeDiag,
  };
}
