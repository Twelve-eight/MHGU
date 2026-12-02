# Issue #1 (`Twelve-eight/MHGU#1`) 30-Page Item Box Sort Bug — Verified Root Cause & Reply (`2026-11-24`)

> **Issue**: `Twelve-eight/MHGU#1` — *"replacing the own item to mods item"* (`jessvin58-png`, `2026-11-23`).
> **Symptom**: 30-page item box works for storage/navigation, but clicking **Sort** replaces page 1 (hunting tools) with monster materials ("mods item"). Confirmed by reporter on **both** `patch/1.4.0.pchtxt` (V7) and `patch/experimental-v8/1.4.0.pchtxt` (V8).

---

## 1. Verified Root Cause (`[C]` from `main.140.flat.bin` + real vanilla save `system_CLEAN`)

1. **Both V7 and V8 decode legacy Item Set Presets (`charOff + 6095..7737`) as Item Box slots `2300..2991` (Pages 24–30)**:
   - Vanilla item box bitstream is `2300 * 19 bits = 5463 B` (`charOff + 0x278 .. +0x17CE`), immediately followed by **24 vanilla Item Set Presets** starting at `charOff + 6095` (`0x17CF`, `MHGU/editor/core/items.mjs:49-55`).
   - Both V7 and V8 patch the save deserializer (`0x19a668`, flat offset; `movw r5, #0xbb0`) to read **2992 slots** (`7106 B`, `charOff + 632 .. 7737`).
   - `0x3df400` (`readBits`) reads raw 12-bit `item_id` (`0..4095`) and 7-bit `count` (`0..127`) with **no upper-bound clamping**.
   - Directly verified on a real vanilla save (`<private-save-snapshots>/20261022-clean-reference/system_CLEAN`, `slot[0] @0x18cc9c`):
     - Page 1 (`slots[0..5]`): `Book of Combos 1..5`, `Organizer Guide` (clean).
     - **Pages 24–30 (`slots[2300..2991]`)**: **`242` non-empty phantom slots** (`150` with `cnt > 0`), including **`37` entries with `id == 0, cnt > 0`**, **`20` out-of-bounds entries with `id >= 2991`** (e.g. `#2300: id=3712 x46`, `#2301: id=3965 x60`, `#2302: id=2991 x66`, `#2331: id=3072 x1`), plus random monster materials (`Daora Shell`, `Bloodbath Hunter I`, `Rainbow Ore`, etc.).
     - On a properly cleared/migrated V7 save (`system_V7_active`), `slots[2300..2991]` has `0` non-empty slots.

2. **Why pressing Sort immediately replaces Page 1 with phantom/monster items (identical in both V7 and V8)**:
   - Disassembly of `0x199be4` (`A -> B` rebuild/sort, flat offset; vaddr `0x199AE4`) and `0x199e6c` (`B -> A` copy-back, flat offset; vaddr `0x199D6C`) confirms:
     1. `0x199c74..0x199c80` zeroes a **`2991`-entry** local stack buffer `counts[2991]` (`0x2EBC` B at `sp + 8`).
     2. `0x199cb0..0x199cf4` loops `i = 0 .. 2991` (patched `0x199cec -> movw r0, #0xbb0`) and runs `counts[A[i].id] += A[i].count` **without bounds-checking `A[i].id < 2991` or `A[i].id != 0`**.
        - Any phantom slot with `id >= 2991` writes **past `counts[2991]` on the stack**.
        - Any phantom slot with `id == 0, cnt > 0` accumulates into `counts[0]`.
     3. `0x199d04..0x199d8c` writes stacks for every `counts[id] > 0` (`id = 0 .. 2990`) into `B[]`, and `0x199d98..0x199e48` bubble-sorts `B[]` by `getItemData(id)->sort_id` (`[r0, #0x10]`).
     4. All phantom entries from Pages 24–30 that have `sort_id == 0` or low `sort_id` (plus monster materials/unreleased IDs decoded from legacy preset bytes) sort **straight onto Page 1**, pushing/replacing the player's hunting tools!
     5. `0x199e6c` then copies `B[0..2991]` back into `A[0..2991]`.
   - Every known `itembox_198` (`0x198000..0x19C000`) & UI (`0x5B7000..0x5B9000`, `0x715000..0x720000`, `0x743000..0x745000`) `movw` site in `0x199be4` and `0x199e6c` is already patched in V8, confirming why V7 and V8 behave identically on an unconverted vanilla save.

---

## 2. GitHub Reply Posted to `Twelve-eight/MHGU#1`

See comment posted via `gh issue comment 1 -R Twelve-eight/MHGU`.

---

## 3. Follow-Up Diagnosis (`2026-11-25`, `[C]` from `0x5B8040` + `0x199AE4` disassembly)

Reporter (`jessvin58-png`, `2026-11-24T15:41:24Z`) reported two critical follow-up symptoms after reloading on Eden:

1. **Last 8 slots on Page 30 always reappear after Sort (NEW CONFIRMED BUG `[C]`)**:
   - Disassembly of `0x5B8040` (Item Box UI page render, flat `0x5B8140`) confirms the `10x10` grid (`0x553A74`) renders all `100` slots of Page 30 (`page=29`, `A[2900..2999]` = `obj + 0x2D6A .. 0x2EF9`) **without checking `slot < capacity (2992)`** (vanilla capacities `1000..2300` were always exact multiples of `100`).
   - Because `V7`/`V8` sets `N = 2992` (`0xBB0`), `A[2991]` ends at `obj + 0x2ED9`, and Sort buffer `B[0..7]` begins immediately at `obj + 0x2EDA .. 0x2EF9` — **the exact last 8 slots of Page 30 (`A[2992..2999]`) physically alias `B[0..7]`**.
   - Moving those 8 items only edits `B[0..7]`; pressing Sort runs `0x199AE4`, which refills `B[0..7]` with the first 8 sorted items, making them reappear in the last 8 boxes of Page 30 every time.
   - Clean fix options: use a multiple-of-100 capacity (`N = 3000` = 30 full pages, `7125 B` bitstream + `14 * 170 = 2380 B` presets fits with `38 B` spare before Item Pouch `charOff+10175`; or `N = 2900` = 29 full pages), or clamp Page 30 UI rendering to `92` slots.
2. **Why manually selling Pages 24–30 still left random items on Sort preview (before pressing Yes)**:
   - Our `2026-11-24T13:44:58Z` GitHub comment was truncated by shell escaping before mentioning `tools/migrate-save-v7.mjs`, so the reporter tested without migrating their save.
   - In `0x5B81F0..0x5B8214`, any slot with `getItemData(id) == NULL` or `itemData->field_0x08 == 0` is rendered **empty/invisible** in the normal UI (cannot be seen or sold), and dummy/"Program Data" items are unsellable; yet pressing Sort immediately calls `0x199AE4` to build the live preview in `B[]` (before clicking Yes), sorting any surviving phantom slots with `1 <= id < 2991` onto Page 1.
   - Verified on `system_CLEAN`: `93` of `242` phantom preset slots in `2300..2991` have `1 <= id < 2991` and pass the runtime OOB guard; `node tools/migrate-save-v7.mjs` is required to zero all `2300..2991` bits cleanly.

---

## 4. V9 Full Resolution (`2026-12-01`, `[C]` ARM32 Binary Forensics & Execution Verification)

Following `jessvin58-png`'s `2026-11-30T18:13:58Z` follow-up (reporting that following a GPT CLI tutorial for `migrate-save-v7.mjs` still produced the same behavior), a full `.text` audit of all `0x525878` callers, `GOT 0x183A81C` ItemBox references, `ips_layer.cpp` `.pchtxt` parsing rules, and `cItemBox` methods uncovered one **additional unpatched 23-site subsystem bug** alongside the known V7/V8 flaws:

1. **Unpatched Quest Reward screen `ItemBox->A` snapshots (`0x667DC0..0x66A278`, 23 sites `[C]`)**:
   - The post-quest reward/send-to-box UI (`v0x667DC0..0x66A900`, constructed at `v0x55EC80`) allocates two backup buffers `[this+696]` and `[this+700]` of size `0x23F0` (`2300 * 4 B`) and `memcpy`s `&ItemBox->A[0]` (`obj + 0x1A`) in/out across **23 `movw r1/r2, #0x23f0` sites** (`pch 0x667ED8..0x66A378`).
   - Neither V7 nor V8 patched any of these 23 sites, so previewing/canceling post-quest item transfers only snapshotted/restored Pages 1–23 (`0..2299`) while leaving Pages 24–30 desynced.
2. **All remaining binary root causes eliminated in V9 (`patch/1.4.0.pchtxt`, 210 ARM32 words via `tools/build-v9-patch.mjs`)**:
   - **Exact 30 full pages (`N = 3000 = 0xBB8`)**: eliminates the Page 30 last-8-slots (`A[2992..2999]` aliasing `B[0..7]`) bug at the root. Bitstream is `3000 * 19 = 57,000 bits = 7,125.0 B` exact (`bitPos == 0` at `charOff + 7757`), followed by `14 * 170 = 2,380 B` presets + `38 B` zero tail (`presetBlockLen = 2418 B = 0x972`), landing bit-exact on `POUCH_START = charOff + 10175`.
   - **Full 3000-entry `A/B/C/D` runtime layout (`objSize = 0x90F8`)**: `A 0x001A (0x2EE0 B)`, `B 0x2EFA/0x2EFC (0x2EE0 B)`, `C 0x5DDA (0x1770 B)`, `D 0x754A (0xBB8 B + 2 B pad)`, `heap_ptr 0x8104` (`adj 0x80EA`), `presets[24] 0x8108..0x90F7` (`rec+0x29/2A/2C/2E = 0x8131/32/34/36`) — permanently removes V7's `R2` overflow into `heap_ptr`/`presets[0..3]`.
   - **All 23 Quest Reward `0x23F0` sites patched to `0x2EE0` (`12,000 B`)**: `0` unpatched `#0x23F0` remaining in `0x667D00..0x66AA00` and `0` unpatched inline `#1000` in `cItemBox`.
   - **Upgraded Sort accumulator guard (`pch 0x199CB8..0x199CE8`, 13 instructions, 0 NOPs)**: skips `id == 0`, `id >= 2991`, `count <= 0`, and clamps `count > 99 -> 99` (`cmp r2, #99; movgt r2, #99`), mathematically guaranteeing `sum_id ceil(counts[id]/99) <= 3000` so `B[3000]` can never overflow into `C[]` even on adversarial/corrupted saves.
   - **Item Set UI 24 → 14 cap across all 4 modes (`v0x714a5c`, `v0x7287f0`, `v0x3e95cc`, plus 6 list-builder loops `v0x728888`, `v0x71968c`, `v0x7199e0`, `v0x719d24`, `v0x719e10`, `v0x71a100`; 51 ARM32 words)**: caught during Yuzu 1734 live testing & Goldfish audit — vanilla Item Set UI passed `mov r1, #24` to `cCursorGrid::Init` (`0x553A74`), showing `< 2 / 3 >` and letting the cursor land on `15:`, where `0x19abc4 == NULL` caused `0x7287f0` to skip clearing `[r4+184]` so the right-pane preview reused Set 1. Patching `v0x714a5c` to `mov r1, #14` makes `cCursorGrid` display `< 1 / 2 > .. < 2 / 2 >` and clamp cursor navigation strictly to `01..14` (leaving Equipment 40-set UI at `v0x714c38` and Palico 24-set UI at `v0x745e74` untouched); the unified 8-word zero-extension template disables (`selectable=0`) rows `15:/16:` on Page 2 across all 4 modes (Mode 2/3 shared helper `0x728888` + all 5 Mode 0/1 compiler-inlined loops), `v0x7287f0` clears `[r4+184]=0` on `NULL`, and `v0x3e95cc` aligns the preset sanitizer loop to `14`.
3. **Zero-CLI browser save migrator (`tools/migrate-save.html`) + upgraded CLI (`tools/migrate-save-v7.mjs`) + Editor `v9` layout (`editor/`)**:
   - Eliminates the Node.js CLI barrier ("did the tutorial from GPT") with a self-contained single-file offline HTML page that inspects all 3 hunter slots (Hunter Name, HR, Pages 1–23 count, Pages 24–30 phantom count, preset offset detection), blocks accidental double-migration, supports both `Vanilla 2300 -> V9 3000` and `V7/V8 2992 -> V9 3000`, verifies every slot & preset byte on readback, and downloads the exact filename `system`.
4. **ARM32 execution proof + Yuzu 1734 live verification (`[C]` / `[U]` distinction)**:
   - `tools/verify-v9-patch.mjs` executes the patched 210-word ARM32 instructions (`0x198F04..0x19B360`, `0x3DF1B8..0x3DF378`, `0x667DC0..0x667FB0`, `0x553A74`/`0x5530B8` 6-dir 84x sweep, `0x72874C`, `0x3E9500`, `0x72884C` modes 2/3/4, all 5 Mode 0/1 inline loops, plus decoder negative self-tests) with strict memory watchpoints — **`11/11 PASS` (`[B]`, offline ARM32 simulation)**.
   - **Live Yuzu 1734 verification of 170-word core (`2026-12-01`, `[C]`)**: tested in an isolated Yuzu 1734 sandbox with MHGU v1.4.0 (`FB08F1D20FD1204FE7070672777F869B`, `170` IPSwitch core words; local log archived outside repo) on two migrated save slots (Slot 0 HR 198 and Slot 1 HR 8), including filling the box to **`3,000 / 3,000`** slots (Pages 1–30 including critical last 8 slots `2992..2999`), live Sort (`X`), Item Set UI `< 1/2 >..< 2/2 >` (`01..14` cursor clamping), post-quest reward transfer, and Bed Save / Reload. Binary audit of the live-written `system` confirms `box0..2299=2300`, `box2300..2991=692`, `box2992..2999=8` (`ghost=0, oob=0, zero=0`), `presets V9=14/14`, Item Pouch (`12/32 valid`) and `38 B` zero tail 100% intact. The `+40`-word Mode 0/1 Page 2 visual graying closure (210-word final build) is verified across all 6 loops in `Arm32Sim` (`[B]`, offline simulation); live visual re-check in Yuzu / Eden / Switch hardware remains `[U]`.
