/**
 * Accessors that read an AgentView ItemView the way the C borg reads a
 * borg_item: flag membership (of_has), element resist level (el_info.res_level),
 * object modifiers, brands and slays. These bridge the frozen ItemView shape
 * (code-string lists) to the borg's numeric/flag view.
 */

import type { ItemView } from "@rpgm-tools/neo-angband-core";
import { BI } from "./trait-index.js";

/** of_has(item->flags, OF_<name>). ItemView.flags holds OF_* names sans prefix. */
export function hasFlag(item: ItemView, name: string): boolean {
  return item.flags.includes(name);
}

/** item->modifiers[OBJ_MOD_<code>] (0 if unset). Codes: STR/DEX/.../SPEED/BLOWS/... */
export function mod(item: ItemView, code: string): number {
  for (const m of item.modifiers) if (m.code === code) return m.value;
  return 0;
}

/** item->el_info[ELEM_<name>].res_level (0 none, >0 resist, 3 immune, -1 vuln). */
export function resLevel(item: ItemView, element: string): number {
  for (const r of item.resists) if (r.element === element) return r.level;
  return 0;
}

/** borg_item_analyze (d6649b9fc) distinguishes known brands by element and multiplier. */
export function hasBrand(item: ItemView, element: string, multiplier: 2 | 3): boolean {
  return item.brands.includes(`${element}_${multiplier}`);
}

/** Both swap scorers value a brand when the same strength is absent from the loadout. */
export function swapBrandValue(item: ItemView, trait: (bi: BI) => number, damage: number): number {
  let value = 0;
  for (const [element, weak, strong, factor] of [
    ["ACID", BI.WB_ACID2, BI.WB_ACID, 4], ["ELEC", BI.WB_ELEC2, BI.WB_ELEC, 5],
    ["FIRE", BI.WB_FIRE2, BI.WB_FIRE, 3], ["COLD", BI.WB_COLD2, BI.WB_COLD, 3],
    ["POIS", BI.WB_POIS2, BI.WB_POIS, 3],
  ] as const) {
    if (!trait(weak) && hasBrand(item, element, 2)) value += Math.trunc(damage * factor / 2);
    if (!trait(strong) && hasBrand(item, element, 3)) value += Math.trunc(damage * (factor + 1) / 2);
  }
  return value;
}

/**
 * item->slays[RF_<race>] - the slay multiplier per race flag. borg_set_slays
 * writes slays[race_flag] = multiplier (borg-item-analyze.c:326); a code like
 * UNDEAD_5 -> race UNDEAD, multiplier 5. Returns the max multiplier for the race
 * (last-writer-wins in C, but per race only one slay code applies).
 */
export function slayMult(item: ItemView, race: string): number {
  let m = 0;
  for (const code of item.slays) {
    const us = code.lastIndexOf("_");
    if (us < 0) continue;
    if (code.slice(0, us) !== race) continue;
    const mult = Number(code.slice(us + 1));
    if (Number.isFinite(mult)) m = mult;
  }
  return m;
}

/** The item is present (a nonempty stack). */
export function present(item: ItemView | null | undefined): item is ItemView {
  return !!item && item.number > 0;
}
