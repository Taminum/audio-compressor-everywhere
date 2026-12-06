/*
 * Audio Compressor Everywhere 2.0 — общие правила белого списка.
 *
 * Подключается в background, попап и страницу настроек (в бандл движка не
 * собирается: движку согласие передаёт релей). Один источник правды о том,
 * что считается origin, какой host-паттерн просить у Firefox и как чистить список.
 */
const AceSites = (() => {
  'use strict';

  /* Точный origin только для http(s)-страниц; about:, file:, moz-extension:,
   * data: и адреса с учётными данными разрешить нельзя. */
  function originOf(url) {
    if (typeof url !== 'string') return null;
    try {
      const u = new URL(url);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
      if (u.username || u.password) return null;
      return u.origin;
    } catch {
      return null;
    }
  }

  /* Паттерн host-разрешения для Firefox.
   *
   * Firefox принимает запрос паттерна с явным портом, но такой паттерн потом
   * не сопоставляется ни с одним адресом — даже свой собственный origin (проверено на
   * Firefox 161: разрешение сохраняется, доступа нет). Поэтому просим паттерн
   * без порта: он покрывает все порты хоста. Точность от этого не страдает —
   * согласие сравнивается по origin целиком (порт учитывается) в списке. */
  function patternFor(origin) {
    try {
      const u = new URL(origin);
      return `${u.protocol}//${u.hostname}/*`;
    } catch {
      return origin + '/*';
    }
  }

  /* Валидный список: только корректные origin, без повторов. */
  function clean(list) {
    if (!Array.isArray(list)) return [];
    return [...new Set(list.map(originOf).filter(Boolean))];
  }

  /* Строка для показа: host[:port]. */
  function hostOf(origin) {
    try {
      return new URL(origin).host;
    } catch {
      return String(origin);
    }
  }

  /* Ручной ввод в настройках: «example.com» понимается как https://example.com. */
  function fromUserInput(raw) {
    const v = String(raw || '').trim();
    // схему подставляем, только если её нет: «chrome://settings» — не сайт
    return originOf(v) || (v && !v.includes(':') ? originOf('https://' + v) : null);
  }

  return Object.freeze({ originOf, patternFor, clean, hostOf, fromUserInput });
})();

if (typeof module !== 'undefined' && module.exports) module.exports = AceSites; // node-тесты
