#!/usr/bin/env node
/**
 * build-monster-rewards-kb.mjs
 *
 * Clean-room MHGU `rBui` (`quest\bui\bui_s0..s4`, typeHash `0x0ab54515`) break & capture
 * settlement reward decoder and knowledge-base extractor (MIT License, zero embedded game data).
 *
 * Format specification (verified against MHGU Switch 1.4.0 `rBui::load` 0x399974,
 * `cBuiData::read` 0x3559c0, `rBui::getData` 0x399b5c, lookup 0x3a38cc..0x3a3920,
 * and `loc/arc/result.arc` members `quest\bui\bui_s0..s4`):
 *   - Container: `loc/arc/result.arc` -> `quest\bui\bui_s0..s4` (zlib-compressed inside ARC, 43,436 B raw)
 *   - Header (8 B): `f32 version` (must equal `2.0`, checked at `0x399990`), `u32 count` (`94`)
 *   - Records (`count × 462 B` = `0x1CE` B; in-memory `cBuiData` = 468 B with 4 B vtable + 2 B pad):
 *       +0x00 u8 emId, +0x01 u8 subId (`u16 emKey = emId | (subId << 8)`)
 *       +0x02 18 × `{ u8 code, u8 entryCount }` (36 B; unused slots = `{0, 0}`)
 *       +0x26 packed reward groups in descriptor order:
 *             `entryCount × { u8 chance, u8 qty, u16 itemId }` + `FF 00 00 00` terminator
 *       rest of 462 B record is zero-padded (capacity = 106 × 4 B slots).
 *   - Code semantics:
 *       `category = Math.floor(code / 10)`:
 *         1 (`10..12`) => Capture (`capture`)
 *         2..6 (`20..62`) => Part Break (`part_break`), `breakRewardSlot = category - 1` (`1..5`),
 *                            matching `dtbparts` Section 0 `(rewardSlot & 0x7F)` (91/94 exact;
 *                            only `em020_00`, `em020_04`, `em087_00` add custom `0x9d458` shell/mech slots).
 *       `tierOffset = code % 10` (`0, 1, 2`):
 *         Normal monsters use `0`; Deviants use `0/1/2` across 3 level bands
 *         (`s1` LR: Lv1-3; `s2` HR: Lv1-4|4-5 / Lv5-8|6-8 / Lv9-10; `s4` G: G1-2 / G3-4 / G5-EX).
 *
 * Usage:
 *   node MHGU/tools/mhgu/build-monster-rewards-kb.mjs --selftest
 *   node MHGU/tools/mhgu/build-monster-rewards-kb.mjs --run [--result-arc <path>] [--out <tsv>] [--db <mhgu.db>] [--kb-dir <dir>]
 *
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readArc, inflateEntry } from './arc.mjs';

const MHGU_REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export const TYPE_BUI = 0x0ab54515;
export const BUI_VERSION = 2.0;
export const BUI_HEADER_SIZE = 8;
export const BUI_RECORD_SIZE = 462; // 0x1ce
export const BUI_MAX_GROUPS = 18;
export const BUI_ENTRIES_OFF = 0x26; // 2 + 18 * 2
export const BUI_ENTRY_SLOTS = (BUI_RECORD_SIZE - BUI_ENTRIES_OFF) / 4; // 106
export const BUI_TERMINATOR = 0x000000ff;

export const BUI_RANKS = Object.freeze([
  { file: 'quest\\bui\\bui_s0', slot: 's0', rank: 'LR_ALT', dbRank: null },
  { file: 'quest\\bui\\bui_s1', slot: 's1', rank: 'LR', dbRank: 'LR' },
  { file: 'quest\\bui\\bui_s2', slot: 's2', rank: 'HR', dbRank: 'HR' },
  { file: 'quest\\bui\\bui_s3', slot: 's3', rank: 'UNUSED_S3', dbRank: null },
  { file: 'quest\\bui\\bui_s4', slot: 's4', rank: 'G', dbRank: 'G' },
]);

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function asBuffer(input) {
  return Buffer.isBuffer(input) ? input : Buffer.from(input);
}

/**
 * Decode an `rBui` group code (`10..62`) into semantic category, break reward slot, and Deviant tier offset.
 */
export function decodeBuiCode(code) {
  if (!Number.isInteger(code) || code < 10 || code > 69) {
    throw new RangeError(`decodeBuiCode: invalid code ${code} (expected 10..69)`);
  }
  const category = Math.floor(code / 10);
  const tierOffset = code % 10;
  if (tierOffset > 2) {
    throw new RangeError(`decodeBuiCode: invalid tierOffset ${tierOffset} in code ${code} (expected 0..2)`);
  }
  const rewardKind = category === 1 ? 'capture' : 'part_break';
  const breakRewardSlot = category === 1 ? 0 : (category - 1);
  return { code, category, rewardKind, breakRewardSlot, tierOffset };
}

/**
 * Parse an MHGU `rBui` (`quest\bui\bui_s0..s4`, 0x0ab54515) binary buffer.
 * Fail-closed on version mismatch (`!= 2.0`), size mismatch, missing `FF 00 00 00` group terminator,
 * entry overflow, invalid code, dirty non-zero padding, or (when `strictSum`) group chance sum != 100.
 */
export function parseBui(input, label = '<bui>', { strictSum = true, strictZeroTail = true } = {}) {
  const buf = asBuffer(input);
  if (buf.length < BUI_HEADER_SIZE) {
    throw new Error(`${label}: buffer too small (${buf.length} B < ${BUI_HEADER_SIZE} B)`);
  }
  const version = buf.readFloatLE(0);
  if (version !== BUI_VERSION) {
    throw new Error(`${label}: bad rBui version ${version} (expected ${BUI_VERSION})`);
  }
  const count = buf.readUInt32LE(4);
  const expectedSize = BUI_HEADER_SIZE + count * BUI_RECORD_SIZE;
  if (buf.length !== expectedSize) {
    throw new Error(`${label}: size mismatch (${buf.length} B != ${expectedSize} B for ${count} records)`);
  }

  const monsters = [];
  for (let i = 0; i < count; i++) {
    const base = BUI_HEADER_SIZE + i * BUI_RECORD_SIZE;
    const emId = buf[base];
    const subId = buf[base + 1];
    const emKey = (subId << 8) | emId;
    const em = `em${String(emId).padStart(3, '0')}_${String(subId).padStart(2, '0')}`;

    const descriptors = [];
    for (let s = 0; s < BUI_MAX_GROUPS; s++) {
      const code = buf[base + 2 + s * 2];
      const entryCount = buf[base + 2 + s * 2 + 1];
      if (code === 0 && entryCount === 0) continue;
      if (code === 0 || entryCount === 0) {
        throw new Error(`${label}: rec[${i}] (${em}) slot[${s}] half-empty descriptor {code=${code}, count=${entryCount}}`);
      }
      descriptors.push({ slotIdx: s, code, entryCount });
    }

    let off = base + BUI_ENTRIES_OFF;
    const recEnd = base + BUI_RECORD_SIZE;
    const groups = [];
    for (const d of descriptors) {
      const needed = (d.entryCount + 1) * 4;
      if (off + needed > recEnd) {
        throw new Error(`${label}: rec[${i}] (${em}) code=${d.code} overflows 462 B record at +0x${(off - base).toString(16)}`);
      }
      const decoded = decodeBuiCode(d.code);
      const entries = [];
      let chanceSum = 0;
      for (let k = 0; k < d.entryCount; k++, off += 4) {
        const chance = buf[off];
        const qty = buf[off + 1];
        const item = buf.readUInt16LE(off + 2);
        if (chance === 0 || chance > 100 || qty === 0 || item === 0) {
          throw new Error(`${label}: rec[${i}] (${em}) code=${d.code} entry[${k}] invalid {chance=${chance}, qty=${qty}, item=${item}}`);
        }
        chanceSum += chance;
        entries.push({ chance, qty, item });
      }
      const term = buf.readUInt32LE(off);
      if (term !== BUI_TERMINATOR) {
        throw new Error(`${label}: rec[${i}] (${em}) code=${d.code} missing FF 00 00 00 terminator at 0x${off.toString(16)} (got 0x${term.toString(16)})`);
      }
      off += 4;
      if (strictSum && chanceSum !== 100) {
        throw new Error(`${label}: rec[${i}] (${em}) code=${d.code} chanceSum=${chanceSum} != 100`);
      }
      groups.push({ slotIdx: d.slotIdx, ...decoded, chanceSum, entries });
    }

    if (strictZeroTail) {
      for (let p = off; p < recEnd; p++) {
        if (buf[p] !== 0) {
          throw new Error(`${label}: rec[${i}] (${em}) non-zero padding byte 0x${buf[p].toString(16)} at 0x${p.toString(16)}`);
        }
      }
    }

    monsters.push({ recIdx: i, emId, subId, emKey, em, groups });
  }

  return {
    version,
    count,
    sha256: sha256Hex(buf),
    monsters,
  };
}

/**
 * Serialize a parsed `rBui` document back into exact binary format (462 B/record).
 */
export function serializeBui(doc) {
  const monsters = doc.monsters ?? [];
  const version = doc.version ?? BUI_VERSION;
  const out = Buffer.alloc(BUI_HEADER_SIZE + monsters.length * BUI_RECORD_SIZE, 0);
  out.writeFloatLE(version, 0);
  out.writeUInt32LE(monsters.length >>> 0, 4);

  for (let i = 0; i < monsters.length; i++) {
    const m = monsters[i];
    const base = BUI_HEADER_SIZE + i * BUI_RECORD_SIZE;
    out[base] = m.emId & 0xff;
    out[base + 1] = m.subId & 0xff;
    const groups = m.groups ?? [];
    if (groups.length > BUI_MAX_GROUPS) {
      throw new RangeError(`serializeBui: rec[${i}] has ${groups.length} groups > ${BUI_MAX_GROUPS}`);
    }
    // Validate unique integer slotIdx and emit payloads in ascending slotIdx order
    // (parseBui & runtime consumer scan descriptors s=0..17 sequentially and advance off in slot order).
    const seenSlots = new Set();
    const orderedGroups = [];
    for (let gIdx = 0; gIdx < groups.length; gIdx++) {
      const g = groups[gIdx];
      const slotIdx = g.slotIdx ?? gIdx;
      if (!Number.isInteger(slotIdx) || slotIdx < 0 || slotIdx >= BUI_MAX_GROUPS) {
        throw new RangeError(`serializeBui: rec[${i}] slotIdx=${slotIdx} out of integer range 0..${BUI_MAX_GROUPS - 1}`);
      }
      if (seenSlots.has(slotIdx)) {
        throw new RangeError(`serializeBui: rec[${i}] duplicate slotIdx=${slotIdx}`);
      }
      seenSlots.add(slotIdx);
      orderedGroups.push({ g, slotIdx });
    }
    orderedGroups.sort((a, b) => a.slotIdx - b.slotIdx);

    let off = base + BUI_ENTRIES_OFF;
    const recEnd = base + BUI_RECORD_SIZE;
    for (const { g, slotIdx } of orderedGroups) {
      out[base + 2 + slotIdx * 2] = g.code & 0xff;
      out[base + 2 + slotIdx * 2 + 1] = g.entries.length & 0xff;
      if (off + (g.entries.length + 1) * 4 > recEnd) {
        throw new RangeError(`serializeBui: rec[${i}] code=${g.code} overflows 462 B record`);
      }
      for (const e of g.entries) {
        out[off] = e.chance & 0xff;
        out[off + 1] = e.qty & 0xff;
        out.writeUInt16LE(e.item & 0xffff, off + 2);
        off += 4;
      }
      out.writeUInt32LE(BUI_TERMINATOR, off);
      off += 4;
    }
  }
  return out;
}

function groupFingerprint(entries) {
  return entries.map((e) => `${e.item}:${e.qty}:${e.chance}`).sort().join(',');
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
  fs.mkdirSync(path.dirname(path.resolve(filePath)), { recursive: true });
  fs.writeFileSync(filePath, out.join('\n') + '\n', 'utf8');
}

function inferTierBand(slot, isDeviant, tierOffset, dbCond = '') {
  if (!isDeviant) return 'normal';
  const m = String(dbCond).match(/\b(Lv\d+-\d+|G\d+-\d+|G5-EX)\b/i);
  if (m) return m[1];
  if (slot === 's1') return 'Lv1-3';
  if (slot === 's2') return ['Lv1-4', 'Lv5-8', 'Lv9-10'][tierOffset] ?? `tier${tierOffset}`;
  if (slot === 's4') return ['G1-2', 'G3-4', 'G5-EX'][tierOffset] ?? `tier${tierOffset}`;
  return `tier${tierOffset}`;
}

function matchesDbTier(condition, slot, tierOffset, isDeviant) {
  if (!isDeviant) return !/\b(Lv\d|G\d)/i.test(condition);
  if (slot === 's1') return /\bLv1-3\b/i.test(condition);
  if (slot === 's2') {
    if (tierOffset === 0) return /\bLv(1-4|4-5)\b/i.test(condition);
    if (tierOffset === 1) return /\bLv(5-8|6-8)\b/i.test(condition);
    if (tierOffset === 2) return /\bLv9-10\b/i.test(condition);
  }
  if (slot === 's4') {
    if (tierOffset === 0) return /\bG1-2\b/i.test(condition);
    if (tierOffset === 1) return /\bG3-4\b/i.test(condition);
    if (tierOffset === 2) return /\bG5-(6|EX)\b/i.test(condition);
  }
  return true;
}

async function loadMhguDb(dbPath) {
  if (!dbPath || !fs.existsSync(dbPath)) return null;
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(dbPath, { readOnly: true });
  const monsters = db.prepare('SELECT _id, name, class, base_hp FROM monsters').all();
  const items = db.prepare('SELECT _id, name FROM items').all();
  const hrRows = db.prepare('SELECT monster_id, rank, condition, item_id, stack_size, percentage FROM hunting_rewards').all();
  db.close();

  const itemNameById = new Map(items.map((it) => [it._id, it.name]));
  const monById = new Map(monsters.map((m) => [m._id, m]));
  const monByNameLower = new Map(monsters.map((m) => [m.name.toLowerCase(), m._id]));

  const tables = new Map();
  for (const r of hrRows) {
    const key = `${r.monster_id}|${r.rank}|${r.condition}`;
    if (!tables.has(key)) {
      tables.set(key, {
        key,
        monster_id: r.monster_id,
        monster_name: monById.get(r.monster_id)?.name ?? '',
        rank: r.rank,
        condition: r.condition,
        entries: [],
      });
    }
    tables.get(key).entries.push({ item: r.item_id, qty: r.stack_size, chance: r.percentage });
  }
  const byFp = new Map();
  for (const t of tables.values()) {
    t.fp = groupFingerprint(t.entries);
    const k = `${t.rank}|${t.fp}`;
    if (!byFp.has(k)) byFp.set(k, []);
    byFp.get(k).push(t);
  }
  return { itemNameById, monById, monByNameLower, tables, byFp };
}

function resolveResultArcFromEnv(explicit = null) {
  if (explicit) return String(explicit).replace(/[\\/]+$/, '');
  if (process.env.MHGU_RESULT_ARC) return String(process.env.MHGU_RESULT_ARC).replace(/[\\/]+$/, '');
  if (!process.env.MHGU_ROMFS) return null;
  const trimmed = String(process.env.MHGU_ROMFS).replace(/[\\/]+$/, '');
  for (const cand of [
    path.join(trimmed, 'romfs', 'nativeNX', 'loc', 'arc', 'result.arc'),
    path.join(trimmed, 'nativeNX', 'loc', 'arc', 'result.arc'),
    path.join(trimmed, 'loc', 'arc', 'result.arc'),
  ]) {
    if (fs.existsSync(cand)) return cand;
  }
  return path.join(trimmed, 'loc', 'arc', 'result.arc');
}

function resolveRewardsOutTsv(explicit = null) {
  if (explicit) return explicit;
  const envOut = process.env.MHGU_KB_OUT || process.env.MHGU_KB_OUT_DIR || null;
  if (!envOut) return null;
  return /\.tsv$/i.test(envOut) ? envOut : path.join(envOut, 'gu-break-capture-rewards-all.tsv');
}

export async function runExtraction(opts = {}) {
  const resultArcPath = resolveResultArcFromEnv(opts.resultArc);
  const outTsv = resolveRewardsOutTsv(opts.out);
  const dbPath = opts.db !== undefined
    ? opts.db
    : (process.env.MHGU_DB || path.join(MHGU_REPO_ROOT, 'docs', 'data', 'mhgu.db'));
  const kbDir = opts.kbDir || process.env.MHGU_KB_DIR || null;

  if (!resultArcPath) {
    throw new Error('Missing result.arc path: pass --result-arc <path> or set MHGU_RESULT_ARC / MHGU_ROMFS');
  }
  if (!outTsv) {
    throw new Error('Missing output TSV path: pass --out <tsv> or set MHGU_KB_OUT');
  }
  if (!fs.existsSync(resultArcPath)) {
    throw new Error(`Missing result.arc: ${resultArcPath}`);
  }
  const arcBuf = fs.readFileSync(resultArcPath);
  const arc = readArc(arcBuf, path.basename(resultArcPath));

  // Optional auxiliary KB maps for display names and dtbparts reward-slot cross-reference
  const rosterByEm = new Map();
  for (const r of readTsv(opts.rosterPath || (kbDir ? path.join(kbDir, 'gu-roster.tsv') : null))) {
    const key = `${r.gu_em}_${r.gu_sub}`.toLowerCase();
    rosterByEm.set(key, { en: r.gu_name_en || '', zh: r.gu_name_zhs || '' });
  }
  const dtpPartsByEmRew = new Map();
  for (const r of readTsv(kbDir ? path.join(kbDir, 'gu-binary-kb', 'gu-dtbparts-all.tsv') : null)) {
    if (r.section !== 'break_threshold') continue;
    const rew = Number(r.reward_or_tail) & 0x7f;
    if (rew === 0) continue;
    const k = `${r.em}|${rew}`;
    if (!dtpPartsByEmRew.has(k)) dtpPartsByEmRew.set(k, []);
    dtpPartsByEmRew.get(k).push(`s${r.part_or_entity_id}(tG=${r.val2_g_or_radius},dmgG=${r.total_dmg_g})`);
  }

  // Parse all 5 bui_s0..s4 members + verify byte-exact roundtrip for every member
  const parsedBySlot = {};
  for (const meta of BUI_RANKS) {
    const entry = arc.entries.find((e) => e.typeHash === TYPE_BUI && e.name.toLowerCase() === meta.file.toLowerCase());
    if (!entry) throw new Error(`${resultArcPath}: missing ${meta.file}`);
    const raw = inflateEntry(arcBuf, entry, `${resultArcPath}:${entry.name}`);
    const parsed = parseBui(raw, `${meta.slot}`);
    const reser = serializeBui(parsed);
    if (!reser.equals(raw)) {
      throw new Error(`${meta.slot}: byte-exact roundtrip failed`);
    }
    parsedBySlot[meta.slot] = parsed;
  }

  const db = await loadMhguDb(dbPath);
  const emToDbId = new Map();
  if (db) {
    for (const m of parsedBySlot.s4.monsters) {
      const en = (rosterByEm.get(m.em)?.en || '').toLowerCase();
      let mid = db.monByNameLower.get(en);
      if (!mid) {
        const votes = new Map();
        for (const g of m.groups) {
          const f = groupFingerprint(g.entries);
          for (const t of (db.byFp.get(`G|${f}`) || [])) {
            votes.set(t.monster_id, (votes.get(t.monster_id) || 0) + 1);
          }
        }
        const best = [...votes.entries()].sort((a, b) => b[1] - a[1])[0];
        if (best) mid = best[0];
      }
      if (mid) emToDbId.set(m.em, mid);
    }
  }

  const rows = [];
  const stats = {
    resultArcSha256: sha256Hex(arcBuf),
    buiFiles: {},
    dbCrossCheck: { enabled: Boolean(db), byRank: {}, totalBuiS124: 0, totalMatchedBuiS124: 0, totalDbCapBreak: 0, totalMatchedDbCapBreak: 0 },
  };
  const dbMatchedKeys = new Set();

  for (const meta of BUI_RANKS) {
    const parsed = parsedBySlot[meta.slot];
    const nonEmptyMonsters = parsed.monsters.filter((m) => m.groups.length > 0).length;
    const totalGroups = parsed.monsters.reduce((acc, m) => acc + m.groups.length, 0);
    stats.buiFiles[meta.slot] = {
      member: meta.file,
      rank: meta.rank,
      monsterCount: parsed.count,
      nonEmptyMonsters,
      groupCount: totalGroups,
      sha256: parsed.sha256,
    };

    let rankMatched = 0;
    let rankTotal = 0;

    for (const m of parsed.monsters) {
      const isDeviant = m.subId === 4;
      const names = rosterByEm.get(m.em) || { en: '', zh: '' };
      const mid = emToDbId.get(m.em);

      for (const g of m.groups) {
        const fp = groupFingerprint(g.entries);
        let dbCond = '';
        let dbMatch = meta.dbRank ? (db ? 'UNMATCHED' : 'NO_DB') : 'S0_AUXILIARY';

        if (db && meta.dbRank && mid) {
          rankTotal++;
          const wantCap = g.rewardKind === 'capture';
          const allMatches = [...db.tables.values()].filter((t) =>
            t.monster_id === mid &&
            t.rank === meta.dbRank &&
            t.fp === fp &&
            (wantCap ? /^Capture\b/i.test(t.condition) : /^Break\b/i.test(t.condition))
          );
          const tierMatches = allMatches.filter((t) => matchesDbTier(t.condition, meta.slot, g.tierOffset, isDeviant));
          const picked = tierMatches.length > 0 ? tierMatches : allMatches;
          if (picked.length > 0) {
            rankMatched++;
            for (const c of picked) dbMatchedKeys.add(c.key);
            dbCond = picked.map((c) => c.condition).join(' | ');
            dbMatch = 'EXACT';
          }
        }

        const itemsCompact = g.entries.map((e) => `${e.item}x${e.qty}@${e.chance}%`).join(',');
        const itemsNamed = db
          ? g.entries.map((e) => `${db.itemNameById.get(e.item) || `item#${e.item}`} x${e.qty} (${e.chance}%)`).join('; ')
          : '';
        const dtpSlots = g.rewardKind === 'part_break'
          ? (dtpPartsByEmRew.get(`${m.em}|${g.breakRewardSlot}`) || []).join(';')
          : '';

        rows.push({
          rank_slot: meta.slot,
          rank: meta.rank,
          em: m.em,
          emid: m.emKey,
          rec_idx: m.recIdx,
          is_deviant: isDeviant ? 1 : 0,
          name_en: names.en || (db && mid ? db.monById.get(mid)?.name || '' : ''),
          name_zh: names.zh,
          bui_code: g.code,
          reward_kind: g.rewardKind,
          break_reward_slot: g.breakRewardSlot,
          tier_offset: g.tierOffset,
          tier_band: inferTierBand(meta.slot, isDeviant, g.tierOffset, dbCond),
          dtbparts_slots: dtpSlots,
          entry_count: g.entries.length,
          chance_sum: g.chanceSum,
          items_id_qty_pct: itemsCompact,
          items_named_en: itemsNamed,
          db_condition: dbCond,
          db_match: dbMatch,
          bui_sha256_16: parsed.sha256.slice(0, 16),
        });
      }
    }

    if (db && meta.dbRank) {
      stats.dbCrossCheck.byRank[meta.slot] = { dbRank: meta.dbRank, matched: rankMatched, total: rankTotal };
      stats.dbCrossCheck.totalBuiS124 += rankTotal;
      stats.dbCrossCheck.totalMatchedBuiS124 += rankMatched;
    }
  }

  if (db) {
    const dbCapBreak = [...db.tables.values()].filter((t) => /^(Capture|Break)\b/i.test(t.condition));
    stats.dbCrossCheck.totalDbCapBreak = dbCapBreak.length;
    stats.dbCrossCheck.totalMatchedDbCapBreak = dbCapBreak.filter((t) => dbMatchedKeys.has(t.key)).length;
  }

  const headers = [
    'rank_slot', 'rank', 'em', 'emid', 'rec_idx', 'is_deviant', 'name_en', 'name_zh',
    'bui_code', 'reward_kind', 'break_reward_slot', 'tier_offset', 'tier_band',
    'dtbparts_slots', 'entry_count', 'chance_sum', 'items_id_qty_pct', 'items_named_en',
    'db_condition', 'db_match', 'bui_sha256_16',
  ];
  writeTsv(outTsv, headers, rows);

  console.log(`EXTRACTED ${rows.length} reward groups (94 monsters, 5 bui_s0..s4 byte-exact roundtrip PASS) -> ${outTsv}`);
  for (const [slot, info] of Object.entries(stats.buiFiles)) {
    console.log(`  ${slot} (${info.rank}): ${info.nonEmptyMonsters}/${info.monsterCount} monsters, ${info.groupCount} groups, sha256=${info.sha256.slice(0, 16)}`);
  }
  if (db) {
    const cc = stats.dbCrossCheck;
    for (const [slot, r] of Object.entries(cc.byRank)) {
      console.log(`  db cross-check [${slot} vs ${r.dbRank}]: ${r.matched}/${r.total} (${(100 * r.matched / Math.max(1, r.total)).toFixed(2)}%)`);
    }
    console.log(`  db bijection: bui_s1/s2/s4=${cc.totalMatchedBuiS124}/${cc.totalBuiS124}, mhgu.db Capture/Break=${cc.totalMatchedDbCapBreak}/${cc.totalDbCapBreak}`);
  }
  return { outTsv, rowCount: rows.length, stats };
}

export function runSelftest() {
  let pass = 0;
  const check = (name, fn) => {
    fn();
    pass++;
    console.log(`PASS [${pass}] ${name}`);
  };

  // Synthetic 2-monster rBui fixture (zero retail data):
  // Monster 0: em001_00-isomorphic (Capture 10, Break slot1 20, Break slot2 30)
  // Monster 1: em007_04-isomorphic Deviant (3 tiers: Capture 10/11/12, Break slot2 30/31/32, no slot1 20)
  const doc = {
    version: BUI_VERSION,
    monsters: [
      {
        emId: 1,
        subId: 0,
        groups: [
          { code: 10, entries: [{ chance: 60, qty: 1, item: 101 }, { chance: 40, qty: 2, item: 102 }] },
          { code: 20, entries: [{ chance: 75, qty: 1, item: 103 }, { chance: 25, qty: 1, item: 104 }] },
          { code: 30, entries: [{ chance: 100, qty: 1, item: 105 }] },
        ],
      },
      {
        emId: 7,
        subId: 4,
        groups: [
          { code: 10, entries: [{ chance: 50, qty: 1, item: 201 }, { chance: 50, qty: 1, item: 202 }] },
          { code: 30, entries: [{ chance: 70, qty: 1, item: 203 }, { chance: 30, qty: 1, item: 201 }] },
          { code: 11, entries: [{ chance: 60, qty: 1, item: 204 }, { chance: 40, qty: 1, item: 202 }] },
          { code: 31, entries: [{ chance: 70, qty: 1, item: 204 }, { chance: 30, qty: 1, item: 201 }] },
          { code: 12, entries: [{ chance: 80, qty: 2, item: 204 }, { chance: 20, qty: 1, item: 205 }] },
          { code: 32, entries: [{ chance: 70, qty: 1, item: 204 }, { chance: 30, qty: 1, item: 201 }] },
        ],
      },
    ],
  };

  const baseline = serializeBui(doc);
  const baselineSha = sha256Hex(baseline);

  check('serializeBui -> parseBui -> serializeBui byte-exact roundtrip (header + 462 B records)', () => {
    assert.equal(baseline.length, BUI_HEADER_SIZE + 2 * BUI_RECORD_SIZE);
    assert.equal(baseline.readFloatLE(0), 2.0);
    assert.equal(baseline.readUInt32LE(4), 2);
    const parsed = parseBui(baseline, 'synth.bui');
    assert.equal(parsed.count, 2);
    assert.equal(parsed.monsters[0].em, 'em001_00');
    assert.equal(parsed.monsters[0].groups.length, 3);
    assert.equal(parsed.monsters[1].em, 'em007_04');
    assert.equal(parsed.monsters[1].groups.length, 6);
    assert.equal(sha256Hex(serializeBui(parsed)), baselineSha);
  });

  check('decodeBuiCode semantics: capture (10..12) vs breakRewardSlot 1..5 (20..62) & tierOffset 0..2', () => {
    assert.deepEqual(decodeBuiCode(10), { code: 10, category: 1, rewardKind: 'capture', breakRewardSlot: 0, tierOffset: 0 });
    assert.deepEqual(decodeBuiCode(12), { code: 12, category: 1, rewardKind: 'capture', breakRewardSlot: 0, tierOffset: 2 });
    assert.deepEqual(decodeBuiCode(20), { code: 20, category: 2, rewardKind: 'part_break', breakRewardSlot: 1, tierOffset: 0 });
    assert.deepEqual(decodeBuiCode(31), { code: 31, category: 3, rewardKind: 'part_break', breakRewardSlot: 2, tierOffset: 1 });
    assert.deepEqual(decodeBuiCode(62), { code: 62, category: 6, rewardKind: 'part_break', breakRewardSlot: 5, tierOffset: 2 });
    assert.throws(() => decodeBuiCode(9), /invalid code/i);
    assert.throws(() => decodeBuiCode(13), /invalid tierOffset/i);
    assert.throws(() => decodeBuiCode(70), /invalid code/i);
  });

  check('Negative control 1: reject version != 2.0 (matches rBui::load 0x399990)', () => {
    const mut = Buffer.from(baseline);
    mut.writeFloatLE(1.0, 0);
    assert.notEqual(sha256Hex(mut), baselineSha);
    assert.throws(() => parseBui(mut, 'bad-ver'), /bad rBui version/i);
  });

  check('Negative control 2: reject truncated buffer', () => {
    assert.throws(() => parseBui(baseline.subarray(0, baseline.length - 1), 'trunc'), /size mismatch/i);
  });

  check('Negative control 3: reject corrupted FF 00 00 00 terminator', () => {
    const mut = Buffer.from(baseline);
    // Group 0 of monster 0 has 2 entries -> terminator at 8 + 0x26 + 8 = 0x36
    mut[8 + BUI_ENTRIES_OFF + 8] = 0xfe;
    assert.notEqual(sha256Hex(mut), baselineSha);
    assert.throws(() => parseBui(mut, 'bad-term'), /missing FF 00 00 00 terminator/i);
  });

  check('Negative control 4: reject group chance sum != 100', () => {
    const mut = Buffer.from(baseline);
    mut[8 + BUI_ENTRIES_OFF] = 55; // 55 + 40 = 95 != 100
    assert.notEqual(sha256Hex(mut), baselineSha);
    assert.throws(() => parseBui(mut, 'bad-sum'), /chanceSum=95 != 100/i);
  });

  check('Negative control 5: reject dirty non-zero padding tail', () => {
    const mut = Buffer.from(baseline);
    mut[8 + BUI_RECORD_SIZE - 1] = 0x01;
    assert.notEqual(sha256Hex(mut), baselineSha);
    assert.throws(() => parseBui(mut, 'dirty-tail'), /non-zero padding/i);
  });

  check('Negative control 6: reject record entry overflow (> 462 B)', () => {
    const mut = Buffer.from(baseline);
    mut[8 + 2 + 1] = 120; // 120 entries > 106 max slots
    assert.notEqual(sha256Hex(mut), baselineSha);
    assert.throws(() => parseBui(mut, 'overflow'), /overflows 462 B record/i);
  });

  check('Sparse descriptor hole {0,0} at slot 0 preserves slotIdx 1 roundtrip', () => {
    const sparse = serializeBui({
      version: 2.0,
      monsters: [{
        emId: 1, subId: 0,
        groups: [{ slotIdx: 1, code: 10, entries: [{ chance: 100, qty: 1, item: 101 }] }],
      }],
    });
    assert.equal(sparse[8 + 2], 0);
    assert.equal(sparse[8 + 3], 0);
    assert.equal(sparse[8 + 4], 10);
    const reparsed = parseBui(sparse, 'sparse.bui');
    assert.equal(reparsed.monsters[0].groups[0].slotIdx, 1);
    assert.equal(sha256Hex(serializeBui(reparsed)), sha256Hex(sparse));
  });

  check('Out-of-order slotIdx sorts payloads by ascending slotIdx without table swap', () => {
    const unordered = serializeBui({
      version: 2.0,
      monsters: [{
        emId: 2, subId: 0,
        groups: [
          { slotIdx: 2, code: 20, entries: [{ chance: 100, qty: 1, item: 222 }] },
          { slotIdx: 0, code: 10, entries: [{ chance: 100, qty: 1, item: 111 }] },
        ],
      }],
    });
    const reparsed = parseBui(unordered, 'unordered.bui');
    assert.equal(reparsed.monsters[0].groups.length, 2);
    assert.equal(reparsed.monsters[0].groups[0].slotIdx, 0);
    assert.equal(reparsed.monsters[0].groups[0].entries[0].item, 111);
    assert.equal(reparsed.monsters[0].groups[1].slotIdx, 2);
    assert.equal(reparsed.monsters[0].groups[1].entries[0].item, 222);
  });

  check('Negative control 7: reject duplicate or non-integer slotIdx in serializeBui', () => {
    assert.throws(() => serializeBui({
      version: 2.0,
      monsters: [{
        emId: 3, subId: 0,
        groups: [
          { slotIdx: 0, code: 10, entries: [{ chance: 100, qty: 1, item: 111 }] },
          { slotIdx: 0, code: 20, entries: [{ chance: 100, qty: 1, item: 222 }] },
        ],
      }],
    }), /duplicate slotIdx/i);
    assert.throws(() => serializeBui({
      version: 2.0,
      monsters: [{
        emId: 3, subId: 0,
        groups: [{ slotIdx: 1.5, code: 10, entries: [{ chance: 100, qty: 1, item: 111 }] }],
      }],
    }), /integer range/i);
  });

  console.log(`build-monster-rewards-kb.selftest: ${pass}/${pass} assertions PASS`);
}

const USAGE_LINES = [
  'Usage:',
  '  node MHGU/tools/mhgu/build-monster-rewards-kb.mjs --selftest',
  '  node MHGU/tools/mhgu/build-monster-rewards-kb.mjs --run [--result-arc <path>] [--out <tsv>] [--db <mhgu.db> | --no-db] [--kb-dir <dir>]',
  '  Env: MHGU_RESULT_ARC or MHGU_ROMFS, MHGU_KB_OUT (or MHGU_KB_OUT_DIR), MHGU_DB (optional), MHGU_KB_DIR (optional)',
];

async function main(argv) {
  const opts = { selftest: false, run: false, resultArc: null, out: null, db: undefined, noDb: false, kbDir: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--selftest') opts.selftest = true;
    else if (a === '--run') opts.run = true;
    else if (a === '--no-db') opts.noDb = true;
    else if (a === '--result-arc' || a === '--out' || a === '--db' || a === '--kb-dir') {
      if (i + 1 >= argv.length || argv[i + 1].startsWith('--')) {
        console.error(`ERROR: Missing value for ${a}\n${USAGE_LINES.join('\n')}`);
        return 2;
      }
      const val = argv[++i];
      if (a === '--result-arc') opts.resultArc = val;
      else if (a === '--out') opts.out = val;
      else if (a === '--db') opts.db = val;
      else if (a === '--kb-dir') opts.kbDir = val;
    } else {
      console.error(`ERROR: Unknown CLI argument: ${a}\n${USAGE_LINES.join('\n')}`);
      return 2;
    }
  }
  if (!opts.selftest && !opts.run) {
    console.error(USAGE_LINES.join('\n'));
    return 2;
  }
  if (opts.selftest) {
    runSelftest();
  }
  if (opts.run) {
    const resultArc = resolveResultArcFromEnv(opts.resultArc);
    const out = resolveRewardsOutTsv(opts.out);
    if (!resultArc || !out) {
      console.error(`ERROR: --run requires --result-arc (or MHGU_RESULT_ARC / MHGU_ROMFS) and --out (or MHGU_KB_OUT).\n${USAGE_LINES.join('\n')}`);
      return 2;
    }
    await runExtraction({
      resultArc,
      out,
      db: opts.noDb ? null : opts.db,
      kbDir: opts.kbDir,
    });
  }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2))
    .then((code) => { process.exitCode = code; })
    .catch((err) => { console.error(err.stack || err.message); process.exitCode = 1; });
}
