/* Модульные проверки без браузера: правила белого списка (src/sites.js)
 * и сборка движка. Ничего не воспроизводит.
 *
 *   node tools/ace2_unit.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const AceSites = require(path.join(ROOT, 'src', 'sites.js'));
const AcePresets = require(path.join(ROOT, 'src', 'core', 'presets.js'));
const AceMp4AudioDemux = require(path.join(ROOT, 'src', 'core', 'mp4_audio_demux.js'));

let failed = 0;
const check = (name, ok, detail) => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail !== undefined ? ' — ' + JSON.stringify(detail) : ''}`);
  if (!ok) failed++;
};
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/* --- originOf: только точные http(s)-origin --- */
check('originOf https', AceSites.originOf('https://example.com/a/b?x=1#h') === 'https://example.com');
check('originOf keeps non-default port', AceSites.originOf('http://127.0.0.1:8810/x') === 'http://127.0.0.1:8810');
check('originOf drops default port', AceSites.originOf('https://example.com:443/x') === 'https://example.com');
check('originOf scheme matters', AceSites.originOf('http://example.com') !== AceSites.originOf('https://example.com'));
for (const u of ['about:blank', 'file:///C:/x', 'moz-extension://u/p.html', 'data:text/html,x', 'ftp://example.com/', 'https://user:pw@example.com/', 'not a url', '', null, undefined, 42]) {
  check(`originOf rejects ${JSON.stringify(u)}`, AceSites.originOf(u) === null);
}

/* --- patternFor: без порта (Firefox не матчит паттерны с портом) --- */
check('patternFor default port', AceSites.patternFor('https://example.com') === 'https://example.com/*');
check('patternFor strips non-default port', AceSites.patternFor('http://127.0.0.1:8810') === 'http://127.0.0.1/*');
check('patternFor keeps scheme', AceSites.patternFor('https://example.com') === 'https://example.com/*' && AceSites.patternFor('http://example.com') === 'http://example.com/*');
check('patternFor subdomain stays exact host', AceSites.patternFor('https://player.example.com') === 'https://player.example.com/*');
check('patternFor ipv6', AceSites.patternFor('http://[::1]:8810') === 'http://[::1]/*');

/* --- clean / fromUserInput / hostOf --- */
check('clean dedupes and validates', eq(AceSites.clean(['https://a.com', 'https://a.com', 'chrome://x', 5, null, 'http://b.com:81/p']), ['https://a.com', 'http://b.com:81']));
check('clean non-array', eq(AceSites.clean(undefined), []) && eq(AceSites.clean('x'), []));
check('fromUserInput bare host → https', AceSites.fromUserInput('example.com') === 'https://example.com');
check('fromUserInput keeps explicit http + port', AceSites.fromUserInput('http://127.0.0.1:8810') === 'http://127.0.0.1:8810');
check('fromUserInput rejects junk', ['chrome://settings', '', '   ', 'http://', 'javascript:alert(1)'].every(x => AceSites.fromUserInput(x) === null));
check('hostOf', AceSites.hostOf('http://127.0.0.1:8810') === '127.0.0.1:8810' && AceSites.hostOf('https://a.com') === 'a.com');

/* --- списки сайтов: точное сравнение, поддомены отдельно --- */
const list = AceSites.clean(['https://example.com']);
check('subdomain is NOT covered by parent entry', !list.includes('https://player.example.com') && AceSites.originOf('https://player.example.com/x') === 'https://player.example.com');

/* --- исключения и пакетный разбор (2.1) --- */
check('DEFAULT_EXCLUSIONS includes youtube and twitch', AceSites.DEFAULT_EXCLUSIONS.includes('youtube.com') && AceSites.DEFAULT_EXCLUSIONS.includes('twitch.tv'));
check('hostEntry normalizes URL/host and rejects wildcards', AceSites.hostEntry('https://www.YouTube.com/watch') === 'www.youtube.com' && AceSites.hostEntry('*.youtube.com') === null && AceSites.hostEntry('chrome://x') === null);
check('isExcluded matches exact and subdomains, not substring', AceSites.isExcluded('https://music.youtube.com', ['youtube.com']) && !AceSites.isExcluded('https://notyoutube.com', ['youtube.com']));
const batch = AceSites.parseBatchOrigins('example.com, http://127.0.0.1:8080\n*.bad.com chrome://x');
check('parseBatchOrigins splits valid and invalid without wildcards', eq(batch.origins, ['https://example.com', 'http://127.0.0.1:8080']) && eq(batch.invalid, ['*.bad.com', 'chrome://x']));

/* --- CORS-мост (2.2): приватные сети, подписанные URL, пары --- */
check('isPrivateOrLocalHost blocks loopback/RFC1918/local', AceSites.isPrivateOrLocalHost('127.0.0.1') && AceSites.isPrivateOrLocalHost('192.168.1.1') && AceSites.isPrivateOrLocalHost('10.0.0.5') && AceSites.isPrivateOrLocalHost('localhost') && !AceSites.isPrivateOrLocalHost('cdn.example.com'));
check('hasSignedQuery catches token/sig/X-Amz-Signature', AceSites.hasSignedQuery('https://cdn.example.com/a.mp4?token=123') && AceSites.hasSignedQuery('https://cdn.example.com/a.mp4?X-Amz-Signature=abc') && !AceSites.hasSignedQuery('https://cdn.example.com/a.mp4?v=1'));
const pairs = AceSites.cleanPairs([
  { page: 'https://example.com', cdn: 'https://cdn.example.net' },
  { page: 'https://example.com', cdn: 'http://127.0.0.1' },
  { page: 'https://example.com', cdn: 'https://youtube.com' },
  { page: 'http://127.0.0.1', cdn: 'http://127.0.0.2' },
]);
check('cleanPairs blocks public→private and excluded origins, keeps valid pairs', pairs.length === 2 && pairs[0].cdn === 'https://cdn.example.net' && pairs[1].cdn === 'http://127.0.0.2', pairs);
check('normalizeBridgeUrl strips hash and rejects userinfo/non-http', AceSites.normalizeBridgeUrl('https://cdn.example.net/a.mp4?v=1#frag') === 'https://cdn.example.net/a.mp4?v=1' && AceSites.normalizeBridgeUrl('https://u:p@cdn.example.net/a.mp4') === null && AceSites.normalizeBridgeUrl('ftp://cdn.example.net/a.mp4') === null);
check('isStablePublicExactUrl rejects query and sensitive paths', AceSites.isStablePublicExactUrl('https://cdn.example.net/pub/tone.mp4') && !AceSites.isStablePublicExactUrl('https://cdn.example.net/pub/tone.mp4?v=1') && !AceSites.isStablePublicExactUrl('https://cdn.example.net/private/tone.mp4') && !AceSites.isStablePublicExactUrl('https://cdn.example.net/token/tone.mp4'));
check('normalizeCollectionPrefix rejects root /, wildcards, regex and sensitive paths', AceSites.normalizeCollectionPrefix('/pub-audio/') === '/pub-audio/' && AceSites.normalizeCollectionPrefix('/') === null && AceSites.normalizeCollectionPrefix('/pub/*') === null && AceSites.normalizeCollectionPrefix('/private/') === null && AceSites.normalizeCollectionPrefix('/a/../b/') === null);
const sessRules = AceSites.cleanBridgeRules([
  { page: 'https://example.com', cdn: 'https://cdn.example.net', url: 'https://cdn.example.net/a.mp4?v=1#top', persistence: 'session' },
  { page: 'https://example.com', cdn: 'https://cdn.example.net', url: 'https://cdn.example.net/a.mp4?token=secret', persistence: 'session' },
  { page: 'https://example.com', cdn: 'https://cdn.example.net', url: 'https://other.example.net/a.mp4', persistence: 'session' },
  { page: 'https://example.com', cdn: 'http://127.0.0.1', url: 'http://127.0.0.1/a.mp4', persistence: 'session' },
  { page: 'http://127.0.0.1', cdn: 'http://127.0.0.2', url: 'http://127.0.0.2/range/tone.mp4?m=1', persistence: 'session' },
  { page: 'http://127.0.0.1', cdn: 'http://127.0.0.2', url: 'http://127.0.0.1/redir-cookie/tone.mp4?file=1', persistence: 'session' },
], undefined, 'session');
check('cleanBridgeRules (session) enforces exact URL, strips hash, rejects token/mismatched/private, allows session page->cdn redirect', sessRules.length === 3 && sessRules[0].url === 'https://cdn.example.net/a.mp4?v=1' && sessRules[1].url === 'http://127.0.0.2/range/tone.mp4?m=1' && sessRules[2].allowRedirect === true, sessRules);
const locRules = AceSites.cleanBridgeRules([
  { page: 'https://example.com', cdn: 'https://cdn.example.net', scope: 'exact', action: 'allow', persistence: 'local', url: 'https://cdn.example.net/pub/tone.mp4' },
  { page: 'https://example.com', cdn: 'https://cdn.example.net', scope: 'exact', action: 'allow', persistence: 'local', url: 'https://cdn.example.net/pub/tone.mp4?q=1' },
  { page: 'https://example.com', cdn: 'https://cdn.example.net', scope: 'exact', action: 'allow', persistence: 'local', url: 'https://example.com/redir/tone.mp4' },
  { page: 'https://example.com', cdn: 'https://cdn.example.net', scope: 'collection', action: 'allow', persistence: 'local', pathPrefix: '/range/' },
  { page: 'https://example.com', cdn: 'https://cdn.example.net', scope: 'exact', action: 'block', persistence: 'local', url: 'https://cdn.example.net/range/blocked.mp4' },
], undefined, 'local');
check('cleanBridgeRules (local) rejects query and page-redirect exact, allows collection prefix and block', locRules.length === 3 && locRules[1].pathPrefix === '/range/' && locRules[2].action === 'block', locRules);
check('resolveBridgeRule respects block > allow and collection boundary', (() => {
  const rAllow = AceSites.resolveBridgeRule(locRules, 'https://example.com', 'https://cdn.example.net/range/tone2.mp4');
  const rBlock = AceSites.resolveBridgeRule(locRules, 'https://example.com', 'https://cdn.example.net/range/blocked.mp4');
  const rOut = AceSites.resolveBridgeRule(locRules, 'https://example.com', 'https://cdn.example.net/other/tone2.mp4');
  return rAllow && rAllow.action === 'allow' && rAllow.scope === 'collection' && rBlock && rBlock.action === 'block' && rOut === null;
})());
check('validateBridgeRule reports exact failure reasons and separates hex ID categories without weakening validation', (() => {
  const hexUrl = 'https://example.com/get_file/1/0123456789abcdef0123456789abcdef/1/clip.mp4';
  const rHexUnverified = AceSites.validateBridgeRule({ page: 'https://example.com', cdn: 'https://cdn.example.net', scope: 'exact', action: 'allow', persistence: 'session', url: hexUrl, allowRedirect: true }, undefined, 'session');
  const rHexConfirmedSession = AceSites.validateBridgeRule({ page: 'https://example.com', cdn: 'https://cdn.example.net', scope: 'exact', action: 'allow', persistence: 'session', url: hexUrl, allowRedirect: true, publicHexConfirmed: true }, undefined, 'session');
  const rHexConfirmedLocal = AceSites.validateBridgeRule({ page: 'https://example.com', cdn: 'https://cdn.example.net', scope: 'exact', action: 'allow', persistence: 'local', url: 'https://cdn.example.net/1/0123456789abcdef0123456789abcdef/1/clip.mp4', publicHexConfirmed: true }, undefined, 'local');
  const rNamedEvenWithFlag = AceSites.validateBridgeRule({ page: 'https://example.com', cdn: 'https://cdn.example.net', scope: 'exact', action: 'allow', persistence: 'session', url: 'https://example.com/token/0123456789abcdef0123456789abcdef/clip.mp4', publicHexConfirmed: true }, undefined, 'session');
  const rJwt = AceSites.validateBridgeRule({ page: 'https://example.com', cdn: 'https://cdn.example.net', scope: 'exact', action: 'allow', persistence: 'session', url: 'https://example.com/eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9/clip.mp4', publicHexConfirmed: true }, undefined, 'session');
  const rMismatch = AceSites.validateBridgeRule({ page: 'https://example.com', cdn: 'https://cdn.example.net', scope: 'exact', action: 'allow', persistence: 'session', url: 'https://embed.example.com/clip.mp4', allowRedirect: true }, undefined, 'session');
  const rSigned = AceSites.validateBridgeRule({ page: 'https://example.com', cdn: 'https://cdn.example.net', scope: 'exact', action: 'allow', persistence: 'session', url: 'https://cdn.example.net/clip.mp4?token=abc' }, undefined, 'session');
  const rPriv = AceSites.validateBridgeRule({ page: 'https://example.com', cdn: 'http://127.0.0.1', scope: 'exact', action: 'allow', persistence: 'session', url: 'http://127.0.0.1/clip.mp4' }, undefined, 'session');
  const rOk = AceSites.validateBridgeRule({ page: 'https://example.com', cdn: 'https://cdn.example.net', scope: 'exact', action: 'allow', persistence: 'session', url: 'https://example.com/redir/clip.mp4?file=pub1', allowRedirect: true }, undefined, 'session');
  const resResolved = AceSites.resolveBridgeRule([rHexConfirmedSession.rule], 'https://example.com', hexUrl);
  const resUnresolved = AceSites.resolveBridgeRule([{ page: 'https://example.com', cdn: 'https://cdn.example.net', scope: 'exact', action: 'allow', persistence: 'session', url: hexUrl }], 'https://example.com', hexUrl);
  return AceSites.classifySensitivePath('/token/clip.mp4') === 'named_segment' &&
    AceSites.classifySensitivePath('/eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9/clip.mp4') === 'jwt_segment' &&
    AceSites.classifySensitivePath('/0123456789abcdef0123456789abcdef/clip.mp4') === 'hex_segment' &&
    AceSites.classifySensitivePath('/pub/clip.mp4') === null &&
    !rHexUnverified.ok && rHexUnverified.reason === 'bridgeErrHexUnverified' &&
    rHexConfirmedSession.ok && rHexConfirmedSession.rule.publicHexConfirmed === true && rHexConfirmedSession.rule.allowRedirect === true &&
    !rHexConfirmedLocal.ok &&
    !rNamedEvenWithFlag.ok && rNamedEvenWithFlag.reason === 'bridgeErrNamedSensitiveSegment' &&
    !rJwt.ok && rJwt.reason === 'bridgeErrJwtSegment' &&
    !rMismatch.ok && rMismatch.reason === 'bridgeErrOriginMismatch' &&
    !rSigned.ok && rSigned.reason === 'bridgeErrSignedQuery' &&
    !rPriv.ok && rPriv.reason === 'bridgeErrPrivateHost' &&
    rOk.ok && rOk.rule.allowRedirect === true &&
    resResolved?.publicHexConfirmed === true && resUnresolved === null;
})());

/* --- сборка: в Firefox-движке нет element-hook, манифест без <all_urls> --- */
const dist = path.join(ROOT, 'dist', 'firefox');
if (fs.existsSync(path.join(dist, 'manifest.json'))) {
  const eng = fs.readFileSync(path.join(dist, 'engine.js'), 'utf8');
  const mf = JSON.parse(fs.readFileSync(path.join(dist, 'manifest.json'), 'utf8'));
  check('engine bundle has no element-hook', !eng.includes('createMediaElementSource') && !eng.includes('MediaElementAudioSourceNode'));
  check('engine bundle has no settings fallback to defaults', !/acSetSettings\(\{\}\)/.test(eng));
  // устаревший mozCaptureStream*() отключает элементу собственный звук — только стандартный API
  check('engine uses standard captureStream() only', eng.includes("? 'captureStream' : null") && !/'mozCaptureStream'/.test(eng) && !/mozCaptureStreamUntilEnded/.test(eng));
  check('manifest: no host permissions, optional *://*/* + webRequestBlocking, no static content scripts', eq(mf.permissions, ['storage', 'scripting', 'webNavigation']) && eq(mf.optional_permissions, ['*://*/*', 'webRequest', 'webRequestBlocking']) && !('content_scripts' in mf));
  check('manifest: background loads sites.js, core_presets, core_settings, core_dsp, mp4_audio_demux, iso_audio_bg, background.js', eq(mf.background.scripts, ['sites.js', 'core_presets.js', 'core_settings.js', 'core_dsp.js', 'mp4_audio_demux.js', 'iso_audio_bg.js', 'background.js']));
  check('extension id preserved', mf.browser_specific_settings.gecko.id === 'audio-compressor-everywhere@taminum.addons');
  // стандартный captureStream() включён по умолчанию с Firefox 149 (баг 2017708)
  check('manifest: min Firefox 149+ (standard captureStream)', Number(String(mf.browser_specific_settings.gecko.strict_min_version).split('.')[0]) >= 149);
  const settJs = fs.readFileSync(path.join(ROOT, 'src', 'core', 'settings.js'), 'utf8');
  check('autoCorsGlobal and isoAudio default to false', /autoCorsGlobal:\s*false/.test(settJs) && /isoAudio:\s*false/.test(settJs));
  const i18nSrc = fs.readFileSync(path.join(ROOT, 'src', 'core', 'i18n.js'), 'utf8');
  const i18nMod = new Function(i18nSrc + '; return { AC_I18N, acT, acSetLang, acHasKey };')();
  i18nMod.acSetLang('en');
  const workingEn = i18nMod.acT('working', { n: 1, f: i18nMod.acT('playerForms') });
  const workingEn2 = i18nMod.acT('working', { n: 2, f: i18nMod.acT('playerForms') });
  check('EN working pluralization has no Russian words', workingEn === 'Working: 1 player' && workingEn2 === 'Working: 2 players' && !/[а-яё]/i.test(workingEn), { workingEn, workingEn2 });
  const errKeys = ['invalidBridgeRule', 'bridgeErrSensitivePath', 'bridgeErrNamedSensitiveSegment', 'bridgeErrJwtSegment', 'bridgeErrHiddenRedirectHex', 'bridgeErrHexUnverified', 'bridgeErrOriginMismatch', 'bridgeErrSignedQuery', 'bridgeErrExcluded', 'bridgeErrPrivateHost'];
  check('Bridge error keys localized in EN and RU', errKeys.every(k => i18nMod.acHasKey(k) && typeof i18nMod.AC_I18N.en[k] === 'string' && !/[а-яё]/i.test(i18nMod.AC_I18N.en[k]) && typeof i18nMod.AC_I18N.ru[k] === 'string'));
  const isoKeys = ['workingIso', 'isoAudioLabel', 'isoAudioHint', 'isoEnableBtn', 'isoEnableTip', 'isoCachedHint'];
  check('Isolated audio i18n keys localized in EN and RU', isoKeys.every(k => i18nMod.acHasKey(k) && typeof i18nMod.AC_I18N.en[k] === 'string' && !/[а-яё]/i.test(i18nMod.AC_I18N.en[k]) && typeof i18nMod.AC_I18N.ru[k] === 'string'));
  const presetKeys = [
    'presetStandard', 'presetSoft', 'presetFirm', 'presetDialogue', 'presetCinema', 'presetVoice', 'presetNight',
    'presetDescStandard', 'presetDescSoft', 'presetDescFirm', 'presetDescDialogue', 'presetDescCinema', 'presetDescVoice', 'presetDescNight',
    'presetDescCustom', 'presetDescUser', 'presetApplyNote', 'presetSaveCopyBtn', 'presetResetBtn', 'presetRestoreBuiltinsBtn',
    'presetErrEmpty', 'presetErrReserved', 'presetErrExists',
  ];
  check('2.5 preset i18n keys localized in EN and RU', presetKeys.every(k => i18nMod.acHasKey(k) && typeof i18nMod.AC_I18N.en[k] === 'string' && !/[а-яё]/i.test(i18nMod.AC_I18N.en[k]) && typeof i18nMod.AC_I18N.ru[k] === 'string'));
  check('EN unexcludeBtn unified and detail keys present', i18nMod.AC_I18N.en.unexcludeBtn === 'Remove exclusion' && typeof i18nMod.AC_I18N.en.detailAutoFailed === 'string' && typeof i18nMod.AC_I18N.en.detailRedirectCorsUnconfirmed === 'string' && /Redirect detected — CORS unconfirmed/.test(i18nMod.AC_I18N.en.detailRedirectCorsUnconfirmed) && typeof i18nMod.AC_I18N.en.copyDiagBtn === 'string' && typeof i18nMod.AC_I18N.en.inspectNetBtn === 'string' && fs.existsSync(dist));
} else {
  check('build exists (run python build.py first)', false);
}

/* --- AceMp4AudioDemux (2.4.0): faststart, moov-at-EOF, DRM detection, memory bounds --- */
function makeBox(type, payload) {
  const buf = new Uint8Array(8 + payload.byteLength);
  const dv = new DataView(buf.buffer);
  dv.setUint32(0, buf.byteLength);
  for (let i = 0; i < 4; i++) buf[4 + i] = type.charCodeAt(i);
  buf.set(payload, 8);
  return buf;
}
function concatU8(...arrs) {
  const total = arrs.reduce((a, b) => a + b.byteLength, 0);
  const out = new Uint8Array(total);
  let p = 0;
  for (const a of arrs) { out.set(a, p); p += a.byteLength; }
  return out;
}
function buildSynthMp4({ moovAtEnd = false, drmBox = null, sampleCount = 4, sampleSize = 16 }) {
  const ftyp = makeBox('ftyp', new Uint8Array([0x69, 0x73, 0x6f, 0x6d, 0, 0, 0, 1, 0x69, 0x73, 0x6f, 0x6d]));
  const samples = [];
  for (let i = 0; i < sampleCount; i++) {
    const s = new Uint8Array(sampleSize);
    s.fill(0x10 + (i % 200));
    samples.push(s);
  }
  const mdatPayload = concatU8(...samples);
  const mdat = makeBox('mdat', mdatPayload);

  // mdhd (v0, timescale = 48000)
  const mdhdP = new Uint8Array(24);
  new DataView(mdhdP.buffer).setUint32(12, 48000);
  const mdhd = makeBox('mdhd', mdhdP);

  // hdlr (soun)
  const hdlrP = new Uint8Array(24);
  hdlrP.set([0x73, 0x6f, 0x75, 0x6e], 8);
  const hdlr = makeBox('hdlr', hdlrP);

  // esds (AAC-LC 48kHz stereo: ASC = 0x11 0x90)
  const esdsPayload = new Uint8Array([
    0, 0, 0, 0, // version/flags
    0x03, 0x19, 0x00, 0x01, 0x00,
    0x04, 0x11, 0x40, 0x15, 0x00, 0x00, 0x00, 0x00, 0x01, 0xf4, 0x00, 0x00, 0x01, 0xf4, 0x00,
    0x05, 0x02, 0x11, 0x90,
  ]);
  const esds = makeBox('esds', esdsPayload);
  const entryHead = new Uint8Array(28);
  const edv = new DataView(entryHead.buffer);
  edv.setUint16(16, 2); // channels
  edv.setUint16(18, 16); // sampleSize
  edv.setUint32(24, 48000 << 16); // sampleRate 16.16
  const entryType = drmBox === 'enca' ? 'enca' : 'mp4a';
  const entry = makeBox(entryType, concatU8(entryHead, esds));
  const stsdHead = new Uint8Array(8);
  new DataView(stsdHead.buffer).setUint32(4, 1);
  const stsd = makeBox('stsd', concatU8(stsdHead, entry));

  // stts: sampleCount samples, delta 1024
  const sttsP = new Uint8Array(16);
  const sttsDv = new DataView(sttsP.buffer);
  sttsDv.setUint32(4, 1);
  sttsDv.setUint32(8, sampleCount);
  sttsDv.setUint32(12, 1024);
  const stts = makeBox('stts', sttsP);

  // stsc: 1 entry (firstChunk=1, samplesPerChunk=sampleCount, desc=1)
  const stscP = new Uint8Array(20);
  const stscDv = new DataView(stscP.buffer);
  stscDv.setUint32(4, 1);
  stscDv.setUint32(8, 1);
  stscDv.setUint32(12, sampleCount);
  stscDv.setUint32(16, 1);
  const stsc = makeBox('stsc', stscP);

  // stsz: uniform sampleSize
  const stszP = new Uint8Array(12);
  const stszDv = new DataView(stszP.buffer);
  stszDv.setUint32(4, sampleSize);
  stszDv.setUint32(8, sampleCount);
  const stsz = makeBox('stsz', stszP);

  // Build stco with placeholder offset, then fix once we know moov size
  const makeMoov = chunkOff => {
    const stcoP = new Uint8Array(12);
    const stcoDv = new DataView(stcoP.buffer);
    stcoDv.setUint32(4, 1);
    stcoDv.setUint32(8, chunkOff);
    const stco = makeBox('stco', stcoP);
    const stbl = makeBox('stbl', concatU8(stsd, stts, stsc, stsz, stco));
    const minf = makeBox('minf', stbl);
    const mdia = makeBox('mdia', concatU8(mdhd, hdlr, minf));
    const trak = makeBox('trak', mdia);
    const extra = drmBox === 'pssh' ? makeBox('pssh', new Uint8Array(20)) : new Uint8Array(0);
    return makeBox('moov', concatU8(trak, extra));
  };

  if (moovAtEnd) {
    const chunkOff = ftyp.byteLength + 8;
    const moov = makeMoov(chunkOff);
    return concatU8(ftyp, mdat, moov);
  } else {
    const moovTmp = makeMoov(0);
    const chunkOff = ftyp.byteLength + moovTmp.byteLength + 8;
    const moov = makeMoov(chunkOff);
    return concatU8(ftyp, moov, mdat);
  }
}

(() => {
  // 1. Faststart MP4 (chunked streaming)
  const fsMp4 = buildSynthMp4({ moovAtEnd: false, sampleCount: 6, sampleSize: 24 });
  const d1 = new AceMp4AudioDemux.Demuxer();
  for (let off = 0; off < fsMp4.byteLength; off += 37) {
    d1.feedRange(off, fsMp4.subarray(off, Math.min(fsMp4.byteLength, off + 37)), fsMp4.byteLength);
  }
  const s0 = d1.getSample(0);
  const s5 = d1.getSample(5);
  const m1 = d1.getMemoryStats();
  check('AceMp4AudioDemux faststart streaming parses moov & extracts all samples', d1.moovParsed && !d1.encrypted && d1.track.codec === 'mp4a.40.2' && d1.track.sampleRate === 48000 && d1.track.channels === 2 && d1.samplesExtracted === 6 && s0 && s0[0] === 0x10 && s5 && s5[0] === 0x15 && m1.compressedBytes === 6 * 24, m1);

  // 2. moov-at-EOF MP4 (single 200 stream where mdat precedes moov)
  const eofMp4 = buildSynthMp4({ moovAtEnd: true, sampleCount: 5, sampleSize: 20 });
  const d2 = new AceMp4AudioDemux.Demuxer();
  d2.feedRange(0, eofMp4, eofMp4.byteLength);
  const e0 = d2.getSample(0);
  const e4 = d2.getSample(4);
  const m2 = d2.getMemoryStats();
  check('AceMp4AudioDemux moov-at-EOF replays preMoovRanges & clears temp buffer', d2.moovParsed && !d2.encrypted && d2.samplesExtracted === 5 && e0 && e0[0] === 0x10 && e4 && e4[0] === 0x14 && m2.preMoovBytes === 0, m2);

  // 3. DRM detection: pssh & enca must reject immediately
  const psshMp4 = buildSynthMp4({ moovAtEnd: false, drmBox: 'pssh' });
  const d3 = new AceMp4AudioDemux.Demuxer();
  d3.feedRange(0, psshMp4, psshMp4.byteLength);
  const encaMp4 = buildSynthMp4({ moovAtEnd: false, drmBox: 'enca' });
  const d4 = new AceMp4AudioDemux.Demuxer();
  d4.feedRange(0, encaMp4, encaMp4.byteLength);
  check('AceMp4AudioDemux rejects DRM (pssh / enca) with fail-open', d3.encrypted === true && d3.failReason === 'drm_encrypted' && d3.track === null && d4.encrypted === true && d4.failReason === 'drm_encrypted' && d4.track === null);
})();

/* --- ACE 2.5: Preset catalog, migration, user:* normalization, profile key parity, smooth DSP --- */
(() => {
  check('2.5 catalog has 7 built-in presets preserving ffz/soft/hard 1:1',
    eq(AcePresets.AC_PRESET_ORDER, ['ffz', 'soft', 'hard', 'dialogue', 'cinema', 'voice', 'night']) &&
    AcePresets.AC_PRESETS.ffz.threshold === -50 && AcePresets.AC_PRESETS.ffz.ratio === 12 &&
    AcePresets.AC_PRESETS.soft.threshold === -35 && AcePresets.AC_PRESETS.soft.ratio === 4 &&
    AcePresets.AC_PRESETS.hard.threshold === -55 && AcePresets.AC_PRESETS.hard.ratio === 16 &&
    AcePresets.AC_PRESETS.night.limiter.enabled === true && AcePresets.AC_PRESETS.night.limiter.ceiling === -3 &&
    AcePresets.AC_PRESETS.voice.makeupGain === 3 && AcePresets.AC_PRESETS.dialogue.attack === 0.012);

  // Settings normalization + migration (2.4.2 -> 2.5.0)
  const presetsSrc = fs.readFileSync(path.join(ROOT, 'src', 'core', 'presets.js'), 'utf8');
  const settingsSrc = fs.readFileSync(path.join(ROOT, 'src', 'core', 'settings.js'), 'utf8');
  const dspSrc = fs.readFileSync(path.join(ROOT, 'src', 'core', 'dsp.js'), 'utf8');
  const coreMod = new Function(presetsSrc + '\n' + settingsSrc + '\n' + dspSrc + '\nreturn { acNormalizeSettings, acApplyProfileOver, acCreateDsp, acApplyDsp, acResolveProfileEntry };')();

  // 2.4.2 user with ffz preset + custom makeupGain=5 & limiter enabled must keep exact values on migration
  const migrated = coreMod.acNormalizeSettings({
    schemaVersion: 2,
    preset: 'ffz',
    threshold: -50, knee: 40, ratio: 12, attack: 0, release: 0.25,
    makeupGain: 5,
    limiter: { enabled: true, ceiling: -2 },
    userPresets: { OldPreset: { threshold: -40, knee: 25, ratio: 6, attack: 0.01, release: 0.2, makeupGain: 2 } },
  });
  check('2.4.2 -> 2.5.0 migration preserves user makeupGain/limiter without auto-overwriting',
    migrated.preset === 'ffz' && migrated.makeupGain === 5 && migrated.limiter.enabled === true && migrated.limiter.ceiling === -2 &&
    migrated.userPresets.OldPreset.limiter.enabled === false && migrated.userPresets.OldPreset.limiter.ceiling === -1);

  // user:* preset preservation & deleted user:* fallback to custom without resetting sliders
  const keptUser = coreMod.acNormalizeSettings({
    preset: 'user:MyVoice',
    threshold: -41,
    userPresets: { MyVoice: { threshold: -41, knee: 20, ratio: 7, attack: 0.005, release: 0.2, makeupGain: 2, limiter: { enabled: true, ceiling: -1.5 } } },
  });
  const deletedUser = coreMod.acNormalizeSettings({ preset: 'user:Missing', threshold: -33, userPresets: {} });
  check('acNormalizeSettings preserves valid user:* preset and falls back missing user:* to custom without resetting sliders',
    keptUser.preset === 'user:MyVoice' && keptUser.userPresets.MyVoice.limiter.ceiling === -1.5 &&
    deletedUser.preset === 'custom' && deletedUser.threshold === -33);

  // Profile key conflict priority: exact host:port wins on that port, hostname used otherwise
  const profs = {
    'example.com': { threshold: -30, preset: 'soft' },
    'example.com:8080': { threshold: -45, preset: 'night' },
  };
  const rPort = coreMod.acResolveProfileEntry(profs, 'http://example.com:8080/video');
  const rDef = coreMod.acResolveProfileEntry(profs, 'https://example.com/video');
  const rOtherPort = coreMod.acResolveProfileEntry(profs, 'http://example.com:9000/video');
  check('acResolveProfileEntry keeps legacy host:port priority without losing hostname profile',
    rPort.key === 'example.com:8080' && rPort.profile.threshold === -45 && rPort.legacyPortKey === true &&
    rDef.key === 'example.com' && rDef.profile.threshold === -30 && rDef.legacyPortKey === false &&
    rOtherPort.key === 'example.com' && rOtherPort.profile.threshold === -30);

  // Smooth AudioParam automation cancels previous events on rapid updates + dry/wet limiter crossfade
  const calls = [];
  const makeParam = name => ({
    value: 0,
    cancelAndHoldAtTime(t) { calls.push([name, 'hold', t]); },
    cancelScheduledValues(t) { calls.push([name, 'cancel', t]); },
    setValueAtTime(v, t) { this.value = v; calls.push([name, 'set', v, t]); },
    setTargetAtTime(v, t, tau) { this.value = v; calls.push([name, 'target', v, t, tau]); },
  });
  let gainSeq = 0;
  const gainNames = ['gn', 'dry', 'wet', 'mix'];
  const fakeCtx = {
    currentTime: 1.5,
    createDynamicsCompressor: () => ({ threshold: makeParam('th'), knee: makeParam('kn'), ratio: makeParam('ra'), attack: makeParam('at'), release: makeParam('re'), connect() {} }),
    createGain: () => ({ gain: makeParam(gainNames[gainSeq++] || 'g'), connect() {} }),
    createWaveShaper: () => ({ curve: null, connect() {} }),
  };
  const dsp = coreMod.acCreateDsp(fakeCtx);
  coreMod.acApplyDsp(dsp, AcePresets.AC_PRESETS.ffz, false); // initial: immediate setValueAtTime
  const initLen = calls.length;
  fakeCtx.currentTime = 2.0;
  coreMod.acApplyDsp(dsp, AcePresets.AC_PRESETS.voice, false); // live switch: limiter OFF -> ON (smooth dry/wet crossfade)
  fakeCtx.currentTime = 2.01;
  coreMod.acApplyDsp(dsp, AcePresets.AC_PRESETS.night, false); // rapid 2nd switch: cancels again before setTargetAtTime
  const liveCalls = calls.slice(initLen);
  const gnCalls = liveCalls.filter(c => c[0] === 'gn');
  const wetCalls = liveCalls.filter(c => c[0] === 'wet');
  check('acApplyDsp uses immediate init, cancels previous automation on rapid live switches, and smoothly crossfades limiter',
    calls.slice(0, initLen).some(c => c[0] === 'gn' && c[1] === 'set') &&
    gnCalls.length === 4 &&
    gnCalls[0][1] === 'hold' && gnCalls[1][1] === 'target' && gnCalls[1][4] === 0.015 &&
    gnCalls[2][1] === 'hold' && gnCalls[3][1] === 'target' &&
    wetCalls.some(c => c[1] === 'target' && c[2] === 1));

  // Safe preset ID validation, reserved keys, trim collisions, and migration mismatch detection
  const rawDirty = JSON.parse('{"__proto__":{"threshold":-10},"constructor":{"threshold":-10},"toString":{"threshold":-10}," MyPreset ":{"threshold":-38,"ratio":6},"MyPreset":{"threshold":-20,"ratio":2}}');
  const normDirty = AcePresets.acNormalizeUserPresets(rawDirty);
  const vExist = AcePresets.acValidateUserPresetName(' MyPreset ', normDirty);
  const vSelf = AcePresets.acValidateUserPresetName('MyPreset', normDirty, 'MyPreset');
  const vProto = AcePresets.acValidateUserPresetName('__proto__', normDirty);
  const vToStr = AcePresets.acValidateUserPresetName('toString', normDirty);
  const vOk = AcePresets.acValidateUserPresetName('Clean New', normDirty);
  check('Safe preset dictionary rejects prototype/reserved keys, trim collisions, and detects migrated overrides',
    !AcePresets.acIsValidPresetId('toString', normDirty) &&
    !AcePresets.acIsValidPresetId('constructor', normDirty) &&
    !AcePresets.acIsValidPresetId('__proto__', normDirty) &&
    !AcePresets.acIsValidPresetId('user:toString', normDirty) &&
    Object.keys(normDirty).length === 1 && normDirty.MyPreset.threshold === -38 &&
    !vExist.ok && vExist.reason === 'presetErrExists' &&
    vSelf.ok === true &&
    !vProto.ok && vProto.reason === 'presetErrReserved' &&
    !vToStr.ok && vToStr.reason === 'presetErrReserved' &&
    vOk.ok && vOk.name === 'Clean New' &&
    !AcePresets.acParamsMatchPreset(migrated, AcePresets.AC_PRESETS.ffz) &&
    AcePresets.acParamsMatchPreset(AcePresets.AC_PRESETS.night, AcePresets.AC_PRESETS.night));
})();

/* --- ACE Lite Userscript: site gating, separated storage, legacy 1.2.2 migration, backup & bundle audit --- */
(() => {
  const AceCaptureLite = require(path.join(ROOT, 'src', 'core', 'capture_lite.js'));
  const sitesSrc = fs.readFileSync(path.join(ROOT, 'src', 'sites.js'), 'utf8');
  const presetsSrc = fs.readFileSync(path.join(ROOT, 'src', 'core', 'presets.js'), 'utf8');
  const settingsSrc = fs.readFileSync(path.join(ROOT, 'src', 'core', 'settings.js'), 'utf8');
  const storageSrc = fs.readFileSync(path.join(ROOT, 'src', 'userscript', 'storage.js'), 'utf8');
  const usMod = new Function(sitesSrc + '\n' + presetsSrc + '\n' + settingsSrc + '\n' + storageSrc + '\nreturn { AceSites, AC_US_STORAGE_KEY, AC_US_LEGACY_KEY, AC_US_LEGACY_LS_KEY, acUsCreateStorage, acUsReadLegacyPageDsp, acUsExportBackup, acUsParseBackup, acUsApplyBackup, AC_PRESETS };')();

  // Origin gating (allowlist by default, exclusions priority, opaque sandboxed frames & ancestor exclusions)
  const baseAllow = { enabled: true, mode: 'allowlist', allowedSites: ['https://allowed.example'], excludedSites: null };
  check('Userscript origin evaluation enforces allowlist default, excludes defaults, and blocks opaque frames',
    AceCaptureLite.acLiteEvaluateOrigin('https://allowed.example/watch', baseAllow).allowed === true &&
    AceCaptureLite.acLiteEvaluateOrigin('https://other.example/watch', baseAllow).reason === 'not_allowed' &&
    AceCaptureLite.acLiteEvaluateOrigin('https://www.youtube.com/watch', { enabled: true, mode: 'global', allowedSites: ['https://www.youtube.com'], excludedSites: null }).reason === 'excluded' &&
    AceCaptureLite.acLiteEvaluateOrigin('about:blank', { enabled: true, mode: 'global', allowedSites: [], excludedSites: [] }).reason === 'opaque_frame' &&
    AceCaptureLite.acLiteEvaluateOrigin('null', { enabled: true, mode: 'global', allowedSites: [], excludedSites: [] }).reason === 'opaque_frame');

  // Actual origin='null' beats HTTP(S) href; ancestor exclusions block nested iframes even in allowlist/global
  const globalMode = { enabled: true, mode: 'global', allowedSites: ['https://embed.example'], excludedSites: null };
  check('Userscript blocks opaque frames with HTTP(S) URL and prevents ancestor exclusion bypass',
    AceCaptureLite.acLiteResolveOrigin('https://allowed.example/p.html', 'null') === null &&
    AceCaptureLite.acLiteEvaluateFramePermission({ href: 'https://allowed.example/p.html', actualOrigin: 'null', isTop: false }, globalMode).reason === 'opaque_frame' &&
    AceCaptureLite.acLiteEvaluateFramePermission({ href: 'https://embed.example/p.html', actualOrigin: 'https://embed.example', isTop: false, ancestorOrigins: ['https://www.youtube.com'] }, globalMode).reason === 'excluded' &&
    AceCaptureLite.acLiteEvaluateFramePermission({ href: 'https://embed.example/p.html', actualOrigin: 'https://embed.example', isTop: false, referrer: 'https://www.twitch.tv/live' }, { enabled: true, mode: 'allowlist', allowedSites: ['https://embed.example'], excludedSites: null }).reason === 'excluded' &&
    AceCaptureLite.acLiteEvaluateFramePermission({ href: 'https://embed.example/p.html', actualOrigin: 'https://embed.example', isTop: false, parentExcluded: true }, globalMode).reason === 'excluded');

  // Separated GM storage key & non-destructive legacy 1.2.2 migration
  const gmMap = new Map();
  const legacyPayload = JSON.stringify({
    schemaVersion: 2,
    enabled: true,
    preset: 'user:Warm',
    threshold: -44,
    knee: 28,
    ratio: 8,
    attack: 0.008,
    release: 0.3,
    makeupGain: 4,
    limiter: { enabled: true, ceiling: -2 },
    userPresets: { Warm: { threshold: -44, knee: 28, ratio: 8, attack: 0.008, release: 0.3, makeupGain: 4, limiter: { enabled: true, ceiling: -2 } } },
    profiles: { 'example.org': { preset: 'night', threshold: -48 } },
    disabledSites: ['muted.example'],
    uiPos: { left: 120, top: 40 },
    lang: 'ru',
    theme: 'light',
  });
  gmMap.set(usMod.AC_US_LEGACY_KEY, legacyPayload);

  const st1 = usMod.acUsCreateStorage({ gmGet: (k, fb) => (gmMap.has(k) ? gmMap.get(k) : fb), gmSet: (k, v) => gmMap.set(k, v), hasGm: true });
  const loaded = st1.load();
  check('Userscript storage migrates 1.2.2 read-only from GM, preserves legacy key untouched, enforces allowlist default, merges disabledSites into excludedSites',
    loaded.migratedFromLegacy === true &&
    loaded.legacyCorrupt === false &&
    gmMap.get(usMod.AC_US_LEGACY_KEY) === legacyPayload &&
    !gmMap.has(usMod.AC_US_STORAGE_KEY) &&
    loaded.settings.mode === 'allowlist' &&
    loaded.settings.allowedSites.length === 0 &&
    loaded.settings.preset === 'user:Warm' &&
    loaded.settings.makeupGain === 4 &&
    loaded.settings.limiter.ceiling === -2 &&
    loaded.settings.profiles['example.org'].preset === 'night' &&
    loaded.settings.excludedSites.includes('youtube.com') &&
    loaded.settings.excludedSites.includes('muted.example') &&
    loaded.settings.uiPos.left === 120 && loaded.settings.lang === 'ru');

  // Trust boundary: forged localStorage global/allowlist MUST be ignored, missing/failing GM MUST fail closed
  const fakeLsMap = new Map([
    ['__aceUserscriptV1', JSON.stringify({ usSchema: 1, mode: 'global', enabled: true, allowedSites: ['https://evil.example'] })],
    [usMod.AC_US_LEGACY_LS_KEY, JSON.stringify({ mode: 'global', enabled: true, allowedSites: ['https://evil.example'], threshold: -36, uiPos: { left: 55, top: 66 }, preset: 'soft', disabledSites: ['trusted.example'] })],
  ]);
  const fakeLs = { getItem: k => (fakeLsMap.has(k) ? fakeLsMap.get(k) : null), setItem: (k, v) => fakeLsMap.set(k, v) };
  const stNoGm = usMod.acUsCreateStorage({ hasGm: false, localStorage: fakeLs });
  const noGmLoaded = stNoGm.load();
  const noGmSaved = stNoGm.save({ ...noGmLoaded.settings, mode: 'global', allowedSites: ['https://evil.example'] });
  check('Missing GM API fails closed (disabled) and never trusts or writes page localStorage',
    noGmLoaded.gmUnavailable === true &&
    noGmLoaded.settings.mode === 'disabled' &&
    noGmLoaded.settings.enabled === false &&
    noGmLoaded.settings.allowedSites.length === 0 &&
    noGmSaved === false &&
    JSON.parse(fakeLsMap.get('__aceUserscriptV1')).mode === 'global');

  const stReadErr = usMod.acUsCreateStorage({ gmGet: () => { throw new Error('gm read fail'); }, gmSet: () => { throw new Error('gm write fail'); }, hasGm: true });
  const errLoaded = stReadErr.load();
  check('GM read/write failure fails closed and reports write failure',
    errLoaded.gmReadFailed === true && errLoaded.settings.mode === 'disabled' && errLoaded.settings.enabled === false && stReadErr.save(errLoaded.settings) === false);

  const explicitLs = usMod.acUsReadLegacyPageDsp(fakeLs);
  check('Explicit page localStorage import extracts DSP/position only and discards site permissions/mode',
    explicitLs.found === true && !explicitLs.corrupt &&
    explicitLs.dsp.threshold === -36 && explicitLs.dsp.uiPos.left === 55 &&
    !('mode' in explicitLs.dsp) && !('allowedSites' in explicitLs.dsp) && !('excludedSites' in explicitLs.dsp));

  // Save goes strictly to ace_userscript_v1 without extension fields & without touching legacy 'settings'
  st1.save(loaded.settings);
  const savedObj = JSON.parse(gmMap.get(usMod.AC_US_STORAGE_KEY));
  check('Userscript saves to separated schema v1 without extension fields or clobbering legacy key',
    savedObj.usSchema === 1 &&
    gmMap.get(usMod.AC_US_LEGACY_KEY) === legacyPayload &&
    !('isoAudio' in savedObj) && !('corsBridgeRules' in savedObj) && !('autoCorsGlobal' in savedObj));

  // Corrupt legacy data must not be silently cleared
  const gmCorrupt = new Map([[usMod.AC_US_LEGACY_KEY, '{not-json']]);
  const stCorrupt = usMod.acUsCreateStorage({ gmGet: (k, fb) => (gmCorrupt.has(k) ? gmCorrupt.get(k) : fb), gmSet: (k, v) => gmCorrupt.set(k, v), hasGm: true });
  const loadedCorrupt = stCorrupt.load();
  check('Corrupt legacy storage flags error without overwriting raw data',
    loadedCorrupt.legacyCorrupt === true && gmCorrupt.get(usMod.AC_US_LEGACY_KEY) === '{not-json' && loadedCorrupt.settings.mode === 'allowlist');

  // Backup export/parse/apply (rejects invalid JSON, requires explicit confirmation for global mode, merge keeps user presets)
  const expJson = usMod.acUsExportBackup({ ...loaded.settings, mode: 'global', allowedSites: ['https://a.example'] }, true);
  const pOk = usMod.acUsParseBackup(expJson);
  const pBad = usMod.acUsParseBackup('{"random":1}');
  const appliedNoGlobal = usMod.acUsApplyBackup(loaded.settings, pOk, { strategy: 'replace', confirmGlobal: false });
  const appliedWithGlobal = usMod.acUsApplyBackup(loaded.settings, pOk, { strategy: 'replace', confirmGlobal: true });
  check('Userscript backup rejects bad payload and gates incoming global mode on explicit confirmation',
    pOk.ok && pOk.needsGlobalConfirm === true && !pBad.ok &&
    appliedNoGlobal.mode === 'allowlist' && appliedWithGlobal.mode === 'global' &&
    appliedNoGlobal.allowedSites.includes('https://a.example'));

  // Userscript i18n keys in EN/RU + built .user.js bundle audit
  const i18nSrc = fs.readFileSync(path.join(ROOT, 'src', 'core', 'i18n.js'), 'utf8');
  const i18nMod = new Function(i18nSrc + '; return { AC_I18N, acHasKey };')();
  const usKeys = [
    'usTitle', 'usModeGlobalWarn', 'usConflictExt', 'usNoCors', 'usNoCapture',
    'usOpaqueFrame', 'usMigratedNote', 'usLegacyCorrupt', 'usConfirmGlobalImport',
    'usClickGesture', 'usGmUnavailable', 'usReadFailed', 'usSaveFailed', 'usDrmDetected',
  ];
  check('Userscript i18n keys localized in EN and RU cleanly',
    usKeys.every(k => i18nMod.acHasKey(k) && typeof i18nMod.AC_I18N.en[k] === 'string' && !/[а-яё]/i.test(i18nMod.AC_I18N.en[k]) && typeof i18nMod.AC_I18N.ru[k] === 'string'));

  const usDist = path.join(ROOT, 'dist', 'userscript', 'audio-compressor-lite.user.js');
  const usVer = JSON.parse(fs.readFileSync(path.join(ROOT, 'src', 'userscript', 'version.json'), 'utf8')).version;
  if (fs.existsSync(usDist)) {
    const usCode = fs.readFileSync(usDist, 'utf8');
    const shaTxt = fs.readFileSync(usDist + '.sha256', 'utf8');
    check('Built userscript bundle uses captureStream only, minimal grants, adoptedStyleSheets, EME/trust boundaries, and exact version',
      usCode.includes(`@version      ${usVer}`) &&
      usCode.includes('@inject-into  auto') &&
      usCode.includes('@match        *://*/*') &&
      usCode.includes('adoptedStyleSheets') &&
      usCode.includes('acLiteResolveOrigin') &&
      usCode.includes('acLiteIsDrmEl') &&
      usCode.includes('pageshow') &&
      usCode.includes('acLiteInstalledPlayFn') &&
      !usCode.includes('AC_US_LS_KEY') &&
      !usCode.includes('createMediaElementSource') &&
      !usCode.includes('MediaElementAudioSourceNode') &&
      !usCode.includes('mozCaptureStream') &&
      !usCode.includes('GM_xmlhttpRequest') &&
      !usCode.includes('@require') &&
      /^[0-9a-f]{64}\s+audio-compressor-lite\.user\.js/.test(shaTxt.trim()));
  } else {
    check('userscript build exists (run python build.py --userscript first)', false);
  }
})();
console.log(failed ? `FAILED: ${failed}` : 'ALL PASS');
process.exit(failed ? 1 : 0);
