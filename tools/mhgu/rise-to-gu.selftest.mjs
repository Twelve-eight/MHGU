#!/usr/bin/env node
// Clean-room self-test for `tools/mhgu/rise-to-gu.mjs` and `ctc-sbc.mjs` SBC construction.
// Runs 100% offline with synthetic fixtures (zero retail assets required), plus optional
// `--real-mcol <path>` verification against a user-supplied Rise `.mcol.13020` file.
//
// SPDX-License-Identifier: MIT
// Acknowledgements: Informed by Aboliax's public-domain (The Unlicense) MHGU-Recomp-Training-Area.

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  buildSyntheticRiseMcol,
  parseRiseMcol,
  convertRiseMcolToSbc,
  extractSbcMesh,
  computeSbcEdgeFlags,
  buildSbcFromGroups,
  buildSbcFromMesh,
  benchmarkGuRiseGuRoundtrip,
  parseSbc,
  serializeSbc,
  parseBodydata,
  writeBodydata,
  convertRiseHurtShapesToBodydata,
  parseAttackdata,
  writeAttackdata,
  patchHtsGroup,
  encodeDttuneHitzoneRows,
  DEFAULT_SBC_ATTRS,
} from './rise-to-gu.mjs';
import { readHts, writeHts, HTS_MAGIC, HTS_VERSION } from './player-combat.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(__dirname, 'rise-to-gu.mjs');
const sha256 = b => crypto.createHash('sha256').update(b).digest('hex');

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`PASS [${passed}] ${name}`);
}
async function testAsync(name, fn) {
  await fn();
  passed++;
  console.log(`PASS [${passed}] ${name}`);
}
const canSpawnChild = () => typeof process.permission?.has !== 'function' || process.permission.has('child');
let cliSeq = 0;

async function execCliStdout(args, scratchDir) {
  if (canSpawnChild()) {
    return execFileSync(process.execPath, [CLI, ...args], { encoding: 'utf8' });
  }
  const scriptDir = path.dirname(CLI);
  let src = fs.readFileSync(CLI, 'utf8').replace(/^#![^\n]*\n/, '');
  src = src.replace(/fileURLToPath\s*\(\s*import\.meta\.url\s*\)/g, JSON.stringify(path.resolve(CLI)));
  src = src.replace(/(from\s+['"]|import\s*\(\s*['"])(\.\.?\/[^'"]+)(['"])/g, (_, a, rel, c) => `${a}${pathToFileURL(path.resolve(scriptDir, rel)).href}${c}`);
  const tmpMod = path.join(scratchDir, `__inproc_${++cliSeq}_${path.basename(CLI)}`);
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
  process.argv = [process.execPath, tmpMod, ...args];
  process.exitCode = 0;
  process.exit = (code = 0) => {
    if (firstExitCode === null) firstExitCode = Number(code);
    throw { __cliExit: firstExitCode };
  };
  console.log = (...a) => { if (firstExitCode === null) stdout += a.map(String).join(' ') + '\n'; };
  console.error = (...a) => { if (firstExitCode === null) stderr += a.map(String).join(' ') + '\n'; };
  try {
    await import(pathToFileURL(tmpMod).href);
    status = firstExitCode !== null ? firstExitCode : Number(process.exitCode ?? 0);
  } catch (err) {
    if (firstExitCode !== null) status = firstExitCode;
    else if (err && typeof err === 'object' && '__cliExit' in err) status = err.__cliExit;
    else { stderr += (err?.message || String(err)) + '\n'; status = 1; }
  } finally {
    process.argv = prevArgv;
    process.exitCode = prevExitCode;
    process.exit = origExit;
    console.log = origLog;
    console.error = origErr;
    fs.rmSync(tmpMod, { force: true });
  }
  if (status !== 0) throw new Error(`CLI failed (exit ${status}): ${stderr}`);
  return stdout;
}

// 1. Synthetic Rise MCOL v13020 build + parse + negative controls
test('Rise MCOL v13020 build/parse & negative controls', () => {
  const mcolBuf = buildSyntheticRiseMcol({
    vertices: [[0, 0, 0], [4, 0, 0], [4, 0, 4], [0, 0, 4]],
    triangles: [[0, 2, 1], [0, 3, 2]],
    attrIndices: [0, 0],
    attrNames: ['m01_tcGround_stone'],
  });
  const parsed = parseRiseMcol(mcolBuf, 'synth.mcol');
  assert.equal(parsed.vertCount, 4);
  assert.equal(parsed.triCount, 2);
  assert.deepEqual(parsed.attrNames, ['m01_tcGround_stone']);

  // Negative controls: bad magic & truncated buffer
  const badMagic = Buffer.from(mcolBuf);
  badMagic[0] = 0x58;
  assert.throws(() => parseRiseMcol(badMagic, 'bad-magic'), /bad MCOL magic/i);
  assert.throws(() => parseRiseMcol(mcolBuf.subarray(0, 30), 'trunc'), /too small/i);
});

// 2. SBC coplanar / convex / concave (>5.0 GU) / border / cross-attr edge flags (positive & negative controls)
test('SBC edge_flags: coplanar=1, convex=2, concave(>5.0 GU)=4, border=0, cross-attr=0', () => {
  // Strictly coplanar quad (2 triangles sharing edge (0,2), same attr=0) -> shared edge is coplanar (1), borders are 0
  const flatVerts = [[0, 0, 0], [100, 0, 0], [100, 0, 100], [0, 0, 100]];
  const flatTris = [[0, 2, 1], [0, 3, 2]];
  const flatFlags = computeSbcEdgeFlags(flatVerts, flatTris, [0, 0]);
  assert.deepEqual(flatFlags[0], [1, 0, 0]);
  assert.deepEqual(flatFlags[1], [0, 0, 1]);

  // Convex ridge: lower outer corners below seam -> shared edge is convex (2)
  const convexVerts = [[0, 0, 0], [100, -30, 0], [100, 0, 100], [0, -30, 100]];
  const convexFlags = computeSbcEdgeFlags(convexVerts, flatTris, [0, 0]);
  assert.equal(convexFlags[0][0], 2);
  assert.equal(convexFlags[1][2], 2);

  // Cross-attribute shared edge must be 0
  const crossFlags = computeSbcEdgeFlags(flatVerts, flatTris, [0, 1]);
  assert.deepEqual(crossFlags[0], [0, 0, 0]);
  assert.deepEqual(crossFlags[1], [0, 0, 0]);

  // Gently concave below Capcom's 5.0 GU threshold stays 2; strongly concave (>5.0 GU) becomes 4
  const mildConcave = [[0, 0, 0], [100, 2, 0], [100, 0, 100], [0, 2, 100]];
  const mildFlags = computeSbcEdgeFlags(mildConcave, flatTris, [0, 0]);
  assert.equal(mildFlags[0][0], 2);

  const deepConcave = [[0, 0, 0], [100, 50, 0], [100, 0, 100], [0, 50, 100]];
  const concaveFlags = computeSbcEdgeFlags(deepConcave, flatTris, [0, 0]);
  assert.equal(concaveFlags[0][0], 4);
  assert.equal(concaveFlags[1][2], 4);
});

// 3. buildSbcFromMesh -> parseSbc -> serializeSbc byte-exact roundtrip + allocHint formula
test('buildSbcFromMesh -> parseSbc -> serializeSbc byte-exact roundtrip & work formula', () => {
  const verts = [[0, 0, 0], [600, 0, 0], [600, 0, 600], [0, 0, 600]];
  const faces = [[0, 2, 1], [0, 3, 2]];
  const built = buildSbcFromMesh({
    vertices: verts,
    faces,
    attrIndices: [0, 0],
    surfaceAttrs: [DEFAULT_SBC_ATTRS.ground],
    cellSize: 300,
  });
  const parsed = parseSbc(built.buffer, 'built.sbc');
  assert.equal(parsed.faceCount, 2);
  assert.equal(parsed.vertexCount, 4);
  assert.equal(parsed.groupCount, 1);
  assert.equal(parsed.allocHint, 8 * built.stats.nx * built.stats.nz + 2 * built.stats.idxCount + 0x70);
  // Byte-exact roundtrip through existing serializeSbc
  const reser = serializeSbc(parsed);
  assert.equal(sha256(reser), sha256(built.buffer));
  // Negative control: empty mesh rejected
  assert.throws(() => buildSbcFromMesh({ vertices: [], faces: [], attrIndices: [], surfaceAttrs: [DEFAULT_SBC_ATTRS.ground] }), /non-empty/i);
});

// 4. Full Rise MCOL -> GU SBC conversion: ground + branch steepen + slanted climb wall projection + top step band
test('convertRiseMcolToSbc: ground, branch normal elevation, vertical climb projection & 200 GU step-up band', () => {
  const verts = [
    // Flat ground quad (meters)
    [0, 0, 0], [5, 0, 0], [5, 0, 5], [0, 0, 5],
    // Sloped walkable branch (slope ~45 deg, ny ~ 0.707 < 0.9)
    [6, 0, 0], [8, 2, 0], [8, 2, 2],
    // Slanted climbable vine wall (bottom leans 1m forward of top, height 4m)
    [0, 0, 6], [4, 0, 6], [4, 4, 5], [0, 4, 5],
    // Plain vertical wall
    [10, 0, 0], [10, 4, 0], [10, 4, 4],
  ];
  const tris = [
    [0, 2, 1], [0, 3, 2],       // attr 0: tcGround
    [4, 6, 5],                   // attr 1: mBranch_tcGround (walkable branch)
    [7, 9, 8], [7, 10, 9],       // attr 2: mIvy_tcWall__TUT__ (slanted climbable wall)
    [11, 13, 12],                // attr 3: m01_tcWall_rock (plain wall)
    [0, 1, 2],                   // attr 4: tcWaterSurface_tcGround (must be ignored)
  ];
  const mcolBuf = buildSyntheticRiseMcol({
    vertices: verts,
    triangles: tris,
    attrIndices: [0, 0, 1, 2, 2, 3, 4],
    attrNames: [
      'm01_tcGround_floor',
      'mBranch_00_tcGround',
      'mIvy_00_tcWall__TUT__',
      'm01_tcWall_rock',
      'm01_tcGround_tcWaterSurface',
    ],
  });

  const conv = convertRiseMcolToSbc(mcolBuf, { scale: 100.0, cellSize: 300.0 });
  assert.equal(conv.ignoredTris, 1);
  assert.ok(conv.ground, 'expected ground SBC');
  assert.ok(conv.wall, 'expected wall SBC');
  assert.equal(conv.ground.verified.faceCount, 3);
  assert.equal(conv.ground.branchTriCount, 1);

  // Branch normal must have been elevated to ny >= 0.9
  const branchFace = conv.ground.verified.faces[2];
  assert.ok(branchFace.normal[1] >= 0.899, `expected branch ny >= 0.9, got ${branchFace.normal[1]}`);

  // Wall should contain 2 projected climb tris + 1 plain wall tri + 2 extruded top step-up tris
  assert.equal(conv.wall.climbTriCount, 2);
  assert.equal(conv.wall.extrudedStepTris, 2);
  assert.equal(conv.wall.verified.faceCount, 5);
  // Climbable & step-up faces must have horizontal normals (ny == 0)
  for (const f of conv.wall.verified.faces) {
    if (f.pad12 === 1 || f.pad12 === 2) {
      assert.ok(Math.abs(f.normal[1]) < 1e-5, `expected horizontal climb/step normal, got ny=${f.normal[1]}`);
    }
  }
});

// 5. Bidirectional mirror loop: MCOL -> SBC -> extractSbcMesh -> MCOL -> SBC
test('Bidirectional mirror loop MCOL -> SBC -> MCOL -> SBC preserves geometry bounds & counts', () => {
  const m1 = buildSyntheticRiseMcol({
    vertices: [[-2, 0, -2], [3, 0, -2], [3, 0, 4], [-2, 0, 4]],
    triangles: [[0, 2, 1], [0, 3, 2]],
    attrIndices: [0, 0],
    attrNames: ['tcGround'],
  });
  const sbc1 = convertRiseMcolToSbc(m1, { scale: 100.0 }).ground;
  const extracted = extractSbcMesh(sbc1.buffer, { scale: 0.01, defaultAttrName: 'tcGround' });
  const m2 = buildSyntheticRiseMcol(extracted);
  const sbc2 = convertRiseMcolToSbc(m2, { scale: 100.0 }).ground;

  assert.equal(sbc2.verified.faceCount, sbc1.verified.faceCount);
  assert.equal(sbc2.verified.vertexCount, sbc1.verified.vertexCount);
  for (let k = 0; k < 3; k++) {
    assert.ok(Math.abs(sbc2.verified.bboxMin[k] - sbc1.verified.bboxMin[k]) < 1e-3);
    assert.ok(Math.abs(sbc2.verified.bboxMax[k] - sbc1.verified.bboxMax[k]) < 1e-3);
  }
});

// 6. BDD (bodydata) Rise hurt-shape mapping + exact offset verification + roundtrip + negative controls
test('BDD bodydata Rise hurt-shape conversion, exact +0x06/+0x08/+0x0a/+0x0c layout & guards', () => {
  const records = convertRiseHurtShapesToBodydata([
    { type: 'sphere', meat: 1, radius: 0.65, p0: [0, 1.5, 0.2], flags: 0x0604, subBreakMask: 0x0004 },
    { type: 'capsule', meat: 7, radius: 0.45, p0: [1.1, 0.5, 0], p1: [0.9, 1.2, 0], subBreakMask: 0x0001 },
  ], { scale: 100.0, yOffset: -44.5, poolSlotMap: { 1: 6 }, defaultPoolSlot: 7 });
  assert.equal(records.length, 2);
  assert.equal(records[0].meatRow, 1);
  assert.equal(records[0].poolSlot, 6);
  assert.equal(records[0].flags, 0x0604);
  assert.equal(records[0].subBreakMask, 0x0004);
  assert.equal(records[1].meatRow, 7);
  assert.equal(records[1].poolSlot, 7);
  assert.equal(records[1].subBreakMask, 0x0001);
  assert.ok(Math.abs(records[0].p0[1] - 105.5) < 1e-4);

  const buf = writeBodydata({ magic: 'BDD\0', version: 0x20110219, records });
  // Direct binary offset assertions (+0x06=meatRow, +0x08=poolSlot, +0x0a=u16 flags, +0x0c=u32 subBreakMask)
  assert.equal(buf[0x10 + 0x06], 1);
  assert.equal(buf[0x10 + 0x08], 6);
  assert.equal(buf.readUInt16LE(0x10 + 0x0a), 0x0604);
  assert.equal(buf.readUInt32LE(0x10 + 0x0c), 0x0004);
  assert.equal(buf[0x10 + 0x2c + 0x06], 7);
  assert.equal(buf[0x10 + 0x2c + 0x08], 7);
  assert.equal(buf.readUInt32LE(0x10 + 0x2c + 0x0c), 0x0001);

  const parsed = parseBodydata(buf, 'synth.bdd');
  assert.equal(parsed.count, 2);
  assert.equal(parsed.hasSentinel, true);
  assert.equal(parsed.records[0].meatRow, 1);
  assert.equal(parsed.records[0].poolSlot, 6);
  assert.equal(parsed.records[0].flags, 0x0604);
  assert.equal(parsed.records[0].subBreakMask, 0x0004);
  assert.equal(sha256(writeBodydata(parsed)), sha256(buf));

  // Negative controls: bad magic, truncation, and single-byte field-swap mutation isolation
  const badMagic = Buffer.from(buf);
  badMagic[0] = 0x58;
  assert.throws(() => parseBodydata(badMagic, 'bad-magic.bdd'), /bad BDD magic/i);
  assert.throws(() => parseBodydata(buf.subarray(0, 20), 'trunc.bdd'), /truncated/i);

  const mutMeat = Buffer.from(buf);
  mutMeat[0x10 + 0x06] = 3;
  assert.notEqual(sha256(mutMeat), sha256(buf));
  const pMutMeat = parseBodydata(mutMeat, 'mut-meat.bdd');
  assert.equal(pMutMeat.records[0].meatRow, 3);
  assert.equal(pMutMeat.records[0].poolSlot, 6);

  const mutPool = Buffer.from(buf);
  mutPool[0x10 + 0x08] = 2;
  const pMutPool = parseBodydata(mutPool, 'mut-pool.bdd');
  assert.equal(pMutPool.records[0].meatRow, 1);
  assert.equal(pMutPool.records[0].poolSlot, 2);
});

// 7. HDE (attackdata) + HTS group patching + dttune hitzone encoding
test('HDE attackdata, HTS group patch (via player-combat.mjs), and dttune hitzone rows', () => {
  const hdeBuf = writeAttackdata({
    records: [
      { start: 32, dur: 14, damage: 30, reaction: 2, attr: 0x4021, htsGroup: 1 },
      { start: -2, dur: 10, damage: 0, reaction: 0x12, attr: 0x0000, htsGroup: 2 },
    ],
  });
  const hde = parseAttackdata(hdeBuf, 'synth.hde');
  assert.equal(hde.version, 0x20160121);
  assert.equal(hde.count, 2);
  assert.equal(hde.records[0].start, 32);
  assert.equal(hde.records[0].dur, 14);
  assert.equal(hde.records[0].damage, 30);
  assert.equal(hde.records[0].attr, 0x4021);
  assert.equal(hde.records[1].start, -2);
  assert.equal(hde.records[1].htsGroup, 2);
  assert.equal(sha256(writeAttackdata(hde)), sha256(hdeBuf));
  // Fail-closed negative controls: bad magic, bad version, trailing byte
  const badMagic = Buffer.from(hdeBuf); badMagic.write('NOPE', 0, 'latin1');
  assert.throws(() => parseAttackdata(badMagic, 'bad-magic.hde'), /bad HDE magic/i);
  const badVer = Buffer.from(hdeBuf); badVer.writeUInt32LE(1, 4);
  assert.throws(() => parseAttackdata(badVer, 'bad-ver.hde'), /unsupported HDE version/i);
  assert.throws(() => parseAttackdata(Buffer.concat([hdeBuf, Buffer.alloc(1)]), 'trail.hde'), /size mismatch/i);

  const htsBuf = writeHts({
    format: 'HTS',
    version: HTS_VERSION,
    reserved: 0,
    groups: [
      { items: [{ boneA: 0, boneB: 0xffff, shapeType: 0, subFlags: 0, condFlags: 0, radius: 50, p0: [0, 0, 0], pad0: 0, p1: [0, 0, 0], pad1: 0 }] },
      { items: [] },
    ],
  });
  assert.equal(htsBuf.toString('latin1', 0, 4), HTS_MAGIC);
  const patched = patchHtsGroup(htsBuf, 1, [{ boneA: 150, radius: 60, p0: [10, 20, 30] }]);
  const htsAfter = readHts(patched, 'patched.hts');
  assert.equal(htsAfter.groups[1].itemCount, 1);
  assert.equal(htsAfter.groups[1].items[0].boneA, 150);
  assert.equal(htsAfter.groups[1].items[0].radius, 60);
  assert.throws(() => patchHtsGroup(htsBuf, 99, []), /out of range/i);

  // Asymmetric 10-column test catching any ice(byte 5)/thunder(byte 6) swap!
  const hz = encodeDttuneHitzoneRows([
    { cut: 11, impact: 22, shot: 33, fire: 44, water: 55, ice: 66, thunder: 77, dragon: 88, stun: 99, exhaust: 100 },
  ]);
  assert.deepEqual([...hz], [11, 22, 33, 44, 55, 66, 77, 88, 99, 100]);
  assert.equal(hz[5], 66, 'byte 5 must be ice');
  assert.equal(hz[6], 77, 'byte 6 must be thunder');
  assert.throws(() => encodeDttuneHitzoneRows([[300, 0, 0, 0, 0, 0, 0, 0, 0, 0]]), /u8 range/i);
});

// 8. End-to-end CLI smoke test (mcol-info, mcol2sbc, sbc2mcol-lite, credits)
await testAsync('CLI end-to-end smoke test (mcol-info, mcol2sbc, sbc2mcol-lite, credits)', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rise-to-gu-test-'));
  try {
    const mcolPath = path.join(tmp, 'arena.mcol.13020');
    const outDir = path.join(tmp, 'sbc-out');
    const backMcol = path.join(tmp, 'roundtrip.mcol.13020');
    fs.writeFileSync(mcolPath, buildSyntheticRiseMcol({
      vertices: [[0, 0, 0], [4, 0, 0], [4, 0, 4], [0, 0, 4], [0, 0, 4], [4, 0, 4], [4, 3, 4]],
      triangles: [[0, 2, 1], [0, 3, 2], [4, 6, 5]],
      attrIndices: [0, 0, 1],
      attrNames: ['tcGround', 'tcWall'],
    }));

    const info = JSON.parse(await execCliStdout(['mcol-info', mcolPath, '--json'], tmp));
    assert.equal(info.triCount, 3);

    const conv = JSON.parse(await execCliStdout(['mcol2sbc', mcolPath, '--out-dir', outDir, '--json'], tmp));
    assert.ok(fs.existsSync(conv.written.ground.path));
    assert.ok(fs.existsSync(conv.written.wall.path));

    const back = JSON.parse(await execCliStdout(['sbc2mcol-lite', conv.written.ground.path, backMcol, '--json'], tmp));
    assert.equal(back.tris, 2);

    const credits = await execCliStdout(['credits'], tmp);
    assert.match(credits, /Aboliax/);
    assert.match(credits, /Unlicense/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// 9. Multi-group GU -> RS -> GU roundtrip benchmark with quad primitive merging
test('Multi-group GU -> RS -> GU roundtrip preserves groups, states, links, quads, and 100% edge flags', () => {
  const multi = buildSbcFromGroups({
    groups: [
      {
        stateId: 0,
        vertices: [[0, 0, 0], [200, 0, 0], [200, 0, 200], [0, 0, 200]],
        faces: [[0, 2, 1], [0, 3, 2]],
        attrIndices: [0, 0],
      },
      {
        stateId: 1,
        vertices: [[400, 0, 0], [600, 0, 0], [600, 0, 200], [400, 50, 200]],
        faces: [[0, 2, 1], [0, 3, 2]],
        attrIndices: [1, 1],
      },
    ],
    surfaceAttrs: [DEFAULT_SBC_ATTRS.ground, DEFAULT_SBC_ATTRS.climbWall],
    mergeQuads: true,
  });
  assert.equal(multi.stats.groupCount, 2);
  assert.equal(multi.stats.quadsMerged, 1);

  const bench = benchmarkGuRiseGuRoundtrip(multi.buffer, { label: 'synth-multi', isWall: false, mergeQuads: true });
  assert.equal(bench.groups.exact, true);
  assert.equal(bench.statesExact, true);
  assert.equal(bench.faces.exact, true);
  assert.equal(bench.links.exact, true);
  assert.equal(bench.primitives.origQuads, 1);
  assert.equal(bench.primitives.rtQuads, 1);
  assert.equal(bench.normalMatchPct, 100);
  assert.equal(bench.attrIdxMatchPct, 100);
  assert.equal(bench.edgeFlagMatchPct, 100);
  assert.ok(bench.maxVertErrCm < 1e-4);
  assert.equal(bench.roundtripByteExactParse, true);
});

// 10. Synthetic em007_04_bodydata-isomorphic roundtrip: meatRow!=poolSlot, u16 flags, u32 subBreakMask (0x0001/0x0002/0x0004/0x8000/NaN-pattern)
test('BDD em007_04-isomorphic fixture: byte-exact roundtrip for meatRow/poolSlot/flags/u32 subBreakMask', () => {
  const isoRecords = [
    // Right horn tip (-X, break2 bit 0x0002): meatRow=0 (Horn), poolSlot=6 (Head/Horn)
    { jointA: 3, jointB: 0, shapeType: 1, meatRow: 0, poolSlot: 6, flags: 0x0684, subBreakMask: 0x0002, radius: 33, p0: [-50, 70, 233], p1: [-15, 70, 320] },
    // Left horn fork (+X, break1 bit 0x8000): meatRow=0 (Horn), poolSlot=6
    { jointA: 3, jointB: 0, shapeType: 1, meatRow: 0, poolSlot: 6, flags: 0x0684, subBreakMask: 0x8000, radius: 25, p0: [77, 53, 125], p1: [105, 90, 170] },
    // Head sphere: meatRow=1 (Head), poolSlot=6, flags=0x0604, subBreakMask=0x0004
    { jointA: 3, jointB: 0, shapeType: 0, meatRow: 1, poolSlot: 6, flags: 0x0604, subBreakMask: 0x0004, radius: 55, p0: [0, -25, 129], p1: [0, -25, 129] },
    // Belly bone-to-bone capsule (shapeType=2): meatRow=3 (Belly), poolSlot=0 (Back/Belly)
    { jointA: 1, jointB: 140, shapeType: 2, meatRow: 3, poolSlot: 0, flags: 0x008d, subBreakMask: 0x0004, radius: 100, p0: [0, -10, 65], p1: [0, -5, -40] },
    // Half-tail severable tip (+X, bit 0x0001) vs permanent -X half (0x0000)
    { jointA: 145, jointB: 0, shapeType: 1, meatRow: 7, poolSlot: 7, flags: 0x0080, subBreakMask: 0x0000, radius: 50, p0: [-105, 0, -60], p1: [-75, 0, -20] },
    { jointA: 145, jointB: 0, shapeType: 1, meatRow: 7, poolSlot: 7, flags: 0x0080, subBreakMask: 0x0001, radius: 64, p0: [110, 3, -22], p1: [70, 3, -55] },
    // Adversarial u32 bit pattern (0x7fc00001 = signaling/quiet NaN bit-pattern if misread as f32)
    { jointA: 255, jointB: 0, shapeType: 0, meatRow: 0, poolSlot: 0, flags: 0x0012, subBreakMask: 0x7fc00001, radius: 135, p0: [0, 0, -50], p1: [0, 0, -50] },
  ];
  const raw = writeBodydata({ magic: 'BDD\0', version: 0x20110219, count: isoRecords.length, unk0c: 0, records: isoRecords, hasSentinel: true });
  assert.equal(raw.length, 16 + (isoRecords.length + 1) * 44);
  const parsed = parseBodydata(raw, 'em007_04-iso.bdd');
  assert.equal(parsed.count, isoRecords.length);
  for (let i = 0; i < isoRecords.length; i++) {
    const exp = isoRecords[i];
    const got = parsed.records[i];
    assert.equal(got.jointA, exp.jointA);
    assert.equal(got.jointB, exp.jointB);
    assert.equal(got.shapeType, exp.shapeType);
    assert.equal(got.meatRow, exp.meatRow);
    assert.equal(got.poolSlot, exp.poolSlot);
    assert.equal(got.flags, exp.flags);
    assert.equal(got.flags0a, exp.flags & 0xff);
    assert.equal(got.flags0b, (exp.flags >>> 8) & 0xff);
    assert.equal(got.subBreakMask, exp.subBreakMask);
  }
  const reser = writeBodydata(parsed);
  assert.equal(sha256(reser), sha256(raw));

  // Negative controls: bad BDD version, partial/trailing garbage bytes, and corrupt sentinel (jointA != -1)
  const badVer = Buffer.from(raw);
  badVer.writeUInt32LE(0xdeadbeef, 4);
  assert.throws(() => parseBodydata(badVer, 'bad-ver.bdd'), /unsupported BDD version/i);

  const trailingGarbage = Buffer.concat([raw, Buffer.alloc(10, 0xaa)]);
  assert.throws(() => parseBodydata(trailingGarbage, 'trailing.bdd'), /invalid length/i);

  const badSentinel = Buffer.from(raw);
  badSentinel.writeInt16LE(7, 16 + isoRecords.length * 44);
  assert.throws(() => parseBodydata(badSentinel, 'bad-sentinel.bdd'), /sentinel record/i);
});

// Optional real MHGU .bodydata byte-exact roundtrip verification when `--real-bdd <path>` is passed
const realBddIdx = process.argv.indexOf('--real-bdd');
if (realBddIdx !== -1 && process.argv[realBddIdx + 1]) {
  const bddPath = process.argv[realBddIdx + 1];
  test(`Real MHGU BDD byte-exact roundtrip (${path.basename(bddPath)})`, () => {
    const raw = fs.readFileSync(bddPath);
    const parsed = parseBodydata(raw, bddPath);
    assert.ok(parsed.count > 0);
    const reser = writeBodydata(parsed);
    assert.equal(sha256(reser), sha256(raw));
    console.log(`  real BDD: ${parsed.count} records, ${raw.length} B, sha256=${sha256(raw).slice(0, 16)}`);
  });
}

// Optional real Rise .mcol.13020 verification when `--real-mcol <path>` is passed
const realIdx = process.argv.indexOf('--real-mcol');
if (realIdx !== -1 && process.argv[realIdx + 1]) {
  const realPath = process.argv[realIdx + 1];
  test(`Real Rise MCOL -> GU SBC verification (${path.basename(realPath)})`, () => {
    const raw = fs.readFileSync(realPath);
    const parsed = parseRiseMcol(raw, realPath);
    assert.ok(parsed.triCount > 0);
    const conv = convertRiseMcolToSbc(parsed, { scale: 100.0, cellSize: 300.0 });
    assert.ok(conv.ground || conv.wall, 'real MCOL should yield at least ground or wall SBC');
    if (conv.ground) {
      assert.equal(sha256(serializeSbc(conv.ground.verified)), sha256(conv.ground.buffer));
      console.log(`  real ground SBC: ${conv.ground.verified.faceCount} faces, ${conv.ground.verified.vertexCount} verts, grid ${conv.ground.stats.nx}x${conv.ground.stats.nz}, ${conv.ground.buffer.length} B`);
    }
    if (conv.wall) {
      assert.equal(sha256(serializeSbc(conv.wall.verified)), sha256(conv.wall.buffer));
      console.log(`  real wall SBC:   ${conv.wall.verified.faceCount} faces, ${conv.wall.verified.vertexCount} verts, grid ${conv.wall.stats.nx}x${conv.wall.stats.nz}, ${conv.wall.buffer.length} B`);
    }
  });
}

console.log(`rise-to-gu.selftest: ${passed}/${passed} assertions PASS`);
