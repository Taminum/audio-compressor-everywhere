/* ===== АДАПТЕР РАСШИРЕНИЯ (MAIN world content script) =====
 * Собирается сборщиком: IIFE + guard + ядро (settings, engine) + этот файл.
 * Отвечает только за контракт с релеем (ISOLATED world):
 *   window.postMessage '__acIn'  { type: 'settings', settings }  — вход настроек
 *   window.postMessage '__acOut' { type: 'status'|'meter', ... } — выход статуса/метра
 * Данные от страницы считаем недоверенными: настройки прогоняются через
 * нормализацию ядра; криптографическую аутентичность сообщений MAIN world
 * не обещаем (их может подделать сама страница — влияние ограничено её же звуком).
 */

// настройки приходят из релея; до первого сообщения — boot (ядро не хукает)
let settingsReady = false;
let settingsFallback = 0;

const post = detail => window.postMessage({ __acOut: true, ...detail }, '*');

acOnStatus = st => post({ type: 'status', ...st });
acOnMeter = m => post({ type: 'meter', ...m });

window.addEventListener('message', e => {
  const d = e.data;
  if (!d || d.__acIn !== true) return;
  if (d.type === 'settings') {
    settingsReady = true;
    clearTimeout(settingsFallback);
    acSetSettings(d.settings);
  } else if (d.type === 'ab') {
    acSetAb(d.value); // A/B из попапа (ТЗ §3 P2)
  }
});

// страховка: если релей не пришёл (отладка и т.п.) — через 2 с работаем на дефолтах
settingsFallback = setTimeout(() => {
  if (!settingsReady) acSetSettings({});
}, 2000);
