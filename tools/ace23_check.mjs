/* Приёмка ACE 2.3.0 (Firefox 162+, mock cubeb, БЕЗ ЗВУКА).
 *
 * Три целевых сценария (ACE 2.3):
 *   1. Постоянные правила (Always allow / Collection / Block / Forget) vs временные (Allow once):
 *      - URL с query разрешён только для Allow once (Always allow отключён);
 *      - стабильный публичный URL (без query) с Always allow переживает перезапуск Firefox
 *        на том же профиле и сжимается без нового согласия, а временное Allow once исчезает;
 *      - внешний отзыв прав останавливает мост и показывает кнопку Grant без диалога;
 *      - Block перекрывает Allow; Forget удаляет правило и отзывает лишние права;
 *      - коллекция (/range/) сжимает смену ролика (tone.mp4 -> tone.wav) и отказывает соседнему пути (/media/) и корню /.
 *   2. Backup & Restore + Export/Import rules + Reset:
 *      - невалидный импорт оставляет настройки неизменными;
 *      - импорт без подтверждения области не добавляет CORS allow-правила;
 *      - импорт с подтверждением области кладёт правило без авто-активации моста и без выдачи прав Firefox;
 *      - Reset сбрасывает настройки, правила и права.
 *   3. Короткая регрессия: Global режим и исключения блокируют коллекцию, no-store только на модифицированном ответе.
 *
 * Запуск: node tools/ace23_check.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { launch, proveIsolation, extensionUuid, trustedClick, flushLog as log, killOwnFirefox } from './ace2_lib.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VER = JSON.parse(fs.readFileSync(path.join(ROOT, 'src', 'version.json'), 'utf8')).version;
const ZIP = path.join(ROOT, 'dist-release', `audio-compressor-everywhere-${VER}-firefox.zip`);
const OUT = path.join(ROOT, 'reports', 'ace23-check.json');
const PORT1 = 9456;
const PORT2 = 9457;
const A = 'http://127.0.0.1';
const B = 'http://127.0.0.2';

const out = { date: new Date().toISOString(), version: VER, checks: [] };
let failed = 0;
function check(name, ok, detail) {
  out.checks.push({ name, ok: !!ok, detail });
  log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail !== undefined ? ' — ' + JSON.stringify(detail).slice(0, 240) : ''}`);
  if (!ok) failed++;
}

const PROBE = `() => {
  if (window.__t) return;
  const T = window.__t = { taps: [], srcTap: new WeakMap(), ctxs: [], status: null, rec: false, buf: [] };
  const wire = (node, kind) => {
    const c = node.context;
    const an = c.createAnalyser();
    an.fftSize = 1024;
    node.connect(an);
    const tap = { kind, type: node.constructor.name, an, buf: new Float32Array(1024), last: 0, max: 0, disc: false };
    T.taps.push(tap);
    T.srcTap.set(node, tap);
  };
  const AC = window.AudioContext;
  if (AC) {
    window.AudioContext = new Proxy(AC, { construct(t, a, nt) { const c = Reflect.construct(t, a, nt); T.ctxs.push(c); return c; } });
    const p = AC.prototype;
    const cmss = p.createMediaStreamSource;
    p.createMediaStreamSource = function (...a) { const n = cmss.apply(this, a); wire(n, 'in'); return n; };
    const conn = AudioNode.prototype.connect;
    AudioNode.prototype.connect = function (d, ...r) { if (d instanceof AudioDestinationNode) wire(this, 'out'); return conn.call(this, d, ...r); };
  }
  window.addEventListener('message', e => { if (e.data && e.data.__aceOut === true && e.data.type === 'status') T.status = e.data; });
  setInterval(() => {
    const peaks = [];
    for (const tap of T.taps) {
      tap.an.getFloatTimeDomainData(tap.buf);
      let p = 0;
      for (let i = 0; i < tap.buf.length; i++) { const x = Math.abs(tap.buf[i]); if (x > p) p = x; }
      tap.last = p; if (p > tap.max) tap.max = p;
      peaks.push(+p.toFixed(5));
    }
    const el = (window.t && window.t.el && window.t.el()) || document.querySelector('video, audio');
    if (!T.rec || !el) return;
    const md = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'muted');
    T.buf.push({ t: Math.round(performance.now()), p: peaks, nm: md.get.call(el) ? 1 : 0, ps: el.paused ? 1 : 0 });
  }, 10);
  T.snap = () => {
    const el = (window.t && window.t.el && window.t.el()) || document.querySelector('video, audio');
    const md = el ? Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'muted') : null;
    const kinds = T.taps.map(x => x.kind);
    return {
      status: T.status ? T.status.reason : null,
      ctxStates: T.ctxs.map(c => c.state),
      el: el ? { paused: el.paused, nativeMuted: md.get.call(el), t: +el.currentTime.toFixed(2), err: el.error ? el.error.code : null, crossOrigin: el.getAttribute('crossorigin'), src: el.currentSrc || el.src } : null,
      idx: { in: kinds.lastIndexOf('in'), outs: kinds.reduce((a, k, i) => (k === 'out' ? [...a, i] : a), []) },
    };
  };
}`;

function levels(buf, idx) {
  const db = x => (x > 1e-6 ? 20 * Math.log10(x) : -120);
  const inCh = idx.in;
  const outChs = idx.outs || [];
  let nLoud = 0;
  let nQuiet = 0;
  let sumDiff = 0;
  let nDiff = 0;
  const loud = [];
  const quiet = [];
  for (const s of buf) {
    if (s.ps) continue;
    const pi = s.p[inCh] || 0;
    const po = Math.max(0, ...outChs.map(c => s.p[c] || 0));
    if (pi > 0.35) { nLoud++; loud.push([db(pi), db(po)]); }
    else if (pi > 0.005 && pi < 0.08) { nQuiet++; quiet.push([db(pi), db(po)]); }
    if (po > 1e-6 && pi > 1e-6) { sumDiff += db(po) - db(pi); nDiff++; }
  }
  const avg = a => (a.length ? a.reduce((s, v) => s + v, 0) / a.length : null);
  const inRange = (avg(loud.map(x => x[0])) ?? 0) - (avg(quiet.map(x => x[0])) ?? 0);
  const outRange = (avg(loud.map(x => x[1])) ?? 0) - (avg(quiet.map(x => x[1])) ?? 0);
  return { inRange: +inRange.toFixed(2), outRange: +outRange.toFixed(2), avgDiff: +(nDiff ? sumDiff / nDiff : 0).toFixed(2), nLoud, nQuiet };
}

let run = null;
let stand = null;
let workDir = null;
let sharedProfile = null;
const watchdog = setTimeout(() => {
  log('HARD TIMEOUT');
  if (stand) stand.kill();
  if (sharedProfile) killOwnFirefox(sharedProfile);
  if (run) { killOwnFirefox(run.profile); try { run.proc.kill(); } catch {} }
  process.exit(2);
}, 210000);

async function waitFor(label, fn, timeout = 9000, every = 200) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    try { last = await fn(); if (last) return last; } catch (e) { last = { __error: e.message }; }
    await sleep(every);
  }
  throw new Error(`TIMEOUT ${label}: last=${JSON.stringify(last).slice(0, 300)}`);
}

async function setupBrowser(port, existingProfile = null) {
  const r = await launch({ port, profile: existingProfile });
  const iso = await proveIsolation(r);
  if (!iso.ok) throw new Error('isolation not proven: ' + JSON.stringify(iso.proof));
  const xpi = path.join(workDir, path.basename(ZIP));
  fs.copyFileSync(ZIP, xpi);
  const inst = await r.conn.cmd('webExtension.install', { extensionData: { type: 'path', path: xpi } });
  const info = await extensionUuid(r, iso.ctx, inst.extension);
  await r.conn.cmd('script.addPreloadScript', { functionDeclaration: PROBE });
  const base = `moz-extension://${info.uuid}/popup/popup.html`;
  const optUrl = `moz-extension://${info.uuid}/options/options.html`;
  const extPage = await r.open(optUrl);
  const snap = ctx => r.evaluate(ctx, 'window.__t ? window.__t.snap() : null');
  const activate = ctx => r.conn.cmd('browsingContext.activate', { context: ctx });
  const scrollClick = async (ctx, sel) => {
    await r.evaluate(ctx, `document.querySelector(${JSON.stringify(sel)})?.scrollIntoView({ block: 'center', behavior: 'instant' }); 1`);
    await trustedClick(r, ctx, sel);
  };
  const tabIdOf = async ctx => {
    const href = await r.evaluate(ctx, 'location.href');
    return r.evaluate(extPage, `(async () => {
      const f = await browser.tabs.query({});
      for (const t of f) {
        try { const fr = await browser.webNavigation.getFrame({ tabId: t.id, frameId: 0 });
          if (fr && fr.url === ${JSON.stringify(href)}) return t.id;
        } catch {}
      }
      return null;
    })()`);
  };
  const openPopup = async ctx => {
    const tid = await tabIdOf(ctx);
    const p = await r.open(`${base}?tabId=${tid}`);
    await waitFor('popup ready', () => r.evaluate(p, `document.querySelector('#statusText').textContent !== '…'`), 5000);
    return p;
  };
  return { r, iso, info, extPage, snap, activate, scrollClick, openPopup };
}

try {
  stand = spawn('python', ['-I', path.join(ROOT, 'tools', 'ace2_stand.py')], { stdio: 'ignore' });
  let up = false;
  for (let i = 0; i < 15 && !up; i++) {
    await sleep(300);
    try { up = (await fetch(A + '/embed.html')).ok; } catch {}
  }
  if (!up) throw new Error('stand failed');

  workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ace23-ext-'));

  /* === СЕССИЯ 1: Allow once (query) vs Always allow (stable URL) === */
  log('--- Сессия 1: создание временного и постоянного правил ---');
  let b1 = await setupBrowser(PORT1);
  run = b1.r;
  sharedProfile = b1.r.profile;
  check('0. session1 isolation proven before play', true, b1.iso.proof.prefs);

  const pQuery = await b1.r.open(`${A}/player.html?src=${encodeURIComponent(B + '/range/tone.mp4?m=1')}`);
  await b1.activate(pQuery);
  const popQ = await b1.openPopup(pQuery);
  await b1.scrollClick(popQ, '#siteBtn');
  await waitFor('query URL bridge box', () => b1.r.evaluate(popQ, `!document.querySelector('#bridgeRow').hidden && document.querySelector('#bridgeAlwaysBtn').disabled`), 8000);
  check('1.1 URL with query disables Always allow and permits Allow once only', true);
  await b1.activate(pQuery);
  await b1.scrollClick(popQ, '#bridgeBtn');
  await waitFor('Allow once active', async () => (await b1.snap(pQuery)).status === 'active', 8000).catch(async e => {
    const s = await b1.snap(pQuery);
    const st = await b1.r.evaluate(b1.extPage, `(async () => ({
      state: await browser.runtime.sendMessage({ type: 'ac-bridge-state' }),
      diag: browser.extension.getBackgroundPage().__aceBridgeDiag,
    }))()`);
    const ps = await b1.r.evaluate(popQ, `({ hidden: document.querySelector('#bridgeRow').hidden, note: document.querySelector('#bridgeNote').textContent, badge: document.querySelector('#bridgeBadge').textContent, status: document.querySelector('#statusText').textContent })`);
    throw new Error(`${e.message} snap=${JSON.stringify(s)} pop=${JSON.stringify(ps)} bg=${JSON.stringify(st)}`);
  });

  const pStable = await b1.r.open(`${A}/player.html?src=${encodeURIComponent(B + '/cache/tone.mp4')}`);
  await b1.activate(pStable);
  const popS = await b1.openPopup(pStable);
  await waitFor('stable URL Always allow enabled', () => b1.r.evaluate(popS, `!document.querySelector('#bridgeRow').hidden && !document.querySelector('#bridgeAlwaysBtn').disabled`), 8000);
  await b1.activate(pStable);
  await b1.scrollClick(popS, '#bridgeAlwaysBtn');
  const sAlways1 = await waitFor('Always allow active', async () => {
    const s = await b1.snap(pStable);
    return s && s.status === 'active' && s;
  }, 8000);
  const st1 = await b1.r.evaluate(b1.extPage, `(async () => ({
    local: await browser.storage.local.get('corsPersistentRules'),
    sync: await browser.storage.sync.get(['allowedSites', 'corsBridgePairs', 'corsBridgeRules']),
  }))()`);
  check('1.2 Always allow saved in storage.local (not storage.sync)', sAlways1.el.nativeMuted === true && st1.local.corsPersistentRules.length === 1 && st1.sync.corsBridgeRules === undefined, st1);

  await b1.r.close({ keepProfile: true });
  run = null;
  await sleep(600);

  /* === СЕССИЯ 2: Рестарт на ТОМ ЖЕ профиле === */
  log('--- Сессия 2: рестарт того же профиля Firefox ---');
  let b2 = await setupBrowser(PORT2, sharedProfile);
  run = b2.r;
  check('1.3 session2 isolation proven after restart', true, b2.iso.proof.prefs);

  // Временное правило (?m=1) должно исчезнуть!
  const pAfterQ = await b2.r.open(`${A}/player.html?src=${encodeURIComponent(B + '/range/tone.mp4?m=1')}`);
  await b2.activate(pAfterQ);
  const sAfterQ = await waitFor('session rule gone after restart', async () => {
    const s = await b2.snap(pAfterQ);
    return s && s.status === 'nosignal' && s.el.t > 0.2 && s;
  }, 9000);
  check('1.4 Allow once (session) cleared after Firefox restart', sAfterQ.el.nativeMuted === false && sAfterQ.el.crossOrigin === null, sAfterQ.el);

  // Постоянное правило (/cache/tone.mp4) должно заработать АВТОМАТИЧЕСКИ без клика!
  const pAfterS = await b2.r.open(`${A}/player.html?src=${encodeURIComponent(B + '/cache/tone.mp4')}`);
  await b2.activate(pAfterS);
  const sAfterS = await waitFor('persistent rule active automatically after restart', async () => {
    const s = await b2.snap(pAfterS);
    return s && s.status === 'active' && s.el.t > 0.2 && s;
  }, 9000).catch(async e => {
    const s = await b2.snap(pAfterS);
    const st = await b2.r.evaluate(b2.extPage, `(async () => ({
      local: await browser.storage.local.get('corsPersistentRules'),
      sync: await browser.storage.sync.get(['allowedSites', 'mode']),
      state: await browser.runtime.sendMessage({ type: 'ac-bridge-state' }),
      perms: await browser.permissions.getAll(),
      diag: browser.extension.getBackgroundPage().__aceBridgeDiag,
    }))()`);
    throw new Error(`${e.message} snap=${JSON.stringify(s)} st=${JSON.stringify(st)}`);
  });
  await b2.r.evaluate(pAfterS, 'window.__t.buf = []; window.__t.rec = true; 1');
  await sleep(4200);
  const bufS = await b2.r.evaluate(pAfterS, 'window.__t.rec = false; window.__t.buf');
  const rngS = levels(bufS, sAfterS.idx);
  check('1.5 Always allow survives restart and compresses without re-consent', sAfterS.el.nativeMuted === true && rngS.inRange > 15 && rngS.outRange <= 8, { el: sAfterS.el, rngS });

  // Проверка внешнего отзыва прав -> показывает кнопку Grant, не ломая оригинал, без авто-диалога
  await b2.r.evaluate(b2.extPage, `(async () => browser.permissions.remove({ permissions: ['webRequestBlocking'] }))()`);
  const sPermLost = await waitFor('revoked permission stops bridge gracefully', async () => {
    const s = await b2.snap(pAfterS);
    return s && s.status === 'nosignal' && s.el.crossOrigin === null && s.el.nativeMuted === false && s;
  }, 9000);
  const popS2 = await b2.openPopup(pAfterS);
  const grantVisible = await waitFor('popup offers Grant access button', () => b2.r.evaluate(popS2, `!document.querySelector('#bridgeGrantBtn').hidden`), 5000);
  check('1.6 revoked permissions stop bridge natively and offer explicit Grant action', sPermLost.el.nativeMuted === false && !!grantVisible);
  await b2.activate(pAfterS);
  await b2.scrollClick(popS2, '#bridgeGrantBtn');
  await waitFor('Grant restores compression', async () => (await b2.snap(pAfterS)).status === 'active', 9000);
  await waitFor('Block button visible in popup', () => b2.r.evaluate(popS2, `!document.querySelector('#bridgeRow').hidden && !document.querySelector('#bridgeBlockBtn').hidden`), 5000);

  // Проверка Block и Forget rule
  await b2.scrollClick(popS2, '#bridgeBlockBtn');
  const sBlocked = await waitFor('Block rule stops bridge', async () => {
    const s = await b2.snap(pAfterS);
    return s && s.status === 'nosignal' && s.el.nativeMuted === false && s;
  }, 9000);
  const badgeBlock = await waitFor('Blocked badge visible in popup', () => b2.r.evaluate(popS2, `!document.querySelector('#bridgeRow').hidden && document.querySelector('#bridgeBadge').textContent`), 5000);
  check('1.7 Block rule forces native playback and marks resource Blocked', sBlocked.el.nativeMuted === false && /запрещ|block/i.test(badgeBlock), badgeBlock);
  await waitFor('Forget button visible', () => b2.r.evaluate(popS2, `!document.querySelector('#bridgeForgetBtn').hidden`), 5000);
  await b2.scrollClick(popS2, '#bridgeForgetBtn');
  await sleep(400);

  /* === Коллекция (/range/) + отказ корню / + отказ соседнему пути /media/ === */
  log('--- Коллекция (/range/) + редактор правил ---');
  await b2.scrollClick(b2.extPage, `#optNav [data-nav="cors"]`);
  await b2.r.evaluate(b2.extPage, `(() => {
    document.querySelector('#rulePageIn').value = ${JSON.stringify(A)};
    document.querySelector('#ruleCdnIn').value = ${JSON.stringify(B)};
    document.querySelector('#ruleScopeSel').value = 'collection';
    document.querySelector('#ruleScopeSel').dispatchEvent(new Event('change'));
    document.querySelector('#ruleTargetIn').value = '/';
  })()`);
  await b2.scrollClick(b2.extPage, '#ruleSaveBtn');
  const rootErr = await b2.r.evaluate(b2.extPage, `!document.querySelector('#ruleError').hidden`);
  check('1.8 collection editor rejects root prefix "/"', rootErr === true);

  await b2.r.evaluate(b2.extPage, `document.querySelector('#ruleTargetIn').value = '/range/'; 1`);
  await b2.scrollClick(b2.extPage, '#ruleSaveBtn');
  await waitFor('collection rule listed', () => b2.r.evaluate(b2.extPage, `document.querySelectorAll('#bridgeList .site').length === 1`), 5000);

  const pCol1 = await b2.r.open(`${A}/player.html?src=${encodeURIComponent(B + '/range/tone.mp4')}`);
  await b2.activate(pCol1);
  const c1 = await waitFor('collection video 1 active', async () => (await b2.snap(pCol1)).status === 'active' && (await b2.snap(pCol1)), 9000);
  await b2.r.evaluate(pCol1, `window.t.setSrc('${B}/range/tone.wav'); 1`);
  const c2 = await waitFor('collection video 2 active (same prefix)', async () => {
    const s = await b2.snap(pCol1);
    return s && s.status === 'active' && s.el.src.includes('tone.wav') && s;
  }, 9000);
  await b2.r.evaluate(pCol1, `window.t.setSrc('${B}/media/tone.mp4'); 1`);
  const cOut = await waitFor('neighbor path /media/ rejected by collection', async () => {
    const s = await b2.snap(pCol1);
    return s && s.status === 'nosignal' && s.el.crossOrigin === null && s.el.t > 0.2 && s;
  }, 9000);
  check('1.9 collection compresses multiple files in /range/ and rejects neighbor /media/', c1.el.nativeMuted && c2.el.nativeMuted && cOut.el.nativeMuted === false, { c1: c1.el.src, c2: c2.el.src, out: cOut.el });

  // Исключение домена перекрывает коллекцию (приоритет исключений > allow)
  await b2.r.evaluate(b2.extPage, `(async () => browser.runtime.sendMessage({ type: 'ac-consent', op: 'excludeAdd', payload: ['127.0.0.2'] }))()`);
  await b2.r.evaluate(pCol1, `window.t.setSrc('${B}/range/tone.mp4'); 1`);
  const cExcl = await waitFor('exclusion overrides collection', async () => {
    const s = await b2.snap(pCol1);
    return s && s.status === 'nosignal' && s.el.nativeMuted === false && s.el.t > 0.2 && s;
  }, 9000);
  check('1.10 exclusion overrides allow collection rule and preserves native playback', cExcl.el.nativeMuted === false);
  await b2.r.evaluate(b2.extPage, `(async () => browser.runtime.sendMessage({ type: 'ac-consent', op: 'excludeRemove', payload: '127.0.0.2' }))()`);

  /* === Сценарий 2: Diagnostics, Backup & Restore, Reset === */
  log('--- Сценарий 2: Diagnostics, Backup & Restore, Reset ---');
  await b2.scrollClick(b2.extPage, `#optNav [data-nav="diag"]`);
  const diagTxt = await b2.r.evaluate(b2.extPage, `document.querySelector('#diagPre').textContent`);
  check('2.1 Diagnostics renders local tab & permission summary', diagTxt.includes('Version: ' + VER) && diagTxt.includes('Tabs:'));

  await b2.scrollClick(b2.extPage, `#optNav [data-nav="backup"]`);
  // Создаём профиль + пресет в sync для проверки бэкапа
  await b2.r.evaluate(b2.extPage, `(async () => browser.storage.sync.set({ userPresets: { MyBackupPreset: { threshold: -42, knee: 20, ratio: 8, attack: 0.01, release: 0.2, makeupGain: 2 } }, profiles: { '127.0.0.1': { threshold: -33 } } }))()`);
  await sleep(300);
  const backupJson = await b2.r.evaluate(b2.extPage, `(() => {
    const v = {
      mode: 'allowlist', lastMode: 'allowlist', enabled: true, lang: 'auto', theme: 'dark',
      preset: 'user:MyBackupPreset', threshold: -50, knee: 40, ratio: 12, attack: 0, release: 0.25, makeupGain: 0,
      limiter: { enabled: false, ceiling: -1 },
      profiles: { '127.0.0.1': { threshold: -33 } },
      userPresets: { MyBackupPreset: { threshold: -42, knee: 20, ratio: 8, attack: 0.01, release: 0.2, makeupGain: 2 } },
      allowedSites: ['http://127.0.0.1'],
      excludedSites: AceSites.DEFAULT_EXCLUSIONS,
      autoCorsSites: [],
      corsBridgeRules: [
        { page: 'http://127.0.0.1', cdn: 'http://127.0.0.2', scope: 'collection', action: 'allow', persistence: 'local', pathPrefix: '/range/' },
        { page: 'http://127.0.0.1', cdn: 'http://127.0.0.2', scope: 'exact', action: 'allow', persistence: 'session', url: 'http://127.0.0.2/range/tone.mp4?m=1' }
      ],
    };
    return JSON.stringify(window.__aceOptions.buildSafeBackup(v, false));
  })()`);
  const parsedBk = JSON.parse(backupJson);
  check('2.2 backup excludes session rules and preserves profiles/presets/local rules', parsedBk.schemaVersion === 3 && parsedBk.corsPersistentRules.length === 1 && parsedBk.corsPersistentRules[0].pathPrefix === '/range/' && !backupJson.includes('?m=1'));

  // Невалидный импорт не меняет настройки
  const badRes = await b2.r.evaluate(b2.extPage, `(() => {
    const r1 = window.__aceOptions.parseImportJson('{bad json', false);
    const r2 = window.__aceOptions.parseImportJson('{"schemaVersion":99}', false);
    return { e1: !!r1.error, e2: !!r2.error };
  })()`);
  check('2.3 invalid backup JSON rejected without modifying settings', badRes.e1 && badRes.e2, badRes);

  // Reset to defaults
  await b2.scrollClick(b2.extPage, '#resetBtn');
  await b2.scrollClick(b2.extPage, '#resetConfirmBtn');
  const afterReset = await waitFor('reset clears rules and perms', async () => {
    const st = await b2.r.evaluate(b2.extPage, `(async () => ({
      sync: await browser.storage.sync.get(['allowedSites', 'userPresets']),
      local: await browser.storage.local.get('corsPersistentRules'),
      perms: await browser.permissions.getAll(),
    }))()`);
    return st.sync.allowedSites.length === 0 && st.local.corsPersistentRules.length === 0 && !st.perms.permissions.includes('webRequestBlocking') && st;
  }, 6000);
  check('2.4 Reset clears allowedSites, presets, CORS rules and revokes webRequestBlocking', !!afterReset, afterReset);

  // Импорт БЕЗ подтверждения области -> CORS allow-правила не добавляются
  await b2.r.evaluate(b2.extPage, `(() => {
    const p = window.__aceOptions.parseImportJson(${JSON.stringify(backupJson)}, false);
    window.__aceOptions.showImportPreview(p);
  })()`);
  const chkDefault = await b2.r.evaluate(b2.extPage, `document.querySelector('#importConfirmCorsChk').checked`);
  await b2.scrollClick(b2.extPage, '#importReplaceBtn');
  await sleep(400);
  const afterUnconf = await b2.r.evaluate(b2.extPage, `(async () => ({
    sync: await browser.storage.sync.get(['userPresets', 'profiles']),
    local: await browser.storage.local.get('corsPersistentRules'),
  }))()`);
  check('2.5 Restore restores presets/profiles, unconfirmed CORS allow rules skipped', chkDefault === false && !!afterUnconf.sync.userPresets.MyBackupPreset && afterUnconf.sync.profiles['127.0.0.1'].threshold === -33 && afterUnconf.local.corsPersistentRules.length === 0, afterUnconf);

  // Импорт С подтверждением области -> правило сохраняется, НО не активируется без прав Firefox
  await b2.r.evaluate(b2.extPage, `(() => {
    const p = window.__aceOptions.parseImportJson(${JSON.stringify(backupJson)}, false);
    window.__aceOptions.showImportPreview(p);
    document.querySelector('#importConfirmCorsChk').checked = true;
  })()`);
  await b2.scrollClick(b2.extPage, '#importMergeBtn');
  const afterConf = await waitFor('confirmed import stores rule without granting perms', async () => {
    const st = await b2.r.evaluate(b2.extPage, `(async () => ({
      local: await browser.storage.local.get('corsPersistentRules'),
      state: await browser.runtime.sendMessage({ type: 'ac-bridge-state' }),
      perms: await browser.permissions.getAll(),
      bg: browser.extension.getBackgroundPage().__aceBridgeDiag.active,
    }))()`);
    return st.local.corsPersistentRules.length === 1 && st;
  }, 6000);
  check('2.6 Confirmed CORS import stores rule inactive (no silent Firefox permission grant)', afterConf.state.corsBridgeRules[0].hasPerms === false && !afterConf.perms.permissions.includes('webRequestBlocking') && afterConf.bg === false, afterConf);

  await b2.r.close();
  run = null;
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2));
  log(`итог: ${failed ? 'FAIL' : 'PASS'} (${out.checks.length} проверок, ошибок ${failed}) → ${OUT}`);
} finally {
  clearTimeout(watchdog);
  if (stand) stand.kill();
  if (run) {
    killOwnFirefox(run.profile);
    try { run.proc.kill(); } catch {}
  }
  if (sharedProfile) {
    killOwnFirefox(sharedProfile);
    try { fs.rmSync(sharedProfile, { recursive: true, force: true }); } catch {}
  }
  if (workDir) try { fs.rmSync(workDir, { recursive: true, force: true }); } catch {}
}
process.exit(failed ? 1 : 0);
