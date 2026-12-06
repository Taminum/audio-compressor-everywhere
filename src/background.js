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

async function load() {
  const v = await api.storage.sync.get(DEFAULTS);
  v.allowedSites = cleanSites(v.allowedSites);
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
  const { allowedSites } = await load();
  const matches = allowedSites.map(patternOf);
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
    persistAcrossSessions: true,
  };
  if (has) await api.scripting.updateContentScripts([spec]);
  else await api.scripting.registerContentScripts([spec]);
}

/* Уже открытые вкладки разрешённых сайтов: релей приходит адресно, без
 * перезагрузки. Фреймы без host-разрешения executeScript просто пропускает;
 * каждый релей сам спрашивает разрешение (ac-check). */
async function injectOpen() {
  let allowedSites;
  try {
    allowedSites = (await load()).allowedSites;
  } catch {
    return;
  }
  if (!allowedSites.length) return;
  const tabs = await api.tabs.query({});
  for (const tab of tabs) {
    if (tab.id == null) continue;
    const top = originOf(await topUrlOf(tab.id));
    if (!top || !allowedSites.includes(top)) continue;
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

function changeConsent(op, origin) {
  consentChain = consentChain
    .then(async () => {
      const o = originOf(origin);
      if (!o || (op !== 'add' && op !== 'remove')) return { ok: false };
      const raw = await api.storage.sync.get('allowedSites');
      const list = cleanSites(raw.allowedSites);
      const has = list.includes(o);
      if (op === 'add' ? has : !has) return { ok: true, allowedSites: list };
      const next = op === 'add' ? [...list, o] : list.filter(x => x !== o);
      await api.storage.sync.set({ allowedSites: next });
      if (op === 'remove') {
        // host-доступ больше не нужен, если на этот же паттерн не осталось другого сайта
        const pattern = patternOf(o);
        if (!next.some(x => patternOf(x) === pattern)) {
          try {
            await api.permissions.remove({ origins: [pattern] });
          } catch {}
        }
      }
      return { ok: true, allowedSites: next };
    })
    .catch(e => ({ ok: false, error: String(e && e.message || e) }));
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

/* Разрешён ли фрейм: точные origin фрейма и верхнего сайта в списке,
 * и доступ Firefox на оба действительно действует. */
async function frameAllowed(sender) {
  if (!sender.tab || sender.tab.id == null || sender.frameId == null) return { ok: false, top: null, frame: null };
  const frame = originOf(sender.url);
  const top = originOf(await topUrlOf(sender.tab.id));
  if (!frame || !top) return { ok: false, top, frame };
  const { allowedSites } = await load();
  const ok =
    allowedSites.includes(frame) &&
    allowedSites.includes(top) &&
    (await hasAccess([frame, top]));
  return { ok, top, frame };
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
        verdict = await frameAllowed(sender);
        st = await load();
      } catch {
        return { ok: false };
      }
      if (verdict.ok && !msg.engine) await injectEngine(sender.tab.id, sender.frameId);
      return { ok: true, allowed: verdict.ok, settings: st };
    })();
  }

  // менять согласие могут только собственные страницы расширения (попап, настройки)
  if (msg.type === 'ac-consent' && sender.id === api.runtime.id && typeof sender.url === 'string' && sender.url.startsWith(api.runtime.getURL(''))) {
    return changeConsent(msg.op, msg.origin);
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

api.tabs.onRemoved.addListener(tabId => perTab.delete(tabId));

/* --- изменения --- */

api.storage.onChanged.addListener((ch, area) => {
  if (area === 'sync' && ch.allowedSites) sync();
});

// доступ отозвали через настройки Firefox — все фреймы перепроверяют себя сразу
async function recheckAll() {
  try {
    const tabs = await api.tabs.query({});
    for (const t of tabs) {
      if (t.id == null) continue;
      api.tabs.sendMessage(t.id, { type: 'ac-recheck' }).catch(() => {});
    }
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
