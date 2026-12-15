# Audio Compressor Everywhere — Chromium MV3 (`2.0.0`)

*Read this in Russian: [CHROMIUM.ru.md](CHROMIUM.ru.md) · Main project overview: [README.md](../README.md)*

The **Chromium MV3** edition is an experimental standalone extension for **Chrome**, **Microsoft Edge**, and compatible Chromium browsers (`minimum_chrome_version: "116"`). It replaces per-element DOM hooking with browser-native tab audio capture and runs the shared ACE `2.5` Web Audio DSP pipeline inside a single Manifest V3 offscreen document.

## How it differs from Firefox & Userscript builds

| Feature / Aspect | Firefox ACE (`2.5`) | Chromium MV3 (`2.0.0`) | ACE Lite Userscript |
| --- | --- | --- | --- |
| **Audio pipeline** | `HTMLMediaElement.captureStream()` + optional Isolated MP4 (`WebCodecs`) | `chrome.tabCapture` + MV3 `offscreen.html` + `Web Audio` | Same-origin / CORS `createMediaElementSource` |
| **Scope** | Individual media players (`allowlist` / `global` / auto-CORS) | **Active tab audio as a whole**, explicit user click per tab | Per-page compatible `<video>` / `<audio>` |
| **No-CORS media / iframes** | Isolated MP4 (progressive MP4) or optional CORS rules | Captured transparently with tab audio without page CORS headers | Not captured (browsers block Web Audio reads) |
| **Activation** | Automatic on allowed sites | Manual per-tab start via toolbar popup (`activeTab`) | Automatic on `@match` sites (unless paused/excluded) |
| **Permissions** | `storage`, `scripting`, `webNavigation` (+ optional host/network) | `tabCapture`, `activeTab`, `offscreen`, `storage` (no `<all_urls>`, no `tabs`) | Userscript manager grants / zero network APIs |
| **Native restoration** | Reconnects / fails open | Stopping capture closes tracks/context cleanly without reload | Plays unchanged on unsupported/unhooked elements |

## Architecture Overview

1. **Toolbar Gesture & `activeTab` (`popup/popup.js`):** Capture starts only when the user explicitly opens the ACE popup on the target tab and clicks **Start tab capture** (or overrides an excluded host via **Force capture**). The popup calls `chrome.tabCapture.getMediaStreamId({ targetTabId })`.
2. **Service Worker Coordinator (`background.js`):** Coordinates per-tab sessions (up to `8` active tabs at once), serializes offscreen lifecycle operations, tracks live tab mute/unmute (`tab.mutedInfo.muted`), and reconciles `chrome.storage.session`, `chrome.tabCapture.getCapturedTabs()`, and `chrome.runtime.getContexts()` after MV3 Service Worker suspension or restart.
3. **Offscreen DSP Engine (`offscreen.html` + `offscreen.js`):** Runs audio-only capture (`video: false`), routes `MediaStreamAudioSourceNode -> acCreateDsp (DynamicsCompressorNode + make-up GainNode + optional soft WaveShaperNode limiter) -> output GainNode -> AudioContext.destination`.
   - When the user mutes the browser tab, Chromium continues delivering raw PCM to `tabCapture`, so the extension explicitly attenuates the offscreen output gain and sets the toolbar badge to `MUTE`.
   - **A/B compare** toggles smooth dry/wet DSP bypass inside the active captured stream without stopping capture.
   - **Automatic idle shutdown:** When the last captured tab stops, the offscreen document closes immediately (`0` active contexts in idle).
   - **Direct popup meter port:** Live IN/OUT/GR meters connect directly from `popup.js` to `offscreen.html` over `chrome.runtime.connect({ name: 'cr-meter' })` and stop immediately when the popup closes without waking the Service Worker.
   - **Edge popup behavior:** In Microsoft Edge, `chrome.offscreen.createDocument()` closes the currently open toolbar popup immediately while capture proceeds in the Service Worker; reopening the popup displays the active **Stop capture** button, live status, A/B controls, and meters unambiguously.
4. **Origin & Lifecycle Guard (`policy.js` & `background.js`):**
   - `tabCapture` retains `activeTab` access across **same-origin** navigations within the tab, keeping compression active.
   - On **cross-origin** navigation, when `activeTab` no longer resolves an origin (`origin_revoked` / `origin_changed`), or when a tab closes (including during in-flight async capture start), ACE cancels or stops that tab's session (`fail-open`) so the new site plays native audio cleanly.
   - Adding a captured host to exclusions on the Options page immediately stops ordinary (`non-forced`) active capture on that host, while sessions started explicitly via **Force capture** stay active until manually stopped or navigated.
   - Extended unrecoverable `suspended`/`interrupted` offscreen `AudioContext` states trigger automatic `fail-open` cleanup (`2.5 s` watchdog); if an individual `offscreen:stop` fails while other tabs share the offscreen document, ACE resets the offscreen document cleanly and marks affected tabs so no orphan capture remains hidden.

## Permissions Justification

`manifests/manifest.chrome.json` requests only four permissions and **zero** host permissions (`<all_urls>` is not requested, `tabs` is not requested, and no content scripts are injected):

- `tabCapture` — obtain an audio-only `MediaStream` ID for the active tab on explicit user click.
- `activeTab` — temporarily inspect the current tab's origin/title while the user interacts with the popup, without broad browsing history access.
- `offscreen` — host the hidden `offscreen.html` Web Audio graph required in Manifest V3 where Service Workers have no audio hardware/Web Audio API.
- `storage` — persist user presets, per-host compressor profiles, exclusions (`storage.local`), and active capture reconciliation metadata (`storage.session`).

## Controls, Presets & Shortcuts

- **7 built-in presets:** **Standard**, **Soft**, **Firm**, **Dialogue**, **Cinema**, **Voice**, and **Night / Late**, plus **Custom**, saved **My presets**, and per-host **Site profiles**.
- **Default exclusions:** Known conflicting platforms (YouTube, Twitch, and built-in DRM hosts) have **Start** blocked by default to avoid unintended double processing; users can override intentionally per session via **Force capture** or edit exclusions on the options page.
- **Compatible backup & restore:** Export/import JSON files on the options page (`options/options.html`). Settings exported from ACE `2.5` are imported safely (unsupported Firefox-only toggles such as `autoCorsGlobal` or `isoAudio` are ignored).
- **Keyboard shortcuts (`chrome://extensions/shortcuts` / `edge://extensions/shortcuts`):**
  - `Alt+Shift+B` — Toggle A/B compressor bypass on the active captured tab
  - `Alt+Shift+P` — Switch to the next built-in preset
  - `Alt+Shift+S` — Stop active tab capture and restore native audio

## Privacy & Local Processing

- All audio capture and Web Audio DSP happen **100% locally** inside the browser.
- **Zero telemetry**, zero accounts, zero external servers, and zero audio/video recording to disk.
- User-initiated anonymized diagnostics (`Copy anonymized JSON`) include only capability flags, active session counts, and parameter summaries — **no URLs, no hostnames, no paths, no `streamId` tokens**.

## Known Limitations

- **User click per tab required:** MV3 `tabCapture` + `activeTab` cannot auto-start silently when you open a tab or navigate across domains.
- **No per-element selectivity:** Captures all audible sources in that tab (video, background music, notifications) together.
- **Internal browser pages blocked:** `chrome://`, `edge://`, `about:`, and web store pages cannot be captured.
- **DRM / EME content:** Protected playback handling depends on the browser's `tabCapture` DRM policy; encrypted content may remain uncapturable or be muted by the browser pipeline.
- **Chrome `activeTab` capture quirk:** Pressing `Alt+Shift+P` or `Alt+Shift+B` works on already captured tabs, while starting a fresh capture requires clicking the extension icon/popup (browser user gesture).
- **Extra audio latency & resources:** Routing audio through an offscreen `AudioContext` adds one Web Audio playback context buffer (`~10 ms` context `baseLatency` / `~32 ms` context `outputLatency` observed at `48 kHz` under headless fake-audio test output; end-to-end A/V sync offset was not measured) and uses active processing memory/CPU while capturing (`0 MB` offscreen heap when idle; see measured tree Working Set & CPU figures in the compatibility notes). Actual desktop hardware latency depends on the OS audio backend.

## Build from Source

With Python 3 installed:

```sh
python build.py --zip --chromium
```

Outputs:
- Unpacked MV3 folder: `dist/chromium/`
- Release archive + checksum: `dist-release/audio-compressor-everywhere-2.0.0-chromium-mv3.zip` and `.sha256`

To install manually in Chrome or Edge:

1. Open `chrome://extensions` (or `edge://extensions`).
2. Enable **Developer mode**.
3. Click **Load unpacked** and select `dist/chromium/`.
4. Open a page playing audio, click the ACE toolbar icon, and choose **Start tab capture**.

## Browser Compatibility Matrix

| Browser / Channel | Version Tested | Test Method | Result & Notes |
| --- | --- | --- | --- |
| **Chromium (unpacked CFT / Playwright)** | `159.0.8154.6` | Automated CDP + real popup `triggerAction` + headless `--disable-audio-output` (`fake` stream verified + Win32 WASAPI `MATCH=0`) | **14 / 14 PASS** — real dynamic range compression (`20 dB -> 4.75 dB`, `-18.86 dB` GR), no-CORS media, `MUTE` badge/gain gating, A/B bypass, >30 s pause resume, offscreen crash & SW restart reconciliation, cross-origin auto-stop |
| **Microsoft Edge (Desktop MV3)** | `159.0.4402.55` | Automated CDP + real popup `triggerAction` + headless `--disable-audio-output` (`fake` stream verified + Win32 WASAPI `MATCH=0`) | **13 / 13 PASS** — same MV3 `tabCapture` + `offscreen` lifecycle verified end-to-end (`edge://sync` handled; note Edge auto-closes the popup window on `offscreen.createDocument()`, while capture proceeds normally in SW/offscreen) |
| **Google Chrome (Branded Desktop)** | `158.0.8127.108` (`>=116` supported) | **NOT TESTED automatically** | Branded desktop Chrome intentionally blocks CLI `--load-extension`; install manually via `chrome://extensions` -> **Load unpacked** (`dist/chromium`) |
| **Minimum Requirement** | `Chromium 116+` (declared minimum API target; not every intermediate build tested) | Manifest `minimum_chrome_version: "116"` | API floor for MV3 `chrome.offscreen` (`USER_MEDIA`) + `tabCapture.getMediaStreamId` |
