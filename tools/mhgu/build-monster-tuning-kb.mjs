#!/usr/bin/env node
// SPDX-License-Identifier: MIT
/**
 * build-monster-tuning-kb.mjs
 *
 * MIT License — Clean-room MHGU binary schema parser & knowledge-base extractor
 * (zero embedded retail data; designed as an offline reference builder for
 * independent MHRS content mod development).
 *
 * Parses directly from local MHGU ROMFS enemy *.arc archives, main.140.flat.bin,
 * and optional mhgu.db cross-check database:
 *   1. gu-dtbase-all.tsv                 — rEnemyDtBase (0x59d9c3da, loader 0x538bc, 26 props 0x54028)
 *   2. gu-dttune-rage-exhaust-all.tsv    — rEnemyDtTune (0x48e8ac29, loader 0x57740) header, rage,
 *                                          exhaust/stamina, capture/limp, traps/flash, sense/AI, mount/pin
 *   3. gu-dttune-status-all.tsv          — rEnemyDtTune all 8 status blocks + mhgu.db cross-check
 *   4. gu-hyper-and-actiontune-all.tsv   — rEmDouMouKaData (0x1f149aec, XFS v0x10 loader 0x82fb14)
 *                                          and rFreeUseParam action_tune (0x496f8f22, FUP v2 loader 0x3cbb8c)
 *
 * Usage:
 *   node MHGU/tools/mhgu/build-monster-tuning-kb.mjs --selftest
 *   node MHGU/tools/mhgu/build-monster-tuning-kb.mjs --run [--out <dir>] [--arc-dir <dir>] [--flat <path>] [--db <path>]
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readArc, inflateEntry } from './arc.mjs';
import { parseXfs as parseXfsCanonical } from './lib/xfs.mjs';

const MHGU_REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export const T_DTBASE = 0x59d9c3da;
export const T_DTTUNE = 0x48e8ac29;
export const T_DOUMOUKA = 0x1f149aec;
export const T_FREEUSEPARAM = 0x496f8f22;

const DTB_VERSION = 0x15022601;
const DTT_VERSION = 0x0133a06c;
const XFS_VERSION = 0x0010;
const FUP_VERSION = 2;

const FLAT_VA_BIAS = 0x100;
const REG_PAIRS_VA = 0x01597ea4;
const REG_SLOT_COUNT = 137;

const DAMAGE_ON_BIT_LABELS = new Map([
  [0, 'bit0_0x1_small_special'],
  [1, 'bit1_0x2'],
  [2, 'bit2_0x4_sense_gate'],
  [3, 'bit3_0x8_burrow_gate'],
  [4, 'bit4_0x10_sonic_family'],
  [5, 'bit5_0x20_pitfall_vine_trap'],
  [6, 'bit6_0x40_shock_trap'],
  [10, 'bit10_0x400_binder_restraint'],
  [15, 'bit15_0x8000_binder_air_gate'],
  [18, 'bit18_0x40000_siege_restraint'],
  [19, 'bit19_0x80000_special_restraint'],
]);

const STATUS_SLOTS = [
  ['poison', 'poison_34'],
  ['sleep', 'sleep_38'],
  ['para', 'para_3C'],
  ['ko', 'ko_40'],
  ['exhaust', 'exhaust_44'],
  ['mount', 'mount_48'],
  ['jump', 'jump_4C'],
  ['blast', 'blast_54'],
];

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function fmtF(v) {
  if (!Number.isFinite(v)) return String(v);
  if (Object.is(v, -0)) return '0';
  if (Number.isInteger(v)) return String(v);
  return String(Number(v.toPrecision(6)));
}

function fmtVec3(v) {
  if (!v) return '';
  return `${fmtF(v[0])},${fmtF(v[1])},${fmtF(v[2])}`;
}

function cleanCell(v) {
  if (v === null || v === undefined) return '';
  return String(v).replace(/[\t\r\n]+/g, ' ');
}

function emToEmid(em) {
  let m = /^em(\d{3})_(\d{2})$/i.exec(em);
  if (m) return (parseInt(m[2], 10) << 8) | parseInt(m[1], 10);
  m = /^ems(\d{3})_(\d{2})$/i.exec(em);
  if (m) return 0x1000 | (parseInt(m[2], 10) << 8) | parseInt(m[1], 10);
  return -1;
}

function emidToEm(emid) {
  const isSmall = (emid & 0x1000) !== 0;
  const sub = (emid >>> 8) & 0x0f;
  const id = emid & 0xff;
  return `${isSmall ? 'ems' : 'em'}${String(id).padStart(3, '0')}_${String(sub).padStart(2, '0')}`;
}

export function decodeDamageOnBit(mask) {
  const bits = [];
  for (let b = 0; b < 32; b++) {
    if (((mask >>> b) & 1) !== 0) {
      bits.push(DAMAGE_ON_BIT_LABELS.get(b) || `bit${b}_0x${((1 << b) >>> 0).toString(16)}`);
    }
  }
  return bits;
}

function assertRange(buf, pos, need, label, ctx) {
  if (pos < 0 || need < 0 || pos + need > buf.length) {
    throw new Error(`${label}: out of bounds reading ${need}B at 0x${pos.toString(16)} (${ctx}, len=${buf.length})`);
  }
}

/**
 * Parse MHGU rEnemyDtBase (type 0x59d9c3da) strictly per ARM32 loader 0x538bc..0x53e9c
 * and property registration table 0x54028..0x54c70. Fail-closed on magic/version/EOF.
 */
export function parseDtBase(buf, label = '<dtbase>') {
  if (!Buffer.isBuffer(buf) || buf.length < 0x36) {
    throw new Error(`${label}: too small (${buf ? buf.length : 0} B)`);
  }
  const magic = buf.toString('latin1', 0, 4);
  if (magic !== 'DTB\0') throw new Error(`${label}: bad magic ${JSON.stringify(magic)}`);
  const version = buf.readUInt32LE(4);
  if (version !== DTB_VERSION) {
    throw new Error(`${label}: unsupported DTB version 0x${version.toString(16)} (expected 0x${DTB_VERSION.toString(16)})`);
  }

  let pos = 8;
  const flags13 = [...buf.subarray(pos, pos + 13)]; // obj+0xBC..0xC8
  pos += 13;

  const baseScale = buf.readFloatLE(pos); pos += 4;       // obj+0x64 BaseScale
  const size = buf[pos++];                                 // obj+0x68 Size
  const rank = buf[pos++];                                 // obj+0x69 Rank
  const nando = buf[pos++];                                // obj+0x6A Nando
  const spDieDamageType = buf[pos++];                      // obj+0x6B SpDieDamageType
  const damageOnBit = buf.readUInt32LE(pos); pos += 4;     // obj+0x6C DamageOnBit
  const u8_B8 = buf[pos++];                                // obj+0xB8 (unregistered u8)

  // obj+0x98..0xAB (5 x f32): verified at 0x54a58..0x54c28
  const flyOfs = buf.readFloatLE(pos); pos += 4;           // +0x98 FlyOfs
  const swimTopOfs = buf.readFloatLE(pos); pos += 4;       // +0x9C SwimTopOfs
  const swimBottomOfs = buf.readFloatLE(pos); pos += 4;    // +0xA0 SwimBottomOfs
  const tenjoOfs = buf.readFloatLE(pos); pos += 4;         // +0xA4 TenjoOfs
  const moguriBaseOfs = buf.readFloatLE(pos); pos += 4;    // +0xA8 MoguriBaseOfs

  const f = (objOff) => flags13[objOff - 0xbc];
  const take = (n, ctx) => {
    assertRange(buf, pos, n, label, ctx);
    const s = buf.subarray(pos, pos + n);
    pos += n;
    return s;
  };

  // Exact sequential order verified in 0x53b28..0x53e84:
  let dropData = null; // s8 at [obj+0x94] (0x54338..0x54348, prop type 8 = s8)
  if (f(0xc8) !== 0) {
    dropData = take(1, 'dropData_94').readInt8(0);
  }

  let blk84Rows = null; // f(0xC5) x 52 B -> [obj+0x84] (0x712a4)
  if (f(0xc5) > 0) {
    const n = f(0xc5);
    const raw = take(n * 52, 'blk84_rows');
    blk84Rows = [];
    for (let i = 0; i < n; i++) {
      const o = i * 52;
      blk84Rows.push({
        u32_0: raw.readUInt32LE(o),
        vec0: [raw.readFloatLE(o + 4), raw.readFloatLE(o + 8), raw.readFloatLE(o + 12)],
        vec1: [raw.readFloatLE(o + 16), raw.readFloatLE(o + 20), raw.readFloatLE(o + 24)],
        vec2: [raw.readFloatLE(o + 28), raw.readFloatLE(o + 32), raw.readFloatLE(o + 36)],
        vec3: [raw.readFloatLE(o + 40), raw.readFloatLE(o + 44), raw.readFloatLE(o + 48)],
      });
    }
  }

  let pushHit = null; // 52 B -> [obj+0x88] (0x54868..0x549e8)
  if (f(0xc6) !== 0) {
    const raw = take(52, 'pushHit_88');
    pushHit = {
      standOfs: [raw.readFloatLE(0), raw.readFloatLE(4), raw.readFloatLE(8)],
      flyOfs: [raw.readFloatLE(12), raw.readFloatLE(16), raw.readFloatLE(20)],
      kabeOfs: [raw.readFloatLE(24), raw.readFloatLE(28), raw.readFloatLE(32)],
      unk36_f32: [raw.readFloatLE(36), raw.readFloatLE(40), raw.readFloatLE(44)],
      radius: raw.readFloatLE(48),
    };
  }

  let saka = null; // 64 B -> [obj+0x74] (0x54428..0x54698)
  if (f(0xc3) !== 0) {
    const raw = take(64, 'sakaPos_74');
    saka = {
      sakaType: raw[0],
      pos0: [raw.readFloatLE(4), raw.readFloatLE(8), raw.readFloatLE(12)],
      pos1: [raw.readFloatLE(16), raw.readFloatLE(20), raw.readFloatLE(24)],
      pos2: [raw.readFloatLE(28), raw.readFloatLE(32), raw.readFloatLE(36)],
      pos3: [raw.readFloatLE(40), raw.readFloatLE(44), raw.readFloatLE(48)],
      hokanSpeed: raw[52],
    };
  }

  let jointRot = null; // 12 B -> [obj+0x78] (0x54700..0x54804)
  if (f(0xc4) !== 0) {
    const raw = take(12, 'jointRot_78');
    jointRot = {
      joint: raw.readUInt32LE(0),
      rotRate: raw.readFloatLE(4),
      rotSpeed: raw.readFloatLE(8),
    };
  }

  let blk8C = null; // 4 B -> [obj+0x8C] (0x71304)
  if (f(0xc7) !== 0) {
    const raw = take(4, 'blk8C_4B');
    blk8C = [raw.readUInt16LE(0), raw.readUInt16LE(2)];
  }

  let blk80Cnt = 0; // f(0xBE) x 28 B -> [obj+0x80] (0x713b4)
  if (f(0xbe) !== 0) {
    blk80Cnt = f(0xbe);
    take(blk80Cnt * 28, 'blk80_28B');
  }

  let blk70 = null; // f(0xBC) x 2 B -> [obj+0x70] (+0x01 = DamageSel at 0x543bc)
  if (f(0xbc) !== 0) {
    const n = f(0xbc);
    const raw = take(n * 2, 'blk70_2B');
    const u16s = [];
    for (let i = 0; i < n; i++) u16s.push(raw.readUInt16LE(i * 2));
    blk70 = { count: n, damageSel: raw[1], u16s };
  }

  let blkACCnt = 0; // f(0xC0) x 28 B -> [obj+0xAC] (0x713dc)
  if (f(0xc0) !== 0) {
    blkACCnt = f(0xc0);
    take(blkACCnt * 28, 'blkAC_28B');
  }

  let blkB0Cnt = 0; // f(0xC1) x 32 B -> [obj+0xB0] (0x71404)
  if (f(0xc1) !== 0) {
    blkB0Cnt = f(0xc1);
    take(blkB0Cnt * 32, 'blkB0_32B');
  }

  let blk90 = null; // f(0xBF) x 2 B -> [obj+0x90] (0x71320)
  if (f(0xbf) !== 0) {
    const n = f(0xbf);
    const raw = take(n * 2, 'blk90_2B');
    const vals = [];
    for (let i = 0; i < n; i++) vals.push(raw.readUInt16LE(i * 2));
    blk90 = vals;
  }

  let blkB4 = null; // f(0xC2) x 2 B -> [obj+0xB4]
  if (f(0xc2) !== 0) {
    const n = f(0xc2);
    const raw = take(n * 2, 'blkB4_2B');
    const vals = [];
    for (let i = 0; i < n; i++) vals.push(raw.readUInt16LE(i * 2));
    blkB4 = vals;
  }

  let blk7CGroups = []; // f(0xBD) groups: u32 cnt, cnt x 44B, u8, 3 x f32 -> [obj+0x7C]
  if (f(0xbd) !== 0) {
    for (let i = 0; i < f(0xbd); i++) {
      const cnt = take(4, `blk7C[${i}].cnt`).readUInt32LE(0);
      take(cnt * 44, `blk7C[${i}].items`);
      const tail = take(13, `blk7C[${i}].tail`);
      blk7CGroups.push({
        cnt,
        b4: tail[0],
        f3: [tail.readFloatLE(1), tail.readFloatLE(5), tail.readFloatLE(9)],
      });
    }
  }

  if (pos !== buf.length) {
    throw new Error(`${label}: trailing bytes after DTB stream (pos=${pos}, len=${buf.length})`);
  }

  return {
    version,
    bytes: buf.length,
    flags13,
    baseScale,
    size,
    rank,
    nando,
    spDieDamageType,
    damageOnBit,
    damageOnBitFlags: decodeDamageOnBit(damageOnBit),
    u8_B8,
    flyOfs,
    swimTopOfs,
    swimBottomOfs,
    tenjoOfs,
    moguriBaseOfs,
    dropData,
    blk84Rows,
    pushHit,
    saka,
    jointRot,
    blk8C,
    blk80Cnt,
    blk70,
    blkACCnt,
    blkB0Cnt,
    blk90,
    blkB4,
    blk7CGroups,
  };
}

function decodeStatusBlock(raw, off, kind) {
  const initial = raw.readUInt16LE(0);
  const decayAF = raw.readUInt16LE(2);
  const decayB = raw.readUInt16LE(4);
  const durF = raw.readUInt16LE(6);
  const increase = raw.readUInt16LE(8);
  const max = raw.readUInt16LE(10);
  const out = { off, initial, decayAF, decayB, durF, increase, max };
  if (kind === 'poison') {
    out.tickDmg = raw.readUInt16LE(12);
    out.tickIntervalF = raw.readUInt16LE(14);
    out.totalDmg = out.tickIntervalF > 0 ? Math.floor(durF / out.tickIntervalF) * out.tickDmg : 0;
  } else if (kind === 'blast') {
    out.blastDmg = raw.readUInt16LE(12);
  }
  return out;
}

/**
 * Parse MHGU rEnemyDtTune (type 0x48e8ac29) strictly per ARM32 loader 0x57740..0x587ac.
 * Count bytes hdr[0..9] (obj+0xF8..0x101) read when > 0.
 * Presence flags hdr[10..44] (obj+0x102..0x124) are INVERTED: 0 = PRESENT, non-zero = ABSENT.
 * Fail-closed on magic/version/bounds/EOF.
 */
export function parseDtTune(buf, label = '<dttune>') {
  if (!Buffer.isBuffer(buf) || buf.length < 0x38 + 4 + 80 + 80 + 20) {
    throw new Error(`${label}: too small (${buf ? buf.length : 0} B)`);
  }
  const magic = buf.toString('latin1', 0, 4);
  if (magic !== 'DTT\0') throw new Error(`${label}: bad magic ${JSON.stringify(magic)}`);
  const version = buf.readUInt32LE(4);
  if (version !== DTT_VERSION) {
    throw new Error(`${label}: unsupported DTT version 0x${version.toString(16)} (expected 0x${DTT_VERSION.toString(16)})`);
  }

  const hdr = [...buf.subarray(8, 0x38)]; // 48B: [0..44]=obj+0xF8..0x124, [45..47]=pad
  const h = (objOff) => hdr[objOff - 0xf8];
  let pos = 0x38;
  const take = (n, ctx) => {
    assertRange(buf, pos, n, label, ctx);
    const s = buf.subarray(pos, pos + n);
    pos += n;
    return s;
  };

  const baseHp = take(4, 'baseHp').readUInt32LE(0);      // dtt+0x00
  const partsRaw = take(80, 'parts80');                  // dtt+0x04
  const extraBytes = h(0xf8) > 0 ? [...take(h(0xf8), 'extraBytes')] : []; // dtt+0x08
  const meat0Off = pos;
  const meat0Raw = take(80, 'meat0');                    // dtt+0x0C
  const meat1Off = h(0x102) === 0 ? pos : null;
  const meat1Raw = h(0x102) === 0 ? take(80, 'meat1') : null; // dtt+0x10

  // dtt+0x14: sense/spotting entries (32 B each; 0x71144 -> 0xc3144)
  const sense = [];
  if (h(0xf9) > 0) {
    const raw = take(h(0xf9) * 32, 'sense_14');
    for (let i = 0; i < h(0xf9); i++) {
      const o = i * 32;
      sense.push({
        type: raw.readUInt32LE(o),
        unk4: raw.readUInt32LE(o + 4),
        ranges: [raw.readFloatLE(o + 8), raw.readFloatLE(o + 12), raw.readFloatLE(o + 16), raw.readFloatLE(o + 20)],
        anglesDeg: [
          raw.readUInt16LE(o + 24) * 360 / 65536,
          raw.readUInt16LE(o + 26) * 360 / 65536,
          raw.readUInt16LE(o + 28) * 360 / 65536,
          raw.readUInt16LE(o + 30) * 360 / 65536,
        ],
      });
    }
  }

  // dtt+0x18: AI distance bands (16 B = 4 x f32; 0x71164 -> 0x8e144)
  const aiDist = [];
  if (h(0xfa) > 0) {
    const raw = take(h(0xfa) * 16, 'aiDist_18');
    for (let i = 0; i < h(0xfa); i++) {
      const o = i * 16;
      aiDist.push([raw.readFloatLE(o), raw.readFloatLE(o + 4), raw.readFloatLE(o + 8), raw.readFloatLE(o + 12)]);
    }
  }

  // dtt+0x1C: AI distance offsets (12 B = vec3; 0x71190 -> 0x8e144)
  const aiDistOfs = [];
  if (h(0xfb) > 0) {
    const raw = take(h(0xfb) * 12, 'aiDistOfs_1C');
    for (let i = 0; i < h(0xfb); i++) {
      const o = i * 12;
      aiDistOfs.push([raw.readFloatLE(o), raw.readFloatLE(o + 4), raw.readFloatLE(o + 8)]);
    }
  }

  // dtt+0x20: Hate/aggro table 1 (0xbadac)
  let hate1 = null;
  if (h(0x103) === 0) {
    hate1 = {
      sub0_16B: h(0x104) === 0 ? take(16, 'hate1_sub0') : null,
      sub1_28B: h(0x105) === 0 ? take(28, 'hate1_sub1') : null,
    };
  }

  // dtt+0x24: Hate/aggro table 2 (0xbbf98)
  let hate2 = null;
  if (h(0x106) === 0) {
    hate2 = { g0: null, g1: null, g2: null };
    if (h(0x107) === 0) {
      hate2.g0 = {
        s0_16B: h(0x108) === 0 ? take(16, 'hate2_g0_s0') : null,
        s1_32B: h(0x109) === 0 ? take(32, 'hate2_g0_s1') : null,
        s2_40B: h(0x10a) === 0 ? take(40, 'hate2_g0_s2') : null,
      };
    }
    if (h(0x10b) === 0) {
      hate2.g1 = {
        s0_16B: h(0x10c) === 0 ? take(16, 'hate2_g1_s0') : null,
        s1_32B: h(0x10d) === 0 ? take(32, 'hate2_g1_s1') : null,
        s2_32B: h(0x10e) === 0 ? take(32, 'hate2_g1_s2') : null,
      };
    }
    if (h(0x10f) === 0) {
      hate2.g2 = {
        s0_16B: h(0x110) === 0 ? take(16, 'hate2_g2_s0') : null,
        s1_32B: h(0x111) === 0 ? take(32, 'hate2_g2_s1') : null,
      };
    }
  }

  // dtt+0x28: Rage table (124 B; 0xbcc04, 0xbcefc, 0xb0b84, 0xc0528)
  let rage = null;
  if (h(0x112) === 0) {
    const off = pos;
    const raw = take(124, 'rage_28');
    const hpMults = [];
    for (let i = 0; i < 10; i++) hpMults.push(raw.readFloatLE(0x10 + i * 4));
    const deviantLvlMults = [];
    for (let i = 0; i < 17; i++) deviantLvlMults.push(raw.readFloatLE(0x38 + i * 4));
    rage = {
      off,
      threshold: raw.readInt16LE(0),
      durF: raw.readInt16LE(2),
      speedMult: raw.readFloatLE(4),
      atkMult: raw.readFloatLE(8),
      defMult: raw.readFloatLE(12),
      hpMults,
      deviantLvlMults,
    };
  }

  // dtt+0x2C: Motion speed multiplier when [status+0x5cdc]==2 (4 B f32; 0xafd7c..0xafd84)
  let speedMultState5cdc2 = null;
  if (h(0x113) === 0) {
    speedMultState5cdc2 = take(4, 'speedMult_2C').readFloatLE(0);
  }

  // dtt+0x30: Exhaust & stamina action-drain table (0x711e8, 0xbd184, 0x82cd4, 0x755b4)
  let exhaust = null;
  if (h(0xfc) !== 0) {
    const off = pos;
    const durF = take(2, 'exhaust_durF').readInt16LE(0);
    const rankLists = [];
    for (let k = 0; k < h(0xfd); k++) {
      const cnt = take(4, `exhaust_list[${k}].cnt`).readUInt32LE(0);
      const staminaVal = take(2, `exhaust_list[${k}].stamina`).readUInt16LE(0);
      const rawVals = take(cnt * 2, `exhaust_list[${k}].vals`);
      const vals = [];
      for (let j = 0; j < cnt; j++) vals.push(rawVals.readUInt16LE(j * 2));
      rankLists.push({ cnt, staminaVal, vals });
    }
    const actionDrains = [];
    if (h(0xfe) > 0) {
      const rawDrains = take(h(0xfe) * 4, 'exhaust_actionDrains');
      for (let k = 0; k < h(0xfe); k++) {
        const o = k * 4;
        actionDrains.push({
          actionStatus: rawDrains[o],
          actionNo: rawDrains[o + 1],
          staminaDelta: rawDrains.readInt16LE(o + 2),
        });
      }
    }
    exhaust = { off, durF, rankLists, actionDrains };
  }

  // dtt+0x34..0x4C, 0x50 (capture), 0x54 (blast)
  const status = {};
  status.poison_34 = h(0x114) === 0 ? decodeStatusBlock(take(16, 'poison_34'), pos - 16, 'poison') : null;
  status.sleep_38 = h(0x115) === 0 ? decodeStatusBlock(take(12, 'sleep_38'), pos - 12, 'sleep') : null;
  status.para_3C = h(0x116) === 0 ? decodeStatusBlock(take(12, 'para_3C'), pos - 12, 'para') : null;
  status.ko_40 = h(0x117) === 0 ? decodeStatusBlock(take(12, 'ko_40'), pos - 12, 'ko') : null;
  status.exhaust_44 = h(0x118) === 0 ? decodeStatusBlock(take(12, 'exhaust_44'), pos - 12, 'exhaust') : null;
  status.mount_48 = h(0x119) === 0 ? decodeStatusBlock(take(12, 'mount_48'), pos - 12, 'mount') : null;
  status.jump_4C = h(0x11a) === 0 ? decodeStatusBlock(take(12, 'jump_4C'), pos - 12, 'jump') : null;

  // dtt+0x50: Capture & limping table (12 B; 0xa380c, 0xbee80, 0xbeecc, 0x81b2c)
  let capture = null;
  if (h(0x11b) === 0) {
    const off = pos;
    const raw = take(12, 'capture_50');
    const tranqThresh = raw.readUInt16LE(0);
    const limpPcts = [];
    const capturePcts = [];
    for (let r = 0; r < 5; r++) {
      limpPcts.push(raw.readInt8(2 + r * 2));
      capturePcts.push(raw.readInt8(2 + r * 2 + 1));
    }
    capture = {
      off,
      tranqThresh,
      capturable: tranqThresh !== 0xffff && capturePcts.some(v => v >= 0),
      limpPcts,
      capturePcts,
    };
  }

  status.blast_54 = h(0x11c) === 0 ? decodeStatusBlock(take(14, 'blast_54'), pos - 14, 'blast') : null;

  // dtt+0x58: Trap & flash durations (up to 4 x 6B {s16 normal, s16 enraged, s16 exhausted}; 0xa1b44, 0xc0654)
  const readDurTriple = (ctx) => {
    const raw = take(6, ctx);
    return { normal: raw.readInt16LE(0), enraged: raw.readInt16LE(2), exhausted: raw.readInt16LE(4) };
  };
  let trapsFlash = null;
  if (h(0x11d) === 0) {
    trapsFlash = {
      pitfall: h(0x11e) === 0 ? readDurTriple('trap_s0_pitfall') : null,
      flash: h(0x11f) === 0 ? readDurTriple('trap_s1_flash') : null,
      shock: h(0x120) === 0 ? readDurTriple('trap_s2_shock') : null,
      special3: h(0x121) === 0 ? readDurTriple('trap_s3_special') : null,
    };
  }

  // dtt+0x64..0x6C: Mount / ride tables (0xb1a2c, 0xb18f8, 0xb1b44)
  const mountActCnt = h(0xff);
  if (mountActCnt > 0) take(mountActCnt * 24, 'mount_64');
  const hasMountSeat144 = h(0x122) === 0;
  if (hasMountSeat144) take(144, 'mount_68');
  const hasMountTune12 = h(0x123) === 0;
  if (hasMountTune12) take(12, 'mount_6C');

  // dtt+0x70 / dtt+0x74: Hunter / Prowler pin tables (36 B each; 0xc82a0 reads +0x20 f32 pinMax)
  const pinHunter = [];
  if (h(0x100) > 0) {
    const raw = take(h(0x100) * 36, 'pinHunter_70');
    for (let i = 0; i < h(0x100); i++) {
      pinHunter.push({ pinMax: raw.readFloatLE(i * 36 + 0x20) });
    }
  }
  const pinProwler = [];
  if (h(0x101) > 0) {
    const raw = take(h(0x101) * 36, 'pinProwler_74');
    for (let i = 0; i < h(0x101); i++) {
      pinProwler.push({ pinMax: raw.readFloatLE(i * 36 + 0x20) });
    }
  }

  // dtt+0x78: Rage 2 / super-rage table (128 B; 0xbcfc0, 0xbcecc)
  let rage2 = null;
  if (h(0x124) === 0) {
    const off = pos;
    const raw = take(128, 'rage2_78');
    rage2 = {
      off,
      threshold: raw.readInt16LE(0),
      durF: raw.readInt16LE(2),
      speedMult: raw.readFloatLE(4),
      atkMult: raw.readFloatLE(8),
      defMult: raw.readFloatLE(12),
    };
  }

  // dtt+0x7C..0x8C: 5 trailing scalars (20 B)
  const tailRaw = take(20, 'tail5_7C');
  const tail5 = {
    f32_7C: tailRaw.readFloatLE(0),   // 0x112c3d0
    f32_80: tailRaw.readFloatLE(4),   // 0x67d10
    f32_84: tailRaw.readFloatLE(8),   // 0xc8b48
    u32_88: tailRaw.readUInt32LE(12),
    u32_8C: tailRaw.readUInt32LE(16), // 0x99760 (x1.5 if rank>=2)
  };

  if (pos !== buf.length) {
    throw new Error(`${label}: trailing bytes after DTT stream (pos=${pos}, len=${buf.length})`);
  }

  return {
    version,
    bytes: buf.length,
    hdr,
    hdrCountsHex: Buffer.from(hdr.slice(0, 10)).toString('hex'),
    hdrFlagsHex: Buffer.from(hdr.slice(10, 45)).toString('hex'),
    hdrPad3: hdr.slice(45, 48),
    baseHp,
    partsRawLen: partsRaw.length,
    extraBytes,
    meat0Off,
    meat1Off,
    hasMeat1: meat1Raw !== null,
    sense,
    aiDist,
    aiDistOfs,
    hate1,
    hate2,
    rage,
    speedMultState5cdc2,
    exhaust,
    status,
    capture,
    trapsFlash,
    mountActCnt,
    hasMountSeat144,
    hasMountTune12,
    pinHunter,
    pinProwler,
    rage2,
    tail5,
  };
}

/**
 * Parse MT Framework XFS v0x10 binary (loader 0x82fb14..0x8307bc) via shared canonical parser.
 * Supports type 0x14 (16 B MtVector4, 0x08302f8), classIdx === 0x7fff NULL sentinel, and strict EOF.
 */
export function parseXfs(buf, label = '<xfs>') {
  return parseXfsCanonical(buf, label, { arrayMode: 'compact', stringEncoding: 'latin1' });
}

export function summarizeDouMouKa(xfs) {
  const root = xfs.root || {};
  const data = root.mpData || {};
  const pcArr = data.mPartsChangeData?.mpPcElements?.mpArray || [];
  const paArr = data.mPartsAuraData?.mpPaElements?.mpArray || [];
  const actGroups = data.mModifyData?.mpActionElements?.mpArray || [];
  const shlGroups = data.mModifyData?.mpShellElements?.mpArray || [];

  const pcSummary = pcArr.map(e => `${fmtF(e.PartsChangeHpRate)}@${e.PartsChangeActSt}:${e.PartsChangeActNo}`).join(';');
  const paSummary = paArr.map(e => {
    const mg = [e['MeatChange_Group[0]'], e['MeatChange_Group[1]'], e['MeatChange_Group[2]'], e['MeatChange_Group[3]']]
      .filter(v => v !== undefined && v !== null && v !== 255);
    return `id${e.DouMouKaID}(grp=${e.SpecificPartsGroup},part=${e.SpecificParts},pv=${fmtF(e.PartsVital_SpecificParts_Bias)},kw=${fmtF(e.KariWaza_SpecificParts_Bias)},sup=${fmtF(e.Support_SpecificParts_Bias)},meat=${fmtF(e.MeatChange_SpecificParts_Bias)}${mg.length ? ',mg=' + mg.join('/') : ''})`;
  }).join(';');

  let actEntryTotal = 0;
  const actParts = [];
  for (const g of actGroups) {
    const items = g?.mpRandTables?.mpArray || [];
    actEntryTotal += items.length;
    if (items.length === 0) continue;
    const atkMin = Math.min(...items.map(i => i.AttackRate));
    const atkMax = Math.max(...items.map(i => i.AttackRate));
    const spdMin = Math.min(...items.map(i => i.MotionSpeedRate));
    const spdMax = Math.max(...items.map(i => i.MotionSpeedRate));
    const limMax = Math.max(...items.map(i => i.MotionSpeedRateLimit));
    const sampleActs = items.slice(0, 6).map(i => `${i.ActionStatus}:${i.ActionNo}(r=${i.Rate},atk=${fmtF(i.AttackRate)},spd=${fmtF(i.MotionSpeedRate)}/${fmtF(i.MotionSpeedRateLimit)})`).join(',');
    actParts.push(`id${g.DouMouKaID}[n=${items.length},atk=${fmtF(atkMin)}..${fmtF(atkMax)},spd=${fmtF(spdMin)}..${fmtF(spdMax)}<=${fmtF(limMax)}:${sampleActs}${items.length > 6 ? ',...' : ''}]`);
  }

  let shlEntryTotal = 0;
  const shlParts = [];
  for (const g of shlGroups) {
    const items = g?.mpDataTables?.mpArray || [];
    shlEntryTotal += items.length;
    if (items.length === 0) continue;
    const desc = items.map(i => `shl${i.ShellClassNumber}(atk=${fmtF(i.AttackRate)},scl=${fmtF(i.ScaleRate)},heal=${i.PlHealVital_SpecificRemain})`).join(',');
    shlParts.push(`id${g.DouMouKaID}[${desc}]`);
  }

  return {
    xfsVer: xfs.ver,
    dataVer: root.mVersion,
    partsVitalOther: data.PartsVital_OtherParts_Bias,
    kariWazaOther: data.KariWaza_OtherParts_Bias,
    supportOther: data.Support_OtherParts_Bias,
    meatOther: data.MeatChange_OtherParts_Bias,
    staminaSubRate: data.StaminaSubRate,
    ikariRate: data.IkariRate,
    eatRateChange: data.EatRateChange,
    staminaTimeVal: data.StaminaTimeVal,
    buiFirstRand: data.BuiFirstRandomFlag ? 1 : 0,
    partsChangeCnt: pcArr.length,
    partsChangeSummary: pcSummary,
    partsAuraCnt: paArr.length,
    partsAuraSummary: paSummary,
    modifyActionGrpCnt: actGroups.length,
    modifyActionEntryCnt: actEntryTotal,
    modifyActionSummary: actParts.join(';'),
    modifyShellGrpCnt: shlGroups.length,
    modifyShellEntryCnt: shlEntryTotal,
    modifyShellSummary: shlParts.join(';'),
  };
}

/**
 * Parse rFreeUseParam (type 0x496f8f22, "FUP\0" v2; loader 0x3cbb8c..0x3cbd78).
 * Used by enemy\action_tune\*_actiontune. Fail-closed on magic/version/EOF.
 */
export function parseFreeUseParam(buf, label = '<fup>') {
  if (!Buffer.isBuffer(buf) || buf.length < 20) {
    throw new Error(`${label}: too small (${buf ? buf.length : 0} B)`);
  }
  const magic = buf.toString('latin1', 0, 4);
  if (magic !== 'FUP\0') throw new Error(`${label}: bad magic ${JSON.stringify(magic)}`);
  const ver = buf.readUInt32LE(4);
  if (ver !== FUP_VERSION) throw new Error(`${label}: unsupported FUP version ${ver}`);
  const s32Count = buf.readUInt32LE(8);
  const f32Count = buf.readUInt32LE(12);
  const vec3Count = buf.readUInt32LE(16);
  const expected = 20 + s32Count * 4 + f32Count * 4 + vec3Count * 12;
  if (buf.length !== expected) {
    throw new Error(`${label}: FUP length mismatch len=${buf.length} != expected=${expected}`);
  }
  let pos = 20;
  const s32s = [];
  for (let i = 0; i < s32Count; i++) { s32s.push(buf.readInt32LE(pos)); pos += 4; }
  const f32s = [];
  for (let i = 0; i < f32Count; i++) { f32s.push(buf.readFloatLE(pos)); pos += 4; }
  const vec3s = [];
  for (let i = 0; i < vec3Count; i++) {
    vec3s.push([buf.readFloatLE(pos), buf.readFloatLE(pos + 4), buf.readFloatLE(pos + 8)]);
    pos += 12;
  }
  return { ver, bytes: buf.length, s32Count, f32Count, vec3Count, s32s, f32s, vec3s };
}

/**
 * Cross-check one parsed rEnemyDtTune status slot against a mhgu.db monster_status row.
 * Strict match requires exact initial, increase, max, exact durF === db.duration*60, and exact damage.
 */
export function compareStatusWithDb(stName, slot, dbRow) {
  if (!dbRow) {
    return { dbHasRow: 0, matchStrict: '', matchFloorDur: '', diffNote: '' };
  }
  const dbAllZero = dbRow.initial === 0 && dbRow.increase === 0 && dbRow.max === 0 && dbRow.duration === 0 && dbRow.damage === 0;
  if (!slot) {
    if (dbAllZero) {
      return { dbHasRow: 1, matchStrict: 1, matchFloorDur: 1, diffNote: '' };
    }
    return {
      dbHasRow: 1,
      matchStrict: 0,
      matchFloorDur: 0,
      diffNote: `file_absent vs db(${dbRow.initial}/${dbRow.increase}/${dbRow.max}/${dbRow.duration}s/dmg=${dbRow.damage})`,
    };
  }

  const fileDmg = stName === 'blast' ? slot.blastDmg : stName === 'poison' ? slot.totalDmg : 0;
  const initOk = slot.initial === dbRow.initial;
  const incOk = slot.increase === dbRow.increase;
  const maxOk = slot.max === dbRow.max;
  const durExactOk = (dbRow.duration === 0 ? slot.durF === 0 : slot.durF === dbRow.duration * 60);
  const durFloorOk = (dbRow.duration === 0 ? slot.durF === 0 : Math.floor(slot.durF / 60) === dbRow.duration);
  const dmgOk = fileDmg === dbRow.damage;

  const matchStrict = (initOk && incOk && maxOk && durExactOk && dmgOk) ? 1 : 0;
  const matchFloorDur = (initOk && incOk && maxOk && durFloorOk && dmgOk) ? 1 : 0;

  let diffNote = '';
  if (!matchStrict) {
    if (dbAllZero) {
      diffNote = `db_zero_file_present(${slot.initial}/${slot.increase}/${slot.max}/dmg=${fileDmg})`;
    } else if (matchFloorDur) {
      diffNote = `dur_floor_trunc(${slot.durF}f=${fmtF(slot.durF / 60)}s vs db=${dbRow.duration}s)`;
    } else {
      const diffs = [];
      if (!initOk) diffs.push(`init:${slot.initial}!=${dbRow.initial}`);
      if (!incOk) diffs.push(`inc:${slot.increase}!=${dbRow.increase}`);
      if (!maxOk) diffs.push(`max:${slot.max}!=${dbRow.max}`);
      if (!durExactOk) diffs.push(`dur:${slot.durF}f!=${dbRow.duration}s`);
      if (!dmgOk) diffs.push(`dmg:${fileDmg}!=${dbRow.damage}`);
      diffNote = diffs.join(',');
    }
  }
  return { dbHasRow: 1, matchStrict, matchFloorDur, diffNote };
}

function readRegPairs(flatPath) {
  const buf = fs.readFileSync(flatPath);
  const pairs = [];
  for (let i = 0; i < REG_SLOT_COUNT; i++) {
    const off = REG_PAIRS_VA + FLAT_VA_BIAS + i * 8;
    const packedId = buf.readUInt32LE(off);
    const slotIdx = buf.readUInt32LE(off + 4);
    pairs.push({ idx: i, packedId, slotIdx, em: emidToEm(packedId) });
  }
  return pairs;
}

function loadOptionalZhNames(partsTsvPath) {
  const map = new Map();
  if (!partsTsvPath || !fs.existsSync(partsTsvPath)) return map;
  const lines = fs.readFileSync(partsTsvPath, 'utf8').split(/\r?\n/);
  if (lines.length < 2) return map;
  const hdr = lines[0].split('\t');
  const iEm = hdr.indexOf('em');
  const iZh = hdr.indexOf('name_zh');
  if (iEm < 0 || iZh < 0) return map;
  for (let i = 1; i < lines.length; i++) {
    if (!lines[i]) continue;
    const cols = lines[i].split('\t');
    if (cols[iEm] && cols[iZh] && !map.has(cols[iEm])) map.set(cols[iEm], cols[iZh]);
  }
  return map;
}

function writeTsv(outPath, header, rows) {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const lines = [header.join('\t')];
  for (const r of rows) {
    lines.push(r.map(cleanCell).join('\t'));
  }
  const text = lines.join('\n') + '\n';
  fs.writeFileSync(outPath, text, 'utf8');
  const raw = fs.readFileSync(outPath);
  return { path: outPath, rows: rows.length, bytes: raw.length, sha256: sha256Hex(raw) };
}

// ============================================================================
// Self-test (synthetic positive & negative controls, zero retail dependency)
// ============================================================================
function buildSyntheticDtBase() {
  const parts = [];
  const pushU32 = (v) => { const b = Buffer.alloc(4); b.writeUInt32LE(v >>> 0, 0); parts.push(b); };
  const pushF32 = (v) => { const b = Buffer.alloc(4); b.writeFloatLE(v, 0); parts.push(b); };
  const pushU16 = (v) => { const b = Buffer.alloc(2); b.writeUInt16LE(v, 0); parts.push(b); };
  const pushU8 = (v) => parts.push(Buffer.from([v & 0xff]));
  const pushS8 = (v) => { const b = Buffer.alloc(1); b.writeInt8(v, 0); parts.push(b); };

  parts.push(Buffer.from('DTB\0', 'latin1'));
  pushU32(DTB_VERSION);
  // flags13[0..12] = obj+0xBC..0xC8: exercise ALL 13 conditional tail blocks!
  // 0xBC=2, 0xBD=1, 0xBE=1, 0xBF=1, 0xC0=1, 0xC1=1, 0xC2=1, 0xC3=1, 0xC4=1, 0xC5=2, 0xC6=1, 0xC7=1, 0xC8=1
  const flags13 = [2, 1, 1, 1, 1, 1, 1, 1, 1, 2, 1, 1, 1];
  parts.push(Buffer.from(flags13));
  pushF32(1.25);      // baseScale
  pushU8(3);          // size
  pushU8(2);          // rank
  pushU8(5);          // nando
  pushU8(1);          // spDieDamageType
  pushU32(0x64);      // damageOnBit = bits 2,5,6
  pushU8(7);          // u8_B8
  // 5 float offsets: FlyOfs..MoguriBaseOfs
  pushF32(10.5); pushF32(20.0); pushF32(-5.5); pushF32(300.0); pushF32(-12.25);

  // 1. f(0xC8)=1: dropData s8
  pushS8(-2);
  // 2. f(0xC5)=2: 2 x 52B
  parts.push(Buffer.alloc(2 * 52, 0));
  // 3. f(0xC6)=1: 52B pushHit (radius @+48 = 95.5)
  const ph = Buffer.alloc(52, 0);
  ph.writeFloatLE(1.0, 0); ph.writeFloatLE(2.0, 4); ph.writeFloatLE(3.0, 8);
  ph.writeFloatLE(95.5, 48);
  parts.push(ph);
  // 4. f(0xC3)=1: 64B saka (sakaType=2, pos0=(1,2,3), hokanSpeed=9)
  const sk = Buffer.alloc(64, 0);
  sk[0] = 2; sk.writeFloatLE(1, 4); sk.writeFloatLE(2, 8); sk.writeFloatLE(3, 12); sk[52] = 9;
  parts.push(sk);
  // 5. f(0xC4)=1: 12B jointRot
  pushU32(14); pushF32(0.5); pushF32(3.25);
  // 6. f(0xC7)=1: 4B
  pushU16(11); pushU16(22);
  // 7. f(0xBE)=1: 28B
  parts.push(Buffer.alloc(28, 0));
  // 8. f(0xBC)=2: 4B (byte[1] = DamageSel = 4)
  parts.push(Buffer.from([0x01, 0x04, 0x02, 0x00]));
  // 9. f(0xC0)=1: 28B
  parts.push(Buffer.alloc(28, 0));
  // 10. f(0xC1)=1: 32B
  parts.push(Buffer.alloc(32, 0));
  // 11. f(0xBF)=1: 2B
  pushU16(33);
  // 12. f(0xC2)=1: 2B
  pushU16(44);
  // 13. f(0xBD)=1: u32 cnt=2, 2x44B, u8=5, 3xf32
  pushU32(2);
  parts.push(Buffer.alloc(2 * 44, 0));
  pushU8(5); pushF32(1.0); pushF32(2.0); pushF32(3.0);
  return Buffer.concat(parts);
}

function buildSyntheticDtTune({ oddExtraLen = 3, includeCapture = true, includeRage2 = true } = {}) {
  const parts = [];
  const pushU32 = (v) => { const b = Buffer.alloc(4); b.writeUInt32LE(v >>> 0, 0); parts.push(b); };
  const pushF32 = (v) => { const b = Buffer.alloc(4); b.writeFloatLE(v, 0); parts.push(b); };
  const pushU16 = (v) => { const b = Buffer.alloc(2); b.writeUInt16LE(v, 0); parts.push(b); };
  const pushS16 = (v) => { const b = Buffer.alloc(2); b.writeInt16LE(v, 0); parts.push(b); };

  parts.push(Buffer.from('DTT\0', 'latin1'));
  pushU32(DTT_VERSION);

  const hdr = new Array(48).fill(1); // default inverted flags = 1 (absent)
  const setH = (objOff, v) => { hdr[objOff - 0xf8] = v; };
  // counts (0xF8..0x101)
  setH(0xf8, oddExtraLen); // odd byte length -> shifts status blocks to odd offsets!
  setH(0xf9, 1);           // sense=1
  setH(0xfa, 1);           // aiDist=1
  setH(0xfb, 1);           // aiDistOfs=1
  setH(0xfc, 1);           // exhaust present
  setH(0xfd, 1);           // 1 rank list
  setH(0xfe, 2);           // 2 action drains
  setH(0xff, 1);           // mountAct=1
  setH(0x100, 1);          // pinHunter=1
  setH(0x101, 1);          // pinProwler=1
  // presence flags (0 = present!)
  setH(0x102, 0);          // meat1
  setH(0x112, 0);          // rage
  setH(0x113, 0);          // speedMult_2C
  for (let off = 0x114; off <= 0x11a; off++) setH(off, 0); // 7 statuses
  setH(0x11b, includeCapture ? 0 : 1); // S=1 vs S=0 capture slot!
  setH(0x11c, 0);          // blast
  for (let off = 0x11d; off <= 0x121; off++) setH(off, 0); // trapsFlash s0..s3
  setH(0x122, 0);          // mount144
  setH(0x123, 0);          // mount12
  setH(0x124, includeRage2 ? 0 : 1); // rage2 positive control!
  hdr[45] = 0; hdr[46] = 0; hdr[47] = 0;
  parts.push(Buffer.from(hdr));

  pushU32(5500);                                // baseHp
  parts.push(Buffer.alloc(80, 0));              // parts80
  parts.push(Buffer.alloc(oddExtraLen, 0x01));  // extraBytes
  parts.push(Buffer.alloc(80, 0x20));           // meat0
  parts.push(Buffer.alloc(80, 0x30));           // meat1

  // sense (32B)
  const sn = Buffer.alloc(32, 0);
  sn.writeUInt32LE(3, 0); sn.writeFloatLE(500, 8); sn.writeFloatLE(6000, 12); sn.writeUInt16LE(16384, 24);
  parts.push(sn);
  // aiDist (16B)
  pushF32(500); pushF32(1000); pushF32(2500); pushF32(5000);
  // aiDistOfs (12B)
  pushF32(0); pushF32(10); pushF32(-5);
  // rage (124B)
  const rg = Buffer.alloc(124, 0);
  rg.writeInt16LE(450, 0); rg.writeInt16LE(5400, 2);
  rg.writeFloatLE(1.2, 4); rg.writeFloatLE(1.3, 8); rg.writeFloatLE(0.9, 12);
  for (let i = 0; i < 10; i++) rg.writeFloatLE(1.0 + i * 0.1, 0x10 + i * 4);
  for (let i = 0; i < 17; i++) rg.writeFloatLE(1.0 + i * 0.05, 0x38 + i * 4);
  parts.push(rg);
  // speedMult_2C (4B)
  pushF32(0.85);
  // exhaust (blk30): durF=4800, 1 list (cnt=2, stamina=300, vals=[10,20]), 2 drains
  pushS16(4800);
  pushU32(2); pushU16(300); pushU16(10); pushU16(20);
  parts.push(Buffer.from([7, 12])); pushS16(-25);
  parts.push(Buffer.from([7, 15])); pushS16(-40);
  // poison (16B): init=150, decA=300, decB=10, durF=3600, inc=100, max=550, tickDmg=20, tickInt=180 -> 400 dmg
  for (const v of [150, 300, 10, 3600, 100, 550, 20, 180]) pushU16(v);
  // sleep..jump (6 x 12B)
  for (const vals of [
    [180, 600, 5, 2400, 100, 580],
    [200, 600, 5, 600, 120, 680],
    [150, 600, 5, 600, 100, 550],
    [180, 600, 5, 0, 75, 555],
    [50, 0, 0, 0, 80, 450],
    [70, 0, 0, 0, 100, 670],
  ]) for (const v of vals) pushU16(v);
  // capture (12B) if includeCapture
  if (includeCapture) {
    pushU16(150);
    parts.push(Buffer.from([20, 25, 16, 22, 16, 22, 14, 18, 14, 18]));
  }
  // blast (14B)
  for (const v of [70, 0, 0, 0, 30, 500, 100]) pushU16(v);
  // trapsFlash s0..s3
  for (const v of [720, 600, 1500, 1080, 900, 1800, 480, 480, 900, 300, 300, 300]) pushS16(v);
  // mount (24 + 144 + 12)
  parts.push(Buffer.alloc(24 + 144 + 12, 0));
  // pinHunter (36B) & pinProwler (36B)
  const pH = Buffer.alloc(36, 0); pH.writeFloatLE(350, 0x20); parts.push(pH);
  const pP = Buffer.alloc(36, 0); pP.writeFloatLE(420, 0x20); parts.push(pP);
  // rage2 (128B) if includeRage2
  if (includeRage2) {
    const r2 = Buffer.alloc(128, 0);
    r2.writeInt16LE(900, 0); r2.writeInt16LE(7200, 2); r2.writeFloatLE(1.35, 4);
    parts.push(r2);
  }
  // tail5 (20B)
  pushF32(680); pushF32(2.5); pushF32(2.0); pushU32(0); pushU32(100);
  return Buffer.concat(parts);
}

function buildSyntheticXfs() {
  // 2 classes: [0]=Root { mpData:t1, mVersion:t12, mpNull:t1 }, [1]=Child { IkariRate:t12, BuiFirstRandomFlag:t3, ValS16:t9 }
  const strBuf = Buffer.from('mpData\0mVersion\0mpNull\0IkariRate\0BuiFirstRandomFlag\0ValS16\0', 'latin1');
  // Class table: 2 x 4 = 8B; class0 = 8 + 3*40 = 128B; class1 = 8 + 3*40 = 128B; strings @ 8+256 = 264
  const c0Off = 8;
  const c1Off = c0Off + 8 + 3 * 0x28;
  const strBase = c1Off + 8 + 3 * 0x28;
  const schema = Buffer.alloc(strBase + strBuf.length, 0);
  schema.writeUInt32LE(c0Off, 0);
  schema.writeUInt32LE(c1Off, 4);
  strBuf.copy(schema, strBase);
  const sOff = (name) => strBase + strBuf.indexOf(name + '\0');

  const writeProp = (base, idx, name, type, sz) => {
    const po = base + 8 + idx * 0x28;
    schema.writeUInt32LE(sOff(name), po);
    schema[po + 4] = type;
    schema[po + 5] = 0;
    schema.writeUInt16LE(sz, po + 6);
  };
  schema.writeUInt32LE(T_DOUMOUKA, c0Off);
  schema.writeUInt32LE(3, c0Off + 4);
  writeProp(c0Off, 0, 'mpData', 1, 4);
  writeProp(c0Off, 1, 'mVersion', 12, 4);
  writeProp(c0Off, 2, 'mpNull', 1, 4);

  schema.writeUInt32LE(0x628dde4b, c1Off);
  schema.writeUInt32LE(3, c1Off + 4);
  writeProp(c1Off, 0, 'IkariRate', 12, 4);
  writeProp(c1Off, 1, 'BuiFirstRandomFlag', 3, 1);
  writeProp(c1Off, 2, 'ValS16', 9, 2);

  // Build child body: 3 props -> (4+4) + (4+1) + (4+2) = 19B; byteSize = 4 + 19 = 23B
  const childBody = Buffer.alloc(4 + 4 + 19);
  childBody.writeUInt32LE((1 << 16) | (1 << 1) | 1, 0); // objId=1, classIdx=1, hasBody=1
  childBody.writeUInt32LE(23, 4);
  let p = 8;
  childBody.writeUInt32LE(1, p); p += 4; childBody.writeFloatLE(1.25, p); p += 4;
  childBody.writeUInt32LE(1, p); p += 4; childBody[p++] = 1;
  childBody.writeUInt32LE(1, p); p += 4; childBody.writeInt16LE(-70, p); p += 2;

  // Build root body: mpData (count=1, childBody), mVersion (count=1, 1.0f), mpNull (count=1, null hdr 0x0000fffe)
  const rootPayloadLen = (4 + childBody.length) + (4 + 4) + (4 + 4);
  const rootBuf = Buffer.alloc(8 + rootPayloadLen);
  rootBuf.writeUInt32LE((0 << 16) | (0 << 1) | 1, 0); // objId=0, classIdx=0, hasBody=1
  rootBuf.writeUInt32LE(4 + rootPayloadLen, 4);
  p = 8;
  rootBuf.writeUInt32LE(1, p); p += 4;
  childBody.copy(rootBuf, p); p += childBody.length;
  rootBuf.writeUInt32LE(1, p); p += 4; rootBuf.writeFloatLE(1.0, p); p += 4;
  rootBuf.writeUInt32LE(1, p); p += 4; rootBuf.writeUInt32LE(0x7fff << 1, p); p += 4;

  const hdr = Buffer.alloc(0x18, 0);
  hdr.write('XFS\0', 0, 'latin1');
  hdr.writeUInt16LE(XFS_VERSION, 4);
  hdr.writeUInt16LE(1, 6);
  hdr.writeUInt32LE(2, 8);
  hdr.writeUInt32LE(0, 12);
  hdr.writeUInt32LE(2, 16);
  hdr.writeUInt32LE(schema.length, 20);
  return Buffer.concat([hdr, schema, rootBuf]);
}

function buildSyntheticFup() {
  const b = Buffer.alloc(20 + 2 * 4 + 2 * 4 + 1 * 12);
  b.write('FUP\0', 0, 'latin1');
  b.writeUInt32LE(FUP_VERSION, 4);
  b.writeUInt32LE(2, 8);
  b.writeUInt32LE(2, 12);
  b.writeUInt32LE(1, 16);
  let p = 20;
  b.writeInt32LE(-42, p); p += 4;
  b.writeInt32LE(999, p); p += 4;
  b.writeFloatLE(1.5, p); p += 4;
  b.writeFloatLE(250.25, p); p += 4;
  b.writeFloatLE(1.0, p); b.writeFloatLE(2.0, p + 4); b.writeFloatLE(-3.5, p + 8);
  return b;
}

function assertEq(actual, expected, msg) {
  if (actual !== expected) {
    throw new Error(`SELFTEST FAIL [${msg}]: actual=${JSON.stringify(actual)} expected=${JSON.stringify(expected)}`);
  }
}

function assertThrows(fn, msg) {
  let threw = false;
  try { fn(); } catch { threw = true; }
  if (!threw) throw new Error(`SELFTEST FAIL [${msg}]: expected throw but succeeded`);
}

export function runSelfTest() {
  let passed = 0;
  const ok = () => { passed++; };

  // 1. DtBase positive & negative controls
  const dtbBuf = buildSyntheticDtBase();
  const dtb = parseDtBase(dtbBuf, 'syn_dtb');
  assertEq(dtb.baseScale, 1.25, 'dtb.baseScale');
  assertEq(dtb.damageOnBit, 0x64, 'dtb.damageOnBit');
  assertEq(dtb.flyOfs, 10.5, 'dtb.flyOfs');
  assertEq(dtb.moguriBaseOfs, -12.25, 'dtb.moguriBaseOfs');
  assertEq(dtb.dropData, -2, 'dtb.dropData');
  assertEq(dtb.pushHit.radius, 95.5, 'dtb.pushHit.radius');
  assertEq(dtb.saka.hokanSpeed, 9, 'dtb.saka.hokanSpeed');
  assertEq(dtb.jointRot.joint, 14, 'dtb.jointRot.joint');
  assertEq(dtb.blk70.damageSel, 4, 'dtb.blk70.damageSel');
  assertEq(dtb.blk7CGroups[0].cnt, 2, 'dtb.blk7C.cnt');
  ok();

  assertThrows(() => parseDtBase(Buffer.concat([dtbBuf, Buffer.from([0])]), 'dtb_trail'), 'dtb trailing byte');
  assertThrows(() => parseDtBase(dtbBuf.subarray(0, dtbBuf.length - 1), 'dtb_trunc'), 'dtb truncated');
  const badDtb = Buffer.from(dtbBuf); badDtb[0] = 0x58;
  assertThrows(() => parseDtBase(badDtb, 'dtb_magic'), 'dtb bad magic');
  ok();

  // 2. DtTune positive (odd offset + S=1 + rage2 present) & S=0 & negative controls
  const dtt1Buf = buildSyntheticDtTune({ oddExtraLen: 3, includeCapture: true, includeRage2: true });
  const dtt1 = parseDtTune(dtt1Buf, 'syn_dtt_S1');
  assertEq(dtt1.baseHp, 5500, 'dtt1.baseHp');
  assertEq(dtt1.status.poison_34.off % 2, 1, 'dtt1 odd status offset');
  assertEq(dtt1.status.poison_34.totalDmg, 400, 'dtt1 poison totalDmg');
  assertEq(dtt1.capture.tranqThresh, 150, 'dtt1 capture tranq');
  assertEq(dtt1.capture.limpPcts[0], 20, 'dtt1 limp0');
  assertEq(dtt1.capture.capturePcts[0], 25, 'dtt1 cap0');
  assertEq(dtt1.status.blast_54.blastDmg, 100, 'dtt1 blastDmg');
  assertEq(dtt1.rage.threshold, 450, 'dtt1 rage threshold');
  assertEq(dtt1.rage.deviantLvlMults.length, 17, 'dtt1 deviant mults');
  assertEq(dtt1.exhaust.actionDrains[1].staminaDelta, -40, 'dtt1 exhaust drain');
  assertEq(dtt1.trapsFlash.flash.enraged, 900, 'dtt1 flash enraged');
  assertEq(dtt1.pinHunter[0].pinMax, 350, 'dtt1 pinHunter');
  assertEq(dtt1.pinProwler[0].pinMax, 420, 'dtt1 pinProwler');
  assertEq(dtt1.rage2.threshold, 900, 'dtt1 rage2 positive control');
  ok();

  const dtt0Buf = buildSyntheticDtTune({ oddExtraLen: 2, includeCapture: false, includeRage2: false });
  const dtt0 = parseDtTune(dtt0Buf, 'syn_dtt_S0');
  assertEq(dtt0.capture, null, 'dtt0 capture absent');
  assertEq(dtt0.rage2, null, 'dtt0 rage2 absent');
  assertEq(dtt0.status.blast_54.blastDmg, 100, 'dtt0 blast still decoded');
  ok();

  assertThrows(() => parseDtTune(Buffer.concat([dtt1Buf, Buffer.from([0])]), 'dtt_trail'), 'dtt trailing');
  assertThrows(() => parseDtTune(dtt1Buf.subarray(0, dtt1Buf.length - 4), 'dtt_trunc'), 'dtt truncated');
  const badDtt = Buffer.from(dtt1Buf); badDtt.writeUInt32LE(0xdeadbeef, 4);
  assertThrows(() => parseDtTune(badDtt, 'dtt_ver'), 'dtt bad version');
  ok();

  // 3. XFS v0x10 positive & negative controls
  const xfsBuf = buildSyntheticXfs();
  const xfs = parseXfs(xfsBuf, 'syn_xfs');
  assertEq(xfs.root.mVersion, 1.0, 'xfs mVersion');
  assertEq(xfs.root.mpData.IkariRate, 1.25, 'xfs IkariRate');
  assertEq(xfs.root.mpData.BuiFirstRandomFlag, true, 'xfs bool');
  assertEq(xfs.root.mpData.ValS16, -70, 'xfs s16');
  assertEq(xfs.root.mpNull, null, 'xfs null 0x7fff');
  ok();

  assertThrows(() => parseXfs(Buffer.concat([xfsBuf, Buffer.from([0])]), 'xfs_trail'), 'xfs trailing');
  assertThrows(() => parseXfs(xfsBuf.subarray(0, xfsBuf.length - 2), 'xfs_trunc'), 'xfs truncated');
  const badXfs = Buffer.from(xfsBuf); badXfs.writeUInt16LE(0x0011, 4);
  assertThrows(() => parseXfs(badXfs, 'xfs_ver'), 'xfs bad version');
  ok();

  // 4. FUP v2 positive & negative controls
  const fupBuf = buildSyntheticFup();
  const fup = parseFreeUseParam(fupBuf, 'syn_fup');
  assertEq(fup.s32s[0], -42, 'fup s32[0]');
  assertEq(fup.f32s[1], 250.25, 'fup f32[1]');
  assertEq(fup.vec3s[0][2], -3.5, 'fup vec3[0].z');
  ok();

  assertThrows(() => parseFreeUseParam(Buffer.concat([fupBuf, Buffer.from([0])]), 'fup_trail'), 'fup trailing');
  assertThrows(() => parseFreeUseParam(fupBuf.subarray(0, fupBuf.length - 4), 'fup_trunc'), 'fup truncated');
  ok();

  // 5. Status cross-check helper
  const cExact = compareStatusWithDb('poison', dtt1.status.poison_34, { initial: 150, increase: 100, max: 550, duration: 60, damage: 400 });
  assertEq(cExact.matchStrict, 1, 'db compare strict');
  const cFloor = compareStatusWithDb('ko', { initial: 200, increase: 150, max: 800, durF: 464 }, { initial: 200, increase: 150, max: 800, duration: 7, damage: 0 });
  assertEq(cFloor.matchStrict, 0, 'db compare floor strict=0');
  assertEq(cFloor.matchFloorDur, 1, 'db compare floor=1');
  const cDiff = compareStatusWithDb('blast', dtt1.status.blast_54, { initial: 0, increase: 0, max: 0, duration: 0, damage: 0 });
  assertEq(cDiff.matchStrict, 0, 'db compare zero vs present');
  ok();

  console.log(`SELFTEST PASS: ${passed}/10 test groups verified (DTB/DTT/XFS/FUP positive+negative controls, odd-offset & S=0/1 & rage2 positive control).`);
}

// ============================================================================
// Main extraction run
// ============================================================================
function resolveTuningPaths(opts = {}) {
  let arcDir = opts.arcDir || process.env.MHGU_ARC_DIR || null;
  if (!arcDir && process.env.MHGU_ROMFS) {
    const trimmed = String(process.env.MHGU_ROMFS).replace(/[\\/]+$/, '');
    arcDir = [
      path.join(trimmed, 'romfs', 'nativeNX', 'arc', 'enemy'),
      path.join(trimmed, 'nativeNX', 'arc', 'enemy'),
      path.join(trimmed, 'arc', 'enemy'),
    ].find((c) => fs.existsSync(c)) || trimmed;
  }
  const flatPath = opts.flat || process.env.MHGU_FLAT || process.env.MHGU_FLAT_BIN || process.env.FLAT || null;
  const inRepoDb = path.join(MHGU_REPO_ROOT, 'docs', 'data', 'mhgu.db');
  const dbPath = opts.db || process.env.MHGU_DB || (fs.existsSync(inRepoDb) ? inRepoDb : null);
  const outDir = opts.out || process.env.MHGU_KB_OUT || process.env.MHGU_KB_OUT_DIR || null;
  return { arcDir, flatPath, dbPath, outDir };
}

export async function runExtract(opts = {}) {
  const { arcDir, flatPath, dbPath, outDir } = resolveTuningPaths(opts);
  if (!arcDir) throw new Error('Missing arcDir: pass --arc-dir <dir> or set MHGU_ARC_DIR / MHGU_ROMFS');
  if (!flatPath) throw new Error('Missing flatPath: pass --flat <path> or set MHGU_FLAT');
  if (!dbPath) throw new Error('Missing dbPath: pass --db <path> or set MHGU_DB');
  if (!outDir) throw new Error('Missing outDir: pass --out <dir> or set MHGU_KB_OUT');
  const partsTsvPath = opts.partsTsv || path.join(outDir, 'gu-dttune-parts-all.tsv');

  const regPairs = readRegPairs(flatPath);
  const regEmSet = new Set(regPairs.map(r => r.em));

  const arcFiles = fs.readdirSync(arcDir).filter(f => f.endsWith('.arc')).sort();
  const arcEmSet = new Set(arcFiles.map(f => f.replace(/\.arc$/i, '')));
  const missingInArc = [...regEmSet].filter(e => !arcEmSet.has(e));
  const extraInArc = [...arcEmSet].filter(e => !regEmSet.has(e));
  if (missingInArc.length || extraInArc.length) {
    throw new Error(`Registry/ARC mismatch: missing=${missingInArc.join(',')} extra=${extraInArc.join(',')}`);
  }

  // Load mhgu.db cross-check tables
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(dbPath, { readOnly: true });
  const dbMons = new Map(db.prepare('SELECT _id, name, base_hp FROM monsters').all().map(m => [m._id, m]));
  const dbStatus = new Map();
  for (const r of db.prepare('SELECT monster_id, status, initial, increase, max, duration, damage FROM monster_status').all()) {
    if (!dbStatus.has(r.monster_id)) dbStatus.set(r.monster_id, new Map());
    dbStatus.get(r.monster_id).set(r.status.toLowerCase(), r);
  }
  db.close();

  const zhNames = loadOptionalZhNames(partsTsvPath);

  const dtbRows = [];
  const dttRows = [];
  const statusRows = [];
  const hyperActRows = [];

  let dtbCnt = 0, dttCnt = 0, xfsCnt = 0, fupActCnt = 0, fupOtherCnt = 0;
  let hpDbChecked = 0, hpDbMatch = 0;
  let stDbChecked = 0, stStrictMatch = 0, stFloorMatch = 0, stDbZeroFilePresent = 0;
  const stDiffList = [];
  const blk2CHits = [];
  let rage2Count = 0;
  const deviantSummary = [];
  const otherFupNames = [];

  for (const fn of arcFiles) {
    const arcBuf = fs.readFileSync(path.join(arcDir, fn));
    const arc = readArc(arcBuf, fn);
    const arcEm = fn.replace(/\.arc$/i, '');

    const hasActionTuneInArc = arc.entries.some(e => e.typeHash === T_FREEUSEPARAM && /action_tune/i.test(e.name));
    const hyperCountInArc = arc.entries.filter(e => e.typeHash === T_DOUMOUKA).length;

    // 1. rEnemyDtBase entries
    for (const e of arc.entries.filter(x => x.typeHash === T_DTBASE)) {
      const raw = inflateEntry(arcBuf, e, fn);
      const stem = path.basename(e.name).replace(/_dtbase$/i, '');
      const em = stem;
      const emid = emToEmid(em);
      const isLarge = em.startsWith('ems') ? 0 : 1;
      const isDeviant = (isLarge === 1 && ((emid >>> 8) & 0x0f) === 4) ? 1 : 0;
      const isPrimary = (stem.toLowerCase() === arcEm.toLowerCase()) ? 1 : 0;
      const mon = dbMons.get(emid);
      const p = parseDtBase(raw, `${fn}:${e.name}`);
      dtbCnt++;

      dtbRows.push([
        em,
        arcEm,
        stem,
        emid,
        isLarge,
        isDeviant,
        isPrimary,
        mon?.name || '',
        zhNames.get(em) || '',
        fmtF(p.baseScale),
        p.size,
        p.rank,
        p.nando,
        p.spDieDamageType,
        '0x' + p.damageOnBit.toString(16).padStart(8, '0'),
        p.damageOnBitFlags.join('|'),
        p.u8_B8,
        fmtF(p.flyOfs),
        fmtF(p.swimTopOfs),
        fmtF(p.swimBottomOfs),
        fmtF(p.tenjoOfs),
        fmtF(p.moguriBaseOfs),
        p.dropData === null ? '' : p.dropData,
        p.saka ? p.saka.sakaType : '',
        p.saka ? fmtVec3(p.saka.pos0) : '',
        p.saka ? fmtVec3(p.saka.pos1) : '',
        p.saka ? fmtVec3(p.saka.pos2) : '',
        p.saka ? fmtVec3(p.saka.pos3) : '',
        p.saka ? p.saka.hokanSpeed : '',
        p.jointRot ? p.jointRot.joint : '',
        p.jointRot ? fmtF(p.jointRot.rotRate) : '',
        p.jointRot ? fmtF(p.jointRot.rotSpeed) : '',
        p.pushHit ? fmtVec3(p.pushHit.standOfs) : '',
        p.pushHit ? fmtVec3(p.pushHit.flyOfs) : '',
        p.pushHit ? fmtVec3(p.pushHit.kabeOfs) : '',
        p.pushHit ? fmtF(p.pushHit.radius) : '',
        p.flags13.join(','),
        p.blk84Rows ? p.blk84Rows.length : 0,
        p.blk8C ? p.blk8C.join(',') : '',
        p.blk80Cnt,
        p.blk70 ? p.blk70.count : 0,
        p.blk70 ? p.blk70.damageSel : '',
        p.blkACCnt,
        p.blkB0Cnt,
        p.blk90 ? p.blk90.length : 0,
        p.blkB4 ? p.blkB4.length : 0,
        p.blk7CGroups.length,
        p.blk7CGroups.map(g => g.cnt).join(','),
        p.bytes,
        sha256Hex(raw).slice(0, 16),
      ]);
    }

    // 2. rEnemyDtTune entries
    for (const e of arc.entries.filter(x => x.typeHash === T_DTTUNE)) {
      const raw = inflateEntry(arcBuf, e, fn);
      const stem = path.basename(e.name).replace(/_dttune$/i, '');
      const em = stem;
      const emid = emToEmid(em);
      const isLarge = em.startsWith('ems') ? 0 : 1;
      const isDeviant = (isLarge === 1 && ((emid >>> 8) & 0x0f) === 4) ? 1 : 0;
      const isPrimary = (stem.toLowerCase() === arcEm.toLowerCase()) ? 1 : 0;
      const mon = dbMons.get(emid);
      const p = parseDtTune(raw, `${fn}:${e.name}`);
      dttCnt++;

      if (p.rage2) rage2Count++;
      if (p.speedMultState5cdc2 !== null) blk2CHits.push(`${em}=${fmtF(p.speedMultState5cdc2)}`);

      const dbBaseHp = mon ? mon.base_hp : '';
      let hpMatch = '';
      if (mon && isPrimary) {
        hpDbChecked++;
        hpMatch = (mon.base_hp === p.baseHp) ? 1 : 0;
        if (hpMatch) hpDbMatch++;
      }

      const fmtTriple = (t) => t ? `${t.normal}/${t.enraged}/${t.exhausted}` : '';
      const sense0 = p.sense[0]
        ? `t${p.sense[0].type}:r=${p.sense[0].ranges.map(fmtF).join(',')};ang=${p.sense[0].anglesDeg.map(a => fmtF(a)).join(',')}`
        : '';
      const aiDist0 = p.aiDist[0] ? p.aiDist[0].map(fmtF).join(',') : '';
      const exhaustRankTags = p.exhaust
        ? p.exhaust.rankLists.map(l => `${l.staminaVal}(n=${l.cnt})`).join(';')
        : '';
      const exhaustDrainSample = p.exhaust
        ? p.exhaust.actionDrains.slice(0, 12).map(d => `${d.actionStatus}:${d.actionNo}=${d.staminaDelta}`).join(';')
        : '';
      const tail5Str = `${fmtF(p.tail5.f32_7C)},${fmtF(p.tail5.f32_80)},${fmtF(p.tail5.f32_84)},${p.tail5.u32_88},${p.tail5.u32_8C}`;

      dttRows.push([
        em,
        arcEm,
        stem,
        emid,
        isLarge,
        isDeviant,
        isPrimary,
        mon?.name || '',
        zhNames.get(em) || '',
        p.baseHp,
        dbBaseHp,
        hpMatch,
        p.hdrCountsHex,
        p.hdrFlagsHex,
        p.hasMeat1 ? 1 : 0,
        p.rage ? 1 : 0,
        p.rage ? p.rage.threshold : '',
        p.rage ? p.rage.durF : '',
        p.rage ? fmtF(p.rage.durF / 60) : '',
        p.rage ? fmtF(p.rage.speedMult) : '',
        p.rage ? fmtF(p.rage.atkMult) : '',
        p.rage ? fmtF(p.rage.defMult) : '',
        p.rage ? p.rage.hpMults.map(fmtF).join(',') : '',
        p.rage ? p.rage.deviantLvlMults.map(fmtF).join(',') : '',
        p.rage2 ? 1 : 0,
        p.speedMultState5cdc2 === null ? '' : fmtF(p.speedMultState5cdc2),
        p.exhaust ? 1 : 0,
        p.exhaust ? p.exhaust.durF : '',
        p.exhaust ? fmtF(p.exhaust.durF / 60) : '',
        exhaustRankTags,
        p.exhaust ? p.exhaust.actionDrains.length : 0,
        exhaustDrainSample,
        p.capture ? p.capture.tranqThresh : '',
        p.capture ? (p.capture.capturable ? 1 : 0) : 0,
        p.capture ? p.capture.limpPcts.join(',') : '',
        p.capture ? p.capture.capturePcts.join(',') : '',
        p.trapsFlash ? fmtTriple(p.trapsFlash.pitfall) : '',
        p.trapsFlash ? fmtTriple(p.trapsFlash.flash) : '',
        p.trapsFlash ? fmtTriple(p.trapsFlash.shock) : '',
        p.trapsFlash ? fmtTriple(p.trapsFlash.special3) : '',
        p.sense.length,
        sense0,
        p.aiDist.length,
        aiDist0,
        p.hate1 ? 1 : 0,
        p.hate2 ? 1 : 0,
        p.mountActCnt,
        p.hasMountSeat144 ? 1 : 0,
        p.hasMountTune12 ? 1 : 0,
        p.pinHunter.map(x => fmtF(x.pinMax)).join(','),
        p.pinProwler.map(x => fmtF(x.pinMax)).join(','),
        tail5Str,
        p.bytes,
        sha256Hex(raw).slice(0, 16),
      ]);

      // 3. All 8 status slots for this dttune
      const dbStMap = isPrimary ? dbStatus.get(emid) : null;
      for (const [stName, key] of STATUS_SLOTS) {
        const slot = p.status[key];
        const dbRow = dbStMap ? dbStMap.get(stName) : null;
        const cmp = compareStatusWithDb(stName, slot, dbRow);
        if (cmp.dbHasRow) {
          stDbChecked++;
          if (cmp.matchStrict) stStrictMatch++;
          if (cmp.matchFloorDur) stFloorMatch++;
          if (cmp.diffNote.startsWith('db_zero_file_present')) stDbZeroFilePresent++;
          if (!cmp.matchStrict) {
            stDiffList.push(`${em}(${mon?.name || ''}) ${stName}: ${cmp.diffNote}`);
          }
        }
        statusRows.push([
          em,
          arcEm,
          emid,
          isLarge,
          isDeviant,
          isPrimary,
          mon?.name || '',
          zhNames.get(em) || '',
          stName,
          slot ? 1 : 0,
          slot ? '0x' + slot.off.toString(16) : '',
          slot ? slot.initial : '',
          slot ? slot.decayAF : '',
          slot ? slot.decayB : '',
          slot ? slot.durF : '',
          slot ? fmtF(slot.durF / 60) : '',
          slot ? slot.increase : '',
          slot ? slot.max : '',
          slot ? (stName === 'poison' ? slot.tickDmg : stName === 'blast' ? slot.blastDmg : '') : '',
          slot ? (stName === 'poison' ? slot.tickIntervalF : '') : '',
          slot ? (stName === 'poison' ? slot.totalDmg : '') : '',
          cmp.dbHasRow,
          dbRow ? dbRow.initial : '',
          dbRow ? dbRow.increase : '',
          dbRow ? dbRow.max : '',
          dbRow ? dbRow.duration : '',
          dbRow ? dbRow.damage : '',
          cmp.matchStrict,
          cmp.matchFloorDur,
          cmp.diffNote,
        ]);
      }

      if (isDeviant && isPrimary) {
        const devMults = p.rage ? p.rage.deviantLvlMults : [];
        deviantSummary.push({
          em,
          name: mon?.name || '',
          nameZh: zhNames.get(em) || '',
          baseHp: p.baseHp,
          rageThresh: p.rage?.threshold ?? '',
          rageDurS: p.rage ? fmtF(p.rage.durF / 60) : '',
          rageSpd: p.rage ? fmtF(p.rage.speedMult) : '',
          rageAtk: p.rage ? fmtF(p.rage.atkMult) : '',
          rageDef: p.rage ? fmtF(p.rage.defMult) : '',
          devM1: devMults.length ? fmtF(devMults[0]) : '',
          devM10: devMults.length >= 10 ? fmtF(devMults[9]) : '',
          devM17: devMults.length >= 17 ? fmtF(devMults[16]) : '',
          exhDurS: p.exhaust ? fmtF(p.exhaust.durF / 60) : '',
          limpCapG: p.capture ? `${p.capture.limpPcts[4]}/${p.capture.capturePcts[4]}` : 'none',
          pitfall: p.trapsFlash ? fmtTriple(p.trapsFlash.pitfall) : '',
          flash: p.trapsFlash ? fmtTriple(p.trapsFlash.flash) : '',
          shock: p.trapsFlash ? fmtTriple(p.trapsFlash.shock) : '',
          poisonInit: p.status.poison_34?.initial ?? '-',
          sleepInit: p.status.sleep_38?.initial ?? '-',
          paraInit: p.status.para_3C?.initial ?? '-',
          koInit: p.status.ko_40?.initial ?? '-',
          blastInit: p.status.blast_54 ? `${p.status.blast_54.initial}(${p.status.blast_54.blastDmg})` : '-',
          hasActionTune: hasActionTuneInArc ? 1 : 0,
          hyperFiles: hyperCountInArc,
        });
      }
    }

    // 4a. dou_mou_ka (Hyper XFS v0x10)
    const arcEmid = emToEmid(arcEm);
    const arcIsLarge = arcEm.startsWith('ems') ? 0 : 1;
    const arcIsDeviant = (arcIsLarge === 1 && ((arcEmid >>> 8) & 0x0f) === 4) ? 1 : 0;
    const arcMon = dbMons.get(arcEmid);

    for (const e of arc.entries.filter(x => x.typeHash === T_DOUMOUKA)) {
      const raw = inflateEntry(arcBuf, e, fn);
      const xfs = parseXfs(raw, `${fn}:${e.name}`);
      const s = summarizeDouMouKa(xfs);
      xfsCnt++;
      const tier = /_G$/i.test(e.name) ? 'G' : 'HR';
      hyperActRows.push([
        arcEm,
        arcEmid,
        arcIsLarge,
        arcIsDeviant,
        arcMon?.name || '',
        zhNames.get(arcEm) || '',
        'dou_mou_ka',
        tier,
        e.name,
        '0x' + e.typeHash.toString(16).padStart(8, '0'),
        raw.length,
        sha256Hex(raw).slice(0, 16),
        s.xfsVer,
        fmtF(s.partsVitalOther),
        fmtF(s.kariWazaOther),
        fmtF(s.supportOther),
        fmtF(s.meatOther),
        fmtF(s.staminaSubRate),
        fmtF(s.ikariRate),
        fmtF(s.eatRateChange),
        fmtF(s.staminaTimeVal),
        s.buiFirstRand,
        s.partsChangeCnt,
        s.partsChangeSummary,
        s.partsAuraCnt,
        s.partsAuraSummary,
        s.modifyActionGrpCnt,
        s.modifyActionEntryCnt,
        s.modifyActionSummary,
        s.modifyShellGrpCnt,
        s.modifyShellEntryCnt,
        s.modifyShellSummary,
        '', '', '', '', '', '', '',
      ]);
    }

    // 4b. action_tune (rFreeUseParam FUP v2)
    for (const e of arc.entries.filter(x => x.typeHash === T_FREEUSEPARAM)) {
      if (!/action_tune/i.test(e.name)) {
        fupOtherCnt++;
        if (otherFupNames.length < 10) otherFupNames.push(`${arcEm}:${e.name}`);
        continue;
      }
      const raw = inflateEntry(arcBuf, e, fn);
      const fup = parseFreeUseParam(raw, `${fn}:${e.name}`);
      fupActCnt++;
      hyperActRows.push([
        arcEm,
        arcEmid,
        arcIsLarge,
        arcIsDeviant,
        arcMon?.name || '',
        zhNames.get(arcEm) || '',
        'action_tune',
        '',
        e.name,
        '0x' + e.typeHash.toString(16).padStart(8, '0'),
        raw.length,
        sha256Hex(raw).slice(0, 16),
        '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '',
        fup.ver,
        fup.s32Count,
        fup.f32Count,
        fup.vec3Count,
        fup.s32s.join(','),
        fup.f32s.map(fmtF).join(','),
        fup.vec3s.map(v => `(${fmtVec3(v)})`).join(';'),
      ]);
    }
  }

  const out1 = writeTsv(path.join(outDir, 'gu-dtbase-all.tsv'), [
    'em', 'arc_em', 'entry_stem', 'emid', 'is_large', 'is_deviant', 'is_primary', 'name_en', 'name_zh',
    'base_scale', 'size', 'rank', 'nando', 'sp_die_damage_type', 'damage_on_bit_hex', 'damage_on_bit_flags',
    'u8_b8', 'fly_ofs', 'swim_top_ofs', 'swim_bottom_ofs', 'tenjo_ofs', 'moguri_base_ofs', 'drop_data_s8',
    'saka_type', 'saka_pos0', 'saka_pos1', 'saka_pos2', 'saka_pos3', 'hokan_speed',
    'joint', 'rot_rate', 'rot_speed', 'push_hit_stand_ofs', 'push_hit_fly_ofs', 'push_hit_kabe_ofs', 'push_hit_radius',
    'flags13', 'blk84_rows', 'blk8c_u16s', 'blk80_cnt', 'blk70_cnt', 'damage_sel', 'blk_ac_cnt', 'blk_b0_cnt',
    'blk90_cnt', 'blk_b4_cnt', 'blk7c_grp_cnt', 'blk7c_item_cnts', 'bytes', 'sha256_16',
  ], dtbRows);

  const out2 = writeTsv(path.join(outDir, 'gu-dttune-rage-exhaust-all.tsv'), [
    'em', 'arc_em', 'entry_stem', 'emid', 'is_large', 'is_deviant', 'is_primary', 'name_en', 'name_zh',
    'base_hp', 'db_base_hp', 'hp_match', 'hdr_counts_hex', 'hdr_flags_hex', 'has_meat1',
    'rage_present', 'rage_thresh', 'rage_dur_f', 'rage_dur_s', 'rage_speed_mult', 'rage_atk_mult', 'rage_def_mult',
    'rage_hp_mults_10', 'deviant_lvl_rage_mults_17', 'rage2_present', 'speed_mult_state5cdc2',
    'exhaust_present', 'exhaust_dur_f', 'exhaust_dur_s', 'exhaust_rank_stamina_lists',
    'exhaust_action_drain_cnt', 'exhaust_action_drains_sample12',
    'tranq_thresh', 'capturable', 'limp_pcts_5', 'capture_pcts_5',
    'trap_pitfall_n_r_e', 'flash_n_r_e', 'trap_shock_n_r_e', 'trap_s3_n_r_e',
    'sense_cnt', 'sense0_summary', 'ai_dist_cnt', 'ai_dist0', 'has_hate1', 'has_hate2',
    'mount_act_cnt', 'has_mount_seat144', 'has_mount_tune12',
    'pin_hunter_max', 'pin_prowler_max', 'tail5_f7c_f80_f84_u88_u8c', 'bytes', 'sha256_16',
  ], dttRows);

  const out3 = writeTsv(path.join(outDir, 'gu-dttune-status-all.tsv'), [
    'em', 'arc_em', 'emid', 'is_large', 'is_deviant', 'is_primary', 'name_en', 'name_zh',
    'status', 'present', 'file_off_hex', 'initial', 'decay_a_f', 'decay_b', 'duration_f', 'duration_s',
    'increase', 'max', 'extra1_poison_tick_or_blast_dmg', 'extra2_poison_tick_interval_f', 'poison_total_dmg',
    'db_has_row', 'db_initial', 'db_increase', 'db_max', 'db_duration_s', 'db_damage',
    'match_strict', 'match_floor_dur', 'diff_note',
  ], statusRows);

  const out4 = writeTsv(path.join(outDir, 'gu-hyper-and-actiontune-all.tsv'), [
    'em', 'emid', 'is_large', 'is_deviant', 'name_en', 'name_zh',
    'kind', 'tier', 'entry_name', 'type_hash', 'bytes', 'sha256_16',
    'xfs_ver', 'parts_vital_other', 'kari_waza_other', 'support_other', 'meat_other',
    'stamina_sub_rate', 'ikari_rate', 'eat_rate_change', 'stamina_time_val', 'bui_first_rand',
    'parts_change_cnt', 'parts_change_summary', 'parts_aura_cnt', 'parts_aura_summary',
    'modify_action_grp_cnt', 'modify_action_entry_cnt', 'modify_action_summary',
    'modify_shell_grp_cnt', 'modify_shell_entry_cnt', 'modify_shell_summary',
    'fup_ver', 's32_cnt', 'f32_cnt', 'vec3_cnt', 's32_values', 'f32_values', 'vec3_values',
  ], hyperActRows);

  console.log(`RUN PASS: arcs=${arcFiles.length} regPairs=${regPairs.length} dtbase=${dtbCnt} dttune=${dttCnt} dou_mou_ka=${xfsCnt} action_tune=${fupActCnt} (non_actiontune_fup=${fupOtherCnt})`);
  if (otherFupNames.length) console.log(`  non-action_tune FUP samples: ${otherFupNames.join(', ')}`);
  console.log(`  dtt+0x78 rage2 present in retail: ${rage2Count}/${dttCnt}`);
  console.log(`  dtt+0x2C speedMultState5cdc2 hits (${blk2CHits.length}): ${blk2CHits.join(', ')}`);
  console.log(`  mhgu.db baseHp match: ${hpDbMatch}/${hpDbChecked}`);
  console.log(`  mhgu.db status match (${stDbChecked} rows): strict=${stStrictMatch}/${stDbChecked} (${(stStrictMatch * 100 / stDbChecked).toFixed(2)}%), floorDur=${stFloorMatch}/${stDbChecked} (${(stFloorMatch * 100 / stDbChecked).toFixed(2)}%), dbZeroFilePresent=${stDbZeroFilePresent}`);
  for (const d of stDiffList) console.log(`    ST_DIFF: ${d}`);
  for (const o of [out1, out2, out3, out4]) {
    console.log(`  OUT: ${o.path} | rows=${o.rows} | bytes=${o.bytes} | sha256=${o.sha256}`);
  }
  console.log(`\n=== 18 Deviants Summary (${deviantSummary.length}) ===`);
  for (const d of deviantSummary) {
    console.log(`  ${d.em}\t${d.name}\t${d.nameZh}\tHP=${d.baseHp}\trage=${d.rageThresh}/${d.rageDurS}s/spd=${d.rageSpd}/atk=${d.rageAtk}/def=${d.rageDef}\tdevM=${d.devM1}/${d.devM10}/${d.devM17}\texh=${d.exhDurS}s\tlimpCapG=${d.limpCapG}\tpit=${d.pitfall}\tfl=${d.flash}\tshk=${d.shock}\tP/S/Pa/KO/B=${d.poisonInit}/${d.sleepInit}/${d.paraInit}/${d.koInit}/${d.blastInit}\tactTune=${d.hasActionTune}`);
  }
}

const USAGE_TEXT =
  'Usage: node MHGU/tools/mhgu/build-monster-tuning-kb.mjs --selftest | --run ' +
  '[--out <dir>] [--arc-dir <dir>] [--flat <path>] [--db <path>] [--parts-tsv <tsv>]\n' +
  '  Env: MHGU_ARC_DIR or MHGU_ROMFS, MHGU_FLAT (or MHGU_FLAT_BIN / FLAT), MHGU_DB, MHGU_KB_OUT (or MHGU_KB_OUT_DIR)';

function parseArgs(argv) {
  const opts = { selftest: false, run: false };
  const nextVal = (flag, idx) => {
    if (idx + 1 >= argv.length || argv[idx + 1].startsWith('--')) {
      throw new Error(`Missing value for ${flag}`);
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
    else if (a === '--db') { opts.db = nextVal(a, i); i++; }
    else if (a === '--parts-tsv') { opts.partsTsv = nextVal(a, i); i++; }
    else throw new Error(`Unknown option: ${a}`);
  }
  return opts;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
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
  if (opts.selftest) runSelfTest();
  if (opts.run) {
    const resolved = resolveTuningPaths(opts);
    if (!resolved.arcDir || !resolved.flatPath || !resolved.dbPath || !resolved.outDir) {
      console.error(`ERROR: --run requires --arc-dir (or MHGU_ROMFS), --flat (or MHGU_FLAT), --db (or MHGU_DB), and --out (or MHGU_KB_OUT).\n${USAGE_TEXT}`);
      process.exit(2);
    }
    await runExtract(opts);
  }
}
