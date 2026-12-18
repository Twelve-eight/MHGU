#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// package-release.mjs — build the experimental patch/editor zips and print their checksums
// ONLY AFTER passing the mandatory pre-packaging offline audit, Wave-6 hygiene, parser selftest,
// editor safety/roundtrip, and V9 patch verification gates.
//
// Packaging is not gameplay or save-safety validation; retain each package's warnings.
// Explicit member lists keep the archives reproducible and exclude private game/save data.
//
// Usage: node tools/release/package-release.mjs [--out dist]

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  runAllAuditGates,
  runScriptDualMode,
  runNodeTestDualMode,
  verifyPchtxtStrictStatic,
  createSyntheticEditorSamplesDir,
} from '../audit/check.mjs';
import { resolveSafeTmpBase } from '../audit/check-wave6-kb-hygiene.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

export function parseReleaseCliArgs(argv, rootDir = ROOT) {
  const opts = {
    outDir: path.resolve(rootDir, 'dist'),
    exitCode: null,
    error: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') {
      opts.exitCode = 2;
      opts.error = 'usage: node tools/release/package-release.mjs [--out <dir>]';
      return opts;
    }
    if (/^--(?:skip|no-verify|bypass|ignore)(?:$|-|=)/i.test(a)) {
      opts.exitCode = 13;
      opts.error = `gate bypass flag forbidden (${a}); pre-release verification gates cannot be skipped`;
      return opts;
    }
    if (a === '--out') {
      if (i + 1 >= argv.length || argv[i + 1].startsWith('-')) {
        opts.exitCode = 2;
        opts.error = 'missing directory argument for --out';
        return opts;
      }
      opts.outDir = path.resolve(rootDir, argv[++i]);
    } else {
      opts.exitCode = 2;
      opts.error = `unknown argument: ${a}`;
      return opts;
    }
  }
  return opts;
}

// Minimal zip writer (store + deflate), no dependencies.
function crc32(buf) {
  let c, crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = (crc ^ buf[i]) & 0xff;
    for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function zip(files) {
  const chunks = [], central = [];
  let offset = 0;
  for (const [name, data] of files) {
    const comp = zlib.deflateRawSync(data, { level: 9 });
    const useDeflate = comp.length < data.length;
    const body = useDeflate ? comp : data;
    const nameBuf = Buffer.from(name, 'utf8');
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(useDeflate ? 8 : 0, 8);
    local.writeUInt16LE(0, 10); local.writeUInt16LE(0x0021, 12);
    local.writeUInt32LE(crc, 14); local.writeUInt32LE(body.length, 18); local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26); local.writeUInt16LE(0, 28);
    chunks.push(local, nameBuf, body);
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt16LE(20, 4); cd.writeUInt16LE(20, 6); cd.writeUInt16LE(0x0800, 8);
    cd.writeUInt16LE(useDeflate ? 8 : 0, 10);
    cd.writeUInt16LE(0, 12); cd.writeUInt16LE(0x0021, 14);
    cd.writeUInt32LE(crc, 16); cd.writeUInt32LE(body.length, 20); cd.writeUInt32LE(data.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28); cd.writeUInt32LE(offset, 42);
    central.push(Buffer.concat([cd, nameBuf]));
    offset += local.length + nameBuf.length + body.length;
  }
  const cdBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(cdBuf.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([Buffer.concat(chunks), cdBuf, end]);
}

function unzipToDir(zipBuf, destDir) {
  let off = 0;
  const names = [];
  while (off + 4 <= zipBuf.length && zipBuf.readUInt32LE(off) === 0x04034b50) {
    const method = zipBuf.readUInt16LE(off + 8);
    const expectCrc = zipBuf.readUInt32LE(off + 14);
    const compSize = zipBuf.readUInt32LE(off + 18);
    const uncompSize = zipBuf.readUInt32LE(off + 22);
    const nameLen = zipBuf.readUInt16LE(off + 26);
    const extraLen = zipBuf.readUInt16LE(off + 28);
    const nameStart = off + 30;
    const dataStart = nameStart + nameLen + extraLen;
    const relName = zipBuf.subarray(nameStart, nameStart + nameLen).toString('utf8');
    const compData = zipBuf.subarray(dataStart, dataStart + compSize);
    const rawData = method === 0 ? compData : method === 8 ? zlib.inflateRawSync(compData) : null;
    if (!rawData) throw new Error(`unzipToDir: unsupported compression method ${method} for ${relName}`);
    if (rawData.length !== uncompSize || crc32(rawData) !== expectCrc) {
      throw new Error(`unzipToDir: CRC/size mismatch for ${relName}`);
    }
    const targetPath = path.resolve(destDir, relName);
    if (!targetPath.startsWith(path.resolve(destDir) + path.sep)) {
      throw new Error(`unzipToDir: path traversal blocked for ${relName}`);
    }
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.writeFileSync(targetPath, rawData);
    off = dataStart + compSize;
    names.push(relName);
  }
  return { count: names.length, names };
}

const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const TEXT_EXTS = new Set(['.md', '.mjs', '.html', '.css', '.json', '.pchtxt']);

function readNormalized(rel) {
  const buf = fs.readFileSync(path.join(ROOT, rel));
  const base = path.basename(rel);
  const ext = path.extname(rel).toLowerCase();
  if (base === 'LICENSE' || TEXT_EXTS.has(ext)) {
    return Buffer.from(buf.toString('utf8').replace(/\r\n/g, '\n'), 'utf8');
  }
  return buf;
}

export async function packageRelease(outDir) {
  // --- Phase 0: Mandatory pre-packaging hard gate suite ----------------------------------------------------------
  console.log('=== [1/3] Running mandatory pre-packaging hard gates (check.mjs + Wave-6 hygiene + parser/editor selftests) ===');
  const gateSummary = await runAllAuditGates({ root: ROOT });
  if (!gateSummary.ok || gateSummary.failures > 0 || gateSummary.passed < 25) {
    throw new Error(`pre-packaging gate suite failed (${gateSummary.failures} failure(s), ${gateSummary.passed} passed); aborting release packaging`);
  }

  const OUT = path.resolve(outDir);
  fs.mkdirSync(OUT, { recursive: true });

  // --- Phase 1: Package 1 (the save editor) & Package 2 (Item Box V9 + zero-CLI migrator) -----------------------
  console.log('\n=== [2/3] Building reproducible LF-normalized release archives ===');
  const editorFiles = [
    'editor/README.md',
    'editor/serve.mjs',
    'editor/ui/index.html', 'editor/ui/app.mjs', 'editor/ui/style.css',
    'editor/core/container.mjs', 'editor/core/header.mjs', 'editor/core/items.mjs', 'editor/core/progress.mjs',
    'editor/help/header.json', 'editor/help/items.json', 'editor/help/equipment.json',
    'editor/help/monster.json', 'editor/help/palico.json', 'editor/help/progress.json',
    'editor/test/roundtrip.mjs', 'editor/test/serve.mjs', 'editor/test/core-safety.mjs', 'editor/test/file-selection.mjs', 'editor/test/name-input.mjs',
    'LICENSE',
  ];
  for (const f of editorFiles) {
    if (!fs.existsSync(path.join(ROOT, f))) {
      console.error('missing', f);
      process.exit(2);
    }
  }
  const editorZip = zip(editorFiles.map((f) => [f.replace(/^editor\//, ''), readNormalized(f)]));

  const patchFiles = [
    ['INSTALL.md', 'patch/INSTALL.md'],
    ['ItemBoxV9/exefs/1.4.0.pchtxt', 'patch/1.4.0-core-170w.pchtxt'],
    ['optional-210w-full/1.4.0.pchtxt', 'patch/1.4.0.pchtxt'],
    ['tools/migrate-save.html', 'tools/migrate-save.html'],
    ['tools/migrate-save-v7.mjs', 'tools/migrate-save-v7.mjs'],
    ['editor/core/container.mjs', 'editor/core/container.mjs'],
    ['editor/core/header.mjs', 'editor/core/header.mjs'],
    ['editor/core/items.mjs', 'editor/core/items.mjs'],
    ['docs/patches/item-box-v7-plugin-spec.md', 'docs/patches/item-box-v7-plugin-spec.md'],
    ['docs/patches/issue1-sort-rootcause-20261124.md', 'docs/patches/issue1-sort-rootcause-20261124.md'],
    ['LICENSE', 'LICENSE'],
  ];
  for (const [, repoPath] of patchFiles) {
    if (!fs.existsSync(path.join(ROOT, repoPath))) {
      console.error('missing', repoPath);
      process.exit(2);
    }
  }
  const patchZip = zip(patchFiles.map(([zipPath, repoPath]) => [zipPath, readNormalized(repoPath)]));

  // --- Phase 2: Isolated unpack smoke test BEFORE publishing zips & SHA256SUMS.txt -------------------------------
  console.log('=== [3/3] Verifying unpacked archive self-containment & post-pack smoke gates ===');
  const smokeRoot = fs.mkdtempSync(path.join(resolveSafeTmpBase(ROOT), `mhgu-release-smoke-${process.pid}-`));
  try {
    const patchDir = path.join(smokeRoot, 'patch');
    const editorDir = path.join(smokeRoot, 'editor');
    const patchUnpacked = unzipToDir(patchZip, patchDir);
    const editorUnpacked = unzipToDir(editorZip, editorDir);
    if (patchUnpacked.count !== patchFiles.length) throw new Error(`patch zip entry count mismatch: ${patchUnpacked.count} != ${patchFiles.length}`);
    if (editorUnpacked.count !== editorFiles.length) throw new Error(`editor zip entry count mismatch: ${editorUnpacked.count} != ${editorFiles.length}`);

    const packed170Path = path.join(patchDir, 'ItemBoxV9/exefs/1.4.0.pchtxt');
    const packed210Path = path.join(patchDir, 'optional-210w-full/1.4.0.pchtxt');
    const packed170 = fs.readFileSync(packed170Path);
    const expected170 = readNormalized('patch/1.4.0-core-170w.pchtxt');
    if (!packed170.equals(expected170)) {
      throw new Error('smoke test failed: ItemBoxV9/exefs/1.4.0.pchtxt does not match normalized patch/1.4.0-core-170w.pchtxt');
    }
    const packed210 = fs.readFileSync(packed210Path);
    const expected210 = readNormalized('patch/1.4.0.pchtxt');
    if (!packed210.equals(expected210)) {
      throw new Error('smoke test failed: optional-210w-full/1.4.0.pchtxt does not match normalized patch/1.4.0.pchtxt');
    }
    verifyPchtxtStrictStatic(packed170Path, 170);
    verifyPchtxtStrictStatic(packed210Path, 210);

    if (patchUnpacked.names.some((n) => n.includes('experimental-v8'))) {
      throw new Error('smoke test failed: experimental-v8 entry must not be present in player patch zip');
    }
    const crlf = Buffer.from('\r\n');
    for (const [label, dir] of [['patch', patchDir], ['editor', editorDir]]) {
      const lic = fs.readFileSync(path.join(dir, 'LICENSE'));
      if (lic.includes(crlf)) {
        throw new Error(`smoke test failed: CRLF bytes found in ${label} LICENSE`);
      }
    }

    const migRes = await runScriptDualMode(path.join(patchDir, 'tools/migrate-save-v7.mjs'), ['--selftest'], {
      cwd: patchDir,
      scratchDir: smokeRoot,
    });
    if (migRes.status !== 0) {
      throw new Error(`unpacked migrate-save-v7.mjs --selftest failed (exit ${migRes.status}): ${migRes.stderr || migRes.stdout}`);
    }

    for (const rel of ['test/core-safety.mjs', 'test/file-selection.mjs', 'test/name-input.mjs', 'test/serve.mjs']) {
      const tRes = await runNodeTestDualMode(path.join(editorDir, rel), {
        cwd: editorDir,
        scratchDir: smokeRoot,
      });
      if (tRes.status !== 0 || tRes.passed === 0) {
        throw new Error(`unpacked editor ${rel} failed: ${tRes.stderr || tRes.stdout}`);
      }
    }
    const synSamples = await createSyntheticEditorSamplesDir(editorDir, smokeRoot);
    const rtRes = await runScriptDualMode(path.join(editorDir, 'test/roundtrip.mjs'), [synSamples], {
      cwd: editorDir,
      scratchDir: smokeRoot,
    });
    if (rtRes.status !== 0 || !/FAIL 0\s+effective alternate checks [1-9]/.test(rtRes.stdout)) {
      throw new Error(`unpacked editor test/roundtrip.mjs failed: ${rtRes.stderr || rtRes.stdout}`);
    }
  } finally {
    fs.rmSync(smokeRoot, { recursive: true, force: true });
  }

  // Only write archives + SHA256SUMS after all pre-pack AND post-pack gates succeed!
  fs.writeFileSync(path.join(OUT, 'mhgu-save-editor.zip'), editorZip);
  fs.writeFileSync(path.join(OUT, 'mhgu-item-box-v9.zip'), patchZip);

  const manifest = [
    ['mhgu-save-editor.zip', editorZip],
    ['mhgu-item-box-v9.zip', patchZip],
  ].map(([n, b]) => `${sha(b)}  ${n}`).join('\n') + '\n';
  fs.writeFileSync(path.join(OUT, 'SHA256SUMS.txt'), manifest);
  console.log('\n' + manifest.trim());
  console.log(`\nwritten to ${OUT}`);
}

const isMain = import.meta.main === true
  || (process.argv[1] !== undefined && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href);

if (isMain) {
  const cli = parseReleaseCliArgs(process.argv.slice(2), ROOT);
  if (cli.exitCode !== null) {
    console.error(cli.error);
    process.exit(cli.exitCode);
  }
  try {
    await packageRelease(cli.outDir);
  } catch (err) {
    console.error(`RELEASE GATE FAILURE: ${err?.message || String(err)}`);
    process.exit(1);
  }
}
