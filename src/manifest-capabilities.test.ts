/**
 * The manifest's capability list.
 *
 * Which capabilities the code needs is the SDK checker's job (`pnpm
 * capabilities`, which runs `neo-angband-mod-check --first-party` over the
 * built plugin and this manifest), because API 2 gates each domain call on a
 * grant and the checker holds the table that says which. What the checker
 * cannot say is that a grant is wider than it needs to be, so this file keeps
 * the two promises about the list that are the Borg's own.
 */

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));

function capabilities(): readonly string[] {
  return (JSON.parse(readFileSync(join(repoRoot, "manifest.json"), "utf8")) as { data: { capabilities: readonly string[] } }).data.capabilities;
}

describe("manifest capabilities", () => {
  it("asks for no wildcard read", () => {
    /* `state:*.read` would cover every domain in one line and would grant a
       domain the mod does not read today and any domain a newer engine adds.
       The consent screen a player reads before handing over a character lists
       these, so the list is worth keeping honest. */
    expect(capabilities()).not.toContain("state:*.read");
  });

  it("holds the grants the game checks before it calls a controller", () => {
    /* Core controllerCandidates requires input:controller and input:intent consent before Ctrl-Z can offer the Borg. The interaction and prompt grants let that controller read input and answer prompts. Nothing else says so: the SDK checker does not flag their absence, and the failure is a character that holds the keyboard and never moves. */
    for (const grant of ["state:interaction.read", "input:controller", "input:intent", "input:prompt.reply"]) expect(capabilities()).toContain(grant);
  });

  it("declares the two hidden reads the Borg makes, the turn it reads, and the message event it reads", () => {
    /* truth.monsters and truth.race are the allowlist in src/api2/truth.ts, and the game opens exactly those two with state:monsters-actual.read. The real map is never read, so state:map-actual.read stays out of the list. world().turn is filled only with state:turn.read. */
    expect(capabilities()).toContain("state:monsters-actual.read");
    expect(capabilities()).toContain("state:turn.read");
    expect(capabilities()).not.toContain("state:map-actual.read");
    expect(capabilities()).toContain("event:message");
    for (const grant of ["event:run-end", "ui:birth.replace", "saves:manage"]) expect(capabilities()).toContain(grant);
  });

  it("holds the title seams the New Borg character row needs", () => {
    for (const grant of ["ui:title", "profiles:manage"]) expect(capabilities()).toContain(grant);
  });

  it("lists each capability once", () => {
    expect(new Set(capabilities()).size).toBe(capabilities().length);
  });
});
