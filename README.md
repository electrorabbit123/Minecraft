# Loamwright

An original voxel survival sandbox: procedural worlds, building, exploration, and (as milestones land)
survival, creatures, automation, dimensions and multiplayer. All code, world generation, textures and
names are original to this project.

## Run it

Easiest: run `npm install` and `npm run build` once, then double-click `dist/Loamwright.html`.
That single file contains the whole game and runs straight from disk, with no server.
Worlds are saved in the browser's storage for that file.

Or serve the multi-file build:

```
npm run serve        # then open http://127.0.0.1:5173/
```

Controls (rebindable in Settings > Controls): WASD move, mouse look, Space jump (double-tap to fly),
Shift crouch / fly down, Ctrl sprint, left click dig, right click place / use / put on armor, middle click pick block,
1-9 / wheel hotbar, Q drop, F swap hands (the off hand works too), E inventory (with a recipe book) or the creative item list, M map, F5 or V camera (behind, in front),
F8 smooth camera, T chat, / commands (Tab completes, Up brings back earlier lines), F3 debug overlay, F4 performance, F1 hide HUD, Esc pause.

Controllers work too: press a button once the page is open. Left stick moves (click to sprint), right stick looks,
RT digs, LT uses, LB / RB change slot, A jumps, B crouches, X picks a block, Y opens the inventory. All of it can be
changed in Settings > Controls.

Commands: `/time set noon|midnight|<ticks>`, `/time add|freeze|unfreeze|query`, `/tp x y z` (`~` relative), `/tp <player>`,
`/gamemode survival|creative|adventure|spectator [player]`, `/give <item> [count]`, `/clear`, `/kill`, `/heal`, `/xp <n>`,
`/difficulty [peaceful|easy|normal|hard]`, `/effect give <effect> [seconds] [level]` / `/effect clear`,
`/weather clear|rain|thunder [seconds]`, `/summon <creature> [x y z]`, `/fill x1 y1 z1 x2 y2 z2 <block>`,
`/gamerule creatureSpawning|weatherCycle [true|false]`, `/kill creatures`, `/save`, `/seed`, `/help`, `/inspect` (what you look at).

Building tools: look at a block and use `/edit pos1`, then `/edit pos2` at the opposite corner. Then
`/edit set <block>`, `walls <block>`, `replace <from> <to>`, `copy`, `rotate`, `paste`, `undo`, `redo`, `clear`.
Undo also covers `/fill` and `/structure place`. `/structure save <name>` keeps the selection to build again
with `/structure place <name>`; `/structure list` shows all there are.

## Keep your worlds safe

Worlds are backed up once a day when you open them (the last four are kept): Worlds > Manage brings one back
as a copy. Download there saves a world as a file; "Add from file" opens it on another device, and
`npm run server -- --import MyWorld.lwworld` puts it on a server. Clearing the browser's site data deletes
its worlds and their backups, so download the ones you care about.

## Play together

One computer runs the server; everyone else plays in a browser:

```
npm install && npm run build:release
npm run server
```

It prints the addresses to open on the same network (port 7710). In a copy of the game opened from
somewhere else, use "Join a server" on the title screen and type the address. The first start writes
`loamwright-server.json`: world name, seed, mode, difficulty, `maxPlayers`, `pvp`, view distance, port.
Worlds, `access.json` (roles, bans, allowlist) and `audit.log` are kept in `server-data/`.

- There are no accounts. A name belongs to the browser that first joins with it.
- Type commands into the server's window: `role <name> operator` (after they joined once), `list`, `say`,
  `msg`, `kick`, `ban`, `banip`, `pardon`, `role`, `allowlist add|remove <name>`, `allowlist on|off|list`, `stop`.
  Moderators can use `/kick`, `/ban` and `/pardon` in the game; operators can use everything, but nobody
  can act on someone of their own rank or above.
- An invited name nobody has used yet goes to whoever joins with it first.
- Playing over the internet: forward the port, and set `tlsCert` and `tlsKey`, because without a
  certificate nothing is encrypted. A copy of the game opened over https (such as GitHub Pages) can
  only join servers that have one.

## Develop

```
npm run typecheck    # TypeScript, strict
npm test             # headless unit/integration tests (node:test)
npm run validate     # content, texture and localization checks (fails CI on errors)
npm run e2e          # boots the built game in headless Chromium and plays it
npm run genmap -- --seed loam --slice   # world-generation debug maps in test-output/genmap
npm run ci           # all of the above
npm run report       # can everything be obtained? writes docs/CONTENT.md
npm run soak         # long play, sped up: errors, slow ticks, memory
npm run release      # release/Loamwright-<version>.zip: the game and a server to give to others
```

## Why this stack

TypeScript + WebGL2. The simulation core (`src/core`, `blocks`, `world`, `gen`, `physics`, `server`)
has no browser dependency and runs headless in Node for tests and the dedicated server. In the
browser the authoritative server runs in a Web Worker and the page talks to it over the same message
protocol a remote server uses, so single-player exercises the multiplayer boundary. Terrain
generation and meshing run on worker pools. See `docs/PLAN.md` for the milestone plan and
`docs/STATUS.md` for what is actually done.
