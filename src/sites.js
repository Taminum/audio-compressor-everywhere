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

  const SENSITIVE_PATH_SEGMENTS = new Set([
    'token', 'auth', 'sig', 'signature', 'hmac', 'session', 'private',
    'secret', 'signed', 'credential', 'credentials', 'password', 'oauth',
    'jwt', 'account', 'admin', 'billing', 'dm', 'messages',
  ]);

  function classifySensitivePath(pathname) {
    if (typeof pathname !== 'string' || !pathname) return 'invalid_path';
    const segs = pathname.split('/').filter(Boolean);
    for (let i = 0; i < segs.length; i++) {
      const seg = segs[i];
      const low = seg.toLowerCase();
      if (SENSITIVE_PATH_SEGMENTS.has(low)) return 'named_segment';
      if (/^eyJ[A-Za-z0-9_-]{16,}/i.test(seg)) return 'jwt_segment';
      const isLast = i === segs.length - 1;
      // Длинные случайные/hex-токены в промежуточных сегментах каталога требуют явного подтверждения публичности
      if (!isLast && /^[a-f0-9]{32,}$/i.test(seg)) return 'hex_segment';
    }
    return null;
  }

  function isSensitivePath(pathname) {
    return classifySensitivePath(pathname) !== null;
  }

  function normalizeCollectionPrefix(raw) {
    if (typeof raw !== 'string') return null;
    const s = raw.trim();
    if (!s.startsWith('/') || !s.endsWith('/') || s.length < 3) return null;
    if (/[?*#\\[\](){}+^$|]/.test(s) || s.includes('..') || s.includes('//')) return null;
    if (/[\s\x00-\x1f]/.test(s)) return null;
    try {
      const u = new URL('https://example.invalid' + s);
      if (u.pathname !== s || u.search || u.hash) return null;
      if (isSensitivePath(u.pathname)) return null;
      return u.pathname;
    } catch {
      return null;
    }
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

  function isStablePublicExactUrl(raw) {
    const norm = normalizeBridgeUrl(raw);
    if (!norm) return false;
    try {
      const u = new URL(norm);
      if (u.search) return false;
      if (isSensitivePath(u.pathname)) return false;
      return true;
    } catch {
      return false;
    }
  }

  function classifySensitiveUrlPath(urlStr) {
    if (typeof urlStr !== 'string') return 'invalid_path';
    try {
      return classifySensitivePath(new URL(urlStr).pathname);
    } catch {
      return 'invalid_path';
    }
  }

  function isSensitiveUrlPath(urlStr) {
    return classifySensitiveUrlPath(urlStr) !== null;
  }

  function bridgeHostsReason(page, cdn, excludedList) {
    if (!page || !cdn) return 'bridgeErrInvalidUrl';
    if (page === cdn) return 'bridgeErrSameOrigin';
    const excl = Array.isArray(excludedList) ? excludedList : DEFAULT_EXCLUSIONS;
    if (isExcluded(page, excl) || isExcluded(cdn, excl)) return 'bridgeErrExcluded';
    try {
      const ph = new URL(page).hostname;
      const ch = new URL(cdn).hostname;
      if (!isPrivateOrLocalHost(ph) && isPrivateOrLocalHost(ch)) return 'bridgeErrPrivateHost';
      return null;
    } catch {
      return 'bridgeErrInvalidUrl';
    }
  }

  function bridgeHostsAllowed(page, cdn, excludedList) {
    return bridgeHostsReason(page, cdn, excludedList) === null;
  }

  function validateBridgeRule(item, excludedList, forcePersistence) {
    if (!item || typeof item !== 'object') return { ok: false, reason: 'bridgeErrBadPayload' };
    const page = originOf(item.page);
    const cdn = originOf(item.cdn);
    const hostErr = bridgeHostsReason(page, cdn, excludedList);
    if (hostErr) return { ok: false, reason: hostErr };

    const excl = Array.isArray(excludedList) ? excludedList : DEFAULT_EXCLUSIONS;
    const action = item.action === 'block' ? 'block' : 'allow';
    const scope = item.scope === 'collection' ? 'collection' : 'exact';
    const persistence = forcePersistence || (item.persistence === 'local' ? 'local' : 'session');

    if (scope === 'collection') {
      if (persistence !== 'local') return { ok: false, reason: 'bridgeErrCollectionSession' };
      const pathPrefix = normalizeCollectionPrefix(item.pathPrefix);
      if (!pathPrefix) return { ok: false, reason: 'bridgeErrCollectionPrefix' };
      return { ok: true, rule: { page, cdn, scope: 'collection', action, persistence: 'local', pathPrefix } };
    }

    const url = normalizeBridgeUrl(item.url);
    if (!url) return { ok: false, reason: 'bridgeErrInvalidUrl' };
    const urlOrig = originOf(url);
    if (!urlOrig) return { ok: false, reason: 'bridgeErrInvalidUrl' };
    if (isExcluded(urlOrig, excl)) return { ok: false, reason: 'bridgeErrExcluded' };
    if (urlOrig !== cdn && urlOrig !== page) return { ok: false, reason: 'bridgeErrOriginMismatch' };
    if (persistence === 'local' && urlOrig === page) return { ok: false, reason: 'bridgeErrLocalRedirect' };
    let u;
    try {
      u = new URL(url);
      const ph = new URL(page).hostname;
      if (!isPrivateOrLocalHost(ph) && isPrivateOrLocalHost(u.hostname)) return { ok: false, reason: 'bridgeErrPrivateHost' };
    } catch {
      return { ok: false, reason: 'bridgeErrInvalidUrl' };
    }
    if (hasSignedQuery(url)) return { ok: false, reason: 'bridgeErrSignedQuery' };
    const pathKind = classifySensitivePath(u.pathname);
    if (pathKind === 'named_segment') return { ok: false, reason: 'bridgeErrNamedSensitiveSegment' };
    if (pathKind === 'jwt_segment') return { ok: false, reason: 'bridgeErrJwtSegment' };
    if (pathKind === 'invalid_path') return { ok: false, reason: 'bridgeErrInvalidUrl' };
    const publicHexConfirmed = pathKind === 'hex_segment'
      && persistence === 'session'
      && scope === 'exact'
      && action === 'allow'
      && item.publicHexConfirmed === true;
    if (pathKind === 'hex_segment' && !publicHexConfirmed && !(action === 'block' && persistence === 'session' && scope === 'exact')) {
      return { ok: false, reason: persistence === 'local' ? 'bridgeErrQueryPermanent' : 'bridgeErrHexUnverified' };
    }
    if (persistence === 'local' && !isStablePublicExactUrl(url)) return { ok: false, reason: 'bridgeErrQueryPermanent' };

    const allowRedirect = persistence === 'session' && urlOrig === page;
    const rule = { page, cdn, scope: 'exact', action, persistence, url };
    if (allowRedirect) rule.allowRedirect = true;
    if (publicHexConfirmed) rule.publicHexConfirmed = true;
    return { ok: true, rule };
  }

  function normalizeBridgeRule(item, excludedList, forcePersistence) {
    const res = validateBridgeRule(item, excludedList, forcePersistence);
    return res.ok ? res.rule : null;
  }

  function ruleTargetKey(r) {
    if (!r) return '';
    return `${r.page}|${r.cdn}|${r.scope}|${r.scope === 'collection' ? r.pathPrefix : r.url}`;
  }

  function cleanBridgeRules(list, excludedList, forcePersistence) {
    if (!Array.isArray(list)) return [];
    const out = [];
    const byTarget = new Map();
    for (const item of list) {
      const r = normalizeBridgeRule(item, excludedList, forcePersistence);
      if (!r) continue;
      const key = ruleTargetKey(r);
      const prevIdx = byTarget.get(key);
      if (prevIdx === undefined) {
        byTarget.set(key, out.length);
        out.push(r);
      } else {
        // Приоритет при конфликте одного и того же таргета: block > allow, local > session
        const prev = out[prevIdx];
        if (r.action === 'block' || (prev.action !== 'block' && r.persistence === 'local')) {
          out[prevIdx] = r;
        }
      }
    }
    return out;
  }

  function ruleMatchesUrl(rule, pageOrigin, urlStr) {
    if (!rule || rule.page !== pageOrigin) return false;
    const norm = normalizeBridgeUrl(urlStr);
    if (!norm) return false;
    if (rule.scope === 'collection') {
      try {
        const u = new URL(norm);
        if (u.origin !== rule.cdn) return false;
        if (hasSignedQuery(norm) || isSensitivePath(u.pathname)) return false;
        return u.pathname.startsWith(rule.pathPrefix);
      } catch {
        return false;
      }
    }
    return rule.url === norm;
  }

  function resolveBridgeRule(rules, pageOrigin, urlStr, excludedList) {
    const page = originOf(pageOrigin);
    const norm = normalizeBridgeUrl(urlStr);
    if (!page || !norm || !Array.isArray(rules) || !rules.length) return null;
    const targetOrig = originOf(norm);
    const excl = Array.isArray(excludedList) ? excludedList : DEFAULT_EXCLUSIONS;
    if (isExcluded(page, excl) || (targetOrig && isExcluded(targetOrig, excl))) return null;
    let pathKind = null;
    try {
      const u = new URL(norm);
      if (hasSignedQuery(norm)) return null;
      pathKind = classifySensitivePath(u.pathname);
      if (pathKind && pathKind !== 'hex_segment') return null;
      const ph = new URL(page).hostname;
      if (!isPrivateOrLocalHost(ph) && isPrivateOrLocalHost(u.hostname)) return null;
    } catch {
      return null;
    }

    let allowExact = null;
    let allowCol = null;
    for (const r of rules) {
      if (!ruleMatchesUrl(r, page, norm)) continue;
      if (isExcluded(r.cdn, excl)) continue;
      if (pathKind === 'hex_segment') {
        if (r.scope !== 'exact' || r.persistence !== 'session') continue;
        if (r.action === 'allow' && r.publicHexConfirmed !== true) continue;
      }
      if (r.action === 'block') return r; // Любой запрет (exact или collection) перекрывает allow
      if (r.scope === 'exact') allowExact = r;
      else if (!allowCol || r.pathPrefix.length > allowCol.pathPrefix.length) allowCol = r;
    }
    return allowExact || allowCol;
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
    classifySensitivePath,
    classifySensitiveUrlPath,
    isSensitivePath,
    isSensitiveUrlPath,
    cleanPairs,
    normalizeBridgeUrl,
    normalizeCollectionPrefix,
    isStablePublicExactUrl,
    validateBridgeRule,
    normalizeBridgeRule,
    ruleTargetKey,
    cleanBridgeRules,
    resolveBridgeRule,
  });
})();

if (typeof module !== 'undefined' && module.exports) module.exports = AceSites; // node-тесты
