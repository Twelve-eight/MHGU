# `*_dttune` (rEnemyDtTune) — format spec

> **2026-12-06 全 138 份流式加载器完整闭合 `[C]`**：旧版基于启发式偏移扫描的局限已由 ARM32 `rEnemyDtTune::load`（`0x57740..0x587ac`）彻底替代——`0x38` 为 `baseHp`、`0x3C..0x8B` 为连续 `8 × 10 B` 部位耐久、`0x8C` 后接 `buf[0x08]` 字节 `extraBytes`、紧随 `80 B` 基础肉质 `L0` 及 `buf[0x12]===0` 时的精确 `80 B` `L1`；其余所有块均由 `buf[0x08..0x11]` 计数与 `buf[0x12..0x34]` **反转存在标志（`0=存在，非0=跳过`）**确定性定位（不再依赖启发式扫描）。洁净室工具 `MHGU/tools/mhgu/build-monster-tuning-kb.mjs`（`--selftest` 10/10 + `--run`）与 `MHGU/tools/mhgu/build-monster-parts-kb.mjs`（`--selftest` 27/27 + `--run`）已在全部 **`138 / 138`** 份 `*_dttune`（`94` 大怪 + `43` 小怪 + `em084_00.arc` 内嵌 `ems099_00`）上实现 **100.00% 逐字节精确至 EOF 闭合**，原 `[U]` 怒气/疲劳/捕获/陷阱与奇数偏移异常块已全部升级为 `[C]`。

Source files: `romfs/nativeNX/arc/enemy/emNNN_00.arc` → entry `enemy\dt_tune\emNNN_00_dttune`, type hash `0x48e8ac29`, zlib-compressed inside the arc. Extract with `node tools/mhgu/arc.mjs extract <arc> <outdir> "_dttune$"`; decode with `node tools/mhgu/dttune.mjs <file>`.

Resource class: `rEnemyDtTune`, tag `dtt`, class size `0x128`, registered in fn `0x58894` (**2026-11-04 correction**: `0x564bc`, cited earlier, is the class destructor; the registration is `0x58894`, which writes the member-offset table, `mov r3,#296` at `0x5890c`, the pc-delta name at `0x58914` → `0x1553200`, and `bl 0x7aedcc`). The five member records are in fn `0x58fd0`. Unlike `rEnemyDtBase` (26 named property readers), the registration names only the class; no status-member names are known from the registration framework, so field names below come from byte cross-checks against `mhgu.db` unless marked otherwise.

Evidence tags: [C] = verified against bytes + db; [B] = inferred from data shape; [U] = unknown.

Evidence base (`[C]`, upgraded `2026-12-06`): all **`138 / 138`** retail `*_dttune` files (`94` large + `43` small + embedded `ems099_00`) decoded byte-exact to EOF via `rEnemyDtTune::load` (`0x57740..0x587ac`), expanding on the initial 8-monster byte-check baseline (`em001/002/011/013/024/027/043/057`; zh names from `chS/arc/resident_chS.arc :: monsterName_chS`).

## Header [C]

| Offset | Type | Meaning |
|---|---|---|
| `0x00` | `char[4]` | `DTT\0` magic (`0x00545444`) `[C]` |
| `0x04` | `u32` | version `0x0133a06c` (`6c a0 33 01`, checked by `0x57780..0x57790`) `[C]` |
| `0x08..0x11` | `u8[10]` | **section counts** copied to `obj+0xF8..0x101` (`> 0` reads array): `0xF8`=extra part-loss bucket bytes (`meatBaseOff = 0x8C + buf[0x08]`), `0xF9`=sense table (`×32B`), `0xFA/FB`=AI dist (`×16B`/`×12B`), `0xFC/FD/FE`=exhaust flag/stamina tiers/action-drain count, `0xFF`=mount windows, `0x100/101`=hunter/prowler pin tables `[C, 0x57740]` |
| `0x12..0x34` | `u8[35]` | **inverted presence flags** copied to `obj+0x102..0x124`: **`0` = block present & read; non-zero (`1`) = skipped (`NULL`)**! Notably `buf[0x12]` (`obj+0x102`) governs Layer 1 meat (`0x578d4`: exact `80 B` = `8 × 10 B`), `0x112`=Rage (`124 B`), `0x113`=state-`5cdc==2` speed mult (`4 B`), `0x114..11A/11C`=8 status blocks, `0x11B`=Capture/Limp (`12 B`), `0x11D`=Traps/Flash (`0..4 × 6 B`), `0x124`=Rage2 (`128 B`, `0/138` retail) `[C, 0x57740..0x587ac]` |
| `0x35..0x37` | `u8[3]` | constant zero padding `[C]` |
| `0x38` | `u32` | **monster base HP** (`dtt+0x00`, `0xc04d8`) `[C]` |
| `0x3C..0x8B` | `8 × 10 B` | **8 part-durability slots** (`dtt+0x04`, `0x97ddc`): `{u16 dura, u16 lossCount, u8 attr0, u8 attr1, u16 lossDura, u16 kind}` (`attr0=0x00` when `lossCount>0` = Impact/Blunt e.g. `em044_00`/`em045_04`; `0x01`=Cut; `0x7e`=Any) `[C, 138/138]` |

File sizes vary per monster (all `138/138` files decoded sequentially to EOF); the runtime class is `0x128 B` and is populated by the dedicated streaming loader `rEnemyDtTune::load` (`0x57740..0x587ac`), not mapped 1:1 onto the class `[C]`.

## Part durability block (fixed 80 B at `0x3C..0x8B`) [C, 138/138 — ARM32 `0x57740` / `0x97ddc`]

Loader `0x57740` reads `u32 baseHp` at `0x38`, then **8 contiguous 10-byte part-durability slots** at `0x3C..0x8B` (`dtt+0x04`), followed by `buf[0x08]` bytes of `extraBytes` damage-bucket tags (`dtt+0x08`) starting at `0x8C`:

```
slot[0..7] @ 0x3C + s*10 (10 B each):
  +0x00 u16 dura       flinch/break base durability (GU shares one base value for flinch & break)
  +0x02 u16 lossCount  number of parts-loss / break-drop stages (0 = non-severable/non-loss)
  +0x04 u8  attr0      damage-type requirement when lossCount > 0 (0x00=Impact/Blunt e.g. em044_00/em045_04, 0x01=Cut, 0x02=Shot, 0x04=Fire e.g. em076_00, 0x7E=Any, 0xFF=unused)
  +0x05 u8  attr1      secondary damage-type requirement (0xFF=unused)
  +0x06 u16 lossDura   sever / parts-loss damage pool durability
  +0x08 u16 kind       part category enum (0=none, 1=head_neck, 2=torso_back, 3=wing_leg, 4=tail)
```

> **2026-12-06 Erratum (supersedes old 2026-10-26 `+4 B` draft)**: Earlier drafts misread `0x3C..0x3F` as `{u16 torso, u16 unknown}` and started 10-byte entries at `0x40`, shifting all 8 slots by `+4 B` and truncating slot 7 at `0x86` (archived in `08-failure-modes.md #79`). Direct ARM32 consumer verification (`0x97ddc`) and full `138/138` decoding (`build-monster-parts-kb.mjs` / `build-monster-tuning-kb.mjs`) confirm the continuous `0x3C + 10*s` layout with zero truncation.

## Meat table — locate rule [C per monster]

8 rows × 10 B starting at 0x8C or later (the part-durability block occupies 0x3C..0x8B in every
arc, so the grid cannot start earlier). Each row = 9 × u8 + 1 pad byte:

```
cut, impact, shot, fire, water, ice, thunder, dragon, ko, pad
```

**Column order note (`[C]`, Main/RevHitzones):** within the element block it is fire, water, ice, thunder (not fire/water/thunder/ice) — the order above matches `mhgu.db monster_damage` columns (fire, water, ice, thunder, then dragon, ko). Earlier drafts swapped ice/thunder; wiki pages citing dttune must use the db order shown here.

Value ranges [C, byte-verified em003 Chameleos]: element columns 0..100, but the **KO column can exceed 100** (Chameleos head ko=150) and pads are 0/100/200/255 — a "values ≤ 100" assumption is wrong for this file family.

**Conditional Layer 1 & Exact Stream Rule [C, 2026-12-06 — ARM32 `0x5784c..0x57910` / `0xbabb8`]**:
1. **Exact base offset (zero heuristic scanning)**: `meatBaseOff = 0x8C + buf[0x08]` (`138/138` exact across all 94 large + 43 small + embedded `ems099_00`; observed `0x8C ×70, 0x8E ×49, 0x8F ×18, 0x90 ×1`). Layer 0 is ALWAYS `80 B` (`8 × 10 B`).
2. **Exact Layer 1 flag**: `buf[0x12]` (`obj+0x102`) is an inverted presence byte (`0 = present`, non-zero = absent). Whenever `buf[0x12] === 0`, the loader unconditionally reads **exact `80 B` (`8 × 10 B`)** at `meatBaseOff + 80` into `[this+0x74]` (`0x578d4..0x57910`). Never terminate early on zero-physical middle rows (`em080_04 L1[2..5]` before active `L1[6..7]`, `em019_00 L1[7]`) or `cut > 200` (`em087_00 L1[7] cut=250`).
3. **Header-present vs active-override count**: `69/94` large monsters set `buf[0x12] === 0` (`has_meat1 = 1` in `gu-dttune-rage-exhaust-all.tsv`), while `2` of them (`em022_00`, `em088_00`) fill all 80 B with `0x64` (`empty-100`), leaving `67/94` large monsters with non-empty Layer 1 overrides in `gu-dttune-meat-layers-all.tsv`.
4. **Runtime switching (`0xbabb8` / `0xbab88`) [C]**: Per-species C++ code swaps individual rows from `L1[src]` into active slot `dst` via `0xbabb8(em, dst, src)` and resets via `0xbab88(em, row)` (e.g., `em081_04` Boltreaver uses `L0` as mid-stage Green Charge, `L1[3/4/5]` for uncharged, and `L1[0/1/2]` for Blue Overload).

Observed base starts (138 arcs of `.tmp/mhgu/emall/enemy/dt_tune/`): 0x8C ×70, 0x8E ×49, 0x8F ×18, 0x90 ×1 — em011 0x8C, em001/em002/em043/em013 0x8E, em024/em027/em057 0x8F, em003 0x8C, em049_00 0x90 (the only 0x90). Rathian row 0 @0x8E = `90 80 70 00 0F 0F 14 23 64 64`. The extra 0/2/3/4 bytes before the grid are the sever entry (`01 ff` = 0xFF01) and deviant entry tails (`7e ff` = 0xFF7E in ems099_00, `01 00 ff` em045_00, `01 7e ff` em007_04).

**Small monsters (`ems*`, 44 arcs) [C 2026-10-26]**: the same 8×10 grid is present (emid = 4096 + N, no `monster_damage` rows in `mhgu.db`), but the physical columns exceed 100 — ems020_00/ems021_00 row 0 @0x8C = 80/**110**/50/30/5/20/60/0/**200**/100 (`50 6e 32 1e 05 14 3c 00 c8 64`), ems004_00 row 0 @0x8E = **150/150/120**/100/100/100/100/10/0/100 (`96 96 78 64 64 64 64 0a 00 64`) — which is why a cut/impact/shot ≤ 100 gate skipped ems020_00/ems021_00 entirely and mislocated ems004_00 at 0x91. Cross-check against Rise's own small-monster meat files (`natives/stm/enemy/emsNNN/00/user_data/emsNNN_00_meat_data.user.2`, 27 extracted, 22 with a GU arc of the same id): 15 reproduce the Rise slot-0 row 9/9 at the located offset (ems007/008/009/019/020/021/025/027/034/035/039/040/041/042/044, exact incl. `_Piyo`), 3 match 8/9 with only the last column differing (ems005_00/ems006_00/ems026_00: GU ko 0 vs Rise `_Piyo` 100), and 4 differ outright because Rise rebalanced those species (ems003/ems013/ems014/ems016, e.g. ems013 100/100/100/50/50/40/100/10 in GU vs 70/85/75/20/20/20/60/5 in Rise). All 44 small arcs locate: 40 at 0x8C, 4 at 0x8E (ems004, ems023, ems048, ems099).

`em087_00` **is not block-less**: its grid is at 0x8C with pad 0 and ko 0 (`05 05 05 00 00 00 00 00 00 00` row 0, row 6 `78 78 96 0f 19 0a 0a 00 00 00` = 120/120/150), it was skipped by the old physical ≤ 100 cap. The status block is still absent there.

Known value outliers vs db (impact column only, likely db/romfs revision drift [U]): em024 Wings impact 20 vs db 15; em057 Tail Tip impact 20 vs db 19. Everything else matched (295/297 values).

The `pad` byte is **not** constant 100: 1561 of the 1640 located rows carry 100, and 15 arcs deviate — 0 (em012_00, em084_00, ems099_00, and rows of em019_04/em058_00/em062_00/em066_00/em066_04/em087_00/em088_00), 120 (em055_00, em070_00), 130 and 150 and 200 (em070_00), 200 (em003_00, em067_00), 255 (em003_00 layer rows), 10 (ems045_00 layer). Semantics unknown [U] — it is **not** a usable locator signal and must not be gated.

## Complete Post-Meat Stream Blocks (`rEnemyDtTune::load` `0x57740..0x587ac`) [C, 2026-12-06 — 138/138 EOF Exact]

`dtt = [rEnemyDtTune + 0x64]` (returned by `0x71078`). Every block after Layer 0 (`+0x0C`, always `80 B` at `0x8C + buf[0x08]`) and Layer 1 (`+0x10`, exact `80 B` iff `buf[0x12] === 0`; **never stop early on zero-phys rows like `em080_04 L1[2..5]` or `cut>200` like `em087_00 L1[7]`**) is read sequentially with zero heuristic scanning:

| `dtt+off` (`obj+off`) | Guard byte | Stream size | Verified Consumer & Layout `[C]` |
|---|---|---|---|
| `+0x14` (`+0x78`) | `h(0xF9) > 0` | `n × 32 B` | Sense/detection table (`0x71144 -> 0xc3144`: `u32 type, u32 unk, 4×f32 dist_cm, 4×u16 angle`) |
| `+0x18` / `+0x1C` | `h(0xFA/FB) > 0` | `n×16 B` / `n×12 B` | AI distance tiers `4×f32` (`0x71164 -> 0x8e144`) & offset `vec3` (`0x71190`) |
| `+0x20` / `+0x24` | `h(0x103/106)==0` | var | Enmity/target selection tables 1 & 2 (`0xbadac`, `0xbbf98`) |
| **`+0x28` (`+0x8C`)** | **`h(0x112)==0`** | **`124 B`** | **Rage table**: `+0 s16 thresh` (`0xbcc8c`), `+2 s16 durF` (`0xbcf1c`), `+4 f32 speedMult` (`0xb0bd4`/`0xc05e0`), `+8 f32 atkMult` (`0xc05bc`), `+0xC f32 defMult` (`0xc05d0`), `+0x10 10×f32 hpMults[0..9]` (`0xbcc94`), **`+0x38 17×f32 deviantLvlMults[0..16]`** (`0xbcca4..0xbccd8`, applied when `variant==4`) |
| `+0x2C` (`+0x90`) | `h(0x113)==0` | `4 B` | `f32 speedMultState5cdc2` (`0xafd30..0xafd98`; present on `6/138` monsters) |
| **`+0x30` (`+0x94`)** | **`h(0xFC) != 0`** | var | **Exhaust & Stamina** (`0x711e8`): `+0 s16 exhaustDurF` (`0xbd1ec`, Hyper adds `StaminaTimeVal*60` at `0xbd21c`), `h(0xFD)` stamina tier arrays (`0x82cfc`), `h(0xFE)` action-drain records `{u8 actSt, u8 actNo, s16 delta}` (`0x756d4`) |
| **`+0x34..0x4C`, `+0x54`** | **`h(0x114..11A,11C)==0`** | `16 / 12×6 / 14 B` | **8 Status Thresholds** (Poison/Sleep/Para/KO/Exhaust/Mount/Jump/Blast; `921` active slots across `138` files, `139` on odd byte offsets; **`717 / 728` = `98.49%`** vs `mhgu.db` incl. 5 floor-truncations, remaining 11 verified ROMFS ground-truth) |
| **`+0x50` (`+0xB4`)** | **`h(0x11B)==0`** | **`12 B`** | **Capture & Limp Table** (formerly unknown "non-record slot S before Blast"!): `+0 u16 tranqThresh` (`0xa3838`, `150` or `0xFFFF`), `+2..+11` 5 rank pairs `{s8 limpPct, s8 capturePct}` (`0xbeecc` / `0x81b44`, `-1` = uncapturable) |
| **`+0x58` (`+0xBC`)** | **`h(0x11D)==0`** | `0..4 × 6 B` | **Trap & Flash Durations** (`{s16 normal, s16 enraged, s16 exhausted}`): `s0` Pitfall/Vine (`0xc0654`), `s1` Flash (`0xa1b44`), `s2` Shock (`0xc0654`), `s3` non-diminishing special |
| `+0x64..0x74` | `h(0xFF..101)` | var | Mount windows/seats/params (`0xb1a2c`/`0xb18f8`/`0xb1b44`) & Hunter/Prowler pin escape tables (`0xc82a0`) |
| `+0x78` (`+0xDC`) | `h(0x124)==0` | `128 B` | Rage2 table (`0xbcfc0`; `0/138` retail, positive-control verified in `--selftest`) |
| `+0x7C..0x8C` | always | `20 B` | 5 trailing scalars (`f32, f32, f32, u32, u32`; `+0x80` radius scale `0x67d10`, `+0x8C` `0x99760`) |

## Status thresholds (`dtt+0x34..0x4C`, `+0x54`) `[C]`

Variable-offset sequential blocks governed deterministically by inverted presence flags `buf[0x24..0x2A, 0x2C] === 0` (`rEnemyDtTune::load` `0x57740..0x587ac`, `921` active slots across `138/138` files, `139` on odd byte offsets — e.g. `em027` Teostra Sleep at odd offset `0x22F`, `em013` Fatalis carrying a 6-record block at `0x232` despite having no `mhgu.db` `monster_status` rows, and `em087_00`/`ems*` omitting status blocks via presence flag `1`). Order: Poison, Sleep, Paralysis, KO, Exhaustion, Mount, Jump, Blast.

Record shape (12 B = 6 × u16):

```
u16 initial      build-up to trigger (db `initial`)
u16 A            decay period in frames, reloaded into the per-status f32 timer on expiry (`0xa3bf4 ldrsh r0,[r7,#2]` → `0xa3c00 vstr`; Poison instance `0xa3a80`) [C disassembly]; varies per monster, not a shape gate [B] — see the A/B note below
u16 B            points removed from the build-up counter per period (`0xa3bdc ldrh r0,[r7,#4]` / `0xa3be4 sub` / clamp 0 `0xa3bec`; Poison instance `0xa3a68`) [C disassembly]; varies per monster, not a shape gate [B] — see the A/B note below
u16 duration     frames (db `duration` seconds × 60): 3600=60 s, 2400=40 s, 600=10 s
u16 increase     build-up growth per application (db `increase`)
u16 max          build-up cap (db `max`)
```

**A/B semantics** (`[C]` for Exhaust/Poison; `[U]` for other statuses): the GU walker ticks the per-status f32 timer at X+0x5D88 down by dt·1.0 (`0xa3bc8 bl 0x72128` with `vmov.f32 s0,#1`), and when the timer reaches 0 the counter loses B and the timer reloads A (`0xa3be4 sub`, `0xa3c00 vstr`; exhaust instance `0xa3b88..0xa3c04`, poison instance `0xa3a60..0xa3a8c` — `.tmp/reports-rds/rev-gu-stamina.md` §H, re-disassembled 2026-10-26). So A = decay period in frames, B = points removed per period; A=0/B=0 (Mount/Jump/Blast in em001) makes the tick fire every frame and remove nothing, i.e. no decay `[B]`. Whether Sleep/Para/KO/Mount/Jump consume A/B the same way is not disassembled `[U]`.

**A/B note [B]**: A/B are **not constant** per monster, so they are not a shape gate. Across the full 89 arcs with a non-trivial db Poison row (88 strict db matches + em030_00, whose file initial reads 27 against db 30) the observed (A,B) pairs are 600/5 ×44, 300/10 ×17, 600/10 ×17, 150/10 ×1, 300/5 ×10 (`.tmp/reports-rds/rev-ab-doc.md` #3, byte-granular sweep — the earlier 70-record figures came from a u16-grid scan); in em001 the Mount/Jump/Blast records carry 0/0. A gate on 600/5 keeps only the 44 records that carry exactly that pair (45 of 89 rejected), and em004 then loses 7 of 8 records while em011 drifts into float data and "finds" an invented Blast.

Extras that break a fixed stride:
- **Poison trailing pair**: 2 extra u16 after the Poison record, value varies per monster ([5,120] em001/em002; [10,300] em011/em024; [5,60] em027/em057; [8,60] em043).
- **Capture/Limp slot before Blast (`dtt+0x50`, `buf[0x2B]==0`) [C, 2026-12-06]**: Previously labeled "non-record slot S before Blast" (`12 B` of `0x0096` + 10 tuning u8 or `ff ff`-led bytes), now verified via ARM32 `0xa3838` / `0xbeecc` / `0x81b44` as the **Capture & Limp Table**: `{ u16 tranqThresh, 5 × { s8 limpPct, s8 capturePct } }` (`-1` / `0xFF` = uncapturable, e.g. Elder Dragons). Present iff `buf[0x2B] === 0` (`S = 0` in `em050_00`, `em058_00`, `em088_00`).
- **em043 Blast is standard, not compact [C]**: em043_00 and em043_05 both carry the normal 7-u16 shape at 0x54C — `82 00 00 00 00 00 00 00 2d 00 06 04 2c 01` = `130/0/0/0/45/1030` plus damage u16 `2c 01` = 300 @0x558. The old "5-u16 `130/0/45/1030/300`" reading dropped the two zero u16; no shortened variant exists (`.tmp/reports-rds/rev-ab-doc.md`, secondary note; bytes re-read 2026-10-26).
- **Blast damage [C]**: with the standard 6×u16 Blast record, the next u16 after the record is db `damage` (em001 100, em011 100, em024 100, em027 100, em057 100; em043 300 @0x558). 6/6 db Blast-damage values reproduced.

**Stream rule (replaces legacy heuristic scan) [C, 2026-12-06]**: Parse directly through `rEnemyDtTune::load` (`0x57740..0x587ac`) using `buf[0x08..0x34]` counts and inverted presence flags (`build-monster-tuning-kb.mjs:parseDtTune`, `138/138` EOF exact, zero heuristic scanning). Odd byte offsets (139/921 active status slots across 138 files) occur naturally because preceding byte-granularity blocks are unaligned. Where a monster's Blast slot is disabled or `mhgu.db` Blast row is all-zero (`em088_00`, `em084_00`), do not treat placeholder bytes as active Blast damage.

## Cross-check verdict (`2026-12-06` full `138/138` `[C]`)

| Item | dttune (`rEnemyDtTune::load`) | `mhgu.db` / ARM32 | Verdict |
|---|---|---|---|
| base HP | `0x38` `u32`, fixed | `monsters.base_hp` (`14/93` db drifts!) | **`[C]` ROMFS ground-truth** (`138/138`; never trust `mhgu.db` alone) |
| part durability | `0x3C..0x8B` `8 × 10 B` continuous (`0x97ddc`) | `build-monster-parts-kb.mjs` | **`[C]` `138/138`** (old `+4 B` draft superseded) |
| meat L0 & L1 | `L0 @ 0x8C + buf[0x08]` (`80 B`); `L1` exact `80 B` iff `buf[0x12]===0` (`0x578d4`) | `monster_damage` + `0xbabb8` | **`[C]` `138/138`** (`69` header-present / `67` non-empty L1 on 94 large) |
| rage / exhaust / capture / traps / mount / pin | Deterministic sequential blocks via `buf[0x08..0x34]` | ARM32 `0x57740..0x587ac` consumers | **`[C]` `138/138` exact EOF** (`build-monster-tuning-kb.mjs`) |
| status (8 slots) | `buf[0x24..0x2A,0x2C]==0` (`921` active slots, `139` odd-aligned) | `monster_status`: `717/728` (`98.49%`, 5 floor truncs + 11 db drifts) | **`[C]` `138/138` exact EOF** |
| open subfields | `dtt+0x2C` `[status+0x5cdc]==2` state name, `dtt+0x58.s3` item ID, `col9` byte semantics | — | **`[U]` explicitly tracked** |

## 批量生成器发布合同（2026-11-14）

`tools/mhgu/dttune-all.mjs --expected-stems <manifest.json>` 必须先通过独立期望集合与分析完整性门；该门不认证清单本身的完整性或表字段语义。所有明细、索引与报告文本先构造完成，再写到各目标同目录的独占临时目录，最后替换目标。可捕获的同步写入/rename异常会按逆序恢复旧目标；恢复失败会非零抛出并列出保留的恢复目录，不能声称旧代已经完整恢复。清理诊断不会中断其余回滚；提交后的备份清理失败警告并保留目录，如果诊断本身也失败，则抛出的异常明确标记`publication committed`，不能当成旧代已恢复。

这是单写者、无并发修改前提下的同步故障恢复，不是断电/崩溃事务，也不是多个消费者看见同代数据的原子快照；不覆盖自定义适配器在rename实际完成后再抛错的模型。目录或符号链接目标拒绝替换，但已有报告在准备阶段的读取可能跟随符号链接，未承诺跨reparse安全。已有普通文件用新文件替换，硬链接别名不会同步更新。未列入本次清单的旧明细不自动删除。本轮未向真实索引或报告发布数据。

离线回归：`node --test tools/mhgu/publish-artifacts.test.mjs`。真实主函数在隔离文件系统内运行，涵盖部分暂存写、各旧/新rename、原缺失文件、报告读取、回滚失败保留、清理失败及目录目标拒绝。测试临时目录取系统TEMP；本工作区执行时显式设置到G盘。该回归不读取游戏数据或真实DB，不重认证本格式页的历史数字。
