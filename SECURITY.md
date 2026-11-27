# Security Policy

## Reporting

Report vulnerabilities privately to the repository owner via GitHub security
advisories (or the contact listed in the repository profile). Please do not
open public issues for exploitable bugs.

## Scope and design notes

- The extension and the userscript run entirely locally: no network requests,
  no telemetry, no accounts, no remote code.
- Settings are stored locally (the extension may sync them through the
  browser's own `storage.sync`); the userscript uses GM storage with a
  localStorage fallback.
- Content scripts run with `<all_urls>` access by design: the product's
  purpose is to attach a Web Audio graph to media elements on any site.
- All settings data coming from storage or from web pages is validated and
  clamped (`src/core/settings.js`). Pages cannot trigger privileged actions.

## Known limitations

- Messages between the isolated world and the page world cannot be
  cryptographically authenticated against the page itself; the impact of a
  forged message is limited to audio parameters on that page.
- Web Audio hooking is one-way by API design; disabling uses transparent
  parameters (see README → Known limitations).
