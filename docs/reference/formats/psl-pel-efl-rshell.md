# `PSL` / `PEL` / `EFL` / `rShell` — MHGU VFX Sequence & Shell Ballistics Format Spec

> **Clean-room MIT reference (`2026-12-06`)**: Verified directly against a local flat binary image (`main.140.flat.bin`, ARMv7-A A32, `flat_off = vaddr + 0x100`) and all **94 large-monster archives** (`romfs/nativeNX/arc/enemy/em*.arc`).
> Clean-room extractor/validator: [`build-monster-vfx-shell-kb.mjs`](../../../tools/mhgu/build-monster-vfx-shell-kb.mjs) (`--selftest` + `--run`, zero embedded game assets).
>
> Evidence tags: `[C]` = ARM32 loader/consumer + full 94-monster corpus verified; `[B]` = corpus-verified structural semantics; `[U]` = unmapped/open fields.

---

## 1. `PSL\0` v2 (`rProofEffectMotSequenceList`, type `0x254309c9`) `[C]`

Source paths: `effect\psl\enemy\emNNN\emNNN_XX\mot\emNNN_XX_<bank>` (`394` files across 94 large monsters, `16,634` active VFX spans; `16,556` exact match vs LMT `frameCount`, `0` frame conflicts).

- **ARM32 anchors**: loader `0x324acc` (reg `0x324c18`), slot lookup `0x324aa8`, `cProofEffectSequence` motion addressing `0x31d3ec..0x31d418`, `0x14c` sub-struct copy `0x31d460`, timeline edge evaluator `0x31d530..0x31d6a8`, `uFestaEnemy vt[75]` publisher `0x70028..0x7008c`.
- **Motion addressing**: runtime `motId` splits into `bank = ubfx(motId, 8, 4)` and `slot = motId & 0xff` (indexing `entryOff[slot]`). Cross-table decimal key matching `MSS\0`: `bank * 1000 + slot`.
- **Binary layout**:
  - **Header (`8 B`)**: `+0x00 "PSL\0"`, `+0x04 u16 version (2)`, `+0x06 u16 slotCount`, `+0x08 u32[slotCount] entryOff` (`0` = empty slot).
  - **Slot header (`16 B` @ `entryOff`)**: `+0x00 u32 frameCount`, `+0x04 u16 param4 (0)`, `+0x06 u8 param6 (32)`, `+0x07 u8 flags` (bit 1 skips timeline), `+0x08 u32 subOff`, `+0x0c u32 reserved`.
  - **Channel block (`332 B = 0x14c` @ `subOff`)**:
    - `+0x00 u32 channelMask` (32 parallel VFX channels)
    - `+0x04 u16 pelUniqueId[32]` (`0x70074`/`0x700e0`)
    - `+0x44 u32 pelListType[32]` (`0x70054`: **`3` = common `emNNN_00c`** via `[mon+0x1358/0x1364]`, **`4` = unique `emNNN_XXu`** via `[mon+0xb624/0xb628]`; other values skipped)
    - `+0xc4 u32 channelParam[32]`
    - `+0x144 u32 timelineCount`, `+0x148 u32 timelineOff`
  - **Timeline segments (`timelineCount × 8 B`)**: `{ u32 mask, u32 duration }`. Evaluator accumulates `duration` in integer frames and fires edge callbacks on each enabled bit: `0->1` `vt+24` (`onStart`), `1->1` `vt+28` (`onUpdate`), `1->0` `vt+32` (`onStop`).
- **Enemy gate (`0x70028..0x7008c`)**: suppresses PSL publishing when `actionGroup == 12 && actionNo == 0xff`.

---

## 2. `PEL\0` v15 (`rProofEffectList`, type `0x5a525c16`) `[C]`

Source paths: `effect\pel\em\emNNN_00c` / `emNNN_XXu` (`192` files, `7,975` entries, `0` parse errors, `0` trailing bytes; `7,947 / 7,975 = 99.65%` EFL resolved in-archive, `28` empty `"-"` placeholders).

- **ARM32 anchors**: loader `0x322fd4` (reg `0x32484c`), `cProofEffectDataObject::load` `0x323264..0x3236b0`, defaults `0x323ee4..0x324198`, saver `0x323804..0x323d34`.
- **Three sequential sections** after `PEL\0` + `u32 version (15)` (each prefixed by `u32 count`):
  - **`sec0`** (`24` entries): base/static slots.
  - **`sec1`** (`3,929` entries): **motion-bound VFX** (primary `PSL` target).
  - **`sec2`** (`4,022` entries): **world-space & shell VFX** (hard-bound target of `uShell::spawnEffect` via `0x4a1ef4: mov r2, #2`!).
- **Entry layout**: `[u8 len1][char[len1] eflPath]` + `[u8 len2][char[len2] colorCtrlPath]` + **`160 B` struct** (`this+0x20..0xbf`):

| Struct Offset | Type | Field | Notes |
|---:|---|---|---|
| `+0x00` | `f32[3]` | `offset` | Local XYZ offset (cm), `0x323314..0x323350` `[C]` |
| `+0x10` | `f32[3]` | `rotation` | Local XYZ rotation, `0x323354..0x323390` `[C]` |
| `+0x20` | `f32[3]` | `scale` | Local XYZ scale, `0x323394..0x3233d0` `[C]` |
| `+0x30` | `u16` | `uniqueId` | Lookup key (`0xffff` = none) `[C]` |
| `+0x32` | `u16` | `boneId` | Attached joint ID (`0xffff` = unattached) `[C]` |
| `+0x34` / `+0x38` | `u32 / u32` | `flags34` / `bindFlags` | Bitflags (per-bit semantics `[U]`) |
| `+0x3d` | `u8` | `resKind` | `0 = rEffectList (EFL)`, `1 = rEffectStrip (EST)` (`0x32368c`); `7,975/7,975` large monsters = `0` `[C]` |
| `+0x48` | `s32` | `param48` | Integer param (`[U]`) |
| `+0x58` | `f32` | `cullDist` | Default `900.0` `[C]` |
| `+0x60` / `+0x74` | `u32 / u32` | `color0` / `color1` | RGBA tint `[C]` |
| `+0x78` | `f32` | `rate` | Playback speed `[C]` |
| `+0x9c` | `f32` | `alphaScale` | Added in v15 (`0x323650`) `[C]` |

---

## 3. `EFL\0` v`0x20120306` (`rEffectList`, type `0x6d5ae854`) `[C]`

`3,685 / 3,685` files across all 94 large monsters satisfy exact length `buf.length === 0x30 + payloadSize` and `fps === 60.0`.

- **ARM32 anchors**: loader `0xb5c5ec` (reg `0xb5d140`), payload parser `0xb5c878..0xb5ca38`, Core/Draw/Mod resource resolver `0xb5bab0..0xb5c3f0`.
- **Header (`0x30 B`)**: `+0x0c f32 fps (60.0)`, `+0x10 u16 emitterCount`, `+0x12 u16 groupCount`, `+0x14 u32 flags14`, `+0x2c u32 extraResOff` (chained extra resource path at `u16 strRel @ +10`, `0xb5c9dc..0xb5ca30`).
- **Emitter descriptors**: `emitterCount × 16 B` `{ w0=(coreOff<<8)|t0, w1=(drawOff<<8)|drawType, w2=(curveOff<<8)|mode, w3=(modOff<<8)|modType }`; `drawType` jump table `0xb5bc18` has 27 cases (dominant: `5` billboard/sprite `31,013`, `0` `5,486`, `2` `3,745`, `25` model/MOD `1,965`).

---

## 4. `XFS\0` v16.1, `rShell` (`0x4aa69872`) & `uShellEmBaseNN` Ballistics `[C]/[B]/[U]`

- **XFS v16.1 (`0x82fb88..0x830100`) `[C]`**: Property descriptor stride is **`40 B (0x28)`** (`0x82ff9c`); object `byteSize` includes its own 4-byte length field (`classIdx = (hdr >>> 1) & 0x7fff`, `0x7fff = NULL`). `3,018 / 3,018` shell XFS files (`302 rShell` + `2,716 *_efNNN`) parse to exact EOF.
- **`sShell` registry (`0x01892550`, table `0x01763448` 412 × 12 B) `[C]`**: Joins `resId` -> global resource hash table `0x015a0ce0` `{ jamCrc32(path), typeHash }` + `3,088` dynamically recovered `MtDTI` registrations (`bl 0x7aedcc`), achieving **`2,740 / 2,740` (100.00%)** mapping of every sub-shell to its `shell_class` and `uShellEmBaseNN` archetype.
- **Component linkage (`0x48a8e0..0x48b1b4`, `0x4a2e90..0x4a327c`) `[C]`**:
  - `ShellCmnParam`, `EffectParam` (`*_efNNN`, `0x1eb12c38`), `SoundParam` (`*_sndNNN`, `0x496f8f22`), `HitParam` (`*_hitNNN`), `ShellParam` (`*_shNNN`), plus `HDS\0` (`*_hitdata`, `0x4eb68cee`), `HTS\0` (`*_hitsize`, `0x5653c1b0`), and optional destructible `BDD\0` (`*_bodydata*`).
  - **Critical consumer contract (`uShell::spawnEffect`, `0x4a1e50..0x4a1f00`)**: `0x4a1ef4: mov r2, #2` binds all shell `*_efNNN` lookups (`listId`, `uniqueId`) to **`PEL` Section 2** (never Section 1).
- **`*_shNNN` FUP physics decoding coverage (`2,740` total rows = `1,235 [C] + 178 [B] + 1,327 [U]`)**:
  - **`[C]` (`1,235` standard-layout rows out of `1,711` total `Base00/01/02/50` rows)**: `uShellEmBase00` (`568 [C]` + `170 [U]` specialized = `738`; `0x3f9e0c..0x3fa470`: bone, pitch/yaw, speed cm/f, life f, pitchClamp, spawnOffset, gravity/accel), `uShellEmBase01` (`539 [C]` + `293 [U]` specialized = `832`; `0xd33a54`/`0x1034820`: stationary/AoE life & offset), `uShellEmBase02` (`115 [C]` + `13 [U]` specialized = `128`; `0x3fe1ec`: beam life & `beam_len` cm), `uShellEmBase50` (`13 [C]` / `13`; `0x428ce4`/`0x103553c`: 3-stage speed curve `f[13..15]` or ramp).
  - **`[B]` (`178` rows)**: `uShellEmBase12` (drag bubbles w/ BDD), `uShellEmBase07` (erupting boulders), `uShellEmBase45` (curved bleed wind blades).
  - **`[U]` (`1,327` rows = `476` specialized-FUP `Base00/01/02` rows + `851` specialized subclasses `Base03/11/13/14/15/18/26/32/33/34/46/47/57` etc.)**: Preserved losslessly as raw `sh_ints_raw`/`sh_floats_raw`/`sh_vecs_raw` + `cmn_fup_raw` with full `HDS`/`HTS`/`EF`/`SND`/`BDD` joins in `gu-shell-ballistics-all.tsv`.
- **0-shell large monsters (positive-control verified `[C]`)**: `em014_00`, `em015_00`, `em030_00`, `em060_00`, `em085_00` (`0` `shell\` entries vs `215` entries / `3 rShell` on positive control `em001_04`).
