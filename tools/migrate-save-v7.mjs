#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Losslessly migrate MHGU Switch `system` (5,159,100 B) or `.hnt` (1,177,760 B) saves
// between item-box layouts:
//   - legacy -> v9 (default): 2300 slots / 24 presets (@6095) -> 3000 slots / 14 presets (@7757) + 38 B zero tail (drops vanilla presets 15..24)
//   - v7     -> v9          : 2992 slots / 14 presets (@7738) -> 3000 slots / 14 presets (@7757) + 38 B zero tail
//   - legacy -> v7          : 2300 slots / 24 presets (@6095) -> 2992 slots / 14 presets (@7738) + 57 B zero tail (drops vanilla presets 15..24)
//   - v9/v7  -> legacy      : 3000/2992 -> 2300 slots / 14 presets (@6095) + 1700 B zeroed presets 15..24 (STRICTLY when Pages 24..30 are empty)
//
// Usage:
//   node tools/migrate-save-v7.mjs <input-system-or-hnt> --out <output-path> [--from=legacy|v7|v9] [--to=v9|v7|legacy] [--slot=0|1|2|all] [--accept-preset-loss] [--force]
//   node tools/migrate-save-v7.mjs <mixed-system> --out <output-path> --slot-from=0:v7,1:legacy,2:skip [--to=v9|v7|legacy] [--accept-preset-loss] [--force]
//   node tools/migrate-save-v7.mjs --inspect <input-system-or-hnt>
//   node tools/migrate-save-v7.mjs --selftest [sample-path ...]

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { execFileSync } from "node:child_process";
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
    legacyDropped15_24: detectPresetsAt(u8, base, LEGACY.presetStart + 14 * ITEM_PRESET_RECORD_SIZE, 10),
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

  const v9TailStart = V9.presetStart + V9.presetCount * ITEM_PRESET_RECORD_SIZE; // 10137
  let v9TailNonZeroBytes = 0;
  for (let off = v9TailStart; off < POUCH_START; off += 1) {
    if (u8[base + off] !== 0) v9TailNonZeroBytes += 1;
  }

  const possibleVanillaTouchedV9 =
    (presets.legacy.validNames === 0 &&
      presets.v9.validNames > 0 &&
      (v9TailNonZeroBytes > 0 || range2300.invalid > 0 || range2992.invalid > 0)) ||
    (detectedLayout === "unknown" &&
      (presets.legacy.nonZeroRecords > 0 || presets.v9.nonZeroRecords > 0) &&
      (range2300.invalid > 0 || range2992.invalid > 0 || v9TailNonZeroBytes > 0));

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
  if (possibleVanillaTouchedV9) {
    warnings.push(
      `DANGER: Possible vanilla-touched or damaged V9 save detected (v9TailNonZero=${v9TailNonZeroBytes}/38 B, ` +
        `invalid2300..2991=${range2300.invalid}, invalid2992..2999=${range2992.invalid}). ` +
        "If this V9 save was opened or modified without the matching V9 patch enabled, migration or downgrade CANNOT guarantee repair — " +
        "ONLY your original pre-migration vanilla backup guarantees full recovery.",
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
    v9TailNonZeroBytes,
    possibleVanillaTouchedV9,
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
  if (from !== "legacy" && from !== "v7" && from !== "v9") {
    throw new RangeError(`unsupported --from layout "${String(from)}" (expected "legacy", "v7", or "v9")`);
  }
  if (to !== "v7" && to !== "v9" && to !== "legacy") {
    throw new RangeError(`unsupported --to layout "${String(to)}" (expected "v9", "v7", or "legacy")`);
  }
  const fromInfo = itemBoxInfo(from);
  const toInfo = itemBoxInfo(to);
  const isUpgrade =
    (from === "legacy" && (to === "v9" || to === "v7")) ||
    (from === "v7" && to === "v9");
  const isDowngrade = (from === "v9" || from === "v7") && to === "legacy";
  if (!isUpgrade && !isDowngrade) {
    throw new RangeError(
      `unsupported migration direction ${from} -> ${to} (supported: legacy->v9, v7->v9, legacy->v7, v9->legacy, v7->legacy)`,
    );
  }
  return { fromInfo, toInfo, isDowngrade };
}

export function checkMigrationGuard(inspection, from, to, slotLabel = "hunter") {
  const p = inspection.presets;
  const s = inspection.slots;
  const hasClean2300_2991 =
    s.used2300_2991 > 0 && s.ghost2300_2991 === 0 && s.oob2300_2991 === 0 && s.zeroCount2300_2991 === 0;
  const hasClean2992_2999 =
    s.used2992_2999 > 0 && s.ghost2992_2999 === 0 && s.oob2992_2999 === 0 && s.zeroCount2992_2999 === 0;
  if (to === "legacy") {
    if (from === "v9" && p.v9.validNames === 0 && p.v7.validNames === 0 && p.legacy.validNames > 0) {
      return {
        blocked: true,
        nonOverridable: true,
        suggestedFrom: null,
        reason:
          `${slotLabel}: already appears to be a vanilla legacy (2300-slot) save ` +
          `(legacy@6095 has ${p.legacy.validNames} valid presets, v9@7757 has 0). Refusing v9 -> legacy to avoid overwriting legacy presets with zeros.`,
      };
    }
    if (from === "v7" && p.v7.validNames === 0 && p.v9.validNames === 0 && p.legacy.validNames > 0) {
      return {
        blocked: true,
        nonOverridable: true,
        suggestedFrom: null,
        reason:
          `${slotLabel}: already appears to be a vanilla legacy (2300-slot) save ` +
          `(legacy@6095 has ${p.legacy.validNames} valid presets, v7@7738 has 0). Refusing v7 -> legacy to avoid overwriting legacy presets with zeros.`,
      };
    }
    const extraUsed = from === "v9" ? (s.used2300_2991 + s.used2992_2999) : s.used2300_2991;
    if (extraUsed > 0) {
      return {
        blocked: true,
        nonOverridable: true,
        suggestedFrom: null,
        reason:
          `${slotLabel}: cannot downgrade ${from} -> legacy while Pages 24..30 still hold ${extraUsed} non-empty slot(s) ` +
          `(2300..2991=${s.used2300_2991}, 2992..2999=${s.used2992_2999}). ` +
          "Empty Pages 24..30 in-game first (or restore your original vanilla backup); downgrading with items in Pages 24..30 is unconditionally blocked to prevent data loss.",
      };
    }
    if (from === "v7" && p.v7.validNames === 0 && hasClean2992_2999) {
      return {
        blocked: true,
        nonOverridable: true,
        suggestedFrom: "v9",
        reason:
          `${slotLabel}: cannot downgrade v7 -> legacy because Pages 24..30 slots 2992..2999 hold ${s.used2992_2999} valid item(s) with 0 V7 presets (looks like a 0-preset V9 save). ` +
          "Empty Pages 24..30 in-game first (or restore your original vanilla backup).",
      };
    }
  }
  if (inspection.detectedLayout === "ambiguous") {
    return {
      blocked: true,
      nonOverridable: false,
      suggestedFrom: null,
      reason:
        `${slotLabel}: valid UTF-8 preset names exist at multiple offsets ` +
        `(legacy@6095=${p.legacy.validNames}, v7@7738=${p.v7.validNames}, v9@7757=${p.v9.validNames}). ` +
        "Refusing automatic migration to avoid overwriting the wrong preset table; " +
        "inspect your save or pass --force only after confirming which layout to keep.",
    };
  }
  if (to === "legacy") {
    if (from === "v9" && p.v9.validNames === 0 && p.v7.validNames > 0) {
      return {
        blocked: true,
        nonOverridable: false,
        suggestedFrom: "v7",
        reason:
          `${slotLabel}: appears to be a V7/V8 (2992-slot) save ` +
          `(v7@7738 has ${p.v7.validNames} valid presets, v9@7757 has 0). Use --from=v7 --to=legacy instead.`,
      };
    }
    if (from === "v7" && p.v7.validNames === 0 && p.v9.validNames > 0) {
      return {
        blocked: true,
        nonOverridable: false,
        suggestedFrom: "v9",
        reason:
          `${slotLabel}: appears to be a V9 (3000-slot) save ` +
          `(v9@7757 has ${p.v9.validNames} valid presets, v7@7738 has 0). Use --from=v9 --to=legacy instead.`,
      };
    }
    return { blocked: false, nonOverridable: false, suggestedFrom: null, reason: null };
  }

  if (from === "legacy") {
    if (p.legacy.validNames === 0 && p.v9.validNames > 0) {
      return {
        blocked: true,
        nonOverridable: false,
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
        nonOverridable: false,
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
        nonOverridable: false,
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
        nonOverridable: false,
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
        nonOverridable: false,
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
        nonOverridable: false,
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
        nonOverridable: false,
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
        nonOverridable: false,
        suggestedFrom: null,
        reason:
          `${slotLabel}: v7@7738 has 0 valid presets, but slots 2992..2999 hold ` +
          `${s.used2992_2999} valid item(s) with 0 invalid entries — likely already a V9 (3000-slot) save with unnamed presets. ` +
          "Refusing --from=v7 to prevent wiping slots 2992..2999 and shifting presets by +19 B (or pass --force to override).",
      };
    }
  }
  return { blocked: false, nonOverridable: false, suggestedFrom: null, reason: null };
}

export function migrateHunterBlock(view, options = {}) {
  const from = options.from ?? "legacy";
  const to = options.to ?? "v9";
  const force = Boolean(options.force);
  const acceptPresetLoss = Boolean(options.acceptPresetLoss);
  const requirePresetLossConfirm = options.requirePresetLossConfirm !== false;
  const slotLabel = options.slotLabel ?? "hunter";

  const { fromInfo, toInfo, isDowngrade } = validateTransition(from, to);
  const u8 = view.u8;
  const base = view.base;

  const beforeInspection = inspectHunterBlock(view);
  const guard = checkMigrationGuard(beforeInspection, from, to, slotLabel);
  if (guard.blocked && (guard.nonOverridable || !force)) {
    throw new Error(guard.reason);
  }

  const blockBefore = new Uint8Array(u8.subarray(base, base + BLOCK_SIZE));

  // Downgrade path (v9/v7 -> legacy): strictly requires Pages 24..30 to be 100% empty (fail-closed even with --force!)
  if (isDowngrade) {
    let nonEmptyExtra = 0;
    for (let i = LEGACY.slotCount; i < fromInfo.slotCount; i++) {
      const s = readItemBoxSlot(view, from, i);
      if (s.id !== 0 || s.count !== 0) nonEmptyExtra++;
    }
    if (nonEmptyExtra > 0) {
      throw new Error(
        `${slotLabel}: refusing ${from} -> legacy downgrade because ${nonEmptyExtra} slot(s) in Pages 24..30 (${LEGACY.slotCount}..${fromInfo.slotCount - 1}) are non-empty; empty them in-game first`,
      );
    }
    if ((u8[base + 6094] & 0xf0) !== 0) {
      throw new Error(
        `${slotLabel}: refusing ${from} -> legacy downgrade because high 4 bits at charOff+6094 are non-zero (0x${u8[base + 6094].toString(16)})`,
      );
    }
    const origSlots = new Array(LEGACY.slotCount);
    for (let i = 0; i < LEGACY.slotCount; i++) {
      origSlots[i] = readItemBoxSlot(view, from, i);
    }
    const presetBytes = fromInfo.presetCount * ITEM_PRESET_RECORD_SIZE; // 14 * 170 = 2380
    const presets14 = new Uint8Array(
      u8.subarray(base + fromInfo.presetStart, base + fromInfo.presetStart + presetBytes),
    );
    const emptyPresetsStart = LEGACY.presetStart + presetBytes; // 6095 + 2380 = 8475
    u8.set(presets14, base + LEGACY.presetStart);
    u8.fill(0, base + emptyPresetsStart, base + POUCH_START);

    // Strict readback verification
    for (let i = 0; i < LEGACY.slotCount; i++) {
      const after = readItemBoxSlot(view, "legacy", i);
      if (after.id !== origSlots[i].id || after.count !== origSlots[i].count) {
        throw new Error(
          `downgrade verification failed: slot ${i} changed (${origSlots[i].id}x${origSlots[i].count} -> ${after.id}x${after.count})`,
        );
      }
    }
    for (let k = 0; k < presetBytes; k++) {
      if (u8[base + LEGACY.presetStart + k] !== presets14[k]) {
        throw new Error(`downgrade verification failed: preset byte ${k} mismatch`);
      }
    }
    for (let off = emptyPresetsStart; off < POUCH_START; off++) {
      if (u8[base + off] !== 0) {
        throw new Error(`downgrade verification failed: empty preset byte charOff+${off} not zero`);
      }
    }
    for (let off = 0; off < 6095; off++) {
      if (u8[base + off] !== blockBefore[off]) {
        throw new Error(`downgrade verification failed: protected byte charOff+${off} changed`);
      }
    }
    for (let off = POUCH_START; off < BLOCK_SIZE; off++) {
      if (u8[base + off] !== blockBefore[off]) {
        throw new Error(`downgrade verification failed: post-pouch byte charOff+${off} changed`);
      }
    }
    return {
      from,
      to,
      direction: "downgrade",
      name: beforeInspection.name,
      hr: beforeInspection.hr,
      playtime: beforeInspection.playtime,
      preservedSlots: LEGACY.slotCount,
      clearedSlots: 0,
      phantomBefore: 0,
      oobBefore: 0,
      id0Before: 0,
      presetsRelocated: fromInfo.presetCount,
      presetsDropped15_24: { validNames: 0, nonZeroRecords: 0, sampleNames: [] },
      tailZeroedBytes: POUCH_START - emptyPresetsStart,
      warnings: beforeInspection.warnings,
      beforeInspection,
    };
  }

  // Upgrade path: detect Vanilla Item Set Presets 15..24 (charOff+8475..10174) data loss
  const presetsDropped15_24 = from === "legacy"
    ? beforeInspection.presets.legacyDropped15_24
    : { validNames: 0, nonZeroRecords: 0, sampleNames: [] };
  const hasDroppedPresets = presetsDropped15_24.validNames > 0 || presetsDropped15_24.nonZeroRecords > 0;
  if (requirePresetLossConfirm && !acceptPresetLoss && hasDroppedPresets) {
    const sampleStr = presetsDropped15_24.sampleNames.length > 0
      ? ` (${presetsDropped15_24.sampleNames.map((x) => `#${x.index + 15} "${x.name}"`).join(", ")})`
      : "";
    throw new Error(
      `${slotLabel}: vanilla Item Set Presets 15..24 contain data (` +
      `${presetsDropped15_24.validNames} named / ${presetsDropped15_24.nonZeroRecords} non-zero records${sampleStr}) ` +
      `which will be PERMANENTLY DROPPED by ${from} -> ${to} (only Presets 1..14 are kept). ` +
      "Keep your original backup and pass --accept-preset-loss to confirm.",
    );
  }

  const presetBytes = toInfo.presetCount * ITEM_PRESET_RECORD_SIZE; // 14 * 170 = 2380
  const tailStart = toInfo.presetStart + presetBytes;               // 10118 (v7) or 10137 (v9)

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
    direction: "upgrade",
    name: beforeInspection.name,
    hr: beforeInspection.hr,
    playtime: beforeInspection.playtime,
    preservedSlots: fromInfo.slotCount,
    clearedSlots: toInfo.slotCount - fromInfo.slotCount,
    phantomBefore,
    oobBefore,
    id0Before,
    presetsRelocated: toInfo.presetCount,
    presetsDropped15_24,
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
  const acceptPresetLoss = Boolean(opts.acceptPresetLoss);
  const requirePresetLossConfirm = opts.requirePresetLossConfirm !== false;
  if (!slotFrom) {
    validateTransition(from, to);
  } else if (to !== "v7" && to !== "v9" && to !== "legacy") {
    throw new RangeError(`unsupported --to layout "${String(to)}" (expected "v9", "v7", or "legacy")`);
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
    const r = migrateHunterBlock(view, {
      from: slotMode,
      to,
      force,
      acceptPresetLoss,
      requirePresetLossConfirm,
      slotLabel: `slot ${idx}`,
    });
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

  // 1j. Vanilla Presets 15..24 loss warning/confirmation + safe --to=legacy downgrade + exact round-trip!
  const synWith24 = new Uint8Array(synLegacy);
  for (let p = 14; p < 24; p++) {
    const off = LEGACY.presetStart + p * ITEM_PRESET_RECORD_SIZE;
    synWith24.set(enc.encode(`ExtraSet${p + 1}`), off);
    // Realistic binary preset item pairs (u16 itemId, u16 count) rather than printable ASCII bytes
    for (let k = ITEM_PRESET_NAME_SIZE; k < ITEM_PRESET_RECORD_SIZE; k += 4) {
      synWith24[off + k] = (p + 1) & 0xff;
      synWith24[off + k + 1] = 0;
      synWith24[off + k + 2] = 5;
      synWith24[off + k + 3] = 0;
    }
  }
  const insp24 = inspectSaveBuffer(synWith24).slots[0];
  if (insp24.presets.legacyDropped15_24.validNames !== 10 || insp24.presets.legacyDropped15_24.nonZeroRecords !== 10) {
    throw new Error(`selftest failed: expected 10 dropped presets in 15..24, got ${JSON.stringify(insp24.presets.legacyDropped15_24)}`);
  }
  assertThrows(
    () => migrateSaveBuffer(synWith24, "all", { from: "legacy", to: "v9", requirePresetLossConfirm: true }),
    /PERMANENTLY DROPPED/,
    "legacy->v9 with presets 15..24 blocked without acceptPresetLoss",
  );
  const res24Ack = migrateSaveBuffer(synWith24, "all", {
    from: "legacy",
    to: "v9",
    requirePresetLossConfirm: true,
    acceptPresetLoss: true,
  });
  if (res24Ack.reports[0].presetsDropped15_24.validNames !== 10) {
    throw new Error("selftest failed: expected presetsDropped15_24.validNames === 10 in report");
  }

  // Exact round-trip downgrade: (synLegacy [presets 15..24 empty] -> v9) -> legacy MUST be byte-identical to synLegacy!
  const resDown9 = migrateSaveBuffer(resL9.out, "all", { from: "v9", to: "legacy" });
  if (!bytesEqual(resDown9.out, synLegacy)) {
    throw new Error("selftest failed: (legacy->v9)->legacy round-trip did not reproduce exact original vanilla save!");
  }
  // Exact round-trip downgrade: (synLegacy -> v7) -> legacy MUST be byte-identical to synLegacy!
  const resDown7 = migrateSaveBuffer(resL7.out, "all", { from: "v7", to: "legacy" });
  if (!bytesEqual(resDown7.out, synLegacy)) {
    throw new Error("selftest failed: (legacy->v7)->legacy round-trip did not reproduce exact original vanilla save!");
  }
  // Downgrade MUST refuse unconditionally (EVEN WITH force: true!) when Pages 24..30 hold any item!
  const synV9NonEmptyP24 = new Uint8Array(resL9.out);
  writeItemBoxSlot(hunterView(openHnt(synV9NonEmptyP24), 0), "v9", 2999, { id: 1, count: 1 });
  assertThrows(
    () => migrateSaveBuffer(synV9NonEmptyP24, "all", { from: "v9", to: "legacy", force: true }),
    /Pages 24\.\.30/,
    "v9->legacy blocked even with force=true when slot 2999 is non-empty",
  );
  assertThrows(
    () => migrateSaveBuffer(synV7, "all", { from: "v7", to: "legacy", force: true }),
    /Pages 24\.\.30/,
    "v7->legacy blocked even with force=true when slots 2300/2991 are non-empty",
  );
  // Downgrade guard rejects already-legacy & ambiguous non-empty P24..30 as nonOverridable
  assertThrows(
    () => migrateSaveBuffer(synLegacy, "all", { from: "v9", to: "legacy" }),
    /already appears to be a vanilla legacy/,
    "v9->legacy blocked on vanilla legacy save",
  );
  if (!checkMigrationGuard(inspectSaveBuffer(synLegacy).slots[0], "v9", "legacy").nonOverridable) {
    throw new Error("selftest failed: v9->legacy guard on vanilla legacy must be nonOverridable");
  }
  if (!checkMigrationGuard(inspectSaveBuffer(synAmbiguous).slots[0], "v9", "legacy").nonOverridable) {
    throw new Error("selftest failed: v9->legacy guard on ambiguous non-empty P24..30 must be nonOverridable");
  }
  // --force MUST NOT silently bypass presets 15..24 confirmation, and default API is fail-closed!
  assertThrows(
    () => migrateSaveBuffer(synWith24, "all", { from: "legacy", to: "v9" }),
    /PERMANENTLY DROPPED/,
    "default API must fail-closed on presets 15..24 without acceptPresetLoss",
  );
  assertThrows(
    () => migrateSaveBuffer(synWith24, "all", { from: "legacy", to: "v9", force: true }),
    /PERMANENTLY DROPPED/,
    "force=true must not bypass presets 15..24 loss confirmation",
  );
  // 0-preset V9 with item only in 2992..2999 MUST be blocked on v7->legacy (nonOverridable)
  assertThrows(
    () => migrateSaveBuffer(synUnnamedV9, "all", { from: "v7", to: "legacy", force: true }),
    /2992\.\.2999/,
    "v7->legacy blocked even with force=true on 0-preset V9 holding items in 2992..2999",
  );

  // Vanilla-touched V9 warning: zero false positives on clean V9 saves; true on corrupted tail or invalid extended slots
  if (inspV9.possibleVanillaTouchedV9 !== false || inspV9.v9TailNonZeroBytes !== 0) {
    throw new Error(
      `selftest failed: clean V9 save triggered possibleVanillaTouchedV9=${inspV9.possibleVanillaTouchedV9}, v9TailNonZeroBytes=${inspV9.v9TailNonZeroBytes}`,
    );
  }
  const inspV9From7 = inspectSaveBuffer(res7to9.out).slots[0];
  if (inspV9From7.possibleVanillaTouchedV9 !== false || inspV9From7.v9TailNonZeroBytes !== 0) {
    throw new Error(
      `selftest failed: clean v7->v9 save triggered possibleVanillaTouchedV9=${inspV9From7.possibleVanillaTouchedV9}`,
    );
  }
  const synVanillaTouchedTail = new Uint8Array(resL9.out);
  synVanillaTouchedTail[10140] = 0x55;
  const inspTouchedTail = inspectSaveBuffer(synVanillaTouchedTail).slots[0];
  if (inspTouchedTail.v9TailNonZeroBytes !== 1 || inspTouchedTail.possibleVanillaTouchedV9 !== true) {
    throw new Error(
      `selftest failed: vanilla-touched V9 tail expected possibleVanillaTouchedV9=true, got ${JSON.stringify({
        v9TailNonZeroBytes: inspTouchedTail.v9TailNonZeroBytes,
        possibleVanillaTouchedV9: inspTouchedTail.possibleVanillaTouchedV9,
      })}`,
    );
  }
  if (!inspTouchedTail.warnings.some((w) => /backup guarantees full recovery/.test(w))) {
    throw new Error("selftest failed: vanilla-touched V9 tail missing strong backup-recovery warning");
  }
  const synVanillaTouchedExt = new Uint8Array(resL9.out);
  // Corrupt extended slot 2300 (bit offset 2300*19=43700 -> byte 632+5462=6094..6097) to an invalid out-of-range id/count
  synVanillaTouchedExt[6095] = 0xff;
  synVanillaTouchedExt[6096] = 0xff;
  const inspTouchedExt = inspectSaveBuffer(synVanillaTouchedExt).slots[0];
  if (inspTouchedExt.possibleVanillaTouchedV9 !== true) {
    throw new Error("selftest failed: vanilla-touched V9 invalid extended slots expected possibleVanillaTouchedV9=true");
  }

  console.log(
    `SELFTEST synthetic PASS: legacy->v9 (phantom=${resL9.reports[0].phantomBefore}->0, slot2299=${s2299.id}x${s2299.count}), ` +
      `legacy->v7, v7->v9 (slot2991=${s2991.id}x${s2991.count}, overlap presets14 OK), commutativity exact, ` +
      `double-migration + 0-preset V7/V9 guards OK, per-slot mixed system migration OK, ghost warning OK, ` +
      `presets 15..24 loss confirm OK, v9/v7->legacy round-trip & non-empty P24..30 hard block OK, ` +
      `vanilla-touched V9 detector (clean=false, tail/ext=true) OK`,
  );

  // 1i. Cross-check tools/migrate-save.html core engine byte-for-byte against CLI
  if (htmlCore) {
    const htmlL9 = htmlCore.migrateSaveBuffer(synLegacy, "all", { from: "legacy", to: "v9" });
    const htmlL7 = htmlCore.migrateSaveBuffer(synLegacy, "all", { from: "legacy", to: "v7" });
    const html79 = htmlCore.migrateSaveBuffer(synV7, "all", { from: "v7", to: "v9" });
    const htmlDown9 = htmlCore.migrateSaveBuffer(resL9.out, "all", { from: "v9", to: "legacy" });
    const htmlDown7 = htmlCore.migrateSaveBuffer(resL7.out, "all", { from: "v7", to: "legacy" });
    const htmlMixed = htmlCore.migrateSaveBuffer(synMixedSys, "all", {
      slotFrom: { 0: "v7", 1: "legacy", 2: "skip" },
      to: "v9",
    });
    if (!bytesEqual(htmlL9.out, resL9.out)) throw new Error("HTML parity failed on synthetic legacy->v9");
    if (!bytesEqual(htmlL7.out, resL7.out)) throw new Error("HTML parity failed on synthetic legacy->v7");
    if (!bytesEqual(html79.out, res7to9.out)) throw new Error("HTML parity failed on synthetic v7->v9");
    if (!bytesEqual(htmlDown9.out, synLegacy)) throw new Error("HTML parity failed on synthetic v9->legacy round-trip");
    if (!bytesEqual(htmlDown7.out, synLegacy)) throw new Error("HTML parity failed on synthetic v7->legacy round-trip");
    if (!bytesEqual(htmlMixed.out, mixedRes.out)) throw new Error("HTML parity failed on synthetic per-slot mixed system");
    assertThrows(
      () => htmlCore.migrateSaveBuffer(synWith24, "all", { from: "legacy", to: "v9" }),
      /PERMANENTLY DROPPED/,
      "HTML default API must fail-closed on presets 15..24 without acceptPresetLoss",
    );
    assertThrows(
      () => htmlCore.migrateSaveBuffer(synWith24, "all", { from: "legacy", to: "v9", force: true }),
      /PERMANENTLY DROPPED/,
      "HTML legacy->v9 with presets 15..24 blocked even with force=true without acceptPresetLoss",
    );
    assertThrows(
      () => htmlCore.migrateSaveBuffer(synUnnamedV9, "all", { from: "v7", to: "legacy", force: true }),
      /2992\.\.2999/,
      "HTML v7->legacy blocked even with force=true on 0-preset V9 holding items in 2992..2999",
    );
    if (!htmlCore.checkMigrationGuard(htmlCore.inspectSaveBuffer(synLegacy).slots[0], "v9", "legacy").nonOverridable) {
      throw new Error("HTML selftest failed: v9->legacy guard on vanilla legacy must be nonOverridable");
    }
    if (!htmlCore.checkMigrationGuard(htmlCore.inspectSaveBuffer(synAmbiguous).slots[0], "v9", "legacy").nonOverridable) {
      throw new Error("HTML selftest failed: v9->legacy guard on ambiguous non-empty P24..30 must be nonOverridable");
    }
    assertThrows(
      () => htmlCore.migrateSaveBuffer(synV9NonEmptyP24, "all", { from: "v9", to: "legacy", force: true }),
      /Pages 24\.\.30/,
      "HTML v9->legacy blocked even with force=true when slot 2999 is non-empty",
    );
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
    const htmlInspCleanV9 = htmlCore.inspectSaveBuffer(resL9.out).slots[0];
    if (htmlInspCleanV9.possibleVanillaTouchedV9 !== false || htmlInspCleanV9.v9TailNonZeroBytes !== 0) {
      throw new Error("HTML parity failed: clean V9 save triggered possibleVanillaTouchedV9");
    }
    const htmlInspTouchedTail = htmlCore.inspectSaveBuffer(synVanillaTouchedTail).slots[0];
    if (htmlInspTouchedTail.possibleVanillaTouchedV9 !== true || htmlInspTouchedTail.v9TailNonZeroBytes !== 1) {
      throw new Error("HTML parity failed: vanilla-touched V9 tail did not trigger possibleVanillaTouchedV9");
    }
    const htmlInspTouchedExt = htmlCore.inspectSaveBuffer(synVanillaTouchedExt).slots[0];
    if (htmlInspTouchedExt.possibleVanillaTouchedV9 !== true) {
      throw new Error("HTML parity failed: vanilla-touched V9 invalid extended slots did not trigger possibleVanillaTouchedV9");
    }
    console.log("SELFTEST HTML parity PASS: tools/migrate-save.html core matches CLI byte-for-byte on legacy->v9, legacy->v7, v7->v9, v9/v7->legacy, per-slot mixed, presets 15..24 loss confirm, 0-preset & ambiguous guards, and vanilla-touched V9 detection");
  }

  // 1k. CLI subprocess smoke test: --accept-preset-loss enforcement & --force in-place auto-backup (cleaned up)
  {
    const tmpRoot = process.env.TEMP || process.env.TMP || os.tmpdir();
    const tmpDir = fs.mkdtempSync(path.join(tmpRoot, "mhgu-mig-cli-"));
    try {
      const scriptSelf = fileURLToPath(import.meta.url);
      const in24 = path.join(tmpDir, "with24.hnt");
      const out24 = path.join(tmpDir, "with24_v9.hnt");
      fs.writeFileSync(in24, synWith24);
      let blocked = false;
      try {
        execFileSync(process.execPath, [scriptSelf, in24, "--out", out24], { stdio: "pipe" });
      } catch (e) {
        blocked = /PERMANENTLY DROPPED/.test(String(e.stderr || e.stdout || e.message));
      }
      if (!blocked) throw new Error("CLI selftest failed: expected exit!=0 without --accept-preset-loss");
      let blockedWithForce = false;
      try {
        execFileSync(process.execPath, [scriptSelf, in24, "--out", out24, "--force"], { stdio: "pipe" });
      } catch (e) {
        blockedWithForce = /PERMANENTLY DROPPED/.test(String(e.stderr || e.stdout || e.message));
      }
      if (!blockedWithForce) throw new Error("CLI selftest failed: --force must NOT bypass --accept-preset-loss");
      execFileSync(process.execPath, [scriptSelf, in24, "--out", out24, "--accept-preset-loss"], { stdio: "pipe" });
      if (!bytesEqual(fs.readFileSync(out24), res24Ack.out)) {
        throw new Error("CLI selftest failed: --accept-preset-loss output mismatch");
      }
      // In-place --force MUST auto-create a .bak.* preserving the exact original input bytes!
      const inPlace = path.join(tmpDir, "inplace.hnt");
      fs.writeFileSync(inPlace, synLegacy);
      execFileSync(process.execPath, [scriptSelf, inPlace, "--out", inPlace, "--force"], { stdio: "pipe" });
      const baks = fs.readdirSync(tmpDir).filter((f) => f.startsWith("inplace.hnt.bak."));
      if (baks.length !== 1) throw new Error(`CLI selftest failed: expected 1 auto-backup file, got ${baks.length}`);
      if (!bytesEqual(fs.readFileSync(path.join(tmpDir, baks[0])), synLegacy)) {
        throw new Error("CLI selftest failed: --force auto-backup bytes do not match original input");
      }
      if (!bytesEqual(fs.readFileSync(inPlace), resL9.out)) {
        throw new Error("CLI selftest failed: --force in-place migrated bytes mismatch");
      }
      if (process.platform === "win32") {
        // Windows case-insensitive in-place overwrite MUST still be blocked without --force and auto-backed-up with --force!
        const caseIn = path.join(tmpDir, "CaseTest.hnt");
        const caseOut = path.join(tmpDir, "casetest.hnt");
        fs.writeFileSync(caseIn, synLegacy);
        let caseBlocked = false;
        try {
          execFileSync(process.execPath, [scriptSelf, caseIn, "--out", caseOut], { stdio: "pipe" });
        } catch (e) {
          caseBlocked = /in-place without --force/.test(String(e.stderr || e.stdout || e.message));
        }
        if (!caseBlocked) throw new Error("CLI selftest failed: Windows case-mismatch in-place overwrite was not blocked!");
        if (!bytesEqual(fs.readFileSync(caseIn), synLegacy)) {
          throw new Error("CLI selftest failed: Windows case-mismatch in-place modified input despite refusal!");
        }
        execFileSync(process.execPath, [scriptSelf, caseIn, "--out", caseOut, "--force"], { stdio: "pipe" });
        const caseBaks = fs.readdirSync(tmpDir).filter((f) => /^casetest\.hnt\.bak\./i.test(f));
        if (caseBaks.length !== 1) {
          throw new Error(`CLI selftest failed: Windows case-mismatch --force expected 1 backup, got ${caseBaks.length}`);
        }
        if (!bytesEqual(fs.readFileSync(path.join(tmpDir, caseBaks[0])), synLegacy)) {
          throw new Error("CLI selftest failed: Windows case-mismatch auto-backup bytes mismatch");
        }
      }
      console.log("SELFTEST CLI PASS: --accept-preset-loss enforcement & --force in-place (incl. case-insensitive) auto-backup verified");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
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
      const rV9 = migrateSaveBuffer(raw, "all", { from: "legacy", to: "v9", acceptPresetLoss: true });
      const rV7 = migrateSaveBuffer(raw, "all", { from: "legacy", to: "v7", acceptPresetLoss: true });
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
        const htmlOut = htmlCore.migrateSaveBuffer(raw, "all", { from: "legacy", to: "v9", acceptPresetLoss: true });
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
    const d15 = s.presets.legacyDropped15_24;
    const dropInfo = (d15.validNames > 0 || d15.nonZeroRecords > 0)
      ? ` dropped15..24=${d15.validNames}named/${d15.nonZeroRecords}nz`
      : "";
    const tailTag = (s.v9TailNonZeroBytes > 0 || s.possibleVanillaTouchedV9)
      ? ` v9TailNz=${s.v9TailNonZeroBytes}/38${s.possibleVanillaTouchedV9 ? " [POSSIBLE-VANILLA-TOUCHED-V9]" : ""}`
      : "";
    console.log(
      `  slot ${s.slot} [${flagStr}] name=${JSON.stringify(s.name)} HR=${s.hr} time=${formatPlaytime(s.playtime)} ` +
        `layout=${s.detectedLayout} box0..2299=${s.slots.used2300} (ghost=${s.slots.ghost2300},oob=${s.slots.oob2300},zero=${s.slots.zeroCount2300}) ` +
        `box2300..2991=${s.slots.used2300_2991} box2992..2999=${s.slots.used2992_2999} ` +
        `presets(L=${s.presets.legacy.validNames}/24${dropInfo},V7=${s.presets.v7.validNames}/14,V9=${s.presets.v9.validNames}/14)${tailTag}`,
    );
    for (const w of s.warnings) console.log(`    WARNING: ${w}`);
  }
}

function isSameFilePath(a, b) {
  const resA = path.resolve(a);
  const resB = path.resolve(b);
  if (resA === resB) return true;
  if (process.platform === "win32" && resA.toLowerCase() === resB.toLowerCase()) return true;
  try {
    const stA = fs.statSync(resA, { bigint: true });
    const stB = fs.statSync(resB, { bigint: true });
    return stA.dev === stB.dev && stA.ino === stB.ino;
  } catch {
    return false;
  }
}

function createAutoBackup(targetPath, originalBytes) {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  for (let attempt = 0; attempt < 100; attempt++) {
    const suffix = attempt === 0 ? stamp : `${stamp}-${attempt}`;
    const bakPath = `${targetPath}.bak.${suffix}`;
    try {
      fs.writeFileSync(bakPath, originalBytes, { flag: "wx" });
      return bakPath;
    } catch (e) {
      if (e && e.code === "EEXIST") continue;
      throw e;
    }
  }
  throw new Error(`could not allocate unique auto-backup path for ${targetPath}`);
}

function parseSlotFromArg(rawSpec) {
  const map = {};
  for (const part of rawSpec.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf(":");
    if (eq < 0) throw new RangeError(`invalid --slot-from entry "${trimmed}" (expected <slotIndex>:<legacy|v7|v9|skip>)`);
    const idxStr = trimmed.slice(0, eq).trim();
    const mode = trimmed.slice(eq + 1).trim();
    if (!/^[0-2]$/.test(idxStr)) {
      throw new RangeError(`invalid slot index in --slot-from: "${trimmed}" (expected 0..2)`);
    }
    const idx = Number(idxStr);
    if (mode !== "legacy" && mode !== "v7" && mode !== "v9" && mode !== "skip") {
      throw new RangeError(`invalid layout in --slot-from: "${trimmed}" (expected legacy, v7, v9, or skip)`);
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
    console.error("ERROR: pass either --from=<legacy|v7|v9> or --slot-from=<0:v7,1:legacy,...>, not both");
    process.exit(2);
  }
  const from = fromArg ? fromArg.slice("--from=".length) : "legacy";
  const slotFrom = slotFromArg ? parseSlotFromArg(slotFromArg.slice("--slot-from=".length)) : null;
  const to = toArg ? toArg.slice("--to=".length) : "v9";
  const slotSel = slotArg ? slotArg.slice("--slot=".length) : "all";
  const force = args.includes("--force");
  const acceptPresetLoss = args.includes("--accept-preset-loss");
  const inPath = args.find((a, i) => !a.startsWith("--") && i !== outIdx + 1);

  if (!inPath || !outPath) {
    console.error(
      "usage: node tools/migrate-save-v7.mjs <input-system-or-hnt> --out <output-path> [--from=legacy|v7|v9] [--to=v9|v7|legacy] [--slot=0|1|2|all] [--accept-preset-loss] [--force]",
    );
    console.error(
      "       node tools/migrate-save-v7.mjs <mixed-system> --out <output-path> --slot-from=0:v7,1:legacy,2:skip [--to=v9|v7|legacy] [--accept-preset-loss] [--force]",
    );
    console.error("       node tools/migrate-save-v7.mjs --inspect <input-system-or-hnt>");
    console.error("       node tools/migrate-save-v7.mjs --selftest [sample-path ...]");
    process.exit(2);
  }
  const isInPlace = isSameFilePath(inPath, outPath);
  if (isInPlace && !force) {
    console.error(
      "refusing to overwrite input in-place without --force; pass a different --out path and keep a backup",
    );
    process.exit(2);
  }

  const inputBuf = fs.readFileSync(inPath);
  const { out, kind, reports } = migrateSaveBuffer(inputBuf, slotSel, {
    from,
    slotFrom,
    to,
    force,
    acceptPresetLoss,
    requirePresetLossConfirm: true,
  });
  if (isInPlace) {
    const bakPath = createAutoBackup(inPath, inputBuf);
    console.log(`AUTO-BACKUP saved before in-place --force overwrite: ${bakPath}`);
  }
  fs.writeFileSync(outPath, out);
  console.log(`MIGRATED ${kind} (${out.length} B) [${slotFrom ? "per-slot" : from} -> ${to}] -> ${outPath}`);
  for (const r of reports) {
    if (r.skipped) {
      console.log(`  slot ${r.slot}: skipped (${r.reason})`);
    } else if (r.direction === "downgrade") {
      console.log(
        `  slot ${r.slot} [${r.from} -> ${r.to} DOWNGRADE] ("${r.name}", HR ${r.hr}): preserved ${r.preservedSlots} slots, ` +
          `verified Pages 24..30 empty, relocated ${r.presetsRelocated} item presets -> charOff+6095, zeroed ${r.tailZeroedBytes} B presets 15..24`,
      );
    } else {
      const d15 = r.presetsDropped15_24;
      const dropStr = (d15.validNames > 0 || d15.nonZeroRecords > 0)
        ? `, DROPPED ${d15.validNames} named / ${d15.nonZeroRecords} non-zero vanilla preset(s) in slots 15..24`
        : "";
      console.log(
        `  slot ${r.slot} [${r.from} -> ${r.to}] ("${r.name}", HR ${r.hr}): preserved ${r.preservedSlots} slots, ` +
          `cleared ${r.phantomBefore} non-zero entries across ${r.clearedSlots} new slots (oob=${r.oobBefore}, id0=${r.id0Before}), ` +
          `relocated ${r.presetsRelocated} item presets${dropStr}, zeroed ${r.tailZeroedBytes} B tail`,
      );
      for (const w of r.warnings) {
        console.warn(`  WARNING [slot ${r.slot}]: ${w}`);
      }
    }
  }
  if (to === "v9" || to === "v7") {
    console.log(
      "NOTE (10-SECOND IN-GAME SELF-CHECK): After launching MHGU, immediately open Item Box (must show 30 pages; vanilla is 23) " +
      "and Item Sets (must show < 1/2 >..< 2/2 > / 14 sets; vanilla is 3 pages / 24 sets). If either does NOT match, close the emulator " +
      "immediately WITHOUT saving, sleeping, or finishing a quest! Keep your original vanilla backup: loading a V9/V7 save WITHOUT the " +
      "matching patch enabled causes vanilla MHGU to parse charOff+6095..10174 (Pages 24..30 + presets) as 24 vanilla presets and permanently " +
      "corrupt them if saved. To revert later, restore your original backup (or empty Pages 24..30 in-game and run --from=v9 --to=legacy).",
    );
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
