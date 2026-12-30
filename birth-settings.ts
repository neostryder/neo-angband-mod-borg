import type { Api2Title, ModApi2 } from "@rpgm-tools/neo-angband-mod-sdk";
import { BIRTH_MODES, readBirthPreferences, writeBirthPreferences, type BirthPreferences } from "./birth-mode.js";
import { birthOptionNames } from "./src/api2/host.js";

const STATS = ["STR", "INT", "WIS", "DEX", "CON"] as const;
const MODES = ["Manual birth", "Repeat character", "Random character", "Constrained random"] as const;

async function choose(title: Api2Title, question: string, choices: readonly string[]): Promise<number | null> {
  const answer = await title.choose(question, choices);
  return answer.ok ? answer.value : null;
}

async function selectNames(
  title: Api2Title,
  label: string,
  choices: readonly string[],
  previous: readonly string[],
): Promise<readonly string[]> {
  if (choices.length === 0) return previous;
  const selected = new Set(previous);
  for (;;) {
    const rows = choices.map((name) => `${selected.has(name) ? "[x]" : "[ ]"} ${name}`);
    const answer = await choose(title, label, ["Done", "Allow all", ...rows]);
    if (answer === null) return previous;
    if (answer === 0) return [...selected];
    if (answer === 1) return [];
    const name = choices[answer - 2];
    if (name === undefined) return previous;
    if (!selected.delete(name)) selected.add(name);
  }
}

async function editStats(title: Api2Title, previous: BirthPreferences["stats"]): Promise<BirthPreferences["stats"]> {
  const draft = { ...previous };
  for (;;) {
    const index = await choose(title, "Minimum birth stats", ["Done", ...STATS.map((stat) => `${stat} ${draft[stat] ?? "Any"}`)]);
    if (index === null) return previous;
    if (index === 0) return draft;
    const stat = STATS[index - 1];
    if (!stat) return previous;
    const value = await choose(title, `Minimum ${stat}`, ["Any", "10", "11", "12", "13", "14", "15", "16", "17", "18"]);
    if (value === 0) delete draft[stat];
    else if (value !== null) draft[stat] = value + 9;
  }
}

async function editOptions(title: Api2Title, names: readonly string[], previous: BirthPreferences["options"]): Promise<BirthPreferences["options"]> {
  if (names.length === 0) return previous;
  const draft = { ...previous };
  for (;;) {
    const labels = names.map((name) => `${name}: ${draft[name] === undefined ? "Any" : draft[name] ? "On" : "Off"}`);
    const index = await choose(title, "Birth options", ["Done", ...labels]);
    if (index === null) return previous;
    if (index === 0) return draft;
    const name = names[index - 1];
    if (!name) return previous;
    const value = await choose(title, name, ["Any", "On", "Off"]);
    if (value === 0) delete draft[name];
    else if (value !== null) draft[name] = value === 1;
  }
}

async function namesFrom(mod: ModApi2, file: string): Promise<string[]> {
  const rows = await mod.content.records(file);
  if (!rows.ok) return [];
  return rows.value.flatMap((row) => typeof row["name"] === "string" ? [row["name"]] : []);
}

async function editConstraints(mod: ModApi2, title: Api2Title, previous: BirthPreferences): Promise<BirthPreferences | null> {
  let draft = previous;
  for (;;) {
    const action = await choose(title, "Birth constraints", ["Save settings", "Allowed races", "Allowed classes", "Minimum stats", "Birth options"]);
    switch (action) {
      case 0:
        return draft;
      case 1:
        draft = { ...draft, races: await selectNames(title, "Allowed races", await namesFrom(mod, "p_race"), draft.races) };
        break;
      case 2:
        draft = { ...draft, classes: await selectNames(title, "Allowed classes", await namesFrom(mod, "class"), draft.classes) };
        break;
      case 3:
        draft = { ...draft, stats: await editStats(title, draft.stats) };
        break;
      case 4:
        draft = { ...draft, options: await editOptions(title, birthOptionNames(mod), draft.options) };
        break;
      default:
        return null;
    }
  }
}

export function registerBirthSettings(mod: ModApi2): void {
  const title = mod.presentation?.title;
  if (!title) return;
  void title.registerRow({
    id: "birth-settings",
    label: "Borg birth settings",
    key: "J",
    async run() {
      const previous = await readBirthPreferences(mod.store.prefs);
      const labels = MODES.map((label, index) => `${BIRTH_MODES[index] === previous.mode ? "[x] " : ""}${label}`);
      const choice = await choose(title, "Borg birth mode", labels);
      const mode = choice !== null ? BIRTH_MODES[choice] : undefined;
      if (!mode) return;
      let next: BirthPreferences | null = { ...previous, mode };
      if (mode === "constrained") next = await editConstraints(mod, title, next);
      if (next && !await writeBirthPreferences(mod.store.prefs, next)) await choose(title, "Settings could not save", ["Back"]);
    },
  });
}
