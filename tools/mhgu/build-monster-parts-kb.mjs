#!/usr/bin/env node
// SPDX-License-Identifier: MIT
/**
 * build-monster-parts-kb.mjs
 *
 * Clean-room MHGU binary ground-truth knowledge-base extractor (MIT, zero embedded game data).
 * Extracts directly from the user's local MHGU ROMFS enemy *.arc files and main.140.flat.bin:
 *   1. gu-dttune-parts-all.tsv          — Exact loader 0x57740 layout: baseHp @0x38, 8x10B part slots @0x3C..0x8B, extraBytes
 *   2. gu-dttune-meat-layers-all.tsv    — All meat layers (L0, L1, ...) with exact byte offsets and delta vs L0
 *   3. gu-dtbparts-all.tsv              — Exact loader 0x55790 layout: Section 0 break flinch counts + Section 2 carve entities
 *   4. gu-bodydata-parts-all.tsv        — Exact BDD layout: o+0x06 meatRow, o+0x08 poolSlot, o+0x0c u32 subBreakMask, sideX
 *   5. gu-mod-break-geometry-all.tsv    — Visible-only (drawFlag filtered) .mod group bboxes, tris, materials, angry-overlay flags
 *   6. gu-mod-break-pairs-all.tsv       — State transitions joined with visible geometry (left/right order, half-tail check, non-angry)
 *   7. gu-dropped-entities-and-hagi-all.tsv — reg_pairs/reg_files f[0..2] + arc secondary .mod + dtbparts carve entities + hagi_s4 tables
 *   8. gu-arm32-parts-mechanics-all.tsv — Per-class vtable vt[132/140/141/143] overrides + 0xbabb8/0xbab88/0xc2330/0xac0ec/0x72d34 sites
 *   9. gu-kb-summary-all137.json        — Machine-readable index + audit flags (all 137 monsters + 18 Deviants highlight)
 *
 * Usage:
 *   node MHGU/tools/mhgu/build-monster-parts-kb.mjs --selftest
 *   node MHGU/tools/mhgu/build-monster-parts-kb.mjs --run [--out <dir>] [--arc-dir <dir>] [--flat <path>]
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { readArc, inflateEntry } from './arc.mjs';
import { readMod, vertexPosition, meshTriangles } from './mod.mjs';
import { decodeDtp } from './dtbase.mjs';
import { parseHagi, T_HAGI } from './rem.mjs';

const T_MOD = 0x58a15856;
const T_DTTUNE = 0x48e8ac29;
const T_DTBPARTS = 0x1bbc291e;
const T_BODYDATA = 0x1ac7b52d;

const FLAT_VA_BIAS = 0x100;
const TEXT_END_VA = 0x13f1dec; // Exact NSO0 .text end (0x0..0x13f1dec)
const DTT_VERSION = 0x0133a06c;
const REG_PAIRS_VA = 0x01597ea4;
const REG_FILES_VA = 0x01732a68;
const REG_SLOT_COUNT = 137;

// Verified uEnemy base vtable defaults (MHGU Switch 1.4.0 main.140.flat.bin)
const BASE_VT = {
  132: 0x6bf28, // updatePartsVisible
  140: 0x6bf54, // canPartsLossPosture
  141: 0x6bf5c, // canPartsLossGate
  143: 0x6bf6c, // isHeavyFlinch
};

const TARGET_FNS = {
  meatSwitch: 0xbabb8,
  meatReset: 0xbab88,
  triggerPartsLoss: 0xc2330,
  dropShiny: 0xac0ec,
  setPartsVisState: 0x72d34,
};

const KIND_NAMES = { 0: 'none', 1: 'head_neck', 2: 'torso_back', 3: 'wing_leg', 4: 'tail' };
// Verified against em044_00 (Barroth scalp: extra=[00 01 ff], slot0 attr0=0x00 blunt/impact, slot5 attr0=0x01 slash),
// em045_04 (Crystalbeard jaw: attr0=0x00 impact, tail: attr0=0x01 slash), em007_04 (0x7e any_dmg), em076_00 (0x04 fire).
const ATTR_NAMES = { 0x00: 'impact', 0x01: 'slash', 0x02: 'shot', 0x04: 'fire', 0x05: 'water', 0x06: 'ice', 0x07: 'thunder', 0x08: 'dragon', 0x0a: 'special_0a', 0x7e: 'any_dmg', 0xff: 'unused' };
const MEAT_COLS = ['cut', 'impact', 'shot', 'fire', 'water', 'ice', 'thunder', 'dragon', 'ko'];

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function fmtAttr(a0, a1, lossCount) {
  if (!lossCount) return 'none';
  const parts = [];
  for (const a of [a0, a1]) {
    if (a === 0xff) continue;
    parts.push(ATTR_NAMES[a] || `0x${a.toString(16)}`);
  }
  return parts.length ? parts.join('+') : 'none';
}

function isMeatRow(buf, o) {
  if (o + 10 > buf.length) return false;
  for (let k = 0; k < 3; k++) if (buf[o + k] > 200) return false;
  for (let k = 3; k < 8; k++) if (buf[o + k] > 100) return false;
  if (buf[o + 8] > 200) return false;
  return true;
}

/**
 * Parse MHGU rEnemyDtTune strictly per loader 0x57740..0x578c0:
 *   0x00: "DTT\0", 0x08: u8 extraBytesLen, 0x38: u32 baseHp,
 *   0x3C..0x8B: 8 x 10B continuous part slots {u16 dura, u16 lossCount, u8 attr0, u8 attr1, u16 lossDura, u16 kind},
 *   0x8C..(0x8C+extraBytesLen-1): extraBytes damage-type bucket table,
 *   meatBaseOff: 8x10B base meat table + conditional layers.
 */
export function parseDttuneExact(buf, label = '<dttune>') {
  if (buf.length < 0x8c + 80) throw new Error(`${label}: too small (${buf.length} B)`);
  if (buf.toString('latin1', 0, 4) !== 'DTT\0') throw new Error(`${label}: bad magic`);
  const version = buf.readUInt32LE(0x04);
  if (version !== DTT_VERSION) {
    throw new Error(`${label}: unsupported DTT version 0x${version.toString(16)} (expected 0x${DTT_VERSION.toString(16)})`);
  }
  const extraBytesLen = buf[0x08];
  const baseHp = buf.readUInt32LE(0x38);
  const parts = [];
  for (let s = 0; s < 8; s++) {
    const o = 0x3c + s * 10;
    const dura = buf.readUInt16LE(o + 0);
    const lossCount = buf.readUInt16LE(o + 2);
    const attr0 = buf[o + 4];
    const attr1 = buf[o + 5];
    const lossDura = buf.readUInt16LE(o + 6);
    const kind = buf.readUInt16LE(o + 8);
    parts.push({
      slot: s,
      offset: o,
      dura,
      lossCount,
      attr0,
      attr1,
      attrDesc: fmtAttr(attr0, attr1, lossCount),
      lossDura,
      kind,
      kindName: KIND_NAMES[kind] || `kind_${kind}`,
    });
  }

  // Exact meatBaseOff = 0x8C + extraBytesLen (ARM32 rEnemyDtTune::load 0x5784c..0x57890; no heuristic cut>0 skip)
  const meatBaseOff = 0x8c + extraBytesLen;
  if (meatBaseOff + 80 > buf.length) {
    throw new Error(`${label}: meat Layer 0 @0x${meatBaseOff.toString(16)}+80 exceeds buffer (${buf.length} B)`);
  }

  const extraBytes = [...buf.subarray(0x8c, meatBaseOff)];
  const read8Rows = (off) => {
    const rows = [];
    for (let r = 0; r < 8; r++) {
      const ro = off + r * 10;
      const vals = {};
      for (let i = 0; i < MEAT_COLS.length; i++) vals[MEAT_COLS[i]] = buf[ro + i];
      vals.exhaust = buf[ro + 9];
      vals.pad = vals.exhaust;
      vals.offset = ro;
      vals.all100 = MEAT_COLS.every((c) => vals[c] === 100);
      vals.allZero = MEAT_COLS.every((c) => vals[c] === 0);
      rows.push(vals);
    }
    return rows;
  };

  const baseRows = read8Rows(meatBaseOff).map((row) => ({
    ...row,
    form: row.all100 ? 'empty-100' : row.allZero ? 'empty-zero' : 'base',
    diffVsL0: '',
  }));

  const layers = [{ layer: 0, offset: meatBaseOff, rows: baseRows }];
  // ARM32 rEnemyDtTune::load (0x578d4..0x57910):
  //   ldrb r0, [r11, #0x102] (= file[0x12]); cmp r0, #0; bne skip_L1;
  //   when file[0x12] === 0, engine unconditionally loads EXACTLY 0x50 = 80 B (8 x 10 B rows) into [this+0x74].
  const layer1AbsentFlag = buf[0x12];
  if (layer1AbsentFlag === 0) {
    if (meatBaseOff + 160 > buf.length) {
      throw new Error(`${label}: Layer 1 flagged present (file[0x12]=0) but buffer truncated (${buf.length} B < ${meatBaseOff + 160} B)`);
    }
    const off = meatBaseOff + 80;
    const rawL1 = read8Rows(off);
    const annotated = rawL1.map((row, idx) => {
      let form = 'values';
      const b = baseRows[idx];
      if (row.all100) form = 'empty-100';
      else if (row.allZero) form = 'empty-zero';
      else if (b && MEAT_COLS.every((c) => b[c] === row[c])) form = 'copy-of-base';
      const diffs = [];
      if (b && form === 'values') {
        for (const c of MEAT_COLS) {
          const d = row[c] - b[c];
          if (d !== 0) diffs.push(`${c}:${d > 0 ? '+' : ''}${d}`);
        }
      }
      return { ...row, form, diffVsL0: diffs.join(',') };
    });
    if (annotated.some((r) => r.form === 'values' || r.form === 'copy-of-base')) {
      layers.push({ layer: 1, offset: off, rows: annotated });
    }
  }

  return {
    baseHp,
    extraBytesLen,
    extraBytes,
    meatBaseOff,
    parts,
    layers,
    sha256: sha256Hex(buf),
  };
}

/**
 * Parse MHGU bodydata (`BDD\0`, 0x1AC7B52D) with verified field offsets:
 *   +0x00 i16 jointA, +0x02 i16 jointB, +0x04 u8 shapeType,
 *   +0x06 u8 meatRow, +0x08 u8 poolSlot, +0x0a u16 flags, +0x0c u32 subBreakMask,
 *   +0x10 f32 radius, +0x14 f32[3] p0, +0x20 f32[3] p1.
 */
export function parseBodydataExact(buf, label = '<bodydata>') {
  if (buf.length < 16) throw new Error(`${label}: too small (${buf.length} B)`);
  const magic = buf.toString('latin1', 0, 4);
  if (magic !== 'BDD\0') throw new Error(`${label}: bad magic ${JSON.stringify(magic)}`);
  const version = buf.readUInt32LE(4);
  if (version !== 0x20110219) throw new Error(`${label}: unsupported BDD version 0x${version.toString(16)} (expected 0x20110219)`);
  const count = buf.readUInt32LE(8);
  const minSize = 16 + count * 44;
  if (buf.length < minSize) throw new Error(`${label}: truncated (${buf.length} < ${minSize})`);
  if (buf.length !== minSize && buf.length !== minSize + 44) {
    throw new Error(`${label}: invalid length ${buf.length} B (expected ${minSize} B or ${minSize + 44} B with sentinel)`);
  }
  if (buf.length === minSize + 44) {
    const sentinelJointA = buf.readInt16LE(minSize);
    if (sentinelJointA !== -1) {
      throw new Error(`${label}: sentinel record at 0x${minSize.toString(16)} has jointA=${sentinelJointA} (expected -1)`);
    }
  }
  const records = [];
  for (let i = 0; i < count; i++) {
    const o = 16 + i * 44;
    const p0 = [buf.readFloatLE(o + 0x14), buf.readFloatLE(o + 0x18), buf.readFloatLE(o + 0x1c)];
    const p1 = [buf.readFloatLE(o + 0x20), buf.readFloatLE(o + 0x24), buf.readFloatLE(o + 0x28)];
    const subMask = buf.readUInt32LE(o + 0x0c);
    const avgX = buf[o + 0x04] === 1 ? (p0[0] + p1[0]) / 2 : p0[0];
    const sideX = avgX > 15 ? 'L(+X)' : avgX < -15 ? 'R(-X)' : 'C';
    const subBits = [];
    if (subMask & 0x1) subBits.push('tail_sever(0x1)');
    if (subMask & 0x2) subBits.push('break2(0x2)');
    if (subMask & 0x4) subBits.push('flag4(0x4)');
    if (subMask & 0x8000) subBits.push('break1(0x8000)');
    const rem = subMask & ~0x8007;
    if (rem) subBits.push(`other(0x${rem.toString(16)})`);
    records.push({
      recIdx: i,
      jointA: buf.readInt16LE(o + 0x00),
      jointB: buf.readInt16LE(o + 0x02),
      shapeType: buf[o + 0x04],
      meatRow: buf[o + 0x06],
      poolSlot: buf[o + 0x08],
      flags: buf.readUInt16LE(o + 0x0a),
      subMask,
      subDesc: subBits.join('|') || 'always',
      radius: buf.readFloatLE(o + 0x10),
      p0,
      p1,
      sideX,
    });
  }
  return { magic, version, count, records };
}

export function isShadowDrawFlag(drawFlag) {
  return drawFlag === 0x0000 || drawFlag === 0xe4c0;
}

export function isAngryMaterial(matName) {
  return /angry|rage|aura|glow|m50_angry|fire_efx|enrage/i.test(String(matName || ''));
}

export function inspectModGroupsVisible(modBuf, label = '<mod>') {
  const mod = readMod(modBuf, label);
  const groups = new Map();
  for (const m of mod.meshes) {
    if (!(m.lod & 1)) continue;
    if (!groups.has(m.group)) {
      groups.set(m.group, {
        group: m.group,
        visMeshes: 0,
        shadowMeshes: 0,
        visVerts: 0,
        visTris: 0,
        mats: new Set(),
        visMats: new Set(),
        minX: Infinity, maxX: -Infinity,
        minY: Infinity, maxY: -Infinity,
        minZ: Infinity, maxZ: -Infinity,
      });
    }
    const g = groups.get(m.group);
    const matName = mod.materials[m.material] || '';
    g.mats.add(matName);
    if (isShadowDrawFlag(m.drawFlag)) {
      g.shadowMeshes++;
      continue;
    }
    g.visMeshes++;
    g.visMats.add(matName);
    g.visTris += meshTriangles(modBuf, mod, m).length;
    for (let v = m.minIndex; v <= m.maxIndex; v++) {
      const [x, y, z] = vertexPosition(modBuf, mod, m, v);
      if (x < g.minX) g.minX = x;
      if (x > g.maxX) g.maxX = x;
      if (y < g.minY) g.minY = y;
      if (y > g.maxY) g.maxY = y;
      if (z < g.minZ) g.minZ = z;
      if (z > g.maxZ) g.maxZ = z;
      g.visVerts++;
    }
  }
  const out = [];
  for (const g of [...groups.values()].sort((a, b) => a.group - b.group)) {
    const hasVis = g.visVerts > 0;
    const visMatsArr = [...g.visMats].filter(Boolean);
    const isAngry = visMatsArr.length > 0 && visMatsArr.every(isAngryMaterial);
    const dx = hasVis ? g.maxX - g.minX : 0;
    const dy = hasVis ? g.maxY - g.minY : 0;
    const dz = hasVis ? g.maxZ - g.minZ : 0;
    let sideX = 'SHADOW_ONLY';
    if (hasVis) {
      if (g.minX > 5) sideX = 'L(+X)';
      else if (g.maxX < -5) sideX = 'R(-X)';
      else if (g.minX >= -5 && g.maxX > 40) sideX = 'HALF_L(+X)';
      else if (g.maxX <= 5 && g.minX < -40) sideX = 'HALF_R(-X)';
      else sideX = 'C';
    }
    out.push({
      group: g.group,
      visMeshes: g.visMeshes,
      shadowMeshes: g.shadowMeshes,
      visVerts: g.visVerts,
      visTris: g.visTris,
      materials: (visMatsArr.length ? visMatsArr : [...g.mats]).join('|'),
      isAngryOverlay: isAngry,
      minX: hasVis ? g.minX : 0, maxX: hasVis ? g.maxX : 0,
      minY: hasVis ? g.minY : 0, maxY: hasVis ? g.maxY : 0,
      minZ: hasVis ? g.minZ : 0, maxZ: hasVis ? g.maxZ : 0,
      dx, dy, dz,
      sideX,
    });
  }
  return { mod, groups: out };
}

/**
 * Decode ARM32 constant `mov rD, #imm` (A1 rotated imm8) or `movw rD, #imm16`
 * within the last `lookback` instructions before a `bl` call site.
 */
export function scanArm32CallSitesWithArgs(flatBuf, startVa, endVa, targetSet, lookback = 12) {
  const rd32 = (va) => flatBuf.readUInt32LE(va + FLAT_VA_BIAS);
  const maxVa = Math.min(endVa, flatBuf.length - FLAT_VA_BIAS - 4);
  const hits = [];
  for (let va = startVa; va < maxVa; va += 4) {
    const w = rd32(va);
    // Match both B (0xA, tail calls e.g. 0xd35c58: b 0xbabb8) and BL (0xB) when cond != 0xF
    if ((w >>> 28) !== 0xf && ((w >>> 24) & 0xe) === 0xa) {
      let off = (w & 0x00ffffff) << 2;
      if (off & 0x02000000) off -= 0x04000000;
      const tgt = (va + 8 + off) >>> 0;
      if (!targetSet.has(tgt)) continue;
      // Backward scan for unconditional r1, r2, r3 immediate loads; stop tracking any reg clobbered by non-imm write
      const regs = {};
      const clobbered = new Set();
      for (let back = 1; back <= lookback; back++) {
        const pva = va - back * 4;
        if (pva < startVa) break;
        const pw = rd32(pva);
        // Stop at previous B/BL, BLX imm (0xfa../0xfb..), or BX/BLX reg (0x012fff1x / 0x012fff3x)
        const cond = pw >>> 28;
        if (((pw >>> 25) & 7) === 5) break;
        if (cond !== 0xf && ((pw & 0x0ffffff0) === 0x012fff30 || (pw & 0x0ffffff0) === 0x012fff10)) break;
        if (cond === 0xf) continue;
        const op27_20 = (pw >>> 20) & 0xff;
        const rd = (pw >>> 12) & 0xf;
        // Unconditional MOV immediate (0x3A/0x3B) or MOVW (0x30)
        if (cond === 0xe && (op27_20 === 0x3a || op27_20 === 0x3b)) {
          if (rd >= 1 && rd <= 3 && !clobbered.has(rd) && regs[rd] === undefined) {
            const rot = ((pw >>> 8) & 0xf) * 2;
            const imm8 = pw & 0xff;
            regs[rd] = ((imm8 >>> rot) | (imm8 << (32 - rot))) >>> 0;
            clobbered.add(rd);
          }
          continue;
        }
        if (cond === 0xe && op27_20 === 0x30) {
          if (rd >= 1 && rd <= 3 && !clobbered.has(rd) && regs[rd] === undefined) {
            regs[rd] = (((pw >>> 4) & 0xf000) | (pw & 0xfff)) >>> 0;
            clobbered.add(rd);
          }
          continue;
        }
        // Detect any instruction that writes to r1..r3 (clobbers earlier immediates)
        const bits27_25 = (pw >>> 25) & 7;
        const rn = (pw >>> 16) & 0xf;
        if (bits27_25 === 0 || bits27_25 === 1) {
          // Data-processing / multiply / extra loads (TST/TEQ/CMP/CMN are op24_21 0x8..0xB with S=1 and do not write Rd)
          const op24_21 = (pw >>> 21) & 0xf;
          const op7_4 = (pw >>> 4) & 0xf;
          const isCmpOnly = (op24_21 >= 0x8 && op24_21 <= 0xb) && ((pw >>> 20) & 1) === 1 && (bits27_25 === 1 || ((pw & 0x90) !== 0x90));
          const isExtraLdSt = bits27_25 === 0 && (pw & 0x90) === 0x90 && op7_4 !== 9;
          // ARM32 LDRD has L(bit20)=0 and bits[7:4]=0xD (loads Rd and Rd+1); STRH (0xB) and STRD (0xF) are stores.
          const isLdrd = isExtraLdSt && ((pw >>> 20) & 1) === 0 && op7_4 === 0xd;
          const isExtraStore = isExtraLdSt && ((pw >>> 20) & 1) === 0 && !isLdrd;
          if (isLdrd) {
            if (rd >= 1 && rd <= 3) clobbered.add(rd);
            if (rd + 1 >= 1 && rd + 1 <= 3) clobbered.add(rd + 1);
          } else if (!isCmpOnly && !isExtraStore && rd >= 1 && rd <= 3) {
            clobbered.add(rd);
          }
          // Extra load/store post-index (P=0) or pre-index writeback (W=1) clobbers Rn
          if (isExtraLdSt && ((((pw >>> 24) & 1) === 0) || (((pw >>> 21) & 1) === 1)) && rn >= 1 && rn <= 3) {
            clobbered.add(rn);
          }
          // Multiply writes Rn (bits 19..16)
          if (bits27_25 === 0 && (pw & 0x0fc000f0) === 0x00000090) {
            if (rn >= 1 && rn <= 3) clobbered.add(rn);
          }
        } else if (bits27_25 === 2 || (bits27_25 === 3 && ((pw >>> 4) & 1) === 0)) {
          // LDR/LDRB (bit 20 === 1 writes Rd; STR has bit 20 === 0); P=0 or W=1 clobbers Rn
          if (((pw >>> 20) & 1) === 1 && rd >= 1 && rd <= 3) clobbered.add(rd);
          if (((((pw >>> 24) & 1) === 0) || (((pw >>> 21) & 1) === 1)) && rn >= 1 && rn <= 3) clobbered.add(rn);
        } else if (bits27_25 === 3 && ((pw >>> 4) & 1) === 1) {
          // ARM32 Media instructions (uxtb/uxth/ubfx/sbfx/bfc/bfi/etc.) write Rd
          if (rd >= 1 && rd <= 3) clobbered.add(rd);
        } else if (bits27_25 === 4) {
          // LDM writes every register in mask bits 0..15; LDM/STM with W=1 clobbers base Rn
          if (((pw >>> 20) & 1) === 1) {
            for (let r = 1; r <= 3; r++) if ((pw >>> r) & 1) clobbered.add(r);
          }
          if (((pw >>> 21) & 1) === 1 && rn >= 1 && rn <= 3) clobbered.add(rn);
        }
      }
      hits.push({ va, target: tgt, r1: regs[1], r2: regs[2], r3: regs[3] });
    }
  }
  return hits;
}

function readTsv(filePath) {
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

function writeTsv(filePath, headers, rows) {
  const esc = (v) => String(v ?? '').replace(/[\t\r\n]+/g, ' ');
  const out = [headers.join('\t')];
  for (const r of rows) out.push(headers.map((h) => esc(r[h])).join('\t'));
  fs.writeFileSync(filePath, out.join('\n') + '\n', 'utf8');
}

function loadRegTable(flatBuf) {
  const rd32 = (va) => flatBuf.readUInt32LE(va + FLAT_VA_BIAS);
  const byEm = new Map();
  for (let i = 0; i < REG_SLOT_COUNT; i++) {
    const o = REG_PAIRS_VA + FLAT_VA_BIAS + i * 8;
    const emId = flatBuf[o];
    const subId = flatBuf[o + 1];
    const slot = flatBuf.readUInt32LE(o + 4);
    const rfPtr = rd32(REG_FILES_VA + slot * 4);
    const f0 = rd32(rfPtr);
    const f1 = rd32(rfPtr + 4);
    const f2 = rd32(rfPtr + 8);
    const key = `em${String(emId).padStart(3, '0')}_${String(subId).padStart(2, '0')}`;
    const emidInt = (subId << 8) | emId;
    byEm.set(key, {
      em: key,
      emid: emidInt,
      regSlot: slot,
      f0: '0x' + f0.toString(16),
      f1: f1 === 0xffffffff ? 'none' : '0x' + f1.toString(16),
      f2: f2 === 0xffffffff ? 'none' : '0x' + f2.toString(16),
      hasTailRes: f1 !== 0xffffffff,
      hasSecondaryRes: f2 !== 0xffffffff,
    });
  }
  return byEm;
}

function loadPartsVisibleMap(partsVisPath) {
  const byEm = new Map();
  for (const r of readTsv(partsVisPath)) {
    const em = String(r.em || '').toLowerCase();
    const st = Number(r.state_index);
    const grp = Number(r.part_no);
    const on = Number(r.visible_groups);
    if (!byEm.has(em)) byEm.set(em, new Map());
    const emMap = byEm.get(em);
    if (!emMap.has(st)) emMap.set(st, new Map());
    emMap.get(st).set(grp, on);
  }
  return byEm;
}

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

function runExtraction(opts = {}) {
  const arcDir = resolveEnemyArcDirFromEnv(opts.arcDir);
  const flatPath = opts.flat || process.env.MHGU_FLAT || process.env.MHGU_FLAT_BIN || process.env.FLAT || null;
  const outDir = opts.out || process.env.MHGU_KB_OUT || process.env.MHGU_KB_OUT_DIR || null;
  const kbDir = opts.kbDir || process.env.MHGU_KB_DIR || null;

  if (!arcDir) throw new Error('Missing arcDir: pass --arc-dir <dir> or set MHGU_ARC_DIR / MHGU_ROMFS');
  if (!flatPath) throw new Error('Missing flat.bin: pass --flat <path> or set MHGU_FLAT');
  if (!outDir) throw new Error('Missing outDir: pass --out <dir> or set MHGU_KB_OUT');
  if (!fs.existsSync(arcDir)) throw new Error(`Missing arcDir: ${arcDir}`);
  if (!fs.existsSync(flatPath)) throw new Error(`Missing flat.bin: ${flatPath}`);
  fs.mkdirSync(outDir, { recursive: true });

  const flatBuf = fs.readFileSync(flatPath);
  const rd32 = (va) => flatBuf.readUInt32LE(va + FLAT_VA_BIAS);
  const regMap = loadRegTable(flatBuf);
  const partsVisMap = loadPartsVisibleMap(kbDir ? path.join(kbDir, 'gu-parts-visible.tsv') : null);

  // Class map from gu-em-shared-class.tsv + gu-l1-class-names.tsv
  const sharedClassRows = readTsv(kbDir ? path.join(kbDir, 'gu-em-shared-class.tsv') : null);
  const emToClass = new Map(sharedClassRows.map((r) => [r.em.toLowerCase(), r.class_reached]));
  const l1Rows = readTsv(kbDir ? path.join(kbDir, 'gu-l1-class-names.tsv') : null);
  const classInfo = new Map();
  const ctorList = [];
  for (const r of l1Rows) {
    const ctor = parseInt(r.ctor, 16);
    const vtable = parseInt(r.class_vtable, 16);
    if (!Number.isFinite(ctor) || !Number.isFinite(vtable)) continue;
    classInfo.set(r.class_name, { className: r.class_name, ctor, vtable });
    ctorList.push({ className: r.class_name, ctor });
  }
  ctorList.sort((a, b) => a.ctor - b.ctor);
  const classCodeEnd = new Map();
  for (let i = 0; i < ctorList.length; i++) {
    const cur = ctorList[i];
    const nextCtor = i + 1 < ctorList.length ? ctorList[i + 1].ctor : Math.min(cur.ctor + 0x20000, TEXT_END_VA);
    // Cap large gaps cleanly (e.g., last large monster before small monsters)
    classCodeEnd.set(cur.className, Math.min(nextCtor, cur.ctor + 0x40000));
  }

  // Roster names (en/zh) from neutral roster table
  const rosterRows = readTsv(opts.rosterPath || path.join(kbDir, 'gu-roster.tsv'));
  const rosterNames = new Map();
  for (const r of rosterRows) {
    const key = `${r.gu_em}_${r.gu_sub}`.toLowerCase();
    rosterNames.set(key, { en: r.gu_name_en || '', zh: r.gu_name_zhs || '' });
  }

  // Pre-scan ARM32 mechanics once per unique class (fast, single-threaded!)
  const classArmCache = new Map();
  const targetSet = new Set(Object.values(TARGET_FNS));
  const setVisOnly = new Set([TARGET_FNS.setPartsVisState]);

  for (const [clsName, info] of classInfo.entries()) {
    const codeStart = info.ctor;
    const codeEnd = classCodeEnd.get(clsName) || (codeStart + 0x10000);
    const vt132 = rd32(info.vtable + 132 * 4);
    const vt140 = rd32(info.vtable + 140 * 4);
    const vt141 = rd32(info.vtable + 141 * 4);
    const vt143 = rd32(info.vtable + 143 * 4);

    const hits = scanArm32CallSitesWithArgs(flatBuf, codeStart, codeEnd, targetSet, 12);
    const meatSwitches = hits.filter((h) => h.target === TARGET_FNS.meatSwitch);
    const meatResets = hits.filter((h) => h.target === TARGET_FNS.meatReset);
    const partsLossCalls = hits.filter((h) => h.target === TARGET_FNS.triggerPartsLoss);
    const shinyCalls = hits.filter((h) => h.target === TARGET_FNS.dropShiny);

    // Scan states called inside vt[132] (up to 0x600 bytes or next push {.., lr} after first 16B)
    const vt132States = [];
    if (vt132 && vt132 !== BASE_VT[132] && vt132 >= 0x1000 && vt132 < TEXT_END_VA) {
      let vt132End = Math.min(vt132 + 0x800, codeEnd);
      for (let va = vt132 + 16; va < vt132End; va += 4) {
        const w = rd32(va);
        // Function prologue push {..., lr}: 0xe92d4xxx
        if ((w & 0xfffff000) === 0xe92d4000) { vt132End = va; break; }
      }
      const visHits = scanArm32CallSitesWithArgs(flatBuf, vt132, vt132End, setVisOnly, 8);
      for (const vh of visHits) {
        if (vh.r1 !== undefined) vt132States.push(vh.r1);
      }
    }

    classArmCache.set(clsName, {
      className: clsName,
      codeStart: '0x' + codeStart.toString(16),
      codeEnd: '0x' + codeEnd.toString(16),
      vt132: '0x' + vt132.toString(16),
      vt132Custom: vt132 !== BASE_VT[132] && vt132 !== 0,
      vt132StatesCalled: [...new Set(vt132States)].sort((a, b) => a - b).join(','),
      vt140: '0x' + vt140.toString(16),
      vt140Custom: vt140 !== BASE_VT[140] && vt140 !== 0,
      vt141: '0x' + vt141.toString(16),
      vt141Custom: vt141 !== BASE_VT[141] && vt141 !== 0,
      vt143: '0x' + vt143.toString(16),
      vt143Custom: vt143 !== BASE_VT[143] && vt143 !== 0,
      babb8Sites: meatSwitches.map((h) => `0x${h.va.toString(16)}(dst=${h.r1 ?? '?'},src=${h.r2 ?? '?'})`).join(';'),
      babb8Count: meatSwitches.length,
      bab88Sites: meatResets.map((h) => `0x${h.va.toString(16)}(row=${h.r1 ?? '?'})`).join(';'),
      c2330Sites: partsLossCalls.map((h) => `0x${h.va.toString(16)}(slot=${h.r1 ?? '?'},j=${h.r3 ?? '?'})`).join(';'),
      c2330Count: partsLossCalls.length,
      ac0ecSites: shinyCalls.map((h) => `0x${h.va.toString(16)}`).join(';'),
    });
  }

  const arcFiles = fs.readdirSync(arcDir)
    .filter((f) => /^em\d{3}_\d{2}\.arc$/i.test(f))
    .sort();

  const dttunePartRows = [];
  const dttuneMeatRows = [];
  const dtbpartsRows = [];
  const bodydataRows = [];
  const modGeomRows = [];
  const modBreakPairRows = [];
  const dropHagiRows = [];
  const armRows = [];
  const summaryMonsters = [];

  for (const arcFile of arcFiles) {
    const em = arcFile.replace(/\.arc$/i, '').toLowerCase();
    const mId = em.match(/^em(\d{3})_(\d{2})$/);
    const emid = mId ? ((parseInt(mId[2], 10) << 8) | parseInt(mId[1], 10)) : -1;
    const isDeviant = mId ? parseInt(mId[2], 10) === 4 : false;
    const names = rosterNames.get(em) || { en: '', zh: '' };
    const arcPath = path.join(arcDir, arcFile);
    const arcBuf = fs.readFileSync(arcPath);
    const arc = readArc(arcBuf, arcFile);

    const reg = regMap.get(em) || { regSlot: -1, f0: 'none', f1: 'none', f2: 'none', hasTailRes: false, hasSecondaryRes: false };

    // 1) dttune
    let dtt = null;
    const dttE = arc.entries.find((e) => e.typeHash === T_DTTUNE && /_dttune$/i.test(e.name));
    if (dttE) {
      const buf = inflateEntry(arcBuf, dttE, `${arcFile}:${dttE.name}`);
      dtt = parseDttuneExact(buf, `${arcFile}:${dttE.name}`);
      for (const p of dtt.parts) {
        dttunePartRows.push({
          em, emid, name_en: names.en, name_zh: names.zh,
          base_hp: dtt.baseHp,
          extra_bytes_len: dtt.extraBytesLen,
          extra_bytes_hex: dtt.extraBytes.map((b) => b.toString(16).padStart(2, '0')).join(' '),
          meat_base_off: '0x' + dtt.meatBaseOff.toString(16),
          slot: p.slot,
          dura: p.dura,
          loss_count: p.lossCount,
          attr0: '0x' + p.attr0.toString(16).padStart(2, '0'),
          attr1: '0x' + p.attr1.toString(16).padStart(2, '0'),
          attr_desc: p.attrDesc,
          loss_dura: p.lossDura,
          kind: p.kind,
          kind_name: p.kindName,
          dttune_sha256: dtt.sha256.slice(0, 16),
        });
      }
      for (const lyr of dtt.layers) {
        for (let r = 0; r < lyr.rows.length; r++) {
          const row = lyr.rows[r];
          dttuneMeatRows.push({
            em, emid, layer: lyr.layer, row: r,
            offset: '0x' + row.offset.toString(16),
            cut: row.cut, impact: row.impact, shot: row.shot,
            fire: row.fire, water: row.water, ice: row.ice, thunder: row.thunder, dragon: row.dragon,
            ko: row.ko, pad: row.pad, form: row.form, diff_vs_l0: row.diffVsL0,
          });
        }
      }
    }

    // 2) dtbparts
    let dtp = null;
    const dtpE = arc.entries.find((e) => e.typeHash === T_DTBPARTS && /_dtbparts$/i.test(e.name));
    if (dtpE) {
      const buf = inflateEntry(arcBuf, dtpE, `${arcFile}:${dtpE.name}`);
      dtp = decodeDtp(buf, `${arcFile}:${dtpE.name}`);
      for (const bt of dtp.breakThresholds || []) {
        const slotDura = dtt?.parts[bt.partSlot]?.dura ?? 0;
        dtbpartsRows.push({
          em, emid, section: 'break_threshold',
          part_or_entity_id: bt.partSlot,
          val1_lr_or_carves: bt.threshLowHigh,
          val2_g_or_radius: bt.threshG,
          reward_or_tail: bt.rewardSlot,
          slot_dura: slotDura,
          total_dmg_g: slotDura * bt.threshG,
        });
      }
      for (const ce of dtp.carveEntities || []) {
        dtbpartsRows.push({
          em, emid, section: 'carve_entity',
          part_or_entity_id: ce.entityId,
          val1_lr_or_carves: ce.carveCount,
          val2_g_or_radius: Number(ce.radius.toFixed(1)),
          reward_or_tail: ce.tailBytes.map((b) => b.toString(16).padStart(2, '0')).join(' '),
          slot_dura: '',
          total_dmg_g: '',
        });
      }
    }

    // 3) bodydata
    let bdd = null;
    const bddE = arc.entries.find((e) => e.typeHash === T_BODYDATA && /_bodydata$/i.test(e.name));
    if (bddE) {
      const buf = inflateEntry(arcBuf, bddE, `${arcFile}:${bddE.name}`);
      bdd = parseBodydataExact(buf, `${arcFile}:${bddE.name}`);
      for (const rec of bdd.records) {
        bodydataRows.push({
          em, emid, rec_idx: rec.recIdx,
          pool_slot: rec.poolSlot,
          meat_row: rec.meatRow,
          jointA: rec.jointA,
          jointB: rec.jointB,
          shape_type: rec.shapeType,
          flags: '0x' + rec.flags.toString(16),
          sub_mask: '0x' + rec.subMask.toString(16),
          sub_desc: rec.subDesc,
          radius: rec.radius.toFixed(1),
          p0_x: rec.p0[0].toFixed(1), p0_y: rec.p0[1].toFixed(1), p0_z: rec.p0[2].toFixed(1),
          p1_x: rec.p1[0].toFixed(1), p1_y: rec.p1[1].toFixed(1), p1_z: rec.p1[2].toFixed(1),
          side_x: rec.sideX,
        });
      }
    }

    // 4) .mod geometry (main + secondary dropped entities)
    const modEntries = arc.entries.filter((e) => e.typeHash === T_MOD && /\\mod\\/i.test(e.name));
    const mainModE = modEntries.find((e) => new RegExp(`\\\\${em}$`, 'i').test(e.name)) || modEntries[0];
    const secondaryMods = modEntries.filter((e) => e !== mainModE);
    const visByGrp = new Map();

    for (const me of modEntries) {
      const role = me === mainModE ? 'main' : 'secondary';
      const modName = path.basename(me.name.replace(/\\/g, '/'));
      const mbuf = inflateEntry(arcBuf, me, `${arcFile}:${me.name}`);
      const res = inspectModGroupsVisible(mbuf, `${arcFile}:${modName}`);
      for (const g of res.groups) {
        if (role === 'main') visByGrp.set(g.group, g);
        const fmt1 = (x) => { const s = x.toFixed(1); return s === '-0.0' ? '0.0' : s; };
        modGeomRows.push({
          em, emid, mod_role: role, mod_name: modName,
          group_id: g.group,
          vis_meshes: g.visMeshes, shadow_meshes: g.shadowMeshes,
          vis_verts: g.visVerts, vis_tris: g.visTris,
          materials: g.materials,
          is_angry_overlay: g.isAngryOverlay ? 1 : 0,
          minX: fmt1(g.minX), maxX: fmt1(g.maxX),
          minY: fmt1(g.minY), maxY: fmt1(g.maxY),
          minZ: fmt1(g.minZ), maxZ: fmt1(g.maxZ),
          dx: fmt1(g.dx), dy: fmt1(g.dy), dz: fmt1(g.dz),
          side_x: g.sideX,
        });
      }
    }

    // 5) Pair gu-parts-visible transitions with visible .mod geometry
    const emVis = partsVisMap.get(em);
    const breakPairs = [];
    const angryStates = [];
    if (emVis) {
      const states = [...emVis.keys()].sort((a, b) => a - b);
      for (const st of states) {
        const m = emVis.get(st);
        const onAngry = [];
        for (const [grp, on] of m.entries()) {
          if (on === 1 && visByGrp.get(grp)?.isAngryOverlay) onAngry.push(grp);
        }
        if (onAngry.length) angryStates.push(`${st}:g${onAngry.join('+')}`);
      }
      for (let i = 0; i + 1 < states.length; i++) {
        const s0 = states[i], s1 = states[i + 1];
        const m0 = emVis.get(s0), m1 = emVis.get(s1);
        const turnedOff = [];
        const turnedOn = [];
        for (const grp of new Set([...m0.keys(), ...m1.keys()])) {
          const v0 = m0.get(grp) ?? -1, v1 = m1.get(grp) ?? -1;
          if (v0 === 1 && v1 === 0) turnedOff.push(grp);
          if (v0 === 0 && v1 === 1) turnedOn.push(grp);
        }
        const intactNonAngry = turnedOff.filter((g) => g >= 100 && !visByGrp.get(g)?.isAngryOverlay);
        const stumpNonAngry = turnedOn.filter((g) => !visByGrp.get(g)?.isAngryOverlay);
        if (intactNonAngry.length > 0) {
          for (const ig of intactNonAngry) {
            const igInfo = visByGrp.get(ig);
            const sg = stumpNonAngry[0];
            const sgInfo = sg !== undefined ? visByGrp.get(sg) : null;
            const isHalfTail = ig === 101 && igInfo && (igInfo.sideX === 'HALF_L(+X)' || igInfo.sideX === 'HALF_R(-X)');
            const pairRec = {
              em, emid,
              state_from: s0, state_to: s1,
              intact_grp: ig,
              intact_side_x: igInfo?.sideX || 'UNKNOWN',
              intact_z_range: igInfo ? `${igInfo.minZ.toFixed(0)}..${igInfo.maxZ.toFixed(0)}` : '',
              intact_dx: igInfo ? igInfo.dx.toFixed(1) : '',
              stump_grp: sg ?? '',
              stump_tris: sgInfo ? sgInfo.visTris : '',
              stump_min_dim_cm: sgInfo && sgInfo.visVerts > 0 ? Math.min(sgInfo.dx, sgInfo.dy, sgInfo.dz).toFixed(1) : '',
              is_half_tail: isHalfTail ? 1 : 0,
              note: isHalfTail ? 'HALF_TAIL_SEVER' : (igInfo?.minZ > 150 && (igInfo.sideX === 'L(+X)' || igInfo.sideX === 'R(-X)') ? `HEAD_SIDE_${igInfo.sideX}` : ''),
            };
            breakPairs.push(pairRec);
            modBreakPairRows.push(pairRec);
          }
        }
      }
    }

    // 6) hagi_s4 + dropped entities (fail-closed on corrupted hagi)
    const hagiS4E = arc.entries.find((e) => e.typeHash === T_HAGI && /\\hagi_s4_/i.test(e.name));
    let hagiTables = [];
    if (hagiS4E) {
      const hbuf = inflateEntry(arcBuf, hagiS4E, `${arcFile}:${hagiS4E.name}`);
      hagiTables = parseHagi(hbuf, `${arcFile}:${hagiS4E.name}`).tables;
    }
    const hagiSummary = hagiTables.map((t, idx) =>
      `t${idx}:` + t.map((x) => `${x.item}x${x.count}@${x.chance}%`).join(',')
    ).join(' | ');
    const secModNames = secondaryMods.map((e) => path.basename(e.name.replace(/\\/g, '/')));
    const dtpCarveStr = (dtp?.carveEntities || []).map((c) => `id${c.entityId}:${c.carveCount}x(r=${c.radius.toFixed(0)})`).join(';');

    dropHagiRows.push({
      em, emid, name_en: names.en, name_zh: names.zh,
      reg_slot: reg.regSlot,
      reg_f0: reg.f0,
      reg_f1_tail: reg.f1,
      reg_f2_secondary: reg.f2,
      arc_secondary_mods: secModNames.join(';'),
      dtp_carve_count: dtp?.carveEntities?.length ?? 0,
      dtp_carve_entities: dtpCarveStr,
      hagi_s4_table_count: hagiTables.length,
      hagi_s4_summary: hagiSummary,
    });

    // 7) ARM32 class mechanics
    const clsName = emToClass.get(em) || '';
    const arm = classArmCache.get(clsName) || null;
    armRows.push({
      em, emid, name_en: names.en, name_zh: names.zh,
      class_name: clsName,
      code_start: arm?.codeStart || '',
      code_end: arm?.codeEnd || '',
      vt132_parts_vis: arm?.vt132 || '',
      vt132_custom: arm?.vt132Custom ? 1 : 0,
      vt132_states_called: arm?.vt132StatesCalled || '',
      vt140_posture_gate: arm?.vt140 || '',
      vt140_custom: arm?.vt140Custom ? 1 : 0,
      vt141_can_partsloss: arm?.vt141 || '',
      vt141_custom: arm?.vt141Custom ? 1 : 0,
      vt143_heavy_flinch: arm?.vt143 || '',
      vt143_custom: arm?.vt143Custom ? 1 : 0,
      babb8_count: arm?.babb8Count ?? 0,
      babb8_meat_switch_sites: arm?.babb8Sites || '',
      bab88_meat_reset_sites: arm?.bab88Sites || '',
      c2330_count: arm?.c2330Count ?? 0,
      c2330_partsloss_sites: arm?.c2330Sites || '',
      ac0ec_shiny_drop_sites: arm?.ac0ecSites || '',
    });

    const specialLossSlots = (dtt?.parts || []).filter((p) => p.lossCount > 0 && p.lossDura !== 0xffff);
    const nonSlashLoss = specialLossSlots.filter((p) => p.attr0 !== 0x01);
    const l1ChangedRows = (dtt?.layers || []).slice(1).flatMap((l) => l.rows.filter((r) => r.form === 'values'));
    const bddTailHalf = bdd ? (() => {
      const tipRecs = bdd.records.filter((r) => r.subMask & 0x1);
      const sameJoint = tipRecs.length > 0 ? bdd.records.filter((r) => r.jointA === tipRecs[0].jointA && r.meatRow === tipRecs[0].meatRow && (r.subMask & 0x1) === 0) : [];
      return sameJoint.length > 0 && tipRecs.length > 0;
    })() : false;

    summaryMonsters.push({
      em, emid, isDeviant, name_en: names.en, name_zh: names.zh,
      className: clsName,
      baseHp: dtt?.baseHp ?? null,
      specialLossSlots: specialLossSlots.map((p) => ({ slot: p.slot, dura: p.dura, lossDura: p.lossDura, attr: p.attrDesc })),
      hasNonSlashPartsLoss: nonSlashLoss.length > 0,
      hasSecondaryDropMod: reg.hasSecondaryRes || secModNames.length >= 2,
      secondaryMods: secModNames,
      dtpCarveCount: dtp?.carveEntities?.length ?? 0,
      breakThresholds: (dtp?.breakThresholds || []).map((b) => ({
        slot: b.partSlot, threshG: b.threshG, dmgG: (dtt?.parts[b.partSlot]?.dura ?? 0) * b.threshG, reward: b.rewardSlot,
      })),
      meatLayerCount: dtt?.layers?.length ?? 0,
      meatL1ChangedRowCount: l1ChangedRows.length,
      angryOverlayStates: angryStates,
      halfTailMod: breakPairs.some((p) => p.is_half_tail === 1),
      halfTailBdd: bddTailHalf,
      headSideBreakOrder: breakPairs.filter((p) => p.note.startsWith('HEAD_SIDE_')).map((p) => `${p.state_from}->${p.state_to}:g${p.intact_grp}(${p.intact_side_x})`),
      vt140Custom: Boolean(arm?.vt140Custom),
      vt141Custom: Boolean(arm?.vt141Custom),
      vt143Custom: Boolean(arm?.vt143Custom),
      babb8Count: arm?.babb8Count ?? 0,
      babb8Sites: arm?.babb8Sites || '',
      c2330Sites: arm?.c2330Sites || '',
    });
  }

  writeTsv(path.join(outDir, 'gu-dttune-parts-all.tsv'), [
    'em', 'emid', 'name_en', 'name_zh', 'base_hp', 'extra_bytes_len', 'extra_bytes_hex', 'meat_base_off',
    'slot', 'dura', 'loss_count', 'attr0', 'attr1', 'attr_desc', 'loss_dura', 'kind', 'kind_name', 'dttune_sha256',
  ], dttunePartRows);

  writeTsv(path.join(outDir, 'gu-dttune-meat-layers-all.tsv'), [
    'em', 'emid', 'layer', 'row', 'offset', 'cut', 'impact', 'shot', 'fire', 'water', 'ice', 'thunder', 'dragon', 'ko', 'pad', 'form', 'diff_vs_l0',
  ], dttuneMeatRows);

  writeTsv(path.join(outDir, 'gu-dtbparts-all.tsv'), [
    'em', 'emid', 'section', 'part_or_entity_id', 'val1_lr_or_carves', 'val2_g_or_radius', 'reward_or_tail', 'slot_dura', 'total_dmg_g',
  ], dtbpartsRows);

  writeTsv(path.join(outDir, 'gu-bodydata-parts-all.tsv'), [
    'em', 'emid', 'rec_idx', 'pool_slot', 'meat_row', 'jointA', 'jointB', 'shape_type', 'flags', 'sub_mask', 'sub_desc',
    'radius', 'p0_x', 'p0_y', 'p0_z', 'p1_x', 'p1_y', 'p1_z', 'side_x',
  ], bodydataRows);

  writeTsv(path.join(outDir, 'gu-mod-break-geometry-all.tsv'), [
    'em', 'emid', 'mod_role', 'mod_name', 'group_id', 'vis_meshes', 'shadow_meshes', 'vis_verts', 'vis_tris',
    'materials', 'is_angry_overlay', 'minX', 'maxX', 'minY', 'maxY', 'minZ', 'maxZ', 'dx', 'dy', 'dz', 'side_x',
  ], modGeomRows);

  writeTsv(path.join(outDir, 'gu-mod-break-pairs-all.tsv'), [
    'em', 'emid', 'state_from', 'state_to', 'intact_grp', 'intact_side_x', 'intact_z_range', 'intact_dx',
    'stump_grp', 'stump_tris', 'stump_min_dim_cm', 'is_half_tail', 'note',
  ], modBreakPairRows);

  writeTsv(path.join(outDir, 'gu-dropped-entities-and-hagi-all.tsv'), [
    'em', 'emid', 'name_en', 'name_zh', 'reg_slot', 'reg_f0', 'reg_f1_tail', 'reg_f2_secondary',
    'arc_secondary_mods', 'dtp_carve_count', 'dtp_carve_entities', 'hagi_s4_table_count', 'hagi_s4_summary',
  ], dropHagiRows);

  writeTsv(path.join(outDir, 'gu-arm32-parts-mechanics-all.tsv'), [
    'em', 'emid', 'name_en', 'name_zh', 'class_name', 'code_start', 'code_end',
    'vt132_parts_vis', 'vt132_custom', 'vt132_states_called',
    'vt140_posture_gate', 'vt140_custom',
    'vt141_can_partsloss', 'vt141_custom',
    'vt143_heavy_flinch', 'vt143_custom',
    'babb8_count', 'babb8_meat_switch_sites', 'bab88_meat_reset_sites',
    'c2330_count', 'c2330_partsloss_sites', 'ac0ec_shiny_drop_sites',
  ], armRows);

  const summary = {
    generatedAt: new Date().toISOString(),
    arcCount: arcFiles.length,
    deviantCount: summaryMonsters.filter((m) => m.isDeviant).length,
    stats: {
      dttunePartRows: dttunePartRows.length,
      dttuneMeatRows: dttuneMeatRows.length,
      dtbpartsRows: dtbpartsRows.length,
      bodydataRows: bodydataRows.length,
      modGeomRows: modGeomRows.length,
      modBreakPairRows: modBreakPairRows.length,
      monstersWithSecondaryDropMod: summaryMonsters.filter((m) => m.hasSecondaryDropMod).map((m) => `${m.em}(${m.secondaryMods.join(',')})`),
      monstersWithNonSlashPartsLoss: summaryMonsters.filter((m) => m.hasNonSlashPartsLoss).map((m) => `${m.em}:${m.specialLossSlots.filter((s) => s.attr !== 'slash').map((s) => `s${s.slot}=${s.attr}/${s.lossDura}`).join(',')}`),
      monstersWithVt141Gate: summaryMonsters.filter((m) => m.vt141Custom).map((m) => `${m.em}(${m.className})`),
      monstersWithAngryOverlay: summaryMonsters.filter((m) => m.angryOverlayStates.length > 0).map((m) => `${m.em}:${m.angryOverlayStates.join(',')}`),
      monstersWithHalfTailMod: summaryMonsters.filter((m) => m.halfTailMod).map((m) => m.em),
      monstersWithMeatSwitches: summaryMonsters.filter((m) => m.babb8Count > 0).map((m) => `${m.em}(${m.className}:${m.babb8Count})`),
    },
    deviants: summaryMonsters.filter((m) => m.isDeviant),
    monsters: summaryMonsters,
  };
  fs.writeFileSync(path.join(outDir, 'gu-kb-summary-all137.json'), JSON.stringify(summary, null, 2), 'utf8');
  console.log(`EXTRACTED ${arcFiles.length} monsters -> ${outDir}`);
  console.log(`  Deviants: ${summary.deviantCount}`);
  console.log(`  Secondary drop .mod monsters (${summary.stats.monstersWithSecondaryDropMod.length}): ${summary.stats.monstersWithSecondaryDropMod.join(', ')}`);
  console.log(`  Non-slash PartsLoss (${summary.stats.monstersWithNonSlashPartsLoss.length}): ${summary.stats.monstersWithNonSlashPartsLoss.join(', ')}`);
  console.log(`  vt[141] custom gate (${summary.stats.monstersWithVt141Gate.length}): ${summary.stats.monstersWithVt141Gate.join(', ')}`);
  console.log(`  Half-tail .mod (${summary.stats.monstersWithHalfTailMod.length}): ${summary.stats.monstersWithHalfTailMod.join(', ')}`);
  console.log(`  Angry-overlay .mod states (${summary.stats.monstersWithAngryOverlay.length}): ${summary.stats.monstersWithAngryOverlay.slice(0, 12).join(', ')}${summary.stats.monstersWithAngryOverlay.length > 12 ? ' ...' : ''}`);
}

function runSelftest() {
  let pass = 0;
  const assert = (cond, msg) => {
    if (!cond) throw new Error(`SELFTEST FAIL: ${msg}`);
    pass++;
  };

  // 1. Synthetic dttune exact 0x3C 8x10B + extraBytes=3 + 2 meat layers + negative control
  const dtt = Buffer.alloc(0x8f + 160, 0);
  dtt.write('DTT\0', 0, 'latin1');
  dtt.writeUInt32LE(DTT_VERSION, 0x04);
  dtt[0x08] = 3; // extraBytesLen
  dtt.writeUInt32LE(5800, 0x38);
  // Slot 6: dura=150, lossCount=1, attr0=0x7e, attr1=0xff, lossDura=300, kind=1
  const s6 = 0x3c + 6 * 10;
  dtt.writeUInt16LE(150, s6); dtt.writeUInt16LE(1, s6 + 2); dtt[s6 + 4] = 0x7e; dtt[s6 + 5] = 0xff; dtt.writeUInt16LE(300, s6 + 6); dtt.writeUInt16LE(1, s6 + 8);
  dtt[0x8c] = 0x01; dtt[0x8d] = 0x7e; dtt[0x8e] = 0xff;
  // Purely synthetic hitzone values (zero retail monster rows embedded in public source)
  const synthL0Base = [42, 18, 31, 3, 12, 7, 11, 13, 100, 100];
  const synthL0Alt3 = [23, 27, 29, 14, 6, 9, 16, 2, 0, 100];
  const synthL0Alt7 = [33, 32, 39, 9, 6, 9, 11, 2, 0, 100];
  for (let r = 0; r < 8; r++) {
    const o0 = 0x8f + r * 10;
    const o1 = 0x8f + 80 + r * 10;
    const baseRow = r === 3 ? synthL0Alt3 : r === 7 ? synthL0Alt7 : synthL0Base;
    dtt.set(baseRow, o0);
    if (r === 1) {
      dtt.set([54, 24, 36, 3, 12, 7, 11, 13, 100, 100], o1);
    } else if (r === 7) {
      // Cross-row regression: L1[7] matches L0[3] but differs from L0[7] -> MUST classify as 'values', not 'copy-of-base'
      dtt.set(synthL0Alt3, o1);
    } else {
      dtt.set(baseRow, o1);
    }
  }
  const pd = parseDttuneExact(dtt, 'synth_dtt');
  assert(pd.baseHp === 5800 && pd.meatBaseOff === 0x8f, 'dttune baseHp & meatBaseOff');
  assert(pd.parts[6].dura === 150 && pd.parts[6].attrDesc === 'any_dmg' && pd.parts[6].lossDura === 300, 'dttune slot 6 exact 0x3C layout');
  assert(pd.layers.length === 2 && pd.layers[1].rows[1].form === 'values' && pd.layers[1].rows[1].diffVsL0 === 'cut:+12,impact:+6,shot:+5', 'dttune meat layer diff');
  assert(pd.layers[1].rows[7].form === 'values' && pd.layers[1].rows[7].diffVsL0 === 'cut:-10,impact:-5,shot:-10,fire:+5,thunder:+5', 'dttune L1[7]===L0[3]!=L0[7] stays values with exact diffVsL0');
  // 1b. Sparse L1 regression (synthetic zero-phys L1[2..5] + active L1[6..7], plus cut=250) + flag12=1 negative control
  const dttSparse = Buffer.from(dtt);
  dttSparse[0x12] = 0;
  for (let r = 2; r <= 5; r++) dttSparse.set([0, 0, 0, 0, 1, 2, 3, 4, 0, 100], 0x8f + 80 + r * 10);
  dttSparse.set([37, 33, 19, 1, 11, 14, 6, 4, 0, 100], 0x8f + 80 + 6 * 10);
  dttSparse.set([250, 240, 200, 11, 1, 2, 29, 3, 0, 0], 0x8f + 80 + 7 * 10);
  const pdSparse = parseDttuneExact(dttSparse, 'synth_dtt_sparse');
  assert(pdSparse.layers.length === 2 && pdSparse.layers[1].rows.length === 8 && pdSparse.layers[1].rows[6].cut === 37 && pdSparse.layers[1].rows[7].cut === 250, 'dttune sparse L1 & cut=250 preserved (0x578d4)');
  const dttNoL1 = Buffer.from(dttSparse);
  dttNoL1[0x12] = 1;
  const pdNoL1 = parseDttuneExact(dttNoL1, 'synth_dtt_nol1');
  assert(pdNoL1.layers.length === 1, 'dttune flag12=1 suppresses L1 per ARM32 0x578d4');
  let negDtt = false;
  try { parseDttuneExact(Buffer.from('BAD\0' + '0'.repeat(200)), 'neg_dtt'); } catch { negDtt = true; }
  assert(negDtt, 'dttune negative control rejects bad magic');
  const badVerDtt = Buffer.from(dtt); badVerDtt.writeUInt32LE(0xdeadbeef, 4);
  let negDttVer = false;
  try { parseDttuneExact(badVerDtt, 'neg_dtt_ver'); } catch { negDttVer = true; }
  assert(negDttVer, 'dttune negative control rejects bad version');
  // cut===0 in row 0 must NOT trigger offset shift
  const dttCut0 = Buffer.from(dtt); dttCut0[0x8f] = 0;
  const pdCut0 = parseDttuneExact(dttCut0, 'synth_cut0');
  assert(pdCut0.meatBaseOff === 0x8f && pdCut0.layers[0].rows[0].cut === 0, 'dttune cut=0 row 0 keeps exact 0x8C+extraBytesLen');
  // Truncated L1 when file[0x12]===0 must fail-closed
  let negTruncL1 = false;
  try { parseDttuneExact(dtt.subarray(0, 0x8f + 120), 'neg_trunc_l1'); } catch { negTruncL1 = true; }
  assert(negTruncL1, 'dttune negative control rejects truncated Layer 1 when file[0x12]=0');

  // 2. Synthetic dtbparts 0x4D header + Section 0 + Section 1 + Section 2 + negative control
  const dtp = Buffer.alloc(0x4d + 4 + 13 + 24, 0);
  dtp.write('DTP\0', 0, 'latin1');
  dtp.writeUInt32LE(0x01339ecb, 4);
  dtp[0x08] = 1; dtp[0x09] = 1; dtp[0x0a] = 2;
  dtp.set([6, 5, 5, 0], 0x4d); // slot 6, 5 flinches
  const sec2 = 0x4d + 4 + 13;
  dtp[sec2] = 0; dtp[sec2 + 1] = 3; dtp.writeFloatLE(410.0, sec2 + 4);
  dtp[sec2 + 12] = 2; dtp[sec2 + 13] = 1; dtp.writeFloatLE(200.0, sec2 + 16);
  const pdtp = decodeDtp(dtp, 'synth_dtp');
  assert(pdtp.breakThresholds.length === 1 && pdtp.breakThresholds[0].partSlot === 6 && pdtp.breakThresholds[0].threshG === 5, 'dtbparts section 0 decode');
  assert(pdtp.carveEntities.length === 2 && pdtp.carveEntities[1].entityId === 2 && pdtp.carveEntities[1].radius === 200, 'dtbparts section 2 decode');

  // 3. Synthetic BDD exact field mapping (o+6 meatRow, o+8 poolSlot, o+0x0c subMask) + negative controls
  const bdd = Buffer.alloc(16 + 44, 0);
  bdd.write('BDD\0', 0, 'latin1');
  bdd.writeUInt32LE(0x20110219, 4);
  bdd.writeUInt32LE(1, 8);
  bdd.writeInt16LE(145, 16 + 0);
  bdd[16 + 4] = 1; // capsule
  bdd[16 + 6] = 7; // meatRow = Tail Tip
  bdd[16 + 8] = 7; // poolSlot = Tail
  bdd.writeUInt32LE(0x0001, 16 + 0x0c); // tail sever bit
  bdd.writeFloatLE(64.0, 16 + 0x10);
  bdd.writeFloatLE(110.0, 16 + 0x14);
  bdd.writeFloatLE(90.0, 16 + 0x20);
  const pbdd = parseBodydataExact(bdd, 'synth_bdd');
  assert(pbdd.records[0].meatRow === 7 && pbdd.records[0].poolSlot === 7 && pbdd.records[0].subMask === 1 && pbdd.records[0].sideX === 'L(+X)', 'bodydata exact field mapping');
  let negBdd = false;
  try { parseBodydataExact(bdd.subarray(0, 20), 'neg_bdd'); } catch { negBdd = true; }
  assert(negBdd, 'bodydata negative control rejects truncation');
  const badVerBdd = Buffer.from(bdd); badVerBdd.writeUInt32LE(0x12345678, 4);
  let negBddVer = false;
  try { parseBodydataExact(badVerBdd, 'neg_bdd_ver'); } catch { negBddVer = true; }
  assert(negBddVer, 'bodydata negative control rejects bad version');
  let negBddTrail = false;
  try { parseBodydataExact(Buffer.concat([bdd, Buffer.alloc(10, 0)]), 'neg_bdd_trail'); } catch { negBddTrail = true; }
  assert(negBddTrail, 'bodydata negative control rejects trailing bytes');
  const badSentBdd = Buffer.concat([bdd, Buffer.alloc(44, 0)]); badSentBdd.writeInt16LE(5, 16 + 44);
  let negBddSent = false;
  try { parseBodydataExact(badSentBdd, 'neg_bdd_sent'); } catch { negBddSent = true; }
  assert(negBddSent, 'bodydata negative control rejects bad sentinel jointA');

  // 4. Shadow drawFlag + angry material helpers
  assert(isShadowDrawFlag(0xe4c0) && isShadowDrawFlag(0x0000) && !isShadowDrawFlag(0xefff), 'drawFlag shadow filter');
  assert(isAngryMaterial('XfB_0__m50_angry') && !isAngryMaterial('XfB_N__E_m00_body01'), 'angry material detector');

  // 5. Synthetic ARM32 BL + tail-call B + immediate args scanner
  const fakeFlat = Buffer.alloc(0x100 + 0x200, 0);
  // 0x100: mov r1, #1 (0xe3a01001)
  // 0x104: mov r2, #2 (0xe3a02002)
  // 0x108: bl  0x140  (off = (0x140 - 0x110)/4 = 0x0c -> 0xeb00000c)
  // 0x10c: mov r1, #3 (0xe3a01003)
  // 0x110: mov r2, #4 (0xe3a02004)
  // 0x114: b   0x140  (tail call! off = (0x140 - 0x11c)/4 = 0x09 -> 0xea000009)
  fakeFlat.writeUInt32LE(0xe3a01001, 0x100 + 0x100);
  fakeFlat.writeUInt32LE(0xe3a02002, 0x100 + 0x104);
  fakeFlat.writeUInt32LE(0xeb00000c, 0x100 + 0x108);
  fakeFlat.writeUInt32LE(0xe3a01003, 0x100 + 0x10c);
  fakeFlat.writeUInt32LE(0xe3a02004, 0x100 + 0x110);
  fakeFlat.writeUInt32LE(0xea000009, 0x100 + 0x114);
  const armHits = scanArm32CallSitesWithArgs(fakeFlat, 0x100, 0x140, new Set([0x140]), 8);
  assert(armHits.length === 2 && armHits[0].va === 0x108 && armHits[0].r1 === 1 && armHits[0].r2 === 2, 'ARM32 BL + immediate args scanner');
  assert(armHits[1].va === 0x114 && armHits[1].r1 === 3 && armHits[1].r2 === 4, 'ARM32 tail-call B + immediate args scanner');
  // 5b. Negative controls: clobbered registers (ldr, ldrd r0,r1, blx barrier, media uxtb, writeback ldr!) must NOT capture stale r1=7
  const clobFlat = Buffer.alloc(0x100 + 0x200, 0);
  clobFlat.writeUInt32LE(0xe3a01007, 0x100 + 0x100); // mov r1, #7
  clobFlat.writeUInt32LE(0xe5941008, 0x100 + 0x104); // ldr r1, [r4, #8]
  clobFlat.writeUInt32LE(0xeb000014, 0x100 + 0x108); // bl 0x160
  clobFlat.writeUInt32LE(0xe3a01007, 0x100 + 0x110); // mov r1, #7
  clobFlat.writeUInt32LE(0xe1c400d8, 0x100 + 0x114); // ldrd r0, r1, [r4, #8]
  clobFlat.writeUInt32LE(0xeb000010, 0x100 + 0x118); // bl 0x160
  clobFlat.writeUInt32LE(0xe3a01007, 0x100 + 0x120); // mov r1, #7
  clobFlat.writeUInt32LE(0xe12fff35, 0x100 + 0x124); // blx r5
  clobFlat.writeUInt32LE(0xeb00000c, 0x100 + 0x128); // bl 0x160
  clobFlat.writeUInt32LE(0xe3a01007, 0x100 + 0x130); // mov r1, #7
  clobFlat.writeUInt32LE(0xe6ef1070, 0x100 + 0x134); // uxtb r1, r0 (media op)
  clobFlat.writeUInt32LE(0xeb000008, 0x100 + 0x138); // bl 0x160
  clobFlat.writeUInt32LE(0xe3a01007, 0x100 + 0x140); // mov r1, #7
  clobFlat.writeUInt32LE(0xe5b10004, 0x100 + 0x144); // ldr r0, [r1, #4]! (writeback clobbers r1)
  clobFlat.writeUInt32LE(0xeb000004, 0x100 + 0x148); // bl 0x160
  const clobHits = scanArm32CallSitesWithArgs(clobFlat, 0x100, 0x160, new Set([0x160]), 8);
  assert(clobHits.length === 5 && clobHits[0].r1 === undefined, 'ARM32 scanner discards immediate clobbered by ldr');
  assert(clobHits[1].r1 === undefined, 'ARM32 scanner discards r1 clobbered by ldrd r0, r1');
  assert(clobHits[2].r1 === undefined, 'ARM32 scanner stops backward scan at blx r5');
  assert(clobHits[3].r1 === undefined, 'ARM32 scanner discards r1 clobbered by media uxtb');
  assert(clobHits[4].r1 === undefined, 'ARM32 scanner discards r1 clobbered by ldr writeback');
  // 6. Blunt/impact attr0=0x00 when lossCount>0 vs none when lossCount=0
  assert(fmtAttr(0x00, 0xff, 1) === 'impact' && fmtAttr(0x00, 0x00, 0) === 'none', 'attr0=0x00 impact vs unused');

  console.log(`SELFTEST PASSED (${pass}/${pass} checks, EXIT=0)`);
}

const USAGE_TEXT =
  'Usage:\n' +
  '  node MHGU/tools/mhgu/build-monster-parts-kb.mjs --selftest\n' +
  '  node MHGU/tools/mhgu/build-monster-parts-kb.mjs --run [--out <dir>] [--arc-dir <dir>] [--flat <path>] [--kb-dir <dir>]\n' +
  '  Env: MHGU_ARC_DIR or MHGU_ROMFS, MHGU_FLAT (or MHGU_FLAT_BIN / FLAT), MHGU_KB_OUT (or MHGU_KB_OUT_DIR), MHGU_KB_DIR (optional)';

function main(argv) {
  const opts = { selftest: false, run: false, out: null, arcDir: null, flat: null, kbDir: null };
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
    else if (a === '--out' || a === '--out-dir') { opts.out = nextVal(a, i); i++; }
    else if (a === '--arc-dir') { opts.arcDir = nextVal(a, i); i++; }
    else if (a === '--flat') { opts.flat = nextVal(a, i); i++; }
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
    const flat = opts.flat || process.env.MHGU_FLAT || process.env.MHGU_FLAT_BIN || process.env.FLAT || null;
    const out = opts.out || process.env.MHGU_KB_OUT || process.env.MHGU_KB_OUT_DIR || null;
    if (!arcDir || !flat || !out) {
      console.error(`ERROR: --run requires --arc-dir (or MHGU_ROMFS), --flat (or MHGU_FLAT), and --out (or MHGU_KB_OUT).\n${USAGE_TEXT}`);
      process.exit(2);
    }
    runExtraction({
      out,
      arcDir,
      flat,
      kbDir: opts.kbDir || process.env.MHGU_KB_DIR || null,
    });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { main(process.argv.slice(2)); } catch (e) { console.error(e.stack || e.message); process.exit(1); }
}
