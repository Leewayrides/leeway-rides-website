// Leeway Rides — Square UPFRONT payment service (Cloudflare Worker)
// Built Nov 5, 2026 for LTS Connect Network Inc. Model revised Nov 5, 2026
// (David's decision): customers pay IN FULL on the website at booking time —
// no authorize/capture holds. If dispatch cannot cover a ride, dispatch
// refunds the payment in full from the dispatch page.
//
// What this does:
//   POST /charge    — a customer's browser sends a Square card token (from the
//                     Square Web Payments SDK on leewayrides.com) plus the fare
//                     total. This Worker creates a Square payment with
//                     autocomplete=true: a completed charge (status COMPLETED).
//   GET  /payments  — dispatch only (X-Dispatch-Key header): recent payments.
//   POST /refund    — dispatch only: refunds a payment IN FULL (ride not covered).
//   POST /payment-status — customer-facing (added Nov 7, 2026, David's approval):
//                     the fare calculator's "Check my ride status" button sends
//                     the rider's name + fare total; this searches Square Orders
//                     (payment-link checkouts land as orders) from the last 48h
//                     for a surname match with a total at or just above the fare
//                     (a tip may be added). Match = payment received, and the
//                     calculator shows the customer RIDE CONFIRMED. This is what
//                     lets a customer SEE that their trip is confirmed instead of
//                     only "REQUESTED — dispatch confirming."
//   GET  /dispatch  — a simple dispatch web page (key-gated in the page itself)
//                     listing recent payments with one-tap Refund buttons.
//                     Michelle uses this page — she needs NO Square account.
//
// Secrets (set in the Cloudflare dashboard, NEVER in this file):
//   SQUARE_ACCESS_TOKEN  — Square PRODUCTION access token (LTS Connect app)
//   SQUARE_LOCATION_ID   — Square location ID for LTS Connect (a plain variable)
//   DISPATCH_KEY         — a password David picks; gates /payments and /refund
//
// Card numbers never touch this Worker or leewayrides.com — the Square SDK
// turns the card into a one-time token in the customer's browser.

// MERGE NOTE (Dec 7, 2026): POST /pay-link, POST /bookings and the
// unpaid-nudge cron were merged into this LIVE file from branch
// feature/prefill-pay-nudge. Everything that was already live is preserved
// verbatim — in particular the /payment-status handler below is the deployed
// Nov 7 handler (Square Orders search by surname + fare window over 48h);
// it was deliberately NOT replaced by the branch's reference
// re-implementation, which matched differently (exact-amount Payments
// search). Extra bindings for the new pieces: HOLDS (KV namespace
// leeway-holds-bookings). Cron trigger: every minute (see wrangler.toml).

const SQUARE_HOST = "https://connect.squareup.com";
const SQUARE_VERSION = "2024-12-18";
const ALLOWED_ORIGINS = ["https://leewayrides.com", "https://www.leewayrides.com"];

function corsHeaders(request) {
  const origin = request.headers.get("Origin") || "";
  const allow = ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0];
  return {
    "Access-Control-Allow-Origin": allow,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-Dispatch-Key",
    "Access-Control-Max-Age": "86400",
  };
}

function json(request, obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json", ...corsHeaders(request) },
  });
}

async function square(env, method, path, body) {
  const res = await fetch(SQUARE_HOST + path, {
    method,
    headers: {
      "Authorization": "Bearer " + env.SQUARE_ACCESS_TOKEN,
      "Square-Version": SQUARE_VERSION,
      "Content-Type": "application/json",
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

function dispatchAuthorized(request, env) {
  const key = request.headers.get("X-Dispatch-Key") || "";
  return env.DISPATCH_KEY && key.length > 0 && key === env.DISPATCH_KEY;
}

function squareErr(data, fallback) {
  return (data.errors && data.errors[0] && (data.errors[0].detail || data.errors[0].code)) || fallback;
}

const DISPATCH_PAGE = `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Leeway Dispatch — Payments</title>
<style>
  body{font-family:-apple-system,"Segoe UI",Roboto,Arial,sans-serif;background:#f7f4fb;color:#241433;margin:0;padding:18px}
  .wrap{max-width:640px;margin:0 auto} h1{color:#3b1d5e;font-size:22px}
  .card{background:#fff;border-radius:12px;padding:14px;margin:12px 0;box-shadow:0 2px 8px rgba(36,20,51,.08)}
  button{padding:10px 14px;border:none;border-radius:8px;font-weight:700;cursor:pointer;margin-right:8px}
  .cap{background:#3b1d5e;color:#fff} .rel{background:#fff;color:#8b1e1e;border:2px solid #8b1e1e}
  input{width:100%;padding:11px;border:1.5px solid #cfc4dd;border-radius:9px;font-size:16px;box-sizing:border-box}
  .amt{font-size:20px;font-weight:800;color:#3b1d5e} .muted{color:#666;font-size:13px}
</style></head><body><div class="wrap">
<h1>Leeway Rides — Payments 💜💛</h1>
<p class="muted">Customers pay <strong>in full</strong> when they book on the website.
If we <strong>cannot cover a ride</strong>, tap <strong>Refund in full</strong> — the money goes back to the
customer's card (their bank usually shows it within a few business days). Only refund a ride we are not providing.</p>
<div class="card" id="keyCard">
  <label style="font-weight:600">Dispatch key</label>
  <input id="key" type="password" placeholder="Dispatch key">
  <button class="cap" style="margin-top:10px" onclick="load()">Show payments</button>
</div>
<div id="list"></div>
<script>
function key(){ return document.getElementById('key').value.trim(); }
async function load(){
  const r = await fetch('/payments', {headers:{'X-Dispatch-Key': key()}});
  const box = document.getElementById('list');
  if(!r.ok){ box.innerHTML = '<div class="card">That key did not work — check it and try again.</div>'; return; }
  const d = await r.json();
  if(!d.payments.length){ box.innerHTML = '<div class="card">No payments in the last 30 days.</div>'; return; }
  box.innerHTML = d.payments.map(function(p){
    var head = '<div class="amt">$' + (p.amount_cents/100).toFixed(2) + (p.refunded_cents > 0 ? ' — REFUNDED' : ' PAID') + '</div>';
    var btn = p.refunded_cents > 0 ? '' :
      '<div style="margin-top:10px"><button class="rel" onclick="refund(\\'' + p.id + '\\')">Refund in full</button></div>';
    return '<div class="card">' + head +
    '<div>' + p.note + '</div>' +
    '<div class="muted">Ref: ' + p.reference + ' · Card •••• ' + p.card_last4 + ' · Paid ' + p.created_at + '</div>' + btn + '</div>';
  }).join('');
}
async function refund(id){
  if(!confirm('Refund this payment IN FULL back to the customer? Only do this for a ride we are not providing.')) return;
  const r = await fetch('/refund', {method:'POST', headers:{'Content-Type':'application/json','X-Dispatch-Key': key()}, body: JSON.stringify({payment_id: id})});
  const d = await r.json();
  alert(r.ok ? ('Refund sent — status: ' + d.status) : ('Something went wrong: ' + (d.error || r.status)));
  load();
}
</script></div></body></html>`;


// ===========================================================================
// Added Dec 7, 2026 — merged into the LIVE Worker (see MERGE NOTE in header):
//   POST /pay-link  — pre-filled Square payment link for a booking's EXACT
//                     total, so the customer never types an amount.
//   POST /bookings  — register a just-submitted booking in KV (HOLDS) so the
//                     unpaid-nudge cron can watch it.
//   scheduled()     — cron: ONE unpaid nudge ~15 minutes after a booking is
//                     registered still unpaid (customer email if
//                     EMAIL_API_KEY is set, otherwise a heads-up to dispatch
//                     via Web3Forms so dispatch can follow up by phone/text).
// Graceful degradation: without SQUARE_ACCESS_TOKEN + DISPATCH_KEY these
// answer 503 { active:false } and the website keeps today's behavior
// (generic Square pay link, typed amount) — the site cannot break.
// ===========================================================================

// Public Web3Forms form key — the same key already published in the site's
// pages (fare-calculator.html). Used ONLY for the dispatch heads-up fallback
// when no EMAIL_API_KEY is configured. It is a public form key, not a secret.
const WEB3FORMS_KEY = "a5f6de0a-7809-4119-b0e9-62eb6bcd4c28";
const NUDGE_AFTER_MS = 15 * 60 * 1000; // nudge once a booking is 15 min old
const BOOKING_TTL_SECONDS = 7 * 24 * 60 * 60; // forget bookings after 7 days

// ---- Customer: pre-filled pay link for the exact fare ----
async function handlePayLink(request, env) {
  if (!env.SQUARE_ACCESS_TOKEN || !env.DISPATCH_KEY) {
    return json(request, { active: false }, 503);
  }
  if (!dispatchAuthorized(request, env)) return json(request, { error: "unauthorized" }, 401);
  let body;
  try { body = await request.json(); } catch { return json(request, { error: "bad request" }, 400); }
  const amount = Math.round(Number(body.amount_cents));
  const ref = String(body.ref || "").slice(0, 32);
  if (!ref || !Number.isFinite(amount) || amount < 100) {
    return json(request, { error: "ref and a valid amount_cents are required" }, 400);
  }
  const descParts = ["Leeway Rides fare", ref];
  if (body.pickup && body.dropoff) descParts.push(body.pickup + " → " + body.dropoff);
  if (body.date) descParts.push(body.date + (body.time ? " at " + body.time : ""));
  const { status, data } = await square(env, "POST", "/v2/online-checkout/payment-links", {
    idempotency_key: "paylink-" + ref,
    description: descParts.join(" · ").slice(0, 500),
    quick_pay: {
      name: ("Leeway Rides fare — " + (body.name || "Rider") + " (" + ref + ")").slice(0, 255),
      price_money: { amount, currency: "USD" },
      location_id: env.SQUARE_LOCATION_ID,
    },
    checkout_options: { allow_tipping: false },
    payment_note: "Booking request " + ref + " — request received; dispatch confirms the driver after payment.",
  });
  const link = data.payment_link || {};
  if (status !== 200 || !link.url) {
    return json(request, { error: squareErr(data, "Square did not return a payment link") }, 502);
  }
  return json(request, { url: link.url, payment_link_id: link.id, order_id: link.order_id });
}

// ---- Booking registration for the unpaid nudge ----
async function handleRegisterBooking(request, env) {
  if (!env.SQUARE_ACCESS_TOKEN || !env.DISPATCH_KEY) {
    return json(request, { active: false }, 503);
  }
  if (!dispatchAuthorized(request, env)) return json(request, { error: "unauthorized" }, 401);
  if (!env.HOLDS) return json(request, { active: false, reason: "KV not bound" }, 503);
  let body;
  try { body = await request.json(); } catch { return json(request, { error: "bad request" }, 400); }
  const ref = String(body.ref || "").slice(0, 32);
  const amount = Math.round(Number(body.amount_cents));
  if (!ref || !body.pay_url || !Number.isFinite(amount)) {
    return json(request, { error: "ref, pay_url and amount_cents are required" }, 400);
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
  return json(request, { ok: true });
}

// ---- Unpaid nudge (cron) ----
async function orderPaid(env, orderId) {
  if (!orderId) return false;
  const { status, data } = await square(env, "GET", "/v2/orders/" + orderId);
  if (status !== 200) return false;
  const order = data.order || {};
  if (order.state === "COMPLETED") return true;
  return (order.tenders || []).length > 0;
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

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, { headers: corsHeaders(request) });
    }

    if (url.pathname === "/health") {
      return json(request, { ok: true, service: "leeway-payments" });
    }

    if (url.pathname === "/dispatch" && request.method === "GET") {
      return new Response(DISPATCH_PAGE, {
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    }

    // ---- Customer: pay in full at booking ----
    if (url.pathname === "/charge" && request.method === "POST") {
      let body;
      try { body = await request.json(); } catch { return json(request, { error: "bad request" }, 400); }
      const amount = Number(body.amount_cents);
      if (!body.source_id || !Number.isInteger(amount) || amount < 100 || amount > 100000) {
        return json(request, { error: "invalid amount or card token" }, 400);
      }
      const ref = String(body.booking_ref || "").slice(0, 40);
      const note = String(body.note || "Leeway Rides booking").slice(0, 200);
      const { status, data } = await square(env, "POST", "/v2/payments", {
        source_id: body.source_id,
        idempotency_key: crypto.randomUUID(),
        amount_money: { amount, currency: "USD" },
        autocomplete: true,
        location_id: env.SQUARE_LOCATION_ID,
        reference_id: ref,
        note,
      });
      if (status !== 200 || !data.payment) {
        return json(request, { error: squareErr(data, "card was not accepted") }, 402);
      }
      const p = data.payment;
      if (p.status !== "COMPLETED") {
        return json(request, { error: "payment did not complete (status: " + p.status + ")" }, 402);
      }
      return json(request, {
        payment_id: p.id,
        status: p.status, // COMPLETED = paid in full
        amount_cents: p.amount_money.amount,
        card_last4: p.card_details && p.card_details.card ? p.card_details.card.last_4 : "",
        receipt_url: p.receipt_url || "",
      });
    }

    // ---- Dispatch: list recent payments ----
    if (url.pathname === "/payments" && request.method === "GET") {
      if (!dispatchAuthorized(request, env)) return json(request, { error: "unauthorized" }, 401);
      const since = new Date(Date.now() - 30 * 24 * 3600 * 1000).toISOString();
      const { status, data } = await square(env, "GET",
        "/v2/payments?sort_order=DESC&limit=100&begin_time=" + encodeURIComponent(since));
      if (status !== 200) return json(request, { error: "square read failed" }, 502);
      const payments = (data.payments || [])
        .filter((p) => p.status === "COMPLETED")
        .map((p) => ({
          id: p.id,
          amount_cents: p.amount_money.amount,
          refunded_cents: p.refunded_money ? p.refunded_money.amount : 0,
          reference: p.reference_id || "",
          note: p.note || "",
          card_last4: p.card_details && p.card_details.card ? p.card_details.card.last_4 : "",
          created_at: p.created_at,
        }));
      return json(request, { payments });
    }

    // ---- Customer: check whether my fare payment landed ----
    if (url.pathname === "/payment-status" && request.method === "POST") {
      if (!env.SQUARE_ACCESS_TOKEN) {
        return json(request, { active: false, error: "status check is not switched on yet" }, 503);
      }
      let body;
      try { body = await request.json(); } catch { return json(request, { error: "bad request" }, 400); }
      const amount = Number(body.amount_cents);
      const rawName = String(body.name || "").trim().toLowerCase();
      const tokens = rawName.split(/[^a-z]+/).filter((t) => t.length >= 3);
      if (!Number.isInteger(amount) || amount < 100 || amount > 100000 || tokens.length === 0) {
        return json(request, { error: "name and fare total required" }, 400);
      }
      const surname = tokens[tokens.length - 1];
      const since = new Date(Date.now() - 48 * 3600 * 1000).toISOString();
      const { status, data } = await square(env, "POST", "/v2/orders/search", {
        location_ids: [env.SQUARE_LOCATION_ID],
        query: {
          filter: { date_time_filter: { created_at: { start_at: since } } },
          sort: { sort_field: "CREATED_AT", sort_order: "DESC" },
        },
        limit: 50,
      });
      if (status !== 200) return json(request, { error: "square read failed" }, 502);
      const cap = Math.ceil(amount * 1.3); // fare + up to a 30% tip window
      const hit = (data.orders || []).find((o) => {
        if (o.state === "CANCELED") return false;
        const total = o.total_money && o.total_money.amount;
        if (!Number.isInteger(total) || total < amount || total > cap) return false;
        return JSON.stringify(o).toLowerCase().includes(surname);
      });
      if (!hit) return json(request, { active: true, matched: false });
      return json(request, {
        active: true,
        matched: true,
        paid_cents: hit.total_money.amount,
        paid_at: hit.created_at,
      });
    }

    // ---- Dispatch: refund a payment in full ----
    if (url.pathname === "/refund" && request.method === "POST") {
      if (!dispatchAuthorized(request, env)) return json(request, { error: "unauthorized" }, 401);
      let body;
      try { body = await request.json(); } catch { return json(request, { error: "bad request" }, 400); }
      if (!body.payment_id) return json(request, { error: "payment_id required" }, 400);
      const got = await square(env, "GET", "/v2/payments/" + body.payment_id);
      if (got.status !== 200 || !got.data.payment) {
        return json(request, { error: squareErr(got.data, "payment not found") }, 502);
      }
      const p = got.data.payment;
      const already = p.refunded_money ? p.refunded_money.amount : 0;
      const remaining = p.amount_money.amount - already;
      if (remaining <= 0) return json(request, { error: "this payment was already fully refunded" }, 400);
      const { status, data } = await square(env, "POST", "/v2/refunds", {
        idempotency_key: crypto.randomUUID(),
        payment_id: p.id,
        amount_money: { amount: remaining, currency: p.amount_money.currency || "USD" },
        reason: "Ride could not be covered — refunded in full by Leeway Rides dispatch",
      });
      if (status !== 200 || !data.refund) {
        return json(request, { error: squareErr(data, "refund failed") }, 502);
      }
      return json(request, { refund_id: data.refund.id, status: data.refund.status, amount_cents: remaining });
    }

    // ---- Customer: pre-filled pay link for the exact fare (Dec 7, 2026) ----
    if (url.pathname === "/pay-link" && request.method === "POST") {
      return handlePayLink(request, env);
    }

    // ---- Booking registration for the unpaid nudge (Dec 7, 2026) ----
    if (url.pathname === "/bookings" && request.method === "POST") {
      return handleRegisterBooking(request, env);
    }

    return json(request, { error: "not found" }, 404);
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(runNudgeCron(env));
  },
};
