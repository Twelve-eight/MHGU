# EMC: enemy command table (`enemy\cmd_tbl\emNNN_00_cmdtbl`)

MHGU 1.4.0. Class `rEnemyCmd` (class-inventory.tsv:1756, size 192). Type hash `0x3aabba02` = crc32-noxor('rEnemyCmd') `0xbaabba02` with bit 31 cleared [C]. Decoder: `MHGU/tools/mhgu/emc.mjs`. All vaddrs are main 1.4.0 (vaddr = flat - 0x100).

Some arcs ship another monster's table (em002_00.arc holds em001_00_cmdtbl) [C].

> **全量 94 大型怪语料实测（2026-12-06 升级 `[C]`）**：本地 `<ROMFS>/arc/enemy/em*.arc` 全部 **94 只大型怪**已由洁净室工具 `MHGU/tools/mhgu/build-monster-ai-ecology-kb.mjs` 全量无错解析：**`94/94` EMC = `16,589` 入口 / `590,397` 条指令**、`0` 解析错误、`0` 未闭合块；同期全量闭合 5 类生态路由资源（`380/380` XFS + `95/95` `MTD\0` `rMapTimeData`）。旧 2026-11-03 仅 8 份松散文件的限制已解除。

## 1. Header (0x10 B)
| off | type | value |
|---|---|---|
| 0x0 | char[4] | `EMC\0` (loader checks 0x43,0x4d45 at 0x52138) [C] |
| 0x4 | u32 | version `0x20120804` (checked at 0x52150) [C] |
| 0x8 | u32 | section count, 21 in every file; loader loops `cmp r10,#21` (0x52348) [C] |
| 0xC | u32 | 0 |

## 2. Sections
`nsec` x 16 B descriptors at 0x10: `{u32 count, u32 offset, 0, 0}`. Each section is `count` x 16 B entries `{u32 length, u32 offset, 0, 0}`; offsets are from file start. Loader `0x520a0` allocates a pointer array per section at `obj+0x68+4*s` and stores `base+offset` per entry [C]. The 21-section dispatch priorities are verified in `## 4.1` below [C, 2026-12-06].

Runtime: the EMC/rEnemyCmd object is reached via `em[0x75f4]` (`em[0x72f4] = em[0x75f4]+0x68`, fed by factory `0x152960` with resource id `0x8391`), where the dispatcher indexes `[cmd+4*s]` across the 21 section pointers `[B]` (runtime read would raise to `[C]`). By contrast, `em[0x2588]` (stored at `0x68828`, factory id `0xde1f`) is consumed by the separate generic accessor `0x51d70(obj, i) = [obj+0x78][i]` with integer count at `+0x6c` (`0x68518`/`0x685e4`), which cannot be `rEnemyCmd` since `+0x6c` holds section 1's pointer (`2026-11-09` FOR-SE-REPLY §202/§220 correction).

## 3. Script grammar
Each entry is a byte script of `length` bytes, run by interpreter `0x82f80` (called from 0x82f54). The loop at 0x83770 calls `0x50ce0(ip)` for the instruction length; a result of 255 means the length reader identified an opcode byte above `0xa6`; `0xff` is then specially re-dispatched by `0x83d80` to the section dispatcher at `0x83bac`. Otherwise `op = *ip++` and a 256-way jump table at 0x837ac selects the handler; after the handler `ip += length` (0x855ac) [C].

Instruction length (`0x50ce0`, same rule with explicit sub in `0x50c64`), table `LEN[167]` at 0x1732c8c (pointer 0x1839998) [C]:
- `op > 0xa6`: length reader returns 255; in the observed interpreter path `0xff` is not a dead opcode but a section-return/re-dispatch marker. The previous wording “every script ends with exactly one `0xff`” is a corpus fact only, not the complete dispatch semantics.
- `LEN[op]` bit 7 clear: leaf command, `LEN[op]` operand bytes follow.
- bit 7 set: block op, next byte is `sub`:
  - `sub 0` begin: `(LEN+1)&15` bytes including sub (operands of the block).
  - `sub 1` case: 2 bytes (`sub`, 1 operand); **in the available corpus only the 0x90 length family is observed on a reachable case path**. The 0xa0/0xb0 forms remain codec branches in the decoder, not current corpus observations.
  - any other sub: 1 byte. Seen: 2 = default, 0xff = end of block, and 3 for op 0x31 only (`loopBreak`: 60 times across 94 large monsters / 40 across 70 unique EMC files) [C].

Block semantics: the handler of a block op computes a value and calls matcher `0x8e144(ctx, ip, op, mode, value)`; the matcher walks `op.case` items of the same op (recursive skip of nested blocks via `0x8e044`) and returns the byte distance to the selected branch [C]. Nesting is balanced in all 94 large monsters (`begin/endblock` = `66,908 / 66,908`; `42,901 / 42,901` across 70 unique EMC files; 0 nesting errors) [C].

## 4. Opcodes [C, 2026-12-06 全 94 大怪 + ARM32 升级]

`LEN` shows the raw table byte (`0x1732c8c`). 全 94 大型怪实测 `16,589` 入口 / `590,397` 条指令，0 解析错。以下核心控制流/决策/二名分流 opcode 均已直读 `main.140.flat.bin` 实证 `[C]`：

| op | LEN | ARM32 VA [C] | meaning |
|---|---|---|---|
| `0x00(grp,act)` | 02 | `0x84628`/`0x85a00`/`0x75574` | `set_action`：提交动作 `(group, act)` 并置停机 `[sp,#511]=1`；`(0,0xff)` 走 `0x76008` 复位 |
| `0x02` | 80 | `0x846e0`/`0x85814`/`0x8e8c4` | `rand_weight100`：`rand()%100`（`0x496f0`）累加权重匹配（mode 1：`cumWeight > r`） |
| `0x07` | 80 | `0x83de0`/`0x83454` | `switch_area`：精确匹配当前区域 `em+0x1054`（mode 0） |
| `0x0b` / `0x57` | 81 | `0x84764`/`0x84d54` | `dist_dttune`：目标旋转偏移距离查表 `dttune`（`0x71164`，mode 4 / mode 14） |
| `0x0c` | 80 | `0x84788`/`0x76028` | `switch_posture`：匹配姿态/模式字节 `[sub+0x1ba]`（地面/滞空/潜地等） |
| `0x14(e)` / `0x20(e)` | 01 | `0x83ed8`/`0x84008` | `call_sec1`（12 槽栈 `em+0x7350`） / `call_sec0`（10 槽栈 `em+0x7307`） |
| `0x16` / `0x58` | 81 | `0x85864`/`0x858c8` | 3D/XZ 距离比较（`sub=0` 带 1 字节目标槽参数，`case * 100`，modes 5/15） |
| `0x17` / `0x5c` | 80 | `0x83fc4`/`0x84da4` | 3D/XZ 距离比较（`sub=0` 无附加参数，`case * 100`，modes 6/16） |
| `0x1c` / `0x85` | 80 | `0x81744`/`0x81774` | `if_rage` (`[sub+0x518]==1`) / `if_rage_stage2` (`[sub+0x518]==2`，仅轰龙/荒钩爪) |
| `0x1d` / `0x2e` / `0x6c` | 82 / 81 / 83 | `0x86ccc`/`0x87520`/`0x8932c` | `atan2(dx,dz)` 对比朝向 `[sub+0x54]`：前向扇区 / 左右半球 / `[min,max]` 扇区 |
| `0x24` / `0x41` | 80 / 81 | `0x816f0`/`0x87c94`/`0x816d0` | `if_fatigue` (`[sub+0x505]∈{1..3}`) / `if_stamina_low` (`[sub+0x508]<=val*10`) |
| `0x31` | 82 | `0x8426c -> 0x85a84` | 循环块；`sub=3`（全 94 怪 60 次）已证实为循环提前跳出 `loopBreak` `[C]` |
| `0x35` / `0x5f` | 80 | `0x817a4`/`0x858dc` | `if_hp_low` / `switch_hp_pct` (`(int)(hp/max*100) <= case`, mode 2) |
| `0x6a` | 80 | `0x49938`/`0x3a8d68`/`0x8e970` | `switch_quest_rank`：`1`(LR)/`3`(HR)/`5`(G)/`0`，mode 26 匹配 `rank >= case` |
| `0x6e` | 80 | `0x84f70`/`0x8343c`/`0x856e8` | `switch_prev_action`：匹配上招 ID `em+0x73b2`（连招派生 + 空分支防复读双用途） |
| `0x6f(arg)` / `0xa3(b1,b2)` | 81 / 02 | `0x844e8`/`0x81ff8`/`0x855d8` | 种属虚调用 `vt+0x214 (arg)`（部位破坏/蓄电/气泡等）与专属指令 `vt+0x218` |
| `0x79` | 90 | `0x85980`/`0xb72a8`/`0x8e8ac` | 16-bit 位掩码全包含匹配 `(mask & val) == mask`（mode 11） |
| `0x7c` | 80 | `0x8456c`/`0x8e55c` | `min` of six floats `[sub+0x2e8..0x304]`（墙距/边界，mode 24） |
| `0x91` / `0x92` | 80 | `0x852bc`/`0x845f8` | `switch_species` (`em+0xb5f4`) / `switch_variant` (`em+0xb5f5`, `4`=二名) |
| `0x96` / `0xa0` | 02 | `0x8a878`/`0x8ce1c` | 直读 `rMapTimeData` (`em+0x7624`) `+0x0c` 归巢睡眠 / `+0x0a` 捕食区掩码 |
| `0x98` | 80 | `0x499ec`/`0x3a8da8`/`0x8e90c` | `switch_dev_level`：特殊许可等级 `1..15`、超特 `16`、普通 `0`（mode 2 `lv <= case`） |

`sub` = `[ctx+0x1428]`, `ctx` = first argument of `0x82f80` (`r8`) `[C]`.

## 4.1 21-Section Dispatch Priority [C, 2026-12-06]

Verified from `0x8282c..0x82cd4` & `0x836c0`:
- Main override order: **`sec[13]`** (`em[0x758c]>0` timed override e.g. dung) > **`sec[8]`** (flash/sonic) > **`sec[14]`** (`em[0x73e0]==16`) > **`sec[9]`** (exhaust eat) > **`sec[19]`** (one-shot trigger `em[0x73dc]`, only `em027_00`/`em082_04`/`em086_00`) > **`sec[0]`** (main root AI).
- Subroutines/aux: **`sec[1]`** (`op 0x14` subroutine pool, 12,777 entries), **`sec[2]`** (area-move approach), **`sec[3..5]`** (unengaged/patrol/spot), **`sec[10]`** (`op 0x3a` search), **`sec[18]`** (path recovery), **`sec[20]`** (in-loop high-priority override `0x836c0`). **`sec[15]` & `sec[17]`** are empty (`0/94`).

## 4.2 Companion Ecology & Map Routing Resources [C, 2026-12-06]

All 94 large monster ARCs ship 5 companion routing resources (extracted by `build-monster-ai-ecology-kb.mjs`):
- `XFS\0` (`0x82fb14`, `380/380` exact EOF): `area_link` (`0x4bf84f6f`), `area_eat` (`0x56d892d0`), `area_patrol` (`0x0947f3c8`, uses `type 0x14` `MtVector4` waypoints), `area_select` (`0x15e98d21`).
- `MTD\0` (`rMapTimeData`, `map_info` `0x197e4d7a`, loader `0x3cc328`, `95/95` files, fixed **`2,420 B`** = `12 B` header + `28 × 86 B` map slots): `masks[0]` active areas, `masks[1]` eat areas (`0x8ce1c`), `masks[2]` sleep/nest areas (`0x8a878`), `timers[A][0]` base dwell seconds (`0xc8830`); `masks[3]` (`0xb813c`) & `timers[A][1..2]` remain `[B]/[U]`.

## 5. Distance operands
Matcher compare loop 0x8e74c: per `case` it builds a threshold `s20` by mode (jump table 0x8e770, index `mode-1`) and tests `vcmpe s20, s16; blt next-case` (0x8e86c), so a case matches when `distance <= threshold` and cases are checked in order [C: code; B: in-game effect].
- Modes 5,6,7,15,16,19,20,23,24,25: threshold = `case operand * 100` (0x8e7d4: `mov r3,#100` then int->float) [C]. Example 0x17 cases: 8, 10, 15 -> 800, 1000, 1500 units [C].
- Modes 4, 14, 21, 22: threshold = `table[case operand]`, 4-byte floats from `0x71164(ctx, slot)` = `[[ctx+0x75ec]+0x7c] + 16*slot` (bounded by `[..+0xfa]`) [C]. The distance itself is to a point offset from the enemy and rotated by heading u16 `[sub+0x54]` x `0x38c90fdb` (2*pi/65536) (0x8e2dc..0x8e354, 0x8ea30..) [C]. These thresholds live in `*_dttune` (`dtt+0x18`), not in the cmd table [C].
- Modes 11 and 18: case operand is u16 `(b2<<8)|b3` (0x8e898), tested as a bitmask `value & mask == mask` (mode 11 also at 0x8eb3c) [C].
- Modes 0, 2, 3, 9, 10, 13, 17: raw case byte (0x8e8cc; mode 0 reaches it through `bhi` since `mode-1` wraps) [C]; mode 8: byte + 64 (0x8e8d8); mode 1: accumulates the byte (0x8e8c4) [C]; how each mode then compares (equality vs `<=`) is decided in the second table at 0x8e804 and is only read for the `blt` case 0x8e86c [B].

## 6. Open items
- Per-species `op 0x6f` (`uEmNNN_00::vt[+0x214]`) case tables and remaining rare leaf commands (`0x86xxx..0x8cxxx`) [U].
- Full per-monster `EMC (grp, act)` -> `LMT` motion mapping across all 94 species [U].
- `MTD` `masks[3]` (`0xb813c`) and `timers[A][1..2]` complete upper-level consumers [U].
