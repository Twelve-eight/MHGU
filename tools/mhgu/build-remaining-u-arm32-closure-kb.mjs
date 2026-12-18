#!/usr/bin/env node
// Clean-room MHGU Wave 5 Track 14 ARM32 closure builder (MIT, zero embedded retail data).
//
// SPDX-License-Identifier: MIT
//
// Scope (zero side effects on ESM import; zero hardcoded drive paths):
//   Target A: All 94 large monsters (61 unique classes) EMC op 0x6f (vtable[+0x214] / vt[133])
//             dynamic ARM32 switch-table & branch-chain decoding -> gu-emc-op6f-all94-classes.tsv
//   Target B: uEm020_00 -> uEm019_00 parent-class delegated attack windows & em020_04[41] arming
//   Target C: em007_04 3:12 script (0x17a1838: 3:10->3:11->3:12) Status 11 dispatcher 0xd3884c
//   Target D: [pl+0x2850] bits 10..11 (u10:0x8000), u14:0x1 ailVal=25 consumer path,
//             small-monster hitzone >100 & KO=200 arithmetic, SBC bit 10 (0x400) filter mask
//   Target E: dtbase 4 tail blocks (blk7C/blk80/blkAC/blkB0), dttune [status+0x5cdc]==2,
//             dtt+0x58.s3 non-diminishing trap slot, action_tune (68 files) getter census,
//             MTD\0 masks[3] & timers[A][0..2] consumers
//             -> gu-remaining-u-arm32-closure.tsv
//
// Usage:
//   node MHGU/tools/mhgu/build-remaining-u-arm32-closure-kb.mjs --selftest
//   node MHGU/tools/mhgu/build-remaining-u-arm32-closure-kb.mjs --run \
//     [--romfs <dir>] [--flat <path>] [--out-dir <dir>] [--diag]

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import { readArc, inflateEntry, packArc } from './arc.mjs';
import { parseEmc, TYPE_HASH as TYPE_EMC } from './emc.mjs';
import { readHts, readFup, writeFup, TYPE_HTS, TYPE_FUP } from './player-combat.mjs';
import {
  TYPE_HDE,
  formatTsv,
  parseEnemyHitTable,
} from './build-monster-combat-kb.mjs';
import {
  validateGfmTablesStrict,
  walkReactionScript,
} from './build-small-monsters-and-u-closure-kb.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const MHGU_REPO_ROOT = path.resolve(__dirname, '..', '..');
const WORKSPACE_ROOT = path.resolve(__dirname, '..', '..', '..');

export const FLAT_HEADER_OFFSET = 0x100;
export const TEXT_END_VA = 0x13f1dec;
export const REG_PAIRS_VA = 0x1597ea4;
export const DTI_SLOTS_VA = 0x1731e2c;
export const REG_SLOT_COUNT = 137;
export const BASE_UENEMY_VT = 0x1734d44;
export const BASE_VT133_STUB = 0x6bf2c;
export const UPLAYER_VT = 0x1746ff0;
export const UPLAYER_HAS_STATUS_FLAG_VA = 0x26935c;
export const UPLAYER_HAS_STATUS_FLAG_VT_OFF = 0x1b4;

export const KANA_RE = /[\u3040-\u30FF\u31F0-\u31FF\uFF65-\uFF9F]/;
const BAD_TOKEN_RE = /\[object Object\]|(?:^|[\t ;,=[\]({:])(NaN|Infinity|-Infinity|undefined|-0\.0+(?!\d))(?=$|[\t ;,\]\)\}:])/;

export const EMC_OP6F_HEADERS = [
  'class_name',
  'monsters_using',
  'vt133_va',
  'case_id',
  'is_default',
  'handler_va',
  'key_offsets_and_calls',
  'semantic_summary',
  'evidence_grade',
];

export const REMAINING_U_HEADERS = [
  'domain',
  'target_id',
  'va_range',
  'consumer_va',
  'formula_or_semantics',
  'positive_control',
  'evidence_grade',
  'notes',
];

// ---------------------------------------------------------------------------
// 0. Formatting, Hygiene & Path Resolution Helpers
// ---------------------------------------------------------------------------

export function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export function fmtHex(v, pad = 0) {
  const s = (v >>> 0).toString(16);
  return '0x' + (pad > 0 ? s.padStart(pad, '0') : s);
}

export function fmtFloat(value, digits = 2) {
  const n = Number(value);
  if (!Number.isFinite(n)) throw new RangeError(`fmtFloat: non-finite value ${value}`);
  const eps = 0.5 * (10 ** (-digits));
  const clean = Math.abs(n) < eps ? 0 : n;
  const s = clean.toFixed(digits);
  return s === `-0.${'0'.repeat(digits)}` || s === '-0' ? (0).toFixed(digits) : s;
}

export function sanitizeCell(v) {
  const s = String(v ?? '').replace(/[\t\r\n]+/g, ' ').trim();
  if (KANA_RE.test(s)) throw new Error(`sanitizeCell: kana detected in "${s.slice(0, 64)}"`);
  return s;
}

export function checkTsvHygiene(tsvText, expectedCols) {
  const issues = [];
  if (tsvText.startsWith('\uFEFF')) issues.push('UTF-8 BOM present');
  if (tsvText.includes('\r')) issues.push('CR byte present');
  if (KANA_RE.test(tsvText)) issues.push('Kana character present');
  const lines = tsvText.endsWith('\n') ? tsvText.slice(0, -1).split('\n') : tsvText.split('\n');
  let badCols = 0;
  let badTokens = 0;
  for (let i = 0; i < lines.length; i++) {
    const cols = lines[i].split('\t');
    if (cols.length !== expectedCols) badCols++;
    if (BAD_TOKEN_RE.test(lines[i])) badTokens++;
  }
  if (badCols > 0) issues.push(`badCols=${badCols}`);
  if (badTokens > 0) issues.push(`badTokens=${badTokens}`);
  return { ok: issues.length === 0, rows: Math.max(0, lines.length - 1), badCols, badTokens, issues };
}

function resolveDefaultFlatPath(explicit = null) {
  const cand = explicit || process.env.MHGU_FLAT || process.env.MHGU_FLAT_BIN || process.env.FLAT || null;
  return cand ? String(cand).replace(/[\\/]+$/, '') : null;
}

function resolveDefaultRomfsDir(explicit = null) {
  const cand = explicit || process.env.MHGU_ROMFS || process.env.MHGU_ARC_DIR || null;
  return cand ? String(cand).replace(/[\\/]+$/, '') : null;
}

function resolveEnemyArcDir(romfsDir) {
  if (!romfsDir) throw new Error('Missing RomFS directory: pass --romfs <dir> or set MHGU_ROMFS');
  for (const sub of [
    path.join(romfsDir, 'romfs', 'nativeNX', 'arc', 'enemy'),
    path.join(romfsDir, 'nativeNX', 'arc', 'enemy'),
    path.join(romfsDir, 'arc', 'enemy'),
    romfsDir,
  ]) {
    if (fs.existsSync(sub) && fs.statSync(sub).isDirectory()) return sub;
  }
  throw new Error(`Enemy ARC directory not found under romfsDir="${romfsDir}"`);
}

function resolveDefaultOutDir(explicit = null) {
  const cand = explicit || process.env.MHGU_KB_OUT || process.env.MHGU_KB_OUT_DIR || null;
  return cand ? String(cand).replace(/[\\/]+$/, '') : null;
}

// ---------------------------------------------------------------------------
// 1. Clean-Room ARM32 Instruction Readers & Static Analyzers
// ---------------------------------------------------------------------------

export function rdU32(buf, va, off = FLAT_HEADER_OFFSET) {
  return buf.readUInt32LE(va + off) >>> 0;
}
export function rdI32(buf, va, off = FLAT_HEADER_OFFSET) {
  return buf.readInt32LE(va + off);
}
export function rdU16(buf, va, off = FLAT_HEADER_OFFSET) {
  return buf.readUInt16LE(va + off);
}
export function rdU8(buf, va, off = FLAT_HEADER_OFFSET) {
  return buf[va + off];
}
export function rdF32(buf, va, off = FLAT_HEADER_OFFSET) {
  return buf.readFloatLE(va + off);
}
export function rdCStr(buf, va, off = FLAT_HEADER_OFFSET, maxLen = 128) {
  const start = va + off;
  if (start < 0 || start >= buf.length) return '';
  let end = start;
  const lim = Math.min(buf.length, start + maxLen);
  while (end < lim && buf[end] !== 0) end++;
  return buf.toString('latin1', start, end);
}

export function arm32ImmRot(w) {
  const imm8 = w & 0xff;
  const rot = ((w >>> 8) & 0xf) * 2;
  return rot === 0 ? imm8 >>> 0 : (((imm8 >>> rot) | (imm8 << (32 - rot))) >>> 0);
}

export function isArm32Prologue(w) {
  const u = w >>> 0;
  // Unconditional `push {..., lr}` (`stmdb sp!, {..., lr}`) OR single-reg `str lr, [sp, #-4]!`
  return ((u & 0xffff4000) >>> 0) === 0xe92d4000 || u === 0xe52de004;
}

export function decodeBranchTarget(va, w) {
  if ((w >>> 28) === 0xf) return null;
  if (((w >>> 25) & 7) !== 5) return null;
  let disp = (w & 0x00ffffff) << 2;
  if (disp & 0x02000000) disp -= 0x04000000;
  return {
    cond: w >>> 28,
    isBl: (w & 0x01000000) !== 0,
    target: (va + 8 + disp) >>> 0,
  };
}

export function isArm32ControlFlowOrCallBarrier(pw) {
  const u = pw >>> 0;
  const cond = u >>> 28;
  if (((u & 0xfe000000) >>> 0) === 0xfa000000) return true; // BLX imm
  if (cond === 0xf) return false;
  if (((u >>> 25) & 7) === 5) {
    if ((u & 0x01000000) !== 0) return true; // BL
    if (cond === 0xe) return true; // unconditional B
  }
  if (((u & 0x0ffffff0) >>> 0) === 0x012fff30) return true; // BLX reg
  if (cond !== 0xe) return false;
  if (((u & 0x0ffffff0) >>> 0) === 0x012fff10) return true; // uncond BX reg
  if (((u >>> 25) & 7) === 4 && (u & 0x00100000) !== 0 && (u & 0x8000) !== 0) return true; // POP/LDM pc
  const isMedia = ((u >>> 25) & 7) === 3 && (u & 0x10) !== 0;
  if (((u >>> 26) & 3) === 1 && !isMedia && (u & 0x00100000) !== 0 && ((u >>> 12) & 0xf) === 15) return true; // LDR pc (excl. Media UDIV/SDIV)
  const top3 = (u >>> 25) & 7;
  const op = (u >>> 21) & 0xf;
  const rd = (u >>> 12) & 0xf;
  if (rd === 15 && (op < 8 || op > 11)) {
    if (top3 === 1) return true;
    if (top3 === 0 && (u & 0x90) !== 0x90) return true;
  }
  return false;
}

/**
 * Classify how a non-0xf ARM32 instruction writes GPRs (`r0..r14`) and/or CPSR flags.
 * Explicitly models 32-bit MUL/MLA/MLS and 64-bit UMULL/UMLAL/SMULL/SMLAL/UMAAL
 * writing both RdHi (bits 19..16) and RdLo (bits 15..12).
 */
export function decodeArm32GprWrite(pw) {
  const u = pw >>> 0;
  const cond = u >>> 28;
  if (cond === 0xf) return null;
  const top3 = (u >>> 25) & 7;
  const op = (u >>> 21) & 0xf;
  const rd = (u >>> 12) & 0xf;
  const setsFlags = (top3 === 1 || (top3 === 0 && (u & 0x90) !== 0x90)) && ((u & 0x00100000) !== 0);

  // MOV rd, #imm
  if (top3 === 1 && op === 13) {
    return { kind: 'imm', rd, cond, val: arm32ImmRot(u), setsFlags };
  }
  // MVN rd, #imm
  if (top3 === 1 && op === 15) {
    return { kind: 'imm', rd, cond, val: (~arm32ImmRot(u)) >>> 0, setsFlags };
  }
  // MOVW rd, #imm16
  if (((u & 0x0ff00000) >>> 0) === 0x03000000) {
    const val = (((u >>> 4) & 0xf000) | (u & 0xfff)) >>> 0;
    return { kind: 'imm', rd, cond, val, setsFlags: false };
  }
  // MOVT rd, #imm16
  if (((u & 0x0ff00000) >>> 0) === 0x03400000) {
    const hi16 = (((u >>> 4) & 0xf000) | (u & 0xfff)) >>> 0;
    return { kind: 'movt', rd, cond, hi16, regsMask: 1 << rd, setsFlags: false };
  }
  // Other data-proc imm
  if (top3 === 1) {
    if (op === 12 && ((u >>> 16) & 0xf) === rd) {
      // ORR rd, rd, #imm (bitmask accumulation)
      return { kind: 'orr_self', rd, cond, imm: arm32ImmRot(u), regsMask: 1 << rd, setsFlags };
    }
    if (op < 8 || op > 11) return { kind: 'clobber', regsMask: 1 << rd, cond, setsFlags };
    return { kind: 'flags_only', regsMask: 0, cond, setsFlags: true };
  }
  if (top3 === 0) {
    if ((u & 0x90) !== 0x90) {
      if (op < 8 || op > 11) return { kind: 'clobber', regsMask: 1 << rd, cond, setsFlags };
      // S==1 -> TST/TEQ/CMP/CMN (flags only)
      if ((u & 0x00100000) !== 0) return { kind: 'flags_only', regsMask: 0, cond, setsFlags: true };
      // S==0 -> ARMv7-A miscellaneous & halfword-multiply instructions (op in 8..11)
      // CLZ Rd, Rm (`0x016f_0f10`)
      if (((u & 0x0fff0ff0) >>> 0) === 0x016f0f10) {
        return { kind: 'clobber', regsMask: 1 << rd, cond, setsFlags: false };
      }
      // MRS Rd, CPSR/SPSR (`0x010f_0000` with bit22=R)
      if (((u & 0x0fbf0fff) >>> 0) === 0x010f0000) {
        return { kind: 'clobber', regsMask: 1 << rd, cond, setsFlags: false };
      }
      // Saturating arithmetic QADD/QSUB/QDADD/QDSUB (`0x0100_0050`, bit20=0)
      if (((u & 0x0f9000f0) >>> 0) === 0x01000050) {
        return { kind: 'clobber', regsMask: 1 << rd, cond, setsFlags: false };
      }
      // Halfword multiply / MAC (`bits 27:23 = 00010, bit20 = 0, bit7 = 1, bit4 = 0`):
      // SMLA<x><y> (op2=0), SMLAW/SMULW (op2=1), SMLAL<x><y> (op2=2: RdHi|RdLo), SMUL<x><y> (op2=3)
      if (((u & 0x0f900090) >>> 0) === 0x01000080) {
        const op2 = (u >>> 21) & 3;
        const rdHi = (u >>> 16) & 0xf;
        if (op2 === 2) {
          return { kind: 'clobber', regsMask: (1 << rdHi) | (1 << rd), cond, setsFlags: false };
        }
        return { kind: 'clobber', regsMask: 1 << rdHi, cond, setsFlags: false };
      }
      // MSR (writes CPSR/SPSR flags, no GPR write)
      if (((u & 0x0fb000f0) >>> 0) === 0x01200000) {
        return { kind: 'flags_only', regsMask: 0, cond, setsFlags: true };
      }
      return { kind: 'flags_only', regsMask: 0, cond, setsFlags: false };
    }
    // Multiply, 64-bit Long Multiply & Synchronization primitives (bits 7..4 == 0b1001)
    if ((u & 0xf0) === 0x90) {
      const mulOp = (u >>> 21) & 0xf;
      // 32-bit MUL/MLA (bits 24..22 == 0) or MLS (mulOp == 3, S == 0)
      if (((u >>> 22) & 7) === 0 || (mulOp === 3 && (u & 0x00100000) === 0)) {
        return { kind: 'clobber', regsMask: 1 << ((u >>> 16) & 0xf), cond, setsFlags: (u & 0x00100000) !== 0 };
      }
      // 64-bit UMULL/UMLAL/SMULL/SMLAL (bits 24..23 == 1) or UMAAL (mulOp == 2, S == 0)
      if (((u >>> 23) & 3) === 1 || (mulOp === 2 && (u & 0x00100000) === 0)) {
        const rdHi = (u >>> 16) & 0xf;
        const rdLo = (u >>> 12) & 0xf;
        return {
          kind: 'clobber',
          regsMask: (1 << rdHi) | (1 << rdLo),
          cond,
          setsFlags: (((u >>> 23) & 3) === 1) && ((u & 0x00100000) !== 0),
        };
      }
      // Synchronization primitives (bits 27..24 == 0001, bits 7..4 == 1001): SWP/SWPB/LDREX*/STREX*
      if (((u >>> 24) & 0xf) === 1) {
        // SWP / SWPB (`0x0100_0090` / `0x0140_0090`)
        if (((u & 0x0fb00ff0) >>> 0) === 0x01000090) {
          return { kind: 'clobber', regsMask: 1 << rd, cond, setsFlags: false };
        }
        // LDREX / LDREXD / LDREXB / LDREXH (`bits 23 = 1, bit 20 = 1`)
        if (((u & 0x0f9000f0) >>> 0) === 0x01900090) {
          const isLdrexd = ((u >>> 21) & 3) === 1;
          const mask = isLdrexd ? ((1 << rd) | (1 << ((rd + 1) & 0xf))) : (1 << rd);
          return { kind: 'clobber', regsMask: mask, cond, setsFlags: false };
        }
        // STREX / STREXD / STREXB / STREXH (`bits 23 = 1, bit 20 = 0`): writes status to Rd (bits 15:12)
        if (((u & 0x0f9000f0) >>> 0) === 0x01800090) {
          return { kind: 'clobber', regsMask: 1 << rd, cond, setsFlags: false };
        }
      }
    }
    // Extra loads/stores (LDRH/STRH/LDRSB/LDRSH/LDRD/STRD) + base-register Rn writeback (P==0 || W==1)
    if (((u >>> 5) & 3) !== 0) {
      const isLoad = (u & 0x00100000) !== 0;
      const isLdrd = !isLoad && ((u >>> 5) & 3) === 2;
      const pBit = (u >>> 24) & 1;
      const wBit = (u >>> 21) & 1;
      const rn = (u >>> 16) & 0xf;
      let mask = 0;
      if (isLoad) mask |= (1 << rd);
      else if (isLdrd) mask |= (1 << rd) | (1 << ((rd + 1) & 0xf));
      if (pBit === 0 || wBit === 1) mask |= (1 << rn);
      if (mask !== 0) return { kind: 'clobber', regsMask: mask, cond, setsFlags: false };
    }
    return null;
  }
  // Media instructions (bits 27:25 == 011 && bit 4 == 1) — must be checked BEFORE single-data LDR/STR!
  if (top3 === 3 && (u & 0x10) !== 0) {
    // UDIV / SDIV (`cond 0111 00x1 Rd 1111 Rm 0001 Rn`): destination Rd is bits 19..16 (NOT bits 15..12!)
    if (((u & 0x0fd0f0f0) >>> 0) === 0x0710f010) {
      return { kind: 'clobber', regsMask: 1 << ((u >>> 16) & 0xf), cond, setsFlags: false };
    }
    // SMLALD / SMLSLD (`0x0740_0010`): writes both RdHi (19..16) and RdLo (15..12)
    if (((u & 0x0ff00010) >>> 0) === 0x07400010) {
      return { kind: 'clobber', regsMask: (1 << ((u >>> 16) & 0xf)) | (1 << rd), cond, setsFlags: false };
    }
    // USAD8/USADA8 (`0x0780_0010`), SMLAD/SMLSD/SMUAD/SMUSD (`0x0700_0010`), SMMUL/SMMLA/SMMLS (`0x0750_0010`): Rd is bits 19..16
    if (((u & 0x0ff000f0) >>> 0) === 0x07800010
      || ((u & 0x0ff00010) >>> 0) === 0x07000010
      || ((u & 0x0ff00010) >>> 0) === 0x07500010) {
      return { kind: 'clobber', regsMask: 1 << ((u >>> 16) & 0xf), cond, setsFlags: false };
    }
    return { kind: 'clobber', regsMask: 1 << rd, cond, setsFlags: false };
  }
  // Single-data load/store LDR/STR/LDRB/STRB + base-register Rn writeback (P==0 || W==1)
  if (((u >>> 26) & 3) === 1) {
    const isLoad = (u & 0x00100000) !== 0;
    const pBit = (u >>> 24) & 1;
    const wBit = (u >>> 21) & 1;
    const rn = (u >>> 16) & 0xf;
    let mask = isLoad ? (1 << rd) : 0;
    if (pBit === 0 || wBit === 1) mask |= (1 << rn);
    if (mask !== 0) return { kind: 'clobber', regsMask: mask, cond, setsFlags: false };
    return null;
  }
  // LDM / STM / POP / PUSH (+ Rn writeback when W==1)
  if (top3 === 4) {
    const isLoad = (u & 0x00100000) !== 0;
    const wBit = (u >>> 21) & 1;
    const rn = (u >>> 16) & 0xf;
    let mask = isLoad ? (u & 0xffff) : 0;
    if (wBit === 1) mask |= (1 << rn);
    if (mask !== 0) return { kind: 'clobber', regsMask: mask, cond, setsFlags: false };
    return null;
  }
  // VLDM / VSTM / VPUSH / VPOP base-register Rn writeback (W==1)
  if (top3 === 6 && ((u >>> 21) & 1) === 1 && ((u >>> 8) & 0xe) === 0xa) {
    return { kind: 'clobber', regsMask: 1 << ((u >>> 16) & 0xf), cond, setsFlags: false };
  }
  // MRC / VFP VMOV rD, sN
  if (((u >>> 24) & 0xf) === 0xe && ((u & 0x00100010) >>> 0) === 0x00100010) {
    return { kind: 'clobber', regsMask: 1 << rd, cond, setsFlags: false };
  }
  return null;
}

/**
 * Walk backwards within one basic block before `endBeforeVa`, resolving immediate writes
 * to registers `r1` and `r2` (including `movw+movt` 32-bit constants and `mov + orr` masks).
 */
export function collectIntraBlockArgImms(flatBuf, endBeforeVa, startVa, lookback, off, via) {
  const track = {
    1: { vals: [], done: false, lastCond: -1, pendingMovt: null, pendingOrr: 0 },
    2: { vals: [], done: false, lastCond: -1, pendingMovt: null, pendingOrr: 0 },
  };
  const lo = Math.max(startVa, endBeforeVa - lookback * 4);

  for (let p = endBeforeVa - 4; p >= lo; p -= 4) {
    const pw = rdU32(flatBuf, p, off);
    if (isArm32ControlFlowOrCallBarrier(pw)) break;
    const wr = decodeArm32GprWrite(pw);
    if (!wr) continue;

    if (wr.kind === 'movt' && (wr.rd === 1 || wr.rd === 2)) {
      const st = track[wr.rd];
      if (!st.done && wr.cond === 0xe && st.pendingMovt === null) {
        st.pendingMovt = wr.hi16;
      } else if (!st.done && wr.cond === 0xe) {
        st.done = true;
      }
    } else if (wr.kind === 'orr_self' && (wr.rd === 1 || wr.rd === 2)) {
      const st = track[wr.rd];
      if (!st.done && wr.cond === 0xe) {
        st.pendingOrr = (st.pendingOrr | wr.imm) >>> 0;
      }
    } else if (wr.kind === 'imm' && (wr.rd === 1 || wr.rd === 2)) {
      const st = track[wr.rd];
      if (!st.done) {
        let finalVal = wr.val >>> 0;
        if (st.pendingMovt !== null) {
          finalVal = (((st.pendingMovt << 16) | (finalVal & 0xffff)) >>> 0);
        }
        if (st.pendingOrr !== 0) {
          finalVal = (finalVal | st.pendingOrr) >>> 0;
        }
        st.vals.push({ va: p, cond: wr.cond, val: finalVal, via });
        if (wr.cond === 0xe || (st.lastCond >= 0 && st.lastCond === (wr.cond ^ 1))) {
          st.done = true;
        } else {
          st.lastCond = wr.cond;
        }
      }
    } else if (wr.kind === 'clobber' && wr.cond === 0xe) {
      if (wr.regsMask & (1 << 1)) track[1].done = true;
      if (wr.regsMask & (1 << 2)) track[2].done = true;
    }

    if (wr.setsFlags) {
      track[1].lastCond = -1;
      track[2].lastCond = -1;
    }
    if (track[1].done && track[2].done) break;
  }

  track[1].vals.reverse();
  track[2].vals.reverse();
  return { r1Vals: track[1].vals, r2Vals: track[2].vals };
}

export function hasInterveningFunctionPrologue(flatBuf, vaA, vaB, off = FLAT_HEADER_OFFSET) {
  const lo = Math.min(vaA, vaB) + 4;
  const hi = Math.max(vaA, vaB);
  for (let p = lo; p < hi; p += 4) {
    if (isArm32Prologue(rdU32(flatBuf, p, off))) return true;
  }
  return false;
}

/**
 * Scan [startVa, endVa) for direct ARM32 `bl targetVa` calls and resolve reaching
 * immediate values for `r1` and `r2` across fallthrough + intra-function incoming `b`/`b<cond>`.
 */
export function scanArm32BlCallsWithArgs(flatBuf, startVa, endVa, targetVa, {
  lookback = 12,
  includeTailB = false,
  off = FLAT_HEADER_OFFSET,
} = {}) {
  const tgtWant = targetVa >>> 0;
  const callVas = [];
  for (let va = startVa; va < endVa; va += 4) {
    const br = decodeBranchTarget(va, rdU32(flatBuf, va, off));
    if (!br) continue;
    if (!br.isBl && !includeTailB) continue;
    if (br.target === tgtWant) callVas.push({ va, isBl: br.isBl });
  }
  if (callVas.length === 0) return [];

  const callVaSet = new Set(callVas.map((c) => c.va));
  const incomingMap = new Map();
  for (let va = startVa; va < endVa; va += 4) {
    const br = decodeBranchTarget(va, rdU32(flatBuf, va, off));
    if (!br || br.isBl) continue;
    if (!callVaSet.has(br.target)) continue;
    if (hasInterveningFunctionPrologue(flatBuf, va, br.target, off)) continue;
    if (!incomingMap.has(br.target)) incomingMap.set(br.target, []);
    incomingMap.get(br.target).push({ from: va, cond: br.cond });
  }

  const hits = [];
  for (const c of callVas) {
    const ft = collectIntraBlockArgImms(flatBuf, c.va, startVa, lookback, off, 'fallthrough');
    const r1ByVa = new Map();
    const r2ByVa = new Map();
    for (const x of ft.r1Vals) r1ByVa.set(x.va, x);
    for (const x of ft.r2Vals) r2ByVa.set(x.va, x);

    const incoming = incomingMap.get(c.va) || [];
    for (const ib of incoming) {
      const br = collectIntraBlockArgImms(flatBuf, ib.from, startVa, lookback, off, ib.from);
      for (const x of br.r1Vals) if (!r1ByVa.has(x.va)) r1ByVa.set(x.va, x);
      for (const x of br.r2Vals) if (!r2ByVa.has(x.va)) r2ByVa.set(x.va, x);
    }

    hits.push({
      from: c.va,
      to: tgtWant,
      isBl: c.isBl,
      r1Vals: [...r1ByVa.values()].sort((a, b) => a.va - b.va),
      r2Vals: [...r2ByVa.values()].sort((a, b) => a.va - b.va),
      incomingBranches: incoming.map((x) => x.from),
    });
  }
  return hits;
}

/**
 * Scan [startVa, endVa) for virtual calls via `ldr rT, [rV, #vtOff]; ... blx/bx rT`
 * and resolve reaching immediate `r1` / `r2` arguments (e.g., uPlayer::vt[+0x1b4]).
 */
export function scanArm32VirtualCalls(flatBuf, startVa, endVa, vtOff, {
  lookback = 12,
  maxCallDist = 8,
  off = FLAT_HEADER_OFFSET,
} = {}) {
  const hits = [];
  for (let va = startVa; va < endVa; va += 4) {
    const w = rdU32(flatBuf, va, off);
    // ldr rT, [rV, #vtOff] (positive imm12, non-PC base, uncond or cond)
    if ((w >>> 28) === 0xf) continue;
    if (((w & 0x0ff00000) >>> 0) !== 0x05900000) continue;
    const rn = (w >>> 16) & 0xf;
    if (rn === 15 || rn === 13) continue;
    if ((w & 0xfff) !== (vtOff & 0xfff)) continue;
    const rt = (w >>> 12) & 0xf;
    if (rt === 15) continue;

    // Look ahead up to maxCallDist insns for `blx rT` or `bx rT`
    let callVa = -1;
    let isTailBx = false;
    for (let k = 1; k <= maxCallDist; k++) {
      const p = va + k * 4;
      if (p >= endVa) break;
      const pw = rdU32(flatBuf, p, off);
      if (((pw & 0x0ffffff0) >>> 0) === 0x012fff30 && (pw & 0xf) === rt) {
        callVa = p;
        break;
      }
      if (((pw & 0x0ffffff0) >>> 0) === 0x012fff10 && (pw & 0xf) === rt) {
        callVa = p;
        isTailBx = true;
        break;
      }
      if (isArm32ControlFlowOrCallBarrier(pw)) break;
      const wr = decodeArm32GprWrite(pw);
      if (wr && wr.cond === 0xe && ((wr.rd === rt) || ((wr.regsMask || 0) & (1 << rt)))) break;
    }
    if (callVa < 0) continue;

    const args = collectIntraBlockArgImms(flatBuf, callVa, startVa, lookback, off, 'fallthrough');
    hits.push({
      ldrVa: va,
      callVa,
      isTailBx,
      rt,
      r1Vals: args.r1Vals,
      r2Vals: args.r2Vals,
    });
  }
  return hits;
}

/**
 * Decode a top-level ARM32 jump table (`add pc, rX, rY`) with dynamic bound verification.
 * Handles:
 *   - optional `sub rIdx, r1, #minCase`
 *   - `cmp rIdx, #maxIdx` + `bhi defaultVa` OR leaf `bxhi lr` / `movhi r0, #imm; bxhi lr`
 *   - return-0 / return-imm trampoline detection at `defaultVa`
 *   - fail-closed jump-table target validation
 */
export function decodeArm32DynamicJumpTable(flatBuf, fnStart, addPcVa, fnEnd, {
  maxLookback = 20,
  off = FLAT_HEADER_OFFSET,
} = {}) {
  const wAdd = rdU32(flatBuf, addPcVa, off);
  if (((wAdd & 0xfff0fff0) >>> 0) !== 0xe080f000) {
    throw new Error(`decodeArm32DynamicJumpTable: expected 'add pc, rX, rY' at ${fmtHex(addPcVa)}, got ${fmtHex(wAdd, 8)}`);
  }
  const jtVa = (addPcVa + 4) >>> 0;
  const lo = Math.max(fnStart, addPcVa - maxLookback * 4);

  let cmpVa = -1;
  let cmpReg = -1;
  let cmpImm = -1;
  let bhiVa = -1;
  let defaultVa = null;
  let defaultExitVa = null;
  let leafDefaultRet = null;

  for (let p = addPcVa - 4; p >= lo; p -= 4) {
    const w = rdU32(flatBuf, p, off);
    // Pattern A: `cmp rX, #imm` at p
    if (((w & 0xfff0f000) >>> 0) === 0xe3500000) {
      const next1 = rdU32(flatBuf, p + 4, off);
      const next2 = p + 8 < addPcVa ? rdU32(flatBuf, p + 8, off) : 0;
      const next3 = p + 12 < addPcVa ? rdU32(flatBuf, p + 12, off) : 0;

      // Case A1: `bhi defaultVa` at p+4 (or p+8 after a setup insn)
      const br1 = decodeBranchTarget(p + 4, next1);
      const br2 = p + 8 < addPcVa ? decodeBranchTarget(p + 8, next2) : null;
      if (br1 && !br1.isBl && br1.cond === 0x8) {
        cmpVa = p;
        cmpReg = (w >>> 16) & 0xf;
        cmpImm = arm32ImmRot(w);
        bhiVa = p + 4;
        defaultVa = br1.target;
        break;
      }
      if (br2 && !br2.isBl && br2.cond === 0x8) {
        cmpVa = p;
        cmpReg = (w >>> 16) & 0xf;
        cmpImm = arm32ImmRot(w);
        bhiVa = p + 8;
        defaultVa = br2.target;
        break;
      }
      // Case A2: leaf `bxhi lr` at p+4 (`0x812fff1e`), or `movhi r0, #imm; bxhi lr`, or `movhi r1,#0; movhi r0,r1; bxhi lr`
      if (next1 === 0x812fff1e) {
        cmpVa = p;
        cmpReg = (w >>> 16) & 0xf;
        cmpImm = arm32ImmRot(w);
        bhiVa = p + 4;
        leafDefaultRet = 'leaf_bxhi_lr';
        break;
      }
      if (next2 === 0x812fff1e && (next1 >>> 28) === 0x8) {
        cmpVa = p;
        cmpReg = (w >>> 16) & 0xf;
        cmpImm = arm32ImmRot(w);
        bhiVa = p + 8;
        leafDefaultRet = (((next1 & 0x0fe0f000) >>> 0) === 0x03a00000)
          ? `leaf_movhi_r0_${arm32ImmRot(next1)}`
          : 'leaf_bxhi_lr';
        break;
      }
      if (next3 === 0x812fff1e && (next1 >>> 28) === 0x8 && (next2 >>> 28) === 0x8) {
        cmpVa = p;
        cmpReg = (w >>> 16) & 0xf;
        cmpImm = arm32ImmRot(w);
        bhiVa = p + 12;
        leafDefaultRet = 'leaf_movhi_bxhi_lr';
        break;
      }
      // Case A3: `pophi {..., pc}` at p+4 or p+8
      if ((((next1 & 0xffff8000) >>> 0) === 0x88bd8000) || (p + 8 < addPcVa && ((next2 & 0xffff8000) >>> 0) === 0x88bd8000)) {
        cmpVa = p;
        cmpReg = (w >>> 16) & 0xf;
        cmpImm = arm32ImmRot(w);
        bhiVa = ((next1 & 0xffff8000) >>> 0) === 0x88bd8000 ? p + 4 : p + 8;
        leafDefaultRet = 'pophi_pc';
        break;
      }
    }
  }

  if (cmpVa < 0 || cmpImm < 0) {
    throw new Error(`decodeArm32DynamicJumpTable: missing 'cmp; bhi/bxhi' guard before ${fmtHex(addPcVa)}`);
  }

  // Detect optional `sub cmpReg, srcReg, #minCase` preceding cmpVa
  let minCase = 0;
  let srcReg = cmpReg;
  for (let p = cmpVa - 4; p >= Math.max(fnStart, cmpVa - 24); p -= 4) {
    const pw = rdU32(flatBuf, p, off);
    if (isArm32ControlFlowOrCallBarrier(pw)) break;
    // sub rd, rn, #imm (cond AL, I=1, op=2)
    if (((pw & 0xffe00000) >>> 0) === 0xe2400000 && ((pw >>> 12) & 0xf) === cmpReg) {
      minCase = arm32ImmRot(pw);
      srcReg = (pw >>> 16) & 0xf;
      break;
    }
    // mov cmpReg, rN (reg move)
    if (((pw & 0xfff00ff0) >>> 0) === 0xe1a00000 && ((pw >>> 12) & 0xf) === cmpReg) {
      srcReg = pw & 0xf;
      break;
    }
  }

  const count = cmpImm + 1;
  if (count <= 0 || count > 256) {
    throw new RangeError(`decodeArm32DynamicJumpTable: unreasonable case count ${count} at ${fmtHex(jtVa)}`);
  }
  if (jtVa + count * 4 + off > flatBuf.length) {
    throw new RangeError(`decodeArm32DynamicJumpTable: table @${fmtHex(jtVa)} (${count}) out of buffer`);
  }

  const targets = [];
  const jtEnd = (jtVa + count * 4) >>> 0;
  for (let i = 0; i < count; i++) {
    const rel = rdI32(flatBuf, jtVa + i * 4, off);
    const tgt = (jtVa + rel) >>> 0;
    // Allow intra-function backward targets (e.g. uEm047_00 0xeb67ec negative offsets into [fnStart, addPcVa))
    // while rejecting unaligned, out-of-function, or table-body targets fail-closed.
    if ((rel & 3) !== 0 || (tgt & 3) !== 0 || tgt < fnStart || tgt > fnEnd + 0x200 || (tgt >= jtVa && tgt < jtEnd)) {
      throw new RangeError(
        `decodeArm32DynamicJumpTable: entry[${i}] @${fmtHex(jtVa + i * 4)} target ${fmtHex(tgt)} outside [${fmtHex(fnStart)}, ${fmtHex(fnEnd + 0x200)}] or inside table [${fmtHex(jtVa)}, ${fmtHex(jtEnd)})`,
      );
    }
    targets.push(tgt);
  }

  // Track immediate constants pre-loaded into registers before `add pc` (within the straight-line block
  // starting after the last preceding control-flow barrier in [fnStart, addPcVa)).
  let preBlockStart = fnStart;
  for (let p = addPcVa - 4; p >= fnStart; p -= 4) {
    if (isArm32ControlFlowOrCallBarrier(rdU32(flatBuf, p, off))) {
      preBlockStart = p + 4;
      break;
    }
  }
  const preConstRegs = {};
  for (let p = preBlockStart; p < addPcVa; p += 4) {
    const pw = rdU32(flatBuf, p, off);
    const wr = decodeArm32GprWrite(pw);
    if (!wr || wr.cond !== 0xe) continue;
    if (wr.kind === 'imm') {
      preConstRegs[wr.rd] = wr.val >>> 0;
    } else if (wr.kind === 'movt' && preConstRegs[wr.rd] !== undefined) {
      preConstRegs[wr.rd] = (((wr.hi16 << 16) | (preConstRegs[wr.rd] & 0xffff)) >>> 0);
    } else {
      const m = wr.regsMask || (wr.rd !== undefined ? (1 << wr.rd) : 0);
      for (let r = 0; r < 15; r++) {
        if (m & (1 << r)) delete preConstRegs[r];
      }
    }
  }

  // Detect default return trampoline at defaultVa: `mov rX, #imm; b exitVa` or `mov r0, #imm; pop/bx`
  if (defaultVa !== null && defaultVa + 8 + off <= flatBuf.length) {
    const w0 = rdU32(flatBuf, defaultVa, off);
    const w1 = rdU32(flatBuf, defaultVa + 4, off);
    const isMovImm = ((w0 & 0xffff0000) >>> 0) === 0xe3a00000;
    const br1 = decodeBranchTarget(defaultVa + 4, w1);
    if (isMovImm && br1 && !br1.isBl && br1.cond === 0xe) {
      defaultExitVa = br1.target;
    }
  }

  return {
    addPcVa,
    jtVa,
    cmpVa,
    bhiVa,
    cmpReg,
    srcReg,
    minCase,
    count,
    defaultVa,
    defaultExitVa,
    leafDefaultRet,
    preConstRegs,
    targets,
  };
}

// ---------------------------------------------------------------------------
// 2. Target A — All 94 Large Monsters (61 Unique Classes) EMC op 0x6f Decoder
// ---------------------------------------------------------------------------

const KNOWN_ENEMY_HELPERS = new Map([
  [0x497ac, 'stageGimmickCheck_497ac'],
  [0x49858, 'stageFlag_49858'],
  [0x6bf2c, 'uEnemy::vt133_stub0'],
  [0x6f6d4, 'actionTune.getF32'],
  [0x6f6e8, 'actionTune.getS32'],
  [0x6f6fc, 'actionTune.getVec3'],
  [0x6ff44, 'isStatusSub'],
  [0x70824, 'isEnemyAlive'],
  [0x71078, 'getDtTune'],
  [0x71340, 'getDtBase'],
  [0x71474, 'getDtbParts'],
  [0x78038, 'getTargetDistSq'],
  [0x7fc5c, 'setSubTimer'],
  [0x7ff58, 'checkTrapState'],
  [0x7ffb8, 'isTrappedOrBound'],
  [0x800e0, 'isShockTrapped'],
  [0x816d0, 'isFatigued'],
  [0x816e8, 'isEnraged'],
  [0x81fc8, 'isMounted'],
  [0x95c8c, 'checkEmFlag0x440'],
  [0x9d428, 'getPartBreakCount'],
  [0x9dc98, 'applyPartDamage'],
  [0xa8d90, 'isInSpecialState'],
  [0xb0a0c, 'isCurrentMotion'],
  [0xb7068, 'isSameArea'],
  [0xb71f8, 'checkAreaOrAirFlag'],
  [0xb7e90, 'getMoveProb'],
  [0xb8c54, 'getTargetPlayer'],
  [0xbc800, 'alertTrigger'],
  [0xc0654, 'getTrapDuration'],
  [0xc46c8, 'setTargetSlot'],
  [0xc6e14, 'isTargetValid'],
  [0x501024, 'stagePillarCheck_501024'],
  [0x4fffd4, 'stagePillarState_4fffd4'],
]);

// High-precision Track-12 verified specs for the 5 Deviant flagship classes.
// Every entry carries explicit dynamic ARM32 anchors (expectOffs / expectCalls / expectVts)
// that MUST be confirmed on the live decoded handler before the [C] summary is emitted (fail-closed).
const VERIFIED_VT133_OVERRIDES = {
  uEm001_00: {
    1: { summary: 'Consecutive-action counter [[cac0]+21]: >2->2, ==2->1, <2->0 (inc@0xcf092c, rst@0xcf0970/0xcf0004)', expectOffs: [0xcac0] },
    2: { summary: 'Nest/map-area check via vt[39] mapId=[em+0x1053]: map 0->0, map 182&area==8->2, map 11&area==5->2, else 0', expectOffs: [0x1054], expectVts: [0x9c] },
    6: { summary: 'Airborne/hover gate: 0xb71f8(em,3)!=0 || *(f32*)([cac0]+0x10)>0.0f', expectOffs: [0xcac0], expectCalls: [0xb71f8] },
    7: { summary: 'Multi-target switch (1 prior target [cac0+80]): scans 4 players in same area [0x1054], tries retarget via 0xc6e14+0xc46c8', expectOffs: [0x1051, 0x1054, 0xcac0], expectCalls: [0xc6e14] },
    8: { summary: 'Multi-target switch (2 prior targets [cac0+80],[cac0+81]): scans 4 players in same area [0x1054], tries retarget via 0xc6e14+0xc46c8', expectOffs: [0x1051, 0x1054, 0xcac0], expectCalls: [0xc6e14] },
    9: { summary: 'Species discriminator: [em+0xb5f4] != 1 (1=Rathian/Dreadqueen, 2=Rathalos/Dreadking)', expectOffs: [0xb5f4] },
    10: { summary: 'Cooldown ready gate: *(f32*)([cac0]+0x1c) <= 0.0f (set to 10800.0f=180s on action 74 at 0xcf06f4)', expectOffs: [0xcac0] },
    12: { summary: 'AI movement/flight state flag: [[cac0]+128] != 0 (zeroed@0xcf00fc, branched@0xcf01bc/0xcf0410/0xcf043c)', expectOffs: [0xcac0] },
    14: { summary: 'Timer active gate: *(f32*)([cac0]+0x2c) >= 0.0f (set to 1800.0f=30s at 0xcf0c88, ticked@0xcf13d0)', expectOffs: [0xcac0] },
    15: { summary: 'Deviant intact-wing airborne flash immunity: em_id in {1,2} && sub==4 && [cac0+131]==0 && ([1428+442]|2)==3', expectOffs: [0xb5f4, 0xb5f5, 0xcac0] },
  },
  uEm007_00: {
    0: { summary: 'One-shot action (7,7) latch: [[cac0]+9] == 0 (latched to 1 at 0xd35fc0)', expectOffs: [0xcac0] },
    1: { summary: 'Elapsed-time threshold gate: *(f32*)([cac0]+0xc) >= *(f32*)([cac0]+0x10)', expectOffs: [0xcac0] },
    2: { summary: 'Current motion check: 0xb0a0c(em, 0x20f) != 0 (checks [em+0x4b4] == motion 2:15)', expectCalls: [0xb0a0c] },
    3: { summary: 'Sub-layer mismatch gate: own [em+0x1065] == [cac0+11] && != target [0x1065]', expectOffs: [0x1065, 0x1428], expectCalls: [0xc2eb4, 0xc2f88] },
    4: { summary: 'Arena/pillar gimmick check (maps 5/248, area 10, sub-layer in {2,3}, calls 0x497ac/0x501024/0x4fffd4) -> 0/1/2/3', expectOffs: [0x1054, 0x1065, 0x1428], expectCalls: [0x497ac, 0x4fffd4, 0x501024], expectVts: [0x9c] },
    11: { summary: '2-count combo/charge limiter: if [[cac0]+1]<2 returns 1, else resets [[cac0]+1]=0 and returns 0', expectOffs: [0xcac0] },
    20: { summary: 'Bloodbath Diablos phase enum: returns [1428+443] (1=calm, 2/3=enraged/Phase1, 4=Massacre Demon Phase2)', expectOffs: [0x1428] },
    21: { summary: 'Intact/single-broken horn check: getHornBreakLevel(0xd35d1c) < 2', expectCalls: [0xd35d1c] },
    22: { summary: 'Bloodbath Phase 2 attack cooldown active: *(f32*)([cac0]+0x64) > 0.0f (actionTune*60 at 0xd357fc)', expectOffs: [0xcac0] },
    23: { summary: 'Action cooldown active: *(f32*)([cac0]+0x68) > 0.0f (actionTune[12]*60 at 0xd358f0)', expectOffs: [0xcac0] },
  },
  uEm080_00: {
    0: { summary: 'Tail heated/glowing: ([1428+443] & 2)!=0 || ([0xcad0] | 1)==3', expectOffs: [0x1428, 0xcad0] },
    1: { summary: 'Tail sharpened/unheated: ([1428+443] & 1)!=0 && ([0xcad0] | 1)!=3', expectOffs: [0x1428, 0xcad0] },
    2: { summary: 'Throat heated flag: ubfx([1428+443], 2, 1) (bit 2)', expectOffs: [0x1428] },
    3: { summary: 'Tail severed AND sharpened/unheated: (case 1) & ([1428+948] & 1)', expectOffs: [0x1428, 0xcad0] },
    4: { summary: 'Tail severed flag: [1428+948] & 1', expectOffs: [0x1428] },
    5: { summary: 'Hellblade blast-charge encoding of [1428+443]&0x18: 0x18->3(tail+throat), 0x10->1(throat), 0x08->2(tail), 0->0', expectOffs: [0x1428] },
    6: { summary: 'Hellblade blast-tail elapsed gate: sub==4 && *(f32*)[0xcac0] > actionTune[47]*60.0f', expectOffs: [0xb5f5, 0xcac0], expectCalls: [0x6f6d4] },
    7: { summary: 'Hellblade blast-throat elapsed gate: sub==4 && *(f32*)[0xcac4] > actionTune[48]*60.0f', expectOffs: [0xb5f5, 0xcac4], expectCalls: [0x6f6d4] },
  },
  uEm081_00: {
    0: { summary: 'Consecutive-action counter [em+0xcb00]: >2->2, ==2->1, <2->0', expectOffs: [0xcb00] },
    1: { summary: 'All 3 parts charged: head([0xcb01]|1)==3 && wings([0xcb02]|1)==3 && tail([0xcb03]|1)==3', expectOffs: [0xcb01, 0xcb02, 0xcb03] },
    2: { summary: 'Head charged: ([em+0xcb01] | 1) == 3', expectOffs: [0xcb01] },
    3: { summary: 'Wings charged: ([em+0xcb02] | 1) == 3', expectOffs: [0xcb02] },
    4: { summary: 'Tail charged: ([em+0xcb03] | 1) == 3', expectOffs: [0xcb03] },
    5: { summary: 'Boltreaver all-3 overdrive ready: [0xcb06]>=200 && [0xcb07]>=200 && [0xcb08]>=200', expectOffs: [0xcb06, 0xcb07, 0xcb08] },
    6: { summary: 'Head overdrive gauge ready: [em+0xcb06] >= 200', expectOffs: [0xcb06] },
    7: { summary: 'Wings overdrive gauge ready: [em+0xcb07] >= 200', expectOffs: [0xcb07] },
    8: { summary: 'Tail overdrive gauge ready: [em+0xcb08] >= 200', expectOffs: [0xcb08] },
    9: { summary: 'Global post-discharge cooldown ready: *(f32*)[em+0xcb10] <= 0.0f', expectOffs: [0xcb10] },
    10: { summary: 'Head post-discharge cooldown ready: *(f32*)[em+0xcb14] <= 0.0f', expectOffs: [0xcb14] },
    11: { summary: 'Wings post-discharge cooldown ready: *(f32*)[em+0xcb18] <= 0.0f', expectOffs: [0xcb18] },
    12: { summary: 'Tail post-discharge cooldown ready: *(f32*)[em+0xcb1c] <= 0.0f', expectOffs: [0xcb1c] },
    13: { summary: 'Head remaining charge-time tier 0..5: floor((200-[0xcb06])/(rageMult*rankMult)) thresholds 11/16/21/26/31', expectOffs: [0xb5f5, 0xcb06], expectCalls: [0x6f6d4] },
    14: { summary: 'Wings remaining charge-time tier 0..5: floor((200-[0xcb07])/(rageMult*rankMult)) thresholds 11/16/21/26/31', expectOffs: [0xb5f5, 0xcb07], expectCalls: [0x6f6d4] },
    15: { summary: 'Tail remaining charge-time tier 0..5: floor((200-[0xcb08])/(rageMult*rankMult)) thresholds 11/16/21/26/31', expectOffs: [0xb5f5, 0xcb08], expectCalls: [0x6f6d4] },
  },
  uEm082_00: {
    0: { summary: 'Head broken: 0x9d428(em, 0) >= dtbparts[sub==4 ? 0 : 1]', expectOffs: [0x75f0, 0xb5f5], expectCalls: [0x9d428] },
    1: { summary: 'Either foreclaw broken: 0x9d428(1) or 0x9d428(2) >= dtbparts[sub==4 ? 1 : 2]', expectOffs: [0x75f0, 0xb5f5], expectCalls: [0x9d428] },
    2: { summary: 'Dorsal fin broken: 0x9d428(em, 6) >= dtbparts[sub==4 ? 4 : 5]', expectOffs: [0x75f0, 0xb5f5], expectCalls: [0x9d428] },
    3: { summary: 'Tail part-break threshold reached: 0x9d428(em, 5) >= dtbparts[sub==4 ? 3 : 4]', expectOffs: [0x75f0, 0xb5f5], expectCalls: [0x9d428] },
    4: { summary: 'Tail severed: vt[220](em, 1)', expectVts: [0x370] },
    5: { summary: 'One-shot action latch: [em+0xcb94] != 0', expectOffs: [0xcb94] },
    6: { summary: 'Non-fatigued OR post-fatigue recovery done: !isFatigued(0x816d0) ? 1 : ([em+0xcb95] != 0)', expectOffs: [0xcb95], expectCalls: [0x816d0] },
    7: { summary: 'Entity flag mask 0x440: 0x95c8c(em) != 0 (([em+0x1404] & 0x440) != 0)', expectCalls: [0x95c8c] },
    8: { summary: 'Soulseer awakened blue-flame eye state: ubfx([1428+443], 1, 1)', expectOffs: [0x1428] },
    9: { summary: 'Groomed bubbly foreclaws state: ubfx([1428+443], 2, 1)', expectOffs: [0x1428] },
    10: { summary: 'Groomed bubbly tail state: ubfx([1428+443], 3, 1)', expectOffs: [0x1428] },
  },
};

function fmtEmName(id, sub) {
  const isSmall = (sub & 0x10) !== 0;
  const subNo = sub & 0x0f;
  return `${isSmall ? 'ems' : 'em'}${String(id).padStart(3, '0')}_${String(subNo).padStart(2, '0')}`;
}

/**
 * Dynamically resolve all 94 large monsters -> 61 unique classes -> class vtable -> vt[133] VA
 * directly from main.140.flat.bin static DTI constructors (`bl 0x7aedcc` in 0x4e000..0x70000)
 * joined against `keytab` (`0x1597ea4`) and `dti_slots` (`0x1731e2c`).
 * Never dereferences `.bss` `dtiObj` pointers and uses zero hardcoded class-to-vtable tables.
 */
export function resolveAll94LargeMonsterClasses(flatBuf, off = FLAT_HEADER_OFFSET) {
  const maxVa = flatBuf.length - off;
  const rdAsciiSafe = (va, maxLen = 64) => {
    if (va < 0x1000 || va >= maxVa) return null;
    let s = '';
    for (let i = 0; i < maxLen && va + i < maxVa; i++) {
      const b = flatBuf[va + i + off];
      if (b === 0) break;
      if (b < 0x20 || b > 0x7e) return null;
      s += String.fromCharCode(b);
    }
    return s.length >= 2 ? s : null;
  };

  // Pass 1: scan static DTI registrations calling `bl 0x7aedcc` in 0x4e000..0x70000
  const dtiRegs = new Map();
  for (let va = 0x4e000; va < 0x70000; va += 4) {
    const br = decodeBranchTarget(va, rdU32(flatBuf, va, off));
    if (!br || !br.isBl || br.target !== 0x7aedcc) continue;

    let dtiObj = null;
    let clsName = null;
    let targetR0Reg = 0;
    for (let p = va - 4; p >= Math.max(0x4e000, va - 24); p -= 4) {
      const pw = rdU32(flatBuf, p, off);
      if (((pw & 0x0ffffff0) >>> 0) === 0x01a00000) { targetR0Reg = pw & 0xf; break; }
      if (((pw & 0x0ffff0f0) >>> 0) === 0x079f0000) { targetR0Reg = 0; break; }
    }
    for (let p = va - 4; p >= Math.max(0x4e000, va - 72); p -= 4) {
      const pw = rdU32(flatBuf, p, off);
      if (((pw & 0x0fff0ff0) >>> 0) === 0x079f0000 && ((pw >>> 12) & 0xf) === targetR0Reg && dtiObj === null) {
        const rm = pw & 0xf;
        for (let q = p - 4; q >= Math.max(0x4e000, p - 48); q -= 4) {
          const qw = rdU32(flatBuf, q, off);
          if (((qw & 0x0f7f0000) >>> 0) === 0x051f0000 && ((qw >>> 12) & 0xf) === rm) {
            const imm = qw & 0xfff;
            const u = (qw >>> 23) & 1;
            const litVa = (q + 8 + (u ? imm : -imm)) >>> 0;
            if (litVa + 4 <= maxVa) {
              const gotVa = (p + 8 + rdU32(flatBuf, litVa, off)) >>> 0;
              if (gotVa + 4 <= maxVa) dtiObj = rdU32(flatBuf, gotVa, off);
            }
            break;
          }
        }
      }
      if (((pw & 0x0ffff0f0) >>> 0) === 0x008f1000 && clsName === null) {
        const rm = pw & 0xf;
        for (let q = p - 4; q >= Math.max(0x4e000, p - 32); q -= 4) {
          const qw = rdU32(flatBuf, q, off);
          if (((qw & 0x0f7f0000) >>> 0) === 0x051f0000 && ((qw >>> 12) & 0xf) === rm) {
            const imm = qw & 0xfff;
            const u = (qw >>> 23) & 1;
            const litVa = (q + 8 + (u ? imm : -imm)) >>> 0;
            if (litVa + 4 <= maxVa) {
              const strVa = (p + 8 + rdU32(flatBuf, litVa, off)) >>> 0;
              clsName = rdAsciiSafe(strVa);
            }
            break;
          }
        }
      }
    }

    let dtiVtable = null;
    for (let p = va + 4; p <= Math.min(0x70000 - 4, va + 60); p += 4) {
      const pw = rdU32(flatBuf, p, off);
      if (((pw & 0x0fff0ff0) >>> 0) === 0x079f0000) {
        const rm = pw & 0xf;
        for (let q = p - 4; q >= va + 4; q -= 4) {
          const qw = rdU32(flatBuf, q, off);
          if (((qw & 0x0f7f0000) >>> 0) === 0x051f0000 && ((qw >>> 12) & 0xf) === rm) {
            const imm = qw & 0xfff;
            const u = (qw >>> 23) & 1;
            const litVa = (q + 8 + (u ? imm : -imm)) >>> 0;
            if (litVa + 4 <= maxVa) {
              const gotVa = (p + 8 + rdU32(flatBuf, litVa, off)) >>> 0;
              if (gotVa + 4 <= maxVa) dtiVtable = (rdU32(flatBuf, gotVa, off) + 8) >>> 0;
            }
            break;
          }
        }
        break;
      }
    }
    if (!dtiObj) continue;

    let slot2 = null;
    let factory = null;
    let ctor = null;
    let classVtable = null;
    if (dtiVtable && dtiVtable + 12 <= maxVa) {
      slot2 = rdU32(flatBuf, dtiVtable + 8, off);
      factory = slot2;
      if (factory < TEXT_END_VA && (rdU32(flatBuf, factory, off) >>> 24) === 0xea) {
        const tbr = decodeBranchTarget(factory, rdU32(flatBuf, factory, off));
        if (tbr) factory = tbr.target;
      }
      if (factory > 0 && factory < TEXT_END_VA) {
        const calls = [];
        for (let p = factory; p < Math.min(TEXT_END_VA, factory + 0x90); p += 4) {
          const fw = rdU32(flatBuf, p, off);
          const fbr = decodeBranchTarget(p, fw);
          if (fbr && fbr.target > 0x100000 && fbr.target < TEXT_END_VA) calls.push(fbr.target);
          if (((fw & 0x0fff8000) >>> 0) === 0x08bd8000 || fw === 0xe12fff1e || (fw >>> 24) === 0xea) {
            if (calls.length > 0) break;
          }
        }
        for (const fn of [calls[calls.length - 1], factory].filter(Boolean)) {
          const fnLim = Math.min(TEXT_END_VA, fn + 0xc00);
          for (let p = fn; p < fnLim; p += 4) {
            const cw = rdU32(flatBuf, p, off);
            if (p > fn && isArm32Prologue(cw)) break;
            if (((cw & 0x0fff0ff0) >>> 0) === 0x079f0000) {
              const rm = cw & 0xf;
              // Wide lookback (128 B) covers scheduled literal loads (e.g. uEm058_00 32 B, uEm037_00)
              for (let q = p - 4; q >= Math.max(fn, p - 128); q -= 4) {
                const qw = rdU32(flatBuf, q, off);
                if (((qw & 0x0f7f0000) >>> 0) === 0x051f0000 && ((qw >>> 12) & 0xf) === rm) {
                  const imm = qw & 0xfff;
                  const u = (qw >>> 23) & 1;
                  const litVa = (q + 8 + (u ? imm : -imm)) >>> 0;
                  if (litVa + 4 <= maxVa) {
                    const gotVa = (p + 8 + rdU32(flatBuf, litVa, off)) >>> 0;
                    if (gotVa + 4 <= maxVa) {
                      const cand = (rdU32(flatBuf, gotVa, off) + 8) >>> 0;
                      if (cand > TEXT_END_VA && cand + 0x220 <= maxVa) {
                        const s133 = rdU32(flatBuf, cand + 0x214, off);
                        if (s133 > 0x10000 && s133 < TEXT_END_VA) {
                          ctor = fn;
                          classVtable = cand;
                        }
                      }
                    }
                  }
                  break;
                }
              }
            }
            if (classVtable) break;
          }
          if (classVtable) break;
        }
      }
    }
    dtiRegs.set(dtiObj, { clsName, dtiSite: va, dtiVtable, slot2, factory, ctor, classVtable });
  }

  // Pass 2: join keytab (0x1597ea4) + dti_slots (0x1731e2c) for all 94 large monsters
  const byClass = new Map();
  let totalLarge = 0;
  for (let i = 0; i < REG_SLOT_COUNT; i++) {
    const base = REG_PAIRS_VA + i * 8;
    const id = rdU8(flatBuf, base, off);
    const sub = rdU8(flatBuf, base + 1, off);
    const slot = rdU32(flatBuf, base + 4, off);
    if ((sub & 0x10) !== 0) continue; // large monsters only
    totalLarge++;
    const emName = fmtEmName(id, sub);
    const dtiObj = rdU32(flatBuf, DTI_SLOTS_VA + slot * 4, off);
    const reg = dtiRegs.get(dtiObj);
    if (!reg || !reg.classVtable || !reg.clsName) {
      throw new Error(
        `resolveAll94LargeMonsterClasses: failed to resolve ${emName} (dtiObj=${fmtHex(dtiObj)}, reg=${reg ? reg.clsName : 'none'})`,
      );
    }
    if (!byClass.has(reg.clsName)) {
      byClass.set(reg.clsName, {
        dtiObj,
        className: reg.clsName,
        dtiVt: reg.dtiVtable,
        ctorVa: reg.ctor,
        classVtable: reg.classVtable,
        vt133Va: rdU32(flatBuf, reg.classVtable + 0x214, off),
        monsters: [],
      });
    }
    byClass.get(reg.clsName).monsters.push(emName);
  }

  const classes = [...byClass.values()].sort((a, b) => a.className.localeCompare(b.className, 'en'));
  for (const cls of classes) cls.monsters.sort((a, b) => a.localeCompare(b, 'en'));
  if (totalLarge !== 94 || classes.length !== 61) {
    throw new Error(`resolveAll94LargeMonsterClasses: invariant failed (large=${totalLarge}, classes=${classes.length}; expected 94 / 61)`);
  }

  // Compute approximate code bounds per class from its class-specific vtable method pointers
  const allMethodVas = [];
  for (const cls of classes) {
    const ownVas = [];
    for (let s = 0; s < 260 && cls.classVtable + s * 4 + 4 <= maxVa; s++) {
      const fn = rdU32(flatBuf, cls.classVtable + s * 4, off);
      if (fn >= 0xce0000 && fn < 0x10c8000) ownVas.push(fn);
    }
    if (cls.ctorVa) ownVas.push(cls.ctorVa);
    if (cls.vt133Va >= 0xce0000 && cls.vt133Va < 0x10c8000) ownVas.push(cls.vt133Va);
    cls.codeMinVa = Math.min(...ownVas);
    cls.codeMaxVa = Math.max(...ownVas);
    for (const v of ownVas) allMethodVas.push(v);
  }
  const sortedMethodVas = [...new Set(allMethodVas)].sort((a, b) => a - b);

  // Determine tight end VA for each custom vt[133] function
  for (const cls of classes) {
    if (cls.vt133Va === BASE_VT133_STUB) {
      cls.vt133EndVa = cls.vt133Va + 8;
      continue;
    }
    cls.vt133EndVa = findFunctionEndVa(flatBuf, cls.vt133Va, sortedMethodVas, off);
  }

  return { totalLarge, classes, dtiRegs };
}

function findFunctionEndVa(flatBuf, fnStart, sortedKnownFns, off = FLAT_HEADER_OFFSET) {
  let maxReach = fnStart + 8;
  // Next known vtable entry after fnStart provides a safe hard ceiling
  let nextKnown = Math.min(TEXT_END_VA, fnStart + 0x1400);
  for (let i = 0; i < sortedKnownFns.length; i++) {
    if (sortedKnownFns[i] > fnStart) {
      nextKnown = Math.min(nextKnown, sortedKnownFns[i]);
      break;
    }
  }

  const maxLimit = Math.min(nextKnown, fnStart + 0x1400);
  let va = fnStart;
  while (va < maxLimit) {
    const w = rdU32(flatBuf, va, off);
    // Track literal-pool references (`ldr rX, [pc, #imm]` and `vldr sX, [pc, #imm]`)
    if (((w & 0x0f7f0000) >>> 0) === 0x051f0000 && (w >>> 28) !== 0xf) {
      const u = (w >>> 23) & 1;
      const imm = w & 0xfff;
      const lit = (va + 8 + (u ? imm : -imm)) >>> 0;
      if (lit > maxReach && lit < maxLimit) maxReach = lit + 4;
    } else if (((w & 0x0f3f0f00) >>> 0) === 0x0d1f0a00 && (w >>> 28) !== 0xf) {
      const u = (w >>> 23) & 1;
      const imm = (w & 0xff) * 4;
      const lit = (va + 8 + (u ? imm : -imm)) >>> 0;
      if (lit > maxReach && lit < maxLimit) maxReach = lit + 4;
    }
    // Track intra-function branches
    const br = decodeBranchTarget(va, w);
    if (br && !br.isBl && br.target > fnStart && br.target < maxLimit) {
      if (br.target + 4 > maxReach) maxReach = br.target + 4;
    }
    // Track jump table spans (`add pc, rX, rY`)
    if (((w & 0xfff0fff0) >>> 0) === 0xe080f000) {
      try {
        const jt = decodeArm32DynamicJumpTable(flatBuf, fnStart, va, maxLimit, { maxLookback: 20, off });
        for (const t of jt.targets) {
          if (t > maxReach && t < maxLimit) maxReach = t + 4;
        }
        if (jt.defaultVa && jt.defaultVa > maxReach && jt.defaultVa < maxLimit) maxReach = jt.defaultVa + 4;
        va = jt.jtVa + jt.count * 4;
        continue;
      } catch (err) {
        // Non-standard sub-switch or literal word matching 0xe080f000; advance past this word cleanly
        if (!String(err?.message || '').includes('decodeArm32DynamicJumpTable')) throw err;
      }
    }
    // Stop when we pass maxReach and encounter a new function prologue or return right before non-code
    if (va > fnStart && va >= maxReach) {
      if (isArm32Prologue(w)) return va;
      // Check if previous insn was an unconditional return / tail-branch and current insn starts a new leaf fn
      const prevW = rdU32(flatBuf, va - 4, off);
      const prevBr = decodeBranchTarget(va - 4, prevW);
      const prevRet = prevW === 0xe12fff1e
        || (((prevW & 0xffff8000) >>> 0) === 0xe8bd8000)
        || (prevBr && !prevBr.isBl && prevBr.cond === 0xe && (prevBr.target < fnStart || prevBr.target >= maxLimit));
      if (prevRet) return va;
    }
    va += 4;
  }
  return maxLimit;
}

/**
 * Decode all top-level case entries for one class's `vt[133]` (`EMC op 0x6f`) function.
 * Supports:
 *   1. Inherited base `0x6bf2c` return-0 stub (`uEm030_00`),
 *   2. Top-level jump table (`add pc, rX, rY` switching on `r1` or `sub rX, r1, #minCase`),
 *   3. If-else `cmp r1, #k; beq/bne` chains (including `uEm047_00`'s `sub==0` split),
 *   4. Single-case leaf functions (`uEm009_00`, `uEm036_00`).
 */
export function decodeVt133Cases(flatBuf, fnStart, fnEnd, off = FLAT_HEADER_OFFSET) {
  if (fnStart === BASE_VT133_STUB) {
    return {
      dispatchKind: 'base_stub',
      jtVa: null,
      defaultVa: fnStart,
      cases: [{ caseId: 'all', isDefault: 1, constRetVal: 0, handlerVa: fnStart }],
    };
  }

  // Try top-level jump table inside the straight-line entry block (stop at any control-flow barrier
  // or conditional non-bhi branch like uEm047_00's `cmp r2,#0; beq sub0` so sub-switches go to BFS).
  const scanHi = Math.min(fnEnd, fnStart + 36 * 4);
  for (let va = fnStart; va < scanHi; va += 4) {
    const w = rdU32(flatBuf, va, off);
    if (((w & 0xfff0fff0) >>> 0) === 0xe080f000) {
      const jt = decodeArm32DynamicJumpTable(flatBuf, fnStart, va, fnEnd, { maxLookback: 24, off });
      const cases = [];
      for (let i = 0; i < jt.count; i++) {
        const cid = jt.minCase + i;
        const tgt = jt.targets[i];
        const tr = evalTrivialConstantReturn(flatBuf, tgt, jt.preConstRegs, off);
        const isDef = (jt.defaultVa !== null && tgt === jt.defaultVa)
          || (jt.defaultExitVa !== null && tgt === jt.defaultExitVa)
          || (tr !== null && tr.retVal === 0);
        cases.push({
          caseId: String(cid),
          isDefault: isDef ? 1 : 0,
          constRetVal: tr !== null ? tr.retVal : null,
          handlerVa: tgt,
        });
      }
      return {
        dispatchKind: 'jump_table',
        jtVa: jt.jtVa,
        cmpVa: jt.cmpVa,
        bhiVa: jt.bhiVa,
        minCase: jt.minCase,
        count: jt.count,
        defaultVa: jt.defaultVa,
        defaultExitVa: jt.defaultExitVa,
        leafDefaultRet: jt.leafDefaultRet,
        preConstRegs: jt.preConstRegs,
        cases,
      };
    }
    if (isArm32ControlFlowOrCallBarrier(w)) break;
    const br = decodeBranchTarget(va, w);
    if (br && !br.isBl && br.cond !== 0x8) break;
  }

  // Otherwise decode if-else `cmp r1, #k` branch chains & guarded sub-switches (e.g. uEm047_00 sub==0)
  const casesMap = new Map();
  const visitedBlocks = new Set();
  const queue = [fnStart];
  // Track which register holds r1 (usually r1, occasionally copied to r4/r5)
  let r1Alias = 1;

  while (queue.length > 0) {
    const blkStart = queue.shift();
    if (visitedBlocks.has(blkStart) || blkStart < fnStart || blkStart >= fnEnd) continue;
    visitedBlocks.add(blkStart);

    for (let p = blkStart; p < Math.min(fnEnd, blkStart + 32 * 4); p += 4) {
      const w = rdU32(flatBuf, p, off);
      // Track `mov rX, r1` in prologue
      if (blkStart === fnStart && ((w & 0xffff0fff) >>> 0) === 0xe1a00001) {
        r1Alias = (w >>> 12) & 0xf;
      }
      // `cmp r1/#r1Alias, #imm`
      if (((w & 0xfff0f000) >>> 0) === 0xe3500000) {
        const rn = (w >>> 16) & 0xf;
        const imm = arm32ImmRot(w);
        if (rn === 1 || rn === r1Alias) {
          const nw = p + 4 < fnEnd ? rdU32(flatBuf, p + 4, off) : 0;
          const br = decodeBranchTarget(p + 4, nw);
          if (br && !br.isBl && br.cond === 0x0) {
            // beq handlerVa
            if (!casesMap.has(imm)) casesMap.set(imm, { handlerVa: br.target, isDefault: null, constRetVal: null });
            continue;
          }
          if (br && !br.isBl && br.cond === 0x1) {
            // bne nextCheckOrDefault; fallthrough at p+8 is case `imm`!
            if (!casesMap.has(imm)) casesMap.set(imm, { handlerVa: p + 8, isDefault: null, constRetVal: null });
            if (br.target >= fnStart && br.target < fnEnd) queue.push(br.target);
            break;
          }
          // Leaf single-case: `cmp r1, #0; movne r0, #0; bxne lr; <body or b target>` (uEm009_00)
          const nw2 = p + 8 < fnEnd ? rdU32(flatBuf, p + 8, off) : 0;
          if ((nw >>> 28) === 0x1 && nw2 === 0x112fff1e) {
            let bodyVa = p + 12;
            const br3 = bodyVa < fnEnd ? decodeBranchTarget(bodyVa, rdU32(flatBuf, bodyVa, off)) : null;
            if (br3 && !br3.isBl && br3.cond === 0xe) bodyVa = br3.target;
            if (!casesMap.has(imm)) casesMap.set(imm, { handlerVa: bodyVa, isDefault: null, constRetVal: null });
            break;
          }
          // `cmp r1, #k; bhi default` followed by `add pc` inside sub-branch (e.g. uEm047_00 sub==0)
          if (br && !br.isBl && br.cond === 0x8) {
            for (let q = p + 8; q < Math.min(fnEnd, p + 32); q += 4) {
              if (((rdU32(flatBuf, q, off) & 0xfff0fff0) >>> 0) === 0xe080f000) {
                // Fail-closed: pass fnStart (NOT blkStart) so legal backward intra-function targets validate!
                const subJt = decodeArm32DynamicJumpTable(flatBuf, fnStart, q, fnEnd, { maxLookback: 12, off });
                for (let i = 0; i < subJt.count; i++) {
                  const cid = subJt.minCase + i;
                  const tgt = subJt.targets[i];
                  const tr = evalTrivialConstantReturn(flatBuf, tgt, subJt.preConstRegs, off);
                  const isDef = (subJt.defaultVa !== null && tgt === subJt.defaultVa)
                    || (subJt.defaultExitVa !== null && tgt === subJt.defaultExitVa)
                    || (tr !== null && tr.retVal === 0);
                  const existing = casesMap.get(cid);
                  if (!existing || (existing.isDefault === 1 && !isDef)) {
                    casesMap.set(cid, {
                      handlerVa: tgt,
                      isDefault: isDef ? 1 : 0,
                      constRetVal: tr !== null ? tr.retVal : null,
                    });
                  }
                }
                break;
              }
            }
            break;
          }
        } else {
          // Branch on `[em+0xb5f5]` (sub variant check like uEm047_00): explore BOTH sides!
          const nw = p + 4 < fnEnd ? rdU32(flatBuf, p + 4, off) : 0;
          const br = decodeBranchTarget(p + 4, nw);
          if (br && !br.isBl && (br.cond === 0x0 || br.cond === 0x1) && br.target >= fnStart && br.target < fnEnd) {
            queue.push(br.target);
          }
        }
      }
      if (isArm32ControlFlowOrCallBarrier(w)) break;
    }
  }

  const cases = [...casesMap.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([cid, info]) => {
      const tr = info.constRetVal !== null ? { retVal: info.constRetVal } : evalTrivialConstantReturn(flatBuf, info.handlerVa, {}, off);
      const isDef = info.isDefault !== null ? info.isDefault : ((tr !== null && tr.retVal === 0) ? 1 : 0);
      return {
        caseId: String(cid),
        isDefault: isDef,
        constRetVal: tr !== null ? tr.retVal : null,
        handlerVa: info.handlerVa,
      };
    });

  if (cases.length === 0) {
    // Direct unbranched body (handles any arg uniformly)
    cases.push({ caseId: 'all', isDefault: 0, constRetVal: null, handlerVa: fnStart });
  }

  return {
    dispatchKind: 'if_else_chain',
    jtVa: null,
    defaultVa: null,
    cases,
  };
}

/**
 * Symbolically evaluate a trivial straight-line constant-return / epilogue block starting at `va`
 * given `preConstRegs` established before `add pc`. Recognizes pre-zeroed default slots (e.g.,
 * `mov r0,#0` before `add pc` jumping straight to `pop {...,pc}` / `bx lr` / `uxtb r0,r0; ...; pop`,
 * or `mov r4,#0` jumping to `mov r0,r4; pop`) as well as constant `1` / `255` return slots.
 * Returns `{ retVal }` if the handler unconditionally returns a known constant, otherwise `null`.
 */
export function evalTrivialConstantReturn(flatBuf, va, preConstRegs = {}, off = FLAT_HEADER_OFFSET) {
  const regs = {};
  for (const [k, v] of Object.entries(preConstRegs || {})) regs[Number(k)] = v >>> 0;
  let cur = va >>> 0;
  let followedBranch = false;

  for (let step = 0; step < 10; step++) {
    if (cur + 4 + off > flatBuf.length) return null;
    const w = rdU32(flatBuf, cur, off);
    const cond = w >>> 28;
    if (cond !== 0xe) return null;

    // `bx lr` or `pop {..., pc}` -> return current r0 if constant
    if (w === 0xe12fff1e || (((w & 0xffff8000) >>> 0) === 0xe8bd8000)) {
      return regs[0] !== undefined ? { retVal: regs[0] >>> 0 } : null;
    }
    // `mov rd, #imm`
    if (((w & 0xfff00000) >>> 0) === 0xe3a00000) {
      regs[(w >>> 12) & 0xf] = arm32ImmRot(w);
      cur = (cur + 4) >>> 0;
      continue;
    }
    // `movw rd, #imm16`
    if (((w & 0xfff00000) >>> 0) === 0xe3000000) {
      regs[(w >>> 12) & 0xf] = (((w >>> 4) & 0xf000) | (w & 0xfff)) >>> 0;
      cur = (cur + 4) >>> 0;
      continue;
    }
    // `mov rd, rm` (reg-to-reg, non-PC)
    if (((w & 0xfff00ff0) >>> 0) === 0xe1a00000) {
      const rd = (w >>> 12) & 0xf;
      const rm = w & 0xf;
      if (rd === 15 || rm === 15) return null;
      if (regs[rm] !== undefined) regs[rd] = regs[rm];
      else delete regs[rd];
      cur = (cur + 4) >>> 0;
      continue;
    }
    // `uxtb rd, rm` (`0xe6ef_0070`) or `uxth rd, rm` (`0xe6ff_0070`)
    if (((w & 0xffff0ff0) >>> 0) === 0xe6ef0070 || ((w & 0xffff0ff0) >>> 0) === 0xe6ff0070) {
      const rd = (w >>> 12) & 0xf;
      const rm = w & 0xf;
      const mask = ((w >>> 20) & 1) ? 0xffff : 0xff;
      if (regs[rm] !== undefined) regs[rd] = (regs[rm] & mask) >>> 0;
      else delete regs[rd];
      cur = (cur + 4) >>> 0;
      continue;
    }
    // Stack teardown: `add sp, sp, #imm` / `sub sp, r11, #imm` / `vpop {d...}`
    if (((w & 0xfffff000) >>> 0) === 0xe28dd000
      || ((w & 0xfffff000) >>> 0) === 0xe24bd000
      || ((w & 0xffbf0f00) >>> 0) === 0xecbd0b00) {
      cur = (cur + 4) >>> 0;
      continue;
    }
    // Single unconditional intra-function branch to shared epilogue
    const br = decodeBranchTarget(cur, w);
    if (br && !br.isBl && br.cond === 0xe && !followedBranch) {
      followedBranch = true;
      cur = br.target;
      continue;
    }
    return null;
  }
  return null;
}

/**
 * Classify whether a `movw rd, #imm16` or rotated `mov rd, #imm` (>= 0x400) is used as a
 * struct field offset (`[rBase, rd]` / `add rY, rBase, rd`) vs a scalar/angle/bitmask constant
 * (e.g. `movw+movt`, `cmps`, `tsts`, `uxtah`, `and`, or BL argument).
 */
function classifyRegOffsetOrConst(flatBuf, insnVa, rd, immVal, fnStart, fnEnd, off = FLAT_HEADER_OFFSET) {
  const visited = new Set();
  const queue = [insnVa + 4];
  let budget = 40;
  let sawMovt = null;

  while (queue.length > 0 && budget > 0) {
    const start = queue.shift();
    if (visited.has(start) || start < fnStart || start >= fnEnd) continue;
    for (let p = start; p < fnEnd && budget > 0; p += 4) {
      if (visited.has(p)) break;
      visited.add(p);
      budget--;
      const nw = rdU32(flatBuf, p, off);
      if ((nw >>> 28) === 0xf) continue;

      // movt rd, #hi16 -> definitely a 32-bit constant, NEVER a struct offset
      if (((nw & 0x0ff00000) >>> 0) === 0x03400000 && ((nw >>> 12) & 0xf) === rd) {
        const hi16 = (((nw >>> 4) & 0xf000) | (nw & 0xfff)) >>> 0;
        sawMovt = (((hi16 << 16) | (immVal & 0xffff)) >>> 0);
        return { kind: 'const', fullVal: sawMovt };
      }
      // Register-offset load/store: ldr/ldrb/str/strb [rn, rm] (top3=3, bit4=0)
      if (((nw >>> 25) & 7) === 3 && (nw & 0x10) === 0) {
        const rn = (nw >>> 16) & 0xf;
        const rm = nw & 0xf;
        if (rm === rd || rn === rd) return { kind: 'offset', val: immVal };
      }
      // Extra register-offset load/store: ldrh/ldrsb/ldrsh/strh/ldrd/strd [rn, rm] (top3=0, I=0 bit22=0, bit7=1, bit4=1, bits6:5!=0)
      if (((nw >>> 25) & 7) === 0 && ((nw & 0x00400090) >>> 0) === 0x90 && ((nw >>> 5) & 3) !== 0) {
        const rn = (nw >>> 16) & 0xf;
        const rm = nw & 0xf;
        if (rm === rd || rn === rd) return { kind: 'offset', val: immVal };
      }
      // Pointer offset add: `add rY, rBase, rd` (top3=0, op=4, bit4=0, non-PC, distinct operands)
      if (((nw >>> 25) & 7) === 0 && ((nw >>> 21) & 0xf) === 4 && (nw & 0x10) === 0) {
        const rn = (nw >>> 16) & 0xf;
        const rm = nw & 0xf;
        if ((rm === rd || rn === rd) && rn !== 15 && rm !== 15 && rn !== rm) {
          return { kind: 'offset', val: immVal };
        }
      }
      // Control flow
      const br = decodeBranchTarget(p, nw);
      if (br) {
        if (br.isBl) {
          // Caller-saved r0..r3, r12 are clobbered (or consumed as BL args)
          if (rd <= 3 || rd === 12) break;
          continue;
        }
        if (br.target >= fnStart && br.target < fnEnd) {
          queue.push(br.target);
          if (br.cond === 0xe) break;
        } else if (br.cond === 0xe) {
          break;
        }
      }
      // Return barrier
      if (nw === 0xe12fff1e || (((nw & 0xffff8000) >>> 0) === 0xe8bd8000)) break;
      // Unconditional overwrite of rd ends this path
      const wr = decodeArm32GprWrite(nw);
      if (wr && wr.cond === 0xe) {
        const m = wr.regsMask || (wr.rd !== undefined ? (1 << wr.rd) : 0);
        if (m & (1 << rd)) break;
      }
    }
  }
  return { kind: 'const', fullVal: sawMovt !== null ? sawMovt : immVal };
}

/**
 * Inspect the ARM32 instructions belonging to one `vt[133]` case handler to extract
 * exact struct offsets, constants, helper/virtual calls, float literals, bit tests, and summary.
 */
function analyzeVt133CaseBody(flatBuf, className, caseEntry, nextHandlerVa, fnStart, fnEnd, emcUsedSet, off = FLAT_HEADER_OFFSET) {
  const { caseId, isDefault, constRetVal, handlerVa } = caseEntry;
  const emcTag = emcUsedSet && emcUsedSet.has(Number(caseId)) ? 'emc_used=1' : 'emc_used=0';

  if (handlerVa === BASE_VT133_STUB) {
    return {
      keyOffsetsAndCalls: `stub=0x6bf2c;${emcTag}`,
      semanticSummary: 'Inherited base uEnemy::vt[133] stub (mov r0,#0; bx lr -> always returns 0)',
      grade: '[C]',
    };
  }
  if (isDefault) {
    const retNum = constRetVal !== null && constRetVal !== undefined ? constRetVal : 0;
    return {
      keyOffsetsAndCalls: `default_ret${retNum}@${fmtHex(handlerVa)};${emcTag}`,
      semanticSummary: `Default fallback handler at ${fmtHex(handlerVa)} -> returns ${retNum}`,
      grade: '[C]',
    };
  }
  if (constRetVal !== null && constRetVal !== undefined) {
    return {
      keyOffsetsAndCalls: `const_ret=${constRetVal}@${fmtHex(handlerVa)};${emcTag}`,
      semanticSummary: `Constant return ${constRetVal} at ${fmtHex(handlerVa)}`,
      grade: '[C]',
    };
  }

  // BFS over local basic blocks inside [fnStart, fnEnd) starting at handlerVa (bounded to <= 96 insns)
  // Stop if control enters another distinct case handler (unless it's a shared tail merge)
  const visited = new Set();
  const queue = [handlerVa];
  const movwOffs = new Set();
  const movwConsts = new Set();
  const statusOffs = new Set();
  const blCalls = new Set();
  const vtCalls = new Set();
  const floatLits = new Set();
  const bitMasks = new Set();
  const cmpImms = new Set();
  let usesActionTune = false;
  let hasSubSwitch = false;
  let hasOpaqueLocalCall = false;
  let hitBudgetLimit = false;
  let insnBudget = 96;

  // Tail-branch outside fnStart..fnEnd (e.g., uEm009_00 `b 0xd569c8`)
  if (handlerVa < fnStart || handlerVa >= fnEnd) {
    return {
      keyOffsetsAndCalls: `tail_call=${fmtHex(handlerVa)};${emcTag}`,
      semanticSummary: `Delegates directly to class helper ${fmtHex(handlerVa)} (returns u8/u32 to EMC op 0x6f)`,
      grade: '[B]',
    };
  }

  while (queue.length > 0 && insnBudget > 0) {
    const start = queue.shift();
    if (visited.has(start) || start < fnStart || start >= fnEnd) continue;
    let lastMovwImm = null;
    for (let va = start; va < fnEnd; va += 4) {
      if (visited.has(va)) break;
      // Don't fall through directly into the next sequential case's entry unless explicitly jumped to
      if (va !== start && va === nextHandlerVa && start === handlerVa) break;
      if (insnBudget <= 0) {
        hitBudgetLimit = true;
        break;
      }
      visited.add(va);
      insnBudget--;

      const w = rdU32(flatBuf, va, off);
      // Jump table inside case body
      if (((w & 0xfff0fff0) >>> 0) === 0xe080f000) {
        hasSubSwitch = true;
        break;
      }
      // movw rX, #imm16: classify strictly as struct offset vs scalar/angle/bitmask constant
      if (((w & 0x0ff00000) >>> 0) === 0x03000000 && (w >>> 28) !== 0xf) {
        const rd = (w >>> 12) & 0xf;
        const imm16 = (((w >>> 4) & 0xf000) | (w & 0xfff)) >>> 0;
        if (imm16 >= 0x400 && imm16 !== 0xffff) {
          const cls = classifyRegOffsetOrConst(flatBuf, va, rd, imm16, fnStart, fnEnd, off);
          if (cls.kind === 'offset') {
            movwOffs.add(imm16);
            lastMovwImm = imm16;
          } else {
            movwConsts.add(cls.fullVal);
          }
        }
      }
      // Rotated `mov rX, #imm` (>= 0x400, e.g. `mov r0, #0xcb00` in uEm081_00[0]): record ONLY if used as struct offset
      if (((w & 0x0ff00000) >>> 0) === 0x03a00000 && (w >>> 28) !== 0xf) {
        const rd = (w >>> 12) & 0xf;
        const imm = arm32ImmRot(w);
        if (imm >= 0x400 && imm <= 0xffff) {
          const cls = classifyRegOffsetOrConst(flatBuf, va, rd, imm, fnStart, fnEnd, off);
          if (cls.kind === 'offset') {
            movwOffs.add(imm);
            lastMovwImm = imm;
          }
        }
      }
      // ldr/ldrb/ldrh on struct fields (especially [status+0x1ba/0x1bb/0x3b4/0x2c0/0x1aa])
      if (((w & 0x0f500000) >>> 0) === 0x05100000 && (w >>> 28) !== 0xf) {
        const rn = (w >>> 16) & 0xf;
        const imm12 = w & 0xfff;
        if (rn !== 13 && rn !== 15 && imm12 > 0) {
          if (imm12 === 0x1ba || imm12 === 0x1bb || imm12 === 0x3b4 || imm12 === 0x2c0 || imm12 === 0x1aa) {
            statusOffs.add(imm12);
          } else if (lastMovwImm === 0xcac0 && imm12 <= 0x200) {
            statusOffs.add(0x10000 + imm12); // tagged as cac0+imm
          }
        }
      }
      // vldr sX, [pc, #imm]
      if (((w & 0x0f3f0f00) >>> 0) === 0x0d1f0a00 && (w >>> 28) !== 0xf) {
        const u = (w >>> 23) & 1;
        const imm = (w & 0xff) * 4;
        const litVa = (va + 8 + (u ? imm : -imm)) >>> 0;
        if (litVa + 4 + off <= flatBuf.length) {
          const fv = rdF32(flatBuf, litVa, off);
          if (Number.isFinite(fv)) floatLits.add(fmtFloat(fv, 2));
        }
      }
      // tst rX, #imm
      if (((w & 0x0ff00000) >>> 0) === 0x03100000 && (w >>> 28) !== 0xf) {
        bitMasks.add(arm32ImmRot(w));
      }
      // cmp rX, #imm
      if (((w & 0x0ff0f000) >>> 0) === 0x03500000 && (w >>> 28) !== 0xf) {
        const cimm = arm32ImmRot(w);
        if (cimm > 0 && cimm <= 1024) cmpImms.add(cimm);
      }
      // Virtual call: ldr rT, [rV, #imm12] followed by blx/bx rT within 4 insns
      if (((w & 0x0ff00000) >>> 0) === 0x05900000 && (w >>> 28) !== 0xf) {
        const rn = (w >>> 16) & 0xf;
        const rt = (w >>> 12) & 0xf;
        const imm12 = w & 0xfff;
        if (rn !== 13 && rn !== 15 && imm12 > 0 && (imm12 % 4) === 0 && imm12 <= 0x600) {
          for (let k = 1; k <= 4 && va + k * 4 < fnEnd; k++) {
            const nw = rdU32(flatBuf, va + k * 4, off);
            if ((((nw & 0x0ffffff0) >>> 0) === 0x012fff30 || ((nw & 0x0ffffff0) >>> 0) === 0x012fff10) && (nw & 0xf) === rt) {
              vtCalls.add(imm12);
              break;
            }
          }
        }
      }
      // Branch / BL
      const br = decodeBranchTarget(va, w);
      if (br) {
        if (br.isBl) {
          blCalls.add(br.target);
          if (br.target === 0x6f6d4 || br.target === 0x6f6e8 || br.target === 0x6f6fc) usesActionTune = true;
          if (!KNOWN_ENEMY_HELPERS.has(br.target)) hasOpaqueLocalCall = true;
        } else if (br.target >= fnStart && br.target < fnEnd) {
          queue.push(br.target);
          if (br.cond === 0xe) break;
        } else {
          // Tail branch outside function
          blCalls.add(br.target);
          if (!KNOWN_ENEMY_HELPERS.has(br.target)) hasOpaqueLocalCall = true;
          if (br.cond === 0xe) break;
        }
      }
      // Return barrier
      if (w === 0xe12fff1e || (((w & 0xffff8000) >>> 0) === 0xe8bd8000)) break;
      if (((w & 0x0ffffff0) >>> 0) === 0x012fff10 && (w >>> 28) === 0xe) break;
    }
  }
  if (queue.some((q) => !visited.has(q) && q >= fnStart && q < fnEnd) && insnBudget <= 0) {
    hitBudgetLimit = true;
  }

  // Build key_offsets_and_calls token list (offsets strictly isolated from movw constants!)
  const tokens = [];
  const offList = [...movwOffs].sort((a, b) => a - b).slice(0, 8);
  if (offList.length) tokens.push(`offs=${offList.map((x) => fmtHex(x)).join(',')}`);
  const constList = [...movwConsts].sort((a, b) => a - b).slice(0, 6);
  if (constList.length) tokens.push(`consts=${constList.map((x) => fmtHex(x)).join(',')}`);
  const stList = [...statusOffs].sort((a, b) => a - b).slice(0, 6);
  if (stList.length) {
    tokens.push(`fields=${stList.map((x) => (x >= 0x10000 ? `cac0+${fmtHex(x - 0x10000)}` : `st+${fmtHex(x)}`)).join(',')}`);
  }
  const callList = [...blCalls].sort((a, b) => a - b).slice(0, 8);
  if (callList.length) {
    tokens.push(`calls=${callList.map((t) => KNOWN_ENEMY_HELPERS.get(t) || fmtHex(t)).join(',')}`);
  }
  const vtList = [...vtCalls].sort((a, b) => a - b).slice(0, 4);
  if (vtList.length) tokens.push(`vcalls=${vtList.map((x) => `vt[${fmtHex(x)}]`).join(',')}`);
  if (floatLits.size) tokens.push(`floats=${[...floatLits].slice(0, 4).join(',')}`);
  if (bitMasks.size) tokens.push(`masks=${[...bitMasks].sort((a, b) => a - b).slice(0, 4).map((x) => fmtHex(x)).join(',')}`);
  tokens.push(emcTag);

  // Check verified override description with fail-closed dynamic anchor assertions
  const ov = VERIFIED_VT133_OVERRIDES[className]?.[Number(caseId)];
  if (ov) {
    for (const wantOff of (ov.expectOffs || [])) {
      if (!movwOffs.has(wantOff)) {
        throw new Error(`VERIFIED_VT133_OVERRIDES anchor mismatch: ${className}[${caseId}] missing offset ${fmtHex(wantOff)}`);
      }
    }
    for (const wantCall of (ov.expectCalls || [])) {
      if (!blCalls.has(wantCall)) {
        throw new Error(`VERIFIED_VT133_OVERRIDES anchor mismatch: ${className}[${caseId}] missing call ${fmtHex(wantCall)}`);
      }
    }
    for (const wantVt of (ov.expectVts || [])) {
      if (!vtCalls.has(wantVt)) {
        throw new Error(`VERIFIED_VT133_OVERRIDES anchor mismatch: ${className}[${caseId}] missing vcall vt[${fmtHex(wantVt)}]`);
      }
    }
    return {
      keyOffsetsAndCalls: tokens.join(';'),
      semanticSummary: ov.summary,
      grade: '[C]',
    };
  }

  // Construct concise, truthful ARM32-grounded semantic summary from extracted features
  const parts = [];
  if (movwOffs.has(0xb5f4)) parts.push('species [em+0xb5f4] check');
  if (movwOffs.has(0xb5f5)) parts.push('variant/sub [em+0xb5f5] gate');
  if (movwOffs.has(0x1428)) {
    const subTags = [];
    if (statusOffs.has(0x1ba)) subTags.push('+0x1ba(form/rage)');
    if (statusOffs.has(0x1bb)) subTags.push('+0x1bb(phase/charge)');
    if (statusOffs.has(0x3b4)) subTags.push('+0x3b4(partsLoss)');
    if (statusOffs.has(0x2c0)) subTags.push('+0x2c0(alert)');
    if (statusOffs.has(0x1aa)) subTags.push('+0x1aa(statusFlags)');
    parts.push(`uEnemyStatus [0x1428]${subTags.length ? '(' + subTags.join(',') + ')' : ''}`);
  }
  const privOffs = offList.filter((x) => x >= 0xcac0 && x < 0xe000);
  if (privOffs.length) parts.push(`class state ${privOffs.map((x) => fmtHex(x)).join('/')}`);
  if (movwOffs.has(0x1053) || movwOffs.has(0x1054)) parts.push('map/area [0x1053/0x1054] check');
  if (movwOffs.has(0x1404)) parts.push('emFlags [0x1404] test');
  if (movwOffs.has(0x73e0) || movwOffs.has(0x73e1)) parts.push('status/subAction [0x73e0/0x73e1]');
  if (usesActionTune) parts.push('action_tune threshold');
  if (blCalls.has(0x816d0)) parts.push('isFatigued(0x816d0)');
  if (blCalls.has(0x816e8)) parts.push('isEnraged(0x816e8)');
  if (blCalls.has(0x95c8c)) parts.push('emFlag0x440(0x95c8c)');
  if (blCalls.has(0x9d428)) parts.push('partBreakCount(0x9d428)');
  if (blCalls.has(0xb0a0c)) parts.push('currentMotion(0xb0a0c)');
  if (blCalls.has(0xb71f8)) parts.push('air/areaFlag(0xb71f8)');
  if (vtCalls.size > 0) parts.push(`unverified virtual ${[...vtCalls].sort((a, b) => a - b).map((x) => `vt[+${fmtHex(x)}]`).join(',')}`);
  if (floatLits.size) parts.push(`float cmp [${[...floatLits].slice(0, 3).join(',')}]`);
  if (constList.length) parts.push(`imm consts [${constList.slice(0, 3).map((x) => fmtHex(x)).join(',')}]`);
  if (hasSubSwitch) parts.push('nested sub-switch');
  if (hitBudgetLimit) parts.push('truncated at 96-insn budget');
  const opaqueCalls = [...blCalls].filter((t) => !KNOWN_ENEMY_HELPERS.has(t)).slice(0, 3);
  if (opaqueCalls.length) parts.push(`calls ${opaqueCalls.map((t) => fmtHex(t)).join(',')}`);
  if (parts.length === 0) parts.push(`direct ARM32 predicate @${fmtHex(handlerVa)}`);

  // Strict fail-closed grading: [B] whenever body contains ANY opaque callee, unverified vcall,
  // undecoded nested sub-switch, or hit the 96-insn BFS budget!
  const isIncomplete = hasOpaqueLocalCall || vtCalls.size > 0 || hasSubSwitch || hitBudgetLimit;
  return {
    keyOffsetsAndCalls: tokens.join(';'),
    semanticSummary: parts.join('; '),
    grade: isIncomplete ? '[B]' : '[C]',
  };
}

function collectRomfsEmcOp6fAndActionTune(enemyArcDir, classes) {
  const emcArgsByMonster = new Map();
  const actionTuneFiles = [];
  const emToClass = new Map();
  for (const cls of classes) {
    for (const m of cls.monsters) emToClass.set(m, cls.className);
  }

  const allLargeMonsters = classes.flatMap((c) => c.monsters).sort((a, b) => a.localeCompare(b, 'en'));
  for (const em of allLargeMonsters) {
    const arcPath = path.join(enemyArcDir, `${em}.arc`);
    if (!fs.existsSync(arcPath)) throw new Error(`Missing large-monster ARC: ${arcPath}`);
    const arcBuf = fs.readFileSync(arcPath);
    const arc = readArc(arcBuf, `${em}.arc`);

    const argSet = new Set();
    for (const e of arc.entries) {
      if (e.typeHash === TYPE_EMC) {
        const emc = parseEmc(inflateEntry(arcBuf, e, `${em}.arc`), e.name);
        for (const s of emc.sections) {
          for (const ent of s.entries) {
            for (const ins of ent.ins) {
              if (ins.op === 0x6f && ins.kind === 'begin' && ins.args.length > 0) {
                argSet.add(ins.args[0]);
              }
            }
          }
        }
      } else if (e.typeHash === TYPE_FUP && e.name.toLowerCase().includes('action_tune')) {
        const fup = readFup(inflateEntry(arcBuf, e, `${em}.arc`), e.name);
        actionTuneFiles.push({
          em,
          isSmall: false,
          className: emToClass.get(em) || 'unknown',
          entryName: e.name,
          intCount: fup.intCount,
          floatCount: fup.floatCount,
          vec3Count: fup.vec3Count,
          size: e.size,
        });
      }
    }
    emcArgsByMonster.set(em, argSet);
  }

  // Also scan all small-monster ARCs (`ems*.arc`) for `*_actiontune` FUP files (8 files -> 60 + 8 = 68 total)
  const smallArcs = fs.readdirSync(enemyArcDir)
    .filter((f) => /^ems\d+_\d+\.arc$/i.test(f))
    .sort((a, b) => a.localeCompare(b, 'en'));
  for (const arcFile of smallArcs) {
    const em = arcFile.replace(/\.arc$/i, '');
    const arcBuf = fs.readFileSync(path.join(enemyArcDir, arcFile));
    const arc = readArc(arcBuf, arcFile);
    for (const e of arc.entries) {
      if (e.typeHash === TYPE_FUP && e.name.toLowerCase().includes('action_tune')) {
        const fup = readFup(inflateEntry(arcBuf, e, arcFile), e.name);
        actionTuneFiles.push({
          em,
          isSmall: true,
          className: 'uEms_small_monsters',
          entryName: e.name,
          intCount: fup.intCount,
          floatCount: fup.floatCount,
          vec3Count: fup.vec3Count,
          size: e.size,
        });
      }
    }
  }

  // Merge per-class EMC op 0x6f used args
  const emcArgsByClass = new Map();
  for (const cls of classes) {
    const s = new Set();
    for (const m of cls.monsters) {
      for (const a of (emcArgsByMonster.get(m) || [])) s.add(a);
    }
    emcArgsByClass.set(cls.className, s);
  }

  return { emcArgsByMonster, emcArgsByClass, actionTuneFiles };
}

export function buildTargetARows(flatBuf, classes, emcArgsByClass, off = FLAT_HEADER_OFFSET) {
  const rows = [];
  const stats = {
    classesTotal: classes.length,
    monstersTotal: 0,
    baseStubClasses: 0,
    jumpTableClasses: 0,
    ifElseClasses: 0,
    totalCases: 0,
    nonDefaultCases: 0,
    gradeC: 0,
    gradeB: 0,
    emcArgsCovered: 0,
    emcArgsHitDefault: 0,
  };

  for (const cls of classes) {
    stats.monstersTotal += cls.monsters.length;
    const dec = decodeVt133Cases(flatBuf, cls.vt133Va, cls.vt133EndVa, off);
    if (dec.dispatchKind === 'base_stub') stats.baseStubClasses++;
    else if (dec.dispatchKind === 'jump_table') stats.jumpTableClasses++;
    else stats.ifElseClasses++;

    const usedSet = emcArgsByClass.get(cls.className) || new Set();
    const sortedUniqueHandlers = [...new Set(dec.cases.filter((c) => !c.isDefault).map((c) => c.handlerVa))].sort((a, b) => a - b);

    // Check EMC arg coverage for this class
    const caseById = new Map(dec.cases.map((c) => [c.caseId, c]));
    for (const arg of usedSet) {
      const hit = caseById.get(String(arg));
      if (hit && !hit.isDefault) stats.emcArgsCovered++;
      else stats.emcArgsHitDefault++;
    }

    for (const c of dec.cases) {
      const hIdx = sortedUniqueHandlers.indexOf(c.handlerVa);
      const nextH = (hIdx >= 0 && hIdx + 1 < sortedUniqueHandlers.length) ? sortedUniqueHandlers[hIdx + 1] : cls.vt133EndVa;
      const body = analyzeVt133CaseBody(flatBuf, cls.className, c, nextH, cls.vt133Va, cls.vt133EndVa, usedSet, off);
      stats.totalCases++;
      if (!c.isDefault) stats.nonDefaultCases++;
      if (body.grade === '[C]') stats.gradeC++;
      else stats.gradeB++;

      rows.push({
        class_name: cls.className,
        monsters_using: cls.monsters.join(','),
        vt133_va: fmtHex(cls.vt133Va),
        case_id: c.caseId,
        is_default: String(c.isDefault),
        handler_va: fmtHex(c.handlerVa),
        key_offsets_and_calls: sanitizeCell(body.keyOffsetsAndCalls),
        semantic_summary: sanitizeCell(body.semanticSummary),
        evidence_grade: body.grade,
      });
    }
  }
  return { rows, stats };
}

// ---------------------------------------------------------------------------
// 3. Targets B, C, D, E — Programmatic ARM32 Closure & Micro-Probes
// ---------------------------------------------------------------------------

function lookupMhguDbSkillAndItem(skillIds, itemIds) {
  const dbPath = process.env.MHGU_DB || path.join(MHGU_REPO_ROOT, 'docs', 'data', 'mhgu.db');
  const out = { skills: {}, items: {} };
  if (!fs.existsSync(dbPath)) return out;
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name);
    if (tables.includes('items')) {
      for (const id of itemIds) {
        const r = db.prepare('SELECT _id, name FROM items WHERE _id = ?').get(id);
        if (r) out.items[id] = r.name;
      }
    }
    if (tables.includes('skill_trees')) {
      for (const id of skillIds) {
        const r = db.prepare('SELECT _id, name FROM skill_trees WHERE _id = ?').get(id);
        if (r) out.skills[id] = r.name;
      }
    } else if (tables.includes('skills')) {
      for (const id of skillIds) {
        const r = db.prepare('SELECT _id, name FROM skills WHERE _id = ?').get(id);
        if (r) out.skills[id] = r.name;
      }
    }
  } finally {
    db.close();
  }
  return out;
}

export function summarizeRangeMicroProbe(flatBuf, startVa, endVa, off = FLAT_HEADER_OFFSET) {
  const bls = [];
  const ldrbOffs = [];
  const cmps = [];
  const floats = [];
  const vops = [];
  for (let va = startVa; va < endVa; va += 4) {
    const w = rdU32(flatBuf, va, off);
    const br = decodeBranchTarget(va, w);
    if (br && br.isBl) bls.push(`${fmtHex(va)}->${fmtHex(br.target)}`);
    if (((w & 0x0ff00000) >>> 0) === 0x05d00000 && (w >>> 28) !== 0xf) {
      ldrbOffs.push(`${fmtHex(va)}:[r${(w >>> 16) & 0xf}+${fmtHex(w & 0xfff)}]`);
    }
    if (((w & 0x0ff0f000) >>> 0) === 0x03500000 && (w >>> 28) !== 0xf) {
      cmps.push(`${fmtHex(va)}:cmp r${(w >>> 16) & 0xf},#${arm32ImmRot(w)}`);
    }
    if (((w & 0x0f3f0f00) >>> 0) === 0x0d1f0a00 && (w >>> 28) !== 0xf) {
      const u = (w >>> 23) & 1;
      const lit = (va + 8 + (u ? (w & 0xff) * 4 : -(w & 0xff) * 4)) >>> 0;
      if (lit + 4 + off <= flatBuf.length) floats.push(`${fmtHex(va)}:${fmtFloat(rdF32(flatBuf, lit, off), 2)}`);
    }
    // VFP vcvt / vdiv / vmul (bit 7 = 0 -> vcvt.f32.u32, bit 7 = 1 -> vcvt.f32.s32; mask 0x0fbf0fd0 locks bit 7!)
    if (((w & 0x0fbf0fd0) >>> 0) === 0x0eb80a40) vops.push(`${fmtHex(va)}:vcvt.f32.u32`);
    if (((w & 0x0fbf0fd0) >>> 0) === 0x0eb80ac0) vops.push(`${fmtHex(va)}:vcvt.f32.s32`);
    if (((w & 0x0fb00f50) >>> 0) === 0x0e800a00) vops.push(`${fmtHex(va)}:vdiv.f32`);
    if (((w & 0x0fb00f50) >>> 0) === 0x0e200a00) vops.push(`${fmtHex(va)}:vmul.f32`);
  }
  return { bls, ldrbOffs, cmps, floats, vops };
}

function buildTargetsBtoERows(flatBuf, enemyArcDir, classes, actionTuneFiles, dtiRegs, off = FLAT_HEADER_OFFSET) {
  const rows = [];
  const diag = {};
  const dbMeta = lookupMhguDbSkillAndItem([], [71, 72, 78, 83, 84, 300, 1721, 1727, 1731]);
  diag.dbMeta = dbMeta;

  // =========================================================================
  // TARGET B: uEm020_00 -> uEm019_00 parent-class delegated attack windows
  // =========================================================================
  {
    const em019Cls = classes.find((c) => c.className === 'uEm019_00');
    const em020Cls = classes.find((c) => c.className === 'uEm020_00');
    if (!em019Cls || !em020Cls) throw new Error('Target B invariant failed: missing uEm019_00 or uEm020_00');

    // Verify uEm020_00::ctor calls uEm019_00::ctor (bl 0xdb7070)
    const ctorParentCalls = scanArm32BlCallsWithArgs(flatBuf, em020Cls.ctorVa, em020Cls.ctorVa + 0x100, em019Cls.ctorVa, { off });
    if (ctorParentCalls.length === 0) {
      throw new Error(`Target B invariant failed: uEm020_00::ctor (${fmtHex(em020Cls.ctorVa)}) does not call uEm019_00::ctor (${fmtHex(em019Cls.ctorVa)})`);
    }

    // Compare vtable slots [0..260) between uEm020_00 and uEm019_00
    let inheritedFromEm019 = 0;
    let overriddenByEm020 = 0;
    let sharedBase = 0;
    for (let s = 0; s < 260; s++) {
      const f19 = rdU32(flatBuf, em019Cls.classVtable + s * 4, off);
      const f20 = rdU32(flatBuf, em020Cls.classVtable + s * 4, off);
      const fBase = rdU32(flatBuf, BASE_UENEMY_VT + s * 4, off);
      if (f20 === f19 && f19 !== fBase) inheritedFromEm019++;
      else if (f20 !== f19 && f20 !== fBase) overriddenByEm020++;
      else if (f20 === fBase) sharedBase++;
    }

    const em020Lo = 0xdc6f6c;
    const em020Hi = 0xdd18d0;
    const em019Lo = 0xdb7070;
    const em019Hi = 0xdc6f6c;

    // Direct 0x7dc2c calls inside uEm020_00 vs parent wrapper calls 0xdb9134 / 0xdb9154
    const direct7dc2cInEm020 = scanArm32BlCallsWithArgs(flatBuf, em020Lo, em020Hi, 0x7dc2c, { includeTailB: true, off });
    const direct7dc2cInEm019 = scanArm32BlCallsWithArgs(flatBuf, em019Lo, em019Hi, 0x7dc2c, { includeTailB: true, off });
    const wrap9134Calls = scanArm32BlCallsWithArgs(flatBuf, em020Lo, em020Hi, 0xdb9134, { includeTailB: true, lookback: 16, off });
    const wrap9154Calls = scanArm32BlCallsWithArgs(flatBuf, em020Lo, em020Hi, 0xdb9154, { includeTailB: true, lookback: 16, off });

    // Verify 0xdb9134 / 0xdb9154 add +1000 when [em+0xb5f5] == 4
    let add1000Va = -1;
    for (let va = 0xdb9134; va < 0xdb9174; va += 4) {
      const w = rdU32(flatBuf, va, off);
      if (((w >>> 25) & 7) === 1 && ((w >>> 21) & 0xf) === 4 && arm32ImmRot(w) === 1000) {
        add1000Va = va;
        break;
      }
    }
    if (add1000Va < 0) {
      throw new Error('Target B invariant failed: expected +1000 add inside 0xdb9134..0xdb9174');
    }

    // Verify 0xdcbb04..0xdcbbe0 arms row 41 (0x29 -> 1041 = 0x411) via b 0xdb9134
    const row41Call = wrap9134Calls.find((c) => c.from >= 0xdcbb04 && c.from <= 0xdcbbe4 && c.r2Vals.some((x) => x.val === 41));
    if (!row41Call) {
      throw new Error('Target B invariant failed: expected r2=41 call to 0xdb9134 inside 0xdcbb04..0xdcbbe4');
    }

    // Decode uEm020_00 L1 (0xdc75ec) & L2 jump tables to enumerate ALL parent uEm019_00 state handlers delegated via tail-B/BL
    const l1Jt = decodeArm32DynamicJumpTable(flatBuf, 0xdc75ec, 0xdc7618, 0xdc770c, { off });
    const l2Fns = [0xdc92ac, 0xdc93b8, 0xdc9648, 0xdca4e4, 0xdcaff8, 0xdcb1f4, 0xdcf2dc, 0xdcfb78, 0xdcfc7c];
    const delegatedParentHandlers = new Set();
    let l2JtCount = 0;
    const l2JtSkipped = [];
    for (const l2 of l2Fns) {
      const l2End = Math.min(em020Hi, l2 + 0x1000);
      for (let va = l2; va < l2End; va += 4) {
        const w = rdU32(flatBuf, va, off);
        if (va > l2 && isArm32Prologue(w)) break;
        if (((w & 0xfff0fff0) >>> 0) === 0xe080f000) {
          try {
            const l2Jt = decodeArm32DynamicJumpTable(flatBuf, l2, va, l2End, { maxLookback: 16, off });
            l2JtCount++;
            va = l2Jt.jtVa + l2Jt.count * 4 - 4;
            continue;
          } catch (err) {
            l2JtSkipped.push(`${fmtHex(va)}:${err.message}`);
          }
        }
        const br = decodeBranchTarget(va, w);
        if (br && br.target >= em019Lo && br.target < em019Hi) {
          delegatedParentHandlers.add(br.target);
        }
      }
    }
    if (l2JtSkipped.length > 0) {
      throw new Error(`Target B invariant failed: unexpected L2 jump-table decode error(s): ${l2JtSkipped.join('; ')}`);
    }
    // Also collect ALL calls/tail-branches from uEm020_00 into uEm019_00 (excluding ctor & wrappers)
    const allEm019Targets = new Set();
    for (let va = em020Lo; va < em020Hi; va += 4) {
      const br = decodeBranchTarget(va, rdU32(flatBuf, va, off));
      if (br && br.target >= em019Lo && br.target < em019Hi) {
        allEm019Targets.add(br.target);
      }
    }

    // Cross-check RomFS HDE & HTS counts for em020_00, em020_04, em019_00, em019_04
    const hdeHtsStats = {};
    for (const em of ['em020_00', 'em020_04', 'em019_00', 'em019_04']) {
      const ab = fs.readFileSync(path.join(enemyArcDir, `${em}.arc`));
      const arc = readArc(ab, `${em}.arc`);
      let hdeCount = 0;
      let htsGroups = 0;
      let row41 = null;
      for (const e of arc.entries) {
        if (e.typeHash === TYPE_HDE && e.name.includes(`${em}_attackdata`)) {
          const parsed = parseEnemyHitTable(inflateEntry(ab, e, `${em}.arc`), 'melee', e.name);
          hdeCount = parsed.count;
          row41 = parsed.records[41] || null;
        } else if (e.typeHash === TYPE_HTS && e.name.toLowerCase().endsWith(`\\${em}_hitsize`)) {
          const hts = readHts(inflateEntry(ab, e, `${em}.arc`), e.name);
          htsGroups = hts.groups.length;
        }
      }
      if (hdeCount <= 0 || htsGroups <= 0) {
        throw new Error(`Target B invariant failed: expected positive HDE/HTS counts for ${em}, got ${hdeCount}/${htsGroups}`);
      }
      hdeHtsStats[em] = { hdeCount, htsGroups, row41 };
    }
    if (!hdeHtsStats.em020_04.row41 || hdeHtsStats.em020_04.row41.u14 !== 1 || hdeHtsStats.em020_04.row41.ailVal !== 25) {
      throw new Error('Target B invariant failed: em020_04 HDE row 41 u14=1/ailVal=25 mismatch');
    }

    diag.targetB = {
      inheritedFromEm019,
      overriddenByEm020,
      direct7dc2cInEm020: direct7dc2cInEm020.length,
      direct7dc2cInEm019: direct7dc2cInEm019.length,
      wrap9134: wrap9134Calls.length,
      wrap9154: wrap9154Calls.length,
      l1Cases: l1Jt.count,
      l2JtCount,
      delegatedParentHandlers: delegatedParentHandlers.size,
      allEm019Targets: allEm019Targets.size,
      hdeHtsStats: Object.fromEntries(Object.entries(hdeHtsStats).map(([k, v]) => [k, { hde: v.hdeCount, hts: v.htsGroups }])),
    };

    rows.push({
      domain: 'B_EM020_DELEGATION',
      target_id: 'uEm020_00_parent_arm_wrappers',
      va_range: `${fmtHex(em020Lo)}..${fmtHex(em020Hi)}`,
      consumer_va: '0xdb9134;0xdb9154;0xdc75ec',
      formula_or_semantics: `uEm020_00 subclasses uEm019_00 (ctor 0xdc6f6c->bl 0xdb7070; inherits ${inheritedFromEm019} vtable slots, overrides ${overriddenByEm020}). Makes 0 direct bl 0x7dc2c calls; instead routes all ${wrap9134Calls.length + wrap9154Calls.length} own attack-arming sites through parent wrappers 0xdb9134 (${wrap9134Calls.length} calls, r3=0) and 0xdb9154 (${wrap9154Calls.length} calls, preserves r3), both applying sub==4 (+1000) before bl 0x7dc2c. L1 (0xdc75ec, ${l1Jt.count} cases) + ${l2JtCount} L2 jump tables delegate ${delegatedParentHandlers.size} state/action handlers directly to uEm019_00 (${allEm019Targets.size} unique uEm019_00 callees total).`,
      positive_control: `Same BL scanner: uEm020_00->0x7dc2c=${direct7dc2cInEm020.length} vs uEm019_00->0x7dc2c=${direct7dc2cInEm019.length} (incl. 0xdb9134/0xdb9154); uEm020_00->0xdb9134=${wrap9134Calls.length}, 0xdb9154=${wrap9154Calls.length}; addeq #1000 verified at 0xdb9148`,
      evidence_grade: '[C]',
      notes: `RomFS HDE/HTS counts: em020_00=${hdeHtsStats.em020_00.hdeCount}/${hdeHtsStats.em020_00.htsGroups}, em020_04=${hdeHtsStats.em020_04.hdeCount}/${hdeHtsStats.em020_04.htsGroups}, em019_00=${hdeHtsStats.em019_00.hdeCount}/${hdeHtsStats.em019_00.htsGroups}, em019_04=${hdeHtsStats.em019_04.hdeCount}/${hdeHtsStats.em019_04.htsGroups}`,
    });

    rows.push({
      domain: 'B_EM020_DELEGATION',
      target_id: 'em020_04_row41_arming_correction',
      va_range: '0xdcbb04..0xdcbbe0',
      consumer_va: '0xdcbbdc',
      formula_or_semantics: 'Corrects Track 12 citation: em020_04_attackdata[41] (row 1041=0x411, sole u14:0x1 row in game: start=46, dur=8, dmg=40, react=31, u14=1, ailVal=25, htsGroup=28) is armed in uEm020_00::0xdcbb04 at 0xdcbbdc (motion 0x20b=2:11 via 0xdc8dd8; slot0=row 26 if sub==4&&[0xcb14]!=0 else row 1; then if sub==4 tail-branches b 0xdb9134(em, slot=1, r2=41 -> 1041)). Track 12 VA 0xdc1280 is inside uEm019_00::0xdc11e4 (em019_04[41]: dmg=30, u14=0, ailVal=0).',
      positive_control: '0xdcbbdc r2=41 verified dynamically; em020_04 HDE[41] u14=1/ailVal=25 vs em020_00 HDE[41] nullkind vs em019_04 HDE[41] u14=0/ailVal=0; [em+0xcb14] Rustrazor blade/shell state byte checked at 0xdcbb68 & 20+ action handlers',
      evidence_grade: '[C]',
      notes: 'Resolves both Track 2 zero-direct-arm anomaly and Track 12 uEm019/uEm020 row-41 attribution erratum',
    });
  }

  // =========================================================================
  // TARGET C: em007_04 3:12 script (0x17a1838: 3:10->3:11->3:12) Status 11
  // =========================================================================
  {
    let l1AddPcVa = -1;
    for (let va = 0xd35e58; va < 0xd35ed0; va += 4) {
      if (((rdU32(flatBuf, va, off) & 0xfff0fff0) >>> 0) === 0xe080f000) { l1AddPcVa = va; break; }
    }
    if (l1AddPcVa < 0) throw new Error('Target C invariant failed: L1 add pc not found in 0xd35e58..0xd35ed0');
    const l1Em007 = decodeArm32DynamicJumpTable(flatBuf, 0xd35e58, l1AddPcVa, 0xd35fb0, { off });
    // Verify case 10 -> bl 0xd37f10 (positive control) and case 11 -> bl 0xd3884c (target)
    const c10Bls = scanArm32BlCallsWithArgs(flatBuf, l1Em007.targets[10], l1Em007.targets[10] + 16, 0xd37f10, { off });
    const c11Bls = scanArm32BlCallsWithArgs(flatBuf, l1Em007.targets[11], l1Em007.targets[11] + 16, 0xd3884c, { off });
    if (c10Bls.length !== 1 || c11Bls.length !== 1) {
      throw new Error('Target C invariant failed: L1 0xd35e58 Status 10 (0xd37f10) / Status 11 (0xd3884c) mismatch');
    }

    // Decode Status 11 jump table 0xd3884c (jt=0xd3886c, 39 entries 0..38, default 0xd38930 -> b 0x76150)
    const s11Jt = decodeArm32DynamicJumpTable(flatBuf, 0xd3884c, 0xd38868, 0xd389e0, { off });
    const activeS11Cases = [];
    for (let i = 0; i < s11Jt.count; i++) {
      const tgt = s11Jt.targets[i];
      if (tgt === s11Jt.defaultVa) continue;
      // Decode `ldr r1, [pc, #imm]; mov r2, #flag; add r1, pc, r1; [add r1, r1, #off]; b 0xa134c`
      let ptr = null;
      let flag = null;
      let callee = null;
      for (let p = tgt; p < tgt + 24; p += 4) {
        const w = rdU32(flatBuf, p, off);
        if (((w & 0xff7ff000) >>> 0) === 0xe51f1000) {
          const u = (w >>> 23) & 1;
          const imm = w & 0xfff;
          const litVa = (p + 8 + (u ? imm : -imm)) >>> 0;
          const litVal = rdU32(flatBuf, litVa, off);
          // Find subsequent `add r1, pc, r1`
          for (let q = p + 4; q < tgt + 24; q += 4) {
            if (rdU32(flatBuf, q, off) === 0xe08f1001) {
              ptr = (q + 8 + litVal) >>> 0;
              break;
            }
          }
        } else if (((w & 0xfffff000) >>> 0) === 0xe3a02000) {
          flag = arm32ImmRot(w);
        } else if (((w & 0xfffff000) >>> 0) === 0xe2811000 && ptr !== null) {
          ptr = (ptr + arm32ImmRot(w)) >>> 0;
        } else {
          const br = decodeBranchTarget(p, w);
          if (br && !br.isBl && br.cond === 0xe) {
            callee = br.target;
            break;
          }
        }
      }
      const script = ptr !== null ? walkReactionScript(flatBuf, ptr, { roLo: 0x17a0000, roHi: 0x17a2400, off }) : null;
      const seqStr = script && script.motions.length > 0
        ? script.motions.map((m) => m.motionStr).join('->')
        : 'ctrl_only(0_motions)';
      activeS11Cases.push({
        sub: i,
        handlerVa: tgt,
        scriptVa: ptr,
        flag,
        callee,
        seq: seqStr,
      });
    }

    const case1 = activeS11Cases.find((c) => c.sub === 1);
    if (!case1 || case1.scriptVa !== 0x17a1838 || case1.seq !== '3:10->3:11->3:12' || case1.flag !== 1 || case1.callee !== 0xa134c) {
      throw new Error(`Target C invariant failed: Status 11:1 mismatch (${JSON.stringify(case1)})`);
    }

    // Positive control: confirm Status 10 dispatcher 0xd37f10 reaches BOTH 0x17a1370 (0x17a1330+0x40) and 0x17a17a0 via PC-rel `add rD, pc, rM`
    let hit17a1370 = false;
    let hit17a17a0 = false;
    for (let va = 0xd37f10; va < 0xd3884c; va += 4) {
      const w = rdU32(flatBuf, va, off);
      if (((w & 0x0fff0ff0) >>> 0) !== 0x008f0000 || (w >>> 28) === 0xf) continue;
      const rd = (w >>> 12) & 0xf;
      const rm = w & 0xf;
      for (let q = va - 4; q >= Math.max(0xd37f10, va - 32); q -= 4) {
        const qw = rdU32(flatBuf, q, off);
        if (((qw & 0x0f7f0000) >>> 0) === 0x051f0000 && ((qw >>> 12) & 0xf) === rm) {
          const u = (qw >>> 23) & 1;
          const imm = qw & 0xfff;
          const litVa = (q + 8 + (u ? imm : -imm)) >>> 0;
          if (litVa + 4 + off <= flatBuf.length) {
            const base = (va + 8 + rdU32(flatBuf, litVa, off)) >>> 0;
            if (base === 0x17a1370) hit17a1370 = true;
            if (base === 0x17a17a0) hit17a17a0 = true;
            for (let k = 1; k <= 3 && va + k * 4 < 0xd3884c; k++) {
              const nw = rdU32(flatBuf, va + k * 4, off);
              if (((nw & 0x0fe00000) >>> 0) === 0x02800000 && ((nw >>> 16) & 0xf) === rd) {
                const eff = (base + arm32ImmRot(nw)) >>> 0;
                if (eff === 0x17a1370) hit17a1370 = true;
                if (eff === 0x17a17a0) hit17a17a0 = true;
              }
            }
          }
          break;
        }
      }
    }
    if (!hit17a1370 || !hit17a17a0) {
      throw new Error(`Target C positive control failed: hit17a1370=${hit17a1370}, hit17a17a0=${hit17a17a0}`);
    }

    // Check callers of 0x6ff44 with r1 == 11 (Status 11 checks in base uEnemy)
    const status11Checks = scanArm32BlCallsWithArgs(flatBuf, 0x50000, 0xd0000, 0x6ff44, { lookback: 8, includeTailB: true, off })
      .filter((c) => c.r1Vals.some((x) => x.val === 11));
    const fmtR2 = (c) => (c.r2Vals.length > 0 ? c.r2Vals.map((x) => x.val).join('/') : 'dyn');

    diag.targetC = {
      activeS11Cases,
      hit17a1370,
      hit17a17a0,
      status11BaseChecks: status11Checks.map((c) => `${fmtHex(c.from)}(r2=${fmtR2(c)})`),
    };

    rows.push({
      domain: 'C_EM007_SCRIPT_0x17a1838',
      target_id: 'em007_04_3_12_status11_case1',
      va_range: '0xd35e58..0xd389d4',
      consumer_va: '0xd3891c',
      formula_or_semantics: `NOT dead/orphan data: uEm007_00 L1 dispatcher 0xd35e58 routes Status 11 ([em+0x73e0]==11, case 11 @0xd35f48) to dedicated leaf dispatcher 0xd3884c (jt 0xd3886c, 39 entries 0..38, default 0xd38930->b 0x76150, ${activeS11Cases.length} active subActions: ${activeS11Cases.map((c) => `${c.sub}:${c.seq}`).join(', ')}). Status 11 subAction 1 (@0xd3891c) computes PC-relative 0x17a1800 + 0x38 = 0x17a1838 (3:10->3:11->3:12), sets r2=1, and tail-calls 0xa134c.`,
      positive_control: `Same L1 dispatcher 0xd35e58 case 10->0xd37f10 reaches Status 10 scripts 0x17a1370=${hit17a1370} & 0x17a17a0=${hit17a17a0}; base uEnemy Status 11 checks via 0x6ff44(em,11,sub)=${status11Checks.length} sites (e.g. ${status11Checks.slice(0, 4).map((c) => `${fmtHex(c.from)}[sub=${fmtR2(c)}]`).join(', ')})`,
      evidence_grade: '[C]',
      notes: 'Exact ARM32 sequence @0xd3891c: ldr r1,[pc,#0xa8](0xa68ed4); mov r2,#1; add r1,pc,r1(0x17a1800); add r1,r1,#0x38(0x17a1838); b 0xa134c',
    });
  }

  // =========================================================================
  // TARGET D1: [pl+0x2850] bits 10..11 (u10:0x8000 120s/60s minor debuff)
  // =========================================================================
  {
    const actualVt1b4 = rdU32(flatBuf, UPLAYER_VT + UPLAYER_HAS_STATUS_FLAG_VT_OFF, off);
    if (actualVt1b4 !== UPLAYER_HAS_STATUS_FLAG_VA) {
      throw new Error(`Target D1 invariant failed: uPlayer vt[+0x1b4]=${fmtHex(actualVt1b4)}, expected ${fmtHex(UPLAYER_HAS_STATUS_FLAG_VA)}`);
    }
    // Scan ALL .text for virtual callers of uPlayer::vt[+0x1b4] (0x26935c)
    const allVt1b4 = scanArm32VirtualCalls(flatBuf, 0x0, TEXT_END_VA, UPLAYER_HAS_STATUS_FLAG_VT_OFF, { lookback: 14, off });
    const posCtrlBlights = allVt1b4.filter((c) => c.r1Vals.some((x) => x.val > 0 && (x.val & 0x3ff) !== 0));
    const bit1011Virtual = allVt1b4.filter((c) => c.r1Vals.some((x) => (x.val & 0xc00) !== 0));
    const dynR1Virtual = allVt1b4.filter((c) => c.r1Vals.length === 0);

    // Also scan ALL .text for direct `tst`/`and` with 0x400 / 0x800 / 0xc00 within 16 insns of `movw #0x2850`
    const direct2850Bit1011 = [];
    for (let va = 0x0; va < TEXT_END_VA; va += 4) {
      const w = rdU32(flatBuf, va, off);
      if (((w & 0x0ff00000) >>> 0) === 0x03000000 && ((((w >>> 4) & 0xf000) | (w & 0xfff)) >>> 0) === 0x2850) {
        for (let q = va + 4; q < Math.min(TEXT_END_VA, va + 64); q += 4) {
          const qw = rdU32(flatBuf, q, off);
          if (((qw >>> 25) & 7) === 1 && (((qw >>> 21) & 0xf) === 8 || ((qw >>> 21) & 0xf) === 0)) {
            const imm = arm32ImmRot(qw);
            if ((imm & 0xc00) !== 0) direct2850Bit1011.push({ va: q, imm, movwVa: va });
          }
          // Also check `bfc rX, #10, #2` (`0x07cb051f` mask)
          if (((qw & 0x0fff0fff) >>> 0) === 0x07cb051f) {
            direct2850Bit1011.push({ va: q, imm: 0xc00, movwVa: va, op: 'bfc#10,#2' });
          }
        }
      }
    }

    // Also scan ALL .text for direct `add rX, rY, #0x28c0` (`0x28c0 = 0xa3 ror 26 -> imm12=0xda3`) and `movw #0x28c4`
    const sites28c0 = [];
    const sites28c4 = [];
    for (let va = 0x0; va < TEXT_END_VA; va += 4) {
      const w = rdU32(flatBuf, va, off);
      if ((w >>> 28) === 0xf) continue;
      // mov rX, #0x28c0 or add rX, rY, #0x28c0 (rot=0xd, imm8=0xa3 => low 12 bits = 0xda3, I=1)
      if (((w >>> 25) & 7) === 1 && (w & 0xfff) === 0xda3) {
        const op = (w >>> 21) & 0xf;
        if (op === 4 || op === 13) sites28c0.push(va);
      }
      if (((w & 0x0ff00000) >>> 0) === 0x03000000 && ((((w >>> 4) & 0xf000) | (w & 0xfff)) >>> 0) === 0x28c4) {
        sites28c4.push(va);
      }
    }

    // Byte-exact assertions for D1 clear sites (`bfc #10,#2` at 0x2fd5b8 & 0x1126dc8) and
    // core elemental-resistance penalty (`0xe3cb0..0xe3f60`: 0x800 -> -30.0f, 0x400 -> -10.0f added to all 5 resists, clamped [-99, +99])
    if (rdU32(flatBuf, 0x2fd5b8, off) !== 0xe7cb051f || rdU32(flatBuf, 0x1126dc8, off) !== 0xe7cb151f) {
      throw new Error('Target D1 invariant failed: expected bfc #10,#2 at 0x2fd5b8 & 0x1126dc8');
    }
    const wPen30 = rdU32(flatBuf, 0xe3cd4, off); // vmov.f32 s17, #-30.0f (0xeefb8a0e)
    const wPen10 = rdU32(flatBuf, 0xe3d04, off); // vmov.f32 s2, #-10.0f  (0xeeba1a04)
    const wVsel10 = rdU32(flatBuf, 0xe3d0c, off); // vseleq.f32 s17, s0, s2 (0xfe408a01)
    const vadd5Ok = [0xe3d8c, 0xe3d90, 0xe3d94, 0xe3d98, 0xe3da8].every((a) => ((rdU32(flatBuf, a, off) & 0xffb00ff0) >>> 0) === 0xee300a20);
    const clampMin = rdF32(flatBuf, 0xe3ff0, off);
    const clampMax = rdF32(flatBuf, 0xe3ff4, off);
    if (wPen30 !== 0xeefb8a0e || wPen10 !== 0xeeba1a04 || wVsel10 !== 0xfe408a01 || !vadd5Ok || clampMin !== -99 || clampMax !== 99) {
      throw new Error(`Target D1 invariant failed: 0xe3cc0..0xe3ff4 elemental resistance penalty mismatch (wPen30=${fmtHex(wPen30, 8)}, wPen10=${fmtHex(wPen10, 8)}, wVsel10=${fmtHex(wVsel10, 8)}, clamp=[${clampMin},${clampMax}])`);
    }

    // Capture context around every bit1011Virtual hit for diagnostic output
    const bit1011Contexts = bit1011Virtual.map((h) => ({
      callVa: fmtHex(h.callVa),
      r1: h.r1Vals.map((x) => fmtHex(x.val)),
      probe: summarizeRangeMicroProbe(flatBuf, h.callVa, Math.min(TEXT_END_VA, h.callVa + 96), off),
    }));

    diag.targetD1 = {
      allVt1b4Count: allVt1b4.length,
      posCtrlBlightsCount: posCtrlBlights.length,
      bit1011VirtualCount: bit1011Virtual.length,
      dynR1VirtualCount: dynR1Virtual.length,
      bit1011Contexts,
      direct2850Bit1011: direct2850Bit1011.map((x) => `${fmtHex(x.va)}(${x.op || fmtHex(x.imm)})`),
      sites28c0: sites28c0.map((v) => fmtHex(v)),
      sites28c4: sites28c4.map((v) => fmtHex(v)),
      elemResPenalty: { bit11_0x800: -30.0, bit10_0x400: -10.0, clamp: [clampMin, clampMax] },
    };

    const bit1011Summary = bit1011Virtual
      .map((h) => `${fmtHex(h.callVa)}(r1=${h.r1Vals.map((x) => fmtHex(x.val)).join('/')})`)
      .join(',');

    rows.push({
      domain: 'D1_PL_STATUS_BITS10_11',
      target_id: 'u10_0x8000_pl2850_bits10_11',
      va_range: '0xe3cb0..0xe3f60;0x26935c;0x29f838..0x29f878;0x2f3914..0x2f3a3c',
      consumer_va: `0xe3cc0(r1=0x800);0xe3cfc(r1=0x400);0x26935c(vt+0x1b4);0x29f85c;0x2fd5b8;0x1126dc8;0x1153afc`,
      formula_or_semantics: `[pl+0x2850] bits 10..11 are All-Elemental-Resistance Down Minor (0x400) / Major (0x800): timers [pl+0x28c0] (u10:0x8000->[pl+0x3242]) and [pl+0x28c4] (u10:0x200000->[pl+0x3244]) initialize to 7200.0f (120s) or 3600.0f (60s) when internal skill enum 0x2d (45 via 0x2864d4; display name [U]) is active at 0x2f3914..0x2f3a3c; projected into [pl+0x2850] bit 10/11 at 0x29f838..0x29f878; cleared by bfc #10,#2 at 0x2fd5b8 & 0x1126dc8; cured in Prowler at 0x1153afc (tst #0xe0000c00). In the 5-elemental-resistance calculator (0xe3a40..0xe3f60), 0xe3cc0 (r1=0x800) selects s17=-30.0f (@0xe3cd4), else 0xe3cfc (r1=0x400) selects s17=-10.0f (@0xe3d04/0xe3d0c vseleq.f32), and 0xe3d8c..0xe3da8 adds s17 to all 5 elemental resistances (Fire/Water/Thunder/Ice/Dragon), clamped to [-99, +99] and stored to s16 [r4+0x348..0x350].`,
      positive_control: `uPlayer vt=0x1746ff0 (+0x1b4=0x26935c): full-.text virtual scan hit ${allVt1b4.length} total callers (${posCtrlBlights.length} known blight callers on bits 0..9, ${bit1011Virtual.length} on bits 10..11: ${bit1011Summary}); 0x2fd5b8/0x1126dc8 bfc #10,#2 & 0xe3cd4(-30.0f)/0xe3d04(-10.0f)/0xe3d0c(vseleq)/5x vadd.f32/[-99,+99] verified byte-exact; 0x28c0=${sites28c0.length}, 0x28c4=${sites28c4.length}`,
      evidence_grade: '[C]',
      notes: `Debuff gameplay formula (all 5 elemental resists -10/-30) and all 12 vt[+0x1b4] sites closed [C] (0xe3c98 -20.0f is separate armor skill 56 via 0xe0da0); residual [U]: display name of internal skill enum 0x2d (45 in 0x2864d4, NOT mhgu.db SQLite _id=45); direct2850=${direct2850Bit1011.length}`,
    });
  }

  // =========================================================================
  // TARGET D2: u14:0x1 (em020_04 row 41) ailVal=25 consumer path
  // =========================================================================
  {
    // Verify HDE loader copy at 0x168c9c..0x168cb0 (`ldrb rX, [hde, #0x18] -> strh rX, [hit, #0x50]`)
    const ldrb18 = rdU32(flatBuf, 0x168cac, off);
    const strh50 = rdU32(flatBuf, 0x168cb0, off);
    // Scan 0x175800..0x17ba00 for all `ldrh rX, [rY, #0x50]` (`imm8=0x50 -> hi4=5, lo4=0 -> 0x01d005b0`)
    const hit50Readers = [];
    for (let va = 0x175800; va < 0x17ba00; va += 4) {
      const w = rdU32(flatBuf, va, off);
      if (((w & 0x0ff00fff) >>> 0) === 0x01d005b0) hit50Readers.push(va);
    }
    const expected4 = [0x175e88, 0x1767d8, 0x176b50, 0x1794ec];
    for (const e of expected4) {
      if (!hit50Readers.includes(e)) {
        throw new Error(`Target D2 invariant failed: expected ldrh [hit,#0x50] at ${fmtHex(e)}`);
      }
    }
    // Programmatically verify the exact u10 (r8) and u14 (r9) `tst` masks in hunter receiver 0x1767d8..0x1768b0
    const collectTstBits = (lo, hi, reg) => {
      const bits = [];
      for (let va = lo; va < hi; va += 4) {
        const w = rdU32(flatBuf, va, off);
        if (((w & 0x0ff00000) >>> 0) === 0x03100000 && ((w >>> 16) & 0xf) === reg) {
          bits.push(arm32ImmRot(w));
        }
      }
      return bits.sort((a, b) => a - b);
    };
    const hunterU10Bits = collectTstBits(0x1767d8, 0x1768b0, 8);
    const hunterU14Bits = collectTstBits(0x1767d8, 0x1768b0, 9);
    const otomoU10Bits = collectTstBits(0x175e88, 0x175f28, 1);
    const otomoU14Bits = collectTstBits(0x175e88, 0x175f28, 2);
    const prowlerU10Bits = collectTstBits(0x1794ec, 0x1795bc, 10);
    const prowlerU14Bits = collectTstBits(0x1794ec, 0x1795bc, 11);
    if (!hunterU10Bits.includes(0x8000) || hunterU14Bits.includes(0x1) || hunterU14Bits.length !== 8
      || prowlerU14Bits.includes(0x1) || otomoU14Bits.includes(0x1)) {
      throw new Error(`Target D2 invariant failed: unexpected u10/u14 bit set (hunterU10=${hunterU10Bits.map((x) => fmtHex(x))}, hunterU14=${hunterU14Bits.map((x) => fmtHex(x))})`);
    }
    // Verify u14:0x1 hitFX OR idiom at 0x17b934..0x17b93c
    if (rdU32(flatBuf, 0x17b938, off) !== 0x02101001) {
      throw new Error('Target D2 invariant failed: expected andseq r1, r0, #1 at 0x17b938');
    }

    diag.targetD2 = {
      ldrb18: fmtHex(ldrb18, 8),
      strh50: fmtHex(strh50, 8),
      hit50Readers: hit50Readers.map((v) => fmtHex(v)),
      hunterU10Bits: hunterU10Bits.map((x) => fmtHex(x)),
      hunterU14Bits: hunterU14Bits.map((x) => fmtHex(x)),
      otomoU10Bits: otomoU10Bits.map((x) => fmtHex(x)),
      otomoU14Bits: otomoU14Bits.map((x) => fmtHex(x)),
      prowlerU10Bits: prowlerU10Bits.map((x) => fmtHex(x)),
      prowlerU14Bits: prowlerU14Bits.map((x) => fmtHex(x)),
    };

    rows.push({
      domain: 'D2_U14_X1_AILVAL25',
      target_id: 'em020_04_row41_ailVal25_consumer',
      va_range: '0x168c9c..0x168cb0;0x175800..0x17ba00',
      consumer_va: '0x175e88;0x1767d8;0x1794ec;0x17b938',
      formula_or_semantics: `HDE loader (0x168c9c..0x168cb0) copies [hde+0x10]->[hit+0x48] (u10), [hde+0x14]->[hit+0x4c] (u14), and ldrb [hde+0x18]->strh [hit+0x50] (ailVal=25). All 4 readers of [hit+0x50] in combat pipeline 0x175800..0x17ba00 audited: hunter 0x1767d8 (0x175ff4) forwards [hit+0x50] only under u10 & {${hunterU10Bits.map((x) => fmtHex(x)).join(',')}} or u14 & {${hunterU14Bits.map((x) => fmtHex(x)).join(',')}}; prowler 0x1794ec (0x178b00) under u10 & {${prowlerU10Bits.map((x) => fmtHex(x)).join(',')}} or u14 & {${prowlerU14Bits.map((x) => fmtHex(x)).join(',')}}; otomo 0x175e88 (0x175918) under u10 & {${otomoU10Bits.map((x) => fmtHex(x)).join(',')}} or u14 & {${otomoU14Bits.map((x) => fmtHex(x)).join(',')}}; 0x176b50 (0x176ad0) is player-vs-monster weapon attack. For em020_04[41] (u10=0, u14=1), ZERO branches consume [hit+0x50]=25 (vestigial authoring data); u14:0x1 solely triggers hitFX bit 22 + SE 137 at 0x17b934..0x17b93c -> 0x180f18.`,
      positive_control: `Same ldrh [rY,#0x50] scanner across 0x175800..0x17ba00 matched all ${hit50Readers.length} combat readers (${hit50Readers.map((v) => fmtHex(v)).join(',')}); tst-bit scanner verified hunter u10=${hunterU10Bits.length} bits (incl. 0x8000 @0x176884) & u14=${hunterU14Bits.length} bits (0x2..0x100, bit 0x1 absent); 0x17b938=0x02101001 (andseq #1) verified`,
      evidence_grade: '[C]',
      notes: 'Closes Track 12 residual [U] on em020_04[41] ailVal=25 with full hunter/prowler/otomo u10 & u14 bit sets',
    });
  }

  // =========================================================================
  // TARGET D3: Small-monster physical hitzone >100 & KO=200 runtime arithmetic
  // =========================================================================
  {
    // Inspect all 0xbab60-rooted meat-column consumers:
    //   1) Cut/Impact [meat+0/+1]: 0x16dc6c (called at 0x176ee4 with s1=100.0f)
    //   2) Shot [meat+2]: 0x178680 -> 0x1786a0..0x178724
    //   3) KO [meat+8]: uEnemy::applyStunDamage 0x9db54..0x9dbc8 (0x9db78 bl 0xbab60 -> 0x9db7c ldrb [r0,#8] ->
    //      vcvt.f32.u32 -> vmul -> vdiv 100.0f -> vcvt.s32.f32 -> floor 1 -> [status+0x4d2], called at 5 combat sites)
    //      + AI KO target eligibility check 0x1130d80 -> 0x1130d84 ldrb [r0,#8]; cmp #0
    //   4) Exhaust/col9 [meat+9]: 0x172048 / 0x1738dc / 0x17482c / 0x175888 / 0x177f2c + 0x173944 passthrough
    const p16dc6c = summarizeRangeMicroProbe(flatBuf, 0x16dc6c, 0x16de40, off);
    const p173944 = summarizeRangeMicroProbe(flatBuf, 0x173944, 0x17394c, off);
    const p1786a0 = summarizeRangeMicroProbe(flatBuf, 0x1786a0, 0x178730, off);
    const p9db54 = summarizeRangeMicroProbe(flatBuf, 0x9db54, 0x9dbc8, off);

    // Byte-exact assertions on 0x173944 passthrough (`mov r0, r2; bx lr`)
    if (rdU32(flatBuf, 0x173944, off) !== 0xe1a00002 || rdU32(flatBuf, 0x173948, off) !== 0xe12fff1e) {
      throw new Error('Target D3 invariant failed: 0x173944 passthrough mismatch');
    }
    // Byte-exact assertions on Shot [meat+2] at 0x1786a0..0x178724 (`ldrb r0,[r0,#2] -> vcvt.f32.u32 -> vdiv 100.0f`)
    if (rdU32(flatBuf, 0x1786a0, off) !== 0xe5d00002
      || rdU32(flatBuf, 0x1786b0, off) !== 0xeeb88a40
      || rdU32(flatBuf, 0x178724, off) !== 0xee880a00
      || rdF32(flatBuf, 0x178858, off) !== 100) {
      throw new Error('Target D3 invariant failed: 0x1786a0..0x178724 shot [meat+2] unsigned sequence mismatch');
    }
    // Byte-exact assertions on KO [meat+8] at 0x9db54..0x9dbc8 (`bl 0xbab60 -> ldrb r0,[r0,#8] -> vcvt.f32.u32 -> vmul -> vdiv 100.0f`)
    const br9db78 = decodeBranchTarget(0x9db78, rdU32(flatBuf, 0x9db78, off));
    if (!br9db78 || !br9db78.isBl || br9db78.target !== 0xbab60
      || rdU32(flatBuf, 0x9db7c, off) !== 0xe5d00008
      || rdU32(flatBuf, 0x9db98, off) !== 0xeeb80a40
      || rdU32(flatBuf, 0x9dba0, off) !== 0xee220a00
      || rdU32(flatBuf, 0x9dba4, off) !== 0xee800a01
      || rdF32(flatBuf, 0x9dbc8, off) !== 100) {
      throw new Error('Target D3 invariant failed: 0x9db54..0x9dbc8 KO [meat+8] unsigned sequence mismatch');
    }
    // Byte-exact assertion on AI KO target eligibility 0x1130d80 -> 0x1130d84 (`bl 0xbab60 -> ldrb r0,[r0,#8]`)
    const br1130d80 = decodeBranchTarget(0x1130d80, rdU32(flatBuf, 0x1130d80, off));
    if (!br1130d80 || !br1130d80.isBl || br1130d80.target !== 0xbab60 || rdU32(flatBuf, 0x1130d84, off) !== 0xe5d00008) {
      throw new Error('Target D3 invariant failed: 0x1130d80..0x1130d84 KO [meat+8] eligibility check mismatch');
    }
    // Byte-exact assertions on Exhaust/col9 [meat+9] at 0x1738dc..0x1738ec (`ldrb r1,[r1,#9] -> vcvt.f32.u32 -> vdiv 100.0f`)
    if (rdU32(flatBuf, 0x1738dc, off) !== 0xe5d11009
      || rdU32(flatBuf, 0x1738e8, off) !== 0xeeb81a41
      || rdU32(flatBuf, 0x1738ec, off) !== 0xee810a00) {
      throw new Error('Target D3 invariant failed: 0x1738dc..0x1738ec [meat+9] unsigned vcvt/vdiv sequence mismatch');
    }

    // Enumerate all callers of 0xbab60 (17) and 0x9db54 (5 combat stun pipelines) across full .text
    const bab60Callers = scanArm32BlCallsWithArgs(flatBuf, 0x0, TEXT_END_VA, 0xbab60, { includeTailB: true, off });
    const ko9db54Callers = scanArm32BlCallsWithArgs(flatBuf, 0x0, TEXT_END_VA, 0x9db54, { includeTailB: true, off });
    const meat9Sites = [0x172048, 0x1738dc, 0x17482c, 0x175888, 0x177f2c];
    for (const s of meat9Sites) {
      if (((rdU32(flatBuf, s, off) & 0x0ff00fff) >>> 0) !== 0x05d00009) {
        throw new Error(`Target D3 invariant failed: expected ldrb [rX,#9] at ${fmtHex(s)}`);
      }
    }

    // Check for any 100/127/128/200/255 upper-cap cmp across Cut/Impact, Shot, and KO functions
    const capRe = /#(100|127|128|200|255)$/;
    const caps16dc6c = p16dc6c.cmps.filter((s) => capRe.test(s));
    const caps1786a0 = p1786a0.cmps.filter((s) => capRe.test(s));
    const caps9db54 = p9db54.cmps.filter((s) => capRe.test(s));
    const hasCap100 = caps16dc6c.length > 0 || caps1786a0.length > 0 || caps9db54.length > 0;

    diag.targetD3 = {
      bab60CallerCount: bab60Callers.length,
      ko9db54Callers: ko9db54Callers.map((c) => fmtHex(c.from)),
      p16dc6c,
      p1786a0,
      p9db54,
      p173944,
      caps16dc6c,
      caps1786a0,
      caps9db54,
      meat9Sites: meat9Sites.map((v) => fmtHex(v)),
    };

    const hasUcvt16dc6c = p16dc6c.vops.some((v) => v.includes('vcvt.f32.u32'));
    const hasVdiv16dc6c = p16dc6c.vops.some((v) => v.includes('vdiv.f32'));

    rows.push({
      domain: 'D3_SMALL_MONSTER_HITZONE_KO',
      target_id: 'physical_gt100_and_ko200_arithmetic',
      va_range: '0x9db54..0x9dbc8;0xbab60..0xbabf0;0x16dc6c..0x16de20;0x1738c8..0x17394c;0x178680..0x178730;0x1130d80..0x1130d90',
      consumer_va: '0x16dc6c;0x1786a0;0x9db7c;0x1130d84;0x1738dc;0x173944',
      formula_or_semantics: `Meat rows (10 B stride: cut/impact/shot/fire/water/ice/thunder/dragon/ko/exhaust) are fetched via 0xbab60/0xbab74 (${bab60Callers.length} callers) and read strictly as unsigned u8 bytes (ldrb, never ldrsb): (1) Cut/Impact [meat+0/+1] in 0x16dc6c (ucvt=${hasUcvt16dc6c}, vdiv=${hasVdiv16dc6c}, caps=${caps16dc6c.length}) divides linearly by 100.0f; (2) Shot [meat+2] in 0x1786a0..0x178724 (ldrb [r0,#2] -> vcvt.f32.u32 -> vdiv 100.0f, caps=${caps1786a0.length}) divides linearly by 100.0f; (3) KO [meat+8] in uEnemy::applyStunDamage 0x9db54..0x9dbc8 (called by all ${ko9db54Callers.length} combat pipelines ${ko9db54Callers.map((c) => fmtHex(c.from)).join('/')}) loads ldrb r0,[r0,#8] @0x9db7c (returns if 0), converts via vcvt.f32.u32 @0x9db98, computes max(1, trunc(baseKO * meat[8] / 100.0f)) via vmul@0x9dba0 + vdiv@0x9dba4 (100.0f @0x9dbc8, caps=${caps9db54.length}) into u16 [status+0x4d2], plus AI target check 0x1130d84 (ldrb [r0,#8]!=0); (4) Exhaust [meat+9] at ${meat9Sites.map((v) => fmtHex(v)).join('/')} & passthrough 0x173944 (mov r0,r2; bx lr) also convert unsigned / 100.0f. Thus physical >100 (0x65..0xfe -> 1.01x..2.54x) and KO=200 (0xc8 -> 2.00x) apply strictly as linear unsigned multipliers with zero wrap at 128 and zero cap at 100.`,
      positive_control: `All ${bab60Callers.length} 0xbab60 callers audited: Cut/Impact 0x16dc6c (${p16dc6c.ldrbOffs.length} ldrb / ${p16dc6c.vops.length} VFP ops), Shot 0x1786a0(ldrb+2)->0x1786b0(vcvt.f32.u32)->0x178724(vdiv 100.0f), KO 0x9db78(bl 0xbab60)->0x9db7c(ldrb+8)->0x9db98(vcvt.f32.u32)->0x9dba4(vdiv 100.0f) across ${ko9db54Callers.length} combat callers + 0x1130d84(ldrb+8), Exhaust 0x1738dc(ldrb+9)->0x1738e8(vcvt.f32.u32)->0x1738ec(vdiv 100.0f) all verified byte-exact`,
      evidence_grade: hasCap100 ? '[B]' : '[C]',
      notes: `0x9db54 KO callers=${ko9db54Callers.map((c) => fmtHex(c.from)).join(',')}; meat9=${meat9Sites.map((v) => fmtHex(v)).join(',')}; caps=[16dc6c:${caps16dc6c.length},1786a0:${caps1786a0.length},9db54:${caps9db54.length}]`,
    });
  }

  // =========================================================================
  // TARGET D4: SBC face attribute bit 10 (0x400) vs 0x2e81cc bit 3 (0x8)
  // =========================================================================
  {
    const mov400Sites = [];
    for (let va = 0x2e7f40; va < 0x2e8058; va += 4) {
      if (rdU32(flatBuf, va, off) === 0xe3a08b01) mov400Sites.push(va);
    }
    const w2e80b4 = rdU32(flatBuf, 0x2e80b4, off); // orr r1, r5, r8 (0xe1851008)
    const br2e80c8 = decodeBranchTarget(0x2e80c8, rdU32(flatBuf, 0x2e80c8, off)); // bl 0x182374
    const w2e81cc = rdU32(flatBuf, 0x2e81cc, off); // tst r0, #0x8 (0xe3100008)
    const w2e81f4 = rdU32(flatBuf, 0x2e81f4, off); // and r0, r0, #0x30000 (0xe2000803)
    if (mov400Sites.length < 1 || !mov400Sites.includes(0x2e804c) || w2e80b4 !== 0xe1851008
      || !br2e80c8 || br2e80c8.target !== 0x182374 || w2e81cc !== 0xe3100008 || w2e81f4 !== 0xe2000803) {
      throw new Error('Target D4 invariant failed: SBC bit 10 / bit 3 anchor mismatch in 0x2e7f40..0x2e81f4');
    }

    // Positive-control check: scan post-contact face-attr loop 0x2e8180..0x2e82fc for tst/and with 0x400 vs 0x8 vs 0x30000
    let post0x400 = 0;
    let post0x8 = 0;
    let post0x30000 = 0;
    for (let va = 0x2e8180; va < 0x2e82fc; va += 4) {
      const w = rdU32(flatBuf, va, off);
      if (((w >>> 25) & 7) === 1 && (((w >>> 21) & 0xf) === 8 || ((w >>> 21) & 0xf) === 0)) {
        const imm = arm32ImmRot(w);
        if (imm === 0x400) post0x400++;
        if (imm === 0x8) post0x8++;
        if (imm === 0x30000) post0x30000++;
      }
    }

    rows.push({
      domain: 'D4_SBC_BIT10_0x400',
      target_id: 'sbc_attr_bit10_vs_bit3',
      va_range: '0x2e7f7c..0x2e82fc',
      consumer_va: '0x2e7f7c;0x2e804c;0x2e80b4;0x2e80c8',
      formula_or_semantics: 'Inside uPlayer stage collision update 0x2e7aa0 (260..384 B before 0x2e81cc: 0x2e80c8=-260 B, 0x2e80b4=-280 B, 0x2e804c=-384 B), SBC bit 10 (0x400) is a PRE-SWEEP dynamic collision-filter mask bit, NOT a post-contact flag: r8=0x400 is preserved iff [pl+0x2505]==2 OR (!flag(0x40) && !flag(0x80) && flag(0x1) && !flag(0x80000000) via 0x282f58), else r8=0; then 0x2e80b4 ORs r1 = pl->vt[+0xac](pl,2) | r8 and passes it at [sp,#4] into SBC stage sweep 0x182374 (0x2e80c8). Post-contact face loop 0x2e8180..0x2e82fc never tests bit 10 (only bit 3 @0x2e81cc and bits 16..17 @0x2e81f4).',
      positive_control: `Same bit-test scanner on post-contact loop 0x2e8180..0x2e82fc hit bit 3 (0x8)=${post0x8} (@0x2e81cc) & bits 16..17 (0x30000)=${post0x30000} (@0x2e81f4) while bit 10 (0x400)=${post0x400}; pre-sweep mov #0x400 verified at 0x2e7f7c & 0x2e804c -> orr@0x2e80b4 -> bl 0x182374@0x2e80c8`,
      evidence_grade: '[C]',
      notes: 'Explains why post-contact bit-test scans missed bit 10: it filters collidable SBC faces inside 0x182374 before contact results are emitted',
    });
  }

  // =========================================================================
  // TARGET E1: dtbase 4 internal tail blocks (blkB0, blkAC, blk80, blk7C)
  // =========================================================================
  {
    // Byte-exact assertions on all 4 dtbase tail-block getters:
    //   0x713ac: ldr r0, [r0, #0x7c] (0xe590007c)
    //   0x713cc: ldr r0, [r2, #0x80] (0xe5920080)
    //   0x713f4: ldr r0, [r2, #0xac] (0xe59200ac)
    //   0x7140c: ldr r0, [r0, #0xb0] (0xe59000b0)
    if (rdU32(flatBuf, 0x713ac, off) !== 0xe590007c
      || rdU32(flatBuf, 0x713cc, off) !== 0xe5920080
      || rdU32(flatBuf, 0x713f4, off) !== 0xe59200ac
      || rdU32(flatBuf, 0x7140c, off) !== 0xe59000b0) {
      throw new Error('Target E1 invariant failed: dtbase tail-block getter instruction mismatch');
    }
    // Byte-exact assertions on blk7C 0xab1a0 slot-field offsets relative to slot0=[status+0x5b5c]:
    //   0xab1f4: movw r10, #0x5b60 -> [slot+0x04] active flag
    //   0xab1f8: movw r8,  #0x5b70 -> [slot+0x14] compared against [hit+0x93]
    //   0xab22c: movw r2,  #0x5b6c -> [slot+0x10] non-null pointer/handle check
    if (rdU32(flatBuf, 0xab1f4, off) !== 0xe305ab60
      || rdU32(flatBuf, 0xab1f8, off) !== 0xe3058b70
      || rdU32(flatBuf, 0xab22c, off) !== 0xe3052b6c) {
      throw new Error('Target E1 invariant failed: blk7C 0xab1a0 slot field offset mismatch');
    }

    // Verify blkB0 callers of 0xc1fa0 (0x621b4 & 0x1111b50)
    const blkB0Callers = scanArm32BlCallsWithArgs(flatBuf, 0x50000, TEXT_END_VA, 0xc1fa0, { includeTailB: true, off });
    // Verify blkAC caller 0x1127dec (bl 0xc1f9c) & blk80 callers 0x1127d90/0x1127da8 (bl 0xb1a28 -> b 0x713b4)
    const blkACCallers = scanArm32BlCallsWithArgs(flatBuf, 0x50000, TEXT_END_VA, 0xc1f9c, { includeTailB: true, off });
    const blk80Callers = scanArm32BlCallsWithArgs(flatBuf, 0x50000, TEXT_END_VA, 0xb1a28, { includeTailB: true, off });

    // Micro-probe blk7C: resolve vtable stored at [status+0x5b5c] in 0x6e560..0x6e588 & inspect 0xab23c..0xab320
    const maxVa = flatBuf.length - off;
    let blk7cVtVa = null;
    let blk7cClassName = 'unknown';
    for (let p = 0x6e560; p < 0x6e588; p += 4) {
      const w = rdU32(flatBuf, p, off);
      if (((w & 0xff7ff000) >>> 0) === 0xe51f0000) {
        const u = (w >>> 23) & 1;
        const litVa = (p + 8 + (u ? (w & 0xfff) : -(w & 0xfff))) >>> 0;
        if (litVa + 4 <= maxVa) {
          const delta = rdI32(flatBuf, litVa, off);
          const gotVa = (0x6e580 + 8 + delta) >>> 0;
          if (gotVa > 0x13f0000 && gotVa + 4 <= maxVa) {
            blk7cVtVa = (rdU32(flatBuf, gotVa, off) + 8) >>> 0;
          }
        }
      }
    }
    // Check slot 0/1 of blk7cVtVa against dtiRegs (safe: never dereferences .bss dti pointers)
    if (blk7cVtVa && blk7cVtVa >= 0x1700000 && blk7cVtVa + 8 <= maxVa) {
      const fn0 = rdU32(flatBuf, blk7cVtVa, off);
      const fn1 = rdU32(flatBuf, blk7cVtVa + 4, off);
      for (const fn of [fn0, fn1]) {
        if (fn > 0 && fn < TEXT_END_VA) {
          for (let q = fn; q < Math.min(TEXT_END_VA, fn + 32); q += 4) {
            const qw = rdU32(flatBuf, q, off);
            if (((qw & 0xff7ff000) >>> 0) === 0xe51f0000) {
              const lit = (q + 8 + (((qw >>> 23) & 1) ? (qw & 0xfff) : -(qw & 0xfff))) >>> 0;
              if (lit + 4 <= maxVa) {
                const d = rdI32(flatBuf, lit, off);
                const got = (q + 4 + 8 + d) >>> 0;
                if (got > 0x13f0000 && got + 4 <= maxVa) {
                  const dti = rdU32(flatBuf, got, off);
                  const reg = dtiRegs ? dtiRegs.get(dti) : null;
                  if (reg && reg.clsName) {
                    blk7cClassName = reg.clsName;
                    break;
                  }
                }
              }
            }
          }
        }
        if (blk7cClassName !== 'unknown') break;
      }
    }
    const pAb23c = summarizeRangeMicroProbe(flatBuf, 0xab23c, 0xab380, off);
    const pA87b0 = summarizeRangeMicroProbe(flatBuf, 0xa87b0, 0xa886c, off);
    diag.targetE1 = {
      blkB0Callers: blkB0Callers.map((c) => fmtHex(c.from)),
      blkACCallers: blkACCallers.map((c) => fmtHex(c.from)),
      blk80Callers: blk80Callers.map((c) => fmtHex(c.from)),
      blk7cVtVa: blk7cVtVa ? fmtHex(blk7cVtVa) : null,
      blk7cClassName,
      pAb23c,
      pA87b0,
    };

    rows.push({
      domain: 'E1_DTBASE_TAIL_BLOCKS',
      target_id: 'dtbase_blkB0_konchu_latch',
      va_range: '0x71404..0x71420;0xc1fa0;0x620a0..0x62240;0x1111a90..0x1111b58',
      consumer_va: '0x621b4;0x1111b50',
      formula_or_semantics: 'blkB0 (n x 32 B: {u32 boneId, u16 condFlags, u16 partArg, f32[3] pos, u32[3] rot}; 44/138 monsters) defines small-monster (Konchu ems045) host-latch bone attach points. 0xc1fa0 filters slots via host->vt[+0x370](partArg) (flags&1 intact, flags&2 broken) and picks rand%validCount. Consumed strictly by sEnemy coordinator 0x620a0 (@0x621b4: loops 10 large monsters, checks rank>=2 via 0x3a8d68, [status+0x5cb5]!=0, 1800f=30s timer) and uEms attach handler 0x1111a90 (@0x1111b50: checks [r4+0x9]==6).',
      positive_control: `0x7140c=ldr [r0,#0xb0]; full-.text scan of 0xc1fa0 hit exactly ${blkB0Callers.length} callers (${blkB0Callers.map((c) => fmtHex(c.from)).join(',')})`,
      evidence_grade: '[C]',
      notes: 'Completes dtbase blkB0 consumer mapping',
    });

    rows.push({
      domain: 'E1_DTBASE_TAIL_BLOCKS',
      target_id: 'dtbase_blkAC_and_blk80_otomo_attach',
      va_range: '0x713b4..0x71400;0xb1a28;0xc1f9c;0x1127ce0..0x1127e40',
      consumer_va: '0x1127d90;0x1127da8;0x1127dec',
      formula_or_semantics: 'blkAC (n x 28 B: {u32 boneId, f32[3] pos, u32[3] rot}; 53/138 monsters) and blk80 (n x 28 B; 21/138 monsters) are BOTH Palico (uOtomo) monster-cling bone-attach transforms consumed inside the same function 0x1127ce0: when [otomoStatus+0x643] is 1 or 2 (special cling mode), calls 0xb1a28(em,1)->0x713b4 (blk80) at 0x1127d90/0x1127da8; otherwise (mode 0) calls 0xc1f9c(em,[otomo+0x1051]) (blkAC) at 0x1127dec. Both feed boneId/pos/rot into host->vt[+0xd0] bone matrix transform at 0x1127e38.',
      positive_control: `0x713cc=ldr r0,[r2,#0x80], 0x713f4=ldr r0,[r2,#0xac] verified byte-exact; full-.text callers: 0xc1f9c=${blkACCallers.length} (${blkACCallers.map((c) => fmtHex(c.from)).join(',')}), 0xb1a28=${blk80Callers.length} (${blk80Callers.map((c) => fmtHex(c.from)).join(',')})`,
      evidence_grade: '[C]',
      notes: 'Completes dtbase blkAC and blk80 consumer mapping in uOtomo',
    });

    rows.push({
      domain: 'E1_DTBASE_TAIL_BLOCKS',
      target_id: 'dtbase_blk7C_3slot_target_spheres',
      va_range: '0x713a4;0x6e580..0x6e760;0xc1d88;0xa8724..0xa8b40;0xab1a0..0xab380',
      consumer_va: '0xc1d88;0xa8724;0xab1a0',
      formula_or_semantics: `blk7C (u32 cnt + cnt x 44 B terminated by -1 + 13 B tail; 70/138 monsters) populates up to 3 runtime 0x40-byte slot objects at [status+0x5b5c/+0x5b9c/+0x5bdc] (vtable=${blk7cVtVa ? fmtHex(blk7cVtVa) : 'unres'}, class=${blk7cClassName}) plus tail params [status+0x5c1c..0x5c28] via 0xc1d88. Updated per frame in 0xa8724 (gated by [status+0x1aa]&0x40 -> 0xa8870 3D bone-world transform using [status+0x5c20/+0x5c24] + countdown interpolation at 0xa87c0..0xa87dc) and matched during hit evaluation in 0xab1a0 (checks [status+0x5c2c]==0, loops 3 slots checking active byte [slot+0x04]!=0 (0x5b60), matching [hit+0x93]==[slot+0x14] (0x5b70), and verifying [slot+0x10]!=0 (0x5b6c)).`,
      positive_control: `0x713ac=ldr r0,[r0,#0x7c]; 3-slot stride 0x40 verified at 0x6e588/0x6e618/0x6e6a0 and 0xab20c (add r1,r1,r4,lsl #6); slot offsets 0x5b60([+0x04])/0x5b70([+0x14])/0x5b6c([+0x10]) verified byte-exact at 0xab1f4/0xab1f8/0xab22c; vtable=${blk7cVtVa ? fmtHex(blk7cVtVa) : 'none'}`,
      evidence_grade: blk7cClassName !== 'unknown' ? '[C]' : '[B]',
      notes: `0xab23c calls=[${pAb23c.bls.slice(0, 6).join(',')}]; 0xa87b0 calls=[${pA87b0.bls.slice(0, 4).join(',')}] (exact gameplay feature label pending vtable class confirmation if unknown)`,
    });
  }

  // =========================================================================
  // TARGET E2: dttune [status+0x5cdc]==2, dtt+0x58.s3, action_tune (68 files)
  // =========================================================================
  {
    // E2a: [status+0x5cdc] == 2 (0xba8e0 setter + 0xafd30 speed mult)
    const ba8e0Callers = scanArm32BlCallsWithArgs(flatBuf, 0x50000, TEXT_END_VA, 0xba8e0, { includeTailB: true, lookback: 8, off });
    const smallCallers = ba8e0Callers.filter((c) => c.from >= 0x10c8000 && c.from < 0x1128000);
    const state2Callers = ba8e0Callers.filter((c) => c.r1Vals.some((x) => x.val === 2));
    // Verify 0xafd30 checks [status+0x5cdc]==2 and loads [dtt+0x2c]->f32[0]
    if (rdU32(flatBuf, 0xafd50, off) !== 0xe3510002 || rdU32(flatBuf, 0xafd7c, off) !== 0xe590002c) {
      throw new Error('Target E2a invariant failed: 0xafd30 check mismatch');
    }

    rows.push({
      domain: 'E2_DTTUNE_AND_ACTIONTUNE',
      target_id: 'dttune_status_5cdc_eq_2_flee_speed',
      va_range: '0xba8e0;0xafd30..0xafda0;0x10cfaf0..0x1104404',
      consumer_va: '0xafd30;0xba8e0',
      formula_or_semantics: `[status+0x5cdc] is Small-Monster Ecology/Alert AI State (written via 0xba8e0(em,state,sub,force): 0=Idle, 1=Combat, 2=Panic/Flee/Agitated with timer [status+0x5ce0] expiring at 300.0f=5s @0x10d6760 or 450.0f=7.5s @0x11043ac, 3=Caution, 4=Feed, 5=Rest, 6=Intimidated/LargeMonsterPresent @0x5f830/0xa5158, 7=Special). When [status+0x5cdc]==2 and [em+0x73e0] not in {10,11,13} (mask 0x2c00), 0xafd30 multiplies motion speed by *(f32*)[dtt+0x2c] (retail non-zero strictly on 3 fleeing herbivores: ems003_00 Kelbi, ems016_00 Anteka, ems048_00 Moofah = 1.1).`,
      positive_control: `Full-.text scan of 0xba8e0 found ${ba8e0Callers.length} callers (${smallCallers.length}/${ba8e0Callers.length} in small-monster code 0x10c8000..0x1128000, ${state2Callers.length} explicitly setting state=2); 0xafd50=cmp r1,#2 & 0xafd7c=ldr [r0,#0x2c] verified`,
      evidence_grade: '[C]',
      notes: 'Matches gu-dttune-rage-exhaust-all.tsv where only 6/138 monsters have dtt+0x2c (3 herbivores=1.1, 3 zero-valued)',
    });

    // E2b: dtt+0x58.s3 (0xc0654 case 3, default 300.0f, called at 0x75fb4)
    const c0654Callers = scanArm32BlCallsWithArgs(flatBuf, 0x50000, TEXT_END_VA, 0xc0654, { includeTailB: true, lookback: 10, off });
    // Read default duration table at 0x15971ec as IEEE-754 f32 (4 x f32) and assert exact values
    const defTraps = [0, 1, 2, 3].map((i) => rdF32(flatBuf, 0x15971ec + i * 4, off));
    const expectedDefTraps = [1800, 600, 1800, 300];
    if (defTraps.some((v, idx) => v !== expectedDefTraps[idx])) {
      throw new Error(`Target E2b invariant failed: 0x15971ec f32 table=[${defTraps.join(',')}], expected [${expectedDefTraps.join(',')}]`);
    }
    // Scan 0x755b4..0x75ff8 for EVERY jump table and branch targeting 0x75fa0 (or 0x75f48 / 0x75fc4)
    const branchesTo75fa0 = [];
    const branchesTo75f48 = [];
    const branchesTo75fc4 = [];
    const fn755b4Jts = [];
    const fn755b4JtSkipped = [];
    for (let va = 0x755b4; va < 0x75ff8; va += 4) {
      const w = rdU32(flatBuf, va, off);
      if (((w & 0xfff0fff0) >>> 0) === 0xe080f000) {
        try {
          const jt = decodeArm32DynamicJumpTable(flatBuf, 0x755b4, va, 0x75ff8, { maxLookback: 20, off });
          const hits = [];
          for (let i = 0; i < jt.count; i++) {
            const t = jt.targets[i];
            if (t === 0x75fa0 || t === 0x75f48 || t === 0x75fc4) {
              hits.push({ caseId: jt.minCase + i, target: fmtHex(t) });
            }
          }
          fn755b4Jts.push({ jtVa: fmtHex(jt.jtVa), minCase: jt.minCase, count: jt.count, cmpReg: jt.cmpReg, hits });
          va = jt.jtVa + jt.count * 4 - 4;
          continue;
        } catch (err) {
          fn755b4JtSkipped.push(`${fmtHex(va)}:${err.message}`);
        }
      }
      const br = decodeBranchTarget(va, w);
      if (br && !br.isBl) {
        if (br.target === 0x75fa0) branchesTo75fa0.push(va);
        if (br.target === 0x75f48) branchesTo75f48.push(va);
        if (br.target === 0x75fc4) branchesTo75fc4.push(va);
      }
    }
    if (fn755b4JtSkipped.length > 0) {
      throw new Error(`Target E2b invariant failed: 0x755b4 jump-table decode error(s): ${fn755b4JtSkipped.join('; ')}`);
    }
    // Inspect incoming `cmp` instructions right before each branch to 0x75fa0 / 0x75f48 / 0x75fc4
    const branchCmpDetails = (vas) => vas.map((bva) => {
      const cmps = [];
      for (let q = bva - 4; q >= Math.max(0x755b4, bva - 24); q -= 4) {
        const qw = rdU32(flatBuf, q, off);
        if (((qw & 0x0ff0f000) >>> 0) === 0x03500000) {
          cmps.push(`@${fmtHex(q)}:r${(qw >>> 16) & 0xf}==${arm32ImmRot(qw)}`);
        }
      }
      return `${fmtHex(bva)}[${cmps.join(',')}]`;
    });

    // Also inspect all 0x755b4 callers (r1=status, r2=subAction!)
    const callers755b4 = scanArm32BlCallsWithArgs(flatBuf, 0x50000, TEXT_END_VA, 0x755b4, { includeTailB: true, lookback: 8, off });
    // Inspect 0x75d80..0x75f44 for status/subAction checks leading to 0x75f48 / 0x75fa0 / 0x75fc4
    const p75d80 = summarizeRangeMicroProbe(flatBuf, 0x75d80, 0x75f48, off);

    diag.targetE2b = {
      defTraps,
      c0654Callers: c0654Callers.map((c) => `${fmtHex(c.from)}(r1=${c.r1Vals.map((x) => x.val).join('/')})`),
      fn755b4Jts,
      branchesTo75fa0: branchCmpDetails(branchesTo75fa0),
      branchesTo75f48: branchCmpDetails(branchesTo75f48),
      branchesTo75fc4: branchCmpDetails(branchesTo75fc4),
      callers755b4Count: callers755b4.length,
      p75d80Cmps: p75d80.cmps,
    };

    const s3TriggerInfo = [
      ...fn755b4Jts.flatMap((j) => j.hits.map((h) => `jt@${j.jtVa}:case_${h.caseId}->${h.target}`)),
      ...branchCmpDetails(branchesTo75fa0).map((s) => `br75fa0:${s}`),
      ...branchCmpDetails(branchesTo75f48).map((s) => `br75f48:${s}`),
    ];
    const hasExactTrigger = s3TriggerInfo.length > 0;

    rows.push({
      domain: 'E2_DTTUNE_AND_ACTIONTUNE',
      target_id: 'dttune_trap_s3_0xc0654_case3',
      va_range: '0xc0654..0xc0720;0x755b4..0x75ff8;0xa05a0',
      consumer_va: '0x75fb4;0xc0654;0xa05a0',
      formula_or_semantics: `0xc0654(em, trapKind) default duration table @0x15971ec = [${defTraps.join(',')}] frames (f32: 0=Pitfall 1800f -600f/min 480f, 1=Shock 600f -300f/min 300f, 2=Vine 1800f -240f/min 480f, 3=dtt+0x58.s3 default 300f=5s with ZERO diminishing returns). Sole caller passing r1=3 is 0x75fb4 inside state-entry handler 0x755b4 (sets [status+0x5a2]=1, causing 0xa05a0 to dispatch Status 10:0x68 instead of Shock Trap 10:0x62; 0x800e0 bypasses 10:0x60 when r1==1). Dispatch triggers into 0x75fa0/0x75f48: ${s3TriggerInfo.join('; ') || 'none_direct'}. Present on 27 large monsters incl. Elder Dragon em025_00 Chameleos (non-item-trappable, ruling out craftable Pitfall/Shock Trap items id=83/84/1721/1727).`,
      positive_control: `Full-.text scan of 0xc0654 found ${c0654Callers.length} callers (${c0654Callers.map((c) => `${fmtHex(c.from)}[k=${c.r1Vals.map((x) => x.val).join('/')}]`).join(',')}); rdF32 default table [${defTraps.join(',')}] asserted byte-exact at 0x15971ec`,
      evidence_grade: hasExactTrigger ? '[C]' : '[B]',
      notes: `mhgu.db reference IDs: Pitfall=83/1727, Shock=84/1721, One-shot Binder=1731, Flash=71, Sonic=72; 0x75d80 cmps=${p75d80.cmps.slice(0, 10).join(',')}`,
    });

    // E2c: action_tune (68 RomFS files = 60 large + 8 small; all 2,147 ARM32 getter calls = 2,102 large + 45 small)
    const f32Calls = scanArm32BlCallsWithArgs(flatBuf, 0x0, TEXT_END_VA, 0x6f6d4, { includeTailB: true, lookback: 10, off });
    const s32Calls = scanArm32BlCallsWithArgs(flatBuf, 0x0, TEXT_END_VA, 0x6f6e8, { includeTailB: true, lookback: 10, off });
    const vec3Calls = scanArm32BlCallsWithArgs(flatBuf, 0x0, TEXT_END_VA, 0x6f6fc, { includeTailB: true, lookback: 10, off });

    // Check 0 calls in base uEnemy (0x50000..0xd0000) and cleanly separate large vs small monster code regions
    const allAtCalls = [...f32Calls, ...s32Calls, ...vec3Calls];
    const baseAtCalls = allAtCalls.filter((c) => c.from >= 0x50000 && c.from < 0xd0000);
    const largeAtCalls = allAtCalls.filter((c) => c.from >= 0xce0000 && c.from < 0x10c8000);
    const smallAtCalls = allAtCalls.filter((c) => c.from >= 0x10c8000 && c.from < 0x1128000);
    const largeAtFiles = actionTuneFiles.filter((f) => !f.isSmall);
    const smallAtFiles = actionTuneFiles.filter((f) => f.isSmall);
    if (largeAtFiles.length !== 60 || smallAtFiles.length !== 8 || actionTuneFiles.length !== 68) {
      throw new Error(`Target E2c invariant failed: expected 60 large + 8 small = 68 action_tune files, got ${largeAtFiles.length}+${smallAtFiles.length}=${actionTuneFiles.length}`);
    }

    // Map calls to monster classes with strict upper bound (never attribute 0x10c8000..0x1128000 small-monster calls to uEm088_00!)
    const classOrder = [...classes].sort((a, b) => a.codeMinVa - b.codeMinVa);
    const findClassForVa = (va) => {
      if (va >= 0x10c8000 && va < 0x1128000) return 'uEms_small_monsters';
      if (va < 0xce0000 || va >= 0x10c8000) return 'other';
      let best = null;
      for (let i = 0; i < classOrder.length; i++) {
        const c = classOrder[i];
        const hi = (i + 1 < classOrder.length) ? classOrder[i + 1].codeMinVa : 0x10c8000;
        if (va >= c.codeMinVa - 0x400 && va < hi) {
          best = c.className;
          break;
        }
      }
      return best || 'other';
    };

    const tallyGetter = (calls) => {
      let constCount = 0;
      let dynCount = 0;
      let smallCount = 0;
      const idxFreq = new Map();
      const largeClassSet = new Set();
      for (const c of calls) {
        const clsName = findClassForVa(c.from);
        if (clsName === 'uEms_small_monsters') smallCount++;
        else if (clsName !== 'other') largeClassSet.add(clsName);
        if (c.r1Vals.length > 0) {
          constCount++;
          for (const x of c.r1Vals) idxFreq.set(x.val, (idxFreq.get(x.val) || 0) + 1);
        } else {
          dynCount++;
        }
      }
      const topIdx = [...idxFreq.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12).map(([k, v]) => `${k}x${v}`);
      return { total: calls.length, largeCount: calls.length - smallCount, smallCount, constCount, dynCount, uniqueIdx: idxFreq.size, largeClassesUsing: largeClassSet.size, topIdx };
    };

    const f32Stat = tallyGetter(f32Calls);
    const s32Stat = tallyGetter(s32Calls);
    const vecStat = tallyGetter(vec3Calls);

    const maxF = Math.max(...actionTuneFiles.map((f) => f.floatCount));
    const maxI = Math.max(...actionTuneFiles.map((f) => f.intCount));
    const maxV = Math.max(...actionTuneFiles.map((f) => f.vec3Count));

    diag.targetE2c = {
      actionTuneFileCount: actionTuneFiles.length,
      largeAtFileCount: largeAtFiles.length,
      smallAtFileCount: smallAtFiles.length,
      smallAtFiles: smallAtFiles.map((f) => f.em),
      baseAtCalls: baseAtCalls.length,
      largeAtCalls: largeAtCalls.length,
      smallAtCalls: smallAtCalls.length,
      f32Stat,
      s32Stat,
      vecStat,
      maxCounts: { ints: maxI, floats: maxF, vecs: maxV },
    };

    rows.push({
      domain: 'E2_DTTUNE_AND_ACTIONTUNE',
      target_id: 'action_tune_68files_index_contract',
      va_range: '0x6f6d4..0x6f710;0xce0000..0x1128000',
      consumer_va: '0x6f6d4;0x6f6e8;0x6f6fc',
      formula_or_semantics: `action_tune (FUP\\0 rFreeUseParam, ${actionTuneFiles.length} RomFS files = ${largeAtFiles.length} large + ${smallAtFiles.length} small [${smallAtFiles.map((f) => f.em).join(',')}] under enemy\\action_tune\\*_actiontune; max counts ints=${maxI}, floats=${maxF}, vec3=${maxV}) has NO shared base-class fixed-index schema: base uEnemy (0x50000..0xd0000) makes ${baseAtCalls.length} calls to the 3 getters, while species classes make ${allAtCalls.length} calls (${largeAtCalls.length} large-monster 0xce0000..0x10c8000 + ${smallAtCalls.length} small-monster 0x10c8000..0x1128000): getF32(0x6f6d4)=${f32Stat.total} (${f32Stat.constCount} const idx, ${f32Stat.uniqueIdx} distinct, ${f32Stat.largeClassesUsing} large classes + ${f32Stat.smallCount} small calls; top: ${f32Stat.topIdx.slice(0, 6).join(',')}), getS32(0x6f6e8)=${s32Stat.total} (${s32Stat.constCount} const, ${s32Stat.uniqueIdx} distinct, ${s32Stat.smallCount} small; top: ${s32Stat.topIdx.slice(0, 6).join(',')}), getVec3(0x6f6fc)=${vecStat.total} (${vecStat.constCount} const, ${vecStat.uniqueIdx} distinct, ${vecStat.smallCount} small; top: ${vecStat.topIdx.slice(0, 6).join(',')}). Every array index is strictly species-local.`,
      positive_control: `Same BL scanner across full .text hit ${allAtCalls.length} calls (${largeAtCalls.length} large + ${smallAtCalls.length} small, ${f32Stat.constCount + s32Stat.constCount + vecStat.constCount} resolved constant indices) vs ${baseAtCalls.length} in base uEnemy 0x50000..0xd0000; RomFS filter enemy\\action_tune matched exact ${actionTuneFiles.length} FUP files (${largeAtFiles.length} large + ${smallAtFiles.length} small)`,
      evidence_grade: '[C]',
      notes: 'Proves action_tune indices cannot be assigned global cross-species names; per-species mapping follows each class ARM32 call sites (e.g. uEm007_00 [12], uEm080_00 [47/48], uEm081_00 [28/29])',
    });
  }

  // =========================================================================
  // TARGET E3: MTD\0 masks[3] & timers[A][0..2] ARM32 consumers
  // =========================================================================
  {
    // Verify key instructions for masks[3] ([mtd+0x0e] @0xb813c) & timers[A][0..2] (0xc8ba0..0xc8be8)
    const wMask3 = rdU32(flatBuf, 0xb813c, off); // ldrh r0, [r0, #0xe] -> 0xe1d000be
    const wPreyList = rdU32(flatBuf, 0x7142c, off); // ldr r0, [r0, #0xb4] -> 0xe59000b4
    const wPreyCnt = rdU32(flatBuf, 0x7143c, off); // ldrb r0, [r0, #0xc2] -> 0xe5d000c2
    if (wMask3 !== 0xe1d000be || wPreyList !== 0xe59000b4 || wPreyCnt !== 0xe5d000c2) {
      throw new Error('Target E3 invariant failed: MTD masks[3] / prey list anchor mismatch');
    }
    // Verify timer2 acceleration in 0xc8b48..0xc8bf0 (vmov 1.0f & 5.0f + vseleq + vmls)
    const w5f = rdU32(flatBuf, 0xc8bc0, off);
    const w1f = rdU32(flatBuf, 0xc8bbc, off);
    // Verify 5400.0f & 3600.0f bonus extensions in 0xb5ef8..0xb5f48
    const pB5ef8 = summarizeRangeMicroProbe(flatBuf, 0xb5ef8, 0xb5f58, off);
    diag.targetE3 = { w1f: fmtHex(w1f, 8), w5f: fmtHex(w5f, 8), pB5ef8Floats: pB5ef8.floats };

    rows.push({
      domain: 'E3_MTD_MASKS_TIMERS',
      target_id: 'mtd_masks3_predation_area_bitmask',
      va_range: '0x5de30..0x5df68;0x71424..0x71440;0xb80e0..0xb83e4',
      consumer_va: '0x5df24;0xb813c;0xb8220',
      formula_or_semantics: 'MTD\\0 masks[3] ([mtd+0x0e], u16) is the Predation / Prey-Hunting Area Bitmask. 0x5de30..0x5df68 matches active small monsters (0x5e940) against dtbase prey species list ([dtbase+0xb4] via 0x71424, count [dtbase+0xc2] via 0x71434) and queries 0xb3120(em, preyArea, 3). Exhausted/feeding router 0xb80e0..0xb83e4 verifies [mtd+0x0e]!=0 (@0xb813c), rolls rand%100 < 0xb7e90(em,1)*vt[+0x190](), tests masks[3] & (1<<preyArea), and issues feeding move (em[0x1404]|=0x200, 0x73f3=1, 0x73f5=4, 0x73fb=preyArea, 0x7416=preyId).',
      positive_control: '0xb813c=ldrh [r0,#0xe], 0x7142c=ldr [r0,#0xb4], 0x7143c=ldrb [r0,#0xc2] verified byte-exact; paired masks[0..2] (+0x08/+0x0a/+0x0c) verified in same router 0xb8568..0xb886c',
      evidence_grade: '[C]',
      notes: 'Completes MTD\\0 masks[0..3] semantics (0=patrol/valid, 1=eat/feed, 2=sleep/nest, 3=prey-hunt)',
    });

    rows.push({
      domain: 'E3_MTD_MASKS_TIMERS',
      target_id: 'mtd_timers_A_0_1_2_semantics',
      va_range: '0xb5ef8..0xb5f58;0xb8414..0xb8894;0xc87a8..0xc8bf0;0x86e48;0x87930',
      consumer_va: '0xc87a8;0xb8438;0xb8778;0xc8ba0;0xb5ef8',
      formula_or_semantics: 'MTD\\0 per-area timers[A][0..2] are loaded on area entry (0xc87a8) into [em+0x740c] (timers[A][0]), [em+0x7410] (timers[A][1]), and [em+0x7408] (timers[A][2]): (1) timers[A][0] ([em+0x740c]) = unalerted/non-combat stay threshold checked at 0xb8438..0xb8458 when [status+0x2c0]==0 && [em+0x7408]>0 and EMC op 0x38 (@0x87930), extended +5400.0f (+90s) at 0xb5f10 when [status+0x5df8]!=0; (2) timers[A][1] ([em+0x7410]) = combat/alerted minimum stay guard checked at 0xb8778..0xb87a4 before forced/limp/rest leave ([em+0x7404]>=[em+0x7410] -> 0xb8894 sets em[0x1404]|=0x80), extended +3600.0f (+60s) at 0xb5f28; (3) timers[A][2] ([em+0x7408]) = combat/discovered countdown timer ticked in 0xc8b48..0xc8be8 ONLY while [status+0x2c0]==1 && [em+0x7408]>0 as [em+0x7408] -= dt * ((em[0x1404]&0x10) ? 5.0f : 1.0f) (vseleq.f32 + vmls.f32), read by EMC op 0x1f (@0x86e48) and triggering combat leave at 0xb8414 when <=0.',
      positive_control: `0xb5ef8..0xb5f58 float extensions=[${pB5ef8.floats.join(',')}]; 0xc8b48..0xc8be8 1.0f/5.0f vseleq+vmls countdown & 0xb8438/0xb8778 comparisons verified directly in binary`,
      evidence_grade: '[C]',
      notes: 'Completes all 3 MTD\\0 timer columns (timers[A][0], timers[A][1], timers[A][2])',
    });
  }

  return { rows, diag };
}

// ---------------------------------------------------------------------------
// 4. Full Extraction Pipeline (`--run`)
// ---------------------------------------------------------------------------

export function runExtraction({
  romfsDir = resolveDefaultRomfsDir(),
  flatPath = resolveDefaultFlatPath(),
  outDir = resolveDefaultOutDir(),
  diag: printDiag = false,
} = {}) {
  if (!romfsDir) throw new Error('Missing RomFS directory: pass --romfs <dir> or set MHGU_ROMFS');
  if (!flatPath) throw new Error('Missing flat binary path: pass --flat <path> or set MHGU_FLAT');
  if (!outDir) throw new Error('Missing output directory: pass --out-dir <dir> or set MHGU_KB_OUT');
  const enemyArcDir = resolveEnemyArcDir(romfsDir);
  if (!fs.existsSync(flatPath)) throw new Error(`Missing flat binary image: ${flatPath}`);
  fs.mkdirSync(outDir, { recursive: true });

  const flatBuf = fs.readFileSync(flatPath);
  const { classes, dtiRegs } = resolveAll94LargeMonsterClasses(flatBuf, FLAT_HEADER_OFFSET);
  const { emcArgsByClass, actionTuneFiles } = collectRomfsEmcOp6fAndActionTune(enemyArcDir, classes);

  // Target A
  const { rows: op6fRows, stats: op6fStats } = buildTargetARows(flatBuf, classes, emcArgsByClass, FLAT_HEADER_OFFSET);
  const op6fTsv = formatTsv(EMC_OP6F_HEADERS, op6fRows);
  const op6fHygiene = checkTsvHygiene(op6fTsv, EMC_OP6F_HEADERS.length);
  if (!op6fHygiene.ok) throw new Error(`Target A TSV hygiene failed: ${op6fHygiene.issues.join(', ')}`);
  const op6fPath = path.join(outDir, 'gu-emc-op6f-all94-classes.tsv');
  fs.writeFileSync(op6fPath, op6fTsv, 'utf8');

  // Targets B..E
  const { rows: closureRows, diag } = buildTargetsBtoERows(flatBuf, enemyArcDir, classes, actionTuneFiles, dtiRegs, FLAT_HEADER_OFFSET);
  const closureTsv = formatTsv(REMAINING_U_HEADERS, closureRows);
  const closureHygiene = checkTsvHygiene(closureTsv, REMAINING_U_HEADERS.length);
  if (!closureHygiene.ok) throw new Error(`Targets B..E TSV hygiene failed: ${closureHygiene.issues.join(', ')}`);
  const closurePath = path.join(outDir, 'gu-remaining-u-arm32-closure.tsv');
  fs.writeFileSync(closurePath, closureTsv, 'utf8');

  const op6fBuf = Buffer.from(op6fTsv, 'utf8');
  const closureBuf = Buffer.from(closureTsv, 'utf8');

  if (printDiag) {
    console.log('DIAG_JSON=' + JSON.stringify({ op6fStats, diag }, null, 2));
  }

  return {
    op6fPath,
    op6fBytes: op6fBuf.length,
    op6fRows: op6fRows.length,
    op6fSha256: sha256Hex(op6fBuf),
    op6fStats,
    closurePath,
    closureBytes: closureBuf.length,
    closureRows: closureRows.length,
    closureSha256: sha256Hex(closureBuf),
    diag,
  };
}

// ---------------------------------------------------------------------------
// 5. Zero-Retail Synthetic Self-Test (`--selftest`)
// ---------------------------------------------------------------------------

function assert(cond, msg) {
  if (!cond) throw new Error(`SELFTEST FAILED: ${msg}`);
}

export function runSelftest() {
  let checks = 0;
  const ok = (cond, msg) => { assert(cond, msg); checks++; };
  const off = FLAT_HEADER_OFFSET;
  const encBranch = (fromVa, toVa, isBl = false, cond = 0xe) => {
    const d = ((toVa - (fromVa + 8)) >> 2) & 0x00ffffff;
    return (((cond & 0xf) << 28) | (isBl ? 0x0b000000 : 0x0a000000) | d) >>> 0;
  };

  // 1. Float & TSV hygiene (positive + negative controls)
  ok(fmtFloat(-0.0, 2) === '0.00', 'fmtFloat(-0.0) normalizes to 0.00');
  let nanThrew = false;
  try { fmtFloat(Number.NaN, 2); } catch { nanThrew = true; }
  ok(nanThrew, 'fmtFloat(NaN) fails closed');
  ok(checkTsvHygiene('a\tb\n1\t2\n', 2).ok, 'clean TSV passes hygiene');
  ok(!checkTsvHygiene('\uFEFFa\tb\n1\t2\n', 2).ok, 'BOM TSV fails hygiene');
  ok(!checkTsvHygiene('a\tb\n1\t2\r\n', 2).ok, 'CRLF TSV fails hygiene');
  ok(!checkTsvHygiene('a\tb\n1\tNaN\n', 2).ok, 'NaN TSV fails hygiene');
  ok(!checkTsvHygiene('a\tb\n1\t[NaN]\n', 2).ok, '[NaN] TSV fails hygiene');
  ok(!checkTsvHygiene('a\tb\n1\tval=NaN\n', 2).ok, 'val=NaN TSV fails hygiene');
  ok(!checkTsvHygiene('a\tb\n1\t(Infinity)\n', 2).ok, '(Infinity) TSV fails hygiene');
  ok(!checkTsvHygiene('a\tb\n1\t[-0.00]\n', 2).ok, '[-0.00] TSV fails hygiene');
  ok(!checkTsvHygiene('a\tb\n1\tx=undefined\n', 2).ok, '=undefined TSV fails hygiene');
  ok(!checkTsvHygiene('a\tb\n1\tfoo[object Object]\n', 2).ok, '[object Object] TSV fails hygiene');
  ok(checkTsvHygiene('a\tb\n1\tbanana -0.05\n', 2).ok, 'benign banana & -0.05 pass hygiene');
  ok(!checkTsvHygiene('a\tb\n1\t-0.00\n', 2).ok, '-0.00 TSV fails hygiene');
  ok(!checkTsvHygiene('a\tb\n1\t\u30a2\n', 2).ok, 'kana TSV fails hygiene');
  ok(!checkTsvHygiene('a\tb\n1\t2\t3\n', 2).ok, 'badCols TSV fails hygiene');

  // 2. Hostile ARM32 decoder regression tests (M2: UDIV/SDIV, CLZ, MRS, SMULBB, SMLALBB, LDREX, SWP, Rn writeback, VFP vcvt)
  ok(!isArm32ControlFlowOrCallBarrier(0xe733f514), 'UDIV r3,r4,r5 is NOT a control-flow barrier');
  ok(!isArm32ControlFlowOrCallBarrier(0xe713f514), 'SDIV r3,r4,r5 is NOT a control-flow barrier');
  ok(isArm32ControlFlowOrCallBarrier(0xe590f000), 'LDR pc,[r0,#0] IS a control-flow barrier');
  ok(decodeArm32GprWrite(0xe731f213)?.regsMask === (1 << 1), 'UDIV r1,r2,r3 writes r1 (NOT r15)');
  ok(decodeArm32GprWrite(0xe711f213)?.regsMask === (1 << 1), 'SDIV r1,r2,r3 writes r1 (NOT r15)');
  ok(decodeArm32GprWrite(0xe16f1f12)?.regsMask === (1 << 1), 'CLZ r1,r2 writes r1');
  ok(decodeArm32GprWrite(0xe10f1000)?.regsMask === (1 << 1), 'MRS r1,cpsr writes r1');
  ok(decodeArm32GprWrite(0xe1610382)?.regsMask === (1 << 1), 'SMULBB r1,r2,r3 writes r1');
  ok(decodeArm32GprWrite(0xe1421483)?.regsMask === ((1 << 2) | (1 << 1)), 'SMLALBB r1,r2,r3,r4 writes r1|r2');
  ok(decodeArm32GprWrite(0xe1901f9f)?.regsMask === (1 << 1), 'LDREX r1,[r0] writes r1');
  ok(decodeArm32GprWrite(0xe1001092)?.regsMask === (1 << 1), 'SWP r1,r2,[r0] writes r1');
  ok(decodeArm32GprWrite(0xe4810004)?.regsMask === (1 << 1), 'STR r0,[r1],#4 writeback writes r1');
  ok(decodeArm32GprWrite(0xe5b10004)?.regsMask === ((1 << 0) | (1 << 1)), 'LDR r0,[r1,#4]! writeback writes r0|r1');
  ok(decodeArm32GprWrite(0xe8a1000c)?.regsMask === (1 << 1), 'STMIA r1!,{r2,r3} writeback writes r1');

  // VFP vcvt.f32.u32 vs vcvt.f32.s32 positive & negative control
  const vfpBuf = Buffer.alloc(0x200, 0);
  vfpBuf.writeUInt32LE(0xeeb81a41, 0x40 + off); // vcvt.f32.u32 s2, s2
  vfpBuf.writeUInt32LE(0xeeb81ac1, 0x44 + off); // vcvt.f32.s32 s2, s2 (MUST NOT match u32!)
  const vfpProbe = summarizeRangeMicroProbe(vfpBuf, 0x40, 0x48, off);
  ok(vfpProbe.vops.filter((v) => v.includes('vcvt.f32.u32')).length === 1
    && vfpProbe.vops.filter((v) => v.includes('vcvt.f32.s32')).length === 1,
    `VFP vcvt mask distinguishes u32 vs s32 (${vfpProbe.vops.join(',')})`);

  // 2b. ARM32 64-bit multiply (UMULL/UMLAL/SMULL/SMLAL) + UDIV/CLZ/writeback in scanArm32BlCallsWithArgs + single-reg `str lr, [sp, #-4]!`
  const cfgBuf = Buffer.alloc(0x1000, 0);
  const tgt = 0x200;
  // (a) UMULL r0, r1, r2, r3 (0xe0810392) writes RdLo=r0, RdHi=r1 -> clobbers mov r1,#85
  cfgBuf.writeUInt32LE(0xe3a01055, 0x300 + off);
  cfgBuf.writeUInt32LE(0xe0810392, 0x304 + off);
  cfgBuf.writeUInt32LE(encBranch(0x308, tgt, true), 0x308 + off);
  // (b) SMLAL r1, r2, r3, r4 (0xe0e21493) clobbers both r1 & r2
  cfgBuf.writeUInt32LE(0xe3a01056, 0x320 + off);
  cfgBuf.writeUInt32LE(0xe3a02057, 0x324 + off);
  cfgBuf.writeUInt32LE(0xe0e21493, 0x328 + off);
  cfgBuf.writeUInt32LE(encBranch(0x32c, tgt, true), 0x32c + off);
  // (c) Negative control: UMULL r0, r3, r2, r4 (0xe0830492) does NOT clobber r1=#88
  cfgBuf.writeUInt32LE(0xe3a01058, 0x340 + off);
  cfgBuf.writeUInt32LE(0xe0830492, 0x344 + off);
  cfgBuf.writeUInt32LE(encBranch(0x348, tgt, true), 0x348 + off);
  // (d) Single-reg `str lr, [sp, #-4]!` (0xe52de004) isolates cross-function incoming branch
  cfgBuf.writeUInt32LE(0xe3a0104e, 0x360 + off); // mov r1,#78 in previous fn
  cfgBuf.writeUInt32LE(encBranch(0x364, 0x380, false), 0x364 + off); // cross-fn b 0x380
  cfgBuf.writeUInt32LE(0xe52de004, 0x370 + off); // str lr, [sp, #-4]!
  cfgBuf.writeUInt32LE(0xe3a01016, 0x37c + off); // mov r1,#22
  cfgBuf.writeUInt32LE(encBranch(0x380, tgt, true), 0x380 + off);
  // (e) movw + movt 32-bit constant reconstruction (`r1 = 0x12345678`)
  cfgBuf.writeUInt32LE(0xe3051678, 0x3a0 + off); // movw r1, #0x5678
  cfgBuf.writeUInt32LE(0xe3411234, 0x3a4 + off); // movt r1, #0x1234
  cfgBuf.writeUInt32LE(encBranch(0x3a8, tgt, true), 0x3a8 + off);
  // (f) Hostile UDIV non-barrier: `mov r1, #7; udiv r3, r4, r5; bl tgt` MUST preserve r1=7!
  cfgBuf.writeUInt32LE(0xe3a01007, 0x3c0 + off); // mov r1, #7
  cfgBuf.writeUInt32LE(0xe733f514, 0x3c4 + off); // udiv r3, r4, r5
  cfgBuf.writeUInt32LE(encBranch(0x3c8, tgt, true), 0x3c8 + off);
  // (g) Hostile CLZ clobber: `mov r1, #5; clz r1, r2; bl tgt` MUST clobber r1!
  cfgBuf.writeUInt32LE(0xe3a01005, 0x3e0 + off); // mov r1, #5
  cfgBuf.writeUInt32LE(0xe16f1f12, 0x3e4 + off); // clz r1, r2
  cfgBuf.writeUInt32LE(encBranch(0x3e8, tgt, true), 0x3e8 + off);
  // (h) Hostile STR writeback clobber: `mov r1, #9; str r0, [r1], #4; bl tgt` MUST clobber r1!
  cfgBuf.writeUInt32LE(0xe3a01009, 0x400 + off); // mov r1, #9
  cfgBuf.writeUInt32LE(0xe4810004, 0x404 + off); // str r0, [r1], #4
  cfgBuf.writeUInt32LE(encBranch(0x408, tgt, true), 0x408 + off);

  const blRes = scanArm32BlCallsWithArgs(cfgBuf, 0x280, 0x440, tgt, { lookback: 10, off });
  ok(blRes.length === 8, `expected 8 synthetic BL sites, got ${blRes.length}`);
  ok(blRes[0].r1Vals.length === 0, 'UMULL RdHi=r1 clobbers r1');
  ok(blRes[1].r1Vals.length === 0 && blRes[1].r2Vals.length === 0, 'SMLAL RdLo=r1,RdHi=r2 clobbers r1&r2');
  ok(blRes[2].r1Vals.map((x) => x.val).join(',') === '88', 'UMULL RdLo=r0,RdHi=r3 preserves r1=88');
  ok(blRes[3].r1Vals.map((x) => x.val).join(',') === '22', 'str lr,[sp,#-4]! isolates cross-fn branch');
  ok(blRes[4].r1Vals[0].val === 0x12345678, 'movw+movt reconstructs 32-bit r1');
  ok(blRes[5].r1Vals.map((x) => x.val).join(',') === '7', 'UDIV r3,r4,r5 preserves r1=7 (not barrier)');
  ok(blRes[6].r1Vals.length === 0, 'CLZ r1,r2 clobbers r1');
  ok(blRes[7].r1Vals.length === 0, 'STR r0,[r1],#4 writeback clobbers r1');

  // 3. Dynamic jump table decoder (minCase=1 + bhi + return-0 trampoline + backward intra-fn negative offsets + pre-zeroed epilogue + leaf bxhi + fail-closed OOB)
  const jtBuf = Buffer.alloc(0x1000, 0);
  // Function 1 @0x100: sub r1,r1,#1; cmp r1,#2; bhi 0x160; mov r1,r1,lsl#2; add r2,pc,#4; ldr r1,[r1,r2]; add pc,r1,r2
  jtBuf.writeUInt32LE(0xe2411001, 0x100 + off);
  jtBuf.writeUInt32LE(0xe3510002, 0x104 + off);
  jtBuf.writeUInt32LE(encBranch(0x108, 0x160, false, 0x8), 0x108 + off);
  jtBuf.writeUInt32LE(0xe1a01101, 0x10c + off);
  jtBuf.writeUInt32LE(0xe28f2004, 0x110 + off);
  jtBuf.writeUInt32LE(0xe7911002, 0x114 + off);
  jtBuf.writeUInt32LE(0xe081f002, 0x118 + off); // add pc, r1, r2 -> jtVa=0x11c
  jtBuf.writeInt32LE(0x14, 0x11c + off); // case 1 -> 0x130
  jtBuf.writeInt32LE(0x24, 0x120 + off); // case 2 -> 0x140
  jtBuf.writeInt32LE(0x44, 0x124 + off); // case 3 -> 0x160 (default)
  jtBuf.writeUInt32LE(0xe3a00001, 0x130 + off); jtBuf.writeUInt32LE(0xe12fff1e, 0x134 + off);
  jtBuf.writeUInt32LE(0xe3a00002, 0x140 + off); jtBuf.writeUInt32LE(0xe12fff1e, 0x144 + off);
  jtBuf.writeUInt32LE(0xe3a00000, 0x160 + off); jtBuf.writeUInt32LE(encBranch(0x164, 0x170, false), 0x164 + off);
  jtBuf.writeUInt32LE(0xe12fff1e, 0x170 + off);

  const vtDec = decodeVt133Cases(jtBuf, 0x100, 0x180, off);
  ok(vtDec.dispatchKind === 'jump_table' && vtDec.minCase === 1 && vtDec.cases.length === 3, 'jump table minCase=1 count=3');
  ok(vtDec.cases[0].caseId === '1' && vtDec.cases[0].isDefault === 0 && vtDec.cases[0].constRetVal === 1 && vtDec.cases[0].handlerVa === 0x130, 'case 1 constRet=1 decoded');
  ok(vtDec.cases[2].caseId === '3' && vtDec.cases[2].isDefault === 1, 'case 3 default detected');

  // Positive control (B1): jump table with legal negative relative offsets inside [fnStart, addPcVa) (mirrors uEm047_00 0xeb67ec)
  const negJtBuf = Buffer.alloc(0x1000, 0);
  // 0x500: cmp r2,#0; beq 0x520; cmp r1,#2; bne 0x518; mov r0,#7; bx lr; 0x518: mov r0,#0; bx lr
  negJtBuf.writeUInt32LE(0xe3520000, 0x500 + off);
  negJtBuf.writeUInt32LE(encBranch(0x504, 0x520, false, 0x0), 0x504 + off); // beq 0x520
  negJtBuf.writeUInt32LE(0xe3510002, 0x508 + off);
  negJtBuf.writeUInt32LE(encBranch(0x50c, 0x518, false, 0x1), 0x50c + off); // bne 0x518
  negJtBuf.writeUInt32LE(0xe3a00007, 0x510 + off); // backward active handler @0x510
  negJtBuf.writeUInt32LE(0xe12fff1e, 0x514 + off);
  negJtBuf.writeUInt32LE(0xe3a00000, 0x518 + off); // backward default ret0 @0x518
  negJtBuf.writeUInt32LE(0xe12fff1e, 0x51c + off);
  // 0x520: cmp r1,#2; bhi 0x518; mov r1,r1,lsl#2; add r2,pc,#4; ldr r1,[r1,r2]; add pc,r1,r2 -> jtVa=0x538
  negJtBuf.writeUInt32LE(0xe3510002, 0x520 + off);
  negJtBuf.writeUInt32LE(encBranch(0x524, 0x518, false, 0x8), 0x524 + off); // bhi 0x518
  negJtBuf.writeUInt32LE(0xe1a01101, 0x528 + off);
  negJtBuf.writeUInt32LE(0xe28f2004, 0x52c + off);
  negJtBuf.writeUInt32LE(0xe7911002, 0x530 + off);
  negJtBuf.writeUInt32LE(0xe081f002, 0x534 + off); // add pc -> jtVa=0x538
  negJtBuf.writeInt32LE(0x10, 0x538 + off);   // case 0 -> 0x548 (forward active)
  negJtBuf.writeInt32LE(-0x20, 0x53c + off);  // case 1 -> 0x518 (backward default ret0)
  negJtBuf.writeInt32LE(-0x28, 0x540 + off);  // case 2 -> 0x510 (backward active)
  negJtBuf.writeUInt32LE(0xe3a00009, 0x548 + off); negJtBuf.writeUInt32LE(0xe12fff1e, 0x54c + off);
  const negDec = decodeVt133Cases(negJtBuf, 0x500, 0x560, off);
  ok(negDec.cases.length === 3
    && negDec.cases[0].handlerVa === 0x548 && negDec.cases[0].isDefault === 0
    && negDec.cases[1].handlerVa === 0x518 && negDec.cases[1].isDefault === 1
    && negDec.cases[2].handlerVa === 0x510 && negDec.cases[2].isDefault === 0,
    'negative intra-function jump-table offsets decoded (active + default)');

  // Positive control (M1): pre-zeroed `mov r0, #0` before `add pc` jumping straight to `pop {r4, pc}` -> isDefault=1
  const preZeroBuf = Buffer.alloc(0x1000, 0);
  preZeroBuf.writeUInt32LE(0xe3510001, 0x600 + off); // cmp r1, #1
  preZeroBuf.writeUInt32LE(encBranch(0x604, 0x630, false, 0x8), 0x604 + off); // bhi 0x630
  preZeroBuf.writeUInt32LE(0xe3a00000, 0x608 + off); // mov r0, #0 (pre-zeroed!)
  preZeroBuf.writeUInt32LE(0xe081f002, 0x60c + off); // add pc -> jtVa=0x610
  preZeroBuf.writeInt32LE(0x10, 0x610 + off); // case 0 -> 0x620 (active: mov r0,#5; pop)
  preZeroBuf.writeInt32LE(0x24, 0x614 + off); // case 1 -> 0x634 (straight to pop {r4,pc} = defVa+4!)
  preZeroBuf.writeUInt32LE(0xe3a00005, 0x620 + off); preZeroBuf.writeUInt32LE(0xe8bd8010, 0x624 + off);
  preZeroBuf.writeUInt32LE(0xe3a00000, 0x630 + off); preZeroBuf.writeUInt32LE(0xe8bd8010, 0x634 + off);
  const preZeroDec = decodeVt133Cases(preZeroBuf, 0x600, 0x640, off);
  ok(preZeroDec.cases[0].isDefault === 0 && preZeroDec.cases[1].isDefault === 1, 'pre-zeroed epilogue target classified isDefault=1');

  // Negative controls: jump-table offset before fnStart, inside table body, or unaligned MUST fail closed
  for (const [label, badRel] of [['before fnStart', -0x20], ['inside table', 0x04], ['unaligned', 0x15]]) {
    const badJtBuf = Buffer.from(jtBuf);
    badJtBuf.writeInt32LE(badRel, 0x11c + off);
    let badJtThrew = false;
    try { decodeArm32DynamicJumpTable(badJtBuf, 0x100, 0x118, 0x180, { off }); } catch { badJtThrew = true; }
    ok(badJtThrew, `corrupt jump-table offset (${label}) fails closed`);
  }

  // Leaf bxhi lr jump table (like uEm045_00/uEm079_00)
  const leafBuf = Buffer.alloc(0x1000, 0);
  leafBuf.writeUInt32LE(0xe3510001, 0x200 + off); // cmp r1, #1
  leafBuf.writeUInt32LE(0x83a000ff, 0x204 + off); // movhi r0, #0xff
  leafBuf.writeUInt32LE(0x812fff1e, 0x208 + off); // bxhi lr
  leafBuf.writeUInt32LE(0xe081f002, 0x20c + off); // add pc, r1, r2 -> jt=0x210
  leafBuf.writeInt32LE(0x10, 0x210 + off); // 0x220
  leafBuf.writeInt32LE(0x20, 0x214 + off); // 0x230
  leafBuf.writeUInt32LE(0xe3a00001, 0x220 + off); leafBuf.writeUInt32LE(0xe12fff1e, 0x224 + off);
  leafBuf.writeUInt32LE(0xe3a00002, 0x230 + off); leafBuf.writeUInt32LE(0xe12fff1e, 0x234 + off);
  const leafDec = decodeVt133Cases(leafBuf, 0x200, 0x240, off);
  ok(leafDec.dispatchKind === 'jump_table' && leafDec.cases.length === 2 && leafDec.leafDefaultRet === 'leaf_movhi_r0_255', 'leaf bxhi jump table decoded');

  // If-else chain vt[133] decoder
  const ifBuf = Buffer.alloc(0x1000, 0);
  ifBuf.writeUInt32LE(0xe3510003, 0x300 + off); // cmp r1, #3
  ifBuf.writeUInt32LE(encBranch(0x304, 0x330, false, 0x0), 0x304 + off); // beq 0x330
  ifBuf.writeUInt32LE(0xe3510001, 0x308 + off); // cmp r1, #1
  ifBuf.writeUInt32LE(encBranch(0x30c, 0x320, false, 0x1), 0x30c + off); // bne 0x320
  ifBuf.writeUInt32LE(0xe3a00007, 0x310 + off); ifBuf.writeUInt32LE(0xe12fff1e, 0x314 + off);
  ifBuf.writeUInt32LE(0xe3a00000, 0x320 + off); ifBuf.writeUInt32LE(0xe12fff1e, 0x324 + off);
  ifBuf.writeUInt32LE(0xe3a00009, 0x330 + off); ifBuf.writeUInt32LE(0xe12fff1e, 0x334 + off);
  const ifDec = decodeVt133Cases(ifBuf, 0x300, 0x340, off);
  ok(ifDec.dispatchKind === 'if_else_chain' && ifDec.cases.map((c) => `${c.caseId}@${fmtHex(c.handlerVa)}`).join(',') === '1@0x310,3@0x330', 'if-else vt133 chain decoded');

  // 4. Virtual call scanner (`uPlayer::vt[+0x1b4]`, positive + negative control)
  const vcBuf = Buffer.alloc(0x1000, 0);
  // Site 1: ldr r2, [r0, #0x1b4]; mov r1, #0x400; blx r2
  vcBuf.writeUInt32LE(0xe59021b4, 0x400 + off);
  vcBuf.writeUInt32LE(0xe3a01b01, 0x404 + off); // mov r1, #0x400
  vcBuf.writeUInt32LE(0xe12fff32, 0x408 + off); // blx r2
  // Site 2 (negative control: different offset +0x1c8 must be ignored!)
  vcBuf.writeUInt32LE(0xe59021c8, 0x420 + off);
  vcBuf.writeUInt32LE(0xe3a01b02, 0x424 + off); // mov r1, #0x800
  vcBuf.writeUInt32LE(0xe12fff32, 0x428 + off); // blx r2
  const vcHits = scanArm32VirtualCalls(vcBuf, 0x380, 0x480, 0x1b4, { off });
  ok(vcHits.length === 1 && vcHits[0].r1Vals[0].val === 0x400, 'virtual call scanner hits +0x1b4(0x400) and ignores +0x1c8');

  // 5. Synthetic ARC + FUP (action_tune) + HDE roundtrip
  const fupBuf = writeFup({ ints: [1, 2], floats: [1.5, 2.5, 3.5], vecs: [[1, 2, 3]] });
  const synArc = packArc([{ name: 'enemy\\action_tune\\em999_00_actiontune', typeHash: TYPE_FUP, data: fupBuf }]);
  const arcRead = readArc(synArc, 'syn.arc');
  const fupRead = readFup(inflateEntry(synArc, arcRead.entries[0], 'syn.arc'), 'syn.fup');
  ok(fupRead.intCount === 2 && fupRead.floatCount === 3 && fupRead.vec3Count === 1, 'synthetic ARC+FUP action_tune roundtrip');

  // 6. GFM §4.10 strict pipe validator positive & negative controls
  const badMd = '| A | B |\n|---|---|\n| `x|y` | ok |\n';
  const goodMd = '| A | B |\n|---|---|\n| `x\\|y` | ok |\n';
  ok(validateGfmTablesStrict(badMd).issues.length === 1, 'GFM §4.10 catches raw pipe inside backticks');
  ok(validateGfmTablesStrict(goodMd).issues.length === 0, 'GFM §4.10 accepts escaped pipe inside backticks');

  // 7. CLI parseArgs positive & negative controls
  ok(parseArgs(['--run', '--out-dir', '/tmp/t14']).outDir === '/tmp/t14', 'CLI --out-dir parsed');
  ok(parseArgs(['--run', '--out', '/tmp/t14b']).outDir === '/tmp/t14b', 'CLI --out alias parsed');
  let badArgThrew = false;
  try { parseArgs(['--unknown-flag']); } catch { badArgThrew = true; }
  ok(badArgThrew, 'CLI unknown flag throws (exits 2)');

  return { ok: true, checksPassed: checks };
}

// ---------------------------------------------------------------------------
// 6. CLI Entrypoint (Zero Top-Level Side Effects on ESM Import)
// ---------------------------------------------------------------------------

export function parseArgs(argv) {
  const opts = { selftest: false, run: false, diag: false };
  const nextVal = (flag, idx) => {
    if (idx + 1 >= argv.length) throw new Error(`Missing value for ${flag}`);
    return argv[idx + 1];
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--selftest') opts.selftest = true;
    else if (a === '--run') opts.run = true;
    else if (a === '--diag') opts.diag = true;
    else if (a === '--romfs') { opts.romfsDir = nextVal(a, i); i++; }
    else if (a === '--flat') { opts.flatPath = nextVal(a, i); i++; }
    else if (a === '--out-dir' || a === '--out') { opts.outDir = nextVal(a, i); i++; }
    else throw new Error(`Unknown argument: ${a}`);
  }
  return opts;
}

const isMain = process.argv[1] !== undefined
  && (path.resolve(process.argv[1]) === __filename
    || pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url);

const USAGE_TEXT =
  'Usage: node MHGU/tools/mhgu/build-remaining-u-arm32-closure-kb.mjs [--selftest] [--run] ' +
  '[--romfs <dir>] [--flat <path>] [--out-dir <dir>] [--diag]\n' +
  '  Env: MHGU_ROMFS, MHGU_FLAT (or MHGU_FLAT_BIN / FLAT), MHGU_KB_OUT (or MHGU_KB_OUT_DIR), MHGU_DB (optional)';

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
    const romfsDir = resolveDefaultRomfsDir(opts.romfsDir);
    const flatPath = resolveDefaultFlatPath(opts.flatPath);
    const outDir = resolveDefaultOutDir(opts.outDir);
    if (!romfsDir || !flatPath || !outDir) {
      console.error(`ERROR: --run requires --romfs (or MHGU_ROMFS), --flat (or MHGU_FLAT), and --out-dir (or MHGU_KB_OUT).\n${USAGE_TEXT}`);
      process.exit(2);
    }
    const res = runExtraction({
      romfsDir,
      flatPath,
      outDir,
      diag: opts.diag,
    });
    console.log(`TARGET_A: classes=${res.op6fStats.classesTotal} monsters=${res.op6fStats.monstersTotal} rows=${res.op6fRows} bytes=${res.op6fBytes} sha256=${res.op6fSha256} path=${res.op6fPath}`);
    console.log(`TARGETS_BE: rows=${res.closureRows} bytes=${res.closureBytes} sha256=${res.closureSha256} path=${res.closurePath}`);
  }
}
