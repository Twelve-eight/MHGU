#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Clean-room MHGU Wave 5 Track 15 binary KB builder (MIT License).
// Zero embedded game data; zero hardcoded drive letters; zero side effects on ESM import.
// Built for MHRS independent content-mod offline reference knowledge bases.
//
// Scope:
//   1. Target A (`gu-rshell-subclasses-arm32.tsv`):
//      Full ARM32 MtDTI recovery (`bl 0x7aedcc` + vtable/dtor fallback for all 488 `uShell*`
//      classes including previously missed `sShell[168]/[172]` and `sShell[358]`), inheritance
//      chains, CFG-bounded `vt[83]` (`setupParam`) FUP getter -> member-offset extraction,
//      `uShellEmBase00..61` consumer-offset & behavior-tag analysis, and full 2,740-row
//      reconciliation against `gu-shell-ballistics-all.tsv`.
//   2. Target B (`gu-pel-flags-and-shared-all.tsv`):
//      Full 160 B `PEL\0` v15 struct byte-by-byte ARM32 consumer map (`+0x00..+0x9f`),
//      full RomFS scan across all 653 PEL containers (`17,459` entries), and exact closure
//      of all 371 unresolved PSL->PEL references from `gu-psl-vfx-events-all.tsv`.
//   3. Target C (`gu-monnyan-tables-all.tsv`):
//      All 11 Meownster Hunter (`table/MonNyan*`) binary table formats (`.mai`, `.mcn`,
//      `.mcm`, `.mex`, `.mla`, `.mlc`, `.mle`, `.mri`, `.mre`, `.mrs`, `.mvp`) across all
//      23 retail files with strict EOF + byte-exact serialize/parse round-trip verification,
//      English locale validation via `eng/table/Lb_MonnyanMsg_eng.gmd`, and facility ARC audit.
//
// Usage:
//   node MHGU/tools/mhgu/build-rshell-pel-monnyan-kb.mjs --selftest
//   node MHGU/tools/mhgu/build-rshell-pel-monnyan-kb.mjs --run \
//     [--romfs <dir>] [--flat <path>] [--prev-kb-dir <dir>] [--out|--out-dir <dir>]

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { readArc, inflateEntry } from './arc.mjs';
import { readGmd } from './gmd.mjs';
import {
  parsePel as parsePelBase,
  T_PEL,
} from './build-monster-vfx-shell-kb.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const MHGU_REPO_ROOT = path.resolve(__dirname, '..', '..');
const WORKSPACE_ROOT = path.resolve(__dirname, '..', '..', '..');

export const FLAT_VA_BIAS = 0x100;
export const FLAT_TEXT_END = 0x13f1dec;
export const SSHELL_TABLE_VA = 0x01763448;
export const SSHELL_TABLE_COUNT = 412;
export const RES_HASH_TABLE_VA = 0x015a0ce0;
export const DTI_REG_FN_VA = 0x007aedcc;

const PEL_MAGIC = 'PEL\0';
const PEL_VERSION = 15;
const PEL_STRUCT_SIZE = 160;

const KANA_RE = /[\u3040-\u30ff\u31f0-\u31ff\uff65-\uff9f]/;
const BAD_TOKEN_RE = /(?:^|[\t\s,;|=:])(?:NaN|Infinity|-Infinity|undefined|\[object Object\])(?:$|[\t\s,;|=:])/;

// ---------------------------------------------------------------------------
// 0. Deterministic Formatting & Fail-Closed TSV Hygiene
// ---------------------------------------------------------------------------

export function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export function fmtHex(v, pad = 0) {
  const s = (v >>> 0).toString(16);
  return '0x' + (pad > 0 ? s.padStart(pad, '0') : s);
}

export function fmtNum(value, digits = 4) {
  const n = Number(value);
  if (!Number.isFinite(n)) {
    throw new RangeError(`fmtNum: non-finite value ${value}`);
  }
  const eps = 0.5 * (10 ** (-digits));
  const clean = Math.abs(n) < eps ? 0 : n;
  const fixed = Number(clean.toFixed(digits));
  const s = Object.is(fixed, -0) ? '0' : String(fixed);
  return s === '-0' || s === '-0.0' ? '0' : s;
}

function normPath(p) {
  return String(p || '').replace(/\\/g, '/');
}

function sanitizeCell(val) {
  let s = String(val ?? '').replace(/[\t\r\n]+/g, ' ');
  if (KANA_RE.test(s)) {
    throw new Error(`TSV hygiene violation: Japanese kana detected in cell: ${s.slice(0, 80)}`);
  }
  if (s === '-0.0' || s === '-0') return '0';
  s = s.replace(/(^|[\s,;|=:(\[])-0(\.0+)?(?=$|[\s,;|=:)\]])/g, (_, pre, dec) => `${pre}${dec ? `0${dec}` : '0'}`);
  if (BAD_TOKEN_RE.test(s)) {
    throw new Error(`TSV hygiene violation: invalid token in cell: ${s.slice(0, 80)}`);
  }
  return s;
}

export function formatTsvStrict(headers, rows) {
  const hdrLine = headers.map(sanitizeCell).join('\t');
  const out = [hdrLine];
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const cols = headers.map((h) => sanitizeCell(r[h]));
    if (cols.length !== headers.length) {
      throw new Error(`TSV row ${i} column count mismatch: ${cols.length} != ${headers.length}`);
    }
    out.push(cols.join('\t'));
  }
  return out.join('\n') + '\n';
}

function parseTsvFile(filePath) {
  const txt = fs.readFileSync(filePath, 'utf8').replace(/\r\n/g, '\n');
  const lines = txt.split('\n').filter((l) => l.length > 0);
  if (lines.length === 0) return { headers: [], rows: [] };
  const headers = lines[0].split('\t');
  const rows = [];
  for (let i = 1; i < lines.length; i++) {
    const parts = lines[i].split('\t');
    const obj = {};
    for (let c = 0; c < headers.length; c++) {
      obj[headers[c]] = parts[c] ?? '';
    }
    rows.push(obj);
  }
  return { headers, rows };
}

// ---------------------------------------------------------------------------
// 1. Pure-Buffer ARM32 Binary Decoder (zero dependency on arm32.mjs)
// ---------------------------------------------------------------------------

export function rdU32(buf, va, off = FLAT_VA_BIAS) {
  const pos = (va >>> 0) + off;
  if (pos < 0 || pos + 4 > buf.length) return null;
  return buf.readUInt32LE(pos);
}

export function rdS32(buf, va, off = FLAT_VA_BIAS) {
  const pos = (va >>> 0) + off;
  if (pos < 0 || pos + 4 > buf.length) return null;
  return buf.readInt32LE(pos);
}

export function rdCStr(buf, va, off = FLAT_VA_BIAS, maxLen = 128) {
  const pos = (va >>> 0) + off;
  if (pos < 0 || pos >= buf.length) return null;
  let end = pos;
  while (end < buf.length && end - pos < maxLen && buf[end] !== 0) {
    const ch = buf[end];
    if (ch < 0x20 || ch > 0x7e) return null;
    end++;
  }
  if (end === pos || end >= buf.length || buf[end] !== 0) return null;
  return buf.subarray(pos, end).toString('latin1');
}

export function decodeImmRot(imm12) {
  const rot = ((imm12 >>> 8) & 0xf) * 2;
  const val = imm12 & 0xff;
  return ((val >>> rot) | (val << (32 - rot))) >>> 0;
}

export function decodeBranchTarget(word, va) {
  let imm24 = word & 0xffffff;
  if (imm24 & 0x800000) imm24 -= 0x1000000;
  return (va + 8 + imm24 * 4) >>> 0;
}

export function isProloguePushLr(word) {
  if (word === null) return false;
  if (((word & 0xffff4000) >>> 0) === 0xe92d4000) return true; // push {..., lr}
  if (word === 0xe52de004) return true; // str lr, [sp, #-4]!
  return false;
}

export function isUncondReturn(word) {
  if (word === null) return false;
  if (((word & 0xffff8000) >>> 0) === 0xe8bd8000) return true; // pop {..., pc}
  if (word === 0xe12fff1e) return true; // bx lr
  if (word === 0xe1a0f00e) return true; // mov pc, lr
  if (((word & 0xfffffff0) >>> 0) === 0xe12fff10) return true; // bx rN (tail jump)
  return false;
}

function isUncondTermInsn(word) {
  if (word === null) return false;
  if (isUncondReturn(word)) return true;
  const cond = (word >>> 28) & 0xf;
  if (cond !== 0xe) return false;
  // Unconditional B <target>
  if (((word & 0x0f000000) >>> 0) === 0x0a000000) return true;
  // PC-relative switch dispatch `add pc, rX, rY`
  if (((word & 0x0ff0f000) >>> 0) === 0x0080f000) return true;
  // LDM ..., {..., pc}
  if (((word & 0x0e108000) >>> 0) === 0x08108000) return true;
  // MOV pc, rN
  if (((word & 0x0fef0ff0) >>> 0) === 0x01a0f000) return true;
  // LDR pc, ... (excluding media)
  if (((word & 0x0c50f000) >>> 0) === 0x0410f000 && ((word & 0x0e000010) >>> 0) !== 0x06000010) return true;
  return false;
}

/**
 * CFG-aware ARM32 function end finder.
 * Tracks forward local branches & PC-relative jump tables so internal early returns
 * do not truncate the function, while returning immediately at the final epilogue
 * or tail-call exit (preventing bleed into adjacent functions).
 */
export function findArm32FnEnd(buf, startVa, maxBytes = 4096, off = FLAT_VA_BIAS) {
  const limit = Math.min(startVa + maxBytes, Math.max(startVa, buf.length - off - 4));
  let maxLocalTarget = startVa;
  for (let va = startVa; va < limit; va += 4) {
    const w = rdU32(buf, va, off);
    if (w === null) return va;
    if (va > startVa && isProloguePushLr(w)) return va;

    const cond = (w >>> 28) & 0xf;
    if (cond !== 0xf && ((w & 0x0f000000) >>> 0) === 0x0a000000) {
      const tgt = decodeBranchTarget(w, va);
      if (tgt > startVa && tgt < limit) {
        if (cond !== 0xe || tgt > va) {
          if (tgt > maxLocalTarget) maxLocalTarget = tgt;
        } else if (cond === 0xe && va >= maxLocalTarget) {
          return va + 4;
        }
      } else if (cond === 0xe && va >= maxLocalTarget) {
        // Unconditional tail-call `b externalFn`
        return va + 4;
      }
      continue;
    }

    // PC-relative switch table `add pc, rX, rY`
    if (cond === 0xe && ((w & 0x0ff0f000) >>> 0) === 0x0080f000) {
      const jtBase = va + 4;
      for (let k = 0; k < 64; k++) {
        const rel = rdS32(buf, jtBase + k * 4, off);
        if (rel === null || rel <= 0 || (rel & 3) !== 0 || rel >= maxBytes) break;
        const tgt = (jtBase + rel) >>> 0;
        if (tgt > maxLocalTarget && tgt < limit) maxLocalTarget = tgt;
      }
      continue;
    }

    if (isUncondReturn(w) && va >= maxLocalTarget) {
      return va + 4;
    }
  }
  return limit;
}

/**
 * Collect all general-purpose registers (`r0..r12`) modified by an ARM32 instruction.
 * Single source of truth shared across conditional invalidation, unconditional fallback
 * invalidation in `stepArm32Reg`, and loop-header phi widening in `analyzeShellMethod`.
 */
function collectArm32WrittenRegs(w, outSet) {
  if (w === null) return;
  const cond = (w >>> 28) & 0xf;
  if (cond === 0xf) {
    // Unconditional BLX immediate clobbers caller-saved r0..r3, r12
    if (((w & 0xfe000000) >>> 0) === 0xfa000000) {
      outSet.add(0); outSet.add(1); outSet.add(2); outSet.add(3); outSet.add(12);
    }
    return;
  }
  // BL / BLX clobbers caller-saved r0..r3, r12
  if (((w & 0x0f000000) >>> 0) === 0x0b000000 || ((w & 0x0ffffff0) >>> 0) === 0x012fff30) {
    outSet.add(0); outSet.add(1); outSet.add(2); outSet.add(3); outSet.add(12);
    return;
  }
  // Branch B / Bcc
  if (((w & 0x0f000000) >>> 0) === 0x0a000000) return;

  const rd = (w >>> 12) & 0xf;
  const rn = (w >>> 16) & 0xf;

  // Multiply & synchronization primitives (bits[27:25]=000, bits[7:4]=1001)
  if (((w & 0x0e0000f0) >>> 0) === 0x00000090) {
    if (((w >>> 24) & 1) === 1) {
      // SWP/SWPB/LDREX*/STREX* write Rd (LDREXD also writes Rd+1)
      if (rd < 13) outSet.add(rd);
      if (((w & 0x0ff000f0) >>> 0) === 0x01b00090 && rd + 1 < 13) outSet.add(rd + 1);
    } else {
      // MUL/MLA/MLS write Rn; UMULL/UMLAL/SMULL/SMLAL/UMAAL (bit23=1) write Rn & Rd
      if (rn < 13) outSet.add(rn);
      if (((w >>> 23) & 1) === 1 && rd < 13) outSet.add(rd);
    }
    return;
  }

  // Halfword / signed / doubleword loads & stores (bits[27:25]=000, bit7=1, bit4=1, bits[6:5]!=00)
  if (((w & 0x0e000090) >>> 0) === 0x00000090 && ((w & 0x60) !== 0)) {
    const lBit = (w >>> 20) & 1;
    const sBit = (w >>> 6) & 1;
    const hBit = (w >>> 5) & 1;
    const pBit = (w >>> 24) & 1;
    const wBit = (w >>> 21) & 1;
    if (lBit === 1 && rd < 13) outSet.add(rd);
    if (lBit === 0 && sBit === 1 && hBit === 0) {
      if (rd < 13) outSet.add(rd);
      if (rd + 1 < 13) outSet.add(rd + 1);
    }
    if ((pBit === 0 || wBit === 1) && rn < 13) outSet.add(rn);
    return;
  }

  // Data-processing & misc (bits[27:26]=00):
  // TST/TEQ/CMP/CMN require op in [8..11] AND S=1 (bit20=1).
  // MOVW (op=8,S=0), MOVT (op=10,S=0), MRS, CLZ, QADD/QSUB have S=0 and write Rd;
  // halfword multiplies (0x01000080) write Rn (and Rd for SMLALxy).
  if (((w & 0x0c000000) >>> 0) === 0x00000000) {
    const op = (w >>> 21) & 0xf;
    const sBit = (w >>> 20) & 1;
    const isCmp = sBit === 1 && op >= 8 && op <= 11;
    if (isCmp) return;
    if (sBit === 0 && op >= 8 && op <= 11 && ((w & 0x0f900090) >>> 0) === 0x01000080) {
      if (rn < 13) outSet.add(rn);
      if (op === 10 && rd < 13) outSet.add(rd);
      return;
    }
    if (rd < 13) outSet.add(rd);
    return;
  }

  // Single load/store (imm I=0 or reg-indexed I=1 && bit4=0) & Media instructions (I=1 && bit4=1)
  if (((w & 0x0c000000) >>> 0) === 0x04000000) {
    const isMedia = ((w & 0x0e000010) >>> 0) === 0x06000010;
    if (isMedia) {
      // Parallel multiply / divide / USAD8 write Rn (and Rd for SMLALD/SMLSLD)
      if (((w & 0x0f800000) >>> 0) === 0x07000000) {
        if (rn < 13) outSet.add(rn);
        if (((w & 0x0fb00000) >>> 0) === 0x07400000 && rd < 13) outSet.add(rd);
      } else if (rd < 13) {
        outSet.add(rd);
      }
    } else {
      const lBit = (w >>> 20) & 1;
      const pBit = (w >>> 24) & 1;
      const wBit = (w >>> 21) & 1;
      if (lBit === 1 && rd < 13) outSet.add(rd);
      if ((pBit === 0 || wBit === 1) && rn < 13) outSet.add(rn);
    }
    return;
  }

  // Block data transfer: LDM / STM / PUSH / POP (bits[27:25]=100)
  if (((w & 0x0e000000) >>> 0) === 0x08000000) {
    const lBit = (w >>> 20) & 1;
    const wBit = (w >>> 21) & 1;
    if (lBit === 1) {
      for (let r = 0; r < 13; r++) {
        if ((w >>> r) & 1) outSet.add(r);
      }
    }
    if (wBit === 1 && rn < 13) outSet.add(rn);
    return;
  }

  // Coprocessor / VFP transfers to ARM core registers (MRC / VMOV rD, sN / VMRS rD, FPSCR)
  if (((w & 0x0f100010) >>> 0) === 0x0e100010) {
    if (rd < 13) outSet.add(rd);
    return;
  }
  // MRRC / VMOV rD, rN, dM
  if (((w & 0x0ff00000) >>> 0) === 0x0c500000) {
    if (rd < 13) outSet.add(rd);
    if (rn < 13) outSet.add(rn);
    return;
  }
  // VLDM / VSTM / LDC / STC writeback to Rn
  if (((w & 0x0e000000) >>> 0) === 0x0c000000) {
    const wBit = (w >>> 21) & 1;
    if (wBit === 1 && rn < 13) outSet.add(rn);
  }
}

function clearArm32WrittenRegs(regs, w) {
  const written = new Set();
  collectArm32WrittenRegs(w, written);
  for (const r of written) regs[r] = undefined;
}

/**
 * Single-instruction symbolic register tracker for ARM32 PIC/GOT/FUP analysis.
 * Tracks `r0..r12` concrete 32-bit values; conservatively clears every written
 * destination or writeback base register on conditional or non-evaluable writes.
 */
export function stepArm32Reg(regs, w, va, buf, off = FLAT_VA_BIAS, opts = {}) {
  if (w === null) return;
  const cond = (w >>> 28) & 0xf;
  if (cond === 0xf) {
    if (((w & 0xfe000000) >>> 0) === 0xfa000000) {
      regs[0] = regs[1] = regs[2] = regs[3] = regs[12] = undefined;
    }
    return;
  }

  // BL / BLX
  if (((w & 0x0f000000) >>> 0) === 0x0b000000 || ((w & 0x0ffffff0) >>> 0) === 0x012fff30) {
    if (cond === 0xe) {
      const keepR0 = opts.keepR0OnBlTarget !== undefined
        && ((w & 0x0f000000) >>> 0) === 0x0b000000
        && decodeBranchTarget(w, va) === opts.keepR0OnBlTarget;
      if (!keepR0) regs[0] = undefined;
      regs[1] = regs[2] = regs[3] = regs[12] = undefined;
    } else {
      regs[0] = regs[1] = regs[2] = regs[3] = regs[12] = undefined;
    }
    return;
  }

  // Branch B / Bcc
  if (((w & 0x0f000000) >>> 0) === 0x0a000000) return;

  const rd = (w >>> 12) & 0xf;
  const rn = (w >>> 16) & 0xf;
  const rm = w & 0xf;

  // Conditional execution conservatively invalidates every register written by the instruction
  // (including MOVW<cond>/MOVT<cond>, conditional LDR/LDRH/SXTH/BFC/VMOV, writeback bases, etc.).
  // Exception: conditional return (`pop<cond>/ldm<cond> {..., pc}`) only falls through when NOT taken!
  if (cond !== 0xe) {
    if (((w & 0x0e108000) >>> 0) === 0x08108000) return;
    clearArm32WrittenRegs(regs, w);
    if (opts.stack && ((w & 0x0fff0000) >>> 0) === 0x058d0000) {
      opts.stack.delete(w & 0xfff);
    }
    return;
  }

  // MOVW rd, #imm16
  if (((w & 0x0ff00000) >>> 0) === 0x03000000) {
    regs[rd] = (((w >>> 4) & 0xf000) | (w & 0xfff)) >>> 0;
    return;
  }
  // MOVT rd, #imm16 (only concrete if low 16 bits are already known)
  if (((w & 0x0ff00000) >>> 0) === 0x03400000) {
    if (regs[rd] !== undefined) {
      const hi = (((w >>> 4) & 0xf000) | (w & 0xfff)) >>> 0;
      regs[rd] = (((hi << 16) | (regs[rd] & 0xffff)) >>> 0);
    } else {
      regs[rd] = undefined;
    }
    return;
  }
  // MOV rd, #imm
  if (((w & 0x0fef0000) >>> 0) === 0x03a00000) {
    regs[rd] = decodeImmRot(w & 0xfff);
    return;
  }
  // MVN rd, #imm
  if (((w & 0x0fef0000) >>> 0) === 0x03e00000) {
    regs[rd] = (~decodeImmRot(w & 0xfff)) >>> 0;
    return;
  }
  // MOV rd, rm (unshifted)
  if (((w & 0x0fef0ff0) >>> 0) === 0x01a00000) {
    regs[rd] = rm === 15 ? ((va + 8) >>> 0) : regs[rm];
    return;
  }
  // ADD rd, rn, #imm
  if (((w & 0x0fe00000) >>> 0) === 0x02800000) {
    const imm = decodeImmRot(w & 0xfff);
    const base = rn === 15 ? ((va + 8) >>> 0) : regs[rn];
    regs[rd] = base !== undefined ? ((base + imm) >>> 0) : undefined;
    return;
  }
  // SUB rd, rn, #imm
  if (((w & 0x0fe00000) >>> 0) === 0x02400000) {
    const imm = decodeImmRot(w & 0xfff);
    const base = rn === 15 ? ((va + 8) >>> 0) : regs[rn];
    regs[rd] = base !== undefined ? ((base - imm) >>> 0) : undefined;
    return;
  }
  // ADD rd, rn, rm (unshifted — handles both `add rd, pc, rm` and `add rd, rn, pc`)
  if (((w & 0x0fe00ff0) >>> 0) === 0x00800000) {
    const lhs = rn === 15 ? ((va + 8) >>> 0) : regs[rn];
    const rhs = rm === 15 ? ((va + 8) >>> 0) : regs[rm];
    regs[rd] = (lhs !== undefined && rhs !== undefined) ? ((lhs + rhs) >>> 0) : undefined;
    return;
  }
  // LDR rd, [pc, #±imm12] (literal pool)
  if (((w & 0x0f7f0000) >>> 0) === 0x051f0000) {
    const u = (w >>> 23) & 1;
    const imm = w & 0xfff;
    const lva = u ? ((va + 8 + imm) >>> 0) : ((va + 8 - imm) >>> 0);
    const val = rdU32(buf, lva, off);
    regs[rd] = val === null ? undefined : val;
    return;
  }
  // LDR rd, [pc, ±rm] (PIC GOT load!)
  if (((w & 0x0f7f0ff0) >>> 0) === 0x071f0000) {
    const u = (w >>> 23) & 1;
    if (regs[rm] !== undefined) {
      const gva = u ? ((va + 8 + regs[rm]) >>> 0) : ((va + 8 - regs[rm]) >>> 0);
      const val = rdU32(buf, gva, off);
      regs[rd] = val === null ? undefined : val;
    } else {
      regs[rd] = undefined;
    }
    return;
  }
  // LDR rd, [rn, ±pc] (commuted PIC load)
  if (((w & 0x0f700fff) >>> 0) === 0x0710000f) {
    const u = (w >>> 23) & 1;
    if (regs[rn] !== undefined) {
      const gva = u ? ((regs[rn] + va + 8) >>> 0) : ((regs[rn] - (va + 8)) >>> 0);
      const val = rdU32(buf, gva, off);
      regs[rd] = val === null ? undefined : val;
    } else {
      regs[rd] = undefined;
    }
    return;
  }
  // ARMv6 SXTH / SXTB / UXTH / UXTB rd, rm{, ror #rot}
  if (((w & 0x0faf03f0) >>> 0) === 0x06af0070) {
    if (regs[rm] !== undefined) {
      const rot = ((w >>> 10) & 3) * 8;
      const v = rot ? (((regs[rm] >>> rot) | (regs[rm] << (32 - rot))) >>> 0) : (regs[rm] >>> 0);
      const isUnsigned = ((w >>> 22) & 1) === 1;
      const isHalf = ((w >>> 20) & 1) === 1;
      if (isUnsigned) {
        regs[rd] = (isHalf ? (v & 0xffff) : (v & 0xff)) >>> 0;
      } else {
        regs[rd] = (isHalf ? ((v << 16) >> 16) : ((v << 24) >> 24)) >>> 0;
      }
    } else {
      regs[rd] = undefined;
    }
    return;
  }
  // STR rd, [sp, #+imm12] (stack spill tracking when opts.stack Map provided)
  if (opts.stack && ((w & 0x0fff0000) >>> 0) === 0x058d0000) {
    const imm = w & 0xfff;
    if (rd < 13 && regs[rd] !== undefined) opts.stack.set(imm, regs[rd]);
    else opts.stack.delete(imm);
    return;
  }
  // LDR rd, [sp, #+imm12] (stack reload tracking when opts.stack Map provided)
  if (opts.stack && ((w & 0x0fff0000) >>> 0) === 0x059d0000) {
    const imm = w & 0xfff;
    if (rd < 13) regs[rd] = opts.stack.has(imm) ? opts.stack.get(imm) : undefined;
    return;
  }
  // All remaining unconditional instructions: conservatively invalidate every written GP register
  // (covers imm & reg-indexed LDR/LDRB, writeback STR/STRB, LDRH/LDRSH/LDRSB/LDRD, LDM/STM,
  // MUL/MLA/UMULL, BFC/BFI/UBFX/SBFX/other media, VMOV rD,sN/MRC/MRRC, MRS, CLZ, ALU, etc.)
  clearArm32WrittenRegs(regs, w);
}

// ---------------------------------------------------------------------------
// 2. Target A — rShell / uShell* Subclass ARM32 Extractor & 2,740-Row Join
// ---------------------------------------------------------------------------

export const FUP_GETTERS = new Map([
  [0x004a2e90, { kind: 'cmn_int', hasSub: false, retType: 's32' }],
  [0x004a2ed0, { kind: 'cmn_float', hasSub: false, retType: 'f32' }],
  [0x004a2f14, { kind: 'cmn_vec', hasSub: false, retType: 'vec3f*' }],
  [0x004a2f5c, { kind: 'eff_param', hasSub: true, retType: 'effRef' }],
  [0x004a2fe4, { kind: 'se_param', hasSub: false, retType: 's32' }],
  [0x004a3060, { kind: 'hit_param', hasSub: false, retType: 's32' }],
  [0x004a30dc, { kind: 'sh_int', hasSub: true, retType: 's32' }],
  [0x004a3164, { kind: 'sh_float', hasSub: true, retType: 'f32' }],
  [0x004a31f0, { kind: 'sh_vec', hasSub: true, retType: 'vec3f*' }],
]);

const SHELL_BEHAVIOR_HELPERS = new Map([
  [0x0048c4f0, 'subshell_spawn'],
  [0x004a1e50, 'vfx_emit'],
  [0x004a1d34, 'vfx_emit'],
  [0x00040978, 'vfx_emit'],
  [0x0043bcc4, 'vfx_stop'],
  [0x0032a400, 'vfx_stop'],
  [0x0043b870, 'se_emit'],
  [0x004a2fe4, 'se_emit'],
  [0x004a3060, 'hitbox_active'],
  [0x004a2a50, 'hitbox_reset'],
  [0x000c1660, 'joint_attach'],
  [0x000c1708, 'joint_attach'],
  [0x013efd70, 'trig_atan2'],
  [0x013efde8, 'trig_sin'],
  [0x013efdf4, 'trig_cos'],
  [0x013efddc, 'math_sqrt'],
  [0x0048cbb8, 'terrain_or_slot_cap'],
  [0x004a1b6c, 'owner_bound'],
  [0x004a1ba4, 'owner_bound'],
  [0x004a2304, 'owner_bound'],
  [0x0043b4bc, 'owner_bound'],
]);

/**
 * Decode a `getDTI()` thunk (`ldr r0, [pc, #4]; ldr r0, [pc, r0]; bx lr` or
 * `ldr r0, [pc, #4]; add r0, pc, r0; bx lr`), returning the DTI address or null.
 */
export function decodeGetDtiThunk(buf, fnVa, off = FLAT_VA_BIAS) {
  if (fnVa < 0x100 || fnVa + 12 >= buf.length - off) return null;
  const w0 = rdU32(buf, fnVa, off);
  const w1 = rdU32(buf, fnVa + 4, off);
  const w2 = rdU32(buf, fnVa + 8, off);
  if (w0 === null || w1 === null || w2 === null) return null;
  if (w2 !== 0xe12fff1e) return null; // bx lr
  if (((w0 & 0x0f7ff000) >>> 0) !== 0x051f0000) return null; // ldr r0, [pc, #±imm]
  const u = (w0 >>> 23) & 1;
  const imm = w0 & 0xfff;
  const lit = rdU32(buf, u ? (fnVa + 8 + imm) : (fnVa + 8 - imm), off);
  if (lit === null) return null;
  if (w1 === 0xe79f0000) {
    // ldr r0, [pc, r0] -> GOT read
    return rdU32(buf, (fnVa + 12 + lit) >>> 0, off);
  }
  if (w1 === 0xe08f0000) {
    // add r0, pc, r0 -> direct PC-relative
    return (fnVa + 12 + lit) >>> 0;
  }
  return null;
}

/**
 * Recover all MtDTI registrations via `bl dtiRegVa` across `.text`.
 * Walks back to the enclosing static-init prologue (up to 32768 B), jumps cleanly over
 * inline literal pools (`b <afterPool>` with no enclosed `bl dtiRegVa`), and tracks stack
 * spills (`[sp, #+imm]`) so callee-saved & spilled parent/DTI pointers survive across
 * multi-class registrations.
 */
export function extractAllDtisFromFlat(
  buf,
  {
    textStart = 0x100,
    textEnd = FLAT_TEXT_END,
    dtiRegVa = DTI_REG_FN_VA,
    off = FLAT_VA_BIAS,
  } = {},
) {
  const maxText = Math.min(textEnd, buf.length - off - 4);
  const dtiMap = new Map();

  // First collect all `bl dtiRegVa` sites grouped by enclosing function prologue
  const byPrologue = new Map();
  for (let va = textStart; va < maxText; va += 4) {
    const w = rdU32(buf, va, off);
    if (w === null || ((w & 0xff000000) >>> 0) !== 0xeb000000) continue;
    if (decodeBranchTarget(w, va) !== dtiRegVa) continue;

    // Walk backward up to 32768 B for the enclosing prologue (stopping on previous return)
    let proVa = Math.max(textStart, va - 128);
    for (let p = va - 4; p >= Math.max(textStart, va - 32768); p -= 4) {
      const pw = rdU32(buf, p, off);
      if (isProloguePushLr(pw)) {
        proVa = p;
        break;
      }
      if (isUncondReturn(pw)) {
        proVa = p + 4;
        break;
      }
    }
    if (!byPrologue.has(proVa)) byPrologue.set(proVa, []);
    byPrologue.get(proVa).push(va);
  }

  for (const [proVa, callVas] of byPrologue.entries()) {
    const callSet = new Set(callVas);
    const maxCall = callVas[callVas.length - 1];
    const regs = new Array(16).fill(undefined);
    const stack = new Map();
    for (let p = proVa; p <= maxCall; p += 4) {
      const w = rdU32(buf, p, off);
      if (w === null) break;
      // Follow unconditional forward branches skipping inline literal pools (only when no `bl dtiRegVa` sits inside)
      if (((w & 0xff000000) >>> 0) === 0xea000000) {
        const tgt = decodeBranchTarget(w, p);
        if (tgt > p && tgt <= maxCall) {
          let hasCallInside = false;
          for (const cv of callVas) {
            if (cv > p && cv < tgt) {
              hasCallInside = true;
              break;
            }
          }
          if (!hasCallInside) {
            p = tgt - 4;
            continue;
          }
        }
      }
      if (callSet.has(p)) {
        const dtiAddr = regs[0];
        const nameAddr = regs[1];
        const parentAddr = regs[2];
        const objSize = regs[3];
        const name = nameAddr !== undefined ? rdCStr(buf, nameAddr, off, 128) : null;
        if (dtiAddr !== undefined && name) {
          dtiMap.set(dtiAddr >>> 0, {
            dtiAddr: dtiAddr >>> 0,
            name,
            parentAddr: parentAddr !== undefined ? (parentAddr >>> 0) : null,
            size: objSize !== undefined ? (objSize >>> 0) : 0,
            regVa: p,
          });
        }
      }
      stepArm32Reg(regs, w, p, buf, off, { keepR0OnBlTarget: dtiRegVa, stack });
    }
  }

  return dtiMap;
}

/**
 * Scan `.rodata`/`.data` for all C++ vtables whose `vt[5]` (`getDTI()`) resolves to a DTI
 * address in `targetDtiSet` (or if `targetDtiSet` is null, all vtables with valid `getDTI`).
 */
export function scanVtablesByGetDti(
  buf,
  targetDtiSet,
  {
    dataStart = FLAT_TEXT_END,
    textEnd = FLAT_TEXT_END,
    off = FLAT_VA_BIAS,
  } = {},
) {
  const vtByDti = new Map();
  const maxVa = buf.length - off - 28;
  const cache = new Map();

  for (let va = (dataStart & ~3); va < maxVa; va += 4) {
    const fn5 = rdU32(buf, va + 20, off);
    if (fn5 === null || fn5 < 0x100 || fn5 >= textEnd || (fn5 & 3) !== 0) continue;

    // Quick prefilter: check `vt[0]` and `vt[1]` are valid code pointers (destructors)
    const fn0 = rdU32(buf, va, off);
    const fn1 = rdU32(buf, va + 4, off);
    if (fn0 === null || fn1 === null || fn0 < 0x100 || fn0 >= textEnd || fn1 < 0x100 || fn1 >= textEnd) continue;
    if ((fn0 & 3) !== 0 || (fn1 & 3) !== 0) continue;

    let dti = cache.get(fn5);
    if (dti === undefined) {
      dti = decodeGetDtiThunk(buf, fn5, off);
      cache.set(fn5, dti);
    }
    if (dti === null) continue;
    if (targetDtiSet && !targetDtiSet.has(dti)) continue;

    // Measure vtable length (consecutive code pointers or pure-virtual 0x00000000 before next RTTI/zero run)
    let vtLen = 6;
    const slots = [];
    for (let s = 0; s < 140; s++) {
      const ptr = rdU32(buf, va + s * 4, off);
      if (ptr === null) break;
      const isCode = ptr >= 0x100 && ptr < textEnd && (ptr & 3) === 0;
      const isPure = ptr === 0 && s >= 6;
      if (!isCode && !isPure) break;
      // Stop on trailing zero run (3+ zeros) or next vtable's `0, 0, codePtr` header
      if (ptr === 0 && s > 20) {
        const p1 = rdU32(buf, va + (s + 1) * 4, off);
        const p2 = rdU32(buf, va + (s + 2) * 4, off);
        if (p1 === 0 && (p2 === 0 || (p2 !== null && p2 >= 0x100 && p2 < textEnd && (p2 & 3) === 0))) break;
      }
      slots.push(ptr);
      vtLen = s + 1;
    }
    while (slots.length > 6 && slots[slots.length - 1] === 0) {
      slots.pop();
    }
    vtLen = slots.length;

    // Prefer the longest vtable if multiple candidates share `getDTI`
    const prev = vtByDti.get(dti);
    if (!prev || vtLen > prev.vtLen) {
      vtByDti.set(dti, { vtVa: va, vtLen, getDtiVa: fn5, slots });
    }
  }
  return vtByDti;
}

/**
 * Infer direct base class (`uShellEmBaseNN` / `uShellEnemy` / `uShell`) for a `uShell`
 * subclass whose DTI `parentAddr` was not captured by the static-init lookback.
 * Uses the exact C++ single-inheritance vtable invariant: a derived class copies its
 * direct parent's vtable slots (`s >= 6`) verbatim and overwrites only its own overrides.
 * Only compares against canonical base classes (`uShellEmBase00..61`, `uShellEnemy`, `uShell`),
 * never concrete sibling classes.
 */
function inferBaseParentFromVtable(addr, vt, dtiMap, vtByDti, baseCandidates) {
  if (!vt || vt.vtLen < 70) return null;
  let bestAddr = null;
  let bestScore = -1;
  let bestLen = -1;
  for (const bAddr of baseCandidates) {
    if (bAddr === addr) continue;
    const bVt = vtByDti.get(bAddr);
    if (!bVt || bVt.vtLen > vt.vtLen) continue;
    let matches = 0;
    for (let s = 6; s < bVt.vtLen; s++) {
      if (vt.slots[s] && vt.slots[s] === bVt.slots[s]) matches++;
    }
    // Bonus for matching key polymorphic shell dispatch slots `vt[9]`, `vt[79]`, `vt[82]`
    let keyBonus = 0;
    if (bVt.slots[9] && vt.slots[9] === bVt.slots[9]) keyBonus += 2;
    if (bVt.slots[79] && vt.slots[79] === bVt.slots[79]) keyBonus += 2;
    if (bVt.slots[82] && vt.slots[82] === bVt.slots[82]) keyBonus += 2;
    const score = matches * 4 + keyBonus;
    if (score > bestScore || (score === bestScore && bVt.vtLen > bestLen)) {
      bestScore = score;
      bestLen = bVt.vtLen;
      bestAddr = bAddr;
    }
  }
  return bestScore >= 200 ? bestAddr : null;
}

/**
 * Recover any DTI present in `sShell` table (`0x01763448`) that was not registered by
 * standard `bl 0x7aedcc` lookback — using its vtable's `vt[5]` (`getDTI()`) + adjacent
 * static-initializer string + base-class vtable inheritance invariant.
 */
function recoverMissedDtiFromVtable(buf, dtiAddr, vtInfo, dtiMap, vtByDti, baseCandidates, off = FLAT_VA_BIAS) {
  if (!vtInfo) return null;
  let name = null;
  let parentAddr = null;
  let regVa = vtInfo.getDtiVa;

  // Scan the static-initializer immediately following `getDTI()` (up to 384 B)
  const scanStart = vtInfo.getDtiVa + 12;
  const scanEnd = Math.min(scanStart + 384, buf.length - off - 4);
  const regs = new Array(16).fill(undefined);
  for (let p = scanStart; p < scanEnd; p += 4) {
    const w = rdU32(buf, p, off);
    if (w === null) break;
    stepArm32Reg(regs, w, p, buf, off, { keepR0OnBlTarget: DTI_REG_FN_VA });
    for (let r = 0; r < 12; r++) {
      const v = regs[r];
      if (v === undefined) continue;
      if (!name && v >= FLAT_TEXT_END && v < buf.length - off) {
        const s = rdCStr(buf, v, off, 64);
        if (s && /^uShell[A-Za-z0-9_]+$/.test(s)) {
          name = s;
          regVa = p;
        }
      }
      if (!parentAddr && dtiMap.has(v) && v !== dtiAddr) {
        const pn = dtiMap.get(v).name;
        if (pn && /^uShellEmBase\d+$/.test(pn)) parentAddr = v;
      }
    }
    if (p > scanStart + 24 && isUncondReturn(w)) break;
  }

  // Exact base-class vtable overlap (identifies `uShellEmBaseNN` before falling back to `uShellEnemy`)
  if (!parentAddr) {
    parentAddr = inferBaseParentFromVtable(dtiAddr, vtInfo, dtiMap, vtByDti, baseCandidates);
  }

  // Recover object size from `vt[0]`/`vt[1]` dealloc/alloc or inherit parent size
  let size = parentAddr && dtiMap.has(parentAddr) ? dtiMap.get(parentAddr).size : 0;
  // Also scan factory function if `vt[1]` tail-branches to a dealloc thunk preceded by alloc
  const dtor1 = vtInfo.slots[1];
  if (dtor1) {
    const dEnd = findArm32FnEnd(buf, dtor1, 48, off);
    for (let p = dtor1; p < dEnd; p += 4) {
      const w = rdU32(buf, p, off);
      if (w !== null && ((w & 0xff000000) >>> 0) === 0xea000000) {
        const freeThunk = decodeBranchTarget(w, p);
        // Factory allocator sits immediately before freeThunk (~56 B before)
        for (let q = Math.max(0x100, freeThunk - 64); q < freeThunk; q += 4) {
          const qw = rdU32(buf, q, off);
          if (qw === null) continue;
          if (((qw & 0x0ff0f000) >>> 0) === 0x03001000) { // movw r1, #size
            const sz = (((qw >>> 4) & 0xf000) | (qw & 0xfff)) >>> 0;
            if (sz >= 0x1500 && sz <= 0x2000) size = sz;
          } else if (((qw & 0x0feff000) >>> 0) === 0x03a01000) { // mov r1, #size
            const sz = decodeImmRot(qw & 0xfff);
            if (sz >= 0x1500 && sz <= 0x2000) size = sz;
          }
        }
      }
    }
  }

  return {
    dtiAddr: dtiAddr >>> 0,
    name: name || `uShellDti_${fmtHex(dtiAddr)}`,
    parentAddr,
    size,
    regVa,
    recoveredViaFallback: true,
  };
}

const SHELL_GET_ID_HELPER_VA = 0x004a1b38;

/**
 * Analyze a single ARM32 shell method (e.g. `vt[83]` `setupParam` or `uShellEmBaseNN`
 * `vt[79]`/`vt[9]`/`vt[82]`) within strict CFG function bounds.
 * Extracts:
 *   - All FUP getter calls (`kind`, `idx`, `subIdx`, `dstOffset`, `vecComp`, `callVa`, `inLoop`)
 *   - All member offsets in `+0x1580..+0x17ff` accessed on `this` (`ldr/ldrb/str/strb` + VFP)
 *   - All known shell behavior helper calls & VFP gravity/velocity signals
 *   - Local sub-call (`bl`) and tail-call (`b`) variant-setup targets for bounded recursion
 */
/**
 * Collect exact non-code words (contiguous switch-table entries + PC-relative literal pool words)
 * and switch-table target maps inside a single shell method `[fnVa, fnEnd)`.
 * Supports both positive and negative signed 32-bit offsets and stops strictly at the first
 * non-offset word or `minPositiveTarget` so `default:` code blocks right after a table are never skipped.
 */
function collectShellMethodNonCodeAndSwitches(buf, fnVa, fnEnd, maxBytes, off = FLAT_VA_BIAS) {
  const nonCode = new Set();
  const switchTargets = new Map(); // dispatchVa -> targetVa[]
  for (let va = fnVa; va < fnEnd; va += 4) {
    if (nonCode.has(va)) continue;
    const w = rdU32(buf, va, off);
    if (w === null) break;
    const cond = (w >>> 28) & 0xf;
    if (cond === 0xf) continue;

    // PC-relative switch table `add pc, rX, rY`
    if (cond === 0xe && ((w & 0x0ff0f000) >>> 0) === 0x0080f000) {
      const jtBase = va + 4;
      let minPosTarget = fnEnd;
      const targets = [];
      for (let k = 0; k < 128; k++) {
        const entryVa = jtBase + k * 4;
        if (entryVa >= minPosTarget || entryVa >= fnEnd) break;
        const rel = rdS32(buf, entryVa, off);
        if (rel === null || rel === 0 || (rel & 3) !== 0 || Math.abs(rel) >= maxBytes) break;
        const tgt = (jtBase + rel) >>> 0;
        if (tgt < fnVa || tgt >= fnEnd) break;
        nonCode.add(entryVa);
        targets.push(tgt);
        if (tgt > jtBase && tgt < minPosTarget) minPosTarget = tgt;
      }
      if (targets.length > 0) switchTargets.set(va, targets);
      continue;
    }

    // `ldr rD, [pc, #±imm12]` literal pool word
    if (((w & 0x0f7f0000) >>> 0) === 0x051f0000) {
      const u = (w >>> 23) & 1;
      const imm = w & 0xfff;
      const lva = u ? ((va + 8 + imm) >>> 0) : ((va + 8 - imm) >>> 0);
      if (lva >= fnVa && lva < fnEnd) nonCode.add(lva);
      continue;
    }

    // `vldr sD/dD, [pc, #±imm8*4]` literal pool word(s)
    if (((w & 0x0f3f0e00) >>> 0) === 0x0d1f0a00) {
      const u = (w >>> 23) & 1;
      const imm = (w & 0xff) * 4;
      const lva = u ? ((va + 8 + imm) >>> 0) : ((va + 8 - imm) >>> 0);
      if (lva >= fnVa && lva < fnEnd) nonCode.add(lva);
      if (((w >>> 8) & 1) === 1 && lva + 4 >= fnVa && lva + 4 < fnEnd) nonCode.add(lva + 4);
    }
  }
  return { nonCode, switchTargets };
}

export function analyzeShellMethod(buf, fnVa, off = FLAT_VA_BIAS, maxBytes = 4096) {
  if (!fnVa || fnVa < 0x100 || fnVa >= buf.length - off) {
    return {
      fnEnd: fnVa,
      fupCalls: [],
      memberLoads: new Set(),
      memberStores: new Set(),
      behaviors: new Map(),
      subcallTargets: [],
    };
  }
  const fnEnd = findArm32FnEnd(buf, fnVa, maxBytes, off);
  const { nonCode: nonCodeVas, switchTargets } = collectShellMethodNonCodeAndSwitches(buf, fnVa, fnEnd, maxBytes, off);

  // Pre-scan intra-function backward branches (loops) to invalidate loop-modified registers at loop headers
  const backLoops = [];
  for (let p = fnVa; p < fnEnd; p += 4) {
    if (nonCodeVas.has(p)) continue;
    const w = rdU32(buf, p, off);
    if (w === null) break;
    const cond = (w >>> 28) & 0xf;
    if (cond !== 0xf && ((w & 0x0f000000) >>> 0) === 0x0a000000) {
      const tgt = decodeBranchTarget(w, p);
      if (tgt >= fnVa && tgt < p && !nonCodeVas.has(tgt)) {
        backLoops.push({ start: tgt, end: p });
      }
    }
  }
  const loopHeaderClearRegs = new Map();
  for (const lp of backLoops) {
    let modSet = loopHeaderClearRegs.get(lp.start);
    if (!modSet) {
      modSet = new Set();
      loopHeaderClearRegs.set(lp.start, modSet);
    }
    for (let q = lp.start; q <= lp.end; q += 4) {
      if (nonCodeVas.has(q)) continue;
      collectArm32WrittenRegs(rdU32(buf, q, off), modSet);
    }
  }

  // Detect which callee-saved register holds `this` (usually r4 via `mov r4, r0`)
  let thisReg = 0;
  for (let p = fnVa; p < Math.min(fnVa + 48, fnEnd); p += 4) {
    if (nonCodeVas.has(p)) continue;
    const w = rdU32(buf, p, off);
    if (w !== null && ((w & 0x0fef0fff) >>> 0) === 0x01a00000) {
      const rd = (w >>> 12) & 0xf;
      if (rd >= 4 && rd <= 11) {
        thisReg = rd;
        break;
      }
    }
  }

  let regs = new Array(16).fill(undefined);
  let fallthroughAlive = true;
  const incomingStates = new Map(); // forward branch / switch-table targetVa -> joined reg array
  const mergeIncomingState = (curVa, tgt, state) => {
    if (tgt <= curVa || tgt >= fnEnd || nonCodeVas.has(tgt)) return;
    const prev = incomingStates.get(tgt);
    if (!prev) {
      incomingStates.set(tgt, state.slice());
    } else {
      for (let r = 0; r < 16; r++) {
        if (prev[r] !== state[r]) prev[r] = undefined;
      }
    }
  };

  const fupCalls = [];
  const memberLoads = new Set();
  const memberStores = new Set();
  const behaviors = new Map();
  const subcallTargets = [];
  const subcallSeen = new Set();

  const addBehavior = (tag, va) => {
    if (!behaviors.has(tag)) behaviors.set(tag, []);
    const arr = behaviors.get(tag);
    if (arr.length < 3) arr.push(va);
  };

  for (let p = fnVa; p < fnEnd; p += 4) {
    if (nonCodeVas.has(p)) continue;
    const w = rdU32(buf, p, off);
    if (w === null) break;

    // Forward-edge CFG merge & dead fall-through protection across unconditional exits/branches
    const incoming = incomingStates.get(p);
    if (!fallthroughAlive) {
      if (incoming) {
        regs = incoming.slice();
        fallthroughAlive = true;
      } else {
        regs = new Array(16).fill(undefined);
      }
    } else if (incoming) {
      for (let r = 0; r < 16; r++) {
        if (regs[r] !== incoming[r]) regs[r] = undefined;
      }
    }

    // Loop-header phi widening: clear all registers modified anywhere in the loop body
    const clearRegs = loopHeaderClearRegs.get(p);
    if (clearRegs) {
      for (const r of clearRegs) regs[r] = undefined;
    }

    const cond = (w >>> 28) & 0xf;
    // Track `this + regOff` accesses for offsets `0x1580..0x17ff` (covers ldr/ldrb & str/strb with U=1)
    const rn = (w >>> 16) & 0xf;
    const rm = w & 0xf;
    if (cond !== 0xf && rn === thisReg) {
      if (((w & 0x0e900ff0) >>> 0) === 0x06900000 && regs[rm] !== undefined) {
        const mOff = regs[rm];
        if (mOff >= 0x1580 && mOff <= 0x17ff) memberLoads.add(mOff);
      } else if (((w & 0x0e900ff0) >>> 0) === 0x06800000 && regs[rm] !== undefined) {
        const mOff = regs[rm];
        if (mOff >= 0x1580 && mOff <= 0x17ff) memberStores.add(mOff);
      }
    }

    // Track `add rD, rThis, rM` followed by `vldr`/`vstr` (float member accesses on `this`)
    if (cond !== 0xf && ((w & 0x0fe00ff0) >>> 0) === 0x00800000) {
      let candOff = null;
      if (rn === thisReg && regs[rm] !== undefined) candOff = regs[rm];
      else if (rm === thisReg && regs[rn] !== undefined) candOff = regs[rn];
      if (candOff !== null && candOff >= 0x1580 && candOff <= 0x17ff) {
        const rd = (w >>> 12) & 0xf;
        for (let q = p + 4; q < Math.min(p + 20, fnEnd); q += 4) {
          const qw = rdU32(buf, q, off);
          if (qw === null) break;
          // VFP `vldr` (0x0d100a00) / `vstr` (0x0d000a00) with base === rd
          if (((qw & 0x0f300f00) >>> 0) === 0x0d100a00 && ((qw >>> 16) & 0xf) === rd) {
            memberLoads.add(candOff);
            break;
          }
          if (((qw & 0x0f300f00) >>> 0) === 0x0d000a00 && ((qw >>> 16) & 0xf) === rd) {
            memberStores.add(candOff);
            break;
          }
        }
      }
    }

    // Detect VFP velocity/position integration on `this+0x44` (Y coordinate)
    if (cond !== 0xf && rn === thisReg && ((w & 0x0f300f00) >>> 0) === 0x0d000a00) {
      const vOff = (w & 0xff) * 4;
      if (vOff === 0x44) addBehavior('pos_y_update', p);
    }

    // Unconditional tail-call `b target` outside `[fnVa, fnEnd)` to nearby variant setup function
    if (cond === 0xe && ((w & 0x0f000000) >>> 0) === 0x0a000000) {
      const tgt = decodeBranchTarget(w, p);
      if (
        (tgt < fnVa || tgt >= fnEnd)
        && tgt >= 0x100
        && tgt < buf.length - off - 4
        && Math.abs(tgt - fnVa) < 0x10000
        && !FUP_GETTERS.has(tgt)
        && !SHELL_BEHAVIOR_HELPERS.has(tgt)
        && tgt !== SHELL_GET_ID_HELPER_VA
        && !subcallSeen.has(tgt)
      ) {
        subcallSeen.add(tgt);
        subcallTargets.push({ kind: 'b_tail', callVa: p, targetVa: tgt });
      }
    }

    // Direct BL calls
    if (cond !== 0xf && ((w & 0x0f000000) >>> 0) === 0x0b000000) {
      const tgt = decodeBranchTarget(w, p);
      if (SHELL_BEHAVIOR_HELPERS.has(tgt)) {
        addBehavior(SHELL_BEHAVIOR_HELPERS.get(tgt), p);
      }

      const getter = FUP_GETTERS.get(tgt);
      if (getter) {
        const idx = regs[1] !== undefined ? (regs[1] | 0) : null;
        const subIdx = getter.hasSub ? (regs[2] !== undefined ? (regs[2] | 0) : null) : null;
        const inLoop = backLoops.some((lp) => p >= lp.start && p <= lp.end);
        const isFloatGetter = getter.retType === 'f32';

        // Look ahead up to 14 instructions (stopping at next BL or return) to locate destination `this + off`
        let dstOff = null;
        let vecComp = '';
        let flagBit = null;
        let isCvtFloat = false;
        let sawVmovFromS = false;
        const postRegs = regs.slice();
        postRegs[0] = undefined;
        postRegs[1] = postRegs[2] = postRegs[3] = postRegs[12] = undefined;
        const thisAddrRegs = new Map(); // reg -> memberOffset (`add rX, rThis, rOff` or writeback `[rThis, +rOff]!`)

        for (let q = p + 4; q < Math.min(p + 56, fnEnd); q += 4) {
          if (nonCodeVas.has(q)) break;
          const qw = rdU32(buf, q, off);
          if (qw === null || isUncondTermInsn(qw)) break;
          const qcond = (qw >>> 28) & 0xf;
          if (qcond === 0xf) continue;
          if (((qw & 0x0f000000) >>> 0) === 0x0b000000) break;

          const qrd = (qw >>> 12) & 0xf;
          const qrn = (qw >>> 16) & 0xf;
          const qrm = qw & 0xf;

          // Vector component dereference `ldr r0, [r0, #0/#4/#8]` or `vldr sX, [r0, #0/#4/#8]`
          if (getter.retType === 'vec3f*' && vecComp === '') {
            if (((qw & 0x0f7f0000) >>> 0) === 0x05100000 && qrn === 0) {
              const imm = qw & 0xfff;
              if (imm === 0) vecComp = '.x';
              else if (imm === 4) vecComp = '.y';
              else if (imm === 8) vecComp = '.z';
            } else if (((qw & 0x0f3f0f00) >>> 0) === 0x0d100a00 && qrn === 0) {
              const imm = (qw & 0xff) * 4;
              if (imm === 0) vecComp = '.x';
              else if (imm === 4) vecComp = '.y';
              else if (imm === 8) vecComp = '.z';
            }
          }

          // `vcvt.f32.s32` detection
          if (((qw & 0x0fbf0f50) >>> 0) === 0x0eb80a40) {
            isCvtFloat = true;
          }
          // `vmov rD, sN` (transferring float return `s0` into GP register before integer `str`)
          if (((qw & 0x0ff00f10) >>> 0) === 0x0e100a10) {
            sawVmovFromS = true;
          }

          // `orr rX, rX, #imm` (flag bitmask set)
          if (((qw & 0x0fe00000) >>> 0) === 0x03800000 && flagBit === null) {
            const bit = decodeImmRot(qw & 0xfff);
            if (bit > 0 && bit <= 0x10000) flagBit = bit;
          }

          // `add qrd, qrn, qrm` tracking `this + offset`
          if (((qw & 0x0fe00ff0) >>> 0) === 0x00800000) {
            if ((qrn === thisReg || thisAddrRegs.has(qrn)) && postRegs[qrm] !== undefined) {
              const baseOff = thisAddrRegs.has(qrn) ? thisAddrRegs.get(qrn) : 0;
              thisAddrRegs.set(qrd, baseOff + postRegs[qrm]);
            } else if ((qrm === thisReg || thisAddrRegs.has(qrm)) && postRegs[qrn] !== undefined) {
              const baseOff = thisAddrRegs.has(qrm) ? thisAddrRegs.get(qrm) : 0;
              thisAddrRegs.set(qrd, baseOff + postRegs[qrn]);
            }
          }
          // `add qrd, qrn, #imm` tracking `this + offset`
          if (((qw & 0x0fe00000) >>> 0) === 0x02800000 && (qrn === thisReg || thisAddrRegs.has(qrn))) {
            const baseOff = thisAddrRegs.has(qrn) ? thisAddrRegs.get(qrn) : 0;
            thisAddrRegs.set(qrd, baseOff + decodeImmRot(qw & 0xfff));
          }

          // Pre-indexed register store `str/strb rX, [rThis, +rM]!` updates base pointer even when skipping integer store for float getters!
          if (((qw & 0x0e900ff0) >>> 0) === 0x06800000 && (qrn === thisReg || thisAddrRegs.has(qrn)) && postRegs[qrm] !== undefined) {
            const baseOff = thisAddrRegs.has(qrn) ? thisAddrRegs.get(qrn) : 0;
            const effOff = baseOff + postRegs[qrm];
            const pBit = (qw >>> 24) & 1;
            const wBit = (qw >>> 21) & 1;
            if (pBit === 1 && wBit === 1) {
              thisAddrRegs.set(qrn, effOff);
            }
            if (!isFloatGetter || sawVmovFromS) {
              dstOff = effOff;
              break;
            }
          }
          // `strh rX, [rThis, +rM]`
          if (((qw & 0x0ed00ff0) >>> 0) === 0x008000b0 && (qrn === thisReg || thisAddrRegs.has(qrn)) && postRegs[qrm] !== undefined) {
            if (!isFloatGetter || sawVmovFromS) {
              const baseOff = thisAddrRegs.has(qrn) ? thisAddrRegs.get(qrn) : 0;
              dstOff = baseOff + postRegs[qrm];
              break;
            }
          }
          // `str / strb rX, [rThis, #+imm12]`
          if (((qw & 0x0e900000) >>> 0) === 0x04800000 && (qrn === thisReg || thisAddrRegs.has(qrn))) {
            const imm = qw & 0xfff;
            const baseOff = thisAddrRegs.has(qrn) ? thisAddrRegs.get(qrn) : 0;
            const effOff = baseOff + imm;
            const pBit = (qw >>> 24) & 1;
            const wBit = (qw >>> 21) & 1;
            if (pBit === 1 && wBit === 1) {
              thisAddrRegs.set(qrn, effOff);
            }
            if ((!isFloatGetter || sawVmovFromS) && (thisAddrRegs.has(qrn) || imm >= 0x40)) {
              dstOff = effOff;
              break;
            }
          }
          // `vstr sX, [rAddr, #±imm]`
          if (((qw & 0x0f300e00) >>> 0) === 0x0d000a00) {
            const vU = (qw >>> 23) & 1;
            const vImm = (qw & 0xff) * 4;
            const delta = vU ? vImm : -vImm;
            if (thisAddrRegs.has(qrn)) {
              dstOff = thisAddrRegs.get(qrn) + delta;
              break;
            }
            if (qrn === thisReg && delta >= 0x40) {
              dstOff = delta;
              break;
            }
          }

          // Pre-indexed load `ldr rX, [rY, +rOff]!` followed by `orr; str [rY, #0]`
          if (((qw & 0x0eb00ff0) >>> 0) === 0x07b00000 && postRegs[qrm] !== undefined) {
            const baseOff = thisAddrRegs.has(qrn) ? thisAddrRegs.get(qrn) : 0;
            const cand = baseOff + postRegs[qrm];
            if (cand >= 0x1580 && cand <= 0x17ff) {
              thisAddrRegs.set(qrn, cand);
            }
          }
          if ((!isFloatGetter || sawVmovFromS) && ((qw & 0x0e500fff) >>> 0) === 0x05800000 && thisAddrRegs.has(qrn)) {
            dstOff = thisAddrRegs.get(qrn);
            break;
          }

          stepArm32Reg(postRegs, qw, q, buf, off);
        }

        fupCalls.push({
          kind: getter.kind,
          idx,
          subIdx,
          dstOff,
          vecComp,
          flagBit,
          isCvtFloat,
          inLoop,
          callVa: p,
        });
      } else if (
        tgt >= 0x100
        && tgt < buf.length - off - 4
        && Math.abs(tgt - fnVa) < 0x10000
        && !SHELL_BEHAVIOR_HELPERS.has(tgt)
        && tgt !== SHELL_GET_ID_HELPER_VA
        && !subcallSeen.has(tgt)
      ) {
        subcallSeen.add(tgt);
        subcallTargets.push({ kind: 'bl', callVa: p, targetVa: tgt });
      }
    }

    // Propagate forward branch / switch-table state and clear dead fall-through after unconditional exits
    if (cond !== 0xf && ((w & 0x0f000000) >>> 0) === 0x0a000000) {
      const tgt = decodeBranchTarget(w, p);
      if (tgt > p && tgt < fnEnd) mergeIncomingState(p, tgt, regs);
      if (cond === 0xe) {
        fallthroughAlive = false;
        regs.fill(undefined);
      }
      continue;
    }
    if (cond === 0xe && ((w & 0x0ff0f000) >>> 0) === 0x0080f000) {
      const targets = switchTargets.get(p);
      if (targets) {
        for (const tgt of targets) mergeIncomingState(p, tgt, regs);
      }
      fallthroughAlive = false;
      regs.fill(undefined);
      continue;
    }
    if (isUncondTermInsn(w)) {
      fallthroughAlive = false;
      regs.fill(undefined);
      continue;
    }

    stepArm32Reg(regs, w, p, buf, off);
  }

  return { fnEnd, fupCalls, memberLoads, memberStores, behaviors, subcallTargets };
}

/**
 * Bounded recursive wrapper over `analyzeShellMethod` that follows same-species variant
 * setup sub-calls (`bl`) and tail-calls (`b`) up to `maxDepth`, merging callees that
 * contain FUP bindings (directly or transitively) without double-counting visited functions.
 */
export function analyzeShellMethodRecursive(
  buf,
  fnVa,
  off = FLAT_VA_BIAS,
  { maxBytes = 4096, maxDepth = 3, seenFnVas = new Set() } = {},
) {
  const root = analyzeShellMethod(buf, fnVa, off, maxBytes);
  seenFnVas.add(fnVa);
  const fupCalls = [...root.fupCalls];
  const memberLoads = new Set(root.memberLoads);
  const memberStores = new Set(root.memberStores);
  const behaviors = new Map();
  for (const [tag, vas] of root.behaviors.entries()) behaviors.set(tag, [...vas]);
  const expandedCallees = [];

  const expand = (targets, depth) => {
    if (depth > maxDepth) return;
    for (const st of targets) {
      if (seenFnVas.has(st.targetVa)) continue;
      // Probe callee with a fresh local visited set first so non-FUP helpers never pollute `seenFnVas` or behaviors
      const probeSeen = new Set(seenFnVas);
      const subRes = collectFupSubtree(buf, st.targetVa, off, maxBytes, depth, maxDepth, probeSeen);
      if (subRes.fupCalls.length > 0) {
        for (const v of subRes.visited) seenFnVas.add(v);
        fupCalls.push(...subRes.fupCalls);
        for (const mo of subRes.memberLoads) memberLoads.add(mo);
        for (const mo of subRes.memberStores) memberStores.add(mo);
        for (const [tag, vas] of subRes.behaviors.entries()) {
          if (!behaviors.has(tag)) behaviors.set(tag, []);
          for (const v of vas) {
            if (behaviors.get(tag).length < 3) behaviors.get(tag).push(v);
          }
        }
        expandedCallees.push(...subRes.callees);
      }
    }
  };

  expand(root.subcallTargets, 1);
  return { fnEnd: root.fnEnd, fupCalls, memberLoads, memberStores, behaviors, expandedCallees };
}

function collectFupSubtree(buf, fnVa, off, maxBytes, depth, maxDepth, visited) {
  visited.add(fnVa);
  const cur = analyzeShellMethod(buf, fnVa, off, maxBytes);
  const fupCalls = [...cur.fupCalls];
  const memberLoads = new Set(cur.memberLoads);
  const memberStores = new Set(cur.memberStores);
  const behaviors = new Map();
  for (const [tag, vas] of cur.behaviors.entries()) behaviors.set(tag, [...vas]);
  const callees = cur.fupCalls.length > 0 ? [fnVa] : [];

  if (depth < maxDepth) {
    for (const st of cur.subcallTargets) {
      if (visited.has(st.targetVa)) continue;
      const child = collectFupSubtree(buf, st.targetVa, off, maxBytes, depth + 1, maxDepth, visited);
      if (child.fupCalls.length > 0) {
        fupCalls.push(...child.fupCalls);
        for (const mo of child.memberLoads) memberLoads.add(mo);
        for (const mo of child.memberStores) memberStores.add(mo);
        for (const [tag, vas] of child.behaviors.entries()) {
          if (!behaviors.has(tag)) behaviors.set(tag, []);
          for (const v of vas) {
            if (behaviors.get(tag).length < 3) behaviors.get(tag).push(v);
          }
        }
        callees.push(...child.callees);
      }
    }
  }
  return { fupCalls, memberLoads, memberStores, behaviors, callees, visited };
}

export function extractRShellSubclasses(flatBuf, prevShellRows, off = FLAT_VA_BIAS) {
  // 1. Recover all DTIs from `bl 0x7aedcc`
  const dtiMap = extractAllDtisFromFlat(flatBuf, { off });

  // 2. Scan `sShell` table (412 entries @ 0x01763448) to ensure 100% DTI coverage
  const sShellEntries = [];
  const sShellDtis = new Set();
  for (let i = 0; i < SSHELL_TABLE_COUNT; i++) {
    const va = SSHELL_TABLE_VA + i * 12;
    const w0 = rdU32(flatBuf, va, off);
    const w1 = rdU32(flatBuf, va + 4, off);
    const w2 = rdU32(flatBuf, va + 8, off);
    if (w0 === null || w1 === null || w2 === null) continue;
    if (w0 !== 0) sShellDtis.add(w0);
    const resEntryVa = RES_HASH_TABLE_VA + w2 * 8;
    const resHash = w2 ? rdU32(flatBuf, resEntryVa, off) : null;
    const resType = w2 ? rdU32(flatBuf, resEntryVa + 4, off) : null;
    sShellEntries.push({
      sShellId: i,
      shellDti: w0,
      setupDti: w1,
      resId: w2,
      resHash,
      resType,
    });
  }

  // Collect target DTI set = all `uShell*` DTIs + any missed `sShell` DTIs
  const targetDtis = new Set();
  for (const [addr, info] of dtiMap.entries()) {
    if (/^uShell/.test(info.name)) targetDtis.add(addr);
  }
  for (const addr of sShellDtis) targetDtis.add(addr);

  // 3. Scan `.rodata/.data` for ALL `uShell*` + `sShell` vtables
  const vtByDti = scanVtablesByGetDti(flatBuf, targetDtis, { off });

  // Collect canonical base candidates (`uShellEmBase00..61`, `uShellEnemy`, `uShell`) ONLY — never concrete siblings!
  const baseCandidates = [];
  for (const addr of targetDtis) {
    const info = dtiMap.get(addr);
    if (!info || !vtByDti.has(addr)) continue;
    if (/^uShellEmBase\d+$/.test(info.name) || info.name === 'uShellEnemy' || info.name === 'uShell') {
      baseCandidates.push(addr);
    }
  }

  // 4. Recover any missed `sShell` DTIs (`0x18935e8` & `0x18947c8`) via vtable + base-overlap fallback
  for (const addr of sShellDtis) {
    if (!dtiMap.has(addr)) {
      const rec = recoverMissedDtiFromVtable(flatBuf, addr, vtByDti.get(addr), dtiMap, vtByDti, baseCandidates, off);
      if (rec) dtiMap.set(addr, rec);
    }
  }

  // 5. Complete missing parent pointers for `uShell*` runtime classes strictly via canonical base vtable overlap
  for (const addr of targetDtis) {
    const info = dtiMap.get(addr);
    const vt = vtByDti.get(addr);
    if (!info || info.parentAddr) continue;
    if (info.name === 'uShell' || info.name.includes('::')) continue;
    if (vt) {
      const inferred = inferBaseParentFromVtable(addr, vt, dtiMap, vtByDti, baseCandidates);
      if (inferred) info.parentAddr = inferred;
    }
  }

  // Build `sShellId` reverse index and `prevShellRows` stats by DTI (using `s_shell_id`!)
  const sShellById = new Map();
  const sShellIdsByDti = new Map();
  for (const e of sShellEntries) {
    sShellById.set(e.sShellId, e);
    if (e.shellDti) {
      if (!sShellIdsByDti.has(e.shellDti)) sShellIdsByDti.set(e.shellDti, []);
      sShellIdsByDti.get(e.shellDti).push(e.sShellId);
    }
  }

  // Group all 2,740 retail rows from `gu-shell-ballistics-all.tsv` by recovered DTI
  const retailByDti = new Map();
  let totalJoinedRows = 0;
  let unmappedRows = 0;
  for (const row of prevShellRows) {
    const sid = Number(row.s_shell_id);
    const se = Number.isFinite(sid) ? sShellById.get(sid) : null;
    let dti = se && se.shellDti ? se.shellDti : null;
    if (!dti && row.shell_class && row.shell_class !== '-') {
      for (const [addr, info] of dtiMap.entries()) {
        if (info.name === row.shell_class) {
          dti = addr;
          break;
        }
      }
    }
    if (!dti) {
      unmappedRows++;
      continue;
    }
    totalJoinedRows++;
    if (!retailByDti.has(dti)) {
      retailByDti.set(dti, {
        count: 0,
        wasDash: 0,
        track6Grades: { '[C]': 0, '[B]': 0, '[U]': 0 },
        monsters: new Set(),
        maxInts: 0,
        maxFloats: 0,
        maxVecs: 0,
        hasCmn: 0,
        nonEmptyParamsCount: 0,
      });
    }
    const agg = retailByDti.get(dti);
    agg.count++;
    if (row.shell_class === '-') agg.wasDash++;
    const g = row.sh_schema_grade || '[U]';
    agg.track6Grades[g] = (agg.track6Grades[g] || 0) + 1;
    if (row.monster) agg.monsters.add(row.monster);
    if (row.cmn_fup_raw && row.cmn_fup_raw !== '-') agg.hasCmn++;
    const countFields = (raw) => (!raw || raw === '-' ? 0 : raw.split(',').length);
    const nInts = countFields(row.sh_ints_raw);
    const nFloats = countFields(row.sh_floats_raw);
    const nVecs = (row.sh_vecs_raw && row.sh_vecs_raw !== '-') ? (row.sh_vecs_raw.match(/\(/g) || []).length : 0;
    if (nInts > 0 || nFloats > 0 || nVecs > 0 || (row.cmn_fup_raw && row.cmn_fup_raw !== '-')) {
      agg.nonEmptyParamsCount++;
    }
    agg.maxInts = Math.max(agg.maxInts, nInts);
    agg.maxFloats = Math.max(agg.maxFloats, nFloats);
    agg.maxVecs = Math.max(agg.maxVecs, nVecs);
  }

  // 6. Pre-analyze all `uShellEmBaseNN` (and `uShellEnemy`) `vt[79]`, `vt[9]`, `vt[82]`, `vt[84..94]`
  const baseAnalysisByDti = new Map();
  for (const addr of targetDtis) {
    const info = dtiMap.get(addr);
    const vt = vtByDti.get(addr);
    if (!info || !vt) continue;
    if (!/^uShellEmBase\d+$/.test(info.name) && info.name !== 'uShellEnemy') continue;

    const pVt = info.parentAddr ? vtByDti.get(info.parentAddr) : null;
    const consumedOffsets = new Set();
    const behaviors = new Map();
    const keySlots = [9, 79, 82, 83, 84, 85, 86, 87, 88, 89, 90, 91, 92, 93, 94];
    for (const s of keySlots) {
      const fn = vt.slots[s];
      if (!fn) continue;
      if (pVt && pVt.slots[s] === fn && s !== 9 && s !== 79 && s !== 82) continue;
      const res = analyzeShellMethod(flatBuf, fn, off, 4096);
      for (const mo of res.memberLoads) consumedOffsets.add(mo);
      for (const [tag, vas] of res.behaviors.entries()) {
        if (!behaviors.has(tag)) behaviors.set(tag, []);
        for (const v of vas) {
          if (behaviors.get(tag).length < 3) behaviors.get(tag).push(v);
        }
      }
    }
    baseAnalysisByDti.set(addr, { consumedOffsets, behaviors });
  }

  // 7. Build complete sorted rows for all `uShell*` DTIs
  const rows = [];
  const allShellDtis = [...targetDtis]
    .filter((a) => dtiMap.has(a))
    .sort((a, b) => dtiMap.get(a).name.localeCompare(dtiMap.get(b).name, 'en'));

  const stats = {
    totalShellClasses: allShellDtis.length,
    baseArchetypes: 0,
    activeConcreteClasses: 0,
    activeResolvedC: 0,
    activeResolvedB: 0,
    activeResolvedU: 0,
    rowsTotal: totalJoinedRows,
    rowsUnmapped: unmappedRows,
    rowsUpgradedC: 0,
    rowsUpgradedB: 0,
    rowsRemainingU: 0,
    track6C: 0,
    track6B: 0,
    track6U: 0,
    dashRowsRecovered: 0,
  };

  for (const addr of allShellDtis) {
    const info = dtiMap.get(addr);
    const vt = vtByDti.get(addr) || null;
    const pInfo = info.parentAddr ? dtiMap.get(info.parentAddr) : null;
    const pVt = info.parentAddr ? vtByDti.get(info.parentAddr) : null;

    // Build inheritance chain
    const chain = [];
    let cur = info;
    const seen = new Set([addr]);
    for (let d = 0; d < 10 && cur && cur.parentAddr; d++) {
      if (seen.has(cur.parentAddr)) break;
      seen.add(cur.parentAddr);
      const next = dtiMap.get(cur.parentAddr);
      if (!next) break;
      chain.push(next.name);
      cur = next;
    }

    const baseArchetype = /^uShellEmBase\d+$/.test(info.name)
      ? info.name
      : (chain.find((n) => /^uShellEmBase\d+$/.test(n)) || chain[0] || '-');

    const baseDti = [...targetDtis].find((a) => dtiMap.get(a)?.name === baseArchetype) || null;
    const retail = retailByDti.get(addr) || null;
    const retailCount = retail ? retail.count : 0;

    let classRole = 'other_shell';
    if (info.name === 'uShell') classRole = 'root';
    else if (info.name === 'uShellEnemy') classRole = 'enemy_base';
    else if (info.name.includes('::cSetupParam')) classRole = 'setup_param';
    else if (/^uShellEmBase\d+$/.test(info.name)) {
      classRole = 'base_archetype';
      stats.baseArchetypes++;
    } else if (/^uShellEm/.test(info.name) || /^uShellDti_/.test(info.name)) {
      classRole = retailCount > 0 ? 'active_enemy_concrete' : 'inactive_enemy_concrete';
    }

    // Identify own overridden vtable slots (comparing against direct parent vtable, slots >= 6)
    const ownOverrideSlots = [];
    const ownOverrideMap = new Map();
    if (vt) {
      for (let s = 6; s < vt.vtLen; s++) {
        const fn = vt.slots[s];
        if (!fn) continue;
        const pFn = pVt && s < pVt.vtLen ? pVt.slots[s] : 0;
        if (fn !== pFn) {
          ownOverrideSlots.push(`vt[${s}]=${fmtHex(fn)}`);
          ownOverrideMap.set(s, fn);
        }
      }
    }

    // Analyze FUP bindings strictly in `vt[83]` (if present) + any own overridden `vt[79]`/`vt[9]`/`vt[82]`/`vt[84..94]`
    const fupCalls = [];
    const ownBehaviors = new Map();
    const seenFnVas = new Set();
    const slotsToInspect = [];
    if (vt && vt.slots[83]) slotsToInspect.push([83, vt.slots[83]]);
    for (const [s, fn] of ownOverrideMap.entries()) {
      if (s === 83) continue;
      if (s === 9 || s === 79 || s === 82 || (s >= 84 && s <= 94)) {
        slotsToInspect.push([s, fn]);
      }
    }
    // For root/enemy_base/base_archetype, do not spam FUP calls unless `vt[83]` itself exists
    const isBaseClass = classRole === 'root' || classRole === 'enemy_base' || classRole === 'base_archetype';
    for (const [s, fn] of slotsToInspect) {
      if (isBaseClass && s !== 83) continue;
      if (seenFnVas.has(fn)) continue;
      const res = analyzeShellMethodRecursive(flatBuf, fn, off, { maxBytes: 4096, maxDepth: 3, seenFnVas });
      for (const c of res.fupCalls) {
        fupCalls.push({ slot: s, ...c });
      }
      for (const [tag, vas] of res.behaviors.entries()) {
        if (!ownBehaviors.has(tag)) ownBehaviors.set(tag, []);
        for (const v of vas) {
          if (ownBehaviors.get(tag).length < 3) ownBehaviors.get(tag).push(v);
        }
      }
    }

    // Merge base archetype behaviors & consumed offsets
    const baseInfo = baseDti ? baseAnalysisByDti.get(baseDti) : null;
    const mergedBehaviors = new Map();
    if (baseInfo) {
      for (const [tag, vas] of baseInfo.behaviors.entries()) mergedBehaviors.set(tag, [...vas]);
    }
    for (const [tag, vas] of ownBehaviors.entries()) {
      if (!mergedBehaviors.has(tag)) mergedBehaviors.set(tag, []);
      for (const v of vas) {
        if (mergedBehaviors.get(tag).length < 3) mergedBehaviors.get(tag).push(v);
      }
    }
    if (fupCalls.some((c) => c.kind === 'eff_param')) {
      if (!mergedBehaviors.has('vfx_param')) mergedBehaviors.set('vfx_param', [fupCalls.find((c) => c.kind === 'eff_param').callVa]);
    }
    if (fupCalls.some((c) => c.kind === 'se_param')) {
      if (!mergedBehaviors.has('se_emit')) mergedBehaviors.set('se_emit', [fupCalls.find((c) => c.kind === 'se_param').callVa]);
    }
    if (fupCalls.some((c) => c.kind === 'hit_param')) {
      if (!mergedBehaviors.has('hitbox_active')) mergedBehaviors.set('hitbox_active', [fupCalls.find((c) => c.kind === 'hit_param').callVa]);
    }

    // Fail-closed sanity invariant: reject leaked offsets/pointers/unextended 0xffff in static FUP indices
    for (const c of fupCalls) {
      if (c.idx !== null && (c.idx < 0 || c.idx > 64)) {
        throw new Error(`Out-of-range FUP index on ${info.name}: ${c.kind}(${c.idx})@${fmtHex(c.callVa)}`);
      }
      if (c.subIdx !== null && (c.subIdx < -1 || c.subIdx > 32)) {
        throw new Error(`Out-of-range FUP sub-index on ${info.name}: ${c.kind}(${c.idx},${c.subIdx})@${fmtHex(c.callVa)}`);
      }
    }

    // Deduplicate & format FUP bindings
    const fupStaticResolved = fupCalls.filter((c) => c.idx !== null).length;
    const fupWithDst = fupCalls.filter((c) => c.dstOff !== null).length;
    const fupMapStr = fupCalls.length === 0
      ? '-'
      : fupCalls.map((c) => {
          const idxStr = c.idx === null ? 'dyn' : String(c.idx);
          const subStr = c.subIdx !== null && c.subIdx !== -1 ? `,${c.subIdx}` : '';
          const compStr = c.vecComp || '';
          const cvtStr = c.isCvtFloat ? '(f32)' : '';
          const dstStr = c.dstOff !== null
            ? (c.flagBit !== null ? `+${fmtHex(c.dstOff)}|${fmtHex(c.flagBit)}` : `+${fmtHex(c.dstOff)}`)
            : 'local';
          return `v${c.slot}:${c.kind}(${idxStr}${subStr})${compStr}${cvtStr}->${dstStr}@${fmtHex(c.callVa)}`;
        }).join(';');

    const baseConsumedStr = baseInfo && baseInfo.consumedOffsets.size > 0
      ? [...baseInfo.consumedOffsets].sort((a, b) => a - b).map((o) => `+${fmtHex(o)}`).join(',')
      : '-';

    const behTags = [...mergedBehaviors.keys()].sort();
    const behTagsStr = behTags.length ? behTags.join(',') : '-';
    const behVasStr = behTags.length
      ? behTags.map((t) => `${t}:${mergedBehaviors.get(t).map((v) => fmtHex(v)).join(',')}`).join(';')
      : '-';

    // Honest fail-closed Wave 5 evidence grade:
    //   - `[C]`: vtable verified AND (for base classes: `vt[79]/vt[9]/vt[82]` verified; for concrete
    //     classes: `vt[83]` (including recursive variant callees) verified with ALL FUP indices
    //     statically resolved, OR confirmed 0 FUP calls ONLY when retail rows also have 0 sh_*/cmn_fup
    //     parameters; for `setup_param`: parent DTI chain must also be resolved)
    //   - `[B]`: vtable + `vt[83]` verified, but contains dynamic/loop-indexed FUP reads (`idx === null`)
    //     whose exact runtime index varies per loop iteration
    //   - `[U]`: missing vtable, unresolved `setup_param` parent, OR active concrete class with
    //     non-empty retail `sh_*`/`cmn_fup` parameters yet 0 extracted FUP bindings (strict fail-closed)
    let wave5Grade = '[U]';
    const vt83 = vt ? (vt.slots[83] || 0) : 0;
    const hasNonEmptyRetailParams = Boolean(retail && retail.nonEmptyParamsCount > 0);
    if (isBaseClass) {
      wave5Grade = vt ? '[C]' : '[U]';
    } else if (classRole === 'setup_param') {
      wave5Grade = (vt && pInfo) ? '[C]' : '[U]';
    } else if (classRole === 'other_shell') {
      wave5Grade = vt ? '[C]' : '[U]';
    } else if (vt && (vt83 !== 0 || fupCalls.length > 0)) {
      if (fupCalls.length > 0 && fupStaticResolved === fupCalls.length) {
        wave5Grade = '[C]';
      } else if (fupCalls.length > 0 && fupStaticResolved < fupCalls.length) {
        wave5Grade = '[B]';
      } else if (hasNonEmptyRetailParams) {
        // Strict fail-closed: retail rows carry non-empty sh_*/cmn_fup params but 0 FUP calls extracted
        wave5Grade = '[U]';
      } else {
        wave5Grade = '[C]';
      }
    }

    // Track 6 summary & Wave 5 row-level reconciliation
    let track6Summary = '-';
    if (retail) {
      stats.activeConcreteClasses++;
      stats.dashRowsRecovered += retail.wasDash;
      stats.track6C += retail.track6Grades['[C]'] || 0;
      stats.track6B += retail.track6Grades['[B]'] || 0;
      stats.track6U += retail.track6Grades['[U]'] || 0;
      if (wave5Grade === '[C]') {
        stats.activeResolvedC++;
        stats.rowsUpgradedC += retailCount;
      } else if (wave5Grade === '[B]') {
        stats.activeResolvedB++;
        stats.rowsUpgradedB += retailCount;
      } else {
        stats.activeResolvedU++;
        stats.rowsRemainingU += retailCount;
      }
      const gParts = [];
      if (retail.track6Grades['[C]']) gParts.push(`C:${retail.track6Grades['[C]']}`);
      if (retail.track6Grades['[B]']) gParts.push(`B:${retail.track6Grades['[B]']}`);
      if (retail.track6Grades['[U]']) gParts.push(`U:${retail.track6Grades['[U]']}`);
      if (retail.wasDash) gParts.push(`dash_recovered:${retail.wasDash}`);
      track6Summary = gParts.join(';');
    }

    const sIds = sShellIdsByDti.get(addr);
    rows.push({
      class_name: info.name,
      class_role: classRole,
      dti_addr: fmtHex(addr, 8),
      parent_class: pInfo ? pInfo.name : '-',
      base_archetype: baseArchetype,
      inheritance_chain: chain.length ? chain.join('->') : '-',
      obj_size_bytes: info.size,
      vtable_va: vt ? fmtHex(vt.vtVa, 8) : '-',
      vt_len: vt ? vt.vtLen : 0,
      vt79_start_va: vt && vt.slots[79] ? fmtHex(vt.slots[79], 8) : '-',
      vt9_move_va: vt && vt.slots[9] ? fmtHex(vt.slots[9], 8) : '-',
      vt82_end_va: vt && vt.slots[82] ? fmtHex(vt.slots[82], 8) : '-',
      vt83_setup_va: vt83 ? fmtHex(vt83, 8) : '-',
      own_override_slots: ownOverrideSlots.length ? ownOverrideSlots.slice(0, 16).join(';') : '-',
      s_shell_ids: sIds && sIds.length ? sIds.join(',') : '-',
      retail_rows_of_2740: retailCount,
      track6_grades: track6Summary,
      wave5_grade: wave5Grade,
      fup_bindings_count: fupCalls.length,
      fup_static_resolved_count: fupStaticResolved,
      fup_dst_resolved_count: fupWithDst,
      fup_field_map: fupMapStr,
      base_consumed_offsets: baseConsumedStr,
      behavior_tags: behTagsStr,
      behavior_evidence_vas: behVasStr,
      sample_monsters: retail ? [...retail.monsters].sort().slice(0, 6).join(',') : '-',
    });
  }

  return { rows, stats };
}

export const RSHELL_SUBCLASS_HEADERS = [
  'class_name',
  'class_role',
  'dti_addr',
  'parent_class',
  'base_archetype',
  'inheritance_chain',
  'obj_size_bytes',
  'vtable_va',
  'vt_len',
  'vt79_start_va',
  'vt9_move_va',
  'vt82_end_va',
  'vt83_setup_va',
  'own_override_slots',
  's_shell_ids',
  'retail_rows_of_2740',
  'track6_grades',
  'wave5_grade',
  'fup_bindings_count',
  'fup_static_resolved_count',
  'fup_dst_resolved_count',
  'fup_field_map',
  'base_consumed_offsets',
  'behavior_tags',
  'behavior_evidence_vas',
  'sample_monsters',
];

// ---------------------------------------------------------------------------
// 3. Target B — PEL 160 B Secondary Flags (ARM32) & 371 Shared/Unresolved PELs
// ---------------------------------------------------------------------------

/**
 * Strict fail-closed `PEL\0` v15 parser returning ALL 160 B raw fields per entry.
 * Reuses canonical `parsePelBase` in production for header/path/section/EOF validation
 * and cross-checks core field agreement on every parsed entry.
 */
export function parsePelFull160(input, label = '<pel>') {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  const baseParsed = parsePelBase(buf, label);

  let pos = 8;
  const sectionNames = ['RULED', 'SEQUENCE', 'UNIQUE'];
  const sections = [];
  for (let sec = 0; sec < 3; sec++) {
    const count = buf.readUInt32LE(pos);
    pos += 4;
    if (count !== baseParsed.sections[sec].length) {
      throw new Error(`${label}: parsePelBase section[${sec}] count mismatch`);
    }
    const entries = [];
    for (let i = 0; i < count; i++) {
      const len1 = buf.readUInt8(pos++);
      const eflPath = buf.subarray(pos, pos + len1).toString('latin1').replace(/\0+$/, '');
      pos += len1;

      const len2 = buf.readUInt8(pos++);
      const rawCc = buf.subarray(pos, pos + len2).toString('latin1').replace(/\0+$/, '');
      const colorCtrlPath = (len2 >= 2 && rawCc !== '-') ? rawCc : '';
      pos += len2;

      const raw160 = Buffer.from(buf.subarray(pos, pos + PEL_STRUCT_SIZE));
      pos += PEL_STRUCT_SIZE;

      const uniqueRaw = raw160.readUInt16LE(0x30);
      const uniqueId = uniqueRaw === 0xffff ? -1 : uniqueRaw;
      const boneRaw = raw160.readInt16LE(0x32);
      const resKindCode = raw160.readUInt8(0x3d);

      const baseEnt = baseParsed.sections[sec][i];
      if (baseEnt.uniqueId !== uniqueId || baseEnt.resKindCode !== resKindCode || baseEnt.eflPath !== eflPath) {
        throw new Error(`${label}: parsePelBase field agreement mismatch at sec[${sec}][${i}]`);
      }

      entries.push({
        section: sec,
        sectionName: sectionNames[sec],
        entryIdx: i,
        eflPath,
        colorCtrlPath,
        raw160,
        offset: [raw160.readFloatLE(0x00), raw160.readFloatLE(0x04), raw160.readFloatLE(0x08)],
        rotation: [raw160.readFloatLE(0x10), raw160.readFloatLE(0x14), raw160.readFloatLE(0x18)],
        scale: [raw160.readFloatLE(0x20), raw160.readFloatLE(0x24), raw160.readFloatLE(0x28)],
        uniqueId,
        boneId: boneRaw,
        flags34Lo: raw160.readUInt16LE(0x34),
        attachMode: raw160.readUInt8(0x36),
        drawGroup: raw160.readUInt8(0x37),
        spaceFollowMode: raw160.readUInt8(0x38),
        bindFlagsB1: raw160.readUInt8(0x39),
        loopRepeatMode: raw160.readUInt8(0x3a),
        finishKillMode: raw160.readUInt8(0x3b),
        axisZeroClampMode: raw160.readUInt8(0x3c),
        resKindCode,
        resKind: resKindCode === 0 ? 'EFL' : (resKindCode === 1 ? 'EST' : `other(${resKindCode})`),
        axisAlignDir: raw160.readUInt8(0x3e),
        enableHeightCull: raw160.readUInt8(0x40),
        flag41: raw160.readUInt8(0x41),
        distCullUnscaled: raw160.readUInt8(0x42),
        flag43: raw160.readUInt8(0x43),
        repeatIntervalFrames: raw160.readUInt16LE(0x44),
        fadeOutFrames: raw160.readUInt16LE(0x46),
        param48: raw160.readInt32LE(0x48),
        param4c: raw160.readInt32LE(0x4c),
        drawSortLayer: raw160.readUInt16LE(0x50),
        groundHeightCheckEnable: raw160.readUInt8(0x52),
        preSpawnHookFlag: raw160.readUInt8(0x53),
        inheritParentMatrixFlag: raw160.readUInt8(0x54),
        color0UseGlobalTableA: raw160.readUInt8(0x56),
        color1UseGlobalTableA: raw160.readUInt8(0x57),
        cullDist: raw160.readFloatLE(0x58),
        flags5c: raw160.readUInt32LE(0x5c),
        color0: raw160.readUInt32LE(0x60),
        color0TableIdx: raw160.readUInt16LE(0x64),
        color0EntryIdx: raw160.readUInt16LE(0x66),
        color0BlendWeight: raw160.readFloatLE(0x68),
        color0Enable: raw160.readUInt8(0x70),
        color0BlendMode: raw160.readUInt8(0x71),
        color0UseGlobalTableB: raw160.readUInt8(0x73),
        color1: raw160.readUInt32LE(0x74),
        rate78: raw160.readFloatLE(0x78),
        param7c: raw160.readFloatLE(0x7c),
        color1Enable: raw160.readUInt8(0x82),
        color1UseGlobalTableC: raw160.readUInt8(0x83),
        color1TableIdx: raw160.readUInt16LE(0x84),
        cameraSlotMask: raw160.readUInt16LE(0x86),
        attachExtraFlags: raw160.readUInt8(0x88),
        modelPartVisMask128: [
          raw160.readUInt32LE(0x8c),
          raw160.readUInt32LE(0x90),
          raw160.readUInt32LE(0x94),
          raw160.readUInt32LE(0x98),
        ],
        speedOrRateScale: raw160.readFloatLE(0x9c),
      });
    }
    sections.push(entries);
  }

  if (pos !== buf.length) {
    throw new Error(`${label}: PEL trailing bytes (parsed ${pos} B != ${buf.length} B)`);
  }
  return { format: 'PEL', version: baseParsed.version, sections };
}

/**
 * Exhaustive 160 B PEL struct descriptor covering EVERY byte (`+0x00..+0x9f`).
 * Every `anchors` entry is verified live against a real ARM32 instruction word in
 * `main.140.flat.bin` (strict opcode, `U=1`, `P=1`, `W=0`, load/store direction, and
 * exact immediate offset `structBase + fieldOff`; zero unverified markers).
 */
export const PEL_160B_SCHEMA = [
  { off: 0x00, size: 12, name: 'offset_xyz', type: 'vec3f', grade: '[C]', anchors: [{ va: 0x32aab8, base: 64, mode: 'add_imm' }, { va: 0x3257b4, base: 16, mode: 'add_imm' }], sem: 'Local XYZ position offset (cm); passed to effect spawn (`add r3, r5, #0x40`) & modifiable by ParamScript ops 1/4 (`add r0, r5, #0x10`)' },
  { off: 0x0c, size: 4, name: 'offset_pad', type: 'u32_pad', grade: '[B]', anchors: [], sem: '16-byte SIMD vector padding after offset_xyz (always 0 across retail PELs)' },
  { off: 0x10, size: 12, name: 'rotation_deg_xyz', type: 'vec3f', grade: '[C]', anchors: [{ va: 0x32a6dc, base: 64, mode: 'vldr' }, { va: 0x32579c, base: 16, mode: 'add_imm' }], sem: 'Euler rotation (degrees); converted deg*pi/180 at 0x31db94..0x31dbb8; axis-align checked at 0x32a6dc; ParamScript ptr `add r0, r5, #0x20` at 0x32579c' },
  { off: 0x1c, size: 4, name: 'rotation_pad', type: 'u32_pad', grade: '[B]', anchors: [], sem: '16-byte SIMD vector padding after rotation_deg_xyz (always 0 across retail PELs)' },
  { off: 0x20, size: 12, name: 'scale_xyz', type: 'vec3f', grade: '[C]', anchors: [{ va: 0x32ab80, base: 64, mode: 'ldr' }, { va: 0x32ad14, base: 64, mode: 'ldr' }], sem: 'XYZ scale vector copied to uEffect+0x60..0x68 / uProofEffectModel+0x60..0x68' },
  { off: 0x2c, size: 4, name: 'scale_pad', type: 'u32_pad', grade: '[B]', anchors: [], sem: '16-byte SIMD vector padding after scale_xyz (always 0 across retail PELs)' },
  { off: 0x30, size: 2, name: 'unique_id', type: 'u16', grade: '[C]', anchors: [{ va: 0x31c4f0, base: 0, mode: 'ldrh' }, { va: 0x31c500, base: 16, mode: 'strh' }, { va: 0x3240b0, base: 32, mode: 'strh' }, { va: 0x32682c, base: 32, mode: 'ldrh' }], sem: 'Unique lookup ID (0xffff=none) initialized at 0x3240b0, copied in copyWithMask (0x31c4f0/0x31c500), and matched per section by 0x32682c (`ldrh r6, [r6, #+0x50]`)' },
  { off: 0x32, size: 2, name: 'bone_id', type: 's16', grade: '[C]', anchors: [{ va: 0x31e058, base: 64, mode: 'ldrsh' }, { va: 0x329420, base: 144, mode: 'ldrsh' }, { va: 0x32aab0, base: 64, mode: 'ldrsh' }, { va: 0x32596c, base: 16, mode: 'strh' }], sem: 'Signed joint index (-1=root/none); passed to parent->getJointMatrix; ParamScript writable at 0x32596c' },
  { off: 0x34, size: 2, name: 'flags34_lo', type: 'u16', grade: '[B]', anchors: [{ va: 0x3240bc, base: 32, mode: 'strh' }], scanDynamic: true, sem: 'Secondary 16-bit flag word (retail vals 0/1 at +0x34, 0 at +0x35); default-initialized to 0 at 0x3240bc (`strh r5, [r4, #+0x54]`); 0 direct evaluator loads in 0x31d7e8..0x32ad44 after jump-table/literal-pool filtering' },
  { off: 0x36, size: 1, name: 'attach_mode', type: 'u8', grade: '[C]', anchors: [{ va: 0x31d83c, base: 64, mode: 'ldrb' }, { va: 0x31d9e8, base: 64, mode: 'ldrb' }, { va: 0x329b80, base: 144, mode: 'ldrb' }, { va: 0x329dc4, base: 144, mode: 'ldrb' }, { va: 0x32a620, base: 64, mode: 'ldrb' }], sem: 'Attachment mode (0=bone/parent, 1=parent-orient, 2=world, 3=aligned, 4=camera/view-slot mask via +0x86)' },
  { off: 0x37, size: 1, name: 'draw_group_priority', type: 'u8', grade: '[C]', anchors: [{ va: 0x32aaf4, base: 64, mode: 'ldrb' }, { va: 0x32aba0, base: 64, mode: 'ldrb' }, { va: 0x32ad34, base: 64, mode: 'ldrb' }, { va: 0x3277b0, base: 608, mode: 'ldrb' }], sem: 'Draw group/render priority byte (default 4; stored to uEffect+56 & uProofEffectModel+56; passed to 0x9b62e0)' },
  { off: 0x38, size: 1, name: 'space_follow_mode', type: 'u8', grade: '[C]', anchors: [{ va: 0x31da2c, base: 64, mode: 'ldrb' }, { va: 0x31dbd0, base: 64, mode: 'ldrb' }, { va: 0x32a63c, base: 64, mode: 'ldrb' }], sem: 'Coordinate-space follow mode (0=bone matrix, 1=root/parent follow, 2=direct pos+rot add)' },
  { off: 0x39, size: 1, name: 'bind_flags_b1', type: 'u8', grade: '[B]', anchors: [], scanDynamic: true, sem: 'Secondary bind flag byte (retail vals 0/1); copied in cProofEffectParam::copyWithMask (0x31c3a8)' },
  { off: 0x3a, size: 1, name: 'loop_repeat_mode', type: 'u8', grade: '[C]', anchors: [{ va: 0x329eb8, base: 144, mode: 'ldrb' }], sem: 'Lifecycle repeat mode (0=one-shot, 1=loop on finish, 2=periodic re-emit every u16[+0x44] frames)' },
  { off: 0x3b, size: 1, name: 'finish_kill_mode', type: 'u8', grade: '[C]', anchors: [{ va: 0x32abd8, base: 64, mode: 'ldrb' }, { va: 0x3286dc, base: 608, mode: 'ldrb' }, { va: 0x3259b0, base: 16, mode: 'strb' }], sem: 'Finish/kill mode (0->0, 1->1, 2->3 in uEffect+280[3:0]; ==2 triggers fade-out over u16[+0x46] frames; ParamScript writable)' },
  { off: 0x3c, size: 1, name: 'axis_zero_clamp_mode', type: 'u8', grade: '[C]', anchors: [{ va: 0x31de2c, base: 64, mode: 'ldrb' }, { va: 0x31e028, base: 64, mode: 'ldrb' }, { va: 0x31e358, base: 64, mode: 'ldrb' }, { va: 0x31e3d0, base: 64, mode: 'ldrb' }], sem: 'Euler axis zeroing clamp (0=zero Y&Z, 1=zero X&Z, 2=zero X&Y, 3=preserve XYZ)' },
  { off: 0x3d, size: 1, name: 'res_kind', type: 'u8', grade: '[C]', anchors: [{ va: 0x32430c, base: 32, mode: 'ldrb' }], sem: 'Resource asset kind (0=EFL particle list, 1=EST/model effect)' },
  { off: 0x3e, size: 1, name: 'axis_align_dir', type: 'u8', grade: '[C]', anchors: [{ va: 0x32a65c, base: 64, mode: 'ldrb' }, { va: 0x32aaf8, base: 64, mode: 'ldrb' }], sem: 'Axis alignment direction (0..5=align +-X/+-Y/+-Z via quaternion at 0x32a778..0x32a9fc, 6=disabled)' },
  { off: 0x3f, size: 1, name: 'pad_3f', type: 'u8_pad', grade: '[B]', anchors: [], sem: 'Alignment padding byte (always 0 across retail PELs)' },
  { off: 0x40, size: 1, name: 'enable_height_cull', type: 'u8', grade: '[C]', anchors: [{ va: 0x329b50, base: 144, mode: 'ldrb' }], sem: 'Enable pre-spawn ground-height cull check via uProofEffectBase::vt[24] (0x3293d0)' },
  { off: 0x41, size: 1, name: 'flag_41', type: 'u8', grade: '[B]', anchors: [], scanDynamic: true, sem: 'Secondary boolean flag (retail vals 0/1); copied in cProofEffectParam::copyWithMask (0x31c3a8)' },
  { off: 0x42, size: 1, name: 'dist_cull_unscaled', type: 'u8', grade: '[C]', anchors: [{ va: 0x3295f4, base: 144, mode: 'ldrb' }, { va: 0x325a00, base: 16, mode: 'strb' }], sem: 'Distance-cull scaling mode in vt[26] (0=divide delta by parent scale before comparing cull_dist, 1=raw world dist; ParamScript writable)' },
  { off: 0x43, size: 1, name: 'flag_43', type: 'u8', grade: '[B]', anchors: [], scanDynamic: true, sem: 'Secondary boolean flag (retail vals 0/1); copied in cProofEffectParam::copyWithMask (0x31c3a8)' },
  { off: 0x44, size: 2, name: 'repeat_interval_frames', type: 'u16', grade: '[C]', anchors: [{ va: 0x329ee8, base: 144, mode: 'ldrh' }], sem: 'Re-emission interval in frames used with sdiv modulo when loop_repeat_mode (+0x3a) == 2' },
  { off: 0x46, size: 2, name: 'fade_out_frames', type: 'u16', grade: '[C]', anchors: [{ va: 0x3278b4, base: 608, mode: 'movw_reg' }], sem: 'Smooth alpha fade-out duration in frames (alpha = 1 - elapsed / fadeOutFrames when finish_kill_mode == 2)' },
  { off: 0x48, size: 4, name: 'efl_param48', type: 's32', grade: '[C]', anchors: [{ va: 0x32aaa8, base: 64, mode: 'ldr' }, { va: 0x32aaec, base: 64, mode: 'ldr' }, { va: 0x32ab28, base: 64, mode: 'ldrd' }, { va: 0x32ab70, base: 64, mode: 'ldrd' }], sem: 'EFL group/sub-emitter selector param0 (default -1; passed as arg2 to 0x9bd50c/0x9bd5a0/0x9bd638/0x9bd7b8)' },
  { off: 0x4c, size: 4, name: 'efl_param4c', type: 's32', grade: '[C]', anchors: [{ va: 0x32aaac, base: 64, mode: 'ldr' }, { va: 0x32aaf0, base: 64, mode: 'ldr' }], sem: 'EFL group/sub-emitter selector param1 (default -1; passed as arg3 alongside efl_param48)' },
  { off: 0x50, size: 2, name: 'draw_sort_layer', type: 'u16', grade: '[C]', anchors: [{ va: 0x32aba8, base: 64, mode: 'ldrh' }, { va: 0x325a48, base: 16, mode: 'strh' }], sem: 'Explicit draw sort layer (if 1..600, packed into uEffect+272[31:16]; ParamScript writable at 0x325a48)' },
  { off: 0x52, size: 1, name: 'ground_height_check_enable', type: 'u8', grade: '[C]', anchors: [{ va: 0x3293e4, base: 144, mode: 'ldrb' }], sem: 'Enable vertical clearance test (y - groundY > cull_dist) inside uProofEffectBase::vt[24] (0x3293d0)' },
  { off: 0x53, size: 1, name: 'pre_spawn_hook_flag', type: 'u8', grade: '[C]', anchors: [{ va: 0x329b34, base: 144, mode: 'ldrb' }], sem: 'When non-zero, invokes uProofEffectBase::vt[28] (+112) pre-spawn hook prior to cull/spawn' },
  { off: 0x54, size: 1, name: 'inherit_parent_matrix_flag', type: 'u8', grade: '[C]', anchors: [{ va: 0x31dbdc, base: 64, mode: 'ldrb' }, { va: 0x31dc68, base: 64, mode: 'ldrb' }, { va: 0x31de68, base: 64, mode: 'ldrb' }, { va: 0x31df2c, base: 64, mode: 'ldrb' }, { va: 0x3276e0, base: 608, mode: 'ldrb' }], sem: 'Inherit full parent transform matrix vs position-only Euler composition (0x31dbdc..0x31df2c, 0x3276e0)' },
  { off: 0x55, size: 1, name: 'pad_55', type: 'u8_pad', grade: '[B]', anchors: [], sem: 'Alignment padding byte (always 0 across retail PELs)' },
  { off: 0x56, size: 1, name: 'color0_use_global_table_a', type: 'u8', grade: '[C]', anchors: [{ va: 0x3214f4, base: 64, mode: 'ldrb' }], sem: 'When non-zero, resolve color0 via sProofEffect global color table #0 (+0x2c) using color0_table_idx' },
  { off: 0x57, size: 1, name: 'color1_use_global_table_a', type: 'u8', grade: '[C]', anchors: [{ va: 0x3215c4, base: 64, mode: 'ldrb' }], sem: 'When non-zero, resolve color1 via sProofEffect global color table #0 (+0x2c) using color1_table_idx' },
  { off: 0x58, size: 4, name: 'cull_dist', type: 'f32', grade: '[C]', anchors: [{ va: 0x329498, base: 144, mode: 'vldr' }, { va: 0x329574, base: 144, mode: 'vldr' }, { va: 0x329648, base: 144, mode: 'vldr' }], sem: 'Distance/height culling threshold in cm (default 900.0; 0 disables distance cull in vt[26])' },
  { off: 0x5c, size: 4, name: 'flags_5c', type: 'u32', grade: '[B]', anchors: [], scanDynamic: true, sem: 'Secondary bitfield flags (retail vals 0x0/0x1/0x10/0x11); copied in cProofEffectParam::copyWithMask (0x31c3a8)' },
  { off: 0x60, size: 4, name: 'color0_rgba', type: 'u32_rgba', grade: '[C]', anchors: [{ va: 0x3215a4, base: 64, mode: 'ldr' }], sem: 'Primary RGBA8888 tint color fallback when global color tables A/B are disabled' },
  { off: 0x64, size: 2, name: 'color0_table_idx', type: 'u16', grade: '[C]', anchors: [{ va: 0x321504, base: 64, mode: 'ldrh' }, { va: 0x321558, base: 64, mode: 'ldrh' }], sem: 'Primary global color table slot index for sProofEffect table #0 (+0x2c) / table #1 (+0x40)' },
  { off: 0x66, size: 2, name: 'color0_entry_idx', type: 'u16', grade: '[C]', anchors: [{ va: 0x321584, base: 64, mode: 'ldrh' }], sem: 'Primary entry index within sProofEffect global color table #1 (+0x40)' },
  { off: 0x68, size: 4, name: 'color0_blend_weight', type: 'f32', grade: '[C]', anchors: [{ va: 0x327e88, base: 608, mode: 'vldr' }, { va: 0x3280b4, base: 608, mode: 'vldr' }, { va: 0x32824c, base: 608, mode: 'vldr' }, { va: 0x328390, base: 608, mode: 'vldr' }], sem: 'Color0 lerp blend factor (default 0.5; multiplied by 255.0f in uProofEffect color mixer)' },
  { off: 0x6c, size: 4, name: 'pad_6c', type: 'u32_pad', grade: '[B]', anchors: [], sem: 'Unused/padding word (always 0 across retail PELs)' },
  { off: 0x70, size: 1, name: 'color0_enable', type: 'u8', grade: '[C]', anchors: [{ va: 0x327cec, base: 608, mode: 'ldrb' }], sem: 'Enable primary color0 override pass on spawned EFL particle groups (0x327cec)' },
  { off: 0x71, size: 1, name: 'color0_blend_mode', type: 'u8', grade: '[C]', anchors: [{ va: 0x327e04, base: 608, mode: 'ldrb' }, { va: 0x3281ec, base: 608, mode: 'ldrb' }], sem: 'Primary color0 blend mode (0=RGBA lerp, 1=helper 0x9b67e4, 2=RGBA multiply, 3=RGB lerp preserve A)' },
  { off: 0x72, size: 1, name: 'pad_72', type: 'u8_pad', grade: '[B]', anchors: [], sem: 'Alignment padding byte (always 0 across retail PELs)' },
  { off: 0x73, size: 1, name: 'color0_use_global_table_b', type: 'u8', grade: '[C]', anchors: [{ va: 0x321548, base: 64, mode: 'ldrb' }], sem: 'When non-zero, resolve color0 via sProofEffect global color table #1 (+0x40)' },
  { off: 0x74, size: 4, name: 'color1_rgba', type: 'u32_rgba', grade: '[C]', anchors: [{ va: 0x321678, base: 64, mode: 'ldr' }], sem: 'Secondary RGBA8888 tint color fallback when global tables A/C are disabled' },
  { off: 0x78, size: 4, name: 'rate_78', type: 'f32', grade: '[B]', anchors: [], scanDynamic: true, sem: 'Float parameter at +0x78 (1.0f in large-monster PELs; 0.5/0.8/1.0f across full RomFS); copied in cProofEffectParam::copyWithMask' },
  { off: 0x7c, size: 4, name: 'param_7c', type: 'f32', grade: '[B]', anchors: [], scanDynamic: true, sem: 'Float parameter at +0x7c (constant 1.0f across all retail PELs); copied in cProofEffectParam::copyWithMask' },
  { off: 0x80, size: 2, name: 'pad_80', type: 'u16_pad', grade: '[B]', anchors: [], sem: 'Alignment padding halfword (always 0 across retail PELs)' },
  { off: 0x82, size: 1, name: 'color1_enable', type: 'u8', grade: '[C]', anchors: [{ va: 0x327bd0, base: 608, mode: 'ldrb' }, { va: 0x328464, base: 608, mode: 'ldrb' }], sem: 'Enable secondary color1 override pass on particle emitters with flag bits [3:0] (0x327bd0/0x328464)' },
  { off: 0x83, size: 1, name: 'color1_use_global_table_c', type: 'u8', grade: '[C]', anchors: [{ va: 0x321618, base: 64, mode: 'ldrb' }], sem: 'When non-zero, resolve color1 via sProofEffect global color table #2 (+0x54)' },
  { off: 0x84, size: 2, name: 'color1_table_idx', type: 'u16', grade: '[C]', anchors: [{ va: 0x3215d0, base: 64, mode: 'ldrh' }, { va: 0x321624, base: 64, mode: 'ldrh' }], sem: 'Secondary global color table slot index for sProofEffect table #0 (+0x2c) / table #2 (+0x54)' },
  { off: 0x86, size: 2, name: 'camera_slot_mask', type: 'u16_mask', grade: '[C]', anchors: [{ va: 0x31d848, base: 64, mode: 'ldrh' }, { va: 0x31da5c, base: 64, mode: 'ldrh' }], sem: '8-bit camera/view-slot bitmask (bits 0..7 -> global 0x2126504 slots 0..7) active when attach_mode (+0x36) == 4' },
  { off: 0x88, size: 1, name: 'attach_extra_flags', type: 'u8_mask', grade: '[C]', anchors: [{ va: 0x31dc4c, base: 64, mode: 'ldrb' }], sem: 'Extra attach transform flag byte (bit 0 tested via `tst r1, #1` at 0x31dc58 to select additive Euler path)' },
  { off: 0x89, size: 3, name: 'pad_89', type: 'u8_pad3', grade: '[B]', anchors: [], sem: 'Alignment padding (3 bytes, always 0 across retail PELs)' },
  { off: 0x8c, size: 16, name: 'model_part_vis_mask128', type: 'u32[4]', grade: '[C]', anchors: [{ va: 0x32acf8, base: 64, mode: 'ldr' }], sem: '128-bit model part visibility bitmask (default 0xffffffff x4) copied bit-by-bit to uProofEffectModel+272..287' },
  { off: 0x9c, size: 4, name: 'speed_or_rate_scale', type: 'f32', grade: '[C]', anchors: [{ va: 0x31d9c0, base: 64, mode: 'vldr' }, { va: 0x325a98, base: 16, mode: 'vldr' }, { va: 0x325af4, base: 16, mode: 'str' }], sem: 'Playback speed/rate multiplier (default 1.0f; multiplied via vmul.f32 at 0x31d9c4; ParamScript ops 11/12 writable)' },
];

/**
 * Collect non-executable data addresses (PC-relative switch jump tables + inline literal
 * pool words) inside `[startVa, endVa)` so instruction scanners never misinterpret data
 * words (such as `0x0151b7f4` following the switch table at `0x31e9e0`) as ARM32 opcodes.
 */
export function collectArm32NonCodeVas(buf, startVa, endVa, off = FLAT_VA_BIAS) {
  const nonCode = new Set();
  for (let va = startVa; va < endVa; va += 4) {
    if (nonCode.has(va)) continue;
    const w = rdU32(buf, va, off);
    if (w === null) break;
    const cond = (w >>> 28) & 0xf;
    if (cond === 0xf) continue;

    // PC-relative switch table `add pc, rX, rY` -> `[va+4, minCaseTarget)` is jump-table + adjacent literal pool
    if (cond === 0xe && ((w & 0x0ff0f000) >>> 0) === 0x0080f000) {
      const jtBase = va + 4;
      let minCaseTarget = endVa;
      for (let k = 0; k < 128; k++) {
        const entryVa = jtBase + k * 4;
        if (entryVa >= minCaseTarget) break;
        const rel = rdS32(buf, entryVa, off);
        if (rel === null || rel <= 0 || (rel & 3) !== 0 || rel >= 0x4000) break;
        const tgt = (jtBase + rel) >>> 0;
        if (tgt > jtBase && tgt < minCaseTarget) minCaseTarget = tgt;
      }
      if (minCaseTarget > jtBase && minCaseTarget <= endVa) {
        for (let d = jtBase; d < minCaseTarget; d += 4) nonCode.add(d);
      }
      continue;
    }

    // `ldr rD, [pc, #±imm12]` literal pool word
    if (((w & 0x0f7f0000) >>> 0) === 0x051f0000) {
      const u = (w >>> 23) & 1;
      const imm = w & 0xfff;
      const lva = u ? ((va + 8 + imm) >>> 0) : ((va + 8 - imm) >>> 0);
      if (lva >= startVa && lva < endVa) nonCode.add(lva);
      continue;
    }

    // `vldr sD/dD, [pc, #±imm8*4]` literal pool word(s)
    if (((w & 0x0f3f0e00) >>> 0) === 0x0d1f0a00) {
      const u = (w >>> 23) & 1;
      const imm = (w & 0xff) * 4;
      const lva = u ? ((va + 8 + imm) >>> 0) : ((va + 8 - imm) >>> 0);
      if (lva >= startVa && lva < endVa) nonCode.add(lva);
      if (((w >>> 8) & 1) === 1 && lva + 4 >= startVa && lva + 4 < endVa) nonCode.add(lva + 4);
    }
  }
  return nonCode;
}

/**
 * Strictly verify an ARM32 instruction at `va` matches the exact opcode, `U=1`, `P=1`,
 * `W=0`, load/store direction, and positive immediate offset `base + fieldOff`.
 * Rejects unverified markers (`fn_marker`) and non-code words (fail-closed).
 */
export function verifyPelAnchorInsn(flatBuf, anchor, fieldOff, off = FLAT_VA_BIAS, nonCodeVas = null) {
  if (nonCodeVas && nonCodeVas.has(anchor.va)) {
    return { ok: false, reason: 'non_code_data_word' };
  }
  const w = rdU32(flatBuf, anchor.va, off);
  if (w === null) return { ok: false, reason: 'oob' };
  const cond = (w >>> 28) & 0xf;
  if (cond === 0xf) return { ok: false, reason: 'uncond_space_not_insn' };
  const expected = anchor.base + fieldOff;

  if (anchor.mode === 'ldr') {
    const okOp = ((w & 0x0ff00000) >>> 0) === 0x05900000;
    const imm = w & 0xfff;
    return { ok: okOp && imm === expected, actualOff: imm, word: w };
  }
  if (anchor.mode === 'str') {
    const okOp = ((w & 0x0ff00000) >>> 0) === 0x05800000;
    const imm = w & 0xfff;
    return { ok: okOp && imm === expected, actualOff: imm, word: w };
  }
  if (anchor.mode === 'ldrb') {
    const okOp = ((w & 0x0ff00000) >>> 0) === 0x05d00000;
    const imm = w & 0xfff;
    return { ok: okOp && imm === expected, actualOff: imm, word: w };
  }
  if (anchor.mode === 'strb') {
    const okOp = ((w & 0x0ff00000) >>> 0) === 0x05c00000;
    const imm = w & 0xfff;
    return { ok: okOp && imm === expected, actualOff: imm, word: w };
  }
  if (anchor.mode === 'ldrh') {
    const okOp = ((w & 0x0ff000f0) >>> 0) === 0x01d000b0;
    const imm = (((w >>> 4) & 0xf0) | (w & 0xf)) >>> 0;
    return { ok: okOp && imm === expected, actualOff: imm, word: w };
  }
  if (anchor.mode === 'ldrsh') {
    const okOp = ((w & 0x0ff000f0) >>> 0) === 0x01d000f0;
    const imm = (((w >>> 4) & 0xf0) | (w & 0xf)) >>> 0;
    return { ok: okOp && imm === expected, actualOff: imm, word: w };
  }
  if (anchor.mode === 'strh') {
    const okOp = ((w & 0x0ff000f0) >>> 0) === 0x01c000b0;
    const imm = (((w >>> 4) & 0xf0) | (w & 0xf)) >>> 0;
    return { ok: okOp && imm === expected, actualOff: imm, word: w };
  }
  if (anchor.mode === 'ldrd') {
    const okOp = ((w & 0x0ff000f0) >>> 0) === 0x01c000d0;
    const imm = (((w >>> 4) & 0xf0) | (w & 0xf)) >>> 0;
    return { ok: okOp && imm === expected, actualOff: imm, word: w };
  }
  if (anchor.mode === 'vldr') {
    const okOp = ((w & 0x0fb00e00) >>> 0) === 0x0d900a00;
    const imm = (w & 0xff) * 4;
    return { ok: okOp && imm === expected, actualOff: imm, word: w };
  }
  if (anchor.mode === 'vstr') {
    const okOp = ((w & 0x0fb00e00) >>> 0) === 0x0d800a00;
    const imm = (w & 0xff) * 4;
    return { ok: okOp && imm === expected, actualOff: imm, word: w };
  }
  if (anchor.mode === 'add_imm') {
    const okOp = ((w & 0x0fe00000) >>> 0) === 0x02800000;
    const imm = decodeImmRot(w & 0xfff);
    return { ok: okOp && imm === expected, actualOff: imm, word: w };
  }
  if (anchor.mode === 'movw_reg') {
    const okOp = ((w & 0x0ff00000) >>> 0) === 0x03000000;
    const imm = (((w >>> 4) & 0xf000) | (w & 0xfff)) >>> 0;
    return { ok: okOp && imm === expected, actualOff: imm, word: w };
  }
  return { ok: false, reason: `unknown_mode:${anchor.mode}` };
}

/**
 * Dynamically scan `cProofEffectParam::copyWithMask` (`0x31c3a8..0x31cc6c`) and the
 * `ProofEffect` runtime range (`0x31d7e8..0x32ad44`) for verified executable load/store
 * instructions hitting a given 160 B PEL field offset (skipping switch jump tables and
 * inline literal pools and requiring `U=1, P=1, W=0`).
 */
export function scanPelDynamicRefs(flatBuf, fieldOff, fieldSize, off = FLAT_VA_BIAS, rangeCache = null) {
  const copyHits = [];
  const runtimeHits = [];
  const getNonCode = (start, end) => {
    const key = `${start}:${end}`;
    if (rangeCache && rangeCache.has(key)) return rangeCache.get(key);
    const set = collectArm32NonCodeVas(flatBuf, start, end, off);
    if (rangeCache) rangeCache.set(key, set);
    return set;
  };

  // In `cProofEffectParam::copyWithMask` (0x31c3a8..0x31cc6c), r0=dst(param+0x30 -> +16+fieldOff), r1=src(raw160 -> +fieldOff)
  const copyNonCode = getNonCode(0x31c3a8, 0x31cc6c);
  for (let va = 0x31c3a8; va < 0x31cc6c; va += 4) {
    if (copyNonCode.has(va)) continue;
    const w = rdU32(flatBuf, va, off);
    if (w === null) break;
    if (((w >>> 28) & 0xf) === 0xf) continue;
    // Immediate positive-offset ldr/str/ldrb/strb (P=1, U=1, W=0, I=0)
    if (((w & 0x0fa00000) >>> 0) === 0x05800000) {
      const imm = w & 0xfff;
      const rn = (w >>> 16) & 0xf;
      if ((rn === 1 && imm === fieldOff) || (rn === 0 && imm === fieldOff + 16)) {
        if (copyHits.length < 4) copyHits.push(va);
      }
    } else if (((w & 0x0fe00090) >>> 0) === 0x01c00090 && ((w & 0x60) !== 0)) {
      const imm = (((w >>> 4) & 0xf0) | (w & 0xf)) >>> 0;
      const rn = (w >>> 16) & 0xf;
      if ((rn === 1 && imm === fieldOff) || (rn === 0 && imm === fieldOff + 16)) {
        if (copyHits.length < 4) copyHits.push(va);
      }
    }
  }

  // Runtime scan across ProofEffect evaluator functions (`0x31d7e8..0x32ad44`)
  const runtimeRanges = [
    { start: 0x31d7e8, end: 0x3216a0, base: 64 },   // cProofEffectParam eval & ColorControl
    { start: 0x327608, end: 0x3286f8, base: 608 },  // uProofEffect
    { start: 0x3293d0, end: 0x32a548, base: 144 },  // uProofEffectBase
    { start: 0x32a548, end: 0x32ad44, base: 64 },   // uProofEffectBase::vt[31..33] (param in r4/r5/r7)
  ];
  for (const rng of runtimeRanges) {
    const nonCode = getNonCode(rng.start, rng.end);
    const targetImm = rng.base + fieldOff;
    for (let va = rng.start; va < rng.end; va += 4) {
      if (nonCode.has(va)) continue;
      const w = rdU32(flatBuf, va, off);
      if (w === null) break;
      if (((w >>> 28) & 0xf) === 0xf) continue;
      const rn = (w >>> 16) & 0xf;
      if (rn === 13 || rn === 15) continue; // ignore SP / PC loads
      let matched = false;
      if (fieldSize === 1 && ((w & 0x0ff00000) >>> 0) === 0x05d00000 && (w & 0xfff) === targetImm) matched = true;
      else if (fieldSize === 2 && ((w & 0x0ff000b0) >>> 0) === 0x01d000b0 && ((((w >>> 4) & 0xf0) | (w & 0xf)) === targetImm)) matched = true;
      else if (fieldSize === 4 && ((w & 0x0ff00000) >>> 0) === 0x05900000 && (w & 0xfff) === targetImm) matched = true;
      else if (fieldSize === 4 && ((w & 0x0fb00e00) >>> 0) === 0x0d900a00 && ((w & 0xff) * 4) === targetImm) matched = true;
      if (matched && runtimeHits.length < 4) runtimeHits.push(va);
    }
  }
  return { copyHits, runtimeHits };
}

function walkArcFiles(dir, out = []) {
  const ents = fs.readdirSync(dir, { withFileTypes: true });
  ents.sort((a, b) => a.name.localeCompare(b.name, 'en'));
  for (const ent of ents) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walkArcFiles(full, out);
    else if (/\.arc$/i.test(ent.name)) out.push(full);
  }
  return out;
}

function dirGroupFromRelArc(relArc) {
  const parts = normPath(relArc).split('/');
  if (parts.length >= 2) return `${parts[0]}/${parts[1]}`;
  return parts[0] || 'root';
}

function pelRoleFromPath(p) {
  const base = normPath(p).split('/').pop().toLowerCase();
  if (/c(?:_[lr])?$/.test(base)) return 'common';
  if (/u(?:_[lr])?$/.test(base)) return 'unique';
  if (base.endsWith('s')) return 'shell';
  return 'other';
}

export function extractPelFlagsAndShared(flatBuf, romfsDir, prevPslRows, off = FLAT_VA_BIAS) {
  // 1. Walk ALL `.arc` files across full RomFS (fail-closed on ARC errors) and parse EVERY `PEL\0` v15
  //    container while also collecting full-RomFS MonNyan ARC audit records in the same single pass.
  const arcFiles = walkArcFiles(romfsDir);
  const allPelFiles = [];
  const byMonsterPels = new Map();       // `em084_00` -> [pelRec, ...]
  const bySpeciesPels = new Map();       // `em084` -> [pelRec, ...]
  const nonLargeMonsterByUid = new Map(); // `uid` -> [{pelRec, ent}, ...]
  const allLargeMonsterByUid = new Map(); // `uid` -> [{monster, pelRec, ent}, ...]

  // Empirical value trackers for all 57 fields in PEL_160B_SCHEMA across ALL RomFS PEL entries
  const fieldValSets = PEL_160B_SCHEMA.map(() => new Set());
  let totalPelFiles = 0;
  let totalPelEntries = 0;
  let totalNonEmPels = 0;
  let pelArcDirCount = 0;
  let pelLocArcDirCount = 0;
  let pelOtherDirCount = 0;
  let pelDupUniqueIdTotal = 0;
  let pelDupUniqueIdFiles = 0;
  const arcReadErrors = [];

  // Shared full-RomFS MonNyan ARC audit cache (avoids double-walking 14,511 ARCs in `--run`)
  const monnyanArcCache = {
    totalArcsScanned: arcFiles.length,
    arcReadErrors: 0,
    positiveCtrlOtomoNyanArcs: [],
    facilityMonnyanArcs: [],
    embeddedMonnyanEntries: [],
  };

  for (const arcPath of arcFiles) {
    const relArc = normPath(path.relative(romfsDir, arcPath));
    const dirGroup = dirGroupFromRelArc(relArc);
    const arcBuf = fs.readFileSync(arcPath);
    let arc;
    try {
      arc = readArc(arcBuf, relArc);
    } catch (err) {
      arcReadErrors.push({ relArc, message: err.message });
      continue;
    }

    const baseArcName = path.basename(relArc);
    if (/otomo|nyan/i.test(baseArcName)) {
      monnyanArcCache.positiveCtrlOtomoNyanArcs.push(relArc);
    }
    if (/monnyan/i.test(baseArcName)) {
      let binaryTableHits = 0;
      const typeCounts = new Map();
      for (const e of arc.entries) {
        const th = e.typeHash >>> 0;
        const h = fmtHex(th, 8);
        typeCounts.set(h, (typeCounts.get(h) || 0) + 1);
        if (MONNYAN_TYPE_HASH_TO_EXT.has(th) || /\.(mai|mcn|mcm|mex|mla|mlc|mle|mri|mre|mrs|mvp)$/i.test(e.name)) {
          binaryTableHits++;
        }
      }
      monnyanArcCache.facilityMonnyanArcs.push({
        file: relArc,
        entryCount: arc.entries.length,
        binaryTableHits,
        types: [...typeCounts.entries()].map(([k, v]) => `${k}:${v}`).join(','),
      });
    }

    // Collect any embedded `rMonNyan*` table entries (matched by canonical 11 type hashes OR path)
    for (const e of arc.entries) {
      const th = e.typeHash >>> 0;
      const np = normPath(e.name);
      if (MONNYAN_TYPE_HASH_TO_EXT.has(th) || /(?:^|\/)MonNyan[^/]*$/i.test(np)) {
        const raw = inflateEntry(arcBuf, e, `${relArc}:${np}`);
        monnyanArcCache.embeddedMonnyanEntries.push({
          relArc,
          entryPath: np,
          typeHash: th,
          ext: MONNYAN_TYPE_HASH_TO_EXT.get(th) || path.extname(np).toLowerCase() || '',
          size: raw.length,
          sha256: sha256Hex(raw),
        });
      }
    }

    const pelArcEntries = arc.entries.filter((e) => (e.typeHash >>> 0) === T_PEL);
    if (pelArcEntries.length === 0) continue;

    const largeMonMatch = relArc.match(/^arc\/enemy\/(em\d{3}_\d{2})\.arc$/i);
    const largeMonId = largeMonMatch ? largeMonMatch[1].toLowerCase() : null;
    const speciesId = largeMonId ? largeMonId.slice(0, 5) : null;

    pelArcEntries.sort((a, b) => a.name.localeCompare(b.name, 'en'));
    for (const e of pelArcEntries) {
      const np = normPath(e.name);
      const raw = inflateEntry(arcBuf, e, `${relArc}:${np}`);
      const parsed = parsePelFull160(raw, `${relArc}:${np}`);
      totalPelFiles++;
      if (relArc.startsWith('arc/')) pelArcDirCount++;
      else if (relArc.startsWith('loc/arc/')) pelLocArcDirCount++;
      else pelOtherDirCount++;
      if (!largeMonId) totalNonEmPels++;

      const bySecUid = [new Map(), new Map(), new Map()];
      const dupUniqueIdDetails = [];
      let dupUniqueIdCount = 0;
      const eflSet = new Set();
      const attachSet = new Set();
      let eflCnt = 0;
      let estCnt = 0;
      let entTotal = 0;

      for (let sec = 0; sec < 3; sec++) {
        for (const ent of parsed.sections[sec]) {
          entTotal++;
          totalPelEntries++;
          if (ent.resKindCode === 0) eflCnt++;
          else if (ent.resKindCode === 1) estCnt++;
          if (ent.eflPath) eflSet.add(normPath(ent.eflPath));
          attachSet.add(ent.attachMode);

          if (ent.uniqueId >= 0) {
            if (!bySecUid[sec].has(ent.uniqueId)) {
              bySecUid[sec].set(ent.uniqueId, ent);
            } else {
              dupUniqueIdCount++;
              dupUniqueIdDetails.push(`s${sec}:uid${ent.uniqueId}`);
            }
          }

          // Sample empirical values for the 160 B schema
          for (let fi = 0; fi < PEL_160B_SCHEMA.length; fi++) {
            const set = fieldValSets[fi];
            if (set.size >= 12) continue;
            const f = PEL_160B_SCHEMA[fi];
            const b = ent.raw160;
            let valStr = '';
            if (f.type === 'u8' || f.type === 'u8_pad' || f.type === 'u8_mask') {
              valStr = String(b.readUInt8(f.off));
            } else if (f.type === 'u8_pad3') {
              valStr = `${b[f.off]},${b[f.off + 1]},${b[f.off + 2]}`;
            } else if (f.type === 'u16' || f.type === 'u16_pad' || f.type === 'u16_mask') {
              valStr = String(b.readUInt16LE(f.off));
            } else if (f.type === 's16') {
              valStr = String(b.readInt16LE(f.off));
            } else if (f.type === 's32') {
              valStr = String(b.readInt32LE(f.off));
            } else if (f.type === 'u32' || f.type === 'u32_pad' || f.type === 'u32_rgba') {
              valStr = fmtHex(b.readUInt32LE(f.off));
            } else if (f.type === 'f32') {
              valStr = fmtNum(b.readFloatLE(f.off), 3);
            } else if (f.type === 'vec3f') {
              valStr = `(${fmtNum(b.readFloatLE(f.off), 1)},${fmtNum(b.readFloatLE(f.off + 4), 1)},${fmtNum(b.readFloatLE(f.off + 8), 1)})`;
            } else if (f.type === 'u32[4]') {
              valStr = `${fmtHex(b.readUInt32LE(f.off))}:${fmtHex(b.readUInt32LE(f.off + 4))}`;
            }
            set.add(valStr);
          }
        }
      }

      if (dupUniqueIdCount > 0) {
        pelDupUniqueIdTotal += dupUniqueIdCount;
        pelDupUniqueIdFiles++;
      }

      const pelRec = {
        relArc,
        dirGroup,
        pelPath: np,
        role: pelRoleFromPath(np),
        largeMonId,
        speciesId,
        ruledCnt: parsed.sections[0].length,
        seqCnt: parsed.sections[1].length,
        uniqueCnt: parsed.sections[2].length,
        totalEntries: entTotal,
        eflCnt,
        estCnt,
        distinctEfls: eflSet.size,
        attachModes: [...attachSet].sort((a, b) => a - b).join(','),
        dupUniqueIdCount,
        dupUniqueIdDetails,
        bySecUid,
      };
      allPelFiles.push(pelRec);

      if (largeMonId) {
        if (!byMonsterPels.has(largeMonId)) byMonsterPels.set(largeMonId, []);
        byMonsterPels.get(largeMonId).push(pelRec);
        if (!bySpeciesPels.has(speciesId)) bySpeciesPels.set(speciesId, []);
        bySpeciesPels.get(speciesId).push(pelRec);
        for (let sec = 0; sec < 3; sec++) {
          for (const [uid, ent] of bySecUid[sec].entries()) {
            if (!allLargeMonsterByUid.has(uid)) allLargeMonsterByUid.set(uid, []);
            allLargeMonsterByUid.get(uid).push({ monster: largeMonId, pelRec, ent });
          }
        }
      } else {
        for (let sec = 0; sec < 3; sec++) {
          for (const [uid, ent] of bySecUid[sec].entries()) {
            if (!nonLargeMonsterByUid.has(uid)) nonLargeMonsterByUid.set(uid, []);
            nonLargeMonsterByUid.get(uid).push({ pelRec, ent });
          }
        }
      }
    }
  }

  monnyanArcCache.arcReadErrors = arcReadErrors.length;
  if (arcReadErrors.length > 0) {
    throw new Error(`readArc failed on ${arcReadErrors.length} ARC file(s); first: ${arcReadErrors[0].relArc}: ${arcReadErrors[0].message}`);
  }

  // 2. Build unified rows for `gu-pel-flags-and-shared-all.tsv`
  const rows = [];
  const stats = {
    pel160FieldsTotal: PEL_160B_SCHEMA.length,
    pel160FieldsC: 0,
    pel160FieldsB: 0,
    pel160FieldsU: 0,
    pel160BytesCovered: 0,
    totalArcsScanned: arcFiles.length,
    arcReadErrors: arcReadErrors.length,
    totalPelFiles,
    pelArcDirCount,
    pelLocArcDirCount,
    pelOtherDirCount,
    totalNonEmPels,
    totalPelEntries,
    pelDupUniqueIdTotal,
    pelDupUniqueIdFiles,
    unresolved371Total: 0,
    resolvedOwnSublimb: 0,
    resolvedOwnOppRole: 0,
    resolvedSiblingVariant: 0,
    resolvedNonEmShared: 0,
    orphanCrossSpeciesCand: 0,
    orphanZeroRomfsHits: 0,
  };

  // Precompute non-code VA sets for anchor & dynamic-ref scans
  const nonCodeCache = new Map();
  const anchorNonCode = collectArm32NonCodeVas(flatBuf, 0x31c000, 0x32b900, off);

  // Section 1: `PEL_160B_FIELD` (all 57 fields = 160 B exhaustive)
  for (let i = 0; i < PEL_160B_SCHEMA.length; i++) {
    const f = PEL_160B_SCHEMA[i];
    stats.pel160BytesCovered += f.size;

    const verifiedVas = [];
    for (const a of f.anchors) {
      const check = verifyPelAnchorInsn(flatBuf, a, f.off, off, anchorNonCode);
      if (!check.ok) {
        throw new Error(`PEL 160B ARM32 anchor verification failed for ${f.name} (+${fmtHex(f.off)}) @ ${fmtHex(a.va)}: ${JSON.stringify(check)}`);
      }
      verifiedVas.push(`${fmtHex(a.va)}(+${a.base + f.off})`);
    }

    let dynNote = '';
    if (f.scanDynamic) {
      const dyn = scanPelDynamicRefs(flatBuf, f.off, f.size, off, nonCodeCache);
      if (dyn.copyHits.length > 0) {
        verifiedVas.push(...dyn.copyHits.map((v) => `copy@${fmtHex(v)}`));
      }
      if (dyn.runtimeHits.length > 0) {
        verifiedVas.push(...dyn.runtimeHits.map((v) => `eval@${fmtHex(v)}`));
      }
      dynNote = `copyWithMask_hits=${dyn.copyHits.length};runtime_eval_hits=${dyn.runtimeHits.length}`;
    }

    if (f.grade === '[C]') stats.pel160FieldsC++;
    else if (f.grade === '[B]') stats.pel160FieldsB++;
    else stats.pel160FieldsU++;

    const sampleVals = [...fieldValSets[i]].slice(0, 8).join(',');
    rows.push({
      record_kind: 'PEL_160B_FIELD',
      key_id: `+${fmtHex(f.off, 2)}..+${fmtHex(f.off + f.size - 1, 2)}`,
      subject: f.name,
      grade: f.grade,
      category: `${f.type}(${f.size}B)`,
      host_arc: 'main.140.flat.bin',
      pel_path: `dataObj+${32 + f.off};param+${64 + f.off};base+${144 + f.off};uEff+${608 + f.off}`,
      pel_section: '-',
      efl_path: '-',
      bone_or_uid: '-',
      params_or_values: sampleVals || '-',
      arm32_vas: verifiedVas.length ? verifiedVas.join(';') : '-',
      notes: dynNote ? `${f.sem} [${dynNote}]` : f.sem,
    });
  }

  // Section 2: `UNRESOLVED_371_REF` (all `pel_resolved == 0` rows from `gu-psl-vfx-events-all.tsv`)
  const unresolvedRows = prevPslRows.filter((r) => String(r.pel_resolved) === '0');
  stats.unresolved371Total = unresolvedRows.length;

  const lookupInPelList = (pelList, uid, preferRole = null, excludeRole = null) => {
    const ordered = [...pelList].sort((a, b) => a.pelPath.localeCompare(b.pelPath, 'en'));
    for (const pelRec of ordered) {
      if (preferRole && pelRec.role !== preferRole) continue;
      if (excludeRole && pelRec.role === excludeRole) continue;
      for (const secTry of [1, 2, 0]) {
        if (pelRec.bySecUid[secTry].has(uid)) {
          return { pelRec, ent: pelRec.bySecUid[secTry].get(uid), sec: secTry };
        }
      }
    }
    return null;
  };

  for (let idx = 0; idx < unresolvedRows.length; idx++) {
    const r = unresolvedRows[idx];
    const mon = (r.monster || '').toLowerCase();
    const species = mon.slice(0, 5);
    const listType = Number(r.pel_list_type);
    const expectedRole = listType === 3 ? 'common' : (listType === 4 ? 'unique' : null);
    const uid = Number(r.pel_unique_id);
    const ownPels = byMonsterPels.get(mon) || [];
    const sibPels = (bySpeciesPels.get(species) || []).filter((p) => p.largeMonId !== mon);

    // Check non-large-monster RomFS PELs (negative control check for every single ref!)
    const nonEmMatches = nonLargeMonsterByUid.get(uid) || [];

    let resClass = '';
    let grade = '[U]';
    let hit = null;
    let extraNote = '';

    // 1) Own-ARC matching-role sub-limb PEL (e.g. Nakarkos `em084_00c_l/r`, `em084_00u_l/r`)
    const ownSub = lookupInPelList(ownPels, uid, expectedRole, null);
    if (ownSub) {
      resClass = 'own_arc_sublimb_pel';
      grade = '[C]';
      hit = ownSub;
      stats.resolvedOwnSublimb++;
      extraNote = `Resolved inside own ${ownSub.pelRec.relArc} matching-role sub-limb PEL (${ownSub.pelRec.pelPath}); unrelated_non_em_same_uid=${nonEmMatches.length}`;
    } else {
      // 2) Own-ARC opposite-role PEL (`common` vs `unique` mismatch / cross-section candidate -> honestly `[B]` pending runtime fallback proof)
      const ownOpp = lookupInPelList(ownPels, uid, null, expectedRole);
      if (ownOpp) {
        resClass = 'own_arc_opposite_role_pel';
        grade = '[B]';
        hit = ownOpp;
        stats.resolvedOwnOppRole++;
        extraNote = `Found in own ${ownOpp.pelRec.relArc} opposite-role PEL (expected ${expectedRole}, found ${ownOpp.pelRec.role} sec=${ownOpp.sec}; runtime cross-role/cross-section fallback unverified -> [B]); unrelated_non_em_same_uid=${nonEmMatches.length}`;
      } else {
        // 3) Same-species sibling variant ARC (`emNNN_00/01/02/04/05`) -> honestly `[B]` template-origin reference (not loaded in single-monster quest)
        const sibHit = lookupInPelList(sibPels, uid, expectedRole, null) || lookupInPelList(sibPels, uid, null, null);
        if (sibHit) {
          resClass = 'sibling_variant_arc_pel';
          grade = '[B]';
          hit = sibHit;
          stats.resolvedSiblingVariant++;
          extraNote = `Matched in same-species sibling variant ${sibHit.pelRec.relArc} (shared PSL template origin; sibling ARC is not loaded in solo base-species quest -> [B]); unrelated_non_em_same_uid=${nonEmMatches.length}`;
        } else if (nonEmMatches.length > 0 && expectedRole === null) {
          // 4) Non-large-monster shared PEL (only if listType is non-monster; recorded honestly)
          const m0 = nonEmMatches[0];
          resClass = 'non_em_shared_pel';
          grade = '[C]';
          hit = { pelRec: m0.pelRec, ent: m0.ent, sec: m0.ent.section };
          stats.resolvedNonEmShared++;
          extraNote = `Resolved in shared RomFS PEL ${m0.pelRec.relArc}`;
        } else {
          // 5) Truly absent from own ARC, sibling variants, AND monster-scoped shared PELs!
          const otherEmCands = (allLargeMonsterByUid.get(uid) || [])
            .filter((x) => x.pelRec.role === expectedRole || !expectedRole);
          if (otherEmCands.length > 0) {
            resClass = 'orphan_cross_species_template';
            grade = '[B]';
            stats.orphanCrossSpeciesCand++;
            const sample = otherEmCands.slice(0, 3).map((x) => `${x.monster}:${x.pelRec.pelPath}->${normPath(x.ent.eflPath)}`).join('; ');
            extraNote = `0 own/sibling/monster-scoped PEL hits (pos-ctrl: scanned ${totalPelFiles} PELs/${totalPelEntries} entries across arc/=${pelArcDirCount}, loc/arc/=${pelLocArcDirCount}; ${nonEmMatches.length} unrelated non-monster PELs share numeric uid in separate namespace); cross-species template candidates (${otherEmCands.length}): ${sample}`;
          } else {
            resClass = 'orphan_zero_romfs_match';
            grade = '[U]';
            stats.orphanZeroRomfsHits++;
            extraNote = `0 hits across all ${totalPelFiles} RomFS PELs (${totalPelEntries} entries); dangling PSL slot`;
          }
        }
      }
    }

    rows.push({
      record_kind: 'UNRESOLVED_371_REF',
      key_id: `ref_${String(idx + 1).padStart(3, '0')}`,
      subject: `${mon}|b${r.bank}:s${r.mot_slot}|ch${r.channel}|f${r.start_frame}-${r.end_frame}`,
      grade,
      category: resClass,
      host_arc: hit ? hit.pelRec.relArc : '-',
      pel_path: hit ? hit.pelRec.pelPath : '-',
      pel_section: hit ? `${hit.sec}(${hit.ent.sectionName})` : '-',
      efl_path: hit ? (normPath(hit.ent.eflPath) || '-') : '-',
      bone_or_uid: `list=${listType}(${r.pel_list_role}):uid=${uid};bone=${hit ? hit.ent.boneId : -1}`,
      params_or_values: hit
        ? `attach=${hit.ent.attachMode};group=${hit.ent.drawGroup};follow=${hit.ent.spaceFollowMode};loop=${hit.ent.loopRepeatMode};kill=${hit.ent.finishKillMode};scale=${hit.ent.scale.map((v) => fmtNum(v, 2)).join(',')};c0=${fmtHex(hit.ent.color0, 8)}`
        : `unrelated_non_em_same_uid_count=${nonEmMatches.length}`,
      arm32_vas: '0x0032682c;0x0031d530',
      notes: extraNote,
    });
  }

  // Section 3: `ROMFS_SHARED_PEL` (complete catalog of all 653 RomFS PEL files across arc/ & loc/arc/)
  allPelFiles.sort((a, b) => a.relArc.localeCompare(b.relArc, 'en') || a.pelPath.localeCompare(b.pelPath, 'en'));
  for (let i = 0; i < allPelFiles.length; i++) {
    const p = allPelFiles[i];
    const dupNote = p.dupUniqueIdCount > 0
      ? `; same_section_dup_uid=${p.dupUniqueIdCount} (${p.dupUniqueIdDetails.slice(0, 6).join(',')}; first-wins lookup)`
      : '';
    rows.push({
      record_kind: 'ROMFS_SHARED_PEL',
      key_id: `pel_${String(i + 1).padStart(3, '0')}`,
      subject: p.dirGroup,
      grade: '[C]',
      category: p.largeMonId ? `large_monster_${p.role}` : `shared_${p.role}`,
      host_arc: p.relArc,
      pel_path: p.pelPath,
      pel_section: `R:${p.ruledCnt}/S:${p.seqCnt}/U:${p.uniqueCnt}`,
      efl_path: `distinct_efl=${p.distinctEfls}`,
      bone_or_uid: `entries=${p.totalEntries}`,
      params_or_values: `efl=${p.eflCnt};est=${p.estCnt};attachModes=[${p.attachModes || '-'}];dup_uid=${p.dupUniqueIdCount}`,
      arm32_vas: '0x003240b0;0x0032682c',
      notes: `Full RomFS PEL container parsed with strict EOF + parsePelBase cross-check (${p.totalEntries} x 160 B records)${dupNote}`,
    });
  }

  return { rows, stats, monnyanArcCache };
}

export const PEL_FLAGS_SHARED_HEADERS = [
  'record_kind',
  'key_id',
  'subject',
  'grade',
  'category',
  'host_arc',
  'pel_path',
  'pel_section',
  'efl_path',
  'bone_or_uid',
  'params_or_values',
  'arm32_vas',
  'notes',
];

// ---------------------------------------------------------------------------
// 4. Target C — Meownster Hunter (`table/MonNyan*`) 11-Format Codec & Exporter
// ---------------------------------------------------------------------------

export const MONNYAN_SCHEMAS = {
  '.mai': {
    cppClass: 'rMonNyanAdventItem / cMonNyanAdventItem',
    typeHash: 0x66d7cd8a,
    readerVa: 0x001bcebc,
    fileStride: 36,
    objSize: 40,
    parseRow(buf, pos) {
      const mItemId = [];
      for (let i = 0; i < 9; i++) mItemId.push(buf.readUInt32LE(pos + i * 4));
      return { mItemId };
    },
    writeRow(buf, pos, row) {
      for (let i = 0; i < 9; i++) buf.writeUInt32LE(row.mItemId[i] >>> 0, pos + i * 4);
    },
    summarize(row) {
      return { primaryId: String(row.mItemId[0]), summary: `mItemId=[${row.mItemId.join(',')}]` };
    },
  },
  '.mcn': {
    cppClass: 'rMonNyanCirclePattern / cMonNyanCirclePattern',
    typeHash: 0x7f416ce5,
    readerVa: 0x001bd7a8,
    fileStride: 60,
    objSize: 56,
    parseRow(buf, pos) {
      const mSize = [buf.readUInt32LE(pos), buf.readUInt32LE(pos + 4), buf.readUInt32LE(pos + 8)];
      const mPosTbl00 = [];
      for (let i = 0; i < 3; i++) {
        mPosTbl00.push([buf.readFloatLE(pos + 12 + i * 8), buf.readFloatLE(pos + 16 + i * 8)]);
      }
      const mPosTbl01 = [];
      for (let i = 0; i < 3; i++) {
        mPosTbl01.push([buf.readFloatLE(pos + 36 + i * 8), buf.readFloatLE(pos + 40 + i * 8)]);
      }
      return { mSize, mPosTbl00, mPosTbl01 };
    },
    writeRow(buf, pos, row) {
      for (let i = 0; i < 3; i++) buf.writeUInt32LE(row.mSize[i] >>> 0, pos + i * 4);
      for (let i = 0; i < 3; i++) {
        buf.writeFloatLE(row.mPosTbl00[i][0], pos + 12 + i * 8);
        buf.writeFloatLE(row.mPosTbl00[i][1], pos + 16 + i * 8);
      }
      for (let i = 0; i < 3; i++) {
        buf.writeFloatLE(row.mPosTbl01[i][0], pos + 36 + i * 8);
        buf.writeFloatLE(row.mPosTbl01[i][1], pos + 40 + i * 8);
      }
    },
    summarize(row) {
      const p0 = row.mPosTbl00.map((p) => `(${fmtNum(p[0], 1)},${fmtNum(p[1], 1)})`).join(',');
      const p1 = row.mPosTbl01.map((p) => `(${fmtNum(p[0], 1)},${fmtNum(p[1], 1)})`).join(',');
      return { primaryId: row.mSize.join('/'), summary: `mSize=[${row.mSize.join(',')}];p00=[${p0}];p01=[${p1}]` };
    },
  },
  '.mcm': {
    cppClass: 'rMonNyanCommonMaterial / cMonNyanCommonMaterial',
    typeHash: 0x117d7cd0,
    readerVa: 0x001bdf50,
    fileStride: 12,
    objSize: 16,
    parseRow(buf, pos) {
      return {
        mLow: buf.readUInt32LE(pos),
        mHigh: buf.readUInt32LE(pos + 4),
        mLvG: buf.readUInt32LE(pos + 8),
      };
    },
    writeRow(buf, pos, row) {
      buf.writeUInt32LE(row.mLow >>> 0, pos);
      buf.writeUInt32LE(row.mHigh >>> 0, pos + 4);
      buf.writeUInt32LE(row.mLvG >>> 0, pos + 8);
    },
    summarize(row) {
      return { primaryId: String(row.mLow), summary: `mLow=${row.mLow};mHigh=${row.mHigh};mLvG=${row.mLvG}` };
    },
  },
  '.mex': {
    cppClass: 'rMonNyanExp / cMonNyanExp',
    typeHash: 0x19c994c4,
    readerVa: 0x001be540,
    fileStride: 7,
    objSize: 12,
    parseRow(buf, pos) {
      return {
        mExp: buf.readUInt16LE(pos),
        mColorBonus: buf.readUInt8(pos + 2),
        mHighRankBonus: buf.readUInt8(pos + 3),
        mGRankBonus: buf.readUInt8(pos + 4),
        mTension: buf.readInt16LE(pos + 5),
      };
    },
    writeRow(buf, pos, row) {
      buf.writeUInt16LE(row.mExp & 0xffff, pos);
      buf.writeUInt8(row.mColorBonus & 0xff, pos + 2);
      buf.writeUInt8(row.mHighRankBonus & 0xff, pos + 3);
      buf.writeUInt8(row.mGRankBonus & 0xff, pos + 4);
      buf.writeInt16LE(row.mTension, pos + 5);
    },
    summarize(row) {
      return {
        primaryId: String(row.mExp),
        summary: `mExp=${row.mExp};mColorBonus=${row.mColorBonus};mHighRankBonus=${row.mHighRankBonus};mGRankBonus=${row.mGRankBonus};mTension=${row.mTension}`,
      };
    },
  },
  '.mla': {
    cppClass: 'rMonNyanLotAdvent / cMonNyanLotAdvent',
    typeHash: 0x7d025838,
    readerVa: 0x001bedfc,
    fileStride: 9,
    objSize: 16,
    parseRow(buf, pos) {
      const mPoint = [];
      for (let i = 0; i < 9; i++) mPoint.push(buf.readUInt8(pos + i));
      return { mPoint };
    },
    writeRow(buf, pos, row) {
      for (let i = 0; i < 9; i++) buf.writeUInt8(row.mPoint[i] & 0xff, pos + i);
    },
    summarize(row) {
      const total = row.mPoint.reduce((a, b) => a + b, 0);
      return { primaryId: String(total), summary: `mPoint=[${row.mPoint.join(',')}];sum=${total}` };
    },
  },
  '.mlc': {
    cppClass: 'rMonNyanLotCommon / cMonNyanLotCommon',
    typeHash: 0x2a68813f,
    readerVa: 0x001bf920,
    fileStride: 9,
    objSize: 16,
    parseRow(buf, pos) {
      return {
        mRare: [buf.readUInt8(pos), buf.readUInt8(pos + 1), buf.readUInt8(pos + 2)],
        mWarning: [buf.readUInt8(pos + 3), buf.readUInt8(pos + 4), buf.readUInt8(pos + 5)],
        mSecond: [buf.readUInt8(pos + 6), buf.readUInt8(pos + 7), buf.readUInt8(pos + 8)],
      };
    },
    writeRow(buf, pos, row) {
      for (let i = 0; i < 3; i++) buf.writeUInt8(row.mRare[i] & 0xff, pos + i);
      for (let i = 0; i < 3; i++) buf.writeUInt8(row.mWarning[i] & 0xff, pos + 3 + i);
      for (let i = 0; i < 3; i++) buf.writeUInt8(row.mSecond[i] & 0xff, pos + 6 + i);
    },
    summarize(row) {
      return {
        primaryId: String(row.mRare[0]),
        summary: `mRare=[${row.mRare.join(',')}];mWarning=[${row.mWarning.join(',')}];mSecond=[${row.mSecond.join(',')}]`,
      };
    },
  },
  '.mle': {
    cppClass: 'rMonNyanLotEnemy / cMonNyanLotEnemy',
    typeHash: 0x4a91ddb9,
    readerVa: 0x001c0e4c,
    fileStride: 84,
    objSize: 88,
    parseRow(buf, pos) {
      const slots = [];
      for (let i = 0; i < 6; i++) {
        const o = pos + i * 14;
        slots.push({
          mEmId: buf.readUInt32LE(o),
          mAdvLv: buf.readUInt32LE(o + 4),
          mColor: buf.readUInt32LE(o + 8),
          mAppearRank: buf.readUInt8(o + 12),
          mPoint: buf.readUInt8(o + 13),
        });
      }
      return { slots };
    },
    writeRow(buf, pos, row) {
      for (let i = 0; i < 6; i++) {
        const o = pos + i * 14;
        const s = row.slots[i];
        buf.writeUInt32LE(s.mEmId >>> 0, o);
        buf.writeUInt32LE(s.mAdvLv >>> 0, o + 4);
        buf.writeUInt32LE(s.mColor >>> 0, o + 8);
        buf.writeUInt8(s.mAppearRank & 0xff, o + 12);
        buf.writeUInt8(s.mPoint & 0xff, o + 13);
      }
    },
    summarize(row) {
      const ids = row.slots.map((s) => s.mEmId);
      const summary = row.slots.map((s, i) => `s${i}:em=${s.mEmId}/lv=${s.mAdvLv}/col=${s.mColor}/rk=${s.mAppearRank}/pt=${s.mPoint}`).join(';');
      return { primaryId: ids.join(','), summary };
    },
  },
  '.mri': {
    cppClass: 'rMonNyanReward / cMonNyanReward',
    typeHash: 0x64844d84,
    readerVa: 0x001c2364,
    fileStride: 36,
    objSize: 40,
    parseRow(buf, pos) {
      const slots = [];
      for (let i = 0; i < 6; i++) {
        const o = pos + i * 6;
        slots.push({
          mItemId: buf.readUInt32LE(o),
          mItemNum: buf.readUInt8(o + 4),
          mPer: buf.readUInt8(o + 5),
        });
      }
      return { slots };
    },
    writeRow(buf, pos, row) {
      for (let i = 0; i < 6; i++) {
        const o = pos + i * 6;
        const s = row.slots[i];
        buf.writeUInt32LE(s.mItemId >>> 0, o);
        buf.writeUInt8(s.mItemNum & 0xff, o + 4);
        buf.writeUInt8(s.mPer & 0xff, o + 5);
      }
    },
    summarize(row) {
      const summary = row.slots.filter((s) => s.mItemId > 0 || s.mPer > 0)
        .map((s, i) => `s${i}:id=${s.mItemId}x${s.mItemNum}@${s.mPer}%`).join(';') || 'empty';
      return { primaryId: String(row.slots[0].mItemId), summary };
    },
  },
  '.mre': {
    cppClass: 'rMonNyanRewardEnemy / cMonNyanRewardEnemy',
    typeHash: 0x36c909fd,
    readerVa: 0x001c3abc,
    fileStride: 58,
    objSize: 68,
    parseRow(buf, pos) {
      const mEmId = buf.readUInt32LE(pos);
      const readTier = (base) => {
        const arr = [];
        for (let i = 0; i < 3; i++) {
          const o = base + i * 6;
          arr.push({
            id: buf.readUInt32LE(o),
            num: buf.readUInt8(o + 4),
            per: buf.readUInt8(o + 5),
          });
        }
        return arr;
      };
      return {
        mEmId,
        low: readTier(pos + 4),
        high: readTier(pos + 22),
        lvG: readTier(pos + 40),
      };
    },
    writeRow(buf, pos, row) {
      buf.writeUInt32LE(row.mEmId >>> 0, pos);
      const writeTier = (base, arr) => {
        for (let i = 0; i < 3; i++) {
          const o = base + i * 6;
          buf.writeUInt32LE(arr[i].id >>> 0, o);
          buf.writeUInt8(arr[i].num & 0xff, o + 4);
          buf.writeUInt8(arr[i].per & 0xff, o + 5);
        }
      };
      writeTier(pos + 4, row.low);
      writeTier(pos + 22, row.high);
      writeTier(pos + 40, row.lvG);
    },
    summarize(row) {
      const fmtTier = (arr) => arr.map((s) => `${s.id}x${s.num}@${s.per}%`).join(',');
      return {
        primaryId: String(row.mEmId),
        summary: `mEmId=${row.mEmId};Low=[${fmtTier(row.low)}];High=[${fmtTier(row.high)}];LvG=[${fmtTier(row.lvG)}]`,
      };
    },
  },
  '.mrs': {
    cppClass: 'rMonNyanRewardSecret / cMonNyanRewardSecret',
    typeHash: 0x626bc4d6,
    readerVa: 0x001c494c,
    fileStride: 12,
    objSize: 16,
    parseRow(buf, pos) {
      return {
        mLow: buf.readUInt32LE(pos),
        mHigh: buf.readUInt32LE(pos + 4),
        mLvG: buf.readUInt32LE(pos + 8),
      };
    },
    writeRow(buf, pos, row) {
      buf.writeUInt32LE(row.mLow >>> 0, pos);
      buf.writeUInt32LE(row.mHigh >>> 0, pos + 4);
      buf.writeUInt32LE(row.mLvG >>> 0, pos + 8);
    },
    summarize(row) {
      return { primaryId: String(row.mLow), summary: `mLow=${row.mLow};mHigh=${row.mHigh};mLvG=${row.mLvG}` };
    },
  },
  '.mvp': {
    cppClass: 'rMonNyanVillagePoint / cMonNyanVillagePoint',
    typeHash: 0x041925d7,
    readerVa: 0x001c4fac,
    fileStride: 12,
    objSize: 16,
    parseRow(buf, pos) {
      const mPoint = [];
      for (let i = 0; i < 6; i++) mPoint.push(buf.readUInt16LE(pos + i * 2));
      return { mPoint };
    },
    writeRow(buf, pos, row) {
      for (let i = 0; i < 6; i++) buf.writeUInt16LE(row.mPoint[i] & 0xffff, pos + i * 2);
    },
    summarize(row) {
      return { primaryId: String(row.mPoint[0]), summary: `mPoint=[${row.mPoint.join(',')}]` };
    },
  },
};

export const MONNYAN_TYPE_HASH_TO_EXT = new Map(
  Object.entries(MONNYAN_SCHEMAS).map(([ext, s]) => [s.typeHash >>> 0, ext]),
);

export function parseMonNyanFile(ext, input, label = '<monnyan>') {
  const normExt = ext.toLowerCase();
  const schema = MONNYAN_SCHEMAS[normExt];
  if (!schema) throw new Error(`${label}: unsupported MonNyan extension ${JSON.stringify(ext)}`);
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (buf.length < 8) {
    throw new Error(`${label}: buffer too small (${buf.length} B) for 8 B MonNyan header`);
  }
  const version = buf.readFloatLE(0);
  if (version !== 1.0) {
    throw new Error(`${label}: unsupported MonNyan version ${version} (expected 1.0)`);
  }
  const count = buf.readUInt32LE(4);
  const expectedSize = 8 + count * schema.fileStride;
  if (buf.length !== expectedSize) {
    throw new Error(`${label}: exact EOF mismatch (${buf.length} B != 8 + ${count} * ${schema.fileStride} = ${expectedSize} B)`);
  }
  const rows = [];
  for (let i = 0; i < count; i++) {
    rows.push(schema.parseRow(buf, 8 + i * schema.fileStride));
  }
  return {
    ext: normExt,
    cppClass: schema.cppClass,
    readerVa: schema.readerVa,
    fileStride: schema.fileStride,
    objSize: schema.objSize,
    version,
    count,
    rows,
  };
}

export function serializeMonNyanFile(ext, parsed) {
  const normExt = ext.toLowerCase();
  const schema = MONNYAN_SCHEMAS[normExt];
  if (!schema) throw new Error(`serializeMonNyanFile: unsupported extension ${JSON.stringify(ext)}`);
  const count = parsed.rows.length;
  const out = Buffer.alloc(8 + count * schema.fileStride, 0);
  out.writeFloatLE(parsed.version ?? 1.0, 0);
  out.writeUInt32LE(count >>> 0, 4);
  for (let i = 0; i < count; i++) {
    schema.writeRow(out, 8 + i * schema.fileStride, parsed.rows[i]);
  }
  return out;
}

function scanAllRomfsMonNyanArcs(romfsDir) {
  const arcFiles = walkArcFiles(romfsDir);
  const positiveCtrlOtomoNyanArcs = [];
  const facilityMonnyanArcs = [];
  const embeddedMonnyanEntries = [];
  const arcReadErrors = [];

  for (const arcPath of arcFiles) {
    const relArc = normPath(path.relative(romfsDir, arcPath));
    const arcBuf = fs.readFileSync(arcPath);
    let arc;
    try {
      arc = readArc(arcBuf, relArc);
    } catch (err) {
      arcReadErrors.push({ relArc, message: err.message });
      continue;
    }
    const baseArcName = path.basename(relArc);
    if (/otomo|nyan/i.test(baseArcName)) {
      positiveCtrlOtomoNyanArcs.push(relArc);
    }
    if (/monnyan/i.test(baseArcName)) {
      let binaryTableHits = 0;
      const typeCounts = new Map();
      for (const e of arc.entries) {
        const th = e.typeHash >>> 0;
        const h = fmtHex(th, 8);
        typeCounts.set(h, (typeCounts.get(h) || 0) + 1);
        if (MONNYAN_TYPE_HASH_TO_EXT.has(th) || /\.(mai|mcn|mcm|mex|mla|mlc|mle|mri|mre|mrs|mvp)$/i.test(e.name)) {
          binaryTableHits++;
        }
      }
      facilityMonnyanArcs.push({
        file: relArc,
        entryCount: arc.entries.length,
        binaryTableHits,
        types: [...typeCounts.entries()].map(([k, v]) => `${k}:${v}`).join(','),
      });
    }
    for (const e of arc.entries) {
      const th = e.typeHash >>> 0;
      const np = normPath(e.name);
      if (MONNYAN_TYPE_HASH_TO_EXT.has(th) || /(?:^|\/)MonNyan[^/]*$/i.test(np)) {
        const raw = inflateEntry(arcBuf, e, `${relArc}:${np}`);
        embeddedMonnyanEntries.push({
          relArc,
          entryPath: np,
          typeHash: th,
          ext: MONNYAN_TYPE_HASH_TO_EXT.get(th) || path.extname(np).toLowerCase() || '',
          size: raw.length,
          sha256: sha256Hex(raw),
        });
      }
    }
  }
  if (arcReadErrors.length > 0) {
    throw new Error(`MonNyan ARC audit failed on ${arcReadErrors.length} ARC(s); first: ${arcReadErrors[0].relArc}: ${arcReadErrors[0].message}`);
  }
  return {
    totalArcsScanned: arcFiles.length,
    arcReadErrors: arcReadErrors.length,
    positiveCtrlOtomoNyanArcs,
    facilityMonnyanArcs,
    embeddedMonnyanEntries,
  };
}

export function extractMonNyanTables(romfsDir, { arcScanCache = null } = {}) {
  // 1. Read English GMD locale names (`eng/table/Lb_MonnyanMsg_eng.gmd`, 0 kana)
  const gmdPath = path.join(romfsDir, 'eng', 'table', 'Lb_MonnyanMsg_eng.gmd');
  let localesEn = ['Forest', 'Wetlands', 'Desert', 'Tundra', 'Coast', 'Volcano'];
  let gmdVerified = 0;
  if (fs.existsSync(gmdPath)) {
    const gmd = readGmd(fs.readFileSync(gmdPath), 'Lb_MonnyanMsg_eng.gmd');
    const byLabel = new Map();
    for (let i = 0; i < Math.min(gmd.labels.length, gmd.strings.length); i++) {
      byLabel.set(gmd.labels[i], gmd.strings[i]);
    }
    const keys = ['ForestArea', 'SwampArea', 'DesertArea', 'SnowArea', 'BeachArea', 'VolcanoArea'];
    const extracted = keys.map((k) => byLabel.get(k));
    if (extracted.every((s) => typeof s === 'string' && s.length > 0 && !KANA_RE.test(s))) {
      localesEn = extracted;
      gmdVerified = 1;
    }
  }

  // 2. Parse + byte-exact round-trip ALL `table/MonNyan*` files and record SHA-256 + per-extension stats
  const tableDir = path.join(romfsDir, 'table');
  const files = fs.readdirSync(tableDir)
    .filter((f) => /^MonNyan/i.test(f))
    .sort((a, b) => a.localeCompare(b, 'en'));

  const tableByStem = new Map();
  const byExt = {};
  for (const [ext, schema] of Object.entries(MONNYAN_SCHEMAS)) {
    byExt[ext] = {
      ext,
      cppClass: schema.cppClass,
      typeHash: fmtHex(schema.typeHash, 8),
      readerVa: fmtHex(schema.readerVa, 8),
      fileStride: schema.fileStride,
      objSize: schema.objSize,
      files: 0,
      rows: 0,
      fileNames: [],
    };
  }

  const rows = [];
  const stats = {
    filesTotal: files.length,
    formatsCovered: new Set(),
    roundTripPass: 0,
    exactEofPass: 0,
    totalRows: 0,
    gmdVerified,
    localesEn,
    byExt,
    arcAudit: null,
  };

  const ranks = ['Low', 'High', 'G'];

  for (const fname of files) {
    const ext = path.extname(fname).toLowerCase();
    const rawBuf = fs.readFileSync(path.join(tableDir, fname));
    const parsed = parseMonNyanFile(ext, rawBuf, fname);
    const rebuilt = serializeMonNyanFile(ext, parsed);
    const rtOk = Buffer.compare(rawBuf, rebuilt) === 0;
    if (!rtOk) {
      throw new Error(`MonNyan round-trip mismatch on ${fname}`);
    }
    const stem = path.basename(fname, ext).toLowerCase();
    tableByStem.set(stem, { fname, ext, sha256: sha256Hex(rawBuf), size: rawBuf.length });

    stats.formatsCovered.add(ext);
    stats.exactEofPass++;
    stats.roundTripPass++;
    byExt[ext].files++;
    byExt[ext].rows += parsed.rows.length;
    byExt[ext].fileNames.push(fname);

    const schema = MONNYAN_SCHEMAS[ext];
    for (let i = 0; i < parsed.rows.length; i++) {
      const r = parsed.rows[i];
      const { primaryId, summary } = schema.summarize(r);
      let localeEn = '-';
      let rankTier = '-';
      if ((ext === '.mla' || ext === '.mrs') && parsed.rows.length === 6) {
        localeEn = localesEn[i] || '-';
      } else if (ext === '.mai' && parsed.rows.length === 18) {
        rankTier = ranks[Math.floor(i / 6)] || '-';
        localeEn = localesEn[i % 6] || '-';
      } else if (ext === '.mex' && parsed.rows.length === 3) {
        rankTier = `tier_${i}`;
      }
      stats.totalRows++;
      rows.push({
        file_name: fname,
        ext,
        cpp_class: parsed.cppClass,
        reader_va: fmtHex(parsed.readerVa, 8),
        file_size_bytes: rawBuf.length,
        record_count: parsed.count,
        record_stride: parsed.fileStride,
        obj_size_bytes: parsed.objSize,
        exact_eof: 1,
        roundtrip_match: 1,
        row_idx: i,
        locale_en: localeEn,
        rank_or_tier: rankTier,
        primary_id: primaryId,
        fields_summary: summary,
        grade: '[C]',
      });
    }
  }

  // 3. Full-RomFS ARC audit (all `.arc` files across `arc/`, `loc/arc/`, `<lang>/arc/...`) with positive control
  const rawAudit = arcScanCache || scanAllRomfsMonNyanArcs(romfsDir);
  const embeddedByArc = {};
  let embeddedByteExactMatches = 0;
  const embeddedDetails = [];
  for (const ent of rawAudit.embeddedMonnyanEntries) {
    const stem = path.basename(ent.entryPath).replace(/\.[^.]+$/, '').toLowerCase();
    const disk = tableByStem.get(stem) || null;
    const byteExact = Boolean(disk && disk.sha256 === ent.sha256 && disk.size === ent.size);
    if (byteExact) embeddedByteExactMatches++;
    embeddedByArc[ent.relArc] = (embeddedByArc[ent.relArc] || 0) + 1;
    embeddedDetails.push({
      relArc: ent.relArc,
      entryPath: ent.entryPath,
      ext: ent.ext,
      typeHash: fmtHex(ent.typeHash, 8),
      byteExact,
    });
  }
  stats.arcAudit = {
    totalArcsScanned: rawAudit.totalArcsScanned,
    arcReadErrors: rawAudit.arcReadErrors,
    positiveCtrlOtomoNyanArcCount: rawAudit.positiveCtrlOtomoNyanArcs.length,
    positiveCtrlOtomoNyanArcs: rawAudit.positiveCtrlOtomoNyanArcs,
    facilityMonnyanArcCount: rawAudit.facilityMonnyanArcs.length,
    facilityMonnyanArcs: rawAudit.facilityMonnyanArcs,
    embeddedMonnyanTotal: embeddedDetails.length,
    embeddedByteExactMatches,
    embeddedByArc,
  };

  return {
    rows,
    stats: {
      ...stats,
      formatsCovered: [...stats.formatsCovered].sort(),
      formatsCount: stats.formatsCovered.size,
    },
  };
}

export const MONNYAN_HEADERS = [
  'file_name',
  'ext',
  'cpp_class',
  'reader_va',
  'file_size_bytes',
  'record_count',
  'record_stride',
  'obj_size_bytes',
  'exact_eof',
  'roundtrip_match',
  'row_idx',
  'locale_en',
  'rank_or_tier',
  'primary_id',
  'fields_summary',
  'grade',
];

// ---------------------------------------------------------------------------
// 5. Strict GFM §4.10 Table Validator (exported for doc gates & selftest)
// ---------------------------------------------------------------------------

export function validateGfmTablesStrict(markdown) {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const issues = [];
  let inFence = false;
  let tableExpectedCols = null;

  const countGfmCells = (line) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith('|') || !trimmed.endsWith('|')) return null;
    // Per GFM §4.10, pipe splitting happens BEFORE inline code spans:
    // an unescaped `|` even inside backticks splits table cells!
    const inner = trimmed.slice(1, -1);
    let cells = 1;
    for (let i = 0; i < inner.length; i++) {
      if (inner[i] === '\\' && i + 1 < inner.length && inner[i + 1] === '|') {
        i++;
        continue;
      }
      if (inner[i] === '|') cells++;
    }
    return cells;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      tableExpectedCols = null;
      continue;
    }
    if (inFence) continue;
    const cols = countGfmCells(line);
    if (cols === null) {
      tableExpectedCols = null;
      continue;
    }
    if (tableExpectedCols === null) {
      // Header row; confirm next line is separator
      const nextCols = i + 1 < lines.length ? countGfmCells(lines[i + 1]) : null;
      if (nextCols !== null && /^\s*\|[\s:|-]+\|\s*$/.test(lines[i + 1])) {
        tableExpectedCols = cols;
        if (nextCols !== cols) {
          issues.push({ line: i + 2, expected: cols, actual: nextCols });
        }
      }
    } else if (cols !== tableExpectedCols) {
      issues.push({ line: i + 1, expected: tableExpectedCols, actual: cols });
    }
  }
  return { ok: issues.length === 0, issues };
}

// ---------------------------------------------------------------------------
// 6. Zero-Retail Self-Test (`--selftest`)
// ---------------------------------------------------------------------------

function encBranch(fromVa, toVa, link = false, cond = 0xe) {
  const delta = ((toVa - (fromVa + 8)) >> 2) & 0xffffff;
  return (((cond & 0xf) << 28) | (link ? 0x0b000000 : 0x0a000000) | delta) >>> 0;
}

function assert(cond, msg) {
  if (!cond) throw new Error(`SELFTEST FAILED: ${msg}`);
}

function buildSyntheticPelBuffer(entriesSec0, entriesSec1, entriesSec2, { badMagic = false, badVer = false, trailByte = false } = {}) {
  const chunks = [];
  const hdr = Buffer.alloc(8);
  hdr.write(badMagic ? 'BAD\0' : PEL_MAGIC, 0, 'latin1');
  hdr.writeUInt32LE(badVer ? 99 : PEL_VERSION, 4);
  chunks.push(hdr);

  for (const secList of [entriesSec0, entriesSec1, entriesSec2]) {
    const cnt = Buffer.alloc(4);
    cnt.writeUInt32LE(secList.length, 0);
    chunks.push(cnt);
    for (const ent of secList) {
      const p1 = Buffer.from(`${ent.eflPath}\0`, 'latin1');
      const p2 = Buffer.from(`${ent.ccPath || '-'}\0`, 'latin1');
      const raw160 = Buffer.alloc(PEL_STRUCT_SIZE, 0);
      raw160.writeFloatLE(ent.scale ?? 1.0, 0x20);
      raw160.writeFloatLE(ent.scale ?? 1.0, 0x24);
      raw160.writeFloatLE(ent.scale ?? 1.0, 0x28);
      raw160.writeUInt16LE(ent.uniqueId ?? 0xffff, 0x30);
      raw160.writeInt16LE(ent.boneId ?? -1, 0x32);
      raw160.writeUInt8(ent.attachMode ?? 3, 0x36);
      raw160.writeUInt8(ent.drawGroup ?? 4, 0x37);
      raw160.writeUInt8(ent.loopRepeatMode ?? 0, 0x3a);
      raw160.writeUInt8(ent.finishKillMode ?? 0, 0x3b);
      raw160.writeUInt8(ent.axisZeroClampMode ?? 3, 0x3c);
      raw160.writeUInt8(ent.resKindCode ?? 0, 0x3d);
      raw160.writeUInt8(ent.axisAlignDir ?? 6, 0x3e);
      raw160.writeUInt16LE(ent.fadeOutFrames ?? 0, 0x46);
      raw160.writeInt32LE(ent.param48 ?? -1, 0x48);
      raw160.writeInt32LE(ent.param4c ?? -1, 0x4c);
      raw160.writeFloatLE(ent.cullDist ?? 900.0, 0x58);
      raw160.writeUInt32LE(ent.color0 ?? 0xff000000, 0x60);
      raw160.writeFloatLE(ent.color0BlendWeight ?? 0.5, 0x68);
      raw160.writeFloatLE(1.0, 0x78);
      raw160.writeFloatLE(1.0, 0x7c);
      raw160.writeUInt16LE(ent.cameraSlotMask ?? 1, 0x86);
      raw160.writeUInt32LE(0xffffffff, 0x8c);
      raw160.writeUInt32LE(0xffffffff, 0x90);
      raw160.writeUInt32LE(0xffffffff, 0x94);
      raw160.writeUInt32LE(0xffffffff, 0x98);
      raw160.writeFloatLE(ent.speedOrRateScale ?? 1.0, 0x9c);
      chunks.push(Buffer.from([p1.length]), p1, Buffer.from([p2.length]), p2, raw160);
    }
  }
  if (trailByte) chunks.push(Buffer.from([0xaa]));
  return Buffer.concat(chunks);
}

export function runSelftest() {
  let checks = 0;

  // 1. Float / TSV hygiene fail-closed checks (including embedded composite `-0.0` interception)
  assert(fmtNum(-0.0, 3) === '0', 'fmtNum(-0.0) must normalize to 0');
  assert(fmtNum(-0.00001, 3) === '0', 'fmtNum(-0.00001) must normalize to 0');
  assert(formatTsvStrict(['a'], [{ a: '(-0.0,1.0)' }]) === 'a\n(0.0,1.0)\n', 'sanitizeCell must normalize embedded (-0.0,1.0)');
  assert(formatTsvStrict(['a'], [{ a: 'scale=-0.00;id=f0-0;v=-0.5' }]) === 'a\nscale=0.00;id=f0-0;v=-0.5\n', 'sanitizeCell must normalize -0.00 while preserving f0-0 and -0.5');
  let threw = false;
  try { fmtNum(Number.NaN, 2); } catch { threw = true; }
  assert(threw, 'fmtNum(NaN) must fail closed');
  threw = false;
  try { formatTsvStrict(['a'], [{ a: 'bad\u3042text' }]); } catch { threw = true; }
  assert(threw, 'formatTsvStrict must reject Japanese kana');
  checks += 6;

  // 2. Synthetic ARM32 DTI (>240 B prologue lookback + inline literal pool branch skip + [sp, #0x1c] stack spill)
  const off = FLAT_VA_BIAS;
  const synBuf = Buffer.alloc(0x8000, 0);
  const synDtiRegVa = 0x1000;
  const synBaseDti = 0x5000;
  const synSubDti = 0x5040;
  const synPoolDti = 0x5080;
  const synBaseNameVa = 0x4100;
  const synSubNameVa = 0x4140;
  const synPoolNameVa = 0x4180;
  const synGotBaseVa = 0x4800;
  const synGotSubVa = 0x4804;
  const synGotPoolVa = 0x4808;
  synBuf.write('uShellEmBase00\0', synBaseNameVa + off, 'latin1');
  synBuf.write('uShellEm999_sp_00\0', synSubNameVa + off, 'latin1');
  synBuf.write('uShellEm999_pool_01\0', synPoolNameVa + off, 'latin1');
  synBuf.writeUInt32LE(synBaseDti, synGotBaseVa + off);
  synBuf.writeUInt32LE(synSubDti, synGotSubVa + off);
  synBuf.writeUInt32LE(synPoolDti, synGotPoolVa + off);

  // Static-init function at 0x0400 with >240 B table init, stack spill `[sp, #0x1c]`, and inline literal pool `b` jump
  const initVa = 0x0400;
  synBuf.writeUInt32LE(0xe92d4070, initVa + off); // push {r4, r5, r6, lr}
  const litBaseGotVa = 0x0580;
  const litSubGotVa = 0x0584;
  const litSubNameVa = 0x0588;
  const litPoolGotVa = 0x058c;
  const litPoolNameVa = 0x0590;
  synBuf.writeUInt32LE((synGotBaseVa - (0x0408 + 8)) >>> 0, litBaseGotVa + off);
  synBuf.writeUInt32LE((synGotSubVa - (0x0508 + 8)) >>> 0, litSubGotVa + off);
  synBuf.writeUInt32LE((synSubNameVa - (0x0514 + 8)) >>> 0, litSubNameVa + off);
  synBuf.writeUInt32LE((synGotPoolVa - (0x05c0 + 8)) >>> 0, litPoolGotVa + off);
  synBuf.writeUInt32LE((synPoolNameVa - (0x05c4 + 8)) >>> 0, litPoolNameVa + off);
  // 0x0404: ldr r0, [pc, #(0x580 - 0x40c)]
  synBuf.writeUInt32LE((0xe59f0000 | (litBaseGotVa - (0x0404 + 8))) >>> 0, 0x0404 + off);
  // 0x0408: ldr r5, [pc, r0] -> r5 = synBaseDti
  synBuf.writeUInt32LE(0xe79f5000, 0x0408 + off);
  // 0x040c: str r5, [sp, #+0x1c] (stack spill of parent DTI!)
  synBuf.writeUInt32LE(0xe58d501c, 0x040c + off);
  // Fill 0x0410..0x04fc with NOPs (236 B gap)
  for (let p = 0x0410; p < 0x0500; p += 4) synBuf.writeUInt32LE(0xe1a00000, p + off);
  // 0x0504: ldr r0, [pc, #(0x584 - 0x50c)]
  synBuf.writeUInt32LE((0xe59f0000 | (litSubGotVa - (0x0504 + 8))) >>> 0, 0x0504 + off);
  // 0x0508: ldr r0, [pc, r0] -> r0 = synSubDti
  synBuf.writeUInt32LE(0xe79f0000, 0x0508 + off);
  // 0x050c: mov r2, r5
  synBuf.writeUInt32LE(0xe1a02005, 0x050c + off);
  // 0x0510: ldr r1, [pc, #(0x588 - 0x518)]
  synBuf.writeUInt32LE((0xe59f1000 | (litSubNameVa - (0x0510 + 8))) >>> 0, 0x0510 + off);
  // 0x0514: add r1, pc, r1 -> r1 = synSubNameVa
  synBuf.writeUInt32LE(0xe08f1001, 0x0514 + off);
  // 0x0518: movw r3, #0x1680
  synBuf.writeUInt32LE(0xe3013680, 0x0518 + off);
  // 0x051c: bl synDtiRegVa
  synBuf.writeUInt32LE(encBranch(0x051c, synDtiRegVa, true), 0x051c + off);
  // Preload r0/r1 BEFORE inline literal pool and branch over pool (`0x0530..0x05bc`) to `0x05c0`!
  synBuf.writeUInt32LE((0xe59f0000 | (litPoolGotVa - (0x0520 + 8))) >>> 0, 0x0520 + off);
  synBuf.writeUInt32LE((0xe59f1000 | (litPoolNameVa - (0x0524 + 8))) >>> 0, 0x0524 + off);
  synBuf.writeUInt32LE(0xe59d401c, 0x0528 + off); // ldr r4, [sp, #+0x1c] (reload spilled parent!)
  synBuf.writeUInt32LE(0xe1a02004, 0x052c + off); // mov r2, r4
  synBuf.writeUInt32LE(encBranch(0x0530, 0x05c0, false), 0x0530 + off); // b 0x05c0 (skip pool!)
  // Fill 0x0534..0x057c with poison words that would clobber r0/r1 if executed linearly
  for (let p = 0x0534; p < 0x0580; p += 4) synBuf.writeUInt32LE(0xe3a00000, p + off); // mov r0, #0
  // 0x05c0: ldr r0, [pc, r0]; add r1, pc, r1; movw r3, #0x40; bl synDtiRegVa; pop {r4,r5,r6,pc}
  synBuf.writeUInt32LE(0xe79f0000, 0x05c0 + off);
  synBuf.writeUInt32LE(0xe08f1001, 0x05c4 + off);
  synBuf.writeUInt32LE(0xe3003040, 0x05c8 + off);
  synBuf.writeUInt32LE(encBranch(0x05cc, synDtiRegVa, true), 0x05cc + off);
  synBuf.writeUInt32LE(0xe8bd8070, 0x05d0 + off);

  const synDtis = extractAllDtisFromFlat(synBuf, { textStart: 0x0100, textEnd: 0x2000, dtiRegVa: synDtiRegVa, off });
  const gotSub = synDtis.get(synSubDti);
  assert(gotSub && gotSub.name === 'uShellEm999_sp_00', 'ARM32 DTI recovery across >240 B lookback');
  assert(gotSub.parentAddr === synBaseDti && gotSub.size === 0x1680, 'ARM32 DTI parentAddr & objSize recovery');
  const gotPool = synDtis.get(synPoolDti);
  assert(gotPool && gotPool.name === 'uShellEm999_pool_01', 'ARM32 DTI name recovery across inline literal pool branch');
  assert(gotPool.parentAddr === synBaseDti && gotPool.size === 0x40, 'ARM32 DTI parent recovery across [sp, #0x1c] stack spill');
  checks += 4;

  // 2b. ARMv6 `sxth` positive/negative sign-extension decoding in `stepArm32Reg`
  const sxthRegs = new Array(16).fill(undefined);
  sxthRegs[5] = 0x0000ffff;
  stepArm32Reg(sxthRegs, 0xe6bf5075, 0x0100, synBuf, off); // sxth r5, r5 -> -1 (0xffffffff)
  assert((sxthRegs[5] | 0) === -1, `sxth(0xffff) must sign-extend to -1, got ${sxthRegs[5] | 0}`);
  sxthRegs[6] = 0x00007fff;
  stepArm32Reg(sxthRegs, 0xe6bf6076, 0x0104, synBuf, off); // sxth r6, r6 -> +32767 (positive control)
  assert((sxthRegs[6] | 0) === 32767, `sxth(0x7fff) must preserve +32767, got ${sxthRegs[6] | 0}`);
  checks += 2;

  // Synthetic `getDTI` thunk @ 0x0600 + vtable @ 0x3000
  const getDtiVa = 0x0600;
  synBuf.writeUInt32LE(0xe59f0004, getDtiVa + off); // ldr r0, [pc, #4] (reads [0x60c])
  synBuf.writeUInt32LE(0xe79f0000, getDtiVa + 4 + off); // ldr r0, [pc, r0]
  synBuf.writeUInt32LE(0xe12fff1e, getDtiVa + 8 + off); // bx lr
  synBuf.writeUInt32LE((synGotSubVa - (getDtiVa + 12)) >>> 0, getDtiVa + 12 + off);
  assert(decodeGetDtiThunk(synBuf, getDtiVa, off) === synSubDti, 'getDTI thunk decode');

  const vtVa = 0x3000;
  for (let s = 0; s < 86; s++) synBuf.writeUInt32LE(0x0700, vtVa + s * 4 + off);
  synBuf.writeUInt32LE(getDtiVa, vtVa + 5 * 4 + off);
  const vtMap = scanVtablesByGetDti(synBuf, new Set([synSubDti]), { dataStart: 0x2000, textEnd: 0x2000, off });
  assert(vtMap.get(synSubDti)?.vtVa === vtVa && vtMap.get(synSubDti)?.vtLen === 86, 'vtable vt[5] scan');
  checks += 2;

  // Synthetic CFG-bounded `vt[83]` @ 0x0800 calling `sh_int(2, -1) -> +0x15e4` + adjacent function @ 0x0820 (must NOT bleed!)
  const f83Va = 0x0800;
  synBuf.writeUInt32LE(0xe92d4010, f83Va + off);       // push {r4, lr}
  synBuf.writeUInt32LE(0xe1a04000, f83Va + 4 + off);   // mov r4, r0
  synBuf.writeUInt32LE(0xe3a01002, f83Va + 8 + off);   // mov r1, #2
  synBuf.writeUInt32LE(0xe3e02000, f83Va + 12 + off);  // mvn r2, #0 (-1)
  synBuf.writeUInt32LE(encBranch(f83Va + 16, 0x004a30dc, true), f83Va + 16 + off); // bl sh_int
  synBuf.writeUInt32LE(0xe30115e4, f83Va + 20 + off);  // movw r1, #0x15e4
  synBuf.writeUInt32LE(0xe7840001, f83Va + 24 + off);  // str r0, [r4, r1]
  synBuf.writeUInt32LE(0xe8bd8010, f83Va + 28 + off);  // pop {r4, pc} (function end!)
  // Adjacent function immediately after (NO push prologue, just a stray bl sh_float) — CFG must stop at pop!
  synBuf.writeUInt32LE(0xe3a01007, f83Va + 32 + off);  // mov r1, #7
  synBuf.writeUInt32LE(encBranch(f83Va + 36, 0x004a3164, true), f83Va + 36 + off); // bl sh_float (must NOT be seen)
  synBuf.writeUInt32LE(0xe12fff1e, f83Va + 40 + off);  // bx lr

  const mRes = analyzeShellMethod(synBuf, f83Va, off, 256);
  assert(mRes.fnEnd === f83Va + 32, `CFG findArm32FnEnd expected 0x820, got ${fmtHex(mRes.fnEnd)}`);
  assert(mRes.fupCalls.length === 1, `CFG must not bleed into adjacent fn (got ${mRes.fupCalls.length} calls)`);
  assert(
    mRes.fupCalls[0].kind === 'sh_int' && mRes.fupCalls[0].idx === 2 && mRes.fupCalls[0].subIdx === -1 && mRes.fupCalls[0].dstOff === 0x15e4,
    'vt[83] FUP getter (sh_int(2,-1)->+0x15e4) decode',
  );
  checks += 3;

  // 2c. Synthetic `sh_float(1)` pre-indexed `str r5, [r4, +r0]!` + `vstr s0, [r4, #+0x4]` -> MUST yield `+0x1674` (NOT `+0x1670`)
  const fFloatVa = 0x0900;
  synBuf.writeUInt32LE(0xe92d4010, fFloatVa + off);       // push {r4, lr}
  synBuf.writeUInt32LE(0xe1a04000, fFloatVa + 4 + off);   // mov r4, r0
  synBuf.writeUInt32LE(0xe3a01001, fFloatVa + 8 + off);   // mov r1, #1
  synBuf.writeUInt32LE(0xe3e02000, fFloatVa + 12 + off);  // mvn r2, #0
  synBuf.writeUInt32LE(encBranch(fFloatVa + 16, 0x004a3164, true), fFloatVa + 16 + off); // bl sh_float
  synBuf.writeUInt32LE(0xe3010670, fFloatVa + 20 + off);  // movw r0, #0x1670
  synBuf.writeUInt32LE(0xe7a45000, fFloatVa + 24 + off);  // str r5, [r4, +r0]! (integer zero write + writeback!)
  synBuf.writeUInt32LE(0xed840a01, fFloatVa + 28 + off);  // vstr s0, [r4, #+0x4] -> +0x1674!
  synBuf.writeUInt32LE(0xe8bd8010, fFloatVa + 32 + off);  // pop {r4, pc}
  const fFloatRes = analyzeShellMethod(synBuf, fFloatVa, off, 256);
  assert(
    fFloatRes.fupCalls.length === 1 && fFloatRes.fupCalls[0].dstOff === 0x1674,
    `float getter must skip int str writeback and resolve vstr +0x1674, got ${fmtHex(fFloatRes.fupCalls[0]?.dstOff ?? 0)}`,
  );
  checks += 1;

  // 2d. Synthetic backward-branch loop induction variable (`cmn_float(r5)` in `bcc` loop -> `idx === null`, invariant `r9=-1` preserved)
  const fLoopVa = 0x0960;
  synBuf.writeUInt32LE(0xe92d4030, fLoopVa + off);       // push {r4, r5, lr}
  synBuf.writeUInt32LE(0xe1a04000, fLoopVa + 4 + off);   // mov r4, r0
  synBuf.writeUInt32LE(0xe3a05000, fLoopVa + 8 + off);   // mov r5, #0 (loop counter init!)
  synBuf.writeUInt32LE(0xe3e09000, fLoopVa + 12 + off);  // mvn r9, #0 (loop-invariant subIdx=-1)
  synBuf.writeUInt32LE(0xe1a01005, fLoopVa + 16 + off);  // loopStart: mov r1, r5
  synBuf.writeUInt32LE(0xe1a02009, fLoopVa + 20 + off);  // mov r2, r9
  synBuf.writeUInt32LE(encBranch(fLoopVa + 24, 0x004a3164, true), fLoopVa + 24 + off); // bl sh_float
  synBuf.writeUInt32LE(0xe2855001, fLoopVa + 28 + off);  // add r5, r5, #1
  synBuf.writeUInt32LE(encBranch(fLoopVa + 32, fLoopVa + 16, false, 0x3), fLoopVa + 32 + off); // bcc loopStart
  synBuf.writeUInt32LE(0xe8bd8030, fLoopVa + 36 + off);  // pop {r4, r5, pc}
  const fLoopRes = analyzeShellMethod(synBuf, fLoopVa, off, 256);
  assert(
    fLoopRes.fupCalls.length === 1 && fLoopRes.fupCalls[0].idx === null && fLoopRes.fupCalls[0].subIdx === -1 && fLoopRes.fupCalls[0].inLoop,
    `loop FUP must mark idx=null (dyn) while keeping invariant subIdx=-1, got ${JSON.stringify(fLoopRes.fupCalls[0])}`,
  );
  checks += 1;

  // 2e. Synthetic tail-call `b` variant dispatcher (`vt[83]` @ 0x09c0 -> tail-calls `0x09e0` with FUP binding)
  const fDispVa = 0x09c0;
  const fCalleeVa = 0x09e0;
  synBuf.writeUInt32LE(0xe92d4010, fDispVa + off);       // push {r4, lr}
  synBuf.writeUInt32LE(0xe1a04000, fDispVa + 4 + off);   // mov r4, r0
  synBuf.writeUInt32LE(encBranch(fDispVa + 8, SHELL_GET_ID_HELPER_VA, true), fDispVa + 8 + off); // bl 0x4a1b38
  synBuf.writeUInt32LE(0xe1a00004, fDispVa + 12 + off);  // mov r0, r4
  synBuf.writeUInt32LE(0xe8bd4010, fDispVa + 16 + off);  // pop {r4, lr}
  synBuf.writeUInt32LE(encBranch(fDispVa + 20, fCalleeVa, false), fDispVa + 20 + off); // b fCalleeVa
  // Callee @ 0x09e0
  synBuf.writeUInt32LE(0xe92d4010, fCalleeVa + off);       // push {r4, lr}
  synBuf.writeUInt32LE(0xe1a04000, fCalleeVa + 4 + off);   // mov r4, r0
  synBuf.writeUInt32LE(0xe3a01003, fCalleeVa + 8 + off);   // mov r1, #3
  synBuf.writeUInt32LE(0xe3e02000, fCalleeVa + 12 + off);  // mvn r2, #0
  synBuf.writeUInt32LE(encBranch(fCalleeVa + 16, 0x004a30dc, true), fCalleeVa + 16 + off); // bl sh_int
  synBuf.writeUInt32LE(0xe8bd8010, fCalleeVa + 20 + off);  // pop {r4, pc}
  const fRecRes = analyzeShellMethodRecursive(synBuf, fDispVa, off, { maxBytes: 256, maxDepth: 3 });
  assert(
    fRecRes.fupCalls.length === 1 && fRecRes.fupCalls[0].kind === 'sh_int' && fRecRes.fupCalls[0].idx === 3,
    `tail-call variant dispatcher must expand callee FUP binding, got ${JSON.stringify(fRecRes.fupCalls)}`,
  );
  checks += 1;

  // 2f. PEL anchor strict rejection (`fn_marker`, `U=0` negative offset, switch-table literal word `0x0151b7f4`)
  const fPelJtVa = 0x0a20;
  synBuf.writeUInt32LE(0xe080f001, fPelJtVa + off);        // add pc, r0, r1 (switch jump table)
  synBuf.writeUInt32LE(0x0000000c, fPelJtVa + 4 + off);    // case 0 rel (+12 -> 0x0a30)
  synBuf.writeUInt32LE(0x00000020, fPelJtVa + 8 + off);    // case 1 rel (+32 -> 0x0a44)
  synBuf.writeUInt32LE(0x0151b7f4, fPelJtVa + 12 + off);   // poison literal word (`ldrsheq r11, [r1, #-0x74]`)!
  synBuf.writeUInt32LE(0xe12fff1e, fPelJtVa + 16 + off);   // case 0 code @ 0x0a30
  const jtNonCode = collectArm32NonCodeVas(synBuf, fPelJtVa, fPelJtVa + 32, off);
  assert(jtNonCode.has(fPelJtVa + 12), 'collectArm32NonCodeVas must flag literal word after switch jump table');
  assert(!verifyPelAnchorInsn(synBuf, { va: fPelJtVa + 16, base: 0, mode: 'fn_marker' }, 0x30, off).ok, 'verifyPelAnchorInsn must reject fn_marker');
  assert(!verifyPelAnchorInsn(synBuf, { va: fPelJtVa + 12, base: 64, mode: 'ldrsh' }, 0x34, off).ok, 'verifyPelAnchorInsn must reject U=0 word 0x0151b7f4');
  assert(!verifyPelAnchorInsn(synBuf, { va: fPelJtVa + 12, base: 64, mode: 'ldrsh' }, 0x34, off, jtNonCode).ok, 'verifyPelAnchorInsn must reject non-code VA');
  checks += 4;

  // 2g. Conditional MOVW<cond>/MOVT<cond>/SXTH<cond> vs CMP<cond> (`S=0` vs `S=1`) regression
  const condRegs = new Array(16).fill(undefined);
  condRegs[1] = 4;
  condRegs[2] = 0x00010002;
  condRegs[5] = 5;
  condRegs[6] = 0x00001234;
  stepArm32Reg(condRegs, 0x03510004, 0x0100, synBuf, off); // cmpeq r1, #4 (op=10, S=1 -> MUST keep r1=4)
  assert(condRegs[1] === 4, `cmpeq must preserve r1=4, got ${condRegs[1]}`);
  stepArm32Reg(condRegs, 0x03001003, 0x0104, synBuf, off); // movweq r1, #3 (op=8, S=0 -> MUST clear r1)
  assert(condRegs[1] === undefined, `movweq must clear r1, got ${condRegs[1]}`);
  stepArm32Reg(condRegs, 0xc3005006, 0x0108, synBuf, off); // movwgt r5, #6 (op=8, S=0 -> MUST clear r5)
  assert(condRegs[5] === undefined, `movwgt must clear r5, got ${condRegs[5]}`);
  stepArm32Reg(condRegs, 0x13402003, 0x010c, synBuf, off); // movtne r2, #3 (op=10, S=0 -> MUST clear r2)
  assert(condRegs[2] === undefined, `movtne must clear r2, got ${condRegs[2]}`);
  stepArm32Reg(condRegs, 0xe3402004, 0x0110, synBuf, off); // movt r2, #4 on unknown r2 -> MUST stay undefined
  assert(condRegs[2] === undefined, `movt on unknown r2 must stay undefined, got ${condRegs[2]}`);
  stepArm32Reg(condRegs, 0x06bf6076, 0x0114, synBuf, off); // sxtheq r6, r6 -> MUST clear r6
  assert(condRegs[6] === undefined, `sxtheq must clear r6, got ${condRegs[6]}`);
  // End-to-end synthetic conditional-movw FUP method @ 0x0b00 (`mov r1,#4; movweq r1,#3; bl cmn_float`)
  const fCondMovwVa = 0x0b00;
  synBuf.writeUInt32LE(0xe92d4010, fCondMovwVa + off);       // push {r4, lr}
  synBuf.writeUInt32LE(0xe1a04000, fCondMovwVa + 4 + off);   // mov r4, r0
  synBuf.writeUInt32LE(0xe3a01004, fCondMovwVa + 8 + off);   // mov r1, #4
  synBuf.writeUInt32LE(0x03001003, fCondMovwVa + 12 + off);  // movweq r1, #3
  synBuf.writeUInt32LE(encBranch(fCondMovwVa + 16, 0x004a2ed0, true), fCondMovwVa + 16 + off); // bl cmn_float
  synBuf.writeUInt32LE(0xe8bd8010, fCondMovwVa + 20 + off);  // pop {r4, pc}
  const fCondMovwRes = analyzeShellMethod(synBuf, fCondMovwVa, off, 128);
  assert(
    fCondMovwRes.fupCalls.length === 1 && fCondMovwRes.fupCalls[0].idx === null,
    `conditional movweq before cmn_float must yield idx=null (dyn), got ${JSON.stringify(fCondMovwRes.fupCalls[0])}`,
  );
  checks += 7;

  // 2h. Register-indexed LDR/LDRB (`I=1, bit4=0`), writeback LDR!/STR!, media BFC, and VFP VMOV rD,sN regression
  const ldrRegs = new Array(16).fill(undefined);
  ldrRegs[1] = 0x1610;
  ldrRegs[4] = 0x2000;
  ldrRegs[5] = 0x3000;
  ldrRegs[7] = 0x4000;
  ldrRegs[8] = 0x5678;
  ldrRegs[2] = 0x00ff;
  ldrRegs[3] = 0x00aa;
  stepArm32Reg(ldrRegs, 0xe7941000, 0x0120, synBuf, off); // ldr r1, [r4, +r0]
  assert(ldrRegs[1] === undefined && ldrRegs[4] === 0x2000, 'reg-indexed ldr must clear rd and preserve non-wb rn');
  ldrRegs[1] = 0x1604;
  stepArm32Reg(ldrRegs, 0xe7b51000, 0x0124, synBuf, off); // ldr r1, [r5, +r0]! (pre-indexed writeback)
  assert(ldrRegs[1] === undefined && ldrRegs[5] === undefined, 'reg-indexed ldr! must clear both rd and writeback rn');
  ldrRegs[1] = 0x0162b610;
  stepArm32Reg(ldrRegs, 0xe7911100, 0x0128, synBuf, off); // ldr r1, [r1, +r0, lsl #2]
  assert(ldrRegs[1] === undefined, 'shifted reg-indexed ldr must clear rd');
  stepArm32Reg(ldrRegs, 0xe7a78000, 0x012c, synBuf, off); // str r8, [r7, +r0]! (writeback store)
  assert(ldrRegs[7] === undefined && ldrRegs[8] === 0x5678, 'writeback str! must clear rn and preserve rs');
  stepArm32Reg(ldrRegs, 0xe7c2211f, 0x0130, synBuf, off); // bfc r2, #2, #1 (media write)
  assert(ldrRegs[2] === undefined, 'media bfc must clear rd');
  stepArm32Reg(ldrRegs, 0xee103a10, 0x0134, synBuf, off); // vmov r3, s0
  assert(ldrRegs[3] === undefined, 'vmov rD, sN must clear rd');
  checks += 6;

  // 2i. Dead fall-through across `pop {..., pc}`, if-else diamond merge, and conditional `popne {..., pc}` regression
  // 2i-1: Early return `pop {r4,r5,pc}` after `movw r1,#0x160c` must NOT leak 5644 into `bne` target (`r1=0xffff -> sxth -> -1`)
  const fEarlyPopVa = 0x0b60;
  synBuf.writeUInt32LE(0xe92d4030, fEarlyPopVa + off);       // push {r4, r5, lr}
  synBuf.writeUInt32LE(0xe1a04000, fEarlyPopVa + 4 + off);   // mov r4, r0
  synBuf.writeUInt32LE(0xe30f1fff, fEarlyPopVa + 8 + off);   // movw r1, #0xffff
  synBuf.writeUInt32LE(0xe3550071, fEarlyPopVa + 12 + off);  // cmp r5, #0x71
  synBuf.writeUInt32LE(encBranch(fEarlyPopVa + 16, fEarlyPopVa + 32, false, 0x1), fEarlyPopVa + 16 + off); // bne +32
  synBuf.writeUInt32LE(0xe301160c, fEarlyPopVa + 20 + off);  // movw r1, #0x160c (5644)
  synBuf.writeUInt32LE(0xe7840001, fEarlyPopVa + 24 + off);  // str r0, [r4, +r1]
  synBuf.writeUInt32LE(0xe8bd8030, fEarlyPopVa + 28 + off);  // pop {r4, r5, pc} (unconditional early return!)
  synBuf.writeUInt32LE(0xe6bf5071, fEarlyPopVa + 32 + off);  // target: sxth r5, r1 -> -1 (from bne edge!)
  synBuf.writeUInt32LE(0xe1a00004, fEarlyPopVa + 36 + off);  // mov r0, r4
  synBuf.writeUInt32LE(0xe3a01001, fEarlyPopVa + 40 + off);  // mov r1, #1
  synBuf.writeUInt32LE(0xe1a02005, fEarlyPopVa + 44 + off);  // mov r2, r5
  synBuf.writeUInt32LE(encBranch(fEarlyPopVa + 48, 0x004a30dc, true), fEarlyPopVa + 48 + off); // bl sh_int
  synBuf.writeUInt32LE(0xe8bd8030, fEarlyPopVa + 52 + off);  // pop {r4, r5, pc}
  const fEarlyPopRes = analyzeShellMethod(synBuf, fEarlyPopVa, off, 128);
  assert(
    fEarlyPopRes.fupCalls.length === 1 && fEarlyPopRes.fupCalls[0].idx === 1 && fEarlyPopRes.fupCalls[0].subIdx === -1,
    `dead fall-through after pop must recover bne r1=0xffff -> subIdx=-1 (not 5644), got ${JSON.stringify(fEarlyPopRes.fupCalls[0])}`,
  );

  // 2i-2: If-else diamond (`r5=4; b merge; else: r5=2; merge: bl cmn_float`) must join {4,2} -> dyn
  const fDiamondVa = 0x0bc0;
  synBuf.writeUInt32LE(0xe92d4030, fDiamondVa + off);       // push {r4, r5, lr}
  synBuf.writeUInt32LE(0xe1a04000, fDiamondVa + 4 + off);   // mov r4, r0
  synBuf.writeUInt32LE(0xe3500000, fDiamondVa + 8 + off);   // cmp r0, #0
  synBuf.writeUInt32LE(encBranch(fDiamondVa + 12, fDiamondVa + 24, false, 0x1), fDiamondVa + 12 + off); // bne L_else
  synBuf.writeUInt32LE(0xe3a05004, fDiamondVa + 16 + off);  // mov r5, #4
  synBuf.writeUInt32LE(encBranch(fDiamondVa + 20, fDiamondVa + 28, false, 0xe), fDiamondVa + 20 + off); // b L_merge
  synBuf.writeUInt32LE(0xe3a05002, fDiamondVa + 24 + off);  // L_else: mov r5, #2
  synBuf.writeUInt32LE(0xe1a00004, fDiamondVa + 28 + off);  // L_merge: mov r0, r4
  synBuf.writeUInt32LE(0xe1a01005, fDiamondVa + 32 + off);  // mov r1, r5
  synBuf.writeUInt32LE(encBranch(fDiamondVa + 36, 0x004a2ed0, true), fDiamondVa + 36 + off); // bl cmn_float
  synBuf.writeUInt32LE(0xe8bd8030, fDiamondVa + 40 + off);  // pop {r4, r5, pc}
  const fDiamondRes = analyzeShellMethod(synBuf, fDiamondVa, off, 128);
  assert(
    fDiamondRes.fupCalls.length === 1 && fDiamondRes.fupCalls[0].idx === null,
    `if-else diamond merge {4,2} must yield idx=null (dyn), got ${JSON.stringify(fDiamondRes.fupCalls[0])}`,
  );

  // 2i-3: Conditional return `popne {r4, r5, pc}` must preserve `r5=0xffff` on fall-through path -> `sxth` -> `-1`
  const fCondPopVa = 0x0c20;
  synBuf.writeUInt32LE(0xe92d4030, fCondPopVa + off);       // push {r4, r5, lr}
  synBuf.writeUInt32LE(0xe1a04000, fCondPopVa + 4 + off);   // mov r4, r0
  synBuf.writeUInt32LE(0xe30f5fff, fCondPopVa + 8 + off);   // movw r5, #0xffff
  synBuf.writeUInt32LE(0xe3500001, fCondPopVa + 12 + off);  // cmp r0, #1
  synBuf.writeUInt32LE(0x18bd8030, fCondPopVa + 16 + off);  // popne {r4, r5, pc}
  synBuf.writeUInt32LE(0xe6bf5075, fCondPopVa + 20 + off);  // sxth r5, r5 -> -1
  synBuf.writeUInt32LE(0xe1a00004, fCondPopVa + 24 + off);  // mov r0, r4
  synBuf.writeUInt32LE(0xe3a01000, fCondPopVa + 28 + off);  // mov r1, #0
  synBuf.writeUInt32LE(0xe1a02005, fCondPopVa + 32 + off);  // mov r2, r5
  synBuf.writeUInt32LE(encBranch(fCondPopVa + 36, 0x004a30dc, true), fCondPopVa + 36 + off); // bl sh_int
  synBuf.writeUInt32LE(0xe8bd8030, fCondPopVa + 40 + off);  // pop {r4, r5, pc}
  const fCondPopRes = analyzeShellMethod(synBuf, fCondPopVa, off, 128);
  assert(
    fCondPopRes.fupCalls.length === 1 && fCondPopRes.fupCalls[0].idx === 0 && fCondPopRes.fupCalls[0].subIdx === -1,
    `conditional popne {...,pc} must preserve r5=0xffff on fall-through -> subIdx=-1, got ${JSON.stringify(fCondPopRes.fupCalls[0])}`,
  );
  checks += 3;

  // 2j. PC-relative switch table (`add pc, r0, r1`) propagation + sibling case dead fall-through (`sxth` -1 vs raw 65535)
  const fSwVa = 0x0c80;
  synBuf.writeUInt32LE(0xe92d4110, fSwVa + off);        // push {r4, r8, lr}
  synBuf.writeUInt32LE(0xe1a04000, fSwVa + 4 + off);    // mov r4, r0
  synBuf.writeUInt32LE(0xe30f0fff, fSwVa + 8 + off);    // movw r0, #0xffff
  synBuf.writeUInt32LE(0xe6bf8070, fSwVa + 12 + off);   // sxth r8, r0 -> -1 (0xffffffff)
  synBuf.writeUInt32LE(0xe080f001, fSwVa + 16 + off);   // add pc, r0, r1 (switch dispatch @ 0x0c90, jtBase=0x0c94)
  synBuf.writeUInt32LE(0x00000008, fSwVa + 20 + off);   // case 0 -> 0x0c94 + 8 = 0x0c9c (fSwVa + 28)
  synBuf.writeUInt32LE(0x00000010, fSwVa + 24 + off);   // case 1 -> 0x0c94 + 16 = 0x0ca4 (fSwVa + 36)
  synBuf.writeUInt32LE(0xe30f8fff, fSwVa + 28 + off);   // case 0: movw r8, #0xffff (65535!)
  synBuf.writeUInt32LE(encBranch(fSwVa + 32, fSwVa + 52, false, 0xe), fSwVa + 32 + off); // b L_exit (terminates case 0!)
  synBuf.writeUInt32LE(0xe1a00004, fSwVa + 36 + off);   // case 1: mov r0, r4
  synBuf.writeUInt32LE(0xe3a01001, fSwVa + 40 + off);   // mov r1, #1
  synBuf.writeUInt32LE(0xe1a02008, fSwVa + 44 + off);   // mov r2, r8 (MUST be -1 from switch dispatch, NOT 65535!)
  synBuf.writeUInt32LE(encBranch(fSwVa + 48, 0x004a2f5c, true), fSwVa + 48 + off); // bl eff_param
  synBuf.writeUInt32LE(0xe8bd8110, fSwVa + 52 + off);   // L_exit: pop {r4, r8, pc}
  const fSwRes = analyzeShellMethod(synBuf, fSwVa, off, 128);
  assert(
    fSwRes.fupCalls.length === 1 && fSwRes.fupCalls[0].kind === 'eff_param' && fSwRes.fupCalls[0].idx === 1 && fSwRes.fupCalls[0].subIdx === -1,
    `switch case1 must receive r8=-1 from switch dispatch without case0 65535 bleed, got ${JSON.stringify(fSwRes.fupCalls[0])}`,
  );
  checks += 1;

  // 3. PEL 160 B schema total bytes === 160 & synthetic parser + agreement with parsePelBase + fail-closed controls
  const totalBytes = PEL_160B_SCHEMA.reduce((acc, f) => acc + f.size, 0);
  assert(totalBytes === 160, `PEL_160B_SCHEMA must partition all 160 B, got ${totalBytes}`);
  let expectOff = 0;
  for (const f of PEL_160B_SCHEMA) {
    assert(f.off === expectOff, `PEL_160B_SCHEMA gap/overlap at ${f.name}: expected +${fmtHex(expectOff)}, got +${fmtHex(f.off)}`);
    expectOff += f.size;
  }
  const synPelBuf = buildSyntheticPelBuffer(
    [{ eflPath: 'effect\\cm\\cm001_000', uniqueId: 7, boneId: 3, attachMode: 4, cameraSlotMask: 0x05, fadeOutFrames: 20, finishKillMode: 2, speedOrRateScale: 1.5 }],
    [{ eflPath: 'effect\\em\\em001_001', uniqueId: 42, boneId: -1, attachMode: 0, drawGroup: 3, cullDist: 1200.0 }],
    [],
  );
  const pFull = parsePelFull160(synPelBuf, 'syn.pel');
  const pBase = parsePelBase(synPelBuf, 'syn.pel');
  assert(pFull.sections[0].length === 1 && pFull.sections[1].length === 1 && pFull.sections[2].length === 0, 'PEL section counts');
  const e0 = pFull.sections[0][0];
  assert(e0.uniqueId === pBase.sections[0][0].uniqueId && e0.boneId === 3 && e0.attachMode === 4 && e0.cameraSlotMask === 5 && e0.fadeOutFrames === 20 && e0.speedOrRateScale === 1.5, 'PEL 160B field decoding');

  for (const [label, badBuf] of [
    ['bad magic', buildSyntheticPelBuffer([], [], [], { badMagic: true })],
    ['bad version', buildSyntheticPelBuffer([], [], [], { badVer: true })],
    ['trailing byte', buildSyntheticPelBuffer([], [], [], { trailByte: true })],
    ['truncated struct', synPelBuf.subarray(0, synPelBuf.length - 10)],
  ]) {
    let failed = false;
    try { parsePelFull160(badBuf, label); } catch { failed = true; }
    assert(failed, `PEL parser must fail closed on ${label}`);
  }
  checks += 8;

  // 4. Synthetic round-trip (`serialize -> parse -> serialize === orig`) for ALL 11 MonNyan formats + fail-closed checks
  const monnyanSamples = {
    '.mai': [{ mItemId: [1, 2, 3, 4, 5, 6, 7, 8, 9] }],
    '.mcn': [{ mSize: [0, 1, 2], mPosTbl00: [[10.5, 20.5], [30, 40], [50, 60]], mPosTbl01: [[1, 2], [3, 4], [5, 6]] }],
    '.mcm': [{ mLow: 100, mHigh: 200, mLvG: 300 }],
    '.mex': [{ mExp: 25, mColorBonus: 2, mHighRankBonus: 4, mGRankBonus: 6, mTension: -50 }],
    '.mla': [{ mPoint: [1, 2, 3, 4, 5, 6, 7, 8, 9] }],
    '.mlc': [{ mRare: [50, 25, 10], mWarning: [5, 10, 15], mSecond: [1, 2, 3] }],
    '.mle': [{ slots: Array.from({ length: 6 }, (_, i) => ({ mEmId: 10 + i, mAdvLv: i, mColor: i % 5, mAppearRank: i % 3, mPoint: 4 })) }],
    '.mri': [{ slots: Array.from({ length: 6 }, (_, i) => ({ mItemId: 200 + i, mItemNum: i + 1, mPer: 15 })) }],
    '.mre': [{
      mEmId: 85,
      low: [{ id: 1, num: 1, per: 50 }, { id: 2, num: 2, per: 30 }, { id: 3, num: 1, per: 20 }],
      high: [{ id: 4, num: 1, per: 50 }, { id: 5, num: 2, per: 30 }, { id: 6, num: 1, per: 20 }],
      lvG: [{ id: 7, num: 1, per: 50 }, { id: 8, num: 2, per: 30 }, { id: 9, num: 1, per: 20 }],
    }],
    '.mrs': [{ mLow: 1745, mHigh: 1746, mLvG: 1747 }],
    '.mvp': [{ mPoint: [50, 50, 50, 100, 150, 200] }],
  };
  assert(Object.keys(monnyanSamples).length === 11, 'must test all 11 MonNyan formats');
  for (const [ext, sampleRows] of Object.entries(monnyanSamples)) {
    const raw = serializeMonNyanFile(ext, { version: 1.0, rows: sampleRows });
    const parsed = parseMonNyanFile(ext, raw, `syn${ext}`);
    const rebuilt = serializeMonNyanFile(ext, parsed);
    assert(Buffer.compare(raw, rebuilt) === 0, `MonNyan ${ext} byte-exact round-trip`);
    if (ext === '.mex') {
      assert(parsed.rows[0].mTension === -50, 'MonNyan .mex signed s16 mTension preserve');
    }
    // Fail-closed: bad version, truncated, trailing byte
    const badVer = Buffer.from(raw);
    badVer.writeFloatLE(2.0, 0);
    let okFail = 0;
    try { parseMonNyanFile(ext, badVer, `badver${ext}`); } catch { okFail++; }
    try { parseMonNyanFile(ext, raw.subarray(0, raw.length - 1), `trunc${ext}`); } catch { okFail++; }
    try { parseMonNyanFile(ext, Buffer.concat([raw, Buffer.from([0])]), `trail${ext}`); } catch { okFail++; }
    assert(okFail === 3, `MonNyan ${ext} must fail closed on bad version/trunc/trailing`);
    checks += 2;
  }

  // 5. Strict GFM §4.10 table validator (positive & negative control)
  const badMd = '| Col1 | Col2 |\n|---|---|\n| `a|b` | ok |\n';
  const badRes = validateGfmTablesStrict(badMd);
  assert(!badRes.ok && badRes.issues.length === 1 && badRes.issues[0].actual === 3, 'GFM §4.10 must catch unescaped pipe in backticks');
  const goodMd = '| Col1 | Col2 |\n|---|---|\n| `a\\|b` | ok |\n';
  assert(validateGfmTablesStrict(goodMd).ok, 'GFM §4.10 must accept escaped pipe in backticks');
  checks += 2;

  // 6. Multi-form `MHGU_ROMFS` / `MHGU_FLAT` / `MHGU_FLAT_BIN` path resolution + CLI arg validation
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'w5-t15-selftest-'));
  try {
    const fakeOuter = path.join(tmpRoot, 'mhgu-romfs');
    const fakeRomfs = path.join(fakeOuter, 'romfs');
    const fakeNative = path.join(fakeRomfs, 'nativeNX');
    fs.mkdirSync(path.join(fakeNative, 'arc'), { recursive: true });
    fs.mkdirSync(path.join(fakeNative, 'table'), { recursive: true });
    assert(resolveRomfsRoot(fakeOuter, tmpRoot) === fakeNative, 'resolveRomfsRoot(outer mhgu-romfs) -> nativeNX');
    assert(resolveRomfsRoot(fakeRomfs, tmpRoot) === fakeNative, 'resolveRomfsRoot(romfs) -> nativeNX');
    assert(resolveRomfsRoot(fakeNative, tmpRoot) === fakeNative, 'resolveRomfsRoot(nativeNX) -> nativeNX');

    const fakeFlatDir = path.join(tmpRoot, 'MHGU');
    const fakeFlatFile = path.join(fakeFlatDir, 'main.140.flat.bin');
    fs.mkdirSync(fakeFlatDir, { recursive: true });
    fs.writeFileSync(fakeFlatFile, Buffer.alloc(16, 0));
    assert(resolveFlatPath(fakeFlatDir, tmpRoot) === fakeFlatFile, 'resolveFlatPath(dir) -> dir/main.140.flat.bin');
    assert(resolveFlatPath(fakeFlatFile, tmpRoot) === fakeFlatFile, 'resolveFlatPath(file) -> file');
    assert(resolveFlatPath(tmpRoot, tmpRoot) === fakeFlatFile, 'resolveFlatPath(workspace dir) -> MHGU/main.140.flat.bin');
    // Test MHGU_FLAT_BIN env fallback (both dir and file forms)
    const prevFlat = process.env.MHGU_FLAT;
    const prevFlatBin = process.env.MHGU_FLAT_BIN;
    try {
      delete process.env.MHGU_FLAT;
      process.env.MHGU_FLAT_BIN = fakeFlatDir;
      assert(resolveFlatPath(undefined, tmpRoot) === fakeFlatFile, 'MHGU_FLAT_BIN (dir) fallback');
      process.env.MHGU_FLAT_BIN = fakeFlatFile;
      assert(resolveFlatPath(undefined, tmpRoot) === fakeFlatFile, 'MHGU_FLAT_BIN (file) fallback');
    } finally {
      if (prevFlat === undefined) delete process.env.MHGU_FLAT; else process.env.MHGU_FLAT = prevFlat;
      if (prevFlatBin === undefined) delete process.env.MHGU_FLAT_BIN; else process.env.MHGU_FLAT_BIN = prevFlatBin;
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
  assert(parseArgs(['--run', '--out-dir', 'tmp/repro']).outDir === 'tmp/repro', 'CLI --out-dir parse');
  assert(parseArgs(['--run', '--out', 'tmp/repro2']).outDir === 'tmp/repro2', 'CLI --out alias');
  let badArgThrew = false;
  try { parseArgs(['--unknown-flag']); } catch { badArgThrew = true; }
  assert(badArgThrew, 'CLI unknown flag must fail closed');
  checks += 11;

  return { ok: true, checksPassed: checks };
}

// ---------------------------------------------------------------------------
// 7. Multi-Form Path Resolvers, Full Extraction Pipeline (`--run`) & CLI
// ---------------------------------------------------------------------------

export function resolveRomfsRoot(inputPath = process.env.MHGU_ROMFS, workspaceRoot = WORKSPACE_ROOT) {
  void workspaceRoot;
  if (inputPath) {
    const trimmed = String(inputPath).replace(/[\\/]+$/, '');
    if (path.basename(trimmed).toLowerCase() === 'nativenx') {
      return trimmed;
    }
    const nested = path.join(trimmed, 'nativeNX');
    if (fs.existsSync(nested)) return nested;
    const nestedRomfs = path.join(trimmed, 'romfs', 'nativeNX');
    if (fs.existsSync(nestedRomfs)) return nestedRomfs;
    if (fs.existsSync(path.join(trimmed, 'arc')) && fs.existsSync(path.join(trimmed, 'table'))) {
      return trimmed;
    }
    return nested;
  }
  return null;
}

export function resolveFlatPath(
  inputPath = process.env.MHGU_FLAT || process.env.MHGU_FLAT_BIN || process.env.FLAT,
  workspaceRoot = WORKSPACE_ROOT,
) {
  void workspaceRoot;
  if (inputPath) {
    const trimmed = String(inputPath).replace(/[\\/]+$/, '');
    if (fs.existsSync(trimmed) && fs.statSync(trimmed).isDirectory()) {
      const cands = [
        path.join(trimmed, 'main.140.flat.bin'),
        path.join(trimmed, 'MHGU', 'main.140.flat.bin'),
      ];
      for (const c of cands) {
        if (fs.existsSync(c)) return c;
      }
      return cands[0];
    }
    return trimmed;
  }
  return null;
}

export function runExtraction({
  romfsDir,
  flatPath,
  prevKbDir = process.env.MHGU_PREV_KB || process.env.MHGU_KB_DIR || null,
  outDir = process.env.MHGU_KB_OUT || process.env.MHGU_KB_OUT_DIR || null,
} = {}) {
  const resolvedRomfs = resolveRomfsRoot(romfsDir);
  const resolvedFlat = resolveFlatPath(flatPath);
  if (!resolvedRomfs) throw new Error('Missing RomFS directory: pass --romfs <dir> or set MHGU_ROMFS');
  if (!resolvedFlat) throw new Error('Missing flat binary path: pass --flat <path> or set MHGU_FLAT');
  if (!prevKbDir) throw new Error('Missing prior KB directory: pass --prev-kb-dir <dir> or set MHGU_PREV_KB / MHGU_KB_DIR');
  if (!outDir) throw new Error('Missing output directory: pass --out-dir <dir> or set MHGU_KB_OUT');
  if (!fs.existsSync(resolvedFlat)) throw new Error(`Flat binary not found: ${resolvedFlat}`);
  if (!fs.existsSync(resolvedRomfs)) throw new Error(`RomFS directory not found: ${resolvedRomfs}`);
  const prevShellPath = path.join(prevKbDir, 'gu-shell-ballistics-all.tsv');
  const prevPslPath = path.join(prevKbDir, 'gu-psl-vfx-events-all.tsv');
  if (!fs.existsSync(prevShellPath)) throw new Error(`Prior KB TSV not found: ${prevShellPath}`);
  if (!fs.existsSync(prevPslPath)) throw new Error(`Prior KB TSV not found: ${prevPslPath}`);

  fs.mkdirSync(outDir, { recursive: true });
  const flatBuf = fs.readFileSync(resolvedFlat);
  const prevShellRows = parseTsvFile(prevShellPath).rows;
  const prevPslRows = parseTsvFile(prevPslPath).rows;

  // Target A
  const resA = extractRShellSubclasses(flatBuf, prevShellRows, FLAT_VA_BIAS);
  const tsvA = formatTsvStrict(RSHELL_SUBCLASS_HEADERS, resA.rows);
  const pathA = path.join(outDir, 'gu-rshell-subclasses-arm32.tsv');
  fs.writeFileSync(pathA, tsvA, 'utf8');
  const shaA = sha256Hex(Buffer.from(tsvA, 'utf8'));

  // Target B (single full-RomFS ARC scan shared cleanly with Target C)
  const resB = extractPelFlagsAndShared(flatBuf, resolvedRomfs, prevPslRows, FLAT_VA_BIAS);
  const tsvB = formatTsvStrict(PEL_FLAGS_SHARED_HEADERS, resB.rows);
  const pathB = path.join(outDir, 'gu-pel-flags-and-shared-all.tsv');
  fs.writeFileSync(pathB, tsvB, 'utf8');
  const shaB = sha256Hex(Buffer.from(tsvB, 'utf8'));

  // Target C
  const resC = extractMonNyanTables(resolvedRomfs, { arcScanCache: resB.monnyanArcCache });
  const tsvC = formatTsvStrict(MONNYAN_HEADERS, resC.rows);
  const pathC = path.join(outDir, 'gu-monnyan-tables-all.tsv');
  fs.writeFileSync(pathC, tsvC, 'utf8');
  const shaC = sha256Hex(Buffer.from(tsvC, 'utf8'));

  return {
    targetA: { path: pathA, rows: resA.rows.length, bytes: Buffer.byteLength(tsvA, 'utf8'), sha256: shaA, stats: resA.stats },
    targetB: { path: pathB, rows: resB.rows.length, bytes: Buffer.byteLength(tsvB, 'utf8'), sha256: shaB, stats: resB.stats },
    targetC: { path: pathC, rows: resC.rows.length, bytes: Buffer.byteLength(tsvC, 'utf8'), sha256: shaC, stats: resC.stats },
  };
}

export function parseArgs(argv) {
  const opts = { selftest: false, run: false };
  const nextVal = (flag, idx) => {
    if (idx + 1 >= argv.length) throw new Error(`Missing value for ${flag}`);
    return argv[idx + 1];
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--selftest') opts.selftest = true;
    else if (a === '--run') opts.run = true;
    else if (a === '--romfs') { opts.romfsDir = nextVal(a, i); i++; }
    else if (a === '--flat') { opts.flatPath = nextVal(a, i); i++; }
    else if (a === '--prev-kb-dir') { opts.prevKbDir = nextVal(a, i); i++; }
    else if (a === '--out-dir' || a === '--out') { opts.outDir = nextVal(a, i); i++; }
    else throw new Error(`Unknown argument: ${a}`);
  }
  return opts;
}

const USAGE_TEXT =
  'Usage: node MHGU/tools/mhgu/build-rshell-pel-monnyan-kb.mjs [--selftest] [--run] ' +
  '[--romfs <dir>] [--flat <path>] [--prev-kb-dir <dir>] [--out|--out-dir <dir>]\n' +
  '  Env: MHGU_ROMFS, MHGU_FLAT (or MHGU_FLAT_BIN / FLAT), MHGU_PREV_KB (or MHGU_KB_DIR), MHGU_KB_OUT (or MHGU_KB_OUT_DIR)';

const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`ERROR: ${err.message}\n${USAGE_TEXT}`);
    process.exit(2);
  }
  if (!opts.selftest && !opts.run) {
    console.error(USAGE_TEXT);
    process.exit(2);
  }
  if (opts.selftest) {
    const st = runSelftest();
    console.log(`SELFTEST PASS (${st.checksPassed} checks)`);
  }
  if (opts.run) {
    const romfsResolved = resolveRomfsRoot(opts.romfsDir);
    const flatResolved = resolveFlatPath(opts.flatPath);
    const prevKbResolved = opts.prevKbDir || process.env.MHGU_PREV_KB || process.env.MHGU_KB_DIR || null;
    const outResolved = opts.outDir || process.env.MHGU_KB_OUT || process.env.MHGU_KB_OUT_DIR || null;
    if (!romfsResolved || !flatResolved || !prevKbResolved || !outResolved) {
      console.error(`ERROR: --run requires --romfs (or MHGU_ROMFS), --flat (or MHGU_FLAT), --prev-kb-dir (or MHGU_PREV_KB), and --out-dir (or MHGU_KB_OUT).\n${USAGE_TEXT}`);
      process.exit(2);
    }
    const res = runExtraction({
      romfsDir: romfsResolved,
      flatPath: flatResolved,
      prevKbDir: prevKbResolved,
      outDir: outResolved,
    });
    console.log(`TARGET_A: rows=${res.targetA.rows} bytes=${res.targetA.bytes} sha256=${res.targetA.sha256} path=${res.targetA.path}`);
    console.log(`TARGET_A_STATS: ${JSON.stringify(res.targetA.stats)}`);
    console.log(`TARGET_B: rows=${res.targetB.rows} bytes=${res.targetB.bytes} sha256=${res.targetB.sha256} path=${res.targetB.path}`);
    console.log(`TARGET_B_STATS: ${JSON.stringify(res.targetB.stats)}`);
    console.log(`TARGET_C: rows=${res.targetC.rows} bytes=${res.targetC.bytes} sha256=${res.targetC.sha256} path=${res.targetC.path}`);
    console.log(`TARGET_C_STATS: ${JSON.stringify(res.targetC.stats)}`);
  }
}
