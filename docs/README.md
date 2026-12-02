# MHGU 研究仓库 — 目录索引（存档 / 代码 / 机制）

> **总进度与差距：[`PROGRESS.md`](PROGRESS.md)** · **代码覆盖率（唯一数字权威）：[`analysis/code/coverage/METER.md`](analysis/code/coverage/METER.md)**
> · **存档覆盖率记分牌：[`save-layout/coverage-map.md`](save-layout/coverage-map.md)** · **不随仓库分发的私有数据：[`PRIVATE-DATA.md`](PRIVATE-DATA.md)**

本 repo 的「真相源」分三层：`save-layout/`（存档权威布局/契约）、`analysis/code/`（代码侧函数表、证据通道与
覆盖率计量器）、其余 `analysis/`（调查报告，含置信度）。其余目录均为**数据/参考资料**，不是本项目的产出结论。

代码侧的两个口径与各自的命令写在仓库根目录 `README.md`；本索引只负责把目录讲清楚。

## 目录职责

| 目录 | 职责 | 是否本项目成果 |
|---|---|---|
| `save-layout/` | **权威布局表与定案**（file_off ↔ obj_off ↔ 语义，改动前先改这里）| ✅ |
| `analysis/code/` | **代码侧**：`inventory/`（函数表、采用来源、`coverage-report.tsv`）、`tierb-pass*/`（切片定案）、`coverage/METER.md`（**唯一数字权威**，含三次更正的过程）| ✅ |
| `analysis/audit/` | 对本仓库文档与数字的审计、`LINK-STATUS.tsv`（每条指控的处置：fixed/open/rejected）、`MANIFEST.tsv`（冻结的文档清单）| ✅ |
| `analysis/members/` | 成员级调查报告（census / 各 member 的布局与语义）| ✅ |
| `analysis/fields/` | member#4 内字段族调查（288B / 68B / 128B）| ✅ |
| `analysis/save-io/` | 序列化与尾部（读/写调度、尾部容器、校验和取证）| ✅ |
| `analysis/dumps/` | 反汇编原始转储（证据，非结论）| ✅ |
| `analysis/external/` | 外部项目吸收：SUYU-GURecomp（GPL-3.0，**只记事实不抄代码**，每条带出处 + 本机反汇编核验状态）；入口 `suyu-addr-check.md` / `suyu-gs-part1.md` / `chunks/spk-format.md` / 审计 `suyu-gurecomp-audit.md` | ✅（事实已核验）|
| `mechanics/` | 游戏机制综述（据 mhgu.db + ARM32 机器码校验整理）| ✅ |
| `wiki/` | **玩家向 46 篇机制百科**（肉质、部位破坏、动作值、武器树、狩技与全任务，索引见 [`wiki/README.md`](wiki/README.md)）| ✅ |
| `formats/` | **MT Framework Switch (NX) 容器规范与跨引擎对称性研究**（[`GUI-AND-SOUND-MOTION-SEQUENCE-20261128.md`](formats/GUI-AND-SOUND-MOTION-SEQUENCE-20261128.md)、[`CLOTH-CHAIN-AND-STAGE-COLLISION-20261128.md`](formats/CLOTH-CHAIN-AND-STAGE-COLLISION-20261128.md)、[`CROSS-ENGINE-SYMMETRY-MTF-RE-20261129.md`](formats/CROSS-ENGINE-SYMMETRY-MTF-RE-20261129.md)）| ✅ |
| `data/` | 已跟踪机读总账（[`engine-symbols-140.tsv`](data/engine-symbols-140.tsv) 435 条 v1.4.0 符号、`functions-retile.csv.gz`、`class-inventory.tsv`）与派生表（18 MB `mhgu.db` 属本地私有输入，见 `PRIVATE-DATA.md`）| 混合：自研总账与可复算表入库，db 私有 |
| `reference/` | **自研底层机器码权威参考与格式规范**（[`ENGINE-SYSTEMS-AND-STRUCTS-20261201.md`](reference/ENGINE-SYSTEMS-AND-STRUCTS-20261201.md)、[`ENGINE-SINGLETONS-PLAYER-AND-NRO-ABI-20261128.md`](reference/ENGINE-SINGLETONS-PLAYER-AND-NRO-ABI-20261128.md)、[`PLAYER-WEAPONS-AND-LMT-EVENTS-20261128.md`](reference/PLAYER-WEAPONS-AND-LMT-EVENTS-20261128.md)、[`DEVIANTS-MECHANICS-RESEARCH-20261127.md`](reference/DEVIANTS-MECHANICS-RESEARCH-20261127.md)、[`reference/formats/nro.md`](reference/formats/nro.md) 与 [`reference/formats/dttune.md`](reference/formats/dttune.md)）；历史外部 wiki 缓存置于私有区只做交叉核对 | ✅（自研规范）|
| `patches/` | **道具箱扩容补丁研究记录**（[`issue1-sort-rootcause-20261124.md`](patches/issue1-sort-rootcause-20261124.md) Issue #1 排序与第 30 页镜像根因、[`item-box-v7-plugin-spec.md`](patches/item-box-v7-plugin-spec.md) 历史 V7 插件设计）| ✅ |
| `reports/` | 公开仓库只读合规与卫生审计报告（[`repo-review-mhgu.md`](reports/repo-review-mhgu.md)）| ✅ |
| `PUBLISH-READINESS.md` | 发布就绪检查与现实状态勘误（[`PUBLISH-READINESS.md`](PUBLISH-READINESS.md)）| ✅ |
| `history/` | 历史存档 | — |
| `patch/`（仓库根） | **玩家可用 V9 道具箱扩容补丁**（[`../patch/INSTALL.md`](../patch/INSTALL.md)、`1.4.0.pchtxt` 210 词完整版、`1.4.0-core-170w.pchtxt` 170 词核心稳定版）| ✅ |
| `tools/`（仓库根） | 反汇编、洁净室格式/NRO/跨引擎工具、V9 补丁生成与仿真、覆盖率流水线与 `audit/check.mjs`（总索引见 [`../tools/README.md`](../tools/README.md)）| ✅ |
| `forge/`、`editor/`（仓库根） | 道具箱扩容实验（debug 端口 / box probe / v7 构建）与网页存档编辑器源码（[`../editor/README.md`](../editor/README.md)）| ✅ |
| `PRIVATE-DATA.md` | 不进本仓库的私有输入清单（镜像、存档快照、`mhgu.db`、wiki、第三方源码）及缺失后的后果 | — |

## save-layout/（权威）
| 文件 | 内容 |
|---|---|
| `coverage-map.md` | **覆盖率记分牌**：member[0..17] file 链、尾部容器 C0..C7、137 槽机制证明、632B 头、勘误记录 |
| `member4-file-layout.txt` | 成员#4 **134 行** file_off ↔ obj_off ↔ size（末行 `0x5E9E+4`；注意内层真实跨度 12,955B，见 coverage-map 勘误）|
| `member4-semantics.md` | 成员#4 134 字段语义（定案/高/中/未知分级）|
| `member4-diff.txt` | 成员#4 逐字段 clean/dirty 差分 |
| `CURRENT-RULING.md` | 任务解锁/位域定案 |
| `contradictory-bits-verdict.md` | 122 矛盾位定案（全是解锁功能涂的，0 真进度）|
| `pouch-verified.md` | 口袋 32 槽 × 19bit 定案 |
| `name-dictionary.txt` / `name-tables-key.md` | 名字池与关键表摘录 |

## analysis/members/
| 文件 | 内容 |
|---|---|
| `member-census.md` | **19 个成员对象 = 18 个 reader + member[2] 第二段（0x521398）；调度器 20 次调用（19 bl + 1 尾跳）**、19 个 GOT 槽表、4 类读原语 |
| `member4-17-layout.md` | member[4..17] 逐字段表（86,997B）|
| `member14-17-semantics.md` | m14 运行时镜像 / m16 VFP×2.05 / m17 kind-7 快照库 |
| `member4-residual.md` | 三残留定案（128B 族仅 1 FF、3444B 全零、68B 族 544bit）+ 旧 dump 早 0x550 根源 |
| `palico-324.md` | 随从猫 324B 记录字段表（108 条 = 84+24）|
| `member15.md` / `member4-header.md` | 早期分段调查（**含早 0x550 旧坐标，见文首横幅**）|
| `review-member4-17.md` | member[4..17] 报告的独立复核（PASS + E1 修正）|

## analysis/fields/ 与 save-io/
| 文件 | 内容 |
|---|---|
| `fields/fam-288.md` | 288B 族 = cTrialArts 位图族 |
| `fields/fam-small.md` | 68B 位图 / 164B 双槽 / 20B 勋章 / 尾 3444B |
| `fields/records-128.md` | 128B 记录族内部布局 |
| `save-io/write-side-desc.md` | 写侧：18 writer 与读侧同序、632B 头只写不读 |
| `save-io/social-checksum.md` | 尾部无校验取证（扩回写窗的依据）|
| `save-io/tail-containers.md` | 尾部 C0..C7 容器表（尺寸闭合 653,472B）|
| `save-io/tail-dense-3783A.md` | 尾部 16B 网格与相位分析 |

## formats/、reference/ 与 patches/（Wave 1–13 核心专题规范）
| 文件 | 主题与对应工具 |
|---|---|
| [`reference/ENGINE-SYSTEMS-AND-STRUCTS-20261201.md`](reference/ENGINE-SYSTEMS-AND-STRUCTS-20261201.md) | **Wave 13 1.4.0 引擎符号与结构体总览**（33 单例、`uFestaEnemy`/`uPlayerQuest`/`sEquipBox` 偏移、4 处一手机器码勘误）；机读表 [`data/engine-symbols-140.tsv`](data/engine-symbols-140.tsv)（435 条），校验脚本 [`../tools/audit/verify-engine-symbols.mjs`](../tools/audit/verify-engine-symbols.mjs) |
| [`reference/formats/nro.md`](reference/formats/nro.md) | **Wave 13 `NRO0`/`MOD0` 插件容器与 ARM32 挂钩安全规范**（ELF32 `PT_DYNAMIC`、4B `bx lr` / 尾跳桩与虚表槽覆写）；配套 [`../tools/mhgu/nro.mjs`](../tools/mhgu/nro.mjs) |
| [`formats/CROSS-ENGINE-SYMMETRY-MTF-RE-20261129.md`](formats/CROSS-ENGINE-SYMMETRY-MTF-RE-20261129.md) | **Wave 13 MT Framework ↔ RE Engine 六大维度对称性研究**与 `GU -> RS -> GU` 实测基准；配套 [`../tools/mhgu/rise-to-gu.mjs`](../tools/mhgu/rise-to-gu.mjs) 与独立仓 [Twelve-eight/rise-to-gu](https://github.com/Twelve-eight/rise-to-gu) |
| [`formats/CLOTH-CHAIN-AND-STAGE-COLLISION-20261128.md`](formats/CLOTH-CHAIN-AND-STAGE-COLLISION-20261128.md) | **Wave 11/13 `CTC\0` 布料物理链与 `SBC\xff` 碰撞网格规范**（含 `edge_flags` 四态与 `5.0 GU` 凹边阈值）；配套 [`../tools/mhgu/ctc-sbc.mjs`](../tools/mhgu/ctc-sbc.mjs) |
| [`formats/GUI-AND-SOUND-MOTION-SEQUENCE-20261128.md`](formats/GUI-AND-SOUND-MOTION-SEQUENCE-20261128.md) | **Wave 10 `rGUI` (`GUI\0`) 与 `rFestaSoundSequence` (`MSS\0`) 容器规范**；配套 [`../tools/mhgu/gui-mss.mjs`](../tools/mhgu/gui-mss.mjs) |
| [`reference/ENGINE-SINGLETONS-PLAYER-AND-NRO-ABI-20261128.md`](reference/ENGINE-SINGLETONS-PLAYER-AND-NRO-ABI-20261128.md) | **Wave 9 玩家/狩技内存布局与 NRO ABI 参考**（注：4 处单例/PLT 勘误以 `20261201` 总览为准） |
| [`reference/PLAYER-WEAPONS-AND-LMT-EVENTS-20261128.md`](reference/PLAYER-WEAPONS-AND-LMT-EVENTS-20261128.md) | **Wave 1–6 全 15 类玩家武器与 `LMT +0x34` 四通道帧事件规格**；配套 [`../tools/mhgu/lmt.mjs`](../tools/mhgu/lmt.mjs)、[`../tools/mhgu/player-combat.mjs`](../tools/mhgu/player-combat.mjs) |
| [`reference/DEVIANTS-MECHANICS-RESEARCH-20261127.md`](reference/DEVIANTS-MECHANICS-RESEARCH-20261127.md) | **三阶毒公式与七大二名核心战斗机制解码** |
| [`patches/issue1-sort-rootcause-20261124.md`](patches/issue1-sort-rootcause-20261124.md) | **Issue #1 道具箱排序与第 30 页镜像根因分析**（V9 安装指南见 [`../patch/INSTALL.md`](../patch/INSTALL.md)） |

## 约定
1. **偏移坐标**：`char_off` = `.hnt` 块内偏移（块 1,177,760B）；`file_off = hunterAdds[i] + char_off`，`hunterAdds=[1625244, 2803040, 3980836]`；`vaddr` 对应 `flat_off = vaddr + 0x100`。
2. **结论分级**：定案 / 高 / 中 / 未知；不确定标 `[INFERENCE]`。
3. **外部资料**（`reference/mhxx-wiki/`）只用于交叉验证，**不接受为唯一证据**，也不修改。

## 语言文字规范（工作区 `../AGENTS.md` §5；本 repo 不随附 AGENTS.md）
- **叙述与分析文字**只用中文/英文；**不使用假名**。历史报告已规范化（`狩猟スタイル`→狩猎风格、`揺れ`→尺寸浮动、`二つ名`→二名、`怒り`→愤怒、`・`→`·` 等）。
- **数据文件例外**：`data/viewer/monsters.txt`、`mechanics/quests.md` 中的日文是**游戏内原名（verbatim 数据）**，来自 `mhgu.db` / 前人 wiki，用于与原始资料对齐，不得翻译或删除（工作区 `../AGENTS.md` §6 保真要求）。
- 外部资料 `reference/mhxx-wiki/` 原样保留，不改动。
