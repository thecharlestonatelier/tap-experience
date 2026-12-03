/* ==================================================================
   CARD STORE
   ------------------------------------------------------------------
   One interface, two backings. Firestore when the service is running on
   Cloud Run, a JSON file when it is running on a laptop — so the whole
   portal can be exercised end to end without a cloud project, and the
   thing that gets deployed is the thing that was tested.

   A record is small on purpose:

     {
       slug:      "phil.h-4k9",
       name:      "Phillip",          // what the portal greets him with
       pens:      [ { template: "tirz" },
                    { template: "glow", phases: [...] } ],
       startDate: "2026-08-13",
       status:    "active" | "blank" | "retired",
       note:      "",                 // clinician-only, never sent to the card
       createdAt, updatedAt
     }

   `pens` carries template ids, not expanded pens. The dosing maths lives
   in templates.json next to the portal, so correcting a concentration
   fixes every patient at once instead of every record needing a rewrite.
   ================================================================== */

const { isValidSlug, normalizeSlug } = require('../lib/slug');
const { sanitizeVisits } = require('../lib/services');
const { fileJson } = require('./file-json');

const COLLECTION = process.env.CARD_COLLECTION || 'cards';

/* ---------- shared shaping ---------- */

function nowIso() { return new Date().toISOString(); }

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_BAND = /^([01]\d|2[0-3]):[0-5]\d$/;
const DROPPED_ID = /^[A-Za-z0-9#._+-]{1,48}$/;
const CARD_STATUSES = ['active', 'blank', 'retired'];

/* A valid ISO day, or empty. */
function validDateOrEmpty(value) {
  return ISO_DATE.test(value || '') ? value : '';
}

/* The per-pen hour she takes it: "morning" -> "08:00". Keys are capped and
   only a valid HH:MM survives. Shared by the card's settings and its state. */
function parseTimeBands(input) {
  const times = {};
  const src = (input.times && typeof input.times === 'object' && !Array.isArray(input.times)) ? input.times : {};
  Object.keys(src).slice(0, 6).forEach(band => {
    const v = String(src[band] || '');
    if (TIME_BAND.test(v)) times[String(band).slice(0, 16)] = v;
  });
  return times;
}

/* A save changes nothing when the start day and the times both match what
   the card already holds. */
function settingsUnchanged(next, prev) {
  return next.startDate === (prev.startDate || '') &&
         JSON.stringify(next.times) === JSON.stringify(prev.times || {}) &&
         JSON.stringify(next.penTimes) === JSON.stringify(prev.penTimes || {});
}

function emptySettings(settings) {
  return !settings.rev && !settings.startDate &&
         !Object.keys(settings.times).length &&
         !Object.keys(settings.penTimes || {}).length;
}

/* Whatever the dashboard posts, only these fields are ever stored. */
/* Counters live on the record but are not editable from the dashboard, so
   every save has to carry them forward or a card's history resets the first
   time its protocol is changed. */
function carryCounters(out, existing) {
  if (!existing) return out;
  if (existing.taps != null) out.taps = Number(existing.taps) || 0;
  if (existing.firstSeen) out.firstSeen = existing.firstSeen;
  if (existing.lastSeen) out.lastSeen = existing.lastSeen;
  if (existing.days) out.days = existing.days;
  // What her phone last reported. It is hers, not the dashboard's, so a
  // save from Card Studio must never overwrite it.
  if (existing.state) out.state = existing.state;
  // Who activated the card. Set once by /api/activate, never by the
  // dashboard — a save from Card Studio must not wipe the link.
  if (existing.activatedBy) out.activatedBy = existing.activatedBy;
  return out;
}

/* ---------- what the atelier sets on her behalf ----------
   Her start day and the hour she takes each pen have always lived on her
   phone, which is right — she is the one who knows. But when she rings to
   say the reminder is coming at the wrong time, there was no way to
   change it from here.

   These are the same two settings, held on the card. `rev` is what makes
   it safe: the phone remembers the last rev it applied, so a value set
   here lands once and her own later choice is not stamped on again at
   every open. Leave a field empty and the phone keeps deciding. */
/* The settings the card already holds, or an empty object. */
function settingsOf(existing) { return (existing && existing.settings) || {}; }

function sanitizeSettings(input, existing) {
  const prev = settingsOf(existing);
  if (!input || typeof input !== 'object') return prev.rev ? prev : undefined;

  const times = parseTimeBands(input);
  const baseRev = Number(prev.rev) || 0;

  const penTimes = {};
  const penSrc = (input.penTimes && typeof input.penTimes === 'object' && !Array.isArray(input.penTimes)) ? input.penTimes : {};
  Object.keys(penSrc).slice(0, 12).forEach(penId => {
    const v = String(penSrc[penId] || '');
    if (/^([01]\d|2[0-3]):[0-5]\d$/.test(v)) penTimes[String(penId).slice(0, 16)] = v;
  });
  const out = {
    startDate: validDateOrEmpty(input.startDate),
    times,
    penTimes,
    rev: baseRev
  };

  // A new rev only when something actually changed, so opening the editor
  // and saving does not keep re-stamping her phone.
  //
  // `force` is the exception, and it is the case that matters most: her
  // phone has drifted to something the card never said, and the atelier
  // wants the card's own values put back. Nothing has "changed" in the
  // form — it already reads what it should — so without this there would
  // be no way to send it.
  if (!settingsUnchanged(out, prev) || input.force) out.rev = baseRev + 1;
  if (emptySettings(out)) return undefined;
  return out;
}

/* ---------- what her phone says it is showing ----------
   Reported by the card itself, because the card is what does the dosing
   arithmetic. The dashboard shows this rather than recomputing it, so
   what the atelier reads is what she is actually looking at. */
function sanitizeState(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const str = (v, n) => String(v == null ? '' : v).slice(0, n);

  return {
    startDate: validDateOrEmpty(input.startDate),
    times: parseTimeBands(input),
    tz: str(input.tz, 60),
    rev: Number(input.rev) || 0,
    reminders: !!input.reminders,
    homeScreen: !!input.homeScreen,
    today: (Array.isArray(input.today) ? input.today : []).slice(0, 8).map(d => ({
      pen: str(d.pen, 40),
      template: str(d.template, 24),
      phase: str(d.phase, 40),
      units: Number(d.units) || 0,
      mg: Number(d.mg) || 0,
      at: /^([01]\d|2[0-3]):[0-5]\d$/.test(d.at || '') ? d.at : '',
      rest: !!d.rest
    })),
    supply: (Array.isArray(input.supply) ? input.supply : []).slice(0, 8).map(s => ({
      template: str(s.template, 24),
      dosesLeft: Number(s.dosesLeft) || 0,
      lastDose: /^\d{4}-\d{2}-\d{2}$/.test(s.lastDose || '') ? s.lastDose : '',
      // Each pen has its own start day now, so the one in `startDate`
      // above is only the protocol's default.
      startDate: /^\d{4}-\d{2}-\d{2}$/.test(s.startDate || '') ? s.startDate : ''
    })),
    at: nowIso()
  };
}

/* The display name in order of authority: what was typed, then the first
   and last names the dashboard mints cards from, then the name the record
   already had. An explicitly empty or whitespace-only name counts as "not
   typed" — otherwise clearing the name would silently leave a prescribed
   card nameless. */
function deriveName(input, existing) {
  const typed = String(input.name ?? '').trim();
  const derived = (input.firstName || input.lastName)
    ? [input.firstName, input.lastName]
        .map(x => String(x ?? '').trim())
        .filter(Boolean)
        .join(' ')
    : '';
  return String(typed || derived || (existing ? existing.name : '')).trim().slice(0, 60);
}

function resolveStartDate(input, existing) {
  if (ISO_DATE.test(input.startDate || '')) return input.startDate;
  return existing ? existing.startDate : null;
}

/* The status before name/pens are known. A retired card is the atelier's
   word and is never second-guessed; otherwise the status is settled after
   the record is built. */
function pickStatus(input, existing) {
  if (CARD_STATUSES.includes(input.status)) return input.status;
  return existing ? existing.status : null;
}

function settleStatus(status, rec) {
  if (status === 'retired') return 'retired';
  return (rec.name || rec.pens.length || rec.added.length) ? 'active' : 'blank';
}

function sanitizePens(list, existing) {
  if (Array.isArray(list)) return list.slice(0, 8).map(sanitizePen).filter(Boolean);
  return existing ? existing.pens : [];
}

function sanitizeAddedList(list, existing) {
  if (Array.isArray(list)) return list.slice(0, 8).map(sanitizeAdded).filter(Boolean);
  return existing ? (existing.added || []) : [];
}

function sanitizeDropped(list, existing) {
  if (!Array.isArray(list)) return existing ? (existing.dropped || []) : [];
  return list.slice(0, 8).map(id => String(id || '')).filter(id => DROPPED_ID.test(id));
}

/* Pens she has archived. A map of pen id -> ISO instant, kept apart from
   `dropped` (still prescribed, stopped) and from the pens themselves: the
   dose log and the prescription stay, only the active schedule loses it. */
function sanitizeArchived(input, existing) {
  const prev = (existing && existing.archived) || {};
  if (!input || typeof input !== 'object' || Array.isArray(input)) return prev;
  const out = {};
  Object.keys(input).slice(0, 32).forEach(id => {
    if (!DROPPED_ID.test(id)) return;
    const at = String(input[id] || '');
    // A malformed or empty timestamp is not an archive. The server stamps
    // the real value; a stray empty map entry must not hide a pen.
    if (!/^\d{4}-\d{2}-\d{2}T/.test(at)) return;
    out[id] = at;
  });
  return out;
}

function sanitizeVisitsList(list, existing) {
  if (Array.isArray(list)) return sanitizeVisits(list);
  return existing ? (existing.visits || []) : [];
}

/* Pens the atelier removed by mistake and saved. The whole pen — custom
   phases, its own start day — is kept so reopening the card can put it back
   exactly as it was, with the hour it was taken, if one was set. Capped
   like every other list on the record, and never sent to her phone. */
function sanitizeRemovedPens(list, existing) {
  if (!Array.isArray(list)) {
    return existing && Array.isArray(existing.removedPens) ? existing.removedPens : [];
  }
  return list.slice(0, 10).map(r => {
    if (!r || typeof r !== 'object') return null;
    const pen = sanitizePen(r.pen);
    if (!pen) return null;
    const out = { pen };
    if (typeof r.penTime === 'string' && TIME_BAND.test(r.penTime)) out.penTime = r.penTime;
    out.removedAt = typeof r.removedAt === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(r.removedAt)
      ? r.removedAt : nowIso();
    return out;
  }).filter(Boolean);
}

function sanitize(input, existing = null) {
  const rec = {
    slug: normalizeSlug(input.slug || (existing && existing.slug)),
    name: deriveName(input, existing),
    startDate: resolveStartDate(input, existing),
    status: pickStatus(input, existing),
    note: String(input.note ?? (existing ? existing.note : '')).slice(0, 500),
    pens: sanitizePens(input.pens, existing),
    // What the patient put on her own card. Kept apart from `pens` on
    // purpose: `pens` is what the atelier prescribed, and a tapped card
    // must never be able to rewrite that. This list she owns.
    added: sanitizeAddedList(input.added, existing),
    // Prescribed pens the patient has taken off her own schedule. Her
    // removal is recorded here rather than by deleting from `pens`, so
    // what was prescribed stays legible and the atelier can see what she
    // stopped and put it back.
    dropped: sanitizeDropped(input.dropped, existing),
    // Finished or expired pens she has archived. Kept on the record so the
    // studio can restore one, while the patient app filters it out.
    archived: sanitizeArchived(input.archived, existing),
    // Aesthetic treatments given in the room. The atelier's record, not
    // the patient's — a tapped card cannot reach this.
    visits: sanitizeVisitsList(input.visits, existing),
    createdAt: existing ? existing.createdAt : nowIso(),
    updatedAt: nowIso()
  };
  const settings = sanitizeSettings(input.settings, existing);
  if (settings) rec.settings = settings;
  // Only kept when there is something to restore. An empty list is omitted
  // rather than stored, so clearing the last entry clears the field.
  const removedPens = sanitizeRemovedPens(input.removedPens, existing);
  if (removedPens.length) rec.removedPens = removedPens;
  // A card is blank until it has someone's name, a prescribed pen, or a
  // pen she added herself — and only then. Saying so here means the
  // dashboard never has to remember to set it, and a patient who starts
  // using an unassigned tag becomes visible exactly the way a prescribed
  // card is.
  rec.status = settleStatus(rec.status, rec);
  return carryCounters(rec, existing);
}

/* A peptide the patient added herself. She chose it from the library on
   her own card, so it carries only what the card needs to draw it back:
   which template, under which id, from which day. No phases — a pen she
   added runs the template's own titration. */
function sanitizeAdded(rec) {
  if (!rec || typeof rec.template !== 'string' || typeof rec.id !== 'string') return null;
  if (!/^[A-Za-z0-9+._-]{1,48}$/.test(rec.id)) return null;
  const out = { id: rec.id, template: rec.template.slice(0, 24) };
  if (rec.startDate && /^\d{4}-\d{2}-\d{2}$/.test(rec.startDate)) out.startDate = rec.startDate;
  return out;
}

function sanitizePhases(phases) {
  return phases.slice(0, 12).map(ph => ({
    name: String(ph.name || '').slice(0, 40),
    units: Number(ph.units) || 0,
    days: ph.days == null ? null : (Number(ph.days) || null)
  })).filter(ph => ph.units > 0);
}

function sanitizeSchedule(schedule) {
  if (schedule.weekly) {
    return { weekly: true, day: Math.min(7, Math.max(1, Number(schedule.day) || 1)) };
  }
  return { on: Number(schedule.on) || 5, off: Number(schedule.off) || 2 };
}

function sanitizePen(pen) {
  if (!pen || typeof pen.template !== 'string') return null;
  const out = { template: pen.template.slice(0, 24) };

  // Phases are optional — without them the template's own titration stands.
  if (Array.isArray(pen.phases) && pen.phases.length) {
    out.phases = sanitizePhases(pen.phases);
  }
  if (pen.schedule && typeof pen.schedule === 'object') {
    out.schedule = sanitizeSchedule(pen.schedule);
  }
  if (pen.startDate && ISO_DATE.test(pen.startDate)) out.startDate = pen.startDate;
  return out;
}

/* What a tapped card is allowed to see. The clinician's note, the
   treatment record (`visits`), and who activated the card stay on the
   clinician's side of the wire — the card itself has no use for them. */
function publicView(rec) {
  if (!rec) return null;
  return {
    slug: rec.slug,
    name: rec.name || '',
    status: rec.status,
    startDate: rec.startDate || null,
    pens: rec.pens || [],
    added: rec.added || [],
    dropped: rec.dropped || [],
    archived: rec.archived || {},
    // Her own settings, so the card can adopt anything the atelier
    // changed for her. Not the state report — that came from her phone
    // and it has no use for it back.
    settings: rec.settings || null
  };
}

/* ---------- Firestore (Cloud Run) ---------- */

function firestoreStore() {
  // Required lazily so a laptop without the dependency can still run the
  // file store, and so a missing credential fails loudly at first use.
  const { Firestore } = require('@google-cloud/firestore');
  const db = new Firestore({ ignoreUndefinedProperties: true });
  const col = db.collection(COLLECTION);

  return {
    kind: 'firestore',
    // Cheapest question that still proves the credential works. Naming the
    // store is not the same as being able to reach it — a service account
    // without roles/datastore.user reports "firestore" and denies every
    // write, which looks like a broken dashboard rather than an IAM gap.
    async ping() { await col.limit(1).get(); },
    async get(slug) {
      const snap = await col.doc(normalizeSlug(slug)).get();
      return snap.exists ? snap.data() : null;
    },
    async list() {
      const snap = await col.orderBy('updatedAt', 'desc').limit(500).get();
      return snap.docs.map(d => d.data());
    },
    async put(rec) {
      await col.doc(rec.slug).set(rec);
      return rec;
    },
    async remove(slug) {
      await col.doc(normalizeSlug(slug)).delete();
    },
    // A tap must never clobber an edit saved a moment earlier, so this is a
    // merge of three counters rather than a write of the record.
    async touch(slug, day) {
      const { FieldValue } = require('@google-cloud/firestore');
      await col.doc(normalizeSlug(slug)).set({
        taps: FieldValue.increment(1),
        lastSeen: nowIso(),
        days: { [day]: FieldValue.increment(1) }
      }, { merge: true });
    },
    // Same reasoning: her phone reporting in while the dashboard is being
    // saved must not undo the save.
    async setState(slug, state) {
      await col.doc(normalizeSlug(slug)).set({ state }, { merge: true });
    },
    // Link a card to a Google account, exactly once. A second POST with
    // the same uid verifies and writes nothing; a different uid is
    // refused and the card is never taken from its owner. A transaction
    // rather than a plain merge, so two first taps racing cannot both
    // claim the card.
    async activate(slug, activatedBy) {
      const doc = col.doc(normalizeSlug(slug));
      return await db.runTransaction(async tx => {
        const snap = await tx.get(doc);
        const existing = snap.exists ? snap.data() : null;
        if (!existing) return { result: 'missing' };
        if (existing.activatedBy) {
          return existing.activatedBy.uid === activatedBy.uid
            ? { result: 'verified' }
            : { result: 'blocked' };
        }
        tx.set(doc, { activatedBy }, { merge: true });
        return { result: 'linked' };
      });
    },
    // The clinician's remedy for a wrong first link: remove the field
    // and nothing else, so the next sign-in links the card again.
    async unlink(slug) {
      const { FieldValue } = require('@google-cloud/firestore');
      await col.doc(normalizeSlug(slug)).update({ activatedBy: FieldValue.delete() });
    }
  };
}

/* ---------- JSON file (local) ---------- */

function fileStore(file) {
  const path = require('node:path');
  const target = file || path.join(__dirname, '..', '.data', 'cards.json');
  const { readAll, writeAll } = fileJson(target);

  return {
    kind: 'file',
    file: target,
    async ping() { writeAll(readAll()); },
    async get(slug) { return readAll()[normalizeSlug(slug)] || null; },
    async list() {
      return Object.values(readAll())
        .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
    },
    async put(rec) {
      const all = readAll();
      all[rec.slug] = rec;
      writeAll(all);
      return rec;
    },
    async remove(slug) {
      const all = readAll();
      delete all[normalizeSlug(slug)];
      writeAll(all);
    },
    async touch(slug, day) {
      const all = readAll(), s = normalizeSlug(slug), rec = all[s];
      if (!rec) return;
      rec.taps = (Number(rec.taps) || 0) + 1;
      rec.lastSeen = nowIso();
      rec.days = rec.days || {};
      rec.days[day] = (Number(rec.days[day]) || 0) + 1;
      writeAll(all);
    },
    async setState(slug, state) {
      const all = readAll(), s = normalizeSlug(slug);
      if (!all[s]) return;
      all[s].state = state;
      writeAll(all);
    },
    async activate(slug, activatedBy) {
      const all = readAll(), s = normalizeSlug(slug), rec = all[s];
      if (!rec) return { result: 'missing' };
      if (rec.activatedBy) {
        return rec.activatedBy.uid === activatedBy.uid
          ? { result: 'verified' }
          : { result: 'blocked' };
      }
      rec.activatedBy = activatedBy;
      writeAll(all);
      return { result: 'linked' };
    },
    async unlink(slug) {
      const all = readAll(), s = normalizeSlug(slug), rec = all[s];
      if (!rec) return false;
      delete rec.activatedBy;
      writeAll(all);
      return true;
    }
  };
}

/* ---------- selection ---------- */

function openStore() {
  const want = process.env.CARD_STORE
    || (process.env.GOOGLE_CLOUD_PROJECT || process.env.K_SERVICE ? 'firestore' : 'file');
  return want === 'firestore' ? firestoreStore() : fileStore(process.env.CARD_FILE);
}

/* Guard rails the routes share. */
function assertSlug(slug) {
  const s = normalizeSlug(slug);
  if (!isValidSlug(s)) {
    const err = new Error('invalid_slug');
    err.status = 400;
    throw err;
  }
  return s;
}

module.exports = { openStore, sanitize, sanitizePen, publicView, assertSlug,
                   carryCounters, sanitizeState, COLLECTION };
