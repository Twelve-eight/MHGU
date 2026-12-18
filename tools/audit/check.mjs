#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// check.mjs — Unified MHGU repository audit, parser selftest, editor safety, and Wave-6 KB hygiene gate.
//
// Asserts structural invariants across documentation, coverage tables, Wave-6 clean-room hygiene,
// all 7 tools/mhgu/*.selftest.mjs suites, all 5 editor/test/*.mjs suites, V9 save migrator selftest,
// and V9 .pchtxt patch verification (full ARM32 simulation when private main.140.flat.bin is present,
// or strict ips_layer.cpp static 210w + 170w contract verification with explicit labeled skip when absent).
//
// Forbids vacuous 0/0 passes, rejects unknown CLI flags (exit 2), and blocks --skip-* bypasses (exit 13).

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  canSpawnChild,
  resolveSafeTmpBase,
  runSelfTest as runWave6HygieneSelfTest,
  runHygieneAudit as runWave6HygieneAudit,
} from './check-wave6-kb-hygiene.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const EXPECTED_NSOBID_140 = 'FB08F1D20FD1204FE7070672777F869B';
const MHGU_140_TEXT_END = 0x13f1dec;

export function safeExistsSync(p) {
  if (!p) return false;
  try { return fs.existsSync(p); } catch { return false; }
}

export function resolvePrivateFlat(rootDir = ROOT) {
  const hasExplicitPrivateRoot = process.env.MHGU_PRIVATE_ROOT !== undefined;
  const candidates = [
    process.env.FLAT || null,
    process.env.MHGU_IMAGE || null,
    ...(hasExplicitPrivateRoot
      ? [process.env.MHGU_PRIVATE_ROOT ? path.join(process.env.MHGU_PRIVATE_ROOT, 'main.140.flat.bin') : null]
      : [path.join(rootDir, 'main.140.flat.bin'), path.resolve(rootDir, '../MHGU-private/main.140.flat.bin')]),
  ].filter(Boolean);
  return candidates.find(safeExistsSync) || null;
}

export function parseCheckCliArgs(argv) {
  const opts = { json: false, exitCode: null, error: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') {
      opts.exitCode = 2;
      opts.error = 'usage: node tools/audit/check.mjs [--json]';
      return opts;
    }
    if (/^--(?:skip|no-verify|bypass|ignore)(?:$|-|=)/i.test(a)) {
      opts.exitCode = 13;
      opts.error = `gate bypass flag forbidden (${a}); all offline audit gates are mandatory`;
      return opts;
    }
    if (a === '--json') {
      opts.json = true;
    } else {
      opts.exitCode = 2;
      opts.error = `unknown argument: ${a}`;
      return opts;
    }
  }
  return opts;
}

/**
 * Strict Yuzu/Suyu/Eden ips_layer.cpp-equivalent static .pchtxt contract verifier.
 * Runs 100% offline without needing private main.140.flat.bin.
 */
export function verifyPchtxtStrictStatic(filePath, expectedWordCount) {
  if (!safeExistsSync(filePath)) {
    throw new Error(`missing patch file: ${filePath}`);
  }
  const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
  let nsobid = null;
  let offsetShift = 0;
  const records = new Map();
  let enabledBlocks = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.trimStart().startsWith('#')) {
      throw new Error(`${filePath}:${i + 1}: '#' comment forbidden (breaks pre-PR#4124 Eden parsers)`);
    }
    if (line.startsWith('@stop')) break;
    if (line.startsWith('@nsobid-')) {
      nsobid = line.slice(8).trim();
    } else if (line.startsWith('@enabled')) {
      enabledBlocks++;
      while (i + 1 < lines.length) {
        const pl = lines[++i];
        if (pl.startsWith('//')) continue;
        if (pl.trimStart().startsWith('#')) {
          throw new Error(`${filePath}:${i + 1}: '#' comment inside @enabled forbidden`);
        }
        if (pl.startsWith('@enabled') || pl.startsWith('@disabled')) { i--; break; }
        if (pl.startsWith('@stop')) {
          for (let j = i + 1; j < lines.length; j++) {
            if (lines[j].trim().length > 0) {
              throw new Error(`${filePath}:${i + 1}: @stop inside @enabled followed by non-empty line ${j + 1}`);
            }
          }
          i--;
          break;
        }
        if (pl.startsWith('@')) {
          const m = pl.match(/^@flag\s+offset_shift\s+(0x[0-9a-fA-F]+|-?\d+)/);
          if (m) offsetShift = Number.parseInt(m[1], 0);
          continue;
        }
        if (pl.length < 11) {
          throw new Error(`${filePath}:${i + 1}: length ${pl.length} < 11 inside @enabled would truncate patch`);
        }
        if (!/^[0-9a-fA-F]{8} [0-9a-fA-F]{8}$/.test(pl)) {
          throw new Error(`${filePath}:${i + 1}: must be exact "OOOOOOOO HHHHHHHH" without trailing whitespace/comments`);
        }
        const off = (Number.parseInt(pl.slice(0, 8), 16) + offsetShift) >>> 0;
        const bytes = Buffer.from(pl.slice(9, 17), 'hex');
        if (bytes.length !== 4) throw new Error(`${filePath}:${i + 1}: record size ${bytes.length} != 4`);
        if (off < 0x100 || off + 4 > 0x100 + MHGU_140_TEXT_END) {
          throw new Error(`${filePath}:${i + 1}: offset 0x${off.toString(16)} outside .text`);
        }
        if (records.has(off)) throw new Error(`${filePath}:${i + 1}: duplicate offset 0x${off.toString(16)}`);
        records.set(off, bytes);
      }
    }
  }
  assert.equal(nsobid, EXPECTED_NSOBID_140, `${filePath}: unexpected @nsobid ${nsobid}`);
  assert.equal(enabledBlocks, 1, `${filePath}: expected 1 @enabled block, got ${enabledBlocks}`);
  assert.equal(records.size, expectedWordCount, `${filePath}: expected ${expectedWordCount} records, got ${records.size}`);
  return { nsobid, recordCount: records.size };
}

/**
 * Create a temporary directory containing clean-room synthetic .hnt and 3-slot .system
 * containers (zero retail save data) so editor/test/roundtrip.mjs exercises all probes offline.
 */
export async function createSyntheticEditorSamplesDir(editorRootDir, tmpParent = os.tmpdir()) {
  const coreDir = path.join(editorRootDir, 'core');
  const C = await import(pathToFileURL(path.join(coreDir, 'container.mjs')).href);
  const H = await import(pathToFileURL(path.join(coreDir, 'header.mjs')).href);

  const dir = fs.mkdtempSync(path.join(tmpParent, 'w17i-editor-samples-'));

  // 1. Clean-room synthetic .hnt
  const hntBytes = Buffer.alloc(C.HNT_SIZE, 0);
  const hntView = C.hunterView(C.openHnt(hntBytes), 0);
  H.writeName(hntView, 'SynthHnt');
  H.writeHr(hntView, 1);
  fs.writeFileSync(path.join(dir, 'synthetic.hnt'), hntBytes);

  // 2. Clean-room synthetic 3-slot .system
  const sysBytes = Buffer.alloc(C.SYSTEM_SIZE, 0);
  const stride = C.BLOCK_SIZE + 36;
  const firstRecord = 0x18cc78;
  for (let i = 0; i < 3; i++) {
    sysBytes.writeUInt32LE(firstRecord + i * stride, 0x34 + 4 * i);
  }
  const sysFile = C.openSystem(sysBytes);
  for (let i = 0; i < 3; i++) {
    const view = C.hunterView(sysFile, i);
    H.writeName(view, `Slot${i}`);
    H.writeHr(view, i + 1);
  }
  fs.writeFileSync(path.join(dir, 'synthetic.system'), sysBytes);
  return dir;
}

function installFsShim(rootDir, resolvedFlat) {
  const origExists = fs.existsSync.bind(fs);
  const origReadFile = fs.readFileSync.bind(fs);
  const origWriteFile = fs.writeFileSync.bind(fs);
  const origStat = fs.statSync.bind(fs);
  const origReaddir = fs.readdirSync.bind(fs);
  const rootResolved = path.resolve(rootDir);
  const mirrorRoot = process.env.OMP_WS_ROOT
    ? path.join(process.env.OMP_WS_ROOT, 'MHGU')
    : null;
  const safeOrigExists = (q) => {
    if (!q) return false;
    try { return origExists(q); } catch { return false; }
  };
  const hasMirrorRoot = safeOrigExists(mirrorRoot);
  const reportTsv = path.join(rootResolved, 'docs/analysis/code/inventory/coverage-report.tsv');
  const legacyDriveRe = /^[A-Za-z]:[\\/].*?MHGU(?:-private)?[\\/](.+)$/;

  function remap(p) {
    if (typeof p !== 'string') return p;
    let cur = p;
    const m = legacyDriveRe.exec(cur);
    if (m) {
      const sub = m[1].replace(/\\/g, '/');
      if (sub === 'main.140.flat.bin' && resolvedFlat) return resolvedFlat;
      cur = path.join(rootResolved, sub);
    }
    const abs = path.resolve(cur);
    if (hasMirrorRoot && abs.startsWith(rootResolved + path.sep) && !safeOrigExists(abs)) {
      const rel = path.relative(rootResolved, abs);
      const mirrorCand = path.join(mirrorRoot, rel);
      if (safeOrigExists(mirrorCand)) return mirrorCand;
    }
    return cur;
  }

  fs.existsSync = (p) => safeOrigExists(remap(p));
  fs.readFileSync = (p, ...rest) => origReadFile(remap(p), ...rest);
  fs.statSync = (p, ...rest) => origStat(remap(p), ...rest);
  fs.readdirSync = (p, opts) => {
    const mapped = remap(p);
    const baseList = origReaddir(mapped, opts);
    if (typeof p === 'string' && hasMirrorRoot) {
      const abs = path.resolve(mapped);
      if (abs.startsWith(path.join(rootResolved, 'docs'))) {
        const rel = path.relative(rootResolved, abs);
        const mirrorDir = path.join(mirrorRoot, rel);
        if (safeOrigExists(mirrorDir)) {
          const extra = origReaddir(mirrorDir, opts);
          const withTypes = Boolean(opts && typeof opts === 'object' && opts.withFileTypes);
          const seen = new Set(baseList.map((e) => (withTypes ? e.name : String(e))));
          for (const e of extra) {
            const k = withTypes ? e.name : String(e);
            if (!seen.has(k)) {
              seen.add(k);
              baseList.push(e);
            }
          }
        }
      }
    }
    return baseList;
  };
  fs.writeFileSync = (p, data, ...rest) => {
    const target = remap(p);
    if (typeof target === 'string' && path.resolve(target) === reportTsv) {
      try {
        return origWriteFile(target, data, ...rest);
      } catch (err) {
        if (err && (err.code === 'ERR_ACCESS_DENIED' || err.code === 'EROFS' || err.code === 'EACCES')) {
          const existing = origReadFile(reportTsv, 'utf8').replace(/\r\n/g, '\n');
          const next = String(data).replace(/\r\n/g, '\n');
          if (existing !== next) {
            throw new Error('coverage-report.tsv differs from report.mjs recomputation under read-only root');
          }
          return undefined;
        }
        throw err;
      }
    }
    return origWriteFile(target, data, ...rest);
  };

  return () => {
    fs.existsSync = origExists;
    fs.readFileSync = origReadFile;
    fs.statSync = origStat;
    fs.readdirSync = origReaddir;
    fs.writeFileSync = origWriteFile;
  };
}

let inprocSeq = 0;

function rewriteModuleForInProcess(absScript, srcRaw) {
  const scriptDir = path.dirname(absScript);
  const scriptUrl = pathToFileURL(absScript).href;
  let src = srcRaw.replace(/^#![^\n]*\n/, '');

  // Preserve directory resolution while keeping main-module fileURLToPath(import.meta.url) === argv[1] intact.
  src = src.replace(
    /path\.dirname\s*\(\s*fileURLToPath\s*\(\s*import\.meta\.url\s*\)\s*\)/g,
    JSON.stringify(scriptDir),
  );
  src = src.replace(
    /new\s+URL\s*\(([^,]+),\s*import\.meta\.url\s*\)/g,
    (_, relExpr) => `new URL(${relExpr}, ${JSON.stringify(scriptUrl)})`,
  );
  src = src.replace(
    /(from\s+['"]|import\s*\(\s*['"])(\.\.?\/[^'"]+)(['"])/g,
    (_, a, rel, c) => `${a}${pathToFileURL(path.resolve(scriptDir, rel)).href}${c}`,
  );
  src = src.replace(/(\bmain\s*\(\s*process\.argv\.slice\(2\)\s*\)\s*\.catch\s*\()/g, 'await $1');

  // When running migrate-save-v7.mjs --selftest without ChildProcess permission, route its internal CLI self-spawn to runCli().
  if (path.basename(absScript) === 'migrate-save-v7.mjs') {
    src = src.replace(
      /import\s*\{\s*execFileSync\s*\}\s*from\s*["']node:child_process["'];/,
      [
        'function execFileSync(_bin, argv) {',
        '  const prevArgv = process.argv; const origExit = process.exit; const origLog = console.log; const origErr = console.error; const origWarn = console.warn;',
        '  let out = "", errOut = "", exitCode = 0;',
        '  process.argv = [_bin, ...argv];',
        '  process.exit = (c = 0) => { exitCode = Number(c); throw { __migSelfExit: exitCode }; };',
        '  console.log = (...a) => { out += a.map(String).join(" ") + "\\n"; };',
        '  console.error = (...a) => { errOut += a.map(String).join(" ") + "\\n"; };',
        '  console.warn = (...a) => { errOut += a.map(String).join(" ") + "\\n"; };',
        '  try { runCli(); } catch (e) {',
        '    if (e && typeof e === "object" && "__migSelfExit" in e) { exitCode = e.__migSelfExit; }',
        '    else { errOut += (e?.message || String(e)) + "\\n"; exitCode = 1; }',
        '  } finally { process.argv = prevArgv; process.exit = origExit; console.log = origLog; console.error = origErr; console.warn = origWarn; }',
        '  if (exitCode !== 0) { const ex = new Error(errOut || `exit ${exitCode}`); ex.status = exitCode; ex.stdout = out; ex.stderr = errOut; throw ex; }',
        '  return out;',
        '}',
      ].join('\n'),
    );
  }

  // When running annotate-reach-selftest.mjs without ChildProcess permission, route child() through capture().
  if (path.basename(absScript) === 'annotate-reach-selftest.mjs') {
    src = src.replace(
      'function child(args, cwd) {',
      'function child(args, cwd) { return capture(args.slice(1), cwd); }\nfunction _unusedSpawnChild(args, cwd) {',
    );
  }

  return src;
}

export async function runScriptDualMode(absScript, args = [], {
  cwd = ROOT,
  env = {},
  resolvedFlat = null,
  scratchDir = resolveSafeTmpBase(cwd),
} = {}) {
  const fullScript = path.resolve(cwd, absScript);
  const safeTmp = scratchDir || resolveSafeTmpBase(cwd);
  if (canSpawnChild() && fs.existsSync(path.join(ROOT, 'docs/data/functions-retile.csv.gz'))) {
    const mergedEnv = { ...process.env, TEMP: safeTmp, TMP: safeTmp, TMPDIR: safeTmp, ...env };
    if (resolvedFlat && !mergedEnv.FLAT) mergedEnv.FLAT = resolvedFlat;
    else if (!resolvedFlat && process.env.MHGU_PRIVATE_ROOT !== undefined && !('FLAT' in env) && !process.env.FLAT) mergedEnv.FLAT = '';
    try {
      const stdout = execFileSync(process.execPath, [fullScript, ...args], {
        cwd,
        encoding: 'utf8',
        env: mergedEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      return { status: 0, stdout, stderr: '' };
    } catch (err) {
      return {
        status: Number(err.status ?? 1),
        stdout: String(err.stdout || ''),
        stderr: String(err.stderr || err.message || ''),
      };
    }
  }

  const restoreFs = installFsShim(ROOT, resolvedFlat);
  const src = rewriteModuleForInProcess(fullScript, fs.readFileSync(fullScript, 'utf8'));
  const tmpMod = path.join(scratchDir, `__w17i_inproc_${process.pid}_${++inprocSeq}_${path.basename(fullScript)}`);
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
  const effectiveEnv = { ...env };
  if (resolvedFlat && !('FLAT' in effectiveEnv) && !process.env.FLAT) {
    effectiveEnv.FLAT = resolvedFlat;
  }
  for (const [k, v] of Object.entries(effectiveEnv)) {
    savedEnv.set(k, process.env[k]);
    if (v === undefined || v === null) delete process.env[k];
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
      stderr += (err?.stack || err?.message || String(err)) + '\n';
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
    restoreFs();
    fs.rmSync(tmpMod, { force: true });
  }
  return { status, stdout, stderr };
}

export async function runNodeTestDualMode(absTestFile, { cwd = ROOT, scratchDir = resolveSafeTmpBase(cwd) } = {}) {
  const fullTest = path.resolve(cwd, absTestFile);
  const safeTmp = scratchDir || resolveSafeTmpBase(cwd);
  if (canSpawnChild()) {
    try {
      const stdout = execFileSync(process.execPath, ['--test', fullTest], {
        cwd,
        encoding: 'utf8',
        env: { ...process.env, TEMP: safeTmp, TMP: safeTmp, TMPDIR: safeTmp },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      return { status: 0, passed: 1, skipped: 0, stdout, stderr: '' };
    } catch (err) {
      return {
        status: Number(err.status ?? 1),
        passed: 0,
        skipped: 0,
        stdout: String(err.stdout || ''),
        stderr: String(err.stderr || err.message || ''),
      };
    }
  }

  let src = rewriteModuleForInProcess(fullTest, fs.readFileSync(fullTest, 'utf8'));
  src = src.replace(
    /import\s+test\s+from\s+['"]node:test['"];?/,
    'const test = (...args) => globalThis.__w17iRegisterNodeTest(...args);',
  );
  const tmpMod = path.join(scratchDir, `__w17i_ntest_${process.pid}_${++inprocSeq}_${path.basename(fullTest)}`);
  fs.writeFileSync(tmpMod, src);

  const queue = [];
  globalThis.__w17iRegisterNodeTest = (name, optsOrFn, maybeFn) => {
    const fn = typeof optsOrFn === 'function' ? optsOrFn : maybeFn;
    queue.push({ name, fn });
  };

  let passed = 0;
  let skipped = 0;
  const errors = [];
  const prevArgv = process.argv;
  process.argv = [process.execPath, tmpMod];
  try {
    await import(pathToFileURL(tmpMod).href);
    for (const item of queue) {
      if (!canSpawnChild() && /\bspawn\s*\(/.test(String(item.fn))) {
        skipped++;
        continue;
      }
      const afters = [];
      const t = { after: (cb) => afters.push(cb) };
      try {
        await item.fn(t);
        passed++;
      } catch (err) {
        errors.push(`${item.name}: ${err?.message || String(err)}`);
      } finally {
        for (const cb of afters.reverse()) {
          try { await cb(); } catch { /* ignore cleanup error */ }
        }
      }
    }
  } catch (err) {
    errors.push(err?.message || String(err));
  } finally {
    process.argv = prevArgv;
    delete globalThis.__w17iRegisterNodeTest;
    fs.rmSync(tmpMod, { force: true });
  }

  const ok = errors.length === 0 && passed > 0;
  return {
    status: ok ? 0 : 1,
    passed,
    skipped,
    stdout: `passed=${passed} skipped=${skipped}`,
    stderr: errors.join('; '),
  };
}

export async function runAllAuditGates({ root = ROOT, quiet = false } = {}) {
  const rootDir = path.resolve(root);
  const scratch = fs.mkdtempSync(path.join(resolveSafeTmpBase(rootDir), 'w17i-check-gates-'));
  const resolvedFlat = resolvePrivateFlat(rootDir);

  let passed = 0;
  let failures = 0;
  let skipped = 0;
  const records = [];
  const log = (msg) => { if (!quiet) console.log(msg); };
  const ok = (m) => { passed++; records.push({ status: 'PASS', message: m }); log(`PASS ${m}`); };
  const bad = (m) => { failures++; records.push({ status: 'FAIL', message: m }); log(`FAIL ${m}`); };
  const skip = (m) => { skipped++; records.push({ status: 'SKIP', message: m }); log(`SKIP ${m}`); };

  try {
    // 1. manifest vs disk
    const manifest = fs.readFileSync(path.join(rootDir, 'docs/analysis/audit/MANIFEST.tsv'), 'utf8')
      .split('\n').slice(1).filter(Boolean).map((l) => l.replace(/\r$/, '').split('\t')[0]);
    const onDisk = [];
    (function walk(d) {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const q = path.join(d, e.name);
        if (e.isDirectory()) walk(q);
        else if (e.name.endsWith('.md')) onDisk.push(path.relative(rootDir, q).replace(/\\/g, '/'));
      }
    })(path.join(rootDir, 'docs'));
    const missing = manifest.filter((d) => !onDisk.includes(d));
    const added = onDisk.filter((d) => !manifest.includes(d));
    if (missing.length) bad(`manifest lists ${missing.length} doc(s) that no longer exist: ${missing.slice(0, 3).join(', ')}`);
    else ok(`manifest covers ${manifest.length} docs, all present`);
    if (added.length) log(`note ${added.length} doc(s) exist but are not in the frozen manifest (new since 2026-11-03): ${added.slice(0, 3).join(', ')}`);

    // 2. every manifest doc has at least one verdict
    const allPath = path.join(rootDir, 'docs/analysis/audit/ROUND1-ALL.tsv');
    if (!fs.existsSync(allPath)) bad('ROUND1-ALL.tsv missing (run tools/audit/summarize.mjs)');
    else {
      const docs = new Set(fs.readFileSync(allPath, 'utf8').split('\n').slice(1).filter(Boolean).map((l) => l.split('\t')[1]));
      const un = manifest.filter((d) => !docs.has(d));
      if (un.length) bad(`${un.length} manifest doc(s) have no verdict: ${un.slice(0, 3).join(', ')}`);
      else ok(`all ${manifest.length} manifest docs carry a verdict`);
    }

    // 3. slice TSVs keep their contract header
    let badHeaders = 0;
    for (const f of fs.readdirSync(path.join(rootDir, 'docs/analysis/audit')).filter((x) => x.endsWith('.tsv') && !/^(MANIFEST|DOC-LINKS|ROUND1-ALL|TIERB-CONF-RECOUNT|LINK-STATUS|literal-counts)/.test(x) && !/-FIXES\.tsv$/.test(x))) {
      const head = fs.readFileSync(path.join(rootDir, 'docs/analysis/audit', f), 'utf8').split('\n')[0].replace(/\r$/, '');
      if (head !== 'doc\titem\tverdict\tevidence\tnote') {
        bad(`${f}: unexpected header "${head.slice(0, 60)}"`);
        badHeaders++;
      }
    }
    if (badHeaders === 0) ok('slice TSV headers checked');

    // 4. coverage meter
    {
      const r = await runScriptDualMode('tools/mhgu/coverage/report.mjs', [], { cwd: rootDir, resolvedFlat, scratchDir: scratch });
      const m = /denominator: (\d+) functions, (\d+) instructions/.exec(r.stdout);
      if (r.status !== 0 || !m) bad(`coverage meter failed: ${(r.stderr || r.stdout).slice(0, 140)}`);
      else {
        ok(`coverage meter: ${m[1]} functions / ${m[2]} instructions`);
        const a = /tier A \(verified\)\t(\d+)\t(\d+)\t([\d.]+)%/.exec(r.stdout);
        if (a) log(`note tier A now ${a[1]} functions / ${a[3]}% of instructions`);
      }
    }

    // 5. evidence tables schema & partition
    {
      const r = await runScriptDualMode('tools/mhgu/coverage/check-artifacts.mjs', [], { cwd: rootDir, resolvedFlat, scratchDir: scratch });
      const m = /checked (\d+) evidence files, (\d+) rows, (\d+) distinct functions/.exec(r.stdout);
      if (r.status === 0 && /^PASS/m.test(r.stdout) && m) ok(`evidence tables: ${m[1]} files, ${m[2]} rows, ${m[3]} functions`);
      else bad(`evidence tables failed: ${r.stdout.split('\n').find((l) => l.startsWith('ERR')) || (r.stderr || r.stdout).slice(0, 140)}`);
    }

    // 6. evidence rows binary re-verification (requires private main.140.flat.bin)
    if (!resolvedFlat) {
      skip('evidence rows re-verified (private main.140.flat.bin absent; static schema verified in gate 5)');
    } else {
      const r = await runScriptDualMode('tools/mhgu/coverage/verify-evidence.mjs', [], {
        cwd: rootDir,
        env: { SAMPLE: '100000' },
        resolvedFlat,
        scratchDir: scratch,
      });
      const m = /total (\d+)\/(\d+) = ([\d.]+)%/.exec(r.stdout);
      const sk = /(\d+) further A rows carry no machine-checkable claim/.exec(r.stdout);
      const un = /(\d+) unparsed/.exec(r.stdout);
      if (r.status === 0 && m && m[1] === m[2]) {
        ok(`evidence rows re-verified: ${m[2]} rows, all consistent` + (sk ? `; ${sk[1]} rest on a class-name or taxonomy judgement` : '') + (un ? `; ${un[1]} carry a claim shape no handler parses` : ''));
      } else {
        bad(`evidence rows re-verified: ${r.stdout.split('\n').filter((l) => l.includes('FAIL')).join(' ') || (r.stderr || r.stdout).slice(0, 160)}`);
      }
    }

    // 7. inferred rows anchor re-derivation
    {
      const r = await runScriptDualMode('tools/mhgu/coverage/verify-inferred.mjs', [], {
        cwd: rootDir,
        env: { SAMPLE: '100000' },
        resolvedFlat,
        scratchDir: scratch,
      });
      const m = /total (\d+)\/(\d+) = ([\d.]+)%/.exec(r.stdout);
      if (r.status === 0 && m && Number(m[3]) >= 99.5) ok(`inferred rows re-derived: ${m[1]}/${m[2]} (${m[3]}%)`);
      else bad(`inferred rows re-derived: ${r.stdout.split('\n').filter((l) => l.includes('FAIL')).slice(0, 2).join(' ') || (r.stderr || r.stdout).slice(0, 160)}`);
    }

    // 8. independent coverage partition recomputation
    {
      const r = await runScriptDualMode('tools/mhgu/coverage/independent-coverage.mjs', [], { cwd: rootDir, resolvedFlat, scratchDir: scratch });
      const m = /covered at >=90% independently: (\d+) = ([\d.]+)%/.exec(r.stdout);
      if (r.status === 0 && /^PASS /m.test(r.stdout)) ok(`independent recomputation reproduces the report partition (${m?.[2]}% of instructions)`);
      else bad('independent recomputation: ' + (r.stdout.split('\n').filter((l) => l.startsWith('DIFF')).slice(0, 3).join('; ') || (r.stderr || r.stdout).slice(0, 140)));
    }

    // 9. published project calibre vs canonical-metric.mjs
    {
      const r = await runScriptDualMode('tools/mhgu/coverage/canonical-metric.mjs', [], { cwd: rootDir, resolvedFlat, scratchDir: scratch });
      const cm = /canonical total\s+([\d.]+)%/.exec(r.stdout);
      if (r.status !== 0 || !cm) bad(`canonical-metric.mjs failed: ${(r.stderr || r.stdout).slice(0, 140)}`);
      else {
        const want = cm[1];
        const stated = [];
        for (const f of ['docs/analysis/code/coverage/METER.md', 'HANDOFF.md', 'docs/PROGRESS.md', 'docs/analysis/code-metrics.md']) {
          const lines = fs.readFileSync(path.join(rootDir, f), 'utf8').split(/\r?\n/);
          lines.forEach((l, i) => {
            if (!/(项目原始口径|Tier B conf=A)/.test(l)) return;
            if (!/Tier\s*A[^。]{0,60}B/.test(l)) return;
            const pcts = [...l.matchAll(/(\d+\.\d)%/g)].map((x) => x[1]);
            if (!pcts.length) return;
            if (!pcts.includes(want)) { bad(`${f}:${i + 1} states the project calibre as ${pcts.join('/') || 'no percentage'} but canonical-metric.mjs says ${want}%`); return; }
            const sum = /(\d+\.\d)%\**\s*\+\s*.{0,80}?(\d+\.\d)%\**\s*=\s*\**\s*(\d+\.\d)%/.exec(l);
            if (sum) {
              const [x, y, z] = [+sum[1], +sum[2], +sum[3]];
              if (Math.abs(x + y - z) > 0.15) bad(`${f}:${i + 1} calibre does not add up: ${x} + ${y} = ${z}`);
              else if (Math.abs(z - +want) > 0.001) bad(`${f}:${i + 1} calibre sum ends in ${z} but the script says ${want}`);
            }
            stated.push(`${f}:${i + 1}`);
          });
        }
        if (stated.length) ok(`published project calibre matches canonical-metric.mjs (${want}%) at ${stated.length} site(s)`);
        else bad(`no document states the project calibre ${want}%`);
      }
    }

    // 10. METER.md header numbers vs coverage-report.tsv
    try {
      const rows = fs.readFileSync(path.join(rootDir, 'docs/analysis/code/inventory/coverage-report.tsv'), 'utf8').split(/\r?\n/);
      const row = (prefix) => rows.find((l) => l.startsWith(prefix));
      const numCell = (l, i) => (l ? l.split('\t')[i] : null);
      const src = [
        numCell(row('covered at >=90% precision'), 3), numCell(row('covered at >=90% precision'), 4),
        numCell(row('covered, spread pooled at 72.4%'), 3), numCell(row('covered, spread pooled at 72.4%'), 4),
        numCell(row('expected explained fraction (precision-weighted'), 3),
        numCell(row('expected explained fraction (optimistic'), 3),
        numCell(row('partition: no label'), 3), numCell(row('partition: no label'), 4),
      ].map((x) => (x || '').replace('%', ''));
      if (src.some((x) => !/^\d+\.\d$/.test(x))) bad(`coverage-report.tsv headline rows unreadable: ${JSON.stringify(src)}`);
      else {
        const allowed = new Set([...src, '72.4']);
        const line = fs.readFileSync(path.join(rootDir, 'docs/analysis/code/coverage/METER.md'), 'utf8')
          .split(/\r?\n/).find((l) => l.includes('当前口径'));
        if (!line) bad('METER.md has no headline calibre line');
        else {
          const got = [...line.matchAll(/(\d+\.\d)%/g)].map((m) => m[1]);
          const miss = src.filter((x) => !got.includes(x));
          const extra = got.filter((x) => !allowed.has(x));
          if (miss.length || extra.length) bad(`METER.md header does not match the report: missing ${miss.join('/') || '-'}, unexpected ${extra.join('/') || '-'}`);
          else ok(`METER.md header numbers match coverage-report.tsv (${src.join('/')})`);
        }
      }
    } catch (e) {
      bad(`headline cross-check failed: ${String(e.message).slice(0, 120)}`);
    }

    // 11. save-side structural member-length formula check
    try {
      let checked = 0;
      const before = failures;
      for (const f of ['docs/PROGRESS.md', 'docs/save-layout/coverage-map.md']) {
        fs.readFileSync(path.join(rootDir, f), 'utf8').split(/\r?\n/).forEach((l, i) => {
          if (!/×\s*0\.85|x\s*0\.85/.test(l)) return;
          checked++;
          if (/227,386\s*\+/.test(l)) bad(`${f}:${i + 1} uses 227,386 (end offset) as member length`);
          if (!/226,754/.test(l)) bad(`${f}:${i + 1} structural formula does not use member length 226,754`);
        });
      }
      if (!checked) bad('no save-side structural formula found to check');
      else if (failures === before) ok(`save-side structural formula uses the member length, not the end offset (${checked} site(s))`);
    } catch (e) {
      bad(`save-side formula check failed: ${String(e.message).slice(0, 120)}`);
    }

    // 12. optional mhgu.db foreign-key check
    try {
      const dbPath = process.env.MHGU_DB || path.join(rootDir, 'docs/data/mhgu.db');
      if (!safeExistsSync(dbPath)) {
        log(`note database ${path.relative(rootDir, dbPath)} is not present (untracked 18 MB artefact); foreign-key gate skipped`);
      } else {
        const { DatabaseSync } = await import('node:sqlite');
        const db = new DatabaseSync(dbPath, { readOnly: true });
        try {
          const KNOWN = { quests: 1127, meow_rewards: 1168, skills: 326 };
          const got = {};
          let total = 0;
          for (const r of db.prepare('pragma foreign_key_check').all()) { got[r.table] = (got[r.table] || 0) + 1; total++; }
          const unknown = Object.keys(got).filter((t) => !(t in KNOWN));
          const changed = Object.keys(KNOWN).filter((t) => (got[t] || 0) !== KNOWN[t]);
          if (unknown.length) bad(`database foreign keys: new dangling table(s) ${unknown.join(', ')}`);
          else if (changed.length) bad(`database foreign keys: known table(s) changed count ${changed.join(', ')}`);
          else {
            const real = db.prepare(`select
              (select count(*) from skills where skill_tree_id>0 and skill_tree_id not in (select _id from skill_trees)) +
              (select count(*) from meow_rewards where meow_location_id>0 and meow_location_id not in (select _id from meow_locations)) +
              (select count(*) from quests where permit_monster_id>0 and permit_monster_id not in (select _id from monsters)) as n`).get().n;
            if (real !== 0) bad(`database foreign keys: ${real} real orphan(s)`);
            else ok(`database foreign keys: ${total} known violations only, 0 real orphans`);
          }
        } finally {
          db.close();
        }
      }
    } catch (e) {
      bad(`database foreign-key check failed: ${String(e.message).slice(0, 120)}`);
    }

    // 13. function CFG boundaries (fn-body.mjs --check; requires private main.140.flat.bin)
    if (!resolvedFlat) {
      skip('function bodies (W6-P126 fn-body --check: private main.140.flat.bin absent)');
    } else {
      const r = await runScriptDualMode('tools/mhgu/fn-body.mjs', ['--check'], { cwd: rootDir, resolvedFlat, scratchDir: scratch });
      const n = (r.stdout.match(/^ok {2}/gm) ?? []).length;
      if (r.status === 0 && /all pass/.test(r.stdout) && n > 0) ok(`function bodies (W6-P126): ${n} control(s), leaf getters stay outside predecessors`);
      else bad(`function bodies (W6-P126) failed: ${(r.stderr || r.stdout).slice(0, 160)}`);
    }

    // 14. dual-reader literal-counts check (requires private main.140.flat.bin)
    if (!resolvedFlat) {
      skip('literal counts (2 readers: private main.140.flat.bin absent)');
    } else {
      const r = await runScriptDualMode('tools/audit/literal-counts-check.mjs', [], { cwd: rootDir, resolvedFlat, scratchDir: scratch });
      const n = (r.stdout.match(/^PASS 0x/gm) ?? []).length;
      if (r.status === 0 && /all pinned counts reproduce/.test(r.stdout) && n > 0) ok(`literal counts (2 readers): ${n} constant(s) reproduce and both readers agree`);
      else bad(`literal counts failed: ${(r.stderr || r.stdout).slice(0, 160)}`);
    }

    // 15 & 16. Wave-6 KB Hygiene Gate (--selftest + full repository scan)
    try {
      const st = await runWave6HygieneSelfTest();
      if (st.ok && st.count >= 5) ok(`Wave-6 KB hygiene --selftest (${st.count}/${st.count} positive + must-fail negative controls)`);
      else bad('Wave-6 KB hygiene --selftest failed');
    } catch (e) {
      bad(`Wave-6 KB hygiene --selftest threw: ${String(e.message).slice(0, 140)}`);
    }
    try {
      const hy = await runWave6HygieneAudit({ root: rootDir, strictZeroDrive: true });
      if (hy.ok && hy.counts.checkedTotal > 0) {
        ok(`Wave-6 KB hygiene scan --strict-zero-drive (${hy.counts.checkedTotal} files, ${hy.counts.docLinksChecked} doc links, ${hy.warnings.length} remediation warning(s), 0 violations)`);
      } else {
        bad(`Wave-6 KB hygiene scan failed (${hy.violations.length} violation(s)): ${hy.violations.slice(0, 3).map(v => `${v.file}:${v.line}[${v.code}]`).join(', ')}`);
      }
    } catch (e) {
      bad(`Wave-6 KB hygiene scan threw: ${String(e.message).slice(0, 140)}`);
    }

    // 17..23. All 7 tools/mhgu/*.selftest.mjs suites (dynamic discovery + positive count guard)
    const mhguSelftests = fs.readdirSync(path.join(rootDir, 'tools/mhgu'))
      .filter((f) => f.endsWith('.selftest.mjs'))
      .sort();
    if (mhguSelftests.length < 7) {
      bad(`expected >= 7 tools/mhgu/*.selftest.mjs suites, found ${mhguSelftests.length}`);
    } else {
      for (const f of mhguSelftests) {
        const rel = `tools/mhgu/${f}`;
        const r = await runScriptDualMode(rel, [], { cwd: rootDir, resolvedFlat, scratchDir: scratch });
        if (r.status === 0 && /\b(?:PASS|OK|passed)\b/i.test(r.stdout)) ok(`mhgu parser selftest: ${rel}`);
        else bad(`mhgu parser selftest failed (${rel}, exit ${r.status}): ${(r.stderr || r.stdout).trim().slice(0, 160)}`);
      }
    }

    // 24. publish-artifacts.test.mjs (21 atomic transaction tests)
    {
      const r = await runNodeTestDualMode('tools/mhgu/publish-artifacts.test.mjs', { cwd: rootDir, scratchDir: scratch });
      if (r.status === 0 && r.passed > 0) ok(`atomic publication suite: tools/mhgu/publish-artifacts.test.mjs (${r.passed} passed)`);
      else bad(`publish-artifacts.test.mjs failed: ${r.stderr || r.stdout}`);
    }

    // 25..29. Standalone offline tool selftests
    for (const [label, script, args] of [
      ['verify-engine-symbols --selftest', 'tools/audit/verify-engine-symbols.mjs', ['--selftest']],
      ['mod-diff --selftest', 'tools/mhgu/mod-diff.mjs', ['--selftest']],
      ['mrl selftest', 'tools/mhgu/mrl.mjs', ['selftest']],
      ['quest-ext selftest', 'tools/mhgu/quest-ext.mjs', ['selftest', '--tmp', scratch]],
      ['annotate-reach-selftest', 'tools/gu-moves/annotate-reach-selftest.mjs', ['--scratch', scratch]],
    ]) {
      const r = await runScriptDualMode(script, args, { cwd: rootDir, resolvedFlat, scratchDir: scratch });
      if (r.status === 0 && /\b(?:PASS|OK|passed)\b/i.test(r.stdout)) ok(`offline tool selftest: ${label}`);
      else bad(`offline tool selftest failed (${label}, exit ${r.status}): ${(r.stderr || r.stdout).trim().slice(0, 160)}`);
    }

    // 30..34. All 5 editor/test/*.mjs safety & roundtrip suites
    for (const rel of ['editor/test/core-safety.mjs', 'editor/test/file-selection.mjs', 'editor/test/name-input.mjs', 'editor/test/serve.mjs']) {
      const r = await runNodeTestDualMode(rel, { cwd: rootDir, scratchDir: scratch });
      if (r.status === 0 && r.passed > 0) {
        ok(`editor safety test: ${rel} (passed=${r.passed}${r.skipped ? `, skipped=${r.skipped} under --permission` : ''})`);
      } else {
        bad(`editor safety test failed (${rel}): ${r.stderr || r.stdout}`);
      }
    }
    {
      const synSamples = await createSyntheticEditorSamplesDir(path.join(rootDir, 'editor'), scratch);
      const r = await runScriptDualMode('editor/test/roundtrip.mjs', [synSamples], { cwd: rootDir, resolvedFlat, scratchDir: scratch });
      const m = /PASS (\d+)\s+FAIL (\d+)\s+effective alternate checks (\d+)/.exec(r.stdout);
      if (r.status === 0 && m && Number(m[2]) === 0 && Number(m[3]) > 0) {
        ok(`editor roundtrip suite: editor/test/roundtrip.mjs (PASS ${m[1]}, FAIL 0, effective alternate checks ${m[3]})`);
      } else {
        bad(`editor/test/roundtrip.mjs failed: ${(r.stderr || r.stdout).trim().slice(0, 160)}`);
      }
    }

    // 35. Save migrator V7/V9 selftest
    {
      const r = await runScriptDualMode('tools/migrate-save-v7.mjs', ['--selftest'], { cwd: rootDir, resolvedFlat, scratchDir: scratch });
      if (r.status === 0 && /SELFTEST (?:synthetic|CLI) PASS/.test(r.stdout)) ok('V9 save migrator: tools/migrate-save-v7.mjs --selftest');
      else bad(`tools/migrate-save-v7.mjs --selftest failed (exit ${r.status}): ${(r.stderr || r.stdout).trim().slice(0, 160)}`);
    }

    // 36. Item Box V9 .pchtxt verification (210w full + 170w core)
    try {
      const s210 = verifyPchtxtStrictStatic(path.join(rootDir, 'patch/1.4.0.pchtxt'), 210);
      const s170 = verifyPchtxtStrictStatic(path.join(rootDir, 'patch/1.4.0-core-170w.pchtxt'), 170);
      if (resolvedFlat) {
        const r210 = await runScriptDualMode('tools/verify-v9-patch.mjs', ['--flat', resolvedFlat, '--no-sample'], {
          cwd: rootDir,
          resolvedFlat,
          scratchDir: scratch,
        });
        const r170 = await runScriptDualMode('tools/verify-v9-patch.mjs', ['--core-170', '--flat', resolvedFlat, '--no-sample'], {
          cwd: rootDir,
          resolvedFlat,
          scratchDir: scratch,
        });
        if (r210.status === 0 && r170.status === 0) {
          ok(`Item Box V9 ARM32 simulator & ips_layer.cpp verifier (${s210.recordCount}w full + ${s170.recordCount}w core)`);
        } else {
          bad(`tools/verify-v9-patch.mjs failed: ${(r210.stderr || r170.stderr || r210.stdout || r170.stdout).slice(0, 180)}`);
        }
      } else {
        ok(`Item Box V9 static ips_layer.cpp contract (${s210.recordCount}w full + ${s170.recordCount}w core verified; ARM32 execution sim skipped: private main.140.flat.bin absent)`);
      }
    } catch (e) {
      bad(`Item Box V9 patch check failed: ${String(e.message).slice(0, 180)}`);
    }

    // Anti-vacuous-green hard assertion: must execute >= 25 real positive gates!
    if (passed < 25) {
      bad(`vacuous gate guard triggered: only ${passed} gate(s) passed (expected >= 25)`);
    }
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }

  return {
    ok: failures === 0 && passed >= 25,
    passed,
    failures,
    skipped,
    flatPresent: Boolean(resolvedFlat),
    records,
  };
}

const isMain = import.meta.main === true
  || (process.argv[1] !== undefined && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href);

if (isMain) {
  const cli = parseCheckCliArgs(process.argv.slice(2));
  if (cli.exitCode !== null) {
    console.error(cli.error);
    process.exit(cli.exitCode);
  }
  const summary = await runAllAuditGates({ root: ROOT, quiet: cli.json });
  if (cli.json) {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    console.log(
      summary.ok
        ? `\nALL PASS (${summary.passed} gate(s) passed, ${summary.skipped} binary-dependent gate(s) skipped, 0 failed)`
        : `\n${summary.failures} check(s) failed (${summary.passed} passed, ${summary.skipped} skipped)`,
    );
  }
  process.exit(summary.ok ? 0 : 1);
}
