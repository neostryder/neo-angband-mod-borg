/**
 * What the Borg's decision code reads from the game, built over the API 2 object.
 *
 * The decision code is written against a synchronous view and a set of resolver
 * seams (danger facts, activation identity, the in-shop signal, kind prices).
 * Under API 2 every read is a call that answers with a result. The bridge reads
 * the content records the Borg needs once when the mod starts, keeps the caches
 * a decision answers from (races, activations, hypothetical loadouts), and reads
 * the world once per decision.
 */

import type * as Core from "@rpgm-tools/neo-angband-core";
import type { Api2InputState, Api2RunEndEvent, Api2Subscription, ModApi2 } from "@rpgm-tools/neo-angband-mod-sdk";
import { bindCore, coreIsBound } from "../core-api.js";
import type { CoreObjectLookup, CoreResolverInput } from "../resolvers.js";
import { ActivationBook, LoadoutBook, RaceBook } from "./caches.js";
import { watchMessages, type MessageFeed } from "./feed.js";
import { blowActions, frameRecords, gameConstants, gradeFloors, kindCosts, magicRecords, monsterIdentities, spellMessages, trapKinds } from "./records.js";
import { borgTruth, type BorgTruth } from "./truth.js";
import { readWorld, simulationView, type Statics, type World, type WorldFacts } from "./world.js";

export interface Bridge {
  /** Bind the engine and read every table the decision code takes once. Throws when the game gives the mod no engine. */
  prime(onRunEnd?: (event: Api2RunEndEvent) => Promise<void>): Promise<void>;
  /** Read the game now: the view the decision code runs over and the facts the resolvers answer from. Null when the game has no character to show. */
  readWorld(): Promise<World | null>;
  /** Record the input wait the controller was called at. */
  setInput(input: Api2InputState): void;
  /** The input wait of the current decision. */
  input(): Api2InputState | null;
  /** Whether the last decision asked a loadout question the cache could not answer. */
  loadoutsPending(): boolean;
  /** Read the loadout questions the last decision recorded. Returns how many answers arrived. */
  settleLoadouts(): Promise<number>;
  /** The seams the resolvers read, answering from the caches and from the last world read. */
  resolverInput(): CoreResolverInput;
  /** Whether the game gives the mod the hidden reads (`truth`). */
  readonly hasTruth: boolean;
  dispose(): Promise<void>;
}

const unit = (): void => undefined;

const NO_FACTS: WorldFacts = { shopnum: null, kinds: new Map() };

export function birthOptionNames(mod: ModApi2): string[] {
  const OptionState = mod.engine?.core?.OptionState;
  return OptionState ? Object.keys(new OptionState().snapshot().birth) : [];
}

export function createBridge(mod: ModApi2): Bridge {
  const truth: BorgTruth | null = borgTruth(mod);
  const races = new RaceBook();
  const activations = new ActivationBook();
  const loadouts = new LoadoutBook();
  let statics: Statics | null = null;
  let feed: MessageFeed | null = null;
  let endSubscription: Api2Subscription | null = null;
  let discardBirthMessages = mod.meta.newCharacter;
  let input: Api2InputState | null = null;
  let facts: WorldFacts = NO_FACTS;
  let blows: string[] = [];
  let spells: Awaited<ReturnType<typeof spellMessages>> = [];
  let magic: Awaited<ReturnType<typeof magicRecords>> | null = null;
  let frame: Awaited<ReturnType<typeof frameRecords>> = null;
  let identities: Awaited<ReturnType<typeof monsterIdentities>> = new Map();

  /** The slice of the object registry the activation seam reads, answered from the caches. */
  const objects: CoreObjectLookup = {
    lookupKind: (tval, sval) => {
      const activation = activations.kind(tval, sval);
      const price = facts.kinds.get(`${String(tval)}:${String(sval)}`);
      return activation === null && price === undefined ? null : { activation, ...(price === undefined ? {} : { cost: price.cost, aware: price.aware }) };
    },
    findEgo: (name) => ({ activation: activations.ego(name) }),
    findArtifact: (name) => ({ activation: activations.artifact(name) }),
  };

  return {
    hasTruth: truth !== null,

    async prime(onRunEnd) {
      const engine = mod.engine;
      if (engine === undefined) throw new Error("the game gave the Borg no engine, so it cannot bind the engine's constants");
      bindCore(engine.core as typeof Core);
      if (!coreIsBound()) throw new Error("the Borg could not take the engine from the engine domain");
      const [constants, floors, traps, costs, actions, messages] = await Promise.all([gameConstants(mod), gradeFloors(mod), trapKinds(mod), kindCosts(mod), blowActions(mod), spellMessages(mod)]);
      statics = { constants, floors, trapKinds: traps, kindCosts: costs };
      blows = actions;
      spells = messages;
      magic = await magicRecords(mod, engine.core.EFFECT_ENTRIES);
      frame = await frameRecords(mod);
      identities = await monsterIdentities(mod);
      feed = await watchMessages(mod);
      if (onRunEnd) {
        const result = await mod.events.on("run-end", (event) => {
          // borg_reincarnate_start (061b3f382) drops reactions from the character that died.
          if (event.report?.outcome === "death") {
            feed?.drain();
            // borg_reincarnate_end (ce04fdeee) also applies when the bridge survives birth.
            discardBirthMessages = true;
          }
          return onRunEnd(event);
        });
        if (result.ok) endSubscription = result.value;
      }
    },

    async readWorld() {
      if (statics === null) return null;
      const world = await readWorld(mod, { statics, races, activations, loadouts, truth, messages: feed ?? undefined });
      if (world !== null) {
        facts = world.facts;
        // borg_reincarnate_end (ce04fdeee) drops messages left over from birth.
        if (discardBirthMessages) {
          discardBirthMessages = false;
          feed?.drain();
        }
      }
      return world;
    },

    setInput(next) {
      input = next;
    },
    input: () => input,
    loadoutsPending: () => loadouts.pending,
    async settleLoadouts() {
      if (statics === null) return 0;
      return loadouts.settle(mod, simulationView(statics.floors));
    },

    resolverInput() {
      return {
        raceRecord: (ridx) => races.get(ridx),
        raceSymbol: (ridx) => identities.get(ridx)?.symbol,
        raceBase: (ridx) => identities.get(ridx)?.base,
        objects,
        birthRandarts: () => facts.birthRandarts ?? null,
        /* borg_think dispatches on the store screen, not the entrance grid (borg-think.c:324). */
        shopnum: () => input?.phase === "store" ? facts.shopnum : null,
        kindCost: (tval, sval) => facts.kinds.get(`${String(tval)}:${String(sval)}`) ?? null,
        blowMethods: blows.map((message) => ({ messages: [message] })),
        monsterSpells: spells,
        ...magic,
        ...(frame ? { frame } : {}),
      };
    },

    async dispose() {
      const stop = feed?.stop().catch(unit);
      feed = null;
      const off = endSubscription === null ? undefined : mod.events.off(endSubscription).catch(unit);
      endSubscription = null;
      await Promise.all([stop, off]);
    },
  };
}
