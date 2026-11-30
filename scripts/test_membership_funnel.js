/**
 * The membership funnel (2026-12): the session-linked event log, the verdict
 * that decides what a NEW PAID MEMBERSHIP is, and the report built on them.
 *
 * Real routes (track, Stripe checkout, Stripe webhook) on an in-memory
 * database, a fake Stripe and a recording Meta sender. Proves:
 *  - browser events are allowlisted, deduplicated, device-classified, and
 *    nothing personal or unknown is stored; staff and non-production are test;
 *  - a checkout carries the funnel session to Stripe and records checkout_started;
 *  - the webhook's verdict: only a live, paid, customer, first membership is
 *    new_paid, recorded once however often Stripe delivers it, and only that
 *    reaches Meta and the confirmation page's proof;
 *  - a paid checkout that adopts a complimentary record is no longer complimentary;
 *  - the report counts cohort steps by session, keeps unknown attribution,
 *    and leaves test rows out.
 */
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "test-secret-membership-funnel";
process.env.STRIPE_SECRET_KEY = "sk_test_fake_for_unit_tests";
process.env.STRIPE_WEBHOOK_SECRET = "whsec_test_membership_funnel";
process.env.CLIENT_URL = "https://www.profixter.com";
process.env.SMS_ENABLED = "false";
process.env.MAIL_ADMIN = "owner@example.test";
process.env.S3_BUCKET = "test-bucket";

const assert = require("assert");
const express = require("express");
const jwt = require("jsonwebtoken");
const mongoose = require("mongoose");

function stub(modulePath, exports) {
  const resolved = require.resolve(modulePath);
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports };
}
const sentEmails = [];
const realMail = require("../utils/emailService");
stub("../utils/emailService", {
  ...realMail,
  async sendTx(templateKey, to) {
    sentEmails.push({ templateKey, to });
    return { messageId: `fake-${sentEmails.length}` };
  },
  async sendRaw({ to, logContext = {} }) {
    sentEmails.push({ templateKey: logContext.templateKey || "raw", to });
    return { messageId: `fake-${sentEmails.length}` };
  },
});
const metaSent = [];
const realMeta = require("../utils/metaCapi");
stub("../utils/metaCapi", { ...realMeta, async send(event) { metaSent.push(event); return { ok: true }; } });

const { MongoMemoryServer } = require("mongodb-memory-server");
const subsModule = require("../utils/subscriptionManagement");
const User = require("../models/User");
const Subscription = require("../models/Subscription");
const FunnelEvent = require("../models/FunnelEvent");
const StripeWebhookEvent = require("../models/StripeWebhookEvent");
const webhook = require("../routes/webhook");
const { browserEventDocs, deviceFromUserAgent, sourceOf, cleanLanding, recordServerEvent, insertEvents } = require("../utils/analytics/funnelEvents");
const { classifyMembershipCheckout, countsAsConversion } = require("../utils/analytics/membershipConversion");
const { buildMembershipFunnelReport } = require("../utils/analytics/membershipFunnelReport");

const stripe = subsModule.stripe;
let passed = 0;
let failed = 0;
async function check(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`PASS  ${name}`);
  } catch (error) {
    failed++;
    console.log(`FAIL  ${name}\n      ${error.stack?.split("\n").slice(0, 3).join("\n      ")}`);
  }
}

/* ------------------------------ fake Stripe ------------------------------ */
const T = (iso) => Math.floor(Date.parse(iso) / 1000);
const PRICE = "price_1RUdq2Bw0RtvSZjMnnI6uRgn";
const fake = { subs: new Map(), sessions: new Map(), created: [] };
function listResult(items) {
  const promise = Promise.resolve({ object: "list", data: items, has_more: false });
  promise[Symbol.asyncIterator] = async function* iterate() {
    for (const item of items) yield item;
  };
  return promise;
}
function makeSub({ id, customer, addressId, userId, plan = "basic", metadata = {} }) {
  const sub = {
    id,
    object: "subscription",
    customer,
    status: "active",
    created: T("2026-12-01T15:00:00Z"),
    start_date: T("2026-12-01T15:00:00Z"),
    current_period_start: T("2026-12-01T15:00:00Z"),
    current_period_end: T("2027-01-01T15:00:00Z"),
    cancel_at_period_end: false,
    canceled_at: null,
    ended_at: null,
    latest_invoice: null,
    schedule: null,
    metadata: { addressId: String(addressId), userId, plan, billingCycle: "monthly", ...metadata },
    items: { data: [{ id: `si_${id}`, price: { id: PRICE, unit_amount: 14900, recurring: { interval: "month" } }, current_period_start: T("2026-12-01T15:00:00Z"), current_period_end: T("2027-01-01T15:00:00Z") }] },
  };
  fake.subs.set(id, sub);
  return sub;
}
stripe.subscriptions.retrieve = async (id) => {
  const sub = fake.subs.get(id);
  if (!sub) throw Object.assign(new Error(`No such subscription: ${id}`), { code: "resource_missing" });
  return JSON.parse(JSON.stringify(sub));
};
stripe.subscriptions.list = (params = {}) => listResult([...fake.subs.values()].filter((s) => !params.customer || s.customer === params.customer).map((s) => JSON.parse(JSON.stringify(s))));
stripe.customers.retrieve = async (id) => ({ id, object: "customer", email: null });
stripe.customers.list = async () => ({ data: [] });
stripe.invoices.retrieve = async (id) => ({ id, status: "paid" });
stripe.checkout.sessions.list = async () => ({ data: [] });
stripe.checkout.sessions.retrieve = async (id) => ({ ...fake.sessions.get(id) });
stripe.checkout.sessions.expire = async (id) => fake.sessions.get(id);
stripe.checkout.sessions.create = async (config) => {
  const id = `cs_test_funnel${String(fake.created.length + 1).padStart(10, "0")}`;
  const session = { id, status: "open", mode: "subscription", livemode: false, customer: config.customer || null, metadata: config.metadata, url: `https://checkout.stripe.test/${id}`, config };
  fake.sessions.set(id, session);
  fake.created.push(session);
  return session;
};

/* ------------------------------- helpers -------------------------------- */
let server;
let baseUrl;
let seq = 0;
async function makeCustomer({ role = "customer" } = {}) {
  seq += 1;
  return User.create({
    userId: `7310${seq}${Date.now() % 10000}`,
    name: "Dana Reyes",
    email: `dana${seq}@example.test`,
    phone: `+1631555${String(1200 + seq).padStart(4, "0")}`,
    role,
    stripeCustomerId: `cus_funnel_${seq}`,
    addresses: [{ label: "Primary", line1: `${10 + seq} Wellwood Ave`, city: "Lindenhurst", state: "NY", zip: "11757", county: "Suffolk" }],
  });
}
let eventSeq = 0;
async function deliver(type, object, id = `evt_funnel_${++eventSeq}`) {
  const payload = JSON.stringify({ id, object: "event", type, data: { object } });
  const header = stripe.webhooks.generateTestHeaderString({ payload, secret: process.env.STRIPE_WEBHOOK_SECRET });
  const res = await fetch(`${baseUrl}/api/stripe/webhook`, { method: "POST", headers: { "content-type": "application/json", "stripe-signature": header }, body: payload });
  return res.status;
}
async function call(method, path, body, { user, headers = {} } = {}) {
  const h = { "content-type": "application/json", ...headers };
  if (user) h.authorization = `Bearer ${jwt.sign({ id: String(user._id) }, process.env.JWT_SECRET)}`;
  const res = await fetch(`${baseUrl}${path}`, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}
function completedSession({ id, user, sub, plan = "basic", pfSid, livemode = true, paid = 14900, extra = {} }) {
  const s = {
    id,
    object: "checkout.session",
    mode: "subscription",
    status: "complete",
    payment_status: paid > 0 ? "paid" : "no_payment_required",
    livemode,
    subscription: sub.id,
    customer: user.stripeCustomerId,
    client_reference_id: String(user.addresses[0]._id),
    amount_subtotal: paid,
    amount_total: Math.round(paid * 1.08625),
    total_details: { amount_discount: 0 },
    metadata: { userId: user.userId, addressId: String(user.addresses[0]._id), plan, billingCycle: "monthly", ...(pfSid ? { pf_sid: pfSid, pf_hv: "membership-2026-12" } : {}), ...extra },
  };
  fake.sessions.set(id, s);
  return s;
}
const SID = (n) => `s_${String(n).padStart(32, "a")}`;
const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1";
const WINDOWS = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";

async function main() {
  const mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  await Promise.all([StripeWebhookEvent.init(), Subscription.init(), FunnelEvent.init()]);

  const app = express();
  app.post("/api/stripe/webhook", express.raw({ type: "application/json" }), webhook);
  app.use(express.json());
  app.use("/api/stripe/checkout", require("../routes/stripe"));
  app.use("/api/track", require("../routes/track"));
  await new Promise((resolve) => {
    server = app.listen(0, () => {
      baseUrl = `http://127.0.0.1:${server.address().port}`;
      resolve();
    });
  });

  try {
    console.log("\nBrowser events: allowlist, privacy, device, source");
    await check("only known events with valid fields are kept; a plan_selected needs a plan, an error needs a listed code", async () => {
      const docs = browserEventDocs(
        {
          sid: SID(1),
          vid: "v_abcdefabcdefabcdef",
          hv: "membership-2026-12",
          landing: { route: "/?utm_source=ig&fbclid=x", referrer: "l.instagram.com", utmSource: "ig", utmMedium: "paid", utmCampaign: "52606450943827", fbclid: true },
          events: [
            { name: "home_view" },
            { name: "plan_selected" },
            { name: "plan_selected", plan: "plus", cycle: "monthly" },
            { name: "recoverable_error", code: "not_a_code", eid: "e_1234567890ab" },
            { name: "recoverable_error", code: "slot_taken" },
            { name: "recoverable_error", code: "hold_expired", eid: "e_1234567890ab" },
            { name: "steal_everything" },
            { name: "details_completed", note: "fix my faucet at 12 Main St", email: "x@y.z" },
          ],
        },
        { userAgent: IPHONE }
      );
      assert.deepStrictEqual(docs.map((d) => d.name), ["home_view", "plan_selected", "recoverable_error", "details_completed"]);
      assert.strictEqual(docs[1].plan, "plus");
      assert.strictEqual(docs[2].code, "hold_expired");
      for (const d of docs) {
        assert.strictEqual(d.device, "mobile");
        assert.strictEqual(d.source, "meta_instagram");
        assert.strictEqual(d.landingRoute, "/", "the landing route keeps no query string");
        assert.strictEqual(d.referrerHost, "l.instagram.com");
        assert.strictEqual(d.hasFbclid, true);
        assert.ok(!JSON.stringify(d).includes("faucet") && !JSON.stringify(d).includes("@y.z"), "nothing typed is stored");
      }
    });
    await check("bad session ids and bots are dropped entirely", async () => {
      assert.strictEqual(browserEventDocs({ sid: "short", events: [{ name: "home_view" }] }, { userAgent: IPHONE }).length, 0);
      assert.strictEqual(browserEventDocs({ sid: SID(2), events: [{ name: "home_view" }] }, { userAgent: "Googlebot/2.1" }).length, 0);
    });
    await check("device categories come from the user agent (an iPad that says Mac is a tablet)", async () => {
      assert.strictEqual(deviceFromUserAgent(IPHONE), "mobile");
      assert.strictEqual(deviceFromUserAgent(WINDOWS), "desktop");
      assert.strictEqual(deviceFromUserAgent("Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X)"), "tablet");
      assert.strictEqual(deviceFromUserAgent("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Safari", { touch: true }), "tablet");
      assert.strictEqual(deviceFromUserAgent("Mozilla/5.0 (Linux; Android 14; SM-X200) Chrome/131 Safari"), "tablet");
      assert.strictEqual(deviceFromUserAgent(""), "unknown");
    });
    await check("sources: Google organic referrer, ChatGPT Ads, direct and a private token page", async () => {
      assert.strictEqual(sourceOf(cleanLanding({ route: "/", referrer: "www.google.com" })), "google_organic");
      assert.strictEqual(sourceOf(cleanLanding({ route: "/book/free", utmSource: "chatgpt", utmMedium: "paid" })), "chatgpt_ads");
      assert.strictEqual(sourceOf(cleanLanding({ route: "/" })), "direct");
      assert.strictEqual(sourceOf(cleanLanding({ route: "/", referrer: "www.profixter.com" })), "direct", "our own pages are no referrer");
      assert.strictEqual(cleanLanding({ route: "/visit/abcdefghijklmnopqrstuvwxyz0123" }).landingRoute, "/visit/:token");
    });

    console.log("\nPOST /api/track/event");
    await check("once-per-session milestones are stored once; errors with their own ids are each kept", async () => {
      const body = { sid: SID(3), vid: "v_abcdefabcdefabcdef", events: [{ name: "home_view" }, { name: "plans_shown" }] };
      assert.strictEqual((await call("POST", "/api/track/event", body, { headers: { "user-agent": WINDOWS } })).status, 204);
      await call("POST", "/api/track/event", body, { headers: { "user-agent": WINDOWS } });
      await call("POST", "/api/track/event", { sid: SID(3), events: [{ name: "recoverable_error", code: "no_availability", eid: "e_aaaaaaaaaaaa" }, { name: "recoverable_error", code: "no_availability", eid: "e_bbbbbbbbbbbb" }] }, { headers: { "user-agent": WINDOWS } });
      const rows = await FunnelEvent.find({ sid: SID(3) }).lean();
      assert.deepStrictEqual(rows.map((r) => r.name).sort(), ["home_view", "plans_shown", "recoverable_error", "recoverable_error"]);
      assert.ok(rows.every((r) => r.device === "desktop"));
      assert.ok(rows.every((r) => r.test && r.testReason === "non_production"), "a non-production backend marks everything as test");
    });
    await check("a signed-in staff account is test activity", async () => {
      process.env.NODE_ENV = "production";
      try {
        const staff = await makeCustomer({ role: "employee" });
        await call("POST", "/api/track/event", { sid: SID(4), events: [{ name: "home_view" }] }, { user: staff, headers: { "user-agent": WINDOWS, origin: "https://www.profixter.com" } });
        await call("POST", "/api/track/event", { sid: SID(5), events: [{ name: "home_view" }] }, { headers: { "user-agent": WINDOWS, origin: "https://preview.vercel.app" } });
        await call("POST", "/api/track/event", { sid: SID(6), events: [{ name: "home_view" }] }, { headers: { "user-agent": WINDOWS, origin: "https://www.profixter.com" } });
        const staffRow = await FunnelEvent.findOne({ sid: SID(4) }).lean();
        assert.strictEqual(staffRow.testReason, "staff");
        assert.strictEqual(await FunnelEvent.countDocuments({ sid: SID(5) }), 0, "an off-site page in production is ignored");
        const real = await FunnelEvent.findOne({ sid: SID(6) }).lean();
        assert.strictEqual(real.test, false, "the live site from a customer is real");
      } finally {
        process.env.NODE_ENV = "test";
      }
    });

    console.log("\nCheckout and the webhook's verdict");
    const buyer = await makeCustomer();
    const buyerSid = SID(10);
    await insertEvents(browserEventDocs({ sid: buyerSid, vid: "v_buyerbuyerbuyer01", hv: "membership-2026-12", landing: { route: "/", referrer: "www.google.com" }, events: [{ name: "home_view" }, { name: "plans_shown" }, { name: "plan_selected", plan: "basic", cycle: "monthly" }] }, { userAgent: IPHONE }));
    await FunnelEvent.updateMany({ sid: buyerSid }, { $set: { test: false, testReason: null } });
    await check("a checkout from /join carries the funnel session to Stripe, returns to /join and records checkout_started once", async () => {
      const r = await call("POST", "/api/stripe/checkout/create-checkout-session", { plan: "basic", billingCycle: "monthly", addressId: String(buyer.addresses[0]._id), returnTo: "join", funnel: { sid: buyerSid, vid: "v_buyerbuyerbuyer01", hv: "membership-2026-12" } }, { user: buyer });
      assert.strictEqual(r.status, 200, JSON.stringify(r.body));
      const session = fake.created[fake.created.length - 1];
      assert.strictEqual(session.metadata.pf_sid, buyerSid);
      assert.strictEqual(session.config.subscription_data.metadata.pf_sid, buyerSid, "the subscription carries it too (declined first invoice)");
      assert.strictEqual(session.config.success_url, "https://www.profixter.com/confirmationpage?session_id={CHECKOUT_SESSION_ID}&next=join");
      assert.strictEqual(session.config.cancel_url, "https://www.profixter.com/join?step=review&canceled=1");
      const started = await FunnelEvent.find({ name: "checkout_started", checkoutSessionId: session.id }).lean();
      assert.strictEqual(started.length, 1);
      assert.strictEqual(started[0].sid, buyerSid);
      assert.strictEqual(started[0].source, "google_organic", "the server event reports under the session's own source");
      assert.strictEqual(started[0].device, "mobile");
    });
    await check("a first live paid membership is new_paid: stored once, one Meta Subscribe, proof answers", async () => {
      const sub = makeSub({ id: "sub_funnel_new", customer: buyer.stripeCustomerId, addressId: buyer.addresses[0]._id, userId: buyer.userId });
      const sessionId = fake.created[fake.created.length - 1].id;
      const session = completedSession({ id: sessionId, user: buyer, sub, pfSid: buyerSid });
      const before = metaSent.filter((e) => e.eventName === "Subscribe").length;
      assert.strictEqual(await deliver("checkout.session.completed", session), 200);
      assert.strictEqual(await deliver("checkout.session.completed", session), 200, "a second delivery (new event id)");
      const paid = await FunnelEvent.find({ name: "membership_paid", checkoutSessionId: sessionId }).lean();
      assert.strictEqual(paid.length, 1, "one milestone however often Stripe delivers");
      assert.strictEqual(paid[0].kind, "new_paid");
      assert.strictEqual(paid[0].sid, buyerSid);
      assert.strictEqual(paid[0].amountCents, 14900);
      assert.strictEqual(paid[0].test, false);
      const s = await Subscription.findOne({ stripeSubscriptionId: "sub_funnel_new" }).lean();
      assert.strictEqual(s.acquisition.kind, "new_paid");
      assert.strictEqual(s.acquisition.funnelSessionId, buyerSid);
      assert.strictEqual(metaSent.filter((e) => e.eventName === "Subscribe").length - before, 1, "exactly one Subscribe");
      const proof = await call("GET", `/api/track/last-purchase-by-session?session_id=${sessionId}`);
      assert.strictEqual(proof.status, 200);
      assert.ok(countsAsConversion(s));
    });
    await check("a customer who already had a paid membership is returning: recorded, never a conversion", async () => {
      const again = await makeCustomer();
      await Subscription.create({ user: again._id, userId: again.userId, subscriptionType: "basic", addressId: again.addresses[0]._id, stripeSubscriptionId: "sub_old_paid", status: "canceled", planPrice: 149, paymentMethod: "card", startDate: new Date("2026-03-01"), latestPaymentDate: new Date("2026-05-01"), nextPaymentDate: new Date("2026-06-01"), createdAt: new Date("2026-03-01") });
      const sub = makeSub({ id: "sub_funnel_returning", customer: again.stripeCustomerId, addressId: again.addresses[0]._id, userId: again.userId });
      const session = completedSession({ id: "cs_test_returning00000001", user: again, sub, pfSid: SID(11) });
      const before = metaSent.filter((e) => e.eventName === "Subscribe").length;
      await deliver("checkout.session.completed", session);
      const row = await FunnelEvent.findOne({ name: "membership_paid", checkoutSessionId: session.id }).lean();
      assert.strictEqual(row.kind, "returning");
      assert.strictEqual(metaSent.filter((e) => e.eventName === "Subscribe").length, before, "no Subscribe");
      assert.strictEqual((await call("GET", `/api/track/last-purchase-by-session?session_id=${session.id}`)).status, 404, "no browser Subscribe either");
    });
    await check("a Stripe test-mode payment is test: flagged and kept out of Meta", async () => {
      const t = await makeCustomer();
      const sub = makeSub({ id: "sub_funnel_testmode", customer: t.stripeCustomerId, addressId: t.addresses[0]._id, userId: t.userId });
      const session = completedSession({ id: "cs_test_testmode000000001", user: t, sub, livemode: false });
      const before = metaSent.filter((e) => e.eventName === "Subscribe").length;
      await deliver("checkout.session.completed", session);
      const row = await FunnelEvent.findOne({ name: "membership_paid", checkoutSessionId: session.id }).lean();
      assert.deepStrictEqual([row.kind, row.test, row.sid], ["test", true, null]);
      assert.strictEqual(metaSent.filter((e) => e.eventName === "Subscribe").length, before);
    });
    await check("a paid checkout that adopts a complimentary record is paid, not complimentary, and still a first payment", async () => {
      const c = await makeCustomer();
      await Subscription.create({ user: c._id, userId: c.userId, subscriptionType: "basic", addressId: c.addresses[0]._id, status: "active", accessStatus: "active", planPrice: 0, paymentMethod: "complimentary", startDate: new Date("2026-11-01"), latestPaymentDate: new Date("2026-11-01"), nextPaymentDate: new Date("2027-11-01"), complimentary: { reason: "Thank-you", grantedByName: "Owner", grantedAt: new Date() } });
      const sub = makeSub({ id: "sub_funnel_comp", customer: c.stripeCustomerId, addressId: c.addresses[0]._id, userId: c.userId });
      const session = completedSession({ id: "cs_test_compadopt00000001", user: c, sub, pfSid: SID(12) });
      await deliver("checkout.session.completed", session);
      const rows = await Subscription.find({ user: c._id }).lean();
      assert.strictEqual(rows.length, 1, "the comp record was adopted, not duplicated");
      assert.strictEqual(rows[0].paymentMethod, "card");
      assert.strictEqual(rows[0].complimentary.grantedAt, null, "the grant no longer labels a paid membership");
      assert.strictEqual(rows[0].acquisition.kind, "new_paid");
    });
    await check("the verdict's other kinds: staff sale, unpaid trial, $0 charge, staff account", async () => {
      const u = await makeCustomer();
      const base = { id: "cs_x", livemode: true, payment_status: "paid", amount_subtotal: 14900, total_details: { amount_discount: 0 }, metadata: {} };
      const sub = { _id: new mongoose.Types.ObjectId(), createdAt: new Date() };
      assert.strictEqual((await classifyMembershipCheckout({ session: { ...base, metadata: { adminInitiated: "1" } }, user: u, subscription: sub })).kind, "staff_sale");
      assert.strictEqual((await classifyMembershipCheckout({ session: { ...base, payment_status: "no_payment_required" }, user: u, subscription: sub })).kind, "unpaid");
      assert.strictEqual((await classifyMembershipCheckout({ session: { ...base, amount_subtotal: 14900, total_details: { amount_discount: 14900 } }, user: u, subscription: sub })).kind, "zero_charge");
      assert.strictEqual((await classifyMembershipCheckout({ session: base, user: { ...u.toObject(), role: "employee" }, subscription: sub })).kind, "staff_account");
      assert.strictEqual((await classifyMembershipCheckout({ session: base, user: u, subscription: sub })).kind, "new_paid");
    });
    await check("first_visit_confirmed joins the session through the checkout it was paid by", async () => {
      const sessionId = fake.created[0].id;
      await recordServerEvent({ name: "first_visit_confirmed", checkoutSessionId: sessionId, plan: "basic", cycle: "monthly", dedupeKey: "first_visit_confirmed|draft1" });
      await recordServerEvent({ name: "first_visit_confirmed", checkoutSessionId: sessionId, plan: "basic", cycle: "monthly", dedupeKey: "first_visit_confirmed|draft1" });
      const rows = await FunnelEvent.find({ name: "first_visit_confirmed" }).lean();
      assert.strictEqual(rows.length, 1);
      assert.strictEqual(rows[0].sid, buyerSid);
    });

    console.log("\nThe report");
    await check("cohort rates follow the same sessions; unknown attribution is counted; test rows are left out", async () => {
      const now = new Date("2026-12-09T15:00:00Z");
      const day = new Date("2026-12-05T17:00:00Z");
      await FunnelEvent.deleteMany({});
      const mk = (sid, name, extra = {}) => ({ at: day, name, origin: "browser", sid, vid: `v_${sid}`.slice(0, 40), source: "google_organic", device: "mobile", test: false, expiresAt: new Date("2028-01-01"), dedupeKey: `${sid}|${name}|${extra.plan || ""}|${extra.kind || ""}`, ...extra });
      const rows = [];
      for (let i = 0; i < 10; i++) rows.push(mk(SID(100 + i), "home_view"));
      for (let i = 0; i < 6; i++) rows.push(mk(SID(100 + i), "plans_shown"));
      for (let i = 0; i < 3; i++) rows.push(mk(SID(100 + i), "plan_selected", { plan: "plus", cycle: "monthly" }));
      rows.push(mk(SID(100), "checkout_started", { origin: "server", checkoutSessionId: "cs_a" }));
      rows.push(mk(SID(100), "membership_paid", { origin: "server", kind: "new_paid", plan: "plus", cycle: "monthly", checkoutSessionId: "cs_a" }));
      // A paid membership with no session (opened elsewhere): counted, attribution unknown.
      rows.push({ ...mk(null, "membership_paid", { origin: "server", kind: "new_paid", plan: "basic", cycle: "monthly", checkoutSessionId: "cs_b" }), sid: null, source: null, device: "unknown", dedupeKey: "membership_paid|cs_b" });
      rows.push(mk(SID(200), "membership_paid", { origin: "server", kind: "returning", checkoutSessionId: "cs_c" }));
      // A session that started on another page is not in the homepage cohort.
      rows.push({ ...mk(SID(300), "plan_selected", { plan: "basic", cycle: "monthly" }), at: new Date(day.getTime() - 60000) });
      rows.push(mk(SID(300), "home_view"));
      rows.push({ ...mk(SID(400), "home_view"), test: true, testReason: "client_flag" });
      await FunnelEvent.insertMany(rows);
      const r = await buildMembershipFunnelReport({ days: 7, now });
      assert.strictEqual(r.window.from, "2026-12-02");
      assert.strictEqual(r.window.to, "2026-12-08");
      assert.strictEqual(r.totals.homepageSessions, 11, "test session left out");
      assert.strictEqual(r.totals.newPaid, 2);
      assert.strictEqual(r.totals.newPaidUnattributed, 1);
      assert.deepStrictEqual(r.otherMembershipPayments, { returning: 1 });
      assert.strictEqual(r.excludedTestEvents, 1);
      const cohort = Object.fromEntries(r.cohort.map((c) => [c.step, c]));
      assert.strictEqual(cohort.home_view.sessions, 10, "the session that began on another page is not in the cohort");
      assert.strictEqual(cohort.plans_shown.sessions, 6);
      assert.strictEqual(cohort.plans_shown.ofPrevious, 60);
      assert.strictEqual(cohort.plan_selected.ofPrevious, 50);
      assert.strictEqual(cohort.membership_paid.sessions, 1, "only the linked paid membership is in the cohort");
      const unknown = r.bySource.find((b) => b.key === "unknown");
      assert.strictEqual(unknown?.newPaid, 1, "the unattributed purchase shows as unknown, not dropped");
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await mongoose.disconnect();
    await mongo.stop();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
