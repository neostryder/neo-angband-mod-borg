/**
 * P8.7 stores / shopping / home tests. Pure decision helpers are exercised
 * against hand-built StoreView / ItemView arrays (the preferred test
 * substrate), asserting the faithful thresholds, the exact home-power golden
 * values derived from borg-home-power.c, and the AgentCommands emitted.
 */

import { describe, expect, it } from "vitest";
import type {
  AgentView,
  ItemView,
  StoreView,
  StoreItemView,
} from "@rpgm-tools/neo-angband-core";
import { BorgWorld } from "../world/model.js";
import { makeScenarioView, makeFakeActions } from "../harness.js";
import { makeBorgRng } from "../rng.js";
import type { BorgContext } from "../context.js";
import { BI } from "../trait/trait-index.js";
import { TV, SVAL } from "../item/svals.js";
import { FEAT } from "../core-api.js";
import { think } from "../think.js";
import { buildStoreDeps, buildThinkSession, installThinkSession } from "../think-session.js";
import { borgNotice } from "../trait/trait.js";
import { perceive, makePerceiveMemo } from "../perceive.js";
import type { BorgLoadoutChange } from "../trait/simulate.js";
import {
  BORG_HOME,
  SHOP_TEMPLE,
  createStoreMemory,
  borgMinItemQuantity,
  borgPowerHome,
  borgObjectSimilar,
  borgStoreBuys,
  borgGoodBuy,
  borgGoodSell,
  borgCountSell,
  borgThinkShopBuyUseful,
  borgThinkShopBuy,
  borgThinkShopSellUseless,
  borgThinkShopSell,
  borgThinkHomeGrabUseless,
  borgThinkHomeSellUseful,
  borgChooseShop,
} from "./index.js";

/**
 * A partial where every field may also be explicitly undefined. SVAL table
 * lookups are `number | undefined` (noUncheckedIndexedAccess), so tests pass
 * those straight through as sval; the builders coalesce to a default.
 */
type PItem = { [K in keyof ItemView]?: ItemView[K] | undefined };

/** A complete ItemView from a partial. */
function item(p: PItem): ItemView {
  return {
    handle: p.handle ?? 1,
    kindKey: p.kindKey ?? "",
    aware: p.aware ?? true,
    nameColor: p.nameColor ?? "",
    label: p.label ?? "item",
    tval: p.tval ?? 0,
    sval: p.sval ?? 0,
    pval: p.pval ?? 0,
    number: p.number ?? 1,
    weight: p.weight ?? 0,
    ac: p.ac ?? 0,
    toA: p.toA ?? 0,
    toH: p.toH ?? 0,
    toD: p.toD ?? 0,
    dd: p.dd ?? 0,
    ds: p.ds ?? 0,
    ego: p.ego ?? false,
    artifact: p.artifact ?? false,
    flags: p.flags ?? [],
    modifiers: p.modifiers ?? [],
    brands: p.brands ?? [],
    slays: p.slays ?? [],
    resists: p.resists ?? [],
    curses: p.curses ?? [],
    egoName: p.egoName ?? null,
    artifactName: p.artifactName ?? null,
    activation: p.activation ?? false,
    timeout: p.timeout ?? 0,
    inscription: p.inscription ?? null,
    ...(p.value !== undefined ? { value: p.value } : {}),
  };
}

/** A store ware (ItemView + index/price). */
function ware(index: number, p: PItem & { price?: number }): StoreItemView {
  return { ...item(p), index, ...(p.price !== undefined ? { price: p.price } : {}) };
}

/** A store view. */
function store(
  feat: number,
  isHome: boolean,
  stock: StoreItemView[],
  purse = 30000,
): StoreView {
  return {
    feat,
    featName: isHome ? "Home" : "Store",
    isHome,
    owner: { name: "keeper", purse },
    stock,
  };
}

/** A BorgContext over a scenario view with inventory/equipment/stores overrides. */
function makeCtx(over: {
  inventory?: ItemView[];
  equipment?: Array<ItemView | null>;
  stores?: StoreView[];
  traits?: Partial<Record<BI, number>>;
  power?: number;
}): { ctx: BorgContext; act: ReturnType<typeof makeFakeActions> } {
  const base = makeScenarioView();
  const view: AgentView = {
    ...base,
    inventory: () => over.inventory ?? [],
    equipment: () => over.equipment ?? [],
    stores: () => over.stores ?? [],
  };
  const world = new BorgWorld();
  if (over.traits) {
    for (const [k, v] of Object.entries(over.traits)) {
      world.self.trait[Number(k) as BI] = v;
    }
  }
  world.self.power = over.power ?? 0;
  const act = makeFakeActions();
  const ctx: BorgContext = { world, view, act, rng: makeBorgRng(1) };
  return { ctx, act };
}

/* ------------------------------------------------------------------ *
 * borg_min_item_quantity (borg-store-sell.c:281).
 * ------------------------------------------------------------------ */

describe("borgMinItemQuantity", () => {
  it("trades 1 when poor (gold < 250)", () => {
    const { ctx } = makeCtx({ traits: { [BI.GOLD]: 100 } });
    expect(borgMinItemQuantity(ctx, item({ tval: TV.ARROW, number: 10, value: 1 }))).toBe(1);
  });
  it("trades up to 5 ammo when flush", () => {
    const { ctx } = makeCtx({ traits: { [BI.GOLD]: 300 } });
    expect(borgMinItemQuantity(ctx, item({ tval: TV.ARROW, number: 10, value: 1 }))).toBe(5);
    expect(borgMinItemQuantity(ctx, item({ tval: TV.ARROW, number: 3, value: 1 }))).toBe(3);
  });
  it("trades up to 3 food when flush", () => {
    const { ctx } = makeCtx({ traits: { [BI.GOLD]: 300 } });
    expect(borgMinItemQuantity(ctx, item({ tval: TV.FOOD, number: 10, value: 1 }))).toBe(3);
    expect(borgMinItemQuantity(ctx, item({ tval: TV.FOOD, number: 2, value: 1 }))).toBe(2);
  });
  it("trades 1 for expensive items (value > 5)", () => {
    const { ctx } = makeCtx({ traits: { [BI.GOLD]: 300 } });
    expect(borgMinItemQuantity(ctx, item({ tval: TV.ARROW, number: 10, value: 50 }))).toBe(1);
  });
});

/* ------------------------------------------------------------------ *
 * borg_power_home golden values (borg-home-power.c).
 * ------------------------------------------------------------------ */

describe("borgPowerHome", () => {
  it("values an empty home at 0", () => {
    const { ctx } = makeCtx({ stores: [store(0, true, [])] });
    expect(borgPowerHome(ctx)).toBe(0);
  });

  it("rewards one telepathy item at +1000 (aux1 ladder)", () => {
    const { ctx } = makeCtx({
      stores: [
        store(0, true, [
          ware(0, { tval: TV.AMULET, flags: ["TELEPATHY"], value: 100 }),
        ]),
      ],
    });
    expect(borgPowerHome(ctx)).toBe(1000);
  });

  it("penalises a duplicate stack (-50000) atop the ladder", () => {
    /* two telepathy amulets: ladder(2)=1500, one duplicate -> -50000. */
    const { ctx } = makeCtx({
      stores: [
        store(0, true, [
          ware(0, { tval: TV.AMULET, number: 2, flags: ["TELEPATHY"], value: 100 }),
        ]),
      ],
    });
    expect(borgPowerHome(ctx)).toBe(1500 - 50000);
  });

  it("rewards resist poison at +5000", () => {
    const { ctx } = makeCtx({
      stores: [
        store(0, true, [
          ware(0, {
            tval: TV.SOFT_ARMOR,
            resists: [{ element: "POIS", level: 1 }],
            value: 100,
          }),
        ]),
      ],
    });
    expect(borgPowerHome(ctx)).toBe(5000);
  });

  it("rewards spare word-of-recall scrolls (100 each, capped at 5)", () => {
    /* aux2: num_recall loop 100 * min(5, n). */
    const { ctx } = makeCtx({
      stores: [
        store(0, true, [
          ware(0, {
            tval: TV.SCROLL,
            sval: SVAL.scroll.word_of_recall,
            number: 8,
            value: 100,
          }),
        ]),
      ],
    });
    expect(borgPowerHome(ctx)).toBe(500);
  });
});

/* ------------------------------------------------------------------ *
 * borg_object_similar (borg-store-sell.c:75).
 * ------------------------------------------------------------------ */

describe("borgObjectSimilar", () => {
  it("stacks two identical potions", () => {
    const a = item({ tval: TV.POTION, sval: 5, number: 1 });
    const b = item({ tval: TV.POTION, sval: 5, number: 1 });
    expect(borgObjectSimilar(a, b)).toBe(true);
  });
  it("rejects different svals", () => {
    const a = item({ tval: TV.POTION, sval: 5 });
    const b = item({ tval: TV.POTION, sval: 6 });
    expect(borgObjectSimilar(a, b)).toBe(false);
  });
  it("rejects at the max-stack limit (40)", () => {
    const a = item({ tval: TV.POTION, sval: 5, number: 39 });
    const b = item({ tval: TV.POTION, sval: 5, number: 1 });
    expect(borgObjectSimilar(a, b)).toBe(false);
  });
});

/* ------------------------------------------------------------------ *
 * borg_store_buys (borg-store-sell.c:701).
 * ------------------------------------------------------------------ */

describe("borgStoreBuys", () => {
  it("general store (0) buys food, not rings", () => {
    expect(borgStoreBuys(item({ tval: TV.FOOD }), 0)).toBe(true);
    expect(borgStoreBuys(item({ tval: TV.RING }), 0)).toBe(false);
  });
  it("magic shop (5) buys rings", () => {
    expect(borgStoreBuys(item({ tval: TV.RING }), 5)).toBe(true);
  });
  it("black market (6) buys light; anything with no_selling", () => {
    expect(borgStoreBuys(item({ tval: TV.LIGHT }), 6)).toBe(true);
    expect(borgStoreBuys(item({ tval: TV.RING }), 6)).toBe(false);
    expect(borgStoreBuys(item({ tval: TV.RING }), 6, { noSelling: true })).toBe(true);
  });
});

/* ------------------------------------------------------------------ *
 * borg_good_buy (borg-store-buy.c:68).
 * ------------------------------------------------------------------ */

describe("borgGoodBuy", () => {
  it("rejects enchanted ammo before clevel 35", () => {
    const { ctx } = makeCtx({ traits: { [BI.CLEVEL]: 10, [BI.MAXCLEVEL]: 10 } });
    const arrow = ware(0, { tval: TV.ARROW, toH: 3 });
    expect(borgGoodBuy(ctx, arrow, 3, 0)).toBe(false);
  });
  it("accepts plain ammo", () => {
    const { ctx } = makeCtx({ traits: { [BI.CLEVEL]: 10, [BI.MAXCLEVEL]: 10 } });
    const arrow = ware(0, { tval: TV.ARROW });
    expect(borgGoodBuy(ctx, arrow, 3, 0)).toBe(true);
  });
  it("rejects black-market non-special buys while poor", () => {
    const { ctx } = makeCtx({ traits: { [BI.CLEVEL]: 10, [BI.MAXCLEVEL]: 10, [BI.GOLD]: 100 } });
    const wand = ware(0, { tval: TV.WAND, sval: SVAL.wand.wonder });
    expect(borgGoodBuy(ctx, wand, 6, 0)).toBe(false);
  });
  it("accepts a black-market Potion of Healing (special list)", () => {
    const { ctx } = makeCtx({ traits: { [BI.CLEVEL]: 10, [BI.MAXCLEVEL]: 10, [BI.GOLD]: 100 } });
    const pot = ware(0, { tval: TV.POTION, sval: SVAL.potion.healing });
    expect(borgGoodBuy(ctx, pot, 6, 0)).toBe(true);
  });
});

/* ------------------------------------------------------------------ *
 * borg_good_sell (borg-store-sell.c:816).
 * ------------------------------------------------------------------ */

describe("borgGoodSell", () => {
  it("sells a valued weapon a weapon shop buys (low level)", () => {
    const { ctx } = makeCtx({ traits: { [BI.MAXCLEVEL]: 5 } });
    const sword = item({ tval: TV.SWORD, value: 100 });
    expect(borgGoodSell(ctx, sword, 2)).toBe(true); /* shop 2 = weapon shop */
  });
  it("does not sell to a shop that will not buy the type", () => {
    const { ctx } = makeCtx({ traits: { [BI.MAXCLEVEL]: 5 } });
    const sword = item({ tval: TV.SWORD, value: 100 });
    expect(borgGoodSell(ctx, sword, 0)).toBe(false); /* general store */
  });
  it("never sells a worthless (0-value) weapon", () => {
    const { ctx } = makeCtx({ traits: { [BI.MAXCLEVEL]: 5 } });
    const sword = item({ tval: TV.SWORD, value: 0 });
    expect(borgGoodSell(ctx, sword, 2)).toBe(false);
  });
});

/* ------------------------------------------------------------------ *
 * Step 3 -- buy from shop (planning + acting).
 * ------------------------------------------------------------------ */

describe("borgThinkShopBuyUseful + borgThinkShopBuy", () => {
  it("targets and buys an item the power seam approves", () => {
    const stores = [
      store(0, false, [
        ware(0, { tval: TV.FOOD, sval: SVAL.food.ration, number: 5, value: 1, price: 10 }),
      ]),
    ];
    const { ctx } = makeCtx({
      stores,
      power: 1000,
      traits: { [BI.GOLD]: 300, [BI.FOOD]: 5, [BI.LIGHT]: 3, [BI.MAXCLEVEL]: 10 },
    });
    const mem = createStoreMemory();
    const deps = { mem, buyShopEval: () => 1100 };

    expect(borgThinkShopBuyUseful(ctx, deps)).toBe(true);
    expect(ctx.world.self.goal.shop).toBe(0);
    expect(ctx.world.self.goal.ware).toBe(0);

    const cmd = borgThinkShopBuy(ctx, 0, deps);
    expect(cmd).not.toBeNull();
    expect(cmd).toMatchObject({ code: "shop-buy", args: { index: 0 } });
    /* goal cleared, purchase recorded. */
    expect(ctx.world.self.goal.ware).toBe(-1);
    expect(mem.boughtNum).toBe(0);
  });

  it("does not buy when the power seam shows no gain (conservative default)", () => {
    const stores = [
      store(0, false, [
        ware(0, { tval: TV.FOOD, sval: SVAL.food.ration, number: 5, value: 1, price: 10 }),
      ]),
    ];
    const { ctx } = makeCtx({
      stores,
      power: 1000,
      traits: { [BI.GOLD]: 300, [BI.FOOD]: 5, [BI.LIGHT]: 3, [BI.MAXCLEVEL]: 10 },
    });
    expect(borgThinkShopBuyUseful(ctx)).toBe(false);
  });
});

/* ------------------------------------------------------------------ *
 * Step 2 -- sell to shop (planning + acting).
 * ------------------------------------------------------------------ */

describe("borgThinkShopSellUseless + borgThinkShopSell", () => {
  it("targets and sells a weapon to the weapon shop", () => {
    const inv = [item({ handle: 42, tval: TV.SWORD, value: 100 })];
    const stores = [
      store(0, false, []), /* general */
      store(0, false, []), /* armoury */
      store(0, false, []), /* weapon (index 2) */
    ];
    const { ctx } = makeCtx({
      inventory: inv,
      stores,
      power: 1000,
      traits: { [BI.MAXCLEVEL]: 5 },
    });
    const mem = createStoreMemory();
    const deps = { mem, sellEval: () => 1000 };

    expect(borgThinkShopSellUseless(ctx, deps)).toBe(true);
    expect(ctx.world.self.goal.shop).toBe(2);
    expect(ctx.world.self.goal.item).toBe(0);

    const cmd = borgThinkShopSell(ctx, 2, deps);
    expect(cmd).toMatchObject({ code: "shop-sell", args: { handle: 42 } });
    expect(mem.soldNum).toBe(0);
    expect(ctx.world.self.goal.item).toBe(-1);
  });

  it("sells nothing without a power seam (conservative default)", () => {
    const inv = [item({ handle: 42, tval: TV.SWORD, value: 100 })];
    const stores = [store(0, false, []), store(0, false, []), store(0, false, [])];
    const { ctx } = makeCtx({ inventory: inv, stores, power: 1000, traits: { [BI.MAXCLEVEL]: 5 } });
    expect(borgThinkShopSellUseless(ctx)).toBe(false);
  });
});

/* ------------------------------------------------------------------ *
 * Step 6 -- grab useless home item (pure home power, no seam).
 * ------------------------------------------------------------------ */

describe("borgThinkHomeGrabUseless", () => {
  it("grabs a duplicate that drags home power down", () => {
    const dup = { tval: TV.SOFT_ARMOR, sval: 3, value: 10 };
    const stores = [
      store(0, true, [ware(0, dup), ware(1, dup), ware(2, dup)]),
    ];
    const { ctx } = makeCtx({ stores });
    expect(borgThinkHomeGrabUseless(ctx)).toBe(true);
    expect(ctx.world.self.goal.shop).toBe(BORG_HOME);
    /* all three removals tie; the last wins (equality does not skip). */
    expect(ctx.world.self.goal.ware).toBe(2);
  });
});

/* ------------------------------------------------------------------ *
 * Step 1 -- stash to home (home power computed; player gate is a seam).
 * ------------------------------------------------------------------ */

describe("borgThinkHomeSellUseful", () => {
  it("stashes a home-improving item into an empty home (with the player-power seam)", () => {
    const inv = [item({ handle: 7, tval: TV.AMULET, flags: ["TELEPATHY"], value: 100 })];
    const stores = [store(0, true, [])];
    const { ctx } = makeCtx({ inventory: inv, stores, power: 500 });
    const deps = { sellHomeBadEval: () => 500 };
    const r = borgThinkHomeSellUseful(ctx, deps);
    expect(r.chosen).toBe(true);
    expect(ctx.world.self.goal.shop).toBe(BORG_HOME);
    expect(ctx.world.self.goal.item).toBe(0);
  });

  it("stashes nothing without the player-power seam (conservative default)", () => {
    const inv = [item({ handle: 7, tval: TV.AMULET, flags: ["TELEPATHY"], value: 100 })];
    const stores = [store(0, true, [])];
    const { ctx } = makeCtx({ inventory: inv, stores, power: 500 });
    expect(borgThinkHomeSellUseful(ctx).chosen).toBe(false);
  });
});

/* ------------------------------------------------------------------ *
 * borg_choose_shop immediate shopping (borg-think-store.c:87).
 * ------------------------------------------------------------------ */

describe("borgChooseShop", () => {
  it("starts without a ware goal and selects a known healing purchase", () => {
    const { ctx } = makeCtx({
      stores: [store(0, false, []), store(0, false, []), store(0, false, []),
        store(0, false, [ware(4, { tval: TV.POTION, sval: SVAL.potion.cure_light, price: 15 })])],
      traits: { [BI.GOLD]: 100, [BI.FOOD]: 5, [BI.LIGHT]: 2, [BI.CLEVEL]: 1 },
    });
    expect(borgChooseShop(ctx, { buyShopEval: () => 100 })).toBe(true);
    expect(ctx.world.self.goal.shop).toBe(SHOP_TEMPLE);
    expect(borgThinkShopBuy(ctx, SHOP_TEMPLE)?.code).toBe("shop-buy");
  });

  it("visits a known door before it can choose from unseen stock", () => {
    const shops = [store(0, false, [])];
    const { ctx } = makeCtx({ stores: shops,
      traits: { [BI.GOLD]: 100, [BI.FOOD]: 5, [BI.LIGHT]: 2, [BI.CLEVEL]: 1 } });
    const deps = { mem: createStoreMemory(), shopKnown: (i: number) => i === 0, buyShopEval: () => 100 };
    expect(borgChooseShop(ctx, deps)).toBe(true);
    expect(ctx.world.self.goal.shop).toBe(0);
    expect(ctx.world.self.goal.ware).toBe(-1);
    expect(borgThinkShopBuy(ctx, 0, deps)).toBeNull();
    shops[0]!.stock.push(ware(2, { tval: TV.FOOD, sval: SVAL.food.ration, price: 3 }));
    expect(borgChooseShop(ctx, deps)).toBe(true);
    expect(borgThinkShopBuy(ctx, 0, deps)).toMatchObject({ code: "shop-buy", args: { index: 2 } });
  });

  it("does not plan a stock visit without a known door or spending money", () => {
    const { ctx } = makeCtx({ stores: [store(0, false, [])],
      traits: { [BI.GOLD]: 100, [BI.FOOD]: 5, [BI.LIGHT]: 2 } });
    expect(borgChooseShop(ctx, { shopKnown: () => false })).toBe(false);
    ctx.world.self.trait[BI.GOLD] = 0;
    expect(borgChooseShop(ctx, { shopKnown: () => true })).toBe(false);
  });


  it("bails out in the dungeon", () => {
    const { ctx } = makeCtx({ traits: { [BI.CDEPTH]: 5 } });
    expect(borgChooseShop(ctx)).toBe(false);
  });

  it("buys healing immediately at the temple when cut", () => {
    const stores = [
      store(0, false, []), /* 0 general */
      store(0, false, []), /* 1 armoury */
      store(0, false, []), /* 2 weapon */
      store(0, false, [
        ware(0, { tval: TV.POTION, sval: SVAL.potion.cure_critical, value: 20, price: 20 }),
      ]), /* 3 temple */
    ];
    const { ctx } = makeCtx({
      stores,
      power: 1000,
      traits: { [BI.CDEPTH]: 0, [BI.ISCUT]: 1, [BI.GOLD]: 300, [BI.FOOD]: 5, [BI.LIGHT]: 3, [BI.MAXCLEVEL]: 10 },
    });
    const deps = { mem: createStoreMemory(), buyShopEval: () => 1100 };
    expect(borgChooseShop(ctx, deps)).toBe(true);
    expect(ctx.world.self.goal.shop).toBe(SHOP_TEMPLE);
  });
});

function shopScenario(
  shopNum: number,
  inventory: ItemView[] = [],
  equipment: Array<ItemView | null> = [],
  stock: StoreItemView[] = [],
  score: (change: BorgLoadoutChange) => number = () => 1000,
) {
  const stores = Array.from({ length: 8 }, (_, index) =>
    store(FEAT.STORE_GENERAL + index, index === BORG_HOME, index === shopNum ? stock : []));
  const { ctx } = makeCtx({ inventory, equipment, stores, power: 1000 });
  ctx.world.wipeLevel(0);
  borgNotice(ctx);
  perceive(ctx.world, ctx.view, makePerceiveMemo());
  const { x, y } = ctx.view.player().grid;
  ctx.world.map.at(x, y).feat = stores[shopNum]!.feat;
  let inStore = true;
  const session = buildThinkSession({ inShop: () => inStore ? shopNum : null, loadoutPower: (_ctx, change) => score(change) });
  installThinkSession(ctx.world, session);
  return { ctx, session, inventory, equipment, stores, setInStore: (open: boolean) => { inStore = open; } };
}

describe("the production shop ladder", () => {
  it("moves on after inspecting an empty store instead of visiting it again", () => {
    const { ctx, session } = shopScenario(0);
    ctx.world.self.goal.doBest = false;
    expect(think(ctx)?.code).toBe("shop-exit");
    expect(session.storeMem.visited.has(0)).toBe(true);
    ctx.world.self.trait[BI.GOLD] = 100;
    session.flow.state.shopX[0] = session.flow.state.shopY[0] = 10;
    session.flow.state.shopX[1] = session.flow.state.shopY[1] = 12;
    expect(borgChooseShop(ctx, buildStoreDeps(session))).toBe(true);
    expect(ctx.world.self.goal.shop).toBe(1);
  });

  it.each([
    [2000, 1350, "shop-buy"],
    [2001, 1350, "shop-exit"],
    [2000, 1351, "shop-exit"],
  ])("applies the level and panel bails before an existing goal at %i/%i", (elapsed, panel, code) => {
    const { ctx, session } = shopScenario(0, [], [], [ware(0, { tval: TV.FOOD, value: 1 })]);
    session.flow.state.borgBegan = 500;
    ctx.world.clock = 500 + Number(elapsed);
    ctx.world.self.timeThisPanel = Number(panel);
    Object.assign(ctx.world.self.goal, { shop: 0, ware: 0, item: -1, type: 3 });
    expect(think(ctx)).toMatchObject({ code });
    expect(ctx.world.self.goal.type).toBe(0);
    expect(ctx.world.self.goal.shop).toBe(-1);
  });

  it("searches equipment combinations before shopping and executes a home plan across turns", () => {
    const old = item({ handle: 40, tval: TV.SWORD, sval: 1, value: 10 });
    const sword = ware(0, { handle: 41, tval: TV.SWORD, sval: 2, value: 100, number: 2 });
    const bow = item({ handle: 42, tval: TV.BOW, value: 100 });
    const { ctx, equipment, inventory, stores, setInStore } = shopScenario(BORG_HOME, [bow], [old], [sword], (change) => {
      const choices = change.wieldAt ?? [];
      const weapon = choices.some((choice) => choice.slot === 0);
      const launcher = choices.some((choice) => choice.slot === 1);
      return choices.length === 0 ? 1000 : weapon && launcher ? 1100 : 900;
    });
    expect(ctx.world.self.goal.doBest).toBe(true);
    expect(think(ctx)).toMatchObject({ code: "shop-exit" });
    expect(ctx.world.self.goal.doBest).toBe(false);
    setInStore(false);
    expect(think(ctx)).toMatchObject({ code: "wield", args: { handle: 42 } });
    equipment[1] = inventory.pop()!;
    expect(think(ctx)).toMatchObject({ code: "hold" });
    setInStore(true);
    expect(think(ctx)).toMatchObject({ code: "shop-sell", args: { handle: 40, quantity: 1 } });
    equipment[0] = null;
    expect(think(ctx)).toMatchObject({ code: "shop-buy", args: { index: 0, quantity: 1 } });
    stores[BORG_HOME]!.stock = [];
    inventory.push({ ...sword, handle: 99, number: 1 });
    expect(think(ctx)).toMatchObject({ code: "shop-exit" });
    setInStore(false);
    expect(think(ctx)).toMatchObject({ code: "wield", args: { handle: 99 } });
    equipment[0] = inventory.pop()!;
    think(ctx);
    expect(ctx.world.self.goal.bestItems).toBeUndefined();
    expect(ctx.world.self.goal.doBest).toBe(false);
  });

  it("leaves Home before taking off gear for a carried upgrade", () => {
    const old = item({ handle: 10, tval: TV.BOOTS, sval: 1 });
    const boots = item({ handle: 11, tval: TV.BOOTS, sval: 2, value: 100 });
    const equipment = Array<ItemView | null>(12).fill(null);
    equipment[11] = old;
    const { ctx, inventory, setInStore } = shopScenario(BORG_HOME, [boots], equipment, [], (change) => change.wieldAt?.length ? 1001 : 1000);
    expect(ctx.world.self.goal.shop).toBe(-1);
    expect(think(ctx)).toMatchObject({ code: "shop-exit" });
    setInStore(false);
    expect(think(ctx)).toMatchObject({ code: "takeoff", args: { handle: 10 } });
    equipment[11] = null;
    inventory.push(old);
    expect(think(ctx)).toMatchObject({ code: "wield", args: { handle: 11 } });
  });

  it.each([0, BORG_HOME])("leaves store %i before replacing a non-artifact digger", (shopNum) => {
    const sword = item({ handle: 20, tval: TV.SWORD, value: 100 });
    const { ctx, setInStore } = shopScenario(shopNum, [sword], [item({ tval: TV.DIGGING })], [], (change) => change.wield?.length ? 1100 : 1000);
    ctx.world.self.goal.doBest = false;
    expect(think(ctx)).toMatchObject({ code: "shop-exit" });
    expect(ctx.world.self.timeThisPanel).toBe(1);
    setInStore(false);
    expect(think(ctx)).toMatchObject({ code: "wield", args: { handle: 20 } });
    expect(ctx.world.self.timeThisPanel).toBe(2);
  });

  it("requires a pack hole before replacing a shop digger", () => {
    const sword = item({ handle: 20, tval: TV.SWORD, value: 100 });
    const pack = [sword, ...Array.from({ length: 22 }, (_, handle) => item({ handle: 100 + handle, tval: TV.FOOD }))];
    const { ctx, setInStore } = shopScenario(0, pack, [item({ tval: TV.DIGGING })], [], (change) => change.wield?.length ? 1100 : 1000);
    expect(think(ctx)).toMatchObject({ code: "shop-exit" });
    setInStore(false);
    expect(think(ctx)?.code).not.toBe("wield");
    pack.pop();
    expect(think(ctx)).toMatchObject({ code: "wield", args: { handle: 20 } });
  });

  it.each([TV.SWORD, TV.DIGGING])("keeps ordinary weapons and artifact diggers out of the shop wear fallback (%i)", (tval) => {
    const { ctx } = shopScenario(0, [item({ handle: 20, tval: TV.SWORD, value: 100 })], [item({ tval, artifact: tval === TV.DIGGING })], [], (change) => change.wield?.length ? 1100 : 1000);
    expect(think(ctx)).toMatchObject({ code: "shop-exit" });
    expect(ctx.world.self.timeThisPanel).toBe(1);
    expect(ctx.rng.randint0(100)).toBe(makeBorgRng(1).randint0(100));
  });

  it.each([20000, 20010])("leaves during clock wrap %i before optimal wear or clearing shop goals", (clock) => {
    let wrapping = true;
    const { ctx, setInStore } = shopScenario(BORG_HOME, [item({ tval: TV.BOOTS, value: 100 })], [], [], (change) => {
      if (wrapping) throw new Error("equipment evaluation during clock wrap");
      return change.wieldAt?.length ? 1001 : 1000;
    });
    ctx.world.clock = clock;
    ctx.world.self.goal.shop = BORG_HOME;
    expect(think(ctx)).toMatchObject({ code: "shop-exit" });
    expect(ctx.world.self.goal.shop).toBe(BORG_HOME);
    expect(ctx.world.self.goal.doBest).toBe(true);
    wrapping = false;
    ctx.world.clock = 20011;
    expect(think(ctx)).toMatchObject({ code: "shop-exit" });
    setInStore(false);
    expect(think(ctx)).toMatchObject({ code: "wield" });
  });

  it.each(["pack", "home"])("defers home optimization when the %s is full", (full) => {
    const { ctx } = shopScenario(BORG_HOME,
      Array.from({ length: full === "pack" ? 23 : 1 }, (_, handle) => item({ handle, tval: TV.BOOTS, value: 1 })), [],
      Array.from({ length: full === "home" ? 24 : 0 }, (_, index) => ware(index, { tval: TV.BOOTS, value: 1 })));
    think(ctx);
    expect(ctx.world.self.goal.doBest).toBe(true);
    expect(ctx.world.self.goal.bestItems).toBeUndefined();
    ctx.world.self.goal.doBest = false;
    ctx.world.wipeLevel(0);
    expect(ctx.world.self.goal.doBest).toBe(true);
  });

  it("uses distinct ring candidates in the C slot order and keeps the first equally good plan", () => {
    const rings = [item({ handle: 10, tval: TV.RING, sval: 1, value: 100 }), item({ handle: 11, tval: TV.RING, sval: 2, value: 100 })];
    const seen: BorgLoadoutChange[] = [];
    const { ctx, setInStore } = shopScenario(BORG_HOME, rings, [], [], (change) => {
      seen.push(change);
      return change.wieldAt?.length === 2 ? 1100 : 1000;
    });
    expect(think(ctx)).toMatchObject({ code: "shop-exit" });
    setInStore(false);
    expect(think(ctx)).toMatchObject({ code: "wield", args: { handle: 10 } });
    const paired = seen.filter((change) => change.wieldAt?.length === 2);
    expect(paired[0]!.wieldAt).toEqual([
      { item: { from: "gear", handle: 10 }, slot: 3 },
      { item: { from: "gear", handle: 11 }, slot: 2 },
    ]);
    expect(paired.every((change) => JSON.stringify(change.wieldAt![0]!.item) !== JSON.stringify(change.wieldAt![1]!.item))).toBe(true);
    expect(ctx.rng.randint0(100)).toBe(makeBorgRng(1).randint0(100));
  });

  it("keeps home optimization pending until loadout answers arrive", () => {
    let ready = false;
    const { ctx, session, setInStore } = shopScenario(BORG_HOME, [item({ handle: 20, tval: TV.BOOTS, value: 100 })]);
    const live = buildThinkSession({ inShop: session.resolvers.inShop!, loadoutPower: (_ctx, change) => ready ? change.wieldAt?.length ? 1001 : 1000 : null });
    installThinkSession(ctx.world, live);
    think(ctx);
    expect(ctx.world.self.goal.doBest).toBe(true);
    ready = true;
    expect(think({ ...ctx })).toMatchObject({ code: "shop-exit" });
    setInStore(false);
    expect(think({ ...ctx })).toMatchObject({ code: "wield", args: { handle: 20 } });
  });
});

/* ------------------------------------------------------------------ *
 * borg_count_sell (borg-store-sell.c:1163).
 * ------------------------------------------------------------------ */

describe("borgCountSell", () => {
  it("counts a valuable non-protected item when the seam keeps power", () => {
    const inv = [item({ tval: TV.SWORD, value: 5000 })];
    const { ctx } = makeCtx({
      inventory: inv,
      power: 1000,
      traits: { [BI.GOLD]: 0, [BI.CLEVEL]: 20, [BI.MAXCLEVEL]: 20 },
    });
    expect(borgCountSell(ctx, { sellEval: () => 1000 })).toBe(1);
  });

  it("does not count protected consumables (Potion of Speed)", () => {
    const inv = [item({ tval: TV.POTION, sval: SVAL.potion.speed, value: 5000 })];
    const { ctx } = makeCtx({
      inventory: inv,
      power: 1000,
      traits: { [BI.GOLD]: 0, [BI.CLEVEL]: 20, [BI.MAXCLEVEL]: 20 },
    });
    expect(borgCountSell(ctx, { sellEval: () => 1000 })).toBe(0);
  });
});
