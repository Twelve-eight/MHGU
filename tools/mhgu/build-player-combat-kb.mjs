#!/usr/bin/env node
// SPDX-License-Identifier: MIT
/**
 * build-player-combat-kb.mjs
 *
 * Clean-room MHGU binary combat knowledge-base extractor (MIT License, zero embedded game data).
 * Builds two structured TSV datasets from the user's local read-only MHGU 1.4.0 ROMFS and
 * optional ARM32 flat mirror (`flat_off = vaddr + 0x100`):
 *
 *   1. gu-player-weapons-combat-all.tsv
 *      - All 15 player weapons (`w00..w04, w06..w15`, covering melee, Bow, LBG/HBG, IG, Prowler)
 *        plus shared player quest pack `arc/player/quest/com.arc` (`weapon_code=com`):
 *        * `HDP`  (`HDP\0` v0x20160209, 56 B/row per ARM32 0x168960 & 0x2b734c..0x2b780c)
 *        * `HTS`  (`HTS\0` v0x20131015 via ./player-combat.mjs `readHts`)
 *        * `PMA`  (`rPlayerManyAttacks` 0x18a9225c via ./player-combat.mjs `readPma`)
 *        * `FUP`  (`FUP\0` 0x496f8f22 via ./player-combat.mjs `readFup`)
 *        * `LMT`  (`LMT\0` v0x43 via ./lmt.mjs `readLmt`, enriched with +0x34 32x u16 slot
 *                  eventId header decoding per ARM32 0x280984..0x280b4c & 0x2824a8)
 *        * `SHELL_HDS` / `SHELL_HTS` (`arc/shell/pl/*.arc` + bowgun core shell pack
 *                  `arc/player/quest/wbc.arc` (`weapon_code=wbc`), 56 B player-projectile HDS
 *                  per ARM32 0x168e98 & companion HTS geometry)
 *        * `AMMO_BGSD` / `AMMO_RAPS` / `AMMO_SQUS` (`table/bowgunShellData.bgsd`,
 *                  `table/rapidshotData.raps`, `table/squatshotData.squs`)
 *
 *   2. gu-player-reactions-and-arts-all.tsv
 *      - `REACTION_HDE` (79 indexed HDE/enemy reaction slots 0..78 decoded directly from ARM32
 *        switch tables in 0x2ee508, 0x2f0670, 0x2f147c, 0x2f1c60, 0x2f1918, 0x2f2874)
 *      - `REACTION_DISPATCH79` (exact 79-way inner reaction dispatcher 0x2f2320 for motion_id
 *        2..80 + 96-entry airborne remap table 0x2f259c inside 0x2f22e8)
 *      - `HUNTER_ART` (all 191 `table/hunterArtsData.hta` records via ./arts.mjs `decodeArts`
 *        + official chS strings via ./gmd.mjs `readGmd`, with ARM32-proven normal gauge cost
 *        0x287938, SP gauge cost 0x287930, SP duration timer 0x278e08, and gauge types)
 *      - `HUNTER_ART_CMD` (all 168 `wNN_m.arc` `plcmd_wNN_sa*_lv*` XFS command bindings via ./lib/xfs.mjs)
 *      - `FELYNE_FOOD_SKILL` (all 66 `table/catSkillData.cskd` kitchen/food skills + `catSkillData_chS.gmd`,
 *        direct ARM32 0x2864d4 consumer for sk31/sk32/sk50/sk56 reaction & melee gates)
 *
 * Usage:
 *   node MHGU/tools/mhgu/build-player-combat-kb.mjs --selftest
 *   node MHGU/tools/mhgu/build-player-combat-kb.mjs --run [--romfs <dir>] [--flat <path>] [--out <dir>]
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readArc, inflateEntry, packArc } from './arc.mjs';
import {
  readHts, writeHts, readPma, writePma, readFup, writeFup,
  TYPE_HTS, TYPE_PMA, TYPE_FUP,
} from './player-combat.mjs';
import { readLmt, EVENT_SLOT_OFFSETS } from './lmt.mjs';
import { decodeArts, weaponOf } from './arts.mjs';
import { parseXfs } from './lib/xfs.mjs';
import { readGmd } from './gmd.mjs';

export const HDP_MAGIC = 'HDP\0';
export const HDS_MAGIC = 'HDS\0';
export const HITDATA_VERSION = 0x20160209;
export const HITDATA_HEADER_SIZE = 0x10;
export const HITDATA_RECORD_SIZE = 0x38; // 56 B

export const TYPE_HDP = 0x4e2ef008;
export const TYPE_HDS = 0x4eb68cee;
export const TYPE_LMT = 0x76820d81;
export const TYPE_XFS_CMD = 0x2d0754a8;

export const CSKD_RECORD_SIZE = 19;
export const CSKD_VERSION_U32 = 0x41f80000; // 31.0f
export const BGSD_VERSION_U32 = 0x3f800000; // 1.0f
export const RAPS_VERSION_U32 = 0x3f99999a; // 1.2f
export const SQUS_VERSION_U32 = 0x3f99999a; // 1.2f
export const FLAT_VA_BIAS = 0x100;

export const WEAPON_CATALOG = [
  { id: 0, code: 'w00', en: 'GS', zh: '大剑', shieldClass: 'medium(15/40)' },
  { id: 1, code: 'w01', en: 'SnS', zh: '片手剑', shieldClass: 'light(15/21)' },
  { id: 2, code: 'w02', en: 'Hammer', zh: '大锤', shieldClass: 'none' },
  { id: 3, code: 'w03', en: 'Lance', zh: '长枪', shieldClass: 'heavy(40/50)' },
  { id: 4, code: 'w04', en: 'HBG', zh: '重弩', shieldClass: 'light_shield_mod(15/21)' },
  { id: 6, code: 'w06', en: 'LBG', zh: '轻弩', shieldClass: 'none' },
  { id: 7, code: 'w07', en: 'LS', zh: '太刀', shieldClass: 'none' },
  { id: 8, code: 'w08', en: 'SA', zh: '斩击斧', shieldClass: 'none' },
  { id: 9, code: 'w09', en: 'GL', zh: '铳枪', shieldClass: 'heavy(40/50)' },
  { id: 10, code: 'w10', en: 'Bow', zh: '弓', shieldClass: 'none' },
  { id: 11, code: 'w11', en: 'DB', zh: '双剑', shieldClass: 'none' },
  { id: 12, code: 'w12', en: 'HH', zh: '狩猎笛', shieldClass: 'none' },
  { id: 13, code: 'w13', en: 'IG', zh: '操虫棍', shieldClass: 'none' },
  { id: 14, code: 'w14', en: 'CB', zh: '盾斧', shieldClass: 'medium(15/40)' },
  { id: 15, code: 'w15', en: 'Prowler', zh: '猎猫', shieldClass: 'medium(15/40)' },
];

const WEAPON_BY_CODE = new Map(WEAPON_CATALOG.map((w) => [w.code, w]));
const WEAPON_BY_ZH = new Map(WEAPON_CATALOG.map((w) => [w.zh, w]));

// ARM32 switch table descriptors inside main.140.flat.bin (`flat_off = va + 0x100`) [C].
export const REACTION_SWITCH_SPECS = {
  GUARD_UNBLOCKABLE: { va: 0x2f06b8, count: 46, keyOffset: 25 },
  SW15_SUPERARMOR:   { va: 0x2f14a8, count: 75, keyOffset: 1 },
  SW17_SUPERARMOR_B: { va: 0x2f17f4, count: 46, keyOffset: 25 },
  SW8_MAIN:          { va: 0x2ef98c, count: 73, keyOffset: 2 },
  SW9_ROAR:          { va: 0x2efbec, count: 11, keyOffset: 37 },
  SW10_FILTER:       { va: 0x2efcb0, count: 73, keyOffset: 1 },
  SW18_AIR_1C60:     { va: 0x2f1ce0, count: 41, keyOffset: 21 },
  SW20_BIND_1C60:    { va: 0x2f2034, count: 25, keyOffset: 48 },
  DISPATCH_79:       { va: 0x2f2320, count: 79, keyOffset: 2 },
  AIR_REMAP_96:      { va: 0x2f259c, count: 96, keyOffset: 4 },
};

// ARM32 0x288740..0x288950 & 0x283a50..0x283ad8 LMT Slot 0 eventId -> priority / state class [C].
const LMT_SLOT0_EVENT_CLASS = new Map([
  [1, 'prio0'],
  [2, 'prio2'],
  [3, 'prio1_or_0'],
  [4, 'prio5'],
  [5, 'prio6'],
  [6, 'prio7'],
  [7, 'prio8'],
  [8, 'prio15_st21_22'],
  [10, 'chk_2e92d0'],
  [11, 'prio12_st17'],
  [12, 'prio13_st16'],
  [13, 'prio14_st21_22'],
  [16, 'prio16'],
  [17, 'prio17'],
  [18, 'chk_308650'],
  [19, 'prio9'],
  [20, 'prio10'],
  [22, 'prio18'],
  [23, 'prio11'],
  [29, 'prio19'],
  [30, 'prio20'],
  [33, 'model_st2'],
  [34, 'model_st3'],
  [35, 'model_st4'],
  [36, 'model_st0'],
]);

function resolveRomfsDirFromEnv(explicit = process.env.MHGU_ROMFS) {
  if (!explicit) return null;
  const trimmed = String(explicit).replace(/[\\/]+$/, '');
  if (path.basename(trimmed).toLowerCase() === 'nativenx') return trimmed;
  for (const cand of [
    path.join(trimmed, 'nativeNX'),
    path.join(trimmed, 'romfs', 'nativeNX'),
  ]) {
    if (fs.existsSync(cand)) return cand;
  }
  return trimmed;
}

function resolveFlatPathFromEnv(explicit = process.env.MHGU_FLAT || process.env.MHGU_FLAT_BIN || process.env.FLAT) {
  return explicit ? String(explicit).replace(/[\\/]+$/, '') : null;
}

function resolveOutDirFromEnv(explicit = process.env.MHGU_KB_OUT || process.env.MHGU_KB_OUT_DIR) {
  return explicit ? String(explicit).replace(/[\\/]+$/, '') : null;
}

export const KANA_RE = /[\u3040-\u309F\u30A0-\u30FF\u31F0-\u31FF\uFF65-\uFF9F]/;

export const WEAPONS_COMBAT_HEADERS = [
  'weapon_id', 'weapon_code', 'weapon_name_zh', 'record_kind', 'source_arc', 'entry_name',
  'row_index', 'sub_index', 'start_frame', 'duration', 'motion_value', 'dmg_type',
  'ko_val', 'exhaust_val', 'sharp_raw_mult', 'part_break_mult', 'weapon_gauge',
  'art_gauge_gain', 'valor_gauge_gain', 'alchemy_gauge_gain', 'mount_tbl_idx',
  'hts_group', 'max_reach_cm', 'shape_summary', 'lmt_slot0_events', 'lmt_slot1_3_events',
  'flags_hex', 'extra_params', 'evidence_grade', 'notes',
];

export const REACTIONS_ARTS_HEADERS = [
  'record_kind', 'id', 'sub_id', 'weapon_code', 'weapon_name_zh', 'category_or_group',
  'level_or_tier', 'name_zh', 'primary_va', 'secondary_va', 'guard_policy',
  'superarmor_policy', 'invuln_or_air_policy', 'skill_gate', 'state_action_out',
  'normal_gauge_max', 'sp_gauge_max', 'sp_duration_timer', 'gauge_type_info',
  'cmd_or_extra', 'desc_zh', 'evidence_grade', 'notes',
];

const hex32 = (v) => '0x' + (v >>> 0).toString(16).padStart(8, '0');
const hex16 = (v) => '0x' + ((v >>> 0) & 0xffff).toString(16).padStart(4, '0');
const hex8 = (v) => '0x' + ((v >>> 0) & 0xff).toString(16).padStart(2, '0');
export const sha256Hex = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

export function fmtFixed(v, digits = 2) {
  if (typeof v !== 'number' || !Number.isFinite(v)) {
    throw new Error(`Non-finite numeric value: ${v}`);
  }
  const clean = (v === 0 || Object.is(v, -0)) ? 0 : v;
  const s = clean.toFixed(digits);
  return /^-0(?:\.0+)?$/.test(s) ? s.slice(1) : s;
}

export function fmtVec3(vec, digits = 1) {
  return `${fmtFixed(vec[0], digits)},${fmtFixed(vec[1], digits)},${fmtFixed(vec[2], digits)}`;
}

function normPath(p) {
  return String(p ?? '').replace(/\\/g, '/');
}

function tsvEscape(val) {
  if (val === undefined || val === null) return '';
  if (typeof val === 'number') {
    if (!Number.isFinite(val)) throw new Error(`TSV cell contains non-finite number: ${val}`);
    const clean = (val === 0 || Object.is(val, -0)) ? 0 : val;
    return String(clean);
  }
  if (typeof val === 'object') {
    throw new Error(`TSV cell received raw object instead of scalar string`);
  }
  const s = String(val).replace(/[\t\r\n]+/g, ' ').trim();
  if (/^-0(?:\.0+)?$/.test(s)) return s.slice(1);
  return s;
}

export function formatTsv(headers, rows) {
  const lines = [headers.map(tsvEscape).join('\t')];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const cells = headers.map((h) => tsvEscape(row[h]));
    if (cells.length !== headers.length) {
      throw new Error(`formatTsv row[${i}] column mismatch: ${cells.length} != ${headers.length}`);
    }
    lines.push(cells.join('\t'));
  }
  return lines.join('\n') + '\n';
}

export function validateTsvText(text, expectedCols, label = '<tsv>') {
  if (text.charCodeAt(0) === 0xfeff) throw new Error(`${label}: UTF-8 BOM detected`);
  if (KANA_RE.test(text)) throw new Error(`${label}: Japanese kana detected`);
  const lines = text.split('\n');
  if (lines[lines.length - 1] !== '') throw new Error(`${label}: missing trailing LF`);
  let badCols = 0;
  for (let i = 0; i < lines.length - 1; i++) {
    const line = lines[i];
    if (line.includes('\r')) throw new Error(`${label}: CR detected at line ${i + 1}`);
    const cols = line.split('\t');
    if (cols.length !== expectedCols) badCols++;
    for (let c = 0; c < cols.length; c++) {
      const cell = cols[c];
      if (cell === 'NaN' || cell === 'Infinity' || cell === '-Infinity'
          || cell === 'undefined' || cell === '[object Object]'
          || /^-0(?:\.0+)?$/.test(cell)) {
        throw new Error(`${label}: forbidden cell value ${JSON.stringify(cell)} at line ${i + 1} col ${c + 1}`);
      }
    }
  }
  if (badCols > 0) throw new Error(`${label}: ${badCols} rows had != ${expectedCols} columns`);
  return { lineCount: lines.length - 1, dataRows: lines.length - 2, cols: expectedCols };
}

export function computeMaxReachCm(item) {
  const r = Number.isFinite(item.radius) ? item.radius : 0;
  const p0 = item.p0 || [0, 0, 0];
  const p1 = item.p1 || [0, 0, 0];
  const d0 = Math.hypot(p0[0], p0[1], p0[2]);
  if (item.shapeType === 0) return d0 + r;
  const d1 = Math.hypot(p1[0], p1[1], p1[2]);
  return Math.max(d0, d1) + r;
}

export function decodeDmgType(attr0c) {
  const low = attr0c & 0xff;
  const tags = [];
  if (low === 0) tags.push('none');
  else if (low === 1) tags.push('impact');
  else if (low === 2) tags.push('cut');
  else if (low === 3) tags.push('shot');
  else if (low === 4) tags.push('fixed_or_bomb');
  else tags.push(`type_${low}`);
  const hi = (attr0c >>> 8) & 0xffffff;
  if (hi !== 0) tags.push(`hi=0x${hi.toString(16)}`);
  return tags.join('|');
}

// ---------------------------------------------------------------------------
// 1. Player HDP\0 (56 B, ARM32 0x168960) & Shell HDS\0 (56 B, ARM32 0x168e98)
// ---------------------------------------------------------------------------

export function readHdp(input, label = '<HDP>') {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (buf.length < HITDATA_HEADER_SIZE) {
    throw new Error(`${label}: buffer too small (${buf.length} B) for HDP header`);
  }
  const magic = buf.toString('latin1', 0, 4);
  if (magic !== HDP_MAGIC) {
    throw new Error(`${label}: bad HDP magic ${JSON.stringify(magic)} (expected "HDP\\0")`);
  }
  const version = buf.readUInt32LE(4);
  if (version !== HITDATA_VERSION) {
    throw new Error(`${label}: unsupported HDP version ${hex32(version)} (expected ${hex32(HITDATA_VERSION)})`);
  }
  const count = buf.readUInt32LE(8);
  const reserved = buf.readUInt32LE(12);
  if (reserved !== 0) {
    throw new Error(`${label}: unexpected non-zero HDP header +0x0C (${hex32(reserved)})`);
  }
  const expected = HITDATA_HEADER_SIZE + count * HITDATA_RECORD_SIZE;
  if (buf.length !== expected) {
    throw new Error(`${label}: HDP length ${buf.length} B != 16 + ${count}*56 = ${expected} B`);
  }

  const rows = [];
  for (let i = 0; i < count; i++) {
    const o = HITDATA_HEADER_SIZE + i * HITDATA_RECORD_SIZE;
    const sharpRawMult = buf.readFloatLE(o + 0x28);
    const partBreakMult = buf.readFloatLE(o + 0x2c);
    if (!Number.isFinite(sharpRawMult) || !Number.isFinite(partBreakMult)) {
      throw new Error(`${label}: row[${i}] contains non-finite float at +0x28/+0x2c`);
    }
    const koSigned = buf.readInt8(o + 0x22);
    rows.push({
      index: i,
      startFrame: buf.readInt16LE(o + 0x00),
      duration: buf.readInt16LE(o + 0x02),
      motionValue: buf.readUInt16LE(o + 0x04),
      flags06: buf.readUInt16LE(o + 0x06),
      hitLevel08: buf.readUInt8(o + 0x08),
      byte09: buf.readUInt8(o + 0x09),
      flinchKb0a: buf.readUInt8(o + 0x0a),
      byte0b: buf.readUInt8(o + 0x0b),
      attr0c: buf.readUInt32LE(o + 0x0c),
      hitEffect10: buf.readUInt16LE(o + 0x10),
      u12_u17Hex: buf.subarray(o + 0x12, o + 0x18).toString('hex'),
      mask18Lo: buf.readUInt32LE(o + 0x18),
      mask18Hi: buf.readUInt32LE(o + 0x1c),
      htsGroup: buf.readUInt8(o + 0x20),
      byte21: buf.readUInt8(o + 0x21),
      koSigned,
      thresh23: buf.readUInt8(o + 0x23),
      thresh24: buf.readUInt8(o + 0x24),
      sharpCostFlag25: buf.readUInt8(o + 0x25),
      weaponGauge26: buf.readUInt8(o + 0x26),
      exhaustVal27: buf.readUInt8(o + 0x27),
      sharpRawMult,
      partBreakMult,
      artGaugeGain30: buf.readUInt16LE(o + 0x30),
      byte32: buf.readUInt8(o + 0x32),
      mountTblIdx33: buf.readUInt8(o + 0x33),
      valorGaugeGain34: buf.readUInt16LE(o + 0x34),
      alchemyGaugeGain36: buf.readUInt16LE(o + 0x36),
    });
  }
  return { format: 'HDP', version, count, rows };
}

export function readPlayerHds(input, label = '<HDS>') {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (buf.length < HITDATA_HEADER_SIZE) {
    throw new Error(`${label}: buffer too small (${buf.length} B) for HDS header`);
  }
  const magic = buf.toString('latin1', 0, 4);
  if (magic !== HDS_MAGIC) {
    throw new Error(`${label}: bad HDS magic ${JSON.stringify(magic)} (expected "HDS\\0")`);
  }
  const version = buf.readUInt32LE(4);
  if (version !== HITDATA_VERSION) {
    throw new Error(`${label}: unsupported HDS version ${hex32(version)} (expected ${hex32(HITDATA_VERSION)})`);
  }
  const count = buf.readUInt32LE(8);
  const reserved = buf.readUInt32LE(12);
  if (reserved !== 0) {
    throw new Error(`${label}: unexpected non-zero HDS header +0x0C (${hex32(reserved)})`);
  }
  const expected = HITDATA_HEADER_SIZE + count * HITDATA_RECORD_SIZE;
  if (buf.length !== expected) {
    throw new Error(`${label}: HDS length ${buf.length} B != 16 + ${count}*56 = ${expected} B`);
  }

  const rows = [];
  for (let i = 0; i < count; i++) {
    const o = HITDATA_HEADER_SIZE + i * HITDATA_RECORD_SIZE;
    const partBreakRawU32 = buf.readUInt32LE(o + 0x28);
    const partBreakMult = buf.readFloatLE(o + 0x28);
    if (!Number.isFinite(partBreakMult)) {
      throw new Error(`${label}: row[${i}] contains non-finite float at +0x28 (${hex32(partBreakRawU32)})`);
    }
    rows.push({
      index: i,
      startFrame: buf.readInt16LE(o + 0x00),
      duration: buf.readInt16LE(o + 0x02),
      motionValue: buf.readUInt16LE(o + 0x04),
      hitLevel06: buf.readUInt8(o + 0x06),
      byte07: buf.readUInt8(o + 0x07),
      flags08: buf.readUInt16LE(o + 0x08),
      byte0a: buf.readUInt8(o + 0x0a),
      flinchKb0b: buf.readUInt8(o + 0x0b),
      attr0c: buf.readUInt32LE(o + 0x0c),
      status10: buf.readUInt32LE(o + 0x10),
      status14: buf.readUInt32LE(o + 0x14),
      byte18: buf.readUInt8(o + 0x18),
      htsGroup: buf.readUInt8(o + 0x19),
      hitEffect1a: buf.readUInt16LE(o + 0x1a),
      byte1c: buf.readUInt8(o + 0x1c),
      koSigned: buf.readInt8(o + 0x1d),
      thresh1e: buf.readUInt8(o + 0x1e),
      thresh1f: buf.readUInt8(o + 0x1f),
      sharpCostFlag20: buf.readUInt8(o + 0x20),
      weaponGauge21: buf.readUInt8(o + 0x21),
      byte22: buf.readUInt8(o + 0x22),
      exhaustVal23: buf.readUInt8(o + 0x23),
      artGaugeGain26: buf.readUInt16LE(o + 0x26),
      partBreakMult,
      partBreakRawU32,
      byte2c: buf.readUInt8(o + 0x2c),
      valorGaugeGain2e: buf.readUInt16LE(o + 0x2e),
      alchemyGaugeGain30: buf.readUInt16LE(o + 0x30),
      tailHex32: buf.subarray(o + 0x32, o + 0x38).toString('hex'),
    });
  }
  return { format: 'HDS', version, count, rows };
}

// ---------------------------------------------------------------------------
// 2. LMT +0x34 4-Slot Event + 32x u16 Header EventId Decoder (ARM32 0x280984)
// ---------------------------------------------------------------------------

/**
 * Enrich ./lmt.mjs `readLmt` motions by decoding the 32x u16 per-bit eventId header
 * located immediately before each slot's `{ count, arrayOffset }` pair (`[slotBase - 0x40]`).
 * Verified at ARM32 0x280b28..0x280b4c & 0x2824a8.
 */
export function readLmtWithEventIds(buf, label = '<LMT>') {
  const lmt = readLmt(buf, label);
  const decodedMotions = [];
  for (const m of lmt.motions) {
    if (!m) continue;
    const slotDecoded = [];
    if (m.eventSlots) {
      for (const slot of m.eventSlots) {
        const headerStart = m.eventOffset + slot.slot * 0x48;
        if (headerStart + 0x40 > buf.length) {
          throw new Error(`${label} motion[${m.index}] slot ${slot.slot} header out of bounds`);
        }
        const bitEventIds = new Uint16Array(32);
        for (let b = 0; b < 32; b++) {
          bitEventIds[b] = buf.readUInt16LE(headerStart + b * 2);
        }
        const activeSpans = [];
        for (const e of slot.entries) {
          if (e.mask === 0) continue;
          const bits = [];
          for (let b = 0; b < 32; b++) {
            if ((e.mask >>> b) & 1) {
              const evId = bitEventIds[b];
              const cls = slot.slot === 0 ? LMT_SLOT0_EVENT_CLASS.get(evId) : null;
              bits.push(cls ? `ev${evId}(b${b}:${cls})` : `ev${evId}(b${b})`);
            }
          }
          activeSpans.push({
            startFrame: e.startFrame,
            endFrame: e.endFrame,
            mask: e.mask >>> 0,
            bits,
          });
        }
        slotDecoded.push({
          slot: slot.slot,
          entryCount: slot.count,
          nonZeroCount: slot.nonZeroCount,
          matchesFrameCount: slot.matchesFrameCount,
          activeSpans,
        });
      }
    }
    decodedMotions.push({
      index: m.index,
      frameCount: m.frameCount,
      flags: m.flags,
      eventOffset: m.eventOffset,
      floatTrackOffset: m.floatTrackOffset,
      eventsSkippedFlag2: m.eventsSkippedFlag2,
      trackCount: m.tracks.length,
      slotDecoded,
    });
  }
  return { version: lmt.version, totalSlots: lmt.motions.length, motions: decodedMotions };
}

function summarizeSlotSpans(slotInfo, prefix = '') {
  if (!slotInfo || slotInfo.activeSpans.length === 0) return '-';
  return slotInfo.activeSpans
    .map((sp) => `${prefix}${sp.bits.join('+')}[${sp.startFrame}..${sp.endFrame}]`)
    .join(';');
}

// ---------------------------------------------------------------------------
// 3. Bowgun Ammo & Prowler Cat Skill Tables (Direct ROMFS Binary)
// ---------------------------------------------------------------------------

export function readBowgunTable(input, { kind = 'AMMO', stride, expectedVersionU32, rel = '<bowgun>' }) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (buf.length < 8) throw new Error(`${rel}: too small (${buf.length} B)`);
  const verRaw = buf.readUInt32LE(0);
  const verF32 = buf.readFloatLE(0);
  if (verRaw !== expectedVersionU32) {
    throw new Error(`${rel}: unsupported ${kind} version ${hex32(verRaw)} (expected ${hex32(expectedVersionU32)})`);
  }
  const count = buf.readUInt32LE(4);
  const expected = 8 + count * stride;
  if (buf.length !== expected) {
    throw new Error(`${rel}: length ${buf.length} B != 8 + ${count}*${stride} = ${expected} B`);
  }
  const records = [];
  for (let i = 0; i < count; i++) {
    const o = 8 + i * stride;
    const bytes = [];
    for (let b = 0; b < stride; b++) bytes.push(buf[o + b]);
    records.push({
      index: i,
      bytes,
      hex: buf.subarray(o, o + stride).toString('hex'),
      u16_0: stride >= 2 ? buf.readUInt16LE(o) : 0,
      u16_1: stride >= 4 ? buf.readUInt16LE(o + 2) : 0,
    });
  }
  return { kind, rel, verRaw, verF32, count, stride, records };
}

export function readBowgunTables(romfsDir) {
  const specs = [
    { kind: 'AMMO_BGSD', rel: 'table/bowgunShellData.bgsd', stride: 4, expectedVersionU32: BGSD_VERSION_U32 },
    { kind: 'AMMO_RAPS', rel: 'table/rapidshotData.raps', stride: 4, expectedVersionU32: RAPS_VERSION_U32 },
    { kind: 'AMMO_SQUS', rel: 'table/squatshotData.squs', stride: 2, expectedVersionU32: SQUS_VERSION_U32 },
  ];
  const out = [];
  for (const sp of specs) {
    const fp = path.join(romfsDir, sp.rel);
    const buf = fs.readFileSync(fp);
    out.push(readBowgunTable(buf, sp));
  }
  return out;
}

export function readCatSkillData(cskdBuf, gmdBuf = null, label = 'catSkillData.cskd') {
  const buf = Buffer.isBuffer(cskdBuf) ? cskdBuf : Buffer.from(cskdBuf);
  if (buf.length < 8) throw new Error(`${label}: too small (${buf.length} B)`);
  const verRaw = buf.readUInt32LE(0);
  if (verRaw !== CSKD_VERSION_U32) {
    throw new Error(`${label}: unsupported CSKD version ${hex32(verRaw)} (expected ${hex32(CSKD_VERSION_U32)})`);
  }
  const count = buf.readUInt32LE(4);
  const expected = 8 + count * CSKD_RECORD_SIZE;
  if (buf.length !== expected) {
    throw new Error(`${label}: length ${buf.length} B != 8 + ${count}*${CSKD_RECORD_SIZE} = ${expected} B`);
  }
  const gmd = gmdBuf ? readGmd(gmdBuf, 'catSkillData_chS.gmd') : null;
  const records = [];
  for (let i = 0; i < count; i++) {
    const o = 8 + i * CSKD_RECORD_SIZE;
    const raw = buf.subarray(o, o + CSKD_RECORD_SIZE);
    const nameZh = gmd ? (gmd.strings[i * 3] ?? '') : '';
    const descShortZh = gmd ? (gmd.strings[i * 3 + 1] ?? '') : '';
    const descLongZh = gmd ? (gmd.strings[i * 3 + 2] ?? '') : '';
    records.push({
      index: i,
      u32_00: raw.readUInt32LE(0),
      rawHex: raw.toString('hex'),
      bytes: Array.from(raw),
      nameZh,
      descShortZh,
      descLongZh,
    });
  }
  return { verRaw, count, records };
}

// ---------------------------------------------------------------------------
// 4. ARM32 79-Way Player Reaction Tables Decoder (`main.140.flat.bin`)
// ---------------------------------------------------------------------------

function readSwitchTable(flatBuf, spec, name) {
  const baseOff = spec.va + FLAT_VA_BIAS;
  const endOff = baseOff + spec.count * 4;
  if (baseOff < 0 || endOff > flatBuf.length) {
    throw new Error(`flat: switch table ${name} @${hex32(spec.va)} (${spec.count} entries) out of bounds (${flatBuf.length} B)`);
  }
  const map = new Map();
  for (let i = 0; i < spec.count; i++) {
    const rel = flatBuf.readInt32LE(baseOff + i * 4);
    const tgt = (spec.va + rel) >>> 0;
    map.set(i + spec.keyOffset, tgt);
  }
  return map;
}

function describeSuperArmorTarget(va, subMap, id) {
  switch (va) {
    case 0x2f15dc:
      return 'superarmor_grpA(pl+2749&80|pl+2838>0|vt+1b0_128;air_21..61_subchk)';
    case 0x2f170c:
      return 'superarmor_grpB(pl+2749&80|pl+2838>0|vt+1b0_128)';
    case 0x2f173c:
      return 'superarmor_grpC(grpB+vt+208_bit24)';
    case 0x2f17d0: {
      const subTgt = subMap.get(id);
      if (subTgt === 0x2f18ac) return 'superarmor_sub_bypass_true(0x2f18ac)';
      if (subTgt === 0x2f15d4) return 'superarmor_sub_none(0x2f15d4)';
      return `superarmor_sub(${subTgt !== undefined ? hex32(subTgt) : 'oob_false'})`;
    }
    case 0x2f18ac:
      return 'superarmor_always_true(0x2f18ac)';
    case 0x2f15d4:
    case 0x2f1700:
      return 'ignores_regular_superarmor(returns_0)';
    default:
      return `unmapped_sa_target(${hex32(va)})`;
  }
}

function describeRoarTarget(va) {
  switch (va) {
    case 0x2f0238: return { motionIds: '80', skillGate: 'Earplugs(sk11/12;0x2f1918)', kind: 'roar_tier_80' };
    case 0x2f025c: return { motionIds: '12', skillGate: 'Earplugs(sk11/12;0x2f1918)', kind: 'roar_small(id12)' };
    case 0x2f0280: return { motionIds: '13', skillGate: 'Earplugs(sk11/12;0x2f1918)', kind: 'roar_med(id13)' };
    case 0x2f02a4: return { motionIds: '14', skillGate: 'HG_Earplugs(sk12;0x2f1918)', kind: 'roar_large(id14)' };
    case 0x2efc18: return { motionIds: '15', skillGate: 'HG_Earplugs(sk12;0x2f1918)', kind: 'roar_special(id15)' };
    default:       return { motionIds: 'unknown', skillGate: 'Earplugs(0x2f1918)', kind: `roar(${hex32(va)})` };
  }
}

function describeMainHdeReaction(id, tables) {
  const guardTgt = tables.GUARD_UNBLOCKABLE.get(id);
  let guardPolicy;
  if (guardTgt === 0x2f0770) {
    guardPolicy = 'unblockable_bypass(0x2f0770)';
  } else {
    guardPolicy = 'guardable_shield_tier(GS/CB/Cat:15/40;SnS/HBG:15/21;Lan/GL:40/50;JustGuard:0x2f2edc)';
  }

  const saTgt = tables.SW15_SUPERARMOR.get(id);
  const superarmorPolicy = saTgt !== undefined
    ? describeSuperArmorTarget(saTgt, tables.SW17_SUPERARMOR_B, id)
    : 'ignores_regular_superarmor(via_2f17d0_oob_returns_0)';

  const air1c60Tgt = tables.SW18_AIR_1C60.get(id);
  let invulnAirPolicy;
  if (air1c60Tgt === 0x2f1dcc) {
    invulnAirPolicy = 'air_1c60_bypass_status_check(0x2f1dcc)';
  } else if (air1c60Tgt === undefined || air1c60Tgt === 0x2f1d84) {
    invulnAirPolicy = 'air_1c60_status_timer_gate(0x2f1d84)';
  } else {
    invulnAirPolicy = `air_1c60_other(${hex32(air1c60Tgt)})`;
  }

  const mainTgt = (id >= 2 && id <= 74) ? tables.SW8_MAIN.get(id) : 0x2effac;
  let secondaryVa = '-';
  let category = 'damage_flinch_default';
  let skillGate = 'sk56(FelyneFeet_check_0x2f1fd8)';
  let stateActionOut = '0x2f22e8(dmg>10?id2/3:id0/1;air:id65/64)';
  let notes = 'SW8 default -> 0x2f1c60';

  if (mainTgt === 0x2efab4) {
    const roarTgt = tables.SW9_ROAR.get(id);
    secondaryVa = roarTgt !== undefined ? hex32(roarTgt) : '-';
    const r = describeRoarTarget(roarTgt);
    category = r.kind;
    skillGate = r.skillGate;
    stateActionOut = `0x2f22e8(id=${r.motionIds})`;
    notes = 'SW8->SW9 roar dispatch';
  } else if (mainTgt === 0x2efb34) {
    category = 'knockback_or_trip_launch';
    skillGate = 'sk50(Acrobat_downgrade_in_0x2f2500)';
    stateActionOut = (id === 10 || id === 31)
      ? '0x2f22e8(id1=25,id2=36)'
      : '0x2f22e8(r10<=30?id25/36:id4/5)';
    notes = 'SW8 knockback handler 0x2efb34';
  } else if (mainTgt === 0x2efc3c) {
    secondaryVa = '0x002f2874';
    category = id === 7 ? 'dragon_wind_pressure' : (id === 6 ? 'large_wind_pressure' : 'small_wind_pressure');
    skillGate = 'WindRes(0x2f2874)';
    stateActionOut = '0x2f2874->wind_stagger_or_negate';
    notes = 'SW8 wind pressure 0x2efc3c';
  } else if (mainTgt === 0x2efef8) {
    category = 'launch_blowaway';
    skillGate = 'none_direct';
    stateActionOut = 'air:id141/142;ground:id117/118_or_0x2f0224';
    notes = 'SW8 heavy launch 0x2efef8';
  } else if (mainTgt === 0x2eff50) {
    secondaryVa = '0x002f02dc';
    category = 'tremor';
    skillGate = 'TremorRes(sk14;vt+208_0x1000;sk30)';
    stateActionOut = id === 19 ? '0x2f22e8(id=22,22)' : 'state64_sub31_or_0x2f05e4';
    notes = 'SW8 tremor 0x2eff50->0x2f02dc';
  } else if (mainTgt === 0x2effcc) {
    category = 'pin_or_grab_state128';
    skillGate = 'none_direct';
    stateActionOut = 'state128_sub0+timer600f(0x2c7d20)';
    notes = 'SW8 pin state 0x2effcc';
  } else if (mainTgt === 0x2f004c) {
    category = 'special_state128_sub6_16_19';
    skillGate = 'none_direct';
    stateActionOut = 'state128_sub6|16|19';
    notes = 'SW8 special bind/mount state 0x2f004c';
  } else if (mainTgt === 0x2f00e0) {
    category = 'special_reaction_id38';
    skillGate = 'none_direct';
    stateActionOut = '0x2f22e8(id=38,38,sp0=2)';
    notes = 'SW8 fixed id38 handler 0x2f00e0';
  } else if (mainTgt === 0x2f0118) {
    category = 'special_reaction_id67';
    skillGate = 'none_direct';
    stateActionOut = '0x2f22e8(id=67,67,sp0=2)';
    notes = 'SW8 fixed id67 handler 0x2f0118';
  } else if (mainTgt === 0x2f0150) {
    category = 'special_state128_sub7';
    skillGate = 'none_direct';
    stateActionOut = 'state128_sub7';
    notes = 'SW8 special state 0x2f0150';
  } else if (mainTgt === 0x2effac) {
    secondaryVa = '0x002f1c60';
    if (id === 21) {
      category = 'timer_bind_pl2928_1800f';
      stateActionOut = 'pl+0x2928=1800f;0x2f22e8(dmg>10?id2/3:id0/1)';
      notes = '0x2f1c60 explicit id21 branch 0x2f1fbc';
    } else if (id === 22) {
      category = 'timer_bind_pl2930_900f';
      stateActionOut = 'pl+0x2930=900f;0x2f22e8(dmg>10?id2/3:id0/1)';
      notes = '0x2f1c60 explicit id22 branch 0x2f1f38';
    } else if (id === 62) {
      category = 'timer_bind_pl2944_1800f';
      stateActionOut = 'pl+0x2944=1800f;0x2f22e8(dmg>10?id2/3:id0/1)';
      notes = '0x2f1c60 explicit id62 branch 0x2f1fc4';
    } else if (id >= 48 && id <= 72) {
      const bindTgt = tables.SW20_BIND_1C60.get(id);
      secondaryVa = bindTgt !== undefined ? hex32(bindTgt) : '0x002f1c60';
      if (bindTgt === 0x2f2098) {
        category = 'bind_snowman_web_A(id70)';
        skillGate = 'BindRes(sk15/sk322;vt+208_b24_b25;vt+1b0_128;sk35->60f)';
        stateActionOut = '0x2f22e8(id=70,70,sp0=2)+pl+0x2938(240f/360f)';
        notes = '0x2f1c60 SW20 bind A 0x2f2098';
      } else if (bindTgt === 0x2f2154) {
        category = 'bind_snowman_web_B(id71)';
        skillGate = 'BindRes(sk15/sk322;vt+208_b24_b25;vt+1b0_128;sk35->60f)';
        stateActionOut = '0x2f22e8(id=71,71)+pl+0x2938(240f/360f)';
        notes = '0x2f1c60 SW20 bind B 0x2f2154';
      } else if (bindTgt === 0x2f21ec) {
        category = 'special_1c60_id137_138';
        skillGate = 'sk56(0x2f2008)';
        stateActionOut = '0x2f22e8(id=137,138)';
        notes = '0x2f1c60 SW20 id72 -> 0x2f21ec';
      }
    } else if (id >= 75) {
      category = 'oob_default_1c60_flinch';
      notes = id === 75
        ? 'id=75 falls through SW8 (in SW15 range) -> 0x2f1c60'
        : 'id>=76 falls through SW8/SW15 -> 0x2f1c60';
    }
  } else {
    category = `sw8_other(${hex32(mainTgt)})`;
    notes = 'SW8 dynamic target';
  }

  return {
    record_kind: 'REACTION_HDE',
    id,
    sub_id: id,
    weapon_code: 'all',
    weapon_name_zh: '全武器',
    category_or_group: category,
    level_or_tier: id <= 74 ? 'sw8_in_range' : 'sw8_oob_default',
    name_zh: `受击反应HDE#${id}`,
    primary_va: hex32(mainTgt),
    secondary_va: secondaryVa,
    guard_policy: guardPolicy,
    superarmor_policy: superarmorPolicy,
    invuln_or_air_policy: invulnAirPolicy,
    skill_gate: skillGate,
    state_action_out: stateActionOut,
    normal_gauge_max: '-',
    sp_gauge_max: '-',
    sp_duration_timer: '-',
    gauge_type_info: '-',
    cmd_or_extra: `sw10=${tables.SW10_FILTER.has(id) ? hex32(tables.SW10_FILTER.get(id)) : 'default'}`,
    desc_zh: '-',
    evidence_grade: '[C]',
    notes,
  };
}

export function decodeReactionTables(flatBuf) {
  const tables = {};
  for (const [k, spec] of Object.entries(REACTION_SWITCH_SPECS)) {
    tables[k] = readSwitchTable(flatBuf, spec, k);
  }

  // 1. 79 indexed HDE reaction rows (0..78)
  const hdeRows = [];
  for (let id = 0; id < 79; id++) {
    hdeRows.push(describeMainHdeReaction(id, tables));
  }

  // 2. Exact 79-way inner reaction dispatcher (0x2f2320, idx 0..78 -> motion_id 2..80)
  const dispatchRows = [];
  for (let idx = 0; idx < 79; idx++) {
    const motionId = idx + 2;
    const dispTgt = tables.DISPATCH_79.get(motionId);
    const preArm = dispTgt === 0x2f245c;
    const airTgt = tables.AIR_REMAP_96.get(motionId);
    let airPolicy = 'no_air_remap(0x2f2750)';
    if (motionId < 4) {
      airPolicy = 'below_air_table_min4(0x2f2750)';
    } else if (airTgt === 0x2f271c) {
      airPolicy = 'if_pl+2505==2_remap_115_115(0x2f271c)';
    } else if (airTgt === 0x2f2734) {
      airPolicy = 'call_0x2a702c_remap_115_or_116(0x2f2734)';
    } else if (airTgt !== 0x2f2750) {
      airPolicy = `air_target(${hex32(airTgt)})`;
    }

    let skillDowngrade = 'none';
    if (motionId === 2 || motionId === 3) {
      skillDowngrade = 'vt+53c==1->downgrade_0/1(0x2f251c)';
    } else if (motionId >= 4 && motionId <= 7) {
      skillDowngrade = 'sk50_or_vt+53c->downgrade_25/36(0x2f2568)';
    } else if (motionId === 16) {
      skillDowngrade = 'vt+53c==1->early_exit(0x2f2548)';
    }

    dispatchRows.push({
      record_kind: 'REACTION_DISPATCH79',
      id: idx,
      sub_id: motionId,
      weapon_code: 'all',
      weapon_name_zh: '全武器',
      category_or_group: preArm ? 'prearm_vt738_then_state64' : 'direct_state64',
      level_or_tier: preArm ? 'prearm_1' : 'direct_0',
      name_zh: `内层受击动作#${motionId}`,
      primary_va: hex32(dispTgt),
      secondary_va: airTgt !== undefined ? hex32(airTgt) : '-',
      guard_policy: '-',
      superarmor_policy: preArm ? 'calls_vt+0x738(this,1)_before_dispatch' : 'direct_0x2f2470',
      invuln_or_air_policy: airPolicy,
      skill_gate: skillDowngrade,
      state_action_out: `0x2831e0(player,64,${motionId},12);clears_bind_timers_2928..29cc`,
      normal_gauge_max: '-',
      sp_gauge_max: '-',
      sp_duration_timer: '-',
      gauge_type_info: '-',
      cmd_or_extra: `valor_chk=0x2f2490(style4->vt+394_177)`,
      desc_zh: '-',
      evidence_grade: '[C]',
      notes: '0x2f22e8 79-entry table 0x2f2320 + 96-entry air remap 0x2f259c',
    });
  }

  return { hdeRows, dispatchRows };
}

// ---------------------------------------------------------------------------
// 5. Full ROMFS Extraction Pipelines
// ---------------------------------------------------------------------------

function buildHtsGroupSummaryMap(hts) {
  const map = new Map();
  for (const g of hts.groups) {
    let maxReach = 0;
    const parts = [];
    for (const it of g.items) {
      const r = computeMaxReachCm(it);
      if (r > maxReach) maxReach = r;
      parts.push(`t${it.shapeType}:b${it.boneA}-${it.boneB}:r${fmtFixed(it.radius, 1)}`);
    }
    map.set(g.index, {
      itemCount: g.itemCount,
      maxReachCm: maxReach,
      summary: parts.length ? parts.join(';') : 'empty',
    });
  }
  return map;
}

function selectHtsForHdp(hdpBaseName, htsMap) {
  if (htsMap.size === 0) return null;
  if (hdpBaseName.includes('airou_com')) {
    for (const [k, v] of htsMap.entries()) {
      if (k.includes('airou_com')) return v;
    }
  }
  if (hdpBaseName.includes('we15_')) {
    for (const [k, v] of htsMap.entries()) {
      if (k.includes('we15_hitsize')) return v;
    }
  }
  return htsMap.values().next().value;
}

function weaponCodeFromShellArcName(arcFile) {
  const m = arcFile.match(/^w(\d{2})\.arc$/i);
  if (m) {
    const code = `w${m[1]}`;
    const info = WEAPON_BY_CODE.get(code);
    if (info) return info;
  }
  return { id: -1, code: arcFile.replace(/\.arc$/i, ''), en: 'Common', zh: '共通弹道', shieldClass: '-' };
}

export function extractQuestCombatArc(arcBuf, sourceArc, wInfo, rows, stats) {
  const arc = readArc(arcBuf, sourceArc);
  const local = { hdpTables: 0, hdpRows: 0, htsTables: 0, htsItems: 0, pmaFiles: 0, pmaRows: 0, fupFiles: 0, lmtFiles: 0, lmtMotions: 0, hdpHtsOobCount: 0 };

  // First pass: inflate and parse all HTS tables so HDP rows can join max_reach_cm
  const htsByName = new Map();
  const inflatedEntries = [];
  for (const entry of arc.entries) {
    const data = inflateEntry(arcBuf, entry, sourceArc);
    const magic = data.length >= 4 ? data.toString('latin1', 0, 4) : '';
    inflatedEntries.push({ entry, data, magic });
    if (magic === 'HTS\0' || entry.typeHash === TYPE_HTS) {
      const hts = readHts(data, `${sourceArc}:${entry.name}`);
      stats.htsTables++;
      local.htsTables++;
      htsByName.set(normPath(entry.name), {
        hts,
        groupSummary: buildHtsGroupSummaryMap(hts),
      });
    }
  }

  // Second pass: emit HDP, HTS, PMA, FUP, LMT rows in deterministic order
  for (const { entry, data, magic } of inflatedEntries) {
    const entryName = normPath(entry.name);
    if (magic === HDP_MAGIC || entry.typeHash === TYPE_HDP) {
      if (entry.typeHash !== TYPE_HDP) {
        throw new Error(`${sourceArc}:${entryName}: HDP magic matched but typeHash ${hex32(entry.typeHash)} != ${hex32(TYPE_HDP)}`);
      }
      const hdp = readHdp(data, `${sourceArc}:${entryName}`);
      stats.hdpTables++;
      local.hdpTables++;
      const pairedHts = selectHtsForHdp(entryName, htsByName);
      for (const r of hdp.rows) {
        stats.hdpRows++;
        local.hdpRows++;
        const gSum = pairedHts ? pairedHts.groupSummary.get(r.htsGroup) : null;
        if (pairedHts && !gSum && r.htsGroup !== 0xff) {
          stats.hdpHtsOobCount++;
          local.hdpHtsOobCount++;
        }
        const flagsHex = [
          `f06=${hex16(r.flags06)}`,
          `lv08=${r.hitLevel08}`,
          `b09=${r.byte09}`,
          `kb0a=${r.flinchKb0a}`,
          `a0c=${hex32(r.attr0c)}`,
          `fx10=${hex16(r.hitEffect10)}`,
          `b21=${r.byte21}`,
          `t23=${r.thresh23}`,
          `t24=${r.thresh24}`,
          `c25=${r.sharpCostFlag25}`,
          `b32=${r.byte32}`,
        ].join('|');
        const extraParts = [];
        if (r.koSigned < 0) extraParts.push(`punish_draw_ko=${-r.koSigned}`);
        if (r.byte0b !== 0) extraParts.push(`b0b=${r.byte0b}`);
        if (r.mask18Lo !== 0 || r.mask18Hi !== 0) {
          extraParts.push(`m18=${hex32(r.mask18Lo)}:${hex32(r.mask18Hi)}`);
        }
        if (gSum) extraParts.push(`hts_items=${gSum.itemCount}`);
        else extraParts.push(`hts_lookup=${r.htsGroup === 0xff ? 'sentinel_ff' : 'unmatched'}`);
        rows.push({
          weapon_id: wInfo.id,
          weapon_code: wInfo.code,
          weapon_name_zh: wInfo.zh,
          record_kind: 'HDP',
          source_arc: sourceArc,
          entry_name: entryName,
          row_index: r.index,
          sub_index: 0,
          start_frame: r.startFrame,
          duration: r.duration,
          motion_value: r.motionValue,
          dmg_type: decodeDmgType(r.attr0c),
          ko_val: r.koSigned,
          exhaust_val: r.exhaustVal27,
          sharp_raw_mult: fmtFixed(r.sharpRawMult, 4),
          part_break_mult: fmtFixed(r.partBreakMult, 4),
          weapon_gauge: r.weaponGauge26,
          art_gauge_gain: r.artGaugeGain30,
          valor_gauge_gain: r.valorGaugeGain34,
          alchemy_gauge_gain: r.alchemyGaugeGain36,
          mount_tbl_idx: r.mountTblIdx33,
          hts_group: r.htsGroup,
          max_reach_cm: gSum ? fmtFixed(gSum.maxReachCm, 2) : '-',
          shape_summary: gSum ? gSum.summary : '-',
          lmt_slot0_events: '-',
          lmt_slot1_3_events: '-',
          flags_hex: flagsHex,
          extra_params: extraParts.join(';') || '-',
          evidence_grade: '[C]',
          notes: 'HDP 56B per ARM32 0x168960 & 0x2b734c',
        });
      }
    } else if (magic === 'HTS\0' || entry.typeHash === TYPE_HTS) {
      const hts = htsByName.get(entryName).hts;
      for (const g of hts.groups) {
        for (let ii = 0; ii < g.items.length; ii++) {
          const it = g.items[ii];
          stats.htsItems++;
          local.htsItems++;
          rows.push({
            weapon_id: wInfo.id,
            weapon_code: wInfo.code,
            weapon_name_zh: wInfo.zh,
            record_kind: 'HTS',
            source_arc: sourceArc,
            entry_name: entryName,
            row_index: g.index,
            sub_index: ii,
            start_frame: '-',
            duration: '-',
            motion_value: '-',
            dmg_type: '-',
            ko_val: '-',
            exhaust_val: '-',
            sharp_raw_mult: '-',
            part_break_mult: '-',
            weapon_gauge: '-',
            art_gauge_gain: '-',
            valor_gauge_gain: '-',
            alchemy_gauge_gain: '-',
            mount_tbl_idx: '-',
            hts_group: g.index,
            max_reach_cm: fmtFixed(computeMaxReachCm(it), 2),
            shape_summary: `shape=${it.shapeType}|bone=${it.boneA}-${it.boneB}|r=${fmtFixed(it.radius, 2)}|p0=${fmtVec3(it.p0)}|p1=${fmtVec3(it.p1)}`,
            lmt_slot0_events: '-',
            lmt_slot1_3_events: '-',
            flags_hex: `sub=${hex16(it.subFlags)}|cond=${hex32(it.condFlags)}`,
            extra_params: `pad=${fmtFixed(it.pad0, 1)},${fmtFixed(it.pad1, 1)}`,
            evidence_grade: '[C]',
            notes: 'HTS 48B geometry via player-combat.mjs',
          });
        }
      }
    } else if (entry.typeHash === TYPE_PMA) {
      const pma = readPma(data, `${sourceArc}:${entryName}`);
      stats.pmaFiles++;
      local.pmaFiles++;
      for (let pi = 0; pi < pma.records.length; pi++) {
        const r = pma.records[pi];
        stats.pmaRows++;
        local.pmaRows++;
        rows.push({
          weapon_id: wInfo.id,
          weapon_code: wInfo.code,
          weapon_name_zh: wInfo.zh,
          record_kind: 'PMA',
          source_arc: sourceArc,
          entry_name: entryName,
          row_index: pi,
          sub_index: 0,
          start_frame: fmtFixed(r.frame, 2),
          duration: '-',
          motion_value: '-',
          dmg_type: '-',
          ko_val: '-',
          exhaust_val: '-',
          sharp_raw_mult: '-',
          part_break_mult: '-',
          weapon_gauge: '-',
          art_gauge_gain: '-',
          valor_gauge_gain: '-',
          alchemy_gauge_gain: '-',
          mount_tbl_idx: '-',
          hts_group: '-',
          max_reach_cm: '-',
          shape_summary: '-',
          lmt_slot0_events: '-',
          lmt_slot1_3_events: '-',
          flags_hex: hex32(r.rawFlags),
          extra_params: `hdp_idx=${r.hitDataIndex}|work_id=${r.hitWorkId}|atk_type=${r.atkType}`,
          evidence_grade: '[C]',
          notes: 'PMA multi-hit frame trigger via player-combat.mjs',
        });
      }
    } else if (magic === 'FUP\0' || entry.typeHash === TYPE_FUP) {
      const fup = readFup(data, `${sourceArc}:${entryName}`);
      stats.fupFiles++;
      local.fupFiles++;
      const iSample = fup.ints.slice(0, 12).join(',');
      const fSample = fup.floats.slice(0, 12).map((x) => fmtFixed(x, 3)).join(',');
      rows.push({
        weapon_id: wInfo.id,
        weapon_code: wInfo.code,
        weapon_name_zh: wInfo.zh,
        record_kind: 'FUP',
        source_arc: sourceArc,
        entry_name: entryName,
        row_index: 0,
        sub_index: 0,
        start_frame: '-',
        duration: '-',
        motion_value: '-',
        dmg_type: '-',
        ko_val: '-',
        exhaust_val: '-',
        sharp_raw_mult: '-',
        part_break_mult: '-',
        weapon_gauge: '-',
        art_gauge_gain: '-',
        valor_gauge_gain: '-',
        alchemy_gauge_gain: '-',
        mount_tbl_idx: '-',
        hts_group: '-',
        max_reach_cm: '-',
        shape_summary: '-',
        lmt_slot0_events: '-',
        lmt_slot1_3_events: '-',
        flags_hex: `ints=${fup.intCount}|floats=${fup.floatCount}|vecs=${fup.vec3Count}`,
        extra_params: `i=[${iSample}]|f=[${fSample}]`,
        evidence_grade: '[C]',
        notes: 'FUP weapon parameter block via player-combat.mjs',
      });
    } else if (magic === 'LMT\0' || entry.typeHash === TYPE_LMT) {
      const lmt = readLmtWithEventIds(data, `${sourceArc}:${entryName}`);
      stats.lmtFiles++;
      local.lmtFiles++;
      for (const m of lmt.motions) {
        stats.lmtMotions++;
        local.lmtMotions++;
        const s0 = m.slotDecoded[0] || null;
        const s13 = [1, 2, 3]
          .map((si) => {
            const info = m.slotDecoded[si];
            if (!info || info.activeSpans.length === 0) return null;
            return summarizeSlotSpans(info, `s${si}:`);
          })
          .filter(Boolean)
          .join('|') || '-';
        const rawMasks = m.slotDecoded
          .filter((s) => s.activeSpans.length > 0)
          .map((s) => `s${s.slot}:${s.activeSpans.map((sp) => `${hex32(sp.mask)}@${sp.startFrame}-${sp.endFrame}`).join(',')}`)
          .join('|') || '-';
        rows.push({
          weapon_id: wInfo.id,
          weapon_code: wInfo.code,
          weapon_name_zh: wInfo.zh,
          record_kind: 'LMT',
          source_arc: sourceArc,
          entry_name: entryName,
          row_index: m.index,
          sub_index: m.trackCount,
          start_frame: 0,
          duration: m.frameCount,
          motion_value: '-',
          dmg_type: '-',
          ko_val: '-',
          exhaust_val: '-',
          sharp_raw_mult: '-',
          part_break_mult: '-',
          weapon_gauge: '-',
          art_gauge_gain: '-',
          valor_gauge_gain: '-',
          alchemy_gauge_gain: '-',
          mount_tbl_idx: '-',
          hts_group: '-',
          max_reach_cm: '-',
          shape_summary: '-',
          lmt_slot0_events: summarizeSlotSpans(s0),
          lmt_slot1_3_events: s13,
          flags_hex: `flg=${hex8(m.flags)}|ev=${hex32(m.eventOffset)}|ft=${hex32(m.floatTrackOffset)}`,
          extra_params: rawMasks,
          evidence_grade: '[C]',
          notes: m.eventsSkippedFlag2
            ? 'LMT +0x34 skipped (flags&2)'
            : 'LMT v0x43 +0x34 4-slot events & 32x u16 eventIds (0x280984/0x2824a8)',
        });
      }
    }
  }
  return local;
}

export function extractShellArc(arcBuf, sourceArc, wInfo, rows, stats, { hdsNotes = 'Player shell HDS 56B per ARM32 0x168e98', htsNotes = 'Player shell HTS 48B geometry via player-combat.mjs' } = {}) {
  const arc = readArc(arcBuf, sourceArc);
  const local = { shellHdsTables: 0, shellHdsRows: 0, shellHtsTables: 0, shellHtsItems: 0, shellHdsHtsOobCount: 0 };
  const htsByBase = new Map();
  const inflated = [];
  for (const entry of arc.entries) {
    const data = inflateEntry(arcBuf, entry, sourceArc);
    const magic = data.length >= 4 ? data.toString('latin1', 0, 4) : '';
    inflated.push({ entry, data, magic });
    if (magic === 'HTS\0' || entry.typeHash === TYPE_HTS) {
      const hts = readHts(data, `${sourceArc}:${entry.name}`);
      local.shellHtsTables++;
      htsByBase.set(normPath(entry.name), {
        hts,
        groupSummary: buildHtsGroupSummaryMap(hts),
      });
    }
  }
  const defaultShellHts = htsByBase.size > 0 ? htsByBase.values().next().value : null;
  for (const { entry, data, magic } of inflated) {
    const entryName = normPath(entry.name);
    if (magic === HDS_MAGIC || entry.typeHash === TYPE_HDS) {
      if (entry.typeHash !== TYPE_HDS) {
        throw new Error(`${sourceArc}:${entryName}: HDS magic matched but typeHash ${hex32(entry.typeHash)} != ${hex32(TYPE_HDS)}`);
      }
      const hds = readPlayerHds(data, `${sourceArc}:${entryName}`);
      stats.shellHdsTables++;
      local.shellHdsTables++;
      const matchingHtsKey = entryName.replace(/hitdata/i, 'hitsize');
      const paired = htsByBase.get(matchingHtsKey) || defaultShellHts;
      for (const r of hds.rows) {
        stats.shellHdsRows++;
        local.shellHdsRows++;
        const gSum = paired ? paired.groupSummary.get(r.htsGroup) : null;
        if (paired && !gSum && r.htsGroup !== 0xff) {
          stats.shellHdsHtsOobCount++;
          local.shellHdsHtsOobCount++;
        }
        rows.push({
          weapon_id: wInfo.id,
          weapon_code: wInfo.code,
          weapon_name_zh: wInfo.zh,
          record_kind: 'SHELL_HDS',
          source_arc: sourceArc,
          entry_name: entryName,
          row_index: r.index,
          sub_index: 0,
          start_frame: r.startFrame,
          duration: r.duration,
          motion_value: r.motionValue,
          dmg_type: decodeDmgType(r.attr0c),
          ko_val: r.koSigned,
          exhaust_val: r.exhaustVal23,
          sharp_raw_mult: '1.0000',
          part_break_mult: fmtFixed(r.partBreakMult, 4),
          weapon_gauge: r.weaponGauge21,
          art_gauge_gain: r.artGaugeGain26,
          valor_gauge_gain: r.valorGaugeGain2e,
          alchemy_gauge_gain: r.alchemyGaugeGain30,
          mount_tbl_idx: 0,
          hts_group: r.htsGroup,
          max_reach_cm: gSum ? fmtFixed(gSum.maxReachCm, 2) : '-',
          shape_summary: gSum ? gSum.summary : '-',
          lmt_slot0_events: '-',
          lmt_slot1_3_events: '-',
          flags_hex: `f08=${hex16(r.flags08)}|lv06=${r.hitLevel06}|kb0b=${r.flinchKb0b}|a0c=${hex32(r.attr0c)}|st10=${hex32(r.status10)}|st14=${hex32(r.status14)}|fx1a=${hex16(r.hitEffect1a)}`,
          extra_params: `t1e=${r.thresh1e}|t1f=${r.thresh1f}|c20=${r.sharpCostFlag20}|b2c=${r.byte2c}|tail=${r.tailHex32}`,
          evidence_grade: '[C]',
          notes: hdsNotes,
        });
      }
    } else if (magic === 'HTS\0' || entry.typeHash === TYPE_HTS) {
      const hts = htsByBase.get(entryName).hts;
      for (const g of hts.groups) {
        for (let ii = 0; ii < g.items.length; ii++) {
          const it = g.items[ii];
          stats.shellHtsItems++;
          local.shellHtsItems++;
          rows.push({
            weapon_id: wInfo.id,
            weapon_code: wInfo.code,
            weapon_name_zh: wInfo.zh,
            record_kind: 'SHELL_HTS',
            source_arc: sourceArc,
            entry_name: entryName,
            row_index: g.index,
            sub_index: ii,
            start_frame: '-',
            duration: '-',
            motion_value: '-',
            dmg_type: '-',
            ko_val: '-',
            exhaust_val: '-',
            sharp_raw_mult: '-',
            part_break_mult: '-',
            weapon_gauge: '-',
            art_gauge_gain: '-',
            valor_gauge_gain: '-',
            alchemy_gauge_gain: '-',
            mount_tbl_idx: '-',
            hts_group: g.index,
            max_reach_cm: fmtFixed(computeMaxReachCm(it), 2),
            shape_summary: `shape=${it.shapeType}|bone=${it.boneA}-${it.boneB}|r=${fmtFixed(it.radius, 2)}|p0=${fmtVec3(it.p0)}|p1=${fmtVec3(it.p1)}`,
            lmt_slot0_events: '-',
            lmt_slot1_3_events: '-',
            flags_hex: `sub=${hex16(it.subFlags)}|cond=${hex32(it.condFlags)}`,
            extra_params: `pad=${fmtFixed(it.pad0, 1)},${fmtFixed(it.pad1, 1)}`,
            evidence_grade: '[C]',
            notes: htsNotes,
          });
        }
      }
    }
  }
  return local;
}

export function buildWeaponsCombatRows(romfsDir) {
  const rows = [];
  const stats = {
    weaponsSeen: 0, commonQuestArcSeen: 0, wbcQuestArcSeen: 0,
    hdpTables: 0, hdpRows: 0, htsTables: 0, htsItems: 0,
    pmaFiles: 0, pmaRows: 0, fupFiles: 0, lmtFiles: 0, lmtMotions: 0,
    comHdpRows: 0, comHtsItems: 0, comFupFiles: 0, comLmtFiles: 0, comLmtMotions: 0,
    plShellArcsTotal: 0, nonEmptyPlShellArcs: 0, emptyHdsPlShellArcs: 0, noHdsPlShellArcs: 0,
    shellHdsTables: 0, shellHdsRows: 0, shellHtsItems: 0,
    wbcShellHdsRows: 0, wbcShellHtsItems: 0, wbcHdsHtsOobCount: 0,
    ammoRows: 0, hdpHtsOobCount: 0, shellHdsHtsOobCount: 0,
  };

  // A1. All 15 weapon quest arcs (`arc/player/quest/wNN.arc`)
  for (const w of WEAPON_CATALOG) {
    const arcFile = `${w.code}.arc`;
    const arcPath = path.join(romfsDir, 'arc', 'player', 'quest', arcFile);
    if (!fs.existsSync(arcPath)) {
      throw new Error(`Missing required weapon archive: ${arcPath}`);
    }
    stats.weaponsSeen++;
    const arcBuf = fs.readFileSync(arcPath);
    extractQuestCombatArc(arcBuf, `arc/player/quest/${arcFile}`, w, rows, stats);
  }

  // A2. Common player quest arc (`arc/player/quest/com.arc`: shared HDP/HTS/FUP/LMT)
  const comArcPath = path.join(romfsDir, 'arc', 'player', 'quest', 'com.arc');
  if (!fs.existsSync(comArcPath)) {
    throw new Error(`Missing required common player quest archive: ${comArcPath}`);
  }
  stats.commonQuestArcSeen++;
  const comLocal = extractQuestCombatArc(
    fs.readFileSync(comArcPath),
    'arc/player/quest/com.arc',
    { id: -1, code: 'com', en: 'Common', zh: '共通动作', shieldClass: '-' },
    rows,
    stats,
  );
  stats.comHdpRows = comLocal.hdpRows;
  stats.comHtsItems = comLocal.htsItems;
  stats.comFupFiles = comLocal.fupFiles;
  stats.comLmtFiles = comLocal.lmtFiles;
  stats.comLmtMotions = comLocal.lmtMotions;

  // B1. All player shell/projectile arcs (`arc/shell/pl/*.arc`)
  const plShellDir = path.join(romfsDir, 'arc', 'shell', 'pl');
  if (fs.existsSync(plShellDir)) {
    const shellArcs = fs.readdirSync(plShellDir).filter((f) => f.endsWith('.arc')).sort();
    stats.plShellArcsTotal = shellArcs.length;
    for (const arcFile of shellArcs) {
      const wInfo = weaponCodeFromShellArcName(arcFile);
      const arcBuf = fs.readFileSync(path.join(plShellDir, arcFile));
      const loc = extractShellArc(arcBuf, `arc/shell/pl/${arcFile}`, wInfo, rows, stats);
      if (loc.shellHdsRows > 0) stats.nonEmptyPlShellArcs++;
      else if (loc.shellHdsTables > 0) stats.emptyHdsPlShellArcs++;
      else stats.noHdsPlShellArcs++;
    }
  }

  // B2. Bowgun core projectile quest arc (`arc/player/quest/wbc.arc`: pl_w04_000 HDS/HTS)
  const wbcArcPath = path.join(romfsDir, 'arc', 'player', 'quest', 'wbc.arc');
  if (!fs.existsSync(wbcArcPath)) {
    throw new Error(`Missing required bowgun core shell archive: ${wbcArcPath}`);
  }
  stats.wbcQuestArcSeen++;
  const wbcLocal = extractShellArc(
    fs.readFileSync(wbcArcPath),
    'arc/player/quest/wbc.arc',
    { id: -2, code: 'wbc', en: 'BowgunCore', zh: '轻重弩核心弹道', shieldClass: '-' },
    rows,
    stats,
    {
      hdsNotes: 'Player shell HDS 56B per ARM32 0x168e98 (w04/w06 bowgun core shell via wbc.arc)',
      htsNotes: 'Player shell HTS 48B geometry via player-combat.mjs (w04/w06 bowgun core shell via wbc.arc)',
    },
  );
  stats.wbcShellHdsRows = wbcLocal.shellHdsRows;
  stats.wbcShellHtsItems = wbcLocal.shellHtsItems;
  stats.wbcHdsHtsOobCount = wbcLocal.shellHdsHtsOobCount;

  // C. Bowgun ammo tables (`bowgunShellData.bgsd`, `rapidshotData.raps`, `squatshotData.squs`)
  const ammoTables = readBowgunTables(romfsDir);
  for (const tbl of ammoTables) {
    for (const r of tbl.records) {
      stats.ammoRows++;
      rows.push({
        weapon_id: -2,
        weapon_code: 'w04_w06',
        weapon_name_zh: '轻重弩弹药',
        record_kind: tbl.kind,
        source_arc: tbl.rel,
        entry_name: path.basename(tbl.rel),
        row_index: r.index,
        sub_index: 0,
        start_frame: '-',
        duration: '-',
        motion_value: '-',
        dmg_type: '-',
        ko_val: '-',
        exhaust_val: '-',
        sharp_raw_mult: '-',
        part_break_mult: '-',
        weapon_gauge: '-',
        art_gauge_gain: '-',
        valor_gauge_gain: '-',
        alchemy_gauge_gain: '-',
        mount_tbl_idx: '-',
        hts_group: '-',
        max_reach_cm: '-',
        shape_summary: '-',
        lmt_slot0_events: '-',
        lmt_slot1_3_events: '-',
        flags_hex: `ver=${hex32(tbl.verRaw)}|stride=${tbl.stride}`,
        extra_params: `hex=${r.hex}|u8=[${r.bytes.join(',')}]|u16=[${r.u16_0}${tbl.stride >= 4 ? ',' + r.u16_1 : ''}]`,
        evidence_grade: '[B]',
        notes: 'Direct ROMFS bowgun parameter table (raw bytes lossless; consumer fields [U])',
      });
    }
  }

  return { rows, stats };
}

function sanitizeTextNoKana(str, label, kanaLog) {
  let cleaned = String(str ?? '').replace(/[\t\r\n]+/g, ' ').trim();
  if (KANA_RE.test(cleaned)) {
    kanaLog.push({ label, raw: cleaned });
    // Replace halfwidth katakana middle dot (U+FF65) with standard middle dot (U+00B7), then strip any remaining kana.
    cleaned = cleaned.replace(/\uFF65/g, '\u00B7').replace(new RegExp(KANA_RE.source, 'g'), '');
  }
  return cleaned;
}

export function buildReactionsAndArtsRows(romfsDir, flatBuf) {
  const rows = [];
  const kanaLog = [];
  const stats = {
    reactionHde: 0, reactionDispatch79: 0,
    hunterArts: 0, hunterArtCmds: 0, felyneFoodSkills: 0,
    sanitizedKanaStrings: 0,
  };

  // 1 & 2. 79 HDE reaction rows + 79 inner dispatcher rows from ARM32 flat mirror
  const { hdeRows, dispatchRows } = decodeReactionTables(flatBuf);
  for (const r of hdeRows) { rows.push(r); stats.reactionHde++; }
  for (const r of dispatchRows) { rows.push(r); stats.reactionDispatch79++; }

  // 3. Hunter Arts (`table/hunterArtsData.hta` + `chS/table/hunterArtsData_chS.gmd`)
  const htaBuf = fs.readFileSync(path.join(romfsDir, 'table', 'hunterArtsData.hta'));
  const haGmdBuf = fs.readFileSync(path.join(romfsDir, 'chS', 'table', 'hunterArtsData_chS.gmd'));
  const haGmdParsed = readGmd(haGmdBuf, 'hunterArtsData_chS.gmd');
  const gmdCompat = { strings: haGmdParsed.strings.map((text, i) => ({ i, text })) };
  const decodedArts = decodeArts(htaBuf, { gmd: gmdCompat, file: 'table/hunterArtsData.hta' });

  // Group records by mArtsCategory to derive level tier (1..3)
  const catRankCounter = new Map();
  for (const rec of decodedArts.records) {
    const cat = rec.mArtsCategory;
    const rank = (catRankCounter.get(cat) || 0) + 1;
    catRankCounter.set(cat, rank);
    const wZh = weaponOf(cat);
    let wCode = 'none';
    let wNameZh = '空槽/占位';
    if (cat === 0) {
      wCode = 'none';
      wNameZh = '无装备';
    } else if (wZh === '共通') {
      wCode = 'common';
      wNameZh = '共通';
    } else if (wZh && WEAPON_BY_ZH.has(wZh)) {
      const info = WEAPON_BY_ZH.get(wZh);
      wCode = info.code;
      wNameZh = info.zh;
    } else if (cat >= 31 && cat <= 34) {
      wCode = 'unused_w05';
      wNameZh = '未启用槽位(w05)';
    }

    const nameZh = sanitizeTextNoKana(rec.name ?? '', `hta#${rec.index}`, kanaLog);
    const descZh = sanitizeTextNoKana(rec.descLong || rec.descShort || '', `hta_desc#${rec.index}`, kanaLog);
    const isPlaceholder = cat === 0 || (cat >= 31 && cat <= 34);

    rows.push({
      record_kind: 'HUNTER_ART',
      id: rec.index,
      sub_id: cat,
      weapon_code: wCode,
      weapon_name_zh: wNameZh,
      category_or_group: `arts_cat_${cat}`,
      level_or_tier: isPlaceholder ? 'placeholder' : (cat <= 10 ? `lv${rank}_common` : `lv${rank}`),
      name_zh: nameZh || '-',
      primary_va: '0x00287938',
      secondary_va: '0x00278e08',
      guard_policy: '-',
      superarmor_policy: '-',
      invuln_or_air_policy: '-',
      skill_gate: 'SP_Extend(sk202/sk294->mXTimer*1.25@0x278e3c);same_cat_excl@0x54a408',
      state_action_out: 'slots:Guild=2,Striker=3,Aerial/Adept/Valor=1,Alchemy=3(3SP)',
      normal_gauge_max: rec.unk04,
      sp_gauge_max: rec.mPointSP,
      sp_duration_timer: fmtFixed(rec.mXTimer, 2),
      gauge_type_info: `norm_type=${rec.mArtsGaugeType}|sp_type=${rec.mArtsGaugeSPType}|ot_msg=${rec.mOtMsgType}@${fmtFixed(rec.mOtMsgTimer, 2)}`,
      cmd_or_extra: `record_off=${rec.offset}|ratio=${rec.mPointSP > 0 ? fmtFixed(rec.mXTimer / rec.mPointSP, 2) : '0.00'}`,
      desc_zh: descZh || '-',
      evidence_grade: '[C]',
      notes: 'hunterArtsData.hta 25B via arts.mjs; +0x04=normalGauge(0x287938), mPointSP(0x287930), mXTimer(0x278e08)',
    });
    stats.hunterArts++;
  }

  // 4. Hunter Art XFS command bindings from `wNN_m.arc` (`plcmd_wNN_sa*`)
  for (const w of WEAPON_CATALOG) {
    if (w.id === 15) continue; // Prowler uses catSkillData instead of wNN_sa
    const arcFile = `${w.code}_m.arc`;
    const arcPath = path.join(romfsDir, 'arc', 'player', 'quest', arcFile);
    if (!fs.existsSync(arcPath)) {
      throw new Error(`Missing weapon command archive: ${arcPath}`);
    }
    const arcBuf = fs.readFileSync(arcPath);
    const arc = readArc(arcBuf, arcFile);
    let saIdx = 0;
    for (const entry of arc.entries) {
      if (!entry.name.includes('plcmd_') || !entry.name.includes('_sa')) continue;
      const data = inflateEntry(arcBuf, entry, arcFile);
      const xfs = parseXfs(data, `${arcFile}:${entry.name}`);
      const root = xfs.root || {};
      const base = normPath(entry.name).split('/').pop();
      rows.push({
        record_kind: 'HUNTER_ART_CMD',
        id: w.id * 100 + saIdx,
        sub_id: saIdx,
        weapon_code: w.code,
        weapon_name_zh: w.zh,
        category_or_group: `sa_cmd_xfs`,
        level_or_tier: base,
        name_zh: base,
        primary_va: '-',
        secondary_va: '-',
        guard_policy: '-',
        superarmor_policy: '-',
        invuln_or_air_policy: '-',
        skill_gate: '-',
        state_action_out: `act_st=${root.act_st ?? '-'}|act_no=${root.act_no ?? '-'}|act_param=${root.act_param ?? '-'}`,
        normal_gauge_max: '-',
        sp_gauge_max: '-',
        sp_duration_timer: '-',
        gauge_type_info: `cmd_type=${root.cmd_type ?? '-'}`,
        cmd_or_extra: `p0=${root.cmd_param0 ?? '-'}|p1=${root.cmd_param1 ?? '-'}|p2=${root.cmd_param2 ?? '-'}|p3=${root.cmd_param3 ?? '-'}|src=${arcFile}`,
        desc_zh: '-',
        evidence_grade: '[C]',
        notes: 'wNN_m.arc Hunter Art command XFS via lib/xfs.mjs',
      });
      saIdx++;
      stats.hunterArtCmds++;
    }
  }

  // 5. Felyne Food / Kitchen Skills (`table/catSkillData.cskd` + `chS/table/catSkillData_chS.gmd`)
  // Direct ARM32 consumer: `0x2864d4(player, foodSkillId)` (e.g. #31 Kickboxer, #32 Fighter,
  // #50 Acrobat at 0x2f2500, #56 Felyne Feet at 0x2f1fd8/0x2f2008).
  const FOOD_SKILL_ARM32_LINKS = new Map([
    [31, '0x002b76f4'], // Kick MV x5
    [32, '0x002b7758'], // Shadowbox/Gesture MV x5
    [50, '0x002f2504'], // Acrobat knockback downgrade 4..7 -> 25/36
    [56, '0x002f1fdc'], // Felyne Feet flinch downgrade
  ]);
  const cskdBuf = fs.readFileSync(path.join(romfsDir, 'table', 'catSkillData.cskd'));
  const csGmdBuf = fs.readFileSync(path.join(romfsDir, 'chS', 'table', 'catSkillData_chS.gmd'));
  const cskd = readCatSkillData(cskdBuf, csGmdBuf);
  for (const r of cskd.records) {
    const nm = sanitizeTextNoKana(r.nameZh, `cskd#${r.index}`, kanaLog);
    const desc = sanitizeTextNoKana(r.descLongZh || r.descShortZh, `cskd_desc#${r.index}`, kanaLog);
    const linkedVa = FOOD_SKILL_ARM32_LINKS.get(r.index) || '-';
    const weaponMask15 = r.bytes.slice(4).join(',');
    rows.push({
      record_kind: 'FELYNE_FOOD_SKILL',
      id: r.index,
      sub_id: r.u32_00,
      weapon_code: 'all',
      weapon_name_zh: '全武器猫饭',
      category_or_group: 'felyne_food_skill_cskd',
      level_or_tier: `food_sk_${r.index}`,
      name_zh: nm || '-',
      primary_va: linkedVa,
      secondary_va: linkedVa !== '-' ? '0x002864d4' : '-',
      guard_policy: '-',
      superarmor_policy: '-',
      invuln_or_air_policy: '-',
      skill_gate: linkedVa !== '-' ? `0x2864d4(player,${r.index})` : '-',
      state_action_out: '-',
      normal_gauge_max: '-',
      sp_gauge_max: '-',
      sp_duration_timer: '-',
      gauge_type_info: `cskd_ver=${hex32(cskd.verRaw)}`,
      cmd_or_extra: `flags15=[${weaponMask15}]|raw19=${r.rawHex}`,
      desc_zh: desc || '-',
      evidence_grade: linkedVa !== '-' ? '[C]' : '[B]',
      notes: linkedVa !== '-'
        ? 'catSkillData.cskd 19B + ARM32 0x2864d4 consumer verified [C]; flags15 weapon-slot table [B]'
        : 'catSkillData.cskd 19B lossless + catSkillData_chS.gmd (flags15 consumer [B]/[U])',
    });
    stats.felyneFoodSkills++;
  }

  stats.sanitizedKanaStrings = kanaLog.length;
  return { rows, stats, kanaLog };
}

// ---------------------------------------------------------------------------
// 6. Synthetic Zero-Retail-Data Self-Test (Positive + Negative + Mutant SHA)
// ---------------------------------------------------------------------------

function makeSyntheticHdp(rows) {
  const buf = Buffer.alloc(HITDATA_HEADER_SIZE + rows.length * HITDATA_RECORD_SIZE, 0);
  buf.write(HDP_MAGIC, 0, 'latin1');
  buf.writeUInt32LE(HITDATA_VERSION, 4);
  buf.writeUInt32LE(rows.length, 8);
  buf.writeUInt32LE(0, 12);
  rows.forEach((r, i) => {
    const o = HITDATA_HEADER_SIZE + i * HITDATA_RECORD_SIZE;
    buf.writeInt16LE(r.startFrame ?? 0, o + 0x00);
    buf.writeInt16LE(r.duration ?? 5, o + 0x02);
    buf.writeUInt16LE(r.motionValue ?? 20, o + 0x04);
    buf.writeUInt16LE(r.flags06 ?? 0, o + 0x06);
    buf.writeUInt8(r.hitLevel08 ?? 1, o + 0x08);
    buf.writeUInt32LE(r.attr0c ?? 2, o + 0x0c);
    buf.writeUInt8(r.htsGroup ?? 0, o + 0x20);
    buf.writeInt8(r.koSigned ?? 0, o + 0x22);
    buf.writeUInt8(r.weaponGauge26 ?? 0, o + 0x26);
    buf.writeUInt8(r.exhaustVal27 ?? 0, o + 0x27);
    buf.writeFloatLE(r.sharpRawMult ?? 1.0, o + 0x28);
    buf.writeFloatLE(r.partBreakMult ?? 1.0, o + 0x2c);
    buf.writeUInt16LE(r.artGaugeGain30 ?? 100, o + 0x30);
    buf.writeUInt8(r.mountTblIdx33 ?? 0, o + 0x33);
    buf.writeUInt16LE(r.valorGaugeGain34 ?? 50, o + 0x34);
    buf.writeUInt16LE(r.alchemyGaugeGain36 ?? 40, o + 0x36);
  });
  return buf;
}

function makeSyntheticHds(rows) {
  const buf = Buffer.alloc(HITDATA_HEADER_SIZE + rows.length * HITDATA_RECORD_SIZE, 0);
  buf.write(HDS_MAGIC, 0, 'latin1');
  buf.writeUInt32LE(HITDATA_VERSION, 4);
  buf.writeUInt32LE(rows.length, 8);
  buf.writeUInt32LE(0, 12);
  rows.forEach((r, i) => {
    const o = HITDATA_HEADER_SIZE + i * HITDATA_RECORD_SIZE;
    buf.writeInt16LE(r.startFrame ?? 0, o + 0x00);
    buf.writeInt16LE(r.duration ?? 10, o + 0x02);
    buf.writeUInt16LE(r.motionValue ?? 12, o + 0x04);
    buf.writeUInt32LE(r.attr0c ?? 3, o + 0x0c);
    buf.writeUInt8(r.htsGroup ?? 0, o + 0x19);
    buf.writeInt8(r.koSigned ?? 5, o + 0x1d);
    buf.writeUInt8(r.exhaustVal23 ?? 8, o + 0x23);
    buf.writeUInt16LE(r.artGaugeGain26 ?? 60, o + 0x26);
    buf.writeFloatLE(r.partBreakMult ?? 1.1, o + 0x28);
    buf.writeUInt16LE(r.valorGaugeGain2e ?? 30, o + 0x2e);
    buf.writeUInt16LE(r.alchemyGaugeGain30 ?? 25, o + 0x30);
  });
  return buf;
}

function makeSyntheticLmt() {
  // Header 8 B + 1 motion ptr (4 B) -> align 0x10; motion header 0x40 @0x10; track 0x24 @0x50;
  // event block 0x120 @0x80; slot0 array (2x8=16B) @0x1a0; slot1..3 sentinels @0x1b0..0x1c8.
  const buf = Buffer.alloc(0x1e0, 0);
  buf.write('LMT\0', 0, 'latin1');
  buf.writeUInt16LE(0x43, 4);
  buf.writeUInt16LE(1, 6);
  buf.writeUInt32LE(0x10, 8); // motion[0] header at 0x10
  // motion[0] header
  buf.writeUInt32LE(0x50, 0x10); // trackList
  buf.writeUInt32LE(1, 0x14);    // trackCount
  buf.writeUInt32LE(30, 0x18);   // frameCount
  buf.writeUInt8(0, 0x10 + 0x33); // flags
  buf.writeUInt32LE(0x80, 0x10 + 0x34); // eventOffset
  // event block @ 0x80: slot 0 header (0x80..0xbf) -> bit0=ev3, bit1=ev10
  buf.writeUInt16LE(3, 0x80 + 0);
  buf.writeUInt16LE(10, 0x80 + 2);
  buf.writeUInt32LE(2, 0x80 + 0x40);    // slot0 count = 2
  buf.writeUInt32LE(0x1a0, 0x80 + 0x44); // slot0 array
  // slot0 entries @0x1a0: mask=0x3 for 12 frames, then mask=0 for 18 frames
  buf.writeUInt32LE(0x3, 0x1a0);
  buf.writeUInt32LE(12, 0x1a4);
  buf.writeUInt32LE(0, 0x1a8);
  buf.writeUInt32LE(18, 0x1ac);
  // slot1 header @ 0xc8: bit0=ev7, array @0x1b0
  buf.writeUInt16LE(7, 0xc8);
  buf.writeUInt32LE(1, 0x80 + 0x88);
  buf.writeUInt32LE(0x1b0, 0x80 + 0x8c);
  buf.writeUInt32LE(0x1, 0x1b0);
  buf.writeUInt32LE(30, 0x1b4);
  return buf;
}

function makeSyntheticHtaAndGmd() {
  const hta = Buffer.alloc(8 + 2 * 25, 0);
  hta.writeFloatLE(1.4, 0);
  hta.writeUInt32LE(2, 4);
  // rec 0 dummy
  hta.writeUInt32LE(0, 8);
  // rec 1 synthetic art
  const o1 = 8 + 25;
  hta.writeUInt32LE(1, o1 + 0x00);
  hta.writeUInt32LE(500, o1 + 0x04);
  hta.writeUInt32LE(11, o1 + 0x08);
  hta.writeUInt8(1, o1 + 0x0c);
  hta.writeFloatLE(5.0, o1 + 0x0d);
  hta.writeUInt8(2, o1 + 0x11);
  hta.writeUInt8(1, o1 + 0x12);
  hta.writeUInt16LE(650, o1 + 0x13);
  hta.writeFloatLE(2275.0, o1 + 0x15);

  const groupName = Buffer.from('syn_arts', 'latin1');
  const strs = ['Empty', 'Empty', '-', '-', 'SynthArtI', 'SynthArtI', 'ShortDesc', 'LongDesc'];
  const strBlob = Buffer.from(strs.join('\0') + '\0', 'utf8');
  const gmd = Buffer.alloc(0x28 + groupName.length + 1 + strBlob.length, 0);
  gmd.write('GMD\0', 0, 'latin1');
  gmd.writeUInt32LE(0x00010302, 0x04);
  gmd.writeUInt32LE(0, 0x14);
  gmd.writeUInt32LE(strs.length, 0x18);
  gmd.writeUInt32LE(0, 0x1c);
  gmd.writeUInt32LE(strBlob.length, 0x20);
  gmd.writeUInt32LE(groupName.length, 0x24);
  groupName.copy(gmd, 0x28);
  strBlob.copy(gmd, 0x28 + groupName.length + 1);
  return { hta, gmd };
}

function makeSyntheticFlat() {
  const flat = Buffer.alloc(0x2f2800 + FLAT_VA_BIAS, 0);
  const fillTable = (spec, defaultTarget, overrides = []) => {
    const baseOff = spec.va + FLAT_VA_BIAS;
    for (let i = 0; i < spec.count; i++) {
      flat.writeInt32LE((defaultTarget - spec.va) | 0, baseOff + i * 4);
    }
    for (const [k, tgt] of overrides) {
      const idx = k - spec.keyOffset;
      if (idx < 0 || idx >= spec.count) {
        throw new Error(`makeSyntheticFlat: key ${k} out of range [${spec.keyOffset}..${spec.keyOffset + spec.count - 1}]`);
      }
      flat.writeInt32LE((tgt - spec.va) | 0, baseOff + idx * 4);
    }
  };
  fillTable(REACTION_SWITCH_SPECS.GUARD_UNBLOCKABLE, 0x2f0778, [[25, 0x2f0770], [29, 0x2f0770], [70, 0x2f0770]]);
  fillTable(REACTION_SWITCH_SPECS.SW15_SUPERARMOR, 0x2f15d4, [
    [1, 0x2f15dc], [2, 0x2f170c], [21, 0x2f173c], [25, 0x2f17d0], [29, 0x2f17d0],
    [47, 0x2f15d4], [48, 0x2f173c], [65, 0x2f18ac], [75, 0x2f15d4],
  ]);
  fillTable(REACTION_SWITCH_SPECS.SW17_SUPERARMOR_B, 0x2f15d4, [[25, 0x2f18ac], [29, 0x2f18ac]]);
  fillTable(REACTION_SWITCH_SPECS.SW8_MAIN, 0x2effac, [[2, 0x2efb34], [3, 0x2efef8], [4, 0x2efc3c], [18, 0x2eff50], [37, 0x2efab4], [47, 0x2efab4], [49, 0x2f0118]]);
  fillTable(REACTION_SWITCH_SPECS.SW9_ROAR, 0x2efc18, [[37, 0x2f0238], [38, 0x2f025c], [47, 0x2f02a4]]);
  fillTable(REACTION_SWITCH_SPECS.SW10_FILTER, 0x2f0448, [[1, 0x2efdd4], [4, 0x2f0438]]);
  fillTable(REACTION_SWITCH_SPECS.SW18_AIR_1C60, 0x2f1d84, [[21, 0x2f1dcc], [48, 0x2f1dcc]]);
  fillTable(REACTION_SWITCH_SPECS.SW20_BIND_1C60, 0x2f1fe8, [[48, 0x2f2098], [56, 0x2f2154], [72, 0x2f21ec]]);
  fillTable(REACTION_SWITCH_SPECS.DISPATCH_79, 0x2f2470, [[2, 0x2f245c], [4, 0x2f245c], [80, 0x2f245c]]);
  fillTable(REACTION_SWITCH_SPECS.AIR_REMAP_96, 0x2f2750, [[4, 0x2f271c], [19, 0x2f2734]]);
  return flat;
}

function assertThrows(fn, label) {
  let threw = false;
  try {
    fn();
  } catch {
    threw = true;
  }
  if (!threw) throw new Error(`SELFTEST NEGATIVE CONTROL FAILED: expected throw for ${label}`);
}

export function runSelfTest() {
  const checks = [];
  const pass = (name, detail = 'ok') => checks.push({ name, detail });

  // 1. HDP positive + negative + mutant SHA + TYPE_HDP constant
  if (TYPE_HDP !== 0x4e2ef008) {
    throw new Error(`SELFTEST: TYPE_HDP mismatch (${hex32(TYPE_HDP)} != 0x4e2ef008)`);
  }
  const hdpBuf = makeSyntheticHdp([
    { startFrame: 4, duration: 6, motionValue: 48, attr0c: 2, htsGroup: 0, koSigned: -30, sharpRawMult: 1.3, partBreakMult: 1.0, artGaugeGain30: 150, valorGaugeGain34: 80, alchemyGaugeGain36: 60 },
    { startFrame: 8, duration: 4, motionValue: 22, attr0c: 1, htsGroup: 1, koSigned: 25, exhaustVal27: 20, weaponGauge26: 12, mountTblIdx33: 3 },
  ]);
  const hdp = readHdp(hdpBuf, 'syn.hdp');
  if (hdp.count !== 2 || hdp.rows[0].motionValue !== 48 || hdp.rows[0].koSigned !== -30 || hdp.rows[1].mountTblIdx33 !== 3) {
    throw new Error('SELFTEST: HDP field mismatch');
  }
  const hdpSha = sha256Hex(hdpBuf);
  const badMagicHdp = Buffer.from(hdpBuf); badMagicHdp.write('BAD\0', 0, 'latin1');
  if (sha256Hex(badMagicHdp) === hdpSha) throw new Error('SELFTEST: mutant HDP SHA unchanged');
  assertThrows(() => readHdp(badMagicHdp, 'bad_magic'), 'HDP bad magic');
  const badVerHdp = Buffer.from(hdpBuf); badVerHdp.writeUInt32LE(0xdeadbeef, 4);
  assertThrows(() => readHdp(badVerHdp, 'bad_ver'), 'HDP bad version');
  assertThrows(() => readHdp(hdpBuf.subarray(0, hdpBuf.length - 1), 'trunc_hdp'), 'HDP truncated');
  assertThrows(() => readHdp(Buffer.concat([hdpBuf, Buffer.from([0])]), 'trail_hdp'), 'HDP trailing byte');
  pass('HDP_pos_neg_mutant_sha', `sha=${hdpSha.slice(0, 16)} type=${hex32(TYPE_HDP)}`);

  // 2. HDS positive + negative (bad magic, bad version, trunc/trail, NaN/+Inf/-Inf at +0x28) + mutant SHA
  const hdsBuf = makeSyntheticHds([{ motionValue: 18, htsGroup: 0, koSigned: 10, partBreakMult: 1.2 }]);
  const hds = readPlayerHds(hdsBuf, 'syn.hds');
  if (hds.count !== 1 || hds.rows[0].motionValue !== 18 || hds.rows[0].artGaugeGain26 !== 60) {
    throw new Error('SELFTEST: HDS field mismatch');
  }
  const hdsSha = sha256Hex(hdsBuf);
  const badHds = Buffer.from(hdsBuf); badHds.write('XXX\0', 0, 'latin1');
  if (sha256Hex(badHds) === hdsSha) throw new Error('SELFTEST: mutant HDS SHA unchanged');
  assertThrows(() => readPlayerHds(badHds, 'bad_hds'), 'HDS bad magic');
  const badVerHds = Buffer.from(hdsBuf); badVerHds.writeUInt32LE(0xdeadbeef, 4);
  assertThrows(() => readPlayerHds(badVerHds, 'bad_hds_ver'), 'HDS bad version');
  assertThrows(() => readPlayerHds(hdsBuf.subarray(0, hdsBuf.length - 1), 'trunc_hds'), 'HDS truncated');
  assertThrows(() => readPlayerHds(Buffer.concat([hdsBuf, Buffer.from([0])]), 'trail_hds'), 'HDS trailing byte');
  for (const [label, bits] of [['HDS NaN +0x28', 0x7fc00000], ['HDS +Inf +0x28', 0x7f800000], ['HDS -Inf +0x28', 0xff800000]]) {
    const mutHds = Buffer.from(hdsBuf);
    mutHds.writeUInt32LE(bits >>> 0, HITDATA_HEADER_SIZE + 0x28);
    if (sha256Hex(mutHds) === hdsSha) throw new Error(`SELFTEST: ${label} mutant SHA unchanged`);
    assertThrows(() => readPlayerHds(mutHds, label), label);
  }
  pass('HDS_pos_neg_nonfinite_mutant_sha');

  // 3. HTS + PMA + FUP + LMT + ARC roundtrip + com.arc / wbc.arc / empty w04.arc + typeHash/magic consistency
  const htsBuf = writeHts({
    groups: [
      { items: [{ boneA: 1, boneB: 2, shapeType: 1, subFlags: 0, condFlags: 0, radius: 15.0, p0: [0, 0, 0], p1: [0, 100, 0] }] },
      { items: [{ boneA: 3, boneB: 3, shapeType: 0, subFlags: 0, condFlags: 0, radius: 20.0, p0: [30, 40, 0], p1: [0, 0, 0] }] },
    ],
  });
  const pmaBuf = writePma({ records: [{ frame: 12.0, hitDataIndex: 1, hitWorkId: 0, atkType: 2 }] });
  const fupBuf = writeFup({ ints: [1, -2], floats: [1.5], vecs: [[0, 1, 2]] });
  const lmtBuf = makeSyntheticLmt();
  const comArcBuf = packArc([
    { name: 'player\\hit\\pl_com_hitdata', typeHash: TYPE_HDP, data: hdpBuf },
    { name: 'player\\hit\\pl_com_hitsize', typeHash: TYPE_HTS, data: htsBuf },
    { name: 'player\\syn\\syn_pma', typeHash: TYPE_PMA, data: pmaBuf },
    { name: 'player\\param\\pl_com', typeHash: TYPE_FUP, data: fupBuf },
    { name: 'player\\mot\\co\\co_0', typeHash: TYPE_LMT, data: lmtBuf },
  ]);
  const comArc = readArc(comArcBuf, 'com.arc');
  const rtHts = readHts(inflateEntry(comArcBuf, comArc.entries[1], 'com.arc'));
  if (Math.abs(computeMaxReachCm(rtHts.groups[0].items[0]) - 115.0) > 1e-4) {
    throw new Error('SELFTEST: HTS capsule max reach mismatch');
  }
  if (Math.abs(computeMaxReachCm(rtHts.groups[1].items[0]) - 70.0) > 1e-4) {
    throw new Error('SELFTEST: HTS sphere max reach mismatch');
  }
  const rtPma = readPma(inflateEntry(comArcBuf, comArc.entries[2], 'com.arc'));
  const rtFup = readFup(inflateEntry(comArcBuf, comArc.entries[3], 'com.arc'));
  if (rtPma.count !== 1 || rtFup.intCount !== 2) throw new Error('SELFTEST: PMA/FUP mismatch');
  assertThrows(() => readHts(htsBuf.subarray(0, 20)), 'HTS truncated');
  assertThrows(() => readPma(Buffer.alloc(12)), 'PMA bad header');

  // Verify com.arc & wbc.arc extraction pipelines + empty w04.arc shell behavior
  const synStats = {
    hdpTables: 0, hdpRows: 0, htsTables: 0, htsItems: 0,
    pmaFiles: 0, pmaRows: 0, fupFiles: 0, lmtFiles: 0, lmtMotions: 0,
    hdpHtsOobCount: 0, shellHdsTables: 0, shellHdsRows: 0, shellHtsItems: 0, shellHdsHtsOobCount: 0,
  };
  const synRows = [];
  const synComLoc = extractQuestCombatArc(comArcBuf, 'arc/player/quest/com.arc', { id: -1, code: 'com', zh: '共通动作' }, synRows, synStats);
  if (synComLoc.hdpRows !== 2 || synComLoc.htsItems !== 2 || synComLoc.fupFiles !== 1 || synComLoc.lmtMotions !== 1 || synComLoc.hdpHtsOobCount !== 0) {
    throw new Error(`SELFTEST: com.arc extraction mismatch: ${JSON.stringify(synComLoc)}`);
  }
  if (!synRows.some((r) => r.record_kind === 'HDP' && r.weapon_code === 'com' && r.max_reach_cm === '115.00')) {
    throw new Error('SELFTEST: com.arc HDP->HTS join mismatch');
  }

  const wbcArcBuf = packArc([
    { name: 'shell\\pl\\pl_w04_000\\pl_w04_000_hitdata', typeHash: TYPE_HDS, data: hdsBuf },
    { name: 'shell\\pl\\pl_w04_000\\pl_w04_000_hitsize', typeHash: TYPE_HTS, data: htsBuf },
  ]);
  const synWbcLoc = extractShellArc(wbcArcBuf, 'arc/player/quest/wbc.arc', { id: -2, code: 'wbc', zh: '轻重弩核心弹道' }, synRows, synStats);
  if (synWbcLoc.shellHdsRows !== 1 || synWbcLoc.shellHtsItems !== 2 || synWbcLoc.shellHdsHtsOobCount !== 0) {
    throw new Error(`SELFTEST: wbc.arc extraction mismatch: ${JSON.stringify(synWbcLoc)}`);
  }
  if (!synRows.some((r) => r.record_kind === 'SHELL_HDS' && r.weapon_code === 'wbc' && r.max_reach_cm === '115.00')) {
    throw new Error('SELFTEST: wbc.arc SHELL_HDS->SHELL_HTS join mismatch');
  }

  const emptyHdsBuf = makeSyntheticHds([]);
  const emptyHtsBuf = writeHts({ groups: [] });
  const emptyW04ArcBuf = packArc([
    { name: 'shell\\pl\\pl_w04_101\\pl_w04_101_hitdata', typeHash: TYPE_HDS, data: emptyHdsBuf },
    { name: 'shell\\pl\\pl_w04_101\\pl_w04_101_hitsize', typeHash: TYPE_HTS, data: emptyHtsBuf },
  ]);
  const synW04Loc = extractShellArc(emptyW04ArcBuf, 'arc/shell/pl/w04.arc', WEAPON_BY_CODE.get('w04'), synRows, synStats);
  if (synW04Loc.shellHdsTables !== 1 || synW04Loc.shellHdsRows !== 0 || synW04Loc.shellHtsItems !== 0) {
    throw new Error(`SELFTEST: empty w04.arc shell behavior mismatch: ${JSON.stringify(synW04Loc)}`);
  }

  // Negative controls: HDP & HDS magic vs typeHash mismatch must fail-closed in both directions
  const hdpBadMagicArc = packArc([{ name: 'player\\hit\\bad', typeHash: TYPE_HDP, data: badMagicHdp }]);
  const hdpBadHashArc = packArc([{ name: 'player\\hit\\bad', typeHash: 0x5c2f3f53, data: hdpBuf }]);
  assertThrows(() => extractQuestCombatArc(hdpBadMagicArc, 'bad_hdp_magic.arc', { id: 0, code: 'w00', zh: '大剑' }, [], { ...synStats }), 'HDP valid typeHash + bad magic');
  assertThrows(() => extractQuestCombatArc(hdpBadHashArc, 'bad_hdp_hash.arc', { id: 0, code: 'w00', zh: '大剑' }, [], { ...synStats }), 'HDP valid magic + wrong typeHash');

  const hdsBadMagicArc = packArc([{ name: 'shell\\pl\\bad', typeHash: TYPE_HDS, data: badHds }]);
  const hdsBadHashArc = packArc([{ name: 'shell\\pl\\bad', typeHash: 0x12345678, data: hdsBuf }]);
  assertThrows(() => extractShellArc(hdsBadMagicArc, 'bad_hds_magic.arc', { id: -2, code: 'wbc', zh: '轻重弩核心弹道' }, [], { ...synStats }), 'HDS valid typeHash + bad magic');
  assertThrows(() => extractShellArc(hdsBadHashArc, 'bad_hds_hash.arc', { id: -2, code: 'wbc', zh: '轻重弩核心弹道' }, [], { ...synStats }), 'HDS valid magic + wrong typeHash');
  pass('ARC_HTS_PMA_FUP_com_wbc_typeHash_controls');

  // 4. LMT +0x34 eventId header decode + negative + mutant SHA
  const lmt = readLmtWithEventIds(lmtBuf, 'syn.lmt');
  const s0Text = summarizeSlotSpans(lmt.motions[0].slotDecoded[0]);
  if (!s0Text.includes('ev3(b0:prio1_or_0)+ev10(b1:chk_2e92d0)[0..12]')) {
    throw new Error(`SELFTEST: LMT slot0 decode mismatch: ${s0Text}`);
  }
  const badLmt = Buffer.from(lmtBuf); badLmt.writeUInt32LE(0x9999, 0x10 + 0x34);
  if (sha256Hex(badLmt) === sha256Hex(lmtBuf)) throw new Error('SELFTEST: mutant LMT SHA unchanged');
  assertThrows(() => readLmtWithEventIds(badLmt, 'bad_lmt'), 'LMT OOB eventOffset');
  pass('LMT_eventId_pos_neg_mutant_sha');

  // 5. HTA + GMD + CSKD + BGSD/RAPS/SQUS positive + version-word negative controls
  const { hta, gmd } = makeSyntheticHtaAndGmd();
  const gmdParsed = readGmd(gmd, 'syn.gmd');
  const arts = decodeArts(hta, { gmd: { strings: gmdParsed.strings.map((text, i) => ({ i, text })) } });
  if (arts.records.length !== 2 || arts.records[1].unk04 !== 500 || arts.records[1].mPointSP !== 650 || arts.records[1].name !== 'SynthArtI') {
    throw new Error('SELFTEST: HTA+GMD decode mismatch');
  }
  assertThrows(() => decodeArts(hta.subarray(0, hta.length - 3)), 'HTA truncated');
  const cskdBuf = Buffer.alloc(8 + CSKD_RECORD_SIZE, 0);
  cskdBuf.writeUInt32LE(CSKD_VERSION_U32, 0);
  cskdBuf.writeUInt32LE(1, 4);
  if (readCatSkillData(cskdBuf).count !== 1) throw new Error('SELFTEST: CSKD count mismatch');
  const badVerCskd = Buffer.from(cskdBuf); badVerCskd.writeUInt32LE(0xdeadbeef, 0);
  assertThrows(() => readCatSkillData(badVerCskd), 'CSKD bad version word');
  assertThrows(() => readCatSkillData(cskdBuf.subarray(0, 12)), 'CSKD truncated');

  for (const sp of [
    { kind: 'AMMO_BGSD', stride: 4, expectedVersionU32: BGSD_VERSION_U32, rel: 'syn.bgsd' },
    { kind: 'AMMO_RAPS', stride: 4, expectedVersionU32: RAPS_VERSION_U32, rel: 'syn.raps' },
    { kind: 'AMMO_SQUS', stride: 2, expectedVersionU32: SQUS_VERSION_U32, rel: 'syn.squs' },
  ]) {
    const tBuf = Buffer.alloc(8 + 2 * sp.stride, 0);
    tBuf.writeUInt32LE(sp.expectedVersionU32, 0);
    tBuf.writeUInt32LE(2, 4);
    if (readBowgunTable(tBuf, sp).count !== 2) throw new Error(`SELFTEST: ${sp.kind} count mismatch`);
    const badVerT = Buffer.from(tBuf); badVerT.writeUInt32LE(0xdeadbeef, 0);
    assertThrows(() => readBowgunTable(badVerT, sp), `${sp.kind} bad version word`);
    assertThrows(() => readBowgunTable(tBuf.subarray(0, tBuf.length - 1), sp), `${sp.kind} truncated`);
    assertThrows(() => readBowgunTable(Buffer.concat([tBuf, Buffer.from([0])]), sp), `${sp.kind} trailing byte`);
  }
  pass('HTA_GMD_CSKD_BOWGUN_ver_pos_neg');

  // 6. ARM32 79-way reaction table decode + SW15 keyOffset=1 + SW18 OOB gate + negative + mutant SHA
  if (REACTION_SWITCH_SPECS.SW15_SUPERARMOR.keyOffset !== 1 || REACTION_SWITCH_SPECS.SW15_SUPERARMOR.count !== 75) {
    throw new Error('SELFTEST: SW15_SUPERARMOR spec mismatch (expected keyOffset=1, count=75)');
  }
  const flatBuf = makeSyntheticFlat();
  const react = decodeReactionTables(flatBuf);
  if (react.hdeRows.length !== 79 || react.dispatchRows.length !== 79) {
    throw new Error('SELFTEST: reaction table length != 79');
  }
  if (!react.hdeRows[25].guard_policy.startsWith('unblockable_bypass') || !react.hdeRows[29].guard_policy.startsWith('unblockable_bypass')) {
    throw new Error('SELFTEST: reaction 25/29 guard_policy mismatch');
  }
  // M1 regression assertions for SW15 keyOffset=1 across boundaries & key IDs
  if (react.hdeRows[0].superarmor_policy !== 'ignores_regular_superarmor(via_2f17d0_oob_returns_0)') {
    throw new Error(`SELFTEST M1: id=0 must be OOB via 0x2f17d0, got ${react.hdeRows[0].superarmor_policy}`);
  }
  if (!react.hdeRows[1].superarmor_policy.startsWith('superarmor_grpA')) {
    throw new Error(`SELFTEST M1: id=1 must map to SW15[0] grpA, got ${react.hdeRows[1].superarmor_policy}`);
  }
  if (!react.hdeRows[2].superarmor_policy.startsWith('superarmor_grpB')) {
    throw new Error(`SELFTEST M1: id=2 must map to SW15[1] grpB, got ${react.hdeRows[2].superarmor_policy}`);
  }
  if (!react.hdeRows[21].superarmor_policy.startsWith('superarmor_grpC') || !react.hdeRows[48].superarmor_policy.startsWith('superarmor_grpC')) {
    throw new Error('SELFTEST M1: id=21/48 must map to grpC');
  }
  if (react.hdeRows[29].superarmor_policy !== 'superarmor_sub_bypass_true(0x2f18ac)') {
    throw new Error(`SELFTEST M1: id=29 must map to SW17 bypass true, got ${react.hdeRows[29].superarmor_policy}`);
  }
  if (react.hdeRows[47].superarmor_policy !== 'ignores_regular_superarmor(returns_0)') {
    throw new Error(`SELFTEST M1: id=47 roar must ignore regular superarmor, got ${react.hdeRows[47].superarmor_policy}`);
  }
  if (react.hdeRows[65].superarmor_policy !== 'superarmor_always_true(0x2f18ac)') {
    throw new Error(`SELFTEST M1: id=65 must be always_true, got ${react.hdeRows[65].superarmor_policy}`);
  }
  if (react.hdeRows[75].superarmor_policy !== 'ignores_regular_superarmor(returns_0)') {
    throw new Error(`SELFTEST M1: id=75 is last in-range SW15[74], got ${react.hdeRows[75].superarmor_policy}`);
  }
  if (react.hdeRows[76].superarmor_policy !== 'ignores_regular_superarmor(via_2f17d0_oob_returns_0)') {
    throw new Error(`SELFTEST M1: id=76 must be OOB via 0x2f17d0, got ${react.hdeRows[76].superarmor_policy}`);
  }
  // M1 boundary mutation check: mutate SW15[0] -> id=1 changes (id=0 stays OOB); mutate SW15[74] -> id=75 changes (id=76 stays OOB)
  const mutSw15 = Buffer.from(flatBuf);
  mutSw15.writeInt32LE((0x2f170c - REACTION_SWITCH_SPECS.SW15_SUPERARMOR.va) | 0, REACTION_SWITCH_SPECS.SW15_SUPERARMOR.va + FLAT_VA_BIAS);
  mutSw15.writeInt32LE((0x2f18ac - REACTION_SWITCH_SPECS.SW15_SUPERARMOR.va) | 0, REACTION_SWITCH_SPECS.SW15_SUPERARMOR.va + FLAT_VA_BIAS + 74 * 4);
  const mutSw15React = decodeReactionTables(mutSw15);
  if (mutSw15React.hdeRows[0].superarmor_policy !== 'ignores_regular_superarmor(via_2f17d0_oob_returns_0)'
      || !mutSw15React.hdeRows[1].superarmor_policy.startsWith('superarmor_grpB')
      || mutSw15React.hdeRows[75].superarmor_policy !== 'superarmor_always_true(0x2f18ac)'
      || mutSw15React.hdeRows[76].superarmor_policy !== 'ignores_regular_superarmor(via_2f17d0_oob_returns_0)') {
    throw new Error('SELFTEST M1: SW15 keyOffset=1 boundary mutation check failed');
  }

  // M3 regression assertions for SW18_AIR_1C60 OOB default bhi 0x2f1d84
  if (react.hdeRows[21].invuln_or_air_policy !== 'air_1c60_bypass_status_check(0x2f1dcc)'
      || react.hdeRows[48].invuln_or_air_policy !== 'air_1c60_bypass_status_check(0x2f1dcc)') {
    throw new Error('SELFTEST M3: id=21/48 must bypass air 0x2f1d84 gate');
  }
  for (const gatedId of [0, 20, 23, 62, 78]) {
    if (react.hdeRows[gatedId].invuln_or_air_policy !== 'air_1c60_status_timer_gate(0x2f1d84)') {
      throw new Error(`SELFTEST M3: id=${gatedId} must enter 0x2f1d84 gate, got ${react.hdeRows[gatedId].invuln_or_air_policy}`);
    }
  }
  if (react.hdeRows.some((r) => r.invuln_or_air_policy.includes('standard_air_or_grounded'))) {
    throw new Error('SELFTEST M3: obsolete standard_air_or_grounded label still present');
  }

  if (react.dispatchRows[0].category_or_group !== 'prearm_vt738_then_state64') {
    throw new Error('SELFTEST: dispatch79 idx0 prearm mismatch');
  }
  const origTsv = formatTsv(REACTIONS_ARTS_HEADERS, [...react.hdeRows, ...react.dispatchRows]);
  const origSha = sha256Hex(Buffer.from(origTsv, 'utf8'));
  validateTsvText(origTsv, REACTIONS_ARTS_HEADERS.length, 'selftest_reactions');

  // Mutate 1 entry in DISPATCH_79 (motion_id=2 -> direct instead of prearm) and prove SHA changes
  const mutFlat = Buffer.from(flatBuf);
  mutFlat.writeInt32LE((0x2f2470 - REACTION_SWITCH_SPECS.DISPATCH_79.va) | 0, REACTION_SWITCH_SPECS.DISPATCH_79.va + FLAT_VA_BIAS);
  const mutReact = decodeReactionTables(mutFlat);
  const mutTsv = formatTsv(REACTIONS_ARTS_HEADERS, [...mutReact.hdeRows, ...mutReact.dispatchRows]);
  const mutSha = sha256Hex(Buffer.from(mutTsv, 'utf8'));
  if (origSha === mutSha) throw new Error('SELFTEST: mutant flat TSV SHA did not change');
  assertThrows(() => decodeReactionTables(Buffer.alloc(0x1000)), 'flat truncated');
  pass('ARM32_79way_SW15_SW18_pos_neg_mutant_sha', `orig=${origSha.slice(0, 12)} mut=${mutSha.slice(0, 12)}`);

  // 7. Hygiene positive/negative controls (-0.0, NaN, kana including U+FF65, BOM, badCols)
  if (fmtFixed(-0.0, 2) !== '0.00' || fmtFixed(-0.0001, 2) !== '0.00') {
    throw new Error('SELFTEST: -0.0 normalization failed');
  }
  assertThrows(() => fmtFixed(NaN, 2), 'NaN rejection');
  assertThrows(() => fmtFixed(Infinity, 2), 'Infinity rejection');
  assertThrows(() => validateTsvText('\uFEFFa\tb\n1\t2\n', 2, 'bom'), 'BOM rejection');
  assertThrows(() => validateTsvText('a\tb\n1\t-0.0\n', 2, 'negzero'), '-0.0 rejection');
  assertThrows(() => validateTsvText('a\tb\n1\t\u3042\n', 2, 'kana'), 'kana rejection');
  assertThrows(() => validateTsvText('a\tb\n1\t\uFF65\n', 2, 'kana_ff65'), 'U+FF65 kana rejection');
  assertThrows(() => validateTsvText('a\tb\n1\n', 2, 'badcols'), 'badCols rejection');
  pass('TSV_hygiene_pos_neg_controls');

  return { ok: true, checkCount: checks.length, checks };
}

// ---------------------------------------------------------------------------
// 7. Full Extraction Entrypoint & Strict CLI
// ---------------------------------------------------------------------------

export function runExtract({
  romfsDir = resolveRomfsDirFromEnv(),
  flatPath = resolveFlatPathFromEnv(),
  outDir = resolveOutDirFromEnv(),
} = {}) {
  const resolvedRomfs = resolveRomfsDirFromEnv(romfsDir);
  if (!resolvedRomfs) throw new Error('Missing ROMFS directory: pass --romfs <dir> or set MHGU_ROMFS');
  if (!flatPath) throw new Error('Missing ARM32 flat binary: pass --flat <path> or set MHGU_FLAT');
  if (!outDir) throw new Error('Missing output directory: pass --out <dir> or set MHGU_KB_OUT');
  if (!fs.existsSync(resolvedRomfs)) throw new Error(`ROMFS directory not found: ${resolvedRomfs}`);
  if (!fs.existsSync(flatPath)) throw new Error(`ARM32 flat binary not found: ${flatPath}`);

  const flatBuf = fs.readFileSync(flatPath);
  const weapons = buildWeaponsCombatRows(resolvedRomfs);
  const reactArts = buildReactionsAndArtsRows(resolvedRomfs, flatBuf);

  const weaponsTsv = formatTsv(WEAPONS_COMBAT_HEADERS, weapons.rows);
  const reactArtsTsv = formatTsv(REACTIONS_ARTS_HEADERS, reactArts.rows);

  const wCheck = validateTsvText(weaponsTsv, WEAPONS_COMBAT_HEADERS.length, 'gu-player-weapons-combat-all.tsv');
  const rCheck = validateTsvText(reactArtsTsv, REACTIONS_ARTS_HEADERS.length, 'gu-player-reactions-and-arts-all.tsv');

  fs.mkdirSync(outDir, { recursive: true });
  const weaponsOutPath = path.join(outDir, 'gu-player-weapons-combat-all.tsv');
  const reactOutPath = path.join(outDir, 'gu-player-reactions-and-arts-all.tsv');

  const wBuf = Buffer.from(weaponsTsv, 'utf8');
  const rBuf = Buffer.from(reactArtsTsv, 'utf8');
  fs.writeFileSync(weaponsOutPath, wBuf);
  fs.writeFileSync(reactOutPath, rBuf);

  return {
    ok: true,
    weapons: {
      path: weaponsOutPath,
      bytes: wBuf.length,
      lines: wCheck.lineCount,
      dataRows: wCheck.dataRows,
      cols: wCheck.cols,
      sha256: sha256Hex(wBuf),
      stats: weapons.stats,
    },
    reactionsAndArts: {
      path: reactOutPath,
      bytes: rBuf.length,
      lines: rCheck.lineCount,
      dataRows: rCheck.dataRows,
      cols: rCheck.cols,
      sha256: sha256Hex(rBuf),
      stats: reactArts.stats,
      kanaLog: reactArts.kanaLog,
    },
  };
}

const USAGE_TEXT =
  'Usage:\n' +
  '  node MHGU/tools/mhgu/build-player-combat-kb.mjs --selftest\n' +
  '  node MHGU/tools/mhgu/build-player-combat-kb.mjs --run [--romfs <dir>] [--flat <path>] [--out <dir>]\n' +
  '  Env: MHGU_ROMFS, MHGU_FLAT (or MHGU_FLAT_BIN / FLAT), MHGU_KB_OUT (or MHGU_KB_OUT_DIR)';

function parseCliArgs(argv) {
  const opts = {
    selftest: false,
    run: false,
    romfsDir: resolveRomfsDirFromEnv(),
    flatPath: resolveFlatPathFromEnv(),
    outDir: resolveOutDirFromEnv(),
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--selftest') opts.selftest = true;
    else if (a === '--run') opts.run = true;
    else if (a === '--romfs') {
      if (i + 1 >= argv.length || argv[i + 1].startsWith('--')) throw new Error('--romfs requires a directory argument');
      opts.romfsDir = resolveRomfsDirFromEnv(argv[++i]);
    } else if (a === '--flat') {
      if (i + 1 >= argv.length || argv[i + 1].startsWith('--')) throw new Error('--flat requires a file path argument');
      opts.flatPath = argv[++i];
    } else if (a === '--out' || a === '--out-dir') {
      if (i + 1 >= argv.length || argv[i + 1].startsWith('--')) throw new Error('--out requires a directory argument');
      opts.outDir = argv[++i];
    } else {
      throw new Error(`Unknown CLI argument: ${a}`);
    }
  }
  if (!opts.selftest && !opts.run) {
    throw new Error('Specify --selftest and/or --run');
  }
  return opts;
}

const isMain = import.meta.main === true
  || (process.argv[1] !== undefined && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href);

if (isMain) {
  let opts;
  try {
    opts = parseCliArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`ERROR: ${err.message}\n${USAGE_TEXT}`);
    process.exit(2);
  }
  if (opts.selftest) {
    const res = runSelfTest();
    console.log(JSON.stringify({ mode: 'selftest', ...res }, null, 2));
  }
  if (opts.run) {
    if (!opts.romfsDir || !opts.flatPath || !opts.outDir) {
      console.error(`ERROR: --run requires --romfs (or MHGU_ROMFS), --flat (or MHGU_FLAT), and --out (or MHGU_KB_OUT).\n${USAGE_TEXT}`);
      process.exit(2);
    }
    const res = runExtract(opts);
    console.log(JSON.stringify({ mode: 'run', ...res }, null, 2));
  }
}
