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
  autoCorsSites: [],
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

let memBridgeRules = [];
let sessionRulesLoaded = false;

async function readSessionRules() {
  if (sessionRulesLoaded) return memBridgeRules;
  if (api.storage && api.storage.session) {
    try {
      const r = await api.storage.session.get({ corsBridgeRules: [] });
      if (Array.isArray(r.corsBridgeRules)) memBridgeRules = r.corsBridgeRules;
    } catch {}
  }
  sessionRulesLoaded = true;
  return memBridgeRules;
}

async function writeSessionRules(rules) {
  memBridgeRules = rules;
  sessionRulesLoaded = true;
  if (api.storage && api.storage.session) {
    try {
      await api.storage.session.set({ corsBridgeRules: rules });
    } catch {}
  }
}

async function load() {
  const v = await api.storage.sync.get(DEFAULTS);
  v.allowedSites = cleanSites(v.allowedSites);
  v.autoCorsSites = cleanSites(v.autoCorsSites);
  v.excludedSites =
    v.excludedSites === null || !Array.isArray(v.excludedSites)
      ? [...AceSites.DEFAULT_EXCLUSIONS]
      : AceSites.cleanHosts(v.excludedSites);
  v.corsBridgeRules = AceSites.cleanBridgeRules(await readSessionRules(), v.excludedSites);
  let mode = v.mode === 'allowlist' || v.mode === 'global' || v.mode === 'disabled'
    ? v.mode
    : (v.enabled === false ? 'disabled' : 'allowlist');
  const lastMode = v.lastMode === 'global' ? 'global' : 'allowlist';
  if (mode === 'global' && !(await hasAllUrlsAccess())) {
    mode = 'allowlist';
  }
  v.mode = mode;
  v.lastMode = lastMode;
  v.enabled = mode !== 'disabled';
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
    await syncBridge(st);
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
  await syncBridge(st);
}

/* --- экспериментальный CORS-мост (2.2.1): строго по конкретному согласованному URL и types:['media'] --- */

const bridgeRuntime = {
  active: false,
  urlsKey: '',
  rules: [],
  excludedSites: [],
  tabTops: new Map(),
  approvedReqs: new Map(),
  unsafeReq: new Set(),
};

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
  if (AceSites.hasSignedQuery(d.url)) return;
  const docOrigin = originOf(d.documentUrl || d.originUrl);
  const normUrl = AceSites.normalizeBridgeUrl(d.url);
  if (!docOrigin || !normUrl || !bridgeContextOk(d)) return;
  const rule = bridgeRuntime.rules.find(r => r.page === docOrigin && r.url === normUrl);
  if (rule) bridgeRuntime.approvedReqs.set(d.requestId, rule);
}

function onBridgeBeforeRedirect(d) {
  const rule = bridgeRuntime.approvedReqs.get(d.requestId);
  if (!rule) return;
  const redir = AceSites.normalizeBridgeUrl(d.redirectUrl);
  const redirOrigin = originOf(d.redirectUrl);
  if (
    !redir ||
    !redirOrigin ||
    AceSites.hasSignedQuery(d.redirectUrl) ||
    AceSites.isExcluded(redirOrigin, bridgeRuntime.excludedSites) ||
    (redirOrigin !== rule.cdn && redirOrigin !== rule.page)
  ) {
    bridgeRuntime.approvedReqs.delete(d.requestId);
  }
}

function onBridgeSendHeaders(d) {
  if (!bridgeRuntime.active || d.type !== 'media') return;
  if (hasHeader(d.requestHeaders, 'cookie') || hasHeader(d.requestHeaders, 'authorization')) {
    bridgeRuntime.unsafeReq.add(d.requestId);
  }
}

function onBridgeHeadersReceived(d) {
  if (!bridgeRuntime.active || d.type !== 'media' || d.tabId < 0) return;
  const rule = bridgeRuntime.approvedReqs.get(d.requestId);
  if (!rule) return;
  if (d.statusCode !== 200 && d.statusCode !== 206 && !(d.statusCode >= 300 && d.statusCode < 400)) return;
  if (bridgeRuntime.unsafeReq.has(d.requestId) || AceSites.hasSignedQuery(d.url) || !bridgeContextOk(d)) return;

  const docOrigin = originOf(d.documentUrl || d.originUrl);
  const targetOrigin = originOf(d.url);
  if (!docOrigin || docOrigin !== rule.page || !targetOrigin) return;
  const allowedHop =
    targetOrigin === rule.cdn || (d.statusCode >= 300 && d.statusCode < 400 && targetOrigin === rule.page);
  if (!allowedHop) return;

  if (
    hasHeader(d.responseHeaders, 'set-cookie') ||
    hasHeader(d.responseHeaders, 'www-authenticate') ||
    hasHeader(d.responseHeaders, 'cache-control', 'private') ||
    hasHeader(d.responseHeaders, 'access-control-allow-origin')
  ) {
    return;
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
  bridgeRuntime.rules = [];
  bridgeRuntime.approvedReqs.clear();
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
  if (!st.enabled || st.mode === 'disabled' || !st.corsBridgeRules.length || !api.webRequest) {
    stopBridgeListeners();
    return;
  }

  const origins = [...new Set(st.corsBridgeRules.flatMap(r => [patternOf(r.page), patternOf(r.cdn)]))].sort();
  let hasPerm = false;
  try {
    hasPerm = await api.permissions.contains({ permissions: ['webRequest', 'webRequestBlocking'], origins });
  } catch {}
  if (!hasPerm) {
    stopBridgeListeners();
    return;
  }

  try {
    const tabs = await api.tabs.query({});
    for (const t of tabs) {
      if (t.id == null) continue;
      const top = originOf(await topUrlOf(t.id));
      if (top) bridgeRuntime.tabTops.set(t.id, top);
    }
  } catch {}

  const urlsKey = origins.join('|');
  bridgeRuntime.rules = st.corsBridgeRules;
  bridgeRuntime.excludedSites = st.excludedSites;
  if (bridgeRuntime.active && bridgeRuntime.urlsKey === urlsKey) return;

  stopBridgeListeners();
  bridgeRuntime.rules = st.corsBridgeRules;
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
        const removedBridgeCdns = st.corsBridgeRules.filter(r => r.page === o).map(r => r.cdn);
        const nextRules = st.corsBridgeRules.filter(r => r.page !== o && r.cdn !== o);
        await api.storage.sync.set({ allowedSites: next, autoCorsSites: nextCors });
        await writeSessionRules(nextRules);
        // host-доступ больше не нужен, если на этот же паттерн не осталось другого сайта/правила
        if (st.mode !== 'global') {
          const keepPatterns = new Set([
            ...next.map(patternOf),
            ...nextRules.flatMap(r => [patternOf(r.page), patternOf(r.cdn)]),
          ]);
          for (const rem of [o, ...removedBridgeCdns]) {
            const pattern = patternOf(rem);
            if (!keepPatterns.has(pattern)) {
              try {
                await api.permissions.remove({ origins: [pattern] });
              } catch {}
            }
          }
        }
        if (!nextRules.length && st.corsBridgeRules.length) {
          try { await api.permissions.remove({ permissions: ['webRequest', 'webRequestBlocking'] }); } catch {}
        }
        await syncBridge({ ...st, allowedSites: next, corsBridgeRules: nextRules });
        await recheckAll();
        return { ok: true, allowedSites: next, autoCorsSites: nextCors, corsBridgeRules: nextRules };
      }
      if (op === 'setMode') {
        const target = payload;
        if (target !== 'allowlist' && target !== 'global' && target !== 'disabled') return { ok: false };
        if (target === 'global' && !(await hasAllUrlsAccess())) return { ok: false, error: 'allUrlsDenied' };
        const nextLast = target === 'disabled' ? st.lastMode : target;
        await api.storage.sync.set({ mode: target, lastMode: nextLast, enabled: target !== 'disabled' });
        if (target === 'allowlist' && st.mode === 'global') {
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
      if (op === 'bridgeAdd') {
        const cleaned = AceSites.cleanBridgeRules(
          [...(st.corsBridgeRules || []), { page: payload && payload.page, cdn: payload && payload.cdn, url: payload && payload.url }],
          st.excludedSites,
        );
        if (cleaned.length <= (st.corsBridgeRules || []).length) return { ok: false, error: 'invalidBridgeRule' };
        const r = cleaned[cleaned.length - 1];
        const hasPerm = await api.permissions
          .contains({ permissions: ['webRequest', 'webRequestBlocking'], origins: [patternOf(r.page), patternOf(r.cdn)] })
          .catch(() => false);
        if (!hasPerm) return { ok: false, error: 'bridgePermMissing' };
        await writeSessionRules(cleaned);
        await syncBridge({ ...st, corsBridgeRules: cleaned });
        await recheckAll();
        return { ok: true, corsBridgeRules: cleaned };
      }
      if (op === 'bridgeRemove') {
        const page = originOf(payload && payload.page);
        const cdn = originOf(payload && payload.cdn);
        const url = AceSites.normalizeBridgeUrl(payload && payload.url);
        if (!page || !cdn || !url) return { ok: false };
        const nextRules = st.corsBridgeRules.filter(x => !(x.page === page && x.cdn === cdn && x.url === url));
        await writeSessionRules(nextRules);
        if (st.mode !== 'global') {
          const keep = new Set([
            ...st.allowedSites.map(patternOf),
            ...nextRules.flatMap(x => [patternOf(x.page), patternOf(x.cdn)]),
          ]);
          const pat = patternOf(cdn);
          if (!keep.has(pat)) {
            try { await api.permissions.remove({ origins: [pat] }); } catch {}
          }
        }
        if (!nextRules.length) {
          try { await api.permissions.remove({ permissions: ['webRequest', 'webRequestBlocking'] }); } catch {}
        }
        await syncBridge({ ...st, corsBridgeRules: nextRules });
        await recheckAll();
        return { ok: true, corsBridgeRules: nextRules };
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
    msg.type === 'ac-bridge-list' &&
    sender.id === api.runtime.id &&
    typeof sender.url === 'string' &&
    sender.url.startsWith(api.runtime.getURL(''))
  ) {
    return load().then(st => ({ ok: true, corsBridgeRules: st.corsBridgeRules }));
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
});

/* --- изменения --- */

api.storage.onChanged.addListener((ch, area) => {
  if (area === 'sync' && (ch.allowedSites || ch.mode || ch.excludedSites || ch.enabled || ch.corsBridgePairs)) {
    if (ch.mode || ch.excludedSites || ch.enabled || ch.corsBridgePairs) recheckAll();
    else sync();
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
    const v = await api.storage.sync.get(['schemaVersion', 'ace2']);
    if (v.schemaVersion !== undefined && v.ace2 !== true) {
      await api.storage.local.set({ reloadNotice: true });
    }
    if (v.ace2 !== true) await api.storage.sync.set({ ace2: true });
    const raw = await api.storage.sync.get('allowedSites');
    const cleaned = cleanSites(raw.allowedSites);
    if (Array.isArray(raw.allowedSites) && JSON.stringify(cleaned) !== JSON.stringify(raw.allowedSites)) {
      await api.storage.sync.set({ allowedSites: cleaned });
    }
  } catch {}
}

/* --- старт --- */

migrate().then(sync).catch(() => {});
