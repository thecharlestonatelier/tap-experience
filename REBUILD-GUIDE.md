# The Charleston Atelier — Tap Card Patient Portal

## Complete Rebuild Guide

This file covers the whole system: what it does, how it is built, the dosing
maths, every screen, every API route, how it is deployed, and the mistakes
already made so the rebuild does not repeat them.

It reflects branch `claude/jessica-nfc-patient-portal-4nxcmj` of
`thecharlestonatelier/tap-experience` as of December 2026.

> **Privacy:** this document contains no patient names, no clinical records, no
> passwords, no API keys and no secrets. Keep it that way. Never paste a real
> secret or patient record into another AI tool. Secrets live in Google Secret
> Manager, and this guide only names them.

---

## Contents

1. [What this is](#1-what-this-is)
2. [How to use this guide with another AI tool](#2-how-to-use-this-guide-with-another-ai-tool)
3. [Architecture](#3-architecture)
4. [Hosting and infrastructure](#4-hosting-and-infrastructure)
5. [Repository layout](#5-repository-layout)
6. [The data model](#6-the-data-model)
7. [The dosing engine (the maths)](#7-the-dosing-engine-the-maths)
8. [The peptide catalogue](#8-the-peptide-catalogue)
9. [Aesthetic treatments and cadences](#9-aesthetic-treatments-and-cadences)
10. [The patient's side: screens and flows](#10-the-patients-side-screens-and-flows)
11. [Card Studio: the atelier's dashboard](#11-card-studio-the-ateliers-dashboard)
12. [Sign-in (Firebase Authentication)](#12-sign-in-firebase-authentication)
13. [NFC tags: cards and vial stickers](#13-nfc-tags-cards-and-vial-stickers)
14. [Reminders (Web Push)](#14-reminders-web-push)
15. [The calendar feed](#15-the-calendar-feed)
16. [API reference](#16-api-reference)
17. [Environment variables and secrets](#17-environment-variables-and-secrets)
18. [Deployment](#18-deployment)
19. [Design system](#19-design-system)
20. [Security and PHI rules (non-negotiable)](#20-security-and-phi-rules-non-negotiable)
21. [Lessons learned: bugs not to reintroduce](#21-lessons-learned-bugs-not-to-reintroduce)
22. [Testing](#22-testing)
23. [Open items and pending decisions](#23-open-items-and-pending-decisions)
24. [Practice details](#24-practice-details)

---

## 1. What this is

The Charleston Atelier is a concierge peptide and aesthetics practice in
Charleston, SC, run by Dr. Kendall Phelps-Polirer. This system gives each
patient a **private portal on their phone, opened by tapping an NFC card**.

The portal tells the patient:

- what to take today, and how much (the exact dial number on a pen, or the
  draw-up mark on a syringe)
- their weekly rhythm and full schedule, as a calendar
- how much is left in each pen or vial, and when to reorder
- how to inject, store and travel with each product

Patients log doses three ways: tapping an NFC sticker on the vial, pressing
"Log this dose", or filling in a missed day from their schedule. Streaks,
confetti, haptics and gold checkmarks reward each logged dose.

The atelier runs everything from **Card Studio**, a passphrase-protected
dashboard. It creates cards, sets each patient's protocol, sees what each
patient's phone shows, tracks supply and run-out dates, logs in-office
aesthetic treatments, and gets alerts when a patient stops a prescription.

**Guiding principle:** the atelier is the master of the data. Where the
atelier and a patient's phone disagree, the atelier's record wins.

---

## 2. How to use this guide with another AI tool

Give the other tool this whole file. Then build in this order. Each step
depends on the one before it.

1. **Data model and dosing engine (sections 6 to 8).** Get the maths exactly
   right before you build any screen. Write tests that reproduce the worked
   examples in section 7.
2. **The patient's Today and Rhythm screens (section 10)**, driven by a
   hard-coded test card.
3. **The server and Firestore store (sections 4, 6 and 16)**, so cards come
   from a record instead of being hard-coded.
4. **Card Studio (section 11).**
5. **Dose logging and NFC vial tags (sections 10 and 13).**
6. **Sign-in (section 12).**
7. **Reminders, the calendar feed and aesthetics (sections 14, 15 and 9).**

A prompt you can open with:

> "I am rebuilding a patient portal for a medical practice. The attached spec
> is the source of truth. Start with section 7, the dosing engine, as a pure
> JavaScript module with unit tests that reproduce every worked example in
> that section exactly. Do not build any UI until those tests pass. Follow
> section 20 (security and PHI) without exception. Read section 21 before
> you write each feature, because it lists bugs that have already happened."

**Before going live:** any system that stores patient health information
must run on infrastructure covered by a signed **BAA** (Business Associate
Agreement). The original runs on Google Cloud, which has one. If the other
tool suggests a different host (Netlify, Vercel, Supabase and so on), check
for a BAA before any patient data reaches it.

---

## 3. Architecture

```
   ┌──────────────┐   tap    ┌───────────────────────────────────────────┐
   │  NFC card    │ ───────▶ │  tap.thecharlestonatelier.com/<slug>      │
   │  NFC vial    │ ───────▶ │  …/v/<template>.<lot>?c=<slug>            │
   └──────────────┘          └───────────────────────┬───────────────────┘
                                                     │
                          ┌──────────────────────────▼───────────────────┐
                          │  Cloud Run service "atelier-tap" (Node 20)   │
                          │  portal/server.js — one plain HTTP server    │
                          │  • serves the patient pages (static)         │
                          │  • /api/* JSON endpoints                     │
                          │  • /studio (clinician dashboard)             │
                          │  • proxies Firebase Auth's helper /__/auth/* │
                          └───┬──────────────┬──────────────┬────────────┘
                              │              │              │
                ┌─────────────▼──┐  ┌────────▼───────┐  ┌───▼────────────┐
                │ Firestore      │  │ Secret Manager │  │ Firebase Auth  │
                │ (nam5, BAA)    │  │ passphrase,    │  │ Google + email │
                │ cards, doses,  │  │ VAPID keys,    │  │ sign-in        │
                │ feeds, subs    │  │ tokens         │  └────────────────┘
                └────────────────┘  └────────────────┘
                              ▲
             every 15 min     │  POST /api/push/run (shared secret)
       ┌──────────────────────┴───┐
       │ Cloud Scheduler          │ ──▶ Web Push ──▶ patient's phone
       │ "atelier-reminders"      │
       └──────────────────────────┘
```

**Key design decisions:**

- **No build step.** The pages are plain HTML, CSS and JavaScript (classic
  scripts plus a few ES modules). There is no bundler, no framework and no
  compile step. What is in the repo is what is served.
- **One shared engine.** Every patient page loads
  `patients/jessica/assets/protocol.js`. That one file holds every dosing
  calculation, so two pages can never disagree.
- **The server holds no dosing maths except supply projection**
  (`portal/lib/supply.js`) and treatment cadences (`portal/lib/services.js`).
  The patient's phone computes the schedule and reports it to the server.
- **No client Firestore SDK.** Every write goes through `/api/*`, and the
  server sanitizes every field against an allow-list.
- **Everything derivable is derived, not stored.** Due dates, run-out dates
  and next-treatment dates are recomputed every time. A stored derived value
  goes stale the moment its inputs change, and nothing reports it.

---

## 4. Hosting and infrastructure

| Piece | Value |
|---|---|
| Cloud provider | **Google Cloud**, under a signed BAA |
| Project ID | `atelier-tap` |
| Region | `us-east1` |
| Compute | **Cloud Run**, service `atelier-tap`, Node 20, port 8080 |
| Public domain | `tap.thecharlestonatelier.com` (mapped to Cloud Run) |
| Database | **Firestore**, Native mode, location `nam5` |
| Secrets | **Secret Manager** |
| Scheduler | **Cloud Scheduler** job `atelier-reminders`, `*/15 * * * *` |
| Auth | **Firebase Authentication** on the same project (Google and email/password) |
| Container | `Dockerfile` at the repo root, `FROM node:20-slim` |
| Dependencies | `@google-cloud/firestore` ^7.10, `firebase-admin` ^13 |

The Dockerfile copies `portal/server.js`, `portal/lib`, `portal/store` and
`portal/studio` into the image, and copies `patients/jessica` in as the
public web root. It deletes `studio.html` from the public root so a tapped
card can never reach the dashboard.

**Netlify is retired.** Older docs (`HANDOFF.md`, `netlify.toml` files) refer
to Netlify. Netlify signs no BAA, so no patient data may pass through it.
Treat those files as history, not instructions.

---

## 5. Repository layout

```
Dockerfile                  builds the Cloud Run image
deploy-prod.sh              ★ the ONLY safe way to deploy (see §18)
deploy-test.sh              deploys a twin service "atelier-tap-test"
firebase.json               Auth emulator :9099, Firestore emulator :8081, Hosting
hosting/index.html          Firebase Hosting placeholder for the sign-in helper
specs/000-system.md         system baseline written by an earlier session
specs/2026-10-2*-*.md       specs for first-tap auth and email/password auth
plans/                      phased implementation plans for those specs
HANDOFF.md                  ⚠ STALE (Aug 2026, Netlify era). Do not build from it.
NFC-CARDS.md                tag capacities and URL encoding

patients/jessica/           ★ the patient-facing web root — serves EVERY patient
                              (the folder name is historical)
  index.html                portal home: greeting, menu, reminders switch
  ritual.html               "Today's Ritual" — doses, Rhythm, Schedule, Supply, logging
  dose.html                 the page an NFC vial sticker opens
  calendar.html             month calendar view
  expect.html               "What to Expect" per peptide
  storage.html              "Storage & Use"
  tutorial.html             injection tutorial
  library.html              "Explore Peptide Library"
  schedule-card.html        printable 4×6 instruction card
  cards.html                card helpers
  templates.json            ★ THE PEPTIDE CATALOGUE — all clinical numbers (§8)
  protocol.json             the legacy single-patient protocol
  manifest.webmanifest      Add-to-Home-Screen (PWA) manifest
  sw.js                     service worker — push only, caches NOTHING
  assets/protocol.js        ★ THE SHARED ENGINE (§7)
  assets/auth-gate.js       Firebase sign-in gate (ES module)
  assets/firebase.js        public Firebase config
  assets/fonts.css          fonts inlined as base64

portal/
  server.js                 ★ the whole HTTP service (§16)
  services.json             ★ aesthetic treatment menu and cadences (§9)
  setup.sh                  one-time GCP project setup
  lib/supply.js             server-side supply and run-out projection
  lib/services.js           treatment cadence engine
  lib/slug.js               card address format
  lib/push.js               Web Push (VAPID) signing and encryption
  lib/wallet.js             Apple Wallet passes (not live)
  store/index.js            card records: sanitize, publicView, Firestore or file
  store/doses.js            dose log ("administrations")
  store/feeds.js            per-card calendar text
  store/subs.js             push subscriptions
  studio/index.html         ★ Card Studio (§11)
  studio/sw.js              Studio's own service worker (atelier alerts)
  scripts/seed.js           writes development and test cards
  tests/*.mjs               Playwright and HTTP test suites (§22)
```

---

## 6. The data model

### 6.1 Card record (Firestore collection `cards`, keyed by slug)

```jsonc
{
  "slug": "jane.d-k7x",          // the card's address; also its credential
  "name": "Jane",                // greeting name; empty = unassigned tag
  "status": "active",            // "active" | "blank" | "retired"
  "startDate": "2026-10-01",     // protocol start (a FALLBACK — see §7.6)
  "note": "…",                   // clinician chart note — NEVER shown to the patient

  "pens": [                      // what the atelier PRESCRIBED
    { "template": "ghk",
      "startDate": "2026-10-01", // optional per-pen start; wins over everything (§7.6)
      "phases": [ … ],           // optional per-patient override of the template's phases
      "schedule": { "on": 5, "off": 2 } }  // optional override
  ],

  "added":   [ { "id": "bpc+mvftu2k0", "template": "bpc", "startDate": "…" } ],
                                 // peptides the PATIENT added herself
  "dropped": [ "ghk" ],          // prescribed pen ids the PATIENT took off.
                                 // Recorded, never deleted from `pens`.

  "visits": [                    // aesthetic treatments given in the room (§9)
    { "service": "toxin", "date": "2026-10-15", "units": 24 },
    { "service": "lipo",  "date": "2026-08-26", "area": "Inner thigh, per thigh" }
  ],

  "settings": {                  // atelier → phone: start day and dose times
    "startDate": "…", "times": { "Evening": "20:00" }, "rev": 3
  },

  "state": {                     // phone → atelier: what the patient's screen shows
    "startDate": "…", "times": {…}, "tz": "America/New_York", "rev": 3,
    "reminders": true, "homeScreen": true,
    "today":  [ { "pen", "template", "phase", "units", "mg", "at", "rest" } ],
    "supply": [ { "template", "dosesLeft", "lastDose", "startDate" } ],
    "at": "<ISO timestamp>"
  },

  "activatedBy": { "uid", "provider": "google.com|password", "name", "at" },

  "taps": 12, "firstSeen": "…", "lastSeen": "…", "days": [ … ],   // counters
  "createdAt": "…", "updatedAt": "…"
}
```

**`publicView()`** is what a tapped card receives. It contains only `slug`,
`name`, `status`, `startDate`, `pens`, `added`, `dropped`, `visits` and
`settings`. The note, counters, state and `activatedBy` never leave the
clinician side.

### 6.2 Dose record (collection `administrations`)

One document per **patient, pen and day**. The ID is
`<slug>.<template>.<YYYY-MM-DD>`, so tapping a sticker twice on the same day
is the same dose, not two.

```jsonc
{ "slug", "pen", "template", "lot", "frequency", "site",
  "units", "mg", "at": "<ISO instant>", "day": "YYYY-MM-DD", "recordedAt": "…" }
```

`day` is the calendar day **as the patient's phone saw it**. It is never
derived from `at`, because an 8 pm dose in Charleston is already the next day
in UTC.

### 6.3 Other collections

- **`feeds`**: one calendar (`.ics`) text per card, capped at 400 KB.
- **`reminders`**: one document per phone, keyed by a SHA-256 hash of the push
  endpoint. It holds `slug`, the push subscription, a list of future `due`
  instants, `sentUpTo` and `tz`. Subscriptions under the special slug
  `~atelier` belong to the atelier's own devices.

On a laptop (`CARD_STORE=file`), each collection is a JSON file under
`portal/.data/`.

---

## 7. The dosing engine (the maths)

This is the part that must be exactly right. Every number here was
cross-checked against the practice's printed dose cards.

### 7.1 Units, millilitres and milligrams

```
1 unit on a pen dial or insulin syringe = 0.01 mL
mL per dose          = units × 0.01
concentration (mg/mL)= vialMg ÷ diluentMl
units for a dose     = FLOOR( mg ÷ concentration ÷ 0.01 )
mg in a component    = (component.mg ÷ pen.volumeMl) × mL
```

**Always round down.** The engine floors, so it never dials past a
prescribed dose.

Templates state each phase's dose in **milligrams**, and the dial number is
derived. Anything that reads `templates.json` directly, including the server,
must resolve mg to units first. One bug left every pen "lasting zero days"
for exactly this reason (§21).

### 7.2 Schedules

- **On/off cycle:** `{ "on": 5, "off": 2 }`. A rolling cycle counted from the
  pen's own start day. Day *n* is a dosing day if `n mod (on+off) < on`.
  `{ "on": 7, "off": 0 }` is daily.
- **Weekly:** `{ "weekly": true, "day": 1 }`. One dose a week on that weekday,
  numbered Monday = 1 to Sunday = 7. **That numbering must never change.**
- **Display is a separate question.** Month calendars **start on Sunday**.
  Never let the display week start leak into the scheduling numbers.

### 7.3 Phases (titration)

Each phase is `{ name, mg, days }`. Phases run in order from the pen's start
day. A final phase with `days: null` is **open-ended**: it runs until the
supply runs out. Projection of an open phase is capped at 730 days.

### 7.4 Supply simulation

Supply is simulated dose by dose. Walk the schedule from the start day. On
each dosing day, draw that phase's units. Stop when the next dose no longer
fits in what is left. This keeps run-out dates correct across phase
increases.

- **Doses left** = doses the pen holds minus doses already scheduled to date.
- **Last dose / run-out date** = the date of the final dose that fits.
- **Refill warning:** 7 days out (`REFILL_WARNING_DAYS`).
- **Extra vials:** opening another vial multiplies the volume but never
  restarts the schedule.

### 7.5 Tirzepatide: locked rule

> **Every tirzepatide vial is 1 mL, which is 100 units. Always.**

The template sets `"volumeMl": 1, "vialFixed": true`. No stored answer may
resize it.

When a patient sets **her own dose**, everything comes out of that 1 mL
vial, injected weekly:

```
doses per vial = FLOOR(100 ÷ her units)
run-out        = first dosing day + (doses − 1) × 7 days
```

| Her units | Doses from one vial |
|---|---|
| 10 | 10 |
| 17 | 5 |
| 25 | 4 |
| 30 | 3 |
| 40 | 2 |

Two vials hold 2 mL and twice the doses, and the schedule does not restart.

Read the size of **one** vial once, before anything multiplies it. Reading
`pen.volumeMl` back is reading the running total, which compounds (§21).

### 7.6 When each pen started: precedence rules

**Each pen has its own start day.** Changing one must never move another.

Precedence, most trusted first:

1. **A date the atelier set on the record** (`pens[].startDate`). It always
   wins. The patient's screen shows it as "set by the atelier" and will not
   let her edit it.
2. **A date the patient typed** in the start sheet. Typing pins it.
3. **The patient's first logged dose** for that pen. This is an observation,
   not a plan. A back-filled dose counts for the day it was *given*. Only the
   earliest dose counts, so a second vial never moves it.
4. **The protocol start day** (`settings.startDate` or `startDate`). It is a
   fallback only.

**Example:** the atelier dispenses a pen on Monday and types Monday. The
patient starts on Thursday. Her first logged dose re-anchors the pen to
Thursday automatically, and every phase, refill date and reminder follows.
Nobody has to remember anything.

The patient's sheet **pins only a date she actually changed.** Saving the
sheet to set reminder times must not freeze every start day.

### 7.7 Dose times

Default times: Morning 08:00, Midday 12:30, Afternoon 15:00, Evening 20:00.
The patient can change them, and the atelier can push new ones (with
`settings.rev` incremented).

### 7.8 Rewards

- **Streak** = consecutive *dosing* days logged (rest days do not break it).
- **Streak messages** appear at 1, 2, 5, 10, 14, 20 and 25 doses, plus a
  completion message. Examples: "The first one — That is the one that is
  hardest to start." / "Ten straight — Beautifully kept."
- **Gold palette** sampled from the CA monogram: `#E9D7AC #D4B982 #CBAE73
  #A98844 #897039`.
- **On logging:** confetti, a gold checkmark, phone vibration (`haptic()`), and
  a green circle (`#4C7150`) holding a gold check.
- **A back-filled day** gets the checkmark but **no confetti**. Celebrations
  are for the dose just given.

---

## 8. The peptide catalogue

The catalogue is stored in `patients/jessica/templates.json`.

| id | Name | Vial | Delivery | Schedule | Time | Phases (dose / length) |
|---|---|---|---|---|---|---|
| `glow` | Glow Blend (BPC-157 10, TB-500 10, GHK-Cu 50 mg) | 70 mg / 3 mL | pen | 5 on / 2 off | Evening | Standard 2.4 mg, open |
| `wolverine` | Wolverine Blend (BPC-157 10, TB-500 10 mg) | 20 mg / 3 mL | pen | 5 on / 2 off | Evening | Standard 1 mg, open |
| `nadvial` | **NAD+ (vial)** | 1000 mg / 5 mL (200 mg/mL) | **syringe** | 5 on / 2 off | Morning | Standard 60 mg (30 units), open |
| `bpc` | BPC-157 | 10 mg / 3 mL | pen | 5 on / 2 off | Evening | Starting 0.2667 mg (8 u) for 14 d → Maintenance 0.5 mg, open |
| `ghk` | GHK-Cu | 50 mg / 3 mL | pen | daily | Evening | Starting 1 mg for 15 d → Maintenance 2 mg, open |
| `cjcipa` | CJC-1295 No DAC 10 / Ipamorelin 10 mg | 20 mg / 3 mL | pen | 5 on / 2 off | Evening | Standard 0.2 mg, open |
| `tesa` | Tesamorelin | 30 mg / 3 mL | pen | daily | Evening | Weeks 1–2 1 mg for 14 d → 2 mg, open ⚠ `needsDose` |
| `semax` | Semax | 20 mg / 3 mL | pen | 5 on / 2 off | Morning | Standard 1 mg, open |
| `tirz` | **Tirzepatide** (17 mg/mL) | **1 mL fixed** | **syringe** | weekly | Morning | Set up by the patient; guide 17→19→22→25→27→30 u |
| `nad` | NAD+ (pen) — **RETIRED** | 500 mg / 3 mL | pen | daily | Morning | Hidden from all pickers. ⚠ A card stored with `nad` actually renders as `nadvial`, because `nadvial`'s short name is also `nad` and short names share a lookup table with ids (see §21) |

**Drafts awaiting review (added December 2026):** `cjcipa2x`, `tesaipa2x`,
`cjcnodac`, `ipa`, `bpc5ml`, `ghk5ml`, `glow42`, `glow45`, `epitalon`, `aod`.
`aod` deliberately has **no vial size or water volume** (not given); until
one is set it reports no supply anywhere rather than an invented one. These
are 5 mL / 3 mL / 1 mL vials reconstituted with bacteriostatic water and
drawn on a U-100 syringe. Each carries `draft: true`, a `_review` list of
open questions, its source line verbatim in `_source`, and the stated
mg/mcg per phase in `stated` (never computed from). Their phases store
**units only**, because the engine overwrites units from mg whenever a phase
carries mg, and these were to be copied exactly. Drafts appear in Studio
under "Drafts — awaiting your review" with a confirmation before use, and in
no patient picker and no sticker list. To approve one, resolve its `_review`
items and delete `draft`.

**Tirzepatide guide titration:** weeks 1–2 at 17 units, week 3 at 19, weeks
4–5 at 22, weeks 6–7 at 25, weeks 8–9 at 27, week 10 onward at 30. The ceiling
is 50 units. A patient may instead enter her own dose and an optional weekly
increase (0 to 4 units), which holds at the ceiling.

**Other template fields:** `cog` (cost of goods; the atelier only, never
shown to patients), `lot`, `beyondUse` (BUD date), `color`, `storage` advice,
`stepsKey` (which injection steps to show), `store` (fridge or freezer).
NAD+ vial: lot `2359118`, BUD 2026-12-03, cost $85.

**Injection sites:** Left abdomen, Right abdomen, Left thigh, Right thigh. The
card suggests the next one in rotation.

**Injection steps.**

- *Pen:* turn the dial to {units} → inject → press the plunger fully and hold
  for 10 seconds.
- *Vial:* bring to room temperature → wipe the top → **draw up to {units}
  units** → wipe the skin → pinch an inch, insert at 90° → sharps container.
- *Tirzepatide:* the same, but starting from the **freezer**: thaw about 5
  minutes.

**Vials are said in units, never clicks.** "Clicks" is a pen's word, for the
detents on its dial. Every vial dose carries the word "units" (`doseUnits()`),
on the card, Rhythm sheet, day detail, log sheet and calendar title, and is
drawn on a **50-unit BD insulin syringe** (`SYRINGE_NAME`). A dose larger than
the syringe holds is **not drawn at all**: a clamped drawing once showed a
75-unit dose with the plunger at 50. How to show such doses is an open
decision (§23).

**A template with no schedule is daily**, set once in `buildConfig()`.
Without that, the first `pen.schedule.weekly` read throws and the card never
draws. **A template with no vial size has no supply**: `supplyView()`,
`stateReport()`, the dashboard projection and Studio's phase editor all
treat it as unknown, never as an assumed 3 mL.

**Vial and syringe display rule:** say only **"Draw up to 30"** on a 50-unit
insulin syringe, and draw the syringe with the mark called out. **Never show
mL or mg beside a draw-up instruction.** A second number on that screen is a
second candidate for the line to stop at.

---

## 9. Aesthetic treatments and cadences

The menu is in `portal/services.json`, and the engine is
`portal/lib/services.js`. A **visit** is a service plus a date. The next due
date is **always derived, never stored**.

| id | Service | Colour | Cadence |
|---|---|---|---|
| `toxin` | Toxin — Xeomin ($12.50/unit, members $10) | **Blue** `#3E6B8A` | Every 90 days. Logs units. |
| `filler` | Dermal Filler ($750, members $700) | **Pink** `#C9748C` | **None.** Never invent a date. |
| `prx` | PRX Glass Skin Facial ($350; series of 4 $1,200) | **Magenta** `#A3387A` | Weekly ×4 (gaps 7, 7, 7), then every 30 days |
| `poly` | Polynucleotides & Skin Boosters ($300) | **Light purple** `#A892C9` | Every 28 days, course of 3 |
| `lipo` | Fat Dissolving / Liquid Lipo (by area) | Amber `#B5803A` | Every 56 days (window 56–70), course of 2. Logs area. |
| `radiesse` | Hyperdilute Radiesse ($795, members $735) | Clay `#A4553F` | None |
| `b12` | B12 Injection ($25, included for members) | Sage `#5C7A5E` | Every 28 days |
| `labs` | Laboratory Panel ($399, members $299) | Espresso `#4A3C30` | Every 180 days |
| `consult` | Metabolic Consultation (complimentary) | Brass `#A98844` | None |

**Lipo areas and prices:** bra bulge per side $200, inner thigh per thigh
$300, underarm per side $300, lower abdominal pouch $600.

**The cadence algorithm** (`nextDue`):

```
n    = number of visits for this service, sorted by date
last = date of the most recent one
if courseOf and n >= courseOf   → course complete, no next date
gap  = firstGaps[n-1] if n <= firstGaps.length, else everyDays
if no gap                       → "no set cadence" (filler)
due  = last + gap;  overdue if due < today;  "soon" if due is within 7 days
```

⚠ **Unresolved conflict:** the printed menu says fat dissolving "may require
2–3 sessions spaced six to eight weeks". The physician's instruction was
"every 8–10 weeks for 1–2 sessions", and that is what is built. Confirm
which is right, then fix either the code or the menu.

---

## 10. The patient's side: screens and flows

### 10.1 Opening the card

1. The patient taps the NFC card, and the phone opens
   `tap.thecharlestonatelier.com/<slug>`.
2. **First time only:** a full-screen sign-in gate appears (§12).
3. The **portal home** shows the CA monogram, "Welcome back, NAME", and menu
   buttons: Today's Ritual, What to Expect, Storage & Use, Injection
   Tutorial, Explore Peptide Library, Message the atelier.
4. The patient can **add it to the home screen** (PWA). Reminders on iOS work
   only from the home-screen app.

### 10.2 Today's Ritual (`ritual.html`)

**The top half shows today**, one card per pen due today:

- the chip, name, vial contents, time band and route
- the phase pill
- the big instruction: **"Turn your pen to 12"** or **"Draw up to 30"** (with
  the drawn syringe for vials)
- numbered injection steps, a "Delivers" panel (hidden for vials), a supply
  gauge, storage advice
- **"Log this dose"**, which becomes a spent green **"✓ Already logged"**
  button once logged by any route, including a vial tap
- a **×** in the corner to take the pen off her schedule

**Tabs:**

- **Rhythm** (the default): one sheet per pen. It shows a 7-day strip (3 days
  back, today, 3 ahead), the current phase, the dial number and doses left.
  It has a × to remove the pen, and shows "from <date>" (the pen's own
  start). **Past unlogged circles are buttons**, with a hint: "Tap a ringed
  day to log a dose you took."
- **Schedule**: a month calendar starting on Sunday. Tapping a day shows each
  dose, with **"Log it"** on any past unlogged one.
- **Supply**: millilitres left, doses left, and the last dose date per pen.

**Buttons:** "Started <date> — change" (or "Start days — change" when pens
differ), "Add to Calendar" (a webcal subscription), Print, and "+" to add a
peptide.

**"Not on your schedule":** pens she stopped, each with a **Put it back**
button.

**Google review link:** shown in the footer only once the streak reaches 10.
Asking someone who started yesterday is asking a stranger for a favour.

### 10.3 Logging a dose: three ways, one record

All three write the same `/api/dose` record, so the circle, the streak and
the atelier's log always agree.

1. **Vial NFC tap**: opens "Log today's dose of NAD+? — Name · 30 units" with
   Yes and No. A second tap shows a red **"Stop — already taken. Do not take
   another dose."**
2. **"Log this dose"** on the dose card: asks for confirmation and an
   injection site, then logs.
3. **Back-fill:** tap a past ringed circle or "Log it". The sheet says "Add a
   missing dose — Log GHK-Cu for Tuesday, October 13? This marks it as taken.
   Only do this if you did take it." The button reads **Submit**, and no site
   is preselected. The `at` timestamp is that day at the scheduled hour, and
   `recordedAt` marks when she actually entered it.

You can only log a dose that is **due**, that is **today or earlier**, and
that is **on or after the start**. A future dose is never loggable.

### 10.4 The start-day sheet

- **One pen:** "Which day did you start?" with a single date field.
- **Several pens:** "When did you start each one?" with one date per pen and
  quick buttons ("Set them all to: Today / Yesterday / This Monday"). Each pen
  is labelled "set by the atelier" (locked), "your first logged dose", or
  nothing.
- **It opens automatically only when nobody anywhere knows a start date**: no
  record date, no atelier date, and no logged dose. See §21 for why.
- The `?change=1` link inside calendar events always opens it.

### 10.5 Adding and removing peptides

- **"+"** adds a peptide from the library, starting today. It goes to the
  record's `added` list, so the atelier sees it and a wiped phone gets it
  back.
- **×** removes any pen. A pen she added herself is deleted from `added`. A
  **prescribed** pen goes into `dropped`. The record keeps it, the atelier is
  notified (§11), and she sees it under "Not on your schedule" with **Put it
  back**. The confirmation says: "This was prescribed for you. The atelier
  will see that you have stopped it."

### 10.6 Staying current

A home-screen app is **never reloaded**. iOS hands back the page exactly as it
was left, sometimes days later. So whenever the card returns to the front
(`visibilitychange`, `focus`, `pageshow`), it re-fetches its record. It
redraws **only if** a signature (name, start, status, pens, added, dropped,
settings revision) has changed.

---

## 11. Card Studio: the atelier's dashboard

The dashboard is at `/studio`. Sign-in is a passphrase, exchanged for a signed
`ca_studio` session cookie.

### 11.1 The main list (one row per card)

| Column | Shows |
|---|---|
| Address | `/slug` |
| Patient | name, or "unassigned" |
| Protocol | pens; a pen she stopped is **struck through** |
| Showing now | what her phone reports (green dot = live from her phone) |
| **Doses left** | per pen, for example `4 / 30` |
| **Runs out** | `4d · Oct 29`. **Red pill inside 7 days**, "out now" when empty, "not set up" when unknown. |
| Opens | tap count |
| Last opened | relative time |
| Status | pills (below) |

**Status pills:**

- ACTIVE
- LINKED / NOT LINKED (signed in or not; click for details and **Unlink**)
- **STOPPED A PEN** (solid red)
- **OUT OF <PEN>** (solid red)
- <PEN> 6D LEFT (amber)
- **<TREATMENT> OVERDUE** (red) or <TREATMENT> DUE (amber)
- NO PROTOCOL
- NEVER OPENED
- finished

**Red means exactly one thing: act today.** Nothing else on the screen may
use it.

### 11.2 The card editor

- Name, start date, status, chart note (never shown to the patient)
- **Protocol:** each pen has a **Started** date (blank = "follows the card";
  a date set here wins over the phone), editable phases (units, with the
  mg and the pen's lifespan shown), **Remove pen** (with a confirmation),
  and "Add a peptide…".
- **"She has stopped these"** (red panel): prescribed pens she took off, each
  with **Put it back**.
- **"Added on her own card"**: peptides she chose herself.
- **Treatments in the room:** a dropdown of the full menu, a date, and **Log
  it**. Lipo asks which area; toxin asks how many units. Treatments are
  grouped by service with a colour bar and "Next Oct 25 — in 7 days",
  "**Overdue by 10 days**" or "Course complete — 3 of 3". Each visit has a ×.
- Dose times plus "Send start day & times to her phone"
- The dose log for that card

### 11.3 Other Studio panels

- **Vial stickers:** builds an NFC sticker address per product, with the lot,
  and optionally **"For: <patient>"**, which adds `?c=<slug>` (§13).
- **Blank cards:** mints unassigned slugs to write to tags before a clinic day.
- **Are reminders working?** Shows signing keys (attached or MISSING), phones
  subscribed, phones with a dose still to come, and when the scheduler last
  ran (or was turned away), with a plain-English diagnosis.
- **Tell me when a patient changes something:** a per-device push toggle. It
  rings when a patient stops a prescribed pen. The body names **no patient
  and no drug**.
- **Deploy:** the running revision, uptime, and the deploy command to copy.

### 11.4 Read-only overview for an assistant

`GET /api/overview` with `Authorization: Bearer <AGENT_TOKEN>` returns, per
patient: name, pens, `outOf`, `runningLow`, `supplyUnknown`, `stopped`,
`addedHerself`, `lastSeen` and the start date. It returns **no** notes, dose
history, sites, times or subscriptions. It is turned off unless the
`agent-token` secret exists. Revoke it by deleting the secret and
redeploying.

---

## 12. Sign-in (Firebase Authentication)

- **When:** the first time an *assigned, stored* card is opened. Fragment
  cards, legacy cards and blank tags never see the gate.
- **The gate:** a full-screen welcome with two choices.
  - **Continue with Google:** always a redirect, never a popup.
  - **Email:** a form that toggles between sign-up (name, email, password of
    at least 8 characters) and sign-in (email and password). It has a
    forgot-password reset. A failed sign-in shows one uniform message that
    never reveals which part was wrong.
- **Linking:** the browser posts the Firebase ID token to
  `/api/activate/<slug>`. The server verifies it with `firebase-admin`. The
  **first** account to sign in is linked once (`activatedBy`). Later sign-ins
  only verify. A **different** account gets a "stuck" screen. The link is
  never overwritten except by the atelier's **Unlink** in Studio.
- **Proxy:** the Firebase auth helper (`/__/auth/*`, `/__/firebase/*`) is
  proxied through the app's own origin, so the sign-in iframe counts as
  first-party. Browsers that block third-party storage require this.
- **Firebase console checklist:**
  - a web app registered
  - Google and Email/Password providers enabled
  - authorized domains: `tap.thecharlestonatelier.com` and `localhost`
  - minimum password length set to 8 to match the client (Firebase's default
    is 6)
- **Local development:** the Auth emulator runs on :9099. Pages served from
  localhost connect to it automatically.
- The Firebase `apiKey` in `assets/firebase.js` is **public by design**. It
  identifies the project and is not a secret. The security comes from the
  server-side Admin SDK check.

---

## 13. NFC tags: cards and vial stickers

| Tag | Address written to it | Notes |
|---|---|---|
| **Patient card** | `tap.thecharlestonatelier.com/<slug>` | The slug is the whole credential. Mint with a 3-character random suffix. |
| **Vial sticker (generic)** | `…/v/<template>.<lot>` | Names the drug and lot, never the patient. Identity comes from the phone. Use for **stock**. |
| **Vial sticker (patient-coded)** | `…/v/<template>.<lot>?c=<slug>` | Works on **any** phone, in any state. Use for **dispensed** vials. |
| Legacy fragment card | `…/#Name~pen:units-days` | The protocol is in the URL fragment, which never reaches the server. Being phased out. |

**Slug format:** the first 4 letters of the first name, a dot, the last
initial, and optionally a dash plus 3 characters from
`23456789bcdfghjkmnpqrstvwxz` (no vowels and no look-alike characters).
Reserved words (`api`, `studio`, `login`, `assets`, …) can never be slugs.

**Why patient-coded vial stickers matter:** **an NFC tag always opens Safari,
never the home-screen app.** iOS gives no way around this. Safari and the
installed app also have **separate cookie jars**. So a generic sticker tapped
by a patient who lives in the home-screen app finds no identity and shows
"Open your card first". The server sets a 180-day `ca_card` cookie on any page
carrying a valid `?c=`, which helps the Safari case, but only the
patient-coded sticker is fully reliable.

**On the atelier's own phone:** if the phone is signed in to Studio, a vial
tap shows "This tag is written correctly. Lot …" and **logs nothing**. Use
"Log for a patient" to log an in-office dose against a named patient.

Tags are NTAG213 stickers (~$0.30). Use on-metal tags for metal barrels.

---

## 14. Reminders (Web Push)

1. On the card, the patient switches reminders on. On iOS this works only
   from the home-screen app, on iOS 16.4 or later.
2. The phone subscribes with the server's **VAPID** public key, then posts its
   subscription plus a list of **future dose instants** to
   `/api/push/subscribe`.
3. **The phone does the maths and the server only stores times.** Recomputing
   the schedule on the server would be a second copy free to drift.
4. Cloud Scheduler POSTs `/api/push/run` every 15 minutes, with header
   `x-push-secret: <PUSH_RUN_SECRET>`. The service sends **one generic
   notification** per due dose ("Time for your injection.") and marks it sent.
5. **The payload never contains a drug, dose or name.** It shows on a locked
   screen, and push services are outside the BAA. Tapping it opens the card.
6. The card refreshes its schedule every time it is opened. **A patient who
   never opens her card stops getting reminders** once her last posted dose
   has passed.

`portal/sw.js` (the patient's) and `portal/studio/sw.js` (the atelier's)
**cache nothing**. A cached dosing page can show yesterday's protocol.

---

## 15. The calendar feed

- The card builds an iCalendar (`.ics`) file, posts it to `/api/ics/<slug>`,
  and the patient **subscribes** to `webcal://…/ics/<slug>.ics`. A
  subscription stays current. A downloaded file cannot, and it caused most of
  the early confusion.
- **Times are UTC instants ending in `Z`**, never floating local times. A
  floating `DTSTART` was read as UTC and fired an 8 pm dose at 4 pm (§21).
- Each event's UID is `<patientId>.<template>.<YYYYMMDD>@thecharlestonatelier`.
  It must stay stable across regenerations, so edits replace events instead
  of duplicating them.
- The file must follow RFC 5545: `SEQUENCE`, `X-WR-CALNAME`, escaped text,
  75-octet line folding, and a UTC `DTSTAMP`.
- Each event links back to the card, plus `?change=1` to move the schedule.
- **`METHOD:CANCEL` does NOT work on iOS** (§21). Removal only works through
  the subscription.

**Pending decision:** the calendar event currently shows the dial number, so
patients never need to open the app, and the atelier cannot see they are
compliant. The proposed fix is to drop the number from the event and say
"Open your card for today's dose". This is not built yet.

---

## 16. API reference

**Public** (the card address is the credential):

| Route | Purpose |
|---|---|
| `GET /health` | revision, service, store reachability |
| `GET /api/card/<slug>` | `publicView` of a card |
| `POST /api/tap/<slug>` | count an open (once per browsing session) |
| `POST /api/activate/<slug>` | link the card to a verified Firebase account |
| `GET /v/<payload>` | the vial-sticker page (`dose.html`) |
| `POST /api/dose` | log a dose (idempotent per patient, pen and day) |
| `GET /api/logged/<slug>` | which days are logged: `{days: {date: [templates]}}` |
| `POST /api/added/<slug>` | the patient's own `added` and `dropped` lists only |
| `POST /api/state/<slug>` | the phone reports what it is showing |
| `POST /api/ics/<slug>`, `GET /ics/<slug>.ics` | publish and serve the calendar |
| `GET /api/push/key` | the VAPID public key and whether push is configured |
| `POST /api/push/subscribe`, `/unsubscribe` | patient reminder subscriptions |
| `GET /api/services` | the aesthetic treatment menu |
| `/__/auth/*`, `/__/firebase/*` | proxied Firebase sign-in helper |
| `/api/wallet/*` | Apple Wallet (not live) |

**Clinician** (requires the `ca_studio` session cookie):

| Route | Purpose |
|---|---|
| `POST /api/session`, `GET /api/session` | Studio sign-in and status |
| `GET /api/cards` | all cards, plus computed `supply` and `services` |
| `POST /api/cards` | create a card |
| `GET` / `PUT` / `DELETE /api/cards/<slug>` | read, edit or delete a card |
| `POST /api/cards/<slug>/unlink` | clear the sign-in link |
| `GET /api/doses/<slug>` | the full dose log |
| `POST /api/blanks` | mint unassigned cards |
| `GET /api/push/health` | reminders diagnostics |
| `GET`/`POST /api/push/atelier` | the atelier's own alert subscription |
| `GET /api/push/phones/<slug>`, `POST /api/push/test` | test a patient's reminders |

**Secret-protected:** `POST /api/push/run` (header `x-push-secret`).

**Bearer token:** `GET /api/overview` (`Authorization: Bearer <AGENT_TOKEN>`).

---

## 17. Environment variables and secrets

| Name | Source | Purpose |
|---|---|---|
| `STUDIO_PASSPHRASE` | secret `studio-passphrase` | unlocks Card Studio |
| `VAPID_PUBLIC_KEY` | secret `vapid-public-key` | reminder signing |
| `VAPID_PRIVATE_KEY` | secret `vapid-private-key` | reminder signing |
| `PUSH_RUN_SECRET` | secret `push-run-secret` | lets Cloud Scheduler in |
| `AGENT_TOKEN` | secret `agent-token` (optional) | turns on `/api/overview` |
| `CARD_STORE` | env | `firestore` (production) or `file` (laptop) |
| `NODE_ENV` | env | `production` |
| `SESSION_SECRET` | env (optional) | otherwise derived from the passphrase |
| `VAPID_SUBJECT` | env (optional) | defaults to the atelier's mailto |
| `CARD_COLLECTION`, `DOSE_COLLECTION`, `FEED_COLLECTION`, `SUB_COLLECTION` | env | Firestore collection names (the test service uses `*-test`) |
| `CARD_FILE`, `DOSE_FILE`, `FEED_FILE`, `SUB_FILE` | env | file paths when `CARD_STORE=file` |
| `WEB_ROOT`, `PORT` | env | static root and port (8080) |
| `PASS_*`, `APPLE_TEAM_ID` | env | Apple Wallet (not live) |

Generate VAPID keys with `node portal/scripts/push-keys.js`.

---

## 18. Deployment

**Once per project:** `bash portal/setup.sh`. It does the following:

- enables the Google APIs
- creates Firestore (`nam5`)
- creates the secrets
- grants IAM roles
- deploys
- creates the Cloud Scheduler job
- opens the service to the public

**Every deploy after that** (from Google Cloud Shell, as one line):

```
cd ~/tap-experience && git fetch origin <branch> && git checkout -B <branch> origin/<branch> && gcloud config set project atelier-tap && bash deploy-prod.sh
```

`deploy-prod.sh` runs `gcloud run deploy --source .` with **every** secret
named, re-grants public access, then checks:

- `/health`
- `/api/cards` returns **401** (the dashboard is locked)
- reminders are **on**

> ### ⚠ The `--set-secrets` trap
> `gcloud run deploy --set-secrets X=…` **replaces the service's entire
> secret list**. It does not add to it. Naming one secret silently drops the
> others. This **switched reminders off in production twice**. Never
> hand-type a deploy. Always use `deploy-prod.sh`, which names every secret
> and adds `agent-token` only if that secret exists (naming a missing secret
> fails the whole deploy). To add a secret without redeploying, use
> `gcloud run services update … --update-secrets` (which adds rather than
> replaces).

`deploy-test.sh` deploys a public twin, `atelier-tap-test`, with its own
`*-test` collections, for trying changes safely.

---

## 19. Design system

- **Tone:** a luxury medical boutique. Calm, warm, precise, unhurried. Copy is
  short, kind and specific. Avoid exclamation marks and clinical jargon on the
  patient's side.
- **Fonts:** **Cormorant Garamond** for headings (serif) and **Jost** for body
  text and labels (sans). Both are **inlined as base64** so the card renders
  instantly with no external requests. Force lining figures
  (`font-feature-settings: 'lnum'`); Cormorant's default old-style numerals
  make "10" read as "IO" on dosing information.
- **Colour tokens:**

```css
--bg: #F3EBE1;  --card: #F8F2EA;  --espresso: #3B2E20;  --espresso-soft: #4A3B2C;
--muted: #8A7C6A;  --brass: #8A7350;  --brass-soft: #A38C69;
--hairline: rgba(138,115,80,.18);
--clay: #A8705A;  --sage: #7E9080;  --gold: #A38C69;  --plum: #8A6B75;  --slate: #6B7A87;
--alert: #A4553F;  --done: #4C7150;   /* done = the logged-dose green */
```

- **Pen colours** come from each template's `color` field (clay, sage, brass,
  plum, slate).
- **The CA monogram** is gold on cream. The gold gradient for checkmarks is
  given in §7.8.
- **Labels:** uppercase, letter-spaced (`.08–.12em`), at 10–12.5 px.
- **Buttons:** rounded (13 px), uppercase, with an espresso primary.

---

## 20. Security and PHI rules (non-negotiable)

1. **PHI lives only on BAA-covered infrastructure** (Google Cloud here).
   Netlify, Vercel and similar hosts sign no BAA, and no clinical record may
   pass through them.
2. **Every write is sanitized against an allow-list.** Unknown fields are
   dropped, not stored. A tag is public, and anyone can send a POST.
3. **A tapped card can never rewrite what was prescribed.** It may only write
   its own `added` and `dropped` lists, its doses, and its state report.
   `pens` is behind the passphrase.
4. **Push payloads never name a patient or a drug.** They appear on locked
   screens, and push services are outside the BAA. A test asserts this.
5. **The clinician note, counters, state and `activatedBy` never reach the
   patient** (`publicView`).
6. **Secrets live in Secret Manager.** Never put one in code, chat,
   environment files or a commit. The Firebase web `apiKey` is the one value
   that is public by design.
7. **The repository is public.** Treat every committed file as world-readable.
   No patient names with clinical data, and no records.
8. **The read-only overview carries names, which makes it PHI.** It is off
   unless a token is set, it compares the token in constant time, never logs
   it, and is GET only.
9. **Compare secrets in constant time** (`crypto.timingSafeEqual`).
10. **Service workers cache nothing.** A stale cached dosing page is a
    clinical risk.

---

## 21. Lessons learned: bugs not to reintroduce

Each of these happened. Each one cost a patient's trust or put a dose at
risk.

| # | What went wrong | The rule |
|---|---|---|
| 1 | **8 pm dose alarmed at 4 pm.** A floating `DTSTART` was read as UTC. | Use UTC `Z` instants in `.ics`, and keep the `DTSTAMP` in UTC too. |
| 2 | **"Remove from calendar" added 112 events.** `METHOD:CANCEL` files are read by iOS as new events. | iOS cannot remove events from a file. Use a subscribed feed. |
| 3 | **Patient re-prompted for a start date two months in.** The sheet opened whenever *this browser* had no saved answer, and Safari clears script storage after 7 days of no visits. One tap on "Today" would have moved every phase two months. | Ask only when nobody anywhere knows. Distinguish "start date given" from "defaulted to today" (`startGiven`). |
| 4 | **Changing one pen's start moved all pens.** There was one global start date. | Each pen has its own start. The protocol date is a fallback only, and the sheet must never write to it. |
| 5 | **The fix for #4 reintroduced #4.** The sheet set the protocol start to "the earliest pen". | Never derive the protocol start from the pens. |
| 6 | **Removing a pen appeared to work, then it came back on reload.** A filter replaced the array where other code mutated it, and the page re-read the original. | Mutate `PENS` in place (`splice`), consistently. |
| 7 | **A pen added in Studio never appeared on the patient's phone.** The home-screen app is never reloaded. | Re-fetch the record on `visibilitychange` / `focus` / `pageshow`, compare a signature, redraw only on change. |
| 8 | **Every pen measured as lasting zero days on the dashboard.** The server read `templates.json` raw, so phases had mg but no units. | Resolve mg → units everywhere before simulating. |
| 9 | **The vial size compounded.** It was read back off `pen.volumeMl` (the running total), so a 2-vial answer followed by a 1-vial answer gave 2 mL "per vial". | Capture the single-vial size once, as an immutable base. |
| 10 | **Reminders switched off in production, twice.** `--set-secrets` replaced the whole list. | Only deploy with the script. The script checks that reminders are on. |
| 11 | **A vial tag showed "not part of my protocol" and opened another patient's portal.** The atelier's phone remembered the last card it checked. | A Studio-signed-in phone never logs from a tag. Use an explicit "Log for a patient". |
| 12 | **The vial tap said "Open your card first".** Safari and the home-screen app have separate storage, and tags always open Safari. | Patient-code dispensed vials with `?c=<slug>`. Set a server cookie on every `?c=` page. |
| 13 | **A second tap said "already taken" with a green check.** That reads as success. | A second tap shows a red **"Stop — already taken. Do not take another dose."** |
| 14 | **Future calendar days showed "taken".** | Only dosing days up to today can carry a logged mark. |
| 15 | **"Draw up to 30 · 0.3 mL — NAD+ 60 mg"** put three numbers on one screen. | A vial shows the mark only. Draw the syringe. |
| 16 | **A manual "Log" button never appeared.** It was behind `tracking: false`. | Check feature flags first when a feature "doesn't exist". |
| 17 | **Two dose logs silently disagreed** (device storage and server). | There is one record of truth (the server). Every route writes to it. |
| 18 | **Back-filling preselected an injection site.** That records a guess as fact. | No site is preselected when filling in a past day. |
| 19 | **Patient-side add only wrote to localStorage**, so the atelier never saw it and a cleared phone lost it. | Persist to the record. |
| 20 | **A deleted regex wiped `const cls`** and broke every calendar link. A test caught it, not the user. | Keep an end-to-end suite that clicks every link. |
| 21 | **A scheduler 401 went into silence.** | Record the last scheduler run (success or rejection) and show it in Studio. |

---

## 22. Testing

**Approach:** real browsers against a real running service, not mocks.
Playwright drives Chromium against a local server with `CARD_STORE=file`.
Suites authenticate the way patients do, through the Firebase Auth emulator
(`tests/auth-session.mjs`).

Each suite **mints its own card** per run, so it can be run twice. Each takes
`BASE`, so they can all run against one service.

Key suites in `portal/tests/`:

| Suite | Covers |
|---|---|
| `logging.mjs` | the syringe drawing, the number alone, per-pen buttons, a spent button after a tap, back-filling |
| `pen-starts.mjs`, `first-dose-start.mjs` | per-pen start dates and the precedence rules |
| `no-reprompt.mjs` | lesson #3 (each visit uses a fresh browser context) |
| `tirz-vial.mjs` | the 1 mL lock and the floor(100/N) maths |
| `added-pens.mjs`, `studio-pens.mjs` | adding, removing and stopping pens on both sides |
| `protocol-change.mjs` | a home-screen card picking up changes without reloading |
| `supply-flags.mjs`, `overview.mjs` | run-out flags and the read-only overview's minimisation |
| `services.mjs` | every treatment cadence and colour |
| `atelier-alert.mjs` | stop-pen push: rings once, silent on repeats, no PHI in the body |
| `push-crypto.mjs`, `push-flow.mjs`, `push-ui.mjs` | VAPID, delivery, the patient's switch |
| `gate*.mjs`, `activate.mjs`, `unlink.mjs` | sign-in |
| `card-links.mjs`, `click-every-link.mjs` | no link anywhere loses the card |

⚠ `doses.mjs` and `empty-card.mjs` were already failing before the latest
work. They assert templates and copy that have since changed, and need
updating.

**Freeze the clock in UI tests.** With a 5-on/2-off cycle, most real "todays"
are rest days and the dose card will not render.

---

## 23. Open items and pending decisions

**Decisions waiting on the physician:**

- Calendar events: remove the dial number so patients open the app (§15)?
- Fat dissolving cadence: 6–8 weeks × 2–3 sessions, or 8–10 weeks × 1–2 (§9)?
- Epitalon's 75- and 100-unit doses do not fit a 50-unit syringe: how should
  they be shown? (Today: the number in words, no drawing.)
- The nine December drafts and AOD each carry a `_review` list to resolve before
  approval (phase lengths, times of day, vial sizes, schedules).
- Tesamorelin and four other titrations are flagged `needsDose` as
  placeholders.

**Requested, not yet built:**

- **Membership information** (waiting on the content from the atelier)
- **Skincare regimen tab:** patients photograph or enter their products. This
  needs a storage decision, because photos are PHI-adjacent.
- **Patient instruction guide and FAQ** with screenshots
- **Treatment colours on the patient's phone calendar.** Apple colours events
  by calendar, not per event, so this needs one subscribed feed per treatment
  type.

**Known gaps:**

- Apple Wallet needs the $99 Apple Developer membership (which Apple sign-in
  also needs).
- Some older clinical copy is out of date: BPC-157 cycle text, the Tesamorelin
  "12–16 weeks on" line, the "BELLY (EASIEST)" label.
- The Vercel project still emails on every push and can be deleted. Netlify
  cleanup is partly done.
- The `patients/jessica/` folder name is historical. It serves every patient.

---

## 24. Practice details

- **The Charleston Atelier**, a luxury medical boutique
- 83 Cannon St, Charleston, SC 29403 · 843-377-3713 ·
  thecharlestonatelier.com
- Physician: Dr. Kendall Phelps-Polirer
- Google review link: https://g.page/r/CXnBtSAG298ZEBI/review
- Prefilled text opener: "Hi Dr. Phelps-Polirer — "
- Refill text: "Hi Dr. Phelps-Polirer — I need a refill of my {pen}."

**Programme pricing (from the menu):**

- GLP-1 Protocol: $299/month (medication, supplies, oversight)
- Peptide Protocol: $150/month per pen, à la carte
- Delivery: ship-to-home, cold chain, 2-day, $20
- Concierge Medical Care: $99/month
- Laboratory Review: $150
- The Atelier Advanced panel: $1,195 (members $995)
- Skincare starter set: $365 (members $349)
