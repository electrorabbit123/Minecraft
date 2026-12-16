/**
 * Phone test: a touch device in landscape. Creates a world, checks the on-screen controls appear,
 * walks with the stick, looks by dragging, jumps, selects a hotbar slot by tapping, and opens and
 * closes the inventory with the on-screen buttons.
 *
 *   node tools/e2e-mobile.ts [--shots test-output/mobile]
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { startServer } from './serve.ts';

const require = createRequire(import.meta.url);
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const { chromium, devices } = require('playwright') as any;
const argv = process.argv.slice(2);
const shots = argv.includes('--shots') ? argv[argv.indexOf('--shots') + 1]! : 'test-output/mobile';
mkdirSync(shots, { recursive: true });
const PORT = 5211;
const failures: string[] = [];
const check = (ok: boolean, what: string): void => {
  console.log(`${ok ? '  ok  ' : ' FAIL '} ${what}`);
  if (!ok) failures.push(what);
};

const server = await startServer(PORT);
const browser = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
const phone = devices['Pixel 7 landscape'] ?? devices['Pixel 5 landscape'];
const context = await browser.newContext({ ...phone });
const page = await context.newPage();
const errors: string[] = [];
page.on('pageerror', (e: Error) => errors.push(e.message));
page.on('console', (m: { type(): string; text(): string }) => m.type() === 'error' && errors.push(m.text()));
const cdp = await context.newCDPSession(page);
const g = 'window.__lw.game';
type Pt = { x: number; y: number; id: number };
const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd', points: Pt[]): Promise<void> => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: points.map((p) => ({ x: p.x, y: p.y, id: p.id })) });
const centre = async (sel: string): Promise<{ x: number; y: number }> => page.evaluate(`(() => { const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
const tap = async (sel: string, holdMs = 60): Promise<void> => {
  await page.evaluate(`document.querySelector(${JSON.stringify(sel)}).scrollIntoView({ block: 'center' })`);
  await page.waitForTimeout(100);
  const c = await centre(sel);
  await touch('touchStart', [{ ...c, id: 1 }]);
  await page.waitForTimeout(holdMs);
  await touch('touchEnd', []);
};

try {
  await page.goto(`http://127.0.0.1:${PORT}/`);
  await page.waitForSelector('#btn-worlds', { timeout: 30_000 });
  check(await page.evaluate(`document.documentElement.classList.contains('touch')`), 'the phone is detected as a touch device');
  await tap('#btn-worlds');
  await page.waitForSelector('#btn-new-world');
  await tap('#btn-new-world');
  await page.fill('#world-seed', 'mobile-test');
  await tap('#btn-create');
  await page.waitForFunction(`window.__lw && ${g} && ${g}.isReady`, undefined, { timeout: 240_000 });
  await page.waitForFunction(`${g}.debugInfo().meshQueue === 0`, undefined, { timeout: 180_000 });
  await page.evaluate(`${g}.sendCommand('/gamerule creatureSpawning false')`);
  check(await page.evaluate(`!document.querySelector('.touch-controls').hidden`), 'touch controls are shown in game');
  check(await page.evaluate(`window.__lw.app.settings.renderDistance <= 5`), 'phones start with a lighter render distance');

  // Walk: hold the stick forward for a second.
  const start = await page.evaluate(`({ x: ${g}.body.x, z: ${g}.body.z })`);
  const stick = await centre('.touch-stick');
  await touch('touchStart', [{ ...stick, id: 2 }]);
  await touch('touchMove', [{ x: stick.x, y: stick.y - 40, id: 2 }]);
  await page.waitForTimeout(1200);
  const moved = await page.evaluate(`Math.hypot(${g}.body.x - ${start.x}, ${g}.body.z - ${start.z})`);
  check(moved > 1, `the stick walks the player (${Number(moved).toFixed(2)} blocks)`);
  // Push all the way: sprint.
  await touch('touchMove', [{ x: stick.x, y: stick.y - 200, id: 2 }]);
  await page.waitForFunction(`${g}.body.state === 1`, undefined, { timeout: 3000 }).then(() => check(true, 'pushing the stick all the way sprints'), () => check(false, 'pushing the stick all the way sprints'));
  await touch('touchEnd', []);
  await page.waitForTimeout(300);

  // Look: drag across the right side of the screen.
  const yaw0 = await page.evaluate(`${g}.body.yaw`);
  await touch('touchStart', [{ x: 600, y: 150, id: 3 }]);
  for (let i = 1; i <= 6; i++) await touch('touchMove', [{ x: 600 + i * 20, y: 150, id: 3 }]);
  await touch('touchEnd', []);
  await page.waitForTimeout(200);
  check(Math.abs((await page.evaluate(`${g}.body.yaw`)) - yaw0) > 0.1, 'dragging turns the camera');

  // Jump.
  const y0 = await page.evaluate(`${g}.body.y`);
  const jump = await centre('.touch-btn.t-jump');
  await touch('touchStart', [{ ...jump, id: 4 }]);
  let rose = false;
  for (let i = 0; i < 20 && !rose; i++) {
    await page.waitForTimeout(30);
    rose = (await page.evaluate(`${g}.body.y`)) > y0 + 0.3;
  }
  await touch('touchEnd', []);
  check(rose, 'the jump button jumps');

  // Hotbar: tap slot 4.
  await tap('.hotbar > :nth-child(4)');
  await page.waitForTimeout(200);
  check((await page.evaluate(`${g}.selectedSlot`)) === 3, 'tapping a hotbar slot selects it');

  await page.screenshot({ path: `${shots}/01-touch-hud.png` });

  // Inventory button opens it; the close button closes it.
  await tap('.touch-btn.t-inventory');
  await page.waitForFunction(`window.__lw.app.screens.active !== null`, undefined, { timeout: 5000 });
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${shots}/02-inventory.png` });
  // Drag to split by touch: pick up a stack, then slide a finger over three slots.
  await page.evaluate(`document.querySelector('.inv-close').click()`);
  await page.waitForTimeout(200);
  await page.evaluate(`${g}.sendCommand('/gamemode survival')`);
  await page.evaluate(`${g}.sendCommand('/give cobble 30')`);
  await page.waitForTimeout(400);
  await tap('.touch-btn.t-inventory');
  await page.waitForSelector('.inv-slot.role-hotbar', { timeout: 5000 });
  await page.waitForTimeout(300);
  await tap('.inv-slot.role-hotbar');
  await page.waitForFunction(`!!document.querySelector('.inventory.holding')`, undefined, { timeout: 3000 });
  const slotAt = (i: number): Promise<{ x: number; y: number }> => page.evaluate(`(() => { const r = document.querySelectorAll('.inv-slot.role-storage')[${i}].getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
  const s0 = await slotAt(0);
  await touch('touchStart', [{ ...s0, id: 2 }]);
  for (let i = 1; i <= 2; i++) {
    const a = await slotAt(i - 1), b = await slotAt(i);
    for (let k = 1; k <= 4; k++) {
      await touch('touchMove', [{ x: a.x + ((b.x - a.x) * k) / 4, y: a.y + ((b.y - a.y) * k) / 4, id: 2 }]);
      await page.waitForTimeout(30);
    }
  }
  await page.screenshot({ path: `${shots}/03-touch-drag.png` });
  await touch('touchEnd', []);
  await page.waitForTimeout(500);
  const split = await page.evaluate(`[...document.querySelectorAll('.inv-slot.role-storage')].slice(0, 3).map((e) => e.textContent.trim()).join(',')`);
  check(split === '10,10,10', `dragging a finger over slots splits the held stack evenly (${split})`);
  await page.evaluate(`document.querySelector('.inv-close').click()`);
  await page.waitForFunction(`window.__lw.app.screens.active === null`, undefined, { timeout: 5000 }).then(() => check(true, 'the inventory opens and closes by touch'), () => check(false, 'the inventory opens and closes by touch'));
  check(errors.length === 0, `no page errors${errors.length ? `: ${errors.slice(0, 3).join(' | ')}` : ''}`);
} catch (e) {
  failures.push(String(e instanceof Error ? e.message.split('\n')[0] : e));
  console.log(` FAIL  ${failures.at(-1)}`);
  await page.screenshot({ path: `${shots}/failure.png` }).catch(() => {});
} finally {
  await browser.close();
  server.close();
}
writeFileSync(`${shots}/result.json`, JSON.stringify({ passed: failures.length === 0, failures }, null, 2));
console.log(failures.length === 0 ? '\nMOBILE E2E PASSED' : `\nMOBILE E2E FAILED (${failures.length})`);
process.exit(failures.length === 0 ? 0 : 1);
