# Status

Honest record of what has been built and exercised. "Done" means connected end to end and tested.

## M0 Foundation: done
Coordinates/directions, math, seeded RNG streams, simplex/fractal noise and curves, registries with
stable string ids, ordered non-recursive event bus, structured errors, structured logging with
redaction, bounds-checked binary IO, CRC-32, DEFLATE.

## M1 Playable world slice: done except where noted
- Blocks: data-driven definitions (`data/blocks.json`, 51 blocks / 77 states), properties, tags,
  cube / pillar / slab / cross-plant / torch / fluid models, placement and support rules.
- Chunks: paletted bit-packed sections, versioned codec (stable strings on disk, numeric on the wire),
  fuzz-tested decoder, unknown content shown as a marker block (never silently air).
- Generation: climate noise -> density lattice -> caves (cheese + tunnels + entrances) -> aquifers ->
  surface -> ore veins -> cross-chunk trees -> plants. 22 biomes. Golden-hash fixtures, order
  independence, seam and invariant tests. ~3 ms per chunk.
- Lighting: sky + block channels, incremental add/remove, cross-chunk stitching; fuzz-tested equal
  to a full relight.
- Server: authoritative, chunk streaming with explicit states and budgets, validation of every
  message (reach, rate, collision, permissions), typed commands, autosave, graceful shutdown.
- Saves: checksummed framed records, region files, atomic writes (fs temp+rename, IndexedDB
  transactions), world lock, crash detection, quarantine of damaged data, failed-write retry.
- Client: worker meshing with greedy merging and AO, WebGL2 renderer (opaque/cutout/translucent,
  fog, sky with sun/moon/stars, day/night), prediction, procedural original textures, menus,
  settings (video/controls/interface/accessibility), rebinding, localization, HUD, debug overlay.
- Verified by `npm run e2e`: create world, stream, render, jump, fly, move, break, place, block list,
  debug overlay, night, pause, settings, save+quit, reload with edits and position intact.

Known limitations
- Frame rate in this build container is 10-30 fps because it renders on the CPU (SwiftShader);
  it has not yet been measured on real GPU hardware. The 60 fps target is not yet verified.
- No survival yet (health, hunger, inventory, crafting are M2/M3). Build and spectate modes only.
- No clouds, held-item view, audio, particles, or third-person camera yet (M11).
- Stairs, fences, doors and other shaped blocks are M5.

## M2 Items, inventory, crafting: done except where noted
- Items: 95 (block items generated from blocks, plus materials and 26 tools in 5 tiers), tags,
  per-stack durability and names, validated sanitising of every stack from saves or the network.
- Inventory: player inventory (hotbar, storage, armor, off-hand), transactional window ops with
  item-conservation checks (fuzz-tested), click/split/merge/swap/shift/double-click/drop.
- Crafting: shaped (offset and mirrored), shapeless, tags, processing (smelting/smoking/blasting),
  cutting, upgrade (keeps name and wear); startup validation including duplication-loop detection;
  ingredient/output index for search; 2x2 inventory grid and 3x3 workbench.
- Mining: one rule set for break time, harvest tier, tool effectiveness, wear; timed survival
  digging validated by the server; crack overlay on the client.
- Loot tables: pools, weights, alternatives, conditions, functions, simulator; every block covered.
- Dropped items: physics, pickup delay, merging, despawn, entity budget, saved with their chunk,
  restored exactly once, replicated to clients that can see them, rendered as spinning cubes or sprites.
- Containers: chests and furnaces as block entities, spill on break, persistence (chunk format v2
  with migration from v1), furnace ticks only while it has work and resumes after a restart.
- Modes: survival (default), build, spectate; build mode uses the same inventory with a free
  block list. Commands /give and /clear.
- Verified by `npm run e2e:survival` (UI-driven: dig, pick up, craft in inventory and workbench,
  place and open a workbench, keyboard navigation) and `tests/survival.test.ts`.

Known limitations
- Furnaces do not yet show a lit front while burning.
- No recipe book screen yet (the index and search exist; the UI is M9 together with unlocks).
- Smoker/blast-furnace and cutting-station blocks are defined as machine types and recipes but
  have no blocks yet.
- Armor items do not exist yet (armor slots work and are tested empty); they arrive with M3.

## M3-M12: not started
See docs/PLAN.md.
