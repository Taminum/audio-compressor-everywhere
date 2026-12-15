"""Deterministic build and verification script for ace_rnnoise_wasm.wasm.

Produces identical WASM binaries both inside the git working tree (vendoring into a temporary
staging directory) and inside the offline AMO source archive (which already ships src/wasm-rnnoise/vendor/).

Usage:
    python scripts/build_wasm.py           # Build and update src/wasm/ace_rnnoise_wasm.wasm + wasm-build.json
    python scripts/build_wasm.py --check   # Rebuild in an isolated empty-CARGO_HOME copy and verify SHA-256 match
"""
import hashlib
import json
import os
import pathlib
import shutil
import subprocess
import sys
import tempfile

ROOT = pathlib.Path(__file__).resolve().parent.parent
CRATE_DIR = ROOT / 'src' / 'wasm-rnnoise'
WASM_OUT = ROOT / 'src' / 'wasm' / 'ace_rnnoise_wasm.wasm'
META_OUT = CRATE_DIR / 'wasm-build.json'
TARGET = 'wasm32-unknown-unknown'


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest().upper()


def stage_vendored_crate(src_crate: pathlib.Path, dst_crate: pathlib.Path) -> None:
    shutil.copytree(
        src_crate,
        dst_crate,
        ignore=shutil.ignore_patterns('target', '.cargo-empty'),
    )
    if not ((dst_crate / 'vendor').is_dir() and (dst_crate / '.cargo' / 'config.toml').is_file()):
        cfg_dir = dst_crate / '.cargo'
        cfg_dir.mkdir(parents=True, exist_ok=True)
        vendor_toml = subprocess.check_output(
            ['cargo', 'vendor', '--locked', 'vendor'],
            cwd=str(dst_crate),
            text=True,
        )
        vendor_toml = vendor_toml.replace(str(dst_crate / 'vendor').replace('\\', '/'), 'vendor').replace(
            str(dst_crate / 'vendor'), 'vendor'
        )
        (cfg_dir / 'config.toml').write_text(vendor_toml, encoding='utf-8')


def run_offline_vendored_build(crate_path: pathlib.Path, empty_cargo_home: pathlib.Path) -> bytes:
    vendor_path = crate_path / 'vendor'
    remaps = [
        f'--remap-path-prefix={crate_path}=/src',
        f'--remap-path-prefix={vendor_path}=/vendor',
        f'--remap-path-prefix={empty_cargo_home}=/cargo',
    ]
    env = os.environ.copy()
    prev_flags = env.get('RUSTFLAGS', '').strip()
    env['RUSTFLAGS'] = (prev_flags + ' ' + ' '.join(remaps)).strip()
    env['CARGO_HOME'] = str(empty_cargo_home)
    subprocess.check_call(
        ['cargo', 'build', '--offline', '--locked', '--release', '--target', TARGET],
        cwd=str(crate_path),
        env=env,
    )
    built = crate_path / 'target' / TARGET / 'release' / 'ace_rnnoise_wasm.wasm'
    return built.read_bytes()


def build_via_stage() -> bytes:
    # If already inside an offline vendored archive, compile directly in place with an empty CARGO_HOME;
    # otherwise vendor into a temp stage so crate directory names match the AMO archive identically.
    if (CRATE_DIR / 'vendor').is_dir() and (CRATE_DIR / '.cargo' / 'config.toml').is_file():
        with tempfile.TemporaryDirectory(prefix='ace-cargo-home-') as tmp:
            ch = pathlib.Path(tmp)
            return run_offline_vendored_build(CRATE_DIR, ch)

    with tempfile.TemporaryDirectory(prefix='ace-wasm-build-') as tmp:
        tmp_p = pathlib.Path(tmp)
        iso_crate = tmp_p / 'crate'
        stage_vendored_crate(CRATE_DIR, iso_crate)
        empty_ch = tmp_p / 'empty-cargo-home'
        empty_ch.mkdir()
        return run_offline_vendored_build(iso_crate, empty_ch)


def verify_reproducible() -> tuple[str, int]:
    if not WASM_OUT.is_file():
        raise FileNotFoundError(f'Missing {WASM_OUT}')
    expected = WASM_OUT.read_bytes()
    exp_sha = sha256_bytes(expected)
    with tempfile.TemporaryDirectory(prefix='ace-wasm-check-') as tmp:
        tmp_p = pathlib.Path(tmp)
        iso_crate = tmp_p / 'crate'
        stage_vendored_crate(CRATE_DIR, iso_crate)
        empty_ch = tmp_p / 'empty-cargo-home'
        empty_ch.mkdir()
        actual = run_offline_vendored_build(iso_crate, empty_ch)
        act_sha = sha256_bytes(actual)
        if actual != expected:
            raise AssertionError(
                f'Non-deterministic WASM build! expected {exp_sha} ({len(expected)} B), got {act_sha} ({len(actual)} B)'
            )
    return exp_sha, len(expected)


def main():
    if '--check' in sys.argv:
        sha, size = verify_reproducible()
        print(f'WASM_REPRODUCIBLE_OK: {size} B, sha256={sha}')
        return

    data = build_via_stage()
    WASM_OUT.parent.mkdir(parents=True, exist_ok=True)
    WASM_OUT.write_bytes(data)
    sha = sha256_bytes(data)

    rustc_ver = subprocess.check_output(['rustc', '--version'], text=True).strip()
    cargo_ver = subprocess.check_output(['cargo', '--version'], text=True).strip()
    META_OUT.write_text(
        json.dumps(
            {
                'crate': 'ace_rnnoise_wasm',
                'target': TARGET,
                'rustc': rustc_ver,
                'cargo': cargo_ver,
                'nnnoiseless': '0.5.2',
                'weightsSha256': 'E6DE5FBFADF7EC91D1B24D6A6CCFD0290CB4D8BF555C5EAB3CE41506F67A58B1',
                'wasmBytes': len(data),
                'wasmSha256': sha,
            },
            indent=2,
        )
        + '\n',
        encoding='utf-8',
    )
    print(f'WASM_BUILT: {WASM_OUT} ({len(data)} B, sha256={sha})')


if __name__ == '__main__':
    main()
