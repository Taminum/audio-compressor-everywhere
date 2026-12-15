/* ===== CORE: единый каталог пресетов, диапазонов и нормализации =====
 * Фрагмент без своей IIFE: собирается сборщиком в Firefox-движок,
 * подключается в background/popup/options и в будущие Chromium/Userscript адаптеры.
 * Все встроенные пресеты содержат полный DSP-вектор (включая makeupGain и limiter).
 */

const AC_RANGES = {
  threshold: [-60, 0],
  knee: [0, 40],
  ratio: [1, 20],
  attack: [0, 1],
  release: [0.05, 1],
  makeupGain: [0, 24],
};

const AC_LIMITER_RANGES = {
  ceiling: [-24, -0.1],
};

const AC_LIMITER_DEFAULT = { enabled: false, ceiling: -1 };

function acClamp(v, min, max) {
  v = Number(v);
  if (!Number.isFinite(v)) return min;
  return Math.min(max, Math.max(min, v));
}

function acNormalizeLimiter(raw, fallback) {
  const fb = fallback && typeof fallback === 'object' ? fallback : AC_LIMITER_DEFAULT;
  if (!raw || typeof raw !== 'object') {
    return { enabled: fb.enabled === true, ceiling: acClamp(fb.ceiling ?? -1, AC_LIMITER_RANGES.ceiling[0], AC_LIMITER_RANGES.ceiling[1]) };
  }
  return {
    enabled: raw.enabled === true,
    ceiling: typeof raw.ceiling === 'number' && Number.isFinite(raw.ceiling)
      ? acClamp(raw.ceiling, AC_LIMITER_RANGES.ceiling[0], AC_LIMITER_RANGES.ceiling[1])
      : acClamp(fb.ceiling ?? -1, AC_LIMITER_RANGES.ceiling[0], AC_LIMITER_RANGES.ceiling[1]),
  };
}

// Встроенные пресеты неизменяемы; existing ffz/soft/hard сохранены 1:1 по параметрам 2.4.2.
const AC_PRESET_CATALOG = [
  {
    id: 'ffz',
    builtin: true,
    nameKey: 'presetStandard',
    descKey: 'presetDescStandard',
    params: { threshold: -50, knee: 40, ratio: 12, attack: 0, release: 0.25, makeupGain: 0, limiter: { enabled: false, ceiling: -1 } },
  },
  {
    id: 'soft',
    builtin: true,
    nameKey: 'presetSoft',
    descKey: 'presetDescSoft',
    params: { threshold: -35, knee: 30, ratio: 4, attack: 0.005, release: 0.3, makeupGain: 0, limiter: { enabled: false, ceiling: -1 } },
  },
  {
    id: 'hard',
    builtin: true,
    nameKey: 'presetFirm',
    descKey: 'presetDescFirm',
    params: { threshold: -55, knee: 40, ratio: 16, attack: 0, release: 0.15, makeupGain: 0, limiter: { enabled: false, ceiling: -1 } },
  },
  {
    id: 'dialogue',
    builtin: true,
    nameKey: 'presetDialogue',
    descKey: 'presetDescDialogue',
    params: { threshold: -36, knee: 24, ratio: 5, attack: 0.012, release: 0.22, makeupGain: 2, limiter: { enabled: true, ceiling: -1 } },
  },
  {
    id: 'cinema',
    builtin: true,
    nameKey: 'presetCinema',
    descKey: 'presetDescCinema',
    params: { threshold: -32, knee: 30, ratio: 6, attack: 0.015, release: 0.45, makeupGain: 1, limiter: { enabled: true, ceiling: -1 } },
  },
  {
    id: 'voice',
    builtin: true,
    nameKey: 'presetVoice',
    descKey: 'presetDescVoice',
    params: { threshold: -42, knee: 20, ratio: 8, attack: 0.005, release: 0.18, makeupGain: 3, limiter: { enabled: true, ceiling: -1 } },
  },
  {
    id: 'night',
    builtin: true,
    nameKey: 'presetNight',
    descKey: 'presetDescNight',
    params: { threshold: -48, knee: 30, ratio: 10, attack: 0.002, release: 0.25, makeupGain: 0, limiter: { enabled: true, ceiling: -3 } },
  },
];

const AC_PRESET_ORDER = AC_PRESET_CATALOG.map(p => p.id);

const AC_FORBIDDEN_PRESET_KEYS = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'toString',
  'valueOf',
  'hasOwnProperty',
]);

function acIsOwnKey(obj, key) {
  return !!(obj && typeof obj === 'object' && Object.prototype.hasOwnProperty.call(obj, key));
}

const AC_PRESETS = Object.assign(
  Object.create(null),
  Object.fromEntries(
    AC_PRESET_CATALOG.map(p => [p.id, { ...p.params, limiter: { ...p.params.limiter } }]),
  ),
);

function acClonePresetParams(p) {
  return {
    threshold: p.threshold,
    knee: p.knee,
    ratio: p.ratio,
    attack: p.attack,
    release: p.release,
    makeupGain: p.makeupGain,
    limiter: { enabled: !!(p.limiter && p.limiter.enabled), ceiling: p.limiter ? p.limiter.ceiling : -1 },
  };
}

function acNormalizePresetParams(raw, fallback) {
  const fb = fallback && typeof fallback === 'object' ? fallback : AC_PRESETS.ffz;
  const src = raw && typeof raw === 'object' ? raw : {};
  const out = {};
  for (const [k, [min, max]] of Object.entries(AC_RANGES)) {
    const v = src[k] !== undefined ? src[k] : fb[k];
    out[k] = acClamp(v !== undefined ? v : min, min, max);
  }
  out.limiter = acNormalizeLimiter(src.limiter, fb.limiter || AC_LIMITER_DEFAULT);
  return out;
}

function acGetBuiltinPreset(id) {
  if (typeof id !== 'string') return null;
  return AC_PRESET_CATALOG.find(p => p.id === id) || null;
}

function acGetPresetParams(id, userPresets) {
  if (typeof id !== 'string') return null;
  const b = acGetBuiltinPreset(id);
  if (b) return acClonePresetParams(b.params);
  if (id.startsWith('user:')) {
    const name = id.slice(5);
    if (!name || AC_FORBIDDEN_PRESET_KEYS.has(name)) return null;
    const up = acIsOwnKey(userPresets, name) ? userPresets[name] : null;
    if (up && typeof up === 'object') return acNormalizePresetParams(up, AC_PRESETS.ffz);
  }
  return null;
}

function acIsValidPresetId(id, userPresets) {
  if (typeof id !== 'string') return false;
  if (id === 'custom' || acIsOwnKey(AC_PRESETS, id)) return true;
  if (id.startsWith('user:')) {
    const name = id.slice(5);
    return !!(name && !AC_FORBIDDEN_PRESET_KEYS.has(name) && acIsOwnKey(userPresets, name));
  }
  return false;
}

function acValidateUserPresetName(rawName, userPresets, currentName) {
  const name = typeof rawName === 'string' ? rawName.trim() : '';
  if (!name) return { ok: false, name: '', reason: 'presetErrEmpty' };
  if (name.length > 40) return { ok: false, name: name.slice(0, 40), reason: 'presetErrEmpty' };
  if (AC_FORBIDDEN_PRESET_KEYS.has(name)) return { ok: false, name, reason: 'presetErrReserved' };
  const cur = typeof currentName === 'string' ? currentName : null;
  if (name !== cur && acIsOwnKey(userPresets, name)) {
    return { ok: false, name, reason: 'presetErrExists' };
  }
  return { ok: true, name, reason: null };
}

function acParamsMatchPreset(actual, expected) {
  if (!actual || !expected) return false;
  for (const k of Object.keys(AC_RANGES)) {
    const a = Number(actual[k]);
    const b = Number(expected[k]);
    if (!Number.isFinite(a) || !Number.isFinite(b) || Math.abs(a - b) > 1e-4) return false;
  }
  const limA = acNormalizeLimiter(actual.limiter, AC_LIMITER_DEFAULT);
  const limB = acNormalizeLimiter(expected.limiter, AC_LIMITER_DEFAULT);
  if (limA.enabled !== limB.enabled) return false;
  if (limA.enabled && Math.abs(limA.ceiling - limB.ceiling) > 1e-4) return false;
  return true;
}

function acNormalizeUserPresets(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const name of Object.keys(raw)) {
    const val = raw[name];
    const cleanName = typeof name === 'string' ? name.trim() : '';
    if (!cleanName || cleanName.length > 40 || AC_FORBIDDEN_PRESET_KEYS.has(cleanName)) continue;
    if (acIsOwnKey(out, cleanName)) continue; // не перезаписываем существующий при коллизии после trim
    if (!val || typeof val !== 'object' || Array.isArray(val)) continue;
    out[cleanName] = acNormalizePresetParams(val, AC_PRESETS.ffz);
  }
  return out;
}

/* Разбор host/hostname для ключей profiles с обратной совместимостью старых host:port записей.
 * Приоритет при конфликте (ТЗ 2.5): более специфичный точный ключ host:port (если уже существует
 * для нестандартного порта) побеждает на своём порту; иначе используется единый hostname.
 * Новые профили всегда создаются под hostname. */
function acParseProfileHost(hostOrUrl) {
  if (typeof hostOrUrl !== 'string' || !hostOrUrl.trim()) return { exactHost: null, hostname: null };
  const s = hostOrUrl.trim();
  try {
    const u = s.includes('://') ? new URL(s) : new URL('https://' + s);
    const exactHost = u.host ? u.host.toLowerCase() : null;
    const hostname = u.hostname ? u.hostname.toLowerCase() : null;
    return { exactHost, hostname };
  } catch {
    const lower = s.toLowerCase();
    return { exactHost: lower, hostname: lower.replace(/:\d+$/, '') };
  }
}

function acResolveProfileEntry(profiles, hostOrUrl) {
  const { exactHost, hostname } = acParseProfileHost(hostOrUrl);
  if (!hostname) return { key: null, hostname: null, exactHost: null, profile: null, legacyPortKey: false };
  const map = profiles && typeof profiles === 'object' && !Array.isArray(profiles) ? profiles : null;
  if (map && exactHost && exactHost !== hostname && Object.prototype.hasOwnProperty.call(map, exactHost) && map[exactHost]) {
    return { key: exactHost, hostname, exactHost, profile: map[exactHost], legacyPortKey: true };
  }
  if (map && Object.prototype.hasOwnProperty.call(map, hostname) && map[hostname]) {
    return { key: hostname, hostname, exactHost, profile: map[hostname], legacyPortKey: false };
  }
  return { key: hostname, hostname, exactHost, profile: null, legacyPortKey: false };
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    AC_RANGES,
    AC_LIMITER_RANGES,
    AC_LIMITER_DEFAULT,
    AC_FORBIDDEN_PRESET_KEYS,
    AC_PRESET_CATALOG,
    AC_PRESET_ORDER,
    AC_PRESETS,
    acIsOwnKey,
    acClamp,
    acNormalizeLimiter,
    acClonePresetParams,
    acNormalizePresetParams,
    acGetBuiltinPreset,
    acGetPresetParams,
    acIsValidPresetId,
    acValidateUserPresetName,
    acParamsMatchPreset,
    acNormalizeUserPresets,
    acParseProfileHost,
    acResolveProfileEntry,
  };
}
