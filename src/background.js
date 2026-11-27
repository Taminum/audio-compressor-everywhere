/*
 * Audio Compressor Everywhere — background: badge на иконке.
 *
 * Статус приходит от каждого фрейма вкладки; держим карту фреймов и красим
 * badge по самому «интересному» состоянию (иначе последний ответивший фрейм
 * перевешивал бы остальные).
 */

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

// чем левее, тем «интереснее» состояние для badge
const PRIORITY = ['conflict', 'warn', 'on', 'cors', 'block', 'offsite', 'off', 'idle'];

const api = globalThis.browser || globalThis.chrome;
const action = api.action || api.browserAction;

/** tabId → (frameId → state) */
const perTab = new Map();

api.runtime.onMessage.addListener((msg, sender) => {
  if (!msg || msg.type !== 'badge' || !sender.tab || sender.tab.id == null) return;
  const tabId = sender.tab.id;
  const frameId = sender.frameId ?? 0;

  let frames = perTab.get(tabId);
  if (!frames) {
    frames = new Map();
    perTab.set(tabId, frames);
  }
  frames.set(frameId, msg.state);

  const best = [...frames.values()].sort(
    (a, b) => PRIORITY.indexOf(a) - PRIORITY.indexOf(b),
  )[0];
  const b = BADGE[best] || BADGE.on;
  action.setBadgeText({ tabId, text: b.text });
  if (b.text) {
    action.setBadgeBackgroundColor({ tabId, color: b.color });
  }
});

api.tabs.onRemoved.addListener(tabId => perTab.delete(tabId));
