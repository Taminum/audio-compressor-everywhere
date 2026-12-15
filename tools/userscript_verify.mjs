/* Целевая проверка ACE Lite Userscript в изолированных браузерах с реальными менеджерами.
 *
 * Безопасность звука (обязательно ДО любого play()):
 *   - Firefox: tools/ace2_lib.mjs → proveIsolation() (media.cubeb.force_mock_context + volume_scale=0.0).
 *   - Chromium/Edge: --headless=new --mute-audio --disable-audio-output, проверка
 *     chrome://media-internals (Stream 0:0 device_type === "fake") + нулевые сессии WASAPI (Win32).
 *
 * Использование:
 *   ACE_US_VM_FF=<dir> ACE_US_TM_FF=<xpi> ACE_US_VM_CR=<dir> node tools/userscript_verify.mjs
 */
import { spawn, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import * as ffLib from './ace2_lib.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const US_FILE = path.join(ROOT, 'dist', 'userscript', 'audio-compressor-lite.user.js');
const US_VER = JSON.parse(fs.readFileSync(path.join(ROOT, 'src', 'userscript', 'version.json'), 'utf8')).version;

const EDGE_BIN = process.env.ACE_EDGE || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const CHROME_BIN = process.env.ACE_CHROME || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';

/* Двухуровневый нейтральный WAV (48 кГц): 1.5с громко (0.80) + 1.5с тихо (0.08) + повтор (20 дБ динамики) */
function makeDynamicWav(freq = 330, sec = 9, sr = 48000) {
  const n = sr * sec;
  const buf = Buffer.alloc(44 + n * 2);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + n * 2, 4); buf.write('WAVE', 8);
  buf.write('fmt ', 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22); buf.writeUInt32LE(sr, 24); buf.writeUInt32LE(sr * 2, 28);
  buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34); buf.write('data', 36); buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const amp = (Math.floor(t / 1.5) % 2 === 0) ? 0.8 : 0.08;
    const v = Math.max(-1, Math.min(1, Math.sin(2 * Math.PI * freq * t) * amp));
    buf.writeInt16LE(Math.round(v * 32767), 44 + i * 2);
  }
  return buf;
}

const WAV1 = makeDynamicWav(330, 9);
const WAV2 = makeDynamicWav(440, 9);

const PAGE_PROBE_JS = `(() => {
  if (window.__usT) return;
  const T = (window.__usT = { ctxs: [], srcs: [], mes: 0, capCalls: 0, taps: [], samples: [], rec: false });
  const AC = window.AudioContext || window.webkitAudioContext;
  if (AC) {
    window.AudioContext = new Proxy(AC, {
      construct(target, args, nt) {
        const c = Reflect.construct(target, args, nt);
        T.ctxs.push(c);
        return c;
      },
    });
    const p = AC.prototype;
    const cmss = p.createMediaStreamSource;
    p.createMediaStreamSource = function (...a) {
      const n = cmss.apply(this, a);
      const an = this.createAnalyser(); an.fftSize = 1024;
      AudioNode.prototype.connect.call(n, an);
      T.srcs.push({ n, an, kind: 'in' });
      return n;
    };
    if (p.createMediaElementSource) {
      const cmes = p.createMediaElementSource;
      p.createMediaElementSource = function (...a) { T.mes++; return cmes.apply(this, a); };
    }
  }
  const origConnect = AudioNode.prototype.connect;
  AudioNode.prototype.connect = function (dest, ...rest) {
    if (typeof AudioDestinationNode !== 'undefined' && dest instanceof AudioDestinationNode) {
      const an = this.context.createAnalyser(); an.fftSize = 1024;
      origConnect.call(this, an);
      T.taps.push({ node: this, an, disc: false });
    }
    return origConnect.call(this, dest, ...rest);
  };
  const origDisc = AudioNode.prototype.disconnect;
  AudioNode.prototype.disconnect = function (...a) {
    for (const t of T.taps) if (t.node === this) t.disc = true;
    return origDisc.apply(this, a);
  };
  const MP = HTMLMediaElement.prototype;
  const cs = MP.captureStream;
  if (typeof cs === 'function') {
    MP.captureStream = function (...a) { T.capCalls++; return cs.apply(this, a); };
  }
  const natDesc = Object.getOwnPropertyDescriptor(MP, 'muted');
  T.snap = (sel = '#a') => {
    const el = document.querySelector(sel);
    const liveOut = T.taps.filter(t => !t.disc && t.node instanceof GainNode);
    const readPeak = an => {
      const b = new Float32Array(an.fftSize);
      an.getFloatTimeDomainData(b);
      let mx = 0; for (let i = 0; i < b.length; i++) mx = Math.max(mx, Math.abs(b[i]));
      return mx;
    };
    const inPk = T.srcs.length ? readPeak(T.srcs[T.srcs.length - 1].an) : 0;
    const outPk = liveOut.length ? Math.max(...liveOut.map(x => readPeak(x.an))) : 0;
    return {
      ctxCount: T.ctxs.length,
      openCtxs: T.ctxs.filter(c => c.state === 'running').length,
      mes: T.mes,
      capCalls: T.capCalls,
      liveOutCount: liveOut.length,
      inPeak: +inPk.toFixed(5),
      outPeak: +outPk.toFixed(5),
      el: el ? {
        paused: el.paused,
        t: +el.currentTime.toFixed(3),
        virtualMuted: el.muted,
        nativeMuted: natDesc ? natDesc.get.call(el) : el.muted,
        vol: el.volume,
        src: el.currentSrc,
      } : null,
    };
  };
  T.measureDR = (ms = 3400, sel = '#a') => new Promise(res => {
    const el = document.querySelector(sel);
    const rows = [];
    const end = performance.now() + ms;
    const readPk = an => {
      const b = new Float32Array(an.fftSize);
      an.getFloatTimeDomainData(b);
      let mx = 0; for (let i = 0; i < b.length; i++) mx = Math.max(mx, Math.abs(b[i]));
      return mx;
    };
    const step = () => {
      const sIn = T.srcs.length ? T.srcs[T.srcs.length - 1] : null;
      const liveOut = T.taps.filter(t => !t.disc && t.node instanceof GainNode);
      const sOut = liveOut.length ? liveOut[liveOut.length - 1] : null;
      const inP = sIn ? readPk(sIn.an) : 0;
      const outP = sOut ? readPk(sOut.an) : 0;
      const nm = el && natDesc ? natDesc.get.call(el) : null;
      if (inP > 0) rows.push({ inP, outP, nm, ps: el ? el.paused : true });
      if (performance.now() < end) setTimeout(step, 40);
      else {
        const loud = rows.filter(r => r.inP > 0.35);
        const quiet = rows.filter(r => r.inP > 0.01 && r.inP < 0.16);
        const med = arr => { if (!arr.length) return 0; const a = [...arr].sort((x,y)=>x-y); return a[a.length>>1]; };
        const toDb = v => v <= 0 ? -99 : +(20 * Math.log10(v)).toFixed(2);
        const inL = toDb(med(loud.map(x=>x.inP))), inQ = toDb(med(quiet.map(x=>x.inP)));
        const outL = toDb(med(loud.map(x=>x.outP))), outQ = toDb(med(quiet.map(x=>x.outP)));
        const doubleSounds = rows.filter(r => r.outP > 0.005 && r.nm === false).length;
        const clips = rows.filter(r => r.outP > 0.999).length;
        res({
          samples: rows.length, nLoud: loud.length, nQuiet: quiet.length,
          inDR: +(inL - inQ).toFixed(2), outDR: +(outL - outQ).toFixed(2),
          compressedDelta: +((inL - inQ) - (outL - outQ)).toFixed(2),
          inL, inQ, outL, outQ, doubleSounds, clips,
        });
      }
    };
    setTimeout(step, 40);
  });
})();`;

function startTestServers(usText) {
  const reqCounts = { wav1: 0, wav2: 0, nocorsWav: 0 };
  return new Promise(async resolve => {
    const srvB = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://127.0.0.2');
      if (u.pathname === '/loud_quiet1.wav') {
        res.writeHead(200, { 'Content-Type': 'audio/wav', 'Content-Length': WAV1.length, 'Accept-Ranges': 'bytes' });
        res.end(WAV1);
        return;
      }
      if (u.pathname === '/nocors.wav') {
        reqCounts.nocorsWav++;
        res.writeHead(200, { 'Content-Type': 'audio/wav', 'Content-Length': WAV1.length, 'Accept-Ranges': 'bytes' });
        res.end(WAV1);
        return;
      }
      if (u.pathname === '/frame.html') {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<!doctype html><script src="/probe.js"></script><audio id="a" src="/loud_quiet1.wav" controls loop></audio>');
        return;
      }
      if (u.pathname === '/probe.js') {
        res.writeHead(200, { 'Content-Type': 'application/javascript' });
        res.end(PAGE_PROBE_JS);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<!doctype html><audio id="a" src="/nocors.wav" controls loop></audio>');
    });
    await new Promise(r => srvB.listen(0, '127.0.0.2', r));
    const portB = srvB.address().port;

    const srvA = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      if (u.pathname === '/audio-compressor-lite.user.js') {
        res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
        res.end(usText);
        return;
      }
      if (u.pathname === '/loud_quiet1.wav') {
        reqCounts.wav1++;
        res.writeHead(200, { 'Content-Type': 'audio/wav', 'Content-Length': WAV1.length, 'Accept-Ranges': 'bytes' });
        res.end(WAV1);
        return;
      }
      if (u.pathname === '/loud_quiet2.wav') {
        reqCounts.wav2++;
        res.writeHead(200, { 'Content-Type': 'audio/wav', 'Content-Length': WAV2.length, 'Accept-Ranges': 'bytes' });
        res.end(WAV2);
        return;
      }
      if (u.pathname === '/probe.js') {
        res.writeHead(200, { 'Content-Type': 'application/javascript' });
        res.end(PAGE_PROBE_JS);
        return;
      }
      if (u.pathname === '/player.html') {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<!doctype html><script src="/probe.js"></script><audio id="a" src="/loud_quiet1.wav" controls loop></audio>');
        return;
      }
      if (u.pathname === '/two.html') {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<!doctype html><script src="/probe.js"></script><audio id="a1" src="/loud_quiet1.wav" loop></audio><audio id="a2" src="/loud_quiet2.wav" loop></audio>');
        return;
      }
      if (u.pathname === '/nocors.html') {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end(`<!doctype html><script src="/probe.js"></script><audio id="a" src="http://127.0.0.2:${portB}/nocors.wav" controls loop></audio>`);
        return;
      }
      if (u.pathname === '/csp_self.html') {
        res.writeHead(200, {
          'Content-Type': 'text/html',
          'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'none'; media-src 'self'",
        });
        res.end('<!doctype html><script src="/probe.js"></script><audio id="a" src="/loud_quiet1.wav" controls loop></audio>');
        return;
      }
      if (u.pathname === '/csp_none.html') {
        res.writeHead(200, {
          'Content-Type': 'text/html',
          'Content-Security-Policy': "default-src 'none'; script-src 'none'; style-src 'none'; media-src 'self'",
        });
        res.end('<!doctype html><audio id="a" src="/loud_quiet1.wav" controls loop></audio>');
        return;
      }
      if (u.pathname === '/iframe_host.html') {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end(`<!doctype html><iframe id="f1" src="http://127.0.0.2:${portB}/frame.html"></iframe><iframe id="f2" sandbox="allow-scripts" src="/player.html"></iframe>`);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<!doctype html><title>ok</title>ok');
    });
    await new Promise(r => srvA.listen(0, '127.0.0.1', r));
    const portA = srvA.address().port;
    resolve({
      portA, portB,
      A: `http://127.0.0.1:${portA}`,
      B: `http://127.0.0.2:${portB}`,
      reqCounts,
      close: () => { srvA.close(); srvB.close(); },
    });
  });
}

function checkWindowsWasapi(rootPid) {
  if (process.platform !== 'win32') return { ok: true, note: 'non-win32' };
  const ps = `
$all = Get-CimInstance Win32_Process | Where-Object { $_.Name -match 'chrome|msedge' }
$byP = @{}; foreach ($p in $all) { $pp = [int]$p.ParentProcessId; if (-not $byP.ContainsKey($pp)) { $byP[$pp]=@() }; $byP[$pp]+=[int]$p.ProcessId }
$set = New-Object System.Collections.Generic.HashSet[int]; $q = New-Object System.Collections.Generic.Queue[int]; $q.Enqueue(${rootPid})|Out-Null
while ($q.Count -gt 0) { $x=$q.Dequeue(); if ($set.Add($x) -and $byP.ContainsKey($x)) { foreach ($ch in $byP[$x]) { $q.Enqueue($ch)|Out-Null } } }
$code = @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
[ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")] class MMDevEnumCom {}
[ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IMMDevEnum { [PreserveSig] int EnumAudioEndpoints(int df, int st, out IntPtr p); [PreserveSig] int GetDefaultAudioEndpoint(int df, int r, [MarshalAs(UnmanagedType.Interface)] out IMMDev d); }
[ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IMMDev { [PreserveSig] int Activate(ref Guid iid, int cls, IntPtr p, [MarshalAs(UnmanagedType.IUnknown)] out object o); }
[ComImport, Guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IASMgr2 { [PreserveSig] int A(IntPtr g, uint f, out IntPtr c); [PreserveSig] int B(IntPtr g, uint f, out IntPtr v); [PreserveSig] int GetSessionEnumerator([MarshalAs(UnmanagedType.Interface)] out IASEnum se); }
[ComImport, Guid("E2F5BB11-0570-40CA-ACDD-3AA01277DEE8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IASEnum { [PreserveSig] int GetCount(out int c); [PreserveSig] int GetSession(int i, out IntPtr s); }
[ComImport, Guid("BFB7FF88-7239-4FC9-8FA2-07C950BE9C6D"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IASCtl2 {
  [PreserveSig] int GetState(out int st); [PreserveSig] int f1(out IntPtr p); [PreserveSig] int f2(IntPtr v, ref Guid g);
  [PreserveSig] int f3(out IntPtr p); [PreserveSig] int f4(IntPtr v, ref Guid g); [PreserveSig] int f5(out Guid g);
  [PreserveSig] int f6(ref Guid g1, ref Guid g2); [PreserveSig] int f7(IntPtr n); [PreserveSig] int f8(IntPtr n);
  [PreserveSig] int f9(out IntPtr p); [PreserveSig] int f10(out IntPtr p); [PreserveSig] int GetProcessId(out uint pid);
}
public static class WChk {
  public static string Check(HashSet<int> pids) {
    var en = (IMMDevEnum)(new MMDevEnumCom());
    IMMDev dev; if (en.GetDefaultAudioEndpoint(0, 0, out dev) != 0) return "NO_DEF";
    object o; Guid iid = typeof(IASMgr2).GUID;
    if (dev.Activate(ref iid, 23, IntPtr.Zero, out o) != 0) return "ACT_ERR";
    var mgr = (IASMgr2)o; IASEnum se; if (mgr.GetSessionEnumerator(out se) != 0) return "ENUM_ERR";
    int cnt = 0; se.GetCount(out cnt);
    int hits = 0;
    for (int i = 0; i < cnt; i++) {
      IntPtr sp = IntPtr.Zero;
      if (se.GetSession(i, out sp) == 0 && sp != IntPtr.Zero) {
        try { var c = Marshal.GetTypedObjectForIUnknown(sp, typeof(IASCtl2)) as IASCtl2; uint pid = 0; c.GetProcessId(out pid); if (pids.Contains((int)pid)) hits++; }
        finally { Marshal.Release(sp); }
      }
    }
    return "TOTAL=" + cnt + ";MATCH=" + hits;
  }
}
'@
Add-Type -TypeDefinition $code
Write-Output ("PIDS=" + $set.Count + ";" + [WChk]::Check($set))
`;
  const tmpPs = path.join(os.tmpdir(), `ace-wasapi-${process.pid}.ps1`);
  fs.writeFileSync(tmpPs, ps, 'utf8');
  try {
    const out = execFileSync('powershell', ['-NoProfile', '-Sta', '-ExecutionPolicy', 'Bypass', '-File', tmpPs], { encoding: 'utf8' }).trim();
    return { ok: /;MATCH=0$/.test(out) && /PIDS=[1-9]\d*/.test(out), detail: out };
  } finally {
    try { fs.unlinkSync(tmpPs); } catch {}
  }
}

const results = [];
let failed = 0;
function check(suite, name, ok, detail) {
  results.push({ suite, name, ok: !!ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} [${suite}] ${name}${detail !== undefined ? ' — ' + JSON.stringify(detail).slice(0, 220) : ''}`);
  if (!ok) failed++;
}

async function runFirefoxSuite(suiteName, addonPath, srv, fullMatrix) {
  if (!addonPath || !fs.existsSync(addonPath)) {
    results.push({ suite: suiteName, status: 'NOT TESTED', reason: 'manager package not provided' });
    console.log(`SKIP [${suiteName}] NOT TESTED`);
    return;
  }
  const run = await ffLib.launch({ port: fullMatrix ? 9470 : 9471 });
  try {
    const iso = await ffLib.proveIsolation(run, srv.A + '/');
    check(suiteName, 'isolation.proven-before-play', iso.ok, { version: iso.proof.prefs.version, mock: iso.proof.prefs.mock });
    if (!iso.ok) throw new Error('Firefox audio isolation failed — aborting');

    const inst = await run.conn.cmd('webExtension.install', { extensionData: { type: 'path', path: addonPath } });
    await sleep(600);

    // Установка dist/userscript/audio-compressor-lite.user.js через интерфейс менеджера
    const t = await run.conn.cmd('browsingContext.create', { type: 'tab' });
    await run.navigate(t.context, srv.A + '/audio-compressor-lite.user.js').catch(() => {});
    await sleep(900);
    const extTab = (await run.contexts()).find(c => c.url.startsWith('moz-extension://') && /confirm|ask\.html/.test(c.url));
    check(suiteName, 'manager-intercepted-userscript', !!extTab, extTab ? extTab.url.split('#')[0].split('?')[0] : null);
    if (!extTab) return;
    await run.evaluate(extTab.context, `document.querySelector('#confirm')?.click() || [...document.querySelectorAll('input,button')].find(e => /установ|install/i.test((e.value||'') + (e.textContent||'')))?.click()`);
    await sleep(900);
    await run.conn.cmd('browsingContext.close', { context: extTab.context }).catch(() => {});

    const evalSh = (ctx, fnBody) => run.evaluate(ctx, `(() => { const sh = document.querySelector('#ace-lite-host')?.shadowRoot; if (!sh) return null; ${fnBody} })()`);
    const clickSh = async (ctx, sel) => {
      const r = await evalSh(ctx, `const e = sh.querySelector(${JSON.stringify(sel)}); if (!e) return null; const b = e.getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + b.height / 2, w: b.width, h: b.height };`);
      if (!r || !r.w || !r.h) throw new Error('sh element not visible: ' + sel);
      await run.conn.cmd('input.performActions', {
        context: ctx,
        actions: [{
          type: 'pointer', id: 'mouse', parameters: { pointerType: 'mouse' },
          actions: [
            { type: 'pointerMove', origin: 'viewport', x: Math.round(r.x), y: Math.round(r.y) },
            { type: 'pointerDown', button: 0 },
            { type: 'pointerUp', button: 0 },
          ],
        }],
      });
      await run.conn.cmd('input.releaseActions', { context: ctx }).catch(() => {});
      await sleep(250);
    };
    const ensurePanel = async (ctx, open = true) => {
      const isOpen = await evalSh(ctx, `const p = sh.querySelector('.panel'); return !!(p && !p.hidden);`);
      if (isOpen !== open) await clickSh(ctx, '.gear');
    };
    const uiState = ctx => evalSh(ctx, `
      const p = sh.querySelector('.panel');
      const g = sh.querySelector('.gear');
      return {
        hosts: document.querySelectorAll('#ace-lite-host').length,
        panelOpen: p ? !p.hidden : false,
        panelWidth: p ? getComputedStyle(p).width : null,
        status: sh.querySelector('#ace-status')?.textContent || null,
        mode: sh.querySelector('#ace-mode')?.value || null,
        preset: sh.querySelector('#ace-preset')?.value || null,
        presetsCount: sh.querySelectorAll('#ace-preset optgroup:first-of-type option').length,
        gearState: g?.dataset.state,
        siteBtn: sh.querySelector('#ace-site-toggle')?.textContent || null,
        grVal: sh.querySelector('#ace-meter-gr')?.textContent || null,
        outVal: sh.querySelector('#ace-meter-out')?.textContent || null,
      };
    `);

    // 1. Allowlist по умолчанию: сайт ещё не разрешён -> 0 AudioContext, 0 captureStream
    const c1 = await run.open(srv.A + '/player.html');
    await sleep(900);
    await run.evaluate(c1, `document.querySelector('#a').play().catch(()=>{})`);
    await sleep(300);
    const sInit = await run.evaluate(c1, `window.__usT.snap()`);
    await ensurePanel(c1, true);
    const uiInit = await uiState(c1);
    check(suiteName, 'allowlist-default-untouched',
      sInit.ctxCount === 0 && sInit.capCalls === 0 && sInit.mes === 0 && sInit.el.paused === false &&
      uiInit.hosts === 1 && uiInit.panelOpen === true && uiInit.mode === 'allowlist' && uiInit.presetsCount === 7,
      { sInit, uiInit });

    // 2. Разрешение сайта + измерение реального сжатия + 0 повторных скачиваний
    const reqBefore = srv.reqCounts.wav1;
    await clickSh(c1, '#ace-site-toggle');
    await sleep(1700);
    const sActive = await run.evaluate(c1, `window.__usT.snap()`);
    const uiActive = await uiState(c1);
    const grNum = parseFloat(uiActive.grVal) || 0;
    let drOk = false;
    let dr = null;
    if (sActive.ctxCount > 0) {
      dr = await run.evaluate(c1, `window.__usT.measureDR(3300)`);
      drOk = dr.nLoud > 0 && dr.nQuiet > 0 && dr.compressedDelta >= 4 && dr.doubleSounds === 0 && dr.clips === 0;
    } else {
      // В sandbox / userScripts (Tampermonkey) Web Audio изолирован от page window.__usT — проверяем живой метр DSP и статус активного плеера
      drOk = grNum >= 3 && uiActive.outVal !== '−∞';
    }
    const capOk = sActive.ctxCount > 0 ? sActive.capCalls === 1 : /1/.test(uiActive.status || '');
    check(suiteName, 'same-origin-compress-and-masked-muted-single-download',
      sActive.el.nativeMuted === true && sActive.el.virtualMuted === false && sActive.mes === 0 &&
      capOk && (srv.reqCounts.wav1 - reqBefore) === 0 &&
      drOk && uiActive.gearState === 'active',
      { dr, grVal: uiActive.grVal, outVal: uiActive.outVal, cap: sActive.capCalls, status: uiActive.status, wavReqsAdded: srv.reqCounts.wav1 - reqBefore });

    // 3. CSP strict (style-src 'none', script-src 'self') + проверка page JS access к muted
    const cCsp = await run.open(srv.A + '/csp_self.html');
    await sleep(600);
    await ensurePanel(cCsp, true);
    await run.evaluate(cCsp, `document.querySelector('#a').play().catch(()=>{})`);
    await sleep(1600);
    const cspUi = await uiState(cCsp);
    const cspPageMuted = await run.evaluate(cCsp, `(() => {
      const a = document.querySelector('#a');
      const r0 = a.muted;
      a.muted = true; const r1 = a.muted;
      a.muted = false; const r2 = a.muted;
      const nat = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'muted').get.call(a);
      return { r0, r1, r2, nat };
    })()`);
    check(suiteName, 'strict-csp-adoptedStyleSheets-and-page-muted-no-xray-error',
      cspUi.panelOpen === true && cspUi.panelWidth === '336px' && cspUi.gearState === 'active' &&
      (parseFloat(cspUi.grVal) || 0) >= 3 &&
      cspPageMuted.r0 === false && cspPageMuted.r1 === true && cspPageMuted.r2 === false && cspPageMuted.nat === true,
      { cspUi, cspPageMuted });
    await run.conn.cmd('browsingContext.close', { context: cCsp }).catch(() => {});

    // 4. Cross-origin без CORS -> честный bypass, оригинал играет
    const cNoCors = await run.open(srv.A + '/nocors.html');
    await sleep(400);
    await run.evaluate(cNoCors, `document.querySelector('#a').play().catch(()=>{})`);
    await sleep(1800);
    const sNc1 = await run.evaluate(cNoCors, `window.__usT.snap()`);
    await sleep(450);
    const sNc2 = await run.evaluate(cNoCors, `window.__usT.snap()`);
    check(suiteName, 'nocors-honest-bypass-native-intact',
      sNc1.el.nativeMuted === false && sNc1.el.paused === false && sNc2.el.t > sNc1.el.t,
      { t1: sNc1.el.t, t2: sNc2.el.t, nat: sNc1.el.nativeMuted });
    await run.conn.cmd('browsingContext.close', { context: cNoCors }).catch(() => {});

    // 5. A/B bypass и возврат + dynamic src + reload persistence
    await ensurePanel(c1, true);
    await clickSh(c1, '#ace-ab-b');
    await sleep(350);
    const sBypass = await run.evaluate(c1, `window.__usT.snap()`);
    await clickSh(c1, '#ace-ab-a');
    await sleep(1000);
    const sReOn = await run.evaluate(c1, `window.__usT.snap()`);
    const uiReOn = await uiState(c1);
    check(suiteName, 'ab-bypass-reversible-and-restore',
      sBypass.el.nativeMuted === false && sBypass.liveOutCount === 0 && sBypass.el.paused === false &&
      sReOn.el.nativeMuted === true && (sReOn.ctxCount > 0 ? sReOn.outPeak > 0.05 : uiReOn.gearState === 'active' && (parseFloat(uiReOn.grVal) || 0) >= 2),
      { bypass: sBypass.el, reon: sReOn.el, reOut: sReOn.outPeak, reGr: uiReOn.grVal });

    if (fullMatrix) {
      // 6. Seek / Pause / Resume / User Mute / Volume
      await run.evaluate(c1, `document.querySelector('#a').currentTime = 1.6`);
      await sleep(300);
      const sSeek = await run.evaluate(c1, `window.__usT.snap()`);
      await run.evaluate(c1, `document.querySelector('#a').pause()`);
      await sleep(250);
      const sPause = await run.evaluate(c1, `window.__usT.snap()`);
      await run.evaluate(c1, `document.querySelector('#a').play()`);
      await sleep(500);
      const sResume = await run.evaluate(c1, `window.__usT.snap()`);
      await run.evaluate(c1, `document.querySelector('#a').muted = true`);
      await sleep(300);
      const sUMute = await run.evaluate(c1, `window.__usT.snap()`);
      await run.evaluate(c1, `document.querySelector('#a').muted = false; document.querySelector('#a').volume = 0.4`);
      await sleep(400);
      const sUVol = await run.evaluate(c1, `window.__usT.snap()`);
      await run.evaluate(c1, `document.querySelector('#a').volume = 1`);
      check(suiteName, 'seek-pause-resume-mute-volume',
        sSeek.el.nativeMuted === true && sSeek.outPeak > 0.05 &&
        sPause.el.nativeMuted === false &&
        sResume.el.nativeMuted === true && sResume.outPeak > 0.05 &&
        sUMute.el.virtualMuted === true && sUMute.el.nativeMuted === true && sUMute.outPeak < 0.01 &&
        sUVol.el.nativeMuted === true && sUVol.outPeak > 0.02,
        { sSeek: sSeek.outPeak, sPause: sPause.el.nativeMuted, sResume: sResume.outPeak, sUMute: sUMute.outPeak, sUVol: sUVol.outPeak });

      // 7. Dynamic src + SPA navigation without duplicate UI
      await run.evaluate(c1, `(() => {
        history.pushState({}, '', '/spa-next');
        const old = document.querySelector('#a'); old.pause(); old.remove();
        const a = document.createElement('audio'); a.id = 'a'; a.src = '/loud_quiet2.wav'; a.loop = true;
        document.body.append(a); a.play().catch(()=>{});
      })()`);
      await sleep(800);
      const sSpa = await run.evaluate(c1, `window.__usT.snap()`);
      const uiSpa = await uiState(c1);
      check(suiteName, 'spa-and-dynamic-src-no-dup-ui',
        uiSpa.hosts === 1 && sSpa.el.nativeMuted === true && sSpa.outPeak > 0.05 && sSpa.ctxCount === 1,
        { hosts: uiSpa.hosts, ctx: sSpa.ctxCount, outPeak: sSpa.outPeak });

      // 7b. Detached new Audio() без добавления в DOM
      await run.evaluate(c1, `(() => {
        const old = document.querySelector('#a'); if (old) { old.pause(); old.remove(); }
        window.__detA = new Audio('/loud_quiet1.wav');
        window.__detA.loop = true;
        window.__detA.play().catch(()=>{});
      })()`);
      await sleep(1000);
      const uiDet = await uiState(c1);
      const sDet = await run.evaluate(c1, `(() => {
        const a = window.__detA;
        const nat = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'muted').get.call(a);
        const t = a.currentTime;
        a.pause(); a.src = ''; delete window.__detA;
        const f = document.createElement('audio'); f.id = 'a'; f.src = '/loud_quiet2.wav'; f.loop = true;
        document.body.append(f); f.play().catch(()=>{});
        return { nat, t };
      })()`);
      check(suiteName, 'detached-new-audio-compresses',
        sDet.nat === true && uiDet.gearState === 'active' && (parseFloat(uiDet.grVal) || 0) >= 2,
        { nat: sDet.nat, t: sDet.t, gear: uiDet.gearState, gr: uiDet.grVal, st: uiDet.status });
      await sleep(500);

      // 8. Пресет Night, Save copy + Site profile + persistence after reload
      await evalSh(c1, `sh.querySelector('#ace-preset').value = 'night'; sh.querySelector('#ace-preset').dispatchEvent(new Event('change'));`);
      await sleep(150);
      await evalSh(c1, `sh.querySelector('#ace-profile-btn').click()`);
      await sleep(150);
      await evalSh(c1, `sh.querySelector('#ace-preset-save-btn').click()`);
      await sleep(150);
      await evalSh(c1, `const i = sh.querySelector('#ace-preset-name'); i.value = 'My Night'; sh.querySelector('#ace-preset-name-ok').click();`);
      await sleep(250);
      await run.navigate(c1, srv.A + '/player.html');
      await sleep(800);
      await evalSh(c1, `sh.querySelector('.gear').click()`);
      await sleep(200);
      const uiReload = await uiState(c1);
      check(suiteName, 'preset-profile-and-persistence-after-reload',
        uiReload.preset === 'user:My Night' && uiReload.hosts === 1,
        uiReload);

      // 9. Два плеера одновременно на странице
      const cTwo = await run.open(srv.A + '/two.html');
      await sleep(400);
      await run.evaluate(cTwo, `document.querySelector('#a1').play(); document.querySelector('#a2').play();`);
      await sleep(900);
      const s1 = await run.evaluate(cTwo, `window.__usT.snap('#a1')`);
      const s2 = await run.evaluate(cTwo, `window.__usT.snap('#a2')`);
      const u2 = await uiState(cTwo);
      check(suiteName, 'two-players-shared-ctx-and-single-ui',
        u2.hosts === 1 && s1.ctxCount === 1 && s1.el.nativeMuted === true && s2.el.nativeMuted === true,
        { ctxCount: s1.ctxCount, m1: s1.el.nativeMuted, m2: s2.el.nativeMuted });
      await run.conn.cmd('browsingContext.close', { context: cTwo }).catch(() => {});

      // 10. Конфликт с расширением ACE -> автопауза
      await run.evaluate(c1, `document.querySelector('#a').play().catch(()=>{})`);
      await sleep(700);
      await run.evaluate(c1, `window.__ace2 = { alive: true }`);
      await sleep(600);
      const sConf = await run.evaluate(c1, `window.__usT.snap()`);
      const uiConf = await uiState(c1);
      check(suiteName, 'ace-extension-conflict-guard-pauses-safely',
        sConf.el.nativeMuted === false && uiConf.gearState === 'conflict',
        { nat: sConf.el.nativeMuted, gearState: uiConf.gearState, status: uiConf.status });
      await run.evaluate(c1, `delete window.__ace2`);

      // 10b. EME encrypted событие -> немедленный возврат натива без попытки захвата
      await run.navigate(c1, srv.A + '/player.html');
      await sleep(600);
      await run.evaluate(c1, `document.querySelector('#a').play().catch(()=>{})`);
      await sleep(800);
      await run.evaluate(c1, `document.querySelector('#a').dispatchEvent(new Event('encrypted'))`);
      await sleep(300);
      await ensurePanel(c1, true);
      const sDrm = await run.evaluate(c1, `window.__usT.snap()`);
      const uiDrm = await uiState(c1);
      check(suiteName, 'eme-encrypted-fail-open-untouched',
        sDrm.el.nativeMuted === false && sDrm.liveOutCount === 0 && /DRM/i.test(uiDrm.status || ''),
        { nat: sDrm.el.nativeMuted, liveOut: sDrm.liveOutCount, status: uiDrm.status });
      await run.navigate(c1, srv.A + '/player.html');
      await sleep(700);

      // 11. Iframes: 0 дублирующей UI, непрозрачный sandbox HTTP-URL инертен, исключение родителя не обходится дочерним iframe
      await evalSh(c1, `
        sh.querySelector('#ace-mode').value = 'global';
        sh.querySelector('#ace-mode').dispatchEvent(new Event('change'));
      `);
      await sleep(150);
      await evalSh(c1, `
        const btns = [...sh.querySelectorAll('.banner button')];
        const okBtn = btns.find(b => b.classList.contains('primary'));
        if (okBtn) okBtn.click();
      `);
      await sleep(150);
      await clickSh(c1, '#ace-site-toggle'); // исключаем родителя 127.0.0.1 в Global режиме
      await sleep(250);

      const cIf = await run.open(srv.A + '/iframe_host.html');
      await sleep(1000);
      const hostCountTop = await run.evaluate(cIf, `document.querySelectorAll('#ace-lite-host').length`);
      const ctxsAll = await run.contexts();
      const childB = ctxsAll.find(c => c.url.startsWith(srv.B));
      const childOpq = ctxsAll.find(c => c.url === srv.A + '/player.html' && c.context !== c1);
      if (childB) await run.evaluate(childB.context, `document.querySelector('#a').play().catch(()=>{})`);
      if (childOpq) await run.evaluate(childOpq.context, `document.querySelector('#a').play().catch(()=>{})`);
      await sleep(700);
      const childHostCount = childB ? await run.evaluate(childB.context, `document.querySelectorAll('#ace-lite-host').length`) : -1;
      const childBSnap = childB ? await run.evaluate(childB.context, `window.__usT.snap()`) : null;
      const childOpqSnap = childOpq ? await run.evaluate(childOpq.context, `window.__usT.snap()`) : null;
      check(suiteName, 'iframe-opaque-http-url-and-parent-exclusion-blocked',
        hostCountTop === 1 && childHostCount === 0 &&
        childBSnap && childBSnap.ctxCount === 0 && childBSnap.el.nativeMuted === false &&
        childOpqSnap && childOpqSnap.ctxCount === 0 && childOpqSnap.el.nativeMuted === false,
        { hostCountTop, childHostCount, childBSnap, childOpqSnap });
      await run.conn.cmd('browsingContext.close', { context: cIf }).catch(() => {});

      // Возвращаем allowlist и убираем временное исключение 127.0.0.1, затем проверяем foreign play() wrapper при отключении ACE
      await evalSh(c1, `
        sh.querySelector('#ace-mode').value = 'allowlist';
        sh.querySelector('#ace-mode').dispatchEvent(new Event('change'));
      `);
      await sleep(150);
      await clickSh(c1, '#ace-site-toggle'); // снимаем исключение с 127.0.0.1
      await sleep(200);
      await run.evaluate(c1, `(() => {
        window.__foreignPlayCalls = 0;
        const orig = HTMLMediaElement.prototype.play;
        HTMLMediaElement.prototype.play = function () { window.__foreignPlayCalls++; return orig.call(this); };
      })()`);

      // 12. Отключение (Disabled everywhere): сохраняет стороннюю обёртку play() и чистый натив после reload
      await evalSh(c1, `const m = sh.querySelector('#ace-mode'); m.value = 'disabled'; m.dispatchEvent(new Event('change'));`);
      await sleep(250);
      await run.evaluate(c1, `document.querySelector('#a').play().catch(()=>{})`);
      await sleep(200);
      const foreignPreserved = await run.evaluate(c1, `window.__foreignPlayCalls > 0`);
      await run.navigate(c1, srv.A + '/player.html');
      await sleep(600);
      await run.evaluate(c1, `document.querySelector('#a').play().catch(()=>{})`);
      await sleep(400);
      const sDis = await run.evaluate(c1, `window.__usT.snap()`);
      check(suiteName, 'disabled-preserves-foreign-play-hook-and-stays-off',
        foreignPreserved === true && sDis.ctxCount === 0 && sDis.el.nativeMuted === false && sDis.el.paused === false,
        { foreignPreserved, sDis });
    }
  } finally {
    await run.close();
  }
}

async function runEdgeMv3Suite(extDir, srv) {
  const suiteName = 'edge159-violentmonkey-mv3';
  if (!extDir || !fs.existsSync(extDir) || !fs.existsSync(EDGE_BIN)) {
    results.push({ suite: suiteName, status: 'NOT TESTED' });
    console.log(`SKIP [${suiteName}] NOT TESTED`);
    return;
  }
  const prof = fs.mkdtempSync(path.join(os.tmpdir(), 'ace-verify-edge-'));
  const port = 9555;
  const proc = spawn(EDGE_BIN, [
    `--user-data-dir=${prof}`, `--remote-debugging-port=${port}`, '--headless=new',
    '--mute-audio', '--disable-audio-output', '--use-fake-device-for-media-stream',
    '--autoplay-policy=no-user-gesture-required',
    `--disable-extensions-except=${extDir}`, `--load-extension=${extDir}`,
    '--no-first-run', '--no-default-browser-check', 'about:blank',
  ], { stdio: 'ignore' });

  const cdp = async wsUrl => {
    const ws = new WebSocket(wsUrl); await new Promise(r => ws.onopen = r);
    let id = 0; const pend = new Map();
    ws.onmessage = e => { const m = JSON.parse(e.data); if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); } };
    return {
      ws,
      send: (method, params = {}) => new Promise((res, rej) => { const i = ++id; pend.set(i, m => m.error ? rej(new Error(m.error.message)) : res(m.result)); ws.send(JSON.stringify({ id: i, method, params })); }),
    };
  };

  try {
    let list = [];
    for (let i = 0; i < 40; i++) { await sleep(200); try { list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json(); if (list.some(t => t.type === 'page')) break; } catch {} }
    await sleep(700);
    const extId = 'gjaecobeegdachckfcenbalbhgclmnmj';
    const extTab = await fetch(`http://127.0.0.1:${port}/json/new?edge://extensions/?id=${extId}`, { method: 'PUT' }).then(r => r.json());
    const ec = await cdp(extTab.webSocketDebuggerUrl);
    await sleep(900);
    await ec.send('Runtime.evaluate', {
      expression: `(() => {
        function walk(r){ if(!r)return; for(const el of r.querySelectorAll('fluent-switch,[role=switch]')){ const pt=(el.parentElement?.parentElement?.innerText||''); if((el.id==='dev-switch'||/user\\s*script/i.test(pt)) && !(el.checked||el.getAttribute('aria-checked')==='true')) el.click(); } for(const el of r.querySelectorAll('*')) if(el.shadowRoot) walk(el.shadowRoot); }
        walk(document);
      })()`,
    });
    await sleep(700);
    ec.ws.close();

    // Изоляция ДО воспроизведения: Stream 0:0 fake + WASAPI MATCH=0
    list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    const c0 = await cdp(list.find(t => t.type === 'page').webSocketDebuggerUrl);
    await c0.send('Page.enable');
    await c0.send('Page.navigate', { url: srv.A + '/' });
    await sleep(500);
    await c0.send('Runtime.evaluate', { expression: `(async()=>{ window.__isoAc=new AudioContext(); await window.__isoAc.resume().catch(()=>{}); await new Promise(r=>setTimeout(r,300)); })()`, awaitPromise: true });
    const miTab = await fetch(`http://127.0.0.1:${port}/json/new?chrome://media-internals`, { method: 'PUT' }).then(r => r.json());
    const mc = await cdp(miTab.webSocketDebuggerUrl);
    await sleep(700);
    const miRes = await mc.send('Runtime.evaluate', {
      expression: `(async()=>{ for(const e of document.querySelectorAll('li,a,button')) if(/^Audio$/i.test((e.textContent||'').trim())) e.click(); await new Promise(r=>setTimeout(r,150)); const s=[...document.querySelectorAll('li,button,div,span')].find(x=>x.children.length===0 && /^Stream\\s+0:0$/i.test((x.textContent||'').trim())); if(!s) return ''; s.click(); await new Promise(r=>setTimeout(r,100)); return (document.body?.innerText||''); })()`,
      awaitPromise: true, returnByValue: true,
    });
    mc.ws.close();
    const wCheck = checkWindowsWasapi(proc.pid);
    await c0.send('Runtime.evaluate', { expression: 'window.__isoAc.close()', awaitPromise: true });
    const isoOk = String(miRes.result?.value).includes('"fake"') && wCheck.ok;
    check(suiteName, 'isolation.proven-before-play', isoOk, wCheck);
    if (!isoOk) throw new Error('Edge audio isolation failed');

    // Установка userscript через VM confirm
    await c0.send('Page.bringToFront').catch(() => {});
    await c0.send('Page.navigate', { url: srv.A + '/audio-compressor-lite.user.js' }).catch(() => {});
    await sleep(1000);
    list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    const conf = list.find(t => t.url.includes('confirm/index.html'));
    check(suiteName, 'manager-intercepted-userscript', !!conf);
    if (!conf) return;
    const cc = await cdp(conf.webSocketDebuggerUrl);
    await sleep(400);
    await cc.send('Runtime.evaluate', { expression: `document.querySelector('#confirm')?.click()` });
    await sleep(2200);
    cc.ws.close();

    const evalPage = (tabCdp, expr) => tabCdp.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }).then(r => {
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.text || r.exceptionDetails.exception?.description || 'CDP eval error');
      return r.result?.value;
    });
    const edgeUi = tabCdp => evalPage(tabCdp, `(() => {
      const sh = document.querySelector('#ace-lite-host')?.shadowRoot;
      if (!sh) return null;
      const p = sh.querySelector('.panel');
      return {
        panelOpen: p ? !p.hidden : false,
        panelWidth: p ? getComputedStyle(p).width : null,
        status: sh.querySelector('#ace-status')?.textContent || null,
        gear: sh.querySelector('.gear')?.dataset.state || null,
        grVal: sh.querySelector('#ace-meter-gr')?.textContent || null,
        outVal: sh.querySelector('#ace-meter-out')?.textContent || null,
      };
    })()`);
    const ensureEdgePanel = async (tabCdp, open = true) => {
      const st = await edgeUi(tabCdp);
      if (st && st.panelOpen !== open) {
        await evalPage(tabCdp, `document.querySelector('#ace-lite-host').shadowRoot.querySelector('.gear').click()`);
        await sleep(200);
      }
    };
    const openTab = async url => {
      const t = await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' }).then(r => r.json());
      const tc = await cdp(t.webSocketDebuggerUrl);
      await tc.send('Page.enable');
      await tc.send('Page.navigate', { url });
      await sleep(1100);
      for (let i = 0; i < 4; i++) {
        if (await evalPage(tc, `!!document.querySelector('#ace-lite-host')?.shadowRoot`)) break;
        await sleep(800);
        await tc.send('Page.reload', { ignoreCache: true });
        await sleep(1100);
      }
      return tc;
    };

    const t1 = await openTab(srv.A + '/player.html');
    await evalPage(t1, `document.querySelector('#a').play().catch(()=>{})`);
    await sleep(300);
    const eInit = await evalPage(t1, `window.__usT.snap()`);
    await ensureEdgePanel(t1, true);
    check(suiteName, 'allowlist-default-untouched', eInit.ctxCount === 0 && eInit.capCalls === 0 && eInit.mes === 0);

    await evalPage(t1, `document.querySelector('#ace-lite-host').shadowRoot.querySelector('#ace-site-toggle').click()`);
    await sleep(1700);
    const eAct = await evalPage(t1, `window.__usT.snap()`);
    const eUiAct = await edgeUi(t1);
    check(suiteName, 'same-origin-compress-and-masked-muted',
      eAct.el.nativeMuted === true && eAct.el.virtualMuted === false && eAct.mes === 0 &&
      eUiAct.gear === 'active' && (parseFloat(eUiAct.grVal) || 0) >= 3 && eUiAct.outVal !== '−∞',
      { el: eAct.el, ui: eUiAct });

    // Dynamic src switch in Chromium MV3 (проверка addtrack + new MediaStream([track]))
    await evalPage(t1, `(() => { const a = document.querySelector('#a'); a.src = '/loud_quiet2.wav'; return a.play().catch(()=>{}); })()`);
    await sleep(1400);
    const eSrc = await evalPage(t1, `window.__usT.snap()`);
    const eUiSrc = await edgeUi(t1);
    check(suiteName, 'chromium-dynamic-src-switch-keeps-signal',
      eSrc.el.nativeMuted === true && eUiSrc.gear === 'active' && (parseFloat(eUiSrc.grVal) || 0) >= 3,
      { nat: eSrc.el.nativeMuted, ui: eUiSrc });

    // A/B bypass reversibility
    await evalPage(t1, `document.querySelector('#ace-lite-host').shadowRoot.querySelector('#ace-ab-b').click()`);
    await sleep(350);
    const eAb = await evalPage(t1, `window.__usT.snap()`);
    check(suiteName, 'ab-bypass-restores-native', eAb.el.nativeMuted === false && eAb.liveOutCount === 0 && eAb.el.paused === false, eAb.el);
    t1.ws.close();

    // No-CORS honest bypass (SecurityError caught cleanly, native plays)
    const tNc = await openTab(srv.A + '/nocors.html');
    await evalPage(tNc, `document.querySelector('#a').play().catch(()=>{})`);
    await sleep(700);
    const eNc1 = await evalPage(tNc, `window.__usT.snap()`);
    await sleep(300);
    const eNc2 = await evalPage(tNc, `window.__usT.snap()`);
    check(suiteName, 'nocors-securityerror-native-intact',
      eNc1.el.nativeMuted === false && eNc2.el.t > eNc1.el.t,
      { t1: eNc1.el.t, t2: eNc2.el.t });
    tNc.ws.close();

    // Strict CSP style-src 'none' + script-src 'self'
    const tCsp = await openTab(srv.A + '/csp_self.html');
    await ensureEdgePanel(tCsp, true);
    await evalPage(tCsp, `document.querySelector('#a').play().catch(()=>{})`);
    await sleep(1600);
    const cspP = await evalPage(tCsp, `window.__usT.snap()`);
    const cspEdgeUi = await edgeUi(tCsp);
    check(suiteName, 'strict-csp-adoptedStyleSheets-336px-and-compress',
      cspEdgeUi.panelOpen === true && cspEdgeUi.panelWidth === '336px' && cspEdgeUi.gear === 'active' &&
      (parseFloat(cspEdgeUi.grVal) || 0) >= 3 && cspP.el.nativeMuted === true,
      { cspEdgeUi, el: cspP.el });
    tCsp.ws.close();
    c0.ws.close();
  } finally {
    try { proc.kill(); } catch {}
    await sleep(600);
    try { fs.rmSync(prof, { recursive: true, force: true }); } catch {}
  }
}

const usText = fs.readFileSync(US_FILE, 'utf8');
const sha256 = createHash('sha256').update(usText).digest('hex');
const srv = await startTestServers(usText);
try {
  await runFirefoxSuite('firefox162-violentmonkey-2.50.0', process.env.ACE_US_VM_FF, srv, true);
  await runFirefoxSuite('firefox162-tampermonkey-5.5.1', process.env.ACE_US_TM_FF, srv, false);
  await runEdgeMv3Suite(process.env.ACE_US_VM_CR, srv);
  const summary = { version: US_VER, sha256, total: results.length, failed, reqCounts: srv.reqCounts, results };
  console.log('\nSUMMARY:', JSON.stringify({ version: US_VER, sha256, total: results.length, failed }));
  if (process.env.ACE_US_REPORT) fs.writeFileSync(process.env.ACE_US_REPORT, JSON.stringify(summary, null, 2) + '\n');
} finally {
  srv.close();
}
process.exit(failed ? 1 : 0);
