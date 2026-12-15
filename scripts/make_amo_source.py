"""Build and verify a self-contained offline AMO source archive for ACE 2.6+.

Creates dist-release/audio-compressor-everywhere-<version>-source.zip (ignored by git)
containing:
- Full JS/HTML/CSS extension source (src/, manifests/, icons/, build.py, LICENSE)
- Full Rust WASM wrapper source (src/wasm-rnnoise/) + vendored crates (vendor/, .cargo/config.toml)
- Offline build instructions (README.md / BUILD.md)

After creating the zip, extracts it into a fresh temp directory with an EMPTY
CARGO_HOME, rebuilds both the WASM binary (--offline --locked) and the extension
(python build.py), and verifies byte-for-byte identity against dist/firefox/.
"""
import json
import os
import pathlib
import shutil
import subprocess
import sys
import tempfile
import zipfile

ROOT = pathlib.Path(__file__).resolve().parent.parent
CRATE_DIR = ROOT / 'src' / 'wasm-rnnoise'
VERSION = json.loads((ROOT / 'src' / 'version.json').read_text(encoding='utf-8'))['version']

INCLUDE_FILES = [
    'LICENSE',
    'README.md',
    'CHANGELOG.md',
    'SECURITY.md',
    'build.py',
    'manifests/manifest.firefox.json',
    'scripts/build_wasm.py',
    'src/version.json',
    'src/sites.js',
    'src/background.js',
    'src/relay.js',
    'src/adapter_firefox.js',
    'src/iso_audio_bg.js',
    'src/iso_audio_worklet.js',
    'src/wasm-rnnoise/Cargo.toml',
    'src/wasm-rnnoise/Cargo.lock',
    'src/wasm-rnnoise/README.md',
    'src/wasm-rnnoise/THIRD_PARTY_NOTICES.md',
    'src/wasm-rnnoise/wasm-build.json',
    'src/wasm-rnnoise/src/lib.rs',
]
INCLUDE_DIRS = [
    'icons',
    'src/core',
    'src/popup',
    'src/options',
]


def build_readme(ver: str) -> str:
    return f"""# Audio Compressor Everywhere ({ver}) — Complete Offline Source Archive

## Overview
- Add-on ID: `audio-compressor-everywhere@taminum.addons` (Manifest V2, Firefox 149+)
- `Voice Denoise (Beta)` uses `ace_rnnoise_wasm.wasm` built strictly from `src/wasm-rnnoise/`
  (`nnnoiseless` v0.5.2, `BSD-3-Clause` built-in weights from historical `xiph/rnnoise` `v0.1.1`, see `THIRD_PARTY_NOTICES.md`).
- Zero remote code, zero remote models, zero telemetry; `voiceDenoise` is OFF by default and runs only
  within the existing `Isolated MP4` extension context (`content_security_policy`: `script-src 'self' 'wasm-unsafe-eval'; object-src 'self'`).

## Offline Byte-for-Byte Build Reproduction

Requirements:
- Python 3.11+ (stdlib only)
- Rust toolchain (`rustc` + `cargo`, target `wasm32-unknown-unknown`) — all Cargo crates are vendored in `src/wasm-rnnoise/vendor/`.

```bash
# 1. Offline rebuild of src/wasm/ace_rnnoise_wasm.wasm (no network required)
python3 scripts/build_wasm.py

# 2. Build extension files in dist/firefox/
python3 build.py
```

The resulting `dist/firefox/` directory matches the submitted XPI byte-for-byte.
"""


def main():
    out_dir = ROOT / 'dist-release'
    out_dir.mkdir(exist_ok=True)
    src_zip = out_dir / f'audio-compressor-everywhere-{VERSION}-source.zip'

    dist_ff = ROOT / 'dist' / 'firefox'
    if not dist_ff.is_dir():
        subprocess.check_call([sys.executable, 'build.py'], cwd=str(ROOT))

    with tempfile.TemporaryDirectory(prefix='ace-amo-stage-') as stage:
        stage_p = pathlib.Path(stage)
        (stage_p / 'BUILD_AMO.md').write_text(build_readme(VERSION), encoding='utf-8')

        for rel in INCLUDE_FILES:
            src = ROOT / rel
            dst = stage_p / rel
            dst.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(src, dst)

        for d in INCLUDE_DIRS:
            for p in sorted((ROOT / d).rglob('*')):
                if p.is_file():
                    rel = p.relative_to(ROOT)
                    dst = stage_p / rel
                    dst.parent.mkdir(parents=True, exist_ok=True)
                    shutil.copy2(p, dst)

        crate_stage = stage_p / 'src' / 'wasm-rnnoise'
        cargo_cfg_dir = crate_stage / '.cargo'
        cargo_cfg_dir.mkdir(parents=True, exist_ok=True)
        vendor_toml = subprocess.check_output(
            ['cargo', 'vendor', '--locked', 'vendor'],
            cwd=str(crate_stage),
            text=True,
        )
        # Keep relative vendor path inside archive
        vendor_toml = vendor_toml.replace(str(crate_stage / 'vendor').replace('\\', '/'), 'vendor').replace(
            str(crate_stage / 'vendor'), 'vendor'
        )
        (cargo_cfg_dir / 'config.toml').write_text(vendor_toml, encoding='utf-8')

        all_files = sorted(p for p in stage_p.rglob('*') if p.is_file())
        with zipfile.ZipFile(src_zip, 'w', zipfile.ZIP_DEFLATED) as z:
            for p in all_files:
                arc = p.relative_to(stage_p).as_posix()
                zi = zipfile.ZipInfo(arc, (2026, 12, 15, 0, 0, 0))
                zi.compress_type = zipfile.ZIP_DEFLATED
                zi.external_attr = 0o644 << 16
                z.writestr(zi, p.read_bytes())

    # Verify completely offline reproduction in an isolated folder with empty CARGO_HOME
    with tempfile.TemporaryDirectory(prefix='ace-amo-verify-') as ver_dir:
        ver_p = pathlib.Path(ver_dir)
        extract_p = ver_p / 'unpacked'
        empty_cargo = ver_p / 'empty-cargo-home'
        extract_p.mkdir()
        empty_cargo.mkdir()
        with zipfile.ZipFile(src_zip, 'r') as z:
            z.extractall(extract_p)

        env = os.environ.copy()
        env['CARGO_HOME'] = str(empty_cargo)
        subprocess.check_call([sys.executable, 'scripts/build_wasm.py'], cwd=str(extract_p), env=env)
        subprocess.check_call([sys.executable, 'build.py'], cwd=str(extract_p), env=env)

        built_new = sorted(p.relative_to(extract_p / 'dist' / 'firefox').as_posix() for p in (extract_p / 'dist' / 'firefox').rglob('*') if p.is_file())
        built_orig = sorted(p.relative_to(dist_ff).as_posix() for p in dist_ff.rglob('*') if p.is_file())
        assert built_new == built_orig, f'File tree mismatch: {set(built_new) ^ set(built_orig)}'
        for rel in built_orig:
            b1 = (extract_p / 'dist' / 'firefox' / rel).read_bytes()
            b2 = (dist_ff / rel).read_bytes()
            assert b1 == b2, f'Byte mismatch on {rel}'

    print(f'AMO_SOURCE_OK: {src_zip} ({src_zip.stat().st_size} B), dist_files={len(built_orig)}')


if __name__ == '__main__':
    main()
