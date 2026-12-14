/* ===== CORE: настройки, пресеты, валидация, миграция =====
 * Фрагмент без своей IIFE: собирается сборщиком внутрь адаптера
 * (расширение или userscript). Префикс ac* — чтобы не конфликтовать
 * с кодом адаптера в общей области видимости.
 */

// текущие настройки; адаптер заполняет через acSetSettings()
let s = null;

// версия подставляется сборщиком из src/version.json
const AC_VERSION = '__AC_VERSION__';

const AC_DEFAULTS = {
  schemaVersion: 2,
  enabled: true,
  disabledSites: [],
  preset: 'ffz',
  threshold: -50,
  knee: 40,
  ratio: 12,
  attack: 0,
  release: 0.25,
  makeupGain: 0,
  // v1.2: выходной лимитер, по умолчанию выключен (текущий звук не меняется)
  limiter: { enabled: false, ceiling: -1 },
  // v1.2: переопределения по hostname (P1), по умолчанию пусто
  profiles: {},
  // v1.2: пользовательские пресеты { имя: {threshold,...} } (ТЗ §3 P1)
  userPresets: {},
  // v1.2: сайты из встроенного DRM-списка, где владелец явно попросил
  // попробовать компрессию (автоматически не обходятся, ТЗ §3 P2)
  forceSites: [],
  // v1.2: интерфейс (ТЗ §4.1): 'auto'|'ru'|'en' и тема 'dark'|'light'|'system'
  lang: 'auto',
  theme: 'dark',
  // позиция плавающей кнопки userscript
  uiPos: null,
  // 2.0: явное согласие по origin («белый список») — только для Firefox-движка.
  // Точные origin («https://example.com»), без wildcard: поддомен заводится
  // отдельной записью. После миграции с 1.x остаётся пустым: прежние
  // глобальные разрешения не равнозначны явно выданному согласию.
  allowedSites: [],
  // 2.1: режим ('allowlist' | 'global' | 'disabled'), предыдущий активный режим,
  // исключения глобального режима (hostname) и экспериментальный auto-CORS по origin.
  mode: 'allowlist',
  lastMode: 'allowlist',
  excludedSites: null,
  autoCorsGlobal: false,
  autoCorsSites: [],
  // 2.4: изолированная обработка progressive MP4 аудио в контексте расширения (без модификации ACAO)
  isoAudio: false,
  // 2.2: экспериментальный CORS-мост (только явно согласованные точные ресурсы { page, cdn, url })
  corsBridgeRules: [],
};

// встроенные пресеты неизменяемы (ТЗ §3 P1)
const AC_PRESETS = {
  ffz: { threshold: -50, knee: 40, ratio: 12, attack: 0, release: 0.25 },
  soft: { threshold: -35, knee: 30, ratio: 4, attack: 0.005, release: 0.3 },
  hard: { threshold: -55, knee: 40, ratio: 16, attack: 0, release: 0.15 },
};

// сайты с DRM/EME-плеерами: Web Audio на них молчит — не трогаем вообще.
// Пользовательские исключения добавляются поверх этого списка (ТЗ §3 P2).
const AC_BLOCKLIST = [
  'netflix.com',
  'primevideo.com',
  'disneyplus.com',
  'hulu.com',
  'max.com',
  'peacocktv.com',
  'hotstar.com',
  'crunchyroll.com',
];

const AC_RANGES = {
  threshold: [-60, 0],
  knee: [0, 40],
  ratio: [1, 20],
  attack: [0, 1],
  release: [0.05, 1],
  makeupGain: [0, 24],
};

function acClamp(v, min, max) {
  v = Number(v);
  if (!Number.isFinite(v)) return min;
  return Math.min(max, Math.max(min, v));
}

const acDbToGain = db => Math.pow(10, db / 20);

/* Нормализация и миграция: принимает настройки любой прошлой версии
 * (v1 — плоский объект без schemaVersion, v2 — с лимитером/профилями),
 * возвращает объект со всеми известными ключами в допустимых диапазонах.
 * Данные от страницы/хранилища считаем недоверенными: всё клампится. */
function acNormalizeSettings(raw) {
  const s = {
    ...AC_DEFAULTS,
    disabledSites: [],
    forceSites: [],
    allowedSites: [],
    autoCorsSites: [],
    corsBridgeRules: [],
    limiter: { ...AC_DEFAULTS.limiter },
  };
  const src = raw && typeof raw === 'object' ? raw : {};

  s.enabled = src.enabled !== false;
  if (Array.isArray(src.disabledSites)) {
    s.disabledSites = src.disabledSites
      .filter(x => typeof x === 'string' && x)
      .map(x => x.toLowerCase());
  }
  if (typeof src.preset === 'string' && (src.preset in AC_PRESETS || src.preset === 'custom')) {
    s.preset = src.preset;
  }
  for (const [k, [min, max]] of Object.entries(AC_RANGES)) {
    if (src[k] !== undefined) s[k] = acClamp(src[k], min, max);
  }
  if (src.uiPos && typeof src.uiPos === 'object' && Number.isFinite(src.uiPos.left) && Number.isFinite(src.uiPos.top)) {
    s.uiPos = { left: src.uiPos.left, top: src.uiPos.top };
  }
  if (src.limiter && typeof src.limiter === 'object') {
    s.limiter = {
      enabled: src.limiter.enabled === true,
      ceiling: typeof src.limiter.ceiling === 'number'
        ? Math.min(-0.1, Math.max(-24, src.limiter.ceiling))
        : AC_DEFAULTS.limiter.ceiling,
    };
  }
  if (src.profiles && typeof src.profiles === 'object' && !Array.isArray(src.profiles)) {
    // профили валидируются при применении; миграция сохраняет их без сброса
    s.profiles = src.profiles;
  }
  if (src.userPresets && typeof src.userPresets === 'object' && !Array.isArray(src.userPresets)) {
    // пользовательские пресеты валидируются при применении (acApplyProfileOver)
    s.userPresets = src.userPresets;
  }
  if (Array.isArray(src.forceSites)) {
    s.forceSites = src.forceSites.filter(x => typeof x === 'string' && x).map(x => x.toLowerCase());
  }
  if (src.lang === 'ru' || src.lang === 'en' || src.lang === 'auto') s.lang = src.lang;
  if (src.theme === 'dark' || src.theme === 'light' || src.theme === 'system') s.theme = src.theme;
  if (Array.isArray(src.allowedSites)) {
    // только корректные http(s)-origin, без path/query; дубликаты схлопываются
    const seen = new Set();
    for (const x of src.allowedSites) {
      if (typeof x !== 'string') continue;
      try {
        const u = new URL(x);
        if (u.origin !== 'null' && (u.protocol === 'http:' || u.protocol === 'https:')) seen.add(u.origin);
      } catch {}
    }
    s.allowedSites = [...seen];
  }
  if (src.mode === 'allowlist' || src.mode === 'global' || src.mode === 'disabled') {
    s.mode = src.mode;
  } else {
    s.mode = s.enabled ? 'allowlist' : 'disabled';
  }
  s.enabled = s.mode !== 'disabled';
  if (src.lastMode === 'allowlist' || src.lastMode === 'global') s.lastMode = src.lastMode;
  if (Array.isArray(src.excludedSites)) {
    s.excludedSites = src.excludedSites.filter(x => typeof x === 'string' && x).map(x => x.toLowerCase());
  }
  s.autoCorsGlobal = src.autoCorsGlobal === true;
  s.isoAudio = src.isoAudio === true;
  if (Array.isArray(src.autoCorsSites)) {
    const seenCors = new Set();
    for (const x of src.autoCorsSites) {
      if (typeof x !== 'string') continue;
      try {
        const u = new URL(x);
        if (u.origin !== 'null' && (u.protocol === 'http:' || u.protocol === 'https:')) seenCors.add(u.origin);
      } catch {}
    }
    s.autoCorsSites = [...seenCors];
  }
  if (Array.isArray(src.corsBridgeRules)) {
    const byTarget = new Map();
    for (const r of src.corsBridgeRules) {
      if (!r || typeof r !== 'object') continue;
      try {
        const u1 = new URL(r.page);
        const u2 = new URL(r.cdn);
        if (
          u1.origin === 'null' || u2.origin === 'null' ||
          (u1.protocol !== 'http:' && u1.protocol !== 'https:') ||
          (u2.protocol !== 'http:' && u2.protocol !== 'https:') ||
          u1.origin === u2.origin
        ) continue;
        const action = r.action === 'block' ? 'block' : 'allow';
        const scope = r.scope === 'collection' ? 'collection' : 'exact';
        const persistence = r.persistence === 'local' ? 'local' : 'session';
        if (scope === 'collection') {
          if (persistence !== 'local' || typeof r.pathPrefix !== 'string') continue;
          const p = r.pathPrefix.trim();
          if (!p.startsWith('/') || !p.endsWith('/') || p.length < 3 || /[?*#\\[\](){}+^$|]/.test(p) || p.includes('..')) continue;
          const key = `${u1.origin}|${u2.origin}|collection|${p}`;
          const prev = byTarget.get(key);
          const item = { page: u1.origin, cdn: u2.origin, scope: 'collection', action, persistence: 'local', pathPrefix: p };
          if (!prev || action === 'block') byTarget.set(key, item);
          continue;
        }
        const u3 = new URL(r.url);
        if ((u3.protocol !== 'http:' && u3.protocol !== 'https:') || u3.username || u3.password) continue;
        u3.hash = '';
        if (u3.origin !== u2.origin && u3.origin !== u1.origin) continue;
        const key = `${u1.origin}|${u2.origin}|exact|${u3.href}`;
        const prev = byTarget.get(key);
        const item = { page: u1.origin, cdn: u2.origin, scope: 'exact', action, persistence, url: u3.href };
        if (persistence === 'session' && r.allowRedirect === true) item.allowRedirect = true;
        if (persistence === 'session' && r.publicHexConfirmed === true) item.publicHexConfirmed = true;
        if (!prev || action === 'block' || (prev.action !== 'block' && persistence === 'local')) byTarget.set(key, item);
      } catch {}
    }
    s.corsBridgeRules = [...byTarget.values()];
  }
  s.schemaVersion = 2;
  return s;
}

// применение настроек профиля поверх базовых (P1 «профили сайтов»):
// профиль может переопределять только часть полей
function acApplyProfileOver(base, profile) {
  const out = { ...base, limiter: { ...base.limiter } };
  if (!profile || typeof profile !== 'object') return out;
  for (const k of Object.keys(AC_RANGES)) {
    if (profile[k] !== undefined) out[k] = acClamp(profile[k], AC_RANGES[k][0], AC_RANGES[k][1]);
  }
  if (profile.limiter && typeof profile.limiter === 'object') {
    out.limiter = {
      enabled: profile.limiter.enabled === true,
      ceiling: typeof profile.limiter.ceiling === 'number'
        ? Math.min(-0.1, Math.max(-24, profile.limiter.ceiling))
        : out.limiter.ceiling,
    };
  }
  return out;
}

/* Эффективные настройки для текущего фрейма: глобальные значения +
 * переопределение профиля hostname, если он заведён. Приоритет (ТЗ §3):
 * глобальное выключение > исключение сайта > профиль > глобальные значения. */
function acEffectiveSettings() {
  if (s && s.profiles) {
    const p = s.profiles[AC_HOST];
    if (p) return acApplyProfileOver(s, p);
  }
  return s;
}
