/**
 * Enchant weapons/armour and brand ammo - a faithful port of borg-item-enchant.c.
 *
 * borg_enchanting is the entry point: decurse first, then (only in town) brand
 * ammo, enchant to-hit, to-dam and to-ac. Each enchant helper picks the LEAST
 * enchanted eligible item and returns the read-scroll / cast command carrying
 * that item (withItemTarget), as the C pressed the item letter afterward.
 *
 * The plus enchantment helpers cover equipped weapons, bows, and armour. They
 * use the C's +8 and BORG_ENCHANT_LIMIT thresholds and its weak-bow guard.
 */

import type { BorgContext, ItemView, AgentCommand } from "./types.js";
import { BI } from "../trait/trait-index.js";
import { borgCfg } from "../trait/config.js";
import { TV, SVAL } from "./svals.js";
import type { ItemDeps } from "./deps.js";
import { trait, clockOf, isIdent, withItemTarget } from "./deps.js";
import { Spell, borgSpellOkayFail, borgSpellFail } from "./magic.js";
import { borgActivateItem, borgReadScroll } from "./item-use.js";
import { borgDecurseAny } from "./item-decurse.js";

/** borg_enchant_to_a (borg-item-enchant.c:140-148) caps strong enchantments at the configured limit. */
function borgEnchantToA(
  ctx: BorgContext,
  d?: ItemDeps,
  playerHas?: (flag: string) => boolean,
): AgentCommand | null {
  if (!trait(ctx, BI.NEED_ENCHANT_TO_A)) return null;
  if (!trait(ctx, BI.AENCH_ARM) && !trait(ctx, BI.AENCH_SARM)) return null;

  const canSpell =
    borgSpellOkayFail(ctx, Spell.ENCHANT_ARMOUR, 65, playerHas) ||
    trait(ctx, BI.AENCH_SARM) >= 1;
  const limit = canSpell ? borgCfg().enchantLimit : 8;

  let best: ItemView | null = null;
  let bestA = 99;
  /* Worn armour slots (body..feet); on this view these are equipment items. */
  for (const item of ctx.view.equipment()) {
    if (!item || item.number <= 0) continue;
    if (!isArmourSlot(item)) continue;
    if (!isIdent(item, d)) continue;
    const a = item.toA;
    if (a >= limit) continue;
    if (best && bestA < a) continue;
    best = item;
    bestA = a;
  }
  if (!best) return null;

  return withItemTarget(ctx,
    borgReadScroll(ctx, SVAL.scroll.star_enchant_armor!, d) ||
    borgReadScroll(ctx, SVAL.scroll.enchant_armor!, d) ||
    borgSpellFail(ctx, Spell.ENCHANT_ARMOUR, 65, playerHas),
    best.handle);
}

/** Enchant the equipped weapon/bow to-hit (borg_enchant_to_h, enchant.c:179). */
function borgEnchantToH(
  ctx: BorgContext,
  d?: ItemDeps,
  playerHas?: (flag: string) => boolean,
): AgentCommand | null {
  if (!trait(ctx, BI.NEED_ENCHANT_TO_H)) return null;
  if (!trait(ctx, BI.AENCH_TOH) && !trait(ctx, BI.AENCH_SWEP)) return null;
  const item = pickLeastEnchantedWeapon(ctx, d, playerHas, (it) => it.toH);
  if (!item) return null;
  return withItemTarget(ctx,
    borgReadScroll(ctx, SVAL.scroll.star_enchant_weapon!, d) ||
    borgReadScroll(ctx, SVAL.scroll.enchant_weapon_to_hit!, d) ||
    borgSpellFail(ctx, Spell.ENCHANT_WEAPON, 65, playerHas),
    item.handle);
}

/** Enchant the equipped weapon/bow to-dam (borg_enchant_to_d, enchant.c:343). */
function borgEnchantToD(
  ctx: BorgContext,
  d?: ItemDeps,
  playerHas?: (flag: string) => boolean,
): AgentCommand | null {
  if (!trait(ctx, BI.NEED_ENCHANT_TO_D)) return null;
  if (!trait(ctx, BI.AENCH_TOD) && !trait(ctx, BI.AENCH_SWEP)) return null;
  const item = pickLeastEnchantedWeapon(ctx, d, playerHas, (it) => it.toD);
  if (!item) return null;
  return withItemTarget(ctx,
    borgReadScroll(ctx, SVAL.scroll.star_enchant_weapon!, d) ||
    borgReadScroll(ctx, SVAL.scroll.enchant_weapon_to_dam!, d) ||
    borgSpellFail(ctx, Spell.ENCHANT_WEAPON, 65, playerHas),
    item.handle);
}

/** borg_enchant_to_h and borg_enchant_to_d share the configured cap (borg-item-enchant.c:212-220,376-384). */
function pickLeastEnchantedWeapon(
  ctx: BorgContext,
  d: ItemDeps | undefined,
  playerHas: ((flag: string) => boolean) | undefined,
  bonus: (it: ItemView) => number,
): ItemView | null {
  const canSpell =
    borgSpellOkayFail(ctx, Spell.ENCHANT_WEAPON, 65, playerHas) ||
    trait(ctx, BI.AENCH_SWEP) >= 1;
  const limit = canSpell ? borgCfg().enchantLimit : 8;

  let best: ItemView | null = null;
  let bestA = 99;
  for (const item of ctx.view.equipment()) {
    if (!item || item.number <= 0) continue;
    if (item.tval !== TV.BOW && !isMeleeWeapon(item)) continue;
    if (!isIdent(item, d)) continue;
    if (item.tval === TV.DIGGING) continue; /* skip the swap digger */
    const a = bonus(item);
    if (a >= limit) continue;
    /* Skip a weak (< x3) non-artifact/ego bow (enchant.c:233). */
    if (
      item.tval === TV.BOW &&
      trait(ctx, BI.AMMO_POWER) < 3 &&
      !item.artifact &&
      !item.ego
    )
      continue;
    if (best && bestA < a) continue;
    best = item;
    bestA = a;
  }
  return best;
}

/** borg_brand_weapon (borg-item-enchant.c:513-573) picks the last highest to-hit stack. */
function borgBrandWeapon(
  ctx: BorgContext,
  d?: ItemDeps,
  playerHas?: (flag: string) => boolean,
): AgentCommand | null {
  if (!trait(ctx, BI.NEED_BRAND_WEAPON)) return null;
  if (!trait(ctx, BI.ABRAND)) return null;

  const ammoTval = trait(ctx, BI.AMMO_TVAL);
  let best: ItemView | null = null;
  for (const item of ctx.view.quiver?.() ?? []) {
    if (item.number < 20 || item.tval !== ammoTval || !isIdent(item, d)) continue;
    if (item.ego || item.artifact || (best && best.toH > item.toH)) continue;
    best = item;
  }
  if (!best) return null;

  /* FIREBRAND runs BRAND_BOLTS (activation.txt:880), whose tester accepts only bolts. */
  const activate = ammoTval === TV.BOLT ? borgActivateItem(ctx, "act_firebrand", d) : null;
  return withItemTarget(ctx, activate ?? borgSpellFail(ctx, Spell.BRAND_AMMUNITION, 65, playerHas), best.handle);
}

function isArmourSlot(item: ItemView): boolean {
  switch (item.tval) {
    case TV.BOOTS:
    case TV.GLOVES:
    case TV.HELM:
    case TV.CROWN:
    case TV.SHIELD:
    case TV.CLOAK:
    case TV.SOFT_ARMOR:
    case TV.HARD_ARMOR:
    case TV.DRAG_ARMOR:
      return true;
    default:
      return false;
  }
}

function isMeleeWeapon(item: ItemView): boolean {
  switch (item.tval) {
    case TV.DIGGING:
    case TV.HAFTED:
    case TV.POLEARM:
    case TV.SWORD:
      return true;
    default:
      return false;
  }
}

/**
 * borg_enchanting (enchant.c:578): decurse, then (town only) brand/enchant.
 */
export function borgEnchanting(
  ctx: BorgContext,
  d?: ItemDeps,
  playerHas?: (flag: string) => boolean,
): AgentCommand | null {
  if (trait(ctx, BI.ISBLIND) || trait(ctx, BI.ISCONFUSED)) return null;
  // borg_enchanting (5cea6de0a) gives up on upkeep after a long stay.
  const maxAge = trait(ctx, BI.CDEPTH) ? 5500 : 3501;
  if (clockOf(ctx, d) - (d?.began ?? 0) > maxAge) return null;

  const decurse = borgDecurseAny(ctx, d, playerHas);
  if (decurse) return decurse;

  /* Only in town. */
  if (trait(ctx, BI.CDEPTH)) return null;

  return (
    borgBrandWeapon(ctx, d, playerHas) ||
    borgEnchantToH(ctx, d, playerHas) ||
    borgEnchantToD(ctx, d, playerHas) ||
    borgEnchantToA(ctx, d, playerHas)
  );
}
