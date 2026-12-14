/* ===== АДАПТЕР FIREFOX 2.0 (MAIN world content script) =====
 * Собирается сборщиком: IIFE + ядро (settings, dsp, capture) + этот файл.
 * Отвечает только за контракт с релеем (ISOLATED world):
 *   window.postMessage '__aceIn'  { type: 'settings', allowed, settings } — согласие и настройки
 *                            { type: 'pong' | 'teardown' | 'ab' | 'meter' }
 *   window.postMessage '__aceOut' { type: 'hello' } — адаптер загружен, ждёт настроек
 *                            { type: 'ping' } — стук: «расширение ещё живо?»
 *                            { type: 'status'|'meter', ... } — выход статуса/метра
 * Данные от страницы считаем недоверенными: настройки прогоняются через
 * нормализацию ядра. Без сообщений релея движок не вооружается (fail-closed),
 * а оставшись без ответа на стук — гаснет сам (AC_PONG_MS в capture.js).
 */

const acPost = detail => window.postMessage({ __aceOut: true, ...detail }, '*');

acOnStatus = st => acPost({ type: 'status', ...st });
acOnMeter = m => acPost({ type: 'meter', ...m });

function acOnIn(e) {
  const d = e.data;
  if (!d || d.__aceIn !== true) return;
  acNoteMessage();
  switch (d.type) {
    case 'settings':
      acAllowed = d.allowed === true;
      acSetSettings(d.settings);
      break;
    case 'teardown':
      acTeardown();
      break;
    case 'ab':
      acSetAb(d.value); // A/B из попапа (ТЗ §3 P2)
      break;
    case 'meter':
      acMeter(d.value);
      break;
    case 'cors-reload':
      acCorsReload();
      break;
    case 'netdiag-probe':
      acNetDiagProbe();
      break;
    case 'iso-state':
      acIsoOnState(d);
      break;
    case 'iso-hb':
      acIsoOnHb(d);
      break;
    case 'iso-release-all':
      acIsoReleaseAll();
      break;
    // pong: релей жив (acNoteMessage выше)
  }
}

window.addEventListener('message', acOnIn);

acPushStatus(); // первичный статус (boot)

/* Блокировка экземпляра на странице: новый экземпляр (перезапуск расширения)
 * гасит старый — тот снимает свои подписки и возвращает элементам нативный звук. */
if (window.__ace2 && typeof window.__ace2.stop === 'function') {
  try {
    // захваты, сделанные прежним экземпляром, переиспользуем — элементу
    // всё равно не вернуть второй захват
    acAdoptStreams(window.__ace2.streams);
    window.__ace2.stop();
  } catch {}
}
window.__ace2 = {
  alive: true,
  streams: acStreams,
  stop() {
    if (!this.alive) return;
    this.alive = false;
    acTeardown();
    acMeter(false);
    window.removeEventListener('message', acOnIn);
  },
};

acPost({ type: 'hello' });
