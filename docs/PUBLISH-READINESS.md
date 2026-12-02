# 发布就绪与后续工作计划（2026-11-04 制定）

用途：把"已有什么、离公开发布还差什么、哪些只能由用户做"写成一张可执行的表。状态分三档：**已具备 / 待补（我能做）/ 需用户**。

## 零、发布状态（2026-11-04 核实；**2026-12-02 现实状态勘误**）

> **2026-12-02 现实状态勘误（对齐 [docs/reports/repo-review-mhgu.md](reports/repo-review-mhgu.md) F1 / F4）**：
> 1. 下文 2026-11-04 段落中“未推送的 242 个提交”是推送前快照，**现已过时**——包括 `f16e75f`..`cf03eeb` 在内的提交均已推上公开 `origin/master`；请随时以 `git rev-list --count origin/master..HEAD` 核对当前领先提交数。
> 2. 下文依据 `git ls-tree -r origin/master` 仅证明了**当前分支树**不含 `tools/mhgu/vendor/`（`cf03eeb` 已移出索引并入 `.gitignore`）；**但 `f16e75f`..`cf03eeb` 历史提交中的 101 个 MIT 第三方音频依赖文件已随 2026-11-04 推送进入公开历史**（详见 [tools/mhgu/VENDOR-NOTICE.md](../tools/mhgu/VENDOR-NOTICE.md)）。这不构成 MIT 许可违约，但若需从公开历史彻底移除须先 `git bundle` 备份再执行 `git filter-repo` 历史重写并强推。
> 3. 原 2026-11-04 实机记录之后，道具箱扩容 V9 170 词核心稳定版已由用户在 Yuzu 1734 完成满箱 `3,000/3,000` 槽实机验收 `[C]`，210 词 `+40` 词视觉置灰与 Eden / Switch 实机仍标 `[U]`；Wave 1–13 洁净室工具与 435 项符号总账已入库（见仓库根 [README.md](../README.md) 与 [CHANGELOG.md](../CHANGELOG.md)）。
> 4. 下文第 48–49 行 2026-11-04 快照所述 `node tools/audit/check.mjs` 已扩展至 14 道（12+2）门禁：其中 Gate 6（`verify-evidence.mjs`）、Gate 13（`fn-body.mjs`）、Gate 14（`literal-counts-check.mjs`）需 `main.140.flat.bin` 镜像，Gate 12 缺 `docs/data/mhgu.db` 时打印 skipped，其余 10 道门禁（含已改用 `import.meta.url` 动态定位仓库根的 Gate 4/5/7 与 `recompute.mjs`）可在任意外部克隆路径无镜像运行；其余早期离线探索脚本（`tools/mhgu/coverage/` 下历史重建脚本）需镜像并含早期工作路径常量。

以下为 **2026-11-04 原始发布检查快照**（保留供溯源）：

**2026-11-04 更新：已推送。** `origin/master` = 当日工作树，公开树 664 个文件，当前树不含镜像/数据库/存档/vendor，`LICENSE` 为 MIT。

**仓库已经是公开的。** `https://github.com/Twelve-eight/MHGU` 在 2026-11-04 推送前位于 `f199842`（2026-10-29/30），当时本地领先 **242 个提交**（已于当日推送）。

已推送的**当前树**里**没有**：`main.140.flat.bin`、`docs/data/mhgu.db`、`save-snapshots/`、`tools/mhgu/vendor/`（`git ls-tree -r origin/master` 逐项为空；其中前 3 类也从未进入过提交历史，但 `tools/mhgu/vendor/` 历史提交已公开，见上方 2026-12-02 勘误）。

**历史提交中已公开的问题**：早期 `DEVELOP.md` 曾记录本机下载路径（`<已脱敏本地下载路径>`）与模拟器用户目录 ID（`<已脱敏 yuzu 用户目录 ID>`），`HEAD` 已改为占位符，但历史提交无法通过改 `HEAD` 撤回。

**关于 `tools/mhgu/vendor/` 的 101 个 MIT 文件**（已入公开历史，详见 [VENDOR-NOTICE.md](../tools/mhgu/VENDOR-NOTICE.md)）：MIT 允许保留署名再分发；若按“公开仓历史仅留自创产物”口径彻底剔除，须先 `git bundle` 备份再 `git filter-repo` 重写历史并强推。



## 一、当前产物盘点

| 产物 | 位置 | 状态 |
|---|---|---|
| 覆盖率计量与七类证据 | `docs/analysis/code/coverage/METER.md` + `inventory/` | 口径 58.0% / ≥90% 口径 66.2%，12 道门 ALL PASS |
| 函数级标签 | `inventory/function-labels.tsv`（40,374 行） | 五类 provenance，可逐行回镜像重算 |
| 存档布局 | `docs/save-layout/` | 结构级 87.8%、字段级 14.9%；边界与分解本轮修完 |
| 机制文档 | `docs/mechanics/` | 状态机 1,223 行状态（9.7% 有 motion 名）、怪物表/任务/装备 |
| 数据库 | `docs/data/mhgu.db`（未入库，18MB） | 129 怪 / 21,153 道具 / 1,355 任务；外键 0 真孤儿 |
| 编辑器规格 | `docs/editor-spec/` | 禁写规则 + 未决项 G-01..G-07 |
| 审计链 | `docs/analysis/audit/` | 六份关联审查 + 处置表 `LINK-STATUS.tsv` |
| 工具 | `tools/**/*.mjs` | 部分需镜像/库/存档，未逐个标注依赖 |

## 二、公开发布还差什么（待补，我来做）

1. **仓库卫生**：`tools/mhgu/vendor` 等第三方内容是否已在历史里；`LICENSE`；`.gitignore` 对 18MB 库/大二进制/临时目录的覆盖；历史清理前必须先 `git bundle` 备份。
2. **入口文档**：`README.md` 面向外人的第一屏是否讲清"这是什么 / 证明了什么 / 没有游戏镜像怎么复核"。
3. **工具依赖表**：每个 `tools/*.mjs` 的输入（镜像/库/存档）、输出、自检；标出"离了镜像跑不了"的那些。
4. **数据来源与许可**：`docs/data/**` 的出处（自库导出 / 镜像提取 / Kiranico 爬取），哪些**不能**随公开仓库发。
5. **可复现性声明**：哪些数字**他人可独立复算**（有命令），哪些**只能复核逻辑**（需镜像）。**已核实（2026-11-04，主会话亲自跑）**：
   - `node tools/mhgu/coverage/canonical-metric.mjs` → `canonical total 58.0% (target >= 90%, not met)`，并打印"raw spine 会给出 58.1%，其中 473 个函数已被裁定推翻"。
   - `node tools/mhgu/coverage/independent-coverage.mjs` → `covered at >=90% independently: 3460532 = 66.19%`，末行 `PASS independent recomputation reproduces the report partition`。
   - `node tools/audit/check.mjs` → 12 道门 ALL PASS。
   这三条不需要镜像，是陌生人可以自己跑的入口。其余（retile / stringxref / fingerprints / vtable-scan / immscan）需要 `main.140.flat.bin`。

## 三、只能由用户做的（需实机/录像）

**2026-11-04 06:39–06:56 实机窗口的结果**：导出 exe 两次启动都到标题，帧率 45–97 fps；两次启动/退出后四个存档逐字节未变（`<sample_HR198>.hnt` = `69392be8…42e5e2`）。**但没有到达存档选择画面**——把 `qt-config.ini` 的 `keyboard_enabled` 改为 `true` 后，`C`(=A) 仍无法把 "PRESS A" 推进到主菜单，每次按 A 都重播片头。所以下面 U1/U3 仍然只能由你手点。

| 编号 | 事项 | 为什么只能你做 | 产出 |
|---|---|---|---|
| U1 | 编辑器实机验证：打开道具/装备页，改一个道具数量并存回，进游戏确认 | 存档选择必须手点；键盘自动化在 30 分钟里不可靠 | 录屏 30–60s |
| U2 | DLC 页验证：用 `export-dlc-table.mjs` 生成 `MHGU_DLC.txt` 后能否列出 166 条任务 | 同上 | 截图 |
| U3 | 存档选择 → 载入 HR198 存档，确认改名/数值生效 | 同上 | 录屏 |
| U4 | 覆盖率讲解素材：`check.mjs` 全绿 + `canonical-metric.mjs` 打印 58.0% | 需在镜头前跑一次 | 终端录屏 |
| U5 | 怪物机制演示（可选）：状态机/派发表与游戏内动作对照 | 需要实机 | 录屏 |

> 记录在此即可；等你要录的时候按表逐条走。**不要再派"自动按键驱动编辑器"的实机尝试**，这条路已经用掉一个窗口且没有产出。

## 四、接下来一段的工作顺序

| 阶段 | 内容 | 执行者 |
|---|---|---|
| A | 第二波关联审查（5 个切片）→ 回收、复核、处置 | 子代理 + 主会话复核 |
| B | 发布就绪四切片（仓库卫生 / 入口文档 / 工具依赖 / 数据许可） | 子代理 |
| C | 按 B 的结论补文档：`README` 首屏、工具依赖表、许可声明 | 主会话 |
| D | 继续审查未覆盖文档簇（`analysis/fields`、`reference`、`history`） | 子代理 |
| E | 把 U1–U5 的"需要你"清单固化进 `HANDOFF.md` 的"下一步" | 主会话 |

## 五、判定标准

- 发布就绪 = 陌生人能在**没有游戏镜像**的前提下：看懂结论、跑通不依赖镜像的工具、知道哪些数字需镜像才能复核、不误拿到不该公开的数据。
- 每条"已具备"必须有命令或 artifact 支撑；没有的写进"待补"。
