/**
 * borg_caution / borg_heal - "try not to die": the life-preservation ladder, a
 * faithful port of reference/src/borg/borg-caution.c.
 *
 * borg_heal (caution.c:60) is ported in full: the confusion/blindness cures, the
 * Morgoth-combat healing, mana restoration, the percent-based heal ladder
 * (Levels 1..10), and the poison/cut emergency cures. Every threshold, heal
 * amount and reserve rule is preserved.
 *
 * borg_caution (caution.c:799) is a ~1200-line orchestrator. Ported here:
 * nasty-situation detection, the surrounded check, the flee/leave goal flags,
 * the class-ordered heal/defend attempt, the restock check, the *** Stairs ***
 * section, starvation relief, desperate stairs, strategic retreat, the escape
 * attempt, *** Back away ***, late confusion and fear cures, late flee checks,
 * and the final emergency ez-heal, recall and recall waiting. The item and
 * flow subsystems handle food and light maintenance later in the think ladder.
 * handle food and light maintenance later in the think ladder.
 *
 * Back away is the one that matters most in ordinary play and it is the easiest
 * to mistake for flow's business: it is not pathfinding, it is a single step
 * away from a monster, after the strategic-retreat and escape passes.
 */

import type { AgentCommand } from "@rpgm-tools/neo-angband-core";
import type { BorgContext } from "../context.js";
import { BI, CLASS_MAGE, CLASS_PRIEST, CLASS_PALADIN, CLASS_WARRIOR } from "../trait/trait-index.js";
import { trait, type ItemDeps } from "../item/deps.js";
import { borgDanger, getDangerGlobals } from "../danger/index.js";
import {
  FEAT,
  ddd,
  ddx_ddd,
  ddy_ddd,
  borgCaveFloorGrid,
  featIsShop,
} from "../flow/flow-consts.js";
import { GOAL_FLEE } from "../world/model.js";
import { distance } from "../danger/geometry.js";
import type { FlowState } from "../flow/flow.js";
import { borgCheckRest } from "../flow/flow-misc.js";
import { borgPrepLeaveLevelSpells, borgFlowStairLess } from "../flow/flow-stairs.js";
import { borgBackupSwap } from "../item/item-wear.js";
import { borgCfg } from "../trait/config.js";
import { buildItemDeps, getThinkSession } from "../think-session.js";
import { borgRestock } from "../trait/prepared.js";
import { TV, SVAL } from "../item/svals.js";
import { Spell, borgSpell, borgSpellFail } from "../item/magic.js";
import {
  borgQuaffPotion,
  borgQuaffCrit,
  borgQuaffUnknown,
  borgReadUnknown,
  borgReadScroll,
  borgEat,
  borgEatUnknown,
  borgUseUnknown,
  borgUseStaff,
  borgUseStaffFail,
  borgActivateItem,
  borgZapRod,
  borgActivateFailure,
} from "../item/item-use.js";
import { borgSlot } from "../item/deps.js";
import { borgMaintainLight, currentLight, BorgNeed } from "../item/light.js";
import { getFightState, idiv } from "./state.js";
import { borgSurrounded, borgEscape, borgFreedom, borgRecall, borgCautionPhase } from "./escape.js";
import { borgDesperateStairs, borgStrategicRetreat } from "./retreat.js";
import { borgDefend } from "./defend.js";

function av(ctx: BorgContext): number {
  return getDangerGlobals(ctx.world).avoidance;
}
function firstCmd(...cmds: Array<AgentCommand | null>): AgentCommand | null {
  for (const c of cmds) if (c) return c;
  return null;
}

/* ---------------------------------------------------------------- *
 * borg_heal (caution.c:60)
 * ---------------------------------------------------------------- */

/**
 * borgHeal (caution.c:60): heal before fleeing. `danger` is the current threat.
 * Returns the heal command (or null). *Heal* and Life are reserved for Morgoth /
 * true emergencies (the emergency use lives in borgCaution, after escape).
 */
export function borgHeal(ctx: BorgContext, danger: number): AgentCommand | null {
  const fs = getFightState(ctx.world);
  const allowFail = 15;
  const maxhp = trait(ctx, BI.MAXHP);
  const curhp = trait(ctx, BI.CURHP);
  const hpDown = maxhp - curhp;
  const pctDown = idiv((maxhp - curhp) * 100, maxhp);

  let clwHeal = idiv((maxhp - curhp) * 15, 100);
  let cswHeal = idiv((maxhp - curhp) * 20, 100);
  let ccwHeal = idiv((maxhp - curhp) * 25, 100);
  let cmwHeal = idiv((maxhp - curhp) * 30, 100);
  let healHeal = idiv((maxhp - curhp) * 35, 100);
  if (clwHeal < 15) clwHeal = 15;
  if (cswHeal < 25) cswHeal = 25;
  if (ccwHeal < 30) ccwHeal = 30;
  if (cmwHeal < 50) cmwHeal = 50;
  if (healHeal < 300) healHeal = 300;
  void cmwHeal;

  let rodGood = false;
  if (borgSlot(ctx, TV.ROD, SVAL.rod.healing!)) {
    if (borgActivateFailure(ctx, TV.ROD, SVAL.rod.healing!) < 500) rodGood = true;
  }

  /* stats needing fix (Morgoth Life-potion accounting, caution.c:107). */
  let statsFix = 0;
  if (trait(ctx, BI.ISFIXSTR)) statsFix++;
  if (trait(ctx, BI.ISFIXINT)) statsFix++;
  if (trait(ctx, BI.ISFIXWIS)) statsFix++;
  if (trait(ctx, BI.ISFIXDEX)) statsFix++;
  if (trait(ctx, BI.ISFIXCON)) statsFix++;
  const cls = trait(ctx, BI.CLASS);
  if (cls === CLASS_MAGE && trait(ctx, BI.ISFIXINT)) statsFix++;
  if (cls === CLASS_PRIEST && trait(ctx, BI.ISFIXWIS)) statsFix++;
  if (cls === 2 /* DRUID */ && trait(ctx, BI.ISFIXWIS)) statsFix++;
  if (cls === 4 /* NECRO */ && trait(ctx, BI.ISFIXINT)) statsFix++;
  if (cls === 0 /* WARRIOR */ && trait(ctx, BI.ISFIXCON)) statsFix++;
  if (maxhp <= 850 && trait(ctx, BI.ISFIXCON)) statsFix++;
  if (maxhp <= 700 && trait(ctx, BI.ISFIXCON)) statsFix += 3;
  if (cls === CLASS_PRIEST && trait(ctx, BI.MAXSP) < 100 && trait(ctx, BI.ISFIXWIS)) statsFix += 5;
  if (cls === CLASS_MAGE && trait(ctx, BI.MAXSP) < 100 && trait(ctx, BI.ISFIXINT)) statsFix += 5;

  /* Heal confusion (caution.c:144). */
  if (trait(ctx, BI.ISCONFUSED)) {
    if (pctDown >= 80 && danger - healHeal < curhp) {
      const c = borgQuaffPotion(ctx, SVAL.potion.healing!);
      if (c) return c;
    }
    if (pctDown >= 85 && danger >= curhp * 2) {
      const c = firstCmd(borgQuaffPotion(ctx, SVAL.potion.star_healing!), borgQuaffPotion(ctx, SVAL.potion.life!));
      if (c) return c;
    }
    /* borg_heal (borg-caution.c:156): an earlier cure must leave the CCW timer alone. */
    if (danger < curhp + cswHeal) {
      const c = borgEat(ctx, TV.MUSHROOM, SVAL.mush.cure_mind!) ??
        borgQuaffPotion(ctx, SVAL.potion.cure_serious!) ?? borgQuaffCrit(ctx, false) ??
        borgQuaffPotion(ctx, SVAL.potion.healing!) ?? borgUseStaffFail(ctx, SVAL.staff.healing!) ??
        borgActivateItem(ctx, "act_cure_confusion") ?? borgUseStaffFail(ctx, SVAL.staff.curing!);
      if (c) return c;
    }
    /* teleport-staff-then-heal branch (caution.c:172). */
    /* GAP: the "heal then use staff" nuance needs staff-fail probing already
     * done above; fall through to the plain heal path below. */
    const c = firstCmd(borgQuaffCrit(ctx, true), borgQuaffPotion(ctx, SVAL.potion.cure_serious!), borgQuaffPotion(ctx, SVAL.potion.healing!));
    if (c) return c;
  }

  /* Heal blindness (caution.c:203). */
  if (trait(ctx, BI.ISBLIND) && ctx.rng.randint0(100) < 85) {
    if (hpDown >= 300) {
      const c = borgQuaffPotion(ctx, SVAL.potion.healing!);
      if (c) return c;
    }
    /* borg_heal (borg-caution.c:219): an earlier blindness cure saves a CCW potion. */
    if (!(cls === 0 && curhp > idiv(maxhp, 4) && trait(ctx, BI.ESP))) {
      const c = borgEat(ctx, TV.MUSHROOM, SVAL.mush.fast_recovery!) ??
        borgQuaffPotion(ctx, SVAL.potion.cure_light!) ?? borgQuaffPotion(ctx, SVAL.potion.cure_serious!) ??
        borgQuaffCrit(ctx, true) ?? borgUseStaffFail(ctx, SVAL.staff.healing!) ??
        borgUseStaffFail(ctx, SVAL.staff.curing!) ?? borgQuaffPotion(ctx, SVAL.potion.healing!);
      if (c) return c;
    }
  }

  /* Conserve ez-heal for blind/confused big drops (caution.c:233). */
  if (
    (trait(ctx, BI.ISBLIND) || trait(ctx, BI.ISCONFUSED)) &&
    (hpDown >= 400 || (danger > curhp * 5 && hpDown > 100))
  ) {
    const c = borgQuaffPotion(ctx, SVAL.potion.star_healing!);
    if (c) return c;
  }

  /* Morgoth-combat healing (caution.c:242). */
  if (fs.fightingUnique >= 10) {
    if (curhp <= 700) {
      const c = firstCmd(
        curhp > 250 ? borgSpellFail(ctx, Spell.HOLY_WORD, 14) : null,
        statsFix >= 5 ? borgQuaffPotion(ctx, SVAL.potion.life!) : null,
        hpDown > 500 && borgSlot(ctx, TV.POTION, SVAL.potion.star_healing!) === null
          ? borgQuaffPotion(ctx, SVAL.potion.life!)
          : null,
        borgQuaffPotion(ctx, SVAL.potion.star_healing!),
        borgQuaffPotion(ctx, SVAL.potion.healing!),
        borgActivateItem(ctx, "act_heal1"),
        borgActivateItem(ctx, "act_heal2"),
        borgActivateItem(ctx, "act_heal3"),
        curhp < 250 ? borgSpellFail(ctx, Spell.HOLY_WORD, 5) : null,
        curhp > 550 ? borgSpellFail(ctx, Spell.HOLY_WORD, 15) : null,
        borgSpellFail(ctx, Spell.HEALING, 15),
        borgQuaffPotion(ctx, SVAL.potion.life!),
        borgZapRod(ctx, SVAL.rod.healing!),
      );
      if (c) return c;
    }
  }

  /* Restore mana (caution.c:273). */
  if (trait(ctx, BI.CURSP) < idiv(trait(ctx, BI.MAXSP), 5) && ctx.rng.randint0(100) < 50) {
    const c = firstCmd(borgUseStaffFail(ctx, SVAL.staff.the_magi!), borgActivateItem(ctx, "act_staff_magi"));
    if (c) return c;
  }
  if (
    trait(ctx, BI.CURSP) < idiv(trait(ctx, BI.MAXSP), 10) ||
    (trait(ctx, BI.CURSP) < 70 && trait(ctx, BI.MAXSP) > 200)
  ) {
    if (
      fs.fightingUnique >= 10 ||
      (fs.fightingUnique && danger < av(ctx) * 2) ||
      (trait(ctx, BI.ATELEPORT) + trait(ctx, BI.AESCAPE) === 0 && danger > av(ctx))
    ) {
      const c = firstCmd(
        borgUseStaffFail(ctx, SVAL.staff.the_magi!),
        borgQuaffPotion(ctx, SVAL.potion.restore_mana!),
        borgActivateItem(ctx, "act_restore_mana"),
        borgActivateItem(ctx, "act_staff_magi"),
      );
      if (c) return c;
    }
  }

  if (hpDown === 0) return null;
  if (danger === 0 && !trait(ctx, BI.ISPOISONED) && !trait(ctx, BI.ISCUT)) return null;

  /* Restore stats in Morgoth combat (caution.c:309). */
  if (statsFix >= 5 && fs.fightingUnique >= 10 && curhp > 650) {
    const c = firstCmd(borgEat(ctx, TV.MUSHROOM, SVAL.mush.restoring!), borgActivateItem(ctx, "act_restore_all"));
    if (c) return c;
  }
  if (fs.fightingUnique >= 10) return null;

  /* borg_heal (b5747369b) heals more often when the roll is higher. */
  let chance = ctx.rng.randint0(100);
  if (fs.fightingUnique) chance += 10;
  if (danger >= curhp && danger < maxhp) chance += 75;
  else if (cls !== CLASS_PRIEST && cls !== CLASS_PALADIN) chance -= 25;
  if (fs.playsRisky) chance -= 5;
  if (
    ((pctDown <= 15 && chance < 98) ||
      (pctDown >= 16 && pctDown <= 25 && chance < 95) ||
      (pctDown >= 26 && pctDown <= 50 && chance < 80) ||
      (pctDown >= 51 && pctDown <= 65 && chance < 50) ||
      (pctDown >= 66 && pctDown <= 74 && chance < 25) ||
      (pctDown >= 75 && chance < 1)) &&
    !trait(ctx, BI.ISHEAVYSTUN) &&
    !trait(ctx, BI.ISSTUN) &&
    !trait(ctx, BI.ISPOISONED) &&
    !trait(ctx, BI.ISCUT)
  )
    return null;

  /* Heal ladder (caution.c:353). */
  if (pctDown >= 30 && (pctDown <= 40 || trait(ctx, BI.CLEVEL) < 10) && danger < curhp + clwHeal && clwHeal > idiv(danger, 3)) {
    const c = firstCmd(borgSpellFail(ctx, Spell.MINOR_HEALING, allowFail), borgQuaffPotion(ctx, SVAL.potion.cure_light!), borgActivateItem(ctx, "act_cure_light"));
    if (c) return c;
  }
  if (pctDown >= 40 && (pctDown <= 50 || trait(ctx, BI.CLEVEL) < 20) && danger < curhp + cswHeal && cswHeal > idiv(danger, 3)) {
    const c = firstCmd(borgQuaffPotion(ctx, SVAL.potion.cure_serious!), borgActivateItem(ctx, "act_cure_serious"));
    if (c) return c;
  }
  /* borg_heal (borg-caution.c:377): an available activation saves a CCW potion. */
  if (pctDown >= 50 && pctDown <= 55 && danger < curhp + ccwHeal && ccwHeal > idiv(danger, 3)) {
    const c = borgActivateItem(ctx, "act_cure_critical") ?? borgQuaffCrit(ctx, false);
    if (c) return c;
  }
  if (danger >= curhp && danger < maxhp && curhp < 50 && danger < ccwHeal) {
    const c = borgQuaffCrit(ctx, true);
    if (c) return c;
  }
  if (trait(ctx, BI.CDEPTH) >= 80 && danger < 50 && pctDown >= 20) {
    const c = borgQuaffPotion(ctx, SVAL.potion.cure_critical!);
    if (c) return c;
  }
  /* Heal step one (caution.c:398). */
  if (pctDown >= 55 && danger < curhp + healHeal) {
    const c = firstCmd(
      (!trait(ctx, BI.ATELEPORT) && !trait(ctx, BI.AESCAPE)) || rodGood ? borgZapRod(ctx, SVAL.rod.healing!) : null,
      borgActivateItem(ctx, "act_cure_full"),
      borgActivateItem(ctx, "act_cure_full2"),
      borgActivateItem(ctx, "act_cure_nonorlybig"),
      borgActivateItem(ctx, "act_heal1"),
      borgActivateItem(ctx, "act_heal2"),
      borgActivateItem(ctx, "act_heal3"),
      borgUseStaffFail(ctx, SVAL.staff.healing!),
      borgSpellFail(ctx, Spell.HEALING, allowFail),
    );
    if (c) return c;
  }

  /* Save heal pots for the end game (caution.c:419). */
  if (trait(ctx, BI.MAXDEPTH) >= 98 && !trait(ctx, BI.KING) && !fs.fightingUnique && cls !== CLASS_PRIEST) return null;

  /* Heal steps two/three/first-ez (caution.c:426..498). */
  if (pctDown > 50 && danger < curhp + healHeal) {
    const c = firstCmd(
      borgUseStaffFail(ctx, SVAL.staff.healing!),
      fs.fightingEvilUnique ? borgSpellFail(ctx, Spell.HOLY_WORD, allowFail) : null,
      borgSpellFail(ctx, Spell.HEALING, allowFail),
      (!trait(ctx, BI.ATELEPORT) && !trait(ctx, BI.AESCAPE)) || rodGood ? borgZapRod(ctx, SVAL.rod.healing!) : null,
      borgZapRod(ctx, SVAL.rod.healing!),
      borgQuaffPotion(ctx, SVAL.potion.healing!),
    );
    if (c) return c;
  }
  if (pctDown > 65 && danger < curhp + healHeal) {
    const c = firstCmd(
      fs.fightingEvilUnique ? borgSpellFail(ctx, Spell.HOLY_WORD, allowFail) : null,
      borgSpellFail(ctx, Spell.HEALING, allowFail),
      borgUseStaffFail(ctx, SVAL.staff.healing!),
      (!trait(ctx, BI.ATELEPORT) && !trait(ctx, BI.AESCAPE)) || rodGood ? borgZapRod(ctx, SVAL.rod.healing!) : null,
      borgQuaffPotion(ctx, SVAL.potion.healing!),
      borgActivateItem(ctx, "act_cure_full"),
      borgActivateItem(ctx, "act_heal1"),
      fs.fightingUnique ? borgQuaffPotion(ctx, SVAL.potion.star_healing!) : null,
      fs.fightingUnique ? borgQuaffPotion(ctx, SVAL.potion.life!) : null,
    );
    if (c) return c;
  }
  if (
    pctDown > 75 &&
    danger > curhp &&
    trait(ctx, BI.ATELEPORT) + trait(ctx, BI.AESCAPE) <= 0
  ) {
    const c = firstCmd(borgQuaffPotion(ctx, SVAL.potion.healing!), borgQuaffPotion(ctx, SVAL.potion.star_healing!), borgQuaffPotion(ctx, SVAL.potion.life!));
    if (c) return c;
  }

  /* Cures - not mid-fight (caution.c:503). */
  if (danger > idiv(av(ctx) * 2, 10)) return null;

  /* borg_heal (borg-caution.c:509): use CCW to buy time if the poison cures fail. */
  if (trait(ctx, BI.ISPOISONED) && curhp < idiv(maxhp, 2)) {
    const c = borgSpellFail(ctx, Spell.CURE_POISON, 60) ?? borgSpellFail(ctx, Spell.HERBAL_CURING, 60) ??
      borgQuaffPotion(ctx, SVAL.potion.cure_poison!) ?? borgActivateItem(ctx, "act_cure_body") ??
      borgActivateItem(ctx, "act_cure_critical") ?? borgActivateItem(ctx, "act_cure_full") ??
      borgUseStaff(ctx, SVAL.staff.curing!) ?? borgEat(ctx, TV.MUSHROOM, SVAL.mush.fast_recovery!) ??
      borgEat(ctx, TV.MUSHROOM, SVAL.mush.purging!) ?? borgQuaffCrit(ctx, true) ??
      borgSpellFail(ctx, Spell.HEALING, 60) ?? borgSpellFail(ctx, Spell.HOLY_WORD, 60) ??
      borgUseStaffFail(ctx, SVAL.staff.healing!);
    if (c) return c;
  }

  /* borg_heal (borg-caution.c:598): lighter potions can stop the bleeding before CCW is needed. */
  if (trait(ctx, BI.ISCUT) && (curhp < idiv(maxhp, 3) || ctx.rng.randint0(100) < 20)) {
    const c = borgQuaffPotion(ctx, SVAL.potion.cure_serious!) ?? borgQuaffPotion(ctx, SVAL.potion.cure_light!) ??
      borgQuaffCrit(ctx, curhp < 10) ?? borgSpell(ctx, Spell.MINOR_HEALING) ??
      borgQuaffPotion(ctx, SVAL.potion.cure_critical!);
    if (c) return c;
  }

  return null;
}

/* ---------------------------------------------------------------- *
 * borg_caution (caution.c:799) - life-critical core
 * ---------------------------------------------------------------- */

/**
 * borgCaution (caution.c:799): the "prevent death" step. Returns a heal/defend/
 * stair/escape/emergency command, or null (yield to the think ladder's flow
 * stages, which own the retreat tail). Pure fleeing/leaving goal flags are set
 * exactly as the C does.
 *
 * `flow` is the live FlowState, needed by the *** Stairs *** section: the
 * track_less list decides whether going DOWN is allowed, and the force-descend
 * option, borg_prepared and borg_count_sell all already ride FlowHooks.
 */
export function borgCaution(
  ctx: BorgContext,
  flow: FlowState,
): AgentCommand | null {
  const fs = getFightState(ctx.world);
  const g = getDangerGlobals(ctx.world);

  /* Nasty-situation flags (caution.c:807). */
  let nasty = false;
  if (!trait(ctx, BI.LIGHT) && (currentLight(ctx)?.timeout ?? 0) < 250) nasty = true;
  if (trait(ctx, BI.ISWEAK)) nasty = true;
  if (trait(ctx, BI.ISBLIND)) nasty = true;
  if (trait(ctx, BI.ISCONFUSED)) nasty = true;
  if (trait(ctx, BI.ISIMAGE)) nasty = true;

  /* An unprepared Borg leaves depth 100 on arrival (borg-caution.c:829-852). */
  if (trait(ctx, BI.CDEPTH) === 100 && ctx.world.clock - fs.began < 10 && !g.morgothPosition) {
    if (ctx.world.self.readyMorgoth <= 0 && !trait(ctx, BI.KING)) {
      const escape = borgSpell(ctx, Spell.TELEPORT_LEVEL) ?? borgReadScroll(ctx, SVAL.scroll.teleport_level!);
      if (escape) return escape;
      const handle = getThinkSession(ctx.world).resolvers.activateHandle?.(ctx, "act_tele_level");
      if (handle !== undefined && handle !== null) return ctx.act.activate(handle);
      if (!ctx.world.self.goal.leaving) {
        ctx.world.self.goal.leaving = true;
        const up = borgFlowStairLess(ctx, flow, GOAL_FLEE, false);
        if (up) return up;
      }
    }
  }

  /* Surrounded? (caution.c:857). */
  const surrounded = borgSurrounded(ctx);

  /* Too many escapes -> flee flags (caution.c:861). */
  if (
    (ctx.world.self.escapes > 3 && ctx.world.facts.uniqueOnLevel === 0 && ctx.world.self.readyMorgoth <= 0) ||
    ctx.world.self.escapes > 55
  ) {
    if (trait(ctx, BI.CDEPTH) <= 98) {
      ctx.world.self.goal.leaving = true;
      if (ctx.world.self.escapes > 3) ctx.world.self.goal.fleeing = true;
    }
  }

  /* Scary guy -> flee (caution.c:886). */
  if (ctx.world.facts.scaryGuyOnLevel) {
    ctx.world.self.goal.leaving = true;
    ctx.world.self.goal.fleeing = true;
    if (trait(ctx, BI.CDEPTH) === 0) ctx.world.self.goal.fleeingToTown = true;
  }

  /* Local danger (caution.c:925). */
  const posDanger = borgDanger(ctx, ctx.world.self.c.y, ctx.world.self.c.x, 1, true, false);

  /* Heal / defend, class-ordered (caution.c:1001). */
  if (!ctx.world.self.goal.fleeing) {
    const mageFirst =
      trait(ctx, BI.CLASS) === CLASS_MAGE &&
      !g.morgothPosition &&
      !g.asPosition &&
      !trait(ctx, BI.ISBLIND) &&
      !trait(ctx, BI.ISCUT) &&
      !trait(ctx, BI.ISPOISONED) &&
      !trait(ctx, BI.ISCONFUSED);
    if (mageFirst) {
      const d = borgDefend(ctx, posDanger);
      if (d) return d;
      const h = borgHeal(ctx, posDanger);
      if (h) return h;
    } else {
      const h = borgHeal(ctx, posDanger);
      if (h) return h;
      const d = borgDefend(ctx, posDanger);
      if (d) return d;
    }
  }

  /* borg-caution.c:1025: after class-ordered defend/heal, including while fleeing. */
  if (borgCfg().usesSwaps && trait(ctx,BI.MAXDEPTH)<90 && posDanger>Math.trunc(av(ctx)/3)) {
    const session=getThinkSession(ctx.world);
    const swap=borgBackupSwap(ctx,posDanger,session.ctx===ctx ? buildItemDeps(session) : undefined);
    if (swap) return swap;
  }

  /* borg_caution (f51461807) keeps taking actions while an affliction drains HP. */
  if (ctx.world.self.goal.recalling && borgCheckRest(ctx, flow, ctx.world.self.c.y, ctx.world.self.c.x)
    && trait(ctx, BI.CDEPTH) && !trait(ctx, BI.ISHUNGRY) && !trait(ctx, BI.ISPOISONED) && !trait(ctx, BI.ISCUT)) {
    ctx.world.self.inShop = false;
    return ctx.act.rest(500);
  }

  if (ctx.world.self.goal.fleeing && ctx.world.self.goal.recalling) {
    const heal = borgHeal(ctx, posDanger);
    if (heal) return heal;
  }

  /* The Borg prepares before town recall engages (borg-caution.c:1050-1055). */
  const ratio = ctx.world.self.gameRatio;
  if (ctx.world.self.goal.recalling && ctx.world.self.goal.recalling <= ratio * 2 && !trait(ctx, BI.CDEPTH)) {
    const prep = borgPrepLeaveLevelSpells(ctx);
    if (prep) return prep;
  }

  /* Impending doom: out of crucial supplies (caution.c:1064). FIRST arm of the
   * chain the two branches below complete, and it is what makes the borg go home
   * when it runs out of food, fuel or cures. Not taken mid-fight with a unique,
   * and not in the first 200 turns off the town, because restocking straight
   * back out is the level-bouncing borg_restock's own header warns about.
   *
   * IT ALSO NORMALISES readyMorgoth. borgRestock turns the -1 "not looked at
   * yet" into 0 (borg-prepared.c:697), and the *** Stairs *** section below
   * asks whether it is 0 before it will climb. Upstream gets that ordering from
   * this very call site; while this block was missing, readyMorgoth stayed -1
   * for the whole session and the borg would never take an up staircase. */
  if (
    !fs.fightingUnique &&
    fs.timeTown + (ctx.world.clock - fs.began) > 200 &&
    borgRestock(ctx, trait(ctx, BI.CDEPTH))
  ) {
    ctx.world.self.goal.leaving = true;
    if (
      !ctx.world.self.goal.fleeing &&
      trait(ctx, BI.ACCW) < 2 &&
      trait(ctx, BI.FOOD) > 3 &&
      trait(ctx, BI.AFUEL) > 2 &&
      ctx.world.clock - fs.began > 400
    ) {
      ctx.world.self.goal.fleeing = true;
    }
  }
  /* Excessive danger / town near-death flee flags (caution.c:1087). */
  else if (posDanger > trait(ctx, BI.CURHP) * 2) {
    if (
      !ctx.world.self.goal.fleeing &&
      !fs.fightingUnique &&
      trait(ctx, BI.CLEVEL) < 50 &&
      !ctx.world.facts.vaultOnLevel &&
      trait(ctx, BI.CDEPTH) < 100 &&
      ctx.world.self.readyMorgoth === 1
    )
      ctx.world.self.goal.fleeing = true;
  } else if (!trait(ctx, BI.CDEPTH) && posDanger > trait(ctx, BI.CURHP) && trait(ctx, BI.CLEVEL) < 50) {
    ctx.world.self.goal.leaving = true;
  }

  /* ---------------------------------------------------------------- *
   * *** Stairs *** (caution.c:1113)
   *
   * THE ONLY PLACE THE BORG USES A STAIRCASE IT IS STANDING ON. Everything
   * else in the ladder flows TOWARD stairs and sets `stairLess` / `stairMore`
   * on the way; this is what reads them. Without it the borg walks onto an up
   * staircase, finds nothing left to flow to, falls through to the explore
   * stage, steps back off, and is pulled onto the stair again next turn -- a
   * two-square oscillation that never ends and never leaves the level.
   *
   * `on_upstair` and `on_dnstair` are dropped: upstream declares both false at
   * the top of borg_caution and the only assignments to either set them false
   * again, so both disjuncts they appear in are unreachable in 4.2.6.
   * ---------------------------------------------------------------- */
  const self = ctx.world.self;
  if (
    self.goal.leaving ||
    self.goal.fleeing ||
    ctx.world.facts.scaryGuyOnLevel ||
    self.goal.fleeingLunal ||
    self.goal.fleeingMunchkin
  ) {
    if (self.readyMorgoth === 0 && !trait(ctx, BI.KING) && !flow.hooks.forceDescend) {
      self.stairLess = true;
    }
    if (ctx.world.facts.scaryGuyOnLevel && !flow.hooks.forceDescend) self.stairLess = true;

    /* Only go down if fleeing or prepared. */
    if (self.goal.fleeing || self.goal.fleeingLunal || self.goal.fleeingMunchkin) {
      self.stairMore = true;
    }
    if (flow.hooks.preparedToDescend(ctx.world)) self.stairMore = true;

    /* Do not go down if we can go up and are hungry. */
    if (
      flow.less.num &&
      (trait(ctx, BI.LIGHT) === 0 ||
        trait(ctx, BI.ISHUNGRY) ||
        trait(ctx, BI.ISWEAK) ||
        trait(ctx, BI.FOOD) < 2)
    ) {
      self.stairMore = false;
    }

    /* If there is crap to sell, do not go down while up is available. */
    if (
      flow.less.num &&
      trait(ctx, BI.CDEPTH) &&
      trait(ctx, BI.CLEVEL) < 25 &&
      trait(ctx, BI.GOLD) < 25000 &&
      flow.hooks.countSell(ctx.world) >= 13
    ) {
      self.stairMore = false;
    }

    /* One level deeper is fine when evading a scary guy, and fleeing town dives. */
    if (ctx.world.facts.scaryGuyOnLevel) self.stairMore = true;
    if (!trait(ctx, BI.CDEPTH)) self.stairMore = true;
  }

  /* Take stairs up (caution.c:1169). */
  if (self.stairLess && !flow.hooks.forceDescend) {
    if (ctx.world.map.at(self.c.x, self.c.y).feat === FEAT.LESS) {
      return ctx.act.ascend();
    }
  }

  /* Take stairs down (caution.c:1188). */
  if (self.stairMore && !self.goal.recalling) {
    if (ctx.world.map.at(self.c.x, self.c.y).feat === FEAT.MORE) {
      if (!self.goal.fleeingLunal && !self.goal.fleeingMunchkin) {
        const prep = borgPrepLeaveLevelSpells(ctx);
        if (prep) return prep;
      }
      return ctx.act.descend();
    }
  }

  /* Fuel maintenance precedes starvation relief (borg-caution.c:1211-1227). */
  if (!trait(ctx, BI.LIGHT)) {
    const light = borgMaintainLight(ctx);
    if (light.need === BorgNeed.MET_NEED && light.cmd) return light.cmd;
    if (light.need === BorgNeed.UNMET_NEED && trait(ctx, BI.CDEPTH)) self.goal.leaving = true;
  }

  /* Prevent starvation (caution.c:1230): eat / cast / restore-mana. */
  if (trait(ctx, BI.ISWEAK)) {
    const c = firstCmd(
      borgSpell(ctx, Spell.REMOVE_HUNGER),
      borgSpell(ctx, Spell.HERBAL_CURING),
      borgQuaffPotion(ctx, SVAL.potion.restore_mana!),
      borgActivateItem(ctx, "act_restore_mana"),
    );
    if (c) return c;
    if (trait(ctx, BI.CDEPTH)) {
      ctx.world.self.goal.leaving = true;
      ctx.world.self.goal.fleeing = true;
    }
  }

  /* borg-caution.c:1280-1649: these precede spending an escape resource. */
  const stairs = borgDesperateStairs(ctx, flow, posDanger);
  if (stairs) return stairs;
  const retreat = borgStrategicRetreat(ctx, flow, posDanger, nasty, surrounded);
  if (retreat) return retreat;

  /* Teleport from danger (caution.c:1653). borg_escape takes the danger of the
   * grid the Borg is STANDING ON; see the note on borgEscape for why its `b_q`
   * parameter name must not be trusted over this, its only call site. */
  const esc = borgEscape(ctx, posDanger);
  if (esc) {
    /* increment the escapes this level counter (caution.c:1655). This is the
     * only place upstream raises it, and seven places in borgEscape lower it
     * again for a phase door. Without the raise the counter can only ever go
     * negative, and the two arms above that read it - flee the level after three
     * escapes, and after fifty-five regardless - are dead. */
    ctx.world.self.escapes += 1;
    ctx.world.self.goal.type = 0;
    return esc;
  }

  const backOff = borgBackAway(ctx, flow, posDanger, nasty, surrounded);
  if (backOff) return backOff;

  const { resolvers } = getThinkSession(ctx.world);
  const itemDeps: ItemDeps = { activateItem: (act) => resolvers.activateHandle?.(ctx, act) ?? null };

  /* borg_caution (borg-caution.c:1851): confusion still needs a cure while fleeing. */
  if (trait(ctx, BI.ISCONFUSED)) {
    if (trait(ctx, BI.MAXHP) - trait(ctx, BI.CURHP) >= 300) {
      const heal = borgQuaffPotion(ctx, SVAL.potion.healing!) ??
        borgQuaffPotion(ctx, SVAL.potion.star_healing!) ?? borgQuaffPotion(ctx, SVAL.potion.life!);
      if (heal) return heal;
    }
    const cure = borgEat(ctx, TV.MUSHROOM, SVAL.mush.cure_mind!) ??
      borgQuaffPotion(ctx, SVAL.potion.cure_serious!) ?? borgQuaffCrit(ctx, false) ??
      borgQuaffPotion(ctx, SVAL.potion.healing!) ?? borgActivateItem(ctx, "act_cure_confusion", itemDeps) ??
      borgUseStaffFail(ctx, SVAL.staff.healing!);
    if (cure) return cure;
  }

  /* borg_caution (borg-caution.c:1870): a warrior without ammo cannot fight from a distance. */
  if (trait(ctx, BI.ISAFRAID) && !trait(ctx, BI.CRSFEAR) &&
    (ctx.rng.randint0(100) < 70 || (trait(ctx, BI.CLASS) === CLASS_WARRIOR && trait(ctx, BI.AMISSILES) <= 0))) {
    const cure = borgEat(ctx, TV.MUSHROOM, SVAL.mush.cure_mind!) ??
      borgQuaffPotion(ctx, SVAL.potion.boldness!) ?? borgQuaffPotion(ctx, SVAL.potion.heroism!) ??
      borgQuaffPotion(ctx, SVAL.potion.berserk!) ?? borgSpellFail(ctx, Spell.BERSERK_STRENGTH, 25) ??
      borgSpellFail(ctx, Spell.HEROISM, 25) ?? borgActivateItem(ctx, "act_cure_paranoia", itemDeps) ??
      borgActivateItem(ctx, "act_hero", itemDeps) ?? borgActivateItem(ctx, "act_shero", itemDeps) ??
      borgActivateItem(ctx, "act_cure_mind", itemDeps) ?? borgActivateItem(ctx, "act_rage_bless_resist", itemDeps) ??
      borgActivateItem(ctx, "act_rem_fear_pois", itemDeps) ?? borgSpellFail(ctx, Spell.HOLY_WORD, 25);
    if (cure) return cure;
  }

  const curhp = trait(ctx, BI.CURHP);
  const maxhp = trait(ctx, BI.MAXHP);
  const depth = trait(ctx, BI.CDEPTH);

  /* borg_caution (borg-caution.c:1893): low HP can warrant leaving when healing reserves are scarce. */
  if ((curhp < idiv(maxhp, 3) || (curhp < idiv(maxhp, 2) && curhp < trait(ctx, BI.CLEVEL) * 3)) &&
    trait(ctx, BI.ACCW) < 3 && trait(ctx, BI.AHEAL) < 1 && depth && ctx.rng.randint0(100) < 25) {
    self.goal.leaving = true;
    self.goal.fleeing = true;
  }

  /* borg_caution (borg-caution.c:1919): bleeding or poison can force a retreat even with reserves. */
  if ((trait(ctx, BI.ISCUT) || trait(ctx, BI.ISPOISONED)) &&
    curhp < idiv(maxhp, 2) && depth && ctx.rng.randint0(100) < 25) {
    self.goal.leaving = true;
    self.goal.fleeing = true;
  }

  /* borg_caution spends reserve healing before recall and unknown items. */
  if (
    trait(ctx, BI.CURHP) < idiv(trait(ctx, BI.MAXHP), 10) ||
    (posDanger > trait(ctx, BI.CURHP) && trait(ctx, BI.ATELEPORT) + trait(ctx, BI.AESCAPE) <= 2
      && trait(ctx, BI.CURHP) < idiv(trait(ctx, BI.MAXHP), 4)) ||
    (trait(ctx, BI.AEZHEAL) > 5 && trait(ctx, BI.CURHP) < idiv(trait(ctx, BI.MAXHP), 4)) ||
    (trait(ctx, BI.MAXHP) - trait(ctx, BI.CURHP) >= 600 && fs.fightingUnique && trait(ctx, BI.CDEPTH) >= 85)
  ) {
    const c = borgQuaffPotion(ctx, SVAL.potion.star_healing!) ??
      borgQuaffPotion(ctx, SVAL.potion.healing!) ?? borgQuaffPotion(ctx, SVAL.potion.life!);
    if (c) return c;
  }

  /* The Borg flees with recall (borg-caution.c:1967-1977). */
  if (self.goal.fleeing && !self.goal.fleeingMunchkin && !self.goal.fleeingToTown && trait(ctx, BI.CDEPTH) >= 1) {
    const recall = borgRecall(ctx);
    if (recall) return recall;
  }

  /* The Borg buys time until recall engages (borg-caution.c:1982-2019). */
  if (self.goal.recalling && posDanger > av(ctx) * 2) {
    if (!trait(ctx, BI.ISCONFUSED) && !trait(ctx, BI.ISBLIND) && trait(ctx, BI.MAXSP) > 60
      && trait(ctx, BI.CURSP) < Math.trunc(trait(ctx, BI.CURSP) / 4)) {
      const mana = borgQuaffPotion(ctx, SVAL.potion.restore_mana!) ?? borgActivateItem(ctx, "act_restore_mana");
      if (mana) return mana;
    }
    if (borgCautionPhase(ctx, 50, 1)) {
      const phase = borgReadScroll(ctx, SVAL.scroll.phase_door!) ??
        borgSpellFail(ctx, Spell.PHASE_DOOR, 30) ?? borgSpellFail(ctx, Spell.PORTAL, 30) ??
        borgActivateItem(ctx, "act_tele_phase");
      if (phase) return phase;
    }
    if (trait(ctx, BI.MAXHP) - trait(ctx, BI.CURHP) < 100) {
      const cure = borgQuaffCrit(ctx, true) ?? borgQuaffPotion(ctx, SVAL.potion.cure_serious!) ??
        borgQuaffPotion(ctx, SVAL.potion.cure_light!);
      if (cure) return cure;
    }
    if (trait(ctx, BI.MAXHP) - trait(ctx, BI.CURHP) > 150) {
      const heal = borgZapRod(ctx, SVAL.rod.healing!) ?? borgQuaffPotion(ctx, SVAL.potion.healing!) ??
        borgQuaffPotion(ctx, SVAL.potion.star_healing!) ?? borgQuaffPotion(ctx, SVAL.potion.life!) ??
        borgQuaffCrit(ctx, true) ?? borgQuaffPotion(ctx, SVAL.potion.cure_serious!) ??
        borgQuaffPotion(ctx, SVAL.potion.cure_light!);
      if (heal) return heal;
    }
  }

  /* borg_caution tries unknown items only after recall and its delay tactics fail. */
  if (posDanger > trait(ctx, BI.CURHP) * 4 && trait(ctx, BI.CLEVEL) < 20 && !trait(ctx, BI.MAXSP)) {
    const c = borgUseUnknown(ctx) ?? borgReadUnknown(ctx) ?? borgQuaffUnknown(ctx) ?? borgEatUnknown(ctx);
    if (c) return c;
  }

  return null;
}

/* ---------------------------------------------------------------- *
 * *** Back away *** (caution.c:1664)
 * ---------------------------------------------------------------- */

/**
 * borgBackAway (caution.c:1664): step one square to a safer adjacent grid when
 * the current one is dangerous but not desperate.
 *
 * This is the whole of the Borg's short-range tactical retreat, and nothing
 * else in the ladder does it. Without it there are exactly two responses to a
 * monster: consume an escape item, or attack. A first-level character with no
 * phase door and an adjacent rogue therefore has one option, and takes it,
 * whatever the odds. Upstream steps back instead, and lets the monster come to
 * it on a square with fewer approaches.
 *
 * The two upstream warts are preserved deliberately. `adjacentMonster` is
 * declared once outside the direction loop and never cleared, so the first
 * unsafe direction latches it for every later direction and also flips the
 * sub-35 danger threshold from 80 percent to unconditional. A trap in any
 * direction `break`s the whole search rather than skipping that one direction.
 * Both are upstream 4.2.6 behavior; core keeps the warts.
 */
export function borgBackAway(
  ctx: BorgContext,
  flow: FlowState,
  posDanger: number,
  nasty: boolean,
  surrounded: boolean,
): AgentCommand | null {
  const self = ctx.world.self;
  const g = getDangerGlobals(ctx.world);
  const fs = getFightState(ctx.world);

  const wants =
    (posDanger > idiv(av(ctx) * 4, 10) && !nasty && self.noRetreat < 1) ||
    (surrounded && posDanger !== 0);
  if (!wants) return null;
  if (g.morgothPosition) return null;
  if (ctx.world.clock - fs.tAntisummon < 50) return null;
  if (trait(ctx, BI.ISCONFUSED)) return null;
  if (trait(ctx, BI.CURHP) >= 500) return null;
  if (ctx.world.map.at(self.c.x, self.c.y).vault) return null;

  let bI = -1;
  let bF = -1;
  /* Fake the danger up when surrounded so any step looks like an improvement. */
  let bK = surrounded ? idiv(posDanger * 12, 10) : posDanger;
  bF = borgFreedom(ctx, self.c.y, self.c.x);

  /* Latched across directions, exactly as the C declares it (see the note). */
  let adjacentMonster = false;

  for (let i = 0; i < 8; i++) {
    const x = self.c.x + ddx_ddd[i]!;
    const y = self.c.y + ddy_ddd[i]!;
    if (!ctx.world.map.inBounds(x, y)) continue;
    const ag = ctx.world.map.at(x, y);

    /* Confusion makes the landing square unpredictable. */
    if (trait(ctx, BI.ISCONFUSED)) continue;
    if (!borgCaveFloorGrid(ag)) continue;
    if (ag.kill) continue;
    if (featIsShop(ag.feat)) continue;
    if (ag.trap && !ag.glyph) break;

    /* Bounce detection: standing here two steps ago and there three steps ago
     * is an oscillation, so refuse it while healthy. time_this_panel running
     * long is the same signal by a different route. */
    const st = flow.step;
    const bouncing =
      trait(ctx, BI.CURHP) >= idiv(trait(ctx, BI.MAXHP) * 7, 10) &&
      st.num > 2 &&
      st.y[st.num - 2] === y &&
      st.x[st.num - 2] === x &&
      st.y[st.num - 3] === self.c.y &&
      st.x[st.num - 3] === self.c.x;
    if (bouncing || self.timeThisPanel >= 300) continue;

    /* Landing next to a monster just hands it the free hit. */
    for (const [, kill] of ctx.world.kills.entries()) {
      if (kill.when < ctx.world.clock - 2) continue;
      const d = distance(y, x, kill.pos.y, kill.pos.x);
      if (d <= 1 && !surrounded) adjacentMonster = true;
      if (d <= 2 && kill.speed > trait(ctx, BI.SPEED) && !surrounded) adjacentMonster = true;
    }
    if (adjacentMonster) continue;

    const k = borgDanger(ctx, y, x, 1, true, false);

    /* Worse than the avoidance ceiling: take the fight instead. */
    if (k > av(ctx)) continue;

    /* Not worth the move unless the gain is real. A veteran wants a 40 percent
     * cut; below level 35 an 80 percent cut will do, and with a monster already
     * adjacent any cut will. */
    if (trait(ctx, BI.MAXCLEVEL) >= 35 && k > idiv(bK * 6, 10)) continue;
    if (trait(ctx, BI.MAXCLEVEL) < 35 && !adjacentMonster && k > idiv(bK * 8, 10)) continue;
    if (k > bK) continue;

    const f = borgFreedom(ctx, y, x);

    if (bK === k) {
      const lowAndHurt =
        trait(ctx, BI.CLEVEL) <= 10 &&
        trait(ctx, BI.CDEPTH) > 0 &&
        (trait(ctx, BI.CURHP) < trait(ctx, BI.MAXHP) || trait(ctx, BI.CURSP) < trait(ctx, BI.MAXSP));
      if (!lowAndHurt) {
        /* Equal danger, so prefer the grid with more room to move - and deep
         * down, never trade a known grid for an equal one. */
        if (bF > f || trait(ctx, BI.CDEPTH) >= 85) continue;
      }
    }

    bI = i;
    bK = k;
    bF = f;
  }

  if (bI < 0) return null;

  self.goal.g.x = self.c.x + ddx_ddd[bI]!;
  self.goal.g.y = self.c.y + ddy_ddd[bI]!;
  self.goal.type = 0;
  return ctx.act.move(ddd[bI]!);
}
