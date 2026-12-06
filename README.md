# Audio Compressor Everywhere

A dynamic audio compressor for the web: quiet voices stay intelligible while explosions, music and effects get tamed. Works on most sites — video players, audio players, embeds.

Available as a browser extension (Chrome/Edge, Firefox) and as a userscript (Violentmonkey, Tampermonkey).

> **Firefox 2.0 (branch `ace-2.0`)** is opt-in per site: nothing runs until you allow the site
> from the popup. It needs Firefox 149+ and uses the standard `captureStream()` API, so the
> sound returns to native without a reload when you disable it. Acceptance results, install
> steps and limitations: `tools/ace2_run.mjs` (`reports/ace2-acceptance.json`).
> Everything below describes 1.x (the last version for Chrome/Edge and the userscript).

<p align="center">
  <img src="docs/screenshots/panel.png" width="292" alt="Control panel with live gain-reduction meter">
  &nbsp;
  <img src="docs/screenshots/gear.png" width="72" alt="Floating button">
</p>

## Why

Many streams mix loud effects with quiet speech. A compressor narrows the dynamic range: loud moments are pulled down and make-up gain lifts the quiet ones, so voices stay readable without riding the volume slider.

## Features

- Automatic compression of every `<video>`/`<audio>` element on the page, including players created dynamically (SPA) and inside iframes
- Built-in presets — **Standard** (−50 dB threshold, 40 knee, 12:1 ratio, 0 attack, 0.25 s release), **Soft**, **Firm** — plus a fully manual mode
- Every knob adjustable: threshold (−60…0 dB), knee (0…40), ratio (1…20:1), attack (0…1 s), release (0.05…1 s)
- Make-up gain (0…+24 dB) applied after the compressor to lift quiet voices
- Live gain-reduction meter
- Safe by design: only compatible sources are hooked (MSE/`blob:` streams like YouTube, same-origin media, CORS-enabled files). DRM services and cross-origin files without CORS are detected and skipped — the site's audio is never muted
- Global settings with per-site exceptions; the extension syncs settings via your browser account, the userscript stores them locally
- Conflict-safe: if a player is already owned by the site's own Web Audio graph, it is reported, never broken

## Install

### Chrome / Edge (extension)

1. `python build.py` → produces `dist/chrome`
2. Open `chrome://extensions`, enable **Developer mode**, click **Load unpacked**, select `dist/chrome`
3. Click the extension icon — the panel opens

### Firefox 128+ (extension)

1. `python build.py` → produces `dist/firefox`
2. Open `about:debugging#/runtime/this-firefox`, click **Load Temporary Add-on**, pick `dist/firefox/manifest.json`

### Userscript (Violentmonkey, Tampermonkey)

1. Install [Violentmonkey](https://violentmonkey.github.io/) or Tampermonkey
2. Create a new userscript, paste the contents of `dist/userscript/audio-compressor.user.js`, save
3. A floating 🎛 button appears on pages — click it to open the panel, drag it anywhere (the position is remembered). The manager menu has quick commands; Esc closes the panel

## How it works

A Web Audio graph is attached per media element:
`MediaElementAudioSourceNode → DynamicsCompressorNode → GainNode → destination`.

Whether an element can be hooked depends on its source:

| Source | Result |
|---|---|
| MSE/`blob:` streams (YouTube, Twitch, hls.js…) | compressed |
| same-origin media | compressed |
| `MediaStream` (`srcObject`) | compressed |
| cross-origin with `crossOrigin` attribute + CORS headers | compressed |
| cross-origin without CORS (direct mp4/mp3 links) | skipped safely, audio untouched |
| DRM services (Netflix etc.) | skipped |

Hooking is one-way (a Web Audio API limitation): disabling the compressor applies transparent parameters instead of unhooking. If a hooked element later switches to a non-hookable source, the panel reports it and suggests a page reload.

## Privacy

No telemetry, no network requests, no accounts, no remote code. Settings are stored locally (the extension may sync them through your browser's own account sync). The extension requests `<all_urls>` content-script access because its purpose is to work everywhere.

## Build from source

```bash
python build.py   # builds dist/chrome, dist/firefox and dist/userscript from src/
```

The audio engine, settings schema and presets live in `src/core/`; browser adapters and UI live next to them. A single version number in `src/version.json` feeds all build targets and is checked at build time.

Tests use real browser input over the DevTools protocol (`tools/*.mjs`) against `test/testpage.html` and `test/hostile.html` (a page that globally calls `preventDefault()` — the panel must survive it).

## Known limitations

- DRM-protected services and direct cross-origin files without CORS cannot be compressed (a Web Audio API restriction); they are detected and skipped
- A hooked element cannot be fully unhooked; disabling applies transparent parameters
- A site player that already owns its Web Audio graph is reported as taken, not broken

## License

[MIT](LICENSE)
