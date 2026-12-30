import type { Api2BirthSession, Api2Slot, JsonValue } from "@rpgm-tools/neo-angband-mod-sdk";
import { makeBorgRng } from "./src/rng.js";

export const BIRTH_MODES = ["manual", "repeat", "random", "constrained"] as const;
export type BirthMode = typeof BIRTH_MODES[number];

export interface BirthPreferences {
  readonly mode: BirthMode;
  readonly races: readonly string[];
  readonly classes: readonly string[];
  readonly stats: Readonly<Record<string, number>>;
  readonly options: Readonly<Record<string, boolean>>;
}

const DEFAULT_BIRTH: BirthPreferences = { mode: "manual", races: [], classes: [], stats: {}, options: {} };

function record(value: JsonValue | undefined): Record<string, JsonValue> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value : {};
}

function names(value: JsonValue | undefined): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

function isMinimum(value: JsonValue): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 10 && value <= 18;
}

export async function readBirthPreferences(slot: Api2Slot): Promise<BirthPreferences> {
  const saved = await slot.get();
  if (!saved.ok) return DEFAULT_BIRTH;
  const birth = record(record(saved.value)["birth"]);
  const mode = BIRTH_MODES.find((entry) => entry === birth["mode"]);
  if (!mode) return DEFAULT_BIRTH;
  return {
    mode,
    races: names(birth["races"]),
    classes: names(birth["classes"]),
    stats: Object.fromEntries(Object.entries(record(birth["stats"])).filter((entry): entry is [string, number] => isMinimum(entry[1]))),
    options: Object.fromEntries(Object.entries(record(birth["options"])).filter((entry): entry is [string, boolean] => typeof entry[1] === "boolean")),
  };
}

export async function writeBirthPreferences(slot: Api2Slot, prefs: BirthPreferences): Promise<boolean> {
  const saved = await slot.get();
  if (!saved.ok) return false;
  const result = await slot.set({ ...record(saved.value), birth: {
    mode: prefs.mode,
    races: [...prefs.races],
    classes: [...prefs.classes],
    stats: { ...prefs.stats },
    options: { ...prefs.options },
  } });
  return result.ok;
}

function applyMinimums(session: Api2BirthSession, stats: readonly string[], minimums: Readonly<Record<string, number>>): boolean {
  if (!session.reset().ok) return false;
  for (const [name, minimum] of Object.entries(minimums)) {
    const index = stats.indexOf(name);
    if (index === -1) return false;
    const base = session.draft().stats[index];
    if (base === undefined) return false;
    for (let current = base; current < minimum; current++) {
      if (!session.buy(index).ok) return false;
    }
  }
  return true;
}

export function presentBirth(session: Api2BirthSession, prefs: BirthPreferences): boolean {
  if (prefs.mode === "manual") return false;
  if (prefs.mode === "repeat") return session.usePrevious().ok && session.accept().ok;

  const catalogue = session.catalogue();
  const restricted = prefs.mode === "constrained";
  const races = catalogue.races.filter((race) => !restricted || prefs.races.length === 0 || prefs.races.includes(race.name));
  const classes = catalogue.classes.filter((cls) => !restricted || prefs.classes.length === 0 || prefs.classes.includes(cls.name));
  if (races.length === 0 || classes.length === 0) return false;
  if (!catalogue.namePinned && !session.randomName().ok) return false;

  if (!session.chooseRace(races[0]!.name).ok || !session.chooseClass(classes[0]!.name).ok || !session.roll().ok) return false;
  const seed = session.draft().stats.reduce((value, stat) => Math.imul(value, 31) + stat, 0);
  const rng = makeBorgRng(seed >>> 0);
  const race = races[rng.randint0(races.length)]!;
  const cls = classes[rng.randint0(classes.length)]!;
  if (!session.chooseRace(race.name).ok || !session.chooseClass(cls.name).ok) return false;

  if (!restricted) return session.roll().ok && session.accept().ok;
  if (!applyMinimums(session, catalogue.stats, prefs.stats)) return false;
  for (const [name, value] of Object.entries(prefs.options)) {
    if (!session.setOption(name, value).ok) return false;
  }
  for (;;) {
    const available = session.draft().statCosts.flatMap(({ canBuy }, index) => canBuy ? [index] : []);
    if (available.length === 0) break;
    if (!session.buy(available[rng.randint0(available.length)]!).ok) break;
  }
  return session.accept().ok;
}
