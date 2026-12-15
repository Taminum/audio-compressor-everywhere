# `ace_rnnoise_wasm`

Deterministic WebAssembly build of `nnnoiseless` (`0.5.2`, `default-features = false`) for `Audio Compressor Everywhere` 2.6+.

## Requirements
- Rust toolchain with `wasm32-unknown-unknown` target (reference build: `rustc 1.99.0` / `cargo 1.99.0`)
- Python 3.11+

## Reproducible Build

```bash
# 1. Build src/wasm/ace_rnnoise_wasm.wasm from src/wasm-rnnoise/
python scripts/build_wasm.py

# 2. Verify byte-for-byte reproducibility against committed binary (isolated temp copy)
python scripts/build_wasm.py --check

# 3. Create self-contained offline AMO source archive (includes vendored crates + verification)
python scripts/make_amo_source.py
```

When `.cargo/config.toml` and `vendor/` exist (as inside the generated AMO source archive), `scripts/build_wasm.py` automatically runs `cargo build --offline --locked` with normalized `--remap-path-prefix` so no network access is needed and the resulting `.wasm` matches `dist/firefox/wasm/ace_rnnoise_wasm.wasm` byte-for-byte.
