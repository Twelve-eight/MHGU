# MHGU 全量二进制真相知识库总控权威手册（2026-12-06）

- **目标基线**：Monster Hunter Generations Ultimate（Switch v1.4.0，NSO0 Build ID `FB08F1D20FD1204FE7070672777F869B`，`main.140.flat.bin` `25,472,632 B`，换算 `flat_off = vaddr + 0x100`，`.text` `0x0..0x13f1dec`）+ 本地只读 `romfs/nativeNX/`（全部 **137 只怪物** = 94 大型怪 + 43 小型怪、全部 **18 只二名怪**、全部 **1,857 个任务**、结算 `result.arc`）。
- **合规边界（MIT 洁净室）**：公开仓 `MHGU/tools/mhgu/` 下全部 15 套提取器、共享 `lib/xfs.mjs` 与底层解析器均为 MIT 许可独立洁净室代码，**零嵌入零售游戏资产、零硬编码宿主机盘符、零兄弟私有仓路径、零第三方 copyleft/ARR 源码、零日文假名、零 `§2h` 违禁词**，均具备 fail-closed `--selftest` 正反合成门禁；解析产出的 **34 份 Wave 1–3 真值表（`26,750,176 B` = `25.51 MiB` / `190,430` 行 TSV 数据）** 统一输出至本地目录 `<KB_OUT_DIR>/`（由环境变量 `MHGU_KB_OUT` 或 `--out` 指定），服务于独立内容模组离线研发与门禁对账。
- **证据分级**：`[C]` = 主程序 ARM32 指令与全量 RomFS 字节 + 主会话复跑验证闭环；`[B]` = 跨样本结构归纳；`[U]` = 显式登记的未闭合边界（见第 6 节）。

---

## 1. 权威格式规范索引（`MHGU/docs/reference/formats/`）

| 格式规范文档 | 覆盖核心格式 | 2026-12-06 关键 `[C]` 升级 |
|---|---|---|
| [dttune.md](formats/dttune.md) | `rEnemyDtTune` (`DTT\0`, `0x48e8ac29`) | `138/138` 逐字节 EOF 闭合；`buf[0x12..0x34]` 反转标志；`0x3C..0x8B` 连续 `8×10 B` 部位耐久；`file[0x12]===0` 精确 80 B `L1`；怒气（含 17 档二名倍率）/疲劳/捕获跛行 `dtt+0x50`/陷阱闪光/8 异常（`717/728 = 98.49%` vs `mhgu.db`） |
| [dtbase.md](formats/dtbase.md) | `rEnemyDtBase` (`DTB\0`, `0x59d9c3da`) & `rEnemyDtBaseParts` (`DTP\0`, `0x1bbc291e`) | `138/138` EOF 闭合；纠错 `0x22..0x35` 实为 `FlyOfs..MoguriBaseOfs`（真 `s8 DropData` 在 `obj+0x94`）；`dtbparts` `0x4D` 头 + 3 段全闭合；`DamageOnBit` 位门控 + `dou_mou_ka`/`action_tune` |
| [emc.md](formats/emc.md) | `rEnemyCmd` (`EMC\0`, `0x3aabba02`) + `XFS`/`MTD` 生态路由 | `94/94` EMC (`590,397` 指令、`66,908` 闭合块) 0 错；20+ 决策与二名分流 opcode（`0x91`/`0x92`/`0x98`/`0x31 sub=3` 60 次/`0x6e`/`0x6f`/`0x85`）；21 段调度优先级；`380/380` XFS + `95/95` `MTD\0` (`2,420 B`) |
| [mod.md](formats/mod.md) | `MOD\0` v212 (`0x58a15856`) | `u16@0 drawFlag`（`0xefff` 可见 vs `0xe4c0`/`0x0000` 阴影代理）；`M_invRaw = M_unquant · W^{-1}` 全 94 怪 `3,711` 骨最大误差 `0.000765 cm`；预警 `em061_04`/`em066_04` `bone_idx` 重排 |
| [lmt.md](formats/lmt.md) | `LMT\0` v0x43 (`0x76820d81`) | 全 94 大怪 `443` 份 LMT / `507,249/507,249`（**100.000%**）轨道解码；补齐 ARM32 `type 3` (`0xb00160`, `16 B`) 与 `type 13` (`0xb001b8`, Z 轴 14b 四元数)，修正 Type 6 (`0xaff090`) / Type 15 (`0xaffb78`) 地址；实证 92/94 大怪 LMT `+0x34` 事件块为空哨兵 |
| [rem.md](formats/rem.md) | `rem` (`0x5b3c302d`) + `rHagi` (`0x33a84e14`) + `rBui` (`0x0ab54515`) | 破译部位破坏/捕获载体 **`rBui`**（`result.arc::quest\bui\bui_s0..s4`, `973/973` = 100% 双射）；破译 `rHagi` 26 B 头与 `CarveLevel` `s0..s4` 全路由（`755/755` = 100% 双射） |
| [psl-pel-efl-rshell.md](formats/psl-pel-efl-rshell.md) | `PSL\0` / `PEL\0` / `EFL\0` / `XFS\0` / `rShell` | `394` PSL + `192` PEL + `3,685` EFL + `302` rShell (`2,740/2,740` = 100% 类映射：`1,235 [C] + 178 [B] + 1,327 [U]`)；实证弹壳 `*_efNNN` 固定消费 **`PEL` Section 2**（`0x4a1ef4: mov r2, #2`） |
| [ENGINE-SYSTEMS-AND-STRUCTS-20261201.md](ENGINE-SYSTEMS-AND-STRUCTS-20261201.md) | `main.140.flat.bin` 435 符号、33 单例与核心结构体 | `uFestaEnemy` / `uPlayerQuest` / `sEquipBox` 权威偏移总账 |

---

## 2. 全量洁净室 MIT 提取与校验工具矩阵（`[C]` 金鱼统审修复后全量主会话实跑 `EXIT=0`）

全部 `tools/mhgu/build-*-kb.mjs` 均已去除硬编码宿主机盘符与兄弟仓默认路径，采用 **纯环境变量 + 显式 CLI 参数** 解析；当 `--run` 缺少必要输入或输出路径时，统一打印 `Usage` 并以退出码 `2` Fail-Closed 退出。运行前可将临时目录指向非系统盘工作目录（如 `TEMP=<TMP_DIR>`、`TMP=<TMP_DIR>`）。全部 16 个库/工具模块（不含独立测试运行器）均已实测通过无参数编程式 `import()`（`importFails = 0`）。

### 2.1 便携环境变量与 CLI 参数约定

| 环境变量 | 对应 CLI 参数 | 便携占位符 | 用途与多态解析规则 |
|---|---|---|---|
| `MHGU_ROMFS` | `--romfs <dir>` / `--arc-dir <dir>` | `<MHGU_ROMFS>` | 本地只读 MHGU RomFS 根目录（自动兼容外层目录、`<dir>/romfs` 或 `<dir>/romfs/nativeNX`，按需派生 `arc/enemy`、`arc/stage`、`loc/arc/result.arc`） |
| `MHGU_FLAT`（或 `MHGU_FLAT_BIN` / `FLAT` / `MHGU_EXE`） | `--flat <file>` / `--exe <file>` | `<MHGU_FLAT_BIN>` | 本地只读 Switch v1.4.0 `main.140.flat.bin` 平面镜像路径（`flat_off = vaddr + 0x100`） |
| `MHGU_KB_OUT`（或 `MHGU_KB_OUT_DIR`） | `--out <dir>` / `--out-dir <dir>` | `<KB_OUT_DIR>` | 提取产出的 TSV / JSON 知识库输出目录（或 `build-monster-rewards-kb.mjs` 的目标 `.tsv` 路径；未指定时 `--run` 以退出码 `2` 拒跑） |
| `MHGU_DB` | `--db <path>` | `<MHGU_DB_PATH>` | 可选对账 SQLite 数据库 `mhgu.db`（或 `docs/data/json/` 目录）路径 |
| `MHGU_KB_DIR` / `MHGU_PREV_KB` | `--kb-dir <dir>` / `--prev-kb-dir <dir>` | `<PREV_KB_DIR>` | 跨轨道前置知识库 TSV 目录（如 `gu-parts-visible.tsv`、`gu-shell-ballistics-all.tsv`、`gu-psl-vfx-events-all.tsv`） |

```sh
# 零零售依赖合成自测（任意环境直接离线运行，EXIT=0）
node tools/mhgu/build-monster-parts-kb.mjs --selftest

# 便携提取运行示例（通过环境变量或显式 CLI 参数传入本地只读路径）
MHGU_ROMFS="<MHGU_ROMFS>" MHGU_FLAT="<MHGU_FLAT_BIN>" MHGU_KB_OUT="<KB_OUT_DIR>" \
  node tools/mhgu/build-monster-parts-kb.mjs --run
```

| 轨道 | 工具脚本（相对 `MHGU/tools/mhgu/`） | `--selftest` 结果 | `--run` 覆盖与核心能力 | SHA-256（前 16 位） |
|---|---|---|---|---|
| 公共真值库 | [lib/xfs.mjs](../../tools/mhgu/lib/xfs.mjs) | 4 套构建器联合覆盖 | 单一真值 `XFS\0` v0x10 解码器（`0x82fb14..0x8307bc`：`major===0x10`、`classIdx===0x7fff` NULL、`0x14` 16 B `MtVector4`、全边界 fail-closed） | `9064b125af0b47b9` |
| Wave 1 | [build-monster-parts-kb.mjs](../../tools/mhgu/build-monster-parts-kb.mjs) | `27/27 PASS` | 94 大怪 `dttune`（`0x578d4` 精确 80 B `L1` + 按同索引 `baseRows[idx]` 判 `copy-of-base` 修 `em020_04 L1[7]` + 版本/截断校验）/`dtbparts`/`bodydata`（版本 `0x20110219`/长度/哨兵强校验）/`.mod`（零 `-0.0`）/ARM32 `vt[141]`（精确 `.text` `0x13f1dec` + `LDR`/`LDRD`/`BLX`/Media/写回清除） | `eea347de3b541a17` |
| Track 2 | [build-monster-combat-kb.mjs](../../tools/mhgu/build-monster-combat-kb.mjs) | `27/27 PASS` | 94 大怪 `398` HTS、`113` HDE（有符号 `i16 start` 对齐 `ldrsh`）、`285` HDS、`443` LMT、`394` PSL（按 bank 对齐 + `channelMask`/`flags&2` 过滤，与 Track 6 `0` 偏差）、`96` MSS | `3882e1adfce306c5` |
| Track 3 | [build-monster-audio-geom-kb.mjs](../../tools/mhgu/build-monster-audio-geom-kb.mjs) | `24/24 PASS` | 94 大怪 `5,760` WAV（payload 越界校验）、`187/187` SBKR 8 B 尾表 EOF 闭合、`194/194` PTS XFS schema 精确解码、`97,586` 音频帧事件、`392` 3D 轮廓、`60` 副 `.mod` PCA（支持 `--break-pairs`，缺 `gu-parts-visible.tsv` fail-closed） | `17eac916aca6f292` |
| Track 4 | [build-monster-rewards-kb.mjs](../../tools/mhgu/build-monster-rewards-kb.mjs) | `11/11 PASS` | `result.arc` 全 5 份 `rBui`（`5/5` 往返 + 稀疏槽洞无损 + 乱序 `slotIdx` 升序规范化与重槽/非整数 fail-closed，`973/973` = 100.00% `mhgu.db` 双射） | `721e11b36a5c145e` |
| Track 4 | [rise-to-gu.mjs](../../tools/mhgu/rise-to-gu.mjs) + [rise-to-gu.selftest.mjs](../../tools/mhgu/rise-to-gu.selftest.mjs) | `10/10 PASS` | 修正 `BDD` `+0x06`/`+0x08` + 强校验版本 `0x20110219`/长度/哨兵、`dttune` 冰(`byte 5`)/雷(`byte 6`) 列序及 `HDE` 严格校验 + `u32 count` / `i16 start` / `u16 dur` / `u16 attr` | `71a0f7717fbc1a96` / `ca928ab50226f1a6` |
| Track 5 | [build-monster-tuning-kb.mjs](../../tools/mhgu/build-monster-tuning-kb.mjs) | `10/10 PASS` | 全 137 怪（`138` 组 `dtbase`/`dttune`）+ `88` `dou_mou_ka`（共享 `lib/xfs.mjs`）+ `68` `action_tune`（100% EOF 闭合） | `1aa852cb4bb4c335` |
| Track 6 | [build-monster-vfx-shell-kb.mjs](../../tools/mhgu/build-monster-vfx-shell-kb.mjs) | `PASS` | 94 大怪 `394` PSL、`192` PEL、`3,685` EFL、`302` rShell（共享 `lib/xfs.mjs`，`2,740/2,740` = 100% 类映射） | `d7d7208331267f1a` |
| Track 7 | [build-monster-ai-ecology-kb.mjs](../../tools/mhgu/build-monster-ai-ecology-kb.mjs) | `PASS` | 94 大怪 `94` EMC (`590,397` 指令)、18 二名 AI 差异、`380` XFS（共享 `lib/xfs.mjs`）+ `95` MTD 生态路由 | `c1b4ba2620e8ea9c` |
| Track 8 | [build-quest-scaling-hagi-mrl-kb.mjs](../../tools/mhgu/build-quest-scaling-hagi-mrl-kb.mjs) | `24/24 PASS` | 全 `1,857` 任务 (`2,672` Boss 槽)、`470` `hagi` (`755/755` = 100% 双射)、`3,121` MRL/`4` CTC/`29` SBC/`96` `cam_body_data` | `37b8f706125770f0` |
| Track 9 | [build-monster-kinematics-kb.mjs](../../tools/mhgu/build-monster-kinematics-kb.mjs) | `25/25 PASS` | 94 大怪 `3,711` 骨骼（`0.000765 cm` 精度）与 `443` LMT / `11,431` 动作 / `507,249` 轨（100% 覆盖，截断/负偏移轨 fail-safe） | `bf1cf1b476004b08` |
| 核心支撑 | [mod.mjs](../../tools/mhgu/mod.mjs) · [dtbase.mjs](../../tools/mhgu/dtbase.mjs) · [lmt.mjs](../../tools/mhgu/lmt.mjs) · [rem.mjs](../../tools/mhgu/rem.mjs) | `11/11 PASS` (`arc-lmt-moddiff`) | `mod.mjs` 全表/顶点/面索引/EOF 越界校验 + `drawFlag`；`dtbase.mjs` 修正 `u8_B8`/`heightOffsets`/`s8 DropData` + `DTP` fail-closed + 缺参退出 `2`；`lmt.mjs` 轨道键/`boundsOffset>0` 校验；`rem.mjs` `parseHagi` 拒收未闭合尾表与脏尾部槽（650+650 零售全通） | `3bbc4a57` / `13450408` / `68cfdd44` / `bd0a3e70` |

> 下游 MHRS 门禁联动：`MHRS/tools/newem/gu-parts-meat-parity-gate.mjs`（SHA `97f2a3588394d331`，`--selftest` **`12/12 PASS`**，含空目录/损坏 motlist/显式 `--quest`（缺失/损坏/空结构）与 `--gu-dttune`（缺失/空行 `{}`）与 `--gu-arc` 全 fail-closed、零临时目录泄漏、零硬编码零售肉质行、原始 `0xff04` dttune 解码及 `G1..G7` 全链路正反对照）自动消费 `gu-kb-summary-all137.json` 并复用 `parseDttuneExact`。

---

## 3. 二进制知识库 `<KB_OUT_DIR>/`（Wave 1–3）全 34 份文件目录（`[C]`）

总规模：**34 份文件**（32 张 TSV + 2 份 JSON），总计 **`26,750,176 B`（`25.51 MiB`）**、**`190,430` 行真值记录**，全部经主会话重跑验真：`badCols = 0`、`-0.0 = 0`、`NaN/undefined/Infinity = 0`。

| # | 文件名 | 来源轨道 | 数据行 | 列数 | 字节数 | SHA-256（前 16 位） | 核心用途 |
|---:|---|---|---:|---:|---:|---|---|
| 1 | `gu-dttune-parts-all.tsv` | Wave 1 | `752` | 18 | `82,087` | `32c6c8ecb1924065` | 94 大怪 × 8 部位耐久、断落次数、属性限定（含 `0x00`=打击）、`lossDura` |
| 2 | `gu-dttune-meat-layers-all.tsv` | Wave 1 + Fix | `1,288` | 17 | `87,218` | `f4ce13c65c09aef7` | 94 大怪 L0 与 ARM32 `0x578d4` 精确 80 B L1 非空肉质层及逐行差分（含 `em020_04 L1[7]` 修复） |
| 3 | `gu-dtbparts-all.tsv` | Wave 1 | `497` | 9 | `22,783` | `cb9476df39ade982` | 94 大怪 `dtbparts` 破部硬直次数、破坏报酬槽号与剥取实体数 |
| 4 | `gu-bodydata-parts-all.tsv` | Wave 1 | `2,898` | 19 | `235,234` | `f5d147cd6bf1c1cd` | 94 大怪 `BDD` 骨骼受击体精确映射（`meatRow`/`poolSlot`/`subMask`/`sideX`） |
| 5 | `gu-mod-break-geometry-all.tsv` | Wave 1 + Fix | `1,814` | 21 | `218,102` | `6e71e5123806d291` | 94 大怪 `.mod` 分组几何、顶点数、可见/阴影/怒纹标记（零 `-0.0`） |
| 6 | `gu-mod-break-pairs-all.tsv` | Wave 1 | `189` | 13 | `11,008` | `de198956affeb538` | 94 大怪完好组 → 断桩组原始配对表 |
| 7 | `gu-dropped-entities-and-hagi-all.tsv` | Wave 1 | `94` | 13 | `26,341` | `3d9de4cfb1004909` | 94 大怪 `reg_files` 副 `.mod` 掉落实体与剥取表索引 |
| 8 | `gu-arm32-parts-mechanics-all.tsv` | Wave 1 + Fix | `94` | 22 | `34,274` | `5012e022934c21dd` | 94 大怪 `vt[140/141/143]`、`0xbabb8` 切肉质与 `0xc2330` 掉落调用扫描 |
| 9 | `gu-kb-summary-all137.json` | Wave 1 + Fix | — | — | `167,498` | `a75c79d3381e73dd` | 94 大型怪门禁机读总摘要 JSON（沿用原文件名供下游直读） |
| 10 | `gu-deviants-18-arm32-mechanics.json` | Track 1 | — | — | `184,548` | `a57149e3fa159db3` | 全 18 二名 + 21 `vt[141]` + 4 `vt[178]` 深度 ARM32 机读机制表 |
| 11 | `gu-deviants-18-arm32-mechanics.tsv` | Track 1 | `18` | 24 | `20,582` | `9ff0a36bc763c6ca` | 全 18 二名 ARM32 核心机制、切肉质真语义、破部锁与耦合总表 |
| 12 | `gu-hitsize-cond-all.tsv` | Track 2 | `8,861` | 13 | `961,435` | `680dfc699667751d` | 94 大怪 `398` `HTS` 判定盒形状、臂展与低 16 位破部耦合掩码 |
| 13 | `gu-attack-and-shell-all.tsv` | Track 2 | `7,197` | 11 | `1,641,109` | `8d5fba46100c3186` | 94 大怪 `113` `HDE` + `285` `HDS` 威力、吹飞、元素与 64 位异常标志 |
| 14 | `gu-lmt-events-summary-all.tsv` | Track 2 + Fix | `11,431` | 13 | `783,145` | `6c9b9ba392c64c53` | 94 大怪全动作 `LMT + MSS + PSL + ARM32` 摘要（与 Track 6 PSL 跨度 `0` 偏差） |
| 15 | `gu-audio-wav-inventory-all.tsv` | Track 3 + Fix | `5,760` | 21 | `1,111,090` | `561666f79f34655d` | 94 大怪专属 ADPCM WAV 清册、采样率、时长、分类与二名独占标记 |
| 16 | `gu-audio-events-all.tsv` | Track 3 + Fix | `97,586` | 18 | `8,503,684` | `c380472818f8bbe9` | 94 大怪整数帧音频事件（`MSS` + XFS schema 精确 `PTS` + `LMT`） |
| 17 | `gu-mod-3d-break-profiles-all.tsv` | Track 3 | `392` | 36 | `129,794` | `5202a4ee85de772e` | 94 大怪严格可见网 3D 破坏轮廓（长度保留比/PCA 厚度/斜切倾角/立体判别） |
| 18 | `gu-dropped-mod-pca-match-all.tsv` | Track 3 | `60` | 29 | `17,239` | `70f229486f383093` | 94 大怪全 `60` 个独立副 `.mod` 旋转不变 PCA 源组归属 |
| 19 | `gu-break-capture-rewards-all.tsv` | Track 4 | `1,009` | 21 | `276,006` | `dc2b859d24ca5e86` | `result.arc` `rBui` 全 5 阶部位破坏/捕获报酬（`973/973` = 100% `mhgu.db` 双射） |
| 20 | `gu-dtbase-all.tsv` | Track 5 | `138` | 50 | `42,917` | `4246855387d06742` | 全 137 怪 + 内嵌 `ems099_00` `rEnemyDtBase` 全部 26 属性与 13 尾块 |
| 21 | `gu-dttune-rage-exhaust-all.tsv` | Track 5 | `138` | 54 | `72,067` | `99d999ea53072963` | 全 138 怪怒气（含 17 档二名倍率）/疲劳/耐力/捕获跛行/陷阱闪光/骑乘拘束 |
| 22 | `gu-dttune-status-all.tsv` | Track 5 | `1,104` | 30 | `113,021` | `a9e46c37c43ca09d` | 全 138 怪 × 8 异常初值/衰减/持续/增量/上限/毒爆伤害 + `mhgu.db` 比对 |
| 23 | `gu-hyper-and-actiontune-all.tsv` | Track 5 | `156` | 39 | `99,872` | `153d9a714c6d5d5a` | 全 `88` 份 `dou_mou_ka`（44 怪 HR/G 狞猛倍率）+ `68` 份 `action_tune` |
| 24 | `gu-psl-vfx-events-all.tsv` | Track 6 | `16,634` | 31 | `3,717,911` | `305bcac90e5b5d98` | 94 大怪动作逐帧 VFX 触发跨度、通道、`pelListType(3/4)` 与 PEL 联结 |
| 25 | `gu-pel-efl-catalog-all.tsv` | Track 6 | `7,975` | 34 | `3,387,296` | `6b2b2d36af158f95` | 94 大怪 `PEL -> EFL` 资产目录、挂骨、偏移/缩放/染色与反向引用计数 |
| 26 | `gu-shell-ballistics-all.tsv` | Track 6 | `2,740` | 46 | `1,542,207` | `d70b6388fcae2e0e` | 94 大怪 `302` `rShell` / `2,740` 弹壳类/原型、弹道参数与 `EF/SND/HDS/HTS/BDD` 联结 |
| 27 | `gu-emc-ai-summary-all.tsv` | Track 7 | `94` | 31 | `59,009` | `121c527776ffbf4e` | 94 大怪 EMC 分段/动作集合/条件门控/权重与 `op 0x6e` 连招摘要 |
| 28 | `gu-deviant-vs-base-ai-diff.tsv` | Track 7 | `18` | 25 | `11,307` | `33c366c0b3467e2b` | 全 18 二名 vs 原种 AI 动作、权重、连招边与 `op 0x92/0x98` 分流差异 |
| 29 | `gu-ecology-routing-all.tsv` | Track 7 | `406` | 19 | `245,533` | `f44dec436d2b0581` | 94 大怪 × 地图换区连通图、捕食区、巡逻航点（`1,183` 个）与归巢睡眠区 |
| 30 | `gu-quest-monster-scaling-all.tsv` | Track 8 | `2,672` | 76 | `870,508` | `1344aa14c5b7a709` | 全 1,857 任务 × Boss 槽 8 列难度倍率、体型金冠、出生点与 18 二名 EX 曲线 |
| 31 | `gu-hagi-carves-all.tsv` | Track 8 | `1,206` | 26 | `251,053` | `099a1e6ed042d066` | 94 大怪 × `s0..s4` 本体/断尾/掉落/落泪/背采表（`755/755` = 100% `mhgu.db` 双射） |
| 32 | `gu-mrl-ctc-cambody-all.tsv` | Track 8 | `2,067` | 37 | `405,609` | `81c46279c75c1c1a` | 94 大怪 `3,121` MRL（4 种着色器哈希与怒态发光层）、`CTC`/`SBC` 与 `cam_body_data` |
| 33 | `gu-mod-skeleton-all.tsv` | Track 9 | `3,711` | 11 | `229,523` | `9bc7f639898c9405` | 94 大怪完整 3D 骨架父子链、`fn_id`、静息世界坐标与骨长 |
| 34 | `gu-lmt-root-kinematics-all.tsv` | Track 9 | `11,431` | 22 | `1,189,166` | `097e2321da8b7f49` | 94 大怪全动作根位移/路径长/峰速/腾空高度/无万向锁偏航角与角速率 |

### 3.1 跨表主键与口径约定（自动化消费必读 `[C]`）
1. **怪物主键列名映射**（全 32 表值域统一为规范 `emNNN_VV` / `emsNNN_VV`，无格式偏差）：
   - `em`（25 张表：Wave 1、Track 1–5、Track 8 `hagi`/`mrl`、Track 9；注：`gu-break-capture-rewards-all.tsv` 首列为 `rank_slot`，`em` 在第 2 列）；
   - `monster`（Track 6 三张：`gu-psl-vfx-events-all.tsv`、`gu-pel-efl-catalog-all.tsv`、`gu-shell-ballistics-all.tsv`）；
   - `em_code`（Track 7 `gu-emc-ai-summary-all.tsv`、`gu-ecology-routing-all.tsv`）与 `dev_code`（`gu-deviant-vs-base-ai-diff.tsv`）；
   - `em_arc`（Track 8 `gu-quest-monster-scaling-all.tsv`，该表 `monster_id` 列为数字 ID）。
2. **`gu-kb-summary-all137.json` 覆盖口径**：实含全部 **`94` 只大型怪**（0 只小型怪），沿用 `all137` 文件名以保持 `gu-parts-meat-parity-gate.mjs` 下游路径稳定。
3. **`dttune` Layer 1 计数口径（`69` vs `67`）**：`gu-dttune-rage-exhaust-all.tsv`（`has_meat1=1`）统计 `buf[0x12]===0` 二进制头存在（`69/94` 大怪）；`gu-dttune-meat-layers-all.tsv` 仅输出含非全-100 有效覆写行（`67/94` 大怪，差出的 `em022_00`、`em088_00` 的 80 B L1 全为 `0x64`）。
4. **LMT 与 PSL 跨表联合键**：`gu-lmt-events-summary-all.tsv` 与 `gu-lmt-root-kinematics-all.tsv` 需通过 `(em, bank, mot_id/mot_idx)` 联结（`bank` 取自 `lmt_name` 尾段，含 48 份 `*_option` + 6 份骸龙双臂 `em084_00_{l,r}_{0,2,3}`，总计 `11,431/11,431` 零帧差对齐）；`gu-lmt-events-summary-all.tsv` 与 `gu-psl-vfx-events-all.tsv` 亦已对齐至 `0` 处非 LMT-slot2 偏差（骸龙双臂按 `psl_path` 叶名区分）。

---

## 4. 高频致命避坑与反盲区速查卡（已沉淀入工具代码 `[C]`）

1. **禁止依赖旧 `gu-params-all.tsv` 与 `mhgu.db` 单源数值**：旧表全表 136 怪部位耐久错位 `+4 B`；`mhgu.db` 存在 **`14/93` 处 `base_hp` 漂移**（含紫毒姬 5000 vs 4900、矛碎 4500 vs 5500、荒钩爪 5800 vs 6000、白疾风 4800 vs 5000）与 `11/728` 处异常阈值漂移；`em_nando_tbl` 攻击倍率在 **B 列 (`+0x04`, `0xc0534`)** 而非旧推测的 D 列（D 列为部位耐久/硬直，H 列为异常耐性）。
2. **`dttune` 肉质切层与冰雷列序真语义**：
   - 肉质行 10 字节列序固定为 `[cut, impact, shot, fire, water, ice, thunder, dragon, ko, col9]`（**byte 5 = 冰、byte 6 = 雷**，`rise-to-gu.mjs` 编码器已修并用 10 列互异值锁死回归）；
   - `file[0x12] === 0` 必读满 80 B（8 行）`L1`，不可在零物理占位行（如 `em080_04 L1[2..5]`）或 `cut>200`（如 `em087_00 L1[7]=250`）提前截断；
   - **青电主 `em081_04` 的 `L0` 是中阶绿电而非无电常态**（无电切 `L1[3/4/5]`、蓝电超载切 `L1[0/1/2]`）；鏖魔 `em007_04` `L1[2]` 是阶段 1 愤怒头而非背；天眼 `em082_04` 全 8 行跨行双轨复用；荒钩爪 `em032_04` `row3/7` 是前爪尖而非背。
3. **5 大二名自定义断落锁 (`vt[141]`) 与硬直血量锁 (`vt[178]`)**：
   - **紫毒姬 `em001_04` & 黑炎王 `em002_04`**（`0xd0bd4c`）：必须先破尾 `slot 7 × 2` 才开始累计断尾斩击池，且破任一翼（`[cac0+32]||[cac0+33]`）解除空中闪光免疫；
   - **鏖魔 `em007_04`**（`0xd3a638`）：左畸形角先破 + 狂暴走双锁右角二破，掉独立可剥取 `em007_04_head.mod`（PCA `0.008 cm`），全游唯一半边断尾；
   - **宝缠 `em045_04`**：二名中另一只拥有独立可剥取头部掉落 `em045_04_head.mod`（PCA `0.002 cm`，**纯打击 `attr0=0x00` 限定**）；
   - **银峰 `em083_04`**（`vt[178] = 0x10558b4`）：王冠二破硬锁在 `HP < 50%`。
4. **判定盒、音效、特效与模型四大跨格式红线**：
   - `HTS` `condFlags` 高 16 位 `0x08480000` 是弹壳默认位而非破部条件，仅低 16 位有效（全游仅 **鏖魔 `em007_04`** 7 组与 **金雷公 `em057_04`** 8 组使用 `cond=0x2`）；
   - `MSS\0` 动作编号用十进制 `bank * 1000 + slot`（不是 `*256`），92/94 大怪全部动作整数帧音效在 `MSS\0`；
   - 动作 `PSL` 消费 `PEL` Section 1（计数必滤 `flags&2` 与 `channelMask`），弹壳 `*_efNNN` 固定消费 **`PEL` Section 2**（`0x4a1ef4: mov r2, #2`）；
   - `.mod` 必滤 `drawFlag` 阴影代理（`0xe4c0`/`0x0000`）与 `MRL shaderHash 0xd3b1d18e`（`m50_angry` 怒纹覆层）；跨变种骨架绑定**必按 `fn_id` 对齐**，严禁对大雪主 `em061_04`（12/29 骨左右互换）或岩穿 `em066_04`（31/32 骨倒序）直接复用原种 `bone_idx`！

---

## 5. 全 18 只二名怪核心机制跨轨速查总表（`[C]` 全部从 KB 原表程序化对账）

| 二名 | `base_hp` (`db`) | 特殊 `vt[141]` / `vt[178]` | 独立副 `.mod` 掉落 | `HTS` 非断尾耦合 | `EMC` 分流与 `op98` | EX 任务 (`quest_id`) 实血 (`HP×`) / 攻击倍率 |
|---|---:|---|---|---|---|---|
| `em001_04` 紫毒姬 | `5000` (`4900`*) | `vt[141]` 先破尾后断尾 | `em001_04_tail` | — | 共享 `op92(11)` | `q0040416`: **`21,250`** (`4.25×`) / **`14.0×`** |
| `em002_04` 黑炎王 | `5300` (`5300`) | `vt[141]` 先破尾后断尾 | `em002_04_tail` | — | 共享 `op92(14)` | `q0040916`: **`17,225`** (`3.25×`) / **`18.5×`** |
| `em007_04` 鏖魔 | `5800` (`5800`) | `vt[141]` 狂暴走锁二破 | `em007_04_tail`, **`em007_04_head`** (`any/300`) | **`0x2`(7g), `0x8000`(2g\*)** | 共享 `op92(6)+op98(15)` | `q0041816`: **`22,040`** (`3.80×`) / **`14.0×`** |
| `em018_04` 独眼 | `5000` (`5000`) | — | `em018_04_tail` | — | 共享 `op92(1)+op98(4,10)` | `q0040816`: **`23,750`** (`4.75×`) / **`18.5×`** |
| `em019_04` 矛碎 | `4500` (`5500`*) | — | — | **`0x1000`(7g)** | 共享 `op92(9)+op98(6,10)` | `q0040316`: **`20,250`** (`4.50×`) / **`14.0×`** |
| `em020_04` 铠裂 | `4500` (`4500`) | `vt[178]` 磨刀锁壳 | — | **`0x2000`(11g), `0x4000`(11g)** | 共享 `op92(5)` | `q0041416`: **`20,250`** (`4.50×`) / **`14.0×`** |
| `em032_04` 荒钩爪 | `5800` (`6000`*) | — | `em032_04_tail` | — | 共享 `op92(3)+op98(10)` + `op85` | `q0041116`: **`26,100`** (`4.50×`) / **`14.0×`** |
| `em037_04` 白疾风 | `4800` (`5000`*) | — | `em037_04_tail` | — | 共享 `op92(27)+op98(6)` | `q0040616`: **`15,600`** (`3.25×`) / **`12.8×`** |
| `em045_04` 宝缠 | `5500` (`5500`) | — | `em045_04_tail`, **`em045_04_head`** (`impact/400`) | — | 共享 `op92(2)` | `q0040716`: **`24,750`** (`4.50×`) / **`15.0×`** |
| `em057_04` 金雷公 | `5800` (`5800`) | — | `em057_04_tail` | **`0x2`(8g)** | 共享 `op92(10)+op98(5,9)` | `q0041016`: **`24,650`** (`4.25×`) / **`12.8×`** |
| `em060_04` 红盔 | `4500` (`4500`) | — | — | — | 共享 `op92(4)+op98(12,15)` | `q0040116`: **`20,250`** (`4.50×`) / **`14.0×`** |
| `em061_04` 大雪主 | `4500` (`4500`) | 无 `L1` / 无 `0xbabb8` | — | — | 共享 `op92(17)+op98(12)` | `q0040216`: **`24,750`** (`5.50×`) / **`17.0×`** |
| `em066_04` 岩穿 | `4700` (`4700`) | — | — | — | 共享 `op92(16)+op98(3,8,10)` | `q0040516`: **`22,325`** (`4.75×`) / **`17.0×`** |
| `em079_04` 胧隐 | `4800` (`4800`) | 无 `L1` / 无 `0xbabb8` | — | — | **独立 EMC** + `op92(28)+op98(12)` | `q0041316`: **`22,080`** (`4.60×`) / **`16.5×`** |
| `em080_04` 烬灭刃 | `5100` (`5100`) | `vt[141]` 爆破喉锁 | `em080_04_tail` | — | **独立 EMC** + `op92(8)+op98(4)` | `q0041216`: **`17,850`** (`3.50×`) / **`16.0×`** |
| `em081_04` 青电主 | `5800` (`5800`) | `L0`=绿电（非无电） | `em081_04_tail` | — | **独立 EMC** + `op92(7)+op98(12,15)` | `q0041616`: **`21,750`** (`3.75×`) / **`17.0×`** |
| `em082_04` 天眼 | `5200` (`5200`) | `vt[140]` 覆泡解锁断尾 | `em082_04_tail` | — | **独立 EMC** + `sec[19]` + `op92(30)+op98(12)` | `q0041516`: **`23,400`** (`4.50×`) / **`14.0×`** |
| `em083_04` 银峰 | `6800` (`6800`) | `vt[141]` + **`vt[178]` `HP<50%` 锁二破** | — | `0x4000(2g), 0x8000(2g)` | 共享 `op92(6)` | `q0041716`: **`27,200`** (`4.00×`) / **`14.0×`** |

> 注：带 `*` 者为 `mhgu.db` `base_hp` 与零售 `dttune+0x38` 实测不一致；`HTS` 非断尾耦合列按 ARC 内 `own ∪ base` 去重组数统计（如 `em007_04` `0x8000(2g*)` 为自有 `g18` 与基础表 `g8, g18` 并集，详见 `TRACK-2` §4）。表中全部 EX 实血、倍率、副 `.mod`、`HTS` 与 `EMC` 均直接取自 `gu-quest-monster-scaling-all.tsv`、`gu-dropped-mod-pca-match-all.tsv`、`gu-hitsize-cond-all.tsv` 与 `gu-deviant-vs-base-ai-diff.tsv`（经双轨金鱼独立对照原始 `q0040116..q0041816.arc` 18/18 逐字节验证 `[C]`）。

---

## 6. Wave 4–6 扩展域与残余 `[U]` 全闭合（Tracks 10–12, 14–15, 21 `[C]`）

Wave 4–6 合计新增 **6 套 MIT 洁净室提取工具**（均复用共享 `lib/xfs.mjs`、支持多态 `MHGU_ROMFS`、零硬编码宿主机路径、全量 `--selftest` 与隔离 `import()` `EXIT=0`）与 **14 份知识库真值表**（按波次输出至 `<KB_OUT_DIR>/gu-binary-kb-wave4/`、`gu-binary-kb-wave5/` 与 `gu-binary-kb-wave6/`，合计 **`13,465,156 B` / `28,670` 数据行**，合并 Wave 1–3 总计 **`48` 文件 / `40,215,332 B` (`38.35 MiB`) / `219,100` 数据行**，全表零 BOM/坏列/`-0.0`/假名），全部已通过 **独立 1× 零锚定金鱼 R2/R3 终审 `PASS`（`0 Blocker / 0 Major`）**（完整交接见 `MHRS/docs/analysis/HANDOFF-20261206-wave4-expansion-and-trainer-hardening.md`、`MHRS/docs/analysis/HANDOFF-20261207-wave5-u-closure-and-map-registry.md` 与 `MHRS/docs/analysis/HANDOFF-20261207-wave6-76slot-gimmicks-census-and-gu-equip-kb.md`）：

| 轨道 | 工具脚本（相对 `MHGU/tools/mhgu/`） | `--selftest` | 产出知识库表（`<KB_OUT_DIR>/gu-binary-kb-wave{4,5,6}/`） | 规模（行×列 / 字节） | 零锚定金鱼终审 |
|---|---|---|---|---|---|
| Track 10 | [build-player-combat-kb.mjs](../../tools/mhgu/build-player-combat-kb.mjs) (`96c96b30831b250e`) | `7/7 PASS` | `gu-player-weapons-combat-all.tsv` (`598a9f1f0ed42394`)<br>`gu-player-reactions-and-arts-all.tsv` (`f0d651d968854e2a`) | `4,445×30` (`1,295,421 B`)<br>`583×23` (`239,227 B`) | R2 **`0B / 0M PASS`**（15 武器 + `com.arc`/`wbc.arc`、79 受击反应、191 狩技、66 猫饭） |
| Track 11 | [build-stage-geometry-kb.mjs](../../tools/mhgu/build-stage-geometry-kb.mjs) (`9b704dd8227c7ed7`) | `62/62 PASS` | `gu-stage-sbc-geometry-all.tsv` (`24e67df1bc1067d6`)<br>`gu-stage-sdl-layout-all.tsv` (`5faa62552091dfc1`) | `991×43` (`341,381 B`)<br>`311×47` (`167,162 B`) | R2 **`0B / 0M PASS`**（全 32 狩猎地图 `991/991` SBC 往返与 `620,439` 面守恒、`0x2e81cc`/`0x2e81f4` ARM32、709 SDL、194 SIS、647 XFS） |
| Track 12 | [build-small-monsters-and-u-closure-kb.mjs](../../tools/mhgu/build-small-monsters-and-u-closure-kb.mjs) (`7806625f935180a6`) | `34/34 PASS` | `gu-small-monsters-all43.tsv` (`83a7724039a3e875`)<br>`gu-open-u-arm32-closure.tsv` (`9f59f780629c35e5`) | `44×50` (`12,449 B`)<br>`141×9` (`36,367 B`) | R2 **`0B / 0M PASS`**（全 `43+1` 小型怪 + 4 攻击异常位 + `uEm080_00` `0x1003370` 全 35 调用点 + `em007_04 reqId=108` + 5 核心二名 `EMC op 0x6f`） |
| Track 14 | [build-remaining-u-arm32-closure-kb.mjs](../../tools/mhgu/build-remaining-u-arm32-closure-kb.mjs) (`0ca768a9d28d02e6`) | `57/57 PASS` | `gu-emc-op6f-all94-classes.tsv` (`eb168561effdec5a`)<br>`gu-remaining-u-arm32-closure.tsv` (`2e3c927aeb4c6409`) | `587` 行 (`80,595 B`)<br>`15` 行 (`17,666 B`) | R2 **`0B / 0M PASS`**（全 `61/61` 类 / `94/94` 大怪 `EMC op 0x6f`、`uEm047_00` 负偏移跳表、`KO=200` `[meat+8]`、`-30/-10` 全五属耐性下降、`blk7C/80/AC`、`action_tune` `68` 份 `2,147` 调用） |
| Track 15 | [build-rshell-pel-monnyan-kb.mjs](../../tools/mhgu/build-rshell-pel-monnyan-kb.mjs) (`0ef70f04b3921e37`) | `84/84 PASS` | `gu-rshell-subclasses-arm32.tsv` (`c6de6285f09bc5a2`)<br>`gu-pel-flags-and-shared-all.tsv` (`feba5d1681709642`)<br>`gu-monnyan-tables-all.tsv` (`9449be6f759f78b4`) | `488` 行 (`500,690 B`)<br>`1,081` 行 (`388,894 B`)<br>`553` 行 (`97,465 B`) | R3 **`0B / 0M PASS`**（全 `488` `rShell` 子类 `2,740/2,740` 行零未映射 + CFG 交集合流、`PEL` 160 B `57` 项 + 全 RomFS `653/653` 往返 + `371` 共享、`MonNyan*` 11 格式 `23/23` 往返） |
| Track 21 | [build-equipment-skills-quests-kb.mjs](../../tools/mhgu/build-equipment-skills-quests-kb.mjs) (`6d04858b43a6c7a2`) | `109/109 PASS` | `gu-weapons-all14-and-recipes.tsv` (`8baceac7f5964123`)<br>`gu-armors-deviants-skills-decos.tsv` (`a393333db2084e15`)<br>`gu-quests-playable-lines-all.tsv` (`8dcd95f4fc72475e`) | `10,925` 行 (`4,102,660 B`)<br>`6,657` 行 (`4,157,200 B`)<br>`1,849` 行 (`2,026,437 B`) | R2 **`0B / 0M PASS`**（全 14 类武器与配方、18 套二名防具/36 二名魂/技能/`242/242` 原生 ROMFS `itemData.itm +0x05` 珠子稀有度、全 `1,849` 可玩任务线 + `4,610` `.rem` 报酬表；SQLite 与 JSON-dir `3/3` 逐字节一致） |

---

## 7. 显式登记的剩余边界（诚实留白，不作猜测）

> 注：Wave 1–3 与 Wave 4 登记的怪物战斗、调优、脚本、`EMC op 0x6f`（全 `61/61` 类 / `94/94` 大怪）、`rShell` 全 `488` 子类、`PEL` 160 B 与 `371` 共享引用、`MonNyan*` 11 格式 `23` 文件、`KO=200` (`[meat+8]`)、全五属耐性下降（`-30.0f/-10.0f`）、`blk7C/80/AC`、`action_tune`（`68` 份），以及 Wave 6 全 14 类武器/防具/18 套二名装备与 36 二名魂/装饰珠/`1,849` 任务线与 `4,610` `.rem` 报酬表（Track 21）均已升级为 `[C]`/`[B]` 并通过独立零锚定金鱼 R2/R3 终审。

1. **静态分析固有 `[B]` 边界（已精确锚定，非盲区）**：
   - `EMC op 0x6f` 中 `173 / 587` 行（`vcalls` / 运行时子分支参数）与 `rShell` 活跃子类中 `19 / 228` 类（`362 / 2,740` 行，运行时条件分支或寄存器变址加载动态 FUP 下标）均诚实标为 `[B]`；
   - `PEL` 160 B `16 / 57` 次要保留/粒子内部字段与 `371` 条跨归档共享 PEL 引用均诚实标为 `[B]`。
2. **下一阶段对称扩展域（Wave 7–8 推进中）**：对称构建 MHRS 零售全量怪物/场景二进制真值库（`<RS_KB_OUT_DIR>/rs-binary-kb/`）及 5 只缺失二名怪（`em080_04`/`em018_04`/`em066_04`/`em045_04`/`em083_04`）GU→RS 自动转换规格套件（Track 25），同步推进 RS 独立任务/装备注入注册表（Tracks 22, 26）与 13 只存量二名怪全门禁升级（Tracks 23–24）。
