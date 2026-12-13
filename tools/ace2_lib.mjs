/* Запуск изолированного тестового Firefox + минимальный WebDriver BiDi-клиент.
 *
 * Изоляция звука — на уровне браузера, а не страницы (ТЗ ACE 2.0 §7).
 * Во временном профиле user.js выставляет
 *   media.cubeb.force_mock_context = true → вместо аудиоустройства Firefox
 *                                           использует внутрипроцессный mock-бэкенд
 *                                           cubeb: Web Audio работает, ОС-устройство
 *                                           вывода не открывается вообще;
 *   media.volume_scale = 0.0              → громкость медиаэлементов дополнительно в ноль.
 * (media.cubeb.force_null_context не подходит: без аудиоконтекста Web Audio
 * в Firefox не запускается, и компрессию проверить нельзя.)
 *
 * Доказательство ДО первого play() (proveIsolation), из работающего экземпляра:
 *   1) префы читаются через chrome-привилегии;
 *   2) mock-бэкенд создаёт устройства с именами «Fake Audio Input … (PREFERRED)»,
 *      которых иначе не бывает — страница видит их через enumerateDevices();
 *   3) AudioContext доходит до state 'running'.
 * Любое из условий не выполнено — тест не запускается. Эти шаги сами по себе
 * беззвучны: enumerateDevices ничего не играет, пустой AudioContext выдаёт тишину.
 *
 * Процессы: только собственные. Убиваются лишь firefox.exe, в командной строке
 которых есть имя нашего временного профиля; экземпляр владельца не трогается.
 */
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

export const FIREFOX = process.env.ACE_FIREFOX || 'C:\\Program Files\\Mozilla Firefox\\firefox.exe';

/* Префы тестового профиля. Первые три — изоляция физического вывода и её доказательство. */
// ACE2_PROMPTS=1: не отключать диалог host-разрешений (проверка настоящего пути)
const NO_PROMPTS = process.env.ACE2_PROMPTS ? [] : [['extensions.webextOptionalPermissionPrompts', false]];

export const PREFS = [
  ['media.cubeb.force_mock_context', true],
  ['media.volume_scale', '"0.0"'],
  ['media.navigator.permission.disabled', true], // метки устройств видны без запроса
  ['media.autoplay.default', 0],
  ['media.autoplay.blocking_policy', 0],
  ['media.autoplay.block_webaudio', false],
  ...NO_PROMPTS,
  ['devtools.debugger.remote-enabled', true],
  ['devtools.debugger.prompt-connection', false],
];

export const withTimeout = (p, ms, label) =>
  Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(`TIMEOUT ${ms}ms: ${label}`)), ms))]);

export function flushLog(msg) {
  fs.writeSync(1, `[${new Date().toISOString().slice(11, 19)}] ${msg}\n`);
}

function bidi(wsUrl) {
  const ws = new WebSocket(wsUrl);
  const ready = new Promise((res, rej) => {
    ws.onopen = res;
    ws.onerror = () => rej(new Error('ws: ' + wsUrl));
  });
  let mid = 0;
  const pend = new Map();
  ws.onmessage = ev => {
    const m = JSON.parse(ev.data);
    if (m.id && pend.has(m.id)) {
      pend.get(m.id)(m);
      pend.delete(m.id);
    }
  };
  const cmd = (method, params = {}) =>
    new Promise((res, rej) => {
      const i = ++mid;
      pend.set(i, m => {
        if (m.type === 'error') rej(new Error(`${method}: ${m.error || ''} ${m.message || ''}`.trim()));
        else res(m.result);
      });
      ws.send(JSON.stringify({ id: i, method, params }));
    });
  return { ready, cmd, ws };
}

/* BiDi remote value → обычный JS (объекты приходят списком пар [ключ, значение]). */
function digValue(r) {
  const toJS = v => {
    if (!v || typeof v !== 'object') return v;
    switch (v.type) {
      case 'null':
        return null;
      case 'undefined':
        return undefined;
      case 'array':
        return (v.value || []).map(toJS);
      case 'object': {
        const o = {};
        for (const [k, rv] of v.value || []) o[k] = toJS(rv);
        return o;
      }
      default:
        return v.value !== undefined ? v.value : v;
    }
  };
  let v = r;
  let i = 0;
  while (v && typeof v === 'object' && !('value' in v) && 'result' in v && i < 5) {
    v = v.result;
    i++;
  }
  return toJS(v);
}

/** Остановить только наши firefox.exe — по уникальному имени временного профиля. */
export function killOwnFirefox(profile) {
  const tag = path.basename(profile);
  if (!tag.startsWith('ace2-profile-')) throw new Error('refusing to kill: not an ace2 temp profile');
  const ps1 = path.join(os.tmpdir(), `ace2-kill-${process.pid}.ps1`);
  fs.writeFileSync(
    ps1,
    "Get-CimInstance Win32_Process -Filter \"Name='firefox.exe'\" | " +
      `Where-Object { $_.CommandLine -like '*${tag}*' } | ` +
      'ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }\n',
  );
  try {
    execFileSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps1], { stdio: 'ignore' });
  } catch {}
  try {
    fs.unlinkSync(ps1);
  } catch {}
}

export async function launch({ port = 9452, extraPrefs = [], profile: existingProfile = null } = {}) {
  const profile = existingProfile || fs.mkdtempSync(path.join(os.tmpdir(), 'ace2-profile-'));
  fs.writeFileSync(
    path.join(profile, 'user.js'),
    [...PREFS, ...extraPrefs].map(([k, v]) => `user_pref("${k}", ${v});`).join('\n') + '\n',
  );
  const proc = spawn(
    FIREFOX,
    ['-profile', profile, '-no-remote', '-headless', `--remote-debugging-port=${port}`, 'about:blank'],
    { stdio: 'ignore', env: { ...process.env, MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: '1' } },
  );

  let conn = null;
  try {
    const deadline = Date.now() + 60000;
    while (!conn) {
      if (Date.now() > deadline) throw new Error('BiDi-эндпоинт Firefox не появился за 60 с');
      const c = bidi(`ws://127.0.0.1:${port}/session`);
      try {
        await withTimeout(c.ready, 2500, 'ws open');
        conn = c;
      } catch {
        try {
          c.ws.close();
        } catch {}
        await sleep(700);
      }
    }
    await withTimeout(
      conn.cmd('session.new', { capabilities: { alwaysMatch: { acceptInsecureCerts: true } } }),
      30000,
      'session.new',
    );

    const evaluate = async (context, expression, timeoutMs = 20000) => {
      const r = await withTimeout(
        conn.cmd('script.evaluate', { expression, target: { context }, awaitPromise: true }),
        timeoutMs,
        'script.evaluate',
      );
      if (r.type === 'exception') {
        const e = r.exceptionDetails || {};
        return { __exception: (e.exception && (e.exception.description || e.exception.value)) || e.text || 'exception' };
      }
      return digValue(r);
    };
    const contexts = async () => {
      const tree = await conn.cmd('browsingContext.getTree', {});
      const out = [];
      const walk = c => {
        out.push(c);
        for (const ch of c.children || []) walk(ch);
      };
      for (const c of tree.contexts || []) walk(c);
      return out;
    };
    const findContext = async url => (await contexts()).find(c => c.url.startsWith(url));
    const navigate = async (context, url, wait = 'complete') => {
      await withTimeout(conn.cmd('browsingContext.navigate', { url, context, wait }), 30000, 'navigate ' + url);
    };
    const open = async url => {
      const r = await conn.cmd('browsingContext.create', { type: 'tab' });
      await navigate(r.context, url);
      return r.context;
    };

    return {
      conn,
      profile,
      proc,
      evaluate,
      contexts,
      findContext,
      navigate,
      open,
      close: async ({ keepProfile = false } = {}) => {
        try {
          await withTimeout(conn.cmd('browser.close', {}), 5000, 'browser.close');
        } catch {}
        await sleep(1200);
        killOwnFirefox(profile);
        await sleep(600);
        if (!keepProfile) {
          try {
            fs.rmSync(profile, { recursive: true, force: true, maxRetries: 6, retryDelay: 400 });
          } catch {}
        }
      },
    };
  } catch (e) {
    killOwnFirefox(profile);
    try {
      proc.kill();
    } catch {}
    try {
      fs.rmSync(profile, { recursive: true, force: true, maxRetries: 4 });
    } catch {}
    throw e;
  }
}

/* Изоляция физического вывода — доказывается ДО любого воспроизведения.
 * Ничего не играет: только чтение префов, список устройств и пустой AudioContext. */
export async function proveIsolation(run, silentCheckUrl = null) {
  const chromeCtx = await run.open('about:support');
  const prefs = await run.evaluate(
    chromeCtx,
    `(() => {
      const p = Services.prefs;
      return {
        hasServices: typeof Services !== 'undefined',
        mock: p.getBoolPref('media.cubeb.force_mock_context'),
        mockIsUser: p.prefHasUserValue('media.cubeb.force_mock_context'),
        volumeScale: p.getStringPref('media.volume_scale'),
        volumeScaleIsUser: p.prefHasUserValue('media.volume_scale'),
        prompts: p.getBoolPref('extensions.webextOptionalPermissionPrompts'),
        version: Services.appinfo.version,
      };
    })()`,
  );
  // префы не подтвердили mock — устройства не открываем вовсе (иначе getUserMedia
  // на настоящем бэкенде тронул бы физический микрофон)
  if (!prefs || prefs.__exception || prefs.mock !== true || prefs.mockIsUser !== true || Number(prefs.volumeScale) !== 0 || prefs.volumeScaleIsUser !== true) {
    return { ok: false, proof: { prefs, stopped: 'mock-бэкенд не подтверждён профилем — устройства не открывались' }, ctx: chromeCtx };
  }
  const pageCtx = await run.open(silentCheckUrl || 'http://127.0.0.1/embed.html');
  const runtime = await run.evaluate(
    pageCtx,
    `(async () => {
      const out = { devices: [], devicesAfterGum: [] };
      const list = async () => { try { return (await navigator.mediaDevices.enumerateDevices()).map(d => ({ kind: d.kind, label: d.label, id: d.deviceId })); } catch (e) { return 'ERR ' + String(e); } };
      out.secure = window.isSecureContext;
      out.hasMD = !!navigator.mediaDevices;
      out.devices = await list();
      try { const s = await navigator.mediaDevices.getUserMedia({ audio: true }); out.gum = 'ok ' + s.getAudioTracks().length; s.getTracks().forEach(t => t.stop()); } catch (e) { out.gum = 'ERR ' + String(e); }
      out.devicesAfterGum = await list();
      try {
        const ac = new AudioContext();
        out.webAudioStart = ac.state;
        await Promise.race([ac.resume(), new Promise(r => setTimeout(r, 2500))]);
        out.webAudio = ac.state;
        out.latency = { base: ac.baseLatency, out: ac.outputLatency };
        await ac.close();
      } catch (e) { out.webAudioError = String(e); }
      return out;
    })()`,
  );
  // имена фиктивных устройств, которые создаёт только mock-бэкенд cubeb (CubebUtils.cpp)
  const all = runtime && Array.isArray(runtime.devices) ? runtime.devices.concat(Array.isArray(runtime.devicesAfterGum) ? runtime.devicesAfterGum : []) : [];
  const fakeIn = runtime && Array.isArray(runtime.devices) && all.some(d => d && d.kind === 'audioinput' && /Fake Audio Input 2 \(PREFERRED\)/.test(d.label));
  const fakeOut = all.some(d => d && d.kind === 'audiooutput' && /Fake Audio Output 1 \(PREFERRED\)/.test(d.label));
  const ok =
    !!prefs &&
    !prefs.__exception &&
    prefs.hasServices === true &&
    prefs.mock === true &&
    prefs.mockIsUser === true &&
    Number(prefs.volumeScale) === 0 &&
    prefs.volumeScaleIsUser === true &&
    (process.env.ACE2_PROMPTS || prefs.prompts === false) &&
    !!runtime &&
    !runtime.__exception &&
    fakeIn &&
    fakeOut &&
    runtime.webAudio === 'running';
  return {
    ok: !!ok,
    proof: { prefs, devices: runtime && runtime.devices, devicesAfterGum: runtime && runtime.devicesAfterGum, gum: runtime && runtime.gum, webAudio: runtime && runtime.webAudio, latency: runtime && runtime.latency, fakeInputSeen: !!fakeIn, fakeOutputSeen: !!fakeOut },
    ctx: chromeCtx,
    page: pageCtx,
  };
}

/* Внутренний UUID установленного временного дополнения — для moz-extension:// URL.
 * Соответствие «ID → UUID» Firefox держит в префе extensions.webextensions.uuids;
 * читаем в chrome-контексте (about:support). Заодно — выданные host-разрешения. */
export async function extensionUuid(run, chromeCtx, addonId) {
  const r = await run.evaluate(
    chromeCtx,
    `(async () => {
       const { AddonManager } = ChromeUtils.importESModule('resource://gre/modules/AddonManager.sys.mjs');
       const a = await AddonManager.getAddonByID(${JSON.stringify(addonId)});
       const map = JSON.parse(Services.prefs.getStringPref('extensions.webextensions.uuids', '{}'));
       // выданные host-разрешения — из хранилища самого менеджера расширений
       // (AddonManager.userPermissions для временного дополнения отдаёт пусто)
       const { ExtensionPermissions } = ChromeUtils.importESModule('resource://gre/modules/ExtensionPermissions.sys.mjs');
       const granted = await ExtensionPermissions.get(${JSON.stringify(addonId)});
       return a
         ? { uuid: map[${JSON.stringify(addonId)}] || null, version: a.version,
             perms: granted ? granted.origins : null, optional: (a.optionalPermissions && a.optionalPermissions.origins) || [] }
         : null;
     })()`,
  );
  return r && !r.__exception ? r : null;
}

/* Доверенный клик по элементу в центре вкладки (реальный жест пользователя). */
export async function trustedClick(run, context, selector) {
  const rect = await run.evaluate(
    context,
    `(() => { const e = document.querySelector(${JSON.stringify(selector)}); if (!e) return null;
       const r = e.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height }; })()`,
  );
  if (!rect || !rect.w || !rect.h) throw new Error('element not visible: ' + selector);
  const origin = 'viewport';
  const actions = [
    { type: 'pointerMove', origin, x: Math.round(rect.x), y: Math.round(rect.y) },
    { type: 'pointerDown', button: 0 },
    { type: 'pointerUp', button: 0 },
  ];
  await run.conn.cmd('input.performActions', {
    context,
    actions: [{ type: 'pointer', id: 'mouse', parameters: { pointerType: 'mouse' }, actions }],
  });
  await run.conn.cmd('input.releaseActions', { context });
}
