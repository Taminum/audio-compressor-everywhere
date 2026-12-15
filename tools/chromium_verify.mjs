/* Целевая проверка ACE Chromium MV3 (tabCapture + offscreen + общий DSP).
 *
 * Аудио-безопасность (доказывается ДО любого play()):
 *   - Запуск браузера с --headless=new --disable-audio-output;
 *   - Проверка chrome://media-internals (Stream 0:0 device_type === "fake")
 *     и Win32 WASAPI (MATCH=0 активных аудиосессий процесса).
 *   - Branded Chrome не принимает --load-extension и в автотест не форсируется;
 *     тест проверяет установленный Edge и распакованный Chromium (Playwright CFT/Chromium).
 *
 * Использование:
 *   ACE_CR_BIN=<path> ACE_EDGE=<path> ACE_CR_REPORT=<json> node tools/chromium_verify.mjs
 */
import { spawn, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXT_DIR = path.join(ROOT, 'dist', 'chromium');
const CR_VER = JSON.parse(fs.readFileSync(path.join(ROOT, 'src', 'chromium', 'version.json'), 'utf8')).version;

const CHROMIUM_BIN =
  process.env.ACE_CR_BIN ||
  path.join(process.env.LOCALAPPDATA || '', 'ms-playwright', 'chromium-1255', 'chrome-win64', 'chrome.exe');
const EDGE_BIN =
  process.env.ACE_EDGE ||
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';

/* Нейтральный двухуровневый WAV (48 кГц): 1.2с громко (0.80) + 1.2с тихо (0.08) + повтор */
function makeDynamicWav(freq = 330, sec = 10, sr = 48000) {
  const n = sr * sec;
  const buf = Buffer.alloc(44 + n * 2);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + n * 2, 4); buf.write('WAVE', 8);
  buf.write('fmt ', 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22); buf.writeUInt32LE(sr, 24); buf.writeUInt32LE(sr * 2, 28);
  buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34); buf.write('data', 36); buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const amp = Math.floor(t / 1.2) % 2 === 0 ? 0.8 : 0.08;
    const v = Math.max(-1, Math.min(1, Math.sin(2 * Math.PI * freq * t) * amp));
    buf.writeInt16LE(Math.round(v * 32767), 44 + i * 2);
  }
  return buf;
}

const WAV1 = makeDynamicWav(330, 10);
const WAV2 = makeDynamicWav(440, 10);

function checkWindowsWasapi(rootPid) {
  const ps = `
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
[Guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IAudioSessionManager2 { int f1(); int f2(); int GetSessionEnumerator(out IAudioSessionEnumerator e); }
[Guid("E2F5BB11-0570-40CA-ACDD-3AA01277DEE8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IAudioSessionEnumerator { int GetCount(out int c); int GetSession(int i, out IAudioSessionControl s); }
[Guid("F4B1A599-7266-4319-A8CA-E70ACB11E8CD"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IAudioSessionControl { int a(); int b(); int c(); int d(); int e(); int f(); int g(); int h(); int i(); }
[Guid("bfb7ff88-7239-4fc9-8fa2-07c950be9c6d"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IAudioSessionControl2 {
  int a(); int b(); int c(); int d(); int e(); int f(); int g(); int h(); int i();
  int GetSessionIdentifier(out IntPtr p); int GetSessionInstanceIdentifier(out IntPtr p);
  int GetProcessId(out uint pid);
}
[Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IMMDeviceEnumerator { int EnumAudioEndpoints(int df, int st, out IMMDeviceCollection c); int GetDefaultAudioEndpoint(int df, int r, out IMMDevice d); }
[Guid("0BD7A1BE-7A1A-44DB-8397-CC5392387B5E"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IMMDeviceCollection { int GetCount(out uint c); int Item(uint n, out IMMDevice d); }
[Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IMMDevice { int Activate([In] ref Guid iid, uint cls, IntPtr p, [MarshalAs(UnmanagedType.IUnknown)] out object o); }
public class WCheck {
  public static string Scan(int rootPid) {
    var tree = new System.Collections.Generic.HashSet<int>();
    tree.Add(rootPid);
    var edges = new System.Collections.Generic.List<int[]>();
    using (var srch = new System.Management.ManagementObjectSearcher("SELECT ProcessId, ParentProcessId FROM Win32_Process")) {
      foreach (System.Management.ManagementObject mo in srch.Get()) {
        try { edges.Add(new int[] { Convert.ToInt32(mo["ProcessId"]), Convert.ToInt32(mo["ParentProcessId"]) }); } catch {}
      }
    }
    bool ch = true;
    while (ch) { ch = false; foreach (var e in edges) { if (tree.Contains(e[1]) && tree.Add(e[0])) ch = true; } }
    var clsid = new Guid("BCDE0395-E52F-467C-8E3D-C4579291692E");
    var en = (IMMDeviceEnumerator)Activator.CreateInstance(Type.GetTypeFromCLSID(clsid));
    IMMDeviceCollection col; en.EnumAudioEndpoints(0, 1, out col);
    uint dc = 0; col.GetCount(out dc);
    var iid = typeof(IAudioSessionManager2).GUID;
    int total = 0, match = 0;
    for (uint i = 0; i < dc; i++) {
      IMMDevice dev; col.Item(i, out dev);
      object obj; dev.Activate(ref iid, 1, IntPtr.Zero, out obj);
      var mgr = (IAudioSessionManager2)obj;
      IAudioSessionEnumerator se; mgr.GetSessionEnumerator(out se);
      int sc = 0; se.GetCount(out sc);
      for (int j = 0; j < sc; j++) {
        total++; IAudioSessionControl ctl; se.GetSession(j, out ctl);
        var ctl2 = (IAudioSessionControl2)ctl; uint spid = 0; ctl2.GetProcessId(out spid);
        if (tree.Contains((int)spid)) match++;
      }
    }
    return "PIDS=" + tree.Count + ";TOTAL=" + total + ";MATCH=" + match;
  }
}
"@ -ReferencedAssemblies System.Management
[WCheck]::Scan(${rootPid})
`;
  const out = execFileSync('powershell.exe', ['-NoProfile', '-Command', ps], { encoding: 'utf8', timeout: 10000 }).trim();
  return { ok: /MATCH=0$/.test(out), detail: out };
}

async function measureBrowserResources(rootPid, windowMs = 1500) {
  const sampleTree = () => {
    const ps = `
$root = ${rootPid}
$edges = @{}
Get-CimInstance Win32_Process | ForEach-Object {
  $p = [int]$_.ParentProcessId
  if (-not $edges.ContainsKey($p)) { $edges[$p] = New-Object System.Collections.Generic.List[int] }
  $edges[$p].Add([int]$_.ProcessId)
}
$tree = New-Object System.Collections.Generic.HashSet[int]
[void]$tree.Add($root)
$q = New-Object System.Collections.Generic.Queue[int]
$q.Enqueue($root)
while ($q.Count -gt 0) {
  $cur = $q.Dequeue()
  if ($edges.ContainsKey($cur)) {
    foreach ($ch in $edges[$cur]) { if ($tree.Add($ch)) { $q.Enqueue($ch) } }
  }
}
$cpuMs = 0.0; $ws = 0L; $priv = 0L; $cnt = 0
foreach ($procId in $tree) {
  try {
    $pr = [System.Diagnostics.Process]::GetProcessById($procId)
    $cpuMs += $pr.TotalProcessorTime.TotalMilliseconds
    $ws += $pr.WorkingSet64
    $priv += $pr.PrivateMemorySize64
    $cnt++
  } catch {}
}
"$cnt|$cpuMs|$ws|$priv|$([Environment]::ProcessorCount)"
`;
    const line = execFileSync('powershell.exe', ['-NoProfile', '-Command', ps], { encoding: 'utf8', timeout: 10000 }).trim().split(/\r?\n/).pop() || '';
    const [cnt, cpuMs, ws, priv, cores] = line.split('|').map(Number);
    return { cnt: cnt || 0, cpuMs: cpuMs || 0, ws: ws || 0, priv: priv || 0, cores: cores || 1 };
  };
  const s0 = sampleTree();
  const t0 = Date.now();
  await sleep(windowMs);
  const dtWall = Math.max(100, Date.now() - t0);
  const s1 = sampleTree();
  const dCpu = Math.max(0, s1.cpuMs - s0.cpuMs);
  const cpuCorePct = +((dCpu / dtWall) * 100).toFixed(1);
  const cpuSystemPct = +((dCpu / (dtWall * s1.cores)) * 100).toFixed(2);
  return {
    pids: s1.cnt,
    workingSetMB: +(s1.ws / (1024 * 1024)).toFixed(1),
    privateMB: +(s1.priv / (1024 * 1024)).toFixed(1),
    cpuCorePct,
    cpuSystemPct,
    windowMs: dtWall,
  };
}

function startServers() {
  const reqCounts = { wav1: 0, wav2: 0, nocorsWav: 0 };
  return new Promise(async resolve => {
    const srvB = http.createServer((req, res) => {
      if (req.url === '/nocors.wav') {
        reqCounts.nocorsWav++;
        res.writeHead(200, { 'Content-Type': 'audio/wav', 'Content-Length': WAV2.length, 'Accept-Ranges': 'bytes' });
        res.end(WAV2);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<!doctype html><title>Cross Origin</title><audio id="a" src="/nocors.wav" controls loop></audio>');
    });
    await new Promise(r => srvB.listen(0, '127.0.0.2', r));
    const portB = srvB.address().port;

    const srvA = http.createServer((req, res) => {
      if (req.url === '/loud_quiet1.wav') {
        reqCounts.wav1++;
        res.writeHead(200, { 'Content-Type': 'audio/wav', 'Content-Length': WAV1.length, 'Accept-Ranges': 'bytes' });
        res.end(WAV1);
        return;
      }
      if (req.url === '/loud_quiet2.wav') {
        reqCounts.wav2++;
        res.writeHead(200, { 'Content-Type': 'audio/wav', 'Content-Length': WAV2.length, 'Accept-Ranges': 'bytes' });
        res.end(WAV2);
        return;
      }
      if (req.url === '/player.html') {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<!doctype html><title>ACE Player 1</title><audio id="a" src="/loud_quiet1.wav" controls loop></audio>');
        return;
      }
      if (req.url === '/player2.html') {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<!doctype html><title>ACE Player 2</title><audio id="a" src="/loud_quiet2.wav" controls loop></audio>');
        return;
      }
      if (req.url === '/nocors.html') {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end(`<!doctype html><title>ACE No-CORS</title><audio id="a" src="http://127.0.0.2:${portB}/nocors.wav" controls loop></audio>`);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<!doctype html><title>ok</title>ok');
    });
    await new Promise(r => srvA.listen(0, '127.0.0.1', r));
    const portA = srvA.address().port;
    resolve({
      A: `http://127.0.0.1:${portA}`,
      B: `http://127.0.0.2:${portB}`,
      reqCounts,
      close: () => { srvA.close(); srvB.close(); },
    });
  });
}

const suiteMetrics = {};
const results = [];
let failed = 0;
function check(suite, name, ok, detail) {
  results.push({ suite, name, ok: !!ok, detail });
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'} [${suite}] ${name}` + (detail !== undefined ? ` — ${JSON.stringify(detail).slice(0, 220)}` : ''));
}

async function runBrowserSuite(suiteName, binPath, port, srv, fullSilenceCheck) {
  if (!binPath || !fs.existsSync(binPath)) {
    results.push({ suite: suiteName, status: 'NOT TESTED' });
    console.log(`SKIP [${suiteName}] NOT TESTED`);
    return;
  }
  const prof = fs.mkdtempSync(path.join(os.tmpdir(), `ace-cr-verify-${port}-`));
  const proc = spawn(binPath, [
    `--user-data-dir=${prof}`, `--remote-debugging-port=${port}`, '--headless=new',
    '--disable-audio-output', '--use-fake-device-for-media-stream',
    '--autoplay-policy=no-user-gesture-required', '--disable-sync',
    `--disable-extensions-except=${EXT_DIR}`, `--load-extension=${EXT_DIR}`,
    '--no-first-run', '--no-default-browser-check', 'about:blank',
  ], { stdio: 'ignore' });

  const cdp = async wsUrl => {
    const ws = new WebSocket(wsUrl);
    await new Promise((r, rej) => { const t = setTimeout(() => rej(new Error('WS timeout ' + wsUrl)), 6000); ws.onopen = () => { clearTimeout(t); r(); }; });
    let id = 0; const pend = new Map();
    ws.onmessage = e => {
      const m = JSON.parse(e.data);
      if (m.id && pend.has(m.id)) {
        const entry = pend.get(m.id);
        pend.delete(m.id);
        entry.resolve(m);
      }
    };
    ws.onclose = () => {
      for (const entry of pend.values()) entry.reject(new Error(`CDP socket closed (${wsUrl})`));
      pend.clear();
    };
    return {
      ws,
      send: (method, params = {}) => new Promise((res, rej) => {
        if (ws.readyState !== WebSocket.OPEN) {
          rej(new Error(`CDP socket not open (${wsUrl}): ${method}`));
          return;
        }
        const i = ++id;
        const t = setTimeout(async () => {
          pend.delete(i);
          let curList = [];
          try { curList = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json(); } catch {}
          rej(new Error(`CDP timeout (${wsUrl}): ${method} :: ${(params.expression || '').slice(0, 80)} :: list=${JSON.stringify(curList.map(x => x.url))}`));
        }, 5000);
        pend.set(i, {
          resolve: m => { clearTimeout(t); m.error ? rej(new Error(m.error.message)) : res(m.result); },
          reject: err => { clearTimeout(t); rej(err); },
        });
        ws.send(JSON.stringify({ id: i, method, params }));
      }),
    };
  };

  try {
    let list = [];
    for (let i = 0; i < 40; i++) {
      await sleep(200);
      try { list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json(); if (list.some(t => t.type === 'page')) break; } catch {}
    }
    await sleep(600);

    // 1. Аудио-изоляция ДО первого play()
    const p0Info = list.find(t => t.type === 'page');
    const c0 = await cdp(p0Info.webSocketDebuggerUrl);
    await c0.send('Page.enable');
    await c0.send('Page.navigate', { url: srv.A + '/' });
    await sleep(500);
    await c0.send('Runtime.evaluate', { expression: `(async()=>{ window.__isoAc = new AudioContext(); window.__isoAc.resume().catch(()=>{}); await new Promise(r=>setTimeout(r,250)); })()`, awaitPromise: true });
    const tabLatRes = await c0.send('Runtime.evaluate', {
      expression: `({ sampleRate: window.__isoAc.sampleRate, baseLatency: Number.isFinite(window.__isoAc.baseLatency) ? window.__isoAc.baseLatency : null, outputLatency: Number.isFinite(window.__isoAc.outputLatency) ? window.__isoAc.outputLatency : null })`,
      returnByValue: true,
    });
    const tabAudioLat = tabLatRes?.result?.value || {};
    const miTab = await fetch(`http://127.0.0.1:${port}/json/new?chrome://media-internals`, { method: 'PUT', signal: AbortSignal.timeout(5000) }).then(r => r.json());
    const mc = await cdp(miTab.webSocketDebuggerUrl);
    await sleep(550);
    const miTxt = (await mc.send('Runtime.evaluate', {
      expression: `(async()=>{ for(const e of document.querySelectorAll('li,a,button')) if(/^Audio$/i.test((e.textContent||'').trim())) e.click(); await new Promise(r=>setTimeout(r,150)); const s=[...document.querySelectorAll('li,button,div,span')].find(x=>x.children.length===0 && /^Stream\\s+0:0$/i.test((x.textContent||'').trim())); if(!s) return ''; s.click(); await new Promise(r=>setTimeout(r,100)); return (document.body?.innerText||''); })()`,
      awaitPromise: true, returnByValue: true,
    })).result?.value || '';
    mc.ws.close();
    await fetch(`http://127.0.0.1:${port}/json/close/${miTab.id}`).catch(() => {});
    const wCheck = checkWindowsWasapi(proc.pid);
    await c0.send('Runtime.evaluate', { expression: `window.__isoAc.close()`, awaitPromise: true });
    const isoOk = miTxt.includes('"fake"') && wCheck.ok;
    check(suiteName, 'isolation.proven-before-play', isoOk, wCheck);
    if (!isoOk) throw new Error('Audio isolation failed');

    // Закрыть возможный edge sync dialog и найти SW
    list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    for (const dt of list.filter(t => t.url.startsWith('edge://sync'))) {
      await fetch(`http://127.0.0.1:${port}/json/close/${dt.id}`).catch(() => {});
    }

    const verInfo = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
    const bCdp = await cdp(verInfo.webSocketDebuggerUrl);

    // Точный extId из Extensions.getExtensions (чтобы не перепутать с встроенными background.js)
    const extsInfo = await bCdp.send('Extensions.getExtensions');
    const ourExt = (extsInfo.extensions || []).find(e => e.name === 'Audio Compressor Everywhere');
    if (!ourExt) throw new Error('Our extension not found in Extensions.getExtensions');
    const extId = ourExt.id;

    let swTarget = null;
    for (let i = 0; i < 25; i++) {
      list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      swTarget = list.find(t => t.type === 'service_worker' && t.url === `chrome-extension://${extId}/background.js`);
      if (swTarget) break;
      await sleep(150);
    }
    if (!swTarget) throw new Error('Our background.js SW target not found for ' + extId);
    const sw = await cdp(swTarget.webSocketDebuggerUrl);

    const evalSw = expr => sw.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }).then(r => {
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.text || 'SW eval err');
      return r.result?.value;
    });
    const waitSw = async (expr, timeoutMs = 7000) => {
      const deadline = Date.now() + timeoutMs;
      let lastVal = null;
      while (Date.now() < deadline) {
        lastVal = await evalSw(expr).catch(() => null);
        if (lastVal) return lastVal;
        await sleep(90);
      }
      return lastVal;
    };
    const evalPage = (tabCdp, expr) => tabCdp.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }).then(r => {
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.text || 'Page eval err');
      return r.result?.value;
    });
    const activeTabForUrl = async substr => {
      const ts = await bCdp.send('Target.getTargets', { filter: [{ type: 'tab' }] });
      return (ts.targetInfos || []).find(t => (t.url || '').includes(substr));
    };
    // Безопасно для Edge: при createDocument() Edge сам закрывает popup, поэтому не ждём async sleep внутри popup,
    // а сначала закрываем остатки старых окон, кликаем/читаем синхронно, затем при необходимости ждём SW (afterSwExpr) и чистим popup.
    const triggerPopupAndRun = async (tabTargetId, fnExpr, waitSwExpr = null) => {
      for (let w = 0; w < 15; w++) {
        const l0 = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
        const syncs = l0.filter(t => t.url.startsWith('edge://sync'));
        for (const s of syncs) await fetch(`http://127.0.0.1:${port}/json/close/${s.id}`).catch(() => {});
        const stale = l0.filter(t => t.url.startsWith(`chrome-extension://${extId}/popup/popup.html`));
        if (!stale.length && !syncs.length) break;
        for (const s of stale) await fetch(`http://127.0.0.1:${port}/json/close/${s.id}`).catch(() => {});
        await sleep(80);
      }
      await bCdp.send('Extensions.triggerAction', { id: extId, targetId: tabTargetId });
      let popT = null;
      for (let i = 0; i < 20; i++) {
        const l = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
        popT = l.find(t => t.url.startsWith(`chrome-extension://${extId}/popup/popup.html`));
        if (popT) break;
        await sleep(120);
      }
      if (!popT) throw new Error('Popup failed to open via Extensions.triggerAction');
      const pc = await cdp(popT.webSocketDebuggerUrl);
      await pc.send('Runtime.enable');
      for (let w = 0; w < 25; w++) {
        const ready = await evalPage(pc, `document.body?.dataset?.aceReady === '1'`).catch(() => false);
        if (ready) break;
        await sleep(50);
      }
      const val = await evalPage(pc, fnExpr);
      if (waitSwExpr) {
        await waitSw(waitSwExpr, 7000);
      } else {
        for (let w = 0; w < 25; w++) {
          const lNow = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json().catch(() => []);
          if (!lNow.some(t => t.id === popT.id)) break;
          const busy = await evalPage(pc, `document.body?.dataset?.aceBusy === '1'`).catch(() => false);
          if (!busy) break;
          await sleep(60);
        }
      }
      await fetch(`http://127.0.0.1:${port}/json/close/${popT.id}`).catch(() => {});
      try { pc.ws.close(); } catch {}
      for (let w = 0; w < 12; w++) {
        const l1 = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
        if (!l1.some(t => t.id === popT.id)) break;
        await sleep(80);
      }
      return val;
    };

    // 2. Clean idle: навигация на player.html без нажатия Start -> offscreen закрыт, 0 захвата
    await c0.send('Page.bringToFront');
    await c0.send('Page.navigate', { url: srv.A + '/player.html' });
    await sleep(700);
    await evalPage(c0, `document.querySelector('#a').play().catch(()=>{})`);
    await sleep(300);
    const resIdleOff = await measureBrowserResources(proc.pid, 1500);
    const stIdle = await evalSw(`(async()=>{ const [t] = await chrome.tabs.query({ active: true, currentWindow: true }); const off = await hasOffscreenDocument(); return { tabId: t?.id, off, activeCount: sessionsMap.size }; })()`);
    check(suiteName, 'clean-idle-no-capture-until-start', stIdle.off === false && stIdle.activeCount === 0, stIdle);
    const tabId1 = stIdle.tabId;

    // 3. Запуск через реальный Popup (Extensions.triggerAction -> Start), проверка прав/UI/7 пресетов + повторное открытие + live-метр без будильника SW
    const reqBefore = srv.reqCounts.wav1;
    const t1Target = await activeTabForUrl('/player.html');
    const popPre = await triggerPopupAndRun(
      t1Target.targetId,
      `(() => {
        const presetCount = document.querySelectorAll('#preset optgroup:first-of-type option').length;
        const wholeNote = document.querySelector('.cr-tab-note')?.textContent || '';
        const badge = document.querySelector('#backendBadge')?.textContent || '';
        document.getElementById('captureBtn').click();
        return { presetCount, wholeNoteOk: wholeNote.length > 10, badge };
      })()`,
      `(async()=>{ const s = sessionsMap.get(${tabId1}); if(!s) return false; const o = await chrome.runtime.sendMessage({ type: 'offscreen:state', tabId: ${tabId1} }).catch(()=>null); return !!(o && o.active && o.ctxState === 'running'); })()`
    );
    await sleep(250);
    // Считываем состояние повторно открытого Popup (в т.ч. в Edge после авто-закрытия при createDocument) и проверяем live-метр при открытом окне
    const popUiActive = await triggerPopupAndRun(
      t1Target.targetId,
      `(async () => {
        await new Promise(r => setTimeout(r, 420));
        return {
          btnText: document.getElementById('captureBtn').textContent,
          btnActiveClass: document.getElementById('captureBtn').classList.contains('active'),
          statusText: document.getElementById('statusText').textContent,
          grVal: document.getElementById('grVal').textContent,
          abVisible: !document.getElementById('abRow').hidden,
        };
      })()`
    );
    const meterAtOpen = await evalSw(`chrome.runtime.sendMessage({ type: 'offscreen:list' })`);
    await sleep(300);
    const meterAfterClose0 = await evalSw(`chrome.runtime.sendMessage({ type: 'offscreen:list' })`);
    const resOneTabOn = await measureBrowserResources(proc.pid, 1500);
    const meterAfterClose1 = await evalSw(`chrome.runtime.sendMessage({ type: 'offscreen:list' })`);
    check(suiteName, 'meter-stops-on-popup-close-and-edge-reopen-ui-unambiguous',
      popUiActive.btnActiveClass === true && popUiActive.abVisible === true &&
      /Active \(Tab Capture\)/i.test(popUiActive.statusText) &&
      meterAtOpen.meterTicksSent > 0 &&
      meterAfterClose1.meterActive === false &&
      meterAfterClose1.meterTicksSent === meterAfterClose0.meterTicksSent,
      { popUiActive, ticksOpen: meterAtOpen.meterTicksSent, ticks0: meterAfterClose0.meterTicksSent, ticks1: meterAfterClose1.meterTicksSent, activeAfterClose: meterAfterClose1.meterActive });

    const stAfterStart = await evalSw(`(async()=>{
      const badge = await chrome.action.getBadgeText({ tabId: ${tabId1} });
      const off = await chrome.runtime.sendMessage({ type: 'offscreen:state', tabId: ${tabId1} });
      return { badge, off, activeCount: sessionsMap.size };
    })()`);
    // Замер базовых характеристик offscreen (heap / baseLatency) при 1 активной сессии
    let offHeapMB = null;
    try {
      const lOff = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      const offT = lOff.find(t => t.url === `chrome-extension://${extId}/offscreen.html`);
      if (offT) {
        const ocMem = await cdp(offT.webSocketDebuggerUrl);
        await ocMem.send('Performance.enable');
        const pm = await ocMem.send('Performance.getMetrics');
        const used = (pm.metrics || []).find(m => m.name === 'JSHeapUsedSize');
        if (used && Number.isFinite(used.value)) offHeapMB = +(used.value / (1024 * 1024)).toFixed(2);
        ocMem.ws.close();
      }
    } catch {}
    suiteMetrics[suiteName] = {
      sampleRate: stAfterStart.off?.sampleRate || tabAudioLat.sampleRate || 0,
      tabBaseLatencyMs: tabAudioLat.baseLatency != null ? +(tabAudioLat.baseLatency * 1000).toFixed(2) : null,
      offscreenBaseLatencyMs: stAfterStart.off?.baseLatency != null ? +(stAfterStart.off.baseLatency * 1000).toFixed(2) : null,
      offscreenOutputLatencyMs: stAfterStart.off?.outputLatency != null ? +(stAfterStart.off.outputLatency * 1000).toFixed(2) : null,
      offscreenHeapMB: offHeapMB,
      resources: { idleOff: resIdleOff, oneTabOn: resOneTabOn, twoTabsOn: null },
      audioIsolationMode: 'headless-disable-audio-output-fake',
    };
    const popStart = { ...popPre, ...popUiActive };
    check(suiteName, 'popup-start-tabcapture-ui-7-presets-and-offscreen-active',
      popStart.presetCount === 7 && popStart.wholeNoteOk && stAfterStart.badge === 'ON' &&
      stAfterStart.off.active === true && stAfterStart.off.ctxState === 'running' &&
      stAfterStart.activeCount === 1 && (srv.reqCounts.wav1 - reqBefore) === 0,
      { popStart, stAfterStart, wavAdded: srv.reqCounts.wav1 - reqBefore });

    // 4. Замер реального сжатия DR на двухфазном WAV (громко 0.8 / тихо 0.08) при закрытом popup
    const samples = [];
    for (let i = 0; i < 16; i++) {
      const s = await evalSw(`chrome.runtime.sendMessage({ type: 'offscreen:state', tabId: ${tabId1} })`);
      samples.push(s);
      await sleep(180);
    }
    const loudS = samples.filter(x => x.inPeak > 0.35);
    const quietS = samples.filter(x => x.inPeak > 0.01 && x.inPeak < 0.16);
    const med = arr => { const a = [...arr].sort((x, y) => x - y); return a.length ? a[a.length >> 1] : 0; };
    const inDR = med(loudS.map(x => x.inDb)) - med(quietS.map(x => x.inDb));
    const outDR = med(loudS.map(x => x.outDb)) - med(quietS.map(x => x.outDb));
    const minRed = Math.min(...samples.map(x => x.reduction));
    const anyClip = samples.some(x => x.outPeak > 0.995);
    const meterIdleOk = await evalSw(`(async()=>{ const c = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] }); return c.length === 1; })()`);
    check(suiteName, 'real-dr-compression-and-zero-extra-network',
      loudS.length > 0 && quietS.length > 0 && (inDR - outDR) >= 5 && minRed <= -10 && !anyClip &&
      (srv.reqCounts.wav1 - reqBefore) === 0 && meterIdleOk,
      { inDR: +inDR.toFixed(2), outDR: +outDR.toFixed(2), delta: +(inDR - outDR).toFixed(2), minRed, nL: loudS.length, nQ: quietS.length });

    // 5. Tab Mute/Unmute & A/B bypass reversibility & Profiles + Sanitized Diag
    await evalSw(`chrome.tabs.update(${tabId1}, { muted: true })`);
    await sleep(350);
    const stMuted = await evalSw(`(async()=>{ return { badge: await chrome.action.getBadgeText({ tabId: ${tabId1} }), off: await chrome.runtime.sendMessage({ type: 'offscreen:state', tabId: ${tabId1} }) }; })()`);
    await evalSw(`chrome.tabs.update(${tabId1}, { muted: false })`);
    await sleep(250);
    const stUnmuted = await evalSw(`chrome.runtime.sendMessage({ type: 'offscreen:state', tabId: ${tabId1} })`);
    check(suiteName, 'tab-mute-silences-offscreen-output-and-unmute-restores',
      stMuted.badge === 'MUTE' && stMuted.off.tabMuted === true && stMuted.off.outGainValue === 0 &&
      stUnmuted.tabMuted === false && stUnmuted.outGainValue === 1,
      { stMuted, stUnmuted });

    const abRes = await triggerPopupAndRun(
      t1Target.targetId,
      `(() => {
        document.getElementById('abBtn').click();
        return { clicked: true, initialAb: document.getElementById('abBtn').textContent };
      })()`,
      `(async()=>{ const s = sessionsMap.get(${tabId1}); return !!(s && s.abBypass === true); })()`
    );
    await sleep(200);
    const offAb = await evalSw(`(async()=>{ return { badge: await chrome.action.getBadgeText({ tabId: ${tabId1} }), off: await chrome.runtime.sendMessage({ type: 'offscreen:state', tabId: ${tabId1} }) }; })()`);
    await evalSw(`chrome.runtime.sendMessage({ type: 'cr:setAb', tabId: ${tabId1}, abBypass: false })`).catch(() => {});
    // Toggle via SW direct state change just like shortcut/popup
    await evalSw(`(async()=>{ const sess = sessionsMap.get(${tabId1}); sess.abBypass = false; await saveSessionsToStorage(); await updateBadge(${tabId1}, sess); await chrome.runtime.sendMessage({ type: 'offscreen:setAb', tabId: ${tabId1}, abBypass: false }); })()`);
    await sleep(200);
    const offReOn = await evalSw(`chrome.runtime.sendMessage({ type: 'offscreen:state', tabId: ${tabId1} })`);
    check(suiteName, 'ab-bypass-is-transparent-within-active-stream',
      offAb.badge === 'A/B' && offAb.off.abBypass === true && Math.abs(offAb.off.inPeak - offAb.off.outPeak) < 0.05 &&
      offReOn.abBypass === false && abRes.clicked && abRes.initialAb.length > 0,
      { offAb, offReOn });

    // 6. Seek, pause/resume, dynamic src & SPA replacement without breaking capture
    await evalPage(c0, `(() => {
      const a = document.querySelector('#a');
      a.currentTime = 1.5;
      a.pause();
      setTimeout(() => { a.src = '/loud_quiet2.wav'; a.play().catch(()=>{}); }, 120);
    })()`);
    await sleep(800);
    const stDyn = await evalSw(`chrome.runtime.sendMessage({ type: 'offscreen:state', tabId: ${tabId1} })`);
    check(suiteName, 'seek-pause-and-dynamic-src-continue-compressing',
      stDyn.active === true && stDyn.inPeak > 0.02 && stDyn.reduction <= -5, stDyn);

    // 7. Тишина / пауза > 30s -> возобновление воспроизведения сохраняет компрессию (включая по флагу или полному прогону)
    if (fullSilenceCheck && process.env.ACE_CR_FAST !== '1') {
      await evalPage(c0, `document.querySelector('#a').pause()`);
      await sleep(31000);
      await evalPage(c0, `document.querySelector('#a').play().catch(()=>{})`);
      await sleep(900);
      const stAfter31s = await evalSw(`chrome.runtime.sendMessage({ type: 'offscreen:state', tabId: ${tabId1} })`);
      check(suiteName, 'pause-over-30s-resumes-with-compression',
        stAfter31s.active === true && stAfter31s.ctxState === 'running' && stAfter31s.inPeak > 0.02 && stAfter31s.reduction <= -5,
        stAfter31s);
    }

    // 8. Profiles + My Preset + Anonymized diagnostics (NO URLs/hostnames/streamId) + Options page
    const profRes = await triggerPopupAndRun(t1Target.targetId, `(async()=>{
      document.getElementById('profBtn').click();
      await new Promise(r => setTimeout(r, 150));
      document.getElementById('preset').value = 'night';
      document.getElementById('preset').dispatchEvent(new Event('change'));
      await new Promise(r => setTimeout(r, 150));
      document.getElementById('presetSaveToggleBtn').click();
      document.getElementById('presetSaveInput').value = 'LateMV3';
      document.getElementById('presetSaveOkBtn').click();
      await new Promise(r => setTimeout(r, 200));
      return { prof: document.getElementById('profLabel').textContent, preset: document.getElementById('preset').value };
    })()`);
    const optTab = await fetch(`http://127.0.0.1:${port}/json/new?chrome-extension://${extId}/options/options.html`, { method: 'PUT' }).then(r => r.json());
    const oc = await cdp(optTab.webSocketDebuggerUrl);
    await oc.send('Runtime.enable');
    await sleep(450);
    const optInfo = await evalPage(oc, `(() => {
      const diag = JSON.parse(document.getElementById('diagPre').textContent || '{}');
      const hasYtExcl = (document.getElementById('exclList')?.textContent || '').includes('youtube.com');
      const hasProfile = (document.getElementById('profilesList')?.textContent || '').includes('127.0.0.1');
      const hasPreset = (document.getElementById('userPresetsList')?.textContent || '').includes('LateMV3');
      return { diag, hasYtExcl, hasProfile, hasPreset };
    })()`);
    oc.ws.close();
    await fetch(`http://127.0.0.1:${port}/json/close/${optTab.id}`).catch(() => {});
    const diagStr = JSON.stringify(optInfo.diag);
    check(suiteName, 'profiles-presets-options-and-anonymized-diag',
      profRes.preset === 'user:LateMV3' && optInfo.hasYtExcl && optInfo.hasProfile && optInfo.hasPreset &&
      !diagStr.includes('127.0.0.1') && !diagStr.includes('http://') && !('streamId' in optInfo.diag) && optInfo.diag.variant === 'chromium-mv3',
      { profRes, optInfo });

    // 9. No-CORS cross-origin media inside page + Multi-tab independent capture + Resources + Watchdog suspend fail-open + Close tab cleanup
    const lOffPre2 = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    const offPre2T = lOffPre2.find(t => t.url === `chrome-extension://${extId}/offscreen.html`);
    if (offPre2T) {
      const ocHook = await cdp(offPre2T.webSocketDebuggerUrl);
      await ocHook.send('Runtime.evaluate', {
        expression: `(() => {
          window.__origTestAc = window.AudioContext;
          window.AudioContext = class extends window.__origTestAc {
            constructor(...a) { super(...a); window.__lastTestAc = this; }
          };
        })()`,
      });
      ocHook.ws.close();
    }

    const tab2Res = await evalSw(`chrome.tabs.create({ url: '${srv.A}/nocors.html', active: true })`);
    const tabId2 = tab2Res.id;
    await sleep(800);
    list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    const p2Info = list.find(t => t.url === srv.A + '/nocors.html');
    const c2 = await cdp(p2Info.webSocketDebuggerUrl);
    await evalPage(c2, `document.querySelector('#a').play().catch(()=>{})`);
    await sleep(300);
    const t2Target = await activeTabForUrl('/nocors.html');
    await triggerPopupAndRun(
      t2Target.targetId,
      `(() => { document.getElementById('captureBtn').click(); return true; })()`,
      `(async()=>{ const s = sessionsMap.get(${tabId2}); if(!s) return false; const o = await chrome.runtime.sendMessage({ type: 'offscreen:state', tabId: ${tabId2} }).catch(()=>null); return !!(o && o.active); })()`
    );
    await sleep(300);
    const multiSt = await evalSw(`(async()=>{ return { count: sessionsMap.size, s1: await chrome.runtime.sendMessage({ type: 'offscreen:state', tabId: ${tabId1} }), s2: await chrome.runtime.sendMessage({ type: 'offscreen:state', tabId: ${tabId2} }) }; })()`);
    if (suiteMetrics[suiteName]) {
      suiteMetrics[suiteName].resources.twoTabsOn = await measureBrowserResources(proc.pid, 1500);
    }

    // Проверка P0.2 watchdog fail-open при невосстановимом suspended AudioContext на tabId2 (tabId1 остаётся активной!)
    if (offPre2T) {
      const lOffSusp = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      const offT = lOffSusp.find(t => t.url === `chrome-extension://${extId}/offscreen.html`);
      if (offT) {
        const ocSusp = await cdp(offT.webSocketDebuggerUrl);
        await ocSusp.send('Runtime.evaluate', {
          expression: `(() => {
            if (window.__origTestAc) window.AudioContext = window.__origTestAc;
            const ac = window.__lastTestAc;
            if (ac) { ac.resume = () => Promise.resolve(); ac.suspend().catch(() => {}); }
            return !!ac;
          })()`,
        });
        ocSusp.ws.close();
      }
      await sleep(2900);
    }
    const afterSusp2 = await evalSw(`(async()=>{ return { count: sessionsMap.size, has1: sessionsMap.has(${tabId1}), has2: sessionsMap.has(${tabId2}), reason2: lastStopByTab.get(${tabId2}) || '', s1: await chrome.runtime.sendMessage({ type: 'offscreen:state', tabId: ${tabId1} }) }; })()`);
    const tab2Audio = await evalPage(c2, `(() => { const a = document.querySelector('#a'); return a ? { paused: a.paused, muted: a.muted } : null; })()`);
    await evalSw(`chrome.tabs.remove(${tabId2})`);
    c2.ws.close();
    await sleep(400);
    const afterClose2 = await evalSw(`(async()=>{ return { count: sessionsMap.size, s1: await chrome.runtime.sendMessage({ type: 'offscreen:state', tabId: ${tabId1} }) }; })()`);
    check(suiteName, 'multi-tab-nocors-watchdog-suspend-and-tab-close-isolation',
      multiSt.count === 2 && multiSt.s1.active === true && multiSt.s2.active === true && multiSt.s2.reduction <= -5 &&
      afterSusp2.count === 1 && afterSusp2.has1 === true && afterSusp2.has2 === false &&
      (afterSusp2.reason2 === 'ctx_suspended' || afterSusp2.reason2 === 'ctx_interrupted') &&
      afterSusp2.s1.active === true && afterSusp2.s1.reduction <= -5 &&
      tab2Audio && tab2Audio.paused === false &&
      afterClose2.count === 1 && afterClose2.s1.active === true,
      { multiSt, afterSusp2, tab2Audio, afterClose2 });

    // 9b. P0.3: Добавление активного домена в исключения через настройки немедленно останавливает non-forced захват
    const optExclTab = await fetch(`http://127.0.0.1:${port}/json/new?chrome-extension://${extId}/options/options.html`, { method: 'PUT' }).then(r => r.json());
    const ocExcl = await cdp(optExclTab.webSocketDebuggerUrl);
    await ocExcl.send('Runtime.enable');
    await sleep(450);
    await evalPage(ocExcl, `(() => {
      document.getElementById('exclInput').value = '127.0.0.1';
      document.getElementById('exclAddBtn').click();
      return true;
    })()`);
    await sleep(450);
    ocExcl.ws.close();
    await fetch(`http://127.0.0.1:${port}/json/close/${optExclTab.id}`).catch(() => {});
    const afterExclAdd = await evalSw(`(async()=>{ return { count: sessionsMap.size, offOpen: await hasOffscreenDocument(), badge: await chrome.action.getBadgeText({ tabId: ${tabId1} }), reason: lastStopByTab.get(${tabId1}) || '' }; })()`);
    const audioAfterExcl = await evalPage(c0, `(() => { const a = document.querySelector('#a'); return a ? { paused: a.paused, muted: a.muted } : null; })()`);
    await evalSw(`(async()=>{ const st = await loadSettings(); st.excludedSites = crDefaultExclusions(); await persistSettings(st); })()`);
    check(suiteName, 'adding-active-host-to-exclusions-stops-nonforced-capture',
      afterExclAdd.count === 0 && afterExclAdd.offOpen === false && afterExclAdd.badge === '' &&
      afterExclAdd.reason === 'excluded' && audioAfterExcl && audioAfterExcl.paused === false,
      { afterExclAdd, audioAfterExcl });

    // Перезапуск захвата на tabId1 для теста 10 (same-origin / cross-origin)
    await c0.send('Page.bringToFront');
    await evalPage(c0, `document.querySelector('#a').play().catch(()=>{})`);
    await sleep(250);
    const t1ReTarget = await activeTabForUrl('/player.html');
    await triggerPopupAndRun(
      t1ReTarget.targetId,
      `(() => { document.getElementById('captureBtn').click(); return true; })()`,
      `(async()=>{ const s = sessionsMap.get(${tabId1}); if(!s) return false; const o = await chrome.runtime.sendMessage({ type: 'offscreen:state', tabId: ${tabId1} }).catch(()=>null); return !!(o && o.active); })()`
    );
    await sleep(300);

    // 10. Same-origin navigation preserves capture; Cross-origin navigation stops capture automatically
    await c0.send('Page.bringToFront');
    await c0.send('Page.navigate', { url: srv.A + '/player2.html' });
    await sleep(700);
    await evalPage(c0, `document.querySelector('#a').play().catch(()=>{})`);
    await sleep(400);
    const stSameNav = await evalSw(`chrome.runtime.sendMessage({ type: 'offscreen:state', tabId: ${tabId1} })`);
    await c0.send('Page.navigate', { url: srv.B + '/' });
    await sleep(700);
    const stCrossNav = await evalSw(`(async()=>{ return { activeCount: sessionsMap.size, badge: await chrome.action.getBadgeText({ tabId: ${tabId1} }), offOpen: await hasOffscreenDocument(), reason: lastStopByTab.get(${tabId1}) || '' }; })()`);
    const crossAudioSnap = await evalPage(c0, `(() => { const a = document.querySelector('#a'); return a ? { paused: a.paused, muted: a.muted } : null; })()`);
    check(suiteName, 'same-origin-keeps-capture-and-cross-origin-stops-fail-open',
      stSameNav.active === true && stSameNav.reduction <= -5 &&
      stCrossNav.activeCount === 0 && stCrossNav.offOpen === false && stCrossNav.badge === '' &&
      (stCrossNav.reason === 'origin_revoked' || stCrossNav.reason === 'origin_changed') &&
      crossAudioSnap && crossAudioSnap.muted === false,
      { stSameNav, stCrossNav, crossAudioSnap });

    // 11. Stop restores native audio without reload + SW reconcile after offscreen failure + P0.1 start-race + P0.2 emergency reset
    await c0.send('Page.navigate', { url: srv.A + '/player.html' });
    await sleep(600);
    await evalPage(c0, `document.querySelector('#a').play().catch(()=>{})`);
    await sleep(300);
    const t3Target = await activeTabForUrl('/player.html');

    // 11a. P0.1: Смена origin в момент async startTabSession + конкурентный start/stop не оставляют orphan capture
    const raceSid1 = await triggerPopupAndRun(
      t3Target.targetId,
      `(async () => new Promise(r => chrome.tabCapture.getMediaStreamId({ targetTabId: ${tabId1} }, r)))()`
    );
    const raceNavRes = await evalSw(`(async()=>{
      const origEnsure = ensureOffscreenDocument;
      let sawPending = false;
      ensureOffscreenDocument = async () => {
        sawPending = pendingStarts.has(${tabId1}) && hasActiveOrPending();
        await new Promise(r => setTimeout(r, 220));
        return origEnsure();
      };
      try {
        const pStart = startTabSession({ tabId: ${tabId1}, streamId: ${JSON.stringify(raceSid1)}, url: '${srv.A}/player.html', force: false });
        setTimeout(() => { chrome.tabs.update(${tabId1}, { url: '${srv.B}/' }).catch(()=>{}); }, 40);
        const res = await pStart;
        await new Promise(r => setTimeout(r, 350));
        const capTabs = await new Promise(r => chrome.tabCapture.getCapturedTabs(r));
        return { res, sawPending, activeCount: sessionsMap.size, pendingCount: pendingStarts.size, offOpen: await hasOffscreenDocument(), capActive: capTabs.filter(t => t.status === 'active').length };
      } finally {
        ensureOffscreenDocument = origEnsure;
      }
    })()`);
    await c0.send('Page.navigate', { url: srv.A + '/player.html' });
    await sleep(600);
    await evalPage(c0, `document.querySelector('#a').play().catch(()=>{})`);
    await sleep(250);
    const t3Target2 = await activeTabForUrl('/player.html');
    const raceSid2 = await triggerPopupAndRun(
      t3Target2.targetId,
      `(async () => new Promise(r => chrome.tabCapture.getMediaStreamId({ targetTabId: ${tabId1} }, r)))()`
    );
    const raceStopRes = await evalSw(`(async()=>{
      const origEnsure = ensureOffscreenDocument;
      ensureOffscreenDocument = async () => {
        await new Promise(r => setTimeout(r, 220));
        return origEnsure();
      };
      try {
        const pStart = startTabSession({ tabId: ${tabId1}, streamId: ${JSON.stringify(raceSid2)}, url: '${srv.A}/player.html', force: false });
        const [rStart, rStop] = await Promise.all([pStart, new Promise(r => setTimeout(() => stopTabSession(${tabId1}, 'user_stop').then(r), 40))]);
        await new Promise(r => setTimeout(r, 200));
        const capTabs = await new Promise(r => chrome.tabCapture.getCapturedTabs(r));
        return { rStart, rStop, activeCount: sessionsMap.size, pendingCount: pendingStarts.size, offOpen: await hasOffscreenDocument(), capActive: capTabs.filter(t => t.status === 'active').length };
      } finally {
        ensureOffscreenDocument = origEnsure;
      }
    })()`);
    check(suiteName, 'p0-1-start-race-origin-change-and-concurrent-stop-no-orphan',
      raceNavRes.sawPending === true && raceNavRes.res.ok === false && raceNavRes.activeCount === 0 &&
      raceNavRes.pendingCount === 0 && raceNavRes.offOpen === false && raceNavRes.capActive === 0 &&
      raceStopRes.rStart.ok === false && raceStopRes.activeCount === 0 && raceStopRes.pendingCount === 0 &&
      raceStopRes.offOpen === false && raceStopRes.capActive === 0,
      { raceNavRes, raceStopRes });

    // 11b. Неожиданная гибель offscreen -> reconcileState() fail-open + 2-вкладочный аварийный сброс при отказе offscreen:stop
    await triggerPopupAndRun(
      t3Target2.targetId,
      `(() => { document.getElementById('captureBtn').click(); return true; })()`,
      `(async()=>{ const s = sessionsMap.get(${tabId1}); if(!s) return false; const o = await chrome.runtime.sendMessage({ type: 'offscreen:state', tabId: ${tabId1} }).catch(()=>null); return !!(o && o.active); })()`
    );
    await sleep(200);
    await evalSw(`(async()=>{ await chrome.offscreen.closeDocument(); initPromise = null; await ensureInit(); })()`);
    await sleep(300);
    const afterOffCrash = await evalSw(`(async()=>{ return { count: sessionsMap.size, badge: await chrome.action.getBadgeText({ tabId: ${tabId1} }), off: await hasOffscreenDocument() }; })()`);
    const pagePlayingAfterCrash = await evalPage(c0, `(() => { const a = document.querySelector('#a'); return { paused: a.paused, t: +a.currentTime.toFixed(2), muted: a.muted }; })()`);
    check(suiteName, 'offscreen-crash-reconciles-cleanly-and-keeps-native-audio',
      afterOffCrash.count === 0 && afterOffCrash.badge === '' && afterOffCrash.off === false && pagePlayingAfterCrash.paused === false,
      { afterOffCrash, pagePlayingAfterCrash });

    // Clean Start -> Stop roundtrip without reload + SW reconcile (valid + cross-origin/orphan) + Emergency Reset on 2 tabs
    console.log(`[${suiteName}] step 12a: re-start capture after offscreen crash...`);
    await triggerPopupAndRun(
      t3Target2.targetId,
      `(() => { document.getElementById('captureBtn').click(); return true; })()`,
      `(async()=>{ const s = sessionsMap.get(${tabId1}); if(!s) return false; const o = await chrome.runtime.sendMessage({ type: 'offscreen:state', tabId: ${tabId1} }).catch(()=>null); return !!(o && o.active); })()`
    );
    await sleep(250);
    const reSwSt = await evalSw(`(async()=>{ return { badge: await chrome.action.getBadgeText({ tabId: ${tabId1} }), off: await chrome.runtime.sendMessage({ type: 'offscreen:state', tabId: ${tabId1} }) }; })()`);
    console.log(`[${suiteName}] step 12b: simulate SW memory wipe -> reconcileState() with live offscreen...`);
    const swRevived = await evalSw(`(async()=>{
      sessionsMap = new Map();
      initPromise = null;
      await ensureInit();
      return { count: sessionsMap.size, hasTab: sessionsMap.has(${tabId1}) };
    })()`);
    console.log(`[${suiteName}] step 12c: neutral EME event + clean Stop...`);
    await evalPage(c0, `document.querySelector('#a').dispatchEvent(new Event('encrypted'))`);
    await sleep(200);
    await triggerPopupAndRun(
      t3Target2.targetId,
      `(() => { document.getElementById('captureBtn').click(); return true; })()`,
      `(async()=>{ return sessionsMap.size === 0 && !(await hasOffscreenDocument()); })()`
    );
    await sleep(250);
    const finalOff = await evalSw(`(async()=>{ return { count: sessionsMap.size, offOpen: await hasOffscreenDocument(), capTabs: await new Promise(r=>chrome.tabCapture.getCapturedTabs(r)) }; })()`);
    const finalEl = await evalPage(c0, `(() => { const a = document.querySelector('#a'); return { paused: a.paused, muted: a.muted, t: +a.currentTime.toFixed(2) }; })()`);
    check(suiteName, 'stop-restores-native-without-reload-and-sw-reconciles-live-session',
      reSwSt.off && reSwSt.off.active === true && reSwSt.badge === 'ON' &&
      swRevived.count === 1 && swRevived.hasTab === true &&
      finalOff.count === 0 && finalOff.offOpen === false &&
      finalOff.capTabs.filter(t => t.status === 'active').length === 0 &&
      finalEl.paused === false && finalEl.muted === false,
      { reSwSt, swRevived, finalOff, finalEl });

    // 12d. P0.2: SW restart с cross-origin/orphan capture + Аварийный сброс при отказе offscreen:stop на 2 вкладках
    await triggerPopupAndRun(
      t3Target2.targetId,
      `(() => { document.getElementById('captureBtn').click(); return true; })()`,
      `(async()=>{ const s = sessionsMap.get(${tabId1}); if(!s) return false; const o = await chrome.runtime.sendMessage({ type: 'offscreen:state', tabId: ${tabId1} }).catch(()=>null); return !!(o && o.active); })()`
    );
    const swOrphanCleaned = await evalSw(`(async()=>{
      await chrome.storage.session.set({ [AC_CR_SESSION_KEY]: {} });
      sessionsMap = new Map();
      initPromise = null;
      await ensureInit();
      const capTabs = await new Promise(r => chrome.tabCapture.getCapturedTabs(r));
      return { count: sessionsMap.size, offOpen: await hasOffscreenDocument(), capActive: capTabs.filter(t => t.status === 'active').length };
    })()`);
    // Тест 2 вкладок + отказ индивидуального offscreen:stop -> emergencyResetOffscreen сбрасывает обе
    await triggerPopupAndRun(
      t3Target2.targetId,
      `(() => { document.getElementById('captureBtn').click(); return true; })()`,
      `(async()=>{ const s = sessionsMap.get(${tabId1}); if(!s) return false; const o = await chrome.runtime.sendMessage({ type: 'offscreen:state', tabId: ${tabId1} }).catch(()=>null); return !!(o && o.active); })()`
    );
    const tab3Res = await evalSw(`chrome.tabs.create({ url: '${srv.A}/nocors.html', active: true })`);
    const tabId3 = tab3Res.id;
    await sleep(700);
    const list3 = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    const p3Info = list3.find(t => t.url === srv.A + '/nocors.html');
    const c3 = await cdp(p3Info.webSocketDebuggerUrl);
    await evalPage(c3, `document.querySelector('#a').play().catch(()=>{})`);
    await sleep(250);
    const t3New = await activeTabForUrl('/nocors.html');
    await triggerPopupAndRun(
      t3New.targetId,
      `(() => { document.getElementById('captureBtn').click(); return true; })()`,
      `(async()=>{ const s = sessionsMap.get(${tabId3}); if(!s) return false; const o = await chrome.runtime.sendMessage({ type: 'offscreen:state', tabId: ${tabId3} }).catch(()=>null); return !!(o && o.active); })()`
    );
    const emergRes = await evalSw(`(async()=>{
      const origSend = chrome.runtime.sendMessage.bind(chrome.runtime);
      let injected = false;
      chrome.runtime.sendMessage = (m, ...rest) => {
        if (m && m.type === 'offscreen:stop' && !injected) {
          injected = true;
          return Promise.resolve({ ok: false, reason: 'sim_stop_fail' });
        }
        return origSend(m, ...rest);
      };
      try {
        await stopTabSession(${tabId1}, 'user_stop');
      } finally {
        chrome.runtime.sendMessage = origSend;
      }
      const capTabs = await new Promise(r => chrome.tabCapture.getCapturedTabs(r));
      return {
        injected,
        count: sessionsMap.size,
        offOpen: await hasOffscreenDocument(),
        reason3: lastStopByTab.get(${tabId3}) || '',
        badge3: await chrome.action.getBadgeText({ tabId: ${tabId3} }),
        capActive: capTabs.filter(t => t.status === 'active').length,
      };
    })()`);
    const t3Native = await evalPage(c3, `(() => { const a = document.querySelector('#a'); return a ? { paused: a.paused, muted: a.muted } : null; })()`);
    await evalSw(`chrome.tabs.remove(${tabId3})`);
    c3.ws.close();
    await sleep(300);
    check(suiteName, 'p0-2-sw-orphan-cleanup-and-emergency-reset-on-stop-failure',
      swOrphanCleaned.count === 0 && swOrphanCleaned.offOpen === false && swOrphanCleaned.capActive === 0 &&
      emergRes.injected === true && emergRes.count === 0 && emergRes.offOpen === false &&
      emergRes.reason3 === 'offscreen_reset' && emergRes.badge3 === '' && emergRes.capActive === 0 &&
      t3Native && t3Native.paused === false,
      { swOrphanCleaned, emergRes, t3Native });

    // 13. Exclusions default (added custom host or built-in) blocks Start until explicit Force click
    await evalSw(`(async()=>{
      const st = await loadSettings();
      st.excludedSites = crCleanHostList([...crEffectiveExclusions(st), '127.0.0.2']);
      await persistSettings(st);
    })()`);
    await c0.send('Page.navigate', { url: srv.B + '/' });
    await sleep(600);
    await evalPage(c0, `document.querySelector('#a').play().catch(()=>{})`);
    await sleep(300);
    const tExclTarget = await activeTabForUrl('127.0.0.2');
    const exclCheck = await triggerPopupAndRun(
      tExclTarget.targetId,
      `(() => {
        const dis = document.getElementById('captureBtn').disabled;
        const forceVis = !document.getElementById('forceBtn').hidden;
        document.getElementById('forceBtn').click();
        return { dis, forceVis };
      })()`,
      `(async()=>{ const s = sessionsMap.get(${tabId1}); if(!s) return false; const o = await chrome.runtime.sendMessage({ type: 'offscreen:state', tabId: ${tabId1} }).catch(()=>null); return !!(o && o.active); })()`
    );
    await sleep(250);
    const forceSt = await evalSw(`(async()=>{ return { activeCount: sessionsMap.size, off: await chrome.runtime.sendMessage({ type: 'offscreen:state', tabId: ${tabId1} }) }; })()`);
    await evalSw(`(async()=>{ await stopTabSession(${tabId1}, 'user_stop'); const st = await loadSettings(); st.excludedSites = crDefaultExclusions(); await persistSettings(st); })()`);
    check(suiteName, 'excluded-site-requires-explicit-force-to-capture',
      exclCheck.dis === true && exclCheck.forceVis === true && forceSt.activeCount === 1 && forceSt.off.active === true,
      { exclCheck, forceSt });

    bCdp.ws.close();
    sw.ws.close();
    c0.ws.close();
  } finally {
    try { proc.kill(); } catch {}
    await sleep(600);
    try { fs.rmSync(prof, { recursive: true, force: true }); } catch {}
  }
}

const srv = await startServers();
const sha256 = createHash('sha256').update(fs.readFileSync(path.join(ROOT, 'dist-release', `audio-compressor-everywhere-${CR_VER}-chromium-mv3.zip`))).digest('hex');
try {
  await runBrowserSuite('chromium-159-unpacked-mv3', CHROMIUM_BIN, 9570, srv, true);
  await runBrowserSuite('edge-159-mv3', EDGE_BIN, 9571, srv, false);
  const summary = { version: CR_VER, zipSha256: sha256, total: results.length, failed, metrics: suiteMetrics, reqCounts: srv.reqCounts, results };
  console.log('\nSUMMARY:', JSON.stringify({ version: CR_VER, zipSha256: sha256, total: results.length, failed, metrics: suiteMetrics }));
  if (process.env.ACE_CR_REPORT) fs.writeFileSync(process.env.ACE_CR_REPORT, JSON.stringify(summary, null, 2) + '\n');
} finally {
  srv.close();
}
process.exit(failed ? 1 : 0);
