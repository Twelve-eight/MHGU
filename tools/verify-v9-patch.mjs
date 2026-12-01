#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Offline ARM32 execution simulator & static verifier for MHGU v1.4.0 Item Box V9 (3000 slots).
//
// Executes the REAL patched ARM32 instructions from main.140.flat.bin + patch/1.4.0.pchtxt (or 1.4.0-core-170w.pchtxt):
//   - Strict Yuzu/Suyu/Eden ips_layer.cpp .pchtxt parse check (no blank lines, no "#" lines, no trailing-space/inline comments in @enabled, valid @nsobid)
//   - All 210 (full) or 170 (core) patched words decoded & cross-checked against unpatched binary
//   - Targeted two-range residual scan (0 unpatched 0x23F0 in 0x667D00..0x66AA00 QuestReward, 0 unpatched cItemBox #1000 in 0x198BB0..0x19B700)
//   - ARM32 execution of:
//       * 0x198F04 getCapacity() == 3000
//       * 0x198F44 rev-scan2, 0x198F90 fwd-scan, 0x198FE8 rev-scan (slots 0, 1, 2998, 2999, absent)
//       * 0x19A4EC Save_Deserialize & 0x19A55C Save_Serialize (via real 0x3DF1B8..0x3DF378 ARM32!)
//       * 0x199AE4 Sort_A_to_B, 0x199D6C Commit_B_to_A, 0x199E98 Rebuild_D (cases 0, 1, 2)
//         with strict memory watchpoints proving ZERO stack OOB, ZERO B/C/D/heap/preset overflow,
//         Page 30 A[2992..2999] completely disjoint from B[0..7], and hostile input (id=0, id>=2991,
//         count=127) safely guarded & clamped.
//   - UI_RenderBoxPage (0x5B8014) Page 30 (page=29) exact address non-overlap proof.
//
// Usage:
//   node tools/verify-v9-patch.mjs [--pchtxt patch/1.4.0.pchtxt] [--core-170] [--flat <main.140.flat.bin>] [--sample <vanilla-system>] [--no-sample]

import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const args = process.argv.slice(2);
const pchIdx = args.indexOf("--pchtxt");
const EXPECT_CORE_170 = args.includes("--core-170");
const NO_SAMPLE = args.includes("--no-sample");
const PCH_PATH =
  pchIdx >= 0
    ? path.resolve(args[pchIdx + 1])
    : path.join(ROOT, EXPECT_CORE_170 ? "patch/1.4.0-core-170w.pchtxt" : "patch/1.4.0.pchtxt");
let passedCount = 0;
let skippedCount = 0;
const markPass = (msg) => {
  passedCount++;
  console.log(msg);
};
const markSkip = (msg) => {
  skippedCount++;
  console.log(msg);
};
const flatIdx = args.indexOf("--flat");
const sampleIdx = args.indexOf("--sample");
const FLAT_CANDIDATES = [
  flatIdx >= 0 ? path.resolve(args[flatIdx + 1]) : null,
  process.env.FLAT || null,
  process.env.MHGU_IMAGE || null,
  path.join(ROOT, "main.140.flat.bin"),
  path.resolve(ROOT, "../MHGU-private/main.140.flat.bin"),
].filter(Boolean);
const FLAT_PATH = FLAT_CANDIDATES.find((p) => fs.existsSync(p));
if (!FLAT_PATH) throw new Error("main.140.flat.bin not found");

process.env.FLAT = FLAT_PATH;
const { decode, TEXT_END } = await import("./mhgu/arm32.mjs");

// =============================================================================
// 1. Strict yuzu/suyu/Eden ips_layer.cpp-equivalent .pchtxt parser
// =============================================================================
function parsePchtxtStrict(filePath) {
  const lines = fs.readFileSync(filePath, "utf8").split(/\r?\n/);
  let nsobid = null;
  let offsetShift = 0;
  const records = new Map();
  let enabledBlocks = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.trimStart().startsWith("#")) {
      throw new Error(`pchtxt line ${i + 1}: '#' comment forbidden (breaks pre-PR#4124 Eden parsers); use '//' comments before @enabled`);
    }
    if (line.startsWith("@stop")) break;
    if (line.startsWith("@nsobid-")) {
      nsobid = line.slice(8).trim();
    } else if (line.startsWith("@enabled")) {
      enabledBlocks++;
      while (i + 1 < lines.length) {
        const pl = lines[++i];
        if (pl.startsWith("//")) continue;
        if (pl.trimStart().startsWith("#")) {
          throw new Error(`pchtxt line ${i + 1}: '#' comment inside @enabled forbidden (breaks pre-PR#4124 Eden parsers)`);
        }
        if (pl.startsWith("@enabled") || pl.startsWith("@disabled")) { i--; break; }
        if (pl.startsWith("@stop")) {
          // In ips_layer.cpp:270-272, @stop inside @enabled is skipped as an unknown @-directive rather than stopping!
          // Fail if any non-empty line follows @stop inside @enabled (would silently execute in real emulators).
          for (let j = i + 1; j < lines.length; j++) {
            if (lines[j].trim().length > 0) {
              throw new Error(`pchtxt line ${i + 1}: @stop inside @enabled followed by non-empty line ${j + 1} (ips_layer.cpp ignores @stop inside @enabled!)`);
            }
          }
          i--;
          break;
        }
        if (pl.startsWith("@")) {
          const m = pl.match(/^@flag\s+offset_shift\s+(0x[0-9a-fA-F]+|-?\d+)/);
          if (m) offsetShift = parseInt(m[1], 0);
          continue;
        }
        // Mirror ips_layer.cpp:276: lines < 11 chars silently terminate the patch block!
        if (pl.length < 11) {
          throw new Error(`pchtxt line ${i + 1} has length ${pl.length} < 11 inside @enabled (ips_layer.cpp would silently truncate remaining patches!): ${JSON.stringify(pl)}`);
        }
        // Enforce zero trailing spaces / zero inline comments inside @enabled (prevents Eden PR#3911..#4336 find_last_of empty-hex bug!)
        if (!/^[0-9a-fA-F]{8} [0-9a-fA-F]{8}$/.test(pl)) {
          throw new Error(
            `pchtxt line ${i + 1} must be exact "OOOOOOOO HHHHHHHH" with zero trailing whitespace or inline comments (Eden PR#3911..#4336 compat): ${JSON.stringify(pl)}`,
          );
        }
        const off = (parseInt(pl.slice(0, 8), 16) + offsetShift) >>> 0;
        const hex = pl.slice(9, 17);
        const bytes = Buffer.from(hex, "hex");
        assert.ok(!records.has(off), `duplicate offset 0x${off.toString(16)}`);
        records.set(off, bytes);
      }
    }
  }
  assert.equal(nsobid, "FB08F1D20FD1204FE7070672777F869B", `unexpected @nsobid: ${nsobid}`);
  assert.equal(enabledBlocks, 1, `expected 1 @enabled block, got ${enabledBlocks}`);
  return records;
}

const origBuf = fs.readFileSync(FLAT_PATH);
const patchedBuf = Buffer.from(origBuf);
const records = parsePchtxtStrict(PCH_PATH);
const expectedWordCount = EXPECT_CORE_170 ? 170 : 210;
assert.equal(records.size, expectedWordCount, `expected ${expectedWordCount} patch records, got ${records.size}`);
for (const [off, bytes] of records) {
  assert.equal(bytes.length, 4, `record at 0x${off.toString(16)} length ${bytes.length} != 4`);
  assert.ok(off >= 0x100 && off + 4 <= 0x100 + TEXT_END, `record 0x${off.toString(16)} outside .text`);
  bytes.copy(patchedBuf, off);
}
markPass(`PASS [1/11] ips_layer.cpp strict parse (Eden/Yuzu/Suyu clean format): ${records.size} 4-byte ARM32 records applied cleanly`);

// Residual scan on patched binary
let unpatched667 = 0;
for (let v = 0x667d00; v < 0x66aa00; v += 4) {
  const w = patchedBuf.readUInt32LE(v + 0x100);
  if (((w >>> 20) & 0xff) === 0x30) {
    const imm = (((w >>> 16) & 0xf) << 12) | (w & 0xfff);
    if (imm === 0x23f0) unpatched667++;
  }
}
assert.equal(unpatched667, 0, `found ${unpatched667} unpatched movw #0x23f0 in 0x667D00..0x66AA00`);

let unpatchedItemBox1000 = 0;
for (let v = 0x198bb0; v < 0x19b700; v += 4) {
  if (patchedBuf.readUInt32LE(v + 0x100) === 0xe2800ffa) unpatchedItemBox1000++;
}
assert.equal(unpatchedItemBox1000, 0, `found ${unpatchedItemBox1000} unpatched add r0, r0, #1000 in cItemBox`);
markPass(`PASS [2/11] Two-range residual scan: 0 unpatched #0x23f0 in QuestReward (0x667D00..0x66AA00), 0 unpatched inline #1000 in cItemBox (0x198BB0..0x19B700)`);

// =============================================================================
// 2. Minimal exact ARMv7-A (ARM32) CPU simulator with memory watchpoints
// =============================================================================
class Arm32Sim {
  constructor(codeBuf) {
    this.code = codeBuf; // flat binary: vaddr -> codeBuf[vaddr + 0x100]
    this.regs = new Uint32Array(16);
    this.N = 0; this.Z = 0; this.C = 0; this.V = 0;
    this.memRegions = []; // { base, buf, name, watchWrite?: (off, size, pc)=>void }
    this.hooks = new Map(); // vaddr -> (sim) => void (must set PC or return)
    this.steps = 0;
  }

  addRegion(base, size, name, watchWrite = null) {
    const buf = Buffer.alloc(size);
    this.memRegions.push({ base: base >>> 0, end: (base + size) >>> 0, buf, name, watchWrite });
    return buf;
  }

  findMem(addr, size, isWrite) {
    addr = addr >>> 0;
    for (const r of this.memRegions) {
      if (addr >= r.base && addr + size <= r.end) {
        if (isWrite && r.watchWrite) r.watchWrite(addr - r.base, size, this.regs[15]);
        return { buf: r.buf, off: addr - r.base };
      }
    }
    // Allow read-only access to code/rodata image (flat offset = addr + 0x100)
    if (!isWrite && addr + 0x100 + size <= this.code.length) {
      return { buf: this.code, off: addr + 0x100 };
    }
    throw new Error(`MEMORY FAULT ${isWrite ? "WRITE" : "READ"} @0x${addr.toString(16)} (${size}B) from PC=0x${this.regs[15].toString(16)}`);
  }

  r8(a) { const m = this.findMem(a, 1, false); return m.buf[m.off]; }
  r16(a) { const m = this.findMem(a, 2, false); return m.buf.readUInt16LE(m.off); }
  r32(a) { const m = this.findMem(a, 4, false); return m.buf.readUInt32LE(m.off); }
  w8(a, v) { const m = this.findMem(a, 1, true); m.buf[m.off] = v & 0xff; }
  w16(a, v) { const m = this.findMem(a, 2, true); m.buf.writeUInt16LE(v & 0xffff, m.off); }
  w32(a, v) { const m = this.findMem(a, 4, true); m.buf.writeUInt32LE(v >>> 0, m.off); }

  condPass(cond) {
    switch (cond) {
      case 0: return this.Z === 1;
      case 1: return this.Z === 0;
      case 2: return this.C === 1;
      case 3: return this.C === 0;
      case 4: return this.N === 1;
      case 5: return this.N === 0;
      case 6: return this.V === 1;
      case 7: return this.V === 0;
      case 8: return this.C === 1 && this.Z === 0;
      case 9: return this.C === 0 || this.Z === 1;
      case 10: return this.N === this.V;
      case 11: return this.N !== this.V;
      case 12: return this.Z === 0 && this.N === this.V;
      case 13: return this.Z === 1 || this.N !== this.V;
      case 14: return true;
      default: throw new Error(`cond 0x${cond.toString(16)}`);
    }
  }

  setNZ(v) { this.N = (v >>> 31) & 1; this.Z = (v >>> 0) === 0 ? 1 : 0; }
  addWithFlags(a, b) {
    const ua = a >>> 0, ub = b >>> 0;
    const sum = ua + ub;
    const r = sum >>> 0;
    this.setNZ(r);
    this.C = sum > 0xffffffff ? 1 : 0;
    this.V = ((~(ua ^ ub) & (ua ^ r)) >>> 31) & 1;
    return r;
  }
  subWithFlags(a, b) {
    const ua = a >>> 0, ub = b >>> 0;
    const r = (ua - ub) >>> 0;
    this.setNZ(r);
    this.C = ua >= ub ? 1 : 0;
    this.V = (((ua ^ ub) & (ua ^ r)) >>> 31) & 1;
    return r;
  }

  getReg(n, pc) { return n === 15 ? (pc + 8) >>> 0 : this.regs[n]; }

  evalShift(val, st, amt, carryIn, isRegShift = false) {
    val = val >>> 0;
    if (amt === 0) {
      if (isRegShift) return [val, carryIn];
      if (st === 0) return [val, carryIn];
      if (st === 1) return [0, (val >>> 31) & 1];
      if (st === 2) return [val & 0x80000000 ? 0xffffffff : 0, (val >>> 31) & 1];
      return [((carryIn << 31) | (val >>> 1)) >>> 0, val & 1];
    }
    if (st === 0) {
      if (amt < 32) return [(val << amt) >>> 0, (val >>> (32 - amt)) & 1];
      return [0, amt === 32 ? (val & 1) : 0];
    }
    if (st === 1) {
      if (amt < 32) return [(val >>> amt) >>> 0, (val >>> (amt - 1)) & 1];
      return [0, amt === 32 ? (val >>> 31) & 1 : 0];
    }
    if (st === 2) return [((val | 0) >> Math.min(amt, 31)) >>> 0, (val >>> Math.min(amt - 1, 31)) & 1];
    const r = amt & 31;
    const out = r === 0 ? val : ((val >>> r) | (val << (32 - r))) >>> 0;
    return [out, (out >>> 31) & 1];
  }

  call(entry, r0 = 0, r1 = 0, r2 = 0, r3 = 0, maxSteps = 20_000_000) {
    const SENTINEL = 0xfffffffe;
    this.regs[0] = r0 >>> 0; this.regs[1] = r1 >>> 0; this.regs[2] = r2 >>> 0; this.regs[3] = r3 >>> 0;
    this.regs[14] = SENTINEL;
    this.regs[15] = entry >>> 0;
    let localSteps = 0;

    while (this.regs[15] !== SENTINEL) {
      if (++localSteps > maxSteps) throw new Error(`step limit exceeded at PC=0x${this.regs[15].toString(16)}`);
      this.steps++;
      const pc = this.regs[15];

      if (this.hooks.has(pc)) {
        this.hooks.get(pc)(this);
        this.regs[15] = this.regs[14];
        continue;
      }

      const w = this.code.readUInt32LE(pc + 0x100);
      const cond = w >>> 28;
      if (cond === 0xf) throw new Error(`unhandled cond=0xF @0x${pc.toString(16)}: ${decode(w, pc)}`);
      if (!this.condPass(cond)) { this.regs[15] = (pc + 4) >>> 0; continue; }

      const op27_25 = (w >>> 25) & 7;

      // Branch / BL
      if (op27_25 === 5) {
        let off = (w & 0xffffff) << 2;
        if (off & 0x2000000) off -= 0x4000000;
        if (w & 0x01000000) this.regs[14] = (pc + 4) >>> 0;
        this.regs[15] = (pc + 8 + off) >>> 0;
        continue;
      }

      // BX rm
      if ((w & 0x0ffffff0) === 0x012fff10) {
        const rm = w & 0xf;
        this.regs[15] = this.getReg(rm, pc) & ~1;
        continue;
      }

      // CLZ rd, rm
      if ((w & 0x0fff0ff0) === 0x016f0f10) {
        const rd = (w >>> 12) & 0xf, rm = w & 0xf;
        this.regs[rd] = Math.clz32(this.regs[rm]);
        this.regs[15] = (pc + 4) >>> 0;
        continue;
      }

      // LDM / STM (push / pop / etc.)
      if (op27_25 === 4) {
        const P = (w >>> 24) & 1, U = (w >>> 23) & 1, Wb = (w >>> 21) & 1, L = (w >>> 20) & 1;
        const rn = (w >>> 16) & 0xf;
        const list = w & 0xffff;
        let count = 0;
        for (let i = 0; i < 16; i++) if (list & (1 << i)) count++;
        let base = this.regs[rn];
        let addr = U ? (P ? base + 4 : base) : (P ? base - count * 4 : base - count * 4 + 4);
        let jumped = false;
        for (let i = 0; i < 16; i++) {
          if (!(list & (1 << i))) continue;
          if (L) {
            const v = this.r32(addr >>> 0);
            if (i === 15) { this.regs[15] = v; jumped = true; }
            else this.regs[i] = v;
          } else {
            this.w32(addr >>> 0, i === 15 ? (pc + 8) >>> 0 : this.regs[i]);
          }
          addr += 4;
        }
        if (Wb && !(L && (list & (1 << rn)))) this.regs[rn] = (U ? base + count * 4 : base - count * 4) >>> 0;
        if (!jumped) this.regs[15] = (pc + 4) >>> 0;
        continue;
      }

      // MOVW / MOVT (bits 27:20 = 0011 0000 or 0011 0100)
      if (((w >>> 20) & 0xfb) === 0x30) {
        const rd = (w >>> 12) & 0xf;
        const imm16 = (((w >>> 16) & 0xf) << 12) | (w & 0xfff);
        if ((w >>> 22) & 1) this.regs[rd] = ((imm16 << 16) | (this.regs[rd] & 0xffff)) >>> 0;
        else this.regs[rd] = imm16 >>> 0;
        this.regs[15] = (pc + 4) >>> 0;
        continue;
      }

      // Media: UBFX / SBFX / UXTH / UXTB / UXTAH / UXTAB
      if (((w >>> 25) & 7) === 3 && ((w >>> 4) & 1) === 1) {
        // UBFX: bits 27:21 = 0111111, bits 6:4 = 101
        if (((w >>> 21) & 0x7f) === 0x3f && ((w >>> 4) & 7) === 5) {
          const width = ((w >>> 16) & 0x1f) + 1, rd = (w >>> 12) & 0xf, lsb = (w >>> 7) & 0x1f, rn = w & 0xf;
          const mask = width === 32 ? 0xffffffff : ((1 << width) - 1) >>> 0;
          this.regs[rd] = ((this.regs[rn] >>> lsb) & mask) >>> 0;
          this.regs[15] = (pc + 4) >>> 0;
          continue;
        }
        // SBFX: bits 27:21 = 0111101, bits 6:4 = 101
        if (((w >>> 21) & 0x7f) === 0x3d && ((w >>> 4) & 7) === 5) {
          const width = ((w >>> 16) & 0x1f) + 1, rd = (w >>> 12) & 0xf, lsb = (w >>> 7) & 0x1f, rn = w & 0xf;
          if (width === 32) {
            this.regs[rd] = (this.regs[rn] >>> lsb) >>> 0;
          } else {
            let v = (this.regs[rn] >>> lsb) & ((1 << width) - 1);
            if (v & (1 << (width - 1))) v -= 1 << width;
            this.regs[rd] = v >>> 0;
          }
          this.regs[15] = (pc + 4) >>> 0;
          continue;
        }
        // UXTH / UXTB / UXTAH / UXTAB
        if (((w >>> 23) & 0x1f) === 0x0d && ((w >>> 4) & 0x3f) === 0x07) {
          const op = (w >>> 20) & 7, rn = (w >>> 16) & 0xf, rd = (w >>> 12) & 0xf, rot = ((w >>> 10) & 3) * 8, rm = w & 0xf;
          const rotated = rot ? ((this.regs[rm] >>> rot) | (this.regs[rm] << (32 - rot))) >>> 0 : this.regs[rm];
          let ext;
          if (op === 6) ext = rotated & 0xff;
          else if (op === 7) ext = rotated & 0xffff;
          else throw new Error(`unhandled extend op=${op} @0x${pc.toString(16)}: ${decode(w, pc)}`);
          this.regs[rd] = (rn === 15 ? ext : (this.regs[rn] + ext)) >>> 0;
          this.regs[15] = (pc + 4) >>> 0;
          continue;
        }
        // BFI / BFC: bits 27:21 = 0111110, bits 6:4 = 001 (rn=15 -> BFC)
        if (((w >>> 21) & 0x7f) === 0x3e && ((w >>> 4) & 7) === 1) {
          const msb = (w >>> 16) & 0x1f, rd = (w >>> 12) & 0xf, lsb = (w >>> 7) & 0x1f, rn = w & 0xf;
          const width = msb - lsb + 1;
          if (width <= 0) throw new Error(`invalid BFI/BFC width @0x${pc.toString(16)}: ${decode(w, pc)}`);
          const wMask = width === 32 ? 0xffffffff : (((1 << width) - 1) >>> 0);
          const fieldMask = (wMask << lsb) >>> 0;
          if (rn === 15) this.regs[rd] = (this.regs[rd] & ~fieldMask) >>> 0;
          else this.regs[rd] = ((this.regs[rd] & ~fieldMask) | (((this.regs[rn] & wMask) << lsb) >>> 0)) >>> 0;
          this.regs[15] = (pc + 4) >>> 0;
          continue;
        }
        // SDIV / UDIV: cond | 0111 00U1 | Rd | 1111 | Rm | 0001 | Rn
        // Mask 0x0fd0f0f0 enforces bit22===0 and bits15:12===0xf (rejects SMMUL/SMMLA).
        if ((w & 0x0fd0f0f0) === 0x0710f010) {
          const isU = (w >>> 21) & 1;
          const rd = (w >>> 16) & 0xf, rm = (w >>> 8) & 0xf, rn = w & 0xf;
          const num = isU ? (this.regs[rn] >>> 0) : (this.regs[rn] | 0);
          const den = isU ? (this.regs[rm] >>> 0) : (this.regs[rm] | 0);
          this.regs[rd] = den === 0 ? 0 : (Math.trunc(num / den) >>> 0);
          this.regs[15] = (pc + 4) >>> 0;
          continue;
        }
        throw new Error(`unhandled media @0x${pc.toString(16)}: ${decode(w, pc)}`);
      }

      // Multiply & Multiply-Long (bits 27:24 = 0000, bits 7:4 = 1001)
      if (((w >>> 24) & 0xf) === 0 && ((w >>> 4) & 0xf) === 9) {
        const op = (w >>> 21) & 7;
        const S = (w >>> 20) & 1;
        const rd = (w >>> 16) & 0xf, ra = (w >>> 12) & 0xf, rm = (w >>> 8) & 0xf, rn = w & 0xf;
        if (op === 0) { // MUL / MULS
          this.regs[rd] = Math.imul(this.regs[rn], this.regs[rm]) >>> 0;
          if (S) this.setNZ(this.regs[rd]);
        } else if (op === 1) { // MLA / MLAS
          this.regs[rd] = (Math.imul(this.regs[rn], this.regs[rm]) + this.regs[ra]) >>> 0;
          if (S) this.setNZ(this.regs[rd]);
        } else if (op === 3 && S === 0) { // MLS rd = ra - rn*rm (S must be 0)
          this.regs[rd] = ((this.regs[ra] >>> 0) - Math.imul(this.regs[rn], this.regs[rm])) >>> 0;
        } else if (op === 4) { // UMULL / UMULLS rdLo=ra, rdHi=rd
          const prod = BigInt(this.regs[rn] >>> 0) * BigInt(this.regs[rm] >>> 0);
          this.regs[ra] = Number(prod & 0xffffffffn) >>> 0;
          this.regs[rd] = Number((prod >> 32n) & 0xffffffffn) >>> 0;
          if (S) {
            this.N = (this.regs[rd] >>> 31) & 1;
            this.Z = (this.regs[rd] === 0 && this.regs[ra] === 0) ? 1 : 0;
          }
        } else {
          throw new Error(`unhandled mul op=${op} @0x${pc.toString(16)}: ${decode(w, pc)}`);
        }
        this.regs[15] = (pc + 4) >>> 0;
        continue;
      }

      // Halfword / signed-byte multiply (SMULBB / SMLABB): bits 27:23 = 00010, bit 7=1, bit 4=0
      if (((w >>> 23) & 0x1f) === 2 && ((w >>> 7) & 1) === 1 && ((w >>> 4) & 1) === 0) {
        const op = (w >>> 21) & 3;
        const rd = (w >>> 16) & 0xf, ra = (w >>> 12) & 0xf, rm = (w >>> 8) & 0xf, rn = w & 0xf;
        const nTop = (w >>> 5) & 1, mTop = (w >>> 6) & 1;
        const sx16 = (v) => ((v & 0xffff) << 16) >> 16;
        const a = sx16(nTop ? this.regs[rn] >>> 16 : this.regs[rn]);
        const b = sx16(mTop ? this.regs[rm] >>> 16 : this.regs[rm]);
        if (op === 0) this.regs[rd] = ((a * b) + (this.regs[ra] | 0)) >>> 0; // SMLABB
        else if (op === 3) this.regs[rd] = (a * b) >>> 0; // SMULBB
        else throw new Error(`unhandled half-mul op=${op} @0x${pc.toString(16)}: ${decode(w, pc)}`);
        this.regs[15] = (pc + 4) >>> 0;
        continue;
      }

      // Extra load/store: LDRH/STRH/LDRSH/LDRSB (bits 27:25 = 000, bit 7=1, bit 4=1, bits 6:5 != 00)
      if (op27_25 === 0 && ((w >>> 7) & 1) === 1 && ((w >>> 4) & 1) === 1 && ((w >>> 5) & 3) !== 0) {
        const P = (w >>> 24) & 1, U = (w >>> 23) & 1, I = (w >>> 22) & 1, W = (w >>> 21) & 1, L = (w >>> 20) & 1;
        const rn = (w >>> 16) & 0xf, rt = (w >>> 12) & 0xf, op2 = (w >>> 5) & 3;
        const off = I ? (((w >>> 8) & 0xf) << 4) | (w & 0xf) : this.regs[w & 0xf];
        const base = this.getReg(rn, pc);
        const idxAddr = (U ? base + off : base - off) >>> 0;
        const addr = P ? idxAddr : base;
        if (L && op2 === 1) this.regs[rt] = this.r16(addr); // LDRH
        else if (!L && op2 === 1) this.w16(addr, this.regs[rt]); // STRH
        else if (L && op2 === 2) { let v = this.r8(addr); if (v & 0x80) v -= 256; this.regs[rt] = v >>> 0; } // LDRSB
        else if (L && op2 === 3) { let v = this.r16(addr); if (v & 0x8000) v -= 65536; this.regs[rt] = v >>> 0; } // LDRSH
        else throw new Error(`unhandled extra ldst L=${L} op2=${op2} @0x${pc.toString(16)}: ${decode(w, pc)}`);
        if (!P || W) this.regs[rn] = idxAddr;
        this.regs[15] = (pc + 4) >>> 0;
        continue;
      }

      // Single-word/byte load/store (bits 27:26 = 01)
      if (((w >>> 26) & 3) === 1) {
        const I = (w >>> 25) & 1, P = (w >>> 24) & 1, U = (w >>> 23) & 1, B = (w >>> 22) & 1, W = (w >>> 21) & 1, L = (w >>> 20) & 1;
        const rn = (w >>> 16) & 0xf, rt = (w >>> 12) & 0xf;
        let off;
        if (!I) off = w & 0xfff;
        else {
          const rm = w & 0xf, st = (w >>> 5) & 3, amt = (w >>> 7) & 0x1f;
          off = this.evalShift(this.regs[rm], st, amt, this.C)[0];
        }
        const base = this.getReg(rn, pc);
        const idxAddr = (U ? base + off : base - off) >>> 0;
        const addr = P ? idxAddr : base;
        let jumped = false;
        if (L) {
          const val = B ? this.r8(addr) : this.r32(addr);
          if (rt === 15) { this.regs[15] = val; jumped = true; }
          else this.regs[rt] = val;
        } else {
          if (B) this.w8(addr, this.regs[rt]);
          else this.w32(addr, rt === 15 ? (pc + 8) >>> 0 : this.regs[rt]);
        }
        if (!P || W) this.regs[rn] = idxAddr;
        if (!jumped) this.regs[15] = (pc + 4) >>> 0;
        continue;
      }

      // Data processing (bits 27:26 = 00)
      if (((w >>> 26) & 3) === 0) {
        const I = (w >>> 25) & 1, op = (w >>> 21) & 0xf, S = (w >>> 20) & 1;
        const rn = (w >>> 16) & 0xf, rd = (w >>> 12) & 0xf;
        let op2, shiftC = this.C;
        if (I) {
          const imm = w & 0xff, rot = ((w >>> 8) & 0xf) * 2;
          op2 = rot === 0 ? imm : ((imm >>> rot) | (imm << (32 - rot))) >>> 0;
          if (rot !== 0) shiftC = (op2 >>> 31) & 1;
        } else {
          const rm = w & 0xf, st = (w >>> 5) & 3;
          const isRegShift = Boolean((w >>> 4) & 1);
          const amt = isRegShift ? (this.regs[(w >>> 8) & 0xf] & 0xff) : ((w >>> 7) & 0x1f);
          [op2, shiftC] = this.evalShift(this.getReg(rm, pc), st, amt, this.C, isRegShift);
        }
        const a = this.getReg(rn, pc);
        let res = 0, writeRd = true;
        switch (op) {
          case 0: res = (a & op2) >>> 0; if (S) { this.setNZ(res); this.C = shiftC; } break;
          case 1: res = (a ^ op2) >>> 0; if (S) { this.setNZ(res); this.C = shiftC; } break;
          case 2: res = S ? this.subWithFlags(a, op2) : (a - op2) >>> 0; break;
          case 3: res = S ? this.subWithFlags(op2, a) : (op2 - a) >>> 0; break;
          case 4: res = S ? this.addWithFlags(a, op2) : (a + op2) >>> 0; break;
          case 8: res = (a & op2) >>> 0; this.setNZ(res); this.C = shiftC; writeRd = false; break;
          case 9: res = (a ^ op2) >>> 0; this.setNZ(res); this.C = shiftC; writeRd = false; break;
          case 10: this.subWithFlags(a, op2); writeRd = false; break;
          case 11: this.addWithFlags(a, op2); writeRd = false; break;
          case 12: res = (a | op2) >>> 0; if (S) { this.setNZ(res); this.C = shiftC; } break;
          case 13: res = op2 >>> 0; if (S) { this.setNZ(res); this.C = shiftC; } break;
          case 14: res = (a & ~op2) >>> 0; if (S) { this.setNZ(res); this.C = shiftC; } break;
          case 15: res = (~op2) >>> 0; if (S) { this.setNZ(res); this.C = shiftC; } break;
          default: throw new Error(`unhandled DP op=${op} @0x${pc.toString(16)}: ${decode(w, pc)}`);
        }
        if (writeRd) {
          this.regs[rd] = res >>> 0;
          if (rd === 15) continue;
        }
        this.regs[15] = (pc + 4) >>> 0;
        continue;
      }

      throw new Error(`unhandled ARM32 instruction @0x${pc.toString(16)}: 0x${w.toString(16)} (${decode(w, pc)})`);
    }
    return this.regs[0];
  }
}

// =============================================================================
// 3. Build simulated runtime environment for cItemBox (objSize = 0x90F8)
// =============================================================================
const OBJ_BASE = 0x20000000;
const OBJ_SIZE = 0x90f8;
const STACK_BASE = 0x30000000;
const STACK_SIZE = 0x10000;
const SAVE_BASE = 0x40000000;
const SAVE_SIZE = 0x4000; // holds 10175+ bytes of hunter item/preset/pouch slice
const STREAM_BASE = 0x41000000;
const ITEMDB_BASE = 0x50000000; // fake ItemData[2991] records (32 B each)
const FAKE_SINGLETON = 0x60000000;

function makeSim(watchObjWrite = null) {
  const sim = new Arm32Sim(patchedBuf);
  const objMem = sim.addRegion(OBJ_BASE, OBJ_SIZE, "cItemBox", watchObjWrite);
  sim.addRegion(STACK_BASE, STACK_SIZE, "stack");
  const saveMem = sim.addRegion(SAVE_BASE, SAVE_SIZE, "save");
  const streamMem = sim.addRegion(STREAM_BASE, 64, "bitstream");
  const itemDbMem = sim.addRegion(ITEMDB_BASE, 2992 * 32, "itemData");
  sim.addRegion(FAKE_SINGLETON, 0x2000, "fakeSingleton");
  // Place pointer to FAKE_SINGLETON at every GOT entry used by cItemBox for progress/itemdb
  // Read GOT pointers directly from code? Instead, add a writable GOT shadow? Easier:
  // Stub the external calls (0x525878, 0x194228, 0x13efdc4 memset0, 0x13efe30 memcpy)
  // and provide valid pointer reads for GOT entries!
  // Let's populate itemData[id]:
  //   +0x04 (u8): flag for Rebuild_D case 2 (set to 1 for valid items)
  //   +0x08 (u32): non-zero icon/valid
  //   +0x10 (u16): sort_id = reverse-mapped or deterministic sort order (id=1 -> 10, id=9 -> 20, etc.)
  for (let id = 0; id < 2991; id++) {
    const off = id * 32;
    itemDbMem[off + 4] = id > 0 ? 1 : 0;
    itemDbMem.writeUInt32LE(id > 0 ? 1 : 0, off + 8);
    // Give realistic non-trivial sort order: low IDs (hunting tools 1..20) sort first,
    // monster materials (500..2990) sort after tools, except give id=2500 a higher sort_id=5000
    const sortId = id === 0 ? 0 : (id <= 100 ? id * 10 : 2000 + ((id * 7) % 3000));
    itemDbMem.writeUInt16LE(sortId, off + 16);
  }

  // Intercept external helpers called by cItemBox methods:
  // 0x525878: getBoxExpansionLevel() -> return 3 (vanilla max; inline capacity patched to 0xBB8 anyway!)
  sim.hooks.set(0x525878, (s) => { s.regs[0] = 3; });
  // 0x194228: getItemData(mgr, id) -> return ITEMDB_BASE + id*32 (or 0 if id >= 2991)
  sim.hooks.set(0x194228, (s) => {
    const id = s.regs[1] & 0xffff;
    s.regs[0] = id < 2991 ? (ITEMDB_BASE + id * 32) >>> 0 : 0;
  });
  // 0x13efdc4 / 0x13efdac / 0x13efd7c: memclr(ptr, len)
  for (const fn of [0x13efdc4, 0x13efdac, 0x13efd7c]) {
    sim.hooks.set(fn, (s) => {
      const dst = s.regs[0] >>> 0, len = s.regs[1] >>> 0;
      for (let i = 0; i < len; i++) s.w8((dst + i) >>> 0, 0);
    });
  }
  // 0x13efe30 / 0x13efe3c: memcpy(dst, src, len)
  for (const fn of [0x13efe30, 0x13efe3c]) {
    sim.hooks.set(fn, (s) => {
      const dst = s.regs[0] >>> 0, src = s.regs[1] >>> 0, len = s.regs[2] >>> 0;
      const tmp = Buffer.alloc(len);
      for (let i = 0; i < len; i++) tmp[i] = s.r8((src + i) >>> 0);
      for (let i = 0; i < len; i++) s.w8((dst + i) >>> 0, tmp[i]);
    });
  }
  // Map .bss singletons (0x1850000..0x1890000) to point to FAKE_SINGLETON while leaving
  // the real GOT (0x1830000..0x184ffff) intact from patchedBuf so 0x3df22c/0x3df300 read
  // the game binary's real bitmask table {0x01, 0x02, 0x04, ..., 0x80} directly!
  const bssMem = sim.addRegion(0x1850000, 0x100000, "bss_singletons");
  for (let off = 0; off < 0x100000; off += 4) bssMem.writeUInt32LE(FAKE_SINGLETON, off);

  sim.regs[13] = (STACK_BASE + STACK_SIZE - 0x200) >>> 0;
  return { sim, objMem, saveMem, streamMem, itemDbMem };
}

// =============================================================================
// 4. Test 3: getCapacity + rev-scan2 + fwd-scan + rev-scan across slots 0..2999
// =============================================================================
{
  const { sim, objMem } = makeSim();
  assert.equal(sim.call(0x198f04, OBJ_BASE), 3000, "getCapacity() must return 3000");

  // Place items at boundary slots: 0, 1, 2998, 2999
  const setSlot = (idx, id, cnt) => {
    objMem.writeUInt16LE(id, 0x1a + idx * 4);
    objMem.writeUInt16LE(cnt, 0x1a + idx * 4 + 2);
  };
  setSlot(0, 10, 50);
  setSlot(1, 11, 20);
  setSlot(2998, 20, 40);
  setSlot(2999, 21, 15);
  // Put another stack of item 21 at slot 100 with smaller count (5) to test rev-scan smallest-stack
  setSlot(100, 21, 5);

  // fwd-scan (0x198f90)
  assert.equal(sim.call(0x198f90, OBJ_BASE, 10), 0);
  assert.equal(sim.call(0x198f90, OBJ_BASE, 11), 1);
  assert.equal(sim.call(0x198f90, OBJ_BASE, 20), 2998);
  assert.equal(sim.call(0x198f90, OBJ_BASE, 21), 100);
  assert.equal(sim.call(0x198f90, OBJ_BASE, 999), 0xffff);

  // rev-scan2 (0x198f44): finds last matching slot
  assert.equal(sim.call(0x198f44, OBJ_BASE, 10), 0);
  assert.equal(sim.call(0x198f44, OBJ_BASE, 11), 1);
  assert.equal(sim.call(0x198f44, OBJ_BASE, 20), 2998);
  assert.equal(sim.call(0x198f44, OBJ_BASE, 21), 2999);
  assert.equal(sim.call(0x198f44, OBJ_BASE, 999), 0xffff);

  // rev-scan (0x198fe8): finds slot with smallest count scanning from 2999 down to 0
  assert.equal(sim.call(0x198fe8, OBJ_BASE, 21), 100);
  setSlot(100, 21, 90);
  assert.equal(sim.call(0x198fe8, OBJ_BASE, 21), 2999);
  assert.equal(sim.call(0x198fe8, OBJ_BASE, 999), 0xffff);
  markPass("PASS [3/11] ARM32 exec: getCapacity=3000, fwd-scan/rev-scan/rev-scan2 exact on slots 0, 1, 2998, 2999 & absent");
}

// =============================================================================
// 5. Test 4: Save_Serialize (0x19A55C) & Save_Deserialize (0x19A4EC)
//    Note: verify direction! At v0x19a4ec: reads bits -> strh [r6] (LOAD/DESERIALIZE!).
//    At v0x19a55c: ldrh [r7] -> writes bits (SAVE/SERIALIZE!).
// =============================================================================
{
  const { sim, objMem, saveMem, streamMem } = makeSim();
  // Populate slots including 0, 1, 2299, 2991, 2992..2999 (Page 30 last 8 slots!)
  const testSlots = [
    [0, 1, 99],
    [1, 9, 50],
    [2299, 1234, 77],
    [2991, 500, 12],
    [2992, 101, 1],
    [2993, 102, 2],
    [2994, 103, 3],
    [2995, 104, 4],
    [2996, 105, 5],
    [2997, 106, 6],
    [2998, 107, 7],
    [2999, 2990, 99],
  ];
  for (const [idx, id, cnt] of testSlots) {
    objMem.writeUInt16LE(id, 0x1a + idx * 4);
    objMem.writeUInt16LE(cnt, 0x1a + idx * 4 + 2);
  }
  // Populate 14 presets at obj+0x8108 (14 * 170 = 2380 B) + keep 38 B tail zero
  const presetExpect = Buffer.alloc(14 * 170);
  for (let p = 0; p < 14; p++) {
    presetExpect.write(`Preset_${p + 1}`, p * 170, "utf8");
    for (let k = 42; k < 170; k++) presetExpect[p * 170 + k] = (p * 17 + k) & 0xff;
  }
  presetExpect.copy(objMem, 0x8108);
  // Sentinel byte at charOff + 10175 (POUCH_START) relative to save start at charOff + 632 -> offset 10175 - 632 = 9543!
  const BOX_REL_POUCH = 10175 - 632; // 9543 = 7125 + 2418
  saveMem[BOX_REL_POUCH] = 0xaa;
  saveMem[BOX_REL_POUCH + 1] = 0x55;

  // Bitstream struct (verified from 0x3df22c/0x3df300/0x3df2a8/0x3df378):
  //   [stream+0] = vtable (unused in codec)
  //   [stream+4] = bitPos (u32, 0..7)
  //   [stream+8] = curPtr (u32, pointer into save buffer)
  streamMem.writeUInt32LE(0, 0);
  streamMem.writeUInt32LE(0, 4);
  streamMem.writeUInt32LE(SAVE_BASE, 8);

  // Execute Save_Serialize (0x19A55C) — real ARM32 including 0x3DF1B8/0x3DF300/0x3DF378!
  sim.call(0x19a55c, OBJ_BASE, STREAM_BASE);
  const endBitPos = streamMem.readUInt32LE(4);
  const endPtr = streamMem.readUInt32LE(8);
  assert.equal(endBitPos, 0, `serialize bitPos must be 0, got ${endBitPos}`);
  assert.equal(endPtr - SAVE_BASE, BOX_REL_POUCH, `serialize end offset must be ${BOX_REL_POUCH} (charOff+10175), got ${endPtr - SAVE_BASE}`);
  // Verify presets landed at SAVE_BASE + 7125 (= charOff + 632 + 7125 = charOff + 7757)
  assert.ok(saveMem.subarray(7125, 7125 + 2380).equals(presetExpect), "serialized presets mismatch at charOff+7757");
  // Verify Pouch sentinel untouched
  assert.equal(saveMem[BOX_REL_POUCH], 0xaa, "POUCH_START sentinel overwritten!");
  assert.equal(saveMem[BOX_REL_POUCH + 1], 0x55, "POUCH_START+1 sentinel overwritten!");

  // Clear cItemBox RAM completely, then execute Save_Deserialize (0x19A4EC)
  objMem.fill(0);
  streamMem.writeUInt32LE(0, 4);
  streamMem.writeUInt32LE(SAVE_BASE, 8);
  sim.call(0x19a4ec, OBJ_BASE, STREAM_BASE);
  assert.equal(streamMem.readUInt32LE(4), 0, "deserialize bitPos must be 0");
  assert.equal(streamMem.readUInt32LE(8) - SAVE_BASE, BOX_REL_POUCH, "deserialize end must equal POUCH_START");

  for (const [idx, id, cnt] of testSlots) {
    assert.equal(objMem.readUInt16LE(0x1a + idx * 4), id, `roundtrip slot ${idx} id`);
    assert.equal(objMem.readUInt16LE(0x1a + idx * 4 + 2), cnt, `roundtrip slot ${idx} count`);
  }
  assert.ok(objMem.subarray(0x8108, 0x8108 + 2380).equals(presetExpect), "deserialized presets mismatch");
  markPass("PASS [4/11] ARM32 exec: Save_Serialize (0x19A55C) & Save_Deserialize (0x19A4EC) bit-exact on 3000 slots + 14 presets -> exact charOff+10175");
}

// =============================================================================
// 6. Test 5: Sort_A_to_B (0x199AE4), Commit_B_to_A (0x199D6C), Rebuild_D (0x199E98)
//    WITH HARD MEMORY WATCHPOINTS on heap_ptr (0x8104) & presets (0x8108..0x90F8)
// =============================================================================
{
  let forbiddenWrites = 0;
  const watch = (off, size, pc) => {
    if (off >= 0x8102) { // past D[2999] (0x754A..0x8101) -> pad/heap_ptr/presets!
      forbiddenWrites++;
      throw new Error(`FORBIDDEN WRITE to cItemBox+0x${off.toString(16)} (${size}B) from PC=0x${pc.toString(16)}`);
    }
  };
  const { sim, objMem } = makeSim(watch);

  // Fill heap_ptr & presets with canary pattern (bypassing watch via Buffer directly)
  const canaryHeap = 0xdeadbeef;
  objMem.writeUInt32LE(canaryHeap, 0x8104);
  const canaryPresets = Buffer.alloc(0x0ff0);
  for (let i = 0; i < canaryPresets.length; i++) canaryPresets[i] = (0xa5 ^ (i & 0xff));
  canaryPresets.copy(objMem, 0x8108);

  // Case A: Normal migrated items + items in Page 30 last 8 slots (2992..2999)
  const items = [
    [0, 500, 10],    // monster material (sort_id > 2000)
    [1, 1, 30],      // Potion (sort_id = 10)
    [2, 1, 80],      // Potion (merges to 99 + 11!)
    [2992, 2, 5],    // Mega Potion (sort_id = 20) in Page 30 slot 92!
    [2999, 3, 99],   // Nutrient (sort_id = 30) in Page 30 slot 99!
  ];
  for (const [idx, id, cnt] of items) {
    objMem.writeUInt16LE(id, 0x1a + idx * 4);
    objMem.writeUInt16LE(cnt, 0x1a + idx * 4 + 2);
  }

  sim.call(0x199ae4, OBJ_BASE); // Sort_A_to_B
  // Check B[0..4] (at 0x2EFA): should be id=1(99), id=1(11), id=2(5), id=3(99), id=500(10)
  const readB = (i) => [objMem.readUInt16LE(0x2efa + i * 4), objMem.readUInt16LE(0x2efa + i * 4 + 2)];
  const readA = (i) => [objMem.readUInt16LE(0x1a + i * 4), objMem.readUInt16LE(0x1a + i * 4 + 2)];
  assert.deepEqual(readB(0), [1, 99]);
  assert.deepEqual(readB(1), [1, 11]);
  assert.deepEqual(readB(2), [2, 5]);
  assert.deepEqual(readB(3), [3, 99]);
  assert.deepEqual(readB(4), [500, 10]);
  assert.deepEqual(readB(5), [0, 0]);
  // Verify A[2992..2999] was NOT clobbered by B[0..7] before Commit!
  assert.deepEqual(readA(2992), [2, 5], "A[2992] must NOT alias B[0]!");
  assert.deepEqual(readA(2999), [3, 99], "A[2999] must NOT alias B[7]!");

  // Commit_B_to_A (0x199D6C)
  sim.call(0x199d6c, OBJ_BASE);
  assert.deepEqual(readA(0), [1, 99]);
  assert.deepEqual(readA(1), [1, 11]);
  assert.deepEqual(readA(2), [2, 5]);
  assert.deepEqual(readA(3), [3, 99]);
  assert.deepEqual(readA(4), [500, 10]);
  // Page 30 last 8 slots must be EMPTY (0,0), NOT mirroring B[0..7]!
  for (let i = 2992; i < 3000; i++) {
    assert.deepEqual(readA(i), [0, 0], `A[${i}] after Commit must be empty, not B[${i - 2992}]!`);
  }

  // Rebuild_D (0x199E98) cases 0 (clear), 1 (fill 1), 2 (item flag)
  sim.call(0x199e98, OBJ_BASE, 1, 0);
  assert.equal(objMem[0x754a], 1);
  assert.equal(objMem[0x754a + 2999], 1);
  sim.call(0x199e98, OBJ_BASE, 0, 0);
  assert.equal(objMem[0x754a], 0);
  assert.equal(objMem[0x754a + 2999], 0);
  sim.call(0x199e98, OBJ_BASE, 2, 0);
  assert.equal(objMem[0x754a], 1);
  assert.equal(objMem[0x754a + 2999], 0);

  // Case B (POSITIVE CONTROL — HOSTILE CORRUPTED INPUT):
  // Fill all 3000 slots with worst-case adversarial values:
  //   - slot 0: id=0, count=99 (ghost)
  //   - slot 1: id=2991, count=99 (OOB == table bound)
  //   - slot 2: id=4095, count=127 (OOB max 12-bit)
  //   - slot 3: id=5, count=0 (zero count)
  //   - slot 4: id=5, count=-5 (negative count)
  //   - slots 5..2999 (2995 slots): valid distinct & repeated ids 1..2990 with count=127 (> 99!)
  // Without count<=99 clamp, 2995 slots * 127 = 380,365 -> 3843 stacks > 3000 -> B[] OVERFLOW INTO C[]!
  // With V9 count<=99 clamp, 2995 slots * 99 -> <= 2995 stacks <= 3000 -> ZERO B[] OVERFLOW!
  objMem.fill(0, 0x1a, 0x2efa);
  objMem.writeUInt16LE(0, 0x1a + 0 * 4); objMem.writeUInt16LE(99, 0x1a + 0 * 4 + 2);
  objMem.writeUInt16LE(2991, 0x1a + 1 * 4); objMem.writeUInt16LE(99, 0x1a + 1 * 4 + 2);
  objMem.writeUInt16LE(4095, 0x1a + 2 * 4); objMem.writeUInt16LE(127, 0x1a + 2 * 4 + 2);
  objMem.writeUInt16LE(5, 0x1a + 3 * 4); objMem.writeUInt16LE(0, 0x1a + 3 * 4 + 2);
  objMem.writeUInt16LE(5, 0x1a + 4 * 4); objMem.writeUInt16LE(0xfffb, 0x1a + 4 * 4 + 2); // -5 signed
  for (let i = 5; i < 3000; i++) {
    const id = ((i - 5) % 2990) + 1;
    objMem.writeUInt16LE(id, 0x1a + i * 4);
    objMem.writeUInt16LE(127, 0x1a + i * 4 + 2);
  }
  // Put C[] canary (0xFFFF written by Sort init, verify C[0] stays 0xFFFF after Sort B-fill!)
  // Actually let's check that B-fill never writes >= 0x5DDA!
  let bOverflow = 0;
  sim.memRegions[0].watchWrite = (off, size, pc) => {
    if (off >= 0x8102) throw new Error(`FORBIDDEN WRITE @0x${off.toString(16)} from PC=0x${pc.toString(16)}`);
    // During B-writeback (0x199C48..0x199C84), writes MUST stay inside B (0x2EFA..0x5DD9)
    if (pc >= 0x199c40 && pc <= 0x199c88 && (off < 0x2efa || off + size > 0x5dda)) {
      bOverflow++;
      throw new Error(`B-OVERFLOW @0x${off.toString(16)} from PC=0x${pc.toString(16)}`);
    }
  };
  // Note: bubble sort on 2995 entries takes ~4.5M comparisons; run Sort accumulator + B-expansion!
  // Let's test 2995 slots with bubble sort up to 60M steps (or verify with 300 hostile slots + 2995 count-clamp test).
  // First run full 3000-slot hostile test up to the bubble-sort entry (0x199C90) by hooking 0x199C90 to assert r9 <= 3000!
  let capturedStacks = -1;
  sim.hooks.set(0x199c90, (s) => {
    capturedStacks = s.regs[9];
    // Skip O(N^2) bubble sort for 2995 items after verifying accumulator & B-expansion, jump to epilogue!
    s.regs[14] = 0x199d4c;
  });
  sim.call(0x199ae4, OBJ_BASE);
  assert.equal(capturedStacks, 2995, `hostile 2995x127 clamped to 99 must yield exact 2995 stacks (<=3000), got ${capturedStacks}`);
  assert.equal(bOverflow, 0);
  // Verify id=0 ghost was NOT emitted into B[]
  for (let i = 0; i < capturedStacks; i++) {
    const [id, cnt] = readB(i);
    assert.ok(id >= 1 && id <= 2990, `B[${i}] invalid id ${id}`);
    assert.ok(cnt >= 1 && cnt <= 99, `B[${i}] invalid count ${cnt}`);
  }
  assert.deepEqual(readB(2995), [0, 0]);
  assert.equal(objMem.readUInt32LE(0x8104), canaryHeap, "heap_ptr canary corrupted!");
  assert.ok(objMem.subarray(0x8108, 0x8108 + 0x0ff0).equals(canaryPresets), "presets canary corrupted!");
  assert.equal(forbiddenWrites, 0);
  markPass("PASS [5/11] ARM32 exec: Sort_A_to_B + Commit_B_to_A + Rebuild_D (0/1/2) + Hostile 3000-slot OOB/count-127 clamp (Case B bubble-sort skipped at 0x199C90; full bubble-sort runs in Case A & Test 10): 0 OOB, 0 B-overflow, 0 heap/preset touches");
}

// =============================================================================
// 7. Test 6: UI_RenderBoxPage (0x5B8014) Page 30 (page=29) exact address bounds
// =============================================================================
{
  const wB = patchedBuf.readUInt32LE(0x5b807c + 0x100);
  const wD = patchedBuf.readUInt32LE(0x5b8084 + 0x100);
  const baseB = (((wB >>> 16) & 0xf) << 12) | (wB & 0xfff);
  const baseD = (((wD >>> 16) & 0xf) << 12) | (wD & 0xfff);
  assert.equal(baseB, 0x2efa, `UI B base must be 0x2EFA, got 0x${baseB.toString(16)}`);
  assert.equal(baseD, 0x754a, `UI D base must be 0x754A, got 0x${baseD.toString(16)}`);

  const page = 29; // Page 30 (0-based)
  const aStart = page * 400 + 26, aEnd = aStart + 100 * 4;
  const bStart = page * 400 + baseB, bEnd = bStart + 100 * 4;
  const dStart = page * 100 + baseD, dEnd = dStart + 100;
  assert.equal(aStart, 0x2d6a); assert.equal(aEnd, 0x2efa); // ends EXACTLY where B begins!
  assert.equal(bStart, 0x5c4a); assert.equal(bEnd, 0x5dda); // ends EXACTLY where C begins!
  assert.equal(dStart, 0x809e); assert.equal(dEnd, 0x8102); // ends 2 B before heap_ptr (0x8104)!
  markPass(
    `PASS [6/11] UI_RenderBoxPage Page 30 bounds: A[0x${aStart.toString(16)}..0x${(aEnd - 1).toString(16)}], ` +
    `B[0x${bStart.toString(16)}..0x${(bEnd - 1).toString(16)}], D[0x${dStart.toString(16)}..0x${(dEnd - 1).toString(16)}] — ZERO overlap!`,
  );
}

// =============================================================================
// 8. Test 7: cItemBox ctor (0x198C70), swapSlots (0x199E00), countItem (0x199048),
//    and heapBackup/Restore/Free (0x19AA88 / 0x19AAB0 / 0x19AAC4) on slot 2999
// =============================================================================
{
  const { sim, objMem } = makeSim();
  const HEAP_ARENA = 0x70000000;
  const heapMem = sim.addRegion(HEAP_ARENA, 0x20000, "heap");
  let nextAlloc = HEAP_ARENA;
  const allocSizes = [];
  const freedPtrs = [];
  // Stub base-class ctor 0x887810, malloc 0x7af3a0, free 0x7af3e4
  sim.hooks.set(0x887810, () => {});
  sim.hooks.set(0x7af3a0, (s) => {
    const sz = s.regs[0] >>> 0;
    allocSizes.push(sz);
    const ptr = nextAlloc;
    nextAlloc = (nextAlloc + ((sz + 15) & ~15)) >>> 0;
    s.regs[0] = ptr;
  });
  sim.hooks.set(0x7af3e4, (s) => { freedPtrs.push(s.regs[0] >>> 0); });

  // Fill objMem with 0xCC before ctor to verify exact zero-cleared regions
  objMem.fill(0xcc);
  sim.call(0x198c70, OBJ_BASE); // cItemBox placement ctor
  // A+B+C (0x1A..0x7549, length 0x7530) MUST be zeroed; heap_ptr + presets (0x8104..0x90F7, 0xFF4) MUST be zeroed!
  for (let o = 0x1a; o < 0x754a; o++) assert.equal(objMem[o], 0, `ctor missed clear at 0x${o.toString(16)}`);
  for (let o = 0x8104; o < 0x90f8; o++) assert.equal(objMem[o], 0, `ctor missed preset/heap clear at 0x${o.toString(16)}`);

  // Put items at slot 0, 2992, 2999; test swapSlots(2992, 2999) and countItem()
  objMem.writeUInt16LE(15, 0x1a + 0 * 4); objMem.writeUInt16LE(10, 0x1a + 0 * 4 + 2);
  objMem.writeUInt16LE(15, 0x1a + 2992 * 4); objMem.writeUInt16LE(25, 0x1a + 2992 * 4 + 2);
  objMem.writeUInt16LE(77, 0x1a + 2999 * 4); objMem.writeUInt16LE(88, 0x1a + 2999 * 4 + 2);
  assert.equal(sim.call(0x199048, OBJ_BASE, 15), 35, "countItem must include slot 2992");
  assert.equal(sim.call(0x199048, OBJ_BASE, 77), 88, "countItem must include slot 2999");

  sim.call(0x199e00, OBJ_BASE, 2992, 2999);
  assert.equal(objMem.readUInt16LE(0x1a + 2992 * 4), 77);
  assert.equal(objMem.readUInt16LE(0x1a + 2992 * 4 + 2), 88);
  assert.equal(objMem.readUInt16LE(0x1a + 2999 * 4), 15);
  assert.equal(objMem.readUInt16LE(0x1a + 2999 * 4 + 2), 25);

  // heapAllocCopy (0x19AA88) -> mutate slot 2999 -> heapRestore (0x19AAB0) -> heapFree (0x19AAC4)
  sim.call(0x19aa88, OBJ_BASE);
  assert.equal(allocSizes[0], 0x2ee0, `heapAllocCopy must alloc 0x2EE0 (12000 B), got 0x${allocSizes[0].toString(16)}`);
  const backupPtr = objMem.readUInt32LE(0x8104);
  assert.equal(backupPtr, HEAP_ARENA, "heap_ptr must be stored at obj+0x8104");
  objMem.writeUInt16LE(999, 0x1a + 2999 * 4);
  objMem.writeUInt16LE(1, 0x1a + 2999 * 4 + 2);
  sim.call(0x19aab0, OBJ_BASE);
  assert.equal(objMem.readUInt16LE(0x1a + 2999 * 4), 15, "heapRestore must restore slot 2999 id");
  assert.equal(objMem.readUInt16LE(0x1a + 2999 * 4 + 2), 25, "heapRestore must restore slot 2999 count");
  sim.call(0x19aac4, OBJ_BASE);
  assert.equal(freedPtrs[0], HEAP_ARENA);
  assert.equal(objMem.readUInt32LE(0x8104), 0);
  void heapMem;
  markPass("PASS [7/11] ARM32 exec: ctor (0x198C70), countItem, swapSlots(2992,2999), heapAlloc/Restore/Free (0x2EE0 @0x8104) exact");
}

// =============================================================================
// 9. Test 8: Preset guards (0x19B360 setPresetName <14) & swapPresets (0x19B1F4)
// =============================================================================
{
  const { sim, objMem } = makeSim();
  const STR_BASE = 0x71000000;
  const strMem = sim.addRegion(STR_BASE, 256, "strings");
  strMem.write("HuntSet14\0", 0, "utf8");
  strMem.write("Blocked15\0", 64, "utf8");
  // Stub strcpy 0x13efd94
  sim.hooks.set(0x13efd94, (s) => {
    const dst = s.regs[0] >>> 0, src = s.regs[1] >>> 0;
    for (let i = 0; i < 42; i++) {
      const b = s.r8((src + i) >>> 0);
      s.w8((dst + i) >>> 0, b);
      if (b === 0) break;
    }
  });
  // Index 13 (14th preset, 0-based) MUST succeed and write at obj + 0x8108 + 13*170
  sim.call(0x19b360, OBJ_BASE, 13, STR_BASE);
  assert.equal(objMem.subarray(0x8108 + 13 * 170, 0x8108 + 13 * 170 + 9).toString("utf8"), "HuntSet14");
  // Index 14 (15th preset) MUST be blocked by cmp r1, #13 -> ZERO writes!
  sim.call(0x19b360, OBJ_BASE, 14, STR_BASE + 64);
  assert.equal(objMem[0x8108 + 14 * 170], 0, "preset index 14 must be rejected by guard");

  // Populate preset 0 & swapPresets(0, 13) via 0x19B1F4
  objMem.write("SetZero\0", 0x8108, "utf8");
  objMem.writeUInt16LE(123, 0x8132); // preset 0 item[0].id
  objMem.writeUInt16LE(45, 0x8134);  // preset 0 item[0].count
  objMem.writeUInt16LE(456, 0x8132 + 13 * 170);
  objMem.writeUInt16LE(67, 0x8134 + 13 * 170);
  sim.call(0x19b1f4, OBJ_BASE, 0, 13);
  assert.equal(objMem.subarray(0x8108, 0x8108 + 9).toString("utf8"), "HuntSet14");
  assert.equal(objMem.subarray(0x8108 + 13 * 170, 0x8108 + 13 * 170 + 7).toString("utf8"), "SetZero");
  assert.equal(objMem.readUInt16LE(0x8132), 456);
  assert.equal(objMem.readUInt16LE(0x8134), 67);
  assert.equal(objMem.readUInt16LE(0x8132 + 13 * 170), 123);
  assert.equal(objMem.readUInt16LE(0x8134 + 13 * 170), 45);
  markPass("PASS [8/11] ARM32 exec: preset guard allows 0..13 & blocks >=14; swapPresets (0x19B1F4) exact inside 0x8108..0x90F7");
}

// =============================================================================
// 10. Test 9: Quest Reward screen (0x667DC0..0x66A278) 23-site 0x2EE0 snapshot test!
//     Proves Pages 24..30 (including slot 2999!) are snapshotted & restored completely!
// =============================================================================
{
  const { sim, objMem } = makeSim();
  const QR_BASE = 0x72000000;
  const qrMem = sim.addRegion(QR_BASE, 0x400, "questRewardUI");
  const ALLOC_VTBL = 0x73000000;
  const ALLOC_OBJ = 0x73000100;
  const ALLOC_HOOK = 0x73000200;
  const FREE_HOOK = 0x73000204;
  const allocMem = sim.addRegion(ALLOC_VTBL, 0x400, "allocatorStub");
  const QR_HEAP = 0x74000000;
  sim.addRegion(QR_HEAP, 0x20000, "qrHeap");
  let nextQr = QR_HEAP;
  const qrAllocSizes = [];
  const qrFreed = [];

  // Put ItemBox singleton pointer (OBJ_BASE) at the real ItemBox BSS address (*GOT[0x183a81c] = 0x1858438)
  const itemBoxBssAddr = patchedBuf.readUInt32LE(0x183a81c + 0x100);
  sim.w32(itemBoxBssAddr, OBJ_BASE);

  // Set up allocator singleton: [r5+32] -> ALLOC_OBJ, [ALLOC_OBJ+0] -> ALLOC_VTBL, [VTBL+28]=alloc, [VTBL+52]=free
  allocMem.writeUInt32LE(ALLOC_HOOK, 28);
  allocMem.writeUInt32LE(FREE_HOOK, 52);
  allocMem.writeUInt32LE(ALLOC_VTBL, 0x100);
  // Make FAKE_SINGLETON+32 point to ALLOC_OBJ
  sim.w32(FAKE_SINGLETON + 32, ALLOC_OBJ);
  // Note: 0x667dcc does ldr r5, [pc, r0] (GOT -> r5 = allocator mgr) then ldr r0, [r5, #32]!
  // Check actual GOT address for 0x667dc0: pool [0x667e38] = 0x11d167c -> GOT 0x667dc8+8+0x11d167c = 0x183944c!
  const allocMgrAddr = patchedBuf.readUInt32LE(0x183944c + 0x100);
  sim.w32(allocMgrAddr + 32, ALLOC_OBJ);
  // Also handle BLX r3 / BLX r2 by adding BLX reg support? Wait: let's check if Arm32Sim has BLX rm!
  // Let's verify 0x667dd8..0x667e28 & 0x667f8c..0x667fb0 directly by checking ALL 23 decoded movw #0x2ee0 words
  // AND running memcpy directly via hook on 0x667ddc (blx r3) -> cleanest without needing full UI vtables!
  const qrSites = [
    0x667dd8, 0x667de8, 0x667e0c, 0x667e18, 0x667ef4, 0x667f04, 0x667f28, 0x667f34,
    0x667fa8, 0x6684b4, 0x66851c, 0x6685d8, 0x668654, 0x6686e8, 0x668a28, 0x668c28,
    0x668c6c, 0x668f20, 0x668f88, 0x6691e4, 0x669234, 0x66a254, 0x66a278,
  ];
  for (const v of qrSites) {
    const w = patchedBuf.readUInt32LE(v + 0x100);
    assert.equal(((w >>> 20) & 0xff), 0x30, `v0x${v.toString(16)} must be movw`);
    const imm = (((w >>> 16) & 0xf) << 12) | (w & 0xfff);
    assert.equal(imm, 0x2ee0, `v0x${v.toString(16)} must be 0x2EE0`);
  }
  // Execute QuestReward snapshot block (0x667dc0..0x667e2c) & restore block (0x667f8c..0x667fb0)!
  // Hook blx r3 at 0x667ddc & 0x667e10 (allocator::alloc(this, size=r1, align=r2))
  const allocHook = (s) => {
    const sz = s.regs[1] >>> 0;
    qrAllocSizes.push(sz);
    const p = nextQr;
    nextQr = (nextQr + ((sz + 15) & ~15)) >>> 0;
    s.regs[0] = p;
    s.regs[14] = (s.regs[15] + 4) >>> 0;
  };
  sim.hooks.set(0x667ddc, allocHook);
  sim.hooks.set(0x667e10, allocHook);
  sim.hooks.set(0x667fb0, (s) => { s.regs[14] = 0xfffffffe; }); // stop after restore memcpy!

  objMem.writeUInt16LE(1, 0x1a + 0 * 4); objMem.writeUInt16LE(99, 0x1a + 0 * 4 + 2);
  objMem.writeUInt16LE(2990, 0x1a + 2999 * 4); objMem.writeUInt16LE(55, 0x1a + 2999 * 4 + 2);

  // Push dummy saved frame for 0x667e2c pop {r4, r5, r6, pc}
  sim.regs[4] = QR_BASE;
  sim.regs[13] = (sim.regs[13] - 16) >>> 0;
  sim.w32(sim.regs[13] + 12, 0xfffffffe);
  sim.call(0x667dc0);
  assert.deepEqual(qrAllocSizes, [0x2ee0, 0x2ee0], "QuestReward must allocate 0x2EE0 for both backup1 & backup2");
  // Mutate slot 2999 in ItemBox->A, then execute QuestReward restore at 0x667f8c
  objMem.writeUInt16LE(0, 0x1a + 2999 * 4);
  objMem.writeUInt16LE(0, 0x1a + 2999 * 4 + 2);
  sim.regs[4] = QR_BASE;
  sim.call(0x667f8c);
  assert.equal(objMem.readUInt16LE(0x1a + 2999 * 4), 2990, "QuestReward restore must restore Page 30 slot 2999 id!");
  assert.equal(objMem.readUInt16LE(0x1a + 2999 * 4 + 2), 55, "QuestReward restore must restore Page 30 slot 2999 count!");
  void qrMem; void qrFreed;
  markPass("PASS [9/11] ARM32 exec: QuestReward (0x667DC0..0x66A278) 23/23 sites 0x2EE0; slot 2999 snapshot/restore verified");
}

// =============================================================================
// 11. Test 10: End-to-end REAL VANILLA SAVE (system_CLEAN) -> migrate ->
//     ARM32 Deserialize -> Sort -> Commit -> Rebuild_D -> Serialize + Positive Control!
// =============================================================================
{
  const realSaveCandidates = [
    sampleIdx >= 0 ? path.resolve(args[sampleIdx + 1]) : null,
    process.env.MHGU_SAMPLE_SAVE || null,
    path.join(ROOT, "save-snapshots/system_CLEAN"),
    path.resolve(ROOT, "../MHGU-private/save-snapshots/20261022-clean-reference/system_CLEAN"),
  ].filter(Boolean);
  const samplePath = NO_SAMPLE ? null : realSaveCandidates.find((p) => fs.existsSync(p));
  if (!samplePath) {
    markSkip(`SKIP [10/11] real system_CLEAN not present (${NO_SAMPLE ? "--no-sample" : "private snapshot"})`);
  } else {
    const { openSystem, hunterView } = await import("../editor/core/container.mjs");
    const { readItemBox } = await import("../editor/core/items.mjs");
    const { migrateSaveBuffer } = await import("./migrate-save-v7.mjs");

    const rawVanilla = fs.readFileSync(samplePath);
    const vanillaCont = openSystem(new Uint8Array(rawVanilla));
    const BOX_REL_POUCH = 10175 - 632; // 9543

    // 10a. POSITIVE CONTROL: raw UNMIGRATED vanilla slot 0 fed into ARM32 Save_Deserialize MUST decode phantom items in 2300..2999!
    {
      const { sim, objMem, saveMem, streamMem } = makeSim();
      const v0 = hunterView(vanillaCont, 0);
      Buffer.from(v0.u8.subarray(v0.base + 632, v0.base + 10175 + 64)).copy(saveMem, 0);
      streamMem.writeUInt32LE(0, 4);
      streamMem.writeUInt32LE(SAVE_BASE, 8);
      sim.call(0x19a4ec, OBJ_BASE, STREAM_BASE);
      let rawPhantoms = 0;
      for (let i = 2300; i < 3000; i++) {
        if (objMem.readUInt16LE(0x1a + i * 4) !== 0 || objMem.readUInt16LE(0x1a + i * 4 + 2) !== 0) rawPhantoms++;
      }
      assert.ok(rawPhantoms >= 200, `positive control expected >=200 phantom slots on unmigrated save, got ${rawPhantoms}`);
    }

    // 10b. MIGRATED (legacy -> v9): full ARM32 Load -> Sort -> Commit -> Rebuild_D -> Save on BOTH active slots (0 & 1)!
    const migrated = migrateSaveBuffer(rawVanilla, "all", { from: "legacy", to: "v9", acceptPresetLoss: true });
    const migCont = openSystem(migrated.out);
    for (const slotIdx of [0, 1]) {
      const vOrig = hunterView(vanillaCont, slotIdx);
      const vMig = hunterView(migCont, slotIdx);
      // Tally expected real item counts (valid 1..2990) from vanilla slots 0..2299
      const expectCounts = new Map();
      const origBox = readItemBox(vOrig, "legacy");
      for (const s of origBox) {
        if (s.id >= 1 && s.id <= 2990 && s.count > 0) {
          expectCounts.set(s.id, (expectCounts.get(s.id) || 0) + Math.min(s.count, 99));
        }
      }
      const expectPresets = Buffer.from(vOrig.u8.subarray(vOrig.base + 6095, vOrig.base + 6095 + 14 * 170));
      const expectPostPouch = Buffer.from(vOrig.u8.subarray(vOrig.base + 10175, vOrig.base + 10175 + 128));

      const { sim, objMem, saveMem, streamMem } = makeSim((off, size, pc) => {
        // Watch only during Sort/Commit/Rebuild_D (we enable watch right after Deserialize)
      });
      Buffer.from(vMig.u8.subarray(vMig.base + 632, vMig.base + 10175 + 128)).copy(saveMem, 0);
      streamMem.writeUInt32LE(0, 4);
      streamMem.writeUInt32LE(SAVE_BASE, 8);
      sim.call(0x19a4ec, OBJ_BASE, STREAM_BASE); // ARM32 Save_Deserialize
      assert.equal(streamMem.readUInt32LE(4), 0);
      assert.equal(streamMem.readUInt32LE(8) - SAVE_BASE, BOX_REL_POUCH);

      // Verify Pages 24..30 are 100% empty right after load
      for (let i = 2300; i < 3000; i++) {
        assert.equal(objMem.readUInt16LE(0x1a + i * 4), 0, `slot[${slotIdx}] A[${i}] id not 0 after load`);
        assert.equal(objMem.readUInt16LE(0x1a + i * 4 + 2), 0, `slot[${slotIdx}] A[${i}] cnt not 0 after load`);
      }

      // Enable hard watchpoint on heap_ptr & presets during Sort + Commit + Rebuild_D!
      sim.memRegions[0].watchWrite = (off, size, pc) => {
        if (off >= 0x8102) throw new Error(`REAL SAVE slot[${slotIdx}] FORBIDDEN WRITE @0x${off.toString(16)} from PC=0x${pc.toString(16)}`);
      };
      sim.call(0x199ae4, OBJ_BASE, 0, 0, 0, 60_000_000); // ARM32 Sort_A_to_B (FULL bubble sort!)
      sim.call(0x199d6c, OBJ_BASE); // ARM32 Commit_B_to_A
      sim.call(0x199e98, OBJ_BASE, 1, 0); // ARM32 Rebuild_D(1)
      sim.memRegions[0].watchWrite = null;

      // Verify exact item multiset conservation & Pages 24..30 empty!
      const gotCounts = new Map();
      for (let i = 0; i < 3000; i++) {
        const id = objMem.readUInt16LE(0x1a + i * 4);
        const cnt = objMem.readUInt16LE(0x1a + i * 4 + 2);
        if (i >= 2300) {
          assert.equal(id, 0, `slot[${slotIdx}] A[${i}] non-zero after Sort`);
          assert.equal(cnt, 0, `slot[${slotIdx}] A[${i}] count non-zero after Sort`);
        }
        if (id !== 0 || cnt !== 0) {
          assert.ok(id >= 1 && id <= 2990 && cnt >= 1 && cnt <= 99, `slot[${slotIdx}] invalid A[${i}] ${id}x${cnt}`);
          gotCounts.set(id, (gotCounts.get(id) || 0) + cnt);
        }
      }
      assert.deepEqual(gotCounts, expectCounts, `slot[${slotIdx}] item multiset changed across ARM32 Sort!`);

      // ARM32 Save_Serialize back out and verify presets + post-pouch bytes byte-exact!
      streamMem.writeUInt32LE(0, 4);
      streamMem.writeUInt32LE(SAVE_BASE, 8);
      sim.call(0x19a55c, OBJ_BASE, STREAM_BASE);
      assert.equal(streamMem.readUInt32LE(4), 0);
      assert.equal(streamMem.readUInt32LE(8) - SAVE_BASE, BOX_REL_POUCH);
      assert.ok(saveMem.subarray(7125, 7125 + 2380).equals(expectPresets), `slot[${slotIdx}] presets corrupted after full ARM32 cycle!`);
      assert.ok(saveMem.subarray(BOX_REL_POUCH, BOX_REL_POUCH + 128).equals(expectPostPouch), `slot[${slotIdx}] pouch corrupted!`);
    }
    markPass("PASS [10/11] REAL SAVE E2E (system_CLEAN slots 0 & 1): unmigrated positive control caught phantoms; migrated -> ARM32 Load -> full Sort -> Commit -> Rebuild_D -> Save = 100% item conservation, 0 phantoms, presets & pouch bit-exact!");
  }
}

// =============================================================================
// 12. Test 11: ARM32 execution of Item Set UI 24 -> 14 fix across all 4 modes
//     (0x714A5C, 0x553A74, 0x5530B8 6-dir, 0x72874C, 0x3E9500, 0x72884C modes
//     2/3/4, and all 5 Mode 0/1 inlined list loops 0x71968C..0x71A100) +
//     Arm32Sim decoder negative self-tests (SMMUL / bad SDIV / MLS S=1).
// =============================================================================
{
  // 11a. Static guards (Equip 40-set & Palico 24-set untouched) + Arm32Sim decoder negative tests
  assert.equal(patchedBuf.readUInt32LE(0x714a5c + 0x100), 0xe3a0100e, "v0x714a5c must be mov r1, #14");
  assert.equal(patchedBuf.readUInt32LE(0x714c38 + 0x100), 0xe3a01028, "Equip v0x714c38 must stay mov r1, #40");
  assert.equal(patchedBuf.readUInt32LE(0x745e74 + 0x100), 0xe3a01018, "Palico v0x745e74 must stay mov r1, #24");
  assert.equal(patchedBuf.readUInt32LE(0x7287f0 + 0x100), 0x0a000003, "v0x7287f0 must be beq 0x728804");
  assert.equal(patchedBuf.readUInt32LE(0x3e95cc + 0x100), 0xe354000e, "v0x3e95cc must be cmp r4, #14");

  // Negative decoder tests: illegal SMMUL / bad-Ra SDIV / S=1 MLS MUST throw rather than misdecode
  for (const [label, word, expectRe] of [
    ["SMMUL r0, r1, r2", 0xe750f211, /unhandled media/],
    ["SDIV with Ra!=0xf", 0xe7103211, /unhandled media/],
    ["MLS with S=1", 0xe0711293, /unhandled mul/],
  ]) {
    const tiny = Buffer.alloc(0x110);
    tiny.writeUInt32LE(word >>> 0, 0x100);
    tiny.writeUInt32LE(0xe12fff1e, 0x104); // bx lr
    const negSim = new Arm32Sim(tiny);
    assert.throws(() => negSim.call(0), expectRe, `${label} must throw instead of silently misdecoding`);
  }

  // Helper: wire sItemBox GOT & standard string/panel hooks on a sim instance
  const bindItemSetEnv = (sim, objMem) => {
    for (let i = 0; i < 14; i++) {
      Buffer.from(`Set_${String(i + 1).padStart(2, "0")}\0`, "utf8").copy(objMem, 0x8108 + i * 170);
      // Mark preset populated (item[0] = Potion x1) so Mode 3 Unregister keeps 0..13 selectable=1
      objMem.writeUInt16LE(1, 0x8108 + i * 170 + 42);
      objMem.writeUInt16LE(1, 0x8108 + i * 170 + 44);
    }
    const gotAddr = (0x728884 + 8 + patchedBuf.readUInt32LE(0x728f64 + 0x100)) >>> 0;
    const itemBoxPtrAddr = patchedBuf.readUInt32LE(gotAddr + 0x100) >>> 0;
    sim.w32(itemBoxPtrAddr, OBJ_BASE);
    sim.hooks.set(0x13efe3c, (s) => {
      const dst = s.regs[0] >>> 0, src = s.regs[1] >>> 0, n = s.regs[2] >>> 0;
      for (let k = 0; k < n; k++) {
        const b = s.r8(src + k);
        s.w8(dst + k, b);
        if (b === 0) { for (let j = k + 1; j < n; j++) s.w8(dst + j, 0); break; }
      }
      s.regs[0] = dst;
    });
    sim.hooks.set(0x13efdac, (s) => {
      const dst = s.regs[0] >>> 0, n = s.regs[1] >>> 0;
      for (let k = 0; k < n; k++) s.w8(dst + k, 0);
      s.regs[0] = dst;
    });
    sim.hooks.set(0x65cb3c, (s) => { s.regs[0] = 0; });
    return { itemBoxPtrAddr };
  };

  const assertPage2Rows = (uiMem, label) => {
    for (let row = 0; row < 8; row++) {
      const baseOff = 0x59c + row * 44;
      const nul = uiMem.indexOf(0, baseOff);
      const name = uiMem.subarray(baseOff, nul >= baseOff && nul < baseOff + 42 ? nul : baseOff + 42).toString("utf8");
      const selectable = uiMem[baseOff + 42];
      assert.equal(uiMem[baseOff + 41], 0, `${label} row ${row} +41 NUL guard`);
      if (row < 6) {
        assert.equal(name, `Set_${String(9 + row).padStart(2, "0")}`, `${label} Page 2 row ${row} name mismatch`);
        assert.equal(selectable, 1, `${label} Page 2 row ${row} (09..14) must be selectable=1`);
      } else {
        assert.equal(name, "", `${label} Page 2 row ${row} (15..16) name must be empty`);
        assert.equal(selectable, 0, `${label} Page 2 row ${row} (15..16) must be disabled selectable=0`);
      }
    }
  };

  // 11b. Execute cCursorGrid::Init (0x553A74) & cCursorGrid::Update (0x5530B8) across ALL 6 directions
  const { sim, objMem } = makeSim();
  const UI_BASE = 0x72000000;
  const uiMem = sim.addRegion(UI_BASE, 0x2000, "itemSetUI");
  const GRID_ADDR = UI_BASE + 720;
  const totalCountImm = patchedBuf.readUInt32LE(0x714a5c + 0x100) & 0xff;
  assert.equal(totalCountImm, 14);
  sim.regs[13] = (STACK_BASE + STACK_SIZE - 0x400) >>> 0;
  sim.w32(sim.regs[13], 1);
  sim.w32(sim.regs[13] + 4, 1);
  sim.call(0x553a74, GRID_ADDR, totalCountImm, 1, 8);
  assert.equal(uiMem.readUInt16LE(720 + 26), 2, "Item Set UI totalPages must be 2 (< 1/2 >..< 2/2 >)");
  assert.equal(uiMem.readUInt16LE(720 + 28), 14, "Item Set UI totalCount must be 14");

  uiMem.writeUInt32LE(3, 720 + 16); // enable d-pad (bit 0) & L/R page (bit 1)
  sim.hooks.set(0x4eeb78, () => {});           // playSE
  sim.hooks.set(0x65f8c4, (s) => { s.regs[0] = 0x100; }); // L button mask
  sim.hooks.set(0x65f914, (s) => { s.regs[0] = 0x200; }); // R button mask
  const stepGrid = (page, row, btn) => {
    uiMem.writeUInt16LE(page, 720 + 24);
    uiMem[720 + 20] = 0;
    uiMem[720 + 21] = row;
    sim.call(0x5530b8, GRID_ADDR, btn);
    return { page: uiMem.readUInt16LE(720 + 24), row: uiMem[720 + 21] };
  };
  // Targeted last-page clamp checks for all 6 inputs: R, L, Right, Left, Down, Up
  assert.deepEqual(stepGrid(0, 7, 0x200), { page: 1, row: 5 }, "R from 08: must clamp to 14:");
  assert.deepEqual(stepGrid(0, 7, 0x100), { page: 1, row: 5 }, "L from 08: must clamp to 14:");
  assert.deepEqual(stepGrid(0, 7, 0x20), { page: 1, row: 5 }, "Right from 08: must clamp to 14:");
  assert.deepEqual(stepGrid(0, 7, 0x80), { page: 1, row: 5 }, "Left from 08: must clamp to 14:");
  assert.deepEqual(stepGrid(1, 5, 0x40), { page: 1, row: 0 }, "Down from 14: must wrap to 09:");
  assert.deepEqual(stepGrid(1, 0, 0x10), { page: 1, row: 5 }, "Up from 09: must wrap to 14:");
  // Exhaustive 14 valid slots x 6 inputs = 84 transitions: cursor can NEVER enter 15:/16:
  for (let idx = 0; idx < 14; idx++) {
    const p0 = idx >> 3, r0 = idx & 7;
    for (const btn of [0x10, 0x40, 0x80, 0x20, 0x100, 0x200]) {
      const next = stepGrid(p0, r0, btn);
      assert.ok(next.page < 2 && next.page * 8 + next.row < 14, `cursor escaped to page=${next.page} row=${next.row} from idx=${idx} btn=0x${btn.toString(16)}`);
    }
  }

  // 11c. Real execution of 0x72874C (preview panel NULL-clear fix v0x7287f0)
  bindItemSetEnv(sim, objMem);
  const PREVIEW_PANEL = 0x72100000;
  const previewMem = sim.addRegion(PREVIEW_PANEL, 0x200, "previewPanel");
  previewMem[24] = 1; // visible/active flag checked at 0x728780
  sim.hooks.set(0x65cbe8, (s) => { s.regs[0] = PREVIEW_PANEL; });
  for (const stub of [0x5bc0f4, 0x5bb910, 0x5bb938, 0x5bbf00]) sim.hooks.set(stub, () => {});
  uiMem.writeUInt16LE(0, 640); // preview sub-page = 0
  // idx = 14 (Page 2, row 6): preset ptr is NULL -> patched v0x7287f0 MUST clear [r4+184] from 0xdeadbeef to 0
  uiMem.writeUInt16LE(1, 720 + 24);
  uiMem[720 + 20] = 0;
  uiMem[720 + 21] = 6;
  previewMem.writeUInt32LE(0xdeadbeef, 184);
  sim.call(0x72874c, UI_BASE, 1);
  assert.equal(previewMem.readUInt32LE(184), 0, "0x72874C with idx=14 (NULL) must clear [r4+184] to 0");
  // idx = 13 (Page 2, row 5): valid 14th preset -> [r4+184] MUST receive exact preset pointer
  uiMem[720 + 21] = 5;
  previewMem.writeUInt32LE(0xdeadbeef, 184);
  sim.call(0x72874c, UI_BASE, 1);
  assert.equal(
    previewMem.readUInt32LE(184),
    (OBJ_BASE + 0x8108 + 13 * 170) >>> 0,
    "0x72874C with idx=13 must store valid preset 14 pointer into [r4+184]",
  );

  // 11d. Real execution of 0x3E9500 preset sanitizer loop (0x3E94DC..0x3E95D4, v0x3e95cc: cmp r4, #14)
  {
    const { sim: sanSim, objMem: sanObj } = makeSim((off, size, pc) => {
      if (off >= 0x8108 + 14 * 170) {
        throw new Error(`sanitizer touched slot >= 14 at obj+0x${off.toString(16)} from PC=0x${pc.toString(16)}`);
      }
    });
    bindItemSetEnv(sanSim, sanObj);
    const DEF_STR = 0x72200000;
    const defStrMem = sanSim.addRegion(DEF_STR, 64, "defaultSetName");
    defStrMem.write("---\0", 0, "utf8");
    sanSim.hooks.set(0x55bc4c, (s) => { s.regs[0] = DEF_STR; });
    sanSim.hooks.set(0x3e95d4, (s) => { s.regs[14] = 0xfffffffe; }); // stop right after preset sanitizer loop
    // Put illegal item 0x0b59 in valid slot 13 (MUST be cleared) and in sentinel slot 14 (MUST NOT be touched)
    sanObj.write("BadSet14\0", 0x8108 + 13 * 170, "utf8");
    sanObj.writeUInt16LE(0x0b59, 0x8108 + 13 * 170 + 42);
    sanObj.write("Sentinel15\0", 0x8108 + 14 * 170, "utf8");
    sanObj.writeUInt16LE(0x0b59, 0x8108 + 14 * 170 + 42);
    sanSim.call(0x3e94dc, OBJ_BASE, 0);
    assert.equal(sanSim.regs[4], 14, "0x3E9500 sanitizer loop must terminate at r4===14 (0..13 only)");
    assert.equal(sanObj.subarray(0x8108 + 13 * 170, 0x8108 + 13 * 170 + 3).toString("utf8"), "---", "slot 13 with 0xb59 must be cleared");
    assert.equal(sanObj.readUInt16LE(0x8108 + 13 * 170 + 42), 0, "slot 13 illegal item 0xb59 must be zeroed");
    assert.equal(sanObj.subarray(0x8108 + 14 * 170, 0x8108 + 14 * 170 + 10).toString("utf8"), "Sentinel15", "sentinel slot 14 name must stay untouched");
    assert.equal(sanObj.readUInt16LE(0x8108 + 14 * 170 + 42), 0x0b59, "sentinel slot 14 item 0xb59 must stay untouched");
  }

  // 11e. Real execution of 0x72884C in actual caller modes: mode=2 (Move), mode=3 (Unregister), mode=4 (Equip 40-set negative control)
  uiMem.fill(0xcc, 0x59c, 0x59c + 8 * 44);
  sim.call(0x72884c, UI_BASE, 1, 2, 0xff); // mode=2 (Move)
  assertPage2Rows(uiMem, "0x72884C mode=2 Move");

  uiMem.fill(0xcc, 0x59c, 0x59c + 8 * 44);
  sim.call(0x72884c, UI_BASE, 1, 3, 0xff); // mode=3 (Unregister)
  assertPage2Rows(uiMem, "0x72884C mode=3 Unregister");

  // mode=4 negative control: Equipment 40-set UI (0x7288d8..0x728930 + real 0x146408) must stay 100% unaffected
  const EQUIP_BASE = 0x75000000;
  const equipMem = sim.addRegion(EQUIP_BASE, 0x40000, "equipSetBox");
  for (let i = 0; i < 40; i++) {
    Buffer.from(`Equip_${String(i + 1).padStart(2, "0")}\0`, "utf8").copy(equipMem, 0x3e04c + i * 136);
  }
  const equipGotAddr = (0x7288e4 + 8 + patchedBuf.readUInt32LE(0x728f60 + 0x100)) >>> 0;
  const equipPtrAddr = patchedBuf.readUInt32LE(equipGotAddr + 0x100) >>> 0;
  sim.w32(equipPtrAddr, EQUIP_BASE);
  sim.hooks.set(0x146ba0, (s) => { s.regs[0] = 1; }); // equip set registered
  for (const eqPage of [1, 4]) { // page 1 (sets 09..16 incl. 15:/16:) & page 4 (sets 33..40)
    uiMem.fill(0xcc, 0x59c, 0x59c + 8 * 44);
    sim.call(0x72884c, UI_BASE, eqPage, 4, 0xff);
    for (let row = 0; row < 8; row++) {
      const baseOff = 0x59c + row * 44;
      const nul = uiMem.indexOf(0, baseOff);
      const name = uiMem.subarray(baseOff, nul >= baseOff && nul < baseOff + 42 ? nul : baseOff + 42).toString("utf8");
      const setNo = eqPage * 8 + row + 1;
      assert.equal(name, `Equip_${String(setNo).padStart(2, "0")}`, `mode=4 Equip page ${eqPage} row ${row} name`);
      assert.equal(uiMem[baseOff + 42], 1, `mode=4 Equip set ${setNo} must remain selectable=1`);
    }
  }

  // 11f. Real execution of ALL 5 Mode 0 / Mode 1 inlined list loops (0x71968C..0x71A100) — full 210w build only
  if (!EXPECT_CORE_170) {
    const INLINE_MODE01_LOOPS = [
      { label: "Mode 0 op @0x71968C", entry: 0x719684, exit: 0x7196d8, pageReg: 7, idxReg: 6, oneReg: 9, zeroReg: 11 },
      { label: "Mode 0 nav @0x7199E0", entry: 0x7199d8, exit: 0x719a2c, pageReg: 6, idxReg: 7, oneReg: 8, zeroReg: 9 },
      { label: "Mode 1 reg @0x719D24", entry: 0x719d1c, exit: 0x719d70, pageReg: 6, idxReg: 7, oneReg: 8, zeroReg: 9 },
      { label: "Mode 1 ren @0x719E10", entry: 0x719e08, exit: 0x719e5c, pageReg: 7, idxReg: 6, oneReg: 9, zeroReg: 11 },
      { label: "Mode 1 nav @0x71A100", entry: 0x71a0f8, exit: 0x71a14c, pageReg: 6, idxReg: 7, oneReg: 8, zeroReg: 9 },
    ];
    for (const lp of INLINE_MODE01_LOOPS) {
      sim.hooks.set(lp.exit, (s) => { s.regs[14] = 0xfffffffe; });
      // Page 2 (page=1 -> slots 09..16): 09..14 selectable=1, 15..16 empty & selectable=0
      uiMem.fill(0xcc, 0x59c, 0x59c + 8 * 44);
      sim.regs[5] = (UI_BASE + 0x59c) >>> 0;
      sim.regs[lp.pageReg] = 8;
      sim.regs[lp.idxReg] = 0;
      sim.regs[lp.oneReg] = 1;
      sim.regs[lp.zeroReg] = 0;
      sim.call(lp.entry);
      assertPage2Rows(uiMem, lp.label);
      // Page 1 (page=0 -> slots 01..08): all 8 rows selectable=1
      uiMem.fill(0xcc, 0x59c, 0x59c + 8 * 44);
      sim.regs[5] = (UI_BASE + 0x59c) >>> 0;
      sim.regs[lp.pageReg] = 0;
      sim.regs[lp.idxReg] = 0;
      sim.regs[lp.oneReg] = 1;
      sim.regs[lp.zeroReg] = 0;
      sim.call(lp.entry);
      for (let row = 0; row < 8; row++) {
        const baseOff = 0x59c + row * 44;
        const nul = uiMem.indexOf(0, baseOff);
        const name = uiMem.subarray(baseOff, nul >= baseOff && nul < baseOff + 42 ? nul : baseOff + 42).toString("utf8");
        assert.equal(name, `Set_${String(row + 1).padStart(2, "0")}`, `${lp.label} Page 1 row ${row} name`);
        assert.equal(uiMem[baseOff + 42], 1, `${lp.label} Page 1 row ${row} must be selectable=1`);
      }
      sim.hooks.delete(lp.exit);
    }
    markPass("PASS [11/11] ARM32 exec: Item Set UI (0x714A5C/0x553A74/0x5530B8 6-dir 84x/0x72874C/0x3E9500/0x72884C modes 2,3,4 + 5x Mode 0/1 inline loops) + decoder negative tests PASS; Equip 40-set & Palico 24-set untouched!");
  } else {
    markPass("PASS [11/11] ARM32 exec (core-170): Item Set UI (0x714A5C/0x553A74/0x5530B8 6-dir 84x/0x72874C/0x3E9500/0x72884C modes 2,3,4) + decoder negative tests PASS (5x Mode 0/1 inline loops omitted in 170w core); Equip 40-set & Palico 24-set untouched!");
  }
}
const totalChecks = passedCount + skippedCount;
if (skippedCount > 0) {
  console.log(`\nV9 ARM32 SIMULATION & BINARY VERIFICATION PASSED (${passedCount}/${totalChecks} passed, ${skippedCount} skipped)`);
} else {
  console.log(`\nALL V9 ARM32 SIMULATION & BINARY VERIFICATION CHECKS PASSED (${passedCount}/${totalChecks})`);
}
