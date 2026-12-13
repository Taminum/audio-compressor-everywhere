/* Приёмка ACE 2.0 по ТЗ §7 — три сценария на финальной сборке, БЕЗЗВУЧНО.
 *
 * Почему звук физически невозможен (доказывается ДО первого play(), см.
 * tools/ace2_lib.mjs → proveIsolation): тестовый профиль ставит
 * media.cubeb.force_mock_context=true — Firefox работает на внутрипроцессном
 * mock-бэкенде cubeb, ОС-устройство вывода не открывается вообще; Web Audio
 * при этом реально работает. Подтверждение из экземпляра: префы (chrome-
 * привилегии), фиктивные устройства «Fake Audio Input … (PREFERRED)» в
 * enumerateDevices(), AudioContext в state 'running'. media.volume_scale=0 —
 * второй слой. Не подтвердилось — раннер останавливается, ничего не играя.
 *
 * Замеры — программные: preload-скрипт (document_start, MAIN world) ставит
 * отводы-анализаторы на реальные узлы графа ACE (захват на входе, узел перед
 * destination на выходе) и пишет пик каждые 10 мс вместе с нативным mute
 * элемента. Инварианты на каждой записи:
 *   DSP звучит  ⇒ элемент нативно заглушён (иначе двойное воспроизведение);
 *   элемент заглушен ⇒ DSP не молчит дольше 80 мс (иначе пропадание звука).
 * Это не доказывает физическое воспроизведение — только цифровую обработку.
 *
 *   node tools/ace2_run.mjs                 # отчёт reports/ace2-acceptance.json
 *   ACE2_ONLY=s1,s3 node tools/ace2_run.mjs # s1 обязателен первым: готовит вкладки
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { launch, proveIsolation, extensionUuid, trustedClick, flushLog as log, killOwnFirefox } from './ace2_lib.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VER = JSON.parse(fs.readFileSync(path.join(ROOT, 'src', 'version.json'), 'utf8')).version;
const ZIP = path.join(ROOT, 'dist-release', `audio-compressor-everywhere-${VER}-firefox.zip`);
const OUT = path.join(ROOT, 'reports', 'ace2-acceptance.json');
const PORT = 9454;
const A = 'http://127.0.0.1'; // origin стенда без порта: Firefox не матчит host-паттерны с портом
const B = 'http://127.0.0.2';
let workDir = null; // здесь живёт XPI до закрытия браузера: Firefox дочитывает файлы из него
const ONLY = (process.env.ACE2_ONLY || 's1,s2,s3').toLowerCase();

const out = { date: new Date().toISOString(), steps: [], results: {} };
const results = k => (out.results[k] = out.results[k] || {});
let failed = 0;
function check(name, ok, detail) {
  out.steps.push({ name, ok: !!ok, ...(detail !== undefined ? { detail } : {}) });
  log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail !== undefined ? ' — ' + JSON.stringify(detail).slice(0, 260) : ''}`);
  if (!ok) failed++;
  return !!ok;
}
const want = k => ONLY.split(',').includes(k);

/* ---------- preload-зонд (document_start, MAIN world) ---------- */
const PROBE = `function ace2Probe() {
  if (location.protocol !== 'http:' && location.protocol !== 'https:') return;
  const T = (window.__t = { ctx: 0, cap: 0, mo: 0, vc: 0, mes: 0, dest: 0, status: null, meter: null, taps: [], buf: [], rec: false, ctxs: [], adv: 0, lastT: null, streams: [], capStd: 0, capMoz: 0, srcTap: new WeakMap() });
  const connect = AudioNode.prototype.connect;
  const wire = (node, kind) => {
    const an = node.context.createAnalyser();
    an.fftSize = 2048;
    connect.call(node, an);
    const tap = { an, kind, type: node.constructor.name, buf: new Float32Array(an.fftSize), last: 0, max: 0, disc: false };
    T.taps.push(tap);
    T.srcTap.set(node, tap);
  };
  const AC = window.AudioContext;
  if (AC) {
    window.AudioContext = new Proxy(AC, {
      construct(target, args, nt) {
        const c = Reflect.construct(target, args, nt);
        T.ctx++;
        T.ctxs.push(c);
        return c;
      },
    });
    const p = AC.prototype;
    const cmss = p.createMediaStreamSource;
    p.createMediaStreamSource = function (...a) {
      const n = cmss.apply(this, a);
      wire(n, 'in');
      return n;
    };
    const cmes = p.createMediaElementSource;
    if (cmes) p.createMediaElementSource = function (...a) { T.mes++; return cmes.apply(this, a); };
  }
  const disconnect = AudioNode.prototype.disconnect;
  AudioNode.prototype.disconnect = function (...a) {
    const tap = T.srcTap.get(this);
    if (tap) tap.disc = true; // движок разъединил узел: отвод больше не в графе
    return disconnect.apply(this, a);
  };
  AudioNode.prototype.connect = function (dest, ...rest) {
    if (dest instanceof AudioDestinationNode) { T.dest++; wire(this, 'out'); }
    return connect.call(this, dest, ...rest);
  };
  window.MutationObserver = new Proxy(window.MutationObserver, {
    construct(t, a, nt) { T.mo++; return Reflect.construct(t, a, nt); },
  });
  const MP = HTMLMediaElement.prototype;
  // стандартный captureStream() — единственный допустимый; устаревший mozCaptureStream*
  // в Firefox отключает элементу собственный звук, поэтому считаем его отдельно
  for (const k of ['mozCaptureStream', 'mozCaptureStreamUntilEnded', 'captureStream']) {
    const f = MP[k];
    if (typeof f === 'function') {
      MP[k] = function (...a) {
        T.cap++;
        if (k === 'captureStream') T.capStd++; else T.capMoz++;
        const s = f.apply(this, a);
        T.streams.push(s);
        return s;
      };
    }
  }
  window.addEventListener('message', e => {
    const d = e.data;
    if (!d || d.__aceOut !== true) return;
    if (d.type === 'status') T.status = d;
    else if (d.type === 'meter') T.meter = d;
  });
  document.addEventListener('volumechange', () => { T.vc++; }, true);
  setInterval(() => {
    const peaks = [];
    for (const tap of T.taps) {
      tap.an.getFloatTimeDomainData(tap.buf);
      let p = 0;
      for (let i = 0; i < tap.buf.length; i++) { const x = Math.abs(tap.buf[i]); if (x > p) p = x; }
      tap.last = p;
      if (p > tap.max) tap.max = p;
      peaks.push(+p.toFixed(5));
    }
    const advEl = document.querySelector('video, audio');
    if (advEl) { const ct = advEl.currentTime; if (T.lastT !== null && ct >= T.lastT) T.adv += ct - T.lastT; T.lastT = ct; }
    if (!T.rec) return;
    const el = document.querySelector('video, audio');
    const md = el ? Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'muted') : null;
    T.buf.push({
      t: Math.round(performance.now()),
      p: peaks,
      nm: el && md ? (md.get.call(el) ? 1 : 0) : -1,
      ps: el && el.paused ? 1 : 0,
    });
  }, 10);
  T.snap = () => {
    const el = window.t && window.t.el ? window.t.el() : null;
    const md = el ? Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'muted') : null;
    const kinds = T.taps.map(x => x.kind);
    return {
      status: T.status ? T.status.reason : null,
      stats: T.status ? T.status.stats : null,
      ctx: T.ctx, cap: T.cap, mo: T.mo, vc: T.vc, mes: T.mes, dest: T.dest,
      capStd: T.capStd, capMoz: T.capMoz,
      // отводы, чей узел ещё подключён (не disconnect()): граф ACE разобран — когда их нет
      inLive: T.taps.filter(x => x.kind === 'in' && !x.disc).length,
      outLive: T.taps.filter(x => x.kind === 'out' && x.type === 'GainNode' && !x.disc).length,
      capLive: T.streams.reduce((n, s) => n + s.getTracks().filter(x => x.readyState === 'live').length, 0),
      ctxStates: T.ctxs.map(c => c.state),
      ace: !!window.__ace2,
      el: el ? {
        paused: el.paused, muted: el.muted, nativeMuted: md.get.call(el),
        ownMuted: Object.prototype.hasOwnProperty.call(el, 'muted'),
        volume: el.volume, t: +el.currentTime.toFixed(2), adv: +T.adv.toFixed(1), err: el.error ? el.error.code : null,
        captured: el.mozAudioCaptured, src: el.currentSrc || el.src, rs: el.readyState,
      } : null,
      taps: T.taps.map(x => ({ kind: x.kind, type: x.type, last: +x.last.toFixed(4), max: +x.max.toFixed(4) })),
      // живые отводы: вход последнего подключения и выходы DSP ACE (GainNode → destination)
      idx: {
        in: kinds.lastIndexOf('in'),
        outs: T.taps.map((x, i) => (x.kind === 'out' && x.type === 'GainNode' ? i : -1)).filter(i => i >= 0),
      },
    };
  };
}`;

/* ---------- разбор записи ---------- */
// DSP звучит, а элемент не заглушён = двойной звук; заглушен и DSP молчит
// дольше 80 мс во время воспроизведения = провал звука.
function auditBuffer(buf, idx) {
  const outs = (idx && idx.outs.length && idx.outs) || [];
  let double = 0;
  let mutedMax = 0;
  let mutedRun = 0;
  let clip = 0;
  let outMax = 0;
  for (const s of buf) {
    let o = 0;
    for (const i of outs) if (s.p[i] > o) o = s.p[i];
    outMax = Math.max(outMax, o);
    if (o > 0.002 && s.nm === 0) double++;
    if (o > 0.999) clip++;
    if (s.nm === 1 && !s.ps && o < 0.0002) mutedRun += 10;
    else mutedRun = 0;
    mutedMax = Math.max(mutedMax, mutedRun);
  }
  return { samples: buf.length, doubleSamples: double, mutedSilentMaxMs: mutedMax, clipSamples: clip, outPeak: +outMax.toFixed(4) };
}

const db = v => (v <= 0 ? -120 : +(20 * Math.log10(v)).toFixed(2));
const median = a => {
  if (!a.length) return NaN;
  const s = [...a].sort((x, y) => x - y);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
// Громкий/тихий участок берём по входу (истина), компрессору даём 350 мс
// после каждой смены уровня. Уровни — в дБ.
function levels(buf, idx) {
  const loud = [], quiet = [];
  let mode = null, since = 0;
  for (const s of buf) {
    if (s.ps || s.nm !== 1) continue;
    const i = s.p[idx.in];
    let o = 0;
    for (const k of idx.outs) if (s.p[k] > o) o = s.p[k];
    const m = i > 0.25 ? 'loud' : i < 0.1 ? 'quiet' : null;
    if (m !== mode) { mode = m; since = s.t; }
    if (!m || s.t - since < 350) continue;
    (m === 'loud' ? loud : quiet).push({ i, o });
  }
  const inL = db(median(loud.map(x => x.i))), inQ = db(median(quiet.map(x => x.i)));
  const outL = db(median(loud.map(x => x.o))), outQ = db(median(quiet.map(x => x.o)));
  return {
    nLoud: loud.length, nQuiet: quiet.length,
    inLoud: inL, inQuiet: inQ, outLoud: outL, outQuiet: outQ,
    inRange: +(inL - inQ).toFixed(2), outRange: +(outL - outQ).toFixed(2),
  };
}

/* ---------- драйвер ---------- */
let run = null;
let stand = null;
let ext = null; // { id, uuid, base, chrome, page }
const S = {}; // общие вкладки между сценариями

async function snap(ctx) {
  return run.evaluate(ctx, 'window.__t ? window.__t.snap() : null');
}
async function waitFor(label, fn, timeout = 6000, every = 200) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    try {
      last = await fn();
      if (last) return last;
    } catch (e) {
      last = { __error: e.message };
    }
    await sleep(every);
  }
  throw new Error(`TIMEOUT ${label}: last=${JSON.stringify(last).slice(0, 300)}`);
}
const openPage = async url => ({ ctx: await run.open(url), url });
async function childContext(parentUrl, childPrefix) {
  return waitFor('iframe ' + childPrefix, async () => {
    const p = (await run.contexts()).find(c => c.url.startsWith(parentUrl));
    const ch = p && (p.children || []).find(c => c.url.startsWith(childPrefix));
    return ch ? ch.context : null;
  }, 8000);
}
/* Целевая вкладка должна быть на переднем плане: как при настоящем попапе
 * (он перекрывает страницу, а не уводит её в фон), и чтобы таймеры страницы
 * не троттлились. */
const activate = ctx => run.conn.cmd('browsingContext.activate', { context: ctx }).catch(() => {});
async function clickPopup(pctx, target, selector) {
  await activate(pctx);
  await trustedClick(run, pctx, selector);
  await activate(target);
}
/* попап для вкладки: отдельная вкладка с popup.html?tabId=N */
async function popupFor(page) {
  const pctx = await run.open(ext.base);
  const tabId = await waitFor('tabId ' + page.url, async () => {
    const id = await run.evaluate(
      pctx,
      `(async () => { for (const x of await browser.tabs.query({})) {
         if (x.id === undefined) continue;
         try { const f = await browser.webNavigation.getFrame({ tabId: x.id, frameId: 0 });
               if (f && f.url.startsWith(${JSON.stringify(page.url)})) return x.id; } catch {}
       } return null; })()`,
    );
    return Number.isInteger(id) ? id : null;
  }, 8000);
  await run.navigate(pctx, `${ext.base}?tabId=${tabId}`);
  await sleep(1300);
  await activate(page.ctx);
  return pctx;
}
/* открыть попап для вкладки; если сайт ещё не разрешён — разрешить кнопкой */
async function ensureAllowed(page) {
  const p = await popupFor(page);
  const ps = await popupState(p);
  if (/Разрешить на этом сайте/.test(ps.btn)) await clickPopup(p, page.ctx, '#siteBtn');
  return p;
}
const popupState = pctx =>
  run.evaluate(
    pctx,
    `({ status: document.querySelector('#statusText').textContent,
        site: document.querySelector('#siteHost').textContent, btn: document.querySelector('#siteBtn').textContent,
        siteRowHidden: document.querySelector('#siteRow').hidden, frameRowHidden: document.querySelector('#frameRow').hidden,
        frameLabel: document.querySelector('#frameLabel').textContent, frameBtn: document.querySelector('#frameBtn').textContent,
        abHidden: document.querySelector('#abRow').hidden, profHidden: document.querySelector('#profRow').hidden,
        master: document.querySelector('#master').checked, noticeHidden: document.querySelector('#notice').hidden })`,
  );
async function measure(ctx, ms) {
  await run.evaluate(ctx, 'window.__t.buf = []; window.__t.rec = true; 1');
  await sleep(ms);
  return run.evaluate(ctx, 'window.__t.rec = false; window.__t.buf');
}
const untouched = s => {
  const bad = [];
  if (!s) return ['no probe'];
  if (s.ace) bad.push('engine injected');
  if (s.ctx) bad.push(`AudioContext×${s.ctx}`);
  if (s.capStd || s.capMoz) bad.push(`captureStream×${s.cap}`);
  if (s.capMoz) bad.push('deprecated mozCaptureStream used');
  if (s.mo) bad.push(`MutationObserver×${s.mo}`);
  if (s.vc) bad.push(`volumechange×${s.vc}`);
  if (s.dest) bad.push(`graph→destination×${s.dest}`);
  if (s.el) {
    if (s.el.nativeMuted || s.el.muted) bad.push('muted');
    if (s.el.ownMuted) bad.push('own muted property');
    if (s.el.captured) bad.push('audio captured');
    if (s.el.volume !== 1) bad.push('volume');
  }
  return bad;
};
// возврат к нативному пути: элемент не тронут, граф ACE разобран, контекст закрыт
const nativeOk = (s, { paused = false } = {}) => {
  const bad = [];
  if (!s || !s.el) return ['no element'];
  if (s.el.nativeMuted || s.el.muted) bad.push('still muted');
  if (s.el.ownMuted) bad.push('virtual muted property left');
  if (!paused && s.el.paused) bad.push('paused');
  if (s.el.err) bad.push('media error ' + s.el.err);
  if (s.inLive || s.outLive) bad.push('ACE graph not disposed');
  if (s.capStd > 1) bad.push(`more than one capture per element: ${s.capStd}`);
  if (s.capMoz) bad.push('deprecated mozCaptureStream used');
  if (s.ctxStates.some(x => x !== 'closed')) bad.push('AudioContext open: ' + s.ctxStates.join(','));
  if (s.taps.some(t => t.kind === 'out' && t.type === 'GainNode' && t.last > 0)) bad.push('DSP output not silent');
  return bad;
};
/* страница расширения — для служебных запросов от его имени (storage,
 * permissions, sendMessage релеям). Открывается один раз и живёт до удаления
 * дополнения. */
async function extEval(expression) {
  if (!ext.page) {
    ext.page = await run.open(ext.base);
    await sleep(400);
  }
  return run.evaluate(ext.page, expression);
}
const extPerms = async () => {
  const r = await extEval(`browser.permissions.getAll().then(p => p.origins)`);
  return Array.isArray(r) ? r : null;
};
// снять показания со всех сторон: релеи, хранилище и разрешения расширения
async function extDiag() {
  return extEval(`(async () => {
    const out = {};
    out.allowed = (await browser.storage.sync.get('allowedSites')).allowedSites;
    out.perms = (await browser.permissions.getAll()).origins;
    out.registered = (await browser.scripting.getRegisteredContentScripts()).map(s => ({ id: s.id, matches: s.matches }));
    out.relays = [];
    for (const t of await browser.tabs.query({})) {
      if (t.id === undefined) continue;
      let url = null;
      try { url = (await browser.webNavigation.getFrame({ tabId: t.id, frameId: 0 })).url; } catch {}
      if (!url || !/^https?:/.test(url)) continue;
      let ping = null;
      try { ping = await Promise.race([browser.tabs.sendMessage(t.id, { type: 'ac-ping' }), new Promise(r => setTimeout(() => r('no relay'), 1500))]); } catch (e) { ping = 'ERR ' + String((e && e.message) || e); }
      out.relays.push({ id: t.id, url: url.slice(0, 70), ping });
    }
    return out;
  })()`);
}
async function tabDiag(page) {
  const s = await snap(page.ctx);
  const extra = await run.evaluate(
    page.ctx,
    `(async () => {
      const out = { vis: document.visibilityState, hasAce: !!window.__ace2, aceAlive: window.__ace2 ? window.__ace2.alive : null, playErr: (window.t && window.t.playErr) || null };
      try {
        const ac = new AudioContext();
        const t0 = performance.now();
        out.freshCtxStart = ac.state;
        while (ac.state !== 'running' && performance.now() - t0 < 2000) await new Promise(r => setTimeout(r, 100));
        out.freshCtx = ac.state;
        await ac.close();
      } catch (e) { out.freshCtxError = String(e); }
      return out;
    })()`,
  );
  return { snap: s, extra };
}
const close = ctx => run.conn.cmd('browsingContext.close', { context: ctx }).catch(() => {});

/* ================= S1: белый список и конфликт ================= */
async function scenario1() {
  const R = results('s1_whitelist');
  log('--- S1: белый список и конфликт ---');
  const a1 = await openPage(`${A}/player.html?k=a1`);
  const b1 = await openPage(`${B}/player.html?k=b1`);
  await sleep(2600);
  const sa = await snap(a1.ctx), sb = await snap(b1.ctx);
  R.notAllowed = { A: sa, B: sb };
  check('s1.1 clean profile: no injection on A', untouched(sa).length === 0 && sa.el && sa.el.t > 0, untouched(sa));
  check('s1.2 clean profile: no injection on B', untouched(sb).length === 0 && sb.el && sb.el.t > 0, untouched(sb));

  const pa = await popupFor(a1), pb = await popupFor(b1);
  let ps = await popupState(pa);
  R.popupNotAllowed = ps;
  check(
    's1.3 popup: «Не разрешён» + кнопка «Разрешить на этом сайте»',
    ps.site === '127.0.0.1' && /Не разрешён/.test(ps.status) && /Разрешить на этом сайте/.test(ps.btn) && ps.abHidden && ps.profHidden,
    ps,
  );

  await clickPopup(pa, a1.ctx, '#siteBtn');
  const injected = await waitFor('A engine', async () => (await snap(a1.ctx)).ace, 8000).catch(() => false);
  if (!injected) {
    const d = await run.evaluate(
      pa,
      `(async () => ({
        status: document.querySelector('#statusText').textContent,
        btn: document.querySelector('#siteBtn').textContent,
        allowed: (await browser.storage.sync.get('allowedSites')).allowedSites,
        registered: (await browser.scripting.getRegisteredContentScripts()).map(s => ({ id: s.id, matches: s.matches })),
        perms: await browser.permissions.getAll().then(p => p.origins),
      }))()`,
    );
    R.allowDiag = { popup: d, chrome: await extPerms() };
    check('s1.4diag allow chain', false, R.allowDiag);
    throw new Error('движок не внедрён после «Разрешить»');
  }
  const active = await waitFor('A active', async () => { const s = await snap(a1.ctx); return s.status === 'active' && s; }, 8000).catch(async e => {
    const s = await snap(a1.ctx);
    const extra = await run.evaluate(a1.ctx, `({ ua: navigator.userAgent.slice(-20), vis: document.visibilityState, capFn: typeof HTMLMediaElement.prototype.mozCaptureStream, media: [...document.querySelectorAll('video, audio')].map(v => ({ paused: v.paused, muted: v.muted, vol: v.volume, rs: v.readyState, t: +v.currentTime.toFixed(2), err: v.error && v.error.code, captured: v.mozAudioCaptured, src: v.currentSrc })) })`);
    check('s1.4diag engine state', false, { err: e.message.slice(0, 200), snap: s, extra });
    throw new Error('not active');
  });
  R.a1Active = active;
  // статус приходит в момент старта плавного подъёма усиления — уровень выхода
  // проверяем после того, как он действительно появился
  const audible = await waitFor('A DSP audible', async () => { const s = await snap(a1.ctx); return s.status === 'active' && s.taps.some(x => x.kind === 'out' && x.type === 'GainNode' && x.last > 0.02) && s; }, 3000).catch(() => null);
  check(
    's1.4 allow A via popup click → engine injected, active: standard captureStream, element muted natively, DSP audible',
    !!audible && audible.el.nativeMuted === true && audible.el.muted === false && audible.capStd === 1 && audible.capMoz === 0,
    audible ? { status: audible.status, el: audible.el, capStd: audible.capStd, capMoz: audible.capMoz, outPeak: Math.max(0, ...audible.taps.filter(x => x.kind === 'out' && x.type === 'GainNode').map(x => x.last)) } : { last: active },
  );
  const perms = await extPerms();
  R.permsAfterAllowA = perms;
  check('s1.5 only A host permission granted', Array.isArray(perms) && perms.length === 1 && perms[0] === 'http://127.0.0.1/*', perms);

  await sleep(1500);
  const sb2 = await snap(b1.ctx);
  check('s1.6 allowing A does not touch B', untouched(sb2).length === 0, untouched(sb2));
  ps = await popupState(pb);
  check('s1.7 popup for B still «Не разрешён»', /Не разрешён/.test(ps.status) && /Разрешить на этом сайте/.test(ps.btn), ps.status);
  await close(pb);

  // чужой аудиограф (сайт с createMediaElementSource) — ACE не вмешивается
  const g1 = await openPage(`${A}/player.html?graph=1&k=g1`);
  await sleep(3200);
  const sg = await snap(g1.ctx);
  // пик графа сайта — максимум по записи зонда (сигнал чередует громкое и тихое)
  const sitePeak = Math.max(0, ...sg.taps.filter(x => x.kind === 'out').map(x => x.max));
  R.siteGraph = { snap: sg, sitePeak };
  check(
    's1.8 site Web Audio graph untouched (conflict, element not muted)',
    sg.status === 'conflict' && sg.mes === 1 && sg.cap === 0 && sg.el.nativeMuted === false && sg.el.muted === false && sg.el.ownMuted === false && sg.vc === 0 && sitePeak >= 0.3,
    { status: sg.status, cap: sg.cap, vc: sg.vc, mes: sg.mes, dest: sg.dest, sitePeak, el: sg.el },
  );
  await close(g1.ctx);

  // сторонний iframe: разрешение родителя его не разрешает
  const frameUrl = `${B}/player.html?k=fr1`;
  const e1 = await openPage(`${A}/embed.html?src=${encodeURIComponent(frameUrl)}&k=e1`);
  const fc = await childContext(e1.url, frameUrl);
  await sleep(2600);
  const sf = await snap(fc);
  R.iframeBefore = sf;
  check('s1.9 cross-site iframe stays untouched when only parent allowed', untouched(sf).length === 0 && sf.el && sf.el.t > 0, untouched(sf));
  const pe = await popupFor(e1);
  ps = await popupState(pe);
  R.popupFrames = ps;
  check('s1.10 popup offers separate allowance for embedded player', ps.frameRowHidden === false && /127\.0\.0\.2/.test(ps.frameLabel) && /Разрешить/.test(ps.frameBtn), ps);

  await clickPopup(pe, e1.ctx, '#frameBtn');
  const factive = await waitFor('iframe active', async () => { const s = await snap(fc); return s.status === 'active' && s; }, 9000);
  R.iframeActive = factive;
  check('s1.11 iframe allowed separately → processed inside iframe', factive.el.nativeMuted === true, { status: factive.status, el: factive.el });
  const perms2 = await extPerms();
  check('s1.12 host permission for B granted only by that click', perms2.length === 2 && perms2.some(o => o === 'http://127.0.0.2/*'), perms2);

  // отзыв согласия с сайта A из попапа — обработка останавливается, звук нативный
  await clickPopup(pa, a1.ctx, '#siteBtn');
  const restored = await waitFor('A1 native', async () => { const s = await snap(a1.ctx); return nativeOk(s).length === 0 && s; }, 9000);
  R.a1Restored = restored;
  check('s1.13 disable on site → native restored, context closed, capture released', restored.status === 'disallowed', { status: restored.status, el: restored.el, ctxStates: restored.ctxStates, taps: restored.taps.length });
  const permsOff = await extPerms();
  check('s1.13b disable on site revokes its host access; other allowed sites keep theirs', JSON.stringify(permsOff) === JSON.stringify(['http://127.0.0.2/*']), permsOff);
  const t0 = restored.el.t;
  await sleep(1500);
  const still = await snap(a1.ctx);
  check('s1.14 playback keeps running natively after teardown', still.el.t > t0 + 0.5 && nativeOk(still).length === 0, { t0, t1: still.el.t });
  ps = await popupState(pa);
  check('s1.15 popup after disable: «Не разрешён» again', /Не разрешён/.test(ps.status) && /Разрешить на этом сайте/.test(ps.btn), ps.status);

  // верхний сайт больше не разрешён → iframe тоже обязан остановиться
  const fr2 = await waitFor('iframe native', async () => { const s = await snap(fc); return nativeOk(s).length === 0 && s; }, 9000);
  check('s1.16 iframe stops when top site is no longer allowed', fr2.status === 'disallowed', { status: fr2.status, el: fr2.el });
  await close(e1.ctx);
  await close(pe);

  // B разрешён явно — его собственная вкладка обрабатывается
  let b1ok = true;
  try {
    await waitFor('B1 active', async () => { const x = await snap(b1.ctx); return x.status === 'active' && x; }, 10000);
  } catch (e) {
    b1ok = false;
    R.b1Diag = { err: e.message.slice(0, 400), tab: await tabDiag(b1), ext: await extDiag().catch(er => ({ err: String(er) })) };
  }
  check('s1.17 B tab is processed once B was explicitly allowed', b1ok, b1ok ? undefined : R.b1Diag);

  // удаление из списка в настройках = отзыв согласия + отзыв host-доступа
  const opt = await run.open(`moz-extension://${ext.uuid}/options/options.html`);
  await sleep(900);
  const listed = await run.evaluate(opt, `[...document.querySelectorAll('#siteList .site')].map(r => r.textContent)`);
  check('s1.18 options lists allowed sites', listed.length === 1 && /127\.0\.0\.2/.test(listed[0]), listed);
  await activate(b1.ctx);
  await activate(opt);
  await trustedClick(run, opt, '#siteList .site .mini');
  await activate(b1.ctx);
  await waitFor('B1 native', async () => nativeOk(await snap(b1.ctx)).length === 0, 9000);
  const perms3 = await extPerms();
  const sb3 = await snap(b1.ctx);
  check('s1.19 options «Удалить» → consent and host access revoked, native restored', perms3.length === 0 && nativeOk(sb3).length === 0, { perms: perms3, ctxStates: sb3.ctxStates });
  const emptyAfter = await run.evaluate(opt, `({ rows: document.querySelectorAll('#siteList .site').length, emptyHidden: document.querySelector('#siteEmpty').hidden })`);
  check('s1.20 options list empty after removal', emptyAfter.rows === 0 && emptyAfter.emptyHidden === false, emptyAfter);
  await close(opt);

  // отключение расширения во время обработки: движок обязан погаснуть сам
  await clickPopup(pa, a1.ctx, '#siteBtn');
  await waitFor('A1 active again', async () => (await snap(a1.ctx)).status === 'active', 9000);
  // вкладки расширения закроются сами вместе с ним
  ext.page = null;
  await run.conn.cmd('webExtension.uninstall', { extension: ext.id });
  const orphaned = await waitFor('A1 native after uninstall', async () => { const s = await snap(a1.ctx); return nativeOk(s).length === 0 && s; }, 12000);
  check('s1.21 extension removed while active → engine self-terminates, native restored', !!orphaned, { el: orphaned.el, ctxStates: orphaned.ctxStates });

  // повторная установка: удаление временного дополнения стирает его storage и
  // host-разрешения — согласие нужно выдать заново, само ничего не включается
  const xpi2 = path.join(workDir, 'ace2-acceptance-reinstall.xpi');
  fs.copyFileSync(ZIP, xpi2);
  const inst2 = await run.conn.cmd('webExtension.install', { extensionData: { type: 'path', path: xpi2 } });
  const info2 = await extensionUuid(run, ext.chrome, inst2.extension);
  ext.uuid = info2.uuid;
  ext.base = `moz-extension://${info2.uuid}/popup/popup.html`;
  await sleep(2500);
  const fresh = await snap(a1.ctx);
  const perms4 = await extPerms();
  check(
    's1.22 reinstall → clean state: no host permissions, consent not restored, page still native',
    info2.perms.length === 0 && perms4.length === 0 && fresh.status !== 'active' && nativeOk(fresh).length === 0 && fresh.el.adv > 20,
    { perms: perms4, status: fresh.status, el: fresh.el },
  );
  await close(pa);
  const pa2 = await popupFor(a1);
  const psR = await popupState(pa2);
  check('s1.23 reinstall: popup shows «Не разрешён» again — nothing turns on by itself', /Не разрешён/.test(psR.status) && /Разрешить на этом сайте/.test(psR.btn), psR.status);
  await close(pa2);

  // обновление с 1.x: в хранилище остались данные старой версии — после
  // перезапуска background попап один раз предлагает перезагрузить вкладки
  ext.page = null;
  await extEval(`(async () => {
    const v = await browser.storage.sync.get(null);
    await browser.storage.sync.set({ ...v, schemaVersion: 2, ace2: false });
    browser.runtime.reload();
    return 1;
  })()`).catch(() => null); // контекст страницы исчезает вместе с перезагрузкой
  await sleep(2500);
  const pa3 = await popupFor(a1);
  const psM = await popupState(pa3);
  const noticeText = await run.evaluate(pa3, `document.querySelector('#notice').textContent.trim()`);
  R.migration = { status: psM.status, noticeHidden: psM.noticeHidden, noticeText: noticeText.slice(0, 160) };
  check('s1.24 update from 1.x data → popup shows one-time reload notice', psM.noticeHidden === false && /(перезагруз|reload)/i.test(noticeText), R.migration);
  await trustedClick(run, pa3, '#noticeOk');
  await sleep(300);
  const afterOk = await run.evaluate(pa3, `(async () => ({ hidden: document.querySelector('#notice').hidden, flag: (await browser.storage.local.get('reloadNotice')).reloadNotice }))()`);
  check('s1.25 notice dismissed once → hidden, flag cleared', afterOk.hidden === true && afterOk.flag === false, afterOk);
  ext.page = null; // служебная вкладка расширения не пережила перезагрузку
  const legacyList = await extEval(`browser.storage.sync.get(['allowedSites', 'ace2']).then(v => ({ allowedSites: v.allowedSites, ace2: v.ace2 }))`);
  check('s1.26 migration never turns sites on by itself', !!legacyList && !(legacyList.allowedSites || []).length && legacyList.ace2 === true, { allowedSites: legacyList && legacyList.allowedSites, ace2: legacyList && legacyList.ace2 });
  await close(pa3);
  Object.assign(S, { a1, b1 });
}

/* ================= S2: обычный источник ================= */
async function scenario2() {
  const R = results('s2_normal');
  log('--- S2: обычный источник ---');
  // сценарий самодостаточен: своя вкладка (или от S1), своё согласие
  const a1 = S.a1 || (await openPage(`${A}/player.html?k=s2`));
  if (!S.a1) await sleep(1500);
  await activate(a1.ctx);
  const pa = await ensureAllowed(a1);
  await waitFor('S2 active', async () => { const x = await snap(a1.ctx); return x.status === 'active' && x; }, 10000);
  check('s2.0 site allowed via popup → active', true);

  // (а) пресет по умолчанию: громкое прижато, тихое поднято — диапазон уже
  await activate(a1.ctx);
  let idx = (await snap(a1.ctx)).idx;
  let buf = await measure(a1.ctx, 6500);
  const lv = levels(buf, idx);
  const audit = auditBuffer(buf, idx);
  Object.assign(R, { levelsDefault: lv, auditDefault: audit });
  check('s2.1 dynamic range reduced with default preset (in ≈20 dB → out ≤ 8 dB)', lv.nLoud > 60 && lv.nQuiet > 60 && lv.inRange >= 17 && lv.outRange <= 8, lv);
  check('s2.2 no double playback / no dropout / no clipping while active', audit.doubleSamples === 0 && audit.mutedSilentMaxMs <= 80 && audit.clipSamples === 0 && audit.outPeak > 0.05, audit);

  // (б) максимум make-up из интерфейса (+24 дБ) с лимитером — без клиппинга
  await run.evaluate(pa, `browser.storage.sync.set({ makeupGain: 24, limiter: { enabled: true, ceiling: -1 } }).then(() => 1)`);
  await sleep(700);
  await activate(a1.ctx);
  idx = (await snap(a1.ctx)).idx;
  buf = await measure(a1.ctx, 4500);
  const lvLim = levels(buf, idx);
  const auditLim = auditBuffer(buf, idx);
  Object.assign(R, { levelsLimiter: lvLim, auditLimiter: auditLim });
  check('s2.2b makeup +24 dB with limiter: no clipping (ceiling −1 dBFS), audible', auditLim.clipSamples === 0 && auditLim.outPeak > 0.3 && auditLim.outPeak <= 0.9, auditLim);

  // пользовательский mute
  await run.evaluate(a1.ctx, 'window.t.el().muted = true; 1');
  await sleep(450);
  const am = auditBuffer(await measure(a1.ctx, 700), idx);
  const sm = await snap(a1.ctx);
  check('s2.3 page mute respected: DSP silent while element reports muted', am.outPeak === 0 && sm.el.muted === true && sm.el.nativeMuted === true, { outPeak: am.outPeak, muted: sm.el.muted });
  await run.evaluate(a1.ctx, 'window.t.el().muted = false; 1');
  const backM = await waitFor('DSP audible after unmute', async () => { const s = await snap(a1.ctx); return s.taps.some(t => t.kind === 'out' && t.type === 'GainNode' && t.last > 0.02) && s; }, 3000);
  check('s2.4 page unmute → compression continues', backM.el.muted === false && backM.el.nativeMuted === true, { muted: backM.el.muted });

  // громкость страницы зеркалится в DSP
  await run.evaluate(a1.ctx, 'window.t.el().volume = 0.5; 1');
  await sleep(500);
  const lv2 = levels(await measure(a1.ctx, 3200), idx);
  check('s2.5 page volume 0.5 mirrors to output (−6 dB ±1.5)', Number.isFinite(lvLim.outLoud) && Math.abs(lv2.outLoud - (lvLim.outLoud - 6)) <= 1.5, { before: lvLim.outLoud, after: lv2.outLoud });
  await run.evaluate(a1.ctx, 'window.t.el().volume = 1; 1');
  await sleep(500);

  // A/B: обход = нативный путь
  await clickPopup(pa, a1.ctx, '#abBtn');
  const abOff = await waitFor('A/B bypass', async () => { const s = await snap(a1.ctx); return s.status === 'ab' && nativeOk(s).length === 0 && s; }, 6000).catch(async e => {
    const s = await snap(a1.ctx);
    R.abDiag = { err: e.message.slice(0, 200), nativeBad: nativeOk(s), snap: { status: s.status, capStd: s.capStd, capMoz: s.capMoz, inLive: s.inLive, outLive: s.outLive, ctxStates: s.ctxStates, el: s.el, taps: s.taps.map(x => ({ kind: x.kind, type: x.type, last: x.last, disc: x.disc })) } };
    throw e;
  });
  const abAudit = auditBuffer(await measure(a1.ctx, 500), abOff.idx);
  check('s2.6 A/B bypass = native path (not a ratio=1 graph)', abAudit.outPeak === 0, { status: abOff.status, outPeak: abAudit.outPeak });
  await clickPopup(pa, a1.ctx, '#abBtn');
  await waitFor('A/B back', async () => (await snap(a1.ctx)).status === 'active', 6000);
  check('s2.7 A/B back → active', true);

  // мастер-переключатель
  await clickPopup(pa, a1.ctx, '#master');
  const off = await waitFor('master off', async () => { const s = await snap(a1.ctx); return s.status === 'off' && nativeOk(s).length === 0 && s; }, 9000);
  check('s2.8 master off → native, context closed', !!off, { status: off.status, ctxStates: off.ctxStates });
  await sleep(1500);
  const idle = await snap(a1.ctx);
  check('s2.9 no activity while off (no new captures, output silent)', idle.cap === off.cap && idle.taps.every(t => t.kind !== 'out' || t.type !== 'GainNode' || t.last === 0), { cap: idle.cap, capOff: off.cap });
  await clickPopup(pa, a1.ctx, '#master');
  await waitFor('master on', async () => (await snap(a1.ctx)).status === 'active', 8000);
  check('s2.10 master on → active again', true);

  // пауза / возобновление: без повторной обработки одного элемента
  const before = await snap(a1.ctx);
  await run.evaluate(a1.ctx, 'window.t.el().pause(); 1');
  const pSnap = await waitFor('paused → native', async () => { const s = await snap(a1.ctx); return s.status === 'idle' && nativeOk(s, { paused: true }).length === 0 && s; }, 7000);
  check('s2.11b pause: element untouched, virtual muted property removed, context closed', nativeOk(pSnap, { paused: true }).length === 0, { ctxStates: pSnap.ctxStates, el: pSnap.el });
  check('s2.11 pause → released to native', true);
  await run.evaluate(a1.ctx, 'window.t.el().play(); 1');
  const resumed = await waitFor('resumed active', async () => { const s = await snap(a1.ctx); return s.status === 'active' && s; }, 8000);
  const live = resumed.taps.filter(t => t.kind === 'out' && t.type === 'GainNode' && t.last > 0);
  check('s2.12 resume → same single capture reused (no accumulation), exactly one live DSP path', resumed.capStd === 1 && resumed.capMoz === 0 && live.length === 1 && resumed.outLive === 1, { capStd: resumed.capStd, capMoz: resumed.capMoz, liveOutTaps: live.length, outLive: resumed.outLive });

  // смена источника safe → unsafe → safe
  await run.evaluate(a1.ctx, `window.t.el().src = '/redir/tone.mp4'; window.t.el().play(); 1`);
  await waitFor('unsafe: no signal', async () => (await snap(a1.ctx)).status === 'nosignal', 9000);
  await sleep(1500);
  const unsafe = await snap(a1.ctx);
  check('s2.13 safe → unsafe: no compression, original keeps playing, element untouched', unsafe.el.nativeMuted === false && unsafe.el.ownMuted === false && unsafe.el.t > 0.5 && unsafe.el.err === null, { status: unsafe.status, el: unsafe.el });
  await run.evaluate(a1.ctx, `window.t.el().src = '/media/tone.mp4'; window.t.el().play(); 1`);
  const safe = await waitFor('safe again active', async () => { const s = await snap(a1.ctx); return s.status === 'active' && s; }, 9000);
  check('s2.14 back to safe source → active again after fresh probe', safe.el.nativeMuted === true, { status: safe.status });

  // ресурсы освобождаются
  await clickPopup(pa, a1.ctx, '#siteBtn');
  const fin = await waitFor('final native', async () => { const s = await snap(a1.ctx); return nativeOk(s).length === 0 && s; }, 9000).catch(async e => {
    const s = await snap(a1.ctx);
    const psEnd = await popupState(pa).catch(() => null);
    const list = await extDiag().catch(er => ({ err: String(er) }));
    R.finalDiag = { err: e.message.slice(0, 300), snap: s, popup: psEnd, allowed: list.allowed, perms: list.perms };
    throw e;
  });
  await sleep(2000);
  const fin2 = await snap(a1.ctx);
  check('s2.15 resources released after teardown (context closed, no new captures, no activity)', nativeOk(fin2).length === 0 && fin2.cap === fin.cap, { ctxStates: fin2.ctxStates, taps: fin2.taps.length, cap: fin2.cap });
  // сайт остаётся неразрешённым: s3 откроет свои вкладки и разрешит что нужно сам
  await close(pa);
}

/* ================= S3: проблемный источник ================= */
async function scenario3() {
  const R = results('s3_problem');
  log('--- S3: проблемный источник ---');
  // оригинал не тронут: элемент не мьютен, играет, без volumechange
  const intact = s => {
    const bad = [];
    if (!s || !s.el) return ['no element'];
    if (s.el.nativeMuted || s.el.muted || s.el.ownMuted) bad.push('muted');
    if (s.el.paused) bad.push('paused');
    if (s.el.err) bad.push('media error ' + s.el.err);
    if (s.el.volume !== 1) bad.push('volume');
    if (s.vc !== 0) bad.push(`volumechange×${s.vc}`);
    return bad;
  };
  const allowA = async page => {
    const p = await popupFor(page);
    const ps = await popupState(p);
    if (/Разрешить на этом сайте/.test(ps.btn)) await clickPopup(p, page.ctx, '#siteBtn');
    await close(p);
  };

  const cases = [
    ['direct cross-origin MP4, no CORS', `${A}/player.html?src=${encodeURIComponent(B + '/media/tone.mp4')}&k=x1`, true],
    ['same-origin URL → 302 → cross-origin, no CORS', `${A}/player.html?src=${encodeURIComponent('/redir/tone.mp4')}&k=r1`, false],
  ];
  for (const [name, url, waitGiveUp] of cases) {
    const p = await openPage(url);
    await activate(p.ctx);
    await allowA(p);
    const s = await waitFor(name + ' verdict', async () => { const x = await snap(p.ctx); return x.status === 'nosignal' && x; }, 14000).catch(e => ({ __timeout: e.message }));
    await sleep(1500);
    const s2 = await snap(p.ctx);
    const a = s2.idx ? auditBuffer(await measure(p.ctx, 1500), s2.idx) : { outPeak: -1 };
    const inTap = s2.idx && s2.idx.in >= 0 ? s2.taps[s2.idx.in] : null;
    R[name] = { snap: s2, audit: a };
    check(
      `s3 ${name}: honest «no signal», native untouched`,
      s2.status === 'nosignal' && intact(s2).length === 0 && a.outPeak === 0 && s2.el && s2.el.t > 1 && !!inTap && inTap.max === 0,
      { status: s2.status, el: s2.el, vc: s2.vc, cap: s2.cap, capturePeak: inTap ? inTap.max : null, timeout: s.__timeout },
    );
    if (waitGiveUp) {
      // долго без сигнала: захват освобождается, вердикт остаётся, оригинал играет
      const adv0 = s2.el.adv;
      const trace = [];
      const t0 = Date.now();
      const gone = await waitFor('capture released after give-up', async () => {
        const x = await snap(p.ctx);
        if (!trace.length || Date.now() - trace[trace.length - 1].wall > 2000) trace.push({ wall: Date.now() - t0, adv: x.el.adv, inLive: x.inLive, outLive: x.outLive, status: x.status });
        return x.inLive === 0 && x.outLive === 0 && x.status === 'nosignal' && x;
      }, 42000, 500).catch(e => ({ __timeout: e.message, el: { adv: adv0 } }));
      R.giveUpTrace = trace;
      // за ~30 с настоящего времени медиа проходит меньше: часы медиа тестового
      // браузера (mock-бэкенд cubeb) идут медленнее настенных — порог с запасом
      const played = gone.el.adv - adv0;
      check(
        's3 no signal for 30 s → capture released, honest status kept, playback continues',
        !gone.__timeout && played >= 12 && intact(gone).length === 0,
        gone.__timeout ? gone : { status: gone.status, inLive: gone.inLive, outLive: gone.outLive, playedDuringProbe: +played.toFixed(1), wallMs: trace.length ? trace[trace.length - 1].wall : null },
      );
    }
    await close(p.ctx);
  }

  // iframe: верх A разрешён, фрейм B разрешён отдельно, медиа — чужие для фрейма
  const frameUrl = `${B}/player.html?src=${encodeURIComponent(A + '/media/tone.mp4')}&k=fx`;
  const e = await openPage(`${A}/embed.html?src=${encodeURIComponent(frameUrl)}&k=ex`);
  const fc = await childContext(e.url, frameUrl);
  await activate(e.ctx);
  await sleep(2200);
  const sf0 = await snap(fc);
  check('s3 embedded player: frame origin not allowed yet → untouched', untouched(sf0).length === 0 && sf0.el && sf0.el.t > 0, untouched(sf0));
  const pe = await popupFor(e);
  let ps = await popupState(pe);
  check('s3 popup offers separate allowance for the embedded player', ps.frameRowHidden === false && /127\.0\.0\.2/.test(ps.frameLabel), ps.frameLabel);
  await clickPopup(pe, e.ctx, '#frameBtn'); // отдельное разрешение на встроенный плеер
  await waitFor('iframe verdict', async () => (await snap(fc)).status === 'nosignal', 14000).catch(() => null);
  await sleep(1500);
  const sf = await snap(fc);
  const fb = sf.idx ? auditBuffer(await measure(fc, 1200), sf.idx) : { outPeak: -1 };
  check('s3 embedded player (allowed) with cross-origin media: not compressed, native intact in iframe', sf.status === 'nosignal' && fb.outPeak === 0 && intact(sf).length === 0 && sf.el.t > 0.5, { status: sf.status, el: sf.el });
  await close(e.ctx);
  await close(pe);

  // CORS-clean: прямой и через редирект — должен работать; кэш — не причина запрета
  const clean = [
    ['direct cross-origin MP4 + crossorigin=anonymous (ACAO)', `${A}/player.html?src=${encodeURIComponent(B + '/cors/tone.mp4')}&co=anonymous&k=c1`],
    ['same-origin URL → 302 (ACAO) → cross-origin + crossorigin', `${A}/player.html?src=${encodeURIComponent('/redir-cors/tone.mp4')}&co=anonymous&k=c2`],
  ];
  for (const [name, url] of clean) {
    const p = await openPage(url);
    await activate(p.ctx);
    await allowA(p);
    const s = await waitFor(name, async () => { const x = await snap(p.ctx); return x.status === 'active' && x; }, 14000).catch(e => ({ __timeout: e.message }));
    const inTap = s && s.idx && s.idx.in >= 0 ? s.taps[s.idx.in] : null;
    R[name] = s;
    check(`s3 ${name}: compressed`, !!s && s.status === 'active' && !!inTap && inTap.max > 0.2 && s.el.nativeMuted === true, s.__timeout ? s : { status: s.status, capturePeak: inTap ? inTap.max : null, el: s.el });
    // вторая загрузка того же URL — из кэша
    await run.navigate(p.ctx, url);
    const s2 = await waitFor(name + ' (cache)', async () => { const x = await snap(p.ctx); return x.status === 'active' && x; }, 14000).catch(e => ({ __timeout: e.message }));
    const res = await run.evaluate(p.ctx, `(() => { const e = performance.getEntriesByType('resource').find(r => r.name.includes('tone.mp4')); return e ? { transferSize: e.transferSize, encodedBodySize: e.encodedBodySize, deliveryType: e.deliveryType || '', responseStatus: e.responseStatus } : null; })()`);
    check(`s3 ${name}: second load (cache) still compressed`, s2.status === 'active' && s2.el.nativeMuted === true, { status: s2.status, resource: res });
    await close(p.ctx);
  }
}

async function main() {
  const watchdog = setTimeout(() => {
    log('HARD TIMEOUT — останавливаю всё');
    out.fatal = 'HARD TIMEOUT (420 c)';
    out.summary = { steps: out.steps.length, failed: failed + 1, verdict: 'FAIL' };
    try {
      fs.mkdirSync(path.dirname(OUT), { recursive: true });
      fs.writeFileSync(OUT, JSON.stringify(out, null, 2) + String.fromCharCode(10));
    } catch {}
    if (stand) stand.kill();
    if (run) {
      killOwnFirefox(run.profile);
      try { run.proc.kill(); } catch {}
    }
    process.exit(2);
  }, 420000);

  try {
    stand = spawn('python', ['-I', path.join(ROOT, 'tools', 'ace2_stand.py')], { stdio: 'ignore' });
    let up = false;
    for (let i = 0; i < 15 && !up; i++) {
      await sleep(400);
      try { up = (await fetch(A + '/embed.html')).ok; } catch {}
    }
    if (!up) throw new Error('стенд не поднялся');

    run = await launch({ port: PORT });
    out.ua = await run.evaluate((await run.contexts())[0].context, 'navigator.userAgent');

    /* --- изоляция: ДО любого воспроизведения --- */
    const iso = await proveIsolation(run);
    out.isolation = iso;
    if (!check('isolation.proven-before-play', iso.ok, iso.proof)) throw new Error('изоляция не доказана — воспроизведение запрещено');
    ext = { chrome: iso.ctx, id: null };

    const sha = createHash('sha256').update(fs.readFileSync(ZIP)).digest('hex');
    // Firefox читает ресурсы временного дополнения из архива на лету (в т.ч. из
    // content-процессов) — удалять файл раньше закрытия браузера нельзя
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ace2-run-'));
    const xpi = path.join(workDir, 'ace2-acceptance.xpi');
    fs.copyFileSync(ZIP, xpi);
    const inst = await run.conn.cmd('webExtension.install', { extensionData: { type: 'path', path: xpi } });
    ext.id = inst.extension;
    const info = await extensionUuid(run, ext.chrome, ext.id);
    out.build = { zip: path.basename(ZIP), sha256: sha, version: info.version, hostPermissionsAtInstall: info.perms, optional: info.optional };
    check('install.final-zip', !!info.uuid && info.version === VER && info.perms.length === 0, out.build);
    ext.uuid = info.uuid;
    ext.base = `moz-extension://${info.uuid}/popup/popup.html`;

    await run.conn.cmd('script.addPreloadScript', { functionDeclaration: PROBE });

    // сценарии самодостаточны: падение одного не отменяет остальные
    for (const [k, fn] of [['s1', scenario1], ['s2', scenario2], ['s3', scenario3]]) {
      if (!want(k)) continue;
      try {
        await fn();
      } catch (e) {
        check(`${k} aborted`, false, String((e && e.message) || e).slice(0, 400));
      }
    }
  } catch (e) {
    out.fatal = String((e && e.message) || e);
    check('fatal', false, out.fatal);
  } finally {
    clearTimeout(watchdog);
    out.summary = { steps: out.steps.length, failed, verdict: failed ? 'FAIL' : 'PASS' };
    if (run) await run.close();
    if (stand) stand.kill();
    if (workDir) {
      try {
        fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 400 });
      } catch {}
    }
    fs.mkdirSync(path.dirname(OUT), { recursive: true });
    fs.writeFileSync(OUT, JSON.stringify(out, null, 2) + '\n');
    log(`итог: ${out.summary.verdict} (${out.summary.steps} проверок, ошибок ${failed}) → ${path.relative(ROOT, OUT)}`);
    process.exit(failed ? 1 : 0);
  }
}

main();
