/* ===== USERSCRIPT ADAPTER & SHADOW DOM UI =====
 * Собирается сборщиком поверх core (sites, presets, settings, i18n, dsp,
 * capture_lite) и userscript/storage.js.
 *
 * Особенности:
 *   - Изолированное хранилище ('ace_userscript_v1') строго через GM_* (без доверия page localStorage);
 *   - Синхронизация вкладок/фреймов через GM_addValueChangeListener;
 *   - Shadow DOM со стилизацией через adoptedStyleSheets (обходит строгий CSP style-src 'none')
 *     и fallback на <style>;
 *   - Компактная перетаскиваемая кнопка (сохраняет позицию, прижимается к краю viewport)
 *     и сворачиваемая панель без перекрытия нижних контролов плееров;
 *   - UI строится только в верхнем окне (isTop); фреймы работают тихо и согласуются через ping/hello.
 */

const AC_US_VERSION = '__AC_US_VERSION__';
const AC_STORAGE = acUsCreateStorage();
const AC_GM_UNAVAILABLE = !AC_STORAGE.hasGm;
const acLoadRes = AC_STORAGE.load();
s = acLoadRes.settings;
acSetLang(s.lang);

let acMigratedNotice = acLoadRes.migratedFromLegacy && !s.migratedNoticeDismissed;
const acLegacyCorrupt = !!acLoadRes.legacyCorrupt;
let acGmReadFailed = !!acLoadRes.gmReadFailed;
let acSaveFailed = false;

function acPersist() {
  if (!AC_STORAGE.hasGm) {
    acSaveFailed = true;
    return false;
  }
  const ok = AC_STORAGE.save(s);
  acSaveFailed = !ok;
  return ok;
}

/* --- регистр экземпляра в окне (перезапуск/обновление userscript в том же окне) --- */
if (AC_LITE_RAW_WIN && AC_LITE_RAW_WIN.__aceUserscript && typeof AC_LITE_RAW_WIN.__aceUserscript.stop === 'function') {
  try {
    acLiteAdoptStreams(AC_LITE_RAW_WIN.__aceUserscript.streams);
    AC_LITE_RAW_WIN.__aceUserscript.stop();
  } catch {}
}

let acUsUiCleanup = null;
const acUsHandle = {
  alive: true,
  version: AC_US_VERSION,
  streams: acLiteStreams,
  stop() {
    if (!this.alive) return;
    this.alive = false;
    acLiteSetMeter(false);
    acLiteDisarm('teardown');
    if (typeof acUsUiCleanup === 'function') acUsUiCleanup();
  },
};
try {
  if (AC_LITE_WJS && typeof exportFunction === 'function') {
    const h = new AC_LITE_WJS.Object();
    h.alive = true;
    h.version = AC_US_VERSION;
    h.stop = exportFunction(() => acUsHandle.stop(), AC_LITE_WJS);
    AC_LITE_WJS.__aceUserscript = h;
  } else if (AC_LITE_RAW_WIN) {
    AC_LITE_RAW_WIN.__aceUserscript = acUsHandle;
  }
} catch {}

if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', () => {
    acLiteSetMeter(false);
    acLiteDisarm('unload');
  });
  window.addEventListener('pageshow', ev => {
    if (!ev || !ev.persisted) return;
    const reloaded = AC_STORAGE.load();
    s = reloaded.settings;
    acGmReadFailed = !!reloaded.gmReadFailed;
    acSetLang(s.lang);
    acLiteApplySettings();
    if (typeof acRenderPanelFn === 'function') acRenderPanelFn();
  });
}

/* --- синхронизация настроек между фреймами/вкладками --- */
function acReloadFromExternal(rawNew) {
  if (!AC_STORAGE.hasGm || acGmReadFailed) return;
  const parsed = acUsParseJsonRaw(rawNew);
  if (parsed.empty || !parsed.ok || parsed.data.usSchema !== 1) return;
  s = acUsSanitizeState(parsed.data, true);
  acSetLang(s.lang);
  acLiteApplySettings();
  if (typeof acUsOnExternalUpdate === 'function') acUsOnExternalUpdate();
}

let acUsOnExternalUpdate = null;
if (AC_STORAGE.hasGm && typeof GM_addValueChangeListener === 'function') {
  try {
    GM_addValueChangeListener(AC_US_STORAGE_KEY, (_name, _oldVal, newVal, remote) => {
      if (remote || typeof newVal === 'string') acReloadFromExternal(newVal);
    });
  } catch {}
}

function acIsTopExcludedNow() {
  const origin = acLiteCurrentOrigin();
  return !!(origin && acLiteIsExcluded(origin, acLiteEffectiveExclusions(s)));
}

/* --- начальное состояние движка --- */
acLiteApplySettings();

const AC_IS_TOP = (() => {
  try {
    const topMatch = window.top === window;
    const rawMatch = !AC_LITE_WJS || AC_LITE_WJS.top === AC_LITE_WJS;
    return topMatch && rawMatch;
  } catch {
    return false;
  }
})();

let acRenderPanelFn = () => {};

/* --- обмен статусом дочерних фреймов внутри одной вкладки (без сохранения в GM) --- */
if (!AC_IS_TOP && typeof window !== 'undefined') {
  window.addEventListener('message', ev => {
    const d = ev.data;
    if (!d || d.__aceUsPing !== true) return;
    if (typeof d.topExcluded === 'boolean') {
      acLiteSetParentExcluded(d.topExcluded);
      acLiteApplySettings();
    }
    if (!ev.source) return;
    const st = acLiteGetStatus();
    try {
      ev.source.postMessage(
        {
          __aceUsPong: true,
          origin: st.origin,
          reason: st.reason,
          active: st.active,
          media: st.media,
          allowed: st.allowed,
        },
        '*',
      );
    } catch {}
  });
  try {
    if (window.top) window.top.postMessage({ __aceUsChildHello: true }, '*');
  } catch {}
}

if (AC_IS_TOP && typeof window !== 'undefined') {
  window.addEventListener('message', ev => {
    const d = ev.data;
    if (!d || d.__aceUsChildHello !== true || !ev.source) return;
    try {
      ev.source.postMessage({ __aceUsPing: true, topExcluded: acIsTopExcludedNow() }, '*');
    } catch {}
  });
}

if (AC_IS_TOP && typeof document !== 'undefined') {
  let acTogglePanelFn = () => {};

  if (typeof GM_registerMenuCommand === 'function') {
    try {
      GM_registerMenuCommand(acT('menuPanel'), () => acTogglePanelFn());
      GM_registerMenuCommand(acT('menuToggle'), () => {
        if (AC_GM_UNAVAILABLE || acGmReadFailed) { acRenderPanelFn(); return; }
        if (s.mode === 'disabled') {
          s.mode = s.lastMode === 'global' ? 'global' : 'allowlist';
          s.enabled = true;
        } else {
          s.lastMode = s.mode === 'global' ? 'global' : 'allowlist';
          s.mode = 'disabled';
          s.enabled = false;
        }
        acPersist();
        acLiteApplySettings();
        acRenderPanelFn();
      });
    } catch {}
  }

  const AC_UI_CSS = `
    :host { all: initial; }
    .root {
      --bg: #12161f; --panel: #1a1f2c; --panel2: #22293a; --border: #2d364d;
      --text: #e8ecf4; --muted: #939db2; --accent: #569cff; --accent2: #3b7de0;
      --ok: #2ea862; --warn: #cf8f10; --bad: #e05555; --shadow: rgba(0,0,0,.55);
      font-family: system-ui, -apple-system, "Segoe UI", sans-serif;
      font-size: 12.5px; line-height: 1.4; color: var(--text);
    }
    .root[data-theme="light"] {
      --bg: #f4f6fa; --panel: #ffffff; --panel2: #e9edf5; --border: #cbd4e3;
      --text: #1c2433; --muted: #566275; --accent: #2f6fd6; --accent2: #245cb8;
      --ok: #1d8a4b; --warn: #a66f00; --bad: #cf3f3f; --shadow: rgba(20,30,50,.18);
    }
    * { box-sizing: border-box; font-family: inherit; }
    [hidden] { display: none !important; }
    button, input, select, textarea {
      color: var(--text); background: var(--panel2); border: 1px solid var(--border);
      border-radius: 6px; font-size: 12px;
    }
    button { cursor: pointer; padding: 4px 8px; transition: border-color .12s, background .12s; }
    button:hover { border-color: var(--accent); }
    button:focus-visible, input:focus-visible, select:focus-visible, textarea:focus-visible, summary:focus-visible {
      outline: 2px solid var(--accent); outline-offset: 2px;
    }
    button.primary { background: var(--accent2); border-color: var(--accent); color: #fff; font-weight: 600; }
    button.danger { border-color: var(--bad); color: var(--bad); }
    button.small { padding: 2px 7px; font-size: 11px; }
    .gear {
      position: fixed; width: 34px; height: 34px; border-radius: 50%;
      background: var(--panel); border: 1px solid var(--border);
      box-shadow: 0 3px 12px var(--shadow);
      display: flex; align-items: center; justify-content: center;
      padding: 0; touch-action: none; user-select: none; z-index: 2147483647;
    }
    .gear .dot {
      position: absolute; right: 2px; bottom: 2px; width: 8px; height: 8px;
      border-radius: 50%; background: var(--muted); border: 1.5px solid var(--panel);
    }
    .gear[data-state="active"] .dot { background: var(--ok); }
    .gear[data-state="warn"] .dot { background: var(--warn); }
    .gear[data-state="conflict"] .dot { background: var(--bad); }
    .gear svg { width: 17px; height: 17px; fill: none; stroke: var(--text); stroke-width: 1.8; stroke-linecap: round; }
    .panel {
      position: fixed; width: 336px; max-width: calc(100vw - 16px);
      max-height: calc(100vh - 20px); overflow-y: auto;
      background: var(--panel); border: 1px solid var(--border); border-radius: 10px;
      box-shadow: 0 10px 30px var(--shadow); padding: 10px 12px; z-index: 2147483647;
    }
    .head { display: flex; align-items: center; justify-content: space-between; gap: 6px; margin-bottom: 8px; }
    .title { font-weight: 700; font-size: 13px; display: flex; align-items: center; gap: 6px; }
    .ver { font-weight: 500; font-size: 11px; color: var(--muted); }
    .headBtns { display: flex; gap: 4px; }
    .banner {
      padding: 6px 8px; border-radius: 6px; margin-bottom: 8px; font-size: 11.5px;
      background: var(--panel2); border: 1px solid var(--warn); color: var(--text);
      display: flex; flex-direction: column; gap: 5px;
    }
    .banner.err { border-color: var(--bad); }
    .row { display: flex; align-items: center; justify-content: space-between; gap: 6px; margin-bottom: 7px; }
    .row.wrap { flex-wrap: wrap; }
    .muted { color: var(--muted); font-size: 11.5px; }
    .status {
      display: flex; align-items: center; gap: 6px; padding: 5px 8px; border-radius: 6px;
      background: var(--bg); border: 1px solid var(--border); margin-bottom: 8px; font-size: 11.5px;
    }
    .sdot { width: 8px; height: 8px; border-radius: 50%; flex: 0 0 8px; background: var(--muted); }
    .sdot.ok { background: var(--ok); }
    .sdot.warn { background: var(--warn); }
    .sdot.bad { background: var(--bad); }
    .meters { background: var(--bg); border: 1px solid var(--border); border-radius: 6px; padding: 6px 8px; margin-bottom: 8px; }
    .mrow { display: grid; grid-template-columns: 74px 1fr 56px; align-items: center; gap: 6px; font-size: 11px; margin: 2px 0; }
    .barWrap { height: 6px; background: var(--panel2); border-radius: 3px; overflow: hidden; }
    .bar { height: 100%; width: 0%; background: var(--accent); transition: width .08s linear; }
    .bar.gr { background: var(--ok); }
    .clip { display: inline-block; margin-left: 4px; padding: 0 4px; border-radius: 3px; background: var(--bad); color: #fff; font-size: 10px; font-weight: 700; }
    .presetSel { width: 100%; padding: 4px 6px; }
    .desc { font-size: 11px; color: var(--muted); margin: 4px 0 6px; }
    .sliders { display: grid; grid-template-columns: 78px 1fr 52px; align-items: center; gap: 4px 6px; font-size: 11.5px; margin-bottom: 8px; }
    .sliders input[type="range"] { width: 100%; padding: 0; border: none; background: transparent; accent-color: var(--accent); }
    .sval { text-align: right; font-variant-numeric: tabular-nums; color: var(--muted); font-size: 11px; }
    .limBox { border-top: 1px solid var(--border); padding-top: 6px; margin-bottom: 8px; }
    .limNote { font-size: 10.5px; color: var(--muted); }
    details.more { border-top: 1px solid var(--border); padding-top: 6px; margin-top: 4px; }
    details.more summary { cursor: pointer; font-weight: 600; font-size: 12px; margin-bottom: 6px; }
    .sec { margin-bottom: 9px; padding-top: 5px; border-top: 1px dashed var(--border); }
    .chips { display: flex; flex-wrap: wrap; gap: 4px; margin: 4px 0; }
    .chip { display: inline-flex; align-items: center; gap: 4px; padding: 2px 6px; background: var(--panel2); border: 1px solid var(--border); border-radius: 4px; font-size: 11px; }
    .chip button { border: none; padding: 0 2px; background: transparent; color: var(--muted); font-size: 12px; line-height: 1; }
    .inlineEdit { display: flex; gap: 4px; margin: 4px 0 6px; }
    .inlineEdit input { flex: 1; padding: 3px 6px; }
    .errTxt { color: var(--bad); font-size: 11px; margin: 3px 0; }
    .okTxt { color: var(--ok); font-size: 11px; margin: 3px 0; }
    textarea.io { width: 100%; min-height: 54px; padding: 4px 6px; font-family: ui-monospace, monospace; font-size: 10.5px; margin-top: 4px; }
    .segBtn { display: inline-flex; border: 1px solid var(--border); border-radius: 6px; overflow: hidden; }
    .segBtn button { border: none; border-radius: 0; padding: 3px 9px; background: transparent; }
    .segBtn button.on { background: var(--accent2); color: #fff; font-weight: 600; }
  `;

  function applyShadowCss(shadow, css) {
    try {
      const Sheet = typeof CSSStyleSheet === 'function' ? CSSStyleSheet : null;
      if (Sheet && 'adoptedStyleSheets' in shadow) {
        const sheet = new Sheet();
        if (typeof sheet.replaceSync === 'function') {
          sheet.replaceSync(css);
          shadow.adoptedStyleSheets = [sheet];
          return;
        }
      }
    } catch {}
    const st = document.createElement('style');
    st.textContent = css;
    shadow.appendChild(st);
  }

  function resolveThemeName() {
    if (s.theme === 'light') return 'light';
    if (s.theme === 'system') {
      return typeof window !== 'undefined' && window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches
        ? 'light'
        : 'dark';
    }
    return 'dark';
  }

  const host = document.createElement('div');
  host.id = 'ace-lite-host';
  const shadow = host.attachShadow({ mode: 'open' });
  applyShadowCss(shadow, AC_UI_CSS);

  const root = document.createElement('div');
  root.className = 'root';
  root.dataset.theme = resolveThemeName();
  shadow.appendChild(root);

  const gear = document.createElement('button');
  gear.type = 'button';
  gear.className = 'gear';
  gear.setAttribute('aria-expanded', 'false');
  gear.innerHTML =
    '<svg viewBox="0 0 24 24" aria-hidden="true">' +
    '<line x1="5" y1="8" x2="5" y2="16"/><line x1="9.5" y1="5" x2="9.5" y2="19"/>' +
    '<line x1="14" y1="9" x2="14" y2="15"/><line x1="18.5" y1="6.5" x2="18.5" y2="17.5"/>' +
    '</svg><span class="dot" aria-hidden="true"></span>';

  const panel = document.createElement('section');
  panel.className = 'panel';
  panel.hidden = !s.panelOpen;
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-label', 'Audio Compressor Lite');
  root.append(gear, panel);

  let uiModeConfirmGlobal = false;
  let uiPresetEditor = null; // null | { mode: 'save'|'rename', err: '' }
  let uiBackupPending = null;
  let uiBackupConfirmGlobal = false;
  let uiBackupMsg = null; // { ok: bool, txt: string }
  let uiDiagCopied = false;
  let uiChildFrames = [];
  let uiSiteInputErr = '';

  function clampGearPos(left, top) {
    const w = Math.max(240, window.innerWidth || 1024);
    const h = Math.max(240, window.innerHeight || 768);
    return {
      left: Math.max(8, Math.min(w - 42, Math.round(left))),
      top: Math.max(8, Math.min(h - 42, Math.round(top))),
    };
  }

  function placeGearAndPanel() {
    const w = Math.max(240, window.innerWidth || 1024);
    const h = Math.max(240, window.innerHeight || 768);
    // По умолчанию правый верхний угол (не перекрывает нижние контролы плееров)
    const def = { left: w - 50, top: 14 };
    const pos = clampGearPos(s.uiPos ? s.uiPos.left : def.left, s.uiPos ? s.uiPos.top : def.top);
    gear.style.left = `${pos.left}px`;
    gear.style.top = `${pos.top}px`;

    const pw = Math.min(336, w - 16);
    const pLeft = Math.max(8, Math.min(w - pw - 8, pos.left + 34 - pw < 8 ? pos.left : pos.left + 34 - pw));
    const preferBelow = pos.top < h / 2;
    panel.style.left = `${pLeft}px`;
    if (preferBelow) {
      panel.style.top = `${Math.min(h - 140, pos.top + 42)}px`;
      panel.style.bottom = 'auto';
    } else {
      panel.style.top = 'auto';
      panel.style.bottom = `${Math.max(8, h - pos.top + 8)}px`;
    }
  }

  function getActiveEditorTarget() {
    const hostInput = typeof location !== 'undefined' && location.host ? location.host : '';
    const res = acResolveProfileEntry(s.profiles, hostInput);
    const eff = acEffectiveSettings();
    return { res, eff };
  }

  function updateAudioParam(key, val) {
    const { res } = getActiveEditorTarget();
    const tgt = res.profile || s;
    const [min, max] = AC_RANGES[key];
    tgt[key] = acClamp(val, min, max);
    tgt.preset = acMatchBuiltOrCustom(tgt);
    s.preset = tgt === s ? tgt.preset : s.preset;
    acPersist();
    acLiteApplySettings();
  }

  function acMatchBuiltOrCustom(obj) {
    for (const p of AC_PRESET_CATALOG) {
      if (acParamsMatchPreset(obj, p.params)) return p.id;
    }
    for (const [name, up] of Object.entries(s.userPresets || {})) {
      if (acParamsMatchPreset(obj, up)) return 'user:' + name;
    }
    return 'custom';
  }

  function applyPresetId(id) {
    const params = acGetPresetParams(id, s.userPresets);
    if (!params) return;
    const { res } = getActiveEditorTarget();
    const tgt = res.profile || s;
    for (const k of Object.keys(AC_RANGES)) tgt[k] = params[k];
    tgt.limiter = acNormalizeLimiter(params.limiter, AC_LIMITER_DEFAULT);
    tgt.preset = id;
    if (tgt === s) s.preset = id;
    acPersist();
    acLiteApplySettings();
  }

  function pingChildFrames() {
    uiChildFrames = [];
    const seen = new Set();
    const topExcl = acIsTopExcludedNow();
    const iframes = document.querySelectorAll('iframe');
    for (const f of iframes) {
      try {
        f.contentWindow?.postMessage({ __aceUsPing: true, topExcluded: topExcl }, '*');
      } catch {}
    }
    const onMsg = ev => {
      const d = ev.data;
      if (!d || d.__aceUsPong !== true || !d.origin) return;
      if (seen.has(d.origin)) return;
      seen.add(d.origin);
      uiChildFrames.push(d);
      if (!panel.hidden) renderPanel();
    };
    window.addEventListener('message', onMsg);
    setTimeout(() => window.removeEventListener('message', onMsg), 350);
  }

  function renderStatusLine(st) {
    let cls = '';
    let txt = acT('paused');
    if (st.extConflict) { cls = 'bad'; txt = acT('usConflictExt'); }
    else if (st.reason === 'opaque_frame') { cls = 'warn'; txt = acT('usOpaqueFrame'); }
    else if (st.reason === 'disabled') { txt = acT('offGlobal'); }
    else if (st.reason === 'excluded') { cls = 'warn'; txt = acT('excludedStatus'); }
    else if (st.reason === 'not_allowed') { txt = acT('notAllowed'); }
    else if (st.abBypass) { cls = 'warn'; txt = acT('abStatus'); }
    else if (st.reason === 'unsupported') { cls = 'warn'; txt = acT('usNoCapture'); }
    else if (st.reason === 'active') { cls = 'ok'; txt = acT('working', { n: st.active, f: acT('playerForms') }); }
    else if (st.reason === 'drm') { cls = 'warn'; txt = acT('usDrmDetected'); }
    else if (st.reason === 'gesture') { cls = 'warn'; txt = acT('usClickGesture'); }
    else if (st.reason === 'probing') { cls = 'warn'; txt = acT('probing'); }
    else if (st.reason === 'nocors') { cls = 'warn'; txt = acT('usNoCors'); }
    else if (st.reason === 'nosignal') { txt = acT('noSignal'); }
    else if (st.reason === 'conflict') { cls = 'bad'; txt = acT('conflict'); }
    else if (st.reason === 'nomedia') { txt = acT('noMedia'); }

    gear.dataset.state = st.extConflict || st.reason === 'conflict' ? 'conflict' : st.active > 0 ? 'active' : st.abBypass || st.reason === 'nocors' || st.reason === 'gesture' ? 'warn' : 'idle';
    gear.title = acT('usGearTip') + ' — ' + txt;
    return { cls, txt };
  }

  const mkEl = (tag, cls, text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  };

  let meterRefs = null;
  let statusDotEl = null;
  let statusTxtEl = null;

  function renderPanel() {
    root.dataset.theme = resolveThemeName();
    acSetLang(s.lang);
    const st = acLiteGetStatus();
    const stInfo = renderStatusLine(st);
    gear.setAttribute('aria-expanded', String(!panel.hidden));
    acLiteSetMeter(!panel.hidden && st.allowed && !st.abBypass && !st.extConflict);
    placeGearAndPanel();
    if (panel.hidden) return;

    const wasMoreOpen = !!panel.querySelector('details.more')?.open;
    panel.replaceChildren();

    // 1. Заголовок
    const head = mkEl('div', 'head');
    const title = mkEl('div', 'title');
    title.append(mkEl('span', '', acT('usTitle')), mkEl('span', 'ver', `v${AC_US_VERSION}`));
    const headBtns = mkEl('div', 'headBtns');
    const closeBtn = mkEl('button', 'small', '×');
    closeBtn.id = 'ace-close';
    closeBtn.title = 'Esc';
    closeBtn.addEventListener('click', () => setPanelOpen(false));
    headBtns.append(closeBtn);
    head.append(title, headBtns);
    panel.append(head);

    // 2. Уведомления (ошибка GM / конфликт / миграция / битый legacy / сбой записи)
    const gmBlocked = AC_GM_UNAVAILABLE || acGmReadFailed;
    if (AC_GM_UNAVAILABLE) {
      panel.append(mkEl('div', 'banner err', acT('usGmUnavailable')));
    } else if (acGmReadFailed) {
      panel.append(mkEl('div', 'banner err', acT('usReadFailed')));
    } else if (acSaveFailed) {
      panel.append(mkEl('div', 'banner err', acT('usSaveFailed')));
    }
    if (st.extConflict) {
      const b = mkEl('div', 'banner err', acT('usConflictExt'));
      panel.append(b);
    }
    if (acMigratedNotice) {
      const b = mkEl('div', 'banner');
      b.append(mkEl('div', '', acT('usMigratedNote')));
      const ok = mkEl('button', 'small', acT('dismissBtn'));
      ok.addEventListener('click', () => {
        acMigratedNotice = false;
        s.migratedNoticeDismissed = true;
        acPersist();
        renderPanel();
      });
      b.append(ok);
      panel.append(b);
    }
    if (acLegacyCorrupt) {
      panel.append(mkEl('div', 'banner err', acT('usLegacyCorrupt')));
    }

    // 3. Режим и текущий сайт
    const modeRow = mkEl('div', 'row');
    modeRow.append(mkEl('span', 'muted', acT('modeLabel')));
    const modeSel = document.createElement('select');
    modeSel.id = 'ace-mode';
    modeSel.disabled = gmBlocked;
    for (const [val, lblKey] of [['allowlist', 'modeAllowlist'], ['global', 'modeGlobal'], ['disabled', 'modeDisabled']]) {
      const opt = document.createElement('option');
      opt.value = val;
      opt.textContent = acT(lblKey);
      opt.selected = s.mode === val;
      modeSel.append(opt);
    }
    modeSel.addEventListener('change', () => {
      if (modeSel.value === 'global' && s.mode !== 'global') {
        uiModeConfirmGlobal = true;
        renderPanel();
        return;
      }
      uiModeConfirmGlobal = false;
      if (modeSel.value === 'disabled') {
        s.lastMode = s.mode === 'global' ? 'global' : 'allowlist';
        s.mode = 'disabled';
        s.enabled = false;
      } else {
        s.mode = modeSel.value;
        s.lastMode = modeSel.value;
        s.enabled = true;
      }
      acPersist();
      acLiteApplySettings();
      renderPanel();
    });
    modeRow.append(modeSel);
    panel.append(modeRow);

    if (uiModeConfirmGlobal) {
      const warn = mkEl('div', 'banner');
      warn.append(mkEl('div', '', acT('usModeGlobalWarn')));
      const acts = mkEl('div', 'row');
      const yes = mkEl('button', 'small primary', acT('usModeGlobalConfirmBtn'));
      const no = mkEl('button', 'small', acT('optCancelBtn'));
      yes.addEventListener('click', () => {
        uiModeConfirmGlobal = false;
        s.mode = 'global';
        s.lastMode = 'global';
        s.enabled = true;
        acPersist();
        acLiteApplySettings();
        renderPanel();
      });
      no.addEventListener('click', () => {
        uiModeConfirmGlobal = false;
        renderPanel();
      });
      acts.append(yes, no);
      warn.append(acts);
      panel.append(warn);
    }

    if (st.origin) {
      const siteRow = mkEl('div', 'row');
      const hostLbl = mkEl('span', 'muted', AceSites.hostOf(st.origin));
      const siteBtn = mkEl('button', 'small');
      siteBtn.id = 'ace-site-toggle';
      siteBtn.disabled = gmBlocked;
      const curHost = new URL(st.origin).hostname.toLowerCase();
      const isExcl = acLiteIsExcluded(st.origin, acLiteEffectiveExclusions(s));
      if (isExcl) {
        siteBtn.textContent = acT('unexcludeBtn');
        siteBtn.addEventListener('click', () => {
          s.excludedSites = acLiteEffectiveExclusions(s).filter(h => h !== curHost && !curHost.endsWith('.' + h));
          acPersist();
          acLiteApplySettings();
          renderPanel();
        });
      } else if (s.mode === 'global') {
        siteBtn.textContent = acT('excludeBtn');
        siteBtn.addEventListener('click', () => {
          s.excludedSites = acUsCleanHostList([...acLiteEffectiveExclusions(s), curHost]);
          acPersist();
          acLiteApplySettings();
          renderPanel();
        });
      } else {
        const inAllow = s.allowedSites.includes(st.origin);
        siteBtn.textContent = acT(inAllow ? 'denyBtn' : 'allowBtn');
        if (!inAllow) siteBtn.classList.add('primary');
        siteBtn.addEventListener('click', () => {
          if (inAllow) s.allowedSites = s.allowedSites.filter(o => o !== st.origin);
          else s.allowedSites = acUsCleanOriginsList([...s.allowedSites, st.origin]);
          if (s.mode === 'disabled' && !inAllow) { s.mode = 'allowlist'; s.enabled = true; }
          acPersist();
          acLiteApplySettings();
          renderPanel();
        });
      }
      siteRow.append(hostLbl, siteBtn);
      panel.append(siteRow);
    }

    // Дочерние фреймы на вкладке (если нашлись неразрешённые с медиа)
    const pendingFrames = uiChildFrames.filter(f => f.origin && !f.allowed && f.media > 0);
    if (pendingFrames.length) {
      for (const f of pendingFrames.slice(0, 3)) {
        const fr = mkEl('div', 'row');
        fr.append(mkEl('span', 'muted', acT('frameEmbed', { h: AceSites.hostOf(f.origin) })));
        const fb = mkEl('button', 'small primary', acT('allowBtnShort'));
        fb.addEventListener('click', () => {
          s.allowedSites = acUsCleanOriginsList([...s.allowedSites, f.origin]);
          acPersist();
          pingChildFrames();
          renderPanel();
        });
        fr.append(fb);
        panel.append(fr);
      }
    }

    // 4. Статус
    const stBox = mkEl('div', 'status');
    statusDotEl = mkEl('span', 'sdot ' + stInfo.cls);
    statusTxtEl = mkEl('span', '', stInfo.txt);
    statusTxtEl.id = 'ace-status';
    stBox.append(statusDotEl, statusTxtEl);
    panel.append(stBox);

    // 5. A/B и метр
    const abRow = mkEl('div', 'row');
    abRow.append(mkEl('span', 'muted', acT('abLabel')));
    const abSeg = mkEl('div', 'segBtn');
    const abA = mkEl('button', st.abBypass ? '' : 'on', acT('abA'));
    const abB = mkEl('button', st.abBypass ? 'on' : '', acT('abB'));
    abA.id = 'ace-ab-a'; abB.id = 'ace-ab-b';
    abA.addEventListener('click', () => { acLiteSetAb(false); renderPanel(); });
    abB.addEventListener('click', () => { acLiteSetAb(true); renderPanel(); });
    abSeg.append(abA, abB);
    abRow.append(abSeg);
    panel.append(abRow);

    const meters = mkEl('div', 'meters');
    const mkMeterRow = (label, cls, id) => {
      const r = mkEl('div', 'mrow');
      r.append(mkEl('span', 'muted', label));
      const bw = mkEl('div', 'barWrap');
      const b = mkEl('div', 'bar' + (cls ? ' ' + cls : ''));
      bw.append(b);
      const val = mkEl('span', 'sval', '—');
      if (id) val.id = id;
      r.append(bw, val);
      meters.append(r);
      return { bar: b, val };
    };
    const mGr = mkMeterRow(acT('meterGr'), 'gr', 'ace-meter-gr');
    const mIn = mkMeterRow('IN', '', 'ace-meter-in');
    const mOut = mkMeterRow('OUT', '', 'ace-meter-out');
    const clip = mkEl('span', 'clip', acT('clipLabel'));
    clip.hidden = true;
    mOut.val.after(clip);
    meterRefs = { grBar: mGr.bar, grVal: mGr.val, inBar: mIn.bar, inVal: mIn.val, outBar: mOut.bar, outVal: mOut.val, clip };
    panel.append(meters);

    // 6. Профиль сайта & Пресеты (все 7 ACE 2.5 + пользовательские)
    const { res, eff } = getActiveEditorTarget();
    const profRow = mkEl('div', 'row');
    profRow.append(mkEl('span', 'muted', acT(res.profile ? 'profileOwn' : 'profileGlobal')));
    const profBtn = mkEl('button', 'small', acT(res.profile ? 'profReset' : 'profMake'));
    profBtn.id = 'ace-profile-btn';
    profBtn.addEventListener('click', () => {
      const hn = typeof location !== 'undefined' ? location.hostname.toLowerCase() : '';
      if (!hn) return;
      if (res.profile) {
        delete s.profiles[res.key];
      } else {
        const copy = { preset: eff.preset, limiter: { ...eff.limiter } };
        for (const k of Object.keys(AC_RANGES)) copy[k] = eff[k];
        s.profiles[hn] = copy;
      }
      acPersist();
      acLiteApplySettings();
      renderPanel();
    });
    profRow.append(profBtn);
    panel.append(profRow);

    const pLbl = mkEl('div', 'row');
    pLbl.append(mkEl('span', 'muted', acT('presetLbl')));
    panel.append(pLbl);

    const pSel = document.createElement('select');
    pSel.className = 'presetSel';
    pSel.id = 'ace-preset';
    const gBuilt = document.createElement('optgroup');
    gBuilt.label = acT('presetGroupBuiltin');
    for (const p of AC_PRESET_CATALOG) {
      const o = document.createElement('option');
      o.value = p.id;
      o.textContent = acT(p.nameKey);
      if (eff.preset === p.id) o.selected = true;
      gBuilt.append(o);
    }
    pSel.append(gBuilt);

    const uNames = Object.keys(s.userPresets || {});
    if (uNames.length) {
      const gMine = document.createElement('optgroup');
      gMine.label = acT('presetGroupMine');
      for (const n of uNames) {
        const o = document.createElement('option');
        o.value = 'user:' + n;
        o.textContent = n;
        if (eff.preset === o.value) o.selected = true;
        gMine.append(o);
      }
      pSel.append(gMine);
    }
    if (eff.preset === 'custom') {
      const o = document.createElement('option');
      o.value = 'custom';
      o.textContent = acT('presetCustom');
      o.selected = true;
      pSel.append(o);
    }
    pSel.addEventListener('change', () => {
      applyPresetId(pSel.value);
      uiPresetEditor = null;
      renderPanel();
    });
    panel.append(pSel);

    const builtMeta = AC_PRESET_CATALOG.find(p => p.id === eff.preset);
    const descKey = builtMeta ? builtMeta.descKey : eff.preset.startsWith('user:') ? 'presetDescUser' : 'presetDescCustom';
    panel.append(mkEl('div', 'desc', acT(descKey)));

    const pActs = mkEl('div', 'row wrap');
    const saveCopyBtn = mkEl('button', 'small', acT('presetSaveCopyBtn'));
    saveCopyBtn.id = 'ace-preset-save-btn';
    saveCopyBtn.addEventListener('click', () => {
      uiPresetEditor = { mode: 'save', err: '' };
      renderPanel();
    });
    pActs.append(saveCopyBtn);

    if (builtMeta) {
      const resetBtn = mkEl('button', 'small', acT('presetResetBtn'));
      resetBtn.addEventListener('click', () => {
        applyPresetId(builtMeta.id);
        renderPanel();
      });
      pActs.append(resetBtn);
    }
    if (eff.preset.startsWith('user:')) {
      const uName = eff.preset.slice(5);
      const renBtn = mkEl('button', 'small', acT('presetRenameBtn'));
      renBtn.addEventListener('click', () => {
        uiPresetEditor = { mode: 'rename', prev: uName, err: '' };
        renderPanel();
      });
      const delBtn = mkEl('button', 'small danger', '×');
      delBtn.title = acT('upDeleteTip');
      delBtn.addEventListener('click', () => {
        delete s.userPresets[uName];
        if (res.profile) res.profile.preset = 'custom';
        else s.preset = 'custom';
        acPersist();
        renderPanel();
      });
      pActs.append(renBtn, delBtn);
    }
    panel.append(pActs);

    if (uiPresetEditor) {
      const box = mkEl('div', 'inlineEdit');
      const inp = document.createElement('input');
      inp.id = 'ace-preset-name';
      inp.placeholder = acT('upPlaceholder');
      inp.value = uiPresetEditor.mode === 'rename' ? uiPresetEditor.prev : '';
      const ok = mkEl('button', 'small primary', acT('upSave'));
      ok.id = 'ace-preset-name-ok';
      const cancel = mkEl('button', 'small', acT('presetCancelBtn'));
      const submit = () => {
        const valRes = acValidateUserPresetName(inp.value, s.userPresets, uiPresetEditor.prev || null);
        if (!valRes.ok) {
          uiPresetEditor.err = acT(valRes.reason);
          renderPanel();
          return;
        }
        const newName = valRes.name;
        const vec = { limiter: { ...eff.limiter } };
        for (const k of Object.keys(AC_RANGES)) vec[k] = eff[k];
        if (uiPresetEditor.mode === 'rename' && uiPresetEditor.prev !== newName) {
          delete s.userPresets[uiPresetEditor.prev];
        }
        s.userPresets[newName] = vec;
        if (res.profile) res.profile.preset = 'user:' + newName;
        else s.preset = 'user:' + newName;
        uiPresetEditor = null;
        acPersist();
        renderPanel();
      };
      ok.addEventListener('click', submit);
      inp.addEventListener('keydown', ev => { if (ev.key === 'Enter') submit(); });
      cancel.addEventListener('click', () => { uiPresetEditor = null; renderPanel(); });
      box.append(inp, ok, cancel);
      panel.append(box);
      if (uiPresetEditor.err) panel.append(mkEl('div', 'errTxt', uiPresetEditor.err));
    }

    // 7. Ручные слайдеры DSP
    const slGrid = mkEl('div', 'sliders');
    const specs = [
      ['threshold', 'pThreshold', 1, v => `${v} ${acT('uDb')}`],
      ['knee', 'pKnee', 1, v => `${v} ${acT('uDb')}`],
      ['ratio', 'pRatio', 0.5, v => `${v}:1`],
      ['attack', 'pAttack', 0.001, v => `${Math.round(v * 1000)} ${acT('uMs')}`],
      ['release', 'pRelease', 0.01, v => `${Math.round(v * 1000)} ${acT('uMs')}`],
      ['makeupGain', 'pMakeup', 0.5, v => `+${v} ${acT('uDb')}`],
    ];
    for (const [k, lblKey, step, fmt] of specs) {
      const [min, max] = AC_RANGES[k];
      slGrid.append(mkEl('label', '', acT(lblKey)));
      const rng = document.createElement('input');
      rng.type = 'range';
      rng.id = `ace-p-${k}`;
      rng.min = String(min);
      rng.max = String(max);
      rng.step = String(step);
      rng.value = String(eff[k]);
      const valSpan = mkEl('span', 'sval', fmt(eff[k]));
      rng.addEventListener('input', () => {
        const n = Number(rng.value);
        valSpan.textContent = fmt(n);
        updateAudioParam(k, n);
        const curSel = panel.querySelector('#ace-preset');
        if (curSel && curSel.value !== (res.profile ? res.profile.preset : s.preset)) renderPanel();
      });
      slGrid.append(rng, valSpan);
    }
    panel.append(slGrid);

    // 8. Мягкий лимитер
    const limBox = mkEl('div', 'limBox');
    const limTop = mkEl('div', 'row');
    const limLbl = document.createElement('label');
    const limChk = document.createElement('input');
    limChk.type = 'checkbox';
    limChk.id = 'ace-lim-on';
    limChk.checked = !!(eff.limiter && eff.limiter.enabled);
    limChk.addEventListener('change', () => {
      const tgt = res.profile || s;
      tgt.limiter = { enabled: limChk.checked, ceiling: (eff.limiter && eff.limiter.ceiling) ?? -1 };
      tgt.preset = acMatchBuiltOrCustom(tgt);
      if (tgt === s) s.preset = tgt.preset;
      acPersist();
      acLiteApplySettings();
      renderPanel();
    });
    limLbl.append(limChk, ' ' + acT('limiterLbl') + ' ');
    limLbl.append(mkEl('span', 'limNote', acT('limiterSub')));
    limTop.append(limLbl);
    limBox.append(limTop);

    const ceilRow = mkEl('div', 'sliders');
    ceilRow.append(mkEl('label', '', acT('pCeiling')));
    const cRng = document.createElement('input');
    cRng.type = 'range';
    cRng.id = 'ace-lim-ceil';
    cRng.min = String(AC_LIMITER_RANGES.ceiling[0]);
    cRng.max = String(AC_LIMITER_RANGES.ceiling[1]);
    cRng.step = '0.5';
    const cValNum = eff.limiter ? eff.limiter.ceiling : -1;
    cRng.value = String(cValNum);
    cRng.disabled = !limChk.checked;
    const cSpan = mkEl('span', 'sval', `${cValNum} ${acT('uDb')}`);
    cRng.addEventListener('input', () => {
      const n = Number(cRng.value);
      cSpan.textContent = `${n} ${acT('uDb')}`;
      const tgt = res.profile || s;
      tgt.limiter = { enabled: true, ceiling: acClamp(n, AC_LIMITER_RANGES.ceiling[0], AC_LIMITER_RANGES.ceiling[1]) };
      tgt.preset = acMatchBuiltOrCustom(tgt);
      if (tgt === s) s.preset = tgt.preset;
      acPersist();
      acLiteApplySettings();
    });
    ceilRow.append(cRng, cSpan);
    limBox.append(ceilRow);
    panel.append(limBox);

    // 9. Секция More (списки сайтов, язык/тема, бэкап, диагностика)
    const det = document.createElement('details');
    det.className = 'more';
    det.open = wasMoreOpen;
    const sum = document.createElement('summary');
    sum.textContent = acT('more');
    det.append(sum);

    // Язык и тема + сброс позиции кнопки
    const appSec = mkEl('div', 'sec');
    const lRow = mkEl('div', 'row');
    lRow.append(mkEl('span', 'muted', acT('langLbl')));
    const lSel = document.createElement('select');
    for (const [v, t] of [['auto', acT('langAuto')], ['ru', 'Русский'], ['en', 'English']]) {
      const o = document.createElement('option'); o.value = v; o.textContent = t; o.selected = s.lang === v; lSel.append(o);
    }
    lSel.addEventListener('change', () => { s.lang = lSel.value; acPersist(); renderPanel(); });
    lRow.append(lSel);
    appSec.append(lRow);

    const tRow = mkEl('div', 'row');
    tRow.append(mkEl('span', 'muted', acT('themeLbl')));
    const tSel = document.createElement('select');
    for (const [v, k] of [['dark', 'themeDark'], ['light', 'themeLight'], ['system', 'themeSystem']]) {
      const o = document.createElement('option'); o.value = v; o.textContent = acT(k); o.selected = s.theme === v; tSel.append(o);
    }
    tSel.addEventListener('change', () => { s.theme = tSel.value; acPersist(); renderPanel(); });
    tRow.append(tSel);
    appSec.append(tRow);

    const posReset = mkEl('button', 'small', acT('usPosReset'));
    posReset.addEventListener('click', () => { s.uiPos = null; acPersist(); placeGearAndPanel(); });
    appSec.append(posReset);
    det.append(appSec);

    // Списки сайтов (Allowlist + Exclusions)
    const siteSec = mkEl('div', 'sec');
    siteSec.append(mkEl('div', 'muted', acT('usSitesTitle')));
    const addRow = mkEl('div', 'inlineEdit');
    const siteInp = document.createElement('input');
    siteInp.placeholder = 'example.com';
    const addAllow = mkEl('button', 'small', '+ Allow');
    const addExcl = mkEl('button', 'small', '+ Excl');
    addAllow.addEventListener('click', () => {
      const b = AceSites.parseBatchOrigins(siteInp.value);
      if (!b.origins.length) { uiSiteInputErr = acT('optBadOrigin', { list: siteInp.value }); renderPanel(); return; }
      uiSiteInputErr = '';
      s.allowedSites = acUsCleanOriginsList([...s.allowedSites, ...b.origins]);
      acPersist(); acLiteApplySettings(); renderPanel();
    });
    addExcl.addEventListener('click', () => {
      const h = AceSites.hostEntry(siteInp.value);
      if (!h) { uiSiteInputErr = acT('optExclBad', { list: siteInp.value }); renderPanel(); return; }
      uiSiteInputErr = '';
      s.excludedSites = acUsCleanHostList([...acLiteEffectiveExclusions(s), h]);
      acPersist(); acLiteApplySettings(); renderPanel();
    });
    addRow.append(siteInp, addAllow, addExcl);
    siteSec.append(addRow);
    if (uiSiteInputErr) siteSec.append(mkEl('div', 'errTxt', uiSiteInputErr));

    const allowChips = mkEl('div', 'chips');
    for (const o of s.allowedSites) {
      const c = mkEl('span', 'chip');
      c.append(mkEl('span', '', AceSites.hostOf(o)));
      const rm = mkEl('button', '', '×');
      rm.addEventListener('click', () => {
        s.allowedSites = s.allowedSites.filter(x => x !== o);
        acPersist(); acLiteApplySettings(); renderPanel();
      });
      c.append(rm);
      allowChips.append(c);
    }
    if (allowChips.children.length) siteSec.append(mkEl('div', 'muted', acT('optAllowed')), allowChips);

    const exclChips = mkEl('div', 'chips');
    for (const h of acLiteEffectiveExclusions(s)) {
      const c = mkEl('span', 'chip');
      c.append(mkEl('span', '', h));
      const rm = mkEl('button', '', '×');
      rm.addEventListener('click', () => {
        s.excludedSites = acLiteEffectiveExclusions(s).filter(x => x !== h);
        acPersist(); acLiteApplySettings(); renderPanel();
      });
      c.append(rm);
      exclChips.append(c);
    }
    const rstEx = mkEl('button', 'small', acT('usExclResetBtn'));
    rstEx.addEventListener('click', () => {
      s.excludedSites = acUsDefaultExclusions();
      acPersist(); acLiteApplySettings(); renderPanel();
    });
    siteSec.append(mkEl('div', 'muted', acT('optExclTitle')), exclChips, rstEx);
    det.append(siteSec);

    // Резервное копирование / импорт JSON
    const ioSec = mkEl('div', 'sec');
    ioSec.append(mkEl('div', 'muted', acT('ieTitle')));
    const ioBtns = mkEl('div', 'row wrap');
    const expBtn = mkEl('button', 'small', acT('ieExport'));
    const lsImpBtn = mkEl('button', 'small', acT('usImportLegacyLsBtn'));
    lsImpBtn.disabled = gmBlocked;
    lsImpBtn.addEventListener('click', () => {
      const res = acUsReadLegacyPageDsp(typeof localStorage !== 'undefined' ? localStorage : null);
      if (!res.found || res.corrupt || !res.dsp) {
        uiBackupMsg = { ok: false, txt: acT('usImportLegacyLsNone') };
      } else {
        s = acUsSanitizeState(
          {
            ...s,
            ...res.dsp,
            userPresets: { ...res.dsp.userPresets, ...s.userPresets },
            profiles: { ...res.dsp.profiles, ...s.profiles },
          },
          true,
        );
        acPersist();
        acLiteApplySettings();
        uiBackupMsg = { ok: true, txt: acT('usImportLegacyLsDone') };
      }
      renderPanel();
    });
    const ioTxt = document.createElement('textarea');
    ioTxt.className = 'io';
    ioTxt.placeholder = 'JSON backup…';
    expBtn.addEventListener('click', () => {
      ioTxt.value = acUsExportBackup(s, true);
      try { navigator.clipboard?.writeText(ioTxt.value); } catch {}
      uiBackupMsg = { ok: true, txt: acT('diagCopied') };
      ioSec.querySelector('#ace-io-msg')?.remove();
      const msg = mkEl('div', 'okTxt', uiBackupMsg.txt); msg.id = 'ace-io-msg'; ioSec.append(msg);
    });
    const parseBtn = mkEl('button', 'small', acT('ieImport'));
    parseBtn.addEventListener('click', () => {
      const p = acUsParseBackup(ioTxt.value);
      if (!p.ok) {
        uiBackupPending = null;
        uiBackupMsg = { ok: false, txt: acT('ieBadFormat') };
      } else {
        uiBackupPending = p;
        uiBackupConfirmGlobal = false;
        uiBackupMsg = null;
      }
      renderPanel();
    });
    ioBtns.append(expBtn, parseBtn, lsImpBtn);
    ioSec.append(ioBtns, ioTxt);
    if (uiBackupMsg) ioSec.append(mkEl('div', uiBackupMsg.ok ? 'okTxt' : 'errTxt', uiBackupMsg.txt));
    if (uiBackupPending) {
      const prev = mkEl('div', 'banner');
      prev.append(mkEl('div', '', `${acT('iePreviewHead')} ${acT('iePreset')}: ${uiBackupPending.summary.preset}; ${acT('ieCounts', { p: uiBackupPending.summary.profilesCount, u: uiBackupPending.summary.userPresetsCount })}`));
      if (uiBackupPending.needsGlobalConfirm) {
        const gLbl = document.createElement('label');
        const gChk = document.createElement('input');
        gChk.type = 'checkbox';
        gChk.checked = uiBackupConfirmGlobal;
        gChk.addEventListener('change', () => { uiBackupConfirmGlobal = gChk.checked; });
        gLbl.append(gChk, ' ' + acT('usConfirmGlobalImport'));
        prev.append(gLbl);
      }
      const apRow = mkEl('div', 'row');
      const rBtn = mkEl('button', 'small primary', acT('ieReplace'));
      const mBtn = mkEl('button', 'small', acT('ieMerge'));
      const cBtn = mkEl('button', 'small', acT('optCancelBtn'));
      const doApply = strategy => {
        s = acUsApplyBackup(s, uiBackupPending, { strategy, confirmGlobal: uiBackupConfirmGlobal });
        uiBackupPending = null;
        uiBackupMsg = { ok: true, txt: acT('ieDone', { mode: strategy }) };
        acPersist(); acLiteApplySettings(); renderPanel();
      };
      rBtn.addEventListener('click', () => doApply('replace'));
      mBtn.addEventListener('click', () => doApply('merge'));
      cBtn.addEventListener('click', () => { uiBackupPending = null; renderPanel(); });
      apRow.append(rBtn, mBtn, cBtn);
      prev.append(apRow);
      ioSec.append(prev);
    }
    det.append(ioSec);

    // Локальная диагностика
    const dSec = mkEl('div', 'sec');
    const copyDiag = mkEl('button', 'small', acT(uiDiagCopied ? 'diagCopied' : 'diagCopy'));
    copyDiag.addEventListener('click', () => {
      const snap = {
        variant: 'userscript',
        version: AC_US_VERSION,
        reason: st.reason,
        mode: st.mode,
        abBypass: st.abBypass,
        active: st.active,
        media: st.media,
        nocors: st.nocors,
        conflict: st.conflict,
        extConflict: st.extConflict,
        unsupported: st.unsupported,
        ctxState: st.ctxState,
      };
      try { navigator.clipboard?.writeText(JSON.stringify(snap, null, 2)); } catch {}
      uiDiagCopied = true;
      renderPanel();
      setTimeout(() => { uiDiagCopied = false; }, 1200);
    });
    dSec.append(copyDiag);
    det.append(dSec);

    panel.append(det);
  }

  function setPanelOpen(open) {
    panel.hidden = !open;
    s.panelOpen = !!open;
    acPersist();
    if (open) pingChildFrames();
    renderPanel();
  }

  acTogglePanelFn = () => setPanelOpen(panel.hidden);
  acRenderPanelFn = () => renderPanel();
  acUsOnExternalUpdate = () => renderPanel();

  acLiteOnStatus = () => {
    const st = acLiteGetStatus();
    const info = renderStatusLine(st);
    if (statusDotEl && statusTxtEl && !panel.hidden) {
      statusDotEl.className = 'sdot ' + info.cls;
      statusTxtEl.textContent = info.txt;
    }
  };

  acLiteOnMeter = m => {
    if (!meterRefs || panel.hidden) return;
    const redDb = Math.max(-40, Math.min(0, m.reduction || 0));
    meterRefs.grBar.style.width = `${(Math.abs(redDb) / 40) * 100}%`;
    meterRefs.grVal.textContent = `${Math.abs(redDb).toFixed(1)} ${acT('uDb')}${m.active ? '' : acT('meterPaused')}`;
    for (const [bar, val, dbv] of [[meterRefs.inBar, meterRefs.inVal, m.in], [meterRefs.outBar, meterRefs.outVal, m.out]]) {
      const d = Math.max(-60, Math.min(0, dbv === undefined ? -60 : dbv));
      bar.style.width = `${((d + 60) / 60) * 100}%`;
      val.textContent = d <= -59.5 ? '−∞' : d.toFixed(1);
    }
    meterRefs.clip.hidden = !m.clip;
  };

  /* --- перетаскивание кнопки (pointer events) + клик --- */
  let drag = null;
  let moved = false;
  let suppressClick = false;
  gear.addEventListener('pointerdown', e => {
    if (e.button !== 0) return;
    const r = gear.getBoundingClientRect();
    drag = { sx: e.clientX, sy: e.clientY, ox: r.left, oy: r.top };
    moved = false;
    suppressClick = false;
    try { gear.setPointerCapture(e.pointerId); } catch {}
  });
  gear.addEventListener('pointermove', e => {
    if (!drag) return;
    const dx = e.clientX - drag.sx;
    const dy = e.clientY - drag.sy;
    if (Math.hypot(dx, dy) > 4) moved = true;
    if (!moved) return;
    const pos = clampGearPos(drag.ox + dx, drag.oy + dy);
    gear.style.left = `${pos.left}px`;
    gear.style.top = `${pos.top}px`;
  });
  gear.addEventListener('pointerup', e => {
    if (!drag) return;
    if (moved) {
      suppressClick = true;
      setTimeout(() => { suppressClick = false; }, 100);
      const pos = clampGearPos(drag.ox + (e.clientX - drag.sx), drag.oy + (e.clientY - drag.sy));
      s.uiPos = pos;
      acPersist();
      placeGearAndPanel();
    }
    drag = null;
  });
  gear.addEventListener('pointercancel', () => { drag = null; });
  gear.addEventListener('click', () => {
    if (suppressClick) { suppressClick = false; return; }
    acTogglePanelFn();
  });

  const onResize = () => placeGearAndPanel();
  const onKey = e => {
    if (e.key === 'Escape' && !panel.hidden) { setPanelOpen(false); return; }
    if (!e.altKey || !e.shiftKey || e.ctrlKey || e.metaKey) return;
    const t = e.target;
    if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName || ''))) return;
    if (e.code === 'KeyC') {
      e.preventDefault();
      if (AC_GM_UNAVAILABLE || acGmReadFailed) { renderPanel(); return; }
      if (s.mode === 'disabled') { s.mode = s.lastMode === 'global' ? 'global' : 'allowlist'; s.enabled = true; }
      else { s.lastMode = s.mode === 'global' ? 'global' : 'allowlist'; s.mode = 'disabled'; s.enabled = false; }
      acPersist(); acLiteApplySettings(); renderPanel();
    } else if (e.code === 'KeyP') {
      e.preventDefault();
      const ids = AC_PRESET_CATALOG.map(p => p.id);
      const { eff } = getActiveEditorTarget();
      const next = ids[(ids.indexOf(eff.preset) + 1 + ids.length) % ids.length] || 'ffz';
      applyPresetId(next);
      renderPanel();
    }
  };
  window.addEventListener('resize', onResize);
  document.addEventListener('keydown', onKey, true);

  const mountUi = () => {
    if (!document.documentElement) return;
    if (!host.isConnected) document.documentElement.appendChild(host);
    renderPanel();
  };
  if (document.documentElement) mountUi();
  else document.addEventListener('DOMContentLoaded', mountUi, { once: true });

  acUsUiCleanup = () => {
    window.removeEventListener('resize', onResize);
    document.removeEventListener('keydown', onKey, true);
    try { host.remove(); } catch {}
  };
}
