#!/usr/bin/env node
// SPDX-License-Identifier: MIT
/**
 * build-monster-combat-kb.mjs
 *
 * Clean-room MHGU binary combat ground-truth knowledge-base extractor (MIT, zero embedded game data).
 * Extracts directly from the user's local MHGU ROMFS large-monster `emNNN_VV.arc` containers
 * (and optional `main.140.flat.bin` ARM32 mirror for motion-to-HDE hit-window linking):
 *   1. gu-hitsize-cond-all.tsv        — All `HTS\0` (0x5653c1b0, body + shell*) hitbox shapes, cond_mask & max_reach_cm
 *   2. gu-attack-and-shell-all.tsv    — All `HDE\0` (0x70bb64ba, 32 B melee) & `HDS\0` (0x4eb68cee, 56 B shell) rows
 *   3. gu-lmt-events-summary-all.tsv  — All `LMT\0` (0x76820d81) motions joined with `readMotionEvents` 4-slot events,
 *                                       companion `MSS\0` (0x10ebe843, SE frame groups), `PSL\0` (0x254309c9, EFX pulses),
 *                                       and ARM32 motion->HDE hit-window links
 *
 * Usage:
 *   node MHGU/tools/mhgu/build-monster-combat-kb.mjs --selftest
 *   node MHGU/tools/mhgu/build-monster-combat-kb.mjs --run [--arc-dir <dir>] [--out <dir>] [--flat <path>] [--kb-dir <dir>]
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { readArc, inflateEntry, packArc } from './arc.mjs';
import { readLmt, readMotionEvents, EVENT_SLOT_OFFSETS } from './lmt.mjs';
import { readHts, writeHts, readPsl, TYPE_HTS, TYPE_PSL } from './player-combat.mjs';
import { parseMss, TYPE_MSS, MSS_MAGIC, MSS_VERSION, MSS_DIR_START } from './gui-mss.mjs';

export const TYPE_HDE = 0x70bb64ba;
export const TYPE_HDS = 0x4eb68cee;
export const TYPE_LMT = 0x76820d81;
export { TYPE_HTS, TYPE_PSL, TYPE_MSS };

export const HDE_MAGIC = 'HDE\0';
export const HDE_VERSION = 0x20160121;
export const HDE_HEADER_SIZE = 0x10;
export const HDE_RECORD_SIZE = 0x20;

export const HDS_MAGIC = 'HDS\0';
export const HDS_VERSION = 0x20160209;
export const HDS_HEADER_SIZE = 0x10;
export const HDS_RECORD_SIZE = 0x38;

const FLAT_VA_BIAS = 0x100;
const TEXT_END_VA = 0x13f1dec;
const MOT_REQUEST_FNS = new Set([0xaff40, 0xafda4, 0xaff48, 0xaffac]);
const ARM_HIT_FNS = new Set([0x7dc2c, 0x7df94]);

function resolveEnemyArcDirFromEnv(explicit = null) {
  if (explicit) return String(explicit).replace(/[\\/]+$/, '');
  if (process.env.MHGU_ARC_DIR) return String(process.env.MHGU_ARC_DIR).replace(/[\\/]+$/, '');
  if (!process.env.MHGU_ROMFS) return null;
  const trimmed = String(process.env.MHGU_ROMFS).replace(/[\\/]+$/, '');
  for (const cand of [
    path.join(trimmed, 'romfs', 'nativeNX', 'arc', 'enemy'),
    path.join(trimmed, 'nativeNX', 'arc', 'enemy'),
    path.join(trimmed, 'arc', 'enemy'),
  ]) {
    if (fs.existsSync(cand)) return cand;
  }
  return trimmed;
}

const hex32 = (v) => '0x' + (v >>> 0).toString(16).padStart(8, '0');
const hex16 = (v) => '0x' + ((v >>> 0) & 0xffff).toString(16).padStart(4, '0');
const sha256Hex = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

function normPath(p) {
  return String(p || '').replace(/\\/g, '/');
}

function tsvEscape(val) {
  return String(val ?? '').replace(/[\t\r\n]+/g, ' ');
}

export function formatTsv(headers, rows) {
  const lines = [headers.map(tsvEscape).join('\t')];
  for (const r of rows) {
    lines.push(headers.map((h) => tsvEscape(r[h])).join('\t'));
  }
  return lines.join('\n') + '\n';
}

// ---------------------------------------------------------------------------
// 1. HTS cond_mask & reach decoding (`0x5653c1b0`)
// ---------------------------------------------------------------------------

/**
 * Decode an MHGU `HTS\0` item `condFlags` (u32 @ +0x08) into human-readable tags.
 * Low 16 bits mirror `[em+0x1428]+948` part-break/sever disable mask (`0x1` tail_sever,
 * `0x2` break2/slot1 PartsLoss, `0x1000/0x2000/0x4000` part breaks, `0x8000` break1).
 * High 16 bits carry shell container defaults (`0x08480000`) which are NOT part-break masks.
 */
export function decodeCondMask(condMask) {
  const raw = condMask >>> 0;
  if (raw === 0) return { desc: 'always', isPartBreakCoupled: false, lowMask: 0, highMask: 0 };
  const low = raw & 0xffff;
  const high = (raw >>> 16) & 0xffff;
  const parts = [];

  if (low & 0x0001) parts.push('tail_sever(0x1)');
  if (low & 0x0002) parts.push('break2(0x2)');
  if (low & 0x0004) parts.push('break_bit2(0x4)');
  if (low & 0x0008) parts.push('break_bit3(0x8)');
  if (low & 0x1000) parts.push('part_break_1000(0x1000)');
  if (low & 0x2000) parts.push('part_break_2000(0x2000)');
  if (low & 0x4000) parts.push('part_break_4000(0x4000)');
  if (low & 0x8000) parts.push('break1(0x8000)');
  const lowRem = low & ~0xf00f;
  if (lowRem) parts.push(`low_other(0x${lowRem.toString(16)})`);

  if (high === 0x0848) {
    parts.push('shell_default(0x8480000)');
  } else if (high !== 0) {
    parts.push(`high_flags(0x${(high << 16 >>> 0).toString(16)})`);
  }

  return {
    desc: parts.join('|') || 'always',
    isPartBreakCoupled: low !== 0,
    lowMask: low,
    highMask: high,
  };
}

/**
 * Local-frame reach bound (cm) from bone origin to the farthest surface point of an HTS shape.
 * Type 0 (sphere) uses `|p0| + radius`; capsules / multi-endpoint shapes (1/2/4/6) use `max(|p0|, |p1|) + radius`.
 */
export function computeMaxReachCm(item) {
  const r = Number.isFinite(item.radius) ? item.radius : 0;
  const p0 = item.p0 || [0, 0, 0];
  const p1 = item.p1 || [0, 0, 0];
  const d0 = Math.hypot(p0[0], p0[1], p0[2]);
  if (item.shapeType === 0) return d0 + r;
  const d1 = Math.hypot(p1[0], p1[1], p1[2]);
  return Math.max(d0, d1) + r;
}

export function fmtVec3(v) {
  return `${Number(v[0]).toFixed(1)},${Number(v[1]).toFixed(1)},${Number(v[2]).toFixed(1)}`;
}

// ---------------------------------------------------------------------------
// 2. Enemy HDE (0x70bb64ba, 32 B) & Shell HDS (0x4eb68cee, 56 B) parser
// ---------------------------------------------------------------------------

/**
 * Decode element bits from `+0x0C` u16 `attr` per ARM32 `0x1765a0..0x176628`.
 */
export function decodeElementBits(attr) {
  const a = attr & 0xffff;
  const elems = [];
  if (a & 0x0004) elems.push('fire');
  if (a & 0x0010) elems.push('water');
  if (a & 0x0040) elems.push('thunder');
  if (a & 0x0080) elems.push('ice');
  if (a & 0x0020) elems.push('dragon');
  if (a & 0x0008) elems.push('blast_attr');
  return elems.length ? elems.join('+') : 'none';
}

const U10_BIT_LABELS = [
  [0x00000001, 'sleep'],              // ARM32 0x1767dc -> [pl+0x3228] [C]
  [0x00000002, 'poison'],             // ARM32 0x1767e8 -> [pl+0x321e] [C]
  [0x00000004, 'paralysis'],          // ARM32 0x17680c -> [pl+0x3224] [C]
  [0x00000010, 'fireblight'],         // u10 blight mask 0x173b18 [B]
  [0x00000020, 'waterblight'],        // u10 blight mask 0x173b18 [B]
  [0x00000040, 'thunderblight'],      // u10 blight mask 0x173b18 [B]
  [0x00000080, 'iceblight'],          // u10 blight mask 0x173b18 [B]
  [0x00000100, 'u10_0x100'],          // stamina/acid candidate
  [0x00000200, 'mud_snowman'],        // u10 blight mask 0x173b18 [B]
  [0x00000400, 'soiled'],             // ARM32 0x17683c -> [pl+0x3230] [C]
  [0x00000800, 'defense_down'],       // ARM32 0x176824 -> [pl+0x3234] [C]
  [0x00001000, 'u10_0x1000'],
  [0x00004000, 'u10_0x4000'],         // ARM32 0x176818 -> [pl+0x322a] [C]
  [0x00008000, 'u10_0x8000'],         // ARM32 0x176884 -> [pl+0x3242] [C]
  [0x00010000, 'noxious_poison'],     // ARM32 0x1767f4 -> [pl+0x3220] [C]
  [0x00020000, 'blastblight'],        // ARM32 0x176848 -> [pl+0x3232] [C]
  [0x00400000, 'defense_down_large'], // ARM32 0x176830 -> [pl+0x3236] [C]
  [0x08000000, 'frenzy'],             // ARM32 0x176940 -> [pl+0x3246] [C]
  [0x40000000, 'ko_stun'],            // KO/stun buildup flag
];

const U14_BIT_LABELS = [
  [0x00000001, 'u14_0x1'],
  [0x00000002, 'bleed'],              // ARM32 0x176860 -> [pl+0x324c] [C]
  [0x00000004, 'confusion'],          // ARM32 0x176854 -> [pl+0x3248] [C]
  [0x00000008, 'deadly_poison'],      // ARM32 0x176800 -> [pl+0x3222] [C]
  [0x00000010, 'mucus'],              // ARM32 0x176878 -> [pl+0x324e] [C]
  [0x00000020, 'bubble_minor'],       // ARM32 0x1768a0 -> [pl+0x3250] [C]
  [0x00000040, 'bubble_major'],       // ARM32 0x176890 -> [pl+0x3252] [C]
  [0x00000080, 'bubble_special'],     // ARM32 0x176898 -> [pl+0x3254] [C]
  [0x00000100, 'web_bind'],           // ARM32 0x17686c -> [pl+0x324a] [C]
];

/**
 * Decode `+0x10` (u32 u10) and `+0x14` (u32 u14) ailment flag words + `+0x18` (u8 value).
 */
export function decodeAilmentFlags(u10, u14, ailVal = 0) {
  const a10 = u10 >>> 0;
  const a14 = u14 >>> 0;
  const tags = [];
  let known10 = 0;
  for (const [bit, name] of U10_BIT_LABELS) {
    known10 = (known10 | bit) >>> 0;
    if ((a10 & bit) !== 0) tags.push(`${name}(u10:0x${(bit >>> 0).toString(16)})`);
  }
  const rem10 = (a10 & (~known10 >>> 0)) >>> 0;
  if (rem10) tags.push(`u10_other(0x${rem10.toString(16)})`);

  let known14 = 0;
  for (const [bit, name] of U14_BIT_LABELS) {
    known14 = (known14 | bit) >>> 0;
    if ((a14 & bit) !== 0) tags.push(`${name}(u14:0x${(bit >>> 0).toString(16)})`);
  }
  const rem14 = (a14 & (~known14 >>> 0)) >>> 0;
  if (rem14) tags.push(`u14_other(0x${rem14.toString(16)})`);

  if (tags.length === 0) return 'none';
  return ailVal > 0 ? `${tags.join('|')}[val=${ailVal}]` : tags.join('|');
}

/**
 * Strictly parse an MHGU enemy `HDE\0` (0x70bb64ba, 32 B/row) or shell `HDS\0` (0x4eb68cee, 56 B/row) buffer.
 */
export function parseEnemyHitTable(input, kind, label = '<hitTable>') {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (kind !== 'melee' && kind !== 'shell') {
    throw new Error(`${label}: unknown hit table kind ${JSON.stringify(kind)}`);
  }
  const wantMagic = kind === 'melee' ? HDE_MAGIC : HDS_MAGIC;
  const wantVer = kind === 'melee' ? HDE_VERSION : HDS_VERSION;
  const headerSize = kind === 'melee' ? HDE_HEADER_SIZE : HDS_HEADER_SIZE;
  const stride = kind === 'melee' ? HDE_RECORD_SIZE : HDS_RECORD_SIZE;

  if (buf.length < headerSize) {
    throw new Error(`${label}: buffer too small (${buf.length} B) for ${kind} header`);
  }
  const magic = buf.toString('latin1', 0, 4);
  if (magic !== wantMagic) {
    throw new Error(`${label}: bad magic ${JSON.stringify(magic)} (expected ${JSON.stringify(wantMagic)})`);
  }
  const version = buf.readUInt32LE(4);
  if (version !== wantVer) {
    throw new Error(`${label}: unsupported version ${hex32(version)} (expected ${hex32(wantVer)})`);
  }
  const count = buf.readUInt32LE(8);
  const reserved = buf.readUInt32LE(12);
  if (reserved !== 0) {
    throw new Error(`${label}: non-zero header +0x0C reserved value ${hex32(reserved)}`);
  }
  const expectedLen = headerSize + count * stride;
  if (buf.length !== expectedLen) {
    throw new Error(`${label}: length ${buf.length} B != ${headerSize} + ${count}*${stride} = ${expectedLen} B`);
  }

  const records = [];
  for (let i = 0; i < count; i++) {
    const o = headerSize + i * stride;
    const start = buf.readInt16LE(o + 0x00);
    const dur = buf.readUInt16LE(o + 0x02);
    const damage = buf.readUInt16LE(o + 0x04);
    const reaction = buf.readUInt16LE(o + 0x06);
    const flags08 = buf.readUInt16LE(o + 0x08);
    const kb0a = buf.readUInt16LE(o + 0x0a);
    const attr = buf.readUInt16LE(o + 0x0c);
    const u0e = buf.readUInt16LE(o + 0x0e);
    const u10 = buf.readUInt32LE(o + 0x10);
    const u14 = buf.readUInt32LE(o + 0x14);
    const ailVal = buf.readUInt8(o + 0x18);
    const htsGroup = buf.readUInt8(o + 0x19);
    const u1a = buf.readUInt16LE(o + 0x1a);
    const kindByte = buf.readUInt8(o + 0x1c);
    const u1d = buf.readUInt8(o + 0x1d);
    const u1e = buf.readUInt16LE(o + 0x1e);

    const rowKind = start === -1 ? 'separator' : (kindByte === 0xfe ? 'nullkind' : 'attack');
    const rec = {
      rowIdx: i,
      rowKind,
      start,
      dur,
      end: start === -1 ? -1 : start + dur,
      damage,
      reaction,
      flags08,
      kb0a,
      attr,
      attrHex: hex16(attr),
      u0e,
      u10,
      u14,
      ailVal,
      element: decodeElementBits(attr),
      ailmentFlags: decodeAilmentFlags(u10, u14, ailVal),
      htsGroup,
      u1a,
      kindByte,
      u1d,
      u1e,
      shellExtra: null,
    };

    if (kind === 'shell') {
      rec.shellExtra = {
        sh20: buf.readUInt16LE(o + 0x20),
        sh22: buf.readUInt16LE(o + 0x22),
        sh24: buf.readUInt32LE(o + 0x24),
        sh28: buf.readFloatLE(o + 0x28),
        sh2c: buf.readUInt32LE(o + 0x2c),
        sh30: buf.readUInt32LE(o + 0x30),
        sh34: buf.readUInt32LE(o + 0x34),
      };
    }
    records.push(rec);
  }
  return { kind, magic, version, count, stride, records };
}

export function formatAttackExtraFields(rec) {
  const parts = [
    `row_kind=${rec.rowKind}`,
    rec.rowKind === 'separator' ? 'win=SEPARATOR' : `win=${rec.start}..${rec.end}(dur=${rec.dur})`,
    `u08=0x${rec.flags08.toString(16)}`,
    `kb0a=${rec.kb0a}`,
    `u0e=0x${rec.u0e.toString(16)}`,
    `u10=${hex32(rec.u10)}`,
    `u14=${hex32(rec.u14)}`,
    `ailVal=${rec.ailVal}`,
    `u1a=${rec.u1a}`,
    `kindB=0x${rec.kindByte.toString(16)}`,
    `u1d=${rec.u1d}`,
    `u1e=${rec.u1e}`,
  ];
  if (rec.shellExtra) {
    const s = rec.shellExtra;
    parts.push(
      `sh20=${s.sh20}`,
      `sh22=${s.sh22}`,
      `sh24=0x${s.sh24.toString(16)}`,
      `sh28=${Number.isFinite(s.sh28) ? Number(s.sh28.toFixed(3)) : 'NaN'}`,
      `sh2c=0x${s.sh2c.toString(16)}`,
      `sh30=0x${s.sh30.toString(16)}`,
      `sh34=0x${s.sh34.toString(16)}`,
    );
  }
  return parts.join(';');
}

// ---------------------------------------------------------------------------
// 3. ARM32 Motion-to-HDE Attack-Row Linker (optional flat.bin augmentation)
// ---------------------------------------------------------------------------

/**
 * Scan one monster class's ARM32 code span `[startVa, endVa)` in `main.140.flat.bin`
 * to link motion requests (`bl 0xaff40/0xafda4/0xaff48/0xaffac`, r1 = bank*256+idx)
 * with HDE attack-row arm calls (`bl 0x7dc2c/0x7df94`, r2 = rowId).
 * Collects both unconditional and conditional `mov/movw` values into `r2` (e.g. tail-intact
 * vs tail-broken twin rows) so dual-tier rows are preserved.
 */
export function scanArm32MotionHitLinks(flatBuf, startVa, endVa) {
  const maxVa = Math.min(endVa, flatBuf.length - FLAT_VA_BIAS - 4);
  const rd = (va) => flatBuf.readUInt32LE(va + FLAT_VA_BIAS);

  // Split class body into functions at `push {..., lr}` (`0xe92d4xxx`)
  const fnStarts = [startVa];
  for (let va = startVa + 4; va < maxVa; va += 4) {
    if ((rd(va) & 0xfffff000) === 0xe92d4000) fnStarts.push(va);
  }
  fnStarts.push(maxVa);

  function decodeImmAssign(pw, targetReg) {
    if ((pw >>> 28) === 0xf) return null;
    const rdReg = (pw >>> 12) & 0xf;
    if (rdReg !== targetReg) return null;
    const op27_20 = (pw >>> 20) & 0xff;
    const isUncond = (pw >>> 28) === 0xe;
    if (op27_20 === 0x3a || op27_20 === 0x3b) {
      const rot = ((pw >>> 8) & 0xf) * 2;
      const imm8 = pw & 0xff;
      return { val: ((imm8 >>> rot) | (imm8 << (32 - rot))) >>> 0, isUncond };
    }
    if (op27_20 === 0x30) {
      return { val: (((pw >>> 4) & 0xf000) | (pw & 0xfff)) >>> 0, isUncond };
    }
    return null;
  }

  function resolveRegValues(callVa, regNum, fnStart, maxBack = 28) {
    const found = [];
    let aliasReg = regNum;
    for (let b = 1; b <= maxBack; b++) {
      const pva = callVa - b * 4;
      if (pva < fnStart) break;
      const pw = rd(pva);
      if ((pw >>> 28) === 0xf) continue;
      // Stop on previous BL/BLX when searching for caller-saved r0..r3
      if (aliasReg <= 3 && ((pw >>> 24) & 0xf) === 0xb) break;

      const imm = decodeImmAssign(pw, aliasReg);
      if (imm !== null) {
        if (!found.includes(imm.val)) found.push(imm.val);
        if (imm.isUncond) break;
        continue;
      }
      // Follow a single unconditional register move `mov rD, rM` (0x1a / 0x1b, no shift)
      const op27_20 = (pw >>> 20) & 0xff;
      const rdReg = (pw >>> 12) & 0xf;
      if (rdReg === aliasReg && (pw >>> 28) === 0xe) {
        if ((op27_20 === 0x1a || op27_20 === 0x1b) && ((pw >>> 4) & 0xff) === 0) {
          aliasReg = pw & 0xf;
          continue;
        }
        // Any other unconditional write to aliasReg stops tracing
        break;
      }
    }
    return found;
  }

  const motToRows = new Map();
  let motCalls = 0;
  let armCalls = 0;
  let linkedArmCalls = 0;

  for (let fi = 0; fi < fnStarts.length - 1; fi++) {
    const fStart = fnStarts[fi];
    const fEnd = fnStarts[fi + 1];
    let lastMots = [];
    for (let va = fStart; va < fEnd; va += 4) {
      const w = rd(va);
      if ((w >>> 28) === 0xf || ((w >>> 24) & 0xe) !== 0xa) continue;
      let off = (w & 0x00ffffff) << 2;
      if (off & 0x02000000) off -= 0x04000000;
      const tgt = (va + 8 + off) >>> 0;
      if (MOT_REQUEST_FNS.has(tgt)) {
        const vals = resolveRegValues(va, 1, fStart, 20).filter((v) => v < 65536);
        if (vals.length > 0) {
          lastMots = vals;
          motCalls++;
        }
      } else if (ARM_HIT_FNS.has(tgt)) {
        armCalls++;
        const rows = resolveRegValues(va, 2, fStart, 28).filter((v) => v < 4096);
        if (rows.length > 0 && lastMots.length > 0) {
          linkedArmCalls++;
          for (const m of lastMots) {
            if (!motToRows.has(m)) motToRows.set(m, new Set());
            const s = motToRows.get(m);
            for (const r of rows) s.add(r);
          }
        }
      }
    }
  }
  return { motToRows, motCalls, armCalls, linkedArmCalls };
}

/**
 * Parse LMT filename `emNNN_VV_<bank>` -> integer bank number (or null for `*_option` / non-bank LMTs).
 */
export function parseLmtBank(lmtLeaf) {
  const m = /^ems?\d{3}_\d{2}_(\d+)$/i.exec(lmtLeaf);
  return m ? Number(m[1]) : null;
}

/**
 * Summarize one LMT motion slot combining:
 *  - LMT `readMotionEvents` 4-slot bitmask tracks (`+0x40/+0x88/+0xd0/+0x118`)
 *  - Companion `MSS` (`bank * 1000 + mot_idx`) SE frame groups
 *  - Companion `PSL` (same `lmt_name` + `mot_idx`) EFX pulse timeline
 *  - Linked HDE attack rows (`baseHde` for `rowId < 1000`, `variantHde` for `rowId >= 1000`)
 */
export function summarizeMotionEvents({
  em,
  lmtName,
  bank,
  motion,
  mssSeq,
  pslSlot,
  linkedRowIds,
  baseHde,
  variantHde,
}) {
  const motId = motion.index;
  const globalMotId = bank !== null ? bank * 256 + motId : -1;

  // 1) Collect distinct active HDE hit windows
  const winMap = new Map();
  const usedRows = [];
  if (linkedRowIds && linkedRowIds.length > 0) {
    for (const rid of [...linkedRowIds].sort((a, b) => a - b)) {
      let rec = null;
      if (rid < 1000) {
        if (baseHde && rid < baseHde.records.length) rec = baseHde.records[rid];
      } else {
        const vi = rid - 1000;
        if (variantHde && vi < variantHde.records.length) rec = variantHde.records[vi];
      }
      if (!rec || rec.rowKind !== 'attack' || rec.dur === 0) continue;
      usedRows.push(rid);
      const key = `${rec.start}..${rec.end}`;
      if (!winMap.has(key)) {
        winMap.set(key, { start: rec.start, end: rec.end, dmgMax: rec.damage, rows: [rid] });
      } else {
        const w = winMap.get(key);
        if (rec.damage > w.dmgMax) w.dmgMax = rec.damage;
        w.rows.push(rid);
      }
    }
  }
  const windows = [...winMap.values()].sort((a, b) => a.start - b.start || a.end - b.end);
  const hitWindowStr = windows.length ? windows.map((w) => `${w.start}..${w.end}`).join(';') : 'none';

  // 2) LMT readMotionEvents 4-slot summary
  let cancelFrameMin = 'none';
  let lmtEv2Count = 0;
  const lmtSlotSummary = [];
  if (motion.eventSlots) {
    for (const sl of motion.eventSlots) {
      const nz = sl.entries.filter((e) => e.mask !== 0);
      if (nz.length > 0) {
        lmtSlotSummary.push(`s${sl.slot}:${nz.length}(${nz[0].startFrame}..${nz[nz.length - 1].endFrame})`);
        if (sl.slot === 0 && cancelFrameMin === 'none') {
          cancelFrameMin = String(nz[0].startFrame);
        }
        if (sl.slot === 2) lmtEv2Count += nz.length;
      }
    }
  }

  // 3) SE events from companion MSS (`bank * 1000 + mot_idx`)
  const seEventCount = mssSeq ? mssSeq.frameGroups.length : 0;

  // 4) EFX events from companion PSL (ARM32 0x31d530: skip if flags&2, expand per-channel 0->1 spans masked by channelFlags) + LMT slot 2
  let pslActiveSpans = 0;
  if (pslSlot && !pslSlot.skipTimelineFlag2 && pslSlot.sub && pslSlot.sub.timeline) {
    const chMask = pslSlot.sub.channelFlags >>> 0;
    if (chMask !== 0) {
      for (let ch = 0; ch < 32; ch++) {
        if (((chMask >>> ch) & 1) === 0) continue;
        const bit = (1 << ch) >>> 0;
        let open = false;
        for (const e of pslSlot.sub.timeline) {
          const on = ((e.mask >>> 0) & bit) !== 0;
          if (on && !open) { pslActiveSpans++; open = true; }
          else if (!on && open) { open = false; }
        }
      }
    }
  }
  const efxEventCount = pslActiveSpans + lmtEv2Count;

  return {
    em,
    lmt_name: lmtName,
    mot_id: motId,
    frames: motion.frameCount,
    hit_window_count: windows.length,
    hit_windows: hitWindowStr,
    multi_hit_flag: windows.length >= 2 ? 1 : 0,
    se_event_count: seEventCount,
    efx_event_count: efxEventCount,
    cancel_frame_min: cancelFrameMin,
    global_mot_id: globalMotId >= 0 ? globalMotId : 'option',
    hit_rows: usedRows.length ? usedRows.join(',') : 'none',
    lmt_ev_summary: lmtSlotSummary.length ? lmtSlotSummary.join(';') : 'sentinel_only',
  };
}

// ---------------------------------------------------------------------------
// 4. Full 94-monster ROMFS extraction runner
// ---------------------------------------------------------------------------

function readTsvFile(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return [];
  const lines = fs.readFileSync(filePath, 'utf8').trim().split(/\r?\n/);
  if (lines.length < 2) return [];
  const hdr = lines[0].split('\t');
  return lines.slice(1).map((line) => {
    const cols = line.split('\t');
    const obj = {};
    for (let i = 0; i < hdr.length; i++) obj[hdr[i]] = cols[i] ?? '';
    return obj;
  });
}

function loadClassHitLinks(flatPath, kbDir) {
  const emToClass = new Map();
  const classHitCache = new Map();
  if (!flatPath || !fs.existsSync(flatPath) || !kbDir) {
    return { emToClass, classHitCache, flatUsed: false };
  }
  const sharedRows = readTsvFile(path.join(kbDir, 'gu-em-shared-class.tsv'));
  const l1Rows = readTsvFile(path.join(kbDir, 'gu-l1-class-names.tsv'));
  if (sharedRows.length === 0 || l1Rows.length === 0) {
    return { emToClass, classHitCache, flatUsed: false };
  }
  for (const r of sharedRows) {
    if (r.em && r.class_reached) emToClass.set(r.em.toLowerCase(), r.class_reached);
  }
  const ctors = l1Rows
    .map((r) => ({ cls: r.class_name, ctor: parseInt(r.ctor, 16) }))
    .filter((x) => x.cls && Number.isFinite(x.ctor))
    .sort((a, b) => a.ctor - b.ctor);

  const flatBuf = fs.readFileSync(flatPath);
  for (let i = 0; i < ctors.length; i++) {
    const cur = ctors[i];
    if (!/^uEm\d{3}_/.test(cur.cls)) continue;
    const next = i + 1 < ctors.length ? ctors[i + 1].ctor : Math.min(cur.ctor + 0x20000, TEXT_END_VA);
    const endVa = Math.min(next, cur.ctor + 0x40000);
    classHitCache.set(cur.cls, scanArm32MotionHitLinks(flatBuf, cur.ctor, endVa));
  }
  return { emToClass, classHitCache, flatUsed: true };
}

export function runExtraction({
  arcDir = resolveEnemyArcDirFromEnv(),
  outDir = process.env.MHGU_KB_OUT || process.env.MHGU_KB_OUT_DIR || null,
  flatPath = process.env.MHGU_FLAT || process.env.MHGU_FLAT_BIN || process.env.FLAT || null,
  kbDir = process.env.MHGU_KB_DIR || null,
} = {}) {
  if (!arcDir) throw new Error('Missing arcDir: pass --arc-dir <dir> or set MHGU_ARC_DIR / MHGU_ROMFS');
  if (!outDir) throw new Error('Missing outDir: pass --out <dir> or set MHGU_KB_OUT');
  if (!fs.existsSync(arcDir)) throw new Error(`Missing arc directory: ${arcDir}`);
  fs.mkdirSync(outDir, { recursive: true });

  const arcFiles = fs.readdirSync(arcDir)
    .filter((f) => /^em\d{3}_\d{2}\.arc$/i.test(f))
    .sort();
  if (arcFiles.length === 0) throw new Error(`No large-monster emNNN_VV.arc files found in ${arcDir}`);

  const { emToClass, classHitCache, flatUsed } = loadClassHitLinks(flatPath, kbDir);

  const hitsizeRows = [];
  const attackRows = [];
  const lmtRows = [];

  // Summary tracking for stdout diagnostics & positive controls
  const partBreakByEm = new Map();
  const deviantSummary = new Map();
  let htsFileCount = 0;
  let hdeFileCount = 0;
  let hdsFileCount = 0;
  let lmtFileCount = 0;
  let pslFileCount = 0;
  let mssFileCount = 0;

  for (const arcFile of arcFiles) {
    const em = arcFile.replace(/\.arc$/i, '').toLowerCase();
    const mId = /^em(\d{3})_(\d{2})$/.exec(em);
    const baseEm = mId ? `em${mId[1]}_00` : em;
    const isDeviant = mId ? mId[2] === '04' : false;

    const arcPath = path.join(arcDir, arcFile);
    const arcBuf = fs.readFileSync(arcPath);
    const arc = readArc(arcBuf, arcFile);

    // Pre-extract base/variant HDE, PSL map (by exact leaf + bank fallback), and MSS map for this arc
    let baseHde = null;
    let variantHde = null;
    const pslByLeaf = new Map();
    const pslByBank = new Map();
    const mssByMotId = new Map();
    const lmtEntries = [];

    for (const e of arc.entries) {
      const t = e.typeHash >>> 0;
      const member = normPath(e.name);
      const leaf = path.posix.basename(member).toLowerCase();

      if (t === TYPE_HTS) {
        htsFileCount++;
        const buf = inflateEntry(arcBuf, e, `${arcFile}:${member}`);
        const hts = readHts(buf, `${arcFile}:${member}`);
        for (const g of hts.groups) {
          for (let i = 0; i < g.items.length; i++) {
            const it = g.items[i];
            const cond = decodeCondMask(it.condFlags);
            const reach = computeMaxReachCm(it);
            hitsizeRows.push({
              em,
              source_member: member,
              group_id: g.index,
              item_idx: i,
              boneA: it.boneA,
              boneB: it.boneB,
              shape_type: it.shapeType,
              cond_mask: '0x' + (it.condFlags >>> 0).toString(16),
              cond_desc: cond.desc,
              radius: Number(it.radius).toFixed(1),
              p0: fmtVec3(it.p0),
              p1: fmtVec3(it.p1),
              max_reach_cm: reach.toFixed(1),
            });
            if (cond.isPartBreakCoupled) {
              if (!partBreakByEm.has(em)) partBreakByEm.set(em, new Map());
              const byMember = partBreakByEm.get(em);
              const k = `${leaf}|0x${cond.lowMask.toString(16)}`;
              if (!byMember.has(k)) byMember.set(k, new Set());
              byMember.get(k).add(g.index);
            }
          }
        }
      } else if (t === TYPE_HDE || t === TYPE_HDS) {
        const kind = t === TYPE_HDE ? 'melee' : 'shell';
        if (kind === 'melee') hdeFileCount++;
        else hdsFileCount++;
        const buf = inflateEntry(arcBuf, e, `${arcFile}:${member}`);
        const parsed = parseEnemyHitTable(buf, kind, `${arcFile}:${member}`);
        if (kind === 'melee') {
          if (leaf === `${em}_attackdata`) variantHde = parsed;
          if (leaf === `${baseEm}_attackdata`) baseHde = parsed;
        }
        for (const rec of parsed.records) {
          attackRows.push({
            em,
            kind,
            member_name: member,
            row_idx: rec.rowIdx,
            damage: rec.damage,
            reaction: rec.reaction,
            attr_hex: rec.attrHex,
            element: rec.element,
            ailment_flags: rec.ailmentFlags,
            hts_group: rec.htsGroup,
            extra_fields: formatAttackExtraFields(rec),
          });
        }
      } else if (t === TYPE_PSL) {
        pslFileCount++;
        const buf = inflateEntry(arcBuf, e, `${arcFile}:${member}`);
        const pslDoc = readPsl(buf, `${arcFile}:${member}`);
        pslByLeaf.set(leaf, pslDoc);
        const pslBank = parseLmtBank(leaf);
        if (pslBank !== null) {
          const isOwnPsl = leaf.startsWith(`${em}_`);
          if (isOwnPsl || !pslByBank.has(pslBank)) {
            pslByBank.set(pslBank, pslDoc);
          }
        }
      } else if (t === TYPE_MSS) {
        mssFileCount++;
        const buf = inflateEntry(arcBuf, e, `${arcFile}:${member}`);
        const mss = parseMss(buf, `${arcFile}:${member}`);
        // Prefer primary monster MSS over secondary `_l`/`_r` when motionIds overlap
        const isPrimary = !/_(l|r)$/i.test(leaf);
        for (const seq of mss.sequences) {
          if (isPrimary || !mssByMotId.has(seq.motionId)) {
            mssByMotId.set(seq.motionId, seq);
          }
        }
      } else if (t === TYPE_LMT) {
        lmtEntries.push({ entry: e, member, leaf });
      }
    }

    // If monster is _00, baseHde and variantHde point to same own table; keep variantHde null so >=1000 does not cross-hit
    if (em === baseEm) variantHde = null;

    const clsName = emToClass.get(em) || '';
    const armLinks = classHitCache.get(clsName) || null;

    let emMultiHitCount = 0;
    let emTotalMots = 0;
    let emLinkedMots = 0;
    let emSeMots = 0;
    let emEfxMots = 0;

    for (const { entry, member, leaf } of lmtEntries) {
      lmtFileCount++;
      const buf = inflateEntry(arcBuf, entry, `${arcFile}:${member}`);
      const lmt = readLmt(buf, `${arcFile}:${member}`);
      const bank = parseLmtBank(leaf);
      const pslDoc = pslByLeaf.get(leaf) || (bank !== null ? pslByBank.get(bank) : null) || null;

      for (const motion of lmt.motions) {
        if (!motion) continue;
        emTotalMots++;
        const globalMotId = bank !== null ? bank * 256 + motion.index : null;
        const mssKey = bank !== null ? bank * 1000 + motion.index : null;
        const mssSeq = mssKey !== null ? (mssByMotId.get(mssKey) || null) : null;
        const pslSlot = pslDoc && motion.index < pslDoc.slots.length ? pslDoc.slots[motion.index] : null;
        const linkedSet = (globalMotId !== null && armLinks) ? armLinks.motToRows.get(globalMotId) : null;
        const linkedRowIds = linkedSet ? [...linkedSet] : [];

        const row = summarizeMotionEvents({
          em,
          lmtName: leaf,
          bank,
          motion,
          mssSeq,
          pslSlot,
          linkedRowIds,
          baseHde,
          variantHde,
        });
        if (row.hit_window_count > 0) emLinkedMots++;
        if (row.multi_hit_flag === 1) emMultiHitCount++;
        if (row.se_event_count > 0) emSeMots++;
        if (row.efx_event_count > 0) emEfxMots++;
        lmtRows.push(row);
      }
    }

    if (isDeviant) {
      deviantSummary.set(em, {
        em,
        clsName,
        totalMots: emTotalMots,
        linkedMots: emLinkedMots,
        multiHitMots: emMultiHitCount,
        seMots: emSeMots,
        efxMots: emEfxMots,
        condMap: partBreakByEm.get(em) || new Map(),
      });
    }
  }

  const hitsizeHeaders = [
    'em', 'source_member', 'group_id', 'item_idx', 'boneA', 'boneB',
    'shape_type', 'cond_mask', 'cond_desc', 'radius', 'p0', 'p1', 'max_reach_cm',
  ];
  const attackHeaders = [
    'em', 'kind', 'member_name', 'row_idx', 'damage', 'reaction',
    'attr_hex', 'element', 'ailment_flags', 'hts_group', 'extra_fields',
  ];
  const lmtHeaders = [
    'em', 'lmt_name', 'mot_id', 'frames', 'hit_window_count', 'hit_windows',
    'multi_hit_flag', 'se_event_count', 'efx_event_count', 'cancel_frame_min',
    'global_mot_id', 'hit_rows', 'lmt_ev_summary',
  ];

  const outHitsize = path.join(outDir, 'gu-hitsize-cond-all.tsv');
  const outAttack = path.join(outDir, 'gu-attack-and-shell-all.tsv');
  const outLmt = path.join(outDir, 'gu-lmt-events-summary-all.tsv');

  const hitsizeText = formatTsv(hitsizeHeaders, hitsizeRows);
  const attackText = formatTsv(attackHeaders, attackRows);
  const lmtText = formatTsv(lmtHeaders, lmtRows);

  fs.writeFileSync(outHitsize, hitsizeText, 'utf8');
  fs.writeFileSync(outAttack, attackText, 'utf8');
  fs.writeFileSync(outLmt, lmtText, 'utf8');

  const outputs = [
    { name: 'gu-hitsize-cond-all.tsv', path: outHitsize, rows: hitsizeRows.length, bytes: Buffer.byteLength(hitsizeText, 'utf8'), sha256: sha256Hex(Buffer.from(hitsizeText, 'utf8')) },
    { name: 'gu-attack-and-shell-all.tsv', path: outAttack, rows: attackRows.length, bytes: Buffer.byteLength(attackText, 'utf8'), sha256: sha256Hex(Buffer.from(attackText, 'utf8')) },
    { name: 'gu-lmt-events-summary-all.tsv', path: outLmt, rows: lmtRows.length, bytes: Buffer.byteLength(lmtText, 'utf8'), sha256: sha256Hex(Buffer.from(lmtText, 'utf8')) },
  ];

  console.log(`EXTRACTED ${arcFiles.length} large monsters (flatUsed=${flatUsed}) -> ${outDir}`);
  console.log(`  Parsed containers: HTS=${htsFileCount} HDE=${hdeFileCount} HDS=${hdsFileCount} LMT=${lmtFileCount} PSL=${pslFileCount} MSS=${mssFileCount}`);
  console.log(`  Monsters with part-break coupled HTS shapes (low16 != 0): ${partBreakByEm.size} / ${arcFiles.length}`);
  for (const o of outputs) {
    console.log(`  OUTPUT ${o.name}: rows=${o.rows} bytes=${o.bytes} sha256=${o.sha256}`);
  }

  return {
    arcCount: arcFiles.length,
    flatUsed,
    outputs,
    partBreakByEm,
    deviantSummary,
  };
}

// ---------------------------------------------------------------------------
// 5. Synthetic Zero-Asset Self-Test (`--selftest`, positive & negative controls)
// ---------------------------------------------------------------------------

function buildSyntheticHdeOrHds(kind, recs) {
  const isMelee = kind === 'melee';
  const magic = isMelee ? HDE_MAGIC : HDS_MAGIC;
  const ver = isMelee ? HDE_VERSION : HDS_VERSION;
  const stride = isMelee ? HDE_RECORD_SIZE : HDS_RECORD_SIZE;
  const buf = Buffer.alloc(16 + recs.length * stride, 0);
  buf.write(magic, 0, 'latin1');
  buf.writeUInt32LE(ver, 4);
  buf.writeUInt32LE(recs.length, 8);
  buf.writeUInt32LE(0, 12);
  for (let i = 0; i < recs.length; i++) {
    const r = recs[i];
    const o = 16 + i * stride;
    buf.writeInt16LE(r.start ?? 0, o + 0x00);
    buf.writeUInt16LE(r.dur ?? 0, o + 0x02);
    buf.writeUInt16LE(r.damage ?? 0, o + 0x04);
    buf.writeUInt16LE(r.reaction ?? 0, o + 0x06);
    buf.writeUInt16LE(r.flags08 ?? 0, o + 0x08);
    buf.writeUInt16LE(r.kb0a ?? 0, o + 0x0a);
    buf.writeUInt16LE(r.attr ?? 0, o + 0x0c);
    buf.writeUInt16LE(r.u0e ?? 0, o + 0x0e);
    buf.writeUInt32LE((r.u10 ?? 0) >>> 0, o + 0x10);
    buf.writeUInt32LE((r.u14 ?? 0) >>> 0, o + 0x14);
    buf.writeUInt8(r.ailVal ?? 0, o + 0x18);
    buf.writeUInt8(r.htsGroup ?? 0, o + 0x19);
    buf.writeUInt16LE(r.u1a ?? 0, o + 0x1a);
    buf.writeUInt8(r.kindByte ?? 0x06, o + 0x1c);
    buf.writeUInt8(r.u1d ?? 0, o + 0x1d);
    buf.writeUInt16LE(r.u1e ?? 0, o + 0x1e);
    if (!isMelee && r.shellExtra) {
      buf.writeUInt16LE(r.shellExtra.sh20 ?? 0, o + 0x20);
      buf.writeUInt16LE(r.shellExtra.sh22 ?? 0, o + 0x22);
      buf.writeUInt32LE((r.shellExtra.sh24 ?? 0) >>> 0, o + 0x24);
      buf.writeFloatLE(r.shellExtra.sh28 ?? 1.0, o + 0x28);
      buf.writeUInt32LE((r.shellExtra.sh2c ?? 0) >>> 0, o + 0x2c);
      buf.writeUInt32LE((r.shellExtra.sh30 ?? 0) >>> 0, o + 0x30);
      buf.writeUInt32LE((r.shellExtra.sh34 ?? 0) >>> 0, o + 0x34);
    }
  }
  return buf;
}

function buildSyntheticLmtWithEvents(frameCount, slot0Entries, slot2Entries = []) {
  // Layout: 8B header + 4B ptr (1 motion at 0x10)
  // Motion header @0x10 (0x40 B), trackList @0x50 (1 track = 0x24 B -> 0x74), eventBlock @0x80 (0x120 B -> 0x1a0),
  // slot arrays starting at 0x1a0
  const arr0Off = 0x1a0;
  const arr2Off = arr0Off + slot0Entries.length * 8;
  const totalSize = arr2Off + slot2Entries.length * 8;
  const buf = Buffer.alloc(totalSize, 0);
  buf.write('LMT\0', 0, 'latin1');
  buf.writeUInt16LE(0x43, 4);
  buf.writeUInt16LE(1, 6);
  buf.writeUInt32LE(0x10, 8);
  // Motion header @0x10
  buf.writeUInt32LE(0x50, 0x10 + 0x00); // trackList
  buf.writeUInt32LE(1, 0x10 + 0x04);    // trackCount
  buf.writeUInt32LE(frameCount, 0x10 + 0x08);
  buf[0x10 + 0x33] = 0;                 // flags
  buf.writeUInt32LE(0x80, 0x10 + 0x34); // eventOffset
  // Slot 0 @ 0x80 + 0x40
  buf.writeUInt32LE(slot0Entries.length, 0x80 + EVENT_SLOT_OFFSETS[0]);
  buf.writeUInt32LE(slot0Entries.length ? arr0Off : 0, 0x80 + EVENT_SLOT_OFFSETS[0] + 4);
  for (let i = 0; i < slot0Entries.length; i++) {
    buf.writeUInt32LE(slot0Entries[i].mask >>> 0, arr0Off + i * 8);
    buf.writeUInt32LE(slot0Entries[i].dur >>> 0, arr0Off + i * 8 + 4);
  }
  // Slot 2 @ 0x80 + 0xd0
  buf.writeUInt32LE(slot2Entries.length, 0x80 + EVENT_SLOT_OFFSETS[2]);
  buf.writeUInt32LE(slot2Entries.length ? arr2Off : 0, 0x80 + EVENT_SLOT_OFFSETS[2] + 4);
  for (let i = 0; i < slot2Entries.length; i++) {
    buf.writeUInt32LE(slot2Entries[i].mask >>> 0, arr2Off + i * 8);
    buf.writeUInt32LE(slot2Entries[i].dur >>> 0, arr2Off + i * 8 + 4);
  }
  return buf;
}

function buildSyntheticPsl(frameCount, timelineEntries, channelMask = 0x00000003, flags = 0) {
  // Header 8B + 1 slot ptr (4B) -> entry @0x10 (16B) -> sub @0x20 (0x14c B) -> timeline @0x16c
  const tlOff = 0x16c;
  const buf = Buffer.alloc(tlOff + timelineEntries.length * 8, 0);
  buf.write('PSL\0', 0, 'latin1');
  buf.writeUInt16LE(2, 4);
  buf.writeUInt16LE(1, 6);
  buf.writeUInt32LE(0x10, 8);
  buf.writeUInt32LE(frameCount, 0x10);
  buf[0x17] = flags & 0xff;
  buf.writeUInt32LE(0x20, 0x18); // subOffset
  buf.writeUInt32LE(channelMask >>> 0, 0x20); // sub.channelMask
  buf.writeUInt32LE(timelineEntries.length, 0x20 + 0x144);
  buf.writeUInt32LE(tlOff, 0x20 + 0x148);
  for (let i = 0; i < timelineEntries.length; i++) {
    buf.writeUInt32LE(timelineEntries[i].mask >>> 0, tlOff + i * 8);
    buf.writeUInt32LE(timelineEntries[i].dur >>> 0, tlOff + i * 8 + 4);
  }
  return buf;
}

function buildSyntheticMss(motionId, frames) {
  // MSS header (0x10) + 512 u16 LUT (0x400) -> dir @0x410 (1 entry = 8B) -> seq @0x418
  const seqBase = MSS_DIR_START + 8;
  const fgDirEnd = 0x10 + frames.length * 8;
  const tailRel = fgDirEnd + frames.length * 4;
  const total = seqBase + tailRel + 4;
  const buf = Buffer.alloc(total, 0);
  buf.write(MSS_MAGIC, 0, 'latin1');
  buf.writeUInt32LE(MSS_VERSION, 4);
  buf.writeUInt16LE(1, 8);    // seqCount
  buf.writeUInt16LE(256, 10); // slotCount
  buf.writeUInt32LE(motionId, MSS_DIR_START);
  buf.writeUInt32LE(seqBase, MSS_DIR_START + 4);
  buf.writeUInt32LE(motionId, seqBase + 0);
  buf.writeUInt16LE(frames.length, seqBase + 4);
  buf.writeUInt16LE(frames.length ? Math.max(...frames) : 0, seqBase + 6);
  buf.writeUInt32LE(tailRel, seqBase + 0x0c);
  for (let i = 0; i < frames.length; i++) {
    const rel = fgDirEnd + i * 4;
    buf.writeUInt32LE(frames[i], seqBase + 0x10 + i * 8);
    buf.writeUInt32LE(rel, seqBase + 0x10 + i * 8 + 4);
    buf.writeUInt16LE(frames[i], seqBase + rel);
    buf.writeUInt16LE(0, seqBase + rel + 2); // 0 call entries needed for frameGroup presence test
  }
  buf.writeUInt32LE(0xffffffff, seqBase + tailRel);
  return buf;
}

export function runSelftest() {
  let passed = 0;
  const assert = (cond, msg) => {
    if (!cond) throw new Error(`SELFTEST FAIL: ${msg}`);
    passed++;
  };

  // 1. Synthetic HTS positive + negative controls (condFlags bitmasks, shell default exclusion, reach math)
  const htsBuf = writeHts({
    groups: [
      {
        items: [
          { boneA: 3, boneB: 0, shapeType: 1, subFlags: 0, condFlags: 0x2, radius: 80, p0: [-47, 82, 321], p1: [-55, 82, -1] },
          { boneA: 145, boneB: 0, shapeType: 1, subFlags: 0, condFlags: 0x1, radius: 112, p0: [55, 0, -100], p1: [-55, 0, -100] },
          { boneA: 3, boneB: 0, shapeType: 0, subFlags: 0, condFlags: 0x8000, radius: 42, p0: [0, 0, 100], p1: [999, 999, 999] },
        ],
      },
      {
        items: [
          { boneA: 255, boneB: 0, shapeType: 4, subFlags: 0, condFlags: 0x08480000, radius: 300, p0: [0, 0, 0], p1: [-100, 100, 0] },
          { boneA: 255, boneB: 65535, shapeType: 6, subFlags: 0, condFlags: 0x08482000, radius: 250, p0: [0, 0, 0], p1: [0, 0, 0] },
        ],
      },
    ],
  });
  const parsedHts = readHts(htsBuf, 'synth.hts');
  assert(parsedHts.groupCount === 2 && parsedHts.totalItems === 5, 'HTS roundtrip count');
  const c2 = decodeCondMask(parsedHts.groups[0].items[0].condFlags);
  assert(c2.isPartBreakCoupled && c2.desc === 'break2(0x2)', 'HTS cond=2 decode');
  const c1 = decodeCondMask(parsedHts.groups[0].items[1].condFlags);
  assert(c1.isPartBreakCoupled && c1.desc === 'tail_sever(0x1)', 'HTS cond=1 decode');
  const c8000 = decodeCondMask(parsedHts.groups[0].items[2].condFlags);
  assert(c8000.isPartBreakCoupled && c8000.desc === 'break1(0x8000)', 'HTS cond=0x8000 decode');
  const cShellOnly = decodeCondMask(parsedHts.groups[1].items[0].condFlags);
  assert(!cShellOnly.isPartBreakCoupled && cShellOnly.desc === 'shell_default(0x8480000)', 'HTS shell_default NOT flagged as part-break');
  const cShellBreak = decodeCondMask(parsedHts.groups[1].items[1].condFlags);
  assert(cShellBreak.isPartBreakCoupled && cShellBreak.desc.includes('part_break_2000(0x2000)'), 'HTS shell+break flag detected');
  const rSphere = computeMaxReachCm(parsedHts.groups[0].items[2]);
  assert(Math.abs(rSphere - 142.0) < 1e-6, 'HTS sphere ignores unused p1 in max_reach_cm');
  const rCap = computeMaxReachCm(parsedHts.groups[0].items[0]);
  assert(rCap > 414.5 && rCap < 414.7, 'HTS capsule max_reach_cm accurate');

  // Negative control: corrupt HTS magic
  const badHts = Buffer.from(htsBuf);
  badHts[0] = 0x58;
  assert(sha256Hex(badHts) !== sha256Hex(htsBuf), 'HTS mutant sha differs');
  let caughtHts = false;
  try { readHts(badHts, 'bad.hts'); } catch { caughtHts = true; }
  assert(caughtHts, 'HTS negative control rejects bad magic');

  // 2. Synthetic HDE (melee 32B) & HDS (shell 56B) positive + negative controls
  const hdeBuf = buildSyntheticHdeOrHds('melee', [
    { start: 0, dur: 8, damage: 40, reaction: 2, attr: 0x0001, u10: 0x00000000, u14: 0x00000000, ailVal: 0, htsGroup: 9 },
    { start: 10, dur: 56, damage: 65, reaction: 2, attr: 0x0005, u10: 0x00000000, u14: 0x00000008, ailVal: 20, htsGroup: 8 },
    { start: 10, dur: 56, damage: 65, reaction: 2, attr: 0x0041, u10: 0x00010004, u14: 0x00000002, ailVal: 16, htsGroup: 10 },
    { start: -1, dur: 0, damage: 0, reaction: 0, attr: 0, u10: 0, u14: 0, ailVal: 0, htsGroup: 0 },
  ]);
  const parsedHde = parseEnemyHitTable(hdeBuf, 'melee', 'synth.hde');
  assert(parsedHde.count === 4 && parsedHde.records[1].damage === 65, 'HDE melee parse');
  assert(parsedHde.records[1].element === 'fire', 'HDE fire element decode');
  assert(parsedHde.records[1].ailmentFlags === 'deadly_poison(u14:0x8)[val=20]', 'HDE deadly_poison u14=0x8 decode');
  assert(parsedHde.records[2].element === 'thunder' && parsedHde.records[2].ailmentFlags.includes('noxious_poison') && parsedHde.records[2].ailmentFlags.includes('paralysis') && parsedHde.records[2].ailmentFlags.includes('bleed'), 'HDE combined element + multi-ailment decode');
  assert(parsedHde.records[3].start === -1 && parsedHde.records[3].rowKind === 'separator', 'HDE signed start=-1 separator row detected');

  const hdsBuf = buildSyntheticHdeOrHds('shell', [
    { start: 30, dur: 999, damage: 45, reaction: 1, attr: 0x0000, u10: 0x00020000, u14: 0, ailVal: 10, htsGroup: 0, shellExtra: { sh20: 0, sh22: 50, sh28: 1.0, sh2c: 2 } },
    { start: 30, dur: 999, damage: 30, reaction: 1, attr: 0x0080, u10: 0x00000200, u14: 0x00000020, ailVal: 10, htsGroup: 1, shellExtra: { sh20: 1, sh22: 70, sh28: 1.5, sh2c: 3 } },
  ]);
  const parsedHds = parseEnemyHitTable(hdsBuf, 'shell', 'synth.hds');
  assert(parsedHds.count === 2 && parsedHds.records[0].damage === 45 && parsedHds.records[1].damage === 30, 'HDS shell tier 45 vs 30 parse');
  assert(parsedHds.records[0].ailmentFlags.includes('blastblight') && parsedHds.records[1].element === 'ice' && parsedHds.records[1].ailmentFlags.includes('mud_snowman') && parsedHds.records[1].ailmentFlags.includes('bubble_minor'), 'HDS shell ailment decode');
  assert(formatAttackExtraFields(parsedHds.records[1]).includes('sh28=1.5'), 'HDS extra_fields preserves float sh28');

  // Negative controls: HDE fed to shell parser, truncated HDS
  let caughtHdeWrongKind = false;
  try { parseEnemyHitTable(hdeBuf, 'shell', 'wrong.hde'); } catch { caughtHdeWrongKind = true; }
  assert(caughtHdeWrongKind, 'HDS negative control rejects HDE magic');
  let caughtHdsTrunc = false;
  try { parseEnemyHitTable(hdsBuf.subarray(0, hdsBuf.length - 4), 'shell', 'trunc.hds'); } catch { caughtHdsTrunc = true; }
  assert(caughtHdsTrunc, 'HDS negative control rejects truncated record');

  // 3. Synthetic LMT + readMotionEvents + PSL + MSS + ARM32 multi-hit linker + ARC container roundtrip
  const lmtBuf = buildSyntheticLmtWithEvents(
    100,
    [{ mask: 0, dur: 12 }, { mask: 0x2, dur: 40 }, { mask: 0, dur: 48 }],
    [{ mask: 0, dur: 20 }, { mask: 0x4, dur: 1 }, { mask: 0, dur: 79 }],
  );
  const pslBuf = buildSyntheticPsl(100, [
    { mask: 0, dur: 6 }, { mask: 0x00000001, dur: 1 }, { mask: 0, dur: 53 }, { mask: 0x00000002, dur: 1 }, { mask: 0, dur: 39 },
  ], 0x00000003, 0);
  const mssBuf = buildSyntheticMss(9000, [10, 24, 52]);
  const arcBuf = packArc([
    { name: 'enemy\\em999\\em999_04\\mot\\em999_04_9', typeHash: TYPE_LMT, data: lmtBuf },
    { name: 'effect\\psl\\enemy\\em999\\em999_04\\mot\\em999_04_9', typeHash: TYPE_PSL, data: pslBuf },
    { name: 'sound\\call\\em\\em999', typeHash: TYPE_MSS, data: mssBuf },
  ]);
  const arc = readArc(arcBuf, 'synth.arc');
  const parsedLmt = readLmt(inflateEntry(arcBuf, arc.entries[0], 'synth.arc'), 'synth.lmt');
  const parsedPsl = readPsl(inflateEntry(arcBuf, arc.entries[1], 'synth.arc'), 'synth.psl');
  const parsedMss = parseMss(inflateEntry(arcBuf, arc.entries[2], 'synth.arc'), 'synth.mss');

  // Synthetic ARM32 code:
  // 0x1000: push {r4, lr}          -> 0xe92d4010
  // 0x1004: movw r1, #0x900 (2304) -> 0xe3001900
  // 0x1008: bl   0xaff40
  // 0x100c: movw r2, #1000 (0x3e8) -> 0xe30023e8
  // 0x1010: bl   0x7df94
  // 0x1014: movw r2, #1001 (0x3e9) -> 0xe30023e9
  // 0x1018: movwne r2, #1002(0x3ea)-> 0x130023ea
  // 0x101c: bl   0x7df94
  const fakeFlat = Buffer.alloc(0x100 + 0x1100, 0);
  const encBl = (fromVa, toVa) => (0xeb000000 | (((toVa - (fromVa + 8)) >> 2) & 0x00ffffff)) >>> 0;
  fakeFlat.writeUInt32LE(0xe92d4010, 0x100 + 0x1000);
  fakeFlat.writeUInt32LE(0xe3001900, 0x100 + 0x1004);
  fakeFlat.writeUInt32LE(encBl(0x1008, 0xaff40), 0x100 + 0x1008);
  fakeFlat.writeUInt32LE(0xe30023e8, 0x100 + 0x100c);
  fakeFlat.writeUInt32LE(encBl(0x1010, 0x7df94), 0x100 + 0x1010);
  fakeFlat.writeUInt32LE(0xe30023e9, 0x100 + 0x1014);
  fakeFlat.writeUInt32LE(0x130023ea, 0x100 + 0x1018);
  fakeFlat.writeUInt32LE(encBl(0x101c, 0x7df94), 0x100 + 0x101c);
  const armScan = scanArm32MotionHitLinks(fakeFlat, 0x1000, 0x1040);
  const linked = [...(armScan.motToRows.get(9 * 256 + 0) || [])].sort((a, b) => a - b);
  assert(linked.join(',') === '1000,1001,1002', 'ARM32 motion->HDE linker captures multi-hit + conditional twin rows');

  const summaryRow = summarizeMotionEvents({
    em: 'em999_04',
    lmtName: 'em999_04_9',
    bank: 9,
    motion: parsedLmt.motions[0],
    mssSeq: parsedMss.sequences.find((s) => s.motionId === 9000),
    pslSlot: parsedPsl.slots[0],
    linkedRowIds: linked,
    baseHde: null,
    variantHde: parsedHde,
  });
  assert(summaryRow.hit_window_count === 2 && summaryRow.hit_windows === '0..8;10..66' && summaryRow.multi_hit_flag === 1, 'Motion summary deduplicates twin windows and sets multi_hit_flag=1');
  assert(summaryRow.se_event_count === 3 && summaryRow.efx_event_count === 3 && summaryRow.cancel_frame_min === '12', 'Motion summary combines MSS SE + PSL/LMT EFX + cancel_frame_min');
  // Negative controls: PSL channelMask=0 & flags&2 must yield 0 PSL spans (no phantom EFX count)
  const pslCh0 = readPsl(buildSyntheticPsl(100, [{ mask: 0x248000, dur: 5 }], 0x0, 0), 'ch0.psl');
  const rowCh0 = summarizeMotionEvents({ em: 'em999_04', lmtName: 'em999_04_9', bank: 9, motion: { ...parsedLmt.motions[0], eventSlots: null }, mssSeq: null, pslSlot: pslCh0.slots[0], linkedRowIds: [], baseHde: null, variantHde: null });
  assert(rowCh0.efx_event_count === 0, 'PSL channelMask=0 yields 0 active VFX spans (prevents Track2/6 divergence)');
  const pslSkip2 = readPsl(buildSyntheticPsl(100, [{ mask: 0x3, dur: 5 }], 0x3, 2), 'skip2.psl');
  const rowSkip2 = summarizeMotionEvents({ em: 'em999_04', lmtName: 'em999_04_9', bank: 9, motion: { ...parsedLmt.motions[0], eventSlots: null }, mssSeq: null, pslSlot: pslSkip2.slots[0], linkedRowIds: [], baseHde: null, variantHde: null });
  assert(rowSkip2.efx_event_count === 0, 'PSL flags&2 skips timeline and yields 0 active VFX spans');

  // Negative control: corrupted LMT event offset rejected by readMotionEvents
  let caughtBadEvent = false;
  try { readMotionEvents(lmtBuf, lmtBuf.length - 4, 100, 'bad.lmt'); } catch { caughtBadEvent = true; }
  assert(caughtBadEvent, 'LMT readMotionEvents negative control rejects OOB eventOffset');

  // 4. TSV serialization integrity (tab/newline escaping & equal column counts)
  const tsv = formatTsv(['a', 'b'], [{ a: 'x\ty', b: '1\n2' }]);
  const tsvLines = tsv.trim().split('\n');
  assert(tsvLines.length === 2 && tsvLines[0].split('\t').length === 2 && tsvLines[1].split('\t').length === 2, 'TSV serializer escapes tabs/newlines and preserves column count');

  console.log(`SELFTEST PASSED (${passed}/${passed} checks, EXIT=0)`);
}

// ---------------------------------------------------------------------------
// 6. CLI entry point
// ---------------------------------------------------------------------------

const USAGE_TEXT =
  'Usage:\n'
  + '  node MHGU/tools/mhgu/build-monster-combat-kb.mjs --selftest\n'
  + '  node MHGU/tools/mhgu/build-monster-combat-kb.mjs --run [--arc-dir <dir>] [--out <dir>] [--flat <path>] [--kb-dir <dir>]\n'
  + '  Env: MHGU_ARC_DIR or MHGU_ROMFS, MHGU_KB_OUT (or MHGU_KB_OUT_DIR), MHGU_FLAT (optional), MHGU_KB_DIR (optional)';

function main(argv) {
  const opts = { selftest: false, run: false, arcDir: null, outDir: null, flatPath: null, kbDir: null };
  const nextVal = (flag, idx) => {
    if (idx + 1 >= argv.length || argv[idx + 1].startsWith('--')) {
      console.error(`ERROR: Missing value for ${flag}\n${USAGE_TEXT}`);
      process.exit(2);
    }
    return argv[idx + 1];
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--selftest') opts.selftest = true;
    else if (a === '--run') opts.run = true;
    else if (a === '--arc-dir') { opts.arcDir = nextVal(a, i); i++; }
    else if (a === '--out' || a === '--out-dir') { opts.outDir = nextVal(a, i); i++; }
    else if (a === '--flat') { opts.flatPath = nextVal(a, i); i++; }
    else if (a === '--kb-dir') { opts.kbDir = nextVal(a, i); i++; }
    else {
      console.error(`ERROR: Unknown CLI argument: ${a}\n${USAGE_TEXT}`);
      process.exit(2);
    }
  }
  if (!opts.selftest && !opts.run) {
    console.error(USAGE_TEXT);
    process.exit(2);
  }
  if (opts.selftest) {
    runSelftest();
  }
  if (opts.run) {
    const arcDir = resolveEnemyArcDirFromEnv(opts.arcDir);
    const outDir = opts.outDir || process.env.MHGU_KB_OUT || process.env.MHGU_KB_OUT_DIR || null;
    if (!arcDir || !outDir) {
      console.error(`ERROR: --run requires --arc-dir (or MHGU_ARC_DIR / MHGU_ROMFS) and --out (or MHGU_KB_OUT).\n${USAGE_TEXT}`);
      process.exit(2);
    }
    runExtraction({
      arcDir,
      outDir,
      flatPath: opts.flatPath || process.env.MHGU_FLAT || process.env.MHGU_FLAT_BIN || process.env.FLAT || null,
      kbDir: opts.kbDir || process.env.MHGU_KB_DIR || null,
    });
  }
}

const invoked = import.meta.main === true
  || (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href);
if (invoked) {
  try {
    main(process.argv.slice(2));
  } catch (err) {
    console.error(`ERROR ${err.stack || err.message}`);
    process.exit(1);
  }
}
