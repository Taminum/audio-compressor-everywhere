# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/) and the project adheres to
[Semantic Versioning](https://semver.org/).

## [2.6.0] — 2026-12-15 (Firefox)

### Added — Voice Denoise (Beta) for Isolated MP4
- **Local WebAssembly speech denoiser (`src/wasm-rnnoise/`, `src/wasm/ace_rnnoise_wasm.wasm`):**
  - Wraps `nnnoiseless` `0.5.2` (`default-features = false`), using the historical `xiph/rnnoise` `v0.1.1` built-in weight set (`BSD-3-Clause`, `weights.rnn`), bundled transparently with `THIRD_PARTY_NOTICES.md` and `LICENSE`.
  - Deterministic, zero-network offline rebuilds verified via `scripts/build_wasm.py` and `scripts/make_amo_source.py` (`cargo vendor --locked` + normalized `--remap-path-prefix`).
  - NaN/Inf frame guards in `ace_process_frame()` so malformed decoder frames cannot corrupt GRU recurrent state.
- **Zero-latency lookahead pipeline inside `Isolated MP4` (`src/iso_audio_worklet.js`, `src/iso_audio_bg.js`):**
  - Signal path: decoded `PCM → Voice Denoise (48 kHz WASM) → core DSP compressor/limiter → AudioContext.destination`.
  - Strictly **OFF by default** with zero WASM allocations, zero added latency, and zero CPU overhead when disabled; `AudioContext` preserves native device sample rate (`44.1 / 48 / 96 kHz` supported via internal Hermite resampling).
  - Separate `L`/`R` `DenoiseState` processing for stereo channels (`> 200 dB` channel isolation) and single-channel `1×` DSP compute (`ptrL` processed, `ptrR` idle) for `mono` tracks (`channels === 1`), while pre-allocating both handles for glitch-free dynamic stereo changes.
  - Phase-aligned `2`-frame lookahead warm-up from the existing ring buffer plus `10 ms` dry/wet crossfade (`0` extra A/V latency, zero comb-filtering or click glitches on live `OFF ↔ ON`), GRU/FIFO reset on seek/flush, active WASM instance & heap release (`denoiseWasmBytes: 0` in diagnostics; browser module cache may remain until session teardown) when turned off or disposed, and automatic fail-open to normal compression on WASM error.
- **UI, site profiles & diagnostics (`src/popup/`, `src/options/`, `src/core/settings.js`, `src/core/i18n.js`, `manifests/manifest.firefox.json`):**
  - Separate `Voice Denoise (Beta)` toggle (`voiceDenoise`, OFF by default) in Popup and Options (**Audio**), independent from compression presets and preserved across per-site profiles and backup/import (migrating pre-2.6 settings safely as `false`).
  - Clear `Speech only — may distort music` notice and honest backend status (`Unavailable for standard audio engine (captureStream)` while keeping normal compression active).
  - Scoped `"content_security_policy": "script-src 'self' 'wasm-unsafe-eval'; object-src 'self'"` strictly to the extension context (no `'unsafe-eval'`, no page CSP weakening, no extra broad host/model permissions).
  - Extended anonymized diagnostics (`voiceDenoise` status/metrics without URLs or hostnames).

## [2.5.0] — 2026-12-15 (Firefox)

### Added — Preset Library & Audio Controls
- **Unified preset catalog (`src/core/presets.js`):** Single source of truth for built-in presets, parameter ranges, limiter normalization, and profile key resolution shared across Firefox background, content engine, popup, options, and future adapters.
- **4 new built-in presets** alongside unchanged `Standard` (`ffz`), `Soft` (`soft`), and `Firm` (`hard`):
  - **Dialogue** (`dialogue`): `-36 dB / knee 24 / 5:1 / 12 ms / 220 ms / +2 dB / soft limiter -1 dB`
  - **Cinema** (`cinema`): `-32 dB / knee 30 / 6:1 / 15 ms / 450 ms / +1 dB / soft limiter -1 dB`
  - **Podcast / Voice** (`voice`): `-42 dB / knee 20 / 8:1 / 5 ms / 180 ms / +3 dB / soft limiter -1 dB`
  - **Night** (`night`): `-48 dB / knee 30 / 10:1 / 2 ms / 250 ms / 0 dB / soft limiter -3 dB`
- **Popup & Options preset UX (`src/popup/`, `src/options/`, `src/core/i18n.js`):**
  - 1-line preset descriptions (RU/EN), inline **Save copy** and **Reset** actions directly in the popup.
  - Built-in preset list (Apply / Copy), user preset **Apply / Rename / Delete**, and **Restore built-in defaults** in Options.
  - User presets now save and restore full DSP parameters including `limiter`.

### Changed & Fixed
- **Full preset vector on explicit selection:** Explicitly selecting any preset now applies all DSP parameters including `makeupGain` and `limiter` so previous values do not leak across presets. Existing user settings and active profiles are preserved untouched during upgrade migration.
- **Smooth DSP parameter transitions (`src/core/dsp.js`):** Replaced instant `.value` writes with `AudioParam` automation (`cancelAndHoldAtTime`/`cancelScheduledValues` + `setTargetAtTime`, 15 ms time constant) and added a parallel dry/wet crossfade around `WaveShaperNode` so toggling the soft limiter ON/OFF is click-free in both `captureStream` and `Isolated MP4` backends.
- **Preset safety & validation (`src/core/presets.js`, `src/popup/popup.js`, `src/options/options.js`):**
  - Rejects user preset name collisions and reserved keys (`__proto__`, `constructor`, `toString`, etc.) on Save copy / Create / Rename instead of silently overwriting.
  - Deleting a user preset updates affected site profiles to `custom` while preserving their numeric DSP parameters and limiter.
  - Migrated custom overrides (e.g. `ffz` with custom `makeupGain`/`limiter` from 2.4.2) display as `Custom (modified)` in UI without altering audio parameters.
  - Hotkey `cycle-preset` (`Alt+Shift+P`) is explicitly documented as cycling the global built-in preset.
- **Site profile fixes (`src/popup/popup.js`, `src/core/settings.js`, `src/iso_audio_bg.js`):**
  - Fixed preset selection in popup when a site profile is active (now updates the active site profile instead of global settings).
  - Unified profile host key resolution (`hostname`) across both Firefox backends while preserving backwards-compatible priority for legacy `host:port` profile keys.
  - Fixed `acNormalizeSettings` preserving `user:*` preset IDs instead of resetting them to `ffz`.

## [2.4.2] — 2026-12-14 (Firefox)

### Fixed — Automatic Recovery After Buffering, Seeking, Range 206 & Starvation
- **Explicit recovery state machine & seek/buffering lifecycle (`src/iso_audio_bg.js`, `src/iso_audio_worklet.js`, `src/core/capture.js`):**
  - Processes `seeking` and `seeked` events **before** the `paused`/`waiting` early return so `seeked` fired while `readyState < 3` is never lost, immediately silences/flushes stale PCM, and waits for an `80 ms` clean pre-roll before resuming `AudioWorklet` playback with exact `alignSec`.
  - Replaced abrupt `fadeGain = 0` on Worklet `flush` with the existing `5 ms` fade-out ramp (`0` glitches even on forced resync).
  - Introduced distinct `waiting_data` temporary fail-open (`suspendToNative`) vs `failed_permanent` (DRM/unsupported format): during temporary missing data (forward seek beyond buffered bytes or `buffer_starvation` > `1.5 s`), native audio plays cleanly with user `muted = true` preserved and zero resync loops, and `tryRecoverIfReady()` automatically re-engages `Isolated MP4` as soon as `>= 5` contiguous samples arrive at `mediaTime`.
  - Added `finalUrlMap` (`finalNormUrl -> initialUrl` per tab/frame) in `AceIsoAudio` so `Range 206` requests sent directly to a final CDN URL after a cached `302` still feed the active `IsoSession` demuxer.
  - Subscribed to `canplay` / `canplaythrough` in `src/core/capture.js` and expanded demuxer backward-seek window (`SOFT_COMPRESSED_BYTES = 6 MB`, `focusSec - 30 s`, `hasContiguousSamples()`) in `src/core/mp4_audio_demux.js`.
- **Anonymized recovery telemetry (`src/popup/popup.js`, `src/iso_audio_bg.js`):**
  - Extended `isolatedAudio` in `Copy diagnostics` with `recoveryState`, `recoveriesCount`, `lastRecoveryMs`, `seekCount`, `starvationCount`, and `rangeRequestsFiltered` (strictly without URLs, headers, PCM, or tokens).

### Verification & report
- Range / throttling / recovery verification (`tools/ace242_check.mjs`, 45 s progressive MP4 `3.09 MB`, Firefox 162, `mock-cubeb`, `media.autoplay.block_webaudio = true`): `9/9 PASS` — forced buffering (`THD+N 0.63%`, `deltaR 1.00`, `0` glitches), forward seek beyond buffer `0:32` via real `Range 206` (`150 ms`, `THD+N 0.63%`, `0` glitches), backward seek `0:03` (`141 ms`, `THD+N 1.17%`, `0` glitches), 4 rapid consecutive seeks (`THD+N 0.65%`, `0` glitches), starvation `> 1.5 s` fail-open preserving `userMuted=true` + automatic recovery on new `Range 206` (`517 ms`, `THD+N 0.84%`, `0` glitches), `4.5 s` pause suspend/resume + anonymized `Copy diagnostics` (`0` leaks), total network transfer `3.42 MB / 3.09 MB` (`1.11×`, `3` requests), plus `Auto-CORS` priority regression.
- `node tools/ace2_unit.mjs`: `ALL PASS` (`54/54`); `web-ext lint --source-dir dist/firefox`: `0` errors / `0` warnings / `0` notices.

## [2.4.1] — 2026-12-14 (Firefox)

### Fixed — Isolated MP4 Audio Continuity, Startup Reliability & UI Diagnostics
- **Root-cause fix for audible crackling/distortion in Isolated MP4 (`src/iso_audio_worklet.js`, `src/iso_audio_bg.js`):**
  - Diagnosed on neutral continuous 440 Hz AAC test signals (Firefox 162, `mock-cubeb`): raw `AudioDecoder` frames were clean (`THD+N 1.35%`), whereas the 2.4.0 per-frame `AudioBufferSourceNode` scheduler + discrete `baseAcTime` jumps produced `4–10.6 ms` frame overlaps and phase discontinuities (`PRE-DSP THD+N 75–93%`, sample jumps `8–10×` above sine slope) across all presets.
  - Replaced `AudioBufferSourceNode` scheduling with a continuous `AudioWorkletProcessor` (`src/iso_audio_worklet.js`) backed by a preallocated stereo ring buffer (`163 840` frames, `~1.25 MB`, zero GC allocations in `process()`), 4-point Hermite (Catmull-Rom) resampling for mismatched source/output sample rates, smooth PLL rate adjustment (`±0.5%`, `±18 ms` deadband, exponentially smoothed `curRateAdjust`), exact start alignment, and `5 ms` fade-in/fade-out ramps on start, pause, seek, and underrun.
  - Added real starvation fail-open (`buffer_starvation` after `1.5 s` without new samples while `<video>` is playing, avoiding hard-resync loops when the demuxer has no samples at target time) while preserving user-initiated `muted = true` and preventing double audio output.
- **Startup race & multi-player reliability (`src/background.js`, `src/iso_audio_bg.js`):**
  - Registers `webRequest` listeners immediately after `load()` in `syncNow()` (before `scripting.registerContentScripts`) and removes the pre-connected-port gate in `AceIsoAudio.requestAllowed()` while keeping `allowlist` and `excludedSites` enforcement intact.
  - Extended `pendingDemux` TTL to `60 s` (up to `16` slots) for `preload="metadata"` players.
- **Popup UI cleanup & anonymized isolated diagnostics (`src/popup/popup.js`, `src/core/capture.js`, `src/background.js`):**
  - Hides stale CORS-bridge warnings, `#bridgeRow`, and the irrelevant `Check redirect (read-only)` button while `isolated_mp4_active` is running.
  - Extended `Copy diagnostics` with `activeBackend` (`'isolated_mp4' | 'capture_stream' | 'none'`), compact anonymized `isolatedAudio` metrics (`codec`, `sampleRate`, `acSampleRate`, `channels`, `bufferedMs`, `decodedPcmBytes`, `maxDecodedPcmBytes`, `compressedBytes`, `underruns`, `overruns`, `clippedSamples`, `resyncCount`, `maxDriftMs`, `p95DriftMs`, `rateAdjust`, `failReason`, `nativeMuted`, `workletActive`), and separated `historicalNetworkTrace` from active `networkTrace`.

### Verification & report
- Waveform continuity & P1 suite (`tools/ace241_check.mjs`, Firefox 162, `mock-cubeb`, `media.autoplay.block_webaudio = true`): `15/15 PASS` — `44.1 kHz` stereo NEUTRAL (`THD+N 1.63% / 1.57%`, `deltaRatio 1.00`, `0` glitches/gaps/underruns/overruns), `44.1 kHz` stereo Soft (`THD+N 1.78% / 1.73%`), `48.0 kHz` stereo Hermite resampling (`THD+N 1.41% / 1.38%`), `44.1 kHz` mono (`THD+N 0.26% / 0.32%`), dynamic signal (`19.98 → 7.35 dB`, `0` underruns/clipping), `5.5 s` burst/jitter delivery (`THD+N 1.61% / 1.37%`), seek/pause/resume/A-B single-output invariant, first-load autoplay, two-player page, `buffer_starvation` fail-open preserving user mute, clean popup UI & anonymized `Copy diagnostics`, plus DRM & `Auto-CORS` priority regressions.
- `node tools/ace2_unit.mjs`: `ALL PASS`; `web-ext lint --source-dir dist/firefox`: `0` errors / `0` warnings / `0` notices.

## [2.4.0] — 2026-12-14 (Firefox)

### Added — Isolated Extension Audio Pipeline (Progressive MP4)
- **Streaming MP4 Audio Demuxer (`src/core/mp4_audio_demux.js`):**
  - Parses progressive MP4 boxes (`ftyp`, `moov`, `trak`, `mdia`, `mdhd` v0/v1, `hdlr`, `stbl`, `stsd` v0/v1/v2, `esds`, `stts`, `stsc`, `stsz`/`stz2`, `stco`/`co64`) for AAC-LC/HE-AAC, MP3, and Opus tracks.
  - Supports both faststart MP4 and `moov`-at-EOF MP4 via bounded pre-`moov` range capture (`512 KB`) and `Range 206` streaming.
  - Detects encrypted/DRM tracks (`pssh`, `sinf`, `enca`, `encv`, `schm`, `tenc`) and rejects them immediately (`fail-open`, native playback untouched).
  - Separates compressed sample storage (`SOFT 4 MB` / `MAX 12 MB`, focus-aware eviction) from decoded PCM.
- **Isolated Background Audio Engine (`src/iso_audio_bg.js`):**
  - Attaches `webRequest.filterResponseData` strictly to `types: ['media']` responses on explicitly allowed, non-excluded tabs/frames with unconditional `filter.write(ev.data)` pass-through in `try/finally` and zero `Access-Control-Allow-Origin` or `crossorigin` modifications on the page.
  - Decodes compressed audio samples via `WebCodecs AudioDecoder` inside `moz-extension://` and processes them through ACE's native DSP graph (`src/core/dsp.js`: compressor, make-up gain, soft limiter, site profiles, live meter, A/B bypass).
  - Keeps decoded PCM strictly bounded (`<= 1.5 MB`), cleans buffers in `onended`, suspends `AudioContext` and frees all decoded PCM after 4 s of pause.
  - Synchronizes playback (`play`, `pause`, `waiting`, `seeked`, `loop`, `playbackRate`, `volume`, `userMuted`), supports multiple concurrent tabs/players, and preserves `captureStream()` + `Auto-CORS` priority.
- **Fail-open & Independent Watchdog (`src/core/capture.js`, `src/relay.js`, `src/adapter_firefox.js`):**
  - Mutes the native `<video>/<audio>` element only after synchronized extension audio is active, using ACE's virtual `muted` property so user-initiated mute is always preserved on fail-open or disable.
  - Independent heartbeat watchdog (`1.8 s` timeout) + Port `onDisconnect` handler guarantee automatic return to native playback even if the non-persistent background page terminates silently.
  - Preserves A/B bypass without destroying the demuxed MP4 state (instant toggle without re-downloading).
- **UI & Permissions (`src/popup/*`, `src/options/*`, `src/background.js`, `src/core/i18n.js`):**
  - Opt-in toggle in Options (`#isoAudioSw`) and one-click enable button in Popup (`#isoEnableBtn`) requesting optional `webRequest`, `webRequestBlocking`, and `*://*/*` (while keeping `allowlist` scoping intact and revoking unused optional permissions on disable).
  - Honest status label (`workingIso`) and cached-media hint (`isoCachedHint`) without forcing a second full download on already-cached media.

### Verification & report
- Targeted `mock-cubeb` verification (`tools/ace240_check.mjs`, Firefox 162, `media.autoplay.block_webaudio = true`): `18/18 PASS` — faststart cross-origin 302+32-hex scenario (`19.92 → 4.19 dB`, `1` CDN download `219 052 / 219 052 B`, SOP/privacy verified), `moov`-at-EOF (`23.78 → 3.66 dB`, `1` CDN download), sync/seek/`playbackRate=1.25`/`volume=0.5` (`maxDriftMs: 41.5 ms`, `maxDecodedPcmBytes: 835 584 B`), pause suspend (`decodedPcmBytes: 0`, `acState: suspended`), user `muted=true` preservation on fail-open, 2 concurrent tabs, independent watchdog recovery (`2 966 ms`), DRM `pssh` rejection, unallowed origin `0` filtered requests, permission revocation fail-open, cached-media zero-redownload, and `Auto-CORS` priority regression.
- `node tools/ace2_unit.mjs`: `ALL PASS`; `web-ext lint --source-dir dist/firefox`: `0` errors / `0` warnings / `0` notices.

## [2.3.5] — 2026-12-14 (Firefox)

### Changed & Fixed
- **Granular sensitive-path classification & server-verified public `hex_segment` bridge:**
  - Replaced binary `isSensitivePath()` with `AceSites.classifySensitivePath()` / `acClassifySensitivePath()`
    distinguishing `'named_segment'` (`/token/`, `/auth/`, `/session/`, `/private/`, etc.), `'jwt_segment'` (`eyJ...`),
    `'hex_segment'` (intermediate 32+ hex directory IDs), and `'invalid_path'`, without leaking path segments or URLs
    into anonymized diagnostics (`sensitivePathKind`, `sensitivePathHop`, `finalCachePublic`).
  - Investigated and proved on Firefox 162 (`mock-cubeb`) that even in an extension `ISOLATED` world content script
    (`ExpandedPrincipal` with `*://*/*`), `captureStream()` outputs silence (`maxPeakCaptureStream: 0`) on cross-origin
    and `302`-redirected non-CORS media, confirming CORS-less capture without ACAO is not possible in Firefox MV2.
  - Kept unconditional rejections for `'named_segment'`, `'jwt_segment'`, hidden 32-hex segments introduced only after a
    `302 Location` (`bridgeErrHiddenRedirectHex`), `local` / `collection` rules, and unverified/capability 32-hex URLs
    lacking server `Cache-Control: public` (even if returning anonymous `200`/`206`).
  - Enabled session-only `Allow once` (`exact` URL) for `hex_segment` media URLs present in the initial `source_url`
    when `Check redirect (read-only)` confirms `Cache-Control: public` (no `private`, `no-store`, `no-cache`,
    `Set-Cookie`, cross-origin `Cookie`, `Authorization`, `WWW-Authenticate`, or `Vary: Cookie / Authorization / *`),
    authenticated via `netDiagBridgeOffers` in `background.js` and re-verified on live media response headers in
    `onBridgeHeadersReceived` (note: `Cache-Control: public` indicates cacheability, not independent proof of publicity).

### Verification & report
- Targeted `mock-cubeb` verification (`ace235_check.mjs`): `11/11 PASS` (proving `mock-cubeb` isolation, compression of
  public 32-hex + `Cache-Control: public` media `19.96 → 7.43`, rejection of capability 32-hex without `public`,
  rejection of protected resources even WITH `Cache-Control: public` — `Set-Cookie`, `WWW-Authenticate`, and
  `Vary: Cookie, Authorization`, rejection of `/token/` and hidden redirect hex, and `Auto-CORS` regression),
  `ace2_unit.mjs`: `ALL PASS`, `web-ext lint`: `0` errors/warnings.

## [2.3.4] — 2026-12-14 (Firefox)

### Fixed & Improved
- **Aligned `Allow once` pre-classification, rule construction, and final validation:**
  - Replaced opaque `'invalidBridgeRule'` string failures with `AceSites.validateBridgeRule(...)`
    returning structured, anonymized reason codes (`bridgeErrSensitivePath`, `bridgeErrSignedQuery`,
    `bridgeErrOriginMismatch`, `bridgeErrExcluded`, `bridgeErrPrivateHost`, `bridgeErrSameOrigin`,
    `bridgeErrInvalidUrl`, `bridgeErrLocalRedirect`, `bridgeErrQueryPermanent`, etc.) in
    [src/sites.js](src/sites.js), without relaxing any path/query/origin/network safety checks.
  - Aligned `src/core/capture.js` (`acRedirectCandidateCheck`, `bridgeSkipReason: 'sensitive_path_blocked'`)
    and `src/background.js` (`netDiagBuildTrace`, chain-scoped `candidateCdn` tracking + `ruleBlockReason`)
    so `Check redirect (read-only)` never exposes `Allow once` for URLs rejected by validator rules
    (e.g. `isSensitivePath` / 32+ hex path segments, signed queries, embedded iframe/multi-hop origin mismatches)
    and no longer lets unrelated background XHRs overwrite the media redirect target origin.
  - Updated `src/popup/popup.js` and `src/options/options.js` + `src/core/i18n.js`:
    - Validates `bridgeCandidate` via `AceSites.validateBridgeRule` **before** calling `permissions.request(...)`
      so invalid rules never request unused `webRequestBlocking` permissions or fail with raw `invalidBridgeRule`.
    - Removed early `return` during `flash()` in `renderStatus()`, ensured `refreshBridgeState()` runs in `finally`,
      hides unapplicable `Allow once` button on rejection, displays localized EN/RU failure explanations, updates
      `#netDiagNote` when the session rule becomes active (stopping stale "Allow once available" hints), and exports
      anonymized `bridgeBlockReason` in `Copy diagnostics`.

### Verification & report
- Targeted `mock-cubeb` verification (`ace234_check.mjs`): `9/9 PASS` (with pre-playback `mock-cubeb`
  isolation proof, popup reopen persistence, pre-granted permissions flow, sensitive 32-hex path rejection,
  and iframe `originMismatch` rejection), `ace2_unit.mjs`: `ALL PASS`, `web-ext lint`: `0` errors/warnings.

## [2.3.3] — 2026-12-14 (Firefox)

### Changed & Fixed
- **Session redirect bridge for `302` (`Set-Cookie` on 302 only, `?query`, missing `ACAO` on final CDN):**
  - Reviewed and narrowed overly broad bridge heuristics across [src/sites.js](src/sites.js),
    [src/background.js](src/background.js), [src/core/capture.js](src/core/capture.js),
    and [src/popup/popup.js](src/popup/popup.js):
    - Separated **redirect `Set-Cookie`** (allowed on the intermediate same-origin `302` hop)
      and **first-party same-origin `Cookie` headers** from **cross-origin request `Cookie`**,
      `Authorization`, `WWW-Authenticate`, `Cache-Control: private`, final `200/206 Set-Cookie`,
      and non-media (`text/*`, `application/json`, `application/xml`) responses (all remain strictly rejected).
    - Added explicit `allowRedirect: true` strictly for **session-only (`storage.session`)**
      `exact` URL rules targeting a verified `cdn` origin after explicit click-only read-only
      inspection; permanent (`storage.local`) rules continue to reject page-origin redirects and queries.
    - Tracks verified final redirect URLs per tab session (`approvedFinalUrls`) so `206` Range seeks stay compressed.
- **Separated read-only `media` vs `probe` traces and cookie/auth booleans:**
  - Read-only network diagnostics (`Check redirect (read-only)`, visible directly in the popup when
    `nosignal` occurs) now uses non-blocking `onBeforeSendHeaders` (`['requestHeaders']`) booleans
    to distinguish `redirect_set_cookie_only`, `cookie_in_cross_origin_request`, `auth_in_request`,
    `set_cookie_on_final_response`, and `document_or_private_response`, reports `mediaChains` vs `probeChains`,
    clears `active: false` reliably on finish, and surfaces **Allow once** (`session`) when safe without touching URL leaks in **Copy diagnostics**.

### Verification & report
- Targeted `mock-cubeb` verification: `ace233_check.mjs` (`10/10 PASS`), `ace232_check.mjs` (`7/7 PASS`),
  `ace22_check.mjs` (`14/14 PASS`), `ace2_unit.mjs` (`ALL PASS`), `web-ext lint` (`0` errors/warnings).

## [2.3.2] — 2026-12-14 (Firefox)

### Changed & Fixed
- **HEAD → `GET Range` fallback even when `HEAD` rejects without CORS (`acProbeCorsHead`):**
  - Previously, when a `HEAD` probe failed in `.catch()` (for example `405`/`403`
    returned without `Access-Control-Allow-Origin`, or reset `HEAD`), ACE jumped
    straight to `redirect: 'manual'` on same-origin URLs without attempting a
    lightweight credential-less `GET` (`Range: bytes=0-0` + `body.cancel()`). Now
    `acProbeCorsHead` always tries `GET_RANGE` before classifying failure or opaque
    redirect, and checks actual final `res.url` / `gr.url` origin instead of
    treating same-origin-to-same-origin redirects as cross-origin.
- **Honest opaque-redirect classification:**
  - When both `HEAD` and `GET Range` fail and `redirect: 'manual'` yields an
    `opaqueredirect` (`status: 0`), ACE no longer claims `"Cross-origin redirect without CORS"`.
    It reports `originRelation: 'unknown_after_redirect'`, `detailReason: 'redirect_cors_unconfirmed'`,
    `bridgeSkipReason: 'opaque_redirect_unknown_target'`, and shows popup status
    **`Redirect detected — CORS unconfirmed`** (keeping native audio untouched).
- **Optional click-only read-only network diagnostics (`Inspect media requests (read-only)`):**
  - On explicit user click in Popup (`More`), requests optional non-blocking
    `webRequest` permission (never `webRequestBlocking`, never alters headers)
    for up to 12 seconds on the active tab, triggers one credential-less `HEAD`
    + `GET Range` probe without reloading the player, and attaches an
    anonymized `networkTrace` (redirect count, origin change, `ACAO` match, HTTP
    codes, refusal diagnosis — zero URLs, hosts, `Location`, paths, query,
    cookies, or full headers) to the popup summary and **Copy diagnostics** JSON.

### Verification & report
- Passes on neutral `mock-cubeb` stand: `ace2_unit.mjs` (`ALL PASS`),
  `ace232_check.mjs` (`7/7`), `ace231_check.mjs` (`12/12`), `ace21_check.mjs`
  (`19/19`), `ace22_check.mjs` (`14/14`), `ace23_check.mjs` (`17/17`), plus
  `web-ext lint` (`0` errors/warnings).

## [2.3.1] — 2026-12-13 (Firefox)

### Added
- **General → Automatic compatibility (`autoCorsGlobal`, `false` by default):**
  - When enabled on allowed sites (including Global mode), automatically performs a
    single `acCorsReloadElement` when `HEAD` or `GET Range: bytes=0-0` confirms CORS
    support, without requiring manual popup `Reload` clicks.
  - Preserves per-site `autoCorsSites` toggles, playback position, `playbackRate`,
    `volume`, `muted`, and playing state across reload; keeps manual `Reload` as
    fallback and cleanly preserves existing settings on upgrade.
- **Pre-load dynamic `<source>` detection & `HEAD` → `GET Range` fallback:**
  - `HTMLMediaElement.prototype.play()` now triggers `acPrepAutoCors(this, null)`
    before `AC_ORIG_PLAY` so DOM-inserted `<video><source>` players are caught
    before load; `acProbeCorsHead` falls back from `HEAD` `400/403/405/501` to a
    credential-less `GET` with `Range: bytes=0-0` + `body.cancel()`, and detects
    opaque cross-origin redirects on same-origin URLs (`redirect: 'manual'`).
- **Anonymized diagnostics export & granular status reasons:**
  - Added **More → Copy diagnostics** in the popup and **Copy anonymized JSON**
    in Options → Diagnostics (`sourceKind`, `originRelation`, `hasQuery`, `probe`,
    `captureStreamReady`, `frameType`, `permissions`, `bridgeRuleStatus`,
    `detailReason`, `stats`) with zero hostnames, URLs, paths, query values, full
    headers, titles, cookies, or IDs.
  - Added specific `nosignal` causes (`detailAutoFailed`, `detailRedirectNoCors`,
    `detailCorsUnconfirmed`, `detailOutsideRule`, `detailRuleBlocked`,
    `detailMissingPerms`) and optional Options CORS rule editor prefill (`CORS rule…`)
    only for valid 2.3.0 public URLs without auto-granting permissions.

### Fixed
- Fixed mixed Russian/English string in English mode (`Working: 1 плеер` →
  `Working: 1 player`) via localized `playerForms` in `src/core/i18n.js`.
- Unified Global-mode site exclusion toggle wording in English (`Remove exclusion`
  instead of `Allow site`) and updated outdated bottom `hint` copy.
- Eliminated startup `"No data"` delay in popup by sending immediate `ac-live` state
  on `ac-ping` from `src/relay.js`.

### Verification & report
- All neutral `mock-cubeb` test suites pass (`ace2_unit.mjs`, `ace21_check.mjs`
  19/19, `ace22_check.mjs` 14/14, `ace23_check.mjs` 17/17, `ace231_check.mjs` 12/12)
  plus `web-ext lint` (0 errors/warnings).

## [2.3.0] — 2026-12-13 (Firefox)

### Added
- **Persistent vs session CORS rules (`storage.local` + `storage.session`):**
  - Popup actions per resource: **Allow once** (session-only, clears on restart),
    **Always allow** (permanent in `storage.local`, restricted to stable public
    URLs without query params or sensitive paths), **Block** (priority over allow),
    **Forget rule**, and **Grant access** when saved rules lack Firefox permissions.
  - Auto-apply consented CORS rules (`acCorsReloadElement`) on matching media loads
    without re-prompting, while keeping `Disabled` / exclusions / `Block` /
    missing permissions higher priority than `Allow`.
- **Limited collection rules (`scope: 'collection'`):**
  - Explicit `(page, cdn, pathPrefix)` rules via the Options rule editor, rejecting
    root `/`, wildcards, regex syntax, private/signed paths, cookies, auth, and
    neighbor directories outside `pathPrefix`.
- **Unified uBlock-style Options dashboard (`src/options/`):**
  - Navigation across 9 sections (`General`, `Audio`, `Presets`, `Allowed sites`,
    `Excluded sites`, `CORS rules`, `Diagnostics`, `Advanced`, `Backup & Restore`),
    live search on site lists, CORS rule editor, local-only diagnostics, and two-step
    `Reset to default settings…`.
- **Safe `Backup & Restore` / `Export & Import rules` (`schemaVersion: 3`):**
  - Exports/restores settings, presets, profiles, site lists, and safe permanent CORS
    rules (never exports session rules, tokens, or browser permissions).
  - Validates JSON before mutating settings, shows change preview, and requires
    explicit scope confirmation for imported CORS `allow` rules without silently
    granting Firefox permissions.

### Changed
- Separated Firefox optional permissions from ACE rule state: existing permissions
  are reused without re-prompting (`permissions.request` invoked synchronously on
  explicit gesture only when missing); deleting/blocking rules revokes unused
  `webRequestBlocking` and CDN origins without touching `allowedSites`, `autoCorsSites`,
  or `*://*/*`.

### Known limitations & report
- Permanent exact rules reject URLs with query strings (those remain session-only).
- Removing a rule blocks new requests immediately; clearing already-decoded frames
  from Firefox's `MediaCache` in an already-open tab still requires reloading that tab.
-

## [2.2.1] — 2026-12-13 (Firefox, experimental)

### Changed & Hardened
- **Exact public resource consent (`{ page, cdn, url }`):** CORS header rewriting
  now applies strictly to the explicitly consented normalized resource URL
  (`#hash` stripped), never across other URLs on the same `(page, cdn)` origin
  pair (`onBeforeRequest` + `onBeforeRedirect` `approvedReqs` allowlist and
  exact-URL matching in `capture.js`).
- **Session-only storage:** `corsBridgeRules` live strictly in memory and
  `storage.session` and are never written to `storage.sync` or disk; never store
  signed or tokenized URLs (`hasSignedQuery` rejected on offer, consent, and request).
- **Scoped `Cache-Control: no-store`:** injected strictly into actually modified
  responses; unmodified responses (including streams without an explicit rule or
  already carrying `ACAO`) keep their original `Cache-Control`.
- **Explicit revocation & cache boundaries:** revoking a rule immediately stops
  header rewriting and revokes `webRequestBlocking` and unused CDN host access;
  UI clarifies that already-open tabs should be reloaded to drop Firefox's
  internal `MediaCache`.
- **Frame race hardening & IPC optimization:** `ac-recheck` waits for delivery
  of updated settings to `engine.js`, `ac-check` avoids duplicate `load()` calls
  with cached session state and verifies non-origin frames (`about:blank` /
  `about:srcdoc`) via `webNavigation.getFrame` prior to injecting `engine.js`.

## [2.2.0] — 2026-12-13 (Firefox, experimental)

### Added
- **Experimental per-pair CORS bridge for public media without `ACAO`:**
  strictly opt-in per `(pageOrigin, cdnOrigin)` pair (off by default even in
  `global` mode). Requests `webRequest` + `webRequestBlocking` + exact
  `cdnOrigin/*` host access only on explicit user click in the popup, modifies
  only `types: ['media']` responses (`200`/`206`/`3xx`) that carry no cookies,
  `Authorization`, `Set-Cookie`, `WWW-Authenticate`, `Cache-Control: private`,
  signed query tokens, or private-network targets from public sites, and injects
  exact-origin `Access-Control-Allow-Origin`, `Vary: Origin`, and
  `Cache-Control: no-store` to prevent cross-tab HTTP cache poisoning.
- **Management & revocation:** active pairs are listed in Options with one-click
  removal, which restores native playback on open tabs and revokes
  `webRequestBlocking` and unused CDN host permissions.

### Known limitations
- Cross-tab HTTP cache poisoning is blocked via `Cache-Control: no-store`, so
  modified media responses do not persist in disk HTTP cache (`Range`/seek hits
  network while bridged). Within the same live document tab before reload,
  Firefox's internal `MediaCache` may retain decoded buffers.
-

## [2.1.0] — 2026-12-13 (Firefox, unreleased)

### Added
- **CORS CDN recovery without page `crossorigin`:** when a cross-origin or
  redirected media element produces silence (`nosignal`) on an allowed site,
  ACE performs a single credential-less CORS `HEAD` probe (zero media body
  downloaded). If the server allows CORS, the popup offers an explicit
  **Reload** action («Сервер разрешает CORS — перезагрузить плеер со сжатием»)
  that preserves playback position, state, volume, and mute, and reverts to
  native playback without loops if `GET`/range CORS fails.
- **Experimental per-site auto-CORS (off by default):** optional toggle in the
  popup («More») that sets `crossorigin="anonymous"` before media loads on that
  site and automatically rolls back to native playback on error.
- **`about:blank` / `about:srcdoc` iframe support:** `relay.js` registers with
  `matchOriginAsFallback: true` and `background.js` verifies the real inherited
  ancestor origin, while strictly rejecting sandboxed iframes with opaque
  (`'null'`) origins.
- **Detached `new Audio()` support:** lightweight `HTMLMediaElement.prototype.play`
  hook (active only on armed allowed sites) captures detached audio elements and
  distinguishes them from DOM-removed players, releasing resources on
  `pause`/`ended`.
- **Operation modes & global exclusions:** explicit `allowlist` (default),
  `global` (`*://*/*` requested only on explicit owner action), and `disabled`
  modes, plus a user-editable exclusion list seeded with YouTube, Twitch, and
  known DRM services (enforced on both top pages and nested iframes).
- **Batch permissions:** popup allows all detected third-party embedded players
  on a tab in one click with host display; options page supports batch
  newline/comma-separated origin additions (without wildcards).

### Known limitations
- Cross-origin media whose server refuses CORS (`Access-Control-Allow-Origin`
  absent) cannot be captured in Firefox 162 (`tabCapture` Bug 1391223,
  `getDisplayMedia` tab audio Bug 2102404, and `audioipc` tab capture
  Bug 2103539 are not yet shipped); native playback remains intact.

## [2.0.0] — 2026-12-07 (Firefox, unreleased)

### Changed
- **Firefox is opt-in per site.** Nothing is processed until the owner allows the
  site from the popup («Allow on this site») or on the options page. Host access is
  requested only on that action; on sites that are not allowed the extension does
  not inject anything. Embedded players from other sites are allowed separately.
- Firefox engine rebuilt on the standard `HTMLMediaElement.captureStream()`:
  the element keeps its own audio until the DSP is confirmed audible, and returns
  to native sound without a reload on pause, source change, A/B, master off,
  consent revoked or extension removed. No element hook, no
  `createMediaElementSource`. Minimum Firefox is now 149 (first version with
  `captureStream()` enabled by default).
- The consent list has a single writer (the background script): the popup and the
  options page can no longer overwrite each other's changes. Disabling a site also
  revokes the host access Firefox granted for it.

### Removed
- Chrome/Edge build from this branch (1.2.2 remains the last version for them).

### Known limitations
- Cross-origin media without CORS is not compressed (the browser exposes a silent
  capture); it keeps playing untouched and the popup says so.

## [1.2.2] — 2026-11-29

### Added
- Startup errors are now displayed inside the popup itself (⚠ + message) —
  no silent freezes; init failures land in the status line.

## [1.2.1] — 2026-11-29

### Fixed
- Popup failed to render its controls (empty preset list, missing values,
  frozen status): `renderMaster` was called but never defined — the whole
  render crashed on the first line. Now the popup renders fully.
- Rows marked `hidden` stayed visible: `.row { display: flex }` overrode the
  UA `[hidden]` rule; a `[hidden] { display: none !important }` guard was added
  (popup and panel).
- A/B button had no label on open; it is now rendered on init.

### Added
- Built-in error surface: if anything fails during popup startup, the error
  text is shown directly in the popup (warn style) instead of a silent freeze.
- Firefox permission hint: when no frame responds after a few seconds, the
  status explains that Firefox site-access permission must be allowed
  (extension icon → Permissions) and the page reloaded.

## [1.2.0] — unreleased

### Added
- Interface languages: Russian and English (auto-detected from the browser,
  overridable in "More"); the whole panel, popup and manager-menu commands
  are localized
- Themes: dark (default, preserves the familiar look), light and follow-system;
  choice is stored in settings
- Unified core: extension builds and the userscript are assembled from the same
  engine and settings schema (`src/core/`)
- Settings schema v2 with validation/clamping of all untrusted input and
  lossless migration from v1.x (values and floating-button position are kept)
- Site profiles: optional per-hostname overrides with explicit make-own /
  reset-to-global actions; profile list with delete (panel)
- Output limiter (off by default): soft saturation after the make-up gain with
  an adjustable ceiling (default −1 dBFS); honestly labeled as soft, not brickwall
- Metering: IN and OUT levels in dBFS with peak hold, a CLIP indicator, and the
  existing gain-reduction meter; silence shown as −∞ (distinct from zero)
- User presets: save/rename/delete your own presets (built-ins stay immutable);
  they appear in the preset selector under "Мои"
- Settings import/export as JSON with schemaVersion, validation, a preview and
  merge/replace modes; a backup copy is written before replace
- A/B button: instantly compare processed vs transparent bypass (session-only,
  never touches profiles or site exceptions)
- Keyboard shortcuts: Alt+Shift+C toggles the compressor, Alt+Shift+P cycles
  built-in presets (extension: commands API; userscript: local, ignores text
  input fields)
- Diagnostics panel section: engine version, media/hooked/skipped/conflict
  counts, AudioContext state, limiter and profile status, one-click
  de-personalized summary copy (no URLs)
- Per-site override of the built-in DRM skip list ("Try anyway" button;
  built-in entries are never bypassed automatically)
- Late-CORS detection: a hooked element switching to a non-hookable source is
  reported in the panel with a reload suggestion
- Players removed from the DOM release their audio graph and reconnect when
  brought back; AudioContext resumes on tab visibility change
- Version consistency check at build time (`src/version.json` feeds all targets)

### Changed
- Preset renamed to "Standard" in the UI (values unchanged)
- Extension version aligned to 1.2.0

## [1.1.0] — 2026-11-15 (userscript)

### Fixed
- Panel controls moved off native defaults: custom switches and slider drag on
  pointer events — the panel now works on pages that globally call
  `preventDefault()` on mousedown/click
- Panel events no longer leak to the page; Esc closes the panel

## [1.0.0] — 2026-11-15

### Added
- First release: Chrome/Edge (MV3) and Firefox (MV2) extensions
- Userscript variant with a floating panel: presets, manual knobs, make-up
  gain, live gain-reduction meter, per-site exceptions, conflict reporting
