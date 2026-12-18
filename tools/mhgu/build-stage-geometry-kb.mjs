#!/usr/bin/env node
/**
 * build-stage-geometry-kb.mjs
 *
 * Clean-room MHGU stage geometry, collision (SBC\xff), scene-layout (SDL\0),
 * stage-info (SIS\0), and ecological XFS knowledge-base builder (MIT License,
 * zero embedded retail assets).
 *
 * Reads directly from the user's local MHGU 1.4.0 ROMFS stage archives:
 *   - `<romfs>/nativeNX/arc/stage/**\/*.arc`     (32 stage dirs m00d..m27d & m01n..m04n, map_com/m00.arc, quest/shell/*.arc)
 *   - `<romfs>/nativeNX/loc/arc/stage/**\/*.arc` (map_com/m01.arc..m27.arc: area SBC/SIS/RPP/WAY/IPL/IPS/XFS)
 *
 * Reuses canonical clean-room parsers without duplication:
 *   - `./arc.mjs`     (`readArc`, `inflateEntry`, `packArc`)
 *   - `./ctc-sbc.mjs` (`parseSbc`, `serializeSbc`, `resolveSbcGroupSlices`, `buildSbcFromGroups`)
 *   - `./sdl.mjs`     (`parseSdl`, `sizeIdentity`, `classHash`, `classNamesFromImage`)
 *   - `./lib/xfs.mjs` (`parseXfs`)
 *
 * Outputs two deterministic UTF-8 (LF, no BOM) TSV tables under `--out`:
 *   1. `gu-stage-sbc-geometry-all.tsv` — All SBC\xff collision files across all hunting maps/areas:
 *      group/face/vertex/adj/link counts, world AABB (cm), height drop (cm), 3D surface area (m^2),
 *      orthogonal normal-partition counts (walkable ny>=0.5 / wall |ny|<0.5 / ceiling ny<=-0.5),
 *      ARM32-verified link.dword[2] flags (climb_bit8 from 0x2e81cc, stepup_bit16 from 0x2e81f4..0x2e81f8,
 *      plus retail 0x408 combo reference), top surface dw2 flags, and byte-exact roundtrip verification.
 *   2. `gu-stage-sdl-layout-all.tsv`   — All stage ARCs with asset-type distribution
 *      (MOD/MRL/TEX/LMT/XFS/SBC/EFL/SDL/SIS/RPP/WAY/IPL/IPS/Audio), decoded SDL lighting/fog/object
 *      envelopes & SBC links, joined SIS\0 camp/spawn/facility/transition-gate envelopes, XFS patrol
 *      routing counts, and MHRS showdown slot cross-references.
 *
 * Usage:
 *   node MHGU/tools/mhgu/build-stage-geometry-kb.mjs --selftest
 *   node MHGU/tools/mhgu/build-stage-geometry-kb.mjs --run [--stage-dir <dir>] [--loc-stage-dir <dir>] [--out <dir>] [--jobs <n>] [--exe <flat.bin>] [--locations-json <file>] [--report-stats]
 *   node MHGU/tools/mhgu/build-stage-geometry-kb.mjs --selftest --run [run options...]
 *
 * SPDX-License-Identifier: MIT
 */

import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { readArc, inflateEntry, packArc } from './arc.mjs';
import {
  TYPE_SBC,
  parseSbc,
  serializeSbc,
  resolveSbcGroupSlices,
  buildSbcFromGroups,
} from './ctc-sbc.mjs';
import {
  TYPE_HASH as TYPE_SDL,
  MAGIC as SDL_MAGIC,
  VERSION as SDL_VERSION,
  MARKER as SDL_MARKER,
  HEADER_SIZE as SDL_HEADER_SIZE,
  RECORD_SIZE as SDL_RECORD_SIZE,
  parseSdl,
  sizeIdentity,
  classHash,
  classNamesFromImage,
} from './sdl.mjs';
import { parseXfs } from './lib/xfs.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MHGU_REPO_ROOT = path.resolve(__dirname, '..', '..');
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');

export function resolveRomfsRoot(envRomfs = process.env.MHGU_ROMFS, repoRoot = REPO_ROOT) {
  void repoRoot;
  if (envRomfs) {
    const trimmed = String(envRomfs).replace(/[\\/]+$/, '');
    if (path.basename(trimmed).toLowerCase() === 'nativenx') {
      return trimmed;
    }
    const nested = path.join(trimmed, 'nativeNX');
    if (fs.existsSync(nested)) return nested;
    const nestedRomfs = path.join(trimmed, 'romfs', 'nativeNX');
    if (fs.existsSync(nestedRomfs)) return nestedRomfs;
    if (fs.existsSync(path.join(trimmed, 'arc', 'stage'))) return trimmed;
    return nested;
  }
  return null;
}

const DEFAULT_ROMFS_ROOT = resolveRomfsRoot();
const DEFAULT_STAGE_DIR = process.env.MHGU_STAGE_DIR || (DEFAULT_ROMFS_ROOT ? path.join(DEFAULT_ROMFS_ROOT, 'arc', 'stage') : null);
const DEFAULT_LOC_STAGE_DIR = process.env.MHGU_LOC_STAGE_DIR || (DEFAULT_ROMFS_ROOT ? path.join(DEFAULT_ROMFS_ROOT, 'loc', 'arc', 'stage') : null);
const DEFAULT_OUT_DIR = process.env.MHGU_KB_OUT || process.env.MHGU_KB_OUT_DIR || null;
const DEFAULT_LOCATIONS_JSON = path.join(MHGU_REPO_ROOT, 'docs', 'data', 'json', 'locations.json');

// Canonical MT Framework resource type hashes
export const TYPE_TEX = 0x241f5deb;
export const TYPE_MRL = 0x2749c8a8;
export const TYPE_MOD = 0x58a15856;
export const TYPE_LMT = 0x76820d81;
export const TYPE_EFL = 0x6d5ae854;
export const TYPE_SIS = 0x065375d5;
export const TYPE_RPP = 0x450a16e3;
export const TYPE_WAY = 0x5f36b659;
export const TYPE_IPL = 0x25fd693f;
export const TYPE_IPS = 0x52776ab1;
export const TYPE_XFS_PATROL = 0x0947f3c8;
export const TYPE_XFS_SELECT = 0x15e98d21;
export const TYPE_XFS_RELATION = 0x1e329efc;
export const TYPE_XFS_SHELL = 0x4aa69872;
export const TYPE_XFS_SHELL_EF = 0x1eb12c38;
export const TYPE_XFS_STAGE_CAM = 0x6b41a2f9;

const AUDIO_TYPE_HASHES = new Set([
  0x79c47b59, // rSoundSourceADPCM
  0x15d782fb, // SBKR
  0x1bcc4966, // SRQR
  0x2543b93e, // SES
  0x167dbbff, // STQR
]);

// SBC link dword[2] surface-behavior masks verified directly against MHGU 1.4.0 main.140.flat.bin:
//   - 0x002e81c8..0x002e81cc: ldr r0, [r7, #-0x20]; tst r0, #0x8      -> (dw2 & 0x00000008) !== 0
//   - 0x002e81f4..0x002e81f8: and r0, r0, #0x30000; cmp r0, #0x10000  -> (dw2 & 0x00030000) === 0x00010000
// Retail climbable wall links frequently combine bit 3 (0x8) with bit 10 (0x400) -> 0x408; bit 10 is NOT
// tested at 0x002e81cc and its independent ARM32 consumer remains [U] (tracked separately as climb_408_*).
export const SBC_FLAG_CLIMB_BIT = 0x00000008;
export const SBC_FLAG_CLIMB_408_COMBO = 0x00000408;
export const SBC_MASK_STEP_UP = 0x00030000;
export const SBC_VALUE_STEP_UP = 0x00010000;

export function isSbcClimbFlag(dw2) {
  return ((dw2 >>> 0) & SBC_FLAG_CLIMB_BIT) !== 0;
}

export function isSbcClimb408Combo(dw2) {
  return ((dw2 >>> 0) & SBC_FLAG_CLIMB_408_COMBO) === SBC_FLAG_CLIMB_408_COMBO;
}

export function isSbcStepUpFlag(dw2) {
  return ((dw2 >>> 0) & SBC_MASK_STEP_UP) === SBC_VALUE_STEP_UP;
}

// Workspace MHRS Stage v3/v4/v5 independent content-mod slot mapping (GU map_id -> Rise custom slot)
export const MHRS_STAGE_SLOT_MAP = Object.freeze({
  m04: 'm70', // Misty Peaks
  m11: 'm69', // Ancestral Steppe
  m16: 'm68', // Sanctuary
  m17: 'm64', // Forlorn Arena (GU)
  m18: 'm62', // Sacred Pinnacle
  m19: 'm60', // Ingle Isle
  m20: 'm63', // Polar Field
  m21: 'm67', // Wyvern's End
  m24: 'm65', // Ruined Pinnacle
  m25: 'm66', // Castle Schrade
});

// Standard MT Framework stage SDL runtime class names (hashed via sdl.mjs:classHash)
const KNOWN_SDL_CLASS_NAMES = [
  'uModel',
  'uInfiniteLight',
  'uMhFilter',
  'uStageSet',
  'uFestaInfiniteLight',
  'uMhBillboard',
  'uHemiSphereLight',
  'uFestaHemiSphereLight',
  'uStageDataSet',
  'uBloomFilter',
  'uColorFog',
  'uStableShadow',
  'uAmbientLight',
  'uColorCorrectFilter',
  'uGodRaysFilter',
  'uKowareModel',
  'sSoundControl',
  'uKowareObj',
  'uSpotLight',
  'uMaterialControl',
  'uGrass2',
  'uGrassWindDirection',
  'uBaseModel',
  'uPointLight',
  'uScrollCollisionSbc',
  'uImagePlaneFilterRange',
  'uHazeFilter',
  'uUniformShadow',
  'uImagePlaneFilter',
  'uFestActorModel',
];

const KANA_RE = /[\u3040-\u309F\u30A0-\u30FF\u31F0-\u31FF\uFF65-\uFF9F]/;

// ---------------------------------------------------------------------------
// Generic Formatting & Deterministic Helpers
// ---------------------------------------------------------------------------

function cmpAscii(a, b) {
  const sa = String(a);
  const sb = String(b);
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export function fmtNum(value, digits = 2) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`fmtNum: non-finite numeric value ${value}`);
  }
  const factor = 10 ** digits;
  const rounded = Math.round((value + Number.EPSILON) * factor) / factor;
  const clean = Object.is(rounded, -0) || Math.abs(rounded) < (0.5 / factor) ? 0 : rounded;
  const s = clean.toFixed(digits);
  return s === '-' + (0).toFixed(digits) ? (0).toFixed(digits) : s;
}

export function tsvSanitize(value, fieldName = 'field') {
  const s = String(value ?? '').replace(/[\t\r\n]+/g, ' ');
  if (KANA_RE.test(s)) {
    throw new Error(`tsvSanitize: prohibited Japanese kana detected in ${fieldName}`);
  }
  return s;
}

export function formatTsv(headers, rows) {
  const out = [headers.map((h) => tsvSanitize(h, 'header')).join('\t')];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    out.push(headers.map((h) => tsvSanitize(row[h], `${h}[${i}]`)).join('\t'));
  }
  return out.join('\n') + '\n';
}

export function buildKnownSdlClassMap(exePath = null) {
  const map = new Map();
  for (const name of KNOWN_SDL_CLASS_NAMES) {
    map.set(classHash(name), name);
  }
  if (exePath) {
    if (!fs.existsSync(exePath)) {
      throw new Error(`Missing --exe image: ${exePath}`);
    }
    const fromImg = classNamesFromImage(fs.readFileSync(exePath));
    for (const [h, name] of fromImg.entries()) {
      if (!map.has(h)) map.set(h, name);
    }
  }
  return map;
}

export function loadMapNames(locationsJsonPath = null, strict = false) {
  const names = new Map([['m00', 'Test Stage']]);
  if (!locationsJsonPath) return names;
  if (!fs.existsSync(locationsJsonPath)) {
    if (strict) throw new Error(`Missing --locations-json file: ${locationsJsonPath}`);
    return names;
  }
  const raw = JSON.parse(fs.readFileSync(locationsJsonPath, 'utf8'));
  if (!Array.isArray(raw)) {
    throw new Error(`Invalid locations JSON (expected array): ${locationsJsonPath}`);
  }
  for (const row of raw) {
    const id = Number(row?._id);
    if (!Number.isInteger(id) || id < 1 || id > 99) continue;
    const key = `m${String(id).padStart(2, '0')}`;
    const en = String(row?.name ?? '').trim();
    if (en && !KANA_RE.test(en)) names.set(key, en);
  }
  return names;
}

function walkArcFiles(rootDir) {
  const out = [];
  const stack = [rootDir];
  while (stack.length > 0) {
    const cur = stack.pop();
    const entries = fs.readdirSync(cur, { withFileTypes: true }).sort((a, b) => cmpAscii(a.name, b.name));
    for (const e of entries) {
      const full = path.join(cur, e.name);
      if (e.isDirectory()) stack.push(full);
      else if (e.isFile() && /\.arc$/i.test(e.name)) out.push(full);
    }
  }
  out.sort(cmpAscii);
  return out;
}

// ---------------------------------------------------------------------------
// 1. Strict Fail-Closed SIS\0 v6 (0x065375d5) Parser & Serializer
// ---------------------------------------------------------------------------

/**
 * Parse MHGU `SIS\0` v6 (`rStageInfoSet`, typeHash 0x065375d5) strictly to EOF.
 * Coordinates are kept in native MHGU centimetres (cm).
 *
 * Layout (little-endian):
 *   +0x00 char[4] "SIS\0"
 *   +0x04 u32     version (6)
 *   +0x08 f32[3]  spawn (x, y, z) cm
 *   +0x14 u32     spawnFlags
 *   +0x18 u32     facilityCount, followed by facilityCount * 28 B:
 *                   [u32 unk0, f32 x, f32 y, f32 z, u32 flags (type=flags&0xffff, yawRaw=flags>>>16), f32 hw, f32 hd]
 *   next  u32     gateCount, followed by gateCount * 28 B:
 *                   [u32 unk0, f32 x, f32 y, f32 z, u32 flags (destArea=(flags>>>8)&0xff), f32 w, f32 d]
 *   next  u32     returnCount, followed by returnCount * 20 B:
 *                   [u32 unk0, f32 x, f32 y, f32 z, u32 flags]
 *   next  u32     sphereCount, followed by sphereCount * 24 B:
 *                   [u32 unk0, f32 x, f32 y, f32 z, f32 radius, u32 flags]
 */
export function parseSisInfo(input, label = '<sis>') {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (buf.length < 28) {
    throw new Error(`${label}: buffer too small (${buf.length} B) for SIS header`);
  }
  const magic = buf.toString('latin1', 0, 4);
  if (magic !== 'SIS\0') {
    throw new Error(`${label}: bad SIS magic ${JSON.stringify(magic)} (expected "SIS\\0")`);
  }
  const version = buf.readUInt32LE(4);
  if (version !== 6) {
    throw new Error(`${label}: unsupported SIS version ${version} (expected 6)`);
  }
  const readF32 = (off, what) => {
    const v = buf.readFloatLE(off);
    if (!Number.isFinite(v)) throw new Error(`${label}: non-finite f32 at 0x${off.toString(16)} (${what})`);
    return v;
  };
  const spawn = [readF32(8, 'spawn.x'), readF32(12, 'spawn.y'), readF32(16, 'spawn.z')];
  const spawnFlags = buf.readUInt32LE(20);
  let off = 24;

  const need = (bytes, what) => {
    if (!Number.isSafeInteger(bytes) || bytes < 0 || off + bytes > buf.length) {
      throw new Error(`${label}: SIS ${what} out of bounds at 0x${off.toString(16)} (need ${bytes} B, have ${buf.length - off} B)`);
    }
  };

  need(4, 'facilityCount');
  const facCount = buf.readUInt32LE(off);
  off += 4;
  need(facCount * 28, `facilities[${facCount}]`);
  const facilities = [];
  for (let i = 0; i < facCount; i++, off += 28) {
    const unk0 = buf.readUInt32LE(off);
    const pos = [readF32(off + 4, 'fac.x'), readF32(off + 8, 'fac.y'), readF32(off + 12, 'fac.z')];
    const flags = buf.readUInt32LE(off + 16);
    const hw = readF32(off + 20, 'fac.hw');
    const hd = readF32(off + 24, 'fac.hd');
    facilities.push({ unk0, pos, flags, type: flags & 0xffff, yawRaw: flags >>> 16, hw, hd });
  }

  need(4, 'gateCount');
  const gateCount = buf.readUInt32LE(off);
  off += 4;
  need(gateCount * 28, `gates[${gateCount}]`);
  const gates = [];
  for (let i = 0; i < gateCount; i++, off += 28) {
    const unk0 = buf.readUInt32LE(off);
    const pos = [readF32(off + 4, 'gate.x'), readF32(off + 8, 'gate.y'), readF32(off + 12, 'gate.z')];
    const flags = buf.readUInt32LE(off + 16);
    const destArea = (flags >>> 8) & 0xff;
    const width = readF32(off + 20, 'gate.w');
    const depth = readF32(off + 24, 'gate.d');
    gates.push({ unk0, pos, flags, destArea, width, depth });
  }

  need(4, 'returnCount');
  const retCount = buf.readUInt32LE(off);
  off += 4;
  need(retCount * 20, `returnPoints[${retCount}]`);
  const returnPoints = [];
  for (let i = 0; i < retCount; i++, off += 20) {
    const unk0 = buf.readUInt32LE(off);
    const pos = [readF32(off + 4, 'ret.x'), readF32(off + 8, 'ret.y'), readF32(off + 12, 'ret.z')];
    const flags = buf.readUInt32LE(off + 16);
    returnPoints.push({ unk0, pos, flags });
  }

  need(4, 'sphereCount');
  const sphCount = buf.readUInt32LE(off);
  off += 4;
  need(sphCount * 24, `spheres[${sphCount}]`);
  const spheres = [];
  for (let i = 0; i < sphCount; i++, off += 24) {
    const unk0 = buf.readUInt32LE(off);
    const pos = [readF32(off + 4, 'sph.x'), readF32(off + 8, 'sph.y'), readF32(off + 12, 'sph.z')];
    const radius = readF32(off + 16, 'sph.r');
    const flags = buf.readUInt32LE(off + 20);
    spheres.push({ unk0, pos, radius, flags });
  }

  if (off !== buf.length) {
    throw new Error(`${label}: SIS trailing bytes (${buf.length - off} B after 0x${off.toString(16)})`);
  }

  return {
    version,
    spawn,
    spawnFlags,
    facilities,
    gates,
    returnPoints,
    spheres,
    bytes: buf.length,
  };
}

export function serializeSisInfo(doc) {
  const facilities = doc.facilities ?? [];
  const gates = doc.gates ?? [];
  const returnPoints = doc.returnPoints ?? [];
  const spheres = doc.spheres ?? [];
  const total = 24 + 4 + facilities.length * 28 + 4 + gates.length * 28 + 4 + returnPoints.length * 20 + 4 + spheres.length * 24;
  const out = Buffer.alloc(total, 0);
  out.write('SIS\0', 0, 'latin1');
  out.writeUInt32LE((doc.version ?? 6) >>> 0, 4);
  const sp = doc.spawn ?? [0, 0, 0];
  out.writeFloatLE(sp[0] ?? 0, 8);
  out.writeFloatLE(sp[1] ?? 0, 12);
  out.writeFloatLE(sp[2] ?? 0, 16);
  out.writeUInt32LE((doc.spawnFlags ?? 0) >>> 0, 20);
  let off = 24;

  out.writeUInt32LE(facilities.length >>> 0, off);
  off += 4;
  for (const f of facilities) {
    out.writeUInt32LE((f.unk0 ?? 0) >>> 0, off);
    out.writeFloatLE(f.pos[0] ?? 0, off + 4);
    out.writeFloatLE(f.pos[1] ?? 0, off + 8);
    out.writeFloatLE(f.pos[2] ?? 0, off + 12);
    out.writeUInt32LE((f.flags ?? ((f.type ?? 0) & 0xffff)) >>> 0, off + 16);
    out.writeFloatLE(f.hw ?? 0, off + 20);
    out.writeFloatLE(f.hd ?? 0, off + 24);
    off += 28;
  }

  out.writeUInt32LE(gates.length >>> 0, off);
  off += 4;
  for (const g of gates) {
    out.writeUInt32LE((g.unk0 ?? 0) >>> 0, off);
    out.writeFloatLE(g.pos[0] ?? 0, off + 4);
    out.writeFloatLE(g.pos[1] ?? 0, off + 8);
    out.writeFloatLE(g.pos[2] ?? 0, off + 12);
    out.writeUInt32LE((g.flags ?? (((g.destArea ?? 0) & 0xff) << 8)) >>> 0, off + 16);
    out.writeFloatLE(g.width ?? 0, off + 20);
    out.writeFloatLE(g.depth ?? 0, off + 24);
    off += 28;
  }

  out.writeUInt32LE(returnPoints.length >>> 0, off);
  off += 4;
  for (const r of returnPoints) {
    out.writeUInt32LE((r.unk0 ?? 0) >>> 0, off);
    out.writeFloatLE(r.pos[0] ?? 0, off + 4);
    out.writeFloatLE(r.pos[1] ?? 0, off + 8);
    out.writeFloatLE(r.pos[2] ?? 0, off + 12);
    out.writeUInt32LE((r.flags ?? 0) >>> 0, off + 16);
    off += 20;
  }

  out.writeUInt32LE(spheres.length >>> 0, off);
  off += 4;
  for (const s of spheres) {
    out.writeUInt32LE((s.unk0 ?? 0) >>> 0, off);
    out.writeFloatLE(s.pos[0] ?? 0, off + 4);
    out.writeFloatLE(s.pos[1] ?? 0, off + 8);
    out.writeFloatLE(s.pos[2] ?? 0, off + 12);
    out.writeFloatLE(s.radius ?? 0, off + 16);
    out.writeUInt32LE((s.flags ?? 0) >>> 0, off + 20);
    off += 24;
  }

  return out;
}

// ---------------------------------------------------------------------------
// 2. SBC\xff Geometric & Surface-Attribute Analyzer (reusing ctc-sbc.mjs)
// ---------------------------------------------------------------------------

export function classifySbcEntryPath(entryName) {
  const norm = entryName.replace(/\\/g, '/');
  const base = path.basename(norm).toLowerCase();
  const mArea = /^(m\d{2})(a\d{2})([dn])-(.+)$/i.exec(base);
  if (mArea) {
    const mapId = mArea[1].toLowerCase();
    const areaId = mArea[2].toLowerCase();
    const tod = mArea[3].toLowerCase();
    const suf = mArea[4].toLowerCase();
    let role = 'other';
    if (suf === 'a-g00') role = 'ground_a_g00';
    else if (suf === 'a-w00') role = 'wall_a_w00';
    else if (suf === 'a-g00-shell') role = 'shell_ground';
    else if (suf === 'a-w00-shell') role = 'shell_wall';
    else if (suf === 'a-cam') role = 'camera_a_cam';
    else if (suf.includes('shell')) role = 'dynamic_shell';
    else if (suf.includes('-w')) role = 'dynamic_wall';
    else if (suf.includes('-g')) role = 'dynamic_ground';
    return { mapId, areaId, tod, role };
  }
  const mStage = /^(m\d{2})([dn])-(.+)$/i.exec(base);
  if (mStage) {
    const mapId = mStage[1].toLowerCase();
    const tod = mStage[2].toLowerCase();
    const suf = mStage[3].toLowerCase();
    const role = suf.includes('shell') ? 'dynamic_shell' : suf.includes('-w') ? 'dynamic_wall' : suf.includes('-g') ? 'dynamic_ground' : 'other';
    return { mapId, areaId: 'etc', tod, role };
  }
  const mPath = /\b(m\d{2})([dn])?\b/i.exec(norm);
  return {
    mapId: mPath ? mPath[1].toLowerCase() : 'other',
    areaId: 'other',
    tod: mPath && mPath[2] ? mPath[2].toLowerCase() : 'common',
    role: 'other',
  };
}

/**
 * Analyze a single MHGU `SBC\xff` buffer via canonical `ctc-sbc.mjs` (`parseSbc`,
 * `serializeSbc`, `resolveSbcGroupSlices`). Throws fail-closed on parse error,
 * trailing dirty bytes, non-finite bbox/vertex/normal values, or out-of-bounds
 * face surface-attribute index (`pad12 >= linkCount`).
 *
 * Normal-based surface partitioning (`walkable_faces`: ny >= 0.5, `wall_faces`: |ny| < 0.5,
 * `ceiling_faces`: ny <= -0.5) is computed strictly orthogonally from `link.dword[2]` flags
 * so that `walkable_faces + wall_faces + ceiling_faces === face_count` always holds.
 */
export function analyzeSbcBuffer(rawBuf, label = '<sbc>') {
  const buf = Buffer.isBuffer(rawBuf) ? rawBuf : Buffer.from(rawBuf);
  const sbc = parseSbc(buf, label);
  if (sbc.trailingHex && sbc.trailingHex.length > 0) {
    throw new Error(`${label}: SBC trailing bytes detected (${sbc.trailingHex.length / 2} B)`);
  }
  for (let axis = 0; axis < 3; axis++) {
    if (!Number.isFinite(sbc.bboxMin?.[axis]) || !Number.isFinite(sbc.bboxMax?.[axis])) {
      throw new Error(`${label}: non-finite SBC header bbox at axis ${axis}`);
    }
  }
  const rtBuf = serializeSbc(sbc);
  const roundtripOk = rtBuf.equals(buf) ? 1 : 0;

  const slices = resolveSbcGroupSlices(sbc, label);
  const slicesOk = slices.length === sbc.groupCount ? 1 : 0;

  const linkDw2 = new Uint32Array(sbc.links.length);
  for (let i = 0; i < sbc.links.length; i++) {
    const lb = Buffer.from(sbc.links[i], 'hex');
    if (lb.length !== 32) {
      throw new Error(`${label}: link[${i}] length ${lb.length} != 32 B`);
    }
    linkDw2[i] = lb.readUInt32LE(8) >>> 0;
  }

  let totalAreaCm2 = 0;
  let walkableAreaCm2 = 0;
  let walkableFaces = 0;
  let wallFaces = 0;
  let ceilingFaces = 0;
  let climbBit8Faces = 0;
  let climb408Faces = 0;
  let stepupBit16Faces = 0;
  const dw2FaceCounts = new Map();

  let vMinX = Infinity, vMinY = Infinity, vMinZ = Infinity;
  let vMaxX = -Infinity, vMaxY = -Infinity, vMaxZ = -Infinity;

  for (const sl of slices) {
    const vb = sl.vertexBase;
    for (let fi = sl.faceStart; fi < sl.faceStart + sl.faceCount; fi++) {
      const f = sbc.faces[fi];
      if (f.pad12 >= linkDw2.length) {
        throw new Error(`${label}: face[${fi}] pad12=${f.pad12} out of links range (${linkDw2.length})`);
      }
      const dw2 = linkDw2[f.pad12];
      dw2FaceCounts.set(dw2, (dw2FaceCounts.get(dw2) || 0) + 1);

      if (isSbcClimbFlag(dw2)) climbBit8Faces++;
      if (isSbcClimb408Combo(dw2)) climb408Faces++;
      if (isSbcStepUpFlag(dw2)) stepupBit16Faces++;

      const p0 = sbc.vertices[vb + f.v0];
      const p1 = sbc.vertices[vb + f.v1];
      const p2 = sbc.vertices[vb + f.v2];
      if (!p0 || !p1 || !p2) {
        throw new Error(`${label}: face[${fi}] vertex index out of bounds (vBase=${vb})`);
      }
      for (const p of [p0, p1, p2]) {
        if (!Number.isFinite(p[0]) || !Number.isFinite(p[1]) || !Number.isFinite(p[2])) {
          throw new Error(`${label}: face[${fi}] non-finite vertex coordinate`);
        }
        if (p[0] < vMinX) vMinX = p[0];
        if (p[1] < vMinY) vMinY = p[1];
        if (p[2] < vMinZ) vMinZ = p[2];
        if (p[0] > vMaxX) vMaxX = p[0];
        if (p[1] > vMaxY) vMaxY = p[1];
        if (p[2] > vMaxZ) vMaxZ = p[2];
      }

      const ux = p1[0] - p0[0], uy = p1[1] - p0[1], uz = p1[2] - p0[2];
      const vx = p2[0] - p0[0], vy = p2[1] - p0[1], vz = p2[2] - p0[2];
      const cx = uy * vz - uz * vy;
      const cy = uz * vx - ux * vz;
      const cz = ux * vy - uy * vx;
      const areaCm2 = 0.5 * Math.hypot(cx, cy, cz);
      if (!Number.isFinite(areaCm2)) {
        throw new Error(`${label}: face[${fi}] non-finite triangle area`);
      }
      totalAreaCm2 += areaCm2;

      if (
        !Array.isArray(f.normal) ||
        !Number.isFinite(f.normal[0]) ||
        !Number.isFinite(f.normal[1]) ||
        !Number.isFinite(f.normal[2])
      ) {
        throw new Error(`${label}: face[${fi}] non-finite face normal`);
      }
      const ny = f.normal[1];
      if (ny >= 0.5) {
        walkableFaces++;
        walkableAreaCm2 += areaCm2;
      } else if (ny <= -0.5) {
        ceilingFaces++;
      } else {
        wallFaces++;
      }
    }
  }

  if (walkableFaces + wallFaces + ceilingFaces !== sbc.faceCount) {
    throw new Error(
      `${label}: normal-partition conservation mismatch (${walkableFaces}+${wallFaces}+${ceilingFaces} != ${sbc.faceCount})`,
    );
  }

  const minX = sbc.bboxMin[0];
  const minY = sbc.bboxMin[1];
  const minZ = sbc.bboxMin[2];
  const maxX = sbc.bboxMax[0];
  const maxY = sbc.bboxMax[1];
  const maxZ = sbc.bboxMax[2];

  let vertBboxDeltaCm = 0;
  if (sbc.faceCount > 0 && Number.isFinite(vMinX)) {
    vertBboxDeltaCm = Math.max(
      Math.abs(vMinX - minX),
      Math.abs(vMinY - minY),
      Math.abs(vMinZ - minZ),
      Math.abs(vMaxX - maxX),
      Math.abs(vMaxY - maxY),
      Math.abs(vMaxZ - maxZ),
    );
  }

  const fc = sbc.faceCount;
  const pct = (n) => (fc > 0 ? (n / fc) * 100 : 0);
  const topDw2 = [...dw2FaceCounts.entries()]
    .sort((a, b) => (b[1] - a[1]) || (a[0] - b[0]))
    .slice(0, 6)
    .map(([dw, cnt]) => `0x${(dw >>> 0).toString(16).padStart(8, '0')}:${cnt}`)
    .join(';') || '-';

  return {
    sbcBytes: buf.length,
    sbcVersion: '0x' + (sbc.version >>> 0).toString(16).padStart(8, '0'),
    groupCount: sbc.groupCount,
    faceCount: fc,
    vertexCount: sbc.vertexCount,
    adjCount: sbc.adjCount,
    linkCount: sbc.linkCount,
    minX,
    minY,
    minZ,
    maxX,
    maxY,
    maxZ,
    spanX: maxX - minX,
    spanZ: maxZ - minZ,
    heightDrop: maxY - minY,
    vertBboxDeltaCm,
    totalAreaM2: totalAreaCm2 / 10000,
    walkableFaces,
    walkablePct: pct(walkableFaces),
    walkableAreaM2: walkableAreaCm2 / 10000,
    wallFaces,
    wallPct: pct(wallFaces),
    ceilingFaces,
    climbBit8Faces,
    climbBit8Pct: pct(climbBit8Faces),
    climb408Faces,
    climb408Pct: pct(climb408Faces),
    stepupBit16Faces,
    stepupBit16Pct: pct(stepupBit16Faces),
    topDw2,
    roundtripOk,
    slicesOk,
    sha256_16: sha256Hex(buf).slice(0, 16),
  };
}

// ---------------------------------------------------------------------------
// 3. SDL\0 Scene Layout & Atmosphere Extractor (reusing sdl.mjs)
// ---------------------------------------------------------------------------

/**
 * Decode a single `SDL\0` v22 file via canonical `sdl.mjs` (`parseSdl`, `sizeIdentity`).
 * Extracts object class histogram, atmosphere fog/light parameters, object position points
 * (`mBasePos`/`mPos`), and MOD / SBC resource references.
 */
export function analyzeSdlBuffer(rawBuf, classMap, label = '<sdl>') {
  const buf = Buffer.isBuffer(rawBuf) ? rawBuf : Buffer.from(rawBuf);
  const sdl = parseSdl(buf, label);
  const id = sizeIdentity(sdl);
  if (!id.ok) {
    throw new Error(`${label}: SDL size identity violation (${JSON.stringify(id)})`);
  }

  const poolByRel = new Map();
  for (const p of sdl.pool) poolByRel.set(p.rel, p);

  const childrenByOwner = new Map();
  for (const r of sdl.records) {
    if (r.type !== 1 && r.type !== 2 && r.type !== 3) {
      let arr = childrenByOwner.get(r.owner);
      if (!arr) { arr = []; childrenByOwner.set(r.owner, arr); }
      arr.push(r);
    }
  }

  const classCounts = new Map();
  let fog = null;
  let sunDir = null;
  let ambientRgb = null;
  const objPositions = [];
  let modRefCount = 0;
  const sbcRefs = new Set();

  const readF32Safe = (off) => {
    if (off < 0 || off + 4 > sdl.buf.length) return null;
    const v = sdl.buf.readFloatLE(off);
    return Number.isFinite(v) ? v : null;
  };

  for (const r of sdl.records) {
    if (r.type !== 2 && r.type !== 3) continue;
    const h = r.nameHash >>> 0;
    const clsName = h ? (classMap.get(h) || `0x${h.toString(16).padStart(8, '0')}`) : 'unnamed_class';
    classCounts.set(clsName, (classCounts.get(clsName) || 0) + 1);

    const children = childrenByOwner.get(r.index) || [];
    if (clsName === 'uColorFog' && !fog) {
      let start = null, end = null, dens = null, rgb = null;
      for (const c of children) {
        if (!c.valOff || !c.count) continue;
        if (c.name === 'mStart' && c.type === 9) start = readF32Safe(c.valOff);
        else if (c.name === 'mEnd' && c.type === 9) end = readF32Safe(c.valOff);
        else if (c.name === 'mDensity' && c.type === 9) dens = readF32Safe(c.valOff);
        else if (c.name === 'mColor' && c.type === 8 && c.valOff + 16 <= sdl.buf.length) {
          const r0 = readF32Safe(c.valOff), g0 = readF32Safe(c.valOff + 4), b0 = readF32Safe(c.valOff + 8);
          if (r0 !== null && g0 !== null && b0 !== null) rgb = [r0, g0, b0];
        }
      }
      if (start !== null || end !== null || dens !== null || rgb !== null) {
        fog = { start, end, dens, rgb };
      }
    }

    if ((clsName === 'uFestaInfiniteLight' || clsName === 'uInfiniteLight') && !sunDir) {
      for (const c of children) {
        if (c.name === 'mDir' && c.type === 8 && c.valOff && c.count > 0 && c.valOff + 16 <= sdl.buf.length) {
          const x = readF32Safe(c.valOff), y = readF32Safe(c.valOff + 4), z = readF32Safe(c.valOff + 8);
          if (x !== null && y !== null && z !== null) {
            sunDir = [x, y, z];
            break;
          }
        }
      }
    }

    if (clsName === 'uAmbientLight' && !ambientRgb) {
      for (const c of children) {
        if (c.name === 'mColor' && c.type === 8 && c.valOff && c.count > 0 && c.valOff + 16 <= sdl.buf.length) {
          const r0 = readF32Safe(c.valOff), g0 = readF32Safe(c.valOff + 4), b0 = readF32Safe(c.valOff + 8);
          if (r0 !== null && g0 !== null && b0 !== null) {
            ambientRgb = [r0, g0, b0];
            break;
          }
        }
      }
    }

    for (const c of children) {
      if ((c.name === 'mBasePos' || c.name === 'mPos') && c.type === 8 && c.valOff && c.count > 0) {
        for (let k = 0; k < c.count; k++) {
          const at = c.valOff + k * 16;
          if (at + 16 > sdl.buf.length) break;
          const x = readF32Safe(at), y = readF32Safe(at + 4), z = readF32Safe(at + 8);
          if (x !== null && y !== null && z !== null) objPositions.push([x, y, z]);
        }
      }
      if (c.type === 13 && c.valOff && c.count > 0) {
        for (let k = 0; k < c.count; k++) {
          const at = c.valOff + k * 4;
          if (at + 4 > sdl.buf.length) break;
          const relOff = sdl.buf.readUInt32LE(at);
          const p = poolByRel.get(relOff);
          if (!p) continue;
          const rt = (p.refType || '').toLowerCase();
          if (rt === '0x58a15856') modRefCount++;
          else if (rt === '0x51fc779f') sbcRefs.add(p.text.replace(/\\/g, '/'));
        }
      }
    }
  }

  return {
    recordCount: sdl.count,
    classCounts,
    fog,
    sunDir,
    ambientRgb,
    objPositions,
    modRefCount,
    sbcRefs: [...sbcRefs].sort(cmpAscii),
  };
}

// ---------------------------------------------------------------------------
// 4. XFS Stage Ecology / Routing Helper (reusing lib/xfs.mjs)
// ---------------------------------------------------------------------------

function countXfsPatrolOrRouteNodes(xfsDoc) {
  const root = xfsDoc?.root;
  if (!root || typeof root !== 'object') return 0;
  const rfd = root.RouteFindDataResource ?? root.mData ?? root;
  const arr = rfd?.mpArray ?? rfd?.mParamList ?? rfd?.ShellInfoList;
  if (Array.isArray(arr)) return arr.length;
  return arr ? 1 : 0;
}

// ---------------------------------------------------------------------------
// 5. Coordinate Envelope Formatters
// ---------------------------------------------------------------------------

function formatPointBbox(points) {
  if (!points || points.length === 0) return '-';
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (const p of points) {
    if (p[0] < minX) minX = p[0];
    if (p[1] < minY) minY = p[1];
    if (p[2] < minZ) minZ = p[2];
    if (p[0] > maxX) maxX = p[0];
    if (p[1] > maxY) maxY = p[1];
    if (p[2] > maxZ) maxZ = p[2];
  }
  return `${fmtNum(minX, 1)},${fmtNum(minY, 1)},${fmtNum(minZ, 1)}..${fmtNum(maxX, 1)},${fmtNum(maxY, 1)},${fmtNum(maxZ, 1)}`;
}

function formatVec3(p, digits = 1) {
  return `${fmtNum(p[0], digits)},${fmtNum(p[1], digits)},${fmtNum(p[2], digits)}`;
}

function formatSisSummary(sisList) {
  if (!sisList || sisList.length === 0) {
    return {
      sisSpawnCm: '-',
      sisFacCnt: 0,
      sisCampFacCm: '-',
      sisGateCnt: 0,
      sisGateDests: '-',
      sisGateBboxCm: '-',
      sisRetCnt: 0,
      sisSphCnt: 0,
    };
  }
  // Prefer a00 for spawn if multiple SIS docs are aggregated (map_com summary)
  const primary = sisList.find((x) => x.areaId === 'a00') || sisList[0];
  const sisSpawnCm = formatVec3(primary.doc.spawn, 1);

  let facCnt = 0;
  let retCnt = 0;
  let sphCnt = 0;
  const gatePts = [];
  const gateDests = new Set();
  const facTypeCounts = new Map();
  let bedPos = null, bluePos = null, redPos = null;

  for (const item of sisList) {
    const d = item.doc;
    facCnt += d.facilities.length;
    retCnt += d.returnPoints.length;
    sphCnt += d.spheres.length;
    for (const f of d.facilities) {
      facTypeCounts.set(f.type, (facTypeCounts.get(f.type) || 0) + 1);
      if (f.type === 0 && !bedPos) bedPos = f.pos;
      else if (f.type === 1 && !bluePos) bluePos = f.pos;
      else if (f.type === 2 && !redPos) redPos = f.pos;
    }
    for (const g of d.gates) {
      gatePts.push(g.pos);
      gateDests.add(`a${String(g.destArea).padStart(2, '0')}`);
    }
  }

  const campParts = [];
  if (bedPos) campParts.push(`bed=(${formatVec3(bedPos, 1)})`);
  if (bluePos) campParts.push(`bluebox=(${formatVec3(bluePos, 1)})`);
  if (redPos) campParts.push(`redbox=(${formatVec3(redPos, 1)})`);
  if (facTypeCounts.size > 0) {
    const typeHist = [...facTypeCounts.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([t, c]) => `t${t}:${c}`)
      .join(',');
    campParts.push(`types=[${typeHist}]`);
  }

  return {
    sisSpawnCm,
    sisFacCnt: facCnt,
    sisCampFacCm: campParts.length ? campParts.join(';') : '-',
    sisGateCnt: gatePts.length,
    sisGateDests: gateDests.size ? [...gateDests].sort(cmpAscii).join(';') : '-',
    sisGateBboxCm: formatPointBbox(gatePts),
    sisRetCnt: retCnt,
    sisSphCnt: sphCnt,
  };
}

// ---------------------------------------------------------------------------
// 6. ARC Path Classifier & Chunk Worker
// ---------------------------------------------------------------------------

export function classifyArcLocation(sourceRoot, arcRel) {
  const norm = arcRel.replace(/\\/g, '/');
  const mMapCom = /^map_com\/(m\d{2})\.arc$/i.exec(norm);
  if (mMapCom) {
    return {
      mapId: mMapCom[1].toLowerCase(),
      stageDir: 'map_com',
      tod: 'map_com',
      areaId: 'map_com',
      arcKind: 'map_com_arc',
    };
  }
  const mArea = /^(m\d{2})([dn])\/(a\d{2})\.arc$/i.exec(norm);
  if (mArea) {
    return {
      mapId: mArea[1].toLowerCase(),
      stageDir: `${mArea[1].toLowerCase()}${mArea[2].toLowerCase()}`,
      tod: mArea[2].toLowerCase() === 'n' ? 'night' : 'day',
      areaId: mArea[3].toLowerCase(),
      arcKind: 'area_arc',
    };
  }
  const mCommon = /^(m\d{2})([dn])\/(m\d{2}[dn])\.arc$/i.exec(norm);
  if (mCommon) {
    return {
      mapId: mCommon[1].toLowerCase(),
      stageDir: `${mCommon[1].toLowerCase()}${mCommon[2].toLowerCase()}`,
      tod: mCommon[2].toLowerCase() === 'n' ? 'night' : 'day',
      areaId: 'common',
      arcKind: 'stage_common_arc',
    };
  }
  const mQuest = /^quest\/shell\/([^/]+)\.arc$/i.exec(norm);
  if (mQuest) {
    return {
      mapId: 'quest',
      stageDir: 'quest/shell',
      tod: 'quest_shell',
      areaId: mQuest[1].toLowerCase(),
      arcKind: 'quest_shell_arc',
    };
  }
  return {
    mapId: 'other',
    stageDir: path.dirname(norm),
    tod: sourceRoot,
    areaId: path.basename(norm, '.arc').toLowerCase(),
    arcKind: 'other_arc',
  };
}

function processArcChunk(tasks, classMapEntries, mapNameEntries) {
  const classMap = new Map(classMapEntries);
  const mapNames = new Map(mapNameEntries);

  const sbcRows = [];
  const arcLayoutDrafts = [];
  const sisRecords = []; // { mapId, areaId, doc }
  const rppByArea = [];  // { mapId, areaId, cnt }
  const wayByArea = [];  // { mapId, areaId, cnt }

  let totalEntries = 0;
  let totalSdls = 0;
  let totalSdlValid = 0;
  let totalSbc = 0;
  let totalSbcRtOk = 0;
  let totalSbcSlicesOk = 0;
  let totalSis = 0;
  let totalXfsMagic = 0;
  let totalXfsParsed = 0;
  let maxVertBboxDeltaCm = 0;

  for (const task of tasks) {
    const { sourceRoot, arcRel, absPath } = task;
    const meta = classifyArcLocation(sourceRoot, arcRel);
    const buf = fs.readFileSync(absPath);
    const arc = readArc(buf, `${sourceRoot}/${arcRel}`);
    totalEntries += arc.count;

    let modCnt = 0, mrlCnt = 0, texCnt = 0, lmtCnt = 0, xfsCnt = 0;
    let sbcCnt = 0, eflCnt = 0, sdlCnt = 0, sisCnt = 0;
    let rppCnt = 0, wayCnt = 0, iplIpsCnt = 0, audioCnt = 0;

    let sdlValidCnt = 0;
    let sdlTotalRecords = 0;
    const sdlFiles = [];
    const sdlClasses = new Map();
    let sdlFog = null;
    let sdlSunDir = null;
    let sdlAmbRgb = null;
    const sdlObjPositions = [];
    let sdlModRefCnt = 0;
    const sdlSbcRefs = new Set();

    let xfsParsedCnt = 0;
    let xfsPatrolNodes = 0;
    const ownSisList = [];

    for (const e of arc.entries) {
      const th = e.typeHash >>> 0;
      const normName = e.name.replace(/\\/g, '/');

      if (th === TYPE_MOD) modCnt++;
      else if (th === TYPE_MRL) mrlCnt++;
      else if (th === TYPE_TEX) texCnt++;
      else if (th === TYPE_LMT) lmtCnt++;
      else if (th === TYPE_EFL) eflCnt++;
      else if (th === TYPE_IPL || th === TYPE_IPS) iplIpsCnt++;
      else if (AUDIO_TYPE_HASHES.has(th)) audioCnt++;

      if (th === TYPE_RPP) {
        rppCnt++;
        const mr = /(m\d{2})(a\d{2})/i.exec(normName);
        if (mr) rppByArea.push({ mapId: mr[1].toLowerCase(), areaId: mr[2].toLowerCase(), cnt: 1 });
      }
      if (th === TYPE_WAY) {
        wayCnt++;
        const mw = /(m\d{2})(a\d{2})/i.exec(normName);
        if (mw) wayByArea.push({ mapId: mw[1].toLowerCase(), areaId: mw[2].toLowerCase(), cnt: 1 });
      }

      if (th === TYPE_SBC) {
        sbcCnt++;
        totalSbc++;
        const raw = inflateEntry(buf, e, `${sourceRoot}/${arcRel}`);
        const info = classifySbcEntryPath(normName);
        const sbcMapId = info.mapId !== 'other' ? info.mapId : meta.mapId;
        const stats = analyzeSbcBuffer(raw, `${sourceRoot}/${arcRel}::${normName}`);
        totalSbcRtOk += stats.roundtripOk;
        totalSbcSlicesOk += stats.slicesOk;
        if (stats.vertBboxDeltaCm > maxVertBboxDeltaCm) maxVertBboxDeltaCm = stats.vertBboxDeltaCm;

        sbcRows.push({
          map_id: sbcMapId,
          map_name_en: mapNames.get(sbcMapId) || '-',
          mhrs_slot: MHRS_STAGE_SLOT_MAP[sbcMapId] || '-',
          source_root: sourceRoot,
          arc_rel: arcRel,
          area_id: info.areaId,
          tod: info.tod,
          sbc_role: info.role,
          sbc_entry: normName,
          sbc_bytes: stats.sbcBytes,
          sbc_version: stats.sbcVersion,
          group_count: stats.groupCount,
          face_count: stats.faceCount,
          vertex_count: stats.vertexCount,
          adj_count: stats.adjCount,
          link_count: stats.linkCount,
          min_x_cm: fmtNum(stats.minX, 2),
          min_y_cm: fmtNum(stats.minY, 2),
          min_z_cm: fmtNum(stats.minZ, 2),
          max_x_cm: fmtNum(stats.maxX, 2),
          max_y_cm: fmtNum(stats.maxY, 2),
          max_z_cm: fmtNum(stats.maxZ, 2),
          span_x_cm: fmtNum(stats.spanX, 2),
          span_z_cm: fmtNum(stats.spanZ, 2),
          height_drop_cm: fmtNum(stats.heightDrop, 2),
          vert_bbox_delta_cm: fmtNum(stats.vertBboxDeltaCm, 2),
          total_area_m2: fmtNum(stats.totalAreaM2, 2),
          walkable_faces: stats.walkableFaces,
          walkable_pct: fmtNum(stats.walkablePct, 2),
          walkable_area_m2: fmtNum(stats.walkableAreaM2, 2),
          wall_faces: stats.wallFaces,
          wall_pct: fmtNum(stats.wallPct, 2),
          ceiling_faces: stats.ceilingFaces,
          climb_bit8_faces: stats.climbBit8Faces,
          climb_bit8_pct: fmtNum(stats.climbBit8Pct, 2),
          climb_408_faces: stats.climb408Faces,
          climb_408_pct: fmtNum(stats.climb408Pct, 2),
          stepup_bit16_faces: stats.stepupBit16Faces,
          stepup_bit16_pct: fmtNum(stats.stepupBit16Pct, 2),
          top_dw2_flags: stats.topDw2,
          roundtrip_ok: stats.roundtripOk,
          slices_ok: stats.slicesOk,
          sbc_sha256_16: stats.sha256_16,
        });
        continue;
      }

      if (th === TYPE_SDL) {
        sdlCnt++;
        totalSdls++;
        const raw = inflateEntry(buf, e, `${sourceRoot}/${arcRel}`);
        const res = analyzeSdlBuffer(raw, classMap, `${sourceRoot}/${arcRel}::${normName}`);
        sdlValidCnt++;
        totalSdlValid++;
        sdlTotalRecords += res.recordCount;
        sdlFiles.push(path.basename(normName));
        for (const [cn, cnt] of res.classCounts.entries()) {
          sdlClasses.set(cn, (sdlClasses.get(cn) || 0) + cnt);
        }
        if (!sdlFog && res.fog) sdlFog = res.fog;
        if (!sdlSunDir && res.sunDir) sdlSunDir = res.sunDir;
        if (!sdlAmbRgb && res.ambientRgb) sdlAmbRgb = res.ambientRgb;
        for (const pt of res.objPositions) sdlObjPositions.push(pt);
        sdlModRefCnt += res.modRefCount;
        for (const sr of res.sbcRefs) sdlSbcRefs.add(sr);
        continue;
      }

      if (th === TYPE_SIS) {
        sisCnt++;
        totalSis++;
        const raw = inflateEntry(buf, e, `${sourceRoot}/${arcRel}`);
        const doc = parseSisInfo(raw, `${sourceRoot}/${arcRel}::${normName}`);
        const ms = /(m\d{2})(a\d{2})/i.exec(normName);
        const sisMapId = ms ? ms[1].toLowerCase() : meta.mapId;
        const sisAreaId = ms ? ms[2].toLowerCase() : meta.areaId;
        ownSisList.push({ mapId: sisMapId, areaId: sisAreaId, doc });
        sisRecords.push({ mapId: sisMapId, areaId: sisAreaId, doc });
        continue;
      }

      if (
        th === TYPE_XFS_PATROL ||
        th === TYPE_XFS_SELECT ||
        th === TYPE_XFS_RELATION ||
        th === TYPE_XFS_SHELL ||
        th === TYPE_XFS_SHELL_EF ||
        th === TYPE_XFS_STAGE_CAM
      ) {
        const raw = inflateEntry(buf, e, `${sourceRoot}/${arcRel}`);
        if (raw.length >= 4 && raw.toString('latin1', 0, 4) === 'XFS\0') {
          xfsCnt++;
          totalXfsMagic++;
          // Stage camera XFS (0x6b41a2f9) uses prop type 0x40 outside canonical v0x10 primitive set
          if (th !== TYPE_XFS_STAGE_CAM) {
            const xfs = parseXfs(raw, `${sourceRoot}/${arcRel}::${normName}`);
            xfsParsedCnt++;
            totalXfsParsed++;
            if (th === TYPE_XFS_PATROL || th === TYPE_XFS_SELECT || th === TYPE_XFS_RELATION) {
              xfsPatrolNodes += countXfsPatrolOrRouteNodes(xfs);
            }
          }
        }
      }
    }

    const sdlClassSummary = [...sdlClasses.entries()]
      .sort((a, b) => (b[1] - a[1]) || cmpAscii(a[0], b[0]))
      .slice(0, 12)
      .map(([k, v]) => `${k}:${v}`)
      .join(';') || '-';

    let fogStr = '-';
    if (sdlFog) {
      const fp = [];
      if (sdlFog.start !== null) fp.push(`start=${fmtNum(sdlFog.start, 1)}`);
      if (sdlFog.end !== null) fp.push(`end=${fmtNum(sdlFog.end, 1)}`);
      if (sdlFog.dens !== null) fp.push(`dens=${fmtNum(sdlFog.dens, 3)}`);
      if (sdlFog.rgb !== null) fp.push(`rgb=(${fmtNum(sdlFog.rgb[0], 3)},${fmtNum(sdlFog.rgb[1], 3)},${fmtNum(sdlFog.rgb[2], 3)})`);
      fogStr = fp.join(',');
    }

    const lightParts = [];
    if (sdlSunDir) lightParts.push(`sun=(${fmtNum(sdlSunDir[0], 3)},${fmtNum(sdlSunDir[1], 3)},${fmtNum(sdlSunDir[2], 3)})`);
    if (sdlAmbRgb) lightParts.push(`amb=(${fmtNum(sdlAmbRgb[0], 3)},${fmtNum(sdlAmbRgb[1], 3)},${fmtNum(sdlAmbRgb[2], 3)})`);

    arcLayoutDrafts.push({
      map_id: meta.mapId,
      stage_dir: meta.stageDir,
      tod: meta.tod,
      area_id: meta.areaId,
      arc_kind: meta.arcKind,
      map_name_en: mapNames.get(meta.mapId) || '-',
      mhrs_slot: MHRS_STAGE_SLOT_MAP[meta.mapId] || '-',
      source_root: sourceRoot,
      arc_rel: arcRel,
      arc_bytes: buf.length,
      total_entries: arc.count,
      mod_cnt: modCnt,
      mrl_cnt: mrlCnt,
      tex_cnt: texCnt,
      lmt_cnt: lmtCnt,
      xfs_cnt: xfsCnt,
      sbc_cnt: sbcCnt,
      efl_cnt: eflCnt,
      sdl_cnt: sdlCnt,
      sis_cnt: sisCnt,
      rpp_cnt: rppCnt,
      way_cnt: wayCnt,
      ipl_ips_cnt: iplIpsCnt,
      audio_cnt: audioCnt,
      sdl_valid_cnt: sdlValidCnt,
      sdl_total_records: sdlTotalRecords,
      sdl_files: sdlFiles.length ? sdlFiles.sort(cmpAscii).join(';') : '-',
      sdl_class_summary: sdlClassSummary,
      sdl_fog_params: fogStr,
      sdl_light_params: lightParts.length ? lightParts.join(';') : '-',
      sdl_obj_pos_cnt: sdlObjPositions.length,
      sdl_obj_bbox_cm: formatPointBbox(sdlObjPositions),
      sdl_mod_ref_cnt: sdlModRefCnt,
      sdl_sbc_refs: sdlSbcRefs.size ? [...sdlSbcRefs].sort(cmpAscii).join(';') : '-',
      xfs_parsed_cnt: xfsParsedCnt,
      xfs_patrol_nodes: xfsPatrolNodes,
      _ownSisList: ownSisList,
    });
  }

  return {
    sbcRows,
    arcLayoutDrafts,
    sisRecords,
    rppByArea,
    wayByArea,
    stats: {
      totalEntries,
      totalSdls,
      totalSdlValid,
      totalSbc,
      totalSbcRtOk,
      totalSbcSlicesOk,
      totalSis,
      totalXfsMagic,
      totalXfsParsed,
      maxVertBboxDeltaCm,
    },
  };
}

if (!isMainThread && workerData && workerData.__stageKbWorker) {
  const res = processArcChunk(workerData.tasks, workerData.classMapEntries, workerData.mapNameEntries);
  parentPort.postMessage(res);
}

// ---------------------------------------------------------------------------
// 7. Main Multi-Core Extraction Runner (--run)
// ---------------------------------------------------------------------------

export const SBC_HEADERS = [
  'map_id', 'map_name_en', 'mhrs_slot', 'source_root', 'arc_rel',
  'area_id', 'tod', 'sbc_role', 'sbc_entry', 'sbc_bytes', 'sbc_version',
  'group_count', 'face_count', 'vertex_count', 'adj_count', 'link_count',
  'min_x_cm', 'min_y_cm', 'min_z_cm', 'max_x_cm', 'max_y_cm', 'max_z_cm',
  'span_x_cm', 'span_z_cm', 'height_drop_cm', 'vert_bbox_delta_cm',
  'total_area_m2', 'walkable_faces', 'walkable_pct', 'walkable_area_m2',
  'wall_faces', 'wall_pct', 'ceiling_faces',
  'climb_bit8_faces', 'climb_bit8_pct', 'climb_408_faces', 'climb_408_pct',
  'stepup_bit16_faces', 'stepup_bit16_pct',
  'top_dw2_flags', 'roundtrip_ok', 'slices_ok', 'sbc_sha256_16',
];

export const LAYOUT_HEADERS = [
  'map_id', 'stage_dir', 'tod', 'area_id', 'arc_kind',
  'map_name_en', 'mhrs_slot', 'source_root', 'arc_rel', 'arc_bytes', 'total_entries',
  'mod_cnt', 'mrl_cnt', 'tex_cnt', 'lmt_cnt', 'xfs_cnt', 'sbc_cnt', 'efl_cnt',
  'sdl_cnt', 'sis_cnt', 'rpp_cnt', 'way_cnt', 'ipl_ips_cnt', 'audio_cnt',
  'sdl_valid_cnt', 'sdl_total_records', 'sdl_files', 'sdl_class_summary',
  'sdl_fog_params', 'sdl_light_params', 'sdl_obj_pos_cnt', 'sdl_obj_bbox_cm',
  'sdl_mod_ref_cnt', 'sdl_sbc_refs',
  'sis_source', 'sis_spawn_cm', 'sis_fac_cnt', 'sis_camp_fac_cm',
  'sis_gate_cnt', 'sis_gate_dests', 'sis_gate_bbox_cm', 'sis_ret_cnt', 'sis_sph_cnt',
  'area_rpp_cnt', 'area_way_cnt', 'xfs_parsed_cnt', 'xfs_patrol_nodes',
];

export async function runExtraction({
  stageDir = DEFAULT_STAGE_DIR,
  locStageDir = DEFAULT_LOC_STAGE_DIR,
  outDir = DEFAULT_OUT_DIR,
  jobs = Math.min(Math.max(1, os.cpus().length), 8),
  exePath = null,
  locationsJson = DEFAULT_LOCATIONS_JSON,
  strictLocations = false,
  reportStats = false,
  quiet = false,
} = {}) {
  const t0 = Date.now();
  if (!stageDir) throw new Error('Missing --stage-dir (or set MHGU_ROMFS / MHGU_STAGE_DIR)');
  if (!outDir) throw new Error('Missing --out (or set MHGU_KB_OUT)');
  if (!fs.existsSync(stageDir)) throw new Error(`Missing --stage-dir: ${stageDir}`);
  if (locStageDir && !fs.existsSync(locStageDir)) {
    throw new Error(`Missing --loc-stage-dir: ${locStageDir}`);
  }
  if (!Number.isInteger(jobs) || jobs < 1) {
    throw new Error(`Invalid --jobs value: ${jobs} (must be positive integer)`);
  }
  fs.mkdirSync(outDir, { recursive: true });

  const classMap = buildKnownSdlClassMap(exePath);
  const mapNames = loadMapNames(locationsJson, strictLocations);

  const tasks = [];
  for (const absPath of walkArcFiles(stageDir)) {
    const arcRel = path.relative(stageDir, absPath).replace(/\\/g, '/');
    tasks.push({ sourceRoot: 'arc/stage', arcRel, absPath });
  }
  if (locStageDir) {
    for (const absPath of walkArcFiles(locStageDir)) {
      const arcRel = path.relative(locStageDir, absPath).replace(/\\/g, '/');
      tasks.push({ sourceRoot: 'loc/arc/stage', arcRel, absPath });
    }
  }
  if (tasks.length === 0) {
    throw new Error(`No .arc files found in ${stageDir}${locStageDir ? ` or ${locStageDir}` : ''}`);
  }
  tasks.sort((a, b) => cmpAscii(a.sourceRoot, b.sourceRoot) || cmpAscii(a.arcRel, b.arcRel));

  const classMapEntries = [...classMap.entries()];
  const mapNameEntries = [...mapNames.entries()];

  const workerCount = Math.min(jobs, tasks.length);
  let results;
  if (workerCount === 1) {
    results = [processArcChunk(tasks, classMapEntries, mapNameEntries)];
  } else {
    const chunks = [];
    const baseSize = Math.floor(tasks.length / workerCount);
    let rem = tasks.length % workerCount;
    let cursor = 0;
    for (let w = 0; w < workerCount; w++) {
      const sz = baseSize + (rem > 0 ? 1 : 0);
      if (rem > 0) rem--;
      chunks.push(tasks.slice(cursor, cursor + sz));
      cursor += sz;
    }
    const selfPath = fileURLToPath(import.meta.url);
    results = await Promise.all(
      chunks.map((chunk) => new Promise((resolve, reject) => {
        const wk = new Worker(selfPath, {
          workerData: {
            __stageKbWorker: true,
            tasks: chunk,
            classMapEntries,
            mapNameEntries,
          },
        });
        wk.on('message', resolve);
        wk.on('error', reject);
        wk.on('exit', (code) => {
          if (code !== 0) reject(new Error(`Stage KB worker exited with code ${code}`));
        });
      })),
    );
  }

  const allSbcRows = [];
  const allLayoutDrafts = [];
  const sisByMapArea = new Map();
  const rppAreaMap = new Map();
  const wayAreaMap = new Map();
  const agg = {
    totalEntries: 0,
    totalSdls: 0,
    totalSdlValid: 0,
    totalSbc: 0,
    totalSbcRtOk: 0,
    totalSbcSlicesOk: 0,
    totalSis: 0,
    totalXfsMagic: 0,
    totalXfsParsed: 0,
    maxVertBboxDeltaCm: 0,
  };

  for (const r of results) {
    for (const row of r.sbcRows) allSbcRows.push(row);
    for (const d of r.arcLayoutDrafts) allLayoutDrafts.push(d);
    for (const sr of r.sisRecords) {
      const k = `${sr.mapId}:${sr.areaId}`;
      let list = sisByMapArea.get(k);
      if (!list) { list = []; sisByMapArea.set(k, list); }
      list.push(sr);
    }
    for (const x of r.rppByArea) {
      const k = `${x.mapId}:${x.areaId}`;
      rppAreaMap.set(k, (rppAreaMap.get(k) || 0) + x.cnt);
    }
    for (const x of r.wayByArea) {
      const k = `${x.mapId}:${x.areaId}`;
      wayAreaMap.set(k, (wayAreaMap.get(k) || 0) + x.cnt);
    }
    agg.totalEntries += r.stats.totalEntries;
    agg.totalSdls += r.stats.totalSdls;
    agg.totalSdlValid += r.stats.totalSdlValid;
    agg.totalSbc += r.stats.totalSbc;
    agg.totalSbcRtOk += r.stats.totalSbcRtOk;
    agg.totalSbcSlicesOk += r.stats.totalSbcSlicesOk;
    agg.totalSis += r.stats.totalSis;
    agg.totalXfsMagic += r.stats.totalXfsMagic;
    agg.totalXfsParsed += r.stats.totalXfsParsed;
    agg.maxVertBboxDeltaCm = Math.max(agg.maxVertBboxDeltaCm, r.stats.maxVertBboxDeltaCm);
  }

  // Sort sis lists deterministically per key
  for (const list of sisByMapArea.values()) {
    list.sort((a, b) => cmpAscii(a.areaId, b.areaId));
  }

  // Finalize layout rows by joining map_com SIS/RPP/WAY onto area_arc rows
  const allLayoutRows = allLayoutDrafts.map((d) => {
    let sisSource = '-';
    let sisList = [];
    if (d._ownSisList && d._ownSisList.length > 0) {
      sisSource = 'own';
      sisList = d._ownSisList.slice().sort((a, b) => cmpAscii(a.areaId, b.areaId));
    } else if (d.arc_kind === 'area_arc') {
      const joined = sisByMapArea.get(`${d.map_id}:${d.area_id}`);
      if (joined && joined.length > 0) {
        sisSource = 'joined_map_com';
        sisList = joined;
      }
    }
    const sisSum = formatSisSummary(sisList);
    const areaRpp = d.arc_kind === 'area_arc' ? (rppAreaMap.get(`${d.map_id}:${d.area_id}`) || 0) : d.rpp_cnt;
    const areaWay = d.arc_kind === 'area_arc' ? (wayAreaMap.get(`${d.map_id}:${d.area_id}`) || 0) : d.way_cnt;

    const { _ownSisList, ...clean } = d;
    return {
      ...clean,
      sis_source: sisSource,
      sis_spawn_cm: sisSum.sisSpawnCm,
      sis_fac_cnt: sisSum.sisFacCnt,
      sis_camp_fac_cm: sisSum.sisCampFacCm,
      sis_gate_cnt: sisSum.sisGateCnt,
      sis_gate_dests: sisSum.sisGateDests,
      sis_gate_bbox_cm: sisSum.sisGateBboxCm,
      sis_ret_cnt: sisSum.sisRetCnt,
      sis_sph_cnt: sisSum.sisSphCnt,
      area_rpp_cnt: areaRpp,
      area_way_cnt: areaWay,
    };
  });

  // Strict deterministic sorting independent of worker count
  allSbcRows.sort((a, b) =>
    cmpAscii(a.map_id, b.map_id) ||
    cmpAscii(a.area_id, b.area_id) ||
    cmpAscii(a.sbc_role, b.sbc_role) ||
    cmpAscii(a.source_root, b.source_root) ||
    cmpAscii(a.arc_rel, b.arc_rel) ||
    cmpAscii(a.sbc_entry, b.sbc_entry),
  );

  const kindRank = (k) => (k === 'area_arc' ? 0 : k === 'stage_common_arc' ? 1 : k === 'map_com_arc' ? 2 : 3);
  allLayoutRows.sort((a, b) =>
    cmpAscii(a.map_id, b.map_id) ||
    cmpAscii(a.stage_dir, b.stage_dir) ||
    (kindRank(a.arc_kind) - kindRank(b.arc_kind)) ||
    cmpAscii(a.area_id, b.area_id) ||
    cmpAscii(a.source_root, b.source_root) ||
    cmpAscii(a.arc_rel, b.arc_rel),
  );

  const sbcTsv = formatTsv(SBC_HEADERS, allSbcRows);
  const layoutTsv = formatTsv(LAYOUT_HEADERS, allLayoutRows);
  const sbcPath = path.join(outDir, 'gu-stage-sbc-geometry-all.tsv');
  const layoutPath = path.join(outDir, 'gu-stage-sdl-layout-all.tsv');
  fs.writeFileSync(sbcPath, sbcTsv, 'utf8');
  fs.writeFileSync(layoutPath, layoutTsv, 'utf8');

  const sbcBuf = Buffer.from(sbcTsv, 'utf8');
  const layoutBuf = Buffer.from(layoutTsv, 'utf8');
  const summary = {
    arcsScanned: tasks.length,
    workerCount,
    elapsedMs: Date.now() - t0,
    sbcPath,
    sbcRows: allSbcRows.length,
    sbcCols: SBC_HEADERS.length,
    sbcBytes: sbcBuf.length,
    sbcSha256: sha256Hex(sbcBuf),
    layoutPath,
    layoutRows: allLayoutRows.length,
    layoutCols: LAYOUT_HEADERS.length,
    layoutBytes: layoutBuf.length,
    layoutSha256: sha256Hex(layoutBuf),
    agg,
  };

  if (!quiet) {
    console.log(`EXTRACTED ${tasks.length} stage ARCs (workers=${workerCount}, ${summary.elapsedMs} ms) -> ${outDir}`);
    console.log(`  gu-stage-sbc-geometry-all.tsv: rows=${summary.sbcRows}, cols=${summary.sbcCols}, bytes=${summary.sbcBytes}, sha256=${summary.sbcSha256}`);
    console.log(`  gu-stage-sdl-layout-all.tsv:   rows=${summary.layoutRows}, cols=${summary.layoutCols}, bytes=${summary.layoutBytes}, sha256=${summary.layoutSha256}`);
    console.log(`  Verify: entries=${agg.totalEntries}, SBC=${agg.totalSbc} (rt=${agg.totalSbcRtOk}, slices=${agg.totalSbcSlicesOk}, maxVertBboxDeltaCm=${fmtNum(agg.maxVertBboxDeltaCm, 2)}), SDL=${agg.totalSdls} (valid=${agg.totalSdlValid}), SIS=${agg.totalSis}, XFS=${agg.totalXfsMagic} (canonicalParsed=${agg.totalXfsParsed})`);
  }

  if (reportStats && !quiet) {
    printStageReportStats(allSbcRows, allLayoutRows);
  }

  return summary;
}

function printStageReportStats(sbcRows, layoutRows) {
  const stageDirs = new Set(layoutRows.filter((r) => /^m\d{2}[dn]$/.test(r.stage_dir)).map((r) => r.stage_dir));
  console.log(`\n=== Stage Directory Coverage (${stageDirs.size} stage dirs) ===`);
  console.log([...stageDirs].sort(cmpAscii).join(', '));

  console.log('\n=== MHRS Built Showdown Stages (10 Slots + m13 Primal Forest) Benchmark ===');
  const targets = ['m19', 'm18', 'm20', 'm17', 'm24', 'm25', 'm21', 'm16', 'm11', 'm04', 'm13'];
  for (const mid of targets) {
    const sbcs = sbcRows.filter((r) => r.map_id === mid);
    const layouts = layoutRows.filter((r) => r.map_id === mid);
    const totalFaces = sbcs.reduce((s, r) => s + Number(r.face_count), 0);
    const totalClimb8 = sbcs.reduce((s, r) => s + Number(r.climb_bit8_faces), 0);
    const totalClimb408 = sbcs.reduce((s, r) => s + Number(r.climb_408_faces), 0);
    const totalStep = sbcs.reduce((s, r) => s + Number(r.stepup_bit16_faces), 0);
    const g00 = sbcs.filter((r) => r.sbc_role === 'ground_a_g00');
    const g00Area = g00.reduce((s, r) => s + Number(r.walkable_area_m2), 0);
    const a00 = layouts.find((r) => r.arc_kind === 'area_arc' && r.tod === 'day' && r.area_id === 'a00');
    const a01 = layouts.find((r) => r.arc_kind === 'area_arc' && r.tod === 'day' && r.area_id === 'a01');
    const slot = MHRS_STAGE_SLOT_MAP[mid] || '-';
    const name = layouts[0]?.map_name_en || '-';
    const sdls = layouts.reduce((s, r) => s + Number(r.sdl_cnt), 0);
    const mods = layouts.reduce((s, r) => s + Number(r.mod_cnt), 0);
    const texs = layouts.reduce((s, r) => s + Number(r.tex_cnt), 0);
    console.log(
      `  ${mid} (${name}, rise=${slot}): sbcs=${sbcs.length} faces=${totalFaces} g00WalkAreaM2=${fmtNum(g00Area, 1)} climb8=${totalClimb8} climb408=${totalClimb408} step16=${totalStep} | arcs=${layouts.length} sdls=${sdls} mods=${mods} texs=${texs} | a00Spawn=${a00?.sis_spawn_cm || '-'} a00Gates=${a00?.sis_gate_dests || '-'} | a01Fog=${a01?.sdl_fog_params || '-'}`,
    );
  }
}

// ---------------------------------------------------------------------------
// 8. Synthetic Zero-Asset Positive & Negative Control Self-Test (--selftest)
// ---------------------------------------------------------------------------

function buildSyntheticSdlBuffer() {
  // Build a valid minimal SDL\0 v22 binary with:
  //   rec 0: root (type 1)
  //   rec 1: uColorFog (type 2) -> rec 2: mStart (t9 f32=100), rec 3: mEnd (t9 f32=3000), rec 4: mDensity (t9 f32=0.25), rec 5: mColor (t8 f4)
  //   rec 6: uFestaInfiniteLight (type 2) -> rec 7: mDir (t8 f4)
  //   rec 8: uAmbientLight (type 2) -> rec 9: mColor (t8 f4)
  //   rec 10: uKowareObj (type 2) -> rec 11: mBasePos (t8 f4)
  //   rec 12: uScrollCollisionSbc (type 2) -> rec 13: Resource(rCollision) (t13 pool ref to SBC)
  const poolChunks = [];
  let poolCur = 0;
  const addStr = (s, prefixHash = null) => {
    const rel = poolCur;
    const body = Buffer.from(s + '\0', 'latin1');
    if (prefixHash !== null) {
      const h = Buffer.alloc(4);
      h.writeUInt32LE(prefixHash >>> 0, 0);
      poolChunks.push(h, body);
      poolCur += 4 + body.length;
    } else {
      poolChunks.push(body);
      poolCur += body.length;
    }
    return rel;
  };

  addStr('Root'); // rel 0
  const nFog = addStr('ColorFog');
  const nStart = addStr('mStart');
  const nEnd = addStr('mEnd');
  const nDens = addStr('mDensity');
  const nColor = addStr('mColor');
  const nSun = addStr('PL01-InfiniteLight');
  const nDir = addStr('mDir');
  const nAmb = addStr('AmbientLight');
  const nKow = addStr('KowareObj');
  const nBasePos = addStr('mBasePos');
  const nScroll = addStr('ScrollCollisionSbc');
  const nResCol = addStr('Resource(rCollision)');
  const refSbcRel = addStr('stage\\m99d\\m99a01d\\collision\\m99a01d-a-g00-s00', TYPE_SBC);
  const poolBuf = Buffer.concat(poolChunks);

  const makeKeyVal = (keyTag, valsBuf) => {
    const key = Buffer.alloc(4);
    key.writeUInt32LE((keyTag << 24) >>> 0, 0);
    return { key, vals: valsBuf };
  };
  const f32b = (v) => { const b = Buffer.alloc(4); b.writeFloatLE(v, 0); return b; };
  const f4b = (x, y, z, w = 0) => {
    const b = Buffer.alloc(16);
    b.writeFloatLE(x, 0); b.writeFloatLE(y, 4); b.writeFloatLE(z, 8); b.writeFloatLE(w, 12);
    return b;
  };
  const u32b = (v) => { const b = Buffer.alloc(4); b.writeUInt32LE(v >>> 0, 0); return b; };

  const recs = [
    { type: 1, mid: 0, count: 0, owner: 0, nameOff: 0, nameHash: 0 },
    { type: 2, mid: 0, count: 0, owner: 1, nameOff: nFog, nameHash: classHash('uColorFog') },
    { type: 9, mid: 12, count: 1, owner: 1, nameOff: nStart, nameHash: 0, kv: makeKeyVal(3, f32b(100)) },
    { type: 9, mid: 12, count: 1, owner: 1, nameOff: nEnd, nameHash: 0, kv: makeKeyVal(3, f32b(3000)) },
    { type: 9, mid: 12, count: 1, owner: 1, nameOff: nDens, nameHash: 0, kv: makeKeyVal(3, f32b(0.25)) },
    { type: 8, mid: 20, count: 1, owner: 1, nameOff: nColor, nameHash: 0, kv: makeKeyVal(3, f4b(0.2, 0.4, 0.6, 0)) },
    { type: 2, mid: 0, count: 0, owner: 2, nameOff: nSun, nameHash: classHash('uFestaInfiniteLight') },
    { type: 8, mid: 20, count: 1, owner: 6, nameOff: nDir, nameHash: 0, kv: makeKeyVal(3, f4b(0, 1, 0, 0)) },
    { type: 2, mid: 0, count: 0, owner: 3, nameOff: nAmb, nameHash: classHash('uAmbientLight') },
    { type: 8, mid: 20, count: 1, owner: 8, nameOff: nColor, nameHash: 0, kv: makeKeyVal(3, f4b(0.1, 0.2, 0.3, 0)) },
    { type: 2, mid: 0, count: 0, owner: 4, nameOff: nKow, nameHash: classHash('uKowareObj') },
    { type: 8, mid: 20, count: 1, owner: 10, nameOff: nBasePos, nameHash: 0, kv: makeKeyVal(3, f4b(100, 50, -200, 0)) },
    { type: 2, mid: 0, count: 0, owner: 5, nameOff: nScroll, nameHash: classHash('uScrollCollisionSbc') },
    { type: 13, mid: 128, count: 1, owner: 12, nameOff: nResCol, nameHash: 0, kv: makeKeyVal(0, u32b(refSbcRel)) },
  ];

  const recEnd = SDL_HEADER_SIZE + recs.length * SDL_RECORD_SIZE;
  const valChunks = [];
  let cursor = recEnd;
  for (const r of recs) {
    if (r.kv) {
      r.keyOff = cursor;
      r.valOff = cursor + r.kv.key.length;
      valChunks.push(r.kv.key, r.kv.vals);
      cursor += r.kv.key.length + r.kv.vals.length;
    } else {
      r.keyOff = 0;
      r.valOff = 0;
    }
  }
  const poolOffset = cursor;
  const hdr = Buffer.alloc(SDL_HEADER_SIZE, 0);
  hdr.write(SDL_MAGIC, 0, 'latin1');
  hdr.writeUInt16LE(SDL_VERSION, 4);
  hdr.writeUInt16LE(recs.length, 6);
  hdr.writeUInt32LE(SDL_MARKER, 8);
  hdr.writeUInt32LE(60, 0x0c);
  hdr.writeUInt32LE(0, 0x10);
  hdr.writeUInt32LE(poolOffset, 0x14);

  const recBuf = Buffer.alloc(recs.length * SDL_RECORD_SIZE, 0);
  for (let i = 0; i < recs.length; i++) {
    const r = recs[i];
    const o = i * SDL_RECORD_SIZE;
    recBuf.writeUInt32LE(((r.type & 0xff) | ((r.mid & 0xff) << 8) | ((r.count & 0xffff) << 16)) >>> 0, o);
    recBuf.writeUInt32LE(r.owner >>> 0, o + 4);
    recBuf.writeUInt32LE(r.nameOff >>> 0, o + 8);
    recBuf.writeUInt32LE(r.nameHash >>> 0, o + 12);
    recBuf.writeUInt32LE(r.keyOff >>> 0, o + 24);
    recBuf.writeUInt32LE(r.valOff >>> 0, o + 28);
  }
  return Buffer.concat([hdr, recBuf, ...valChunks, poolBuf]);
}

function buildSyntheticPatrolXfs(nodeCount = 3) {
  // Minimal valid XFS\0 v16.256 with root class having mpArray of u32s
  const propName = Buffer.from('mpArray\0', 'latin1');
  const classTableSize = 4; // 1 class offset
  const classDefOff = classTableSize;
  const propNameOff = classDefOff + 8 + 40;
  const schemaBuf = Buffer.alloc(propNameOff + propName.length, 0);
  schemaBuf.writeUInt32LE(classDefOff, 0);
  schemaBuf.writeUInt32LE(0x0947f3c8, classDefOff); // hash
  schemaBuf.writeUInt32LE(1, classDefOff + 4); // propCount=1
  schemaBuf.writeUInt32LE(propNameOff, classDefOff + 8); // nameOff relative to schemaStart
  schemaBuf[classDefOff + 12] = 0x06; // u32
  schemaBuf[classDefOff + 13] = 0x20; // array attr
  schemaBuf.writeUInt16LE(4, classDefOff + 14);
  propName.copy(schemaBuf, propNameOff);

  const bodyLen = 4 + 4 + nodeCount * 4; // byteSize(4) + count(4) + vals
  const dataBuf = Buffer.alloc(4 + bodyLen, 0);
  dataBuf.writeUInt32LE(1, 0); // hasBody=1, classIdx=0, objId=0
  dataBuf.writeUInt32LE(bodyLen, 4);
  dataBuf.writeUInt32LE(nodeCount, 8);
  for (let i = 0; i < nodeCount; i++) dataBuf.writeUInt32LE(10 + i, 12 + i * 4);

  const hdr = Buffer.alloc(0x18, 0);
  hdr.write('XFS\0', 0, 'latin1');
  hdr.writeUInt16LE(0x10, 4);
  hdr.writeUInt16LE(256, 6);
  hdr.writeUInt32LE(1, 8);
  hdr.writeUInt32LE(0, 12);
  hdr.writeUInt32LE(1, 16);
  hdr.writeUInt32LE(schemaBuf.length, 20);
  return Buffer.concat([hdr, schemaBuf, dataBuf]);
}

export async function runSelftest() {
  let pass = 0;
  const assert = (cond, msg) => {
    if (!cond) throw new Error(`SELFTEST FAIL: ${msg}`);
    pass++;
  };

  // 1. Numeric formatting (-0.0 elimination) & kana rejection (fullwidth, phonetic ext, halfwidth incl. U+FF65)
  assert(fmtNum(-0, 2) === '0.00' && fmtNum(-0.0001, 2) === '0.00', 'fmtNum eliminates -0.00');
  let caughtNaN = false;
  try { fmtNum(Number.NaN, 2); } catch { caughtNaN = true; }
  assert(caughtNaN, 'fmtNum rejects NaN fail-closed');
  for (const [labelKana, sample] of [
    ['katakana U+30A2', 'test_\u30a2_label'],
    ['halfwidth middle dot U+FF65', 'test\uff65dot'],
    ['halfwidth katakana U+FF71', 'test\uff71half'],
    ['katakana ext U+31F0', 'test\u31f0ext'],
  ]) {
    let caughtKana = false;
    try { tsvSanitize(sample, 'test'); } catch { caughtKana = true; }
    assert(caughtKana, `tsvSanitize rejects ${labelKana} fail-closed`);
  }

  // 1b. ARM32-verified link.dword[2] bitmask predicates (0x2e81cc tst #0x8; 0x2e81f4..0x2e81f8 and #0x30000 / cmp #0x10000)
  assert(isSbcClimbFlag(0x00000008) && !isSbcClimb408Combo(0x00000008), '0x00000008 matches climb bit 3 only');
  assert(isSbcClimbFlag(0x00000408) && isSbcClimb408Combo(0x00000408), '0x00000408 matches climb bit 3 and 0x408 combo');
  assert(!isSbcClimbFlag(0x00000400) && !isSbcClimb408Combo(0x00000400), '0x00000400 without bit 3 does not match climb');
  assert(isSbcStepUpFlag(0x00010000) && isSbcStepUpFlag(0x00010001), '0x00010000 and 0x00010001 match (dw2 & 0x30000) === 0x10000');
  assert(!isSbcStepUpFlag(0x00030001) && !isSbcStepUpFlag(0x00020001) && !isSbcStepUpFlag(0x00000001), '0x00030001 / 0x00020001 / 0x00000001 rejected by (dw2 & 0x30000) === 0x10000');

  // 2. Synthetic multi-group SBC\xff positive & negative controls
  const makeLink = (dw0, dw1, dw2) => {
    const b = Buffer.alloc(32, 0);
    b.writeUInt32LE(dw0 >>> 0, 0);
    b.writeUInt32LE(dw1 >>> 0, 4);
    b.writeUInt32LE(dw2 >>> 0, 8);
    return b.toString('hex');
  };
  const sbcBuilt = buildSbcFromGroups({
    surfaceAttrs: [
      makeLink(0x02000000, 0, 0x00000001), // attr 0: standard walkable ground
      makeLink(0x02000001, 0, 0x00000408), // attr 1: retail climbable wall combo (bit 3 + bit 10)
      makeLink(0x020004f7, 0, 0x00010000), // attr 2: pure step-up bit16 (0x00010000, without bit 0)
      makeLink(0x02000002, 0, 0x00000008), // attr 3: pure climb bit 3 (0x00000008, without 0x400)
      makeLink(0x02000003, 0, 0x00030001), // attr 4: bit 17 set (0x00030001 -> NOT step-up under & 0x30000 == 0x10000)
    ],
    groups: [
      {
        // Group 0: 1000 x 1000 cm walkable floor at Y=0 -> 100.00 m^2, ny=+1
        // face 0 uses standard attr 0; face 1 uses horizontal step-up attr 2 (0x00010000) to verify orthogonal normal conservation
        vertices: [[0, 0, 0], [0, 0, 1000], [1000, 0, 1000], [1000, 0, 0]],
        faces: [[0, 1, 2], [0, 2, 3]],
        attrIndices: [0, 2],
        stateId: 0,
      },
      {
        // Group 1: vertical climbable wall (20 m^2: 1x 0x408 + 1x 0x8) + vertical band (5 m^2: 1x 0x10000 + 1x 0x30001) + ceiling (10 m^2)
        vertices: [
          [0, 0, 0], [500, 0, 0], [500, 400, 0], [0, 400, 0],
          [0, 400, 0], [500, 400, 0], [500, 500, 0], [0, 500, 0],
          [0, 500, 0], [500, 500, 0], [500, 500, 200], [0, 500, 200],
        ],
        faces: [
          [0, 1, 2], [0, 2, 3],       // climbable wall: attr 1 (0x408) + attr 3 (0x8)
          [4, 5, 6], [4, 6, 7],       // vertical band: attr 2 (0x10000 step-up) + attr 4 (0x30001 NOT step-up)
          [8, 9, 10], [8, 10, 11],    // ceiling (ny=-1)
        ],
        attrIndices: [1, 3, 2, 4, 0, 0],
        stateId: 1,
      },
    ],
  });
  const baseSbcSha = sha256Hex(sbcBuilt.buffer);
  const sbcStats = analyzeSbcBuffer(sbcBuilt.buffer, 'synth.sbc');
  assert(sbcStats.groupCount === 2 && sbcStats.faceCount === 8 && sbcStats.vertexCount === 16, 'SBC positive counts');
  assert(sbcStats.roundtripOk === 1 && sbcStats.slicesOk === 1, 'SBC byte-exact roundtrip & group slices');
  assert(Math.abs(sbcStats.totalAreaM2 - 135.0) < 0.05, `SBC totalAreaM2=${sbcStats.totalAreaM2} == 135.0`);
  assert(
    sbcStats.walkableFaces === 2 && sbcStats.wallFaces === 4 && sbcStats.ceilingFaces === 2 &&
    sbcStats.walkableFaces + sbcStats.wallFaces + sbcStats.ceilingFaces === sbcStats.faceCount,
    'SBC orthogonal normal partition conserves all 8 faces incl. horizontal step-up',
  );
  assert(Math.abs(sbcStats.walkableAreaM2 - 100.0) < 0.05, 'SBC walkable area matches 100.0 m^2');
  assert(
    sbcStats.climbBit8Faces === 2 && sbcStats.climb408Faces === 1 && sbcStats.stepupBit16Faces === 2,
    `SBC bitmask counts (climbBit8=${sbcStats.climbBit8Faces}, climb408=${sbcStats.climb408Faces}, stepupBit16=${sbcStats.stepupBit16Faces})`,
  );
  assert(Math.abs(sbcStats.heightDrop - 502.0) < 0.1, 'SBC height drop reflects padded AABB (500 + 2 cm pad)');

  // SBC negative mutant controls (all verify mutantSha !== baseSbcSha)
  const mutSbcMagic = Buffer.from(sbcBuilt.buffer);
  mutSbcMagic.write('BAD!', 0, 'latin1');
  assert(sha256Hex(mutSbcMagic) !== baseSbcSha, 'SBC bad-magic mutant SHA differs');
  let caughtSbcMagic = false;
  try { analyzeSbcBuffer(mutSbcMagic, 'mut_magic.sbc'); } catch { caughtSbcMagic = true; }
  assert(caughtSbcMagic, 'SBC rejects bad magic fail-closed');

  const mutSbcTrail = Buffer.concat([sbcBuilt.buffer, Buffer.from([0xde, 0xad, 0xbe, 0xef])]);
  assert(sha256Hex(mutSbcTrail) !== baseSbcSha, 'SBC +4B 0xDEADBEEF trailing mutant SHA differs');
  let caughtSbcTrail = false;
  try { analyzeSbcBuffer(mutSbcTrail, 'mut_trail.sbc'); } catch { caughtSbcTrail = true; }
  assert(caughtSbcTrail, 'SBC rejects +4B 0xDEADBEEF trailing dirty bytes fail-closed');

  const mutSbcNanNormDoc = parseSbc(sbcBuilt.buffer, 'clone_nan_norm.sbc');
  mutSbcNanNormDoc.faces[0].normal = [0, Number.NaN, 0];
  const mutSbcNanNormBuf = serializeSbc(mutSbcNanNormDoc);
  assert(sha256Hex(mutSbcNanNormBuf) !== baseSbcSha, 'SBC NaN face-normal mutant SHA differs');
  let caughtSbcNanNorm = false;
  try { analyzeSbcBuffer(mutSbcNanNormBuf, 'mut_nan_norm.sbc'); } catch { caughtSbcNanNorm = true; }
  assert(caughtSbcNanNorm, 'SBC rejects NaN face normal fail-closed');

  const mutSbcNanVertDoc = parseSbc(sbcBuilt.buffer, 'clone_nan_vert.sbc');
  mutSbcNanVertDoc.vertices[0] = [Number.NaN, 0, 0, 0];
  const mutSbcNanVertBuf = serializeSbc(mutSbcNanVertDoc);
  assert(sha256Hex(mutSbcNanVertBuf) !== baseSbcSha, 'SBC NaN vertex mutant SHA differs');
  let caughtSbcNanVert = false;
  try { analyzeSbcBuffer(mutSbcNanVertBuf, 'mut_nan_vert.sbc'); } catch { caughtSbcNanVert = true; }
  assert(caughtSbcNanVert, 'SBC rejects NaN vertex fail-closed');

  const mutSbcInfVertDoc = parseSbc(sbcBuilt.buffer, 'clone_inf_vert.sbc');
  mutSbcInfVertDoc.vertices[0] = [0, Number.POSITIVE_INFINITY, 0, 0];
  const mutSbcInfVertBuf = serializeSbc(mutSbcInfVertDoc);
  assert(sha256Hex(mutSbcInfVertBuf) !== baseSbcSha, 'SBC Infinity vertex mutant SHA differs');
  let caughtSbcInfVert = false;
  try { analyzeSbcBuffer(mutSbcInfVertBuf, 'mut_inf_vert.sbc'); } catch { caughtSbcInfVert = true; }
  assert(caughtSbcInfVert, 'SBC rejects Infinity vertex fail-closed');

  const mutSbcOobDoc = parseSbc(sbcBuilt.buffer, 'clone.sbc');
  mutSbcOobDoc.faces[0].pad12 = 99;
  const mutSbcOobBuf = serializeSbc(mutSbcOobDoc);
  assert(sha256Hex(mutSbcOobBuf) !== baseSbcSha, 'SBC OOB pad12 mutant SHA differs');
  let caughtPad12 = false;
  try { analyzeSbcBuffer(mutSbcOobBuf, 'mut_pad12.sbc'); } catch { caughtPad12 = true; }
  assert(caughtPad12, 'SBC rejects OOB surface-attr index pad12 fail-closed');

  const mutNoClimbDoc = parseSbc(sbcBuilt.buffer, 'clone2.sbc');
  mutNoClimbDoc.links[1] = makeLink(0x02000001, 0, 0x00000400); // clear bit 3 while leaving 0x400
  mutNoClimbDoc.links[3] = makeLink(0x02000002, 0, 0x00000000);
  const mutNoClimbBuf = serializeSbc(mutNoClimbDoc);
  assert(sha256Hex(mutNoClimbBuf) !== baseSbcSha, 'SBC cleared-bit3 mutant SHA differs');
  const mutNoClimbStats = analyzeSbcBuffer(mutNoClimbBuf, 'mut_noclimb.sbc');
  assert(mutNoClimbStats.climbBit8Faces === 0 && mutNoClimbStats.climb408Faces === 0, 'SBC clearing bit 3 drops climbBit8Faces and climb408Faces to 0');

  // 3. Synthetic SDL\0 positive & negative controls
  const synthSdlBuf = buildSyntheticSdlBuffer();
  const baseSdlSha = sha256Hex(synthSdlBuf);
  const clsMap = buildKnownSdlClassMap(null);
  const sdlRes = analyzeSdlBuffer(synthSdlBuf, clsMap, 'synth.sdl');
  assert(sdlRes.recordCount === 14 && sdlRes.classCounts.get('uColorFog') === 1 && sdlRes.classCounts.get('uScrollCollisionSbc') === 1, 'SDL positive classes');
  assert(sdlRes.fog && Math.abs(sdlRes.fog.start - 100) < 1e-4 && Math.abs(sdlRes.fog.end - 3000) < 1e-4, 'SDL positive fog extraction');
  assert(sdlRes.objPositions.length === 1 && Math.abs(sdlRes.objPositions[0][2] - (-200)) < 1e-4, 'SDL positive mBasePos extraction');
  assert(sdlRes.sbcRefs.length === 1 && sdlRes.sbcRefs[0].endsWith('m99a01d-a-g00-s00'), 'SDL positive SBC resource ref');

  const mutSdlBuf = Buffer.from(synthSdlBuf);
  mutSdlBuf.writeUInt32LE(0xdeadbeef, 8);
  assert(sha256Hex(mutSdlBuf) !== baseSdlSha, 'SDL mutant SHA differs');
  let caughtSdl = false;
  try { analyzeSdlBuffer(mutSdlBuf, clsMap, 'mut.sdl'); } catch { caughtSdl = true; }
  assert(caughtSdl, 'SDL rejects bad marker fail-closed');

  // 4. Synthetic SIS\0 v6 positive & negative controls
  const synthSisDoc = {
    version: 6,
    spawn: [150, -25, 300],
    spawnFlags: 1,
    facilities: [
      { unk0: 0, pos: [100, 0, 200], flags: 0, hw: 100, hd: 100 },
      { unk0: 0, pos: [220, 0, 200], flags: 1, hw: 80, hd: 80 },
      { unk0: 0, pos: [340, 0, 200], flags: 2, hw: 80, hd: 80 },
    ],
    gates: [
      { unk0: 0, pos: [500, 0, 0], flags: 0x00000100, width: 300, depth: 100 },
      { unk0: 0, pos: [-500, 0, 0], flags: 0x00000200, width: 300, depth: 100 },
    ],
    returnPoints: [{ unk0: 0, pos: [450, 0, 0], flags: 0 }],
    spheres: [{ unk0: 0, pos: [0, 0, 0], radius: 250, flags: 0 }],
  };
  const synthSisBuf = serializeSisInfo(synthSisDoc);
  const baseSisSha = sha256Hex(synthSisBuf);
  const parsedSis = parseSisInfo(synthSisBuf, 'synth.sis');
  assert(serializeSisInfo(parsedSis).equals(synthSisBuf), 'SIS byte-exact roundtrip');
  assert(parsedSis.gates.length === 2 && parsedSis.gates[0].destArea === 1 && parsedSis.gates[1].destArea === 2, 'SIS gate destArea decode');

  const mutSisTail = Buffer.concat([synthSisBuf, Buffer.from([1, 2, 3, 4])]);
  assert(sha256Hex(mutSisTail) !== baseSisSha, 'SIS trailing-byte mutant SHA differs');
  let caughtSisTail = false;
  try { parseSisInfo(mutSisTail, 'mut_tail.sis'); } catch { caughtSisTail = true; }
  assert(caughtSisTail, 'SIS rejects trailing bytes fail-closed');

  const mutSisVer = Buffer.from(synthSisBuf);
  mutSisVer.writeUInt32LE(7, 4);
  let caughtSisVer = false;
  try { parseSisInfo(mutSisVer, 'mut_ver.sis'); } catch { caughtSisVer = true; }
  assert(caughtSisVer, 'SIS rejects bad version fail-closed');

  // 5. End-to-end synthetic multi-worker extraction (jobs=1 vs jobs=2 determinism + LMT positive control)
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mhgu-stage-kb-st-'));
  try {
    const stDir = path.join(tmpRoot, 'arc', 'stage');
    const locDir = path.join(tmpRoot, 'loc', 'arc', 'stage', 'map_com');
    const out1 = path.join(tmpRoot, 'out1');
    const out2 = path.join(tmpRoot, 'out2');
    fs.mkdirSync(path.join(stDir, 'm99d'), { recursive: true });
    fs.mkdirSync(locDir, { recursive: true });

    const a00Arc = packArc([
      { name: 'stage\\m99d\\m99a00d\\sdl\\m99a00d-f', typeHash: TYPE_SDL, data: synthSdlBuf },
      { name: 'stage\\m99d\\m99a00d\\m99a00d', typeHash: TYPE_MOD, data: Buffer.from('MOD\0synth') },
      { name: 'stage\\m99d\\m99a00d\\m99a00d_lmt', typeHash: TYPE_LMT, data: Buffer.from('LMT\0synth') },
      { name: 'stage\\m99d\\m99a00d\\m99a00d_efl', typeHash: TYPE_EFL, data: Buffer.from('EFL\0synth') },
    ]);
    const a01Arc = packArc([
      { name: 'stage\\m99d\\m99a01d\\sdl\\m99a01d-f', typeHash: TYPE_SDL, data: synthSdlBuf },
      { name: 'stage\\m99d\\m99a01d\\m99a01d_tex', typeHash: TYPE_TEX, data: Buffer.from('TEX\0synth') },
      { name: 'stage\\m99d\\m99a01d\\m99a01d_mrl', typeHash: TYPE_MRL, data: Buffer.from('MRL\0synth') },
    ]);
    const mapComArc = packArc([
      { name: 'stage\\m99d\\m99a00d\\collision\\m99a00d-a-g00', typeHash: TYPE_SBC, data: sbcBuilt.buffer },
      { name: 'stage\\m99d\\m99a00d\\m99a00d-info', typeHash: TYPE_SIS, data: synthSisBuf },
      { name: 'enemy\\area_patrol\\_map99', typeHash: TYPE_XFS_PATROL, data: buildSyntheticPatrolXfs(3) },
    ]);
    fs.writeFileSync(path.join(stDir, 'm99d', 'a00.arc'), a00Arc);
    fs.writeFileSync(path.join(stDir, 'm99d', 'a01.arc'), a01Arc);
    fs.writeFileSync(path.join(locDir, 'm99.arc'), mapComArc);

    const r1 = await runExtraction({ stageDir: stDir, locStageDir: path.join(tmpRoot, 'loc', 'arc', 'stage'), outDir: out1, jobs: 1, locationsJson: null, quiet: true });
    const r2 = await runExtraction({ stageDir: stDir, locStageDir: path.join(tmpRoot, 'loc', 'arc', 'stage'), outDir: out2, jobs: 2, locationsJson: null, quiet: true });
    assert(r1.sbcSha256 === r2.sbcSha256 && r1.layoutSha256 === r2.layoutSha256, 'Multi-worker jobs=1 vs jobs=2 byte-identical SHA-256');
    assert(r1.sbcRows === 1 && r1.layoutRows === 3, 'End-to-end synthetic row counts');

    const layText = fs.readFileSync(r1.layoutPath, 'utf8');
    assert(layText.includes('\t1\t0\t0\t1\t'), 'LMT & EFL positive control visible in layout TSV');
    assert(layText.includes('joined_map_com') && layText.includes('bed=(100.0,0.0,200.0)') && layText.includes('a01;a02'), 'SIS camp & gate join verified');
    assert(layText.includes('\t1\t3\n'), 'XFS patrol node count (3) verified');
    assert(!layText.includes('-0.0') && !layText.includes('NaN') && !KANA_RE.test(layText), 'TSV hygiene clean');

    // Negative control: explicit nonexistent --stage-dir must fail closed
    let caughtMissingDir = false;
    try {
      await runExtraction({ stageDir: path.join(tmpRoot, 'does_not_exist'), locStageDir: null, outDir: out1, jobs: 1, locationsJson: null, quiet: true });
    } catch { caughtMissingDir = true; }
    assert(caughtMissingDir, 'Explicit nonexistent --stage-dir fails closed');

    // 5b. R2-m1 regression: portable fail-closed ROMFS derivation & dual-mode MHGU_ROMFS resolution
    assert(resolveRomfsRoot('', REPO_ROOT) === null, 'Unset MHGU_ROMFS returns null fail-closed without drive-letter hardcoding');
    const mockRomfsBase = path.join(tmpRoot, 'mock_romfs');
    const mockNativeNx = path.join(mockRomfsBase, 'nativeNX');
    fs.mkdirSync(mockNativeNx, { recursive: true });
    assert(resolveRomfsRoot(mockRomfsBase, REPO_ROOT) === mockNativeNx, 'Dual-mode MHGU_ROMFS resolves parent romfs dir -> nativeNX');
    assert(resolveRomfsRoot(mockNativeNx, REPO_ROOT) === mockNativeNx, 'Dual-mode MHGU_ROMFS accepts existing nativeNX suffix without double-appending');
    assert(resolveRomfsRoot(`${mockNativeNx}${path.sep}`, REPO_ROOT) === mockNativeNx, 'Dual-mode MHGU_ROMFS strips trailing separator on nativeNX suffix');
    const mockOuter = path.join(tmpRoot, 'mock_outer');
    const mockOuterNativeNx = path.join(mockOuter, 'romfs', 'nativeNX');
    fs.mkdirSync(mockOuterNativeNx, { recursive: true });
    assert(resolveRomfsRoot(mockOuter, REPO_ROOT) === mockOuterNativeNx, 'Dual-mode MHGU_ROMFS resolves outer mhgu-romfs dir -> romfs/nativeNX');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }

  // 6. Strict CLI argument parser positive & negative controls (incl. subprocess exit code 2 check)
  const parsedCombo = parseCliArgs(['--selftest', '--run', '--jobs', '2', '--report-stats']);
  assert(
    parsedCombo.selftest === true && parsedCombo.run === true && parsedCombo.jobs === 2 && parsedCombo.reportStats === true,
    'CLI supports combined --selftest --run options',
  );
  for (const [desc, badArgv] of [
    ['empty argv', []],
    ['unknown flag after --run', ['--run', '--bogus-flag']],
    ['unknown flag after --selftest', ['--selftest', '--bogus-flag']],
    ['missing value for --jobs', ['--run', '--jobs']],
    ['positional arg after --run', ['--run', 'stray_positional']],
  ]) {
    let caughtCli = false;
    try { parseCliArgs(badArgv); } catch { caughtCli = true; }
    assert(caughtCli, `CLI rejects ${desc} fail-closed`);
  }
  const selfPath = fileURLToPath(import.meta.url);
  const badFlagProc = spawnSync(process.execPath, [selfPath, '--run', '--bogus-flag'], { encoding: 'utf8' });
  assert(
    badFlagProc.status === 2 && /Usage:/.test(badFlagProc.stderr) && /--bogus-flag/.test(badFlagProc.stderr),
    `CLI subprocess exits with code 2 and prints usage on unknown flag (got status=${badFlagProc.status})`,
  );

  console.log(`SELFTEST PASSED (${pass}/${pass} checks, EXIT=0)`);
}

// ---------------------------------------------------------------------------
// 9. CLI Entrypoint (Strict Fail-Closed Argument Parser)
// ---------------------------------------------------------------------------

function usage(msg = null) {
  if (msg) console.error(`ERROR: ${msg}`);
  console.error(
    'Usage:\n' +
    '  node MHGU/tools/mhgu/build-stage-geometry-kb.mjs --selftest\n' +
    '  node MHGU/tools/mhgu/build-stage-geometry-kb.mjs --run [--stage-dir <dir>] [--loc-stage-dir <dir>] [--out <dir>] [--jobs <n>] [--exe <flat.bin>] [--locations-json <file>] [--report-stats]\n' +
    '  node MHGU/tools/mhgu/build-stage-geometry-kb.mjs --selftest --run [run options...]\n' +
    '  Env: MHGU_ROMFS (or MHGU_STAGE_DIR / MHGU_LOC_STAGE_DIR), MHGU_KB_OUT (or MHGU_KB_OUT_DIR), MHGU_FLAT / MHGU_EXE (optional)',
  );
  process.exit(2);
}

export function parseCliArgs(argv) {
  const romfsFromEnv = resolveRomfsRoot();
  const opts = {
    selftest: false,
    run: false,
    stageDir: process.env.MHGU_STAGE_DIR || (romfsFromEnv ? path.join(romfsFromEnv, 'arc', 'stage') : DEFAULT_STAGE_DIR),
    locStageDir: process.env.MHGU_LOC_STAGE_DIR || (romfsFromEnv ? path.join(romfsFromEnv, 'loc', 'arc', 'stage') : DEFAULT_LOC_STAGE_DIR),
    outDir: process.env.MHGU_KB_OUT || process.env.MHGU_KB_OUT_DIR || DEFAULT_OUT_DIR,
    jobs: Math.min(Math.max(1, os.cpus().length), 8),
    exePath: process.env.MHGU_EXE || process.env.MHGU_FLAT || process.env.MHGU_FLAT_BIN || process.env.FLAT || null,
    locationsJson: DEFAULT_LOCATIONS_JSON,
    strictLocations: false,
    reportStats: false,
  };
  let hasRunOnlyFlag = false;

  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (tok === '--selftest') {
      opts.selftest = true;
    } else if (tok === '--run') {
      opts.run = true;
    } else if (tok === '--report-stats') {
      opts.reportStats = true;
      hasRunOnlyFlag = true;
    } else if (
      tok === '--stage-dir' ||
      tok === '--loc-stage-dir' ||
      tok === '--out' ||
      tok === '--out-dir' ||
      tok === '--jobs' ||
      tok === '--exe' ||
      tok === '--locations-json'
    ) {
      if (i + 1 >= argv.length || argv[i + 1].startsWith('--')) {
        throw new Error(`${tok} requires a value`);
      }
      const val = argv[++i];
      hasRunOnlyFlag = true;
      if (tok === '--stage-dir') opts.stageDir = val;
      else if (tok === '--loc-stage-dir') opts.locStageDir = val === 'none' ? null : val;
      else if (tok === '--out' || tok === '--out-dir') opts.outDir = val;
      else if (tok === '--jobs') {
        const n = Number(val);
        if (!Number.isInteger(n) || n < 1) throw new Error(`invalid --jobs value: ${val}`);
        opts.jobs = n;
      } else if (tok === '--exe') opts.exePath = val;
      else if (tok === '--locations-json') {
        opts.locationsJson = val;
        opts.strictLocations = true;
      }
    } else {
      throw new Error(`unknown argument: ${tok}`);
    }
  }

  if (!opts.selftest && !opts.run) {
    throw new Error('must specify --selftest and/or --run');
  }
  if (hasRunOnlyFlag && !opts.run) {
    throw new Error('extraction options require --run');
  }
  return opts;
}

async function main(argv) {
  let opts;
  try {
    opts = parseCliArgs(argv);
  } catch (err) {
    usage(err.message);
  }
  if (opts.selftest) {
    await runSelftest();
  }
  if (opts.run) {
    if (!opts.stageDir || !opts.outDir) {
      usage('--run requires --stage-dir (or MHGU_ROMFS) and --out (or MHGU_KB_OUT)');
    }
    await runExtraction({
      stageDir: opts.stageDir,
      locStageDir: opts.locStageDir,
      outDir: opts.outDir,
      jobs: opts.jobs,
      exePath: opts.exePath,
      locationsJson: opts.locationsJson,
      strictLocations: opts.strictLocations,
      reportStats: opts.reportStats,
    });
  }
}

if (isMainThread && process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(err.stack || err.message);
    process.exit(1);
  });
}
