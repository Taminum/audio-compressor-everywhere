/* Предполётная проверка тестового стенда ACE 2.0 — БЕЗ ЗВУКА и без медиа.
 *
 * Проверяет, что на этой машине вообще возможен безопасный прогон приёмки:
 *   1) headless Firefox стартует с временным профилем и BiDi отвечает;
 *   2) префы изоляции читаются из работающего экземпляра (chrome-привилегии);
 *   3) расширение ставится из ZIP;
 *   4) попап открывается вкладкой и отвечает.
 * Если п.2 не подтверждается — приёмку с воспроизведением запускать нельзя.
 *
 *   node tools/ace2_preflight.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { launch, proveIsolation, extensionUuid, flushLog as log, killOwnFirefox } from './ace2_lib.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'reports', 'ace2-preflight.json');
const PORT = 9452;
const A = 'http://127.0.0.1';

const out = { date: new Date().toISOString(), steps: [] };
const step = (name, data) => {
  out.steps.push({ name, ...data });
  log(`${data.ok ? 'OK  ' : 'FAIL'} ${name}${data.note ? ' — ' + data.note : ''}`);
};

let run = null;
let stand = null;
let workDir = null;
const watchdog = setTimeout(() => {
  log('HARD TIMEOUT — останавливаю всё');
  if (stand) stand.kill();
  if (run) {
    killOwnFirefox(run.profile);
    try {
      run.proc.kill();
    } catch {}
  }
  process.exit(2);
}, 150000);

try {
  stand = spawn('python', ['-I', path.join(ROOT, 'tools', 'ace2_stand.py')], { stdio: 'ignore' });
  let up = false;
  for (let i = 0; i < 12 && !up; i++) {
    await sleep(400);
    try {
      up = (await fetch(A + '/embed.html')).ok;
    } catch {}
  }
  step('stand', { ok: up, note: 'http://127.0.0.1 + http://127.0.0.2' });
  if (!up) throw new Error('стенд не поднялся');

  run = await launch({ port: PORT });
  step('firefox', { ok: true, note: 'headless, временный профиль, BiDi на :' + PORT });

  const iso = await proveIsolation(run);
  step('isolation', {
    ok: iso.ok,
    note: iso.ok ? 'mock-бэкенд cubeb (Fake Audio Input …), volume_scale=0, Web Audio running — подтверждено из экземпляра' : 'изоляция НЕ подтверждена',
    proof: iso.proof,
  });
  out.isolation = iso;
  if (!iso.ok) throw new Error('изоляция физического вывода не доказана — воспроизведение запрещено');

  const ver = JSON.parse(fs.readFileSync(path.join(ROOT, 'src', 'version.json'), 'utf8')).version;
  const zip = path.join(ROOT, 'dist-release', `audio-compressor-everywhere-${ver}-firefox.zip`);
  // XPI не удаляем до закрытия браузера: Firefox дочитывает из него файлы дополнения
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ace2-preflight-'));
  const xpi = path.join(workDir, 'ace2-preflight.xpi');
  fs.copyFileSync(zip, xpi);
  const ext = await run.conn.cmd('webExtension.install', { extensionData: { type: 'path', path: xpi } });
  out.extensionId = ext.extension;
  step('install', { ok: !!ext.extension, note: String(ext.extension) });
  const info = await extensionUuid(run, iso.ctx, ext.extension);
  out.extensionInfo = info;
  step('uuid', { ok: !!(info && info.uuid), note: JSON.stringify(info) });
  if (!info || !info.uuid) throw new Error('не получен UUID расширения');
  const base = `moz-extension://${info.uuid}/popup/popup.html`;

  const target = await run.open(A + '/embed.html'); // без медиа: только iframe about:blank
  const popup = await run.open(base);
  const tabId = await run.evaluate(
    popup,
    `(async () => { const tabs = await browser.tabs.query({});
       for (const x of tabs) {
         if (x.id === undefined) continue;
         try { const f = await browser.webNavigation.getFrame({ tabId: x.id, frameId: 0 });
               if (f && f.url.startsWith('http://127.0.0.1/embed.html')) return x.id; } catch {}
       }
       return null; })()`,
  );
  step('tabId', { ok: Number.isInteger(tabId), note: String(tabId) });
  await run.navigate(popup, `${base}?tabId=${tabId}`);
  await sleep(1300);
  const st = await run.evaluate(
    popup,
    `({ status: document.querySelector('#statusText').textContent,
        site: document.querySelector('#siteHost').textContent,
        btn: document.querySelector('#siteBtn').textContent,
        siteRowHidden: document.querySelector('#siteRow').hidden,
        noticeHidden: document.querySelector('#notice').hidden })`,
  );
  out.popup = st;
  step('popup', {
    ok: !st.__exception && !!st.status && st.siteRowHidden === false && !!st.btn,
    note: JSON.stringify(st),
  });
} catch (e) {
  out.error = String((e && e.message) || e);
  step('fatal', { ok: false, note: out.error });
} finally {
  clearTimeout(watchdog);
  if (run) await run.close();
  if (stand) stand.kill();
  if (workDir) { try { fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 400 }); } catch {} }
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2) + '\n');
  log('отчёт: ' + OUT);
  process.exit(out.error ? 1 : 0);
}
