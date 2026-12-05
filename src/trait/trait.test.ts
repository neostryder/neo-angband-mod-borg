/**
 * P8.3 self-model tests: the BI_* index space, borg_notice derivation from the
 * perceive view, the borg_power fitness weights, and the borg_prepared depth
 * gate. Golden values are read straight off the C (cited inline) so the port
 * stays behaviour-faithful.
 */

import { describe, expect, it } from "vitest";
import type {
  AgentView,
  ItemView,
  PlayerView,
} from "@rpgm-tools/neo-angband-core";
import type { BorgContext } from "../context.js";
import { BorgWorld } from "../world/model.js";
import { makeScenarioView, makeFakeActions, type Scenario } from "../harness.js";
import { makeBorgRng } from "../rng.js";
import {
  BI,
  BI_MAX,
  PREFIX_PREF,
  CLASS_MAGE,
  CLASS_WARRIOR,
} from "./trait-index.js";
import { borgNotice } from "./trait.js";
import { borgPower } from "./power.js";
import { borgPrepared } from "./prepared.js";
import { getDerived } from "./state.js";
import { defaultSpellSeam } from "./config.js";
import { TV, SVAL } from "../item/svals.js";

/* A complete ItemView from a partial. */
function item(o: Partial<ItemView>): ItemView {
  return {
    handle: 0, kindKey: "", aware: true, nameColor: "", label: "", tval: 0, sval: 0, pval: 0, number: 1, weight: 0,
    ac: 0, toA: 0, toH: 0, toD: 0, dd: 0, ds: 0, ego: false, artifact: false,
    flags: [], modifiers: [], brands: [], slays: [], resists: [], curses: [],
    egoName: null, artifactName: null, activation: false, timeout: 0,
    inscription: null, ...o,
  };
}

/* A 12-slot equipment array (weapon..boots) from a slot->item map. */
function equipArray(slots: Record<number, ItemView>): Array<ItemView | null> {
  const a: Array<ItemView | null> = new Array<ItemView | null>(12).fill(null);
  for (const [k, v] of Object.entries(slots)) a[Number(k)] = v;
  return a;
}

/* A BorgContext wrapping a scenario view, with optional item overrides. */
function mkCtx(
  player: NonNullable<Scenario["player"]> = {},
  equip: Array<ItemView | null> = [],
  inven: ItemView[] = [],
): BorgContext {
  const base = makeScenarioView({ player });
  const view: AgentView = {
    ...base,
    equipment: () => equip,
    inventory: () => inven,
  };
  return { world: new BorgWorld(), view, act: makeFakeActions(), rng: makeBorgRng() };
}

describe("BI_* index space", () => {
  it("is contiguous and in the borg-trait.h order", () => {
    expect(BI.STR).toBe(0);
    expect(BI.CON).toBe(4);
    expect(BI.ASTR).toBe(5);
    expect(BI.CSTR).toBe(10);
    expect(BI.STR_INDEX).toBe(15);
    expect(BI.CLASS).toBe(25);
    expect(BI.PREP_BIG_FIGHT).toBe(BI_MAX - 1);
  });

  it("has one label per trait", () => {
    expect(PREFIX_PREF.length).toBe(BI_MAX);
  });

  it("keeps the offset-addressed stat groups aligned", () => {
    /* borg-trait.c addresses BI_STR + i, BI_ASTR + i, etc. across 5 stats. */
    expect(BI.INT - BI.STR).toBe(1);
    expect(BI.AINT - BI.ASTR).toBe(1);
    expect(BI.CINT - BI.CSTR).toBe(1);
    expect(BI.INT_INDEX - BI.STR_INDEX).toBe(1);
  });
});

describe("borg_notice_player", () => {
  it("maps the player frame from the perceive view", () => {
    const ctx = mkCtx({
      cls: "Mage",
      level: 12,
      maxLevel: 12,
      depth: 5,
      maxDepth: 7,
      hp: 15,
      maxHp: 40,
      sp: 8,
      maxSp: 20,
      gold: 1234,
      status: {
        blind: 0, confused: 0, afraid: 0, poisoned: 3, cut: 0, stun: 0,
        paralyzed: 0, food: 5000,
      },
    });
    borgNotice(ctx);
    const t = ctx.world.self.trait;
    expect(t[BI.CLASS]).toBe(CLASS_MAGE);
    expect(t[BI.CLEVEL]).toBe(12);
    expect(t[BI.CDEPTH]).toBe(5);
    expect(t[BI.MAXDEPTH]).toBe(7);
    expect(t[BI.CURHP]).toBe(15);
    expect(t[BI.MAXHP]).toBe(40);
    expect(t[BI.HP_ADJ]).toBe(40); /* mapped to maxHp */
    expect(t[BI.GOLD]).toBe(1234);
    expect(t[BI.ISPOISONED]).toBe(1);
    expect(t[BI.ISHUNGRY]).toBe(0); /* food 5000 is "normal" */
  });

  it("sets SAURON_DEAD from slainUniques by race id or name, not by race index (borg-trait.c:3136, borg-flow-kill.c:3140)", () => {
    const notice = (slainUniques: readonly { raceIndex: number; raceId?: string; name: string }[]) => {
      const base = makeScenarioView({ player: { cls: "Warrior", level: 20, depth: 99, maxDepth: 99 } });
      const player = base.player();
      Object.assign(player, { slainUniques });
      const ctx: BorgContext = { world: new BorgWorld(), view: { ...base, player: () => player }, act: makeFakeActions(), rng: makeBorgRng() };
      borgNotice(ctx);
      return ctx;
    };
    const dead = notice([{ raceIndex: 9, raceId: "core:sauron-the-sorcerer", name: "not the display name" }]);
    expect(dead.world.self.trait[BI.SAURON_DEAD]).toBe(1);
    expect(notice([{ raceIndex: 1, name: "Sauron, the Sorcerer" }]).world.self.trait[BI.SAURON_DEAD]).toBe(1);
    expect(notice([{ raceIndex: 9, raceId: "frost:sauron-the-sorcerer", name: "Sauron, the Sorcerer" }]).world.self.trait[BI.SAURON_DEAD]).toBe(1);
    expect(notice([{ raceIndex: 9, raceId: "core:fang", name: "Fang, Farmer" }]).world.self.trait[BI.SAURON_DEAD]).toBe(0);
    expect(notice([]).world.self.trait[BI.SAURON_DEAD]).toBe(0);

    /* borg_power adds 2500 per mass-banish scroll once Sauron is dead (borg-power.c:1454). */
    dead.world.self.trait[BI.AMASSBAN] = 2;
    dead.world.self.trait[BI.PREP_BIG_FIGHT] = 0;
    const withSauron = borgPower(dead);
    dead.world.self.trait[BI.SAURON_DEAD] = 0;
    expect(withSauron - borgPower(dead)).toBe(5000);
  });

  it("drops the Tarrasque alive bonus once slainUniques lists it (borg-trait-swap.c:516, borg-flow-kill.c:3142)", () => {
    const sword = item({
      handle: 1, tval: TV.SWORD, sval: 1, dd: 2, ds: 6,
      resists: [{ element: "COLD", level: 3 }],
    });
    const cloak = item({
      handle: 2, tval: TV.CLOAK, sval: 1,
      resists: [{ element: "FIRE", level: 3 }],
    });
    const notice = (slainUniques: readonly { raceIndex: number; raceId?: string; name: string }[]) => {
      const base = makeScenarioView({ player: { cls: "Warrior", level: 30, depth: 75, maxDepth: 75 } });
      const player = base.player();
      Object.assign(player, { slainUniques });
      const ctx: BorgContext = {
        world: new BorgWorld(),
        view: { ...base, player: () => player, inventory: () => [sword, cloak] },
        act: makeFakeActions(),
        rng: makeBorgRng(),
      };
      borgNotice(ctx);
      return getDerived(ctx.world);
    };
    const alive = notice([]);
    const byName = notice([{ raceIndex: 4, name: "The Tarrasque" }]);
    const byId = notice([{ raceIndex: 4, raceId: "core:the-tarrasque", name: "not the display name" }]);
    const other = notice([{ raceIndex: 4, raceId: "core:fang", name: "Fang, Farmer" }]);
    /* C adds 90000 for each missing cold or fire immunity while the Tarrasque is alive. */
    expect(alive.weaponSwap.value - byName.weaponSwap.value).toBe(90000);
    expect(alive.armourSwap.value - byName.armourSwap.value).toBe(90000);
    expect(byId.weaponSwap.value).toBe(byName.weaponSwap.value);
    expect(byId.armourSwap.value).toBe(byName.armourSwap.value);
    expect(other.weaponSwap.value).toBe(alive.weaponSwap.value);
    expect(other.armourSwap.value).toBe(alive.armourSwap.value);
  });

  it("classifies food thresholds (PY_FOOD_*)", () => {
    const weak = mkCtx({ status: { blind: 0, confused: 0, afraid: 0, poisoned: 0, cut: 0, stun: 0, paralyzed: 0, food: 500 } });
    borgNotice(weak);
    expect(weak.world.self.trait[BI.ISWEAK]).toBe(1);
    expect(weak.world.self.trait[BI.ISHUNGRY]).toBe(1);

    const gorged = mkCtx({ status: { blind: 0, confused: 0, afraid: 0, poisoned: 0, cut: 0, stun: 0, paralyzed: 0, food: 10000 } });
    borgNotice(gorged);
    expect(gorged.world.self.trait[BI.ISGORGED]).toBe(1);
    expect(gorged.world.self.trait[BI.ISFULL]).toBe(1);
  });
});

describe("borg_notice equipment derivation", () => {
  it("folds resists, brands, armor, and weapon dice from items", () => {
    const ring = item({ tval: 21, resists: [{ element: "POIS", level: 1 }] });
    const weapon = item({
      tval: 9, dd: 2, ds: 5, weight: 50, toH: 5, toD: 3, brands: ["FIRE_3"],
    });
    const body = item({ tval: 16, ac: 20, toA: 5, weight: 200 });
    const ctx = mkCtx({}, equipArray({ 0: weapon, 2: ring, 6: body }));
    borgNotice(ctx);
    const t = ctx.world.self.trait;
    expect(t[BI.RPOIS]).toBe(1);
    expect(t[BI.WB_FIRE]).toBe(1);
    expect(t[BI.WTOHIT]).toBe(5);
    expect(t[BI.WTODAM]).toBe(3);
    expect(t[BI.WDD]).toBe(2);
    expect(t[BI.WDS]).toBe(5);
    /* armor = body ac(20) + to_a(5) + dex_ta[7]=0 (DEX 10). Weapon ac not added. */
    expect(t[BI.ARMOR]).toBe(25);
    /* weight = 50 (weapon) + 200 (body) + 0 (ring). */
    expect(t[BI.WEIGHT]).toBe(250);
  });

  it.each([["ACID_2", 4], ["ACID_3", 5], ["POIS_2", 6], ["POIS_3", 7]] as const)("values the known %s brand", (brand, factor) => {
    const weapon = item({ tval: 9, dd: 1, ds: 4, weight: 30, brands: [brand] });
    const ctx = mkCtx({}, equipArray({ 0: weapon }));
    const plain = mkCtx({}, equipArray({ 0: { ...weapon, brands: [] } }));
    borgNotice(ctx);
    borgNotice(plain);
    expect(borgPower(ctx) - borgPower(plain)).toBe(1 * 4 * 20 * 3 * ctx.world.self.trait[BI.BLOWS]! * factor / 2);
  });

  it("keeps the strongest slays across equipment slots", () => {
    const weapon = item({ tval: 9, dd: 1, ds: 4, weight: 30, slays: ["EVIL_2", "UNDEAD_5"] });
    const ring = item({ tval: 21, slays: ["UNDEAD_3", "DEMON_5"] });
    const boots = item({ tval: TV.BOOTS });
    const ctx = mkCtx({}, equipArray({ 0: weapon, 2: ring, 11: boots }));
    borgNotice(ctx);
    expect(ctx.world.self.trait[BI.WS_EVIL]).toBe(2);
    expect(ctx.world.self.trait[BI.WS_UNDEAD]).toBe(5);
    expect(ctx.world.self.trait[BI.WS_DEMON]).toBe(5);
    expect(ctx.world.self.trait[BI.WK_UNDEAD]).toBe(1);
    expect(ctx.world.self.trait[BI.WK_DEMON]).toBe(1);
  });
});

describe("borg_notice wiring", () => {
  it("counts worn stacks needing identification and rewards wearing them", () => {
    const ctx = mkCtx({}, equipArray({
      0: item({ name: "a sword {??}", number: 3 }),
      2: item({ inscription: "??", curses: ["doom"] }),
      3: item({ inscription: "??", curses: ["doom"], artifact: true }),
      4: item({ name: "a known ring" }),
      6: item({ inscription: "??", curses: ["removable"] }),
    }));
    borgNotice(ctx, { uncursable: (entry) => entry.curses.includes("removable") });
    const t = ctx.world.self.trait;
    expect(t[BI.WORN_NEED_ID]).toBe(3);
    expect(t[BI.ALL_NEED_ID]).toBe(3);
    const power = borgPower(ctx);
    t[BI.WORN_NEED_ID] = 0;
    expect(power - borgPower(ctx)).toBe(30000);
    borgNotice(ctx);
    expect(ctx.world.self.trait[BI.WORN_NEED_ID]).toBe(4);
    ctx.view.equipment = () => [];
    borgNotice(ctx);
    expect(ctx.world.self.trait[BI.WORN_NEED_ID]).toBe(0);
  });

  it("counts pack identification needs before awareness and curse checks, excluding ammo", () => {
    const ctx = mkCtx({}, equipArray({ 0: item({ name: "a sword {??}" }) }), [
      item({ name: "boots {??}", number: 5 }),
      item({ inscription: "??", aware: false, curses: ["doom"] }),
      item({ tval: TV.ARROW, name: "arrows {??}", number: 20 }),
      item({ name: "empty {??}", number: 0 }),
      item({ name: "known" }),
    ]);
    borgNotice(ctx);
    const t = ctx.world.self.trait;
    expect(t[BI.ALL_NEED_ID]).toBe(3);
    t[BI.AID] = 2;
    const power = borgPower(ctx);
    t[BI.ALL_NEED_ID] = 0;
    expect(power - borgPower(ctx)).toBe(12000);
    ctx.view.inventory = () => [];
    ctx.view.equipment = () => [];
    borgNotice(ctx);
    expect(ctx.world.self.trait[BI.ALL_NEED_ID]).toBe(0);
  });

  it("counts empty C pack slots after occupied quiver entries and rewards the first hole", () => {
    const arrows = item({ handle: 1, tval: TV.ARROW, number: 5 });
    const bolts = item({ handle: 2, tval: TV.BOLT, number: 5 });
    const pack = Array.from({ length: 20 }, (_, i) => item({ handle: i + 3 }));
    const ctx = mkCtx({}, [], [...pack, arrows, bolts]);
    ctx.view.quiver = () => [arrows, bolts];
    borgNotice(ctx);
    const t = ctx.world.self.trait;
    expect(t[BI.EMPTY]).toBe(1);
    const power = borgPower(ctx);
    t[BI.EMPTY] = 0;
    expect(power - borgPower(ctx)).toBe(4000);
    pack.push(item({ handle: 23, tval: TV.ARROW }));
    ctx.view.inventory = () => [...pack, arrows, bolts];
    borgNotice(ctx);
    expect(ctx.world.self.trait[BI.EMPTY]).toBe(0);
    pack[0] = item({ number: 0 });
    borgNotice(ctx);
    expect(ctx.world.self.trait[BI.EMPTY]).toBe(1);
  });

  it.each([
    ["spell", {}, SVAL.bow.long_bow, 20],
    ["activation", {}, SVAL.bow.long_bow, 20],
    ["none", {}, SVAL.bow.long_bow, 0],
    ["spell", {}, SVAL.bow.short_bow, 0],
    ["spell", { number: 4 }, SVAL.bow.long_bow, 0],
    ["spell", { number: 5 }, SVAL.bow.long_bow, 20],
    ["spell", { value: 0 }, SVAL.bow.long_bow, 0],
    ["spell", { tval: TV.BOLT }, SVAL.bow.long_bow, 0],
    ["spell", { curses: ["doom"] }, SVAL.bow.long_bow, 0],
    ["spell", { ego: true }, SVAL.bow.long_bow, 0],
    ["spell", { artifact: true }, SVAL.bow.long_bow, 0],
    ["spell", { name: "arrows {??}" }, SVAL.bow.long_bow, 0],
    ["spell", { aware: false }, SVAL.bow.long_bow, 0],
  ] satisfies [string, Partial<ItemView>, number | undefined, number][])("counts branding need with %s, %j and bow sval %i", (ability, changes, sval, expected) => {
    const ammo = item({ handle: 1, tval: TV.ARROW, number: 20, value: 100, ...changes });
    const ctx = mkCtx({}, equipArray({ 1: item({ tval: TV.BOW, sval: sval! }) }), [ammo]);
    ctx.view.quiver = () => [ammo];
    const spells = {
      ...defaultSpellSeam(),
      spellLegalFail: (spell: string, fail: number) => ability === "spell" && spell === "BRAND_AMMUNITION" && fail === 65,
      equipsItem: (act: string) => ability === "activation" && act === "act_firebrand",
    };
    borgNotice(ctx, { spells });
    expect(ctx.world.self.trait[BI.NEED_BRAND_WEAPON]).toBe(expected);
    ctx.view.quiver = () => [];
    borgNotice(ctx, { spells });
    expect(ctx.world.self.trait[BI.NEED_BRAND_WEAPON]).toBe(expected);
    borgNotice(ctx);
    expect(ctx.world.self.trait[BI.NEED_BRAND_WEAPON]).toBe(0);
  });
});

describe("borg_power weights (borg-power.c)", () => {
  /* A zeroed trait with the borg_notice defaults; MAXDEPTH 0 keeps the
   * depth-gated bonuses out so a single weight can be isolated. */
  function zeroTrait(): number[] {
    const t = new Array<number>(BI_MAX).fill(0);
    t[BI.SPEED] = 110;
    t[BI.BLOWS] = 1;
    t[BI.AMMO_TVAL] = -1;
    t[BI.AMMO_SIDES] = 4;
    t[BI.CLASS] = CLASS_WARRIOR;
    return t;
  }

  it("computes the fixed baseline for an empty warrior", () => {
    /* speed@110 = 55000 (power.c:298), low-level blows bonus = 45000
     * (power.c:167, CLEVEL<=10 * BLOWS 1), max-stat rewards = 190000
     * (power.c:1687), deep-prep bonus = 40000 (town ok, dlvl 2 blocked on
     * light). 55000 + 45000 + 190000 + 40000, minus both C missing-backup
     * sentinels (weapon and armour, each -1), =329998. */
    const ctx = mkCtx({}, [], []);
    ctx.world.self.trait = zeroTrait();
    // C adds both missing-backup sentinels (-1 weapon, -1 armour).
    expect(borgPower(ctx)).toBe(329998);
    expect(ctx.world.self.power).toBe(329998);
  });

  it("rewards resist/immunity flags by their exact weights", () => {
    const base = () => {
      const ctx = mkCtx({}, [], []);
      ctx.world.self.trait = zeroTrait();
      return ctx;
    };
    const p0 = borgPower(base());

    const withRpois = base();
    withRpois.world.self.trait[BI.RPOIS] = 1;
    expect(borgPower(withRpois) - p0).toBe(20000); /* power.c:461 */

    const withRfire = base();
    withRfire.world.self.trait[BI.RFIRE] = 1;
    expect(borgPower(withRfire) - p0).toBe(8000); /* power.c:453 */

    const withIcold = base();
    withIcold.world.self.trait[BI.ICOLD] = 1;
    expect(borgPower(withIcold) - p0).toBe(65000); /* power.c:437 */

    const withEsp = base();
    withEsp.world.self.trait[BI.ESP] = 1;
    expect(borgPower(withEsp) - p0).toBe(80000); /* power.c:433 */
  });

  it("penalizes curses by their exact weights", () => {
    const ctx = mkCtx({}, [], []);
    ctx.world.self.trait = zeroTrait();
    const p0 = borgPower(ctx);
    ctx.world.self.trait[BI.CRSTELE] = 1;
    expect(borgPower(ctx) - p0).toBe(-100000); /* power.c:635 */
  });
});

describe("borg_prepared (borg-prepared.c)", () => {
  /* A trait array kitted out to clear every band up to depth 99 for a warrior. */
  function decked(): number[] {
    const t = new Array<number>(BI_MAX).fill(0);
    t[BI.CLASS] = CLASS_WARRIOR;
    t[BI.MAXCLEVEL] = 50;
    t[BI.CLEVEL] = 50;
    t[BI.MAXDEPTH] = 90;
    t[BI.CDEPTH] = 90;
    t[BI.LIGHT] = 3;
    t[BI.FOOD] = 20;
    t[BI.AFUEL] = 10;
    t[BI.MAXHP] = 800;
    t[BI.SPEED] = 130;
    t[BI.ACCW] = 10;
    t[BI.ACSW] = 5;
    t[BI.APHASE] = 5;
    t[BI.RECALL] = 5;
    t[BI.ATELEPORT] = 6;
    t[BI.AESCAPE] = 3;
    t[BI.ATELEPORTLVL] = 2;
    t[BI.ESP] = 1;
    t[BI.FRACT] = 1;
    t[BI.SRFIRE] = t[BI.SRCOLD] = t[BI.SRELEC] = t[BI.SRACID] = 1;
    t[BI.RACID] = t[BI.RCOLD] = t[BI.RELEC] = 1;
    t[BI.SRPOIS] = t[BI.SRCONF] = t[BI.SRBLIND] = 1;
    t[BI.SRKAOS] = t[BI.SRDIS] = 1;
    t[BI.STR] = 78;
    t[BI.DEX] = 78;
    t[BI.CON] = 78;
    t[BI.AHEAL] = 3;
    t[BI.AEZHEAL] = 10; /* clears the depth-82 *heal* scum gate */
    return t;
  }

  function ctxWith(trait: number[]): BorgContext {
    const ctx = mkCtx({}, [], []);
    ctx.world.self.trait = trait;
    getDerived(ctx.world); /* fresh derived (has[] empty) */
    return ctx;
  }

  it("is always ready for town and depth 1", () => {
    expect(borgPrepared(ctxWith(decked()), 1)).toBeNull();
  });

  it("is ready at depth 99 when fully decked", () => {
    expect(borgPrepared(ctxWith(decked()), 99)).toBeNull();
  });

  it("flags a missing light as a restock need", () => {
    const t = decked();
    t[BI.LIGHT] = 0;
    expect(borgPrepared(ctxWith(t), 2)).toBe("restock light radius < 1");
  });

  it("requires free action from depth 20", () => {
    const t = decked();
    t[BI.FRACT] = 0;
    expect(borgPrepared(ctxWith(t), 25)).toBe("free action");
  });

  it("requires resist fire from depth 25", () => {
    const t = decked();
    t[BI.SRFIRE] = 0;
    expect(borgPrepared(ctxWith(t), 25)).toBe("resist fire");
  });

  it("requires +10 speed by depth 61-80", () => {
    const t = decked();
    t[BI.SPEED] = 118;
    expect(borgPrepared(ctxWith(t), 65)).toBe("+10 speed");
  });
});
