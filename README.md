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
1-9 / wheel hotbar, Q drop, E inventory (with a recipe book) or the creative item list, / commands, F3 debug overlay, F1 hide HUD, Esc pause.

Commands: `/time set noon|midnight|<ticks>`, `/time add|freeze|unfreeze|query`, `/tp x y z` (`~` relative),
`/gamemode survival|creative|spectator`, `/give <item> [count]`, `/clear`, `/kill`, `/heal`, `/xp <n>`,
`/difficulty [peaceful|easy|normal|hard]`, `/effect give <effect> [seconds] [level]` / `/effect clear`,
`/weather clear|rain|thunder [seconds]`, `/summon <creature> [x y z]`, `/fill x1 y1 z1 x2 y2 z2 <block>`,
`/gamerule creatureSpawning|weatherCycle [true|false]`, `/kill creatures`, `/save`, `/seed`.

## Develop

```
npm run typecheck    # TypeScript, strict
npm test             # 134 headless unit/integration tests (node:test)
npm run validate     # content, texture and localization checks (fails CI on errors)
npm run e2e          # boots the built game in headless Chromium and plays it
npm run genmap -- --seed loam --slice   # world-generation debug maps in test-output/genmap
npm run ci           # all of the above
```

## Why this stack

TypeScript + WebGL2. The simulation core (`src/core`, `blocks`, `world`, `gen`, `physics`, `server`)
has no browser dependency and runs headless in Node for tests and a future dedicated server. In the
browser the authoritative server runs in a Web Worker and the page talks to it over the same message
protocol a remote server will use, so single-player exercises the multiplayer boundary. Terrain
generation and meshing run on worker pools. See `docs/PLAN.md` for the milestone plan and
`docs/STATUS.md` for what is actually done.
