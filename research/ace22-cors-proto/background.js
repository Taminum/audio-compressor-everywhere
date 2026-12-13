(() => {
  'use strict';

  const api = globalThis.browser || globalThis.chrome;

  // Лабораторная конфигурация: явно разрешённая пара (pageOrigin, cdnOrigin)
  let state = {
    enabled: true,
    pageOrigin: 'http://127.0.0.1',
    cdnOrigin: 'http://127.0.0.2',
    bypassCacheHeader: false, // для проверки влияния Cache-Control: no-store
  };

  const unsafeReq = new Set(); // requestId с Cookie или Authorization
  const logs = [];

  function originOf(u) {
    try {
      return new URL(u).origin;
    } catch {
      return null;
    }
  }

  function hasHeader(headers, name, substr) {
    const low = name.toLowerCase();
    for (const h of headers || []) {
      if (h.name.toLowerCase() !== low) continue;
      if (!substr || String(h.value || '').toLowerCase().includes(substr)) return true;
    }
    return false;
  }

  const FILTER = {
    urls: ['http://127.0.0.1/*', 'http://127.0.0.2/*'],
    types: ['media'],
  };

  api.webRequest.onBeforeSendHeaders.addListener(
    d => {
      if (!state.enabled) return;
      if (hasHeader(d.requestHeaders, 'cookie') || hasHeader(d.requestHeaders, 'authorization')) {
        unsafeReq.add(d.requestId);
      }
    },
    FILTER,
    ['requestHeaders'],
  );

  api.webRequest.onHeadersReceived.addListener(
    d => {
      if (!state.enabled || d.type !== 'media' || d.tabId < 0) return;

      const docOrigin = originOf(d.documentUrl || d.originUrl);
      const targetOrigin = originOf(d.url);
      // Разрешаем только целевую пару (pageOrigin, cdnOrigin) либо 302 на pageOrigin, ведущий к cdnOrigin
      const isPairTarget = docOrigin === state.pageOrigin && targetOrigin === state.cdnOrigin;
      const isPairRedir = docOrigin === state.pageOrigin && targetOrigin === state.pageOrigin && d.statusCode >= 300 && d.statusCode < 400;
      if (!isPairTarget && !isPairRedir) return;

      const entry = {
        id: d.requestId,
        status: d.statusCode,
        url: d.url,
        docOrigin,
        fromCache: !!d.fromCache,
        modified: false,
        skip: null,
      };

      if (unsafeReq.has(d.requestId)) {
        entry.skip = 'auth-or-cookie-sent';
        logs.push(entry);
        return;
      }
      if (
        hasHeader(d.responseHeaders, 'set-cookie') ||
        hasHeader(d.responseHeaders, 'www-authenticate') ||
        hasHeader(d.responseHeaders, 'cache-control', 'private')
      ) {
        entry.skip = 'private-or-set-cookie';
        logs.push(entry);
        return;
      }
      if (hasHeader(d.responseHeaders, 'access-control-allow-origin')) {
        entry.skip = 'already-has-acao';
        logs.push(entry);
        return;
      }

      const headers = (d.responseHeaders || []).filter(
        h => h.name.toLowerCase() !== 'access-control-allow-origin',
      );
      headers.push({ name: 'Access-Control-Allow-Origin', value: state.pageOrigin });
      if (!hasHeader(headers, 'vary', 'origin')) {
        headers.push({ name: 'Vary', value: 'Origin' });
      }
      if (state.bypassCacheHeader) {
        const idx = headers.findIndex(h => h.name.toLowerCase() === 'cache-control');
        if (idx >= 0) headers[idx] = { name: 'Cache-Control', value: 'no-store' };
        else headers.push({ name: 'Cache-Control', value: 'no-store' });
      }

      entry.modified = true;
      logs.push(entry);
      return { responseHeaders: headers };
    },
    FILTER,
    ['blocking', 'responseHeaders'],
  );

  const cleanup = d => unsafeReq.delete(d.requestId);
  api.webRequest.onCompleted.addListener(cleanup, FILTER);
  api.webRequest.onErrorOccurred.addListener(cleanup, FILTER);

  globalThis.__protoCtl = {
    getLogs: () => logs.slice(),
    clearLogs: () => { logs.length = 0; },
    setState: patch => { Object.assign(state, patch); return { ...state }; },
  };
})();
