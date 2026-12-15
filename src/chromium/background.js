/* ===== CHROMIUM MV3 SERVICE WORKER =====
 * Координирует chrome.tabCapture, offscreen document, хранилище настроек,
 * профиль сайтов и fail-open жизненный цикл без фоновой слежки и без <all_urls>.
 */
importScripts('sites.js', 'core_presets.js', 'core_settings.js', 'chromium_policy.js');

const MAX_ACTIVE_TABS = 8;

let settingsCache = null;
let sessionsMap = new Map();
let pendingStarts = new Map();
let startSeq = 0;
let lastStopByTab = new Map();
let initPromise = null;
let offscreenOp = Promise.resolve();
const stoppingTabs = new Set();

function occupiedCountExcluding(tabId) {
  const ids = new Set();
  for (const id of sessionsMap.keys()) {
    if (id !== tabId) ids.add(id);
  }
  for (const [id, p] of pendingStarts.entries()) {
    if (id !== tabId && p && !p.aborted) ids.add(id);
  }
  return ids.size;
}

function hasActiveOrPending() {
  if (sessionsMap.size > 0) return true;
  for (const p of pendingStarts.values()) {
    if (p && !p.aborted) return true;
  }
  return false;
}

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
    if (hasActiveOrPending()) return false;
    if (!(await hasOffscreenDocument())) return true;
    try {
      await chrome.offscreen.closeDocument();
    } catch {}
    return true;
  });
}

async function emergencyResetOffscreen(reason, excludeTabId) {
  await runOffscreenSerialized(async () => {
    try {
      if (await hasOffscreenDocument()) {
        await chrome.offscreen.closeDocument();
      }
    } catch {}
  });
  const affectedIds = [...sessionsMap.keys()];
  sessionsMap.clear();
  for (const p of pendingStarts.values()) {
    if (p && !p.aborted) {
      p.aborted = true;
      p.abortReason = reason || 'offscreen_reset';
    }
  }
  await saveSessionsToStorage();
  for (const tid of affectedIds) {
    if (tid !== excludeTabId) {
      lastStopByTab.set(tid, reason || 'offscreen_reset');
    }
    await updateBadge(tid, null);
  }
}

async function reconcileState() {
  const st = await loadSettings();
  let stored = {};
  try {
    const res = await chrome.storage.session.get(AC_CR_SESSION_KEY);
    stored = (res && res[AC_CR_SESSION_KEY]) || {};
  } catch {}

  let offOpen = await hasOffscreenDocument();
  let offList = null;
  if (offOpen) {
    offList = await chrome.runtime.sendMessage({ type: 'offscreen:list' }).catch(() => null);
    if (!offList || !offList.ok) {
      await runOffscreenSerialized(async () => {
        try { await chrome.offscreen.closeDocument(); } catch {}
      });
      offOpen = false;
      offList = null;
    }
  }

  let capturedSet = new Set();
  try {
    const capTabs = await new Promise(r => chrome.tabCapture.getCapturedTabs(list => r(Array.isArray(list) ? list : [])));
    capturedSet = new Set(capTabs.filter(t => t && (t.status === 'active' || t.status === 'pending')).map(t => t.tabId));
  } catch {}
  const offLiveSet = new Set(offList && Array.isArray(offList.activeTabs) ? offList.activeTabs : []);
  const excl = crEffectiveExclusions(st);

  sessionsMap = new Map();
  const stoppedOrphans = new Set();
  for (const key of Object.keys(stored)) {
    const sess = stored[key];
    if (!sess || !Number.isInteger(sess.tabId)) continue;
    const tid = sess.tabId;
    if (!offOpen || !offLiveSet.has(tid) || !capturedSet.has(tid)) {
      await updateBadge(tid, null);
      continue;
    }

    const liveTab = await chrome.tabs.get(tid).catch(() => null);
    let failReason = '';
    if (!liveTab) {
      failReason = 'tab_closed';
    } else if (!liveTab.url) {
      failReason = 'origin_revoked';
    } else {
      const access = crEvaluateTabAccess(liveTab.url, st, { force: !!sess.forced });
      if (!access.allowed) failReason = access.reason;
      else if (sess.origin && access.origin !== sess.origin) failReason = 'origin_changed';
    }

    if (failReason) {
      stoppedOrphans.add(tid);
      if (offOpen) {
        await chrome.runtime.sendMessage({ type: 'offscreen:stop', tabId: tid, reason: failReason, stopGen: startSeq }).catch(() => {});
      }
      if (liveTab) lastStopByTab.set(tid, failReason);
      await updateBadge(tid, null);
      continue;
    }

    const freshMuted = !!(liveTab.mutedInfo && liveTab.mutedInfo.muted);
    sess.muted = freshMuted;
    sessionsMap.set(tid, sess);
    await updateBadge(tid, sess);
    if (offOpen) {
      await chrome.runtime.sendMessage({ type: 'offscreen:tabMute', tabId: tid, muted: freshMuted }).catch(() => {});
    }
  }

  // Очищаем возможные осиротевшие захваты в offscreen, которых нет в валидных sessionsMap
  if (offOpen) {
    for (const orphanTid of offLiveSet) {
      if (!sessionsMap.has(orphanTid) && !stoppedOrphans.has(orphanTid)) {
        await chrome.runtime.sendMessage({ type: 'offscreen:stop', tabId: orphanTid, reason: 'orphan_cleanup', stopGen: startSeq }).catch(() => {});
        await updateBadge(orphanTid, null);
      }
    }
  }

  await saveSessionsToStorage();
  if (sessionsMap.size > 0 && offOpen) {
    await pushUpdatedSettingsToOffscreen();
  } else if (!hasActiveOrPending() && offOpen) {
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
  const pend = pendingStarts.get(tabId);
  if (pend && !pend.aborted) {
    pend.aborted = true;
    pend.abortReason = reason || 'user_stop';
  }
  const existed = sessionsMap.has(tabId);
  const stopSnapshotGen = startSeq;
  stoppingTabs.add(tabId);
  try {
    sessionsMap.delete(tabId);
    await saveSessionsToStorage();
    await updateBadge(tabId, null);
    if (reason && existed) lastStopByTab.set(tabId, reason);

    if (await hasOffscreenDocument()) {
      const stopRes = await chrome.runtime
        .sendMessage({ type: 'offscreen:stop', tabId, reason: reason || 'user_stop', stopGen: stopSnapshotGen })
        .catch(() => null);
      const stillInOffscreen = stopRes && Array.isArray(stopRes.activeTabs) && stopRes.activeTabs.includes(tabId);
      if (!stopRes || !stopRes.ok || stillInOffscreen) {
        const capTabs = await new Promise(r => chrome.tabCapture.getCapturedTabs(list => r(Array.isArray(list) ? list : []))).catch(() => []);
        const stillCaptured = capTabs.some(t => t && t.tabId === tabId && (t.status === 'active' || t.status === 'pending'));
        if (!stopRes || !stopRes.ok || stillInOffscreen || stillCaptured) {
          await emergencyResetOffscreen('offscreen_reset', tabId);
        }
      }
    }
  } finally {
    stoppingTabs.delete(tabId);
  }
  await closeOffscreenIfIdle();
  return { ok: true, stopped: existed };
}

async function enforceExclusionsOnActiveSessions(st) {
  const excl = crEffectiveExclusions(st);
  for (const p of pendingStarts.values()) {
    if (p && !p.aborted && !p.forced && crIsExcludedHost(p.origin, excl)) {
      p.aborted = true;
      p.abortReason = 'excluded';
    }
  }
  const toStop = [];
  for (const sess of sessionsMap.values()) {
    if (!sess.forced && crIsExcludedHost(sess.origin, excl)) {
      toStop.push(sess.tabId);
    }
  }
  for (const tid of toStop) {
    await stopTabSession(tid, 'excluded');
  }
}

async function startTabSession(msg) {
  await ensureInit();
  const tabId = Number(msg.tabId);
  const streamId = typeof msg.streamId === 'string' ? msg.streamId : '';
  if (!Number.isInteger(tabId) || !streamId) {
    return { ok: false, reason: 'need_gesture' };
  }

  const expectedInfo = msg.url ? crInspectUrl(msg.url) : null;
  if (sessionsMap.has(tabId)) {
    await stopTabSession(tabId, 'restart');
  }

  const prevPend = pendingStarts.get(tabId);
  if (prevPend && !prevPend.aborted) {
    prevPend.aborted = true;
    prevPend.abortReason = 'superseded';
  }

  const st0 = settingsCache || (await loadSettings());
  const liveTab0 = await chrome.tabs.get(tabId).catch(() => null);
  if (!liveTab0) {
    return { ok: false, reason: 'tab_closed' };
  }
  if (!liveTab0.url) {
    return { ok: false, reason: 'origin_revoked' };
  }

  const access0 = crEvaluateTabAccess(liveTab0.url, st0, { force: !!msg.force });
  if (!access0.allowed) {
    return { ok: false, reason: access0.reason };
  }
  if (expectedInfo && expectedInfo.ok && expectedInfo.origin !== access0.origin) {
    return { ok: false, reason: 'origin_changed' };
  }

  if (occupiedCountExcluding(tabId) >= MAX_ACTIVE_TABS) {
    return { ok: false, reason: 'too_many_tabs' };
  }

  const myGen = ++startSeq;
  const initialMuted = !!(liveTab0.mutedInfo && liveTab0.mutedInfo.muted);
  const pending = {
    gen: myGen,
    tabId,
    origin: access0.origin,
    hostname: access0.hostname,
    host: access0.host,
    forced: !!msg.force,
    muted: initialMuted,
    aborted: false,
    abortReason: '',
  };
  pendingStarts.set(tabId, pending);

  const abortStart = async (reason, stopOffscreenAlso) => {
    if (pendingStarts.get(tabId) === pending) pendingStarts.delete(tabId);
    if (stopOffscreenAlso && (await hasOffscreenDocument())) {
      const sRes = await chrome.runtime
        .sendMessage({ type: 'offscreen:stop', tabId, reason: reason || 'start_aborted', stopGen: myGen })
        .catch(() => null);
      if (!sRes || !sRes.ok) {
        await emergencyResetOffscreen('offscreen_reset', tabId);
      }
    }
    if (!sessionsMap.has(tabId)) {
      await updateBadge(tabId, null);
    }
    await closeOffscreenIfIdle();
    return { ok: false, reason: reason || 'start_aborted' };
  };

  try {
    await ensureOffscreenDocument();
  } catch {
    return await abortStart('offscreen_failed', false);
  }

  if (pending.aborted || pendingStarts.get(tabId) !== pending) {
    return await abortStart(pending.abortReason || 'start_aborted', false);
  }

  const resolved0 = crResolveEffective(st0, access0.host || access0.hostname);
  const offRes = await chrome.runtime
    .sendMessage({
      type: 'offscreen:start',
      tabId,
      startGen: myGen,
      streamId,
      effective: resolved0.eff,
      abBypass: false,
      tabMuted: pending.muted,
    })
    .catch(e => ({ ok: false, reason: 'offscreen_comm_failed', err: String(e) }));

  if (!offRes || !offRes.ok) {
    return await abortStart((offRes && offRes.reason) || 'capture_failed', false);
  }

  if (pending.aborted || pendingStarts.get(tabId) !== pending) {
    return await abortStart(pending.abortReason || 'start_aborted', true);
  }

  // Повторная проверка фактической вкладки, origin и исключений после получения потока
  const st1 = settingsCache || (await loadSettings());
  const liveTab1 = await chrome.tabs.get(tabId).catch(() => null);
  if (!liveTab1) {
    return await abortStart('tab_closed', true);
  }
  if (!liveTab1.url) {
    lastStopByTab.set(tabId, 'origin_revoked');
    return await abortStart('origin_revoked', true);
  }
  const access1 = crEvaluateTabAccess(liveTab1.url, st1, { force: pending.forced });
  if (!access1.allowed) {
    lastStopByTab.set(tabId, access1.reason);
    return await abortStart(access1.reason, true);
  }
  if (access1.origin !== pending.origin) {
    lastStopByTab.set(tabId, 'origin_changed');
    return await abortStart('origin_changed', true);
  }
  if (pending.aborted || pendingStarts.get(tabId) !== pending) {
    return await abortStart(pending.abortReason || 'start_aborted', true);
  }

  const finalMuted =
    liveTab1.mutedInfo && typeof liveTab1.mutedInfo.muted === 'boolean' ? !!liveTab1.mutedInfo.muted : pending.muted;
  if (finalMuted !== pending.muted) {
    await chrome.runtime.sendMessage({ type: 'offscreen:tabMute', tabId, muted: finalMuted }).catch(() => {});
  }
  const resolved1 = crResolveEffective(st1, access1.host || access1.hostname);
  if (JSON.stringify(resolved1.eff) !== JSON.stringify(resolved0.eff)) {
    await chrome.runtime
      .sendMessage({ type: 'offscreen:updateConfig', updates: [{ tabId, effective: resolved1.eff }] })
      .catch(() => {});
  }

  pendingStarts.delete(tabId);
  const sess = {
    tabId,
    origin: access1.origin,
    hostname: access1.hostname,
    host: access1.host,
    forced: pending.forced,
    muted: finalMuted,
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
  const pend = pendingStarts.get(tabId);
  if (pend && !pend.aborted) {
    pend.aborted = true;
    pend.abortReason = 'tab_closed';
  }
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
  await enforceExclusionsOnActiveSessions(settingsCache);
  await pushUpdatedSettingsToOffscreen();
});

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  await ensureInit();
  const st = settingsCache || (await loadSettings());
  const pend = pendingStarts.get(tabId);
  if (pend && !pend.aborted) {
    if (changeInfo.mutedInfo && typeof changeInfo.mutedInfo.muted === 'boolean') {
      pend.muted = !!changeInfo.mutedInfo.muted;
    }
    const navP = crShouldStopOnNav(pend, changeInfo, tab, crEffectiveExclusions(st));
    if (navP.stop) {
      pend.aborted = true;
      pend.abortReason = navP.reason;
    }
  }

  const sess = sessionsMap.get(tabId);
  if (!sess) return;

  if (changeInfo.mutedInfo && typeof changeInfo.mutedInfo.muted === 'boolean') {
    sess.muted = !!changeInfo.mutedInfo.muted;
    await saveSessionsToStorage();
    await updateBadge(tabId, sess);
    chrome.runtime.sendMessage({ type: 'offscreen:tabMute', tabId, muted: sess.muted }).catch(() => {});
  }

  const nav = crShouldStopOnNav(sess, changeInfo, tab, crEffectiveExclusions(st));
  if (nav.stop) {
    await stopTabSession(tabId, nav.reason);
  }
});

chrome.tabCapture.onStatusChanged.addListener(async info => {
  if (!info || !Number.isInteger(info.tabId)) return;
  await ensureInit();
  if (info.status === 'stopped' || info.status === 'error') {
    const pend = pendingStarts.get(info.tabId);
    if (pend && !pend.aborted) {
      pend.aborted = true;
      pend.abortReason = info.status === 'error' ? 'capture_error' : 'capture_stopped';
    }
  }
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
  if (msg.type === 'cr:meterTick' || (msg.type.startsWith('offscreen:') && msg.type !== 'offscreen:ended')) return;

  (async () => {
    await ensureInit();

    if (msg.type === 'offscreen:ended') {
      const tid = Number(msg.tabId);
      const why = msg.reason || 'track_ended';
      if (sessionsMap.has(tid) && !stoppingTabs.has(tid)) {
        sessionsMap.delete(tid);
        await saveSessionsToStorage();
        await updateBadge(tid, null);
        lastStopByTab.set(tid, why);
        await closeOffscreenIfIdle();
      } else if (why && (!lastStopByTab.has(tid) || lastStopByTab.get(tid) === 'capture_stopped')) {
        lastStopByTab.set(tid, why);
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
      await enforceExclusionsOnActiveSessions(saved);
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
