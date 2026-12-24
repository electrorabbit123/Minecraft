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
- Clouds, the held item, audio, particles and outside cameras came with M11.
- Stairs, fences, doors and other shaped blocks: added in M5.

## M2 Items, inventory, crafting: done except where noted
- Items: 111 (block items generated from blocks, plus materials, 26 tools in 5 tiers and 16
  armor pieces in 4 materials), tags,
  per-stack durability and names, validated sanitising of every stack from saves or the network.
- Inventory: player inventory (hotbar, storage, armor, off-hand), transactional window ops with
  item-conservation checks (fuzz-tested), click/split/merge/swap/shift/double-click/drop, and
  dragging a held stack over slots with the mouse or a finger (left/finger: split evenly, the
  remainder stays held; right: one in each).
- Crafting: shaped (offset and mirrored), shapeless, tags, processing (smelting/smoking/blasting),
  cutting, upgrade (keeps name and wear); startup validation including duplication-loop detection;
  ingredient/output index for search; 2x2 inventory grid and 3x3 workbench; upgrades (e.g.
  azurite to glimmer gear) work on the workbench grid.
- Recipe book: panel beside the inventory, workbench and furnace with search, categories and a
  "can make now" filter; clicking fills the grid from the inventory on the server (shift: as many
  as possible), missing ingredients show as ghosts in the grid.
- Armor: helm, cuirass, greaves and boots in copper, iron, azurite and glimmer, with defense,
  toughness and durability; worn by shift-click, dragging into the armor slots, or right-clicking
  with it in hand; armor bar on the HUD. The damage formula (damageAfterArmor) is in place and
  tested; damage itself arrives with M3.
- Chests are drawn as animated models: the lid swings open on a back hinge while anyone has the
  chest open (all nearby players see it) and shuts when the last viewer closes it; the dark inside
  shows while it is open. Reduced-motion snaps the lid instead of animating.
- Furnaces turn to a lit state while burning: fire in the front texture and light level 13.
- Mining: one rule set for break time, harvest tier, tool effectiveness, wear; timed survival
  digging validated by the server; crack overlay on the client.
- Loot tables: pools, weights, alternatives, conditions, functions, simulator; every block covered.
- Dropped items: physics, pickup delay, merging, despawn, entity budget, saved with their chunk,
  restored exactly once, replicated to clients that can see them, rendered as spinning cubes or sprites.
- Containers: chests and furnaces as block entities, spill on break, persistence (chunk format v2
  with migration from v1), furnace ticks only while it has work and resumes after a restart.
- Modes: survival (default), creative, spectator; creative uses the same inventory with a free
  block list. Commands /give, /clear and /gamemode survival|creative|spectator.
- Verified by `npm run e2e:survival` (UI-driven: dig, pick up, craft in inventory and workbench,
  place and open a workbench, keyboard navigation, recipe book, armor, lit furnace) and
  `tests/survival.test.ts`.

Known limitations
- Every recipe is shown in the recipe book from the start; unlocking recipes by discovery comes
  with progression (M9).
- The smoker and blast furnace blocks came with M12. Worn armor is not drawn on players.

## M3 Survival core: done except where noted
- Vitals: health, food, saturation, exhaustion, air, experience levels (src/survival/vitals.ts, pure
  and unit-tested); natural healing paid for in hunger; starvation by difficulty (easy stops at 10,
  normal at 1, hard kills; peaceful has no hunger and heals on its own).
- One damage pipeline (mode immunity, damage-immunity frames, armor reduction and wear, then
  attribute scaling such as resistance) with sources fall, drown, suffocate, starve, void, poison,
  magma, generic and kill. Ground contact, submersion and magma are worked out by the server.
- Attributes with stable modifier ids (movement speed, mining speed, jump boost, damage taken) and
  status effects with one stacking policy (stronger replaces, same level extends, weaker ignored):
  speed, slowness, haste, mining fatigue, jump boost, resistance, regeneration, poison, hunger,
  water breathing, fire resistance. Effects change client movement and digging and the server's
  checks; shown on the HUD with level and time; saved; /effect give|clear.
- Food: apples, roasted dusk caps, gilded apples (regeneration and resistance, edible when full);
  eating needs the use button held.
- Death drops everything and loses experience; death screen; respawn at your bed if it still
  stands, otherwise the world spawn (with a notice).
- Beds: two-cell block (placing puts down both halves, breaking either removes both with one
  drop); using one sets your respawn point; at night or in a thunderstorm you lie down, and when
  everyone in the world is in bed the night passes and the weather clears.
- Weather as world state: clear, rain, thunder, changing on its own (saved); grey, darker skies,
  rain or snow by biome, lightning flashes; /weather.
- Statistics: play time, distances (walked, sprinted, swum, flown, fallen), jumps, deaths, damage
  taken, food eaten, blocks placed, times slept, plus per-block mined, per-item crafted, placed
  and eaten; shown on a Statistics screen from the pause menu; saved.
- Difficulty per world (create screen, /difficulty); commands /kill, /heal, /xp, /effect, /weather.
- HUD: hearts, food, air, armor, experience bar and level, eating progress, active effects, hurt
  flash; sleep and death screens.
- Not in M3: fire and lava pools as spreading hazards (fire spread and fluid behaviour are M5;
  magma already burns), spawn anchors (they belong with other dimensions), lightning strikes that
  hit the ground (flashes only), creature sources of damage (M4).

## M4 Entities, AI, combat: done
- Creature registry (data/creatures.json): stats, behaviour hints, spawn rules, box models with
  animated parts, loot tables; validated on load.
- Server CreatureSystem: physics (gravity, water bobbing, step-up and jumping, fall damage, birds
  flutter), goal-based behaviour with priority arbitration (panic when hurt, follow a player
  holding food, wander, look at players), navigator over A* voxel paths (jumps one block, drops up
  to three, swims, no corner cutting; bounded search; cached until terrain changes).
- Passive animals: mossback, bristlehog, dunfowl; spawn in daylight on suitable ground and biomes
  near players up to a cap; saved with their chunk and restored exactly once.
- Melee combat: click a creature (it takes precedence over blocks within reach); damage from the
  held weapon, reduced when swinging before it recovers; knockback; tool wear; loot (meat, hide,
  feathers) and experience; statistics.
- Client: creatures drawn from their models with walk cycles, flapping wings, head bob, red hurt
  flash and a tip-over death animation; positions blended between server updates.
- Food from animals: raw and cooked flank, hock and fowl (raw fowl can cause hunger).
- Commands: /summon, /fill, /gamerule creatureSpawning|weatherCycle, /kill creatures.
- Hostile creatures: gloomwalker (melee, burns in sunlight), thornslinger (keeps its distance and
  shoots thorns, burns in sunlight), cave skitter (fast six-legged melee crawler). They spawn only
  where it is dark (block light, and sky light by day, at most 7) at night on the surface or in caves,
  up to a cap; they despawn when far from players; Peaceful removes them.
- Hostile behaviour: target the nearest survival player they can see, remember them, chase with
  paths, attack in reach with a cooldown and an arm swing; ranged ones keep range, back off when
  crowded and lead their shots for the drop.
- Damage to players goes through the same pipeline (armor applies, difficulty scales it: easy 0.6,
  normal 1, hard 1.5) with knockback; death messages name the creature; hostiles nearby stop sleep.
- Projectiles: server-simulated thorns and arrows with gravity and drag, stick in blocks, hit
  players or creatures along their path; shown on clients.
- Shortbow and thorn arrows: hold to draw (power grows over a second, shown on the meter), release
  to fire; uses arrows and wears the bow; drops from hostiles (thorns, silk, gloom flesh).
- Breeding: feed two adults of a kind their food; they find each other and a baby appears (smaller,
  follows adults, grows up in ten minutes, faster when fed); parents rest before breeding again;
  experience for the breeder.
- Taming: emberfox (meat) and mossback (apples) can be tamed by feeding, with a chance per try.
  Tamed emberfoxes follow their owner (catching up if left far behind) and fight creatures that
  hurt their owner or that the owner attacks. Tamed creatures are saved with their owner.
- Riding: right click a tamed mossback with an empty hand to ride; it goes where you look and
  move; jump to hop; crouch to get off.
- Raft: crafted from planks, put down on water (or ground), floats, paddles fast on water and
  crawls on land; break it to get it back.
- Fishing: craft a pole (sticks and silk), cast into water, wait for the float to dip, reel in for
  fish (minnow, glintfin), junk or treasure; experience and statistics; the pole wears.
- Known issue: the browser tests fail about 1 run in 6 on this machine's software renderer
  (slow frames); the step that fails varies and passes on rerun.

## Graphics pass (original blocky style)
- Pixel-art HUD icons drawn from small character maps at start-up (hearts, food, air, armor:
  full, half and empty), shown crisp with nearest-neighbour scaling.
- Chunky bevelled stone panels, raised buttons that light up and sink, sunken square slots, a
  hard-framed hotbar selection, tooltips, notices and fields in the same style; a tiled soil
  background behind the title menus. All scoped so high-contrast mode keeps its plain styling.

## M5 Living world: done except where noted
- Fluids follow the classic block-game rules: sources (level 0) and flowing levels 1-7 for water
  (magma 1-3, slower ticks); flowing cells re-derive their level from feeders and dry up when cut
  off; a cell between two water sources over solid ground becomes a source; fluid falls first and
  a falling column spreads at full strength where it lands; flowing fluid over more of itself
  does not spread sideways; sideways flow heads for the nearest drop within 4 blocks (2 for magma)
  and only spreads evenly when there is none in reach. Work is scheduled and budgeted, so
  untouched oceans cost nothing.
- Water breaks plants and torches (dropping them); water reaching magma hardens it (source to
  scorchstone, flowing to cobble), magma falling onto water makes stone, and magma never creeps
  into water sideways.
- Currents: flowing water pushes players, dropped items (which now float) and creatures toward
  lower water and over edges; magma pushes only faintly.
- Fluid surfaces slope: each top corner averages the cells that share it.
- Buckets: scoop sources, pour them out.
- Random block ticks: three random cells per non-empty section per tick, in chunks within four
  chunks of a player.
- Farming: a hoe tills dirt or grass into farmland (moist within four blocks of water, back to dirt
  when dry and unplanted or covered, trampled by landing on it from a fall). Grain (seeds from
  grass tufts) and sweetroot (rarely from ferns) grow through eight stages with enough light,
  twice as fast on moist farmland; ripe grain gives grain and extra seeds, ripe sweetroot several
  roots. Bread from three grain.
- Saplings grow into trees of their kind (round, cone or tall) when there is room. Grass spreads to
  lit dirt beside it and dies under solid blocks.
- Compost (from three plant items) advances crops two to four stages, may grow a sapling at once,
  and sprouts grass and flowers around a grass block.
- /fill accepts block states, e.g. grain_crop[age=7].
- Fire: a scheduled block that needs a solid floor or fuel beside it, burns flammable neighbours
  away (plants and beds at once, leaves quickly, planks steadily, logs slowly), spreads to empty
  cells beside fuel (more upward), dies out when old with nothing to burn, and goes out in the
  rain. Lit with a firestriker (flint and iron); magma sometimes lights flammables near it.
- Burning: players and creatures in fire or magma catch fire and take damage once a second until
  water or rain puts it out (fire resistance protects); creatures of the dark catch fire in
  sunlight. The screen shows flames while you burn.
- Explosions: rays sampled in every direction lose strength with distance and block resistance,
  so hard blocks shelter what is behind them; bodies are hurt and pushed by how much of them the
  blast can see, falling off with distance. Destroyed blocks drop less the bigger the blast.
- Blast keg (planks and blast powder): a firestriker, fire or another blast primes it; it falls
  as a flashing body and explodes after its fuse. Nearby blasts shake the camera.
- Block shapes:
  - Stairs (cobble, stone brick, alder) face the way you look when placed; click high on a side or
    under a ceiling for upside-down ones. They are walked up without jumping.
  - Fences and walls join each other and solid blocks; you bump into them 1.5 blocks high, so
    they cannot be jumped, though the outline is one block. Glass panes join panes, walls and solid
    blocks. Connections update whenever anything beside them changes, however it changed.
  - Doors take two cells, open and close both halves with right click, put the hinge on the side
    away from a door already beside them (so pairs open outward), break together and drop once.
    Trapdoors sit high or low and swing up when opened.
  - Ladders go on the side of a block and fall when it goes; walking into one climbs it and
    crouching holds you still.
  - Rails need ground under them and pick their shape from the rails around them: straight,
    curved at a corner, or sloping up to a rail one block higher.
  - Rail cart (five iron): set it on a rail and ride it. It runs along the track keeping its speed
    through curves, rolls back down slopes, coasts to a stop, and the rider pushes it the way
    they look. It stops against a solid block.
- Corner stairs: a stair whose back meets the side of another stair becomes an outer corner,
  one whose front meets it an inner corner.
- Chest cart (chest and cart): rides the rails like a cart; using it opens 27 slots of storage,
  which are saved with it and spill out when it is broken.
- Empty carts and rafts are shoved along by players walking into them.
- Sounds: a small synthesized sound set (no audio files) heard by distance and side, with a
  volume setting. So far doors, trapdoors and the switches and pistons of M6 use it; the full
  audio pass is M11.

## M6 Automation: done
- Signals: power levels 0..15 carried by copper wire (six per copper ingot), losing a level per
  cell; a wire network takes its levels only from the strongest inputs touching it, so it cannot
  feed itself. Wire joins wire, climbs the faces of blocks onto wire above and drops over edges.
  A straight line powers what it runs into, not what is beside it.
- Solid blocks pass power on: strongly from a part fixed to them (lever on it, torch under it,
  plate on it, relay into it), which also drives wire beside them; weakly from wire pointing into
  them, which works lamps and doors beside them but not more wire.
- Sources: lever, stone and alder buttons (stone 1 s, wood 1.5 s), stone and alder pressure plates
  (players, creatures and dropped items), signal torch, signal block, timer (a pulse every 0.5-4 s,
  set by right click, paused by power), sun sensor (daylight; right click to invert), detector rail.
- Parts: signal torches invert their block's power after a moment and burn out for 8 s if made to
  flicker too fast; relays repeat at full strength forward after 1-4 steps (right click), and lock
  from the side; comparators compare or subtract (right click) their side input from their rear
  input, and read how full a chest or furnace behind them is; latches flip on each new pulse.
- Things powered: signal lamps (light 15), doors and trapdoors (open while powered), blast kegs
  (primed), boost rails (speed carts up when powered, brake them when not, kick a cart off a
  wall; power runs along up to 8 boost rails), trip rails (put a rider off).
- Work is event-driven and budgeted per tick; clocks and sensors restart when their chunk loads.
- Pistons and sticky pistons (six ways; they face the player): push up to 12 blocks, crush plants,
  torches, fluids and other bodiless things (they drop), refuse unbreakable blocks, storage,
  doors and beds, carry players, creatures and dropped items along, and sticky ones pull the
  block in front back. Breaking a head pulls its piston in; breaking a piston takes its head.
- Observers watch the block in front and give a two-tick pulse out of their back when it changes.
- Dispensers (9 slots) act once per signal: shoot arrows, pour a full bucket and keep the empty
  one, scoop a source with an empty bucket, prime blast kegs, use compost, light fires, set carts
  on rails, and throw anything else. Droppers throw items or hand them to a container in front.
- Item transport: hoppers (5 slots) move one item every 8 ticks out of their spout into any
  storage (chests, machines, other hoppers, chest carts; furnaces take ore from above and fuel
  from the side, and give up only their output below), pull from storage above and pick up items
  in their bowl. Power locks them. Filters only take the item kind in their first slot (which
  stays as the pattern). Chutes pass items straight down every 2 ticks and drop them out of an
  open bottom. Comparators read all of these.
- Signs: standing or on a wall; placing or right-clicking one opens a four-line editor. The text
  is drawn on the sign, saved with it and seen by everyone.
- Books: a notebook (hide, feather and coal) opens a page editor (up to 50 pages); signing it with
  a title makes a signed book with the writer as author, which can only be read.
- Dyes (12 colours from flowers, clays, coal and mixing) and banners (silk and a stick): a dye on
  a plain banner sets its colour; dyes laid out in one of 19 patterns around a banner on a
  workbench add a layer (up to 6). Banners keep their design when placed and broken.
- Signs and banners are drawn through a separate decal texture: each gets its own painted image,
  reused for the nearest 128.
- Circuit overlay (F6, rebindable): labels nearby wire, switches, relays, comparators, lamps,
  pistons and locked hoppers with their power level or state.
- Pistons slide what they move: clients draw the moving blocks gliding into place over 120 ms
  (the real blocks land when the slide ends; off with reduced motion).
- Designed banners show their colours and pattern on the inventory icon, and list their layers
  in the tooltip; signed books show title and author.
- Sign text colour: right-click a sign with a dye to colour its writing (saved with the sign).

- Eating, as in the classic game: hold use with food to eat it (1.6 s); you creep along at a fifth
  of walking speed and cannot sprint (drawing a bow too); the food is raised in view and bobs with
  each bite, crumbs fly in its colours, and players nearby hear munching and a burp at the end.
  Keep holding to eat the next one straight away. You cannot eat on a full stomach (except
  gilded apples).
- Controls: double-tapping forward (W by default; within 350 ms) sprints until forward is released or you
  crouch; the sprint key (Left Ctrl) still works.

## M7 Structures and settlements: done
- Slice A (done): structure templates (data/structures.json: layers of characters, a palette,
  chests with loot tables, how deep they sit, a foundation block, and processors for decay,
  weathering swaps and local materials by biome), rotated with their blocks (facing, axis,
  mounts). Placement on a region grid per structure set (spacing, separation, chance, biomes,
  maximum slope, buried or not), with higher-priority sets winning bounding-box clashes; all of
  it a pure function of seed and terrain noise, so chunks agree at their borders in any order.
  Structures clear trees out of their footprint and fill foundations down to the ground.
- Structures so far: overgrown ruins (temperate, cold, wet, warm), watchtowers with a ladder to a
  lookout (temperate, cold, mountains; fir in the cold), sandstone wells (dry, warm), buried
  caches deep underground (most land). Each has a chest whose loot is rolled when its chunk first
  loads.
- /structure locate <set or template>, /structure place <template> [x y z] (faces you), and
  /structure preview <template> [x y z] (outlines the space for 10 s without building).
- Slice B (done): villages. A plaza with a well, a bell and lamp posts; gravel (sandstone in dry
  biomes) roads running out from it until water or a cliff; houses for a farmer, smith, scribe
  and fletcher, farm plots and lamp posts beside the roads. Houses face the road, keep their
  front yard clear, and sit level with it on cobble foundations; roads are cut through banks
  of earth. Villages need at least two houses and follow local materials (fir, palebark,
  sandstone).
- Villagers: one per house plus one at the plaza. Each claims its own bed and its trade's
  workstation (potting bench, smithing anvil, writing desk, fletching bench); a villager with
  no trade takes up any free workstation nearby. Their day: work at the bench in the morning
  (farmers harvest and replant ripe crops nearby), gather by the bell in the afternoon, go home
  at dusk and sleep in bed (lying down) until dawn. They open and close doors, try another side
  of a bench or bed they cannot reach, and are saved with their trade, home and level.
  Ringing the bell plays it for everyone near.
- Slice C (done): trading. Use a villager to open its trade window: offers on the left (price,
  optional second price, goods; sold-out offers greyed), payment slots, result. Choosing an
  offer moves its price from your inventory into the payment slots; taking the result (or
  shift-taking for as many as you can pay for) makes the trade. Currency is azurite. Offers
  come from data/trades.json (5 levels per trade); villagers start with two novice offers,
  gain experience from each trade and add up to two offers per new level (novice, apprentice,
  journeyman, expert, master; shown with an experience bar). Every offer has limited uses and
  restocks when the villager next works at its bench. Trading gives you a little experience
  and counts toward the "Trades" statistic.
- /structure place village [x y z] builds a village on the nearest ground that fits.
- Creatures now jump high enough to climb one-block steps, and pathfinding no longer plans a
  drop through a gap too low to fit.
- Generation version 4 (existing worlds keep their terrain; new chunks may have villages).

## Phones and tablets
- Touch devices are detected automatically (or forced with ?touch=1 / ?touch=0) and get on-screen
  controls: a movement stick (push it all the way to sprint), drag anywhere to look, buttons to
  mine (hold), use or place, jump (double-tap to fly in creative) and crouch (toggles), plus
  pause, inventory and full screen (which also asks for landscape). Hotbar slots are tapped.
- First run on a phone uses a lighter render distance (5) and resolution (75%).
- Menus fit short landscape screens; inventory windows have a close button.
- Tested in an emulated phone (tools/e2e-mobile.ts, part of `npm run ci`); not yet on real
  hardware.

## M8 Dimensions and bosses: done
- Slice A (done): several dimensions at once. Each dimension has its own world, chunk loading,
  saves (dim/<id>/ in the world store) and everything that lives in it (creatures, items,
  fluids, fire, signals, machines, block entities); the server ticks each in turn, and one with
  nobody in it only saves and unloads. Players are saved with the dimension they are in.
- Dimension registry (data/dimensions.json): generator and its options, gravity, coordinate
  scale, sky (a sun and moon, or one fixed light with stars), weather, day length, build limits,
  default border, which creature categories spawn, whether beds work there, and the arrival
  platform block. Content is checked at load; generators register by name (overworld, islands).
- Three dimensions only (by request): the overworld, the Cinderdeep and the Stillvoid. The
  experimental Driftlands realm was removed (deviation from spec section 70, which asks for an
  experimental realm in development builds); the islands generator it proved is used by the Stillvoid.
- /dimension (list) and /dimension <id> [x y z] (operators). Without coordinates the position is
  mapped by the two dimensions' coordinate scales. Arrival: where asked if free, else the nearest
  safe spot, else a small platform (never inside terrain); a cooldown is set for portals.
- World border per dimension: /worldborder [set <radius> | center <x> <z> | reset]. Saved with
  the world. Movement, teleports, building, chunk generation, creatures and dropped items all
  stay inside; a player left outside (the border moved) is put back in. Drawn as a glowing grid
  when you are within 24 blocks of it. Coordinates are capped at 8,000,000 blocks.
- Deviation: every dimension has the same stored height as the overworld (-64..191); a realm's
  playable height comes from its build limits. This keeps one column layout for clients.
- Slices B and C (done):
  - The Cinderdeep (nether-like): caverns between an unbreakable deepbed floor and ceiling, a
    magma sea, three regions (ember wastes, ash grove, scorched spires), ember ore, emberstalks,
    hanging emberlights, Ember Keeps with loot (Cinder Sigil), Cinder Crawlers and Ash Wisps.
    One block there is eight in the overworld.
  - Portals: a scorchstone frame lit with a firestriker fills with rift; standing in it carries
    you across, reusing a nearby lit portal or building one at a safe site (or on a platform);
    a cooldown and step-out lock stop bouncing; breaking the frame puts the rift out.
  - The Stillvoid (end-like): floating islands under a starry sky, a central island with the
    boss arena, Starshard ore, Void Spires with loot, Void Skulkers. Reached through a ring of
    12 Gate Frames woken by a Void Key (Cinder Sigil + ember shards + glimmer shard).
  - The Shardwarden: three phases (shard volleys; a crystal shield on four pillars plus ground
    slams; enraged with summoned sentinels), every attack telegraphed with outlines and sound,
    a boss bar, state saved mid-fight, loot (Warden Core, star shards) and a gate home when it
    falls. /boss arena|spawn <boss> [phase]|clear|state is the test arena.
  - Rewards: Starglass (glowing glass) and the Drift Charm (slow falling in the off hand).

## M9 Progression systems: done
- The spec PDFs were lost with an earlier container; M9 follows the summary in docs/PLAN.md.
- Slice A (done): 24 advancements (data/advancements.json), worked out from the saved statistics,
  so they need no save data and old worlds get credit. Announced once, listed under Pause >
  Advancements. The first eight are the tutorial: the next goal is shown at the top of the HUD in
  survival (Settings > Interface > Show tutorial goals). The statistics screen came with M3.
- Slice B (done): enchanting as runes. A Rune Table (scorchstone, azurite, a notebook) lists every
  rune that fits the item on it, priced in experience levels and gold; no hidden randomness. Nine
  runes (src/items/runes.ts): Swift, Enduring, Keen, Searing, Bounty, Gentle, Warding, Featherstep,
  Force; at most three different ones per item. Kept through upgrades and saves. There are no rune
  books and no way to take a rune off.
- Slice C (done): brewing. Flasks (glass) fill at water; a Kettle (src/machines/brewing.ts, sharing the
  furnace stepper) turns up to three flasks per ingredient: water, then a kindled base (ember shard,
  so the Cinderdeep comes first), then one of eight effects, then stronger or longer. The window
  lists every ingredient. Hoppers feed it like a furnace. There are no thrown brews.
- Slice D (done): map (M, the pause menu, or the touch button) drawn from every chunk received
  (src/client/worldMap.ts), kept per world and dimension; in the Cinderdeep it shows the floor near
  the player's height. Up to 50 named waypoints. A carried compass shows a heading strip with the
  world start and waypoints. Map and waypoints are stored by the browser beside the world, not by
  the server.

## M10 Multiplayer: done
- Slice A: dedicated Node server (`npm run server`) over WebSocket, which also serves the game; join by
  address; names owned by a per-server secret; player cap, frame, hello and per-address limits; saves on exit.
- Slice B: players see each other (sent as creatures with ids below zero, within 100 blocks) with names,
  held items, crouching, sleeping, hits and deaths; player-versus-player damage behind `pvp`. Each move
  acknowledges the server's last position message, so a correction is not corrected again. Movement
  has a budget that refills with time, and hovering on foot is caught.
- Slice C: chat, whispers, join and leave notices, `/list /msg /say /kick /ban /banip /pardon /role
  /allowlist /help`, the same commands on the server's console, chat rate limit, audit log file (5 MB,
  one older file kept; whispers are not logged).
- Slice D: adventure mode (survival without digging, building, buckets or tools used on blocks);
  `/gamemode <mode> [player]`, `/tp <player>`.
- Limits: browsers cannot search a network, so servers are joined by address. Players all look alike,
  and their armor is not drawn. Speed is judged horizontally only; climbing and falling are not.

## M11 Presentation and accessibility: done
- Slice A: sounds for blocks (by material), creatures, movement, weather and machines; steady and
  occasional background sounds by place, hour and weather; music composed while playing, by mood;
  four volumes; captions with direction. Everything is synthesized: there are no audio files.
- Slice B: a particle pool with a budget; clouds; sun shadows (one 2048 shadow map, 60 blocks around)
  or soft blobs; water reflections; ambient occlusion switch; quality presets; a fallback to the basic
  terrain shader where the full one does not compile; the held item and arm; cameras behind and in
  front; a smooth camera.
- Slice C: controllers in the game and in every menu, with rebinding, prompts (Xbox or PlayStation
  names) and vibration; color vision help, no-flashes, toggle to dig, jumping by itself; first run
  follows the system's reduced-motion and contrast preferences.
- Menus restyled after shadcn/ui, ported to plain DOM and CSS (its components need React). The command
  line suggests commands and arguments from a list the server sends (protocol 9).
- Limits: typing with a controller needs a keyboard (or the console's own). Only English texts exist.
  Your own shadow is not cast in first person.

## M12 Tooling, QA, release: done (version 1.0.0)
- Worlds: `.lwworld` files (download, add from file, `--import` on a server), automatic backups, restore as
  a copy; a graphics failure saves the world and reloads the page; `tests/fixtures/world-format-1.lwworld`
  stands for existing players' worlds and must keep opening.
- Building tools: `/edit` with undo and redo (chests keep their contents), `/structure save`.
- Developer tools: F4 dashboard (frame graph, time per system), `/inspect`, `npm run report`
  (docs/CONTENT.md; a test fails if anything becomes unobtainable), `npm run soak`.
- Tests: random client messages, commands, frames, settings and damaged saves (`FUZZ_SEED` picks another run).
- Release: `npm run release` packs the game and a one-file server that needs only Node.js.
- The audit found and fixed: slate and dry shrub could not be collected; smoker and blast furnace had
  recipes but no blocks; paths broke on Windows and in folders with spaces.
- Not done: worlds are backed up whole, in memory; undo covers the edited blocks, not water that has
  flowed since.

## Version 1.1.0
- Water sheets meet everywhere: every wave repeats exactly once per 64 blocks (positions reach the shader modulo 64).
  Merged faces grow by a fraction of a pixel, which closes the pinholes between them.
- F5 changes the view. Torches lean out from walls. F3 shows the real tick rate (20 a second).
- Rain: slanted translucent streaks, rings where drops land, haze, ground that gets wet and dries. Shade is bluish,
  sunlight warm; real shadows are the default on computers (settings saved with the old default move up).
- Off hand: F swaps hands, and its item is used when the main one has no use. Shields stop hits from the front. A
  torch in either hand lights the surroundings (only for the one holding it).
- Players show their armor, shield and skin (six colours); the inventory shows the player.
- Front page with a turning panorama, taken in the game (seed "lakes"; assets/panorama-*.jpg). Protocol 11.
- Not done: skins from picture files; moving slower behind a shield.
See docs/PLAN.md.
