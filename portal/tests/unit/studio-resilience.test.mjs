/* Regression tests for customer-reported issues (Dec 3, 2026):
   1. Stale Studio saves must not wipe patient-owned `added` peptides.
   2. Removing a prescribed pen must prune orphaned IDs from `dropped`.
   3. Custom dose units posted to /api/dose round-trip through /api/doses and /api/logged. */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tap-resilience-'));
process.env.CARD_STORE = 'file';
process.env.CARD_FILE = path.join(tmp, 'cards.json');
process.env.DOSE_FILE = path.join(tmp, 'doses.json');
process.env.SUB_FILE = path.join(tmp, 'subs.json');
process.env.FEED_FILE = path.join(tmp, 'feeds.json');
process.env.TOMBSTONE_FILE = path.join(tmp, 'tombstones.json');
process.env.STUDIO_PASSPHRASE = 'testpassphrase';

const now = new Date().toISOString();
const card = (slug, name, opts = {}) => Object.assign({
  slug, name, startDate: null, status: 'active', note: '',
  pens: [], added: [], dropped: [], archived: {}, createdAt: now, updatedAt: now,
}, opts);

fs.writeFileSync(path.join(tmp, 'cards.json'), JSON.stringify({
  'stale.a': card('stale.a', 'Stale Test', { pens: [{ template: 'ghk' }] }),
  'drop.a': card('drop.a', 'Drop Test', {
    pens: [{ template: 'tirz' }, { template: 'ghk' }],
    dropped: ['tirz'],
  }),
  'dose.a': card('dose.a', 'Dose Test', { pens: [{ template: 'tirz' }] }),
}, null, 2));

const { server } = await import('../../server.js');

let base;
let studioCookie;

async function req(method, pathname, { body, headers } = {}) {
  const res = await fetch(base + pathname, {
    method,
    headers: Object.assign(
      body !== undefined ? { 'Content-Type': 'application/json' } : {},
      headers || {},
    ),
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let parsed = text;
  if (text) { try { parsed = JSON.parse(text); } catch { /* not json */ } }
  return { status: res.status, headers: res.headers, body: parsed };
}

before(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  const r = await req('POST', '/api/session', { body: { passphrase: 'testpassphrase' } });
  studioCookie = r.headers.getSetCookie().find(c => c.startsWith('ca_studio=')).split(';')[0];
});

after(() => server.close());

test('a stale Studio PUT does not wipe peptides the patient added on her own card', async () => {
  // Studio loads the card before the patient adds NAD on her phone.
  const beforeCard = (await req('GET', '/api/cards/stale.a', { headers: { Cookie: studioCookie } })).body;
  assert.deepEqual(beforeCard.added, []);

  // Patient adds NAD on her own card.
  const addedRes = await req('POST', '/api/added/stale.a', {
    body: { added: [{ id: 'nad+xyz123', template: 'nad', startDate: '2026-12-03' }] },
  });
  assert.equal(addedRes.status, 200);
  assert.equal(addedRes.body.added.length, 1);

  // Studio saves an edit from its stale copy (adding BPC while `added` is still `[]`).
  const stalePayload = Object.assign({}, beforeCard, {
    pens: [...beforeCard.pens, { template: 'bpc' }],
  });
  const putRes = await req('PUT', '/api/cards/stale.a', {
    headers: { Cookie: studioCookie },
    body: stalePayload,
  });
  assert.equal(putRes.status, 200);

  // The clinician's new pen landed AND the patient's own added peptide survived.
  assert.equal(putRes.body.pens.length, 2);
  assert.equal(putRes.body.added.length, 1, 'patient-added peptide must not be wiped by stale Studio save');
  assert.equal(putRes.body.added[0].id, 'nad+xyz123');
});

test('removing a prescribed pen prunes its orphaned id from dropped', async () => {
  const existing = (await req('GET', '/api/cards/drop.a', { headers: { Cookie: studioCookie } })).body;
  assert.deepEqual(existing.dropped, ['tirz']);

  // Clinician removes tirz from pens, leaving only ghk, without manually editing dropped.
  const next = Object.assign({}, existing, { pens: [{ template: 'ghk' }] });
  const putRes = await req('PUT', '/api/cards/drop.a', {
    headers: { Cookie: studioCookie },
    body: next,
  });
  assert.equal(putRes.status, 200);
  assert.deepEqual(putRes.body.dropped, [], 'orphaned stopped pen id must be pruned when pen is removed');
});

test('a custom dose unit count persists through /api/dose, /api/doses, and /api/logged', async () => {
  const postRes = await req('POST', '/api/dose', {
    body: {
      slug: 'dose.a', template: 'tirz', pen: 'Tirzepatide', frequency: 'Weekly',
      units: 30, mg: 5.0, at: '2026-12-03T18:00:00.000Z', day: '2026-12-03',
    },
  });
  assert.equal(postRes.status, 200);

  const dosesRes = await req('GET', '/api/doses/dose.a', { headers: { Cookie: studioCookie } });
  assert.equal(dosesRes.status, 200);
  assert.equal(dosesRes.body.doses.length, 1);
  assert.equal(dosesRes.body.doses[0].units, 30);

  const loggedRes = await req('GET', '/api/logged/dose.a');
  assert.equal(loggedRes.status, 200);
  assert.deepEqual(loggedRes.body.days['2026-12-03'], ['tirz']);
});

test('removing a pen and saving records it in removedPens so it can be restored after save', async () => {
  const beforeCard = (await req('GET', '/api/cards/stale.a', { headers: { Cookie: studioCookie } })).body;
  // Remove the first pen (ghk) and save.
  const withoutGhk = Object.assign({}, beforeCard, {
    pens: beforeCard.pens.filter(p => p.template !== 'ghk'),
  });
  const putRes = await req('PUT', '/api/cards/stale.a', {
    headers: { Cookie: studioCookie },
    body: withoutGhk,
  });
  assert.equal(putRes.status, 200);
  assert.ok(Array.isArray(putRes.body.removedPens) && putRes.body.removedPens.length >= 1,
    'server records removed pen in removedPens');
  assert.equal(putRes.body.removedPens[0].pen.template, 'ghk');

  // Public patient view must not leak clinician-only removedPens history.
  const pubRes = await req('GET', '/api/card/stale.a');
  assert.equal(pubRes.status, 200);
  assert.equal(pubRes.body.removedPens, undefined, 'removedPens stays clinician-only');
});
