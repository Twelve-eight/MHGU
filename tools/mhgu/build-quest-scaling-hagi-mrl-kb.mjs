#!/usr/bin/env node
/**
 * build-quest-scaling-hagi-mrl-kb.mjs
 *
 * Clean-room MHGU binary container decoders and knowledge-base builder for:
 *   1. All 1,857 quest ARCs (1,854 q*.arc + 3 aggregate ARCs): `questData` (0x1bbfd18e),
 *      `questLink` (0x00e0bb1c), `questPlus` (0x26bec21c, 25 B), `setEmMain` (0x2553701d, 32 B),
 *      `em_nando_tbl` (0x630ed7bb, 141 x 8 f32), and `em_size_scale_data` (0x5adc692c, 137 x 28 B).
 *   2. All 94 large monsters x 5 tiers (`hagi_s0..s4`, 0x33a84e14, 346 B) carve/tail/part/shiny/gather
 *      tables, including full 26 B header (`u32 version 0x14120103` + `u8 mIndexTable[22]`) decoding,
 *      `result.arc` byte-parity check, roundtrip verification, and `mhgu.db` bidirectional cross-check.
 *   3. All 94 large monsters material shaders/textures (`MRL`, 0x2749c8a8 via read-only `mrl.mjs` + `mod.mjs`),
 *      physics chains (`CTC`, 0x535d969f) and collision meshes (`SBC`, 0x51fc779f via read-only `ctc-sbc.mjs`),
 *      and camera collision bodies (`cam_body_data`, 0x1ac7b52d, `BDD\0` v0x20110219).
 *
 * Built to support independent content-mod authoring research. Contains zero embedded retail game data.
 *
 * Usage:
 *   node MHGU/tools/mhgu/build-quest-scaling-hagi-mrl-kb.mjs --selftest
 *   node MHGU/tools/mhgu/build-quest-scaling-hagi-mrl-kb.mjs --run [--romfs <dir>] [--db <mhgu.db>] [--out-dir <dir>] [--kb-ref <tsv>] [--flat <main.140.flat.bin>] [--summary-out <file>]
 *
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { readArc, inflateEntry } from './arc.mjs';
import { parseQuestExt, parseQuestLink, levelRank, TYPE_NAMES, SUBTYPE_NAMES } from './quest-ext.mjs';
import { readMrl, nameHash, buildFixture as buildMrlFixture } from './mrl.mjs';
import { readMod } from './mod.mjs';
import { parseCtc, serializeCtc, parseSbc, serializeSbc, TYPE_CTC, TYPE_SBC } from './ctc-sbc.mjs';

// ---- Resource Type Hashes & Format Constants ---------------------------------------------------

export const TYPE_QUEST_DATA = 0x1bbfd18e;
export const TYPE_QUEST_LINK = 0x00e0bb1c;
export const TYPE_QUEST_PLUS = 0x26bec21c;
export const TYPE_SET_EM_MAIN = 0x2553701d;
export const TYPE_NANDO_DATA = 0x630ed7bb;
export const TYPE_SIZE_SCALE = 0x5adc692c;
export const TYPE_DTTUNE = 0x48e8ac29;
export const TYPE_HAGI = 0x33a84e14;
export const TYPE_MRL = 0x2749c8a8;
export const TYPE_MOD = 0x58a15856;
export const TYPE_BODYDATA = 0x1ac7b52d;

export const NANDO_MAGIC = 'NAN\0';
export const NANDO_VERSION = 0x14082501;
export const NANDO_HEADER_SIZE = 16;
export const NANDO_ROW_SIZE = 32; // 8 x f32

export const SIZE_SCALE_VERSION = 1.0;
export const SIZE_SCALE_HEADER_SIZE = 8;
export const SIZE_SCALE_ROW_SIZE = 28;

export const QUEST_PLUS_VERSION = 1.0;
export const QUEST_PLUS_SIZE = 25;

export const SET_EM_MAIN_VERSION = 1.0;
export const SET_EM_MAIN_SIZE = 32;

export const HAGI_SIZE = 346;
export const HAGI_VERSION = 0x14120103;
export const HAGI_HEADER_SIZE = 26; // u32 version + u8 mIndexTable[22]
export const HAGI_SLOTS = 80;       // (346 - 26) / 4
export const HAGI_TERM_WORD = 0x0000ffff; // bytes FF FF 00 00

export const BDD_MAGIC = 'BDD\0';
export const BDD_VERSION = 0x20110219;
export const BDD_HEADER_SIZE = 16;
export const BDD_RECORD_SIZE = 44;
export const BDD_CAM_EXCLUDE_MASK = 0x80b2; // verified at main 1.4.0 0x17f844

export const HAGI_SLOT_META = Object.freeze([
  // idx 0..20 correspond to mIndexTable[1..21] = file offsets +0x05..+0x19
  { idx: 0,  off: 0x05, groupId: 0, groupName: 'body_carve',  subSlot: 0, consumerVa: '0xabd00' },
  { idx: 1,  off: 0x06, groupId: 0, groupName: 'body_carve',  subSlot: 1, consumerVa: '0xabd00' },
  { idx: 2,  off: 0x07, groupId: 0, groupName: 'body_carve',  subSlot: 2, consumerVa: '0xabd00' },
  { idx: 3,  off: 0x08, groupId: 1, groupName: 'tail_carve',  subSlot: 0, consumerVa: '0xabd00' },
  { idx: 4,  off: 0x09, groupId: 1, groupName: 'tail_carve',  subSlot: 1, consumerVa: '0xabd00' },
  { idx: 5,  off: 0x0a, groupId: 1, groupName: 'tail_carve',  subSlot: 2, consumerVa: '0xabd00' },
  { idx: 6,  off: 0x0b, groupId: 2, groupName: 'part_carve',  subSlot: 0, consumerVa: '0xabd00' },
  { idx: 7,  off: 0x0c, groupId: 2, groupName: 'part_carve',  subSlot: 1, consumerVa: '0xabd00' },
  { idx: 8,  off: 0x0d, groupId: 2, groupName: 'part_carve',  subSlot: 2, consumerVa: '0xabd00' },
  { idx: 9,  off: 0x0e, groupId: 3, groupName: 'shiny_1',     subSlot: 0, consumerVa: '0xac364' },
  { idx: 10, off: 0x0f, groupId: 3, groupName: 'shiny_1',     subSlot: 1, consumerVa: '0xac364' },
  { idx: 11, off: 0x10, groupId: 3, groupName: 'shiny_1',     subSlot: 2, consumerVa: '0xac364' },
  { idx: 12, off: 0x11, groupId: 4, groupName: 'shiny_2',     subSlot: 0, consumerVa: '0xac364' },
  { idx: 13, off: 0x12, groupId: 4, groupName: 'shiny_2',     subSlot: 1, consumerVa: '0xac364' },
  { idx: 14, off: 0x13, groupId: 4, groupName: 'shiny_2',     subSlot: 2, consumerVa: '0xac364' },
  { idx: 15, off: 0x14, groupId: 5, groupName: 'back_gather', subSlot: 0, consumerVa: '0xac08c' },
  { idx: 16, off: 0x15, groupId: 5, groupName: 'back_gather', subSlot: 1, consumerVa: '0xac08c' },
  { idx: 17, off: 0x16, groupId: 5, groupName: 'back_gather', subSlot: 2, consumerVa: '0xac08c' },
  { idx: 18, off: 0x17, groupId: 6, groupName: 'reserved',    subSlot: 0, consumerVa: 'none' },
  { idx: 19, off: 0x18, groupId: 6, groupName: 'reserved',    subSlot: 1, consumerVa: 'none' },
  { idx: 20, off: 0x19, groupId: 6, groupName: 'reserved',    subSlot: 2, consumerVa: 'none' },
]);

export const HAGI_RANK_META = Object.freeze([
  { slot: 's0', carveLevel: 0, rankLabel: 'LR_INTRO_INTRUDER', dbRank: null },
  { slot: 's1', carveLevel: 1, rankLabel: 'LR',                dbRank: 'LR' },
  { slot: 's2', carveLevel: 2, rankLabel: 'HR',                dbRank: 'HR' },
  { slot: 's3', carveLevel: 3, rankLabel: 'ARENA_SUPPLY',      dbRank: null },
  { slot: 's4', carveLevel: 4, rankLabel: 'G',                 dbRank: 'G' },
]);

// ---- Utility Helpers ---------------------------------------------------------------------------

function asBuffer(input) {
  return Buffer.isBuffer(input) ? input : Buffer.from(input);
}

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function hex32(v) {
  return '0x' + (v >>> 0).toString(16).padStart(8, '0');
}

function hex16(v) {
  return '0x' + (v & 0xffff).toString(16).padStart(4, '0');
}

function tsvCell(v) {
  if (v === null || v === undefined) return '';
  return String(v).replace(/[\t\r\n]/g, ' ');
}

function fmtFloat(v, digits = 4) {
  if (v === null || v === undefined || !Number.isFinite(v)) return '';
  const rounded = Number(v.toFixed(digits));
  return Object.is(rounded, -0) ? '0' : String(rounded);
}

function sanitizeAscii(s) {
  return String(s).replace(/[^\x20-\x7e]/g, '?');
}

function decodeEmId(monsterId) {
  const emId = monsterId & 0xff;
  const variant = (monsterId >>> 8) & 0xff;
  const emArc = `em${String(emId).padStart(3, '0')}_${String(variant).padStart(2, '0')}`;
  return { emId, variant, emArc };
}

// ---- 1. rEnemyNandoData (`em_nando_tbl`, 0x630ed7bb) -------------------------------------------

export function parseEnemyNandoData(input, label = '<em_nando_tbl>') {
  const buf = asBuffer(input);
  if (buf.length < NANDO_HEADER_SIZE) {
    throw new Error(`${label}: buffer too small (${buf.length} B < ${NANDO_HEADER_SIZE} B)`);
  }
  const magic = buf.toString('latin1', 0, 4);
  if (magic !== NANDO_MAGIC) {
    throw new Error(`${label}: bad magic ${JSON.stringify(magic)} (expected "NAN\\0")`);
  }
  const version = buf.readUInt32LE(4);
  if (version !== NANDO_VERSION) {
    throw new Error(`${label}: bad version ${hex32(version)} (expected ${hex32(NANDO_VERSION)})`);
  }
  const count = buf.readUInt32LE(8);
  const reserved = buf.readUInt32LE(12);
  const expected = NANDO_HEADER_SIZE + count * NANDO_ROW_SIZE;
  if (buf.length !== expected) {
    throw new Error(`${label}: size mismatch (${buf.length} B != ${expected} B for ${count} rows)`);
  }
  const rows = [];
  for (let i = 0; i < count; i++) {
    const o = NANDO_HEADER_SIZE + i * NANDO_ROW_SIZE;
    const vals = [];
    for (let c = 0; c < 8; c++) {
      const f = buf.readFloatLE(o + c * 4);
      if (!Number.isFinite(f)) throw new Error(`${label}: row ${i} col ${c} non-finite float`);
      vals.push(f);
    }
    rows.push({
      index: i,
      hp: vals[0],
      atk: vals[1],
      def: vals[2],
      stagger: vals[3],
      exhaust: vals[4],
      dizzy: vals[5],
      mount: vals[6],
      status: vals[7], // Col H (+0x1C): Sleep (0xa29e8/0xa2a14), Para (0xa2cac/0xa2cd8), Blast (0xaad64/0xaadcc)
      raw: vals,
    });
  }
  return { magic, version, count, reserved, rows };
}

export function serializeEnemyNandoData(doc) {
  const rows = doc.rows ?? [];
  const out = Buffer.alloc(NANDO_HEADER_SIZE + rows.length * NANDO_ROW_SIZE, 0);
  out.write(doc.magic ?? NANDO_MAGIC, 0, 'latin1');
  out.writeUInt32LE((doc.version ?? NANDO_VERSION) >>> 0, 4);
  out.writeUInt32LE(rows.length >>> 0, 8);
  out.writeUInt32LE((doc.reserved ?? 0) >>> 0, 12);
  for (let i = 0; i < rows.length; i++) {
    const o = NANDO_HEADER_SIZE + i * NANDO_ROW_SIZE;
    const r = rows[i];
    const vals = r.raw ?? [r.hp, r.atk, r.def, r.stagger, r.exhaust, r.dizzy, r.mount, r.status];
    for (let c = 0; c < 8; c++) out.writeFloatLE(vals[c], o + c * 4);
  }
  return out;
}

// ---- 2. rEmSizeCalcTblElement (`em_size_scale_data`, 0x5adc692c) -------------------------------

export function parseEmSizeScaleData(input, label = '<em_size_scale_data>') {
  const buf = asBuffer(input);
  if (buf.length < SIZE_SCALE_HEADER_SIZE) {
    throw new Error(`${label}: buffer too small (${buf.length} B < ${SIZE_SCALE_HEADER_SIZE} B)`);
  }
  const version = buf.readFloatLE(0);
  if (version !== SIZE_SCALE_VERSION) {
    throw new Error(`${label}: bad version ${version} (expected ${SIZE_SCALE_VERSION})`);
  }
  const count = buf.readUInt32LE(4);
  const expected = SIZE_SCALE_HEADER_SIZE + count * SIZE_SCALE_ROW_SIZE;
  if (buf.length !== expected) {
    throw new Error(`${label}: size mismatch (${buf.length} B != ${expected} B for ${count} rows)`);
  }
  const rows = [];
  for (let i = 0; i < count; i++) {
    const o = SIZE_SCALE_HEADER_SIZE + i * SIZE_SCALE_ROW_SIZE;
    const monsterIndex = buf.readUInt32LE(o);
    const trueSize = buf.readFloatLE(o + 4);
    const smallScale = buf.readFloatLE(o + 8);
    const bigScale = buf.readFloatLE(o + 12);
    const kingScale = buf.readFloatLE(o + 16);
    const questSizeMin = buf.readFloatLE(o + 20);
    const questSizeMax = buf.readFloatLE(o + 24);
    for (const f of [trueSize, smallScale, bigScale, kingScale, questSizeMin, questSizeMax]) {
      if (!Number.isFinite(f)) throw new Error(`${label}: row ${i} non-finite float`);
    }
    rows.push({ index: i, monsterIndex, trueSize, smallScale, bigScale, kingScale, questSizeMin, questSizeMax });
  }
  return { version, count, rows };
}

// ---- 3. rQuestPlus (`questPlus_NNNN`, 0x26bec21c, 25 B) ----------------------------------------

export function parseQuestPlus(input, label = '<questPlus>') {
  const buf = asBuffer(input);
  if (buf.length !== QUEST_PLUS_SIZE) {
    throw new Error(`${label}: size ${buf.length} B != expected ${QUEST_PLUS_SIZE} B`);
  }
  const version = buf.readFloatLE(0);
  if (version !== QUEST_PLUS_VERSION) {
    throw new Error(`${label}: bad version ${version} (expected ${QUEST_PLUS_VERSION})`);
  }
  const count = buf.readUInt32LE(4);
  if (count !== 1) {
    throw new Error(`${label}: bad count ${count} (expected 1)`);
  }
  const isRail = buf[0x08];
  const isRailStart = buf[0x09];
  const isGekiryu = buf[0x10];
  if (isRail > 1 || isRailStart > 1 || isGekiryu > 1) {
    throw new Error(`${label}: non-boolean flag (isRail=${isRail}, isRailStart=${isRailStart}, isGekiryu=${isGekiryu})`);
  }
  return {
    version,
    count,
    isRail,
    isRailStart,
    railOpenTime: buf.readUInt16LE(0x0a),
    railStartTime: buf.readUInt16LE(0x0c),
    railReuseTime: buf.readUInt16LE(0x0e),
    isGekiryu,
    gekiryuStartTime: buf.readUInt16LE(0x11),
    gekiryuReuseTime: buf.readUInt16LE(0x13),
    fortHpS: buf.readUInt16LE(0x15),
    fortHpL: buf.readUInt16LE(0x17),
  };
}

export function serializeQuestPlus(doc) {
  const out = Buffer.alloc(QUEST_PLUS_SIZE, 0);
  out.writeFloatLE(doc.version ?? QUEST_PLUS_VERSION, 0);
  out.writeUInt32LE((doc.count ?? 1) >>> 0, 4);
  out[0x08] = doc.isRail ? 1 : 0;
  out[0x09] = doc.isRailStart ? 1 : 0;
  out.writeUInt16LE(doc.railOpenTime ?? 0, 0x0a);
  out.writeUInt16LE(doc.railStartTime ?? 0, 0x0c);
  out.writeUInt16LE(doc.railReuseTime ?? 0, 0x0e);
  out[0x10] = doc.isGekiryu ? 1 : 0;
  out.writeUInt16LE(doc.gekiryuStartTime ?? 0, 0x11);
  out.writeUInt16LE(doc.gekiryuReuseTime ?? 0, 0x13);
  out.writeUInt16LE(doc.fortHpS ?? 0, 0x15);
  out.writeUInt16LE(doc.fortHpL ?? 0, 0x17);
  return out;
}

// ---- 4. rSetEmMain (`b_mNNemNNN_XX`, 0x2553701d, 32 B) -----------------------------------------

export function parseSetEmMain(input, label = '<setEmMain>') {
  const buf = asBuffer(input);
  if (buf.length !== SET_EM_MAIN_SIZE) {
    throw new Error(`${label}: size ${buf.length} B != expected ${SET_EM_MAIN_SIZE} B`);
  }
  const version = buf.readFloatLE(0);
  if (version !== SET_EM_MAIN_VERSION) {
    throw new Error(`${label}: bad version ${version} (expected ${SET_EM_MAIN_VERSION})`);
  }
  const count = buf.readUInt32LE(4);
  if (count !== 1) {
    throw new Error(`${label}: bad count ${count} (expected 1)`);
  }
  const roundNo = buf.readUInt32LE(0x08);
  const areaNo = buf.readUInt32LE(0x0c);
  const angle = buf.readFloatLE(0x10);
  const posX = buf.readFloatLE(0x14);
  const posY = buf.readFloatLE(0x18);
  const posZ = buf.readFloatLE(0x1c);
  for (const f of [angle, posX, posY, posZ]) {
    if (!Number.isFinite(f)) throw new Error(`${label}: non-finite coordinate float`);
  }
  return { version, count, roundNo, areaNo, angle, posX, posY, posZ };
}

export function serializeSetEmMain(doc) {
  const out = Buffer.alloc(SET_EM_MAIN_SIZE, 0);
  out.writeFloatLE(doc.version ?? SET_EM_MAIN_VERSION, 0);
  out.writeUInt32LE((doc.count ?? 1) >>> 0, 4);
  out.writeUInt32LE((doc.roundNo ?? 0) >>> 0, 0x08);
  out.writeUInt32LE((doc.areaNo ?? 0) >>> 0, 0x0c);
  out.writeFloatLE(doc.angle ?? 0, 0x10);
  out.writeFloatLE(doc.posX ?? 0, 0x14);
  out.writeFloatLE(doc.posY ?? 0, 0x18);
  out.writeFloatLE(doc.posZ ?? 0, 0x1c);
  return out;
}

// ---- 5. rHagi (`hagi_s0..s4`, 0x33a84e14, 346 B) -----------------------------------------------

export function parseHagiExact(input, label = '<hagi>', { strictSum = true, strictHeaderCount = true } = {}) {
  const buf = asBuffer(input);
  if (buf.length !== HAGI_SIZE) {
    throw new Error(`${label}: size ${buf.length} B != expected ${HAGI_SIZE} B`);
  }
  const version = buf.readUInt32LE(0);
  if (version !== HAGI_VERSION) {
    throw new Error(`${label}: bad rHagi version ${hex32(version)} (expected ${hex32(HAGI_VERSION)})`);
  }
  const indexTable = [...buf.subarray(4, HAGI_HEADER_SIZE)]; // 22 bytes: +0x04..+0x19
  const entryCountPlus15 = indexTable[0];

  // Parse all 80 raw 4-byte list slots into contiguous blocks separated by FF FF 00 00.
  const blocks = [];
  const blockByStart = new Map();
  let totalValidEntries = 0;
  let slot = 0;
  while (slot < HAGI_SLOTS) {
    const off = HAGI_HEADER_SIZE + slot * 4;
    const word = buf.readUInt32LE(off);
    if (word === HAGI_TERM_WORD) {
      // Unused tail padding must all be FF FF 00 00 once a table is not active.
      for (let rest = slot; rest < HAGI_SLOTS; rest++) {
        const rw = buf.readUInt32LE(HAGI_HEADER_SIZE + rest * 4);
        if (rw !== HAGI_TERM_WORD) {
          throw new Error(`${label}: non-terminator slot ${rest} (${hex32(rw)}) after empty terminator at slot ${slot}`);
        }
      }
      break;
    }
    const startSlot = slot;
    const entries = [];
    let closed = false;
    while (slot < HAGI_SLOTS) {
      const o = HAGI_HEADER_SIZE + slot * 4;
      const w = buf.readUInt32LE(o);
      slot++;
      if (w === HAGI_TERM_WORD) {
        closed = true;
        break;
      }
      const rate = buf[o];
      const num = buf[o + 1];
      const itemId = buf.readUInt16LE(o + 2);
      if (rate === 0 || rate > 100 || num === 0 || itemId === 0 || itemId === 0xffff) {
        throw new Error(`${label}: bad entry at slot ${slot - 1} {rate=${rate}, num=${num}, itemId=${itemId}}`);
      }
      entries.push({ rate, num, itemId });
      totalValidEntries++;
    }
    if (!closed) {
      throw new Error(`${label}: table starting at slot ${startSlot} missing FF FF 00 00 terminator before EOF`);
    }
    const chanceSum = entries.reduce((acc, e) => acc + e.rate, 0);
    if (strictSum && chanceSum !== 100) {
      throw new Error(`${label}: table at slot ${startSlot} chanceSum ${chanceSum} != 100`);
    }
    const blk = { startSlot, entries, chanceSum };
    blocks.push(blk);
    blockByStart.set(startSlot, blk);
  }

  if (strictHeaderCount && entryCountPlus15 !== totalValidEntries + 15) {
    throw new Error(`${label}: mIndexTable[0]=${entryCountPlus15} != totalValidEntries+15 (${totalValidEntries + 15})`);
  }

  // Resolve mIndexTable[1..21] (+0x05..+0x19) against parsed blocks.
  const referencedStarts = new Set();
  const slottedTables = [];
  for (const meta of HAGI_SLOT_META) {
    const startSlot = indexTable[meta.idx + 1];
    if (startSlot === 0xff) continue;
    const blk = blockByStart.get(startSlot);
    if (!blk) {
      throw new Error(`${label}: mIndexTable[${meta.idx + 1}] (+0x${meta.off.toString(16)}) points to slot ${startSlot}, which is not a valid table start`);
    }
    referencedStarts.add(startSlot);
    slottedTables.push({
      ...meta,
      startSlot,
      entries: blk.entries,
      chanceSum: blk.chanceSum,
    });
  }
  const unreferencedBlocks = blocks.filter((b) => !referencedStarts.has(b.startSlot));

  return {
    version,
    indexTable,
    entryCountPlus15,
    totalValidEntries,
    blocks,
    slottedTables,
    unreferencedBlocks,
  };
}

export function serializeHagiExact(doc) {
  const out = Buffer.alloc(HAGI_SIZE, 0);
  out.writeUInt32LE((doc.version ?? HAGI_VERSION) >>> 0, 0);
  const idxTbl = doc.indexTable;
  if (!Array.isArray(idxTbl) || idxTbl.length !== 22) {
    throw new Error('serializeHagiExact: indexTable must have 22 bytes');
  }
  for (let i = 0; i < 22; i++) out[4 + i] = idxTbl[i] & 0xff;
  // Prefill all 80 list slots with FF FF 00 00 terminator/empty fill.
  for (let s = 0; s < HAGI_SLOTS; s++) {
    out.writeUInt32LE(HAGI_TERM_WORD, HAGI_HEADER_SIZE + s * 4);
  }
  for (const blk of doc.blocks) {
    let cur = blk.startSlot;
    for (const e of blk.entries) {
      if (cur >= HAGI_SLOTS) throw new Error('serializeHagiExact: slot overflow');
      const o = HAGI_HEADER_SIZE + cur * 4;
      out[o] = e.rate & 0xff;
      out[o + 1] = e.num & 0xff;
      out.writeUInt16LE(e.itemId & 0xffff, o + 2);
      cur++;
    }
    if (cur >= HAGI_SLOTS) throw new Error('serializeHagiExact: missing space for terminator');
    out.writeUInt32LE(HAGI_TERM_WORD, HAGI_HEADER_SIZE + cur * 4);
  }
  return out;
}

// ---- 6. rBodyData (`cam_body_data`, 0x1ac7b52d, `BDD\0` v0x20110219) ---------------------------

export function parseCamBodyData(input, label = '<cam_body_data>', opts = {}) {
  const allowEmptySlots = Boolean(opts.allowEmptySlots);
  const buf = asBuffer(input);
  if (buf.length < BDD_HEADER_SIZE) {
    throw new Error(`${label}: buffer too small (${buf.length} B < ${BDD_HEADER_SIZE} B)`);
  }
  const magic = buf.toString('latin1', 0, 4);
  if (magic !== BDD_MAGIC) {
    throw new Error(`${label}: bad magic ${JSON.stringify(magic)} (expected "BDD\\0")`);
  }
  const version = buf.readUInt32LE(4);
  if (version !== BDD_VERSION) {
    throw new Error(`${label}: bad BDD version ${hex32(version)} (expected ${hex32(BDD_VERSION)})`);
  }
  const count = buf.readUInt32LE(8);
  const reserved = buf.readUInt32LE(12);
  const expected = BDD_HEADER_SIZE + (count + 1) * BDD_RECORD_SIZE;
  if (buf.length !== expected) {
    throw new Error(`${label}: size mismatch (${buf.length} B != ${expected} B for ${count} records + sentinel)`);
  }
  const readRec = (o) => {
    const radius = buf.readFloatLE(o + 0x10);
    const p0 = [buf.readFloatLE(o + 0x14), buf.readFloatLE(o + 0x18), buf.readFloatLE(o + 0x1c)];
    const p1 = [buf.readFloatLE(o + 0x20), buf.readFloatLE(o + 0x24), buf.readFloatLE(o + 0x28)];
    for (const f of [radius, ...p0, ...p1]) {
      if (!Number.isFinite(f)) throw new Error(`${label}: non-finite float in record at 0x${o.toString(16)}`);
    }
    const flags = buf.readUInt16LE(o + 0x0a);
    return {
      jointA: buf.readUInt16LE(o + 0x00),
      jointB: buf.readUInt16LE(o + 0x02),
      shapeType: buf[o + 0x04],
      pad05: buf[o + 0x05],
      meatRow: buf[o + 0x06],
      pad07: buf[o + 0x07],
      poolSlot: buf[o + 0x08],
      pad09: buf[o + 0x09],
      flags,
      camActive: (flags & BDD_CAM_EXCLUDE_MASK) === 0 ? 1 : 0,
      subBreakMask: buf.readUInt32LE(o + 0x0c),
      radius,
      p0,
      p1,
    };
  };
  const records = [];
  for (let i = 0; i < count; i++) {
    const rec = readRec(BDD_HEADER_SIZE + i * BDD_RECORD_SIZE);
    if (rec.jointA === 0xffff && !allowEmptySlots) {
      throw new Error(`${label}: premature 0xFFFF sentinel at record ${i} of ${count}`);
    }
    if (rec.radius < 0) {
      throw new Error(`${label}: negative radius ${rec.radius} at record ${i} (layout offset mismatch)`);
    }
    records.push({ index: i, ...rec });
  }
  const sentinel = readRec(BDD_HEADER_SIZE + count * BDD_RECORD_SIZE);
  if (sentinel.jointA !== 0xffff) {
    throw new Error(`${label}: terminal sentinel jointA=${hex16(sentinel.jointA)} != 0xffff`);
  }
  return { magic, version, count, reserved, records, sentinel };
}

export function serializeCamBodyData(doc) {
  const records = doc.records ?? [];
  const out = Buffer.alloc(BDD_HEADER_SIZE + (records.length + 1) * BDD_RECORD_SIZE, 0);
  out.write(doc.magic ?? BDD_MAGIC, 0, 'latin1');
  out.writeUInt32LE((doc.version ?? BDD_VERSION) >>> 0, 4);
  out.writeUInt32LE(records.length >>> 0, 8);
  out.writeUInt32LE((doc.reserved ?? 0) >>> 0, 12);
  const writeRec = (o, r) => {
    out.writeUInt16LE(r.jointA & 0xffff, o + 0x00);
    out.writeUInt16LE(r.jointB & 0xffff, o + 0x02);
    out[o + 0x04] = (r.shapeType ?? 0) & 0xff;
    out[o + 0x05] = (r.pad05 ?? 0) & 0xff;
    out[o + 0x06] = (r.meatRow ?? 0) & 0xff;
    out[o + 0x07] = (r.pad07 ?? 0) & 0xff;
    out[o + 0x08] = (r.poolSlot ?? 0) & 0xff;
    out[o + 0x09] = (r.pad09 ?? 0) & 0xff;
    out.writeUInt16LE((r.flags ?? 0) & 0xffff, o + 0x0a);
    out.writeUInt32LE((r.subBreakMask ?? 0) >>> 0, o + 0x0c);
    out.writeFloatLE(r.radius ?? 0, o + 0x10);
    for (let k = 0; k < 3; k++) out.writeFloatLE(r.p0[k] ?? 0, o + 0x14 + k * 4);
    for (let k = 0; k < 3; k++) out.writeFloatLE(r.p1[k] ?? 0, o + 0x20 + k * 4);
  };
  for (let i = 0; i < records.length; i++) writeRec(BDD_HEADER_SIZE + i * BDD_RECORD_SIZE, records[i]);
  writeRec(BDD_HEADER_SIZE + records.length * BDD_RECORD_SIZE, doc.sentinel ?? {
    jointA: 0xffff, jointB: 0xffff, shapeType: 0, pad05: 0, meatRow: 0, pad07: 0,
    poolSlot: 0, pad09: 0, flags: 0, subBreakMask: 0, p0: [0, 0, 0], p1: [0, 0, 0], radius: 0,
  });
  return out;
}

// ---- Synthetic Positive & Fail-Closed Negative Self-Test (Zero Retail Data) --------------------

export function runSelftest() {
  const results = [];
  const expectThrow = (name, baselineSha, mutantBuf, fn, pattern) => {
    const mutantSha = sha256Hex(mutantBuf);
    assert.notEqual(mutantSha, baselineSha, `${name}: mutant must differ from baseline`);
    assert.throws(() => fn(mutantBuf, name), pattern, `${name}: expected fail-closed throw`);
    results.push(`PASS [NEG] ${name} (mutant=${mutantSha.slice(0, 12)})`);
  };

  // 1. rEnemyNandoData
  const nandoDoc = {
    magic: NANDO_MAGIC,
    version: NANDO_VERSION,
    reserved: 0,
    rows: [
      { raw: [0.1, 0.5, 1.0, 1.0, 1.0, 1.0, 1.0, 1.0] },
      { raw: [4.25, 14.0, 0.7, 3.75, 3.5, 2.8, 2.8, 2.5] },
    ],
  };
  const nandoBuf = serializeEnemyNandoData(nandoDoc);
  const nandoSha = sha256Hex(nandoBuf);
  const nandoParsed = parseEnemyNandoData(nandoBuf, 'synth.nan');
  assert.equal(nandoParsed.count, 2);
  assert.equal(sha256Hex(serializeEnemyNandoData(nandoParsed)), nandoSha);
  results.push(`PASS [POS] rEnemyNandoData roundtrip (${nandoSha.slice(0, 12)})`);
  const nandoBadMagic = Buffer.from(nandoBuf); nandoBadMagic[0] = 0x58;
  expectThrow('nando_bad_magic', nandoSha, nandoBadMagic, parseEnemyNandoData, /bad magic/);
  const nandoBadVer = Buffer.from(nandoBuf); nandoBadVer.writeUInt32LE(0xdeadbeef, 4);
  expectThrow('nando_bad_version', nandoSha, nandoBadVer, parseEnemyNandoData, /bad version/);
  expectThrow('nando_truncated', nandoSha, nandoBuf.subarray(0, nandoBuf.length - 4), parseEnemyNandoData, /size mismatch/);

  // 2. rEmSizeCalcTblElement
  const scaleBuf = Buffer.alloc(SIZE_SCALE_HEADER_SIZE + SIZE_SCALE_ROW_SIZE, 0);
  scaleBuf.writeFloatLE(1.0, 0);
  scaleBuf.writeUInt32LE(1, 4);
  scaleBuf.writeUInt32LE(7, 8);
  scaleBuf.writeFloatLE(1850.0, 12);
  scaleBuf.writeFloatLE(0.88, 16);
  scaleBuf.writeFloatLE(1.15, 20);
  scaleBuf.writeFloatLE(1.23, 24);
  scaleBuf.writeFloatLE(0.90, 28);
  scaleBuf.writeFloatLE(1.12, 32);
  const scaleSha = sha256Hex(scaleBuf);
  const scaleParsed = parseEmSizeScaleData(scaleBuf, 'synth.emsizetbl');
  assert.equal(scaleParsed.rows[0].monsterIndex, 7);
  assert.ok(Math.abs(scaleParsed.rows[0].kingScale - 1.23) < 1e-6);
  results.push(`PASS [POS] rEmSizeCalcTblElement parse (${scaleSha.slice(0, 12)})`);
  const scaleBadVer = Buffer.from(scaleBuf); scaleBadVer.writeFloatLE(2.0, 0);
  expectThrow('size_scale_bad_version', scaleSha, scaleBadVer, parseEmSizeScaleData, /bad version/);
  expectThrow('size_scale_truncated', scaleSha, scaleBuf.subarray(0, scaleBuf.length - 2), parseEmSizeScaleData, /size mismatch/);

  // 3. rQuestPlus
  const qpBuf = serializeQuestPlus({
    isRail: 1, isRailStart: 0, railOpenTime: 90, railStartTime: 0, railReuseTime: 20,
    isGekiryu: 1, gekiryuStartTime: 0, gekiryuReuseTime: 600, fortHpS: 600, fortHpL: 600,
  });
  const qpSha = sha256Hex(qpBuf);
  const qpParsed = parseQuestPlus(qpBuf, 'synth.qp');
  assert.equal(qpParsed.railOpenTime, 90);
  assert.equal(qpParsed.fortHpL, 600);
  assert.equal(sha256Hex(serializeQuestPlus(qpParsed)), qpSha);
  results.push(`PASS [POS] rQuestPlus roundtrip (${qpSha.slice(0, 12)})`);
  const qpBadFlag = Buffer.from(qpBuf); qpBadFlag[0x08] = 2;
  expectThrow('quest_plus_bad_bool', qpSha, qpBadFlag, parseQuestPlus, /non-boolean/);
  expectThrow('quest_plus_truncated', qpSha, qpBuf.subarray(0, 24), parseQuestPlus, /expected 25 B/);

  // 4. rSetEmMain
  const setBuf = serializeSetEmMain({ roundNo: 0, areaNo: 7, angle: -80.0, posX: 800.0, posY: 50.0, posZ: -870.0 });
  const setSha = sha256Hex(setBuf);
  const setParsed = parseSetEmMain(setBuf, 'synth.setem');
  assert.equal(setParsed.areaNo, 7);
  assert.equal(setParsed.angle, -80.0);
  assert.equal(sha256Hex(serializeSetEmMain(setParsed)), setSha);
  results.push(`PASS [POS] rSetEmMain roundtrip (${setSha.slice(0, 12)})`);
  const setBadVer = Buffer.from(setBuf); setBadVer.writeFloatLE(2.0, 0);
  expectThrow('set_em_bad_version', setSha, setBadVer, parseSetEmMain, /bad version/);
  expectThrow('set_em_truncated', setSha, setBuf.subarray(0, 31), parseSetEmMain, /expected 32 B/);

  // 5. rHagi
  const hagiIdx = new Array(22).fill(0xff);
  hagiIdx[0] = 3 + 15; // 3 valid entries + 15 = 18
  hagiIdx[1] = 0;      // +0x05 Body Carve -> slot 0 (2 entries)
  hagiIdx[4] = 3;      // +0x08 Tail Carve -> slot 3 (1 entry)
  const hagiBuf = serializeHagiExact({
    version: HAGI_VERSION,
    indexTable: hagiIdx,
    blocks: [
      { startSlot: 0, entries: [{ rate: 65, num: 1, itemId: 101 }, { rate: 35, num: 2, itemId: 102 }] },
      { startSlot: 3, entries: [{ rate: 100, num: 1, itemId: 103 }] },
    ],
  });
  const hagiSha = sha256Hex(hagiBuf);
  const hagiParsed = parseHagiExact(hagiBuf, 'synth.hagi');
  assert.equal(hagiParsed.totalValidEntries, 3);
  assert.equal(hagiParsed.slottedTables.length, 2);
  assert.equal(sha256Hex(serializeHagiExact(hagiParsed)), hagiSha);
  results.push(`PASS [POS] rHagi roundtrip (${hagiSha.slice(0, 12)})`);
  const hagiBadVer = Buffer.from(hagiBuf); hagiBadVer.writeUInt32LE(0x14120102, 0);
  expectThrow('hagi_bad_version', hagiSha, hagiBadVer, parseHagiExact, /bad rHagi version/);
  const hagiBadHdrCnt = Buffer.from(hagiBuf); hagiBadHdrCnt[4] = 17;
  expectThrow('hagi_bad_count_plus15', hagiSha, hagiBadHdrCnt, parseHagiExact, /totalValidEntries\+15/);
  const hagiBadSum = Buffer.from(hagiBuf); hagiBadSum[HAGI_HEADER_SIZE] = 60;
  expectThrow('hagi_bad_chance_sum', hagiSha, hagiBadSum, parseHagiExact, /chanceSum 95 != 100/);
  const hagiBadPtr = Buffer.from(hagiBuf); hagiBadPtr[5] = 1; // points into middle of block 0
  expectThrow('hagi_bad_index_ptr', hagiSha, hagiBadPtr, parseHagiExact, /not a valid table start/);

  // 6. rBodyData (cam_body_data)
  const bddBuf = serializeCamBodyData({
    records: [
      { jointA: 5, jointB: 6, shapeType: 2, meatRow: 1, poolSlot: 6, flags: 0x0000, subBreakMask: 0x0000, radius: 95.5, p0: [1, 10, -5], p1: [2, 20, -215] },
      { jointA: 12, jointB: 0xffff, shapeType: 0, meatRow: 0, poolSlot: 0, flags: 0x8000, subBreakMask: 0x0001, radius: 60.0, p0: [3, 4, 5], p1: [0, 0, 0] },
    ],
  });
  const bddSha = sha256Hex(bddBuf);
  assert.equal(bddBuf.readFloatLE(BDD_HEADER_SIZE + 0x10), 95.5, 'BDD +0x10 must store radius');
  assert.equal(bddBuf.readFloatLE(BDD_HEADER_SIZE + 0x14), 1.0, 'BDD +0x14 must store p0.x');
  assert.equal(bddBuf.readFloatLE(BDD_HEADER_SIZE + 0x28), -215.0, 'BDD +0x28 must store p1.z');
  const bddParsed = parseCamBodyData(bddBuf, 'synth.cambody');
  assert.equal(bddParsed.count, 2);
  assert.equal(bddParsed.records[0].radius, 95.5);
  assert.equal(bddParsed.records[0].p1[2], -215.0);
  assert.equal(bddParsed.records[0].camActive, 1);
  assert.equal(bddParsed.records[1].camActive, 0);
  assert.equal(sha256Hex(serializeCamBodyData(bddParsed)), bddSha);
  results.push(`PASS [POS] rBodyData(cam_body_data) roundtrip & +0x10 radius layout (${bddSha.slice(0, 12)})`);
  const bddBadMagic = Buffer.from(bddBuf); bddBadMagic[0] = 0x58;
  expectThrow('cambody_bad_magic', bddSha, bddBadMagic, parseCamBodyData, /bad magic/);
  const bddNegRad = Buffer.from(bddBuf); bddNegRad.writeFloatLE(-12.5, BDD_HEADER_SIZE + 0x10);
  expectThrow('cambody_negative_radius', bddSha, bddNegRad, parseCamBodyData, /negative radius/);
  const bddBadSentinel = Buffer.from(bddBuf); bddBadSentinel.writeUInt16LE(0x0001, BDD_HEADER_SIZE + 2 * BDD_RECORD_SIZE);
  expectThrow('cambody_bad_sentinel', bddSha, bddBadSentinel, parseCamBodyData, /terminal sentinel/);
  expectThrow('cambody_truncated', bddSha, bddBuf.subarray(0, bddBuf.length - 4), parseCamBodyData, /size mismatch/);

  // 7. Integration smoke check on read-only MRL & CTC modules
  const mrlFixBuf = buildMrlFixture();
  const mrlParsed = readMrl(mrlFixBuf, 'synth.mrl', { strict: true });
  assert.equal(mrlParsed.materialCount, 1);
  assert.equal(mrlParsed.materials[0].nameHash, nameHash('fixture-mat'));
  const ctcBuf = serializeCtc({
    groups: [{ chainNodeCount: 1, flags: 0, collisionType: 0, gravity: [0, -9.8, 0, 0], damping: 0.1, stiffness: 0.5, drag: 0.1, mass: 1, maxLimit: 1, windScale: 0, windRandom: 0 }],
    nodes: [{ boneId: 202, radius: 5.0 }],
  });
  const ctcParsed = parseCtc(ctcBuf, 'synth.ctc');
  assert.equal(ctcParsed.nodes[0].boneId, 202);
  assert.equal(sha256Hex(serializeCtc(ctcParsed)), sha256Hex(ctcBuf));
  results.push(`PASS [POS] MRL + CTC read-only module integration`);

  for (const line of results) console.log(line);
  console.log(`SELFTEST OK: ${results.length}/${results.length} assertions passed (zero retail data accessed).`);
}

// ---- DB & Reference Helpers --------------------------------------------------------------------

async function loadMhguDb(dbPath) {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(dbPath, { readOnly: true });

  const questsById = new Map();
  for (const q of db.prepare('SELECT * FROM quests').all()) questsById.set(q._id, q);

  const monstersById = new Map();
  for (const m of db.prepare('SELECT * FROM monsters').all()) monstersById.set(m._id, m);

  const itemsById = new Map();
  for (const it of db.prepare('SELECT _id, name FROM items').all()) itemsById.set(it._id, it.name);

  // monster_to_quest keyed by quest_id -> [{monster_id, unstable, hyper}]
  const m2qByQuest = new Map();
  for (const r of db.prepare('SELECT quest_id, monster_id, unstable, hyper FROM monster_to_quest').all()) {
    if (!m2qByQuest.has(r.quest_id)) m2qByQuest.set(r.quest_id, []);
    m2qByQuest.get(r.quest_id).push(r);
  }

  // hunting_rewards grouped by (monster_id, rank, condition) -> sorted fingerprint & rows
  const hrGroups = new Map(); // key = `${monster_id}|${rank}|${condition}`
  for (const r of db.prepare('SELECT monster_id, rank, condition, item_id, stack_size, percentage FROM hunting_rewards').all()) {
    if (r.condition.startsWith('Break') || r.condition.startsWith('Capture') || r.condition.startsWith('Meowster')) continue;
    const key = `${r.monster_id}|${r.rank}|${r.condition}`;
    if (!hrGroups.has(key)) hrGroups.set(key, { monster_id: r.monster_id, rank: r.rank, condition: r.condition, entries: [] });
    hrGroups.get(key).entries.push({ itemId: r.item_id, num: r.stack_size, rate: r.percentage });
  }
  const hrByMonRank = new Map(); // `${monster_id}|${rank}` -> [{condition, fp, entries}]
  for (const g of hrGroups.values()) {
    const fp = g.entries
      .map((e) => `${e.itemId}:${e.num}:${e.rate}`)
      .sort()
      .join('|');
    const mk = `${g.monster_id}|${g.rank}`;
    if (!hrByMonRank.has(mk)) hrByMonRank.set(mk, []);
    hrByMonRank.get(mk).push({ ...g, fp });
  }

  db.close();
  return { questsById, monstersById, itemsById, m2qByQuest, hrByMonRank, hrGroups };
}

function loadKbQuestRef(kbRefPath) {
  const byQuestSlot = new Map();
  const emToNameEn = new Map();
  if (!kbRefPath || !fs.existsSync(kbRefPath)) return { byQuestSlot, emToNameEn };
  const lines = fs.readFileSync(kbRefPath, 'utf8').split(/\r?\n/).filter(Boolean);
  const hdr = lines[0].split('\t');
  const col = (name) => hdr.indexOf(name);
  const iQid = col('quest_id'), iSlot = col('slot'), iEm = col('em_arc'), iName = col('name_en');
  const iHt = col('health_tbl'), iAt = col('atk_tbl'), iOt = col('other_tbl'), iHpR = col('hp_rate'), iAtkR = col('atk_rate');
  for (let i = 1; i < lines.length; i++) {
    const p = lines[i].split('\t');
    const qid = Number(p[iQid]);
    const slot = Number(p[iSlot]);
    byQuestSlot.set(`${qid}|${slot}`, {
      em_arc: p[iEm], name_en: p[iName],
      health_tbl: Number(p[iHt]), atk_tbl: Number(p[iAt]), other_tbl: Number(p[iOt]),
      hp_rate: Number(p[iHpR]), atk_rate: Number(p[iAtkR]),
    });
    if (p[iEm] && p[iName] && !emToNameEn.has(p[iEm])) emToNameEn.set(p[iEm], p[iName]);
  }
  return { byQuestSlot, emToNameEn };
}

function hagiEntriesFingerprint(entries) {
  return entries.map((e) => `${e.itemId}:${e.num}:${e.rate}`).sort().join('|');
}

// ---- Main Runner (`--run`) ---------------------------------------------------------------------

export async function runPipeline(opts = {}) {
  const romfs = opts.romfs;
  const outDir = opts.outDir;
  if (!romfs) throw new Error('Missing RomFS directory: pass --romfs <dir> or set MHGU_ROMFS');
  if (!opts.db) throw new Error('Missing mhgu.db path: pass --db <mhgu.db> or set MHGU_DB');
  if (!outDir) throw new Error('Missing output directory: pass --out-dir <dir> or set MHGU_KB_OUT');
  fs.mkdirSync(outDir, { recursive: true });

  const db = await loadMhguDb(opts.db);
  const kbRef = loadKbQuestRef(opts.kbRef);

  // Step A: Load resident.arc (`em_nando_tbl` & `em_size_scale_data`)
  const resArcPath = path.join(romfs, 'loc', 'arc', 'resident.arc');
  const resBuf = fs.readFileSync(resArcPath);
  const resArc = readArc(resBuf, 'resident.arc');
  const nandoEnt = resArc.entries.find((e) => e.typeHash === TYPE_NANDO_DATA && e.name.includes('em_nando_tbl'));
  assert.ok(nandoEnt, 'em_nando_tbl missing from resident.arc');
  const nandoRaw = inflateEntry(resBuf, nandoEnt, 'resident.arc');
  const nando = parseEnemyNandoData(nandoRaw, nandoEnt.name);
  assert.equal(sha256Hex(serializeEnemyNandoData(nando)), sha256Hex(nandoRaw), 'em_nando_tbl roundtrip mismatch');

  const scaleEnt = resArc.entries.find((e) => e.typeHash === TYPE_SIZE_SCALE && e.name.includes('em_size_scale_data'));
  assert.ok(scaleEnt, 'em_size_scale_data missing from resident.arc');
  const scaleRaw = inflateEntry(resBuf, scaleEnt, 'resident.arc');
  const sizeScale = parseEmSizeScaleData(scaleRaw, scaleEnt.name);
  const sizeScaleByIdx = new Map(sizeScale.rows.map((r) => [r.monsterIndex, r]));

  // Optional: read 137-entry {u32 emKey, u32 monsterIndex} table at VA 0x1597ea4 (flat_off 0x1597fa4, used by 0x50b64)
  const emKeyToSizeScale = new Map();
  if (opts.flat && fs.existsSync(opts.flat)) {
    const flatBuf = fs.readFileSync(opts.flat);
    const tblOff = 0x1597ea4 + 0x100;
    if (tblOff + 137 * 8 <= flatBuf.length) {
      for (let i = 0; i < 137; i++) {
        const emKey = flatBuf.readUInt32LE(tblOff + i * 8);
        const monIdx = flatBuf.readUInt32LE(tblOff + i * 8 + 4);
        const sc = sizeScaleByIdx.get(monIdx);
        if (sc) emKeyToSizeScale.set(emKey, sc);
      }
    }
  }

  // Step B: Load result.arc (`hagi_s0..s4` for byte-exact parity verification)
  const resultArcPath = path.join(romfs, 'loc', 'arc', 'result.arc');
  const resultBuf = fs.readFileSync(resultArcPath);
  const resultArc = readArc(resultBuf, 'result.arc');
  const resultHagiMap = new Map();
  for (const e of resultArc.entries) {
    if (e.typeHash === TYPE_HAGI) {
      resultHagiMap.set(e.name.toLowerCase(), inflateEntry(resultBuf, e, 'result.arc'));
    }
  }

  // Step C: Scan all 94 large monster ARCs (`emNNN_XX.arc`) + 43 small monster ARCs (`ems*.arc`) for dttune base_hp,
  // and simultaneously collect all HAGI, MRL, CTC, SBC, and cam_body_data for the 94 large monsters.
  const enemyDir = path.join(romfs, 'arc', 'enemy');
  const allEnemyFiles = fs.readdirSync(enemyDir).filter((f) => f.endsWith('.arc')).sort();
  const largeEnemyFiles = allEnemyFiles.filter((f) => /^em\d{3}_\d{2}\.arc$/i.test(f));
  const smallEnemyFiles = allEnemyFiles.filter((f) => /^ems\d{3}_\d{2}\.arc$/i.test(f));

  const dttuneBaseHp = new Map(); // em_arc -> base_hp
  const largeMonsterData = [];    // per-monster extracted HAGI / MRL / CTC / SBC / cam_body_data

  // Small monsters: just base_hp if needed
  for (const fname of smallEnemyFiles) {
    const em = fname.replace(/\.arc$/i, '');
    const buf = fs.readFileSync(path.join(enemyDir, fname));
    const arc = readArc(buf, fname);
    const dtEnt = arc.entries.find((e) => e.typeHash === TYPE_DTTUNE);
    if (dtEnt) {
      const dt = inflateEntry(buf, dtEnt, fname);
      if (dt.length >= 0x3c && dt.toString('latin1', 0, 4) === 'DTT\0') {
        dttuneBaseHp.set(em, dt.readUInt32LE(0x38));
      }
    }
  }

  const mrlStats = { total: 0, enemyMrls: 0, enemyMats: 0, enemyMatsResolved: 0, effectMrls: 0, angryMats: 0 };
  const ctcStats = { files: 0, monsters: 0, roundtripOk: 0 };
  const sbcStats = { files: 0, monsters: 0, roundtripOk: 0 };
  const camStats = { files: 0, records: 0, activeRecords: 0, roundtripOk: 0 };
  const hagiStats = { totalFiles: 0, resultArcExact: 0, roundtripOk: 0, unreferencedBlocks: 0, emptyTierFiles: 0 };

  for (const fname of largeEnemyFiles) {
    const em = fname.replace(/\.arc$/i, '');
    const mMatch = /^em(\d{3})_(\d{2})$/i.exec(em);
    const emId = Number(mMatch[1]);
    const variant = Number(mMatch[2]);
    const emKey = (variant << 8) | emId;

    const buf = fs.readFileSync(path.join(enemyDir, fname));
    const arc = readArc(buf, fname);

    // dttune base_hp
    const dtEnt = arc.entries.find((e) => e.typeHash === TYPE_DTTUNE && e.name.toLowerCase().includes(em.toLowerCase()))
      ?? arc.entries.find((e) => e.typeHash === TYPE_DTTUNE);
    if (dtEnt) {
      const dt = inflateEntry(buf, dtEnt, fname);
      if (dt.length >= 0x3c && dt.toString('latin1', 0, 4) === 'DTT\0') {
        dttuneBaseHp.set(em, dt.readUInt32LE(0x38));
      }
    }

    // MOD material name hash dictionary (sibling .mod per path + all .mod in arc)
    const modNameByPath = new Map();
    const arcModHashToName = new Map();
    for (const e of arc.entries) {
      if (e.typeHash !== TYPE_MOD) continue;
      if (!e.name.toLowerCase().startsWith('enemy\\')) continue;
      const modBuf = inflateEntry(buf, e, fname);
      const mod = readMod(modBuf, `${fname}::${e.name}`);
      const map = new Map();
      for (const mname of mod.materials) {
        const h = nameHash(mname);
        map.set(h, mname);
        if (!arcModHashToName.has(h)) arcModHashToName.set(h, mname);
      }
      modNameByPath.set(e.name.toLowerCase(), map);
    }

    // MRLs
    const enemyMrlRows = [];
    let effectMrlCount = 0;
    const effectShaderSet = new Set();
    for (const e of arc.entries) {
      if (e.typeHash !== TYPE_MRL) continue;
      const mrlBuf = inflateEntry(buf, e, fname);
      const mrl = readMrl(mrlBuf, `${fname}::${e.name}`, { strict: true });
      mrlStats.total++;
      if (e.name.toLowerCase().startsWith('enemy\\')) {
        mrlStats.enemyMrls++;
        const exactModMap = modNameByPath.get(e.name.toLowerCase());
        for (const mat of mrl.materials) {
          mrlStats.enemyMats++;
          const resolvedName = exactModMap?.get(mat.nameHash) ?? arcModHashToName.get(mat.nameHash) ?? '';
          if (resolvedName) mrlStats.enemyMatsResolved++;
          const texSlots = mat.slots.map((s) => `${hex32(s.slotHash)}=${s.path ?? 'null'}`).join(';');
          const cboHead = mat.cbo.slice(0, 2).map((c) => `${hex32(c.hash)}[${c.values.slice(0, 4).map((v) => fmtFloat(v, 3)).join(',')}]`).join(';');
          const isAngry = (mat.shaderHash === 0xd3b1d18e)
            || /angry|ikari|rage|aura|glow|fire|lava|magma|elec|thunder|ice|eye|emissive|bloom|heat/i.test(resolvedName)
            || /angry|ikari|rage|glow|emissive/i.test(texSlots) ? 1 : 0;
          if (isAngry) mrlStats.angryMats++;
          enemyMrlRows.push({
            memberPath: e.name,
            matIdx: mat.index,
            matName: resolvedName,
            matResolved: resolvedName ? 1 : 0,
            nameHash: hex32(mat.nameHash),
            shaderHash: hex32(mat.shaderHash),
            isAngry,
            flags24: hex32(mat.flags24),
            flags28: hex32(mat.flags28),
            entryCount: mat.entryCount,
            cboCount: mat.cbo.length,
            cboHead,
            texSlotCount: mat.slots.length,
            texSlots,
          });
        }
      } else {
        effectMrlCount++;
        mrlStats.effectMrls++;
        for (const mat of mrl.materials) effectShaderSet.add(hex32(mat.shaderHash));
      }
    }

    // CTCs
    const ctcRows = [];
    for (const e of arc.entries) {
      if (e.typeHash !== TYPE_CTC) continue;
      const ctcBuf = inflateEntry(buf, e, fname);
      const ctc = parseCtc(ctcBuf, `${fname}::${e.name}`);
      assert.equal(sha256Hex(serializeCtc(ctc)), sha256Hex(ctcBuf), `CTC roundtrip mismatch ${fname}::${e.name}`);
      ctcStats.files++;
      ctcStats.roundtripOk++;
      ctcRows.push({
        memberPath: e.name,
        groups: ctc.groupCount,
        nodes: ctc.nodeCount,
        bones: ctc.nodes.map((n) => n.boneId).join(','),
      });
    }
    if (ctcRows.length > 0) ctcStats.monsters++;

    // SBCs
    const sbcRows = [];
    for (const e of arc.entries) {
      if (e.typeHash !== TYPE_SBC) continue;
      const sbcBuf = inflateEntry(buf, e, fname);
      const sbc = parseSbc(sbcBuf, `${fname}::${e.name}`);
      assert.equal(sha256Hex(serializeSbc(sbc)), sha256Hex(sbcBuf), `SBC roundtrip mismatch ${fname}::${e.name}`);
      sbcStats.files++;
      sbcStats.roundtripOk++;
      sbcRows.push({
        memberPath: e.name,
        groups: sbc.groupCount,
        faces: sbc.faceCount,
        verts: sbc.vertexCount,
        links: sbc.linkCount,
      });
    }
    if (sbcRows.length > 0) sbcStats.monsters++;

    // cam_body_data
    const camRows = [];
    for (const e of arc.entries) {
      if (e.typeHash !== TYPE_BODYDATA) continue;
      if (!e.name.toLowerCase().includes('cam_body_data\\') && !e.name.toLowerCase().includes('cambodydata')) continue;
      const camBuf = inflateEntry(buf, e, fname);
      const cam = parseCamBodyData(camBuf, `${fname}::${e.name}`);
      assert.equal(sha256Hex(serializeCamBodyData(cam)), sha256Hex(camBuf), `cam_body_data roundtrip mismatch ${fname}::${e.name}`);
      camStats.files++;
      camStats.roundtripOk++;
      camStats.records += cam.records.length;
      for (const r of cam.records) {
        if (r.camActive) camStats.activeRecords++;
        camRows.push({ memberPath: e.name, total: cam.count, ...r });
      }
    }

    // HAGI s0..s4
    const hagiBySlot = new Map();
    for (const e of arc.entries) {
      if (e.typeHash !== TYPE_HAGI) continue;
      const sm = /hagi_(s[0-4])_/i.exec(e.name);
      assert.ok(sm, `unexpected HAGI member name ${e.name}`);
      const slotName = sm[1].toLowerCase();
      const raw = inflateEntry(buf, e, fname);
      const parsed = parseHagiExact(raw, `${fname}::${e.name}`, { strictSum: true, strictHeaderCount: true });
      const rt = serializeHagiExact(parsed);
      const rtExact = Buffer.compare(raw, rt) === 0 ? 1 : 0;
      assert.equal(rtExact, 1, `HAGI roundtrip mismatch ${fname}::${e.name}`);
      const resRaw = resultHagiMap.get(e.name.toLowerCase());
      const resExact = resRaw && Buffer.compare(raw, resRaw) === 0 ? 1 : 0;
      hagiStats.totalFiles++;
      if (resExact) hagiStats.resultArcExact++;
      if (rtExact) hagiStats.roundtripOk++;
      hagiStats.unreferencedBlocks += parsed.unreferencedBlocks.length;
      if (parsed.slottedTables.length === 0) hagiStats.emptyTierFiles++;
      hagiBySlot.set(slotName, { memberPath: e.name, parsed, rtExact, resExact });
    }

    largeMonsterData.push({
      em, emId, variant, emKey,
      baseHp: dttuneBaseHp.get(em) ?? null,
      enemyMrlRows, effectMrlCount, effectShaderCount: effectShaderSet.size,
      ctcRows, sbcRows, camRows, hagiBySlot,
    });
  }

  // Step D: Parse ALL 1,857 quest ARCs in loc\arc\quest\
  const questDir = path.join(romfs, 'loc', 'arc', 'quest');
  const allQuestArcFiles = fs.readdirSync(questDir).filter((f) => f.endsWith('.arc')).sort();
  const qArcFiles = allQuestArcFiles.filter((f) => /^q\d+\.arc$/i.test(f));
  const aggArcFiles = allQuestArcFiles.filter((f) => !/^q\d+\.arc$/i.test(f));

  const parsedQuests = [];
  const missingQdArcs = [];
  const qIdsInQArcs = new Set();
  const questPlusStats = { total: 0, nonZero: 0, uniquePresets: new Map() };
  const setEmStats = { totalParsed: 0, resolvedSlots: 0, missingSlots: 0 };

  for (const fname of qArcFiles) {
    const buf = fs.readFileSync(path.join(questDir, fname));
    const arc = readArc(buf, fname);
    const qdEnt = arc.entries.find((e) => e.typeHash === TYPE_QUEST_DATA);
    const qlEnt = arc.entries.find((e) => e.typeHash === TYPE_QUEST_LINK);
    const qpEnt = arc.entries.find((e) => e.typeHash === TYPE_QUEST_PLUS);
    if (!qdEnt) {
      missingQdArcs.push(fname);
      continue;
    }
    const qdRaw = inflateEntry(buf, qdEnt, fname);
    const { record } = parseQuestExt(qdRaw, `${fname}::${qdEnt.name}`);
    qIdsInQArcs.add(record.Id);

    const link = qlEnt ? parseQuestLink(inflateEntry(buf, qlEnt, fname), `${fname}::${qlEnt.name}`) : null;

    // Parse questPlus
    let qp = null;
    if (qpEnt) {
      const qpRaw = inflateEntry(buf, qpEnt, fname);
      qp = parseQuestPlus(qpRaw, `${fname}::${qpEnt.name}`);
      assert.equal(sha256Hex(serializeQuestPlus(qp)), sha256Hex(qpRaw), `questPlus roundtrip mismatch ${fname}`);
      questPlusStats.total++;
      const isNonZero = qp.isRail || qp.isRailStart || qp.railOpenTime || qp.railStartTime || qp.railReuseTime
        || qp.isGekiryu || qp.gekiryuStartTime || qp.gekiryuReuseTime || qp.fortHpS || qp.fortHpL;
      if (isNonZero) {
        questPlusStats.nonZero++;
        const pkey = qpRaw.subarray(8).toString('hex');
        if (!questPlusStats.uniquePresets.has(pkey)) {
          questPlusStats.uniquePresets.set(pkey, { name: path.win32.basename(qpEnt.name), qp, count: 0, samples: [] });
        }
        const st = questPlusStats.uniquePresets.get(pkey);
        st.count++;
        if (st.samples.length < 4) st.samples.push(fname);
      }
    }

    // Parse all setEmMain entries in this quest ARC, keyed by lowercase basename
    const setEmByName = new Map();
    for (const e of arc.entries) {
      if (e.typeHash !== TYPE_SET_EM_MAIN) continue;
      const sRaw = inflateEntry(buf, e, fname);
      const s = parseSetEmMain(sRaw, `${fname}::${e.name}`);
      assert.equal(sha256Hex(serializeSetEmMain(s)), sha256Hex(sRaw), `setEmMain roundtrip mismatch ${fname}::${e.name}`);
      setEmStats.totalParsed++;
      const bn = e.name.split('\\').pop().toLowerCase();
      setEmByName.set(bn, s);
    }

    parsedQuests.push({ fname, record, link, qp, setEmByName });
  }

  // Verify aggregate quest ARCs (gq.arc, gq2.arc, vq.arc) add 0 unseen quest IDs
  const aggAudit = [];
  for (const fname of aggArcFiles) {
    const buf = fs.readFileSync(path.join(questDir, fname));
    const arc = readArc(buf, fname);
    let qdCnt = 0, unseen = 0;
    for (const e of arc.entries) {
      if (e.typeHash !== TYPE_QUEST_DATA) continue;
      qdCnt++;
      const { record } = parseQuestExt(inflateEntry(buf, e, fname), `${fname}::${e.name}`);
      if (!qIdsInQArcs.has(record.Id)) unseen++;
    }
    aggAudit.push({ fname, entries: arc.count, qdCnt, unseen });
  }

  // Step E: Auto-derive exact `em_arc <-> mhgu.db monsters._id` mapping from single-monster quests & HAGI fingerprints!
  const emToDbMonId = new Map();
  const dbMonIdToEm = new Map();
  const voteCounts = new Map(); // `${em}|${dbMonId}` -> count
  for (const pq of parsedQuests) {
    const active = pq.record.Monsters.filter((m) => m.Id !== 0);
    const uniqEms = [...new Set(active.map((m) => decodeEmId(m.Id).emArc))];
    const m2q = db.m2qByQuest.get(pq.record.Id) ?? [];
    const uniqDb = [...new Set(m2q.map((r) => r.monster_id))];
    if (uniqEms.length === 1 && uniqDb.length === 1) {
      const k = `${uniqEms[0]}|${uniqDb[0]}`;
      voteCounts.set(k, (voteCounts.get(k) ?? 0) + 1);
    }
  }
  // Assign highest-vote consistent matches verified by base_hp
  const votesByEm = new Map();
  for (const [k, cnt] of voteCounts.entries()) {
    const [em, dbIdStr] = k.split('|');
    const dbId = Number(dbIdStr);
    if (!votesByEm.has(em)) votesByEm.set(em, []);
    votesByEm.get(em).push({ dbId, cnt });
  }
  for (const [em, list] of votesByEm.entries()) {
    list.sort((a, b) => b.cnt - a.cnt);
    const best = list[0];
    emToDbMonId.set(em, best.dbId);
    dbMonIdToEm.set(best.dbId, em);
  }
  // Fill any remaining large monsters via unique HAGI G/HR/LR fingerprint match against mhgu.db hunting_rewards
  for (const md of largeMonsterData) {
    if (emToDbMonId.has(md.em)) continue;
    const candidates = new Map();
    for (const rankInfo of HAGI_RANK_META) {
      if (!rankInfo.dbRank) continue;
      const h = md.hagiBySlot.get(rankInfo.slot);
      if (!h) continue;
      for (const st of h.parsed.slottedTables) {
        const fp = hagiEntriesFingerprint(st.entries);
        for (const [mk, grpList] of db.hrByMonRank.entries()) {
          const [midStr, rk] = mk.split('|');
          if (rk !== rankInfo.dbRank) continue;
          const mid = Number(midStr);
          if (dbMonIdToEm.has(mid)) continue;
          if (grpList.some((g) => g.fp === fp)) {
            candidates.set(mid, (candidates.get(mid) ?? 0) + 1);
          }
        }
      }
    }
    if (candidates.size > 0) {
      const sorted = [...candidates.entries()].sort((a, b) => b[1] - a[1]);
      // Require base_hp match when available to prevent em087_00 stealing em088_00
      const best = sorted.find(([mid]) => db.monstersById.get(mid)?.base_hp === md.baseHp) ?? null;
      if (best) {
        emToDbMonId.set(md.em, best[0]);
        dbMonIdToEm.set(best[0], md.em);
      }
    }
  }

  // Helper for English name
  const getMonNameEn = (emArc) => {
    const dbId = emToDbMonId.get(emArc);
    if (dbId && db.monstersById.has(dbId)) return db.monstersById.get(dbId).name;
    if (kbRef.emToNameEn.has(emArc)) return kbRef.emToNameEn.get(emArc);
    return '';
  };

  // ---- Emit TSV 1: gu-quest-monster-scaling-all.tsv --------------------------------------------
  const tsv1Cols = [
    'quest_id', 'quest_arc', 'level', 'rank', 'enemy_level', 'quest_type', 'quest_sub_type', 'carve_level',
    'map', 'map_base', 'map_night', 'time_limit', 'faints', 'db_hub', 'db_rank', 'db_stars', 'db_name', 'db_goal',
    'slot', 'monster_id', 'em_id', 'variant', 'em_arc', 'db_monster_id', 'mon_name_en',
    'mon_sub_type', 'aura_type', 'is_hyper_aura', 'db_hyper', 'db_unstable', 'restore', 'difficulty', 'hp_wave_count',
    'dttune_base_hp', 'db_base_hp', 'health_tbl', 'hp_mult', 'est_hp', 'hp_wave_min', 'hp_wave_max',
    'atk_tbl', 'atk_mult', 'other_tbl', 'def_mult', 'stagger_mult', 'exhaust_mult', 'dizzy_mult', 'mount_mult', 'status_mult',
    'size_pct', 'size_tbl', 'true_size_cm', 'small_crown_scale', 'big_crown_scale', 'king_crown_scale', 'quest_size_min', 'quest_size_max', 'stamina_tbl',
    'boss_set_name', 'spawn_round', 'spawn_area', 'spawn_angle', 'spawn_x', 'spawn_y', 'spawn_z',
    'plus_name', 'is_rail', 'is_rail_start', 'rail_open_time', 'rail_start_time', 'rail_reuse_time',
    'is_gekiryu', 'gekiryu_start_time', 'gekiryu_reuse_time', 'fort_hp_s', 'fort_hp_l',
  ];
  const tsv1Lines = [tsv1Cols.join('\t')];
  let totalBossSlots = 0;
  let sizeScaleResolved = 0;
  let dbQuestMatched = 0;
  let dbQuestFieldMismatches = 0;
  let kbRefMatched = 0;
  let kbRefMismatches = 0;
  const deviantRows = []; // Level 111..116 (G1..G5 & EX) primary Deviant slots

  for (const pq of parsedQuests) {
    const rec = pq.record;
    const dbQ = db.questsById.get(rec.Id) ?? null;
    if (dbQ) {
      dbQuestMatched++;
      if (dbQ.time_limit !== rec.QuestTime || dbQ.fee !== rec.Fee || dbQ.reward !== rec.Reward) {
        dbQuestFieldMismatches++;
      }
    }
    const m2qList = db.m2qByQuest.get(rec.Id) ?? [];
    const night = rec.Map >= 100 ? 1 : 0;
    const mapBase = night ? rec.Map - 100 : rec.Map;
    const plusName = pq.link?.plus ?? '';

    for (let slot = 0; slot < rec.Monsters.length; slot++) {
      const m = rec.Monsters[slot];
      if (m.Id === 0) continue;
      totalBossSlots++;

      const { emId, variant, emArc } = decodeEmId(m.Id);
      const dbMonId = emToDbMonId.get(emArc) ?? null;
      const dbMon = dbMonId ? db.monstersById.get(dbMonId) : null;
      const monNameEn = getMonNameEn(emArc);
      const baseHp = dttuneBaseHp.get(emArc) ?? null;

      // Match m2q entry for db_hyper / db_unstable
      const m2qMatch = dbMonId ? m2qList.find((r) => r.monster_id === dbMonId) : null;
      const dbHyper = m2qMatch ? (m2qMatch.hyper ? 1 : 0) : '';
      const dbUnstable = m2qMatch ? (m2qMatch.unstable === 'yes' || m2qMatch.unstable === '1' ? 1 : 0) : '';

      // Lookup nando rows (clamped to count - 1 = 140 per main 1.4.0 0xbab14..0xbab18)
      const clampIdx = (idx) => Math.max(0, Math.min(nando.count - 1, idx));
      const hpRow = nando.rows[clampIdx(m.HealthTbl)];
      const atkRow = nando.rows[clampIdx(m.AtkTbl)];
      const othRow = nando.rows[clampIdx(m.OtherTbl)];

      const hpMult = hpRow.hp;
      const atkMult = atkRow.atk;
      const defMult = othRow.def;
      const staggerMult = othRow.stagger;
      const exhaustMult = othRow.exhaust;
      const dizzyMult = othRow.dizzy;
      const mountMult = othRow.mount;
      const statusMult = othRow.status;
      const sc = emKeyToSizeScale.get(m.Id) ?? null;
      if (sc) sizeScaleResolved++;

      const waveHalf = m.Difficulty; // 0 -> 1 wave, 1 -> 3 waves, 2 -> 5 waves
      const waveCount = waveHalf * 2 + 1;
      const hpRowMin = nando.rows[clampIdx(m.HealthTbl - waveHalf)];
      const hpRowMax = nando.rows[clampIdx(m.HealthTbl + waveHalf)];
      const estHp = baseHp !== null ? Math.round(baseHp * hpMult) : '';
      const hpWaveMin = baseHp !== null ? Math.round(baseHp * hpRowMin.hp) : '';
      const hpWaveMax = baseHp !== null ? Math.round(baseHp * hpRowMax.hp) : '';

      // KB reference cross-check
      const kbRow = kbRef.byQuestSlot.get(`${rec.Id}|${slot}`);
      if (kbRow) {
        kbRefMatched++;
        if (kbRow.health_tbl !== m.HealthTbl || kbRow.atk_tbl !== m.AtkTbl || kbRow.other_tbl !== m.OtherTbl
          || Math.abs(kbRow.hp_rate - hpMult) > 1e-4 || Math.abs(kbRow.atk_rate - atkMult) > 1e-4) {
          kbRefMismatches++;
        }
      }

      // setEmMain spawn coordinates
      const bossSetName = pq.link?.bossSet?.[slot] ?? '';
      const spawn = bossSetName ? pq.setEmByName.get(bossSetName.toLowerCase()) ?? null : null;
      if (spawn) setEmStats.resolvedSlots++;
      else setEmStats.missingSlots++;

      const qp = pq.qp;
      const rowObj = {
        quest_id: String(rec.Id).padStart(7, '0'),
        quest_arc: pq.fname,
        level: rec.Level,
        rank: levelRank(rec.Level),
        enemy_level: rec.EnemyLevel,
        quest_type: TYPE_NAMES[rec.Type] ?? rec.Type,
        quest_sub_type: SUBTYPE_NAMES[rec.SubType] ?? rec.SubType,
        carve_level: rec.CarveLevel,
        map: rec.Map,
        map_base: mapBase,
        map_night: night,
        time_limit: rec.QuestTime,
        faints: rec.Faints,
        db_hub: dbQ?.hub ?? '',
        db_rank: dbQ?.rank ?? '',
        db_stars: dbQ?.stars ?? '',
        db_name: dbQ?.name ?? '',
        db_goal: dbQ?.goal ?? '',
        slot,
        monster_id: m.Id,
        em_id: emId,
        variant,
        em_arc: emArc,
        db_monster_id: dbMonId ?? '',
        mon_name_en: monNameEn,
        mon_sub_type: m.SubType,
        aura_type: m.AuraType,
        is_hyper_aura: m.AuraType === 1 ? 1 : 0,
        db_hyper: dbHyper,
        db_unstable: dbUnstable,
        restore: m.Restore,
        difficulty: m.Difficulty,
        hp_wave_count: waveCount,
        dttune_base_hp: baseHp ?? '',
        db_base_hp: dbMon?.base_hp ?? '',
        health_tbl: m.HealthTbl,
        hp_mult: fmtFloat(hpMult, 3),
        est_hp: estHp,
        hp_wave_min: hpWaveMin,
        hp_wave_max: hpWaveMax,
        atk_tbl: m.AtkTbl,
        atk_mult: fmtFloat(atkMult, 3),
        other_tbl: m.OtherTbl,
        def_mult: fmtFloat(defMult, 3),
        stagger_mult: fmtFloat(staggerMult, 3),
        exhaust_mult: fmtFloat(exhaustMult, 3),
        dizzy_mult: fmtFloat(dizzyMult, 3),
        mount_mult: fmtFloat(mountMult, 3),
        status_mult: fmtFloat(statusMult, 3),
        size_pct: m.Size,
        size_tbl: m.SizeTbl,
        true_size_cm: sc ? fmtFloat(sc.trueSize, 2) : '',
        small_crown_scale: sc ? fmtFloat(sc.smallScale, 3) : '',
        big_crown_scale: sc ? fmtFloat(sc.bigScale, 3) : '',
        king_crown_scale: sc ? fmtFloat(sc.kingScale, 3) : '',
        quest_size_min: sc ? fmtFloat(sc.questSizeMin, 3) : '',
        quest_size_max: sc ? fmtFloat(sc.questSizeMax, 3) : '',
        stamina_tbl: m.StaminaTbl,
        boss_set_name: bossSetName,
        spawn_round: spawn ? spawn.roundNo : '',
        spawn_area: spawn ? spawn.areaNo : '',
        spawn_angle: spawn ? fmtFloat(spawn.angle, 2) : '',
        spawn_x: spawn ? fmtFloat(spawn.posX, 2) : '',
        spawn_y: spawn ? fmtFloat(spawn.posY, 2) : '',
        spawn_z: spawn ? fmtFloat(spawn.posZ, 2) : '',
        plus_name: plusName,
        is_rail: qp ? qp.isRail : '',
        is_rail_start: qp ? qp.isRailStart : '',
        rail_open_time: qp ? qp.railOpenTime : '',
        rail_start_time: qp ? qp.railStartTime : '',
        rail_reuse_time: qp ? qp.railReuseTime : '',
        is_gekiryu: qp ? qp.isGekiryu : '',
        gekiryu_start_time: qp ? qp.gekiryuStartTime : '',
        gekiryu_reuse_time: qp ? qp.gekiryuReuseTime : '',
        fort_hp_s: qp ? qp.fortHpS : '',
        fort_hp_l: qp ? qp.fortHpL : '',
      };
      tsv1Lines.push(tsv1Cols.map((c) => tsvCell(rowObj[c])).join('\t'));

      // Collect 18 Deviants G1..G5 & EX (Level 111..116, permit quests) where monster is a Deviant (variant === 4)
      if (rec.Level >= 111 && rec.Level <= 116 && variant === 4) {
        deviantRows.push(rowObj);
      }
    }
  }

  const tsv1Path = path.join(outDir, 'gu-quest-monster-scaling-all.tsv');
  fs.writeFileSync(tsv1Path, tsv1Lines.join('\n') + '\n', 'utf8');

  // ---- Emit TSV 2: gu-hagi-carves-all.tsv ------------------------------------------------------
  const tsv2Cols = [
    'em', 'em_id', 'variant', 'em_key', 'db_monster_id', 'mon_name_en',
    'rank_slot', 'carve_level', 'rank_label', 'hdr_version', 'hdr_entry_count_plus15',
    'hdr_byte_off', 'hdr_slot_idx', 'group_id', 'group_name', 'sub_slot', 'consumer_va',
    'start_slot', 'entry_count', 'chance_sum', 'entries_compact',
    'result_arc_exact', 'roundtrip_exact', 'db_match_status', 'db_matched_condition', 'db_rank',
  ];
  const tsv2Lines = [tsv2Cols.join('\t')];

  // Track bidirectional mhgu.db hunting_rewards coverage for large monsters
  const dbLargeMonsterIds = new Set([...emToDbMonId.values()]);
  // Special case: em087_00 (Ahtal-Neset mech) shares Ahtal-Ka's db monster_id (em088_00) for Neset Carve/Shiny/Gather
  const em088DbId = emToDbMonId.get('em088_00') ?? null;

  const matchedDbKeys = new Set();
  const hagiDbStats = {
    s1: { total: 0, matched: 0, placeholder: 0, unmatchedInDb: 0 },
    s2: { total: 0, matched: 0, placeholder: 0, unmatchedInDb: 0 },
    s4: { total: 0, matched: 0, placeholder: 0, unmatchedInDb: 0 },
    s0: { total: 0 },
    s3: { total: 0 },
  };
  const hagiUnmatchedSamples = [];

  for (const md of largeMonsterData) {
    const dbMonId = emToDbMonId.get(md.em) ?? null;
    const lookupDbMonId = dbMonId ?? (md.em === 'em087_00' ? em088DbId : null);
    const monNameEn = getMonNameEn(md.em) || (md.em === 'em087_00' ? 'Ahtal-Neset (Mech)' : '');

    for (const rankInfo of HAGI_RANK_META) {
      const h = md.hagiBySlot.get(rankInfo.slot);
      assert.ok(h, `missing ${rankInfo.slot} in ${md.em}`);
      const p = h.parsed;
      if (p.slottedTables.length === 0) {
        const row = {
          em: md.em, em_id: md.emId, variant: md.variant, em_key: md.emKey,
          db_monster_id: dbMonId ?? '', mon_name_en: monNameEn,
          rank_slot: rankInfo.slot, carve_level: rankInfo.carveLevel, rank_label: rankInfo.rankLabel,
          hdr_version: hex32(p.version), hdr_entry_count_plus15: p.entryCountPlus15,
          hdr_byte_off: '', hdr_slot_idx: '', group_id: '', group_name: 'EMPTY_TIER', sub_slot: '', consumer_va: '',
          start_slot: '', entry_count: 0, chance_sum: 0, entries_compact: '',
          result_arc_exact: h.resExact, roundtrip_exact: h.rtExact,
          db_match_status: 'EMPTY_TIER', db_matched_condition: '', db_rank: rankInfo.dbRank ?? '',
        };
        tsv2Lines.push(tsv2Cols.map((c) => tsvCell(row[c])).join('\t'));
        continue;
      }

      for (const st of p.slottedTables) {
        const compact = st.entries
          .map((e) => `${e.itemId}:${sanitizeAscii(db.itemsById.get(e.itemId) ?? '?')}x${e.num}@${e.rate}%`)
          .join('; ');
        let dbStatus = 'NO_DB_RANK';
        let dbCond = '';
        if (rankInfo.dbRank) {
          hagiDbStats[rankInfo.slot].total++;
          const fp = hagiEntriesFingerprint(st.entries);
          const grpList = lookupDbMonId ? (db.hrByMonRank.get(`${lookupDbMonId}|${rankInfo.dbRank}`) ?? []) : [];
          // Prefer an unclaimed exact fingerprint match; if already claimed (identical tables across slots), still mark MATCH_EXACT
          let hit = grpList.find((g) => g.fp === fp && !matchedDbKeys.has(`${g.monster_id}|${g.rank}|${g.condition}`));
          if (!hit) hit = grpList.find((g) => g.fp === fp);
          if (hit) {
            dbStatus = 'MATCH_EXACT';
            dbCond = hit.condition;
            matchedDbKeys.add(`${hit.monster_id}|${hit.rank}|${hit.condition}`);
            hagiDbStats[rankInfo.slot].matched++;
          } else {
            // Check if this monster even appears in mhgu.db at this rank
            const hasAnyInRank = grpList.length > 0;
            dbStatus = hasAnyInRank ? 'UNMATCHED_IN_DB' : 'UNUSED_RANK_PLACEHOLDER';
            if (hasAnyInRank) hagiDbStats[rankInfo.slot].unmatchedInDb++;
            else hagiDbStats[rankInfo.slot].placeholder++;
            if (hagiUnmatchedSamples.length < 30 && hasAnyInRank) {
              hagiUnmatchedSamples.push(`${md.em} ${rankInfo.slot} +0x${st.off.toString(16)}(${st.groupName}[${st.subSlot}]): ${compact}`);
            }
          }
        } else {
          hagiDbStats[rankInfo.slot].total++;
        }

        const row = {
          em: md.em, em_id: md.emId, variant: md.variant, em_key: md.emKey,
          db_monster_id: dbMonId ?? '', mon_name_en: monNameEn,
          rank_slot: rankInfo.slot, carve_level: rankInfo.carveLevel, rank_label: rankInfo.rankLabel,
          hdr_version: hex32(p.version), hdr_entry_count_plus15: p.entryCountPlus15,
          hdr_byte_off: `0x${st.off.toString(16).padStart(2, '0')}`,
          hdr_slot_idx: st.idx,
          group_id: st.groupId,
          group_name: st.groupName,
          sub_slot: st.subSlot,
          consumer_va: st.consumerVa,
          start_slot: st.startSlot,
          entry_count: st.entries.length,
          chance_sum: st.chanceSum,
          entries_compact: compact,
          result_arc_exact: h.resExact,
          roundtrip_exact: h.rtExact,
          db_match_status: dbStatus,
          db_matched_condition: dbCond,
          db_rank: rankInfo.dbRank ?? '',
        };
        tsv2Lines.push(tsv2Cols.map((c) => tsvCell(row[c])).join('\t'));
      }
    }
  }

  // Reverse direction: how many large-monster carve/shiny/gather tables in mhgu.db were matched by ROMFS hagi?
  let dbLargeHrTotal = 0;
  let dbLargeHrMatched = 0;
  const dbOnlyUnmatched = [];
  for (const [key, g] of db.hrGroups.entries()) {
    if (!dbLargeMonsterIds.has(g.monster_id)) continue;
    dbLargeHrTotal++;
    if (matchedDbKeys.has(key)) {
      dbLargeHrMatched++;
    } else {
      const mName = db.monstersById.get(g.monster_id)?.name ?? g.monster_id;
      dbOnlyUnmatched.push(`${mName} (${g.rank} / ${g.condition})`);
    }
  }

  const tsv2Path = path.join(outDir, 'gu-hagi-carves-all.tsv');
  fs.writeFileSync(tsv2Path, tsv2Lines.join('\n') + '\n', 'utf8');

  // ---- Emit TSV 3: gu-mrl-ctc-cambody-all.tsv --------------------------------------------------
  const tsv3Cols = [
    'em', 'em_id', 'variant', 'mon_name_en', 'asset_kind', 'member_path', 'sub_idx',
    'mat_name', 'mat_name_resolved', 'name_hash', 'shader_hash', 'is_angry_or_emissive',
    'flags24', 'flags28', 'entry_count', 'cbo_count', 'cbo_floats_head', 'tex_slot_count', 'tex_slots',
    'effect_mrl_count', 'ctc_groups', 'ctc_nodes', 'ctc_bones',
    'sbc_groups', 'sbc_faces', 'sbc_verts', 'sbc_links',
    'cambody_total', 'joint_a', 'joint_b', 'shape_type', 'cam_flags', 'cam_active', 'sub_break_mask',
    'radius', 'p0', 'p1',
  ];
  const tsv3Lines = [tsv3Cols.join('\t')];
  const pushTsv3 = (obj) => tsv3Lines.push(tsv3Cols.map((c) => tsvCell(obj[c])).join('\t'));

  for (const md of largeMonsterData) {
    const monNameEn = getMonNameEn(md.em) || (md.em === 'em087_00' ? 'Ahtal-Neset (Mech)' : '');
    const base = { em: md.em, em_id: md.emId, variant: md.variant, mon_name_en: monNameEn, effect_mrl_count: md.effectMrlCount };

    for (const m of md.enemyMrlRows) {
      pushTsv3({
        ...base, asset_kind: 'MRL_MAT', member_path: m.memberPath, sub_idx: m.matIdx,
        mat_name: m.matName, mat_name_resolved: m.matResolved, name_hash: m.nameHash,
        shader_hash: m.shaderHash, is_angry_or_emissive: m.isAngry,
        flags24: m.flags24, flags28: m.flags28, entry_count: m.entryCount,
        cbo_count: m.cboCount, cbo_floats_head: m.cboHead, tex_slot_count: m.texSlotCount, tex_slots: m.texSlots,
      });
    }
    pushTsv3({
      ...base, asset_kind: 'MRL_EFFECT_SUMMARY', member_path: `effect\\base\\* (${md.effectMrlCount} files)`,
      sub_idx: 0, entry_count: md.effectShaderCount,
    });
    for (let i = 0; i < md.ctcRows.length; i++) {
      const c = md.ctcRows[i];
      pushTsv3({
        ...base, asset_kind: 'CTC', member_path: c.memberPath, sub_idx: i,
        ctc_groups: c.groups, ctc_nodes: c.nodes, ctc_bones: c.bones,
      });
    }
    for (let i = 0; i < md.sbcRows.length; i++) {
      const s = md.sbcRows[i];
      pushTsv3({
        ...base, asset_kind: 'SBC', member_path: s.memberPath, sub_idx: i,
        sbc_groups: s.groups, sbc_faces: s.faces, sbc_verts: s.verts, sbc_links: s.links,
      });
    }
    for (const r of md.camRows) {
      pushTsv3({
        ...base, asset_kind: 'CAM_BODY', member_path: r.memberPath, sub_idx: r.index,
        cambody_total: r.total, joint_a: r.jointA, joint_b: r.jointB, shape_type: r.shapeType,
        cam_flags: hex16(r.flags), cam_active: r.camActive, sub_break_mask: hex32(r.subBreakMask),
        radius: fmtFloat(r.radius, 2),
        p0: r.p0.map((v) => fmtFloat(v, 2)).join(','),
        p1: r.p1.map((v) => fmtFloat(v, 2)).join(','),
      });
    }
  }

  const tsv3Path = path.join(outDir, 'gu-mrl-ctc-cambody-all.tsv');
  fs.writeFileSync(tsv3Path, tsv3Lines.join('\n') + '\n', 'utf8');

  // ---- Build Summary Report & 18 Deviants G1..G5 & EX Scaling Table ----------------------------
  const fileInfo = (p) => {
    const b = fs.readFileSync(p);
    const lines = b.toString('utf8').split('\n').length - 1;
    return { path: p, bytes: b.length, lines, sha256: sha256Hex(b) };
  };
  const selfPath = fileURLToPath(import.meta.url);
  const infos = [selfPath, tsv1Path, tsv2Path, tsv3Path].map(fileInfo);

  // Group 18 Deviants G1..G5 & EX
  const devByEm = new Map();
  for (const r of deviantRows) {
    if (!devByEm.has(r.em_arc)) devByEm.set(r.em_arc, []);
    devByEm.get(r.em_arc).push(r);
  }
  const summaryLines = [];
  const sl = (s) => summaryLines.push(s);
  sl('=== TRACK 8 BUILD RUN SUMMARY ===');
  sl(`Quest ARCs scanned: ${allQuestArcFiles.length} total (${qArcFiles.length} q*.arc + ${aggArcFiles.length} aggregate)`);
  sl(`  questData parsed: ${parsedQuests.length} (missing questData: ${missingQdArcs.length} -> ${missingQdArcs.join(', ')})`);
  for (const a of aggAudit) sl(`  aggregate ${a.fname}: entries=${a.entries}, questData=${a.qdCnt}, unseenVsQArcs=${a.unseen}`);
  sl(`  Total active Boss slots emitted: ${totalBossSlots} (em_size_scale_data joined: ${sizeScaleResolved}/${totalBossSlots})`);
  sl(`  mhgu.db quests matched: ${dbQuestMatched}, field mismatches (time/fee/reward): ${dbQuestFieldMismatches}`);
  sl(`  gu-quest-monsters.tsv ref matched: ${kbRefMatched}, scaling mismatches: ${kbRefMismatches}`);
  sl(`  setEmMain parsed: ${setEmStats.totalParsed} files; boss slots resolved=${setEmStats.resolvedSlots}, missing=${setEmStats.missingSlots}`);
  sl(`  questPlus parsed: ${questPlusStats.total}, non-zero=${questPlusStats.nonZero}, unique non-zero presets=${questPlusStats.uniquePresets.size}`);
  for (const [hex, info] of questPlusStats.uniquePresets.entries()) {
    sl(`    ${info.name} (n=${info.count}, e.g. ${info.samples.join(',')}): rail=${info.qp.isRail}/${info.qp.isRailStart} open=${info.qp.railOpenTime} start=${info.qp.railStartTime} reuse=${info.qp.railReuseTime} gekiryu=${info.qp.isGekiryu} start=${info.qp.gekiryuStartTime} reuse=${info.qp.gekiryuReuseTime} fortS=${info.qp.fortHpS} fortL=${info.qp.fortHpL}`);
  }
  sl(`  Large monsters mapped to mhgu.db: ${emToDbMonId.size} / ${largeEnemyFiles.length} (unmapped: ${largeEnemyFiles.map(f=>f.replace(/\.arc$/,'')).filter(e=>!emToDbMonId.has(e)).join(', ')})`);
  const hpDeltas = [];
  for (const md of largeMonsterData) {
    const dbId = emToDbMonId.get(md.em);
    if (!dbId) continue;
    const dbHp = db.monstersById.get(dbId)?.base_hp;
    if (md.baseHp !== dbHp) hpDeltas.push(`${md.em} (${db.monstersById.get(dbId).name}): dttune=${md.baseHp} vs db=${dbHp}`);
  }
  sl(`  dttune base_hp vs mhgu.db monsters.base_hp discrepancies (${hpDeltas.length}/${emToDbMonId.size}):`);
  for (const d of hpDeltas) sl(`    ${d}`);

  sl('\n--- HAGI (94 Large Monsters x s0..s4) ---');
  sl(`  Files: ${hagiStats.totalFiles}, result.arc exact=${hagiStats.resultArcExact}/${hagiStats.totalFiles}, roundtrip exact=${hagiStats.roundtripOk}/${hagiStats.totalFiles}, unreferencedBlocks=${hagiStats.unreferencedBlocks}, emptyTierFiles=${hagiStats.emptyTierFiles}`);
  sl(`  result.arc total HAGI entries: ${resultHagiMap.size} (470 large + ${resultHagiMap.size - 470} small)`);
  sl(`  Forward vs mhgu.db (active/placeholder/unmatchedInDb):`);
  sl(`    s1(LR): matched=${hagiDbStats.s1.matched}, unusedPlaceholder=${hagiDbStats.s1.placeholder}, unmatchedInDb=${hagiDbStats.s1.unmatchedInDb} (total=${hagiDbStats.s1.total})`);
  sl(`    s2(HR): matched=${hagiDbStats.s2.matched}, unusedPlaceholder=${hagiDbStats.s2.placeholder}, unmatchedInDb=${hagiDbStats.s2.unmatchedInDb} (total=${hagiDbStats.s2.total})`);
  sl(`    s4(G):  matched=${hagiDbStats.s4.matched}, unusedPlaceholder=${hagiDbStats.s4.placeholder}, unmatchedInDb=${hagiDbStats.s4.unmatchedInDb} (total=${hagiDbStats.s4.total})`);
  sl(`    s0(LR_INTRO_INTRUDER)=${hagiDbStats.s0.total}, s3(ARENA_SUPPLY)=${hagiDbStats.s3.total}`);
  sl(`  Reverse mhgu.db large-monster non-break/cap tables covered: ${dbLargeHrMatched}/${dbLargeHrTotal}`);
  if (hagiUnmatchedSamples.length) {
    sl(`  Forward UNMATCHED_IN_DB samples (${hagiUnmatchedSamples.length}):`);
    for (const u of hagiUnmatchedSamples) sl(`    ${u}`);
  }
  if (dbOnlyUnmatched.length) {
    sl(`  Reverse DB-only unmatched (${dbOnlyUnmatched.length}):`);
    for (const u of dbOnlyUnmatched.slice(0, 30)) sl(`    ${u}`);
  }

  sl('\n--- MRL / CTC / SBC / CAM_BODY_DATA (94 Large Monsters) ---');
  const shaderHist = new Map();
  let angryShaderD3b1Count = 0;
  for (const md of largeMonsterData) {
    for (const m of md.enemyMrlRows) {
      shaderHist.set(m.shaderHash, (shaderHist.get(m.shaderHash) ?? 0) + 1);
      if (m.shaderHash === '0xd3b1d18e') angryShaderD3b1Count++;
    }
  }
  const topShaders = [...shaderHist.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([h, c]) => `${h}(${c})`).join(', ');
  sl(`  MRL: total=${mrlStats.total}, enemyMrls=${mrlStats.enemyMrls}, enemyMats=${mrlStats.enemyMats}, resolvedNames=${mrlStats.enemyMatsResolved}, angryOrEmissive=${mrlStats.angryMats}, distinctEnemyShaders=${shaderHist.size}, angryOverlayShader_0xd3b1d18e=${angryShaderD3b1Count}, effectMrls=${mrlStats.effectMrls}`);
  sl(`  Top enemy MRL shaderHashes: ${topShaders}`);
  sl(`  CTC: files=${ctcStats.files}, monsters=${ctcStats.monsters}, roundtripOk=${ctcStats.roundtripOk}`);
  sl(`  SBC: files=${sbcStats.files}, monsters=${sbcStats.monsters}, roundtripOk=${sbcStats.roundtripOk}`);
  sl(`  cam_body_data: files=${camStats.files}, records=${camStats.records}, camActive=${camStats.activeRecords}, roundtripOk=${camStats.roundtripOk}`);

  sl(`\n--- 18 DEVIANTS G1..G5 & EX SCALING CURVES (${devByEm.size} Deviants, ${deviantRows.length} boss slots) ---`);
  for (const em of [...devByEm.keys()].sort()) {
    const rows = devByEm.get(em).sort((a, b) => a.level - b.level || a.quest_id.localeCompare(b.quest_id) || a.slot - b.slot);
    const name = rows[0].mon_name_en;
    const baseHp = rows[0].dttune_base_hp;
    sl(`  ${em} ${name} (baseHP=${baseHp}, dbHP=${rows[0].db_base_hp}):`);
    for (const r of rows) {
      sl(`    ${r.rank.padEnd(10)} q${r.quest_id} s${r.slot} HP=${r.hp_mult}x(${r.est_hp},[${r.hp_wave_min}..${r.hp_wave_max}],t${r.health_tbl}) Atk=${r.atk_mult}x(t${r.atk_tbl}) Def=${r.def_mult} Stag=${r.stagger_mult} Exh=${r.exhaust_mult} Diz=${r.dizzy_mult} Mnt=${r.mount_mult} Sta=${r.status_mult}(t${r.other_tbl}) Size=${r.size_pct}%/tbl${r.size_tbl}(true=${r.true_size_cm}cm) Area=${r.spawn_area}(${r.spawn_x},${r.spawn_y},${r.spawn_z},${r.spawn_angle})`);
    }
  }

  sl('\n--- DELIVERABLE FILE HASHES ---');
  for (const inf of infos) {
    sl(`  ${inf.path} | bytes=${inf.bytes} | lines=${inf.lines} | sha256=${inf.sha256}`);
  }

  const summaryText = summaryLines.join('\n') + '\n';
  if (opts.summaryOut) fs.writeFileSync(opts.summaryOut, summaryText, 'utf8');
  console.log(summaryText);
}

// ---- CLI Entry Point ---------------------------------------------------------------------------

const MHGU_REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function resolveQuestRomfsFromEnv(explicit = process.env.MHGU_ROMFS) {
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

const USAGE_TEXT =
  'Usage: node MHGU/tools/mhgu/build-quest-scaling-hagi-mrl-kb.mjs [--selftest] [--run] ' +
  '[--romfs <dir>] [--db <mhgu.db>] [--out-dir <dir>] [--kb-ref <tsv>] [--flat <main.140.flat.bin>] [--summary-out <file>]\n' +
  '  Env: MHGU_ROMFS, MHGU_DB, MHGU_KB_OUT (or MHGU_KB_OUT_DIR), MHGU_KB_QUEST_REF / MHGU_KB_DIR (optional), MHGU_FLAT (optional)';

function parseArgs(argv) {
  const inRepoDb = path.join(MHGU_REPO_ROOT, 'docs', 'data', 'mhgu.db');
  const opts = {
    selftest: false,
    run: false,
    romfs: resolveQuestRomfsFromEnv(),
    db: process.env.MHGU_DB || (fs.existsSync(inRepoDb) ? inRepoDb : null),
    outDir: process.env.MHGU_KB_OUT || process.env.MHGU_KB_OUT_DIR || null,
    kbRef: process.env.MHGU_KB_QUEST_REF || (process.env.MHGU_KB_DIR ? path.join(process.env.MHGU_KB_DIR, 'gu-quest-monsters.tsv') : null),
    flat: process.env.MHGU_FLAT || process.env.MHGU_FLAT_BIN || process.env.FLAT || null,
    summaryOut: null,
  };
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
    else if (a === '--romfs') { opts.romfs = resolveQuestRomfsFromEnv(nextVal(a, i)); i++; }
    else if (a === '--db') { opts.db = nextVal(a, i); i++; }
    else if (a === '--out-dir' || a === '--out') { opts.outDir = nextVal(a, i); i++; }
    else if (a === '--kb-ref') { opts.kbRef = nextVal(a, i); i++; }
    else if (a === '--flat') { opts.flat = nextVal(a, i); i++; }
    else if (a === '--summary-out') { opts.summaryOut = nextVal(a, i); i++; }
    else {
      console.error(`Unknown argument: ${a}\n${USAGE_TEXT}`);
      process.exit(2);
    }
  }
  return opts;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.selftest && !opts.run) {
    console.error(USAGE_TEXT);
    process.exit(2);
  }
  if (opts.selftest) runSelftest();
  if (opts.run) {
    if (!opts.romfs || !opts.db || !opts.outDir) {
      console.error(`ERROR: --run requires --romfs (or MHGU_ROMFS), --db (or MHGU_DB), and --out-dir (or MHGU_KB_OUT).\n${USAGE_TEXT}`);
      process.exit(2);
    }
    await runPipeline(opts);
  }
}
