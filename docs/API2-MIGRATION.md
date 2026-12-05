# How the Borg runs on mod API 2

The Borg is a mod API 2 mod. Its manifest declares schema version 2, the API range `>=2.6.0 <3.0.0`, and Neo Angband `>=1.23.0-beta.5`, and `plugin.ts` exports an API 2 definition with `start`, `stop`, `armed`, `birth`, and `controller`. There are no hooks, because the Borg changes no rule and adds no record.

Upstream's borg, and the port of it under `src/`, decides synchronously: it asks for the player, a grid, or the pack partway through a decision and uses the answer at once. API 2 answers every call with a promise. The code in `src/api2/` sits between the two. It reads the game before each decision, hands the decision code a synchronous view of that reading, and turns the chosen command into intents.

## Start and stop

`start` builds a new bridge (`src/api2/host.ts`). The bridge binds the engine's numeric code tables from `mod.engine.core` into `src/core-api.ts`: terrain, item classes, monster spells, monster flags, and the rest-as-needed sentinel. Then it reads the content records the decision code needs for the whole session (`src/api2/records.ts`): game constants, timed-effect grades, trap kinds, object kind costs, blow messages, and monster spell messages. Those records are composed content, so a monster or spell from another mod is read the same way as one of the game's. Last, the bridge subscribes to the `message` event. The Borg is then built, the title row registered, and two log lines written: whether the game granted the truth domain, and which settings differ from upstream's stock values.

A game that grants no engine domain gets a log line saying the Borg could not start, and the controller then does nothing. `stop` drops the message subscription, so a game that registers the mod again after a reload does not deliver every message twice.

## Who gets the keyboard

Core offers the Borg through Ctrl-Z only after checking that the manifest requests `input:controller` and `input:intent`.

`armed` answers true only for a character the player handed over: one whose save Ctrl-Z marked with `NOSCORE_BORG`, or one created from the title screen's **New Borg character** row, which starts character creation with the controller armed. Installing or enabling the mod does neither. For any other character the game never calls the controller. The Ctrl-Z mark comes from the engine domain's state, because the known world does not include it.

## One tick

The game calls `controller` at each input wait, and `src/api2/controller.ts` handles it. If a prompt is waiting, the Borg answers it and stops there: it acknowledges, confirms, accepts the default for a quantity or text prompt, and cancels anything else. Outside the play and store phases it does nothing. Otherwise the bridge reads the world, the decision code returns one command, any target choices from that decision are submitted, and the command follows as a `command` intent under a freshly read input token.

The command builders the decision code calls, such as `walk`, `quaff`, and `shop-buy`, are built locally in `src/api2/act.ts` with the same codes and arguments the game's API 1 builders produced, so the ported decisions run as written. When the Borg is afraid, its fallback submits `alter`, as `borg_twitchy` does, so the command can spend a turn while fear wears off.

Town routing records each shop door and its store index from the known map. To reopen a shop, a character standing on its door uses `hold`. The store ladder runs only during the host's `store` input phase.

The C Borg's `borg_cheat_store` reads every store's stock before choosing a purchase. A mod reads only what the player has seen, so this port reads observed stock from the known view and replaces that global read with an inspection tour. When no trade is selected, the Borg visits known shop doors to inspect stock before a routine descent. The tour skips stores already entered on this town trip, and a level change clears that visit memory. Urgent shopping can inspect the general store or temple before the home equipment pass.

The keyboard goes back to the player after 25 refused commands in a row, after 25 decisions in a row with no command, or after the same command is accepted 40 times in a row against an unchanged scene. The scene is the character's position, depth, hit points, spell points, experience, gold, and affliction grades, plus the perceived monsters and their hit points. That last rule covers a command the game accepts that does nothing, such as opening a door the Borg's map still shows as closed after it was opened out of sight. No game turn passes, so the refusal and idle counts never move. At the sixth repeat, and every sixth one after it, the Borg also clears its own map's record of the grid the command aimed at, and the next decision treats that grid as unknown.

## The view the decision code reads

`src/api2/world.ts` reads `view.world()` once per decision and builds the view the port was written against. The known world carries less than the API 1 view did, and the gaps are filled with what the player can know. The map is the remembered map: a grid never seen is impassable, with no feature or trap, and a secret door shows as the granite the player sees. A grid glows only while visible and marked as glowing in the known level. A timed effect reads as the shortest duration in the grade the status line names, and food is the status line's percentage times 100. The game turn is part of the world only when the mod holds `state:turn.read`, so the manifest lists it. An item's timeout is its count of charging items, and a light's fuel comes from the known item.

Unaware wands and staves keep the C guessed values of 50 and 70. The Borg junks an empty device only after its flavor is known, because the known view hides charges until then. Unaware scrolls stay protected even when the view supplies a value. The Borg tries unknown potions and scrolls through its normal item-use decisions. Emergency unknown-item use comes after recall and its delay tactics, and only when danger is above four times current HP, character level is below 20, and the character has no maximum SP. Items are tried in the order staff, scroll, potion, and food.

Some questions come up partway through a decision, so `src/api2/caches.ts` keeps three caches to answer them. Race records are read once per race index and kept for the session. The activation of each worn item is read once per artifact name, ego name, or kind. Loadout simulations answer what the character would be with an item worn, removed, or bought.

The first time the decision code asks for a loadout simulation, the answer is not ready. The cache returns nothing, the port treats that as no improvement, and the question goes on a list. After the decision returns, the tick reads up to 48 listed questions in one batch. It rewinds the clocks and counters the decision moved, so the repeat does not age the Borg, and then runs the decision again with the answers in hand. A tick runs at most six rounds and stops early once a round adds no new answers. Any change to the pack, the worn set, a store's stock, the character level, or the current shop entrance drops the whole cache. Store queries away from the entrance use the last observed stock snapshot. Core marks these references in `fromMemory` and refuses unvisited stock or invalid snapshot indices. The shopping planner compares these remembered wares through the same loadout cache as current stock (BORG-6).

| ID | What fails | Smallest addition | Priority | Status |
| --- | --- | --- | --- | --- |
| BORG-6 | None. The shopping planner compares remembered wares across shops. | None. Mod API 2.3.0 accepts observed stock snapshots. | degrade | closed; the cache and shopping tests cover remembered wares and unavailable unvisited stock. |

The Borg checks the known level's `seen` flag on the player's square before casting or reading. If the known level lacks that square, the Borg treats it as unseen.

The rest check follows `borg_check_rest`: on a vault level it treats a remembered permanent wall at offsets -1 or 0 from the player as shelter. It skips fear, deep danger, food, light, proximity danger, and wall-walker refusals there, while adjacent monsters, breeders, ranged attacks, and lava still prevent resting. The remembered `vault` boolean on known level cells supplies the separate per-grid checks in `borg_fear_grid`, `borg_fear_regional`, `borg_danger`, strategic retreat, backing away, and shoot-and-scoot safety (BORG-4). Unknown grids carry no vault knowledge. The level-wide vault fact remains a separate permanent-wall heuristic.

The manifest requires mod API `>=2.6.0 <3.0.0` for the armed birth presenter. The bridge reads all four mod API 2.1 additions, and gap row BORG-5 is closed.

- `slainUniques` on the known player: Sauron's row sets `BI.SAURON_DEAD`, as `borg_notice_player` does from `borg_race_death`. The Tarrasque's row sets `tarrasqueDead`, which turns off the "Tarrasque is alive" bonus in `borg_notice_weapon_swap` and `borg_notice_armour_swap` (`borg-trait-swap.c:516, 1084`). Both rows match by the stable local race id or the C race name.
- `objectId` on known objects: the discard memory names the one object the Borg threw away, the way the C inscribes "borg ignore" on it (`borg-junk.c:462-467`), so a later object of the same kind is not refused.
- `trapKnown` on known objects: it drives the chest open-or-disarm choice (`borg-flow.c:781-816`).
- `status.countdown`: the bridge copies this tick count unchanged instead of converting it to a timed-effect grade, and the stall check counts a change in it as progress.

## The truth domain

The game gives the Borg its truth domain through one capability, `state:monsters-actual.read`. The consent screen tags it as powerful and keeps it off unless the player turns it on with "Choose one by one". The grant covers the exact monsters and the race records and nothing about the real map or a store's stock, which stay behind `state:map-actual.read`, a capability the Borg does not ask for.

`src/api2/truth.ts` lists the two reads the Borg makes with it and the reason for each. `truth.monsters()` is filtered to the monsters the character perceives and supplies their exact hit points, speed, and status, which the danger math and the flee thresholds are written in. A perceived monster the known world does not list has no id a target can use, so it is dropped. `truth.race(index)` supplies each perceived monster's race record (flags, spells, spell frequency, blows, and level), since monster recall fills in only through fighting and a first meeting would otherwise score as harmless.

The Borg never calls `truth.level()` or `truth.storeKnowledge()`, so it never requests hidden terrain or hidden store stock (neostryder/neo-angband#415). `src/truth-allowlist.test.ts` parses every source file and fails on any other `truth` read, including one made through an alias, a destructuring, or a cast.

Without the grant the Borg plays from the known world alone. A monster's hit points are its health band applied to the race's average, and its flags and spells are the ones the character has learned.

## Messages, settings, and capabilities

Messages come in through the `message` event. The bridge holds them between decisions and passes them to the decision code once, at the next decision.

Each manifest toggle reaches the decision code as the setting it names, unchanged, and a toggle the game did not resolve stays at upstream's default. The buff-timer safety net reads `bugfix.borgFixes` from the mod's flags and stays on when that flag is missing.

The manifest lists 17 capabilities and no wildcard: `command:add`, `state:player.read`, `state:monsters.read`, `state:map.read`, `state:inventory.read`, `state:floor.read`, `state:stores.read`, `state:spells.read`, `state:turn.read`, `state:monsters-actual.read`, `state:interaction.read`, `input:intent`, `input:prompt.reply`, `event:message`, `ui:title`, `profiles:manage`, and `saves:manage`. Without `state:interaction.read` the game never calls the controller, and without the two input grants every intent and prompt answer is refused.

## Tests

`plugin.test.ts` drives the built `plugin.js` through `src/harness-api2.ts`, a fake game that answers every API 2 call from a scenario. It covers the export shape, which characters are offered the keyboard, settings, message cleanup on `stop`, and play with and without the truth domain. `src/api2/bridge.test.ts` and `src/api2/controller.test.ts` cover the caches, the loadout rounds, the release limits, and the stalled-command rule. The Borg's own random number generator is in `src/rng.ts`, and the foundation tests check its stream against Core's.
