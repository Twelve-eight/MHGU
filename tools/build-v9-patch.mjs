#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Build & verify MHGU v1.4.0 Item Box Expansion V9 (3000 slots = 30 exact full pages).
//
// Improvements over V7 / experimental V8:
//   1. Exact 30 full pages: N = 3000 (0xBB8) instead of 2992 (0xBB0).
//      Eliminates the Page 30 last-8-slots bug where UI 0x5B8014 read A[2992..2999]
//      directly out of B[0..7]. Save bitstream is 3000 * 19 = 57,000 bits = 7,125.0 B
//      exact (byte-aligned at charOff+7757), leaving 14*170 = 2,380 B presets + 38 B
//      zero tail = 2,418 B (0x972) before Item Pouch (charOff+10175).
//   2. Full 3000-entry runtime arrays (fixes V7 R2 overflow):
//      A 0x001A..0x2EF9 (0x2EE0 B), B 0x2EFA..0x5DD9 (0x2EE0 B),
//      C 0x5DDA..0x7549 (0x1770 B), D 0x754A..0x8101 (0x0BB8 B + 2 B pad),
//      heap_ptr 0x8104 (adj 0x80EA), presets[24] 0x8108..0x90F7 (14 active/saved),
//      rec+0x29/2A/2C/2E 0x8131/0x8132/0x8134/0x8136, objSize 0x90F8.
//   3. All 23 Quest Reward screen (0x667DC0..0x66A278) ItemBox->A snapshot alloc/memcpy
//      sites updated from 0x23F0 (2300*4) to 0x2EE0 (3000*4), fixing post-quest box
//      preview/cancel truncation of Pages 24..30.
//   4. Runtime Sort accumulator guard (vaddr 0x199BB8..0x199BE8): skips id==0, id>=2991,
//      count<=0, and clamps count>99 to 99 (mathematically guaranteeing <= 3000 output
//      stacks so B[3000] can never overflow into C[] even on a corrupted save).
//
// Usage:
//   node tools/build-v9-patch.mjs [--out patch/1.4.0.pchtxt] [--flat <path-to-main.140.flat.bin>]

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");

const args = process.argv.slice(2);
const outIdx = args.indexOf("--out");
const OUT_PATH = outIdx >= 0 ? path.resolve(args[outIdx + 1]) : path.join(ROOT, "patch/1.4.0.pchtxt");
const flatIdx = args.indexOf("--flat");
const FLAT_CANDIDATES = [
  flatIdx >= 0 ? path.resolve(args[flatIdx + 1]) : null,
  process.env.FLAT || null,
  process.env.MHGU_IMAGE || null,
  path.join(ROOT, "main.140.flat.bin"),
  path.resolve(ROOT, "../MHGU-private/main.140.flat.bin"),
].filter(Boolean);
const FLAT_PATH = FLAT_CANDIDATES.find((p) => fs.existsSync(p));
if (!FLAT_PATH) {
  throw new Error(`main.140.flat.bin not found (checked: ${FLAT_CANDIDATES.join(", ")})`);
}

const flat = fs.readFileSync(FLAT_PATH);
const rdOrig = (pchOff) => flat.readUInt32LE(pchOff);

function encMovw(rd, imm16) {
  if (rd < 0 || rd > 15 || imm16 < 0 || imm16 > 0xffff) {
    throw new RangeError(`invalid movw r${rd}, #0x${imm16.toString(16)}`);
  }
  return (0xe3000000 | (((imm16 >>> 12) & 0xf) << 16) | (rd << 12) | (imm16 & 0xfff)) >>> 0;
}

function reencMovw(origWord, expectedImm, newImm, pchOff) {
  if (((origWord >>> 20) & 0xff) !== 0x30 || (origWord >>> 28) !== 0xe) {
    throw new Error(`pch 0x${pchOff.toString(16)}: expected unconditional movw, got 0x${origWord.toString(16)}`);
  }
  const origImm = (((origWord >>> 16) & 0xf) << 12) | (origWord & 0xfff);
  if (origImm !== expectedImm) {
    throw new Error(
      `pch 0x${pchOff.toString(16)}: expected movw imm 0x${expectedImm.toString(16)}, got 0x${origImm.toString(16)}`,
    );
  }
  const rd = (origWord >>> 12) & 0xf;
  return { word: encMovw(rd, newImm), rd };
}

function encCmpImm8(rn, imm8) {
  return (0xe3500000 | (rn << 16) | (imm8 & 0xff)) >>> 0;
}

function toHexLE(word) {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(word >>> 0, 0);
  return b.toString("hex").toUpperCase();
}

const entries = [];
const seen = new Set();
function emit(pchOff, expectedOrig, patchedWord, note) {
  if (pchOff % 4 !== 0) throw new Error(`unaligned pch offset 0x${pchOff.toString(16)}`);
  if (seen.has(pchOff)) throw new Error(`duplicate pch offset 0x${pchOff.toString(16)}`);
  seen.add(pchOff);
  const actualOrig = rdOrig(pchOff);
  if (expectedOrig !== null && actualOrig !== expectedOrig) {
    throw new Error(
      `pch 0x${pchOff.toString(16)} (${note}): original word mismatch: expected 0x${expectedOrig.toString(16)}, actual 0x${actualOrig.toString(16)}`,
    );
  }
  entries.push({ pchOff, orig: actualOrig, word: patchedWord >>> 0, note });
}

function emitMovw(pchOff, expectedImm, newImm, note) {
  const orig = rdOrig(pchOff);
  const { word } = reencMovw(orig, expectedImm, newImm, pchOff);
  emit(pchOff, orig, word, note);
}

// =============================================================================
// 1. Capacity / scan / save-codec / clear bounds (N = 2300 -> 3000 = 0xBB8)
// =============================================================================
// rev-scan2 (v0x198f44): &A[2999].id = 0x1A + 2999*4 = 0x2EF6; r12=2999 (0xBB7); r3=3001 (0xBB9)
emitMovw(0x00199044, 0x2406, 0x2ef6, "rev-scan2 sentinel &A[2999].id");
emitMovw(0x00199048, 0x08fb, 0x0bb7, "rev-scan2 lane bound N-1=2999");
emitMovw(0x0019904c, 0x08fd, 0x0bb9, "rev-scan2 lane bound N+1=3001");
// fwd slot-search bound (v0x198fa0): N = 3000 (0xBB8)
emitMovw(0x001990a0, 0x08fc, 0x0bb8, "fwd slot-search bound N=3000");
// rev-scan (v0x198fec/0x198ffc): &A[2999].count = 0x2EF8; count = 3000 (0xBB8)
emitMovw(0x001990ec, 0x2408, 0x2ef8, "rev scan end &A[2999].count");
emitMovw(0x001990fc, 0x08fc, 0x0bb8, "rev scan count N=3000");
// Save serializer & deserializer N = 3000 (7125.0 B bitstream, bitPos==0)
emitMovw(0x0019a5f8, 0x08fc, 0x0bb8, "save serializer N=3000");
emitMovw(0x0019a668, 0x08fc, 0x0bb8, "save deserializer N=3000");
// Runtime quest-item clear loop N = 3000 (v0x3e8a10)
emitMovw(0x003e8b10, 0x08fc, 0x0bb8, "runtime clear loop N=3000");

// Preset block read/write length: 10175 - (632 + 7125) = 2418 B = 0x972 (14*170=2380 + 38 B tail)
// Original instruction at v0x19a548 & v0x19a5c0: mov r2, #4080 (0xe3a02eff)
emit(0x0019a648, 0xe3a02eff, encMovw(2, 0x0972), "preset block write len 2418 (0x972)");
emit(0x0019a6c0, 0xe3a02eff, encMovw(2, 0x0972), "preset block read len 2418 (0x972)");

// Preset guards (V6 5 sites: 24->14 / 23->13)
emit(0x0019ac04, encCmpImm8(12, 24), encCmpImm8(12, 14), "preset bound excl 14");
emit(0x0019ac4c, encCmpImm8(1, 23), encCmpImm8(1, 13), "preset bound incl 13");
emit(0x0019acb0, encCmpImm8(1, 24), encCmpImm8(1, 14), "preset bound excl 14");
emit(0x0019accc, encCmpImm8(1, 24), encCmpImm8(1, 14), "preset bound excl 14");
emit(0x0019ace8, encCmpImm8(1, 23), encCmpImm8(1, 13), "preset bound incl 13");

// cItemBox internal heap backup alloc/copy (6 sites): 0x23F0 -> 0x2EE0 (3000*4 = 12000 B)
for (const [pchOff, note] of [
  [0x0019a9e4, "heap alloc 0x2EE0"],
  [0x0019a9f4, "heap copy 0x2EE0"],
  [0x0019ab44, "heap copy 0x2EE0"],
  [0x0019ab90, "heap alloc 0x2EE0"],
  [0x0019ab9c, "heap copy 0x2EE0"],
  [0x0019abb4, "heap copy 0x2EE0"],
]) {
  emitMovw(pchOff, 0x23f0, 0x2ee0, note);
}

// =============================================================================
// 2. UI capacity getter (v0x198f04): movw r0, #0xBB8; bx lr
// =============================================================================
emit(0x00199004, 0xe92d4010, encMovw(0, 0x0bb8), "capacity getter -> 0xBB8 (3000)");
emit(0x00199008, 0xe59f0030, 0xe12fff1e, "bx lr");

// =============================================================================
// 3. All 30 inline capacity sites (add r0, r0, #1000 -> movw r0, #0xBB8)
// =============================================================================
const INLINE_CAP_SITES = [
  0x00198f74, 0x00199038, 0x001991bc, 0x00199274, 0x0019935c,
  0x001993d8, 0x0019951c, 0x001995f0, 0x00199718, 0x001997a0,
  0x00199818, 0x0019990c, 0x00199a00, 0x00199a98, 0x00199b10,
  0x00199bc8, 0x00199c68, 0x00199cec, 0x00199ee8, 0x00199f40,
  0x0019a034, 0x0019a09c, 0x0019a120, 0x0019a2d8, 0x0019a348,
  0x0019a3c0, 0x0019a448, 0x0019a4f0, 0x0019a564, 0x0019b0c0,
];
for (const pchOff of INLINE_CAP_SITES) {
  emit(pchOff, 0xe2800ffa, encMovw(0, 0x0bb8), "inline capacity -> 0xBB8 (3000)");
}

// =============================================================================
// 4. All 65 cItemBox layout-shift sites (vanilla -> V9 3000-entry full A/B/C/D)
// =============================================================================
const VANILLA_TO_V9 = new Map([
  [0x240a, 0x2efa], // B base (0x1A + 3000*4)
  [0x240c, 0x2efc], // B+2 (count)
  [0x47e0, 0x5dc0], // A+B clear length (2 * 0x2EE0)
  [0x47fa, 0x5dda], // C base (0x2EFA + 0x2EE0)
  [0x59d8, 0x7530], // A+B+C clear length (0x2EE0 + 0x2EE0 + 0x1770)
  [0x59f2, 0x754a], // D base (0x5DDA + 0x1770)
  [0x62d6, 0x80ea], // heap sub-adjust (0x8104 - 0x1A)
  [0x62f0, 0x8104], // heap_ptr (0x754A + 0xBB8 + 2 pad = 0x8104, 4-aligned)
  [0x62f4, 0x8108], // presets[24] base
  [0x631d, 0x8131], // preset rec + 0x29
  [0x631e, 0x8132], // preset rec + 0x2A
  [0x6320, 0x8134], // preset rec + 0x2C
  [0x6322, 0x8136], // preset rec + 0x2E
  [0x72e4, 0x90f8], // objSize (0x8104 + 0xFF4 = 0x90F8, 8-aligned)
]);

const shift65 = JSON.parse(fs.readFileSync(path.join(HERE, "v7-shift-65.json"), "utf8"));
if (shift65.length !== 65) throw new Error(`expected 65 shift sites, got ${shift65.length}`);
for (const [offHex, _v7Bytes, v7Note] of shift65) {
  const pchOff = parseInt(offHex, 16);
  const orig = rdOrig(pchOff);
  if (((orig >>> 20) & 0xff) !== 0x30 || (orig >>> 28) !== 0xe) {
    throw new Error(`shift65 pch 0x${offHex}: orig not movw (0x${orig.toString(16)})`);
  }
  const origImm = (((orig >>> 16) & 0xf) << 12) | (orig & 0xfff);
  const newImm = VANILLA_TO_V9.get(origImm);
  if (newImm === undefined) {
    throw new Error(`shift65 pch 0x${offHex}: unmapped vanilla imm 0x${origImm.toString(16)}`);
  }
  const note = v7Note.replace(/->#0x[0-9a-f]+/i, `->#0x${newImm.toString(16)}`);
  emitMovw(pchOff, origImm, newImm, note);
}

// =============================================================================
// 5. Four additional V7 preset index guards (23->13)
// =============================================================================
emit(0x0019a900, encCmpImm8(1, 23), encCmpImm8(1, 13), "preset guard r1<14");
emit(0x0019a94c, encCmpImm8(1, 23), encCmpImm8(1, 13), "preset guard r1<14");
emit(0x0019b21c, encCmpImm8(4, 23), encCmpImm8(4, 13), "preset guard r4<14");
emit(0x0019b460, encCmpImm8(1, 23), encCmpImm8(1, 13), "preset guard r1<14");

// =============================================================================
// 6. Runtime Sort accumulator guard + count<=99 clamp (v0x199BB8..0x199BE8)
//    Replaces the 13 dead inline-capacity instructions inside 0x199AE4's
//    A[] -> counts[2991] loop (slot 14 at v0x199BEC is already movw r0, #0xBB8).
//    Mathematical guarantee:
//      - Skips id == 0 (ghost) and id >= 2991 (stack OOB on counts[2991]).
//      - Skips count <= 0.
//      - Clamps count > 99 to 99, guaranteeing sum_id ceil(counts[id]/99) <= 3000
//        so B[3000] can never overflow into C[] even on a corrupted save.
// =============================================================================
const SORT_GUARD = [
  // v0x199BB8 (pch 0x199CB8): sub r1, r0, #1          (r0==0 -> 0xFFFFFFFF > 0xBAD)
  [0x00199cb8, 0xe7981100, 0xe2401001, "sort guard: sub r1, r0, #1"],
  // v0x199BBC (pch 0x199CBC): movw r3, #0xbad         (2989 => valid id 1..2990)
  [0x00199cbc, 0xe0811002, 0xe3003bad, "sort guard: movw r3, #0xbad (2989)"],
  // v0x199BC0 (pch 0x199CC0): cmp r1, r3
  [0x00199cc0, 0xe7881100, 0xe1510003, "sort guard: cmp r1, r3 (skip id==0 or id>=2991)"],
  // v0x199BC4 (pch 0x199CC4): bhi 0x199BE4            (delta = (0x199be4-(0x199bc4+8))/4 = +6)
  [0x00199cc4, 0xe5970000, 0x8a000006, "sort guard: bhi 0x199be4"],
  // v0x199BC8 (pch 0x199CC8): cmp r2, #0
  [0x00199cc8, 0xe5905958, 0xe3520000, "sort guard: cmp r2, #0 (skip count<=0)"],
  // v0x199BCC (pch 0x199CCC): ble 0x199BE4            (delta = (0x199be4-(0x199bcc+8))/4 = +4)
  [0x00199ccc, 0xeb0e2f29, 0xda000004, "sort guard: ble 0x199be4"],
  // v0x199BD0 (pch 0x199CD0): cmp r2, #99
  [0x00199cd0, 0xe1600980, 0xe3520063, "sort guard: cmp r2, #99"],
  // v0x199BD4 (pch 0x199CD4): movgt r2, #99           (clamp count<=99 -> <=3000 B stacks)
  [0x00199cd4, 0xe7e01b55, 0xc3a02063, "sort guard: movgt r2, #99"],
  // v0x199BD8 (pch 0x199CD8): ldr r1, [r8, r0, lsl #2]
  [0x00199cd8, 0xe7e02ad5, 0xe7981100, "sort guard: ldr r1, [r8, r0, lsl #2]"],
  // v0x199BDC (pch 0x199CDC): add r1, r1, r2
  [0x00199cdc, 0xe2866001, 0xe0811002, "sort guard: add r1, r1, r2"],
  // v0x199BE0 (pch 0x199CE0): str r1, [r8, r0, lsl #2]
  [0x00199ce0, 0xe2844004, 0xe7881100, "sort guard: str r1, [r8, r0, lsl #2]"],
  // v0x199BE4 (pch 0x199CE4): add r6, r6, #1
  [0x00199ce4, 0xe0821001, 0xe2866001, "sort guard: add r6, r6, #1"],
  // v0x199BE8 (pch 0x199CE8): add r4, r4, #4
  [0x00199ce8, 0xe1000a81, 0xe2844004, "sort guard: add r4, r4, #4"],
];
for (const [pchOff, orig, word, note] of SORT_GUARD) {
  emit(pchOff, orig, word, note);
}

// =============================================================================
// 7. All 23 Quest Reward screen (0x667DC0..0x66A278) ItemBox->A snapshot sites
//    Previously unpatched in V7/V8: allocated & memcpy'd only 0x23F0 (2300*4) B
//    into [this+696] / [this+700] and back into ItemBox->A (obj+0x1A), leaving
//    Pages 24..30 desynced after quest-reward send/cancel preview operations.
// =============================================================================
const QUEST_REWARD_SNAPSHOT_SITES = [
  [0x00667ed8, "quest reward boxBackup1 alloc 0x2EE0"],
  [0x00667ee8, "quest reward boxBackup1 copy 0x2EE0"],
  [0x00667f0c, "quest reward boxBackup2 alloc 0x2EE0"],
  [0x00667f18, "quest reward boxBackup2 copy 0x2EE0"],
  [0x00667ff4, "quest reward ctor2 boxBackup1 alloc 0x2EE0"],
  [0x00668004, "quest reward ctor2 boxBackup1 copy 0x2EE0"],
  [0x00668028, "quest reward ctor2 boxBackup2 alloc 0x2EE0"],
  [0x00668034, "quest reward ctor2 boxBackup2 copy 0x2EE0"],
  [0x006680a8, "quest reward dtor restore boxBackup1 0x2EE0"],
  [0x006685b4, "quest reward fn6684a0 restore boxBackup2 0x2EE0"],
  [0x0066861c, "quest reward fn6684a0 restore boxBackup1 0x2EE0"],
  [0x006686d8, "quest reward fn6684a0 restore boxBackup1 #2 0x2EE0"],
  [0x00668754, "quest reward fn6684a0 save boxBackup2 0x2EE0"],
  [0x006687e8, "quest reward fn668680 restore boxBackup2 0x2EE0"],
  [0x00668b28, "quest reward fn668680 restore boxBackup1 0x2EE0"],
  [0x00668d28, "quest reward fn668c00 restore boxBackup2 0x2EE0"],
  [0x00668d6c, "quest reward fn668c00 restore boxBackup1 0x2EE0"],
  [0x00669020, "quest reward fn668f00 restore boxBackup1 0x2EE0"],
  [0x00669088, "quest reward fn668f00 save boxBackup2 0x2EE0"],
  [0x006692e4, "quest reward fn6691c0 restore boxBackup2 0x2EE0"],
  [0x00669334, "quest reward fn6691c0 restore boxBackup1 0x2EE0"],
  [0x0066a354, "quest reward fn66a240 restore boxBackup2 0x2EE0"],
  [0x0066a378, "quest reward fn66a240 restore boxBackup1 0x2EE0"],
];
for (const [pchOff, note] of QUEST_REWARD_SNAPSHOT_SITES) {
  emitMovw(pchOff, 0x23f0, 0x2ee0, note);
}

const header = `@nsobid-FB08F1D20FD1204FE7070672777F869B

# MHGU [0100770008DD8000] v1.4.0 - ITEM BOX EXPANSION V9 (30 FULL PAGES)
# N=3000 (0xBB8). box bitstream 7125B exact @0x278; presets 24->14 @0x1E4D (2418B block, 38B tail).
# Fixes Issue #1: exact 30x100 full pages (no Page 30 last-8-slots B[0..7] mirror),
#   B/C/D all 3000-sized (zero V7 R2 overflow), 23 Quest Reward snapshot sites 0x23F0->0x2EE0,
#   Sort guard skips id==0 / id>=2991 / count<=0 and clamps count<=99 (zero B[] overflow).
# Layout: A 0x001A (0x2EE0 B); B 0x2EFA/0x2EFC (0x2EE0 B); C 0x5DDA (0x1770 B);
#   D 0x754A (0xBB8 B + 2B pad); heap 0x8104; adj 0x80EA; preset 0x8108;
#   rec 0x8131/32/34/36; obj 0x90F8.
# Migrate vanilla/V7 saves first via tools/migrate-save.html or tools/migrate-save-v7.mjs.
# Enable ONLY this patch (disable older V7/V8 patches). Lines = flat file offsets (vaddr+0x100).
@flag print_values

@enabled
`;

const body =
  entries
    .map((e) => `${e.pchOff.toString(16).padStart(8, "0")} ${toHexLE(e.word)}   // ${e.note}`)
    .join("\n") + "\n@stop\n";

fs.writeFileSync(OUT_PATH, header + body, "utf8");
console.log(`V9 pchtxt written: ${OUT_PATH}`);
console.log(`Total enabled instruction words: ${entries.length} (all verified against ${path.basename(FLAT_PATH)})`);
