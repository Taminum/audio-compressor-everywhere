/*
 * Audio Compressor Everywhere 2.1 — настройки: режимы, белый список, исключения, auto-CORS.
 * Все списки меняет background (единый писатель), он же запрашивает/отзывает host-доступ.
 */
(() => {
  'use strict';

  const api = globalThis.browser || globalThis.chrome;
  const $ = s => document.querySelector(s);

  async function load() {
    const v = await api.storage.sync.get({
      allowedSites: [],
      mode: null,
      lastMode: 'allowlist',
      enabled: true,
      excludedSites: null,
      autoCorsSites: [],
      lang: 'auto',
      theme: 'dark',
    });
    v.allowedSites = AceSites.clean(v.allowedSites);
    v.autoCorsSites = AceSites.clean(v.autoCorsSites);
    v.excludedSites =
      v.excludedSites === null || !Array.isArray(v.excludedSites)
        ? [...AceSites.DEFAULT_EXCLUSIONS]
        : AceSites.cleanHosts(v.excludedSites);
    try {
      const br = await api.runtime.sendMessage({ type: 'ac-bridge-list' });
      v.corsBridgeRules = br && Array.isArray(br.corsBridgeRules)
        ? AceSites.cleanBridgeRules(br.corsBridgeRules, v.excludedSites)
        : [];
    } catch {
      v.corsBridgeRules = [];
    }
    let mode =
      v.mode === 'allowlist' || v.mode === 'global' || v.mode === 'disabled'
        ? v.mode
        : v.enabled === false
          ? 'disabled'
          : 'allowlist';
    if (mode === 'global') {
      const hasAll = await api.permissions.contains({ origins: ['*://*/*'] }).catch(() => false);
      if (!hasAll) mode = 'allowlist';
    }
    v.mode = mode;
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

  function showErr(sel, msg) {
    const el = $(sel);
    el.textContent = msg;
    el.hidden = !msg;
  }

  async function sendConsent(op, payload) {
    const r = await api.runtime.sendMessage({ type: 'ac-consent', op, payload });
    if (!r || !r.ok) throw new Error((r && r.error) || 'consent failed');
    return r;
  }

  function renderOriginRows(containerSel, emptySel, origins, onRemove) {
    const list = $(containerSel);
    list.textContent = '';
    for (const o of origins) {
      let scheme = '';
      try {
        scheme = new URL(o).protocol.replace(':', '');
      } catch {}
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
      btn.addEventListener('click', () => onRemove(o));
      row.append(label, btn);
      list.appendChild(row);
    }
    $(emptySel).hidden = origins.length > 0;
  }

  function renderExclRows(hosts) {
    const list = $('#exclList');
    list.textContent = '';
    for (const h of hosts) {
      const row = document.createElement('div');
      row.className = 'site';
      const label = document.createElement('span');
      label.className = 'host';
      label.textContent = h;
      const btn = document.createElement('button');
      btn.className = 'mini';
      btn.textContent = acT('optRemove');
      btn.addEventListener('click', () => removeExcl(h));
      row.append(label, btn);
      list.appendChild(row);
    }
    $('#exclEmpty').hidden = hosts.length > 0;
  }

  function formatResource(urlStr) {
    try {
      const u = new URL(urlStr);
      return u.host + u.pathname + u.search;
    } catch {
      return String(urlStr || '');
    }
  }

  function renderBridgeRows(rules) {
    const list = $('#bridgeList');
    list.textContent = '';
    for (const r of rules) {
      const row = document.createElement('div');
      row.className = 'site';
      const label = document.createElement('span');
      label.className = 'host';
      label.textContent = `${AceSites.hostOf(r.page)} → ${formatResource(r.url)}`;
      label.title = r.url;
      const btn = document.createElement('button');
      btn.className = 'mini';
      btn.textContent = acT('optRemove');
      btn.addEventListener('click', () => removeBridge(r));
      row.append(label, btn);
      list.appendChild(row);
    }
    $('#bridgeEmpty').hidden = rules.length > 0;
  }

  async function render() {
    const v = await load();
    for (const btn of document.querySelectorAll('#modeGroup .mode-btn')) {
      btn.classList.toggle('active', btn.dataset.mode === v.mode);
    }
    renderOriginRows('#siteList', '#siteEmpty', v.allowedSites, removeSite);
    renderExclRows(v.excludedSites);
    renderOriginRows('#autoCorsList', '#autoCorsEmpty', v.autoCorsSites, removeAutoCors);
    renderBridgeRows(v.corsBridgeRules);
    applyTheme(v.theme);
  }

  async function removeSite(origin) {
    try {
      await sendConsent('remove', origin);
    } catch (e) {
      showErr('#addError', String((e && e.message) || e));
    }
    render();
  }

  async function removeExcl(host) {
    try {
      await sendConsent('excludeRemove', host);
    } catch (e) {
      showErr('#exclError', String((e && e.message) || e));
    }
    render();
  }

  async function removeAutoCors(origin) {
    try {
      await sendConsent('autoCors', { origin, enabled: false });
    } catch {}
    render();
  }

  async function removeBridge(rule) {
    try {
      await sendConsent('bridgeRemove', rule);
    } catch {}
    render();
  }

  $('#modeGroup').addEventListener('click', async e => {
    const btn = e.target.closest('.mode-btn');
    if (!btn) return;
    const target = btn.dataset.mode;
    showErr('#modeError', '');
    if (target === 'global') {
      let granted = false;
      try {
        granted = await api.permissions.request({ origins: ['*://*/*'] });
      } catch (ex) {
        showErr('#modeError', String((ex && ex.message) || ex));
        return;
      }
      if (!granted) {
        showErr('#modeError', acT('modeAllUrlsDenied'));
        return;
      }
    }
    try {
      await sendConsent('setMode', target);
    } catch (ex) {
      showErr('#modeError', String((ex && ex.message) || ex));
    }
    render();
  });

  $('#addInput').addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      $('#addForm').requestSubmit();
    }
  });

  $('#addForm').addEventListener('submit', async e => {
    e.preventDefault();
    const input = $('#addInput');
    showErr('#addError', '');
    const { origins, invalid } = AceSites.parseBatchOrigins(input.value);
    if (!origins.length || invalid.length) {
      showErr('#addError', acT('optBadOrigin', { list: (invalid.length ? invalid : [input.value.trim()]).join(', ') }));
      return;
    }
    let granted = false;
    try {
      granted = await api.permissions.request({ origins: origins.map(AceSites.patternFor) });
    } catch (ex) {
      showErr('#addError', String((ex && ex.message) || ex));
      return;
    }
    if (!granted) {
      showErr('#addError', acT('permDenied'));
      return;
    }
    try {
      await sendConsent(origins.length > 1 ? 'addBatch' : 'add', origins.length > 1 ? origins : origins[0]);
    } catch (ex) {
      showErr('#addError', String((ex && ex.message) || ex));
      return;
    }
    input.value = '';
    render();
  });

  $('#exclForm').addEventListener('submit', async e => {
    e.preventDefault();
    const input = $('#exclInput');
    showErr('#exclError', '');
    const tokens = String(input.value || '')
      .split(/[\r\n,;\s]+/)
      .map(s => s.trim())
      .filter(Boolean);
    const hosts = [];
    const bad = [];
    for (const t of tokens) {
      const h = AceSites.hostEntry(t);
      if (h) {
        if (!hosts.includes(h)) hosts.push(h);
      } else {
        bad.push(t);
      }
    }
    if (!hosts.length || bad.length) {
      showErr('#exclError', acT('optExclBad', { list: (bad.length ? bad : [input.value.trim()]).join(', ') }));
      return;
    }
    try {
      await sendConsent('excludeAdd', hosts);
    } catch (ex) {
      showErr('#exclError', String((ex && ex.message) || ex));
      return;
    }
    input.value = '';
    render();
  });

  $('#exclResetBtn').addEventListener('click', async () => {
    showErr('#exclError', '');
    try {
      await sendConsent('excludeReset', null);
    } catch (ex) {
      showErr('#exclError', String((ex && ex.message) || ex));
    }
    render();
  });

  api.storage.onChanged.addListener((ch, area) => {
    if (area === 'session' && ch.corsBridgeRules) {
      render().catch(e => showErr('#addError', String(e)));
      return;
    }
    if (area !== 'sync') return;
    if (ch.allowedSites || ch.mode || ch.excludedSites || ch.autoCorsSites) {
      render().catch(e => showErr('#addError', String(e)));
    }
    if (ch.lang || ch.theme) {
      load()
        .then(v => {
          acSetLang(v.lang);
          applyStaticI18n();
          applyTheme(v.theme);
        })
        .catch(e => showErr('#addError', String(e)));
    }
  });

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
  })().catch(e => showErr('#addError', String((e && e.message) || e)));
})();
