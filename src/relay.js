/*
 * Audio Compressor Everywhere — релей (ISOLATED world).
 *
 * Мост между MAIN-движком (window.postMessage __acIn/__acOut) и расширением:
 *   - настройки: chrome.storage.sync → движок (и storage.onChanged);
 *   - живые данные: пока попап открыт (пингует нас), форвардим метр и статус
 *     каждого фрейма в runtime — попап их агрегирует (видит и iframe-плееры);
 *   - badge: статус → background только при изменении.
 */
(() => {
  'use strict';

  if (window.__acRelay) return;
  window.__acRelay = true;

  // browser.* (Firefox) и chrome.* (Chrome MV3) оба дают промисы
  const api = globalThis.browser || globalThis.chrome;

  const DEFAULTS = {
    enabled: true,
    disabledSites: [],
    preset: 'ffz',
    threshold: -50,
    knee: 40,
    ratio: 12,
    attack: 0,
    release: 0.25,
    makeupGain: 0,
  };

  let settings = null; // null = настройки ещё не прочитаны
  let lastStatus = null;
  let lastMeter = { reduction: 0, active: false };
  let lastBadge = null;
  let popupUntil = 0;
  let forwardTimer = 0;

  const toEngine = m => window.postMessage({ __acIn: true, ...m }, '*');

  // отладка в Firefox (BiDi-тесты): базовый URL расширения — виден странице
  try {
    if (window.wrappedJSObject && api.runtime && api.runtime.getURL) {
      window.wrappedJSObject.__acExtBase = api.runtime.getURL('');
    }
  } catch {}

  function badgeState(d) {
    switch (d.reason) {
      case 'off':
        return 'off';
      case 'site':
        return 'offsite';
      case 'block':
        return 'block';
      case 'boot':
        return 'idle';
    }
    const st = d.stats || {};
    if (st.conflicts) return st.hooked ? 'warn' : 'conflict';
    if (st.corsSkipped) return st.hooked ? 'warn' : 'cors';
    if (st.hooked) return 'on';
    return 'idle';
  }

  window.addEventListener('message', e => {
    const d = e.data;
    if (!d || d.__acOut !== true) return;
    if (d.type === 'meter') {
      lastMeter = {
        reduction: d.reduction,
        active: d.active,
        in: d.in,
        out: d.out,
        clip: d.clip,
      };
      return;
    }
    if (d.type === 'status') {
      lastStatus = d;
      const st = badgeState(d);
      if (st !== lastBadge) {
        lastBadge = st;
        api.runtime.sendMessage({ type: 'badge', state: st }).catch(() => {});
      }
    }
  });

  /* --- форвардинг живых данных, пока открыт попап --- */

  function ensureForwarding() {
    if (forwardTimer) return;
    forwardTimer = setInterval(() => {
      if (Date.now() > popupUntil) {
        clearInterval(forwardTimer);
        forwardTimer = 0;
        return;
      }
      api.runtime
        .sendMessage({ type: 'ac-live', meter: lastMeter, status: lastStatus })
        .catch(() => {});
    }, 300);
  }

  api.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg && msg.type === 'ac-ping') {
      popupUntil = Date.now() + 2500;
      ensureForwarding();
      sendResponse({ ok: true });
    } else if (msg && msg.type === 'ac-ab') {
      // A/B из попапа → движок этого фрейма
      toEngine({ type: 'ab', value: !!msg.value });
      sendResponse({ ok: true });
    } else if (msg && msg.type === 'ac-tab-id') {
      // тестовый хелпер (background → вкладка): подтверждаем присутствие релея
      sendResponse({ ok: true });
    }
  });

  /* --- настройки --- */

  api.storage.sync.get(DEFAULTS).then(v => {
    settings = v;
    toEngine({ type: 'settings', settings });
  });

  api.storage.onChanged.addListener((ch, area) => {
    if (area !== 'sync' || !settings) return;
    for (const [k, v] of Object.entries(ch)) settings[k] = v.newValue;
    toEngine({ type: 'settings', settings });
  });
})();
