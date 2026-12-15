# Third-Party Notices & Model Provenance (`ace_rnnoise_wasm.wasm`)

`Audio Compressor Everywhere` uses `ace_rnnoise_wasm.wasm` exclusively inside the Firefox extension context (`Isolated MP4` audio pipeline, `voiceDenoise` option, **OFF** by default). All audio processing executes 100% locally in memory with zero network access and zero remote model downloads.

---

## 1. Noise-Suppression Engine & Built-in Weights Provenance

- **Rust wrapper crate:** `ace_rnnoise_wasm` v0.1.0 (`MIT AND BSD-3-Clause`, original wrapper code `Copyright (c) 2026 Taminum` under repository `LICENSE`).
- **Core DSP crate:** `nnnoiseless` v0.5.2 (<https://github.com/jneem/nnnoiseless>, <https://crates.io/crates/nnnoiseless>), licensed under **`BSD-3-Clause`** (`COPYING`).
- **Embedded neural network weights:** `nnnoiseless` compiles in only its built-in binary model (`src/weights.rnn`, SHA-256 `E6DE5FBFADF7EC91D1B24D6A6CCFD0290CB4D8BF555C5EAB3CE41506F67A58B1`), which `nnnoiseless` v0.5.1/v0.5.2 explicitly reverted to and ships under upstream **`BSD-3-Clause` (`COPYING`)** from Mozilla/Xiph's historical `xiph/rnnoise` `v0.1.1` release.
- **Excluded weights:** External `xiph/rnnoise` `v0.2` downloadable weight tarballs are explicitly NOT included or fetched due to unresolved upstream licensing status (`xiph/rnnoise` issues `#284` and `#286`). Compliance for this binary relies strictly on the `BSD-3-Clause` (`COPYING`) and `MIT`/`Apache-2.0`/`Unicode-3.0` licenses bundled in this document and the crate sources.

### `nnnoiseless` v0.5.2 `COPYING` (`BSD-3-Clause`)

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

---

## 2. Linked `wasm32-unknown-unknown` Registry Crates (23 Crates)

Verified against `Cargo.lock` via `cargo metadata --locked --filter-platform wasm32-unknown-unknown`. Where a crate is dual- or tri-licensed (`MIT OR Apache-2.0`, `BlueOak-1.0.0 OR MIT OR Apache-2.0`), this distribution includes all required copyright/author notices and full license texts below.

| Crate | Version | SPDX License | Repository / Source | Copyright / Attribution Notice |
|---|---|---|---|---|
| `anymap3` | `1.1.0` | `BlueOak-1.0.0 OR MIT OR Apache-2.0` | https://github.com/reivilibre/anymap3 | Copyright © 2014–2022 Chris Morgan |
| `array-init` | `2.1.0` | `MIT OR Apache-2.0` | https://github.com/Manishearth/array-init/ | Copyright (c) 2017-2020 The array-init developers |
| `autocfg` | `1.5.2` | `Apache-2.0 OR MIT` | https://github.com/cuviper/autocfg | Copyright (c) 2018 Josh Stone |
| `cfg-if` | `1.0.5` | `MIT OR Apache-2.0` | https://github.com/rust-lang/cfg-if | Copyright (c) 2014 Alex Crichton |
| `easyfft` | `0.4.2` | `MIT OR Apache-2.0` | https://github.com/WalterSmuts/easyfft | Copyright (c) 2015 The RustFFT Developers |
| `generic_singleton` | `0.5.3` | `MIT OR Apache-2.0` | https://github.com/WalterSmuts/generic_singleton | Copyright (c) 2015 The RustFFT Developers |
| `lock_api` | `0.4.14` | `MIT OR Apache-2.0` | https://github.com/Amanieu/parking_lot | Copyright (c) 2016 The Rust Project Developers |
| `nnnoiseless` | `0.5.2` | `BSD-3-Clause` | https://github.com/jneem/nnnoiseless | Copyright (c) 2020, Joe Neeman; Copyright (c) 2017, Mozilla; Copyright (c) 2007-2017, Jean-Marc Valin; Copyright (c) 2005-2017, Xiph.Org Foundation; Copyright (c) 2003-2004, Mark Borgerding |
| `num-complex` | `0.4.6` | `MIT OR Apache-2.0` | https://github.com/rust-num/num-complex | Copyright (c) 2014 The Rust Project Developers |
| `num-integer` | `0.1.47` | `MIT OR Apache-2.0` | https://github.com/rust-num/num-integer | Copyright (c) 2014 The Rust Project Developers |
| `num-traits` | `0.2.19` | `MIT OR Apache-2.0` | https://github.com/rust-num/num-traits | Copyright (c) 2014 The Rust Project Developers |
| `once_cell` | `1.21.4` | `MIT OR Apache-2.0` | https://github.com/matklad/once_cell | Upstream authors (Cargo.toml, Apache-2.0 / MIT): Aleksey Kladov <aleksey.kladov@gmail.com> |
| `parking_lot` | `0.12.5` | `MIT OR Apache-2.0` | https://github.com/Amanieu/parking_lot | Copyright (c) 2016 The Rust Project Developers |
| `parking_lot_core` | `0.9.12` | `MIT OR Apache-2.0` | https://github.com/Amanieu/parking_lot | Copyright (c) 2016 The Rust Project Developers |
| `primal-check` | `0.3.4` | `MIT OR Apache-2.0` | https://github.com/huonw/primal | Copyright (c) 2014 Huon Wilson |
| `realfft` | `3.5.1` | `MIT` | https://github.com/HEnquist/realfft | Copyright (c) 2020 Henrik Enquist and RealFFT contributors |
| `rustfft` | `6.4.1` | `MIT OR Apache-2.0` | https://github.com/ejmahler/RustFFT | Copyright (c) 2015 The RustFFT Developers |
| `scopeguard` | `1.2.0` | `MIT OR Apache-2.0` | https://github.com/bluss/scopeguard | Copyright (c) 2016-2019 Ulrik Sverdrup "bluss" and scopeguard developers |
| `serde` | `1.0.230` | `MIT OR Apache-2.0` | https://github.com/serde-rs/serde | Upstream authors (Cargo.toml, Apache-2.0 / MIT): Erick Tryzelaar <erick.tryzelaar@gmail.com>, David Tolnay <dtolnay@gmail.com> |
| `serde_core` | `1.0.230` | `MIT OR Apache-2.0` | https://github.com/serde-rs/serde | Upstream authors (Cargo.toml, Apache-2.0 / MIT): Erick Tryzelaar <erick.tryzelaar@gmail.com>, David Tolnay <dtolnay@gmail.com> |
| `smallvec` | `1.16.6` | `MIT OR Apache-2.0` | https://github.com/smallvec/smallvec | Copyright (c) 2018 The Servo Project Developers |
| `strength_reduce` | `0.2.4` | `MIT OR Apache-2.0` | http://github.com/ejmahler/strength_reduce | Copyright (c) 2015 The RustFFT Developers |
| `transpose` | `0.2.3` | `MIT OR Apache-2.0` | https://github.com/ejmahler/transpose | Copyright (c) 2022 The transpose Developers |

### Additional `anymap3` v1.1.0 `COPYING` Notice

`ace_rnnoise_wasm.wasm` redistributes `anymap3` under the `MIT` or `Apache-2.0` terms from its `BlueOak-1.0.0 OR MIT OR Apache-2.0` offer; upstream `COPYING` notice:

```text
Copyright © 2014–2022 Chris Morgan

This project is distributed under the terms of three different licenses,
at your choice:

- Blue Oak Model License 1.0.0: https://blueoakcouncil.org/license/1.0.0
- MIT License: https://opensource.org/licenses/MIT
- Apache License, Version 2.0: https://www.apache.org/licenses/LICENSE-2.0

If you do not have particular cause to select the MIT or the Apache-2.0
license, Chris Morgan recommends that you select BlueOak-1.0.0, which is
better and simpler than both MIT and Apache-2.0, which are only offered
due to their greater recognition and their conventional use in the Rust
ecosystem. (BlueOak-1.0.0 was only published in March 2019.)

When using this code, ensure you comply with the terms of at least one of
these licenses.
```

---

## 3. Rust Standard Library (`core`, `alloc`, `std`) & Runtime Components Linked into `.wasm`

Compiling `cdylib` (`wasm32-unknown-unknown`, reference `rustc 1.99.0`) statically links Rust standard library runtime code (`core`, `alloc`, `std`, `compiler_builtins`, `dlmalloc`, `rustc-demangle`) under **`Apache-2.0 OR MIT`**, with Unicode data tables in `library/core/src/unicode` under **`Unicode-3.0`**:
- **Rust Standard Library & Contributors:** dual-licensed under `Apache-2.0 OR MIT` (`Copyrights in the Rust Standard Library are retained by their contributors`, `The Rust Project Developers`).
- **`dlmalloc` 0.2.14 / `rustc-demangle` 0.1.28 / `cfg-if`:** `MIT/Apache-2.0` (`Alex Crichton <alex@alexcrichton.com>`).
- **Rust `core::unicode` data tables:** `Unicode-3.0` (`Copyright © 1991-2024 Unicode, Inc.`).

---

## 4. Build-Time / Non-`wasm32` Crates in Offline AMO Source Archive (`Cargo.lock`, 9 Additional Crates)

Not compiled into `ace_rnnoise_wasm.wasm`, vendored strictly in the offline AMO review source archive (`src/wasm-rnnoise/vendor/`) for Cargo dependency resolution / macro evaluation:

| Crate | Version | SPDX License | Copyright / Attribution Notice |
|---|---|---|---|
| `bitflags` | `2.13.2` | `MIT OR Apache-2.0` | Copyright (c) 2014 The Rust Project Developers |
| `libc` | `0.2.191` | `MIT OR Apache-2.0` | Copyright (c) The Rust Project Developers |
| `proc-macro2` | `1.0.107` | `MIT OR Apache-2.0` | Upstream authors (Cargo.toml, Apache-2.0 / MIT): David Tolnay <dtolnay@gmail.com>, Alex Crichton <alex@alexcrichton.com> |
| `quote` | `1.0.47` | `MIT OR Apache-2.0` | Upstream authors (Cargo.toml, Apache-2.0 / MIT): David Tolnay <dtolnay@gmail.com> |
| `redox_syscall` | `0.5.18` | `MIT` | Copyright (c) 2017 Redox OS Developers |
| `serde_derive` | `1.0.230` | `MIT OR Apache-2.0` | Upstream authors (Cargo.toml, Apache-2.0 / MIT): Erick Tryzelaar <erick.tryzelaar@gmail.com>, David Tolnay <dtolnay@gmail.com> |
| `syn` | `3.0.10` | `MIT OR Apache-2.0` | Upstream authors (Cargo.toml, Apache-2.0 / MIT): David Tolnay <dtolnay@gmail.com> |
| `unicode-ident` | `1.0.27` | `(MIT OR Apache-2.0) AND Unicode-3.0` | Copyright © 1991-2023 Unicode, Inc.; Code authors (Cargo.toml, MIT OR Apache-2.0): David Tolnay <dtolnay@gmail.com> |
| `windows-link` | `0.2.1` | `MIT OR Apache-2.0` | Copyright (c) Microsoft Corporation. |

---

## 5. Full License Texts

### A. The MIT License (`MIT`)

Applies (with the respective copyright notices listed in Sections 1–4) to `ace_rnnoise_wasm`, `realfft`, `redox_syscall`, and dual-licensed `MIT OR Apache-2.0` dependencies (`anymap3`, `array-init`, `autocfg`, `bitflags`, `cfg-if`, `easyfft`, `generic_singleton`, `libc`, `lock_api`, `num-complex`, `num-integer`, `num-traits`, `once_cell`, `parking_lot`, `parking_lot_core`, `primal-check`, `proc-macro2`, `quote`, `rustfft`, `scopeguard`, `serde`, `serde_core`, `serde_derive`, `smallvec`, `strength_reduce`, `syn`, `transpose`, `unicode-ident`, `windows-link`, and the Rust Standard Library):

```text
Copyright (c) <respective copyright holders listed in Sections 1-4>

Permission is hereby granted, free of charge, to any
person obtaining a copy of this software and associated
documentation files (the "Software"), to deal in the
Software without restriction, including without
limitation the rights to use, copy, modify, merge,
publish, distribute, sublicense, and/or sell copies of
the Software, and to permit persons to whom the Software
is furnished to do so, subject to the following
conditions:

The above copyright notice and this permission notice
shall be included in all copies or substantial portions
of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF
ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED
TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A
PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT
SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY
CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION
OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR
IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER
DEALINGS IN THE SOFTWARE.
```

### B. Apache License, Version 2.0 (`Apache-2.0`)

Applies (as an alternative option or requirement under `MIT OR Apache-2.0` / `Apache-2.0 OR MIT`) to dependencies listed above and the Rust Standard Library:

```text
Apache License
                        Version 2.0, January 2004
                     http://www.apache.org/licenses/

TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION

1. Definitions.

   "License" shall mean the terms and conditions for use, reproduction,
   and distribution as defined by Sections 1 through 9 of this document.

   "Licensor" shall mean the copyright owner or entity authorized by
   the copyright owner that is granting the License.

   "Legal Entity" shall mean the union of the acting entity and all
   other entities that control, are controlled by, or are under common
   control with that entity. For the purposes of this definition,
   "control" means (i) the power, direct or indirect, to cause the
   direction or management of such entity, whether by contract or
   otherwise, or (ii) ownership of fifty percent (50%) or more of the
   outstanding shares, or (iii) beneficial ownership of such entity.

   "You" (or "Your") shall mean an individual or Legal Entity
   exercising permissions granted by this License.

   "Source" form shall mean the preferred form for making modifications,
   including but not limited to software source code, documentation
   source, and configuration files.

   "Object" form shall mean any form resulting from mechanical
   transformation or translation of a Source form, including but
   not limited to compiled object code, generated documentation,
   and conversions to other media types.

   "Work" shall mean the work of authorship, whether in Source or
   Object form, made available under the License, as indicated by a
   copyright notice that is included in or attached to the work
   (an example is provided in the Appendix below).

   "Derivative Works" shall mean any work, whether in Source or Object
   form, that is based on (or derived from) the Work and for which the
   editorial revisions, annotations, elaborations, or other modifications
   represent, as a whole, an original work of authorship. For the purposes
   of this License, Derivative Works shall not include works that remain
   separable from, or merely link (or bind by name) to the interfaces of,
   the Work and Derivative Works thereof.

   "Contribution" shall mean any work of authorship, including
   the original version of the Work and any modifications or additions
   to that Work or Derivative Works thereof, that is intentionally
   submitted to Licensor for inclusion in the Work by the copyright owner
   or by an individual or Legal Entity authorized to submit on behalf of
   the copyright owner. For the purposes of this definition, "submitted"
   means any form of electronic, verbal, or written communication sent
   to the Licensor or its representatives, including but not limited to
   communication on electronic mailing lists, source code control systems,
   and issue tracking systems that are managed by, or on behalf of, the
   Licensor for the purpose of discussing and improving the Work, but
   excluding communication that is conspicuously marked or otherwise
   designated in writing by the copyright owner as "Not a Contribution."

   "Contributor" shall mean Licensor and any individual or Legal Entity
   on behalf of whom a Contribution has been received by Licensor and
   subsequently incorporated within the Work.

2. Grant of Copyright License. Subject to the terms and conditions of
   this License, each Contributor hereby grants to You a perpetual,
   worldwide, non-exclusive, no-charge, royalty-free, irrevocable
   copyright license to reproduce, prepare Derivative Works of,
   publicly display, publicly perform, sublicense, and distribute the
   Work and such Derivative Works in Source or Object form.

3. Grant of Patent License. Subject to the terms and conditions of
   this License, each Contributor hereby grants to You a perpetual,
   worldwide, non-exclusive, no-charge, royalty-free, irrevocable
   (except as stated in this section) patent license to make, have made,
   use, offer to sell, sell, import, and otherwise transfer the Work,
   where such license applies only to those patent claims licensable
   by such Contributor that are necessarily infringed by their
   Contribution(s) alone or by combination of their Contribution(s)
   with the Work to which such Contribution(s) was submitted. If You
   institute patent litigation against any entity (including a
   cross-claim or counterclaim in a lawsuit) alleging that the Work
   or a Contribution incorporated within the Work constitutes direct
   or contributory patent infringement, then any patent licenses
   granted to You under this License for that Work shall terminate
   as of the date such litigation is filed.

4. Redistribution. You may reproduce and distribute copies of the
   Work or Derivative Works thereof in any medium, with or without
   modifications, and in Source or Object form, provided that You
   meet the following conditions:

   (a) You must give any other recipients of the Work or
       Derivative Works a copy of this License; and

   (b) You must cause any modified files to carry prominent notices
       stating that You changed the files; and

   (c) You must retain, in the Source form of any Derivative Works
       that You distribute, all copyright, patent, trademark, and
       attribution notices from the Source form of the Work,
       excluding those notices that do not pertain to any part of
       the Derivative Works; and

   (d) If the Work includes a "NOTICE" text file as part of its
       distribution, then any Derivative Works that You distribute must
       include a readable copy of the attribution notices contained
       within such NOTICE file, excluding those notices that do not
       pertain to any part of the Derivative Works, in at least one
       of the following places: within a NOTICE text file distributed
       as part of the Derivative Works; within the Source form or
       documentation, if provided along with the Derivative Works; or,
       within a display generated by the Derivative Works, if and
       wherever such third-party notices normally appear. The contents
       of the NOTICE file are for informational purposes only and
       do not modify the License. You may add Your own attribution
       notices within Derivative Works that You distribute, alongside
       or as an addendum to the NOTICE text from the Work, provided
       that such additional attribution notices cannot be construed
       as modifying the License.

   You may add Your own copyright statement to Your modifications and
   may provide additional or different license terms and conditions
   for use, reproduction, or distribution of Your modifications, or
   for any such Derivative Works as a whole, provided Your use,
   reproduction, and distribution of the Work otherwise complies with
   the conditions stated in this License.

5. Submission of Contributions. Unless You explicitly state otherwise,
   any Contribution intentionally submitted for inclusion in the Work
   by You to the Licensor shall be under the terms and conditions of
   this License, without any additional terms or conditions.
   Notwithstanding the above, nothing herein shall supersede or modify
   the terms of any separate license agreement you may have executed
   with Licensor regarding such Contributions.

6. Trademarks. This License does not grant permission to use the trade
   names, trademarks, service marks, or product names of the Licensor,
   except as required for reasonable and customary use in describing the
   origin of the Work and reproducing the content of the NOTICE file.

7. Disclaimer of Warranty. Unless required by applicable law or
   agreed to in writing, Licensor provides the Work (and each
   Contributor provides its Contributions) on an "AS IS" BASIS,
   WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or
   implied, including, without limitation, any warranties or conditions
   of TITLE, NON-INFRINGEMENT, MERCHANTABILITY, or FITNESS FOR A
   PARTICULAR PURPOSE. You are solely responsible for determining the
   appropriateness of using or redistributing the Work and assume any
   risks associated with Your exercise of permissions under this License.

8. Limitation of Liability. In no event and under no legal theory,
   whether in tort (including negligence), contract, or otherwise,
   unless required by applicable law (such as deliberate and grossly
   negligent acts) or agreed to in writing, shall any Contributor be
   liable to You for damages, including any direct, indirect, special,
   incidental, or consequential damages of any character arising as a
   result of this License or out of the use or inability to use the
   Work (including but not limited to damages for loss of goodwill,
   work stoppage, computer failure or malfunction, or any and all
   other commercial damages or losses), even if such Contributor
   has been advised of the possibility of such damages.

9. Accepting Warranty or Additional Liability. While redistributing
   the Work or Derivative Works thereof, You may choose to offer,
   and charge a fee for, acceptance of support, warranty, indemnity,
   or other liability obligations and/or rights consistent with this
   License. However, in accepting such obligations, You may act only
   on Your own behalf and on Your sole responsibility, not on behalf
   of any other Contributor, and only if You agree to indemnify,
   defend, and hold each Contributor harmless for any liability
   incurred by, or claims asserted against, such Contributor by reason
   of your accepting any such warranty or additional liability.

END OF TERMS AND CONDITIONS

APPENDIX: How to apply the Apache License to your work.

   To apply the Apache License to your work, attach the following
   boilerplate notice, with the fields enclosed by brackets "[]"
   replaced with your own identifying information. (Don't include
   the brackets!)  The text should be enclosed in the appropriate
   comment syntax for the file format. We also recommend that a
   file or class name and description of purpose be included on the
   same "printed page" as the copyright notice for easier
   identification within third-party archives.

Copyright [yyyy] [name of copyright owner]

Licensed under the Apache License, Version 2.0 (the "License");
you may not use this file except in compliance with the License.
You may obtain a copy of the License at

	http://www.apache.org/licenses/LICENSE-2.0

Unless required by applicable law or agreed to in writing, software
distributed under the License is distributed on an "AS IS" BASIS,
WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
See the License for the specific language governing permissions and
limitations under the License.
```

### C. Unicode License V3 (`Unicode-3.0`)

Applies to Unicode character tables used in `library/core/src/unicode` (Rust Standard Library) and `unicode-ident`:

```text
UNICODE LICENSE V3

COPYRIGHT AND PERMISSION NOTICE

Copyright © 1991-2024 Unicode, Inc.

NOTICE TO USER: Carefully read the following legal agreement. BY
DOWNLOADING, INSTALLING, COPYING OR OTHERWISE USING DATA FILES, AND/OR
SOFTWARE, YOU UNEQUIVOCALLY ACCEPT, AND AGREE TO BE BOUND BY, ALL OF THE
TERMS AND CONDITIONS OF THIS AGREEMENT. IF YOU DO NOT AGREE, DO NOT
DOWNLOAD, INSTALL, COPY, DISTRIBUTE OR USE THE DATA FILES OR SOFTWARE.

Permission is hereby granted, free of charge, to any person obtaining a
copy of data files and any associated documentation (the "Data Files") or
software and any associated documentation (the "Software") to deal in the
Data Files or Software without restriction, including without limitation
the rights to use, copy, modify, merge, publish, distribute, and/or sell
copies of the Data Files or Software, and to permit persons to whom the
Data Files or Software are furnished to do so, provided that either (a)
this copyright and permission notice appear with all copies of the Data
Files or Software, or (b) this copyright and permission notice appear in
associated Documentation.

THE DATA FILES AND SOFTWARE ARE PROVIDED "AS IS", WITHOUT WARRANTY OF ANY
KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT OF
THIRD PARTY RIGHTS.

IN NO EVENT SHALL THE COPYRIGHT HOLDER OR HOLDERS INCLUDED IN THIS NOTICE
BE LIABLE FOR ANY CLAIM, OR ANY SPECIAL INDIRECT OR CONSEQUENTIAL DAMAGES,
OR ANY DAMAGES WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS,
WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION,
ARISING OUT OF OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THE DATA
FILES OR SOFTWARE.

Except as contained in this notice, the name of a copyright holder shall
not be used in advertising or otherwise to promote the sale, use or other
dealings in these Data Files or Software without prior written
authorization of the copyright holder.
```
