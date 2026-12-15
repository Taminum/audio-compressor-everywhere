# Third-Party Notices & Model Provenance (`ace_rnnoise_wasm.wasm`)

`Audio Compressor Everywhere` uses `ace_rnnoise_wasm.wasm` exclusively in the Firefox extension context (`Isolated MP4` audio pipeline, `voiceDenoise` option, **OFF** by default). All audio processing happens 100% locally in memory with zero network access and zero remote model downloads.

## Primary Noise-Suppression Engine & Built-in Weights

- **Crate:** `nnnoiseless` v0.5.2 (<https://github.com/jneem/nnnoiseless>, <https://crates.io/crates/nnnoiseless>)
- **Upstream origin:** Rust port of Mozilla/Xiph historical `xiph/rnnoise` `v0.1.1` (`BSD-3-Clause`, built-in weights `src/weights.rnn`, SHA-256 `E6DE5FBFADF7EC91D1B24D6A6CCFD0290CB4D8BF555C5EAB3CE41506F67A58B1`).
- **Why these weights:** The `v0.1.1` built-in weight table is licensed under `COPYING` (`BSD-3-Clause`) in the upstream repository and matches Mozilla Firefox's bundled WebRTC RNNoise component (`third_party/libwebrtc/third_party/rnnoise/README.chromium`: `License: BSD 3-Clause, License File: COPYING`). External `v0.2` downloadable weight tarballs are explicitly avoided due to unresolved upstream licensing questions (`xiph/rnnoise` issues `#284` and `#286`).

### `nnnoiseless` v0.5.2 `COPYING` (BSD-3-Clause)

```text
Copyright (c) 2020, Joe Neeman
Copyright (c) 2017, Mozilla
Copyright (c) 2007-2017, Jean-Marc Valin
Copyright (c) 2005-2017, Xiph.Org Foundation
Copyright (c) 2003-2004, Mark Borgerding

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions
are met:

- Redistributions of source code must retain the above copyright
notice, this list of conditions and the following disclaimer.

- Redistributions in binary form must reproduce the above copyright
notice, this list of conditions and the following disclaimer in the
documentation and/or other materials provided with the distribution.

- Neither the name of the Xiph.Org Foundation nor the names of its
contributors may be used to endorse or promote products derived from
this software without specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS
``AS IS'' AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT
LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR
A PARTICULAR PURPOSE ARE DISCLAIMED.  IN NO EVENT SHALL THE FOUNDATION
OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL,
SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT
LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE,
DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY
THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT
(INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
```

## Complete `wasm32-unknown-unknown` Dependency Graph (`Cargo.lock`, 23 registry crates)

Verified via `cargo metadata --filter-platform wasm32-unknown-unknown`:

| Crate | Version | SPDX License | Upstream Repository |
|---|---|---|---|
| `anymap3` | 1.1.0 | `BlueOak-1.0.0 OR MIT OR Apache-2.0` | https://github.com/reivilibre/anymap3 |
| `array-init` | 2.1.0 | `MIT OR Apache-2.0` | https://github.com/Manishearth/array-init/ |
| `autocfg` | 1.5.2 | `Apache-2.0 OR MIT` | https://github.com/cuviper/autocfg |
| `cfg-if` | 1.0.5 | `MIT OR Apache-2.0` | https://github.com/rust-lang/cfg-if |
| `easyfft` | 0.4.2 | `MIT OR Apache-2.0` | https://github.com/WalterSmuts/easyfft |
| `generic_singleton` | 0.5.3 | `MIT OR Apache-2.0` | https://github.com/WalterSmuts/generic_singleton |
| `lock_api` | 0.4.14 | `MIT OR Apache-2.0` | https://github.com/Amanieu/parking_lot |
| `nnnoiseless` | 0.5.2 | `BSD-3-Clause` | https://github.com/jneem/nnnoiseless |
| `num-complex` | 0.4.6 | `MIT OR Apache-2.0` | https://github.com/rust-num/num-complex |
| `num-integer` | 0.1.47 | `MIT OR Apache-2.0` | https://github.com/rust-num/num-integer |
| `num-traits` | 0.2.19 | `MIT OR Apache-2.0` | https://github.com/rust-num/num-traits |
| `once_cell` | 1.21.4 | `MIT OR Apache-2.0` | https://github.com/matklad/once_cell |
| `parking_lot` | 0.12.5 | `MIT OR Apache-2.0` | https://github.com/Amanieu/parking_lot |
| `parking_lot_core` | 0.9.12 | `MIT OR Apache-2.0` | https://github.com/Amanieu/parking_lot |
| `primal-check` | 0.3.4 | `MIT OR Apache-2.0` | https://github.com/huonw/primal |
| `realfft` | 3.5.1 | `MIT` | https://github.com/HEnquist/realfft |
| `rustfft` | 6.4.1 | `MIT OR Apache-2.0` | https://github.com/ejmahler/RustFFT |
| `scopeguard` | 1.2.0 | `MIT OR Apache-2.0` | https://github.com/bluss/scopeguard |
| `serde` | 1.0.230 | `MIT OR Apache-2.0` | https://github.com/serde-rs/serde |
| `serde_core` | 1.0.230 | `MIT OR Apache-2.0` | https://github.com/serde-rs/serde |
| `smallvec` | 1.16.6 | `MIT OR Apache-2.0` | https://github.com/smallvec/smallvec |
| `strength_reduce` | 0.2.4 | `MIT OR Apache-2.0` | https://github.com/ejmahler/strength_reduce |
| `transpose` | 0.2.3 | `MIT OR Apache-2.0` | https://github.com/ejmahler/transpose |
