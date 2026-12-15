# Audio Compressor Everywhere Lite (Userscript)

*Read this in Russian: [USERSCRIPT.ru.md](USERSCRIPT.ru.md)*

**Audio Compressor Everywhere Lite (`ACE Lite`, v2.0.0)** is the standalone userscript edition of Audio Compressor Everywhere for **Violentmonkey** and **Tampermonkey**.

It reuses the shared ACE Web Audio DSP chain, smooth parameter ramping, make-up gain, soft output limiter, all 7 built-in presets, custom user presets, per-hostname site profiles, and localization while keeping an intentionally minimal, reversible architecture.

## What ACE Lite includes — and what it intentionally omits

ACE Lite is built strictly around the standard reversible browser API (`HTMLMediaElement.prototype.captureStream()` + Web Audio `DynamicsCompressorNode`) and avoids intrusive hooks or privileged network APIs:

- **Reversible native audio:** the underlying `<audio>` / `<video>` element stays unmuted until non-zero audio is confirmed on the captured stream, and restores native playback cleanly on A/B bypass, pause, removal, track loss, source change, cross-origin failure, disabling, or conflict detection.
- **Allowlist by default:** sites remain untouched (`Allowlist only`) until explicitly allowed. YouTube (`youtube.com`, `youtu.be`, `youtube-nocookie.com`), Twitch (`twitch.tv`), and listed DRM services are excluded by default (`DEFAULT_EXCLUSIONS`).
- **All 7 built-in presets + user presets + profiles:** **Standard (FFZ-like)**, **Soft**, **Firm**, **Voice / Dialogue**, **Podcast / Speech**, **Night / Late Watch**, and **Gentle**, plus **My presets** (save copy, rename, delete) and per-hostname profiles.
- **Shadow DOM controls:** compact draggable gear button (position persisted) + collapsible Shadow DOM panel (`adoptedStyleSheets` with `<style>` fallback, Russian / English UI, Auto / Dark / Light theme, keyboard shortcuts `Alt+Shift+C` / `Alt+Shift+P` / `Esc`).
- **Safe migration & GM-only trust boundary:** stores userscript settings strictly in extension-manager GM storage under `ace_userscript_v1` (fails closed with a warning if GM storage is unavailable or unreadable; never trusts page `localStorage` for permissions or Global mode). Performs a non-destructive read-only migration from legacy `1.2.2` GM `'settings'` (resetting default mode safely to `allowlist` and preserving custom presets/profiles/exclusions), offers an optional manual button to import only legacy DSP/position parameters from page `localStorage.__acSettings` (ignoring site permissions), and supports validated JSON backup export/import.
- **EME / DRM guard & best-effort conflict guard:** refuses/releases elements with `mediaKeys` or `encrypted` events, skips sandboxed opaque frames (`origin: 'null'`) and iframes whose parent origin is excluded, preserves BFCache (`pagehide`/`pageshow`), and performs best-effort automatic pause if the full Audio Compressor Everywhere browser extension is active on the page.

By design, ACE Lite does **not** contain:

- Irreversible `MediaElementAudioSourceNode` / `createMediaElementSource()` element hijacking
- Legacy `mozCaptureStream()` hooks
- Firefox **Isolated MP4** (`webRequest` / WebCodecs / `AudioWorklet`) or AI voice denoising (RNNoise WASM)
- CORS header rewriting, `crossorigin` attribute mutation, media re-downloading, or `GM_xmlhttpRequest` proxies
- Remote `@require` scripts or telemetry

Cross-origin media without permissive CORS headers (`nocors` / `SecurityError` in Chromium or silent capture track in Firefox) is automatically left untouched so native playback continues without interruption.

## Installation

1. Install **Violentmonkey** or **Tampermonkey** in a supported browser.
2. Build or obtain the script bundle (`dist/userscript/audio-compressor-lite.user.js` or `dist-release/audio-compressor-lite-2.0.0.user.js`).
3. Open the `.user.js` file in your browser (or paste/import it in the userscript manager dashboard) and confirm installation.
4. **Chromium MV3 / Microsoft Edge requirement:** open the extension details page for your userscript manager and enable **Developer mode** and/or **Allow User Scripts** (`chrome.userScripts`) so the manager can inject scripts into pages.

> **Coexistence with the ACE browser extension:** If you use the full Firefox ACE extension (`2.4.x` / `2.5.x`), disable the userscript in Violentmonkey/Tampermonkey to keep one clear audio controller. ACE Lite also includes a best-effort automatic pause if it detects the extension on a page, though manual disabling remains recommended when testing or using both.

## Metadata and permissions justification

| Metadata | Value | Reason |
| --- | --- | --- |
| `@match` | `*://*/*` | Required so you can enable ACE Lite on any HTTP(S) site via the allowlist or optional Global mode. On unallowed or excluded sites, no capture hook is attached; opaque sandboxed frames are skipped. |
| `@run-at` | `document-start` | Ensures isolated event handling and `play()` tracking before players start, plus early frame readiness. |
| `@inject-into` | `auto` | Allows injection in standard page contexts and strict-CSP (`script-src 'self'` / `style-src 'none'`) contexts via the manager's content/sandbox realm. |
| `@grant` | `GM_getValue`, `GM_setValue`, `GM_addValueChangeListener`, `GM_registerMenuCommand` | Strictly limited to local settings storage, cross-tab/frame state synchronization, and userscript menu toggles. No network (`GM_xmlhttpRequest`) grants are requested. |

## Browser and manager compatibility matrix

All automated browser checks below were run locally with hardware audio output isolated (`mock-cubeb` in Firefox; `--mute-audio --disable-audio-output` with verified `Stream 0:0 device_type === "fake"` and `0` Windows WASAPI sessions in Edge before playback).

| Browser & Manager | Status | Verified Coverage | Notes |
| --- | --- | --- | --- |
| **Firefox 162 + Violentmonkey 2.50.0 (MV2)** | **Tested — Passed (16/16)** | Allowlist default, dynamic-range compression (`4+ dB` DR reduction) without duplicate WAV download, strict CSP (`style-src 'none'`, Xray `muted` safety), honest no-CORS passthrough, A/B bypass & restore, seek/pause/resume/mute/volume, SPA replacement, detached `new Audio()`, presets + site profile reload persistence, multi-player single `AudioContext`, extension conflict guard, EME `encrypted` fail-open guard, opaque HTTP-URL sandbox frame + parent exclusion propagation, foreign `play()` wrapper preservation on disable + reload cleanup | Primary verified Firefox setup |
| **Firefox 162 + Tampermonkey 5.5.1** | **Tested — Passed (7/7)** | Isolated `userScripts` world: allowlist default, real compression + single download + live DSP meter, strict CSP (`style-src 'none'`, Xray `muted` safety), honest no-CORS passthrough, A/B bypass & restore | Runs cleanly in Firefox `userScripts` Xray sandbox |
| **Microsoft Edge 159 + Violentmonkey 2.50.0 (MV3)** | **Tested — Passed (8/8)** | Allowlist default, same-origin compression + virtual `muted`, Chromium dynamic `src` switch (`addtrack` track rebinding), A/B bypass & restore, cross-origin `SecurityError` fail-open, strict CSP (`style-src 'none'` via `adoptedStyleSheets`) | Requires enabling **Allow User Scripts** on `edge://extensions` |
| **Google Chrome + Violentmonkey / Tampermonkey** | **NOT TESTED** | — | Branded Chrome disables sideloading unpacked extensions via `--load-extension` |
| **Microsoft Edge + Tampermonkey** | **NOT TESTED** | — | Not included in automated manager runs |

## Build and test from source

With Python 3 and Node.js installed:

```sh
python build.py --userscript
```

Or build both the Firefox extension package and userscript artifacts together:

```sh
python build.py --zip --userscript
```

Generated artifacts:

- `dist/userscript/audio-compressor-lite.user.js` (+ `.sha256`)
- `dist-release/audio-compressor-lite-<version>.user.js` (+ `.sha256`)

To verify unit tests and syntax:

```sh
node --check dist/userscript/audio-compressor-lite.user.js
node tools/ace2_unit.mjs
```

## Known differences vs the Firefox extension (`2.5.0`)

- **No Isolated MP4 / no CORS rewriting:** cross-origin progressive MP4 streams without `Access-Control-Allow-Origin` fall back to original audio. Use the full Firefox extension if you need **Isolated MP4 audio** or per-pair CORS bridge rules.
- **Allowlist migration safety:** if migrating automatically from a legacy `1.2.2` userscript installation that used global mode, ACE Lite resets the initial mode to `allowlist` (`Allowlist only`) to avoid unexpectedly attaching to all sites; enabling **Global (except exclusions)** requires explicit confirmation.
