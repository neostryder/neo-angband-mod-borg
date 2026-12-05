/**
 * One decision, at one input wait.
 *
 * The game calls a mod's controller each time it needs a command, with the
 * wait's token, and the mod answers by submitting intents under it. The Borg's
 * decision code is synchronous and wants the game as a view, so a tick reads the
 * world, asks the decision code for one command, and submits the targets it
 * chose and then the command.
 *
 * The decision code asks "what would this loadout be" in the middle of a ladder,
 * and the game answers that only through a call that takes time. The first pass
 * of a decision gets "no answer yet" and records the questions; the tick reads
 * them in one round and decides again with the answers in hand, until a pass
 * asks nothing new.
 *
 * A tick that has nothing to do, or whose command the game refuses, submits
 * nothing more and the game asks again; a run of either ends the errand so the
 * keyboard goes back to the player instead of looping.
 */

import type { AgentCommand, AgentController } from "@rpgm-tools/neo-angband-core";
import type { Api2InputState, Api2Prompt, Api2PromptAnswer, ModApi2 } from "@rpgm-tools/neo-angband-mod-sdk";
import type { Bridge } from "./host.js";
import type { World } from "./world.js";
import { createActFacade, intentOf } from "./act.js";
import { itemChoiceAnswer, recallDepthAnswer } from "../controller.js";

/** Consecutive refusals after which the keyboard goes back. */
export const REFUSALS_BEFORE_RELEASE = 25;
/** Consecutive decisions with no command after which the keyboard goes back. */
export const IDLE_BEFORE_RELEASE = 25;
/** Most extra passes one decision takes to read the loadout questions it asked. */
export const MAX_EXTRA_PASSES = 6;
/**
 * Accepted commands in a row, the same command against the same scene, after
 * which the Borg stops believing its map of the grid the command aimed at. A
 * door the game opened without the Borg's map hearing of it is the case this
 * exists for: the game takes "open" for a door that is no longer there and no
 * turn passes, so nothing the Borg's refusal and idle counts watch ever moves.
 */
export const STALLS_BEFORE_FORGET = 6;
/** The same, after which the keyboard goes back, whatever the command was. */
export const STALLS_BEFORE_RELEASE = 40;

/** Keypad direction to the grid offset it names (the game's own table). */
const DIR_DX: readonly number[] = [0, -1, 0, 1, -1, 0, 1, -1, 0, 1];
const DIR_DY: readonly number[] = [0, 1, 1, 1, 0, 0, 0, -1, -1, -1];

export interface Tick {
  (mod: ModApi2, input: Api2InputState): Promise<void>;
}

/** What to say to a prompt the game raised at the Borg's turn. The Borg asks nothing of the player. */
export function promptAnswer(prompt: Api2Prompt, resetRecallDepth = false, itemChoice: number | null = null): Api2PromptAnswer {
  switch (prompt.kind) {
    case "ack":
      return { action: "acknowledge" };
    case "confirm":
      /* Recall uses its queued depth answer (borg-escape.c:63-115). */
      if (prompt.label?.startsWith("Set recall depth")) return resetRecallDepth;
      return true;
    case "quantity":
      return prompt.defaultValue;
    case "text":
      return prompt.defaultValue;
    case "item":
      /* The item the command chose (borg_recharging's letter, borg-item-use.c:1182),
       * when the game offers it; anything else is cancelled as before. */
      return itemChoice !== null && prompt.choices.some((choice) => choice.handle === itemChoice)
        ? itemChoice
        : { action: "cancel" };
    default:
      return { action: "cancel" };
  }
}

/** The decision code: the Borg's controller and the undo for the counters a decision moves. */
export interface Decider {
  resetLevel?(): void;
  readonly controller: AgentController;
  rewind(): void;
  /** Drop what the Borg's own map believes about one grid, so the next decision treats it as unknown. */
  forget?(x: number, y: number): void;
}

/** What a command's aim is, for the commands that name a direction. */
function aimedGrid(command: AgentCommand, from: { readonly x: number; readonly y: number }): { x: number; y: number } | null {
  const dir = (command as { readonly dir?: number }).dir;
  if (dir === undefined || dir < 1 || dir > 9 || dir === 5) return null;
  return { x: from.x + DIR_DX[dir]!, y: from.y + DIR_DY[dir]! };
}

/**
 * The published view gives timed afflictions as grade floors. status.countdown
 * is the tick count, so a grade that has not changed still counts as movement
 * when the game counted an effect down. Food is a percentage times 100 and
 * stays outside the key so a food change alone still counts as a stall.
 */
const AFFLICTIONS = ["blind", "confused", "afraid", "poisoned", "cut", "stun", "paralyzed"] as const;

/** status.countdown is not on the API 1 status type. A missing count is zero. */
function tickCount(status: object | undefined): number {
  if (status === undefined || !("countdown" in status)) return 0;
  const count = (status as { countdown?: unknown }).countdown;
  return typeof count === "number" ? count : 0;
}

/** The scene a command was chosen against: where the character is, what it has, and what stands near. */
function sceneOf(world: World): string {
  const player = world.view.player();
  const afflictions = AFFLICTIONS.map((name) => player.status?.[name] ?? 0);
  const monsters = world.view.monsters().map((monster) => [monster.grid.x, monster.grid.y, monster.hp]);
  return JSON.stringify([player.grid.x, player.grid.y, player.depth, player.hp, player.sp, player.exp, player.gold, afflictions, tickCount(player.status), monsters]);
}

export function createTick(bridge: Bridge, borg: Decider): Tick {
  let refusals = 0;
  let idle = 0;
  let announced = false;
  let lastScene = "";
  let lastCommand = "";
  let stalls = 0;
  let lastLevel: { id: number; depth: number } | undefined;
  return async (mod, input) => {
    bridge.setInput(input);
    if (input.prompt !== null) {
      await mod.act.answer(input.prompt.promptId, promptAnswer(input.prompt, recallDepthAnswer(borg.controller), itemChoiceAnswer(borg.controller)));
      return;
    }
    if (input.phase !== "play" && input.phase !== "store") return;
    const world = await bridge.readWorld();
    if (world === null) return;
    if (world.levelId !== undefined) {
      const depth = world.view.player().depth;
      // reincarnate_borg (99a04bf69) invalidates town memory even when depth stays zero.
      if (lastLevel && lastLevel.id !== world.levelId && lastLevel.depth === depth) borg.resetLevel?.();
      lastLevel = { id: world.levelId, depth };
    }

    let facade = createActFacade();
    /* An unidentified store still needs an exit command because borg_think dispatches by screen. */
    const shopNum = world.facts.shopnum;
    const canDecide = input.phase === "play" || (shopNum !== null && shopNum >= 0);
    let command = canDecide ? borg.controller(world.view, facade.act) : facade.act.shopExit();
    for (let pass = 0; canDecide && pass < MAX_EXTRA_PASSES && bridge.loadoutsPending(); pass++) {
      if ((await bridge.settleLoadouts()) === 0) break;
      borg.rewind();
      facade = createActFacade();
      command = borg.controller(world.view, facade.act);
    }
    const targets = facade.take();

    if (command === null) {
      idle += 1;
      if (idle >= IDLE_BEFORE_RELEASE) {
        idle = 0;
        await mod.act.controller.release("The Borg had no command to give.");
      }
      return;
    }
    idle = 0;

    /* The counter counts controller entries; engine repeats run between them.
     * An active affliction alone keeps the counter running: open can fail its
     * door test before spending a turn or applying confusion, so the effect's
     * presence gives no evidence that this command advances its countdown.
     * status.countdown moving does: the game counted a timed effect down. */
    const scene = sceneOf(world);
    const key = JSON.stringify(command);
    stalls = scene === lastScene && key === lastCommand ? stalls + 1 : 0;
    lastScene = scene;
    lastCommand = key;
    if (stalls >= STALLS_BEFORE_RELEASE) {
      stalls = 0;
      await mod.act.controller.release(`The Borg's ${command.code} changed nothing ${String(STALLS_BEFORE_RELEASE)} times running.`);
      return;
    }
    if (stalls >= STALLS_BEFORE_FORGET && stalls % STALLS_BEFORE_FORGET === 0) {
      const aim = aimedGrid(command, world.view.player().grid);
      if (aim !== null && borg.forget !== undefined) {
        borg.forget(aim.x, aim.y);
        mod.meta.log(`the Borg's ${command.code} at ${String(aim.x)},${String(aim.y)} changed nothing, so it forgot what it believed was there`);
      }
    }
    if (!announced) {
      announced = true;
      mod.meta.log("the Borg is playing");
    }

    let token = input.token;
    for (const target of targets) {
      const result = await mod.act.submit(token, target);
      if (!result.ok) mod.meta.log(`the Borg's target was refused: ${result.message}`);
    }
    if (targets.length > 0) {
      const fresh = await mod.view.input();
      if (fresh.ok) token = fresh.value.token;
    }
    const sent = await mod.act.submit(token, intentOf(command));
    if (sent.ok) {
      refusals = 0;
      return;
    }
    refusals += 1;
    if (refusals === 1 || refusals % 10 === 0) mod.meta.log(`the Borg's ${command.code} was refused: ${sent.message}`);
    if (refusals >= REFUSALS_BEFORE_RELEASE) {
      refusals = 0;
      await mod.act.controller.release("The game kept refusing the Borg's commands.");
    }
  };
}
