# MHGU 工具链导航（Tools Directory）

本目录收录 MHGU v1.4.0 的补丁构建、存档迁移、游戏二进制与 RomFS 资产解析、怪物招式追踪、Wiki 生成以及仓库质量门禁脚本。

> **输入与路径说明**：本仓库不随附游戏镜像、RomFS 提取目录或玩家存档。多数解析脚本可通过环境变量 `FLAT`（覆盖 `main.140.flat.bin` 路径）、`MHGU_DB`（覆盖 `docs/data/mhgu.db` 路径）与 `MHGU_ROMFS` 指定本地路径；详细私有依赖清单见 [docs/PRIVATE-DATA.md](../docs/PRIVATE-DATA.md)。下表均明确标注 **无镜像可跑** vs **需自备镜像/RomFS/数据库**。

### 无镜像一键自测清单（纯克隆直接可跑）

```bash
# 1. 权威代码覆盖率双口径复算（读仓库内已跟踪表）
node tools/mhgu/coverage/canonical-metric.mjs          # 58.0% 指令（项目原始口径）
node tools/mhgu/coverage/independent-coverage.mjs      # 66.2% 指令 / 53.5% 函数（独立口径）

# 2. V9 存档迁移与 Wave 1–13 洁净室工具离线自测（零镜像依赖）
node tools/migrate-save-v7.mjs --selftest
node tools/mhgu/mod-diff.mjs --selftest                # 39/39 断言（含 pchtxt/IPS/ARC/LMT/HTS/PMA/FUP/PSL/GUI/MSS/CTC/SBC/NRO0）
node tools/mhgu/arm32-static-index.selftest.mjs        # 6/6 断言（Wave 12）
node tools/mhgu/rise-to-gu.selftest.mjs                # 9/9 合成双向测试（Wave 13）
node tools/mhgu/nro.selftest.mjs                       # Track 1 22/22 合成测试（含私有输入时 25/25，Wave 13）
node tools/audit/verify-engine-symbols.mjs --selftest  # 15/15 正负对照（Wave 13）
node tools/mhgu/player-combat.selftest.mjs             # 合成通过，缺 RomFS 时自动跳过实档项
node tools/mhgu/gui-mss.selftest.mjs                   # 同上
node tools/mhgu/ctc-sbc.selftest.mjs                   # 同上
```

---

## 一、补丁、存档迁移与发布脚本（根目录 `tools/`）

| 脚本 | 镜像 / 私有依赖 | 用途 | 常用调用方式 |
|---|---|---|---|
| [migrate-save.html](migrate-save.html) | **无镜像 / 零 Node.js**（仅需玩家自备 `system`/`.hnt` 备份） | **单文件零依赖浏览器一键存档迁移页**（支持原版 `2300` → V9 `3000`、旧 V7/V8 `2992` → V9 `3000`、混合多槽 `per-slot` 与安全回退 V9/V7 → 原版 `2300`；内置 15–24 组预设丢弃确认、防二次迁移拦截与全量回读校验，直接下载 `system`） | 浏览器直接双击打开 `tools/migrate-save.html` |
| [migrate-save-v7.mjs](migrate-save-v7.mjs) | **无镜像**（`--selftest` 零依赖；迁移仅需自备存档） | 命令行无损迁移工具（默认 `legacy 2300 -> v9 3000`；支持 `--from=legacy\|v7\|v9`、`--to=v9\|v7\|legacy`、`--slot-from`、`--accept-preset-loss`、`--force` 自动 `.bak` 备份、`--inspect` 与 `--selftest`） | `node tools/migrate-save-v7.mjs <system或.hnt> --out <输出路径> [--from=legacy\|v7\|v9] [--to=v9\|v7\|legacy] [--accept-preset-loss]` |
| [build-v9-patch.mjs](build-v9-patch.mjs) | **需自备 `main.140.flat.bin`**（`--flat` / `FLAT` / `MHGU_IMAGE`） | V9 3000 槽（整 30 页）道具箱补丁生成器：逐条校验原版机器码，默认同时产出 210 词完整版 `patch/1.4.0.pchtxt` 与 170 词核心稳定版 `patch/1.4.0-core-170w.pchtxt`（全版本 Eden/Yuzu/Suyu 纯指令格式，含全扩 `A/B/C/D`、23 处任务报酬快照、排序守卫+数量钳位与 14 组个人组合 UI 闭环） | `node tools/build-v9-patch.mjs [--core-170] [--out <输出路径>] [--flat <镜像路径>]` |
| [verify-v9-patch.mjs](verify-v9-patch.mjs) | **需自备 `main.140.flat.bin`**（原版存档样本可选） | V9 ARM32 离线指令执行仿真器与 11 项门禁校验（含 Eden 严格 `.pchtxt` 解析门禁、`0x198F04..0x19B360` / `0x3DF1B8..0x3DF378` / `0x667DC0..0x667FB0` / `0x5530B8` 6 向 / `0x72874C` / `0x3E9500` / `0x72884C` + 5 处 Mode 0/1 内联循环与解码负测；缺私有 `system_CLEAN` 或传 `--no-sample` 时输出 `10/11 passed, 1 skipped`） | `node tools/verify-v9-patch.mjs [--pchtxt <路径>] [--core-170] [--flat <镜像路径>] [--sample <原版system>\|--no-sample]` |
| [box-slot-tool.mjs](box-slot-tool.mjs) | **无镜像**（需自备 `.hnt` 存档） | 按 19-bit LSB-first 位流读写 `.hnt` 猎人块的道具箱（`0x278`，2,992 槽）或道具袋（`+10175`，32 槽） | `node tools/box-slot-tool.mjs read <save.hnt> [start] [end] [--pouch]` |
| [build-v7.mjs](build-v7.mjs) | **需自备 `main.140.flat.bin`** | 早期 V7 道具箱补丁生成器（历史归档） | `node tools/build-v7.mjs` |
| [build-v7-final.mjs](build-v7-final.mjs) | **需自备 `main.140.flat.bin`** | 补丁站点与旧 V8 辅助表扩容实验生成脚本（历史归档） | `node tools/build-v7-final.mjs` |
| [dump-shift.mjs](dump-shift.mjs) | **需自备 `main.140.flat.bin`** | 转储与核对补丁偏移搬迁表 | `node tools/dump-shift.mjs` |
| [release/package-release.mjs](release/package-release.mjs) | **无镜像** | 打包补丁与网页存档编辑器压缩包（`dist/mhgu-save-editor.zip`、`dist/mhgu-item-box-v9.zip`），输出 SHA-256 并自动执行隔离解包冒烟自检（含 `migrate-save-v7.mjs --selftest` 与 `editor/test/core-safety.mjs`） | `node tools/release/package-release.mjs [--out dist]` |

---

## 二、核心二进制与资产解析工具链（`tools/mhgu/`）

更多管线产出对照与历史排坑记录请参阅 [tools/mhgu/README.md](mhgu/README.md)。

### 1. ARM32 镜像、插件 ABI 与函数结构分析

| 脚本 | 镜像 / 私有依赖 | 用途 |
|---|---|---|
| [arm32-static-index.mjs](mhgu/arm32-static-index.mjs) | **无镜像可跑**（库接收任意 ARM32 缓冲；配套 [arm32-static-index.selftest.mjs](mhgu/arm32-static-index.selftest.mjs) `6/6 PASS`） | **Wave 12 洁净室 MIT 静态索引原语库**（0 零售字节/地址/游戏标识符）：精确 Clopper-Pearson 95% 置信下界（`clopperPearson95Lower`）、`-fPIC` GOT/字面量/回调指针/尾跳扫描（`scanArm32PicRefs`）、ARM32 间接跳转表解码（`decodeArm32JumpTables`）与符号属性注册提取（`extractPropertyRegistrations`） |
| [nro.mjs](mhgu/nro.mjs) | `inspect` **无镜像可跑**（自备 `.nro`）；`hook-check`/`vtable-check` **需 `main.140.flat.bin`**；[nro.selftest.mjs](mhgu/nro.selftest.mjs) Track 1 **`22/22 PASS` 无镜像**（含私有输入 `25/25`） | **Wave 13 洁净室 MIT `NRO0`/`MOD0` 解析与 ARM32 挂钩安全审计工具**：fail-closed 解析 `NRO0`/`MOD0`/ELF32 `PT_DYNAMIC`（`DT_HASH`/`DT_GNU_HASH`、导入/导出白名单、重定位越界拦截）及 4B `bx lr` / 尾跳桩 / 虚表槽安全检测（`inspect <file.nro>`、`hook-check <flat.bin> <vaddr...>`、`vtable-check <flat.bin> <vtable> <off>`；已接入 `mod-diff.mjs`；规范见 [nro.md](../docs/reference/formats/nro.md)） |
| [nso-flat.mjs](mhgu/nso-flat.mjs) | **需自备 ExeFS `main`** | 将 ExeFS `main`（NSO0）解压并前置 `0x100` 字节头，生成 `main.140.flat.bin`（`flat_off = vaddr + 0x100`） |
| [arm32.mjs](mhgu/arm32.mjs) | **需自备 `main.140.flat.bin`**（支持 `FLAT` 环境变量） | 最小化 ARM32（ARMv7-A）共享反汇编库：`disasm(vaddr, count)`、`findCallsTo`、`rd32`/`rd16`/`rdb`（注意第二参数为指令条数） |
| [fn-body.mjs](mhgu/fn-body.mjs) | **需自备 `main.140.flat.bin`** | 基于 CFG 遍历校验函数边界，内置 `--check` 门禁防止无栈帧叶函数归属漂移 |
| [fn-cluster.mjs](mhgu/fn-cluster.mjs) | **需自备 `main.140.flat.bin`** | 按 `movw #imm` 立即数站点聚类至所属函数 |
| [func-inventory5.mjs](mhgu/func-inventory5.mjs) | **需自备 `main.140.flat.bin`** | 扫描函数边界、指令数、调用关系与 PC 相对字符串交叉引用 |
| [reader-fields.mjs](mhgu/reader-fields.mjs) / [member-reader-trace.mjs](mhgu/member-reader-trace.mjs) | **需自备 `main.140.flat.bin`** | 追踪存档序列化成员读取器（reader）访问的对象字段序列 |

### 2. RomFS 容器、格式解码与跨引擎镜像

| 脚本 | 镜像 / 私有依赖 | 对应格式 / 资产 | 主要 CLI 用法 |
|---|---|---|---|
| [arc.mjs](mhgu/arc.mjs) | 需自备 `.arc` / RomFS | `.arc` 容器（`ARC\0` v0x11）解包与保序重打包 | `list <file.arc>`、`extract <file.arc> <outdir> [regex]`（写出 `_arc_order.json`）、`pack <indir> <out.arc>`（保序或 `TEX->MRL->MOD` 阶段序）、`roundtrip-check <file.arc>`、`find <romfsDir> <regex>` |
| [lmt.mjs](mhgu/lmt.mjs) | 需自备 `.lmt` / `.arc` | `.lmt` 动作关键帧与 `+0x34` 四通道帧事件（v0x43） | `info <file>`、`dump <file> <motionIndex>`、`events <file> [motionIndex\|--all]`（详见 [玩家武器与 LMT 事件规格](../docs/reference/PLAYER-WEAPONS-AND-LMT-EVENTS-20261128.md)） |
| [mod-diff.mjs](mhgu/mod-diff.mjs) | **`--selftest` `39/39` 无镜像可跑**；`patch` 缺镜像自动降级；`arc`/`mod` 需自备模组或 RomFS | `.pchtxt` / IPS / IPS32 代码补丁、`.nro` 插件与 `.arc`（内嵌 `LMT`/`HDP`/`HTS`/`PMA`/`FUP`/`PSL`/`GUI`/`MSS`/`CTC`/`SBC`）语义对比审计 | `patch <file>`、`arc <base.arc> <mod.arc>`、`mod <modRoot> --romfs <romfsDir> [--json]`、`--selftest`（含实档回归 [arc-lmt-moddiff.selftest.mjs](mhgu/arc-lmt-moddiff.selftest.mjs) `10/10`，该自测需本地 RomFS） |
| [player-combat.mjs](mhgu/player-combat.mjs) | **自测合成无镜像可跑**（缺 RomFS 自动跳过实档项）；解析需自备文件 | 玩家战斗资产读写库：碰撞体几何 `HTS\0`、多段判定时间表 `PMA`、武器参数表 `FUP\0`（字节级精确往返）与动作特效时间线 `PSL\0` | `hts\|pma\|fup\|psl <file>`（配套回归 [player-combat.selftest.mjs](mhgu/player-combat.selftest.mjs)：无 RomFS `9/9`、含 RomFS `10/10`） |
| [gui-mss.mjs](mhgu/gui-mss.mjs) | **自测合成无镜像可跑**（缺 RomFS 自动跳过实档项）；解析需自备文件 | UI 布局 `rGUI` (`GUI\0`) 与动作音效序列 `rFestaSoundSequence` (`MSS\0`) 字节级无损读写与语义差分 | `gui <file> [--json]`、`mss <file> [--json]`（配套回归 [gui-mss.selftest.mjs](mhgu/gui-mss.selftest.mjs) `10/10`） |
| [ctc-sbc.mjs](mhgu/ctc-sbc.mjs) | **自测合成无镜像可跑**（缺 RomFS 自动跳过实档项）；解析需自备文件 | 布料物理链 `rCnsTinyChain` (`CTC\0` v0x16) 与舞台碰撞网格 `rCollision` (`SBC\xff` + `BVHC` + `grco`) 字节级无损读写、差分及 Wave 13 多组从零构网（`buildSbcFromGroups`/`buildSbcFromMesh`/`computeSbcEdgeFlags`） | `inspect\|verify-roundtrip <file>`、`diff <baseFile> <modFile> [--json]`（配套回归 [ctc-sbc.selftest.mjs](mhgu/ctc-sbc.selftest.mjs) `10/10`） |
| [rise-to-gu.mjs](mhgu/rise-to-gu.mjs) | **自测 `9/9` 无镜像可跑**（支持可选 `--real-mcol`）；转换需自备 `.mcol.13020`/`.sbc`/`.arc` | **Wave 13 Rise ↔ GU 双向碰撞与战斗数据镜像**（MIT 洁净室，鸣谢 Aboliax `The Unlicense`；独立仓 [Twelve-eight/rise-to-gu](https://github.com/Twelve-eight/rise-to-gu)；研究文档 [CROSS-ENGINE-SYMMETRY-MTF-RE-20261129.md](../docs/formats/CROSS-ENGINE-SYMMETRY-MTF-RE-20261129.md)） | `mcol-info <file>`、`mcol2sbc <in.mcol.13020> --out-dir <dir>`、`sbc2mcol-lite <in.sbc> <out.mcol.13020>`、`roundtrip-bench <file.sbc\|map.arc>`、`bdd-info`/`hde-info`、`credits`（配套回归 [rise-to-gu.selftest.mjs](mhgu/rise-to-gu.selftest.mjs) `9/9`） |
| [mod.mjs](mhgu/mod.mjs) | 需自备 `.mod` | `.mod` 三维模型（v212） | `info <file>`、`obj <file> <out.obj> [--lod=1]` |
| [mrl.mjs](mhgu/mrl.mjs) | 需自备 `.mrl` | `.mrl` 材质库（v34） | 解析材质列表、着色器哈希与贴图槽位 |
| [gmd.mjs](mhgu/gmd.mjs) | 需自备 `.gmd` | `.gmd` 多语言文本容器 | `list <file.gmd>`、`json <file.gmd> <out.json>`、`batch <dir> <outDir>` |
| [hitdata.mjs](mhgu/hitdata.mjs) | 需自备 `wNN.arc` / `hitdata` | 玩家攻击判定 `pl_weNN_hitdata` | `list <wNN.arc>`、`dump <file>`、`json`（提取全武器动作值） |
| [dtbase.mjs](mhgu/dtbase.mjs) / [dttune.mjs](mhgu/dttune.mjs) | 需自备 RomFS | 怪物基础表 `DTB\0` 与调优表 `DTT\0` | 解码基础属性、肉质表、异常耐性与 HP |
| [dttune-all.mjs](mhgu/dttune-all.mjs) | 需自备 RomFS | 全怪物 `*_dttune` 批处理与校验 | `--expected-stems <manifest.json>`、`--one em011_00`、`--no-write` |
| [emc.mjs](mhgu/emc.mjs) | 需自备 `cmdtbl` / RomFS | 怪物 AI 指令表 `EMC\0` | 解析 21 段脚本结构与条件/动作节点 |
| [rem.mjs](mhgu/rem.mjs) | 需自备 `rem`/`hagi` | 任务报酬 `rem` 与剥取表 `hagi` | `rem <file>` 等解码命令 |
| [sdl.mjs](mhgu/sdl.mjs) | 需自备 `.sdl` | 关卡场景对象 `SDL\0`（v22） | 解析场景对象属性与资源引用 |
| [stqr.mjs](mhgu/stqr.mjs) / [guopus.mjs](mhgu/guopus.mjs) | 需自备音频文件（`guopus` 另需 `npm i opus-decoder`） | 音频清单 `STQR` 与 NX Opus BGM | `list`/`tsv`/`check`（清单）与 `info`/`packets`/`ogg`/`wav`（音频解码；第三方包说明见 [VENDOR-NOTICE.md](mhgu/VENDOR-NOTICE.md)） |
| [arts.mjs](mhgu/arts.mjs) / [quest-ext.mjs](mhgu/quest-ext.mjs) / [export-dlc-table.mjs](mhgu/export-dlc-table.mjs) / [export-item-table.mjs](mhgu/export-item-table.mjs) | 需自备 `mhgu.db` / RomFS | 狩技、任务扩展、DLC 与道具表导出 | 用于生成或交叉核对 `docs/data/` 派生数据 |

### 3. 代码覆盖率管线（`tools/mhgu/coverage/`）

- **无需镜像直接复算**：
  - `node tools/mhgu/coverage/canonical-metric.mjs` —— 计算项目原始口径（Tier A + Tier B conf=A = `58.0%` 指令）；
  - `node tools/mhgu/coverage/independent-coverage.mjs` —— 独立从 24 张证据表重算 `>=90%` 精度分区（`66.2%` 指令 / `53.5%` 函数）；
  - `node tools/mhgu/coverage/report.mjs` / `check-artifacts.mjs` / `recompute.mjs --out <tmp.csv>`（或加 `--functions docs/data/functions-retile.csv.gz --out <tmp.csv>` 避免覆写已提交的 `tiers-recomputed.csv`） —— 汇总与校验覆盖率表。
- **需要 `main.140.flat.bin` 的上游重建脚本**：`retile.mjs`、`stringxref.mjs`、`fingerprints.mjs`、`vtable-scan.mjs`、`immscan.mjs`、`form-classify.mjs`（完整 18 步管线顺序见 [METER.md](../docs/analysis/code/coverage/METER.md)）。

### 4. 怪物槽位与专用分析（`tools/mhgu/mon/`）

- `size-final.mjs`：核验存档中 137 槽大型/小型怪物体型上下限记录（`0x60CA`）；
- `quest-dispatch.mjs` / `ai-entry4.mjs`：分析任务条件谓词表与怪物动作入口；
- `em-units.py`、`counter-slots.py`、`counter-slots3.py`、`mon-final.py`、`mon-offsets.py`、`mon-classes.py`：提取 137 槽映射、类注册大小与成员偏移。

---

## 三、怪物招式与状态机追踪器（`tools/gu-moves/`）

面向动作解析的一体化工具，联合读取 RomFS 与 ARM32 代码还原怪物每一招的完整数据链：

- **主入口**：`node tools/gu-moves/gu-moves.mjs <emNNN_SS> [outdir] [--host emNNN] [--all-variants] [--quiet]`
- **工作流**：
  1. 解码 `enemy\cmd_tbl\emNNN_SS_cmdtbl` 的 `op14` 叶子节点与 `reset(state, variant)` 可达性；
  2. 定位怪物类与 L1 状态分发器（`movw rX, #0x73e0` + 18 项表）及各状态 L2 变体分发器；
  3. 路径敏感地追踪动作请求（`r1` 播放编号）、攻击行绑定（`kind`/`row`）与弹壳生成；
  4. 关联怪物 `.arc` 内的 `.lmt` 帧数与 `attackdata` 伤害/异常/硬直行，输出 `variants.tsv`、`motions.tsv`、`moves.tsv`、`census.tsv` 与 `facts.json`。
- **辅助与回归脚本**：[annotate-reach.mjs](gu-moves/annotate-reach.mjs)、[annotate-reach-selftest.mjs](gu-moves/annotate-reach-selftest.mjs)、[regress.mjs](gu-moves/regress.mjs)，底层库位于 `tools/gu-moves/lib/`。

---

## 四、质量门禁与自动化审计（`tools/audit/`）

| 脚本 | 镜像 / 私有依赖 | 职责 |
|---|---|---|
| [check.mjs](audit/check.mjs) | Gate 6（`verify-evidence.mjs`）、Gate 13（`fn-body.mjs`）与 Gate 14（`literal-counts-check.mjs`）**需 `main.140.flat.bin`**；Gate 12 缺 `mhgu.db` 自动跳过；其余无镜像可跑 | 仓库 **12+2 道总门禁**（校验 `MANIFEST.tsv`、`ROUND1-ALL.tsv`、TSV 表头、覆盖率计量器、证据/推断重核、独立口径、`canonical-metric`、存档结构公式、数据库外键、`fn-body` 与字面量双读一致性）。注：多代理协作时仅由主会话串行运行 |
| [verify-engine-symbols.mjs](audit/verify-engine-symbols.mjs) | **`--selftest` `15/15` 无镜像可跑**；全表 `435/435` 校验 **需 `main.140.flat.bin`**（外部克隆请设 `FLAT=<路径>`） | **Wave 13 1.4.0 引擎符号总账 fail-closed 校验器**：校验 [docs/data/engine-symbols-140.tsv](../docs/data/engine-symbols-140.tsv) 全部 `435` 条符号的地址对齐、`word0`/`word1` 字节、`bx_lr_stub`、PLT `.rel.plt -> .dynsym` 符号与重载名以及 GOT/虚表锚点（注：脚本只验证二进制锚点，文字说明与 `[C]`/`[B]` 等级为人工标注）；用法：`node tools/audit/verify-engine-symbols.mjs --selftest` 或 `FLAT=<镜像> node tools/audit/verify-engine-symbols.mjs [--tsv <路径>] [--json]` |
| [scan-dispatch.mjs](audit/scan-dispatch.mjs) | **需自备 `main.140.flat.bin`** | 扫描 `.text` 全量 `add pc, rX, rY` 跳转表分发站点（`6,777` 处 / `4,527` 函数） |
| [literal-counts-check.mjs](audit/literal-counts-check.mjs) | **需自备 `main.140.flat.bin`** | 以“指令解码 + 原始字节搜索”双读核对文档引用的常量出现次数 |
| [audit-new-docs.mjs](audit/audit-new-docs.mjs) / [check-citations.mjs](audit/check-citations.mjs) / [doc-scan.mjs](audit/doc-scan.mjs) | **无镜像可跑** | 文档引用、声明与新增章节自动化审计 |
| [manifest.mjs](audit/manifest.mjs) / [summarize.mjs](audit/summarize.mjs) | **无镜像可跑** | 维护 `MANIFEST.tsv` 与汇总 `ROUND1-ALL.tsv` 裁决结果 |

---

## 五、Wiki 生成器与只读 MCP 服务

- **`tools/wiki-gen/`**：基于数据库与提取结果生成部分 `docs/wiki/` 页面的 Python 脚本，包含 `deviant-data.py`、`gen-deviants.py`、`gen-quests-vh.py`、`gen-weakness.py`、`gen-weapon-trees.py`。
- **`tools/mcp/mhgu-re.mjs`**：零外部依赖的只读 stdio MCP 服务（JSON-RPC 2.0），向无 shell 权限的分析代理提供受白名单限制的反汇编、调用/字面量交叉引用、函数起止启发式与有界字节读取（严格屏蔽 `.keys` 等敏感路径）。
