# MHGU Item Box Expansion V9 — Forge PC 0.7 Plugin

将 MHGU 1.4.0 **Item Box Expansion V9（30 满页 / 3000 格 = `0xBB8`）** 适配为重编译 PC 版的 **Forge PC 0.7** 原生插件，提供两个构建产物（**二选一安装，不可同时启用**）：

1. **170w 核心版（推荐）**：`dist\mods\0100770008DD8000\ItemBoxV9\plugins\itembox_v9.dll`
   - 对应 `MHGU/patch/1.4.0-core-170w.pchtxt`（170 个 ARM32 指令字，Yuzu 实机验证核心）。
   - 含 3000 格全尺寸 A/B/C/D 内存布局、容量 getter 返回 `0xBB8`、Sort Guard（防 `id==0`/`id>=2991`/超 99 溢出）、23 处任务报酬快照 `0x2EE0`、道具组合上限 24→14、预览 NULL 清空及 Mode 2/3 列表禁用 15–16 行。
2. **210w 完整版**：`dist\mods\0100770008DD8000\ItemBoxV9-Full210w\plugins\itembox_v9_210w.dll`
   - 对应 `MHGU/patch/1.4.0.pchtxt`（210 个 ARM32 指令字）。
   - 在 170w 核心版基础上，额外覆盖 Mode 0（装备组合）与 Mode 1（登录/重命名组合）的 5 处内联列表循环（全部 4 个模式统一禁用第 2 页 15–16 行）。

> **重要提醒**：
> - **存档格式变更**：V9 存档（3000 格 + 14 个道具组合）与原版（2300 格 + 24 组合）及 V7（2992 格）不兼容。启用前请**备份原版存档**，并使用 `MHGU/tools/migrate-save.html` 或 `MHGU/tools/migrate-save-v7.mjs` 迁移至 V9 格式。
> - **热重载关闭**：JIT 克隆页不可复写复用，请在 `forge.ini` 中保持 `[plugins] hot_reload = false`。
> - **禁止运行中禁用本插件**：游戏运行中切勿在 Forge 菜单的 Mods 列表取消勾选本插件——部分卸载或取消钩子会破坏 3000 格 `cItemBox` 内存布局一致性并导致存档损坏。
> - **中文路径与目录改名**：插件自动通过宽字符 Win32 API 定位自身目录（支持中文路径、改名模组目录及 Forge `.live` 热重载副本），`ENABLE` 与 `itembox_v9.txt` 均读写于该插件所在模组根目录。
> - **实机验证状态 `[U]`**：当前已完成 MSVC x64 编译、全 `.text` 外部跳入点扫描、C Fake-Host 全量正反控制（Dry-run / Install / 回滚 / 负控拒收 / UTF-8 中文路径与改名目录）及基于真实导出克隆字节的 ARM32 仿真执行验收；真机 Forge PC 0.7 PC 导出运行期实机加载待实机窗口验证 `[U]`。

## 相比 V7 插件的核心升级

| 能力 | itembox-v7 | itembox-v9 |
|---|---|---|
| 道具箱容量 | 2992 (`0xBB0`)，B/C 未扩容 | **3000 (`0xBB8`)，30 满页，A/B/C/D 全扩容** |
| 补丁规模 | 123 字（纯 `movw`/`cmp`） | **170 字核心版 / 210 字完整版**（含 Sort Guard、23 处 Quest Reward、Item Set UI） |
| `b<cond>` / `bl<cond>` | `pc_hazard` 直接拒收 | **完整重定位**：块内分支保持精确偏移；块外分支/调用分配去重 2-word 绝对跳转桩（`bl` 自动返回 JIT 克隆继续执行） |
| 跨基础块分支（Sort Guard / Item Set 循环） | 不支持 | **不动点超块合并**（SESE super-block merge）+ 运行期内部入口审计（fail-closed） |
| PIC 字面量对 | 仅 `ldr rD,[pc,rD]` | 扩展支持 `ldr rT,[pc,rD]`（如 Quest Reward `ldr r5,[pc,r0]`，前提 `rD` 在下条无条件覆写） |
| 失败语义 | All-or-nothing 回滚 | 两阶段 Dry-run → Install + 任意异常/hazard 全量回滚（0 skip 才激活） |

## 启用与 Dry-Run 门禁（`ENABLE`）

插件启动时始终执行完整校验并写出日志：
- 170w：`<game>\mods\0100770008DD8000\ItemBoxV9\itembox_v9.txt`
- 210w：`<game>\mods\0100770008DD8000\ItemBoxV9-Full210w\itembox_v9.txt`

默认（无 `ENABLE` 文件）仅运行 **Dry-run**，不安装任何 hook、不修改游戏行为。确认日志末尾出现 `dry run OK: all 170 patch lines covered`（或 `210`）且已备份/迁移存档后，在同级目录新建空文件 **`ENABLE`**：

```text
<game>\mods\0100770008DD8000\ItemBoxV9\ENABLE
```
（若使用 210w 完整版，则为 `ItemBoxV9-Full210w\ENABLE`。）

下次启动时插件会先执行完整 Dry-run，确认 100% 通过后才进入 Install 阶段，最终输出 `ACTIVE: all 170 patch lines covered`（或 `210`）。

## 重新生成站点表与编译

```cmd
set TEMP=G:\tmp
set TMP=G:\tmp
cd /d "G:\omp works\MHGU\forge\itembox-v9"
node generate-v9-sites.mjs
build.bat
```

## 离线自测（Fake-Host + ARM32 执行仿真）

1. 编译并运行 `tests\fake_host.c`，真实 `LoadLibrary` 加载 `itembox_v9.dll` 与 `itembox_v9_210w.dll`，挂载真实 `MHGU-private\main.140.flat.bin`（`main` 基址 `0x00653000`），验证 Dry-run 与 Install 两阶段均 `0 skipped`、`0 pc_hazard`、`0 internal-entry violation`，并导出全部 JIT 克隆缓冲与 Hook 表。
2. 运行 `node tests\verify-itembox-v9-forge.mjs`，在**未打补丁的原版** `main.140.flat.bin`（基址 `0x00653000`）上，通过真实 DLL 导出的 Hook 表与 JIT 克隆字节执行完整 ARM32 仿真：
   - `getCapacity() == 3000`（`0xBB8`）与扫描边界（slot 0/1/2998/2999）
   - `Sort_A_to_B` / Sort Guard（正常 + 恶意 `id=0`、`id=2991`、`id=4095`、`count<=0`、`count=127` 钳制至 99，零越界）
   - `Save_Serialize` / `Save_Deserialize` 3000 格 + 14 组合精确往返至 `charOff+10175`
   - Quest Reward `0x667DC0` / `0x667F8C`（含 `ldr r5,[pc,r0]` PIC 重定位与 23 处 `0x2EE0`）快照/还原 slot 2999
   - Item Set UI `0x714A5C`、`0x72874C`（`0x7287F0` 外部 `beq` 桩）、`0x3E9500`（`cmp r4,#14`）、以及 `0x72884C`（Mode 2/3）与全部 5 处 Mode 0/1 8 字循环（valid `0..13` 与 NULL `14..15`，实测 `bl 0x13EFE3C` / `bl 0x13EFDAC` 经 2-word 绝对桩调用并正确返回 JIT 克隆块）
