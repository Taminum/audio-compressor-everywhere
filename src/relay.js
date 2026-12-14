/*
 * Audio Compressor Everywhere 2.0 — релей (ISOLATED world).
 *
 * Единственная связь расширения с MAIN-движком (window.postMessage __aceIn/__aceOut).
 * Попадает только во фреймы разрешённых origin — регистрируется background'ом.
 * При старте спрашивает background «этот фрейм разрешён?» (origin фрейма +
 * верхний сайт + действующие host-разрешения); без согласия ничего не делает.
 *
 *   - настройки и согласие → движок; teardown;
 *   - ответ на стук движка (ping/pong): так движок узнаёт, что расширение живо;
 *   - живые данные (метр/статус) → попап, пока попап открыт;
 *   - badge → background только при изменении.
 *
 * Без опроса по таймеру: согласие и настройки приходят событиями (storage.onChanged,
 * ac-recheck от background). Релей пропал (расширение удалили/отключили — sandbox
 * уничтожается молча) — движок гаснет сам, не дождавшись ответа на стук.
 */
(() => {
  'use strict';

  if (window.__acRelay) return;
  window.__acRelay = true;

  const api = globalThis.browser || globalThis.chrome;

  let armed = false; // движку дано согласие
  let excluded = false; // сайт/фрейм в исключениях глобального режима
  let engineUp = false; // MAIN-движок загрузился и представился
  let settings = null;
  let lastStatus = null;
  let lastMeter = null;
  let lastBadge = null;
  let popupUntil = 0;
  let meterOn = false;
  let forwardTimer = 0;
  let checking = false;
  let checkPromise = null;
  let isoPort = null;

  const toEngine = m => window.postMessage({ __aceIn: true, ...m }, '*');

  function closeIsoPort() {
    if (!isoPort) return;
    const p = isoPort;
    isoPort = null;
    try { p.disconnect(); } catch {}
  }

  function ensureIsoPort() {
    const want = !!(armed && settings && settings.enabled && settings.isoAudio === true);
    if (!want) {
      closeIsoPort();
      return null;
    }
    if (isoPort) return isoPort;
    try {
      const p = api.runtime.connect({ name: 'ace-iso' });
      isoPort = p;
      p.onMessage.addListener(m => {
        if (!m || typeof m !== 'object') return;
        if (m.type === 'iso-hb' && m.meter) {
          lastMeter = {
            reduction: m.meter.reduction,
            active: m.meter.active,
            in: m.meter.in,
            out: m.meter.out,
            clip: m.meter.clip,
          };
        }
        toEngine(m);
      });
      p.onDisconnect.addListener(() => {
        if (isoPort === p) isoPort = null;
        toEngine({ type: 'iso-release-all' });
      });
      return p;
    } catch {
      isoPort = null;
      return null;
    }
  }

  function badgeState(d) {
    switch (d && d.reason) {
      case 'off':
        return 'off';
      case 'disallowed':
        return 'offsite';
      case 'block':
        return 'block';
      case 'conflict':
        return 'conflict';
      case 'corsavailable':
      case 'nosignal':
        return 'cors';
      case 'active':
        return 'on';
      default:
        return 'idle';
    }
  }

  window.addEventListener('message', e => {
    const d = e.data;
    if (!d || d.__aceOut !== true) return;
    if (d.type === 'ping') {
      // стук движка: расширение живо, движок продолжает работать
      toEngine({ type: 'pong' });
      return;
    }
    if (d.type === 'hello') {
      engineUp = true;
      if (armed && settings) {
      ensureIsoPort();
      toEngine({ type: 'settings', allowed: true, settings });
    }
      return;
    }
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
      return;
    }
    if (d.type === 'iso-sync' || d.type === 'iso-drop') {
      const p = d.type === 'iso-sync' ? ensureIsoPort() : isoPort;
      if (p) {
        try { p.postMessage(d); } catch {}
      }
    }
  });

  /* --- согласие --- */

  function lost(isExcluded) {
    armed = false;
    excluded = !!isExcluded;
    closeIsoPort();
    toEngine({ type: 'teardown' });
    lastStatus = excluded ? { reason: 'excluded', legacy: false, media: 0, stats: {} } : null;
    lastBadge = excluded ? 'offsite' : null;
    if (excluded) api.runtime.sendMessage({ type: 'badge', state: 'offsite' }).catch(() => {});
  }

  function apply(ok, s, isExcluded) {
    settings = s || settings;
    if (ok) {
      armed = true;
      excluded = false;
    } else {
      if (armed || isExcluded) {
        lost(isExcluded);
        return;
      }
      excluded = false;
    }
    if (armed && settings) {
      ensureIsoPort();
      toEngine({ type: 'settings', allowed: true, settings });
    }
  }

  function check() {
    if (checkPromise) {
      // сверка уже идёт: её результат устареет — повторить сразу после и дождаться
      checking = 'again';
      return checkPromise;
    }
    checking = true;
    checkPromise = (async () => {
      try {
        const r = await api.runtime.sendMessage({
          type: 'ac-check',
          engine: engineUp,
          frameOrigin: window.origin,
        });
        if (!r || !r.ok) throw new Error('no answer');
        apply(r.allowed === true, r.settings, r.excluded === true);
      } catch {
        lost(false);
      } finally {
        const again = checking === 'again';
        checking = false;
        checkPromise = null;
        if (again) return check();
      }
    })();
    return checkPromise;
  }

  /* --- живые данные, пока открыт попап --- */

  function setMeter(on) {
    if (on === meterOn) return;
    meterOn = on;
    toEngine({ type: 'meter', value: on });
  }

  function ensureForwarding() {
    if (forwardTimer) return;
    forwardTimer = setInterval(() => {
      if (Date.now() > popupUntil) {
        clearInterval(forwardTimer);
        forwardTimer = 0;
        setMeter(false);
        return;
      }
      api.runtime.sendMessage({ type: 'ac-live', meter: lastMeter, status: lastStatus }).catch(() => {});
    }, 300);
  }

  api.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg) return;
    if (msg.type === 'ac-ping') {
      popupUntil = Date.now() + 2500;
      ensureForwarding();
      if (armed) setMeter(true);
      api.runtime.sendMessage({ type: 'ac-live', meter: lastMeter, status: lastStatus }).catch(() => {});
      sendResponse({
        ok: true,
        armed,
        excluded,
        engine: engineUp,
        reason: excluded ? 'excluded' : armed && lastStatus ? lastStatus.reason : null,
        status: excluded ? { reason: 'excluded', detailReason: 'excluded_or_drm', diag: null } : armed ? lastStatus : null,
      });
    } else if (msg.type === 'ac-ab') {
      // A/B из попапа → движок этого фрейма (+ изолированный конвейер в background)
      toEngine({ type: 'ab', value: !!msg.value });
      if (isoPort) {
        try { isoPort.postMessage({ type: 'iso-ab', value: !!msg.value }); } catch {}
      }
      sendResponse({ ok: true });
    } else if (msg.type === 'ac-cors-reload') {
      check().then(() => {
        toEngine({ type: 'cors-reload' });
        sendResponse({ ok: true });
      });
      return true;
    } else if (msg.type === 'ac-netdiag-probe') {
      if (armed) toEngine({ type: 'netdiag-probe' });
      sendResponse({ ok: true, armed });
    } else if (msg.type === 'ac-recheck') {
      // background: изменились согласие или разрешения — перепроверить и доставить настройки
      check().then(() => sendResponse({ ok: true }));
      return true;
    }
  });

  /* --- настройки: любое изменение → свежие настройки и согласие --- */

  let recheckTimer = 0;
  api.storage.onChanged.addListener((ch, area) => {
    if (area !== 'sync') return;
    clearTimeout(recheckTimer);
    recheckTimer = setTimeout(check, 60);
  });

  check(); // старт: есть ли согласие на этот фрейм
})();
