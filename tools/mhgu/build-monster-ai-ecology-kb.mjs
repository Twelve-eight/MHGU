#!/usr/bin/env node
/**
 * build-monster-ai-ecology-kb.mjs — Clean-room MHGU EMC AI & Ecology Routing KB builder
 *
 * Parses all 94 large-monster archives (emNNN_VV.arc) to extract:
 *   1. EMC decision scripts (enemy\cmd_tbl\*_cmdtbl, type 0x3aabba02) with
 *      ARM32-verified opcode semantics, AST specialization on species (op 0x91,
 *      em+0xb5f4) & variant (op 0x92, em+0xb5f5), reachable action sets,
 *      condition gates, op 0x02 weight profiles, and op 0x6e combo edges.
 *   2. Exact 18 Deviants vs Base (emNNN_04 vs emNNN_00) AI difference matrix,
 *      covering both dedicated cmd_tbl files and op 0x92-branched shared tables.
 *   3. All 5 ecology/area-routing resources per monster:
 *        - area_link   (0x4bf84f6f, XFS, rAreaLinkData)
 *        - area_eat    (0x56d892d0, XFS, rAreaEatData)
 *        - area_patrol (0x0947f3c8, XFS, rAreaPatrolData)
 *        - area_select (0x15e98d21, XFS, rAreaSelectData)
 *        - map_info    (0x197e4d7a, MTD, rMapTimeData)
 *
 * Produces independent content-mod R&D reference tables under <KB_OUT_DIR> (--out-dir / MHGU_KB_OUT).
 * Zero retail strings or data are embedded in this MIT clean-room tool.
 *
 * Usage:
 *   node MHGU/tools/mhgu/build-monster-ai-ecology-kb.mjs --selftest
 *   node MHGU/tools/mhgu/build-monster-ai-ecology-kb.mjs --run [--arc-dir ...] [--out-dir ...]
 *
 * SPDX-License-Identifier: MIT
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readArc, inflateEntry } from './arc.mjs';
import { parseEmc, LEN_TABLE, VERSION as EMC_VERSION, HEADER_SIZE as EMC_HEADER_SIZE, TYPE_HASH as TYPE_EMC } from './emc.mjs';
import { parseXfs as parseXfsCanonical } from './lib/xfs.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MHGU_REPO_ROOT = path.resolve(__dirname, '..', '..');

function resolveEnemyArcDirFromEnv(envArcDir = process.env.MHGU_ARC_DIR, envRomfs = process.env.MHGU_ROMFS) {
  if (envArcDir) return String(envArcDir).replace(/[\\/]+$/, '');
  if (!envRomfs) return null;
  const trimmed = String(envRomfs).replace(/[\\/]+$/, '');
  for (const cand of [
    path.join(trimmed, 'romfs', 'nativeNX', 'arc', 'enemy'),
    path.join(trimmed, 'nativeNX', 'arc', 'enemy'),
    path.join(trimmed, 'arc', 'enemy'),
  ]) {
    if (fs.existsSync(cand)) return cand;
  }
  return trimmed;
}

const DEFAULT_NAMES_JSON = path.join(MHGU_REPO_ROOT, 'docs', 'data', 'json', 'monster-names-chs.json');
const DEFAULT_LOCATIONS_JSON = path.join(MHGU_REPO_ROOT, 'docs', 'data', 'json', 'locations.json');

export const ECO_TYPE_HASHES = Object.freeze({
  0x4bf84f6f: 'area_link',
  0x56d892d0: 'area_eat',
  0x0947f3c8: 'area_patrol',
  0x15e98d21: 'area_select',
  0x197e4d7a: 'map_info',
});

export const MTD_MAGIC = 'MTD\0';
export const MTD_VERSION = 0x0c0122af;
export const MTD_RECORD_BYTES = 86;

/**
 * Verified ARM32 EMC opcode catalog (main.140.flat.bin VM @ 0x82f80, jump table @ 0x837ac).
 * Only opcodes verified directly in binary disassembly are assigned semantic roles.
 */
export const EMC_OP_INFO = Object.freeze({
  0x00: { name: 'set_action',        cat: 'action',   va: '0x84628/0x85a00', tier: 'C', desc: 'Commit (group, act) via 0x75574 or reset via 0x76008' },
  0x02: { name: 'rand_weight100',    cat: 'weight',   va: '0x846e0/0x85814', tier: 'C', desc: 'Weighted cumulative random switch rand()%100 (matcher mode 1)' },
  0x07: { name: 'switch_area',       cat: 'area',     va: '0x83de0/0x83454', tier: 'C', desc: 'Switch on current area ID em+0x1054 (mode 0)' },
  0x0b: { name: 'dist_dttune',       cat: 'dist',     va: '0x84764',         tier: 'C', desc: 'Rotated-offset distance to target vs dttune table 0x71164 (mode 4)' },
  0x0c: { name: 'switch_posture',    cat: 'posture',  va: '0x84788',         tier: 'C', desc: 'Switch on monster posture/locomotion byte [sub+0x1ba] (mode 0)' },
  0x14: { name: 'call_sec1',         cat: 'call',     va: '0x83ed8',         tier: 'C', desc: 'Call sub-script sec[1][entry] (12-slot stack em+0x7350)' },
  0x16: { name: 'dist_target_3d',    cat: 'dist',     va: '0x85864',         tier: 'C', desc: '3D distance to target slot vs case*100 (mode 5)' },
  0x1c: { name: 'if_rage',           cat: 'rage',     va: '0x86c34/0x81744', tier: 'C', desc: 'Guard block: enraged ([sub+0x518]==1 and !(em[0x1409]&0x40))' },
  0x1d: { name: 'if_target_angle',   cat: 'angle',    va: '0x86ccc/0x86da8', tier: 'C', desc: 'Guard block: |bearing(target)-yaw| <= arg2<<8' },
  0x20: { name: 'call_sec0',         cat: 'call',     va: '0x84008/0x8572c', tier: 'C', desc: 'Call root sub-script sec[0][entry] (10-slot stack em+0x7307)' },
  0x22: { name: 'rand_uniform',      cat: 'weight',   va: '0x86fa8',         tier: 'C', desc: 'Uniform random branch selection (matcher modes 12/13)' },
  0x24: { name: 'if_fatigue',        cat: 'fatigue',  va: '0x87068/0x816f0', tier: 'C', desc: 'Guard block: fatigued ([sub+0x505] in 1..3 and [sub+0x518]!=1)' },
  0x2a: { name: 'switch_vt9c',       cat: 'state',    va: '0x84b68',         tier: 'C', desc: 'Switch on em->vtable[+0x9c]() (stage/map/quest property)' },
  0x2e: { name: 'if_target_hemi',    cat: 'hemi',     va: '0x87520',         tier: 'C', desc: 'Guard block: target left/right hemisphere relative to yaw' },
  0x31: { name: 'loop',              cat: 'flow',     va: '0x841d0/0x85a84', tier: 'C', desc: 'Loop block (sub=0 begin, sub=3 break, sub=0xff end)' },
  0x35: { name: 'if_hp_low',         cat: 'hp_low',   va: '0x87898/0x817a4', tier: 'C', desc: 'Guard block: HP ratio [sub+0x370]/[sub+0x374] <= threshold (0xbeecc)' },
  0x3a: { name: 'jump_sec10',        cat: 'call',     va: '0x87a7c/0x87a94', tier: 'C', desc: 'Jump/enter section 10 action-search sub-script' },
  0x41: { name: 'if_stamina_low',    cat: 'stamina',  va: '0x87c94/0x816d0', tier: 'C', desc: 'Guard block: stamina [sub+0x508]<=val*10 or exhausted ([sub+0x505] in 2..3)' },
  0x49: { name: 'switch_73f8',       cat: 'state',    va: '0x833c4',         tier: 'C', desc: 'Switch on em+0x73f8 (nav/sub-state register)' },
  0x4a: { name: 'switch_7414_mod100',cat: 'state',    va: '0x833b8',         tier: 'C', desc: 'Switch on em+0x7414 % 100' },
  0x4b: { name: 'if_target_state',   cat: 'target',   va: '0x87f6c',         tier: 'C', desc: '15-way target/hunter status/action condition (kinds 7..21)' },
  0x57: { name: 'dist_dttune_alt',   cat: 'dist',     va: '0x84d54',         tier: 'C', desc: 'Rotated-offset distance vs dttune (matcher mode 14)' },
  0x58: { name: 'dist_target_xz',    cat: 'dist',     va: '0x858c8',         tier: 'C', desc: 'XZ distance to target slot vs case*100 (mode 15)' },
  0x5a: { name: 'set_scratch',       cat: 'flow',     va: '0x84430',         tier: 'C', desc: 'Write scratch byte em[0x7305+idx]' },
  0x5b: { name: 'switch_scratch',    cat: 'flow',     va: '0x84450',         tier: 'C', desc: 'Switch on scratch byte em[0x7305+idx]' },
  0x5f: { name: 'switch_hp_pct',     cat: 'hp_pct',   va: '0x858dc',         tier: 'C', desc: 'Switch on (int)(curHP/maxHP*100) <= case (matcher mode 2)' },
  0x64: { name: 'set_local',         cat: 'flow',     va: '0x84e44',         tier: 'C', desc: 'Write VM local register [sp+332]' },
  0x65: { name: 'switch_local',      cat: 'flow',     va: '0x84e58',         tier: 'C', desc: 'Switch on VM local register [sp+332]' },
  0x6a: { name: 'switch_quest_rank', cat: 'rank6a',   va: '0x49938/0x3a8d68',tier: 'C', desc: 'Switch on quest rank (1=LR,3=HR,5=GR), matches rank>=case (mode 26)' },
  0x6c: { name: 'if_angle_sector',   cat: 'angle',    va: '0x8932c',         tier: 'C', desc: 'Guard block: target bearing within [minAng, maxAng]' },
  0x6d: { name: 'switch_target_kind',cat: 'target',   va: '0x84f34',         tier: 'C', desc: 'Switch on target kind byte [sub+0x230+slot]' },
  0x6e: { name: 'switch_prev_action',cat: 'combo6e',  va: '0x84f70/0x8343c', tier: 'C', desc: 'Switch on previous action ID em+0x73b2 (combo follow-up)' },
  0x6f: { name: 'switch_species_vt', cat: 'vcall6f',  va: '0x844e8/0x81ff8', tier: 'C', desc: 'Switch on em->vtable[+0x214](arg) species-specific state/part/phase query' },
  0x70: { name: 'if_above_target',   cat: 'elev_wall',va: '0x894a8',         tier: 'C', desc: 'Guard block: own.y > target.y' },
  0x73: { name: 'switch_tgt_floor',  cat: 'elev_wall',va: '0x8e4a4',         tier: 'C', desc: 'Target ground height delta |raycast(tgt)-own_floor| (mode 19)' },
  0x74: { name: 'switch_own_alt',    cat: 'elev_wall',va: '0x8e534',         tier: 'C', desc: 'Own altitude |own.y - floor.y| (mode 20)' },
  0x75: { name: 'if_flag_1068',      cat: 'posture',  va: '0x89830',         tier: 'C', desc: 'Bitmask test on em+0x1068' },
  0x76: { name: 'if_flag_sub958',    cat: 'posture',  va: '0x898cc',         tier: 'C', desc: 'Bitmask test on [sub+0x958]' },
  0x77: { name: 'switch_wall_dist',  cat: 'elev_wall',va: '0x85958/0x8e55c', tier: 'C', desc: 'Min obstacle/wall distance from [sub+0x2e8..0x304] (mode 21)' },
  0x78: { name: 'switch_tgt_alt',    cat: 'elev_wall',va: '0x8596c/0x8e644', tier: 'C', desc: 'Target altitude above its floor |tgt.y-raycast(tgt)| (mode 22)' },
  0x79: { name: 'switch_bitmask_b7', cat: 'bitmask79',va: '0x85980/0xb72a8', tier: 'C', desc: '16-bit bitmask switch (mask & val)==mask on 0xb72a8(em,0) (mode 11)' },
  0x83: { name: 'if_em1068_bit6',    cat: 'posture',  va: '0x89d34/0x81f90', tier: 'C', desc: 'Guard block: bit 6 of em+0x1068' },
  0x85: { name: 'if_rage_stage2',    cat: 'rage2',    va: '0x81774',         tier: 'C', desc: 'Guard block: rage stage 2 / super-rage ([sub+0x518]==2)' },
  0x87: { name: 'if_same_area',      cat: 'target',   va: '0x8a088',         tier: 'C', desc: 'Guard block: target in same area as monster (em+0x1054)' },
  0x91: { name: 'switch_species',    cat: 'species',  va: '0x852bc/0x83378', tier: 'C', desc: 'Switch on species ID em+0xb5f4 (exact mode 0)' },
  0x92: { name: 'switch_variant',    cat: 'variant',  va: '0x845f8/0x83364', tier: 'C', desc: 'Switch on variant ID em+0xb5f5 (0=base,2=rare,4=deviant,5=special)' },
  0x96: { name: 'nav_sleep_nest',    cat: 'area',     va: '0x8a7fc/0x8a878', tier: 'C', desc: 'Area-routing/nest check reading [rMapTimeData+0x0c]' },
  0x98: { name: 'switch_dev_level',  cat: 'devlv98',  va: '0x499ec/0x3a8da8',tier: 'C', desc: 'Switch on Special-Permit Deviant level (1..15, 16=EX), matches lv<=case (mode 2)' },
  0xa0: { name: 'nav_eat_area',      cat: 'area',     va: '0x8cdc8/0x8ce1c', tier: 'C', desc: 'Feeding-area check reading [rMapTimeData+0x0a] bit (1<<area)' },
  0xa3: { name: 'species_vcmd',      cat: 'vcmd_a3',  va: '0x855d8',         tier: 'C', desc: 'Species-specific virtual command em->vtable[+0x218](b1, b2)' },
});

export const EMC_SECTION_INFO = Object.freeze({
  0:  'root_ai',
  1:  'sub_scripts',
  2:  'area_nav_move',
  3:  'unalert_idle',
  4:  'patrol_search',
  5:  'alert_detect',
  6:  'special_override_6',
  7:  'special_state_7',
  8:  'flash_sonic_blind',
  9:  'exhausted_hungry',
  10: 'op3a_search_sub',
  11: 'special_state_11',
  12: 'special_state_12',
  13: 'timed_override_758c',
  14: 'action_state16_73e0',
  15: 'unused_15',
  16: 'special_state_16',
  17: 'unused_17',
  18: 'nav_recovery',
  19: 'oneshot_trigger_73dc',
  20: 'status_override_527',
});

// ============================================================================
// 1. EMC Block AST Builder, Symbolic Specializer & Analyzer
// ============================================================================

/**
 * Converts a flat EMC instruction list (from decodeScript) into a structured AST.
 * Fails closed on unbalanced blocks or misplaced case/default tokens.
 */
export function buildEmcAst(insList, label = '<emc>') {
  const root = [];
  const stack = []; // { op, beginArgs, branches: [{ kind, args, body }], currentBody }

  const curBody = () => (stack.length ? stack[stack.length - 1].currentBody : root);

  for (let i = 0; i < insList.length; i++) {
    const ins = insList[i];
    if (ins.kind === 'end') {
      if (stack.length !== 0) {
        const top = stack[stack.length - 1];
        throw new Error(`${label}: unclosed block op=0x${top.op.toString(16)} at script end`);
      }
      break;
    }
    if (ins.kind === 'cmd') {
      curBody().push({ type: 'cmd', op: ins.op, args: ins.args, pos: ins.pos });
      continue;
    }
    if (ins.kind === 'begin') {
      const node = {
        type: 'block',
        op: ins.op,
        args: ins.args,
        pos: ins.pos,
        inlineBody: [], // statements placed directly after begin (guard blocks like 0x1c/0x1d/0x31)
        branches: [],   // { kind: 'case'|'default', args, body }
      };
      curBody().push(node);
      stack.push({ node, currentBody: node.inlineBody });
      continue;
    }
    if (ins.kind === 'case' || ins.kind === 'default') {
      if (!stack.length || stack[stack.length - 1].node.op !== ins.op) {
        throw new Error(`${label}: unexpected ${ins.kind} for op=0x${ins.op.toString(16)} at pos=${ins.pos}`);
      }
      const br = { kind: ins.kind, args: ins.args, body: [], pos: ins.pos };
      stack[stack.length - 1].node.branches.push(br);
      stack[stack.length - 1].currentBody = br.body;
      continue;
    }
    if (ins.kind === 'blk?') {
      // Verified ARM32 0x8426c -> 0x85a84: op 0x31 sub=3 is loop-break / exit inside op 0x31 loop
      if (ins.op === 0x31 && ins.sub === 3) {
        curBody().push({ type: 'cmd', op: 0x31, sub: 3, args: ins.args, pos: ins.pos, loopBreak: true });
        continue;
      }
      throw new Error(`${label}: unknown block sub-byte 0x${ins.sub.toString(16)} for op=0x${ins.op.toString(16)} at pos=${ins.pos}`);
    }
    if (ins.kind === 'endblock') {
      if (!stack.length || stack[stack.length - 1].node.op !== ins.op) {
        const exp = stack.length ? `0x${stack[stack.length - 1].node.op.toString(16)}` : 'none';
        throw new Error(`${label}: mismatched endblock op=0x${ins.op.toString(16)} (expected ${exp}) at pos=${ins.pos}`);
      }
      stack.pop();
      continue;
    }
    throw new Error(`${label}: unknown instruction kind ${ins.kind}`);
  }

  if (stack.length !== 0) {
    const top = stack[stack.length - 1].node;
    throw new Error(`${label}: unclosed block op=0x${top.op.toString(16)} at EOF`);
  }
  return root;
}

/**
 * Evaluates a mode-0 exact-byte switch block (op 0x91 species / op 0x92 variant)
 * against a known constant value. Returns the selected branch body (or [] if unmatched
 * and no default branch exists).
 */
function selectExactSwitchBranch(blockNode, constVal) {
  for (const br of blockNode.branches) {
    if (br.kind === 'case' && br.args.length >= 1 && br.args[0] === constVal) {
      return br.body;
    }
  }
  for (const br of blockNode.branches) {
    if (br.kind === 'default') return br.body;
  }
  return [];
}

/**
 * Evaluates matcher mode 2 (op 0x98 deviant quest level: val <= caseVal, ARM32 0x859dc / 0x8e90c).
 * For non-deviant monsters (varId !== 4) in standard quests, 0x3a8da8 returns 0,
 * which always matches the first case with caseVal >= 0 and never enters higher/default EX branches.
 */
function selectMode2SwitchBranch(blockNode, constVal) {
  for (const br of blockNode.branches) {
    if (br.kind === 'case' && br.args.length >= 1 && constVal <= br.args[0]) {
      return br.body;
    }
  }
  for (const br of blockNode.branches) {
    if (br.kind === 'default') return br.body;
  }
  return [];
}

/**
 * Specializes an AST for a concrete (speciesId, variantId) pair by folding:
 *   - op 0x91 (em+0xb5f4, species ID, exact mode 0)
 *   - op 0x92 (em+0xb5f5, variant ID, exact mode 0)
 *   - op 0x98 (sQuest Special Permit Deviant level 0x3a8da8, mode 2): for non-deviants
 *     (variantId !== 4) in normal quests, 0x3a8da8 returns 0, folding out Deviant-level/EX branches.
 */
export function specializeAst(nodes, speciesId, variantId, stats = null) {
  const out = [];
  for (const n of nodes) {
    if (n.type === 'cmd') {
      out.push(n);
      continue;
    }
    if (n.op === 0x91) {
      if (stats) stats.op91Raw++;
      const picked = selectExactSwitchBranch(n, speciesId);
      if (n.inlineBody.length) out.push(...specializeAst(n.inlineBody, speciesId, variantId, stats));
      out.push(...specializeAst(picked, speciesId, variantId, stats));
      continue;
    }
    if (n.op === 0x92) {
      if (stats) stats.op92Raw++;
      const picked = selectExactSwitchBranch(n, variantId);
      if (n.inlineBody.length) out.push(...specializeAst(n.inlineBody, speciesId, variantId, stats));
      out.push(...specializeAst(picked, speciesId, variantId, stats));
      continue;
    }
    if (n.op === 0x98 && variantId !== 4) {
      if (stats) stats.op98FoldedNonDev++;
      const picked = selectMode2SwitchBranch(n, 0);
      if (n.inlineBody.length) out.push(...specializeAst(n.inlineBody, speciesId, variantId, stats));
      out.push(...specializeAst(picked, speciesId, variantId, stats));
      continue;
    }
    out.push({
      type: 'block',
      op: n.op,
      args: n.args,
      pos: n.pos,
      inlineBody: specializeAst(n.inlineBody, speciesId, variantId, stats),
      branches: n.branches.map(br => ({
        kind: br.kind,
        args: br.args,
        pos: br.pos,
        body: specializeAst(br.body, speciesId, variantId, stats),
      })),
    });
  }
  return out;
}

/**
 * Analyzes an entire parsed EMC for a specific monster (speciesId, variantId).
 */
export function analyzeEmcForMonster(emc, speciesId, variantId, label = '<emc>') {
  const rawStats = { op91Raw: 0, op92Raw: 0, op98FoldedNonDev: 0, totalEntriesRaw: 0, totalInsnsRaw: 0 };
  const sectionCounts = [];
  const nonemptySections = [];
  const astBySec = []; // astBySec[s][e] = specialized AST

  for (let s = 0; s < emc.sections.length; s++) {
    const sec = emc.sections[s];
    const entries = sec.entries;
    if (entries.length > 0) {
      nonemptySections.push(s);
      sectionCounts.push(`${s}:${entries.length}`);
    }
    const secAst = [];
    for (let e = 0; e < entries.length; e++) {
      rawStats.totalEntriesRaw++;
      rawStats.totalInsnsRaw += entries[e].ins.length;
      const ast = buildEmcAst(entries[e].ins, `${label}[s${s}:e${e}]`);
      secAst.push(specializeAst(ast, speciesId, variantId, rawStats));
    }
    astBySec.push(secAst);
  }

  // Reachability walk starting from all non-sec[1] root entries
  const visited = new Set(); // "s:e"
  const queue = [];
  for (let s = 0; s < astBySec.length; s++) {
    if (s === 1) continue; // sec[1] is sub-script library reached via op 0x14
    for (let e = 0; e < astBySec[s].length; e++) {
      const k = `${s}:${e}`;
      visited.add(k);
      queue.push([s, e]);
    }
  }

  const callEdges = new Set(); // "s:e->ts:te"
  const actionsAll = new Map(); // "grp:act" -> { count, weightSum, weightSites }
  const actionGroups = new Map(); // grp -> Set(act)
  const combatG7Acts = new Set();
  const vcall6fIds = new Set();
  const devlv98Cases = new Set();
  const hpPctCases = new Set();
  const combo6eEdges = new Set(); // "prevAct->grp:act"

  const gates = {
    rage: 0, rage2: 0, fatigue: 0, stamina: 0, hp_low: 0, hp_pct: 0,
    dist: 0, angle: 0, hemi: 0, elev_wall: 0,
    posture: 0, bitmask79: 0, vcall6f: 0, vcmd_a3: 0,
    rank6a: 0, devlv98: 0, target: 0, area: 0, combo6e: 0,
    op02Blocks: 0, op02BranchTotal: 0,
  };

  // Helper: collect all committed actions reachable from a sec[1]/sec[0] target (for op 0x6e combo edge attribution)
  const entryActionsCache = new Map();
  function collectEntryCommittedActions(s, e, activeStack = new Set()) {
    const k = `${s}:${e}`;
    if (entryActionsCache.has(k)) return entryActionsCache.get(k);
    if (activeStack.has(k)) return new Set();
    if (!astBySec[s] || !astBySec[s][e]) return new Set();
    activeStack.add(k);
    const acc = new Set();
    function walkCollect(nodes) {
      for (const n of nodes) {
        if (n.type === 'cmd') {
          if (n.op === 0x00 && n.args.length >= 2) acc.add(`${n.args[0]}:${n.args[1]}`);
          else if (n.op === 0x14 && n.args.length >= 1) {
            for (const a of collectEntryCommittedActions(1, n.args[0], activeStack)) acc.add(a);
          } else if (n.op === 0x20 && n.args.length >= 1) {
            for (const a of collectEntryCommittedActions(0, n.args[0], activeStack)) acc.add(a);
          }
        } else {
          walkCollect(n.inlineBody);
          for (const br of n.branches) walkCollect(br.body);
        }
      }
    }
    walkCollect(astBySec[s][e]);
    activeStack.delete(k);
    entryActionsCache.set(k, acc);
    return acc;
  }

  function recordAction(grp, act, activeWeight) {
    const key = `${grp}:${act}`;
    let rec = actionsAll.get(key);
    if (!rec) {
      rec = { count: 0, weightSum: 0, weightSites: 0 };
      actionsAll.set(key, rec);
    }
    rec.count++;
    if (activeWeight !== null) {
      rec.weightSum += activeWeight;
      rec.weightSites++;
    }
    if (!actionGroups.has(grp)) actionGroups.set(grp, new Set());
    actionGroups.get(grp).add(act);
    if (grp === 7) combatG7Acts.add(act);
  }

  function walkEntry(srcKey, nodes, activeWeight = null, activePrevActs = null) {
    for (const n of nodes) {
      if (n.type === 'cmd') {
        if (n.op === 0x00 && n.args.length >= 2) {
          const [grp, act] = n.args;
          recordAction(grp, act, activeWeight);
          if (activePrevActs) {
            for (const pa of activePrevActs) combo6eEdges.add(`${pa}->${grp}:${act}`);
          }
        } else if (n.op === 0x14 && n.args.length >= 1) {
          const te = n.args[0];
          const tk = `1:${te}`;
          callEdges.add(`${srcKey}->${tk}`);
          if (astBySec[1] && te < astBySec[1].length) {
            if (!visited.has(tk)) { visited.add(tk); queue.push([1, te]); }
            const leaves = (activePrevActs || activeWeight !== null) ? collectEntryCommittedActions(1, te) : null;
            if (activeWeight !== null && leaves && leaves.size > 0) {
              const share = activeWeight / leaves.size;
              for (const a of leaves) {
                let rec = actionsAll.get(a);
                if (!rec) { rec = { count: 0, weightSum: 0, weightSites: 0 }; actionsAll.set(a, rec); }
                rec.weightSum += share;
                rec.weightSites++;
              }
            }
            if (activePrevActs && leaves) {
              for (const a of leaves) {
                for (const pa of activePrevActs) combo6eEdges.add(`${pa}->${a}`);
              }
            }
          }
        } else if (n.op === 0x20 && n.args.length >= 1) {
          const te = n.args[0];
          const tk = `0:${te}`;
          callEdges.add(`${srcKey}->${tk}`);
          if (astBySec[0] && te < astBySec[0].length) {
            if (!visited.has(tk)) { visited.add(tk); queue.push([0, te]); }
            const leaves = (activePrevActs || activeWeight !== null) ? collectEntryCommittedActions(0, te) : null;
            if (activeWeight !== null && leaves && leaves.size > 0) {
              const share = activeWeight / leaves.size;
              for (const a of leaves) {
                let rec = actionsAll.get(a);
                if (!rec) { rec = { count: 0, weightSum: 0, weightSites: 0 }; actionsAll.set(a, rec); }
                rec.weightSum += share;
                rec.weightSites++;
              }
            }
            if (activePrevActs && leaves) {
              for (const a of leaves) {
                for (const pa of activePrevActs) combo6eEdges.add(`${pa}->${a}`);
              }
            }
          }
        } else if (n.op === 0x3a) {
          if (astBySec[10]) {
            for (let te = 0; te < astBySec[10].length; te++) {
              const tk = `10:${te}`;
              callEdges.add(`${srcKey}->${tk}`);
              if (!visited.has(tk)) { visited.add(tk); queue.push([10, te]); }
            }
          }
        } else if (n.op === 0xa3) {
          gates.vcmd_a3++;
        } else if (n.op === 0x96 || n.op === 0xa0) {
          gates.area++;
        }
        continue;
      }

      // Block node
      const info = EMC_OP_INFO[n.op];
      if (info && Object.prototype.hasOwnProperty.call(gates, info.cat)) {
        gates[info.cat]++;
      }
      if (n.op === 0x6f && n.args.length >= 1) {
        vcall6fIds.add(n.args[0]);
      } else if (n.op === 0x98) {
        for (const br of n.branches) {
          if (br.kind === 'case' && br.args.length >= 1) devlv98Cases.add(br.args[0]);
        }
      } else if (n.op === 0x5f) {
        for (const br of n.branches) {
          if (br.kind === 'case' && br.args.length >= 1) hpPctCases.add(br.args[0]);
        }
      }

      if (n.op === 0x02) {
        gates.op02Blocks++;
        gates.op02BranchTotal += n.branches.length;
        walkEntry(srcKey, n.inlineBody, activeWeight, activePrevActs);
        let usedWeight = 0;
        for (const br of n.branches) {
          let w;
          if (br.kind === 'case' && br.args.length >= 1) {
            w = br.args[0];
            usedWeight += w;
          } else {
            w = Math.max(0, 100 - usedWeight);
          }
          walkEntry(srcKey, br.body, w, activePrevActs);
        }
        continue;
      }

      if (n.op === 0x6e) {
        walkEntry(srcKey, n.inlineBody, activeWeight, activePrevActs);
        for (const br of n.branches) {
          if (br.kind === 'case' && br.args.length >= 1) {
            const nextPrev = activePrevActs ? new Set([...activePrevActs, br.args[0]]) : new Set([br.args[0]]);
            walkEntry(srcKey, br.body, activeWeight, nextPrev);
          } else {
            walkEntry(srcKey, br.body, activeWeight, activePrevActs);
          }
        }
        continue;
      }

      walkEntry(srcKey, n.inlineBody, activeWeight, activePrevActs);
      for (const br of n.branches) {
        walkEntry(srcKey, br.body, activeWeight, activePrevActs);
      }
    }
  }

  for (let qi = 0; qi < queue.length; qi++) {
    const [s, e] = queue[qi];
    walkEntry(`${s}:${e}`, astBySec[s][e], null, null);
  }

  // Also count how many op 0x92 blocks inside the raw EMC have distinct branches for var=4 vs var=0
  let op92DiffBlocks = 0;
  function countOp92Diff(nodes, spId) {
    for (const n of nodes) {
      if (n.type !== 'block') continue;
      if (n.op === 0x91) {
        countOp92Diff(n.inlineBody, spId);
        countOp92Diff(selectExactSwitchBranch(n, spId), spId);
      } else if (n.op === 0x92) {
        const b4 = selectExactSwitchBranch(n, 4);
        const b0 = selectExactSwitchBranch(n, 0);
        if (b4 !== b0) op92DiffBlocks++;
        countOp92Diff(n.inlineBody, spId);
        for (const br of n.branches) countOp92Diff(br.body, spId);
      } else {
        countOp92Diff(n.inlineBody, spId);
        for (const br of n.branches) countOp92Diff(br.body, spId);
      }
    }
  }
  for (let s = 0; s < emc.sections.length; s++) {
    for (let e = 0; e < emc.sections[s].entries.length; e++) {
      const rawAst = buildEmcAst(emc.sections[s].entries[e].ins, `${label}[raw:s${s}:e${e}]`);
      countOp92Diff(rawAst, speciesId);
    }
  }

  return {
    rawStats,
    nonemptySections,
    sectionCounts,
    sectionEntryMap: new Map(emc.sections.map((sec, i) => [i, sec.entries.length])),
    reachableEntries: visited.size,
    actionsAll,
    actionGroups,
    combatG7Acts,
    vcall6fIds,
    devlv98Cases,
    hpPctCases,
    callEdges,
    combo6eEdges,
    gates,
    op92DiffBlocks,
  };
}

// ============================================================================
// 2. Clean-Room MT Framework XFS\0 & MTD\0 (rMapTimeData) Parsers
// ============================================================================

/**
 * Strict fail-closed MT Framework XFS\0 binary deserializer (ARM32 0x82fb14..0x8307bc)
 * via shared canonical `lib/xfs.mjs` (major===0x10, classIdx===0x7fff NULL, type 0x14 = 16 B MtVector4).
 */
export function parseXfs(buf, label = '<xfs>') {
  return parseXfsCanonical(buf, label, { arrayMode: 'ordered', stringEncoding: 'utf8' });
}

/**
 * Strict fail-closed MTD\0 (rMapTimeData) parser (ARM32 0x3cc328..0x3cc664).
 * Layout: "MTD\0" + u32 version (0x0c0122af) + u32 count (28) + count * 86 B records.
 * Each 86 B record = 4 x u16 area bitmasks (+0x08..+0x0e in mem) + 13 x 3 x u16 stay timers (+0x10..+0x5c).
 */
export function parseMtd(buf, label = '<mtd>') {
  if (!Buffer.isBuffer(buf) || buf.length < 12 || buf.subarray(0, 4).toString('ascii') !== MTD_MAGIC) {
    throw new Error(`${label}: bad MTD magic or truncated header`);
  }
  const version = buf.readUInt32LE(4);
  if (version !== MTD_VERSION) {
    throw new Error(`${label}: unexpected MTD version 0x${version.toString(16)}`);
  }
  const count = buf.readUInt32LE(8);
  const expectedLen = 12 + count * MTD_RECORD_BYTES;
  if (buf.length !== expectedLen) {
    throw new Error(`${label}: MTD length ${buf.length} != expected ${expectedLen} (count=${count})`);
  }
  const maps = [];
  for (let m = 0; m < count; m++) {
    const base = 12 + m * MTD_RECORD_BYTES;
    const masks = [
      buf.readUInt16LE(base + 0),
      buf.readUInt16LE(base + 2),
      buf.readUInt16LE(base + 4),
      buf.readUInt16LE(base + 6),
    ];
    const timers = [];
    for (let a = 0; a < 13; a++) {
      const to = base + 8 + a * 6;
      timers.push([buf.readUInt16LE(to), buf.readUInt16LE(to + 2), buf.readUInt16LE(to + 4)]);
    }
    maps.push({ mapId: m, masks, timers });
  }
  return { version, count, maps };
}

function maskToAreaList(mask) {
  const out = [];
  for (let bit = 0; bit < 16; bit++) {
    if (mask & (1 << bit)) out.push(bit);
  }
  return out;
}

function getXfsItems(xfs) {
  const rf = xfs.root?.props?.RouteFindDataResource;
  if (!rf || !rf.props || !Array.isArray(rf.props.mpArray)) return [];
  return rf.props.mpArray.filter(Boolean);
}

/**
 * Extracts structured per-map ecology records from the 5 parsed ecology files for one unit.
 */
function buildEcologyByMap(files, unitLabel) {
  const byMap = new Map(); // mapId -> { mtd, linkSets, eatSets, patrolSets, selectSets }
  const ensure = (m) => {
    let rec = byMap.get(m);
    if (!rec) {
      rec = { mtd: null, linkSets: [], eatSets: [], patrolSets: [], selectSets: [] };
      byMap.set(m, rec);
    }
    return rec;
  };

  // 1. map_info (MTD)
  if (files.map_info) {
    const mtd = parseMtd(files.map_info.data, `${unitLabel}:map_info`);
    for (const m of mtd.maps) {
      const hasAny = m.masks.some(v => v !== 0) || m.timers.some(t => t[0] || t[1] || t[2]);
      if (hasAny) ensure(m.mapId).mtd = m;
    }
  }

  // 2. area_link (XFS)
  if (files.area_link) {
    const xfs = parseXfs(files.area_link.data, `${unitLabel}:area_link`);
    for (const setObj of getXfsItems(xfs)) {
      const mapNo = setObj.props.mMapNo;
      const kind = setObj.props.mKind;
      const rows = (setObj.props.mAreaSelDataArray?.props?.mpArray || []).filter(Boolean);
      const edges = [];
      for (let srcIdx = 0; srcIdx < rows.length; srcIdx++) {
        const p = rows[srcIdx].props;
        // Sanity check: for active srcIdx >= 1, self-distance A<srcIdx> is 0 when any area is reachable
        const vals = [];
        for (let dst = 1; dst <= 12; dst++) {
          const key = `A${String(dst).padStart(2, '0')}`;
          const hop = p[key];
          vals.push(hop);
          if (hop === 1 && srcIdx >= 1) {
            edges.push(`${srcIdx}->${dst}`);
          }
        }
        if (srcIdx >= 1 && srcIdx <= 12 && vals.some(v => v >= 0)) {
          const selfHop = p[`A${String(srcIdx).padStart(2, '0')}`];
          if (selfHop !== 0) {
            throw new Error(`${unitLabel}:area_link map=${mapNo} kind=${kind} src=${srcIdx} selfHop=${selfHop} != 0`);
          }
        }
      }
      ensure(mapNo).linkSets.push({ kind, rowCount: rows.length, edges });
    }
  }

  // 3. area_eat (XFS — read stamina/prob pairs positionally to avoid non-ASCII schema keys)
  if (files.area_eat) {
    const xfs = parseXfs(files.area_eat.data, `${unitLabel}:area_eat`);
    for (const setObj of getXfsItems(xfs)) {
      const mapNo = setObj.props.mMapNo;
      const rows = (setObj.props.mAreaSelDataArray?.props?.mpArray || []).filter(Boolean);
      for (const r of rows) {
        const op = r.orderedProps;
        const status = op[0]?.value ?? 0;
        const pairs = [];
        for (let k = 0; k < 4; k++) {
          const stam = op[1 + k * 2]?.value;
          const prob = op[2 + k * 2]?.value;
          if (stam !== undefined && prob !== undefined && (stam !== -1 || prob !== -1)) {
            pairs.push(`(${stam},${prob}%)`);
          }
        }
        ensure(mapNo).eatSets.push({ status, pairs });
      }
    }
  }

  // 4. area_patrol (XFS)
  if (files.area_patrol) {
    const xfs = parseXfs(files.area_patrol.data, `${unitLabel}:area_patrol`);
    for (const setObj of getXfsItems(xfs)) {
      const mapNo = setObj.props.mMapNo;
      const areaNo = setObj.props.mAreaNo;
      const index = setObj.props.mIndex;
      const pts = (setObj.props.mAreaDataArray?.props?.mpArray || []).filter(Boolean).map(pt => ({
        pos: pt.props.mPointPos,
        radius: pt.props.mRadius,
        moveNo: pt.props.mMoveNo,
        actNo: pt.props.mActNo,
        flag: pt.props.mFlag,
      }));
      ensure(mapNo).patrolSets.push({ areaNo, index, pts });
    }
  }

  // 5. area_select (XFS)
  if (files.area_select) {
    const xfs = parseXfs(files.area_select.data, `${unitLabel}:area_select`);
    for (const setObj of getXfsItems(xfs)) {
      const mapNo = setObj.props.mMapNo;
      const areaNo = setObj.props.mAreaNo;
      const rows = (setObj.props.mAreaSelDataArray?.props?.mpArray || []).filter(Boolean).map(r => {
        const p = r.props;
        const nexts = [];
        for (let k = 1; k <= 4; k++) {
          const na = p[`Next${k}Area`];
          const nr = p[`Next${k}Rand`];
          if (na !== undefined && na !== -1 && nr !== -1) nexts.push(`${na}:${nr}%`);
        }
        return {
          status: p.Status,
          routeNo: p.RouteNo,
          param: p.Param,
          backArea: p.BackArea,
          nexts,
        };
      });
      ensure(mapNo).selectSets.push({ areaNo, rows });
    }
  }

  return byMap;
}

// ============================================================================
// 3. Synthetic Positive & Negative Self-Tests (--selftest)
// ============================================================================

function buildSyntheticEmc(secEntriesBytes) {
  const nsec = 21;
  const headerSize = EMC_HEADER_SIZE + nsec * 16; // 352 B
  const entryTables = [];
  const scripts = [];
  let cursor = headerSize;

  const descBuf = Buffer.alloc(nsec * 16);
  const tableOffsets = new Array(nsec).fill(0);
  for (let s = 0; s < nsec; s++) {
    const arr = secEntriesBytes[s] || [];
    descBuf.writeUInt32LE(arr.length, s * 16);
    if (arr.length > 0) {
      tableOffsets[s] = cursor;
      descBuf.writeUInt32LE(cursor, s * 16 + 4);
      cursor += arr.length * 16;
    }
  }

  for (let s = 0; s < nsec; s++) {
    const arr = secEntriesBytes[s] || [];
    if (!arr.length) continue;
    const tbl = Buffer.alloc(arr.length * 16);
    for (let e = 0; e < arr.length; e++) {
      const sb = Buffer.from(arr[e]);
      tbl.writeUInt32LE(sb.length, e * 16);
      tbl.writeUInt32LE(cursor, e * 16 + 4);
      scripts.push(sb);
      cursor += sb.length;
    }
    entryTables.push(tbl);
  }

  const hdr = Buffer.alloc(EMC_HEADER_SIZE);
  hdr.write('EMC\0', 0, 'ascii');
  hdr.writeUInt32LE(EMC_VERSION, 4);
  hdr.writeUInt32LE(nsec, 8);
  return Buffer.concat([hdr, descBuf, ...entryTables, ...scripts]);
}

function buildSyntheticXfs({ mapNo = 5, pointX = 123.5, radius = 100.0 } = {}) {
  // Build minimal valid XFS with 2 classes:
  // class 0 (root): RouteFindDataResource (type 1, class)
  // class 1 (item): mMapNo (type 8 s8), mPointPos (type 0x14 vec4), mRadius (type 0x0c f32)
  const strBuf = Buffer.from('RouteFindDataResource\0mMapNo\0mPointPos\0mRadius\0', 'ascii');
  const clsOffTableSize = 8; // 2 * u32
  const c0Off = clsOffTableSize; // 8
  const c0Size = 8 + 40; // 48
  const c1Off = c0Off + c0Size; // 56
  const c1Size = 8 + 3 * 40; // 128
  const strBase = c1Off + c1Size; // 184
  const schemaSize = strBase + strBuf.length;

  const schema = Buffer.alloc(schemaSize);
  schema.writeUInt32LE(c0Off, 0);
  schema.writeUInt32LE(c1Off, 4);
  // class 0
  schema.writeUInt32LE(0x11111111, c0Off);
  schema.writeUInt32LE(1, c0Off + 4);
  schema.writeUInt32LE(strBase + 0, c0Off + 8); // RouteFindDataResource
  schema[c0Off + 12] = 0x01; // class
  schema.writeUInt16LE(4, c0Off + 14);
  // class 1
  schema.writeUInt32LE(0x22222222, c1Off);
  schema.writeUInt32LE(3, c1Off + 4);
  // prop 0: mMapNo (s8)
  schema.writeUInt32LE(strBase + 22, c1Off + 8);
  schema[c1Off + 12] = 0x08;
  schema.writeUInt16LE(1, c1Off + 14);
  // prop 1: mPointPos (vec4 = 0x14, 16 B)
  schema.writeUInt32LE(strBase + 29, c1Off + 48);
  schema[c1Off + 52] = 0x14;
  schema.writeUInt16LE(16, c1Off + 54);
  // prop 2: mRadius (f32 = 0x0c, 4 B)
  schema.writeUInt32LE(strBase + 39, c1Off + 88);
  schema[c1Off + 92] = 0x0c;
  schema.writeUInt16LE(4, c1Off + 94);
  strBuf.copy(schema, strBase);

  // Build class 1 payload: count(1)+s8(mapNo) + count(1)+f32[4] + count(1)+f32(radius)
  const c1Body = Buffer.alloc(4 + 1 + 4 + 16 + 4 + 4);
  let p = 0;
  c1Body.writeUInt32LE(1, p); p += 4;
  c1Body.writeInt8(mapNo, p); p += 1;
  c1Body.writeUInt32LE(1, p); p += 4;
  c1Body.writeFloatLE(pointX, p); c1Body.writeFloatLE(2.0, p + 4); c1Body.writeFloatLE(3.0, p + 8); c1Body.writeFloatLE(0.0, p + 12); p += 16;
  c1Body.writeUInt32LE(1, p); p += 4;
  c1Body.writeFloatLE(radius, p); p += 4;

  const c1Obj = Buffer.alloc(8 + c1Body.length);
  c1Obj.writeUInt16LE((1 << 1) | 1, 0);
  c1Obj.writeUInt16LE(1, 2);
  c1Obj.writeUInt32LE(4 + c1Body.length, 4);
  c1Body.copy(c1Obj, 8);

  const c0Body = Buffer.alloc(4 + c1Obj.length);
  c0Body.writeUInt32LE(1, 0);
  c1Obj.copy(c0Body, 4);

  const c0Obj = Buffer.alloc(8 + c0Body.length);
  c0Obj.writeUInt16LE((0 << 1) | 1, 0);
  c0Obj.writeUInt16LE(0, 2);
  c0Obj.writeUInt32LE(4 + c0Body.length, 4);
  c0Body.copy(c0Obj, 8);

  const hdr = Buffer.alloc(0x18);
  hdr.write('XFS\0', 0, 'ascii');
  hdr.writeUInt16LE(16, 4);
  hdr.writeUInt16LE(0, 6);
  hdr.writeUInt32LE(2, 8);
  hdr.writeUInt32LE(0, 12);
  hdr.writeUInt32LE(2, 16);
  hdr.writeUInt32LE(schemaSize, 20);
  return Buffer.concat([hdr, schema, c0Obj]);
}

function buildSyntheticMtd({ map5Active = 0x04be, map5Eat = 0x0080, map5Sleep = 0x0020, t1 = [90, 30, 180] } = {}) {
  const count = 28;
  const buf = Buffer.alloc(12 + count * MTD_RECORD_BYTES);
  buf.write(MTD_MAGIC, 0, 'ascii');
  buf.writeUInt32LE(MTD_VERSION, 4);
  buf.writeUInt32LE(count, 8);
  const base = 12 + 5 * MTD_RECORD_BYTES;
  buf.writeUInt16LE(map5Active, base + 0);
  buf.writeUInt16LE(map5Eat, base + 2);
  buf.writeUInt16LE(map5Sleep, base + 4);
  buf.writeUInt16LE(0, base + 6);
  buf.writeUInt16LE(t1[0], base + 8 + 1 * 6);
  buf.writeUInt16LE(t1[1], base + 8 + 1 * 6 + 2);
  buf.writeUInt16LE(t1[2], base + 8 + 1 * 6 + 4);
  return buf;
}

function assert(cond, msg) {
  if (!cond) throw new Error(`SELFTEST ASSERT FAILED: ${msg}`);
}

function assertThrows(fn, msg) {
  let threw = false;
  try { fn(); } catch { threw = true; }
  if (!threw) throw new Error(`SELFTEST EXPECTED THROW: ${msg}`);
}

const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');

export function runSelfTest() {
  // --- 1. EMC positive control: variant switch op 0x92 + species op 0x91 + weight op 0x02 + combo op 0x6e + loop break op 0x31 sub=3 ---
  const sec0Entry0 = [
    // op 0x91 species switch: case 1 -> body
    0x91, 0x00,
    0x91, 0x01, 0x01,
      // op 0x92 variant switch: case 4 (deviant) -> weight 70 to 7:99 + op 0x6f(20) + op 0x98(15) + call_sec1(0); default (base) -> weight 30 to 7:10
      0x92, 0x00,
      0x92, 0x01, 0x04,
        0x1c, 0x00, // if_rage
          0x6f, 0x00, 0x14, // vcall6f(20)
            0x6f, 0x01, 0x01,
              0x98, 0x00,
                0x98, 0x01, 0x0f, // devlv98 <= 15
                  0x02, 0x00,
                    0x02, 0x01, 0x46, 0x00, 0x07, 0x63, // w=70 -> 7:99
                    0x02, 0x02, 0x14, 0x00,             // default -> call_sec1(0)
                  0x02, 0xff,
              0x98, 0xff,
          0x6f, 0xff,
        0x1c, 0xff,
      0x92, 0x02,
        0x02, 0x00,
          0x02, 0x01, 0x1e, 0x00, 0x07, 0x0a, // w=30 -> 7:10
          0x02, 0x02, 0x14, 0x00,             // default -> call_sec1(0)
        0x02, 0xff,
      0x92, 0xff,
      // Shared op 0x98 deviant-level gate (outside op 0x92): base (var=0) folds to level=0 (case 15), deviant (var=4) unlocks DEFAULT EX action 7:199
      0x98, 0x00,
        0x98, 0x01, 0x0f, 0x00, 0x07, 0x0b, // lv<=15 -> 7:11
        0x98, 0x02, 0x00, 0x07, 0xc7,       // EX default -> 7:199
      0x98, 0xff,
      // op 0x31 loop with sub=3 break (verified 0x85a84; LEN_TABLE[0x31]=0x82 -> sub=0 takes 2 args)
      0x31, 0x00, 0x02, 0x00,
        0x31, 0x03,
      0x31, 0xff,
    0x91, 0xff,
    0xff,
  ];
  const sec1Entry0 = [
    // op 0x6e prev action 80 -> commit 7:42
    0x6e, 0x00,
    0x6e, 0x01, 0x50, 0x00, 0x07, 0x2a,
    0x6e, 0xff,
    0xff,
  ];
  const emcBuf = buildSyntheticEmc({ 0: [sec0Entry0], 1: [sec1Entry0] });
  const emcMutant = Buffer.from(emcBuf);
  emcMutant[emcMutant.length - 4] ^= 0x01; // flip action ID
  assert(sha256(emcBuf) !== sha256(emcMutant), 'EMC baseline vs mutant SHA-256 must differ');

  const emcParsed = parseEmc(emcBuf, 'syn_emc');
  const anBase = analyzeEmcForMonster(emcParsed, 1, 0, 'syn_base');
  const anDev = analyzeEmcForMonster(emcParsed, 1, 4, 'syn_dev');

  assert(anBase.actionsAll.has('7:10') && !anBase.actionsAll.has('7:99'), 'Base must reach 7:10 only');
  assert(anDev.actionsAll.has('7:99') && !anDev.actionsAll.has('7:10'), 'Deviant must reach 7:99 only');
  assert(anBase.actionsAll.has('7:11') && !anBase.actionsAll.has('7:199'), 'Base must fold op 0x98 to level=0 and skip EX 7:199');
  assert(anDev.actionsAll.has('7:11') && anDev.actionsAll.has('7:199'), 'Deviant must unlock EX 7:199 via op 0x98 default');
  assert(anDev.actionsAll.has('7:42') && anBase.actionsAll.has('7:42'), 'Both must reach sec1 7:42 via op 0x14');
  assert(anDev.combo6eEdges.has('80->7:42'), 'Combo edge 80->7:42 must be extracted');
  assert(anDev.vcall6fIds.has(20) && !anBase.vcall6fIds.has(20), 'Deviant-only op 0x6f(20) must be isolated');
  assert(anDev.devlv98Cases.has(15) && !anBase.devlv98Cases.has(15), 'Deviant-only op 0x98(15) must be isolated');
  assert(anDev.op92DiffBlocks === 1, `Expected 1 differential op 0x92 block, got ${anDev.op92DiffBlocks}`);

  // EMC negative controls
  const badEmcMagic = Buffer.from(emcBuf); badEmcMagic[0] = 0x58;
  assertThrows(() => parseEmc(badEmcMagic, 'neg_magic'), 'EMC bad magic');
  const badEmcVer = Buffer.from(emcBuf); badEmcVer.writeUInt32LE(0xdeadbeef, 4);
  assertThrows(() => parseEmc(badEmcVer, 'neg_ver'), 'EMC bad version');
  const unbalancedEmc = buildSyntheticEmc({ 0: [[0x1c, 0x00, 0x00, 0x07, 0x01, 0xff]] });
  assertThrows(() => analyzeEmcForMonster(parseEmc(unbalancedEmc, 'neg_unbal'), 1, 0, 'neg_unbal'), 'EMC unbalanced block');

  // --- 2. XFS positive & negative controls ---
  const xfsBuf = buildSyntheticXfs({ mapNo: 5, pointX: 123.5, radius: 100.0 });
  const xfsMut = buildSyntheticXfs({ mapNo: 22, pointX: 999.0, radius: 50.0 });
  assert(sha256(xfsBuf) !== sha256(xfsMut), 'XFS baseline vs mutant SHA-256 must differ');

  const xfsParsed = parseXfs(xfsBuf, 'syn_xfs');
  const item = xfsParsed.root.props.RouteFindDataResource;
  assert(item.props.mMapNo === 5, 'XFS mMapNo');
  assert(Math.abs(item.props.mPointPos[0] - 123.5) < 1e-4, 'XFS vec4 mPointPos[0]');
  assert(Math.abs(item.props.mRadius - 100.0) < 1e-4, 'XFS f32 mRadius');

  const badXfsMagic = Buffer.from(xfsBuf); badXfsMagic[0] = 0x00;
  assertThrows(() => parseXfs(badXfsMagic, 'neg_xfs_magic'), 'XFS bad magic');
  const badXfsVer = Buffer.from(xfsBuf); badXfsVer.writeUInt16LE(0x9999, 4);
  assertThrows(() => parseXfs(badXfsVer, 'neg_xfs_ver'), 'XFS bad major version');
  const truncXfs = xfsBuf.subarray(0, xfsBuf.length - 4);
  assertThrows(() => parseXfs(truncXfs, 'neg_xfs_trunc'), 'XFS truncated payload');
  const trailXfs = Buffer.concat([xfsBuf, Buffer.from([0x00])]);
  assertThrows(() => parseXfs(trailXfs, 'neg_xfs_trail'), 'XFS trailing byte');

  // --- 3. MTD positive & negative controls ---
  const mtdBuf = buildSyntheticMtd();
  const mtdMut = buildSyntheticMtd({ map5Eat: 0x0082 });
  assert(sha256(mtdBuf) !== sha256(mtdMut), 'MTD baseline vs mutant SHA-256 must differ');
  const mtdParsed = parseMtd(mtdBuf, 'syn_mtd');
  assert(mtdParsed.count === 28, 'MTD 28 maps');
  assert(mtdParsed.maps[5].masks[0] === 0x04be && mtdParsed.maps[5].masks[1] === 0x0080, 'MTD map 5 masks');
  assert(mtdParsed.maps[5].timers[1].join('/') === '90/30/180', 'MTD map 5 area 1 timers');

  const badMtdMagic = Buffer.from(mtdBuf); badMtdMagic[0] = 0x58;
  assertThrows(() => parseMtd(badMtdMagic, 'neg_mtd_magic'), 'MTD bad magic');
  const badMtdVer = Buffer.from(mtdBuf); badMtdVer.writeUInt32LE(0x12345678, 4);
  assertThrows(() => parseMtd(badMtdVer, 'neg_mtd_ver'), 'MTD bad version');
  assertThrows(() => parseMtd(mtdBuf.subarray(0, mtdBuf.length - 2), 'neg_mtd_len'), 'MTD wrong byte length');

  console.log('SELFTEST PASS: EMC (pos+3 neg), XFS (pos+3 neg), MTD (pos+3 neg), mutant SHA-256 verified.');
}

// ============================================================================
// 4. Full Corpus Run (--run)
// ============================================================================

function loadMonsterNameLookup(namesJsonPath) {
  const byEmid = new Map();
  if (fs.existsSync(namesJsonPath)) {
    const arr = JSON.parse(fs.readFileSync(namesJsonPath, 'utf8'));
    for (const row of arr) {
      byEmid.set(row.emid, { en: row.en || '', chs: row.chs || '' });
    }
  }
  return byEmid;
}

function loadLocationNameLookup(locJsonPath) {
  const byId = new Map();
  if (fs.existsSync(locJsonPath)) {
    const arr = JSON.parse(fs.readFileSync(locJsonPath, 'utf8'));
    for (const row of arr) {
      byId.set(row._id, row.name || '');
    }
  }
  return byId;
}

function sanitizeTsv(v) {
  return String(v ?? '').replace(/[\t\r\n]/g, ' ');
}

function sortActionKeys(arr) {
  return [...arr].sort((a, b) => {
    const [ag, aa] = a.split(':').map(Number);
    const [bg, ba] = b.split(':').map(Number);
    return ag !== bg ? ag - bg : aa - ba;
  });
}

function computeActionAvgWeight(rec) {
  if (!rec || rec.weightSites === 0) return null;
  return rec.weightSum / rec.weightSites;
}

export function runBuild({ arcDir, outDir, namesJson = DEFAULT_NAMES_JSON, locationsJson = DEFAULT_LOCATIONS_JSON } = {}) {
  if (!arcDir) throw new Error('Missing arcDir: pass --arc-dir <dir> or set MHGU_ARC_DIR / MHGU_ROMFS');
  if (!outDir) throw new Error('Missing outDir: pass --out-dir <dir> or set MHGU_KB_OUT');
  const nameByEmid = loadMonsterNameLookup(namesJson);
  const locNameById = loadLocationNameLookup(locationsJson);

  const arcFiles = fs.readdirSync(arcDir)
    .filter(f => /^em\d{3}_\d{2}\.arc$/i.test(f))
    .sort();

  const emcRows = [];
  const ecoRows = [];
  const analysisByCode = new Map();

  let totalEmcParsed = 0;
  let totalXfsParsed = 0;
  let totalMtdParsed = 0;

  for (const f of arcFiles) {
    const emCode = f.replace(/\.arc$/i, '').toLowerCase();
    const m = emCode.match(/^em(\d{3})_(\d{2})$/);
    const emId = parseInt(m[1], 10);
    const varId = parseInt(m[2], 10);
    const packedEmid = (varId << 8) | emId;
    const rawNames = nameByEmid.get(packedEmid) || { en: emCode, chs: emCode };
    const names = {
      en: rawNames.en && rawNames.en.trim() ? rawNames.en.trim() : emCode,
      chs: rawNames.chs && rawNames.chs.trim() ? rawNames.chs.trim() : '-',
    };

    const arcBuf = fs.readFileSync(path.join(arcDir, f));
    const arc = readArc(arcBuf, f);

    // 1. EMC
    const emcEntries = arc.entries.filter(e => e.typeHash === TYPE_EMC);
    if (emcEntries.length !== 1) {
      throw new Error(`${emCode}: expected 1 EMC entry, found ${emcEntries.length}`);
    }
    const emcEnt = emcEntries[0];
    const emcData = inflateEntry(arcBuf, emcEnt, f);
    const emcSha = sha256(emcData);
    const emcParsed = parseEmc(emcData, `${emCode}:${emcEnt.name}`);
    totalEmcParsed++;

    const an = analyzeEmcForMonster(emcParsed, emId, varId, emCode);
    const emcShared = !emcEnt.name.toLowerCase().includes(`${emCode}_cmdtbl`) ? 1 : 0;

    analysisByCode.set(emCode, {
      emCode, emId, varId, names, emcPath: emcEnt.name, emcShared,
      emcBytes: emcData.length, emcSha, an,
    });

    const grpCountsStr = [...an.actionGroups.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([g, s]) => `${g}:${s.size}`)
      .join('|') || '-';
    const combatG7Str = [...an.combatG7Acts].sort((a, b) => a - b).join(',') || '-';
    const vcallStr = [...an.vcall6fIds].sort((a, b) => a - b).join(',') || '-';
    const devlvStr = [...an.devlv98Cases].sort((a, b) => a - b).join(',') || '-';
    const avgWeightBranches = an.gates.op02Blocks > 0
      ? (an.gates.op02BranchTotal / an.gates.op02Blocks).toFixed(2)
      : '0.00';
    const comboSample = [...an.combo6eEdges].sort().slice(0, 12).join('|') || '-';

    emcRows.push([
      emCode, emId, varId, names.chs, names.en, varId === 4 ? 1 : 0,
      emcEnt.name, emcShared, emcData.length, emcSha.slice(0, 12),
      an.nonemptySections.join(',') || '-',
      an.sectionCounts.join('|') || '-',
      an.rawStats.totalEntriesRaw,
      an.rawStats.totalInsnsRaw,
      an.reachableEntries,
      an.actionsAll.size,
      an.combatG7Acts.size,
      grpCountsStr,
      combatG7Str,
      `op91=${an.rawStats.op91Raw},op92=${an.rawStats.op92Raw}`,
      `rage=${an.gates.rage},rage2=${an.gates.rage2},fatigue=${an.gates.fatigue},stamina=${an.gates.stamina},hp_low=${an.gates.hp_low},hp_pct=${an.gates.hp_pct}`,
      `dist=${an.gates.dist},angle=${an.gates.angle},hemi=${an.gates.hemi},elev_wall=${an.gates.elev_wall}`,
      `posture=${an.gates.posture},bitmask79=${an.gates.bitmask79},vcall6f=${an.gates.vcall6f},vcmd_a3=${an.gates.vcmd_a3},rank6a=${an.gates.rank6a},devlv98=${an.gates.devlv98},target=${an.gates.target}`,
      vcallStr,
      devlvStr,
      an.gates.op02Blocks,
      avgWeightBranches,
      an.callEdges.size,
      an.gates.combo6e,
      an.combo6eEdges.size,
      comboSample,
    ]);

    // 2. Ecology (group by unit basename so Nakarkos em084_00 + ems099_00 are both cleanly preserved)
    const ecoByUnit = new Map();
    for (const e of arc.entries) {
      const tag = ECO_TYPE_HASHES[e.typeHash];
      if (!tag) continue;
      const unitBase = path.win32.basename(e.name).toLowerCase();
      if (!ecoByUnit.has(unitBase)) ecoByUnit.set(unitBase, {});
      const data = inflateEntry(arcBuf, e, f);
      ecoByUnit.get(unitBase)[tag] = { name: e.name, data };
      if (tag === 'map_info') totalMtdParsed++;
      else totalXfsParsed++;
    }

    for (const [ecoUnit, unitFiles] of [...ecoByUnit.entries()].sort()) {
      const byMap = buildEcologyByMap(unitFiles, `${emCode}/${ecoUnit}`);
      const mapIds = [...byMap.keys()].sort((a, b) => a - b);
      if (mapIds.length === 0) {
        ecoRows.push([
          emCode, ecoUnit, names.chs, names.en, 0, 'NONE',
          '-', '-', '-', '-', '-', 0, '-', '-', 0, 0, '-', 0, '-',
        ]);
        continue;
      }
      for (const mapId of mapIds) {
        const rec = byMap.get(mapId);
        const mtd = rec.mtd;
        const activeList = mtd ? maskToAreaList(mtd.masks[0]) : [];
        const eatList = mtd ? maskToAreaList(mtd.masks[1]) : [];
        const sleepList = mtd ? maskToAreaList(mtd.masks[2]) : [];
        const auxList = mtd ? maskToAreaList(mtd.masks[3]) : [];
        const timersStr = mtd
          ? mtd.timers
            .map((t, a) => (t[0] || t[1] || t[2]) ? `A${a}:${t[0]}/${t[1]}/${t[2]}` : null)
            .filter(Boolean)
            .join('|') || '-'
          : '-';

        const primaryLink = rec.linkSets.find(x => x.kind === 1) || rec.linkSets[0];
        const linkEdgesStr = primaryLink && primaryLink.edges.length
          ? primaryLink.edges.join(',')
          : '-';

        const eatStr = rec.eatSets.length
          ? rec.eatSets.map(e => `St${e.status}:${e.pairs.join('|') || 'none'}`).join(';')
          : '-';

        const patrolPtsTotal = rec.patrolSets.reduce((acc, ps) => acc + ps.pts.length, 0);
        const patrolSummary = rec.patrolSets.length
          ? rec.patrolSets.map(ps => {
            const p0 = ps.pts[0];
            const ptStr = p0
              ? `r=${Math.round(p0.radius)},mv=${p0.moveNo},act=${p0.actNo},pt0=(${Math.round(p0.pos[0])},${Math.round(p0.pos[1])},${Math.round(p0.pos[2])})`
              : 'empty';
            return `A${ps.areaNo}#${ps.index}:n=${ps.pts.length},${ptStr}`;
          }).join('|')
          : '-';

        const selectStr = rec.selectSets.length
          ? rec.selectSets.map(ss => {
            const rStrs = ss.rows.map(r => `st=${r.status},rt=${r.routeNo},bk=${r.backArea}->${r.nexts.join(',') || 'none'}`);
            return `A${ss.areaNo}[${rStrs.join(';')}]`;
          }).join('|')
          : '-';

        ecoRows.push([
          emCode, ecoUnit, names.chs, names.en, mapId,
          locNameById.get(mapId) || `Map_${mapId}`,
          activeList.join(',') || '-',
          eatList.join(',') || '-',
          sleepList.join(',') || '-',
          auxList.join(',') || '-',
          timersStr,
          rec.linkSets.length,
          linkEdgesStr,
          eatStr,
          rec.patrolSets.length,
          patrolPtsTotal,
          patrolSummary,
          rec.selectSets.length,
          selectStr,
        ]);
      }
    }
  }

  // 3. Build 18 Deviants vs Base AI Diff Matrix
  const deviantCodes = [...analysisByCode.keys()].filter(k => k.endsWith('_04')).sort();
  const diffRows = [];
  for (const devCode of deviantCodes) {
    const baseCode = devCode.replace(/_04$/, '_00');
    const dev = analysisByCode.get(devCode);
    const base = analysisByCode.get(baseCode);
    if (!base) throw new Error(`Missing base monster ${baseCode} for deviant ${devCode}`);

    const sameBytes = dev.emcSha === base.emcSha;
    const emcMode = sameBytes ? 'SHARED_EMC_OP92' : 'DEDICATED_EMC';

    // Section count delta
    const secDeltas = [];
    for (let s = 0; s < 21; s++) {
      const dc = dev.an.sectionEntryMap.get(s) || 0;
      const bc = base.an.sectionEntryMap.get(s) || 0;
      if (dc !== bc) secDeltas.push(`${s}:${dc - bc > 0 ? '+' : ''}${dc - bc}`);
    }
    const secDeltaStr = secDeltas.length ? secDeltas.join('|') : 'SAME_TABLE';

    // Added / Removed actions
    const addedActs = sortActionKeys([...dev.an.actionsAll.keys()].filter(k => !base.an.actionsAll.has(k)));
    const removedActs = sortActionKeys([...base.an.actionsAll.keys()].filter(k => !dev.an.actionsAll.has(k)));
    const addedG7 = addedActs.filter(k => k.startsWith('7:')).length;
    const removedG7 = removedActs.filter(k => k.startsWith('7:')).length;

    // Reweighted shared actions (comparing op 0x02 average weight & weight sum)
    const shifts = [];
    for (const [actKey, dRec] of dev.an.actionsAll.entries()) {
      const bRec = base.an.actionsAll.get(actKey);
      if (!bRec) continue;
      const dw = computeActionAvgWeight(dRec);
      const bw = computeActionAvgWeight(bRec);
      if (dw !== null && bw !== null && (Math.abs(dw - bw) >= 0.5 || dRec.weightSum !== bRec.weightSum)) {
        const delta = dw - bw;
        shifts.push({
          actKey,
          bw, dw,
          bSum: bRec.weightSum, dSum: dRec.weightSum,
          score: Math.abs(delta) * 10 + Math.abs(dRec.weightSum - bRec.weightSum),
        });
      }
    }
    shifts.sort((a, b) => b.score - a.score || a.actKey.localeCompare(b.actKey));
    const topShiftsStr = shifts.slice(0, 10)
      .map(x => `${x.actKey}(avg:${x.bw.toFixed(1)}->${x.dw.toFixed(1)},sum:${Math.round(x.bSum)}->${Math.round(x.dSum)})`)
      .join('|') || '-';

    // Condition gate deltas
    const gateKeys = ['rage', 'rage2', 'fatigue', 'stamina', 'hp_low', 'hp_pct', 'dist', 'angle', 'posture', 'bitmask79', 'vcall6f', 'vcmd_a3', 'rank6a', 'devlv98', 'combo6e'];
    const gateDeltas = [];
    for (const gk of gateKeys) {
      const dv = dev.an.gates[gk] - base.an.gates[gk];
      if (dv !== 0) gateDeltas.push(`${gk}:${dv > 0 ? '+' : ''}${dv}`);
    }

    const addedVcall6f = [...dev.an.vcall6fIds].filter(id => !base.an.vcall6fIds.has(id)).sort((a, b) => a - b);
    const devlvCases = [...dev.an.devlv98Cases].sort((a, b) => a - b);
    const addedCombos = [...dev.an.combo6eEdges].filter(e => !base.an.combo6eEdges.has(e)).sort();
    const removedCombos = [...base.an.combo6eEdges].filter(e => !dev.an.combo6eEdges.has(e)).sort();

    let mechNote;
    if (!sameBytes) {
      mechNote = dev.an.op92DiffBlocks > 0 ? 'DEDICATED_CMD_TBL+OP92' : 'DEDICATED_CMD_TBL';
    } else if (dev.an.op92DiffBlocks > 0) {
      mechNote = 'SHARED_CMD_TBL_OP92_BRANCHES';
    } else {
      mechNote = 'SHARED_CMD_TBL_ZERO_OP92_DELTA_CPP_HOOKS';
    }

    diffRows.push([
      devCode, baseCode, dev.names.chs, base.names.chs, dev.names.en,
      emcMode, dev.emcBytes, base.emcBytes, secDeltaStr, dev.an.op92DiffBlocks,
      dev.an.actionsAll.size, base.an.actionsAll.size,
      addedActs.join(',') || '-',
      removedActs.join(',') || '-',
      addedG7, removedG7,
      shifts.length, topShiftsStr,
      gateDeltas.join(',') || 'NONE',
      addedVcall6f.join(',') || '-',
      devlvCases.join(',') || '-',
      addedCombos.length, removedCombos.length,
      addedCombos.slice(0, 10).join('|') || '-',
      mechNote,
    ]);
  }

  // Write the 3 TSVs
  fs.mkdirSync(outDir, { recursive: true });

  const emcHeader = [
    'em_code', 'em_id', 'var_id', 'name_chs', 'name_en', 'is_deviant',
    'emc_path', 'emc_shared', 'emc_size_bytes', 'emc_sha256_12',
    'nonempty_sections', 'section_entry_counts', 'total_entries_raw', 'total_insns_raw',
    'reachable_entries_specialized', 'unique_actions_all', 'unique_actions_combat_g7',
    'action_group_counts', 'combat_g7_act_ids', 'raw_species_var_switches',
    'cond_rage_fatigue_hp', 'cond_spatial', 'cond_state_rank_vcall',
    'vcall6f_query_ids', 'devlv98_thresholds', 'weight_blocks_op02', 'weight_branches_avg',
    'call_graph_edges', 'combo_op6e_gates', 'combo_op6e_edge_count', 'combo_op6e_sample_edges',
  ];

  const diffHeader = [
    'dev_code', 'base_code', 'dev_name_chs', 'base_name_chs', 'dev_name_en',
    'emc_mode', 'dev_emc_bytes', 'base_emc_bytes', 'section_count_delta', 'op92_variant_blocks',
    'dev_unique_actions', 'base_unique_actions', 'added_actions', 'removed_actions',
    'added_combat_g7_count', 'removed_combat_g7_count', 'reweighted_actions_count', 'top_weight_shifts',
    'cond_gate_deltas', 'added_vcall6f_ids', 'devlv98_cases_dev',
    'added_combo6e_edges_count', 'removed_combo6e_edges_count', 'added_combo6e_sample',
    'diff_mechanism_note',
  ];

  const ecoHeader = [
    'em_code', 'eco_unit', 'name_chs', 'name_en', 'map_id', 'map_name_en',
    'mtd_active_areas', 'mtd_eat_areas', 'mtd_sleep_nest_areas', 'mtd_mask3_aux_areas',
    'mtd_area_stay_timers', 'link_kinds_count', 'link_direct_edges', 'eat_rules',
    'patrol_area_count', 'patrol_waypoints_total', 'patrol_summary',
    'select_area_count', 'select_transitions',
  ];

  const writeTsv = (filePath, header, rows) => {
    const lines = [header.join('\t'), ...rows.map(r => r.map(sanitizeTsv).join('\t'))];
    const content = lines.join('\n') + '\n';
    fs.writeFileSync(filePath, content, 'utf8');
    return { path: filePath, rows: rows.length, lines: lines.length, bytes: Buffer.byteLength(content, 'utf8'), sha256: sha256(Buffer.from(content, 'utf8')) };
  };

  const fEmc = writeTsv(path.join(outDir, 'gu-emc-ai-summary-all.tsv'), emcHeader, emcRows);
  const fDiff = writeTsv(path.join(outDir, 'gu-deviant-vs-base-ai-diff.tsv'), diffHeader, diffRows);
  const fEco = writeTsv(path.join(outDir, 'gu-ecology-routing-all.tsv'), ecoHeader, ecoRows);

  console.log(`RUN COMPLETE: monsters=${arcFiles.length}, EMC=${totalEmcParsed}, XFS=${totalXfsParsed}, MTD=${totalMtdParsed}`);
  for (const r of [fEmc, fDiff, fEco]) {
    console.log(`  ${path.basename(r.path)}: rows=${r.rows} lines=${r.lines} bytes=${r.bytes} sha256=${r.sha256}`);
  }
}

// ============================================================================
// 5. CLI Entrypoint
// ============================================================================

const USAGE_TEXT =
  'Usage: node MHGU/tools/mhgu/build-monster-ai-ecology-kb.mjs --selftest | --run ' +
  '[--arc-dir <dir>] [--out-dir <dir>] [--names-json <file>] [--locations-json <file>]\n' +
  '  Env: MHGU_ARC_DIR or MHGU_ROMFS, MHGU_KB_OUT (or MHGU_KB_OUT_DIR)';

function parseArgs(argv) {
  const opts = {
    selftest: false,
    run: false,
    arcDir: resolveEnemyArcDirFromEnv(),
    outDir: process.env.MHGU_KB_OUT || process.env.MHGU_KB_OUT_DIR || null,
    namesJson: DEFAULT_NAMES_JSON,
    locationsJson: DEFAULT_LOCATIONS_JSON,
  };
  const nextVal = (flag, idx) => {
    if (idx + 1 >= argv.length || argv[idx + 1].startsWith('--')) {
      throw new Error(`Missing value for ${flag}`);
    }
    return argv[idx + 1];
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--selftest') opts.selftest = true;
    else if (a === '--run') opts.run = true;
    else if (a === '--arc-dir') { opts.arcDir = nextVal(a, i); i++; }
    else if (a === '--out-dir' || a === '--out') { opts.outDir = nextVal(a, i); i++; }
    else if (a === '--names-json') { opts.namesJson = nextVal(a, i); i++; }
    else if (a === '--locations-json') { opts.locationsJson = nextVal(a, i); i++; }
    else {
      throw new Error(`Unknown CLI argument: ${a}`);
    }
  }
  return opts;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let opts;
  try {
    opts = parseArgs(process.argv);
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
      console.error(`ERROR: --run requires --arc-dir (or MHGU_ARC_DIR / MHGU_ROMFS) and --out-dir (or MHGU_KB_OUT).\n${USAGE_TEXT}`);
      process.exit(2);
    }
    runBuild(opts);
  }
}
