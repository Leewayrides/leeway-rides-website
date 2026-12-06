# Implementation Notes — Pre-filled Square pay link + 15-minute unpaid nudge

Built Dec 5, 2026 on branch `feature/prefill-pay-nudge`. **Not pushed, not deployed.**
David gives the publish nod before any of this goes live.

## Why

GA4 November 2026: 27 quote submissions but only 19 booking-form starts. The
confirmation screen's pay button sent riders to a generic Square link where
they had to type the fare amount themselves (and dodge a pre-selected 15%
tip). Two fixes: pre-fill the exact amount, and remind anyone who still
hasn't paid ~15 minutes later.

## What changed, file by file

### `fare-calculator.html` (modified)
- New constant `DISPATCH_SITE_KEY` (placeholder `"__SET_DISPATCH_KEY__"`)
  next to the existing `STATUS_API`. Must match the Worker's `DISPATCH_KEY`
  secret — see David's steps below.
- `sendBooking()` now, before submitting to Web3Forms:
  1. Asks the holds Worker (`POST /pay-link`) for a Square payment link with
     the booking's **exact total** already in it.
  2. If the Worker answers, the dispatch email's "Payment" field says the
     customer got a PRE-FILLED link; if not, the wording is the old one.
- After a successful Web3Forms submit, it registers the booking with the
  Worker (`POST /bookings`) so the unpaid-nudge cron can watch it.
  Best-effort — a failure never affects the confirmation screen.
- Confirmation pay panel: with a pre-filled link, the copy says the exact
  fare is already filled in (no amount to type, no tip screen — tipping is
  disabled on these links) and the button points at the pre-filled URL.
  Without one, the panel is byte-for-byte the old behavior: generic link,
  "enter $X" copy, tip heads-up.
- The acknowledgment wording is unchanged in meaning: a **request received**,
  dispatch confirms the driver — never a confirmed ride.

### `worker/leeway-holds.js` (new — source for the existing `leeway-holds` Worker)
- `POST /pay-link` — creates a Square payment link (Square Checkout API,
  `quick_pay` with the exact amount, tipping off, the account's first ACTIVE
  location auto-detected so no location id is needed anywhere). Requires both
  secrets (below) plus the `X-Dispatch-Key` header matching `DISPATCH_KEY`.
  Idempotency key is the booking ref, so a retried submit can't double-create.
- `POST /bookings` — stores the booking in KV for the nudge (7-day expiry).
- `POST /payment-status` — the Nov 7, 2026 endpoint the page already uses.
  The version in this file is a **reference re-implementation** matching the
  response shape the page expects. ⚠️ The live Worker was created in the
  Cloudflare dashboard and its deployed handler may differ — when deploying,
  **keep the deployed `/payment-status` handler if it differs** and merge in
  only `/pay-link`, `/bookings`, and the cron.
- Cron `scheduled` handler — the unpaid nudge (see below).
- CORS restricted to `https://leewayrides.com` / `https://www.leewayrides.com`;
  other origins are refused.

### `worker/wrangler.toml` (new)
Deploy config for the Worker: name `leeway-holds`, a **1-minute cron
trigger**, and the `HOLDS` KV binding (namespace id is a placeholder —
see step 3 below). Secrets are never stored in this file.

## Feature 2 — the 15-minute unpaid nudge, honestly

How it works: the cron runs every minute, scans registered bookings, and for
any booking ≥15 minutes old it checks the Square order. Paid → record
deleted, no nudge. Unpaid → **exactly one** nudge, then never again:

- **If `EMAIL_API_KEY` is set** (optional): the nudge emails the customer
  directly — total, their pre-filled pay link, and the honest line that the
  request is received but the ride is confirmed only after dispatch verifies
  a driver post-payment (full refund if Leeway can't cover it).
- **Without it (default as built)**: the nudge goes to **dispatch** as a
  Web3Forms submission ("Unpaid booking nudge — LR-XXXXXX") with the rider's
  phone and pay link, so dispatch can text/call the rider — which matches how
  Leeway actually works the phones today. No third-party account needed.

Timing limitation: Cloudflare cron granularity + scan means the nudge lands
**15–16 minutes** after submit with the 1-minute cron in `wrangler.toml`
(on the free plan, a 5-minute cron is the safer setting → 15–20 minutes).
A nudge at *exactly* 15:00 would require a Durable Object alarm per booking
(one alarm set at submit time) — possible later, deliberately not built now.

## Fallback behavior (nothing set up yet)

Until the secrets exist, the Worker answers `503 {active:false}` on the new
endpoints — the same pattern `/payment-status` already uses — and the page
silently keeps today's behavior: generic Square link, typed amount, tip
heads-up. The site cannot break from this change being deployed early.

## David's remaining steps (the minimum)

1. **Paste two secrets** into Cloudflare → Workers & Pages → `leeway-holds`
   → Settings → Variables and Secrets:
   - `SQUARE_ACCESS_TOKEN` — from Square Dashboard → **Apps / Developers →
     API Keys** (the production access token for Leeway's Square account).
     ⚠️ This is also the key that switches on the existing "Check my ride
     status" button — same token, one paste.
   - `DISPATCH_KEY` — **a password you make up** (any long random string).
     Then put the *same* string in `fare-calculator.html`: replace
     `__SET_DISPATCH_KEY__` in the `DISPATCH_SITE_KEY` line (one-line edit,
     can be done in the GitHub web editor). Note: this key is visible in the
     page source by design — it's a speed bump against casual abuse of the
     pay-link endpoint, not a vault secret. The real money key is
     `SQUARE_ACCESS_TOKEN`, which never leaves the Worker.
2. **Deploy the Worker** with the new code (`worker/leeway-holds.js`),
   merging per the `/payment-status` warning above — or ask Slick to walk
   through it. If deploying via Wrangler, `worker/wrangler.toml` is ready.
3. **Create the KV namespace** for the nudge (dashboard → Storage &
   Databases → KV → Create namespace, name `leeway-holds-bookings`) and bind
   it to the Worker as `HOLDS` (or paste its id into `wrangler.toml`).
   Skip this and everything works except the nudge.
4. **Optional, for direct-to-customer nudge emails:** create a free Resend
   account, verify the sending domain, and add `EMAIL_API_KEY` (+ optionally
   `NUDGE_FROM`). Skip it and nudges go to dispatch instead (default above).
5. **Publish nod** for the site change itself (merge the branch), same as
   every website change.

## How to test

- Worker logic was verified locally (Node harness, Square/email mocked):
  inactive-without-secrets (503), wrong-key rejection (401), pre-filled link
  creation with exact amount + tipping off, booking registration, cron
  skipping fresh bookings, one dispatch heads-up at 16 min unpaid, no repeat
  nudge, paid bookings cleaned up silently, customer-email path when
  `EMAIL_API_KEY` is set.
- After deploy, end-to-end check: submit a test booking on the calculator,
  confirm the pay button opens Square with the exact fare pre-filled and no
  tip screen; leave it unpaid and confirm the nudge arrives ~15 minutes
  later (customer email if step 4 done, else a dispatch Web3Forms email).
  Then pay a test fare and confirm "Check my ride status" still works.
