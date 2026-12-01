#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Losslessly migrate MHGU Switch `system` (5,159,100 B) or `.hnt` (1,177,760 B) saves
// between item-box layouts:
//   - legacy -> v9 (default): 2300 slots / 24 presets (@6095) -> 3000 slots / 14 presets (@7757) + 38 B zero tail
//   - v7     -> v9          : 2992 slots / 14 presets (@7738) -> 3000 slots / 14 presets (@7757) + 38 B zero tail
//   - legacy -> v7          : 2300 slots / 24 presets (@6095) -> 2992 slots / 14 presets (@7738) + 57 B zero tail
//
// Usage:
//   node tools/migrate-save-v7.mjs <input-system-or-hnt> --out <output-path> [--from=legacy|v7] [--to=v9|v7] [--slot=0|1|2|all] [--force]
//   node tools/migrate-save-v7.mjs <mixed-system> --out <output-path> --slot-from=0:v7,1:legacy,2:skip [--to=v9|v7] [--force]
//   node tools/migrate-save-v7.mjs --inspect <input-system-or-hnt>
//   node tools/migrate-save-v7.mjs --selftest [sample-path ...]

import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import {
  openSystem,
  openHnt,
  hunterView,
  SYSTEM_SIZE,
  HNT_SIZE,
  BLOCK_SIZE,
} from "../editor/core/container.mjs";
import { readName, readHr, readPlaytime } from "../editor/core/header.mjs";
import {
  itemBoxInfo,
  readItemBoxSlot,
  writeItemBoxSlot,
  ITEM_BOX_BASE,
  POUCH_BASE,
  ITEM_ID_MAX,
  ITEM_COUNT_MAX,
  ITEM_PRESET_NAME_SIZE,
  ITEM_PRESET_RECORD_SIZE,
} from "../editor/core/items.mjs";

const LEGACY = itemBoxInfo("legacy"); // slotCount=2300, bitstreamBytes=5463, presetStart=6095, presetCount=24
const V7 = itemBoxInfo("v7");         // slotCount=2992, bitstreamBytes=7106, presetStart=7738, presetCount=14
const V9 = itemBoxInfo("v9");         // slotCount=3000, bitstreamBytes=7125, presetStart=7757, presetCount=14
const POUCH_START = POUCH_BASE;       // 10175
const strictUtf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function isValidPresetNameBytes(nf) {
  const nul = nf.indexOf(0);
  if (nul === 0) return null;
  if (nul > 0) {
    for (let i = nul; i < nf.length; i++) {
      if (nf[i] !== 0) return null;
    }
  }
  const raw = nul < 0 ? nf : nf.subarray(0, nul);
  let text;
  try {
    text = strictUtf8Decoder.decode(raw);
  } catch {
    return null;
  }
  if (text.trim().length === 0) return null;
  for (const ch of text) {
    const cp = ch.codePointAt(0);
    if (cp < 0x20 || cp === 0x7f || (cp >= 0x80 && cp <= 0x9f) || cp === 0xfffd) {
      return null;
    }
  }
  return text;
}

function detectPresetsAt(u8, base, presetStart, presetCount) {
  let validNames = 0;
  let nonZeroRecords = 0;
  const sampleNames = [];
  for (let p = 0; p < presetCount; p++) {
    const at = base + presetStart + p * ITEM_PRESET_RECORD_SIZE;
    let hasNz = false;
    for (let k = 0; k < ITEM_PRESET_RECORD_SIZE; k++) {
      if (u8[at + k] !== 0) {
        hasNz = true;
        break;
      }
    }
    if (hasNz) nonZeroRecords++;
    const name = isValidPresetNameBytes(u8.subarray(at, at + ITEM_PRESET_NAME_SIZE));
    if (name !== null) {
      validNames++;
      if (sampleNames.length < 6) sampleNames.push({ index: p, name });
    }
  }
  return { validNames, nonZeroRecords, sampleNames };
}

function scanSlotRange(view, start, end) {
  let used = 0;
  let ghost = 0;
  let oob = 0;
  let zeroCount = 0;
  let invalid = 0;
  for (let i = start; i < end; i++) {
    const s = readItemBoxSlot(view, "v9", i);
    if (s.used) used++;
    if (!s.valid) {
      invalid++;
      if (s.id > ITEM_ID_MAX || s.count > ITEM_COUNT_MAX) oob++;
      else if (s.id === 0 && s.count > 0) ghost++;
      else if (s.id > 0 && s.count === 0) zeroCount++;
    }
  }
  return { used, ghost, oob, zeroCount, invalid };
}

export function inspectHunterBlock(view) {
  const u8 = view.u8;
  const base = view.base;
  const name = readName(view);
  const hr = readHr(view);
  const playtime = readPlaytime(view);

  const range0 = scanSlotRange(view, 0, LEGACY.slotCount);
  const range2300 = scanSlotRange(view, LEGACY.slotCount, V7.slotCount);
  const range2992 = scanSlotRange(view, V7.slotCount, V9.slotCount);

  const presets = {
    legacy: detectPresetsAt(u8, base, LEGACY.presetStart, LEGACY.presetCount),
    v7: detectPresetsAt(u8, base, V7.presetStart, V7.presetCount),
    v9: detectPresetsAt(u8, base, V9.presetStart, V9.presetCount),
  };

  const matched = [];
  if (presets.legacy.validNames > 0) matched.push("legacy");
  if (presets.v7.validNames > 0) matched.push("v7");
  if (presets.v9.validNames > 0) matched.push("v9");

  let detectedLayout;
  if (matched.length === 1) detectedLayout = matched[0];
  else if (matched.length > 1) detectedLayout = "ambiguous";
  else if (
    range0.used === 0 &&
    range2300.used === 0 &&
    range2992.used === 0 &&
    name === "" &&
    hr === 0 &&
    playtime === 0
  ) {
    detectedLayout = "empty";
  } else {
    detectedLayout = "unknown";
  }

  const warnings = [];
  if (range0.ghost > 0 || range0.oob > 0 || range0.zeroCount > 0) {
    warnings.push(
      `Pages 1..23 (slots 0..2299) contain invalid entries: ghost=${range0.ghost}, oob=${range0.oob}, zeroCount=${range0.zeroCount}. ` +
        "Check whether this save was already damaged by sorting under an unmigrated/mismatched patch rather than using a clean vanilla backup.",
    );
  }
  if (detectedLayout === "ambiguous") {
    warnings.push(
      `Valid UTF-8 preset names found at multiple offsets (legacy@6095=${presets.legacy.validNames}, v7@7738=${presets.v7.validNames}, v9@7757=${presets.v9.validNames}).`,
    );
  }

  return {
    name,
    hr,
    playtime,
    slots: {
      used2300: range0.used,
      ghost2300: range0.ghost,
      oob2300: range0.oob,
      zeroCount2300: range0.zeroCount,
      invalid2300: range0.invalid,
      used2300_2991: range2300.used,
      ghost2300_2991: range2300.ghost,
      oob2300_2991: range2300.oob,
      zeroCount2300_2991: range2300.zeroCount,
      used2992_2999: range2992.used,
      ghost2992_2999: range2992.ghost,
      oob2992_2999: range2992.oob,
      zeroCount2992_2999: range2992.zeroCount,
    },
    presets,
    detectedLayout,
    warnings,
  };
}

export function inspectSaveBuffer(inputBuf) {
  const u8 = inputBuf instanceof Uint8Array
    ? new Uint8Array(inputBuf.buffer, inputBuf.byteOffset, inputBuf.byteLength)
    : new Uint8Array(inputBuf);
  let container;
  if (u8.length === SYSTEM_SIZE) container = openSystem(u8);
  else if (u8.length === HNT_SIZE) container = openHnt(u8);
  else {
    throw new RangeError(
      `unsupported save size ${u8.length} B (expected system ${SYSTEM_SIZE} B or .hnt ${HNT_SIZE} B)`,
    );
  }

  const slots = [];
  for (const s of container.slots) {
    const usedFlag = container.kind === "system" ? u8[0x28 + s.index] : null;
    const active = container.kind === "hnt" ? true : usedFlag !== 0;
    const view = hunterView(container, s.index);
    slots.push({
      slot: s.index,
      usedFlag,
      active,
      ...inspectHunterBlock(view),
    });
  }
  return { kind: container.kind, byteLength: u8.length, slots };
}

function validateTransition(from, to) {
  if (from !== "legacy" && from !== "v7") {
    throw new RangeError(`unsupported --from layout "${String(from)}" (expected "legacy" or "v7")`);
  }
  if (to !== "v7" && to !== "v9") {
    throw new RangeError(`unsupported --to layout "${String(to)}" (expected "v9" or "v7")`);
  }
  const fromInfo = itemBoxInfo(from);
  const toInfo = itemBoxInfo(to);
  if (toInfo.slotCount <= fromInfo.slotCount) {
    throw new RangeError(`unsupported migration direction ${from} -> ${to} (only legacy->v9, v7->v9, legacy->v7 are supported)`);
  }
  return { fromInfo, toInfo };
}

export function checkMigrationGuard(inspection, from, to, slotLabel = "hunter") {
  const p = inspection.presets;
  const s = inspection.slots;
  if (inspection.detectedLayout === "ambiguous") {
    return {
      blocked: true,
      suggestedFrom: null,
      reason:
        `${slotLabel}: valid UTF-8 preset names exist at multiple offsets ` +
        `(legacy@6095=${p.legacy.validNames}, v7@7738=${p.v7.validNames}, v9@7757=${p.v9.validNames}). ` +
        "Refusing automatic migration to avoid overwriting the wrong preset table; " +
        "inspect your save or pass --force only after confirming which layout to keep.",
    };
  }
  const hasClean2300_2991 =
    s.used2300_2991 > 0 && s.ghost2300_2991 === 0 && s.oob2300_2991 === 0 && s.zeroCount2300_2991 === 0;
  const hasClean2992_2999 =
    s.used2992_2999 > 0 && s.ghost2992_2999 === 0 && s.oob2992_2999 === 0 && s.zeroCount2992_2999 === 0;

  if (from === "legacy") {
    if (p.legacy.validNames === 0 && p.v9.validNames > 0) {
      return {
        blocked: true,
        suggestedFrom: null,
        reason:
          `${slotLabel}: already appears to be a V9 (3000-slot) save ` +
          `(legacy@6095 has 0 valid presets, v9@7757 has ${p.v9.validNames}). ` +
          "Refusing --from=legacy to prevent wiping pages 24..30 and presets. " +
          "Check if you picked an already-migrated file, or pass --force to override.",
      };
    }
    if (p.legacy.validNames === 0 && p.v7.validNames > 0) {
      return {
        blocked: true,
        suggestedFrom: "v7",
        reason:
          `${slotLabel}: appears to be a V7/V8 (2992-slot) save ` +
          `(legacy@6095 has 0 valid presets, v7@7738 has ${p.v7.validNames}). ` +
          "Refusing --from=legacy to prevent wiping pages 24..30 and presets. " +
          "Use --from=v7 --to=v9 instead (or pass --force to override).",
      };
    }
    if (p.legacy.validNames === 0 && hasClean2992_2999) {
      return {
        blocked: true,
        suggestedFrom: null,
        reason:
          `${slotLabel}: legacy@6095 has 0 valid presets, but Page 30 tail (slots 2992..2999) holds ` +
          `${s.used2992_2999} valid item(s) with 0 invalid entries — likely already a V9 (3000-slot) save with unnamed presets. ` +
          "Refusing --from=legacy to prevent wiping pages 24..30 (pass --force only if confirmed).",
      };
    }
    if (p.legacy.validNames === 0 && hasClean2300_2991) {
      return {
        blocked: true,
        suggestedFrom: "v7",
        reason:
          `${slotLabel}: legacy@6095 has 0 valid presets, but Pages 24..30 (slots 2300..2991) hold ` +
          `${s.used2300_2991} valid item(s) with 0 invalid entries — likely a V7/V8 (2992-slot) or V9 save with unnamed or R2-cleared preset names. ` +
          "Refusing --from=legacy to prevent silently wiping Pages 24..30; use --from=v7 --to=v9 if this is a V7/V8 save (or --force if confirmed).",
      };
    }
    if (
      p.legacy.validNames === 0 &&
      s.used2300_2991 === 0 &&
      s.used2992_2999 === 0 &&
      (p.v7.nonZeroRecords > 0 || p.v9.nonZeroRecords > 0)
    ) {
      return {
        blocked: true,
        suggestedFrom: null,
        reason:
          `${slotLabel}: legacy@6095 has 0 valid presets and slots 2300..2999 are empty, ` +
          `but non-zero preset bytes exist at V7/V9 offsets (v7@7738=${p.v7.nonZeroRecords}, v9@7757=${p.v9.nonZeroRecords}) — ` +
          "may be a V7/V9 save with unnamed or R2-cleared preset names. Refusing --from=legacy to prevent wiping presets (use --from=v7 or --force if confirmed).",
      };
    }
  } else if (from === "v7") {
    if (p.v7.validNames === 0 && p.v9.validNames > 0) {
      return {
        blocked: true,
        suggestedFrom: null,
        reason:
          `${slotLabel}: already appears to be a V9 (3000-slot) save ` +
          `(v7@7738 has 0 valid presets, v9@7757 has ${p.v9.validNames}). ` +
          "Refusing --from=v7 to prevent shifting V9 presets by +19 B (or pass --force to override).",
      };
    }
    if (p.v7.validNames === 0 && p.legacy.validNames > 0) {
      return {
        blocked: true,
        suggestedFrom: "legacy",
        reason:
          `${slotLabel}: appears to be a vanilla legacy (2300-slot) save ` +
          `(legacy@6095 has ${p.legacy.validNames} valid presets, v7@7738 has 0). ` +
          `Refusing --from=v7; use --from=legacy --to=${to} instead (or pass --force to override).`,
      };
    }
    if (p.v7.validNames === 0 && hasClean2992_2999) {
      return {
        blocked: true,
        suggestedFrom: null,
        reason:
          `${slotLabel}: v7@7738 has 0 valid presets, but slots 2992..2999 hold ` +
          `${s.used2992_2999} valid item(s) with 0 invalid entries — likely already a V9 (3000-slot) save with unnamed presets. ` +
          "Refusing --from=v7 to prevent wiping slots 2992..2999 and shifting presets by +19 B (or pass --force to override).",
      };
    }
  }
  return { blocked: false, suggestedFrom: null, reason: null };
}

export function migrateHunterBlock(view, options = {}) {
  const from = options.from ?? "legacy";
  const to = options.to ?? "v9";
  const force = Boolean(options.force);
  const slotLabel = options.slotLabel ?? "hunter";

  const { fromInfo, toInfo } = validateTransition(from, to);
  const u8 = view.u8;
  const base = view.base;

  const beforeInspection = inspectHunterBlock(view);
  if (!force) {
    const guard = checkMigrationGuard(beforeInspection, from, to, slotLabel);
    if (guard.blocked) {
      throw new Error(guard.reason);
    }
  }

  const presetBytes = toInfo.presetCount * ITEM_PRESET_RECORD_SIZE; // 14 * 170 = 2380
  const tailStart = toInfo.presetStart + presetBytes;               // 10118 (v7) or 10137 (v9)
  const blockBefore = new Uint8Array(u8.subarray(base, base + BLOCK_SIZE));

  // Snapshot original preserved item slots (0..fromInfo.slotCount-1) for strict post-verification
  const origSlots = new Array(fromInfo.slotCount);
  for (let i = 0; i < fromInfo.slotCount; i++) {
    origSlots[i] = readItemBoxSlot(view, from, i);
  }

  // Count non-zero entries in newly cleared slots (fromInfo.slotCount..toInfo.slotCount-1) before migration
  let phantomBefore = 0;
  let oobBefore = 0;
  let id0Before = 0;
  for (let i = fromInfo.slotCount; i < toInfo.slotCount; i++) {
    const s = readItemBoxSlot(view, to, i);
    if (s.id !== 0 || s.count !== 0) {
      phantomBefore++;
      if (s.count > 0 && s.id > ITEM_ID_MAX) oobBefore++;
      if (s.count > 0 && s.id === 0) id0Before++;
    }
  }

  // Copy source presets 0..13 into an independent buffer BEFORE clearing or writing
  // (regions overlap in both legacy->v7/v9 and v7->v9!)
  const presets14 = new Uint8Array(
    u8.subarray(base + fromInfo.presetStart, base + fromInfo.presetStart + presetBytes),
  );

  // Zero newly exposed slots bit-exact:
  // - legacy->v7/v9: slots 2300..2991/2999, preserving low 4 bits of charOff+6094 (slot 2299)
  // - v7->v9:        slots 2992..2999, preserving charOff+7737 (slot 2991)
  for (let i = fromInfo.slotCount; i < toInfo.slotCount; i++) {
    writeItemBoxSlot(view, to, i, { id: 0, count: 0 });
  }

  // Relocate preserved presets 0..13 and zero padding tail before Item Pouch (charOff+10175)
  u8.set(presets14, base + toInfo.presetStart);
  u8.fill(0, base + tailStart, base + POUCH_START);

  // Strict readback verification
  for (let i = 0; i < fromInfo.slotCount; i++) {
    const after = readItemBoxSlot(view, to, i);
    if (after.id !== origSlots[i].id || after.count !== origSlots[i].count) {
      throw new Error(
        `migration verification failed: slot ${i} changed (${origSlots[i].id}x${origSlots[i].count} -> ${after.id}x${after.count})`,
      );
    }
  }
  for (let i = fromInfo.slotCount; i < toInfo.slotCount; i++) {
    const after = readItemBoxSlot(view, to, i);
    if (after.id !== 0 || after.count !== 0) {
      throw new Error(
        `migration verification failed: newly cleared slot ${i} not zero (${after.id}x${after.count})`,
      );
    }
  }
  for (let k = 0; k < presetBytes; k++) {
    if (u8[base + toInfo.presetStart + k] !== presets14[k]) {
      throw new Error(`migration verification failed: preset byte ${k} mismatch`);
    }
  }
  for (let off = tailStart; off < POUCH_START; off++) {
    if (u8[base + off] !== 0) {
      throw new Error(`migration verification failed: tail byte charOff+${off} is 0x${u8[base + off].toString(16)}, expected 0`);
    }
  }

  // Verify exact byte-level locality inside the hunter block
  const protectedBeforeEnd = from === "legacy" ? 6094 : 7738;
  for (let off = 0; off < protectedBeforeEnd; off++) {
    if (u8[base + off] !== blockBefore[off]) {
      throw new Error(`migration verification failed: protected byte charOff+${off} changed`);
    }
  }
  if (from === "legacy" && (u8[base + 6094] & 0x0f) !== (blockBefore[6094] & 0x0f)) {
    throw new Error("migration verification failed: slot 2299 low 4 bits at charOff+6094 changed");
  }
  for (let off = POUCH_START; off < BLOCK_SIZE; off++) {
    if (u8[base + off] !== blockBefore[off]) {
      throw new Error(`migration verification failed: post-pouch byte charOff+${off} changed`);
    }
  }

  return {
    from,
    to,
    name: beforeInspection.name,
    hr: beforeInspection.hr,
    playtime: beforeInspection.playtime,
    preservedSlots: fromInfo.slotCount,
    clearedSlots: toInfo.slotCount - fromInfo.slotCount,
    phantomBefore,
    oobBefore,
    id0Before,
    presetsRelocated: toInfo.presetCount,
    tailZeroedBytes: POUCH_START - tailStart,
    warnings: beforeInspection.warnings,
    beforeInspection,
  };
}

export function migrateSaveBuffer(inputBuf, slotSelOrOpts = "all", maybeOpts = {}) {
  let slotSel = "all";
  let opts = maybeOpts;
  if (slotSelOrOpts !== null && typeof slotSelOrOpts === "object") {
    opts = slotSelOrOpts;
    slotSel = opts.slot ?? opts.slotSel ?? "all";
  } else if (slotSelOrOpts !== undefined) {
    slotSel = slotSelOrOpts;
  }

  const slotFrom = opts.slotFrom && typeof opts.slotFrom === "object" ? opts.slotFrom : null;
  const from = opts.from ?? "legacy";
  const to = opts.to ?? "v9";
  const force = Boolean(opts.force);
  if (!slotFrom) {
    validateTransition(from, to);
  } else if (to !== "v7" && to !== "v9") {
    throw new RangeError(`unsupported --to layout "${String(to)}" (expected "v9" or "v7")`);
  }

  const orig = inputBuf instanceof Uint8Array
    ? new Uint8Array(inputBuf.buffer, inputBuf.byteOffset, inputBuf.byteLength)
    : new Uint8Array(inputBuf);
  const out = new Uint8Array(orig); // copy; never mutates caller buffer
  let container;
  if (out.length === SYSTEM_SIZE) container = openSystem(out);
  else if (out.length === HNT_SIZE) container = openHnt(out);
  else {
    throw new RangeError(
      `unsupported save size ${out.length} B (expected system ${SYSTEM_SIZE} B or .hnt ${HNT_SIZE} B)`,
    );
  }

  let indices;
  if (slotSel === "all") {
    indices = container.slots.map((s) => s.index);
  } else {
    const parsed = Number(slotSel);
    if (!Number.isInteger(parsed) || parsed < 0 || parsed >= container.slots.length) {
      throw new RangeError(`invalid --slot=${String(slotSel)} (expected 0..${container.slots.length - 1} or all)`);
    }
    indices = [parsed];
  }

  const reports = [];
  const skippedIndices = [];
  let migratedCount = 0;
  for (const idx of indices) {
    if (container.kind === "system" && out[0x28 + idx] === 0 && slotSel === "all") {
      reports.push({ slot: idx, skipped: true, reason: "slot-used flag 0" });
      skippedIndices.push(idx);
      continue;
    }
    const slotMode = slotFrom ? (slotFrom[idx] ?? slotFrom[String(idx)] ?? "skip") : from;
    if (slotMode === "skip") {
      reports.push({ slot: idx, skipped: true, reason: "skipped by per-slot selection" });
      skippedIndices.push(idx);
      continue;
    }
    validateTransition(slotMode, to);
    const view = hunterView(container, idx);
    const r = migrateHunterBlock(view, { from: slotMode, to, force, slotLabel: `slot ${idx}` });
    reports.push({ slot: idx, skipped: false, ...r });
    migratedCount++;
  }

  if (slotFrom && migratedCount === 0) {
    throw new Error("no active slots selected for migration (all slots are set to skip)");
  }

  // Verify every skipped slot remained byte-for-byte untouched
  for (const idx of skippedIndices) {
    const base = container.slots[idx].blockOff;
    for (let off = 0; off < BLOCK_SIZE; off++) {
      if (out[base + off] !== orig[base + off]) {
        throw new Error(`migration verification failed: skipped slot ${idx} changed at charOff+${off}`);
      }
    }
  }

  return { out, kind: container.kind, from: slotFrom ? "per-slot" : from, to, reports };
}

function bytesEqual(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function loadHtmlMigratorCore() {
  const htmlPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "migrate-save.html");
  if (!fs.existsSync(htmlPath)) return null;
  const html = fs.readFileSync(htmlPath, "utf8");
  const startMarker = "// === MIGRATOR_CORE_START ===";
  const endMarker = "// === MIGRATOR_CORE_END ===";
  const a = html.indexOf(startMarker);
  const b = html.indexOf(endMarker, a);
  if (a < 0 || b < 0) {
    throw new Error("tools/migrate-save.html is missing MIGRATOR_CORE_START / MIGRATOR_CORE_END markers");
  }
  const coreSrc = html.slice(a, b + endMarker.length);
  const ctx = vm.createContext({
    Uint8Array,
    TextDecoder,
    TextEncoder,
    RangeError,
    TypeError,
    Error,
    Number,
    Object,
    Array,
    Math,
  });
  return vm.runInContext(
    `${coreSrc}\n({ ITEM_BOX_LAYOUTS, inspectSaveBuffer, migrateSaveBuffer, checkMigrationGuard })`,
    ctx,
  );
}

function assertThrows(fn, matchRegex, label) {
  let threw = false;
  let err = null;
  try {
    fn();
  } catch (e) {
    threw = true;
    err = e;
  }
  if (!threw) throw new Error(`selftest expected error for [${label}], but succeeded`);
  if (matchRegex && !matchRegex.test(String(err.message))) {
    throw new Error(`selftest error mismatch for [${label}]: got "${err.message}", expected ${matchRegex}`);
  }
}

function runSelftest(samplePaths) {
  const htmlCore = loadHtmlMigratorCore();

  // 1. Build synthetic vanilla .hnt save with boundary slot 2299, 14 legacy presets, and outside sentinels
  const synLegacy = new Uint8Array(HNT_SIZE);
  const synView = hunterView(openHnt(synLegacy), 0);
  const enc = new TextEncoder();
  synLegacy.set(enc.encode("TestHunter"), 0);
  synLegacy[0x28] = 99;
  writeItemBoxSlot(synView, "legacy", 0, { id: 1, count: 99 });
  writeItemBoxSlot(synView, "legacy", 1, { id: 9, count: 50 });
  writeItemBoxSlot(synView, "legacy", 2299, { id: 1234, count: 77 });
  for (let p = 0; p < 14; p++) {
    const off = LEGACY.presetStart + p * ITEM_PRESET_RECORD_SIZE;
    synLegacy.set(enc.encode(`Set${p + 1}`), off);
    synLegacy.fill(0xa5 ^ p, off + ITEM_PRESET_NAME_SIZE, off + ITEM_PRESET_RECORD_SIZE);
  }
  synLegacy[POUCH_START] = 0x5a;
  synLegacy[25326] = 0xc3;

  // 1a. legacy -> v9
  const resL9 = migrateSaveBuffer(synLegacy, "all", { from: "legacy", to: "v9" });
  if (resL9.reports[0].phantomBefore === 0) {
    throw new Error("selftest must-fail violated: expected phantom slots before legacy->v9");
  }
  if (resL9.out[POUCH_START] !== 0x5a || resL9.out[25326] !== 0xc3) {
    throw new Error("selftest failed: legacy->v9 touched bytes outside item-box/preset region");
  }
  const v9View = hunterView(openHnt(resL9.out), 0);
  const s2299 = readItemBoxSlot(v9View, "v9", 2299);
  if (s2299.id !== 1234 || s2299.count !== 77) {
    throw new Error(`selftest failed: legacy->v9 corrupted boundary slot 2299 (${s2299.id}x${s2299.count})`);
  }
  const inspV9 = inspectSaveBuffer(resL9.out).slots[0];
  if (inspV9.detectedLayout !== "v9" || inspV9.presets.v9.validNames !== 14) {
    throw new Error(`selftest failed: expected detectedLayout=v9 (14 presets), got ${inspV9.detectedLayout} (${inspV9.presets.v9.validNames})`);
  }

  // 1b. legacy -> v7
  const resL7 = migrateSaveBuffer(synLegacy, "all", { from: "legacy", to: "v7" });
  const inspV7 = inspectSaveBuffer(resL7.out).slots[0];
  if (inspV7.detectedLayout !== "v7" || inspV7.presets.v7.validNames !== 14) {
    throw new Error(`selftest failed: expected detectedLayout=v7 (14 presets), got ${inspV7.detectedLayout} (${inspV7.presets.v7.validNames})`);
  }

  // 1c. Commutativity: (legacy -> v7) -> v9 MUST be byte-for-byte identical to direct (legacy -> v9)!
  const res7to9Clean = migrateSaveBuffer(resL7.out, "all", { from: "v7", to: "v9" });
  if (!bytesEqual(res7to9Clean.out, resL9.out)) {
    throw new Error("selftest failed: (legacy->v7)->v9 output differs from direct legacy->v9");
  }

  // 1d. v7 -> v9 with real items in Pages 24..30 including boundary slot 2991 (charOff+7737)
  const synV7 = new Uint8Array(resL7.out);
  const synV7View = hunterView(openHnt(synV7), 0);
  writeItemBoxSlot(synV7View, "v7", 2300, { id: 55, count: 12 });
  writeItemBoxSlot(synV7View, "v7", 2991, { id: 2990, count: 99 });
  const res7to9 = migrateSaveBuffer(synV7, "all", { from: "v7", to: "v9" });
  const v9From7View = hunterView(openHnt(res7to9.out), 0);
  const s2300 = readItemBoxSlot(v9From7View, "v9", 2300);
  const s2991 = readItemBoxSlot(v9From7View, "v9", 2991);
  if (s2300.id !== 55 || s2300.count !== 12 || s2991.id !== 2990 || s2991.count !== 99) {
    throw new Error(`selftest failed: v7->v9 corrupted pages 24..30 boundary (${s2300.id}x${s2300.count}, ${s2991.id}x${s2991.count})`);
  }
  for (let i = 2992; i < 3000; i++) {
    const sl = readItemBoxSlot(v9From7View, "v9", i);
    if (sl.id !== 0 || sl.count !== 0) throw new Error(`selftest failed: v7->v9 did not clear slot ${i}`);
  }
  // Verify presets moved +19 B cleanly despite overlap
  for (let p = 0; p < 14; p++) {
    const srcOff = V7.presetStart + p * ITEM_PRESET_RECORD_SIZE;
    const dstOff = V9.presetStart + p * ITEM_PRESET_RECORD_SIZE;
    for (let k = 0; k < ITEM_PRESET_RECORD_SIZE; k++) {
      if (res7to9.out[dstOff + k] !== synV7[srcOff + k]) {
        throw new Error(`selftest failed: v7->v9 preset ${p} byte ${k} mismatch`);
      }
    }
  }

  // 1e. Positive-control anti-double-migration rejections (MUST fail without --force!)
  assertThrows(
    () => migrateSaveBuffer(resL9.out, "all", { from: "legacy", to: "v9" }),
    /already appears to be a V9/,
    "legacy->v9 on V9 save",
  );
  assertThrows(
    () => migrateSaveBuffer(synV7, "all", { from: "legacy", to: "v9" }),
    /appears to be a V7\/V8/,
    "legacy->v9 on V7 save",
  );
  assertThrows(
    () => migrateSaveBuffer(resL9.out, "all", { from: "v7", to: "v9" }),
    /already appears to be a V9/,
    "v7->v9 on V9 save",
  );
  assertThrows(
    () => migrateSaveBuffer(synLegacy, "all", { from: "v7", to: "v9" }),
    /appears to be a vanilla legacy/,
    "v7->v9 on legacy save",
  );

  // 1f. Ghost/OOB warning check on slots 0..2299
  const synGhost = new Uint8Array(synLegacy);
  // Write raw ghost slot (id=0, count=5) at slot 10 (bit 190 -> byte 23 shift 6 -> count bits at bit 202 = byte 25 shift 2)
  const bit10 = 10 * 19;
  const gOff = ITEM_BOX_BASE + (bit10 >>> 3);
  const gShift = bit10 & 7;
  const gWord = (5 << 12) << gShift;
  for (let b = 0; b < 4; b++) synGhost[gOff + b] |= (gWord >>> (b * 8)) & 0xff;
  const ghostInsp = inspectSaveBuffer(synGhost).slots[0];
  if (ghostInsp.slots.ghost2300 < 1 || ghostInsp.warnings.length === 0) {
    throw new Error("selftest failed: expected ghost slot warning in slots 0..2299");
  }

  // 1g. Zero-named-preset V7/V9 guard tests (Major-2 regression)
  // Case A: 0 named presets + clean real items in Pages 24..30 (slot 2500 & 2991) -> legacy->v9 MUST block, v7->v9 MUST preserve!
  const synUnnamedV7 = new Uint8Array(HNT_SIZE);
  const uv7View = hunterView(openHnt(synUnnamedV7), 0);
  synUnnamedV7.set(enc.encode("NoPresetV7"), 0);
  synUnnamedV7[0x28] = 50;
  writeItemBoxSlot(uv7View, "v7", 0, { id: 1, count: 10 });
  writeItemBoxSlot(uv7View, "v7", 2500, { id: 500, count: 42 });
  writeItemBoxSlot(uv7View, "v7", 2991, { id: 999, count: 99 });
  assertThrows(
    () => migrateSaveBuffer(synUnnamedV7, "all", { from: "legacy", to: "v9" }),
    /Pages 24\.\.30/,
    "unnamed V7 with P24..30 items blocked on legacy->v9",
  );
  const uv7To9 = migrateSaveBuffer(synUnnamedV7, "all", { from: "v7", to: "v9" });
  const uv7To9View = hunterView(openHnt(uv7To9.out), 0);
  const uv2500 = readItemBoxSlot(uv7To9View, "v9", 2500);
  const uv2991 = readItemBoxSlot(uv7To9View, "v9", 2991);
  if (uv2500.id !== 500 || uv2500.count !== 42 || uv2991.id !== 999 || uv2991.count !== 99) {
    throw new Error("selftest failed: unnamed V7 -> V9 corrupted P24..30 items");
  }

  // Case B: 0 named presets + clean item in Page 30 tail (slot 2995) -> BOTH legacy->v9 and v7->v9 MUST block!
  const synUnnamedV9 = new Uint8Array(uv7To9.out);
  writeItemBoxSlot(hunterView(openHnt(synUnnamedV9), 0), "v9", 2995, { id: 777, count: 10 });
  assertThrows(
    () => migrateSaveBuffer(synUnnamedV9, "all", { from: "legacy", to: "v9" }),
    /2992\.\.2999/,
    "unnamed V9 with slot 2995 blocked on legacy->v9",
  );
  assertThrows(
    () => migrateSaveBuffer(synUnnamedV9, "all", { from: "v7", to: "v9" }),
    /2992\.\.2999/,
    "unnamed V9 with slot 2995 blocked on v7->v9",
  );

  // Case C: 0 named presets + empty slots 2300..2999 + non-zero preset body at v7@7738+42 -> legacy->v9 MUST block, v7->v9 preserves body!
  const synR2WipedV7 = new Uint8Array(HNT_SIZE);
  synR2WipedV7.set(enc.encode("R2Wiped"), 0);
  synR2WipedV7[V7.presetStart + ITEM_PRESET_NAME_SIZE] = 0x33;
  assertThrows(
    () => migrateSaveBuffer(synR2WipedV7, "all", { from: "legacy", to: "v9" }),
    /non-zero preset bytes/,
    "R2-wiped V7 preset body blocked on legacy->v9",
  );
  const r2Mig = migrateSaveBuffer(synR2WipedV7, "all", { from: "v7", to: "v9" });
  if (r2Mig.out[V9.presetStart + ITEM_PRESET_NAME_SIZE] !== 0x33) {
    throw new Error("selftest failed: R2-wiped V7 -> V9 lost preset body byte");
  }

  // Case D: Brand-new empty vanilla save (0 presets, 0 items in 2300..2999, 0 preset bodies) -> legacy->v9 MUST pass!
  const synEmptyLegacy = new Uint8Array(HNT_SIZE);
  synEmptyLegacy.set(enc.encode("FreshHunter"), 0);
  writeItemBoxSlot(hunterView(openHnt(synEmptyLegacy), 0), "legacy", 0, { id: 1, count: 5 });
  const freshMig = migrateSaveBuffer(synEmptyLegacy, "all", { from: "legacy", to: "v9" });
  const freshS0 = readItemBoxSlot(hunterView(openHnt(freshMig.out), 0), "v9", 0);
  if (freshS0.id !== 1 || freshS0.count !== 5) {
    throw new Error("selftest failed: empty vanilla save legacy->v9 failed");
  }

  // Case E: Ambiguous dual-offset presets (e.g. unmigrated legacy presets@6095 + V7 presets@7738) -> BOTH legacy->v9 and v7->v9 MUST block!
  const synAmbiguous = new Uint8Array(synLegacy);
  for (let p = 0; p < 5; p++) {
    const v7Off = V7.presetStart + p * ITEM_PRESET_RECORD_SIZE;
    synAmbiguous.fill(0, v7Off, v7Off + ITEM_PRESET_NAME_SIZE);
    synAmbiguous.set(enc.encode(`V7Set${p + 1}`), v7Off);
  }
  const ambInsp = inspectSaveBuffer(synAmbiguous).slots[0];
  if (ambInsp.detectedLayout !== "ambiguous") {
    throw new Error(`selftest failed: expected ambiguous layout, got ${ambInsp.detectedLayout}`);
  }
  assertThrows(
    () => migrateSaveBuffer(synAmbiguous, "all", { from: "legacy", to: "v9" }),
    /multiple offsets/,
    "ambiguous dual-offset presets blocked on legacy->v9",
  );
  assertThrows(
    () => migrateSaveBuffer(synAmbiguous, "all", { from: "v7", to: "v9" }),
    /multiple offsets/,
    "ambiguous dual-offset presets blocked on v7->v9",
  );
  assertThrows(
    () => parseSlotFromArg(":v7"),
    /invalid slot index/,
    "parseSlotFromArg rejects empty slot prefix ':v7'",
  );

  // 1h. Mixed-layout multi-slot system container test (Major-3 regression): Slot 0 = V7, Slot 1 = Legacy, Slot 2 = Inactive
  const synMixedSys = new Uint8Array(SYSTEM_SIZE);
  const recStride = 0x24 + BLOCK_SIZE;
  const base0 = 0x18cc9c;
  for (let s = 0; s < 3; s++) {
    const recOff = base0 + s * recStride - 0x24;
    synMixedSys[0x34 + s * 4] = recOff & 0xff;
    synMixedSys[0x34 + s * 4 + 1] = (recOff >>> 8) & 0xff;
    synMixedSys[0x34 + s * 4 + 2] = (recOff >>> 16) & 0xff;
    synMixedSys[0x34 + s * 4 + 3] = (recOff >>> 24) & 0xff;
  }
  synMixedSys[0x28 + 0] = 1;
  synMixedSys[0x28 + 1] = 1;
  synMixedSys[0x28 + 2] = 0;
  synMixedSys.set(synV7, base0);
  synMixedSys.set(synLegacy, base0 + recStride);
  synMixedSys[base0 + 2 * recStride + 77] = 0xee; // sentinel in inactive slot 2
  assertThrows(
    () => migrateSaveBuffer(synMixedSys, "all", { from: "legacy", to: "v9" }),
    /V7\/V8/,
    "mixed system blocked on uniform legacy->v9",
  );
  assertThrows(
    () => migrateSaveBuffer(synMixedSys, "all", { from: "v7", to: "v9" }),
    /vanilla legacy/,
    "mixed system blocked on uniform v7->v9",
  );
  const mixedRes = migrateSaveBuffer(synMixedSys, "all", {
    slotFrom: { 0: "v7", 1: "legacy", 2: "skip" },
    to: "v9",
  });
  const mixedCont = openSystem(mixedRes.out);
  const m0_2991 = readItemBoxSlot(hunterView(mixedCont, 0), "v9", 2991);
  const m1_2299 = readItemBoxSlot(hunterView(mixedCont, 1), "v9", 2299);
  if (m0_2991.id !== 2990 || m0_2991.count !== 99 || m1_2299.id !== 1234 || m1_2299.count !== 77) {
    throw new Error("selftest failed: per-slot mixed migration corrupted slot 0 or slot 1");
  }
  if (mixedRes.out[base0 + 2 * recStride + 77] !== 0xee) {
    throw new Error("selftest failed: per-slot mixed migration touched inactive slot 2");
  }
  const mixedInsp = inspectSaveBuffer(mixedRes.out);
  if (mixedInsp.slots[0].detectedLayout !== "v9" || mixedInsp.slots[1].detectedLayout !== "v9") {
    throw new Error("selftest failed: per-slot mixed migration did not yield V9 on both active slots");
  }

  // Also test per-slot skipping an already-V9 slot while migrating a legacy slot
  const synV9PlusLegacy = new Uint8Array(synMixedSys);
  synV9PlusLegacy.set(resL9.out, base0);
  const skipV9Res = migrateSaveBuffer(synV9PlusLegacy, "all", {
    slotFrom: { 0: "skip", 1: "legacy", 2: "skip" },
    to: "v9",
  });
  if (!bytesEqual(skipV9Res.out.subarray(base0, base0 + BLOCK_SIZE), resL9.out)) {
    throw new Error("selftest failed: skipped V9 slot changed bytes");
  }

  console.log(
    `SELFTEST synthetic PASS: legacy->v9 (phantom=${resL9.reports[0].phantomBefore}->0, slot2299=${s2299.id}x${s2299.count}), ` +
      `legacy->v7, v7->v9 (slot2991=${s2991.id}x${s2991.count}, overlap presets14 OK), commutativity exact, ` +
      `double-migration + 0-preset V7/V9 guards OK, per-slot mixed system migration OK, ghost warning OK`,
  );

  // 1i. Cross-check tools/migrate-save.html core engine byte-for-byte against CLI
  if (htmlCore) {
    const htmlL9 = htmlCore.migrateSaveBuffer(synLegacy, "all", { from: "legacy", to: "v9" });
    const htmlL7 = htmlCore.migrateSaveBuffer(synLegacy, "all", { from: "legacy", to: "v7" });
    const html79 = htmlCore.migrateSaveBuffer(synV7, "all", { from: "v7", to: "v9" });
    const htmlMixed = htmlCore.migrateSaveBuffer(synMixedSys, "all", {
      slotFrom: { 0: "v7", 1: "legacy", 2: "skip" },
      to: "v9",
    });
    if (!bytesEqual(htmlL9.out, resL9.out)) throw new Error("HTML parity failed on synthetic legacy->v9");
    if (!bytesEqual(htmlL7.out, resL7.out)) throw new Error("HTML parity failed on synthetic legacy->v7");
    if (!bytesEqual(html79.out, res7to9.out)) throw new Error("HTML parity failed on synthetic v7->v9");
    if (!bytesEqual(htmlMixed.out, mixedRes.out)) throw new Error("HTML parity failed on synthetic per-slot mixed system");
    assertThrows(
      () => htmlCore.migrateSaveBuffer(resL9.out, "all", { from: "legacy", to: "v9" }),
      /V9/,
      "HTML legacy->v9 on V9 save",
    );
    assertThrows(
      () => htmlCore.migrateSaveBuffer(synV7, "all", { from: "legacy", to: "v9" }),
      /V7\/V8/,
      "HTML legacy->v9 on V7 save",
    );
    assertThrows(
      () => htmlCore.migrateSaveBuffer(synUnnamedV7, "all", { from: "legacy", to: "v9" }),
      /Pages 24\.\.30/,
      "HTML unnamed V7 blocked on legacy->v9",
    );
    assertThrows(
      () => htmlCore.migrateSaveBuffer(synUnnamedV9, "all", { from: "v7", to: "v9" }),
      /2992\.\.2999/,
      "HTML unnamed V9 blocked on v7->v9",
    );
    assertThrows(
      () => htmlCore.migrateSaveBuffer(synAmbiguous, "all", { from: "legacy", to: "v9" }),
      /multiple offsets/,
      "HTML ambiguous presets blocked on legacy->v9",
    );
    assertThrows(
      () => htmlCore.migrateSaveBuffer(synAmbiguous, "all", { from: "v7", to: "v9" }),
      /multiple offsets/,
      "HTML ambiguous presets blocked on v7->v9",
    );
    console.log("SELFTEST HTML parity PASS: tools/migrate-save.html core matches CLI byte-for-byte on legacy->v9, legacy->v7, v7->v9, per-slot mixed, 0-preset & ambiguous guards");
  }

  // 2. Optional real save samples (strictly read-only in memory!)
  for (const samplePath of samplePaths) {
    if (!samplePath || !fs.existsSync(samplePath)) continue;
    const raw = fs.readFileSync(samplePath);
    const label = path.basename(samplePath);
    const insp = inspectSaveBuffer(raw);
    const activeSlots = insp.slots.filter((s) => s.active);
    const layouts = new Set(activeSlots.map((s) => s.detectedLayout));
    if (layouts.size === 1 && layouts.has("legacy")) {
      const rV9 = migrateSaveBuffer(raw, "all", { from: "legacy", to: "v9" });
      const rV7 = migrateSaveBuffer(raw, "all", { from: "legacy", to: "v7" });
      const rTwoStep = migrateSaveBuffer(rV7.out, "all", { from: "v7", to: "v9" });
      if (!bytesEqual(rV9.out, rTwoStep.out)) {
        throw new Error(`selftest real[${label}]: (legacy->v7)->v9 != legacy->v9`);
      }
      assertThrows(
        () => migrateSaveBuffer(rV9.out, "all", { from: "legacy", to: "v9" }),
        /already appears to be a V9/,
        `real[${label}] double legacy->v9`,
      );
      if (htmlCore) {
        const htmlOut = htmlCore.migrateSaveBuffer(raw, "all", { from: "legacy", to: "v9" });
        if (!bytesEqual(htmlOut.out, rV9.out)) {
          throw new Error(`selftest real[${label}]: HTML parity mismatch on legacy->v9`);
        }
      }
      for (const r of rV9.reports) {
        if (r.skipped) continue;
        console.log(
          `SELFTEST real[${label} slot ${r.slot}] legacy->v9 PASS: hunter="${r.name}" HR=${r.hr}, ` +
            `phantomBefore=${r.phantomBefore} (oob=${r.oobBefore}, id0=${r.id0Before}) -> 0, ` +
            `presetsRelocated=${r.presetsRelocated}, commutativity+HTML parity exact`,
        );
      }
    } else if (layouts.size === 1 && layouts.has("v7")) {
      assertThrows(
        () => migrateSaveBuffer(raw, "all", { from: "legacy", to: "v9" }),
        /appears to be a V7\/V8/,
        `real[${label}] legacy->v9 rejected on V7`,
      );
      const r79 = migrateSaveBuffer(raw, "all", { from: "v7", to: "v9" });
      assertThrows(
        () => migrateSaveBuffer(r79.out, "all", { from: "v7", to: "v9" }),
        /already appears to be a V9/,
        `real[${label}] double v7->v9`,
      );
      if (htmlCore) {
        const htmlOut = htmlCore.migrateSaveBuffer(raw, "all", { from: "v7", to: "v9" });
        if (!bytesEqual(htmlOut.out, r79.out)) {
          throw new Error(`selftest real[${label}]: HTML parity mismatch on v7->v9`);
        }
      }
      for (const r of r79.reports) {
        if (r.skipped) continue;
        console.log(
          `SELFTEST real[${label} slot ${r.slot}] v7->v9 PASS: hunter="${r.name}" HR=${r.hr}, ` +
            `cleared2992_2999=${r.phantomBefore}->0, presetsRelocated=${r.presetsRelocated}, ` +
            `warnings=${r.warnings.length}, guard+HTML parity exact`,
        );
      }
    } else {
      console.log(
        `SELFTEST real[${label}] INSPECTED: layouts=${[...layouts].join(",")}, activeSlots=${activeSlots.length}`,
      );
    }
  }
}

function formatPlaytime(sec) {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  return `${h}h${String(m).padStart(2, "0")}m${String(s).padStart(2, "0")}s`;
}

function printInspection(filePath, insp) {
  console.log(`INSPECT ${filePath} (${insp.kind}, ${insp.byteLength} B)`);
  for (const s of insp.slots) {
    const flagStr = s.usedFlag === null ? "hnt" : `flag=${s.usedFlag}`;
    console.log(
      `  slot ${s.slot} [${flagStr}] name=${JSON.stringify(s.name)} HR=${s.hr} time=${formatPlaytime(s.playtime)} ` +
        `layout=${s.detectedLayout} box0..2299=${s.slots.used2300} (ghost=${s.slots.ghost2300},oob=${s.slots.oob2300},zero=${s.slots.zeroCount2300}) ` +
        `box2300..2991=${s.slots.used2300_2991} box2992..2999=${s.slots.used2992_2999} ` +
        `presets(L=${s.presets.legacy.validNames}/24,V7=${s.presets.v7.validNames}/14,V9=${s.presets.v9.validNames}/14)`,
    );
    for (const w of s.warnings) console.log(`    WARNING: ${w}`);
  }
}

function parseSlotFromArg(rawSpec) {
  const map = {};
  for (const part of rawSpec.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf(":");
    if (eq < 0) throw new RangeError(`invalid --slot-from entry "${trimmed}" (expected <slotIndex>:<legacy|v7|skip>)`);
    const idxStr = trimmed.slice(0, eq).trim();
    const mode = trimmed.slice(eq + 1).trim();
    if (!/^[0-2]$/.test(idxStr)) {
      throw new RangeError(`invalid slot index in --slot-from: "${trimmed}" (expected 0..2)`);
    }
    const idx = Number(idxStr);
    if (mode !== "legacy" && mode !== "v7" && mode !== "skip") {
      throw new RangeError(`invalid layout in --slot-from: "${trimmed}" (expected legacy, v7, or skip)`);
    }
    if (Object.prototype.hasOwnProperty.call(map, idx)) {
      throw new RangeError(`duplicate slot ${idx} in --slot-from`);
    }
    map[idx] = mode;
  }
  if (Object.keys(map).length === 0) {
    throw new RangeError("empty --slot-from specification");
  }
  return map;
}

function runCli() {
  const args = process.argv.slice(2);
  if (args.includes("--selftest")) {
    const samples = args.filter((a) => !a.startsWith("--"));
    runSelftest(samples);
    process.exit(0);
  }
  if (args.includes("--inspect")) {
    const target = args.find((a) => !a.startsWith("--"));
    if (!target) {
      console.error("usage: node tools/migrate-save-v7.mjs --inspect <input-system-or-hnt>");
      process.exit(2);
    }
    const raw = fs.readFileSync(target);
    printInspection(target, inspectSaveBuffer(raw));
    process.exit(0);
  }

  const outIdx = args.indexOf("--out");
  const outPath = outIdx >= 0 ? args[outIdx + 1] : null;
  const fromArg = args.find((a) => a.startsWith("--from="));
  const slotFromArg = args.find((a) => a.startsWith("--slot-from="));
  const toArg = args.find((a) => a.startsWith("--to="));
  const slotArg = args.find((a) => a.startsWith("--slot="));
  if (fromArg && slotFromArg) {
    console.error("ERROR: pass either --from=<legacy|v7> or --slot-from=<0:v7,1:legacy,...>, not both");
    process.exit(2);
  }
  const from = fromArg ? fromArg.slice("--from=".length) : "legacy";
  const slotFrom = slotFromArg ? parseSlotFromArg(slotFromArg.slice("--slot-from=".length)) : null;
  const to = toArg ? toArg.slice("--to=".length) : "v9";
  const slotSel = slotArg ? slotArg.slice("--slot=".length) : "all";
  const force = args.includes("--force");
  const inPath = args.find((a, i) => !a.startsWith("--") && i !== outIdx + 1);

  if (!inPath || !outPath) {
    console.error(
      "usage: node tools/migrate-save-v7.mjs <input-system-or-hnt> --out <output-path> [--from=legacy|v7] [--to=v9|v7] [--slot=0|1|2|all] [--force]",
    );
    console.error(
      "       node tools/migrate-save-v7.mjs <mixed-system> --out <output-path> --slot-from=0:v7,1:legacy,2:skip [--to=v9|v7] [--force]",
    );
    console.error("       node tools/migrate-save-v7.mjs --inspect <input-system-or-hnt>");
    console.error("       node tools/migrate-save-v7.mjs --selftest [sample-path ...]");
    process.exit(2);
  }
  if (path.resolve(inPath) === path.resolve(outPath) && !force) {
    console.error(
      "refusing to overwrite input in-place without --force; pass a different --out path and keep a backup",
    );
    process.exit(2);
  }

  const inputBuf = fs.readFileSync(inPath);
  const { out, kind, reports } = migrateSaveBuffer(inputBuf, slotSel, { from, slotFrom, to, force });
  fs.writeFileSync(outPath, out);
  console.log(`MIGRATED ${kind} (${out.length} B) [${slotFrom ? "per-slot" : from} -> ${to}] -> ${outPath}`);
  for (const r of reports) {
    if (r.skipped) {
      console.log(`  slot ${r.slot}: skipped (${r.reason})`);
    } else {
      console.log(
        `  slot ${r.slot} [${r.from} -> ${r.to}] ("${r.name}", HR ${r.hr}): preserved ${r.preservedSlots} slots, ` +
          `cleared ${r.phantomBefore} non-zero entries across ${r.clearedSlots} new slots (oob=${r.oobBefore}, id0=${r.id0Before}), ` +
          `relocated ${r.presetsRelocated} item presets, zeroed ${r.tailZeroedBytes} B tail`,
      );
      for (const w of r.warnings) {
        console.warn(`  WARNING [slot ${r.slot}]: ${w}`);
      }
    }
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    runCli();
  } catch (error) {
    console.error(`ERROR: ${error.message}`);
    process.exit(1);
  }
}
