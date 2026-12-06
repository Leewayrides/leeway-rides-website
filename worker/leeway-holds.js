// ============================================================================
// leeway-holds — Cloudflare Worker for leewayrides.com
//
// Endpoints (all POST, JSON):
//   /pay-link       Create a Square payment link for a booking's EXACT total,
//                   so the customer never types an amount. (Dec 5, 2026)
//   /bookings       Register a just-submitted booking so the unpaid nudge
//                   cron can watch it. (Dec 5, 2026)
//   /payment-status Pre-existing endpoint (Nov 7, 2026): the fare calculator's
//                   "Check my ride status" button. The handler below is a
//                   reference re-implementation matching the response shape
//                   the page already expects — if the live Worker's deployed
//                   handler differs, KEEP the deployed one and merge only the
//                   new routes + cron from this file. See IMPLEMENTATION-NOTES.md.
//
// Cron (every minute, see wrangler.toml):
//   Unpaid-booking nudge — ~15 minutes after a registered booking is still
//   unpaid, send ONE reminder (customer email if EMAIL_API_KEY is set,
//   otherwise a heads-up to dispatch via Web3Forms so dispatch can follow
//   up by phone/text, which is how Leeway actually confirms rides).
//
// Required Worker secrets (Cloudflare dashboard → Worker → Settings →
// Variables and Secrets). NOTHING secret is hardcoded in this file:
//   SQUARE_ACCESS_TOKEN  Square access token for Leeway's Square account.
//   DISPATCH_KEY         Shared secret the site sends as X-Dispatch-Key.
//                        Must match DISPATCH_SITE_KEY in fare-calculator.html.
// Optional:
//   EMAIL_API_KEY        Resend API key; enables emailing the nudge straight
//                        to the customer. Without it the nudge goes to dispatch.
//   NUDGE_FROM           From address for nudge emails (needs a domain
//                        verified with the email provider).
// Bindings:
//   HOLDS                KV namespace holding registered bookings (nudge).
//
// Graceful degradation is the design rule: if the secrets are not set, the
// endpoints answer 503 { active:false } and the website falls back to the
// generic Square pay link — exactly how /payment-status already behaves.
// ============================================================================

const SQUARE_API = "https://connect.squareup.com/v2";
const SQUARE_VERSION = "2024-12-18";
const ALLOWED_ORIGINS = ["https://leewayrides.com", "https://www.leewayrides.com"];
// Public Web3Forms form key — the same key already published in the site's
// pages (fare-calculator.html). Used ONLY for the dispatch heads-up fallback
// when no EMAIL_API_KEY is configured. It is a public form key, not a secret.
const WEB3FORMS_KEY = "a5f6de0a-7809-4119-b0e9-62eb6bcd4c28";
const NUDGE_AFTER_MS = 15 * 60 * 1000; // nudge once a booking is 15 min old
const BOOKING_TTL_SECONDS = 7 * 24 * 60 * 60; // forget bookings after 7 days

function json(body, status = 200, origin = null) {
  const headers = { "Content-Type": "application/json" };
  if (origin && ALLOWED_ORIGINS.includes(origin)) {
    headers["Access-Control-Allow-Origin"] = origin;
    headers["Vary"] = "Origin";
  }
  return new Response(JSON.stringify(body), { status, headers });
}

function configured(env) {
  return Boolean(env.SQUARE_ACCESS_TOKEN && env.DISPATCH_KEY);
}

function authorized(request, env) {
  const key = request.headers.get("X-Dispatch-Key") || "";
  return key.length > 0 && key === env.DISPATCH_KEY;
}

async function square(env, path, options = {}) {
  const res = await fetch(SQUARE_API + path, {
    ...options,
    headers: {
      "Authorization": "Bearer " + env.SQUARE_ACCESS_TOKEN,
      "Square-Version": SQUARE_VERSION,
      "Content-Type": "application/json",
      ...(options.headers || {}),
    },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = (data.errors && data.errors[0] && data.errors[0].detail) || ("Square API " + res.status);
    throw new Error(msg);
  }
  return data;
}

// Square payment links need a location id. Use the account's first ACTIVE
// location so David never has to paste a location id anywhere.
let cachedLocationId = null;
async function locationId(env) {
  if (cachedLocationId) return cachedLocationId;
  const data = await square(env, "/locations");
  const locs = data.locations || [];
  const active = locs.find((l) => l.status === "ACTIVE") || locs[0];
  if (!active) throw new Error("No Square location found on this account");
  cachedLocationId = active.id;
  return cachedLocationId;
}

// ---- POST /pay-link ---------------------------------------------------------
// Body: { ref, name, amount_cents, pickup?, dropoff?, date?, time? }
// Returns: { url, payment_link_id, order_id } — the pre-filled checkout URL.
async function handlePayLink(request, env, origin) {
  if (!configured(env)) return json({ active: false }, 503, origin);
  if (!authorized(request, env)) return json({ error: "unauthorized" }, 401, origin);
  const body = await request.json().catch(() => ({}));
  const amount = Math.round(Number(body.amount_cents));
  const ref = String(body.ref || "").slice(0, 32);
  if (!ref || !Number.isFinite(amount) || amount < 100) {
    return json({ error: "ref and a valid amount_cents are required" }, 400, origin);
  }
  const loc = await locationId(env);
  const descParts = ["Leeway Rides fare", ref];
  if (body.pickup && body.dropoff) descParts.push(body.pickup + " → " + body.dropoff);
  if (body.date) descParts.push(body.date + (body.time ? " at " + body.time : ""));
  const data = await square(env, "/online-checkout/payment-links", {
    method: "POST",
    body: JSON.stringify({
      idempotency_key: "paylink-" + ref,
      description: descParts.join(" · ").slice(0, 500),
      quick_pay: {
        name: ("Leeway Rides fare — " + (body.name || "Rider") + " (" + ref + ")").slice(0, 255),
        price_money: { amount, currency: "USD" },
        location_id: loc,
      },
      checkout_options: { allow_tipping: false },
      payment_note: "Booking request " + ref + " — request received; dispatch confirms the driver after payment.",
    }),
  });
  const link = data.payment_link || {};
  if (!link.url) throw new Error("Square did not return a payment link URL");
  return json({ url: link.url, payment_link_id: link.id, order_id: link.order_id }, 200, origin);
}

// ---- POST /bookings ---------------------------------------------------------
// Body: { ref, name, email?, phone?, amount_cents, pay_url, order_id?,
//         trip? } — stored in KV for the nudge cron.
async function handleRegisterBooking(request, env, origin) {
  if (!configured(env)) return json({ active: false }, 503, origin);
  if (!authorized(request, env)) return json({ error: "unauthorized" }, 401, origin);
  if (!env.HOLDS) return json({ active: false, reason: "KV not bound" }, 503, origin);
  const body = await request.json().catch(() => ({}));
  const ref = String(body.ref || "").slice(0, 32);
  const amount = Math.round(Number(body.amount_cents));
  if (!ref || !body.pay_url || !Number.isFinite(amount)) {
    return json({ error: "ref, pay_url and amount_cents are required" }, 400, origin);
  }
  const record = {
    ref,
    name: String(body.name || ""),
    email: String(body.email || ""),
    phone: String(body.phone || ""),
    amount_cents: amount,
    pay_url: String(body.pay_url),
    order_id: body.order_id ? String(body.order_id) : null,
    trip: String(body.trip || ""),
    created_at: Date.now(),
    nudged: false,
    nudge_channel: null,
  };
  await env.HOLDS.put("booking:" + ref, JSON.stringify(record), { expirationTtl: BOOKING_TTL_SECONDS });
  return json({ ok: true }, 200, origin);
}

// ---- POST /payment-status (reference re-implementation, Nov 7, 2026) --------
// Body: { name, amount_cents } → { matched, paid_cents } | 503 { active:false }
async function handlePaymentStatus(request, env, origin) {
  if (!env.SQUARE_ACCESS_TOKEN) return json({ active: false }, 503, origin);
  const body = await request.json().catch(() => ({}));
  const amount = Math.round(Number(body.amount_cents));
  const name = String(body.name || "").trim().toLowerCase();
  if (!name || !Number.isFinite(amount)) return json({ matched: false }, 200, origin);
  // Look at the most recent payments for an exact-amount completed payment,
  // then confirm the buyer name against the linked order's recipient.
  const data = await square(env, "/payments?sort_order=DESC&limit=100");
  const candidates = (data.payments || []).filter(
    (p) => (p.status === "COMPLETED" || p.status === "APPROVED") &&
           p.amount_money && p.amount_money.amount === amount
  );
  for (const p of candidates) {
    let buyer = (p.buyer_email_address || "").toLowerCase();
    if (!buyer && p.order_id) {
      try {
        const od = await square(env, "/orders/" + p.order_id);
        const ful = od.order && od.order.fulfillments && od.order.fulfillments[0];
        buyer = ((ful && ful.pickup_details && ful.pickup_details.recipient &&
                  ful.pickup_details.recipient.display_name) || "").toLowerCase();
      } catch (e) { /* fall through — amount-only match is not enough */ }
    }
    if (buyer && (buyer.includes(name) || name.includes(buyer))) {
      return json({ matched: true, paid_cents: p.amount_money.amount }, 200, origin);
    }
  }
  return json({ matched: false }, 200, origin);
}

// ---- Unpaid nudge (cron) ----------------------------------------------------
async function orderPaid(env, orderId) {
  if (!orderId) return false;
  const data = await square(env, "/orders/" + orderId);
  const order = data.order || {};
  if (order.state === "COMPLETED") return true;
  const tenders = order.tenders || [];
  return tenders.length > 0;
}

async function sendCustomerEmail(env, booking) {
  const total = "$" + (booking.amount_cents / 100).toFixed(2);
  const text =
    "Hi " + (booking.name || "there") + " — this is Leeway Rides.\n\n" +
    "Your ride request (" + booking.ref + ") is with dispatch, and your fare of " + total +
    " is still unpaid. Paying is what locks in your ride:\n\n" + booking.pay_url + "\n\n" +
    (booking.trip ? "Trip: " + booking.trip + "\n\n" : "") +
    "A quick note: your request is received, but your ride is only confirmed once " +
    "dispatch verifies your driver after payment. If we can't cover your ride, " +
    "we refund you in full.\n\nQuestions? Call dispatch at 980-470-7973.\n— Leeway Rides";
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      "Authorization": "Bearer " + env.EMAIL_API_KEY,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from: env.NUDGE_FROM || "Leeway Rides <bookings@leewayrides.com>",
      to: [booking.email],
      subject: "Your Leeway Rides fare of " + total + " is still unpaid — " + booking.ref,
      text,
    }),
  });
  if (!res.ok) throw new Error("Email API " + res.status);
}

async function sendDispatchHeadsUp(booking) {
  const total = "$" + (booking.amount_cents / 100).toFixed(2);
  const fd = new FormData();
  fd.append("access_key", WEB3FORMS_KEY);
  fd.append("subject", "Unpaid booking nudge — " + booking.ref);
  fd.append("from_name", "Leeway Rides (auto nudge)");
  fd.append("Booking Reference", booking.ref);
  fd.append("Rider Name", booking.name || "Not stated");
  fd.append("Phone", booking.phone || "Not stated");
  fd.append("Email", booking.email || "Not provided");
  fd.append("Total", total);
  fd.append("Trip", booking.trip || "See booking email");
  fd.append("Pay Link", booking.pay_url);
  fd.append("Message",
    "This booking request is still unpaid 15 minutes after submit. " +
    "No customer email was sent automatically (no email service configured) — " +
    "dispatch, please nudge the rider with the pay link above.");
  const res = await fetch("https://api.web3forms.com/submit", { method: "POST", body: fd });
  if (!res.ok) throw new Error("Web3Forms " + res.status);
}

async function runNudgeCron(env) {
  if (!env.HOLDS || !env.SQUARE_ACCESS_TOKEN) return;
  const now = Date.now();
  let cursor;
  do {
    const page = await env.HOLDS.list({ prefix: "booking:", cursor, limit: 100 });
    for (const key of page.keys) {
      const raw = await env.HOLDS.get(key.name);
      if (!raw) continue;
      let booking;
      try { booking = JSON.parse(raw); } catch (e) { continue; }
      if (booking.nudged || now - booking.created_at < NUDGE_AFTER_MS) continue;
      let paid = false;
      try { paid = await orderPaid(env, booking.order_id); } catch (e) { paid = false; }
      if (paid) {
        await env.HOLDS.delete(key.name);
        continue;
      }
      // One nudge per booking, ever.
      try {
        if (env.EMAIL_API_KEY && booking.email) {
          await sendCustomerEmail(env, booking);
          booking.nudge_channel = "customer-email";
        } else {
          await sendDispatchHeadsUp(booking);
          booking.nudge_channel = "dispatch-heads-up";
        }
        booking.nudged = true;
        booking.nudged_at = now;
        await env.HOLDS.put(key.name, JSON.stringify(booking), { expirationTtl: BOOKING_TTL_SECONDS });
      } catch (e) {
        // Leave nudged=false so the next cron pass retries.
        console.log("nudge failed for " + booking.ref + ": " + e.message);
      }
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
}

// ---- Router -------------------------------------------------------------------
export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const origin = request.headers.get("Origin");
    if (request.method === "OPTIONS") {
      const headers = {};
      if (origin && ALLOWED_ORIGINS.includes(origin)) {
        headers["Access-Control-Allow-Origin"] = origin;
        headers["Access-Control-Allow-Methods"] = "POST, OPTIONS";
        headers["Access-Control-Allow-Headers"] = "Content-Type, X-Dispatch-Key";
        headers["Vary"] = "Origin";
      }
      return new Response(null, { status: 204, headers });
    }
    if (request.method !== "POST") return json({ error: "not found" }, 404, origin);
    // Browsers always send Origin on cross-origin POSTs; refuse other sites.
    if (origin && !ALLOWED_ORIGINS.includes(origin)) {
      return json({ error: "forbidden origin" }, 403, origin);
    }
    try {
      if (url.pathname === "/pay-link") return await handlePayLink(request, env, origin);
      if (url.pathname === "/bookings") return await handleRegisterBooking(request, env, origin);
      if (url.pathname === "/payment-status") return await handlePaymentStatus(request, env, origin);
      return json({ error: "not found" }, 404, origin);
    } catch (e) {
      return json({ error: e.message || "internal error" }, 502, origin);
    }
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(runNudgeCron(env));
  },
};
