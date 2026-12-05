/**
 * Flow toward stairs: a faithful port of reference/src/borg/borg-flow-stairs.c
 * (borg_flow_cost_stair, borg_flow_stair_less/more/both).
 *
 * ADAPTATION. Upstream, borg_update fills track_less / track_more as the borg
 * sees stairs. Perception (perceive.ts) does not track stairs, so
 * syncStairsFromMap rebuilds the two tracks from the borg's own remembered map
 * (FEAT_LESS / FEAT_MORE grids) before each stair flow. This is the same data
 * the C borg would hold; only the moment of collection differs.
 */

import type { AgentCommand } from "@rpgm-tools/neo-angband-core";
import type { BorgContext } from "../context.js";
import type { BorgWorld } from "../world/model.js";
import {
  Spell,
  borgHeroismLevel,
  borgSpellFail,
} from "../item/magic.js";
import { AUTO_MAX_X, AUTO_MAX_Y, BI, FEAT, trait } from "./flow-consts.js";
import {
  borgFlowClear,
  borgFlowCommit,
  borgFlowEnqueueGrid,
  borgFlowOld,
  borgFlowSpread,
  dataIdx,
  type FlowState,
} from "./flow.js";

/**
 * Track the stairs the remembered map shows (borg-update.c:491-525). Each staircase is
 * added once, in the order the scan finds it, and a full list takes no more. The level
 * arrival empties both lists (borg-update.c:2166). The C runs this scan for the visible
 * panel on every decision; this port has no panel, so it scans the whole remembered map.
 */
export function borgTrackStairs(world: BorgWorld, flow: FlowState): void {
  for (let y = 0; y < AUTO_MAX_Y; y++) {
    for (let x = 0; x < AUTO_MAX_X; x++) {
      const feat = world.map.at(x, y).feat;
      const track = feat === FEAT.LESS ? flow.less : feat === FEAT.MORE ? flow.more : null;
      if (!track) continue;
      let i = 0;
      while (i < track.num && !(track.x[i] === x && track.y[i] === y)) i++;
      if (i === track.num && i < track.size) track.add(y, x);
    }
  }
}

/** The flow routines call this before they read the tracks; perception has already run it. */
export function syncStairsFromMap(ctx: BorgContext, flow: FlowState): void {
  borgTrackStairs(ctx.world, flow);
}

/**
 * borg_flow_cost_stair: number of steps from (x, y) to the given up-stair; 0 if
 * unreachable ("go off leash"). Runs its own non-optimized spread from the stair.
 */
export function borgFlowCostStair(
  ctx: BorgContext,
  flow: FlowState,
  y: number,
  x: number,
  bStair: number,
): number {
  borgFlowClear(flow);

  if (bStair === -1) return 0;

  borgFlowEnqueueGrid(ctx, flow, flow.less.y[bStair]!, flow.less.x[bStair]!);
  borgFlowSpread(ctx, flow, 250, false, false, false, bStair, false);

  const cost = flow.cost[dataIdx(x, y)]!;
  if (cost === 255) return 0;
  return cost;
}

/**
 * borg_flow_stair_both: flee the level via the nearest usable stair (up or down).
 */
export function borgFlowStairBoth(
  ctx: BorgContext,
  flow: FlowState,
  why: number,
  sneak: boolean,
): AgentCommand | null {
  const w = ctx.world;
  syncStairsFromMap(ctx, flow);

  if (!flow.less.num && !flow.more.num) return null;

  /* Don't go down hungry/low-food unless fleeing a scary town */
  if (
    !w.self.goal.fleeing &&
    !w.facts.scaryGuyOnLevel &&
    !flow.less.num &&
    flow.avoidance <= Math.trunc((trait(w, BI.CURHP) * 15) / 10) &&
    (trait(w, BI.ISWEAK) || trait(w, BI.ISHUNGRY) || trait(w, BI.FOOD) < 2)
  )
    return null;

  /* No diving without light */
  if (
    trait(w, BI.LIGHT) === 0 &&
    trait(w, BI.CDEPTH) !== 0 &&
    w.self.munchkinMode === false
  )
    return null;

  borgFlowClear(flow);

  for (let i = 0; i < flow.less.num; i++) {
    if (w.map.at(flow.less.x[i]!, flow.less.y[i]!).kill) continue;
    borgFlowEnqueueGrid(ctx, flow, flow.less.y[i]!, flow.less.x[i]!);
  }
  for (let i = 0; i < flow.more.num; i++) {
    if (w.map.at(flow.more.x[i]!, flow.more.y[i]!).kill) continue;
    borgFlowEnqueueGrid(ctx, flow, flow.more.y[i]!, flow.more.x[i]!);
  }

  borgFlowSpread(ctx, flow, 250, false, false, false, -1, sneak);

  if (!borgFlowCommit(ctx, flow, why)) return null;
  return borgFlowOld(ctx, flow, why);
}

/**
 * borg_flow_stair_less: flow toward up-stairs.
 */
export function borgFlowStairLess(
  ctx: BorgContext,
  flow: FlowState,
  why: number,
  sneak: boolean,
): AgentCommand | null {
  const w = ctx.world;

  /* forced to go up (down) */
  if (flow.hooks.forceDescend) return null;

  syncStairsFromMap(ctx, flow);
  if (!flow.less.num) return null;

  borgFlowClear(flow);

  for (let i = 0; i < flow.less.num; i++) {
    if (w.map.at(flow.less.x[i]!, flow.less.y[i]!).kill) continue;
    borgFlowEnqueueGrid(ctx, flow, flow.less.y[i]!, flow.less.x[i]!);
  }

  if (trait(w, BI.CLEVEL) > 35 || trait(w, BI.LIGHT) === 0) {
    borgFlowSpread(ctx, flow, 250, true, false, false, -1, sneak);
  } else {
    borgFlowSpread(ctx, flow, 250, false, !flow.borgDesperate, false, -1, sneak);
  }

  if (!borgFlowCommit(ctx, flow, why)) return null;
  return borgFlowOld(ctx, flow, why);
}

/**
 * borg_flow_stair_more: flow toward down-stairs.
 */
export function borgFlowStairMore(
  ctx: BorgContext,
  flow: FlowState,
  why: number,
  sneak: boolean,
  brave: boolean,
): AgentCommand | null {
  const w = ctx.world;
  syncStairsFromMap(ctx, flow);

  if (!flow.more.num) return null;

  /* If up-stairs exist, filter use of them */
  if (flow.less.num) {
    if (
      !w.self.lunalMode &&
      !w.self.munchkinMode &&
      !brave &&
      !flow.hooks.preparedToDescend(w)
    )
      return null;

    if (
      !brave &&
      trait(w, BI.CDEPTH) &&
      !w.facts.scaryGuyOnLevel &&
      (trait(w, BI.ISWEAK) || trait(w, BI.ISHUNGRY) || trait(w, BI.FOOD) < 2)
    )
      return null;

    if (
      trait(w, BI.CDEPTH) &&
      trait(w, BI.CLEVEL) < 25 &&
      trait(w, BI.GOLD) < 25000 &&
      flow.hooks.countSell(w) >= 13 &&
      !w.self.munchkinMode
    )
      return null;

    if (trait(w, BI.LIGHT) === 0 && w.self.munchkinMode === false) return null;
  }

  /* Don't head for stairs while recalling */
  if (w.self.goal.recalling) return null;

  borgFlowClear(flow);

  for (let i = 0; i < flow.more.num; i++) {
    if (w.map.at(flow.more.x[i]!, flow.more.y[i]!).kill) continue;
    borgFlowEnqueueGrid(ctx, flow, flow.more.y[i]!, flow.more.x[i]!);
  }

  borgFlowSpread(ctx, flow, 250, true, false, false, -1, sneak);

  if (!borgFlowCommit(ctx, flow, why)) return null;
  return borgFlowOld(ctx, flow, why);
}

/**
 * borg_prep_leave_level_spells (borg-flow-stairs.c:252): buff before stepping
 * onto a staircase, in upstream's order -- haste, resistance, mana channel,
 * berserk strength, heroism, rapid regeneration, smite evil, venom, protection
 * from evil and blessing. Each sets
 * `noRestPrep` so the borg does not immediately rest the buff away, and each
 * returns as soon as one casts, so a full set takes one turn per spell.
 *
 * A borg that is running away does not stop to buff, and neither does one below
 * 60 percent mana. A non-caster falls straight through: every branch needs a
 * spell it does not have.
 */
export function borgPrepLeaveLevelSpells(
  ctx: BorgContext,
): AgentCommand | null {
  const w = ctx.world;
  const self = w.self;
  const temp = self.temp;

  /* If we are running away, just run. */
  if (self.goal.fleeing) return null;

  /* If we are low on mana, do not prep. */
  if (trait(w, BI.CURSP) < Math.trunc((trait(w, BI.MAXSP) * 6) / 10)) return null;

  if (!temp.fast && !temp.sprint) {
    const cmd = borgSpellFail(ctx, Spell.HASTE_SELF, 15);
    if (cmd) {
      self.noRestPrep = 5000;
      return cmd;
    }
  }

  if (
    Number(temp.resFire) +
      Number(temp.resAcid) +
      Number(temp.resElec) +
      Number(temp.resCold) <
    3
  ) {
    const cmd = borgSpellFail(ctx, Spell.RESISTANCE, 15);
    if (cmd) {
      self.noRestPrep = 21000;
      return cmd;
    }
  }

  if (!temp.fastcast) {
    const cmd = borgSpellFail(ctx, Spell.MANA_CHANNEL, 15);
    if (cmd) {
      self.noRestPrep = 6000;
      return cmd;
    }
  }

  if (!temp.berserk) {
    const cmd = borgSpellFail(ctx, Spell.BERSERK_STRENGTH, 15);
    if (cmd) {
      self.noRestPrep = 10000;
      return cmd;
    }
  }

  if (!temp.hero && trait(w, BI.CLEVEL) > borgHeroismLevel(ctx)) {
    const cmd = borgSpellFail(ctx, Spell.HEROISM, 15);
    if (cmd) {
      self.noRestPrep = 3000;
      return cmd;
    }
  }

  if (!temp.regen) {
    const cmd = borgSpellFail(ctx, Spell.RAPID_REGENERATION, 15);
    if (cmd) {
      self.noRestPrep = 6000;
      return cmd;
    }
  }

  if (!temp.smiteEvil && !trait(w, BI.WS_EVIL)) {
    const cmd = borgSpellFail(ctx, Spell.SMITE_EVIL, 15);
    if (cmd) {
      self.noRestPrep = 21000;
      return cmd;
    }
  }

  if (!temp.venom && !trait(w, BI.WB_POIS2) && !trait(w, BI.WB_POIS)) {
    const cmd = borgSpellFail(ctx, Spell.VENOM, 15);
    if (cmd) {
      self.noRestPrep = 18000;
      return cmd;
    }
  }

  /* The Borg protects itself before leaving (borg-flow-stairs.c:325-342). */
  if (!temp.protFromEvil) {
    const cmd = borgSpellFail(ctx, Spell.PROTECTION_FROM_EVIL, 15);
    if (cmd) {
      self.noRestPrep = trait(w, BI.CLEVEL) * 1000;
      return cmd;
    }
  }
  if (!temp.bless) {
    const cmd = borgSpellFail(ctx, Spell.BLESS, 15) ?? borgSpellFail(ctx, Spell.DEMON_BANE, 15);
    if (cmd) {
      self.noRestPrep = 11000;
      return cmd;
    }
  }

  return null;
}
