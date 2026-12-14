# Security Policy

## Reporting a Vulnerability

Please report security issues privately through GitHub Security Advisories for this repository rather than opening a public issue.

## Security Model & Architecture (ACE 2.x for Firefox)

- **Local-only audio processing:** Audio compression, limiting, metering, and isolated MP4 decoding/resampling run locally inside Firefox. There is no telemetry, no analytics, no account system, no remote code loading, and no external audio-processing server (`data_collection_permissions.required = ["none"]`).
- **Allowlist by default (`allowlist` mode):** On clean installation, the extension requests only `storage`, `scripting`, and `webNavigation` permissions with **no** `<all_urls>` host access and **no** static `content_scripts`. On non-allowed sites, ACE injects nothing.
- **Explicit optional permissions:**
  - Site host access or Global mode (`*://*/*`) is requested only on explicit user action, while default exclusions (`youtube.com`, `youtu.be`, `youtube-nocookie.com`, `twitch.tv`, and known DRM services) remain active in Global mode and nested iframes.
  - `webRequest` / `webRequestBlocking` permissions are optional and requested only when enabling explicit opt-in compatibility features (CORS rules or **Isolated MP4 audio**), and unused optional permissions are automatically revoked when those features are disabled.
- **CORS & network safety boundaries:**
  - Optional CORS compatibility checks use lightweight credential-less `HEAD` / `GET` (`Range: bytes=0-0`) probes.
  - **Isolated MP4 audio** observes `types: ['media']` transfers inside the privileged extension context using `webRequest.filterResponseData`, forwards original bytes to the media element untouched (`try/finally`), never exposes extracted media or cross-origin data back to web pages, and never modifies page CORS headers.
  - Permanent/session CORS rules enforce SSRF guards (blocking public-to-private/local targets), reject signed token queries, reject cross-origin `Cookie` / `Authorization` / `WWW-Authenticate` / `Cache-Control: private` / `Set-Cookie` on final responses, reject non-media content types, and isolate modified responses with `Cache-Control: no-store`.
  - Encrypted/DRM tracks (`pssh`, `sinf`, `enca`, `encv`, `schm`, `tenc`, EME) are rejected and left untouched in native playback.
- **Untrusted input validation:** Settings loaded from storage, backups, rules, and content messages are strictly validated and clamped in `src/core/settings.js` and `src/sites.js`.
- **Anonymized diagnostics:** User-initiated diagnostic exports omit complete URLs, hostnames, paths, query values, cookies, credentials, and media payloads.

## Known Design Boundaries

- Messages exchanged between the page `MAIN` world and extension `ISOLATED` world cannot be cryptographically authenticated against scripts on the same page; message handling validates payloads and scopes impact strictly to audio processing on that tab.
- In WebExtensions, enabling **Isolated MP4 audio** or **Global mode** requires optional `*://*/*` permission because redirected media CDNs may reside on arbitrary hosts; site-level allowlist and exclusion enforcement remain active regardless.
