/**
 * End-to-end gameplay test in a real browser (headless Chromium via Playwright).
 *
 *   node tools/e2e.ts [--shots test-output/e2e] [--keep]
 *
 * Boots the built game, creates a world from a fixed seed, waits for real terrain to be visible,
 * walks, removes and places blocks, quits (saving), reopens the world and checks that the edits
 * and the player position persisted. Fails on any page error or console error.
 */
import { fileURLToPath } from 'node:url';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { startServer } from './serve.ts';
import { decodePng } from './png.ts';

interface Page {
  goto(url: string): Promise<unknown>;
  on(event: string, fn: (arg: { type(): string; text(): string; message?: string }) => void): void;
  click(selector: string): Promise<void>;
  fill(selector: string, value: string): Promise<void>;
  selectOption(selector: string, value: string): Promise<unknown>;
  waitForSelector(selector: string, opts?: { timeout?: number; state?: string }): Promise<unknown>;
  waitForFunction(fn: string, arg?: unknown, opts?: { timeout?: number }): Promise<unknown>;
  evaluate<T>(fn: string): Promise<T>;
  screenshot(opts: { path?: string }): Promise<Uint8Array>;
  keyboard: { down(key: string): Promise<void>; up(key: string): Promise<void>; press(key: string): Promise<void> };
  mouse: { move(x: number, y: number): Promise<void>; down(opts?: { button?: string }): Promise<void>; up(opts?: { button?: string }): Promise<void> };
  waitForTimeout(ms: number): Promise<void>;
}

const require = createRequire(import.meta.url);
const { chromium } = require('playwright') as {
  chromium: { launch(opts: { args: string[] }): Promise<{ newPage(opts: unknown): Promise<Page>; close(): Promise<void> }> };
};

const argv = process.argv.slice(2);
const shots = argv.includes('--shots') ? argv[argv.indexOf('--shots') + 1]! : 'test-output/e2e';
mkdirSync(shots, { recursive: true });

const PORT = 5199;
// --file runs the single-file build straight from disk (file://), with no web server involved.
const FILE_MODE = argv.includes('--file');
const PAGE_URL = FILE_MODE ? `file://${fileURLToPath(new URL('../dist/Loamwright.html', import.meta.url))}` : `http://127.0.0.1:${PORT}/`;
const failures: string[] = [];
const check = (ok: boolean, what: string): void => {
  console.log(`${ok ? '  ok  ' : ' FAIL '} ${what}`);
  if (!ok) failures.push(what);
};

/** Fraction of pixels that differ noticeably from the top-left pixel: 0 means a blank frame. */
const imageVariety = (png: Uint8Array): { variety: number; colours: number } => {
  const { width, height, rgba } = decodePng(png);
  const seen = new Set<number>();
  let different = 0;
  let total = 0;
  for (let y = 0; y < height; y += 4) {
    for (let x = 0; x < width; x += 4) {
      const i = (y * width + x) * 4;
      seen.add(((rgba[i]! >> 3) << 10) | ((rgba[i + 1]! >> 3) << 5) | (rgba[i + 2]! >> 3));
      if (Math.abs(rgba[i]! - rgba[0]!) + Math.abs(rgba[i + 1]! - rgba[1]!) + Math.abs(rgba[i + 2]! - rgba[2]!) > 24) different++;
      total++;
    }
  }
  return { variety: different / total, colours: seen.size };
};

const server = await startServer(PORT);
const browser = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
const page = await browser.newPage({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1 });
const consoleErrors: string[] = [];
const rejections: string[] = [];
page.on('console', (m) => {
  if (m.type() === 'error') consoleErrors.push(m.text());
  if (m.text().includes('Rejected client action')) rejections.push(m.text().slice(0, 300));
});
page.on('pageerror', (e) => consoleErrors.push(`pageerror: ${e.message ?? String(e)}`));

const game = 'window.__lw.game';
const state = (): Promise<{ x: number; y: number; z: number; fps: number; chunks: number; sections: number; tris: number; draws: number; biome: string; meshQueue: number; target: string; tickMs: number }> =>
  page.evaluate(`(() => { const d = ${game}.debugInfo(); return { x: d.x, y: d.y, z: d.z, fps: d.fps, chunks: d.chunksLoaded, sections: d.render.sectionsVisible, tris: d.render.triangles, draws: d.render.drawCalls, biome: d.biome, meshQueue: d.meshQueue, target: d.target, tickMs: d.server ? d.server.tickMs : -1 }; })()`);
const waitReady = (): Promise<unknown> => page.waitForFunction(`window.__lw && ${game} && ${game}.isReady`, undefined, { timeout: 180_000 });
const look = (yaw: number, pitch: number): Promise<void> => page.evaluate(`(() => { ${game}.body.yaw = ${yaw}; ${game}.body.pitch = ${pitch}; })()`);

try {
  /* ---- title ---- */
  await page.goto(PAGE_URL);
  await page.waitForSelector('#btn-worlds', { timeout: 30_000 });
  // This machine renders on the CPU. A short view distance keeps frame times realistic so that
  // input timing (double taps, short clicks) behaves as it does on real hardware.
  await page.evaluate(`localStorage.setItem('loamwright.settings', JSON.stringify({ renderDistance: 4 }))`);
  await page.goto(PAGE_URL);
  await page.waitForSelector('#btn-worlds', { timeout: 30_000 });
  await page.screenshot({ path: `${shots}/01-title.png` });
  check(true, 'title screen is shown');

  /* ---- create a world ---- */
  await page.click('#btn-worlds');
  await page.waitForSelector('#btn-new-world');
  await page.click('#btn-new-world');
  await page.fill('#world-name', 'E2E World');
  await page.fill('#world-seed', 'e2e-fixed-seed');
  await page.selectOption('#world-mode', 'build');
  const t0 = Date.now();
  await page.click('#btn-create');
  await page.waitForSelector('.screen-loading', { timeout: 10_000 });
  await page.screenshot({ path: `${shots}/02-loading.png` });
  await waitReady();
  const loadMs = Date.now() - t0;
  check(true, `world created and ready in ${(loadMs / 1000).toFixed(1)} s`);

  // Let streaming settle, then look at what is on screen.
  await page.waitForFunction(`${game}.debugInfo().meshQueue === 0 && ${game}.debugInfo().chunksLoaded >= 80`, undefined, { timeout: 120_000 });
  await look(0.6, -0.25);
  await page.waitForTimeout(800);
  const s1 = await state();
  const shot1 = await page.screenshot({ path: `${shots}/03-world.png` });
  const v1 = imageVariety(shot1);
  console.log(`      position ${s1.x.toFixed(1)}, ${s1.y.toFixed(1)}, ${s1.z.toFixed(1)}  biome ${s1.biome}  ${s1.chunks} chunks  ${s1.sections} sections visible  ${(s1.tris / 1000).toFixed(1)}k triangles  ${s1.draws} draw calls  ${s1.fps.toFixed(0)} fps (software GL)  server tick ${s1.tickMs.toFixed(2)} ms`);
  check(s1.chunks >= 80, `chunks streamed to the client (${s1.chunks})`);
  check(s1.sections > 10 && s1.tris > 2000, `terrain is being drawn (${s1.sections} sections, ${s1.tris} triangles)`);
  check(v1.variety > 0.2 && v1.colours > 40, `the frame is a real image, not a blank or flat colour (variety ${v1.variety.toFixed(2)}, ${v1.colours} colours)`);
  check(await page.evaluate<boolean>(`${game}.bodyIsFree()`), 'the player is not inside a block');
  check(s1.tickMs >= 0 && s1.tickMs < 25, `server tick time within budget (${s1.tickMs.toFixed(2)} ms of 50)`);

  /* ---- movement ---- */
  const body = (): Promise<{ y: number; flying: boolean; onGround: boolean; state: string }> =>
    page.evaluate(`(() => { const b = ${game}.body; return { y: b.y, flying: b.flying, onGround: b.onGround, state: ${game}.debugInfo().moveState }; })()`);
  const b0 = await body();
  check(!b0.flying && b0.onGround, `a new player starts standing on the ground (state "${b0.state}")`);

  // A single jump rises about 1.25 blocks and comes back down (needs headroom; forests may not have it).
  const headroom = await page.evaluate<boolean>(`(() => { const g = ${game}, b = g.body; for (let dy = 2; dy <= 4; dy++) for (const ox of [-0.3, 0.3]) for (const oz of [-0.3, 0.3]) if (g.world.getState(Math.floor(b.x + ox), Math.floor(b.y) + dy, Math.floor(b.z + oz)) !== 0) return false; return true; })()`);
  if (headroom) {
    // Sample the height inside the page so the measurement does not depend on automation latency.
    await page.evaluate(`(() => { window.__apex = -1e9; window.__apexTimer = setInterval(() => { window.__apex = Math.max(window.__apex, ${game}.body.y); }, 4); })()`);
    await page.keyboard.down('Space');
    await page.waitForTimeout(120);
    await page.keyboard.up('Space');
    await page.waitForTimeout(1300);
    const apex = await page.evaluate<number>(`(() => { clearInterval(window.__apexTimer); return window.__apex; })()`);
    const landed = await body();
    check(apex - b0.y > 1.1 && apex - b0.y < 1.3, `a jump rises about 1.25 blocks (${(apex - b0.y).toFixed(2)})`);
    check(Math.abs(landed.y - b0.y) < 0.01 && landed.onGround, 'and lands back where it started');
  } else console.log('      (single-jump check skipped: no headroom at this spawn)');

  // Double-tap jump to fly, then rise well above the trees.
  // The window is widened here because automation can put a pair further apart than a person would.
  await page.evaluate(`window.__lw.app.input.options.doubleTapMs = 2000`);
  // Automation delivers key events on frame boundaries; on a slow software renderer a pair can
  // land further apart than a person's double tap, so allow a few attempts.
  for (let attempt = 0; attempt < 4 && !(await page.evaluate<boolean>(`${game}.body.flying`)); attempt++) {
    await page.waitForFunction(`${game}.body.onGround`, undefined, { timeout: 5_000 }).catch(() => {});
    await page.keyboard.press('Space');
    await page.keyboard.down('Space');
    await page.waitForFunction(`${game}.body.flying`, undefined, { timeout: 2_000 }).catch(() => {});
    if (!(await page.evaluate<boolean>(`${game}.body.flying`))) await page.keyboard.up('Space');
  }
  await page.waitForFunction(`${game}.body.flying`, undefined, { timeout: 10_000 });
  await page.waitForTimeout(600);
  await page.keyboard.up('Space');
  const b2 = await body();
  check(b2.flying && b2.state === 'flying' && b2.y > b0.y, `double-tap jump enabled flight (state "${b2.state}")`);
  // Trees may be overhead, so go to open sky with a relative teleport (also exercises the command path).
  await page.evaluate(`${game}.sendCommand('/tp ~ ~40 ~')`);
  await page.waitForFunction(`${game}.body.y > ${b0.y + 30}`, undefined, { timeout: 20_000 });
  await page.waitForTimeout(600);
  const s2 = await state();
  check((await body()).flying, 'still flying after the teleport (no fall)');

  // Fly forward in open air.
  await look(0, 0);
  await page.keyboard.down('KeyW');
  await page.waitForTimeout(1500);
  await page.keyboard.up('KeyW');
  await page.waitForTimeout(500);
  const s3 = await state();
  const moved = Math.hypot(s3.x - s2.x, s3.z - s2.z);
  check(moved > 4 && s3.z < s2.z - 4 && Math.abs(s3.x - s2.x) < 0.5, `moving forward while facing north travels north (${moved.toFixed(2)} blocks)`);
  const hover = await body();
  await page.waitForTimeout(600);
  check(Math.abs((await body()).y - hover.y) < 0.05, 'hovers in place without input');
  await look(2.2, -0.45);
  await page.waitForFunction(`${game}.debugInfo().meshQueue === 0`, undefined, { timeout: 60_000 });
  await page.waitForTimeout(500);
  const shotFly = await page.screenshot({ path: `${shots}/04-flying.png` });
  check(imageVariety(shotFly).colours > 60, 'the view from above shows varied terrain');

  // Animals wandering in front of the camera would (rightly) take the clicks meant for blocks.
  await page.evaluate(`${game}.sendCommand('/gamerule creatureSpawning false')`);
  await page.evaluate(`${game}.sendCommand('/kill creatures')`);
  await page.waitForFunction(`${game}.creatures.size === 0 || [...${game}.creatures.values()].every((c) => c.dyingAt !== null)`, undefined, { timeout: 10_000 }).catch(() => {});

  /* ---- block interaction ---- */
  // On flat ground, so the aim does not depend on the terrain; looking at a block ahead, not
  // underfoot: a block cannot be placed where the player is standing.
  const flat = await page.evaluate<{ x: number; y: number; z: number }>(`(() => { const b = ${game}.body; return { x: Math.floor(b.x), y: Math.floor(b.y), z: Math.floor(b.z) }; })()`);
  await page.evaluate(`${game}.sendCommand('/fill ${flat.x - 6} ${flat.y - 1} ${flat.z - 6} ${flat.x + 6} ${flat.y - 1} ${flat.z + 6} grass_block')`);
  await page.evaluate(`${game}.sendCommand('/tp ${flat.x + 0.5} ${flat.y} ${flat.z + 0.5}')`);
  await look(0.4, -0.65);
  await page.waitForFunction(`${game}.target !== null && ${game}.target.y === ${flat.y - 1}`, undefined, { timeout: 15_000 });
  await page.waitForTimeout(700);
  const target = await page.evaluate<{ x: number; y: number; z: number; state: number; name: string } | null>(`(() => { const t = ${game}.target; return t ? { x: t.x, y: t.y, z: t.z, state: t.state, name: ${game}.content.blocks.stateToString(t.state) } : null; })()`);
  check(target !== null, `a block is targeted (${JSON.stringify(target)})`);
  const cell = target!;
  const aimBefore = await page.evaluate<string>(`${game}.body.yaw.toFixed(4) + ',' + ${game}.body.pitch.toFixed(4)`);
  await page.mouse.move(640, 360);
  // Hold the button until the block goes (as a player would): software-rendered frames are slow
  // enough that a very short click can fall between them.
  await page.mouse.down({ button: 'left' });
  await page.waitForFunction(`${game}.world.getState(${cell.x}, ${cell.y}, ${cell.z}) === 0`, undefined, { timeout: 8_000 }).catch(() => {});
  await page.mouse.up({ button: 'left' });
  await page.waitForTimeout(400);
  const afterBreak = await page.evaluate<number>(`${game}.world.getState(${cell.x}, ${cell.y}, ${cell.z})`);
  const aimAfter = await page.evaluate<string>(`${game}.body.yaw.toFixed(4) + ',' + ${game}.body.pitch.toFixed(4)`);
  check(aimBefore === aimAfter, `capturing the pointer did not move the camera (${aimBefore} -> ${aimAfter})`);
  check(afterBreak === 0, `left click removed the targeted block (still gone after the server had its say; was ${cell.name})`);

  // Place the block in hotbar slot 4 (cobble) against whatever is now targeted.
  await page.keyboard.press('Digit4');
  // Turned away from the hole: that cell must stay empty for the check after reloading.
  await look(-0.9, -0.65);
  await page.waitForTimeout(500);
  await page.waitForFunction(`${game}.target !== null`, undefined, { timeout: 5_000 });
  // Where the block should go is decided by the game's placement rules (a plant is replaced in
  // place, a solid block goes on the hit face); compute it the same way.
  const placedAt = await page.evaluate<{ x: number; y: number; z: number }>(`(() => {
    const g = ${game}, t = g.target, b = g.content.blocks;
    const replace = b.replaceable[g.world.getState(t.x, t.y, t.z)] === 1;
    const o = [[0,-1,0],[0,1,0],[0,0,-1],[0,0,1],[-1,0,0],[1,0,0]][t.face];
    return replace ? { x: t.x, y: t.y, z: t.z } : { x: t.x + o[0], y: t.y + o[1], z: t.z + o[2] };
  })()`);
  check(!(await page.evaluate<boolean>(`(() => { const b = ${game}.body; return Math.floor(b.x) === ${placedAt.x} && Math.floor(b.z) === ${placedAt.z} && ${placedAt.y} >= Math.floor(b.y) && ${placedAt.y} <= Math.floor(b.y + 1.8); })()`)), 'the placement cell is not inside the player');
  await page.mouse.down({ button: 'right' });
  await page.waitForFunction(`${game}.content.blocks.stateToString(${game}.world.getState(${placedAt.x}, ${placedAt.y}, ${placedAt.z})) === 'lw:cobble'`, undefined, { timeout: 8_000 }).catch(() => {});
  await page.mouse.up({ button: 'right' });
  await page.waitForTimeout(400);
  const placedName = await page.evaluate<string>(`${game}.content.blocks.stateToString(${game}.world.getState(${placedAt.x}, ${placedAt.y}, ${placedAt.z}))`);
  check(placedName === 'lw:cobble', `right click placed the selected block (${placedName} at ${placedAt.x},${placedAt.y},${placedAt.z})`);
  await page.screenshot({ path: `${shots}/05-edited.png` });

  /* ---- UI: block list, debug overlay, settings applied live ---- */
  await page.keyboard.press('KeyE');
  await page.waitForSelector('.screen-palette');
  await page.fill('.screen-palette input[type=search]', 'glass');
  await page.waitForSelector('.palette-item[data-block="lw:glass"]');
  await page.screenshot({ path: `${shots}/06-palette.png` });
  await page.click('.palette-item[data-block="lw:glass"]');
  await page.waitForFunction(`${game}.heldStack() && ${game}.heldStack().item === 'lw:glass'`, undefined, { timeout: 5_000 }).catch(() => {});
  check((await page.evaluate<string>(`${game}.heldStack() ? ${game}.heldStack().item : ''`)) === 'lw:glass', 'choosing a block in the list puts it in the selected hotbar slot (via the server)');
  await page.keyboard.press('F3');
  await page.waitForTimeout(400);
  check(await page.evaluate<boolean>(`!document.querySelector('.debug').hidden && document.querySelector('.debug').textContent.includes('biome')`), 'debug overlay shows live data');
  await page.screenshot({ path: `${shots}/07-debug.png` });

  /* ---- time of day ---- */
  await page.evaluate(`${game}.sendCommand('/time set midnight')`);
  await page.waitForTimeout(900);
  await look(1.0, 0.5);
  await page.waitForTimeout(300);
  await page.screenshot({ path: `${shots}/08-night.png` });
  await page.evaluate(`${game}.sendCommand('/time set noon')`);
  await page.waitForTimeout(600);

  /* ---- pause, settings, quit ---- */
  const beforeQuit = await state();
  await page.keyboard.press('Escape');
  await page.waitForSelector('.screen-pause');
  await page.screenshot({ path: `${shots}/09-pause.png` });
  await page.click('#btn-pause-settings');
  await page.waitForSelector('.screen-settings');
  await page.screenshot({ path: `${shots}/10-settings.png` });
  await page.keyboard.press('Escape');
  await page.waitForSelector('.screen-pause:not([hidden])');
  await page.click('#btn-quit');
  await page.waitForSelector('#btn-worlds', { timeout: 60_000 });
  check(true, 'saved and returned to the title screen');

  /* ---- reload: persistence ---- */
  await page.click('#btn-worlds');
  await page.click('#btn-continue');
  await waitReady();
  await page.waitForFunction(`${game}.world.isLoaded(${cell.x}, ${cell.z})`, undefined, { timeout: 60_000 });
  const s4 = await state();
  check(Math.hypot(s4.x - beforeQuit.x, s4.y - beforeQuit.y, s4.z - beforeQuit.z) < 0.5, 'the player returned to the saved position');
  check((await page.evaluate<number>(`${game}.world.getState(${cell.x}, ${cell.y}, ${cell.z})`)) === 0, 'the removed block is still gone after reloading');
  check((await page.evaluate<string>(`${game}.content.blocks.stateToString(${game}.world.getState(${placedAt.x}, ${placedAt.y}, ${placedAt.z}))`)) === 'lw:cobble', 'the placed block is still there after reloading');
  await page.waitForFunction(`${game}.debugInfo().meshQueue === 0`, undefined, { timeout: 60_000 });
  await look(0.4, -0.9);
  await page.waitForTimeout(500);
  const shot2 = await page.screenshot({ path: `${shots}/11-reloaded.png` });
  check(imageVariety(shot2).variety > 0.1, 'the reloaded world renders');

  check(consoleErrors.length === 0, `no console or page errors${consoleErrors.length ? `: ${consoleErrors.slice(0, 5).join(' | ')}` : ''}`);
} catch (e) {
  failures.push(`exception: ${e instanceof Error ? e.message : String(e)}`);
  console.log(` FAIL  ${e instanceof Error ? e.stack : String(e)}`);
  await page.screenshot({ path: `${shots}/failure.png` }).catch(() => {});
  // State dump to make failures diagnosable without rerunning.
  const dump = await page
    .evaluate<string>(`(() => { const a = window.__lw && window.__lw.app, g = window.__lw && window.__lw.game; if (!g) return 'no game'; const b = g.body, i = a.input; return JSON.stringify({ enabled: i.enabled, screen: a.screens.active, held: [...i.held], heldCodes: [...i.heldCodes], doubleTaps: [...i.doubleTaps], mode: g.mode, flying: b.flying, onGround: b.onGround, y: b.y, corrections: g.corrections, focus: document.activeElement && document.activeElement.tagName, hidden: document.hidden }); })()`)
    .catch((err: unknown) => String(err));
  console.log(`state at failure: ${dump}`);
  if (rejections.length) console.log(`server rejections:\n  ${rejections.slice(-8).join('\n  ')}`);
  if (consoleErrors.length) console.log(`console errors:\n  ${consoleErrors.slice(0, 12).join('\n  ')}`);
} finally {
  await browser.close();
  server.close();
}

if (failures.length && rejections.length) console.log(`server rejections:\n  ${rejections.slice(-8).join('\n  ')}`);
writeFileSync(`${shots}/result.json`, JSON.stringify({ passed: failures.length === 0, failures }, null, 2));
console.log(failures.length === 0 ? '\nE2E PASSED' : `\nE2E FAILED (${failures.length})`);
process.exit(failures.length === 0 ? 0 : 1);
