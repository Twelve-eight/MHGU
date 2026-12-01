#!/usr/bin/env node
// verify-engine-symbols.mjs — Clean-room fail-closed verifier for MHGU Switch v1.4.0
// engine symbol ledger (MHGU/docs/data/engine-symbols-140.tsv).
//
// License: MIT (clean-room implementation; zero third-party code copied).
// Target baseline: Monster Hunter Generations Ultimate Switch v1.4.0
//   Build ID: FB08F1D20FD1204FE7070672777F869B
//   Flat image: main.140.flat.bin (25,472,632 B = 0x0184ae78, flat_off = vaddr + 0x100)
//
// Community research acknowledgements (objective binary addresses/offsets only,
// independently re-verified byte-for-byte against main.140.flat.bin):
//   - Scrimas / MHGU-Definitive-Edition (GPL-3.0-or-later)
//   - Aboliax / MHGU-Recomp-{Training-Area,World-Gunlance,Part-Pictogram,Quality-of-Life} (Unlicense)
//   - Akumi-xu / MHGU Forge NRO plugins (All Rights Reserved / unspecified)
//   - Rokk / MHGURecomp & MHGU Forge ecosystem (MIT)
//
// Usage:
//   node MHGU/tools/audit/verify-engine-symbols.mjs --selftest
//   node MHGU/tools/audit/verify-engine-symbols.mjs [--tsv <path>] [--json]
//   FLAT="/path/to/main.140.flat.bin" node MHGU/tools/audit/verify-engine-symbols.mjs

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const MHGU_ROOT = path.resolve(__dirname, '..', '..');
const DEFAULT_TSV = path.join(MHGU_ROOT, 'docs', 'data', 'engine-symbols-140.tsv');
const DEFAULT_FLAT = process.env.FLAT || path.resolve(MHGU_ROOT, '..', 'MHGU-private', 'main.140.flat.bin');

export const FLAT_HEADER_PAD = 0x100;
export const EXPECTED_FLAT_SIZE = 0x0184ae78; // 25,472,632 B
export const IMG_END = EXPECTED_FLAT_SIZE - FLAT_HEADER_PAD; // 0x0184ad78
export const TEXT_START = 0x00000100;
export const PLT_START = 0x013efd44;
export const TEXT_END = 0x013f1dec;
export const RODATA_START = 0x013f1dec;
export const VTABLE_START = 0x0172f000;
export const GOT_START = 0x01838000;
export const INIT_ARRAY_START = 0x01848900;
export const BSS_START = 0x0184b000;
export const BSS_END = 0x02146788;
export const BX_LR_WORD = 0xe12fff1e;

export const EXPECTED_HEADER = [
  'key',
  'kind',
  'vaddr',
  'target_vaddr',
  'word0',
  'word1',
  'bx_lr_stub',
  'band',
  'subsystem',
  'owner_class',
  'evidence',
  'description',
].join('\t');

export const BANDS = {
  text_game:        { lo: 0x00000100, hi: 0x00800000 },
  text_mtf:         { lo: 0x00800000, hi: 0x00e00000 },
  text_species_wpn: { lo: 0x00e00000, hi: PLT_START },
  plt_sdk:          { lo: PLT_START,  hi: TEXT_END },
  rodata:           { lo: RODATA_START, hi: VTABLE_START },
  vtable_dti:       { lo: VTABLE_START, hi: GOT_START },
  got:              { lo: GOT_START,  hi: INIT_ARRAY_START },
};

export const ALLOWED_BANDS_BY_KIND = {
  func:          new Set(['text_game', 'text_mtf', 'text_species_wpn']),
  plt_stub:      new Set(['plt_sdk']),
  vtable_slot:   new Set(['vtable_dti']),
  got_singleton: new Set(['got']),
  got_table:     new Set(['got']),
  rodata_table:  new Set(['rodata', 'vtable_dti']),
};

export const ALLOWED_SUBSYSTEMS = new Set([
  'monster',
  'player',
  'quest_save',
  'otomo',
  'stage_camera',
  'ui_hud',
  'audio',
  'effect',
  'network',
  'system_input',
]);

export const ALLOWED_EVIDENCE = new Set(['[C]', '[B]']);

export const EXPECTED_KEY_PREFIX_BY_KIND = {
  func: 'fn',
  plt_stub: 'plt',
  got_singleton: 'got',
  got_table: 'got',
  rodata_table: 'ro',
};

const HEX8_RE = /^0x[0-9a-f]{8}$/;
const VT_KEY_RE = /^vt:(0x[0-9a-f]{8})\+(0x[0-9a-f]+)$/;

function hex8(n) {
  return '0x' + (n >>> 0).toString(16).padStart(8, '0');
}

function parseHex8(s) {
  if (!HEX8_RE.test(s)) return null;
  return Number.parseInt(s.slice(2), 16) >>> 0;
}

function rd32(buf, vaddr) {
  return buf.readUInt32LE(vaddr + FLAT_HEADER_PAD) >>> 0;
}

function ror32(val, rot) {
  if (rot === 0) return val >>> 0;
  return ((val >>> rot) | (val << (32 - rot))) >>> 0;
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function hasBoundedToken(text, tok) {
  return new RegExp(`(?<![A-Za-z0-9_:])${escapeRe(tok)}(?![A-Za-z0-9_])`).test(text);
}

/**
 * Decode a 3-instruction ARM32 PLT entry (`add ip, pc, #imm0; add ip, ip, #imm1; ldr pc, [ip, #+/-imm2][!]`)
 * to its target `.got.plt` slot virtual address.
 */
export function decodeArm32PltGotAddr(w0, w1, w2, vaddr) {
  if (((w0 & 0xfffff000) >>> 0) !== 0xe28fc000) return null;
  if (((w1 & 0xfffff000) >>> 0) !== 0xe28cc000) return null;
  if (((w2 & 0xff5ff000) >>> 0) !== 0xe51cf000) return null;
  const imm0 = ror32(w0 & 0xff, ((w0 >>> 8) & 0xf) * 2);
  const imm1 = ror32(w1 & 0xff, ((w1 >>> 8) & 0xf) * 2);
  const imm2 = w2 & 0xfff;
  const u2 = (w2 >>> 23) & 1;
  return (vaddr + 8 + imm0 + imm1 + (u2 ? imm2 : -imm2)) >>> 0;
}

/**
 * Parse `MOD0 -> _DYNAMIC -> DT_JMPREL -> .dynsym/.dynstr` from the flat image to map
 * each `.got.plt` slot vaddr to its ELF dynamic symbol name.
 */
function buildPltSymbolMap(imgBuf, modOff, imgEnd) {
  if (modOff + 8 > imgEnd) {
    return { ok: false, reason: `MOD0 at ${hex8(modOff)} truncated before dynamicRel` };
  }
  const dynRel = imgBuf.readInt32LE(FLAT_HEADER_PAD + modOff + 4);
  const dynOff = (modOff + dynRel) >>> 0;
  if (dynOff < TEXT_START || dynOff + 8 > imgEnd) {
    return { ok: false, reason: `MOD0 _DYNAMIC offset ${hex8(dynOff)} out of bounds` };
  }

  const dyn = new Map();
  let terminated = false;
  for (let off = dynOff, count = 0; off + 8 <= imgEnd && count < 4096; off += 8, count++) {
    const rawTag = imgBuf.readInt32LE(FLAT_HEADER_PAD + off);
    const tag = rawTag < 0 ? (rawTag >>> 0) : rawTag;
    const val = rd32(imgBuf, off + 4);
    if (tag === 0) {
      terminated = true;
      break;
    }
    if (!dyn.has(tag)) dyn.set(tag, val);
  }
  if (!terminated) {
    return { ok: false, reason: `_DYNAMIC at ${hex8(dynOff)} missing DT_NULL` };
  }

  const jmprel = dyn.get(23); // DT_JMPREL
  const pltrelsz = dyn.get(2); // DT_PLTRELSZ
  const pltrel = dyn.get(20); // DT_PLTREL
  const symtab = dyn.get(6); // DT_SYMTAB
  const syment = dyn.get(11) ?? 16; // DT_SYMENT
  const strtab = dyn.get(5); // DT_STRTAB
  const strsz = dyn.get(10); // DT_STRSZ

  if (
    jmprel === undefined || pltrelsz === undefined || pltrel === undefined
    || symtab === undefined || strtab === undefined || strsz === undefined
  ) {
    return { ok: false, reason: '_DYNAMIC missing required DT_JMPREL/DT_PLTRELSZ/DT_PLTREL/DT_SYMTAB/DT_STRTAB/DT_STRSZ tags' };
  }
  if (pltrel !== 17 && pltrel !== 7) {
    return { ok: false, reason: `unsupported DT_PLTREL ${pltrel}` };
  }
  const entSize = pltrel === 7 ? 12 : 8;
  if (syment !== 16) {
    return { ok: false, reason: `unsupported DT_SYMENT ${syment}` };
  }
  if (pltrelsz % entSize !== 0 || jmprel + pltrelsz > imgEnd || strtab + strsz > imgEnd) {
    return { ok: false, reason: 'DT_JMPREL or DT_STRTAB exceeds image bounds' };
  }

  const gotToSym = new Map();
  const strEnd = FLAT_HEADER_PAD + strtab + strsz;
  for (let o = jmprel; o < jmprel + pltrelsz; o += entSize) {
    const rOff = rd32(imgBuf, o);
    const rInfo = rd32(imgBuf, o + 4);
    const rSym = rInfo >>> 8;
    const symOff = symtab + rSym * syment;
    if (symOff + syment > imgEnd) {
      return { ok: false, reason: `DT_JMPREL r_sym ${rSym} exceeds image bounds` };
    }
    const stName = rd32(imgBuf, symOff);
    if (stName >= strsz) {
      return { ok: false, reason: `dynsym[${rSym}] st_name ${hex8(stName)} >= DT_STRSZ` };
    }
    const start = FLAT_HEADER_PAD + strtab + stName;
    let end = start;
    while (end < strEnd && imgBuf[end] !== 0) end++;
    if (end >= strEnd) {
      return { ok: false, reason: `unterminated dynsym[${rSym}] string at ${hex8(stName)}` };
    }
    gotToSym.set(rOff, imgBuf.toString('utf8', start, end));
  }

  return { ok: true, gotToSym };
}

/**
 * Verify that an ELF `.dynsym` PLT symbol name (C or Itanium C++ ABI mangled) matches the TSV description.
 */
function matchPltSymbolName(symName, desc) {
  if (!symName) return { ok: false, expected: '<empty>' };
  if (desc.includes(symName)) return { ok: true };

  if (!symName.startsWith('_Z')) {
    return hasBoundedToken(desc, symName)
      ? { ok: true }
      : { ok: false, expected: symName };
  }

  if (symName.startsWith('_ZN')) {
    let pos = 3;
    const segs = [];
    while (pos < symName.length && symName[pos] !== 'E') {
      const m = /^(\d+)/.exec(symName.slice(pos));
      if (!m) break;
      const len = Number.parseInt(m[1], 10);
      pos += m[1].length;
      if (len <= 0 || pos + len > symName.length) break;
      segs.push(symName.slice(pos, pos + len));
      pos += len;
    }
    const qualName = segs.join('::');
    if (!qualName || !hasBoundedToken(desc, qualName)) {
      return { ok: false, expected: qualName || symName };
    }

    // If description specifies a parenthesized C++ signature immediately after qualName, verify named parameter types match (catches overload swaps).
    const sigMatch = new RegExp(`${escapeRe(qualName)}\\(([^)]*)\\)`).exec(desc);
    if (sigMatch && symName[pos] === 'E') {
      const tail = symName.slice(pos + 1);
      const paramTypes = [];
      let p = 0;
      while (p < tail.length) {
        if (tail[p] === 'S') {
          p++;
          if (p < tail.length && /[tabisod_]/.test(tail[p])) {
            p++;
            continue;
          }
          while (p < tail.length && tail[p] !== '_') p++;
          if (p < tail.length && tail[p] === '_') p++;
          continue;
        }
        if (tail[p] >= '1' && tail[p] <= '9') {
          let lenStr = '';
          while (p < tail.length && tail[p] >= '0' && tail[p] <= '9') lenStr += tail[p++];
          const len = Number.parseInt(lenStr, 10);
          if (len > 0 && p + len <= tail.length) {
            paramTypes.push(tail.slice(p, p + len));
            p += len;
            continue;
          }
        }
        p++;
      }
      for (const pt of paramTypes) {
        if (!hasBoundedToken(sigMatch[1], pt)) {
          return { ok: false, expected: `${qualName}(...${pt}...)` };
        }
      }
    }
    return { ok: true };
  }

  // Non-nested _Z<len><name>...
  const m = /^_Z(\d+)/.exec(symName);
  if (m) {
    const len = Number.parseInt(m[1], 10);
    const name = symName.slice(2 + m[1].length, 2 + m[1].length + len);
    if (name && hasBoundedToken(desc, name)) return { ok: true };
    return { ok: false, expected: name || symName };
  }
  return { ok: false, expected: symName };
}

export function verifySymbolTable(tsvText, imgBuf) {
  const failures = [];
  const stats = {
    total: 0,
    byKind: {},
    bySubsystem: {},
    byBand: {},
    byEvidence: {},
    bxLrStubs: 0,
  };

  if (!Buffer.isBuffer(imgBuf) || imgBuf.length < FLAT_HEADER_PAD + 0x100) {
    failures.push('image buffer is missing or truncated');
    return { ok: false, failures, stats };
  }
  const imgEnd = imgBuf.length - FLAT_HEADER_PAD;
  if (imgBuf.length !== EXPECTED_FLAT_SIZE) {
    failures.push(`unexpected flat image size ${imgBuf.length} (expected ${EXPECTED_FLAT_SIZE})`);
  }
  // Verify MOD0 magic at vaddr 0x8 (flat_off 0x108)
  const modOff = rd32(imgBuf, 4);
  const mod0Valid = modOff + 4 <= imgEnd && imgBuf.toString('ascii', FLAT_HEADER_PAD + modOff, FLAT_HEADER_PAD + modOff + 4) === 'MOD0';
  if (!mod0Valid) {
    failures.push(`invalid MOD0 header at vaddr ${hex8(modOff)}`);
  }
  const pltSymInfo = mod0Valid ? buildPltSymbolMap(imgBuf, modOff, imgEnd) : { ok: false, reason: 'invalid MOD0 header' };

  const rawLines = tsvText.replace(/\r\n/g, '\n').split('\n').filter((l) => l.length > 0);
  if (rawLines.length < 2) {
    failures.push('TSV has no data rows');
    return { ok: false, failures, stats };
  }
  if (rawLines[0] !== EXPECTED_HEADER) {
    failures.push(`unexpected TSV header: got "${rawLines[0]}"`);
    return { ok: false, failures, stats };
  }

  const seenKeys = new Set();
  const seenKindVaddr = new Set();

  for (let i = 1; i < rawLines.length; i++) {
    const lineNo = i + 1;
    const cols = rawLines[i].split('\t');
    if (cols.length !== 12) {
      failures.push(`L${lineNo}: expected 12 columns, got ${cols.length}`);
      continue;
    }
    const [key, kind, vaddrStr, targetStr, word0Str, word1Str, stubStr, band, subsystem, ownerClass, evidence, desc] = cols;

    if (!key || !ownerClass || !desc) {
      failures.push(`L${lineNo} (${key || '?'}): empty key, owner_class, or description`);
      continue;
    }
    if (seenKeys.has(key)) {
      failures.push(`L${lineNo} (${key}): duplicate key`);
    }
    seenKeys.add(key);

    if (!(kind in ALLOWED_BANDS_BY_KIND)) {
      failures.push(`L${lineNo} (${key}): invalid kind "${kind}"`);
      continue;
    }
    if (!ALLOWED_SUBSYSTEMS.has(subsystem)) {
      failures.push(`L${lineNo} (${key}): invalid subsystem "${subsystem}"`);
    }
    if (!ALLOWED_EVIDENCE.has(evidence)) {
      failures.push(`L${lineNo} (${key}): invalid evidence grade "${evidence}"`);
    }
    if (stubStr !== '0' && stubStr !== '1') {
      failures.push(`L${lineNo} (${key}): invalid bx_lr_stub "${stubStr}" (expected 0 or 1)`);
    }
    if (!(band in BANDS)) {
      failures.push(`L${lineNo} (${key}): unknown band "${band}"`);
    } else if (!ALLOWED_BANDS_BY_KIND[kind].has(band)) {
      failures.push(`L${lineNo} (${key}): band "${band}" not permitted for kind "${kind}"`);
    }

    const vaddr = parseHex8(vaddrStr);
    const word0 = parseHex8(word0Str);
    const word1 = parseHex8(word1Str);
    if (vaddr === null) {
      failures.push(`L${lineNo} (${key}): malformed vaddr "${vaddrStr}"`);
      continue;
    }
    if (word0 === null || word1 === null) {
      failures.push(`L${lineNo} (${key}): malformed word0/word1 "${word0Str}" / "${word1Str}"`);
      continue;
    }
    if ((vaddr & 3) !== 0) {
      failures.push(`L${lineNo} (${key}): unaligned vaddr ${vaddrStr}`);
      continue;
    }

    if (kind !== 'vtable_slot') {
      const expectedKey = `${EXPECTED_KEY_PREFIX_BY_KIND[kind]}:${vaddrStr}`;
      if (key !== expectedKey) {
        failures.push(`L${lineNo} (${key}): key mismatch for kind "${kind}" at ${vaddrStr} (expected "${expectedKey}")`);
      }
    }

    const kvKey = `${kind}:${vaddrStr}`;
    if (seenKindVaddr.has(kvKey)) {
      failures.push(`L${lineNo} (${key}): duplicate (kind, vaddr) ${kvKey}`);
    }
    seenKindVaddr.add(kvKey);

    const needBytes = kind === 'plt_stub' ? 12 : ((kind === 'vtable_slot' || kind === 'got_table') ? 4 : 8);
    if (vaddr < TEXT_START || vaddr + needBytes > imgEnd) {
      failures.push(`L${lineNo} (${key}): vaddr ${vaddrStr} out of bounds [0x00000100, ${hex8(imgEnd)})`);
      continue;
    }
    if (band in BANDS) {
      const b = BANDS[band];
      if (vaddr < b.lo || vaddr >= b.hi) {
        failures.push(`L${lineNo} (${key}): vaddr ${vaddrStr} outside band "${band}" [${hex8(b.lo)}, ${hex8(b.hi)})`);
      }
    }

    const actualW0 = rd32(imgBuf, vaddr);
    if (actualW0 !== word0) {
      failures.push(`L${lineNo} (${key}): word0 mismatch at ${vaddrStr} (tsv=${word0Str}, bin=${hex8(actualW0)})`);
    }

    if (kind === 'func' || kind === 'plt_stub') {
      if (targetStr !== '-') {
        failures.push(`L${lineNo} (${key}): ${kind} must have target_vaddr "-" (got "${targetStr}")`);
      }
      const actualW1 = rd32(imgBuf, vaddr + 4);
      if (actualW1 !== word1) {
        failures.push(`L${lineNo} (${key}): word1 mismatch at ${hex8(vaddr + 4)} (tsv=${word1Str}, bin=${hex8(actualW1)})`);
      }
      const isStub = actualW0 === BX_LR_WORD ? '1' : '0';
      if (stubStr !== isStub) {
        failures.push(`L${lineNo} (${key}): bx_lr_stub mismatch (tsv=${stubStr}, bin=${isStub}, word0=${hex8(actualW0)})`);
      }
      if (kind === 'plt_stub') {
        const actualW2 = rd32(imgBuf, vaddr + 8);
        const gotSlot = decodeArm32PltGotAddr(actualW0, actualW1, actualW2, vaddr);
        if (gotSlot === null) {
          failures.push(`L${lineNo} (${key}): invalid 3-instruction ARM32 PLT encoding at ${vaddrStr} (w0=${hex8(actualW0)}, w1=${hex8(actualW1)}, w2=${hex8(actualW2)})`);
        } else if (!pltSymInfo.ok) {
          failures.push(`L${lineNo} (${key}): cannot verify PLT symbol binding (${pltSymInfo.reason})`);
        } else {
          const symName = pltSymInfo.gotToSym.get(gotSlot);
          if (!symName) {
            failures.push(`L${lineNo} (${key}): PLT GOT slot ${hex8(gotSlot)} not found in DT_JMPREL/.dynsym`);
          } else {
            const mRes = matchPltSymbolName(symName, desc);
            if (!mRes.ok) {
              failures.push(`L${lineNo} (${key}): PLT symbol mismatch (got=${hex8(gotSlot)}, dynsym="${symName}", expected "${mRes.expected}" in description)`);
            }
          }
        }
      }
    } else if (kind === 'vtable_slot') {
      const m = VT_KEY_RE.exec(key);
      if (!m) {
        failures.push(`L${lineNo} (${key}): vtable_slot key must match vt:0xXXXXXXXX+0xYYY`);
      } else {
        const base = Number.parseInt(m[1].slice(2), 16) >>> 0;
        const off = Number.parseInt(m[2].slice(2), 16) >>> 0;
        if (((base + off) >>> 0) !== vaddr) {
          failures.push(`L${lineNo} (${key}): vtable key base+off (${hex8(base + off)}) != vaddr (${vaddrStr})`);
        }
      }
      const target = parseHex8(targetStr);
      if (target === null) {
        failures.push(`L${lineNo} (${key}): vtable_slot requires 8-hex target_vaddr (got "${targetStr}")`);
      } else {
        if (target !== actualW0) {
          failures.push(`L${lineNo} (${key}): vtable target mismatch (tsv=${targetStr}, bin=${hex8(actualW0)})`);
        }
        if ((target & 3) !== 0 || target < TEXT_START || target >= TEXT_END) {
          failures.push(`L${lineNo} (${key}): vtable target ${targetStr} outside .text [${hex8(TEXT_START)}, ${hex8(TEXT_END)})`);
        } else {
          const targetW0 = rd32(imgBuf, target);
          if (targetW0 !== word1) {
            failures.push(`L${lineNo} (${key}): vtable target instruction mismatch at ${targetStr} (tsv=${word1Str}, bin=${hex8(targetW0)})`);
          }
          const isStub = targetW0 === BX_LR_WORD ? '1' : '0';
          if (stubStr !== isStub) {
            failures.push(`L${lineNo} (${key}): vtable bx_lr_stub mismatch (tsv=${stubStr}, bin=${isStub}, targetWord0=${hex8(targetW0)})`);
          }
        }
      }
    } else if (kind === 'got_singleton') {
      const target = parseHex8(targetStr);
      if (target === null) {
        failures.push(`L${lineNo} (${key}): got_singleton requires 8-hex .bss target_vaddr (got "${targetStr}")`);
      } else {
        if (target !== actualW0) {
          failures.push(`L${lineNo} (${key}): GOT->BSS pointer mismatch (tsv=${targetStr}, bin=${hex8(actualW0)})`);
        }
        if ((target & 3) !== 0 || target < BSS_START || target >= BSS_END) {
          failures.push(`L${lineNo} (${key}): GOT->BSS target ${targetStr} outside .bss [${hex8(BSS_START)}, ${hex8(BSS_END)})`);
        }
      }
      const actualW1 = rd32(imgBuf, vaddr + 4);
      if (actualW1 !== word1) {
        failures.push(`L${lineNo} (${key}): GOT next-word mismatch at ${hex8(vaddr + 4)} (tsv=${word1Str}, bin=${hex8(actualW1)})`);
      }
      if (stubStr !== '0') {
        failures.push(`L${lineNo} (${key}): got_singleton must have bx_lr_stub=0`);
      }
    } else if (kind === 'got_table') {
      const target = parseHex8(targetStr);
      if (target === null) {
        failures.push(`L${lineNo} (${key}): got_table requires 8-hex static target_vaddr (got "${targetStr}")`);
      } else {
        if (target !== actualW0) {
          failures.push(`L${lineNo} (${key}): GOT->table pointer mismatch (tsv=${targetStr}, bin=${hex8(actualW0)})`);
        }
        if ((target & 3) !== 0 || target < RODATA_START || target >= GOT_START) {
          failures.push(`L${lineNo} (${key}): GOT->table target ${targetStr} outside static data [${hex8(RODATA_START)}, ${hex8(GOT_START)})`);
        } else {
          const tableW0 = rd32(imgBuf, target);
          if (tableW0 !== word1) {
            failures.push(`L${lineNo} (${key}): GOT->table target word0 mismatch at ${targetStr} (tsv=${word1Str}, bin=${hex8(tableW0)})`);
          }
        }
      }
      if (stubStr !== '0') {
        failures.push(`L${lineNo} (${key}): got_table must have bx_lr_stub=0`);
      }
    } else if (kind === 'rodata_table') {
      if (targetStr !== '-') {
        failures.push(`L${lineNo} (${key}): rodata_table must have target_vaddr "-" (got "${targetStr}")`);
      }
      const actualW1 = rd32(imgBuf, vaddr + 4);
      if (actualW1 !== word1) {
        failures.push(`L${lineNo} (${key}): rodata word1 mismatch at ${hex8(vaddr + 4)} (tsv=${word1Str}, bin=${hex8(actualW1)})`);
      }
      if (stubStr !== '0') {
        failures.push(`L${lineNo} (${key}): rodata_table must have bx_lr_stub=0`);
      }
    }

    stats.total++;
    stats.byKind[kind] = (stats.byKind[kind] || 0) + 1;
    stats.bySubsystem[subsystem] = (stats.bySubsystem[subsystem] || 0) + 1;
    stats.byBand[band] = (stats.byBand[band] || 0) + 1;
    stats.byEvidence[evidence] = (stats.byEvidence[evidence] || 0) + 1;
    if (stubStr === '1') stats.bxLrStubs++;
  }

  return { ok: failures.length === 0, failures, stats };
}

function buildSyntheticImage() {
  const buf = Buffer.alloc(EXPECTED_FLAT_SIZE);
  const wr32 = (vaddr, val) => buf.writeUInt32LE(val >>> 0, vaddr + FLAT_HEADER_PAD);

  // Synthetic MOD0 header at vaddr 0x8 -> _DYNAMIC at 0x01837f28
  wr32(0x00000004, 0x00000008);
  buf.write('MOD0', FLAT_HEADER_PAD + 0x08, 'ascii');
  buf.writeInt32LE(0x01837f28 - 0x00000008, FLAT_HEADER_PAD + 0x0c);

  // Synthetic _DYNAMIC + DT_JMPREL + .dynsym + .dynstr for PLT verification
  const symStr0 = '_ZN2nn6socket6SocketEiii';
  const symStr1 = '_ZN2nn3hid12GetNpadStateEPNS0_16NpadJoyDualStateERKj';
  const dynstrBuf = Buffer.from(`\0${symStr0}\0${symStr1}\0`, 'utf8');
  const strtabOff = 0x015487e0;
  const symtabOff = 0x01545720;
  const jmprelOff = 0x01542c5c;
  const dynOff = 0x01837f28;
  dynstrBuf.copy(buf, FLAT_HEADER_PAD + strtabOff);
  wr32(symtabOff + 16, 1); // sym[1] = nn::socket::Socket(int, int, int)
  wr32(symtabOff + 32, 1 + symStr0.length + 1); // sym[2] = nn::hid::GetNpadState(NpadJoyDualState*, uint const&)
  wr32(jmprelOff + 0, 0x0183829c);
  wr32(jmprelOff + 4, ((1 << 8) | 22) >>> 0);
  wr32(jmprelOff + 8, 0x01838498);
  wr32(jmprelOff + 12, ((2 << 8) | 22) >>> 0);
  const dynEntries = [
    [23, jmprelOff], // DT_JMPREL
    [2, 16],         // DT_PLTRELSZ
    [20, 17],        // DT_PLTREL = DT_REL
    [6, symtabOff],  // DT_SYMTAB
    [11, 16],        // DT_SYMENT
    [5, strtabOff],  // DT_STRTAB
    [10, dynstrBuf.length], // DT_STRSZ
    [0, 0],          // DT_NULL
  ];
  for (let i = 0; i < dynEntries.length; i++) {
    buf.writeInt32LE(dynEntries[i][0], FLAT_HEADER_PAD + dynOff + i * 8);
    wr32(dynOff + i * 8 + 4, dynEntries[i][1]);
  }

  // Synthetic valid function at 0x002a79cc
  wr32(0x002a79cc, 0xe92d4ff0);
  wr32(0x002a79d0, 0xe24dd014);

  // Synthetic 4-byte bx lr stub at 0x0006bbd8
  wr32(0x0006bbd8, BX_LR_WORD);
  wr32(0x0006bbdc, 0xe3011053);

  // Synthetic PLT stubs at 0x013f0508 (-> GOT 0x0183829c) & 0x013f0afc (-> GOT 0x01838498)
  wr32(0x013f0508, 0xe28fc604);
  wr32(0x013f050c, 0xe28cca47);
  wr32(0x013f0510, 0xe5bcfd8c);
  wr32(0x013f0afc, 0xe28fc604);
  wr32(0x013f0b00, 0xe28cca47);
  wr32(0x013f0b04, 0xe5bcf994);

  // Synthetic vtable slots at 0x01750450 + 0x94 (bx lr) and + 0x324 (normal fn)
  wr32(0x011cca24, 0xe92d4010);
  wr32(0x011cca28, 0xe1a04000);
  wr32(0x01750450 + 0x094, 0x0006bbd8);
  wr32(0x01750450 + 0x324, 0x011cca24);

  // Synthetic .rodata table at 0x0162b60c
  wr32(0x0162b60c, 0x05b00000);
  wr32(0x0162b610, 0x05b0093f);

  // Synthetic .got -> .bss singleton at 0x01838d80 -> 0x01885b58
  wr32(0x01838d80, 0x01885b58);
  wr32(0x01838d84, 0x02126764);

  // Synthetic .got -> .rodata table at 0x0183ec4c -> 0x0162b60c
  wr32(0x0183ec4c, 0x0162b60c);

  // Synthetic bad GOT slot pointing outside .bss (into .text)
  wr32(0x01839000, 0x00100000);
  wr32(0x01839004, 0x00000000);

  return buf;
}

function runSelftest() {
  const synth = buildSyntheticImage();
  const baseRows = [
    'fn:0x002a79cc\tfunc\t0x002a79cc\t-\t0xe92d4ff0\t0xe24dd014\t0\ttext_game\tplayer\tuPlayerQuest\t[C]\tsynthetic valid function',
    'fn:0x0006bbd8\tfunc\t0x0006bbd8\t-\t0xe12fff1e\t0xe3011053\t1\ttext_game\tplayer\tuPlayerQuest13\t[C]\tsynthetic 4B bx lr stub',
    'plt:0x013f0508\tplt_stub\t0x013f0508\t-\t0xe28fc604\t0xe28cca47\t0\tplt_sdk\tnetwork\tnn::socket\t[C]\tPLT 导入桩: nn::socket::Socket(int, int, int) (synthetic)',
    'plt:0x013f0afc\tplt_stub\t0x013f0afc\t-\t0xe28fc604\t0xe28cca47\t0\tplt_sdk\tsystem_input\tnn::hid\t[C]\tPLT 导入桩: nn::hid::GetNpadState(NpadJoyDualState*, uint const&) (synthetic)',
    'vt:0x01750450+0x94\tvtable_slot\t0x017504e4\t0x0006bbd8\t0x0006bbd8\t0xe12fff1e\t1\tvtable_dti\tplayer\tuPlayerQuest13\t[C]\tsynthetic vtable slot to bx lr',
    'vt:0x01750450+0x324\tvtable_slot\t0x01750774\t0x011cca24\t0x011cca24\t0xe92d4010\t0\tvtable_dti\tplayer\tuPlayerQuest13\t[C]\tsynthetic vtable slot to FSM',
    'got:0x01838d80\tgot_singleton\t0x01838d80\t0x01885b58\t0x01885b58\t0x02126764\t0\tgot\tplayer\tsPlayer\t[C]\tsynthetic GOT->BSS singleton',
    'got:0x0183ec4c\tgot_table\t0x0183ec4c\t0x0162b60c\t0x0162b60c\t0x05b00000\t0\tgot\tquest_save\tsUserInfo\t[C]\tsynthetic GOT->rodata table',
    'ro:0x0162b60c\trodata_table\t0x0162b60c\t-\t0x05b00000\t0x05b0093f\t0\trodata\tplayer\tuShellPlw10\t[C]\tsynthetic rodata table',
  ];

  const makeTsv = (rows) => [EXPECTED_HEADER, ...rows].join('\n') + '\n';

  const cases = [
    {
      name: 'pos_valid_all_kinds',
      expectOk: true,
      tsv: makeTsv(baseRows),
    },
    {
      name: 'neg_wrong_word0',
      expectOk: false,
      wantRe: /word0 mismatch/,
      tsv: makeTsv([baseRows[0].replace('0xe92d4ff0', '0xe92d4ff1')]),
    },
    {
      name: 'neg_oob_vaddr',
      expectOk: false,
      wantRe: /out of bounds/,
      tsv: makeTsv([
        'fn:0x0184ad78\tfunc\t0x0184ad78\t-\t0x00000000\t0x00000000\t0\ttext_game\tplayer\tuPlayerQuest\t[C]\toob vaddr',
      ]),
    },
    {
      name: 'neg_bx_lr_mislabelled_nonstub',
      expectOk: false,
      wantRe: /bx_lr_stub mismatch/,
      tsv: makeTsv([baseRows[1].replace('\t1\ttext_game', '\t0\ttext_game')]),
    },
    {
      name: 'neg_nonstub_mislabelled_bx_lr',
      expectOk: false,
      wantRe: /bx_lr_stub mismatch/,
      tsv: makeTsv([baseRows[0].replace('\t0\ttext_game', '\t1\ttext_game')]),
    },
    {
      name: 'neg_vtable_bx_lr_mislabelled_nonstub',
      expectOk: false,
      wantRe: /vtable bx_lr_stub mismatch/,
      tsv: makeTsv([baseRows[4].replace('\t1\tvtable_dti', '\t0\tvtable_dti')]),
    },
    {
      name: 'neg_duplicate_key',
      expectOk: false,
      wantRe: /duplicate key/,
      tsv: makeTsv([baseRows[0], baseRows[0]]),
    },
    {
      name: 'neg_bad_got_to_bss_outside_bss',
      expectOk: false,
      wantRe: /outside \.bss/,
      tsv: makeTsv([
        'got:0x01839000\tgot_singleton\t0x01839000\t0x00100000\t0x00100000\t0x00000000\t0\tgot\tplayer\tsBad\t[C]\tbad got target',
      ]),
    },
    {
      name: 'neg_bad_got_to_bss_mismatch',
      expectOk: false,
      wantRe: /GOT->BSS pointer mismatch/,
      tsv: makeTsv([
        'got:0x01838d80\tgot_singleton\t0x01838d80\t0x01885b5c\t0x01885b58\t0x02126764\t0\tgot\tplayer\tsPlayer\t[C]\tmismatched bss target',
      ]),
    },
    {
      name: 'neg_wrong_band',
      expectOk: false,
      wantRe: /outside band/,
      tsv: makeTsv([baseRows[0].replace('\ttext_game\t', '\ttext_mtf\t')]),
    },
    {
      name: 'neg_unaligned_vaddr',
      expectOk: false,
      wantRe: /unaligned vaddr/,
      tsv: makeTsv([
        'fn:0x002a79ce\tfunc\t0x002a79ce\t-\t0xe92d4ff0\t0xe24dd014\t0\ttext_game\tplayer\tuPlayerQuest\t[C]\tunaligned',
      ]),
    },
    {
      name: 'neg_adv5_key_addr_mismatch',
      expectOk: false,
      wantRe: /key mismatch/,
      tsv: makeTsv([baseRows[0].replace('fn:0x002a79cc', 'fn:0xdeadbeef')]),
    },
    {
      name: 'neg_adv6_key_prefix_mismatch',
      expectOk: false,
      wantRe: /key mismatch/,
      tsv: makeTsv([baseRows[6].replace('got:0x01838d80', 'fn:0x01838d80')]),
    },
    {
      name: 'neg_adv7_plt_symbol_mismatch',
      expectOk: false,
      wantRe: /PLT symbol mismatch/,
      tsv: makeTsv([
        'plt:0x013f0afc\tplt_stub\t0x013f0afc\t-\t0xe28fc604\t0xe28cca47\t0\tplt_sdk\tsystem_input\tnn::hid\t[C]\tCOMPLETELY_FAKE_PLT_NAME',
      ]),
    },
    {
      name: 'neg_plt_overload_swap_mismatch',
      expectOk: false,
      wantRe: /PLT symbol mismatch/,
      tsv: makeTsv([baseRows[3].replace('NpadJoyDualState', 'NpadHandheldState')]),
    },
  ];

  let passed = 0;
  for (const tc of cases) {
    const res = verifySymbolTable(tc.tsv, synth);
    const matched = tc.expectOk
      ? res.ok
      : (!res.ok && (!tc.wantRe || res.failures.some((f) => tc.wantRe.test(f))));
    if (matched) {
      passed++;
      console.log(`PASS [selftest] ${tc.name}`);
    } else {
      console.error(`FAIL [selftest] ${tc.name}: ok=${res.ok} failures=${JSON.stringify(res.failures)}`);
      process.exit(1);
    }
  }
  console.log(`SELFTEST PASS (${passed}/${cases.length} positive/negative controls, zero retail image dependency)`);
}

function main() {
  const args = process.argv.slice(2);
  if (args.includes('--selftest')) {
    runSelftest();
    return;
  }

  let tsvPath = DEFAULT_TSV;
  const tsvIdx = args.indexOf('--tsv');
  if (tsvIdx >= 0 && args[tsvIdx + 1]) tsvPath = path.resolve(args[tsvIdx + 1]);
  const asJson = args.includes('--json');

  if (!fs.existsSync(DEFAULT_FLAT)) {
    console.error(`FAIL: retail flat image not found at ${DEFAULT_FLAT} (set FLAT env var or run --selftest)`);
    process.exit(1);
  }
  if (!fs.existsSync(tsvPath)) {
    console.error(`FAIL: symbol TSV not found at ${tsvPath}`);
    process.exit(1);
  }

  const imgBuf = fs.readFileSync(DEFAULT_FLAT);
  const tsvText = fs.readFileSync(tsvPath, 'utf8');
  const res = verifySymbolTable(tsvText, imgBuf);

  if (asJson) {
    console.log(JSON.stringify(res, null, 2));
  } else {
    if (!res.ok) {
      for (const f of res.failures) console.error(`FAIL ${f}`);
      console.error(`VERIFY FAIL: ${res.failures.length} error(s) across ${res.stats.total} row(s)`);
      process.exit(1);
    }
    console.log(`VERIFY PASS: ${res.stats.total}/${res.stats.total} symbols (100% byte-verified, 0 errors, bx_lr_stubs=${res.stats.bxLrStubs})`);
    console.log('  by kind:      ', JSON.stringify(res.stats.byKind));
    console.log('  by subsystem: ', JSON.stringify(res.stats.bySubsystem));
    console.log('  by band:      ', JSON.stringify(res.stats.byBand));
    console.log('  by evidence:  ', JSON.stringify(res.stats.byEvidence));
  }
  if (!res.ok) process.exit(1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main();
}
