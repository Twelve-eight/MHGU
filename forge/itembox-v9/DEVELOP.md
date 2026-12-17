# DEVELOP.md — MHGU Item Box V9 Forge PC 0.7 Plugin

## 1. 设计与宿主契约
- 对接 `Forge PC 0.7`（`FORGE_PC_VERSION 0.7.0`，头文件 `forge_pc.h` / `mod_host_api.h`），仅依赖 `KERNEL32.dll`（`/MT` 静态链接），导出 `forge_setApi` / `forge_onLoad` / `forge_onInit` / `forge_onUnload`。
- 双变体同源编译：`-DV9_VARIANT_170W`（170 字核心，对齐 `patch/1.4.0-core-170w.pchtxt`）与 `-DV9_VARIANT_210W`（210 字完整，对齐 `patch/1.4.0.pchtxt`），容量 getter `0x198F04` 统一返回 `GETTER_VALUE = 0xBB8u`（3000 格 = 30 满页）。

## 2. ARM32 重定位与超块合并机制
1. **固定点 SESE 超块合并 (`merge_spans`)**：当一个克隆块内的分支跳入另一已补丁基本块内部 `(B, last]`（如 Sort Guard `0x199BB0..0x199BEC` 与 6 处 Item Set UI 8 字循环），自动合并为单一单入单出超块。
2. **内部入口与外部跳入守卫**：
   - 构建期 `generate-v9-sites.mjs` 扫描全 `.text` 证明所有 128/133 个克隆块 `(B, last]` 外部跳入为 `0`。
   - 运行期 `is_orig_fallthrough_splitter` 仅允许存在 `pc + 4` 顺序穿透/返回的前驱指令（`bl`/`blx`/`svc`/条件分支等），拒绝无条件 `b`/`bx`/`ldm pc`/`ldr pc`，确保内部基本块均由块内前驱闭合。
3. **ARM32 分支与 2-word 绝对桩重定位**：
   - 块内 `b<cond>`/`bl<cond>` 目标落于 `[B, last + 4]` 保持精确相对偏移（含直落 `last + 4` return veneer）。
   - 块外目标在 return veneer 后分配去重 2-word 桩 `0xE51FF004 (ldr pc, [pc, #-4]); .word target_abs`，保留原 `cond`/`L` 位；块外 `bl<cond> stub` 置 `LR = clone + (k + 1) * 4`，AOT 目标返回后经宿主 fallback 回到 JIT 克隆续跑。
4. **字面量与 PIC 配对**：
   - 仅当加载指令为无条件 `(w >> 28) == 0xEu` 时允许配对无条件 `ldr rT, [pc, rD]`（支持跨寄存器如 Quest Reward `ldr r0,[pc,#imm]; ...; ldr r5,[pc,r0]`，前提 `rD` 在紧随非目标指令被无条件覆写且不读 `rD`）；条件字面量加载只做独立池重定位。
5. **Windows UTF-8 路径与回滚安全**：
   - 使用 `GetModuleHandleExW` + `GetModuleFileNameW` + `MultiByteToWideChar(CP_UTF8, ...)` 与 `_wmkdir`/`_wfopen`，原生兼容中文路径、改名目录与 `.live` 副本。
   - 两阶段 Dry-run → Install；创建 hook 先置禁用、100% 成功后统一启用；任意失败全量回滚并清零 `s_group_count`；首次命中标志使用原子 CAS。

## 3. 离线自测矩阵 (`tests/`)
- `tests/fake_host.c`：真实 `LoadLibraryA` 加载双 DLL，覆盖 Phase A (Dry-run)、B (Install)、C (字节不匹配 fail-closed)、D1/D2 (中途 `mem_alloc=0` 与 getter `hook_create=NULL` 全量回滚)、E1/E2 (`pc_hazard` 与 `INTERNAL_ENTRY_VIOLATION` 负控)、F1/F2 (UTF-8 中文路径与改名 `.live` 自定位)。
- `tests/verify-itembox-v9-forge.mjs`：挂载未打补丁原版 `main.140.flat.bin` (`MAIN_BASE = 0x00653000`) 逐条执行 DLL 导出的 JIT 克隆机器码、return veneer、外部 2-word 桩与 PIC 池。
