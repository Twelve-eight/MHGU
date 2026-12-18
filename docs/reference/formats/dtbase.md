# `*_dtbase` / `*_dtbparts` (rEnemyDtBase / rEnemyDtBaseParts) — format spec

Source files: `romfs/nativeNX/arc/enemy/emNNN_00.arc` → `enemy\dt_base\emNNN_00_dtbase` (type `0x59d9c3da`) and `emNNN_00_dtbparts` (type `0x1bbc291e`), zlib-compressed in the arc. Extract with `node tools/mhgu/arc.mjs extract <arc> <outdir> "_dtbase$|_dtbparts$"`; decode with `node tools/mhgu/dtbase.mjs <file|arc>`.

Resource class: `rEnemyDtBase`, tag `dtb`, class size `0xD0`, property-registration fn `0x54028` (22 records; `0x53ea0` is the destructor; name pool 0x15530d7, 26 names — the 4 `Pos[i]` slots + 2 share-group members are registered through sub-object bases, hence 22 records for 26 names). Loader: fn `0x538bc`, stream object `{u8* base @+8, pos @+0xC, size @+0x10}`, bulk read = stream reader fn `0x82710c` (fast path `pos+count <= size` copies in memory — bcs @0x82712C falls back to `memcpy` fn `0x13EFE30`). `rEnemyDtBaseParts`, tag `dtp`, class size `0xD8`, class-name registration `bl 0x7aedcc` @0x5639c with `r3=0xD8` (`e3a030d8` @0x5636c).

Evidence tags: [C] = verified against instruction words and/or file bytes of em001/em020/em022; [B] = inferred from data shape; [U] = unknown.

## dtb header [C]

| Offset | Type | Value | Meaning |
|---|---|---|---|
| 0x00 | char[4] | `DTB\0` | magic; loader check `[sp+0x1C] == 0x00425444` (movw r1,#0x5444 @0x53980 `e3051444` + movt r1,#0x0042 @0x53984 `e3401042`, bne-fail @0x5398c `1a00013e`) |
| 0x04 | u32 | 0x15022601 | version; loader check `[sp+0x20] == 0x15022601` (`e3021601`+`e3411502`, bne @0x539a0 `1a000139`); bytes `01 26 02 15` |

## dtb sequential fields [C]

Loader order = file order (strictly sequential memcpy reads). "obj+X" = the rEnemyDtBase instance offset the loader writes to (`0x5310c`-style call args r1=obj+X, r2=count).

| Offset | Size | Field | obj+X | Loader site |
|---|---|---|---|---|
| 0x08 | 13×u8 | flags13 (kind switches for the conditional tail) | 0xBC..0xC8 | 0x539b8..0x53aa4 |
| 0x15 | f32 | BaseScale | 0x64 | 0x53ab4 (`e2891064`, r2=4) |
| 0x19 | u8 | Size | 0x68 | 0x53ac4 |
| 0x1A | u8 | Rank | 0x69 | 0x53ad4 |
| 0x1B | u8 | Nando | 0x6A | 0x53ae4 |
| 0x1C | u8 | SpDieDamageType | 0x6B | 0x53af4 |
| 0x1D | u32 | DamageOnBit | 0x6C | 0x53b04 |
| `0x21` | `u8` | `u8_B8` (unregistered `u8`, previously misnamed `DropDataCount`) | `0xB8` | `0x53b14` |
| `0x22` | `0x14` | **`FlyOfs`, `SwimTopOfs`, `SwimBottomOfs`, `TenjoOfs`, `MoguriBaseOfs`** (`5×f32`; **2026-12-06 correction `[C]`**: previously mislabeled `DropData`, verified by property readers `0x54a58..0x54c28`) | `0x98..0xAB` | `0x53b24` (`r2=0x14`) |

> **2026-12-06 Full `138/138` EOF Closure (`build-monster-tuning-kb.mjs`) `[C]`**: Real `DropData` (`s8`) sits at conditional block 1 (`flags13[12]` / `obj+0xC8` -> `[obj+0x94]`, `0x54338..0x54348`). All 13 conditional tail blocks parse to exact EOF across `138/138` files (`137` monsters + embedded `ems099_00` in `em084_00.arc`): `[+0x84]` (`f(0xC5)×52B`), `[+0x88]` (`52B` `PushHitStandOfs/FlyOfs/KabeOfs` + `PushHitRadius @+0x30`), `[+0x74]` (`64B` `SakaType`/`Pos[0..3]`/`HokanSpeed`), `[+0x78]` (`12B` `Joint`/`RotRate`/`RotSpeed`), `[+0x8C]` (`4B`), `[+0x80]` (`f(0xBE)×28B`), `[+0x70]` (`f(0xBC)×2B`, `[+0x70]+1 = DamageSel`), `[+0xAC/+0xB0/+0x90/+0xB4]` (`×28/×32/×2/×2B`), and `[+0x7C]` (`f(0xBD)` nested groups `{u32 cnt, cnt×44B, u8, 3×f32}`). `DamageOnBit` (`+0x6C -> status+0x3A8`, `0x99d14`): `bit 5` (`0x20`) Pitfall/Vine trap, `bit 6` (`0x40`) Shock trap, `bit 10` (`0x400`) Binder, `bit 15` (`0x8000`) Amatsu aerial bind, `bit 18` (`0x40000`) Siege bind `[C]`; `bit 4` (`0x10`) Sonic-sensitive family `[B]`. Companion Hyper `dou_mou_ka` (`0x1f149aec`, XFS v0x10, `88/88` EOF) and `action_tune` (`FUP\0` v2, `68/68` EOF) are extracted alongside `dtbase` by `MHGU/tools/mhgu/build-monster-tuning-kb.mjs`.

Sample prefix values (`em001_00` / `em020_00` / `em022_00`): `BaseScale` `1.0 / 1.0 / 1.2`; `Size` `8 / 8 / 8`; `Rank` `2 / 2 / 2`; `Nando` `0`; `SpDieDamageType` `0`; `DamageOnBit` `0x08400066 / 0x72 / 0x66`; `u8_B8` `0`; `heightOffsets` (`[FlyOfs, SwimTopOfs, SwimBottomOfs, TenjoOfs, MoguriBaseOfs]`) `[500,0,0,100,0]` / `[300,0,0,0,-1100]` / `[0,0,0,0,-500]`.

Member names for the loader offsets are the registered property names from fn `0x54028` (monster-classes.md "0x53ea0 — 22 个成员" lists the same records under the old fn attribution; re-verified: all 22 sites are `add r1, r10/r4/r5, #imm` immediates matching the table there). Registration/reader pairing confirms all 22 named members map cleanly across the fixed prefix above and the 13 conditional tail blocks below.

## dtb conditional tail [C structure & 138/138 EOF, 2026-12-06]

After the fixed prefix (`0x00..0x35`), strictly sequential reads driven by `flags13` (`obj+0xBC..0xC8`, `0x53b28..0x53db4`, verified `138/138` EOF exact by `build-monster-tuning-kb.mjs:parseDtBase`):

1. `flags13[0xC8] != 0`: **1-byte signed `s8 DropData`** -> `[obj+0x94]` (`0x54338..0x54348`; e.g., `em001_00 = 2`, `em020_00 = 3`, `em084_00 / em087_00 = -1`) `[C]`
2. `flags13[0xC5] > 0`: `flags13[0xC5]` rows × `52 B` (`u32 + 4×vec3 f32`) -> `[obj+0x84]` (`0x53b44..0x53bac`) `[C]`
3. Remaining 11 conditional blocks (`0x53bb0..0x53db4`): `[+0x88]` (`52 B` `PushHitStandOfs/FlyOfs/KabeOfs` + `PushHitRadius @+0x30`), `[+0x74]` (`64 B` `SakaType`/`Pos[0..3]`/`HokanSpeed`), `[+0x78]` (`12 B` `Joint`/`RotRate`/`RotSpeed`), `[+0x8C]` (`4 B`), `[+0x80]` (`f(0xBE)×28 B`), `[+0x70]` (`f(0xBC)×2 B`, `+1 = DamageSel`), `[+0xAC]` (`f(0xC0)×28 B`), `[+0xB0]` (`f(0xC1)×32 B`), `[+0x90]` (`f(0xBF)×2 B`), `[+0xB4]` (`f(0xC2)×2 B`), and `[+0x7C]` (`f(0xBD)` nested `{u32 cnt, cnt×44 B, u8, 3×f32}`). All 13 blocks hit exact EOF on `138/138` files `[C]`; fine-grained semantics of 4 internal blocks (`blk80`, `blkAC`, `blkB0`, `blk7C`) remain `[U]`.

## dtbparts (dtp) [C — loader `0x55790..0x55bec`, verified across all 94 large monsters]

| Offset | Type | Value (`em001_00` / `em007_04`) | Meaning |
|---|---|---|---|
| `0x00` | `char[4]` | `DTP\0` | magic `[C]` (`0x55798..0x557ac`) |
| `0x04` | `u32` | `0x01339ecb` | version (`cb 9e 33 01`) `[C]` (`0x557b0..0x557c0`) |
| `0x08..0x17` | `16×u8` | `c0..c15` (`[r4+140..155]`) | section counts (`c0`=break thresholds, `c1`=sec1 entries, `c2`=carve entities) `[C]` (`0x557c8..0x558e4`) |
| `0x18..0x4C` | fixed header | `2×f32` + `14×u16` + `4×f32` + `1×u8` | scalar header (`77 B = 0x4D` total fixed prefix) `[C]` (`0x558e8..0x55a38`) |
| `0x4D` | `c0 × 4 B` | `{u8 partSlot, u8 threshLRHR, u8 threshG, u8 rewardSlot}` | **Section 0 (`[r4+100]`)**: part-break flinch thresholds (e.g. `em007_04` Slot 6 = `5`, Slot 3/4 = `2`) `[C]` (`0x55a3c..0x55a64`) |
| `0x4D + 4*c0` | `c1 × 13 B` | `{u32, u8, f32, f32}` (unpacked 16 B/entry) | **Section 1 (`[r4+104]`)** `[C]` (`0x55a68..0x55afc`) |
| `+ 13*c1` | `c2 × 12 B` | `{u8 entityId, u8 carveCount, u16 pad, f32 radius, u8[4]}` | **Section 2 (`[r4+108]`)**: carveable body/tail/head entities (`0`=body, `1`=tail, `2`=secondary drop e.g. `em007_04_head`/`em044_00_head`/`em045_04_head`) `[C]` (`0x55b00..0x55bec`) |

`decodeDtp(buf)` in `tools/mhgu/dtbase.mjs` decodes `counts16`, `breakThresholds`, `sec1`, and `carveEntities` across all 94 large monsters (`build-monster-parts-kb.mjs --run`).

## Cross-check vs mhgu.db

- dtb/dtp contain **no HP and no per-part damage** (those live in `*_dttune` @0x38 and `*_attackdata`/`*_bodydata`).
- HP cross-check lands on the sibling format: `em001_00_dttune` u32@0x38 = 4500 == `mhgu.db monsters.base_hp` (Rathian) = 4500 [C, byte + db].
- dtb's DamageOnBit / Size / Rank bytes have no db column — not forced; reported as not-applicable.
- `dtb` `heightOffsets` (`FlyOfs..MoguriBaseOfs`) and `s8 DropData` (`obj+0x94`) have no `mhgu.db` table column (spatial/engine parameters) `[C]`.

## Decoders

- Quick single-file / ARC inspect: `node tools/mhgu/dtbase.mjs <file|arc>` (`decodeDtb` emits `u8_B8`, `heightOffsets`, and signed `tail.DropData`; `decodeDtp` strictly validates `DTP\0`, version `0x01339ecb`, `0x4D` header, and all 3 sections).
- Full `138/138` EOF parser (all 13 tail blocks): `tools/mhgu/build-monster-tuning-kb.mjs` (`parseDtBase`).
