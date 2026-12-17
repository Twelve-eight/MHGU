# DEVLOG.md — MHGU Item Box V9 Forge PC 0.7 Plugin

## 2026-12-17 — 初始构建与零锚定金鱼盲审收口

### 初版实现
- 基于 `forge/itembox-v7/` 与 `patch/1.4.0{,-core-170w}.pchtxt` 完成 `generate-v9-sites.mjs`、`sites_v9_170w.h`、`sites_v9_210w.h`、`itembox_v9.c`、`build.bat` 与 Fake-Host + ARM32 离线仿真测试；静态 `is_block` 模型与实机 `boxprobe-20261024.txt` `123/123` 零差异；170w（128 clones + 1 getter）与 210w（133 clones + 1 getter）均 0 skip 通过。

### 零锚定金鱼盲审（0 Blocker / 4 Major / 6 Minor）全量修复
- **Major-1**：限制 PIC 配对仅允许无条件 `(w >> 28) == 0xEu` 的 `ldr`，防止条件字面量加载误折叠。
- **Major-2**：收紧 `is_orig_block_splitter` 为 `is_orig_fallthrough_splitter`，拒绝无条件 `b`/`bx`/`ldm pc`/`ldr pc`，补全 `svc` 与条件 `dp_pc`。
- **Major-3**：Windows 端全面切换 `GetModuleHandleExW` + `MultiByteToWideChar(CP_UTF8)` + `_wmkdir`/`_wfopen`，彻底解决中文路径及改名/`.live` 目录下 `ENABLE` 静默失效问题。
- **Major-4**：`fake_host.c` 扩充 Phase D1/D2（回滚）、E1/E2（`pc_hazard`/`INTERNAL_ENTRY_VIOLATION` 负控）、F1/F2（UTF-8 中文路径与改名 `.live`）；`verify-itembox-v9-forge.mjs` 扩充 `0x198CC8`/`0x198D24`/`0x667EDC`/`0x19B430` 动态克隆执行与 Thumb 位断言。
- **Minor 1–6**：补拦 `LDC2`/`STC2` 与 `STRD r14`、收紧 `merge_spans` 为严格内部目标 `>`、`forge_onInit` 入口空指针检查、先禁后启压缩半启用窗口、原子 CAS 首次命中标志、`build.bat` 环境变量覆盖与 `README.md` 运行期禁勾警示。

### 终验结果 `[C]`
- MSVC x64 `/O2 /MT /W4 /WX`：0 警告，0 错误。
- `fake_host.exe` Phases A..F2 + `verify-itembox-v9-forge.mjs`（170w & 210w）：全绿退出码 `0`。
- 真机 Forge PC 0.7 实机运行态标记 `[U]` 待授权实机窗口验证。
