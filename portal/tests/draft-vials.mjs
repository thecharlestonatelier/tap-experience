/* The nine vials added for review, December 2026.

   Copied exactly: the unit numbers are the dose and must survive the
   engine untouched — the engine overwrites units from mg whenever a phase
   carries mg, so these carry none. Every one is a draft, and a draft must
   be unreachable from every patient-facing picker until the physician
   approves it. And adding them must not change how any existing product
   resolves: short names share a lookup table with ids, and a collision
   silently swaps one product for another. */
import { chromium } from 'playwright';

const BASE = process.env.BASE || 'http://localhost:8094';
let bad = 0;
const check = (n, ok, x = '') => {
  console.log(`${ok ? '  ok  ' : ' FAIL '} ${n}${x ? ' — ' + x : ''}`);
  if (!ok) bad++;
};

const STATED = {
  cjcipa2x:  [20, 25, 30],
  tesaipa2x: [15, 25, 45],
  cjcnodac:  [12, 16, 20],
  ipa:       [20, 30, 15],
  bpc5ml:    [12.5, 25, 16.7],
  ghk5ml:    [10, 20, 30],
  glow42:    [10, 15, 20],
  glow45:    [11, 22, 33],
  epitalon:  [50, 75, 100],
  aod:       [25]
};

const br = await chromium.launch();
const p = await br.newPage();
p.on('pageerror', e => { console.log(' FAIL  page error — ' + e.message); bad++; });
await p.goto(`${BASE}/ritual.html#Test~ghk`);
await p.waitForFunction(() => typeof loadTemplates === 'function', null, { timeout: 15000 });

const T = await p.evaluate(async () => (await loadTemplates()).templates);
const by = id => T.find(t => t.id === id);

/* --- copied exactly --- */
console.log('\n  stated vs what the engine computes from the units:');
for (const [id, units] of Object.entries(STATED)) {
  const t = by(id);
  if (!t) { check(`${id} exists`, false); continue; }
  const got = t.phases.map(ph => ph.units);
  check(`${id.padEnd(10)} units kept exactly`, JSON.stringify(got) === JSON.stringify(units),
        `${got.join(' / ')}`);
  for (const ph of t.phases) {
    console.log(`         ${id.padEnd(10)} ${ph.name.padEnd(8)} ${String(ph.units).padStart(5)}u` +
                `  stated ${String(ph.stated).padEnd(11)} engine ${ph.mg} mg`);
  }
  check(`${id.padEnd(10)} is a draft`, t.draft === true);
}

/* --- drafts reach no patient picker --- */
const pickable = await p.evaluate(async () => {
  window.TEMPLATES = await loadTemplates();
  window.PENS = [];
  return addableTemplates().map(t => t.id);
});
const leaked = Object.keys(STATED).filter(id => pickable.includes(id));
check('no draft in the patient\'s "+" picker', !leaked.length, leaked.join(', '));
check('and no retired template either', !pickable.includes('nad'), pickable.join(', '));

/* --- nothing existing resolves differently --- */
const existing = ['glow', 'wolverine', 'nadvial', 'bpc', 'ghk', 'cjcipa', 'tesa', 'semax', 'tirz'];
for (const id of existing) {
  const resolved = await p.evaluate(async id => {
    const t = await loadTemplates();
    return hydrateRecord({ name: 'X', pens: [{ template: id }] }, t).protocol.pens[0].template;
  }, id);
  check(`existing "${id}" still resolves to itself`, resolved === id, resolved);
}

/* --- a vial dose is said in units, never clicks, and drawn on the BD
       syringe — on every vial card, drafts included --- */
for (const short of ['nad', 'aod', 'epi', 'g45', 'cnd']) {
  const q = await (await br.newContext({ viewport: { width: 420, height: 1300 } })).newPage();
  const errs = [];
  q.on('pageerror', e => errs.push(e.message));
  await q.goto(`${BASE}/ritual.html#Test~${short}`);
  await q.waitForFunction(() => typeof PENS !== 'undefined' && PENS.length, null, { timeout: 15000 });
  await q.evaluate(() => { try { closeStartPicker(); } catch {} });
  await q.waitForTimeout(400);
  const r = await q.evaluate(() => {
    const card = document.querySelector('#todayStack .dose-card');
    const pen = PENS[0];
    return {
      body: document.body.innerText,
      unitWord: !!(card && card.querySelector('.dial-unit')),
      drawn: !!(card && card.querySelector('.syr')),
      caption: card ? (card.querySelector('.syr-wrap .dial-sub') || {}).textContent || '' : '',
      rhythm: doseUnits(pen, 5),
      units: card ? Number(card.querySelector('.dial-num').textContent) : null
    };
  });
  check(`${short.padEnd(3)} page draws without error`, !errs.length, errs.join('; '));
  check(`${short.padEnd(3)} never says clicks, undefined or NaN`,
        !/click|undefined|NaN/i.test(r.body),
        (r.body.match(/.{0,30}(click|undefined|NaN).{0,30}/i) || [''])[0]);
  check(`${short.padEnd(3)} says "units" beside the dose`, r.unitWord && r.rhythm === '5 units');
  if (r.units != null && r.units <= 50) {
    check(`${short.padEnd(3)} draws the dose on the 50-unit BD syringe`,
          r.drawn && /50-unit BD insulin syringe/.test(r.caption), r.caption);
  }
}

/* --- a dose the syringe cannot hold is never drawn at the wrong mark --- */
check('75 units draws no 50-unit syringe', await p.evaluate(() => syringeFigure(75) === ''));
check('and 50 units still draws', await p.evaluate(() => syringeFigure(50).length > 0));

/* --- a blank vial size is unknown, not invented --- */
const aodReport = await p.evaluate(async () => {
  const t = await loadTemplates();
  window.CFG = hydrateRecord({ name: 'X', pens: [{ template: 'aod' }] }, t);
  window.PENS = CFG.protocol.pens;
  return stateReport().supply;
});
check('AOD reports no supply while its vial size is blank', aodReport.length === 0,
      JSON.stringify(aodReport));
check('AOD keeps vial size and water blank',
      !by('aod').vialMg && !by('aod').diluentMl && !by('aod').volumeMl);

await br.close();
console.log(bad ? `\n${bad} failing` : '\nall good');
process.exit(bad ? 1 : 0);
