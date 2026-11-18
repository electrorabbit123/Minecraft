/**
 * Survival gameplay test in a real browser, driven through the actual UI.
 *
 *   node tools/e2e-survival.ts [--file] [--shots test-output/e2e-survival]
 *
 * Digs a block by holding the mouse (checks the crack overlay appears and the drop is collected),
 * opens the inventory with E and crafts planks by clicking slots, crafts and places a workbench,
 * opens it with right click, and checks tooltips and gauges render. Fails on any console error.
 */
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
const URL_ = FILE_MODE ? `file://${new URL('../dist/Loamwright.html', import.meta.url).pathname}` : `http://127.0.0.1:${PORT}/`;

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

try {
  await page.goto(URL_);
  await page.waitForSelector('#btn-worlds', { timeout: 30_000 });
  await page.evaluate(`localStorage.setItem('loamwright.settings', JSON.stringify({ renderDistance: 4 }))`);
  await page.goto(URL_);
  await page.click('#btn-worlds');
  await page.click('#btn-new-world');
  await page.fill('#world-seed', 'survival-e2e');
  check((await page.inputValue('#world-mode')) === 'survive', 'survival is the default game mode for new worlds');
  await page.click('#btn-create');
  await page.waitForFunction(`window.__lw && ${g} && ${g}.isReady`, undefined, { timeout: 180_000 });
  await page.waitForFunction(`${g}.debugInfo().meshQueue === 0`, undefined, { timeout: 120_000 });
  check((await page.evaluate(`${g}.mode`)) === 'survive', 'the world opened in survival');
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
  // Keyboard navigation inside the window.
  step = 'keyboard navigation';
  await page.keyboard.press('ArrowUp');
  const focused = await page.evaluate(`document.activeElement && document.activeElement.classList.contains('inv-slot')`);
  check(focused === true, 'arrow keys move focus between slots');
  await page.keyboard.press('KeyE');
  await page.waitForFunction(`${g}.window === null`, undefined, { timeout: 15_000 });

  // HUD hotbar shows stack counts.
  step = 'hud';
  await page.waitForTimeout(300);
  await page.screenshot({ path: `${shots}/05-hud.png` });
  check(await page.isVisible('.hotbar .count'), 'the hotbar shows stack counts');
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
