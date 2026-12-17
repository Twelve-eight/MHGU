/* itembox_v9: MHGU (1.4.0) Item Box Expansion V9 (30 full pages / 3000 slots = 0xBB8)
 * for the statically recompiled PC export, as a Forge PC 0.7 plugin.
 *
 * Build variants (select via compiler macro):
 *   -DV9_VARIANT_170W  -> 170-word Yuzu live-verified core (ItemBoxV9\plugins\itembox_v9.dll)
 *   -DV9_VARIANT_210W  -> 210-word full build incl. all 4 Item Set UI modes
 *                         (ItemBoxV9-Full210w\plugins\itembox_v9_210w.dll)
 *
 * Key upgrades over V7 (itembox-v7/itembox.c):
 *   1. Exact 3000-slot (0xBB8) layout, capacity getter hook returning 0xBB8 (covering vaddrs
 *      0x198F04, 0x198F08, 0x198F38 by address rather than brittle pchtxt row indices), full
 *      3000-entry A/B/C/D arrays, 23 Quest Reward snapshot sites (0x2EE0), Sort Guard, and
 *      Item Set UI 24->14 capping.
 *   2. Fixed-point super-block merging: when a patched non-call branch targets strictly inside
 *      another patched block (B < target <= last, e.g. Sort Guard 0x199BB0..0x199BEC and the
 *      6 Item Set UI loops), the contiguous blocks are merged into one SESE clone so internal
 *      branches execute patched targets rather than falling back into unpatched .text.
 *   3. Full ARM32 b<cond> / bl<cond> relocation inside clones:
 *        - Targets within [B, last + 4] (b) or [B, last] (bl) keep exact relative offsets
 *          (last + 4 lands directly on the clone's return veneer).
 *        - External targets allocate deduplicated 2-word absolute stubs (`ldr pc, [pc, #-4];
 *          .word target_abs`) after the return veneer. `b<cond>` keeps its condition code;
 *          `bl<cond>` sets LR = clone_va + (k + 1) * 4 so the callee returns straight back
 *          into the JIT clone.
 *   4. Generalized unconditional PIC literal pairing: supports both `ldr rD, [pc, #imm]` +
 *      `ldr rD, [pc, rD]` and `ldr rD, [pc, #imm]` + `ldr rT, [pc, rD]` (Quest Reward GOT
 *      loads) whenever rD is immediately clobbered without being read on the next instruction.
 *      Conditional literal loads (`cond != 0xE`) are never PIC-folded (literal pool only).
 *   5. Fail-closed safety: runtime verification of all original 1.4.0 words, runtime internal-
 *      predecessor CFG audit (full external-entry exclusion across .text is verified at build
 *      time by generate-v9-sites.mjs), strict pc_hazard rejection, two-phase dry-run -> install
 *      with deferred all-at-once hook activation and rollback, atomic first-hit logging, and
 *      UTF-8 / Unicode Windows path + self-locating mod folder resolution.
 *
 * SPDX-License-Identifier: MIT
 */
#define _CRT_SECURE_NO_WARNINGS
#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <direct.h>
#include <wchar.h>
#else
#include <sys/stat.h>
#endif
#ifdef _MSC_VER
#include <intrin.h>
#endif

#include <stdarg.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

#include "forge_pc.h"

#if defined(V9_VARIANT_210W)
#include "sites_v9_210w.h"
#define PLUGIN "itembox_v9_210w"
#define MOD_FOLDER "ItemBoxV9-Full210w"
#define MOD_FOLDER_W L"ItemBoxV9-Full210w"
#define VARIANT_DESC "V9 Full 210w (3000 slots, 30 pages, all 4 Item Set modes)"
#define PLUGIN_DISPLAY_NAME "ItemBox V9 Full 210w (3000 slots)"
#elif defined(V9_VARIANT_170W)
#include "sites_v9_170w.h"
#define PLUGIN "itembox_v9"
#define MOD_FOLDER "ItemBoxV9"
#define MOD_FOLDER_W L"ItemBoxV9"
#define VARIANT_DESC "V9 Core 170w (3000 slots, 30 pages, Yuzu-verified core)"
#define PLUGIN_DISPLAY_NAME "ItemBox V9 Core 170w (3000 slots)"
#else
#error "Must define either V9_VARIANT_170W or V9_VARIANT_210W"
#endif

FORGE_PLUGIN_DEFINE_API

#define HIGHEST_SITE 0x13F1DECu  /* module "main" .text end */
#define WALK_LIMIT 0x400u        /* max backward walk to find block start B */
#define LINE_MAX 2048
#define PATH_CAP 1024
#define WORDS_MAX (WALK_LIMIT / 4u + 1u)
#define STUB_MAX 64u
#define POOL_MAX 64u
#define CLONE_WORDS_MAX (WORDS_MAX + 2u + STUB_MAX * 2u + POOL_MAX)
#define LDR_PC_M4 0xE51FF004u    /* ldr pc, [pc, #-4] */

#define GETTER_VADDR 0x198F04u
#define GETTER_VADDR_2 0x198F08u
#define GETTER_VADDR_EPILOGUE 0x198F38u
#define GETTER_VALUE 0xBB8u      /* 3000 slots = 30 exact full pages */

typedef struct IboxGroup {
    uint32_t block;       /* absolute guest address of B (hooked block start) */
    uint32_t clone;       /* absolute guest address of JIT clone buffer */
    volatile long hit;    /* atomic first-hit logging flag */
    ForgeHook* hook;      /* handle for activation & rollback */
} IboxGroup;

typedef struct IboxSpan {
    uint32_t block;       /* absolute guest address of B */
    uint32_t last;        /* main-relative vaddr of highest site in span */
    uint32_t site_first;  /* start index in s_span_sites[] */
    uint32_t site_count;  /* number of sites in s_span_sites[] */
    uint32_t merged_from; /* number of naive B-groups merged (1 = unmerged) */
} IboxSpan;

static FILE* s_report;
static ForgeHook* s_getter_hook;
static volatile long s_getter_hit;

static uint32_t s_base;
static uint32_t s_block[IBOX_SITE_COUNT];
static uint32_t s_order[IBOX_SITE_COUNT];
static uint32_t s_span_sites[IBOX_SITE_COUNT];
static IboxSpan s_span[IBOX_SITE_COUNT];
static uint32_t s_span_count;

static uint32_t s_orig_words[WORDS_MAX];
static uint32_t s_words[CLONE_WORDS_MAX];
static uint32_t s_stub_target[STUB_MAX];
static uint32_t s_pool[POOL_MAX];
static unsigned char s_fixed[WORDS_MAX];
static unsigned char s_int_target[WORDS_MAX];

static IboxGroup s_group[IBOX_SITE_COUNT];
static uint32_t s_group_count;

/* Per-pass diagnostics */
static uint32_t s_skip_hazard;
static uint32_t s_skip_memory;
static uint32_t s_skip_hook;
static uint32_t s_skip_internal;
static uint32_t s_stat_merged_superblocks;
static uint32_t s_stat_int_br;
static uint32_t s_stat_ext_b;
static uint32_t s_stat_ext_bl;
static uint32_t s_stat_stubs;
static uint32_t s_stat_lits;
static uint32_t s_stat_pic_pairs;

static bool claim_first_hit(volatile long* flag)
{
#if defined(_MSC_VER)
    return _InterlockedCompareExchange(flag, 1L, 0L) == 0L;
#else
    return __atomic_exchange_n(flag, 1L, __ATOMIC_ACQ_REL) == 0L;
#endif
}

static void out(ForgeLogLevel level, const char* fmt, ...)
{
    char buf[LINE_MAX];
    va_list ap;

    va_start(ap, fmt);
    vsnprintf(buf, sizeof(buf), fmt, ap);
    va_end(ap);
    forge_api->log(level, PLUGIN, buf);
    if (s_report) {
        fputs(buf, s_report);
        fputc('\n', s_report);
        if (level == FORGE_LOG_ERROR) {
            fflush(s_report);
        }
    }
}

#ifdef _WIN32
static void normalize_win_slashes(wchar_t* s)
{
    size_t len;
    wchar_t* p;

    for (p = s; *p != L'\0'; p++) {
        if (*p == L'/') {
            *p = L'\\';
        }
    }
    len = wcslen(s);
    while (len > 0 && s[len - 1u] == L'\\') {
        /* Preserve drive root like "G:\" */
        if (len == 3u && s[1] == L':') {
            break;
        }
        s[--len] = L'\0';
    }
}

static bool utf8_to_wide(const char* src, wchar_t* dst, size_t cap)
{
    int n;

    if (!src || !src[0] || cap == 0) {
        return false;
    }
    n = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, src, -1, dst, (int)cap);
    if (n <= 0) {
        n = MultiByteToWideChar(CP_UTF8, 0, src, -1, dst, (int)cap);
    }
    return n > 0;
}

static void wide_to_utf8(const wchar_t* src, char* dst, size_t cap)
{
    int n;

    if (cap == 0) {
        return;
    }
    dst[0] = '\0';
    if (!src || !src[0]) {
        return;
    }
    n = WideCharToMultiByte(CP_UTF8, 0, src, -1, dst, (int)cap, NULL, NULL);
    if (n <= 0) {
        dst[0] = '\0';
    }
}

/* Locate this DLL's own mod directory (stripping \<dll[.n.live]> and optional \plugins). */
static bool get_self_mod_dir_w(wchar_t* out_dir, size_t cap)
{
    HMODULE hmod = NULL;
    DWORD len;
    wchar_t* slash;

    if (cap == 0) {
        return false;
    }
    if (!GetModuleHandleExW(GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS |
                                GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
                            (LPCWSTR)&get_self_mod_dir_w, &hmod) ||
        hmod == NULL) {
        return false;
    }
    len = GetModuleFileNameW(hmod, out_dir, (DWORD)cap);
    if (len == 0 || len >= (DWORD)cap) {
        return false;
    }
    normalize_win_slashes(out_dir);
    slash = wcsrchr(out_dir, L'\\');
    if (!slash) {
        return false;
    }
    *slash = L'\0'; /* now points to ...\plugins (or DLL parent dir) */
    slash = wcsrchr(out_dir, L'\\');
    if (slash && _wcsicmp(slash + 1, L"plugins") == 0) {
        *slash = L'\0'; /* now points to mod root folder */
    }
    normalize_win_slashes(out_dir);
    return out_dir[0] != L'\0';
}

/* Resolve the effective mod directory:
 *   - If this DLL lives inside forge_api->mods_dir(), use the DLL's own mod folder so renamed
 *     folders and Forge hot-reload `.live` copies work automatically on any UTF-8/Unicode path.
 *   - Otherwise (e.g. an offline test host pointing mods_dir() at an isolated temp directory),
 *     use <mods_dir>\<MOD_FOLDER>.
 *   - If mods_dir() is unavailable, fall back to the DLL's own mod folder. */
static bool resolve_mod_dir_w(wchar_t* out_dir, size_t cap)
{
    wchar_t self_dir[PATH_CAP];
    wchar_t mods_w[PATH_CAP];
    const char* mods = (forge_api && forge_api->mods_dir) ? forge_api->mods_dir() : NULL;
    const bool has_self = get_self_mod_dir_w(self_dir, PATH_CAP);
    const bool has_mods = utf8_to_wide(mods, mods_w, PATH_CAP);

    if (has_mods) {
        normalize_win_slashes(mods_w);
    }
    if (has_self && has_mods) {
        const size_t mlen = wcslen(mods_w);
        if (mlen > 0 && wcslen(self_dir) > mlen && _wcsnicmp(self_dir, mods_w, mlen) == 0 &&
            self_dir[mlen] == L'\\') {
            if (wcslen(self_dir) + 1u > cap) {
                return false;
            }
            wcscpy(out_dir, self_dir);
            return true;
        }
    }
    if (has_mods) {
        if ((size_t)_snwprintf(out_dir, cap, L"%ls\\" MOD_FOLDER_W, mods_w) >= cap) {
            return false;
        }
        return true;
    }
    if (has_self) {
        if (wcslen(self_dir) + 1u > cap) {
            return false;
        }
        wcscpy(out_dir, self_dir);
        return true;
    }
    return false;
}

static bool open_report(char* path_utf8, size_t cap)
{
    wchar_t dir_w[PATH_CAP];
    wchar_t path_w[PATH_CAP];

    if (cap > 0) {
        path_utf8[0] = '\0';
    }
    if (!resolve_mod_dir_w(dir_w, PATH_CAP)) {
        return false;
    }
    (void)_wmkdir(dir_w);
    if ((size_t)_snwprintf(path_w, PATH_CAP, L"%ls\\itembox_v9.txt", dir_w) >= PATH_CAP) {
        return false;
    }
    wide_to_utf8(path_w, path_utf8, cap);
    s_report = _wfopen(path_w, L"w");
    return s_report != NULL;
}

static bool enable_requested(char* path_utf8, size_t cap)
{
    wchar_t dir_w[PATH_CAP];
    wchar_t path_w[PATH_CAP];
    FILE* f;

    if (cap > 0) {
        path_utf8[0] = '\0';
    }
    if (!resolve_mod_dir_w(dir_w, PATH_CAP)) {
        return false;
    }
    if ((size_t)_snwprintf(path_w, PATH_CAP, L"%ls\\ENABLE", dir_w) >= PATH_CAP) {
        return false;
    }
    wide_to_utf8(path_w, path_utf8, cap);
    f = _wfopen(path_w, L"rb");
    if (!f) {
        return false;
    }
    fclose(f);
    return true;
}
#else
static bool open_report(char* path_utf8, size_t cap)
{
    char dir[PATH_CAP];
    const char* mods = (forge_api && forge_api->mods_dir) ? forge_api->mods_dir() : NULL;

    if (cap > 0) {
        path_utf8[0] = '\0';
    }
    if (!mods || !mods[0]) {
        return false;
    }
    if ((size_t)snprintf(dir, sizeof(dir), "%s/" MOD_FOLDER, mods) >= sizeof(dir)) {
        return false;
    }
    (void)mkdir(dir, 0777);
    if ((size_t)snprintf(path_utf8, cap, "%s/itembox_v9.txt", dir) >= cap) {
        return false;
    }
    s_report = fopen(path_utf8, "w");
    return s_report != NULL;
}

static bool enable_requested(char* path_utf8, size_t cap)
{
    const char* mods = (forge_api && forge_api->mods_dir) ? forge_api->mods_dir() : NULL;
    FILE* f;

    if (cap > 0) {
        path_utf8[0] = '\0';
    }
    if (!mods || !mods[0]) {
        return false;
    }
    if ((size_t)snprintf(path_utf8, cap, "%s/" MOD_FOLDER "/ENABLE", mods) >= cap) {
        return false;
    }
    f = fopen(path_utf8, "rb");
    if (!f) {
        return false;
    }
    fclose(f);
    return true;
}
#endif

static bool is_getter_vaddr(uint32_t vaddr)
{
    return vaddr == GETTER_VADDR || vaddr == GETTER_VADDR_2 || vaddr == GETTER_VADDR_EPILOGUE;
}

static void row_list_span(char* buf, size_t cap, const IboxSpan* sp)
{
    size_t used = 0;
    uint32_t k;

    if (cap == 0) {
        return;
    }
    buf[0] = '\0';
    for (k = 0; k < sp->site_count && used + 1 < cap; k++) {
        int n = snprintf(buf + used, cap - used, "%s%u", k == 0 ? "" : " ",
                         kIboxSites[s_span_sites[sp->site_first + k]].row);
        if (n < 0) {
            break;
        }
        used += (size_t)n;
        if (used >= cap) {
            break;
        }
    }
}

/* Decode ARM32 conditional/unconditional b / bl (cond != 0xF, bits 27:25 == 101). */
static bool decode_branch(uint32_t w, uint32_t pc_abs, bool* is_link, uint32_t* target_abs)
{
    const uint32_t cond = w >> 28;
    const uint32_t cls = (w >> 25) & 7u;
    int32_t imm24;

    if (cond == 0xFu || cls != 5u) {
        return false;
    }
    imm24 = (int32_t)(w & 0x00FFFFFFu);
    if ((imm24 & 0x00800000) != 0) {
        imm24 |= (int32_t)0xFF000000;
    }
    *is_link = ((w >> 24) & 1u) != 0;
    *target_abs = pc_abs + 8u + ((uint32_t)imm24 << 2);
    return true;
}

/* True ONLY when instruction `w` has a genuine sequential fall-through/return path to pc + 4
 * that causes AOT to start a new basic block at pc + 4:
 *   - bl / bl<cond>, blx imm, blx reg, svc
 *   - conditional (cond != 0xE) b<cond>, bx<cond>, ldm/pop<cond> {..., pc}, ldr<cond> pc, dp<cond> pc
 * Strictly rejects unconditional terminators (b, bx, pop/ldm pc, ldr pc, dp_pc). */
static bool is_orig_fallthrough_splitter(uint32_t w)
{
    const uint32_t cond = w >> 28;
    const uint32_t cls = (w >> 25) & 7u;

    if (cond == 0xFu) {
        return cls == 5u; /* blx imm returns to pc + 4 */
    }
    if (cls == 5u) {
        const bool is_link = ((w >> 24) & 1u) != 0;
        return is_link || cond != 0xEu; /* bl/blcc or conditional bcc; rejects unconditional b */
    }
    if ((w & 0x0FFFFFF0u) == 0x012FFF30u) {
        return true; /* blx reg returns to pc + 4 */
    }
    if ((w & 0x0FFFFFF0u) == 0x012FFF10u) {
        return cond != 0xEu; /* conditional bx only */
    }
    if (cls == 7u && (w & 0x0F000000u) == 0x0F000000u) {
        return true; /* svc returns to pc + 4 */
    }
    if (cond == 0xEu) {
        return false; /* unconditional ldm/ldr/dp writing pc does not fall through */
    }
    if (cls == 4u && (w & (1u << 20)) != 0 && (w & 0x8000u) != 0) {
        return true; /* conditional ldm/pop {..., pc} */
    }
    if ((cls == 2u || (cls == 3u && (w & 0x10u) == 0)) && (w & (1u << 20)) != 0 &&
        ((w >> 12) & 0xFu) == 0xFu) {
        return true; /* conditional ldr pc, [...] */
    }
    if ((cls == 0u || cls == 1u) && ((w >> 12) & 0xFu) == 0xFu) {
        const uint32_t op = (w >> 21) & 0xFu;
        if (cls == 1u && ((w >> 20) & 0x1Bu) == 0x10u) {
            return false; /* movw/movt */
        }
        if (op >= 8u && op <= 11u) {
            return false; /* tst/teq/cmp/cmn */
        }
        if (cls == 0u && (w & 0x90u) == 0x90u) {
            return false; /* mul / extra ldst */
        }
        return true; /* conditional dp writing pc */
    }
    return false;
}

/* True if unconditional instruction `w` overwrites register `reg` without reading `reg`
 * (used to validate PIC pairing `ldr rD,[pc,#imm]; ...; ldr rT,[pc,rD]` when rT != rD). */
static bool clobbers_reg_without_reading(uint32_t w, uint32_t reg)
{
    const uint32_t cond = w >> 28;
    const uint32_t cls = (w >> 25) & 7u;
    const uint32_t rn = (w >> 16) & 0xFu;
    const uint32_t rd = (w >> 12) & 0xFu;
    const uint32_t rm = w & 0xFu;

    if (cond != 0xEu || reg >= 0xFu) {
        return false;
    }
    /* ldr / ldrb rd, [rn, #+-imm] (P=1, W=0, L=1, I=0), base rn != reg and rn != pc */
    if ((w & 0x0F300000u) == 0x05100000u) {
        return rd == reg && rn != reg && rn != 0xFu;
    }
    /* movw rd, #imm16 */
    if ((w & 0x0FF00000u) == 0x03000000u) {
        return rd == reg;
    }
    /* mov / mvn rd, #imm */
    if (cls == 1u && (((w >> 21) & 0xFu) == 0xDu || ((w >> 21) & 0xFu) == 0xFu)) {
        return rd == reg;
    }
    /* mov / mvn rd, rm (imm shift), rm != reg and rm != pc */
    if (cls == 0u && (w & 0x10u) == 0 &&
        (((w >> 21) & 0xFu) == 0xDu || ((w >> 21) & 0xFu) == 0xFu)) {
        return rd == reg && rm != reg && rm != 0xFu;
    }
    return false;
}

/* Fail-closed hazard detector for any un-relocated instruction whose semantics depend on PC
 * or that transfers control outside our relocation passes. */
static const char* pc_hazard(uint32_t w)
{
    const unsigned cond = w >> 28;
    const unsigned cls = (w >> 25) & 0x7u;
    const unsigned rn = (w >> 16) & 0xFu;
    const unsigned rd = (w >> 12) & 0xFu;
    const unsigned rs = (w >> 8) & 0xFu;
    const unsigned rm = w & 0xFu;
    const unsigned op20 = (w >> 20) & 0x1Fu;

    if (cond == 0xFu) {
        if (cls == 0x5u) {
            return "blx imm";
        }
        if (cls == 0x4u && (w & (1u << 20)) != 0) {
            return "rfe (writes pc)";
        }
        if (cls == 0x6u && rn == 0xFu) {
            return "ldc2/stc2 pc-relative";
        }
        return NULL;
    }
    switch (cls) {
    case 0x5u:
        return "unrelocated b/bl imm";
    case 0x4u:
        if ((w & 0x8000u) != 0) {
            return "ldm/stm pc in register list";
        }
        return rn == 0xFu ? "ldm/stm pc base" : NULL;
    case 0x6u:
        return rn == 0xFu ? "ldc/stc/vldr pc-relative" : NULL;
    case 0x7u:
        if ((w & 0x0F000000u) == 0x0F000000u) {
            return NULL; /* svc */
        }
        return rd == 0xFu ? "coprocessor transfer to pc" : NULL;
    case 0x2u: /* 010: ldr/str word/byte with 12-bit immediate offset */
        if (rn == 0xFu) {
            return "ldr/str pc-relative";
        }
        if (rd == 0xFu) {
            return "ldr/str pc";
        }
        return NULL;
    case 0x3u: /* 011: bit 4 = 0 is ldr/str register offset; bit 4 = 1 is media */
        if ((w & 0x10u) != 0) {
            return NULL;
        }
        if (rn == 0xFu) {
            return "ldr/str pc + register";
        }
        if (rd == 0xFu) {
            return "ldr/str pc";
        }
        return rm == 0xFu ? "ldr/str pc offset" : NULL;
    case 0x1u: /* 001: dp immediate or movw/movt */
        if (op20 == 0x10u || op20 == 0x14u) {
            return rd == 0xFu ? "movw/movt pc" : NULL;
        }
        if (rn == 0xFu) {
            return "adr / dp immediate with pc";
        }
        return rd == 0xFu ? "mov/dp imm to pc" : NULL;
    default:
        break;
    }

    if ((w & 0x0FBF0FFFu) == 0x010F0000u) {
        return rd == 0xFu ? "mrs pc" : NULL;
    }
    if ((w & 0x0FB0FFF0u) == 0x0120F000u) {
        return rm == 0xFu ? "msr pc" : NULL;
    }
    if ((w & 0x0FFFFFD0u) == 0x012FFF10u) {
        return rm == 0xFu ? "bx/blx pc" : "branch to register (bx/blx)";
    }
    /* Halfword signed multiplies (smulbb/smlabb etc.): bits 27:23 = 00010, bit 7 = 1, bit 4 = 0 */
    if (((w >> 23) & 0x1Fu) == 0x2u && (w & 0x90u) == 0x80u) {
        return (rn == 0xFu || rd == 0xFu || rs == 0xFu || rm == 0xFu) ? "halfword mul with pc"
                                                                       : NULL;
    }
    if ((w & 0x10u) == 0) {
        return (rn == 0xFu || rd == 0xFu || rm == 0xFu) ? "dp register with pc" : NULL;
    }
    if ((w & 0x80u) == 0) {
        return (rn == 0xFu || rd == 0xFu || rm == 0xFu || rs == 0xFu) ? "dp reg-shift with pc"
                                                                       : NULL;
    }
    switch ((w >> 4) & 0xFu) {
    case 0x9u:
        return (rn == 0xFu || rd == 0xFu || rs == 0xFu || rm == 0xFu) ? "multiply with pc" : NULL;
    case 0xBu:
    case 0xDu:
    case 0xFu:
        if (rn == 0xFu) {
            return "extra load/store pc-relative";
        }
        if (rd == 0xFu) {
            return "extra load/store pc";
        }
        if ((w & (1u << 22)) == 0 && rm == 0xFu) {
            return "extra load/store pc offset";
        }
        if (rd == 0xEu && (w & 0x40u) != 0 && (w & (1u << 20)) == 0) {
            return "ldrd/strd pair touches pc";
        }
        return NULL;
    default:
        return (rn == 0xFu || rd == 0xFu || rs == 0xFu || rm == 0xFu) ? "misc with pc" : NULL;
    }
}

static ForgeHookAction ibox_pre(ForgeCpu* cpu, void* user)
{
    IboxGroup* g = (IboxGroup*)user;

    cpu->r[15] = g->clone;
    cpu->thumb = 0;
    if (claim_first_hit(&g->hit)) {
        char msg[128];
        snprintf(msg, sizeof(msg), "first hit: B main+%#x -> clone %#010x",
                 (unsigned)(g->block - s_base), (unsigned)g->clone);
        forge_api->log(FORGE_LOG_INFO, PLUGIN, msg);
    }
    return FORGE_HOOK_JUMP;
}

static ForgeHookAction getter_pre(ForgeCpu* cpu, void* user)
{
    (void)user;
    cpu->r[0] = GETTER_VALUE;
    if (claim_first_hit(&s_getter_hit)) {
        forge_api->log(FORGE_LOG_INFO, PLUGIN, "first hit: capacity getter -> 0xBB8 (3000)");
    }
    return FORGE_HOOK_RETURN;
}

static bool site_less(uint32_t a, uint32_t b)
{
    if (s_block[a] != s_block[b]) {
        return s_block[a] < s_block[b];
    }
    return kIboxSites[a].vaddr < kIboxSites[b].vaddr;
}

/* Fixed-point super-block merge: if any non-call branch inside span i targets strictly inside
 * another span j (s_span[j].block < target_abs <= s_base + s_span[j].last), merge spans
 * min(i,j)..max(i,j) into a single SESE clone span. Branches targeting exactly s_span[j].block
 * hit j's AOT hook directly and do not require merging. */
static bool merge_spans(void)
{
    bool changed = true;

    while (changed) {
        uint32_t i;
        changed = false;

        for (i = 0; i < s_span_count; i++) {
            const IboxSpan* sp = &s_span[i];
            const uint32_t b_off = sp->block - s_base;
            const uint32_t nwords = (sp->last - b_off) / 4u + 1u;
            uint32_t k;

            if (sp->last < b_off || ((sp->last - b_off) & 3u) != 0 || nwords > WORDS_MAX) {
                s_skip_internal++;
                out(FORGE_LOG_ERROR, "[4a] merge: span B main+%#x..main+%#x invalid/too long",
                    b_off, sp->last);
                return false;
            }
            if (!forge_api->mem_read(sp->block, s_words, nwords * 4u)) {
                s_skip_memory++;
                out(FORGE_LOG_ERROR, "[4a] merge: mem_read failed at B main+%#x (%u words)", b_off,
                    nwords);
                return false;
            }
            for (k = 0; k < sp->site_count; k++) {
                const IboxSite* site = &kIboxSites[s_span_sites[sp->site_first + k]];
                const uint32_t idx = (site->vaddr - b_off) / 4u;
                if (idx >= nwords) {
                    s_skip_internal++;
                    return false;
                }
                s_words[idx] = site->patched_word;
            }
            for (k = 0; k < nwords; k++) {
                bool is_link = false;
                uint32_t target_abs = 0;
                uint32_t j;

                if (!decode_branch(s_words[k], sp->block + k * 4u, &is_link, &target_abs)) {
                    continue;
                }
                if (is_link) {
                    continue;
                }
                for (j = 0; j < s_span_count; j++) {
                    if (j == i) {
                        continue;
                    }
                    if (target_abs > s_span[j].block && target_abs <= s_base + s_span[j].last) {
                        const uint32_t lo = i < j ? i : j;
                        const uint32_t hi = i < j ? j : i;
                        uint32_t max_last = s_span[lo].last;
                        uint32_t sum_sites = 0;
                        uint32_t sum_merged = 0;
                        uint32_t m;
                        uint32_t merged_words;

                        for (m = lo; m <= hi; m++) {
                            if (s_span[m].last > max_last) {
                                max_last = s_span[m].last;
                            }
                            sum_sites += s_span[m].site_count;
                            sum_merged += s_span[m].merged_from;
                        }
                        merged_words = (max_last - (s_span[lo].block - s_base)) / 4u + 1u;
                        if (merged_words > WORDS_MAX) {
                            s_skip_internal++;
                            out(FORGE_LOG_ERROR,
                                "[4a] merge: merged span B main+%#x..main+%#x exceeds WORDS_MAX",
                                s_span[lo].block - s_base, max_last);
                            return false;
                        }
                        s_span[lo].last = max_last;
                        s_span[lo].site_count = sum_sites;
                        s_span[lo].merged_from = sum_merged;
                        for (m = hi + 1u; m < s_span_count; m++) {
                            s_span[m - (hi - lo)] = s_span[m];
                        }
                        s_span_count -= (hi - lo);
                        changed = true;
                        break;
                    }
                }
                if (changed) {
                    break;
                }
            }
            if (changed) {
                break;
            }
        }
    }
    return true;
}

static bool process_group(const IboxSpan* sp, bool enable)
{
    IboxGroup* g = &s_group[s_group_count];
    char rows[512];
    const uint32_t block = sp->block;
    const uint32_t b_off = block - s_base;
    const uint32_t last = sp->last;
    uint32_t nwords;
    uint32_t k;
    uint32_t nstubs = 0;
    uint32_t npool = 0;
    uint32_t group_int_br = 0;
    uint32_t group_ext_b = 0;
    uint32_t group_ext_bl = 0;
    uint32_t group_lits = 0;
    uint32_t group_pic = 0;
    uint32_t total_words;
    uint32_t bytes;
    uint32_t clone;
    const char* hazard = NULL;
    uint32_t hazard_at = 0;
    ForgeHook* hook;

    row_list_span(rows, sizeof(rows), sp);
    if (last < b_off || ((last - b_off) & 3u) != 0) {
        s_skip_internal++;
        out(FORGE_LOG_ERROR, "[4] B main+%#x rows %s: invalid span end main+%#x, skipped", b_off,
            rows, last);
        return false;
    }
    nwords = (last - b_off) / 4u + 1u;
    if (nwords > WORDS_MAX) {
        s_skip_internal++;
        out(FORGE_LOG_ERROR, "[4] B main+%#x rows %s: %u words > WORDS_MAX, skipped", b_off, rows,
            nwords);
        return false;
    }
    if (!forge_api->mem_read(block, s_orig_words, nwords * 4u)) {
        s_skip_memory++;
        out(FORGE_LOG_ERROR, "[4] B main+%#x rows %s: mem_read of %u words failed, skipped", b_off,
            rows, nwords);
        return false;
    }

    /* Runtime internal-predecessor CFG audit: verifies every internal is_block inside (B, last]
     * has an internal fall-through splitter or internal branch predecessor in the original span.
     * Note: full whole-.text external-branch exclusion is proved statically at build time by
     * generate-v9-sites.mjs (runtime has no whole-.text branch index). */
    for (k = 1u; k < nwords; k++) {
        const uint32_t addr = block + k * 4u;
        if (!forge_api->is_block(addr)) {
            continue;
        }
        if (sp->merged_from == 1u) {
            s_skip_internal++;
            out(FORGE_LOG_ERROR,
                "[4] B main+%#x rows %s: INTERNAL_ENTRY_VIOLATION at main+%#x inside unmerged "
                "group, skipped",
                b_off, rows, b_off + k * 4u);
            return false;
        }
        {
            bool justified = is_orig_fallthrough_splitter(s_orig_words[k - 1u]);
            uint32_t m;
            for (m = 0; !justified && m < nwords; m++) {
                bool is_link = false;
                uint32_t tgt = 0;
                if (decode_branch(s_orig_words[m], block + m * 4u, &is_link, &tgt) && !is_link &&
                    tgt == addr) {
                    justified = true;
                }
            }
            if (!justified) {
                s_skip_internal++;
                out(FORGE_LOG_ERROR,
                    "[4] B main+%#x rows %s: INTERNAL_ENTRY_VIOLATION at main+%#x (no internal "
                    "fall-through/branch predecessor in merged super-block), skipped",
                    b_off, rows, b_off + k * 4u);
                return false;
            }
        }
    }

    memcpy(s_words, s_orig_words, nwords * 4u);
    for (k = 0; k < sp->site_count; k++) {
        const IboxSite* site = &kIboxSites[s_span_sites[sp->site_first + k]];
        const uint32_t idx = (site->vaddr - b_off) / 4u;
        if (idx >= nwords || s_words[idx] != site->orig_word) {
            s_skip_internal++;
            out(FORGE_LOG_ERROR,
                "[4] B main+%#x row %u: main+%#x original word mismatch inside span, skipped",
                b_off, site->row, site->vaddr);
            return false;
        }
        s_words[idx] = site->patched_word;
    }

    memset(s_fixed, 0, nwords);
    memset(s_int_target, 0, nwords);

    /* Pass 1: Relocate all b<cond> / bl<cond> inside [0..nwords-1].
     * Runs before Pass 2 so nstubs is finalized before literal pool offsets are computed. */
    for (k = 0; k < nwords; k++) {
        bool is_link = false;
        uint32_t target_abs = 0;

        if (!decode_branch(s_words[k], block + k * 4u, &is_link, &target_abs)) {
            continue;
        }
        /* Internal target: for b<cond>, [block .. block + nwords*4] (incl. return veneer at
         * index nwords); for bl<cond>, [block .. block + (nwords-1)*4]. */
        if (target_abs >= block &&
            (is_link ? (target_abs < block + nwords * 4u) : (target_abs <= block + nwords * 4u)) &&
            ((target_abs - block) & 3u) == 0) {
            if (target_abs < block + nwords * 4u) {
                s_int_target[(target_abs - block) / 4u] = 1u;
            }
            s_fixed[k] = 1u;
            group_int_br++;
            continue;
        }

        /* External target: allocate or reuse a 2-word absolute stub after the return veneer. */
        {
            uint32_t s;
            uint32_t stub_idx;
            int32_t rel;

            for (s = 0; s < nstubs; s++) {
                if (s_stub_target[s] == target_abs) {
                    break;
                }
            }
            if (s == nstubs) {
                if (nstubs >= STUB_MAX) {
                    s_skip_internal++;
                    out(FORGE_LOG_ERROR, "[4] B main+%#x rows %s: stub table overflow, skipped",
                        b_off, rows);
                    return false;
                }
                s_stub_target[nstubs++] = target_abs;
            }
            stub_idx = nwords + 2u + s * 2u;
            rel = (int32_t)stub_idx - (int32_t)(k + 2u);
            if (rel < -0x800000 || rel > 0x7FFFFF) {
                s_skip_internal++;
                out(FORGE_LOG_ERROR, "[4] B main+%#x rows %s: branch stub out of range, skipped",
                    b_off, rows);
                return false;
            }
            s_words[k] = (s_words[k] & 0xFF000000u) | ((uint32_t)rel & 0x00FFFFFFu);
            s_fixed[k] = 1u;
            if (is_link) {
                group_ext_bl++;
            } else {
                group_ext_b++;
            }
        }
    }

    /* Pass 2: Literal loads `ldr<cond> rD, [pc, #+-imm]` and unconditional PIC pairs
     * `ldr rD, [pc, #+-imm]` + `ldr rT, [pc, rD]`. */
    for (k = 0; k < nwords; k++) {
        const uint32_t w = s_words[k];
        const uint32_t rd = (w >> 12) & 0xFu;

        if (s_fixed[k]) {
            continue;
        }
        if ((w & 0x0F7F0000u) == 0x051F0000u && rd != 0xFu && (w >> 28) != 0xFu) {
            const uint32_t imm = w & 0xFFFu;
            const uint32_t at = block + k * 4u + 8u;
            const uint32_t lit = (w & 0x00800000u) ? at + imm : at - imm;
            uint32_t value = 0;
            uint32_t pool_word_idx;
            uint32_t off;

            if (!forge_api->mem_read(lit, &value, 4u)) {
                s_skip_memory++;
                out(FORGE_LOG_ERROR, "[4] B main+%#x rows %s: literal at %#010x unreadable, skipped",
                    b_off, rows, lit);
                return false;
            }

            /* Only unconditional literal loads (cond == 0xE) may fold with an unconditional
             * `ldr rT, [pc, rD]` PIC consumer; conditional loads keep plain literal pool only. */
            if ((w >> 28) == 0xEu) {
                uint32_t j;
                uint32_t pic_rt = 0xFu;

                for (j = k + 1u; j < nwords; j++) {
                    const uint32_t v = s_words[j];
                    const uint32_t cls = (v >> 25) & 0x7u;
                    const uint32_t vrd = (v >> 12) & 0xFu;
                    const uint32_t vrn = (v >> 16) & 0xFu;
                    const uint32_t vrm = v & 0xFu;
                    const uint32_t op = (v >> 21) & 0xFu;
                    const bool movw_movt = cls == 0x1u && (v & 0x01B00000u) == 0x01000000u;
                    const bool dp = (v >> 28) == 0xEu &&
                                    (cls == 0x1u || (cls == 0x0u && (v & 0x10u) == 0)) &&
                                    ((v & 0x01900000u) != 0x01000000u || movw_movt);
                    const bool reads_rn = !movw_movt && op != 0xDu && op != 0xFu;
                    const bool reads_rm = cls == 0x0u;

                    if (s_int_target[j] || s_fixed[j]) {
                        j = nwords;
                        break;
                    }
                    if ((v & 0xFFFF0FFFu) == (0xE79F0000u | rd) && vrd != 0xFu) {
                        if (vrd == rd || (j + 1u < nwords && !s_int_target[j + 1u] &&
                                          clobbers_reg_without_reading(s_words[j + 1u], rd))) {
                            pic_rt = vrd;
                            break;
                        }
                        j = nwords;
                        break;
                    }
                    if (!dp || vrd == rd || vrd == 0xFu || (reads_rn && vrn == rd) ||
                        (reads_rm && vrm == rd)) {
                        j = nwords;
                        break;
                    }
                }

                if (j < nwords && pic_rt != 0xFu) {
                    value += block + j * 4u + 8u; /* absolute runtime GOT/data address */
                    s_words[j] = 0xE5900000u | (rd << 16) | (pic_rt << 12); /* ldr rT, [rD, #0] */
                    s_fixed[j] = 1u;
                    group_pic++;
                }
            }

            if (npool >= POOL_MAX) {
                s_skip_internal++;
                out(FORGE_LOG_ERROR, "[4] B main+%#x rows %s: literal pool overflow, skipped",
                    b_off, rows);
                return false;
            }
            pool_word_idx = nwords + 2u + nstubs * 2u + npool;
            off = pool_word_idx * 4u - (k * 4u + 8u);
            if (off > 0xFFFu) {
                s_skip_internal++;
                out(FORGE_LOG_ERROR, "[4] B main+%#x rows %s: literal pool out of range, skipped",
                    b_off, rows);
                return false;
            }
            s_pool[npool++] = value;
            s_words[k] = (w & 0xFF70F000u) | 0x008F0000u | off; /* U=1, Rn=pc */
            s_fixed[k] = 1u;
            group_lits++;
        }
    }

    /* Pass 3: Fail-closed pc_hazard scan over every non-relocated instruction. */
    for (k = 0; k < nwords; k++) {
        if (s_fixed[k]) {
            continue;
        }
        hazard = pc_hazard(s_words[k]);
        if (hazard != NULL) {
            hazard_at = k;
            break;
        }
    }
    if (hazard != NULL) {
        s_skip_hazard++;
        out(FORGE_LOG_WARN,
            "[4] B main+%#x rows %s: NOT CLONED, pc_hazard at main+%#x (%08X): %s", b_off, rows,
            b_off + hazard_at * 4u, s_words[hazard_at], hazard);
        return false;
    }

    if (sp->merged_from > 1u) {
        s_stat_merged_superblocks++;
    }
    s_stat_int_br += group_int_br;
    s_stat_ext_b += group_ext_b;
    s_stat_ext_bl += group_ext_bl;
    s_stat_stubs += nstubs;
    s_stat_lits += group_lits;
    s_stat_pic_pairs += group_pic;

    total_words = nwords + 2u + nstubs * 2u + npool;
    bytes = total_words * 4u;

    if (!enable) {
        out(FORGE_LOG_INFO,
            "[4] B main+%#x..main+%#x (%uw, merged=%u) rows %s: would clone %uB "
            "(int_br=%u ext_b=%u ext_bl=%u stubs=%u lit=%u pic=%u)",
            b_off, last, nwords, sp->merged_from, rows, bytes, group_int_br, group_ext_b,
            group_ext_bl, nstubs, group_lits, group_pic);
        return true;
    }

    clone = forge_api->mem_alloc(bytes, 16u);
    if (clone == 0) {
        s_skip_memory++;
        out(FORGE_LOG_ERROR, "[5] B main+%#x rows %s: mem_alloc(%u) failed, skipped", b_off, rows,
            bytes);
        return false;
    }

    /* Return veneer (fall-through to last + 4) */
    s_words[nwords] = LDR_PC_M4;
    s_words[nwords + 1u] = s_base + last + 4u;
    /* External branch/call stubs */
    for (k = 0; k < nstubs; k++) {
        s_words[nwords + 2u + k * 2u] = LDR_PC_M4;
        s_words[nwords + 2u + k * 2u + 1u] = s_stub_target[k];
    }
    /* Literal pool (never executed) */
    for (k = 0; k < npool; k++) {
        s_words[nwords + 2u + nstubs * 2u + k] = s_pool[k];
    }

    if (!forge_api->mem_write(clone, s_words, bytes)) {
        /* Never mem_free a JIT target address (JIT translation cache hazard). */
        s_skip_memory++;
        out(FORGE_LOG_ERROR, "[5] B main+%#x rows %s: mem_write at %#010x failed, skipped", b_off,
            rows, clone);
        return false;
    }

    g->block = block;
    g->clone = clone;
    g->hit = 0;
    hook = forge_api->hook_create(block, ibox_pre, NULL, g);
    if (hook == NULL) {
        s_skip_hook++;
        out(FORGE_LOG_ERROR, "[5] B main+%#x rows %s: hook_create refused, skipped", b_off, rows);
        return false;
    }
    /* Keep disabled until all groups + getter succeed, minimizing any half-enabled window. */
    forge_api->hook_enable(hook, false);
    g->hook = hook;
    s_group_count++;

    out(FORGE_LOG_INFO,
        "[5] B main+%#x..main+%#x (%uw, merged=%u) rows %s: staged at %#010x (%uB) -> "
        "ret main+%#x (int_br=%u ext_b=%u ext_bl=%u stubs=%u lit=%u pic=%u)",
        b_off, last, nwords, sp->merged_from, rows, clone, bytes, last + 4u, group_int_br,
        group_ext_b, group_ext_bl, nstubs, group_lits, group_pic);
    return true;
}

static bool install(bool enable)
{
    uint32_t base;
    uint32_t size;
    uint32_t verified = 0;
    uint32_t mismatches = 0;
    uint32_t no_block = 0;
    uint32_t naive_groups = 0;
    uint32_t installed = 0;
    uint32_t covered = 0;
    uint32_t getter_rows = 0;
    uint32_t packed_sites = 0;
    size_t i;

    s_group_count = 0;
    s_getter_hook = NULL;
    s_getter_hit = 0;
    s_span_count = 0;
    s_skip_hazard = 0;
    s_skip_memory = 0;
    s_skip_hook = 0;
    s_skip_internal = 0;
    s_stat_merged_superblocks = 0;
    s_stat_int_br = 0;
    s_stat_ext_b = 0;
    s_stat_ext_bl = 0;
    s_stat_stubs = 0;
    s_stat_lits = 0;
    s_stat_pic_pairs = 0;

    out(FORGE_LOG_INFO, "[0] pass: %s", enable ? "install" : "dry run (nothing is changed)");

    if (!forge_api ||
        forge_api->size < (uint32_t)(offsetof(ForgeApi, is_block) + sizeof(forge_api->is_block))) {
        out(FORGE_LOG_ERROR, "[1] FAIL: ForgeApi < 0.7 (is_block missing)");
        return false;
    }
    if (!forge_api->mem_getModuleBase || !forge_api->mem_getModuleSize || !forge_api->mem_read ||
        !forge_api->is_block) {
        out(FORGE_LOG_ERROR, "[1] FAIL: loader lacks required memory/is_block functions");
        return false;
    }
    if (enable && (!forge_api->hook_create || !forge_api->hook_enable || !forge_api->mem_alloc ||
                   !forge_api->mem_write)) {
        out(FORGE_LOG_ERROR, "[1] FAIL: loader lacks hook_create/hook_enable/mem_alloc/mem_write");
        return false;
    }

    base = forge_api->mem_getModuleBase("main");
    size = forge_api->mem_getModuleSize("main");
    out(FORGE_LOG_INFO, "[1] main base %#010x, size %#x (%u bytes)", base, size, size);
    if (base == 0 || size == 0) {
        out(FORGE_LOG_ERROR, "[1] FAIL: module \"main\" not found, nothing installed");
        return false;
    }
    if (size < HIGHEST_SITE) {
        out(FORGE_LOG_ERROR, "[1] FAIL: highest site main+%#x outside module (size %#x)",
            HIGHEST_SITE, size);
        return false;
    }
    s_base = base;

    /* Step 2: Verify every original 1.4.0 instruction word (fail-closed on any mismatch). */
    for (i = 0; i < IBOX_SITE_COUNT; i++) {
        const IboxSite* site = &kIboxSites[i];
        const uint32_t abs = base + site->vaddr;
        uint32_t word = 0;
        const bool readable = forge_api->mem_read(abs, &word, 4u);

        s_block[i] = 0;
        if (readable && word == site->orig_word) {
            verified++;
        } else {
            mismatches++;
            out(FORGE_LOG_ERROR, "[2] row %u site main+%#x word %08X expect %08X %s", site->row,
                site->vaddr, readable ? word : 0u, site->orig_word,
                readable ? "MISMATCH" : "UNREADABLE");
        }
    }
    out(FORGE_LOG_INFO, "[2] original words verified %u/%u", verified, (unsigned)IBOX_SITE_COUNT);
    if (mismatches != 0) {
        out(FORGE_LOG_ERROR,
            "[2] FAIL CLOSED: %u of %u sites do not hold expected 1.4.0 instruction", mismatches,
            (unsigned)IBOX_SITE_COUNT);
        return false;
    }

    /* Step 3: Probe nearest containing recompiled block start B <= site for every site. */
    for (i = 0; i < IBOX_SITE_COUNT; i++) {
        const uint32_t off = kIboxSites[i].vaddr;
        const uint32_t abs = base + off;
        uint32_t d;

        if (forge_api->is_block(abs)) {
            s_block[i] = abs;
            continue;
        }
        for (d = 4u; d <= WALK_LIMIT && abs >= base + d; d += 4u) {
            if (forge_api->is_block(abs - d)) {
                s_block[i] = abs - d;
                break;
            }
        }
        if (s_block[i] == 0) {
            no_block++;
            out(FORGE_LOG_WARN, "[3] row %u: NO block start within %#x bytes of main+%#x",
                kIboxSites[i].row, WALK_LIMIT, off);
        }
    }
    out(FORGE_LOG_INFO, "[3] block start found for %u/%u sites, %u without B",
        (unsigned)IBOX_SITE_COUNT - no_block, (unsigned)IBOX_SITE_COUNT, no_block);

    /* Step 4: Sort sites by (B, vaddr) and partition into getter rows + naive B spans. */
    for (i = 0; i < IBOX_SITE_COUNT; i++) {
        s_order[i] = (uint32_t)i;
    }
    for (i = 1; i < IBOX_SITE_COUNT; i++) {
        const uint32_t key = s_order[i];
        size_t j = i;
        while (j > 0 && site_less(key, s_order[j - 1u])) {
            s_order[j] = s_order[j - 1u];
            j--;
        }
        s_order[j] = key;
    }

    i = 0;
    while (i < IBOX_SITE_COUNT && s_block[s_order[i]] == 0) {
        i++;
    }
    while (i < IBOX_SITE_COUNT) {
        const uint32_t block = s_block[s_order[i]];
        size_t j = i;
        bool all_getter = true;
        bool any_getter = false;
        size_t k;

        while (j < IBOX_SITE_COUNT && s_block[s_order[j]] == block) {
            j++;
        }
        for (k = i; k < j; k++) {
            const bool is_g = is_getter_vaddr(kIboxSites[s_order[k]].vaddr);
            all_getter = all_getter && is_g;
            any_getter = any_getter || is_g;
        }
        if (any_getter && !all_getter) {
            s_skip_internal++;
            out(FORGE_LOG_ERROR, "[4] B main+%#x mixes getter and non-getter sites, fail closed",
                block - base);
            return false;
        }
        if (all_getter) {
            getter_rows += (uint32_t)(j - i);
            covered += (uint32_t)(j - i);
            out(FORGE_LOG_INFO, "[4] B main+%#x: getter site(s), handled by replace-fn hook",
                block - base);
        } else {
            IboxSpan* sp = &s_span[s_span_count++];
            sp->block = block;
            sp->last = kIboxSites[s_order[j - 1u]].vaddr;
            sp->site_first = packed_sites;
            sp->site_count = (uint32_t)(j - i);
            sp->merged_from = 1u;
            for (k = i; k < j; k++) {
                s_span_sites[packed_sites++] = s_order[k];
            }
            naive_groups++;
        }
        i = j;
    }

    /* Step 4a: Fixed-point merge of branch-coupled spans into SESE super-blocks. */
    if (!merge_spans()) {
        out(FORGE_LOG_ERROR, "[4a] FAIL CLOSED: super-block merge failed");
        return false;
    }
    out(FORGE_LOG_INFO,
        "[4a] naive B-groups %u -> merged groups %u (runtime checks internal predecessor closure; "
        "full .text external-entry exclusion verified statically at build time)",
        naive_groups, s_span_count);

    /* Step 5: Process every merged clone group + stage capacity getter hook. */
    for (i = 0; i < s_span_count; i++) {
        if (process_group(&s_span[i], enable)) {
            installed++;
            covered += s_span[i].site_count;
        }
    }

    if (getter_rows != 3u) {
        out(FORGE_LOG_ERROR,
            "[5] getter sites found %u/3 (0x198F04, 0x198F08, 0x198F38 must each have a B)",
            getter_rows);
        covered -= getter_rows;
    } else if (!forge_api->is_block(base + GETTER_VADDR)) {
        out(FORGE_LOG_ERROR, "[5] getter main+%#x: not a block start", GETTER_VADDR);
        covered -= getter_rows;
    } else if (enable) {
        s_getter_hook = forge_api->hook_create(base + GETTER_VADDR, getter_pre, NULL, NULL);
        if (s_getter_hook == NULL) {
            s_skip_hook++;
            out(FORGE_LOG_ERROR, "[5] getter main+%#x: hook_create refused", GETTER_VADDR);
            covered -= getter_rows;
        } else {
            forge_api->hook_enable(s_getter_hook, false);
            out(FORGE_LOG_INFO, "[5] getter main+%#x: staged, returns 0xBB8 (3000)", GETTER_VADDR);
        }
    } else {
        out(FORGE_LOG_INFO, "[5] getter main+%#x: would install, returns 0xBB8 (dry run)",
            GETTER_VADDR);
    }

    out(FORGE_LOG_INFO,
        "[6] summary: %s; words %u/%u; sites with B %u/%u; naive_groups %u, merged_groups %u, "
        "installed %u (%u sites incl. getter), skipped %u; unpatched %u",
        enable ? "install" : "dry run", verified, (unsigned)IBOX_SITE_COUNT,
        (unsigned)IBOX_SITE_COUNT - no_block, (unsigned)IBOX_SITE_COUNT, naive_groups, s_span_count,
        installed, covered, s_span_count - installed, (unsigned)IBOX_SITE_COUNT - covered);
    out(FORGE_LOG_INFO,
        "[6] relocations: superblocks=%u, internal_br=%u, ext_b=%u, ext_bl=%u, stubs=%u, "
        "literals=%u, pic_pairs=%u",
        s_stat_merged_superblocks, s_stat_int_br, s_stat_ext_b, s_stat_ext_bl, s_stat_stubs,
        s_stat_lits, s_stat_pic_pairs);
    out(FORGE_LOG_INFO, "[6] skips: %u pc-hazard, %u memory, %u hook, %u internal", s_skip_hazard,
        s_skip_memory, s_skip_hook, s_skip_internal);

    if (covered != (uint32_t)IBOX_SITE_COUNT) {
        uint32_t g;
        for (g = 0; g < s_group_count; g++) {
            forge_api->hook_enable(s_group[g].hook, false);
        }
        if (s_getter_hook != NULL) {
            forge_api->hook_enable(s_getter_hook, false);
        }
        s_group_count = 0;
        s_getter_hook = NULL;
        out(FORGE_LOG_ERROR, "[6] %u of %u patch lines uncovered: %s; game runs unmodified",
            (unsigned)IBOX_SITE_COUNT - covered, (unsigned)IBOX_SITE_COUNT,
            enable ? "ALL hooks rolled back" : "install would be refused");
        return false;
    }

    /* All hooks verified and staged: activate all together. */
    if (enable) {
        uint32_t g;
        for (g = 0; g < s_group_count; g++) {
            forge_api->hook_enable(s_group[g].hook, true);
        }
        if (s_getter_hook != NULL) {
            forge_api->hook_enable(s_getter_hook, true);
        }
    }

    out(FORGE_LOG_INFO, "[6] %s: all %u patch lines covered", enable ? "ACTIVE" : "dry run OK",
        (unsigned)IBOX_SITE_COUNT);
    return true;
}

FORGE_EXPORT void forge_onLoad(ForgePluginInfo* info)
{
    if (!info) {
        return;
    }
    info->required_ver.major = FORGE_PC_VERSION_MAJOR;
    info->required_ver.minor = FORGE_PC_VERSION_MINOR;
    info->required_ver.patch = FORGE_PC_VERSION_PATCH;
    snprintf(info->name, sizeof(info->name), "%s", PLUGIN_DISPLAY_NAME);
}

FORGE_EXPORT void forge_onInit(void)
{
    char report_path[PATH_CAP];
    char gate[PATH_CAP];
    bool want;

    if (!forge_api || !forge_api->log) {
        return;
    }

    if (!open_report(report_path, sizeof(report_path))) {
        out(FORGE_LOG_WARN, "cannot write %s, logging only",
            report_path[0] ? report_path : "<mod dir>/itembox_v9.txt");
    }
    out(FORGE_LOG_INFO, "# " PLUGIN ": %u sites (" VARIANT_DESC ")", (unsigned)IBOX_SITE_COUNT);

    want = enable_requested(gate, sizeof(gate));
    out(FORGE_LOG_INFO, "[0] gate %s %s", gate[0] ? gate : "<mod dir unknown>",
        want ? "present: dry run first, then install all-or-nothing"
             : "missing: dry run only (create ENABLE to activate)");

    if (install(false) && want) {
        install(true);
    }

    if (s_report) {
        fclose(s_report);
        s_report = NULL;
    }
}

FORGE_EXPORT void forge_onUnload(void)
{
    /* Leave JIT clone buffers mapped so stale translations can never be reused on a new buffer. */
    if (forge_api && forge_api->log) {
        char msg[128];
        snprintf(msg, sizeof(msg), "unload (%u clones installed; guest memory left mapped)",
                 s_group_count);
        forge_api->log(FORGE_LOG_INFO, PLUGIN, msg);
    }
}
