# Wave-6 Zero-Drive Hygiene Closure & Dual-Mode Release Gate Verification Report

- **Date**: `2026-12-13`
- **Author Model**: `Antigravity Subagent (inherited host model, session fbc780ec-613e-4293-8999-51a982c0cf1c)`
- **Scope**: Public `MHGU` repository (`tools/audit/`, `tools/mhgu/`, `tools/release/`, `docs/reference/formats/`)
- **Write Boundary & Safety Compliance (`[C]`)**:
  - Edits strictly confined to the `MHGU` repository (`10` source/doc files + this closure report).
  - Zero edits to sibling repos, private dumps, Steam/save directories, or system drive; temporary release output (`<DIST_OUT>`) removed after verification; zero `git push`.
  - Zero retail assets, zero hardcoded drive letters, and zero Kana/Hangul characters introduced.

---

## 1. Executive Summary & Pre/Post Comparison (`[C]`)

### 1.1 Baseline Re-audit Finding
When entering this closure pass, prior `W17-M` remediation had already cleared the historical 25 CLI default drive fallbacks and sibling private-repo references from all `15` `tools/mhgu/build-*-kb.mjs` builders and Wave-6 reference docs. However, direct verification exposed **four concrete remaining gaps** inside `MHGU`:

1. **3 residual hygiene warnings** under `tools/audit/check-wave6-kb-hygiene.mjs --strict-zero-drive`:
   - `WARN [NON_SPDX_MIT_HEADER]` on `tools/mhgu/lib/xfs.mjs:5`
   - `2 × WARN [LEGACY_DOC_KANA]` on `docs/reference/formats/gmd.md:73,106` (plus 4 legacy `MHGU-private/` path mentions across `gmd.md` and `tex.md`).
2. **Audit-gate blind spots (R2 Goldfish `[M3]`) still live in `tools/audit/check-wave6-kb-hygiene.mjs`**:
   - Negative lookahead in `DRIVE_PATH_RE_G` skipped single-backslash paths starting with `\t`/`\b`/`\r`/`\u` (e.g. `<DRIVE>\tmp\...`, `<DRIVE>\bin\...`, `<DRIVE>\romfs\...`) in Markdown docs and JS `String.raw`.
   - Over-broad `isAllowedCliFallbackLine` downgraded unguarded workspace paths and same-line multi-drive leaks from hard `UNGUARDED_DRIVE_PATH` failures to soft warnings.
   - `--strict-zero-drive` copied doc warnings into `violations` without removing them from `warnings` (double-counting).
   - `--selftest` (and `check.mjs` / `package-release.mjs`) created scratch directories directly via `os.tmpdir()`, which defaults to the Windows system temp directory when `TEMP`/`TMP` is not overridden.
   - Markdown link scanner produced false-positive `BROKEN_DOC_LINK` violations on double-backtick inline code and `~~~` fenced code blocks.
3. **Strict gate not yet enforced by `tools/audit/check.mjs`**:
   - Gate 16 still called `runWave6HygieneAudit({ strictZeroDrive: false })`, and `resolvePrivateFlat()` still fell back to `<repo>/main.140.flat.bin` / sibling private dir even when `MHGU_PRIVATE_ROOT` was explicitly overridden for clean-room testing.
4. **Incomplete 3-form `MHGU_ROMFS` handling in 4 parser selftests**:
   - `arc-lmt-moddiff.selftest.mjs`, `ctc-sbc.selftest.mjs`, `gui-mss.selftest.mjs`, and `player-combat.selftest.mjs` only checked `<MHGU_ROMFS>/nativeNX/...`, silently skipping real RomFS roundtrip checks when `MHGU_ROMFS` pointed to the outer RomFS root or directly to `nativeNX`.

### 1.2 Before vs After Metrics (`[C]`)

| Metric | Before This Closure | After This Closure | Evidence |
|---|---:|---:|---|
| `check-wave6-kb-hygiene.mjs --strict-zero-drive` violations | `0` (with `[M3]` blind spots) | **`0`** (hardened `[M3]` regex/fallback/dedup) | `[C]` |
| `check-wave6-kb-hygiene.mjs --strict-zero-drive` warnings | `3` (`1` non-SPDX + `2` legacy Kana) | **`0`** (`39 files, 36 links, 0 warnings, 0 failures`) | `[C]` |
| `check-wave6-kb-hygiene.mjs --selftest` controls | `11 / 11` | **`14 / 14`** (+3 regression controls for `[M3]`) | `[C]` |
| `check.mjs` Gate 16 hygiene enforcement mode | `strictZeroDrive: false` | **`strictZeroDrive: true`** (fail-closed in `check.mjs` & `package-release.mjs`) | `[C]` |
| 15 `tools/mhgu/build-*-kb.mjs --selftest` | `15 / 15 PASS` | **`15 / 15 PASS`** (`0` drive / private-repo hits) | `[C]` |
| 4 RomFS-capable parser selftests with outer `MHGU_ROMFS` | Skipped to synthetic fixtures | **Real RomFS verified** (`realCtc=13`, `realSbc=40`, `realMss=15`, `realGui=2`, `w07`/`em001`, `player-combat`) | `[C]` |
| `check.mjs` (with real private flat + real `MHGU_ROMFS`) | `36 / 36 PASS` (`0` skipped) | **`36 / 36 PASS`** (`0` skipped, `0` failed, strict hygiene) | `[C]` |
| `check.mjs` (true clean-room: `MHGU_PRIVATE_ROOT` absent, `MHGU_ROMFS` unset) | Leaked local flat binary | **`33 / 33 PASS`** (`3` binary-dependent skipped, `0` failed) | `[C]` |
| `package-release.mjs` dual-zip + isolated unpack smoke | Not run in this pass | **`exit 0`** (2 reproducible LF zips + `SHA256SUMS.txt` + isolated unpack smoke PASS) | `[C]` |

---

## 2. Modified Files & SHA-256 Inventory (`[C]`)

| File (repo-relative) | SHA-256 (first 12 / full) | Summary of Change |
|---|---|---|
| `tools/mhgu/lib/xfs.mjs` | `9064b125af0b` (`9064b125af0b47b95e8656bbc2d803c04aa9469877a4ac6b40f2f08eba79f9cd`) | Added canonical `// SPDX-License-Identifier: MIT` header (clears `NON_SPDX_MIT_HEADER`). |
| `docs/reference/formats/gmd.md` | `61c29cd11f60` (`61c29cd11f6095db9c425da9178a1d21c62ca29e835a75352ea91f75692ab5fe`) | Replaced literal Kana in `MapName_chS.gmd` notes with RomFS-verified UTF-8 hex (`E3 83 86 E3 83 B3 E3 83 97 E3 83 AC EF BC 92`, verified at byte offset `1108`); neutralized 2 private-dir mentions. |
| `docs/reference/formats/tex.md` | `cec630356264` (`cec630356264de17ca8532492d3042ca484dedd71612295dab70774e23d13bfd`) | Neutralized 2 legacy private-dir mentions to match `mod.md` public-doc convention. |
| `tools/audit/check-wave6-kb-hygiene.mjs` | `4915cc795a18` (`4915cc795a182140af376adbee34eea8d1071796611890ad687f0125c64351e6`) | Fixed all R2 Goldfish `[M3]` blind spots: separate `DOC_DRIVE_PATH_RE_G` / `JS_DRIVE_PATH_RE_G`; hardened `isAllowedCliFallbackLine` (no workspace leak downgrade, no multi-drive same-line bypass); eliminated `--strict-zero-drive` double-counting; added portable non-system-drive `resolveSafeTmpBase()`; supported `~~~` fences & multi-backtick inline code; added 3 selftest controls (`14/14`). |
| `tools/audit/check.mjs` | `02124f405c7b` (`02124f405c7b760ddc82b40e48fab87b4a412849f582172333e2374013e97abe`) | Promoted Gate 16 to `strictZeroDrive: true`; honored explicit `MHGU_PRIVATE_ROOT` in `resolvePrivateFlat()`; routed scratch directory through `resolveSafeTmpBase()`. |
| `tools/release/package-release.mjs` | `b34f71948500` (`b34f719485007560b835a0faa5dea84f571e18dddc1c7bc473fa8e7fce46b455`) | Routed isolated unpack smoke directory through `resolveSafeTmpBase()`. |
| `tools/mhgu/arc-lmt-moddiff.selftest.mjs` | `6683d84cb996` (`6683d84cb9960b966fe2aa422ee4ffa66710b4f25c4c1f99ef090c5b215d1474`) | Added 3-form `MHGU_ROMFS` resolution (`<dir>`, `<dir>/nativeNX`, `<dir>/romfs/nativeNX`) with clean synthetic fallback. |
| `tools/mhgu/ctc-sbc.selftest.mjs` | `7c45d9ffa7c1` (`7c45d9ffa7c1504b5795b4a43c7bf92558ecb41f727e76f867b6436dbf7f69c7`) | Added 3-form `MHGU_ROMFS` resolution (`<dir>/arc`, `<dir>/nativeNX/arc`, `<dir>/romfs/nativeNX/arc`). |
| `tools/mhgu/gui-mss.selftest.mjs` | `614af3771e09` (`614af3771e09af2cd5d98a54640c6c4fb80793c51f4815a100a77aefc0d8021a`) | Added 3-form `MHGU_ROMFS` resolution (`<dir>/arc`, `<dir>/nativeNX/arc`, `<dir>/romfs/nativeNX/arc`). |
| `tools/mhgu/player-combat.selftest.mjs` | `617aa8e286de` (`617aa8e286de601e463a01379f0e5ccf67e410e16418739c2bcb5d9230736e65`) | Added 3-form `MHGU_ROMFS` resolution (`<dir>/arc/player/quest`, `<dir>/nativeNX/...`, `<dir>/romfs/nativeNX/...`). |

---

## 3. Verification Matrix (All `[C]` Live Runs After Final Edit)

| Gate / Command | Mode / Env | Exit Code | Key Verified Output |
|---|---|---:|---|
| `node tools/audit/check-wave6-kb-hygiene.mjs --selftest` | Standalone + system-temp redirect check | **`0`** | `SELFTEST OK (14/14 hygiene controls passed)`; `resolveSafeTmpBase()` redirected off system drive even when `TEMP`/`TMP` pointed to system temp. |
| `node tools/audit/check-wave6-kb-hygiene.mjs --strict-zero-drive` | Repo root (`39` files, `36` links) | **`0`** | `PASS check-wave6-kb-hygiene (39 files, 36 links, 0 remediation warning(s), 0 failures)` |
| `tools/mhgu/build-*-kb.mjs --selftest` (`15` builders) | Clean-room offline | **`0`** (`15/15`) | All 15 builders passed (`0` failures, `0` drive/private-repo literals). |
| Real RomFS parser selftests (`arc-lmt-moddiff`, `ctc-sbc`, `gui-mss`, `player-combat`, `nro`) | `MHGU_ROMFS=<MHGU_ROMFS>` + real private root | **`0`** (`5/5`) | `arc-lmt-moddiff` `11/11`; `ctc-sbc` `10/10` (`realCtc=13, realSbc=40`); `gui-mss` `10/10` (`realMss=15, realGui=2`); `player-combat` `10/10`; `nro` `25/25` (`track1=22, track2Ran=3, realNros=2, realFlat=true`). |
| `node tools/audit/check.mjs` | Real `MHGU_PRIVATE_ROOT` + real `MHGU_ROMFS` | **`0`** | `ALL PASS (36 gate(s) passed, 0 binary-dependent gate(s) skipped, 0 failed)` (including Gate 16 `--strict-zero-drive`). |
| `node tools/audit/check.mjs` + `nro.selftest.mjs` | True clean-room (`MHGU_PRIVATE_ROOT=<nonexistent>`, `MHGU_ROMFS` unset) | **`0`** | `nro.selftest.mjs`: `22` passed (`track2Ran=0, track2Skipped=3`); `check.mjs`: `ALL PASS (33 gate(s) passed, 3 binary-dependent gate(s) skipped, 0 failed)`. |
| `node tools/release/package-release.mjs --out <DIST_OUT>` | Real assets + isolated unpack smoke + cleanup | **`0`** | Built `mhgu-save-editor.zip` (`72858 B`, `d727bea5ee4f...`) and `mhgu-item-box-v9.zip` (`96194 B`, `5dd0b081ede8...`), verified `SHA256SUMS.txt` and isolated unpack tests, then cleaned `<DIST_OUT>` (`DIST_CLEANED=True`). |
| `MapName_chS.gmd` UTF-8 byte positive control | Read-only RomFS check | **`0`** | Exact 15-byte sequence `E3 83 86 E3 83 B3 E3 83 97 E3 83 AC EF BC 92` matched at offset `1108`. |

---

## 4. Residual Unverified / Out-of-Scope Items (`[U]`)

1. **Legacy pre-Wave-6 scratch scripts outside Wave-6 scope (`[U]` / out of scope)**: Older one-off research scripts under `tools/audit/` (e.g. `ba47.mjs`, `cluster75.mjs`, `summarize.mjs`) and legacy pre-Wave-6 `tools/mhgu/` utilities (`fn-body.mjs`, `hitdata.mjs`, `guopus.mjs`, `mon/*.py`) are outside the Wave-6 KB builder/library/companion scope audited by `check-wave6-kb-hygiene.mjs` and were not altered in this focused Wave-6 closure.
2. **Full `--run` regeneration of all 15 KB tables against real RomFS (`[U]`)**: All 15 builders passed `--selftest` (`15/15`) and all 4 RomFS-capable parser selftests (`arc-lmt-moddiff`, `ctc-sbc`, `gui-mss`, `player-combat`) plus `nro.selftest.mjs` and V9 ARM32 simulator executed against real RomFS / `main.140.flat.bin`; full 15-builder `--run` table regeneration was not re-executed because the builder extraction code itself required zero changes.
3. **Linux/macOS CI execution (`[U]`)**: All live gates were executed on Windows Node.js; non-Windows execution paths in `resolveSafeTmpBase()` and 3-form `MHGU_ROMFS` helpers are statically inspected (`path.join`/`path.parse`) rather than executed on Linux/macOS.

---

## 5. Next Handoff Entry

- `MHGU` Wave-6 public-repo hygiene (`check-wave6-kb-hygiene.mjs --strict-zero-drive`), full 36-gate audit (`tools/audit/check.mjs`), clean-room offline audit (`33/33` + `3` binary skips), and reproducible dual-zip release packaging (`tools/release/package-release.mjs`) are all **green (`exit 0`, `0` violations, `0` warnings)**.
- Ready for review / commit staging (no `git push` performed).
