/* Целевая приёмка ACE 2.3.4 (Firefox 149+, mock-cubeb, БЕЗ ЗВУКА).
 *
 * Целевые проверки (ACE 2.3.4):
 *   0. Доказательство изоляции mock-cubeb до любого воспроизведения.
 *   1. Контролируемый публичный 302 + Set-Cookie + ?file= (без чувствительных сегментов):
 *      - Check redirect (read-only) -> redirect_set_cookie_only / eligible_external_redirect, Allow once видна;
 *      - Закрытие и повторное открытие попапа сохраняет диагностику и Allow once;
 *      - Клик Allow once сжимает PCM на mock-cubeb, скрывает Allow once, обновляет netDiagNote (не врёт про "Allow once available") и сохраняет состояние при переоткрытии попапа;
 *      - Forget rule возвращает нативный звук и отзывает webRequestBlocking.
 *   2. Сценарий с УЖЕ выданными правами (webRequest + webRequestBlocking + origins выданы заранее):
 *      - Повторный Allow once проходит штатно без диалога прав и включает компрессию; Forget откат.
 *   3. Ожидаемый отказ и состояние интерфейса (БЕЗ ослабления валидатора):
 *      - 3a. Чувствительный путь (302 по /0123456789abcdef0123456789abcdef/tone.mp4): Allow once НЕ предлагается ложно, UI/диагностика показывают локализованную причину (без сырого "invalidBridgeRule"), нативный звук цел;
 *      - 3b. Несовпадение origin (плеер в iframe на другом порту 127.0.0.1:P, редирект на 127.0.0.2):
 *        при Check redirect -> Allow once не предлагается (или отклоняется с локализованным объяснением bridgeErrOriginMismatch), нативный звук цел;
 *      - 3c. Прямой bridgeAdd на невалидные правила возвращает invalidBridgeRule + точный обезличенный reason, а runtime-правила остаются пустыми.
 *
 * Запуск: node tools/ace234_check.mjs
 */
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { launch, proveIsolation, extensionUuid, trustedClick, flushLog as log, killOwnFirefox } from './ace2_lib.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VER = JSON.parse(fs.readFileSync(path.join(ROOT, 'src', 'version.json'), 'utf8')).version;
const ZIP = path.join(ROOT, 'dist-release', `audio-compressor-everywhere-${VER}-firefox.zip`);
const OUT = path.join(ROOT, 'reports', 'ace234-check.json');
const PORT = 9474;
const A = 'http://127.0.0.1';
const B = 'http://127.0.0.2';

const out = { date: new Date().toISOString(), version: VER, checks: [] };
let failed = 0;
function check(name, ok, detail) {
  out.checks.push({ name, ok: !!ok, detail });
  log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail !== undefined ? ' — ' + JSON.stringify(detail).slice(0, 260) : ''}`);
  if (!ok) failed++;
}

const PROBE = `() => {
  if (window.__t) return;
  const T = window.__t = { taps: [], srcTap: new WeakMap(), ctxs: [], status: null, rec: false, buf: [], loads: 0 };
  const wire = (node, kind) => {
    const c = node.context;
    const an = c.createAnalyser();
    an.fftSize = 1024;
    node.connect(an);
    const tap = { kind, type: node.constructor.name, an, buf: new Float32Array(1024), last: 0, max: 0 };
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
  const origLoad = HTMLMediaElement.prototype.load;
  HTMLMediaElement.prototype.load = function (...a) { T.loads++; return origLoad.apply(this, a); };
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
      detailReason: T.status ? T.status.detailReason : null,
      diag: T.status ? T.status.diag : null,
      loads: T.loads,
      el: el ? {
        paused: el.paused,
        nativeMuted: md.get.call(el),
        t: +el.currentTime.toFixed(2),
        crossOrigin: el.getAttribute('crossorigin'),
        src: el.currentSrc || el.src,
      } : null,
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
  const loud = [];
  const quiet = [];
  for (const s of buf) {
    if (s.ps) continue;
    const pi = s.p[inCh] || 0;
    const po = Math.max(0, ...outChs.map(c => s.p[c] || 0));
    if (pi > 0.35) { nLoud++; loud.push([db(pi), db(po)]); }
    else if (pi > 0.005 && pi < 0.08) { nQuiet++; quiet.push([db(pi), db(po)]); }
  }
  const avg = a => (a.length ? a.reduce((s, v) => s + v, 0) / a.length : null);
  const inRange = (avg(loud.map(x => x[0])) ?? 0) - (avg(quiet.map(x => x[0])) ?? 0);
  const outRange = (avg(loud.map(x => x[1])) ?? 0) - (avg(quiet.map(x => x[1])) ?? 0);
  return { inRange: +inRange.toFixed(2), outRange: +outRange.toFixed(2), nLoud, nQuiet };
}

let run = null;
let stand = null;
let auxSrv = null;
let workDir = null;
const watchdog = setTimeout(() => {
  log('HARD TIMEOUT');
  if (auxSrv) try { auxSrv.close(); } catch {}
  if (stand) stand.kill();
  if (run) { killOwnFirefox(run.profile); try { run.proc.kill(); } catch {} }
  process.exit(2);
}, 180000);

async function waitFor(label, fn, timeout = 10000, every = 200) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    try { last = await fn(); if (last) return last; } catch (e) { last = { __error: e.message }; }
    await sleep(every);
  }
  throw new Error(`TIMEOUT ${label}: last=${JSON.stringify(last).slice(0, 350)}`);
}

try {
  stand = spawn('python', ['-I', path.join(ROOT, 'tools', 'ace2_stand.py')], { stdio: 'ignore' });
  let up = false;
  for (let i = 0; i < 15 && !up; i++) {
    await sleep(300);
    try { up = (await fetch(A + '/embed.html')).ok; } catch {}
  }
  if (!up) throw new Error('stand failed');

  // Дополнительный локальный HTTP-маршрутизатор для воспроизведения sensitive hex-пути и iframe на другом порту
  const playerHtml = fs.readFileSync(path.join(ROOT, 'test', 'ace2', 'site', 'player.html'), 'utf8');
  auxSrv = http.createServer((req, res) => {
    const u = req.url || '/';
    if (u.startsWith('/player.html')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(playerHtml);
      return;
    }
    if (u.startsWith('/holder.html')) {
      const qs = u.split('?')[1] || '';
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><body><iframe src="/player.html?${qs}" allow="autoplay"></iframe></body></html>`);
      return;
    }
    if (u.startsWith('/redir-cookie-hex/')) {
      const qs = u.includes('?') ? '?' + u.split('?')[1] : '';
      res.writeHead(302, {
        Location: `${B}/media/tone.mp4${qs}`,
        'Set-Cookie': 'edge_affinity=1; Path=/',
        'Content-Length': '0',
      });
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise(resolve => auxSrv.listen(0, '127.0.0.1', resolve));
  const AUX_PORT = auxSrv.address().port;
  const A_AUX = `http://127.0.0.1:${AUX_PORT}`;

  workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ace234-ext-'));
  const r = await launch({ port: PORT });
  run = r;
  const iso = await proveIsolation(r);
  if (!iso.ok) throw new Error('isolation not proven: ' + JSON.stringify(iso.proof));
  check('0. mock-cubeb isolation proven before play', true, iso.proof.prefs);

  const xpi = path.join(workDir, path.basename(ZIP));
  fs.copyFileSync(ZIP, xpi);
  const inst = await r.conn.cmd('webExtension.install', { extensionData: { type: 'path', path: xpi } });
  const info = await extensionUuid(r, iso.ctx, inst.extension);
  await r.conn.cmd('script.addPreloadScript', { functionDeclaration: PROBE });

  const popUrl = `moz-extension://${info.uuid}/popup/popup.html`;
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
    const p = await r.open(`${popUrl}?tabId=${tid}`);
    await waitFor('popup ready', () => r.evaluate(p, `(() => {
      const t = document.querySelector('#statusText').textContent;
      return t && t !== '…' && !t.startsWith('No data') && !t.startsWith('Нет данных');
    })()`), 6000);
    return p;
  };
  const closeCtx = async ctx => r.conn.cmd('browsingContext.close', { context: ctx }).catch(() => {});

  // Global + Automatic Compatibility + EN UI
  await r.evaluate(extPage, `(async () => { await browser.storage.sync.set({ lang: 'en' }); })()`);
  await waitFor('options loaded', () => r.evaluate(extPage, `document.querySelectorAll('#exclList .site').length > 0 && document.querySelector('#optLangSel')?.value === 'en'`), 5000);
  await scrollClick(extPage, '.mode-btn[data-mode="global"]');
  await waitFor('global mode enabled', () => r.evaluate(extPage, `browser.storage.sync.get('mode').then(v => v.mode === 'global')`), 6000);
  await scrollClick(extPage, '#autoCorsGlobalSw');
  await waitFor('autoCorsGlobal enabled', () => r.evaluate(extPage, `browser.storage.sync.get('autoCorsGlobal').then(v => v.autoCorsGlobal === true)`), 5000);

  /* === 1. Публичный 302 + Set-Cookie + ?file=pub1: Check redirect -> закрытие/переоткрытие попапа -> Allow once -> диагностика & сжатие -> Forget === */
  log('--- 1. Public 302+Set-Cookie+query: reopen popup + Allow once + PCM + Forget ---');
  const pRc = await r.open(`${A}/player.html?src=${encodeURIComponent(A + '/redir-cookie/tone.mp4?file=pub1')}`);
  await waitFor('initial nosignal', async () => {
    const s = await snap(pRc);
    return s && s.status === 'nosignal' && s.detailReason === 'redirect_cors_unconfirmed' && s.el.t > 0.2 && s;
  }, 9000);

  let popRc = await openPopup(pRc);
  await scrollClick(popRc, '#inspectNetBtn');
  await waitFor('read-only finished', () => r.evaluate(popRc, `!document.querySelector('#inspectNetBtn').disabled && !document.querySelector('#bridgeBtn').hidden`), 9000);

  // Закрываем и снова открываем попап ДО Allow once
  await closeCtx(popRc);
  popRc = await openPopup(pRc);
  const preAllowReopen = await r.evaluate(popRc, `({
    btnVisible: !document.querySelector('#bridgeRow').hidden && !document.querySelector('#bridgeBtn').hidden,
    note: document.querySelector('#netDiagNote').textContent,
  })`);
  check('1.1 reopen popup before Allow once preserves Check redirect offer', preAllowReopen.btnVisible && /Allow once available below/i.test(preAllowReopen.note), preAllowReopen);

  await activate(pRc);
  await scrollClick(popRc, '#bridgeBtn');
  const sActive = await waitFor('redirect bridge compresses audio', async () => {
    const s = await snap(pRc);
    return s && s.status === 'active' && s.el.t > 0.25 && s;
  }, 9000);

  // Обновление UI/диагностики сразу после Allow once + повторное открытие попапа ПОСЛЕ Allow once
  const postAllowUi = await waitFor('post-Allow-once UI updated', () => r.evaluate(popRc, `(() => {
    const badge = document.querySelector('#bridgeBadge').textContent;
    const btnHidden = document.querySelector('#bridgeBtn').hidden;
    const note = document.querySelector('#netDiagNote').textContent;
    return badge === 'Session' && btnHidden ? { badge, btnHidden, note } : null;
  })()`), 5000);
  await closeCtx(popRc);
  popRc = await openPopup(pRc);
  const postAllowReopen = await r.evaluate(popRc, `({
    badge: document.querySelector('#bridgeBadge').textContent,
    btnHidden: document.querySelector('#bridgeBtn').hidden,
    forgetVisible: !document.querySelector('#bridgeForgetBtn').hidden,
    note: document.querySelector('#netDiagNote').textContent,
  })`);
  await scrollClick(popRc, '#more summary');
  await r.evaluate(popRc, `(() => { window.__c1 = null; navigator.clipboard.writeText = async t => { window.__c1 = t; }; })()`);
  await scrollClick(popRc, '#copyDiagBtn');
  const diagPostAllow = JSON.parse(await waitFor('diag copied after Allow once', () => r.evaluate(popRc, `window.__c1`), 4000));
  check('1.2 Allow once updates UI & diagnostics (badge=Session, button hidden, note updated) and persists across popup reopen',
    postAllowUi.btnHidden &&
    !/Allow once available/i.test(postAllowUi.note) &&
    postAllowReopen.badge === 'Session' &&
    postAllowReopen.btnHidden === true &&
    postAllowReopen.forgetVisible === true &&
    diagPostAllow.bridgeRuleStatus === 'active_session' &&
    diagPostAllow.permissions?.bridgeOriginsGranted === true,
    { postAllowUi, postAllowReopen, bridgeRuleStatus: diagPostAllow.bridgeRuleStatus, bridgeOriginsGranted: diagPostAllow.permissions?.bridgeOriginsGranted });

  await r.evaluate(pRc, `window.__t.buf = []; window.__t.rec = true;`);
  await sleep(4300);
  await r.evaluate(pRc, `window.__t.rec = false;`);
  const lvlRc = levels(await r.evaluate(pRc, `window.__t.buf`), sActive.idx);
  check('1.3 mock-cubeb verifies real compression after Allow once',
    sActive.el.nativeMuted === true && lvlRc.inRange > 15 && lvlRc.outRange <= lvlRc.inRange - 8,
    lvlRc);

  await activate(pRc);
  await scrollClick(popRc, '#bridgeForgetBtn');
  const sForget = await waitFor('Forget restores native audio', async () => {
    const s = await snap(pRc);
    return s && s.status === 'nosignal' && s.detailReason === 'redirect_cors_unconfirmed' && s.el.crossOrigin === null && s.el.nativeMuted === false && !s.el.paused && s;
  }, 9000);
  check('1.4 Forget rule restores native playback', sForget.el.nativeMuted === false, sForget.el);
  await closeCtx(popRc);

  /* === 2. Ситуация, когда права webRequestBlocking и origins УЖЕ выданы заранее === */
  log('--- 2. Already-granted permissions scenario ---');
  // В Gecko webExtension permissions.request требует user gesture -> жмём Trusted Click по синтетической кнопке в extPage
  await r.evaluate(extPage, `(() => {
    let b = document.getElementById('__testGrant');
    if (!b) {
      b = document.createElement('button');
      b.id = '__testGrant';
      b.textContent = 'Grant';
      b.onclick = async () => {
        window.__preGranted = await browser.permissions.request({
          permissions: ['webRequest', 'webRequestBlocking'],
          origins: ['http://127.0.0.1/*', 'http://127.0.0.2/*'],
        });
      };
      document.body.prepend(b);
    }
  })()`);
  await scrollClick(extPage, '#__testGrant');
  await waitFor('pre-grant succeeded', () => r.evaluate(extPage, `window.__preGranted === true`), 5000);

  let popPre = await openPopup(pRc);
  await scrollClick(popPre, '#inspectNetBtn');
  await waitFor('inspect done with pre-granted perms', () => r.evaluate(popPre, `!document.querySelector('#inspectNetBtn').disabled && !document.querySelector('#bridgeRow').hidden && !document.querySelector('#bridgeBtn').hidden`), 9000);
  await activate(pRc);
  await scrollClick(popPre, '#bridgeBtn');
  const sPreActive = await waitFor('Allow once works when perms already granted', async () => {
    const s = await snap(pRc);
    return s && s.status === 'active' && s.el.nativeMuted === true && s;
  }, 9000);
  check('2.1 Allow once succeeds when webRequest+origins already granted', sPreActive.status === 'active' && sPreActive.el.nativeMuted === true, sPreActive.el);
  await scrollClick(popPre, '#bridgeForgetBtn');
  await waitFor('Forget after pre-granted test', async () => {
    const s = await snap(pRc);
    return s && s.el.crossOrigin === null && s.el.nativeMuted === false && s;
  }, 9000);
  await closeCtx(popPre);
  await closeCtx(pRc);

  /* === 3. Ожидаемые отказы: sensitive 32-hex path + iframe originMismatch + direct bridgeAdd === */
  log('--- 3. Expected validator rejections & UI honesty ---');
  // 3a: 32-hex промежуточный сегмент пути -> 302 Set-Cookie -> B/media/tone.mp4
  const hexSeg = '0123456789abcdef0123456789abcdef';
  const pHex = await r.open(`${A_AUX}/player.html?src=${encodeURIComponent(`${A_AUX}/redir-cookie-hex/${hexSeg}/tone.mp4?file=pub1`)}`);
  await activate(pHex);
  const sHex = await waitFor('hex redirect stays nosignal with native audio', async () => {
    const s = await snap(pHex);
    return s && s.status === 'nosignal' && s.el.t > 0.2 && s;
  }, 9000);
  const popHex = await openPopup(pHex);
  await scrollClick(popHex, '#inspectNetBtn');
  const resHex = await waitFor('hex inspect finishes', () => r.evaluate(popHex, `(() => {
    if (document.querySelector('#inspectNetBtn').disabled) return null;
    return {
      btnHidden: document.querySelector('#bridgeBtn').hidden,
      bridgeRowHidden: document.querySelector('#bridgeRow').hidden,
      note: document.querySelector('#netDiagNote').textContent,
    };
  })()`), 9000);
  await scrollClick(popHex, '#more summary');
  await r.evaluate(popHex, `(() => { window.__cHex = null; navigator.clipboard.writeText = async t => { window.__cHex = t; }; })()`);
  await scrollClick(popHex, '#copyDiagBtn');
  const diagHexRaw = await waitFor('hex diag copied', () => r.evaluate(popHex, `window.__cHex`), 4000);
  const diagHex = JSON.parse(diagHexRaw);
  const noHexLeak = !diagHexRaw.includes(hexSeg) && !/127\.0\.0\.|invalidBridgeRule/i.test(diagHexRaw) && !/invalidBridgeRule/.test(resHex.note);
  check('3.1 sensitive 32-hex path: Allow once is NOT falsely offered, localized reason shown (no raw invalidBridgeRule), native sound intact',
    sHex.el.nativeMuted === false &&
    resHex.bridgeRowHidden === true &&
    resHex.btnHidden === true &&
    /sensitive|hex|hash|token|session/i.test(resHex.note) &&
    diagHex.bridgeSkipReason === 'sensitive_path_blocked' &&
    diagHex.networkTrace?.ruleBlockReason === 'bridgeErrSensitivePath' &&
    noHexLeak,
    { resHex, diagHexSkip: diagHex.bridgeSkipReason, ruleBlock: diagHex.networkTrace?.ruleBlockReason, nativeMuted: sHex.el.nativeMuted });
  await closeCtx(popHex);
  await closeCtx(pHex);

  // 3b: Media inside iframe on A_AUX opened under top page A: originMismatch caught cleanly in live UI + Check redirect
  const pHolder = await r.open(`${A}/embed.html?k=holder`);
  await r.evaluate(pHolder, `(() => {
    const f = document.createElement('iframe');
    f.src = ${JSON.stringify(`${A_AUX}/player.html?src=${encodeURIComponent(`${A_AUX}/redir-cookie-hex/pub/tone.mp4?file=1`)}`)};
    f.allow = 'autoplay';
    document.body.appendChild(f);
  })()`);
  const popHolder = await openPopup(pHolder);
  await waitFor('iframe nosignal ready in popup', () => r.evaluate(popHolder, `!document.querySelector('#redirectDiagRow').hidden && !document.querySelector('#inspectNetBtn').hidden`), 9000);
  await scrollClick(popHolder, '#inspectNetBtn');
  const resHolder = await waitFor('iframe inspect finishes', () => r.evaluate(popHolder, `(() => {
    if (document.querySelector('#inspectNetBtn').disabled) return null;
    return {
      btnHidden: document.querySelector('#bridgeBtn').hidden,
      bridgeRowHidden: document.querySelector('#bridgeRow').hidden,
      note: document.querySelector('#netDiagNote').textContent,
    };
  })()`), 9000);
  check('3.2 embedded iframe origin mismatch: Allow once is NOT falsely offered, localized origin-mismatch reason shown (no raw invalidBridgeRule)',
    resHolder.bridgeRowHidden === true &&
    resHolder.btnHidden === true &&
    !/invalidBridgeRule/i.test(resHolder.note) &&
    /origin|mismatch|embedded frame|iframe/i.test(resHolder.note),
    resHolder);
  await closeCtx(popHolder);

  // 3c: Прямой вызов bridgeAdd для sensitive path и originMismatch возвращает invalidBridgeRule + конкретный reason
  const rejChecks = await r.evaluate(extPage, `(async () => {
    const rSens = await browser.runtime.sendMessage({
      type: 'ac-consent',
      op: 'bridgeAdd',
      payload: {
        page: ${JSON.stringify(A)},
        cdn: ${JSON.stringify(B)},
        scope: 'exact',
        action: 'allow',
        persistence: 'session',
        url: ${JSON.stringify(`${A}/get_file/${hexSeg}/clip.mp4`)},
        allowRedirect: true,
      },
    });
    const rMismatch = await browser.runtime.sendMessage({
      type: 'ac-consent',
      op: 'bridgeAdd',
      payload: {
        page: ${JSON.stringify(A)},
        cdn: ${JSON.stringify(B)},
        scope: 'exact',
        action: 'allow',
        persistence: 'session',
        url: ${JSON.stringify(`${A_AUX}/redir/clip.mp4`)},
        allowRedirect: true,
      },
    });
    const br = await browser.runtime.sendMessage({ type: 'ac-bridge-state' });
    return { rSens, rMismatch, rulesCount: (br.corsBridgeRules || []).length };
  })()`);
  check('3.3 direct bridgeAdd rejects unsafe/mismatched rules with invalidBridgeRule + specific reason and stores 0 rules',
    rejChecks.rSens?.ok === false &&
    rejChecks.rSens?.error === 'invalidBridgeRule' &&
    rejChecks.rSens?.reason === 'bridgeErrSensitivePath' &&
    rejChecks.rMismatch?.ok === false &&
    rejChecks.rMismatch?.error === 'invalidBridgeRule' &&
    rejChecks.rMismatch?.reason === 'bridgeErrOriginMismatch' &&
    rejChecks.rulesCount === 0,
    rejChecks);
  await closeCtx(pHolder);

} catch (e) {
  check('FATAL', false, String((e && e.stack) || e));
} finally {
  clearTimeout(watchdog);
  if (auxSrv) try { auxSrv.close(); } catch {}
  if (run) {
    try { await run.close(); } catch {}
    killOwnFirefox(run.profile);
  }
  if (stand) stand.kill();
  if (workDir) { try { fs.rmSync(workDir, { recursive: true, force: true }); } catch {} }
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify({ ...out, failed }, null, 2));
  log(`DONE failed=${failed} total=${out.checks.length}`);
  process.exit(failed ? 1 : 0);
}
