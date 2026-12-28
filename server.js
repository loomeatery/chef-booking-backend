// server.js — COMPLETE DROP-IN (ESM)
// Flow: Create PENDING booking -> Stripe Checkout -> webhook CONFIRMS & emails
// Service area: Manhattan, Brooklyn, Queens, Nassau, Suffolk

import { creditSchema, installCreditRoutes, CreditError, startCredit, settleCredit, releaseCredit, sweepCredit } from "./booking-credit.js";
import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import Stripe from "stripe";
import pkg from "pg";
import { fileURLToPath } from "url";
import path from "path";
import fs from "fs";
import ical from "ical-generator";
import crypto from "crypto";

function loadGiftCardPDF() {
  const pdfPath = path.join(process.cwd(), "pdf/giftcard-template.pdf");
  return fs.readFileSync(pdfPath); // returns raw bytes
}

dotenv.config();

const app  = express();
const port = process.env.PORT || 3000;

app.disable("x-powered-by");
app.set("trust proxy", 1);
app.use((_req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  res.setHeader("X-Frame-Options", "DENY");
  next();
});

// ----------------- Stripe -----------------
const STRIPE_SECRET = process.env.STRIPE_SECRET || "";
const STRIPE_WEBHOOK_SECRET = process.env.STRIPE_WEBHOOK_SECRET || "";
export const STRIPE_BALANCE_PRODUCT_ID = "private_event_remaining_balance";
if (!STRIPE_SECRET) console.warn("⚠️ STRIPE_SECRET is not set.");
if (!process.env.SITE_URL) console.warn("⚠️ SITE_URL is not set.");
const stripe = new Stripe(STRIPE_SECRET);

// ----------------- Postgres -----------------
const { Pool } = pkg;
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL ? { rejectUnauthorized: false } : false
});

async function initSchema() {
  // Base tables
  await pool.query(`
    CREATE TABLE IF NOT EXISTS bookings (
      id BIGSERIAL PRIMARY KEY,
      start_at TIMESTAMPTZ NOT NULL,
      end_at   TIMESTAMPTZ NOT NULL,
      status   TEXT NOT NULL DEFAULT 'pending', -- pending|confirmed|canceled
      customer_name  TEXT,
      customer_email TEXT,
      stripe_session_id TEXT UNIQUE,
      created_via TEXT DEFAULT 'online',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
    
  await pool.query(`
    CREATE TABLE IF NOT EXISTS gift_cards (
      id BIGSERIAL PRIMARY KEY,
      code TEXT UNIQUE NOT NULL,
      amount_cents INTEGER NOT NULL,
      original_amount_cents INTEGER NOT NULL,
      buyer_name TEXT,
      buyer_email TEXT,
      recipient_name TEXT,
      recipient_email TEXT,
      message TEXT,
      deliver_on DATE,
      with_basket BOOLEAN DEFAULT false,
      stripe_session_id TEXT UNIQUE,
      status TEXT DEFAULT 'active',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS gift_cards_code_idx ON gift_cards (code);`);

    // One-time safety fix for old tables missing columns
  await pool.query(`
    ALTER TABLE gift_cards
      ADD COLUMN IF NOT EXISTS with_basket BOOLEAN DEFAULT false,
      ADD COLUMN IF NOT EXISTS original_amount_cents INTEGER NOT NULL DEFAULT 0;
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS blackout_dates (
      id BIGSERIAL PRIMARY KEY,
      start_at TIMESTAMPTZ NOT NULL,
      end_at   TIMESTAMPTZ NOT NULL,
      reason   TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  // Dedupe + index for blackouts
  await pool.query(`
    DELETE FROM blackout_dates a
    USING blackout_dates b
    WHERE a.start_at = b.start_at
      AND a.id < b.id;
  `);
  await pool.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS blackout_unique_start
      ON blackout_dates (start_at);
  `);

  // Add new/nullable booking columns idempotently
  const alters = [
    `ALTER TABLE bookings ADD COLUMN IF NOT EXISTS created_via TEXT DEFAULT 'online'`,
    `ALTER TABLE bookings ADD COLUMN IF NOT EXISTS package_id TEXT`,
    `ALTER TABLE bookings ADD COLUMN IF NOT EXISTS package_title TEXT`,
    `ALTER TABLE bookings ADD COLUMN IF NOT EXISTS guests INTEGER`,
    `ALTER TABLE bookings ADD COLUMN IF NOT EXISTS phone TEXT`,
    `ALTER TABLE bookings ADD COLUMN IF NOT EXISTS address_line1 TEXT`,
    `ALTER TABLE bookings ADD COLUMN IF NOT EXISTS city TEXT`,
    `ALTER TABLE bookings ADD COLUMN IF NOT EXISTS state TEXT`,
    `ALTER TABLE bookings ADD COLUMN IF NOT EXISTS zip TEXT`,
    `ALTER TABLE bookings ADD COLUMN IF NOT EXISTS diet_notes TEXT`,
    `ALTER TABLE bookings ADD COLUMN IF NOT EXISTS staff TEXT`,
    `ALTER TABLE bookings ADD COLUMN IF NOT EXISTS subtotal_cents INTEGER`,
    `ALTER TABLE bookings ADD COLUMN IF NOT EXISTS deposit_cents INTEGER`,
    `ALTER TABLE bookings ADD COLUMN IF NOT EXISTS balance_cents INTEGER`,
    `ALTER TABLE bookings ADD COLUMN IF NOT EXISTS balance_paid_cents INTEGER`,
    `ALTER TABLE bookings ADD COLUMN IF NOT EXISTS balance_paid_at TIMESTAMPTZ`,
    `ALTER TABLE bookings ADD COLUMN IF NOT EXISTS balance_stripe_session_id TEXT`,
    `ALTER TABLE bookings ADD COLUMN IF NOT EXISTS bartender BOOLEAN DEFAULT false`,
    `ALTER TABLE bookings ADD COLUMN IF NOT EXISTS tablescape BOOLEAN DEFAULT false`,
    `ALTER TABLE bookings ADD COLUMN IF NOT EXISTS bartender_fee_cents INTEGER`,
    `ALTER TABLE bookings ADD COLUMN IF NOT EXISTS tablescape_fee_cents INTEGER`,
    `ALTER TABLE bookings ADD COLUMN IF NOT EXISTS client_reference_id TEXT`
  ];
  for (const sql of alters) await pool.query(sql);
  await pool.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS bookings_balance_session_unique
      ON bookings (balance_stripe_session_id)
      WHERE balance_stripe_session_id IS NOT NULL;
  `);

  await pool.query(creditSchema);
  setInterval(() => sweepCredit(pool,stripe).catch(() => console.warn('Credit sweep deferred')), 120000).unref();
  console.log("✅ Database schema ready");
}
if (process.env.NODE_ENV !== "test") {
  initSchema().catch(e => { console.error("DB init failed:", e); process.exit(1); });
}

// ----------------- Helpers -----------------
function fmtUSD(cents){ try { return `$${(Number(cents)/100).toFixed(2)}`; } catch { return "$0.00"; } }

export function inAllowedZip(zip) {
  if (!/^\d{5}$/.test(String(zip))) return false;
  const z = Number(zip);
  const manhattan = (z >= 10000 && z <= 10299);
  const queens111 = (z >= 11100 && z <= 11199);
  const brooklyn  = (z >= 11200 && z <= 11299);
  const queens134 = (z >= 11300 && z <= 11499);
  const queens116 = (z >= 11600 && z <= 11699);
  const nassau    = (z >= 11000 && z <= 11599);
  const suffolk   = (z >= 11700 && z <= 11999);
  return manhattan || queens111 || brooklyn || queens134 || queens116 || nassau || suffolk;
}

function shortCodeFromSessionId(sessionId = '') {
  return (sessionId || '').replace(/[^a-zA-Z0-9]/g,'').slice(-8).toUpperCase();
}

function escapeHtml(value = "") {
  return String(value).replace(/[&<>'"]/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;"
  })[char]);
}

export function safeTokenEqual(provided, expected) {
  const left = Buffer.from(String(provided || ""));
  const right = Buffer.from(String(expected || ""));
  return left.length === right.length && left.length > 0 && crypto.timingSafeEqual(left, right);
}

function calendarFeedHasDetails(req) {
  // ADMIN_TOKEN is retained as a legacy fallback so existing Render services
  // can adopt the private feed without renaming or exposing their stored token.
  const expected = (process.env.CALENDAR_FEED_TOKEN || process.env.ADMIN_TOKEN || "").trim();
  const provided = (req.query.token || "").toString().trim();
  return Boolean(expected) && safeTokenEqual(provided, expected);
}

function protectCalendarResponse(res) {
  res.setHeader("Content-Type", "text/calendar; charset=utf-8");
  res.setHeader("Cache-Control", "private, no-store");
  res.setHeader("X-Robots-Tag", "noindex, nofollow, noarchive");
}

export const BOOKING_PACKAGES = Object.freeze({
  tasting:  Object.freeze({ perPerson: 225, depositPct: 0.30 }),
  family:   Object.freeze({ perPerson: 215, depositPct: 0.30 }),
  // Keep the legacy package ID because the live Squarespace form already uses
  // it, but price Pig Roast as the same flat-rate package shown to customers.
  cocktail: Object.freeze({ flatPrice: 2750, depositPct: 0.30 }),
  dinner2:  Object.freeze({ perPerson: 200, depositPct: 0.30 })
});

export const PACKAGE_TITLES = Object.freeze({
  tasting:  "Tasting Menu",
  family:   "Family-Style Dinner",
  cocktail: "Pig Roast",
  dinner2:  "Group Pasta Class"
});

export function classifyCheckoutPayment(metadata = {}) {
  if (metadata.type === "gift_card") return "gift_card";
  if (metadata.event_id) return "popup";
  if (metadata.payment_type === "balance") return "balance";
  if (metadata.booking_id) return "deposit";
  return "unclassified";
}

export function bookingAcknowledgementsValid(body = {}) {
  const hasKitchenField = Object.prototype.hasOwnProperty.call(body, "ackKitchenLeadTime");
  const hasTermsField = Object.prototype.hasOwnProperty.call(body, "agreedToTerms");

  // The current Squarespace form enforces both required checkboxes in the
  // browser but its legacy payload does not include either value. Preserve
  // that live contract until the form payload is updated. Once either field
  // is present, require both to be explicitly affirmative.
  if (!hasKitchenField && !hasTermsField) return true;

  const accepted = value => value === true || ["yes", "true", "1", "on"].includes(String(value || "").toLowerCase());
  return accepted(body.ackKitchenLeadTime) && accepted(body.agreedToTerms);
}

export function parseDollarAmount(value) {
  const normalized = String(value ?? "").trim();
  if (!/^\d{1,6}(?:\.\d{1,2})?$/.test(normalized)) return null;
  const cents = Math.round(Number(normalized) * 100);
  return Number.isSafeInteger(cents) && cents >= 50 && cents <= 100_000_00 ? cents : null;
}

function isValidISODate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value || ""))) return false;
  const date = new Date(`${value}T12:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function formatEmailDate(value) {
  if (!isValidISODate(value)) return "your upcoming event";
  const date = new Date(`${value}T12:00:00Z`);
  return new Intl.DateTimeFormat("en-US", {
    month: "long",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC"
  }).format(date);
}

export function buildBalancePaymentLink({
  priceId,
  amountCents,
  bookingId = "",
  clientName,
  clientEmail,
  eventDate,
  packageTitle = "Private Event",
  invoiceNumber = "",
  successBaseUrl
}) {
  const metadata = {
    payment_type: "balance",
    booking_id: bookingId ? String(bookingId) : "",
    client_name: String(clientName || "").slice(0, 120),
    email: String(clientEmail || "").slice(0, 200),
    event_date: String(eventDate || "").slice(0, 10),
    package_title: String(packageTitle || "Private Event").slice(0, 120),
    invoice_number: String(invoiceNumber || "").slice(0, 80),
    amount_cents: String(amountCents)
  };

  return {
    line_items: [{ price: priceId, quantity: 1 }],
    payment_method_types: ["card"],
    billing_address_collection: "required",
    after_completion: {
      type: "redirect",
      redirect: {
        url: `${successBaseUrl}/booking-success?balance=1&session_id={CHECKOUT_SESSION_ID}`
      }
    },
    restrictions: { completed_sessions: { limit: 1 } },
    inactive_message: "This balance has already been paid. If you have questions, please contact Chef Christopher LaMagna.",
    metadata,
    payment_intent_data: { metadata },
    custom_text: {
      submit: { message: "This payment completes the remaining balance for your private event." }
    }
  };
}

export function buildBalancePrice({
  productId,
  amountCents,
  packageTitle = "Private Event",
  invoiceNumber = "",
  clientName = "",
  eventDate = ""
}) {
  const invoiceLabel = String(invoiceNumber || "").trim();
  const priceLabel = [eventDate, clientName, packageTitle]
    .map(value => String(value || "").trim())
    .filter(Boolean)
    .join(" — ")
    .slice(0, 250);
  return {
    currency: "usd",
    unit_amount: amountCents,
    product: productId,
    nickname: priceLabel || "Private Event Remaining Balance",
    metadata: {
      payment_type: "balance",
      event_date: String(eventDate || "").slice(0, 10),
      package_title: String(packageTitle || "Private Event").slice(0, 120),
      invoice_number: invoiceLabel.slice(0, 80)
    }
  };
}

export function buildBalanceProduct() {
  return {
    id: STRIPE_BALANCE_PRODUCT_ID,
    name: "PRIVATE EVENT — REMAINING BALANCE",
    description: "Final balance payments for private events invoiced outside Stripe.",
    shippable: false,
    metadata: { payment_type: "balance" }
  };
}

async function ensureBalanceProduct() {
  try {
    const product = await stripe.products.retrieve(STRIPE_BALANCE_PRODUCT_ID);
    if (product.active === false) {
      await stripe.products.update(STRIPE_BALANCE_PRODUCT_ID, { active: true });
    }
    return STRIPE_BALANCE_PRODUCT_ID;
  } catch (error) {
    if (error?.code !== "resource_missing") throw error;
    try {
      const product = await stripe.products.create(buildBalanceProduct());
      return product.id;
    } catch (createError) {
      // A simultaneous first request can create the deterministic product ID
      // between the retrieve and create calls. In that case, safely reuse it.
      if (createError?.code === "resource_already_exists" || /already exists/i.test(createError?.message || "")) {
        return STRIPE_BALANCE_PRODUCT_ID;
      }
      throw createError;
    }
  }
}

export function buildBalancePaidEmail({
  clientName,
  amountText,
  eventDate,
  packageTitle,
  invoiceNumber = "",
  receiptUrl = ""
}) {
  const firstName = escapeHtml((clientName || "there").trim().split(/\s+/)[0] || "there");
  const safeAmount = escapeHtml(amountText || "Payment received");
  const safeDate = escapeHtml(formatEmailDate(eventDate));
  const safePackage = escapeHtml(packageTitle || "Private Event");
  const safeInvoice = escapeHtml(invoiceNumber);
  const invoiceRow = safeInvoice
    ? `<tr><td style="padding:5px 0;color:#666">Invoice</td><td align="right" style="padding:5px 0;font-weight:600">${safeInvoice}</td></tr>`
    : "";
  const receiptBlock = receiptUrl
    ? `<p style="margin:26px 0 0;text-align:center"><a href="${escapeHtml(receiptUrl)}" style="color:#687660;text-decoration:underline">View your Stripe receipt</a></p>`
    : "";

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#fbfbf8;color:#202020">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" bgcolor="#fbfbf8"><tr><td align="center" style="padding:38px 16px">
    <table role="presentation" width="600" cellspacing="0" cellpadding="0" border="0" style="width:100%;max-width:600px;margin:0 auto">
      <tr><td align="center" style="padding:0 0 20px;font-family:Arial,sans-serif;font-size:11px;letter-spacing:4px;color:#68705f">CHEF CHRISTOPHER LAMAGNA</td></tr>
      <tr><td align="center" style="padding:0 0 21px;font-family:Georgia,'Times New Roman',serif;font-size:40px;line-height:48px;color:#171717">Your balance is paid in full.</td></tr>
      <tr><td align="center" style="padding:0 0 34px"><span style="display:inline-block;width:76px;border-top:1px solid #7a8672"></span></td></tr>
      <tr><td style="padding:0 0 28px;font-family:Georgia,'Times New Roman',serif;font-size:18px;line-height:30px">
        <p style="margin:0 0 17px">Hi ${firstName},</p>
        <p style="margin:0">Thank you—your remaining balance has been received. Your private dining experience is fully paid, and there is nothing further due at this time.</p>
      </td></tr>
      <tr><td style="border-top:1px solid #9ba295;border-bottom:1px solid #9ba295;padding:18px 0;font-family:Arial,sans-serif;font-size:13px;line-height:20px">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0">
          <tr><td style="padding:5px 0;color:#666">Event</td><td align="right" style="padding:5px 0;font-weight:600">${safeDate}</td></tr>
          <tr><td style="padding:5px 0;color:#666">Experience</td><td align="right" style="padding:5px 0;font-weight:600">${safePackage}</td></tr>
          <tr><td style="padding:5px 0;color:#666">Payment received</td><td align="right" style="padding:5px 0;font-weight:600">${safeAmount}</td></tr>
          ${invoiceRow}
        </table>
      </td></tr>
      <tr><td align="center" style="padding:34px 0 0;font-family:Georgia,'Times New Roman',serif;font-size:18px;line-height:29px">We look forward to cooking for you.</td></tr>
      ${receiptBlock ? `<tr><td>${receiptBlock}</td></tr>` : ""}
      <tr><td align="center" style="padding:34px 0 12px;font-family:'Brush Script MT','Segoe Script',cursive;font-size:30px;color:#171717">Christopher LaMagna</td></tr>
      <tr><td align="center" style="font-family:Arial,sans-serif;font-size:12px;color:#4f534d">Chef Christopher LaMagna · Private Dining</td></tr>
    </table>
  </td></tr></table>
</body></html>`;
}

export function buildGenericPaymentEmail({ clientName, amountText, receiptUrl = "" }) {
  const firstName = escapeHtml((clientName || "there").trim().split(/\s+/)[0] || "there");
  const receipt = receiptUrl
    ? `<p><a href="${escapeHtml(receiptUrl)}">View your Stripe receipt</a></p>`
    : "";
  return `<div style="font-family:Arial,sans-serif;line-height:1.6;max-width:600px;margin:0 auto">
    <h2>Payment received</h2>
    <p>Hi ${firstName},</p>
    <p>Thank you. We received your payment of <strong>${escapeHtml(amountText || "the submitted amount")}</strong>.</p>
    ${receipt}
    <p>If you have any questions, reply to this email anytime.</p>
  </div>`;
}

// Google Calendar appointment schedule shown after a private-event deposit.
// Render can override this with CONSULTATION_BOOKING_URL if the schedule ever changes.
const CONSULTATION_BOOKING_URL = (process.env.CONSULTATION_BOOKING_URL || "https://calendar.google.com/calendar/u/0/appointments/schedules/AcZssZ3pyXHPkyhh4_Hyw5_0d6AeUWBF5_W2HYlaXli9S0mdZOLubUtvCAy4FQQQHdKV0EPzbQANKr1F").trim();

// ---- Access code helpers ----
function parseCodes() {
  const raw = (process.env.MIN_OVERRIDE_CODES || "").trim();
  if (!raw) return [];
  return raw.split(",").map(s => s.trim()).filter(Boolean).map(s => s.toUpperCase());
}
function codeOK(code) {
  if (!code) return false;
  const set = parseCodes();
  return set.includes(String(code).trim().toUpperCase());
}

// ----------------- Email helper (Resend) -----------------
async function sendEmail({ to, subject, html, attachments = [] }) {
  try {
    const key = process.env.RESEND_API_KEY;
    if (!key) { 
      console.warn("RESEND_API_KEY not set; skipping email."); 
      return; 
    }

    const payload = {
      from: process.env.FROM_EMAIL || "Chef Chris <bookings@privatechefchristopherlamagna.com>",
      to: Array.isArray(to) ? to : [to],
      subject,
      html,
      // Only include attachments if provided
      attachments: attachments.length > 0 ? attachments : undefined,
      reply_to: process.env.REPLY_TO || "loomeatery@gmail.com"
    };

    const resp = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${key}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify(payload)
    });

    if (!resp.ok) {
      console.error("Email send failed:", await resp.text());
    } else {
      console.log(`✅ Email sent (${payload.to.length} recipient${payload.to.length === 1 ? "" : "s"})`);
    }
  } catch (e) {
    console.error("sendEmail error:", e);
  }
}

// -------------- STRIPE WEBHOOK (raw body) --------------
app.post("/api/stripe/webhook", express.raw({ type: "application/json" }), async (req, res) => {
  try {
    if (!STRIPE_WEBHOOK_SECRET) {
      console.error("STRIPE_WEBHOOK_SECRET is not configured; webhook cannot be verified.");
      return res.status(503).send("Webhook unavailable");
    }
    const sig = req.headers["stripe-signature"];
    let event;
    try {
      event = stripe.webhooks.constructEvent(req.body, sig, STRIPE_WEBHOOK_SECRET);
    } catch (err) {
      console.error("❌ Webhook signature verification failed:", err.message);
      return res.status(400).send(`Webhook Error: ${err.message}`);
    }

    if (event.type === "checkout.session.expired" && event.data.object.metadata?.gift_credit_cents) {
      await releaseCredit(pool,event.data.object);
      return res.json({received:true});
    }
    if (event.type === "checkout.session.completed") {
      const session = event.data.object;
      const md = session.metadata || {};
      const paymentKind = classifyCheckoutPayment(md);
      
if (paymentKind === "gift_card") {

  const code = `CHRIS-GIFT-${crypto.randomBytes(6).toString("hex").toUpperCase()}`;

  // --- Save to DB ---
  await pool.query(`
    INSERT INTO gift_cards (
      code, amount_cents, original_amount_cents, with_basket,
      buyer_name, buyer_email, recipient_name, recipient_email,
      message, deliver_on, stripe_session_id, status
    ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
  `, [
    code,
    md.amount_cents,
    md.amount_cents,
    md.with_basket === "true",
    md.buyer_name,
    md.buyer_email,
    md.recipient_name,
    md.recipient_email,
    md.message || null,
    md.deliver_on || null,
    session.id,
    "active"
  ]);

  // --- Load the BLANK PDF template ---
  const pdfBytes = loadGiftCardPDF();
  const pdfBase64 = Buffer.from(pdfBytes).toString("base64");

  // --- Send email (NO HTML CARD OVERLAY, JUST INFO) ---
await sendEmail({
  to: [md.buyer_email, md.recipient_email, "loomeatery@gmail.com"],
  subject: `Chef Chris Gift Card`,
  html: `
    <h2>Your Chef Chris Gift Card</h2>

    <p><strong>To:</strong> ${md.recipient_name}</p>
    <p><strong>From:</strong> ${md.buyer_name}</p>
    <p><strong>Amount:</strong> $${(md.amount_cents/100).toFixed(2)}</p>
    <p><strong>Code:</strong> ${code}</p>

    ${md.message ? `<p><strong>Message:</strong> ${md.message}</p>` : ""}

  <h3>How to Use Your Gift Card</h3>
  <p>
    This gift card can be applied toward <strong>any private dinner, pop-up,
    cooking class, or culinary experience</strong> with Chef Chris.
  </p>
  <p>
    To redeem, simply contact us with your code:
    <br><br>
    📧 <strong>loomeatery@gmail.com</strong><br>
    📞 <strong>(631) 464-2862</strong><br>
    🌐 <a href="https://www.privatechefchristopherlamagna.com" target="_blank">
      www.privatechefchristopherlamagna.com
    </a>
  </p>

  <p>
    Your blank PDF gift card is attached — you may print it or save it digitally.  
    Keep your code safe. It is required for redemption.
  </p>
`,
    attachments: [
      {
        filename: "Chef-Chris-Gift-Card.pdf",
        content: pdfBase64,
        type: "application/pdf"
      }
    ]
  });

  return res.json({ received: true });
}
      
      const bookingId = md.booking_id ? Number(md.booking_id) : null;
      const eventDate = md.event_date; // "YYYY-MM-DD"

      // --- NEW: pull buyer/contact info from Checkout (works for pop-up flow too)
      const cd       = session.customer_details || {};
      const fullName = (cd.name || `${md.first_name || ""} ${md.last_name || ""}`).trim();
      const phone    = cd.phone || md.phone || "";
      const addr     = cd.address || {};
      const address1 = addr.line1 || md.address_line1 || "";
      const city     = addr.city  || md.city || "";
      const state    = (addr.state || md.state || "").toString();
      const zip      = (addr.postal_code || md.zip || "").toString();

      // Custom fields collected on Checkout (dietary, guest names, referral)
      const cfs = Array.isArray(session.custom_fields) ? session.custom_fields : [];
      const cf  = (key) => cfs.find(f => f.key === key)?.text?.value || "";
      const dietary  = cf("dietary");
      const guestsNm = cf("guest_names");
      const referral = cf("referral");
      const combinedNotes = [dietary, referral, guestsNm].filter(Boolean).join(" • ");

      // Try to fetch receipt URL + paid amount
      let receiptUrl = "";
      let depositText = "Deposit received";
      let paidAmountCents = Number(session.amount_total || md.amount_cents || 0);
      try {
        if (session.payment_intent) {
          const PI = await stripe.paymentIntents.retrieve(session.payment_intent);
          const ch = PI.charges?.data?.[0];
          if (ch?.receipt_url) receiptUrl = ch.receipt_url;
          if (PI.amount_received) {
            paidAmountCents = Number(PI.amount_received);
            depositText = fmtUSD(PI.amount_received);
          }
        }
      } catch (e) {
        console.warn("Could not fetch receipt URL", e.message);
      }

      if (paymentKind === "balance") {
        const balanceBookingId = md.booking_id ? Number(md.booking_id) : null;
        const balanceEmail = cd.email || md.email || "";
        const balanceName = fullName || md.client_name || "Guest";
        const balancePackage = md.package_title || "Private Event";
        const balanceAmountText = paidAmountCents > 0 ? fmtUSD(paidAmountCents) : "Payment received";

        if (balanceBookingId) {
          const updated = await pool.query(
            `UPDATE bookings
                SET balance_paid_cents = $2,
                    balance_paid_at = NOW(),
                    balance_stripe_session_id = $3
              WHERE id = $1
              RETURNING id`,
            [balanceBookingId, paidAmountCents || null, session.id]
          );
          if (updated.rowCount === 0) {
            console.warn(`Balance payment received for unknown booking #${balanceBookingId}`);
          }
        }

        if (balanceEmail) {
          await sendEmail({
            to: [balanceEmail, process.env.ADMIN_EMAIL || "loomeatery@gmail.com"],
            subject: `Final balance received — ${formatEmailDate(md.event_date)}`,
            html: buildBalancePaidEmail({
              clientName: balanceName,
              amountText: balanceAmountText,
              eventDate: md.event_date,
              packageTitle: balancePackage,
              invoiceNumber: md.invoice_number,
              receiptUrl
            })
          });
        }

        console.log(`✅ Balance payment processed [session ${session.id}]`);
        return res.json({ received: true });
      }

      if (paymentKind === "unclassified") {
        const paymentEmail = cd.email || md.email || "";
        if (paymentEmail) {
          await sendEmail({
            to: [paymentEmail, process.env.ADMIN_EMAIL || "loomeatery@gmail.com"],
            subject: "Payment received — Chef Christopher LaMagna",
            html: buildGenericPaymentEmail({
              clientName: fullName || "Guest",
              amountText: paidAmountCents > 0 ? fmtUSD(paidAmountCents) : "Payment received",
              receiptUrl
            })
          });
        }
        console.warn(`Unclassified Stripe payment received; generic email used [session ${session.id}]`);
        return res.json({ received: true });
      }

      let creditSummary;
      if (paymentKind === 'deposit' && md.gift_credit_cents) {
        creditSummary = await settleCredit(pool,session);
        if (!creditSummary) return res.json({received:true});
      } else if (bookingId) {
        // ✅ Backfill and confirm (keeps your calendar flow intact)
        await pool.query(
          `UPDATE bookings
             SET status='confirmed',
                 stripe_session_id = $2,
                 customer_name     = $3,
                 customer_email    = $4,
                 phone             = COALESCE(phone, $5),
                 address_line1     = COALESCE(address_line1, $6),
                 city              = COALESCE(city, $7),
                 state             = COALESCE(state, $8),
                 zip               = COALESCE(zip, $9),
                 diet_notes        = COALESCE(diet_notes, $10)
           WHERE id=$1`,
          [
            bookingId,
            session.id,
            fullName || "—",
            (cd.email || md.email || ""),
            phone,
            address1,
            city,
            state,
            zip,
            combinedNotes || md.diet_notes || ""
          ]
        );
        console.log(`✅ Confirmed booking #${bookingId} from Stripe session ${session.id}`);
      } else if (eventDate) {
        // Fallback: create if no pending existed (pop-up flow)
        const start = new Date(`${eventDate}T00:00:00.000Z`);
        const end   = new Date(start); end.setUTCDate(end.getUTCDate() + 1);
        await pool.query(
          `INSERT INTO bookings (start_at, end_at, status, customer_name, customer_email,
                                 phone, address_line1, city, state, zip, diet_notes, stripe_session_id)
           VALUES ($1, $2, 'confirmed', $3, $4, $5, $6, $7, $8, $9, $10, $11)
           ON CONFLICT (stripe_session_id)
           DO UPDATE SET status='confirmed'`,
          [
            start.toISOString(),
            end.toISOString(),
            fullName || "—",
            (cd.email || md.email || ""),
            phone,
            address1,
            city,
            state,
            zip,
            combinedNotes,
            session.id
          ]
        );
        console.log(`✅ Auto-booked ${eventDate} from Stripe session ${session.id}`);
      }

      // 🔥 POP-UP EVENT SEAT UPDATE (idempotent)
      try {
        if (md.event_id) {
          const events = loadEvents();
          const idx = events.findIndex(e => e.id === md.event_id);
          if (idx !== -1) {
            const qty = Math.max(1, Number(md.quantity || 1));
            const sessions = Array.isArray(events[idx].sessions) ? events[idx].sessions : [];
            if (!sessions.includes(session.id)) {
              const prev = Number(events[idx].sold || 0);
              events[idx].sold = prev + qty;
              sessions.push(session.id);
              events[idx].sessions = sessions;
              saveEvents(events);
              console.log(`🎟️ Pop-up '${events[idx].title || md.event_id}' — sold +${qty} (now ${events[idx].sold}) [session ${session.id}]`);
            } else {
              console.log(`↩️ Pop-up seat update skipped (duplicate webhook) [session ${session.id}]`);
            }
          } else {
            console.warn(`⚠️ Pop-up event not found for id='${md.event_id}'`);
          }
        }
      } catch (e) {
        console.error("❌ Pop-up seat update failed:", e);
      }

      // ------ Send confirmation email (guest + admin copy)
      const guestEmail = cd.email || md.email || "";
      const safeName   = fullName || "Guest";
      const pkgTitle   = md.package_title || md.package || (md.event_title || "Private Event");
      const guests     = md.guests || md.quantity || "";
      const startTime  = md.start_time || "18:00";
      const confCode   = shortCodeFromSessionId(session.id);
      const logoUrl    = process.env.EMAIL_LOGO_URL || "";

      const isPrivateEvent = !md.event_id;
      const guestFirstName = escapeHtml((fullName || "there").trim().split(/\s+/)[0] || "there");
      const packageLabel = escapeHtml(pkgTitle);
      const packageLabelUpper = escapeHtml(String(pkgTitle).toUpperCase());
      const guestLabel = escapeHtml(guests ? `${Number(guests) || guests} ${Number(guests) === 1 ? "GUEST" : "GUESTS"}` : "PRIVATE DINING");
      const eventDateLabel = /^\d{4}-\d{2}-\d{2}$/.test(String(md.event_date || ""))
        ? new Intl.DateTimeFormat("en-US", { weekday: "long", month: "long", day: "numeric", timeZone: "UTC" })
            .format(new Date(`${md.event_date}T12:00:00Z`)).toUpperCase()
        : "DATE TO BE CONFIRMED";
      const [hourPart = "", minutePart = ""] = String(startTime).split(":");
      const hour = Number(hourPart);
      const eventTimeLabel = Number.isFinite(hour) && minutePart
        ? `${((hour + 11) % 12) + 1}:${minutePart} ${hour >= 12 ? "PM" : "AM"}`
        : "TIME TO BE CONFIRMED";
      const logoBlock = logoUrl
        ? `<tr><td align="center" style="padding:0 0 20px"><img src="${logoUrl}" alt="Chef Christopher LaMagna" width="58" style="display:block;border:0;max-width:58px;height:auto"/></td></tr>`
        : "";
      const receiptBlock = receiptUrl
        ? `<tr><td align="center" style="padding:0 0 28px"><a href="${receiptUrl}" style="font-family:Arial,sans-serif;font-size:12px;color:#66705f;text-decoration:underline">View payment receipt</a></td></tr>`
        : "";
      const consultationAction = CONSULTATION_BOOKING_URL
        ? `<table role="presentation" cellspacing="0" cellpadding="0" border="0" align="center"><tr><td bgcolor="#687660" style="border-radius:5px"><a href="${CONSULTATION_BOOKING_URL}" target="_blank" rel="noopener" style="display:inline-block;padding:15px 28px;font-family:Georgia,'Times New Roman',serif;font-size:16px;line-height:20px;color:#ffffff;text-decoration:none;letter-spacing:.1px">Choose Your Consultation Time</a></td></tr></table>`
        : `<p style="margin:0;font-family:Georgia,'Times New Roman',serif;font-size:17px;line-height:28px;color:#222222">We’ll be in touch shortly to arrange your consultation.</p>`;

      const privateEventEmail = `
        <!doctype html>
        <html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>
          @media only screen and (max-width:620px){
            .booking-headline{font-size:34px!important;line-height:41px!important}
            .event-detail{display:block!important;width:100%!important;box-sizing:border-box!important;border-left:0!important;border-top:1px solid #b5bbb0!important;padding:11px 0!important}
            .event-detail:first-child{border-top:0!important}
          }
        </style></head>
        <body style="margin:0;padding:0;background:#fbfbf8">
          <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" bgcolor="#fbfbf8"><tr><td align="center" style="padding:38px 16px">
            <table role="presentation" width="600" cellspacing="0" cellpadding="0" border="0" style="width:100%;max-width:600px;margin:0 auto">
              ${logoBlock}
              <tr><td align="center" style="padding:0 0 20px;font-family:Arial,sans-serif;font-size:11px;line-height:16px;letter-spacing:4px;color:#68705f">CHEF CHRISTOPHER LAMAGNA</td></tr>
              <tr><td class="booking-headline" align="center" style="padding:0 0 21px;font-family:Georgia,'Times New Roman',serif;font-size:42px;line-height:49px;color:#171717">Your evening is reserved.</td></tr>
              <tr><td align="center" style="padding:0 0 34px"><span style="display:inline-block;width:76px;border-top:1px solid #7a8672"></span></td></tr>
              <tr><td style="padding:0 0 32px;font-family:Georgia,'Times New Roman',serif;font-size:18px;line-height:30px;color:#202020">
                <p style="margin:0 0 17px">Hi ${guestFirstName},</p>
                <p style="margin:0">Thank you for reserving your private dining experience. We’re looking forward to creating an evening that feels entirely your own.</p>
              </td></tr>
              <tr><td style="border-top:1px solid #9ba295;border-bottom:1px solid #9ba295;padding:20px 0 19px">
                <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0"><tr>
                  <td class="event-detail" width="34%" align="center" style="padding:0 8px;font-family:Arial,sans-serif;font-size:12px;line-height:19px;letter-spacing:1.1px;color:#202020">${eventDateLabel}</td>
                  <td class="event-detail" width="22%" align="center" style="padding:0 8px;border-left:1px solid #b5bbb0;font-family:Arial,sans-serif;font-size:12px;line-height:19px;letter-spacing:1.1px;color:#202020">${eventTimeLabel}</td>
                  <td class="event-detail" width="44%" align="center" style="padding:0 8px;border-left:1px solid #b5bbb0;font-family:Arial,sans-serif;font-size:12px;line-height:19px;letter-spacing:1.1px;color:#202020">${packageLabelUpper} · ${guestLabel}</td>
                </tr></table>
                <p style="margin:18px 0 0;text-align:center;font-family:Georgia,'Times New Roman',serif;font-size:16px;line-height:24px;font-style:italic;color:#30332e">${creditSummary || ('Deposit received · '+depositText)}</p>
              </td></tr>
              <tr><td align="center" style="padding:38px 0 10px;font-family:Arial,sans-serif;font-size:11px;line-height:16px;letter-spacing:3px;color:#68705f">THE NEXT STEP</td></tr>
              <tr><td align="center" style="padding:0 0 17px;font-family:Georgia,'Times New Roman',serif;font-size:29px;line-height:37px;color:#191919">Shape the evening with a brief consultation.</td></tr>
              <tr><td align="center" style="padding:0 22px 24px;font-family:Georgia,'Times New Roman',serif;font-size:17px;line-height:28px;color:#282828">Choose a convenient time for a short video consultation. We’ll use it to talk through the menu, timing, and your kitchen setup.</td></tr>
              <tr><td align="center" style="padding:0 0 25px">${consultationAction}</td></tr>
              <tr><td align="center" style="padding:0 0 42px;font-family:Georgia,'Times New Roman',serif;font-size:15px;line-height:24px;font-style:italic;color:#5e625c">A Google Meet link will be included.<br>Prefer a phone call? Just let us know.</td></tr>
              <tr><td align="center" style="padding:0 0 13px;font-family:'Brush Script MT','Segoe Script',cursive;font-size:30px;line-height:36px;color:#171717">Christopher LaMagna</td></tr>
              <tr><td align="center" style="padding:0 0 13px"><span style="display:inline-block;width:200px;border-top:1px solid #b1b5ad"></span></td></tr>
              <tr><td align="center" style="padding:0 0 12px;font-family:Arial,sans-serif;font-size:12px;line-height:19px;color:#4f534d">Chef Christopher LaMagna <span style="padding:0 5px;color:#9fa39c">·</span> <em>Private Dining</em></td></tr>
              <tr><td align="center" style="padding:0 0 10px;font-family:Arial,sans-serif;font-size:11px;line-height:17px;color:#8a8d87">Reservation reference: ${confCode}</td></tr>
              ${receiptBlock}
            </table>
          </td></tr></table>
        </body></html>
      `;

      const popupEmail = `
        <div style="font-family:ui-sans-serif,system-ui;line-height:1.6;max-width:600px;margin:0 auto">
          <h2 style="margin:0 0 8px">You're booked! 🎉</h2>
          <p>Hi ${escapeHtml(safeName)},</p>
          <p>Thanks for reserving <strong>${packageLabel}</strong> on <strong>${escapeHtml(md.event_date || "")}</strong>${guests ? ` for <strong>${escapeHtml(guests)}</strong> seat(s)` : ""}.</p>
          <p>We’ve received your payment: <strong>${depositText}</strong>.</p>
          ${receiptUrl ? `<p><a href="${receiptUrl}" style="display:inline-block;background:#7B8B74;color:#fff;padding:10px 16px;border-radius:999px;text-decoration:none;font-weight:600">View Stripe Receipt</a></p>` : ""}
          <p style="margin-top:12px;font-weight:600">What Happens Next</p>
          <p>We’ll email final class details and what to bring. Questions? Reply here anytime.</p>
          <hr style="border:none;border-top:1px solid #eee;margin:16px 0">
          <p style="color:#555;font-size:13px">Questions? Reply to this email anytime.</p>
        </div>
      `;

      const html = isPrivateEvent ? privateEventEmail : popupEmail;
      const emailSubject = isPrivateEvent
        ? `Your evening is reserved — ${md.event_date || "Private Dining"} • ${pkgTitle}`
        : `Booking confirmed — ${md.event_date || ""} • ${pkgTitle}`;

      if (guestEmail) {
        await sendEmail({
          to: [guestEmail, process.env.ADMIN_EMAIL || "loomeatery@gmail.com"],
          subject: emailSubject,
          html
        });
      }
    }

    res.json({ received: true });
  } catch (err) {
    console.error("Webhook error:", err);
    res.status(500).send("Server error");
  }
});
// ----------------- Normal middleware (after webhook) -----------------

const allowedOrigins = new Set([
  "https://privatechefchristopherlamagna.com",
  "https://www.privatechefchristopherlamagna.com",
  ...(process.env.ALLOWED_ORIGINS || "").split(",").map(value => value.trim()).filter(Boolean)
]);

app.use(cors({
  origin(origin, callback) {
    callback(null, !origin || allowedOrigins.has(origin));
  },
  methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
  allowedHeaders: ["Content-Type", "x-admin-key", "stripe-signature"]
}));
app.use(express.json());

function createRateLimiter({ windowMs, max, message }) {
  const buckets = new Map();
  const cleanup = setInterval(() => {
    const now = Date.now();
    for (const [key, value] of buckets.entries()) {
      if (value.resetAt <= now) buckets.delete(key);
    }
  }, windowMs);
  cleanup.unref();

  return (req, res, next) => {
    const now = Date.now();
    const key = req.ip || req.socket.remoteAddress || "unknown";
    const current = buckets.get(key);
    const bucket = !current || current.resetAt <= now
      ? { count: 0, resetAt: now + windowMs }
      : current;

    bucket.count += 1;
    buckets.set(key, bucket);
    res.setHeader("RateLimit-Limit", String(max));
    res.setHeader("RateLimit-Remaining", String(Math.max(0, max - bucket.count)));
    res.setHeader("RateLimit-Reset", String(Math.ceil(bucket.resetAt / 1000)));

    if (bucket.count > max) {
      res.setHeader("Retry-After", String(Math.ceil((bucket.resetAt - now) / 1000)));
      return res.status(429).json({ error: message });
    }
    next();
  };
}

const validateCodeLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 30,
  message: "Too many access-code attempts. Please try again later."
});
const quoteLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 60,
  message: "Too many quote requests. Please try again later."
});
const checkoutLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 12,
  message: "Too many checkout attempts. Please try again later."
});

installCreditRoutes(app,pool,stripe,validateCodeLimiter);

// ----------------- Health -----------------
app.get("/healthz", (_req, res) => res.status(200).send("ok"));
app.get("/api/healthz", (_req, res) => res.json({ ok: true }));

// ----------------- Access code validation (for frontend badge) -----------------
app.get("/api/validate-code", validateCodeLimiter, (req, res) => {
  try {
    const code = (req.query.code || "").toString();
    return res.json({ ok: codeOK(code) });
  } catch {
    return res.json({ ok: false });
  }
});

// ----------------- Availability (reads DB) -----------------
app.get("/api/availability", async (req, res) => {
  try {
    const year  = Number(req.query.year);
    const month = Number(req.query.month); // 1–12
    if (!year || !month) return res.status(400).json({ error: "Missing year or month" });

    const monthStart = new Date(Date.UTC(year, month - 1, 1, 0, 0, 0));
    const monthEnd   = new Date(Date.UTC(year, month, 1, 0, 0, 0)); // first of next month

    const qBookings = await pool.query(
      `SELECT start_at, end_at
         FROM bookings
        WHERE status='confirmed'
          AND tstzrange(start_at, end_at, '[)') && tstzrange($1, $2, '[)')`,
      [monthStart.toISOString(), monthEnd.toISOString()]
    );

    const qBlackouts = await pool.query(
      `SELECT start_at, end_at
         FROM blackout_dates
        WHERE tstzrange(start_at, end_at, '[)') && tstzrange($1, $2, '[)')`,
      [monthStart.toISOString(), monthEnd.toISOString()]
    );

    const expandDates = (rows) => {
      const set = new Set();
      rows.forEach(r => {
        const s = new Date(r.start_at);
        const e = new Date(r.end_at);
        for (let d = new Date(s); d < e; d.setUTCDate(d.getUTCDate() + 1)) {
          const y = d.getUTCFullYear();
          const m = String(d.getUTCMonth() + 1).padStart(2, "0");
          const day = String(d.getUTCDate()).padStart(2, "0");
          set.add(`${y}-${m}-${day}`);
        }
      });
      return Array.from(set);
    };

    const booked = Array.from(new Set([
      ...expandDates(qBookings.rows),
      ...expandDates(qBlackouts.rows)
    ])).sort();

    res.json({ booked });
  } catch (err) {
    console.error("Availability error:", err);
    res.status(500).json({ error: "Unable to load availability." });
  }
});

// ----------------- reCAPTCHA verify -----------------
async function verifyRecaptcha(token, ip) {
  try {
    const secret = process.env.RECAPTCHA_SECRET;
    if (!secret) {
      console.error("RECAPTCHA_SECRET is not configured; refusing unverified booking request.");
      return false;
    }
    if (!token) return false;

    const resp = await fetch("https://www.google.com/recaptcha/api/siteverify", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ secret, response: token, remoteip: ip || "" })
    });
    const data = await resp.json();
    console.log("reCAPTCHA verify -> {",
      "\n  success:", !!data.success + ",",
      "\n  hostname:", data.hostname ? `'${data.hostname}'` : "undefined,",
      "\n  errors:", Array.isArray(data["error-codes"]) ? JSON.stringify(data["error-codes"]) : "[]",
      "\n}");
    return data.success === true;
  } catch (e) {
    console.error("reCAPTCHA verify error:", e);
    return false;
  }
}

// ----------------- Quote -----------------
// Holiday pricing override
export function getHolidayPerPerson(date, packageId, normalPerPerson) {
  const majorHolidayRates = {
    "2026-01-01": 250,
    "2026-02-14": 250,
    "2026-05-25": 250,
    "2026-07-04": 250,
    "2026-09-07": 250,
    "2026-11-26": 250,
    "2026-12-31": 250
  };

  const christmasRates = {
    "2026-12-24": 300,
    "2026-12-25": 300
  };

  if ((packageId === "tasting" || packageId === "family") && christmasRates[date]) {
    return christmasRates[date];
  }

  if (majorHolidayRates[date]) {
    return majorHolidayRates[date];
  }

  return normalPerPerson;
}

export function calculateBookingSubtotal(packageId, guests, date) {
  const bookingPackage = BOOKING_PACKAGES[packageId];
  if (!bookingPackage) return null;

  if (Number.isFinite(bookingPackage.flatPrice)) {
    return bookingPackage.flatPrice;
  }

  const perPerson = getHolidayPerPerson(date, packageId, bookingPackage.perPerson);
  return perPerson * guests;
}

app.post("/api/quote", quoteLimiter, (req, res) => {
  try {
    const guests = Number(req.body?.guests || 0);
    const packageId = String(req.body?.pkg || req.body?.packageId || "tasting");
    const sel = BOOKING_PACKAGES[packageId];
    if (!sel) return res.status(400).json({ error: "Unknown booking package." });
    if (!Number.isInteger(guests) || guests < 1 || guests > 500) {
      return res.status(400).json({ error: "Guest count is invalid." });
    }

    const subtotal = calculateBookingSubtotal(packageId, guests, req.body?.date);
    const deposit  = Math.round(subtotal * sel.depositPct);
    res.json({ subtotal, tax: 0, total: subtotal, deposit });
  } catch (err) {
    console.error("Quote error:", err);
    res.status(400).json({ error: "Unable to create quote." });
  }
});

// ----------------- Book (Stripe Checkout, saves PENDING) -----------------
app.post(["/api/book", "/api/book-with-credit"], checkoutLimiter, async (req, res) => {
  if (req.path.startsWith("/api/book-with-credit") && !req.body?.giftCode) return res.status(400).json({error:"Please apply a gift card."});
  try {
    if (!STRIPE_SECRET) return res.status(400).json({ error: "Server misconfigured: STRIPE_SECRET is missing." });
    if (!process.env.SITE_URL) return res.status(400).json({ error: "Server misconfigured: SITE_URL is missing." });

    // 1) reCAPTCHA
    const token = req.body?.recaptchaToken || req.body?.recaptcha;
    const captchaOK = await verifyRecaptcha(token, req.ip);
    if (!captchaOK) return res.status(400).json({ error: "reCAPTCHA failed. Please retry." });

    // 2) Normalize incoming fields
    const b = req.body || {};
    const date  = String(b.date || "").trim();
    const time  = String(b.time || "18:00").trim();
    const email = String(b.email || "").trim().toLowerCase();
    const firstName = String(b.firstName || "").trim();
    const lastName = String(b.lastName || "").trim();
    const phone = String(b.phone || "").trim();
    const address1 = String(b.address1 || b.address_line1 || b.address || "").trim();
    const city = String(b.city || "").trim();
    const accessCode = (b.accessCode || "").toString().trim();

    const packageId   = String(b.packageId || b.pkg || "tasting");
    if (!Object.prototype.hasOwnProperty.call(PACKAGE_TITLES, packageId)) {
      return res.status(400).json({ error: "Unknown booking package." });
    }
    const packageName = PACKAGE_TITLES[packageId];

    const guests = Number(b.guests || 0);
    const parsedDate = new Date(`${date}T00:00:00.000Z`);
    const today = new Date();
    today.setUTCHours(0, 0, 0, 0);

    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(parsedDate.getTime()) || parsedDate.toISOString().slice(0, 10) !== date) {
      return res.status(400).json({ error: "Choose a valid event date." });
    }
    if (parsedDate < today) return res.status(400).json({ error: "Event date cannot be in the past." });
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) return res.status(400).json({ error: "Choose a valid start time." });
    if (!/^\S+@\S+\.\S+$/.test(email) || email.length > 254) return res.status(400).json({ error: "Enter a valid email address." });
    if (!firstName || !lastName || !phone || !address1 || !city) {
      return res.status(400).json({ error: "Name, phone, and complete event address are required." });
    }
    if ([firstName, lastName, phone, address1, city].some(value => value.length > 200) || String(b.diet || "").length > 450) {
      return res.status(400).json({ error: "One or more booking details are too long." });
    }
    if (!Number.isInteger(guests) || guests < 1 || guests > 500) return res.status(400).json({ error: "Guest count is invalid." });
    if (!bookingAcknowledgementsValid(b)) {
      return res.status(400).json({ error: "Kitchen-access and terms acknowledgements are required." });
    }

    // 2.5) Service area enforcement (NY only, allowed zips)
    const st = (b.state || '').toUpperCase();
    const postal = String(b.zip || b.postal || '').trim();
    if (st !== 'NY' || !inAllowedZip(postal)) {
      return res.status(400).json({
        error: "We currently serve Manhattan, Brooklyn, Queens, Nassau & Suffolk (NY zips 100–102, 111, 112–114, 116, 110–115, 117–119). For other locations, please email loomeatery@gmail.com."
      });
    }

    // 2.6) Package rules
    // Tasting menu min: 6 normally, 4 if access code valid
    if (packageId === "tasting") {
      const min = codeOK(accessCode) ? 4 : 6;
      if (guests < min) {
        return res.status(400).json({
          error: `Tasting Menu requires a minimum of ${min} guests${codeOK(accessCode) ? " with your access code" : ""}.`
        });
      }
    }

    // Group Pasta Class (keeps packageId = "dinner2" for live form wiring)
    // Rules: minimum 8 guests, any day
    if (packageId === "dinner2") {
      if (guests < 8) {
        return res.status(400).json({ error: "Group Pasta Class requires a minimum of 8 guests." });
      }
    }

    // 3) Pricing (server-side source of truth)
    const serverPkg = BOOKING_PACKAGES[packageId];
    const depositPct = serverPkg.depositPct;

    // Upsells from form (keep yes/no for later invoicing; do NOT price them in Stripe deposit)
    const bartender  = String(b.bartender || "").toLowerCase() === "yes" || b.bartender === true;
    const tablescape = String(b.tablescape || "").toLowerCase() === "yes" || b.tablescape === true;

    const bartenderFeeCents  = 0;
    const tablescapeFeeCents = 0;

    const baseSubtotalCents  = Math.round(calculateBookingSubtotal(packageId, guests, date) * 100);
    const subtotalCents      = baseSubtotalCents + bartenderFeeCents + tablescapeFeeCents;
    const depositCents       = Math.round(subtotalCents * depositPct);
    const balanceCents       = subtotalCents - depositCents;

    if (!Number.isFinite(depositCents) || depositCents < 50) {
      return res.status(400).json({ error: "Calculated deposit is too small or invalid." });
    }

    // ... keep the rest of your existing /api/book logic below this point unchanged ...


    // 3.5) Create PENDING booking row (so we own the ID)
    const start = parsedDate;
    const end   = new Date(start); end.setUTCDate(end.getUTCDate() + 1);

    const conflict = await pool.query(
      `SELECT 1
         FROM bookings
        WHERE status='confirmed'
          AND tstzrange(start_at,end_at,'[)') && tstzrange($1,$2,'[)')
        UNION ALL
       SELECT 1
         FROM blackout_dates
        WHERE tstzrange(start_at,end_at,'[)') && tstzrange($1,$2,'[)')
        LIMIT 1`,
      [start.toISOString(), end.toISOString()]
    );
    if (conflict.rowCount > 0) {
      return res.status(409).json({ error: "That date is no longer available. Please choose another date." });
    }

    const pending = await pool.query(
      `INSERT INTO bookings
         (start_at, end_at, status, customer_name, customer_email,
          package_id, package_title, guests, phone,
          address_line1, city, state, zip, diet_notes,
          subtotal_cents, deposit_cents, balance_cents,
          bartender, tablescape, bartender_fee_cents, tablescape_fee_cents,
          created_via)
       VALUES
         ($1,$2,'pending',$3,$4,
          $5,$6,$7,$8,
          $9,$10,$11,$12,$13,
          $14,$15,$16,
          $17,$18,$19,$20,
          'online')
       RETURNING id`,
      [
        start.toISOString(), end.toISOString(),
        `${firstName} ${lastName}`, email,
        packageId, packageName, guests, phone,
        address1, city, b.state || '', b.zip || '',
        b.diet || '',
        subtotalCents, depositCents, balanceCents,
        bartender, tablescape, bartenderFeeCents || null, tablescapeFeeCents || null
      ]
    );
    const bookingId = pending.rows[0].id;

    // Ordinary bookings retain the original Checkout parameters.
    const options = {
      mode: "payment",
      customer_email: email,
      billing_address_collection: "required",
      phone_number_collection: { enabled: true },
      automatic_tax: { enabled: false },
      allow_promotion_codes: true,

      line_items: [{
        quantity: 1,
        price_data: {
          currency: "usd",
          unit_amount: depositCents,
          product_data: {
            name: `Deposit — ${packageName} (${guests} guests, ${date} ${time})`,
            description: `${date} ${time} • ${packageName} • ${guests} guests` +
              (bartender ? " • Bartender" : "") +
              (tablescape ? " • Tablescape & Styling" : "")
          }
        }
      }],

      success_url: `${process.env.SITE_URL}/booking-success?booking_id=${bookingId}&session_id={CHECKOUT_SESSION_ID}&consultation=1`,
      cancel_url:  `${process.env.SITE_URL}/booking-calendar#cancel`,

      client_reference_id: String(bookingId),
      metadata: {
        booking_id: String(bookingId),
        event_date: date,
        start_time: time,
        package: packageId,
        package_title: packageName,
        guests: String(guests),
        first_name: firstName,
        last_name:  lastName,
        email:      email,
        phone,
        address_line1: address1,
        city,
        state:         b.state || "",
        zip:           b.zip || "",
        country:       "US",
        diet_notes:            b.diet || "",
        bartender:             bartender ? "yes" : "no",
        tablescape:            tablescape ? "yes" : "no",
        bartender_fee_cents:   String(bartenderFeeCents || 0),
        tablescape_fee_cents:  String(tablescapeFeeCents || 0),
        base_subtotal_cents:   String(baseSubtotalCents),
        subtotal_cents:        String(subtotalCents),
        deposit_cents:         String(depositCents),
        balance_cents:         String(balanceCents),
        ack_kitchen_lead_time: b.ackKitchenLeadTime ? "yes" : "no",
        agreed_to_terms:       b.agreedToTerms ? "yes" : "no",
        access_code:           accessCode || ""   // ✅ keep for audit
      },

      payment_intent_data: {
        description: `${date} ${time} — ${packageName} — ${guests} guests — ${email}`
      },

      custom_text: {
        submit: { message: "Remaining balance (pre-tax) is due after today's deposit." }
      }
    };
    let session;
    if (b.giftCode) {
      try {
        session = await startCredit(pool,stripe,options,b,bookingId,subtotalCents,depositCents);
      } catch (err) {
        await pool.query("UPDATE bookings SET status='canceled' WHERE id=$1 AND status='pending' AND NOT EXISTS (SELECT 1 FROM booking_gift_credit WHERE booking_id=$1)",[bookingId]);
        if (!(err instanceof CreditError)) console.error('Unable to reserve gift credit',err.type || err.name);
        return res.status(409).json({error:err instanceof CreditError ? err.message : 'Gift card checkout unavailable. Please try again or contact us.'});
      }
    } else {
      session = await stripe.checkout.sessions.create(options);
    }

    return res.json({ url: session.url, checkoutUrl: session.url });
  } catch (err) {
    const msg = err?.raw?.message || err?.message || "Unable to create booking.";
    console.error("Book error:", msg);
    return res.status(400).json({ error: msg });
  }
});

// ----------------- Admin protection -----------------
function requireAdmin(req, res, next) {
  const expected = (process.env.ADMIN_KEY || "").trim();
  const key = (req.headers["x-admin-key"] || "").toString().trim();
  if (!expected) {
    console.error("ADMIN_KEY is not configured; refusing admin request.");
    return res.status(503).json({ error: "Admin access is not configured." });
  }
  if (safeTokenEqual(key, expected)) return next();
  return res.status(401).json({ error: "Unauthorized" });
}

// ----------------- Admin APIs -----------------
app.post("/api/admin/balance-links", requireAdmin, checkoutLimiter, async (req, res) => {
  try {
    if (!STRIPE_SECRET) return res.status(503).json({ error: "Stripe is not configured." });
    if (!process.env.SITE_URL) return res.status(503).json({ error: "SITE_URL is not configured." });

    const body = req.body || {};
    const rawBookingId = String(body.bookingId || "").trim();
    const bookingId = rawBookingId ? Number(rawBookingId) : null;
    if (rawBookingId && (!Number.isInteger(bookingId) || bookingId < 1)) {
      return res.status(400).json({ error: "Booking ID must be a positive number." });
    }

    let booking = null;
    if (bookingId) {
      const result = await pool.query(
        `SELECT id,start_at,customer_name,customer_email,package_title
           FROM bookings
          WHERE id=$1`,
        [bookingId]
      );
      if (result.rowCount === 0) return res.status(404).json({ error: "Booking not found." });
      booking = result.rows[0];
    }

    // The Google invoice is the source of truth because its TOTAL DUE can
    // include sales tax, add-ons, travel, and other adjustments that are not
    // represented by the booking's original pre-tax package balance.
    const amountCents = parseDollarAmount(body.amount);
    const clientName = String(body.clientName || booking?.customer_name || "").trim();
    const clientEmail = String(body.clientEmail || booking?.customer_email || "").trim().toLowerCase();
    const eventDate = String(body.eventDate || booking?.start_at?.toISOString?.().slice(0, 10) || "").trim();
    const packageTitle = String(body.packageTitle || booking?.package_title || "Private Event").trim();
    const invoiceNumber = String(body.invoiceNumber || "").trim();

    if (!amountCents) return res.status(400).json({ error: "Enter a balance between $0.50 and $100,000.00." });
    if (!clientName || clientName.length > 120) return res.status(400).json({ error: "Enter the client's name." });
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clientEmail) || clientEmail.length > 200) {
      return res.status(400).json({ error: "Enter a valid client email." });
    }
    if (!isValidISODate(eventDate)) {
      return res.status(400).json({ error: "Enter a valid event date." });
    }
    if (!packageTitle || packageTitle.length > 120) return res.status(400).json({ error: "Enter the event or package name." });
    if (invoiceNumber.length > 80) return res.status(400).json({ error: "Invoice number is too long." });

    const balanceProductId = await ensureBalanceProduct();
    const price = await stripe.prices.create(buildBalancePrice({
      productId: balanceProductId,
      amountCents,
      packageTitle,
      invoiceNumber,
      clientName,
      eventDate
    }));
    const siteUrl = process.env.SITE_URL.replace(/\/$/, "");
    const link = await stripe.paymentLinks.create(buildBalancePaymentLink({
      priceId: price.id,
      amountCents,
      bookingId,
      clientName,
      clientEmail,
      eventDate,
      packageTitle,
      invoiceNumber,
      successBaseUrl: siteUrl
    }));
    res.json({
      ok: true,
      url: link.url,
      paymentLinkId: link.id,
      amountCents,
      bookingId
    });
  } catch (error) {
    const message = error?.raw?.message || error?.message || "Unable to create balance link.";
    console.error("Balance link error:", message);
    res.status(400).json({ error: message });
  }
});

app.post("/api/admin/blackouts/bulk", requireAdmin, async (req, res) => {
  try {
    const dates = Array.isArray(req.body?.dates) ? req.body.dates : [];
    const reason = (req.body?.reason || "").trim();
    if (dates.length === 0) return res.status(400).json({ error: "Provide dates: string[] YYYY-MM-DD" });
    if (dates.length > 365)  return res.status(400).json({ error: "Too many dates (limit 365 per request)." });

    const starts = [], ends = [];
    for (const d of dates) {
      const start = new Date(`${d}T00:00:00.000Z`);
      if (isNaN(start)) return res.status(400).json({ error: `Invalid date: ${d}` });
      const end = new Date(start); end.setUTCDate(end.getUTCDate() + 1);
      starts.push(start.toISOString());
      ends.push(end.toISOString());
    }

    const vals = [];
    const params = [];
    for (let i = 0; i < dates.length; i++) {
      const a = params.length + 1;
      const b = params.length + 2;
      const c = params.length + 3;
      vals.push(`($${a}, $${b}, $${c})`);
      params.push(starts[i], ends[i], reason || null);
    }

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const sql = `
        INSERT INTO blackout_dates (start_at, end_at, reason)
        VALUES ${vals.join(",")}
        ON CONFLICT (start_at)
        DO UPDATE SET
          end_at = EXCLUDED.end_at,
          reason = COALESCE(EXCLUDED.reason, blackout_dates.reason)
        RETURNING (xmax = 0) AS inserted;
      `;
      const r = await client.query(sql, params);
      await client.query("COMMIT");

      const inserted = r.rows.filter(row => row.inserted === true).length;
      const updated  = r.rows.length - inserted;
      return res.json({ ok: true, inserted, updated });
    } catch (e) {
      await client.query("ROLLBACK");
      console.error(e);
      return res.status(500).json({ error: "Bulk insert failed" });
    } finally {
      client.release();
    }
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Failed to create bulk blackouts" });
  }
});

app.post("/api/admin/blackouts", requireAdmin, async (req, res) => {
  try {
    const { date, reason } = req.body || {};
    if (!date) return res.status(400).json({ error: "date (YYYY-MM-DD) required" });
    const start = new Date(`${date}T00:00:00.000Z`);
    const end = new Date(start); end.setUTCDate(end.getUTCDate() + 1);

    const r = await pool.query(
      `INSERT INTO blackout_dates (start_at, end_at, reason)
       VALUES ($1,$2,$3)
       ON CONFLICT (start_at) DO UPDATE
         SET end_at = EXCLUDED.end_at,
             reason = COALESCE(EXCLUDED.reason, blackout_dates.reason)
       RETURNING id,start_at,end_at,reason`,
      [start.toISOString(), end.toISOString(), (reason || "").trim() || null]
    );
    res.json(r.rows[0]);
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Failed to create blackout" });
  }
});

app.delete("/api/admin/blackouts/:id", requireAdmin, async (req, res) => {
  try {
    await pool.query(`DELETE FROM blackout_dates WHERE id=$1`, [req.params.id]);
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Failed to delete blackout" });
  }
});

app.post("/api/admin/bookings", requireAdmin, async (req, res) => {
  try {
    const {
      date,
      name,
      email,
      packageTitle,
      guests,
      address1,
      city,
      state,
      zip,
      phone,
      dietNotes
    } = req.body || {};

    if (!date) return res.status(400).json({ error: "date (YYYY-MM-DD) required" });

    const start = new Date(`${date}T00:00:00.000Z`);
    const end = new Date(start);
    end.setUTCDate(end.getUTCDate() + 1);

    const r = await pool.query(
      `INSERT INTO bookings (
        start_at,
        end_at,
        status,
        customer_name,
        customer_email,
        package_title,
        guests,
        address_line1,
        city,
        state,
        zip,
        phone,
        diet_notes
      )
       VALUES ($1,$2,'confirmed',$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
       RETURNING
         id,start_at,end_at,status,customer_name,customer_email,
         package_title,guests,address_line1,city,state,zip,phone,diet_notes`,
      [
        start.toISOString(),
        end.toISOString(),
        name || "",
        email || "",
        packageTitle || "Private Event",
        guests ? Number(guests) : null,
        address1 || "",
        city || "",
        state || "",
        zip || "",
        phone || "",
        dietNotes || ""
      ]
    );

    res.json(r.rows[0]);
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Failed to create booking" });
  }
});

app.put("/api/admin/bookings/:id/details", requireAdmin, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ error: "Invalid booking ID." });

  const body = req.body || {};
  const fields = ["customerName", "customerEmail", "packageTitle", "guests", "phone", "address1", "city", "state", "zip", "dietNotes"];
  if (fields.some(field => !Object.hasOwn(body, field))) {
    return res.status(400).json({ error: "All booking detail fields are required." });
  }
  const value = (field, max) => typeof body[field] === "string" ? body[field].trim().slice(0, max + 1) : "";
  const name = value("customerName", 120);
  const email = value("customerEmail", 200).toLowerCase();
  const packageTitle = value("packageTitle", 120);
  const guests = Number(body.guests);
  const phone = value("phone", 60);
  const address = value("address1", 240);
  const city = value("city", 120);
  const state = value("state", 60);
  const zip = value("zip", 20);
  const notes = value("dietNotes", 4000);
  if (!name || name.length > 120 || !packageTitle || packageTitle.length > 120 ||
      !Number.isInteger(guests) || guests < 1 || guests > 500 ||
      (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) || email.length > 200 ||
      phone.length > 60 || address.length > 240 || city.length > 120 ||
      state.length > 60 || zip.length > 20 || notes.length > 4000) {
    return res.status(400).json({ error: "Check the name, package, guest count (1–500), email, and field lengths." });
  }

  try {
    const result = await pool.query(
      `UPDATE bookings SET customer_name=$2, customer_email=$3, package_title=$4,
          guests=$5, phone=$6, address_line1=$7, city=$8, state=$9, zip=$10, diet_notes=$11
        WHERE id=$1
        RETURNING id,customer_name,customer_email,package_title,guests,phone,
                  address_line1,city,state,zip,diet_notes`,
      [id, name, email, packageTitle, guests, phone, address, city, state, zip, notes]
    );
    if (!result.rowCount) return res.status(404).json({ error: "Booking not found." });
    res.json({ ok: true, booking: result.rows[0] });
  } catch (error) {
    console.error("Failed to update booking details:", error);
    res.status(500).json({ error: "Booking details could not be saved." });
  }
});

// Interpret admin wall-clock times in New York, independently of the server TZ.
export function bookingTimeRange(date, startTime, endTime) {
  if (!isValidISODate(date)) throw new Error("Choose a valid event date.");
  const normalize = value => {
    const match = /^(\d{2}):(\d{2})(?::\d{2}(?:\.\d+)?)?$/.exec(String(value || ""));
    if (!match || +match[1] > 23 || +match[2] > 59) throw new Error("Choose a valid start and end time.");
    return match[1] + ":" + match[2];
  };
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23"
  });
  const instant = (day, time) => {
    const wall = Date.parse(day + "T" + time + ":00Z");
    // NY is UTC-4 in daylight time and UTC-5 in standard time.
    for (const hours of [4, 5]) {
      const candidate = new Date(wall + hours * 3600000);
      const p = Object.fromEntries(formatter.formatToParts(candidate).map(p => [p.type, p.value]));
      if (p.year + "-" + p.month + "-" + p.day === day && p.hour + ":" + p.minute === time) return candidate;
    }
    throw new Error("That time does not exist due to daylight saving. Choose another time.");
  };
  const startClock = normalize(startTime);
  const start = instant(date, startClock);
  if (!endTime) return { start, end: new Date(start.getTime() + 4 * 3600000) };
  const endClock = normalize(endTime);
  let endDate = date;
  if (endClock <= startClock) {
    const next = new Date(date + "T12:00:00Z");
    next.setUTCDate(next.getUTCDate() + 1);
    endDate = next.toISOString().slice(0, 10);
  }
  return { start, end: instant(endDate, endClock) };
}

app.put("/api/admin/bookings/:id/time", requireAdmin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const { date, startTime, endTime } = req.body || {};

    if (!id) return res.status(400).json({ error: "Invalid booking id" });
    if (!date) return res.status(400).json({ error: "date required" });
    if (!startTime) return res.status(400).json({ error: "startTime required" });

    let times;
    try { times = bookingTimeRange(date, startTime, endTime); }
    catch (error) { return res.status(400).json({ error: error.message }); }
    const { start, end } = times;

    const r = await pool.query(
      `UPDATE bookings
          SET start_at = $2,
              end_at = $3
        WHERE id = $1
        RETURNING id, start_at, end_at`,
      [id, start.toISOString(), end.toISOString()]
    );

    if (r.rowCount === 0) {
      return res.status(404).json({ error: "Booking not found" });
    }

    res.json({ ok: true, booking: r.rows[0] });

  } catch (e) {
    console.error("Failed to update booking time:", e);
    res.status(500).json({ error: "Failed to update booking time" });
  }
});

app.put("/api/admin/bookings/:id/staff", requireAdmin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const { staff } = req.body || {};

    if (!id) return res.status(400).json({ error: "Invalid booking id" });

    const r = await pool.query(
      `UPDATE bookings
          SET staff = $2
        WHERE id = $1
        RETURNING id, staff`,
      [id, staff || ""]
    );

    if (r.rowCount === 0) {
      return res.status(404).json({ error: "Booking not found" });
    }

    res.json({ ok: true, booking: r.rows[0] });

  } catch (e) {
    console.error("Failed to update booking staff:", e);
    res.status(500).json({ error: "Failed to update staff" });
  }
});

app.delete("/api/admin/bookings/:id", requireAdmin, async (req, res) => {
  try {
    const removed = await pool.query(`DELETE FROM bookings WHERE id=$1 AND NOT EXISTS
      (SELECT 1 FROM booking_gift_credit WHERE booking_id=$1 AND state='held')`, [req.params.id]);
    if (!removed.rowCount) return res.status(409).json({error:'Booking missing or checkout still active.'});
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Failed to delete booking" });
  }
});

// ----------------- Admin list pages (JSON for admin UI) -----------------
app.get("/__admin/list-blackouts", requireAdmin, async (req, res) => {
  try {
    const year = Number(req.query.year), month = Number(req.query.month);
    if (!year || !month) return res.status(200).json([]);
    const start = new Date(Date.UTC(year, month-1, 1, 0,0,0));
    const end   = new Date(Date.UTC(year, month,   1, 0,0,0));
    const r = await pool.query(
      `SELECT id,start_at,end_at,reason,created_at
         FROM blackout_dates
        WHERE tstzrange(start_at,end_at,'[)') && tstzrange($1,$2,'[)')
        ORDER BY start_at ASC`,
      [start.toISOString(), end.toISOString()]
    );
    res.status(200).json(r.rows);
  } catch (e) {
    console.error("list-blackouts error:", e);
    res.status(200).json([]); // stay green
  }
});

app.get("/__admin/list-bookings", requireAdmin, async (req, res) => {
  try {
    const year = Number(req.query.year), month = Number(req.query.month);
    if (!year || !month) return res.status(200).json([]);
    const start = new Date(Date.UTC(year, month-1, 1, 0,0,0));
    const end   = new Date(Date.UTC(year, month,   1, 0,0,0));
    const r = await pool.query(
      `SELECT id,start_at,end_at,status,customer_name,customer_email,
              package_title, guests,
              phone, address_line1, city, state, zip, diet_notes,
              staff, bartender, tablescape,
              subtotal_cents, deposit_cents, balance_cents,
              (SELECT credit FROM booking_gift_credit WHERE booking_id=bookings.id AND state='spent') AS gift_credit_cents,
              balance_paid_cents, balance_paid_at, balance_stripe_session_id
         FROM bookings
        WHERE tstzrange(start_at,end_at,'[)') && tstzrange($1,$2,'[)')
        ORDER BY start_at ASC`,
      [start.toISOString(), end.toISOString()]
    );
    res.status(200).json(r.rows);
  } catch (e) {
    console.error("list-bookings error:", e);
    res.status(200).json([]); // stay green
  }
});

// -------- Gift Cards list + status (JSON for admin) --------
app.get("/__admin/list-giftcards", requireAdmin, async (req, res) => {
  try {
    const limit = Math.min(200, Number(req.query.limit) || 100);
    const r = await pool.query(
      `SELECT id, code,
              amount_cents,
              original_amount_cents,
              buyer_name, buyer_email,
              recipient_name, recipient_email,
              message, deliver_on,
              status, created_at
         FROM gift_cards
        ORDER BY created_at DESC
        LIMIT $1`,
      [limit]
    );
    res.json(r.rows);
  } catch (e) {
    console.error("list-giftcards error:", e);
    res.status(500).json({ error: "Unable to load gift cards." });
  }
});

// Mark a gift card as redeemed
app.post("/api/admin/giftcards/:id/redeem", requireAdmin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!id) return res.status(400).json({ error: "Invalid id" });

    const r = await pool.query(
      `UPDATE gift_cards
          SET status = 'redeemed'
        WHERE id = $1 AND status='active'
        RETURNING id, code, status`,
      [id]
    );
    if (r.rowCount === 0) return res.status(404).json({ error: "Not found" });

    res.json({ ok: true, card: r.rows[0] });
  } catch (e) {
    console.error("redeem-giftcard error:", e);
    res.status(500).json({ error: "Unable to update gift card." });
  }
});

// ----------------- Apple Calendar Feed -----------------
app.get("/calendar.ics", async (req, res) => {
  try {
    const includeDetails = calendarFeedHasDetails(req);

    const result = await pool.query(`
      SELECT
        id,
        start_at,
        end_at,
        customer_name,
        package_title,
        guests,
        address_line1,
        city,
        state,
        zip,
        staff
      FROM bookings
      WHERE status='confirmed'
      ORDER BY start_at ASC
    `);

    // Emit UTC instants with Z; calendar clients display them in local time.
    const cal = ical({ name: "Chef Chris Bookings" });

    for (const b of result.rows) {

      const location =
        [b.address_line1, b.city, b.state, b.zip]
          .filter(Boolean)
          .join(", ");

      // Untimed bookings are stored as midnight UTC to midnight UTC on the
      // following day. Publish them as date-only events so a calendar's local
      // timezone cannot move the booking onto the previous evening.
      const starts = new Date(b.start_at);
      const ends = new Date(b.end_at);
      const allDay = starts.getUTCHours() === 0 && starts.getUTCMinutes() === 0
        && starts.getUTCSeconds() === 0 && ends - starts === 86400000;

      const title = includeDetails
        ? `${b.package_title || "Private Event"} — ${b.customer_name || "Guest"} (${b.guests || "?"} guests)`
        : "BUSY — Private Event";

      cal.createEvent({
        id: String(b.id),
        start: starts,
        end: ends,
        allDay,
        summary: title,
        location: includeDetails && location ? location : undefined,
        description: includeDetails
          ? `Client: ${b.customer_name || ""}\n` +
            `Guests: ${b.guests || ""}\n` +
            `Event: ${b.package_title || ""}\n` +
            `Staff: ${b.staff || "Not Assigned"}`
          : "Reserved"
      });
    }

    protectCalendarResponse(res);
    res.send(cal.toString());

  } catch (err) {
    console.error("Calendar feed error:", err);
    res.status(500).send("Unable to generate calendar.");
  }
});

// ----------------- Private Blackout Calendar -----------------
app.get("/blackouts.ics", async (req, res) => {
  try {
    const includeDetails = calendarFeedHasDetails(req);

    const result = await pool.query(`
      SELECT
        id,
        start_at,
        end_at,
        reason
      FROM blackout_dates
      ORDER BY start_at ASC
    `);

    const cal = ical({
      name: "Chef Chris – Blackouts",
      timezone: "America/New_York"
    });

    for (const b of result.rows) {

      cal.createEvent({
        id: "blackout-" + b.id,
        start: new Date(b.start_at),
        end: new Date(b.end_at),
        summary: includeDetails ? "BLOCKED — " + (b.reason || "Unavailable") : "BLOCKED — Unavailable",
        description: includeDetails ? (b.reason || "Unavailable") : "Unavailable"
      });

    }

    protectCalendarResponse(res);
    res.send(cal.toString());

  } catch (err) {
    console.error("Blackout calendar error:", err);
    res.status(500).send("Unable to generate blackout calendar.");
  }
});

// ----------------- Admin UI (robust UI with Delete booking + Pop-Up Events seats) -----------------
app.get("/admin", (_req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Robots-Tag", "noindex, nofollow, noarchive");
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.end(`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>Loom Eatery | Booking Administration</title>
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;600;800&display=swap" rel="stylesheet">
<style>
  :root{--ink:#1d1d1f;--mut:#6e6e73;--bg:#f5f5f7;--panel:#fff;--line:#e8e8ed;--btn:#5d7862;--pill:#edf8f0;--bad:#b42318;--ok:#217a40;--soft:#fafafa}
  *{box-sizing:border-box}
  html{scroll-behavior:smooth;scroll-padding-top:24px}
  body{margin:0;background:var(--bg);color:var(--ink);font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif;font-size:14px;line-height:1.5;-webkit-font-smoothing:antialiased}
  .topbar{background:rgba(255,255,255,.9);border-bottom:1px solid var(--line)}
  .topbar-inner{max-width:1200px;margin:auto;padding:34px 28px 26px;display:flex;justify-content:space-between;align-items:center;gap:24px}
  .eyebrow{display:block;color:var(--mut);font-size:12px;font-weight:600;letter-spacing:.02em;margin-bottom:5px}
  .brand-title{font-size:32px;line-height:1.15;letter-spacing:-1.2px;font-weight:650}
  .brand-subtitle{display:block;color:var(--mut);font-size:12px;margin-top:8px}
  .quicknav{display:flex;gap:4px;padding:4px;border:1px solid var(--line);background:#f5f5f7;border-radius:12px}
  .quicknav a{padding:8px 12px;border-radius:8px;color:#515154;text-decoration:none;font-size:12px;font-weight:550;white-space:nowrap}
  .quicknav a:first-child{background:#fff;color:#1d1d1f;box-shadow:0 1px 4px #0000000d}
  .quicknav a:hover{background:white;color:var(--btn)}
  .wrap{max-width:1200px;margin:auto;padding:24px 28px 64px;display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:20px;align-items:start}
  .toolbar{grid-column:1/-1;display:flex;align-items:center;flex-wrap:wrap;gap:8px;padding:0 0 4px}
  .toolbar>label{color:var(--mut);font-size:12px;margin-right:2px}
  .toolbar #admKey{margin-left:auto;max-width:220px}
  .card{min-width:0;background:#fff;border:1px solid var(--line);border-radius:20px;box-shadow:0 2px 8px #00000003;overflow:hidden;scroll-margin-top:20px}
  #bookingsCard{grid-column:1/-1;grid-row:2}
  #balanceCard{grid-column:1;grid-row:3}
  #eventsCard{display:none!important}
  #balanceCard{grid-column:1/-1}
  #blackoutCard{grid-column:1/-1;grid-row:4}
  .head{display:flex;justify-content:space-between;align-items:center;gap:16px;padding:22px 24px;border-bottom:1px solid var(--line);font-size:20px;letter-spacing:-.5px;font-weight:600}
  .head-copy{display:flex;flex-direction:column;gap:3px}
  .section-kicker{font-size:11px;letter-spacing:.01em;font-weight:500;color:var(--mut)}
  .head-note{font-size:12px;font-weight:400;letter-spacing:0;color:var(--mut)}
  .pad{padding:20px 24px}
  .field{display:flex;flex-direction:column;gap:7px;min-width:0}
  .field>span{font-size:12px;font-weight:500;color:#515154}
  .field.wide{grid-column:span 2}
  .field input{width:100%;min-width:0}
  input,select,button{font:inherit}
  select,input[type="text"],input[type="email"],input[type="number"],input[type="date"],input[type="time"],input[type="password"]{color:var(--ink);background:#fff;min-width:0;min-height:44px;padding:10px 12px;border:1px solid #d2d2d7;border-radius:10px;font-size:14px;outline:none}
  input::placeholder{color:#89898f;opacity:1}
  input:focus,select:focus{border-color:var(--btn);box-shadow:0 0 0 3px #5d786226}
  button{min-height:44px;padding:10px 17px;border:1px solid transparent;border-radius:10px;background:var(--btn);color:white;font-size:13px;font-weight:550;cursor:pointer}
  button:hover{background:#506b55}
  button:disabled{opacity:.5;cursor:not-allowed}
  button.secondary{background:#f0f0f3;color:#38383d;border-color:transparent}
  button.secondary:hover{background:#e7e7ec}
  button.danger{color:var(--bad);background:#fff;border-color:#eddcda}
  button.danger:hover{background:#fff4f2}
  button:focus-visible,summary:focus-visible,a:focus-visible{outline:3px solid #5d786266;outline-offset:3px}
  .form-grid{display:grid;gap:16px}
  .form-grid.two{grid-template-columns:1fr 1fr}
  .form-grid.booking{grid-template-columns:repeat(4,minmax(0,1fr))}
  .form-actions{display:flex;gap:8px;margin-top:18px}
  .form-actions button{min-width:150px}
  details>summary{list-style:none;cursor:pointer}
  details summary::-webkit-details-marker{display:none}
  .summary-action{flex-shrink:0;color:var(--btn);font-size:12px;letter-spacing:0;font-weight:500}
  .summary-action::after{content:" +";margin-left:6px}
  details[open]>.head .summary-action::after{content:" −"}
  details.card:not([open])>.head{border-bottom:0}
  .inline-tool{background:#fafafa;border-bottom:1px solid var(--line)}
  .inline-tool>summary{display:flex;justify-content:space-between;align-items:center;padding:15px 24px;color:var(--btn);font-size:13px;font-weight:500;gap:12px}
  .inline-tool>summary small{font-size:12px;color:var(--mut);font-weight:400}
  #blackoutCard .inline-tool{margin:20px -24px -20px!important}
  .list{display:flex;flex-direction:column}
  .rowb{display:grid;grid-template-columns:90px minmax(0,2fr) minmax(0,1.3fr) 65px 90px 100px;gap:18px;align-items:center;border-top:1px solid var(--line);padding:24px}
  .rowb>div{min-width:0;overflow-wrap:anywhere}
  .booking-summary>div::before{content:attr(data-label);display:block;color:var(--mut);font-size:11px;font-weight:400;margin-bottom:6px}
  .booking-summary>div:nth-child(2)>div:first-child{font-size:18px;font-weight:600!important;letter-spacing:-.4px}
  .booking-summary>div:first-child>div:first-child{font-weight:600!important}
  .small{color:var(--mut);font-size:12px;line-height:1.6}
  .pill,.badge{display:inline-block;padding:4px 10px;border-radius:7px;font-size:11px;font-weight:500;background:var(--pill);color:var(--ok);border:1px solid #ddefe2}
  .pill.gray{color:#666;background:#f5f5f7;border-color:var(--line)}
  .meta{background:#fafafa;border-top:1px solid var(--line)}
  .meta-grid{padding:22px 24px;display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:32px}
  .detail-label{margin:16px 0 4px;font-size:12px;font-weight:550;color:#515154}
  .detail-label:first-child{margin-top:0}
  .mobile-detail-summary{display:flex;align-items:center;justify-content:space-between;padding:13px 24px;color:var(--btn);font-size:12px;font-weight:500}
  .mobile-detail-summary::after{content:"+";font-size:18px}
  .booking-details[open]>.mobile-detail-summary::after{content:"−"}
  .booking-actions{display:flex;flex-direction:column;gap:10px;min-width:0}
  .booking-edit{border:1px solid var(--line);border-radius:12px;background:white;overflow:hidden}
  .booking-edit>summary{padding:12px 14px;color:var(--btn);font-weight:600}
  .booking-edit .edit-body{padding:14px;border-top:1px solid var(--line)}
  .booking-edit .form-grid{grid-template-columns:1fr 1fr;gap:12px}
  .booking-edit .edit-body>button{width:100%;margin-top:14px}
  .booking-edit .small{margin-top:10px}
  .booking-time-grid{display:grid;grid-template-columns:1fr 1fr;gap:12px}
  .booking-time-grid .wide,.booking-time-grid>button{grid-column:1/-1}
  [id^="staff-wrap-"] input{min-width:0;width:100%}
  .right,.btns{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
  .right{justify-content:flex-end}
  .empty{padding:24px;color:var(--mut);font-size:13px}
  .evtrow{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:14px;padding:18px 0;border-top:1px solid var(--line)}
  input.spin{width:70px}
  #toast{position:fixed;bottom:24px;left:50%;transform:translateX(-50%);width:max-content;max-width:calc(100vw - 32px);padding:14px 20px;background:#fff;border:1px solid var(--line);border-radius:14px;box-shadow:0 8px 32px #0002;font-size:13px;z-index:100;pointer-events:none}
  #toast:empty{display:none}
  .ok{color:var(--ok)}.bad{color:var(--bad)}
  #bpResult{background:#f4f7f3!important}
  @media(min-width:701px) and (max-width:1000px){
    .topbar-inner{align-items:flex-start;flex-direction:column}
    .rowb{grid-template-columns:80px minmax(0,1.8fr) minmax(0,1fr) 50px 70px 90px;gap:10px}
    .form-grid.booking{grid-template-columns:repeat(2,minmax(0,1fr))}
    .toolbar #admKey{max-width:180px}
  }
  @media(max-width:700px){
    .topbar-inner{padding:24px 20px 16px;display:block}
    .brand-title{font-size:30px;letter-spacing:-1px}
    .brand-subtitle{margin-top:6px;font-size:11px}
    .quicknav{margin-top:22px;overflow-x:auto;max-width:100%;scrollbar-width:none}
    .quicknav::-webkit-scrollbar{display:none}
    .quicknav a{padding:8px 10px}
    .wrap{display:flex;flex-direction:column;gap:16px;padding:18px 16px 48px}
    .wrap>*{width:100%;min-width:0}
    .toolbar{gap:7px;order:0}
    #bookingsCard{order:1}
    #balanceCard{order:2}
    #eventsCard{order:3}
    #blackoutCard{order:4}
    .toolbar>label{font-size:11px}
    #mSel{flex:1}
    #ySel{width:83px}
    #refresh{padding:9px 12px}
    .toolbar #admKey{order:2;flex:1 1 100%;width:100%;max-width:none!important;margin:6px 0 0!important}
    #saveKey,#clearKey{order:3;flex:1}
    #toast{order:4}
    input,select{font-size:16px!important}
    .card{border-radius:18px}
    .head{padding:20px;font-size:20px}
    .head-note{max-width:100px;text-align:right;font-size:11px}
    .pad{padding:20px}
    .form-grid.booking,.form-grid.two{grid-template-columns:minmax(0,1fr)}
    .field.wide{grid-column:auto}
    .form-actions{flex-direction:column}
    .form-actions button{width:100%}
    .inline-tool>summary{padding:15px 20px}
    #blackoutCard .inline-tool{margin:20px -20px -20px!important}
    .rowb{grid-template-columns:minmax(0,1fr) minmax(0,1fr)!important;gap:18px;padding:22px 20px}
    .booking-summary>div:nth-child(2)>div:first-child{font-size:18px}
    .meta-grid{grid-template-columns:minmax(0,1fr);gap:24px;padding:20px}
    .booking-edit .form-grid{grid-template-columns:minmax(0,1fr)}
    .booking-edit .field.wide{grid-column:auto}
    .mobile-detail-summary{padding:14px 20px}
    [id^="staff-wrap-"]{flex-direction:column}
    #blackouts .rowb>div:last-child{grid-column:1/-1;justify-content:flex-start}
    #bpResult>div[style*="display:flex"]{flex-direction:column;align-items:stretch!important}
    #bpResult input{width:100%;min-width:0!important}
  }
  @media(prefers-reduced-motion:reduce){html{scroll-behavior:auto}}
</style>
</head>
<body>
<header class="topbar">
  <div class="topbar-inner">
    <div>
      <span class="eyebrow">Loom Eatery</span>
      <div class="brand-title">Your workspace.</div>
      <span class="brand-subtitle">Private Chef Christopher LaMagna</span>
    </div>
    <nav class="quicknav" aria-label="Admin sections">
      <a href="#bookingsCard">Bookings</a>
      <a href="#balanceCard">Payments</a>
      <a href="#blackoutCard">Blackouts</a>
      <a href="/admin/gift-cards">Gift cards</a>
    </nav>
  </div>
</header>
<div class="wrap">
  <div class="toolbar">
    <label>Month</label>
    <select id="mSel" aria-label="Month"></select>
    <label>Year</label>
    <select id="ySel" aria-label="Year"></select>
    <button id="refresh" type="button">Refresh</button>

    <input id="admKey" class="wide" style="max-width:260px;margin-left:auto" type="password" placeholder="Admin key (x-admin-key)"/>
    <button id="saveKey" type="button" class="secondary">Save</button>
    <button id="clearKey" type="button" class="secondary">Clear</button>
    <span id="toast" role="status" aria-live="polite"></span>
  </div>



 <div class="card" id="bookingsCard">
  <div class="head">
    <span class="head-copy"><span class="section-kicker">Schedule</span>Bookings</span>
    <span class="head-note">Selected month</span>
  </div>

  <details class="inline-tool" id="addBookingTool">
    <summary><span>Add a booking manually</span><small>Open form</small></summary>
    <div class="pad">
      <div class="form-grid booking">
        <label class="field"><span>Event date</span><input type="date" id="bkDate"/></label>
        <label class="field"><span>Client name</span><input type="text" id="bkName" placeholder="Full name"/></label>
        <label class="field"><span>Email</span><input type="email" id="bkEmail" placeholder="Optional"/></label>
        <label class="field"><span>Package / event</span><input type="text" id="bkPackage" placeholder="Private Event"/></label>
        <label class="field"><span>Guests</span><input type="number" id="bkGuests" min="1" placeholder="Count"/></label>
        <label class="field wide"><span>Address</span><input type="text" id="bkAddress1" placeholder="Street address"/></label>
        <label class="field"><span>City</span><input type="text" id="bkCity"/></label>
        <label class="field"><span>State</span><input type="text" id="bkState" placeholder="NY"/></label>
        <label class="field"><span>ZIP</span><input type="text" id="bkZip" inputmode="numeric"/></label>
        <label class="field"><span>Phone</span><input type="text" id="bkPhone" inputmode="tel"/></label>
        <label class="field wide"><span>Dietary notes / notes</span><input type="text" id="bkDietNotes" placeholder="Optional"/></label>
      </div>
      <div class="form-actions"><button id="bkAdd" type="button">Add booking</button></div>
    </div>
  </details>

  <div class="list" id="bookings"></div>
</div>

  <details class="card" id="balanceCard">
    <summary class="head">
      <span class="head-copy"><span class="section-kicker">Payments</span>Create Remaining Balance Link</span>
      <span class="summary-action">Open tool</span>
    </summary>
    <div class="pad">
      <div class="small" style="margin-bottom:10px">Copy the exact <strong>TOTAL DUE</strong> from your Google invoice. This creates a one-use Stripe link that turns off after payment and sends the paid-in-full email automatically.</div>
      <div class="form-grid two">
        <label class="field"><span>Event date</span><input type="date" id="bpDate"/></label>
        <label class="field"><span>Client name</span><input type="text" id="bpName" placeholder="Full name"/></label>
        <label class="field wide"><span>Client email</span><input type="email" id="bpEmail" placeholder="name@example.com"/></label>
        <label class="field wide"><span>Package / event</span><input type="text" id="bpPackage" placeholder="Tasting Menu"/></label>
        <label class="field"><span>Exact total due</span><input type="number" id="bpAmount" min="0.50" max="100000" step="0.01" placeholder="$0.00"/></label>
        <label class="field"><span>Invoice number</span><input type="text" id="bpInvoice" placeholder="Optional"/></label>
        <label class="field wide"><span>Booking ID</span><input type="number" id="bpBookingId" min="1" step="1" placeholder="Optional"/></label>
      </div>
      <div class="form-actions">
        <button id="bpCreate" type="button">Create balance link</button>
      </div>
      <div id="bpResult" style="display:none;margin-top:12px;padding:12px;background:#f7faf7;border:1px solid var(--line);border-radius:10px">
        <div style="font-weight:700;margin-bottom:7px">Payment link ready</div>
        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
          <input type="text" id="bpUrl" readonly style="min-width:280px;flex:1"/>
          <button id="bpCopy" type="button" class="secondary">Copy link</button>
          <a id="bpOpen" target="_blank" rel="noopener" style="color:var(--btn);font-weight:700">Open</a>
        </div>
      </div>
    </div>
  </details>

  <!-- Pop-Up Events Card -->
  <div class="card" id="eventsCard" hidden style="display:none;margin-top:16px">
    <div class="head">
      <span class="head-copy"><span class="section-kicker">Events</span>Pop-up seats</span>
      <span class="head-note">Live inventory</span>
    </div>
    <div class="pad">
      <div class="small" style="color:#666;margin-bottom:8px">
        Adjust seats when you add/remove a guest manually or issue a refund. Changes reflect on the site immediately.
      </div>
      <div class="list" id="events"></div>
    </div>
  </div>
    <div class="card" id="blackoutCard">
      <div class="head">
        <span class="head-copy"><span class="section-kicker">Availability</span>Blackout dates</span>
        <span class="head-note">Blocks online booking</span>
      </div>
      <div class="pad">
        <div class="form-grid two">
          <label class="field"><span>Date</span><input type="date" id="bdDate"/></label>
          <label class="field"><span>Reason</span><input type="text" id="bdReason" placeholder="Optional private note"/></label>
        </div>
        <div class="form-actions"><button id="bdAdd" type="button">Add blackout date</button></div>
        <details class="inline-tool" style="margin:14px -18px -16px">
          <summary><span>Add multiple dates</span><small>Bulk tool</small></summary>
          <div class="pad">
            <label class="field"><span>Dates separated by commas</span><input type="text" id="bdBulk" placeholder="2026-10-06, 2026-10-07"/></label>
            <div class="form-actions"><button id="bdBulkBtn" type="button" class="secondary">Add all dates</button></div>
          </div>
        </details>
      </div>
      <div class="list" id="blackouts"></div>
    </div>
</div>

<script>
(function(){
  const BASE = "";
  const $ = (id) => document.getElementById(id);
  const toast = (t, ok) => { const el=$("toast"); el.textContent=t||""; el.className= ok===true?"ok": ok===false?"bad":""; };

  // UTC-safe date renderers (avoid TZ drift)
  function dUTC(iso){ if(!iso) return ""; const [y,m,d]=String(iso).slice(0,10).split("-"); const mm=["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"]; return mm[Number(m)-1]+" "+Number(d)+", "+y; }
  function dMD(iso){ if(!iso) return ""; const [y,m,d]=String(iso).slice(0,10).split("-"); const mm=["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"]; return mm[Number(m)-1]+" "+Number(d); }
  const usd = (c) => (Number(c||0)/100).toLocaleString("en-US",{style:"currency",currency:"USD"});
  const esc = (value)=>String(value == null ? "" : value).replace(/[&<>'"]/g, (char)=>({
    "&":"&amp;", "<":"&lt;", ">":"&gt;", "'":"&#39;", '"':"&quot;"
  })[char]);
function isoDateOnly(iso){
  return String(iso || "").slice(0,10);
}

function timeValueNY(iso){
  if(!iso) return "";
  return new Intl.DateTimeFormat("en-GB",{timeZone:"America/New_York",hour:"2-digit",minute:"2-digit",hourCycle:"h23"}).format(new Date(iso));
}
function isAllDayBooking(b){
  const start = new Date(b.start_at), end = new Date(b.end_at);
  return start.getUTCHours() === 0 && start.getUTCMinutes() === 0 && end-start === 86400000;
}
function bookingDateNY(b){
  // Existing midnight-to-midnight records represent an all-day reservation.
  const start = new Date(b.start_at), end = new Date(b.end_at);
  if(start.getUTCHours() === 0 && start.getUTCMinutes() === 0 && end-start === 86400000) return isoDateOnly(b.start_at);
  const parts = new Intl.DateTimeFormat("en-CA",{timeZone:"America/New_York",year:"numeric",month:"2-digit",day:"2-digit"}).formatToParts(start);
  const p = Object.fromEntries(parts.map(p=>[p.type,p.value]));
  return p.year+"-"+p.month+"-"+p.day;
}

  function headers(){
    const h={"Content-Type":"application/json"};
    const k=sessionStorage.getItem("chef_admin_key");
    if(k) h["x-admin-key"]=k;
    return h;
  }

  async function getJSON(path){
    const r = await fetch(BASE + path, { headers: headers(), cache:"no-store" });
    if (r.status === 401) throw new Error("unauthorized");
    try { return await r.json(); } catch { return []; }
  }

  // Init month/year
  (function(){
    const mSel = $("mSel"), ySel=$("ySel");
    for(let i=1;i<=12;i++){
      const o=document.createElement("option");
      o.value=String(i);
      o.textContent=new Date(2025,i-1,1).toLocaleString("en-US",{month:"long"});
      mSel.appendChild(o);
    }
    const now=new Date(), y0=now.getFullYear()-1;
    for(let y=y0;y<=y0+3;y++){
      const o=document.createElement("option");
      o.value=String(y); o.textContent=String(y); ySel.appendChild(o);
    }
    mSel.value=String(now.getMonth()+1); ySel.value=String(now.getFullYear());
  })();

// Key field
$("admKey").value = sessionStorage.getItem("chef_admin_key") || "";
$("saveKey").addEventListener("click", ()=>{ sessionStorage.setItem("chef_admin_key", $("admKey").value || ""); toast("Key saved for this tab ✓", true); });
$("clearKey").addEventListener("click", ()=>{ sessionStorage.removeItem("chef_admin_key"); $("admKey").value=""; toast("Key cleared", true); });

$("refresh").addEventListener("click", ()=> loadAll());

function prefillBalanceForm(booking){
  $("balanceCard").open = true;
  $("bpDate").value = bookingDateNY(booking);
  $("bpName").value = booking.customer_name || "";
  $("bpEmail").value = booking.customer_email || "";
  $("bpPackage").value = booking.package_title || "Private Event";
  $("bpAmount").value = "";
  $("bpBookingId").value = booking.id || "";
  $("bpInvoice").value = "";
  $("bpResult").style.display = "none";
  $("balanceCard").scrollIntoView({behavior:"smooth",block:"start"});
  $("bpAmount").focus();
  toast("Details loaded — enter the exact TOTAL DUE from the Google invoice", true);
}

$("bpCreate").addEventListener("click", async ()=>{
  const button = $("bpCreate");
  const payload = {
    eventDate: $("bpDate").value,
    clientName: $("bpName").value.trim(),
    clientEmail: $("bpEmail").value.trim(),
    packageTitle: $("bpPackage").value.trim(),
    amount: $("bpAmount").value,
    invoiceNumber: $("bpInvoice").value.trim(),
    bookingId: $("bpBookingId").value
  };
  if(!payload.eventDate || !payload.clientName || !payload.clientEmail || !payload.packageTitle || !payload.amount){
    toast("Date, client, email, package, and balance are required", false);
    return;
  }

  button.disabled = true;
  button.textContent = "Creating…";
  $("bpResult").style.display = "none";
  try{
    const response = await fetch(BASE + "/api/admin/balance-links", {
      method: "POST",
      headers: headers(),
      body: JSON.stringify(payload)
    });
    const data = await response.json().catch(()=>({}));
    if(response.status === 401){ toast("Unauthorized — check your key", false); return; }
    if(!response.ok){ toast(data.error || "Balance link could not be created", false); return; }
    $("bpUrl").value = data.url;
    $("bpOpen").href = data.url;
    $("bpResult").style.display = "block";
    toast("Balance link created ✓", true);
  }catch(error){
    toast("Balance link could not be created", false);
  }finally{
    button.disabled = false;
    button.textContent = "Create balance link";
  }
});

$("bpCopy").addEventListener("click", async ()=>{
  const value = $("bpUrl").value;
  if(!value) return;
  try{
    await navigator.clipboard.writeText(value);
  }catch{
    $("bpUrl").select();
    document.execCommand("copy");
  }
  toast("Payment link copied ✓", true);
});

async function saveBookingDetails(id, inputs, button){
  const payload = Object.fromEntries(Object.entries(inputs).map(([field,input]) => [field,input.value.trim()]));
  if(!payload.customerName || !payload.packageTitle || !Number.isInteger(Number(payload.guests)) ||
      Number(payload.guests)<1 || Number(payload.guests)>500){
    toast("Enter a name, package, and guest count from 1 to 500", false);
    return;
  }
  button.disabled=true;
  button.textContent="Saving…";
  try{
    const response=await fetch(BASE + "/api/admin/bookings/" + id + "/details", {
      method:"PUT", headers:headers(), body:JSON.stringify(payload)
    });
    const result=await response.json().catch(()=>({}));
    if(!response.ok) throw new Error(result.error || "Booking could not be saved.");
    await loadBookings();
    toast("Booking details saved ✓ · Review your invoice if pricing changed.", true);
  }catch(error){
    toast(error.message || "Booking could not be saved.", false);
  }finally{
    button.disabled=false;
    button.textContent="Save details";
  }
}

async function saveBookingTime(id, date, startTime, endTime, button){

  if(!date || !startTime){
    toast("Date and start time required", false);
    return;
  }

  if(button){button.disabled=true;button.textContent="Saving…";}
  try {
  const r = await fetch(BASE + "/api/admin/bookings/" + id + "/time", {
    method: "PUT",
    headers: headers(),
    body: JSON.stringify({
      date,
      startTime,
      endTime
    })
  });

  if(r.status === 401){
    toast("Unauthorized — check your key", false);
    return;
  }

  const result = await r.json().catch(()=>({}));
  if(!r.ok || !result.ok) throw new Error(result.error || "Time could not be saved.");
  await loadBookings();
  toast("Time saved ✓ · New York time. Calendar subscriptions may take time to refresh.", true);
  } catch(error) {
    toast(error.message || "Connection problem. Time was not saved; try again.", false);
  } finally {
    if(button){button.disabled=false;button.textContent="Save time";}
  }
}

async function saveStaff(id){

  const input = document.getElementById("staff-" + id);

  if(!input){
    toast("Staff input missing", false);
    return;
  }

  const r = await fetch(BASE + "/api/admin/bookings/" + id + "/staff", {
    method: "PUT",
    headers: headers(),
    body: JSON.stringify({
      staff: input.value
    })
  });

  if(r.status === 401){
    toast("Unauthorized — check your key", false);
    return;
  }

  if(r.ok){
    toast("Staff updated ✓", true);
  } else {
    toast("Staff update failed", false);
  }
}

async function deleteBooking(id){
  if(!confirm("Delete this booking? (Use with care)")) return;
  const r = await fetch(BASE + "/api/admin/bookings/" + id, { method:"DELETE", headers: headers() });
  if(r.status===401){ toast("Unauthorized — check your key", false); return; }
  if(r.ok){ toast("Booking deleted ✓", true); loadBookings(); }
  else { toast("Delete failed", false); }
}

async function loadBookings(){
  const y=$("ySel").value, m=$("mSel").value;
  const wrap=$("bookings"); wrap.innerHTML="";
  try{
    const data = await getJSON("/__admin/list-bookings?year="+y+"&month="+m);
    if(!Array.isArray(data)||data.length===0){
      const div=document.createElement("div"); div.className="empty"; div.textContent="No bookings this month.";
      wrap.appendChild(div); return;
    }

    data.forEach(b=>{
      const row=document.createElement("div"); row.className="rowb booking-summary";
      const col1=document.createElement("div"); col1.innerHTML = '<div style="font-weight:800">'+dMD(bookingDateNY(b))+'</div><div class="small">'+bookingDateNY(b).slice(0,4)+'</div>';
      const col2=document.createElement("div"); col2.innerHTML = '<div style="font-weight:700">'+esc(b.customer_name||"—")+'</div><div class="small">'+esc(b.customer_email||"—")+'</div>';
      const col3=document.createElement("div"); col3.textContent = b.package_title || "—";
      const col4=document.createElement("div"); col4.textContent = (b.guests!=null?b.guests:"—");
      const col5=document.createElement("div"); col5.textContent = b.gift_credit_cents
        ? 'Gift '+usd(b.gift_credit_cents)+' · Stripe '+usd(Math.max(0,b.deposit_cents-b.gift_credit_cents))+' · Left before tax/extras '+usd(b.balance_cents)
        : usd(b.deposit_cents);
      const col6=document.createElement("div"); col6.innerHTML = '<span class="pill '+(b.status==="confirmed"?'':'gray')+'">'+esc(b.status||"—")+'</span>';
      [
        [col1,"Date"],
        [col2,"Client"],
        [col3,"Experience"],
        [col4,"Guests"],
        [col5,"Deposit"],
        [col6,"Status"]
      ].forEach(([column,label])=>{ column.dataset.label=label; });
      row.append(col1,col2,col3,col4,col5,col6);
      wrap.appendChild(row);

      const meta=document.createElement("details"); meta.className="meta booking-details";
      const metaSummary=document.createElement("summary");
      metaSummary.className="mobile-detail-summary";
      metaSummary.textContent="View details and actions";
      const metaGrid=document.createElement("div"); metaGrid.className="meta-grid";
      const left=document.createElement("div");

      left.innerHTML =
        '<div class="detail-label">Address</div>'
        + '<div class="small">'+esc([b.address_line1,b.city,b.state,b.zip].filter(Boolean).join(", "))+'</div>'
        + '<div class="detail-label">Phone</div>'
        + '<div class="small">'+esc(b.phone||"—")+'</div>'
        + '<div class="detail-label">Diet notes</div>'
        + '<div class="small" style="white-space:pre-wrap">'+esc(b.diet_notes||"—")+'</div>'
        + '<div class="detail-label">Staff</div>'
        + '<div id="staff-wrap-'+b.id+'" style="display:flex;gap:8px;margin-top:6px"></div>'
        + '<div style="margin-top:12px;display:flex;gap:8px">'+(b.bartender?'<span class="pill">Bartender</span>':'')+(b.tablescape?'<span class="pill">Tablescape</span>':'')+'</div>';

      const staffWrap = left.querySelector("#staff-wrap-" + b.id);

      const staffInput = document.createElement("input");
      staffInput.type = "text";
      staffInput.id = "staff-" + b.id;
      staffInput.value = b.staff || "";
      staffInput.placeholder = "Justin, Steve, Ian";
      staffInput.style.flex = "1";
      staffInput.style.padding = "8px";
      staffInput.style.border = "1px solid #ddd";
      staffInput.style.borderRadius = "10px";

      const staffBtn = document.createElement("button");
      staffBtn.type = "button";
      staffBtn.textContent = "Save Staff";
      staffBtn.addEventListener("click", () => {
        saveStaff(b.id);
      });

      staffWrap.append(staffInput, staffBtn);

      const right=document.createElement("div");
      right.className="booking-actions";

      const editor=document.createElement("details");
      editor.className="booking-edit";
      const editorSummary=document.createElement("summary");
      editorSummary.textContent="Edit booking details";
      const editorBody=document.createElement("div");
      editorBody.className="edit-body";
      const editorGrid=document.createElement("div");
      editorGrid.className="form-grid";
      const inputs={};
      const editFields=[
        ["customerName","Client name",b.customer_name,"text"],
        ["customerEmail","Email",b.customer_email,"email"],
        ["packageTitle","Package / event",b.package_title,"text"],
        ["guests","Guests",b.guests,"number"],
        ["phone","Phone",b.phone,"text"],
        ["address1","Address",b.address_line1,"text"],
        ["city","City",b.city,"text"],
        ["state","State",b.state,"text"],
        ["zip","ZIP",b.zip,"text"],
        ["dietNotes","Dietary notes / notes",b.diet_notes,"text"]
      ];
      editFields.forEach(([key,label,current,type])=>{
        const field=document.createElement("label");
        field.className="field";
        if(key==="address1" || key==="dietNotes") field.classList.add("wide");
        const caption=document.createElement("span"); caption.textContent=label;
        const input=document.createElement("input");
        input.type=type; input.value=current == null ? "" : String(current);
        if(key==="guests"){ input.min="1"; input.max="500"; input.step="1"; }
        field.append(caption,input); editorGrid.appendChild(field); inputs[key]=input;
      });
      const editButton=document.createElement("button");
      editButton.type="button"; editButton.textContent="Save details";
      editButton.addEventListener("click",()=>saveBookingDetails(b.id,inputs,editButton));
      const editNote=document.createElement("div");
      editNote.className="small";
      editNote.textContent="Guest and package changes update the booking and private calendar. Existing deposits, Stripe payments, and invoice amounts do not change automatically.";
      editorBody.append(editorGrid,editButton,editNote);
      editor.append(editorSummary,editorBody);

      const timeBox = document.createElement("div");
      timeBox.className="booking-time-grid";

      const dateInput = document.createElement("input");
      dateInput.type = "date";
      dateInput.value = bookingDateNY(b);

      const startInput = document.createElement("input");
      startInput.type = "time";
      startInput.value = isAllDayBooking(b) ? "" : timeValueNY(b.start_at);

      const endInput = document.createElement("input");
      endInput.type = "time";
      endInput.value = isAllDayBooking(b) ? "" : timeValueNY(b.end_at);

      const saveBtn = document.createElement("button");
      saveBtn.type = "button";
      saveBtn.className = "secondary";
      saveBtn.textContent = "Save time";

      saveBtn.addEventListener("click", () => {
        saveBookingTime(
          b.id,
          dateInput.value,
          startInput.value,
          endInput.value,
          saveBtn
        );
      });

      const dateField = document.createElement("label");
      dateField.className = "field wide";
      dateField.innerHTML = "<span>Event date</span>";
      dateField.appendChild(dateInput);

      const startField = document.createElement("label");
      startField.className = "field";
      startField.innerHTML = "<span>Start time · New York</span>";
      startField.appendChild(startInput);

      const endField = document.createElement("label");
      endField.className = "field";
      endField.innerHTML = "<span>End time · New York</span>";
      endField.appendChild(endInput);

      timeBox.append(dateField,startField,endField,saveBtn);

      const delBtn=document.createElement("button");
      delBtn.className="danger";
      delBtn.type="button";
      delBtn.textContent="Delete";
      delBtn.addEventListener("click", ()=>deleteBooking(b.id));

      const balanceBtn=document.createElement("button");
      balanceBtn.className="secondary";
      balanceBtn.type="button";
      balanceBtn.textContent = b.balance_paid_at ? "Balance paid ✓" : "Create balance link";
      balanceBtn.disabled = Boolean(b.balance_paid_at);
      balanceBtn.addEventListener("click", ()=>prefillBalanceForm(b));

      right.append(editor, timeBox, balanceBtn, delBtn);
      metaGrid.append(left,right);
      meta.append(metaSummary,metaGrid);
      wrap.appendChild(meta);
    });

    toast("");

  }catch(e){
    if(String(e.message).toLowerCase()==="unauthorized"){
      const div=document.createElement("div"); div.className="empty"; div.style.color="var(--bad)"; div.textContent="Unauthorized — enter your admin key, Save, then Refresh.";
      wrap.appendChild(div); toast("Unauthorized — check your key", false);
    }else{
      const div=document.createElement("div"); div.className="empty"; div.style.color="var(--bad)"; div.textContent="Error loading bookings.";
      wrap.appendChild(div); toast("Error loading bookings", false);
    }
  }
}

  $("bkAdd").addEventListener("click", async ()=>{
  const date = $("bkDate").value;
  const name = $("bkName").value;
  const email = $("bkEmail").value;
  const packageTitle = $("bkPackage").value;
  const guests = $("bkGuests").value;
  const address1 = $("bkAddress1").value;
  const city = $("bkCity").value;
  const state = $("bkState").value;
  const zip = $("bkZip").value;
  const phone = $("bkPhone").value;
  const dietNotes = $("bkDietNotes").value;

  if(!date){
    toast("Pick a booking date", false);
    return;
  }

  const r = await fetch(BASE + "/api/admin/bookings", {
    method: "POST",
    headers: headers(),
    body: JSON.stringify({
      date,
      name,
      email,
      packageTitle,
      guests,
      address1,
      city,
      state,
      zip,
      phone,
      dietNotes
    })
  });

  if(r.status === 401){
    toast("Unauthorized — check your key", false);
    return;
  }

  if(r.ok){
    $("bkDate").value = "";
    $("bkName").value = "";
    $("bkEmail").value = "";
    $("bkPackage").value = "";
    $("bkGuests").value = "";
    $("bkAddress1").value = "";
    $("bkCity").value = "";
    $("bkState").value = "";
    $("bkZip").value = "";
    $("bkPhone").value = "";
    $("bkDietNotes").value = "";
    loadBookings();
    toast("Booking added ✓", true);
  } else {
    toast("Add booking failed", false);
  }
});

  async function loadBlackouts(){
    const y=$("ySel").value, m=$("mSel").value;
    const wrap=$("blackouts"); wrap.innerHTML="";
    try{
      const data = await getJSON("/__admin/list-blackouts?year="+y+"&month="+m);
      if(!Array.isArray(data)||data.length===0){
        const div=document.createElement("div"); div.className="empty"; div.textContent="No blackouts this month.";
        wrap.appendChild(div); return;
      }
      data.forEach(b=>{
        const row=document.createElement("div"); row.className="rowb"; row.style.gridTemplateColumns="1fr 1fr 100px";
        const d=document.createElement("div"); d.textContent = dUTC(b.start_at);
        const r=document.createElement("div"); r.className="small"; r.textContent = (b.reason || "—");
        const c=document.createElement("div"); c.className="right";
        const del=document.createElement("button"); del.className="danger"; del.type="button"; del.textContent="Delete";
        del.addEventListener("click", async ()=>{
          if(!confirm("Delete this blackout date?")) return;
          const resp = await fetch(BASE+"/api/admin/blackouts/"+b.id,{method:"DELETE",headers:headers()});
          if(resp.status===401){ toast("Unauthorized — check your key", false); return; }
          if(resp.ok){ loadBlackouts(); } else { toast("Delete failed", false); }
        });
        c.appendChild(del);
        row.append(d,r,c);
        wrap.appendChild(row);
      });
      toast("");
    }catch(e){
      if(String(e.message).toLowerCase()==="unauthorized"){
        const div=document.createElement("div"); div.className="empty"; div.style.color="var(--bad)"; div.textContent="Unauthorized — enter your admin key, Save, then Refresh.";
        wrap.appendChild(div); toast("Unauthorized — check your key", false);
      }else{
        const div=document.createElement("div"); div.className="empty"; div.style.color="var(--bad)"; div.textContent="Error loading blackouts.";
        wrap.appendChild(div); toast("Error loading blackouts", false);
      }
    }
  }

  // ---------- Pop-Up Events Admin ----------
  async function adjustSold(eventId, delta){
    try{
      const r = await fetch("/api/admin/events/"+encodeURIComponent(eventId)+"/adjust-sold", {
        method: "POST",
        headers: headers(),
        body: JSON.stringify({ delta: Number(delta) })
      });
      if (r.status === 401) { toast("Unauthorized — check your key", false); return; }
      if (!r.ok) { toast("Seat adjust failed", false); return; }
      await r.json();
      toast("Seats updated ✓", true);
      loadEventsAdmin();
    }catch(e){
      toast("Seat adjust error", false);
    }
  }

  async function loadEventsAdmin(){
    const wrap = $("events");
    if (!wrap || $("eventsCard").hidden) return;
    wrap.innerHTML = "";
    try{
      const list = await (await fetch("/api/events")).json();
      if (!Array.isArray(list) || list.length === 0) {
        const div = document.createElement("div");
        div.className = "empty";
        div.textContent = "No visible pop-up events.";
        wrap.appendChild(div);
        return;
      }
      list.forEach(ev=>{
        const row = document.createElement("div");
        row.className = "evtrow";

        // Title + date/location
        const c1 = document.createElement("div");
        const d = (ev.dateISO||"").slice(0,10);
        c1.innerHTML = \`<div style="font-weight:800">\${esc(ev.title || ev.id || "Pop-Up")}</div>
                        <div class="small">\${esc(d || "")} • \${esc(ev.location || "Location TBA")}</div>\`;

        // Seats
        const c2 = document.createElement("div");
        const sold = Number(ev.sold || 0), cap = Number(ev.capacity || 0);
        c2.innerHTML = \`<span class="badge">Sold \${sold} / \${cap}</span>\`;

        // Quick –1 / +1
        const c3 = document.createElement("div"); c3.className = "btns";
        const minus = document.createElement("button"); minus.className = "secondary"; minus.textContent = "–1";
        const plus  = document.createElement("button"); plus.className  = "secondary"; plus.textContent  = "+1";
        minus.addEventListener("click", ()=> adjustSold(ev.id, -1));
        plus.addEventListener("click",  ()=> adjustSold(ev.id, +1));
        c3.append(minus, plus);

        // Custom delta
        const c4 = document.createElement("div"); c4.className = "btns";
        const inp = document.createElement("input"); inp.className="spin"; inp.type="number"; inp.value="1";
        inp.min="-10"; inp.max="10"; inp.step="1";
        const apply = document.createElement("button"); apply.className="secondary"; apply.textContent="Apply ±";
        apply.addEventListener("click", ()=> adjustSold(ev.id, Number(inp.value || 0)));
        c4.append(inp, apply);

        row.append(c1,c2,c3,c4);
        wrap.appendChild(row);
      });
    }catch(e){
      const div = document.createElement("div");
      div.className = "empty"; div.style.color="var(--bad)";
      div.textContent = "Error loading events.";
      wrap.appendChild(div);
    }
  }

  async function loadAll(){ await Promise.all([loadBookings(), loadBlackouts()]); await loadEventsAdmin(); }
  loadAll();

  // Add blackout actions
  $("bdAdd").addEventListener("click", async ()=>{
    const date=$("bdDate").value, reason=$("bdReason").value;
    if(!date){ toast("Pick a date", false); return; }
    const r = await fetch(BASE+"/api/admin/blackouts",{method:"POST",headers:headers(),body:JSON.stringify({date,reason})});
    if(r.status===401) return toast("Unauthorized — check your key", false);
    if(r.ok){ $("bdDate").value=""; $("bdReason").value=""; loadBlackouts(); toast("Blackout added ✓", true); }
    else toast("Add failed", false);
  });

  $("bdBulkBtn").addEventListener("click", async ()=>{
    const raw=($("bdBulk").value||"").trim();
    if(!raw){ toast("Enter comma-separated YYYY-MM-DD dates", false); return; }
    const dates = raw.split(",").map(s=>s.trim()).filter(Boolean);
    const r = await fetch(BASE+"/api/admin/blackouts/bulk",{method:"POST",headers:headers(),body:JSON.stringify({dates})});
    if(r.status===401) return toast("Unauthorized — check your key", false);
    if(r.ok){ $("bdBulk").value=""; loadBlackouts(); toast("Bulk added ✓", true); }
    else toast("Bulk add failed", false);
  });

})();
</script>
</body></html>`);
});

// ----------------- Gift Card Admin UI (separate page) -----------------
app.get("/admin/gift-cards", (_req, res) => {
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.end(`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>Gift Cards – Chef Christopher LaMagna</title>
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;600;800&display=swap" rel="stylesheet">
<style>
  :root{
    --ink:#111827;--mut:#6b7280;--bg:#f3f4f6;
    --panel:#ffffff;--line:#e5e7eb;
    --ok:#166534;--bad:#b91c1c;--pill:#e5f5eb;
  }
  *{box-sizing:border-box}
  body{font-family:Inter,system-ui;background:var(--bg);color:var(--ink);margin:0}
  header{background:#111827;color:#fff;padding:14px 18px;font-weight:800}
  .wrap{max-width:1100px;margin:0 auto;padding:16px}
  .toolbar{display:flex;gap:8px;align-items:center;margin-bottom:14px}
  .toolbar h1{font-size:18px;margin:0;margin-right:auto}
  input[type="password"]{border:1px solid var(--line);border-radius:10px;padding:6px 10px;font-size:13px;min-width:220px}
  button{border-radius:10px;border:none;padding:6px 10px;font-size:13px;font-weight:600;cursor:pointer}
  button.secondary{background:#eef2ff;color:#111827;border:1px solid var(--line)}
  .card{background:var(--panel);border:1px solid var(--line);border-radius:12px;padding:12px}
  table{width:100%;border-collapse:collapse;font-size:13px}
  thead{background:#f9fafb}
  th,td{padding:8px 6px;border-bottom:1px solid var(--line);text-align:left;vertical-align:top}
  th{font-size:12px;text-transform:uppercase;letter-spacing:.03em;color:var(--mut)}
  .pill{display:inline-block;padding:3px 8px;border-radius:999px;font-size:11px;border:1px solid #d1fae5;background:var(--pill);color:var(--ok)}
  .pill.bad{background:#fee2e2;border-color:#fecaca;color:var(--bad)}
  .small{font-size:12px;color:var(--mut)}
  .nowrap{white-space:nowrap}
  .btn-sm{padding:4px 8px;font-size:11px;border-radius:999px;background:#111827;color:#fff}
  .btn-sm[disabled]{opacity:.5;cursor:default}
  #toast{font-size:13px;margin-left:10px}
  .ok{color:var(--ok)} .bad{color:var(--bad)}
</style>
</head>
<body>
<header>Gift Cards • Chef Christopher LaMagna</header>
<div class="wrap">
  <div class="toolbar">
    <h1>Gift Card Dashboard</h1>
    <input id="admKey" type="password" placeholder="Admin key (x-admin-key)"/>
    <button id="saveKey" class="secondary" type="button">Save</button>
    <button id="clearKey" class="secondary" type="button">Clear</button>
    <span id="toast"></span>
  </div>

  <div class="card">
    <table>
      <thead>
        <tr>
          <th>Code</th>
          <th>Buyer</th>
          <th>Recipient</th>
          <th>Amount</th>
          <th>Status</th>
          <th>Created</th>
          <th>Action</th>
        </tr>
      </thead>
      <tbody id="gc-body">
        <tr><td colspan="7" class="small">Loading…</td></tr>
      </tbody>
    </table>
  </div>
</div>

<script>
(function(){
  const ADMIN_KEY_STORAGE = "chef_admin_key";
  const $ = (id)=>document.getElementById(id);
  const toast = (msg, ok)=>{
    const el=$("toast");
    el.textContent = msg||"";
    el.className = ok===true?"ok":ok===false?"bad":"";
  };
  const usd = (c)=>{ const n=Number(c||0)/100; return n.toLocaleString("en-US",{style:"currency",currency:"USD"}); };
  const esc = (value)=>String(value == null ? "" : value).replace(/[&<>'"]/g, (char)=>({
    "&":"&amp;", "<":"&lt;", ">":"&gt;", "'":"&#39;", '"':"&quot;"
  })[char]);
  function isoDateOnly(iso){
  return String(iso || "").slice(0,10);
}

function timeValueNY(iso){
  if(!iso) return "";

  const parts = String(iso).split("T");
  if(!parts[1]) return "";

  return parts[1].slice(0,5);
}

  const d = (iso)=>{ if(!iso)return""; const dt=new Date(iso); return dt.toLocaleDateString("en-US",{year:"numeric",month:"short",day:"numeric"}); };

  function headers(){
    const h={"Content-Type":"application/json"};
    const k=sessionStorage.getItem(ADMIN_KEY_STORAGE);
    if(k) h["x-admin-key"]=k;
    return h;
  }

  $("admKey").value = sessionStorage.getItem(ADMIN_KEY_STORAGE) || "";
  $("saveKey").addEventListener("click", ()=>{
    sessionStorage.setItem(ADMIN_KEY_STORAGE, $("admKey").value || "");
    toast("Key saved for this tab ✓", true);
    loadGiftCards();
  });
  $("clearKey").addEventListener("click", ()=>{
    sessionStorage.removeItem(ADMIN_KEY_STORAGE);
    $("admKey").value = "";
    toast("Key cleared", true);
    loadGiftCards();
  });

  async function loadGiftCards(){
    const body = $("gc-body");
    body.innerHTML = '<tr><td colspan="7" class="small">Loading…</td></tr>';
    try{
      const resp = await fetch("/__admin/list-giftcards?limit=200",{headers:headers()});
      if(resp.status===401){
        body.innerHTML = '<tr><td colspan="7" class="small" style="color:#b91c1c;">Unauthorized — enter your admin key and click Save.</td></tr>';
        toast("Unauthorized — check your key", false);
        return;
      }
      const data = await resp.json();
      if(!Array.isArray(data) || data.length===0){
        body.innerHTML = '<tr><td colspan="7" class="small">No gift cards found.</td></tr>';
        toast("");
        return;
      }
      body.innerHTML = "";
      data.forEach(card=>{
        const tr = document.createElement("tr");

        const status = (card.status || "active").toLowerCase();
        const pillClass = status === "active" ? "pill" : "pill bad";
        const statusLabel = status === "active" ? "Active" : status.charAt(0).toUpperCase()+status.slice(1);

        tr.innerHTML = [
          '<td class="nowrap"><strong>'+esc(card.code || "—")+'</strong></td>',
          '<td><div>'+esc(card.buyer_name || "—")+'</div><div class="small">'+esc(card.buyer_email || "")+'</div></td>',
          '<td><div>'+esc(card.recipient_name || "—")+'</div><div class="small">'+esc(card.recipient_email || "")+'</div></td>',
          '<td><div>'+usd(card.original_amount_cents || card.amount_cents || 0)+'</div>'
            + (card.original_amount_cents && card.original_amount_cents !== card.amount_cents
               ? '<div class="small">Remaining: '+usd(card.amount_cents)+'</div>' : '') +
            (card.deliver_on ? '<div class="small">Deliver: '+esc(card.deliver_on)+'</div>' : '') +
          '</td>',
          '<td><span class="'+pillClass+'">'+esc(statusLabel)+'</span></td>',
          '<td class="small nowrap">'+d(card.created_at)+'</td>',
          '<td></td>'
        ].join("");

        const actionTd = tr.lastChild;
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "btn-sm";
        btn.textContent = status === "active" ? "Mark Redeemed" : statusLabel;
        if(status !== "active"){
          btn.disabled = true;
        } else {
          btn.addEventListener("click", ()=>redeem(card.id, btn));
        }
        actionTd.appendChild(btn);

        body.appendChild(tr);
      });
      toast("");
    }catch(e){
      console.error(e);
      body.innerHTML = '<tr><td colspan="7" class="small" style="color:#b91c1c;">Error loading gift cards.</td></tr>';
      toast("Error loading gift cards", false);
    }
  }

  async function redeem(id, btn){
    if(!confirm("Mark this gift card as redeemed?")) return;
    try{
      btn.disabled = true;
      const resp = await fetch("/api/admin/giftcards/"+id+"/redeem",{
        method:"POST",
        headers:headers()
      });
      if(resp.status===401){
        toast("Unauthorized — check your key", false);
        btn.disabled = false;
        return;
      }
      if(!resp.ok){
        toast("Failed to update card", false);
        btn.disabled = false;
        return;
      }
      toast("Gift card marked as redeemed ✓", true);
      loadGiftCards();
    }catch(e){
      console.error(e);
      toast("Error updating card", false);
      btn.disabled = false;
    }
  }

  loadGiftCards();
})();
</script>
</body></html>`);
});


// ----------------- Success page -----------------
app.get("/booking-success", async (req, res) => {
  // Only private-event Checkout sessions receive this flag. Pop-up tickets and
  // gift-card purchasers keep their existing success experience.
  const isBalanceSuccess = req.query.balance === "1";
  const consultationButton = req.query.consultation === "1" && CONSULTATION_BOOKING_URL
    ? `<div class="consultation">
         <a class="cta" href="${CONSULTATION_BOOKING_URL}" target="_blank" rel="noopener">Schedule your consultation</a>
         <p class="consultation-note">Google Meet is the default. Prefer a phone call? Reply to your confirmation email after scheduling.</p>
       </div>`
    : "";
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Robots-Tag", "noindex, nofollow, noarchive");
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.end(`<!doctype html>
<html lang="en"><head>
<meta charset="utf-8"/><meta name="viewport" content="width=device-width, initial-scale=1"/>
<title>${isBalanceSuccess ? "Balance Paid" : "You're Booked!"}</title>
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;600;800&display=swap" rel="stylesheet">
<style>
  :root{--ink:#1f2937;--mut:#6b7280;--btn:#7B8B74;--bg:#fafaf7;}
  body{font-family:Inter,ui-sans-serif;background:var(--bg);color:var(--ink);margin:0}
  .wrap{max-width:720px;margin:0 auto;padding:88px 20px;text-align:center}
  h1{font-size:34px;margin:0 0 10px}
  p{margin:8px 0;color:var(--mut)}
  .consultation{margin-top:32px}
  .cta{display:inline-block;background:#7B8B74;color:#fff;padding:14px 24px;border-radius:0;font-weight:700;text-decoration:none}
  .consultation-note{max-width:520px;margin:14px auto 0;font-size:13px;line-height:1.55}
</style></head>
<body>
<div class="wrap">
  <h1>${isBalanceSuccess ? "Your balance is paid in full. ✓" : "Your booking is confirmed. 🎉"}</h1>
  <p>${isBalanceSuccess ? "Thank you. We’ve emailed your payment confirmation and receipt link." : "We’ve emailed your confirmation and next steps."}</p>
  ${isBalanceSuccess ? "" : consultationButton}
</div>
<script src="https://cdn.jsdelivr.net/npm/canvas-confetti@1.6.0/dist/confetti.browser.min.js"></script>
<script>
  confetti({ particleCount: 120, spread: 70, origin: { y: 0.6 } });
  const end = Date.now() + 800;
  (function frame(){ confetti({particleCount:3, spread:70, origin:{y:0.6}}); if(Date.now()<end) requestAnimationFrame(frame); })();
</script>
</body></html>`);
});

// ======================================================
// =============== POP-UP EVENTS MODULE ==================
// ======================================================
const __filename = fileURLToPath(import.meta.url);
const __dirname  = path.dirname(__filename);
const eventsFile = path.join(__dirname, "events.json");

function loadEvents() {
  try {
    const raw = fs.readFileSync(eventsFile, "utf8");
    return JSON.parse(raw);
  } catch {
    return [];
  }
}
function saveEvents(events) {
  fs.writeFileSync(eventsFile, JSON.stringify(events, null, 2));
}

// --------- API: Get All Events (for frontend display)
app.get("/api/events", async (_req, res) => {
  try {
    const events = loadEvents();
    res.json(events.filter(e => e.visible !== false));
  } catch (err) {
    console.error("Error loading events:", err);
    res.status(500).json({ error: "Unable to load events." });
  }
});

// --------- API: Create Stripe Checkout for a specific event
app.post("/api/events/:id/book", checkoutLimiter, async (req, res) => {
  try {
    const { id } = req.params;
    const events = loadEvents();
    const ev = events.find(e => e.id === id);
    if (!ev) return res.status(404).json({ error: "Event not found." });
    if (ev.sold >= ev.capacity) {
      return res.status(400).json({ error: "Event is sold out." });
    }

    const qty = Math.min(Number(req.body.quantity || 1), ev.capacity - ev.sold);

    const session = await stripe.checkout.sessions.create({
      mode: "payment",
      payment_method_types: ["card"],
      phone_number_collection: { enabled: true },
      billing_address_collection: "auto",
      allow_promotion_codes: true,

      // Stripe will charge for exactly the quantity chosen on your site
      line_items: [{
        quantity: qty,
        price_data: {
          currency: "usd",
          unit_amount: Number(ev.price || 11500), // cents
          product_data: {
            name: ev.title || "Pop-Up Class",
            description: `${(ev.dateISO || "").slice(0,10)} • ${ev.location || "Brooklyn, NY"}`
          }
        }
      }],

      // After payment, send them to your success page
      success_url: `${process.env.SITE_URL}/booking-success?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url:  `${process.env.SITE_URL}/popup#cancel`,

      // Custom questions that will appear on Checkout
      custom_fields: [
        {
          key: "dietary",
          label: { type: "custom", custom: "Dietary Restrictions or Allergies" },
          type: "text",
          text: { maximum_length: 255 },
          optional: true
        },
        {
          key: "guest_names",
          label: { type: "custom", custom: "Guests Name(s)" },
          type: "text",
          text: { maximum_length: 255 },
          optional: true
        },
        {
          key: "referral",
          label: { type: "custom", custom: "How Did You Hear About Us?" },
          type: "text",
          text: { maximum_length: 200 },
          optional: true
        }
      ],

      // Used by the webhook to record and reconcile
      metadata: {
        event_id: id,
        quantity: String(qty),
        event_date: (ev.dateISO || "").slice(0, 10), // "YYYY-MM-DD"
        event_title: ev.title || "Pop-Up Class",
        event_price_cents: String(ev.price || 0)
      }
    });

    res.json({ url: session.url });
  } catch (err) {
    console.error("Error creating event checkout:", err);
    res.status(500).json({ error: "Unable to create checkout session." });
  }
});

// --------- API: Admin — adjust sold seats (+/-)
// Use with x-admin-key header. Example to add one seat back:
// curl -X POST https://<your-host>/api/admin/events/brooklyn-nov14/adjust-sold \
//   -H 'Content-Type: application/json' -H 'x-admin-key: YOUR_ADMIN_KEY' -d '{"delta":1}'
app.post("/api/admin/events/:id/adjust-sold", requireAdmin, (req, res) => {
  try {
    const { id } = req.params;
    const delta   = Number(req.body?.delta || 0);
    if (!Number.isFinite(delta) || delta === 0) {
      return res.status(400).json({ error: "Provide non-zero numeric 'delta'." });
    }
    const events = loadEvents();
    const ev = events.find(e => e.id === id);
    if (!ev) return res.status(404).json({ error: "Event not found." });

    const cap  = Number(ev.capacity || 0);
    const oldS = Number(ev.sold || 0);
    const next = Math.max(0, Math.min(cap, oldS + delta));
    ev.sold = next;
    saveEvents(events);

    res.json({ ok: true, sold: ev.sold, capacity: cap });
  } catch (e) {
    console.error("adjust-sold error:", e);
    res.status(500).json({ error: "Unable to adjust seats." });
  }
});

// ======================================================
// =============== END POP-UP EVENTS MODULE ==============
// ======================================================


// ----------------- Start server -----------------
// GIFT CARD CHECKOUT
app.post("/api/giftcards/create-checkout", checkoutLimiter, express.json(), async (req, res) => {
  try {
    const { amount, basket = false, buyer_name, buyer_email, recipient_name, recipient_email, message = "", deliver_on } = req.body;
    if (amount < 1 || !buyer_name || !buyer_email || !recipient_name || !recipient_email) return res.status(400).json({error: "Invalid"});

    const amountCents = Math.round(amount * 100);
    const basketCents = basket ? 12500 : 0;

    const session = await stripe.checkout.sessions.create({
      mode: "payment",
      payment_method_types: ["card"],
      line_items: [
        { price_data: { currency: "usd", product_data: { name: `Gift Card – $${amount}` }, unit_amount: amountCents }, quantity: 1 },
        ...(basket ? [{ price_data: { currency: "usd", product_data: { name: "Gift Basket (+$125)" }, unit_amount: 12500 }, quantity: 1 }] : [])
      ],
      success_url: `${process.env.SITE_URL}/gift-card-success?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${process.env.SITE_URL}/gift-cards`,
      customer_email: buyer_email,
      metadata: {
        type: "gift_card",
        amount_cents: amountCents,
        with_basket: String(basket),
        buyer_name, buyer_email, recipient_name, recipient_email,
        message, deliver_on: deliver_on || ""
      }
    });
    res.json({ url: session.url });
  } catch (e) {
    console.error(e);
    res.status(500).json({error: "Failed"});
  }
});

// GIFT CARD SUCCESS PAGE
app.get("/gift-card-success", (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Robots-Tag", "noindex, nofollow, noarchive");
  res.send(`<!doctype html><html><head><title>Gift Card - Thank You!</title>
  <style>body{font-family:system-ui;background:#000;color:#fff;text-align:center;padding:80px;line-height:1.6}
  h1{font-size:42px;margin:0 0 16px}a{color:#bfa87c;text-decoration:none;font-weight:600}</style></head><body>
  <h1>Thank You! 🎁</h1>
  <p>Your gift card purchase is complete.</p>
  <p>You’ll receive a confirmation email shortly.</p>
  <p>Your digital gift card has been emailed to you.</p>
<p>The recipient will receive their gift card shortly.</p>
  <br><a href="/">← Back Home</a>
  <script src="https://cdn.jsdelivr.net/npm/canvas-confetti@1.6.0/dist/confetti.browser.min.js"></script>
  <script>confetti({particleCount:180,spread:70,origin:{y:0.6}});</script>
  </body></html>`);
});

if (process.env.NODE_ENV !== "test") {
  app.listen(port, () => {
    console.log(`Chef booking server listening on ${port}`);
  });
}

export { app };
