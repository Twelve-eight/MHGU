/* fake_host.c: Offline Forge PC 0.7 fake host that dynamically loads the real compiled
 * itembox_v9.dll (170w) and itembox_v9_210w.dll (210w), mounts MHGU-private/main.140.flat.bin
 * at MAIN_BASE = 0x00653000, validates:
 *   Phase A: Dry-run gate (no ENABLE -> 0 hooks, 0 allocs)
 *   Phase B: Full install (ENABLE present -> all hooks active, callback verification, JSON dump)
 *   Phase C: Fail-closed word-mismatch control (1-word corruption -> 0 hooks, 0 allocs)
 *   Phase D: Mid-install failure rollback (D1: 10th mem_alloc fails; D2: getter hook_create fails)
 *   Phase E: Negative rejections (E1: pc_hazard bx r0; E2: INTERNAL_ENTRY_VIOLATION in super-block)
 *   Phase F: UTF-8 Chinese path + self-locating renamed Chinese mod folder + Forge `.live` copy
 *
 * SPDX-License-Identifier: MIT
 */
#define _CRT_SECURE_NO_WARNINGS
#define WIN32_LEAN_AND_MEAN
#include <windows.h>

#include <direct.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <wchar.h>

#include "forge_pc.h"

#define MAIN_BASE 0x00653000u
#define MAIN_SIZE 0x02147000u
#define TEXT_END  0x013F1DECu
#define JIT_BASE  0x50000000u
#define JIT_CAP   (1024u * 1024u)
#define MAX_HOOKS 512u
#define MAX_ALLOCS 512u

struct ForgeHook {
    uint32_t target;
    ForgeHookPre pre;
    ForgeHookPost post;
    void* user;
    bool enabled;
};

typedef struct AllocRec {
    uint32_t addr;
    uint32_t size;
} AllocRec;

/* Guest image & JIT arena */
static uint8_t* g_flat = NULL;
static size_t g_flat_len = 0;
static uint8_t* g_main_mem = NULL; /* points to g_flat + 0x100 */
static uint32_t g_main_img_size = 0;
static uint8_t* g_is_block = NULL; /* 1 byte per 4-byte word in [0..TEXT_END) */

static uint8_t g_jit_mem[JIT_CAP];
static uint32_t g_jit_cursor = 0;
static AllocRec g_allocs[MAX_ALLOCS];
static uint32_t g_alloc_count = 0;
static uint32_t g_alloc_attempts = 0;

/* Fault injection knobs */
static uint32_t g_fail_alloc_on = 0;
static uint32_t g_fail_hook_target = 0;

static struct ForgeHook g_hooks[MAX_HOOKS];
static uint32_t g_hook_count = 0;

static char g_mods_dir[1024];
static uint32_t g_log_errors = 0;
static uint32_t g_log_warns = 0;
static bool g_saw_dry_ok = false;
static bool g_saw_active = false;
static bool g_saw_zero_skips = false;
static bool g_saw_int_violation = false;
static bool g_saw_not_cloned = false;
static bool g_saw_rollback = false;
static char g_summary_line[512];
static char g_reloc_line[512];
static char g_unload_line[512];

static uint32_t rd32_main(uint32_t vaddr)
{
    uint32_t w = 0;
    memcpy(&w, g_main_mem + vaddr, 4u);
    return w;
}

static bool is_term_or_call(uint32_t w, bool* is_blx_reg)
{
    const uint32_t cond = w >> 28;
    const uint32_t cls = (w >> 25) & 7u;
    *is_blx_reg = false;
    if (cond == 0xFu) {
        return cls == 5u;
    }
    if (cls == 5u) {
        return true;
    }
    if ((w & 0x0FFFFFF0u) == 0x012FFF10u) {
        return true; /* bx */
    }
    if ((w & 0x0FFFFFF0u) == 0x012FFF30u) {
        *is_blx_reg = true;
        return true; /* blx reg */
    }
    if (cls == 4u && (w & (1u << 20)) != 0 && (w & 0x8000u) != 0) {
        return true; /* ldm/pop {..., pc} */
    }
    if ((cls == 2u || (cls == 3u && (w & 0x10u) == 0)) && (w & (1u << 20)) != 0 &&
        ((w >> 12) & 0xFu) == 0xFu) {
        return true; /* ldr pc, [...] */
    }
    if ((cls == 0u || cls == 1u) && ((w >> 12) & 0xFu) == 0xFu) {
        const uint32_t op = (w >> 21) & 0xFu;
        if (cls == 1u && ((w >> 20) & 0x1Bu) == 0x10u) {
            return false;
        }
        if (op >= 8u && op <= 11u) {
            return false;
        }
        if (cls == 0u && (w & 0x90u) == 0x90u) {
            return false;
        }
        return true;
    }
    return false;
}

static void build_is_block_table(void)
{
    const uint32_t nwords = TEXT_END >> 2;
    uint32_t i;

    g_is_block = (uint8_t*)calloc(nwords, 1u);
    if (!g_is_block) {
        fprintf(stderr, "OOM allocating is_block table\n");
        exit(2);
    }
    g_is_block[0] = 1u;
    for (i = 0; i < nwords; i++) {
        const uint32_t v = i * 4u;
        const uint32_t w = rd32_main(v);
        const uint32_t cond = w >> 28;
        const uint32_t cls = (w >> 25) & 7u;

        if (cond == 0xEu && cls == 4u && ((w >> 20) & 0x1Fu) == 0x12u &&
            ((w >> 16) & 0xFu) == 13u && (w & 0x4000u) != 0) {
            g_is_block[i] = 1u;
        }

        if (cond != 0xFu && cls == 5u) {
            int32_t imm24 = (int32_t)(w & 0x00FFFFFFu);
            uint32_t tgt;
            const bool is_link = ((w >> 24) & 1u) != 0;
            if ((imm24 & 0x00800000) != 0) {
                imm24 |= (int32_t)0xFF000000;
            }
            tgt = v + 8u + ((uint32_t)imm24 << 2);
            if (tgt < TEXT_END && (tgt & 3u) == 0) {
                g_is_block[tgt >> 2] = 1u;
            }
            if (i + 1u < nwords && (is_link || cond != 0xEu)) {
                g_is_block[i + 1u] = 1u;
            }
        } else if (cond == 0xFu && cls == 5u) {
            int32_t imm24 = (int32_t)(w & 0x00FFFFFFu);
            uint32_t h = (w >> 24) & 1u;
            uint32_t tgt;
            if ((imm24 & 0x00800000) != 0) {
                imm24 |= (int32_t)0xFF000000;
            }
            tgt = v + 8u + ((uint32_t)imm24 << 2) + h * 2u;
            if (tgt < TEXT_END && (tgt & 3u) == 0) {
                g_is_block[tgt >> 2] = 1u;
            }
            if (i + 1u < nwords) {
                g_is_block[i + 1u] = 1u;
            }
        } else {
            bool is_blx_reg = false;
            if (is_term_or_call(w, &is_blx_reg)) {
                if (i + 1u < nwords && (is_blx_reg || cond != 0xEu)) {
                    g_is_block[i + 1u] = 1u;
                }
            }
        }
    }
}

static void reset_host_state(void)
{
    memset(g_jit_mem, 0, sizeof(g_jit_mem));
    g_jit_cursor = 0;
    g_alloc_count = 0;
    g_alloc_attempts = 0;
    g_fail_alloc_on = 0;
    g_fail_hook_target = 0;
    g_hook_count = 0;
    g_log_errors = 0;
    g_log_warns = 0;
    g_saw_dry_ok = false;
    g_saw_active = false;
    g_saw_zero_skips = false;
    g_saw_int_violation = false;
    g_saw_not_cloned = false;
    g_saw_rollback = false;
    g_summary_line[0] = '\0';
    g_reloc_line[0] = '\0';
    g_unload_line[0] = '\0';
}

static void fake_log(ForgeLogLevel level, const char* plugin, const char* message)
{
    (void)plugin;
    if (level == FORGE_LOG_ERROR) {
        g_log_errors++;
    } else if (level == FORGE_LOG_WARN) {
        g_log_warns++;
    }
    if (strstr(message, "dry run OK: all ") != NULL) {
        g_saw_dry_ok = true;
    }
    if (strstr(message, "ACTIVE: all ") != NULL) {
        g_saw_active = true;
    }
    if (strstr(message, "[6] skips: 0 pc-hazard, 0 memory, 0 hook, 0 internal") != NULL) {
        g_saw_zero_skips = true;
    }
    if (strstr(message, "INTERNAL_ENTRY_VIOLATION") != NULL) {
        g_saw_int_violation = true;
    }
    if (strstr(message, "NOT CLONED") != NULL) {
        g_saw_not_cloned = true;
    }
    if (strstr(message, "ALL hooks rolled back") != NULL) {
        g_saw_rollback = true;
    }
    if (strstr(message, "[6] summary:") != NULL) {
        snprintf(g_summary_line, sizeof(g_summary_line), "%s", message);
    }
    if (strstr(message, "[6] relocations:") != NULL) {
        snprintf(g_reloc_line, sizeof(g_reloc_line), "%s", message);
    }
    if (strncmp(message, "unload (", 8) == 0) {
        snprintf(g_unload_line, sizeof(g_unload_line), "%s", message);
    }
}

static ForgeLogLevel fake_log_getLevel(void) { return FORGE_LOG_INFO; }

static uint32_t fake_mem_getModuleBase(const char* name)
{
    return (name && strcmp(name, "main") == 0) ? MAIN_BASE : 0u;
}

static uint32_t fake_mem_getModuleSize(const char* name)
{
    return (name && strcmp(name, "main") == 0) ? MAIN_SIZE : 0u;
}

static bool resolve_guest(uint32_t addr, uint32_t size, uint8_t** out_ptr, bool writable)
{
    if (size == 0) {
        return false;
    }
    if (addr >= JIT_BASE && addr < JIT_BASE + JIT_CAP && size <= (JIT_BASE + JIT_CAP - addr)) {
        *out_ptr = g_jit_mem + (addr - JIT_BASE);
        return true;
    }
    if (!writable && addr >= MAIN_BASE && addr < MAIN_BASE + g_main_img_size &&
        size <= (MAIN_BASE + g_main_img_size - addr)) {
        *out_ptr = g_main_mem + (addr - MAIN_BASE);
        return true;
    }
    return false;
}

static bool fake_mem_isValid(uint32_t addr, uint32_t size)
{
    uint8_t* p = NULL;
    return resolve_guest(addr, size, &p, false);
}

static bool fake_mem_read(uint32_t addr, void* out, uint32_t size)
{
    uint8_t* p = NULL;
    if (!resolve_guest(addr, size, &p, false)) {
        return false;
    }
    memcpy(out, p, size);
    return true;
}

static bool fake_mem_write(uint32_t addr, const void* data, uint32_t size)
{
    uint8_t* p = NULL;
    if (!resolve_guest(addr, size, &p, true)) {
        return false;
    }
    memcpy(p, data, size);
    return true;
}

static void* fake_mem_ptr(uint32_t addr, uint32_t size)
{
    uint8_t* p = NULL;
    return resolve_guest(addr, size, &p, false) ? (void*)p : NULL;
}

static bool fake_is_block(uint32_t addr)
{
    if (addr < MAIN_BASE || (addr & 3u) != 0) {
        return false;
    }
    {
        const uint32_t off = addr - MAIN_BASE;
        if (off >= TEXT_END) {
            return false;
        }
        return g_is_block[off >> 2] != 0;
    }
}

static ForgeHook* fake_hook_create(uint32_t target, ForgeHookPre pre, ForgeHookPost post,
                                   void* user)
{
    struct ForgeHook* h;
    if (g_fail_hook_target != 0 && target == g_fail_hook_target) {
        return NULL;
    }
    if ((!pre && !post) || !fake_is_block(target) || g_hook_count >= MAX_HOOKS) {
        return NULL;
    }
    h = &g_hooks[g_hook_count++];
    h->target = target;
    h->pre = pre;
    h->post = post;
    h->user = user;
    h->enabled = true; /* matches Forge PC default: hook starts active until disabled */
    return h;
}

static void fake_hook_enable(ForgeHook* hook, bool enabled)
{
    if (hook) {
        hook->enabled = enabled;
    }
}

static const char* fake_mods_dir(void) { return g_mods_dir; }

static uint32_t fake_mem_alloc(uint32_t size, uint32_t align)
{
    uint32_t a = align < 16u ? 16u : align;
    uint32_t pos = (g_jit_cursor + (a - 1u)) & ~(a - 1u);
    g_alloc_attempts++;
    if (g_fail_alloc_on != 0 && g_alloc_attempts == g_fail_alloc_on) {
        return 0u;
    }
    if (size == 0 || pos + size > JIT_CAP || g_alloc_count >= MAX_ALLOCS) {
        return 0u;
    }
    memset(g_jit_mem + pos, 0, size);
    g_allocs[g_alloc_count].addr = JIT_BASE + pos;
    g_allocs[g_alloc_count].size = size;
    g_alloc_count++;
    g_jit_cursor = pos + size;
    return JIT_BASE + pos;
}

static void fake_mem_free(uint32_t addr) { (void)addr; }

static const ForgeApi g_api = {
    {FORGE_PC_VERSION_MAJOR, FORGE_PC_VERSION_MINOR, FORGE_PC_VERSION_PATCH},
    (uint32_t)sizeof(ForgeApi),
    fake_log,
    fake_log_getLevel,
    fake_mem_getModuleBase,
    fake_mem_getModuleSize,
    fake_mem_isValid,
    fake_mem_read,
    fake_mem_write,
    fake_mem_ptr,
    fake_hook_create,
    fake_hook_enable,
    NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL,
    fake_mods_dir,
    "1.90",
    NULL,
    fake_mem_alloc,
    fake_mem_free,
    NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL,
    fake_is_block,
};

typedef void (*FnSetApi)(const ForgeApi*);
typedef void (*FnOnLoad)(ForgePluginInfo*);
typedef void (*FnOnInit)(void);
typedef void (*FnOnUnload)(void);

static bool load_and_run_dll_w(const wchar_t* dll_path_w, ForgePluginInfo* out_info,
                               HMODULE* out_mod, FnOnUnload* out_unload)
{
    HMODULE mod = LoadLibraryW(dll_path_w);
    FnSetApi fn_set;
    FnOnLoad fn_load;
    FnOnInit fn_init;
    FnOnUnload fn_unload;

    if (!mod) {
        fprintf(stderr, "LoadLibraryW failed (%lu)\n", GetLastError());
        return false;
    }
    fn_set = (FnSetApi)GetProcAddress(mod, "forge_setApi");
    fn_load = (FnOnLoad)GetProcAddress(mod, "forge_onLoad");
    fn_init = (FnOnInit)GetProcAddress(mod, "forge_onInit");
    fn_unload = (FnOnUnload)GetProcAddress(mod, "forge_onUnload");
    if (!fn_set || !fn_load || !fn_init || !fn_unload) {
        fprintf(stderr, "Missing Forge exports\n");
        FreeLibrary(mod);
        return false;
    }
    fn_set(&g_api);
    memset(out_info, 0, sizeof(*out_info));
    fn_load(out_info);
    fn_init();
    *out_mod = mod;
    *out_unload = fn_unload;
    return true;
}

static bool write_json_dump(const char* out_path, const char* variant, uint32_t expected_sites)
{
    FILE* f = fopen(out_path, "w");
    uint32_t i;

    if (!f) {
        return false;
    }
    fprintf(f, "{\n");
    fprintf(f, "  \"variant\": \"%s\",\n", variant);
    fprintf(f, "  \"main_base\": %u,\n", MAIN_BASE);
    fprintf(f, "  \"expected_sites\": %u,\n", expected_sites);
    fprintf(f, "  \"hook_count\": %u,\n", g_hook_count);
    fprintf(f, "  \"alloc_count\": %u,\n", g_alloc_count);
    fprintf(f, "  \"hooks\": [\n");
    for (i = 0; i < g_hook_count; i++) {
        ForgeCpu cpu;
        ForgeHookAction act;
        memset(&cpu, 0, sizeof(cpu));
        cpu.r[15] = g_hooks[i].target;
        cpu.r[14] = 0xCAFEBABEu;
        act = g_hooks[i].pre(&cpu, g_hooks[i].user);
        if (g_hooks[i].target == MAIN_BASE + 0x198F04u) {
            if (act != FORGE_HOOK_RETURN || cpu.r[0] != 0xBB8u) {
                fprintf(stderr, "FAIL: getter hook returned action=%d r0=%#x\n", (int)act,
                        cpu.r[0]);
                fclose(f);
                return false;
            }
            fprintf(f,
                    "    {\"target_abs\": %u, \"target_vaddr\": %u, \"kind\": \"getter\", "
                    "\"ret_r0\": %u}%s\n",
                    g_hooks[i].target, g_hooks[i].target - MAIN_BASE, cpu.r[0],
                    (i + 1u < g_hook_count) ? "," : "");
        } else {
            if (act != FORGE_HOOK_JUMP || cpu.thumb != 0 || cpu.r[15] < JIT_BASE ||
                cpu.r[15] >= JIT_BASE + g_jit_cursor) {
                fprintf(stderr, "FAIL: clone hook at %#x returned action=%d r15=%#x thumb=%u\n",
                        g_hooks[i].target, (int)act, cpu.r[15], cpu.thumb);
                fclose(f);
                return false;
            }
            fprintf(f,
                    "    {\"target_abs\": %u, \"target_vaddr\": %u, \"kind\": \"jump\", "
                    "\"clone_abs\": %u}%s\n",
                    g_hooks[i].target, g_hooks[i].target - MAIN_BASE, cpu.r[15],
                    (i + 1u < g_hook_count) ? "," : "");
        }
    }
    fprintf(f, "  ],\n");
    fprintf(f, "  \"clones\": [\n");
    for (i = 0; i < g_alloc_count; i++) {
        uint32_t wcount = g_allocs[i].size / 4u;
        uint32_t k;
        fprintf(f, "    {\"addr\": %u, \"size\": %u, \"words\": [", g_allocs[i].addr,
                g_allocs[i].size);
        for (k = 0; k < wcount; k++) {
            uint32_t word = 0;
            memcpy(&word, g_jit_mem + (g_allocs[i].addr - JIT_BASE) + k * 4u, 4u);
            fprintf(f, "%s%u", k == 0 ? "" : ",", word);
        }
        fprintf(f, "]}%s\n", (i + 1u < g_alloc_count) ? "," : "");
    }
    fprintf(f, "  ]\n");
    fprintf(f, "}\n");
    fclose(f);
    return true;
}

static bool file_nonempty_w(const wchar_t* path_w)
{
    FILE* f = _wfopen(path_w, L"rb");
    long sz;
    if (!f) {
        return false;
    }
    fseek(f, 0, SEEK_END);
    sz = ftell(f);
    fclose(f);
    return sz > 100;
}

static bool test_plugin_variant(const char* dll_path, const char* mod_folder, const char* variant,
                                uint32_t expected_sites, uint32_t expected_hooks,
                                const char* out_dir, const char* json_out)
{
    wchar_t dll_w[1024];
    wchar_t mod_folder_w[128];
    wchar_t out_dir_w[1024];
    char folder_path[1024];
    char enable_path[1024];
    char base_mods_dir[1024];
    HMODULE mod;
    FnOnUnload fn_unload;
    ForgePluginInfo info;

    MultiByteToWideChar(CP_UTF8, 0, dll_path, -1, dll_w, 1024);
    MultiByteToWideChar(CP_UTF8, 0, mod_folder, -1, mod_folder_w, 128);
    MultiByteToWideChar(CP_UTF8, 0, out_dir, -1, out_dir_w, 1024);

    snprintf(base_mods_dir, sizeof(base_mods_dir), "%s\\fake-mods", out_dir);
    snprintf(g_mods_dir, sizeof(g_mods_dir), "%s", base_mods_dir);
    snprintf(folder_path, sizeof(folder_path), "%s\\%s", base_mods_dir, mod_folder);
    _mkdir(base_mods_dir);
    _mkdir(folder_path);
    snprintf(enable_path, sizeof(enable_path), "%s\\ENABLE", folder_path);

    /* Phase A: Dry-run (ENABLE absent) */
    remove(enable_path);
    reset_host_state();
    if (!load_and_run_dll_w(dll_w, &info, &mod, &fn_unload)) {
        return false;
    }
    if (info.required_ver.major != 0 || info.required_ver.minor != 7 || !g_saw_dry_ok ||
        g_saw_active || !g_saw_zero_skips || g_hook_count != 0 || g_alloc_count != 0 ||
        g_log_errors != 0 || g_saw_int_violation || g_saw_not_cloned) {
        fprintf(stderr, "FAIL [%s] Phase A dry-run\n", variant);
        FreeLibrary(mod);
        return false;
    }
    fn_unload();
    FreeLibrary(mod);
    printf("PASS [%s] Phase A (dry-run, no ENABLE): %s | hooks=0 allocs=0 errors=0\n", variant,
           info.name);

    /* Phase B: Full install (ENABLE present) */
    {
        FILE* ef = fopen(enable_path, "wb");
        if (!ef) {
            return false;
        }
        fclose(ef);
    }
    reset_host_state();
    if (!load_and_run_dll_w(dll_w, &info, &mod, &fn_unload)) {
        return false;
    }
    if (!g_saw_dry_ok || !g_saw_active || !g_saw_zero_skips || g_hook_count != expected_hooks ||
        g_alloc_count != expected_hooks - 1u || g_log_errors != 0 || g_log_warns != 0 ||
        g_saw_int_violation || g_saw_not_cloned) {
        fprintf(stderr, "FAIL [%s] Phase B install: hooks=%u/%u err=%u warn=%u\n", variant,
                g_hook_count, expected_hooks, g_log_errors, g_log_warns);
        FreeLibrary(mod);
        return false;
    }
    {
        uint32_t i;
        for (i = 0; i < g_hook_count; i++) {
            if (!g_hooks[i].enabled) {
                fprintf(stderr, "FAIL [%s] Phase B: hook %u disabled\n", variant, i);
                FreeLibrary(mod);
                return false;
            }
        }
    }
    if (!write_json_dump(json_out, variant, expected_sites)) {
        fprintf(stderr, "FAIL [%s]: write_json_dump failed\n", variant);
        FreeLibrary(mod);
        return false;
    }
    printf("PASS [%s] Phase B (install, ENABLE present): %u hooks (%u clones + 1 getter), "
           "jit_bytes=%u, errors=0, warns=0\n",
           variant, g_hook_count, g_alloc_count, g_jit_cursor);
    printf("  %s\n", g_summary_line);
    printf("  %s\n", g_reloc_line);
    fn_unload();
    FreeLibrary(mod);

    /* Phase C: Fail-closed positive control (1-word mismatch -> 0 hooks) */
    {
        uint32_t saved_word = rd32_main(0x198F44u);
        uint32_t bad_word = saved_word ^ 0x00000001u;
        memcpy(g_main_mem + 0x198F44u, &bad_word, 4u);
        reset_host_state();
        if (!load_and_run_dll_w(dll_w, &info, &mod, &fn_unload)) {
            memcpy(g_main_mem + 0x198F44u, &saved_word, 4u);
            return false;
        }
        memcpy(g_main_mem + 0x198F44u, &saved_word, 4u);
        if (g_hook_count != 0 || g_alloc_count != 0 || g_saw_active || g_log_errors == 0) {
            fprintf(stderr, "FAIL [%s] Phase C fail-closed\n", variant);
            FreeLibrary(mod);
            return false;
        }
        fn_unload();
        FreeLibrary(mod);
        printf("PASS [%s] Phase C (fail-closed control: 1-word mismatch -> 0 hooks, 0 allocs)\n",
               variant);
    }

    /* Phase D1: Mid-install rollback when 10th mem_alloc returns 0 */
    {
        uint32_t i;
        reset_host_state();
        g_fail_alloc_on = 10u;
        if (!load_and_run_dll_w(dll_w, &info, &mod, &fn_unload)) {
            return false;
        }
        if (g_saw_active || !g_saw_rollback || g_hook_count < 9u) {
            fprintf(stderr, "FAIL [%s] Phase D1 rollback: active=%d rb=%d hooks=%u\n", variant,
                    g_saw_active, g_saw_rollback, g_hook_count);
            FreeLibrary(mod);
            return false;
        }
        for (i = 0; i < g_hook_count; i++) {
            if (g_hooks[i].enabled) {
                fprintf(stderr, "FAIL [%s] Phase D1: hook %u still enabled after rollback!\n",
                        variant, i);
                FreeLibrary(mod);
                return false;
            }
        }
        fn_unload();
        FreeLibrary(mod);
        if (strstr(g_unload_line, "unload (0 clones installed;") == NULL) {
            fprintf(stderr, "FAIL [%s] Phase D1: expected 0 clones on unload, got %s\n", variant,
                    g_unload_line);
            return false;
        }
        printf("PASS [%s] Phase D1 (rollback on 10th mem_alloc=0: %u staged hooks all disabled, "
               "unload reports 0)\n",
               variant, g_hook_count);
    }

    /* Phase D2: Mid-install rollback when getter hook_create (0x198F04) returns NULL */
    {
        uint32_t i;
        reset_host_state();
        g_fail_hook_target = MAIN_BASE + 0x198F04u;
        if (!load_and_run_dll_w(dll_w, &info, &mod, &fn_unload)) {
            return false;
        }
        if (g_saw_active || !g_saw_rollback || g_hook_count != expected_hooks - 1u) {
            fprintf(stderr, "FAIL [%s] Phase D2 getter-fail rollback: active=%d rb=%d hooks=%u\n",
                    variant, g_saw_active, g_saw_rollback, g_hook_count);
            FreeLibrary(mod);
            return false;
        }
        for (i = 0; i < g_hook_count; i++) {
            if (g_hooks[i].enabled) {
                fprintf(stderr, "FAIL [%s] Phase D2: hook %u still enabled after rollback!\n",
                        variant, i);
                FreeLibrary(mod);
                return false;
            }
        }
        fn_unload();
        FreeLibrary(mod);
        if (strstr(g_unload_line, "unload (0 clones installed;") == NULL) {
            fprintf(stderr, "FAIL [%s] Phase D2: expected 0 clones on unload, got %s\n", variant,
                    g_unload_line);
            return false;
        }
        printf("PASS [%s] Phase D2 (rollback on getter hook_create=NULL: all %u clone hooks "
               "disabled, unload reports 0)\n",
               variant, g_hook_count);
    }

    /* Phase E1: Negative pc_hazard rejection (tamper non-site word 0x198F90 -> bx r0) */
    {
        uint32_t saved_word = rd32_main(0x198F90u);
        uint32_t bx_r0 = 0xE12FFF10u;
        memcpy(g_main_mem + 0x198F90u, &bx_r0, 4u);
        reset_host_state();
        if (!load_and_run_dll_w(dll_w, &info, &mod, &fn_unload)) {
            memcpy(g_main_mem + 0x198F90u, &saved_word, 4u);
            return false;
        }
        memcpy(g_main_mem + 0x198F90u, &saved_word, 4u);
        if (g_saw_active || !g_saw_not_cloned || g_hook_count != 0 || g_alloc_count != 0) {
            fprintf(stderr, "FAIL [%s] Phase E1 pc_hazard: active=%d not_cloned=%d hooks=%u\n",
                    variant, g_saw_active, g_saw_not_cloned, g_hook_count);
            FreeLibrary(mod);
            return false;
        }
        fn_unload();
        FreeLibrary(mod);
        printf("PASS [%s] Phase E1 (negative pc_hazard bx r0 @0x198F90 -> rejected, 0 hooks)\n",
               variant);
    }

    /* Phase E2: Negative INTERNAL_ENTRY_VIOLATION rejection (forged is_block @0x199BD4 inside
     * Sort Guard super-block, preceded by non-splitter smulbb @0x199BD0 with no internal branch) */
    {
        const uint8_t saved_blk = g_is_block[0x199BD4u >> 2];
        g_is_block[0x199BD4u >> 2] = 1u;
        reset_host_state();
        if (!load_and_run_dll_w(dll_w, &info, &mod, &fn_unload)) {
            g_is_block[0x199BD4u >> 2] = saved_blk;
            return false;
        }
        g_is_block[0x199BD4u >> 2] = saved_blk;
        if (g_saw_active || !g_saw_int_violation || g_hook_count != 0 || g_alloc_count != 0) {
            fprintf(stderr, "FAIL [%s] Phase E2 internal-entry: active=%d viol=%d hooks=%u\n",
                    variant, g_saw_active, g_saw_int_violation, g_hook_count);
            FreeLibrary(mod);
            return false;
        }
        fn_unload();
        FreeLibrary(mod);
        printf("PASS [%s] Phase E2 (negative INTERNAL_ENTRY_VIOLATION @0x199BD4 -> rejected, 0 "
               "hooks)\n",
               variant);
    }

    /* Phase F: UTF-8 Chinese path + self-locating renamed Chinese folder + `.live` copy */
    {
        wchar_t cn_root_w[1024];
        wchar_t cn_mod_w[1024];
        wchar_t cn_enable_w[1024];
        wchar_t cn_report_w[1024];
        wchar_t cn_ren_w[1024];
        wchar_t cn_ren_plug_w[1024];
        wchar_t cn_live_dll_w[1024];
        wchar_t cn_ren_enable_w[1024];
        wchar_t cn_ren_report_w[1024];
        FILE* ef;

        /* G:\tmp\mhgu-v9-forge\中文测试目录 */
        _snwprintf(cn_root_w, 1024, L"%ls\\\u4E2D\u6587\u6D4B\u8BD5\u76EE\u5F55", out_dir_w);
        _snwprintf(cn_mod_w, 1024, L"%ls\\%ls", cn_root_w, mod_folder_w);
        _snwprintf(cn_enable_w, 1024, L"%ls\\ENABLE", cn_mod_w);
        _snwprintf(cn_report_w, 1024, L"%ls\\itembox_v9.txt", cn_mod_w);
        _wmkdir(cn_root_w);
        _wmkdir(cn_mod_w);
        _wremove(cn_report_w);
        ef = _wfopen(cn_enable_w, L"wb");
        if (!ef) {
            fprintf(stderr, "FAIL [%s] Phase F1: cannot create Chinese ENABLE\n", variant);
            return false;
        }
        fclose(ef);

        WideCharToMultiByte(CP_UTF8, 0, cn_root_w, -1, g_mods_dir, (int)sizeof(g_mods_dir), NULL,
                            NULL);
        reset_host_state();
        if (!load_and_run_dll_w(dll_w, &info, &mod, &fn_unload)) {
            return false;
        }
        if (!g_saw_active || g_hook_count != expected_hooks || g_log_errors != 0 ||
            !file_nonempty_w(cn_report_w)) {
            fprintf(stderr, "FAIL [%s] Phase F1 Chinese mods_dir: active=%d hooks=%u report=%d\n",
                    variant, g_saw_active, g_hook_count, file_nonempty_w(cn_report_w));
            FreeLibrary(mod);
            return false;
        }
        fn_unload();
        FreeLibrary(mod);
        printf("PASS [%s] Phase F1 (UTF-8 Chinese mods_dir: ENABLE + itembox_v9.txt ok, %u hooks)\n",
               variant, g_hook_count);

        /* F2: Self-locating renamed Chinese folder + Forge `.1.live` DLL filename! */
        _wremove(cn_enable_w); /* ensure default <MOD_FOLDER>\ENABLE does NOT exist */
        _snwprintf(cn_ren_w, 1024, L"%ls\\\u91CD\u547D\u540D\u6A21\u7EC4_%ls", cn_root_w,
                   mod_folder_w);
        _snwprintf(cn_ren_plug_w, 1024, L"%ls\\plugins", cn_ren_w);
        _snwprintf(cn_live_dll_w, 1024, L"%ls\\itembox_v9.dll.1.live", cn_ren_plug_w);
        _snwprintf(cn_ren_enable_w, 1024, L"%ls\\ENABLE", cn_ren_w);
        _snwprintf(cn_ren_report_w, 1024, L"%ls\\itembox_v9.txt", cn_ren_w);
        _wmkdir(cn_ren_w);
        _wmkdir(cn_ren_plug_w);
        _wremove(cn_ren_report_w);
        if (!CopyFileW(dll_w, cn_live_dll_w, FALSE)) {
            fprintf(stderr, "FAIL [%s] Phase F2: CopyFileW to .live failed (%lu)\n", variant,
                    GetLastError());
            return false;
        }
        ef = _wfopen(cn_ren_enable_w, L"wb");
        if (!ef) {
            return false;
        }
        fclose(ef);

        reset_host_state();
        if (!load_and_run_dll_w(cn_live_dll_w, &info, &mod, &fn_unload)) {
            return false;
        }
        if (!g_saw_active || g_hook_count != expected_hooks || g_log_errors != 0 ||
            !file_nonempty_w(cn_ren_report_w)) {
            fprintf(stderr, "FAIL [%s] Phase F2 renamed .live: active=%d hooks=%u report=%d\n",
                    variant, g_saw_active, g_hook_count, file_nonempty_w(cn_ren_report_w));
            FreeLibrary(mod);
            return false;
        }
        fn_unload();
        FreeLibrary(mod);
        _wremove(cn_live_dll_w);
        printf("PASS [%s] Phase F2 (self-locating renamed Chinese folder + .live copy: ENABLE + "
               "itembox_v9.txt ok, %u hooks)\n",
               variant, g_hook_count);
    }

    return true;
}

int main(int argc, char** argv)
{
    const char* flat_path = (argc > 1) ? argv[1] : "G:\\omp works\\MHGU-private\\main.140.flat.bin";
    const char* dll_170 =
        (argc > 2) ? argv[2]
                   : "G:\\omp works\\MHGU\\forge\\itembox-v9\\dist\\mods\\0100770008DD8000\\"
                     "ItemBoxV9\\plugins\\itembox_v9.dll";
    const char* dll_210 =
        (argc > 3) ? argv[3]
                   : "G:\\omp works\\MHGU\\forge\\itembox-v9\\dist\\mods\\0100770008DD8000\\"
                     "ItemBoxV9-Full210w\\plugins\\itembox_v9_210w.dll";
    const char* out_dir = (argc > 4) ? argv[4] : "G:\\tmp\\mhgu-v9-forge";
    char json_170[1024];
    char json_210[1024];
    FILE* f;

    f = fopen(flat_path, "rb");
    if (!f) {
        fprintf(stderr, "Cannot open %s\n", flat_path);
        return 1;
    }
    fseek(f, 0, SEEK_END);
    g_flat_len = (size_t)ftell(f);
    fseek(f, 0, SEEK_SET);
    g_flat = (uint8_t*)malloc(g_flat_len);
    if (!g_flat || fread(g_flat, 1u, g_flat_len, f) != g_flat_len) {
        fprintf(stderr, "Failed reading %s\n", flat_path);
        fclose(f);
        return 1;
    }
    fclose(f);
    g_main_mem = g_flat + 0x100u;
    g_main_img_size = (uint32_t)(g_flat_len - 0x100u);

    build_is_block_table();
    _mkdir(out_dir);
    snprintf(json_170, sizeof(json_170), "%s\\fake-host-170w.json", out_dir);
    snprintf(json_210, sizeof(json_210), "%s\\fake-host-210w.json", out_dir);

    if (!test_plugin_variant(dll_170, "ItemBoxV9", "170w", 170u, 129u, out_dir, json_170)) {
        return 1;
    }
    if (!test_plugin_variant(dll_210, "ItemBoxV9-Full210w", "210w", 210u, 134u, out_dir,
                             json_210)) {
        return 1;
    }

    printf("\nALL FAKE-HOST TESTS PASSED (Phases A..F, 170w + 210w)\n");
    free(g_is_block);
    free(g_flat);
    return 0;
}
