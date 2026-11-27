# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/) and the project adheres to
[Semantic Versioning](https://semver.org/).

## [1.2.0] — unreleased

### Added
- Unified core: extension builds and the userscript are assembled from the same
  engine and settings schema (`src/core/`)
- Settings schema v2 with validation/clamping of all untrusted input and
  lossless migration from v1.x (values and floating-button position are kept)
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
