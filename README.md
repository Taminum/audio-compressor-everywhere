# Audio Compressor Everywhere

**Hear the dialogue. Keep the action under control.**

*Read this in Russian: [README.ru.md](README.ru.md)*

Audio Compressor Everywhere (ACE) is a Firefox-first browser extension that reduces the difference between quiet and loud sounds in web videos and audio. Watch movies, streams and other media without constantly reaching for the volume slider.

ACE processes audio locally in your browser. No external audio drivers, virtual sound devices or separate desktop applications are required.

- **Companion Userscript edition (`ACE Lite`):** lightweight reversible build (`2.0.0`) for Violentmonkey and Tampermonkey sharing the 7-preset DSP engine via standard `captureStream()`. See [docs/USERSCRIPT.md](docs/USERSCRIPT.md).

<p align="center">
  <img src="docs/screenshots/popup.png" width="310" alt="ACE popup processing audio via the standard engine">
  &nbsp;&nbsp;
  <img src="docs/screenshots/popup-isolated.png" width="310" alt="ACE popup processing cross-origin progressive MP4 via Isolated MP4">
</p>

## Why ACE?

Quiet dialogue followed by an unexpectedly loud soundtrack is a common problem. Dynamic range compression reduces loud peaks, while adjustable make-up gain can bring quieter details forward. You decide how much compression you want.

## Features

- **Automatic compression** for compatible video and audio players, including dynamically created players, detached `Audio()`, and supported embedded iframes.
- **Two audio engines:** a lightweight Web Audio capture engine (`HTMLMediaElement.captureStream()`) and an optional **Isolated MP4 audio** engine for more difficult progressive MP4 sources.
- **Automatic Compatibility (`auto-CORS before load`):** optional toggle (disabled by default in **Sites & modes… → General**) that automatically handles CORS-compatible cross-origin media without repeated manual reloads.
- **Flexible controls:** threshold, knee, ratio, attack, release, make-up gain, and an optional soft output limiter (**Limiter (soft, not brickwall)**).
- **Presets and site profiles:** **Standard**, **Soft**, **Firm**, **Custom**, custom saved presets (**My presets**), and individual settings for websites.
- **Live audio meters:** **IN**, **OUT**, and gain reduction (**Compression**) with **CLIP** indication, plus **A/B compare** bypass with the original sound.
- **Allowlist and Global modes:** **Allowlist only (default)** or **Global (except exclusions)**, with per-site exclusions (YouTube, Twitch and known DRM sites are excluded by default) or **Disabled everywhere**.
- **Backup and restore:** export and import settings, profiles and safe CORS rules (**Backup & Restore**).
- **Built-in diagnostics:** copy anonymized compatibility and audio-engine details (**More → Copy diagnostics** or **Diagnostics → Copy anonymized JSON**) when troubleshooting.

- **Companion Userscript edition (`ACE Lite`):** lightweight reversible build (`2.0.0`) for Violentmonkey and Tampermonkey sharing the 7-preset DSP engine via standard `captureStream()`. See [docs/USERSCRIPT.md](docs/USERSCRIPT.md).

<p align="center">
  <img src="docs/screenshots/options.png" width="680" alt="ACE settings dashboard showing modes and optional compatibility toggles">
</p>

## Two engines, one compressor

### Standard audio engine

ACE uses the browser's standard media capture (`captureStream()`) and Web Audio capabilities to process compatible players, switching cleanly back to native audio when bypassed, disabled or removed. It is the preferred path for same-origin media, CORS-enabled resources and supported streams.

### Isolated MP4 audio

Introduced in ACE 2.4, this optional Firefox-specific engine (**Isolated MP4 audio (experimental, no-CORS)**) extends support to progressive MP4 media that the standard engine cannot capture, including supported cross-origin sources without CORS headers.

The extension observes the existing media transfer, passes the original bytes to the video player unchanged, extracts and decodes the audio track, and processes it through an isolated audio pipeline using WebCodecs (`AudioDecoder`) and `AudioWorklet`.

- No modification of the page's CORS headers by the isolated engine.
- No second full download of the video.
- Buffered audio playback with synchronization and recovery after supported seeks (`Range 206`) and buffering events.
- Original playback is retained or restored automatically (`fail-open`) when processing cannot continue safely.

Both optional compatibility modes (**Isolated MP4 audio** and **Automatic compatibility**) are disabled by default and require explicit user action to enable.

## Compatibility

| Media source | Processing |
| --- | --- |
| Same-origin or CORS-compatible media | Standard engine |
| Compatible progressive MP4 without CORS | Optional Isolated MP4 engine |
| Supported MSE/`blob:` streams | Standard engine, where available |
| HLS/DASH, WebM and other formats | Depends on standard-engine compatibility |
| DRM-protected media | Not supported (left untouched) |
| Incompatible or unavailable audio | Original playback |

YouTube (`youtube.com`, `youtu.be`, `youtube-nocookie.com`), Twitch (`twitch.tv`) and listed DRM sites are excluded by default to avoid conflicts with other extensions. Compatibility depends on the player, media format and browser capabilities.

## Installation

ACE requires **Firefox 149+** (`strict_min_version: 149.0`); the current `2.4.x` release line is developed and tested primarily on Firefox (verified on **Firefox 162**).

1. Download the signed Firefox `.xpi` from the [Releases](https://github.com/Taminum/audio-compressor-everywhere/releases) section.
2. Open `about:addons` in Firefox.
3. Open the gear menu, select **Install Add-on From File**, and choose the `.xpi`.
4. Open the ACE popup, choose a preset and allow a site (or configure **Mode** in **Sites & modes…**).

To try the optional engine, enable **Isolated MP4 audio (experimental, no-CORS)** in **Sites & modes… → General** (or click **Enable isolated MP4 audio** in the popup) and approve the requested permissions. An already cached video may need a new ordinary media request (such as reloading or an uncached seek) before processing can begin.

## Privacy and permissions

Audio processing takes place inside the browser, without a cloud audio-processing service, telemetry or accounts (`data_collection_permissions: none`). Settings are stored using browser extension storage, with supported preferences eligible for browser sync.

On clean install, ACE requests only `storage`, `scripting`, and `webNavigation` permissions and runs nothing until allowed. Optional **Automatic compatibility** checks may make lightweight credential-less `HEAD` / `GET` (`Range: bytes=0-0`) requests to media servers. **Global (except exclusions)** mode and **Isolated MP4 audio** require additional website/network permissions (`*://*/*`, `webRequest`, `webRequestBlocking`). The isolated engine uses these permissions solely to observe existing media transfers and process audio within the extension; it does not expose extracted media to web pages.

Diagnostic exports are user-initiated and designed to omit media contents, complete URLs, hostnames, paths, cookies and credentials. See [SECURITY.md](SECURITY.md) for details.

## Known limitations

- **Isolated MP4 audio** currently targets compatible progressive MP4 files; it is not a universal streaming decoder for HLS/DASH/MSE/WebM.
- DRM and encrypted tracks are not processed.
- Cached segments that Firefox serves purely from its local cache without a network `Range 206` request and that are outside the active demuxer buffer window may temporarily play without compression until the next network range or playback start.
- Some players or formats may remain incompatible. ACE is designed to preserve original playback when processing is unavailable.
- Current Firefox `2.5.x` extension features (**Isolated MP4 audio**, optional CORS bridge rules) do not apply to the standalone userscript edition (**ACE Lite**), which relies strictly on standard `captureStream()`. Legacy `1.2.2` extension builds remain archived.

## Userscript edition (ACE Lite)

For Chromium/Edge browsers with a userscript manager (`Allow User Scripts` enabled on MV3) or Firefox setups preferring a lightweight standalone script with no CORS or `webRequest` permissions, see [docs/USERSCRIPT.md](docs/USERSCRIPT.md) (Russian: [docs/USERSCRIPT.ru.md](docs/USERSCRIPT.ru.md)).

## Build from source

With Python 3 installed, run:

```sh
python build.py --zip --userscript
```

The Firefox build is generated in `dist/firefox`, the userscript in `dist/userscript/audio-compressor-lite.user.js`, and release packages + `.sha256` files in `dist-release/`. For local Firefox development, open `about:debugging#/runtime/this-firefox`, choose **Load Temporary Add-on**, and select `dist/firefox/manifest.json`.

To run unit tests, syntax checks, and lint the built Firefox extension:

```sh
node tools/ace2_unit.mjs
node --check dist/userscript/audio-compressor-lite.user.js
npx web-ext lint --source-dir dist/firefox
```

## License

MIT. See [LICENSE](LICENSE).
