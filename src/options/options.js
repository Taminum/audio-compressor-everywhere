/*
 * Audio Compressor Everywhere 2.0 — настройки: список разрешённых сайтов.
 * Тот же storage.sync.allowedSites, что и в попапе. Список страница сама не
 * пишет: изменения просит background (единый писатель), он же при удалении
 * отзывает выданный Firefox host-доступ. Всё остальное настраивается в попапе.
 */
(() => {
  'use strict';

  const api = globalThis.browser || globalThis.chrome;
  const $ = s => document.querySelector(s);

  async function load() {
    const v = await api.storage.sync.get({ allowedSites: [], lang: 'auto', theme: 'dark' });
    v.allowedSites = AceSites.clean(v.allowedSites);
    return v;
  }

  function applyTheme(theme) {
    let t = theme || 'dark';
    if (t === 'system')
      t = window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
    document.body.dataset.theme = t;
  }

  function applyStaticI18n() {
    for (const el of document.querySelectorAll('[data-i18n]')) el.textContent = acT(el.dataset.i18n);
    for (const el of document.querySelectorAll('[data-i18n-placeholder]')) {
      el.placeholder = acT(el.dataset.i18nPlaceholder);
    }
  }

  async function render() {
    const v = await load();
    const list = $('#siteList');
    list.textContent = '';
    for (const o of v.allowedSites) {
      const scheme = (() => {
        try {
          return new URL(o).protocol.replace(':', '');
        } catch {
          return '';
        }
      })();
      const host = AceSites.hostOf(o);
      const row = document.createElement('div');
      row.className = 'site';
      const label = document.createElement('span');
      label.className = 'host';
      const sc = document.createElement('span');
      sc.className = 'scheme';
      sc.textContent = scheme;
      label.append(sc, host);
      const btn = document.createElement('button');
      btn.className = 'mini';
      btn.textContent = acT('optRemove');
      btn.addEventListener('click', () => remove(o));
      row.append(label, btn);
      list.appendChild(row);
    }
    $('#siteEmpty').hidden = v.allowedSites.length > 0;
    applyTheme(v.theme);
  }

  function showError(msg) {
    const err = $('#addError');
    err.textContent = msg;
    err.hidden = false;
  }

  async function remove(origin) {
    // согласие снимает background — он же отзовёт host-доступ, если тот больше никому не нужен
    try {
      const r = await api.runtime.sendMessage({ type: 'ac-consent', op: 'remove', origin });
      if (!r || !r.ok) throw new Error((r && r.error) || 'consent failed');
    } catch (e) {
      showError(String((e && e.message) || e));
    }
    render();
  }

  $('#addForm').addEventListener('submit', async e => {
    e.preventDefault();
    const err = $('#addError');
    const input = $('#addInput');
    const o = AceSites.fromUserInput(input.value);
    err.hidden = true;
    if (!o) {
      err.textContent = acT('optBadOrigin');
      err.hidden = false;
      return;
    }
    // запрос доступа — из клика пользователя, иначе Firefox не покажет диалог
    let granted = false;
    try {
      granted = await api.permissions.request({ origins: [AceSites.patternFor(o)] });
    } catch (ex) {
      err.textContent = String((ex && ex.message) || ex);
      err.hidden = false;
      return;
    }
    if (!granted) {
      err.textContent = acT('permDenied');
      err.hidden = false;
      return;
    }
    try {
      const r = await api.runtime.sendMessage({ type: 'ac-consent', op: 'add', origin: o });
      if (!r || !r.ok) throw new Error((r && r.error) || 'consent failed');
    } catch (ex) {
      showError(String((ex && ex.message) || ex));
      return;
    }
    input.value = '';
    render();
  });

  // список, язык и тему меняют и из попапа: открытая страница не должна отставать
  api.storage.onChanged.addListener((ch, area) => {
    if (area !== 'sync') return;
    if (ch.allowedSites) render().catch(showError);
    if (ch.lang || ch.theme) {
      load()
        .then(v => {
          acSetLang(v.lang);
          applyStaticI18n();
          applyTheme(v.theme);
        })
        .catch(showError);
    }
  });

  /* уведомление миграции — то же, что в попапе */
  async function renderNotice() {
    let v = {};
    try {
      v = await api.storage.local.get({ reloadNotice: false });
    } catch {}
    $('#notice').hidden = !v.reloadNotice;
  }
  $('#noticeOk').addEventListener('click', () => {
    api.storage.local.set({ reloadNotice: false }).then(renderNotice).catch(() => {});
  });

  (async () => {
    const v = await load();
    acSetLang(v.lang);
    applyStaticI18n();
    await render();
    renderNotice();
  })().catch(e => {
    $('#addError').textContent = String((e && e.message) || e);
    $('#addError').hidden = false;
  });
})();
