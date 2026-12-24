/**
 * Survival gameplay test in a real browser, driven through the actual UI.
 *
 *   node tools/e2e-survival.ts [--file] [--shots test-output/e2e-survival]
 *
 * Digs a block by holding the mouse (checks the crack overlay appears and the drop is collected),
 * opens the inventory with E and crafts planks by clicking slots, crafts and places a workbench,
 * opens it with right click, and checks tooltips and gauges render. Then uses the recipe book
 * (fill, ghost ingredients, search), puts on armor and checks the armor bar, and fills a furnace
 * from the book and checks its lit front. Fails on any console error.
 */
import { fileURLToPath } from 'node:url';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { startServer } from './serve.ts';

const require = createRequire(import.meta.url);
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Page = any;
const { chromium } = require('playwright') as { chromium: { launch(o: unknown): Promise<{ newPage(o: unknown): Promise<Page>; close(): Promise<void> }> } };

const argv = process.argv.slice(2);
const shots = argv.includes('--shots') ? argv[argv.indexOf('--shots') + 1]! : 'test-output/e2e-survival';
mkdirSync(shots, { recursive: true });
const PORT = 5201;
const FILE_MODE = argv.includes('--file');
const URL_ = FILE_MODE ? `file://${fileURLToPath(new URL('../dist/Loamwright.html', import.meta.url))}` : `http://127.0.0.1:${PORT}/`;

const failures: string[] = [];
let step = 'start';
const check = (ok: boolean, what: string): void => {
  console.log(`${ok ? '  ok  ' : ' FAIL '} ${what}`);
  if (!ok) failures.push(what);
};

const server = await startServer(PORT);
const browser = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
const page: Page = await browser.newPage({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1 });
const errors: string[] = [];
const rejections: string[] = [];
page.on('console', (m: { type(): string; text(): string }) => {
  if (m.type() === 'error') errors.push(m.text());
  if (m.text().includes('Rejected client action')) rejections.push(m.text().slice(0, 240));
});
page.on('pageerror', (e: Error) => errors.push(`pageerror: ${e.message}`));
const g = 'window.__lw.game';
const count = (item: string): Promise<number> => page.evaluate(`${g}.inventory.reduce((n, s) => n + (s && s.item === '${item}' ? s.count : 0), 0)`);
const look = (yaw: number, pitch: number): Promise<void> => page.evaluate(`(() => { ${g}.body.yaw = ${yaw}; ${g}.body.pitch = ${pitch}; })()`);
/** Window slot index of the first slot holding `item` (searching from `from`). */
const slotOf = (item: string, from = 0): Promise<number> => page.evaluate(`${g}.window.slots.findIndex((s, i) => i >= ${from} && s && s.item === '${item}')`);
const clickSlot = async (slot: number, button: 'left' | 'right' = 'left', shift = false): Promise<void> => {
  const el = page.locator(`.inv-slot[data-slot="${slot}"]`);
  if (shift) await page.keyboard.down('Shift');
  await el.click({ button });
  if (shift) await page.keyboard.up('Shift');
  await page.waitForTimeout(150);
};

/** Moves the (spectator) camera to stand off to one side of a block's front and look at it. */
const viewFront = async (pos: { x: number; y: number; z: number }): Promise<void> => {
  const facing = await page.evaluate(`${g}.content.blocks.getProperty(${g}.world.getState(${pos.x}, ${pos.y}, ${pos.z}), 'facing')`);
  const [fx, fz] = ({ north: [0, -1], south: [0, 1], west: [-1, 0], east: [1, 0] } as Record<string, [number, number]>)[facing]!;
  const T = { x: pos.x + 0.5, y: pos.y + 0.5, z: pos.z + 0.5 };
  const feet = { x: T.x + fx * 3 - fz * 1.6, y: T.y - 1.4, z: T.z + fz * 3 + fx * 1.6 };
  await page.evaluate(`${g}.sendCommand('/tp ${feet.x.toFixed(2)} ${feet.y.toFixed(2)} ${feet.z.toFixed(2)}')`);
  await page.waitForFunction(`Math.abs(${g}.body.x - ${feet.x.toFixed(2)}) < 0.1 && Math.abs(${g}.body.z - ${feet.z.toFixed(2)}) < 0.1`, undefined, { timeout: 15_000 });
  // The look vector is (sin yaw, -cos yaw) on x/z; positive pitch looks up.
  const d = { x: T.x - feet.x, y: T.y - (feet.y + 1.6), z: T.z - feet.z };
  await look(Math.atan2(d.x, -d.z), Math.atan2(d.y, Math.hypot(d.x, d.z)));
  await page.waitForFunction(`${g}.debugInfo().meshQueue === 0`, undefined, { timeout: 30_000 });
  await page.waitForTimeout(500);
};

try {
  await page.goto(URL_);
  await page.waitForSelector('#btn-worlds', { timeout: 30_000 });
  await page.evaluate(`localStorage.setItem('loamwright.settings', JSON.stringify({ version: 3, renderDistance: 4, shadows: 'simple' }))`);
  await page.goto(URL_);
  await page.click('#btn-worlds');
  await page.click('#btn-new-world');
  await page.fill('#world-seed', 'survival-e2e');
  check((await page.inputValue('#world-mode')) === 'survive', 'survival is the default game mode for new worlds');
  await page.click('#btn-create');
  await page.waitForFunction(`window.__lw && ${g} && ${g}.isReady`, undefined, { timeout: 180_000 });
  await page.waitForFunction(`${g}.debugInfo().meshQueue === 0`, undefined, { timeout: 120_000 });
  check((await page.evaluate(`${g}.mode`)) === 'survive', 'the world opened in survival');
  // Wild animals wandering into the way would make the scripted clicks below unpredictable.
  await page.evaluate(`${g}.sendCommand('/gamerule creatureSpawning false')`);
  await page.evaluate(`${g}.sendCommand('/kill creatures')`);
  check((await page.evaluate(`${g}.inventory.every((s) => s === null)`)) === true, 'a survival player starts with an empty inventory');

  /* ---- dig by holding the mouse ---- */
  step = 'dig';
  await look(0.3, -1.2);
  await page.waitForFunction(`${g}.target !== null`, undefined, { timeout: 10_000 });
  const target = await page.evaluate(`(() => { const t = ${g}.target; return { x: t.x, y: t.y, z: t.z, name: ${g}.content.blocks.stateToString(t.state) }; })()`);
  await page.mouse.move(640, 360);
  await page.mouse.down({ button: 'left' });
  // Wait until the dig is past half way so the crack overlay is clearly visible in the screenshot.
  await page.waitForFunction(`(${g}.digProgress() || { stage: 0 }).stage >= 5`, undefined, { timeout: 10_000 }).catch(() => {});
  const midDig = await page.evaluate(`${g}.digProgress()`);
  await page.screenshot({ path: `${shots}/01-digging.png` });
  check(midDig !== null, `holding the mouse starts a timed dig (${target.name})`);
  await page.waitForFunction(`${g}.world.getState(${target.x}, ${target.y}, ${target.z}) === 0`, undefined, { timeout: 15_000 });
  await page.mouse.up({ button: 'left' });
  check(true, 'the block broke after the dig time');
  // Step into the hole to collect the drop.
  step = 'pickup';
  await page.evaluate(`${g}.sendCommand('/tp ${target.x + 0.5} ${target.y} ${target.z + 0.5}')`);
  await page.waitForFunction(`${g}.inventory.some((s) => s !== null)`, undefined, { timeout: 15_000 });
  const got = await page.evaluate(`${g}.inventory.find((s) => s !== null)`);
  check(!!got, `the drop was picked up (${got?.item} x${got?.count})`);
  await page.waitForTimeout(300);
  await page.screenshot({ path: `${shots}/02-picked-up.png` });

  /* ---- inventory crafting through the UI ---- */
  step = 'inventory crafting';
  await page.evaluate(`${g}.sendCommand('/give alder_log 2')`);
  await page.waitForFunction(`${g}.inventory.some((s) => s && s.item === 'lw:alder_log')`, undefined, { timeout: 15_000 });
  await page.evaluate(`(() => { const a = window.__lw.app; window.__pressLog = []; const orig = a.input.onPress; a.input.onPress = (x) => { window.__pressLog.push(x + '@' + Math.round(performance.now()) + (a.input.enabled ? '' : '(disabled)')); orig(x); }; const send = window.__lw.game.endpoint.send.bind(window.__lw.game.endpoint); window.__sent = []; window.__lw.game.endpoint.send = (m, t) => { if (m.t !== 'move') window.__sent.push(m.t); return send(m, t); }; })()`);
  await page.keyboard.press('KeyE');
  await page.waitForSelector('.inventory-panel.kind-player', { timeout: 15_000 }).catch(async (err: unknown) => {
    console.log('press log:', await page.evaluate('JSON.stringify(window.__pressLog)'), 'sent:', await page.evaluate('JSON.stringify(window.__sent)'));
    throw err;
  });
  const ranges = await page.evaluate(`${g}.window.ranges`);
  await clickSlot(await slotOf('lw:alder_log'));
  await clickSlot(ranges.grid[0]);
  await page.waitForFunction(`${g}.window.slots[${ranges.output[0]}] && ${g}.window.slots[${ranges.output[0]}].item === 'lw:alder_planks'`, undefined, { timeout: 15_000 });
  await page.locator(`.inv-slot[data-slot="${ranges.output[0]}"]`).hover();
  await page.waitForTimeout(200);
  await page.screenshot({ path: `${shots}/03-inventory-crafting.png` });
  check(await page.isVisible('.item-tooltip'), 'hovering a slot shows a tooltip');
  await clickSlot(ranges.output[0], 'left', true);
  await page.waitForFunction(`${g}.inventory.reduce((n, s) => n + (s && s.item === 'lw:alder_planks' ? s.count : 0), 0) === 8`, undefined, { timeout: 15_000 });
  check((await count('lw:alder_planks')) === 8 && (await count('lw:alder_log')) === 0, 'shift-clicking the result crafted 8 planks from 2 logs');

  // Workbench: one plank into each 2x2 cell with right clicks.
  step = 'workbench crafting';
  await clickSlot(await slotOf('lw:alder_planks', ranges.storage[0]));
  for (let i = 0; i < 4; i++) await clickSlot(ranges.grid[0] + i, 'right');
  await clickSlot(await slotOf('lw:alder_planks', ranges.storage[0]) >= 0 ? await slotOf('lw:alder_planks', ranges.storage[0]) : ranges.storage[0]);
  await page.waitForFunction(`${g}.window.slots[${ranges.output[0]}] && ${g}.window.slots[${ranges.output[0]}].item === 'lw:workbench'`, undefined, { timeout: 15_000 });
  await clickSlot(ranges.output[0], 'left', true);
  await page.keyboard.press('Escape');
  await page.waitForFunction(`${g}.window === null`, undefined, { timeout: 15_000 });
  check((await count('lw:workbench')) === 1, 'crafted a workbench and closed the inventory');

  /* ---- place it and open it ---- */
  step = 'place and open workbench';
  // Flat ground for everything that follows: the fixed aims below must not depend on the terrain.
  const flat = await page.evaluate(`(() => { const b = ${g}.body; return { x: Math.floor(b.x), y: Math.floor(b.y) + 20, z: Math.floor(b.z) }; })()`);
  await page.evaluate(`${g}.sendCommand('/fill ${flat.x - 8} ${flat.y} ${flat.z - 8} ${flat.x + 8} ${flat.y + 6} ${flat.z + 8} air')`);
  await page.evaluate(`${g}.sendCommand('/fill ${flat.x - 8} ${flat.y - 1} ${flat.z - 8} ${flat.x + 8} ${flat.y - 1} ${flat.z + 8} grass_block')`);
  await page.evaluate(`${g}.sendCommand('/tp ${flat.x + 0.5} ${flat.y} ${flat.z + 0.5}')`);
  await page.waitForFunction(`${g}.body.y >= ${flat.y} && ${g}.body.onGround`, undefined, { timeout: 15_000 });
  const wbSlot = await page.evaluate(`${g}.inventory.findIndex((s) => s && s.item === 'lw:workbench')`);
  await page.keyboard.press(`Digit${wbSlot + 1}`);
  await look(0.3, -0.75);
  await page.waitForFunction(`${g}.target !== null`, undefined, { timeout: 10_000 });
  await page.mouse.click(640, 360, { button: 'right' });
  await page.waitForFunction(`${g}.inventory.every((s) => !s || s.item !== 'lw:workbench')`, undefined, { timeout: 15_000 });
  check(true, 'right click placed the workbench (and used it up)');
  await page.waitForTimeout(300);
  await page.waitForFunction(`${g}.target && ${g}.content.blocks.stateToString(${g}.target.state) === 'lw:workbench'`, undefined, { timeout: 15_000 });
  await page.mouse.click(640, 360, { button: 'right' });
  await page.waitForSelector('.inventory-panel.kind-workbench', { timeout: 15_000 });
  await page.waitForTimeout(200);
  await page.screenshot({ path: `${shots}/04-workbench.png` });
  check(true, 'right clicking the workbench opens a 3x3 crafting window');
  /* ---- recipe book ---- */
  step = 'recipe book';
  const wbRanges = await page.evaluate(`${g}.window.ranges`);
  await page.click('.book-toggle');
  await page.waitForSelector('.recipe-book:not([hidden]) .book-entry', { timeout: 15_000 });
  check(await page.isVisible('.book-entry.ok[data-recipe="lw:stick"]'), 'the recipe book marks sticks as makeable from planks');
  await page.click('.book-entry[data-recipe="lw:stick"]');
  await page.waitForFunction(`${g}.window.slots[${wbRanges.output[0]}] && ${g}.window.slots[${wbRanges.output[0]}].item === 'lw:stick'`, undefined, { timeout: 15_000 });
  check(true, 'clicking a recipe filled the grid from the inventory');
  // A recipe with missing ingredients shows them faded in the grid instead.
  await page.fill('.book-search', 'iron pick');
  await page.waitForSelector('.book-entry.missing[data-recipe="lw:iron_pickaxe"]', { timeout: 15_000 });
  check((await page.locator('.book-entry').count()) === 1, 'searching narrows the list');
  await page.click('.book-entry[data-recipe="lw:iron_pickaxe"]');
  await page.waitForTimeout(200);
  check((await page.locator('.inv-slot img.ghost').count()) >= 3, 'missing ingredients show as ghosts in the grid');
  await page.locator('.book-entry[data-recipe="lw:iron_pickaxe"]').hover();
  await page.screenshot({ path: `${shots}/05-recipe-book.png` });
  await page.fill('.book-search', '');
  // Keyboard navigation inside the window.
  step = 'keyboard navigation';
  await page.locator(`.inv-slot[data-slot="${wbRanges.hotbar[0]}"]`).focus();
  await page.keyboard.press('ArrowUp');
  const focused = await page.evaluate(`document.activeElement && document.activeElement.classList.contains('inv-slot')`);
  check(focused === true, 'arrow keys move focus between slots');
  await page.keyboard.press('KeyE');
  await page.waitForFunction(`${g}.window === null`, undefined, { timeout: 15_000 });

  // HUD hotbar shows stack counts.
  step = 'hud';
  // A lone item shows no count, so top up the dirt in the first slot.
  await page.evaluate(`${g}.sendCommand('/give dirt 3')`);
  await page.waitForTimeout(300);
  await page.screenshot({ path: `${shots}/06-hud.png` });
  check(await page.isVisible('.hotbar .count'), 'the hotbar shows stack counts');

  /* ---- armor ---- */
  step = 'armor';
  check(!(await page.isVisible('.armor-bar')), 'no armor bar while nothing is worn');
  await page.evaluate(`${g}.sendCommand('/give iron_cuirass')`);
  await page.evaluate(`${g}.sendCommand('/give iron_helm')`);
  await page.waitForFunction(`${g}.inventory.some((s) => s && s.item === 'lw:iron_helm')`, undefined, { timeout: 15_000 });
  for (const piece of ['lw:iron_cuirass', 'lw:iron_helm']) {
    const slot = await page.evaluate(`${g}.inventory.findIndex((s) => s && s.item === '${piece}')`);
    await page.keyboard.press(`Digit${slot + 1}`);
    await look(0.3, 1.4);
    await page.waitForTimeout(150);
    await page.mouse.click(640, 360, { button: 'right' });
    await page.waitForFunction(`${g}.inventory.slice(36, 40).some((s) => s && s.item === '${piece}')`, undefined, { timeout: 15_000 });
  }
  await page.waitForSelector('.armor-bar:not([hidden])', { timeout: 15_000 });
  check((await page.getAttribute('.armor-bar', 'aria-valuenow')) === '8', 'right clicking armor puts it on; the HUD shows 8 armor');

  /* ---- furnace through the recipe book, then its lit front ---- */
  step = 'furnace';
  for (const give of ['/give furnace', '/give raw_iron 3', '/give coal 2']) await page.evaluate(`${g}.sendCommand('${give}')`);
  await page.waitForFunction(`${g}.inventory.some((s) => s && s.item === 'lw:coal')`, undefined, { timeout: 15_000 });
  const fSlot = await page.evaluate(`${g}.inventory.findIndex((s) => s && s.item === 'lw:furnace')`);
  await page.keyboard.press(`Digit${fSlot + 1}`);
  // Climb onto the workbench so there is open ground below and in front to place on.
  const wb = await page.evaluate(`(() => { const gm = ${g}, b = gm.body; for (let dy = -3; dy <= 3; dy++) for (let dz = -4; dz <= 4; dz++) for (let dx = -4; dx <= 4; dx++) { const x = Math.floor(b.x) + dx, y = Math.floor(b.y) + dy, z = Math.floor(b.z) + dz; if (gm.content.blocks.stateToString(gm.world.getState(x, y, z)) === 'lw:workbench') return { x, y, z }; } return null; })()`);
  if (!wb) throw new Error('workbench not found near the player');
  await page.evaluate(`${g}.sendCommand('/tp ${wb.x + 0.5} ${wb.y + 1} ${wb.z + 0.5}')`);
  await page.waitForFunction(`Math.abs(${g}.body.y - ${wb.y + 1}) < 0.1`, undefined, { timeout: 15_000 });
  // Far enough out that the front, which turns toward the player, is not pressed against the workbench.
  await look(1.9, -0.6);
  await page.waitForFunction(`${g}.target !== null`, undefined, { timeout: 10_000 });
  await page.mouse.click(640, 360, { button: 'right' });
  await page.waitForFunction(`${g}.target && ${g}.content.blocks.stateToString(${g}.target.state).startsWith('lw:furnace')`, undefined, { timeout: 15_000 });
  const furnPos = await page.evaluate(`(() => { const t = ${g}.target; return { x: t.x, y: t.y, z: t.z }; })()`);
  await page.mouse.click(640, 360, { button: 'right' });
  await page.waitForSelector('.inventory-panel.kind-furnace', { timeout: 15_000 });
  await page.waitForSelector('.book-entry[data-recipe="lw:iron_ingot_from_raw"]', { timeout: 15_000 });
  await page.click('.book-entry[data-recipe="lw:iron_ingot_from_raw"]', { modifiers: ['Shift'] });
  await page.waitForFunction(`${g}.window.slots[0] && ${g}.window.slots[0].item === 'lw:raw_iron' && ${g}.window.slots[0].count === 3`, undefined, { timeout: 15_000 });
  check(true, 'shift-clicking a smelting recipe put all the raw iron in the furnace');
  await clickSlot(await slotOf('lw:coal', 3), 'left', true);
  await page.waitForFunction(`${g}.content.blocks.stateToString(${g}.world.getState(${furnPos.x}, ${furnPos.y}, ${furnPos.z})).includes('lit=true')`, undefined, { timeout: 15_000 });
  check(true, 'the furnace lit up once it had fuel and something to smelt');
  await page.keyboard.press('Escape');
  await page.waitForFunction(`${g}.window === null`, undefined, { timeout: 15_000 });
  await page.screenshot({ path: `${shots}/07-armor-bar.png` });

  /* ---- chest lid opens while the chest is in use and shuts after ---- */
  step = 'chest lid';
  await page.evaluate(`${g}.sendCommand('/give chest')`);
  await page.waitForFunction(`${g}.inventory.some((s) => s && s.item === 'lw:chest')`, undefined, { timeout: 15_000 });
  const cSlot = await page.evaluate(`${g}.inventory.findIndex((s) => s && s.item === 'lw:chest')`);
  await page.keyboard.press(`Digit${cSlot + 1}`);
  // Find open ground to put it on: a top face with air above, not right in front of the furnace.
  let spot = false;
  const tried: string[] = [];
  for (const yaw of [1.3, 1.0, 2.3, 2.7, 0.7, 3.1, -0.4, 0.2]) {
    for (const pitch of [-0.62, -0.8, -1.0, -1.2]) {
      await look(yaw, pitch);
      await page.waitForTimeout(120);
      spot = await page.evaluate(`(() => { const t = ${g}.target; if (!t || t.face !== 1) return false; const w = ${g}.world, b = ${g}.content.blocks; if (w.getState(t.x, t.y + 1, t.z) !== b.airState || !b.opaque[t.state]) return false; return Math.abs(t.x - ${furnPos.x}) + Math.abs(t.z - ${furnPos.z}) >= 2; })()`);
      if (spot) break;
      tried.push(await page.evaluate(`(() => { const t = ${g}.target; return t ? ${yaw} + '/' + ${pitch} + ':' + ${g}.content.blocks.stateToString(t.state) + '@' + t.x + ',' + t.y + ',' + t.z + ' f' + t.face : 'none'; })()`));
    }
    if (spot) break;
  }
  if (!spot) console.log('tried:', tried.join(' | '));
  if (!spot) throw new Error('no open ground in reach for the chest');
  await page.mouse.click(640, 360, { button: 'right' });
  // Up a little, from the ground it was put on to the chest itself.
  await page.evaluate(`${g}.body.pitch += 0.12`);
  await page.waitForFunction(`${g}.target && ${g}.content.blocks.stateToString(${g}.target.state).startsWith('lw:chest')`, undefined, { timeout: 15_000 });
  const chestPos = await page.evaluate(`(() => { const t = ${g}.target; return { x: t.x, y: t.y, z: t.z }; })()`);
  const lid = (): Promise<{ open: boolean; progress: number } | null> => page.evaluate(`(() => { const c = ${g}.chests.chests.get('${chestPos.x},${chestPos.y},${chestPos.z}'); return c ? { open: c.open, progress: c.progress } : null; })()`);
  check((await lid())?.progress === 0, 'a placed chest is drawn as a model with a closed lid');
  await page.mouse.click(640, 360, { button: 'right' });
  await page.waitForSelector('.inventory-panel.kind-chest', { timeout: 15_000 });
  await page.waitForFunction(`(() => { const c = ${g}.chests.chests.get('${chestPos.x},${chestPos.y},${chestPos.z}'); return c && c.progress === 1; })()`, undefined, { timeout: 15_000 });
  check(true, 'opening the chest swings its lid fully open');
  await page.keyboard.press('Escape');
  await page.waitForFunction(`${g}.window === null`, undefined, { timeout: 15_000 });
  await page.waitForFunction(`(() => { const c = ${g}.chests.chests.get('${chestPos.x},${chestPos.y},${chestPos.z}'); return c && !c.open && c.progress === 0; })()`, undefined, { timeout: 15_000 });
  check(true, 'closing the window shuts the lid again');
  await page.waitForTimeout(600);
  check((await page.evaluate(`window.__lw.app.screens.active`)) === null, 'Escape closes a menu without opening the pause screen');
  // Look at the furnace's front from a few blocks away (as a spectator, so terrain is no obstacle).
  await page.evaluate(`${g}.sendCommand('/gamemode spectator')`);
  await page.waitForFunction(`${g}.mode === 'spectate'`, undefined, { timeout: 15_000 });
  await viewFront(furnPos);
  await page.screenshot({ path: `${shots}/08-lit-furnace.png` });
  // The chest from the front with its lid open (forced on the client, as no one is inside it now).
  await viewFront(chestPos);
  await page.evaluate(`${g}.chests.setOpen(${chestPos.x}, ${chestPos.y}, ${chestPos.z}, true)`);
  await page.waitForTimeout(700);
  await page.screenshot({ path: `${shots}/09-chest-open.png` });
  // Back onto the workbench: the camera spot can hang over a slope, and the fall would cost a heart.
  await page.evaluate(`${g}.sendCommand('/tp ${wb.x + 0.5} ${wb.y + 1} ${wb.z + 0.5}')`);
  await page.evaluate(`${g}.sendCommand('/gamemode survival')`);
  await page.waitForFunction(`${g}.mode === 'survive'`, undefined, { timeout: 15_000 });
  /* ---- survival HUD, death and respawn ---- */
  step = 'vitals';
  await page.evaluate(`${g}.sendCommand('/xp 25')`);
  await page.waitForSelector('.vitals:not([hidden]) .heart.full', { timeout: 15_000 });
  check((await page.locator('.hearts .heart.full').count()) === 10, 'the HUD shows ten full hearts');
  check((await page.locator('.food .drumstick').count()) === 10, 'the HUD shows the food row');
  await page.waitForFunction(`document.querySelector('.xp-level') && document.querySelector('.xp-level').textContent === '2'`, undefined, { timeout: 15_000 });
  check(true, 'experience shows as a level on the bar');
  await page.screenshot({ path: `${shots}/10-survival-hud.png` });
  step = 'death';
  await page.evaluate(`${g}.sendCommand('/kill')`);
  await page.waitForSelector('.screen-death', { timeout: 15_000 });
  check((await page.textContent('.screen-death .death-cause'))?.includes('You') === true, 'dying shows the death screen with the cause');
  await page.screenshot({ path: `${shots}/11-death.png` });
  await page.click('#btn-respawn');
  await page.waitForFunction(`!${g}.dead && window.__lw.app.screens.active === null`, undefined, { timeout: 15_000 });
  await page.waitForFunction(`${g}.vitals && ${g}.vitals.health === 20`, undefined, { timeout: 15_000 });
  check(true, 'respawning returns to the game with full health');

  /* ---- weather, effects, statistics ---- */
  step = 'weather';
  await page.evaluate(`${g}.sendCommand('/time set noon')`);
  await page.evaluate(`${g}.sendCommand('/weather rain 300')`);
  await page.waitForFunction(`${g}.weather === 'rain' && ${g}.rainLevel > 0.8`, undefined, { timeout: 30_000 });
  await look(0.6, 0.05);
  await page.waitForTimeout(500);
  await page.screenshot({ path: `${shots}/12-rain.png` });
  check(true, 'rain rolls in and is drawn');
  step = 'effects';
  await page.evaluate(`${g}.sendCommand('/effect give speed 60 2')`);
  await page.waitForSelector('.effects:not([hidden]) .effect-speed', { timeout: 15_000 });
  check((await page.textContent('.effects .effect-speed'))?.includes('II') === true, 'active effects are listed with their level');
  check((await page.evaluate(`${g}.attributes.movement_speed`)) > 1.3, 'speed raises the movement attribute on the client');
  step = 'statistics';
  await page.evaluate(`window.__lw.app.screens.show('pause')`);
  await page.click('#btn-pause-stats');
  await page.waitForSelector('.stats-list', { timeout: 15_000 });
  check((await page.locator('.stats-list dt').count()) >= 12, 'the statistics screen lists the counters');
  await page.screenshot({ path: `${shots}/13-statistics.png` });
  await page.click('#btn-stats-back');
  await page.click('#btn-resume');
  await page.waitForFunction(`window.__lw.app.screens.active === null`, undefined, { timeout: 15_000 });

  /* ---- sleeping through the night ---- */
  step = 'bed';
  await page.evaluate(`${g}.sendCommand('/weather clear')`);
  await page.evaluate(`${g}.sendCommand('/give bed')`);
  await page.waitForFunction(`${g}.inventory.some((s) => s && s.item === 'lw:bed')`, undefined, { timeout: 15_000 });
  const bSlot = await page.evaluate(`${g}.inventory.findIndex((s) => s && s.item === 'lw:bed')`);
  await page.keyboard.press(`Digit${bSlot + 1}`);
  const findBed = `(() => { const gm = ${g}, b = gm.body, bl = gm.content.blocks; for (let dy = -3; dy <= 3; dy++) for (let dz = -6; dz <= 6; dz++) for (let dx = -6; dx <= 6; dx++) { const x = Math.floor(b.x) + dx, y = Math.floor(b.y) + dy, z = Math.floor(b.z) + dz; if (bl.defOf(gm.world.getState(x, y, z)).modelType === 'bed') return { x, y, z }; } return null; })()`;
  let bedPos: { x: number; y: number; z: number } | null = null;
  for (const yaw of [0, 1.57, 3.14, -1.57, 0.8, 2.4, -0.8, -2.4]) {
    for (const pitch of [-0.7, -0.95]) {
      await look(yaw, pitch);
      await page.waitForTimeout(150);
      const top = await page.evaluate(`(() => { const t = ${g}.target; return !!t && t.face === 1; })()`);
      if (!top) continue;
      await page.mouse.click(640, 360, { button: 'right' });
      await page.waitForTimeout(700);
      bedPos = await page.evaluate(findBed);
      if (bedPos) break;
    }
    if (bedPos) break;
  }
  if (!bedPos) throw new Error('could not place the bed anywhere in reach');
  check(true, 'a bed was placed (both halves)');
  await page.evaluate(`${g}.sendCommand('/time set midnight')`);
  await page.waitForTimeout(500);
  // Use the bed: look at it from where we stand.
  await page.waitForFunction(`(() => { const t = ${g}.target; return !!t; })()`, undefined, { timeout: 5_000 }).catch(() => {});
  const aimed = await page.evaluate(`(() => { const t = ${g}.target; return !!t && ${g}.content.blocks.defOf(t.state).modelType === 'bed'; })()`);
  if (!aimed) {
    const b = await page.evaluate(`(() => { const p = ${g}.body; return { x: p.x, y: p.y + 1.62, z: p.z }; })()`);
    const d = { x: bedPos.x + 0.5 - b.x, y: bedPos.y + 0.3 - b.y, z: bedPos.z + 0.5 - b.z };
    await look(Math.atan2(d.x, -d.z), Math.atan2(d.y, Math.hypot(d.x, d.z)));
    await page.waitForTimeout(200);
  }
  await page.mouse.click(640, 360, { button: 'right' });
  await page.waitForSelector('.screen-sleep', { timeout: 15_000 });
  await page.waitForTimeout(1500);
  await page.screenshot({ path: `${shots}/14-sleeping.png` });
  check(true, 'using the bed at night lies down and the screen fades');
  await page.waitForFunction(`window.__lw.app.screens.active === null && ${g}.sleeping === null`, undefined, { timeout: 30_000 });
  const frac = await page.evaluate(`(${g}.dayTime % ${g}.dayLength) / ${g}.dayLength`);
  check(frac < 0.1, `sleeping skipped to the morning (day fraction ${Number(frac).toFixed(3)})`);
  /* ---- creatures: hit one with a mouse click ---- */
  step = 'creatures';
  // A small walled pen of stone so terrain and wandering cannot spoil the test.
  const base = await page.evaluate(`(() => { const b = ${g}.body; return { x: Math.floor(b.x), y: Math.floor(b.y) + 6, z: Math.floor(b.z) }; })()`);
  const run = (c: string): Promise<void> => page.evaluate(`${g}.sendCommand(${JSON.stringify(c)})`);
  await run(`/fill ${base.x - 4} ${base.y - 1} ${base.z - 4} ${base.x + 4} ${base.y + 3} ${base.z + 4} stone`);
  await run(`/fill ${base.x - 3} ${base.y} ${base.z - 3} ${base.x + 3} ${base.y + 3} ${base.z + 3} air`);
  await run(`/tp ${base.x + 0.5} ${base.y} ${base.z + 2.5}`);
  await page.waitForFunction(`Math.abs(${g}.body.y - ${base.y}) < 0.1`, undefined, { timeout: 15_000 });
  await page.waitForFunction(`${g}.debugInfo().meshQueue === 0`, undefined, { timeout: 30_000 });
  const me2 = { x: base.x + 0.5, y: base.y, z: base.z + 2.5 };
  const knownBefore = await page.evaluate(`JSON.stringify([...${g}.creatures.keys()])`);
  const summonCmd = `/summon mossback ${me2.x.toFixed(2)} ${(me2.y + 0.2).toFixed(2)} ${(me2.z - 2).toFixed(2)}`;
  await page.evaluate(`${g}.sendCommand(${JSON.stringify(summonCmd)})`);
  await page.waitForFunction(`${g}.creatures.size > 0`, undefined, { timeout: 15_000 });
  await page.waitForTimeout(400);
  // The new mossback next to where we summoned it (not a wild animal that appeared meanwhile).
  const victim = await (await page.waitForFunction(`(() => { const old = new Set(${knownBefore}); for (const c of ${g}.creatures.values()) if (!old.has(c.id) && c.def.id === 'lw:mossback' && Math.hypot(c.rx - ${me2.x}, c.rz - ${me2.z}) < 6) return { id: c.id, x: c.rx, y: c.ry, z: c.rz }; return null; })()`, undefined, { timeout: 15_000 })).jsonValue();
  // Stand two blocks from it on the side toward the middle of the pen, never behind a wall.
  const standBy = (v: { x: number; y: number; z: number }, dist: number): { x: number; y: number; z: number } => {
    const cx = base.x + 0.5 - v.x, cz = base.z + 0.5 - v.z;
    const l = Math.hypot(cx, cz) || 1;
    const k = Math.min(dist, Math.max(0, l - 0.6)) / l;
    return { x: v.x + (l < 0.5 ? 0 : cx * k), y: v.y, z: v.z + (l < 0.5 ? dist : cz * k) };
  };
  const s0 = standBy(victim, 2.2);
  await page.evaluate(`${g}.sendCommand(${JSON.stringify(`/tp ${s0.x.toFixed(2)} ${s0.y.toFixed(2)} ${s0.z.toFixed(2)}`)})`);
  await page.waitForTimeout(600);
  await page.evaluate(`(() => { const send = ${g}.endpoint.send.bind(${g}.endpoint); window.__sent2 = []; ${g}.endpoint.send = (m, t) => { if (m.t !== 'move') window.__sent2.push(m.t); return send(m, t); }; })()`);
  // Aim at its middle and click; it may wander, so re-aim and try again until a hit lands.
  let targeted = false;
  let hitLanded = false;
  for (let i = 0; i < 25 && !hitLanded; i++) {
    const v = await page.evaluate(`(() => { const c = ${g}.creatures.get(${victim.id}); return c && { x: c.rx, y: c.ry + c.def.height / 2, z: c.rz }; })()`);
    if (!v) break;
    const e = await page.evaluate(`(() => { const b = ${g}.body; return { x: b.x, y: b.y + 1.62, z: b.z }; })()`);
    if (Math.hypot(v.x - e.x, v.z - e.z) > 2.6) {
      const s1 = standBy({ x: v.x, y: v.y - 0.5, z: v.z }, 2);
      await page.evaluate(`${g}.sendCommand(${JSON.stringify(`/tp ${s1.x.toFixed(2)} ${s1.y.toFixed(2)} ${s1.z.toFixed(2)}`)})`);
      await page.waitForTimeout(300);
      continue;
    }
    const d = { x: v.x - e.x, y: v.y - e.y, z: v.z - e.z };
    await look(Math.atan2(d.x, -d.z), Math.atan2(d.y, Math.hypot(d.x, d.z)));
    await page.waitForTimeout(100);
    if (!(await page.evaluate(`!!${g}.targetCreature && ${g}.targetCreature.id === ${victim.id}`))) continue;
    targeted = true;
    await page.mouse.click(640, 360, { button: 'left' });
    hitLanded = await page.waitForFunction(`(() => { const c = ${g}.creatures.get(${victim.id}); return !c || performance.now() - c.hurtAt < 2000; })()`, undefined, { timeout: 1500 }).then(() => true, () => false);
  }
  if (!targeted) console.log('target diagnostics:', await page.evaluate(`JSON.stringify({ victim: (() => { const c = ${g}.creatures.get(${victim.id}); return c && { x: c.rx, y: c.ry, z: c.rz }; })(), body: { x: ${g}.body.x, y: ${g}.body.y, z: ${g}.body.z, yaw: ${g}.body.yaw, pitch: ${g}.body.pitch }, target: ${g}.target && [${g}.target.x, ${g}.target.y, ${g}.target.z], pen: ${JSON.stringify(base)} })`));
  check(targeted, 'the crosshair picks out the creature');
  if (!hitLanded) console.log('attack diagnostics:', await page.evaluate(`JSON.stringify({ sent: window.__sent2, victim: (() => { const c = ${g}.creatures.get(${victim.id}); return c && { x: c.rx, y: c.ry, z: c.rz, hurtAt: c.hurtAt, now: performance.now() }; })(), body: { x: ${g}.body.x, y: ${g}.body.y, z: ${g}.body.z }, mode: ${g}.mode })`));
  check(hitLanded, 'clicking hits the creature (it flashes red)');
  await page.screenshot({ path: `${shots}/15-creature-hit.png` });

  /* ---- double-tapping forward sprints ---- */
  step = 'sprint';
  // Input can be briefly off right after the previous step; give the double tap a few tries.
  let sprinted = false;
  for (let tryN = 0; tryN < 3 && !sprinted; tryN++) {
    await page.keyboard.up('KeyW');
    await page.waitForTimeout(400);
    // Back to back: under the software renderer key events can arrive a few hundred ms late.
    await page.keyboard.press('KeyW');
    await page.keyboard.down('KeyW');
    sprinted = await page.waitForFunction(`${g}.body.state === 1`, undefined, { timeout: 2000 }).then(() => true, () => false);
  }
  if (!sprinted) console.log('sprint diagnostics:', await page.evaluate(`JSON.stringify({ state: ${g}.body.state, onGround: ${g}.body.onGround, flying: ${g}.body.flying, x: ${g}.body.x, y: ${g}.body.y, z: ${g}.body.z, food: ${g}.vitals && ${g}.vitals.food, tap: ${g}.tapSprint, w: window.__lw.app.input.isDown('move_forward'), enabled: window.__lw.app.input.enabled, lock: !!document.pointerLockElement, screen: window.__lw.app.screens.active, mode: ${g}.mode, eating: ${g}.eatingRequested })`));
  check(sprinted, 'double-tapping W starts a sprint');
  await page.keyboard.up('KeyW');
  await page.waitForTimeout(150);
  await page.keyboard.down('KeyW');
  await page.waitForTimeout(250);
  check((await page.evaluate(`${g}.body.state`)) !== 1, 'a single press of W only walks');
  await page.keyboard.up('KeyW');

  /* ---- eating: the food is raised and bitten, with munching, until it is gone ---- */
  step = 'eating';
  await page.evaluate(`${g}.sendCommand('/give gilded_apple 2')`);
  await page.waitForFunction(`${g}.inventory.some((s, i) => i < 9 && s && s.item === 'lw:gilded_apple')`, undefined, { timeout: 10_000 });
  const appleSlot = await page.evaluate(`${g}.inventory.findIndex((s) => s && s.item === 'lw:gilded_apple')`);
  await page.keyboard.press(`Digit${appleSlot + 1}`);
  await look(0, 1.2);
  await page.waitForTimeout(200);
  // Watch every frame: the server can run a backlog of ticks quickly under the software renderer.
  await page.evaluate(`(() => { window.__eatSeen = false; const tick = () => { const el = document.querySelector('.using-item'); if (el && !el.hidden) window.__eatSeen = true; if (!window.__eatDone) requestAnimationFrame(tick); }; requestAnimationFrame(tick); })()`);
  await page.mouse.down({ button: 'right' });
  await page.waitForFunction('window.__eatSeen === true', undefined, { timeout: 4000 }).then(() => page.screenshot({ path: `${shots}/19-eating.png` }), () => undefined);
  // Held down, both apples are eaten one after the other.
  await page.waitForFunction(`${g}.inventory.every((s) => !s || s.item !== 'lw:gilded_apple')`, undefined, { timeout: 10_000 });
  await page.mouse.up({ button: 'right' });
  await page.evaluate('window.__eatDone = true');
  check(await page.evaluate(`${g}.lastBiteAt > 0`), 'holding right click with food takes bites (munching)');
  check(await page.evaluate('window.__eatSeen === true'), 'the food is shown raised and being eaten');
  check(true, 'holding on eats both apples one after the other');


  /* ---- block shapes: stairs, fences, walls, panes, doors, trapdoors, ladders, rails and a cart ---- */
  step = 'shapes';
  {
    const o = { x: base.x + 24, y: base.y, z: base.z };
    const at = (dx: number, dy: number, dz: number): string => `${o.x + dx} ${o.y + dy} ${o.z + dz}`;
    const put = (dx: number, dy: number, dz: number, block: string, dx2 = dx, dy2 = dy, dz2 = dz): Promise<void> => run(`/fill ${at(dx, dy, dz)} ${at(dx2, dy2, dz2)} ${block}`);
    await put(-7, -1, -7, 'stone', 7, -1, 9);
    await put(-7, 0, -7, 'air', 7, 5, 9);
    // Rails: a line with a corner, and a slope up onto a block.
    await put(-5, 0, -4, 'rail', 3, 0, -4);
    await put(3, 0, -3, 'rail', 3, 0, -1);
    await put(-6, 0, -4, 'stone');
    await put(-6, 1, -4, 'rail');
    await put(-5, 0, -4, 'rail');
    // A fence with a corner, a wall, a glass pane between stone.
    await put(-5, 0, 0, 'alder_fence', -1, 0, 0);
    await put(-1, 0, 1, 'alder_fence', -1, 0, 2);
    await put(1, 0, 0, 'cobble_wall', 4, 0, 0);
    await put(4, 1, 0, 'cobble_wall');
    await put(0, 0, 2, 'stone', 0, 1, 2);
    await put(1, 0, 2, 'glass_pane', 4, 1, 2);
    // Stairs going up toward the north, and one upside-down.
    await put(-5, 0, 5, 'cobble_stairs[facing=north]', -3, 0, 5);
    await put(-5, 0, 4, 'stone_brick_stairs[facing=north]', -3, 0, 4);
    await put(-5, 1, 4, 'alder_stairs[facing=south,half=top]');
    // A door in a stone frame, one open; trapdoors shut and open.
    await put(-1, 0, 5, 'stone', 1, 2, 5);
    await put(0, 0, 5, 'alder_door[facing=north,half=lower]');
    await put(0, 1, 5, 'alder_door[facing=north,half=upper]');
    await put(2, 0, 5, 'alder_door[facing=north,half=lower,open=true]');
    await put(2, 1, 5, 'alder_door[facing=north,half=upper,open=true]');
    await put(3, 0, 4, 'alder_trapdoor');
    await put(4, 0, 4, 'alder_trapdoor[open=true]');
    // A ladder up a stone pillar.
    await put(6, 0, 6, 'stone', 6, 3, 6);
    await put(6, 0, 5, 'ladder[facing=north]', 6, 3, 5);
    await run(`/summon cart ${o.x - 1.5} ${o.y} ${o.z - 3.5}`);
    // A pillar to stand on for a view over everything.
    await put(0, 0, 9, 'stone', 0, 2, 9);
    await run(`/tp ${o.x + 0.5} ${o.y + 3} ${o.z + 9.5}`);
    await page.waitForFunction(`Math.abs(${g}.body.z - ${o.z + 9.5}) < 0.2`, undefined, { timeout: 15_000 });
    await look(0, -0.55);
    await page.waitForFunction(`${g}.debugInfo().meshQueue === 0`, undefined, { timeout: 30_000 });
    await page.waitForTimeout(800);
    const shape = (dx: number, dy: number, dz: number): Promise<string> => page.evaluate(`${g}.content.blocks.stateToString(${g}.world.getState(${o.x + dx}, ${o.y + dy}, ${o.z + dz}))`);
    check((await shape(3, 0, -4)) === 'lw:rail[shape=south_west]', 'rails curve at a corner');
    check((await shape(-5, 0, -4)) === 'lw:rail[shape=ascending_west]', 'rails slope up onto a block');
    check((await shape(-1, 0, 0)).includes('south=true') && (await shape(-1, 0, 0)).includes('west=true'), 'fences join round a corner');
    check((await shape(1, 0, 2)).includes('west=true'), 'panes join the stone beside them');
    check((await page.evaluate(`[...${g}.creatures.values()].some((c) => c.def.id === 'lw:cart')`)) === true, 'the cart is on the rails');
    await page.screenshot({ path: `${shots}/16-block-shapes.png` });
  }

  /* ---- signals: a lever drives wire, a relay, a torch, lamps and a door ---- */
  step = 'signals';
  {
    const o = { x: base.x + 48, y: base.y, z: base.z };
    const at = (dx: number, dy: number, dz: number): string => `${o.x + dx} ${o.y + dy} ${o.z + dz}`;
    const put = (dx: number, dy: number, dz: number, block: string, dx2 = dx, dy2 = dy, dz2 = dz): Promise<void> => run(`/fill ${at(dx, dy, dz)} ${at(dx2, dy2, dz2)} ${block}`);
    await put(-7, -1, -7, 'stone', 9, -1, 9);
    await put(-7, 0, -7, 'air', 9, 5, 9);
    await put(-5, 0, 0, 'stone');
    await put(-5, 1, 0, 'lever[attach=down]');
    await put(-4, 0, 0, 'copper_wire', 0, 0, 0);
    await put(1, 0, 0, 'relay[facing=east,delay=2]');
    await put(2, 0, 0, 'copper_wire', 4, 0, 0);
    await put(5, 0, 0, 'signal_lamp');
    await put(-2, 0, 1, 'copper_wire', -2, 0, 3);
    await put(-2, 0, 4, 'signal_lamp');
    await put(3, 0, 1, 'stone');
    await put(3, 0, 2, 'signal_torch[attach=north]');
    await put(3, 0, 3, 'signal_lamp');
    await put(-4, 0, -2, 'copper_wire', 2, 0, -2);
    await put(3, 0, -2, 'alder_door[facing=west,half=lower]');
    await put(3, 1, -2, 'alder_door[facing=west,half=upper]');
    await put(-4, 0, -1, 'copper_wire');
    await put(-1, 0, 6, 'stone', 0, 1, 6);
    await put(0, 2, 6, 'copper_wire');
    await put(-1, 2, 6, 'comparator[facing=west]');
    await put(6, 0, 5, 'signal_lamp');
    await put(-3, 0, 5, 'sun_sensor');
    // Machines: a piston already out, a sticky piston facing up, an observer, a dispenser and a dropper.
    await put(-5, 0, -5, 'piston[facing=east,extended=true]');
    await put(-4, 0, -5, 'piston_head[facing=east]');
    await put(-2, 0, -5, 'sticky_piston[facing=up]');
    await put(0, 0, -5, 'observer[facing=south]');
    await put(2, 0, -5, 'dispenser[facing=south]');
    await put(4, 0, -5, 'dropper[facing=south]');
    // A piston with a block in front, switched by a lever on top: the block slides, then lands.
    await put(-6, 0, -7, 'piston[facing=east]');
    await put(-5, 0, -7, 'cobble');
    // The lever sits on its own block beside the piston (an extended piston is not a full block).
    await put(-7, 0, -7, 'stone');
    await put(-7, 1, -7, 'lever[attach=down]');
    // Throw the lever from beside it, then watch from a pillar.
    await run(`/tp ${o.x - 4.5} ${o.y} ${o.z + 1.5}`);
    await page.waitForFunction(`Math.abs(${g}.body.z - ${o.z + 1.5}) < 0.3 && Math.abs(${g}.body.y - ${o.y}) < 0.3`, undefined, { timeout: 15_000 });
    await page.waitForFunction(`${g}.debugInfo().meshQueue === 0`, undefined, { timeout: 30_000 });
    const state = (dx: number, dy: number, dz: number): Promise<string> => page.evaluate(`${g}.content.blocks.stateToString(${g}.world.getState(${o.x + dx}, ${o.y + dy}, ${o.z + dz}))`);
    check((await state(3, 0, 3)).includes('lit=true'), 'a signal torch keeps the lamp beside it lit');
    await page.evaluate(`${g}.endpoint.send({ t: 'use', x: ${o.x - 5}, y: ${o.y + 1}, z: ${o.z} })`);
    await page.waitForFunction(`${g}.content.blocks.stateToString(${g}.world.getState(${o.x + 5}, ${o.y}, ${o.z})).includes('lit=true')`, undefined, { timeout: 10_000 });
    check(true, 'throwing the lever lights the lamp through the wire and relay');
    check((await state(-2, 0, 4)).includes('lit=true'), 'a branch of wire lights another lamp');
    check((await state(3, 0, -2)).includes('open=true'), 'powered wire opens the door');
    await run(`/tp ${o.x - 5.5} ${o.y} ${o.z - 4.5}`);
    await page.waitForFunction(`Math.abs(${g}.body.z - ${o.z - 4.5}) < 0.3`, undefined, { timeout: 15_000 });
    await page.evaluate(`(() => { window.__slid = false; const g = ${g}; const orig = g.buildSlides.bind(g); g.buildSlides = (em, now) => { if (g.slides.length > 0) window.__slid = true; return orig(em, now); }; })()`);
    await page.evaluate(`${g}.endpoint.send({ t: 'use', x: ${o.x - 7}, y: ${o.y + 1}, z: ${o.z - 7} })`);
    await page.waitForFunction(`${g}.content.blocks.stateToString(${g}.world.getState(${o.x - 4}, ${o.y}, ${o.z - 7})) === 'lw:cobble'`, undefined, { timeout: 10_000 });
    check(await page.evaluate('window.__slid === true'), 'the pushed block slid across before landing');
    await page.waitForTimeout(300);
    const headCell = await state(-5, 0, -7);
    check(headCell.startsWith('lw:piston_head'), `the head is out (${headCell}; piston ${await state(-6, 0, -7)})`);
    await put(0, 0, 10, 'stone', 0, 3, 10);
    await run(`/tp ${o.x + 0.5} ${o.y + 4} ${o.z + 10.5}`);
    await page.waitForFunction(`Math.abs(${g}.body.z - ${o.z + 10.5}) < 0.3`, undefined, { timeout: 15_000 });
    await look(0, -0.7);
    await page.waitForTimeout(1200);
    await page.waitForFunction(`${g}.debugInfo().meshQueue === 0`, undefined, { timeout: 30_000 });
    await page.screenshot({ path: `${shots}/17-signals.png` });
    // A sign (written through the real editor message) and a banner; then the circuit overlay.
    await put(1, 0, 7, 'alder_sign[mount=south]');
    await put(-1, 0, 8, 'banner[mount=south]');
    await page.evaluate(`${g}.saveSign(${o.x + 1}, ${o.y}, ${o.z + 7}, ['Signal lab', 'mind the', 'pistons', ''])`);
    await page.waitForFunction(`${g}.decor.has('${o.x + 1},${o.y},${o.z + 7}')`, undefined, { timeout: 10_000 });
    check(true, 'a sign\'s text reaches the client');
    await page.keyboard.press('F6');
    await page.waitForTimeout(400);
    check((await page.evaluate(`${g}.circuitOverlay`)) === true, 'F6 turns on the circuit overlay');
    await page.waitForFunction(`${g}.debugInfo().meshQueue === 0`, undefined, { timeout: 30_000 });
    await page.waitForTimeout(600);
    await page.screenshot({ path: `${shots}/18-signs-overlay.png` });
    // Last: a blinking lamp keeps the mesh queue from ever settling on a slow machine.
    await put(5, 0, 5, 'timer[period=2]');
    const blink = (lit: boolean): Promise<unknown> => page.waitForFunction(`${g}.content.blocks.stateToString(${g}.world.getState(${o.x + 6}, ${o.y}, ${o.z + 5})).includes('lit=${lit}')`, undefined, { timeout: 10_000 });
    await blink(true);
    await blink(false);
    check(true, 'a timer blinks its lamp');
    await page.keyboard.press('F6');
  }
  check(errors.length === 0, `no console or page errors${errors.length ? `: ${errors.slice(0, 3).join(' | ')}` : ''}`);
} catch (e) {
  failures.push(`exception during "${step}": ${e instanceof Error ? e.message.split('\n')[0] : String(e)}`);
  console.log(` FAIL  during step "${step}"`);
  console.log(` FAIL  ${e instanceof Error ? e.message.split('\n')[0] : String(e)}`);
  await page.screenshot({ path: `${shots}/failure.png` }).catch(() => {});
  if (errors.length) console.log(`console errors:\n  ${errors.slice(0, 8).join('\n  ')}`);
  if (rejections.length) console.log(`server rejections:\n  ${rejections.slice(-8).join('\n  ')}`);
  const dump = await page.evaluate(`(() => { const a = window.__lw.app, gm = window.__lw.game; return JSON.stringify({ screen: a.screens.active, enabled: a.input.enabled, window: gm.window && gm.window.kind, mode: gm.mode, ready: gm.isReady, lock: !!document.pointerLockElement, focus: document.activeElement && (document.activeElement.tagName + '.' + document.activeElement.className), presses: [...a.input.presses.keys()], held: [...a.input.heldCodes], cursor: gm.window && gm.window.cursor, slots: gm.window && gm.window.slots.map((x, i) => x ? i + ':' + x.item.slice(3) + 'x' + x.count : null).filter(Boolean), inv: gm.inventory.map((x, i) => x ? i + ':' + x.item.slice(3) + 'x' + x.count : null).filter(Boolean), sent: window.__sent }); })()`).catch((x: unknown) => String(x));
  console.log(`state at failure: ${dump}`);
} finally {
  await browser.close();
  server.close();
}
writeFileSync(`${shots}/result.json`, JSON.stringify({ passed: failures.length === 0, failures }, null, 2));
console.log(failures.length === 0 ? '\nSURVIVAL E2E PASSED' : `\nSURVIVAL E2E FAILED (${failures.length})`);
process.exit(failures.length === 0 ? 0 : 1);
