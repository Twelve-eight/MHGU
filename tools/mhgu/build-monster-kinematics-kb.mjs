#!/usr/bin/env node
// SPDX-License-Identifier: MIT
/**
 * build-monster-kinematics-kb.mjs
 *
 * Clean-room MHGU binary skeleton & LMT root-kinematics extractor (MIT, zero embedded game data)
 * for MHRS independent content-mod offline knowledge bases.
 *
 * Reads directly from the user's local MHGU ROMFS large-monster `emNNN_VV.arc` containers
 * (all 94 large monsters, excluding `ems*`) to produce two verified TSV tables:
 *   1. gu-mod-skeleton-all.tsv        — Complete 3D skeleton hierarchy, functional bone IDs (`fn_id`),
 *                                       role hints, FK/unquantized-invBind cross-verified rest world
 *                                       positions (cm), bone lengths, child counts, and tree depths.
 *   2. gu-lmt-root-kinematics-all.tsv — Full-motion 60fps root translation, world Cog/Root vertical
 *                                       envelope, gimbal-lock-free SO(3) world-Y yaw kinematics,
 *                                       airborne/turning flags, and track codec coverage across all
 *                                       large-monster LMT v0x43 motions.
 *
 * Usage:
 *   node MHGU/tools/mhgu/build-monster-kinematics-kb.mjs --selftest
 *   node MHGU/tools/mhgu/build-monster-kinematics-kb.mjs --run [--arc-dir <dir>] [--out <dir>] [--jobs <n>] [--report-stats]
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { readArc, inflateEntry } from './arc.mjs';
import { readMod } from './mod.mjs';
import { readLmt, trackKeys } from './lmt.mjs';

export const TYPE_MOD = 0x58a15856;
export const TYPE_LMT = 0x76820d81;
export const LMT_NATIVE_FPS = 60; // MHGU LMT advances 2 LMT frames per 30 Hz tick (60 LMT frames/s)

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

const RAD2DEG = 180 / Math.PI;
const BONE_RECORD_SIZE = 24;
const MAT4_SIZE = 64;
const REMAP_SIZE = 256;

// ---------------------------------------------------------------------------
// Generic math & matrix helpers (row-vector 4x4 convention matching MT Framework)
// ---------------------------------------------------------------------------

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function tsvEscape(v) {
  return String(v ?? '').replace(/[\t\r\n]+/g, ' ');
}

function fmt2(v) {
  return Math.abs(v) < 0.005 ? '0.00' : v.toFixed(2);
}

export function formatTsv(headers, rows) {
  const out = [headers.map(tsvEscape).join('\t')];
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    out.push(headers.map((h) => tsvEscape(r[h])).join('\t'));
  }
  return out.join('\n') + '\n';
}

export function readMat4(buf, offset) {
  const m = new Float64Array(16);
  for (let i = 0; i < 16; i++) {
    const v = buf.readFloatLE(offset + i * 4);
    if (!Number.isFinite(v)) throw new Error(`Non-finite float in 4x4 matrix at offset 0x${offset.toString(16)}[${i}]`);
    m[i] = v;
  }
  return m;
}

export function mulMat4Row(a, b) {
  const r = new Float64Array(16);
  for (let i = 0; i < 4; i++) {
    const ai0 = a[i * 4], ai1 = a[i * 4 + 1], ai2 = a[i * 4 + 2], ai3 = a[i * 4 + 3];
    for (let j = 0; j < 4; j++) {
      r[i * 4 + j] = ai0 * b[j] + ai1 * b[4 + j] + ai2 * b[8 + j] + ai3 * b[12 + j];
    }
  }
  return r;
}

export function invMat4(m) {
  const a = [
    [m[0], m[1], m[2], m[3], 1, 0, 0, 0],
    [m[4], m[5], m[6], m[7], 0, 1, 0, 0],
    [m[8], m[9], m[10], m[11], 0, 0, 1, 0],
    [m[12], m[13], m[14], m[15], 0, 0, 0, 1],
  ];
  for (let col = 0; col < 4; col++) {
    let piv = col;
    let maxAbs = Math.abs(a[col][col]);
    for (let r = col + 1; r < 4; r++) {
      const v = Math.abs(a[r][col]);
      if (v > maxAbs) { maxAbs = v; piv = r; }
    }
    if (maxAbs < 1e-12) return null;
    if (piv !== col) { const tmp = a[col]; a[col] = a[piv]; a[piv] = tmp; }
    const diag = a[col][col];
    for (let j = 0; j < 8; j++) a[col][j] /= diag;
    for (let r = 0; r < 4; r++) {
      if (r === col) continue;
      const factor = a[r][col];
      if (factor === 0) continue;
      for (let j = 0; j < 8; j++) a[r][j] -= factor * a[col][j];
    }
  }
  const out = new Float64Array(16);
  for (let i = 0; i < 4; i++) {
    for (let j = 0; j < 4; j++) out[i * 4 + j] = a[i][j + 4];
  }
  return out;
}

// Quaternion helpers ([x, y, z, w], Hamilton right-handed active rotation)
export function qnorm(q) {
  const n = Math.hypot(q[0], q[1], q[2], q[3]);
  if (!Number.isFinite(n) || n < 1e-12) return [0, 0, 0, 1];
  return [q[0] / n, q[1] / n, q[2] / n, q[3] / n];
}

export function qmul(a, b) {
  return [
    a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
    a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
    a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
    a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
  ];
}

export function qconj(q) {
  return [-q[0], -q[1], -q[2], q[3]];
}

export function qrot(q, v) {
  const qx = q[0], qy = q[1], qz = q[2], qw = q[3];
  const vx = v[0], vy = v[1], vz = v[2];
  const tx = 2 * (qy * vz - qz * vy);
  const ty = 2 * (qz * vx - qx * vz);
  const tz = 2 * (qx * vy - qy * vx);
  return [
    vx + qw * tx + (qy * tz - qz * ty),
    vy + qw * ty + (qz * tx - qx * tz),
    vz + qw * tz + (qx * ty - qy * tx),
  ];
}

function slerpInto(a, b, t, out) {
  let bx = b[0], by = b[1], bz = b[2], bw = b[3];
  let d = a[0] * bx + a[1] * by + a[2] * bz + a[3] * bw;
  if (d < 0) { bx = -bx; by = -by; bz = -bz; bw = -bw; d = -d; }
  if (d > 0.9995) {
    const rx = a[0] + (bx - a[0]) * t;
    const ry = a[1] + (by - a[1]) * t;
    const rz = a[2] + (bz - a[2]) * t;
    const rw = a[3] + (bw - a[3]) * t;
    const inv = 1 / (Math.hypot(rx, ry, rz, rw) || 1);
    out[0] = rx * inv; out[1] = ry * inv; out[2] = rz * inv; out[3] = rw * inv;
    return;
  }
  const th = Math.acos(Math.min(1, d));
  const invS = 1 / Math.sin(th);
  const s0 = Math.sin((1 - t) * th) * invS;
  const s1 = Math.sin(t * th) * invS;
  out[0] = s0 * a[0] + s1 * bx;
  out[1] = s0 * a[1] + s1 * by;
  out[2] = s0 * a[2] + s1 * bz;
  out[3] = s0 * a[3] + s1 * bw;
}

// ---------------------------------------------------------------------------
// 1. MOD v212 Skeleton Parser, Matrix Cross-Verification & Role Classification
// ---------------------------------------------------------------------------

/**
 * Deterministic functional bone role hint from MHGU `fn_id`, hierarchy lineage,
 * mirror symmetry, and rest-pose 3D coordinates (zero monster-specific hardcoding).
 */
export function classifyBoneRoleHint(bone, allBones, worldPos) {
  const id = bone.fnId;
  const x = worldPos[bone.idx][0];
  const y = worldPos[bone.idx][1];
  const z = worldPos[bone.idx][2];
  const side = x > 5 ? 'L' : (x < -5 ? 'R' : 'C');

  if (id === 0) return 'root_cog';
  if (id === 1) return 'spine_pelvis';
  if (id === 2) return 'spine_chest';
  if (id === 3) return 'head';
  if (id === 4) return 'jaw_chin';
  if (id === 5) return 'tongue_mouth';
  if (id >= 100 && id <= 109) return `neck_${id - 100}`;
  if (id >= 140 && id <= 149) return `tail_${id - 140}`;
  if (id >= 60 && id <= 69) return `L_wing_or_fore_distal_${id - 60}`;
  if (id >= 70 && id <= 79) return `R_wing_or_fore_distal_${id - 70}`;
  if (id >= 80 && id <= 89) return `L_foot_toe_${id - 80}`;
  if (id >= 90 && id <= 99) return `R_foot_toe_${id - 90}`;
  if (id >= 40 && id <= 49) return `L_sub_limb_${id - 40}`;
  if (id >= 50 && id <= 59) return `R_sub_limb_${id - 50}`;
  if (id >= 130 && id <= 139) {
    // Trace ancestor to distinguish cranial horn/ear/crest vs dorsal/shell/body appendage
    let p = bone.parentIdx;
    while (p >= 0) {
      const pid = allBones[p].fnId;
      if (pid === 3 || pid === 4) return `${side}_head_horn_or_crest_${id}`;
      if (pid >= 140 && pid <= 149) return `${side}_tail_aux_${id}`;
      p = allBones[p].parentIdx;
    }
    return `${side}_dorsal_or_aux_${id}`;
  }
  if (id >= 150 && id <= 179) return `${side}_extra_appendage_${id}`;
  if (id >= 200 && id <= 229) {
    let p = bone.parentIdx;
    while (p >= 0) {
      const pid = allBones[p].fnId;
      if (pid === 3 || pid === 4) return `${side}_head_attach_${id}`;
      if (pid >= 6 && pid <= 14) return `${side}_wing_or_arm_attach_${id}`;
      p = allBones[p].parentIdx;
    }
    return `${side}_bust_or_aux_${id}`;
  }
  if (id >= 240 && id <= 254) return `${side}_prop_or_fx_attach_${id}`;

  // Core limb IDs 6..39: classify by ancestor chain (attached under spine_chest=2 vs root/pelvis=0/1) and 3D extent
  let underChest = false;
  let underHead = false;
  let p = bone.parentIdx;
  while (p >= 0) {
    const pid = allBones[p].fnId;
    if (pid === 3 || pid === 4) { underHead = true; break; }
    if (pid === 2) { underChest = true; break; }
    p = allBones[p].parentIdx;
  }
  if (underHead) return `${side}_head_part_${id}`;
  if (underChest) {
    if (Math.abs(x) > 150 && y > -80) return `${side}_wing_or_arm_outer_${id}`;
    return `${side}_arm_or_wing_${id}`;
  }
  if (y < -40 || z < 20) return `${side}_leg_hind_${id}`;
  return `${side}_limb_or_torso_${id}`;
}

/**
 * Strictly parse an MHGU MOD v212 main skeleton:
 *  - 24 B bone records @ `boneOffset`
 *  - `boneCount x 64 B` local 4x4 rest matrices @ `boneOffset + boneCount * 24`
 *  - `boneCount x 64 B` pre-combined `M_unquant * W_invBind` 4x4 matrices @ `locBase + boneCount * 64`
 *  - 256 B `fn_id -> bone_idx` remap table @ `invBase + boneCount * 64`
 *
 * Cross-verifies FK world transforms against `inv(M_unquant^-1 * invM_raw)` on every bone
 * (fail-closed: rejects NaN, invalid parent cycles/indices, remap mismatch, or >0.05 cm divergence).
 */
export function parseModSkeleton(modBuf, label = '<mod>') {
  if (!Buffer.isBuffer(modBuf)) modBuf = Buffer.from(modBuf);
  const mod = readMod(modBuf, label);
  const h = mod.header;
  const gn = h.boneCount;
  if (gn === 0) throw new Error(`${label}: MOD has 0 bones`);

  const locBase = h.boneOffset + gn * BONE_RECORD_SIZE;
  const invBase = locBase + gn * MAT4_SIZE;
  const remapBase = invBase + gn * MAT4_SIZE;
  if (remapBase + REMAP_SIZE > modBuf.length) {
    throw new Error(`${label}: skeleton tables end at 0x${(remapBase + REMAP_SIZE).toString(16)} > EOF (${modBuf.length} B)`);
  }

  const remap = new Uint8Array(REMAP_SIZE);
  for (let k = 0; k < REMAP_SIZE; k++) remap[k] = modBuf[remapBase + k];

  // Unquantization matrix M_unquant (maps normalized 16-bit vertex cube [0,1]^3 into model world cm)
  const quantSpan = Math.max(h.bboxMax[0], h.bboxMax[1], h.bboxMax[2]) - Math.min(h.bboxMin[0], h.bboxMin[1], h.bboxMin[2]);
  if (!Number.isFinite(quantSpan) || quantSpan <= 0) {
    throw new Error(`${label}: invalid header bbox quantSpan=${quantSpan}`);
  }
  const mUnquant = new Float64Array([
    quantSpan, 0, 0, 0,
    0, quantSpan, 0, 0,
    0, 0, quantSpan, 0,
    h.bboxMin[0], h.bboxMin[1], h.bboxMin[2], 1,
  ]);
  const mUnquantInv = invMat4(mUnquant);
  if (!mUnquantInv) throw new Error(`${label}: singular M_unquant`);

  // Validate tree structure, child_count, depth, and 256B remap bijection
  const childCount = new Int32Array(gn);
  const depth = new Int32Array(gn).fill(-1);
  const rawBones = new Array(gn);

  for (let i = 0; i < gn; i++) {
    const b = mod.bones[i];
    const parentIdx = b.parent === 255 ? -1 : b.parent;
    if (parentIdx >= gn || parentIdx === i) {
      throw new Error(`${label}: bone[${i}] has invalid parentIdx=${parentIdx} (boneCount=${gn})`);
    }
    if (parentIdx >= 0) childCount[parentIdx]++;
    if (b.id === 255) {
      throw new Error(`${label}: bone[${i}] has sentinel fn_id=255`);
    }
    if (remap[b.id] !== i) {
      throw new Error(`${label}: 256B remap mismatch for bone[${i}] fn_id=${b.id} (remap[${b.id}]=${remap[b.id]})`);
    }
    if (!Number.isFinite(b.length) || b.offset.some((v) => !Number.isFinite(v))) {
      throw new Error(`${label}: non-finite bone length/offset at bone[${i}]`);
    }
    rawBones[i] = {
      idx: i,
      parentIdx,
      fnId: b.id,
      mirrorIdx: b.mirror,
      lengthCm: b.length,
      offset: b.offset,
    };
  }

  // Topological evaluation (handles arbitrary parent ordering, fails closed on cycles)
  const worldMats = new Array(gn).fill(null);
  const localMats = new Array(gn);
  const invRawMats = new Array(gn);
  const worldPos = new Array(gn);
  const visiting = new Uint8Array(gn);

  for (let i = 0; i < gn; i++) {
    localMats[i] = readMat4(modBuf, locBase + i * MAT4_SIZE);
    invRawMats[i] = readMat4(modBuf, invBase + i * MAT4_SIZE);
    // Verify bone record offset matches local matrix translation row
    for (let c = 0; c < 3; c++) {
      if (Math.abs(localMats[i][12 + c] - rawBones[i].offset[c]) > 0.05) {
        throw new Error(`${label}: bone[${i}] offset[${c}]=${rawBones[i].offset[c]} != localMat[${12 + c}]=${localMats[i][12 + c]}`);
      }
    }
  }

  function resolveWorld(i) {
    if (worldMats[i]) return worldMats[i];
    if (visiting[i]) throw new Error(`${label}: cycle detected in skeleton hierarchy at bone[${i}]`);
    visiting[i] = 1;
    const p = rawBones[i].parentIdx;
    if (p < 0) {
      worldMats[i] = localMats[i];
      depth[i] = 0;
    } else {
      const pw = resolveWorld(p);
      worldMats[i] = mulMat4Row(localMats[i], pw);
      depth[i] = depth[p] + 1;
    }
    visiting[i] = 0;
    return worldMats[i];
  }

  let maxPosCrossErrCm = 0;
  let maxMatCrossErr = 0;
  let maxBboxOvershootCm = 0;
  let nonIdentLocalRotCount = 0;

  for (let i = 0; i < gn; i++) {
    const W = resolveWorld(i);
    const wx = W[12], wy = W[13], wz = W[14];
    if (!Number.isFinite(wx) || !Number.isFinite(wy) || !Number.isFinite(wz)) {
      throw new Error(`${label}: NaN/Inf world coordinate at bone[${i}]`);
    }
    worldPos[i] = [wx, wy, wz];

    // Check non-identity local rotation
    let rotErr = 0;
    for (let r = 0; r < 3; r++) {
      for (let c = 0; c < 3; c++) {
        rotErr = Math.max(rotErr, Math.abs(localMats[i][r * 4 + c] - (r === c ? 1 : 0)));
      }
    }
    if (rotErr > 1e-3) nonIdentLocalRotCount++;
    rawBones[i].hasNonIdentLocalRot = rotErr > 1e-3;
    rawBones[i].localRotErr = rotErr;

    // Cross-verify against unquantized invBind matrix: invBindPure = M_unquant^-1 * invM_raw
    const invBindPure = mulMat4Row(mUnquantInv, invRawMats[i]);
    const wFromInv = invMat4(invBindPure);
    if (!wFromInv) throw new Error(`${label}: singular invBind matrix at bone[${i}]`);
    const posErr = Math.hypot(wx - wFromInv[12], wy - wFromInv[13], wz - wFromInv[14]);
    if (posErr > maxPosCrossErrCm) maxPosCrossErrCm = posErr;
    if (posErr > 0.05) {
      throw new Error(`${label}: FK vs unquantized-invBind position mismatch at bone[${i}]: err=${posErr.toFixed(4)} cm`);
    }
    const wInv = invMat4(W);
    const expectedInvRaw = mulMat4Row(mUnquant, wInv);
    for (let k = 0; k < 16; k++) {
      const e = Math.abs(expectedInvRaw[k] - invRawMats[i][k]);
      if (e > maxMatCrossErr) maxMatCrossErr = e;
    }

    // Bbox scale sanity
    const over = Math.max(
      h.bboxMin[0] - wx, wx - h.bboxMax[0],
      h.bboxMin[1] - wy, wy - h.bboxMax[1],
      h.bboxMin[2] - wz, wz - h.bboxMax[2],
      0,
    );
    if (over > maxBboxOvershootCm) maxBboxOvershootCm = over;
  }

  const bones = rawBones.map((b, i) => ({
    bone_idx: i,
    parent_idx: b.parentIdx,
    fn_id: b.fnId,
    mirror_idx: b.mirrorIdx,
    bone_role_hint: classifyBoneRoleHint(b, rawBones, worldPos),
    rest_x_cm: worldPos[i][0],
    rest_y_cm: worldPos[i][1],
    rest_z_cm: worldPos[i][2],
    bone_len_cm: b.lengthCm,
    child_count: childCount[i],
    depth: depth[i],
    hasNonIdentLocalRot: b.hasNonIdentLocalRot,
    localMat: localMats[i],
  }));

  return {
    header: h,
    boneCount: gn,
    remap,
    bones,
    stats: {
      maxPosCrossErrCm,
      maxMatCrossErr,
      maxBboxOvershootCm,
      nonIdentLocalRotCount,
    },
  };
}

// ---------------------------------------------------------------------------
// 2. Complete LMT v0x43 Track Decoder (Types 1, 2, 3, 4, 5, 6, 7, 11, 12, 13, 14, 15)
// ---------------------------------------------------------------------------

/**
 * Decode any MHGU LMT v0x43 track into `{ frame: number, value: number[4] }[]`,
 * or `null` if the buffer type is unsupported or malformed.
 *
 * Extends `lmt.mjs` `trackKeys()` with:
 *  - Types 0/1/2 (keyLen=0, ARM32 0xafea70/0xafea84): keyless constant `track.ref`.
 *  - Type 3 (keyLen=16, ARM32 0xb00160/0xafea98): raw `{ f32 x, f32 y, f32 z, u32 delta }`, no bounds block.
 *  - Type 13 (keyLen=4, ARM32 0xb001b8/0xaff69c): single-axis Z/W 14-bit quantized quaternion with bounds + normalization.
 */
export function decodeLmtTrack(buf, track) {
  // Reject unknown codec type IDs even when byteSize === 0 (codec table 0x179110c has 22 entries: 0..21)
  if (!Number.isInteger(track.type) || track.type < 0 || track.type > 21) return null;
  // Types 0/1/2 (and any valid zero-byteSize constant track) read directly from track.ref
  if (track.byteSize === 0) {
    return [{ frame: 0, value: track.ref.slice() }];
  }

  // Type 3: 16 B per key = 3 x f32 (x, y, z) + u32 frame delta (ARM32 0xb00160 / 0xafea98)
  if (track.type === 3) {
    if (track.keyOffset < 0 || track.byteSize % 16 !== 0 || track.keyOffset + track.byteSize > buf.length) return null;
    const nk = track.byteSize / 16;
    const keys = new Array(nk);
    let frame = 0;
    for (let k = 0; k < nk; k++) {
      const o = track.keyOffset + k * 16;
      const x = buf.readFloatLE(o);
      const y = buf.readFloatLE(o + 4);
      const z = buf.readFloatLE(o + 8);
      const delta = buf.readUInt32LE(o + 12);
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return null;
      keys[k] = { frame, value: [x, y, z, 0] };
      frame += delta;
    }
    return keys;
  }

  // Type 13: 4 B per key = 14-bit z + 14-bit w + 4-bit frame delta, normalized with bounds (ARM32 0xb001b8 / 0xaff69c)
  if (track.type === 13) {
    if (track.keyOffset < 0 || track.byteSize % 4 !== 0 || track.keyOffset + track.byteSize > buf.length) return null;
    if (track.boundsOffset <= 0 || track.boundsOffset + 32 > buf.length) return null;
    const a2 = buf.readFloatLE(track.boundsOffset + 8);
    const a3 = buf.readFloatLE(track.boundsOffset + 12);
    const b0 = buf.readFloatLE(track.boundsOffset + 16);
    const b1 = buf.readFloatLE(track.boundsOffset + 20);
    const b2 = buf.readFloatLE(track.boundsOffset + 24);
    const b3 = buf.readFloatLE(track.boundsOffset + 28);
    const nk = track.byteSize / 4;
    const keys = new Array(nk);
    let frame = 0;
    for (let k = 0; k < nk; k++) {
      const w = buf.readUInt32LE(track.keyOffset + k * 4);
      const zr = w & 0x3fff;
      const wr = (w >>> 14) & 0x3fff;
      const delta = w >>> 28;
      const qz = b2 + (a2 * (zr - 8)) / 16368;
      const qw = b3 + (a3 * (wr - 8)) / 16368;
      const inv = 1 / (Math.hypot(b0, b1, qz, qw) || 1);
      keys[k] = { frame, value: [b0 * inv, b1 * inv, qz * inv, qw * inv] };
      frame += delta;
    }
    return keys;
  }

  // Delegate verified codecs {4, 5, 6, 7, 11, 12, 14, 15} to canonical `lmt.mjs` (never leak raw RangeError)
  try {
    return trackKeys(buf, track);
  } catch {
    return null;
  }
}

// Fast advancing cursor sampler for monotonic f = 0..frameCount-1
function makeTrackSampler(keys, isRot) {
  const n = keys.length;
  let k = 0;
  const tmp = [0, 0, 0, 1];
  return function sampleAt(f) {
    if (n === 1 || f <= keys[0].frame) return keys[0].value;
    if (f >= keys[n - 1].frame) return keys[n - 1].value;
    while (k + 1 < n && keys[k + 1].frame < f) k++;
    const a = keys[k];
    const b = keys[k + 1];
    if (!b || b.frame === a.frame) return a.value;
    const t = (f - a.frame) / (b.frame - a.frame);
    if (isRot) {
      slerpInto(a.value, b.value, t, tmp);
      return tmp;
    }
    tmp[0] = a.value[0] + (b.value[0] - a.value[0]) * t;
    tmp[1] = a.value[1] + (b.value[1] - a.value[1]) * t;
    tmp[2] = a.value[2] + (b.value[2] - a.value[2]) * t;
    tmp[3] = 0;
    return tmp;
  };
}

/**
 * Parse bank identifier from an LMT leaf filename.
 * Standard bank LMTs `emNNN_VV_<bank>` return `{ bank: number, globalMotId: bank * 256 + motIdx }`.
 * Non-bank LMTs (`*_option`, etc.) return `{ bank: 'option' (or suffix), globalMotId: 'option' }`.
 */
export function parseLmtBankLabel(lmtLeaf) {
  const m = /^ems?\d{3}_\d{2}_(\d+)$/i.exec(lmtLeaf);
  if (m) return { bank: Number(m[1]), isNumericBank: true };
  const ms = /^ems?\d{3}_\d{2}_(.+)$/i.exec(lmtLeaf);
  return { bank: ms ? ms[1] : lmtLeaf, isNumericBank: false };
}

/**
 * Read signed loopFrame (`i32` @ `entryOff + 0x0C`) for every motion slot in an LMT v0x43 buffer.
 */
export function readLmtLoopFrames(buf) {
  const count = buf.readUInt16LE(6);
  const loops = new Int32Array(count).fill(-1);
  for (let i = 0; i < count; i++) {
    const e = buf.readUInt32LE(8 + 4 * i);
    if (e && e + 0x10 <= buf.length) loops[i] = buf.readInt32LE(e + 0x0c);
  }
  return loops;
}

/**
 * Compute full per-frame 60fps root & world-Cog kinematics envelope for one LMT motion.
 *
 * Conventions (verified on all 94 large monsters):
 *  - Root translation (`bone=255, usage=4`) + root rotation (`bone=255, usage=3`) drive world
 *    entity displacement (`net_dx_cm, net_dy_cm, net_dz_cm, net_horiz_cm, path_len_cm, peak_speed_cm_s`).
 *  - World vertical envelope (`max_y_cm, min_y_cm`) = `rT_y(f) + cT_y(f)`, combining root vertical
 *    flight arcs (`bone=255, usage=4`) with Cog height (`bone=0, usage=1`).
 *  - World body orientation `Q_world(f) = rQ(f) * cQ(f)` (root rotation * Cog rotation);
 *    yaw metrics (`net_yaw_deg, total_abs_yaw_deg, max_yaw_rate_deg_s`) integrate the vertical
 *    component `omega_y` of `dq = Q(f) * conj(Q(f-1))`, eliminating pitch-90 gimbal-lock artifacts
 *    during backflips/somersaults.
 */
export function computeMotionKinematics(lmtBuf, motion, loopFrame, standYCm = 0, codecStats = null) {
  const fc = Math.max(1, motion.frameCount);
  let tRootT = null;
  let tRootQ = null;
  let tCogT = null;
  let tCogQ = null;
  const unsupportedSet = new Set();
  let deltaMismatchCount = 0;

  for (let ti = 0; ti < motion.tracks.length; ti++) {
    const t = motion.tracks[ti];
    const keys = decodeLmtTrack(lmtBuf, t);
    if (codecStats) {
      codecStats.totalTracks++;
      const prev = codecStats.byType.get(t.type) || { total: 0, keyed: 0, constant: 0, decoded: 0, unsupported: 0 };
      prev.total++;
      if (t.byteSize > 0) prev.keyed++; else prev.constant++;
      if (keys !== null) prev.decoded++; else prev.unsupported++;
      codecStats.byType.set(t.type, prev);
    }
    if (keys === null) {
      unsupportedSet.add(t.type);
      continue;
    }
    if (t.byteSize > 0 && fc > 1 && keys[keys.length - 1].frame !== fc - 1) {
      deltaMismatchCount++;
    }
    if (t.bone === 255) {
      if (t.usage === 4 && !tRootT) tRootT = { track: t, keys };
      else if (t.usage === 3 && !tRootQ) tRootQ = { track: t, keys };
    } else if (t.bone === 0) {
      if (t.usage === 1 && !tCogT) tCogT = { track: t, keys };
      else if (t.usage === 0 && !tCogQ) tCogQ = { track: t, keys };
    }
  }

  const rootTActive = Boolean(
    tRootT && (
      tRootT.track.byteSize > 0 ||
      Math.hypot(tRootT.track.ref[0], tRootT.track.ref[1], tRootT.track.ref[2]) > 1e-3
    ),
  );
  const rootQActive = Boolean(
    tRootQ && (
      tRootQ.track.byteSize > 0 ||
      Math.hypot(tRootQ.track.ref[0], tRootQ.track.ref[1], tRootQ.track.ref[2]) > 1e-3
    ),
  );
  const hasRootTrack = (rootTActive || rootQActive) ? 1 : 0;

  const sRootT = tRootT ? makeTrackSampler(tRootT.keys, false) : null;
  const sRootQ = tRootQ ? makeTrackSampler(tRootQ.keys, true) : null;
  const sCogT = tCogT ? makeTrackSampler(tCogT.keys, false) : null;
  const sCogQ = tCogQ ? makeTrackSampler(tCogQ.keys, true) : null;

  let wx = 0, wy = 0, wz = 0;
  let prevRx = 0, prevRy = 0, prevRz = 0;
  let pathLen = 0;
  let peakSpeed = 0;

  let minY = Infinity, maxY = -Infinity;
  let minRootY = Infinity, maxRootY = -Infinity;
  let y0 = 0;

  let prevQx = 0, prevQy = 0, prevQz = 0, prevQw = 1;
  let hasPrevQ = false;
  let netYawDeg = 0;
  let totalAbsYawDeg = 0;
  let maxYawRateDegS = 0;

  for (let f = 0; f < fc; f++) {
    let rx = 0, ry = 0, rz = 0;
    if (sRootT) {
      const rv = sRootT(f);
      rx = rv[0]; ry = rv[1]; rz = rv[2];
    }
    let rqx = 0, rqy = 0, rqz = 0, rqw = 1;
    if (sRootQ) {
      const qv = sRootQ(f);
      const inv = 1 / (Math.hypot(qv[0], qv[1], qv[2], qv[3]) || 1);
      rqx = qv[0] * inv; rqy = qv[1] * inv; rqz = qv[2] * inv; rqw = qv[3] * inv;
    }

    if (f === 0) {
      prevRx = rx; prevRy = ry; prevRz = rz;
    } else {
      const drx = rx - prevRx;
      const dry = ry - prevRy;
      const drz = rz - prevRz;
      let stepX = drx, stepY = dry, stepZ = drz;
      if (rootQActive) {
        const rot = qrot([rqx, rqy, rqz, rqw], [drx, dry, drz]);
        stepX = rot[0]; stepY = rot[1]; stepZ = rot[2];
      }
      wx += stepX; wy += stepY; wz += stepZ;
      const stepDist = Math.hypot(stepX, stepY, stepZ);
      pathLen += stepDist;
      const spd = stepDist * LMT_NATIVE_FPS;
      if (spd > peakSpeed) peakSpeed = spd;
      prevRx = rx; prevRy = ry; prevRz = rz;
    }

    if (ry < minRootY) minRootY = ry;
    if (ry > maxRootY) maxRootY = ry;

    const cy = sCogT ? sCogT(f)[1] : 0;
    const worldY = ry + cy;
    if (f === 0) y0 = worldY;
    if (worldY < minY) minY = worldY;
    if (worldY > maxY) maxY = worldY;

    // World body orientation Q(f) = rQ(f) * cQ(f)
    let qx = rqx, qy = rqy, qz = rqz, qw = rqw;
    if (sCogQ) {
      const cv = sCogQ(f);
      const cinv = 1 / (Math.hypot(cv[0], cv[1], cv[2], cv[3]) || 1);
      const cx = cv[0] * cinv, cyq = cv[1] * cinv, cz = cv[2] * cinv, cw = cv[3] * cinv;
      if (rootQActive) {
        const m = qmul([rqx, rqy, rqz, rqw], [cx, cyq, cz, cw]);
        const minv = 1 / (Math.hypot(m[0], m[1], m[2], m[3]) || 1);
        qx = m[0] * minv; qy = m[1] * minv; qz = m[2] * minv; qw = m[3] * minv;
      } else {
        qx = cx; qy = cyq; qz = cz; qw = cw;
      }
    }

    if (hasPrevQ) {
      // dq = Q(f) * conj(Q(f-1)) in world coordinates
      let dqx = qw * (-prevQx) + qx * prevQw + qy * (-prevQz) - qz * (-prevQy);
      let dqy = qw * (-prevQy) - qx * (-prevQz) + qy * prevQw + qz * (-prevQx);
      let dqz = qw * (-prevQz) + qx * (-prevQy) - qy * (-prevQx) + qz * prevQw;
      let dqw = qw * prevQw - qx * (-prevQx) - qy * (-prevQy) - qz * (-prevQz);
      if (dqw < 0) { dqx = -dqx; dqy = -dqy; dqz = -dqz; dqw = -dqw; }
      const s = Math.hypot(dqx, dqy, dqz);
      if (s > 1e-9) {
        const theta = 2 * Math.atan2(s, dqw);
        const dyawDeg = (theta * (dqy / s)) * RAD2DEG;
        netYawDeg += dyawDeg;
        const absDy = Math.abs(dyawDeg);
        totalAbsYawDeg += absDy;
        const rate = absDy * LMT_NATIVE_FPS;
        if (rate > maxYawRateDegS) maxYawRateDegS = rate;
      }
    }
    prevQx = qx; prevQy = qy; prevQz = qz; prevQw = qw;
    hasPrevQ = true;
  }

  if (!Number.isFinite(minY)) { minY = 0; maxY = 0; }
  if (!Number.isFinite(minRootY)) { minRootY = 0; maxRootY = 0; }

  const netHoriz = Math.hypot(wx, wz);

  // Airborne classification:
  //  (a) Root-track vertical ascent/flight altitude >= 80 cm;
  //  (b) World Cog height exceeds monster's standing baseline by >= 80 cm;
  //  (c) Flying-frame local-zero clip (|y0| <= 60 cm on a standing monster >= 100 cm) climbing >= 80 cm.
  const isAirborne = (
    (maxRootY >= 80 || (maxRootY - minRootY) >= 80) ||
    (standYCm > 0 ? (maxY - standYCm >= 80) : (maxY >= 80)) ||
    (standYCm >= 100 && Math.abs(y0) <= 60 && (maxY - y0) >= 80)
  ) ? 1 : 0;

  const isTurning = (Math.abs(netYawDeg) >= 30 || totalAbsYawDeg >= 60) ? 1 : 0;

  const unsupStr = unsupportedSet.size > 0
    ? [...unsupportedSet].sort((a, b) => a - b).join(',')
    : 'none';

  return {
    frame_count: fc,
    loop_frame: loopFrame,
    has_root_track: hasRootTrack,
    net_dx_cm: wx,
    net_dy_cm: wy,
    net_dz_cm: wz,
    net_horiz_cm: netHoriz,
    path_len_cm: pathLen,
    peak_speed_cm_s: peakSpeed,
    max_y_cm: maxY,
    min_y_cm: minY,
    net_yaw_deg: netYawDeg,
    total_abs_yaw_deg: totalAbsYawDeg,
    max_yaw_rate_deg_s: maxYawRateDegS,
    is_airborne: isAirborne,
    is_turning: isTurning,
    track_count: motion.tracks.length,
    unsupported_buf_types: unsupStr,
    deltaMismatchCount,
  };
}

// ---------------------------------------------------------------------------
// 3. Per-Monster ARC Worker Routine
// ---------------------------------------------------------------------------

function estimateStandingCogY(lmtPayloads) {
  const ys = [];
  for (const item of lmtPayloads) {
    if (item.bank !== 0) continue;
    for (const m of item.lmt.motions) {
      if (!m) continue;
      const tCogT = m.tracks.find((t) => t.bone === 0 && t.usage === 1);
      if (!tCogT) continue;
      const keys = decodeLmtTrack(item.buf, tCogT);
      if (!keys || keys.length === 0) continue;
      const y0 = keys[0].value[1];
      if (Number.isFinite(y0) && y0 > 20 && y0 < 1500) ys.push(y0);
    }
  }
  if (ys.length === 0) return 0;
  ys.sort((a, b) => a - b);
  return ys[ys.length >> 1];
}

function processMonsterChunk(arcDir, arcFiles) {
  const skelRows = [];
  const kinRows = [];
  const monsterMeta = [];
  const codecStats = { totalTracks: 0, byType: new Map() };
  let totalLmts = 0;
  let totalDeltaMismatches = 0;
  let maxPosCrossErrCm = 0;
  let maxMatCrossErr = 0;
  let maxBboxOvershootCm = 0;
  let nonIdentLocalRotCount = 0;

  for (const arcFile of arcFiles) {
    const em = arcFile.replace(/\.arc$/i, '').toLowerCase();
    const arcBuf = fs.readFileSync(path.join(arcDir, arcFile));
    const arc = readArc(arcBuf, arcFile);

    // 1. Main MOD skeleton
    const modEntries = arc.entries.filter((e) => e.typeHash === TYPE_MOD && /\\mod\\/i.test(e.name));
    const mainModE = modEntries.find((e) => new RegExp(`\\\\${em}$`, 'i').test(e.name)) || modEntries[0];
    if (!mainModE) throw new Error(`${arcFile}: no main MOD entry found`);
    const modBuf = inflateEntry(arcBuf, mainModE, `${arcFile}:${mainModE.name}`);
    const skel = parseModSkeleton(modBuf, `${arcFile}:${mainModE.name}`);
    if (skel.bones[0].fn_id !== 0) {
      throw new Error(`${arcFile}: bone[0].fn_id=${skel.bones[0].fn_id} != 0`);
    }

    maxPosCrossErrCm = Math.max(maxPosCrossErrCm, skel.stats.maxPosCrossErrCm);
    maxMatCrossErr = Math.max(maxMatCrossErr, skel.stats.maxMatCrossErr);
    maxBboxOvershootCm = Math.max(maxBboxOvershootCm, skel.stats.maxBboxOvershootCm);
    nonIdentLocalRotCount += skel.stats.nonIdentLocalRotCount;

    for (const b of skel.bones) {
      skelRows.push({
        em,
        bone_idx: b.bone_idx,
        parent_idx: b.parent_idx,
        fn_id: b.fn_id,
        bone_role_hint: b.bone_role_hint,
        rest_x_cm: fmt2(b.rest_x_cm),
        rest_y_cm: fmt2(b.rest_y_cm),
        rest_z_cm: fmt2(b.rest_z_cm),
        bone_len_cm: fmt2(b.bone_len_cm),
        child_count: b.child_count,
        depth: b.depth,
      });
    }

    // 2. All LMTs in archive
    const lmtEntries = arc.entries.filter((e) => e.typeHash === TYPE_LMT);
    const lmtPayloads = [];
    for (const le of lmtEntries) {
      totalLmts++;
      const leaf = path.posix.basename(le.name.replace(/\\/g, '/')).toLowerCase();
      const { bank, isNumericBank } = parseLmtBankLabel(leaf);
      const buf = inflateEntry(arcBuf, le, `${arcFile}:${le.name}`);
      const lmt = readLmt(buf, `${arcFile}:${le.name}`);
      const loops = readLmtLoopFrames(buf);
      lmtPayloads.push({ leaf, bank, isNumericBank, buf, lmt, loops });
    }

    // Sort LMTs deterministically: numeric banks ascending, then non-numeric suffix alphabetically
    lmtPayloads.sort((a, b) => {
      if (a.isNumericBank && b.isNumericBank) return a.bank - b.bank || a.leaf.localeCompare(b.leaf);
      if (a.isNumericBank) return -1;
      if (b.isNumericBank) return 1;
      return a.leaf.localeCompare(b.leaf);
    });

    const standYCm = estimateStandingCogY(lmtPayloads);

    let motCountEm = 0;
    for (const item of lmtPayloads) {
      const { bank, isNumericBank, buf, lmt, loops } = item;
      for (let mi = 0; mi < lmt.motions.length; mi++) {
        const m = lmt.motions[mi];
        if (!m) continue;
        motCountEm++;
        const k = computeMotionKinematics(buf, m, loops[mi], standYCm, codecStats);
        totalDeltaMismatches += k.deltaMismatchCount;
        kinRows.push({
          em,
          bank,
          mot_idx: mi,
          global_mot_id: isNumericBank ? bank * 256 + mi : 'option',
          frame_count: k.frame_count,
          loop_frame: k.loop_frame,
          has_root_track: k.has_root_track,
          net_dx_cm: fmt2(k.net_dx_cm),
          net_dy_cm: fmt2(k.net_dy_cm),
          net_dz_cm: fmt2(k.net_dz_cm),
          net_horiz_cm: fmt2(k.net_horiz_cm),
          path_len_cm: fmt2(k.path_len_cm),
          peak_speed_cm_s: fmt2(k.peak_speed_cm_s),
          max_y_cm: fmt2(k.max_y_cm),
          min_y_cm: fmt2(k.min_y_cm),
          net_yaw_deg: fmt2(k.net_yaw_deg),
          total_abs_yaw_deg: fmt2(k.total_abs_yaw_deg),
          max_yaw_rate_deg_s: fmt2(k.max_yaw_rate_deg_s),
          is_airborne: k.is_airborne,
          is_turning: k.is_turning,
          track_count: k.track_count,
          unsupported_buf_types: k.unsupported_buf_types,
        });
      }
    }

    // Collect compact anatomical metrics for Deviant vs base comparison
    let tailLenCm = 0;
    let maxAbsX = 0;
    let headZ = -Infinity, headY = 0;
    let shoulderY = -Infinity;
    for (const b of skel.bones) {
      if (b.fn_id >= 140 && b.fn_id <= 149) tailLenCm += b.bone_len_cm;
      if (Math.abs(b.rest_x_cm) > maxAbsX) maxAbsX = Math.abs(b.rest_x_cm);
      if (b.fn_id === 3) { headZ = b.rest_z_cm; headY = b.rest_y_cm; }
      if (b.fn_id === 2) shoulderY = b.rest_y_cm;
    }
    const bbox = {
      dx: skel.header.bboxMax[0] - skel.header.bboxMin[0],
      dy: skel.header.bboxMax[1] - skel.header.bboxMin[1],
      dz: skel.header.bboxMax[2] - skel.header.bboxMin[2],
      minY: skel.header.bboxMin[1],
      maxY: skel.header.bboxMax[1],
    };
    monsterMeta.push({
      em,
      boneCount: skel.boneCount,
      standYCm: +standYCm.toFixed(1),
      tailLenCm: +tailLenCm.toFixed(1),
      wingspanOrWidthCm: +(maxAbsX * 2).toFixed(1),
      headZCm: Number.isFinite(headZ) ? +headZ.toFixed(1) : 0,
      headYCm: +headY.toFixed(1),
      shoulderYCm: Number.isFinite(shoulderY) ? +shoulderY.toFixed(1) : 0,
      bbox,
      nonIdentLocalRotCount: skel.stats.nonIdentLocalRotCount,
      motCount: motCountEm,
      boneSignature: skel.bones.map((b) => ({
        idx: b.bone_idx,
        fn: b.fn_id,
        p: b.parent_idx,
        x: +b.rest_x_cm.toFixed(2),
        y: +b.rest_y_cm.toFixed(2),
        z: +b.rest_z_cm.toFixed(2),
        len: +b.bone_len_cm.toFixed(2),
        nonIdent: b.hasNonIdentLocalRot,
      })),
    });
  }

  return {
    skelRows,
    kinRows,
    monsterMeta,
    totalLmts,
    totalDeltaMismatches,
    maxPosCrossErrCm,
    maxMatCrossErr,
    maxBboxOvershootCm,
    nonIdentLocalRotCount,
    codecStats: {
      totalTracks: codecStats.totalTracks,
      byType: [...codecStats.byType.entries()],
    },
  };
}

// Worker entrypoint
if (!isMainThread && workerData && workerData.__kinematicsWorker) {
  const res = processMonsterChunk(workerData.arcDir, workerData.arcFiles);
  parentPort.postMessage(res);
}

// ---------------------------------------------------------------------------
// 4. Main Multi-Core Runner (--run)
// ---------------------------------------------------------------------------

const SKEL_HEADERS = [
  'em', 'bone_idx', 'parent_idx', 'fn_id', 'bone_role_hint',
  'rest_x_cm', 'rest_y_cm', 'rest_z_cm', 'bone_len_cm', 'child_count', 'depth',
];

const KIN_HEADERS = [
  'em', 'bank', 'mot_idx', 'global_mot_id', 'frame_count', 'loop_frame', 'has_root_track',
  'net_dx_cm', 'net_dy_cm', 'net_dz_cm', 'net_horiz_cm', 'path_len_cm', 'peak_speed_cm_s',
  'max_y_cm', 'min_y_cm', 'net_yaw_deg', 'total_abs_yaw_deg', 'max_yaw_rate_deg_s',
  'is_airborne', 'is_turning', 'track_count', 'unsupported_buf_types',
];

export async function runExtraction({
  arcDir = resolveEnemyArcDirFromEnv(),
  outDir = process.env.MHGU_KB_OUT || process.env.MHGU_KB_OUT_DIR || null,
  jobs = Math.min(Math.max(1, os.cpus().length), 8),
  reportStats = false,
} = {}) {
  const t0 = Date.now();
  if (!arcDir) throw new Error('Missing arcDir: pass --arc-dir <dir> or set MHGU_ARC_DIR / MHGU_ROMFS');
  if (!outDir) throw new Error('Missing outDir: pass --out <dir> or set MHGU_KB_OUT');
  if (!fs.existsSync(arcDir)) throw new Error(`Missing arc directory: ${arcDir}`);
  fs.mkdirSync(outDir, { recursive: true });

  const arcFiles = fs.readdirSync(arcDir)
    .filter((f) => /^em\d{3}_\d{2}\.arc$/i.test(f))
    .sort();
  if (arcFiles.length === 0) throw new Error(`No large-monster emNNN_VV.arc files found in ${arcDir}`);

  const workerCount = Math.min(Math.max(1, jobs), arcFiles.length);
  let results;
  if (workerCount === 1) {
    results = [processMonsterChunk(arcDir, arcFiles)];
  } else {
    // Partition contiguously so final concatenation preserves exact sorted `em` order
    const chunks = [];
    const baseSize = Math.floor(arcFiles.length / workerCount);
    let rem = arcFiles.length % workerCount;
    let cursor = 0;
    for (let w = 0; w < workerCount; w++) {
      const sz = baseSize + (rem > 0 ? 1 : 0);
      if (rem > 0) rem--;
      chunks.push(arcFiles.slice(cursor, cursor + sz));
      cursor += sz;
    }
    const selfPath = fileURLToPath(import.meta.url);
    results = await Promise.all(
      chunks.map((chunk) => new Promise((resolve, reject) => {
        const wk = new Worker(selfPath, {
          workerData: { __kinematicsWorker: true, arcDir, arcFiles: chunk },
        });
        wk.on('message', resolve);
        wk.on('error', reject);
        wk.on('exit', (code) => {
          if (code !== 0) reject(new Error(`Worker exited with code ${code}`));
        });
      })),
    );
  }

  const allSkelRows = [];
  const allKinRows = [];
  const metaByEm = new Map();
  let totalLmts = 0;
  let totalDeltaMismatches = 0;
  let maxPosCrossErrCm = 0;
  let maxMatCrossErr = 0;
  let maxBboxOvershootCm = 0;
  let nonIdentLocalRotCount = 0;
  let totalTracks = 0;
  const codecByType = new Map();

  for (const r of results) {
    for (const row of r.skelRows) allSkelRows.push(row);
    for (const row of r.kinRows) allKinRows.push(row);
    for (const m of r.monsterMeta) metaByEm.set(m.em, m);
    totalLmts += r.totalLmts;
    totalDeltaMismatches += r.totalDeltaMismatches;
    maxPosCrossErrCm = Math.max(maxPosCrossErrCm, r.maxPosCrossErrCm);
    maxMatCrossErr = Math.max(maxMatCrossErr, r.maxMatCrossErr);
    maxBboxOvershootCm = Math.max(maxBboxOvershootCm, r.maxBboxOvershootCm);
    nonIdentLocalRotCount += r.nonIdentLocalRotCount;
    totalTracks += r.codecStats.totalTracks;
    for (const [type, st] of r.codecStats.byType) {
      const cur = codecByType.get(type) || { total: 0, keyed: 0, constant: 0, decoded: 0, unsupported: 0 };
      cur.total += st.total;
      cur.keyed += st.keyed;
      cur.constant += st.constant;
      cur.decoded += st.decoded;
      cur.unsupported += st.unsupported;
      codecByType.set(type, cur);
    }
  }

  // Write deterministic UTF-8 LF TSVs
  const skelPath = path.join(outDir, 'gu-mod-skeleton-all.tsv');
  const kinPath = path.join(outDir, 'gu-lmt-root-kinematics-all.tsv');
  const skelTsv = formatTsv(SKEL_HEADERS, allSkelRows);
  const kinTsv = formatTsv(KIN_HEADERS, allKinRows);
  fs.writeFileSync(skelPath, skelTsv, 'utf8');
  fs.writeFileSync(kinPath, kinTsv, 'utf8');

  const skelBuf = Buffer.from(skelTsv, 'utf8');
  const kinBuf = Buffer.from(kinTsv, 'utf8');
  const elapsedMs = Date.now() - t0;

  let totalDecoded = 0, totalUnsupported = 0;
  for (const st of codecByType.values()) {
    totalDecoded += st.decoded;
    totalUnsupported += st.unsupported;
  }

  console.log(`EXTRACTED ${arcFiles.length} large monsters (workers=${workerCount}, ${elapsedMs} ms) -> ${outDir}`);
  console.log(`  gu-mod-skeleton-all.tsv:        rows=${allSkelRows.length}, cols=${SKEL_HEADERS.length}, bytes=${skelBuf.length}, sha256=${sha256Hex(skelBuf)}`);
  console.log(`  gu-lmt-root-kinematics-all.tsv: rows=${allKinRows.length}, cols=${KIN_HEADERS.length}, bytes=${kinBuf.length}, sha256=${sha256Hex(kinBuf)}`);
  console.log(`  MOD verify: maxPosCrossErrCm=${maxPosCrossErrCm.toFixed(6)}, maxMatCrossErr=${maxMatCrossErr.toFixed(6)}, maxBboxOvershootCm=${maxBboxOvershootCm.toFixed(2)}, nonIdentLocalRotBones=${nonIdentLocalRotCount}`);
  console.log(`  LMT verify: lmts=${totalLmts}, motions=${allKinRows.length}, tracks=${totalTracks}, decoded=${totalDecoded}, unsupported=${totalUnsupported}, deltaMismatches=${totalDeltaMismatches}`);
  console.log('  LMT trackType coverage:');
  for (const [type, st] of [...codecByType.entries()].sort((a, b) => a[0] - b[0])) {
    console.log(`    type ${String(type).padStart(2)}: total=${st.total} keyed=${st.keyed} constant=${st.constant} decoded=${st.decoded} unsupported=${st.unsupported}`);
  }

  if (reportStats) {
    printDetailedReportStats(metaByEm, allKinRows);
  }
}

function printDetailedReportStats(metaByEm, allKinRows) {
  console.log('\n=== 18 Deviants vs Base Species Skeleton (by fn_id & index permutation) & Mesh BBox Comparison ===');
  for (const [em, dev] of [...metaByEm.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (!em.endsWith('_04')) continue;
    const baseEm = em.replace('_04', '_00');
    const base = metaByEm.get(baseEm);
    let idxPermuted = 0, fnPosDiffs = 0, maxFnPosDeltaCm = 0, rotDiffs = 0;
    if (base && base.boneCount === dev.boneCount) {
      const baseByFn = new Map(base.boneSignature.map((x) => [x.fn, x]));
      for (let i = 0; i < dev.boneCount; i++) {
        const b = dev.boneSignature[i];
        const aIdx = base.boneSignature[i];
        if (aIdx.fn !== b.fn) idxPermuted++;
        const aFn = baseByFn.get(b.fn);
        if (aFn) {
          const d = Math.hypot(aFn.x - b.x, aFn.y - b.y, aFn.z - b.z);
          if (d > 0.01) { fnPosDiffs++; maxFnPosDeltaCm = Math.max(maxFnPosDeltaCm, d); }
          if (aFn.nonIdent !== b.nonIdent) rotDiffs++;
        }
      }
    }
    const dxPct = base ? (((dev.bbox.dx - base.bbox.dx) / base.bbox.dx) * 100).toFixed(1) : '0';
    const dyPct = base ? (((dev.bbox.dy - base.bbox.dy) / base.bbox.dy) * 100).toFixed(1) : '0';
    const dzPct = base ? (((dev.bbox.dz - base.bbox.dz) / base.bbox.dz) * 100).toFixed(1) : '0';
    console.log(
      `  ${em} vs ${baseEm}: bones=${base?.boneCount}->${dev.boneCount} standY=${dev.standYCm} tail=${dev.tailLenCm} spanX=${dev.wingspanOrWidthCm} headZ=${dev.headZCm} shY=${dev.shoulderYCm} | idxPerm=${idxPermuted} fnPosDiffs=${fnPosDiffs}(max=${maxFnPosDeltaCm.toFixed(2)}cm) rotDiffs=${rotDiffs} | meshBBox(dx,dy,dz)=(${dev.bbox.dx.toFixed(0)},${dev.bbox.dy.toFixed(0)},${dev.bbox.dz.toFixed(0)}) vs base (${base?.bbox.dx.toFixed(0)},${base?.bbox.dy.toFixed(0)},${base?.bbox.dz.toFixed(0)}) [${dxPct}%,${dyPct}%,${dzPct}%]`,
    );
  }

  // Global motion statistics
  let activeRootCount = 0, airborneCount = 0, turningCount = 0, loopCount = 0;
  for (const r of allKinRows) {
    if (r.has_root_track === 1) activeRootCount++;
    if (r.is_airborne === 1) airborneCount++;
    if (r.is_turning === 1) turningCount++;
    if (r.loop_frame >= 0) loopCount++;
  }
  console.log(`\n=== Global Motion Kinematics Summary (${allKinRows.length} motions) ===`);
  console.log({ activeRootCount, airborneCount, turningCount, loopCount });

  // Positive control extractions
  const pickRows = (em, pred) => allKinRows.filter((r) => r.em === em && pred(r));
  console.log('\n=== Positive Control 1: em001_04 (Dreadqueen) ===');
  for (const r of pickRows('em001_04', (r) => (r.bank === 4 && [5, 6, 50, 51, 52].includes(r.mot_idx)) || (r.bank === 9 && [2, 6].includes(r.mot_idx)) || (r.bank === 2 && [3, 4].includes(r.mot_idx)))) {
    console.log(' ', JSON.stringify(r));
  }

  console.log('\n=== Positive Control 2: em007_04 (Bloodbath) Bank 9 Top Speed / Turning ===');
  const bb9 = pickRows('em007_04', (r) => r.bank === 9);
  for (const r of bb9.slice().sort((a, b) => Number(b.peak_speed_cm_s) - Number(a.peak_speed_cm_s)).slice(0, 12)) {
    console.log(' ', JSON.stringify(r));
  }
  console.log('  --- em007_04 Bank 9 Top Yaw Rate ---');
  for (const r of bb9.slice().sort((a, b) => Number(b.max_yaw_rate_deg_s) - Number(a.max_yaw_rate_deg_s)).slice(0, 6)) {
    console.log(' ', JSON.stringify(r));
  }

  console.log('\n=== Positive Control 3: em081_04 (Boltreaver) & em002_04 (Dreadking) Airborne ===');
  for (const em of ['em081_04', 'em002_04']) {
    const air = pickRows(em, (r) => r.is_airborne === 1);
    const topAlt = air.slice().sort((a, b) => Number(b.max_y_cm) - Number(a.max_y_cm)).slice(0, 10);
    const topSpd = air.slice().sort((a, b) => Number(b.peak_speed_cm_s) - Number(a.peak_speed_cm_s)).slice(0, 6);
    console.log(`  ${em}: airborne=${air.length}/${pickRows(em, () => true).length}, top max_y_cm:`);
    for (const r of topAlt) console.log('   ', JSON.stringify(r));
    console.log(`  ${em}: top airborne peak_speed_cm_s:`);
    for (const r of topSpd) console.log('   ', JSON.stringify(r));
  }

  // Per-Deviant kinematics summary across all 18 Deviants
  console.log('\n=== 18 Deviants Kinematics Envelope Summary ===');
  for (const em of [...metaByEm.keys()].filter((e) => e.endsWith('_04')).sort()) {
    const rows = pickRows(em, () => true);
    const own9 = rows.filter((r) => r.bank === 9);
    const air = rows.filter((r) => r.is_airborne === 1);
    const turn = rows.filter((r) => r.is_turning === 1);
    const maxSpd = rows.reduce((m, r) => (Number(r.peak_speed_cm_s) > Number(m.peak_speed_cm_s) ? r : m), rows[0]);
    const maxY = rows.reduce((m, r) => (Number(r.max_y_cm) > Number(m.max_y_cm) ? r : m), rows[0]);
    const maxYawR = rows.reduce((m, r) => (Number(r.max_yaw_rate_deg_s) > Number(m.max_yaw_rate_deg_s) ? r : m), rows[0]);
    console.log(
      `  ${em}: mots=${rows.length}(b9=${own9.length}) air=${air.length} turn=${turn.length} | peakSpd=${maxSpd.peak_speed_cm_s}cm/s(${maxSpd.bank}:${maxSpd.mot_idx}) | maxY=${maxY.max_y_cm}cm(${maxY.bank}:${maxY.mot_idx}) | maxYawRate=${maxYawR.max_yaw_rate_deg_s}deg/s(${maxYawR.bank}:${maxYawR.mot_idx})`,
    );
  }
}

// ---------------------------------------------------------------------------
// 5. Synthetic Zero-Asset Positive & Negative Control Self-Test (--selftest)
// ---------------------------------------------------------------------------

function buildSyntheticMod({ bones, bboxMin, bboxMax }) {
  const gn = bones.length;
  const boneOffset = 128;
  const locBase = boneOffset + gn * BONE_RECORD_SIZE;
  const invBase = locBase + gn * MAT4_SIZE;
  const remapBase = invBase + gn * MAT4_SIZE;
  const totalSize = remapBase + REMAP_SIZE;
  const buf = Buffer.alloc(totalSize, 0);

  buf.write('MOD\0', 0, 'latin1');
  buf[4] = 212;
  buf.writeUInt16LE(gn, 6);
  buf.writeUInt16LE(0, 8);
  buf.writeUInt16LE(0, 10);
  buf.writeUInt32LE(boneOffset, 36);
  buf.writeUInt32LE(totalSize, 40);
  buf.writeUInt32LE(totalSize, 44);
  buf.writeUInt32LE(totalSize, 48);
  buf.writeUInt32LE(totalSize, 52);
  buf.writeUInt32LE(totalSize, 56);
  buf.writeUInt32LE(totalSize, 60);
  for (let c = 0; c < 3; c++) {
    buf.writeFloatLE(bboxMin[c], 80 + c * 4);
    buf.writeFloatLE(bboxMax[c], 96 + c * 4);
  }

  const quantSpan = Math.max(...bboxMax) - Math.min(...bboxMin);
  const mUnquant = new Float64Array([
    quantSpan, 0, 0, 0,
    0, quantSpan, 0, 0,
    0, 0, quantSpan, 0,
    bboxMin[0], bboxMin[1], bboxMin[2], 1,
  ]);

  const remap = new Uint8Array(REMAP_SIZE).fill(255);
  const worldMats = new Array(gn);

  for (let i = 0; i < gn; i++) {
    const b = bones[i];
    const bo = boneOffset + i * BONE_RECORD_SIZE;
    buf[bo] = b.fnId;
    buf[bo + 1] = b.parent < 0 ? 255 : b.parent;
    buf[bo + 2] = b.mirror ?? i;
    const len = Math.hypot(b.offset[0], b.offset[1], b.offset[2]);
    buf.writeFloatLE(len, bo + 8);
    buf.writeFloatLE(b.offset[0], bo + 12);
    buf.writeFloatLE(b.offset[1], bo + 16);
    buf.writeFloatLE(b.offset[2], bo + 20);
    remap[b.fnId] = i;

    const locM = b.localMat ? new Float64Array(b.localMat) : new Float64Array([
      1, 0, 0, 0,
      0, 1, 0, 0,
      0, 0, 1, 0,
      b.offset[0], b.offset[1], b.offset[2], 1,
    ]);
    locM[12] = b.offset[0]; locM[13] = b.offset[1]; locM[14] = b.offset[2]; locM[15] = 1;
    worldMats[i] = b.parent < 0 ? locM : mulMat4Row(locM, worldMats[b.parent]);
    const invRaw = mulMat4Row(mUnquant, invMat4(worldMats[i]));

    for (let k = 0; k < 16; k++) {
      buf.writeFloatLE(locM[k], locBase + i * MAT4_SIZE + k * 4);
      buf.writeFloatLE(invRaw[k], invBase + i * MAT4_SIZE + k * 4);
    }
  }
  Buffer.from(remap).copy(buf, remapBase);
  return { buf, remapBase, invBase };
}

function buildSyntheticLmt(motionsSpec) {
  // Layout: 8B header + N*4B entry ptrs + entries(0x40 each) + trackLists + bounds + keyData
  const n = motionsSpec.length;
  const chunks = [];
  let cursor = 8 + n * 4;
  const entryPtrs = new Array(n).fill(0);

  for (let mi = 0; mi < n; mi++) {
    const ms = motionsSpec[mi];
    if (!ms) continue;
    const entryOff = cursor;
    entryPtrs[mi] = entryOff;
    cursor += 0x40;

    const trackListOff = cursor;
    cursor += ms.tracks.length * 0x24;

    const preparedTracks = [];
    for (const tr of ms.tracks) {
      let boundsOff = 0;
      if (tr.bounds) {
        boundsOff = cursor;
        const bb = Buffer.alloc(32, 0);
        for (let k = 0; k < 4; k++) {
          bb.writeFloatLE(tr.bounds.A[k], k * 4);
          bb.writeFloatLE(tr.bounds.B[k], 16 + k * 4);
        }
        chunks.push({ off: boundsOff, data: bb });
        cursor += 32;
      }
      let keyOff = 0;
      const keyData = tr.keyData || Buffer.alloc(0);
      if (keyData.length > 0) {
        keyOff = cursor;
        chunks.push({ off: keyOff, data: keyData });
        cursor += keyData.length;
      }
      preparedTracks.push({ tr, boundsOff, keyOff, byteSize: keyData.length });
    }

    const entryBuf = Buffer.alloc(0x40, 0);
    entryBuf.writeUInt32LE(trackListOff, 0);
    entryBuf.writeUInt32LE(ms.tracks.length, 4);
    entryBuf.writeUInt32LE(ms.frameCount, 8);
    entryBuf.writeInt32LE(ms.loopFrame ?? -1, 12);
    chunks.push({ off: entryOff, data: entryBuf });

    const tlBuf = Buffer.alloc(ms.tracks.length * 0x24, 0);
    for (let ti = 0; ti < preparedTracks.length; ti++) {
      const { tr, boundsOff, keyOff, byteSize } = preparedTracks[ti];
      const o = ti * 0x24;
      tlBuf[o] = tr.type;
      tlBuf[o + 1] = tr.usage;
      tlBuf[o + 3] = tr.bone;
      tlBuf.writeFloatLE(1.0, o + 4);
      tlBuf.writeUInt32LE(byteSize, o + 8);
      tlBuf.writeUInt32LE(keyOff, o + 12);
      const ref = tr.ref || [0, 0, 0, 1];
      for (let k = 0; k < 4; k++) tlBuf.writeFloatLE(ref[k], o + 16 + k * 4);
      tlBuf.writeUInt32LE(boundsOff, o + 32);
    }
    chunks.push({ off: trackListOff, data: tlBuf });
  }

  const out = Buffer.alloc(cursor, 0);
  out.write('LMT\0', 0, 'latin1');
  out.writeUInt16LE(0x43, 4);
  out.writeUInt16LE(n, 6);
  for (let i = 0; i < n; i++) out.writeUInt32LE(entryPtrs[i], 8 + i * 4);
  for (const c of chunks) c.data.copy(out, c.off);
  return out;
}

function encodeType3Keys(points) {
  const b = Buffer.alloc(points.length * 16, 0);
  for (let i = 0; i < points.length; i++) {
    const p = points[i];
    b.writeFloatLE(p.x, i * 16);
    b.writeFloatLE(p.y, i * 16 + 4);
    b.writeFloatLE(p.z, i * 16 + 8);
    b.writeUInt32LE(p.delta, i * 16 + 12);
  }
  return b;
}

function encodeType6Quats(quats) {
  // 4 x signed 14 / 4096 (w@0, z@14, y@28, x@42), delta in top 8 bits
  const b = Buffer.alloc(quats.length * 8, 0);
  const clamp14 = (v) => {
    const q = Math.max(-8192, Math.min(8191, Math.round(v * 4096)));
    return BigInt(q & 0x3fff);
  };
  for (let i = 0; i < quats.length; i++) {
    const { q, delta } = quats[i];
    const word =
      clamp14(q[3]) |
      (clamp14(q[2]) << 14n) |
      (clamp14(q[1]) << 28n) |
      (clamp14(q[0]) << 42n) |
      (BigInt(delta & 0xff) << 56n);
    b.writeBigUInt64LE(word, i * 8);
  }
  return b;
}

export function runSelftest() {
  let pass = 0;
  const assert = (cond, msg) => {
    if (!cond) throw new Error(`SELFTEST FAIL: ${msg}`);
    pass++;
  };

  // 1. Synthetic MOD v212 skeleton with non-identity local rotation (90 deg around Y) + FK/invBind cross-check
  const rotY90 = [
    0, 0, -1, 0,
    0, 1, 0, 0,
    1, 0, 0, 0,
    0, 0, 0, 1,
  ];
  const synthMod = buildSyntheticMod({
    bboxMin: [-500, -100, -500],
    bboxMax: [500, 400, 500],
    bones: [
      { fnId: 0, parent: -1, offset: [0, 0, 0] },                            // root_cog @ (0,0,0)
      { fnId: 2, parent: 0, offset: [0, 50, 100], localMat: rotY90 },        // spine_chest rotated 90 deg Y @ (0,50,100)
      { fnId: 3, parent: 1, offset: [0, 20, 80] },                           // head: row-vec [0,20,80]*rotY90 + (0,50,100) = (80,70,100)
      { fnId: 140, parent: 0, offset: [0, 10, -120] },                       // tail_0 @ (0,10,-120)
      { fnId: 141, parent: 3, offset: [0, 0, -150] },                        // tail_1 @ (0,10,-270)
    ],
  });
  const baseModSha = sha256Hex(synthMod.buf);
  const parsedSkel = parseModSkeleton(synthMod.buf, 'synth_mod');
  assert(parsedSkel.boneCount === 5, 'MOD synthetic bone count');
  assert(
    Math.abs(parsedSkel.bones[2].rest_x_cm - 80) < 1e-3 &&
    Math.abs(parsedSkel.bones[2].rest_y_cm - 70) < 1e-3 &&
    Math.abs(parsedSkel.bones[2].rest_z_cm - 100) < 1e-3,
    'MOD FK with non-identity local rotation matches exact rotated child world pos',
  );
  assert(parsedSkel.stats.maxPosCrossErrCm < 1e-3 && parsedSkel.stats.nonIdentLocalRotCount === 1, 'MOD FK vs unquantized invBind cross-check < 0.001 cm');
  assert(parsedSkel.bones[0].child_count === 2 && parsedSkel.bones[0].depth === 0 && parsedSkel.bones[4].depth === 2, 'MOD child_count and tree depth');
  assert(parsedSkel.bones[0].bone_role_hint === 'root_cog' && parsedSkel.bones[2].bone_role_hint === 'head' && parsedSkel.bones[4].bone_role_hint === 'tail_1', 'MOD bone_role_hint classification');

  // Negative control 1a: corrupt invBind matrix -> must fail closed (mutant_sha256 != baseline_sha256)
  const mutInv = Buffer.from(synthMod.buf);
  mutInv.writeFloatLE(999.0, synthMod.invBase + 2 * MAT4_SIZE + 48);
  assert(sha256Hex(mutInv) !== baseModSha, 'MOD mutant invBind sha256 differs from baseline');
  let caughtInv = false;
  try { parseModSkeleton(mutInv, 'mut_inv'); } catch { caughtInv = true; }
  assert(caughtInv, 'MOD negative control rejects corrupted invBind matrix');

  // Negative control 1b: corrupt 256B remap table -> must fail closed
  const mutRemap = Buffer.from(synthMod.buf);
  mutRemap[synthMod.remapBase + 141] = 0;
  let caughtRemap = false;
  try { parseModSkeleton(mutRemap, 'mut_remap'); } catch { caughtRemap = true; }
  assert(caughtRemap, 'MOD negative control rejects broken 256B remap bijection');

  // 2. Synthetic LMT codec positive & negative controls (type 1, type 3, type 13, type 6, unsupported type 99)
  // Type 3: 3 keys over 61 frames (f0=0, f30=300, f60=600 cm along +Z -> 600 cm/s)
  const type3Buf = encodeType3Keys([
    { x: 0, y: 0, z: 0, delta: 30 },
    { x: 0, y: 0, z: 300, delta: 30 },
    { x: 0, y: 0, z: 600, delta: 0 },
  ]);

  // Type 13: Z/W 14-bit single-axis quaternion (z=sin(a/2), w=cos(a/2) for a=0 -> 90 deg)
  const z0 = 0, w0 = 1, z1 = Math.SQRT1_2, w1 = Math.SQRT1_2;
  const A13 = [0, 0, z1 - z0, w0 - w1];
  const B13 = [0, 0, z0, w1];
  const enc13 = (zVal, wVal, delta) => {
    const zr = Math.round(((zVal - B13[2]) / A13[2]) * 16368 + 8) & 0x3fff;
    const wr = Math.round(((wVal - B13[3]) / A13[3]) * 16368 + 8) & 0x3fff;
    return (((delta & 0xf) << 28) | (wr << 14) | zr) >>> 0;
  };
  const type13Buf = Buffer.alloc(8, 0);
  type13Buf.writeUInt32LE(enc13(z0, w0, 10), 0);
  type13Buf.writeUInt32LE(enc13(z1, w1, 0), 4);

  // Type 6: pure 360-deg yaw spin over 61 frames (6 deg/frame = 360 deg/s)
  const yawQuats = [];
  for (let f = 0; f <= 60; f++) {
    const a = (f / 60) * 2 * Math.PI;
    yawQuats.push({ q: [0, Math.sin(a / 2), 0, Math.cos(a / 2)], delta: f < 60 ? 1 : 0 });
  }
  const yawType6Buf = encodeType6Quats(yawQuats);

  // Type 6: gimbal-lock negative control — pure 360-deg pitch backflip around X (0 yaw!)
  const flipQuats = [];
  for (let f = 0; f <= 60; f++) {
    const a = (f / 60) * 2 * Math.PI;
    flipQuats.push({ q: [Math.sin(a / 2), 0, 0, Math.cos(a / 2)], delta: f < 60 ? 1 : 0 });
  }
  const flipType6Buf = encodeType6Quats(flipQuats);

  // Airborne & Grounded Y test tracks (type 3 on bone=0 usage=1)
  const crouchToStandBuf = encodeType3Keys([
    { x: 0, y: 225, z: 0, delta: 30 },
    { x: 0, y: 310, z: 0, delta: 0 },
  ]);
  const burrowBuf = encodeType3Keys([
    { x: 0, y: -600, z: 0, delta: 30 },
    { x: 0, y: -50, z: 0, delta: 0 },
  ]);
  const flyingFlipYBuf = encodeType3Keys([
    { x: 0, y: 0, z: 0, delta: 15 },
    { x: 0, y: 147, z: 0, delta: 15 },
    { x: 0, y: 0, z: 0, delta: 0 },
  ]);
  const rootFlightYBuf = encodeType3Keys([
    { x: 0, y: 0, z: 0, delta: 15 },
    { x: 0, y: 350, z: 200, delta: 15 },
    { x: 0, y: 100, z: 400, delta: 0 },
  ]);

  const lmtBuf = buildSyntheticLmt([
    // motion 0: pure +Z sprint (600 cm in 60 frames = 600 cm/s) + type 13 track check
    {
      frameCount: 61, loopFrame: -1,
      tracks: [
        { type: 3, usage: 4, bone: 255, ref: [0, 0, 0, 0], keyData: type3Buf },
        { type: 1, usage: 1, bone: 0, ref: [0, 275, 0, 0] },
        { type: 13, usage: 0, bone: 3, ref: [0, 0, 0, 1], bounds: { A: A13, B: B13 }, keyData: type13Buf },
      ],
    },
    // motion 1: pure 360-deg yaw spin in 60 frames (360 deg/s)
    {
      frameCount: 61, loopFrame: 0,
      tracks: [
        { type: 1, usage: 4, bone: 255, ref: [0, 0, 0, 1] },
        { type: 6, usage: 0, bone: 0, ref: [0, 0, 0, 1], keyData: yawType6Buf },
      ],
    },
    // motion 2: gimbal-lock negative control — pure 360-deg pitch backflip + flying-frame lift (0 -> 147 -> 0)
    {
      frameCount: 61, loopFrame: 30,
      tracks: [
        { type: 6, usage: 0, bone: 0, ref: [0, 0, 0, 1], keyData: flipType6Buf },
        { type: 3, usage: 1, bone: 0, ref: [0, 0, 0, 0], keyData: flyingFlipYBuf },
      ],
    },
    // motion 3: grounded crouch-to-stand negative control (225 -> 310 vs stand=275 -> NOT airborne)
    {
      frameCount: 31, loopFrame: -1,
      tracks: [{ type: 3, usage: 1, bone: 0, ref: [0, 225, 0, 0], keyData: crouchToStandBuf }],
    },
    // motion 4: underground burrow negative control (-600 -> -50 vs stand=275 -> NOT airborne)
    {
      frameCount: 31, loopFrame: -1,
      tracks: [{ type: 3, usage: 1, bone: 0, ref: [0, -600, 0, 0], keyData: burrowBuf }],
    },
    // motion 5: pure root-motion flight + unknown codec type 99 negative control
    {
      frameCount: 31, loopFrame: -1,
      tracks: [
        { type: 3, usage: 4, bone: 255, ref: [0, 0, 0, 0], keyData: rootFlightYBuf },
        { type: 99, usage: 0, bone: 3, ref: [0, 0, 0, 1], keyData: Buffer.alloc(8, 0xaa) },
      ],
    },
  ]);

  const lmt = readLmt(lmtBuf, 'synth_lmt');
  const loops = readLmtLoopFrames(lmtBuf);
  assert(loops[0] === -1 && loops[1] === 0 && loops[2] === 30, 'LMT loopFrame read (+0x0C i32)');

  // Verify type 13 exact quaternion decoding
  const k13 = decodeLmtTrack(lmtBuf, lmt.motions[0].tracks[2]);
  assert(
    k13 && k13.length === 2 && k13[1].frame === 10 &&
    Math.abs(k13[0].value[3] - 1) < 1e-4 &&
    Math.abs(k13[1].value[2] - Math.SQRT1_2) < 1e-3 &&
    Math.abs(k13[1].value[3] - Math.SQRT1_2) < 1e-3,
    'LMT type 13 (z,w 14-bit quat) positive decode',
  );

  // Verify truncated type 3, type 4 (delegated), type 13, and unknown type 99 byteSize=0 negative controls return null
  assert(decodeLmtTrack(lmtBuf, { ...lmt.motions[0].tracks[0], byteSize: 10 }) === null, 'LMT type 3 rejects non-16B-aligned byteSize');
  assert(decodeLmtTrack(lmtBuf, { ...lmt.motions[0].tracks[2], byteSize: 6 }) === null, 'LMT type 13 rejects non-4B-aligned byteSize');
  assert(decodeLmtTrack(Buffer.alloc(16), { type: 4, byteSize: 8, keyOffset: 100, boundsOffset: 0, ref: [0, 0, 0, 0] }) === null, 'LMT type 4 truncated buffer returns null (no raw RangeError)');
  assert(decodeLmtTrack(lmtBuf, { ...lmt.motions[0].tracks[0], keyOffset: -16 }) === null, 'LMT type 3 negative keyOffset returns null');
  assert(decodeLmtTrack(lmtBuf, { ...lmt.motions[0].tracks[2], keyOffset: -16 }) === null, 'LMT type 13 negative keyOffset returns null');
  assert(decodeLmtTrack(Buffer.alloc(16), { type: 99, byteSize: 0, keyOffset: 0, boundsOffset: 0, ref: [0, 0, 0, 0] }) === null, 'LMT unknown type 99 with byteSize=0 returns null');

  // Verify motion 0: sprint
  const k0 = computeMotionKinematics(lmtBuf, lmt.motions[0], loops[0], 275);
  assert(
    k0.has_root_track === 1 &&
    Math.abs(k0.net_dz_cm - 600) < 1e-3 &&
    Math.abs(k0.net_horiz_cm - 600) < 1e-3 &&
    Math.abs(k0.path_len_cm - 600) < 1e-3 &&
    Math.abs(k0.peak_speed_cm_s - 600) < 1e-2 &&
    k0.is_airborne === 0 && k0.is_turning === 0 && k0.unsupported_buf_types === 'none',
    'Kinematics positive: 600 cm/s straight sprint',
  );

  // Verify motion 1: 360-deg yaw spin
  const k1 = computeMotionKinematics(lmtBuf, lmt.motions[1], loops[1], 275);
  assert(
    k1.has_root_track === 0 &&
    Math.abs(k1.net_yaw_deg - 360) < 0.5 &&
    Math.abs(k1.total_abs_yaw_deg - 360) < 0.5 &&
    Math.abs(k1.max_yaw_rate_deg_s - 360) < 1.0 &&
    k1.is_turning === 1 && k1.is_airborne === 0,
    'Kinematics positive: 360-deg yaw spin (net=360, abs=360, rate=360 deg/s)',
  );

  // Verify motion 2: 360-deg pitch backflip gimbal-lock negative control + flying-frame airborne positive
  const k2 = computeMotionKinematics(lmtBuf, lmt.motions[2], loops[2], 275);
  assert(
    Math.abs(k2.net_yaw_deg) < 1e-3 &&
    Math.abs(k2.total_abs_yaw_deg) < 1e-3 &&
    Math.abs(k2.max_yaw_rate_deg_s) < 1e-3 &&
    k2.is_turning === 0,
    'Kinematics gimbal-lock negative control: pure 360-deg pitch backflip produces 0.00 deg yaw',
  );
  assert(
    Math.abs(k2.max_y_cm - 147) < 1e-2 && k2.is_airborne === 1,
    'Kinematics positive: flying-frame aerial flip (0->147 cm) detected as airborne',
  );

  // Verify motions 3 & 4: grounded crouch-to-stand and underground burrow negative controls
  const k3 = computeMotionKinematics(lmtBuf, lmt.motions[3], loops[3], 275);
  assert(k3.is_airborne === 0 && Math.abs(k3.max_y_cm - 310) < 1e-2, 'Airborne negative control: crouch-to-stand stays grounded');
  const k4 = computeMotionKinematics(lmtBuf, lmt.motions[4], loops[4], 275);
  assert(k4.is_airborne === 0 && Math.abs(k4.min_y_cm - (-600)) < 1e-2, 'Airborne negative control: underground burrow stays non-airborne');

  // Verify motion 5: root-track flight positive + unsupported codec type 99 detection
  const k5 = computeMotionKinematics(lmtBuf, lmt.motions[5], loops[5], 275);
  assert(k5.is_airborne === 1 && Math.abs(k5.max_y_cm - 350) < 1e-2, 'Kinematics positive: pure root-motion flight arc');
  assert(k5.unsupported_buf_types === '99', 'Unsupported codec negative control surfaces type 99 explicitly');

  // Verify bad LMT magic rejected
  const mutLmt = Buffer.from(lmtBuf);
  mutLmt.write('BAD!', 0, 'latin1');
  let caughtLmt = false;
  try { readLmt(mutLmt, 'mut_lmt'); } catch { caughtLmt = true; }
  assert(caughtLmt, 'LMT negative control rejects bad magic');

  console.log(`SELFTEST PASSED (${pass}/${pass} checks, EXIT=0)`);
}

// ---------------------------------------------------------------------------
// 6. CLI Entrypoint
// ---------------------------------------------------------------------------

const USAGE_TEXT =
  'Usage:\n' +
  '  node MHGU/tools/mhgu/build-monster-kinematics-kb.mjs --selftest\n' +
  '  node MHGU/tools/mhgu/build-monster-kinematics-kb.mjs --run [--arc-dir <dir>] [--out <dir>] [--jobs <n>] [--report-stats]\n' +
  '  Env: MHGU_ARC_DIR or MHGU_ROMFS, MHGU_KB_OUT (or MHGU_KB_OUT_DIR)';

async function main(argv) {
  const opts = { selftest: false, run: false, arcDir: null, outDir: null, jobs: undefined, reportStats: false };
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
    else if (a === '--report-stats') opts.reportStats = true;
    else if (a === '--arc-dir') { opts.arcDir = nextVal(a, i); i++; }
    else if (a === '--out' || a === '--out-dir') { opts.outDir = nextVal(a, i); i++; }
    else if (a === '--jobs') {
      const n = Number(nextVal(a, i));
      i++;
      if (!Number.isInteger(n) || n < 1) {
        console.error(`ERROR: Invalid --jobs value\n${USAGE_TEXT}`);
        process.exit(2);
      }
      opts.jobs = n;
    } else {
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
    await runExtraction({
      arcDir,
      outDir,
      jobs: opts.jobs,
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
