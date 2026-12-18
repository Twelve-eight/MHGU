#!/usr/bin/env node
// Clean-room MHGU all-43+1 small-monster binary KB & ARM32 open-[U] closure builder.
//
// SPDX-License-Identifier: MIT
//
// Scope (zero embedded retail data; zero side effects on ESM import):
//   1. All 43 standalone small-monster archives (`ems*.arc`) plus embedded `ems099_00`
//      inside `em084_00.arc`: base HP, L0/L1 meat tables (including physical >100 and
//      KO=200), BDD hurtboxes, HTS/HDE/HDS attacks & ailments, MOD skeleton & size
//      envelope (including 0-bone destructible rock entities ems100..106), LMT motion
//      counts & 60 fps root-kinematics envelopes, WAV/SBKR/SRQR/MSS/PTS audio counts.
//   2. Programmatic ARM32 binary verification & table unpacking on `main.140.flat.bin`:
//      - Target A: 4 unclassified attack ailment bits (u10:0x100, u10:0x1000,
//        u10:0x8000, u14:0x1) with same-reader positive controls.
//      - Target B1: uEm080_00 indirect attack-row mapper 0x1003370..0x10033d0
//        (sub==4 Hellblade +1000 branch, static table 0x16a8dc0, all 35 call sites).
//      - Target B2: uEm007_00 Status 10 reaction-script dispatcher 0xd37f10 & runner
//        0xa134c dereferencing all reaction motion pointers (3:12 / 3:22 / 9:17) for
//        Status 10:20 (1st horn break) vs Status 10:114 (2nd horn break PartsLoss).
//      - Target C: Full EMC op 0x6f (vtable[+0x214] / vt[133]) switch-table & case
//        verification for uEm001_00, uEm007_00, uEm080_00, uEm081_00, uEm082_00.
//
// Usage:
//   node MHGU/tools/mhgu/build-small-monsters-and-u-closure-kb.mjs --selftest
//   node MHGU/tools/mhgu/build-small-monsters-and-u-closure-kb.mjs --run \
//     [--romfs <dir>] [--flat <path>] [--slot-map <json>] [--out|--out-dir <dir>]

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { readArc, inflateEntry, packArc } from './arc.mjs';
import { readMod } from './mod.mjs';
import { readLmt } from './lmt.mjs';
import { parseMss, serializeMss, TYPE_MSS } from './gui-mss.mjs';
import { readHts, writeHts, TYPE_HTS } from './player-combat.mjs';
import { TYPE_DTTUNE, TYPE_BODYDATA } from './rise-to-gu.mjs';
import { parseDttuneExact, parseBodydataExact } from './build-monster-parts-kb.mjs';
import {
  TYPE_HDE,
  TYPE_HDS,
  TYPE_LMT,
  formatTsv,
  decodeAilmentFlags,
  parseEnemyHitTable,
} from './build-monster-combat-kb.mjs';
import {
  T_MOD,
  T_WAV_ADPCM,
  T_SBKR,
  T_SRQR,
  T_PTS_XFS,
  parseAdpcmWavHeader,
  parseSbkr,
  parseSrqr,
  parsePtsXfs,
  extractModVisibleGeometry,
  computeBbox,
} from './build-monster-audio-geom-kb.mjs';
import {
  parseModSkeleton,
  readLmtLoopFrames,
  computeMotionKinematics,
} from './build-monster-kinematics-kb.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const MHGU_REPO_ROOT = path.resolve(__dirname, '..', '..');
const WORKSPACE_ROOT = path.resolve(__dirname, '..', '..', '..');

function resolveSmallEnemyArcDir(explicit = process.env.MHGU_ARC_DIR || process.env.MHGU_ROMFS || null) {
  if (!explicit) return null;
  const trimmed = String(explicit).replace(/[\\/]+$/, '');
  for (const cand of [
    path.join(trimmed, 'romfs', 'nativeNX', 'arc', 'enemy'),
    path.join(trimmed, 'nativeNX', 'arc', 'enemy'),
    path.join(trimmed, 'arc', 'enemy'),
  ]) {
    if (fs.existsSync(cand)) return cand;
  }
  return trimmed;
}

export const FLAT_HEADER_OFFSET = 0x100;
export const TEXT_END_DEFAULT = 0x13f1dec;

// ---------------------------------------------------------------------------
// 0. Formatting & Sanitization Helpers (zero NaN, zero -0.0, deterministic)
// ---------------------------------------------------------------------------

export function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export function fmtFloat(value, digits = 2) {
  const n = Number(value);
  if (!Number.isFinite(n)) {
    throw new RangeError(`fmtFloat: non-finite value ${value}`);
  }
  const eps = 0.5 * (10 ** (-digits));
  const clean = Math.abs(n) < eps ? 0 : n;
  const s = clean.toFixed(digits);
  return s === `-0.${'0'.repeat(digits)}` || s === '-0' ? (0).toFixed(digits) : s;
}

function fmtHex(v, pad = 0) {
  const s = (v >>> 0).toString(16);
  return '0x' + (pad > 0 ? s.padStart(pad, '0') : s);
}

function fmtMotionId(u16) {
  const bank = (u16 >>> 8) & 0xff;
  const idx = u16 & 0xff;
  return `${bank}:${idx}`;
}

function formatMeatRows(rows, acceptForms) {
  const out = [];
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (!acceptForms.has(r.form)) continue;
    out.push(`r${i}=${r.cut}/${r.impact}/${r.shot}/${r.fire}/${r.water}/${r.ice}/${r.thunder}/${r.dragon}/${r.ko}`);
  }
  return out.length ? out.join(';') : 'none';
}

function sanitizeTsvVal(v) {
  return String(v ?? '').replace(/[\t\r\n]+/g, ' ').trim();
}

/**
 * Count GFM §4.10 table columns on one trimmed line.
 * Per GFM §4.10, unescaped `|` splits cells even inside backtick code spans;
 * only `|` preceded by an odd number of backslashes (`\|`) is escaped.
 */
function countGfmRowCells(trimmedLine) {
  let s = trimmedLine;
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|')) {
    let bs = 0;
    for (let k = s.length - 2; k >= 0 && s[k] === '\\'; k--) bs++;
    if (bs % 2 === 0) s = s.slice(0, -1);
  }
  const cells = [];
  let cur = '';
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '|') {
      let bs = 0;
      for (let k = i - 1; k >= 0 && s[k] === '\\'; k--) bs++;
      if (bs % 2 === 0) {
        cells.push(cur);
        cur = '';
        continue;
      }
    }
    cur += s[i];
  }
  cells.push(cur);
  return cells;
}

/**
 * Strict GFM §4.10 table validator (rejects unescaped `|` even inside inline code spans).
 * Returns `{ tablesChecked, rowsChecked, issues }`.
 */
export function validateGfmTablesStrict(markdownText) {
  const lines = String(markdownText).split(/\r?\n/);
  const issues = [];
  let tablesChecked = 0;
  let rowsChecked = 0;
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;

  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim();
    const fenceM = t.match(/^(`{3,}|~{3,})/);
    if (fenceM) {
      const ch = fenceM[1][0];
      const len = fenceM[1].length;
      if (!inFence) {
        inFence = true;
        fenceChar = ch;
        fenceLen = len;
      } else if (ch === fenceChar && len >= fenceLen && t === ch.repeat(t.length)) {
        inFence = false;
      }
      continue;
    }
    if (inFence) continue;
    if (!t.includes('|') || i + 1 >= lines.length) continue;

    const nextT = lines[i + 1].trim();
    if (!nextT.includes('|')) continue;
    const delimCells = countGfmRowCells(nextT).map((c) => c.trim());
    const isDelimRow = delimCells.length >= 1 && delimCells.every((c) => /^:?-+:?$/.test(c));
    if (!isDelimRow) continue;

    tablesChecked++;
    const expectedCols = delimCells.length;
    const headerCols = countGfmRowCells(t).length;
    rowsChecked++;
    if (headerCols !== expectedCols) {
      issues.push({ line: i + 1, expected: expectedCols, actual: headerCols, text: t });
    }
    let r = i + 2;
    while (r < lines.length) {
      const rt = lines[r].trim();
      if (!rt || !rt.includes('|') || /^(`{3,}|~{3,})/.test(rt)) break;
      const actualCols = countGfmRowCells(rt).length;
      rowsChecked++;
      if (actualCols !== expectedCols) {
        issues.push({ line: r + 1, expected: expectedCols, actual: actualCols, text: rt });
      }
      r++;
    }
    i = r - 1;
  }
  return { tablesChecked, rowsChecked, issues };
}

// ---------------------------------------------------------------------------
// 1. Small-Monster Binary Extractor (all 43 ems*.arc + em084_00::ems099_00)
// ---------------------------------------------------------------------------

export const SMALL_MONSTER_HEADERS = [
  'em',
  'arc_source',
  'is_primary_arc',
  'slot',
  'emid',
  'name_en',
  'name_cn',
  'base_hp',
  'meat_base_off',
  'l0_active_rows',
  'l0_max_phys',
  'l0_max_ko',
  'l0_meat_summary',
  'has_l1',
  'l1_active_rows',
  'l1_meat_summary',
  'bdd_count',
  'bdd_meat_rows_used',
  'hts_files',
  'hts_groups',
  'hts_items',
  'hde_rows',
  'hde_active_rows',
  'hde_max_dmg',
  'hds_files',
  'hds_rows',
  'hds_max_dmg',
  'max_atk_dmg',
  'ailment_tags',
  'mod_files',
  'mod_bones',
  'mod_meshes',
  'mod_size_x_cm',
  'mod_size_y_cm',
  'mod_size_z_cm',
  'lmt_files',
  'lmt_motions',
  'lmt_max_horiz_cm',
  'lmt_max_path_cm',
  'lmt_max_speed_cm_s',
  'lmt_max_y_cm',
  'wav_total',
  'wav_own',
  'sbkr_count',
  'srqr_count',
  'mss_seqs',
  'mss_calls',
  'pts_files',
  'pts_events',
  'arc_sha256_16',
];

/**
 * Extract complete binary metadata for one small monster from an ARC buffer.
 * When `filterSubstr` is set (e.g. `'ems099'` inside `em084_00.arc`), only matching
 * member paths are inspected so host-monster resources are excluded.
 */
export function extractSmallMonsterFromArcBuf(arcBuf, {
  em,
  arcSource,
  isPrimaryArc = 1,
  slot = -1,
  emid = 0,
  nameEn = 'Unknown',
  nameCn = 'Unknown',
  filterSubstr = null,
}) {
  const arc = readArc(arcBuf, arcSource);
  const filterLc = filterSubstr ? filterSubstr.toLowerCase() : null;
  const entries = filterLc
    ? arc.entries.filter((e) => e.name.toLowerCase().includes(filterLc))
    : arc.entries;

  const inflate = (e) => inflateEntry(arcBuf, e, `${arcSource}::${e.name}`);

  // 1. DTT\0 (HP & L0/L1 meat)
  let baseHp = 0;
  let meatBaseOff = 'none';
  let l0ActiveRows = 0;
  let l0MaxPhys = 0;
  let l0MaxKo = 0;
  let l0MeatSummary = 'none';
  let hasL1 = 0;
  let l1ActiveRows = 0;
  let l1MeatSummary = 'none';

  const dttEntries = entries.filter((e) => e.typeHash === TYPE_DTTUNE);
  if (dttEntries.length > 0) {
    const dt = parseDttuneExact(inflate(dttEntries[0]), `${em}::dttune`);
    baseHp = dt.baseHp;
    meatBaseOff = fmtHex(dt.meatBaseOff);
    const l0 = dt.layers.find((l) => l.layer === 0);
    if (l0) {
      const active = l0.rows.filter((r) => r.form === 'base');
      l0ActiveRows = active.length;
      for (const r of active) {
        const mp = Math.max(r.cut, r.impact, r.shot);
        if (mp > l0MaxPhys) l0MaxPhys = mp;
        if (r.ko > l0MaxKo) l0MaxKo = r.ko;
      }
      l0MeatSummary = formatMeatRows(l0.rows, new Set(['base']));
    }
    const l1 = dt.layers.find((l) => l.layer === 1);
    if (l1) {
      const acceptL1 = new Set(['values', 'copy-of-base']);
      const active1 = l1.rows.filter((r) => acceptL1.has(r.form));
      if (active1.length > 0) {
        hasL1 = 1;
        l1ActiveRows = active1.length;
        l1MeatSummary = formatMeatRows(l1.rows, acceptL1);
      }
    }
  }

  // 2. BDD\0 (hurtboxes)
  let bddCount = 0;
  const bddMeatRowsSet = new Set();
  for (const e of entries.filter((x) => x.typeHash === TYPE_BODYDATA)) {
    const bdd = parseBodydataExact(inflate(e), `${em}::${e.name}`);
    bddCount += bdd.records.length;
    for (const r of bdd.records) bddMeatRowsSet.add(r.meatRow);
  }
  const bddMeatRowsUsed = bddMeatRowsSet.size
    ? [...bddMeatRowsSet].sort((a, b) => a - b).join(',')
    : 'none';

  // 3. HTS / HDE / HDS (hitboxes & attack/shell rows)
  let htsFiles = 0;
  let htsGroups = 0;
  let htsItems = 0;
  for (const e of entries.filter((x) => x.typeHash === TYPE_HTS)) {
    const hts = readHts(inflate(e), `${em}::${e.name}`);
    htsFiles++;
    htsGroups += hts.groups.length;
    htsItems += hts.totalItems;
  }

  let hdeRows = 0;
  let hdeActiveRows = 0;
  let hdeMaxDmg = 0;
  const ailmentSet = new Set();
  for (const e of entries.filter((x) => x.typeHash === TYPE_HDE)) {
    const hde = parseEnemyHitTable(inflate(e), 'melee', `${em}::${e.name}`);
    hdeRows += hde.records.length;
    for (const r of hde.records) {
      if (r.rowKind === 'attack' || r.damage > 0) hdeActiveRows++;
      if (r.damage > hdeMaxDmg) hdeMaxDmg = r.damage;
      if (r.ailmentFlags && r.ailmentFlags !== 'none') ailmentSet.add(r.ailmentFlags);
    }
  }

  let hdsFiles = 0;
  let hdsRows = 0;
  let hdsMaxDmg = 0;
  for (const e of entries.filter((x) => x.typeHash === TYPE_HDS)) {
    const hds = parseEnemyHitTable(inflate(e), 'shell', `${em}::${e.name}`);
    hdsFiles++;
    hdsRows += hds.records.length;
    for (const r of hds.records) {
      if (r.damage > hdsMaxDmg) hdsMaxDmg = r.damage;
      if (r.ailmentFlags && r.ailmentFlags !== 'none') ailmentSet.add(r.ailmentFlags);
    }
  }
  const maxAtkDmg = Math.max(hdeMaxDmg, hdsMaxDmg);
  const ailmentTags = ailmentSet.size ? [...ailmentSet].sort().join(';') : 'none';

  // 4. MOD (skeleton & 3D size envelope; gracefully handles 0-bone rocks ems100..106)
  const modEntries = entries.filter((x) => x.typeHash === T_MOD);
  const modFiles = modEntries.length;
  let modBones = 0;
  let modMeshes = 0;
  let modSizeX = 0;
  let modSizeY = 0;
  let modSizeZ = 0;
  if (modEntries.length > 0) {
    // Prefer primary entity MOD matching `em` stem; fallback to first MOD
    const primaryModEntry = modEntries.find((x) => x.name.toLowerCase().endsWith(`\\${em.toLowerCase()}`))
      || modEntries.find((x) => x.name.toLowerCase().includes(em.toLowerCase()))
      || modEntries[0];
    const modBuf = inflate(primaryModEntry);
    const mod = readMod(modBuf, `${em}::${primaryModEntry.name}`);
    modBones = mod.header.boneCount;
    if (modBones > 0) {
      // Validate skeleton hierarchy via canonical parser
      const skel = parseModSkeleton(modBuf, `${em}::${primaryModEntry.name}`);
      modBones = skel.bones.length;
    }
    const geom = extractModVisibleGeometry(modBuf, `${em}::${primaryModEntry.name}`);
    const allPts = [];
    for (const g of geom.groups.values()) {
      modMeshes += g.meshes.length;
      for (const p of g.pts) allPts.push(p);
    }
    if (allPts.length > 0) {
      const bb = computeBbox(allPts);
      modSizeX = bb.maxX - bb.minX;
      modSizeY = bb.maxY - bb.minY;
      modSizeZ = bb.maxZ - bb.minZ;
    } else if (mod.header.bboxMin && mod.header.bboxMax) {
      modSizeX = Math.max(0, mod.header.bboxMax[0] - mod.header.bboxMin[0]);
      modSizeY = Math.max(0, mod.header.bboxMax[1] - mod.header.bboxMin[1]);
      modSizeZ = Math.max(0, mod.header.bboxMax[2] - mod.header.bboxMin[2]);
    }
  }

  // 5. LMT (motions & 60 fps root-displacement envelope)
  const lmtEntries = entries.filter((x) => x.typeHash === TYPE_LMT);
  const lmtFiles = lmtEntries.length;
  let lmtMotions = 0;
  let lmtMaxHoriz = 0;
  let lmtMaxPath = 0;
  let lmtMaxSpeed = 0;
  let lmtMaxY = 0;
  for (const e of lmtEntries) {
    const lmtBuf = inflate(e);
    const lmt = readLmt(lmtBuf, `${em}::${e.name}`);
    const loops = readLmtLoopFrames(lmtBuf);
    for (const m of lmt.motions) {
      if (!m) continue;
      lmtMotions++;
      const kin = computeMotionKinematics(lmtBuf, m, loops[m.index] ?? -1, 0, null);
      if (kin.net_horiz_cm > lmtMaxHoriz) lmtMaxHoriz = kin.net_horiz_cm;
      if (kin.path_len_cm > lmtMaxPath) lmtMaxPath = kin.path_len_cm;
      if (kin.peak_speed_cm_s > lmtMaxSpeed) lmtMaxSpeed = kin.peak_speed_cm_s;
      if (kin.max_y_cm > lmtMaxY) lmtMaxY = kin.max_y_cm;
    }
  }

  // 6. Audio (WAV, SBKR, SRQR, MSS, PTS_XFS)
  const wavEntries = entries.filter((x) => x.typeHash === T_WAV_ADPCM);
  let wavTotal = 0;
  let wavOwn = 0;
  for (const e of wavEntries) {
    // Validate ADPCM WAV header strictly on every entry
    parseAdpcmWavHeader(inflate(e), `${em}::${e.name}`);
    wavTotal++;
    const pLc = e.name.toLowerCase();
    if (pLc.includes('\\ems') || pLc.includes('/ems')) wavOwn++;
  }

  let sbkrCount = 0;
  for (const e of entries.filter((x) => x.typeHash === T_SBKR)) {
    parseSbkr(inflate(e), `${em}::${e.name}`);
    sbkrCount++;
  }

  let srqrCount = 0;
  for (const e of entries.filter((x) => x.typeHash === T_SRQR)) {
    parseSrqr(inflate(e), `${em}::${e.name}`);
    srqrCount++;
  }

  let mssSeqs = 0;
  let mssCalls = 0;
  for (const e of entries.filter((x) => x.typeHash === TYPE_MSS)) {
    const mss = parseMss(inflate(e), `${em}::${e.name}`);
    mssSeqs += mss.sequences.length;
    for (const seq of mss.sequences) {
      for (const fg of seq.frameGroups) mssCalls += fg.calls.length;
    }
  }

  let ptsFiles = 0;
  let ptsEvents = 0;
  for (const e of entries.filter((x) => x.typeHash === T_PTS_XFS)) {
    const pts = parsePtsXfs(inflate(e), `${em}::${e.name}`);
    ptsFiles++;
    ptsEvents += pts.length;
  }

  return {
    em,
    arc_source: arcSource,
    is_primary_arc: isPrimaryArc,
    slot,
    emid,
    name_en: sanitizeTsvVal(nameEn),
    name_cn: sanitizeTsvVal(nameCn),
    base_hp: baseHp,
    meat_base_off: meatBaseOff,
    l0_active_rows: l0ActiveRows,
    l0_max_phys: l0MaxPhys,
    l0_max_ko: l0MaxKo,
    l0_meat_summary: l0MeatSummary,
    has_l1: hasL1,
    l1_active_rows: l1ActiveRows,
    l1_meat_summary: l1MeatSummary,
    bdd_count: bddCount,
    bdd_meat_rows_used: bddMeatRowsUsed,
    hts_files: htsFiles,
    hts_groups: htsGroups,
    hts_items: htsItems,
    hde_rows: hdeRows,
    hde_active_rows: hdeActiveRows,
    hde_max_dmg: hdeMaxDmg,
    hds_files: hdsFiles,
    hds_rows: hdsRows,
    hds_max_dmg: hdsMaxDmg,
    max_atk_dmg: maxAtkDmg,
    ailment_tags: ailmentTags,
    mod_files: modFiles,
    mod_bones: modBones,
    mod_meshes: modMeshes,
    mod_size_x_cm: fmtFloat(modSizeX, 2),
    mod_size_y_cm: fmtFloat(modSizeY, 2),
    mod_size_z_cm: fmtFloat(modSizeZ, 2),
    lmt_files: lmtFiles,
    lmt_motions: lmtMotions,
    lmt_max_horiz_cm: fmtFloat(lmtMaxHoriz, 2),
    lmt_max_path_cm: fmtFloat(lmtMaxPath, 2),
    lmt_max_speed_cm_s: fmtFloat(lmtMaxSpeed, 2),
    lmt_max_y_cm: fmtFloat(lmtMaxY, 2),
    wav_total: wavTotal,
    wav_own: wavOwn,
    sbkr_count: sbkrCount,
    srqr_count: srqrCount,
    mss_seqs: mssSeqs,
    mss_calls: mssCalls,
    pts_files: ptsFiles,
    pts_events: ptsEvents,
    arc_sha256_16: sha256Hex(arcBuf).slice(0, 16),
  };
}

// ---------------------------------------------------------------------------
// 2. Pure-Function ARM32 Binary Analysis & Verification Engine (Zero Side Effects)
// ---------------------------------------------------------------------------

export function rdU32(flatBuf, va, off = FLAT_HEADER_OFFSET) {
  return flatBuf.readUInt32LE(va + off);
}

export function rdI32(flatBuf, va, off = FLAT_HEADER_OFFSET) {
  return flatBuf.readInt32LE(va + off);
}

export function rdU16(flatBuf, va, off = FLAT_HEADER_OFFSET) {
  return flatBuf.readUInt16LE(va + off);
}

export function rdF32(flatBuf, va, off = FLAT_HEADER_OFFSET) {
  return flatBuf.readFloatLE(va + off);
}

export function arm32ImmRot(w) {
  const imm = w & 0xff;
  const rot = ((w >>> 8) & 0xf) * 2;
  return ((imm >>> rot) | (imm << (32 - rot))) >>> 0;
}

/**
 * Decode an ARM32 PC-relative switch jump table of the exact compiler idiom:
 *   add rX, pc, #4 ; ldr rY, [rY, rX] ; add pc, rY, rX ; <int32 offsets[0..count-1]>
 */
export function readArm32JumpTable(flatBuf, tableBaseVa, count, off = FLAT_HEADER_OFFSET) {
  const targets = [];
  for (let i = 0; i < count; i++) {
    const rel = rdI32(flatBuf, tableBaseVa + i * 4, off);
    targets.push((tableBaseVa + rel) >>> 0);
  }
  return targets;
}

/**
 * Scan an ARM32 instruction range [startVa, endVa) for data-processing immediate
 * TST/AND instructions (`tst Rn, #imm` or `and[s] Rd, Rn, #imm`) testing `mask`.
 */
export function scanArm32ImmBitTests(flatBuf, startVa, endVa, mask, off = FLAT_HEADER_OFFSET) {
  const hits = [];
  const want = mask >>> 0;
  for (let va = startVa; va < endVa; va += 4) {
    const w = rdU32(flatBuf, va, off);
    if ((w >>> 28) === 0xf) continue;
    if (((w >>> 25) & 7) !== 1) continue; // data-proc imm
    const op = (w >>> 21) & 0xf;
    if (op !== 0 && op !== 8) continue; // AND=0, TST=8
    const imm = arm32ImmRot(w);
    if (imm === want) {
      hits.push({ va, word: w, op: op === 8 ? 'tst' : 'and', rn: (w >>> 16) & 0xf, imm });
    }
  }
  return hits;
}

/**
 * Decode the `cmp rX, #imm; bhi <defaultVa>` guard preceding an ARM32 switch jump table.
 * Searches backwards up to `maxLookback` instructions inside `[fnVa, jtVa)` and fails
 * closed if no `cmp; bhi` pair is found or if the upper bound disagrees with `expectedCount`.
 * If `defaultVa` is a 2-instruction return-0 trampoline (`mov rX, #0; b <exitVa>`),
 * also decodes `defaultExitVa` directly from the binary.
 */
export function decodeArm32SwitchDefault(flatBuf, fnVa, jtVa, expectedCount = null, {
  maxLookback = 16,
  off = FLAT_HEADER_OFFSET,
} = {}) {
  const lo = Math.max(fnVa, jtVa - maxLookback * 4);
  for (let va = jtVa - 4; va >= lo; va -= 4) {
    const w = rdU32(flatBuf, va, off);
    // bhi <target>: cond=0x8 (HI), op=5 (B/BL), L=0 (B)
    if ((w >>> 28) !== 0x8 || ((w >>> 25) & 7) !== 5 || (w & 0x01000000) !== 0) continue;
    if (va - 4 < fnVa) continue;
    const prevW = rdU32(flatBuf, va - 4, off);
    // cmp rX, #imm: cond=0xe (AL), data-proc imm (bits 27..25 = 1), op=10 (CMP)
    if ((prevW >>> 28) !== 0xe || ((prevW >>> 25) & 7) !== 1 || ((prevW >>> 21) & 0xf) !== 10) continue;
    const cmpImm = arm32ImmRot(prevW);
    if (expectedCount !== null && cmpImm !== expectedCount - 1) {
      throw new Error(
        `decodeArm32SwitchDefault: cmp bound mismatch at ${fmtHex(va - 4)} ` +
        `(got ${cmpImm}, expected ${expectedCount - 1} for count=${expectedCount})`,
      );
    }
    let disp = (w & 0x00ffffff) << 2;
    if (disp & 0x02000000) disp -= 0x04000000;
    const defaultVa = (va + 8 + disp) >>> 0;

    // Detect return-0 trampoline at defaultVa: `mov rX, #0; b <exitVa>`
    let defaultExitVa = null;
    if (defaultVa + 8 + off <= flatBuf.length) {
      const w0 = rdU32(flatBuf, defaultVa, off);
      const w1 = rdU32(flatBuf, defaultVa + 4, off);
      const isUncondMovZero = ((w0 & 0xffff0fff) >>> 0) === 0xe3a00000;
      const isUncondB = (w1 >>> 28) === 0xe && ((w1 >>> 25) & 7) === 5 && (w1 & 0x01000000) === 0;
      if (isUncondMovZero && isUncondB) {
        let d1 = (w1 & 0x00ffffff) << 2;
        if (d1 & 0x02000000) d1 -= 0x04000000;
        defaultExitVa = (defaultVa + 4 + 8 + d1) >>> 0;
      }
    }
    return {
      cmpVa: va - 4,
      cmpImm,
      bhiVa: va,
      defaultVa,
      defaultExitVa,
    };
  }
  throw new Error(
    `decodeArm32SwitchDefault: no 'cmp rX,#imm; bhi' guard found in [${fmtHex(lo)}, ${fmtHex(jtVa)})`,
  );
}

/**
 * True if ARM32 word `pw` cannot fall through to `p + 4` or is a function call
 * clobbering AAPCS caller-saved argument registers (`r0..r3`).
 */
function isArm32ControlFlowOrCallBarrier(pw) {
  const cond = pw >>> 28;
  // Unconditional BLX-imm (0xfa.. / 0xfb..)
  if (((pw & 0xfe000000) >>> 0) === 0xfa000000) return true;
  if (cond === 0xf) return false;
  // BL (any cond) or unconditional B
  if (((pw >>> 25) & 7) === 5) {
    if ((pw & 0x01000000) !== 0) return true; // BL
    if (cond === 0xe) return true; // unconditional B ends preceding basic block
  }
  // BLX reg (any cond)
  if ((pw & 0x0ffffff0) === 0x012fff30) return true;
  if (cond !== 0xe) return false;
  // Unconditional BX reg (e.g. bx lr / tail-call bx r1)
  if ((pw & 0x0ffffff0) === 0x012fff10) return true;
  // Unconditional POP/LDM loading PC
  if (((pw >>> 25) & 7) === 4 && (pw & 0x00100000) !== 0 && (pw & 0x8000) !== 0) return true;
  // Unconditional LDR pc, [...]
  if (((pw >>> 26) & 3) === 1 && (pw & 0x00100000) !== 0 && ((pw >>> 12) & 0xf) === 15) return true;
  // Unconditional data-proc writing PC (e.g. mov pc, lr / add pc, rY, rX)
  const top3 = (pw >>> 25) & 7;
  const op = (pw >>> 21) & 0xf;
  const rd = (pw >>> 12) & 0xf;
  if (rd === 15 && (op < 8 || op > 11)) {
    if (top3 === 1) return true;
    if (top3 === 0 && (pw & 0x90) !== 0x90) return true;
  }
  return false;
}

/**
 * Classify how a non-0xf ARM32 instruction writes GPRs (`r0..r14`) and/or CPSR flags.
 */
function decodeArm32GprWrite(pw) {
  const cond = pw >>> 28;
  if (cond === 0xf) return null;
  const top3 = (pw >>> 25) & 7;
  const op = (pw >>> 21) & 0xf;
  const rd = (pw >>> 12) & 0xf;
  const setsFlags = (top3 === 1 || (top3 === 0 && (pw & 0x90) !== 0x90)) && ((pw & 0x00100000) !== 0);

  // MOV rd, #imm
  if (top3 === 1 && op === 13) {
    return { kind: 'imm', rd, cond, val: arm32ImmRot(pw), setsFlags };
  }
  // MOVW rd, #imm16
  if ((pw & 0x0ff00000) === 0x03000000) {
    const val = (((pw >>> 4) & 0xf000) | (pw & 0xfff)) >>> 0;
    return { kind: 'imm', rd, cond, val, setsFlags: false };
  }
  // MOVT rd, #imm16 (clobbers top half -> do not trust earlier bare movw)
  if ((pw & 0x0ff00000) === 0x03400000) {
    return { kind: 'clobber', regsMask: 1 << rd, cond, setsFlags: false };
  }
  // Other data-proc imm/reg writing rd (excluding TST/TEQ/CMP/CMN)
  if (top3 === 1) {
    if (op < 8 || op > 11) return { kind: 'clobber', regsMask: 1 << rd, cond, setsFlags };
    return { kind: 'flags_only', regsMask: 0, cond, setsFlags: true };
  }
  if (top3 === 0) {
    if ((pw & 0x90) !== 0x90) {
      if (op < 8 || op > 11) return { kind: 'clobber', regsMask: 1 << rd, cond, setsFlags };
      return { kind: 'flags_only', regsMask: 0, cond, setsFlags: (pw & 0x00100000) !== 0 };
    }
    // Multiply & 64-bit Long Multiply (bits 7..4 == 0b1001):
    // - 32-bit MUL/MLA (bits 24..22 == 0) and MLS (op == 3, S == 0): writes Rd (bits 19..16)
    // - 64-bit UMULL/UMLAL/SMULL/SMLAL (bits 24..23 == 1) and UMAAL (op == 2, S == 0):
    //   writes both RdHi (bits 19..16) and RdLo (bits 15..12)
    if ((pw & 0xf0) === 0x90) {
      const mulOp = (pw >>> 21) & 0xf;
      if (((pw >>> 22) & 7) === 0 || (mulOp === 3 && (pw & 0x00100000) === 0)) {
        return { kind: 'clobber', regsMask: 1 << ((pw >>> 16) & 0xf), cond, setsFlags: (pw & 0x00100000) !== 0 };
      }
      if (((pw >>> 23) & 3) === 1 || (mulOp === 2 && (pw & 0x00100000) === 0)) {
        const rdHi = (pw >>> 16) & 0xf;
        const rdLo = (pw >>> 12) & 0xf;
        return {
          kind: 'clobber',
          regsMask: (1 << rdHi) | (1 << rdLo),
          cond,
          setsFlags: (((pw >>> 23) & 3) === 1) && ((pw & 0x00100000) !== 0),
        };
      }
    }
    // Extra loads (LDRH/LDRSB/LDRSH/LDRD)
    if (((pw >>> 5) & 3) !== 0) {
      const isLoad = (pw & 0x00100000) !== 0;
      const isLdrd = !isLoad && ((pw >>> 5) & 3) === 2;
      if (isLoad) return { kind: 'clobber', regsMask: 1 << rd, cond, setsFlags: false };
      if (isLdrd) return { kind: 'clobber', regsMask: (1 << rd) | (1 << (rd + 1)), cond, setsFlags: false };
    }
    return null;
  }
  // Single-data load LDR/LDRB
  if (((pw >>> 26) & 3) === 1 && (pw & 0x00100000) !== 0) {
    return { kind: 'clobber', regsMask: 1 << rd, cond, setsFlags: false };
  }
  // Media instructions (UBFX/SBFX/UXTB/UXTH/BFI/etc.)
  if (top3 === 3 && (pw & 0x10) !== 0) {
    return { kind: 'clobber', regsMask: 1 << rd, cond, setsFlags: false };
  }
  // LDM / POP
  if (top3 === 4 && (pw & 0x00100000) !== 0) {
    return { kind: 'clobber', regsMask: pw & 0xffff, cond, setsFlags: false };
  }
  // MRC
  if (((pw >>> 24) & 0xf) === 0xe && (pw & 0x00100010) === 0x00100010) {
    return { kind: 'clobber', regsMask: 1 << rd, cond, setsFlags: false };
  }
  return null;
}

/**
 * Walk backwards within a single basic block ending right before `endBeforeVa`,
 * collecting immediate writes to `r1` and `r2`.
 * Stops on basic-block barriers (unconditional B/BX/POP{pc}/MOV pc, BL/BLX)
 * and stops tracking a register once unconditionally overwritten (or covered by
 * a complementary conditional pair such as `movne; moveq`).
 */
function collectIntraBlockArgImms(flatBuf, endBeforeVa, startVa, lookback, off, via) {
  const r1Vals = [];
  const r2Vals = [];
  let r1Done = false;
  let r2Done = false;
  let r1LastCond = -1;
  let r2LastCond = -1;
  const lo = Math.max(startVa, endBeforeVa - lookback * 4);

  for (let p = endBeforeVa - 4; p >= lo; p -= 4) {
    const pw = rdU32(flatBuf, p, off);
    if (isArm32ControlFlowOrCallBarrier(pw)) break;
    const wr = decodeArm32GprWrite(pw);
    if (!wr) continue;

    if (wr.kind === 'imm') {
      if (wr.rd === 1 && !r1Done) {
        r1Vals.push({ va: p, cond: wr.cond, val: wr.val, via });
        if (wr.cond === 0xe || (r1LastCond >= 0 && r1LastCond === (wr.cond ^ 1))) {
          r1Done = true;
        } else {
          r1LastCond = wr.cond;
        }
      } else if (wr.rd === 2 && !r2Done) {
        r2Vals.push({ va: p, cond: wr.cond, val: wr.val, via });
        if (wr.cond === 0xe || (r2LastCond >= 0 && r2LastCond === (wr.cond ^ 1))) {
          r2Done = true;
        } else {
          r2LastCond = wr.cond;
        }
      }
    } else if (wr.kind === 'clobber' && wr.cond === 0xe) {
      if (wr.regsMask & (1 << 1)) r1Done = true;
      if (wr.regsMask & (1 << 2)) r2Done = true;
    }

    if (wr.setsFlags) {
      r1LastCond = -1;
      r2LastCond = -1;
    }
    if (r1Done && r2Done) break;
  }

  r1Vals.reverse();
  r2Vals.reverse();
  return { r1Vals, r2Vals };
}

function hasInterveningFunctionPrologue(flatBuf, vaA, vaB, off) {
  const lo = Math.min(vaA, vaB) + 4;
  const hi = Math.max(vaA, vaB);
  for (let p = lo; p < hi; p += 4) {
    const w = rdU32(flatBuf, p, off);
    // Unconditional `push {..., lr}` (`stmdb sp!, {..., lr}`) or single-reg `push {lr}` (`str lr, [sp, #-4]!`)
    if (((w & 0xffff4000) >>> 0) === 0xe92d4000 || w === 0xe52de004) return true;
  }
  return false;
}

/**
 * Scan [startVa, endVa) for direct ARM32 `bl targetVa` calls and resolve reaching
 * immediate writes to `r1` / `r2` from both the fallthrough basic block and any
 * intra-function `b`/`b<cond> <callVa>` incoming edges.
 */
export function scanArm32BlCalls(flatBuf, startVa, endVa, targetVa, {
  lookback = 12,
  off = FLAT_HEADER_OFFSET,
} = {}) {
  const tgtWant = targetVa >>> 0;
  const callVas = [];
  for (let va = startVa; va < endVa; va += 4) {
    const w = rdU32(flatBuf, va, off);
    if ((w >>> 28) === 0xf) continue;
    if (((w >>> 25) & 7) !== 5 || !(w & 0x01000000)) continue; // BL
    let disp = (w & 0x00ffffff) << 2;
    if (disp & 0x02000000) disp -= 0x04000000;
    const tgt = (va + 8 + disp) >>> 0;
    if (tgt === tgtWant) callVas.push(va);
  }
  if (callVas.length === 0) return [];

  // Map intra-function `b`/`b<cond> <callVa>` incoming edges targeting any discovered BL site
  const callVaSet = new Set(callVas);
  const incomingMap = new Map();
  for (let va = startVa; va < endVa; va += 4) {
    const w = rdU32(flatBuf, va, off);
    const cond = w >>> 28;
    if (cond === 0xf) continue;
    if (((w >>> 25) & 7) !== 5 || (w & 0x01000000) !== 0) continue; // B / B<cond>
    let disp = (w & 0x00ffffff) << 2;
    if (disp & 0x02000000) disp -= 0x04000000;
    const tgt = (va + 8 + disp) >>> 0;
    if (!callVaSet.has(tgt)) continue;
    if (hasInterveningFunctionPrologue(flatBuf, va, tgt, off)) continue;
    if (!incomingMap.has(tgt)) incomingMap.set(tgt, []);
    incomingMap.get(tgt).push({ from: va, cond });
  }

  const hits = [];
  for (const va of callVas) {
    const ft = collectIntraBlockArgImms(flatBuf, va, startVa, lookback, off, 'fallthrough');
    const r1ByVa = new Map();
    const r2ByVa = new Map();
    for (const x of ft.r1Vals) r1ByVa.set(x.va, x);
    for (const x of ft.r2Vals) r2ByVa.set(x.va, x);

    const incoming = incomingMap.get(va) || [];
    for (const ib of incoming) {
      const br = collectIntraBlockArgImms(flatBuf, ib.from, startVa, lookback, off, ib.from);
      for (const x of br.r1Vals) if (!r1ByVa.has(x.va)) r1ByVa.set(x.va, x);
      for (const x of br.r2Vals) if (!r2ByVa.has(x.va)) r2ByVa.set(x.va, x);
    }

    const r1Vals = [...r1ByVa.values()].sort((a, b) => a.va - b.va);
    const r2Vals = [...r2ByVa.values()].sort((a, b) => a.va - b.va);
    hits.push({
      from: va,
      to: tgtWant,
      r1Vals,
      r2Vals,
      incomingBranches: incoming.map((x) => x.from),
    });
  }
  return hits;
}

/**
 * Decode a `uEm080_00`-style indirect attack-row mapper:
 * reads the static table via PC-relative literal load + verifies `sub==4` `+1000`
 * and bitmask-filtered lookup for `sub!=4`.
 */
export function decodeIndirectRowMapper(flatBuf, {
  fnVa = 0x1003370,
  literalVa = 0x10033d0,
  addPcVa = 0x10033b4,
  hellbladeAddVa = 0x10033c4,
  baseIndex = 38,
  tableCount = 12,
  activeMask = 0xf03,
  scanLo = 0x1000000,
  scanHi = 0x1014000,
  off = FLAT_HEADER_OFFSET,
} = {}) {
  const litDelta = rdU32(flatBuf, literalVa, off);
  const tableVa = (addPcVa + 8 + litDelta) >>> 0;
  const hellbladeWord = rdU32(flatBuf, hellbladeAddVa, off);
  const hellbladeImm = arm32ImmRot(hellbladeWord);

  const tableRows = [];
  for (let i = 0; i < tableCount; i++) {
    const r1 = baseIndex + i;
    const rawVal = rdU32(flatBuf, tableVa + i * 4, off);
    const active = ((activeMask >>> i) & 1) !== 0;
    tableRows.push({
      index: i,
      r1,
      maskActive: active,
      tableValue: rawVal,
      em080_00_result: active ? rawVal : r1,
      em080_04_result: r1 + hellbladeImm,
    });
  }

  const callers = scanArm32BlCalls(flatBuf, scanLo, scanHi, fnVa, { lookback: 10, off });
  return {
    fnVa,
    tableVa,
    hellbladeAddVa,
    hellbladeImm,
    activeMask,
    tableRows,
    callers,
  };
}

/**
 * Walk a `uEnemy` Status-10 reaction script (`{ u32 cmd, u32 arg }` pairs terminated by
 * `cmd === 0xff || cmd === 0xfd || cmd === 0xfe`) and dereference every `cmd === 0`
 * (play-motion) 24-byte motion record (`u16 motionId` at `+0x00`).
 * Fails closed on truncated buffers, out-of-bounds motion pointers, or unterminated scripts.
 */
export function walkReactionScript(flatBuf, scriptVa, {
  roLo = 0x17a0000,
  roHi = 0x17a2400,
  maxSteps = 32,
  off = FLAT_HEADER_OFFSET,
} = {}) {
  if (!Number.isInteger(scriptVa) || scriptVa < 0 || scriptVa + 8 + off > flatBuf.length) {
    throw new RangeError(
      `walkReactionScript: scriptVa ${fmtHex(scriptVa)} out of buffer bounds (len=${flatBuf.length})`,
    );
  }
  const steps = [];
  const motions = [];
  let terminated = false;
  for (let i = 0; i < maxSteps; i++) {
    const cur = scriptVa + i * 8;
    if (cur + 8 + off > flatBuf.length) {
      throw new RangeError(
        `walkReactionScript: truncated script at ${fmtHex(cur)} before terminator (len=${flatBuf.length})`,
      );
    }
    const cmd = rdU32(flatBuf, cur, off);
    const arg = rdU32(flatBuf, cur + 4, off);
    if (cmd === 0xff || cmd === 0xfd || cmd === 0xfe) {
      steps.push({ cmd, arg, term: true });
      terminated = true;
      break;
    }
    let motionId = null;
    let motionStr = null;
    if (cmd === 0) {
      if (arg < roLo || arg + 2 > roHi || arg + 2 + off > flatBuf.length) {
        throw new RangeError(
          `walkReactionScript: cmd=0 motion record ptr ${fmtHex(arg)} out of bounds [${fmtHex(roLo)}, ${fmtHex(roHi)})`,
        );
      }
      motionId = rdU16(flatBuf, arg, off);
      motionStr = fmtMotionId(motionId);
      motions.push({ step: i, entryVa: arg, motionId, motionStr });
    }
    steps.push({ cmd, arg, motionId, motionStr });
  }
  if (!terminated) {
    throw new RangeError(
      `walkReactionScript: script at ${fmtHex(scriptVa)} exceeded maxSteps=${maxSteps} without terminator`,
    );
  }
  return { scriptVa, steps, motions };
}

/**
 * Resolve the PC-relative `.rodata` pointer loaded inside one case snippet of
 * `uEm007_00::Status10` (`0xd37f10`):
 *   ldr r0, [pc, #imm] ; add r0|r1, pc, r0 ; [add r1, r0, #off] ; b 0xd38588|0xd3858c|0xd38560
 */
function resolveStatus10CaseTable(flatBuf, startVa, off = FLAT_HEADER_OFFSET) {
  let basePtr = null;
  let extraOff = 0;
  let flag = null;
  for (let va = startVa; va < startVa + 20; va += 4) {
    const w = rdU32(flatBuf, va, off);
    // ldr r0, [pc, #imm12]
    if ((w & 0x0f7ff000) === 0x051f0000 && ((w >>> 12) & 0xf) === 0) {
      const imm12 = w & 0xfff;
      const u = (w >>> 23) & 1;
      const litVa = (va + 8 + (u ? imm12 : -imm12)) >>> 0;
      const litVal = rdU32(flatBuf, litVa, off);
      // Next insn at va+4 is `add r0/r1, pc, r0` whose PC = (va+4)+8 = va+12
      basePtr = (va + 12 + litVal) >>> 0;
    } else if ((w & 0x0ffff000) === 0x02801000) {
      // add r1, r0, #imm
      extraOff = arm32ImmRot(w);
    } else if (((w >>> 25) & 7) === 5 && !(w & 0x01000000)) {
      // unconditional B
      let disp = (w & 0x00ffffff) << 2;
      if (disp & 0x02000000) disp -= 0x04000000;
      const tgt = (va + 8 + disp) >>> 0;
      if (tgt === 0xd38588) { extraOff = 16; flag = 0; break; }
      if (tgt === 0xd3858c) { flag = 0; break; }
      if (tgt === 0xd38560) { flag = 1; break; }
    }
  }
  return {
    tableVa: basePtr !== null ? ((basePtr + extraOff) >>> 0) : null,
    flag,
  };
}

// ---------------------------------------------------------------------------
// 3. Full Open-[U] ARM32 Closure Extraction (`gu-open-u-arm32-closure.tsv`)
// ---------------------------------------------------------------------------

export const OPEN_U_HEADERS = [
  'target_group',
  'subject',
  'key',
  'grade',
  'va_anchor',
  'secondary_vas',
  'decoded_semantics',
  'positive_control',
  'evidence_detail',
];

function findMovwImmSites(flatBuf, imm16, lo, hi, off = FLAT_HEADER_OFFSET) {
  const out = [];
  for (let va = lo; va < hi; va += 4) {
    const w = rdU32(flatBuf, va, off);
    if ((w & 0x0ff00000) === 0x03000000) {
      const v = (((w >>> 4) & 0xf000) | (w & 0xfff)) >>> 0;
      if (v === imm16) out.push(va);
    }
  }
  return out;
}

/**
 * Extract all Target A, Target B1, Target B2, and Target C rows directly from
 * `main.140.flat.bin` (`flatBuf`), failing closed on any broken anchor invariant.
 */
export function buildOpenUArm32ClosureRows(flatBuf, off = FLAT_HEADER_OFFSET) {
  const rows = [];

  // =========================================================================
  // TARGET A: Four unclassified attack ailment bits
  // =========================================================================
  {
    // Verify HDE/HDS hit-struct loader copy offsets (+0x48=u10, +0x4c=u14, +0x50=ailVal)
    const hitU10Tests_175ff4 = {
      x1: scanArm32ImmBitTests(flatBuf, 0x1767d4, 0x176950, 0x1, off),
      x2: scanArm32ImmBitTests(flatBuf, 0x1767d4, 0x176950, 0x2, off),
      x800: scanArm32ImmBitTests(flatBuf, 0x1767d4, 0x176950, 0x800, off),
      x1000: scanArm32ImmBitTests(flatBuf, 0x1767d4, 0x176950, 0x1000, off),
      x8000: scanArm32ImmBitTests(flatBuf, 0x1767d4, 0x176950, 0x8000, off),
      x400000: scanArm32ImmBitTests(flatBuf, 0x1767d4, 0x176950, 0x400000, off),
    };
    const hitU10Tests_178b00 = {
      x100: scanArm32ImmBitTests(flatBuf, 0x1794e8, 0x1796d0, 0x100, off),
      x800: scanArm32ImmBitTests(flatBuf, 0x1794e8, 0x1796d0, 0x800, off),
      x1000: scanArm32ImmBitTests(flatBuf, 0x1794e8, 0x1796d0, 0x1000, off),
      x8000: scanArm32ImmBitTests(flatBuf, 0x1794e8, 0x1796d0, 0x8000, off),
    };
    const hitFx_17a884_x1000 = scanArm32ImmBitTests(flatBuf, 0x17af00, 0x17b720, 0x1000, off);
    const hitFx_17b754_x208000 = scanArm32ImmBitTests(flatBuf, 0x17b754, 0x17b9c4, 0x208000, off);
    const hitFx_17b754_u14_1 = scanArm32ImmBitTests(flatBuf, 0x17b914, 0x17b964, 0x1, off);
    const hitFx_17b754_u14_2 = scanArm32ImmBitTests(flatBuf, 0x17b914, 0x17b964, 0x2, off);
    const hitFx_17b754_x1000 = scanArm32ImmBitTests(flatBuf, 0x17b754, 0x17b9c4, 0x1000, off);
    const se137Test = scanArm32ImmBitTests(flatBuf, 0x180e80, 0x180fa0, 0x400000, off);

    if (!hitU10Tests_178b00.x100.some((h) => h.va === 0x179668)) {
      throw new Error('Target A invariant failed: expected tst #0x100 at 0x179668');
    }
    if (!hitFx_17a884_x1000.some((h) => h.va === 0x17af68)) {
      throw new Error('Target A invariant failed: expected tst #0x1000 at 0x17af68');
    }
    if (!hitU10Tests_175ff4.x8000.some((h) => h.va === 0x176884)) {
      throw new Error('Target A invariant failed: expected tst #0x8000 at 0x176884');
    }
    if (!hitFx_17b754_u14_1.some((h) => h.va === 0x17b938)) {
      throw new Error('Target A invariant failed: expected andseq #1 at 0x17b938');
    }
    // Verify exact ARM32 short-circuit OR idiom for u14:0x1 at 0x17b934..0x17b93c:
    //   0x17b934: tst ip, #0x20000 (0xe31c0802)
    //   0x17b938: andseq r1, r0, #1 (0x02101001)
    //   0x17b93c: bne 0x17b9a4      (0x1a000018)
    if (
      rdU32(flatBuf, 0x17b934, off) !== 0xe31c0802
      || rdU32(flatBuf, 0x17b938, off) !== 0x02101001
      || rdU32(flatBuf, 0x17b93c, off) !== 0x1a000018
    ) {
      throw new Error('Target A invariant failed: u14:0x1 short-circuit OR idiom mismatch at 0x17b934..0x17b93c');
    }
    if (!se137Test.some((h) => h.va === 0x180f18)) {
      throw new Error('Target A invariant failed: expected tst #0x400000 at 0x180f18');
    }
    // Verify all 3 x0.25 skills (179, 275, 293=0x125) and x0.5 skill (180) in 0x2a3f18..0x2a3fb8
    const sk179 = arm32ImmRot(rdU32(flatBuf, 0x2a3f1c, off));
    const sk275W = rdU32(flatBuf, 0x2a3f30, off);
    const sk275 = (((sk275W >>> 4) & 0xf000) | (sk275W & 0xfff)) >>> 0;
    const sk293W = rdU32(flatBuf, 0x2a3f44, off);
    const sk293 = (((sk293W >>> 4) & 0xf000) | (sk293W & 0xfff)) >>> 0;
    const sk180 = arm32ImmRot(rdU32(flatBuf, 0x2a3fb4, off));
    if (sk179 !== 179 || sk275 !== 275 || sk293 !== 0x125 || sk180 !== 180) {
      throw new Error(`Target A invariant failed: stamina skill ids mismatch (${sk179}/${sk275}/${sk293}/${sk180})`);
    }

    const staminaMinF = rdF32(flatBuf, 0x2a3fd8, off);
    // Scan callers of 0x26935c(pl, mask) (status flag tester on [pl+0x2850]) for masks touching bit 10/11 (0x400/0x800/0xc00)
    const statusFlagCallers = scanArm32BlCalls(flatBuf, 0x160000, 0x450000, 0x26935c, { lookback: 8, off });
    const bit1011Callers = statusFlagCallers
      .filter((c) => c.r1Vals.some((x) => (x.val & 0xc00) !== 0))
      .map((c) => `${fmtHex(c.from)}(r1=${c.r1Vals.map((x) => fmtHex(x.val)).join('/')})`);
    // Also check [pl+0x28c8]/[pl+0x28cc] writers/readers (paired debuff timers next to 0x28c0/0x28c4)
    const sites28c8 = findMovwImmSites(flatBuf, 0x28c8, 0x250000, 0x350000, off).map((v) => fmtHex(v));
    const sites28cc = findMovwImmSites(flatBuf, 0x28cc, 0x250000, 0x350000, off).map((v) => fmtHex(v));
    const sites3234 = findMovwImmSites(flatBuf, 0x3234, 0x250000, 0x350000, off).map((v) => fmtHex(v));
    const sites3236 = findMovwImmSites(flatBuf, 0x3236, 0x250000, 0x350000, off).map((v) => fmtHex(v));
    const sites3242 = findMovwImmSites(flatBuf, 0x3242, 0x250000, 0x350000, off).map((v) => fmtHex(v));
    const sites3244 = findMovwImmSites(flatBuf, 0x3244, 0x250000, 0x350000, off).map((v) => fmtHex(v));

    // Confirm em020_04 row 41 (0x411) arming site at 0xdc1280
    const em020Row41Word = rdU32(flatBuf, 0xdc1280, off);
    const em020Row41Imm = (((em020Row41Word >>> 4) & 0xf000) | (em020Row41Word & 0xfff)) >>> 0;
    if (em020Row41Imm !== 0x411) {
      throw new Error(`Target A invariant failed: expected movweq r2, #0x411 at 0xdc1280, got ${fmtHex(em020Row41Imm)}`);
    }

    rows.push({
      target_group: 'A_AILMENT_BITS',
      subject: 'u10:0x100',
      key: 'stamina_drain',
      grade: '[C]',
      va_anchor: '0x179668',
      secondary_vas: '0x2a62ec;0x2a3e50;0x2a3f18..0x2a3fc8;0x2a3fd8',
      decoded_semantics: 'Direct current stamina drain: delta = -(min(ailVal,150)*6) applied to [pl+0x13e0] clamped to [0.0f, [pl+0x13e4]]; skipped if infinite-stamina timer [pl+0x2904]>0; scaled x0.25 (skills 179/275/293=0x125 at 0x2a3f18..0x2a3f58) or x0.5 (skill 180 at 0x2a3fb0..0x2a3fc8)',
      positive_control: '0x17965c(frenzy u10:0x8000000->0x3246);0x17967c(u10:0x8000->0x3242);skills=179/275/0x125(x0.25),180(x0.5);float@0x2a3fd8=' + fmtFloat(staminaMinF, 1),
      evidence_detail: 'Carriers: em066_00/04 shell01/13 (val=125/150 -> -750/-900 stamina), em076_00 Seltas shell00/01/37 (val=80..120 -> -480..-720)',
    });

    rows.push({
      target_group: 'A_AILMENT_BITS',
      subject: 'u10:0x1000',
      key: 'force_impact_hitfx',
      grade: '[C]',
      va_anchor: '0x17af68',
      secondary_vas: '0x17b69c;0x17afa8..0x17afbc;0x180c04',
      decoded_semantics: 'Force impact/KO hit-effect flag (no status buildup): bypasses hit[86]*part[8]>0 check and unconditionally ORs [outA]|=0x4000 & [outB]|=0x80000 (triggers impact hit-spark VFX & SE 119 at 0x180c04); explains ailVal=0 on em066_04',
      positive_control: `0 hits in 0x175ff4(${hitU10Tests_175ff4.x1000.length})/0x178b00(${hitU10Tests_178b00.x1000.length})/0x17b754(${hitFx_17b754_x1000.length}) vs positive controls 0x1767dc(0x1)/0x176824(0x800)/0x176884(0x8000)/0x176830(0x400000); 2 hits in 0x17a884(${hitFx_17a884_x1000.map((h) => fmtHex(h.va)).join(',')})`,
      evidence_detail: 'Carriers: em066_04 Drilltusk melee rows 12..15 (ailVal=0; heavy boulder-crush swings)',
    });

    rows.push({
      target_group: 'A_AILMENT_BITS',
      subject: 'u10:0x8000',
      key: 'debuff_minor_slot_120s',
      grade: '[C]',
      va_anchor: '0x176884',
      secondary_vas: '0x17967c;0x175f20;0x17b81c;0x2f3914..0x2f3a3c;0x29f85c..0x29f878;0x2fd5b0..0x2fd5c8',
      decoded_semantics: 'Two-tier 120s/60s debuff minor slot ([pl+0x3242] -> timer [pl+0x28c0]=7200.0f or 3600.0f w/ skill 45, paired with major [pl+0x3244]/u10:0x200000 -> [pl+0x28c4]; hit VFX [outVfx]|=0x8000 via tst #0x208000; sets [pl+0x2850] bit 10=0x400 vs bit 11=0x800, cleared by bfc #10,#2 at 0x2fd5b8; independent of defense_down [pl+0x28c8/cc])',
      positive_control: `0x176884/0x17967c/0x17b81c(0x208000); 0x26935c bit10..11 callers=${bit1011Callers.length ? bit1011Callers.join(',') : 'none'}`,
      evidence_detail: `Carriers: em003_00 Khezu melee row 59 (val=10, u1a=43 pin), ems026_00 Bnahabra shell00 rows 0..4 (val=1); sibling refs: 0x3242=[${sites3242.join(',')}], 0x3244=[${sites3244.join(',')}], 0x3234=[${sites3234.join(',')}], 0x3236=[${sites3236.join(',')}], 0x28c8=[${sites28c8.join(',')}], 0x28cc=[${sites28cc.join(',')}]`,
    });

    rows.push({
      target_group: 'A_AILMENT_BITS',
      subject: 'u14:0x1',
      key: 'hitfx_bit22_se137',
      grade: '[C]',
      va_anchor: '0x17b938',
      secondary_vas: '0x17b934..0x17b93c;0x17b9a4..0x17b9ac;0x180f18..0x180f28;0xdc1280',
      decoded_semantics: 'Active hit-effect & sound flag (no player ailment buildup): in fn 0x17b754 (0x17b934..0x17b93c: tst ip,#0x20000; andseq r1,r0,#1; bne 0x17b9a4), ARM32 short-circuit logical OR ((attr & 0x20000) != 0) || ((u14 & 1) != 0) unconditionally sets [outVfx]|=0x400000 (bit 22), which dispatches hit SE 137 at 0x180f18..0x180f28 (fn 0x180c84)',
      positive_control: `0 buildup hits for u14:0x1 in 0x175ff4/0x178b00/0x175918 (vs u14:0x2 bleed @0x176860/0x17b948, 0x4..0x100 in same blocks); positive hits 0x17b934(tst ip,#0x20000)+0x17b938(andseq r1,r0,#1)+0x17b93c(bne 0x17b9a4) & 0x180f18(tst #0x400000 -> SE 137)`,
      evidence_detail: 'Sole retail carrier: em020_04 Rustrazor Ceanataur melee row 41 (0x411 armed at 0xdc1280 for motion 2:33=0x221, dmg=40, ailVal=25; residual [U]: ailVal=25 has no player buildup consumer)',
    });
  }

  // =========================================================================
  // TARGET B1: uEm080_00 indirect attack-row mapper 0x1003370 + 0x16a8dc0 + 35 callers
  // =========================================================================
  {
    const b1 = decodeIndirectRowMapper(flatBuf, { off });
    if (b1.tableVa !== 0x16a8dc0 || b1.hellbladeImm !== 1000) {
      throw new Error(`Target B1 invariant failed: tableVa=${fmtHex(b1.tableVa)}, hellbladeImm=${b1.hellbladeImm}`);
    }
    rows.push({
      target_group: 'B1_EM080_ROW_MAPPER',
      subject: 'uEm080_00::mapAttackRow',
      key: 'function_contract',
      grade: '[C]',
      va_anchor: fmtHex(b1.fnVa),
      secondary_vas: `0x10033b4;${fmtHex(b1.hellbladeAddVa)};0x10033d0;${fmtHex(b1.tableVa)}`,
      decoded_semantics: `Reads sub=[this+0xb5f5]: if sub==4 (em080_04 Hellblade) returns r1+${b1.hellbladeImm}; else if r1 in [38..49] and ((0xf03>>(r1-38))&1) returns u32[0x16a8dc0+(r1-38)*4]; else returns r1`,
      positive_control: `35 direct bl 0x1003370 callers verified in 0x1000000..0x1014000; static table 12 u32 entries=[${b1.tableRows.map((r) => r.tableValue).join(',')}]`,
      evidence_detail: `Active em080_00 remaps: 38->32, 39->33, 46->43, 47->44, 48->48, 49->49; em080_04 unconditionally adds +1000 to select em080_04_attackdata[r1]`,
    });

    for (const r of b1.tableRows) {
      rows.push({
        target_group: 'B1_EM080_ROW_MAPPER',
        subject: 'static_table_0x16a8dc0',
        key: `r1=${r.r1}`,
        grade: '[C]',
        va_anchor: fmtHex(b1.tableVa + r.index * 4),
        secondary_vas: '0x1003394..0x10033c8',
        decoded_semantics: `idx=${r.index}; bit_0xf03=${r.maskActive ? 1 : 0}; table_u32=${r.tableValue}; em080_00->${r.em080_00_result}; em080_04->${r.em080_04_result}`,
        positive_control: 'verified_u32_read_via_0x10033d0_literal',
        evidence_detail: r.maskActive
          ? (r.tableValue !== r.r1 ? `remapped (${r.r1}->${r.tableValue} on em080_00)` : `identity via table (${r.r1}->${r.tableValue})`)
          : `masked out by 0xf03 (passes through r1=${r.r1} on em080_00; dead table slot=${r.tableValue})`,
      });
    }

    for (const c of b1.callers) {
      const r1Summary = c.r1Vals.length
        ? c.r1Vals.map((x) => `${x.val}(@${fmtHex(x.va)})`).join('|')
        : 'dynamic_r1';
      const mapped00 = c.r1Vals.length
        ? c.r1Vals.map((x) => {
            const tr = b1.tableRows.find((t) => t.r1 === x.val);
            return tr ? tr.em080_00_result : x.val;
          }).join('|')
        : 'dynamic';
      const mapped04 = c.r1Vals.length
        ? c.r1Vals.map((x) => x.val + b1.hellbladeImm).join('|')
        : 'dynamic+1000';
      const inBInfo = c.incomingBranches && c.incomingBranches.length
        ? `;incoming_b=[${c.incomingBranches.map((v) => fmtHex(v)).join(',')}]`
        : '';
      rows.push({
        target_group: 'B1_EM080_ROW_MAPPER',
        subject: 'caller_bl_0x1003370',
        key: fmtHex(c.from),
        grade: '[C]',
        va_anchor: fmtHex(c.from),
        secondary_vas: fmtHex(b1.fnVa),
        decoded_semantics: `r1_in=${r1Summary}; em080_00_row=${mapped00}; em080_04_row=${mapped04}`,
        positive_control: 'direct_arm32_bl_target_0x1003370',
        evidence_detail: `cfg_r1_writes=${c.r1Vals.length}${inBInfo}`,
      });
    }
  }

  // =========================================================================
  // TARGET B2: uEm007_00 Status 10 reaction table dispatch (3:12 / 3:22 / 9:17)
  // =========================================================================
  {
    const jtBase = 0xd37f3c;
    const jtTargets = readArm32JumpTable(flatBuf, jtBase, 204, off);
    const activeSubs = [];
    for (let i = 0; i < jtTargets.length; i++) {
      if (jtTargets[i] !== 0xd382c4) activeSubs.push({ sub: i + 7, tgt: jtTargets[i] });
    }
    if (activeSubs.length !== 55) {
      throw new Error(`Target B2 invariant failed: expected 55 active Status 10 subActions, got ${activeSubs.length}`);
    }

    // Helper: expand every branch of a Status 10 subAction into { branchLabel, codeVa, tableVa, flag, script }
    const expandedBranches = [];
    const sub7Jt = readArm32JumpTable(flatBuf, 0xd38290, 7, off);
    const sub20Jt = readArm32JumpTable(flatBuf, 0xd38304, 7, off);

    const recordBranch = (sub, branchLabel, codeVa) => {
      const resolved = resolveStatus10CaseTable(flatBuf, codeVa, off);
      const script = resolved.tableVa ? walkReactionScript(flatBuf, resolved.tableVa, { off }) : null;
      expandedBranches.push({ sub, branchLabel, codeVa, tableVa: resolved.tableVa, flag: resolved.flag, script });
    };

    for (const a of activeSubs) {
      if (a.sub === 7) {
        for (let d = 1; d <= 7; d++) recordBranch(7, `mode=${d}`, sub7Jt[d - 1]);
        recordBranch(7, 'mode=default', 0xd38664);
      } else if (a.sub === 20) {
        for (let d = 1; d <= 7; d++) recordBranch(20, `mode=${d}`, sub20Jt[d - 1]);
        recordBranch(20, 'mode=default', 0xd386c4);
      } else if (a.sub === 32) {
        recordBranch(32, 'dir==2', 0xd3852c);
        recordBranch(32, 'dir!=2', 0xd38654);
      } else if (a.sub === 114) {
        recordBranch(114, 'mode==6', 0xd38450);
        recordBranch(114, 'mode!=6', 0xd38644);
      } else {
        recordBranch(a.sub, 'direct', a.tgt);
      }
    }

    // Also scan ENTIRE uEm007_00 .rodata 0x17a0000..0x17a2400 for 24-byte motion records
    // carrying 0x030c (3:12), 0x0316 (3:22), or 0x0911 (9:17)
    const targetMotionIds = new Map([[0x030c, '3:12'], [0x0316, '3:22'], [0x0911, '9:17']]);
    const rodataHits = [];
    for (let va = 0x17a0000; va < 0x17a2400; va += 2) {
      const u16 = rdU16(flatBuf, va, off);
      if (targetMotionIds.has(u16)) {
        // Find which expanded Status 10 branches reference this exact entry VA
        const refs = expandedBranches
          .filter((b) => b.script && b.script.motions.some((m) => m.entryVa === va))
          .map((b) => `10:${b.sub}(${b.branchLabel}@${fmtHex(b.tableVa)})`);
        // Also find ANY raw u32 pointer in 0x17a0000..0x17a2400 equal to `va`
        const rawPtrs = [];
        for (let p = 0x17a0000; p < 0x17a2400; p += 4) {
          if (rdU32(flatBuf, p, off) === (va >>> 0)) rawPtrs.push(fmtHex(p));
        }
        rodataHits.push({
          va,
          motionId: u16,
          motionStr: targetMotionIds.get(u16),
          status10Refs: refs,
          rawPtrs,
        });
      }
    }

    rows.push({
      target_group: 'B2_EM007_HORN_REACTION',
      subject: 'uEm007_00::Status10_dispatch',
      key: 'dispatcher_0xd37f10',
      grade: '[C]',
      va_anchor: '0xd37f10',
      secondary_vas: '0xd35e58;0x9e8e8..0x9e9a8;0xa134c',
      decoded_semantics: 'uEm007_00 Status 10 ([em+0x73e0]==10) switches on subAction=[em+0x73e1] (range 7..210, 55 active subActions) -> loads PC-relative reaction script table ({u32 cmd, u32 arg}, cmd=0 -> 24B motion entry with u16 motionId@+0) and tail-calls 0xa134c(em, tablePtr, flag); 0x9e97c reads [1428+0x5ccb]&7 (hit dir), 0x9e994 reads ubfx([1428+0x5ccb],3,3) (flinch/part mode 0..7)',
      positive_control: `55 active subActions decoded; ${expandedBranches.filter((b) => b.script && b.script.motions.length > 0).length}/${expandedBranches.length} branches yield valid cmd=0 motion records`,
      evidence_detail: `rodata 0x17a0000..0x17a2400 scan for 3:12/3:22/9:17 found ${rodataHits.length} hits: ${rodataHits.map((h) => `${h.motionStr}@${fmtHex(h.va)}<-${h.status10Refs.join('|') || 'rawPtrs:' + (h.rawPtrs.join(',') || 'none')}`).join('; ')}`,
    });

    // Emit EVERY branch of Status 10:20 (1st horn break / ground heavy flinch) and Status 10:114 (2nd horn break PartsLoss)
    for (const b of expandedBranches.filter((x) => x.sub === 20 || x.sub === 114)) {
      const mList = b.script && b.script.motions.length
        ? b.script.motions.map((m) => `${m.motionStr}(${fmtHex(m.motionId, 4)}@${fmtHex(m.entryVa)})`).join(' -> ')
        : 'none';
      const stepList = b.script
        ? b.script.steps.map((s) => s.term ? `END(${fmtHex(s.cmd)})` : `cmd=${s.cmd}:${fmtHex(s.arg)}`).join(',')
        : 'none';
      rows.push({
        target_group: 'B2_EM007_HORN_REACTION',
        subject: `Status_10:${b.sub}`,
        key: b.branchLabel,
        grade: '[C]',
        va_anchor: fmtHex(b.codeVa),
        secondary_vas: b.tableVa ? fmtHex(b.tableVa) : 'none',
        decoded_semantics: `flag=${b.flag}; motions=${mList}`,
        positive_control: `walkReactionScript(${b.script ? b.script.steps.length : 0} steps)`,
        evidence_detail: `steps=[${stepList}]`,
      });
    }

    // Emit EVERY hit of 3:12, 3:22, 9:17 across all Status 10 subActions + rodata
    for (const h of rodataHits) {
      let extraScriptInfo = '';
      if (h.status10Refs.length === 0 && h.rawPtrs.length > 0) {
        // Walk backwards in 8-byte {cmd, arg} script pairs from rawPtr-4 to locate true script start
        const stepVa = parseInt(h.rawPtrs[0], 16) - 4;
        let scriptStart = stepVa;
        while (scriptStart - 8 >= 0x17a0000) {
          const prevCmd = rdU32(flatBuf, scriptStart - 8, off);
          if (prevCmd === 0xff || prevCmd === 0xfd || prevCmd === 0xfe) break;
          scriptStart -= 8;
        }
        const fullScript = walkReactionScript(flatBuf, scriptStart, { off });
        const stepIdx = (stepVa - scriptStart) / 8;
        const seqStr = fullScript.motions.map((m) => m.motionStr).join('->');
        extraScriptInfo = `; script_start=${fmtHex(scriptStart)} (step ${stepIdx} @${fmtHex(stepVa)}; seq=${seqStr})`;
      }
      rows.push({
        target_group: 'B2_EM007_HORN_REACTION',
        subject: `reqId108_motion_${h.motionStr}`,
        key: fmtHex(h.va),
        grade: h.status10Refs.length > 0 ? '[C]' : '[B]',
        va_anchor: fmtHex(h.va),
        secondary_vas: h.rawPtrs.join(';') || 'none',
        decoded_semantics: h.status10Refs.length > 0
          ? `Dispatched by Status 10: ${h.status10Refs.join(', ')}`
          : `Present in uEm007_00 .rodata at ${fmtHex(h.va)}; raw ptrs=[${h.rawPtrs.join(',') || 'none'}]${extraScriptInfo} (not reached by 0xd37f10 Status 10 jump table)`,
        positive_control: `u16@${fmtHex(h.va)}=${fmtHex(h.motionId, 4)} (${h.motionStr})`,
        evidence_detail: `all_55_Status10_subActions_checked`,
      });
    }
    // Positive-control check for any of 3:12 / 3:22 / 9:17 with 0 hits in 0x17a0000..0x17a2400
    for (const [mid, mstr] of targetMotionIds.entries()) {
      if (!rodataHits.some((h) => h.motionId === mid)) {
        rows.push({
          target_group: 'B2_EM007_HORN_REACTION',
          subject: `reqId108_motion_${mstr}`,
          key: 'not_in_uEm007_rodata',
          grade: '[C]',
          va_anchor: '0x17a0000..0x17a2400',
          secondary_vas: '0xd37f10',
          decoded_semantics: `${mstr} (${fmtHex(mid, 4)}) has 0 occurrences in uEm007_00 .rodata reaction table 0x17a0000..0x17a2400 and 0 direct 0xaff40 calls in uEm007_00`,
          positive_control: `Same scanner hit ${rodataHits.map((h) => `${h.motionStr}@${fmtHex(h.va)}`).join(', ')} in identical range`,
          evidence_detail: 'May be dispatched by base uEnemy shared table or unused animation slot [U]',
        });
      }
    }
  }

  // =========================================================================
  // TARGET C: Five core Deviant classes EMC op 0x6f (vtable[+0x214] / vt[133])
  // =========================================================================
  const TARGET_C_SPECS = [
    {
      cls: 'uEm001_00',
      vtableVa: 0x179acf8,
      expectedFn: 0xcf4740,
      jtVa: 0xcf4778,
      minCase: 1,
      count: 15,
      cases: {
        1: ['[C]', 'Consecutive-action counter [[cac0]+21]: >2->2, ==2->1, <2->0 (inc@0xcf092c, rst@0xcf0970/0xcf0004)'],
        2: ['[C]', 'Nest/map-area check via vt[39] mapId=[em+0x1053]: map 0->0, map 182 & area==8 ->2, map 11 & area==5 ->2, else 0'],
        3: ['[C]', 'Default exit -> returns 0 via shared epilogue 0xcf4b88 (r6 zeroed at 0xcf4768; out-of-range bhi default=0xcf4b40)'],
        4: ['[C]', 'Default exit -> returns 0 via shared epilogue 0xcf4b88 (r6 zeroed at 0xcf4768; out-of-range bhi default=0xcf4b40)'],
        5: ['[C]', 'Default exit -> returns 0 via shared epilogue 0xcf4b88 (r6 zeroed at 0xcf4768; out-of-range bhi default=0xcf4b40)'],
        6: ['[C]', 'Airborne/hover gate: 0xb71f8(em,3)!=0 || *(f32*)([cac0]+0x10)>0.0f'],
        7: ['[C]', 'Multi-target switch (1 prior target [cac0+80]): scans 4 players in same area [0x1054], tries retarget via 0xc6e14+0xc46c8'],
        8: ['[C]', 'Multi-target switch (2 prior targets [cac0+80],[cac0+81]): scans 4 players in same area [0x1054], tries retarget via 0xc6e14+0xc46c8'],
        9: ['[C]', 'Species discriminator: [em+0xb5f4] != 1 (1=Rathian/Dreadqueen, 2=Rathalos/Dreadking)'],
        10: ['[C]', 'Cooldown ready gate: *(f32*)([cac0]+0x1c) <= 0.0f (set to 10800.0f=180s on action 74 at 0xcf06f4)'],
        11: ['[C]', 'Default exit -> returns 0 via shared epilogue 0xcf4b88 (r6 zeroed at 0xcf4768; out-of-range bhi default=0xcf4b40)'],
        12: ['[C]', 'AI movement/flight state flag: [[cac0]+128] != 0 (zeroed@0xcf00fc, branched@0xcf01bc/0xcf0410/0xcf043c)'],
        13: ['[C]', 'Default exit -> returns 0 via shared epilogue 0xcf4b88 (r6 zeroed at 0xcf4768; out-of-range bhi default=0xcf4b40)'],
        14: ['[C]', 'Timer active gate: *(f32*)([cac0]+0x2c) >= 0.0f (set to 1800.0f=30s at 0xcf0c88, ticked@0xcf13d0)'],
        15: ['[C]', 'Deviant intact-wing airborne flash immunity: em_id in {1,2} && sub==4 && [cac0+131]==0 && ([1428+442]|2)==3'],
      },
    },
    {
      cls: 'uEm007_00',
      vtableVa: 0x17a059c,
      expectedFn: 0xd39c90,
      jtVa: 0xd39cb0,
      minCase: 0,
      count: 24,
      cases: {
        0: ['[C]', 'One-shot action (7,7) latch: [[cac0]+9] == 0 (latched to 1 at 0xd35fc0)'],
        1: ['[C]', 'Elapsed-time threshold gate: *(f32*)([cac0]+0xc) >= *(f32*)([cac0]+0x10) (accumulated@0xd36068 vs threshold@0xd36038)'],
        2: ['[C]', 'Current motion check: 0xb0a0c(em, 0x20f) != 0 (checks [em+0x4b4] == motion 2:15)'],
        3: ['[C]', 'Sub-layer mismatch gate: own [em+0x1065] == [cac0+11] && != target [0x1065]'],
        4: ['[C]', 'Arena/pillar gimmick check (maps 5/248, area 10, sub-layer in {2,3}, calls 0x497ac/0x501024/0x4fffd4) -> 0/1/2/3'],
        5: ['[C]', 'Default fallback -> returns 0'],
        6: ['[C]', 'Default fallback -> returns 0'],
        7: ['[C]', 'Default fallback -> returns 0'],
        8: ['[C]', 'Default fallback -> returns 0'],
        9: ['[C]', 'Default fallback -> returns 0'],
        10: ['[C]', 'Default fallback -> returns 0'],
        11: ['[C]', '2-count combo/charge limiter: if [[cac0]+1]<2 returns 1, else resets [[cac0]+1]=0 and returns 0 (inc@0xd3594c, dec@0xd35814)'],
        12: ['[C]', 'Default fallback -> returns 0'],
        13: ['[C]', 'Default fallback -> returns 0'],
        14: ['[C]', 'Default fallback -> returns 0'],
        15: ['[C]', 'Default fallback -> returns 0'],
        16: ['[C]', 'Default fallback -> returns 0'],
        17: ['[C]', 'Default fallback -> returns 0'],
        18: ['[C]', 'Default fallback -> returns 0'],
        19: ['[C]', 'Default fallback -> returns 0'],
        20: ['[C]', 'Bloodbath Diablos phase enum: returns [1428+443] (1=calm, 2/3=enraged/Phase1, 4=Massacre Demon Phase2)'],
        21: ['[C]', 'Intact/single-broken horn check: getHornBreakLevel(0xd35d1c) < 2'],
        22: ['[C]', 'Bloodbath Phase 2 attack cooldown active: *(f32*)([cac0]+0x64) > 0.0f (loaded from actionTune*60 at 0xd357fc)'],
        23: ['[C]', 'Action cooldown active: *(f32*)([cac0]+0x68) > 0.0f (loaded from actionTune[12]*60 at 0xd358f0)'],
      },
    },
    {
      cls: 'uEm080_00',
      vtableVa: 0x17f1d44,
      expectedFn: 0x1002fe4,
      jtVa: 0x1003008,
      minCase: 0,
      count: 8,
      cases: {
        0: ['[C]', 'Tail heated/glowing: ([1428+443] & 2)!=0 || ([0xcad0] | 1)==3'],
        1: ['[C]', 'Tail sharpened/unheated: ([1428+443] & 1)!=0 && ([0xcad0] | 1)!=3'],
        2: ['[C]', 'Throat heated flag: ubfx([1428+443], 2, 1) (bit 2)'],
        3: ['[C]', 'Tail severed AND sharpened/unheated: (case 1) & ([1428+948] & 1)'],
        4: ['[C]', 'Tail severed flag: [1428+948] & 1'],
        5: ['[C]', 'Hellblade blast-charge encoding of [1428+443]&0x18: 0x18->3(tail+throat), 0x10->1(throat), 0x08->2(tail), 0->0'],
        6: ['[C]', 'Hellblade blast-tail elapsed gate: sub==4 && *(f32*)[0xcac0] > actionTune[47]*60.0f (reset@0x1007a58)'],
        7: ['[C]', 'Hellblade blast-throat elapsed gate: sub==4 && *(f32*)[0xcac4] > actionTune[48]*60.0f (reset@0x1002aa8)'],
      },
    },
    {
      cls: 'uEm081_00',
      vtableVa: 0x17f3280,
      expectedFn: 0x101c958,
      jtVa: 0x101c980,
      minCase: 0,
      count: 16,
      cases: {
        0: ['[C]', 'Consecutive-action counter [em+0xcb00]: >2->2, ==2->1, <2->0 (inc@0x1015604, kept on act 18/21, rst@0x1014604/0x1015634/0x10157dc)'],
        1: ['[C]', 'All 3 parts charged: head([0xcb01]|1)==3 && wings([0xcb02]|1)==3 && tail([0xcb03]|1)==3'],
        2: ['[C]', 'Head charged: ([em+0xcb01] | 1) == 3'],
        3: ['[C]', 'Wings charged: ([em+0xcb02] | 1) == 3'],
        4: ['[C]', 'Tail charged: ([em+0xcb03] | 1) == 3'],
        5: ['[C]', 'Boltreaver all-3 overdrive ready: [0xcb06]>=200 && [0xcb07]>=200 && [0xcb08]>=200'],
        6: ['[C]', 'Head overdrive gauge ready: [em+0xcb06] >= 200'],
        7: ['[C]', 'Wings overdrive gauge ready: [em+0xcb07] >= 200'],
        8: ['[C]', 'Tail overdrive gauge ready: [em+0xcb08] >= 200'],
        9: ['[C]', 'Global post-discharge cooldown ready: *(f32*)[em+0xcb10] <= 0.0f (ticked@0x10147fc)'],
        10: ['[C]', 'Head post-discharge cooldown ready: *(f32*)[em+0xcb14] <= 0.0f (ticked@0x1014834)'],
        11: ['[C]', 'Wings post-discharge cooldown ready: *(f32*)[em+0xcb18] <= 0.0f (ticked@0x101486c)'],
        12: ['[C]', 'Tail post-discharge cooldown ready: *(f32*)[em+0xcb1c] <= 0.0f (ticked@0x10148a4)'],
        13: ['[C]', 'Head remaining charge-time tier 0..5: floor((200-[0xcb06])/(rageMult*rankMult)) thresholds 11/16/21/26/31 (actionTune[28]/[29])'],
        14: ['[C]', 'Wings remaining charge-time tier 0..5: floor((200-[0xcb07])/(rageMult*rankMult)) thresholds 11/16/21/26/31'],
        15: ['[C]', 'Tail remaining charge-time tier 0..5: floor((200-[0xcb08])/(rageMult*rankMult)) thresholds 11/16/21/26/31'],
      },
    },
    {
      cls: 'uEm082_00',
      vtableVa: 0x17f5548,
      expectedFn: 0x103a680,
      jtVa: 0x103a6a0,
      minCase: 0,
      count: 11,
      cases: {
        0: ['[C]', 'Head broken: 0x9d428(em, 0) >= dtbparts[sub==4 ? 0 : 1]'],
        1: ['[C]', 'Either foreclaw broken: 0x9d428(1) or 0x9d428(2) >= dtbparts[sub==4 ? 1 : 2]'],
        2: ['[C]', 'Dorsal fin broken: 0x9d428(em, 6) >= dtbparts[sub==4 ? 4 : 5]'],
        3: ['[C]', 'Tail part-break threshold reached: 0x9d428(em, 5) >= dtbparts[sub==4 ? 3 : 4]'],
        4: ['[C]', 'Tail severed: vt[220](em, 1)'],
        5: ['[C]', 'One-shot action latch: [em+0xcb94] != 0 (latched to 1 at 0x103a448)'],
        6: ['[C]', 'Non-fatigued OR post-fatigue recovery done: !isFatigued(0x816d0) ? 1 : ([em+0xcb95] != 0) (cleared on fatigue enter@0x103833c, set on exit@0x1038384/0x103a450)'],
        7: ['[C]', 'Entity flag mask 0x440: 0x95c8c(em) != 0 (([em+0x1404] & 0x440) != 0)'],
        8: ['[C]', 'Soulseer awakened blue-flame eye state: ubfx([1428+443], 1, 1) (bit 1)'],
        9: ['[C]', 'Groomed bubbly foreclaws state: ubfx([1428+443], 2, 1) (bit 2)'],
        10: ['[C]', 'Groomed bubbly tail state: ubfx([1428+443], 3, 1) (bit 3)'],
      },
    },
  ];

  for (const spec of TARGET_C_SPECS) {
    const actualFn = rdU32(flatBuf, spec.vtableVa + 0x214, off);
    if (actualFn !== spec.expectedFn) {
      throw new Error(`Target C invariant failed for ${spec.cls}: vtable[+0x214]=${fmtHex(actualFn)}, expected ${fmtHex(spec.expectedFn)}`);
    }
    // Dynamically decode `cmp rX, #imm; bhi defaultVa` (up to 16 insns before jtVa; fail-closed)
    const swDef = decodeArm32SwitchDefault(flatBuf, spec.expectedFn, spec.jtVa, spec.count, { maxLookback: 16, off });
    const defTag = swDef.defaultExitVa !== null
      ? `${fmtHex(swDef.defaultVa)}(exit=${fmtHex(swDef.defaultExitVa)})`
      : fmtHex(swDef.defaultVa);
    const jt = readArm32JumpTable(flatBuf, spec.jtVa, spec.count, off);
    for (let i = 0; i < spec.count; i++) {
      const caseNum = spec.minCase + i;
      const handlerVa = jt[i];
      const [grade, sem] = spec.cases[caseNum];
      const isDefault = handlerVa === swDef.defaultVa
        || (swDef.defaultExitVa !== null && handlerVa === swDef.defaultExitVa);
      rows.push({
        target_group: 'C_EMC_OP6F_VT133',
        subject: spec.cls,
        key: `case_${caseNum}`,
        grade,
        va_anchor: fmtHex(handlerVa),
        secondary_vas: `${fmtHex(spec.vtableVa)}+0x214=${fmtHex(actualFn)};jt=${fmtHex(spec.jtVa)}[${i}];def=${defTag}`,
        decoded_semantics: sem,
        positive_control: `vtable[133]==${fmtHex(spec.expectedFn)};bhi@${fmtHex(swDef.bhiVa)};is_default=${isDefault ? 1 : 0}`,
        evidence_detail: `switch_case=${caseNum} (range ${spec.minCase}..${spec.minCase + spec.count - 1})`,
      });
    }
  }

  return rows;
}

// ---------------------------------------------------------------------------
// 4. Full Pipeline Runner (`--run`)
// ---------------------------------------------------------------------------

export function runExtraction({
  romfsDir = resolveSmallEnemyArcDir(),
  flatPath = process.env.MHGU_FLAT || process.env.MHGU_FLAT_BIN || process.env.FLAT || null,
  slotMapPath = path.join(MHGU_REPO_ROOT, 'docs', 'data', 'json', 'monster-slot-map.json'),
  outDir = process.env.MHGU_KB_OUT || process.env.MHGU_KB_OUT_DIR || null,
} = {}) {
  const resolvedRomfs = resolveSmallEnemyArcDir(romfsDir);
  if (!resolvedRomfs) throw new Error('Missing RomFS / enemy ARC directory: pass --romfs <dir> or set MHGU_ROMFS');
  if (!flatPath) throw new Error('Missing flat binary path: pass --flat <path> or set MHGU_FLAT');
  if (!outDir) throw new Error('Missing output directory: pass --out-dir <dir> or set MHGU_KB_OUT');
  fs.mkdirSync(outDir, { recursive: true });

  // Load slot/name map (zero hardcoded retail strings inside tool)
  const slotMapArr = JSON.parse(fs.readFileSync(slotMapPath, 'utf8'));
  const smallByEmid = new Map();
  for (const it of slotMapArr) {
    if (it.kind === 'small') smallByEmid.set(Number(it.emid), it);
  }

  // Enumerate all ems*.arc files deterministically
  const arcFiles = fs.readdirSync(resolvedRomfs)
    .filter((f) => /^ems\d+_\d+\.arc$/i.test(f))
    .sort((a, b) => a.localeCompare(b, 'en'));

  // Keep local romfsDir alias in sync for downstream path.join(romfsDir, ...) calls inside runExtraction
  romfsDir = resolvedRomfs;
  const smallRows = [];
  for (const fname of arcFiles) {
    const em = fname.replace(/\.arc$/i, '');
    const m = em.match(/^ems(\d+)_(\d+)$/i);
    const unitNo = m ? parseInt(m[1], 10) : 0;
    const emid = 4096 + unitNo;
    const meta = smallByEmid.get(emid);
    const isDummyRock = unitNo >= 100 && unitNo <= 106;
    const nameEn = meta && meta.en && meta.en !== '?'
      ? meta.en
      : (isDummyRock ? `DummyRock${unitNo - 100}` : em);
    const nameCn = meta && meta.cn ? meta.cn : em;
    const slot = meta ? meta.slot : -1;

    const arcBuf = fs.readFileSync(path.join(romfsDir, fname));
    smallRows.push(extractSmallMonsterFromArcBuf(arcBuf, {
      em,
      arcSource: fname,
      isPrimaryArc: 1,
      slot,
      emid,
      nameEn,
      nameCn,
      filterSubstr: null,
    }));
  }

  // Embedded ems099_00 inside em084_00.arc
  const em084Path = path.join(romfsDir, 'em084_00.arc');
  if (!fs.existsSync(em084Path)) {
    throw new Error(`Missing host archive for embedded ems099_00: ${em084Path}`);
  }
  const em084Buf = fs.readFileSync(em084Path);
  smallRows.push(extractSmallMonsterFromArcBuf(em084Buf, {
    em: 'ems099_00',
    arcSource: 'em084_00.arc',
    isPrimaryArc: 0,
    slot: -1,
    emid: 4096 + 99,
    nameEn: 'NakarkosTentacleSub',
    nameCn: '骸龙触手子单元(内嵌)',
    filterSubstr: 'ems099',
  }));

  // Sort deterministically by `em`
  smallRows.sort((a, b) => a.em.localeCompare(b.em, 'en'));

  const smallTsvPath = path.join(outDir, 'gu-small-monsters-all43.tsv');
  const smallTsv = formatTsv(SMALL_MONSTER_HEADERS, smallRows);
  fs.writeFileSync(smallTsvPath, smallTsv, 'utf8');

  // ARM32 open-[U] closure
  const flatBuf = fs.readFileSync(flatPath);
  const closureRows = buildOpenUArm32ClosureRows(flatBuf, FLAT_HEADER_OFFSET);
  const closureTsvPath = path.join(outDir, 'gu-open-u-arm32-closure.tsv');
  const closureTsv = formatTsv(OPEN_U_HEADERS, closureRows);
  fs.writeFileSync(closureTsvPath, closureTsv, 'utf8');

  return {
    smallTsvPath,
    smallRowsCount: smallRows.length,
    smallSha256: sha256Hex(Buffer.from(smallTsv, 'utf8')),
    closureTsvPath,
    closureRowsCount: closureRows.length,
    closureSha256: sha256Hex(Buffer.from(closureTsv, 'utf8')),
    closureRows,
    smallRows,
  };
}

// ---------------------------------------------------------------------------
// 5. Zero-Retail Synthetic Self-Test (`--selftest`)
// ---------------------------------------------------------------------------

function buildSyntheticDttune({ baseHp = 123, meatCut = 150, hasL1 = true } = {}) {
  const buf = Buffer.alloc(0x140, 0);
  buf.write('DTT\0', 0, 'latin1');
  buf.writeUInt32LE(0x0133a06c, 4);
  buf[0x12] = hasL1 ? 0 : 1; // 0 => L1 present
  buf.writeUInt32LE(baseHp, 0x38);
  // L0 at 0x8c: 8 x 10 B rows
  const meatOff = 0x8c;
  // Row 0: active with physical > 100
  const r0 = [meatCut, 120, 110, 50, 40, 30, 20, 10, 200, 0x64];
  for (let i = 0; i < 10; i++) buf[meatOff + i] = r0[i];
  // Rows 1..7: empty 100 fill
  for (let r = 1; r < 8; r++) {
    for (let i = 0; i < 10; i++) buf[meatOff + r * 10 + i] = 100;
  }
  if (hasL1) {
    const l1Off = meatOff + 80;
    const l1r0 = [80, 80, 80, 50, 50, 50, 50, 50, 50, 0x64];
    for (let i = 0; i < 10; i++) buf[l1Off + i] = l1r0[i];
    for (let r = 1; r < 8; r++) {
      for (let i = 0; i < 10; i++) buf[l1Off + r * 10 + i] = 100;
    }
  }
  return buf;
}

function buildSyntheticBdd(count = 2) {
  const buf = Buffer.alloc(16 + count * 44, 0);
  buf.write('BDD\0', 0, 'latin1');
  buf.writeUInt32LE(0x20110219, 4);
  buf.writeUInt32LE(count, 8);
  for (let i = 0; i < count; i++) {
    const o = 16 + i * 44;
    buf.writeInt16LE(i, o);
    buf.writeInt16LE(i, o + 2);
    buf[o + 4] = 0;
    buf[o + 6] = i; // meatRow
    buf[o + 8] = i; // poolSlot
    buf.writeFloatLE(25.0, o + 0x10);
  }
  return buf;
}

function buildSyntheticHde() {
  const buf = Buffer.alloc(16 + 2 * 32, 0);
  buf.write('HDE\0', 0, 'latin1');
  buf.writeUInt32LE(0x20160121, 4);
  buf.writeUInt32LE(2, 8);
  // Row 0: active attack with u10=0x8000, ailVal=1, damage=35
  const o0 = 16;
  buf.writeInt16LE(0, o0 + 0x00);
  buf.writeInt16LE(10, o0 + 0x02);
  buf.writeUInt16LE(35, o0 + 0x04);
  buf[o0 + 0x06] = 1;
  buf.writeUInt32LE(0x8000, o0 + 0x10);
  buf[o0 + 0x18] = 1;
  buf[o0 + 0x1c] = 7; // kindB attack
  // Row 1: nullkind
  const o1 = 16 + 32;
  buf.writeInt16LE(-1, o1 + 0x00);
  buf[o1 + 0x1c] = 0xfe;
  return buf;
}

function buildSyntheticHds() {
  const buf = Buffer.alloc(16 + 56, 0);
  buf.write('HDS\0', 0, 'latin1');
  buf.writeUInt32LE(0x20160209, 4);
  buf.writeUInt32LE(1, 8);
  const o = 16;
  buf.writeInt16LE(0, o + 0x00);
  buf.writeInt16LE(20, o + 0x02);
  buf.writeUInt16LE(45, o + 0x04);
  buf[o + 0x06] = 1;
  buf.writeUInt32LE(0x0100, o + 0x10);
  buf[o + 0x18] = 80;
  buf[o + 0x1c] = 8;
  return buf;
}

function buildSyntheticMod({ boneCount = 2 } = {}) {
  // Minimal valid MHGU MOD v212 header (0x90 bytes) with bbox and optional bones
  const boneTableSize = boneCount > 0 ? boneCount * 24 + boneCount * 64 + boneCount * 64 + 256 : 0;
  const boneOff = 0x90;
  const grpOff = boneOff + boneTableSize;
  const matOff = grpOff;
  const meshOff = matOff;
  const vertOff = meshOff;
  const idxOff = vertOff;
  const buf = Buffer.alloc(idxOff + 16, 0);
  buf.write('MOD\0', 0, 'latin1');
  buf.writeUInt16LE(212, 4);
  buf.writeUInt16LE(boneCount, 6);
  buf.writeUInt16LE(0, 8); // meshCount
  buf.writeUInt16LE(0, 10); // materialCount
  buf.writeUInt32LE(0, 12); // vertexCount
  buf.writeUInt32LE(0, 16); // indexCount
  buf.writeUInt32LE(0, 20); // faceCount
  buf.writeUInt32LE(0, 24); // vertexBufferSize
  buf.writeUInt32LE(0, 28); // unused
  buf.writeUInt32LE(0, 32); // groupCount
  buf.writeUInt32LE(boneCount > 0 ? boneOff : 0, 36);
  buf.writeUInt32LE(grpOff, 40);
  buf.writeUInt32LE(matOff, 44);
  buf.writeUInt32LE(meshOff, 48);
  buf.writeUInt32LE(vertOff, 52);
  buf.writeUInt32LE(idxOff, 56);
  buf.writeUInt32LE(idxOff, 60); // eofOffset
  // Bounding box @0x50 (min) and @0x60 (max): (-50, 0, -80)..(50, 120, 80) -> 100 x 120 x 160
  const bMin = [-50, 0, -80];
  const bMax = [50, 120, 80];
  buf.writeFloatLE(bMin[0], 0x50);
  buf.writeFloatLE(bMin[1], 0x54);
  buf.writeFloatLE(bMin[2], 0x58);
  buf.writeFloatLE(bMax[0], 0x60);
  buf.writeFloatLE(bMax[1], 0x64);
  buf.writeFloatLE(bMax[2], 0x68);
  if (boneCount > 0) {
    const quantSpan = Math.max(...bMax) - Math.min(...bMin); // 120 - (-80) = 200
    for (let i = 0; i < boneCount; i++) {
      const bo = boneOff + i * 24;
      buf[bo + 0] = i; // id
      buf[bo + 1] = i === 0 ? 255 : i - 1; // parent
      buf[bo + 2] = i; // mirror
    }
    const locBase = boneOff + boneCount * 24;
    const invBase = locBase + boneCount * 64;
    const remapBase = invBase + boneCount * 64;
    // Local matrices = Identity; invRawMats = M_unquant * I^-1 = M_unquant
    for (let i = 0; i < boneCount; i++) {
      const lo = locBase + i * 64;
      buf.writeFloatLE(1, lo + 0);
      buf.writeFloatLE(1, lo + 20);
      buf.writeFloatLE(1, lo + 40);
      buf.writeFloatLE(1, lo + 60);
      const io = invBase + i * 64;
      buf.writeFloatLE(quantSpan, io + 0);
      buf.writeFloatLE(quantSpan, io + 20);
      buf.writeFloatLE(quantSpan, io + 40);
      buf.writeFloatLE(bMin[0], io + 48);
      buf.writeFloatLE(bMin[1], io + 52);
      buf.writeFloatLE(bMin[2], io + 56);
      buf.writeFloatLE(1, io + 60);
    }
    buf.fill(0xff, remapBase, remapBase + 256);
    for (let i = 0; i < boneCount; i++) buf[remapBase + i] = i;
  }
  return buf;
}

function buildSyntheticMss() {
  const motionToSeq = new Array(512).fill(0xffff);
  motionToSeq[0] = 0;
  return serializeMss({
    motionToSeq,
    sequences: [
      {
        motionId: 0,
        maxFrame: 10,
        flags: -1,
        frameGroups: [
          {
            frame: 5,
            calls: [
              { soundId: 10, callFlags: 0, args: [] },
              { soundId: 20, callFlags: 0, args: [] },
            ],
          },
        ],
      },
    ],
  });
}

function assert(cond, msg) {
  if (!cond) throw new Error(`SELFTEST FAILED: ${msg}`);
}

export function runSelftest() {
  // 1. Float hygiene (-0.0 & NaN fail-closed)
  assert(fmtFloat(-0.0, 2) === '0.00', 'fmtFloat(-0.0) must normalize to 0.00');
  assert(fmtFloat(-0.0001, 2) === '0.00', 'fmtFloat(-0.0001) must normalize to 0.00');
  let nanThrew = false;
  try { fmtFloat(Number.NaN, 2); } catch { nanThrew = true; }
  assert(nanThrew, 'fmtFloat(NaN) must fail closed');

  // 2. Synthetic small-monster ARC roundtrip (positive controls)
  const synHts = writeHts({
    groups: [
      {
        items: [
          { boneA: 0, boneB: 1, shapeType: 1, subFlags: 0, condFlags: 0, radius: 30, p0: [0, 0, 0], pad0: 0, p1: [0, 0, 50], pad1: 0 },
        ],
      },
    ],
  });
  const synEntries = [
    { name: 'enemy\\dt_tune\\ems901_00_dttune', typeHash: TYPE_DTTUNE, data: buildSyntheticDttune({ baseHp: 123, meatCut: 150, hasL1: true }) },
    { name: 'enemy\\body_data\\ems901_00_bodydata', typeHash: TYPE_BODYDATA, data: buildSyntheticBdd(2) },
    { name: 'enemy\\hit_data\\ems901_00_hitdata', typeHash: TYPE_HTS, data: synHts },
    { name: 'enemy\\hit_data\\ems901_00_attackdata', typeHash: TYPE_HDE, data: buildSyntheticHde() },
    { name: 'shell\\em\\ems901_00_shell00\\ems901_00_00_hitdata', typeHash: TYPE_HDS, data: buildSyntheticHds() },
    { name: 'enemy\\ems901\\ems901_00', typeHash: T_MOD, data: buildSyntheticMod({ boneCount: 2 }) },
    { name: 'sound\\se\\ems\\ems901_00', typeHash: TYPE_MSS, data: buildSyntheticMss() },
  ];
  const synArc = packArc(synEntries);
  const res = extractSmallMonsterFromArcBuf(synArc, {
    em: 'ems901_00',
    arcSource: 'ems901_00.arc',
    isPrimaryArc: 1,
    slot: 99,
    emid: 4997,
    nameEn: 'SynSmall',
    nameCn: 'SyntheticSmall',
  });
  assert(res.base_hp === 123, `base_hp expected 123, got ${res.base_hp}`);
  assert(res.l0_max_phys === 150, `l0_max_phys expected 150, got ${res.l0_max_phys}`);
  assert(res.l0_max_ko === 200, `l0_max_ko expected 200, got ${res.l0_max_ko}`);
  assert(res.has_l1 === 1 && res.l1_active_rows === 1, 'L1 layer detection');
  assert(res.bdd_count === 2 && res.bdd_meat_rows_used === '0,1', 'BDD parsing');
  assert(res.hts_files === 1 && res.hts_groups === 1 && res.hts_items === 1, 'HTS parsing');
  assert(res.hde_rows === 2 && res.hde_active_rows === 1 && res.hde_max_dmg === 35, 'HDE parsing');
  assert(res.hds_files === 1 && res.hds_rows === 1 && res.hds_max_dmg === 45 && res.max_atk_dmg === 45, 'HDS parsing');
  assert(res.ailment_tags.includes('u10:0x8000') && res.ailment_tags.includes('u10:0x100'), 'ailment tags decode');
  assert(res.mod_bones === 2 && res.mod_size_x_cm === '100.00' && res.mod_size_y_cm === '120.00' && res.mod_size_z_cm === '160.00', 'MOD bones & bbox');
  assert(res.mss_seqs === 1 && res.mss_calls === 2, 'MSS parsing');

  // 3. Synthetic 0-bone boulder (ems100..106 regression guard) & fail-closed negative control
  const zeroBoneArc = packArc([
    { name: 'enemy\\dt_tune\\ems902_00_dttune', typeHash: TYPE_DTTUNE, data: buildSyntheticDttune({ baseHp: 80, meatCut: 1, hasL1: false }) },
    { name: 'enemy\\ems902\\ems902_00', typeHash: T_MOD, data: buildSyntheticMod({ boneCount: 0 }) },
  ]);
  const resRock = extractSmallMonsterFromArcBuf(zeroBoneArc, {
    em: 'ems902_00',
    arcSource: 'ems902_00.arc',
  });
  assert(resRock.mod_bones === 0 && resRock.has_l1 === 0 && resRock.mod_size_y_cm === '120.00', '0-bone MOD must not throw');

  const badDtt = buildSyntheticDttune();
  badDtt.write('BAD\0', 0, 'latin1');
  let badThrew = false;
  try {
    extractSmallMonsterFromArcBuf(packArc([{ name: 'enemy\\dt_tune\\bad_dttune', typeHash: TYPE_DTTUNE, data: badDtt }]), { em: 'bad', arcSource: 'bad.arc' });
  } catch { badThrew = true; }
  assert(badThrew, 'corrupt DTT magic must fail closed');

  // 4. Synthetic ARM32 binary tests (jump table, bit-test positive/negative, indirect mapper + mutation, reaction script)
  const synFlat = Buffer.alloc(0x4000, 0);
  const off = FLAT_HEADER_OFFSET;
  // (a) Jump table at VA 0x200 with 4 entries
  const jtRel = [0x40, 0x60, 0x80, 0x40];
  for (let i = 0; i < 4; i++) synFlat.writeInt32LE(jtRel[i], 0x200 + i * 4 + off);
  const jtOut = readArm32JumpTable(synFlat, 0x200, 4, off);
  assert(jtOut[0] === 0x240 && jtOut[1] === 0x260 && jtOut[2] === 0x280 && jtOut[3] === 0x240, 'ARM32 jump table decode');

  // (b) Bit-test scanner positive (tst r8, #0x8000 = 0xe3180902) vs negative (#0x1000 absent)
  synFlat.writeUInt32LE(0xe3180902, 0x300 + off); // tst r8, #32768 (0x8000)
  synFlat.writeUInt32LE(0xe31a0c01, 0x304 + off); // tst r10, #256 (0x100)
  assert(scanArm32ImmBitTests(synFlat, 0x300, 0x320, 0x8000, off).length === 1, 'bit-test positive control 0x8000');
  assert(scanArm32ImmBitTests(synFlat, 0x300, 0x320, 0x100, off).length === 1, 'bit-test positive control 0x100');
  assert(scanArm32ImmBitTests(synFlat, 0x300, 0x320, 0x1000, off).length === 0, 'bit-test negative control 0x1000');

  // (c) Synthetic indirect row mapper + mutation SHA-256 test
  const synFnVa = 0x1000;
  const synAddPcVa = 0x104c;
  const synLitVa = 0x1060;
  const synTableVa = 0x2000;
  const synHbAddVa = 0x1054;
  synFlat.writeUInt32LE((synTableVa - (synAddPcVa + 8)) >>> 0, synLitVa + off);
  synFlat.writeUInt32LE(0xe2811ffa, synHbAddVa + off); // add r1, r1, #1000 (0xfa ror 30 = 1000)
  const synTableVals = [32, 33, 32, 32, 32, 32, 32, 32, 43, 44, 48, 49];
  for (let i = 0; i < 12; i++) synFlat.writeUInt32LE(synTableVals[i], synTableVa + i * 4 + off);
  // Caller at 0x1204: mov r1, #38 (0xe3a01026) at 0x1200; bl 0x1000 at 0x1204
  synFlat.writeUInt32LE(0xe3a01026, 0x1200 + off);
  const blDisp = ((synFnVa - (0x1204 + 8)) >> 2) & 0x00ffffff;
  synFlat.writeUInt32LE((0xeb000000 | blDisp) >>> 0, 0x1204 + off);
  const mBase = decodeIndirectRowMapper(synFlat, {
    fnVa: synFnVa, literalVa: synLitVa, addPcVa: synAddPcVa, hellbladeAddVa: synHbAddVa,
    scanLo: 0x1100, scanHi: 0x1300, off,
  });
  assert(mBase.tableVa === synTableVa && mBase.hellbladeImm === 1000, 'synthetic indirect mapper decode');
  assert(mBase.tableRows[0].em080_00_result === 32 && mBase.tableRows[0].em080_04_result === 1038, 'synthetic remap r1=38');
  assert(mBase.callers.length === 1 && mBase.callers[0].r1Vals[0].val === 38, 'synthetic caller r1=38');

  const baseSha = sha256Hex(Buffer.from(JSON.stringify(mBase)));
  const synMut = Buffer.from(synFlat);
  synMut.writeUInt32LE(99, synTableVa + off); // mutate entry 0 from 32 -> 99
  const mMut = decodeIndirectRowMapper(synMut, {
    fnVa: synFnVa, literalVa: synLitVa, addPcVa: synAddPcVa, hellbladeAddVa: synHbAddVa,
    scanLo: 0x1100, scanHi: 0x1300, off,
  });
  const mutSha = sha256Hex(Buffer.from(JSON.stringify(mMut)));
  assert(mMut.tableRows[0].em080_00_result === 99 && mutSha !== baseSha, 'mutation negative control changes output & SHA-256');

  // (d) Synthetic reaction script walk (9:17 = 0x0911) + fail-closed negative controls (m-3)
  const scriptVa = 0x2400;
  const entryVa = 0x2500;
  synFlat.writeUInt32LE(5, scriptVa + 0 + off);
  synFlat.writeUInt32LE(100, scriptVa + 4 + off);
  synFlat.writeUInt32LE(0, scriptVa + 8 + off);
  synFlat.writeUInt32LE(entryVa, scriptVa + 12 + off);
  synFlat.writeUInt32LE(0xff, scriptVa + 16 + off);
  synFlat.writeUInt16LE(0x0911, entryVa + off);
  const wRes = walkReactionScript(synFlat, scriptVa, { roLo: 0x2400, roHi: 0x2600, off });
  assert(wRes.motions.length === 1 && wRes.motions[0].motionStr === '9:17', 'synthetic reaction script motion 9:17');
  let oobThrew = false;
  try { walkReactionScript(synFlat, scriptVa, { roLo: 0x2400, roHi: 0x2480, off }); } catch { oobThrew = true; }
  assert(oobThrew, 'OOB reaction entry pointer must fail closed');
  let truncThrew = false;
  try { walkReactionScript(Buffer.alloc(off + 4, 0), 0, { roLo: 0, roHi: 0x100, off }); } catch { truncThrew = true; }
  assert(truncThrew, 'truncated reaction script buffer must fail closed');
  let untermThrew = false;
  try {
    const untermBuf = Buffer.alloc(off + 0x100, 0);
    for (let i = 0; i < 8; i++) untermBuf.writeUInt32LE(5, off + i * 8);
    walkReactionScript(untermBuf, 0, { roLo: 0, roHi: 0x100, maxSteps: 4, off });
  } catch { untermThrew = true; }
  assert(untermThrew, 'unterminated reaction script must fail closed');

  // (e) B-1 CFG regression: unconditional B barrier + unconditional mov overwrite + b <callVa> incoming merge + clobber
  const cfgBuf = Buffer.alloc(0x2000, 0);
  const encBranch = (fromVa, toVa, isBl = false, cond = 0xe) => {
    const d = ((toVa - (fromVa + 8)) >> 2) & 0x00ffffff;
    return (((cond & 0xf) << 28) | (isBl ? 0x0b000000 : 0x0a000000) | d) >>> 0;
  };
  const cfgTarget = 0x400;
  // Case 1 (@0x524): dead write #7 at 0x500 overwritten by uncond mov #27 at 0x520
  cfgBuf.writeUInt32LE(0xe3a01007, 0x500 + off); // mov r1, #7 (dead)
  cfgBuf.writeUInt32LE(0xe5c011a1, 0x504 + off); // strb r1, [r0, #0x1a1]
  cfgBuf.writeUInt32LE(0xe3a0101b, 0x520 + off); // mov r1, #27 (uncond overwrite)
  cfgBuf.writeUInt32LE(encBranch(0x524, cfgTarget, true), 0x524 + off); // bl cfgTarget
  // Case 2 (@0x560): prior block writes #2308 (movw) and branches away via uncond B; must NOT leak into 0x560
  cfgBuf.writeUInt32LE(0xe3001904, 0x548 + off); // movw r1, #2308 (other block)
  cfgBuf.writeUInt32LE(encBranch(0x54c, 0x580, false), 0x54c + off); // b 0x580
  cfgBuf.writeUInt32LE(0xe1a00004, 0x558 + off); // mov r0, r4 (no r1 write in fallthrough!)
  cfgBuf.writeUInt32LE(encBranch(0x560, cfgTarget, true), 0x560 + off); // bl cfgTarget -> must see 0 r1 writes (not 2308)
  // Case 3 (@0x620): incoming `b 0x620` at 0x5e4 sets r1=#40 while fallthrough at 0x61c sets r1=#38;
  // plus a prior dead block before `b 0x680` at 0x614 setting r1=#99 must be blocked
  cfgBuf.writeUInt32LE(0xe3a01028, 0x5e0 + off); // mov r1, #40
  cfgBuf.writeUInt32LE(encBranch(0x5e4, 0x620, false), 0x5e4 + off); // b 0x620
  cfgBuf.writeUInt32LE(0xe3a01063, 0x610 + off); // mov r1, #99 (dead other block)
  cfgBuf.writeUInt32LE(encBranch(0x614, 0x680, false), 0x614 + off); // b 0x680
  cfgBuf.writeUInt32LE(0xe3a01026, 0x61c + off); // mov r1, #38
  cfgBuf.writeUInt32LE(encBranch(0x620, cfgTarget, true), 0x620 + off); // bl cfgTarget
  // Case 4 (@0x714): ldr r1 clobbers earlier mov r1, #12 -> must yield 0 immediate writes
  cfgBuf.writeUInt32LE(0xe3a0100c, 0x708 + off); // mov r1, #12 (clobbered)
  cfgBuf.writeUInt32LE(0xe5901000, 0x710 + off); // ldr r1, [r0] (uncond clobber)
  cfgBuf.writeUInt32LE(encBranch(0x714, cfgTarget, true), 0x714 + off); // bl cfgTarget
  // Case 5 (@0x750): complementary movne #22 / moveq #1 both collected, earlier #99 blocked
  cfgBuf.writeUInt32LE(0xe3a01063, 0x740 + off); // mov r1, #99 (dead before movne/moveq)
  cfgBuf.writeUInt32LE(0x13a01016, 0x748 + off); // movne r1, #22
  cfgBuf.writeUInt32LE(0x03a01001, 0x74c + off); // moveq r1, #1
  cfgBuf.writeUInt32LE(encBranch(0x750, cfgTarget, true), 0x750 + off); // bl cfgTarget
  // Case 6 (@0x780): BX r1 barrier blocks earlier mov r1, #55
  cfgBuf.writeUInt32LE(0xe3a01037, 0x770 + off); // mov r1, #55
  cfgBuf.writeUInt32LE(0xe12fff11, 0x774 + off); // bx r1
  cfgBuf.writeUInt32LE(0xe1a00004, 0x77c + off); // mov r0, r4
  cfgBuf.writeUInt32LE(encBranch(0x780, cfgTarget, true), 0x780 + off); // bl cfgTarget
  // Case 7 (@0x7b0): POP {r4, pc} barrier blocks earlier mov r1, #56
  cfgBuf.writeUInt32LE(0xe3a01038, 0x7a0 + off); // mov r1, #56
  cfgBuf.writeUInt32LE(0xe8bd8010, 0x7a4 + off); // pop {r4, pc}
  cfgBuf.writeUInt32LE(0xe1a00004, 0x7ac + off); // mov r0, r4
  cfgBuf.writeUInt32LE(encBranch(0x7b0, cfgTarget, true), 0x7b0 + off); // bl cfgTarget
  // Case 8 (@0x7e0): MOV pc, lr barrier blocks earlier mov r1, #57
  cfgBuf.writeUInt32LE(0xe3a01039, 0x7d0 + off); // mov r1, #57
  cfgBuf.writeUInt32LE(0xe1a0f00e, 0x7d4 + off); // mov pc, lr
  cfgBuf.writeUInt32LE(0xe1a00004, 0x7dc + off); // mov r0, r4
  cfgBuf.writeUInt32LE(encBranch(0x7e0, cfgTarget, true), 0x7e0 + off); // bl cfgTarget
  // Case 9 (@0x820): cross-function incoming `b 0x820` separated by `push {r4, lr}` must NOT merge
  cfgBuf.writeUInt32LE(0xe3a0104d, 0x800 + off); // mov r1, #77 (other fn)
  cfgBuf.writeUInt32LE(encBranch(0x804, 0x820, false), 0x804 + off); // b 0x820 (cross-fn)
  cfgBuf.writeUInt32LE(0xe92d4010, 0x810 + off); // push {r4, lr} (new function boundary)
  cfgBuf.writeUInt32LE(0xe3a01015, 0x81c + off); // mov r1, #21
  cfgBuf.writeUInt32LE(encBranch(0x820, cfgTarget, true), 0x820 + off); // bl cfgTarget
  // Case 10 (@0x860, R2 m-1): 64-bit UMULL r0, r1, r2, r3 (0xe0810392) writes RdHi=r1 -> must clobber earlier mov r1, #85
  cfgBuf.writeUInt32LE(0xe3a01055, 0x850 + off); // mov r1, #85 (clobbered by umull)
  cfgBuf.writeUInt32LE(0xe0810392, 0x858 + off); // umull r0, r1, r2, r3 (RdLo=r0, RdHi=r1)
  cfgBuf.writeUInt32LE(encBranch(0x860, cfgTarget, true), 0x860 + off); // bl cfgTarget
  // Case 11 (@0x8a0, R2 m-1): 64-bit SMLAL r1, r2, r3, r4 (0xe0e21493) writes both RdLo=r1 and RdHi=r2 -> clobbers both
  cfgBuf.writeUInt32LE(0xe3a01056, 0x888 + off); // mov r1, #86
  cfgBuf.writeUInt32LE(0xe3a02057, 0x88c + off); // mov r2, #87
  cfgBuf.writeUInt32LE(0xe0e21493, 0x898 + off); // smlal r1, r2, r3, r4 (RdLo=r1, RdHi=r2)
  cfgBuf.writeUInt32LE(encBranch(0x8a0, cfgTarget, true), 0x8a0 + off); // bl cfgTarget
  // Case 12 (@0x8e0, R2 m-1 negative control): UMULL r0, r3, r2, r4 (0xe0830492) does NOT touch r1 -> preserves #88
  cfgBuf.writeUInt32LE(0xe3a01058, 0x8d0 + off); // mov r1, #88 (must survive)
  cfgBuf.writeUInt32LE(0xe0830492, 0x8d8 + off); // umull r0, r3, r2, r4 (RdLo=r0, RdHi=r3)
  cfgBuf.writeUInt32LE(encBranch(0x8e0, cfgTarget, true), 0x8e0 + off); // bl cfgTarget
  // Case 13 (@0x940, R2 m-2): cross-function incoming `b 0x940` separated by single-reg `push {lr}` (str lr, [sp, #-4]! = 0xe52de004) must NOT merge
  cfgBuf.writeUInt32LE(0xe3a0104e, 0x920 + off); // mov r1, #78 (other fn)
  cfgBuf.writeUInt32LE(encBranch(0x924, 0x940, false), 0x924 + off); // b 0x940 (cross-fn)
  cfgBuf.writeUInt32LE(0xe52de004, 0x930 + off); // str lr, [sp, #-4]! (single-reg push {lr} prologue)
  cfgBuf.writeUInt32LE(0xe3a01016, 0x93c + off); // mov r1, #22
  cfgBuf.writeUInt32LE(encBranch(0x940, cfgTarget, true), 0x940 + off); // bl cfgTarget

  const cfgCalls = scanArm32BlCalls(cfgBuf, 0x480, 0x960, cfgTarget, { lookback: 12, off });
  assert(cfgCalls.length === 13, `B-1/R2 CFG selftest expected 13 callers, got ${cfgCalls.length}`);
  assert(cfgCalls[0].r1Vals.map((x) => x.val).join(',') === '27', 'B-1 uncond mov overwrite must drop dead write #7');
  assert(cfgCalls[1].r1Vals.length === 0, 'B-1 uncond B barrier must block cross-block #2308');
  assert(cfgCalls[2].r1Vals.map((x) => x.val).join(',') === '40,38', 'B-1 incoming b<callVa> must merge #40 and #38 while blocking #99');
  assert(cfgCalls[3].r1Vals.length === 0, 'B-1 uncond ldr r1 clobber must drop earlier #12');
  assert(cfgCalls[4].r1Vals.map((x) => x.val).join(',') === '22,1', 'B-1 complementary movne/moveq must keep #22,#1 and drop #99');
  assert(cfgCalls[5].r1Vals.length === 0, 'B-1 uncond BX barrier must block #55');
  assert(cfgCalls[6].r1Vals.length === 0, 'B-1 uncond POP {...,pc} barrier must block #56');
  assert(cfgCalls[7].r1Vals.length === 0, 'B-1 uncond MOV pc,lr barrier must block #57');
  assert(cfgCalls[8].r1Vals.map((x) => x.val).join(',') === '21', 'B-1 push {...,lr} boundary must isolate cross-function branch #77');
  assert(cfgCalls[9].r1Vals.length === 0, 'R2 m-1 umull r0, r1, r2, r3 (0xe0810392) must clobber earlier mov r1, #85');
  assert(cfgCalls[10].r1Vals.length === 0 && cfgCalls[10].r2Vals.length === 0, 'R2 m-1 smlal r1, r2, r3, r4 (0xe0e21493) must clobber both r1 and r2');
  assert(cfgCalls[11].r1Vals.map((x) => x.val).join(',') === '88', 'R2 m-1 non-overlapping umull r0, r3, r2, r4 must preserve mov r1, #88');
  assert(cfgCalls[12].r1Vals.map((x) => x.val).join(',') === '22', 'R2 m-2 single-reg push {lr} (0xe52de004) must isolate cross-function branch #78');

  // (f) M-1 switch-default regression: bhi at jtVa-32 + return-0 trampoline + fail-closed missing bhi/wrong cmp
  const swBuf = Buffer.alloc(0x1000, 0);
  const swFn = 0x100;
  const swJt = 0x138;
  // cmp r1, #14 at jt-36 (0x114), bhi 0x240 at jt-32 (0x118)
  swBuf.writeUInt32LE(0xe351000e, 0x114 + off);
  swBuf.writeUInt32LE(encBranch(0x118, 0x240, false, 0x8), 0x118 + off);
  // Trampoline at 0x240: mov r6, #0; b 0x288
  swBuf.writeUInt32LE(0xe3a06000, 0x240 + off);
  swBuf.writeUInt32LE(encBranch(0x244, 0x288, false, 0xe), 0x244 + off);
  const swDec = decodeArm32SwitchDefault(swBuf, swFn, swJt, 15, { maxLookback: 16, off });
  assert(swDec.bhiVa === 0x118 && swDec.defaultVa === 0x240 && swDec.defaultExitVa === 0x288, 'M-1 jt-32 bhi + trampoline decode');
  let swBadCntThrew = false;
  try { decodeArm32SwitchDefault(swBuf, swFn, swJt, 10, { maxLookback: 16, off }); } catch { swBadCntThrew = true; }
  assert(swBadCntThrew, 'M-1 mismatched cmp bound must fail closed');
  let swMissThrew = false;
  try { decodeArm32SwitchDefault(Buffer.alloc(0x1000, 0), swFn, swJt, 15, { maxLookback: 16, off }); } catch { swMissThrew = true; }
  assert(swMissThrew, 'M-1 missing bhi guard must fail closed');

  // (g) M-2 strict GFM §4.10 table validator positive & negative controls
  const badGfm = '| A | B |\n|---|---|\n| `foo|bar` | ok |\n';
  const badGfmRes = validateGfmTablesStrict(badGfm);
  assert(badGfmRes.issues.length === 1 && badGfmRes.issues[0].actual === 3 && badGfmRes.issues[0].expected === 2, 'M-2 GFM §4.10 must flag unescaped pipe inside backticks');
  const goodGfm = '| A | B |\n|---|---|\n| `foo\\|bar` | ok |\n';
  assert(validateGfmTablesStrict(goodGfm).issues.length === 0, 'M-2 GFM §4.10 must accept escaped pipe inside backticks');

  // (h) m-3 CLI alias `--out` and `--out-dir`
  assert(parseArgs(['--run', '--out', '/tmp/out-a']).outDir === '/tmp/out-a', 'm-3 CLI --out alias');
  assert(parseArgs(['--run', '--out-dir', '/tmp/out-b']).outDir === '/tmp/out-b', 'm-3 CLI --out-dir');
  let badArgThrew = false;
  try { parseArgs(['--bogus']); } catch { badArgThrew = true; }
  assert(badArgThrew, 'm-3 unknown CLI arg must fail closed');

  return {
    ok: true,
    baseSha: baseSha.slice(0, 16),
    mutantSha: mutSha.slice(0, 16),
    checksPassed: 34,
  };
}

// ---------------------------------------------------------------------------
// 6. CLI Entrypoint (zero top-level side effects when imported as ESM module)
// ---------------------------------------------------------------------------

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
    else if (a === '--slot-map') { opts.slotMapPath = nextVal(a, i); i++; }
    else if (a === '--out-dir' || a === '--out') { opts.outDir = nextVal(a, i); i++; }
    else throw new Error(`Unknown argument: ${a}`);
  }
  return opts;
}

const USAGE_TEXT =
  'Usage: node MHGU/tools/mhgu/build-small-monsters-and-u-closure-kb.mjs [--selftest] [--run] ' +
  '[--romfs <dir>] [--flat <path>] [--slot-map <json>] [--out|--out-dir <dir>]\n' +
  '  Env: MHGU_ROMFS (or MHGU_ARC_DIR), MHGU_FLAT (or MHGU_FLAT_BIN / FLAT), MHGU_KB_OUT (or MHGU_KB_OUT_DIR)';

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
    console.log(`SELFTEST PASS (${st.checksPassed} checks; baseSha=${st.baseSha}, mutantSha=${st.mutantSha})`);
  }
  if (opts.run) {
    const romfsResolved = resolveSmallEnemyArcDir(opts.romfsDir);
    const flatResolved = opts.flatPath || process.env.MHGU_FLAT || process.env.MHGU_FLAT_BIN || process.env.FLAT || null;
    const outResolved = opts.outDir || process.env.MHGU_KB_OUT || process.env.MHGU_KB_OUT_DIR || null;
    if (!romfsResolved || !flatResolved || !outResolved) {
      console.error(`ERROR: --run requires --romfs (or MHGU_ROMFS), --flat (or MHGU_FLAT), and --out-dir (or MHGU_KB_OUT).\n${USAGE_TEXT}`);
      process.exit(2);
    }
    const res = runExtraction({
      romfsDir: romfsResolved,
      flatPath: flatResolved,
      slotMapPath: opts.slotMapPath,
      outDir: outResolved,
    });
    console.log(`SMALL_MONSTERS: rows=${res.smallRowsCount} sha256=${res.smallSha256} path=${res.smallTsvPath}`);
    console.log(`OPEN_U_CLOSURE: rows=${res.closureRowsCount} sha256=${res.closureSha256} path=${res.closureTsvPath}`);
  }
}
