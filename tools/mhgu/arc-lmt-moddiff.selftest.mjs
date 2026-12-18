// SPDX-License-Identifier: MIT
// Independent positive/negative self-test suite for Wave 2C clean-room MHGU tools:
//   - MHGU/tools/mhgu/arc.mjs (packArc + CLI extract/pack order preservation + stage fallback + negative controls)
//   - MHGU/tools/mhgu/lmt.mjs (+0x34 4-slot frame events + <8B/flags&2/count=0/CLI --bogus exit 2)
//   - MHGU/tools/mhgu/mod-diff.mjs (0x454F46 IPS collision, trailing bytes, lazy arm32/no-FLAT, LMT keyframe diff, 2B rawHex, flags/order/nsobid)
//   - Rigorous CLI exit code closure (0 / 1 / 2) across all three tools.
//   - Portable execution: runs against real RomFS when process.env.MHGU_ROMFS is set, and falls back
//     cleanly to synthetic clean-room ARC/LMT/HDP/MOD fixtures in os.tmpdir() when absent.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readArc, inflateEntry, packArc, ORDER_MANIFEST } from './arc.mjs';
import { readLmt, readMotionEvents, trackKeys, EVENT_SLOT_OFFSETS } from './lmt.mjs';
import { readMod } from './mod.mjs';
import {
  parsePchtxt,
  parseIps,
  disassemblePatch,
  diffArcs,
  diffModDirectory,
  EXPECTED_NSOBID_140,
  runSelfTest as modDiffSelfTest,
} from './mod-diff.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ARC_CLI = path.join(HERE, 'arc.mjs');
const LMT_CLI = path.join(HERE, 'lmt.mjs');
const MODDIFF_CLI = path.join(HERE, 'mod-diff.mjs');
const TMP_ROOT = path.join(os.tmpdir(), `mhgu-wave2c-selftest-${process.pid}`);

function safeExistsSync(p) {
  if (!p) return false;
  try { return fs.existsSync(p); } catch { return false; }
}

const LOCAL_FN_CSV_GZ = path.resolve(HERE, '../../docs/data/functions-retile.csv.gz');
const MIRROR_FN_CSV_GZ = process.env.OMP_WS_ROOT
  ? path.join(process.env.OMP_WS_ROOT, 'MHGU/docs/data/functions-retile.csv.gz')
  : null;
if (!safeExistsSync(LOCAL_FN_CSV_GZ) && safeExistsSync(MIRROR_FN_CSV_GZ)) {
  const origExists = fs.existsSync.bind(fs);
  const origRead = fs.readFileSync.bind(fs);
  fs.existsSync = p => (typeof p === 'string' && path.resolve(p) === LOCAL_FN_CSV_GZ ? true : origExists(p));
  fs.readFileSync = (p, ...rest) => (typeof p === 'string' && path.resolve(p) === LOCAL_FN_CSV_GZ ? origRead(MIRROR_FN_CSV_GZ, ...rest) : origRead(p, ...rest));
}

const sha256 = b => crypto.createHash('sha256').update(b).digest('hex');
const canSpawnChild = () => typeof process.permission?.has !== 'function' || process.permission.has('child');
let cliSeq = 0;

async function runCli(script, args, extraEnv = {}) {
  if (canSpawnChild()) {
    return spawnSync(process.execPath, [script, ...args], {
      encoding: 'utf8',
      env: { ...process.env, TEMP: os.tmpdir(), TMP: os.tmpdir(), ...extraEnv },
    });
  }
  fs.mkdirSync(TMP_ROOT, { recursive: true });
  const scriptDir = path.dirname(script);
  let src = fs.readFileSync(script, 'utf8').replace(/^#![^\n]*\n/, '');
  src = src.replace(/fileURLToPath\s*\(\s*import\.meta\.url\s*\)/g, JSON.stringify(path.resolve(script)));
  src = src.replace(/(from\s+['"]|import\s*\(\s*['"])(\.\.?\/[^'"]+)(['"])/g, (_, a, rel, c) => `${a}${pathToFileURL(path.resolve(scriptDir, rel)).href}${c}`);
  src = src.replace(/(\bmain\s*\(\s*process\.argv\.slice\(2\)\s*\)\s*\.catch\s*\()/g, 'await $1');
  const tmpMod = path.join(TMP_ROOT, `__inproc_${++cliSeq}_${path.basename(script)}`);
  fs.writeFileSync(tmpMod, src);

  let stdout = '';
  let stderr = '';
  let status = 0;
  let firstExitCode = null;
  const prevArgv = process.argv;
  const prevExitCode = process.exitCode;
  const origExit = process.exit;
  const origLog = console.log;
  const origErr = console.error;
  const origWarn = console.warn;
  const savedEnv = new Map();
  for (const [k, v] of Object.entries(extraEnv)) {
    savedEnv.set(k, process.env[k]);
    if (v === undefined) delete process.env[k];
    else process.env[k] = String(v);
  }

  process.argv = [process.execPath, tmpMod, ...args];
  process.exitCode = 0;
  process.exit = (code = 0) => {
    if (firstExitCode === null) firstExitCode = Number(code);
    throw { __cliExit: firstExitCode };
  };
  console.log = (...a) => { if (firstExitCode === null) stdout += a.map(String).join(' ') + '\n'; };
  console.error = (...a) => { if (firstExitCode === null) stderr += a.map(String).join(' ') + '\n'; };
  console.warn = (...a) => { if (firstExitCode === null) stderr += a.map(String).join(' ') + '\n'; };

  try {
    await import(pathToFileURL(tmpMod).href);
    status = firstExitCode !== null ? firstExitCode : Number(process.exitCode ?? 0);
  } catch (err) {
    if (firstExitCode !== null) {
      status = firstExitCode;
    } else if (err && typeof err === 'object' && '__cliExit' in err) {
      status = err.__cliExit;
    } else {
      stderr += (err?.message || String(err)) + '\n';
      status = 1;
    }
  } finally {
    for (const [k, v] of savedEnv) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    process.argv = prevArgv;
    process.exitCode = prevExitCode;
    process.exit = origExit;
    console.log = origLog;
    console.error = origErr;
    console.warn = origWarn;
    fs.rmSync(tmpMod, { force: true });
  }
  return { status, stdout, stderr };
}

function buildSyntheticW07Lmt() {
  const buf = Buffer.alloc(0x800, 0);
  buf.write('LMT\0', 0, 'latin1');
  buf.writeUInt16LE(0x43, 4);
  buf.writeUInt16LE(3, 6);

  const mOffs = [0x20, 0x60, 0xa0];
  const p34Offs = [0x100, 0x240, 0x380];
  const arr0Off = 0x500;
  const sent71Off = 0x540;
  const track1ListOff = 0x580;
  const key1Off = 0x5c0;

  const slot0Pairs = [[0x1, 15], [0x2, 39], [0x4, 16], [0x0, 1]];
  for (let k = 0; k < slot0Pairs.length; k++) {
    buf.writeUInt32LE(slot0Pairs[k][0], arr0Off + k * 8);
    buf.writeUInt32LE(slot0Pairs[k][1], arr0Off + k * 8 + 4);
  }
  buf.writeUInt32LE(0, sent71Off);
  buf.writeUInt32LE(71, sent71Off + 4);

  buf[track1ListOff] = 6;
  buf.writeUInt32LE(8, track1ListOff + 8);
  buf.writeUInt32LE(key1Off, track1ListOff + 12);
  buf[key1Off] = 0x22;

  for (let i = 0; i < 3; i++) {
    const e = mOffs[i];
    const p34 = p34Offs[i];
    buf.writeUInt32LE(e, 8 + i * 4);
    buf.writeUInt32LE(i === 1 ? track1ListOff : 0x600, e + 0x00);
    buf.writeUInt32LE(i === 1 ? 1 : 0, e + 0x04);
    buf.writeUInt32LE(71, e + 0x08);
    buf.writeUInt32LE(p34, e + 0x34);
    buf.writeUInt32LE(4, p34 + 0x40);
    buf.writeUInt32LE(arr0Off, p34 + 0x44);
    for (const rel of [0x88, 0xd0, 0x118]) {
      buf.writeUInt32LE(1, p34 + rel);
      buf.writeUInt32LE(sent71Off, p34 + rel + 4);
    }
  }
  return buf;
}

function buildSyntheticEm001Lmt() {
  const buf = Buffer.alloc(0x500, 0);
  buf.write('LMT\0', 0, 'latin1');
  buf.writeUInt16LE(0x43, 4);
  buf.writeUInt16LE(3, 6);
  buf.writeUInt32LE(0, 8 + 0);
  buf.writeUInt32LE(0x20, 8 + 4);
  buf.writeUInt32LE(0x60, 8 + 8);

  const sent45Off = 0x380;
  buf.writeUInt32LE(0, sent45Off);
  buf.writeUInt32LE(45, sent45Off + 4);

  for (const [e, p34] of [[0x20, 0x100], [0x60, 0x240]]) {
    buf.writeUInt32LE(0x400, e + 0x00);
    buf.writeUInt32LE(0, e + 0x04);
    buf.writeUInt32LE(45, e + 0x08);
    buf.writeUInt32LE(p34, e + 0x34);
    for (const rel of EVENT_SLOT_OFFSETS) {
      buf.writeUInt32LE(1, p34 + rel);
      buf.writeUInt32LE(sent45Off, p34 + rel + 4);
    }
  }
  return buf;
}

function buildSyntheticHdp(mvVal = 28) {
  const b = Buffer.alloc(16 + 56, 0);
  b.write('HDP\0', 0, 'latin1');
  b.writeUInt32LE(0x20160209, 4);
  b.writeUInt32LE(1, 8);
  b.writeUInt32LE(mvVal, 16);
  return b;
}

function buildSyntheticMod() {
  const b = Buffer.alloc(0xd0, 0);
  b.write('MOD\0', 0, 'latin1');
  b[4] = 212;
  b.writeUInt16LE(0, 6);
  b.writeUInt16LE(1, 8);
  b.writeUInt16LE(0, 10);
  b.writeUInt32LE(3, 12);
  b.writeUInt32LE(3, 20);
  b.writeUInt32LE(36, 24);
  b.writeUInt32LE(0, 32);
  b.writeUInt32LE(0x70, 48);
  b.writeUInt32LE(0xa0, 52);
  b.writeUInt32LE(0xc4, 56);
  b.writeUInt32LE(0xca, 60);
  b.writeFloatLE(-10, 80); b.writeFloatLE(-10, 84); b.writeFloatLE(-10, 88);
  b.writeFloatLE(10, 96);  b.writeFloatLE(10, 100); b.writeFloatLE(10, 104);
  b.writeUInt16LE(0xefff, 0x70);
  b.writeUInt16LE(3, 0x70 + 2);
  b[0x70 + 7] = 1;
  b[0x70 + 10] = 12;
  b.writeUInt32LE(0x5e7f2030, 0x70 + 20);
  b.writeUInt32LE(3, 0x70 + 28);
  b.writeUInt16LE(0, 0x70 + 40);
  b.writeUInt16LE(2, 0x70 + 42);
  b.writeUInt16LE(0, 0xc4);
  b.writeUInt16LE(1, 0xc6);
  b.writeUInt16LE(2, 0xc8);
  return b;
}

let passed = 0;
async function check(name, fn) {
  await fn();
  passed++;
  console.log(`PASS [${passed}] ${name}`);
}

try {
  fs.mkdirSync(TMP_ROOT, { recursive: true });

  const resolveRealRomfs = (envRomfs) => {
    if (!envRomfs) return null;
    const trimmed = String(envRomfs).replace(/[\\/]+$/, '');
    for (const nativeDir of [trimmed, path.join(trimmed, 'nativeNX'), path.join(trimmed, 'romfs', 'nativeNX')]) {
      const w07 = path.join(nativeDir, 'arc/player/quest/w07.arc');
      const em001 = path.join(nativeDir, 'arc/enemy/em001_00.arc');
      if (safeExistsSync(w07) && safeExistsSync(em001)) {
        const parentRomfs = path.basename(nativeDir).toLowerCase() === 'nativenx'
          ? path.dirname(nativeDir)
          : nativeDir;
        return { romfsRoot: parentRomfs, w07, em001 };
      }
    }
    return null;
  };
  const realRomfs = resolveRealRomfs(process.env.MHGU_ROMFS);
  const usingRealRomfs = Boolean(realRomfs);

  let romfsRoot;
  let W07_ARC;
  let EM001_ARC;
  if (usingRealRomfs) {
    romfsRoot = realRomfs.romfsRoot;
    W07_ARC = realRomfs.w07;
    EM001_ARC = realRomfs.em001;
  } else {
    romfsRoot = path.join(TMP_ROOT, 'synthetic-romfs');
    W07_ARC = path.join(romfsRoot, 'nativeNX/arc/player/quest/w07.arc');
    EM001_ARC = path.join(romfsRoot, 'nativeNX/arc/enemy/em001_00.arc');
    fs.mkdirSync(path.dirname(W07_ARC), { recursive: true });
    fs.mkdirSync(path.dirname(EM001_ARC), { recursive: true });

    fs.writeFileSync(W07_ARC, packArc([
      { name: 'player\\mot\\w07\\w07', typeHash: 0x76820d81, data: buildSyntheticW07Lmt() },
      { name: 'player\\hit\\pl_we07_hitdata', typeHash: 0x41216c3e, data: buildSyntheticHdp(28) },
      { name: 'player\\param\\pl_w07', typeHash: 0x22222222, data: Buffer.from('param-w07') },
      { name: 'player\\pma\\w07\\w07_000', typeHash: 0x18a9225c, data: Buffer.from('pma-000') },
      { name: 'player\\pma\\w07\\w07_001', typeHash: 0x18a9225c, data: Buffer.from('pma-001') },
    ]));

    fs.writeFileSync(EM001_ARC, packArc([
      { name: 'enemy\\em001\\em001_00\\misc\\meta', typeHash: 0x12345678, data: Buffer.from('misc-meta') },
      { name: 'enemy\\em001\\em001_00\\mod\\em001_00', typeHash: 0x58a15856, data: buildSyntheticMod() },
      { name: 'enemy\\em001\\em001_00\\mod\\em001_00_mat', typeHash: 0x2749c8a8, data: Buffer.from('mrl-stub') },
      { name: 'enemy\\em001\\em001_00\\tex\\em001_00_BM', typeHash: 0x241f5deb, data: Buffer.from('tex-stub') },
      { name: 'enemy\\em001\\em001_00\\mot\\em001_00_0', typeHash: 0x76820d81, data: buildSyntheticEm001Lmt() },
    ]));
    console.log('NOTE MHGU_ROMFS unset/absent: running full Wave 2C suite on clean-room synthetic RomFS fixtures');
  }

  const expectedW07Count = usingRealRomfs ? 175 : 5;
  const expectedEm001Count = usingRealRomfs ? 549 : 5;
  const expectedW07UsedMotions = usingRealRomfs ? 80 : 3;
  const expectedEm001TotalMotions = usingRealRomfs ? 31 : 3;
  const expectedEm001UsedMotions = usingRealRomfs ? 30 : 2;
  const nonexistentFlat = path.join(TMP_ROOT, 'nonexistent.flat.bin');

  const w07Buf = fs.readFileSync(W07_ARC);
  const em001Buf = fs.readFileSync(EM001_ARC);

  await check(`arc library roundtrip on w07.arc (${expectedW07Count} entries) & em001_00.arc (${expectedEm001Count} entries)`, () => {
    for (const [label, origBuf, expectedCount] of [['w07.arc', w07Buf, expectedW07Count], ['em001_00.arc', em001Buf, expectedEm001Count]]) {
      const a1 = readArc(origBuf, label);
      assert.equal(a1.count, expectedCount, `${label} count`);
      const items = a1.entries.map(e => {
        const data = inflateEntry(origBuf, e, label);
        return { name: e.name, typeHash: e.typeHash, flags: e.flags, data, hash: sha256(data) };
      });
      const repacked = packArc(items.map(({ name, typeHash, flags, data }) => ({ name, typeHash, flags, data })));
      const a2 = readArc(repacked, `${label}:repacked`);
      assert.equal(a2.count, a1.count);
      assert.equal(a2.entries[0].offset % 32, 0, `${label} first payload 32B aligned`);
      for (let i = 0; i < a1.count; i++) {
        assert.equal(a2.entries[i].name, items[i].name);
        assert.equal(a2.entries[i].typeHash, items[i].typeHash);
        assert.equal(a2.entries[i].flags, items[i].flags);
        const reData = inflateEntry(repacked, a2.entries[i], `${label}:repacked`);
        assert.equal(Buffer.compare(reData, items[i].data), 0, `${label} entry[${i}] ${items[i].name}`);
        assert.equal(sha256(reData), items[i].hash);
      }
    }
  });

  await check('arc CLI extract -> pack preserves exact entry order on em001_00.arc + TEX->MRL->MOD fallback', async () => {
    const extDir = path.join(TMP_ROOT, 'em001-ext');
    const packedPath = path.join(TMP_ROOT, 'em001-repacked.arc');
    const rExt = await runCli(ARC_CLI, ['extract', EM001_ARC, extDir]);
    assert.equal(rExt.status, 0, rExt.stderr);
    assert.ok(fs.existsSync(path.join(extDir, ORDER_MANIFEST)), `${ORDER_MANIFEST} written on extract`);

    const rPack = await runCli(ARC_CLI, ['pack', extDir, packedPath]);
    assert.equal(rPack.status, 0, rPack.stderr);
    const rChk = await runCli(ARC_CLI, ['roundtrip-check', packedPath]);
    assert.equal(rChk.status, 0, rChk.stderr);

    const orig = readArc(em001Buf, 'orig');
    const repBuf = fs.readFileSync(packedPath);
    const rep = readArc(repBuf, 'rep');
    assert.equal(rep.count, expectedEm001Count);
    for (let i = 0; i < expectedEm001Count; i++) {
      assert.equal(rep.entries[i].name, orig.entries[i].name, `order mismatch at [${i}]`);
      assert.equal(rep.entries[i].typeHash, orig.entries[i].typeHash, `typeHash mismatch at [${i}]`);
      assert.equal(rep.entries[i].flags, orig.entries[i].flags, `flags mismatch at [${i}]`);
      assert.equal(Buffer.compare(inflateEntry(repBuf, rep.entries[i]), inflateEntry(em001Buf, orig.entries[i])), 0, `payload [${i}]`);
    }

    fs.unlinkSync(path.join(extDir, ORDER_MANIFEST));
    const fallbackArcPath = path.join(TMP_ROOT, 'em001-fallback.arc');
    const rFallback = await runCli(ARC_CLI, ['pack', extDir, fallbackArcPath]);
    assert.equal(rFallback.status, 0, rFallback.stderr);
    const fb = readArc(fs.readFileSync(fallbackArcPath), 'fallback');
    const stageOf = h => (h === 0x241f5deb ? 0 : h === 0x2749c8a8 ? 1 : h === 0x58a15856 ? 2 : 3);
    for (let i = 1; i < fb.entries.length; i++) {
      assert.ok(stageOf(fb.entries[i - 1].typeHash) <= stageOf(fb.entries[i].typeHash), `stage inversion at [${i}]`);
    }
  });

  await check('arc negative controls: magic, version, zlib, size, 64B name, non-Latin1, embedded NUL', () => {
    assert.throws(() => readArc(Buffer.from('NOPE\x11\x00\x00\x00\x00\x00\x00\x00', 'latin1')), /bad magic/);
    assert.throws(() => readArc(Buffer.from('ARC\0\x12\x00\x00\x00\x00\x00\x00\x00', 'latin1')), /unsupported arc version/);
    assert.throws(() => packArc([{ name: 'a'.repeat(64), typeHash: 1, data: Buffer.from('x') }]), /exceeds 63 bytes/);
    assert.throws(() => packArc([{ name: 'a\u4e2d', typeHash: 1, data: Buffer.from('x') }]), /invalid char/);
    assert.throws(() => packArc([{ name: 'a\0b', typeHash: 1, data: Buffer.from('x') }]), /invalid char/);

    const ok63 = packArc([{ name: 'a'.repeat(63), typeHash: 1, data: Buffer.from('x') }]);
    assert.equal(ok63[12 + 63], 0);

    const tiny = packArc([{ name: 'test\\sample', typeHash: 0x12345678, data: Buffer.from('hello mhgu clean-room') }]);
    const parsedTiny = readArc(tiny);
    const badZlib = Buffer.from(tiny);
    badZlib[parsedTiny.entries[0].offset + 2] ^= 0xff;
    assert.throws(() => inflateEntry(badZlib, parsedTiny.entries[0]), /zlib inflate failed/);

    const badSize = Buffer.from(tiny);
    badSize.writeUInt32LE((0x40000000 | (parsedTiny.entries[0].size + 1)) >>> 0, 12 + 72);
    const parsedBadSize = readArc(badSize);
    assert.throws(() => inflateEntry(badSize, parsedBadSize.entries[0]), /size field/);
  });

  const w07Arc = readArc(w07Buf, W07_ARC);
  const w07LmtEntry = w07Arc.entries.find(e => e.name === 'player\\mot\\w07\\w07');
  const w07LmtBuf = inflateEntry(w07Buf, w07LmtEntry, W07_ARC);

  const em001Arc = readArc(em001Buf, EM001_ARC);
  const em001LmtEntry = em001Arc.entries.find(e => e.name.endsWith('em001_00_0'));
  const em001LmtBuf = inflateEntry(em001Buf, em001LmtEntry, EM001_ARC);

  await check('LMT +0x34 events positive control: w07.arc player\\mot\\w07\\w07 has non-empty 4-slot events', () => {
    const lmt = readLmt(w07LmtBuf, 'w07');
    const used = lmt.motions.filter(Boolean);
    assert.equal(used.length, expectedW07UsedMotions);
    const withNonZero = used.filter(m => m.eventSlots && m.eventSlots.some(s => s.nonZeroCount > 0));
    assert.equal(withNonZero.length, expectedW07UsedMotions);
    const m2 = lmt.motions[2];
    assert.equal(m2.frameCount, 71);
    assert.deepEqual(m2.eventSlots.map(s => s.relOffset), EVENT_SLOT_OFFSETS);
    assert.deepEqual(
      m2.eventSlots[0].entries.map(e => [e.mask, e.duration, e.startFrame, e.endFrame]),
      [[0x1, 15, 0, 15], [0x2, 39, 15, 54], [0x4, 16, 54, 70], [0x0, 1, 70, 71]],
    );
    for (const m of used) {
      for (const slot of m.eventSlots) {
        assert.equal(slot.matchesFrameCount, true);
      }
    }
  });

  await check('LMT +0x34 events sentinel control: em001_00_0 has 0 non-zero event motions', () => {
    const lmt = readLmt(em001LmtBuf, 'em001_00_0');
    assert.equal(lmt.motions.length, expectedEm001TotalMotions);
    const used = lmt.motions.filter(Boolean);
    assert.equal(used.length, expectedEm001UsedMotions);
    const withNonZero = used.filter(m => m.eventSlots && m.eventSlots.some(s => s.nonZeroCount > 0));
    assert.equal(withNonZero.length, 0);
    for (const m of used) {
      for (const s of m.eventSlots) {
        assert.equal(s.isSentinelOnly, true);
        assert.equal(s.count, 1);
        assert.equal(s.entries[0].mask, 0);
        assert.equal(s.entries[0].duration, m.frameCount);
      }
    }
  });

  await check('LMT boundary checks: <8B header, bad magic, negative eventOffset, count=0 sentinel, flags&2 skip', () => {
    assert.throws(() => readLmt(Buffer.from('LMT')), /too small/);
    assert.throws(() => readLmt(Buffer.from('NOPE\x43\x00\x00\x00', 'latin1')), /not an LMT/);
    assert.throws(() => readMotionEvents(Buffer.alloc(32), 16, 60), /extends past EOF/);
    assert.throws(() => readMotionEvents(Buffer.alloc(32), -1, 60), /invalid eventOffset/);

    const cnt0Buf = Buffer.alloc(0x200, 0);
    const slots = readMotionEvents(cnt0Buf, 0x20, 60, 'cnt0');
    assert.equal(slots[0].count, 0);
    assert.equal(slots[0].isSentinelOnly, false);

    const flg2Buf = Buffer.alloc(0x80, 0);
    flg2Buf.write('LMT\0', 0, 'latin1');
    flg2Buf.writeUInt16LE(0x43, 4);
    flg2Buf.writeUInt16LE(1, 6);
    flg2Buf.writeUInt32LE(0x10, 8);
    flg2Buf.writeUInt32LE(0x50, 0x10);
    flg2Buf.writeUInt32LE(60, 0x18);
    flg2Buf[0x10 + 0x33] = 2;
    flg2Buf.writeUInt32LE(0xdeadbeef, 0x10 + 0x34);
    const lmtFlg2 = readLmt(flg2Buf, 'flag2');
    assert.equal(lmtFlg2.motions[0].eventsSkippedFlag2, true);
    assert.equal(lmtFlg2.motions[0].eventSlots, null);
  });

  await check('mod-diff.mjs built-in --selftest passes', async () => {
    const res = await modDiffSelfTest();
    assert.equal(res.ok, true, JSON.stringify(res.failures));
  });

  await check('mod-diff.mjs IPS 0x454F46 collision, trailing garbage rejection, and no-FLAT graceful degradation', async () => {
    const ips3Path = path.join(TMP_ROOT, 'collision3.ips');
    const ips3Buf = Buffer.concat([
      Buffer.from('PATCH', 'latin1'),
      Buffer.from([0x00, 0x10, 0x00, 0x00, 0x04, 0x00, 0x00, 0xa0, 0xe1]),
      Buffer.from([0x45, 0x4f, 0x46, 0x00, 0x04, 0x01, 0x00, 0xa0, 0xe1]),
      Buffer.from([0x00, 0x20, 0x00, 0x00, 0x02, 0xaa, 0xbb]),
      Buffer.from('EOF', 'latin1'),
    ]);
    fs.writeFileSync(ips3Path, ips3Buf);

    const parsed3 = parseIps(ips3Buf, 'collision3.ips');
    assert.equal(parsed3.records.length, 3);
    assert.equal(parsed3.records[1].offset, 0x454f46);
    assert.throws(() => parseIps(Buffer.concat([ips3Buf, Buffer.from('\x01\x02\x03')])), /truncated|missing EOF/);

    const rNoFlat = await runCli(MODDIFF_CLI, ['patch', ips3Path, '--json'], { FLAT: nonexistentFlat });
    assert.equal(rNoFlat.status, 0, rNoFlat.stderr);
    const jNoFlat = JSON.parse(rNoFlat.stdout);
    assert.equal(jNoFlat.flatAvailable, false);
    assert.equal(jNoFlat.disasmAvailable, false);
    assert.equal(jNoFlat.recordCount, 3);
    assert.equal(jNoFlat.hunks[2].unalignedOrNonWord, true);
    assert.equal(jNoFlat.hunks[2].rawHex, 'aabb');

    const rArcNoFlat = await runCli(MODDIFF_CLI, ['arc', W07_ARC, W07_ARC, '--json'], { FLAT: nonexistentFlat });
    assert.equal(rArcNoFlat.status, 0, rArcNoFlat.stderr);
    assert.equal(JSON.parse(rArcNoFlat.stdout).identicalCount, expectedW07Count);
  });

  await check('mod-diff.mjs LMT keyframe-only mutation detected + end-to-end modRoot + error collection', async () => {
    const kfBaseArc = packArc([{ name: 'player\\mot\\w07\\w07', typeHash: 0x76820d81, data: w07LmtBuf }]);
    const mutKfLmt = Buffer.from(w07LmtBuf);
    const lmtParsed = readLmt(mutKfLmt, 'w07');
    const tIdx = lmtParsed.motions[1].tracks.findIndex(t => t.keyOffset > 0 && t.byteSize > 0);
    assert.ok(tIdx >= 0, 'w07 motion[1] has at least one keyed track');
    const t0 = lmtParsed.motions[1].tracks[tIdx];
    mutKfLmt[t0.keyOffset] ^= 0x01;
    const kfModArc = packArc([{ name: 'player\\mot\\w07\\w07', typeHash: 0x76820d81, data: mutKfLmt }]);
    const kfDiff = diffArcs(kfBaseArc, kfModArc);
    assert.equal(kfDiff.modified.length, 1);
    assert.equal(kfDiff.modified[0].semantic.kind, 'LMT');
    assert.equal(kfDiff.modified[0].semantic.changedCount, 1);
    assert.equal(kfDiff.modified[0].semantic.changedMotions[0].index, 1);
    assert.equal(kfDiff.modified[0].semantic.changedMotions[0].trackDataChanged, true);
    assert.deepEqual(kfDiff.modified[0].semantic.changedMotions[0].changedTracks, [tIdx]);

    const modRoot = path.join(TMP_ROOT, 'fake-mod');
    const exefsPatchDir = path.join(modRoot, 'exefs_patches', 'testmod');
    const romfsArcDir = path.join(modRoot, 'contents', '0100770008DD8000', 'romfs', 'nativeNX', 'arc', 'player', 'quest');
    fs.mkdirSync(exefsPatchDir, { recursive: true });
    fs.mkdirSync(romfsArcDir, { recursive: true });

    fs.writeFileSync(path.join(exefsPatchDir, `${EXPECTED_NSOBID_140}.pchtxt`), [
      `@nsobid-${EXPECTED_NSOBID_140}`,
      '@flag offset_shift -0x100',
      '@enabled',
      '00b4a0e8 0000A0E1 // mov r0, r0 at vaddr 0x00b49fe8',
      '00b4a0ec AABB // 2B non-word hunk',
      '@stop',
    ].join('\n'));

    const ipsRec = Buffer.alloc(19);
    ipsRec.write('IPS32', 0, 'latin1');
    ipsRec.writeUInt32BE(0x00b49fe8 + 0x100, 5);
    ipsRec.writeUInt16BE(4, 9);
    ipsRec.writeUInt32LE(0xe1a00000, 11);
    ipsRec.write('EEOF', 15, 'latin1');
    fs.writeFileSync(path.join(exefsPatchDir, 'test.ips'), ipsRec);
    fs.writeFileSync(path.join(exefsPatchDir, 'broken_aux.ips'), Buffer.from('BADIPS'));

    const modEntries = w07Arc.entries.map(e => ({
      name: e.name,
      typeHash: e.typeHash,
      flags: e.flags,
      data: inflateEntry(w07Buf, e, W07_ARC),
    }));
    const lmtIdx = modEntries.findIndex(e => e.name === 'player\\mot\\w07\\w07');
    const mutLmt = Buffer.from(modEntries[lmtIdx].data);
    const m2Off = mutLmt.readUInt32LE(8 + 4 * 2);
    const p34 = mutLmt.readUInt32LE(m2Off + 0x34);
    const arr0 = mutLmt.readUInt32LE(p34 + 0x44);
    mutLmt.writeUInt32LE(0x8, arr0);
    modEntries[lmtIdx].data = mutLmt;

    const hdpIdx = modEntries.findIndex(e => e.name === 'player\\hit\\pl_we07_hitdata');
    const mutHdp = Buffer.from(modEntries[hdpIdx].data);
    mutHdp.writeUInt32LE(mutHdp.readUInt32LE(16) + 10, 16);
    modEntries[hdpIdx].data = mutHdp;

    const removedName = modEntries[modEntries.length - 1].name;
    modEntries.pop();
    modEntries.push({ name: 'player\\pma\\w07\\w07_999', typeHash: 0x18a9225c, data: Buffer.from('synthetic') });
    fs.writeFileSync(path.join(romfsArcDir, 'w07.arc'), packArc(modEntries));

    const outDir = path.join(TMP_ROOT, 'diff-out');
    const rMod = await runCli(MODDIFF_CLI, ['mod', modRoot, '--romfs', romfsRoot, '--out', outDir, '--json']);
    assert.equal(rMod.status, 0, rMod.stderr);
    const json = JSON.parse(rMod.stdout);
    assert.equal(json.patches.length, 2);
    assert.equal(json.errors.length, 1, 'corrupt auxiliary IPS collected in errors without aborting');
    const pchOut = json.patches.find(p => p.format === 'PCHTXT');
    assert.equal(pchOut.nsobidMatch, true);
    assert.equal(pchOut.hunks[0].vaddr, 0x00b49fe8);
    assert.equal(pchOut.hunks[1].unalignedOrNonWord, true);
    assert.equal(pchOut.hunks[1].rawHex, 'aabb');
    const ad = json.arcDiffs[0];
    assert.equal(ad.identicalCount, expectedW07Count - 3);
    assert.equal(ad.added.length, 1);
    assert.equal(ad.removed.length, 1);
    assert.equal(ad.removed[0].name, removedName);
    assert.equal(ad.modified.length, 2);
    assert.ok(fs.existsSync(path.join(outDir, 'DIFF-REPORT.md')));
    assert.ok(fs.existsSync(path.join(outDir, 'diff.json')));
  });

  await check('CLI exit code closure (0 / 1 / 2) for arc.mjs, lmt.mjs, mod-diff.mjs', async () => {
    const w07LmtPath = path.join(TMP_ROOT, 'w07.76820d81');
    const em001LmtPath = path.join(TMP_ROOT, 'em001_00_0.76820d81');
    fs.writeFileSync(w07LmtPath, w07LmtBuf);
    fs.writeFileSync(em001LmtPath, em001LmtBuf);

    assert.equal((await runCli(ARC_CLI, ['roundtrip-check', W07_ARC])).status, 0);
    assert.equal((await runCli(ARC_CLI, ['list', path.join(TMP_ROOT, 'does-not-exist.arc')])).status, 1);
    assert.equal((await runCli(ARC_CLI, [])).status, 2);
    assert.equal((await runCli(ARC_CLI, ['unknown-cmd'])).status, 2);

    const rW07Ev = await runCli(LMT_CLI, ['events', w07LmtPath]);
    assert.equal(rW07Ev.status, 0);
    assert.equal(JSON.parse(rW07Ev.stdout).withNonZeroEvents, expectedW07UsedMotions);
    const rEmEv = await runCli(LMT_CLI, ['events', em001LmtPath]);
    assert.equal(rEmEv.status, 0);
    assert.equal(JSON.parse(rEmEv.stdout).withNonZeroEvents, 0);
    assert.equal((await runCli(LMT_CLI, ['events', w07LmtPath, '9999'])).status, 1);
    assert.equal((await runCli(LMT_CLI, [])).status, 2);
    assert.equal((await runCli(LMT_CLI, ['events', w07LmtPath, '--bogus'])).status, 2);

    assert.equal((await runCli(MODDIFF_CLI, ['--selftest'])).status, 0);
    assert.equal((await runCli(MODDIFF_CLI, ['arc', W07_ARC, path.join(TMP_ROOT, 'missing.arc')])).status, 1);
    assert.equal((await runCli(MODDIFF_CLI, [])).status, 2);
    assert.equal((await runCli(MODDIFF_CLI, ['patch', '--bogus'])).status, 2);
  });

  await check('readMod rejects truncated vertex/face/EOF buffers and trackKeys rejects boundsOffset=0', () => {
    const modEntry = em001Arc.entries.find(e => e.typeHash === 0x58a15856 && e.name.endsWith('em001_00'));
    assert.ok(modEntry, 'em001_00 main MOD entry exists');
    const modBuf = inflateEntry(em001Buf, modEntry, EM001_ARC);
    const parsedMod = readMod(modBuf, 'em001_00.mod');
    assert.ok(parsedMod.meshes.length > 0 && parsedMod.header.vertexOffset > parsedMod.header.meshOffset);
    const truncAfterMeshes = modBuf.subarray(0, parsedMod.header.meshOffset + parsedMod.header.meshCount * 48);
    assert.throws(() => readMod(truncAfterMeshes, 'trunc.mod'), /vertex buffer|face index buffer|eofOffset/i);
    assert.throws(
      () => trackKeys(w07LmtBuf, { type: 7, byteSize: 4, keyOffset: 64, boundsOffset: 0 }),
      /bounds @0x0\+32/i,
    );
  });

  console.log(`\nALL SELFTESTS PASSED (${passed}/${passed} checks)`);
} finally {
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
}
