# MHGU — 工程契约、数据管线与存档工具状态

> **2026-11-21 更新**：早期包含多轮反汇编过程记录的旧版 `DEVELOP.md`（`47,166 B`）已无损归档至 `archive/workspace-history/2026-11-21-compaction/original/MHGU/DEVELOP.md`（SHA `2b45b09094af51f4b142706137b0e2034c95447dd995a5074b5d5d6e539435fe`）。本文件为精简后的现行契约与交付状态。

## 0. 目标与资产边界

- **两条主线**：
  1. **GU 内容提取与结构研究**：从 MHGU（v1.4.0, TitleID `0100770008DD8000`）合法提取的私有镜像中解析攻击行、命中形状、状态机与体表数据，服务于工作区自制内容规格（见 `docs/data/`）。
  2. **玩家工具与补丁维护**：道具箱扩容补丁（`patch/`）、跨平台网页存档编辑器（`editor/`）与 `dttune-all.mjs` 发布工具。
- **隐私与公开仓约束（`AGENTS.md` §7b）**：真实本地安装路径（SUYU 位于 `I:\suyu`）、XCI、存档与 `main.140.flat.bin` 留在 `MHGU-private/`，不写入公开文档；详细清单见 [PRIVATE-DATA.md](docs/PRIVATE-DATA.md)。脚本通过环境变量 `FLAT`、`MHGU_DB`、`MHGU_ROMFS` 覆盖路径。

## 1. 已证实的二进制与存档事实（`[C]`）

| 对象 | 已证实事实 | 权威依据 / 工具 |
|---|---|---|
| `main.140.flat.bin` | NSO0 build-id `FB08F1D20FD1204FE7070672777F869B`，**ARM32** 指令集，装载基址 0，`file_off = vaddr + 0x100`（yuzu IPS 补丁用 **flat 偏移**，无 `offset_shift`） | `tools/mhgu/arm32.mjs`、`tools/mcp/mhgu-re.mjs` |
| 存档容器与校验和 | `system`（`5,159,100 B`）= 36 B 头 + 3 槽块；单槽 / `*.hnt` 裸拷贝 = **`1,177,760 B`**（MHXX 为 `1,173,440 B`）；**无 CRC/校验和** | [docs/save-layout/CURRENT-RULING.md](docs/save-layout/CURRENT-RULING.md) |
| 道具箱与预设布局 | 原版 `2300` 格（`0x8FC`），`0x198F04` UI 容量函数 + 运行时 `obj+0x1A` 紧接 B/C/D 聚合表（`obj` 总大小 `0x72E4`）；存档位流 19 bit/格 `{id:12 \| count:7}` LSB-first 正序（`+0x278`）；紧接 `+0x1E3A` 预设与其它结构，原地扩容余量 `0` | `docs/save-layout/coverage-map.md`、`tools/box-slot-tool.mjs` |
| V9 扩容定案 | 道具箱扩至 **`3000` 格（`0xBB8`，整 30 页 × 100 槽，`7,125.0 B` 位流整字节对齐 `@charOff+7757`，`14×170=2,380 B` 预设 + `38 B` 零尾严丝对齐 `POUCH_START=+10175`）**：通过 `210` 行补丁将 `obj` 内 `A/B/C/D` 全部扩至 `3000` 槽（`objSize = 0x90F8`）、修补 23 处任务报酬快照 `0x23F0->0x2EE0`、排序累加守卫+数量钳位 `<=99`、预设上限 `24 -> 14` 及全 4 模式 6 处个人组合 UI 列表循环置灰（`patch/1.4.0.pchtxt`） | `tools/build-v9-patch.mjs`、`tools/verify-v9-patch.mjs`、[patch/INSTALL.md](patch/INSTALL.md) |
| 成员#4 与高危禁写区 | 成员#4（`0x2C0B..0x5EA6`）已由 `name-dictionary.txt`（4,782 标识符）与读者迹线定案；`cleared`/`seen`/`achieve` 位图须双写（防任务卡对话）；`288B` 风格位图因引擎含不落盘中间槽 M，**严禁局部修改**；击杀/捕获/尺寸共 `137` 槽（`94` 大 + `43` 小） | [docs/save-layout/name-dictionary.txt](docs/save-layout/name-dictionary.txt) |

## 2. 当前各成果线状态与工具入口

| 成果线 | 位置 / 产物 | 离线验证状态 | 实机 / 遗留阻塞 |
|---|---|---|---|
| **网页存档编辑器** | `editor/` · [dist/mhgu-save-editor.zip](dist/mhgu-save-editor.zip)（`69,447 B`，SHA `92c19f30...`） | **PARTIAL**：已修文件乱序竞态、单行名字净化/UTF-8 校验、16 码点/BOM 边界；21 成员 `.NET` 读回与合成存档浏览器测试通过 | 缺 SUYU 真实存档导入/导出回读实机闭环 |
| **道具箱扩容 V9（3000 槽）** | `patch/1.4.0.pchtxt`（210 行）· `tools/migrate-save.html` · [dist/mhgu-item-box-v9.zip](dist/mhgu-item-box-v9.zip) | **PASS (`[C]`)**：`verify-v9-patch.mjs` `11/11 PASS`（含 210 词全 6 处列表循环、`0x5530B8` 6 向、`0x72874C`、`0x3E9500`、解码负测与真实存档 E2E）、`migrate-save-v7.mjs --selftest` PASS、独立金鱼复审闭环；`experimental-v8` 仅归档隔离 | Yuzu 1734 170 词核心实机 3,000/3,000 满箱全流程验收通过 `[C]`；`+40` 词 Mode 0/1 第 2 页视觉置灰复测与 Eden/Switch 实机 `[U]`；`0x19B1F4` 底层无 idx 边界但 UI 光标已锁止 `0..13` |
| **`dttune` 同步发布** | `tools/mhgu/dttune-all.mjs` · [dttune.md](docs/reference/formats/dttune.md) | **PARTIAL**：已改全批先构建、同目录暂存替换、失败逆序回滚并保全诊断日志 | 缺真实全量发布清单与二进制语义认证 |
| **GU 怪物数据表** | `docs/data/gu-{attack-rows,hit-shapes}-em001/007/011.tsv`、`em001-bodydata.tsv`、`gu-portable-cells.tsv` | **PARTIAL**：2026-11-21 新增 `em001`（雌火龙/紫毒姬）150 行攻击、71 行形状、33 条体表入库；生成器 `rows-build.mjs` 与 SA 输入本轮已备份至 `MHGU-private/provenance-cache/em001-20261121/` | 生成器脚本尚未迁入 `MHGU/tools/` 受控目录；SA 导出的未知字段仍保留默认零值 |
| **ARM32 静态分析与代码点亮** | `tools/mhgu/arm32-static-index.mjs`（Wave 12 洁净室 MIT 索引库，`6/6` 自测 PASS）、`tools/mcp/mhgu-re.mjs`、`tools/audit/check.mjs`、`tools/gu-moves/` | Wave 12 统计严谨化复验通过：`Pre-R8b = 93.50%` 字节 / `90.69%` 函数，最终口径 **`96.04%` 字节 / `95.11%` 函数**（`Retile-v2: 96.05% / 96.27%`，`6/6` 正负对照 PASS，`audit/check.mjs` `ALL PASS` `[C]`） | `P126 -> P129 -> P128` 派发口径切换与旧样本池重采样保持 **HOLD**，待用户裁决；运行 `audit/check.mjs` 仅限主会话串行 |
| **Rise ↔ GU 双向格式镜像** | `tools/mhgu/rise-to-gu.mjs` · `tools/mhgu/ctc-sbc.mjs`（`buildSbcFromMesh`/`computeSbcEdgeFlags`）· [CROSS-ENGINE-SYMMETRY-MTF-RE-20261129.md](docs/formats/CROSS-ENGINE-SYMMETRY-MTF-RE-20261129.md) | **PASS (`[C]`)**：MIT 洁净室实现，明确鸣谢 **Aboliax**（`MHGU-Recomp-Training-Area`, The Unlicense）；`rise-to-gu.selftest.mjs` `9/9 PASS`（含真实 `m21` MCOL → SBC 往返），`ctc-sbc.selftest.mjs` `10/10 PASS` | 后续可接入 `MHRS/tools/stage/sbc2mcol.mjs` 做双向不变量互检及 Unicorn ARM32 补丁离线单测 |
| **Wave 13 NRO/MOD0 审计与 1.4.0 符号总账** | `tools/mhgu/nro.mjs`（+ `nro.selftest.mjs` + `mod-diff.mjs` 接入）· [nro.md](docs/reference/formats/nro.md) · `docs/data/engine-symbols-140.tsv`（`435` 条）· `tools/audit/verify-engine-symbols.mjs` · [ENGINE-SYSTEMS-AND-STRUCTS-20261201.md](docs/reference/ENGINE-SYSTEMS-AND-STRUCTS-20261201.md) | **PASS (`[C]`)**：MIT 洁净室实现；`nro.selftest.mjs` **`25/25 PASS`**、`mod-diff.mjs --selftest` **`39/39 PASS`**、`verify-engine-symbols.mjs --selftest` **`15/15 PASS`**、实机镜像 **`435/435` 100% 字节实证（含 20 PLT `.dynsym` 与 4 处历史单例勘误）**；私有 Wave 13 暗代码解剖严守零 `demotedStarts` 泄漏与居中 `±64 KB` 排除推演至 **`96.60%` 函数 / `97.72%` 字节** | 全部为静态离线与字节实证；目标 NRO 插件在真实 Switch / 模拟器运行期加载保持 `[U]` |

## 3. 近期清理与工作规则

- 完整工作区当前状态与推进队列见 [CURRENT-STATUS-20261128.md](../docs/reference/CURRENT-STATUS-20261128.md) 与 [WORKSPACE-NEXT.md](../docs/project/WORKSPACE-NEXT.md)（历史留档见 [2026-11-28 归档包](../archive/workspace-history/2026-11-28-compaction/README.md)）。
- 洁净室开发铁律：外部模组统一置于 `MHGU-private/external-mods/` 仅做只读格式/地址事实对账，公开仓 `tools/mhgu/*.mjs`（MIT）严禁复制任何 GPL/ARR 代码，且每个新格式解析器均须附带无镜像合成自测 + 私有 RomFS 无损往返校验并接入 `mod-diff.mjs`。
- **GitHub MH 项目巡仓规范**：调研任何 GitHub 上的 MH 相关仓库时，必须顺手浏览该作者账号下的**全部公开仓库**（检查关联工具、插件、前置库或格式说明），只读拉取统一隔离在 `MHGU-private/external-mods/<author>/`。
- 对话中提及反汇编工具注意：`tools/mhgu/arm32.mjs` 的 `disasm(vaddr, count)` 第二参数是指令条数，非结束地址。
