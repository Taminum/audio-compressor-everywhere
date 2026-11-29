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
  if (msg && msg.type === 'ac-tab-id') {
    // тестовый хелпер: числовой id вкладки отправителя (для ?tabId= отладки)
    return Promise.resolve(sender.tab ? sender.tab.id : null);
  }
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

/* Горячие клавиши (ТЗ §3 P2): toggle и цикл встроенных пресетов.
 * Меняются через storage.sync → релей разносит изменения на страницы. */
const PRESET_ORDER = ['ffz', 'soft', 'hard'];
const PRESET_VALUES = {
  ffz: { threshold: -50, knee: 40, ratio: 12, attack: 0, release: 0.25 },
  soft: { threshold: -35, knee: 30, ratio: 4, attack: 0.005, release: 0.3 },
  hard: { threshold: -55, knee: 40, ratio: 16, attack: 0, release: 0.15 },
};

api.commands.onCommand.addListener(cmd => {
  api.storage.sync.get(['enabled', 'preset']).then(s => {
    if (cmd === 'toggle-enabled') {
      api.storage.sync.set({ enabled: s.enabled === false });
    } else if (cmd === 'cycle-preset') {
      const i = PRESET_ORDER.indexOf(s.preset);
      const next = PRESET_ORDER[(i + 1 + PRESET_ORDER.length) % PRESET_ORDER.length];
      api.storage.sync.set({ preset: next, ...PRESET_VALUES[next] });
    }
  }).catch(() => {});
});
