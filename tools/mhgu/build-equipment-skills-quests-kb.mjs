#!/usr/bin/env node
/**
 * build-equipment-skills-quests-kb.mjs
 *
 * Clean-room MHGU 1.4.0 binary container decoders and knowledge-base builder (MIT License)
 * for MHRS independent content-mod offline reference tables:
 *   1. `gu-weapons-all14-and-recipes.tsv`:
 *      All 14 weapon classes (`00..04, 06..14`): `weaponNNBaseData.wNNd` (v2.1, 32/33/34 B),
 *      `weaponNNLevelData.wNNd` (v1.2, 15/16/17/31/100 B), `weaponProcessWNN.wpd` (v1.0, 32 B),
 *      `weaponCreateWNN.wcd` (v1.0, 38 B), `kireajiData.kad` (v1.2, 14 B), `fueMusicData.fmt` (v1.2, 3 B),
 *      and `weaponNNMsgData_{eng,chS}.gmd`, with 100% EOF closure and Deviant family attribution.
 *   2. `gu-armors-deviants-skills-decos.tsv`:
 *      All 5 armor slots across `armorSeriesData.asd` (v38.0, 127 B), `armorBuildData.abd` (v38.0, 20 B),
 *      `armorCreateA00..04.acrd` (v1.0, 42 B), `armorProcessA00.apd` (v1.0, 38 B), all 36 Deviant sets
 *      (18 Blademaster + 18 Gunner), `skillTypeData.skt` (v34.0, 19 B), `skillData.skd` (v34.0, 18 B),
 *      all 18 Deviant Soul + 18 True Deviant Soul X compound decompositions, `decoData.deco` (v21.3, 5 B),
 *      and `decoCreate.dcd` (v1.0, 16 B), with 100% EOF closure.
 *   3. `gu-quests-playable-lines-all.tsv`:
 *      All 1,849 playable quests in `loc/arc/quest/q*.arc` (plus aggregate ARC audit): `questData` (369 B),
 *      `questLink` (308 B), all `rem_*` reward tables (184 B), English quest GMDs, `em_nando_tbl` and
 *      `em_size_scale_data` from `loc/arc/resident.arc`, `dttune` base HP from `arc/enemy/em*.arc`,
 *      and full 18-Deviant Special Permit quest lines (I..X / G1..G5 / EX).
 *
 * Contains zero embedded retail game data, zero hardcoded drive letters, and zero side effects on ESM import.
 *
 * Usage:
 *   node MHGU/tools/mhgu/build-equipment-skills-quests-kb.mjs --selftest
 *   node MHGU/tools/mhgu/build-equipment-skills-quests-kb.mjs --run \
 *     [--romfs <dir>] [--out <dir>] [--db <sqlite_or_json_dir>] [--exe <flat.bin>]
 *
 * Exit codes: 0 ok, 1 runtime/validation failure, 2 usage/unknown argument error.
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { readArc, inflateEntry } from './arc.mjs';
import { readGmd } from './gmd.mjs';
import { parseRem, T_REM } from './rem.mjs';
import {
  parseQuestExt,
  parseQuestLink,
  levelRank,
  TYPE_NAMES,
  SUBTYPE_NAMES,
  CLEAR_PARAM_NAMES,
} from './quest-ext.mjs';
import {
  parseEnemyNandoData,
  parseEmSizeScaleData,
  TYPE_QUEST_DATA,
  TYPE_QUEST_LINK,
  TYPE_NANDO_DATA,
  TYPE_SIZE_SCALE,
  TYPE_DTTUNE,
} from './build-quest-scaling-hagi-mrl-kb.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const MHGU_REPO_ROOT = path.resolve(__dirname, '..', '..');
export const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');

// ---- Format Constants & Canonical Enumerations -------------------------------------------------

export const WEAPON_CLASSES = Object.freeze([
  { nn: '00', cls: 1,  name: 'Great Sword',     baseSize: 33, levelSize: 15,  namedOff: 21, kind: 'melee15' },
  { nn: '01', cls: 2,  name: 'Sword and Shield', baseSize: 33, levelSize: 15, namedOff: 21, kind: 'melee15' },
  { nn: '02', cls: 3,  name: 'Hammer',          baseSize: 33, levelSize: 15,  namedOff: 21, kind: 'melee15' },
  { nn: '03', cls: 4,  name: 'Lance',           baseSize: 33, levelSize: 15,  namedOff: 21, kind: 'melee15' },
  { nn: '04', cls: 5,  name: 'Heavy Bowgun',    baseSize: 32, levelSize: 100, namedOff: 20, kind: 'bowgun'  },
  { nn: '06', cls: 7,  name: 'Light Bowgun',    baseSize: 32, levelSize: 100, namedOff: 20, kind: 'bowgun'  },
  { nn: '07', cls: 8,  name: 'Long Sword',      baseSize: 33, levelSize: 15,  namedOff: 21, kind: 'melee15' },
  { nn: '08', cls: 9,  name: 'Switch Axe',      baseSize: 34, levelSize: 17,  namedOff: 22, kind: 'sa17'    },
  { nn: '09', cls: 10, name: 'Gunlance',        baseSize: 34, levelSize: 16,  namedOff: 22, kind: 'gl16'    },
  { nn: '10', cls: 11, name: 'Bow',             baseSize: 33, levelSize: 31,  namedOff: 21, kind: 'bow31'   },
  { nn: '11', cls: 12, name: 'Dual Blades',     baseSize: 34, levelSize: 17,  namedOff: 22, kind: 'db17'    },
  { nn: '12', cls: 13, name: 'Hunting Horn',    baseSize: 33, levelSize: 16,  namedOff: 21, kind: 'hh16'    },
  { nn: '13', cls: 14, name: 'Insect Glaive',   baseSize: 34, levelSize: 15,  namedOff: 22, kind: 'ig15'    },
  { nn: '14', cls: 15, name: 'Charge Blade',    baseSize: 34, levelSize: 17,  namedOff: 22, kind: 'cb17'    },
]);

export const ELEMENT_NAMES = Object.freeze([
  'None', 'Fire', 'Water', 'Thunder', 'Dragon', 'Ice', 'Poison', 'Paralysis', 'Sleep', 'Blastblight',
]);
export const GL_SHELL_TYPES = Object.freeze(['Normal', 'Wide', 'Long']);
export const SA_PHIAL_TYPES = Object.freeze(['Power', 'Element', 'Paralysis', 'Dragon', 'Exhaust', 'Poison']);
export const CB_PHIAL_TYPES = Object.freeze(['Impact', 'Element']);
export const IG_KINSECT_TYPES = Object.freeze(['Cutting', 'Blunt']);
export const HORN_NOTE_CHARS = Object.freeze({ 1: 'W', 2: 'P', 3: 'R', 4: 'B', 5: 'G', 6: 'Y', 7: 'C', 8: 'O' });
export const BOW_ARC_SHOTS = Object.freeze(['Focus', 'Wide', 'Blast']);
// coatings[0..10] map 1:1 to mhgu.db weapons.coatings bits 10..0;
// coatings[11] (+30) is constant 1 on all 735 active bows (0 on placeholder), logged as [U] in unknown_fields_note.
export const BOW_COATING_LABELS = Object.freeze([
  'Power1', 'Power2', 'Elem1', 'Elem2', 'CRange', 'Poison', 'Para', 'Sleep', 'Exhaust', 'Blast', 'Paint',
]);
// Verified 1,421 / 1,421 bijective against mhgu.db (HBG w04 + LBG w06)
export const BOWGUN_DEVIATION = Object.freeze([
  'None', 'L Mild', 'L Severe', 'R Mild', 'R Severe', 'RL Mild', 'RL Severe',
]);
export const BOWGUN_RELOAD = Object.freeze({
  3: 'V.Slow', 4: 'Bel. Ave.', 5: 'Average', 6: 'Abv. Ave.', 7: 'V.Fast',
});
export const BOWGUN_RECOIL = Object.freeze({
  5: 'Short', 6: 'Some', 7: 'Medium', 8: 'High',
});

export const ARMOR_PARTS = Object.freeze([
  { idx: 0, slot: 'Head',  idBase: 1310720, acrd: 'armorCreateA00.acrd' },
  { idx: 1, slot: 'Body',  idBase: 1376256, acrd: 'armorCreateA01.acrd' },
  { idx: 2, slot: 'Arms',  idBase: 1441792, acrd: 'armorCreateA02.acrd' },
  { idx: 3, slot: 'Waist', idBase: 1507328, acrd: 'armorCreateA03.acrd' },
  { idx: 4, slot: 'Legs',  idBase: 1572864, acrd: 'armorCreateA04.acrd' },
]);

export const DEVIANT_ROSTER = Object.freeze([
  { treeId: 144, xTreeId: 162, emId: 'em060_04', monsterId: 1084, key: 'Redhelm',      nameEn: 'Redhelm Arzuros',      nameChs: '红盔青熊兽' },
  { treeId: 145, xTreeId: 163, emId: 'em061_04', monsterId: 1085, key: 'Snowbaron',    nameEn: 'Snowbaron Lagombi',    nameChs: '大雪主白兔兽' },
  { treeId: 146, xTreeId: 164, emId: 'em019_04', monsterId: 1043, key: 'Stonefist',    nameEn: 'Stonefist Hermitaur',  nameChs: '矛碎大名盾蟹' },
  { treeId: 147, xTreeId: 165, emId: 'em066_04', monsterId: 1090, key: 'Drilltusk',    nameEn: 'Drilltusk Tetsucabra', nameChs: '岩穿鬼蛙' },
  { treeId: 148, xTreeId: 166, emId: 'em001_04', monsterId: 1025, key: 'Dreadqueen',   nameEn: 'Dreadqueen Rathian',   nameChs: '紫毒姬雌火龙' },
  { treeId: 149, xTreeId: 167, emId: 'em045_04', monsterId: 1069, key: 'Crystalbeard', nameEn: 'Crystalbeard Uragaan', nameChs: '宝缠爆锤龙' },
  { treeId: 150, xTreeId: 168, emId: 'em037_04', monsterId: 1061, key: 'Silverwind',   nameEn: 'Silverwind Nargacuga', nameChs: '白疾风迅龙' },
  { treeId: 151, xTreeId: 169, emId: 'em018_04', monsterId: 1042, key: 'Deadeye',      nameEn: 'Deadeye Yian Garuga',  nameChs: '独眼黑狼鸟' },
  { treeId: 152, xTreeId: 170, emId: 'em002_04', monsterId: 1026, key: 'Dreadking',    nameEn: 'Dreadking Rathalos',   nameChs: '黑炎王雄火龙' },
  { treeId: 153, xTreeId: 171, emId: 'em057_04', monsterId: 1081, key: 'Thunderlord',  nameEn: 'Thunderlord Zinogre',  nameChs: '金雷公雷狼龙' },
  { treeId: 154, xTreeId: 172, emId: 'em032_04', monsterId: 1056, key: 'Grimclaw',     nameEn: 'Grimclaw Tigrex',      nameChs: '荒钩爪轰龙' },
  { treeId: 155, xTreeId: 173, emId: 'em080_04', monsterId: 1104, key: 'Hellblade',    nameEn: 'Hellblade Glavenus',   nameChs: '烬灭刃斩龙' },
  { treeId: 156, xTreeId: 174, emId: 'em079_04', monsterId: 1103, key: 'Nightcloak',   nameEn: 'Nightcloak Malfestio', nameChs: '胧隐夜鸟' },
  { treeId: 157, xTreeId: 175, emId: 'em020_04', monsterId: 1044, key: 'Rustrazor',    nameEn: 'Rustrazor Ceanataur',  nameChs: '铠裂将军镰蟹' },
  { treeId: 158, xTreeId: 176, emId: 'em082_04', monsterId: 1106, key: 'Soulseer',     nameEn: 'Soulseer Mizutsune',   nameChs: '天眼泡狐龙' },
  { treeId: 159, xTreeId: 177, emId: 'em081_04', monsterId: 1105, key: 'Boltreaver',   nameEn: 'Boltreaver Astalos',   nameChs: '青电主电龙' },
  { treeId: 160, xTreeId: 178, emId: 'em083_04', monsterId: 1107, key: 'Elderfrost',   nameEn: 'Elderfrost Gammoth',   nameChs: '银峰巨兽' },
  { treeId: 161, xTreeId: 179, emId: 'em007_04', monsterId: 1031, key: 'Bloodbath',    nameEn: 'Bloodbath Diablos',    nameChs: '鏖魔角龙' },
]);

export const MAP_NAMES_EN = Object.freeze({
  1: 'Jurassic Frontier', 2: 'Verdant Hills', 3: 'Arctic Ridge', 4: 'Misty Peaks',
  5: 'Dunes', 6: 'Deserted Island', 7: 'Marshlands', 8: 'Volcano',
  9: 'Arena', 10: 'V. Slayground', 11: 'Ancestral Steppe', 12: 'Volcanic Hollow',
  13: 'Primal Forest', 14: 'Frozen Seaway', 15: 'F. Slayground', 16: 'Sanctuary',
  17: 'Forlorn Arena', 18: 'Sacred Pinnacle', 19: 'Ingle Isle', 20: 'Polar Field',
  21: "Wyvern's End", 22: 'Desert', 23: 'Jungle', 24: 'Ruined Pinnacle',
  25: 'Castle Schrade', 26: 'Fortress', 27: 'Forlorn Citadel',
});

export const DECO_ITEM_BASE = 2638;
export const SKT_TIER_POINTS = Object.freeze([-20, -15, -10, 10, 15, 20, 25]);
export const TYPE_GMD = 0x242bb29a;

const KANA_RE = /[\u3040-\u30ff\u31f0-\u31ff\uff65-\uff9f]/;
const HANGUL_RE = /[\uac00-\ud7af\u1100-\u11ff]/;
const BAD_TOKEN_RE = /\b(?:NaN|Infinity|undefined)\b|\[object Object\]/;

// ---- Utility & Hygiene Helpers -----------------------------------------------------------------

export function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function asBuffer(input) {
  return Buffer.isBuffer(input) ? input : Buffer.from(input);
}

export function fmtFloat(value, digits = 4) {
  const n = Number(value);
  if (!Number.isFinite(n)) throw new RangeError(`fmtFloat: non-finite value ${value}`);
  const eps = 0.5 * (10 ** (-digits));
  const clean = Math.abs(n) < eps ? 0 : n;
  const fixed = Number(clean.toFixed(digits));
  const s = Object.is(fixed, -0) ? '0' : String(fixed);
  return (s === '-0' || s === '-0.0') ? '0' : s;
}

export function cleanGmdText(raw) {
  if (raw === null || raw === undefined) return '';
  let s = String(raw)
    .replace(/<[^>]+>/g, '')
    .replace(/\uFF65/g, '\u00B7')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
  if (KANA_RE.test(s) || HANGUL_RE.test(s)) return '';
  return s;
}

export function sanitizeCell(val) {
  let s = String(val ?? '').replace(/\uFF65/g, '\u00B7').replace(/[\t\r\n]+/g, ' ');
  if (KANA_RE.test(s)) {
    throw new Error(`TSV hygiene violation: Japanese kana detected in cell: ${s.slice(0, 80)}`);
  }
  if (HANGUL_RE.test(s)) {
    throw new Error(`TSV hygiene violation: Hangul detected in cell: ${s.slice(0, 80)}`);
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

export function decodeEmId(monsterId) {
  const emNum = monsterId & 0xff;
  const variant = (monsterId >>> 8) & 0xff;
  const emArc = `em${String(emNum).padStart(3, '0')}_${String(variant).padStart(2, '0')}`;
  return { emNum, variant, emArc };
}

export function decodeBowShot(code) {
  if (!code) return 'None';
  if (code >= 1 && code <= 5) return `Rapid ${code}`;
  if (code >= 6 && code <= 10) return `Spread ${code - 5}`;
  if (code >= 11 && code <= 15) return `Pierce ${code - 10}`;
  if (code >= 16 && code <= 20) return `Heavy ${code - 15}`;
  return `Shot(${code})`;
}

export function computeBowCoatingMask(coatings) {
  let mask = 0;
  for (let k = 0; k < BOW_COATING_LABELS.length; k++) {
    if ((coatings[k] ?? 0) > 0) mask |= (1 << (BOW_COATING_LABELS.length - 1 - k));
  }
  return mask;
}

/**
 * Authoritative MHGU quest classification from questId prefix (Math.floor(Id / 10000)),
 * aggregate ARC membership (`vq.arc` / `gq.arc` / `gq2.arc`), `SubType`, `Level`, and `EnemyLevel`.
 * Note: `SubType 1..8` indicates villager request / unlock markers across BOTH Village and Hub
 * (never "all Village"); the `100000` decimal digit encodes Prowler (`hunterType = 1`).
 */
export function classifyQuestCategory(record, aggMembership = null) {
  const id = record.Id;
  const pfx = Math.floor(id / 10000);
  const rank = record.EnemyLevel >= 5 ? 'G' : (record.EnemyLevel >= 3 ? 'HR' : 'LR');
  const inVq = aggMembership ? Boolean(aggMembership.inVq) : true;
  const inGqAny = aggMembership ? Boolean(aggMembership.inGq || aggMembership.inGq2) : true;

  if (pfx === 4 || record.SubType === 11 || record.Level >= 101) {
    return { category: 'Deviant_Permit', dbHub: 'Permit', rank, hunterType: 0 };
  }
  if (pfx === 0) {
    return { category: inVq ? `Village_${rank}` : `Village_Unused_${rank}`, dbHub: 'Village', rank, hunterType: 0 };
  }
  if (pfx === 10) {
    return { category: inVq ? `Village_Prowler_${rank}` : `Village_Prowler_Unused_${rank}`, dbHub: 'Village', rank, hunterType: 1 };
  }
  if (pfx === 1) {
    return { category: inGqAny ? `Hub_${rank}` : `Hub_Unused_${rank}`, dbHub: 'Guild', rank, hunterType: 0 };
  }
  if (pfx === 11) {
    return { category: inGqAny ? `Hub_Prowler_${rank}` : `Hub_Prowler_Unused_${rank}`, dbHub: 'Guild', rank, hunterType: 1 };
  }
  if (pfx === 2) {
    return { category: `Arena_${rank}`, dbHub: 'Arena', rank, hunterType: 0 };
  }
  if (pfx === 12) {
    return { category: `Arena_Prowler_${rank}`, dbHub: 'Arena', rank, hunterType: 1 };
  }
  if (pfx === 3) {
    return { category: 'Training_Hunter', dbHub: 'Training', rank, hunterType: 0 };
  }
  if (pfx === 13) {
    return { category: 'Training_Prowler', dbHub: 'Training', rank, hunterType: 1 };
  }
  if (pfx === 9 || record.SubType === 0) {
    return { category: 'Demo_Dev_Dummy', dbHub: 'Dummy', rank, hunterType: 0 };
  }
  if (pfx === 101) {
    return { category: `Event_${rank}`, dbHub: 'Event', rank, hunterType: 0 };
  }
  if (pfx === 102) {
    return { category: `Event_Challenge_${rank}`, dbHub: 'Event', rank, hunterType: 0 };
  }
  if (pfx === 111) {
    return { category: `Event_Prowler_${rank}`, dbHub: 'Event', rank, hunterType: 1 };
  }
  if (pfx === 112) {
    return { category: `Event_Challenge_Prowler_${rank}`, dbHub: 'Event', rank, hunterType: 1 };
  }
  return { category: 'Other', dbHub: 'Other', rank, hunterType: 0 };
}

export function evaluateDeviantSetCrossCheck({ db, enabledCount, pieceChecks, soulSkillId, soulXSkillId, dev }) {
  if (!db) return { dbCheck: 'NO_DB', grade: 'B' };
  const errs = [];
  if (enabledCount !== 5 || pieceChecks.length !== 5) {
    errs.push(`parts:${enabledCount}`);
  }
  for (const pc of pieceChecks) {
    if (pc.dbCheck !== 'MATCH_EXACT') errs.push(`${pc.slot}:${pc.dbCheck}`);
  }
  const sBase = db.skillsById?.get(soulSkillId);
  if (!sBase || sBase.skill_tree_id !== dev.treeId || sBase.required_skill_tree_points !== 10) {
    errs.push(`soul:${soulSkillId}`);
  }
  const sX = db.skillsById?.get(soulXSkillId);
  if (!sX || sX.skill_tree_id !== dev.xTreeId || sX.required_skill_tree_points !== 10) {
    errs.push(`soulX:${soulXSkillId}`);
  }
  return errs.length === 0
    ? { dbCheck: 'MATCH_EXACT', grade: 'C' }
    : { dbCheck: `DIFF(${errs.join(';')})`, grade: 'B' };
}

// ---- Multi-Form Path Resolvers (Zero Hardcoded Drive Letters) ----------------------------------

export function resolveRomfsRoot(inputPath = process.env.MHGU_ROMFS, repoRoot = REPO_ROOT) {
  void repoRoot;
  if (inputPath) {
    const trimmed = String(inputPath).replace(/[\\/]+$/, '');
    if (path.basename(trimmed).toLowerCase() === 'nativenx') {
      return trimmed;
    }
    const nested = path.join(trimmed, 'nativeNX');
    if (fs.existsSync(nested)) return nested;
    const nestedRomfs = path.join(trimmed, 'romfs', 'nativeNX');
    if (fs.existsSync(nestedRomfs)) return nestedRomfs;
    if (fs.existsSync(path.join(trimmed, 'table')) && fs.existsSync(path.join(trimmed, 'loc'))) {
      return trimmed;
    }
    return nested;
  }
  return null;
}

export function resolveExePath(
  inputPath = process.env.MHGU_EXE || process.env.MHGU_FLAT || process.env.MHGU_FLAT_BIN || process.env.FLAT,
  repoRoot = REPO_ROOT,
) {
  void repoRoot;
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

export function resolveDbPath(inputPath = process.env.MHGU_DB, repoRoot = REPO_ROOT) {
  void repoRoot;
  if (inputPath) return String(inputPath).replace(/[\\/]+$/, '');
  return path.join(MHGU_REPO_ROOT, 'docs', 'data', 'mhgu.db');
}

// ---- 1. Generic Fixed-Record Table Container (8 B header: f32 ver + u32 count) -----------------

export function parseFixedTableHeader(input, expectedVersion, recordSize, label = '<table.bin>') {
  const buf = asBuffer(input);
  if (buf.length < 8) {
    throw new Error(`${label}: truncated header (${buf.length} B < 8 B)`);
  }
  const version = buf.readFloatLE(0);
  if (!Number.isFinite(version) || Math.abs(version - expectedVersion) > 1e-4) {
    throw new Error(`${label}: bad version ${version} (expected ${expectedVersion})`);
  }
  const count = buf.readUInt32LE(4);
  const expectedSize = 8 + count * recordSize;
  if (buf.length !== expectedSize) {
    throw new Error(
      `${label}: EOF size mismatch (${buf.length} B != 8 + ${count} * ${recordSize} = ${expectedSize} B)`,
    );
  }
  return { buf, version, count, recordSize };
}

function allocFixedTable(version, count, recordSize) {
  const out = Buffer.alloc(8 + count * recordSize, 0);
  out.writeFloatLE(version, 0);
  out.writeUInt32LE(count >>> 0, 4);
  return out;
}

// ---- 2. Weapon Binary Decoders & Serializers ---------------------------------------------------

export function parseKireajiTable(input, label = 'kireajiData.kad') {
  const { buf, version, count } = parseFixedTableHeader(input, 1.2, 14, label);
  const rows = [];
  for (let i = 0; i < count; i++) {
    const o = 8 + i * 14;
    const thresholds = [];
    for (let c = 0; c < 7; c++) thresholds.push(buf.readUInt16LE(o + c * 2));
    rows.push({ index: i, thresholds });
  }
  return { version, count, recordSize: 14, rows };
}

export function serializeKireajiTable(doc) {
  const rows = doc.rows ?? [];
  const out = allocFixedTable(doc.version ?? 1.2, rows.length, 14);
  for (let i = 0; i < rows.length; i++) {
    const o = 8 + i * 14;
    const t = rows[i].thresholds;
    for (let c = 0; c < 7; c++) out.writeUInt16LE(t[c] & 0xffff, o + c * 2);
  }
  return out;
}

export function computeSharpnessStrings(kadRows, kireType, kireLevel) {
  const entry = kadRows[kireType];
  if (!entry) return { base: '', plus1: '', plus2: '' };
  const t = entry.thresholds;
  const seg = (cap) => {
    const parts = [];
    let prev = 0;
    for (let c = 0; c < 7; c++) {
      const hi = Math.min(t[c], cap);
      parts.push(Math.max(0, hi - prev) / 10);
      prev = Math.max(prev, hi);
    }
    return parts.join('.');
  };
  const baseCap = Math.min(450, 150 + 25 * kireLevel);
  return {
    base: seg(baseCap),
    plus1: seg(Math.min(450, baseCap + 20)),
    plus2: seg(Math.min(450, baseCap + 50)),
  };
}

export function parseFueMusicTable(input, label = 'fueMusicData.fmt') {
  const { buf, version, count } = parseFixedTableHeader(input, 1.2, 3, label);
  const rows = [];
  for (let i = 0; i < count; i++) {
    const o = 8 + i * 3;
    const notes = [buf[o], buf[o + 1], buf[o + 2]];
    const code = notes.map((n) => HORN_NOTE_CHARS[n] ?? '?').join('');
    rows.push({ index: i, notes, code });
  }
  return { version, count, recordSize: 3, rows };
}

export function serializeFueMusicTable(doc) {
  const rows = doc.rows ?? [];
  const out = allocFixedTable(doc.version ?? 1.2, rows.length, 3);
  for (let i = 0; i < rows.length; i++) {
    const o = 8 + i * 3;
    out[o] = rows[i].notes[0];
    out[o + 1] = rows[i].notes[1];
    out[o + 2] = rows[i].notes[2];
  }
  return out;
}

export function parseWeaponBaseTable(input, wMeta, label = '<weaponBase>') {
  const rs = wMeta.baseSize;
  const { buf, version, count } = parseFixedTableHeader(input, 2.1, rs, label);
  const rows = [];
  for (let i = 0; i < count; i++) {
    const o = 8 + i * rs;
    const fam = buf.readUInt32LE(o);
    const modelId = buf.readUInt16LE(o + 4);
    const subModelId = buf.readUInt16LE(o + 6);
    const unk08 = buf[o + 8];
    const finalLv = buf[o + 9];
    const gRankExtraLvs = buf[o + 10];
    const rarity = buf[o + 11] + 1;
    const creationCost = buf.readUInt32LE(o + 12);
    const unk10 = buf[o + 16];
    const elem1Type = rs === 32 ? 0 : buf[o + 17];
    const extraType = rs === 34 ? buf[o + 18] : 0;
    const namedOff = wMeta.namedOff;
    const isNamed = buf[o + namedOff];
    const midOff = rs === 32 ? 17 : (rs === 33 ? 18 : 19);
    const midBytesHex = buf.subarray(o + midOff, o + namedOff).toString('hex');
    const postNamedByte = buf[o + namedOff + 1];
    const deriveOff = rs - 10;
    const derives = [];
    for (let k = 0; k < 5; k++) {
      const lv = buf[o + deriveOff + k * 2];
      const tgtFam = buf[o + deriveOff + k * 2 + 1];
      if (lv > 0 && tgtFam > 0) derives.push({ lv, fam: tgtFam });
    }
    const rawHex = buf.subarray(o, o + rs).toString('hex');
    rows.push({
      index: i, fam, modelId, subModelId, unk08, finalLv, gRankExtraLvs,
      rarity, creationCost, unk10, elem1Type, extraType, isNamed,
      midBytesHex, postNamedByte, derives, rawHex,
    });
  }
  return { version, count, recordSize: rs, rows };
}

export function serializeWeaponBaseTable(doc, wMeta) {
  const rs = wMeta.baseSize;
  const rows = doc.rows ?? [];
  const out = allocFixedTable(doc.version ?? 2.1, rows.length, rs);
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const o = 8 + i * rs;
    if (r.rawHex && r.rawHex.length === rs * 2) {
      Buffer.from(r.rawHex, 'hex').copy(out, o);
      continue;
    }
    out.writeUInt32LE(r.fam >>> 0, o);
    out.writeUInt16LE(r.modelId & 0xffff, o + 4);
    out.writeUInt16LE((r.subModelId ?? r.modelId) & 0xffff, o + 6);
    out[o + 8] = (r.unk08 ?? 0) & 0xff;
    out[o + 9] = (r.finalLv ?? 0) & 0xff;
    out[o + 10] = (r.gRankExtraLvs ?? 0) & 0xff;
    out[o + 11] = Math.max(0, (r.rarity ?? 1) - 1) & 0xff;
    out.writeUInt32LE((r.creationCost ?? 0) >>> 0, o + 12);
    out[o + 16] = (r.unk10 ?? 0) & 0xff;
    if (rs >= 33) out[o + 17] = (r.elem1Type ?? 0) & 0xff;
    if (rs === 34) out[o + 18] = (r.extraType ?? 0) & 0xff;
    out[o + wMeta.namedOff] = (r.isNamed ?? 0) & 0xff;
    const deriveOff = rs - 10;
    const derives = r.derives ?? [];
    for (let k = 0; k < Math.min(5, derives.length); k++) {
      out[o + deriveOff + k * 2] = derives[k].lv & 0xff;
      out[o + deriveOff + k * 2 + 1] = derives[k].fam & 0xff;
    }
  }
  return out;
}

export function parseWeaponLevelTable(input, wMeta, label = '<weaponLevel>') {
  const rs = wMeta.levelSize;
  const { buf, version, count } = parseFixedTableHeader(input, 1.2, rs, label);
  const rows = [];
  for (let i = 0; i < count; i++) {
    const o = 8 + i * rs;
    const rowKey = buf.readUInt32LE(o);
    const fam = buf[o + 4];
    const idx = buf[o + 5];
    const rawHex = buf.subarray(o, o + rs).toString('hex');

    if (wMeta.kind === 'bow31') {
      const attack = buf.readUInt16LE(o + 6);
      const defense = buf[o + 8];
      const affinity = buf.readInt8(o + 9);
      const elem1Val = buf.readUInt16LE(o + 10);
      const slots = buf[o + 12];
      const arcShot = buf[o + 13];
      const unlockedCharges = buf[o + 14];
      const charges = [buf[o + 15], buf[o + 16], buf[o + 17], buf[o + 18]];
      const coatings = [];
      for (let k = 0; k < 12; k++) coatings.push(buf[o + 19 + k]);
      rows.push({
        index: i, rowKey, fam, idx, kireType: null, kireLevel: null,
        attack, defense, affinity, elem1Val, elem2Val: 0, slots,
        bow: { arcShot, unlockedCharges, charges, coatings },
        specialRawHex: buf.subarray(o + 13, o + 31).toString('hex'),
        rawHex,
      });
    } else if (wMeta.kind === 'bowgun') {
      const attack = buf.readUInt16LE(o + 6);
      const defense = buf[o + 8];
      const affinity = buf.readInt8(o + 9);
      const slots = buf[o + 10];
      const deviation = buf[o + 11];
      const reloadSpeed = buf[o + 12];
      const recoil = buf[o + 13];
      const downShot = [buf[o + 14], buf[o + 15], buf[o + 16], buf[o + 17], buf[o + 18]];
      const uniqueShells = [];
      for (let k = 0; k < 5; k++) {
        const uo = o + 19 + k * 3;
        uniqueShells.push({ shellId: buf[uo], total: buf[uo + 1], clip: buf[uo + 2] });
      }
      const ammoSlots = [];
      for (let k = 0; k < 33; k++) {
        ammoSlots.push({ clip: buf[o + 34 + k * 2], flag: buf[o + 34 + k * 2 + 1] });
      }
      rows.push({
        index: i, rowKey, fam, idx, kireType: null, kireLevel: null,
        attack, defense, affinity, elem1Val: 0, elem2Val: 0, slots,
        bowgun: { deviation, reloadSpeed, recoil, downShot, uniqueShells, ammoSlots },
        specialRawHex: buf.subarray(o + 11, o + 100).toString('hex'),
        rawHex,
      });
    } else {
      const kireType = buf[o + 6];
      const kireLevel = buf[o + 7];
      const attack = buf.readUInt16LE(o + 8);
      const defense = buf[o + 10];
      const affinity = buf.readInt8(o + 11);
      const elem1Val = buf.readUInt16LE(o + 12);
      let elem2Val = 0;
      let slots = 0;
      let specialVal = 0;
      let specialRawHex = '';
      if (rs === 15) {
        slots = buf[o + 14];
      } else if (rs === 16) {
        specialVal = buf[o + 14];
        slots = buf[o + 15];
        specialRawHex = buf.subarray(o + 14, o + 15).toString('hex');
      } else if (rs === 17) {
        elem2Val = buf.readUInt16LE(o + 14);
        slots = buf[o + 16];
        specialRawHex = buf.subarray(o + 14, o + 16).toString('hex');
      }
      rows.push({
        index: i, rowKey, fam, idx, kireType, kireLevel,
        attack, defense, affinity, elem1Val, elem2Val, slots, specialVal, specialRawHex, rawHex,
      });
    }
  }
  return { version, count, recordSize: rs, rows };
}

export function serializeWeaponLevelTable(doc, wMeta) {
  const rs = wMeta.levelSize;
  const rows = doc.rows ?? [];
  const out = allocFixedTable(doc.version ?? 1.2, rows.length, rs);
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const o = 8 + i * rs;
    if (r.rawHex && r.rawHex.length === rs * 2) {
      Buffer.from(r.rawHex, 'hex').copy(out, o);
      continue;
    }
    out.writeUInt32LE((r.rowKey ?? i) >>> 0, o);
    out[o + 4] = r.fam & 0xff;
    out[o + 5] = r.idx & 0xff;
    if (wMeta.kind === 'bow31') {
      out.writeUInt16LE(r.attack & 0xffff, o + 6);
      out[o + 8] = (r.defense ?? 0) & 0xff;
      out.writeInt8(r.affinity ?? 0, o + 9);
      out.writeUInt16LE((r.elem1Val ?? 0) & 0xffff, o + 10);
      out[o + 12] = (r.slots ?? 0) & 0xff;
      const b = r.bow ?? { arcShot: 0, unlockedCharges: 3, charges: [1, 2, 3, 4], coatings: [] };
      out[o + 13] = b.arcShot & 0xff;
      out[o + 14] = b.unlockedCharges & 0xff;
      for (let k = 0; k < 4; k++) out[o + 15 + k] = (b.charges[k] ?? 0) & 0xff;
      for (let k = 0; k < 12; k++) out[o + 19 + k] = (b.coatings[k] ?? 0) & 0xff;
    } else if (wMeta.kind === 'bowgun') {
      out.writeUInt16LE(r.attack & 0xffff, o + 6);
      out[o + 8] = (r.defense ?? 0) & 0xff;
      out.writeInt8(r.affinity ?? 0, o + 9);
      out[o + 10] = (r.slots ?? 0) & 0xff;
      const bg = r.bowgun ?? { deviation: 0, reloadSpeed: 5, recoil: 7, downShot: [], uniqueShells: [], ammoSlots: [] };
      out[o + 11] = bg.deviation & 0xff;
      out[o + 12] = bg.reloadSpeed & 0xff;
      out[o + 13] = bg.recoil & 0xff;
      for (let k = 0; k < 5; k++) out[o + 14 + k] = (bg.downShot[k] ?? 0) & 0xff;
      for (let k = 0; k < 5; k++) {
        const u = bg.uniqueShells[k] ?? { shellId: 74, total: 0, clip: 0 };
        out[o + 19 + k * 3] = u.shellId & 0xff;
        out[o + 20 + k * 3] = u.total & 0xff;
        out[o + 21 + k * 3] = u.clip & 0xff;
      }
      for (let k = 0; k < 33; k++) {
        const a = bg.ammoSlots[k] ?? { clip: 0, flag: 0 };
        out[o + 34 + k * 2] = a.clip & 0xff;
        out[o + 35 + k * 2] = a.flag & 0xff;
      }
    } else {
      out[o + 6] = (r.kireType ?? 0) & 0xff;
      out[o + 7] = (r.kireLevel ?? 0) & 0xff;
      out.writeUInt16LE(r.attack & 0xffff, o + 8);
      out[o + 10] = (r.defense ?? 0) & 0xff;
      out.writeInt8(r.affinity ?? 0, o + 11);
      out.writeUInt16LE((r.elem1Val ?? 0) & 0xffff, o + 12);
      if (rs === 15) {
        out[o + 14] = (r.slots ?? 0) & 0xff;
      } else if (rs === 16) {
        out[o + 14] = (r.specialVal ?? 0) & 0xff;
        out[o + 15] = (r.slots ?? 0) & 0xff;
      } else if (rs === 17) {
        out.writeUInt16LE((r.elem2Val ?? 0) & 0xffff, o + 14);
        out[o + 16] = (r.slots ?? 0) & 0xff;
      }
    }
  }
  return out;
}

export function parseWeaponProcessTable(input, label = '<weaponProcess.wpd>') {
  const { buf, version, count } = parseFixedTableHeader(input, 1.0, 32, label);
  const rows = [];
  for (let i = 0; i < count; i++) {
    const o = 8 + i * 32;
    const fam = buf.readUInt16LE(o);
    const idx = buf.readUInt16LE(o + 2);
    const mats = [];
    for (let k = 0; k < 4; k++) {
      const itemId = buf.readUInt16LE(o + 4 + k * 3);
      const qty = buf[o + 4 + k * 3 + 2];
      if (itemId > 0) mats.push({ itemId, qty });
    }
    const catId = buf.readUInt16LE(o + 16);
    const catPts = buf.readUInt16LE(o + 18);
    const scraps = [];
    for (let k = 0; k < 3; k++) {
      const itemId = buf.readUInt16LE(o + 20 + k * 4);
      const qty = buf.readUInt16LE(o + 22 + k * 4);
      if (itemId > 0) scraps.push({ itemId, qty });
    }
    rows.push({ index: i, fam, idx, mats, catId, catPts, scraps });
  }
  return { version, count, recordSize: 32, rows };
}

export function serializeWeaponProcessTable(doc) {
  const rows = doc.rows ?? [];
  const out = allocFixedTable(doc.version ?? 1.0, rows.length, 32);
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const o = 8 + i * 32;
    out.writeUInt16LE(r.fam & 0xffff, o);
    out.writeUInt16LE(r.idx & 0xffff, o + 2);
    for (let k = 0; k < Math.min(4, (r.mats ?? []).length); k++) {
      out.writeUInt16LE(r.mats[k].itemId & 0xffff, o + 4 + k * 3);
      out[o + 4 + k * 3 + 2] = r.mats[k].qty & 0xff;
    }
    out.writeUInt16LE((r.catId ?? 0) & 0xffff, o + 16);
    out.writeUInt16LE((r.catPts ?? 0) & 0xffff, o + 18);
    for (let k = 0; k < Math.min(3, (r.scraps ?? []).length); k++) {
      out.writeUInt16LE(r.scraps[k].itemId & 0xffff, o + 20 + k * 4);
      out.writeUInt16LE(r.scraps[k].qty & 0xffff, o + 22 + k * 4);
    }
  }
  return out;
}

export function parseWeaponCreateTable(input, label = '<weaponCreate.wcd>') {
  const { buf, version, count } = parseFixedTableHeader(input, 1.0, 38, label);
  const rows = [];
  for (let i = 0; i < count; i++) {
    const o = 8 + i * 38;
    // Key order is reversed relative to wpd: +0 idx, +2 fam
    const idx = buf.readUInt16LE(o);
    const fam = buf.readUInt16LE(o + 2);
    const dispFlag = buf.readUInt16LE(o + 4);
    const mats = [];
    for (let k = 0; k < 4; k++) {
      const itemId = buf.readUInt16LE(o + 6 + k * 4);
      const qty = buf[o + 8 + k * 4];
      const keyFlag = buf[o + 9 + k * 4];
      if (itemId > 0) mats.push({ itemId, qty, keyFlag });
    }
    const rankOrCat = buf.readUInt32LE(o + 22);
    const scraps = [];
    for (let k = 0; k < 3; k++) {
      const itemId = buf.readUInt16LE(o + 26 + k * 4);
      const qty = buf.readUInt16LE(o + 28 + k * 4);
      if (itemId > 0) scraps.push({ itemId, qty });
    }
    rows.push({ index: i, fam, idx, dispFlag, mats, rankOrCat, scraps });
  }
  return { version, count, recordSize: 38, rows };
}

export function serializeWeaponCreateTable(doc) {
  const rows = doc.rows ?? [];
  const out = allocFixedTable(doc.version ?? 1.0, rows.length, 38);
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const o = 8 + i * 38;
    out.writeUInt16LE(r.idx & 0xffff, o);
    out.writeUInt16LE(r.fam & 0xffff, o + 2);
    out.writeUInt16LE((r.dispFlag ?? 0) & 0xffff, o + 4);
    for (let k = 0; k < Math.min(4, (r.mats ?? []).length); k++) {
      out.writeUInt16LE(r.mats[k].itemId & 0xffff, o + 6 + k * 4);
      out[o + 8 + k * 4] = r.mats[k].qty & 0xff;
      out[o + 9 + k * 4] = (r.mats[k].keyFlag ?? 0) & 0xff;
    }
    out.writeUInt32LE((r.rankOrCat ?? 0) >>> 0, o + 22);
    for (let k = 0; k < Math.min(3, (r.scraps ?? []).length); k++) {
      out.writeUInt16LE(r.scraps[k].itemId & 0xffff, o + 26 + k * 4);
      out.writeUInt16LE(r.scraps[k].qty & 0xffff, o + 28 + k * 4);
    }
  }
  return out;
}

// ---- 3. Armor, Skill, Deco & Item Binary Decoders & Serializers --------------------------------

export function parseArmorSeriesTable(input, label = 'armorSeriesData.asd') {
  const { buf, version, count } = parseFixedTableHeader(input, 38.0, 127, label);
  const rows = [];
  for (let i = 0; i < count; i++) {
    const o = 8 + i * 127;
    const seriesId = buf.readUInt32LE(o);
    const sortId = buf.readUInt16LE(o + 4);
    const enableParts = [buf[o + 6], buf[o + 7], buf[o + 8], buf[o + 9], buf[o + 10]];
    const modelId = buf.readUInt16LE(o + 11);
    const male = buf[o + 13];
    const female = buf[o + 14];
    const blade = buf[o + 15];
    const gunner = buf[o + 16];
    const priceCandidate = buf.readUInt16LE(o + 17);
    const uniqueResistId = buf.readUInt32LE(o + 19);
    const res = [
      buf.readInt8(o + 23), buf.readInt8(o + 24), buf.readInt8(o + 25),
      buf.readInt8(o + 26), buf.readInt8(o + 27),
    ];
    const partSkills = [];
    for (let p = 0; p < 5; p++) {
      const skills = [];
      for (let k = 0; k < 5; k++) {
        const so = o + 28 + p * 15 + k * 3;
        const treeId = buf.readUInt16LE(so);
        const pts = buf.readInt8(so + 2);
        if (treeId > 0) skills.push({ treeId, pts });
      }
      partSkills.push(skills);
    }
    const rarity = buf[o + 0x67] + 1;
    const maxLv = buf[o + 0x68];
    const maxLvLimit = buf[o + 0x69];
    const defense = buf[o + 0x6a];
    const defCurveIdx = buf[o + 0x6b];
    const partSlots = [buf[o + 0x6c], buf[o + 0x6d], buf[o + 0x6e], buf[o + 0x6f], buf[o + 0x70]];
    const tailMetaHex = buf.subarray(o + 0x71, o + 0x7f).toString('hex');
    rows.push({
      index: i, seriesId, sortId, enableParts, modelId,
      male, female, blade, gunner, priceCandidate, uniqueResistId,
      res, partSkills, rarity, maxLv, maxLvLimit, defense, defCurveIdx, partSlots, tailMetaHex,
    });
  }
  return { version, count, recordSize: 127, rows };
}

export function serializeArmorSeriesTable(doc) {
  const rows = doc.rows ?? [];
  const out = allocFixedTable(doc.version ?? 38.0, rows.length, 127);
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const o = 8 + i * 127;
    out.writeUInt32LE(r.seriesId >>> 0, o);
    out.writeUInt16LE((r.sortId ?? 0) & 0xffff, o + 4);
    for (let p = 0; p < 5; p++) out[o + 6 + p] = (r.enableParts[p] ?? 0) & 0xff;
    out.writeUInt16LE((r.modelId ?? 0) & 0xffff, o + 11);
    out[o + 13] = (r.male ?? 0) & 0xff;
    out[o + 14] = (r.female ?? 0) & 0xff;
    out[o + 15] = (r.blade ?? 0) & 0xff;
    out[o + 16] = (r.gunner ?? 0) & 0xff;
    out.writeUInt16LE((r.priceCandidate ?? 0) & 0xffff, o + 17);
    out.writeUInt32LE((r.uniqueResistId ?? 0) >>> 0, o + 19);
    for (let k = 0; k < 5; k++) out.writeInt8(r.res[k] ?? 0, o + 23 + k);
    for (let p = 0; p < 5; p++) {
      const list = r.partSkills[p] ?? [];
      for (let k = 0; k < Math.min(5, list.length); k++) {
        const so = o + 28 + p * 15 + k * 3;
        out.writeUInt16LE(list[k].treeId & 0xffff, so);
        out.writeInt8(list[k].pts, so + 2);
      }
    }
    out[o + 0x67] = Math.max(0, (r.rarity ?? 1) - 1) & 0xff;
    out[o + 0x68] = (r.maxLv ?? 0) & 0xff;
    out[o + 0x69] = (r.maxLvLimit ?? 0) & 0xff;
    out[o + 0x6a] = (r.defense ?? 0) & 0xff;
    out[o + 0x6b] = (r.defCurveIdx ?? 0) & 0xff;
    for (let p = 0; p < 5; p++) out[o + 0x6c + p] = (r.partSlots[p] ?? 0) & 0xff;
    if (r.tailMetaHex && r.tailMetaHex.length === 28) {
      Buffer.from(r.tailMetaHex, 'hex').copy(out, o + 0x71);
    }
  }
  return out;
}

export function parseArmorBuildTable(input, label = 'armorBuildData.abd') {
  const { buf, version, count } = parseFixedTableHeader(input, 38.0, 20, label);
  const rows = [];
  for (let i = 0; i < count; i++) {
    const o = 8 + i * 20;
    const steps = [];
    let sum = 0;
    let nonZeroCount = 0;
    for (let k = 0; k < 20; k++) {
      const v = buf[o + k];
      steps.push(v);
      sum += v;
      if (v > 0) nonZeroCount++;
    }
    rows.push({ index: i, steps, sum, nonZeroCount });
  }
  return { version, count, recordSize: 20, rows };
}

export function serializeArmorBuildTable(doc) {
  const rows = doc.rows ?? [];
  const out = allocFixedTable(doc.version ?? 38.0, rows.length, 20);
  for (let i = 0; i < rows.length; i++) {
    const o = 8 + i * 20;
    for (let k = 0; k < 20; k++) out[o + k] = (rows[i].steps[k] ?? 0) & 0xff;
  }
  return out;
}

export function parseArmorCreateTable(input, label = '<armorCreate.acrd>') {
  const { buf, version, count } = parseFixedTableHeader(input, 1.0, 42, label);
  const rows = [];
  for (let i = 0; i < count; i++) {
    const o = 8 + i * 42;
    const seriesIds = [0, 1, 2, 3].map((k) => buf.readUInt16LE(o + k * 2)).filter((v) => v > 0);
    const dispFlag = buf.readUInt16LE(o + 8);
    const mats = [];
    for (let k = 0; k < 4; k++) {
      const itemId = buf.readUInt16LE(o + 10 + k * 4);
      const qty = buf[o + 12 + k * 4];
      const keyFlag = buf[o + 13 + k * 4];
      if (itemId > 0) mats.push({ itemId, qty, keyFlag });
    }
    const rankOrCat = buf.readUInt32LE(o + 26);
    const scraps = [];
    for (let k = 0; k < 3; k++) {
      const itemId = buf.readUInt16LE(o + 30 + k * 4);
      const qty = buf.readUInt16LE(o + 32 + k * 4);
      if (itemId > 0) scraps.push({ itemId, qty });
    }
    rows.push({ index: i, seriesIds, dispFlag, mats, rankOrCat, scraps });
  }
  return { version, count, recordSize: 42, rows };
}

export function serializeArmorCreateTable(doc) {
  const rows = doc.rows ?? [];
  const out = allocFixedTable(doc.version ?? 1.0, rows.length, 42);
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const o = 8 + i * 42;
    for (let k = 0; k < Math.min(4, (r.seriesIds ?? []).length); k++) {
      out.writeUInt16LE(r.seriesIds[k] & 0xffff, o + k * 2);
    }
    out.writeUInt16LE((r.dispFlag ?? 0) & 0xffff, o + 8);
    for (let k = 0; k < Math.min(4, (r.mats ?? []).length); k++) {
      out.writeUInt16LE(r.mats[k].itemId & 0xffff, o + 10 + k * 4);
      out[o + 12 + k * 4] = r.mats[k].qty & 0xff;
      out[o + 13 + k * 4] = (r.mats[k].keyFlag ?? 0) & 0xff;
    }
    out.writeUInt32LE((r.rankOrCat ?? 0) >>> 0, o + 26);
    for (let k = 0; k < Math.min(3, (r.scraps ?? []).length); k++) {
      out.writeUInt16LE(r.scraps[k].itemId & 0xffff, o + 30 + k * 4);
      out.writeUInt16LE(r.scraps[k].qty & 0xffff, o + 32 + k * 4);
    }
  }
  return out;
}

export function parseArmorProcessTable(input, label = 'armorProcessA00.apd') {
  const { buf, version, count } = parseFixedTableHeader(input, 1.0, 38, label);
  const rows = [];
  for (let i = 0; i < count; i++) {
    const o = 8 + i * 38;
    const seriesIds = [0, 1, 2, 3].map((k) => buf.readUInt16LE(o + k * 2)).filter((v) => v > 0);
    const level = buf.readUInt16LE(o + 8);
    const mats = [];
    for (let k = 0; k < 4; k++) {
      const itemId = buf.readUInt16LE(o + 10 + k * 3);
      const qty = buf[o + 12 + k * 3];
      if (itemId > 0) mats.push({ itemId, qty });
    }
    const catId = buf.readUInt16LE(o + 22);
    const catPts = buf.readUInt16LE(o + 24);
    const scraps = [];
    for (let k = 0; k < 3; k++) {
      const itemId = buf.readUInt16LE(o + 26 + k * 4);
      const qty = buf.readUInt16LE(o + 28 + k * 4);
      if (itemId > 0) scraps.push({ itemId, qty });
    }
    rows.push({ index: i, seriesIds, level, mats, catId, catPts, scraps });
  }
  return { version, count, recordSize: 38, rows };
}

export function serializeArmorProcessTable(doc) {
  const rows = doc.rows ?? [];
  const out = allocFixedTable(doc.version ?? 1.0, rows.length, 38);
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const o = 8 + i * 38;
    for (let k = 0; k < Math.min(4, (r.seriesIds ?? []).length); k++) {
      out.writeUInt16LE(r.seriesIds[k] & 0xffff, o + k * 2);
    }
    out.writeUInt16LE(r.level & 0xffff, o + 8);
    for (let k = 0; k < Math.min(4, (r.mats ?? []).length); k++) {
      out.writeUInt16LE(r.mats[k].itemId & 0xffff, o + 10 + k * 3);
      out[o + 12 + k * 3] = r.mats[k].qty & 0xff;
    }
    out.writeUInt16LE((r.catId ?? 0) & 0xffff, o + 22);
    out.writeUInt16LE((r.catPts ?? 0) & 0xffff, o + 24);
    for (let k = 0; k < Math.min(3, (r.scraps ?? []).length); k++) {
      out.writeUInt16LE(r.scraps[k].itemId & 0xffff, o + 26 + k * 4);
      out.writeUInt16LE(r.scraps[k].qty & 0xffff, o + 28 + k * 4);
    }
  }
  return out;
}

export function parseSkillTypeTable(input, label = 'skillTypeData.skt') {
  const { buf, version, count } = parseFixedTableHeader(input, 34.0, 19, label);
  const rows = [];
  for (let i = 0; i < count; i++) {
    const o = 8 + i * 19;
    const treeId = buf[o];
    const padHex = buf.subarray(o + 1, o + 4).toString('hex');
    const categoryFlag = buf[o + 4];
    const tierChain = [];
    for (let k = 0; k < 7; k++) tierChain.push(buf.readUInt16LE(o + 5 + k * 2));
    // Extract distinct positive/negative activation breakpoints from tierChain (-20,-15,-10,+10,+15,+20,+20+)
    const thresholds = [];
    // Negative: check -10 (idx 2), -15 (idx 1), -20 (idx 0)
    if (tierChain[2] > 0) thresholds.push({ pts: -10, skillId: tierChain[2] });
    if (tierChain[1] > 0 && tierChain[1] !== tierChain[2]) thresholds.push({ pts: -15, skillId: tierChain[1] });
    if (tierChain[0] > 0 && tierChain[0] !== tierChain[1]) thresholds.push({ pts: -20, skillId: tierChain[0] });
    // Positive: check +10 (idx 3), +15 (idx 4), +20 (idx 5)
    if (tierChain[3] > 0) thresholds.push({ pts: 10, skillId: tierChain[3] });
    if (tierChain[4] > 0 && tierChain[4] !== tierChain[3]) thresholds.push({ pts: 15, skillId: tierChain[4] });
    if (tierChain[5] > 0 && tierChain[5] !== tierChain[4]) thresholds.push({ pts: 20, skillId: tierChain[5] });
    thresholds.sort((a, b) => b.pts - a.pts);
    rows.push({ index: i, treeId, padHex, categoryFlag, tierChain, thresholds });
  }
  return { version, count, recordSize: 19, rows };
}

export function serializeSkillTypeTable(doc) {
  const rows = doc.rows ?? [];
  const out = allocFixedTable(doc.version ?? 34.0, rows.length, 19);
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const o = 8 + i * 19;
    out[o] = r.treeId & 0xff;
    if (r.padHex && r.padHex.length === 6) Buffer.from(r.padHex, 'hex').copy(out, o + 1);
    out[o + 4] = (r.categoryFlag ?? 0) & 0xff;
    for (let k = 0; k < 7; k++) out.writeUInt16LE((r.tierChain[k] ?? 0) & 0xffff, o + 5 + k * 2);
  }
  return out;
}

export function parseSkillDataTable(input, label = 'skillData.skd') {
  const { buf, version, count } = parseFixedTableHeader(input, 34.0, 18, label);
  const rows = [];
  for (let i = 0; i < count; i++) {
    const o = 8 + i * 18;
    const skillId = buf.readUInt32LE(o);
    const tail14Hex = buf.subarray(o + 4, o + 18).toString('hex');
    rows.push({ index: i, skillId, tail14Hex });
  }
  return { version, count, recordSize: 18, rows };
}

export function serializeSkillDataTable(doc) {
  const rows = doc.rows ?? [];
  const out = allocFixedTable(doc.version ?? 34.0, rows.length, 18);
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const o = 8 + i * 18;
    out.writeUInt32LE(r.skillId >>> 0, o);
    if (r.tail14Hex && r.tail14Hex.length === 28) Buffer.from(r.tail14Hex, 'hex').copy(out, o + 4);
  }
  return out;
}

export function parseDecoDataTable(input, label = 'decoData.deco') {
  const { buf, version, count } = parseFixedTableHeader(input, 21.3, 5, label);
  const rows = [];
  for (let i = 0; i < count; i++) {
    const o = 8 + i * 5;
    const slots = buf[o];
    const tree1 = buf[o + 1];
    const pts1 = buf.readInt8(o + 2);
    const tree2 = buf[o + 3];
    const pts2 = buf.readInt8(o + 4);
    const isPlaceholder = tree1 === 0 && pts1 === 0 && tree2 === 0 && pts2 === 0;
    rows.push({ index: i, itemId: DECO_ITEM_BASE + i, slots, tree1, pts1, tree2, pts2, isPlaceholder });
  }
  return { version, count, recordSize: 5, rows };
}

export function serializeDecoDataTable(doc) {
  const rows = doc.rows ?? [];
  const out = allocFixedTable(doc.version ?? 21.3, rows.length, 5);
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const o = 8 + i * 5;
    out[o] = r.slots & 0xff;
    out[o + 1] = r.tree1 & 0xff;
    out.writeInt8(r.pts1, o + 2);
    out[o + 3] = r.tree2 & 0xff;
    out.writeInt8(r.pts2, o + 4);
  }
  return out;
}

export function parseDecoCreateTable(input, label = 'decoCreate.dcd') {
  const { buf, version, count } = parseFixedTableHeader(input, 1.0, 16, label);
  const rows = [];
  for (let i = 0; i < count; i++) {
    const o = 8 + i * 16;
    const itemId = buf.readUInt16LE(o);
    const flag = buf.readUInt16LE(o + 2);
    const mats = [];
    for (let k = 0; k < 4; k++) {
      const matId = buf.readUInt16LE(o + 4 + k * 3);
      const qty = buf[o + 6 + k * 3];
      if (matId > 0) mats.push({ itemId: matId, qty });
    }
    rows.push({ index: i, itemId, flag, mats });
  }
  return { version, count, recordSize: 16, rows };
}

export function serializeDecoCreateTable(doc) {
  const rows = doc.rows ?? [];
  const out = allocFixedTable(doc.version ?? 1.0, rows.length, 16);
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const o = 8 + i * 16;
    out.writeUInt16LE(r.itemId & 0xffff, o);
    out.writeUInt16LE((r.flag ?? 0) & 0xffff, o + 2);
    for (let k = 0; k < Math.min(4, (r.mats ?? []).length); k++) {
      out.writeUInt16LE(r.mats[k].itemId & 0xffff, o + 4 + k * 3);
      out[o + 6 + k * 3] = r.mats[k].qty & 0xff;
    }
  }
  return out;
}

export function parseItemDataTable(input, label = 'itemData.itm') {
  const { buf, version, count } = parseFixedTableHeader(input, 21.3, 44, label);
  const rows = [];
  for (let i = 0; i < count; i++) {
    const o = 8 + i * 44;
    const id = buf.readUInt32LE(o);
    if (id !== i) throw new Error(`${label}: item[${i}].mId=${id} != ${i}`);
    // Verified 2,866 / 2,866 exact against mhgu.db.items.rarity: byte +0x05 is rarity - 1
    const rawRarity = buf[o + 5];
    rows.push({
      id,
      kind: buf[o + 4],
      rawRarity,
      rarity: rawRarity + 1,
      maxCount: buf[o + 6],
      sell: buf.readUInt32LE(o + 0x13),
      buy: buf.readUInt32LE(o + 0x17),
    });
  }
  return { version, count, recordSize: 44, rows };
}

export function serializeItemDataTable(doc) {
  const rows = doc.rows ?? [];
  const out = allocFixedTable(doc.version ?? 21.3, rows.length, 44);
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const o = 8 + i * 44;
    out.writeUInt32LE((r.id ?? i) >>> 0, o);
    out[o + 4] = (r.kind ?? 0) & 0xff;
    out[o + 5] = (r.rawRarity !== undefined ? r.rawRarity : Math.max(0, (r.rarity ?? 1) - 1)) & 0xff;
    out[o + 6] = (r.maxCount ?? 0) & 0xff;
    out.writeUInt32LE((r.sell ?? 0) >>> 0, o + 0x13);
    out.writeUInt32LE((r.buy ?? 0) >>> 0, o + 0x17);
  }
  return out;
}

export function parseCompoundSubSkillsFromEngDesc(descEn) {
  if (!descEn || !/Combines the effects of/i.test(descEn)) return [];
  const matches = [];
  const re = /"([^"]+)"/g;
  let m;
  while ((m = re.exec(descEn)) !== null) {
    const cleaned = m[1].replace(/[.,]+$/, '').trim();
    if (cleaned) matches.push(cleaned);
  }
  return matches;
}

// ---- 4. Optional Cross-Check Loader (`mhgu.db` SQLite OR `docs/data/json/` dir) ----------------

export async function loadCrossCheckDb(dbPath) {
  if (!dbPath || String(dbPath).toLowerCase() === 'none' || !fs.existsSync(dbPath)) return null;
  const st = fs.statSync(dbPath);
  if (st.isDirectory()) {
    const readJ = (f) => {
      const p = path.join(dbPath, f);
      return fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : [];
    };
    const itemsById = new Map();
    for (const it of readJ('items.json')) itemsById.set(it._id, it);
    const mergeItem = (row) => {
      const it = itemsById.get(row._id);
      if (!it) return row;
      return {
        ...row,
        name: row.name ?? it.name,
        rarity: row.rarity ?? it.rarity,
      };
    };
    const weaponsById = new Map();
    for (const w of readJ('weapons.json')) weaponsById.set(w._id, mergeItem(w));
    const armorsById = new Map();
    for (const a of readJ('armor.json')) armorsById.set(a._id, mergeItem(a));
    const skillsById = new Map();
    for (const s of readJ('skills.json')) skillsById.set(s._id, s);
    const decosById = new Map();
    for (const d of readJ('decorations.json')) decosById.set(d._id, mergeItem(d));
    const questsById = new Map();
    for (const q of readJ('quests.json')) questsById.set(q._id, q);
    const monstersById = new Map();
    for (const m of readJ('monsters.json')) monstersById.set(m._id, m);

    const createCompsByTarget = new Map();
    const improveCompsByTarget = new Map();
    const decoCompsByTarget = new Map();
    const compRows = readJ('components.json');
    for (const r of compRows) {
      const id = r.created_item_id;
      if (r.type === 'Create') {
        if (id >= DECO_ITEM_BASE && id < DECO_ITEM_BASE + 260) {
          if (!decoCompsByTarget.has(id)) decoCompsByTarget.set(id, { A: [], B: [] });
          decoCompsByTarget.get(id).A.push(`${r.component_item_id}:${r.quantity}`);
        } else {
          if (!createCompsByTarget.has(id)) createCompsByTarget.set(id, []);
          createCompsByTarget.get(id).push(`${r.component_item_id}:${r.quantity}`);
        }
      } else if (r.type === 'Create B' && id >= DECO_ITEM_BASE && id < DECO_ITEM_BASE + 260) {
        if (!decoCompsByTarget.has(id)) decoCompsByTarget.set(id, { A: [], B: [] });
        decoCompsByTarget.get(id).B.push(`${r.component_item_id}:${r.quantity}`);
      } else if (r.type === 'Improve') {
        if (!improveCompsByTarget.has(id)) improveCompsByTarget.set(id, []);
        if (r.component_item_id < 2991) improveCompsByTarget.get(id).push(`${r.component_item_id}:${r.quantity}`);
      }
    }
    return {
      mode: 'json-dir',
      hasComponents: compRows.length > 0,
      weaponsById, armorsById, armorFamiliesById: new Map(),
      skillsById, decosById, questsById, monstersById, itemsById,
      createCompsByTarget, improveCompsByTarget, decoCompsByTarget,
      close: () => {},
    };
  }

  const sqlite = await import('node:sqlite');
  const db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
  const weaponsById = new Map();
  for (const r of db.prepare(
    'SELECT w._id, w.parent_id, w.wtype, w.creation_cost, w.upgrade_cost, w.attack, w.defense, w.affinity, w.element, w.element_attack, w.element_2, w.element_2_attack, w.sharpness, w.num_slots, w.shelling_type, w.phial, w.horn_notes, w.charges, w.coatings, w.recoil, w.reload_speed, w.deviation, w.final, w.family, i.name, i.rarity FROM weapons w JOIN items i ON i._id = w._id',
  ).all()) {
    weaponsById.set(r._id, r);
  }
  const armorFamiliesById = new Map();
  for (const r of db.prepare('SELECT _id, name, rarity, hunter_type, head_id, body_id, arms_id, waist_id, legs_id FROM armor_families').all()) {
    armorFamiliesById.set(r._id, r);
  }
  const armorsById = new Map();
  for (const r of db.prepare(
    'SELECT a._id, a.slot, a.defense, a.max_defense, a.fire_res, a.water_res, a.thunder_res, a.ice_res, a.dragon_res, a.gender, a.hunter_type, a.num_slots, a.family, i.name, i.rarity FROM armor a JOIN items i ON i._id = a._id',
  ).all()) {
    armorsById.set(r._id, r);
  }
  const skillsById = new Map();
  for (const r of db.prepare('SELECT _id, skill_tree_id, required_skill_tree_points, name FROM skills').all()) {
    skillsById.set(r._id, r);
  }
  const decosById = new Map();
  for (const r of db.prepare('SELECT d._id, d.num_slots, i.name, i.rarity FROM decorations d JOIN items i ON i._id = d._id').all()) {
    decosById.set(r._id, r);
  }
  const questsById = new Map();
  for (const r of db.prepare('SELECT _id, name, goal, sub_goal, hub, rank, hunter_type, stars, location_id, time_limit, fee, reward, hrp, sub_reward, sub_hrp, permit_monster_id FROM quests').all()) {
    questsById.set(r._id, r);
  }
  const monstersById = new Map();
  for (const r of db.prepare('SELECT _id, class, name, base_hp FROM monsters').all()) {
    monstersById.set(r._id, r);
  }
  const itemsById = new Map();
  for (const r of db.prepare('SELECT _id, name, rarity FROM items').all()) {
    itemsById.set(r._id, r);
  }
  const createCompsByTarget = new Map();
  const improveCompsByTarget = new Map();
  const decoCompsByTarget = new Map();
  for (const r of db.prepare('SELECT created_item_id, component_item_id, quantity, type FROM components').all()) {
    const id = r.created_item_id;
    if (r.type === 'Create') {
      if (id >= DECO_ITEM_BASE && id < DECO_ITEM_BASE + 260) {
        if (!decoCompsByTarget.has(id)) decoCompsByTarget.set(id, { A: [], B: [] });
        decoCompsByTarget.get(id).A.push(`${r.component_item_id}:${r.quantity}`);
      } else {
        if (!createCompsByTarget.has(id)) createCompsByTarget.set(id, []);
        createCompsByTarget.get(id).push(`${r.component_item_id}:${r.quantity}`);
      }
    } else if (r.type === 'Create B' && id >= DECO_ITEM_BASE && id < DECO_ITEM_BASE + 260) {
      if (!decoCompsByTarget.has(id)) decoCompsByTarget.set(id, { A: [], B: [] });
      decoCompsByTarget.get(id).B.push(`${r.component_item_id}:${r.quantity}`);
    } else if (r.type === 'Improve') {
      if (!improveCompsByTarget.has(id)) improveCompsByTarget.set(id, []);
      if (r.component_item_id < 2991) improveCompsByTarget.get(id).push(`${r.component_item_id}:${r.quantity}`);
    }
  }
  db.close();
  return {
    mode: 'sqlite',
    hasComponents: true,
    weaponsById, armorsById, armorFamiliesById, skillsById, decosById, questsById, monstersById, itemsById,
    createCompsByTarget, improveCompsByTarget, decoCompsByTarget,
    close: () => {},
  };
}

// ---- 5. Full Extraction Pipeline (`--run`) -----------------------------------------------------

export const WEAPONS_HEADERS = Object.freeze([
  'weapon_nn', 'weapon_type', 'class_id', 'fam', 'idx', 'db_weapon_id', 'record_status',
  'name_en', 'name_chs', 'model_id', 'sub_model_id', 'rarity', 'is_final_mhx', 'is_ultimate_gu',
  'attack', 'defense', 'affinity', 'elem1_type', 'elem1_val', 'elem2_type', 'elem2_val', 'slots',
  'kire_type', 'kire_level', 'sharpness_base', 'sharpness_plus1', 'sharpness_plus2',
  'class_special_decoded', 'class_special_raw_hex', 'creation_cost',
  'derive_from_parent', 'derive_children',
  'create_recipe', 'create_scraps', 'upgrade_recipe', 'upgrade_cat_pts', 'upgrade_scraps',
  'is_deviant_family', 'deviant_em_id', 'db_cross_check', 'evidence_grade', 'unknown_fields_note',
]);

export const ARMORS_SKILLS_DECOS_HEADERS = Object.freeze([
  'record_kind', 'primary_id', 'series_or_tree_id', 'part_or_sub_id', 'record_status',
  'name_en', 'name_chs', 'model_id', 'wearable_flags', 'rarity',
  'defense_base', 'defense_max', 'def_curve_idx', 'max_lv', 'max_lv_limit',
  'resistances_fwtid', 'slots', 'skills_or_tiers', 'sub_skills_or_effect',
  'create_recipe', 'upgrade_recipe_summary', 'is_deviant', 'deviant_em_id',
  'raw_u_bytes_hex', 'db_cross_check', 'evidence_grade', 'notes',
]);

export const QUESTS_HEADERS = Object.freeze([
  'quest_id', 'quest_index', 'quest_category', 'type_id', 'type_name',
  'sub_type_id', 'sub_type_name', 'level', 'rank_label', 'enemy_level',
  'name_en', 'goal_en', 'sub_goal_en', 'fail_cond_en', 'client_en',
  'map_id', 'map_base_id', 'map_night', 'map_name_en',
  'time_limit_min', 'faints', 'start_type', 'req1', 'req2', 'combo_req',
  'clear_type', 'clear_conditions', 'sub_condition', 'carve_level',
  'fee', 'reward_zenny', 'sub_reward_zenny', 'hrp', 'sub_hrp',
  'is_deviant_quest', 'deviant_em_id', 'deviant_tier',
  'target_monsters_detail', 'rem_main_a', 'rem_main_b', 'rem_add_c', 'rem_add_d', 'rem_sub',
  'special_permit_tickets_and_key_mats', 'db_cross_check', 'evidence_grade', 'notes',
]);

export async function runExtraction({
  romfsDir,
  outDir = process.env.MHGU_KB_OUT || process.env.MHGU_KB_OUT_DIR || null,
  dbPath,
  exePath,
} = {}) {
  const romfs = resolveRomfsRoot(romfsDir);
  const resolvedDbPath = resolveDbPath(dbPath);
  const resolvedExePath = resolveExePath(exePath);

  if (!romfs) throw new Error('Missing RomFS directory: pass --romfs <dir> or set MHGU_ROMFS');
  if (!outDir) throw new Error('Missing output directory: pass --out <dir> or set MHGU_KB_OUT');
  if (!fs.existsSync(romfs)) throw new Error(`RomFS nativeNX directory not found: ${romfs}`);
  const tblDir = path.join(romfs, 'table');
  const engTblDir = path.join(romfs, 'eng', 'table');
  const chsTblDir = path.join(romfs, 'chS', 'table');
  if (!fs.existsSync(tblDir)) throw new Error(`RomFS table/ directory not found: ${tblDir}`);

  fs.mkdirSync(outDir, { recursive: true });
  const db = await loadCrossCheckDb(resolvedDbPath);

  const readTbl = (f) => fs.readFileSync(path.join(tblDir, f));
  const readLangGmd = (langDir, f) => {
    const p = path.join(langDir, f);
    if (!fs.existsSync(p)) return null;
    return readGmd(fs.readFileSync(p), p);
  };

  // Load items + item names (EN & chS)
  const itemTable = parseItemDataTable(readTbl('itemData.itm'), 'itemData.itm');
  const itemEngGmd = readLangGmd(engTblDir, 'itemData_eng.gmd');
  const itemChsGmd = readLangGmd(chsTblDir, 'itemData_chS.gmd');
  assert.ok(itemEngGmd && itemEngGmd.stringCount === itemTable.count * 2, 'itemData_eng.gmd count mismatch');
  const itemNameEn = (id) => {
    if (id <= 0 || id >= itemTable.count) return id === 0 ? '' : `Item#${id}`;
    return cleanGmdText(itemEngGmd.strings[2 * id]) || `Item#${id}`;
  };
  const itemNameChs = (id) => {
    if (!itemChsGmd || id <= 0 || id >= itemTable.count) return '';
    return cleanGmdText(itemChsGmd.strings[2 * id]);
  };
  const fmtMatList = (mats) => mats.map((m) => `${m.itemId}:${itemNameEn(m.itemId)}x${m.qty}`).join('; ');

  // Load monster name map (from monster-slot-map-137.json if present + DEVIANT_ROSTER fallback)
  const monNameByEm = new Map();
  const monChsByEm = new Map();
  const slotMapPath = path.join(MHGU_REPO_ROOT, 'docs', 'data', 'json', 'monster-slot-map-137.json');
  if (fs.existsSync(slotMapPath)) {
    const slotList = JSON.parse(fs.readFileSync(slotMapPath, 'utf8'));
    for (const s of slotList) {
      const { emArc } = decodeEmId(s.emid);
      if (s.en) monNameByEm.set(emArc, cleanGmdText(s.en));
      if (s.cn) monChsByEm.set(emArc, cleanGmdText(s.cn));
    }
  }
  const deviantByTreeId = new Map();
  const deviantByEm = new Map();
  for (const d of DEVIANT_ROSTER) {
    deviantByTreeId.set(d.treeId, d);
    deviantByTreeId.set(d.xTreeId, d);
    deviantByEm.set(d.emId, d);
    monNameByEm.set(d.emId, d.nameEn);
    monChsByEm.set(d.emId, d.nameChs);
  }

  // ---- Build Ticket ItemId -> Deviant emId map directly from itemData_eng.gmd & armorProcess ----
  const ticketItemToDeviantEm = new Map();
  const deviantItemToEm = new Map();
  for (let id = 1; id < itemTable.count; id++) {
    const nm = itemNameEn(id);
    if (!nm) continue;
    for (const d of DEVIANT_ROSTER) {
      if (nm.includes(d.key)) {
        deviantItemToEm.set(id, d.emId);
        if (/Hunter|Ticket|Permit/i.test(nm)) ticketItemToDeviantEm.set(id, d.emId);
        break;
      }
    }
  }

  // ===============================================================================================
  // PART B FIRST (Armors / Deviants / Skills / Decos) so Deviant ticket maps enrich Weapons too
  // ===============================================================================================

  const asd = parseArmorSeriesTable(readTbl('armorSeriesData.asd'), 'armorSeriesData.asd');
  const abd = parseArmorBuildTable(readTbl('armorBuildData.abd'), 'armorBuildData.abd');
  const acrds = ARMOR_PARTS.map((p) => parseArmorCreateTable(readTbl(p.acrd), p.acrd));
  const apd = parseArmorProcessTable(readTbl('armorProcessA00.apd'), 'armorProcessA00.apd');
  const skt = parseSkillTypeTable(readTbl('skillTypeData.skt'), 'skillTypeData.skt');
  const skd = parseSkillDataTable(readTbl('skillData.skd'), 'skillData.skd');
  const decoData = parseDecoDataTable(readTbl('decoData.deco'), 'decoData.deco');
  const decoCreate = parseDecoCreateTable(readTbl('decoCreate.dcd'), 'decoCreate.dcd');

  const armorEngGmd = readLangGmd(engTblDir, 'armorSeriesData_eng.gmd');
  const armorChsGmd = readLangGmd(chsTblDir, 'armorSeriesData_chS.gmd');
  const sktEngGmd = readLangGmd(engTblDir, 'skillTypeData_eng.gmd');
  const sktChsGmd = readLangGmd(chsTblDir, 'skillTypeData_chS.gmd');
  const skdEngGmd = readLangGmd(engTblDir, 'skillData_eng.gmd');
  const skdChsGmd = readLangGmd(chsTblDir, 'skillData_chS.gmd');

  assert.equal(armorEngGmd.stringCount, asd.count * 10, 'armorSeriesData_eng.gmd count mismatch');
  assert.equal(sktEngGmd.stringCount, skt.count * 2, 'skillTypeData_eng.gmd count mismatch');
  assert.equal(skdEngGmd.stringCount, skd.count * 2, 'skillData_eng.gmd count mismatch');

  const treeNameEn = (t) => (t >= 0 && t < skt.count ? cleanGmdText(sktEngGmd.strings[2 * t]) : `Tree#${t}`);
  const treeNameChs = (t) => (sktChsGmd && t >= 0 && t < skt.count ? cleanGmdText(sktChsGmd.strings[2 * t]) : '');
  const skillNameEn = (s) => (s >= 0 && s < skd.count ? cleanGmdText(skdEngGmd.strings[2 * s]) : `Skill#${s}`);
  const skillDescEn = (s) => (s >= 0 && s < skd.count ? cleanGmdText(skdEngGmd.strings[2 * s + 1]) : '');
  const skillNameChs = (s) => (skdChsGmd && s >= 0 && s < skd.count ? cleanGmdText(skdChsGmd.strings[2 * s]) : '');

  // Map skillId -> owning treeId & pts from skt
  const skillOwnerMap = new Map();
  for (const t of skt.rows) {
    for (const th of t.thresholds) {
      skillOwnerMap.set(th.skillId, { treeId: t.treeId, pts: th.pts, categoryFlag: t.categoryFlag });
    }
  }
  const skillNameEnSet = new Set();
  for (let s = 1; s < skd.count; s++) skillNameEnSet.add(skillNameEn(s));

  // Index armorCreate by (partIdx, seriesId) and armorProcess by seriesId
  const armorCreateByPartSer = ARMOR_PARTS.map(() => new Map());
  for (let p = 0; p < 5; p++) {
    for (const rec of acrds[p].rows) {
      for (const s of rec.seriesIds) armorCreateByPartSer[p].set(s, rec);
    }
  }
  const armorProcessBySer = new Map();
  for (const rec of apd.rows) {
    for (const s of rec.seriesIds) {
      if (!armorProcessBySer.has(s)) armorProcessBySer.set(s, []);
      armorProcessBySer.get(s).push(rec);
    }
  }
  for (const list of armorProcessBySer.values()) list.sort((a, b) => a.level - b.level);

  // Also enrich deviantItemToEm directly from Deviant armor series acrd/apd binary recipes!
  const deviantSeriesMeta = new Map(); // seriesId -> deviant entry
  for (const ser of asd.rows) {
    if (ser.seriesId === 0) continue;
    let dev = null;
    for (let p = 0; p < 5 && !dev; p++) {
      for (const sk of ser.partSkills[p]) {
        if (deviantByTreeId.has(sk.treeId)) {
          dev = deviantByTreeId.get(sk.treeId);
          break;
        }
      }
    }
    if (dev) {
      deviantSeriesMeta.set(ser.seriesId, dev);
      const upgRows = armorProcessBySer.get(ser.seriesId) ?? [];
      for (const u of upgRows) {
        if (u.mats.length > 0) {
          const firstMat = u.mats[0].itemId;
          if (/Hunter/i.test(itemNameEn(firstMat))) ticketItemToDeviantEm.set(firstMat, dev.emId);
        }
      }
    }
  }

  // Index decoCreate by itemId (preserving order: recipe A, recipe B)
  const decoRecipesByItem = new Map();
  for (const rec of decoCreate.rows) {
    if (!decoRecipesByItem.has(rec.itemId)) decoRecipesByItem.set(rec.itemId, []);
    decoRecipesByItem.get(rec.itemId).push(rec);
  }

  // Build TSV 2 rows
  const tsv2Rows = [];
  const statsB = {
    dbMode: db ? db.mode : 'none',
    dbHasComponents: db ? db.hasComponents : false,
    asdSeriesTotal: asd.count,
    asdEmptySeries: 0,
    armorPiecesEmitted: 0,
    armorPiecesDbMatched: 0,
    armorPiecesDiff: 0,
    armorDefExact: 0,
    armorMaxDefExact: 0,
    armorSlotsExact: 0,
    armorResExact: 0,
    armorRarityExact: 0,
    armorCreateDbMatched: 0,
    armorCreateDbTotal: 0,
    deviantSetsCount: 0,
    deviantSetsExact: 0,
    skillTreesTotal: skt.count,
    skillTreesSktDbExact: 0,
    skillTreesSktDbTotal: 0,
    skillEntriesTotal: skd.count,
    deviantSoulsDecomposed: 0,
    decosTotal: decoData.count,
    decosActive: 0,
    decosPlaceholder: 0,
    decoRarityExact: 0,
    decoRarityTotal: 0,
    decoCreateDbExact: 0,
    decoCreateDbTotal: 0,
  };

  for (const ser of asd.rows) {
    const dev = deviantSeriesMeta.get(ser.seriesId) ?? null;
    const isDev = dev ? 1 : 0;
    const enabledCount = ser.enableParts.reduce((a, b) => a + (b ? 1 : 0), 0);
    const wearable = `${ser.male ? 'M' : '-'}${ser.female ? 'F' : '-'}/${ser.blade ? 'B' : '-'}${ser.gunner ? 'G' : '-'}`;
    const curve = abd.rows[ser.defCurveIdx];
    const maxDef = ser.defense + (curve ? curve.sum : 0);
    const resStr = ser.res.join('/');
    const upgList = armorProcessBySer.get(ser.seriesId) ?? [];
    const upgSummary = upgList.length > 0
      ? upgList.map((u) => {
          const parts = [];
          if (u.mats.length) parts.push(fmtMatList(u.mats));
          if (u.catId > 0) parts.push(`Cat#${u.catId}:${u.catPts}pt`);
          return `Lv${u.level}[${parts.join('+')}]`;
        }).join(' | ')
      : '';

    if (ser.seriesId === 0 || enabledCount === 0) {
      statsB.asdEmptySeries++;
      let emptyDbCheck = 'NO_DB';
      let emptyGrade = 'B';
      if (db) {
        const anyInDb = ARMOR_PARTS.some((p) => db.armorsById.has(p.idBase + ser.seriesId));
        if (ser.seriesId === 0) {
          emptyDbCheck = anyInDb ? 'UNEXPECTED_IN_DB' : 'PLACEHOLDER_0';
          emptyGrade = anyInDb ? 'B' : 'C';
        } else {
          emptyDbCheck = anyInDb ? 'UNEXPECTED_IN_DB' : 'ROMFS_ONLY_EMPTY';
          emptyGrade = 'B';
        }
      }
      tsv2Rows.push({
        record_kind: 'ARMOR_SERIES_EMPTY',
        primary_id: `SER_${ser.seriesId}`,
        series_or_tree_id: ser.seriesId,
        part_or_sub_id: 'NONE',
        record_status: ser.seriesId === 0 ? 'PLACEHOLDER_0' : 'UNUSED_SERIES',
        name_en: cleanGmdText(armorEngGmd.strings[ser.seriesId * 10]) || '(None)',
        name_chs: armorChsGmd ? cleanGmdText(armorChsGmd.strings[ser.seriesId * 10]) : '',
        model_id: ser.modelId,
        wearable_flags: wearable,
        rarity: ser.rarity,
        defense_base: ser.defense,
        defense_max: maxDef,
        def_curve_idx: ser.defCurveIdx,
        max_lv: ser.maxLv,
        max_lv_limit: ser.maxLvLimit,
        resistances_fwtid: resStr,
        slots: 0,
        skills_or_tiers: '',
        sub_skills_or_effect: '',
        create_recipe: '',
        upgrade_recipe_summary: upgSummary,
        is_deviant: 0,
        deviant_em_id: '',
        raw_u_bytes_hex: `priceCand=${ser.priceCandidate};tail14=${ser.tailMetaHex}`,
        db_cross_check: emptyDbCheck,
        evidence_grade: emptyGrade,
        notes: ser.seriesId === 0 ? 'series 0 empty (None) placeholder slot' : 'all 5 mEnableParts=0 unused series',
      });
      continue;
    }

    // Track 5-part sums & per-piece cross-check status for Deviant set summary
    const setSkills = new Map();
    let setSlots = 0;
    const pieceChecks = [];

    for (const part of ARMOR_PARTS) {
      if (!ser.enableParts[part.idx]) continue;
      statsB.armorPiecesEmitted++;
      const pieceId = part.idBase + ser.seriesId;
      const nmEn = cleanGmdText(armorEngGmd.strings[ser.seriesId * 10 + part.idx]);
      const nmChs = armorChsGmd ? cleanGmdText(armorChsGmd.strings[ser.seriesId * 10 + part.idx]) : '';
      const pSlots = ser.partSlots[part.idx];
      setSlots += pSlots;
      const pSkills = ser.partSkills[part.idx];
      for (const sk of pSkills) setSkills.set(sk.treeId, (setSkills.get(sk.treeId) ?? 0) + sk.pts);
      const skillsStr = pSkills.map((sk) => `${sk.treeId}:${treeNameEn(sk.treeId)}(${sk.pts >= 0 ? '+' : ''}${sk.pts})`).join('; ');
      const cr = armorCreateByPartSer[part.idx].get(ser.seriesId);
      const crStr = cr ? fmtMatList(cr.mats) : '';

      let dbCheck = 'NO_DB';
      let grade = 'B';
      if (db) {
        const aRow = db.armorsById.get(pieceId);
        if (aRow) {
          statsB.armorPiecesDbMatched++;
          const okDef = ser.defense === aRow.defense;
          const okMax = maxDef === aRow.max_defense;
          const okSl = pSlots === aRow.num_slots;
          const okRes = ser.res[0] === aRow.fire_res && ser.res[1] === aRow.water_res
            && ser.res[2] === aRow.thunder_res && ser.res[3] === aRow.ice_res && ser.res[4] === aRow.dragon_res;
          const okRar = ser.rarity === aRow.rarity;
          if (okDef) statsB.armorDefExact++;
          if (okMax) statsB.armorMaxDefExact++;
          if (okSl) statsB.armorSlotsExact++;
          if (okRes) statsB.armorResExact++;
          if (okRar) statsB.armorRarityExact++;

          const dbCr = db.createCompsByTarget.get(pieceId);
          let okCr = true;
          if (dbCr && dbCr.length > 0) {
            statsB.armorCreateDbTotal++;
            const binCr = (cr?.mats ?? []).map((m) => `${m.itemId}:${m.qty}`).sort().join(',');
            okCr = binCr === dbCr.slice().sort().join(',');
            if (okCr) statsB.armorCreateDbMatched++;
          }
          const diffs = [];
          if (!okDef) diffs.push(`def:${ser.defense}!=${aRow.defense}`);
          if (!okMax) diffs.push(`maxDef:${maxDef}!=${aRow.max_defense}`);
          if (!okSl) diffs.push(`sl:${pSlots}!=${aRow.num_slots}`);
          if (!okRes) diffs.push('res_diff');
          if (!okRar) diffs.push(`rar:${ser.rarity}!=${aRow.rarity}`);
          if (!okCr) diffs.push('create_diff');
          if (diffs.length > 0) statsB.armorPiecesDiff++;
          dbCheck = diffs.length === 0 ? 'MATCH_EXACT' : `DIFF(${diffs.join(',')})`;
          grade = diffs.length === 0 ? 'C' : 'B';
        } else {
          dbCheck = 'ROMFS_ONLY';
          grade = 'B';
        }
      }
      pieceChecks.push({ slot: part.slot, dbCheck, grade });

      tsv2Rows.push({
        record_kind: 'ARMOR_PIECE',
        primary_id: pieceId,
        series_or_tree_id: ser.seriesId,
        part_or_sub_id: part.slot,
        record_status: dbCheck === 'ROMFS_ONLY' ? 'ROMFS_ONLY_OR_DUMMY' : 'ACTIVE',
        name_en: nmEn,
        name_chs: nmChs,
        model_id: ser.modelId,
        wearable_flags: wearable,
        rarity: ser.rarity,
        defense_base: ser.defense,
        defense_max: maxDef,
        def_curve_idx: ser.defCurveIdx,
        max_lv: ser.maxLv,
        max_lv_limit: ser.maxLvLimit,
        resistances_fwtid: resStr,
        slots: pSlots,
        skills_or_tiers: skillsStr,
        sub_skills_or_effect: '',
        create_recipe: crStr,
        upgrade_recipe_summary: upgSummary,
        is_deviant: isDev,
        deviant_em_id: dev ? dev.emId : '',
        raw_u_bytes_hex: `priceCand=${ser.priceCandidate};tail14=${ser.tailMetaHex}`,
        db_cross_check: dbCheck,
        evidence_grade: grade,
        notes: cr?.scraps?.length ? `scraps=${fmtMatList(cr.scraps)}` : '',
      });
    }

    // Emit dedicated DEVIANT_SET_SUMMARY row for each of the 36 Deviant sets (18 Blademaster + 18 Gunner)
    if (dev) {
      statsB.deviantSetsCount++;
      const role = ser.blade && !ser.gunner ? 'Blademaster' : (ser.gunner && !ser.blade ? 'Gunner' : 'Both');
      const activated = [];
      for (const [tid, pts] of [...setSkills.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0])) {
        const tRow = skt.rows[tid];
        if (!tRow) continue;
        let actId = 0;
        if (pts >= 20) actId = tRow.tierChain[5];
        else if (pts >= 15) actId = tRow.tierChain[4];
        else if (pts >= 10) actId = tRow.tierChain[3];
        if (actId > 0) activated.push(`${skillNameEn(actId)}(${tid}:${pts})`);
      }
      const soulSkillId = skt.rows[dev.treeId].tierChain[3];
      const soulXSkillId = skt.rows[dev.xTreeId].tierChain[3];
      const soulSub = parseCompoundSubSkillsFromEngDesc(skillDescEn(soulSkillId));
      const soulXSub = parseCompoundSubSkillsFromEngDesc(skillDescEn(soulXSkillId));
      const setVerdict = evaluateDeviantSetCrossCheck({
        db, enabledCount, pieceChecks, soulSkillId, soulXSkillId, dev,
      });
      if (setVerdict.dbCheck === 'MATCH_EXACT') statsB.deviantSetsExact++;
      tsv2Rows.push({
        record_kind: 'DEVIANT_SET_SUMMARY',
        primary_id: `DEV_SET_${ser.seriesId}`,
        series_or_tree_id: ser.seriesId,
        part_or_sub_id: role,
        record_status: 'ACTIVE',
        name_en: `${dev.key} (${role})`,
        name_chs: `${dev.nameChs}(${role === 'Blademaster' ? '剑士' : '神枪手'})`,
        model_id: ser.modelId,
        wearable_flags: wearable,
        rarity: ser.rarity,
        defense_base: ser.defense * enabledCount,
        defense_max: maxDef * enabledCount,
        def_curve_idx: ser.defCurveIdx,
        max_lv: ser.maxLv,
        max_lv_limit: ser.maxLvLimit,
        resistances_fwtid: ser.res.map((v) => v * enabledCount).join('/'),
        slots: setSlots,
        skills_or_tiers: [...setSkills.entries()].sort((a, b) => a[0] - b[0]).map(([t, p]) => `${t}:${treeNameEn(t)}(+${p})`).join('; '),
        sub_skills_or_effect: `Activated=[${activated.join(', ')}] | Soul(${skillNameEn(soulSkillId)}@+10)=[${soulSub.join(' + ')}] | SoulX(${skillNameEn(soulXSkillId)}@+10)=[${soulXSub.join(' + ')}]`,
        create_recipe: ARMOR_PARTS.map((p) => {
          const cr = armorCreateByPartSer[p.idx].get(ser.seriesId);
          return cr ? `${p.slot}[${fmtMatList(cr.mats)}]` : '';
        }).filter(Boolean).join(' | '),
        upgrade_recipe_summary: upgSummary,
        is_deviant: 1,
        deviant_em_id: dev.emId,
        raw_u_bytes_hex: `tail14=${ser.tailMetaHex}`,
        db_cross_check: setVerdict.dbCheck,
        evidence_grade: setVerdict.grade,
        notes: `5-piece Deviant set; BaseSoul unlocks at Lv6 (MHX) or base (G-rank), SoulX unlocks at Lv14 (G4)`,
      });
    }
  }

  // Skill Trees (206 rows from skillTypeData.skt)
  for (const t of skt.rows) {
    const dev = deviantByTreeId.get(t.treeId) ?? null;
    const catName = t.categoryFlag === 1 ? 'DEVIANT_SOUL' : (t.categoryFlag === 2 ? 'DEVIANT_SOUL_X' : 'STANDARD_OR_COMPOUND');
    const tiersStr = t.thresholds.map((th) => `${th.pts >= 0 ? '+' : ''}${th.pts}->${th.skillId}:${skillNameEn(th.skillId)}`).join('; ');
    const subSkillDetails = [];
    for (const th of t.thresholds) {
      const subs = parseCompoundSubSkillsFromEngDesc(skillDescEn(th.skillId));
      if (subs.length > 0) {
        subSkillDetails.push(`${skillNameEn(th.skillId)}=[${subs.join(' + ')}]`);
        if (dev) statsB.deviantSoulsDecomposed++;
      }
    }
    let dbCheck = 'NO_DB';
    let sktGrade = 'B';
    if (db) {
      if (t.treeId === 0) {
        dbCheck = 'PLACEHOLDER_0';
        sktGrade = 'C';
      } else {
        statsB.skillTreesSktDbTotal++;
        const dbSkills = [...db.skillsById.values()]
          .filter((s) => s.skill_tree_id === t.treeId)
          .map((s) => `${s.required_skill_tree_points}:${s._id}`)
          .sort();
        const binSkills = t.thresholds.map((th) => `${th.pts}:${th.skillId}`).sort();
        if (dbSkills.join(',') === binSkills.join(',')) {
          statsB.skillTreesSktDbExact++;
          dbCheck = 'MATCH_EXACT';
          sktGrade = 'C';
        } else {
          dbCheck = `DIFF(bin=${binSkills.join(',')}|db=${dbSkills.join(',')})`;
          sktGrade = 'B';
        }
      }
    }
    tsv2Rows.push({
      record_kind: 'SKILL_TREE',
      primary_id: `SKT_${t.treeId}`,
      series_or_tree_id: t.treeId,
      part_or_sub_id: catName,
      record_status: t.treeId === 0 ? 'PLACEHOLDER_0' : (t.treeId === 203 ? 'SPECIAL_NO_THRESHOLD' : 'ACTIVE'),
      name_en: treeNameEn(t.treeId),
      name_chs: treeNameChs(t.treeId),
      model_id: '',
      wearable_flags: `catFlag=${t.categoryFlag}`,
      rarity: '',
      defense_base: '',
      defense_max: '',
      def_curve_idx: '',
      max_lv: '',
      max_lv_limit: '',
      resistances_fwtid: '',
      slots: '',
      skills_or_tiers: tiersStr || 'NONE',
      sub_skills_or_effect: subSkillDetails.join(' | ') || cleanGmdText(sktEngGmd.strings[2 * t.treeId + 1]),
      create_recipe: '',
      upgrade_recipe_summary: `sktChain=[${t.tierChain.join(',')}]`,
      is_deviant: dev ? 1 : 0,
      deviant_em_id: dev ? dev.emId : '',
      raw_u_bytes_hex: `pad3=${t.padHex}`,
      db_cross_check: dbCheck,
      evidence_grade: sktGrade,
      notes: t.treeId === 203 ? 'Torso Up: no threshold entries in skt or mhgu.db; body armor points x2' : '',
    });
  }

  // Skill Entries (328 rows from skillData.skd)
  for (const s of skd.rows) {
    const owner = skillOwnerMap.get(s.skillId) ?? null;
    const dev = owner ? (deviantByTreeId.get(owner.treeId) ?? null) : null;
    const descEn = skillDescEn(s.skillId);
    const subs = parseCompoundSubSkillsFromEngDesc(descEn);
    const subsAllValid = subs.length > 0 && subs.every((nm) => skillNameEnSet.has(nm));
    let dbCheck = 'NO_DB';
    let skdGrade = 'B';
    if (db) {
      if (s.skillId === 0) {
        dbCheck = 'PLACEHOLDER_0';
        skdGrade = 'C';
      } else if (s.skillId === 325) {
        dbCheck = 'TORSO_UP_NO_DB_ROW';
        skdGrade = 'B';
      } else {
        const dRow = db.skillsById.get(s.skillId);
        const exact = Boolean(dRow && owner && dRow.skill_tree_id === owner.treeId && dRow.required_skill_tree_points === owner.pts);
        dbCheck = exact ? 'MATCH_EXACT' : (dRow ? 'DIFF' : 'ROMFS_ONLY');
        skdGrade = exact ? 'C' : 'B';
      }
    }
    tsv2Rows.push({
      record_kind: 'SKILL_ENTRY',
      primary_id: `SKD_${s.skillId}`,
      series_or_tree_id: owner ? owner.treeId : (s.skillId === 325 ? 203 : 0),
      part_or_sub_id: owner ? `${owner.pts >= 0 ? '+' : ''}${owner.pts}` : '0',
      record_status: s.skillId === 0 ? 'PLACEHOLDER_0' : (s.skillId === 325 ? 'TORSO_UP_PLACEHOLDER' : 'ACTIVE'),
      name_en: skillNameEn(s.skillId),
      name_chs: skillNameChs(s.skillId),
      model_id: '',
      wearable_flags: owner ? `catFlag=${owner.categoryFlag}` : '',
      rarity: '',
      defense_base: '',
      defense_max: '',
      def_curve_idx: '',
      max_lv: '',
      max_lv_limit: '',
      resistances_fwtid: '',
      slots: '',
      skills_or_tiers: owner ? `${owner.treeId}:${treeNameEn(owner.treeId)}@${owner.pts >= 0 ? '+' : ''}${owner.pts}` : '',
      sub_skills_or_effect: subs.length > 0 ? `COMPOUND[${subs.join(' + ')}]; ${descEn}` : descEn,
      create_recipe: '',
      upgrade_recipe_summary: '',
      is_deviant: dev ? 1 : 0,
      deviant_em_id: dev ? dev.emId : '',
      raw_u_bytes_hex: `skdTail14=${s.tail14Hex}`,
      db_cross_check: dbCheck,
      evidence_grade: skdGrade,
      notes: `skdTail14 semantics=[U]${subs.length > 0 ? `; subSkillsVerifiedInGmd=${subsAllValid}` : ''}`,
    });
  }

  // Decorations (251 rows from decoData.deco + decoCreate.dcd; rarity directly from ROMFS itemData.itm +0x05)
  for (const d of decoData.rows) {
    if (d.isPlaceholder) statsB.decosPlaceholder++;
    else statsB.decosActive++;
    const recipes = decoRecipesByItem.get(d.itemId) ?? [];
    const recStr = recipes.map((r, idx) => `R${idx + 1}[${fmtMatList(r.mats)}]`).join(' | ');
    const skParts = [];
    if (d.tree1 > 0) skParts.push(`${d.tree1}:${treeNameEn(d.tree1)}(${d.pts1 >= 0 ? '+' : ''}${d.pts1})`);
    if (d.tree2 > 0) skParts.push(`${d.tree2}:${treeNameEn(d.tree2)}(${d.pts2 >= 0 ? '+' : ''}${d.pts2})`);
    const binRarity = d.isPlaceholder ? '' : (itemTable.rows[d.itemId]?.rarity ?? '');

    let dbCheck = 'NO_DB';
    let decoGrade = 'B';
    if (db) {
      if (d.isPlaceholder) {
        const unexpected = db.decosById.has(d.itemId);
        dbCheck = unexpected ? 'UNEXPECTED_IN_DB' : 'EMPTY_PLACEHOLDER';
        decoGrade = unexpected ? 'B' : 'C';
      } else {
        const dRow = db.decosById.get(d.itemId);
        const dbItem = db.itemsById.get(d.itemId);
        const slotOk = Boolean(dRow && dRow.num_slots === d.slots);
        statsB.decoRarityTotal++;
        const rarOk = Boolean(dbItem && binRarity === dbItem.rarity);
        if (rarOk) statsB.decoRarityExact++;
        const dbC = db.decoCompsByTarget.get(d.itemId);
        let recOk = true;
        if (dbC) {
          statsB.decoCreateDbTotal++;
          const binSets = recipes.map((r) => r.mats.map((m) => `${m.itemId}:${m.qty}`).sort().join(',')).sort().join('|');
          const dbSets = [dbC.A.slice().sort().join(','), dbC.B.slice().sort().join(',')].filter(Boolean).sort().join('|');
          recOk = binSets === dbSets;
          if (recOk) statsB.decoCreateDbExact++;
        }
        const diffs = [];
        if (!slotOk) diffs.push(`sl:${d.slots}!=${dRow?.num_slots}`);
        if (!rarOk) diffs.push(`rar:${binRarity}!=${dbItem?.rarity}`);
        if (!recOk) diffs.push('rec_diff');
        dbCheck = diffs.length === 0 ? 'MATCH_EXACT' : `DIFF(${diffs.join(',')})`;
        decoGrade = diffs.length === 0 ? 'C' : 'B';
      }
    }

    tsv2Rows.push({
      record_kind: 'DECORATION',
      primary_id: d.itemId,
      series_or_tree_id: d.tree1,
      part_or_sub_id: `decoIdx=${d.index}`,
      record_status: d.isPlaceholder ? 'PLACEHOLDER_EMPTY' : 'ACTIVE',
      name_en: d.isPlaceholder ? '(dummy)' : itemNameEn(d.itemId),
      name_chs: d.isPlaceholder ? '' : itemNameChs(d.itemId),
      model_id: '',
      wearable_flags: '',
      rarity: binRarity,
      defense_base: '',
      defense_max: '',
      def_curve_idx: '',
      max_lv: '',
      max_lv_limit: '',
      resistances_fwtid: '',
      slots: d.slots,
      skills_or_tiers: skParts.join('; '),
      sub_skills_or_effect: d.isPlaceholder ? '' : cleanGmdText(itemEngGmd.strings[2 * d.itemId + 1]),
      create_recipe: recStr,
      upgrade_recipe_summary: '',
      is_deviant: 0,
      deviant_em_id: '',
      raw_u_bytes_hex: recipes.length ? `dcdFlags=${recipes.map((r) => r.flag).join(',')}` : '',
      db_cross_check: dbCheck,
      evidence_grade: decoGrade,
      notes: d.isPlaceholder ? '1 of 9 empty placeholder slots in decoData.deco aligned with dummy items' : '',
    });
  }

  // ===============================================================================================
  // PART C (Quests — before Weapons so Deviant quest REM tickets also enrich Deviant weapon map!)
  // ===============================================================================================

  // Load em_nando_tbl and em_size_scale_data from loc/arc/resident.arc
  const resArcPath = path.join(romfs, 'loc', 'arc', 'resident.arc');
  const resBuf = fs.readFileSync(resArcPath);
  const resArc = readArc(resBuf, 'resident.arc');
  const nandoEnt = resArc.entries.find((e) => e.typeHash === TYPE_NANDO_DATA && e.name.includes('em_nando_tbl'));
  assert.ok(nandoEnt, 'em_nando_tbl missing from loc/arc/resident.arc');
  const nando = parseEnemyNandoData(inflateEntry(resBuf, nandoEnt, 'resident.arc'), nandoEnt.name);

  const scaleEnt = resArc.entries.find((e) => e.typeHash === TYPE_SIZE_SCALE && e.name.includes('em_size_scale_data'));
  assert.ok(scaleEnt, 'em_size_scale_data missing from loc/arc/resident.arc');
  const sizeScale = parseEmSizeScaleData(inflateEntry(resBuf, scaleEnt, 'resident.arc'), scaleEnt.name);
  const sizeScaleByIdx = new Map(sizeScale.rows.map((r) => [r.monsterIndex, r]));

  // Optional: map emKey -> sizeScale via main.140.flat.bin VA 0x1597ea4 (137 x {u32 emKey, u32 monIdx})
  const emKeyToSizeScale = new Map();
  let flatSizeScaleLoaded = false;
  if (resolvedExePath && fs.existsSync(resolvedExePath)) {
    const flatBuf = fs.readFileSync(resolvedExePath);
    const tblOff = 0x1597ea4 + 0x100;
    if (tblOff + 137 * 8 <= flatBuf.length) {
      for (let i = 0; i < 137; i++) {
        const emKey = flatBuf.readUInt32LE(tblOff + i * 8);
        const monIdx = flatBuf.readUInt32LE(tblOff + i * 8 + 4);
        const sc = sizeScaleByIdx.get(monIdx);
        if (sc) emKeyToSizeScale.set(emKey, sc);
      }
      flatSizeScaleLoaded = emKeyToSizeScale.size > 0;
    }
  }

  // Load dttune base_hp (+0x38) from arc/enemy/em*.arc
  const dttuneBaseHp = new Map();
  const enemyDir = path.join(romfs, 'arc', 'enemy');
  if (fs.existsSync(enemyDir)) {
    for (const fname of fs.readdirSync(enemyDir).filter((f) => /^em\d{3}_\d{2}\.arc$/i.test(f)).sort()) {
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
  }

  // Scan ALL quest ARCs in loc/arc/quest/
  const questArcDir = path.join(romfs, 'loc', 'arc', 'quest');
  const allQuestArcs = fs.readdirSync(questArcDir).filter((f) => f.endsWith('.arc')).sort();
  const qArcFiles = allQuestArcs.filter((f) => /^q\d{7}\.arc$/i.test(f));
  const aggArcFiles = allQuestArcs.filter((f) => !/^q\d{7}\.arc$/i.test(f));

  const parsedQuests = [];
  const qIdsInQArcs = new Set();
  const missingQuestDataArcs = [];

  for (const fname of qArcFiles) {
    const buf = fs.readFileSync(path.join(questArcDir, fname));
    const arc = readArc(buf, fname);
    const qdEnt = arc.entries.find((e) => e.typeHash === TYPE_QUEST_DATA);
    if (!qdEnt) {
      missingQuestDataArcs.push(fname);
      continue;
    }
    const { record } = parseQuestExt(inflateEntry(buf, qdEnt, fname), `${fname}::${qdEnt.name}`);
    qIdsInQArcs.add(record.Id);

    const qlEnt = arc.entries.find((e) => e.typeHash === TYPE_QUEST_LINK);
    const link = qlEnt ? parseQuestLink(inflateEntry(buf, qlEnt, fname), `${fname}::${qlEnt.name}`) : null;

    const engEnt = arc.entries.find((e) => e.typeHash === TYPE_GMD && /_eng$/i.test(e.name));
    const engText = engEnt ? readGmd(inflateEntry(buf, engEnt, fname), `${fname}::${engEnt.name}`) : null;

    // Parse all rem_* entries in this quest ARC (track total vs non-empty vs zero/placeholder)
    const remsByBase = new Map();
    let remEntriesCount = 0;
    let remNonEmptyCount = 0;
    let remEmptyCount = 0;
    for (const e of arc.entries) {
      if (e.typeHash !== T_REM) continue;
      remEntriesCount++;
      const base = e.name.split('\\').pop();
      const raw = inflateEntry(buf, e, `${fname}::${e.name}`);
      if (base === 'rem_000000' || raw.every((b) => b === 0)) {
        remEmptyCount++;
        remsByBase.set(base, { empty: true, groups: [] });
      } else {
        remNonEmptyCount++;
        remsByBase.set(base, { empty: false, ...parseRem(raw, `${fname}::${e.name}`) });
      }
    }

    parsedQuests.push({ fname, record, link, engText, remsByBase, remEntriesCount, remNonEmptyCount, remEmptyCount });
  }

  // Audit aggregate quest ARCs (gq.arc, gq2.arc, vq.arc) and record authoritative membership sets
  const aggAudit = [];
  const aggQuestIdsByArc = new Map();
  for (const fname of aggArcFiles) {
    const buf = fs.readFileSync(path.join(questArcDir, fname));
    const arc = readArc(buf, fname);
    const idSet = new Set();
    let qdCnt = 0;
    let unseen = 0;
    for (const e of arc.entries) {
      if (e.typeHash !== TYPE_QUEST_DATA) continue;
      qdCnt++;
      const { record } = parseQuestExt(inflateEntry(buf, e, fname), `${fname}::${e.name}`);
      idSet.add(record.Id);
      if (!qIdsInQArcs.has(record.Id)) unseen++;
    }
    aggQuestIdsByArc.set(fname.toLowerCase(), idSet);
    aggAudit.push({ fname, entries: arc.count, qdCnt, unseen });
  }
  const vqIds = aggQuestIdsByArc.get('vq.arc') ?? new Set();
  const gqIds = aggQuestIdsByArc.get('gq.arc') ?? new Set();
  const gq2Ids = aggQuestIdsByArc.get('gq2.arc') ?? new Set();

  // Deterministic 18-Deviant Special Permit quest-line attribution:
  // Every Deviant quest line shares `groupKey = Math.floor(questId / 100)`, and its single-Deviant
  // quests (especially EX Lv116 & LV1..G4) unanimously identify the canonical `emNNN_04`!
  const devGroupToEm = new Map();
  for (const pq of parsedQuests) {
    const r = pq.record;
    if (r.SubType !== 11) continue;
    const grp = Math.floor(r.Id / 100);
    const devMons = r.Monsters.filter((m) => m.Id > 0 && ((m.Id >>> 8) === 4));
    const uniqueDevEms = [...new Set(devMons.map((m) => decodeEmId(m.Id).emArc))];
    if (r.Level === 116 && uniqueDevEms.length === 1) {
      devGroupToEm.set(grp, uniqueDevEms[0]);
    } else if (!devGroupToEm.has(grp) && uniqueDevEms.length === 1) {
      devGroupToEm.set(grp, uniqueDevEms[0]);
    }
  }

  const fmtRemTable = (remName, remsByBase) => {
    if (!remName || remName === 'rem_000000') return '';
    const rem = remsByBase.get(remName);
    if (!rem || rem.empty || rem.groups.length === 0) return '';
    return rem.groups.map((g) => {
      const items = g.entries.map((e) => `${e.item}:${itemNameEn(e.item)}x${e.count}@${e.chance}%`).join(',');
      return `c${g.condition}[${items}]`;
    }).join(' | ');
  };

  const tsv3Rows = [];
  const statsC = {
    dbMode: db ? db.mode : 'none',
    qArcsTotal: qArcFiles.length,
    questsParsed: parsedQuests.length,
    missingQuestDataArcs,
    aggAudit,
    deviantQuestsTotal: 0,
    deviantLinesCount: 0,
    deviantQuestsByEm: {},
    dbQuestsMatched: 0,
    dbQuestsExact: 0,
    dbQuestsDiff: 0,
    dbCategoryExact: 0,
    dbSubRewardsExact: 0,
    dbPermitEmExact: 0,
    remTotalEntries: 0,
    remNonEmptyDecoded: 0,
    remEmptyZeroSkipped: 0,
    categoryCountsAll: {},
    categoryCountsDb: {},
    categoryCountsRomfsOnly: {},
    flatSizeScaleLoaded,
  };

  const deviantEmCounts = new Map();
  const catAllMap = new Map();
  const catDbMap = new Map();
  const catRoMap = new Map();
  parsedQuests.sort((a, b) => a.record.Id - b.record.Id);

  for (const pq of parsedQuests) {
    const r = pq.record;
    const link = pq.link;
    const mapNight = r.Map >= 100 ? 1 : 0;
    const mapBase = mapNight ? r.Map - 100 : r.Map;
    const mapName = MAP_NAMES_EN[mapBase] ?? `Map#${mapBase}`;
    const isDev = (r.SubType === 11 || r.Level >= 101) ? 1 : 0;
    const devGrp = Math.floor(r.Id / 100);
    const devEm = isDev ? (devGroupToEm.get(devGrp) ?? '') : '';
    const devTier = isDev ? levelRank(r.Level) : '';
    if (isDev) {
      statsC.deviantQuestsTotal++;
      if (devEm) deviantEmCounts.set(devEm, (deviantEmCounts.get(devEm) ?? 0) + 1);
    }

    // Authoritative quest classification from questId range + aggregate ARC membership + SubType/Level/EnemyLevel
    const catMeta = classifyQuestCategory(r, {
      inVq: vqIds.has(r.Id),
      inGq: gqIds.has(r.Id),
      inGq2: gq2Ids.has(r.Id),
    });
    const category = catMeta.category;
    catAllMap.set(category, (catAllMap.get(category) ?? 0) + 1);

    // Quest English GMD strings (verified 1,849/1,849 = 7 strings; 1,355/1,355 exact match vs mhgu.db):
    // [0] title, [1] client, [2] flavor, [3] small monsters hint, [4] main goal, [5] fail condition, [6] subquest goal
    const strs = pq.engText?.strings ?? [];
    const nameEn = cleanGmdText(strs[0] ?? '');
    const clientEn = cleanGmdText(strs[1] ?? '');
    const goalEn = cleanGmdText(strs[4] ?? '');
    const failCondEn = cleanGmdText(strs[5] ?? '');
    const subGoalEn = cleanGmdText(strs[6] ?? '');

    // Target monsters with real binary multipliers from em_nando_tbl + dttune base_hp + sizeScale
    const monDetails = [];
    for (let slot = 0; slot < 5; slot++) {
      const m = r.Monsters[slot];
      if (m.Id === 0) continue;
      const { emArc } = decodeEmId(m.Id);
      const nHp = nando.rows[m.HealthTbl];
      const nAtk = nando.rows[m.AtkTbl];
      const nOth = nando.rows[m.OtherTbl];
      const baseHp = dttuneBaseHp.get(emArc) ?? null;
      const hpMult = nHp ? nHp.hp : null;
      const estHp = (baseHp !== null && hpMult !== null) ? Math.round(baseHp * hpMult) : null;
      const sc = emKeyToSizeScale.get(m.Id) ?? null;
      const mName = monNameByEm.get(emArc) ?? emArc;
      const parts = [
        `slot=${slot}`,
        `em=${emArc}`,
        `id=${m.Id}`,
        `name=${mName}`,
        `sub=${m.SubType}`,
        `aura=${m.AuraType}`,
        `diff=${m.Difficulty}`,
        `base_hp=${baseHp ?? ''}`,
        `hp_mult=${hpMult !== null ? fmtFloat(hpMult, 3) : ''}`,
        `est_hp=${estHp ?? ''}`,
        `atk_mult=${nAtk ? fmtFloat(nAtk.atk, 3) : ''}`,
        `def_mult=${nOth ? fmtFloat(nOth.def, 3) : ''}`,
        `stag_mult=${nOth ? fmtFloat(nOth.stagger, 3) : ''}`,
        `status_mult=${nOth ? fmtFloat(nOth.status, 3) : ''}`,
        `size_pct=${m.Size}`,
        `size_tbl=${m.SizeTbl}`,
        `base_true_cm=${sc ? fmtFloat(sc.trueSize, 1) : ''}`,
      ];
      monDetails.push(parts.join('|'));
    }

    const fmtCond = (c) => (c.param === 0 ? '' : `${CLEAR_PARAM_NAMES[c.param] ?? c.param}(val=${c.value},cnt=${c.count})`);
    const clearConds = r.ClearConditions.map(fmtCond).filter(Boolean).join('; ');
    const subCond = fmtCond(r.SubClearCondition);

    const remMainA = link ? fmtRemTable(link.remMain[0], pq.remsByBase) : '';
    const remMainB = link ? fmtRemTable(link.remMain[1], pq.remsByBase) : '';
    const remAddC = link ? fmtRemTable(link.remAdd[0], pq.remsByBase) : '';
    const remAddD = link ? fmtRemTable(link.remAdd[1], pq.remsByBase) : '';
    const remSub = link ? fmtRemTable(link.remSub, pq.remsByBase) : '';
    statsC.remTotalEntries += pq.remEntriesCount;
    statsC.remNonEmptyDecoded += pq.remNonEmptyCount;
    statsC.remEmptyZeroSkipped += pq.remEmptyCount;

    // Extract Special Permit tickets & key materials from all quest rem tables + enrich ticketItemToDeviantEm
    const ticketItems = new Map();
    for (const rem of pq.remsByBase.values()) {
      if (rem.empty) continue;
      for (const g of rem.groups) {
        for (const e of g.entries) {
          const nm = itemNameEn(e.item);
          if (/Hunter|Ticket|Permit|Commendation|Voucher/i.test(nm)) {
            ticketItems.set(e.item, `${e.item}:${nm}`);
            if (isDev && devEm && /Hunter/i.test(nm) && !ticketItemToDeviantEm.has(e.item)) {
              ticketItemToDeviantEm.set(e.item, devEm);
            }
          }
        }
      }
    }

    let dbCheck = db ? 'ROMFS_ONLY' : 'NO_DB';
    let grade = 'B';
    if (db) {
      const dq = db.questsById.get(r.Id);
      if (dq) {
        statsC.dbQuestsMatched++;
        catDbMap.set(category, (catDbMap.get(category) ?? 0) + 1);
        const errs = [];
        if (r.QuestTime !== dq.time_limit) errs.push(`time:${r.QuestTime}!=${dq.time_limit}`);
        if (r.Fee !== dq.fee) errs.push(`fee:${r.Fee}!=${dq.fee}`);
        if (r.Reward !== dq.reward) errs.push(`rew:${r.Reward}!=${dq.reward}`);
        const okSubRew = r.SubReward === dq.sub_reward
          && (dq.sub_hrp === null || dq.sub_hrp === undefined || r.SubHunterRankPoints === dq.sub_hrp);
        if (okSubRew) statsC.dbSubRewardsExact++;
        else errs.push(`sub:${r.SubReward}/${r.SubHunterRankPoints}!=${dq.sub_reward}/${dq.sub_hrp}`);
        if (dq.hrp !== null && r.HunterRankPoints !== dq.hrp) errs.push(`hrp:${r.HunterRankPoints}!=${dq.hrp}`);
        if (cleanGmdText(dq.name) && nameEn !== cleanGmdText(dq.name)) errs.push('name_diff');
        if (cleanGmdText(dq.goal) && goalEn !== cleanGmdText(dq.goal)) errs.push('goal_diff');
        if (cleanGmdText(dq.sub_goal) && subGoalEn !== cleanGmdText(dq.sub_goal)) errs.push('subgoal_diff');
        const okCat = catMeta.dbHub === dq.hub
          && catMeta.rank === dq.rank
          && (dq.hunter_type === undefined || dq.hunter_type === null || catMeta.hunterType === dq.hunter_type);
        if (okCat) statsC.dbCategoryExact++;
        else errs.push(`cat:${catMeta.dbHub}/${catMeta.rank}/ht${catMeta.hunterType}!=${dq.hub}/${dq.rank}/ht${dq.hunter_type}`);
        if (isDev && dq.permit_monster_id) {
          const dbPermEm = decodeEmId(dq.permit_monster_id).emArc;
          if (devEm === dbPermEm) statsC.dbPermitEmExact++;
          else errs.push(`permit:${devEm}!=${dbPermEm}`);
        }
        if (errs.length === 0) {
          statsC.dbQuestsExact++;
          dbCheck = 'MATCH_EXACT';
          grade = 'C';
        } else {
          statsC.dbQuestsDiff++;
          dbCheck = `DIFF(${errs.join(',')})`;
          grade = 'B';
        }
      } else {
        catRoMap.set(category, (catRoMap.get(category) ?? 0) + 1);
        dbCheck = 'ROMFS_ONLY';
        grade = 'B';
      }
    }

    tsv3Rows.push({
      quest_id: String(r.Id).padStart(7, '0'),
      quest_index: r.Index,
      quest_category: category,
      type_id: r.Type,
      type_name: TYPE_NAMES[r.Type] ?? '',
      sub_type_id: r.SubType,
      sub_type_name: SUBTYPE_NAMES[r.SubType] ?? '',
      level: r.Level,
      rank_label: levelRank(r.Level),
      enemy_level: r.EnemyLevel,
      name_en: nameEn,
      goal_en: goalEn,
      sub_goal_en: subGoalEn,
      fail_cond_en: failCondEn,
      client_en: clientEn,
      map_id: r.Map,
      map_base_id: mapBase,
      map_night: mapNight,
      map_name_en: mapName,
      time_limit_min: r.QuestTime,
      faints: r.Faints,
      start_type: r.StartType,
      req1: r.Requirement1,
      req2: r.Requirement2,
      combo_req: r.ComboRequirement,
      clear_type: r.ClearType,
      clear_conditions: clearConds,
      sub_condition: subCond,
      carve_level: r.CarveLevel,
      fee: r.Fee,
      reward_zenny: r.Reward,
      sub_reward_zenny: r.SubReward,
      hrp: r.HunterRankPoints,
      sub_hrp: r.SubHunterRankPoints,
      is_deviant_quest: isDev,
      deviant_em_id: devEm,
      deviant_tier: devTier,
      target_monsters_detail: monDetails.join(' ; '),
      rem_main_a: remMainA,
      rem_main_b: remMainB,
      rem_add_c: remAddC,
      rem_add_d: remAddD,
      rem_sub: remSub,
      special_permit_tickets_and_key_mats: [...ticketItems.values()].join('; '),
      db_cross_check: dbCheck,
      evidence_grade: grade,
      notes: `flags=0x${r.Flags.toString(16)};progNum=${r.ProgNum};extraTicket=${r.ExtraTicketCount}`,
    });
  }
  statsC.deviantLinesCount = deviantEmCounts.size;
  statsC.deviantQuestsByEm = Object.fromEntries([...deviantEmCounts.entries()].sort());
  statsC.categoryCountsAll = Object.fromEntries([...catAllMap.entries()].sort());
  statsC.categoryCountsDb = Object.fromEntries([...catDbMap.entries()].sort());
  statsC.categoryCountsRomfsOnly = Object.fromEntries([...catRoMap.entries()].sort());

  // ===============================================================================================
  // PART A (Weapons — All 14 Classes, full recipes, sharpness, specials & Deviant family attribution)
  // ===============================================================================================

  const kad = parseKireajiTable(readTbl('kireajiData.kad'), 'kireajiData.kad');
  const fue = parseFueMusicTable(readTbl('fueMusicData.fmt'), 'fueMusicData.fmt');

  const tsv1Rows = [];
  const statsA = {
    dbMode: db ? db.mode : 'none',
    dbHasComponents: db ? db.hasComponents : false,
    filesVerified: 58, // 14 * 4 + kad + fue
    baseFamiliesTotal: 0,
    levelRowsTotal: 0,
    placeholder01Rows: 0,
    devRemnantRows: 0,
    activeRows: 0,
    dbMatchedRows: 0,
    dbDiffRows: 0,
    dbAtkExact: 0,
    dbDefExact: 0,
    dbAffExact: 0,
    dbSlotsExact: 0,
    dbRarExact: 0,
    dbElem1Exact: 0,
    dbElem2Total: 0,
    dbElem2Exact: 0,
    dbDualElemTotal: 0,
    dbDualElemExact: 0,
    dbSharpExact: 0,
    dbSharpTotal: 0,
    dbGlTotal: 0,
    dbGlExact: 0,
    dbSaPhialTotal: 0,
    dbSaPhialExact: 0,
    dbCbPhialTotal: 0,
    dbCbPhialExact: 0,
    dbHhNotesTotal: 0,
    dbHhNotesExact: 0,
    dbBowTotal: 0,
    dbBowArcValid: 0,
    dbBowChargesExact: 0,
    dbBowCoatingsExact: 0,
    dbBowgunTotal: 0,
    dbBgDevExact: 0,
    dbBgRelExact: 0,
    dbBgRecExact: 0,
    wpdRowsTotal: 0,
    wpdDbExact: 0,
    wpdDbTotal: 0,
    wcdRowsTotal: 0,
    wcdDbExact: 0,
    wcdDbTotal: 0,
    deviantFamiliesTotal: 0,
    deviantFamiliesMappedToEm: 0,
    deviantFamiliesUnmapped: [],
  };

  for (const wMeta of WEAPON_CLASSES) {
    const nn = wMeta.nn;
    const bTable = parseWeaponBaseTable(readTbl(`weapon${nn}BaseData.w${nn}d`), wMeta, `weapon${nn}BaseData.w${nn}d`);
    const lTable = parseWeaponLevelTable(readTbl(`weapon${nn}LevelData.w${nn}d`), wMeta, `weapon${nn}LevelData.w${nn}d`);
    const pTable = parseWeaponProcessTable(readTbl(`weaponProcessW${nn}.wpd`), `weaponProcessW${nn}.wpd`);
    const cTable = parseWeaponCreateTable(readTbl(`weaponCreateW${nn}.wcd`), `weaponCreateW${nn}.wcd`);
    const engGmd = readLangGmd(engTblDir, `weapon${nn}MsgData_eng.gmd`);
    const chsGmd = readLangGmd(chsTblDir, `weapon${nn}MsgData_chS.gmd`);
    assert.equal(engGmd.stringCount, bTable.count * 6, `weapon${nn}MsgData_eng.gmd count mismatch`);

    statsA.baseFamiliesTotal += bTable.count;
    statsA.levelRowsTotal += lTable.count;
    statsA.wpdRowsTotal += pTable.count;
    statsA.wcdRowsTotal += cTable.count;

    const baseByFam = new Map(bTable.rows.map((r) => [r.fam, r]));
    const procByKey = new Map(pTable.rows.map((r) => [`${r.fam}:${r.idx}`, r]));
    const createByKey = new Map(cTable.rows.map((r) => [`${r.fam}:${r.idx}`, r]));

    // Reverse derive map: childFam -> parent description `parentFam@lv`
    const parentByFam = new Map();
    for (const b of bTable.rows) {
      for (const d of b.derives) {
        const list = parentByFam.get(d.fam) ?? [];
        list.push(`${b.fam}@Lv${d.lv}`);
        parentByFam.set(d.fam, list);
      }
    }

    // Collect all recipe item IDs per family to deterministically map Deviant families (mNamed==1) -> emNNN_04
    const famDeviantEm = new Map();
    for (const b of bTable.rows) {
      if (b.isNamed !== 1) continue;
      statsA.deviantFamiliesTotal++;
      const votes = new Map();
      const voteItem = (itemId, weight) => {
        const emT = ticketItemToDeviantEm.get(itemId);
        if (emT) votes.set(emT, (votes.get(emT) ?? 0) + weight * 10);
        const emM = deviantItemToEm.get(itemId);
        if (emM) votes.set(emM, (votes.get(emM) ?? 0) + weight);
      };
      for (const c of cTable.rows) {
        if (c.fam === b.fam) for (const m of c.mats) voteItem(m.itemId, 3);
      }
      for (const p of pTable.rows) {
        if (p.fam === b.fam) for (const m of p.mats) voteItem(m.itemId, 1);
      }
      let bestEm = '';
      if (votes.size > 0) {
        bestEm = [...votes.entries()].sort((a, b2) => b2[1] - a[1] || a[0].localeCompare(b2[0]))[0][0];
      }
      if (bestEm) {
        famDeviantEm.set(b.fam, bestEm);
        statsA.deviantFamiliesMappedToEm++;
      } else {
        statsA.deviantFamiliesUnmapped.push(`w${nn}:fam${b.fam}:${cleanGmdText(engGmd.strings[b.fam * 6])}`);
      }
    }

    // Track max idx per family in LevelData
    const maxIdxByFam = new Map();
    for (const l of lTable.rows) {
      maxIdxByFam.set(l.fam, Math.max(maxIdxByFam.get(l.fam) ?? 0, l.idx));
    }

    for (const l of lTable.rows) {
      const b = baseByFam.get(l.fam) ?? null;
      const dbId = (wMeta.cls << 16) | (l.fam << 8) | l.idx;
      const maxIdx = maxIdxByFam.get(l.fam) ?? l.idx;
      const isPlaceholder = l.fam === 0 && l.idx === 1;
      const dbRow = db ? db.weaponsById.get(dbId) : null;

      let status = 'ACTIVE';
      if (isPlaceholder) {
        status = 'PLACEHOLDER_0_1';
        statsA.placeholder01Rows++;
      } else if (db && !dbRow) {
        status = 'DEV_REMNANT';
        statsA.devRemnantRows++;
      } else {
        statsA.activeRows++;
      }

      // Compute stage name index (0=base, 2=final MHX, 4=ultimate GU)
      let nameSlot = 0;
      const finalLv = b ? b.finalLv : 0;
      const gExtra = b ? b.gRankExtraLvs : 0;
      if (b && !isPlaceholder) {
        if (gExtra > 0 && l.idx >= finalLv + gExtra) nameSlot = 4;
        else if (finalLv > 0 && l.idx >= finalLv) nameSlot = 2;
      }
      const gmdBaseIdx = b ? b.fam * 6 : 0;
      const baseNmEn = b ? (cleanGmdText(engGmd.strings[gmdBaseIdx + nameSlot]) || cleanGmdText(engGmd.strings[gmdBaseIdx])) : '';
      const baseNmChs = (b && chsGmd) ? (cleanGmdText(chsGmd.strings[gmdBaseIdx + nameSlot]) || cleanGmdText(chsGmd.strings[gmdBaseIdx])) : '';
      const nmEn = isPlaceholder ? '(None)' : (baseNmEn ? `${baseNmEn} ${l.idx}` : '');
      const nmChs = isPlaceholder ? '' : (baseNmChs ? `${baseNmChs} ${l.idx}` : '');

      const isFinalMhx = (b && finalLv > 0 && l.idx === finalLv) ? 1 : 0;
      const isUltimateGu = (!isPlaceholder && l.idx === maxIdx) ? 1 : 0;

      // Element & Sharpness
      const elem1Type = (b && l.elem1Val > 0) ? (ELEMENT_NAMES[b.elem1Type] ?? `Elem#${b.elem1Type}`) : 'None';
      const elem2Type = (wMeta.kind === 'db17' && b && l.elem2Val > 0)
        ? (ELEMENT_NAMES[b.extraType] ?? `Elem#${b.extraType}`)
        : 'None';

      let sharp = { base: '', plus1: '', plus2: '' };
      if (l.kireType !== null) {
        sharp = computeSharpnessStrings(kad.rows, l.kireType, l.kireLevel);
      }

      // Class-specific decoded fields (retained for strict db_cross_check parity)
      let classSpec = '';
      let glShellDecoded = '';
      let saPhialDecoded = '';
      let cbPhialDecoded = '';
      let hhNotesDecoded = '';
      let bowChargesDecoded = '';
      let bowCoatingMask = 0;
      let bgDevDecoded = '';
      let bgRelDecoded = '';
      let bgRecDecoded = '';
      if (wMeta.kind === 'gl16' && b) {
        glShellDecoded = `${GL_SHELL_TYPES[b.extraType] ?? `Type#${b.extraType}`} ${l.specialVal + 1}`;
        classSpec = glShellDecoded;
      } else if (wMeta.kind === 'hh16') {
        const fm = fue.rows[l.specialVal];
        hhNotesDecoded = fm ? fm.code : '';
        classSpec = fm ? `notes=${fm.code}(id=${l.specialVal})` : `noteId=${l.specialVal}`;
      } else if (wMeta.kind === 'sa17' && b) {
        saPhialDecoded = SA_PHIAL_TYPES[b.extraType] ?? `Phial#${b.extraType}`;
        classSpec = l.elem2Val > 0 ? `phial=${saPhialDecoded}(${l.elem2Val})` : `phial=${saPhialDecoded}`;
      } else if (wMeta.kind === 'cb17' && b) {
        cbPhialDecoded = CB_PHIAL_TYPES[b.extraType] ?? `Phial#${b.extraType}`;
        classSpec = `phial=${cbPhialDecoded}`;
      } else if (wMeta.kind === 'ig15' && b) {
        classSpec = `kinsect=${IG_KINSECT_TYPES[b.extraType] ?? `Kinsect#${b.extraType}`}`;
      } else if (wMeta.kind === 'db17') {
        classSpec = l.elem2Val > 0 ? `dualElem=${elem1Type}:${l.elem1Val}+${elem2Type}:${l.elem2Val}` : 'singleElem';
      } else if (wMeta.kind === 'bow31' && l.bow) {
        const arc = BOW_ARC_SHOTS[l.bow.arcShot] ?? `Arc#${l.bow.arcShot}`;
        bowChargesDecoded = l.bow.charges.map((c, idx2) => (c === 0 ? '' : `${decodeBowShot(c)}${idx2 >= l.bow.unlockedCharges ? '*' : ''}`)).join('|');
        bowCoatingMask = computeBowCoatingMask(l.bow.coatings);
        const coats = BOW_COATING_LABELS.map((lbl, idx2) => (l.bow.coatings[idx2] > 0 ? `${lbl}${l.bow.coatings[idx2] > 1 ? '+' : ''}` : null)).filter(Boolean).join(',');
        classSpec = `arc=${arc};charges=${bowChargesDecoded};coatings=${coats}`;
      } else if (wMeta.kind === 'bowgun' && l.bowgun) {
        const bg = l.bowgun;
        bgDevDecoded = BOWGUN_DEVIATION[bg.deviation] ?? `Dev#${bg.deviation}`;
        bgRelDecoded = BOWGUN_RELOAD[bg.reloadSpeed] ?? `Rel#${bg.reloadSpeed}`;
        bgRecDecoded = BOWGUN_RECOIL[bg.recoil] ?? `Rec#${bg.recoil}`;
        const ds = bg.downShot.filter((v) => v > 0).join(',');
        const us = bg.uniqueShells.filter((u) => u.shellId !== 74 && u.total > 0).map((u) => `s${u.shellId}:${u.total}/${u.clip}`).join(',');
        const activeAmmoCnt = bg.ammoSlots.filter((a) => a.clip > 0).length;
        classSpec = `dev=${bgDevDecoded};reload=${bgRelDecoded};recoil=${bgRecDecoded};rapidOrSiege=[${ds}];internal=[${us}];ammoTypes=${activeAmmoCnt}`;
      }

      // Recipes
      const cr = createByKey.get(`${l.fam}:${l.idx}`);
      const pr = procByKey.get(`${l.fam}:${l.idx}`);
      const crStr = cr ? fmtMatList(cr.mats) : '';
      const crScraps = cr && cr.scraps.length ? fmtMatList(cr.scraps) : '';
      const prStr = pr ? fmtMatList(pr.mats) : '';
      const prCat = pr && pr.catId > 0 ? `Cat#${pr.catId}:${pr.catPts}pt` : '';
      const prScraps = pr && pr.scraps.length ? fmtMatList(pr.scraps) : '';

      // Full subdivision cross-check against mhgu.db (every decoded field enforced)
      let dbCheck = 'NO_DB';
      let grade = 'B';
      if (db) {
        if (isPlaceholder) {
          dbCheck = 'PLACEHOLDER_0_1';
          grade = 'C';
        } else if (!dbRow) {
          dbCheck = 'DEV_REMNANT_NOT_IN_DB';
          grade = 'B';
        } else {
          statsA.dbMatchedRows++;
          const diffs = [];
          const okAtk = l.attack === dbRow.attack;
          const okDef = l.defense === dbRow.defense;
          const okAff = l.affinity === Number(dbRow.affinity);
          const okSl = l.slots === dbRow.num_slots;
          const okRar = Boolean(b && b.rarity === dbRow.rarity);
          if (okAtk) statsA.dbAtkExact++; else diffs.push(`atk:${l.attack}!=${dbRow.attack}`);
          if (okDef) statsA.dbDefExact++; else diffs.push(`def:${l.defense}!=${dbRow.defense}`);
          if (okAff) statsA.dbAffExact++; else diffs.push(`aff:${l.affinity}!=${dbRow.affinity}`);
          if (okSl) statsA.dbSlotsExact++; else diffs.push(`sl:${l.slots}!=${dbRow.num_slots}`);
          if (okRar) statsA.dbRarExact++; else diffs.push(`rar:${b?.rarity}!=${dbRow.rarity}`);

          // Primary element (10,877/10,877 including Switch Axe phial-only Base+0x11=0 -> db.element="")
          const expectedDbElem1 = elem1Type === 'None' ? '' : elem1Type;
          const okElem1 = expectedDbElem1 === (dbRow.element || '') && l.elem1Val === (dbRow.element_attack || 0);
          if (okElem1) statsA.dbElem1Exact++;
          else diffs.push(`e1:${expectedDbElem1}:${l.elem1Val}!=${dbRow.element || ''}:${dbRow.element_attack || 0}`);

          // Dual Blades secondary element
          if (wMeta.kind === 'db17') {
            statsA.dbElem2Total++;
            const expectedDbElem2 = elem2Type === 'None' ? '' : elem2Type;
            const okElem2 = expectedDbElem2 === (dbRow.element_2 || '') && l.elem2Val === (dbRow.element_2_attack || 0);
            if (okElem2) statsA.dbElem2Exact++;
            else diffs.push(`e2:${expectedDbElem2}:${l.elem2Val}!=${dbRow.element_2 || ''}:${dbRow.element_2_attack || 0}`);
            if (l.elem2Val > 0) {
              statsA.dbDualElemTotal++;
              if (okElem2) statsA.dbDualElemExact++;
            }
          }

          // Melee sharpness
          if (l.kireType !== null) {
            statsA.dbSharpTotal++;
            const fullSharp = `${sharp.base} ${sharp.plus1} ${sharp.plus2}`;
            if (fullSharp === dbRow.sharpness) statsA.dbSharpExact++;
            else diffs.push('sharp_diff');
          }

          // Class-specific weapon subdivisions
          if (wMeta.kind === 'gl16') {
            statsA.dbGlTotal++;
            if (glShellDecoded === dbRow.shelling_type) statsA.dbGlExact++;
            else diffs.push(`gl:${glShellDecoded}!=${dbRow.shelling_type}`);
          } else if (wMeta.kind === 'sa17') {
            statsA.dbSaPhialTotal++;
            if (saPhialDecoded === dbRow.phial) statsA.dbSaPhialExact++;
            else diffs.push(`sa:${saPhialDecoded}!=${dbRow.phial}`);
          } else if (wMeta.kind === 'cb17') {
            statsA.dbCbPhialTotal++;
            if (cbPhialDecoded === dbRow.phial) statsA.dbCbPhialExact++;
            else diffs.push(`cb:${cbPhialDecoded}!=${dbRow.phial}`);
          } else if (wMeta.kind === 'hh16') {
            statsA.dbHhNotesTotal++;
            if (hhNotesDecoded && hhNotesDecoded === dbRow.horn_notes) statsA.dbHhNotesExact++;
            else diffs.push(`hh:${hhNotesDecoded}!=${dbRow.horn_notes}`);
          } else if (wMeta.kind === 'bow31' && l.bow) {
            statsA.dbBowTotal++;
            if (l.bow.arcShot >= 0 && l.bow.arcShot < BOW_ARC_SHOTS.length) statsA.dbBowArcValid++;
            else diffs.push(`bow_arc:${l.bow.arcShot}`);
            if (bowChargesDecoded === dbRow.charges) statsA.dbBowChargesExact++;
            else diffs.push('bow_chg_diff');
            if (String(bowCoatingMask) === String(dbRow.coatings)) statsA.dbBowCoatingsExact++;
            else diffs.push(`bow_coat:${bowCoatingMask}!=${dbRow.coatings}`);
          } else if (wMeta.kind === 'bowgun' && l.bowgun) {
            statsA.dbBowgunTotal++;
            if (bgDevDecoded === dbRow.deviation) statsA.dbBgDevExact++;
            else diffs.push(`bg_dev:${bgDevDecoded}!=${dbRow.deviation}`);
            if (bgRelDecoded === dbRow.reload_speed) statsA.dbBgRelExact++;
            else diffs.push(`bg_rel:${bgRelDecoded}!=${dbRow.reload_speed}`);
            if (bgRecDecoded === dbRow.recoil) statsA.dbBgRecExact++;
            else diffs.push(`bg_rec:${bgRecDecoded}!=${dbRow.recoil}`);
          }

          // Upgrade & creation recipes (present in SQLite components table)
          const dbImp = db.improveCompsByTarget.get(dbId);
          if (dbImp && dbImp.length > 0) {
            statsA.wpdDbTotal++;
            const binImp = (pr?.mats ?? []).map((m) => `${m.itemId}:${m.qty}`).sort().join(',');
            if (binImp === dbImp.slice().sort().join(',')) statsA.wpdDbExact++;
            else diffs.push('wpd_diff');
          }
          const dbCr = db.createCompsByTarget.get(dbId);
          if (dbCr && dbCr.length > 0 && cr) {
            statsA.wcdDbTotal++;
            const binCr = cr.mats.map((m) => `${m.itemId}:${m.qty}`).sort().join(',');
            if (binCr === dbCr.slice().sort().join(',')) statsA.wcdDbExact++;
            else diffs.push('wcd_diff');
          }

          if (diffs.length > 0) statsA.dbDiffRows++;
          dbCheck = diffs.length === 0 ? 'MATCH_EXACT' : `DIFF(${diffs.join(',')})`;
          grade = diffs.length === 0 ? 'C' : 'B';
        }
      }

      const isDevFam = b && b.isNamed === 1 ? 1 : 0;
      const devEm = isDevFam ? (famDeviantEm.get(b.fam) ?? '') : '';
      const unkParts = [];
      if (b) unkParts.push(`base_u8@08=${b.unk08};u8@10=${b.unk10};mid=${b.midBytesHex};postNamed=${b.postNamedByte}`);
      if (wMeta.kind === 'bow31' && l.bow) unkParts.push(`bow_coat11@30=${l.bow.coatings[11]}[U]`);

      tsv1Rows.push({
        weapon_nn: nn,
        weapon_type: wMeta.name,
        class_id: wMeta.cls,
        fam: l.fam,
        idx: l.idx,
        db_weapon_id: dbId,
        record_status: status,
        name_en: nmEn,
        name_chs: nmChs,
        model_id: b ? b.modelId : '',
        sub_model_id: b ? b.subModelId : '',
        rarity: b ? b.rarity : '',
        is_final_mhx: isFinalMhx,
        is_ultimate_gu: isUltimateGu,
        attack: l.attack,
        defense: l.defense,
        affinity: l.affinity,
        elem1_type: elem1Type,
        elem1_val: l.elem1Val,
        elem2_type: elem2Type,
        elem2_val: l.elem2Val,
        slots: l.slots,
        kire_type: l.kireType ?? '',
        kire_level: l.kireLevel ?? '',
        sharpness_base: sharp.base,
        sharpness_plus1: sharp.plus1,
        sharpness_plus2: sharp.plus2,
        class_special_decoded: classSpec,
        class_special_raw_hex: l.specialRawHex,
        creation_cost: b ? b.creationCost : '',
        derive_from_parent: (parentByFam.get(l.fam) ?? []).join(';'),
        derive_children: b ? b.derives.map((d) => `${d.fam}@Lv${d.lv}`).join(';') : '',
        create_recipe: crStr,
        create_scraps: crScraps,
        upgrade_recipe: prStr,
        upgrade_cat_pts: prCat,
        upgrade_scraps: prScraps,
        is_deviant_family: isDevFam,
        deviant_em_id: devEm,
        db_cross_check: dbCheck,
        evidence_grade: grade,
        unknown_fields_note: unkParts.join(';'),
      });
    }
  }

  // Write all 3 TSV files strictly UTF-8 LF without BOM
  const tsv1Text = formatTsvStrict(WEAPONS_HEADERS, tsv1Rows);
  const tsv2Text = formatTsvStrict(ARMORS_SKILLS_DECOS_HEADERS, tsv2Rows);
  const tsv3Text = formatTsvStrict(QUESTS_HEADERS, tsv3Rows);

  const path1 = path.join(outDir, 'gu-weapons-all14-and-recipes.tsv');
  const path2 = path.join(outDir, 'gu-armors-deviants-skills-decos.tsv');
  const path3 = path.join(outDir, 'gu-quests-playable-lines-all.tsv');

  fs.writeFileSync(path1, tsv1Text, 'utf8');
  fs.writeFileSync(path2, tsv2Text, 'utf8');
  fs.writeFileSync(path3, tsv3Text, 'utf8');

  const metaOf = (p, txt, rows) => ({
    path: p,
    rows,
    lines: txt.split('\n').length - 1,
    bytes: Buffer.byteLength(txt, 'utf8'),
    sha256: sha256Hex(Buffer.from(txt, 'utf8')),
  });

  return {
    weapons: { ...metaOf(path1, tsv1Text, tsv1Rows.length), stats: statsA },
    armorsSkillsDecos: { ...metaOf(path2, tsv2Text, tsv2Rows.length), stats: statsB },
    quests: { ...metaOf(path3, tsv3Text, tsv3Rows.length), stats: statsC },
  };
}

// ---- 6. Comprehensive Zero-Retail `--selftest` Gate --------------------------------------------

export async function runSelftest() {
  let checks = 0;
  const ok = (cond, msg) => {
    assert.ok(cond, msg);
    checks++;
  };
  const throws = (fn, re, msg) => {
    let err = null;
    try { fn(); } catch (e) { err = e; }
    assert.ok(err && re.test(err.message), `${msg} (got: ${err?.message ?? 'no error'})`);
    checks++;
  };

  // --- Group 1: Synthetic binary round-trip & field assertions for ALL formats ---
  // 1a. kireajiData.kad
  {
    const doc = {
      version: 1.2,
      rows: [
        { index: 0, thresholds: [90, 130, 240, 310, 370, 450, 450] },
        { index: 1, thresholds: [60, 100, 220, 320, 360, 450, 450] },
      ],
    };
    const raw = serializeKireajiTable(doc);
    const parsed = parseKireajiTable(raw, 'synth.kad');
    ok(Buffer.compare(serializeKireajiTable(parsed), raw) === 0, 'kad byte-exact roundtrip');
    const sh = computeSharpnessStrings(parsed.rows, 0, 0);
    ok(sh.base === '9.4.2.0.0.0.0' && sh.plus1 === '9.4.4.0.0.0.0' && sh.plus2 === '9.4.7.0.0.0.0', 'kad sharpness exact match');
    const sh2 = computeSharpnessStrings(parsed.rows, 1, 2);
    ok(sh2.base === '6.4.10.0.0.0.0' && sh2.plus2 === '6.4.12.3.0.0.0', 'kad sharpness Lv2 +2 exact match');
  }

  // 1b. fueMusicData.fmt
  {
    const doc = { version: 1.2, rows: [{ index: 0, notes: [1, 4, 3] }, { index: 1, notes: [2, 7, 3] }] };
    const raw = serializeFueMusicTable(doc);
    const parsed = parseFueMusicTable(raw, 'synth.fmt');
    ok(Buffer.compare(serializeFueMusicTable(parsed), raw) === 0, 'fmt byte-exact roundtrip');
    ok(parsed.rows[0].code === 'WBR' && parsed.rows[1].code === 'PCR', 'fmt note decoding');
  }

  // 1c. All 5 weapon Base/Level stride families (15B, 16B, 17B, 31B, 100B) + wpd + wcd
  for (const wMeta of [
    WEAPON_CLASSES[0],  // 00 GS (33B / 15B)
    WEAPON_CLASSES[8],  // 09 GL (34B / 16B)
    WEAPON_CLASSES[7],  // 08 SA (34B / 17B)
    WEAPON_CLASSES[9],  // 10 Bow (33B / 31B)
    WEAPON_CLASSES[5],  // 06 LBG (32B / 100B)
  ]) {
    const bDoc = {
      version: 2.1,
      rows: [
        { fam: 0, modelId: 0, subModelId: 0, rarity: 1, creationCost: 0, isNamed: 0, derives: [] },
        {
          fam: 1, modelId: 130, subModelId: 130, unk08: 1, finalLv: 8, gRankExtraLvs: 3,
          rarity: 11, creationCost: 45000, elem1Type: 1, extraType: 2, isNamed: 1,
          derives: [{ lv: 5, fam: 2 }],
        },
      ],
    };
    const bRaw = serializeWeaponBaseTable(bDoc, wMeta);
    const bParsed = parseWeaponBaseTable(bRaw, wMeta, `synth_w${wMeta.nn}_base`);
    ok(Buffer.compare(serializeWeaponBaseTable(bParsed, wMeta), bRaw) === 0, `w${wMeta.nn} Base roundtrip`);
    ok(bParsed.rows[1].rarity === 11 && bParsed.rows[1].isNamed === 1 && bParsed.rows[1].creationCost === 45000, `w${wMeta.nn} Base fields`);
    ok(bParsed.rows[1].derives.length === 1 && bParsed.rows[1].derives[0].fam === 2, `w${wMeta.nn} Base derive`);

    const lDoc = {
      version: 1.2,
      rows: [{
        rowKey: 1, fam: 1, idx: 1, kireType: 10, kireLevel: 2, attack: 320, defense: 15, affinity: -15,
        elem1Val: 24, elem2Val: 18, slots: 2, specialVal: 3,
        bow: { arcShot: 2, unlockedCharges: 3, charges: [1, 7, 13, 19], coatings: [1, 1, 0, 0, 1, 0, 0, 0, 0, 0, 1, 1] },
        bowgun: {
          deviation: 1, reloadSpeed: 6, recoil: 6, downShot: [16, 0, 0, 0, 0],
          uniqueShells: [{ shellId: 60, total: 20, clip: 4 }],
          ammoSlots: [{ clip: 6, flag: 1 }, { clip: 5, flag: 0 }],
        },
      }],
    };
    const lRaw = serializeWeaponLevelTable(lDoc, wMeta);
    const lParsed = parseWeaponLevelTable(lRaw, wMeta, `synth_w${wMeta.nn}_lvl`);
    ok(Buffer.compare(serializeWeaponLevelTable(lParsed, wMeta), lRaw) === 0, `w${wMeta.nn} Level roundtrip`);
    ok(lParsed.rows[0].attack === 320 && lParsed.rows[0].affinity === -15 && lParsed.rows[0].slots === 2, `w${wMeta.nn} Level core fields`);
    if (wMeta.kind === 'bow31') {
      ok(decodeBowShot(lParsed.rows[0].bow.charges[3]) === 'Heavy 4', 'Bow charge decode');
    }
    if (wMeta.kind === 'bowgun') {
      ok(lParsed.rows[0].bowgun.uniqueShells[0].shellId === 60 && lParsed.rows[0].bowgun.ammoSlots[0].clip === 6, 'Bowgun unique/ammo decode');
    }
  }

  // 1d. wpd (3B mat stride, fam then idx) & wcd (4B mat stride, idx then fam)
  {
    const wpdDoc = {
      version: 1.0,
      rows: [{ fam: 7, idx: 3, mats: [{ itemId: 321, qty: 2 }, { itemId: 519, qty: 5 }], catId: 4, catPts: 6, scraps: [{ itemId: 2158, qty: 2 }] }],
    };
    const wpdRaw = serializeWeaponProcessTable(wpdDoc);
    const wpdParsed = parseWeaponProcessTable(wpdRaw, 'synth.wpd');
    ok(Buffer.compare(serializeWeaponProcessTable(wpdParsed), wpdRaw) === 0, 'wpd roundtrip');
    ok(wpdParsed.rows[0].fam === 7 && wpdParsed.rows[0].idx === 3 && wpdParsed.rows[0].mats[1].itemId === 519, 'wpd key order & 3B stride');

    const wcdDoc = {
      version: 1.0,
      rows: [{ fam: 9, idx: 1, dispFlag: 1, mats: [{ itemId: 318, qty: 4, keyFlag: 1 }], rankOrCat: 0, scraps: [{ itemId: 2158, qty: 2 }] }],
    };
    const wcdRaw = serializeWeaponCreateTable(wcdDoc);
    ok(wcdRaw.readUInt16LE(8) === 1 && wcdRaw.readUInt16LE(10) === 9, 'wcd reversed key order (idx @+0, fam @+2)');
    const wcdParsed = parseWeaponCreateTable(wcdRaw, 'synth.wcd');
    ok(Buffer.compare(serializeWeaponCreateTable(wcdParsed), wcdRaw) === 0, 'wcd roundtrip');
    ok(wcdParsed.rows[0].fam === 9 && wcdParsed.rows[0].idx === 1 && wcdParsed.rows[0].mats[0].itemId === 318, 'wcd fields');
  }

  // 1e. Armor ASD, ABD, ACRD, APD
  {
    const asdDoc = {
      version: 38.0,
      rows: [{
        seriesId: 617, sortId: 620, enableParts: [1, 1, 1, 1, 1], modelId: 673,
        male: 1, female: 1, blade: 1, gunner: 0, priceCandidate: 5000, uniqueResistId: 0,
        res: [-2, 2, 1, -1, 0],
        partSkills: [[{ treeId: 144, pts: 2 }, { treeId: 162, pts: 2 }], [], [], [], []],
        rarity: 11, maxLv: 10, maxLvLimit: 5, defense: 130, defCurveIdx: 0,
        partSlots: [0, 0, 0, 0, 0], tailMetaHex: '0102030405060708090a0b0c0d0e',
      }],
    };
    const asdRaw = serializeArmorSeriesTable(asdDoc);
    const asdParsed = parseArmorSeriesTable(asdRaw, 'synth.asd');
    ok(Buffer.compare(serializeArmorSeriesTable(asdParsed), asdRaw) === 0, 'asd roundtrip');
    ok(asdParsed.rows[0].defense === 130 && asdParsed.rows[0].rarity === 11 && asdParsed.rows[0].res[0] === -2, 'asd u8 defense & rarity-1 exact');

    const abdDoc = { version: 38.0, rows: [{ steps: [4, 4, 8, 6, 6, 22, 8, 2, 10, 10, 10, 10, 14, 18, 0, 0, 0, 0, 0, 0] }] };
    const abdRaw = serializeArmorBuildTable(abdDoc);
    const abdParsed = parseArmorBuildTable(abdRaw, 'synth.abd');
    ok(Buffer.compare(serializeArmorBuildTable(abdParsed), abdRaw) === 0 && abdParsed.rows[0].sum === 132, 'abd roundtrip & sum');

    const acrdDoc = {
      version: 1.0,
      rows: [{ seriesIds: [617, 618], dispFlag: 1, mats: [{ itemId: 1843, qty: 1, keyFlag: 1 }], rankOrCat: 0, scraps: [{ itemId: 2170, qty: 1 }] }],
    };
    const acrdRaw = serializeArmorCreateTable(acrdDoc);
    const acrdParsed = parseArmorCreateTable(acrdRaw, 'synth.acrd');
    ok(Buffer.compare(serializeArmorCreateTable(acrdParsed), acrdRaw) === 0 && acrdParsed.rows[0].seriesIds.length === 2, 'acrd roundtrip');

    const apdDoc = {
      version: 1.0,
      rows: [{ seriesIds: [617, 618], level: 2, mats: [{ itemId: 1844, qty: 1 }], catId: 15, catPts: 6, scraps: [] }],
    };
    const apdRaw = serializeArmorProcessTable(apdDoc);
    const apdParsed = parseArmorProcessTable(apdRaw, 'synth.apd');
    ok(Buffer.compare(serializeArmorProcessTable(apdParsed), apdRaw) === 0 && apdParsed.rows[0].level === 2, 'apd roundtrip');
  }

  // 1f. Skills SKT, SKD, Decos DECO, DCD + compound sub-skill parser
  {
    const sktDoc = {
      version: 34.0,
      rows: [{ treeId: 144, padHex: '000000', categoryFlag: 1, tierChain: [0, 0, 0, 266, 266, 266, 266] }],
    };
    const sktRaw = serializeSkillTypeTable(sktDoc);
    const sktParsed = parseSkillTypeTable(sktRaw, 'synth.skt');
    ok(Buffer.compare(serializeSkillTypeTable(sktParsed), sktRaw) === 0, 'skt roundtrip');
    ok(sktParsed.rows[0].thresholds.length === 1 && sktParsed.rows[0].thresholds[0].pts === 10 && sktParsed.rows[0].thresholds[0].skillId === 266, 'skt threshold extract');

    const skdDoc = { version: 34.0, rows: [{ skillId: 266, tail14Hex: '0101010101010101010101010101' }] };
    const skdRaw = serializeSkillDataTable(skdDoc);
    const skdParsed = parseSkillDataTable(skdRaw, 'synth.skd');
    ok(Buffer.compare(serializeSkillDataTable(skdParsed), skdRaw) === 0, 'skd roundtrip');

    const subs = parseCompoundSubSkillsFromEngDesc('Combines the effects of "Attack Up (L)" and "Evasion +2."');
    ok(subs.length === 2 && subs[0] === 'Attack Up (L)' && subs[1] === 'Evasion +2', 'compound sub-skill parser');

    const decoDoc = {
      version: 21.3,
      rows: [
        { slots: 3, tree1: 18, pts1: 5, tree2: 19, pts2: -1 },
        { slots: 1, tree1: 0, pts1: 0, tree2: 0, pts2: 0 },
      ],
    };
    const decoRaw = serializeDecoDataTable(decoDoc);
    const decoParsed = parseDecoDataTable(decoRaw, 'synth.deco');
    ok(Buffer.compare(serializeDecoDataTable(decoParsed), decoRaw) === 0, 'deco roundtrip');
    ok(decoParsed.rows[0].pts2 === -1 && decoParsed.rows[1].isPlaceholder === true, 'deco signed pts & placeholder');

    const dcdDoc = { version: 1.0, rows: [{ itemId: 2638, flag: 0, mats: [{ itemId: 339, qty: 1 }, { itemId: 616, qty: 2 }] }] };
    const dcdRaw = serializeDecoCreateTable(dcdDoc);
    const dcdParsed = parseDecoCreateTable(dcdRaw, 'synth.dcd');
    ok(Buffer.compare(serializeDecoCreateTable(dcdParsed), dcdRaw) === 0, 'dcd roundtrip');
  }

  // 1g. Quest EXT + QDL + REM synthetic roundtrip
  {
    const ext = Buffer.alloc(369, 0);
    ext.writeUInt32LE(0x434b0000, 0);
    ext.writeInt32LE(1, 4);
    ext.writeInt32LE(40411, 8 + 4);
    ext[8 + 0x09] = 11; // SpecialPermit
    ext[8 + 0x0a] = 111; // G1
    ext[8 + 0x0c] = 23; // Jungle
    ext[8 + 0x0e] = 50; // 50 min
    ext[8 + 0x0f] = 3;  // 3 faints
    ext.writeUInt16LE(1025, 8 + 0x5c);
    const { record } = parseQuestExt(ext, 'synth.ext');
    ok(record.Id === 40411 && record.SubType === 11 && levelRank(record.Level) === 'deviant-G1', 'questExt parse');

    const rem = Buffer.alloc(184, 0);
    rem.writeFloatLE(1.0, 0);
    rem.writeUInt32LE(1, 4);
    rem[0x08] = 1; rem[0x09] = 1;
    rem.writeUInt16LE(1843, 0x18); rem[0x1a] = 2; rem[0x1b] = 100;
    rem.writeUInt32LE(0xff000000, 0x1c);
    const pr = parseRem(rem, 'synth.rem');
    ok(pr.groups.length === 1 && pr.groups[0].entries[0].item === 1843 && pr.clean, 'rem parse');

    // Bow 3-charge empty slot formatting & coating bitmask regressions
    const ch3 = [2, 3, 4, 0].map((c, idx2) => (c === 0 ? '' : `${decodeBowShot(c)}${idx2 >= 2 ? '*' : ''}`)).join('|');
    ok(ch3 === 'Rapid 2|Rapid 3|Rapid 4*|', 'bow 3-charge empty 4th slot formatting');
    ok(computeBowCoatingMask([1, 0, 0, 0, 1, 1, 0, 0, 0, 0, 1, 1]) === 1121, 'bow coatings[0..10] bitmask parity (slot 11 excluded)');

    // 1h. Bowgun 3-table enum regressions (deviation, reload, recoil)
    ok(
      BOWGUN_DEVIATION[0] === 'None' && BOWGUN_DEVIATION[1] === 'L Mild'
      && BOWGUN_DEVIATION[2] === 'L Severe' && BOWGUN_DEVIATION[3] === 'R Mild'
      && BOWGUN_DEVIATION[4] === 'R Severe' && BOWGUN_DEVIATION[5] === 'RL Mild'
      && BOWGUN_DEVIATION[6] === 'RL Severe' && BOWGUN_DEVIATION.length === 7,
      'bowgun deviation enum exact 0..6 bijection',
    );
    ok(
      BOWGUN_RELOAD[3] === 'V.Slow' && BOWGUN_RELOAD[4] === 'Bel. Ave.'
      && BOWGUN_RELOAD[5] === 'Average' && BOWGUN_RELOAD[6] === 'Abv. Ave.'
      && BOWGUN_RELOAD[7] === 'V.Fast' && BOWGUN_RELOAD[3] !== BOWGUN_RELOAD[4]
      && BOWGUN_RELOAD[2] === undefined && BOWGUN_RELOAD[8] === undefined,
      'bowgun reload enum exact 3..7 bijection (no unverified guesses)',
    );
    ok(
      BOWGUN_RECOIL[5] === 'Short' && BOWGUN_RECOIL[6] === 'Some'
      && BOWGUN_RECOIL[7] === 'Medium' && BOWGUN_RECOIL[8] === 'High'
      && BOWGUN_RECOIL[4] === undefined && BOWGUN_RECOIL[9] === undefined,
      'bowgun recoil enum exact 5..8 bijection (no unverified guesses)',
    );

    // 1i. itemData.itm +0x05 -> rarity = raw + 1 roundtrip
    const itmDoc = {
      version: 21.3,
      rows: [
        { id: 0, kind: 0, rawRarity: 0, maxCount: 0, sell: 0, buy: 0 },
        { id: 1, kind: 1, rawRarity: 3, maxCount: 10, sell: 100, buy: 1000 },
        { id: 2, kind: 2, rawRarity: 7, maxCount: 99, sell: 2500, buy: 25000 },
      ],
    };
    const itmRaw = serializeItemDataTable(itmDoc);
    const itmParsed = parseItemDataTable(itmRaw, 'synth.itm');
    ok(Buffer.compare(serializeItemDataTable(itmParsed), itmRaw) === 0, 'itemData.itm byte-exact roundtrip');
    ok(itmParsed.rows[0].rarity === 1 && itmParsed.rows[1].rarity === 4 && itmParsed.rows[2].rarity === 8, 'itemData.itm +0x05 rarity = raw + 1');

    // 1j. Quest category authoritative classifier regressions across all questId prefixes
    const qCatCases = [
      [{ Id: 101, SubType: 10, Level: 1, EnemyLevel: 0 }, { inVq: true, inGq: false, inGq2: false }, 'Village_LR', 'Village', 'LR', 0],
      [{ Id: 636, SubType: 10, Level: 6, EnemyLevel: 3 }, { inVq: true, inGq: false, inGq2: false }, 'Village_HR', 'Village', 'HR', 0],
      [{ Id: 1009, SubType: 10, Level: 10, EnemyLevel: 5 }, { inVq: true, inGq: false, inGq2: false }, 'Village_G', 'Village', 'G', 0],
      [{ Id: 712, SubType: 4, Level: 7, EnemyLevel: 3 }, { inVq: false, inGq: false, inGq2: false }, 'Village_Unused_HR', 'Village', 'HR', 0],
      [{ Id: 10519, SubType: 7, Level: 5, EnemyLevel: 3 }, { inVq: false, inGq: true, inGq2: false }, 'Hub_HR', 'Guild', 'HR', 0],
      [{ Id: 11110, SubType: 8, Level: 11, EnemyLevel: 5 }, { inVq: false, inGq: false, inGq2: true }, 'Hub_G', 'Guild', 'G', 0],
      [{ Id: 11301, SubType: 4, Level: 13, EnemyLevel: 5 }, { inVq: false, inGq: false, inGq2: false }, 'Hub_Unused_G', 'Guild', 'G', 0],
      [{ Id: 20001, SubType: 10, Level: 2, EnemyLevel: 1 }, { inVq: false, inGq: true, inGq2: false }, 'Arena_LR', 'Arena', 'LR', 0],
      [{ Id: 30101, SubType: 10, Level: 0, EnemyLevel: 0 }, { inVq: true, inGq: false, inGq2: false }, 'Training_Hunter', 'Training', 'LR', 0],
      [{ Id: 41816, SubType: 11, Level: 116, EnemyLevel: 5 }, { inVq: false, inGq: true, inGq2: false }, 'Deviant_Permit', 'Permit', 'G', 0],
      [{ Id: 90000, SubType: 0, Level: 1, EnemyLevel: 0 }, { inVq: false, inGq: false, inGq2: false }, 'Demo_Dev_Dummy', 'Dummy', 'LR', 0],
      [{ Id: 100401, SubType: 9, Level: 4, EnemyLevel: 0 }, { inVq: true, inGq: false, inGq2: false }, 'Village_Prowler_LR', 'Village', 'LR', 1],
      [{ Id: 111101, SubType: 9, Level: 11, EnemyLevel: 5 }, { inVq: false, inGq: false, inGq2: true }, 'Hub_Prowler_G', 'Guild', 'G', 1],
      [{ Id: 120005, SubType: 10, Level: 11, EnemyLevel: 5 }, { inVq: false, inGq: true, inGq2: false }, 'Arena_Prowler_G', 'Arena', 'G', 1],
      [{ Id: 130301, SubType: 10, Level: 0, EnemyLevel: 0 }, { inVq: true, inGq: false, inGq2: false }, 'Training_Prowler', 'Training', 'LR', 1],
      [{ Id: 1010004, SubType: 10, Level: 3, EnemyLevel: 1 }, { inVq: false, inGq: false, inGq2: false }, 'Event_LR', 'Event', 'LR', 0],
      [{ Id: 1020015, SubType: 10, Level: 13, EnemyLevel: 5 }, { inVq: false, inGq: false, inGq2: false }, 'Event_Challenge_G', 'Event', 'G', 0],
      [{ Id: 1110001, SubType: 9, Level: 2, EnemyLevel: 1 }, { inVq: false, inGq: false, inGq2: false }, 'Event_Prowler_LR', 'Event', 'LR', 1],
      [{ Id: 1120007, SubType: 10, Level: 12, EnemyLevel: 5 }, { inVq: false, inGq: false, inGq2: false }, 'Event_Challenge_Prowler_G', 'Event', 'G', 1],
    ];
    for (const [rec, agg, expCat, expHub, expRank, expHt] of qCatCases) {
      const got = classifyQuestCategory(rec, agg);
      ok(
        got.category === expCat && got.dbHub === expHub && got.rank === expRank && got.hunterType === expHt,
        `quest category ${rec.Id}: expected ${expCat}/${expHub}/${expRank}/ht${expHt}, got ${JSON.stringify(got)}`,
      );
    }

    // 1k. DEVIANT_SET_SUMMARY anti-spoofing (no-DB must emit NO_DB/B; piece diff must cascade to DIFF/B)
    const dev0 = DEVIANT_ROSTER[0];
    const noDbSet = evaluateDeviantSetCrossCheck({
      db: null, enabledCount: 5,
      pieceChecks: ARMOR_PARTS.map((p) => ({ slot: p.slot, dbCheck: 'NO_DB', grade: 'B' })),
      soulSkillId: 266, soulXSkillId: 284, dev: dev0,
    });
    ok(noDbSet.dbCheck === 'NO_DB' && noDbSet.grade === 'B', 'DEVIANT_SET_SUMMARY without DB must not spoof MATCH_EXACT/C');
    const mockDb = {
      skillsById: new Map([
        [266, { _id: 266, skill_tree_id: dev0.treeId, required_skill_tree_points: 10 }],
        [284, { _id: 284, skill_tree_id: dev0.xTreeId, required_skill_tree_points: 10 }],
      ]),
    };
    const diffSet = evaluateDeviantSetCrossCheck({
      db: mockDb, enabledCount: 5,
      pieceChecks: [
        { slot: 'Head', dbCheck: 'DIFF(rar:5!=6)', grade: 'B' },
        { slot: 'Body', dbCheck: 'MATCH_EXACT', grade: 'C' },
        { slot: 'Arms', dbCheck: 'MATCH_EXACT', grade: 'C' },
        { slot: 'Waist', dbCheck: 'MATCH_EXACT', grade: 'C' },
        { slot: 'Legs', dbCheck: 'MATCH_EXACT', grade: 'C' },
      ],
      soulSkillId: 266, soulXSkillId: 284, dev: dev0,
    });
    ok(diffSet.dbCheck.startsWith('DIFF(') && diffSet.grade === 'B', 'DEVIANT_SET_SUMMARY cascades underlying piece DIFF to B');
    const okSet = evaluateDeviantSetCrossCheck({
      db: mockDb, enabledCount: 5,
      pieceChecks: ARMOR_PARTS.map((p) => ({ slot: p.slot, dbCheck: 'MATCH_EXACT', grade: 'C' })),
      soulSkillId: 266, soulXSkillId: 284, dev: dev0,
    });
    ok(okSet.dbCheck === 'MATCH_EXACT' && okSet.grade === 'C', 'DEVIANT_SET_SUMMARY earns MATCH_EXACT/C only with full DB parity');
  }

  // --- Group 2: Fail-closed negative controls (truncation, trailing garbage, corrupt version, hygiene) ---
  {
    const goodKad = serializeKireajiTable({ version: 1.2, rows: [{ thresholds: [40, 100, 180, 300, 370, 450, 450] }] });
    throws(() => parseKireajiTable(goodKad.subarray(0, 6), 'truncHdr'), /truncated header/, 'reject truncated header');
    throws(() => parseKireajiTable(goodKad.subarray(0, goodKad.length - 1), 'truncBody'), /EOF size mismatch/, 'reject truncated body');
    throws(() => parseKireajiTable(Buffer.concat([goodKad, Buffer.from([0xaa])]), 'trail'), /EOF size mismatch/, 'reject trailing garbage');
    const badVer = Buffer.from(goodKad);
    badVer.writeFloatLE(9.9, 0);
    throws(() => parseKireajiTable(badVer, 'badVer'), /bad version/, 'reject corrupt version');

    const badAsd = Buffer.alloc(8 + 127 + 2, 0);
    badAsd.writeFloatLE(38.0, 0); badAsd.writeUInt32LE(1, 4);
    throws(() => parseArmorSeriesTable(badAsd, 'badAsd'), /EOF size mismatch/, 'reject trailing garbage on ASD');

    const badSkt = Buffer.alloc(8 + 19, 0);
    badSkt.writeFloatLE(33.0, 0); badSkt.writeUInt32LE(1, 4);
    throws(() => parseSkillTypeTable(badSkt, 'badSkt'), /bad version/, 'reject bad version on SKT');

    // Hygiene positive controls (MUST reject) + negative controls (MUST accept)
    throws(() => sanitizeCell('abc\u3042def'), /Japanese kana/, 'reject kana positive control');
    throws(() => sanitizeCell('NaN'), /invalid token/, 'reject NaN positive control');
    throws(() => sanitizeCell('DIFF(rar:5!=undefined)'), /invalid token/, 'reject parenthesized undefined positive control');
    throws(() => sanitizeCell('val=(NaN)'), /invalid token/, 'reject parenthesized NaN positive control');
    throws(() => sanitizeCell('bound=-Infinity)'), /invalid token/, 'reject parenthesized -Infinity positive control');
    throws(() => sanitizeCell('obj=[object Object]'), /invalid token/, 'reject [object Object] positive control');
    ok(sanitizeCell('Infinite Blade') === 'Infinite Blade', 'accept legitimate word Infinite negative control');
    ok(sanitizeCell('DIFF(atk:100!=120)') === 'DIFF(atk:100!=120)', 'accept legitimate DIFF negative control');
    ok(sanitizeCell('-0.0') === '0' && fmtFloat(-0.0, 3) === '0', 'normalize -0.0 -> 0');
    ok(sanitizeCell('真\uFF65红盔') === '真\u00B7红盔', 'normalize U+FF65 halfwidth dot');
  }

  // --- Group 3: 3-form MHGU_ROMFS resolution & unknown-arg exit code 2 ---
  {
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'gu-eq-selftest-'));
    try {
      const outer = path.join(tmpBase, 'mhgu-romfs');
      const romfsMid = path.join(outer, 'romfs');
      const nativeNx = path.join(romfsMid, 'nativeNX');
      fs.mkdirSync(path.join(nativeNx, 'table'), { recursive: true });
      fs.mkdirSync(path.join(nativeNx, 'loc'), { recursive: true });

      ok(resolveRomfsRoot(nativeNx, REPO_ROOT) === nativeNx, 'MHGU_ROMFS form 1 (nativeNX)');
      ok(resolveRomfsRoot(`${nativeNx}${path.sep}`, REPO_ROOT) === nativeNx, 'MHGU_ROMFS form 1 trailing sep');
      ok(resolveRomfsRoot(romfsMid, REPO_ROOT) === nativeNx, 'MHGU_ROMFS form 2 (romfs parent)');
      ok(resolveRomfsRoot(outer, REPO_ROOT) === nativeNx, 'MHGU_ROMFS form 3 (outer root)');
      const defRoot = resolveRomfsRoot('', REPO_ROOT);
      ok(defRoot === null, 'unset MHGU_ROMFS returns null (fail-closed)');

      // Unknown CLI argument must fail closed with exit code 2 (and parseArgs must throw)
      throws(() => parseArgs(['--bogus-flag']), /Unknown argument/, 'parseArgs rejects unknown flag');
      throws(() => parseArgs(['--romfs']), /Missing value/, 'parseArgs rejects missing flag value');
      const badCli = spawnSync(process.execPath, [__filename, '--unknown-arg-test'], { encoding: 'utf8' });
      ok(badCli.status === 2, `CLI unknown arg exits 2 (got ${badCli.status})`);

      // Isolated ESM import() produces 0 bytes on stdout
      const impRes = spawnSync(
        process.execPath,
        ['--input-type=module', '-e', `import(${JSON.stringify(pathToFileURL(__filename).href)});`],
        { encoding: 'utf8' },
      );
      ok(impRes.status === 0 && impRes.stdout.length === 0, `isolated import() 0 stdout (status=${impRes.status}, outLen=${impRes.stdout.length})`);

      // --- Group 4: Synthetic JSON-dir DB items.json merge + none mode + 2-run SHA-256 parity ---
      const synthJsonDir = path.join(tmpBase, 'json-db');
      fs.mkdirSync(synthJsonDir, { recursive: true });
      fs.writeFileSync(path.join(synthJsonDir, 'items.json'), JSON.stringify([
        { _id: 65793, name: 'Petrified Blade 1', rarity: 1 },
        { _id: 1310721, name: 'Bherna Turban', rarity: 2 },
        { _id: 2638, name: 'Antidote Jwl 1', rarity: 4 },
      ]), 'utf8');
      fs.writeFileSync(path.join(synthJsonDir, 'weapons.json'), JSON.stringify([
        { _id: 65793, attack: 60, defense: 0, affinity: '0', num_slots: 0 },
      ]), 'utf8');
      fs.writeFileSync(path.join(synthJsonDir, 'armor.json'), JSON.stringify([
        { _id: 1310721, slot: 'Head', defense: 1, max_defense: 25, num_slots: 1 },
      ]), 'utf8');
      fs.writeFileSync(path.join(synthJsonDir, 'decorations.json'), JSON.stringify([
        { _id: 2638, num_slots: 1 },
      ]), 'utf8');
      fs.writeFileSync(path.join(synthJsonDir, 'skills.json'), '[]', 'utf8');
      fs.writeFileSync(path.join(synthJsonDir, 'quests.json'), '[]', 'utf8');
      fs.writeFileSync(path.join(synthJsonDir, 'monsters.json'), '[]', 'utf8');
      const jDb = await loadCrossCheckDb(synthJsonDir);
      ok(jDb && jDb.mode === 'json-dir' && jDb.hasComponents === false, 'loadCrossCheckDb json-dir mode metadata');
      ok(jDb.weaponsById.get(65793)?.rarity === 1 && jDb.armorsById.get(1310721)?.rarity === 2 && jDb.decosById.get(2638)?.rarity === 4, 'loadCrossCheckDb json-dir merges items.json rarity');
      ok((await loadCrossCheckDb('none')) === null, 'loadCrossCheckDb("none") returns null');

      const mkRows = () => [
        { a: 'w00', b: fmtFloat(-0.00001, 4), c: 'Petrified Blade 1' },
        { a: 'w01', b: fmtFloat(1.25, 4), c: 'Redhelm Soul' },
      ];
      const run1 = formatTsvStrict(['a', 'b', 'c'], mkRows());
      const run2 = formatTsvStrict(['a', 'b', 'c'], mkRows());
      const p1 = path.join(tmpBase, 'det1.tsv');
      const p2 = path.join(tmpBase, 'det2.tsv');
      fs.writeFileSync(p1, run1, 'utf8');
      fs.writeFileSync(p2, run2, 'utf8');
      ok(sha256Hex(fs.readFileSync(p1)) === sha256Hex(fs.readFileSync(p2)), 'deterministic 2-run SHA-256 parity');
    } finally {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  }

  return { ok: true, checksPassed: checks };
}

// ---- 7. CLI Entry Point ------------------------------------------------------------------------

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
    else if (a === '--out' || a === '--out-dir') { opts.outDir = nextVal(a, i); i++; }
    else if (a === '--db') { opts.dbPath = nextVal(a, i); i++; }
    else if (a === '--exe' || a === '--flat') { opts.exePath = nextVal(a, i); i++; }
    else throw new Error(`Unknown argument: ${a}`);
  }
  return opts;
}

const USAGE_TEXT =
  'Usage: node MHGU/tools/mhgu/build-equipment-skills-quests-kb.mjs [--selftest] [--run] ' +
  '[--romfs <dir>] [--out <dir>] [--db <sqlite_or_json>] [--exe <flat.bin>]\n' +
  '  Env: MHGU_ROMFS, MHGU_KB_OUT (or MHGU_KB_OUT_DIR), MHGU_DB (optional), MHGU_FLAT / MHGU_EXE (optional)';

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
    const st = await runSelftest();
    console.log(`SELFTEST PASS (${st.checksPassed} checks)`);
  }
  if (opts.run) {
    const romfsResolved = resolveRomfsRoot(opts.romfsDir);
    const outResolved = opts.outDir || process.env.MHGU_KB_OUT || process.env.MHGU_KB_OUT_DIR || null;
    if (!romfsResolved || !outResolved) {
      console.error(`ERROR: --run requires --romfs (or MHGU_ROMFS) and --out (or MHGU_KB_OUT).\n${USAGE_TEXT}`);
      process.exit(2);
    }
    const res = await runExtraction({
      romfsDir: romfsResolved,
      outDir: outResolved,
      dbPath: opts.dbPath,
      exePath: opts.exePath,
    });
    console.log(`WEAPONS: rows=${res.weapons.rows} lines=${res.weapons.lines} bytes=${res.weapons.bytes} sha256=${res.weapons.sha256} path=${res.weapons.path}`);
    console.log(`WEAPONS_STATS: ${JSON.stringify(res.weapons.stats)}`);
    console.log(`ARMORS_SKILLS_DECOS: rows=${res.armorsSkillsDecos.rows} lines=${res.armorsSkillsDecos.lines} bytes=${res.armorsSkillsDecos.bytes} sha256=${res.armorsSkillsDecos.sha256} path=${res.armorsSkillsDecos.path}`);
    console.log(`ARMORS_SKILLS_DECOS_STATS: ${JSON.stringify(res.armorsSkillsDecos.stats)}`);
    console.log(`QUESTS: rows=${res.quests.rows} lines=${res.quests.lines} bytes=${res.quests.bytes} sha256=${res.quests.sha256} path=${res.quests.path}`);
    console.log(`QUESTS_STATS: ${JSON.stringify(res.quests.stats)}`);
  }
}
