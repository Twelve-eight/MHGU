#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Offline ARM32 execution verifier for MHGU Item Box Expansion V9 Forge PC 0.7 plugins.
//
// Unlike patch-level simulation, this script loads the **UNPATCHED** main.140.flat.bin at
// non-zero MAIN_BASE (0x00653000) and installs ONLY the real hooks and real JIT clone words
// emitted by itembox_v9.dll (170w) and itembox_v9_210w.dll (210w) via fake_host.exe!
//
// Proves end-to-end execution through real JIT clones, return veneers, PIC literal pools,
// internal super-block branches, and external b/bl 2-word stubs returning back into JIT clones.

import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MHGU_ROOT = path.resolve(HERE, "../../..");
const WORKSPACE_ROOT = path.resolve(MHGU_ROOT, "..");

const FLAT_PATH = path.join(WORKSPACE_ROOT, "MHGU-private", "main.140.flat.bin");
const JSON_170 = "G:\\tmp\\mhgu-v9-forge\\fake-host-170w.json";
const JSON_210 = "G:\\tmp\\mhgu-v9-forge\\fake-host-210w.json";

process.env.FLAT = FLAT_PATH;
const arm32ModUrl = pathToFileURL(path.join(MHGU_ROOT, "tools", "mhgu", "arm32.mjs")).href;
const { decode } = await import(arm32ModUrl);

const origFlat = fs.readFileSync(FLAT_PATH);
const origMain = origFlat.subarray(0x100); // vaddr 0 -> offset 0

// =============================================================================
// ARMv7-A (ARM32) CPU simulator running UNPATCHED main @ MAIN_BASE + Forge JIT clones
// =============================================================================
class ForgeArm32Sim {
  constructor(mainBase, dump) {
    this.mainBase = mainBase >>> 0;
    this.mainMem = origMain; // UNPATCHED!
    this.regs = new Uint32Array(16);
    this.N = 0; this.Z = 0; this.C = 0; this.V = 0;
    this.memRegions = [];
    this.stubHooks = new Map();  // abs_pc -> (sim) => void (replaces external fn & returns to lr)
    this.forgeHooks = new Map(); // abs_pc -> { kind, ret_r0, clone_abs }
    this.jitMin = 0xffffffff;
    this.jitMax = 0;

    // Telemetry
    this.steps = 0;
    this.forgeHookHits = 0;
    this.cloneInstrCount = 0;
    this.blReturnToCloneCount = 0;
    this.hitTargets = new Set();

    for (const h of dump.hooks) {
      this.forgeHooks.set(h.target_abs >>> 0, h);
    }
    for (const c of dump.clones) {
      const buf = Buffer.alloc(c.size);
      for (let i = 0; i < c.words.length; i++) {
        buf.writeUInt32LE(c.words[i] >>> 0, i * 4);
      }
      const base = c.addr >>> 0;
      if (base < this.jitMin) this.jitMin = base;
      if (base + c.size > this.jitMax) this.jitMax = (base + c.size) >>> 0;
      this.memRegions.push({ base, end: (base + c.size) >>> 0, buf, name: `clone@0x${base.toString(16)}`, readOnly: true });
    }
  }

  isJitAddr(addr) {
    addr = addr >>> 0;
    return addr >= this.jitMin && addr < this.jitMax;
  }

  addRegion(base, size, name, watchWrite = null) {
    const buf = Buffer.alloc(size);
    this.memRegions.push({ base: base >>> 0, end: (base + size) >>> 0, buf, name, watchWrite, readOnly: false });
    return buf;
  }

  findMem(addr, size, isWrite) {
    addr = addr >>> 0;
    for (const r of this.memRegions) {
      if (addr >= r.base && addr + size <= r.end) {
        if (isWrite && r.readOnly) {
          throw new Error(`WRITE TO RO REGION ${r.name} @0x${addr.toString(16)} from PC=0x${this.regs[15].toString(16)}`);
        }
        if (isWrite && r.watchWrite) r.watchWrite(addr - r.base, size, this.regs[15]);
        return { buf: r.buf, off: addr - r.base };
      }
    }
    if (!isWrite && addr >= this.mainBase && addr + size <= this.mainBase + this.mainMem.length) {
      return { buf: this.mainMem, off: addr - this.mainBase };
    }
    throw new Error(`MEMORY FAULT ${isWrite ? "WRITE" : "READ"} @0x${addr.toString(16)} (${size}B) from PC=0x${this.regs[15].toString(16)}`);
  }

  fetch32(pc) {
    pc = pc >>> 0;
    if (this.isJitAddr(pc)) {
      const m = this.findMem(pc, 4, false);
      return m.buf.readUInt32LE(m.off);
    }
    if (pc >= this.mainBase && pc + 4 <= this.mainBase + this.mainMem.length) {
      return this.mainMem.readUInt32LE(pc - this.mainBase);
    }
    throw new Error(`FETCH FAULT @0x${pc.toString(16)}`);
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
    if (st === 0) return amt < 32 ? [(val << amt) >>> 0, (val >>> (32 - amt)) & 1] : [0, amt === 32 ? (val & 1) : 0];
    if (st === 1) return amt < 32 ? [(val >>> amt) >>> 0, (val >>> (amt - 1)) & 1] : [0, amt === 32 ? (val >>> 31) & 1 : 0];
    if (st === 2) return [((val | 0) >> Math.min(amt, 31)) >>> 0, (val >>> Math.min(amt - 1, 31)) & 1];
    const r = amt & 31;
    const out = r === 0 ? val : ((val >>> r) | (val << (32 - r))) >>> 0;
    return [out, (out >>> 31) & 1];
  }

  callVaddr(vaddr, r0 = 0, r1 = 0, r2 = 0, r3 = 0, maxSteps = 20_000_000) {
    return this.callAbs((this.mainBase + vaddr) >>> 0, r0, r1, r2, r3, maxSteps);
  }

  callAbs(entryAbs, r0 = 0, r1 = 0, r2 = 0, r3 = 0, maxSteps = 20_000_000) {
    const SENTINEL = 0xfffffffe;
    this.regs[0] = r0 >>> 0; this.regs[1] = r1 >>> 0; this.regs[2] = r2 >>> 0; this.regs[3] = r3 >>> 0;
    this.regs[14] = SENTINEL;
    this.regs[15] = entryAbs >>> 0;
    let localSteps = 0;

    while (this.regs[15] !== SENTINEL) {
      if (++localSteps > maxSteps) {
        throw new Error(`step limit exceeded at PC=0x${this.regs[15].toString(16)}`);
      }
      this.steps++;
      let pc = this.regs[15];

      // 1. External function stub hooks (e.g. strncpy / bzero / malloc / getItemData)
      if (this.stubHooks.has(pc)) {
        this.stubHooks.get(pc)(this);
        const ret = this.regs[14] >>> 0;
        if (this.isJitAddr(ret)) {
          this.blReturnToCloneCount++;
        }
        this.regs[15] = ret;
        continue;
      }

      // 2. Real Forge PC 0.7 plugin hooks installed by itembox_v9.dll / itembox_v9_210w.dll!
      if (this.forgeHooks.has(pc)) {
        const h = this.forgeHooks.get(pc);
        this.forgeHookHits++;
        this.hitTargets.add((pc - this.mainBase) >>> 0);
        if (h.kind === "getter") {
          this.regs[0] = h.ret_r0 >>> 0;
          this.regs[15] = this.regs[14] >>> 0;
          continue;
        } else if (h.kind === "jump") {
          pc = h.clone_abs >>> 0;
          this.regs[15] = pc;
        }
      }

      if (this.isJitAddr(pc)) {
        this.cloneInstrCount++;
      }

      const w = this.fetch32(pc);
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
        this.regs[15] = (this.getReg(rm, pc) & ~1) >>> 0;
        continue;
      }

      // CLZ rd, rm
      if ((w & 0x0fff0ff0) === 0x016f0f10) {
        const rd = (w >>> 12) & 0xf, rm = w & 0xf;
        this.regs[rd] = Math.clz32(this.regs[rm]);
        this.regs[15] = (pc + 4) >>> 0;
        continue;
      }

      // LDM / STM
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

      // MOVW / MOVT
      if (((w >>> 20) & 0xfb) === 0x30) {
        const rd = (w >>> 12) & 0xf;
        const imm16 = (((w >>> 16) & 0xf) << 12) | (w & 0xfff);
        if ((w >>> 22) & 1) this.regs[rd] = ((imm16 << 16) | (this.regs[rd] & 0xffff)) >>> 0;
        else this.regs[rd] = imm16 >>> 0;
        this.regs[15] = (pc + 4) >>> 0;
        continue;
      }

      // Media
      if (op27_25 === 3 && ((w >>> 4) & 1) === 1) {
        if (((w >>> 21) & 0x7f) === 0x3f && ((w >>> 4) & 7) === 5) { // UBFX
          const width = ((w >>> 16) & 0x1f) + 1, rd = (w >>> 12) & 0xf, lsb = (w >>> 7) & 0x1f, rn = w & 0xf;
          const mask = width === 32 ? 0xffffffff : ((1 << width) - 1) >>> 0;
          this.regs[rd] = ((this.regs[rn] >>> lsb) & mask) >>> 0;
          this.regs[15] = (pc + 4) >>> 0;
          continue;
        }
        if (((w >>> 21) & 0x7f) === 0x3d && ((w >>> 4) & 7) === 5) { // SBFX
          const width = ((w >>> 16) & 0x1f) + 1, rd = (w >>> 12) & 0xf, lsb = (w >>> 7) & 0x1f, rn = w & 0xf;
          if (width === 32) this.regs[rd] = (this.regs[rn] >>> lsb) >>> 0;
          else {
            let v = (this.regs[rn] >>> lsb) & ((1 << width) - 1);
            if (v & (1 << (width - 1))) v -= 1 << width;
            this.regs[rd] = v >>> 0;
          }
          this.regs[15] = (pc + 4) >>> 0;
          continue;
        }
        if (((w >>> 23) & 0x1f) === 0x0d && ((w >>> 4) & 0x3f) === 0x07) { // UXTB/UXTH/UXTAB/UXTAH
          const op = (w >>> 20) & 7, rn = (w >>> 16) & 0xf, rd = (w >>> 12) & 0xf, rot = ((w >>> 10) & 3) * 8, rm = w & 0xf;
          const rotated = rot ? ((this.regs[rm] >>> rot) | (this.regs[rm] << (32 - rot))) >>> 0 : this.regs[rm];
          const ext = op === 6 ? (rotated & 0xff) : (op === 7 ? (rotated & 0xffff) : (() => { throw new Error(`ext op=${op}`); })());
          this.regs[rd] = (rn === 15 ? ext : (this.regs[rn] + ext)) >>> 0;
          this.regs[15] = (pc + 4) >>> 0;
          continue;
        }
        if (((w >>> 21) & 0x7f) === 0x3e && ((w >>> 4) & 7) === 1) { // BFI / BFC
          const msb = (w >>> 16) & 0x1f, rd = (w >>> 12) & 0xf, lsb = (w >>> 7) & 0x1f, rn = w & 0xf;
          const width = msb - lsb + 1;
          const wMask = width === 32 ? 0xffffffff : (((1 << width) - 1) >>> 0);
          const fieldMask = (wMask << lsb) >>> 0;
          if (rn === 15) this.regs[rd] = (this.regs[rd] & ~fieldMask) >>> 0;
          else this.regs[rd] = ((this.regs[rd] & ~fieldMask) | (((this.regs[rn] & wMask) << lsb) >>> 0)) >>> 0;
          this.regs[15] = (pc + 4) >>> 0;
          continue;
        }
        if ((w & 0x0fd0f0f0) === 0x0710f010) { // SDIV / UDIV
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

      // Multiply
      if (((w >>> 24) & 0xf) === 0 && ((w >>> 4) & 0xf) === 9) {
        const op = (w >>> 21) & 7, S = (w >>> 20) & 1;
        const rd = (w >>> 16) & 0xf, ra = (w >>> 12) & 0xf, rm = (w >>> 8) & 0xf, rn = w & 0xf;
        if (op === 0) { this.regs[rd] = Math.imul(this.regs[rn], this.regs[rm]) >>> 0; if (S) this.setNZ(this.regs[rd]); }
        else if (op === 1) { this.regs[rd] = (Math.imul(this.regs[rn], this.regs[rm]) + this.regs[ra]) >>> 0; if (S) this.setNZ(this.regs[rd]); }
        else if (op === 3 && S === 0) { this.regs[rd] = ((this.regs[ra] >>> 0) - Math.imul(this.regs[rn], this.regs[rm])) >>> 0; }
        else if (op === 4) {
          const prod = BigInt(this.regs[rn] >>> 0) * BigInt(this.regs[rm] >>> 0);
          this.regs[ra] = Number(prod & 0xffffffffn) >>> 0;
          this.regs[rd] = Number((prod >> 32n) & 0xffffffffn) >>> 0;
          if (S) { this.N = (this.regs[rd] >>> 31) & 1; this.Z = (this.regs[rd] === 0 && this.regs[ra] === 0) ? 1 : 0; }
        } else throw new Error(`unhandled mul op=${op} @0x${pc.toString(16)}`);
        this.regs[15] = (pc + 4) >>> 0;
        continue;
      }

      // Halfword multiply (SMULBB / SMLABB)
      if (((w >>> 23) & 0x1f) === 2 && ((w >>> 7) & 1) === 1 && ((w >>> 4) & 1) === 0) {
        const op = (w >>> 21) & 3;
        const rd = (w >>> 16) & 0xf, ra = (w >>> 12) & 0xf, rm = (w >>> 8) & 0xf, rn = w & 0xf;
        const nTop = (w >>> 5) & 1, mTop = (w >>> 6) & 1;
        const sx16 = (v) => ((v & 0xffff) << 16) >> 16;
        const a = sx16(nTop ? this.regs[rn] >>> 16 : this.regs[rn]);
        const b = sx16(mTop ? this.regs[rm] >>> 16 : this.regs[rm]);
        if (op === 0) this.regs[rd] = ((a * b) + (this.regs[ra] | 0)) >>> 0;
        else if (op === 3) this.regs[rd] = (a * b) >>> 0;
        else throw new Error(`unhandled half-mul op=${op} @0x${pc.toString(16)}`);
        this.regs[15] = (pc + 4) >>> 0;
        continue;
      }

      // Extra load/store
      if (op27_25 === 0 && ((w >>> 7) & 1) === 1 && ((w >>> 4) & 1) === 1 && ((w >>> 5) & 3) !== 0) {
        const P = (w >>> 24) & 1, U = (w >>> 23) & 1, I = (w >>> 22) & 1, W = (w >>> 21) & 1, L = (w >>> 20) & 1;
        const rn = (w >>> 16) & 0xf, rt = (w >>> 12) & 0xf, op2 = (w >>> 5) & 3;
        const off = I ? (((w >>> 8) & 0xf) << 4) | (w & 0xf) : this.regs[w & 0xf];
        const base = this.getReg(rn, pc);
        const idxAddr = (U ? base + off : base - off) >>> 0;
        const addr = P ? idxAddr : base;
        if (L && op2 === 1) this.regs[rt] = this.r16(addr);
        else if (!L && op2 === 1) this.w16(addr, this.regs[rt]);
        else if (L && op2 === 2) { let v = this.r8(addr); if (v & 0x80) v -= 256; this.regs[rt] = v >>> 0; }
        else if (L && op2 === 3) { let v = this.r16(addr); if (v & 0x8000) v -= 65536; this.regs[rt] = v >>> 0; }
        else throw new Error(`unhandled extra ldst L=${L} op2=${op2} @0x${pc.toString(16)}`);
        if (!P || W) this.regs[rn] = idxAddr;
        this.regs[15] = (pc + 4) >>> 0;
        continue;
      }

      // Single-word/byte load/store (includes clone return veneers & stubs `ldr pc, [pc, #-4]`!)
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
          if (rt === 15) {
            assert.equal(val & 1, 0, `ldr pc loaded odd Thumb address 0x${val.toString(16)} @0x${pc.toString(16)}`);
            this.regs[15] = val >>> 0;
            jumped = true;
          }
          else this.regs[rt] = val >>> 0;
        } else {
          if (B) this.w8(addr, this.regs[rt]);
          else this.w32(addr, rt === 15 ? (pc + 8) >>> 0 : this.regs[rt]);
        }
        if (!P || W) this.regs[rn] = idxAddr;
        if (!jumped) this.regs[15] = (pc + 4) >>> 0;
        continue;
      }

      // Data processing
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
          case 5: {
            const sum = (a >>> 0) + (op2 >>> 0) + (this.C ? 1 : 0);
            res = sum >>> 0;
            if (S) {
              this.setNZ(res);
              this.C = sum > 0xffffffff ? 1 : 0;
              this.V = ((~((a >>> 0) ^ (op2 >>> 0)) & ((a >>> 0) ^ res)) >>> 31) & 1;
            }
            break;
          }
          case 8: res = (a & op2) >>> 0; this.setNZ(res); this.C = shiftC; writeRd = false; break;
          case 9: res = (a ^ op2) >>> 0; this.setNZ(res); this.C = shiftC; writeRd = false; break;
          case 10: this.subWithFlags(a, op2); writeRd = false; break;
          case 11: this.addWithFlags(a, op2); writeRd = false; break;
          case 12: res = (a | op2) >>> 0; if (S) { this.setNZ(res); this.C = shiftC; } break;
          case 13: res = op2 >>> 0; if (S) { this.setNZ(res); this.C = shiftC; } break;
          case 14: res = (a & ~op2) >>> 0; if (S) { this.setNZ(res); this.C = shiftC; } break;
          case 15: res = (~op2) >>> 0; if (S) { this.setNZ(res); this.C = shiftC; } break;
          default: throw new Error(`unhandled DP op=${op} @0x${pc.toString(16)}`);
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
// Runtime environment helper (relocated GOT + BSS + cItemBox @ non-zero MAIN_BASE)
// =============================================================================
const OBJ_BASE = 0x20000000;
const OBJ_SIZE = 0x90f8;
const STACK_BASE = 0x30000000;
const STACK_SIZE = 0x10000;
const SAVE_BASE = 0x40000000;
const SAVE_SIZE = 0x4000;
const STREAM_BASE = 0x41000000;
const ITEMDB_BASE = 0x60000000;
const FAKE_SINGLETON = 0x68000000;

function makeSim(dump, watchObjWrite = null) {
  const B = dump.main_base >>> 0;
  const sim = new ForgeArm32Sim(B, dump);
  const objMem = sim.addRegion(OBJ_BASE, OBJ_SIZE, "cItemBox", watchObjWrite);
  sim.addRegion(STACK_BASE, STACK_SIZE, "stack");
  const saveMem = sim.addRegion(SAVE_BASE, SAVE_SIZE, "save");
  const streamMem = sim.addRegion(STREAM_BASE, 64, "bitstream");
  const itemDbMem = sim.addRegion(ITEMDB_BASE, 2992 * 32, "itemData");
  sim.addRegion(FAKE_SINGLETON, 0x2000, "fakeSingleton");

  // Map relocated GOT (B + 0x1830000 .. B + origMain.length): add MAIN_BASE to NSO-relative pointers!
  const gotSize = Math.min(0x20000, (origMain.length - 0x1830000) & ~3);
  const gotMem = sim.addRegion((B + 0x1830000) >>> 0, gotSize, "relocated_GOT");
  for (let off = 0; off < gotSize; off += 4) {
    const raw = origMain.readUInt32LE(0x1830000 + off);
    const relocated = (raw >= 0x00100000 && raw < 0x02147000) ? ((B + raw) >>> 0) : raw;
    gotMem.writeUInt32LE(relocated, off);
  }
  // Map .bss singletons (B + 0x1850000 .. B + 0x1950000)
  const bssMem = sim.addRegion((B + 0x1850000) >>> 0, 0x100000, "bss_singletons");
  for (let off = 0; off < 0x100000; off += 4) bssMem.writeUInt32LE(FAKE_SINGLETON, off);

  for (let id = 0; id < 2991; id++) {
    const off = id * 32;
    itemDbMem[off + 4] = id > 0 ? 1 : 0;
    itemDbMem.writeUInt32LE(id > 0 ? 1 : 0, off + 8);
    const sortId = id === 0 ? 0 : (id <= 100 ? id * 10 : 2000 + ((id * 7) % 3000));
    itemDbMem.writeUInt16LE(sortId, off + 16);
  }

  // External helpers at MAIN_BASE + vaddr
  sim.stubHooks.set((B + 0x525878) >>> 0, (s) => { s.regs[0] = 3; });
  sim.stubHooks.set((B + 0x194228) >>> 0, (s) => {
    const id = s.regs[1] & 0xffff;
    s.regs[0] = id < 2991 ? (ITEMDB_BASE + id * 32) >>> 0 : 0;
  });
  for (const fn of [0x13efdc4, 0x13efdac, 0x13efd7c]) {
    sim.stubHooks.set((B + fn) >>> 0, (s) => {
      const dst = s.regs[0] >>> 0, len = s.regs[1] >>> 0;
      for (let i = 0; i < len; i++) s.w8((dst + i) >>> 0, 0);
      s.regs[0] = dst;
    });
  }
  for (const fn of [0x13efe30, 0x13efe3c]) {
    sim.stubHooks.set((B + fn) >>> 0, (s) => {
      const dst = s.regs[0] >>> 0, src = s.regs[1] >>> 0, len = s.regs[2] >>> 0;
      const tmp = Buffer.alloc(len);
      for (let i = 0; i < len; i++) tmp[i] = s.r8((src + i) >>> 0);
      for (let i = 0; i < len; i++) s.w8((dst + i) >>> 0, tmp[i]);
      s.regs[0] = dst;
    });
  }
  sim.regs[13] = (STACK_BASE + STACK_SIZE - 0x200) >>> 0;
  return { sim, objMem, saveMem, streamMem, B };
}

function verifyVariant(jsonPath, expectVariant, expectSites, expectHooks, isFull210) {
  const dump = JSON.parse(fs.readFileSync(jsonPath, "utf8"));
  assert.equal(dump.variant, expectVariant);
  assert.equal(dump.expected_sites, expectSites);
  assert.equal(dump.hook_count, expectHooks);
  assert.equal(dump.alloc_count, expectHooks - 1);
  assert.equal(dump.main_base, 0x00653000);
  console.log(`\n=== ARM32 Forge Clone Verification [${expectVariant}] (${dump.hook_count} hooks, main_base=0x${dump.main_base.toString(16)}) ===`);

  // 1. Capacity getter (0x198F04) == 3000 + fwd/rev-scan boundary slots 0, 1, 2998, 2999
  {
    const { sim, objMem } = makeSim(dump);
    assert.equal(sim.callVaddr(0x198f04, OBJ_BASE), 3000, "getCapacity() must return 3000 via getter hook");
    assert.ok(sim.hitTargets.has(0x198f04), "getter hook 0x198F04 must have fired");

    const setSlot = (idx, id, cnt) => {
      objMem.writeUInt16LE(id, 0x1a + idx * 4);
      objMem.writeUInt16LE(cnt, 0x1a + idx * 4 + 2);
    };
    setSlot(0, 10, 50);
    setSlot(1, 11, 20);
    setSlot(100, 21, 5);
    setSlot(2998, 20, 40);
    setSlot(2999, 21, 15);

    assert.equal(sim.callVaddr(0x198f90, OBJ_BASE, 20), 2998);
    assert.equal(sim.callVaddr(0x198f90, OBJ_BASE, 999), 0xffff);
    assert.equal(sim.callVaddr(0x198f44, OBJ_BASE, 21), 2999);
    assert.equal(sim.callVaddr(0x198fe8, OBJ_BASE, 21), 100);
    setSlot(100, 21, 90);
    assert.equal(sim.callVaddr(0x198fe8, OBJ_BASE, 21), 2999);
    console.log(`  PASS [1/5] getCapacity()=3000 + fwd/rev/rev2 scans via JIT clones (clone_insns=${sim.cloneInstrCount})`);
  }

  // 2. Sort_A_to_B (Sort Guard super-block 0x199BB0..0x199BEC!) + Commit_B_to_A + Rebuild_D + Hostile OOB/count=127 clamp
  {
    const watch = (off, size, pc) => {
      if (off >= 0x8102) throw new Error(`FORBIDDEN WRITE @0x${off.toString(16)} from PC=0x${pc.toString(16)}`);
    };
    const { sim, objMem, B } = makeSim(dump, watch);
    const canaryHeap = 0xdeadbeef;
    objMem.writeUInt32LE(canaryHeap, 0x8104);
    const canaryPresets = Buffer.alloc(0x0ff0, 0xa5);
    canaryPresets.copy(objMem, 0x8108);

    // Normal sort across Page 30 last 8 slots (2992..2999)
    const items = [[0, 500, 10], [1, 1, 30], [2, 1, 80], [2992, 2, 5], [2999, 3, 99]];
    for (const [idx, id, cnt] of items) {
      objMem.writeUInt16LE(id, 0x1a + idx * 4);
      objMem.writeUInt16LE(cnt, 0x1a + idx * 4 + 2);
    }
    sim.callVaddr(0x199ae4, OBJ_BASE);
    assert.ok(sim.hitTargets.has(0x199bb0), "Sort Guard super-block hook 0x199BB0 must have fired!");
    const readA = (i) => [objMem.readUInt16LE(0x1a + i * 4), objMem.readUInt16LE(0x1a + i * 4 + 2)];
    const readB = (i) => [objMem.readUInt16LE(0x2efa + i * 4), objMem.readUInt16LE(0x2efa + i * 4 + 2)];
    assert.deepEqual(readB(0), [1, 99]);
    assert.deepEqual(readB(1), [1, 11]);
    assert.deepEqual(readB(2), [2, 5]);
    assert.deepEqual(readB(3), [3, 99]);
    assert.deepEqual(readB(4), [500, 10]);
    sim.callVaddr(0x199d6c, OBJ_BASE);
    assert.deepEqual(readA(0), [1, 99]);
    assert.deepEqual(readA(2992), [0, 0]);
    assert.deepEqual(readA(2999), [0, 0]);
    sim.callVaddr(0x199e98, OBJ_BASE, 1, 0);
    assert.equal(objMem[0x754a + 2999], 1);

    // Hostile Sort Guard test: id=0, id=2991, id=4095, count=0, count=-5, 2995x count=127
    objMem.fill(0, 0x1a, 0x2efa);
    objMem.writeUInt16LE(0, 0x1a + 0 * 4);    objMem.writeUInt16LE(99, 0x1a + 0 * 4 + 2);
    objMem.writeUInt16LE(2991, 0x1a + 1 * 4); objMem.writeUInt16LE(99, 0x1a + 1 * 4 + 2);
    objMem.writeUInt16LE(4095, 0x1a + 2 * 4); objMem.writeUInt16LE(127, 0x1a + 2 * 4 + 2);
    objMem.writeUInt16LE(5, 0x1a + 3 * 4);    objMem.writeUInt16LE(0, 0x1a + 3 * 4 + 2);
    objMem.writeUInt16LE(5, 0x1a + 4 * 4);    objMem.writeUInt16LE(0xfffb, 0x1a + 4 * 4 + 2);
    for (let i = 5; i < 3000; i++) {
      objMem.writeUInt16LE(((i - 5) % 2990) + 1, 0x1a + i * 4);
      objMem.writeUInt16LE(127, 0x1a + i * 4 + 2);
    }
    let capturedStacks = -1;
    sim.stubHooks.set((B + 0x199c90) >>> 0, (s) => {
      capturedStacks = s.regs[9];
      s.regs[14] = (B + 0x199d4c) >>> 0;
    });
    sim.callVaddr(0x199ae4, OBJ_BASE);
    assert.equal(capturedStacks, 2995, `hostile 2995x127 must clamp to 2995 stacks, got ${capturedStacks}`);
    assert.equal(objMem.readUInt32LE(0x8104), canaryHeap);
    assert.ok(objMem.subarray(0x8108, 0x8108 + 0x0ff0).equals(canaryPresets));
    console.log(`  PASS [2/5] Sort Guard super-block (0x199BB0..0x199BEC) + Commit + Rebuild_D + hostile id=0/2991/cnt=127 clamp=2995 (clone_insns=${sim.cloneInstrCount})`);
  }

  // 3. Save_Serialize (0x19A55C) & Save_Deserialize (0x19A4EC) 3000 slots + 14 presets -> charOff+10175
  {
    const { sim, objMem, saveMem, streamMem } = makeSim(dump);
    const testSlots = [[0, 1, 99], [2299, 1234, 77], [2992, 101, 1], [2999, 2990, 99]];
    for (const [idx, id, cnt] of testSlots) {
      objMem.writeUInt16LE(id, 0x1a + idx * 4);
      objMem.writeUInt16LE(cnt, 0x1a + idx * 4 + 2);
    }
    const presetExpect = Buffer.alloc(14 * 170);
    for (let p = 0; p < 14; p++) {
      presetExpect.write(`ForgeV9_${p + 1}`, p * 170, "utf8");
      for (let k = 42; k < 170; k++) presetExpect[p * 170 + k] = (p * 13 + k) & 0xff;
    }
    presetExpect.copy(objMem, 0x8108);
    const BOX_REL_POUCH = 10175 - 632; // 9543
    saveMem[BOX_REL_POUCH] = 0xaa;
    saveMem[BOX_REL_POUCH + 1] = 0x55;
    streamMem.writeUInt32LE(0, 4);
    streamMem.writeUInt32LE(SAVE_BASE, 8);

    sim.callVaddr(0x19a55c, OBJ_BASE, STREAM_BASE);
    assert.equal(streamMem.readUInt32LE(4), 0);
    assert.equal(streamMem.readUInt32LE(8) - SAVE_BASE, BOX_REL_POUCH);
    assert.ok(saveMem.subarray(7125, 7125 + 2380).equals(presetExpect));
    assert.equal(saveMem[BOX_REL_POUCH], 0xaa);

    objMem.fill(0);
    streamMem.writeUInt32LE(0, 4);
    streamMem.writeUInt32LE(SAVE_BASE, 8);
    sim.callVaddr(0x19a4ec, OBJ_BASE, STREAM_BASE);
    for (const [idx, id, cnt] of testSlots) {
      assert.equal(objMem.readUInt16LE(0x1a + idx * 4), id);
      assert.equal(objMem.readUInt16LE(0x1a + idx * 4 + 2), cnt);
    }
    assert.ok(objMem.subarray(0x8108, 0x8108 + 2380).equals(presetExpect));
    console.log(`  PASS [3/5] Save_Serialize/Deserialize 3000 slots + 14 presets bit-exact via JIT clones (clone_insns=${sim.cloneInstrCount})`);
  }

  // 4. Quest Reward (0x667DC0 / 0x667F8C): PIC pair `ldr r5,[pc,r0]` + 0x2EE0 alloc/restore slot 2999!
  {
    const { sim, objMem, B } = makeSim(dump);
    const QR_BASE = 0x72000000;
    sim.addRegion(QR_BASE, 0x400, "questRewardUI");
    const ALLOC_VTBL = 0x73000000;
    const ALLOC_OBJ = 0x73000100;
    const allocMem = sim.addRegion(ALLOC_VTBL, 0x400, "allocatorStub");
    allocMem.writeUInt32LE(ALLOC_VTBL, 0x100);
    const QR_HEAP = 0x74000000;
    sim.addRegion(QR_HEAP, 0x20000, "qrHeap");
    let nextQr = QR_HEAP;
    const qrAllocSizes = [];

    // Wire real relocated GOT targets for ItemBox singleton (0x183a81c) and allocator mgr (0x183944c)
    const itemBoxBssAbs = sim.r32((B + 0x183a81c) >>> 0);
    sim.w32(itemBoxBssAbs, OBJ_BASE);
    const allocMgrBssAbs = sim.r32((B + 0x183944c) >>> 0);
    sim.w32((allocMgrBssAbs + 32) >>> 0, ALLOC_OBJ);

    const allocHook = (s) => {
      const sz = s.regs[1] >>> 0;
      qrAllocSizes.push(sz);
      const p = nextQr;
      nextQr = (nextQr + ((sz + 15) & ~15)) >>> 0;
      s.regs[0] = p;
      s.regs[14] = (s.regs[15] + 4) >>> 0;
    };
    sim.stubHooks.set((B + 0x667ddc) >>> 0, allocHook);
    sim.stubHooks.set((B + 0x667e10) >>> 0, allocHook);
    sim.stubHooks.set((B + 0x667fb0) >>> 0, (s) => { s.regs[14] = 0xfffffffe; });

    objMem.writeUInt16LE(1, 0x1a + 0 * 4);    objMem.writeUInt16LE(99, 0x1a + 0 * 4 + 2);
    objMem.writeUInt16LE(2990, 0x1a + 2999 * 4); objMem.writeUInt16LE(55, 0x1a + 2999 * 4 + 2);

    sim.regs[4] = QR_BASE;
    sim.regs[13] = (sim.regs[13] - 16) >>> 0;
    sim.w32((sim.regs[13] + 12) >>> 0, 0xfffffffe);
    sim.callVaddr(0x667dc0);
    assert.deepEqual(qrAllocSizes, [0x2ee0, 0x2ee0], "QuestReward clones must allocate 0x2EE0 x2");
    assert.ok(sim.hitTargets.has(0x667dc0) && sim.hitTargets.has(0x667de0) && sim.hitTargets.has(0x667dfc) && sim.hitTargets.has(0x667e14));

    objMem.writeUInt16LE(0, 0x1a + 2999 * 4);
    objMem.writeUInt16LE(0, 0x1a + 2999 * 4 + 2);
    sim.regs[4] = QR_BASE;
    sim.callVaddr(0x667f8c);
    assert.ok(sim.hitTargets.has(0x667fa0), "QuestReward restore clone 0x667FA0 must fire");
    assert.equal(objMem.readUInt16LE(0x1a + 2999 * 4), 2990);
    assert.equal(objMem.readUInt16LE(0x1a + 2999 * 4 + 2), 55);

    // Also verify ALL 23 Quest Reward sites are covered by clones emitting movw #0x2EE0!
    const qrSiteVaddrs = [
      0x667dd8, 0x667de8, 0x667e0c, 0x667e18, 0x667ef4, 0x667f04, 0x667f28, 0x667f34,
      0x667fa8, 0x6684b4, 0x66851c, 0x6685d8, 0x668654, 0x6686e8, 0x668a28, 0x668c28,
      0x668c6c, 0x668f20, 0x668f88, 0x6691e4, 0x669234, 0x66a254, 0x66a278,
    ];
    const cloneByAddr = new Map(dump.clones.map((c) => [c.addr >>> 0, c]));
    const jumpHooks = dump.hooks.filter((h) => h.kind === "jump").sort((a, b) => a.target_vaddr - b.target_vaddr);
    let qrVerified = 0;
    for (const v of qrSiteVaddrs) {
      let best = null;
      for (const h of jumpHooks) {
        if (h.target_vaddr <= v) best = h;
      }
      assert.ok(best, `no clone hook covering QR site 0x${v.toString(16)}`);
      const c = cloneByAddr.get(best.clone_abs >>> 0);
      const idx = (v - best.target_vaddr) >>> 2;
      const w = c.words[idx] >>> 0;
      assert.equal(((w >>> 20) & 0xff), 0x30, `QR clone word at 0x${v.toString(16)} must be movw`);
      const imm = (((w >>> 16) & 0xf) << 12) | (w & 0xfff);
      assert.equal(imm, 0x2ee0, `QR clone word at 0x${v.toString(16)} must be #0x2EE0`);
      qrVerified++;
    }
    assert.equal(qrVerified, 23);

    // Also run cItemBox ctor (0x198C70) to execute same-reg PIC pair clone at 0x198C7C!
    sim.stubHooks.set((B + 0x887810) >>> 0, () => {});
    objMem.fill(0xcc);
    sim.callVaddr(0x198c70, OBJ_BASE);
    assert.ok(sim.hitTargets.has(0x198c7c), "cItemBox ctor PIC clone 0x198C7C must fire");
    for (let o = 0x1a; o < 0x754a; o++) assert.equal(objMem[o], 0, `ctor clear miss @0x${o.toString(16)}`);
    for (let o = 0x8104; o < 0x90f8; o++) assert.equal(objMem[o], 0, `ctor preset/heap clear miss @0x${o.toString(16)}`);

    // Also run 4 additional literal/PIC clones dynamically (0x198CC8, 0x198D24, 0x667EDC, 0x19B430):
    // 4a. cItemBox dtor 1 (0x198CC8: same-reg PIC ldr r0,[pc,r0] + movw r0,#0x8104)
    const freedList = [];
    const expectedVtbl = ((sim.r32((B + 0x183ac48) >>> 0) + 8) >>> 0);
    sim.stubHooks.set((B + 0x7af3e4) >>> 0, (s) => { freedList.push(s.regs[0] >>> 0); });
    sim.stubHooks.set((B + 0x88784c) >>> 0, () => {});
    objMem.writeUInt32LE(0, 0);
    objMem.writeUInt32LE(0x70001234, 0x8104);
    sim.callVaddr(0x198cc8, OBJ_BASE);
    assert.ok(sim.hitTargets.has(0x198cc8), "dtor1 PIC clone 0x198CC8 must fire");
    assert.equal(objMem.readUInt32LE(0), expectedVtbl, "0x198CC8 PIC vtable store must match relocated GOT+8");
    assert.equal(freedList[0], 0x70001234, "0x198CC8 must free heap_ptr at obj+0x8104");
    assert.equal(objMem.readUInt32LE(0x8104), 0, "0x198CC8 must zero heap_ptr at obj+0x8104");

    // 4b. cItemBox deleting dtor 2 (0x198D24: same-reg PIC ldr r0,[pc,r0] + movw r0,#0x8104)
    const D2_FREE_HOOK = 0x73000208;
    allocMem.writeUInt32LE(D2_FREE_HOOK, 52);
    let d2DeletedObj = 0;
    sim.stubHooks.set((B + 0x7aa47c) >>> 0, (s) => { s.regs[0] = ALLOC_OBJ; });
    sim.stubHooks.set(D2_FREE_HOOK, (s) => { d2DeletedObj = s.regs[1] >>> 0; });
    objMem.writeUInt32LE(0, 0);
    objMem.writeUInt32LE(0x70005678, 0x8104);
    sim.callVaddr(0x198d24, OBJ_BASE);
    assert.ok(sim.hitTargets.has(0x198d24), "dtor2 PIC clone 0x198D24 must fire");
    assert.equal(objMem.readUInt32LE(0), expectedVtbl, "0x198D24 PIC vtable store must match relocated GOT+8");
    assert.equal(freedList[1], 0x70005678, "0x198D24 must free heap_ptr at obj+0x8104");
    assert.equal(objMem.readUInt32LE(0x8104), 0, "0x198D24 must zero heap_ptr at obj+0x8104");
    assert.equal(d2DeletedObj, OBJ_BASE, "0x198D24 must pass OBJ_BASE to allocator delete");

    // 4c. QuestReward ctor2 (0x667EDC: cross-reg PIC ldr r5,[pc,r0] + plain literal 0x667EFC + 0x2EE0 x2)
    sim.w32(itemBoxBssAbs, OBJ_BASE); // restore singleton cleared by dtor above
    objMem.writeUInt16LE(2989, 0x1a + 2999 * 4);
    objMem.writeUInt16LE(77, 0x1a + 2999 * 4 + 2);
    qrAllocSizes.length = 0;
    sim.stubHooks.set((B + 0x667ef8) >>> 0, allocHook);
    sim.stubHooks.set((B + 0x667f2c) >>> 0, allocHook);
    sim.regs[4] = QR_BASE;
    sim.regs[13] = (STACK_BASE + STACK_SIZE - 0x220) >>> 0;
    sim.w32((sim.regs[13] + 12) >>> 0, 0xfffffffe);
    sim.callVaddr(0x667edc);
    assert.deepEqual(qrAllocSizes, [0x2ee0, 0x2ee0], "0x667EDC ctor2 clones must allocate 0x2EE0 x2");
    assert.ok(sim.hitTargets.has(0x667edc) && sim.hitTargets.has(0x667efc) && sim.hitTargets.has(0x667f18) && sim.hitTargets.has(0x667f30));
    const ctor2Snap1 = sim.r32((QR_BASE + 696) >>> 0);
    assert.equal(sim.r16((ctor2Snap1 + 2999 * 4) >>> 0), 2989, "0x667EDC snapshot must copy slot 2999 id");
    assert.equal(sim.r16((ctor2Snap1 + 2999 * 4 + 2) >>> 0), 77, "0x667EDC snapshot must copy slot 2999 count");

    // 4d. Object factory block 0x19B430 (19-word clone with 2 plain literals + movw r3,#0x90F8)
    const FACT_BASE = 0x76000000;
    sim.addRegion(FACT_BASE, 0x100, "factoryCtx");
    let capturedFactoryArgs = null;
    sim.stubHooks.set((B + 0x7aedcc) >>> 0, (s) => {
      capturedFactoryArgs = [s.regs[0] >>> 0, s.regs[1] >>> 0, s.regs[2] >>> 0, s.regs[3] >>> 0];
      s.regs[0] = OBJ_BASE;
    });
    sim.regs[4] = 0;
    sim.regs[5] = FACT_BASE;
    sim.regs[13] = (STACK_BASE + STACK_SIZE - 0x240) >>> 0;
    sim.w32((sim.regs[13] + 16 + 12) >>> 0, 0xfffffffe); // pop {r4,r5,r11,pc} after add sp,#16
    sim.callVaddr(0x19b430, 0x12345678);
    assert.ok(sim.hitTargets.has(0x19b430), "0x19B430 2-literal clone must fire");
    assert.ok(capturedFactoryArgs, "0x19B430 must reach bl 0x7AEDCC");
    assert.equal(capturedFactoryArgs[3], 0x90f8, "0x19B478 clone must pass objSize=0x90F8 in r3");
    assert.equal(capturedFactoryArgs[0], sim.r32((B + 0x183ac44) >>> 0), "0x19B474 plain literal must resolve GOT 0x183AC44");
    assert.equal(capturedFactoryArgs[2], sim.r32((B + 0x1838f44) >>> 0), "0x19B470 plain literal must resolve GOT 0x1838F44");

    console.log(`  PASS [4/5] QuestReward 23/23 clones 0x2EE0 + 0x667DC0/0x667EDC/0x667F8C + ctor 0x198C70 + dtor 0x198CC8/0x198D24 + factory 0x19B430 (clone_insns=${sim.cloneInstrCount})`);
  }

  // 5. Item Set UI: 0x72874C (external beq stub!), 0x3E9500 (cmp r4,#14), 0x72884C (Mode 2/3/4),
  //    and for 210w ALL 5 Mode 0/1 inline loops with bl 0x13EFE3C / bl 0x13EFDAC stub round-trips!
  {
    const { sim, objMem, B } = makeSim(dump);
    const UI_BASE = 0x72000000;
    const uiMem = sim.addRegion(UI_BASE, 0x2000, "itemSetUI");
    for (let i = 0; i < 14; i++) {
      Buffer.from(`Set_${String(i + 1).padStart(2, "0")}\0`, "utf8").copy(objMem, 0x8108 + i * 170);
      objMem.writeUInt16LE(1, 0x8108 + i * 170 + 42);
      objMem.writeUInt16LE(1, 0x8108 + i * 170 + 44);
    }
    const itemBoxGotOff = (0x728884 + 8 + origMain.readUInt32LE(0x728f64)) >>> 0;
    const itemBoxPtrAbs = sim.r32((B + itemBoxGotOff) >>> 0);
    sim.w32(itemBoxPtrAbs, OBJ_BASE);

    // Override strncpy (0x13EFE3C) to exact NUL-padded strncpy semantics
    sim.stubHooks.set((B + 0x13efe3c) >>> 0, (s) => {
      const dst = s.regs[0] >>> 0, src = s.regs[1] >>> 0, n = s.regs[2] >>> 0;
      for (let k = 0; k < n; k++) {
        const b = s.r8((src + k) >>> 0);
        s.w8((dst + k) >>> 0, b);
        if (b === 0) { for (let j = k + 1; j < n; j++) s.w8((dst + j) >>> 0, 0); break; }
      }
      s.regs[0] = dst;
    });
    sim.stubHooks.set((B + 0x65cb3c) >>> 0, (s) => { s.regs[0] = 0; });

    // 5a-0. Execute 0x714A58 clone (mov r1, #14) -> cCursorGrid::Init (0x553A74) to init cols=1, rows=8!
    const GRID_ADDR = (UI_BASE + 720) >>> 0;
    sim.regs[4] = UI_BASE;
    sim.regs[6] = 1;
    sim.regs[13] = (STACK_BASE + STACK_SIZE - 0x400) >>> 0;
    sim.stubHooks.set((B + 0x553a74) >>> 0, (s) => {
      // Stop right after calling 0x553a74? Even better: verify r1===14 from 0x714A58 clone, then unhook & run real 0x553a74!
      assert.equal(s.regs[0], GRID_ADDR, "0x714A58..0x714A74 must pass GRID_ADDR in r0");
      assert.equal(s.regs[1], 14, "0x714A5C clone must pass totalCount=14 in r1!");
      assert.equal(s.regs[2], 1, "cols=1");
      assert.equal(s.regs[3], 8, "rows=8");
      s.regs[14] = 0xfffffffe;
    });
    sim.callVaddr(0x714a58);
    assert.ok(sim.hitTargets.has(0x714a58), "0x714A58 clone (mov r1, #14) must fire");
    sim.stubHooks.delete((B + 0x553a74) >>> 0);
    // Now run real cCursorGrid::Init(GRID_ADDR, 14, 1, 8)
    sim.regs[13] = (STACK_BASE + STACK_SIZE - 0x400) >>> 0;
    sim.w32(sim.regs[13], 1);
    sim.w32((sim.regs[13] + 4) >>> 0, 1);
    sim.callVaddr(0x553a74, GRID_ADDR, 14, 1, 8);
    assert.equal(uiMem.readUInt16LE(720 + 26), 2, "cCursorGrid::Init totalPages must be 2");
    assert.equal(uiMem.readUInt16LE(720 + 28), 14, "cCursorGrid::Init totalCount must be 14");

    // 5a. Preview panel 0x72874C (hits 0x7287EC clone with external beq 0x728804 stub!)
    const PREVIEW_PANEL = 0x72100000;
    const previewMem = sim.addRegion(PREVIEW_PANEL, 0x200, "previewPanel");
    previewMem[24] = 1;
    sim.stubHooks.set((B + 0x65cbe8) >>> 0, (s) => { s.regs[0] = PREVIEW_PANEL; });
    for (const stub of [0x5bc0f4, 0x5bb910, 0x5bb938, 0x5bbf00]) sim.stubHooks.set((B + stub) >>> 0, () => {});
    uiMem.writeUInt16LE(0, 640);
    uiMem.writeUInt16LE(1, 720 + 24);
    uiMem[720 + 20] = 0;
    uiMem[720 + 21] = 6; // idx = 14 (NULL)
    previewMem.writeUInt32LE(0xdeadbeef, 184);
    sim.callVaddr(0x72874c, UI_BASE, 1);
    assert.ok(sim.hitTargets.has(0x7287ec), "Preview NULL clone 0x7287EC must fire");
    assert.equal(previewMem.readUInt32LE(184), 0, "idx=14 must clear [r4+184]=0 via external beq stub");
    uiMem[720 + 21] = 5; // idx = 13 (valid)
    previewMem.writeUInt32LE(0xdeadbeef, 184);
    sim.callVaddr(0x72874c, UI_BASE, 1);
    assert.equal(previewMem.readUInt32LE(184), (OBJ_BASE + 0x8108 + 13 * 170) >>> 0);

    // 5b. 0x72884C Mode 2 (Move) & Mode 3 (Unregister): tests super-block 0x728894..0x7288C0!
    const assertPage2Rows = (label) => {
      for (let row = 0; row < 8; row++) {
        const baseOff = 0x59c + row * 44;
        const nul = uiMem.indexOf(0, baseOff);
        const name = uiMem.subarray(baseOff, nul >= baseOff && nul < baseOff + 42 ? nul : baseOff + 42).toString("utf8");
        assert.equal(uiMem[baseOff + 41], 0, `${label} row ${row} NUL guard`);
        if (row < 6) {
          assert.equal(name, `Set_${String(9 + row).padStart(2, "0")}`, `${label} row ${row} name`);
          assert.equal(uiMem[baseOff + 42], 1, `${label} row ${row} selectable=1`);
        } else {
          assert.equal(name, "", `${label} row ${row} empty name`);
          assert.equal(uiMem[baseOff + 42], 0, `${label} row ${row} selectable=0`);
        }
      }
    };

    const blBefore = sim.blReturnToCloneCount;
    uiMem.fill(0xcc, 0x59c, 0x59c + 8 * 44);
    sim.callVaddr(0x72884c, UI_BASE, 1, 2, 0xff); // Mode 2 Move Page 2 (6 valid + 2 NULL)
    assertPage2Rows("Mode 2 Move (0x72884C)");
    assert.equal(sim.blReturnToCloneCount - blBefore, 8, "Mode 2 must round-trip 6x strncpy + 2x bzero back into JIT clone!");

    uiMem.fill(0xcc, 0x59c, 0x59c + 8 * 44);
    sim.callVaddr(0x72884c, UI_BASE, 1, 3, 0xff); // Mode 3 Unregister Page 2
    assertPage2Rows("Mode 3 Unregister (0x72884C)");
    assert.equal(sim.blReturnToCloneCount - blBefore, 16, "Mode 2+3 must round-trip 16 bl calls back into JIT clone!");

    // Also test Page 1 (all 8 valid sets 01..08 -> 8x bl 0x13EFE3C round-trip)
    uiMem.fill(0xcc, 0x59c, 0x59c + 8 * 44);
    sim.callVaddr(0x72884c, UI_BASE, 0, 2, 0xff);
    for (let row = 0; row < 8; row++) {
      const baseOff = 0x59c + row * 44;
      const nul = uiMem.indexOf(0, baseOff);
      const name = uiMem.subarray(baseOff, nul >= baseOff && nul < baseOff + 42 ? nul : baseOff + 42).toString("utf8");
      assert.equal(name, `Set_${String(row + 1).padStart(2, "0")}`);
      assert.equal(uiMem[baseOff + 42], 1);
    }

    // 5c. 0x3E9500 preset sanitizer (hits 0x3E95C8 clone: cmp r4, #14)
    {
      const { sim: sanSim, objMem: sanObj, B: sanB } = makeSim(dump, (off, _sz, pc) => {
        if (off >= 0x8108 + 14 * 170) throw new Error(`sanitizer touched slot >=14 @0x${off.toString(16)} pc=0x${pc.toString(16)}`);
      });
      sanSim.w32(sanSim.r32((sanB + itemBoxGotOff) >>> 0), OBJ_BASE);
      const DEF_STR = 0x72200000;
      const defMem = sanSim.addRegion(DEF_STR, 64, "defStr");
      defMem.write("---\0", 0, "utf8");
      sanSim.stubHooks.set((sanB + 0x55bc4c) >>> 0, (s) => { s.regs[0] = DEF_STR; });
      sanSim.stubHooks.set((sanB + 0x3e95d4) >>> 0, (s) => { s.regs[14] = 0xfffffffe; });
      sanObj.write("BadSet14\0", 0x8108 + 13 * 170, "utf8");
      sanObj.writeUInt16LE(0x0b59, 0x8108 + 13 * 170 + 42);
      sanObj.write("Keep15\0", 0x8108 + 14 * 170, "utf8");
      sanObj.writeUInt16LE(0x0b59, 0x8108 + 14 * 170 + 42);
      sanSim.callVaddr(0x3e94dc, OBJ_BASE, 0);
      assert.ok(sanSim.hitTargets.has(0x3e95c8), "Sanitizer clone 0x3E95C8 must fire");
      assert.equal(sanSim.regs[4], 14);
      assert.equal(sanObj.readUInt16LE(0x8108 + 13 * 170 + 42), 0);
      assert.equal(sanObj.readUInt16LE(0x8108 + 14 * 170 + 42), 0x0b59);
    }

    // 5d. For 210w Full: execute ALL 5 Mode 0 / Mode 1 inlined list loops through their JIT clones!
    let mode01BlCount = 0;
    if (isFull210) {
      const LOOPS = [
        { label: "Mode 0 op @0x71968C", entry: 0x719684, exit: 0x7196d8, hookB: 0x719698, pageReg: 7, idxReg: 6, oneReg: 9, zeroReg: 11 },
        { label: "Mode 0 nav @0x7199E0", entry: 0x7199d8, exit: 0x719a2c, hookB: 0x7199ec, pageReg: 6, idxReg: 7, oneReg: 8, zeroReg: 9 },
        { label: "Mode 1 reg @0x719D24", entry: 0x719d1c, exit: 0x719d70, hookB: 0x719d30, pageReg: 6, idxReg: 7, oneReg: 8, zeroReg: 9 },
        { label: "Mode 1 ren @0x719E10", entry: 0x719e08, exit: 0x719e5c, hookB: 0x719e1c, pageReg: 7, idxReg: 6, oneReg: 9, zeroReg: 11 },
        { label: "Mode 1 nav @0x71A100", entry: 0x71a0f8, exit: 0x71a14c, hookB: 0x71a10c, pageReg: 6, idxReg: 7, oneReg: 8, zeroReg: 9 },
      ];
      const blStart = sim.blReturnToCloneCount;
      for (const lp of LOOPS) {
        sim.stubHooks.set((B + lp.exit) >>> 0, (s) => { s.regs[14] = 0xfffffffe; });
        // Page 2 (idx 8..15 -> 09..14 valid, 15..16 NULL disabled)
        uiMem.fill(0xcc, 0x59c, 0x59c + 8 * 44);
        sim.regs[5] = (UI_BASE + 0x59c) >>> 0;
        sim.regs[lp.pageReg] = 8;
        sim.regs[lp.idxReg] = 0;
        sim.regs[lp.oneReg] = 1;
        sim.regs[lp.zeroReg] = 0;
        sim.callVaddr(lp.entry);
        assert.ok(sim.hitTargets.has(lp.hookB), `${lp.label} super-block hook 0x${lp.hookB.toString(16)} must fire!`);
        assertPage2Rows(lp.label);

        // Page 1 (idx 0..7 -> all 8 valid)
        uiMem.fill(0xcc, 0x59c, 0x59c + 8 * 44);
        sim.regs[5] = (UI_BASE + 0x59c) >>> 0;
        sim.regs[lp.pageReg] = 0;
        sim.regs[lp.idxReg] = 0;
        sim.regs[lp.oneReg] = 1;
        sim.regs[lp.zeroReg] = 0;
        sim.callVaddr(lp.entry);
        for (let row = 0; row < 8; row++) {
          const baseOff = 0x59c + row * 44;
          const nul = uiMem.indexOf(0, baseOff);
          const name = uiMem.subarray(baseOff, nul >= baseOff && nul < baseOff + 42 ? nul : baseOff + 42).toString("utf8");
          assert.equal(name, `Set_${String(row + 1).padStart(2, "0")}`);
          assert.equal(uiMem[baseOff + 42], 1);
        }
        sim.stubHooks.delete((B + lp.exit) >>> 0);
      }
      mode01BlCount = sim.blReturnToCloneCount - blStart;
      assert.equal(mode01BlCount, 80, "5 Mode 0/1 loops x 16 rows must round-trip 80 bl calls back into JIT clones!");
    }

    console.log(
      `  PASS [5/5] Item Set UI (0x72874C ext-beq stub + 0x3E9500 + 0x72884C Mode 2/3${isFull210 ? " + 5x Mode 0/1 loops" : ""}): ` +
      `bl_return_to_clone=${sim.blReturnToCloneCount} (Mode0/1=${mode01BlCount}), clone_insns=${sim.cloneInstrCount}`,
    );
  }
}

verifyVariant(JSON_170, "170w", 170, 129, false);
verifyVariant(JSON_210, "210w", 210, 134, true);

console.log("\nALL FORGE PC 0.7 V9 ARM32 CLONE EXECUTION TESTS PASSED (170w + 210w)!");
