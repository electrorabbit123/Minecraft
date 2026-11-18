# Loamwright — Implementation Plan

Source of truth: the three-part "Claude Master Build Prompt" (Sections 01–150, Deep-Dives 01–81,
Master Instruction, Milestone Execution Template, Final Acceptance Test). Every section is a
requirement unless it says optional. This file maps each one to a milestone; `docs/STATUS.md`
records what has actually been built and exercised.

## Ground rules (from §01, §149, §150, Master Instruction)

- Vertical slices. The game stays playable and the whole tree compiles at every milestone.
- A feature is "done" only when simulation, persistence, rendering/UI, networking boundary and
  tests are connected and the runtime behaviour has been exercised. No UI-only placeholders.
- One source of truth per content type (blocks, items, entities, recipes, loot, dimensions, settings).
- Original code, art, audio and naming. No third-party game assets or names.
- Per milestone: goal → inspect → design → implement → compile → unit tests → integration test →
  perf check → regression check → docs → summary (files, systems, tests, limitations, commands).

## Stack decision (§02)

TypeScript, custom WebGL2 renderer, platform-neutral simulation core. See `README.md` for the
rationale. Key consequences:

- `src/core`, `blocks`, `world`, `gen`, `physics`, `server` have **no DOM/WebGL dependency** and run
  under headless Node (tests, dedicated server) and in Web Workers (single-player host).
- Single-player is "local host": the authoritative `GameServer` runs in a worker and the client
  talks to it over the same message protocol a remote server will use (§59).
- Worker threads: server simulation, chunk generation pool, mesh pool. The render thread never
  generates, lights, saves or meshes (§06, §92).

## Milestones

Legend: `§` = section, `DD` = deep-dive.

### M0 — Foundation
Tooling (typecheck, tests, build, validate, CI script), project layout, coordinate system and
math, direction conventions, seeded RNG streams, noise, registries with stable string IDs,
event bus, structured errors, structured logging, bounds-checked binary IO.
Covers: §02, §03, §97 (core), §98 (core), §129 (core), §130 (core), DD79, DD80.

### M1 — Playable world slice
Block registry + block states + tags + shapes; paletted bit-packed chunk sections; chunk codec;
layered deterministic terrain (climate → density → surface → caves/aquifers → ores → vegetation);
biome registry; chunk streaming with explicit states, priorities and budgets; worker generation;
sky/block light with incremental updates; greedy meshing in workers; WebGL2 renderer
(opaque/cutout/translucent passes, fog, sky, day/night, frustum culling, floating origin);
procedural original texture pipeline + asset validation; player controller and voxel collision;
raycast interaction; authoritative break/place; build (creative-like) and spectator modes;
world persistence (checksummed, atomic, versioned); title / world list / create / pause /
settings / loading screens; action-based input with remapping; localization keys; debug overlay.
Covers: §04, §05, §06, §07, §08, §09 (walk/sprint/crouch/jump/swim/fly), §20 (time core), §22,
§24, §25 (generation side), §48 (core), §51 (core), §52, §54 (first person), §55, §56 (core),
§57 (core), §58, §59 (boundary), §62 (build/spectator), §64 (core), §67 (core), §88, §96, §108
(core), §121 (sun/moon/gradient), DD01–DD06, DD08, DD23–DD25, DD27, DD28, DD60.

### M2 — Items, inventory, crafting
Item registry and stacks, inventory transactions, hotbar/armor/off-hand/crafting slots, item
entities (pickup delay, merge, despawn), loot-table engine and loot simulator, block drops, tools,
tiers, mining speed, durability, repair; recipe engine (shaped, shapeless, processing families,
cutting, upgrade), recipe validation tool, recipe discovery; containers and processing machines
(shared core) as block entities; inventory UI, tooltips, recipe book; survival mode block
breaking; creative inventory search; pick-block.
Covers: §10, §11, §12, §35, §40, §41, §50, §64, §81 (core), §128, DD17–DD21, DD40, DD56.

### M3 — Survival core
Attribute framework with stable modifier IDs, status effects and stacking policies, unified damage
pipeline and damage sources, health/hunger/saturation/exhaustion, food, fall/fire/drowning/
suffocation damage, death and respawn, beds/spawn anchors, sleep, experience and levels, armor and
equipment, statistics registry, difficulty tiers, weather as world state, full HUD.
Covers: §09 (damage side), §18 (pipeline), §19, §20 (sleep), §21, §36, §44 (hazards), §49, §63, §75,
§84, §85, §86, §87, DD14–DD16, DD26, DD42.

### M4 — Entities, AI, combat
Entity framework and serialization, model/animation system, spawn scheduler with caps, passive and
hostile creature sets, composable AI goals with arbitration, voxel pathfinding with caching, melee
and projectile combat, knockback, breeding, taming, vehicles and mounts, fishing.
Covers: §16, §17, §18, §26, §27, §28, §30, §31, §32, §76, §77, §78, §124, §125, §126, DD09–DD13,
DD43, DD44, DD48.

### M5 — Living world
Fluids (levels, scheduled bounded propagation, interactions), farming and plant growth with random
ticks, bonemeal-like growth interface, fire spread, explosions with exposure sampling, remaining
block shapes (stairs, fences, walls, panes, doors, trapdoors, ladders, rails).
Covers: §04 (remaining shapes), §13, §14, §43, §44, §122, §123, DD22, DD49, DD50.

### M6 — Automation
Signal system (sources, wire, repeaters, comparators, sensors, lamps, clocks, counters, memory),
event-driven propagation with budgets, pistons and movable blocks, dispensers, observers, item
transport (hoppers, filters, chutes), circuit debug overlay, signs/books/banners.
Covers: §15, §42, §79, §80, §81, §82, §83.

### M7 — Structures and settlements
Structure templates and procedural structures, region-grid placement with spacing and bounding
box checks, post-placement processors, loot chests, structure preview command, villages with
points of interest, NPC schedules, professions, trading.
Covers: §23, §38, §39, DD07, DD45–DD47.

### M8 — Dimensions and bosses
Dimension registry, portals with safe destination search and cooldowns, hazardous subterranean
realm, endgame void realm, experimental realm, per-dimension saves, world border, multi-phase
bosses with persisted state, boss test arena.
Covers: §29, §66, §68, §69, §70, §71, §72, DD36–DD39.

### M9 — Progression systems
Enchanting, brewing, advancements and their UI, statistics UI, map and exploration, compass and
waypoints, onboarding tutorial.
Covers: §33, §34, §37, §73, §74, §109, §110, §111, DD41.

### M10 — Multiplayer
WebSocket transport, dedicated headless server and configuration, protocol versioning, snapshots
and delta compression, interest management, movement prediction and reconciliation, packet
validation, rate limits, anti-cheat foundations, chat and typed command system, roles, bans,
allowlist, audit log, LAN/direct connect, adventure mode.
Covers: §59, §60, §61, §62 (adventure), §89, §90, §104, §116, §117, §141–§144, DD29–DD35, DD72–DD75.

### M11 — Presentation and accessibility
Audio manager, dynamic music and ambience, subtitles, particles with pools and budgets, clouds,
shadows, ambient occlusion options, water rendering polish, graphics presets, shader fallback,
third-person and cinematic cameras, controller and touch input, full accessibility pass, every
string localized, controller prompts.
Covers: §45, §46, §47, §48, §53, §54, §107, §108, §118–§123, §127, §138–§140, §146, DD51–DD59.

### M12 — Tooling, QA, release
Developer inspection tools, world editor with undo, structure editor, profiler and dashboard,
backup/export/import, crash recovery, world migrations with fixtures, content completeness
report, fuzz/soak/corruption test suites, release build configuration, packaging, final audit.
Covers: §65, §91–§95, §99–§106, §112–§115, §131–§137, §145, §147, §148, DD61–DD71, DD76–DD81.

## Cross-cutting requirements tracked in every milestone

| Requirement | Mechanism |
| --- | --- |
| Data-driven content (§01, §130, §106) | JSON under `data/`, loaded through validated registries |
| Deterministic generation (§05, §58) | Named RNG streams per stage, `GENERATION_VERSION` stored in world metadata, hash fixtures |
| Authoritative simulation (§59, §60) | All mutations go through `GameServer`; client sends intents only |
| Save safety (§55, §105, DD60) | CRC-framed records, temp-file + atomic rename, previous copy retained on failure |
| Versioning (§57) | Every saved record carries a format version; migrations registered per version step |
| Thread ownership (§92) | Documented in `docs/ARCHITECTURE.md` |
| Testability without the full game (§01) | Core is headless; `npm test` needs no browser |
| Honest status (§148, §150) | `docs/STATUS.md` lists done / partial / not started, with known limitations |
