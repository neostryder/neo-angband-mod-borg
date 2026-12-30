import { describe, expect, it, vi } from "vitest";
import type { Api2BirthSession } from "@rpgm-tools/neo-angband-mod-sdk";
import { presentBirth, readBirthPreferences, writeBirthPreferences, type BirthPreferences } from "./birth-mode.js";
import { fakeGame } from "./src/harness-api2.js";

const constraints: BirthPreferences = {
  mode: "constrained",
  races: ["High-Elf"],
  classes: ["Mage"],
  stats: { INT: 16, CON: 13 },
  options: { birth_randarts: true, birth_no_selling: false },
};

function birthSession() {
  const stats = [10, 10, 10, 10, 10];
  const ok = () => ({ ok: true as const });
  const session = {
    catalogue: () => ({
      races: [{ name: "Human" }, { name: "High-Elf" }],
      classes: [{ name: "Warrior" }, { name: "Mage" }],
      namePinned: false,
      stats: ["STR", "INT", "WIS", "DEX", "CON"],
    }),
    draft: () => ({ stats, statCosts: stats.map(() => ({ canBuy: false })) }),
    chooseRace: vi.fn(ok),
    chooseClass: vi.fn(ok),
    buy: vi.fn((index: number) => { stats[index] = stats[index]! + 1; return ok(); }),
    reset: vi.fn(ok),
    roll: vi.fn(ok),
    setOption: vi.fn(ok),
    randomName: vi.fn(ok),
    accept: vi.fn(ok),
  };
  return { session, presenter: session as unknown as Api2BirthSession, stats };
}

describe("Borg birth preferences", () => {
  it("keeps unrelated profile settings when saving a combination", async () => {
    const { prefs } = fakeGame().mod.store;
    await prefs.set({ other: ["kept"] });
    expect(await readBirthPreferences(prefs)).toMatchObject({ mode: "manual" });
    expect(await writeBirthPreferences(prefs, constraints)).toBe(true);
    expect(await readBirthPreferences(prefs)).toEqual(constraints);
    expect(await prefs.get()).toMatchObject({ ok: true, value: { other: ["kept"] } });
  });

  it("combines race, class, two minimums, and on and off options", () => {
    const { session, presenter, stats } = birthSession();
    expect(presentBirth(presenter, constraints)).toBe(true);
    expect(session.chooseRace).toHaveBeenLastCalledWith("High-Elf");
    expect(session.chooseClass).toHaveBeenLastCalledWith("Mage");
    expect(stats).toEqual([10, 16, 10, 10, 13]);
    expect(session.setOption.mock.calls).toEqual([["birth_randarts", true], ["birth_no_selling", false]]);
    expect(session.accept).toHaveBeenCalledOnce();
  });

  it("leaves birth to the player when a saved constraint cannot be met", () => {
    const { session, presenter } = birthSession();
    expect(presentBirth(presenter, { ...constraints, races: ["Removed race"] })).toBe(false);
    expect(session.roll).not.toHaveBeenCalled();
    expect(session.accept).not.toHaveBeenCalled();
  });

  it("uses the normal roller when the mode has no constraints", () => {
    const { session, presenter } = birthSession();
    expect(presentBirth(presenter, { ...constraints, mode: "random" })).toBe(true);
    expect(session.roll).toHaveBeenCalledTimes(2);
    expect(session.reset).not.toHaveBeenCalled();
    expect(session.setOption).not.toHaveBeenCalled();
    expect(session.accept).toHaveBeenCalledOnce();
  });
});
