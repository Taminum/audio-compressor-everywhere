/*
 * Audio Compressor Everywhere 2.0 — background.
 *
 * Единственный источник правды о согласии — storage.sync.allowedSites
 * (точные origin, без wildcard). Пока список пуст, расширение не внедряется
 * никуда: host-разрешения не запрошены, content scripts не зарегистрированы.
 *
 *   - регистрирует relay (ISOLATED world) только для разрешённых origin;
 *   - на запрос фрейма проверяет: origin фрейма И верхний сайт разрешены,
 *     host-разрешения действуют — и только тогда внедряет MAIN-движок
 *     адресно (scripting.executeScript, world: MAIN);
 *   - отзыв доступа / удаление сайта → немедленная перепроверка во фреймах;
 *   - badge на иконке, горячие клавиши, уведомление миграции с 1.x.
 */

const RELAY_ID = 'ace2-relay';

const DEFAULTS = {
  enabled: true,
  allowedSites: [],
  mode: null,
  lastMode: 'allowlist',
  excludedSites: null,
  autoCorsGlobal: false,
  autoCorsSites: [],
  isoAudio: false,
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
};

const api = globalThis.browser || globalThis.chrome;
const action = api.action || api.browserAction;

/* --- origin и host-паттерны: общие правила в sites.js --- */

const originOf = AceSites.originOf;
const patternOf = AceSites.patternFor;
const cleanSites = AceSites.clean;

async function hasAllUrlsAccess() {
  try {
    return await api.permissions.contains({ origins: ['*://*/*'] });
  } catch {
    return false;
  }
}

let memSessionRules = [];
let sessionRulesLoaded = false;
let memLocalRules = [];
let localRulesLoaded = false;

async function readSessionRules() {
  if (sessionRulesLoaded) return memSessionRules;
  if (api.storage && api.storage.session) {
    try {
      const r = await api.storage.session.get({ corsSessionRules: [] });
      if (Array.isArray(r.corsSessionRules)) memSessionRules = r.corsSessionRules;
    } catch {}
  }
  sessionRulesLoaded = true;
  return memSessionRules;
}

async function writeSessionRules(rules) {
  memSessionRules = rules;
  sessionRulesLoaded = true;
  if (api.storage && api.storage.session) {
    try {
      await api.storage.session.set({ corsSessionRules: rules });
    } catch {}
  }
}

async function readLocalRules() {
  if (localRulesLoaded) return memLocalRules;
  try {
    const r = await api.storage.local.get({ corsPersistentRules: [] });
    if (Array.isArray(r.corsPersistentRules)) memLocalRules = r.corsPersistentRules;
  } catch {}
  localRulesLoaded = true;
  return memLocalRules;
}

async function writeLocalRules(rules) {
  memLocalRules = rules;
  localRulesLoaded = true;
  try {
    await api.storage.local.set({ corsPersistentRules: rules });
  } catch {}
}

async function getPermSnapshot() {
  try {
    const all = await api.permissions.getAll();
    const perms = new Set(Array.isArray(all && all.permissions) ? all.permissions : []);
    const origins = new Set(Array.isArray(all && all.origins) ? all.origins : []);
    return {
      perms,
      origins,
      hasAllUrls: origins.has('*://*/*') || origins.has('<all_urls>'),
      hasWebReq: perms.has('webRequest') && perms.has('webRequestBlocking'),
      hasWebReqRead: perms.has('webRequest'),
    };
  } catch {
    return { perms: new Set(), origins: new Set(), hasAllUrls: false, hasWebReq: false, hasWebReqRead: false };
  }
}

function ruleHasPerms(r, permSnap) {
  if (!r || r.action === 'block') return true;
  if (!permSnap.hasWebReq) return false;
  if (permSnap.hasAllUrls) return true;
  return permSnap.origins.has(patternOf(r.page)) && permSnap.origins.has(patternOf(r.cdn));
}

async function load() {
  const v = await api.storage.sync.get(DEFAULTS);
  v.isoAudio = v.isoAudio === true;
  v.allowedSites = cleanSites(v.allowedSites);
  v.autoCorsSites = cleanSites(v.autoCorsSites);
  v.excludedSites =
    v.excludedSites === null || !Array.isArray(v.excludedSites)
      ? [...AceSites.DEFAULT_EXCLUSIONS]
      : AceSites.cleanHosts(v.excludedSites);
  const localRaw = await readLocalRules();
  const sessionRaw = await readSessionRules();
  v.corsPersistentRules = AceSites.cleanBridgeRules(localRaw, v.excludedSites, 'local');
  v.corsSessionRules = AceSites.cleanBridgeRules(sessionRaw, v.excludedSites, 'session');
  // При совпадении цели постоянное или block правило перекрывает временное
  v.allBridgeRules = AceSites.cleanBridgeRules([...v.corsSessionRules, ...v.corsPersistentRules], v.excludedSites);
  const permSnap = await getPermSnapshot();
  v.corsBridgeRules = v.allBridgeRules.filter(r => r.action === 'block' || ruleHasPerms(r, permSnap));
  let mode = v.mode === 'allowlist' || v.mode === 'global' || v.mode === 'disabled'
    ? v.mode
    : (v.enabled === false ? 'disabled' : 'allowlist');
  const lastMode = v.lastMode === 'global' ? 'global' : 'allowlist';
  if (mode === 'global' && !permSnap.hasAllUrls) {
    mode = 'allowlist';
  }
  v.mode = mode;
  v.lastMode = lastMode;
  v.enabled = mode !== 'disabled';
  v._permSnap = permSnap;
  return v;
}

/* URL верхнего фрейма вкладки. Без разрешения «tabs» Firefox не отдаёт tab.url —
 * берём из webNavigation (та же permission, что уже нужна для списка фреймов). */
async function topUrlOf(tabId) {
  try {
    const f = await api.webNavigation.getFrame({ tabId, frameId: 0 });
    return (f && f.url) || null;
  } catch {
    return null;
  }
}

async function hasAccess(origins) {
  try {
    return await api.permissions.contains({ origins: origins.map(patternOf) });
  } catch {
    return false;
  }
}

/* --- регистрация релея: ровно для разрешённых origin --- */

let syncChain = Promise.resolve();

function sync() {
  syncChain = syncChain
    .then(() => syncNow())
    .catch(() => {})
    .then(() => injectOpen());
  return syncChain;
}

async function syncNow() {
  const st = await load();
  // Поднимаем webRequest-слушатели (включая Isolated MP4) сразу после load(),
  // не дожидаясь завершения асинхронной перерегистрации content scripts
  await syncBridge(st);
  let matches = [];
  if (st.mode === 'global') {
    matches = (await hasAllUrlsAccess()) ? ['*://*/*'] : [];
  } else if (st.mode === 'allowlist') {
    matches = st.allowedSites.map(patternOf);
  }
  let registered = [];
  try {
    registered = await api.scripting.getRegisteredContentScripts();
  } catch {
    return; // без API scripting движок в любом случае не внедрится
  }
  const has = registered.some(s => s.id === RELAY_ID);
  if (!matches.length) {
    if (has) await api.scripting.unregisterContentScripts({ ids: [RELAY_ID] });
    return;
  }
  const spec = {
    id: RELAY_ID,
    matches,
    js: ['relay.js'],
    runAt: 'document_start',
    allFrames: true,
    matchOriginAsFallback: true,
    persistAcrossSessions: true,
  };
  if (has) await api.scripting.updateContentScripts([spec]);
  else await api.scripting.registerContentScripts([spec]);
}

/* --- экспериментальный CORS-мост (2.2.1): строго по конкретному согласованному URL и types:['media'] --- */

const bridgeRuntime = {
  active: false,
  urlsKey: '',
  allRules: [],
  engineRules: [],
  excludedSites: [],
  tabTops: new Map(),
  approvedReqs: new Map(),
  approvedFinalUrls: new Map(), // tabId → Map<normFinalUrl, rule>
  unsafeReq: new Set(),
};

const BLOCKED_BRIDGE_CT_PREFIXES = [
  'text/',
  'application/json',
  'application/javascript',
  'application/ecmascript',
  'application/xml',
  'application/xhtml',
];

function bridgeBlockedContentType(headers) {
  for (const h of headers || []) {
    if (!h.name || h.name.toLowerCase() !== 'content-type') continue;
    const low = String(h.value || '').split(';')[0].trim().toLowerCase();
    if (BLOCKED_BRIDGE_CT_PREFIXES.some(p => low.startsWith(p))) return true;
  }
  return false;
}

function hasHeader(headers, name, substr) {
  const low = name.toLowerCase();
  for (const h of headers || []) {
    if (h.name.toLowerCase() !== low) continue;
    if (!substr || String(h.value || '').toLowerCase().includes(substr)) return true;
  }
  return false;
}

function bridgeContextOk(d) {
  const topOrigin = bridgeRuntime.tabTops.get(d.tabId) || null;
  if (topOrigin && AceSites.isExcluded(topOrigin, bridgeRuntime.excludedSites)) return false;
  if (Array.isArray(d.frameAncestors)) {
    for (const a of d.frameAncestors) {
      if (a && a.url && AceSites.isExcluded(a.url, bridgeRuntime.excludedSites)) return false;
    }
  }
  return true;
}

function onBridgeBeforeRequest(d) {
  if (!bridgeRuntime.active || d.type !== 'media' || d.tabId < 0) return;
  const docOrigin = originOf(d.documentUrl || d.originUrl);
  if (!docOrigin || !bridgeContextOk(d)) return;
  let rule = AceSites.resolveBridgeRule(bridgeRuntime.engineRules, docOrigin, d.url, bridgeRuntime.excludedSites);
  if (!rule) {
    const byTab = bridgeRuntime.approvedFinalUrls.get(d.tabId);
    const norm = AceSites.normalizeBridgeUrl(d.url);
    const hit = byTab && norm ? byTab.get(norm) : null;
    if (hit && hit.action === 'allow' && hit.page === docOrigin && !AceSites.hasSignedQuery(d.url)) {
      const blocked = AceSites.resolveBridgeRule(bridgeRuntime.allRules, docOrigin, d.url, bridgeRuntime.excludedSites);
      if (!blocked || blocked.action !== 'block') rule = hit;
    }
  }
  if (rule && rule.action === 'allow') bridgeRuntime.approvedReqs.set(d.requestId, rule);
}

function onBridgeBeforeRedirect(d) {
  const rule = bridgeRuntime.approvedReqs.get(d.requestId);
  if (!rule) return;
  const redir = AceSites.normalizeBridgeUrl(d.redirectUrl);
  const redirOrigin = originOf(d.redirectUrl);
  const redirPathname = (() => {
    try {
      return new URL(redir).pathname;
    } catch {
      return '';
    }
  })();
  const blocked = AceSites.resolveBridgeRule(bridgeRuntime.allRules, rule.page, d.redirectUrl, bridgeRuntime.excludedSites);
  const okOrigin = redirOrigin === rule.cdn || (rule.allowRedirect && redirOrigin === rule.page);
  const redirKind = AceSites.classifySensitivePath(redirPathname);
  const redirPathUnsafe = !!(redirKind && !(rule.publicHexConfirmed && redirKind === 'hex_segment'));
  if (
    !redir ||
    !redirOrigin ||
    AceSites.hasSignedQuery(d.redirectUrl) ||
    redirPathUnsafe ||
    AceSites.isExcluded(redirOrigin, bridgeRuntime.excludedSites) ||
    (blocked && blocked.action === 'block') ||
    !okOrigin
  ) {
    bridgeRuntime.approvedReqs.delete(d.requestId);
    return;
  }
  try {
    const ph = new URL(rule.page).hostname;
    const ch = new URL(redirOrigin).hostname;
    if (!AceSites.isPrivateOrLocalHost(ph) && AceSites.isPrivateOrLocalHost(ch)) {
      bridgeRuntime.approvedReqs.delete(d.requestId);
    }
  } catch {
    bridgeRuntime.approvedReqs.delete(d.requestId);
  }
}

function onBridgeSendHeaders(d) {
  if (!bridgeRuntime.active || d.type !== 'media') return;
  const rule = bridgeRuntime.approvedReqs.get(d.requestId);
  if (hasHeader(d.requestHeaders, 'authorization')) {
    bridgeRuntime.unsafeReq.add(d.requestId);
    return;
  }
  if (hasHeader(d.requestHeaders, 'cookie')) {
    const reqOrig = originOf(d.url);
    // Куки в запросе допустимы ТОЛЬКО на первом same-origin шаге (браузер сам шлёт их своей странице до 302);
    // отправка Cookie на cross-origin хоп или при обычном правиле жёстко блокируется.
    if (!rule || !rule.allowRedirect || !reqOrig || reqOrig !== rule.page) {
      bridgeRuntime.unsafeReq.add(d.requestId);
    }
  }
}

function mergedHeaderVal(headers, name) {
  const low = name.toLowerCase();
  const vals = [];
  for (const h of headers || []) {
    if (h.name && h.name.toLowerCase() === low && h.value) vals.push(String(h.value).trim());
  }
  return vals.join(', ');
}

function parseCacheControlTokens(headers) {
  const low = mergedHeaderVal(headers, 'cache-control').toLowerCase();
  const tokens = new Set();
  for (const part of low.split(',')) {
    const t = part.trim().split('=')[0].trim();
    if (t) tokens.add(t);
  }
  return tokens;
}

function hasSensitiveVaryHeader(headers) {
  const low = mergedHeaderVal(headers, 'vary').toLowerCase();
  if (!low) return false;
  return low.split(',').some(p => {
    const t = p.trim();
    return t === 'cookie' || t === 'authorization' || t === '*';
  });
}

function onBridgeHeadersReceived(d) {
  if (!bridgeRuntime.active || d.type !== 'media' || d.tabId < 0) return;
  const rule = bridgeRuntime.approvedReqs.get(d.requestId);
  if (!rule) return;
  if (d.statusCode !== 200 && d.statusCode !== 206 && !(d.statusCode >= 300 && d.statusCode < 400)) return;
  if (bridgeRuntime.unsafeReq.has(d.requestId) || AceSites.hasSignedQuery(d.url) || !bridgeContextOk(d)) return;
  const reqKind = AceSites.classifySensitiveUrlPath(d.url);
  if (reqKind && !(rule.publicHexConfirmed && reqKind === 'hex_segment')) return;

  const docOrigin = originOf(d.documentUrl || d.originUrl);
  const targetOrigin = originOf(d.url);
  if (!docOrigin || docOrigin !== rule.page || !targetOrigin) return;
  const isRedirect = d.statusCode >= 300 && d.statusCode < 400;
  const allowedHop = targetOrigin === rule.cdn || (isRedirect && targetOrigin === rule.page);
  if (!allowedHop) return;

  const ccTokens = parseCacheControlTokens(d.responseHeaders);
  const sensitiveVary = hasSensitiveVaryHeader(d.responseHeaders);
  if (
    hasHeader(d.responseHeaders, 'www-authenticate') ||
    ccTokens.has('private') ||
    sensitiveVary
  ) {
    bridgeRuntime.unsafeReq.add(d.requestId);
    bridgeRuntime.approvedReqs.delete(d.requestId);
    return;
  }

  // Промежуточный 302 на том же origin (page): технический Set-Cookie на 302 не банит дальнейший
  // анонимный cross-origin запрос, а модифицировать 302 same-origin заголовки не требуется.
  if (isRedirect && rule.allowRedirect && targetOrigin === rule.page) {
    return;
  }

  if (
    hasHeader(d.responseHeaders, 'set-cookie') ||
    hasHeader(d.responseHeaders, 'access-control-allow-origin') ||
    (!isRedirect && bridgeBlockedContentType(d.responseHeaders))
  ) {
    return;
  }

  if (!isRedirect && targetOrigin !== rule.cdn) return;
  // Cache-Control: public лишь проверяет условие кэшируемости без no-store/no-cache/private и не доказывает публичность сам по себе
  if (!isRedirect && rule.publicHexConfirmed && (!ccTokens.has('public') || ccTokens.has('no-store') || ccTokens.has('no-cache'))) {
    return;
  }

  if (!isRedirect && rule.allowRedirect) {
    const finalNorm = AceSites.normalizeBridgeUrl(d.url);
    if (finalNorm) {
      let byTab = bridgeRuntime.approvedFinalUrls.get(d.tabId);
      if (!byTab) {
        byTab = new Map();
        bridgeRuntime.approvedFinalUrls.set(d.tabId, byTab);
      }
      if (byTab.size < 32) byTab.set(finalNorm, rule);
    }
  }

  const headers = (d.responseHeaders || []).filter(
    h => h.name.toLowerCase() !== 'access-control-allow-origin',
  );
  headers.push({ name: 'Access-Control-Allow-Origin', value: rule.page });
  if (!hasHeader(headers, 'vary', 'origin')) {
    headers.push({ name: 'Vary', value: 'Origin' });
  }
  // Запрещаем HTTP-кэширование ТОЛЬКО модифицированного ответа (защита от загрязнения кэша)
  const ccIdx = headers.findIndex(h => h.name.toLowerCase() === 'cache-control');
  if (ccIdx >= 0) headers[ccIdx] = { name: 'Cache-Control', value: 'no-store' };
  else headers.push({ name: 'Cache-Control', value: 'no-store' });

  return { responseHeaders: headers };
}

function onBridgeDone(d) {
  bridgeRuntime.unsafeReq.delete(d.requestId);
  bridgeRuntime.approvedReqs.delete(d.requestId);
}

function stopBridgeListeners() {
  bridgeRuntime.active = false;
  bridgeRuntime.urlsKey = '';
  bridgeRuntime.allRules = [];
  bridgeRuntime.engineRules = [];
  bridgeRuntime.approvedReqs.clear();
  bridgeRuntime.approvedFinalUrls.clear();
  bridgeRuntime.unsafeReq.clear();
  if (!api.webRequest) return;
  try { api.webRequest.onBeforeRequest.removeListener(onBridgeBeforeRequest); } catch {}
  try { api.webRequest.onBeforeRedirect.removeListener(onBridgeBeforeRedirect); } catch {}
  try { api.webRequest.onBeforeSendHeaders.removeListener(onBridgeSendHeaders); } catch {}
  try { api.webRequest.onHeadersReceived.removeListener(onBridgeHeadersReceived); } catch {}
  try { api.webRequest.onCompleted.removeListener(onBridgeDone); } catch {}
  try { api.webRequest.onErrorOccurred.removeListener(onBridgeDone); } catch {}
}

async function syncBridge(st) {
  if (!st) st = await load();
  bridgeRuntime.excludedSites = st.excludedSites || [];
  const allowRules = (st.corsBridgeRules || []).filter(r => r.action === 'allow');

  if (st.enabled && st.mode !== 'disabled' && (allowRules.length || st.isoAudio)) {
    try {
      const tabs = await api.tabs.query({});
      for (const t of tabs) {
        if (t.id == null) continue;
        const top = originOf(await topUrlOf(t.id));
        if (top) bridgeRuntime.tabTops.set(t.id, top);
      }
    } catch {}
  }

  if (typeof AceIsoAudio !== 'undefined') {
    AceIsoAudio.sync(st, bridgeRuntime.tabTops);
  }

  if (!st.enabled || st.mode === 'disabled' || !allowRules.length || !api.webRequest) {
    stopBridgeListeners();
    return;
  }

  const origins = [...new Set(allowRules.flatMap(r => [patternOf(r.page), patternOf(r.cdn)]))].sort();

  const urlsKey = origins.join('|');
  bridgeRuntime.allRules = st.allBridgeRules || st.corsBridgeRules;
  bridgeRuntime.engineRules = st.corsBridgeRules;
  bridgeRuntime.excludedSites = st.excludedSites;
  if (bridgeRuntime.active && bridgeRuntime.urlsKey === urlsKey) return;

  stopBridgeListeners();
  bridgeRuntime.allRules = st.allBridgeRules || st.corsBridgeRules;
  bridgeRuntime.engineRules = st.corsBridgeRules;
  bridgeRuntime.excludedSites = st.excludedSites;
  bridgeRuntime.urlsKey = urlsKey;
  bridgeRuntime.active = true;

  const filter = { urls: origins, types: ['media'] };
  try {
    api.webRequest.onBeforeRequest.addListener(onBridgeBeforeRequest, filter);
    api.webRequest.onBeforeRedirect.addListener(onBridgeBeforeRedirect, filter);
    api.webRequest.onBeforeSendHeaders.addListener(onBridgeSendHeaders, filter, ['requestHeaders']);
    api.webRequest.onHeadersReceived.addListener(onBridgeHeadersReceived, filter, ['blocking', 'responseHeaders']);
    api.webRequest.onCompleted.addListener(onBridgeDone, filter);
    api.webRequest.onErrorOccurred.addListener(onBridgeDone, filter);
  } catch (e) {
    console.warn('[ACE] bridge listener failed', String(e));
    bridgeRuntime.lastError = String(e);
    stopBridgeListeners();
  }
}
globalThis.__aceBridgeDiag = bridgeRuntime;

api.webNavigation.onCommitted.addListener(d => {
  if (d && d.frameId === 0 && d.tabId >= 0) {
    const o = originOf(d.url);
    if (o) bridgeRuntime.tabTops.set(d.tabId, o);
    else bridgeRuntime.tabTops.delete(d.tabId);
    if (typeof AceIsoAudio !== 'undefined') AceIsoAudio.setTabTopOrigin(d.tabId, o);
  }
});

/* Уже открытые вкладки разрешённых сайтов: релей приходит адресно, без
 * перезагрузки. Фреймы без host-разрешения executeScript просто пропускает;
 * каждый релей сам спрашивает разрешение (ac-check). */
async function injectOpen() {
  let st;
  try {
    st = await load();
  } catch {
    return;
  }
  if (st.mode === 'disabled') return;
  if (st.mode === 'allowlist' && !st.allowedSites.length) return;
  if (st.mode === 'global' && !(await hasAllUrlsAccess())) return;
  const tabs = await api.tabs.query({});
  for (const tab of tabs) {
    if (tab.id == null) continue;
    const top = originOf(await topUrlOf(tab.id));
    if (!top) continue;
    if (st.mode === 'allowlist' && !st.allowedSites.includes(top)) continue;
    if (st.mode === 'global' && AceSites.isExcluded(top, st.excludedSites)) continue;
    try {
      const results = await api.scripting.executeScript({
        target: { tabId: tab.id, allFrames: true },
        files: ['relay.js'],
      });
      if (!injectOk(results)) {
        console.warn('[ACE] релей не внедрён в вкладку', tab.id, JSON.stringify(results));
      }
    } catch (e) {
      // служебные/выгруженные вкладки не инъецируются — это ожидаемо, но не скрываем
      console.warn('[ACE] релей не внедрён в вкладку', tab.id, String(e));
    }
  }
}

/* --- единый писатель списка согласий ---
 * Попап и страница настроек держат каждый свою копию storage. Записать список
 * целиком из устаревшей копии — молча стереть согласие, выданное из другого
 * места (попап, открытый до разрешения второго сайта, при «Отключить» обнулял
 * весь список). Поэтому список меняется только здесь, строго по очереди и
 * поверх свежего значения из хранилища. */
async function revokeUnusedBridgePerms(st, nextAllRules, extraOriginsToCheck) {
  const permSnap = await getPermSnapshot();
  const activeAllow = nextAllRules.filter(r => r.action === 'allow' && ruleHasPerms(r, permSnap));
  if (!activeAllow.length && !st.isoAudio && permSnap.hasWebReq) {
    try { await api.permissions.remove({ permissions: ['webRequest', 'webRequestBlocking'] }); } catch {}
  }
  if (st.mode !== 'global') {
    const keepPatterns = new Set([
      ...(st.allowedSites || []).map(patternOf),
      ...(st.autoCorsSites || []).map(patternOf),
      ...activeAllow.flatMap(r => [patternOf(r.page), patternOf(r.cdn)]),
    ]);
    for (const origin of extraOriginsToCheck || []) {
      const pat = patternOf(origin);
      if (!keepPatterns.has(pat)) {
        try { await api.permissions.remove({ origins: [pat] }); } catch {}
      }
    }
  }
}

function bridgeStatePayload(st) {
  const permSnap = st._permSnap || { hasAllUrls: false, hasWebReq: false, origins: new Set() };
  const rules = (st.allBridgeRules || []).map(r => ({
    ...r,
    hasPerms: r.action === 'block' || ruleHasPerms(r, permSnap),
  }));
  return {
    corsBridgeRules: rules,
    permissions: {
      hasAllUrls: !!permSnap.hasAllUrls,
      hasWebReq: !!permSnap.hasWebReq,
      hasWebReqRead: !!permSnap.hasWebReqRead,
      origins: [...permSnap.origins],
    },
  };
}

let consentChain = Promise.resolve();

function changeConsent(op, payload) {
  consentChain = consentChain
    .then(async () => {
      const st = await load();
      if (op === 'add' || op === 'addBatch') {
        const inputs = Array.isArray(payload) ? payload : [payload];
        const toAdd = cleanSites(inputs);
        if (!toAdd.length) return { ok: false };
        const next = cleanSites([...st.allowedSites, ...toAdd]);
        await api.storage.sync.set({ allowedSites: next });
        return { ok: true, allowedSites: next };
      }
      if (op === 'remove') {
        const o = originOf(payload);
        if (!o) return { ok: false };
        const next = st.allowedSites.filter(x => x !== o);
        const nextCors = st.autoCorsSites.filter(x => x !== o);
        const removedCdns = st.allBridgeRules.filter(r => r.page === o).map(r => r.cdn);
        const nextLocal = st.corsPersistentRules.filter(r => r.page !== o && r.cdn !== o);
        const nextSession = st.corsSessionRules.filter(r => r.page !== o && r.cdn !== o);
        await api.storage.sync.set({ allowedSites: next, autoCorsSites: nextCors });
        await writeLocalRules(nextLocal);
        await writeSessionRules(nextSession);
        const nextAll = AceSites.cleanBridgeRules([...nextSession, ...nextLocal], st.excludedSites);
        await revokeUnusedBridgePerms({ ...st, allowedSites: next, autoCorsSites: nextCors }, nextAll, [o, ...removedCdns]);
        const fresh = await load();
        await syncBridge(fresh);
        await recheckAll();
        return { ok: true, allowedSites: next, autoCorsSites: nextCors, ...bridgeStatePayload(fresh) };
      }
      if (op === 'setMode') {
        const target = payload;
        if (target !== 'allowlist' && target !== 'global' && target !== 'disabled') return { ok: false };
        if (target === 'global' && !(await hasAllUrlsAccess())) return { ok: false, error: 'allUrlsDenied' };
        const nextLast = target === 'disabled' ? st.lastMode : target;
        await api.storage.sync.set({ mode: target, lastMode: nextLast, enabled: target !== 'disabled' });
        if (target === 'allowlist' && st.mode === 'global' && !st.isoAudio) {
          try {
            await api.permissions.remove({ origins: ['*://*/*'] });
          } catch {}
        }
        return { ok: true, mode: target, lastMode: nextLast, enabled: target !== 'disabled' };
      }
      if (op === 'excludeAdd' || op === 'excludeRemove' || op === 'excludeReset') {
        let next;
        if (op === 'excludeReset') {
          next = [...AceSites.DEFAULT_EXCLUSIONS];
        } else {
          const entries = AceSites.cleanHosts(Array.isArray(payload) ? payload : [payload]);
          if (!entries.length) return { ok: false };
          next =
            op === 'excludeAdd'
              ? AceSites.cleanHosts([...st.excludedSites, ...entries])
              : st.excludedSites.filter(x => !entries.includes(x));
        }
        await api.storage.sync.set({ excludedSites: next });
        return { ok: true, excludedSites: next };
      }
      if (op === 'autoCors') {
        const o = originOf(payload && payload.origin);
        if (!o) return { ok: false };
        const on = !!(payload && payload.enabled);
        const next = on
          ? cleanSites([...st.autoCorsSites, o])
          : st.autoCorsSites.filter(x => x !== o);
        await api.storage.sync.set({ autoCorsSites: next });
        return { ok: true, autoCorsSites: next };
      }
      if (op === 'autoCorsGlobal') {
        const enabled = !!(payload && payload.enabled);
        await api.storage.sync.set({ autoCorsGlobal: enabled });
        return { ok: true, autoCorsGlobal: enabled };
      }
      if (op === 'isoAudio') {
        const enabled = !!(payload && payload.enabled);
        if (enabled && !(st._permSnap && st._permSnap.hasWebReq && st._permSnap.hasAllUrls)) {
          return { ok: false, error: 'bridgePermMissing' };
        }
        await api.storage.sync.set({ isoAudio: enabled });
        if (!enabled) {
          if (typeof AceIsoAudio !== 'undefined') AceIsoAudio.stop();
          await revokeUnusedBridgePerms({ ...st, isoAudio: false }, st.allBridgeRules, []);
          if (st.mode !== 'global') {
            try { await api.permissions.remove({ origins: ['*://*/*'] }); } catch {}
          }
        }
        const fresh = await load();
        await syncBridge(fresh);
        await recheckAll();
        return { ok: true, isoAudio: fresh.isoAudio === true, ...bridgeStatePayload(fresh) };
      }
      if (op === 'bridgeAdd') {
        const pers = payload && payload.persistence === 'local' ? 'local' : 'session';
        const offer = typeof (payload && payload.tabId) === 'number' ? netDiagBridgeOffers.get(payload.tabId) : null;
        const normUrl = AceSites.normalizeBridgeUrl(payload && payload.url);
        const serverVerifiedHex = !!(
          payload &&
          payload.publicHexConfirmed === true &&
          offer &&
          offer.cachePublic === true &&
          offer.page === originOf(payload.page) &&
          offer.cdn === originOf(payload.cdn) &&
          offer.exactUrl &&
          normUrl &&
          offer.exactUrl === normUrl
        );
        const checkedPayload = payload && typeof payload === 'object'
          ? { ...payload, publicHexConfirmed: serverVerifiedHex }
          : payload;
        const vres = AceSites.validateBridgeRule(checkedPayload, st.excludedSites, pers);
        if (!vres.ok) return { ok: false, error: 'invalidBridgeRule', reason: vres.reason };
        const cand = vres.rule;
        if (cand.action === 'allow' && !(payload && payload.allowMissingPerms)) {
          if (!ruleHasPerms(cand, st._permSnap)) return { ok: false, error: 'bridgePermMissing' };
        }
        const key = AceSites.ruleTargetKey(cand);
        const prevCdns = st.allBridgeRules.filter(r => AceSites.ruleTargetKey(r) === key && r.action === 'allow').map(r => r.cdn);
        let nextLocal = st.corsPersistentRules.filter(r => AceSites.ruleTargetKey(r) !== key);
        let nextSession = st.corsSessionRules.filter(r => AceSites.ruleTargetKey(r) !== key);
        if (cand.persistence === 'local') {
          nextLocal = AceSites.cleanBridgeRules([...nextLocal, cand], st.excludedSites, 'local');
        } else {
          nextSession = AceSites.cleanBridgeRules([...nextSession, cand], st.excludedSites, 'session');
        }
        await writeLocalRules(nextLocal);
        await writeSessionRules(nextSession);
        const nextAll = AceSites.cleanBridgeRules([...nextSession, ...nextLocal], st.excludedSites);
        if (cand.action === 'block') {
          await revokeUnusedBridgePerms(st, nextAll, prevCdns);
        }
        const fresh = await load();
        await syncBridge(fresh);
        await recheckAll();
        return { ok: true, ...bridgeStatePayload(fresh) };
      }
      if (op === 'bridgeRemove') {
        const pers = payload && payload.persistence === 'local' ? 'local' : 'session';
        const cand = AceSites.normalizeBridgeRule(payload, st.excludedSites, pers) || AceSites.normalizeBridgeRule(payload, st.excludedSites);
        const key = cand ? AceSites.ruleTargetKey(cand) : (payload && payload.key) || '';
        if (!key) return { ok: false };
        const removedCdns = st.allBridgeRules.filter(r => AceSites.ruleTargetKey(r) === key && r.action === 'allow').map(r => r.cdn);
        const nextLocal = st.corsPersistentRules.filter(r => AceSites.ruleTargetKey(r) !== key);
        const nextSession = st.corsSessionRules.filter(r => AceSites.ruleTargetKey(r) !== key);
        await writeLocalRules(nextLocal);
        await writeSessionRules(nextSession);
        const nextAll = AceSites.cleanBridgeRules([...nextSession, ...nextLocal], st.excludedSites);
        await revokeUnusedBridgePerms(st, nextAll, removedCdns);
        const fresh = await load();
        await syncBridge(fresh);
        await recheckAll();
        return { ok: true, ...bridgeStatePayload(fresh) };
      }
      if (op === 'bridgeImport') {
        const mode = payload && payload.mode === 'replace' ? 'replace' : 'merge';
        const incoming = AceSites.cleanBridgeRules(payload && payload.rules, st.excludedSites, 'local');
        const nextLocal = mode === 'replace'
          ? incoming
          : AceSites.cleanBridgeRules([...st.corsPersistentRules, ...incoming], st.excludedSites, 'local');
        const nextSession = mode === 'replace' ? [] : st.corsSessionRules;
        await writeLocalRules(nextLocal);
        if (mode === 'replace') await writeSessionRules([]);
        const nextAll = AceSites.cleanBridgeRules([...nextSession, ...nextLocal], st.excludedSites);
        const removedCdns = st.allBridgeRules.filter(r => r.action === 'allow').map(r => r.cdn);
        await revokeUnusedBridgePerms(st, nextAll, removedCdns);
        const fresh = await load();
        await syncBridge(fresh);
        await recheckAll();
        return { ok: true, ...bridgeStatePayload(fresh) };
      }
      if (op === 'resetAll') {
        const oldAll = [...(st.allowedSites || []), ...(st.autoCorsSites || []), ...st.allBridgeRules.flatMap(r => [r.page, r.cdn])];
        await writeLocalRules([]);
        await writeSessionRules([]);
        await api.storage.sync.set({ ...DEFAULTS, excludedSites: [...AceSites.DEFAULT_EXCLUSIONS], ace2: true });
        try { await api.storage.sync.remove(['corsBridgePairs', 'corsBridgeRules']); } catch {}
        try { await api.permissions.remove({ permissions: ['webRequest', 'webRequestBlocking'] }); } catch {}
        try { await api.permissions.remove({ origins: ['*://*/*', ...new Set(oldAll.map(patternOf))] }); } catch {}
        const fresh = await load();
        await syncBridge(fresh);
        await recheckAll();
        return { ok: true, ...bridgeStatePayload(fresh) };
      }
      return { ok: false };
    })
    .catch(e => ({ ok: false, error: String((e && e.message) || e) }));
  return consentChain;
}

/* --- MAIN-движок: только во фрейм с подтверждённым согласием --- */

/* Firefox разрешает promise даже при неудаче в отдельном кадре — ошибка лежит
 * в result.error. Успех = ни одной ошибки, иначе честный отказ. */
const injectOk = results => Array.isArray(results) && results.length > 0 && results.every(r => !r.error);

async function injectEngine(tabId, frameId) {
  try {
    const results = await api.scripting.executeScript({
      target: { tabId, frameIds: [frameId] },
      files: ['engine.js'],
      world: 'MAIN',
    });
    const ok = injectOk(results);
    if (!ok) console.warn('[ACE] движок не внедрён в кадр', tabId, frameId, JSON.stringify(results));
    return ok;
  } catch (e) {
    console.warn('[ACE] движок не внедрён в кадр', tabId, frameId, String(e));
    return false;
  }
}

/* Разрешён ли фрейм: проверяем режим, всю цепочку предков (включая about:blank /
 * about:srcdoc при ненулевом унаследованном origin), исключения и host-доступ.
 * Sandboxed-фреймы с непрозрачным origin ('null') никогда не наследуют доступ. */
async function frameAllowed(sender, clientOrigin, preloaded) {
  if (!sender.tab || sender.tab.id == null || sender.frameId == null) {
    return { ok: false, top: null, frame: null, excluded: false };
  }
  const st = preloaded || (await load());
  const checkMode = st.mode === 'disabled' ? st.lastMode : st.mode;

  let allFrames = [];
  try {
    allFrames = (await api.webNavigation.getAllFrames({ tabId: sender.tab.id })) || [];
  } catch {}
  const byId = new Map(allFrames.map(f => [f.frameId, f]));
  const topFrame = byId.get(0);
  const top = originOf((topFrame && topFrame.url) || (sender.frameId === 0 ? sender.url : null));
  if (!top) return { ok: false, top: null, frame: null, excluded: false };

  const senderUrl = sender.url || '';
  let frame = originOf(senderUrl);
  const ancestors = [];

  // обходим предков вверх до верхнего окна
  let cur = byId.get(sender.frameId);
  let nearestHttp = frame;
  while (cur && cur.parentFrameId >= 0) {
    const parent = byId.get(cur.parentFrameId);
    if (!parent) break;
    const po = originOf(parent.url);
    if (po) {
      if (!nearestHttp) nearestHttp = po;
      ancestors.push(po);
    }
    cur = parent;
  }

  if (!frame) {
    // about:blank / about:srcdoc / blob: только с реальным унаследованным origin (не opaque 'null')
    const isInheritedDoc =
      senderUrl === 'about:blank' ||
      senderUrl.startsWith('about:blank#') ||
      senderUrl.startsWith('about:srcdoc') ||
      senderUrl.startsWith('blob:');
    const reported = originOf(clientOrigin);
    if (!isInheritedDoc || !reported || !nearestHttp || reported !== nearestHttp) {
      return { ok: false, top, frame: null, excluded: false };
    }
    frame = nearestHttp;
  }

  const chain = [...new Set([frame, ...ancestors, top])];

  if (checkMode === 'global') {
    if (chain.some(o => AceSites.isExcluded(o, st.excludedSites))) {
      return { ok: false, top, frame, excluded: true };
    }
    const ok = await hasAllUrlsAccess();
    return { ok, top, frame, excluded: false };
  }

  const ok = chain.every(o => st.allowedSites.includes(o)) && (await hasAccess(chain));
  return { ok, top, frame, excluded: false };
}

/* --- сообщения --- */

api.runtime.onMessage.addListener((msg, sender) => {
  if (!msg) return;

  if (msg.type === 'ac-check') {
    // релей спрашивает согласие; заодно получаем свежие настройки
    return (async () => {
      let verdict;
      let st;
      try {
        st = await load();
        verdict = await frameAllowed(sender, msg.frameOrigin, st);
      } catch {
        return { ok: false };
      }
      if (verdict.ok && st.enabled && !msg.engine) {
        if (!originOf(sender.url)) {
          const cur = await api.webNavigation.getFrame({ tabId: sender.tab.id, frameId: sender.frameId }).catch(() => null);
          if (!cur || originOf(cur.url) || String(cur.url || '').split('#')[0] !== String(sender.url || '').split('#')[0]) {
            return { ok: true, allowed: false, excluded: false, settings: st };
          }
        }
        await injectEngine(sender.tab.id, sender.frameId);
      }
      return { ok: true, allowed: verdict.ok, excluded: !!verdict.excluded, settings: st };
    })();
  }

  if (
    (msg.type === 'ac-bridge-list' || msg.type === 'ac-bridge-state') &&
    sender.id === api.runtime.id &&
    typeof sender.url === 'string' &&
    sender.url.startsWith(api.runtime.getURL(''))
  ) {
    return load().then(st => ({ ok: true, ...bridgeStatePayload(st) }));
  }

  if (
    msg.type === 'ac-netdiag-start' &&
    sender.id === api.runtime.id &&
    typeof sender.url === 'string' &&
    sender.url.startsWith(api.runtime.getURL(''))
  ) {
    return startNetDiag(msg.tabId, msg.pageOrigin);
  }

  if (
    msg.type === 'ac-netdiag-status' &&
    sender.id === api.runtime.id &&
    typeof sender.url === 'string' &&
    sender.url.startsWith(api.runtime.getURL(''))
  ) {
    return Promise.resolve({ ok: true, trace: getNetDiagTrace(msg.tabId) });
  }

  if (
    msg.type === 'ac-netdiag-stop' &&
    sender.id === api.runtime.id &&
    typeof sender.url === 'string' &&
    sender.url.startsWith(api.runtime.getURL(''))
  ) {
    stopNetDiagListeners();
    return Promise.resolve({ ok: true, trace: getNetDiagTrace(msg.tabId) });
  }

  if (
    msg.type === 'ac-netdiag-bridge-offer' &&
    sender.id === api.runtime.id &&
    typeof sender.url === 'string' &&
    sender.url.startsWith(api.runtime.getURL(''))
  ) {
    return Promise.resolve({ ok: true, offer: netDiagBridgeOffers.get(msg.tabId) || null });
  }

  if (
    msg.type === 'ac-iso-diag' &&
    sender.id === api.runtime.id &&
    typeof sender.url === 'string' &&
    sender.url.startsWith(api.runtime.getURL(''))
  ) {
    return Promise.resolve({
      ok: true,
      diag: typeof AceIsoAudio !== 'undefined'
        ? AceIsoAudio.getDiagnostics(typeof msg.tabId === 'number' ? msg.tabId : null)
        : null,
    });
  }

  // менять согласие, режим, исключения и правила CORS-моста могут только собственные страницы расширения
  if (
    msg.type === 'ac-consent' &&
    sender.id === api.runtime.id &&
    typeof sender.url === 'string' &&
    sender.url.startsWith(api.runtime.getURL(''))
  ) {
    return changeConsent(msg.op, msg.payload !== undefined ? msg.payload : msg.origin);
  }

  if (msg.type === 'badge' && sender.tab && sender.tab.id != null) {
    setBadge(sender.tab.id, sender.frameId ?? 0, msg.state);
  }
});

/* --- badge: карта фреймов вкладки, красим по самому «интересному» --- */

const BADGE = {
  on: { text: '', color: '#2E9E5B' },
  idle: { text: '', color: '#2E9E5B' },
  warn: { text: '!', color: '#C98A00' },
  conflict: { text: '!', color: '#C98A00' },
  cors: { text: '~', color: '#C98A00' },
  off: { text: '×', color: '#777E8C' },
  offsite: { text: 's', color: '#777E8C' },
  block: { text: 'D', color: '#C43D3D' },
};
const PRIORITY = ['conflict', 'warn', 'on', 'cors', 'block', 'offsite', 'off', 'idle'];

/** tabId → (frameId → state) */
const perTab = new Map();

function setBadge(tabId, frameId, state) {
  let frames = perTab.get(tabId);
  if (!frames) {
    frames = new Map();
    perTab.set(tabId, frames);
  }
  frames.set(frameId, state);
  const best = [...frames.values()].sort(
    (a, b) => PRIORITY.indexOf(a) - PRIORITY.indexOf(b),
  )[0];
  const b = BADGE[best] || BADGE.on;
  action.setBadgeText({ tabId, text: b.text });
  if (b.text) {
    action.setBadgeBackgroundColor({ tabId, color: b.color });
  }
}

api.tabs.onRemoved.addListener(tabId => {
  perTab.delete(tabId);
  bridgeRuntime.tabTops.delete(tabId);
  bridgeRuntime.approvedFinalUrls.delete(tabId);
  if (netDiagState.tabId === tabId) stopNetDiagListeners();
  netDiagResults.delete(tabId);
  netDiagBridgeOffers.delete(tabId);
});

/* --- локальная read-only диагностика медиазапросов (по явному клику, без blocking) --- */

const netDiagResults = new Map(); // tabId → строго обезличенная сводка в памяти
const netDiagBridgeOffers = new Map(); // tabId → { page, cdn, originRole, bridgeEligibility } только для UI (НЕ в Copy diagnostics)
const netDiagState = {
  active: false,
  tabId: -1,
  pageOrigin: null,
  timer: 0,
  originIds: new Map(), // локальный словарь индексов на время окна (сбрасывается при стопе)
  chains: new Map(), // requestId → обезличенная цепочка шагов
  order: [],
  candidateCdn: null,
  candidateRole: null,
};

function netDiagOriginIdx(orig) {
  if (!orig) return -1;
  if (!netDiagState.originIds.has(orig)) netDiagState.originIds.set(orig, netDiagState.originIds.size);
  return netDiagState.originIds.get(orig);
}

function netDiagOriginRole(orig, pageOrigin) {
  if (!orig) return 'unknown';
  if (pageOrigin && orig === pageOrigin) return 'page';
  try {
    const h = new URL(orig).hostname;
    const ph = pageOrigin ? new URL(pageOrigin).hostname : '';
    if (ph) {
      const pTail = ph.split('.').slice(-2).join('.');
      const hTail = h.split('.').slice(-2).join('.');
      if (pTail && pTail === hTail && !/^\d+\.\d+\.\d+\.\d+$/.test(h)) return 'same_site_subdomain';
    }
  } catch {}
  return 'third_party';
}

function netDiagHeaderVal(headers, name) {
  const low = name.toLowerCase();
  for (const h of headers || []) {
    if (h.name && h.name.toLowerCase() === low) return String(h.value || '').trim();
  }
  return null;
}

function netDiagMediaKind(headers) {
  const ct = (netDiagHeaderVal(headers, 'content-type') || '').split(';')[0].trim().toLowerCase();
  if (!ct) return 'unknown';
  if (ct.startsWith('video/') || ct.startsWith('audio/') || ct.includes('mpegurl') || ct === 'application/octet-stream' || ct === 'binary/octet-stream') {
    return 'media';
  }
  if (BLOCKED_BRIDGE_CT_PREFIXES.some(p => ct.startsWith(p))) return 'document_or_data';
  return 'other';
}

function netDiagAnalyzeHeaders(headers, pageOrigin) {
  const acao = netDiagHeaderVal(headers, 'access-control-allow-origin');
  let acaoMatch = 'none';
  if (acao === '*') acaoMatch = 'wildcard';
  else if (acao) {
    acaoMatch = pageOrigin && acao === pageOrigin ? 'matches_page' : 'mismatch';
  }
  const ccTokens = parseCacheControlTokens(headers);
  const sensitiveVary = hasSensitiveVaryHeader(headers);
  const varyLow = mergedHeaderVal(headers, 'vary').toLowerCase();
  return {
    hasAcao: acao !== null,
    acaoMatch,
    hasVaryOrigin: varyLow.includes('origin'),
    hasSensitiveVary: sensitiveVary,
    hasSetCookie: netDiagHeaderVal(headers, 'set-cookie') !== null,
    hasAuthChallenge: netDiagHeaderVal(headers, 'www-authenticate') !== null,
    cachePrivate: ccTokens.has('private') || sensitiveVary,
    cacheNoStore: ccTokens.has('no-store') || ccTokens.has('no-cache'),
    cachePublic: ccTokens.has('public') && !ccTokens.has('private') && !ccTokens.has('no-store') && !ccTokens.has('no-cache') && !sensitiveVary,
    mediaKind: netDiagMediaKind(headers),
  };
}

function netDiagBuildTrace(tabId) {
  const rec = netDiagState.tabId === tabId ? netDiagState : null;
  const rawItems = rec
    ? rec.order
        .map(id => rec.chains.get(id))
        .filter(Boolean)
        .slice(0, 12)
    : [];
  let redirectCount = 0;
  let originChanged = false;
  const distinctIdx = new Set();
  for (const c of rawItems) {
    if (c.redirectsCount > redirectCount) redirectCount = c.redirectsCount;
    if (c.originChanged) originChanged = true;
    for (const h of c.hops) {
      if (h.originIdx >= 0) distinctIdx.add(h.originIdx);
      if (h.nextOriginIdx >= 0) distinctIdx.add(h.nextOriginIdx);
    }
  }
  const sanitizeChain = c => ({
    reqType: c.reqType,
    method: c.method,
    redirectsCount: c.redirectsCount,
    originChanged: c.originChanged,
    reqCookieOnPageOnly: !!c.reqCookieOnPageOnly,
    reqCookieOnCrossOrigin: !!c.reqCookieOnCrossOrigin,
    reqAuthPresent: !!c.reqAuthPresent,
    finalStatus: c.finalStatus,
    finalHasAcao: c.finalHasAcao,
    finalAcaoMatch: c.finalAcaoMatch,
    finalMediaKind: c.finalMediaKind || 'unknown',
    finalTargetRole: c.finalTargetRole || 'unknown',
    finalCachePublic: !!c.finalCachePublic,
    finalCacheNoStore: !!c.finalCacheNoStore,
    errored: c.errored,
    hops: c.hops.map(h => ({
      kind: h.kind,
      statusCode: h.statusCode,
      originRole: h.originRole,
      nextOriginRole: h.nextOriginRole || null,
      originChanged: !!h.originChanged,
      reqHasCookie: !!h.reqHasCookie,
      reqHasAuth: !!h.reqHasAuth,
      hasAcao: !!h.hasAcao,
      acaoMatch: h.acaoMatch || 'none',
      hasVaryOrigin: !!h.hasVaryOrigin,
      hasSetCookie: !!h.hasSetCookie,
      hasAuthChallenge: !!h.hasAuthChallenge,
      cachePrivate: !!h.cachePrivate,
      cacheNoStore: !!h.cacheNoStore,
      cachePublic: !!h.cachePublic,
      mediaKind: h.mediaKind || 'unknown',
      isPrivateIp: !!h.isPrivateIp,
    })),
  });

  const mediaRaw = rawItems.filter(c => c.reqType === 'media').slice(0, 6);
  const probeRaw = rawItems.filter(c => c.reqType === 'probe').slice(0, 6);
  const mediaChains = mediaRaw.map(sanitizeChain);
  const probeChains = probeRaw.map(sanitizeChain);
  const sanitizedChains = rawItems.map(sanitizeChain);

  const rawHead = probeRaw.find(c => c.method === 'HEAD') || null;
  const rawGet = probeRaw.find(c => c.method === 'GET') || null;
  const rawMedia = mediaRaw[0] || null;
  const rawRef = rawMedia || rawGet || rawHead || null;
  const headC = rawHead ? sanitizeChain(rawHead) : null;
  const getC = rawGet ? sanitizeChain(rawGet) : null;
  const mediaC = rawMedia ? sanitizeChain(rawMedia) : null;
  const ref = mediaC || getC || headC;

  const refCdnHolder = (rawRef && rawRef.candidateCdn ? rawRef : null)
    || mediaRaw.find(c => c.candidateCdn)
    || probeRaw.find(c => c.candidateCdn)
    || rec;
  const candCdn = (refCdnHolder && refCdnHolder.candidateCdn) || null;
  const candRole = (refCdnHolder && refCdnHolder.candidateRole) || (rec && rec.candidateRole) || 'third_party';

  let diagnosis = 'no_requests_captured';
  let bridgeEligibility = 'no_requests';
  let ruleBlockReason = null;
  let sensitivePathKind = null;
  let sensitivePathHop = null;
  let publicHexVerified = false;
  let eligibleOffer = false;

  const inspectChainSens = c => {
    if (!c) return { kind: null, hop: null };
    if (c.hasNamedSensitive) return { kind: 'named_segment', hop: c.sourceSensitiveKind === 'named_segment' ? 'source_url' : 'redirect_target' };
    if (c.hasJwtSensitive) return { kind: 'jwt_segment', hop: c.sourceSensitiveKind === 'jwt_segment' ? 'source_url' : 'redirect_target' };
    if (c.sourceHasHex || c.redirectHasHex || c.finalHasHex) {
      return { kind: 'hex_segment', hop: c.sourceHasHex ? 'source_url' : 'redirect_target' };
    }
    if (c.hasInvalidPath) return { kind: 'invalid_path', hop: 'source_url' };
    return { kind: null, hop: null };
  };
  const sensSummary = inspectChainSens(rawRef) ;
  sensitivePathKind = sensSummary.kind;
  sensitivePathHop = sensSummary.hop;

  if (sanitizedChains.length) {
    const anyAuth = sanitizedChains.some(c => c.reqAuthPresent || c.hops.some(h => h.reqHasAuth || h.hasAuthChallenge));
    const anyCrossCookie = sanitizedChains.some(c => c.reqCookieOnCrossOrigin);
    const anyFinalSetCookie = sanitizedChains.some(c => c.hops.some(h => h.kind === 'response' && h.hasSetCookie));
    const anyRedirectSetCookie = sanitizedChains.some(c => c.hops.some(h => h.kind === 'redirect' && h.hasSetCookie));
    const anyPrivateOrDoc = sanitizedChains.some(c =>
      c.hops.some(h => h.cachePrivate || (h.kind === 'response' && h.mediaKind === 'document_or_data')),
    );
    const anyMismatch = sanitizedChains.some(c => c.finalAcaoMatch === 'mismatch');
    const getOk = getC && getC.finalStatus >= 200 && getC.finalStatus < 400 && (getC.finalAcaoMatch === 'wildcard' || getC.finalAcaoMatch === 'matches_page');
    const mediaOk = mediaC && mediaC.finalStatus >= 200 && mediaC.finalStatus < 400 && (mediaC.finalAcaoMatch === 'wildcard' || mediaC.finalAcaoMatch === 'matches_page');
    const headBad = headC && (headC.errored || headC.finalStatus >= 400 || !headC.finalHasAcao);

    if (distinctIdx.size <= 1 && !originChanged && ref && ref.hops.every(h => h.originRole === 'page')) {
      diagnosis = 'same_origin_no_cors_needed';
      bridgeEligibility = 'not_needed_same_origin';
    } else if (mediaOk || (headBad && getOk) || getOk) {
      diagnosis = headBad && getOk ? 'head_failed_get_has_acao' : 'cors_confirmed_on_get';
      bridgeEligibility = 'already_cors';
    } else if (anyAuth) {
      diagnosis = 'auth_in_request';
      bridgeEligibility = 'blocked_auth';
    } else if (anyCrossCookie) {
      diagnosis = 'cookie_in_cross_origin_request';
      bridgeEligibility = 'blocked_cross_cookie';
    } else if (anyMismatch) {
      diagnosis = 'acao_origin_mismatch';
      bridgeEligibility = 'blocked_auth';
    } else if (anyFinalSetCookie) {
      diagnosis = 'set_cookie_on_final_response';
      bridgeEligibility = 'blocked_final_set_cookie';
    } else if (anyPrivateOrDoc) {
      diagnosis = 'document_or_private_response';
      bridgeEligibility = 'blocked_private_or_doc';
    } else if (ref && ref.errored) {
      diagnosis = ref.redirectsCount > 0 ? 'no_acao_on_redirect_or_final' : 'network_or_cors_error';
      bridgeEligibility = 'network_error';
    } else if (ref && !ref.finalHasAcao) {
      diagnosis = anyRedirectSetCookie ? 'redirect_set_cookie_only' : 'no_acao_on_final_response';
      const anySigned = (rawRef && rawRef.hasSignedQuery) || (rawGet && rawGet.hasSignedQuery) || (rawMedia && rawMedia.hasSignedQuery);
      const refSens = inspectChainSens(rawRef);
      if (anySigned) {
        ruleBlockReason = 'bridgeErrSignedQuery';
        bridgeEligibility = 'blocked_sensitive_or_signed';
      } else if (refSens.kind === 'named_segment') {
        ruleBlockReason = 'bridgeErrNamedSensitiveSegment';
        bridgeEligibility = 'blocked_sensitive_or_signed';
      } else if (refSens.kind === 'jwt_segment') {
        ruleBlockReason = 'bridgeErrJwtSegment';
        bridgeEligibility = 'blocked_sensitive_or_signed';
      } else if (refSens.kind === 'invalid_path') {
        ruleBlockReason = 'bridgeErrInvalidUrl';
        bridgeEligibility = 'blocked_sensitive_or_signed';
      } else if (refSens.kind === 'hex_segment' && rawRef && !rawRef.sourceHasHex) {
        ruleBlockReason = 'bridgeErrHiddenRedirectHex';
        bridgeEligibility = 'blocked_sensitive_or_signed';
      } else if (refSens.kind === 'hex_segment' && !(ref.finalCachePublic && !ref.finalCacheNoStore)) {
        ruleBlockReason = 'bridgeErrHexUnverified';
        bridgeEligibility = 'blocked_hex_unverified';
      } else if ((originChanged || (refSens.kind === 'hex_segment' && ref.finalTargetRole !== 'page')) && rec && rec.pageOrigin && candCdn) {
        const isPublicHex = refSens.kind === 'hex_segment' && !!ref.finalCachePublic && !ref.finalCacheNoStore;
        const testUrl = (rawRef && rawRef.sourceUrl) || (((rawRef && rawRef.startOrigin) || rec.pageOrigin) + '/probe');
        const val = AceSites.validateBridgeRule(
          {
            page: rec.pageOrigin,
            cdn: candCdn,
            scope: 'exact',
            action: 'allow',
            persistence: 'session',
            url: testUrl,
            allowRedirect: originChanged,
            publicHexConfirmed: isPublicHex,
          },
          bridgeRuntime.excludedSites,
          'session',
        );
        if (val.ok) {
          eligibleOffer = true;
          publicHexVerified = isPublicHex;
          bridgeEligibility = isPublicHex
            ? 'eligible_public_hex'
            : candRole === 'same_site_subdomain'
              ? 'eligible_same_site_redirect'
              : 'eligible_external_redirect';
        } else {
          ruleBlockReason = val.reason;
          bridgeEligibility = val.reason === 'bridgeErrOriginMismatch'
            ? 'blocked_scope_mismatch'
            : (val.reason === 'bridgeErrExcluded' || val.reason === 'bridgeErrPrivateHost')
              ? 'blocked_private_or_doc'
              : 'blocked_sensitive_or_signed';
        }
      }
    } else {
      diagnosis = 'network_or_cors_error';
      bridgeEligibility = 'network_error';
    }
  }

  if (eligibleOffer && rec && rec.pageOrigin && candCdn) {
    netDiagBridgeOffers.set(tabId, {
      page: rec.pageOrigin,
      cdn: candCdn,
      originRole: candRole || 'third_party',
      bridgeEligibility,
      cachePublic: publicHexVerified,
      exactUrl: (rawRef && rawRef.sourceUrl) || null,
    });
  } else if (rec && sanitizedChains.length) {
    netDiagBridgeOffers.delete(tabId);
  }

  return {
    active: netDiagState.active && netDiagState.tabId === tabId,
    requestsCount: sanitizedChains.length,
    mediaRequestsCount: mediaChains.length,
    probeRequestsCount: probeChains.length,
    hasRedirect: redirectCount > 0,
    redirectCount,
    originChanged,
    distinctOriginsCount: distinctIdx.size,
    finalTargetRole: (ref && ref.finalTargetRole) || candRole || 'unknown',
    finalCachePublic: !!(ref && ref.finalCachePublic),
    sensitivePathKind,
    sensitivePathHop,
    diagnosis,
    bridgeEligibility,
    ruleBlockReason,
    mediaChains,
    probeChains,
    chains: sanitizedChains.slice(0, 6),
  };
}

function getNetDiagTrace(tabId) {
  if (netDiagState.active && netDiagState.tabId === tabId) {
    const snap = netDiagBuildTrace(tabId);
    netDiagResults.set(tabId, snap);
    return snap;
  }
  return netDiagResults.get(tabId) || null;
}

function ensureNetDiagChain(d) {
  if (netDiagState.chains.has(d.requestId)) return netDiagState.chains.get(d.requestId);
  if (netDiagState.order.length >= 20) return null;
  const c = {
    reqType: d.type === 'media' ? 'media' : 'probe',
    method: String(d.method || 'GET').toUpperCase(),
    redirectsCount: 0,
    originChanged: false,
    reqCookieOnPageOnly: false,
    reqCookieOnCrossOrigin: false,
    reqAuthPresent: false,
    hasSignedQuery: false,
    hasNamedSensitive: false,
    hasJwtSensitive: false,
    hasInvalidPath: false,
    sourceSensitiveKind: null,
    sourceHasHex: false,
    redirectHasHex: false,
    finalHasHex: false,
    sourceUrl: null,
    startOrigin: null,
    candidateCdn: null,
    candidateRole: null,
    pendingSendMeta: null,
    finalStatus: 0,
    finalHasAcao: false,
    finalAcaoMatch: 'none',
    finalMediaKind: 'unknown',
    finalTargetRole: 'unknown',
    finalCachePublic: false,
    finalCacheNoStore: false,
    errored: false,
    hops: [],
  };
  netDiagState.chains.set(d.requestId, c);
  netDiagState.order.push(d.requestId);
  return c;
}

function noteNetDiagChainUrl(c, rawUrl, hopKind) {
  if (!c || typeof rawUrl !== 'string') return;
  const orig = originOf(rawUrl);
  if (!c.startOrigin && orig) c.startOrigin = orig;
  if (!c.sourceUrl && hopKind === 'start') c.sourceUrl = AceSites.normalizeBridgeUrl(rawUrl);
  if (AceSites.hasSignedQuery(rawUrl)) c.hasSignedQuery = true;
  const kind = AceSites.classifySensitiveUrlPath(rawUrl);
  if (hopKind === 'start' && !c.sourceSensitiveKind && kind) c.sourceSensitiveKind = kind;
  if (kind === 'named_segment') c.hasNamedSensitive = true;
  else if (kind === 'jwt_segment') c.hasJwtSensitive = true;
  else if (kind === 'invalid_path') c.hasInvalidPath = true;
  else if (kind === 'hex_segment') {
    if (hopKind === 'start' && c.redirectsCount === 0) c.sourceHasHex = true;
    else if (hopKind === 'redirect') c.redirectHasHex = true;
    else if (hopKind === 'response') c.finalHasHex = true;
  }
  if (orig && netDiagState.pageOrigin && orig !== netDiagState.pageOrigin) {
    const role = netDiagOriginRole(orig, netDiagState.pageOrigin);
    c.candidateCdn = orig;
    c.candidateRole = role;
    if (c.reqType === 'media' || c.reqType === 'probe') {
      netDiagState.candidateCdn = orig;
      netDiagState.candidateRole = role;
    }
  }
}

function onNetDiagSendHeaders(d) {
  if (!netDiagState.active || d.tabId !== netDiagState.tabId) return;
  const c = ensureNetDiagChain(d);
  if (!c) return;
  noteNetDiagChainUrl(c, d.url, c.hops.length === 0 ? 'start' : 'response');
  const orig = originOf(d.url);
  const hasCookie = hasHeader(d.requestHeaders, 'cookie');
  const hasAuth = hasHeader(d.requestHeaders, 'authorization');
  if (hasAuth) c.reqAuthPresent = true;
  if (hasCookie) {
    if (orig && netDiagState.pageOrigin && orig === netDiagState.pageOrigin) c.reqCookieOnPageOnly = true;
    else c.reqCookieOnCrossOrigin = true;
  }
  c.pendingSendMeta = { reqHasCookie: hasCookie, reqHasAuth: hasAuth };
}

function onNetDiagRedirect(d) {
  if (!netDiagState.active || d.tabId !== netDiagState.tabId) return;
  const c = ensureNetDiagChain(d);
  if (!c || c.hops.length >= 8) return;
  const orig = originOf(d.url);
  const nextOrig = originOf(d.redirectUrl);
  noteNetDiagChainUrl(c, d.url, c.redirectsCount === 0 ? 'start' : 'redirect');
  noteNetDiagChainUrl(c, d.redirectUrl, 'redirect');
  const oIdx = netDiagOriginIdx(orig);
  const nIdx = netDiagOriginIdx(nextOrig);
  const changed = !!(orig && nextOrig && orig !== nextOrig);
  if (changed) c.originChanged = true;
  c.redirectsCount++;
  const nextRole = netDiagOriginRole(nextOrig, netDiagState.pageOrigin);
  const sm = c.pendingSendMeta || { reqHasCookie: false, reqHasAuth: false };
  c.pendingSendMeta = null;
  const ha = netDiagAnalyzeHeaders(d.responseHeaders, netDiagState.pageOrigin);
  c.hops.push({
    kind: 'redirect',
    statusCode: Number(d.statusCode) || 0,
    originIdx: oIdx,
    nextOriginIdx: nIdx,
    originRole: netDiagOriginRole(orig, netDiagState.pageOrigin),
    nextOriginRole: nextRole,
    originChanged: changed,
    reqHasCookie: sm.reqHasCookie,
    reqHasAuth: sm.reqHasAuth,
    ...ha,
    isPrivateIp: d.ip ? AceSites.isPrivateOrLocalHost(d.ip) : false,
  });
  netDiagResults.set(netDiagState.tabId, netDiagBuildTrace(netDiagState.tabId));
}

function onNetDiagHeaders(d) {
  if (!netDiagState.active || d.tabId !== netDiagState.tabId) return;
  if (d.statusCode >= 300 && d.statusCode < 400) return; // фиксируется в onBeforeRedirect
  const c = ensureNetDiagChain(d);
  if (!c || c.hops.length >= 8) return;
  const orig = originOf(d.url);
  noteNetDiagChainUrl(c, d.url, c.redirectsCount === 0 && !c.sourceUrl ? 'start' : 'response');
  const oIdx = netDiagOriginIdx(orig);
  const role = netDiagOriginRole(orig, netDiagState.pageOrigin);
  const sm = c.pendingSendMeta || { reqHasCookie: false, reqHasAuth: false };
  c.pendingSendMeta = null;
  const ha = netDiagAnalyzeHeaders(d.responseHeaders, netDiagState.pageOrigin);
  c.finalStatus = Number(d.statusCode) || 0;
  c.finalHasAcao = ha.hasAcao;
  c.finalAcaoMatch = ha.acaoMatch;
  c.finalMediaKind = ha.mediaKind;
  c.finalTargetRole = role;
  c.finalCachePublic = !!ha.cachePublic;
  c.finalCacheNoStore = !!ha.cacheNoStore;
  c.hops.push({
    kind: 'response',
    statusCode: c.finalStatus,
    originIdx: oIdx,
    nextOriginIdx: -1,
    originRole: role,
    originChanged: false,
    reqHasCookie: sm.reqHasCookie,
    reqHasAuth: sm.reqHasAuth,
    ...ha,
    isPrivateIp: d.ip ? AceSites.isPrivateOrLocalHost(d.ip) : false,
  });
  netDiagResults.set(netDiagState.tabId, netDiagBuildTrace(netDiagState.tabId));
}

function onNetDiagDone(d) {
  if (!netDiagState.active || d.tabId !== netDiagState.tabId) return;
  const c = netDiagState.chains.get(d.requestId);
  if (!c) return;
  if (!c.finalStatus && d.statusCode) c.finalStatus = Number(d.statusCode) || 0;
  netDiagResults.set(netDiagState.tabId, netDiagBuildTrace(netDiagState.tabId));
}

function onNetDiagError(d) {
  if (!netDiagState.active || d.tabId !== netDiagState.tabId) return;
  const c = ensureNetDiagChain(d);
  if (!c) return;
  c.errored = true;
  netDiagResults.set(netDiagState.tabId, netDiagBuildTrace(netDiagState.tabId));
}

function stopNetDiagListeners() {
  clearTimeout(netDiagState.timer);
  netDiagState.timer = 0;
  const prevTab = netDiagState.tabId;
  if (prevTab >= 0) {
    netDiagState.active = false;
    netDiagResults.set(prevTab, { ...netDiagBuildTrace(prevTab), active: false });
  }
  netDiagState.active = false;
  netDiagState.tabId = -1;
  netDiagState.pageOrigin = null;
  netDiagState.originIds.clear();
  netDiagState.chains.clear();
  netDiagState.order = [];
  netDiagState.candidateCdn = null;
  netDiagState.candidateRole = null;
  if (!api.webRequest) return;
  try { api.webRequest.onBeforeSendHeaders.removeListener(onNetDiagSendHeaders); } catch {}
  try { api.webRequest.onBeforeRedirect.removeListener(onNetDiagRedirect); } catch {}
  try { api.webRequest.onHeadersReceived.removeListener(onNetDiagHeaders); } catch {}
  try { api.webRequest.onCompleted.removeListener(onNetDiagDone); } catch {}
  try { api.webRequest.onErrorOccurred.removeListener(onNetDiagError); } catch {}
}

async function startNetDiag(tabId, rawOrigin) {
  if (typeof tabId !== 'number' || tabId < 0) return { ok: false, error: 'invalid tabId' };
  const hasWR = await api.permissions.contains({ permissions: ['webRequest'] }).catch(() => false);
  if (!hasWR || !api.webRequest) return { ok: false, error: 'webRequest permission required' };
  const stNow = await load().catch(() => null);
  if (stNow && Array.isArray(stNow.excludedSites)) bridgeRuntime.excludedSites = stNow.excludedSites;
  stopNetDiagListeners();
  netDiagResults.delete(tabId);
  netDiagBridgeOffers.delete(tabId);
  netDiagState.active = true;
  netDiagState.tabId = tabId;
  netDiagState.pageOrigin = originOf(rawOrigin) || originOf(await topUrlOf(tabId));
  netDiagState.timer = setTimeout(stopNetDiagListeners, 12000);
  const filter = { tabId, urls: ['<all_urls>'], types: ['media', 'xmlhttprequest'] };
  try {
    api.webRequest.onBeforeSendHeaders.addListener(onNetDiagSendHeaders, filter, ['requestHeaders']);
    api.webRequest.onBeforeRedirect.addListener(onNetDiagRedirect, filter, ['responseHeaders']);
    api.webRequest.onHeadersReceived.addListener(onNetDiagHeaders, filter, ['responseHeaders']);
    api.webRequest.onCompleted.addListener(onNetDiagDone, filter);
    api.webRequest.onErrorOccurred.addListener(onNetDiagError, filter);
  } catch (e) {
    stopNetDiagListeners();
    return { ok: false, error: String((e && e.message) || e) };
  }
  return { ok: true, trace: getNetDiagTrace(tabId) };
}

/* --- изменения --- */

api.storage.onChanged.addListener((ch, area) => {
  if (area !== 'sync') return;
  if (ch.allowedSites || ch.mode || ch.excludedSites || ch.enabled || ch.autoCorsGlobal || ch.autoCorsSites || ch.isoAudio) {
    if (ch.mode || ch.excludedSites || ch.enabled || ch.autoCorsGlobal || ch.autoCorsSites || ch.isoAudio) recheckAll();
    else sync();
  } else if (
    typeof AceIsoAudio !== 'undefined' &&
    AceIsoAudio.active &&
    (ch.threshold || ch.knee || ch.ratio || ch.attack || ch.release || ch.makeupGain || ch.limiter || ch.profiles || ch.preset || ch.userPresets)
  ) {
    load().then(s => AceIsoAudio.sync(s)).catch(() => {});
  }
});

// доступ отозвали/добавили через настройки Firefox — сверяем глобальный доступ и все фреймы
async function recheckAll() {
  try {
    const raw = await api.storage.sync.get({ mode: 'allowlist' });
    if (raw.mode === 'global' && !(await hasAllUrlsAccess())) {
      await api.storage.sync.set({ mode: 'allowlist', lastMode: 'allowlist', enabled: true });
    }
    const tabs = await api.tabs.query({});
    await Promise.allSettled(
      tabs
        .filter(t => t.id != null)
        .map(t => api.tabs.sendMessage(t.id, { type: 'ac-recheck' }).catch(() => {})),
    );
  } catch {}
  sync();
}
api.permissions.onRemoved.addListener(recheckAll);
api.permissions.onAdded.addListener(recheckAll);

/* --- горячие клавиши (ТЗ §3 P2): toggle и цикл встроенных пресетов --- */

const PRESET_ORDER = ['ffz', 'soft', 'hard'];
const PRESET_VALUES = {
  ffz: { threshold: -50, knee: 40, ratio: 12, attack: 0, release: 0.25 },
  soft: { threshold: -35, knee: 30, ratio: 4, attack: 0.005, release: 0.3 },
  hard: { threshold: -55, knee: 40, ratio: 16, attack: 0, release: 0.15 },
};

api.commands.onCommand.addListener(cmd => {
  load().then(s => {
    if (cmd === 'toggle-enabled') {
      const nextMode = s.mode === 'disabled' ? s.lastMode : 'disabled';
      changeConsent('setMode', nextMode);
    } else if (cmd === 'cycle-preset') {
      const i = PRESET_ORDER.indexOf(s.preset);
      const next = PRESET_ORDER[(i + 1 + PRESET_ORDER.length) % PRESET_ORDER.length];
      api.storage.sync.set({ preset: next, ...PRESET_VALUES[next] });
    }
  }).catch(() => {});
});

/* --- миграция с 1.x ---
 * Настройки и пресеты остаются как есть; список согласия не выводится из
 * прежних «разрешено везде» — он пуст, пока владелец явно не разрешит сайт.
 * Если находим данные 1.x — однократно предлагаем перезагрузить вкладки, где
 * мог остаться необратимый граф старого движка. */
async function migrate() {
  try {
    const v = await api.storage.sync.get(['schemaVersion', 'ace2', 'corsBridgePairs', 'corsBridgeRules']);
    if (v.schemaVersion !== undefined && v.ace2 !== true) {
      await api.storage.local.set({ reloadNotice: true });
    }
    if (v.ace2 !== true) await api.storage.sync.set({ ace2: true });
    if (v.corsBridgePairs !== undefined || v.corsBridgeRules !== undefined) {
      await api.storage.sync.remove(['corsBridgePairs', 'corsBridgeRules']);
    }
    const raw = await api.storage.sync.get('allowedSites');
    const cleaned = cleanSites(raw.allowedSites);
    if (Array.isArray(raw.allowedSites) && JSON.stringify(cleaned) !== JSON.stringify(raw.allowedSites)) {
      await api.storage.sync.set({ allowedSites: cleaned });
    }
  } catch {}
}

/* --- старт --- */

migrate().then(sync).catch(() => {});
