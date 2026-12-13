/*
 * Audio Compressor Everywhere 2.0 — общие правила белого списка.
 *
 * Подключается в background, попап и страницу настроек (в бандл движка не
 * собирается: движку согласие передаёт релей). Один источник правды о том,
 * что считается origin, какой host-паттерн просить у Firefox и как чистить список.
 */
const AceSites = (() => {
  'use strict';

  /* Точный origin только для http(s)-страниц; about:, file:, moz-extension:,
   * data: и адреса с учётными данными разрешить нельзя. */
  function originOf(url) {
    if (typeof url !== 'string') return null;
    try {
      const u = new URL(url);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
      if (u.username || u.password) return null;
      return u.origin;
    } catch {
      return null;
    }
  }

  /* Паттерн host-разрешения для Firefox.
   *
   * Firefox принимает запрос паттерна с явным портом, но такой паттерн потом
   * не сопоставляется ни с одним адресом — даже свой собственный origin (проверено на
   * Firefox 161: разрешение сохраняется, доступа нет). Поэтому просим паттерн
   * без порта: он покрывает все порты хоста. Точность от этого не страдает —
   * согласие сравнивается по origin целиком (порт учитывается) в списке. */
  function patternFor(origin) {
    try {
      const u = new URL(origin);
      return `${u.protocol}//${u.hostname}/*`;
    } catch {
      return origin + '/*';
    }
  }

  /* Валидный список: только корректные origin, без повторов. */
  function clean(list) {
    if (!Array.isArray(list)) return [];
    return [...new Set(list.map(originOf).filter(Boolean))];
  }

  /* Строка для показа: host[:port]. */
  function hostOf(origin) {
    try {
      return new URL(origin).host;
    } catch {
      return String(origin);
    }
  }

  /* Ручной ввод в настройках: «example.com» понимается как https://example.com. */
  function fromUserInput(raw) {
    const v = String(raw || '').trim();
    // схему подставляем, только если её нет: «chrome://settings» — не сайт
    return originOf(v) || (v && !v.includes(':') ? originOf('https://' + v) : null);
  }

  /* Встроенные исключения глобального режима (YouTube, Twitch и DRM-сервисы). */
  const DEFAULT_EXCLUSIONS = Object.freeze([
    'youtube.com',
    'youtu.be',
    'youtube-nocookie.com',
    'twitch.tv',
    'netflix.com',
    'primevideo.com',
    'disneyplus.com',
    'hulu.com',
    'max.com',
    'peacocktv.com',
    'hotstar.com',
    'crunchyroll.com',
  ]);

  /* Нормализованный hostname для списка исключений (без wildcard и схемы). */
  function hostEntry(raw) {
    const v = String(raw || '').trim().toLowerCase();
    if (!v || v.includes('*') || /\s/.test(v)) return null;
    try {
      const u = v.startsWith('http://') || v.startsWith('https://')
        ? new URL(v)
        : !v.includes(':') || v.startsWith('[')
          ? new URL('https://' + v)
          : null;
      if (!u || (u.protocol !== 'http:' && u.protocol !== 'https:')) return null;
      if (u.username || u.password || !u.hostname) return null;
      return u.hostname.toLowerCase();
    } catch {
      return null;
    }
  }

  function cleanHosts(list) {
    if (!Array.isArray(list)) return [];
    return [...new Set(list.map(hostEntry).filter(Boolean))];
  }

  function hostMatches(hostname, list) {
    if (typeof hostname !== 'string' || !hostname || !Array.isArray(list)) return false;
    const h = hostname.toLowerCase();
    return list.some(e => typeof e === 'string' && e && (h === e || h.endsWith('.' + e)));
  }

  function isExcluded(urlOrOrigin, excludedList) {
    const o = originOf(urlOrOrigin);
    if (!o) return false;
    try {
      return hostMatches(new URL(o).hostname, excludedList);
    } catch {
      return false;
    }
  }

  /* Пакетный разбор списка origin (по строкам, запятым, пробелам; без wildcard). */
  function parseBatchOrigins(raw) {
    const tokens = String(raw || '')
      .split(/[\r\n,;\s]+/)
      .map(s => s.trim())
      .filter(Boolean);
    const origins = [];
    const invalid = [];
    for (const t of tokens) {
      if (t.includes('*')) {
        invalid.push(t);
        continue;
      }
      const o = fromUserInput(t);
      if (o) {
        if (!origins.includes(o)) origins.push(o);
      } else {
        invalid.push(t);
      }
    }
    return { origins, invalid };
  }

  /* Проверка на локальную/приватную сеть (SSRF-защита для CORS-моста). */
  function isPrivateOrLocalHost(hostname) {
    if (typeof hostname !== 'string' || !hostname) return true;
    const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) return true;
    if (h === '::1' || h === '::' || h.startsWith('fe80:') || h.startsWith('fc') || h.startsWith('fd')) return true;
    const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
    if (m) {
      const [a, b] = [Number(m[1]), Number(m[2])];
      if (a === 127 || a === 10 || a === 0) return true;
      if (a === 169 && b === 254) return true;
      if (a === 192 && b === 168) return true;
      if (a === 172 && b >= 16 && b <= 31) return true;
    }
    return false;
  }

  const SIGNED_PARAMS = new Set([
    'token',
    'sig',
    'signature',
    'auth',
    'expires',
    'x-amz-signature',
    'x-amz-credential',
    'x-goog-signature',
    'policy',
    'key-pair-id',
    'hdnts',
    'hmac',
  ]);

  function hasSignedQuery(urlStr) {
    if (typeof urlStr !== 'string') return true;
    try {
      const u = new URL(urlStr);
      if (u.username || u.password) return true;
      for (const k of u.searchParams.keys()) {
        if (SIGNED_PARAMS.has(k.toLowerCase())) return true;
      }
      return false;
    } catch {
      return true;
    }
  }

  function cleanPairs(list, excludedList) {
    if (!Array.isArray(list)) return [];
    const out = [];
    const seen = new Set();
    const excl = Array.isArray(excludedList) ? excludedList : DEFAULT_EXCLUSIONS;
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const page = originOf(item.page);
      const cdn = originOf(item.cdn);
      if (!page || !cdn || page === cdn) continue;
      if (isExcluded(page, excl) || isExcluded(cdn, excl)) continue;
      try {
        const ph = new URL(page).hostname;
        const ch = new URL(cdn).hostname;
        // Публичный сайт никогда не может открывать мост к локальной/приватной сети
        if (!isPrivateOrLocalHost(ph) && isPrivateOrLocalHost(ch)) continue;
      } catch {
        continue;
      }
      const key = page + '|' + cdn;
      if (!seen.has(key)) {
        seen.add(key);
        out.push({ page, cdn });
      }
    }
    return out;
  }

  function normalizeBridgeUrl(raw) {
    if (typeof raw !== 'string') return null;
    try {
      const u = new URL(raw);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
      if (u.username || u.password) return null;
      u.hash = '';
      return u.href;
    } catch {
      return null;
    }
  }

  function cleanBridgeRules(list, excludedList) {
    if (!Array.isArray(list)) return [];
    const out = [];
    const seen = new Set();
    const excl = Array.isArray(excludedList) ? excludedList : DEFAULT_EXCLUSIONS;
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const page = originOf(item.page);
      const cdn = originOf(item.cdn);
      const url = normalizeBridgeUrl(item.url);
      if (!page || !cdn || !url || page === cdn) continue;
      const urlOrig = originOf(url);
      if (urlOrig !== cdn && urlOrig !== page) continue;
      if (hasSignedQuery(url)) continue;
      if (isExcluded(page, excl) || isExcluded(cdn, excl)) continue;
      try {
        const ph = new URL(page).hostname;
        const ch = new URL(cdn).hostname;
        if (!isPrivateOrLocalHost(ph) && isPrivateOrLocalHost(ch)) continue;
      } catch {
        continue;
      }
      const key = page + '|' + cdn + '|' + url;
      if (!seen.has(key)) {
        seen.add(key);
        out.push({ page, cdn, url });
      }
    }
    return out;
  }

  return Object.freeze({
    DEFAULT_EXCLUSIONS,
    originOf,
    patternFor,
    clean,
    hostOf,
    fromUserInput,
    hostEntry,
    cleanHosts,
    hostMatches,
    isExcluded,
    parseBatchOrigins,
    isPrivateOrLocalHost,
    hasSignedQuery,
    cleanPairs,
    normalizeBridgeUrl,
    cleanBridgeRules,
  });
})();

if (typeof module !== 'undefined' && module.exports) module.exports = AceSites; // node-тесты
