/**
 * Perception-deepening tests (P8.6): staleness / expiry, floor-object
 * persistence and under-borg deletion, message-stream pruning of dead monsters,
 * and the per-level fact derivation (borg_near_monster_type). These guard the
 * behavior borg_update contributes to the world model that the think ladder
 * reads.
 */

import { describe, expect, it } from "vitest";
import { FEAT } from "@rpgm-tools/neo-angband-core";
import { BorgWorld, GOAL_KILL, GOAL_TAKE } from "./world/model.js";
import { createBorg } from "./controller.js";
import { perceive, makePerceiveMemo, BORG_EXPIRE_TURNS } from "./perceive.js";
import { borgReactMessages } from "./perceive-messages.js";
import { borgNearMonsterType } from "./perceive-facts.js";
import { borgNotice, BI } from "./trait/index.js";
import { getFightState } from "./fight/index.js";
import {
  borgFollowMissingKills,
  borgFlowClear,
  borgFlowCommit,
  borgFlowEnqueueGrid,
  borgFlowSpread,
  borgPlayStep,
  createFlowState,
} from "./flow/index.js";
import { makeScenarioView, makeFakeActions } from "./harness.js";
import { makeBorgRng } from "./rng.js";
import { borgTrackStairs } from "./flow/flow-stairs.js";
import { getThinkSession } from "./think-session.js";
import { borgView } from "./core-api.js";
import type { BorgContext } from "./context.js";
import { getFearCaches } from "./danger/state.js";

/** Build a primed context (perceive + notice run) for a scenario. */
function makeCtx(scenario: Parameters<typeof makeScenarioView>[0]): {
  ctx: BorgContext;
  world: BorgWorld;
} {
  const world = new BorgWorld();
  const view = makeScenarioView(scenario);
  const ctx: BorgContext = {
    world,
    view,
    act: makeFakeActions(),
    rng: makeBorgRng(),
  };
  borgNotice(ctx);
  perceive(world, view, makePerceiveMemo());
  return { ctx, world };
}

describe("previous HP wiring", () => {
  it("opens mapping and wizard-light cooldowns after a known wall changes", () => {
    const world = new BorgWorld();
    const memo = makePerceiveMemo();
    const view = (feat: number) => makeScenarioView({ cells: { "9,9": { feat } } });
    perceive(world, view(FEAT.GRANITE), memo);
    world.self.whenWizardLight = world.self.whenDetectWalls = 100;
    perceive(world, view(FEAT.FLOOR), memo);
    expect(world.self.whenWizardLight).toBe(0);
    expect(world.self.whenDetectWalls).toBe(0);
  });

  it("spreads regional fear to adjacent rows even far across the map", () => {
    const borg = createBorg({ resolvers: { spellMessages: [{
      index: 2, levels: [{ message: "", blindMessage: "Something casts a spell.", missMessage: "" }],
    }] } });
    const act = makeFakeActions();
    const view = (hp: number, messages: string[] = []) => makeScenarioView({
      width: 120, player: { grid: { x: 88, y: 22 }, depth: 3, hp, maxHp: 100 }, messages,
    });
    borg.controller(view(100), act);
    borg.controller(view(70, ["Something casts a spell."]), act);
    const fear = getFearCaches(borg.world).region2d;
    expect(fear[3]![8]).toBe(30);
    expect(fear[5]![8]).toBe(0);
  });

  it("clears adjacent regional fear when an unseen attacker appears", () => {
    const world = new BorgWorld();
    const memo = makePerceiveMemo();
    const base = { width: 120, player: { grid: { x: 88, y: 22 }, depth: 3 } };
    perceive(world, makeScenarioView(base), memo);
    world.clock = 101;
    world.self.temp.needSeeInvis = 55;
    const fear = getFearCaches(world).region2d;
    fear[3]![8] = fear[5]![8] = 30;
    perceive(world, makeScenarioView({ ...base, monsters: [{ id: 7, grid: { x: 90, y: 22 } }] }), memo);
    expect(fear[3]![8]).toBe(0);
    expect(fear[5]![8]).toBe(30);
  });

  it("saves HP after unseen spell messages and refreshes it for each update", () => {
    const { world, controller } = createBorg({ resolvers: { spellMessages: [{
      index: 2, levels: [{ message: "", blindMessage: "Something casts a spell.", missMessage: "" }],
    }] } });
    const act = makeFakeActions();
    const view = (hp: number, messages: string[] = []) => makeScenarioView({
      player: { grid: { x: 22, y: 22 }, depth: 3, hp, maxHp: 100 }, messages,
    });
    controller(view(100), act);
    expect(world.self.oldchp).toBe(100);
    controller(view(70, ["Something casts a spell."]), act);
    expect(getFearCaches(world).region2d[2]![2]).toBe(60);
    expect(world.self.oldchp).toBe(70);
    controller(view(90), act);
    expect(world.self.oldchp).toBe(90);
    controller(view(80, ["Something casts a spell."]), act);
    expect(getFearCaches(world).region2d[2]![2]).toBe(80);
    expect(world.self.oldchp).toBe(80);
  });
});

describe("tracking deletion cleanup", () => {
  function tracked() {
    const world = new BorgWorld();
    const memo = makePerceiveMemo();
    const view = makeScenarioView({
      player: { grid: { x: 5, y: 5 }, depth: 3 },
      monsters: [{ id: 9, grid: { x: 8, y: 5 }, raceFlags: ["MULTIPLY"] }],
      floor: { "9,5": [{ tval: 5 } as never] },
    });
    const ctx: BorgContext = { world, view, act: makeFakeActions(), rng: makeBorgRng() };
    borgNotice(ctx);
    perceive(world, view, memo);
    const flow = createFlowState();
    borgFollowMissingKills(ctx, flow);
    function pursue(type: number, x: number) {
      borgFlowClear(flow);
      borgFlowEnqueueGrid(ctx, flow, 5, x);
      borgFlowSpread(ctx, flow, 20, true, false, false, -1, false);
      expect(borgFlowCommit(ctx, flow, type)).toBe(true);
    }
    expect(world.map.at(8, 5).kill).toBeGreaterThan(0);
    expect(world.map.at(9, 5).take).toBeGreaterThan(0);
    return { ctx, world, memo, flow, pursue };
  }

  it.each(["expiry", "death", "blink", "missing"])(
    "clears a monster grid and its pursuit goal on %s",
    (path) => {
      const { ctx, world, memo, flow, pursue } = tracked();
      pursue(GOAL_KILL, 8);
      world.clock = path === "expiry" ? BORG_EXPIRE_TURNS : 1;
      const view = makeScenarioView({
        player: { grid: { x: 5, y: 5 }, depth: 3 },
        cells: { "8,5": { glow: true } },
        messages:
          path === "death" ? ["The monster dies."] :
          path === "blink" ? ["The monster blinks."] : [],
      });
      perceive(world, view, memo);
      if (path === "missing") borgFollowMissingKills({ ...ctx, view }, flow);
      expect([...world.kills.entries()]).toHaveLength(0);
      expect(world.map.at(8, 5).kill).toBe(0);
      expect(world.self.goal.type).toBe(0);
      expect(world.self.whenLastKillMult).toBe(world.clock);
    },
  );

  it("keeps a kill goal when another monster expires", () => {
    const { world, memo, pursue } = tracked();
    world.clock = 100;
    perceive(world, makeScenarioView({
      player: { grid: { x: 5, y: 5 }, depth: 3 },
      monsters: [{ id: 10, grid: { x: 10, y: 5 } }],
    }), memo);
    pursue(GOAL_KILL, 10);
    world.clock = BORG_EXPIRE_TURNS;
    perceive(world, makeScenarioView({
      player: { grid: { x: 5, y: 5 }, depth: 3 },
      monsters: [{ id: 10, grid: { x: 10, y: 5 } }],
    }), memo);
    expect(world.map.at(8, 5).kill).toBe(0);
    expect(world.map.at(10, 5).kill).toBeGreaterThan(0);
    expect(world.self.goal.type).toBe(GOAL_KILL);
  });

  it("keeps the grid pointer of a remembered monster that is out of view until it expires", () => {
    const { world, memo } = tracked();
    const slot = world.map.at(8, 5).kill;
    expect(slot).toBeGreaterThan(0);
    world.clock = 100;
    perceive(world, makeScenarioView({ player: { grid: { x: 5, y: 5 }, depth: 3 } }), memo);
    expect([...world.kills.entries()]).toHaveLength(1);
    expect(world.map.at(8, 5).kill).toBe(slot);
    world.clock = BORG_EXPIRE_TURNS;
    perceive(world, makeScenarioView({ player: { grid: { x: 5, y: 5 }, depth: 3 } }), memo);
    expect([...world.kills.entries()]).toHaveLength(0);
    expect(world.map.at(8, 5).kill).toBe(0);
  });

  it("moves the grid pointer with a visible monster", () => {
    const { world, memo } = tracked();
    const slot = world.map.at(8, 5).kill;
    world.clock = 50;
    perceive(world, makeScenarioView({
      player: { grid: { x: 5, y: 5 }, depth: 3 },
      monsters: [{ id: 9, grid: { x: 9, y: 5 }, raceFlags: ["MULTIPLY"] }],
    }), memo);
    expect(world.map.at(8, 5).kill).toBe(0);
    expect(world.map.at(9, 5).kill).toBe(slot);
  });

  it.each(["expiry", "pickup"])("clears an object grid and take goal on %s", (path) => {
    const { world, memo, pursue } = tracked();
    pursue(GOAL_TAKE, 9);
    world.clock = path === "expiry" ? BORG_EXPIRE_TURNS : 1;
    perceive(world, makeScenarioView({
      player: { grid: { x: path === "pickup" ? 9 : 5, y: 5 }, depth: 3 },
    }), memo);
    expect([...world.takes.entries()]).toHaveLength(0);
    expect(world.map.at(9, 5).take).toBe(0);
    expect(world.self.goal.type).toBe(0);
  });

  it("clears a take goal when a different object expires", () => {
    const { world, memo, pursue } = tracked();
    world.clock = 100;
    const view = makeScenarioView({
      player: { grid: { x: 5, y: 5 }, depth: 3 },
      floor: { "10,5": [{ tval: 5 } as never] },
    });
    perceive(world, view, memo);
    pursue(GOAL_TAKE, 10);
    world.clock = BORG_EXPIRE_TURNS;
    perceive(world, view, memo);
    expect(world.map.at(9, 5).take).toBe(0);
    expect(world.map.at(10, 5).take).toBeGreaterThan(0);
    expect(world.self.goal.type).toBe(0);
  });

  it("zeroes level records and preserves the breeder timestamp on arrival", () => {
    const { world, memo, pursue } = tracked();
    pursue(GOAL_KILL, 8);
    expect(world.self.whenLastKillMult).toBe(0);
    world.clock = 100;
    perceive(world, makeScenarioView({ player: { depth: 4 } }), memo);
    expect([...world.kills.entries()]).toHaveLength(0);
    expect([...world.takes.entries()]).toHaveLength(0);
    expect(world.map.at(8, 5).kill).toBe(0);
    expect(world.map.at(9, 5).take).toBe(0);
    expect(world.self.goal.type).toBe(0);
    expect(world.self.whenLastKillMult).toBe(0);
  });

  it("purges perceived records through the controller and permits a step", () => {
    const { world, controller } = createBorg();
    const view = makeScenarioView({
      player: { grid: { x: 5, y: 5 }, depth: 3 },
      monsters: [{ grid: { x: 6, y: 5 }, raceFlags: ["MULTIPLY"] }],
      floor: { "7,5": [{ tval: 5 } as never] },
    });
    const act = makeFakeActions();
    for (let turn = 1; turn <= 499; turn++) controller(view, act);
    expect(world.self.timeThisPanel).toBe(499);
    expect(world.map.at(6, 5).kill).toBeGreaterThan(0);
    expect(world.map.at(7, 5).take).toBeGreaterThan(0);
    for (let turn = 500; turn <= 503; turn++) {
      expect(controller(view, act)).not.toBeNull();
      expect(world.self.timeThisPanel).toBe(turn);
      expect([...world.kills.entries()]).toHaveLength(0);
      expect([...world.takes.entries()]).toHaveLength(0);
      expect(world.map.at(6, 5).kill).toBe(0);
      expect(world.map.at(7, 5).take).toBe(0);
      expect(world.self.whenLastKillMult).toBe(world.clock);
    }
    const ctx = { world, view: borgView(view), act, rng: makeBorgRng() };
    expect(borgPlayStep(ctx, createFlowState(), 5, 6)).toEqual({ code: "walk", dir: 6 });
  }, 30000);
});

describe("staleness and expiry", () => {
  it("keeps a monster after it leaves view, then expires it at 2000 turns", () => {
    const world = new BorgWorld();
    const memo = makePerceiveMemo();
    perceive(
      world,
      makeScenarioView({ monsters: [{ id: 9, grid: { x: 8, y: 5 } }] }),
      memo,
    );
    expect([...world.kills.entries()]).toHaveLength(1);

    // Leaves view but is still recent -> record survives.
    world.clock = 100;
    perceive(world, makeScenarioView({ monsters: [] }), memo);
    expect([...world.kills.entries()]).toHaveLength(1);

    // Cross the expiry horizon -> record forgotten.
    world.clock = BORG_EXPIRE_TURNS;
    perceive(world, makeScenarioView({ monsters: [] }), memo);
    expect([...world.kills.entries()]).toHaveLength(0);
  });

  it("keeps a floor object across ticks and deletes it when stepped on", () => {
    const world = new BorgWorld();
    const memo = makePerceiveMemo();
    perceive(
      world,
      makeScenarioView({
        player: { grid: { x: 5, y: 5 } },
        floor: { "6,5": [{ tval: 5 } as never] },
      }),
      memo,
    );
    expect([...world.takes.entries()]).toHaveLength(1);

    // The object leaves the current view (not reported) but persists.
    world.clock = 10;
    perceive(world, makeScenarioView({ player: { grid: { x: 5, y: 5 } } }), memo);
    expect([...world.takes.entries()]).toHaveLength(1);

    // Step onto its grid -> the object under the borg is deleted.
    world.clock = 11;
    perceive(
      world,
      makeScenarioView({
        player: { grid: { x: 6, y: 5 } },
        floor: { "6,5": [{ tval: 5 } as never] },
      }),
      memo,
    );
    expect([...world.takes.entries()]).toHaveLength(0);
  });
});

describe("message-stream reaction", () => {
  it("prunes a tracked monster on a death message once it is out of view", () => {
    const world = new BorgWorld();
    const memo = makePerceiveMemo();
    perceive(
      world,
      makeScenarioView({
        player: { grid: { x: 5, y: 5 } },
        monsters: [{ id: 9, grid: { x: 6, y: 5 } }],
      }),
      memo,
    );
    expect([...world.kills.entries()]).toHaveLength(1);

    // Next tick the monster is gone from view and a death message arrives.
    world.clock = 1;
    perceive(
      world,
      makeScenarioView({
        player: { grid: { x: 5, y: 5 } },
        monsters: [],
        messages: ["The white harpy dies."],
      }),
      memo,
    );
    expect([...world.kills.entries()]).toHaveLength(0);
  });

  it("does not prune a still-visible monster on a death message", () => {
    const world = new BorgWorld();
    world.self.c = { x: 5, y: 5 };
    // One visible monster (id 9), one stale record (id 7, not in view).
    world.kills.wipe();
    const a = world.kills.alloc();
    world.kills.at(a).mIdx = 9;
    world.kills.at(a).rIdx = 1;
    world.kills.at(a).pos = { x: 6, y: 5 };
    const b = world.kills.alloc();
    world.kills.at(b).mIdx = 7;
    world.kills.at(b).rIdx = 1;
    world.kills.at(b).pos = { x: 4, y: 5 };

    const visible = new Set<number>([9]);
    const deleted = borgReactMessages(world, ["The kobold dies."], visible);
    expect(deleted).toBe(1);
    // The visible monster (9) survives; the stale one (7) is pruned.
    const ids = [...world.kills.entries()].map(([, k]) => k.mIdx);
    expect(ids).toContain(9);
    expect(ids).not.toContain(7);
  });
});

describe("blocked-step and mis-alter messages (borg-messages.c:841-915)", () => {
  const noOne = new Set<number>();

  it("asks for an alter after a wall or a closed door, and drops the goal", () => {
    for (const msg of ["There is a wall in the way!", "There is a closed door blocking your way."]) {
      const world = new BorgWorld();
      world.self.goal.type = GOAL_KILL;
      borgReactMessages(world, [msg], noOne);
      expect(world.self.needAlter).toBe(true);
      expect(world.self.goal.type).toBe(0);
    }
  });

  it("ignores the blocking messages when confused, and the door one when hallucinating", () => {
    const confused = new BorgWorld();
    confused.self.trait[BI.ISCONFUSED] = 1;
    borgReactMessages(confused, ["There is a wall in the way!", "There is a closed door blocking your way."], noOne);
    expect(confused.self.needAlter).toBe(false);

    const imagined = new BorgWorld();
    imagined.self.trait[BI.ISIMAGE] = 1;
    borgReactMessages(imagined, ["There is a closed door blocking your way."], noOne);
    expect(imagined.self.needAlter).toBe(false);
    borgReactMessages(imagined, ["There is a wall in the way!"], noOne);
    expect(imagined.self.needAlter).toBe(true);
  });

  it("deletes monster records within three grids on a spin, and keeps far ones", () => {
    const world = new BorgWorld();
    world.self.c = { x: 10, y: 10 };
    const near = world.kills.alloc();
    world.kills.at(near).rIdx = 1;
    world.kills.at(near).pos = { x: 13, y: 10 };
    const far = world.kills.alloc();
    world.kills.at(far).rIdx = 1;
    world.kills.at(far).pos = { x: 14, y: 10 };
    const deleted = borgReactMessages(world, ["You spin around."], noOne);
    expect(deleted).toBe(1);
    expect(world.self.noAlter).toBe(true);
    expect([...world.kills.entries()].map(([, k]) => k.pos.x)).toEqual([14]);

    const dazed = new BorgWorld();
    dazed.self.trait[BI.ISCONFUSED] = 1;
    borgReactMessages(dazed, ["You spin around."], noOne);
    expect(dazed.self.noAlter).toBe(false);
  });

  it("breaks the goal grid when there is nothing to alter", () => {
    const world = new BorgWorld();
    world.self.goal.g = { x: 7, y: 8 };
    world.map.at(7, 8).feat = FEAT.FLOOR;
    borgReactMessages(world, ["You see nothing there to disarm."], noOne);
    expect(world.map.at(7, 8).feat).toBe(FEAT.BROKEN);
    expect(world.self.noAlter).toBe(true);
  });

  it("restores the flags when a decision is rewound", () => {
    const { world, controller, rewind } = createBorg();
    const view = makeScenarioView({
      player: { grid: { x: 5, y: 5 }, depth: 3 },
      messages: ["There is a wall in the way!"],
    });
    const cmd = controller(view, makeFakeActions());
    /* The flag is set by perception and the same decision's step may use it up;
     * either way a rewound decision must leave it as it found it. */
    expect(cmd).not.toBeNull();
    rewind();
    expect(world.self.needAlter).toBe(false);

    world.self.noAlter = true;
    controller(makeScenarioView({ player: { grid: { x: 5, y: 5 }, depth: 3 } }), makeFakeActions());
    world.self.noAlter = false;
    rewind();
    expect(world.self.noAlter).toBe(true);
  });
});

describe("buff on/off messages (borg-messages.c:772-1025)", () => {
  it("keeps sprint active when haste ends", () => {
    const world = new BorgWorld();
    const noOne = new Set<number>();
    borgReactMessages(world, ["You start sprinting.", "You feel yourself slow down."], noOne);
    expect(world.self.temp.fast).toBe(false);
    expect(world.self.temp.sprint).toBe(true);
    borgReactMessages(world, ["You suddenly stop sprinting."], noOne);
    expect(world.self.temp.sprint).toBe(false);
  });

  it("believes a buff active from its on-message, and gone from its own off-message", () => {
    const world = new BorgWorld();
    const noOne = new Set<number>();

    borgReactMessages(world, ["You feel righteous!"], noOne);
    expect(world.self.temp.bless).toBe(true);

    // A DIFFERENT buff's off-message must not clear it (no cross-talk).
    borgReactMessages(world, ["You no longer feel heroic."], noOne);
    expect(world.self.temp.bless).toBe(true);

    borgReactMessages(world, ["The prayer has expired."], noOne);
    expect(world.self.temp.bless).toBe(false);
  });

  it("tracks haste, protection from evil, and an elemental resist independently", () => {
    const world = new BorgWorld();
    const noOne = new Set<number>();

    borgReactMessages(
      world,
      [
        "You feel yourself moving faster!",
        "You feel safe from evil!",
        "You feel resistant to fire!",
      ],
      noOne,
    );
    expect(world.self.temp.fast).toBe(true);
    expect(world.self.temp.protFromEvil).toBe(true);
    expect(world.self.temp.resFire).toBe(true);
    // Nothing else lit up from the same batch.
    expect(world.self.temp.resCold).toBe(false);
    expect(world.self.temp.hero).toBe(false);

    borgReactMessages(world, ["You feel yourself slow down."], noOne);
    expect(world.self.temp.fast).toBe(false);
    // The other two, not mentioned in the slow-down message, are unaffected.
    expect(world.self.temp.protFromEvil).toBe(true);
    expect(world.self.temp.resFire).toBe(true);

    borgReactMessages(world, ["You are no longer resistant to fire."], noOne);
    expect(world.self.temp.resFire).toBe(false);
  });

  it("recognises both shield-granting messages and both of its own endings", () => {
    const world = new BorgWorld();
    const noOne = new Set<number>();

    borgReactMessages(world, ["Your skin turns to stone."], noOne);
    expect(world.self.temp.shield).toBe(true);

    borgReactMessages(world, ["A fleshy shade returns to your skin."], noOne);
    expect(world.self.temp.shield).toBe(false);

    borgReactMessages(
      world,
      ["A mystic shield forms around your body!"],
      noOne,
    );
    expect(world.self.temp.shield).toBe(true);

    borgReactMessages(world, ["Your mystic shield crumbles away."], noOne);
    expect(world.self.temp.shield).toBe(false);
  });
});

describe("borg_near_monster_type facts", () => {
  it("flags a visible unique on the level and marks fighting-unique", () => {
    const { ctx, world } = makeCtx({
      player: { grid: { x: 5, y: 5 }, level: 10 },
      monsters: [
        {
          id: 3,
          raceIndex: 77,
          grid: { x: 8, y: 5 },
          race: "Bullroarer the Hobbit",
          raceFlags: ["UNIQUE", "EVIL"],
        },
      ],
    });
    borgNearMonsterType(ctx, 20);
    expect(world.facts.uniqueOnLevel).toBe(77);
    expect(getFightState(world).fightingUnique).toBeGreaterThan(0);
    expect(getFightState(world).fightingEvilUnique).toBe(true);
  });

  it("flags a scary guy by name for a very low-level borg", () => {
    const { ctx, world } = makeCtx({
      player: { grid: { x: 5, y: 5 }, level: 1, depth: 1 },
      monsters: [{ id: 4, grid: { x: 7, y: 5 }, race: "Grip, Farmer Maggot's Dog" }],
    });
    expect(world.self.trait[BI.CLEVEL]).toBeLessThanOrEqual(5);
    borgNearMonsterType(ctx, 20);
    expect(world.facts.scaryGuyOnLevel).toBe(true);
  });

  describe.each([
    { cls: "Warrior", level: 1 },
    { cls: "Mage", level: 6 },
    { cls: "Priest", level: 6 },
  ])("town fear for a level $level $cls", ({ cls, level }) => {
    it.each([
      "squint-eyed rogue",
      "filthy street urchin",
      "battle-scarred veteran",
      "mean-looking mercenary",
    ])("recognizes the lowercase race name %s", (race) => {
      const { ctx, world } = makeCtx({
        player: { grid: { x: 5, y: 5 }, cls, level, depth: 0 },
        monsters: [{ id: 4, grid: { x: 7, y: 5 }, race }],
      });
      borgNearMonsterType(ctx, 20);
      expect(world.facts.scaryGuyOnLevel).toBe(true);
    });

    it.each([
      "a Squint-eyed rogue",
      "a Filthy street urchin",
      "a Battle-scarred veteran",
      "a Mean-looking mercenary",
    ])("ignores the prefixed display label %s", (race) => {
      const { ctx, world } = makeCtx({
        player: { grid: { x: 5, y: 5 }, cls, level, depth: 0 },
        monsters: [{ id: 4, grid: { x: 7, y: 5 }, race }],
      });
      borgNearMonsterType(ctx, 20);
      expect(world.facts.scaryGuyOnLevel).toBe(false);
    });
  });

  it.each([["kobold", true], ["kobold archer", false], ["jackal", false], ["Grip, Farmer Maggot's Dog", true], ["Grip impersonator", false]] as const)(
    "uses exact early-threat identity for %s", (race, scary) => {
      const { ctx, world } = makeCtx({
        player: { grid: { x: 5, y: 5 }, level: 5, depth: 1 },
        monsters: [{ id: 4, grid: { x: 7, y: 5 }, race }],
      });
      borgNearMonsterType(ctx, 20);
      expect(world.facts.scaryGuyOnLevel).toBe(scary);
    });

  it.each([["Chaos lurker", false, false], ["air beast", false, false], ["air beast", true, true]] as const)(
    "judges chaos from the known breath of %s (known=%s)", (race, known, scary) => {
      const { ctx, world } = makeCtx({
        player: { grid: { x: 5, y: 5 }, level: 50, depth: 50 },
        monsters: [{ id: 4, grid: { x: 7, y: 5 }, race, spellFlags: ["BR_CHAO"],
          knownSpellFlags: known ? ["BR_CHAO"] : [] }],
      });
      borgNearMonsterType(ctx, 20);
      expect(world.facts.scaryGuyOnLevel).toBe(scary);
    });

  it("does not record lookalikes as Morgoth", () => {
    const { ctx, world } = makeCtx({
      player: { grid: { x: 5, y: 5 }, level: 50, depth: 95 },
      monsters: [{ id: 4, grid: { x: 7, y: 5 }, race: "Morgoth pretender", raceFlags: ["UNIQUE"] }],
    });
    borgNearMonsterType(ctx, 20);
    expect(world.kills.at(1).isMorgoth).toBe(false);
    expect(world.facts.morgothOnLevel).toBe(false);
  });

  it("counts the whole breeder population before judging the first breeder", () => {
    const { ctx, world } = makeCtx({
      player: { grid: { x: 5, y: 5 }, level: 2, depth: 1 },
      monsters: [
        { id: 4, grid: { x: 7, y: 5 }, race: "giant white mouse", raceFlags: ["MULTIPLY"] },
        { id: 5, grid: { x: 8, y: 5 }, race: "black worm mass", raceFlags: ["MULTIPLY"] },
      ],
    });
    borgNearMonsterType(ctx, 20);
    expect(world.facts.scaryGuyOnLevel).toBe(true);
  });

  it("marks a summoner and records its index when close", () => {
    const { ctx, world } = makeCtx({
      player: { grid: { x: 5, y: 5 }, level: 20, depth: 20 },
      monsters: [
        {
          id: 5,
          grid: { x: 7, y: 5 },
          race: "necromancer",
          spellFlags: ["S_MONSTER"],
        },
      ],
    });
    borgNearMonsterType(ctx, 20);
    expect(getFightState(world).fightingSummoner).toBe(true);
    expect(world.kills.summoner).toBeGreaterThan(0);
  });
});

describe("fog-of-war invariant", () => {
  it("records only known/in-view cells (no omniscient reads)", () => {
    const world = new BorgWorld();
    perceive(
      world,
      makeScenarioView({
        width: 10,
        height: 10,
        player: { grid: { x: 5, y: 5 } },
        cells: { "1,1": { known: false, inView: false, feat: FEAT.GRANITE } },
      }),
      makePerceiveMemo(),
    );
    // The unknown far corner was skipped -> still feat 0 (unseen).
    expect(world.map.at(1, 1).feat).toBe(0);
  });
});

describe("remembered terrain (#415)", () => {
  const remembered = (cells: Record<string, Record<string, unknown>>) =>
    borgView(
      makeScenarioView({
        width: 10,
        height: 10,
        player: { grid: { x: 5, y: 5 } },
        cells,
      }),
    );

  it("records the remembered terrain, not a live secret door", () => {
    const world = new BorgWorld();
    perceive(
      world,
      remembered({
        "2,2": { known: true, inView: false, feat: FEAT.SECRET, knownFeat: FEAT.GRANITE, knownPassable: false },
      }),
      makePerceiveMemo(),
    );
    expect(world.map.at(2, 2).feat).toBe(FEAT.GRANITE);
  });

  it("reads a door that changed out of sight as the player last saw it", () => {
    const view = remembered({
      "2,2": { known: true, inView: false, feat: FEAT.FLOOR, passable: true, knownFeat: FEAT.GRANITE, knownPassable: false },
    });
    expect(view.cell(2, 2)).toMatchObject({ feat: FEAT.GRANITE, passable: false });
  });

  it("treats an unremembered square as unknown whatever the live terrain is", () => {
    const view = remembered({
      "2,2": { known: false, inView: false, feat: FEAT.FLOOR, passable: true, knownFeat: -1, knownPassable: false },
    });
    expect(view.cell(2, 2)).toMatchObject({ feat: 0, passable: false });
  });

  it("counts a square as glowing only while the player sees it", () => {
    const view = remembered({
      "2,2": { known: true, inView: false, glow: true, knownFeat: FEAT.FLOOR, knownPassable: true },
      "3,2": { known: true, inView: true, glow: true, knownFeat: FEAT.FLOOR, knownPassable: true },
    });
    expect(view.cell(2, 2)?.glow).toBe(false);
    expect(view.cell(3, 2)?.glow).toBe(true);
  });

  it("falls back to the live cell when the host reports no remembered terrain", () => {
    const view = remembered({ "2,2": { known: true, feat: FEAT.GRANITE, passable: false } });
    expect(view.cell(2, 2)).toMatchObject({ feat: FEAT.GRANITE, passable: false });
  });
});

describe("a monster that is not where the Borg left it", () => {
  /**
   * borg_follow_kill (borg-flow-kill.c:552) is the only thing that removes a
   * record for a monster that has gone. Without it a phantom sits on the map for
   * the full 2000-turn expiry and borg_flow_kill keeps routing the Borg to it,
   * which measured as a two-square shuffle with nothing in sight - flow to kill
   * it, arrive, find nothing, let the explore rung step back.
   */
  function twoTicks(second: Parameters<typeof makeScenarioView>[0]): BorgWorld {
    const world = new BorgWorld();
    const memo = makePerceiveMemo();
    // This is a lit room, explicitly: an empty equipment view has no torch
    // (B68), so PlayerView.light alone must not invent illumination.
    const lit: Record<string, { glow: boolean }> = {};
    for (let y = 10; y <= 14; y++) {
      for (let x = 19; x <= 23; x++) lit[`${String(x)},${String(y)}`] = { glow: true };
    }
    const first = makeScenarioView({
      player: { grid: { x: 20, y: 12 } },
      cells: lit,
      monsters: [{ id: 9, race: "kobold", grid: { x: 21, y: 12 } }],
    });
    const ctx1: BorgContext = {
      world,
      view: first,
      act: makeFakeActions(),
      rng: makeBorgRng(),
    };
    borgNotice(ctx1);
    perceive(world, first, memo);
    expect([...world.kills.entries()]).toHaveLength(1);

    world.clock += 1;
    const view = makeScenarioView({
      player: { grid: { x: 20, y: 12 } },
      ...second,
      cells: { ...lit, ...second?.cells },
    });
    const ctx2: BorgContext = {
      world,
      view,
      act: makeFakeActions(),
      rng: makeBorgRng(),
    };
    borgNotice(ctx2);
    perceive(world, view, memo);
    borgFollowMissingKills(ctx2, createFlowState());
    return world;
  }

  it("forgets it when every way out of its grid is lit and empty", () => {
    expect([...twoTicks({ monsters: [] }).kills.entries()]).toHaveLength(0);
  });

  it("keeps believing in it while its grid is out of view", () => {
    /* Fog of war is not evidence of absence. Only a grid the Borg can actually
     * see says anything about what is standing on it. */
    const dark: Record<string, { inView: boolean }> = {};
    for (let y = 10; y <= 14; y++) {
      for (let x = 19; x <= 23; x++) dark[`${String(x)},${String(y)}`] = { inView: false };
    }
    const world = twoTicks({ monsters: [], cells: dark });
    expect([...world.kills.entries()]).toHaveLength(1);
  });
});

describe("stair tracks during perception", () => {
  it("lists each remembered staircase once, in scan order, and stops at the size", () => {
    const world = new BorgWorld();
    const flow = createFlowState();
    world.map.at(9, 4).feat = FEAT.LESS;
    world.map.at(3, 6).feat = FEAT.MORE;
    world.map.at(5, 2).feat = FEAT.LESS;
    borgTrackStairs(world, flow);
    borgTrackStairs(world, flow);
    expect([flow.less.num, flow.more.num]).toEqual([2, 1]);
    expect([flow.less.y[0], flow.less.x[0], flow.less.y[1], flow.less.x[1]]).toEqual([2, 5, 4, 9]);
    for (let x = 10; x < 40; x++) world.map.at(x, 20).feat = FEAT.MORE;
    borgTrackStairs(world, flow);
    expect(flow.more.num).toBe(flow.more.size);
  });

  it("fills the tracks through the controller", () => {
    const { world, controller } = createBorg();
    const act = makeFakeActions();
    const view = (stair: boolean) => makeScenarioView({
      player: { grid: { x: 5, y: 5 }, depth: 3 },
      monsters: [{ grid: { x: 6, y: 5 } }],
      cells: stair ? { "12,7": { feat: FEAT.LESS }, "14,9": { feat: FEAT.MORE } } : {},
    });
    controller(view(false), act);
    const flow = getThinkSession(world).flow.state;
    expect([flow.less.num, flow.more.num]).toEqual([0, 0]);
    controller(view(true), act);
    expect([flow.less.num, flow.more.num]).toEqual([1, 1]);
    expect([flow.less.x[0], flow.less.y[0]]).toEqual([12, 7]);
  });
});

describe("store decisions", () => {
  it("leave the clocks, the kill table, and the map untouched, as borg_think does", () => {
    let inStore = false;
    const { world, controller, rewind } = createBorg({ resolvers: { inShop: () => (inStore ? 0 : null) } });
    const act = makeFakeActions();
    const level = makeScenarioView({
      player: { grid: { x: 5, y: 5 }, depth: 3 },
      monsters: [{ id: 9, grid: { x: 8, y: 5 }, raceFlags: ["MULTIPLY"] }],
    });
    controller(level, act);
    const clock = world.clock;
    const panel = world.self.timeThisPanel;
    const slot = world.map.at(8, 5).kill;
    expect(slot).toBeGreaterThan(0);
    inStore = true;
    /* The store screen shows no monsters; perceiving it would age and expire the records. */
    const store = makeScenarioView({ player: { grid: { x: 5, y: 5 }, depth: 3 } });
    controller(store, act);
    rewind();
    controller(store, act);
    expect(world.clock).toBe(clock);
    expect(world.self.timeThisPanel).toBe(panel);
    expect([...world.kills.entries()]).toHaveLength(1);
    expect(world.map.at(8, 5).kill).toBe(slot);
  });
});
