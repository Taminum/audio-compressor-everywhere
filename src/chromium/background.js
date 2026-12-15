/* ===== CHROMIUM MV3 SERVICE WORKER =====
 * Координирует chrome.tabCapture, offscreen document, хранилище настроек,
 * профиль сайтов и fail-open жизненный цикл без фоновой слежки и без <all_urls>.
 */
importScripts('sites.js', 'core_presets.js', 'core_settings.js', 'chromium_policy.js');

const MAX_ACTIVE_TABS = 8;

let settingsCache = null;
let sessionsMap = new Map();
let lastStopByTab = new Map();
let initPromise = null;
let offscreenOp = Promise.resolve();
const stoppingTabs = new Set();

function runOffscreenSerialized(fn) {
  const next = offscreenOp.then(fn, fn);
  offscreenOp = next.catch(() => {});
  return next;
}

async function loadSettings() {
  try {
    const res = await chrome.storage.local.get(AC_CR_STORAGE_KEY);
    settingsCache = crNormalizeState(res[AC_CR_STORAGE_KEY] || {});
  } catch {
    settingsCache = crNormalizeState({});
  }
  return settingsCache;
}

async function persistSettings(next) {
  settingsCache = crNormalizeState(next);
  await chrome.storage.local.set({ [AC_CR_STORAGE_KEY]: settingsCache });
  return settingsCache;
}

async function saveSessionsToStorage() {
  const obj = {};
  for (const [id, sess] of sessionsMap.entries()) {
    obj[String(id)] = sess;
  }
  try {
    await chrome.storage.session.set({ [AC_CR_SESSION_KEY]: obj });
  } catch {}
}

async function updateBadge(tabId, sess) {
  try {
    if (!sess) {
      await chrome.action.setBadgeText({ tabId, text: '' });
      return;
    }
    if (sess.muted) {
      await chrome.action.setBadgeText({ tabId, text: 'MUTE' });
      await chrome.action.setBadgeBackgroundColor({ tabId, color: '#66707f' });
      return;
    }
    if (sess.abBypass) {
      await chrome.action.setBadgeText({ tabId, text: 'A/B' });
      await chrome.action.setBadgeBackgroundColor({ tabId, color: '#c98a00' });
      return;
    }
    await chrome.action.setBadgeText({ tabId, text: 'ON' });
    await chrome.action.setBadgeBackgroundColor({ tabId, color: '#2e9e5b' });
  } catch {}
}

async function hasOffscreenDocument() {
  try {
    const ctxs = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
    return ctxs.length > 0;
  } catch {
    return false;
  }
}

async function ensureOffscreenDocument() {
  return runOffscreenSerialized(async () => {
    if (await hasOffscreenDocument()) return true;
    await chrome.offscreen.createDocument({
      url: 'offscreen.html',
      reasons: ['USER_MEDIA'],
      justification: 'Compress active browser tab audio locally with Web Audio DSP',
    });
    return true;
  });
}

async function closeOffscreenIfIdle() {
  return runOffscreenSerialized(async () => {
    if (sessionsMap.size > 0) return false;
    if (!(await hasOffscreenDocument())) return true;
    try {
      await chrome.offscreen.closeDocument();
    } catch {}
    return true;
  });
}

async function reconcileState() {
  await loadSettings();
  let stored = {};
  try {
    const res = await chrome.storage.session.get(AC_CR_SESSION_KEY);
    stored = (res && res[AC_CR_SESSION_KEY]) || {};
  } catch {}

  const offOpen = await hasOffscreenDocument();
  let capturedSet = new Set();
  try {
    const capTabs = await new Promise(r => chrome.tabCapture.getCapturedTabs(list => r(Array.isArray(list) ? list : [])));
    capturedSet = new Set(capTabs.filter(t => t && (t.status === 'active' || t.status === 'pending')).map(t => t.tabId));
  } catch {}

  sessionsMap = new Map();
  for (const key of Object.keys(stored)) {
    const sess = stored[key];
    if (!sess || !Number.isInteger(sess.tabId)) continue;
    if (offOpen && capturedSet.has(sess.tabId)) {
      sessionsMap.set(sess.tabId, sess);
      updateBadge(sess.tabId, sess);
    } else {
      updateBadge(sess.tabId, null);
    }
  }
  await saveSessionsToStorage();
  if (sessionsMap.size === 0 && offOpen) {
    await closeOffscreenIfIdle();
  }
}

function ensureInit() {
  if (!initPromise) {
    initPromise = reconcileState().catch(() => { initPromise = null; });
  }
  return initPromise;
}

async function pushUpdatedSettingsToOffscreen() {
  if (!sessionsMap.size || !(await hasOffscreenDocument())) return;
  const st = settingsCache || (await loadSettings());
  const updates = [];
  for (const sess of sessionsMap.values()) {
    const res = crResolveEffective(st, sess.host || sess.hostname);
    updates.push({ tabId: sess.tabId, effective: res.eff });
  }
  if (updates.length) {
    await chrome.runtime.sendMessage({ type: 'offscreen:updateConfig', updates }).catch(() => {});
  }
}

async function stopTabSession(tabId, reason) {
  await ensureInit();
  const existed = sessionsMap.has(tabId);
  stoppingTabs.add(tabId);
  sessionsMap.delete(tabId);
  await saveSessionsToStorage();
  await updateBadge(tabId, null);
  if (reason && existed) lastStopByTab.set(tabId, reason);

  if (await hasOffscreenDocument()) {
    await chrome.runtime.sendMessage({ type: 'offscreen:stop', tabId, reason: reason || 'user_stop' }).catch(() => {});
  }
  stoppingTabs.delete(tabId);
  await closeOffscreenIfIdle();
  return { ok: true, stopped: existed };
}

async function startTabSession(msg) {
  await ensureInit();
  const tabId = Number(msg.tabId);
  const streamId = typeof msg.streamId === 'string' ? msg.streamId : '';
  if (!Number.isInteger(tabId) || !streamId) {
    return { ok: false, reason: 'need_gesture' };
  }

  const st = settingsCache || (await loadSettings());
  const access = crEvaluateTabAccess(msg.url || '', st, { force: !!msg.force });
  if (!access.allowed) {
    return { ok: false, reason: access.reason };
  }

  if (sessionsMap.size >= MAX_ACTIVE_TABS && !sessionsMap.has(tabId)) {
    return { ok: false, reason: 'too_many_tabs' };
  }

  if (sessionsMap.has(tabId)) {
    await stopTabSession(tabId, 'restart');
  }

  const resolved = crResolveEffective(st, access.host || access.hostname);
  const tabMuted = !!msg.muted;

  try {
    await ensureOffscreenDocument();
  } catch {
    return { ok: false, reason: 'offscreen_failed' };
  }

  const offRes = await chrome.runtime
    .sendMessage({
      type: 'offscreen:start',
      tabId,
      streamId,
      effective: resolved.eff,
      abBypass: false,
      tabMuted,
    })
    .catch(e => ({ ok: false, reason: 'offscreen_comm_failed', err: String(e) }));

  if (!offRes || !offRes.ok) {
    await closeOffscreenIfIdle();
    await updateBadge(tabId, null);
    return { ok: false, reason: (offRes && offRes.reason) || 'capture_failed' };
  }

  const sess = {
    tabId,
    origin: access.origin,
    hostname: access.hostname,
    host: access.host,
    forced: !!msg.force,
    muted: tabMuted,
    abBypass: false,
    startedAt: Date.now(),
  };
  sessionsMap.set(tabId, sess);
  lastStopByTab.delete(tabId);
  await saveSessionsToStorage();
  await updateBadge(tabId, sess);
  return { ok: true, session: sess, offRes };
}

/* --- жизненный цикл вкладок и потоков --- */

chrome.tabs.onRemoved.addListener(async tabId => {
  await ensureInit();
  lastStopByTab.delete(tabId);
  if (sessionsMap.has(tabId)) {
    await stopTabSession(tabId, 'tab_closed');
  } else {
    await closeOffscreenIfIdle();
  }
});

chrome.storage.onChanged.addListener(async (changes, area) => {
  if (area !== 'local' || !changes[AC_CR_STORAGE_KEY]) return;
  await ensureInit();
  settingsCache = crNormalizeState(changes[AC_CR_STORAGE_KEY].newValue || {});
  await pushUpdatedSettingsToOffscreen();
});

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  await ensureInit();
  const sess = sessionsMap.get(tabId);
  if (!sess) return;

  if (changeInfo.mutedInfo && typeof changeInfo.mutedInfo.muted === 'boolean') {
    sess.muted = !!changeInfo.mutedInfo.muted;
    await saveSessionsToStorage();
    await updateBadge(tabId, sess);
    chrome.runtime.sendMessage({ type: 'offscreen:tabMute', tabId, muted: sess.muted }).catch(() => {});
  }

  const st = settingsCache || (await loadSettings());
  const nav = crShouldStopOnNav(sess, changeInfo, tab, crEffectiveExclusions(st));
  if (nav.stop) {
    await stopTabSession(tabId, nav.reason);
  }
});

chrome.tabCapture.onStatusChanged.addListener(async info => {
  if (!info || !Number.isInteger(info.tabId)) return;
  await ensureInit();
  if (!sessionsMap.has(info.tabId) || stoppingTabs.has(info.tabId)) return;
  if (info.status === 'stopped' || info.status === 'error') {
    await stopTabSession(info.tabId, info.status === 'error' ? 'capture_error' : 'capture_stopped');
  }
});

chrome.commands.onCommand.addListener(async command => {
  await ensureInit();
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true }).catch(() => []);
  const tabId = tab && Number.isInteger(tab.id) ? tab.id : null;

  if (command === 'stop-capture' && tabId !== null && sessionsMap.has(tabId)) {
    await stopTabSession(tabId, 'user_stop');
    return;
  }
  if (command === 'toggle-ab' && tabId !== null && sessionsMap.has(tabId)) {
    const sess = sessionsMap.get(tabId);
    sess.abBypass = !sess.abBypass;
    await saveSessionsToStorage();
    await updateBadge(tabId, sess);
    chrome.runtime.sendMessage({ type: 'offscreen:setAb', tabId, abBypass: sess.abBypass }).catch(() => {});
    return;
  }
  if (command === 'cycle-preset') {
    const st = settingsCache || (await loadSettings());
    const ids = AC_PRESET_CATALOG.map(p => p.id);
    const sess = tabId !== null ? sessionsMap.get(tabId) : null;
    const targetHost = sess ? sess.host || sess.hostname : '';
    const resolved = targetHost ? acResolveProfileEntry(st.profiles, targetHost) : { profile: null, key: '' };
    const curPreset = resolved.profile ? resolved.profile.preset : st.preset;
    const nextId = ids[(ids.indexOf(curPreset) + 1) % ids.length] || 'ffz';
    const nextPresetVals = acGetPresetParams(nextId, st.userPresets) || AC_PRESETS.ffz;

    const nextState = crNormalizeState(st);
    if (resolved.profile && resolved.key) {
      nextState.profiles[resolved.key] = { ...resolved.profile, preset: nextId, ...nextPresetVals };
    } else {
      Object.assign(nextState, nextPresetVals, { preset: nextId });
    }
    await persistSettings(nextState);
    await pushUpdatedSettingsToOffscreen();
  }
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || typeof msg.type !== 'string') return;
  if (msg.type.startsWith('offscreen:') && msg.type !== 'offscreen:ended') return;

  (async () => {
    await ensureInit();

    if (msg.type === 'offscreen:ended') {
      const tid = Number(msg.tabId);
      if (sessionsMap.has(tid) && !stoppingTabs.has(tid)) {
        sessionsMap.delete(tid);
        await saveSessionsToStorage();
        await updateBadge(tid, null);
        lastStopByTab.set(tid, msg.reason || 'track_ended');
        await closeOffscreenIfIdle();
      }
      sendResponse({ ok: true });
      return;
    }

    if (msg.type === 'cr:getState') {
      const st = settingsCache || (await loadSettings());
      const tid = Number.isInteger(msg.tabId) ? msg.tabId : null;
      const sess = tid !== null ? sessionsMap.get(tid) || null : null;
      const offOpen = await hasOffscreenDocument();
      let offSnap = null;
      if (sess && offOpen) {
        offSnap = await chrome.runtime.sendMessage({ type: 'offscreen:state', tabId: tid }).catch(() => null);
      }
      sendResponse({
        ok: true,
        settings: st,
        session: sess,
        offOpen,
        offSnap,
        activeCount: sessionsMap.size,
        lastStopReason: tid !== null ? lastStopByTab.get(tid) || '' : '',
      });
      return;
    }

    if (msg.type === 'cr:startCapture') {
      sendResponse(await startTabSession(msg));
      return;
    }

    if (msg.type === 'cr:stopCapture') {
      sendResponse(await stopTabSession(Number(msg.tabId), msg.reason || 'user_stop'));
      return;
    }

    if (msg.type === 'cr:setAb') {
      const tid = Number(msg.tabId);
      const sess = sessionsMap.get(tid);
      if (!sess) {
        sendResponse({ ok: false, reason: 'not_captured' });
        return;
      }
      sess.abBypass = !!msg.abBypass;
      await saveSessionsToStorage();
      await updateBadge(tid, sess);
      await chrome.runtime.sendMessage({ type: 'offscreen:setAb', tabId: tid, abBypass: sess.abBypass }).catch(() => {});
      sendResponse({ ok: true, abBypass: sess.abBypass });
      return;
    }

    if (msg.type === 'cr:saveSettings') {
      const saved = await persistSettings(msg.settings);
      await pushUpdatedSettingsToOffscreen();
      sendResponse({ ok: true, settings: saved });
      return;
    }

    if (msg.type === 'cr:setMeter') {
      if (await hasOffscreenDocument()) {
        await chrome.runtime.sendMessage({ type: 'offscreen:setMeter', tabId: msg.tabId ?? null }).catch(() => {});
      }
      sendResponse({ ok: true });
      return;
    }

    sendResponse({ ok: false, reason: 'unknown_message' });
  })().catch(e => sendResponse({ ok: false, err: String(e && e.message ? e.message : e) }));
  return true;
});

chrome.runtime.onStartup.addListener(() => {
  ensureInit();
});
chrome.runtime.onInstalled.addListener(() => {
  ensureInit();
});
