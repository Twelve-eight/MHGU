#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Wave-6 Binary KB & Reference Format Hygiene Gate for Public Clean-Room MHGU Repository.
//
// Mechanically scans:
//   1. tools/mhgu/build-*-kb.mjs (Wave-6 binary KB builders)
//   2. tools/mhgu/lib/**/*.mjs (shared clean-room libraries)
//   3. Wave-6 companion tools/selftests in tools/mhgu/
//   4. docs/reference/formats/*.md + docs/reference/GU-BINARY-KB-MASTER-GUIDE-20261206.md
//
// Enforces:
//   - Positive non-vacuous file counts (0 scanned files in any required group -> exit 2)
//   - Valid Node ESM syntax + main-module execution guard + zero side effects on import()
//   - Zero unguarded host drive-letter paths, zero C: / personal user-profile paths, zero key leaks,
//     zero Japanese Kana / Korean Hangul characters (CLI/env default fallbacks classified explicitly
//     as WARN [cli-default-fallback], or FAIL under --strict-zero-drive)
//   - Zero broken relative Markdown links & zero Wave-6 workspace host path leaks in docs/reference/
//   - MIT license declaration on root LICENSE and all new Wave-6 scripts
//   - Built-in --selftest with 9 synthetic must-fail negative controls + 1 positive control
//
// Exit codes:
//   0 = PASS (warnings, if any, printed explicitly with exact file:line for remediation tracking)
//   1 = Hygiene violation or --selftest assertion failure
//   2 = CLI usage error / unknown flag / vacuous 0-file scan
//  13 = Forbidden --skip-* / --no-verify / --bypass gate-evasion attempt

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(HERE, '../..');

const WAVE6_COMPANION_MJS = [
  'tools/mhgu/dtbase.mjs',
  'tools/mhgu/lmt.mjs',
  'tools/mhgu/mod.mjs',
  'tools/mhgu/rem.mjs',
  'tools/mhgu/rise-to-gu.mjs',
  'tools/mhgu/arc-lmt-moddiff.selftest.mjs',
  'tools/mhgu/rise-to-gu.selftest.mjs',
];

const WAVE6_TOUCHED_DOCS = new Set([
  'docs/reference/GU-BINARY-KB-MASTER-GUIDE-20261206.md',
  'docs/reference/formats/psl-pel-efl-rshell.md',
  'docs/reference/formats/dtbase.md',
  'docs/reference/formats/dttune.md',
  'docs/reference/formats/emc.md',
  'docs/reference/formats/lmt.md',
  'docs/reference/formats/mod.md',
  'docs/reference/formats/rem.md',
]);

// Pre-Wave-6 legacy format docs (still checked for broken links, C:/Users paths, keys, Kana/Hangul).
const PRE_WAVE6_FORMAT_DOCS = new Set([
  'docs/reference/formats/arc.md',
  'docs/reference/formats/ext.md',
  'docs/reference/formats/gmd.md',
  'docs/reference/formats/mca.md',
  'docs/reference/formats/mrl.md',
  'docs/reference/formats/sdl.md',
  'docs/reference/formats/tex.md',
]);

// Separate Markdown and JS drive-letter matchers:
//   - Markdown docs have no JS string escapes, so any `<Drive>:/` or `<Drive>:\` (including `\tmp`, `\bin`, `\romfs`) matches.
//   - JS/MJS code ignores genuine single-letter escape tails like `'x:\n'` or `'a:\t '` while still catching
//     raw/unescaped Windows paths such as `C:\tmp\save.bin`, `C:\bin\tool.exe`, `C:\users\bob`, `G:\romfs\enemy`.
const DOC_DRIVE_PATH_RE_G = /(?<![A-Za-z0-9_])([A-Za-z]):(?:\/|\\)/g;
const JS_DRIVE_PATH_RE_G = /(?<![A-Za-z0-9_])([A-Za-z]):(?:\/|\\\\|\\(?!(?:[nrtbfv0'"\\]|x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4})(?:['"`\s,;)\]}]|$)))/g;
const PERSONAL_PATH_RE = /(?:[\\/]Users[\\/][^\\/\s'"`]+|\/home\/(?!runner(?=[\\/\s'"`]|$)|ubuntu(?=[\\/\s'"`]|$)|node(?=[\\/\s'"`]|$))[^/\s'"`]+(?=[\\/\s'"`]|$)|Documents and Settings|AppData[\\/](?:Local|Roaming))/i;
const WORKSPACE_LEAK_RE = /omp[\s_-]*works/i;
const PRIVATE_REPO_LEAK_RE = /\b(?:MHRS|MHGU)-private\b/i;
const KEY_LEAK_RE = /\b(?:prod\.keys|title\.keys|header_key|key_area_key_application_[0-9a-f]+)\b/i;
const FORBIDDEN_LICENSE_RE = /\b(?:(?:L|A)?GPL(?:-[23]\.[01](?:-only|-or-later)?)?|GNU General Public License|All Rights Reserved)\b/i;
// Hiragana, Katakana (excluding U+FF65 halfwidth middle dot punctuation), Hangul syllables, Jamo & Compatibility Jamo.
const KANA_HANGUL_RE = /[\u3040-\u30ff\u31f0-\u31ff\uff66-\uff9f\uac00-\ud7af\u1100-\u11ff\u3130-\u318f]/;

export function resolveSafeTmpBase(anchorDir = DEFAULT_ROOT) {
  const cDrive = String.fromCharCode(67) + ':';
  if (process.platform === 'win32') {
    const winCandidates = [process.env.TEMP, process.env.TMP, process.env.TMPDIR, os.tmpdir()]
      .filter((v) => typeof v === 'string' && v.trim().length > 0 && /^[A-Za-z]:[\\/]/.test(v.trim()));
    const nonC = winCandidates.find((v) => v.trim().slice(0, 2).toUpperCase() !== cDrive);
    if (nonC) return nonC.trim();
    const anchorAbs = path.resolve(anchorDir);
    const anchorRoot = path.parse(anchorAbs).root;
    if (anchorRoot && anchorRoot.slice(0, 2).toUpperCase() !== cDrive) {
      const altTmp = path.join(anchorRoot, 'tmp');
      if (fs.existsSync(altTmp)) return altTmp;
      try {
        fs.mkdirSync(altTmp, { recursive: true });
        return altTmp;
      } catch {
        return path.join(anchorAbs, '.tmp-hygiene');
      }
    }
    return winCandidates[0] || os.tmpdir();
  }
  return process.env.TMPDIR || process.env.TEMP || process.env.TMP || os.tmpdir();
}

export function canSpawnChild() {
  return typeof process.permission?.has !== 'function' || process.permission.has('child');
}

function toPosix(relPath) {
  return relPath.split(path.sep).join('/');
}

function walkMjsFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...walkMjsFiles(full));
    else if (ent.isFile() && ent.name.endsWith('.mjs')) out.push(full);
  }
  return out.sort();
}

function hasMainModuleGuard(src) {
  return (
    /import\.meta\.main/.test(src) ||
    (/import\.meta\.url/.test(src) && /process\.argv\[1\]/.test(src))
  );
}

function classifyMitHeader(src) {
  const head = src.split(/\r?\n/).slice(0, 45).join('\n');
  if (FORBIDDEN_LICENSE_RE.test(head)) return 'forbidden';
  if (/SPDX-License-Identifier:\s*MIT\b/i.test(head)) return 'spdx';
  if (/\bMIT License\b/i.test(head) || /\bLicense:\s*MIT\b/i.test(head) || /\(MIT,\s*zero embedded game data\)/i.test(head) || /\bMIT-licensed\b/i.test(head)) {
    return 'informal-mit';
  }
  return null;
}

function verifyDefaultConstFallbackOnly(lines, constName, declLineIdx) {
  const esc = constName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const refRe = new RegExp(`\\b${esc}\\b`);
  const directFsRe = new RegExp(`\\bfs\\.[A-Za-z0-9_]+\\s*\\(\\s*${esc}\\b`);
  const fallbackUseRe = new RegExp(`(?:\\|\\||\\?\\?)\\s*${esc}\\b`);
  let refs = 0;
  for (let i = 0; i < lines.length; i++) {
    if (i === declLineIdx) continue;
    const line = lines[i];
    if (!refRe.test(line)) continue;
    if (/^\s*\/\//.test(line)) continue;
    refs++;
    if (directFsRe.test(line)) return false;
    if (!fallbackUseRe.test(line)) return false;
  }
  return refs > 0;
}

function isAllowedCliFallbackLine(lines, idx, relPosix, driveLetterCount = 1) {
  // Pure libraries and selftests must NEVER contain hardcoded drive-letter paths.
  if (relPosix.startsWith('tools/mhgu/lib/') || relPosix.endsWith('.selftest.mjs')) {
    return false;
  }
  // Never downgrade lines with multiple drive paths (blocks same-line env-fallback + unguarded-leak smuggling).
  if (driveLetterCount > 1) return false;

  const line = lines[idx];
  const trimmed = line.trim();
  if (trimmed.startsWith('//') || trimmed.startsWith('*')) return false;

  // Private workspace paths (e.g. "omp works") are NEVER downgraded to soft CLI fallback warnings.
  if (WORKSPACE_LEAK_RE.test(line)) return false;

  // Direct unguarded fs.*('<Drive>:/...') is always a hard failure.
  if (/\bfs\.[A-Za-z0-9_]+\s*\(\s*['"`][A-Za-z]:/.test(line)) return false;

  // Case 1: Top-level const DEFAULT_FOO = '<Drive>:/...' verified against all reference sites.
  const decl = /^\s*const\s+(DEFAULT_[A-Z0-9_]+)\s*=\s*(?:process\.env\.[A-Z0-9_]+\s*(?:\|\||\?\?)\s*)?['"`][A-Za-z]:/.exec(line);
  if (decl) {
    return verifyDefaultConstFallbackOnly(lines, decl[1], idx);
  }

  // Case 2: Explicit CLI/env fallback (drive literal itself must sit directly on RHS of || or ?? after env/opts/args).
  const stmtsWithDrive = line.split(';').filter((s) => {
    JS_DRIVE_PATH_RE_G.lastIndex = 0;
    return JS_DRIVE_PATH_RE_G.test(s);
  });
  JS_DRIVE_PATH_RE_G.lastIndex = 0;
  if (
    stmtsWithDrive.length === 1 &&
    /(?:process\.env\.[A-Za-z0-9_]+|opts\.[A-Za-z0-9_]+|args\.[A-Za-z0-9_]+|cli\.[A-Za-z0-9_]+|getOpt\s*\(|getArg\s*\(|parseArgs\s*\()[^;]*?(?:\|\||\?\?)\s*['"`][A-Za-z]:/.test(stmtsWithDrive[0])
  ) {
    return true;
  }

  // Case 3: Property initializer strictly inside an unclosed `const opts = { ... }` / `function parseArgs` block.
  if (/^\s*[A-Za-z0-9_]+\s*:\s*(?:process\.env\.[A-Za-z0-9_]+\s*(?:\|\||\?\?)\s*)?['"`][A-Za-z]:/.test(line)) {
    let braceBalance = 0;
    for (let k = idx - 1; k >= Math.max(0, idx - 12); k--) {
      const prev = lines[k];
      for (let c = prev.length - 1; c >= 0; c--) {
        if (prev[c] === '}') braceBalance++;
        else if (prev[c] === '{') braceBalance--;
      }
      if (braceBalance < 0) {
        return /\bconst\s+opts\s*=\s*\{/.test(prev) || /function\s+parseArgs\b/.test(prev);
      }
    }
  }
  return false;
}

async function probeSideEffectFreeImport(absPath) {
  let sideEffects = [];
  const origExit = process.exit;
  const origWriteFileSync = fs.writeFileSync;
  const origMkdirSync = fs.mkdirSync;
  const origLog = console.log;
  const origErr = console.error;
  const origStdoutWrite = process.stdout.write;
  const origStderrWrite = process.stderr.write;
  const prevArgv1 = process.argv[1];

  process.argv[1] = path.join(resolveSafeTmpBase(), '__hygiene_import_probe_runner__.mjs');
  process.exit = (code) => {
    sideEffects.push(`called process.exit(${code}) on import`);
    throw { __probeExit: code };
  };
  fs.writeFileSync = (...args) => {
    sideEffects.push(`called fs.writeFileSync(${String(args[0])}) on import`);
    throw new Error('blocked writeFileSync during hygiene import probe');
  };
  fs.mkdirSync = (...args) => {
    sideEffects.push(`called fs.mkdirSync(${String(args[0])}) on import`);
    throw new Error('blocked mkdirSync during hygiene import probe');
  };
  console.log = (...args) => {
    sideEffects.push(`printed stdout on import: ${args.map(String).join(' ').slice(0, 80)}`);
  };
  console.error = (...args) => {
    sideEffects.push(`printed stderr on import: ${args.map(String).join(' ').slice(0, 80)}`);
  };
  process.stdout.write = (chunk) => {
    sideEffects.push(`wrote stdout on import: ${String(chunk).slice(0, 80)}`);
    return true;
  };
  process.stderr.write = (chunk) => {
    sideEffects.push(`wrote stderr on import: ${String(chunk).slice(0, 80)}`);
    return true;
  };

  try {
    const u = pathToFileURL(absPath).href + `?hygieneProbe=${Date.now()}_${Math.random().toString(36).slice(2)}`;
    await import(u);
  } catch (err) {
    if (err && typeof err === 'object' && '__probeExit' in err) {
      return { ok: false, kind: 'IMPORT_SIDE_EFFECT', detail: sideEffects.join('; ') };
    }
    if (err instanceof SyntaxError) {
      return { ok: false, kind: 'SYNTAX_ERROR', detail: err.message };
    }
    return {
      ok: false,
      kind: sideEffects.length ? 'IMPORT_SIDE_EFFECT' : 'IMPORT_ERROR',
      detail: sideEffects.length ? sideEffects.join('; ') : (err?.message || String(err)),
    };
  } finally {
    process.argv[1] = prevArgv1;
    process.exit = origExit;
    fs.writeFileSync = origWriteFileSync;
    fs.mkdirSync = origMkdirSync;
    console.log = origLog;
    console.error = origErr;
    process.stdout.write = origStdoutWrite;
    process.stderr.write = origStderrWrite;
  }

  if (sideEffects.length > 0) {
    return { ok: false, kind: 'IMPORT_SIDE_EFFECT', detail: sideEffects.join('; ') };
  }
  return { ok: true };
}

function scanMarkdownDoc(absPath, rootDir, violations, warnings, strictZeroDrive = false) {
  const relPosix = toPosix(path.relative(rootDir, absPath));
  const raw = fs.readFileSync(absPath, 'utf8');
  const lines = raw.split(/\r?\n/);
  const isWave6Doc = WAVE6_TOUCHED_DOCS.has(relPosix) || !PRE_WAVE6_FORMAT_DOCS.has(relPosix);

  let fenceChar = null;
  let fenceLen = 0;
  let linkCount = 0;
  const linkRe = /!?\[[^\]]*\]\(([^)]+)\)/g;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lineNo = i + 1;
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fenceMatch) {
      const ch = fenceMatch[1][0];
      const len = fenceMatch[1].length;
      const rest = fenceMatch[2];
      if (fenceChar === null) {
        if (!rest.includes(ch)) {
          fenceChar = ch;
          fenceLen = len;
        }
      } else if (ch === fenceChar && len >= fenceLen && /^\s*$/.test(rest)) {
        fenceChar = null;
        fenceLen = 0;
      }
    }

    if (KANA_HANGUL_RE.test(line)) {
      if (isWave6Doc) {
        violations.push({
          code: 'FORBIDDEN_CHARSET_OR_KEY',
          file: relPosix,
          line: lineNo,
          message: 'contains forbidden Japanese Kana or Korean Hangul characters',
        });
      } else {
        warnings.push({
          code: 'LEGACY_DOC_KANA',
          file: relPosix,
          line: lineNo,
          message: 'pre-Wave-6 legacy format doc quotes Japanese Kana template literal',
        });
      }
    }
    if (KEY_LEAK_RE.test(line)) {
      violations.push({
        code: 'FORBIDDEN_CHARSET_OR_KEY',
        file: relPosix,
        line: lineNo,
        message: 'contains Switch key filename or key-area identifier',
      });
    }
    if (PERSONAL_PATH_RE.test(line)) {
      violations.push({
        code: 'PERSONAL_HOST_PATH',
        file: relPosix,
        line: lineNo,
        message: 'contains personal user-profile directory path',
      });
    }

    DOC_DRIVE_PATH_RE_G.lastIndex = 0;
    const docDriveLetters = [];
    let dm;
    while ((dm = DOC_DRIVE_PATH_RE_G.exec(line)) !== null) {
      docDriveLetters.push(dm[1].toUpperCase());
    }
    if (docDriveLetters.length > 0) {
      if (docDriveLetters.includes('C')) {
        violations.push({
          code: 'HOST_C_DRIVE_PATH',
          file: relPosix,
          line: lineNo,
          message: 'contains C: host drive path in public documentation',
        });
      } else if (isWave6Doc && WORKSPACE_LEAK_RE.test(line)) {
        violations.push({
          code: 'PERSONAL_HOST_PATH',
          file: relPosix,
          line: lineNo,
          message: 'Wave-6 reference doc leaks private workspace path',
        });
      } else {
        const item = {
          code: 'DOC_HOST_EXAMPLE',
          file: relPosix,
          line: lineNo,
          message: `doc CLI example contains ${docDriveLetters[0]}: drive literal`,
        };
        if (strictZeroDrive) violations.push(item);
        else warnings.push(item);
      }
    } else if (WORKSPACE_LEAK_RE.test(line)) {
      violations.push({
        code: 'PERSONAL_HOST_PATH',
        file: relPosix,
        line: lineNo,
        message: 'reference doc leaks private workspace path',
      });
    }
    if (PRIVATE_REPO_LEAK_RE.test(line)) {
      const item = {
        code: 'PRIVATE_REPO_PATH',
        file: relPosix,
        line: lineNo,
        message: 'reference doc references sibling private workspace repo (replace before public commit)',
      };
      if (strictZeroDrive) violations.push(item);
      else warnings.push(item);
    }

    if (fenceChar === null) {
      const stripped = line.replace(/(`+)[\s\S]*?\1/g, '');
      linkRe.lastIndex = 0;
      let m;
      while ((m = linkRe.exec(stripped)) !== null) {
        let target = m[1].trim();
        if (!target) continue;
        // Strip optional title: [label](path "title")
        const spaceIdx = target.search(/\s+["']/);
        if (spaceIdx > 0) target = target.slice(0, spaceIdx).trim();
        if (/^(?:https?:|mailto:|data:|#)/i.test(target)) continue;
        const cleanRel = target.split('#')[0].split('?')[0];
        if (!cleanRel) continue;
        linkCount++;
        const resolved = path.resolve(path.dirname(absPath), cleanRel);
        const rootPrefix = path.resolve(rootDir) + path.sep;
        if (resolved !== path.resolve(rootDir) && !resolved.startsWith(rootPrefix)) {
          violations.push({
            code: 'BROKEN_DOC_LINK',
            file: relPosix,
            line: lineNo,
            message: `relative link "${target}" escapes repository root`,
          });
        } else if (!fs.existsSync(resolved)) {
          violations.push({
            code: 'BROKEN_DOC_LINK',
            file: relPosix,
            line: lineNo,
            message: `broken relative Markdown link "${target}" (target does not exist)`,
          });
        }
      }
    }
  }
  return linkCount;
}

export async function runHygieneAudit({
  root = DEFAULT_ROOT,
  strictZeroDrive = false,
  probeImports = true,
} = {}) {
  const rootAbs = path.resolve(root);
  const mhguToolsDir = path.join(rootAbs, 'tools/mhgu');
  const libDir = path.join(mhguToolsDir, 'lib');
  const formatsDir = path.join(rootAbs, 'docs/reference/formats');
  const masterGuidePath = path.join(rootAbs, 'docs/reference/GU-BINARY-KB-MASTER-GUIDE-20261206.md');
  const rootLicensePath = path.join(rootAbs, 'LICENSE');

  const kbBuilders = fs.existsSync(mhguToolsDir)
    ? fs.readdirSync(mhguToolsDir)
      .filter(f => /^build-.*-kb\.mjs$/.test(f))
      .sort()
      .map(f => path.join(mhguToolsDir, f))
    : [];
  const libModules = walkMjsFiles(libDir);
  const companionMjs = WAVE6_COMPANION_MJS
    .map(rel => path.join(rootAbs, rel))
    .filter(p => fs.existsSync(p));
  const formatDocs = fs.existsSync(formatsDir)
    ? fs.readdirSync(formatsDir)
      .filter(f => f.endsWith('.md'))
      .sort()
      .map(f => path.join(formatsDir, f))
    : [];
  const hasMasterGuide = fs.existsSync(masterGuidePath);

  if (kbBuilders.length === 0 || libModules.length === 0 || companionMjs.length === 0 || formatDocs.length === 0 || !hasMasterGuide) {
    return {
      ok: false,
      exitCode: 2,
      counts: {
        kbBuilders: kbBuilders.length,
        libModules: libModules.length,
        companionMjs: companionMjs.length,
        formatDocs: formatDocs.length,
        masterGuide: hasMasterGuide ? 1 : 0,
        checkedTotal: 0,
        docLinksChecked: 0,
      },
      violations: [
        {
          code: 'VACUOUS_SCAN_ABORT',
          file: toPosix(rootAbs),
          line: 1,
          message: `required Wave-6 asset group empty (builders=${kbBuilders.length}, lib=${libModules.length}, companion=${companionMjs.length}, formatDocs=${formatDocs.length}, masterGuide=${hasMasterGuide})`,
        },
      ],
      warnings: [],
    };
  }

  const violations = [];
  const warnings = [];

  // Root LICENSE check
  if (!fs.existsSync(rootLicensePath) || !/\bMIT License\b/i.test(fs.readFileSync(rootLicensePath, 'utf8'))) {
    violations.push({
      code: 'MISSING_LICENSE_HEADER',
      file: 'LICENSE',
      line: 1,
      message: 'repository root LICENSE missing or does not declare MIT License',
    });
  }

  const allMjs = [...kbBuilders, ...libModules, ...companionMjs];
  const newMitRequiredSet = new Set([
    ...kbBuilders,
    ...libModules,
    ...companionMjs.filter(p => path.basename(p).startsWith('rise-to-gu')),
  ]);

  const spawnOk = canSpawnChild();

  for (const absPath of allMjs) {
    const relPosix = toPosix(path.relative(rootAbs, absPath));
    const isLib = relPosix.startsWith('tools/mhgu/lib/');
    const isSelftest = relPosix.endsWith('.selftest.mjs');
    const src = fs.readFileSync(absPath, 'utf8');
    const lines = src.split(/\r?\n/);

    // Gate 1A: node --check syntax check when child_process is permitted
    if (spawnOk) {
      try {
        execFileSync(process.execPath, ['--check', absPath], { stdio: 'pipe', encoding: 'utf8' });
      } catch (err) {
        violations.push({
          code: 'SYNTAX_ERROR',
          file: relPosix,
          line: 1,
          message: `node --check failed: ${String(err.stderr || err.message).trim().slice(0, 200)}`,
        });
        continue;
      }
    }

    // Gate 1B: Main-module guard & live side-effect-free import probe for non-selftest modules
    if (!isSelftest) {
      if (!isLib && !hasMainModuleGuard(src)) {
        violations.push({
          code: 'MISSING_MAIN_GUARD',
          file: relPosix,
          line: 1,
          message: 'CLI script lacks main-module execution guard (import.meta.url / import.meta.main)',
        });
      }
      if (probeImports) {
        const probe = await probeSideEffectFreeImport(absPath);
        if (!probe.ok) {
          violations.push({
            code: probe.kind,
            file: relPosix,
            line: 1,
            message: `import() probe failed: ${probe.detail}`,
          });
          if (probe.kind === 'SYNTAX_ERROR') continue;
        }
      }
    }

    // Gate 4: MIT header & GPL/ARR negative declaration on all scanned scripts
    if (newMitRequiredSet.has(absPath)) {
      const mitKind = classifyMitHeader(src);
      if (mitKind === 'forbidden') {
        violations.push({
          code: 'FORBIDDEN_LICENSE',
          file: relPosix,
          line: 1,
          message: 'header declares forbidden GPL/LGPL/AGPL or All Rights Reserved license',
        });
      } else if (!mitKind) {
        violations.push({
          code: 'MISSING_LICENSE_HEADER',
          file: relPosix,
          line: 1,
          message: 'new Wave-6 script lacks MIT license header (SPDX-License-Identifier: MIT / MIT License)',
        });
      } else if (mitKind === 'informal-mit') {
        warnings.push({
          code: 'NON_SPDX_MIT_HEADER',
          file: relPosix,
          line: 5,
          message: 'declares MIT license prose in header comment; recommend canonical SPDX-License-Identifier: MIT tag',
        });
      }
    }

    // Gate 2: Line-by-line drive-letter, personal path, key leak, license, Kana/Hangul, and workspace leak audit
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const lineNo = i + 1;

      if (FORBIDDEN_LICENSE_RE.test(line)) {
        violations.push({
          code: 'FORBIDDEN_LICENSE',
          file: relPosix,
          line: lineNo,
          message: 'contains forbidden GPL/LGPL/AGPL or All Rights Reserved license marker',
        });
      }
      if (KANA_HANGUL_RE.test(line)) {
        violations.push({
          code: 'FORBIDDEN_CHARSET_OR_KEY',
          file: relPosix,
          line: lineNo,
          message: 'contains forbidden Japanese Kana or Korean Hangul characters',
        });
      }
      if (KEY_LEAK_RE.test(line)) {
        violations.push({
          code: 'FORBIDDEN_CHARSET_OR_KEY',
          file: relPosix,
          line: lineNo,
          message: 'contains Switch key filename or key-area identifier',
        });
      }
      if (PERSONAL_PATH_RE.test(line)) {
        violations.push({
          code: 'PERSONAL_HOST_PATH',
          file: relPosix,
          line: lineNo,
          message: 'contains personal user-profile directory path',
        });
      }

      JS_DRIVE_PATH_RE_G.lastIndex = 0;
      const driveLetters = [];
      let dm;
      while ((dm = JS_DRIVE_PATH_RE_G.exec(line)) !== null) {
        driveLetters.push(dm[1].toUpperCase());
      }
      if (driveLetters.length > 0) {
        if (driveLetters.includes('C')) {
          violations.push({
            code: 'HOST_C_DRIVE_PATH',
            file: relPosix,
            line: lineNo,
            message: 'contains C: host drive path',
          });
        } else if (WORKSPACE_LEAK_RE.test(line)) {
          violations.push({
            code: 'UNGUARDED_DRIVE_PATH',
            file: relPosix,
            line: lineNo,
            message: `unguarded ${driveLetters[0]}: workspace path literal`,
          });
        } else if (isAllowedCliFallbackLine(lines, i, relPosix, driveLetters.length)) {
          const item = {
            code: 'CLI_DEFAULT_FALLBACK',
            file: relPosix,
            line: lineNo,
            message: `CLI/env-overridable ${driveLetters[0]}: default fallback literal (recommend null/env-only before public commit)`,
          };
          if (strictZeroDrive) violations.push(item);
          else warnings.push(item);
        } else {
          violations.push({
            code: 'UNGUARDED_DRIVE_PATH',
            file: relPosix,
            line: lineNo,
            message: `unguarded hardcoded ${driveLetters[0]}: drive path literal`,
          });
        }
      } else if (WORKSPACE_LEAK_RE.test(line)) {
        violations.push({
          code: 'PERSONAL_HOST_PATH',
          file: relPosix,
          line: lineNo,
          message: 'contains private workspace path marker without drive prefix',
        });
      }
      if (PRIVATE_REPO_LEAK_RE.test(line)) {
        const item = {
          code: 'PRIVATE_REPO_PATH',
          file: relPosix,
          line: lineNo,
          message: 'references sibling private workspace repo (recommend env/CLI-only before public commit)',
        };
        if (strictZeroDrive) violations.push(item);
        else warnings.push(item);
      }
    }
  }

  // Gate 3: Reference docs link & path hygiene
  const allDocs = [masterGuidePath, ...formatDocs];
  let docLinksChecked = 0;
  for (const docPath of allDocs) {
    docLinksChecked += scanMarkdownDoc(docPath, rootAbs, violations, warnings, strictZeroDrive);
  }

  const checkedTotal = allMjs.length + allDocs.length + 1; // +1 for root LICENSE
  return {
    ok: violations.length === 0,
    exitCode: violations.length === 0 ? 0 : 1,
    counts: {
      kbBuilders: kbBuilders.length,
      libModules: libModules.length,
      companionMjs: companionMjs.length,
      formatDocs: formatDocs.length,
      masterGuide: 1,
      rootLicense: 1,
      checkedTotal,
      docLinksChecked,
    },
    violations,
    warnings,
  };
}

function writeValidFixtureTree(dir) {
  fs.mkdirSync(path.join(dir, 'tools/mhgu/lib'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'docs/reference/formats'), { recursive: true });

  fs.writeFileSync(path.join(dir, 'LICENSE'), 'MIT License\n\nPermission is hereby granted, free of charge...\n');
  fs.writeFileSync(
    path.join(dir, 'tools/mhgu/lib/xfs.mjs'),
    [
      '// SPDX-License-Identifier: MIT',
      'export function decodeSample(x) {',
      '  return x + 1;',
      '}',
      '',
    ].join('\n'),
  );
  fs.writeFileSync(
    path.join(dir, 'tools/mhgu/build-sample-kb.mjs'),
    [
      '#!/usr/bin/env node',
      '// SPDX-License-Identifier: MIT',
      "import { pathToFileURL } from 'node:url';",
      "import { decodeSample } from './lib/xfs.mjs';",
      'export function buildSample() {',
      '  return decodeSample(41);',
      '}',
      'const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;',
      'if (isMain) {',
      '  console.log(buildSample());',
      '}',
      '',
    ].join('\n'),
  );
  fs.writeFileSync(
    path.join(dir, 'tools/mhgu/dtbase.mjs'),
    [
      '// SPDX-License-Identifier: MIT',
      "import { pathToFileURL } from 'node:url';",
      'export const DTBASE_OK = true;',
      'if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) console.log(DTBASE_OK);',
      '',
    ].join('\n'),
  );
  fs.writeFileSync(
    path.join(dir, 'docs/reference/formats/psl-pel-efl-rshell.md'),
    '# Clean-Room Format Spec\n\nSee [xfs helper](../../../tools/mhgu/lib/xfs.mjs).\n',
  );
  fs.writeFileSync(
    path.join(dir, 'docs/reference/GU-BINARY-KB-MASTER-GUIDE-20261206.md'),
    '# Master Guide\n\nFormat reference: [PSL/PEL/EFL/rShell](formats/psl-pel-efl-rshell.md#clean-room-format-spec).\n',
  );
}

export async function runSelfTest() {
  const scratch = fs.mkdtempSync(path.join(resolveSafeTmpBase(), 'w17i-wave6-hygiene-selftest-'));
  const driveG = String.fromCharCode(71) + ':';
  const driveC = String.fromCharCode(67) + ':';
  const driveD = String.fromCharCode(68) + ':';
  const results = [];

  async function mustCheck(name, fn) {
    await fn();
    results.push(name);
    console.log(`PASS [selftest ${results.length}] ${name}`);
  }

  try {
    // Positive control
    await mustCheck('Positive control: clean synthetic Wave-6 tree exits 0 with 0 warnings', async () => {
      const d = path.join(scratch, 'pos');
      writeValidFixtureTree(d);
      const res = await runHygieneAudit({ root: d });
      assert.equal(res.ok, true, JSON.stringify(res.violations));
      assert.equal(res.exitCode, 0);
      assert.equal(res.warnings.length, 0);
      assert.ok(res.counts.checkedTotal >= 5);
      assert.equal(res.counts.docLinksChecked, 2);
    });

    // Negative 1: Vacuous / empty root -> exit 2
    await mustCheck('Negative [1]: vacuous empty tree rejected with exitCode 2 (VACUOUS_SCAN_ABORT)', async () => {
      const d = path.join(scratch, 'neg-empty');
      fs.mkdirSync(d, { recursive: true });
      const res = await runHygieneAudit({ root: d });
      assert.equal(res.ok, false);
      assert.equal(res.exitCode, 2);
      assert.ok(res.violations.some(v => v.code === 'VACUOUS_SCAN_ABORT'));
    });

    // Negative 2: Syntax error in KB builder -> exit 1
    await mustCheck('Negative [2]: invalid JS syntax in build-*-kb.mjs triggers SYNTAX_ERROR (exit 1)', async () => {
      const d = path.join(scratch, 'neg-syntax');
      writeValidFixtureTree(d);
      fs.writeFileSync(
        path.join(d, 'tools/mhgu/build-broken-kb.mjs'),
        '// SPDX-License-Identifier: MIT\nexport function broken( {\n',
      );
      const res = await runHygieneAudit({ root: d });
      assert.equal(res.ok, false);
      assert.equal(res.exitCode, 1);
      assert.ok(res.violations.some(v => v.code === 'SYNTAX_ERROR' && v.file.endsWith('build-broken-kb.mjs')));
    });

    // Negative 3: Missing main-module guard & top-level side effect on import -> exit 1
    await mustCheck('Negative [3]: missing main-module guard / import side effect triggers exit 1', async () => {
      const d = path.join(scratch, 'neg-guard');
      writeValidFixtureTree(d);
      fs.writeFileSync(
        path.join(d, 'tools/mhgu/build-unguarded-kb.mjs'),
        [
          '// SPDX-License-Identifier: MIT',
          'export const x = 1;',
          "console.log('auto-ran without main guard!');",
          '',
        ].join('\n'),
      );
      const res = await runHygieneAudit({ root: d });
      assert.equal(res.ok, false);
      assert.equal(res.exitCode, 1);
      assert.ok(res.violations.some(v => v.code === 'MISSING_MAIN_GUARD'));
      assert.ok(res.violations.some(v => v.code === 'IMPORT_SIDE_EFFECT'));
    });

    // Negative 4: Unguarded hardcoded drive-letter path -> exit 1
    await mustCheck('Negative [4]: unguarded hardcoded drive-letter path triggers UNGUARDED_DRIVE_PATH (exit 1)', async () => {
      const d = path.join(scratch, 'neg-drive');
      writeValidFixtureTree(d);
      fs.writeFileSync(
        path.join(d, 'tools/mhgu/build-sample-kb.mjs'),
        [
          '// SPDX-License-Identifier: MIT',
          "import fs from 'node:fs';",
          "import { pathToFileURL } from 'node:url';",
          `const HARD = '${driveG}/mhgu-romfs/raw.bin';`,
          'export function badRead() { return fs.readFileSync(HARD); }',
          'if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) badRead();',
          '',
        ].join('\n'),
      );
      const res = await runHygieneAudit({ root: d });
      assert.equal(res.ok, false);
      assert.equal(res.exitCode, 1);
      assert.ok(res.violations.some(v => v.code === 'UNGUARDED_DRIVE_PATH'));
    });

    // Negative 5: Personal host / C: drive path -> exit 1 (even inside CLI fallback!)
    await mustCheck('Negative [5]: C: or Users/<name> personal path triggers HOST_C_DRIVE_PATH / PERSONAL_HOST_PATH (exit 1)', async () => {
      const d = path.join(scratch, 'neg-c-users');
      writeValidFixtureTree(d);
      fs.writeFileSync(
        path.join(d, 'tools/mhgu/build-sample-kb.mjs'),
        [
          '// SPDX-License-Identifier: MIT',
          "import { pathToFileURL } from 'node:url';",
          `export const p = process.env.ROMFS || '${driveC}/Users/alice/mhgu';`,
          'if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) console.log(p);',
          '',
        ].join('\n'),
      );
      const res = await runHygieneAudit({ root: d });
      assert.equal(res.ok, false);
      assert.equal(res.exitCode, 1);
      assert.ok(res.violations.some(v => v.code === 'HOST_C_DRIVE_PATH' || v.code === 'PERSONAL_HOST_PATH'));
    });

    // Negative 6: Broken relative Markdown link in docs/reference/ -> exit 1
    await mustCheck('Negative [6]: broken relative Markdown link in docs/reference/ triggers BROKEN_DOC_LINK (exit 1)', async () => {
      const d = path.join(scratch, 'neg-link');
      writeValidFixtureTree(d);
      fs.writeFileSync(
        path.join(d, 'docs/reference/GU-BINARY-KB-MASTER-GUIDE-20261206.md'),
        '# Master Guide\n\nBroken ref: [missing](formats/does-not-exist.md).\n',
      );
      const res = await runHygieneAudit({ root: d });
      assert.equal(res.ok, false);
      assert.equal(res.exitCode, 1);
      assert.ok(res.violations.some(v => v.code === 'BROKEN_DOC_LINK'));
    });

    // Negative 7: Missing MIT license header on new Wave-6 script -> exit 1
    await mustCheck('Negative [7]: missing MIT license header on new builder triggers MISSING_LICENSE_HEADER (exit 1)', async () => {
      const d = path.join(scratch, 'neg-license');
      writeValidFixtureTree(d);
      fs.writeFileSync(
        path.join(d, 'tools/mhgu/build-unlicensed-kb.mjs'),
        [
          '// Proprietary header without license tag',
          "import { pathToFileURL } from 'node:url';",
          'export const v = 1;',
          'if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) console.log(v);',
          '',
        ].join('\n'),
      );
      const res = await runHygieneAudit({ root: d });
      assert.equal(res.ok, false);
      assert.equal(res.exitCode, 1);
      assert.ok(res.violations.some(v => v.code === 'MISSING_LICENSE_HEADER' && v.file.endsWith('build-unlicensed-kb.mjs')));
    });

    // Negative 8: Forbidden Kana/Hangul or Switch key filename leak -> exit 1
    await mustCheck('Negative [8]: Kana/Hangul character or prod.keys reference triggers FORBIDDEN_CHARSET_OR_KEY (exit 1)', async () => {
      const d = path.join(scratch, 'neg-kana-key');
      writeValidFixtureTree(d);
      const kanaChar = String.fromCharCode(0x3042);
      fs.writeFileSync(
        path.join(d, 'docs/reference/formats/psl-pel-efl-rshell.md'),
        `# Spec\n\nLeak: prod.keys and ${kanaChar}\n`,
      );
      const res = await runHygieneAudit({ root: d });
      assert.equal(res.ok, false);
      assert.equal(res.exitCode, 1);
      assert.equal(res.violations.filter(v => v.code === 'FORBIDDEN_CHARSET_OR_KEY').length, 2);
    });

    // Negative 9: CLI default fallback warned by default & blocked under --strict-zero-drive, plus CLI flag exit codes 2 & 13
    await mustCheck('Negative [9]: CLI default fallback WARN -> FAIL under --strict-zero-drive & CLI exit 2 / 13', async () => {
      const d = path.join(scratch, 'neg-strict-drive');
      writeValidFixtureTree(d);
      fs.writeFileSync(
        path.join(d, 'tools/mhgu/build-sample-kb.mjs'),
        [
          '// SPDX-License-Identifier: MIT',
          "import { pathToFileURL } from 'node:url';",
          `const DEFAULT_ARC_DIR = '${driveG}/mhgu-romfs/nativeNX/arc';`,
          'export function parseArgs(opts = {}) { return opts.arcDir || DEFAULT_ARC_DIR; }',
          'if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) console.log(parseArgs());',
          '',
        ].join('\n'),
      );
      const lenient = await runHygieneAudit({ root: d, strictZeroDrive: false });
      assert.equal(lenient.ok, true);
      assert.equal(lenient.warnings.length, 1);
      assert.equal(lenient.warnings[0].code, 'CLI_DEFAULT_FALLBACK');

      const strict = await runHygieneAudit({ root: d, strictZeroDrive: true });
      assert.equal(strict.ok, false);
      assert.equal(strict.exitCode, 1);
      assert.ok(strict.violations.some(v => v.code === 'CLI_DEFAULT_FALLBACK'));

      assert.equal(parseCliArgs(['--bogus-unknown']).exitCode, 2);
      assert.equal(parseCliArgs(['--help']).exitCode, 2);
      assert.equal(parseCliArgs(['--skip-hygiene']).exitCode, 13);
      assert.equal(parseCliArgs(['--no-verify']).exitCode, 13);
    });

    // Negative 10: same-line G: + C: bypass caught & sibling private repo path blocked under --strict-zero-drive
    await mustCheck('Negative [10]: same-line G:+C: triggers HOST_C_DRIVE_PATH and private repo ref blocked under --strict-zero-drive', async () => {
      const d = path.join(scratch, 'neg-sameline-c');
      writeValidFixtureTree(d);
      fs.writeFileSync(
        path.join(d, 'tools/mhgu/build-sample-kb.mjs'),
        [
          '// SPDX-License-Identifier: MIT',
          "import { pathToFileURL } from 'node:url';",
          `const DEFAULT_DIR = process.env.ARC_DIR || '${driveG}/ok' || '${driveC}/forbidden';`,
          `const PRIV_OUT = '../' + 'MHRS' + '-private/kb';`,
          'export function parseArgs(o = {}) { return o.dir || DEFAULT_DIR || PRIV_OUT; }',
          'if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) console.log(parseArgs());',
          '',
        ].join('\n'),
      );
      const res = await runHygieneAudit({ root: d, strictZeroDrive: false });
      assert.equal(res.ok, false);
      assert.ok(res.violations.some(v => v.code === 'HOST_C_DRIVE_PATH'));

      fs.writeFileSync(
        path.join(d, 'tools/mhgu/build-sample-kb.mjs'),
        [
          '// SPDX-License-Identifier: MIT',
          "import { pathToFileURL } from 'node:url';",
          "const PRIV_REF = '../MHRS-private/kb';",
          'export function getOut(o = {}) { return o.out || PRIV_REF; }',
          'if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) console.log(getOut());',
          '',
        ].join('\n'),
      );
      const strictPriv = await runHygieneAudit({ root: d, strictZeroDrive: true });
      assert.equal(strictPriv.ok, false);
      assert.ok(strictPriv.violations.some(v => v.code === 'PRIVATE_REPO_PATH'));
    });

    // Negative 11: Single-backslash \tmp/\bin/\romfs caught in Markdown & JS String.raw, with zero strict double-counting
    await mustCheck('Negative [11]: backslash \\tmp/\\bin/\\romfs caught in MD & JS String.raw with zero double-counting', async () => {
      const d = path.join(scratch, 'neg-backslash-paths');
      writeValidFixtureTree(d);
      fs.writeFileSync(
        path.join(d, 'docs/reference/GU-BINARY-KB-MASTER-GUIDE-20261206.md'),
        [
          '# Master Guide',
          '',
          `Path 1: ${driveC}\\tmp\\save.bin`,
          `Path 2: ${driveC}\\bin\\tool.exe`,
          `Path 3: ${driveG}\\romfs\\enemy`,
          '',
        ].join('\n'),
      );
      fs.writeFileSync(
        path.join(d, 'tools/mhgu/build-sample-kb.mjs'),
        [
          '// SPDX-License-Identifier: MIT',
          "import { pathToFileURL } from 'node:url';",
          `export const rawA = String.raw\`${driveC}\\tmp\\save.bin\`;`,
          `export const rawB = String.raw\`${driveG}\\romfs\\enemy\`;`,
          "export const okEsc = 'x:\\n';",
          'if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) console.log(rawA, rawB, okEsc);',
          '',
        ].join('\n'),
      );
      const strict = await runHygieneAudit({ root: d, strictZeroDrive: true });
      assert.equal(strict.ok, false);
      assert.equal(strict.warnings.length, 0, `expected 0 duplicate warnings under strictZeroDrive, got ${JSON.stringify(strict.warnings)}`);
      assert.equal(strict.violations.filter(v => v.file.endsWith('.md') && v.code === 'HOST_C_DRIVE_PATH').length, 2);
      assert.equal(strict.violations.filter(v => v.file.endsWith('.md') && v.code === 'DOC_HOST_EXAMPLE').length, 1);
      assert.equal(strict.violations.filter(v => v.file.endsWith('.mjs') && v.code === 'HOST_C_DRIVE_PATH').length, 1);
      assert.equal(strict.violations.filter(v => v.file.endsWith('.mjs') && v.code === 'UNGUARDED_DRIVE_PATH').length, 1);
    });

    // Negative 12: Unguarded workspace/outDir path & same-line multi-drive leak cannot downgrade to CLI_DEFAULT_FALLBACK
    await mustCheck('Negative [12]: unguarded outDir workspace path and same-line multi-drive leak trigger hard UNGUARDED_DRIVE_PATH', async () => {
      const d = path.join(scratch, 'neg-fallback-bypass');
      writeValidFixtureTree(d);
      const ws = 'omp' + ' works';
      fs.writeFileSync(
        path.join(d, 'tools/mhgu/build-sample-kb.mjs'),
        [
          '// SPDX-License-Identifier: MIT',
          "import { pathToFileURL } from 'node:url';",
          `export const outDir = '${driveG}/${ws}/secret';`,
          `export const pair = (process.env.A || '${driveG}/ok') + ';' + '${driveD}/evil/leak';`,
          'if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) console.log(outDir, pair);',
          '',
        ].join('\n'),
      );
      const lenient = await runHygieneAudit({ root: d, strictZeroDrive: false });
      assert.equal(lenient.ok, false);
      assert.equal(lenient.violations.filter(v => v.code === 'UNGUARDED_DRIVE_PATH').length, 2);
      assert.equal(lenient.warnings.filter(w => w.code === 'CLI_DEFAULT_FALLBACK').length, 0);
    });

    // Positive control [2]: double-backtick inline code & ~~~ fenced code blocks produce zero BROKEN_DOC_LINK false positives
    await mustCheck('Positive [2]: double-backtick inline code & ~~~ fenced blocks cause 0 BROKEN_DOC_LINK false positives', async () => {
      const d = path.join(scratch, 'pos-md-fences');
      writeValidFixtureTree(d);
      fs.writeFileSync(
        path.join(d, 'docs/reference/GU-BINARY-KB-MASTER-GUIDE-20261206.md'),
        [
          '# Master Guide',
          '',
          'Inline example: ``[label](missing-inline.md)`` and valid [Spec](formats/psl-pel-efl-rshell.md).',
          '',
          '~~~md',
          'Fenced example: [label](missing-tilde.md)',
          '~~~',
          '',
        ].join('\n'),
      );
      const res = await runHygieneAudit({ root: d, strictZeroDrive: true });
      assert.equal(res.ok, true, JSON.stringify(res.violations));
      assert.equal(res.warnings.length, 0);
      assert.equal(res.counts.docLinksChecked, 2);
    });

    // Negative 13: Adversarial Goldfish C regressions (driveless workspace leak, /home/runner-admin, Hangul Compat Jamo, GPL/ARR, inline ~~~ & 4-space fence, G:/C:/ adjacency)
    await mustCheck('Negative [13]: catches driveless workspace, /home/runner-admin, Hangul Jamo U+3131, GPL/ARR, G:/C:/ adjacency, and 4-space fence blinding', async () => {
      const d = path.join(scratch, 'neg-goldfish-c');
      writeValidFixtureTree(d);
      const ws = 'omp' + ' works';
      fs.writeFileSync(
        path.join(d, 'tools/mhgu/build-sample-kb.mjs'),
        [
          '// SPDX-License-Identifier: MIT AND GPL-3.0-or-later',
          "import { fileURLToPath } from 'node:url';",
          `export const p1 = '/mnt/g/${ws}/MHGU/secret';`,
          `export const p2 = '/home/runner-admin/secrets/key';`,
          `export const p3 = '${driveG}/${driveC}/Windows/secret';`,
          `export const jamo = '${String.fromCharCode(0x3131)}';`,
          `export const u = fileURLToPath(import.meta.url);`,
          '',
        ].join('\n'),
      );
      fs.writeFileSync(
        path.join(d, 'docs/reference/GU-BINARY-KB-MASTER-GUIDE-20261206.md'),
        [
          '# Master Guide',
          '',
          `    \`\`\`indented-code-block-must-not-open-fence`,
          `~~~inline~~~`,
          `Driveless: /mnt/${ws}`,
          `Broken link after 4-space indent: [Bad](missing-after-indent.md)`,
          '',
        ].join('\n'),
      );
      const res = await runHygieneAudit({ root: d, strictZeroDrive: false });
      assert.equal(res.ok, false);
      assert.ok(res.violations.some(v => v.code === 'FORBIDDEN_LICENSE'), 'must flag GPL-3.0');
      assert.ok(res.violations.some(v => v.code === 'MISSING_MAIN_GUARD'), 'fileURLToPath alone must not satisfy main guard');
      assert.ok(res.violations.some(v => v.code === 'PERSONAL_HOST_PATH' && v.file.endsWith('.mjs')), 'must flag driveless workspace & /home/runner-admin');
      assert.ok(res.violations.some(v => v.code === 'HOST_C_DRIVE_PATH'), 'must flag G:/C:/ adjacent C:');
      assert.ok(res.violations.some(v => v.code === 'FORBIDDEN_CHARSET_OR_KEY'), 'must flag Hangul Compat Jamo U+3131');
      assert.ok(res.violations.some(v => v.code === 'PERSONAL_HOST_PATH' && v.file.endsWith('.md')), 'must flag driveless workspace in doc');
      assert.ok(res.violations.some(v => v.code === 'BROKEN_DOC_LINK'), '4-space fence & ~~~inline~~~ must not blind link scanner');
    });

    // Negative 14: isAllowedCliFallbackLine Case 1/2/3 tightening (bare =, unrelated opts||, closed const opts={})
    await mustCheck('Negative [14]: isAllowedCliFallbackLine rejects bare =, unrelated opts.a||opts.b, and post-close const opts={}', async () => {
      const d = path.join(scratch, 'neg-fallback-tight');
      writeValidFixtureTree(d);
      fs.writeFileSync(
        path.join(d, 'tools/mhgu/build-sample-kb.mjs'),
        [
          '// SPDX-License-Identifier: MIT',
          "import { pathToFileURL } from 'node:url';",
          `const DEFAULT_A = '${driveG}/bad1';`,
          'export const leakedA = DEFAULT_A;',
          `export const leakedB = (opts => ((opts.a || opts.b), '${driveG}/bad2'))({ a: 1 });`,
          'const opts = {};',
          `export const leakedC = '${driveG}/bad3';`,
          'if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) console.log(leakedA, leakedB, leakedC, opts);',
          '',
        ].join('\n'),
      );
      const lenient = await runHygieneAudit({ root: d, strictZeroDrive: false });
      assert.equal(lenient.ok, false);
      assert.equal(lenient.violations.filter(v => v.code === 'UNGUARDED_DRIVE_PATH').length, 3);
      assert.equal(lenient.warnings.filter(w => w.code === 'CLI_DEFAULT_FALLBACK').length, 0);
    });
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }

  console.log(`SELFTEST OK (${results.length}/${results.length} hygiene controls passed)`);
  return { ok: true, count: results.length };
}

export function parseCliArgs(argv) {
  const opts = {
    root: DEFAULT_ROOT,
    selftest: false,
    strictZeroDrive: false,
    json: false,
    exitCode: null,
    error: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') {
      opts.exitCode = 2;
      opts.error = 'usage: node tools/audit/check-wave6-kb-hygiene.mjs [--selftest] [--root <dir>] [--strict-zero-drive] [--json]';
      return opts;
    }
    if (/^--(?:skip|no-verify|bypass|ignore)(?:$|-|=)/i.test(a)) {
      opts.exitCode = 13;
      opts.error = `gate bypass flag forbidden (${a}); all hygiene checks are mandatory`;
      return opts;
    }
    if (a === '--selftest') {
      opts.selftest = true;
    } else if (a === '--strict-zero-drive') {
      opts.strictZeroDrive = true;
    } else if (a === '--json') {
      opts.json = true;
    } else if (a === '--root') {
      if (i + 1 >= argv.length || argv[i + 1].startsWith('-')) {
        opts.exitCode = 2;
        opts.error = 'missing directory argument for --root';
        return opts;
      }
      opts.root = path.resolve(argv[++i]);
    } else {
      opts.exitCode = 2;
      opts.error = `unknown argument: ${a}`;
      return opts;
    }
  }
  return opts;
}

const isMain = import.meta.main === true
  || (process.argv[1] !== undefined && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href);

if (isMain) {
  const cli = parseCliArgs(process.argv.slice(2));
  if (cli.exitCode !== null) {
    console.error(cli.error);
    process.exit(cli.exitCode);
  }
  if (cli.selftest) {
    await runSelfTest();
    process.exit(0);
  }
  const report = await runHygieneAudit({
    root: cli.root,
    strictZeroDrive: cli.strictZeroDrive,
  });
  if (cli.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    const c = report.counts;
    console.log(
      `Wave-6 KB Hygiene Audit: checked ${c.checkedTotal} files ` +
      `(builders=${c.kbBuilders}, lib=${c.libModules}, companion=${c.companionMjs}, ` +
      `docs=${c.formatDocs + c.masterGuide}, links=${c.docLinksChecked})`,
    );
    for (const w of report.warnings) {
      console.log(`WARN [${w.code}] ${w.file}:${w.line} - ${w.message}`);
    }
    for (const v of report.violations) {
      console.log(`FAIL [${v.code}] ${v.file}:${v.line} - ${v.message}`);
    }
    console.log(
      report.ok
        ? `PASS check-wave6-kb-hygiene (${c.checkedTotal} files, ${c.docLinksChecked} links, ${report.warnings.length} remediation warning(s), 0 failures)`
        : `FAIL check-wave6-kb-hygiene (${report.violations.length} violation(s), ${report.warnings.length} warning(s))`,
    );
  }
  process.exit(report.exitCode);
}
