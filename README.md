# MHGU 研究与玩家工具仓库 / MHGU Research & Player Toolkit

面向 **Monster Hunter Generations Ultimate（Nintendo Switch v1.4.0，Build ID `FB08F1D20FD1204FE7070672777F869B`）** 的玩家增强补丁、零命令行网页存档迁移工具、跨平台存档编辑器与 MT Framework / ARM32 洁净室格式分析仓库（涵盖 **Wave 1–13** 全部公开成果与 **V9 30 满页 / 3,000 槽道具箱补丁**），面向模拟器玩家与原生重编译生态（[SUYU-GURecomp](https://github.com/GUReComp/SUYU-GURecomp)）提供透明可复算的技术工具与文档。

### 快速导览 / Quick Start

| 角色 / Audience | 目标入口 / Entry Point | 一句话上手 / How to Start |
|---|---|---|
| **玩家 / Players (V9 30-Page Item Box)** | **[GitHub Releases](https://github.com/Twelve-eight/MHGU/releases)** · [patch/INSTALL.md](patch/INSTALL.md) · [tools/migrate-save.html](tools/migrate-save.html) | **Players**: Download the V9 archive from [Releases](https://github.com/Twelve-eight/MHGU/releases), back up your vanilla `system` save, drop `ItemBoxV9/` (`ItemBoxV9/exefs/1.4.0.pchtxt`, Yuzu-verified 170w core `[C]`; optional 210w full is in `optional-210w-full/1.4.0.pchtxt`; one folder = one `.pchtxt`; remove old V1–V8), double-click `tools/migrate-save.html` (no Node.js / no CLI) to migrate `system`, and run the 10-second in-game check (30 pages + 14 Item Sets; quit without saving if mismatched). <br>**玩家**：前往 [GitHub Releases](https://github.com/Twelve-eight/MHGU/releases) 下载 V9 发布包，先备份原版 `system`，直接复制 `ItemBoxV9/` 到 Mod 目录（仅启用一份 `.pchtxt`），双击 `tools/migrate-save.html` 一键迁移，进游戏后先做 10 秒自检（30 页道具箱 + 14 组个人组合）。 |
| **玩家 / Players (Save Editor & Wiki)** | [editor/README.md](editor/README.md) · [docs/wiki/README.md](docs/wiki/README.md) | 零依赖本地网页存档编辑器（`legacy`/`v7`/`v9` 布局）；46 篇实证怪物/武器/任务百科。 |
| **开发者 / Developers (Clean-Room Tools)** | [tools/README.md](tools/README.md) · [docs/README.md](docs/README.md) · [CHANGELOG.md](CHANGELOG.md) | **Zero-image self-tests**: Wave 1–13 MIT tools (`arc`, `lmt`, `player-combat`, `gui-mss`, `ctc-sbc`, `arm32-static-index`, `rise-to-gu`, `nro`, `mod-diff`) & `verify-engine-symbols.mjs --selftest` run offline with no game binary; standalone bidirectional toolkit: [Twelve-eight/rise-to-gu](https://github.com/Twelve-eight/rise-to-gu). |
| **研究者 / Researchers (Coverage & Symbols)** | [METER.md](docs/analysis/code/coverage/METER.md) · [engine-symbols-140.tsv](docs/data/engine-symbols-140.tsv) | **Zero-image coverage recomputation**: `node tools/mhgu/coverage/canonical-metric.mjs` (`58.0%`) & `independent-coverage.mjs` (`66.2%` insns / `53.5%` fns); `435`-symbol v1.4.0 ledger ([ENGINE-SYSTEMS-AND-STRUCTS-20261201.md](docs/reference/ENGINE-SYSTEMS-AND-STRUCTS-20261201.md)). |

> **资产与合规声明**：本仓库不随附任何游戏镜像、密钥、版权资源文件或玩家存档。需精确说明的唯一跟踪产物为 `docs/data/functions*.csv.gz` 中的 `strings` 列：该列保存从程序二进制提取的短可打印字符串（函数名与类名），其中 51 行包含 Nintendo NEX SDK 符号片段（`Nex`、`nn::`），属于同一批提取过程中产生的第三方符号字符串。由于覆盖率管线直接读取该列，移除会影响复现性（详见 [docs/PUBLISH-READINESS.md](docs/PUBLISH-READINESS.md)）。仓库内其余全部文件均为可独立核验的研究记录与 MIT 洁净室工程工具，核心覆盖率与洁净室自测均可通过下方无镜像命令直接复核。

---

## 一、面向玩家（For Players）—— 可用成果与风险边界

### 1. 道具箱扩容补丁 V9（30 满页 / 3,000 槽）

- **打包下载（推荐玩家）**：前往 **[GitHub Releases](https://github.com/Twelve-eight/MHGU/releases)** 直接下载开箱即用的 `mhgu-item-box-v9.zip`（含可直接复制的 `ItemBoxV9/exefs/1.4.0.pchtxt`、独立目录 `optional-210w-full/1.4.0.pchtxt`、零命令行迁移页与安装说明；旧 V8 已从玩家发布包移除，仅留存于仓库）。
- **补丁入口（二选一，一个 Mod 文件夹 = 一份 `.pchtxt`，严禁叠加）**：
  - [patch/1.4.0-core-170w.pchtxt](patch/1.4.0-core-170w.pchtxt)（发布包默认 `ItemBoxV9/exefs/1.4.0.pchtxt`：V9 核心稳定版，170 行 ARM32 补丁，Yuzu 1734 实机全流程验证 `[C]`，开箱即用与 Eden 排障优先推荐）；
  - [patch/1.4.0.pchtxt](patch/1.4.0.pchtxt)（发布包可选 `optional-210w-full/1.4.0.pchtxt`：V9 完整版，210 行 ARM32 补丁，Mode 0–3 全 4 种个人组合第 2 页 `15:/16:` 置灰；`+40` 词 Mode 0/1 置灰经 `Arm32Sim` 离线仿真通过 `[B]`、实机视觉 `[U]`）；
  - 旧 V8 归档于仓库 [patch/experimental-v8/1.4.0.pchtxt](patch/experimental-v8/1.4.0.pchtxt)（不打入玩家 zip），严禁叠加启用；两份 V9 补丁均按全版本 Eden/Yuzu/Suyu 兼容纯指令格式生成（无 `#`、无尾随空格与行内 `//`）。
- **核心改动**：将原版 `2,300` 格（23 页，`0x8FC`）道具箱扩容至 **整 30 页 `3,000` 格（`0xBB8`）**、道具预设由 24 组调整为 14 组。V9 彻底解决了 Issue #1 的全部底层根因：
  - `3000 = 30 × 100` 满页对齐，根治 V7/V8 第 30 页末 8 格（`A[2992..2999]`）物理重叠 `B[0..7]` 的镜像 Bug；
  - `A/B/C/D` 全部扩至 `3,000` 条（对象长 `0x90F8`），彻底消除 V7 `R2` 写穿 `heap_ptr` 与预设区；
  - 修补任务报酬结算界面（`0x667DC0..0x66A278`）23 处遗漏的 `0x23F0 → 0x2EE0` 道具箱快照；
  - 排序累加守卫（`v0x199bb8..0x199be8`，pch 偏移 `0x199cb8..0x199ce8`）拦截 `id == 0`、`id >= 2991`、`count <= 0` 并钳位 `count <= 99`，数学上保证排序输出不超过 `3,000` 堆叠；
  - 道具个人组合 UI 收口至 14 组（`v0x714a5c` 上限 `24 → 14` 显示 `< 1/2 >..< 2/2 >`，Mode 0–3 全 4 种模式共 6 处列表循环统一将第 2 页 `15:/16:` 置灰不可选，空指针预览清零防复用第 1 套，装备 40 组合与随从猫 24 组合零触碰）。
- **零命令行浏览器一键迁移工具（推荐）**：直接用原版存档加载 V9 后点 Sort 会把旧预设区解码为第 24–30 页幻影道具；同时迁移会**永久丢弃原版第 15–24 组道具预设**，且关闭 V9 补丁直接用原版读取并保存 V9 存档会永久破坏第 24–30 页与预设（工具已内置 V9 零尾与扩展页疑似无 Mod 污染告警）。启用前请先备份原版 `system`，双击打开 [tools/migrate-save.html](tools/migrate-save.html)（无需安装 Node.js）一键迁移并下载 `system`（含 15–24 组预设丢弃显式确认，并支持在清空第 24–30 页后安全回退至原版 2300 格），**进游戏后第一件事先做 10 秒自检**（道具箱 30 页 + 个人组合 `< 1/2 >..< 2/2 >` 14 组，不对立刻不存档退出）；也支持命令行脚本（含旧 V7/V8 `2992` 升级、`--to=legacy` 安全回退与 `--force` 自动备份）：

  ```bash
  node tools/migrate-save-v7.mjs <备份的system或.hnt> --out <迁移后的system或.hnt> [--accept-preset-loss]
  ```

- **验证与边界**：210 词完整版已通过真实 ARM32 指令仿真（[tools/verify-v9-patch.mjs](tools/verify-v9-patch.mjs) 离线仿真 **`11/11 PASS`** `[B]`，缺私有 `system_CLEAN` 快照时输出 `10/11 passed, 1 skipped`，含全部 6 处个人组合循环、`0x72874C`/`0x3E9500`/`0x5530B8` 6 向与解码负测）；170 词核心版已由用户在 **Yuzu 1734 实机完成全流程验证 `[C]`**（满箱 `3,000 / 3,000` 格排序/任务结算/保存读档与 `< 1/2 >..< 2/2 >` 光标锁止正常，实机写出存档 `ghost=0, oob=0, zero=0`、`V9=14/14`）；新增 `+40` 词 Mode 0/1 第 2 页视觉置灰复测及 Eden / Switch 实机仍标 `[U]`，**请务必保留原版备份**；完整安装步骤与残余边界见 [patch/INSTALL.md](patch/INSTALL.md)。
- **已知 Mod 冲突**：**不可与 `MHGU Definitive Edition` 同时启用**（或其他替换 `0x199AE4` 排序入口、或按原版 `2,300` 槽 / `0x17CF` 24 组预设偏移改写 `system` 存档的 ExeFS/IPS/NRO Mod），否则会触发每次排序删 7 页及存读档静默损坏第 24–30 页与个人组合；详细原因与处置见 [patch/INSTALL.md](patch/INSTALL.md)。

### 2. 跨平台网页存档编辑器

- **工具入口**：[editor/](editor/README.md)（零第三方依赖，需 Node.js 18+）
- **启动方式**：在 `editor/` 目录运行 `node serve.mjs`，通过终端打印的 `http://127.0.0.1:<端口>/ui/index.html` 在浏览器打开（不支持直接双击 HTML）。
- **核心特性**：
  - 仅在浏览器内存中修改副本并下载 `.edited` 文件，不自动覆盖原文件、不上传数据；
  - 支持完整 `system` 容器（`5,159,100 B`，无校验和）与单槽裸块 `.hnt`（`1,177,760 B`）解析；
  - 需按文件实际来源手动选择布局（`legacy` 2,300 槽 / 24 预设、`v7` 2,992 槽 / 14 预设，或 `v9` 3,000 槽 / 14 预设），并内置只读布局失配二次防护（`diagnoseLayoutRisk`）：当选定布局与预设/扩展页特征冲突时弹出醒目告警并拦截「清除无效槽」与第 24 页及之后写入，直至改选正确布局或显式勾选确认；
  - 支持道具箱分页编辑、幽灵槽/零数量槽/越界槽扫描清理，以及猎人名字单行控制字符与 UTF-8 码点边界净化与安全写回。
- **测试边界与注意**：公开无样本离线单测（`core-safety` / `file-selection` / `name-input` / `serve`）现为 **`16/16 PASS`**（`v9.0.1` `15/15` + `v9.0.2` 布局失配防护单测），另可通过本地私有 `save-snapshots/` 运行 `roundtrip.mjs`（`15,984` 项离线快照往返检查）；当前尚未完成模拟器真实导出/回读全闭环实机验收，仅用于备份副本实验，不可替代原版、V7 与 V9 之间的存档格式转换。

### 3. 战斗与怪物深度机制百科

基于 `main.140.flat.bin` ARM32 机器码与 RomFS 提取数据的实证文档集，所有结论均带出处分级：

- **玩家向百科索引（46 个专题页）**：[docs/wiki/README.md](docs/wiki/README.md) —— 涵盖 137 敌人槽位总览、全肉质表、部位破坏与体力倍率、状态异常阈值、动作值（[motion-values.md](docs/wiki/motion-values.md)）、武器升级树、技能/风格/狩技与全任务表；连同索引页共 47 篇，其中 42/47 页已通过数据库与 RomFS 精确复算验证。
- **系统与怪物机制深读**：[docs/mechanics/](docs/mechanics/systems.md) —— 包含 [monster-state-machine.md](docs/mechanics/monster-state-machine.md)、[monster-code-map.md](docs/mechanics/monster-code-map.md)、[monster-ai-params.md](docs/mechanics/monster-ai-params.md) 等 9 篇机制剖析。
- **二名核心机制与三阶毒实证解码**：[docs/reference/DEVIANTS-MECHANICS-RESEARCH-20261127.md](docs/reference/DEVIANTS-MECHANICS-RESEARCH-20261127.md) —— 首次完整解码游戏内三阶毒公式（普通毒 `1.00 HP/s`、猛毒 `3.00 HP/s`、紫毒姬/黑狼鸟二名专属剧毒 `5.00 HP/s`，以及「毒无效」在 `0x2f4498` 处将剧毒降级为猛毒而非免疫的精确逻辑），并完成紫毒姬、黑炎王、白疾风、青电主、荒钩爪、金雷公、铠裂七大二名的专属攻击、弹壳与裂伤/显隐机制解析。
- **全 15 类玩家武器实体与 LMT 四通道帧事件规格**：[docs/reference/PLAYER-WEAPONS-AND-LMT-EVENTS-20261128.md](docs/reference/PLAYER-WEAPONS-AND-LMT-EVENTS-20261128.md) —— 完整梳理 `w00..w15`（含猎猫 `uPlayerQuest15` 与历史空槽 `w05`）类规格、6 种狩猎风格分发入口（虚表 `+0x168` / 状态机 `+0x250a`）以及 `LMT +0x34` 四组帧事件通道（`0x00b49fe8 -> 0x00280984`）在近战、远程与猎猫模式下的消费分工。
- **引擎全局单例、核心结构体、435 项符号总账与 NRO 插件 ABI 参考**：[docs/reference/ENGINE-SYSTEMS-AND-STRUCTS-20261201.md](docs/reference/ENGINE-SYSTEMS-AND-STRUCTS-20261201.md)（最新总览，含 4 处一手机器码勘误，覆盖 33 个 `.got -> .bss` 单例、`uFestaEnemy`/`uPlayerQuest`/`sEquipBox` 结构体偏移与机读总账 [docs/data/engine-symbols-140.tsv](docs/data/engine-symbols-140.tsv)）、[docs/reference/ENGINE-SINGLETONS-PLAYER-AND-NRO-ABI-20261128.md](docs/reference/ENGINE-SINGLETONS-PLAYER-AND-NRO-ABI-20261128.md)（狩技 ID/实时技力槽、`wNN_sa` `motionId >= 2000` 分发与 4 B `bx lr` 桩安全规范）与 [docs/reference/formats/nro.md](docs/reference/formats/nro.md)（`NRO0`/`MOD0` 容器与挂钩安全规范）；配套容器与跨引擎对称性规范见 [docs/formats/GUI-AND-SOUND-MOTION-SEQUENCE-20261128.md](docs/formats/GUI-AND-SOUND-MOTION-SEQUENCE-20261128.md)、[docs/formats/CLOTH-CHAIN-AND-STAGE-COLLISION-20261128.md](docs/formats/CLOTH-CHAIN-AND-STAGE-COLLISION-20261128.md) 与 [docs/formats/CROSS-ENGINE-SYMMETRY-MTF-RE-20261129.md](docs/formats/CROSS-ENGINE-SYMMETRY-MTF-RE-20261129.md)。

---

## 二、项目全局开发进度矩阵（截至 2026-12-03）

以下指标区分「无需游戏镜像即可从仓库复算」与「依赖私有快照/数据库/镜像」两类，未达成目标与未完成项均如实标注：

| 板块 | 当前进度与已证实指标 `[C]` | 验证状态与主要缺口 | 权威依据 |
|---|---|---|---|
| **道具箱扩容（V9 30 满页）** | `2,300 -> 3,000` 格（整 30 页 × 100），210 行 ARM32 补丁（含全扩 `A/B/C/D`、23 处报酬快照、排序守卫+数量钳位与 Mode 0–3 全 4 模式 14 组个人组合 UI 闭环）、`1.4.0-core-170w.pchtxt`（zip 默认开箱即用 `ItemBoxV9/exefs/1.4.0.pchtxt`）、ARM32 离线仿真 `verify-v9-patch.mjs`（`11/11`，无私有样本 `10/11 passed, 1 skipped` `[B]`）、`migrate-save.html` 与 `migrate-save-v7.mjs`（含 10 秒自检提示与疑似无 Mod 污染告警） | **Yuzu 1734 170 词核心实机通过 `[C]`**（满箱 `3,000/3,000` 槽排序/任务/存读档/14 组光标锁止全绿）；`+40` 词 Mode 0/1 第 2 页置灰经 `Arm32Sim` 离线仿真 `[B]`、实机视觉与 Eden / Switch `[U]` | [patch/INSTALL.md](patch/INSTALL.md)、[docs/patches/issue1-sort-rootcause-20261124.md](docs/patches/issue1-sort-rootcause-20261124.md) |
| **网页存档编辑器** | `system`（`5,159,100 B`）/ `.hnt`（`1,177,760 B`）解析、布局失配二次防护（`diagnoseLayoutRisk` + 写/清拦截）、4 组公开离线安全测试（`16/16`，由 `v9.0.1` `15/15` 扩充）与 `roundtrip.mjs`（需私有快照 `15,984` 项离线往返检查）就绪 | **部分验证**：浏览器内存编辑与公开合成单测 `16/16` 通过；`15,984` 项 `roundtrip.mjs` 属私有快照离线检查；缺真实模拟器存档导入/导出回读实机闭环 | [editor/README.md](editor/README.md)、[DEVELOP.md](DEVELOP.md) |
| **存档字节布局映射** | `.hnt` 猎人块 **87.8%** 结构级（`226,754 B` 成员层 100% + `950,374 B` 尾部透传缓存约 85%）、**~14.9%** 字段级（~175 KB） | **需私有快照复算**：基于私有存档快照测算（`tools/mhgu/mon/size-final.mjs`），无法直接从克隆仓库重算 | [docs/save-layout/coverage-map.md](docs/save-layout/coverage-map.md)、[docs/PROGRESS.md](docs/PROGRESS.md) |
| **ARM32 代码地图** | `.text` 共 **`52,692` 个函数 / `5,228,277` 条指令**（由 `23,885` 区域重切），识别 **`3,201` 个类** | **可无镜像核验分母**：追踪文件 `docs/data/functions-retile.csv.gz` 与 `docs/data/class-inventory.tsv` | [docs/analysis/code/inventory/RETILE.md](docs/analysis/code/inventory/RETILE.md) |
| **代码覆盖率（双口径）** | 原始口径（Tier A + Tier B conf=A）：**`58.0%`** 指令（`57.7% + 0.3%`）；独立严格口径（每标签 `>=90%` 精度）：**`66.2%` 指令 / `53.5%` 函数** | **90% 目标尚未达成**（定义于 `58.0%` 原始口径）；两口径仅代表子系统分类而非规则语义理解，数字权威在 `METER.md` | [docs/analysis/code/coverage/METER.md](docs/analysis/code/coverage/METER.md) |
| **怪物状态机与分发** | 53 张状态表（跨 2 个常量）、60 节文档、1,223 行状态表（119 行带动作名，9.7%）；**`6,777`** 处 `add pc, rX, rY` 分发站点（分布于 `4,527` 函数）；137 权威槽位 | **持续补全**：`scan-dispatch.mjs` 可扫描验证；`gu-moves/` 已覆盖 cmdtbl + L1/L2 + LMT 自动化追踪 | [docs/mechanics/monster-state-machine.md](docs/mechanics/monster-state-machine.md) |
| **二名战斗机制解码** | 三阶毒精确跳伤周期（`1/3/5 HP/s` + 毒无效降级）与七大二名攻击行、弹壳、裂伤及显隐切换实证完成 | **已完成离线实证**：为后续跨代内容模组设计提供完整原版基线 | [docs/reference/DEVIANTS-MECHANICS-RESEARCH-20261127.md](docs/reference/DEVIANTS-MECHANICS-RESEARCH-20261127.md) |
| **数据表、百科与审计** | 39 张数据表（129 怪物、21,153 道具、1,355 任务）；Wiki 42/47 页精确复算；参考指南 72 确认 / 16 矛盾 / 4 按构造未验证；138 个早期脚本依赖已分类（2026-11-04 快照；Wave 1–13 新增工具依赖见 [tools/README.md](tools/README.md)） | **清理推进中**：`LINK-STATUS.tsv` 持续记录差异处置（`fixed`/`open`/`rejected`） | [docs/data/README.md](docs/data/README.md)、[docs/analysis/audit/LINK-STATUS.tsv](docs/analysis/audit/LINK-STATUS.tsv) |
| **`.arc`/`.lmt`/`.mod` 管线（Wave 1–11）** | 已实现 `.arc` 解包与保序重打包（`TEX->MRL->MOD`）、`.lmt` v0x43 关键帧与 4 通道帧事件解码、`player-combat.mjs`（`HTS`/`PMA`/`FUP`/`PSL` 100% 字节往返）、`gui-mss.mjs`（`rGUI` 与 `MSS\0` 动作音效序列 100% 字节往返）、`ctc-sbc.mjs`（`CTC\0` 布料物理链 `941/941` 与 `SBC\xff` 碰撞网格 `92/92` 100% 字节往返及从零构网）、`mod-diff.mjs` 补丁/容器/`NRO0` 语义对比、`.mod`/`.mrl`/`.emc`/`.hitdata`/`.dttune`/`.gmd` 解析 | **已完成洁净室闭环**：`mod-diff --selftest`（`39/39` 无镜像）、`player-combat.selftest`（无 RomFS `9/9` + 显式 `SKIP`、含 RomFS `10/10`）、`gui-mss.selftest` / `ctc-sbc.selftest`（含 RomFS 各 `10/10`，无 RomFS 各 `9 passed, 1 skipped` 显式 `SKIP`）、`arc-lmt-moddiff.selftest`（`10/10`，需 RomFS）全绿 | [tools/README.md](tools/README.md)、[docs/formats/CLOTH-CHAIN-AND-STAGE-COLLISION-20261128.md](docs/formats/CLOTH-CHAIN-AND-STAGE-COLLISION-20261128.md) |
| **ARM32 静态索引与代码点亮率（Wave 12）** | 洁净室 MIT 通用库 [arm32-static-index.mjs](tools/mhgu/arm32-static-index.mjs)（`0` 零售字节/地址/游戏标识符，Clopper-Pearson 95% 下界、`-fPIC` GOT/字面量/尾跳扫描、跳转表解码、属性注册提取）；私有统计严谨化测算达 **`96.04%` 字节 / `95.11%` 函数**（`Pre-R8b: 93.50% / 90.69%`，`Retile-v2: 96.05% / 96.27%`；Wave 13 私有暗代码解剖进一步推演至 `96.60%` 函数 / `97.72%` 字节） | **与 `METER.md` 属不同统计维度，互不替代**：`arm32-static-index.selftest.mjs` **`6/6 PASS`**（无镜像）；点亮率衡量静态结构/引用/粗桶点亮，依赖私有脚本与 `main.140.flat.bin`；子系统分类覆盖率仍唯一以 `METER.md`（`58.0%` / `66.2%`）为准 | [tools/mhgu/arm32-static-index.mjs](tools/mhgu/arm32-static-index.mjs)、[DEVLOG.md](DEVLOG.md) |
| **NRO0/MOD0 审计与 1.4.0 引擎符号总账（Wave 13）** | 洁净室 MIT [nro.mjs](tools/mhgu/nro.mjs)（fail-closed `NRO0`/`MOD0`/ELF32 `PT_DYNAMIC` 解析与 ARM32 内联挂钩/4B `bx lr` 桩/虚表槽安全审计，已接入 `mod-diff.mjs`）；机读权威符号总账 [engine-symbols-140.tsv](docs/data/engine-symbols-140.tsv)（**`435`** 条：`328 func`、`38 vtable_slot`、`33 got_singleton`、`20 plt_stub`、`11 rodata_table`、`5 got_table`；人工标注 `333 [C] / 102 [B]`、`bx_lr_stubs=6`）与双轨校验器 [verify-engine-symbols.mjs](tools/audit/verify-engine-symbols.mjs) | **离线字节实证 `[C]` / 运行期 `[U]`**：`nro.selftest.mjs` 无镜像 Track 1 **`22/22 PASS`**（含私有输入 `25/25 PASS`）、`verify-engine-symbols.mjs --selftest` 无镜像 **`15/15 PASS`**、自备镜像 **`435/435 PASS`**（校验二进制锚点，文字描述与等级为人工标注）；目标 NRO 插件实机运行期加载保持 `[U]` | [docs/reference/formats/nro.md](docs/reference/formats/nro.md)、[docs/reference/ENGINE-SYSTEMS-AND-STRUCTS-20261201.md](docs/reference/ENGINE-SYSTEMS-AND-STRUCTS-20261201.md) |
| **Rise ↔ GU 双向跨引擎格式镜像（Wave 13）** | 洁净室 MIT [rise-to-gu.mjs](tools/mhgu/rise-to-gu.mjs)（鸣谢 **Aboliax** `The Unlicense` 研究）与 `ctc-sbc.mjs` 多组从零构网（破译原厂四态 `edge_flags` 与 `5.0 GU` 凹边阈值）：支持 Rise `.mcol.13020`（BVHM）↔ GU `SBC\xff` 互转、`roundtrip-bench` 与 `BDD`/`HDE`/`HTS`/`dttune` 战斗数据镜像；独立开源包发布于 **[Twelve-eight/rise-to-gu](https://github.com/Twelve-eight/rise-to-gu)** | **已完成洁净室闭环 `[C]`**：`rise-to-gu.selftest.mjs` 无镜像 **`9/9 PASS`**（支持可选 `--real-mcol`）；4 张真实 GU 地图（16 份 `SBC\xff`、7,944 面）`GU -> RS -> GU` 基准实现 `groups`/`stateId`/`faces`/`links`/`attrIdx`/`normals` `16/16` 不变、顶点误差 `< 0.001 cm` | [docs/formats/CROSS-ENGINE-SYMMETRY-MTF-RE-20261129.md](docs/formats/CROSS-ENGINE-SYMMETRY-MTF-RE-20261129.md)、[Twelve-eight/rise-to-gu](https://github.com/Twelve-eight/rise-to-gu) |

---

## 三、面向开发者（For Developers）—— 架构、复算与门禁

### 1. 无镜像一键复算命令

以下代码覆盖率核验命令**全部读取仓库内已跟踪的表格**，无需游戏镜像、无需数据库、无需存档：

| 口径 | 实测结果 | 命令 | 输出说明 |
|---|---|---|---|
| 项目原始目标口径（`HANDOFF.md` §5：Tier A 已验证 + Tier B conf=A 占 `.text` 指令比例） | **`58.0%`** 指令 | `node tools/mhgu/coverage/canonical-metric.mjs` | 打印 `Tier A verified 25584 functions, 57.7% of instructions`、`Tier B conf=A 74 functions, 0.3% of instructions` 与 `canonical total 58.0% (target >= 90%, not met)` |
| 独立重算口径（每条标签规则在其自身人群上达 `>=90%` 精度） | **`66.2%`** 指令 / **`53.5%`** 函数 | `node tools/mhgu/coverage/independent-coverage.mjs` | 逐行打印分区表，末尾输出 `covered at >=90% independently: 3460532 = 66.19% of instructions` 与 `PASS independent recomputation reproduces the report partition` |

> **口径边界**：唯一数字权威为 [docs/analysis/code/coverage/METER.md](docs/analysis/code/coverage/METER.md)，任何文档与该文件冲突时均以 `METER.md` 为准；两命令读取的汇总行位于 [docs/analysis/code/inventory/coverage-report.tsv](docs/analysis/code/inventory/coverage-report.tsv)。覆盖率仅表示代码属于哪个子系统（如 `monster-em`、`quest`、`ui`），不代表规则级语义已被完整破译；Wave 12 静态代码点亮率（`96.04%` 字节 / `95.11%` 函数）属独立的静态结构/引用/桶级点亮维度，不替代 `METER.md` 子系统分类覆盖率。

#### 无镜像洁净室工具一键自测

除上述两条覆盖率复算命令外，以下 Wave 1–13 洁净室工具与存档迁移回归**均无需游戏镜像、无需 RomFS、无需数据库**，克隆后可直接运行：

```bash
node tools/migrate-save-v7.mjs --selftest
node tools/mhgu/mod-diff.mjs --selftest                     # 39/39 断言（含 pchtxt/IPS/ARC/LMT/HTS/PMA/FUP/PSL/GUI/MSS/CTC/SBC/NRO0）
node tools/mhgu/arm32-static-index.selftest.mjs             # 6/6 断言（Wave 12）
node tools/mhgu/rise-to-gu.selftest.mjs                     # 9/9 合成双向测试（Wave 13）
node tools/mhgu/nro.selftest.mjs                            # Track 1 22/22 合成测试（含私有输入时 25/25，Wave 13）
node tools/audit/verify-engine-symbols.mjs --selftest       # 15/15 正负对照（Wave 13）
node tools/mhgu/player-combat.selftest.mjs                  # 合成通过，缺 RomFS 时自动跳过实档项
node tools/mhgu/gui-mss.selftest.mjs                        # 同上
node tools/mhgu/ctc-sbc.selftest.mjs                        # 同上
```

### 2. 仓库结构与自检门禁（36 道全量门禁，含 Wave-6 洁净室卫生与打包前置护栏）

#### 完整目录导航

| 路径 | 职责与内容 |
|---|---|
| [patch/](patch/INSTALL.md) | 模拟器用道具箱扩容补丁（`1.4.0.pchtxt` 为 V9 210 词完整版，`1.4.0-core-170w.pchtxt` 为 Yuzu 1734 实机验证 170 词核心稳定版，`experimental-v8/1.4.0.pchtxt` 为旧 V8 归档）；不适用于原生 PC 导出版，未提供或验证实机安装步骤 |
| [editor/](editor/README.md) | 跨平台网页存档编辑器源码（`core/` 解析写入、`ui/` 界面、`help/` 字段说明、`test/` 单元与往返测试） |
| [forge/](forge/itembox-v7/README.md) | Forge PC 原生插件实验代码（`dbgport/`、`boxprobe/`、`itembox-v7/`） |
| [tools/](tools/README.md) | 全套工具脚本导航页（存档迁移、补丁构建、`tools/mhgu/` 资产与覆盖率管线、`tools/gu-moves/` 招式追踪、`tools/audit/` 审计门禁、`tools/wiki-gen/` 与 `tools/mcp/`） |
| [tools/mhgu/](tools/mhgu/README.md) | ARM32 反汇编器、容器/模型/动画/战斗数据解码器与覆盖率流水线（`coverage/`） |
| [tools/gu-moves/](tools/gu-moves/gu-moves.mjs) | 怪物招式追踪管线：联合解析 `cmdtbl`、L1/L2 分发器、`LMT` 动作与 `attackdata` |
| [tools/audit/check.mjs](tools/audit/check.mjs) | 仓库 36 道结构、数字一致性、Wave-6 公仓卫生、解析器自测与编辑器/V9 仿真总门禁脚本（已焊入 `tools/release/package-release.mjs` 前置硬拦截） |
| [docs/](docs/README.md) | 全部研究文档总索引（地址均为 NSO vaddr，满足 `flat_off = vaddr + 0x100`） |
| [docs/PROGRESS.md](docs/PROGRESS.md) | 一页式总进度与差距账本 |
| [docs/analysis/code/coverage/METER.md](docs/analysis/code/coverage/METER.md) | 代码覆盖率计量器与三次口径更正记录（唯一数字权威） |
| [docs/analysis/code/inventory/](docs/analysis/code/inventory/RETILE.md) | 函数表、层级定案与 `coverage-report.tsv` |
| [docs/analysis/external/](docs/analysis/external/suyu-addr-check.md) | 对外部项目（SUYU-GURecomp，GPL-3.0）的地址与格式核验记录（仅记事实、不引入 GPL 代码） |
| [docs/analysis/audit/](docs/analysis/audit/LINK-STATUS.tsv) | 文档审计、数字核对、`MANIFEST.tsv` 与差异处置台账 `LINK-STATUS.tsv` |
| [docs/data/](docs/data/README.md) | 游戏数值基础表与导出产物目录（含受追踪的 `functions-retile.csv.gz` 等） |
| [DEVELOP.md](DEVELOP.md) | 工程契约、已证实二进制/存档事实与各线交付状态 |
| [CHANGELOG.md](CHANGELOG.md) | 面向开源发布与 GitHub Releases 的版本/Wave 里程碑变更日志 |
| [HANDOFF.md](HANDOFF.md) | 长篇交接文档（方法论、各子系统证据与待解问题；§5 定义原始口径） |
| [DEVLOG.md](DEVLOG.md) | 按日期追加的详细工作日志（只看最新章节即可，记录每次撤回与修正原因） |

#### 36 道统一自检门禁与 Wave-6 卫生扫描

运行以下命令执行全树门禁检查（多子代理并发任务中请仅在主会话串行运行）：

```bash
node tools/audit/check.mjs
node tools/audit/check-wave6-kb-hygiene.mjs --selftest
```

在完整环境中，`check.mjs` 会输出 **`ALL PASS (36 gate(s) passed, 0 binary-dependent gate(s) skipped, 0 failed)`**，统一覆盖：
- 原 14 道（12+2）结构与覆盖率一致性门禁（`MANIFEST.tsv`、`ROUND1-ALL.tsv`、覆盖率双口径、证据重查、`mhgu.db` 外键、`fn-body` 与双读者字面量核对）；
- Wave-6 二进制 KB 公仓卫生扫描与 11 项正负自测（[tools/audit/check-wave6-kb-hygiene.mjs](tools/audit/check-wave6-kb-hygiene.mjs)，拦截语法错、导入副作用、个人目录/盘符/密钥/假名泄漏与断链；支持 `--strict-zero-drive` 在公开提交前清零 CLI 默认盘符与私有仓相对路径告警）；
- 7 份洁净室格式解析器自测（`arc-lmt-moddiff`、`player-combat`、`gui-mss`、`ctc-sbc`、`arm32-static-index`、`nro`、`rise-to-gu`，无 RomFS 时自动走合成夹具并显式 `SKIP` 实档项）与 6 项离线工具自测；
- 5 份存档编辑器安全与往返测试（含 `roundtrip.mjs` 合成回退）、`migrate-save-v7.mjs --selftest` 以及 `verify-v9-patch.mjs`（210 词完整版 + 170 词核心版双模式 ARM32 仿真）；
- `tools/release/package-release.mjs` 已在打包前强制执行该总门禁（防 `0/0` 假绿，并拒绝 `--skip-*` 绕过参数，返回退出码 `13`）。

在无私有输入的纯克隆环境下，依赖二进制/私有样本的子项会显式报告 `SKIP`（其余 32+ 项离线门禁照常执行）：
- **依赖 `main.140.flat.bin` 的 3 道门禁（Gate 6 `verify-evidence.mjs`、Gate 13 `fn-body.mjs`、Gate 14 `literal-counts-check.mjs`）**：经总门禁 `check.mjs` 运行时，缺失镜像会显式打印 `SKIP` 并继续执行其余门禁，而不会因 `ENOENT` 中断（仅当绕过 `check.mjs` 直接单独调用各脚本且未提供镜像时才会报错；注：`verify-evidence.mjs` 与 `fn-body.mjs` 含历史默认路径常量，其余无镜像门禁含 Gate 4/5/7 均通过 `import.meta.url` 动态定位仓库根，可在任意外部克隆路径直接运行）；
- **Gate 12（数据库外键门禁）**：需读取未入库的 `docs/data/mhgu.db`（18 MB）；缺失时会打印 `note ... skipped`。**被跳过的门禁不代表已通过**。

#### 建议阅读顺序

1. 本文件（`README.md`）全篇；
2. [docs/analysis/code/coverage/METER.md](docs/analysis/code/coverage/METER.md) —— 读开头横幅与「覆盖线（三次更正）」，了解所有被撤回的旧数字与原因；
3. [docs/PROGRESS.md](docs/PROGRESS.md) —— 掌握各板块定量进度与核心差距；
4. [docs/analysis/audit/LINK-STATUS.tsv](docs/analysis/audit/LINK-STATUS.tsv) —— 查看审计中每条差异的处置结论（`fixed` / `open` / `rejected`）；
5. [docs/README.md](docs/README.md) —— 浏览 `docs/` 各目录职责；
6. [HANDOFF.md](HANDOFF.md) —— 深入了解方法论与各子系统证据链（§9 为作者工作流程记录，非面向读者）。

### 3. 哪些数字依赖游戏镜像 / 私有输入

`main.140.flat.bin` 为游戏 ExeFS `main` 的 25 MB 平铺镜像（未随仓库分发）：

| 数据 / 指标 | 是否需要游戏镜像 | 实际来源 |
|---|---|---|
| `58.0%` 原始口径覆盖率 | **否** | `canonical-metric.mjs` 读取已跟踪的 `coverage-report.tsv`、`tiers-merged.csv`、`functions-retile.csv.gz`、`demote-*` 与 `tierb-pass*` |
| `66.2%` 指令 / `53.5%` 函数独立口径 | **否** | `independent-coverage.mjs` 读取 `sources.json` 所列 24 张已跟踪证据表、`tiers-merged.csv`、`functions-retile.csv.gz` 与 `tierb-pass*` |
| `52,692` 函数 / `5,228,277` 指令分母 | **否** | 已跟踪的 `docs/data/functions-retile.csv.gz` |
| Wave 12/13 与 V9 离线合成自测（`arm32-static-index` `6/6`、`rise-to-gu` `9/9`、`nro` Track 1 `22/22`、`mod-diff --selftest` `39/39`、`verify-engine-symbols --selftest` `15/15`、`migrate-save-v7 --selftest`） | **否** | 纯合成夹具与仓库已跟踪表（`player-combat`/`gui-mss`/`ctc-sbc` 自测在缺 RomFS 时自动跳过实档子项） |
| `435/435` 引擎符号总账全量校验（`verify-engine-symbols.mjs`）与 V9 补丁生成/仿真（`build-v9-patch.mjs`、`verify-v9-patch.mjs`） | **是** | 需自备 `main.140.flat.bin`（通过 `FLAT` 或 `--flat` 指定）；`verify-v9-patch.mjs` 缺原版 `system` 样本时自动跳过 Test 10 输出 `10/11 passed, 1 skipped` |
| Wave 12 静态代码点亮率（`96.04%` 字节 / `95.11%` 函数）与 Wave 13 暗代码解剖（`96.60%` / `97.72%`） | **是** | 私有分析脚本 + `main.140.flat.bin`（与 `METER.md` 子系统覆盖率属不同维度，互不替代） |
| `22,957` 条证据行 100% 重检 | **是** | `tools/mhgu/coverage/verify-evidence.mjs`（`check.mjs` Gate 6） |
| 函数表与底层特征重建（`retile`、`stringxref`、`fingerprints`、`vtable-scan`、`immscan`） | **是** | `METER.md` 管线 18 个脚本中的前 5 个需镜像，其余 13 个仅读已跟踪表（另有管线外的 `form-classify` 亦需镜像） |
| `87.8%` 结构级 / `14.9%` 字段级（存档侧） | 无需镜像，但需两份私有存档快照 | `tools/mhgu/mon/size-final.mjs` |
| `129` 怪物 / `21,153` 道具 / `1,355` 任务 | 无需镜像，但需未跟踪的 18 MB `docs/data/mhgu.db` | 详见 [docs/PUBLISH-READINESS.md](docs/PUBLISH-READINESS.md) |

### 4. 合法自备游戏镜像构建步骤（仅限正版持有者）

所有静态分析代码脚本默认在仓库根目录读取 `main.140.flat.bin`（在 NSO 文件头前填充 `0x100` 字节，使 `flat_off = vaddr + 0x100`）：

1. 使用 `hactool` 与你自己的 `prod.keys` 从合法备份的卡带/NCA 中提取 ExeFS 的 `main`（NSO0 格式）。本仓库不提供任何密钥或游戏文件的获取方式。
2. 核对 NSO 文件偏移 `0x40` 处的 Build ID：必须为 **`FB08F1D20FD1204FE7070672777F869B`**（`patch/1.4.0.pchtxt` 与本仓库全部地址均针对该版本）。
3. 运行转换脚本生成平铺镜像：

   ```bash
   node tools/mhgu/nso-flat.mjs <你的 exefs/main 路径> main.140.flat.bin
   ```

4. 共享读取器 [tools/mhgu/arm32.mjs](tools/mhgu/arm32.mjs) 与 [tools/mhgu/reader-fields.mjs](tools/mhgu/reader-fields.mjs) 默认读取 `<repo>/main.140.flat.bin`，并支持通过环境变量 `FLAT=<path>` 覆盖路径；`check.mjs` 中的 3 道镜像门禁（Gate 6 `verify-evidence.mjs`、Gate 13 `fn-body.mjs`、Gate 14 `literal-counts-check.mjs`）需本地平铺镜像。另有 6 个较早的脚本仍保留旧硬编码路径，在其他机器运行前需先修改脚本内路径常量：`fn-cluster`、`func-inventory5`、`member-reader-trace`、`state-motion2`、`state-motion3`、`vtable-crc`。

### 5. 克隆仓库不包含的私有输入清单

完整私有路径与影响说明见 [docs/PRIVATE-DATA.md](docs/PRIVATE-DATA.md)，下表列出缺失后会影响运行的功能：

| 缺失的私有输入 | 缺失后的影响 |
|---|---|
| `main.140.flat.bin`（25 MB） | 所有直接读二进制代码的工具无法运行：反汇编脚本、`METER.md` 管线中 5 个 `[IMG]` 脚本、`form-classify` 以及 `check.mjs` 的 3 道镜像门禁（Gate 6/13/14，由 `check.mjs` 调度时显式 `SKIP`）；两条无镜像口径复算命令与无镜像自测仍可正常运行 |
| `docs/data/mhgu.db`（18 MB 社区数据库） | 无法从数据库重算机制页与统计数字（129 怪物 / 21,153 道具 / 1,355 任务）；`check.mjs` Gate 12 打印提示并跳过 |
| `save-snapshots/` | 无法重算存档侧覆盖率（`87.8%` 结构级 / `14.9%` 字段级，`tools/mhgu/mon/size-final.mjs` 读取两份固定快照），且 `editor/test/roundtrip.mjs` 缺少真实样本（仍可运行合成内存测试） |
| `docs/data/json/*` 与 `docs/data/{armor,weapons,viewer}/` | 派生数据页缺少本地输入源（`mhgu.db` 为上游权威） |
| `docs/reference/mhxx-wiki/` | 外部交叉验证参考文本缺失；本仓库没有任何结论单独依赖该目录（[docs/README.md](docs/README.md) 已标注其仅作交叉验证） |
| `editor-src/` | 对仓库流水线无影响；仅用于本地对照的第三方编辑器参考源码，无任何跟踪脚本读取该目录 |

### 6. 后续优先事项（按顺序）

1. **完成剩余文档清扫**：按工件逐簇复核未关闭项，`LINK-STATUS.tsv` 中无法从仓库复算的数字一律降级为历史记录而非继续维护；
2. **明确两项公开仓合规口径**：(a) `tools/mhgu/vendor/`（101 个 MIT 第三方音频解码依赖文件）已于 `cf03eeb` 从当前分支树移除并加入 `.gitignore`（当前 `HEAD` 树为 0 文件），但包含该目录的历史提交（`f16e75f`..`cf03eeb`）已于 2026-11-04 进入公开 `origin/master` 历史（详见 [docs/reports/repo-review-mhgu.md](docs/reports/repo-review-mhgu.md) F1、[tools/mhgu/VENDOR-NOTICE.md](tools/mhgu/VENDOR-NOTICE.md) 与 [docs/PUBLISH-READINESS.md](docs/PUBLISH-READINESS.md)）；因上游包均为 MIT 协议且各自附带许可文本，不构成许可违约，若需从公开历史彻底剔除须先 `git bundle` 备份再执行 `git filter-repo` 重写并强推，否则保持 `VENDOR-NOTICE.md` 归属记录即可；(b) 明确 `docs/data/functions*.csv.gz` 中 `strings` 列所含 51 行第三方 SDK 符号片段的处理方式（剥离或保留并在文档中声明）；
3. **每次修改后重跑双口径与门禁**：`canonical-metric.mjs`、`independent-coverage.mjs` 与 `check.mjs` 运行成本极低，可防止文档数字与真实表格再次漂移；
4. **人工实机验收**：V9 170 词核心稳定版已完成 Yuzu 1734 实机全流程闭环 `[C]`；尚待实机验收的包括 V9 210 词 `+40` 词 Mode 0/1 第 2 页视觉置灰、Eden 与 Switch 实机兼容、网页存档编辑器写回读回闭环以及 DLC 页加载（无法通过自动化键盘脚本可靠驱动，历史记录见 `DEVLOG.md`）；
5. **谨慎执行公开推送**：推送前请直接通过 `git rev-list --count origin/master..HEAD` 核对真实领先提交数，避免引用很快过时的静态快照数字。

---

## 许可证与第三方声明（License）

本仓库全部自创代码、工具脚本与研究文档均采用 **MIT License**（见根目录 [LICENSE](LICENSE) 与附带文档说明的 [docs/LICENSE](docs/LICENSE)）。本项目于 2026-11-04 由早期 GPL-3.0-or-later 重新许可为 MIT（此前亦曾采用 MIT），因此提交历史中同一文件可能先后出现两种许可证头。

第三方材料各自保留原有许可条款，不受本次重许可变更影响：
- `docs/data/` 包含社区维护数据库提取内容及由其派生的数据表；
- `tools/mhgu/vendor/` 存放以 MIT 协议分发的音频解码依赖包，并各自保留随附许可声明（当前分支树未跟踪且已加入 `.gitignore`，可通过 `npm i opus-decoder ogg-opus-decoder` 复现；早期公开历史提交 `f16e75f`..`cf03eeb` 的留存现状详见 [tools/mhgu/VENDOR-NOTICE.md](tools/mhgu/VENDOR-NOTICE.md)）；
- `docs/data/functions*.csv.gz` 的 `strings` 列包含 51 行提取自二进制的第三方 Nintendo NEX SDK 符号片段（`Nex`、`nn::`）。

Monster Hunter 为 Capcom 的注册商标；本项目与 Capcom 或 Nintendo 无任何隶属关系，所有游戏二进制地址与数据结构描述均仅用于技术研究与互操作性目的。
