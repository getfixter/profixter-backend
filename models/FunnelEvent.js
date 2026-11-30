const mongoose = require("mongoose");

/**
 * One step of the membership funnel, as it happened (2026-12, the membership
 * homepage). Unlike FunnelStep (one count per browser, step and day), every
 * row here is a single event, so a report can follow the same pseudonymous
 * session from the homepage to the server-verified first payment and ask
 * "of the sessions that saw the plans, how many chose one?".
 *
 * WHAT IS STORED. Only what the funnel needs: the event, when, a random
 * session id (sid, rotated after 30 minutes idle) and browser id (vid, the
 * site's existing anonymous pf_vid), the page and homepage version, the
 * external referrer's HOST, the campaign tags on the landing URL, whether a
 * click id was present (never the id), a device category derived from the
 * user agent (the agent itself is not kept), and the plan / error code an
 * event is about. Never a name, email, phone, address, job description,
 * IP address or Stripe customer.
 *
 * SERVER EVENTS (origin "server") are written by the backend from records it
 * trusts: checkout_started when Stripe returned a page, membership_paid when
 * the webhook verified a first payment (with its verdict in `kind`), and
 * first_visit_confirmed when the paid visit was booked. They carry the
 * session id the browser handed to the checkout, so they join the browser's
 * own events. A paid membership with no session id is still recorded, with
 * sid null, and reported as unknown attribution - never dropped.
 *
 * TEST ACTIVITY is kept (so a test run can be checked) but flagged, and every
 * report filters it out: an automated browser, a non-production page, a
 * Stripe test-mode payment or a staff account.
 *
 * ONCE. `dedupeKey` is unique: a browser retry, a second tab of the same
 * session or a webhook delivered twice cannot write a milestone twice.
 */
const EVENTS = [
  // browser
  "home_view",
  "plans_shown",
  "plan_selected",
  "calendar_opened",
  "time_chosen",
  "visit_continue",
  "details_started",
  "details_completed",
  "account_step",
  "account_ready",
  "review_shown",
  "checkout_canceled",
  "recoverable_error",
  // server
  "checkout_started",
  "membership_paid",
  "first_visit_confirmed",
  "first_visit_failed",
  "checkout_expired",
  "payment_failed",
];

const funnelEventSchema = new mongoose.Schema(
  {
    at: { type: Date, required: true },
    name: { type: String, required: true, enum: EVENTS },
    origin: { type: String, enum: ["browser", "server"], required: true },
    sid: { type: String, default: null },
    vid: { type: String, default: null },
    /* Homepage version the session started on (e.g. "membership-2026-12"). */
    hv: { type: String, default: null },
    route: { type: String, default: null },
    landingRoute: { type: String, default: null },
    referrerHost: { type: String, default: null },
    utmSource: { type: String, default: null },
    utmMedium: { type: String, default: null },
    utmCampaign: { type: String, default: null },
    utmContent: { type: String, default: null },
    utmTerm: { type: String, default: null },
    hasFbclid: { type: Boolean, default: false },
    hasGclid: { type: Boolean, default: false },
    hasOppref: { type: Boolean, default: false },
    refSource: { type: String, default: null },
    /* classifySource() on the session's landing tags, at write time. */
    source: { type: String, default: null },
    device: { type: String, enum: ["mobile", "tablet", "desktop", "unknown"], default: "unknown" },
    plan: { type: String, default: null },
    cycle: { type: String, default: null },
    /* time_chosen: "tap"; visit_continue: "picked" | "auto" (the preselected time was kept). */
    how: { type: String, default: null },
    /* recoverable_error / first_visit_failed / payment_failed: what went wrong. */
    code: { type: String, default: null },
    /* membership_paid: the verdict (utils/analytics/membershipConversion). */
    kind: { type: String, default: null },
    amountCents: { type: Number, default: null },
    checkoutSessionId: { type: String, default: null },
    signedIn: { type: Boolean, default: null },
    gpc: { type: Boolean, default: false },
    test: { type: Boolean, default: false },
    testReason: { type: String, default: null },
    dedupeKey: { type: String, default: undefined },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: false }
);

funnelEventSchema.index({ dedupeKey: 1 }, { unique: true, sparse: true });
funnelEventSchema.index({ at: 1, name: 1 });
funnelEventSchema.index({ sid: 1, at: 1 });
funnelEventSchema.index({ checkoutSessionId: 1 }, { sparse: true });
funnelEventSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.model("FunnelEvent", funnelEventSchema);
module.exports.EVENTS = EVENTS;
