# Changelog / 变更日志

本文件面向玩家与开源开发者，按里程碑记录公开仓库的重大发布内容。详细逐日工程记录与中间复核历史请见 [DEVLOG.md](DEVLOG.md)；打包下载请前往 **[GitHub Releases](https://github.com/Twelve-eight/MHGU/releases)**。

---

## [9.0.2] - 2026-12-03

- **开箱即用玩家发布包与跨平台可复现 LF 打包**：[tools/release/package-release.mjs](tools/release/package-release.mjs) 对全部文本条目统一做 `\r\n -> \n` 归一化以确保 Windows/Linux 产包与 SHA-256 逐字节一致；`mhgu-item-box-v9.zip` 改用开箱即用目录结构：
  - `ItemBoxV9/exefs/1.4.0.pchtxt`（默认 170 词核心稳定版，`patch/1.4.0-core-170w.pchtxt`，Yuzu 1734 实机验证 `[C]`，直接复制 `ItemBoxV9` 文件夹到 Mod 目录即可）；
  - `optional-210w-full/1.4.0.pchtxt`（可选 210 词完整版，`patch/1.4.0.pchtxt`，位于 `exefs/` 之外防误叠加，实现 Mode 0–3 全 4 种道具个人组合第 2 页 `15:/16:` 置灰，`Arm32Sim` 离线仿真 `[B]`，实机视觉 `[U]`）；
  - 从玩家发布包中移除 `experimental-v8`（Git 仓库内 `patch/experimental-v8/` 保留归档）；隔离解包冒烟自测新增 `.pchtxt` 内容比对、零 `experimental-v8`、零 `LICENSE` CRLF 与全部 4 组公开编辑器单测。
- **网页存档编辑器布局失配二次防护**：[editor/core/items.mjs](editor/core/items.mjs) 新增只读 `diagnoseLayoutRisk(view, chosenLayout)`（严格要求显式布局、绝不自动猜测）；[editor/ui/index.html](editor/ui/index.html) 与 [editor/ui/app.mjs](editor/ui/app.mjs) 新增 `#layout-warning` 高风险告警与 `#confirm-layout-risk` 显式确认框（载档/切槽/切布局自动重置），在疑似选错布局且未确认时强制拦截「清除无效槽」与第 24 页及之后（`index >= 2300`）写入，并在下载提示与状态栏显式标出当前布局；公开离线编辑器测试由 `15/15` 扩充至 `16/16`（与依赖私有 `save-snapshots/` 的 `15,984` 项 `roundtrip.mjs` 离线快照检查清晰区分）。
- **进游戏 10 秒自检与疑似无 Mod 污染 V9 告警**：[patch/INSTALL.md](patch/INSTALL.md) 新增步骤 5（10 秒自检：道具箱 30 页 + 个人组合 `< 1/2 >..< 2/2 >` 14 组，不对立刻不存档退出）、`eden_log.txt` 精确 Ctrl+F 排查关键字与「一个 Mod 文件夹 = 一份 `.pchtxt`」切换规则；[tools/migrate-save-v7.mjs](tools/migrate-save-v7.mjs) 与 [tools/migrate-save.html](tools/migrate-save.html) 同构新增 V9 38 字节零尾与扩展页异常检测（`possibleVanillaTouchedV9`）及红色危险告警横幅（提示迁移/降级均无法保证修复，仅迁移前原版备份能保证恢复），并补齐 CLI/HTML 双端自测。
- **溯源核验、口径澄清与可选 RomFS 显式 `SKIP`**：在 [DEVLOG.md](DEVLOG.md) 追加 170w Yuzu 1734 实机日志 SHA-256 逐行核验记录与 Eden `ips_layer.cpp` 解析边界勘误；统一全仓为 `Mode 0–3`（4 种个人组合模式）；同步将缺失可选 RomFS 的显式 `SKIP` 计数接入 [tools/mhgu/ctc-sbc.selftest.mjs](tools/mhgu/ctc-sbc.selftest.mjs) 与 [tools/mhgu/gui-mss.selftest.mjs](tools/mhgu/gui-mss.selftest.mjs)。

## 2026-12-02 — Item Box V9 Eden Compatibility, Preset Guard & Release Readiness

- **Eden / Yuzu / Suyu 全版本 `.pchtxt` 兼容加固**：[tools/build-v9-patch.mjs](tools/build-v9-patch.mjs) 默认同时生成两份纯指令格式补丁（零 `#` 注释、零尾随空格、零行内 `//`）：
  - [patch/1.4.0.pchtxt](patch/1.4.0.pchtxt)（V9 210 词完整版，全 4 种道具个人组合模式第 2 页 `15:/16:` 置灰；`+40` 词经 `Arm32Sim` 离线仿真 `[B]`，实机视觉 `[U]`）；
  - [patch/1.4.0-core-170w.pchtxt](patch/1.4.0-core-170w.pchtxt)（V9 170 词核心稳定版，已在 Yuzu 1734 实机验证 3,000/3,000 满箱全流程 `[C]`，Eden 排障优先推荐）。
- **存档迁移器安全加固**：[tools/migrate-save.html](tools/migrate-save.html)（免命令行浏览器一键迁移）与 [tools/migrate-save-v7.mjs](tools/migrate-save-v7.mjs) 新增原版第 15–24 组道具预设丢弃显式确认（`--accept-preset-loss`）、第 24–30 页全空才放行的安全回退（`--to=legacy`）、以及 CLI `--force` 自动 `.bak` 备份；详见 [patch/INSTALL.md](patch/INSTALL.md)。
- **文档与发布一致性收口**：刷新 [README.md](README.md)、[tools/README.md](tools/README.md)、[docs/README.md](docs/README.md)，并修正 [tools/mhgu/VENDOR-NOTICE.md](tools/mhgu/VENDOR-NOTICE.md) 与 [docs/PUBLISH-READINESS.md](docs/PUBLISH-READINESS.md) 中过时的“未推送”历史描述。

## 2026-12-01 — Item Box V9 (30 Full Pages / 3,000 Slots) & Wave 13 NRO0 / 435 Engine Symbols

- **根治 Issue #1（V9 30 满页 / 3,000 槽）**：
  - 将道具箱扩至整 30 页 `3,000` 格（`0xBB8`），彻底根治 V7/V8 第 30 页末 8 格镜像重叠与运行时 `R2` 越界；
  - 修补任务报酬结算界面 23 处遗漏的 `0x23F0 -> 0x2EE0` 快照，新增排序累加守卫（拦截 `id == 0`/`id >= 2991`/`count <= 0` 并钳位 `count <= 99`）与全 4 模式 14 组个人组合 UI 闭环；
  - 新增纯 Node ARM32 离线指令仿真校验器 [tools/verify-v9-patch.mjs](tools/verify-v9-patch.mjs)（`11/11 PASS`，缺私有样本 `10/11 passed, 1 skipped`）及 `editor/` `v9` 布局支持。
- **Wave 13 — `NRO0`/`MOD0` 洁净室审计工具与 1.4.0 引擎符号总账**：
  - 新增 [tools/mhgu/nro.mjs](tools/mhgu/nro.mjs)、[tools/mhgu/nro.selftest.mjs](tools/mhgu/nro.selftest.mjs)（无镜像 Track 1 `22/22 PASS`，含私有输入 `25/25 PASS`）与 [docs/reference/formats/nro.md](docs/reference/formats/nro.md)，并集成至 [tools/mhgu/mod-diff.mjs](tools/mhgu/mod-diff.mjs)（`--selftest` 升至 **`39/39 PASS`**）；
  - 新增 435 项机读符号总账 [docs/data/engine-symbols-140.tsv](docs/data/engine-symbols-140.tsv)、校验器 [tools/audit/verify-engine-symbols.mjs](tools/audit/verify-engine-symbols.mjs)（`--selftest` 无镜像 `15/15 PASS`，自备镜像 `435/435 PASS`）与结构体参考 [docs/reference/ENGINE-SYSTEMS-AND-STRUCTS-20261201.md](docs/reference/ENGINE-SYSTEMS-AND-STRUCTS-20261201.md)（含 4 处一手机器码勘误）。

## 2026-11-29 — Wave 13 Bidirectional Rise ↔ GU Format Mirror

- 新增洁净室 MIT 双向格式镜像工具 [tools/mhgu/rise-to-gu.mjs](tools/mhgu/rise-to-gu.mjs) 与 [tools/mhgu/rise-to-gu.selftest.mjs](tools/mhgu/rise-to-gu.selftest.mjs)（无镜像 `9/9 PASS`），扩展 [tools/mhgu/ctc-sbc.mjs](tools/mhgu/ctc-sbc.mjs) 支持多组从零构建 `SBC\xff` 与四态 `edge_flags`（`5.0 GU` 凹边阈值）；独立开源包发布于 **[Twelve-eight/rise-to-gu](https://github.com/Twelve-eight/rise-to-gu)**（鸣谢 Aboliax `The Unlicense` 公有领域研究）。
- 发布双引擎对称性专题报告 [docs/formats/CROSS-ENGINE-SYMMETRY-MTF-RE-20261129.md](docs/formats/CROSS-ENGINE-SYMMETRY-MTF-RE-20261129.md)。

## 2026-11-28 — Wave 1–12 Clean-Room Format Tooling, Specs & ARM32 Static Index

- **Wave 12**：新增零零售标识符洁净室库 [tools/mhgu/arm32-static-index.mjs](tools/mhgu/arm32-static-index.mjs) 与 [tools/mhgu/arm32-static-index.selftest.mjs](tools/mhgu/arm32-static-index.selftest.mjs)（无镜像 `6/6 PASS`）；私有静态代码点亮率统计严谨化闭环达 `96.04%` 字节 / `95.11%` 函数（与 [METER.md](docs/analysis/code/coverage/METER.md) 子系统分类覆盖率 `58.0% / 66.2%` 属不同统计维度，互不替代）。
- **Wave 7–11**：新增 `rGUI`/`MSS\0`（[tools/mhgu/gui-mss.mjs](tools/mhgu/gui-mss.mjs)）与 `CTC\0`/`SBC\xff`（[tools/mhgu/ctc-sbc.mjs](tools/mhgu/ctc-sbc.mjs)）洁净室无损读写工具与格式文档，以及 [docs/reference/ENGINE-SINGLETONS-PLAYER-AND-NRO-ABI-20261128.md](docs/reference/ENGINE-SINGLETONS-PLAYER-AND-NRO-ABI-20261128.md)。
- **Wave 1–6**：新增 `.arc` 保序重打包（[tools/mhgu/arc.mjs](tools/mhgu/arc.mjs)）、`LMT +0x34` 四通道帧事件（[tools/mhgu/lmt.mjs](tools/mhgu/lmt.mjs)）、玩家战斗资产 `HTS`/`PMA`/`FUP`/`PSL`（[tools/mhgu/player-combat.mjs](tools/mhgu/player-combat.mjs)）、语义对比器（[tools/mhgu/mod-diff.mjs](tools/mhgu/mod-diff.mjs)）与 [docs/reference/PLAYER-WEAPONS-AND-LMT-EVENTS-20261128.md](docs/reference/PLAYER-WEAPONS-AND-LMT-EVENTS-20261128.md)。

## 2026-10 至 2026-11-27 — Foundation: Save Layout, Coverage Meter, Wiki & Deviants

- 确立 MHGU v1.4.0 ARM32 代码地图（`52,692` 函数 / `5,228,277` 指令 / `3,201` 类）与可无镜像复算的双口径覆盖率计量器（[docs/analysis/code/coverage/METER.md](docs/analysis/code/coverage/METER.md)：原始口径 `58.0%`、独立严格口径 `66.2%` 指令 / `53.5%` 函数）。
- 完成 `.hnt` 存档结构映射（87.8% 结构级 / 14.9% 字段级）、跨平台网页存档编辑器（[editor/](editor/README.md)）、46 篇玩家向机制百科（[docs/wiki/README.md](docs/wiki/README.md)）及三阶毒与七大二名战斗机制实证（[docs/reference/DEVIANTS-MECHANICS-RESEARCH-20261127.md](docs/reference/DEVIANTS-MECHANICS-RESEARCH-20261127.md)）。
