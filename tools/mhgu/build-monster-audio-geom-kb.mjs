#!/usr/bin/env node
// SPDX-License-Identifier: MIT
/**
 * build-monster-audio-geom-kb.mjs
 *
 * Clean-room MHGU binary ground-truth extractor (MIT, zero embedded game data)
 * for MHRS independent content-mod offline knowledge bases.
 *
 * Reads directly from the user's local MHGU ROMFS enemy `*.arc` containers and
 * existing binary KB tables (`gu-parts-visible.tsv`, `gu-mod-break-pairs-all.tsv`)
 * to produce four verified TSV tables:
 *   1. gu-audio-wav-inventory-all.tsv      — All monster-specific 0x79c47b59 DSP-ADPCM WAVs,
 *                                            classified by role, cross-linked to SBKR/SRQR/MSS/PTS,
 *                                            and diffed against base species (Deviant exclusives).
 *   2. gu-audio-events-all.tsv             — Integer-frame audio triggers from MSS (0x10ebe843),
 *                                            PTS XFS (0x4541367c), and LMT (0x76820d81) event slots,
 *                                            resolved through SRQR (0x1bcc4966) + SBKR (0x15d782fb).
 *   3. gu-mod-3d-break-profiles-all.tsv    — Visible-only (drawFlag != 0x0000 && != 0xe4c0, non-angry)
 *                                            intact vs stump 3D geometry: verts/tris/bbox/PCA sig[3],
 *                                            length retention, oriented min thickness, axis/cut obliquity,
 *                                            and removed-part geometry.
 *   4. gu-dropped-mod-pca-match-all.tsv    — Rotation-invariant 3x3 covariance PCA source-group
 *                                            matching for every secondary dropped/prop `.mod`.
 *
 * Usage:
 *   node MHGU/tools/mhgu/build-monster-audio-geom-kb.mjs --selftest
 *   node MHGU/tools/mhgu/build-monster-audio-geom-kb.mjs --run [--arc-dir <dir>] [--kb-dir <dir>] [--out <dir>]
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { readArc, inflateEntry } from './arc.mjs';
import { readMod, vertexPosition, meshTriangles } from './mod.mjs';
import { readLmt } from './lmt.mjs';
import { parseXfs as parseXfsCanonical } from './lib/xfs.mjs';
import { parseMss, serializeMss } from './gui-mss.mjs';

export const T_MOD = 0x58a15856;
export const T_LMT = 0x76820d81;
export const T_MSS = 0x10ebe843;
export const T_WAV_ADPCM = 0x79c47b59;
export const T_SBKR = 0x15d782fb;
export const T_SRQR = 0x1bcc4966;
export const T_PTS_XFS = 0x4541367c;
export const T_SHELL_SND = 0x496f8f22;

const SRQR_HEADER_SIZE = 0x34;
const SRQR_RECORD_SIZE = 132;
const SBKR_WAVE_META_SIZE = 80;

// ---------------------------------------------------------------------------
// Generic helpers
// ---------------------------------------------------------------------------

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function readTsv(filePath) {
  if (!fs.existsSync(filePath)) return [];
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

export function isShadowDrawFlag(drawFlag) {
  return drawFlag === 0x0000 || drawFlag === 0xe4c0;
}

export function isAngryMaterial(matName) {
  return /angry|rage|aura|glow|m50_angry|fire_efx|enrage/i.test(String(matName || ''));
}

export function isEyeMaterial(matName) {
  return /(?:^|_)m\d*_?eye(?:$|_)/i.test(String(matName || ''));
}

// ---------------------------------------------------------------------------
// Audio binary parsers (0x79c47b59 ADPCM WAV, 0x15d782fb SBKR, 0x1bcc4966 SRQR, 0x4541367c PTS XFS)
// ---------------------------------------------------------------------------

/**
 * Parse Switch MHGU `0x79c47b59` (`rSoundSourceADPCM`) binary header:
 *   +0x00 u32 version (=2)
 *   +0x04 u8  channels (1 or 2)
 *   +0x08 u32 adpcmDataBytes
 *   +0x0c f32 durationSec (== sampleCount / sampleRate)
 *   +0x18 i16[16] DSP ADPCM filter coefficients
 *   +0x60 u32 sampleCount
 *   +0x64 u32 sampleRate (Hz)
 */
export function parseAdpcmWavHeader(buf, label = '<adpcm>') {
  if (!Buffer.isBuffer(buf)) buf = Buffer.from(buf);
  if (buf.length < 0x68) {
    throw new Error(`${label}: buffer too small (${buf.length} B, need >= 104 B)`);
  }
  const version = buf.readUInt32LE(0x00);
  if (version !== 2 && version !== 1) {
    throw new Error(`${label}: unexpected ADPCM version ${version}`);
  }
  const channels = buf[0x04];
  if (channels < 1 || channels > 6) {
    throw new Error(`${label}: invalid channel count ${channels}`);
  }
  const adpcmDataBytes = buf.readUInt32LE(0x08);
  if (0x68 + adpcmDataBytes > buf.length) {
    throw new Error(`${label}: ADPCM payload truncated (0x68 + ${adpcmDataBytes} B > ${buf.length} B)`);
  }
  const durationSec = buf.readFloatLE(0x0c);
  const sampleCount = buf.readUInt32LE(0x60);
  const sampleRate = buf.readUInt32LE(0x64);
  if (!Number.isFinite(durationSec) || durationSec < 0 || sampleRate === 0) {
    throw new Error(`${label}: invalid timing fields (duration=${durationSec}, rate=${sampleRate})`);
  }
  return {
    version,
    channels,
    adpcmDataBytes,
    durationSec,
    sampleCount,
    sampleRate,
    bytes: buf.length,
    sha256: sha256Hex(buf),
  };
}

/**
 * Parse MHGU `SBKR` v4 (`rSoundBank`, 0x15d782fb):
 *   Header (20 B): "SBKR" | u32 ver (4) | u32 catCount | u32 waveCount | u32 footerCount
 *   Category table (catCount x 12 B @0x14): u16 catId | u16 flagsAndCount | u32 startIdx | u32 extra
 *   Wave entries (waveCount items): NUL-terminated ASCII path + 80 B fixed metadata
 *   Footer entries (footerCount x 8 B, verified 187/187 exact EOF): f32 gain | u8 idx | u8 pad | u16 flags
 */
export function parseSbkr(buf, label = '<sbkr>') {
  if (!Buffer.isBuffer(buf)) buf = Buffer.from(buf);
  if (buf.length < 20) throw new Error(`${label}: buffer too small (${buf.length} B)`);
  const magic = buf.toString('latin1', 0, 4);
  if (magic !== 'SBKR') throw new Error(`${label}: bad SBKR magic ${JSON.stringify(magic)}`);
  const version = buf.readUInt32LE(4);
  if (version !== 4) throw new Error(`${label}: unsupported SBKR version ${version} (expected 4)`);
  const catCount = buf.readUInt32LE(8);
  const waveCount = buf.readUInt32LE(12);
  const footerCount = buf.readUInt32LE(16);
  const catEnd = 20 + catCount * 12;
  if (catEnd > buf.length) throw new Error(`${label}: category table exceeds EOF`);

  const categories = [];
  for (let i = 0; i < catCount; i++) {
    const o = 20 + i * 12;
    const catId = buf.readUInt16LE(o);
    const flags = buf.readUInt16LE(o + 2);
    const startIdx = buf.readUInt32LE(o + 4);
    const extra = buf.readUInt32LE(o + 8);
    categories.push({ catId, flags, startIdx, extra });
  }

  let pos = catEnd;
  const waves = [];
  for (let i = 0; i < waveCount; i++) {
    let nul = pos;
    while (nul < buf.length && buf[nul] !== 0) nul++;
    if (nul >= buf.length || nul + 1 + SBKR_WAVE_META_SIZE > buf.length) {
      throw new Error(`${label}: wave[${i}] truncated at offset 0x${pos.toString(16)}`);
    }
    const wavePath = buf.toString('latin1', pos, nul);
    const meta = buf.subarray(nul + 1, nul + 1 + SBKR_WAVE_META_SIZE);
    pos = nul + 1 + SBKR_WAVE_META_SIZE;
    const cat = categories.find(
      (c, idx) => i >= c.startIdx && (idx + 1 === categories.length || i < categories[idx + 1].startIdx),
    );
    waves.push({
      index: i,
      catId: cat ? cat.catId : -1,
      path: wavePath,
      stem: path.basename(wavePath.replace(/\\/g, '/')),
      typeHash: meta.readUInt32LE(0),
      rootKey: meta[0x4b],
      keyMin: meta[0x4c],
      keyMax: meta[0x4d],
    });
  }
  const footerBytes = footerCount * 8;
  if (pos + footerBytes !== buf.length) {
    throw new Error(`${label}: SBKR footer/EOF mismatch (waveEnd=0x${pos.toString(16)} + ${footerCount}*8 B != ${buf.length} B)`);
  }
  const footers = [];
  for (let i = 0; i < footerCount; i++, pos += 8) {
    footers.push({
      gain: buf.readFloatLE(pos),
      idx: buf[pos + 4],
      pad: buf[pos + 5],
      flags: buf.readUInt16LE(pos + 6),
    });
  }
  return { version, bankId: footerCount, footerCount, catCount, waveCount, categories, waves, footers };
}

/**
 * Parse MHGU `SRQR` v5 (`rSoundRequest`, 0x1bcc4966):
 *   Header (0x34 B): "SRQR" | u32 ver (5) | u32 reqCount | ... | u32 strTableOff @0x20 | u32 endOff @0x24
 *   Request records (reqCount x 132 B @0x34):
 *     +0x00 u16 reqId
 *     +0x02 u8  key (matched against SBKR wave [keyMin..keyMax])
 *     +0x03 u8  velocity
 *     +0x08 u32 actionMode (0=play_var, 1=play, 2=stop/release)
 *     +0x0c u32 bankFlags
 *     +0x10 u16 groupId
 *     +0x1c u16 chainNextReqId (0xFFFF = none)
 *     +0x1e u16 catId (matched against SBKR category catId)
 */
export function parseSrqr(buf, label = '<srqr>') {
  if (!Buffer.isBuffer(buf)) buf = Buffer.from(buf);
  if (buf.length < SRQR_HEADER_SIZE) throw new Error(`${label}: buffer too small (${buf.length} B)`);
  const magic = buf.toString('latin1', 0, 4);
  if (magic !== 'SRQR') throw new Error(`${label}: bad SRQR magic ${JSON.stringify(magic)}`);
  const version = buf.readUInt32LE(4);
  if (version !== 5) throw new Error(`${label}: unsupported SRQR version ${version} (expected 5)`);
  const reqCount = buf.readUInt32LE(8);
  const strOff = buf.readUInt32LE(0x20);
  const endOff = buf.readUInt32LE(0x24);
  const expectedStrOff = SRQR_HEADER_SIZE + reqCount * SRQR_RECORD_SIZE;
  if (strOff !== expectedStrOff || endOff > buf.length || strOff > endOff) {
    throw new Error(
      `${label}: invalid SRQR table geometry (reqCount=${reqCount}, strOff=0x${strOff.toString(16)}, expected=0x${expectedStrOff.toString(16)}, endOff=0x${endOff.toString(16)}, len=${buf.length})`,
    );
  }
  const bankPaths = buf.subarray(strOff, endOff).toString('latin1').split('\0').filter((s) => s.length > 0);
  const records = [];
  for (let i = 0; i < reqCount; i++) {
    const o = SRQR_HEADER_SIZE + i * SRQR_RECORD_SIZE;
    records.push({
      index: i,
      reqId: buf.readUInt16LE(o + 0x00),
      key: buf[o + 0x02],
      velocity: buf[o + 0x03],
      actionMode: buf.readUInt32LE(o + 0x08),
      bankFlags: buf.readUInt32LE(o + 0x0c),
      groupId: buf.readUInt16LE(o + 0x10),
      chainNext: buf.readUInt16LE(o + 0x1c),
      catId: buf.readUInt16LE(o + 0x1e),
    });
  }
  return { version, reqCount, bankPaths, records };
}

/**
 * Resolve an `SRQR reqId` (following `chainNext` links with cycle protection) against
 * ordered `SBKR` banks (bank 0 = enemy bank, bank 1+ = shared/common banks).
 * Stop commands (`reqId === 9999` or `actionMode === 2 && key === 0`) do NOT spill over
 * into shared common banks.
 */
export function resolveSrqrRequest(reqId, reqMap, orderedBanks) {
  const first = reqMap.get(reqId);
  if (!first) {
    return { action: 'unmapped', catId: -1, key: -1, waves: [], chainIds: [] };
  }
  if (reqId === 9999) {
    return { action: 'stop_all', catId: first.catId, key: first.key, waves: [], chainIds: [reqId] };
  }
  if (first.actionMode === 2 && first.key === 0) {
    return { action: 'stop_cat', catId: first.catId, key: 0, waves: [], chainIds: [reqId] };
  }

  const waves = [];
  const chainIds = [];
  const visited = new Set();
  let cur = first;
  while (cur && !visited.has(cur.reqId)) {
    visited.add(cur.reqId);
    chainIds.push(cur.reqId);
    // Match against enemy primary bank first; only fall back to secondary banks when not a stop command and key > 0
    const maxBankIdx = (cur.actionMode === 2 || cur.key === 0) ? 1 : orderedBanks.length;
    for (let bi = 0; bi < Math.min(maxBankIdx, orderedBanks.length); bi++) {
      const bank = orderedBanks[bi];
      if (!bank) continue;
      const matched = bank.waves.filter(
        (w) => w.catId === cur.catId && cur.key >= w.keyMin && cur.key <= w.keyMax,
      );
      if (matched.length > 0) {
        for (const m of matched) {
          if (!waves.includes(m.stem)) waves.push(m.stem);
        }
        break;
      }
    }
    if (cur.chainNext === 0xffff) break;
    cur = reqMap.get(cur.chainNext);
  }

  const action = first.actionMode === 2
    ? 'stop_cat'
    : (first.actionMode === 0 ? 'play_var' : 'play');
  return { action, catId: first.catId, key: first.key, waves, chainIds };
}

/**
 * Parse MHGU `sound\pts\em\*` XFS v16.2 (`0x4541367c`) via canonical schema-verified `lib/xfs.mjs`.
 * Extracts `{ effectType, uniqueId, parentSub, idxInParent, reqNo, eventType, loopFrame, shellType, seCallType, landMat }`.
 */
export function parsePtsXfs(buf, label = '<pts>') {
  const xfs = parseXfsCanonical(buf, label, { arrayMode: 'compact', stringEncoding: 'latin1' });
  const rawArr = xfs.root?.mData?.mpArray ?? xfs.root?.mpArray ?? [];
  const items = Array.isArray(rawArr) ? rawArr : (rawArr ? [rawArr] : []);
  return items.filter(Boolean).map((it) => ({
    effectType: Number(it.mEffectType ?? 0),
    uniqueId: Number(it.mUniqueID ?? 0),
    parentSub: Number(it.mSrqrParentSubclassType ?? 0),
    idxInParent: Number(it.mSrqrIndexInParent ?? 0),
    reqNo: Number(it.mReqNo ?? 0),
    eventType: Number(it.mEventType ?? 0),
    loopFrame: Number(it.mLoopFrame ?? 0),
    shellType: Number(it.mShellType ?? 0),
    seCallType: Number(it.mSeCallType ?? 0),
    landMat: Number(it.mLandMatType ?? 0),
  }));
}

/**
 * Normalize a monster WAV stem by stripping leading `emNNN(_SS)?_` prefix so
 * base species and variants can be compared by functional role suffix.
 */
export function normalizeWavRoleSuffix(stem) {
  return String(stem || '')
    .toLowerCase()
    .replace(/^em\d{3}(?:_\d{2})?_/, '');
}

/**
 * Deterministic role classification for monster-specific WAV stems.
 */
export function classifyAudioWave(stem, bytes = 9999) {
  const s = String(stem || '').toLowerCase();
  if (/blank|dummy|silent|mute|^se_add_\d+$/.test(s) && bytes <= 1024) return 'placeholder_blank';
  if (/horn_?br|br_?horn|break_?horn/.test(s)) return 'vo_horn_broken';
  if (/_vo_.*(roar|hoeru|houkou|sakebu|ikaku|threat|howl|cry|scream|senyou)/.test(s) || /(?:^|_)roar/.test(s)) return 'vo_roar';
  if (/_vo_.*(die|dead|death|shibou)/.test(s)) return 'vo_die';
  if (/_vo_.*(sleep|suimin|nemuri|snore)/.test(s)) return 'vo_sleep';
  if (/_vo_.*(para|mahi|shibire|stun|bind)/.test(s)) return 'vo_paralysis';
  if (/_vo_.*(dmg|damage|pain|hurt|yarare|hirumi|flinch|down|fall)/.test(s)) return 'vo_pain';
  if (/_vo_.*(groan|unaru|breath|iki|pant|tired|akubi|eat|drink)/.test(s)) return 'vo_groan';
  if (/_vo_.*(atk|attack|bite|kamu|charge|dash|neck|tail|jump|rush)/.test(s)) return 'vo_atk';
  if (/_vo_|^vo_/.test(s)) return 'vo_other';
  if (/shell|fireball|beam|laser|blast|bomb|exp|explode|poison|jet|steam|tornado|rock|boulder|bubble|thunder|bolt|ice|snow|magma|lava|water|wind|mucus|slime|web|crystal|spore|gas|sonic/.test(s) || /_vf_/.test(s)) return 'shell_snd';
  if (/(?:_|^)(?:fs|foot|oldfoot|step|walk|run)(?:_|\d|$)/.test(s)) return 'se_fs';
  if (/wing|habataki|flap|basa|fly/.test(s)) return 'se_wing';
  if (/tail|shippo/.test(s)) return 'se_tail';
  if (/land|slide|skid|brake|fall|down|crash|impact|stomp|slam|ground/.test(s)) return 'se_land_slide';
  if (/dig|burrow|emerge|dive|swim|climb|move|mvt|whoosh|swing|wind|shake|turn/.test(s)) return 'se_move_whoosh';
  return 'se_other';
}

// ---------------------------------------------------------------------------
// 3D Geometry & Rotation-Invariant PCA
// ---------------------------------------------------------------------------

/**
 * Rotation-invariant 3x3 covariance PCA via symmetric Jacobi diagonalization.
 * Returns mean[3], std-dev radii sig[0..2] (desc), orthonormal principal axes[0..2],
 * and oriented span extents along each principal axis (pcaExtents[0..2]).
 */
export function computePca3(pts) {
  const n = pts.length;
  if (n === 0) {
    return {
      mean: [0, 0, 0],
      sig: [0, 0, 0],
      axes: [[1, 0, 0], [0, 1, 0], [0, 0, 1]],
      pcaExtents: [0, 0, 0],
    };
  }
  let mx = 0, my = 0, mz = 0;
  for (const p of pts) { mx += p[0]; my += p[1]; mz += p[2]; }
  mx /= n; my /= n; mz /= n;
  let c00 = 0, c01 = 0, c02 = 0, c11 = 0, c12 = 0, c22 = 0;
  for (const p of pts) {
    const x = p[0] - mx, y = p[1] - my, z = p[2] - mz;
    c00 += x * x; c01 += x * y; c02 += x * z;
    c11 += y * y; c12 += y * z; c22 += z * z;
  }
  const A = [
    [c00 / n, c01 / n, c02 / n],
    [c01 / n, c11 / n, c12 / n],
    [c02 / n, c12 / n, c22 / n],
  ];
  const V = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
  for (let it = 0; it < 60; it++) {
    let p = 0, q = 1, maxv = Math.abs(A[0][1]);
    if (Math.abs(A[0][2]) > maxv) { p = 0; q = 2; maxv = Math.abs(A[0][2]); }
    if (Math.abs(A[1][2]) > maxv) { p = 1; q = 2; maxv = Math.abs(A[1][2]); }
    if (maxv < 1e-13) break;
    const app = A[p][p], aqq = A[q][q], apq = A[p][q];
    const tau = (aqq - app) / (2 * apq);
    const t = tau >= 0 ? 1 / (tau + Math.sqrt(1 + tau * tau)) : -1 / (-tau + Math.sqrt(1 + tau * tau));
    const c = 1 / Math.sqrt(1 + t * t), s = t * c;
    A[p][p] = app - t * apq;
    A[q][q] = aqq + t * apq;
    A[p][q] = A[q][p] = 0;
    for (let r = 0; r < 3; r++) {
      if (r !== p && r !== q) {
        const arp = A[r][p], arq = A[r][q];
        A[r][p] = A[p][r] = c * arp - s * arq;
        A[r][q] = A[q][r] = s * arp + c * arq;
      }
      const vrp = V[r][p], vrq = V[r][q];
      V[r][p] = c * vrp - s * vrq;
      V[r][q] = s * vrp + c * vrq;
    }
  }
  const order = [0, 1, 2].sort((i, j) => A[j][j] - A[i][i]);
  const sig = order.map((i) => Math.sqrt(Math.max(0, A[i][i])));
  const axes = order.map((i) => [V[0][i], V[1][i], V[2][i]]);
  const pcaExtents = axes.map((ax) => {
    let lo = Infinity, hi = -Infinity;
    for (const p of pts) {
      const proj = (p[0] - mx) * ax[0] + (p[1] - my) * ax[1] + (p[2] - mz) * ax[2];
      if (proj < lo) lo = proj;
      if (proj > hi) hi = proj;
    }
    return hi - lo;
  });
  return { mean: [mx, my, mz], sig, axes, pcaExtents };
}

export function computeBbox(pts) {
  if (pts.length === 0) {
    return { minX: 0, maxX: 0, minY: 0, maxY: 0, minZ: 0, maxZ: 0, dx: 0, dy: 0, dz: 0, maxExtent: 0, minExtent: 0 };
  }
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, minZ = Infinity, maxZ = -Infinity;
  for (const p of pts) {
    if (p[0] < minX) minX = p[0]; if (p[0] > maxX) maxX = p[0];
    if (p[1] < minY) minY = p[1]; if (p[1] > maxY) maxY = p[1];
    if (p[2] < minZ) minZ = p[2]; if (p[2] > maxZ) maxZ = p[2];
  }
  const dx = maxX - minX, dy = maxY - minY, dz = maxZ - minZ;
  return { minX, maxX, minY, maxY, minZ, maxZ, dx, dy, dz, maxExtent: Math.max(dx, dy, dz), minExtent: Math.min(dx, dy, dz) };
}

function sigDist(a, b) {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

function vecAngleDeg(u, v) {
  const nu = Math.hypot(u[0], u[1], u[2]);
  const nv = Math.hypot(v[0], v[1], v[2]);
  if (nu < 1e-9 || nv < 1e-9) return 0;
  const dot = Math.abs((u[0] * v[0] + u[1] * v[1] + u[2] * v[2]) / (nu * nv));
  return Math.acos(Math.min(1, dot)) * (180 / Math.PI);
}

/**
 * Extract visible (lod&1, drawFlag !== 0x0000 && drawFlag !== 0xe4c0) per-group and per-submesh
 * geometry from an MHGU `.mod` buffer.
 */
export function extractModVisibleGeometry(modBuf, label = '<mod>') {
  const mod = readMod(modBuf, label);
  const h = mod.header;
  const groups = new Map();
  let oobVerts = 0;

  for (let mi = 0; mi < mod.meshes.length; mi++) {
    const m = mod.meshes[mi];
    if (!(m.lod & 1)) continue;
    if (isShadowDrawFlag(m.drawFlag)) continue;
    const matName = mod.materials[m.material] || '';
    const tris = meshTriangles(modBuf, mod, m).length;
    const pts = [];
    for (let v = m.minIndex; v <= m.maxIndex; v++) {
      const p = vertexPosition(modBuf, mod, m, v);
      pts.push(p);
      if (
        p[0] < h.bboxMin[0] - 5 || p[0] > h.bboxMax[0] + 5 ||
        p[1] < h.bboxMin[1] - 5 || p[1] > h.bboxMax[1] + 5 ||
        p[2] < h.bboxMin[2] - 5 || p[2] > h.bboxMax[2] + 5
      ) {
        oobVerts++;
      }
    }
    if (!groups.has(m.group)) {
      groups.set(m.group, {
        group: m.group,
        meshes: [],
        pts: [],
        tris: 0,
        mats: new Set(),
      });
    }
    const g = groups.get(m.group);
    g.meshes.push({
      meshIdx: mi,
      drawFlag: m.drawFlag,
      matName,
      verts: pts.length,
      tris,
      pts,
      pca: computePca3(pts),
    });
    for (const p of pts) g.pts.push(p);
    g.tris += tris;
    if (matName) g.mats.add(matName);
  }

  for (const g of groups.values()) {
    const matArr = [...g.mats];
    g.isAngry = matArr.length > 0 && matArr.every(isAngryMaterial);
    g.isEye = matArr.length > 0 && matArr.every(isEyeMaterial);
    g.bbox = computeBbox(g.pts);
    g.pca = computePca3(g.pts);
    let sideX = 'C';
    if (g.pts.length > 0) {
      if (g.bbox.minX > 5) sideX = 'L(+X)';
      else if (g.bbox.maxX < -5) sideX = 'R(-X)';
      else if (g.bbox.minX >= -5 && g.bbox.maxX > 40) sideX = 'HALF_L(+X)';
      else if (g.bbox.maxX <= 5 && g.bbox.minX < -40) sideX = 'HALF_R(-X)';
    }
    g.sideX = sideX;
  }
  return { mod, groups, oobVerts };
}

/**
 * Compute detailed 3D break-profile metrics comparing an intact vertex cloud against a stump vertex cloud.
 */
export function computeBreakProfile3D(intactPts, intactTris, stumpPts, stumpTris) {
  const iBox = computeBbox(intactPts);
  const iPca = computePca3(intactPts);
  const sBox = computeBbox(stumpPts);
  const sPca = computePca3(stumpPts);

  const hasIntact = intactPts.length > 0;
  const hasStump = stumpPts.length > 0;

  const lengthRetentionRatio = (hasIntact && hasStump && iBox.maxExtent > 1e-6)
    ? sBox.maxExtent / iBox.maxExtent
    : null;
  const pcaLengthRetentionRatio = (hasIntact && hasStump && iPca.pcaExtents[0] > 1e-6)
    ? sPca.pcaExtents[0] / iPca.pcaExtents[0]
    : null;
  const stumpMinThicknessCm = hasStump ? sBox.minExtent : null;
  const stumpPcaMinThicknessCm = hasStump ? sPca.pcaExtents[2] : null;

  let stumpShapeClass = 'NO_STUMP';
  if (hasStump) {
    if (stumpPcaMinThicknessCm < 5.0 || stumpMinThicknessCm < 2.0) stumpShapeClass = 'FLAT_SHEET_OR_CAP';
    else stumpShapeClass = 'SOLID_3D_STUMP';
  }

  const axisAngleDeg = (hasIntact && hasStump)
    ? vecAngleDeg(iPca.axes[0], sPca.axes[0])
    : null;

  // Compute removed (cut-away) vertices: intact vertices farther than 5.0 cm from every stump vertex
  let removedPts = [];
  if (hasIntact && hasStump) {
    const threshSq = 5.0 * 5.0;
    for (const ip of intactPts) {
      let minD2 = Infinity;
      for (const sp of stumpPts) {
        const dx = ip[0] - sp[0], dy = ip[1] - sp[1], dz = ip[2] - sp[2];
        const d2 = dx * dx + dy * dy + dz * dz;
        if (d2 < minD2) {
          minD2 = d2;
          if (d2 <= threshSq) break;
        }
      }
      if (minD2 > threshSq) removedPts.push(ip);
    }
  } else if (hasIntact && !hasStump) {
    removedPts = intactPts;
  }

  const rBox = computeBbox(removedPts);
  const rPca = computePca3(removedPts);

  // Estimate cut-plane obliquity relative to intact principal axis e0:
  // - For thin cap stumps (pcaExtents[2]/pcaExtents[0] < 0.35), stump's 3rd eigenvector is the cap normal.
  // - For solid 3D stumps, take the 35% of stump vertices closest to removed centroid as the cut interface
  //   and use its 3rd PCA eigenvector as the interface normal.
  let cutPlaneObliquityDeg = null;
  if (hasIntact && hasStump) {
    let normal = sPca.axes[2];
    if (sPca.pcaExtents[0] > 1e-6 && sPca.pcaExtents[2] / sPca.pcaExtents[0] >= 0.35 && removedPts.length > 0 && stumpPts.length >= 6) {
      const rc = rPca.mean;
      const ranked = stumpPts
        .map((p) => ({ p, d2: (p[0] - rc[0]) ** 2 + (p[1] - rc[1]) ** 2 + (p[2] - rc[2]) ** 2 }))
        .sort((a, b) => a.d2 - b.d2);
      const k = Math.max(4, Math.ceil(ranked.length * 0.35));
      normal = computePca3(ranked.slice(0, k).map((x) => x.p)).axes[2];
    }
    cutPlaneObliquityDeg = vecAngleDeg(normal, iPca.axes[0]);
  }

  return {
    intactVerts: intactPts.length,
    intactTris,
    iBox,
    iPca,
    stumpVerts: stumpPts.length,
    stumpTris,
    sBox,
    sPca,
    lengthRetentionRatio,
    pcaLengthRetentionRatio,
    stumpMinThicknessCm,
    stumpPcaMinThicknessCm,
    stumpShapeClass,
    axisAngleDeg,
    cutPlaneObliquityDeg,
    removedVerts: removedPts.length,
    removedFrac: hasIntact ? removedPts.length / intactPts.length : null,
    rBox,
    rPca,
  };
}

/**
 * Match a secondary dropped/prop `.mod` against all visible non-angry groups of a main `.mod`
 * using rotation-invariant 3x3 covariance PCA principal radii `sig[0..2]`.
 *
 * Evaluates both full-prop PCA and dominant-submesh PCA (handling detached props that append a
 * small cut-section cap mesh onto an exact rigid copy of the severed main submesh), while
 * guarding against spurious matches to tiny unrelated shards via vertex-count ratio bounds.
 */
export function matchSecondaryModPca(secGeom, mainGeom) {
  const secMeshes = [];
  const secPts = [];
  let secTris = 0;
  const secMats = new Set();

  for (const g of secGeom.groups.values()) {
    if (g.isAngry) continue;
    for (const m of g.meshes) {
      secMeshes.push(m);
      for (const p of m.pts) secPts.push(p);
      secTris += m.tris;
      if (m.matName) secMats.add(m.matName);
    }
  }
  const secAllPca = computePca3(secPts);
  const primaryMesh = secMeshes.slice().sort((a, b) => b.verts - a.verts)[0] || null;

  const candidates = [];
  for (const mg of mainGeom.groups.values()) {
    if (mg.isAngry || mg.pts.length === 0) continue;
    const fullErr = sigDist(secAllPca.sig, mg.pca.sig);
    const fullRatio = Math.min(secPts.length, mg.pts.length) / Math.max(secPts.length, mg.pts.length);

    // Dominant submesh comparison (prefer matching material if available in this group)
    let subErr = Infinity;
    let subMatMatched = false;
    if (primaryMesh && primaryMesh.verts >= 10) {
      for (const mm of mg.meshes) {
        const vr = Math.min(primaryMesh.verts, mm.verts) / Math.max(primaryMesh.verts, mm.verts);
        if (vr < 0.35) continue;
        const e = sigDist(primaryMesh.pca.sig, mm.pca.sig);
        const sameMat = Boolean(primaryMesh.matName && primaryMesh.matName === mm.matName);
        if (e < subErr || (Math.abs(e - subErr) < 0.05 && sameMat && !subMatMatched)) {
          subErr = e;
          subMatMatched = sameMat;
        }
      }
    }

    // Penalize implausible tiny-shard collisions (<25% vertex count ratio on full match).
    // Only allow submesh PCA to override full-group PCA when it is a genuine rigid submesh copy
    // (<=1.5 cm) OR when full-group error is already plausible (<=15 cm) and submesh improves it.
    const effectiveFullErr = fullRatio >= 0.25 ? fullErr : fullErr + 50.0;
    const subEligible = Number.isFinite(subErr) && (
      subErr <= 1.5 || (fullRatio >= 0.25 && effectiveFullErr <= 15.0 && subErr < effectiveFullErr)
    );
    const bestErr = subEligible ? Math.min(effectiveFullErr, subErr) : effectiveFullErr;
    const mode = (subEligible && subErr < effectiveFullErr) ? 'EXACT_SUBMESH' : 'FULL_GROUP';
    candidates.push({
      group: mg.group,
      bestErr,
      rawBestErr: mode === 'EXACT_SUBMESH' ? subErr : fullErr,
      mode,
      fullErr,
      subErr: Number.isFinite(subErr) ? subErr : null,
      subMatMatched,
      fullRatio,
      mg,
    });
  }

  candidates.sort((a, b) => a.bestErr - b.bestErr);
  const best = candidates[0] || null;
  const second = candidates[1] || null;
  const finalErr = best ? best.rawBestErr : null;

  let confidence = 'NO_MATCH';
  let finalMode = best ? best.mode : 'NO_MATCH';
  if (finalErr !== null) {
    if (finalErr <= 0.5) confidence = 'EXACT_COPY(<=0.5cm)';
    else if (finalErr <= 5.0) confidence = 'HIGH(<=5cm)';
    else if (finalErr <= 15.0) confidence = 'MODERATE(<=15cm)';
    else {
      confidence = 'STANDALONE_OR_COMPOSITE(>15cm)';
      finalMode = 'STANDALONE_PROP';
    }
  }

  return {
    secMeshesCount: secMeshes.length,
    secVerts: secPts.length,
    secTris,
    secMats: [...secMats],
    secAllPca,
    primaryMesh,
    best,
    second,
    finalErr,
    finalMode,
    confidence,
    oobVerts: secGeom.oobVerts,
  };
}

// ---------------------------------------------------------------------------
// Formatting helpers
// ---------------------------------------------------------------------------

const f1 = (v) => (v === null || v === undefined || !Number.isFinite(v) ? '' : v.toFixed(1));
const f2 = (v) => (v === null || v === undefined || !Number.isFinite(v) ? '' : v.toFixed(2));
const f3 = (v) => (v === null || v === undefined || !Number.isFinite(v) ? '' : v.toFixed(3));
const fmtBbox = (b) =>
  `${b.minX.toFixed(1)}..${b.maxX.toFixed(1)},${b.minY.toFixed(1)}..${b.maxY.toFixed(1)},${b.minZ.toFixed(1)}..${b.maxZ.toFixed(1)}`;
const fmtVec3 = (v, d = 2) => v.map((x) => x.toFixed(d)).join(',');

function guessSecondaryRole(modName) {
  const s = String(modName || '').toLowerCase();
  if (/_tail$/.test(s)) return 'tail';
  if (/_head$/.test(s)) return 'head_horn_jaw';
  if (/_(left|right)$/.test(s)) return 'tentacle_limb';
  if (/rubble|rocket|debris/.test(s)) return 'rubble_prop';
  return 'other';
}

// ---------------------------------------------------------------------------
// Full 94-monster extraction
// ---------------------------------------------------------------------------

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
  const kbDir = opts.kbDir || process.env.MHGU_KB_DIR || null;
  const outDir = opts.out || process.env.MHGU_KB_OUT || process.env.MHGU_KB_OUT_DIR || null;

  if (!arcDir) throw new Error('Missing arcDir: pass --arc-dir <dir> or set MHGU_ARC_DIR / MHGU_ROMFS');
  if (!kbDir) throw new Error('Missing kbDir: pass --kb-dir <dir> or set MHGU_KB_DIR');
  if (!outDir) throw new Error('Missing outDir: pass --out <dir> or set MHGU_KB_OUT');
  if (!fs.existsSync(arcDir)) throw new Error(`Missing arcDir: ${arcDir}`);
  fs.mkdirSync(outDir, { recursive: true });

  const arcFiles = fs.readdirSync(arcDir).filter((f) => /^em\d{3}_\d{2}\.arc$/i.test(f)).sort();
  const partsVisPath = path.join(kbDir, 'gu-parts-visible.tsv');
  if (!fs.existsSync(partsVisPath)) {
    throw new Error(`Missing required parts-visible table: ${partsVisPath} (pass --kb-dir)`);
  }
  const partsVisMap = loadPartsVisibleMap(partsVisPath);
  const breakPairsPath = opts.breakPairsPath || path.join(outDir, 'gu-mod-break-pairs-all.tsv');
  if (!fs.existsSync(breakPairsPath)) {
    throw new Error(`Missing required break-pairs table: ${breakPairsPath} (run build-monster-parts-kb.mjs --run first or pass --break-pairs)`);
  }
  const breakPairRows = readTsv(breakPairsPath);
  const breakPairsByEm = new Map();
  for (const r of breakPairRows) {
    const em = String(r.em || '').toLowerCase();
    if (!breakPairsByEm.has(em)) breakPairsByEm.set(em, []);
    breakPairsByEm.get(em).push(r);
  }

  // Pass 1: Collect base-species WAV stems and role suffixes for all `emNNN_00` arcs
  const baseWavStems = new Map();
  const baseRoleSuffixes = new Map();
  for (const arcFile of arcFiles) {
    const em = arcFile.replace(/\.arc$/i, '').toLowerCase();
    if (!em.endsWith('_00')) continue;
    const arcBuf = fs.readFileSync(path.join(arcDir, arcFile));
    const arc = readArc(arcBuf, arcFile);
    const stems = new Set();
    const roles = new Set();
    for (const e of arc.entries) {
      if (e.typeHash !== T_WAV_ADPCM) continue;
      if (/^sound\\se\\com\\/i.test(e.name)) continue;
      const stem = path.basename(e.name.replace(/\\/g, '/')).toLowerCase();
      stems.add(stem);
      roles.add(normalizeWavRoleSuffix(stem));
    }
    baseWavStems.set(em, stems);
    baseRoleSuffixes.set(em, roles);
  }

  const wavInventoryRows = [];
  const audioEventRows = [];
  const breakProfileRows = [];
  const droppedPcaRows = [];

  for (const arcFile of arcFiles) {
    const em = arcFile.replace(/\.arc$/i, '').toLowerCase();
    const mId = em.match(/^em(\d{3})_(\d{2})$/);
    const emNum = mId ? mId[1] : '000';
    const subNum = mId ? parseInt(mId[2], 10) : 0;
    const emid = mId ? ((subNum << 8) | parseInt(emNum, 10)) : -1;
    const isDeviant = subNum === 4 ? 1 : 0;
    const isVariant = subNum > 0 ? 1 : 0;
    const baseEm = `em${emNum}_00`;
    const baseStems = baseWavStems.get(baseEm) || new Set();
    const baseRoles = baseRoleSuffixes.get(baseEm) || new Set();

    const arcBuf = fs.readFileSync(path.join(arcDir, arcFile));
    const arc = readArc(arcBuf, arcFile);

    // -----------------------------------------------------------------------
    // A. Audio: SBKR + SRQR + MSS + PTS + LMT event slots + WAV inventory
    // -----------------------------------------------------------------------
    const sbkrByPath = new Map();
    for (const e of arc.entries.filter((x) => x.typeHash === T_SBKR)) {
      const sb = parseSbkr(inflateEntry(arcBuf, e, `${arcFile}:${e.name}`), `${arcFile}:${e.name}`);
      sbkrByPath.set(e.name.toLowerCase(), sb);
    }
    const srqrE = arc.entries.find((x) => x.typeHash === T_SRQR);
    const srqr = srqrE ? parseSrqr(inflateEntry(arcBuf, srqrE, `${arcFile}:${srqrE.name}`), `${arcFile}:${srqrE.name}`) : null;
    const orderedBanks = (srqr?.bankPaths || []).map((p) => sbkrByPath.get(p.toLowerCase()) || null);
    const reqMap = new Map((srqr?.records || []).map((r) => [r.reqId, r]));

    // Build wave -> SBKR cats & wave -> SRQR reqIds maps (enemy bank 0)
    const enemyBank = orderedBanks[0] || null;
    const waveToCats = new Map();
    if (enemyBank) {
      for (const w of enemyBank.waves) {
        const k = w.stem.toLowerCase();
        if (!waveToCats.has(k)) waveToCats.set(k, new Set());
        waveToCats.get(k).add(w.catId);
      }
    }
    const waveToReqs = new Map();
    const reqResolveCache = new Map();
    if (srqr) {
      for (const r of srqr.records) {
        const res = resolveSrqrRequest(r.reqId, reqMap, orderedBanks);
        reqResolveCache.set(r.reqId, res);
        for (const ws of res.waves) {
          const k = ws.toLowerCase();
          if (!waveToReqs.has(k)) waveToReqs.set(k, new Set());
          waveToReqs.get(k).add(r.reqId);
        }
      }
    }

    // Parse LMTs (frame counts + any non-zero LMT event slots)
    const lmtFramesByBankIdx = new Map();
    for (const le of arc.entries.filter((x) => x.typeHash === T_LMT)) {
      const lmtName = path.basename(le.name.replace(/\\/g, '/'));
      const mBank = lmtName.match(/_(\d+)$/);
      const bank = mBank ? parseInt(mBank[1], 10) : -1;
      const lmt = readLmt(inflateEntry(arcBuf, le, `${arcFile}:${le.name}`), `${arcFile}:${le.name}`);
      for (const mot of lmt.motions) {
        if (!mot) continue;
        if (bank >= 0 && !/_option$/i.test(lmtName)) {
          lmtFramesByBankIdx.set(`${bank}:${mot.index}`, mot.frameCount);
        }
        if (mot.eventSlots) {
          for (const sl of mot.eventSlots) {
            for (const ev of sl.entries) {
              if (ev.mask === 0) continue;
              audioEventRows.push({
                em, emid,
                source: 'LMT_EVENT_SLOT',
                asset_name: lmtName,
                lmt_bank: bank,
                motion_idx: mot.index,
                motion_id: bank >= 0 ? bank * 1000 + mot.index : mot.index,
                lmt_frame_count: mot.frameCount,
                frame: ev.startFrame,
                call_cmd_id: sl.slot,
                req_id: '0x' + ev.mask.toString(16),
                bone_id: -1,
                call_flags: ev.duration,
                srqr_action: 'lmt_bitmask',
                sbkr_cat_id: '',
                sbkr_key: '',
                resolved_wavs: '',
                wav_categories: '',
              });
            }
          }
        }
      }
    }

    // Parse all MSS (0x10ebe843) sound call tables
    const wavMssCallCount = new Map();
    for (const me of arc.entries.filter((x) => x.typeHash === T_MSS)) {
      const mssName = path.basename(me.name.replace(/\\/g, '/'));
      const mss = parseMss(inflateEntry(arcBuf, me, `${arcFile}:${me.name}`), `${arcFile}:${me.name}`);
      for (const seq of mss.sequences) {
        const bank = Math.floor(seq.motionId / 1000);
        const mIdx = seq.motionId % 1000;
        const lmtFc = lmtFramesByBankIdx.get(`${bank}:${mIdx}`) ?? (seq.maxFrame + 1);
        for (const fg of seq.frameGroups) {
          for (const c of fg.calls) {
            const p0 = c.params?.[0]?.value;
            const p1 = c.params?.[1]?.value;
            const p2 = c.params?.[2]?.value;
            let reqIdOut = p0 ?? '';
            let boneOut = p1 ?? -1;
            let flagsOut = p2 ?? c.callFlags;
            let action = 'cmd_other';
            let catOut = '';
            let keyOut = '';
            let resolvedWavs = [];

            if (c.soundId === 355 || c.soundId === 350) {
              const r = reqResolveCache.get(p0) || resolveSrqrRequest(p0, reqMap, orderedBanks);
              action = r.action;
              catOut = r.catId >= 0 ? r.catId : '';
              keyOut = r.key >= 0 ? r.key : '';
              resolvedWavs = r.waves;
              for (const w of resolvedWavs) {
                const k = w.toLowerCase();
                wavMssCallCount.set(k, (wavMssCallCount.get(k) || 0) + 1);
              }
              // Command 350 carries a secondary conditional reqId in params[5]
              if (c.soundId === 350 && c.params && c.params.length >= 6) {
                const altReq = c.params[5].value;
                const rAlt = reqResolveCache.get(altReq) || resolveSrqrRequest(altReq, reqMap, orderedBanks);
                for (const w of rAlt.waves) {
                  if (!resolvedWavs.includes(w)) resolvedWavs = [...resolvedWavs, w];
                  const k = w.toLowerCase();
                  wavMssCallCount.set(k, (wavMssCallCount.get(k) || 0) + 1);
                }
                reqIdOut = `${p0}|alt:${altReq}`;
              }
            } else if (c.soundId === 320) {
              action = 'cmd_320_aux';
            } else if (c.soundId === 1 || c.soundId === 256) {
              action = `cmd_${c.soundId}_ctl`;
              reqIdOut = '';
              boneOut = -1;
            }

            const cats = [...new Set(resolvedWavs.map((w) => classifyAudioWave(w)))];
            audioEventRows.push({
              em, emid,
              source: 'MSS',
              asset_name: mssName,
              lmt_bank: bank,
              motion_idx: mIdx,
              motion_id: seq.motionId,
              lmt_frame_count: lmtFc,
              frame: fg.frame,
              call_cmd_id: c.soundId,
              req_id: reqIdOut,
              bone_id: boneOut,
              call_flags: flagsOut,
              srqr_action: action,
              sbkr_cat_id: catOut,
              sbkr_key: keyOut,
              resolved_wavs: resolvedWavs.join('|'),
              wav_categories: cats.join('|'),
            });
          }
        }
      }
    }

    // Parse PTS XFS (0x4541367c) effect/shell-bound sound triggers
    const wavPtsCallCount = new Map();
    for (const pe of arc.entries.filter((x) => x.typeHash === T_PTS_XFS)) {
      const ptsName = path.basename(pe.name.replace(/\\/g, '/'));
      const recs = parsePtsXfs(inflateEntry(arcBuf, pe, `${arcFile}:${pe.name}`), `${arcFile}:${pe.name}`);
      for (const pr of recs) {
        const r = reqResolveCache.get(pr.reqNo) || resolveSrqrRequest(pr.reqNo, reqMap, orderedBanks);
        for (const w of r.waves) {
          const k = w.toLowerCase();
          wavPtsCallCount.set(k, (wavPtsCallCount.get(k) || 0) + 1);
        }
        const cats = [...new Set(r.waves.map((w) => classifyAudioWave(w)))];
        audioEventRows.push({
          em, emid,
          source: 'PTS_XFS',
          asset_name: ptsName,
          lmt_bank: -1,
          motion_idx: pr.uniqueId,
          motion_id: pr.uniqueId,
          lmt_frame_count: '',
          frame: pr.loopFrame,
          call_cmd_id: pr.eventType,
          req_id: pr.reqNo,
          bone_id: -1,
          call_flags: `eff=${pr.effectType};sub=${pr.parentSub};sh=${pr.shellType};se=${pr.seCallType}`,
          srqr_action: r.action,
          sbkr_cat_id: r.catId >= 0 ? r.catId : '',
          sbkr_key: r.key >= 0 ? r.key : '',
          resolved_wavs: r.waves.join('|'),
          wav_categories: cats.join('|'),
        });
      }
    }

    // Emit monster-specific WAV inventory (exclude shared `sound\se\com\*`)
    for (const e of arc.entries) {
      if (e.typeHash !== T_WAV_ADPCM) continue;
      if (/^sound\\se\\com\\/i.test(e.name)) continue;
      const raw = inflateEntry(arcBuf, e, `${arcFile}:${e.name}`);
      const hdr = parseAdpcmWavHeader(raw, `${arcFile}:${e.name}`);
      const normPath = e.name.replace(/\\/g, '/');
      const stem = path.basename(normPath);
      const stemLower = stem.toLowerCase();
      const mOwner = e.name.match(/sound\\se\\em\\([^\\]+)\\/i);
      const ownerDir = mOwner ? mOwner[1].toLowerCase() : 'other';
      const roleSuffix = normalizeWavRoleSuffix(stemLower);
      const exclusiveVsBase = isVariant ? (baseStems.has(stemLower) ? 0 : 1) : 0;
      let exclusiveRole = 'BASE_SPECIES';
      if (isVariant) {
        if (!exclusiveVsBase) exclusiveRole = 'INHERITED_FROM_BASE';
        else if (!baseRoles.has(roleSuffix)) exclusiveRole = 'NEW_STEM_AND_ROLE';
        else exclusiveRole = 'VARIANT_REVOICED';
      }
      const sbkrCats = waveToCats.get(stemLower);
      const srqrReqs = waveToReqs.get(stemLower);
      wavInventoryRows.push({
        em, emid,
        base_em: baseEm,
        is_deviant: isDeviant,
        is_variant: isVariant,
        wav_stem: stem,
        arc_path: e.name,
        owner_dir: ownerDir,
        category: classifyAudioWave(stem, hdr.bytes),
        sbkr_cat_ids: sbkrCats ? [...sbkrCats].sort((a, b) => a - b).join(',') : 'UNREFERENCED',
        srqr_req_ids: srqrReqs ? [...srqrReqs].sort((a, b) => a - b).join(',') : '',
        mss_call_count: wavMssCallCount.get(stemLower) || 0,
        pts_call_count: wavPtsCallCount.get(stemLower) || 0,
        exclusive_vs_base: exclusiveVsBase,
        exclusive_role_vs_base: exclusiveRole,
        bytes: hdr.bytes,
        channels: hdr.channels,
        sample_rate: hdr.sampleRate,
        sample_count: hdr.sampleCount,
        duration_sec: hdr.durationSec.toFixed(4),
        sha256_16: hdr.sha256.slice(0, 16),
      });
    }

    // -----------------------------------------------------------------------
    // B. 3D Break Profiles & Secondary Dropped MOD PCA Matching
    // -----------------------------------------------------------------------
    const modEntries = arc.entries.filter((e) => e.typeHash === T_MOD && /\\mod\\/i.test(e.name));
    const mainModE = modEntries.find((e) => new RegExp(`\\\\${em}$`, 'i').test(e.name)) || modEntries[0];
    const secondaryMods = modEntries.filter((e) => e !== mainModE);
    const mainGeom = mainModE
      ? extractModVisibleGeometry(inflateEntry(arcBuf, mainModE, `${arcFile}:${mainModE.name}`), `${arcFile}:${mainModE.name}`)
      : null;

    // Build reverse lookup: main group -> state transitions where that group turns OFF
    const emVis = partsVisMap.get(em);
    const grpTurnOffStates = new Map();
    if (emVis) {
      const states = [...emVis.keys()].sort((a, b) => a - b);
      for (let i = 0; i + 1 < states.length; i++) {
        const s0 = states[i], s1 = states[i + 1];
        const m0 = emVis.get(s0), m1 = emVis.get(s1);
        for (const g of new Set([...m0.keys(), ...m1.keys()])) {
          if ((m0.get(g) ?? -1) === 1 && (m1.get(g) ?? -1) === 0) {
            if (!grpTurnOffStates.has(g)) grpTurnOffStates.set(g, []);
            grpTurnOffStates.get(g).push(`${s0}->${s1}`);
          }
        }
      }
    }

    const collectGroupCloud = (grpIds) => {
      const pts = [];
      let tris = 0;
      const sides = new Set();
      if (!mainGeom) return { pts, tris, sideX: 'MISSING' };
      for (const gid of grpIds) {
        const g = mainGeom.groups.get(gid);
        if (!g || g.isAngry) continue;
        for (const p of g.pts) pts.push(p);
        tris += g.tris;
        if (g.pts.length > 0) sides.add(g.sideX);
      }
      return { pts, tris, sideX: sides.size === 1 ? [...sides][0] : (sides.size > 1 ? [...sides].join('|') : 'EMPTY') };
    };

    // 1) Process every row in gu-mod-break-pairs-all.tsv for this monster
    const myPairs = breakPairsByEm.get(em) || [];
    const coveredStatePairs = new Set();
    for (const bp of myPairs) {
      const s0 = Number(bp.state_from), s1 = Number(bp.state_to);
      const rawIntactGrp = Number(bp.intact_grp);
      const rawStumpGrp = bp.stump_grp !== '' ? Number(bp.stump_grp) : null;
      coveredStatePairs.add(`${s0}->${s1}`);

      let intactGrpList = [rawIntactGrp];
      let resolutionStatus = 'DIRECT_VISIBLE';
      const directInfo = mainGeom?.groups.get(rawIntactGrp);
      if (!directInfo || directInfo.pts.length === 0 || directInfo.isAngry) {
        // Resolve the visible non-angry intact group(s) turned OFF in the exact same state transition
        const m0 = emVis?.get(s0), m1 = emVis?.get(s1);
        const visOff = [];
        if (m0 && m1 && mainGeom) {
          for (const grp of new Set([...m0.keys(), ...m1.keys()])) {
            if ((m0.get(grp) ?? -1) === 1 && (m1.get(grp) ?? -1) === 0) {
              const g = mainGeom.groups.get(grp);
              if (g && !g.isAngry && !g.isEye && g.pts.length > 0) visOff.push(grp);
            }
          }
        }
        if (visOff.length > 0) {
          intactGrpList = visOff.sort((a, b) => a - b);
          resolutionStatus = 'RESOLVED_FROM_STATE_TRANSITION';
        } else {
          intactGrpList = [];
          resolutionStatus = 'SHADOW_ONLY_UNRESOLVED';
        }
      }

      const stumpGrpList = rawStumpGrp !== null ? [rawStumpGrp] : [];
      const iCloud = collectGroupCloud(intactGrpList);
      const sCloud = collectGroupCloud(stumpGrpList);
      const prof = computeBreakProfile3D(iCloud.pts, iCloud.tris, sCloud.pts, sCloud.tris);

      breakProfileRows.push({
        em, emid, is_deviant: isDeviant,
        pair_source: 'BREAK_PAIRS_TSV',
        state_from: s0, state_to: s1,
        raw_intact_grp: rawIntactGrp,
        resolved_intact_grps: intactGrpList.join('+'),
        resolution_status: resolutionStatus,
        intact_side_x: iCloud.sideX,
        intact_verts: prof.intactVerts,
        intact_tris: prof.intactTris,
        intact_bbox: prof.intactVerts ? fmtBbox(prof.iBox) : '',
        intact_max_extent_cm: prof.intactVerts ? f1(prof.iBox.maxExtent) : '',
        intact_pca_sig: prof.intactVerts ? fmtVec3(prof.iPca.sig, 2) : '',
        intact_pca_extents_cm: prof.intactVerts ? fmtVec3(prof.iPca.pcaExtents, 1) : '',
        stump_grp: rawStumpGrp ?? '',
        stump_verts: prof.stumpVerts,
        stump_tris: prof.stumpTris,
        stump_bbox: prof.stumpVerts ? fmtBbox(prof.sBox) : '',
        stump_max_extent_cm: prof.stumpVerts ? f1(prof.sBox.maxExtent) : '',
        stump_pca_sig: prof.stumpVerts ? fmtVec3(prof.sPca.sig, 2) : '',
        stump_pca_extents_cm: prof.stumpVerts ? fmtVec3(prof.sPca.pcaExtents, 1) : '',
        length_retention_ratio: f3(prof.lengthRetentionRatio),
        pca_length_retention_ratio: f3(prof.pcaLengthRetentionRatio),
        stump_min_thickness_cm: f1(prof.stumpMinThicknessCm),
        stump_pca_min_thickness_cm: f1(prof.stumpPcaMinThicknessCm),
        stump_shape_class: prof.stumpShapeClass,
        axis_angle_deg: f1(prof.axisAngleDeg),
        cut_plane_obliquity_deg: f1(prof.cutPlaneObliquityDeg),
        removed_verts: prof.removedVerts,
        removed_frac: f3(prof.removedFrac),
        removed_max_extent_cm: prof.removedVerts ? f1(prof.rBox.maxExtent) : '',
        removed_pca_sig: prof.removedVerts ? fmtVec3(prof.rPca.sig, 2) : '',
        is_half_tail: bp.is_half_tail,
        note: bp.note,
      });
    }

    // 2) Also emit pure sub-100 visible non-eye non-angry break transitions not present in gu-mod-break-pairs-all.tsv
    if (emVis && mainGeom) {
      const states = [...emVis.keys()].sort((a, b) => a - b);
      for (let i = 0; i + 1 < states.length; i++) {
        const s0 = states[i], s1 = states[i + 1];
        if (coveredStatePairs.has(`${s0}->${s1}`)) continue;
        const m0 = emVis.get(s0), m1 = emVis.get(s1);
        const visOff = [], visOn = [];
        for (const grp of new Set([...m0.keys(), ...m1.keys()])) {
          const v0 = m0.get(grp) ?? -1, v1 = m1.get(grp) ?? -1;
          const g = mainGeom.groups.get(grp);
          if (!g || g.isAngry || g.isEye || g.pts.length === 0) continue;
          if (v0 === 1 && v1 === 0) visOff.push(grp);
          if (v0 === 0 && v1 === 1) visOn.push(grp);
        }
        if (visOff.length > 0 && visOn.length > 0) {
          const iCloud = collectGroupCloud(visOff.sort((a, b) => a - b));
          const sCloud = collectGroupCloud(visOn.sort((a, b) => a - b));
          const prof = computeBreakProfile3D(iCloud.pts, iCloud.tris, sCloud.pts, sCloud.tris);
          // Skip symmetric state flips that merely swap back (keep transitions where stump has fewer or equal verts/tris, or first direction)
          if (prof.intactTris >= prof.stumpTris || visOff.every((x) => visOn.every((y) => x < y))) {
            breakProfileRows.push({
              em, emid, is_deviant: isDeviant,
              pair_source: 'VIS_STATE_SUB100',
              state_from: s0, state_to: s1,
              raw_intact_grp: visOff[0],
              resolved_intact_grps: visOff.join('+'),
              resolution_status: 'DIRECT_VISIBLE_SUB100',
              intact_side_x: iCloud.sideX,
              intact_verts: prof.intactVerts,
              intact_tris: prof.intactTris,
              intact_bbox: fmtBbox(prof.iBox),
              intact_max_extent_cm: f1(prof.iBox.maxExtent),
              intact_pca_sig: fmtVec3(prof.iPca.sig, 2),
              intact_pca_extents_cm: fmtVec3(prof.iPca.pcaExtents, 1),
              stump_grp: visOn.join('+'),
              stump_verts: prof.stumpVerts,
              stump_tris: prof.stumpTris,
              stump_bbox: fmtBbox(prof.sBox),
              stump_max_extent_cm: f1(prof.sBox.maxExtent),
              stump_pca_sig: fmtVec3(prof.sPca.sig, 2),
              stump_pca_extents_cm: fmtVec3(prof.sPca.pcaExtents, 1),
              length_retention_ratio: f3(prof.lengthRetentionRatio),
              pca_length_retention_ratio: f3(prof.pcaLengthRetentionRatio),
              stump_min_thickness_cm: f1(prof.stumpMinThicknessCm),
              stump_pca_min_thickness_cm: f1(prof.stumpPcaMinThicknessCm),
              stump_shape_class: prof.stumpShapeClass,
              axis_angle_deg: f1(prof.axisAngleDeg),
              cut_plane_obliquity_deg: f1(prof.cutPlaneObliquityDeg),
              removed_verts: prof.removedVerts,
              removed_frac: f3(prof.removedFrac),
              removed_max_extent_cm: prof.removedVerts ? f1(prof.rBox.maxExtent) : '',
              removed_pca_sig: prof.removedVerts ? fmtVec3(prof.rPca.sig, 2) : '',
              is_half_tail: 0,
              note: '',
            });
          }
        }
      }
    }

    // 3) Secondary dropped/prop MOD PCA automatic matching
    if (mainGeom) {
      for (const se of secondaryMods) {
        const secName = path.basename(se.name.replace(/\\/g, '/'));
        const secGeom = extractModVisibleGeometry(inflateEntry(arcBuf, se, `${arcFile}:${se.name}`), `${arcFile}:${secName}`);
        const match = matchSecondaryModPca(secGeom, mainGeom);
        const bestMg = match.best?.mg || null;
        const turnOff = bestMg ? (grpTurnOffStates.get(bestMg.group) || []).join(',') : '';
        droppedPcaRows.push({
          em, emid, is_deviant: isDeviant,
          sec_mod_name: secName,
          sec_role_guess: guessSecondaryRole(secName),
          sec_vis_meshes: match.secMeshesCount,
          sec_vis_verts: match.secVerts,
          sec_vis_tris: match.secTris,
          sec_oob_verts: match.oobVerts,
          sec_materials: match.secMats.join('|'),
          sec_pca_sig: fmtVec3(match.secAllPca.sig, 3),
          sec_primary_mesh_verts: match.primaryMesh ? match.primaryMesh.verts : '',
          sec_primary_mesh_mat: match.primaryMesh ? match.primaryMesh.matName : '',
          sec_primary_mesh_pca_sig: match.primaryMesh ? fmtVec3(match.primaryMesh.pca.sig, 3) : '',
          best_main_grp: bestMg ? bestMg.group : '',
          best_err_cm: f3(match.finalErr),
          match_mode: match.finalMode,
          match_confidence: match.confidence,
          full_grp_err_cm: match.best ? f3(match.best.fullErr) : '',
          submesh_err_cm: match.best?.subErr !== null && match.best?.subErr !== undefined ? f3(match.best.subErr) : '',
          second_main_grp: match.second ? match.second.group : '',
          second_err_cm: match.second ? f3(match.second.rawBestErr) : '',
          main_grp_verts: bestMg ? bestMg.pts.length : '',
          main_grp_tris: bestMg ? bestMg.tris : '',
          main_grp_side_x: bestMg ? bestMg.sideX : '',
          main_grp_z_range: bestMg ? `${bestMg.bbox.minZ.toFixed(0)}..${bestMg.bbox.maxZ.toFixed(0)}` : '',
          main_grp_pca_sig: bestMg ? fmtVec3(bestMg.pca.sig, 3) : '',
          main_grp_materials: bestMg ? [...bestMg.mats].join('|') : '',
          linked_break_state: turnOff,
        });
      }
    }
  }

  // Write all 4 TSV outputs
  const outWav = path.join(outDir, 'gu-audio-wav-inventory-all.tsv');
  const outEv = path.join(outDir, 'gu-audio-events-all.tsv');
  const outBreak = path.join(outDir, 'gu-mod-3d-break-profiles-all.tsv');
  const outPca = path.join(outDir, 'gu-dropped-mod-pca-match-all.tsv');

  writeTsv(outWav, [
    'em', 'emid', 'base_em', 'is_deviant', 'is_variant', 'wav_stem', 'arc_path', 'owner_dir', 'category',
    'sbkr_cat_ids', 'srqr_req_ids', 'mss_call_count', 'pts_call_count',
    'exclusive_vs_base', 'exclusive_role_vs_base',
    'bytes', 'channels', 'sample_rate', 'sample_count', 'duration_sec', 'sha256_16',
  ], wavInventoryRows);

  writeTsv(outEv, [
    'em', 'emid', 'source', 'asset_name', 'lmt_bank', 'motion_idx', 'motion_id', 'lmt_frame_count',
    'frame', 'call_cmd_id', 'req_id', 'bone_id', 'call_flags', 'srqr_action',
    'sbkr_cat_id', 'sbkr_key', 'resolved_wavs', 'wav_categories',
  ], audioEventRows);

  writeTsv(outBreak, [
    'em', 'emid', 'is_deviant', 'pair_source', 'state_from', 'state_to',
    'raw_intact_grp', 'resolved_intact_grps', 'resolution_status',
    'intact_side_x', 'intact_verts', 'intact_tris', 'intact_bbox', 'intact_max_extent_cm', 'intact_pca_sig', 'intact_pca_extents_cm',
    'stump_grp', 'stump_verts', 'stump_tris', 'stump_bbox', 'stump_max_extent_cm', 'stump_pca_sig', 'stump_pca_extents_cm',
    'length_retention_ratio', 'pca_length_retention_ratio',
    'stump_min_thickness_cm', 'stump_pca_min_thickness_cm', 'stump_shape_class',
    'axis_angle_deg', 'cut_plane_obliquity_deg',
    'removed_verts', 'removed_frac', 'removed_max_extent_cm', 'removed_pca_sig',
    'is_half_tail', 'note',
  ], breakProfileRows);

  writeTsv(outPca, [
    'em', 'emid', 'is_deviant', 'sec_mod_name', 'sec_role_guess',
    'sec_vis_meshes', 'sec_vis_verts', 'sec_vis_tris', 'sec_oob_verts', 'sec_materials',
    'sec_pca_sig', 'sec_primary_mesh_verts', 'sec_primary_mesh_mat', 'sec_primary_mesh_pca_sig',
    'best_main_grp', 'best_err_cm', 'match_mode', 'match_confidence',
    'full_grp_err_cm', 'submesh_err_cm', 'second_main_grp', 'second_err_cm',
    'main_grp_verts', 'main_grp_tris', 'main_grp_side_x', 'main_grp_z_range',
    'main_grp_pca_sig', 'main_grp_materials', 'linked_break_state',
  ], droppedPcaRows);

  console.log(`EXTRACTED ${arcFiles.length} monsters -> ${outDir}`);
  for (const [label, filePath, count] of [
    ['gu-audio-wav-inventory-all.tsv', outWav, wavInventoryRows.length],
    ['gu-audio-events-all.tsv', outEv, audioEventRows.length],
    ['gu-mod-3d-break-profiles-all.tsv', outBreak, breakProfileRows.length],
    ['gu-dropped-mod-pca-match-all.tsv', outPca, droppedPcaRows.length],
  ]) {
    const buf = fs.readFileSync(filePath);
    console.log(`  ${label}: rows=${count}, bytes=${buf.length}, sha256=${sha256Hex(buf)}`);
  }
}

// ---------------------------------------------------------------------------
// Synthetic zero-asset positive & negative control self-test (--selftest)
// ---------------------------------------------------------------------------

function makeSyntheticSbkr(bankId, categories, waves) {
  const head = Buffer.alloc(20 + categories.length * 12, 0);
  head.write('SBKR', 0, 'latin1');
  head.writeUInt32LE(4, 4);
  head.writeUInt32LE(categories.length, 8);
  head.writeUInt32LE(waves.length, 12);
  head.writeUInt32LE(bankId, 16);
  for (let i = 0; i < categories.length; i++) {
    const o = 20 + i * 12;
    head.writeUInt16LE(categories[i].catId, o);
    head.writeUInt16LE(0x0800 | ((categories[i].count << 1) & 0x7ff), o + 2);
    head.writeUInt32LE(categories[i].startIdx, o + 4);
  }
  const chunks = [head];
  for (const w of waves) {
    const str = Buffer.from(w.path + '\0', 'latin1');
    const meta = Buffer.alloc(SBKR_WAVE_META_SIZE, 0);
    meta.writeUInt32LE(T_WAV_ADPCM, 0);
    meta[0x4b] = w.key;
    meta[0x4c] = w.keyMin ?? w.key;
    meta[0x4d] = w.keyMax ?? w.key;
    chunks.push(str, meta);
  }
  const footer = Buffer.alloc(bankId * 8, 0);
  for (let i = 0; i < bankId; i++) {
    footer.writeFloatLE(0.75, i * 8);
    footer[i * 8 + 4] = i & 0xff;
    footer[i * 8 + 5] = 0xcd;
  }
  chunks.push(footer);
  return Buffer.concat(chunks);
}

function makeSyntheticSrqr(records, bankPaths) {
  const strOff = SRQR_HEADER_SIZE + records.length * SRQR_RECORD_SIZE;
  const strBuf = Buffer.from(bankPaths.map((p) => p + '\0').join(''), 'latin1');
  const endOff = strOff + strBuf.length;
  const buf = Buffer.alloc(endOff, 0);
  buf.write('SRQR', 0, 'latin1');
  buf.writeUInt32LE(5, 4);
  buf.writeUInt32LE(records.length, 8);
  buf.writeUInt32LE(strOff, 0x20);
  buf.writeUInt32LE(endOff, 0x24);
  for (let i = 0; i < records.length; i++) {
    const r = records[i];
    const o = SRQR_HEADER_SIZE + i * SRQR_RECORD_SIZE;
    buf.writeUInt16LE(r.reqId, o + 0x00);
    buf[o + 0x02] = r.key;
    buf[o + 0x03] = 0x7f;
    buf.writeUInt32LE(r.actionMode ?? 1, o + 0x08);
    buf.writeUInt16LE(r.chainNext ?? 0xffff, o + 0x1c);
    buf.writeUInt16LE(r.catId, o + 0x1e);
  }
  strBuf.copy(buf, strOff);
  return buf;
}

function runSelftest() {
  let pass = 0;
  const assert = (cond, msg) => {
    if (!cond) throw new Error(`SELFTEST FAIL: ${msg}`);
    pass++;
  };

  // 1. ADPCM WAV header positive + negative controls (header + payload bounds)
  const wav = Buffer.alloc(0x68 + 1600, 0);
  wav.writeUInt32LE(2, 0x00);
  wav[0x04] = 1;
  wav.writeUInt32LE(1600, 0x08);
  wav.writeFloatLE(1.5, 0x0c);
  wav.writeUInt32LE(24000, 0x60);
  wav.writeUInt32LE(16000, 0x64);
  const pw = parseAdpcmWavHeader(wav, 'synth_wav');
  assert(pw.channels === 1 && pw.sampleRate === 16000 && pw.sampleCount === 24000 && Math.abs(pw.durationSec - 1.5) < 1e-6, 'ADPCM header positive decode');
  let negWav = false;
  try { parseAdpcmWavHeader(wav.subarray(0, 32), 'neg_wav'); } catch { negWav = true; }
  assert(negWav, 'ADPCM negative control rejects header truncation');
  let negWavPayload = false;
  try { parseAdpcmWavHeader(wav.subarray(0, 0x80), 'neg_wav_payload'); } catch { negWavPayload = true; }
  assert(negWavPayload, 'ADPCM negative control rejects truncated ADPCM payload');

  // 2. SBKR v4 + SRQR v5 + chained & stop-command resolution + negative controls
  const sbEnemy = parseSbkr(makeSyntheticSbkr(
    4,
    [{ catId: 0, startIdx: 0, count: 1 }, { catId: 10, startIdx: 1, count: 2 }],
    [
      { path: 'sound\\se\\em\\synth_00\\wav\\synth_se_fs', key: 1 },
      { path: 'sound\\se\\em\\synth_04\\wav\\synth_04_vo_horn_broken', key: 8 },
      { path: 'sound\\se\\em\\synth_04\\wav\\synth_04_vo_roar', key: 9 },
    ],
  ), 'synth_sbkr_enemy');
  const sbCom = parseSbkr(makeSyntheticSbkr(
    10,
    [{ catId: 0, startIdx: 0, count: 1 }],
    [{ path: 'sound\\se\\com\\wav\\com_dummy', key: 0 }],
  ), 'synth_sbkr_com');
  assert(sbEnemy.waves.length === 3 && sbEnemy.waves[1].catId === 10 && sbEnemy.waves[1].keyMin === 8, 'SBKR v4 parse');
  let negSbkr = false;
  try { parseSbkr(Buffer.from('BAD!' + '0'.repeat(64)), 'neg_sbkr'); } catch { negSbkr = true; }
  assert(negSbkr, 'SBKR negative control rejects bad magic');
  const sbkrRaw = makeSyntheticSbkr(4, [{ catId: 0, startIdx: 0, count: 1 }], [{ path: 'sound\\se\\em\\s\\w', key: 1 }]);
  let negSbkrTrail = false;
  try { parseSbkr(Buffer.concat([sbkrRaw, Buffer.alloc(8)]), 'neg_sbkr_trail'); } catch { negSbkrTrail = true; }
  assert(negSbkrTrail, 'SBKR negative control rejects trailing bytes');

  const srqrBuf = makeSyntheticSrqr([
    { reqId: 0, key: 0, actionMode: 2, catId: 0 }, // stop command must NOT match com_dummy!
    { reqId: 1, key: 1, actionMode: 1, catId: 0 },
    { reqId: 108, key: 8, actionMode: 1, catId: 10, chainNext: 109 },
    { reqId: 109, key: 9, actionMode: 1, catId: 10 },
    { reqId: 9999, key: 127, actionMode: 1, catId: 0 },
  ], ['sound\\se\\em\\synth_04\\snd_synth_04', 'sound\\se\\com\\snd_com_qst']);
  const srqr = parseSrqr(srqrBuf, 'synth_srqr');
  const reqMap = new Map(srqr.records.map((r) => [r.reqId, r]));
  const r108 = resolveSrqrRequest(108, reqMap, [sbEnemy, sbCom]);
  assert(r108.action === 'play' && r108.waves.join(',') === 'synth_04_vo_horn_broken,synth_04_vo_roar', 'SRQR chained resolution to SBKR');
  const rStop = resolveSrqrRequest(0, reqMap, [sbEnemy, sbCom]);
  assert(rStop.action === 'stop_cat' && rStop.waves.length === 0, 'SRQR stop-command does not spill into common bank');
  const rStopAll = resolveSrqrRequest(9999, reqMap, [sbEnemy, sbCom]);
  assert(rStopAll.action === 'stop_all' && rStopAll.waves.length === 0, 'SRQR 9999 stop_all');
  let negSrqr = false;
  try { parseSrqr(srqrBuf.subarray(0, 60), 'neg_srqr'); } catch { negSrqr = true; }
  assert(negSrqr, 'SRQR negative control rejects truncated buffer');

  // 3. PTS XFS v16.2 schema-decoded positive + negative controls
  const makeSynthPtsXfs = () => {
    const names = ['mpArray', 'mEffectType', 'mUniqueID', 'mReqNo', 'mLoopFrame'];
    const classTableBytes = 8; // 2 classes
    const cls0Off = classTableBytes; // 1 prop
    const cls1Off = cls0Off + 8 + 40; // 4 props
    let nameCur = cls1Off + 8 + 4 * 40;
    const nameOffs = {};
    for (const n of names) { nameOffs[n] = nameCur; nameCur += n.length + 1; }
    const schema = Buffer.alloc(nameCur, 0);
    schema.writeUInt32LE(cls0Off, 0);
    schema.writeUInt32LE(cls1Off, 4);
    schema.writeUInt32LE(0x11111111, cls0Off); schema.writeUInt32LE(1, cls0Off + 4);
    const writeProp = (o, nm, type, attr, sz) => {
      schema.writeUInt32LE(nameOffs[nm], o); schema[o + 4] = type; schema[o + 5] = attr; schema.writeUInt16LE(sz, o + 6);
    };
    writeProp(cls0Off + 8, 'mpArray', 0x02, 0xa0, 4);
    schema.writeUInt32LE(0x38d872db, cls1Off); schema.writeUInt32LE(4, cls1Off + 4);
    writeProp(cls1Off + 8 + 0 * 40, 'mEffectType', 0x04, 0, 1);
    writeProp(cls1Off + 8 + 1 * 40, 'mUniqueID', 0x05, 0, 2);
    writeProp(cls1Off + 8 + 2 * 40, 'mReqNo', 0x05, 0, 2);
    writeProp(cls1Off + 8 + 3 * 40, 'mLoopFrame', 0x04, 0, 1);
    for (const n of names) schema.write(n + '\0', nameOffs[n], 'latin1');
    // item body: 4 (byteSize) + (4+1) + (4+2) + (4+2) + (4+1) = 26 B
    const itemBody = Buffer.alloc(26, 0);
    itemBody.writeUInt32LE(26, 0);
    let p = 4;
    itemBody.writeUInt32LE(1, p); itemBody[p + 4] = 2; p += 5;
    itemBody.writeUInt32LE(1, p); itemBody.writeUInt16LE(777, p + 4); p += 6;
    itemBody.writeUInt32LE(1, p); itemBody.writeUInt16LE(108, p + 4); p += 6;
    itemBody.writeUInt32LE(1, p); itemBody[p + 4] = 30;
    const itemHdr = Buffer.alloc(4); itemHdr.writeUInt32LE((1 << 16) | (1 << 1) | 1, 0);
    const rootBody = Buffer.alloc(4 + 4 + 4 + itemBody.length, 0);
    rootBody.writeUInt32LE(rootBody.length, 0);
    rootBody.writeUInt32LE(1, 4); // mpArray count=1
    itemHdr.copy(rootBody, 8); itemBody.copy(rootBody, 12);
    const rootHdr = Buffer.alloc(4); rootHdr.writeUInt32LE((0 << 16) | (0 << 1) | 1, 0);
    const hdr = Buffer.alloc(0x18, 0);
    hdr.write('XFS\0', 0, 'latin1');
    hdr.writeUInt16LE(0x10, 4); hdr.writeUInt16LE(2, 6);
    hdr.writeUInt32LE(2, 8); hdr.writeUInt32LE(2, 16); hdr.writeUInt32LE(schema.length, 20);
    return Buffer.concat([hdr, schema, rootHdr, rootBody]);
  };
  const ptsBuf = makeSynthPtsXfs();
  const ptsRecs = parsePtsXfs(ptsBuf, 'synth_pts');
  assert(ptsRecs.length === 1 && ptsRecs[0].effectType === 2 && ptsRecs[0].uniqueId === 777 && ptsRecs[0].reqNo === 108 && ptsRecs[0].loopFrame === 30, 'PTS XFS schema record parse');
  let negPts = false;
  try { parsePtsXfs(Buffer.from('NOPE0000000000000000000000000000'), 'neg_pts'); } catch { negPts = true; }
  assert(negPts, 'PTS XFS negative control rejects non-XFS');
  const badPtsVer = Buffer.from(ptsBuf); badPtsVer.writeUInt16LE(999, 4);
  let negPtsVer = false;
  try { parsePtsXfs(badPtsVer, 'neg_pts_ver'); } catch { negPtsVer = true; }
  assert(negPtsVer, 'PTS XFS negative control rejects bad major version');

  // 4. MSS integration via serializeMss + parseMss
  const lut = new Array(512).fill(0xffff);
  lut[0] = 0;
  const mssBuf = serializeMss({
    slotCount: 256,
    motionToSeq: lut,
    sequences: [{
      motionId: 4050,
      maxFrame: 228,
      flags: -1,
      frameGroups: [{
        frame: 13,
        calls: [{
          soundId: 355,
          callFlags: 0,
          args: [3, 6, 3],
          params: [{ code: 3, width: 2, value: 108 }, { code: 6, width: 2, value: 4 }, { code: 3, width: 2, value: 2 }],
        }],
      }],
    }],
  });
  const parsedMss = parseMss(mssBuf, 'synth_mss');
  assert(parsedMss.sequences[0].motionId === 4050 && parsedMss.sequences[0].frameGroups[0].frame === 13 && parsedMss.sequences[0].frameGroups[0].calls[0].params[0].value === 108, 'MSS roundtrip decode');

  // 5. Audio classifier positive checks
  assert(classifyAudioWave('em999_04_vo_horn_broken') === 'vo_horn_broken', 'classify vo_horn_broken');
  assert(classifyAudioWave('em999_04_vo_hoeru') === 'vo_roar', 'classify vo_roar');
  assert(classifyAudioWave('em999_se_fs') === 'se_fs', 'classify se_fs');
  assert(classifyAudioWave('em999_fly_wing') === 'se_wing', 'classify se_wing');
  assert(classifyAudioWave('em999_04_vf_poison_jet') === 'shell_snd', 'classify shell_snd');

  // 6. Rotation-invariant PCA + 3D break profile (solid 3D stump vs flat sheet)
  const intactBox = [];
  for (let x = 0; x <= 20; x += 5) {
    for (let y = 0; y <= 10; y += 5) {
      for (let z = 0; z <= 100; z += 10) intactBox.push([x, y, z]);
    }
  }
  // Apply exact 3D rotation around arbitrary axis + translation
  const th = 1.13, ph = 0.72;
  const rotPt = ([x, y, z]) => {
    const x1 = x * Math.cos(th) - z * Math.sin(th), z1 = x * Math.sin(th) + z * Math.cos(th);
    const y2 = y * Math.cos(ph) - z1 * Math.sin(ph), z2 = y * Math.sin(ph) + z1 * Math.cos(ph);
    return [x1 + 312.5, y2 - 87.2, z2 + 44.1];
  };
  const pOrig = computePca3(intactBox);
  const pRot = computePca3(intactBox.map(rotPt));
  assert(sigDist(pOrig.sig, pRot.sig) < 1e-6, 'PCA sig[0..2] strictly invariant under 3D rigid rotation + translation');

  // Solid 3D stump (40% of intact length kept, 20x10x40 cm)
  const solidStump = intactBox.filter((p) => p[2] <= 40);
  const profSolid = computeBreakProfile3D(intactBox, 100, solidStump, 40);
  assert(
    Math.abs(profSolid.lengthRetentionRatio - 0.4) < 1e-6 &&
    profSolid.stumpShapeClass === 'SOLID_3D_STUMP' &&
    profSolid.removedVerts > 0 &&
    Math.abs(profSolid.removedFrac - 0.545) < 0.02,
    '3D solid stump retention ratio & removed-part partition',
  );
  // Flat sheet negative control (z=40 only -> 0 cm thickness)
  const flatSheet = intactBox.filter((p) => p[2] === 40);
  const profFlat = computeBreakProfile3D(intactBox, 100, flatSheet, 12);
  assert(profFlat.stumpShapeClass === 'FLAT_SHEET_OR_CAP' && profFlat.stumpPcaMinThicknessCm < 0.01, 'Flat sheet negative control detected as FLAT_SHEET_OR_CAP');

  // 7. Secondary MOD PCA matching with extra cut-cap submesh + shadow/angry exclusion + standalone negative control
  const capMeshPts = [[0, 0, 0], [10, 0, 0], [10, 5, 0], [0, 5, 0], [5, 2.5, 0]];
  const fakeMain = {
    oobVerts: 0,
    groups: new Map([
      [102, { group: 102, isAngry: false, isEye: false, sideX: 'L(+X)', pts: intactBox.map(([x, y, z]) => [x * 0.5, y * 1.5, z * 0.6]), tris: 40, mats: new Set(['mat_body']), bbox: computeBbox(intactBox), pca: computePca3(intactBox.map(([x, y, z]) => [x * 0.5, y * 1.5, z * 0.6])), meshes: [{ matName: 'mat_body', verts: intactBox.length, tris: 40, pts: [], pca: computePca3(intactBox.map(([x, y, z]) => [x * 0.5, y * 1.5, z * 0.6])) }] }],
      [103, { group: 103, isAngry: false, isEye: false, sideX: 'R(-X)', pts: intactBox, tris: 60, mats: new Set(['mat_body']), bbox: computeBbox(intactBox), pca: pOrig, meshes: [{ matName: 'mat_body', verts: intactBox.length, tris: 60, pts: intactBox, pca: pOrig }] }],
      [33, { group: 33, isAngry: true, isEye: false, sideX: 'R(-X)', pts: intactBox, tris: 60, mats: new Set(['XfB_0__m50_angry']), bbox: computeBbox(intactBox), pca: pOrig, meshes: [{ matName: 'XfB_0__m50_angry', verts: intactBox.length, tris: 60, pts: intactBox, pca: pOrig }] }],
    ]),
  };
  const rotIntact = intactBox.map(rotPt);
  const fakeSec = {
    oobVerts: 0,
    groups: new Map([
      [0, {
        group: 0, isAngry: false, isEye: false,
        meshes: [
          { matName: 'mat_body', verts: rotIntact.length, tris: 60, pts: rotIntact, pca: computePca3(rotIntact) },
          { matName: 'mat_cap', verts: capMeshPts.length, tris: 4, pts: capMeshPts, pca: computePca3(capMeshPts) },
        ],
      }],
    ]),
  };
  const mHit = matchSecondaryModPca(fakeSec, fakeMain);
  assert(mHit.best?.group === 103 && mHit.finalErr < 1e-4 && mHit.finalMode === 'EXACT_SUBMESH', 'PCA matcher hits grp 103 (<0.0001 cm) ignoring angry overlay grp 33 and extra cap submesh');

  const hugeStandalone = intactBox.map(([x, y, z]) => [x * 10, y * 10, z * 10]);
  const fakeStandalone = {
    oobVerts: 0,
    groups: new Map([
      [0, { group: 0, isAngry: false, isEye: false, meshes: [{ matName: 'mat_rubble', verts: hugeStandalone.length, tris: 60, pts: hugeStandalone, pca: computePca3(hugeStandalone) }] }],
    ]),
  };
  const mNeg = matchSecondaryModPca(fakeStandalone, fakeMain);
  assert(mNeg.finalMode === 'STANDALONE_PROP' && mNeg.finalErr > 15, 'Standalone prop negative control classified as STANDALONE_PROP');

  console.log(`SELFTEST PASSED (${pass}/${pass} checks, EXIT=0)`);
}

const USAGE_TEXT =
  'Usage:\n' +
  '  node MHGU/tools/mhgu/build-monster-audio-geom-kb.mjs --selftest\n' +
  '  node MHGU/tools/mhgu/build-monster-audio-geom-kb.mjs --run [--arc-dir <dir>] [--kb-dir <dir>] [--out <dir>] [--break-pairs <tsv>]\n' +
  '  Env: MHGU_ARC_DIR or MHGU_ROMFS, MHGU_KB_DIR, MHGU_KB_OUT (or MHGU_KB_OUT_DIR)';

function main(argv) {
  const opts = { selftest: false, run: false, arcDir: null, kbDir: null, out: null, breakPairsPath: null };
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
    else if (a === '--kb-dir') { opts.kbDir = nextVal(a, i); i++; }
    else if (a === '--out' || a === '--out-dir') { opts.out = nextVal(a, i); i++; }
    else if (a === '--break-pairs') { opts.breakPairsPath = nextVal(a, i); i++; }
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
    const kbDir = opts.kbDir || process.env.MHGU_KB_DIR || null;
    const out = opts.out || process.env.MHGU_KB_OUT || process.env.MHGU_KB_OUT_DIR || null;
    if (!arcDir || !kbDir || !out) {
      console.error(`ERROR: --run requires --arc-dir (or MHGU_ROMFS), --kb-dir (or MHGU_KB_DIR), and --out (or MHGU_KB_OUT).\n${USAGE_TEXT}`);
      process.exit(2);
    }
    runExtraction({
      arcDir,
      kbDir,
      out,
      breakPairsPath: opts.breakPairsPath,
    });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { main(process.argv.slice(2)); } catch (e) { console.error(e.stack || e.message); process.exit(1); }
}
