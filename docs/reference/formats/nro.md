# NRO0 / MOD0：Switch ARM32 独立插件二进制格式与挂钩安全规范

本文档记录 Nintendo Switch ARM32（ARMv7-A）`NRO0`/`MOD0` 独立内容插件容器格式、ELF32 `PT_DYNAMIC` 符号与重定位布局，以及面向 MHGU 1.4.0（`main.140.flat.bin`，`flat_off = vaddr + 0x100`，`.text < 0x013f1dec`）的 ARM32 内联跳板与虚表槽覆写安全规程。

- 洁净室解析器与审计工具：[MHGU/tools/mhgu/nro.mjs](../../../tools/mhgu/nro.mjs)
- 双轨正负对照自测：[MHGU/tools/mhgu/nro.selftest.mjs](../../../tools/mhgu/nro.selftest.mjs)
- 规范来源与鸣谢：Switchbrew 公开 `NRO` / `MOD0` 格式文档、ARM AAELF32 / ARMv7-A 架构参考手册，以及 MHGU Switch 独立插件生态研究。

证据分级：`[C]` 一手字节/机器码实测验证；`[B]` 基于规范与多样本交叉推导。

---

## 1. `NRO0` 容器头（`0x80` B，小端） `[C]`

Switch `NRO0` 镜像采用与运行时虚拟地址一致的扁平内存布局（基址 `0x0`，文件偏移即相对镜像偏移）。前 `0x80` 字节位于 `.text` 段起始处：

| 偏移 | 类型 | 字段 | 说明与校验要求 |
|---|---|---|---|
| `+0x00` | `u32` | `startInstruction` | 入口跳转指令（如 `b +0x80` `0xea00001e`，或未用时为 `0`） |
| `+0x04` | `u32` | `mod0Offset` | 相对镜像基址 `0x0` 的 `MOD0` 头偏移（须 `>= 0x80` 且不越界；实测链接脚本未对齐时可能位于非 4B 对齐偏移，如 `0x59b29`） |
| `+0x08` | `u8[8]` | `startPadding` | 保留填充（通常全 0） |
| `+0x10` | `char[4]` | `magic` | 固定魔数 `"NRO0"`（`0x304f524e`） |
| `+0x14` | `u32` | `version` | 格式版本号，标准为 `0` |
| `+0x18` | `u32` | `size` | `NRO0` 镜像总字节数（须 `>= 0x80` 且 `<= fileSize`） |
| `+0x1c` | `u32` | `flags` | 标志位（通常 `0`） |
| `+0x20` | `{u32, u32}` | `text` | `.text` 段 `{ offset, size }`（非空时通常从 `0x0` 起且 `size >= 0x80`） |
| `+0x28` | `{u32, u32}` | `ro` | `.rodata` 段 `{ offset, size }` |
| `+0x30` | `{u32, u32}` | `data` | `.data` 段 `{ offset, size }` |
| `+0x38` | `u32` | `bssSize` | 运行时 `.bss` 大小（镜像总内存占用 `size + bssSize`） |
| `+0x3c` | `u32` | `reserved3c` | 保留字段 |
| `+0x40` | `u8[32]` | `buildId` / `moduleId` | 32 字节模块标识（常填 ELF SHA-256 或 GNU Build ID 零填充） |
| `+0x60` | `u32` | `dsoHandleOffset` | 可选 DSO 句柄偏移（`0` 或 `<= size + bssSize`） |
| `+0x64` | `u32` | `reserved64` | 保留字段 |
| `+0x68` | `{u32, u32}` | `apiInfo` | 可选 `.api_info` 区间 `{ offset, size }` |
| `+0x70` | `{u32, u32}` | `dynstr` | 头内可选 `.dynstr` 区间（许多插件填 `0, 0`，以 `MOD0 -> PT_DYNAMIC` 为准） |
| `+0x78` | `{u32, u32}` | `dynsym` | 头内可选 `.dynsym` 区间（同上） |

### 1.1 段界与尾段硬校验（Fail-Closed）

1. `.text` / `.ro` / `.data` 三段均须满足 `offset + size <= header.size`，且不得从 `(0x0, 0x80)` 内起始；
2. 非空段之间严禁重叠，且须保持 Switch 规范单调顺序 `text.end <= ro.offset`、`ro.end <= data.offset`；
3. 若文件总长度大于 `header.size`，仅当 `header.size` 处存在 Switchbrew `"ASET"` 资产尾段魔数时合法，其余未声明尾部字节一律拒收。

---

## 2. `MOD0` 结构（至少 `0x1c` B，位于 `mod0Offset`） `[C]`

`MOD0` 中除魔数外，全部偏移字段均为**相对 `mod0Offset` 自身的有符号 32 位偏移**（`resolved = mod0Offset + rel`）：

| 相对偏移 | 类型 | 字段 | 解析公式与边界 |
|---|---|---|---|
| `+0x00` | `char[4]` | `magic` | 固定魔数 `"MOD0"`（`0x30444f4d`） |
| `+0x04` | `s32` | `dynamicRel` | `dynamicOffset = mod0Offset + dynamicRel`，须落在 `[0x80, size - 8]` |
| `+0x08` | `s32` | `bssStartRel` | `bssStart = mod0Offset + bssStartRel` |
| `+0x0c` | `s32` | `bssEndRel` | `bssEnd = mod0Offset + bssEndRel`，须满足 `bssStart <= bssEnd <= size + bssSize` |
| `+0x10` | `s32` | `ehFrameHdrStartRel` | `ehFrameHdrStart = mod0Offset + ehFrameHdrStartRel` |
| `+0x14` | `s32` | `ehFrameHdrEndRel` | `ehFrameHdrEnd = mod0Offset + ehFrameHdrEndRel`（`<= size`） |
| `+0x18` | `s32` | `runtimeModuleRel` | `runtimeModuleOffset = mod0Offset + runtimeModuleRel`（`<= size + bssSize`） |

> 注：`.data` 末尾页对齐时，`bssStart` 可能落在 `.data` 尾部页内（如 `0x55358`），而 `bssEnd` 精确等于 `size + bssSize`（如 `0x564c4`），均属合法链接布局 `[C]`。

---

## 3. ELF32 `PT_DYNAMIC`、符号表与 ARM32 重定位 `[C]`

自 `dynamicOffset` 起按每条 8 字节 `{ s32 d_tag, u32 d_val }` 顺序读取，直至遇到 `DT_NULL (0)` 终止（未遇 `DT_NULL` 视为截断异常）。

### 3.1 关键动态标签

| 标签 | 数值 | 含义 |
|---|---|---|
| `DT_HASH` | `4` | SysV 哈希表 `{ u32 nbucket, u32 nchain, u32 bucket[nbucket], u32 chain[nchain] }`，其中 **`nchain` 即 `.dynsym` 总条目数** |
| `DT_GNU_HASH` | `0x6ffffef5` | GNU 哈希表 `{ u32 nbuckets, u32 symoffset, u32 bloomSize, u32 bloomShift, ... }`；取最大桶索引沿 `chains` 步进至最低位 `bit0 == 1` 处得到 `symCount = idx + 1` |
| `DT_STRTAB` / `DT_STRSZ` | `5` / `10` | `.dynstr` 字符串表基址与字节长度 |
| `DT_SYMTAB` / `DT_SYMENT` | `6` / `11` | `.dynsym` 符号表基址与单条步长（ELF32 固定为 `16` B） |
| `DT_REL` / `DT_RELSZ` / `DT_RELENT` | `17` / `18` / `19` | `.rel.dyn` 动态重定位表（每条 `8` B：`{ u32 r_offset, u32 r_info }`） |
| `DT_JMPREL` / `DT_PLTRELSZ` / `DT_PLTREL` | `23` / `2` / `20` | PLT 延迟/跳转槽重定位表（`DT_PLTREL = 17` 表示 `DT_REL` 8B 条目） |
| `DT_RELCOUNT` | `0x6ffffffa` | 连续前置 `R_ARM_RELATIVE` 条目计数优化提示 |

### 3.2 `Elf32_Sym`（16 B）导出/导入分类规则

每条符号结构为 `{ u32 st_name, u32 st_value, u32 st_size, u8 st_info, u8 st_other, u16 st_shndx }`，其中 `bind = st_info >> 4`（`0=LOCAL`, `1=GLOBAL`, `2=WEAK`），`type = st_info & 0xf`（`0=NOTYPE`, `1=OBJECT`, `2=FUNC`, `3=SECTION`）：

- **索引 `0` (`STN_UNDEF`)**：空哨兵项，跳过；
- **导出符号（Exports）**：`st_shndx != 0` 且 `bind` 为 `GLOBAL (1)` 或 `WEAK (2)`；
- **本地节符号（Local Symbols）**：`st_shndx != 0` 且 `bind == LOCAL (0)`（如链接器保留的空名 `STT_SECTION`），**不计入公开导出接口**；
- **未定义导入符号（Undefined Imports）**：`st_shndx == 0`（由宿主插件加载器解析的外部 API 符号）。
- **无哈希表 fail-closed 规则**：若存在 `DT_SYMTAB` 但缺少 `DT_HASH`/`DT_GNU_HASH`，仅在 NRO 头 `headerDynsym.offset === DT_SYMTAB`（尺寸整除 `16`）或 `DT_STRTAB > DT_SYMTAB` 时推导符号数；若仍无法定界（`hashSource === 'NONE'`）或伪造 `headerDynsym.offset !== DT_SYMTAB`，或存在 `r_sym !== 0` 而无 `DT_SYMTAB`/超出 `symbols.length`，解析器强制抛错阻断（防止白名单静默绕过）。

### 3.3 常见 ARM32 重定位类型（`r_sym = r_info >>> 8`, `r_type = r_info & 0xff`）

| `r_type` | 名称 | 语义 | 插件 ABI 审计要点 |
|---|---|---|---|
| `23` | `R_ARM_RELATIVE` | `*r_offset += imageBase` | 镜像内自定位（`r_sym == 0`），最安全、最常见 |
| `21` | `R_ARM_GLOB_DAT` | GOT 数据符号地址填充 | 引用全局导出/导入对象地址 |
| `22` | `R_ARM_JUMP_SLOT` | PLT 函数调用槽（`DT_JMPREL`） | 外部函数导入调用入口，对应 `imports` 列表 |
| `2` | `R_ARM_ABS32` | `*r_offset += S`（32 位绝对符号地址） | 多见于静态表指针；应核查是否意外引入未预期外部符号 |

---

## 4. ARM32 内联挂钩与虚表槽覆写安全规程 `[C]`

MHGU 1.4.0 扁平镜像 `main.140.flat.bin` 满足：

- 偏移换算：`flat_offset = vaddr + 0x100`
- 代码段界：`.text` 有效挂钩区间位于 **`[0x100, 0x013f1dec)`**（显式拒收 NSO 头部 `0x0..0xff` 与 NULL 指针），ARM32 指令固定 4 字节对齐

标准 ARM32 绝对跳转内联挂钩（`ldr pc, [pc, #-4]; .word detour_addr`）需**覆写目标入口连续 8 字节（`word0` 与 `word1`）**。写钩前必须通过 `checkArm32HookSafety` 全部 fail-closed 审查：

### 4.1 必拦险区

1. **对齐、段界与空槽失配（`UNALIGNED_VADDR` / `OUT_OF_TEXT_RANGE` / NULL 虚表槽）**：
   - `vaddr` 非 4 字节对齐，或 `[vaddr, vaddr + 8)` 越出 `[0x100, 0x013f1dec)`（含 NSO 头部 `0x0..0xff`），严禁写入；`checkVtableSlot` 显式拒收空指针槽 `targetVaddr === 0`。
2. **版本指纹字节失配（`EXPECTED_WORD0_MISMATCH` / `EXPECTED_WORD1_MISMATCH`）**：
   - 目标 `word0`/`word1` 与预期基线机器码不一致，说明版本偏移漂移或已被其它插件改写，立即中止。
3. **4 字节空桩 / 尾跳 / 间接跳险区（`BX_LR_STUB_4B` / `RETURN_STUB_4B` / `TAIL_BRANCH_THUNK_4B` / `INDIRECT_BRANCH_STUB_4B`）——高危！**：
   - MHGU 1.4.0 大量基类空虚函数或单指令尾跳 thunk（如 `0x6bbd8` `bx lr`、`0x2a1d8c` `b 0x53a1dc` 或 `bx r0`）仅占 4 字节，紧邻 `vaddr + 4` 处即是**另一个完全不同的函数或相邻虚表槽目标**！
   - 典型实证 `[C]`：`0x6bbd8` 为 `0xe12fff1e`（`bx lr`，`base_sh01` 虚表 `0x1755508` 槽 37 `+0x94`），而紧邻的 `0x6bbdc` 即为 `0xe3011053`（`movw r1, #0x1053`，槽 39 `+0x9c` 的函数入口）；`0x2a1d8c` 为 `0xea0a6112`（`b 0x53a1dc`），紧邻 `0x2a1d90` 为 `0xe92d4070`（`push {r4, r5, r6, lr}`）。
   - **直接写入 8B 跳板必定踩坏 `vaddr + 4` 的相邻函数！** 上述 4 类短桩统一推荐 **`use-vtable-slot-overwrite`**（用 `checkVtableSlot` 核实虚表地址、槽偏移与原始目标），严禁做 8B 内联跳板。
4. **前两条指令 PC 相对寻址与序言写 PC 险区（`PC_RELATIVE_INSTRUCTION` / `PC_WRITE_IN_PROLOGUE`）**：
   - 若 `word0` 或 `word1` 包含依赖 `PC = vaddr + 8` 的指令——包括：
     - 字面量/向量批量加载：`ldr/ldrb/ldrh/ldrd rX, [pc, #±imm]`、`vldr sX/dX, [pc, #±imm]`、`vldmia/vldm pc, ...`（`vldm-pc`）；
     - PC 相对算术：`add/sub/mov rX, pc, ...`、`add rX, rY, pc`；
     - 相对跳转：`b<cc>`、`bl<cc>`、`blx <imm>`；
     - 或前两条指令直接写 `pc`（如 `ldrh pc, [r0]`、`ldrd lr, [r0]` 触发 `PC_WRITE_IN_PROLOGUE`）；
   - 将原指令按原字节搬迁到跳板缓冲区会因 `PC` 改变而读取错误地址或跳飞；必须由跳板引擎重定位 PC 相对操作数，或改选无 PC 相对指令的合法挂钩点。

### 4.2 正负对照示例（MHGU 1.4.0 `main.140.flat.bin` `[C]`）

| 目标 | `word0` | `word1` | 审计结论 | 推荐策略 |
|---|---|---|---|---|
| `0x6bbd8`（`base_sh01` vt `0x1755508 + 0x94`） | `0xe12fff1e` (`bx lr`) | `0xe3011053` (`movw r1, #0x1053`) | **UNSAFE (`BX_LR_STUB_4B`)** | 改用虚表槽覆写（`vtable-check` 通过） |
| `0x11998b0`（`uPlayerQuest07` vt `0x174cf64 + 0x324`） | `0xe92d4010` (`push {r4, lr}`) | `0xe24dd008` (`sub sp, sp, #0x8`) | **SAFE** | 可直接 8B 内联挂钩或虚表槽覆写 |

---

## 5. CLI 快速用法

```bash
# 1. 解析 NRO0 插件并检查导出/导入白名单（违规退出码 1）
node MHGU/tools/mhgu/nro.mjs inspect plugin.nro --allow-export forge_onLoad,forge_onInit --allow-import forge_hook_create,forge_log

# 2. 审计 MHGU 1.4.0 挂钩点（存在险区或指纹失配退出码 1）
node MHGU/tools/mhgu/nro.mjs hook-check main.140.flat.bin 0x11998b0:0xe92d4010:0xe24dd008 0x6bbd8

# 3. 核验虚表槽指针与目标入口指令
node MHGU/tools/mhgu/nro.mjs vtable-check main.140.flat.bin 0x1755508 0x94 0x6bbd8

# 4. 运行双轨自测（零外部文件合成轨 + 可选私有实测轨）
node MHGU/tools/mhgu/nro.selftest.mjs
```
