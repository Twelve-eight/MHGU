#!/usr/bin/env node
// SPDX-License-Identifier: MIT
/**
 * build-monster-vfx-shell-kb.mjs
 *
 * Clean-room MHGU binary extractor (MIT License, zero embedded game data)
 * for MHRS independent content-mod offline knowledge bases.
 *
 * Reads directly from the user's local MHGU ROMFS enemy `*.arc` containers
 * (and optionally a local flat binary image for dynamic shell-registry
 * class/archetype annotation) to emit three verified TSV tables:
 *   1. gu-psl-vfx-events-all.tsv    - Per-motion frame-accurate VFX trigger spans
 *                                     (`PSL\0` v2 -> `PEL\0` v15 -> `EFL\0` v0x20120306)
 *   2. gu-pel-efl-catalog-all.tsv   - Full `PEL -> EFL` asset catalog & parameters
 *   3. gu-shell-ballistics-all.tsv  - All `rShell` XFS containers & `*_shNNN`/`*_efNNN`/
 *                                     `*_sndNNN`/`*_hitNNN` joined to `HDS`/`HTS`/`BDD`
 *
 * Usage:
 *   node MHGU/tools/mhgu/build-monster-vfx-shell-kb.mjs --selftest
 *   node MHGU/tools/mhgu/build-monster-vfx-shell-kb.mjs --run [--arc-dir <dir>] [--out <dir>] [--flat <file>]
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { readArc, inflateEntry } from './arc.mjs';
import { readLmt } from './lmt.mjs';
import { readFup, readHts } from './player-combat.mjs';
import { parseEnemyHitTable, computeMaxReachCm, formatTsv } from './build-monster-combat-kb.mjs';
import { parseXfs as parseXfsCanonical } from './lib/xfs.mjs';

export const T_PSL = 0x254309c9;
export const T_PEL = 0x5a525c16;
export const T_EFL = 0x6d5ae854;
export const T_LMT = 0x76820d81;
export const T_RSHELL = 0x4aa69872;
export const T_RSHELL_EF = 0x1eb12c38;
export const T_FUP = 0x496f8f22;
export const T_HDS = 0x4eb68cee;
export const T_HTS = 0x5653c1b0;
export const T_BDD = 0x1ac7b52d;

const PSL_MAGIC = 'PSL\0';
const PSL_VERSION = 2;
const PSL_SUB_SIZE = 0x14c;

const PEL_MAGIC = 'PEL\0';
const PEL_VERSION = 15;
const PEL_STRUCT_SIZE = 160;

const EFL_MAGIC = 'EFL\0';
const EFL_VERSION = 0x20120306;
const EFL_HEADER_SIZE = 0x30;

const XFS_MAGIC = 'XFS\0';
const XFS_VER_MAJOR = 16;
const XFS_VER_MINOR = 1;
const XFS_PROP_STRIDE = 40;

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

const FLAT_VA_BIAS = 0x100;
const FLAT_TEXT_END = 0x13f1dec;
const SSHELL_TABLE_VA = 0x01763448;
const SSHELL_TABLE_COUNT = 412;
const RES_HASH_TABLE_VA = 0x015a0ce0;
const DTI_REG_FN_VA = 0x7aedcc;

const hex32 = (v) => '0x' + (v >>> 0).toString(16).padStart(8, '0');
const hex16 = (v) => '0x' + ((v >>> 0) & 0xffff).toString(16).padStart(4, '0');
const hex8 = (v) => '0x' + ((v >>> 0) & 0xff).toString(16).padStart(2, '0');
const sha256Hex = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

function normPath(p) {
  return String(p || '').replace(/\\/g, '/');
}

function fmtNum(v, digits = 4) {
  if (!Number.isFinite(v)) return '0';
  const n = Number(v.toFixed(digits));
  return Object.is(n, -0) ? '0' : String(n);
}

function fmtVec3(v) {
  return `${fmtNum(v[0], 3)},${fmtNum(v[1], 3)},${fmtNum(v[2], 3)}`;
}

// ---------------------------------------------------------------------------
// CRC32 / JamCRC32 (for dynamic resource-table resolution from local binary)
// ---------------------------------------------------------------------------

const CRC32_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c >>> 0;
  }
  return t;
})();

export function jamCrc32(str) {
  let c = 0xffffffff;
  for (let i = 0; i < str.length; i++) {
    c = CRC32_TABLE[(c ^ (str.charCodeAt(i) & 0xff)) & 0xff] ^ (c >>> 8);
  }
  return c >>> 0;
}

export function stdCrc32(str) {
  return (~jamCrc32(str)) >>> 0;
}

// ---------------------------------------------------------------------------
// 1. PSL\0 v2 parser (`rProofEffectMotSequenceList`, 0x254309c9)
//    Verified against loader 0x324acc, evaluator 0x31d530, vt[75] 0x70028.
// ---------------------------------------------------------------------------

export function parsePslFull(input, label = '<psl>') {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (buf.length < 8) throw new Error(`${label}: buffer too small (${buf.length} B) for PSL header`);
  if (buf.toString('latin1', 0, 4) !== PSL_MAGIC) {
    throw new Error(`${label}: bad PSL magic ${JSON.stringify(buf.toString('latin1', 0, 4))}`);
  }
  const version = buf.readUInt16LE(4);
  if (version !== PSL_VERSION) {
    throw new Error(`${label}: unsupported PSL version ${version} (expected ${PSL_VERSION})`);
  }
  const slotCount = buf.readUInt16LE(6);
  const tableEnd = 8 + slotCount * 4;
  if (tableEnd > buf.length) {
    throw new Error(`${label}: slot offset table ends at ${tableEnd} B > ${buf.length} B`);
  }

  const slots = [];
  for (let slot = 0; slot < slotCount; slot++) {
    const entryOff = buf.readUInt32LE(8 + slot * 4);
    if (entryOff === 0) continue;
    if (entryOff + 16 > buf.length) {
      throw new Error(`${label}: slot[${slot}] header @0x${entryOff.toString(16)} out of bounds`);
    }
    const frameCount = buf.readUInt32LE(entryOff + 0x00);
    const param4 = buf.readUInt16LE(entryOff + 0x04);
    const param6 = buf.readUInt8(entryOff + 0x06);
    const flags = buf.readUInt8(entryOff + 0x07);
    const subOff = buf.readUInt32LE(entryOff + 0x08);
    const reserved = buf.readUInt32LE(entryOff + 0x0c);

    if (subOff === 0) continue;
    if (subOff + PSL_SUB_SIZE > buf.length) {
      throw new Error(`${label}: slot[${slot}] sub-struct @0x${subOff.toString(16)} out of bounds`);
    }

    const channelMask = buf.readUInt32LE(subOff + 0x00);
    const channels = [];
    for (let ch = 0; ch < 32; ch++) {
      if (((channelMask >>> ch) & 1) === 0) continue;
      channels.push({
        channel: ch,
        pelUniqueId: buf.readUInt16LE(subOff + 0x04 + ch * 2),
        pelListType: buf.readUInt32LE(subOff + 0x44 + ch * 4),
        channelParam: buf.readUInt32LE(subOff + 0xc4 + ch * 4),
      });
    }

    const timelineCount = buf.readUInt32LE(subOff + 0x144);
    const timelineOff = buf.readUInt32LE(subOff + 0x148);
    const timeline = [];
    if ((flags & 2) === 0 && timelineCount > 0) {
      if (timelineOff === 0 || timelineOff + timelineCount * 8 > buf.length) {
        throw new Error(
          `${label}: slot[${slot}] timeline (${timelineCount} @0x${timelineOff.toString(16)}) out of bounds`
        );
      }
      for (let i = 0; i < timelineCount; i++) {
        timeline.push({
          mask: buf.readUInt32LE(timelineOff + i * 8),
          duration: buf.readUInt32LE(timelineOff + i * 8 + 4),
        });
      }
    }

    // Expand timeline runs into exact [startFrame, endFrame) active spans per enabled channel
    // matching cProofEffectSequence::eval (0x31d530..0x31d6a8) edge transitions.
    const activeSpans = [];
    for (const chInfo of channels) {
      const bit = (1 << chInfo.channel) >>> 0;
      let frame = 0;
      let openStart = null;
      let spanIdx = 0;
      for (const run of timeline) {
        const on = (run.mask & bit) !== 0;
        if (on && openStart === null) {
          openStart = frame;
        } else if (!on && openStart !== null) {
          activeSpans.push({
            ...chInfo,
            spanIdx: spanIdx++,
            startFrame: openStart,
            endFrame: frame,
            duration: frame - openStart,
          });
          openStart = null;
        }
        frame += run.duration;
      }
      if (openStart !== null) {
        activeSpans.push({
          ...chInfo,
          spanIdx: spanIdx++,
          startFrame: openStart,
          endFrame: frame,
          duration: frame - openStart,
        });
      }
    }

    slots.push({
      slot,
      frameCount,
      param4,
      param6,
      flags,
      reserved,
      channelMask,
      channels,
      timeline,
      activeSpans,
    });
  }

  return { format: 'PSL', version, slotCount, slots };
}

// ---------------------------------------------------------------------------
// 2. PEL\0 v15 parser (`rProofEffectList`, 0x5a525c16)
//    Verified against loader 0x322fd4 + cProofEffectDataObject::load 0x323264.
// ---------------------------------------------------------------------------

export function parsePel(input, label = '<pel>') {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (buf.length < 12) throw new Error(`${label}: buffer too small (${buf.length} B) for PEL header`);
  if (buf.toString('latin1', 0, 4) !== PEL_MAGIC) {
    throw new Error(`${label}: bad PEL magic ${JSON.stringify(buf.toString('latin1', 0, 4))}`);
  }
  const version = buf.readUInt32LE(4);
  if (version !== PEL_VERSION) {
    throw new Error(`${label}: unsupported PEL version ${version} (expected ${PEL_VERSION})`);
  }

  let pos = 8;
  const sections = [];
  for (let sec = 0; sec < 3; sec++) {
    if (pos + 4 > buf.length) throw new Error(`${label}: truncated section[${sec}] count @0x${pos.toString(16)}`);
    const count = buf.readUInt32LE(pos);
    pos += 4;
    const entries = [];
    for (let i = 0; i < count; i++) {
      if (pos + 1 > buf.length) throw new Error(`${label}: truncated len1 at sec[${sec}][${i}]`);
      const len1 = buf.readUInt8(pos++);
      if (pos + len1 > buf.length) throw new Error(`${label}: truncated eflPath at sec[${sec}][${i}]`);
      const eflPath = buf.subarray(pos, pos + len1).toString('latin1').replace(/\0+$/, '');
      pos += len1;

      if (pos + 1 > buf.length) throw new Error(`${label}: truncated len2 at sec[${sec}][${i}]`);
      const len2 = buf.readUInt8(pos++);
      if (pos + len2 > buf.length) throw new Error(`${label}: truncated ccPath at sec[${sec}][${i}]`);
      const rawCc = buf.subarray(pos, pos + len2).toString('latin1').replace(/\0+$/, '');
      const colorCtrlPath = (len2 >= 2 && rawCc !== '-') ? rawCc : '';
      pos += len2;

      if (pos + PEL_STRUCT_SIZE > buf.length) {
        throw new Error(`${label}: truncated 160 B struct at sec[${sec}][${i}]`);
      }
      const s = buf.subarray(pos, pos + PEL_STRUCT_SIZE);
      pos += PEL_STRUCT_SIZE;

      const uniqueRaw = s.readUInt16LE(0x30);
      const boneRaw = s.readUInt16LE(0x32);
      const resKindCode = s.readUInt8(0x3d); // r4+93 (32 + 0x3d = 93), verified 0x32368c
      const resKind = resKindCode === 0 ? 'EFL' : (resKindCode === 1 ? 'EST' : `other(${resKindCode})`);

      entries.push({
        section: sec,
        entryIdx: i,
        eflPath,
        colorCtrlPath,
        offset: [s.readFloatLE(0x00), s.readFloatLE(0x04), s.readFloatLE(0x08)],
        rotation: [s.readFloatLE(0x10), s.readFloatLE(0x14), s.readFloatLE(0x18)],
        scale: [s.readFloatLE(0x20), s.readFloatLE(0x24), s.readFloatLE(0x28)],
        uniqueId: uniqueRaw === 0xffff ? -1 : uniqueRaw,
        boneId: boneRaw === 0xffff ? -1 : boneRaw,
        flags34: s.readUInt32LE(0x34),
        bindFlags: s.readUInt32LE(0x38),
        resKindCode,
        resKind,
        param48: s.readInt32LE(0x48),
        cullDist: s.readFloatLE(0x58),
        color0: s.readUInt32LE(0x60),
        color1: s.readUInt32LE(0x74),
        rate: s.readFloatLE(0x78),
        alphaScale: s.readFloatLE(0x9c),
      });
    }
    sections.push(entries);
  }

  if (pos !== buf.length) {
    throw new Error(`${label}: PEL trailing bytes (parsed ${pos} B != ${buf.length} B)`);
  }

  return { format: 'PEL', version, sections };
}

// ---------------------------------------------------------------------------
// 3. EFL\0 v0x20120306 parser (`rEffectList`, 0x6d5ae854)
//    Verified against loader 0xb5c5ec, parsePayload 0xb5c878, draw/core/mod 0xb5bab0..0xb5c3f0.
// ---------------------------------------------------------------------------

function readSafeAsciiZ(buf, off, maxLen = 96) {
  if (off < 0 || off >= buf.length) return '';
  let end = off;
  while (end < buf.length && end - off < maxLen && buf[end] !== 0) {
    const c = buf[end];
    if (c < 0x20 || c > 0x7e) return '';
    end++;
  }
  if (end === off || end >= buf.length || buf[end] !== 0) return '';
  const s = buf.subarray(off, end).toString('latin1');
  if (!/^[A-Za-z0-9_\\/. -]{4,}$/.test(s)) return '';
  return s;
}

export function parseEfl(input, label = '<efl>') {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (buf.length < EFL_HEADER_SIZE) {
    throw new Error(`${label}: buffer too small (${buf.length} B) for EFL header`);
  }
  if (buf.toString('latin1', 0, 4) !== EFL_MAGIC) {
    throw new Error(`${label}: bad EFL magic ${JSON.stringify(buf.toString('latin1', 0, 4))}`);
  }
  const version = buf.readUInt32LE(4);
  if (version !== EFL_VERSION) {
    throw new Error(`${label}: unsupported EFL version ${hex32(version)} (expected ${hex32(EFL_VERSION)})`);
  }
  const payloadSize = buf.readUInt32LE(8);
  if (buf.length !== EFL_HEADER_SIZE + payloadSize) {
    throw new Error(`${label}: EFL length ${buf.length} B != 0x30 + ${payloadSize} = ${EFL_HEADER_SIZE + payloadSize} B`);
  }

  const fps = buf.readFloatLE(0x0c);
  const emitterCount = buf.readUInt16LE(0x10);
  const groupCount = buf.readUInt16LE(0x12);
  const flags14 = buf.readUInt32LE(0x14);
  const extraResOff = buf.readUInt32LE(0x2c);

  const pay = buf.subarray(EFL_HEADER_SIZE);
  if (emitterCount * 16 > pay.length) {
    throw new Error(`${label}: emitter table (${emitterCount} * 16 B) exceeds payload (${pay.length} B)`);
  }

  const drawTypeHist = new Map();
  const modTypeHist = new Map();
  const refAssets = new Set();

  const tryAddPath = (off) => {
    const s = readSafeAsciiZ(pay, off);
    if (s && (s.includes('\\') || s.includes('/'))) refAssets.add(normPath(s));
  };

  for (let i = 0; i < emitterCount; i++) {
    const o = i * 16;
    const w0 = pay.readUInt32LE(o + 0);
    const w1 = pay.readUInt32LE(o + 4);
    const w3 = pay.readUInt32LE(o + 12);

    const coreOff = w0 >>> 8;
    const drawOff = w1 >>> 8;
    const drawType = w1 & 0xff;
    const modOff = w3 >>> 8;
    const modType = w3 & 0xf;

    drawTypeHist.set(drawType, (drawTypeHist.get(drawType) || 0) + 1);
    modTypeHist.set(modType, (modTypeHist.get(modType) || 0) + 1);

    // Core resource offsets verified at 0xb5bac4..0xb5bb84: u16 @ +184, +186, +188 relative to coreOff
    if (coreOff > 0 && coreOff + 190 <= pay.length) {
      for (const rel of [184, 186, 188]) {
        const strRel = pay.readUInt16LE(coreOff + rel);
        if (strRel > 0) tryAddPath(coreOff + strRel);
      }
    }

    // Draw resource paths verified in jump table 0xb5bbec..0xb5c0f0:
    // Fixed inline cstr offsets +64, +80, +96, +112, +160, +176, +224, +240, +304, plus u16 rel @ +312
    if (drawOff > 0 && drawOff < pay.length) {
      for (const rel of [64, 80, 96, 112, 160, 176, 224, 240, 304]) {
        if (drawOff + rel < pay.length) tryAddPath(drawOff + rel);
      }
      if (drawOff + 314 <= pay.length) {
        const rel312 = pay.readUInt16LE(drawOff + 312);
        if (rel312 > 0) tryAddPath(drawOff + rel312);
      }
    }

    // Modifier resource offsets verified at 0xb5c288..0xb5c3e4
    if (modOff > 0 && modOff + 8 <= pay.length) {
      if (modType === 3 && modOff + 128 < pay.length) tryAddPath(modOff + 128);
      const subRel = pay.readUInt32LE(modOff + 4) >>> 16;
      const subOff = subRel > 0 ? modOff + subRel : 0;
      if (subOff > 0 && subOff + 32 <= pay.length) {
        const s0 = pay.readUInt16LE(subOff + 28);
        const s1 = pay.readUInt16LE(subOff + 30);
        if (s0 > 0) tryAddPath(subOff + s0);
        if (s1 > 0) tryAddPath(subOff + s1);
      }
    }
  }

  // Extra chained resource at header +0x2c -> u16 strRel @ +10 (verified at 0xb5c9dc..0xb5ca30)
  let extraRes = '';
  if (extraResOff > 0 && extraResOff + 12 <= pay.length) {
    const strRel = pay.readUInt16LE(extraResOff + 10);
    if (strRel > 0) {
      const s = readSafeAsciiZ(pay, extraResOff + strRel);
      if (s) extraRes = normPath(s);
    }
  }

  return {
    format: 'EFL',
    version,
    byteLength: buf.length,
    payloadSize,
    fps,
    emitterCount,
    groupCount,
    flags14,
    drawTypes: [...drawTypeHist.entries()].sort((a, b) => a[0] - b[0]).map(([k, v]) => `${k}:${v}`).join(','),
    modTypes: [...modTypeHist.entries()].sort((a, b) => a[0] - b[0]).map(([k, v]) => `${k}:${v}`).join(','),
    extraRes,
    refAssets: [...refAssets].sort(),
  };
}

// ---------------------------------------------------------------------------
// 4. XFS\0 v16.1 recursive parser + rShell / rShellEffectParam wrappers
//    Verified against XFS deserializer 0x82fb88..0x830100 & all 3,018 shell XFS files.
// ---------------------------------------------------------------------------

export function parseXfs(input, label = '<xfs>') {
  const res = parseXfsCanonical(input, label, { expectedMinor: XFS_VER_MINOR, arrayMode: 'attr', stringEncoding: 'latin1' });
  return { format: 'XFS', verMajor: res.verMajor, verMinor: res.verMinor, objCount: res.objCount, classCount: res.classCount, root: res.root };
}

export function parseRShell(input, label = '<rShell>') {
  const xfs = parseXfs(input, label);
  const r = xfs.root;
  if (!r || (r._classHash >>> 0) !== T_RSHELL) {
    throw new Error(`${label}: root class ${hex32(r?._classHash || 0)} != rShell (0x4aa69872)`);
  }
  const rawInfo = r.ShellInfoList?.mpArray;
  const infoList = Array.isArray(rawInfo) ? rawInfo : [];
  const asPathArr = (v) => (Array.isArray(v) ? v : (v ? [v] : [])).map((x) => (x && x.resPath ? x.resPath : null));
  const onePath = (v) => (v && v.resPath ? v.resPath : null);
  return {
    quality: r.mQuality ?? 0,
    effectLists: asPathArr(r.EffectLists),
    pelTiedSeLists: asPathArr(r.PelTiedSeList),
    soundList: onePath(r.SoundList),
    hitDataList: onePath(r.HitDataList),
    hitSizeList: onePath(r.HitSizeList),
    bodyDataLists: asPathArr(r.BodyDataList).filter(Boolean),
    shellCmnParam: onePath(r.ShellCmnParam),
    shellInfos: infoList.map((info, subIdx) => ({
      subIdx,
      shellScale: info?.ShellScale ?? 1,
      effectParam: onePath(info?.EffectParam),
      soundParam: onePath(info?.SoundParam),
      hitParam: onePath(info?.HitParam),
      shellParam: onePath(info?.ShellParam),
    })),
  };
}

export function parseRShellEffectParam(input, label = '<rShellEffectParam>') {
  const xfs = parseXfs(input, label);
  const r = xfs.root;
  if (!r || (r._classHash >>> 0) !== T_RSHELL_EF) {
    throw new Error(`${label}: root class ${hex32(r?._classHash || 0)} != rShellEffectParam (0x1eb12c38)`);
  }
  const rawArr = r.mParamList?.mpArray;
  const arr = Array.isArray(rawArr) ? rawArr : [];
  return arr.map((p, idx) => ({
    slot: idx,
    listId: p?.listId ?? -1,
    uniqueId: p?.uniqueId ?? -1,
  }));
}

// ---------------------------------------------------------------------------
// 5. Dynamic ARM32 sShell Registry Extractor (read-only on local flat binary)
// ---------------------------------------------------------------------------

export function extractShellRegistryFromFlat(flatBuf) {
  const rd32 = (va) => {
    const off = va + FLAT_VA_BIAS;
    if (off < 0 || off + 4 > flatBuf.length) return null;
    return flatBuf.readUInt32LE(off);
  };
  const rdStr = (va, maxLen = 128) => {
    const off = va + FLAT_VA_BIAS;
    if (off < 0 || off >= flatBuf.length) return null;
    let end = off;
    while (end < flatBuf.length && end - off < maxLen && flatBuf[end] !== 0) end++;
    if (end === off) return null;
    const s = flatBuf.subarray(off, end).toString('latin1');
    return /^[\x20-\x7e]+$/.test(s) ? s : null;
  };

  // Recover MtDTI registrations via `bl 0x7aedcc`
  const dtiMap = new Map();
  for (let va = 0x10000; va < FLAT_TEXT_END; va += 4) {
    const ins = rd32(va);
    if (ins === null || (((ins & 0xff000000) >>> 0) !== 0xeb000000)) continue;
    let imm24 = ins & 0xffffff;
    if (imm24 & 0x800000) imm24 |= 0xff000000;
    if (((va + 8 + (imm24 << 2)) >>> 0) !== DTI_REG_FN_VA) continue;

    const regVal = new Array(16).fill(null);
    for (let p = Math.max(0x10000, va - 84); p < va; p += 4) {
      const w = rd32(p);
      if (((w & 0x0f7f0000) >>> 0) === 0x051f0000) {
        const rD = (w >>> 12) & 0xf;
        const u = (w >>> 23) & 1;
        regVal[rD] = rd32((p + 8) + (u ? (w & 0xfff) : -(w & 0xfff)));
      } else if (((w & 0x0fff0ff0) >>> 0) === 0x008f0000) { // add rD, pc, rM
        const rD = (w >>> 12) & 0xf, rM = w & 0xf;
        if (regVal[rM] !== null) regVal[rD] = (p + 8 + regVal[rM]) >>> 0;
      } else if (((w & 0x0fff0ff0) >>> 0) === 0x079f0000) { // ldr rD, [pc, rM]
        const rD = (w >>> 12) & 0xf, rM = w & 0xf;
        if (regVal[rM] !== null) regVal[rD] = rd32((p + 8 + regVal[rM]) >>> 0);
      } else if (((w & 0x0fef0ff0) >>> 0) === 0x01a00000 && ((w & 0x00000fe0) === 0)) { // mov rD, rM
        const rD = (w >>> 12) & 0xf, rM = w & 0xf;
        regVal[rD] = regVal[rM];
      } else if (((w & 0x0f000000) >>> 0) === 0x0b000000) {
        regVal[0] = regVal[1] = regVal[2] = regVal[3] = null;
      }
    }
    const r0 = regVal[0], r1 = regVal[1], r2 = regVal[2];
    const name = r1 !== null ? rdStr(r1, 96) : null;
    if (r0 !== null && name) dtiMap.set(r0, { dti: r0, name, parent: r2 });
  }

  // Parse 412-entry sShell table @ 0x01763448 -> index by resource path CRC32 hash
  const byHash = new Map();
  const entries = [];
  for (let i = 0; i < SSHELL_TABLE_COUNT; i++) {
    const va = SSHELL_TABLE_VA + i * 12;
    const w0 = rd32(va);
    const w1 = rd32(va + 4);
    const w2 = rd32(va + 8);
    if (w0 === null || w1 === null || w2 === null) continue;
    const c0 = dtiMap.get(w0);
    const c1 = dtiMap.get(w1);
    const chain = [];
    let cur = c0;
    for (let d = 0; d < 8 && cur && cur.parent; d++) {
      const p = dtiMap.get(cur.parent);
      if (!p) break;
      chain.push(p.name);
      cur = p;
    }
    const baseArchetype = chain.find((n) => /^uShellEmBase\d+$/.test(n)) || chain[0] || '';
    const resEntryVa = RES_HASH_TABLE_VA + w2 * 8;
    const resHash = w2 ? rd32(resEntryVa) : null;
    const resType = w2 ? rd32(resEntryVa + 4) : null;
    const rec = {
      sShellId: i,
      shellClass: c0 ? c0.name : '',
      baseArchetype,
      parentChain: chain,
      setupClass: c1 ? c1.name : '',
      resId: w2,
      resHash,
      resType,
    };
    entries.push(rec);
    if (resHash !== null && (resType >>> 0) === T_RSHELL) {
      byHash.set(resHash >>> 0, rec);
    }
  }
  return { dtiCount: dtiMap.size, entries, byHash };
}

function lookupShellRegistry(registry, rshellPathRaw) {
  if (!registry) return null;
  const candidates = [
    rshellPathRaw,
    rshellPathRaw.toLowerCase(),
    rshellPathRaw.replace(/\//g, '\\'),
    rshellPathRaw.replace(/\//g, '\\').toLowerCase(),
  ];
  for (const c of candidates) {
    const hJam = jamCrc32(c);
    if (registry.byHash.has(hJam)) return registry.byHash.get(hJam);
    const hStd = stdCrc32(c);
    if (registry.byHash.has(hStd)) return registry.byHash.get(hStd);
  }
  return null;
}

// ---------------------------------------------------------------------------
// 6. ARM32-verified Shell Physics Parameter Decoder (`*_shNNN`)
// ---------------------------------------------------------------------------

export function decodeShellPhysics(baseArchetype, shFup) {
  const empty = {
    grade: '[U]',
    spawnBoneId: -1,
    pitchDeg: '-',
    yawDeg: '-',
    speedCmF: '-',
    lifeOrDurF: '-',
    rangeOrAccel: '-',
    spawnOffsetCm: '-',
    auxVec1: '-',
    flagsHex: '-',
  };
  if (!shFup) return empty;

  const { ints, floats, vecs } = shFup;
  const out = { ...empty };
  if (vecs.length > 0) out.spawnOffsetCm = fmtVec3(vecs[0]);
  if (vecs.length > 1) out.auxVec1 = fmtVec3(vecs[1]);

  // Summarize active (non -1) int flag indices
  const activeIntIdx = [];
  for (let i = 0; i < ints.length; i++) {
    if (ints[i] !== -1) activeIntIdx.push(`${i}:${ints[i]}`);
  }
  out.flagsHex = activeIntIdx.length > 0 ? activeIntIdx.join(',') : 'all_-1';

  // ARM32 [C] verified base archetypes:
  // uShellEmBase00 (projectile: straight / arc / homing; verified 0x3f9e0c..0x3fa470)
  if (baseArchetype === 'uShellEmBase00' && floats.length >= 4 && ints.length >= 1) {
    out.grade = '[C]';
    out.spawnBoneId = ints[0] >= 0 ? ints[0] : -1;
    out.pitchDeg = fmtNum(floats[0], 3);
    out.yawDeg = fmtNum(floats[1], 3);
    out.speedCmF = fmtNum(floats[2], 3);
    out.lifeOrDurF = fmtNum(floats[3], 3);
    const notes = [];
    if (floats.length >= 6 && (floats[4] !== 0 || floats[5] !== 0)) {
      notes.push(`clamp=${fmtNum(floats[4], 1)}..${fmtNum(floats[5], 1)}deg`);
    }
    if (floats.length >= 7 && floats[6] !== 0) notes.push(`param6=${fmtNum(floats[6], 3)}`);
    if (vecs.length >= 3 && (vecs[2][0] !== 0 || vecs[2][1] !== 0 || vecs[2][2] !== 0)) {
      notes.push(`gravity/accel=(${fmtVec3(vecs[2])})`);
    }
    out.rangeOrAccel = notes.join(';') || '-';
    return out;
  }

  // uShellEmBase01 (stationary / ground AoE / explosion / timed hazard; verified 0xd33a54 & 0x1034820)
  if (baseArchetype === 'uShellEmBase01' && floats.length >= 1) {
    out.grade = '[C]';
    if (ints.length >= 2 && ints[0] === 0 && ints[1] >= 0) {
      out.spawnBoneId = ints[1];
    }
    out.lifeOrDurF = fmtNum(floats[0], 3);
    if (floats.length >= 3 && (floats[1] !== 0 || floats[2] !== 0)) {
      out.rangeOrAccel = `f1=${fmtNum(floats[1], 3)};f2=${fmtNum(floats[2], 3)}`;
    }
    return out;
  }

  // uShellEmBase02 (beam / continuous laser / breath; verified 0x3fe1ec & corpus em081/em082)
  if (baseArchetype === 'uShellEmBase02' && floats.length >= 2 && ints.length >= 1) {
    out.grade = '[C]';
    out.spawnBoneId = ints[0] >= 0 ? ints[0] : -1;
    out.lifeOrDurF = fmtNum(floats[0], 3);
    const notes = [`beam_len=${fmtNum(floats[1], 1)}cm`];
    if (floats.length >= 3 && floats[2] !== 0) notes.push(`f2=${fmtNum(floats[2], 2)}`);
    out.rangeOrAccel = notes.join(';');
    return out;
  }

  // uShellEmBase50 (3-point curve accelerated projectile / Boltreaver gravity orb; verified 0x428ce4 & 0x103553c)
  if (baseArchetype === 'uShellEmBase50' && floats.length >= 16 && ints.length >= 11) {
    out.grade = '[C]';
    out.spawnBoneId = ints[0] >= 0 ? ints[0] : -1;
    out.pitchDeg = fmtNum(floats[0], 3);
    out.yawDeg = fmtNum(floats[1], 3);
    out.lifeOrDurF = fmtNum(floats[8], 3);
    const curveMode = ints[1];
    if (curveMode === 0) {
      out.speedCmF = `${fmtNum(floats[13], 2)}->${fmtNum(floats[14], 2)}->${fmtNum(floats[15], 2)}`;
      out.rangeOrAccel = `curve3pt;dist=${fmtNum(floats[9], 1)};clamp=${fmtNum(floats[2], 1)}..${fmtNum(floats[3], 1)}`;
    } else {
      out.speedCmF = fmtNum(floats[6], 3);
      out.rangeOrAccel = `ramp(m=${curveMode});dist=${fmtNum(floats[9], 1)};fac=${fmtNum(floats[10], 3)}`;
    }
    return out;
  }

  // Structurally consistent shared bases [B]: Base12 (Mizutsune bubbles), Base07 (Diablos rocks), Base45 (Silverwind blades)
  if (baseArchetype === 'uShellEmBase12' && floats.length >= 5 && ints.length >= 1) {
    out.grade = '[B]';
    out.spawnBoneId = (ints[0] >= 0 && ints[0] !== 255) ? ints[0] : -1;
    out.pitchDeg = fmtNum(floats[0], 3);
    out.yawDeg = fmtNum(floats[1], 3);
    out.speedCmF = fmtNum(floats[2], 3);
    out.lifeOrDurF = fmtNum(floats[4], 3);
    out.rangeOrAccel = `drag=${fmtNum(floats[3], 4)}`;
    return out;
  }

  if (baseArchetype === 'uShellEmBase07' && floats.length >= 2) {
    out.grade = '[B]';
    out.lifeOrDurF = fmtNum(floats[0], 3);
    out.rangeOrAccel = `arc_height_or_dist=${fmtNum(floats[1], 1)}`;
    return out;
  }

  if (baseArchetype === 'uShellEmBase45' && floats.length >= 11 && ints.length >= 1) {
    out.grade = '[B]';
    out.spawnBoneId = ints[0] >= 0 ? ints[0] : -1;
    out.pitchDeg = fmtNum(floats[0], 3);
    out.yawDeg = fmtNum(floats[1], 3);
    out.speedCmF = fmtNum(floats[2], 3);
    out.lifeOrDurF = fmtNum(floats[4], 3);
    out.rangeOrAccel = `f5=${fmtNum(floats[5], 2)};curve=${fmtNum(floats[10], 4)}`;
    return out;
  }

  return out;
}

// ---------------------------------------------------------------------------
// 7. Full 94-Monster Extraction Pipeline
// ---------------------------------------------------------------------------

function pelRoleFromPath(p) {
  const base = normPath(p).split('/').pop().toLowerCase();
  if (base.endsWith('c')) return 'common';
  if (base.endsWith('u')) return 'unique';
  if (base.endsWith('s')) return 'shell';
  return 'other';
}

function summarizeFupRaw(fup) {
  if (!fup) return '-';
  const parts = [];
  if (fup.ints.length) parts.push(`i=[${fup.ints.join(',')}]`);
  if (fup.floats.length) parts.push(`f=[${fup.floats.map((v) => fmtNum(v, 4)).join(',')}]`);
  if (fup.vecs.length) parts.push(`v=[${fup.vecs.map((v) => `(${fmtVec3(v)})`).join(',')}]`);
  return parts.length ? parts.join(' ') : '-';
}

function summarizeHtsGroup(hts, groupIdx) {
  if (!hts || groupIdx < 0 || groupIdx >= hts.groups.length) {
    return { maxReachCm: -1, shapes: '-' };
  }
  const g = hts.groups[groupIdx];
  if (!g || g.items.length === 0) return { maxReachCm: -1, shapes: '-' };
  let maxReach = 0;
  const shapeCounts = new Map();
  for (const it of g.items) {
    const r = computeMaxReachCm(it);
    if (r > maxReach) maxReach = r;
    const key = `t${it.shapeType}:r${fmtNum(it.radius, 1)}`;
    shapeCounts.set(key, (shapeCounts.get(key) || 0) + 1);
  }
  const shapes = [...shapeCounts.entries()].map(([k, n]) => (n > 1 ? `${k}x${n}` : k)).join(',');
  return { maxReachCm: Number(maxReach.toFixed(2)), shapes };
}

export function extractMonsterVfxAndShells(monster, arcBuf, shellRegistry = null) {
  const arc = readArc(arcBuf, monster);

  // Index entries by normalized lowercase path + typeHash
  const byKey = new Map();
  const pslEntries = [];
  const pelEntries = [];
  const eflEntries = [];
  const lmtEntries = [];
  const rShellEntries = [];

  for (const e of arc.entries) {
    const np = normPath(e.name).toLowerCase();
    const t = e.typeHash >>> 0;
    byKey.set(`${np}|${t}`, e);
    if (t === T_PSL) pslEntries.push(e);
    else if (t === T_PEL) pelEntries.push(e);
    else if (t === T_EFL) eflEntries.push(e);
    else if (t === T_LMT) lmtEntries.push(e);
    else if (t === T_RSHELL) rShellEntries.push(e);
  }

  const getBuf = (rawPath, typeHash) => {
    if (!rawPath) return null;
    const e = byKey.get(`${normPath(rawPath).toLowerCase()}|${typeHash >>> 0}`);
    return e ? inflateEntry(arcBuf, e, monster) : null;
  };

  // 1) Parse LMT banks -> frame counts per (bank, slot)
  const lmtFrames = new Map();
  for (const e of lmtEntries) {
    const base = normPath(e.name).split('/').pop().toLowerCase();
    const m = base.match(/_(\d+)$/);
    if (!m) continue;
    const bank = parseInt(m[1], 10);
    const lmt = readLmt(inflateEntry(arcBuf, e, monster), `${monster}:${e.name}`);
    for (const mot of lmt.motions) {
      if (mot) lmtFrames.set(`${bank}:${mot.index}`, mot.frameCount);
    }
  }

  // 2) Parse all EFLs in this monster archive
  const eflByPath = new Map();
  for (const e of eflEntries) {
    const np = normPath(e.name).toLowerCase();
    const parsed = parseEfl(inflateEntry(arcBuf, e, monster), `${monster}:${e.name}`);
    eflByPath.set(np, parsed);
  }

  // 3) Parse all PELs in this monster archive
  const pelByPath = new Map();
  const pelByRole = new Map(); // 'common' | 'unique' -> parsed PEL
  const catalogEntries = [];
  const pslRefCounter = new Map();     // `${pelPathLower}|${sec}|${uniqueId}` -> count
  const shellEfRefCounter = new Map(); // `${pelPathLower}|${sec}|${uniqueId}` -> count

  for (const e of pelEntries.sort((a, b) => a.name.localeCompare(b.name))) {
    const np = normPath(e.name);
    const npLow = np.toLowerCase();
    const role = pelRoleFromPath(np);
    const parsed = parsePel(inflateEntry(arcBuf, e, monster), `${monster}:${e.name}`);
    const bySecUid = [new Map(), new Map(), new Map()];
    for (let sec = 0; sec < 3; sec++) {
      for (const ent of parsed.sections[sec]) {
        if (ent.uniqueId >= 0 && !bySecUid[sec].has(ent.uniqueId)) {
          bySecUid[sec].set(ent.uniqueId, ent);
        }
        catalogEntries.push({ pelPath: np, pelPathLow: npLow, pelRole: role, ent });
      }
    }
    const rec = { pelPath: np, pelPathLow: npLow, role, parsed, bySecUid };
    pelByPath.set(npLow, rec);
    if ((role === 'common' || role === 'unique') && !pelByRole.has(role)) {
      pelByRole.set(role, rec);
    }
  }

  // 4) Parse all PSLs and join PSL -> PEL -> EFL + LMT frame count
  const pslRows = [];
  for (const e of pslEntries.sort((a, b) => a.name.localeCompare(b.name))) {
    const np = normPath(e.name);
    const base = np.split('/').pop().toLowerCase();
    const bm = base.match(/_(\d+)$/);
    const bank = bm ? parseInt(bm[1], 10) : -1;
    const psl = parsePslFull(inflateEntry(arcBuf, e, monster), `${monster}:${e.name}`);

    for (const s of psl.slots) {
      const lmtFc = lmtFrames.has(`${bank}:${s.slot}`) ? lmtFrames.get(`${bank}:${s.slot}`) : -1;
      for (const sp of s.activeSpans) {
        const role = sp.pelListType === 3 ? 'common' : (sp.pelListType === 4 ? 'unique' : (sp.pelListType === 0 ? 'none' : `type_${sp.pelListType}`));
        const pelRec = (role === 'common' || role === 'unique') ? pelByRole.get(role) : null;
        let resolvedEnt = null;
        let resolvedSec = -1;
        if (pelRec) {
          // Motion sequences index section 1 first (bone-attached), fallback to 2 then 0
          for (const secTry of [1, 2, 0]) {
            if (pelRec.bySecUid[secTry].has(sp.pelUniqueId)) {
              resolvedEnt = pelRec.bySecUid[secTry].get(sp.pelUniqueId);
              resolvedSec = secTry;
              break;
            }
          }
        }
        if (pelRec && resolvedEnt) {
          const rk = `${pelRec.pelPathLow}|${resolvedSec}|${sp.pelUniqueId}`;
          pslRefCounter.set(rk, (pslRefCounter.get(rk) || 0) + 1);
        }
        const eflNorm = resolvedEnt ? normPath(resolvedEnt.eflPath) : '-';
        const eflObj = resolvedEnt ? eflByPath.get(eflNorm.toLowerCase()) : null;

        pslRows.push({
          monster,
          psl_path: np,
          bank,
          mot_slot: s.slot,
          mot_id_bank1000: bank >= 0 ? bank * 1000 + s.slot : s.slot,
          lmt_frame_count: lmtFc,
          psl_frame_count: s.frameCount,
          entry_flags: hex8(s.flags),
          channel: sp.channel,
          span_idx: sp.spanIdx,
          start_frame: sp.startFrame,
          end_frame: sp.endFrame,
          duration_frames: sp.duration,
          channel_param_hex: hex32(sp.channelParam),
          pel_list_type: sp.pelListType,
          pel_list_role: role,
          pel_unique_id: sp.pelUniqueId,
          pel_resolved: resolvedEnt ? 1 : 0,
          pel_path: pelRec && resolvedEnt ? pelRec.pelPath : '-',
          pel_section: resolvedSec,
          efl_path: eflNorm,
          res_kind: resolvedEnt ? resolvedEnt.resKind : '-',
          bone_id: resolvedEnt ? resolvedEnt.boneId : -1,
          offset_xyz: resolvedEnt ? fmtVec3(resolvedEnt.offset) : '-',
          rot_xyz: resolvedEnt ? fmtVec3(resolvedEnt.rotation) : '-',
          scale_xyz: resolvedEnt ? fmtVec3(resolvedEnt.scale) : '-',
          bind_flags_hex: resolvedEnt ? hex32(resolvedEnt.bindFlags) : '-',
          color0_hex: resolvedEnt ? hex32(resolvedEnt.color0) : '-',
          rate_f32: resolvedEnt ? fmtNum(resolvedEnt.rate, 4) : '-',
          cull_dist_f32: resolvedEnt ? fmtNum(resolvedEnt.cullDist, 2) : '-',
          efl_emitters: eflObj ? eflObj.emitterCount : -1,
        });
      }
    }
  }

  // 5) Parse all rShell containers & sub-shells joined with efNNN/sndNNN/hitNNN/shNNN/HDS/HTS/BDD
  const shellRows = [];
  for (const e of rShellEntries.sort((a, b) => a.name.localeCompare(b.name))) {
    const rshellPath = normPath(e.name);
    const parts = rshellPath.split('/');
    const shellDir = parts.slice(0, -1).join('/');
    const baseName = parts[parts.length - 1];
    const mNo = baseName.match(/^em\d{3}_\d{2}_(.+)$/i);
    const shellNo = mNo ? mNo[1] : baseName;

    const rs = parseRShell(inflateEntry(arcBuf, e, monster), `${monster}:${e.name}`);
    const reg = lookupShellRegistry(shellRegistry, e.name);
    const dirBaseMatch = shellDir.match(/_shell(\d+)/i);
    const inferredBase = dirBaseMatch ? `uShellEmBase${dirBaseMatch[1].padStart(2, '0')}` : '';
    const baseArchetype = reg?.baseArchetype || inferredBase || 'unknown';

    // Parse container-level HDS, HTS, ShellCmnParam
    const hdsBuf = getBuf(rs.hitDataList, T_HDS);
    const hds = hdsBuf ? parseEnemyHitTable(hdsBuf, 'shell', `${monster}:${rs.hitDataList}`) : null;
    const htsBuf = getBuf(rs.hitSizeList, T_HTS);
    const hts = htsBuf ? readHts(htsBuf, `${monster}:${rs.hitSizeList}`) : null;
    const cmnBuf = getBuf(rs.shellCmnParam, T_FUP);
    const cmnFup = cmnBuf ? readFup(cmnBuf, `${monster}:${rs.shellCmnParam}`) : null;
    const cmnRaw = summarizeFupRaw(cmnFup);

    const hasBdd = rs.bodyDataLists.length > 0 ? 1 : 0;
    const bddPaths = rs.bodyDataLists.length > 0 ? rs.bodyDataLists.map(normPath).join(';') : '-';

    for (const si of rs.shellInfos) {
      // Skip completely empty placeholder slots in ShellInfoList
      if (!si.effectParam && !si.soundParam && !si.hitParam && !si.shellParam) continue;

      const anyParam = si.shellParam || si.hitParam || si.effectParam || si.soundParam;
      const sm = anyParam.match(/_(?:sh|hit|ef|snd)(\d+)$/i);
      const shId = sm ? sm[1] : String(si.subIdx).padStart(3, '0');

      // efNNN XFS -> resolve each (listId, uniqueId) through rShell.EffectLists[listId] PEL sec2!
      const efBuf = getBuf(si.effectParam, T_RSHELL_EF);
      const efParams = efBuf ? parseRShellEffectParam(efBuf, `${monster}:${si.effectParam}`) : [];
      const efRawParts = [];
      const efResolvedParts = [];
      for (const ep of efParams) {
        efRawParts.push(`${ep.slot}:${ep.listId}:${ep.uniqueId}`);
        if (ep.listId >= 0 && ep.listId < rs.effectLists.length && ep.uniqueId >= 0) {
          const pelPathRaw = rs.effectLists[ep.listId];
          const pelRec = pelPathRaw ? pelByPath.get(normPath(pelPathRaw).toLowerCase()) : null;
          if (pelRec) {
            // Verified at uShell::spawnEffect 0x4a1ef4 (`mov r2, #2`): shells use PEL section 2!
            let ent = pelRec.bySecUid[2].get(ep.uniqueId);
            let usedSec = 2;
            if (!ent) {
              ent = pelRec.bySecUid[1].get(ep.uniqueId);
              usedSec = 1;
            }
            if (ent) {
              const rk = `${pelRec.pelPathLow}|${usedSec}|${ep.uniqueId}`;
              shellEfRefCounter.set(rk, (shellEfRefCounter.get(rk) || 0) + 1);
              efResolvedParts.push(`${ep.slot}->${normPath(ent.eflPath)}`);
            }
          }
        }
      }

      // sndNNN FUP
      const sndBuf = getBuf(si.soundParam, T_FUP);
      const sndFup = sndBuf ? readFup(sndBuf, `${monster}:${si.soundParam}`) : null;
      const sndSeId = sndFup && sndFup.ints.length >= 1 ? sndFup.ints[0] : -1;
      const sndParam1 = sndFup && sndFup.ints.length >= 2 ? sndFup.ints[1] : -1;

      // hitNNN FUP -> join with HDS & HTS
      const hitBuf = getBuf(si.hitParam, T_FUP);
      const hitFup = hitBuf ? readFup(hitBuf, `${monster}:${si.hitParam}`) : null;
      const hitRowIds = hitFup ? hitFup.ints : [];
      const primaryHitId = hitRowIds.find((id) => id >= 0) ?? -1;
      const primaryHds = (hds && primaryHitId >= 0 && primaryHitId < hds.records.length)
        ? hds.records[primaryHitId]
        : null;
      const htsInfo = primaryHds ? summarizeHtsGroup(hts, primaryHds.htsGroup) : { maxReachCm: -1, shapes: '-' };

      const hitSummaries = [];
      for (let hi = 0; hi < hitRowIds.length; hi++) {
        const rid = hitRowIds[hi];
        if (rid < 0) continue;
        const r = hds && rid < hds.records.length ? hds.records[rid] : null;
        if (r) {
          const hs = summarizeHtsGroup(hts, r.htsGroup);
          hitSummaries.push(
            `[${hi}=row${rid}:dmg=${r.damage},react=${r.reaction},s=${r.start},d=${r.dur},elem=${r.element},ail=${r.ailmentFlags},reach=${hs.maxReachCm}cm]`
          );
        } else {
          hitSummaries.push(`[${hi}=row${rid}:unlinked]`);
        }
      }

      // shNNN FUP -> physics decoding + lossless raw arrays
      const shBuf = getBuf(si.shellParam, T_FUP);
      const shFup = shBuf ? readFup(shBuf, `${monster}:${si.shellParam}`) : null;
      const phys = decodeShellPhysics(baseArchetype, shFup);

      const baseOnly = (p) => (p ? normPath(p).split('/').pop() : '-');
      shellRows.push({
        monster,
        shell_dir: shellDir,
        rshell_path: rshellPath,
        shell_no: shellNo,
        s_shell_id: reg ? reg.sShellId : -1,
        shell_class: reg?.shellClass || '-',
        base_archetype: baseArchetype,
        sub_idx: si.subIdx,
        sh_id: shId,
        shell_scale: fmtNum(si.shellScale, 4),
        cmn_fup_raw: cmnRaw,
        has_bdd: hasBdd,
        bdd_paths: bddPaths,
        ef_asset: baseOnly(si.effectParam),
        ef_slots_raw: efRawParts.length ? efRawParts.join(';') : '-',
        ef_resolved_efls: efResolvedParts.length ? efResolvedParts.join(';') : '-',
        snd_asset: baseOnly(si.soundParam),
        snd_se_id: sndSeId,
        snd_param1: sndParam1,
        snd_raw: summarizeFupRaw(sndFup),
        hit_asset: baseOnly(si.hitParam),
        hit_rows: hitRowIds.length ? hitRowIds.join(',') : '-',
        hds_asset: baseOnly(rs.hitDataList),
        hds_start_f: primaryHds ? primaryHds.start : -1,
        hds_dur_f: primaryHds ? primaryHds.dur : -1,
        hds_dmg: primaryHds ? primaryHds.damage : -1,
        hds_reaction: primaryHds ? primaryHds.reaction : -1,
        hds_element: primaryHds ? primaryHds.element : '-',
        hds_ailment: primaryHds ? primaryHds.ailmentFlags : '-',
        hds_hit_summary: hitSummaries.length ? hitSummaries.join(';') : '-',
        hts_max_reach_cm: htsInfo.maxReachCm,
        hts_shapes: htsInfo.shapes,
        sh_asset: baseOnly(si.shellParam),
        sh_schema_grade: phys.grade,
        spawn_bone_id: phys.spawnBoneId,
        pitch_deg: phys.pitchDeg,
        yaw_deg: phys.yawDeg,
        speed_cm_f: phys.speedCmF,
        life_or_dur_f: phys.lifeOrDurF,
        range_or_accel: phys.rangeOrAccel,
        spawn_offset_cm: phys.spawnOffsetCm,
        aux_vec1: phys.auxVec1,
        sh_flags_raw: phys.flagsHex,
        sh_ints_raw: shFup && shFup.ints.length ? shFup.ints.map((v, i) => `${i}:${v}`).join(',') : '-',
        sh_floats_raw: shFup && shFup.floats.length ? shFup.floats.map((v, i) => `${i}:${fmtNum(v, 4)}`).join(',') : '-',
        sh_vecs_raw: shFup && shFup.vecs.length ? shFup.vecs.map((v, i) => `${i}:(${fmtVec3(v)})`).join(',') : '-',
      });
    }
  }

  // 6) Finalize PEL -> EFL catalog rows with cross-reference counts
  const pelEflRows = [];
  for (const { pelPath, pelPathLow, pelRole, ent } of catalogEntries) {
    const eflNorm = normPath(ent.eflPath);
    const eflObj = eflByPath.get(eflNorm.toLowerCase()) || null;
    const rk = `${pelPathLow}|${ent.section}|${ent.uniqueId}`;
    pelEflRows.push({
      monster,
      pel_path: pelPath,
      pel_role: pelRole,
      pel_section: ent.section,
      entry_idx: ent.entryIdx,
      unique_id: ent.uniqueId,
      bone_id: ent.boneId,
      efl_path: eflNorm || '-',
      color_ctrl_path: ent.colorCtrlPath ? normPath(ent.colorCtrlPath) : '-',
      res_kind: ent.resKind,
      offset_xyz: fmtVec3(ent.offset),
      rot_xyz: fmtVec3(ent.rotation),
      scale_xyz: fmtVec3(ent.scale),
      flags34_hex: hex32(ent.flags34),
      bind_flags_hex: hex32(ent.bindFlags),
      param48_i32: ent.param48,
      cull_dist_f32: fmtNum(ent.cullDist, 2),
      color0_hex: hex32(ent.color0),
      color1_hex: hex32(ent.color1),
      rate_f32: fmtNum(ent.rate, 4),
      alpha_scale_f32: fmtNum(ent.alphaScale, 4),
      efl_in_arc: eflObj ? 1 : 0,
      efl_bytes: eflObj ? eflObj.byteLength : -1,
      efl_payload_bytes: eflObj ? eflObj.payloadSize : -1,
      efl_fps: eflObj ? fmtNum(eflObj.fps, 2) : '-1',
      efl_emitters: eflObj ? eflObj.emitterCount : -1,
      efl_groups: eflObj ? eflObj.groupCount : -1,
      efl_flags14_hex: eflObj ? hex32(eflObj.flags14) : '-',
      efl_draw_types: eflObj && eflObj.drawTypes ? eflObj.drawTypes : '-',
      efl_mod_types: eflObj && eflObj.modTypes ? eflObj.modTypes : '-',
      efl_extra_res: eflObj && eflObj.extraRes ? eflObj.extraRes : '-',
      efl_ref_assets: eflObj && eflObj.refAssets.length ? eflObj.refAssets.join(';') : '-',
      psl_ref_count: pslRefCounter.get(rk) || 0,
      shell_ef_ref_count: shellEfRefCounter.get(rk) || 0,
    });
  }

  return {
    pslRows,
    pelEflRows,
    shellRows,
    stats: {
      pslFiles: pslEntries.length,
      pelFiles: pelEntries.length,
      eflFiles: eflEntries.length,
      rShellFiles: rShellEntries.length,
    },
  };
}

export const PSL_VFX_HEADERS = [
  'monster', 'psl_path', 'bank', 'mot_slot', 'mot_id_bank1000',
  'lmt_frame_count', 'psl_frame_count', 'entry_flags',
  'channel', 'span_idx', 'start_frame', 'end_frame', 'duration_frames',
  'channel_param_hex', 'pel_list_type', 'pel_list_role', 'pel_unique_id',
  'pel_resolved', 'pel_path', 'pel_section', 'efl_path', 'res_kind',
  'bone_id', 'offset_xyz', 'rot_xyz', 'scale_xyz', 'bind_flags_hex',
  'color0_hex', 'rate_f32', 'cull_dist_f32', 'efl_emitters',
];

export const PEL_EFL_HEADERS = [
  'monster', 'pel_path', 'pel_role', 'pel_section', 'entry_idx',
  'unique_id', 'bone_id', 'efl_path', 'color_ctrl_path', 'res_kind',
  'offset_xyz', 'rot_xyz', 'scale_xyz', 'flags34_hex', 'bind_flags_hex',
  'param48_i32', 'cull_dist_f32', 'color0_hex', 'color1_hex',
  'rate_f32', 'alpha_scale_f32', 'efl_in_arc', 'efl_bytes',
  'efl_payload_bytes', 'efl_fps', 'efl_emitters', 'efl_groups',
  'efl_flags14_hex', 'efl_draw_types', 'efl_mod_types', 'efl_extra_res',
  'efl_ref_assets', 'psl_ref_count', 'shell_ef_ref_count',
];

export const SHELL_BALLISTICS_HEADERS = [
  'monster', 'shell_dir', 'rshell_path', 'shell_no',
  's_shell_id', 'shell_class', 'base_archetype',
  'sub_idx', 'sh_id', 'shell_scale', 'cmn_fup_raw',
  'has_bdd', 'bdd_paths',
  'ef_asset', 'ef_slots_raw', 'ef_resolved_efls',
  'snd_asset', 'snd_se_id', 'snd_param1', 'snd_raw',
  'hit_asset', 'hit_rows', 'hds_asset',
  'hds_start_f', 'hds_dur_f', 'hds_dmg', 'hds_reaction',
  'hds_element', 'hds_ailment', 'hds_hit_summary',
  'hts_max_reach_cm', 'hts_shapes',
  'sh_asset', 'sh_schema_grade', 'spawn_bone_id',
  'pitch_deg', 'yaw_deg', 'speed_cm_f', 'life_or_dur_f',
  'range_or_accel', 'spawn_offset_cm', 'aux_vec1', 'sh_flags_raw',
  'sh_ints_raw', 'sh_floats_raw', 'sh_vecs_raw',
];

// ---------------------------------------------------------------------------
// 8. Synthetic Self-Test (positive + fail-closed negative controls, 0 retail deps)
// ---------------------------------------------------------------------------

function buildSyntheticPsl() {
  // 2 slots: slot 0 empty, slot 1 active with 2 channels (ch0=common uid 7, ch3=unique uid 201)
  // Timeline: 3 runs -> [mask=0, dur=5], [mask=1|8, dur=10], [mask=1, dur=4], [mask=8, dur=3]
  // Expected: ch0 -> [5, 19) dur=14; ch3 -> [5, 15) dur=10 AND [19, 22) dur=3!
  const entryOff = 16;
  const subOff = 32;
  const tlOff = subOff + PSL_SUB_SIZE;
  const buf = Buffer.alloc(tlOff + 4 * 8, 0);
  buf.write('PSL\0', 0, 'latin1');
  buf.writeUInt16LE(2, 4);
  buf.writeUInt16LE(2, 6);
  buf.writeUInt32LE(0, 8);
  buf.writeUInt32LE(entryOff, 12);

  buf.writeUInt32LE(22, entryOff + 0);
  buf.writeUInt16LE(0, entryOff + 4);
  buf.writeUInt8(32, entryOff + 6);
  buf.writeUInt8(0, entryOff + 7);
  buf.writeUInt32LE(subOff, entryOff + 8);

  buf.writeUInt32LE((1 << 0) | (1 << 3), subOff + 0);
  buf.writeUInt16LE(7, subOff + 4 + 0 * 2);
  buf.writeUInt16LE(201, subOff + 4 + 3 * 2);
  buf.writeUInt32LE(3, subOff + 0x44 + 0 * 4);
  buf.writeUInt32LE(4, subOff + 0x44 + 3 * 4);
  buf.writeUInt32LE(0, subOff + 0xc4 + 0 * 4);
  buf.writeUInt32LE(1, subOff + 0xc4 + 3 * 4);
  buf.writeUInt32LE(4, subOff + 0x144);
  buf.writeUInt32LE(tlOff, subOff + 0x148);

  const runs = [[0, 5], [9, 10], [1, 4], [8, 3]];
  runs.forEach(([m, d], idx) => {
    buf.writeUInt32LE(m, tlOff + idx * 8);
    buf.writeUInt32LE(d, tlOff + idx * 8 + 4);
  });
  return buf;
}

function buildSyntheticPel() {
  const parts = [];
  const hdr = Buffer.alloc(8);
  hdr.write('PEL\0', 0, 'latin1');
  hdr.writeUInt32LE(15, 4);
  parts.push(hdr);

  const makeEntry = (eflPath, ccPath, uid, boneId, off, sc, resKind) => {
    const p1 = Buffer.from(eflPath, 'latin1');
    const p2 = Buffer.from(ccPath, 'latin1');
    const b = Buffer.alloc(1 + p1.length + 1 + p2.length + PEL_STRUCT_SIZE, 0);
    let p = 0;
    b.writeUInt8(p1.length, p++);
    p1.copy(b, p); p += p1.length;
    b.writeUInt8(p2.length, p++);
    p2.copy(b, p); p += p2.length;
    const s = b.subarray(p);
    s.writeFloatLE(off[0], 0x00); s.writeFloatLE(off[1], 0x04); s.writeFloatLE(off[2], 0x08);
    s.writeFloatLE(sc[0], 0x20); s.writeFloatLE(sc[1], 0x24); s.writeFloatLE(sc[2], 0x28);
    s.writeUInt16LE(uid, 0x30);
    s.writeUInt16LE(boneId, 0x32);
    s.writeUInt32LE(0x00010000, 0x38);
    s.writeUInt8(resKind, 0x3d);
    s.writeFloatLE(900.0, 0x58);
    s.writeUInt32LE(0xff112233, 0x60);
    s.writeFloatLE(1.25, 0x78);
    s.writeFloatLE(0.75, 0x9c);
    return b;
  };

  // sec0: 0 entries
  const c0 = Buffer.alloc(4); c0.writeUInt32LE(0, 0); parts.push(c0);
  // sec1: 1 entry
  const c1 = Buffer.alloc(4); c1.writeUInt32LE(1, 0); parts.push(c1);
  parts.push(makeEntry('effect\\test\\fx_001', '\0', 201, 4, [10, -20, 30], [1.5, 1.5, 1.5], 0));
  // sec2: 1 entry (world-space shell VFX)
  const c2 = Buffer.alloc(4); c2.writeUInt32LE(1, 0); parts.push(c2);
  parts.push(makeEntry('effect\\test\\fx_sh', 'effect\\cc\\c01', 12, 0xffff, [0, 0, 0], [2, 2, 2], 1));
  return Buffer.concat(parts);
}

function buildSyntheticEfl() {
  const pay = Buffer.alloc(0x220, 0);
  const coreOff = 0x20;
  const drawOff = 0x100;
  const extraOff = 0x200;
  // Emitter 0 descriptor @0x00
  pay.writeUInt32LE((coreOff << 8) | 0x00, 0);
  pay.writeUInt32LE((drawOff << 8) | 0x05, 4);
  pay.writeUInt32LE((0x10 << 8) | 0x12, 8);
  pay.writeUInt32LE((0x00 << 8) | 0x02, 12);
  // Draw inline texture path @ drawOff + 112
  pay.write('effect\\base\\tex_synth\0', drawOff + 112, 'latin1');
  // Extra chained res @ extraOff
  pay.writeUInt16LE(12, extraOff + 10);
  pay.write('effect\\cm\\cm_sub\0', extraOff + 12, 'latin1');

  const hdr = Buffer.alloc(EFL_HEADER_SIZE, 0);
  hdr.write('EFL\0', 0, 'latin1');
  hdr.writeUInt32LE(EFL_VERSION, 4);
  hdr.writeUInt32LE(pay.length, 8);
  hdr.writeFloatLE(60.0, 0x0c);
  hdr.writeUInt16LE(1, 0x10);
  hdr.writeUInt16LE(2, 0x12);
  hdr.writeUInt32LE(0x100, 0x14);
  hdr.writeUInt32LE(extraOff, 0x2c);
  return Buffer.concat([hdr, pay]);
}

function buildSyntheticXfsEfParam() {
  // Minimal XFS v16.1 for rShellEffectParam (0x1eb12c38) with 1 cParam(listId=0, uniqueId=12)
  const names = ['mQuality', 'mParamList', 'mAutoDelete', 'mpArray', 'listId', 'uniqueId'];
  const classDefs = [
    { hash: T_RSHELL_EF, props: [{ n: 0, t: 6, a: 0x91, sz: 4 }, { n: 1, t: 1, a: 0, sz: 4 }] },
    { hash: 0x71134d41, props: [{ n: 2, t: 3, a: 0, sz: 1 }, { n: 3, t: 2, a: 0xa0, sz: 4 }] },
    { hash: 0x65149ede, props: [{ n: 4, t: 6, a: 0, sz: 4 }, { n: 5, t: 10, a: 0, sz: 4 }] },
  ];
  const offTableSize = classDefs.length * 4;
  let cur = offTableSize;
  const classOffsets = [];
  for (const cd of classDefs) {
    classOffsets.push(cur);
    cur += 8 + cd.props.length * XFS_PROP_STRIDE;
  }
  const strOffsets = [];
  const strBufs = [];
  for (const nm of names) {
    strOffsets.push(cur);
    const sb = Buffer.from(nm + '\0', 'latin1');
    strBufs.push(sb);
    cur += sb.length;
  }
  const schema = Buffer.alloc(cur, 0);
  classOffsets.forEach((o, i) => schema.writeUInt32LE(o, i * 4));
  classDefs.forEach((cd, i) => {
    const co = classOffsets[i];
    schema.writeUInt32LE(cd.hash >>> 0, co);
    schema.writeUInt32LE(cd.props.length, co + 4);
    cd.props.forEach((pr, j) => {
      const po = co + 8 + j * XFS_PROP_STRIDE;
      schema.writeUInt32LE(strOffsets[pr.n], po);
      schema.writeUInt8(pr.t, po + 4);
      schema.writeUInt8(pr.a, po + 5);
      schema.writeUInt16LE(pr.sz, po + 6);
    });
  });
  strBufs.forEach((sb, i) => sb.copy(schema, strOffsets[i]));

  // Build payload bottom-up
  const p2 = Buffer.alloc(24);
  p2.writeUInt32LE((2 << 16) | (2 << 1) | 1, 0); // id=2, cls=2, def=1
  p2.writeUInt32LE(20, 4);
  p2.writeUInt32LE(1, 8); p2.writeUInt32LE(0, 12);   // listId=0
  p2.writeUInt32LE(1, 16); p2.writeInt32LE(12, 20);  // uniqueId=12

  const p1Head = Buffer.alloc(17);
  p1Head.writeUInt32LE((1 << 16) | (1 << 1) | 1, 0); // id=1, cls=1, def=1
  p1Head.writeUInt32LE(13 + p2.length, 4);
  p1Head.writeUInt32LE(1, 8); p1Head.writeUInt8(0, 12); // mAutoDelete=false
  p1Head.writeUInt32LE(1, 13);                          // mpArray count=1
  const p1 = Buffer.concat([p1Head, p2]);

  const p0Head = Buffer.alloc(20);
  p0Head.writeUInt32LE((0 << 16) | (0 << 1) | 1, 0); // id=0, cls=0, def=1
  p0Head.writeUInt32LE(16 + p1.length, 4);
  p0Head.writeUInt32LE(1, 8); p0Head.writeUInt32LE(2, 12); // mQuality=2
  p0Head.writeUInt32LE(1, 16);                              // mParamList count=1
  const payload = Buffer.concat([p0Head, p1]);

  const hdr = Buffer.alloc(0x18, 0);
  hdr.write('XFS\0', 0, 'latin1');
  hdr.writeUInt16LE(16, 4); hdr.writeUInt16LE(1, 6);
  hdr.writeUInt32LE(3, 8);
  hdr.writeUInt32LE(classDefs.length, 16);
  hdr.writeUInt32LE(schema.length, 20);
  return Buffer.concat([hdr, schema, payload]);
}

function assert(cond, msg) {
  if (!cond) throw new Error(`SELFTEST ASSERTION FAILED: ${msg}`);
}

function assertThrows(fn, label) {
  let threw = false;
  try { fn(); } catch { threw = true; }
  if (!threw) throw new Error(`SELFTEST NEGATIVE CONTROL FAILED (did not throw): ${label}`);
}

export function runSelfTest() {
  // 1. PSL positive + negative
  const pslBuf = buildSyntheticPsl();
  const psl = parsePslFull(pslBuf, 'synth.psl');
  assert(psl.slots.length === 1, 'PSL active slot count');
  assert(psl.slots[0].activeSpans.length === 3, 'PSL multi-burst span expansion');
  const [s0, s1, s2] = psl.slots[0].activeSpans;
  assert(s0.channel === 0 && s0.startFrame === 5 && s0.endFrame === 19 && s0.duration === 14 && s0.pelUniqueId === 7, 'PSL ch0 span');
  assert(s1.channel === 3 && s1.startFrame === 5 && s1.endFrame === 15 && s1.spanIdx === 0 && s1.pelUniqueId === 201, 'PSL ch3 burst0');
  assert(s2.channel === 3 && s2.startFrame === 19 && s2.endFrame === 22 && s2.spanIdx === 1 && s2.channelParam === 1, 'PSL ch3 burst1');

  const badPslMagic = Buffer.from(pslBuf); badPslMagic.write('BAD\0', 0);
  assertThrows(() => parsePslFull(badPslMagic), 'PSL bad magic');
  const badPslVer = Buffer.from(pslBuf); badPslVer.writeUInt16LE(99, 4);
  assertThrows(() => parsePslFull(badPslVer), 'PSL bad version');
  assertThrows(() => parsePslFull(pslBuf.subarray(0, pslBuf.length - 4)), 'PSL truncated timeline');

  // 2. PEL positive + negative
  const pelBuf = buildSyntheticPel();
  const pel = parsePel(pelBuf, 'synth.pel');
  assert(pel.sections[0].length === 0 && pel.sections[1].length === 1 && pel.sections[2].length === 1, 'PEL 3-section counts');
  assert(pel.sections[1][0].uniqueId === 201 && pel.sections[1][0].boneId === 4 && pel.sections[1][0].resKind === 'EFL', 'PEL sec1 fields');
  assert(pel.sections[2][0].uniqueId === 12 && pel.sections[2][0].boneId === -1 && pel.sections[2][0].resKind === 'EST', 'PEL sec2 fields');
  assert(pel.sections[2][0].colorCtrlPath === 'effect\\cc\\c01' && pel.sections[1][0].colorCtrlPath === '', 'PEL colorCtrlPath');

  assertThrows(() => parsePel(Buffer.concat([pelBuf, Buffer.from([0])])), 'PEL trailing byte fail-closed');
  const badPelVer = Buffer.from(pelBuf); badPelVer.writeUInt32LE(14, 4);
  assertThrows(() => parsePel(badPelVer), 'PEL bad version');

  // 3. EFL positive + negative
  const eflBuf = buildSyntheticEfl();
  const efl = parseEfl(eflBuf, 'synth.efl');
  assert(efl.emitterCount === 1 && efl.groupCount === 2 && efl.fps === 60, 'EFL header fields');
  assert(efl.drawTypes === '5:1' && efl.modTypes === '2:1', 'EFL emitter histograms');
  assert(efl.refAssets.includes('effect/base/tex_synth'), 'EFL draw resource path');
  assert(efl.extraRes === 'effect/cm/cm_sub', 'EFL extraResOff chained resource');

  assertThrows(() => parseEfl(eflBuf.subarray(0, eflBuf.length - 1)), 'EFL payload size mismatch');
  const badEflVer = Buffer.from(eflBuf); badEflVer.writeUInt32LE(0x11111111, 4);
  assertThrows(() => parseEfl(badEflVer), 'EFL bad version');

  // 4. XFS rShellEffectParam positive + negative
  const efXfsBuf = buildSyntheticXfsEfParam();
  const efParsed = parseRShellEffectParam(efXfsBuf, 'synth.ef');
  assert(efParsed.length === 1 && efParsed[0].listId === 0 && efParsed[0].uniqueId === 12, 'XFS rShellEffectParam decode');
  assertThrows(() => parseRShellEffectParam(Buffer.concat([efXfsBuf, Buffer.from([0])])), 'XFS trailing byte fail-closed');
  assertThrows(() => parseRShell(efXfsBuf), 'XFS wrong root class hash fail-closed');

  // 5. Physics decoder & CRC32 determinism
  const p0 = decodeShellPhysics('uShellEmBase00', { ints: [3, -1, 1], floats: [5, -18, 60, 180, -45, 45, 50], vecs: [[0, -80, 80]] });
  assert(p0.grade === '[C]' && p0.spawnBoneId === 3 && p0.speedCmF === '60' && p0.lifeOrDurF === '180', 'Base00 physics decode');
  const p50 = decodeShellPhysics('uShellEmBase50', {
    ints: [3, 0, 0, 0, 0, -1, -1, -1, 0, -1, -1],
    floats: [0, 0, -40, 5, -5, 5, 4, 0.1, 1.3, 0, 0, 0, 0, 100, 1000, 20000],
    vecs: [[0, -150, 200]],
  });
  assert(p50.grade === '[C]' && p50.speedCmF === '100->1000->20000' && p50.lifeOrDurF === '1.3', 'Base50 physics decode');
  const pUnk = decodeShellPhysics('uShellEmBase99', { ints: [1], floats: [2], vecs: [] });
  assert(pUnk.grade === '[U]' && pUnk.speedCmF === '-', 'Unknown archetype fail-safe [U]');
  assert(stdCrc32('123456789') === 0xcbf43926 && jamCrc32('123456789') === ((~0xcbf43926) >>> 0), 'CRC32/JamCRC32 vector');

  console.log('SELFTEST PASS: all positive and negative fail-closed controls passed (PSL/PEL/EFL/XFS/Physics/CRC32).');
}

// ---------------------------------------------------------------------------
// 9. CLI Runner
// ---------------------------------------------------------------------------

const USAGE_TEXT =
  'Usage: node MHGU/tools/mhgu/build-monster-vfx-shell-kb.mjs [--selftest] [--run] ' +
  '[--arc-dir <dir>] [--out <dir>] [--flat <file>]\n' +
  '  Env: MHGU_ARC_DIR or MHGU_ROMFS, MHGU_KB_OUT (or MHGU_KB_OUT_DIR), MHGU_FLAT (optional)';

function parseArgs(argv) {
  const opts = {
    selftest: false,
    run: false,
    arcDir: resolveEnemyArcDirFromEnv(),
    outDir: process.env.MHGU_KB_OUT || process.env.MHGU_KB_OUT_DIR || null,
    flatPath: process.env.MHGU_FLAT || process.env.MHGU_FLAT_BIN || process.env.FLAT || null,
  };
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
    else if (a === '--arc-dir') { opts.arcDir = nextVal(a, i); i++; }
    else if (a === '--out' || a === '--out-dir') { opts.outDir = nextVal(a, i); i++; }
    else if (a === '--flat') { opts.flatPath = nextVal(a, i); i++; }
    else throw new Error(`Unknown argument: ${a}`);
  }
  return opts;
}

function runAll(opts) {
  if (!opts.arcDir) throw new Error('Missing arc-dir: pass --arc-dir <dir> or set MHGU_ARC_DIR / MHGU_ROMFS');
  if (!opts.outDir) throw new Error('Missing out-dir: pass --out <dir> or set MHGU_KB_OUT');
  if (!fs.existsSync(opts.arcDir)) throw new Error(`arc-dir not found: ${opts.arcDir}`);
  fs.mkdirSync(opts.outDir, { recursive: true });

  let shellRegistry = null;
  if (opts.flatPath && fs.existsSync(opts.flatPath)) {
    const flatBuf = fs.readFileSync(opts.flatPath);
    shellRegistry = extractShellRegistryFromFlat(flatBuf);
    console.log(`Loaded ARM32 shell registry: ${shellRegistry.dtiCount} DTIs, ${shellRegistry.byHash.size} rShell hash entries`);
  } else {
    console.log('Running without --flat (base archetypes inferred from shell directory naming)');
  }

  const arcFiles = fs.readdirSync(opts.arcDir).filter((f) => /^em\d{3}_\d{2}\.arc$/i.test(f)).sort();
  if (arcFiles.length === 0) throw new Error(`No large monster emNNN_VV.arc files found in ${opts.arcDir}`);

  const allPslRows = [];
  const allPelEflRows = [];
  const allShellRows = [];
  const noShellMonsters = [];
  let totalPslFiles = 0, totalPelFiles = 0, totalEflFiles = 0, totalRShellFiles = 0;

  for (const f of arcFiles) {
    const monster = f.replace(/\.arc$/i, '');
    const arcBuf = fs.readFileSync(path.join(opts.arcDir, f));
    const res = extractMonsterVfxAndShells(monster, arcBuf, shellRegistry);
    allPslRows.push(...res.pslRows);
    allPelEflRows.push(...res.pelEflRows);
    allShellRows.push(...res.shellRows);
    totalPslFiles += res.stats.pslFiles;
    totalPelFiles += res.stats.pelFiles;
    totalEflFiles += res.stats.eflFiles;
    totalRShellFiles += res.stats.rShellFiles;
    if (res.stats.rShellFiles === 0) noShellMonsters.push(monster);
  }

  const outputs = [
    { name: 'gu-psl-vfx-events-all.tsv', headers: PSL_VFX_HEADERS, rows: allPslRows },
    { name: 'gu-pel-efl-catalog-all.tsv', headers: PEL_EFL_HEADERS, rows: allPelEflRows },
    { name: 'gu-shell-ballistics-all.tsv', headers: SHELL_BALLISTICS_HEADERS, rows: allShellRows },
  ];

  console.log(`Processed ${arcFiles.length} large monsters: PSL=${totalPslFiles} PEL=${totalPelFiles} EFL=${totalEflFiles} rShell=${totalRShellFiles}`);
  console.log(`Monsters with 0 rShell containers (${noShellMonsters.length}): ${noShellMonsters.join(', ')}`);

  for (const o of outputs) {
    const outPath = path.join(opts.outDir, o.name);
    const tsv = formatTsv(o.headers, o.rows);
    fs.writeFileSync(outPath, tsv, 'utf8');
    const hash = sha256Hex(Buffer.from(tsv, 'utf8'));
    console.log(`WROTE ${outPath} | rows=${o.rows.length} | cols=${o.headers.length} | bytes=${Buffer.byteLength(tsv, 'utf8')} | sha256=${hash}`);
  }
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
    if (!opts.arcDir || !opts.outDir) {
      console.error(`ERROR: --run requires --arc-dir (or MHGU_ARC_DIR / MHGU_ROMFS) and --out (or MHGU_KB_OUT).\n${USAGE_TEXT}`);
      process.exit(2);
    }
    runAll(opts);
  }
}
