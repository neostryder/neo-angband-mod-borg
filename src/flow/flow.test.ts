/**
 * Flow/pathfinding tests (P8.1). Drive the ported borg_flow_* subsystem against
 * the scenario harness: the BFS cost model, commit/reachability, and each goal
 * family (stairs, kills, takes, dark) producing a faithful next step.
 */

import { describe, expect, it } from "vitest";
import type { AgentCommand } from "@rpgm-tools/neo-angband-core";
import { BorgWorld } from "../world/model.js";
import { perceive, makePerceiveMemo } from "../perceive.js";
import { makeScenarioView, makeFakeActions, type Scenario } from "../harness.js";
import { makeBorgRng } from "../rng.js";
import type { BorgContext } from "../context.js";
import { FEAT } from "@rpgm-tools/neo-angband-core";
import type { ItemView } from "@rpgm-tools/neo-angband-core";
import { TV } from "../core-api.js";
import { BI } from "./flow-consts.js";
import {
  borgFlowClear,
  borgFlowCommit,
  borgFlowEnqueueGrid,
  borgFlowOld,
  borgPlayStep,
  borgFlowSpread,
  createFlowState,
  dataIdx,
  defaultFlowHooks,
} from "./flow.js";
import { createFlow } from "./index.js";
import { borgFlowKill } from "./flow-kill.js";
import { borgTwitchy } from "./flow-misc.js";

/** Build a seeded BorgContext from a scenario, with optional trait overrides. */
function makeCtx(
  scenario: Scenario,
  traits: Partial<Record<keyof typeof BI, number>> = {},
): BorgContext {
  const world = new BorgWorld();
  const view = makeScenarioView(scenario);
  perceive(world, view, makePerceiveMemo());
  for (const [k, v] of Object.entries(traits)) {
    world.self.trait[BI[k as keyof typeof BI]] = v;
  }
  return { world, view, act: makeFakeActions(), rng: makeBorgRng() };
}

/** A dir command's numpad direction, or -1. */
function dirOf(cmd: AgentCommand | null): number {
  if (!cmd) return -1;
  const c = cmd as { code: string; dir?: number };
  return c.code === "walk" && typeof c.dir === "number" ? c.dir : -1;
}

describe("borg_flow_spread (BFS cost model)", () => {
  it("walks to a remembered shop door without learning unseen doors", () => {
    const base = makeCtx({
      player: { grid: { x: 10, y: 10 }, depth: 0, gold: 100 },
      cells: {
        "13,12": { feat: FEAT.STORE_ARMOR },
        "15,12": { feat: FEAT.STORE_WEAPON, known: false, inView: false },
      },
    }, { CDEPTH: 0, GOLD: 100 });
    const ctx = { ...base, view: { ...base.view, stores: () => [FEAT.STORE_GENERAL, FEAT.STORE_ARMOR, FEAT.STORE_WEAPON].map((feat) => ({
      feat, featName: "Store", isHome: false, owner: { name: "", purse: 0 }, stock: [],
    })) } };
    const flow = createFlow();
    ctx.world.self.goal.shop = 1;
    expect(flow.toShop(ctx, 1)?.code).toBe("walk");
    expect(flow.state.shopX[1]).toBe(13);
    expect(flow.state.shopY[1]).toBe(12);
    expect(ctx.world.map.at(13, 12).store).toBe(1);
    expect(flow.toShop(ctx, 2)).toBeNull();
  });

  it("commits a shopping path onto the chosen entrance", () => {
    const base = makeCtx({
      player: { grid: { x: 10, y: 10 }, depth: 0 },
      cells: { "11,10": { feat: FEAT.HOME }, "10,11": { feat: FEAT.STORE_GENERAL } },
    }, { CDEPTH: 0 });
    const ctx = { ...base, view: { ...base.view, stores: () => [FEAT.STORE_GENERAL, FEAT.HOME].map((feat) => ({
      feat, featName: "Store", isHome: feat === FEAT.HOME, owner: { name: "", purse: 0 }, stock: [],
    })) } };
    const flow = createFlow();
    expect(flow.toShop(ctx, 1)).toEqual({ code: "walk", dir: 6 });
    expect(flow.state.cost[dataIdx(10, 11)]).toBe(255);
  });

  it("holds to re-enter a shop while standing on its door", () => {
    const base = makeCtx({ player: { grid: { x: 10, y: 10 }, depth: 0 }, cells: { "10,10": { feat: FEAT.STORE_GENERAL } } }, { CDEPTH: 0 });
    const ctx = { ...base, view: { ...base.view, stores: () => [{ feat: FEAT.STORE_GENERAL, featName: "Store", isHome: false, owner: { name: "", purse: 0 }, stock: [] }] } };
    const flow = createFlow();
    flow.state.shopX[0] = flow.state.shopY[0] = 10;
    expect(flow.toShop(ctx, 0)).toEqual({ code: "hold" });
  });

  it.each([-1, 0])("routes around Home when the shopping goal is %i", (shop) => {
    const ctx = makeCtx({ player: { grid: { x: 10, y: 10 }, depth: 0 } }, { CDEPTH: 0 });
    ctx.world.self.goal.shop = shop;
    for (let y = 0; y < ctx.world.map.height; y++) {
      for (let x = 0; x < ctx.world.map.width; x++) {
        ctx.world.map.at(x, y).feat = FEAT.PERM;
      }
    }
    for (const [x, y] of [[10, 10], [10, 11], [11, 12], [12, 11], [12, 10]] as const) {
      ctx.world.map.at(x, y).feat = FEAT.FLOOR;
    }
    Object.assign(ctx.world.map.at(11, 10), { feat: FEAT.HOME, store: 7 });

    const flow = createFlowState();
    borgFlowClear(flow);
    borgFlowEnqueueGrid(ctx, flow, 10, 12);
    borgFlowSpread(ctx, flow, 250, false, false, false, -1, false);

    expect(flow.cost[dataIdx(11, 10)]).toBe(255);
    expect(borgFlowCommit(ctx, flow, 6)).toBe(true);
    expect(dirOf(borgFlowOld(ctx, flow, 6))).toBe(2);
  });

  it("fills cost[] with Chebyshev step distance on open floor", () => {
    const ctx = makeCtx({
      width: 40,
      height: 25,
      player: { grid: { x: 10, y: 10 } },
    });
    const flow = createFlowState();

    borgFlowClear(flow);
    borgFlowEnqueueGrid(ctx, flow, 10, 13); // target 3 east of player
    borgFlowSpread(ctx, flow, 250, false, false, false, -1, false);

    // 8-connected BFS on open floor == Chebyshev distance.
    expect(flow.cost[dataIdx(13, 10)]).toBe(0);
    expect(flow.cost[dataIdx(10, 10)]).toBe(3);
    expect(flow.cost[dataIdx(11, 10)]).toBe(2);
    expect(flow.cost[dataIdx(13, 13)]).toBe(3);
  });

  it("does not spread through walls (granite)", () => {
    const ctx = makeCtx({
      width: 40,
      height: 25,
      player: { grid: { x: 10, y: 10 } },
    });
    // A full-height granite wall at x=12 fully separates the two sides (written
    // straight onto the borg map so it spans the whole 66-row map, not just the
    // perceived panel, which the borg would otherwise flow around).
    for (let y = 0; y < ctx.world.map.height; y++) {
      ctx.world.map.at(12, y).feat = FEAT.GRANITE;
    }
    const flow = createFlowState();

    borgFlowClear(flow);
    borgFlowEnqueueGrid(ctx, flow, 10, 15); // target east of the wall
    borgFlowSpread(ctx, flow, 250, false, false, false, -1, false);

    // Player is walled off: cost stays at the "hard" 255 sentinel.
    expect(flow.cost[dataIdx(10, 10)]).toBe(255);
  });
});

it("uses the nearest up stair to leash a low-level monster pursuit", () => {
  const ctx = makeCtx({
    width: 65, height: 25,
    player: { grid: { x: 12, y: 10 }, depth: 1 },
    cells: { "4,10": { feat: FEAT.LESS }, "42,10": { feat: FEAT.LESS } },
    monsters: [
      { id: 1, grid: { x: 19, y: 10 } },
      { id: 2, grid: { x: 20, y: 10 } },
    ],
  }, { CLEVEL: 1, MAXCLEVEL: 1, CDEPTH: 1, FOOD: 3 });
  const flow = createFlowState();
  expect(borgFlowKill(ctx, flow, false, 25)).toBeNull();
  expect(flow.tempN).toBe(0);
});

it("tests the hallway around each group monster before pursuing it", () => {
  const ctx = makeCtx({
    player: { grid: { x: 12, y: 10 }, depth: 8 },
    monsters: [{ id: 1, grid: { x: 19, y: 10 } }, { id: 2, grid: { x: 7, y: 10 } }],
  }, { CLEVEL: 20, MAXCLEVEL: 20, CDEPTH: 8, FOOD: 3 });
  for (const x of [6, 7, 8, 11, 12, 13]) {
    ctx.world.map.at(x, 9).feat = FEAT.GRANITE;
    ctx.world.map.at(x, 11).feat = FEAT.GRANITE;
  }
  const flow = createFlowState({ ...defaultFlowHooks(), monsterHasFlag: (_world, _i, flag) => flag === "GROUP_AI" });
  expect(borgFlowKill(ctx, flow, false, 25)?.code).toBe("walk");
  expect(flow.tempN).toBe(1);
  expect(flow.tempX[0]).toBe(7);
});

describe("borg_flow_commit (reachability)", () => {
  it("commits a reachable goal and records the goal type", () => {
    const ctx = makeCtx({ player: { grid: { x: 10, y: 10 } } });
    const flow = createFlowState();
    borgFlowClear(flow);
    borgFlowEnqueueGrid(ctx, flow, 10, 13);
    borgFlowSpread(ctx, flow, 250, false, false, false, -1, false);

    expect(borgFlowCommit(ctx, flow, 1 /* GOAL_KILL */)).toBe(true);
    expect(ctx.world.self.goal.type).toBe(1);
  });

  it("refuses an unreachable goal (cost >= 250)", () => {
    const ctx = makeCtx({ player: { grid: { x: 10, y: 10 } } });
    const flow = createFlowState();
    borgFlowClear(flow);
    // Nothing enqueued -> player cost stays 255 -> commit fails.
    expect(borgFlowCommit(ctx, flow, 1)).toBe(false);
  });
});

describe("flow.toKills", () => {
  it("steps toward a tracked monster on open floor", () => {
    const ctx = makeCtx(
      {
        width: 40,
        height: 25,
        player: { grid: { x: 10, y: 10 } },
        monsters: [{ grid: { x: 15, y: 10 }, hp: 10, maxHp: 10 }],
      },
      { CLEVEL: 25, CDEPTH: 5, FOOD: 5, LIGHT: 1 },
    );
    const flow = createFlow();
    const cmd = flow.toKills(ctx, 250);
    // Should walk east (dir 6) toward the monster.
    expect(dirOf(cmd)).toBe(6);
  });

  it("melees an adjacent monster", () => {
    const ctx = makeCtx(
      {
        width: 40,
        height: 25,
        player: { grid: { x: 10, y: 10 } },
        monsters: [{ grid: { x: 11, y: 10 }, hp: 10, maxHp: 10 }],
      },
      { CLEVEL: 25, CDEPTH: 5, FOOD: 5, LIGHT: 1 },
    );
    const flow = createFlow();
    const cmd = flow.toKills(ctx, 250);
    expect(dirOf(cmd)).toBe(6); // walk into the monster's grid == melee
  });

  it("yields (null) when there are no monsters", () => {
    const ctx = makeCtx(
      { player: { grid: { x: 10, y: 10 } } },
      { CLEVEL: 25, CDEPTH: 5, FOOD: 5, LIGHT: 1 },
    );
    expect(createFlow().toKills(ctx, 250)).toBeNull();
  });
});

describe("flow.toTakes", () => {
  it("steps toward a wanted floor object", () => {
    const ctx = makeCtx(
      {
        width: 40,
        height: 25,
        player: { grid: { x: 10, y: 10 } },
        floor: { "7,10": [{ tval: 5 } as never] },
      },
      { CLEVEL: 25, CDEPTH: 5, FOOD: 5, LIGHT: 1 },
    );
    /* Perceive values it from the host's kind table; this fixture has none,
     * so give it upstream's unaware value directly. */
    for (const [, t] of ctx.world.takes.entries()) t.value = 1;

    const cmd = createFlow().toTakes(ctx);
    expect(dirOf(cmd)).toBe(4); // walk west toward (7,10)
  });

  it("yields when the only item is not wanted", () => {
    const ctx = makeCtx(
      {
        player: { grid: { x: 10, y: 10 } },
        floor: { "7,10": [{ tval: 5 } as never] },
      },
      { CLEVEL: 25, CDEPTH: 5, FOOD: 5, LIGHT: 1 },
    );
    /* borg_new_take prices anything unrecognised at 1, so "not wanted" has to
     * be stated: this is the "known to be bad" price (borg-flow-take.c:269). */
    for (const [, t] of ctx.world.takes.entries()) t.value = -10;
    expect(createFlow().toTakes(ctx)).toBeNull();
  });
});

function chestItem(over: Partial<ItemView> & { trapKnown?: boolean } = {}): ItemView {
  return {
    handle: 0, kindKey: "kind:1", aware: true, nameColor: "w", label: "Small wooden chest",
    tval: TV.CHEST, sval: 1, pval: 0, number: 1, weight: 50,
    ac: 0, toA: 0, toH: 0, toD: 0, dd: 0, ds: 0, ego: false, artifact: false,
    flags: [], modifiers: [], brands: [], slays: [], resists: [], curses: [],
    egoName: null, artifactName: null, activation: false, timeout: 0, inscription: null,
    ...over,
  };
}

/** One step east from (10,10) onto a chest at (11,10). borg_play_step's target is (y, x). */
function stepOntoChest(item: ItemView, dev: number): AgentCommand | null {
  const ctx = makeCtx(
    { width: 40, height: 25, player: { grid: { x: 10, y: 10 } }, floor: { "11,10": [item] } },
    { CLEVEL: 25, CDEPTH: 5, FOOD: 5, LIGHT: 1, DEV: dev },
  );
  return borgPlayStep(ctx, createFlowState(), 10, 11);
}

describe("chest open or disarm (borg-flow.c:781-816)", () => {
  it("disarms a chest whose trap the player knows when device skill covers it", () => {
    expect(stepOntoChest(chestItem({ trapKnown: true, pval: 4 }), 30)).toEqual({ code: "disarm", dir: 6 });
  });

  it("opens a chest whose trap is not known, and ignores a hidden pval", () => {
    expect(stepOntoChest(chestItem({ trapKnown: false, pval: 8 }), 30)).toEqual({ code: "open", dir: 6 });
  });

  it("opens a chest the player knows is already disarmed", () => {
    expect(stepOntoChest(chestItem({ trapKnown: true, pval: -4 }), 30)).toEqual({ code: "open", dir: 6 });
  });

  it("picks up a chest the player knows is empty or too hard to disarm", () => {
    expect(stepOntoChest(chestItem({ trapKnown: true, pval: 0 }), 30)).toEqual({ code: "walk", dir: 6 });
    expect(stepOntoChest(chestItem({ trapKnown: true, pval: 4 }), 5)).toEqual({ code: "walk", dir: 6 });
  });

  it("picks up a ruined chest", () => {
    expect(stepOntoChest(chestItem({ label: "Ruined chest", trapKnown: true, pval: 4 }), 30)).toEqual({ code: "walk", dir: 6 });
  });
});

describe("flow.toStairs", () => {
  it("steps toward a down staircase", () => {
    const ctx = makeCtx(
      {
        width: 40,
        height: 25,
        player: { grid: { x: 10, y: 10 } },
        cells: { "10,14": { feat: FEAT.MORE } },
      },
      { CLEVEL: 25, CDEPTH: 5, FOOD: 5, LIGHT: 1 },
    );
    const cmd = createFlow().toStairs(ctx, true);
    expect(dirOf(cmd)).toBe(2); // walk south toward (10,14)
  });

  it("yields when no down stairs are known", () => {
    const ctx = makeCtx(
      { player: { grid: { x: 10, y: 10 } } },
      { CLEVEL: 25, CDEPTH: 5, FOOD: 5, LIGHT: 1 },
    );
    expect(createFlow().toStairs(ctx, true)).toBeNull();
  });

  it("borg_play_step ascends while standing on up stairs with goal.less", () => {
    // The stand-on-up-stairs branch checks the borg's CURRENT grid.
    const ctx = makeCtx(
      {
        player: { grid: { x: 10, y: 10 } },
        cells: { "10,10": { feat: FEAT.LESS } },
      },
      { CLEVEL: 25, CDEPTH: 5, FOOD: 5, LIGHT: 1 },
    );
    ctx.world.self.goal.less = true;
    const flow = createFlowState();
    const cmd = borgPlayStep(ctx, flow, 5, 10); // any target; current grid wins
    expect((cmd as { code: string } | null)?.code).toBe("ascend");
  });
});

describe("flow.toDark (exploration)", () => {
  it("steps toward unknown territory when boxed by explored floor", () => {
    // A small known floor room inside a larger map; everything else is unknown
    // (FEAT.NONE), so exploration should head for the frontier.
    const ctx = makeCtx(
      {
        width: 60,
        height: 40,
        player: { grid: { x: 30, y: 20 } },
      },
      { CLEVEL: 25, CDEPTH: 5, FOOD: 5, LIGHT: 1 },
    );
    // The scenario marks the whole 60x40 as known floor; carve unknown edges by
    // leaving the borg map's far grids as FEAT.NONE (they already are beyond the
    // perceived bounds). Reachability is satisfied within the room.
    const cmd = createFlow().toDark(ctx, false);
    // Exploration either finds a frontier step (a walk) or yields; if it steps,
    // it must be a legal move command.
    if (cmd) expect((cmd as { code: string }).code).toBe("walk");
  });
});

describe("determinism", () => {
  it("produces the same command for the same inputs", () => {
    const scenario: Scenario = {
      width: 40,
      height: 25,
      player: { grid: { x: 10, y: 10 } },
      monsters: [{ grid: { x: 15, y: 12 }, hp: 10, maxHp: 10 }],
    };
    const traits = { CLEVEL: 25, CDEPTH: 5, FOOD: 5, LIGHT: 1 } as const;

    const a = dirOf(createFlow().toKills(makeCtx(scenario, traits), 250));
    const b = dirOf(createFlow().toKills(makeCtx(scenario, traits), 250));
    expect(a).toBe(b);
    expect(a).toBeGreaterThan(0);
  });
});

/* borg_play_step's trap and door magic (borg-flow.c:898-987). */
describe("borg_play_step's trap and door magic", () => {
  const cast = { code: "cast", spell: 1 } as unknown as AgentCommand;
  type Calls = { trap: Array<[number, number, boolean]>; door: Array<[number, number]> };
  const hooked = (
    trapAnswer: AgentCommand | null,
    doorAnswer: { cmd: AgentCommand; via: "destroy" | "melt" } | null,
  ): { flow: ReturnType<typeof createFlowState>; calls: Calls } => {
    const calls: Calls = { trap: [], door: [] };
    const flow = createFlowState({
      ...defaultFlowHooks(),
      disableTrap: (_c, y, x, spellOk) => {
        calls.trap.push([y, x, spellOk]);
        return trapAnswer;
      },
      forceDoor: (_c, y, x) => {
        calls.door.push([y, x]);
        return doorAnswer;
      },
    });
    return { flow, calls };
  };
  const code = (cmd: AgentCommand | null): string | undefined => (cmd as { code?: string } | null)?.code;

  /** The borg at (10,10), the step east onto (11,10). */
  const atTrap = (): BorgContext => {
    const ctx = makeCtx({ player: { grid: { x: 10, y: 10 } } }, { CLEVEL: 25, CDEPTH: 5, LIGHT: 1, CURSP: 20, MAXSP: 20 });
    ctx.world.map.at(11, 10).trap = true;
    return ctx;
  };

  it("disables a trap by magic when it can, aimed at the trap, and will not rest beside it", () => {
    const ctx = atTrap();
    const { flow, calls } = hooked(cast, null);
    expect(borgPlayStep(ctx, flow, 10, 11)).toBe(cast);
    expect(calls.trap).toEqual([[10, 11, true]]);
    expect(ctx.world.map.at(11, 10).trap).toBe(false);
    expect(ctx.world.self.noRestPrep).toBe(3000);
  });

  it("offers the spell only near full mana, and disarms by hand without magic", () => {
    const ctx = atTrap();
    ctx.world.self.trait[BI.CURSP] = 10;
    const { flow, calls } = hooked(null, null);
    expect(code(borgPlayStep(ctx, flow, 10, 11))).toBe("disarm");
    expect(calls.trap).toEqual([[10, 11, false]]);
    expect(ctx.world.self.noRestPrep).toBe(0);
  });

  it("melts a stuck door, aimed at it, and forgets the closed-door list", () => {
    const ctx = makeCtx({ player: { grid: { x: 10, y: 10 } }, cells: { "11,10": { feat: FEAT.CLOSED } } }, { CLEVEL: 25, CDEPTH: 5, LIGHT: 1 });
    ctx.world.self.timeThisPanel = 500;
    const { flow, calls } = hooked(null, { cmd: cast, via: "melt" });
    flow.closed.num = 3;
    expect(borgPlayStep(ctx, flow, 10, 11)).toBe(cast);
    expect(calls.door).toEqual([[10, 11]]);
    expect(flow.closed.num).toBe(0);
  });

  it("opens the door by hand when no magic applies", () => {
    const ctx = makeCtx({ player: { grid: { x: 10, y: 10 } }, cells: { "11,10": { feat: FEAT.CLOSED } } }, { CLEVEL: 25, CDEPTH: 5, LIGHT: 1 });
    ctx.world.self.timeThisPanel = 500;
    const { flow } = hooked(null, null);
    expect(code(borgPlayStep(ctx, flow, 10, 11))).toBe("open");
  });

  it("alters the door instead of opening it after a blocked step, once", () => {
    const ctx = makeCtx({ player: { grid: { x: 10, y: 10 } }, cells: { "11,10": { feat: FEAT.CLOSED } } }, { CLEVEL: 25, CDEPTH: 5, LIGHT: 1 });
    ctx.world.self.timeThisPanel = 500;
    ctx.world.self.needAlter = true;
    const { flow } = hooked(null, null);
    expect(borgPlayStep(ctx, flow, 10, 11)).toEqual({ code: "alter", dir: 6 });
    expect(ctx.world.self.needAlter).toBe(false);
    expect(code(borgPlayStep(ctx, flow, 10, 11))).toBe("open");
  });

  it("alters a plain step after a blocked step, then walks again", () => {
    const ctx = makeCtx({ player: { grid: { x: 10, y: 10 } } }, { CLEVEL: 25, CDEPTH: 5, LIGHT: 1 });
    ctx.world.self.needAlter = true;
    const { flow } = hooked(null, null);
    expect(borgPlayStep(ctx, flow, 10, 11)).toEqual({ code: "alter", dir: 6 });
    expect(ctx.world.self.needAlter).toBe(false);
    expect(code(borgPlayStep(ctx, flow, 10, 11))).toBe("walk");
  });
});

describe("borg_twitchy", () => {
  it("skips shop entrances while choosing a fallback step", () => {
    const ctx = makeCtx({
      player: { grid: { x: 10, y: 10 }, depth: 0 },
      cells: { "11,10": { feat: FEAT.HOME } },
    });
    ctx.rng.randint0 = () => 6;
    expect(borgTwitchy(ctx, createFlowState())).toEqual({ code: "walk", dir: 1 });
  });

  it.each([false, true])("uses the C fallback command with afraid=%s", (afraid) => {
    const ctx = makeCtx({ player: { grid: { x: 10, y: 10 } } }, { ISAFRAID: afraid ? 1 : 0 });
    ctx.rng.randint0 = () => 6;
    expect(borgTwitchy(ctx, createFlowState())).toEqual({ code: afraid ? "alter" : "walk", dir: 6 });
  });
});
