/* Browser regression tests for Card Studio resilience (Dec 3, 2026):
   1. Expired session (401) on Save re-prompts sign-in without losing unsaved edits.
   2. Server error (500) on Save shows an error toast with no unhandled rejection.
   3. Stopped pens can be dismissed/removed from the card in Studio.
   4. Removing a pen in Studio offers an Undo action before Save. */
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

async function openStudio(slug) {
  const ctx = await browser.newContext({ viewport: { width: 1200, height: 900 }, serviceWorkers: 'block' });
  await ctx.request.post(`${portal.base}/api/session`, { data: { passphrase: 'testpassphrase' } });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.goto(`${portal.base}/studio/`);
  await page.waitForSelector(`tr[data-slug="${slug}"]`, { timeout: 15000 });
  await page.click(`tr[data-slug="${slug}"]`);
  await page.waitForSelector('#editor[open]', { timeout: 10000 });
  return { ctx, page, errors };
}

const readCard = (slug, cookie) =>
  fetch(`${portal.base}/api/cards/${slug}`, { headers: { Cookie: cookie } }).then(r => r.json());

test('expired session (401) on Save shows sign-in gate, preserves edits, and saves after re-auth', async () => {
  const slug = `exp${Date.now().toString(36)}.t`;
  const { cookie } = await seedCard(portal.base, {
    slug, name: 'Expired Session', status: 'active',
    pens: [{ template: 'ghk' }],
  });

  const { ctx, page, errors } = await openStudio(slug);
  await page.selectOption('#penPick', 'bpc');
  await page.click('#addPen');
  assert.equal(await page.locator('#penList .pen-row').count(), 2);

  // Simulate 12-hour cookie expiry while the editor is still open.
  await ctx.clearCookies();

  await page.click('#saveCard');

  // Must surface the sign-in gate (or re-auth prompt) with no unhandled pageerror.
  await page.waitForSelector('#gate:not([hidden])', { timeout: 5000 });
  assert.deepEqual(errors, [], '401 on Save must not throw an unhandled rejection');

  // Re-authenticate through the gate; the editor and unsaved BPC pen should still be intact.
  await page.fill('#pass', 'testpassphrase');
  await page.click('#signIn');
  await page.waitForSelector('#gate', { state: 'hidden', timeout: 5000 });

  // Editor still holds both pens and Save now succeeds.
  assert.equal(await page.locator('#penList .pen-row').count(), 2, 'unsaved edits must survive re-auth');
  await page.click('#saveCard');
  await page.waitForSelector('#editor', { state: 'hidden', timeout: 5000 });

  const saved = await readCard(slug, cookie);
  assert.equal(saved.pens.length, 2);
  assert.equal(saved.pens[1].template, 'bpc');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('server 500 on Save shows a visible error toast and keeps the editor open', async () => {
  const slug = `err${Date.now().toString(36)}.t`;
  await seedCard(portal.base, {
    slug, name: 'Server Error', status: 'active',
    pens: [{ template: 'ghk' }],
  });

  const { ctx, page, errors } = await openStudio(slug);
  await page.route(`**/api/cards/${slug}`, route => {
    if (route.request().method() === 'PUT') {
      return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'boom' }) });
    }
    return route.continue();
  });

  await page.fill('#editNote', 'will fail');
  await page.click('#saveCard');

  await page.waitForSelector('#toast.on', { timeout: 5000 });
  const toastText = await page.locator('#toast').innerText();
  assert.match(toastText, /could not save/i, 'toast explains the save failure');
  assert.equal(await page.locator('#editor[open]').count(), 1, 'editor stays open so edits are not lost');
  assert.deepEqual(errors, [], '500 on Save must not throw an unhandled rejection');
  await ctx.close();
});

test('stopped pen can be dismissed/removed cleanly from Studio', async () => {
  const slug = `stp${Date.now().toString(36)}.t`;
  const { cookie } = await seedCard(portal.base, {
    slug, name: 'Stopped Pen', status: 'active',
    pens: [{ template: 'tirz' }, { template: 'ghk' }],
  });
  // Patient stops tirz on her card.
  await fetch(`${portal.base}/api/added/${slug}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ dropped: ['tirz'] }),
  });

  const { ctx, page, errors } = await openStudio(slug);
  const dismissBtn = page.locator('[data-dismiss-stopped="tirz"]');
  assert.equal(await dismissBtn.count(), 1, 'stopped pen row has a Remove/Dismiss button');

  await dismissBtn.click();
  // Stopped banner disappears and tirz is removed from prescribed pens.
  assert.equal(await page.locator('[data-dismiss-stopped="tirz"]').count(), 0);
  await page.click('#saveCard');
  await page.waitForSelector('#editor', { state: 'hidden', timeout: 5000 });

  const saved = await readCard(slug, cookie);
  assert.deepEqual(saved.pens.map(p => p.template), ['ghk']);
  assert.deepEqual(saved.dropped, []);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('removing a pen in Studio provides an Undo button that restores it', async () => {
  const slug = `und${Date.now().toString(36)}.t`;
  const { cookie } = await seedCard(portal.base, {
    slug, name: 'Undo Pen', status: 'active',
    pens: [{ template: 'ghk' }, { template: 'bpc' }],
  });

  const { ctx, page, errors } = await openStudio(slug);
  page.on('dialog', d => d.accept());

  // Remove the first pen (ghk).
  await page.click('#penList [data-drop="0"]');
  assert.equal(await page.locator('#penList [data-drop]').count(), 1, 'only one active pen remains');

  // An Undo button appears for the removed pen.
  const undoBtn = page.locator('[data-undo-drop]').first();
  await undoBtn.waitFor({ state: 'visible', timeout: 5000 });
  await undoBtn.click();

  // Both pens are back in order.
  assert.equal(await page.locator('#penList [data-drop]').count(), 2, 'Undo restored the removed pen');
  await page.click('#saveCard');
  await page.waitForSelector('#editor', { state: 'hidden', timeout: 5000 });

  const saved = await readCard(slug, cookie);
  assert.deepEqual(saved.pens.map(p => p.template), ['ghk', 'bpc']);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('a pen removed and saved on the wrong patient can be restored after reopening the card', async () => {
  const slug = `pst${Date.now().toString(36)}.t`;
  const { cookie } = await seedCard(portal.base, {
    slug, name: 'Wrong Patient', status: 'active',
    pens: [{ template: 'ghk', startDate: '2026-11-01', phases: [{ name: 'Custom', units: 22, days: 14 }] }, { template: 'bpc' }],
  });

  const { ctx, page, errors } = await openStudio(slug);
  page.on('dialog', d => d.accept());

  // Accidentally remove GHK-Cu and hit Save.
  await page.click('#penList [data-drop="0"]');
  await page.click('#saveCard');
  await page.waitForSelector('#editor', { state: 'hidden', timeout: 5000 });

  let saved = await readCard(slug, cookie);
  assert.deepEqual(saved.pens.map(p => p.template), ['bpc'], 'ghk was removed and saved');

  // Later, reopen the patient's card and click Restore in Recently removed.
  await page.click(`tr[data-slug="${slug}"]`);
  await page.waitForSelector('#editor[open]', { timeout: 10000 });
  const restoreBtn = page.locator('[data-restore-removed="0"]');
  await restoreBtn.waitFor({ state: 'visible', timeout: 5000 });
  await restoreBtn.click();

  await page.click('#saveCard');
  await page.waitForSelector('#editor', { state: 'hidden', timeout: 5000 });

  saved = await readCard(slug, cookie);
  assert.ok(saved.pens.some(p => p.template === 'ghk' && p.startDate === '2026-11-01' && p.phases?.[0]?.units === 22),
    'restored pen retains its original startDate and custom phases');
  assert.deepEqual(saved.removedPens || [], [], 'restored entry is cleared from removedPens');
  assert.deepEqual(errors, []);
  await ctx.close();
});
