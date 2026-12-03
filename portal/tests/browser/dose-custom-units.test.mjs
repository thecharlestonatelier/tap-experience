/* Browser regression test for patient dose logging with custom units (Dec 3, 2026):
   - Confirmation modal pre-fills the scheduled units in an editable input.
   - Patient can enter the actual units taken (e.g., holding at 30 instead of 32).
   - Logging shows the gold checkmark ("Already logged"), persists the actual
     units to /api/doses, and keeps the checkmark after reload. */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { startPortal, seedCard } from './harness.mjs';

let portal;
let browser;

before(async () => {
  portal = await startPortal();
  browser = await chromium.launch();
});

after(async () => {
  await browser?.close();
  portal?.stop();
});

function todayIso() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

test('patient can adjust units when logging a dose, sees checkmark, and actual units are saved', async () => {
  const slug = `cst${Date.now().toString(36)}.t`;
  const today = todayIso();
  const { cookie } = await seedCard(portal.base, {
    slug, name: 'Custom Units', status: 'active',
    pens: [{ template: 'glow', startDate: today }],
    settings: { startDate: today, times: {}, rev: 1 },
  });

  const ctx = await browser.newContext({ viewport: { width: 420, height: 900 }, serviceWorkers: 'block' });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.route('**/assets/auth-gate.js', route =>
    route.fulfill({
      status: 200,
      contentType: 'text/javascript; charset=utf-8',
      body: 'export async function ensureActivated() { return "open"; } window.__authGate = { ensureActivated };',
    }));

  await page.goto(`${portal.base}/ritual.html?c=${slug}`);
  await page.waitForSelector('[data-log]', { timeout: 20000 });

  await page.click('[data-log]');
  await page.waitForSelector('#scrim.open', { timeout: 5000 });

  // Editable units input is visible and pre-filled with the scheduled dose.
  const unitsInput = page.locator('#logUnits');
  await unitsInput.waitFor({ state: 'visible', timeout: 5000 });
  const scheduled = Number(await unitsInput.inputValue());
  assert.ok(scheduled > 0, 'scheduled units are pre-filled');

  const actual = scheduled === 15 ? 12 : 15;
  await unitsInput.fill(String(actual));
  await page.click('#modalConfirm');

  // Checkmark button ("Already logged") appears immediately.
  await page.waitForSelector('.btn-done .au-check', { timeout: 10000 });
  const btnText = await page.locator('.btn-done').innerText();
  assert.match(btnText, /Already logged/i);

  // Server recorded the actual units entered, not the scheduled default.
  const dosesRes = await fetch(`${portal.base}/api/doses/${slug}`, {
    headers: { Cookie: cookie },
  }).then(r => r.json());
  assert.equal(dosesRes.doses.length, 1);
  assert.equal(dosesRes.doses[0].units, actual, 'server stored the patient-entered unit count');

  // Reloading the page preserves the checkmark from /api/logged/:slug.
  await page.reload();
  await page.waitForSelector('.btn-done .au-check', { timeout: 20000 });

  assert.deepEqual(errors, []);
  await ctx.close();
});
