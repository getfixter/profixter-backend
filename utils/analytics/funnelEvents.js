/**
 * The membership funnel's event log (models/FunnelEvent): what the browser may
 * send, how it is cleaned, and how the server writes its own milestones onto
 * the same pseudonymous session.
 *
 * Privacy: every field is allowlisted and clipped. Text a visitor typed never
 * reaches this module (the browser sends event names, a plan id, an error
 * code), and a value that is not on a list is dropped rather than stored.
 */
const FunnelEvent = require("../../models/FunnelEvent");
const { classifySource } = require("./attribution");

const RETENTION_DAYS = 400;
const HOMEPAGE_VERSION_RE = /^[a-z0-9][a-z0-9._-]{0,40}$/i;
const ID_RE = /^[A-Za-z0-9_-]{12,64}$/;
const PLANS = new Set(["basic", "plus", "premium", "elite"]);
const CYCLES = new Set(["monthly", "annual"]);

/* Browser events. once: one per session (and plan, for plan_selected). Others repeat, keyed by the client's event id. */
const BROWSER_EVENTS = {
  home_view: { once: true },
  plans_shown: { once: true },
  plan_selected: { once: "plan" },
  calendar_opened: { once: true },
  time_chosen: { once: true },
  visit_continue: { once: true },
  details_started: { once: true },
  details_completed: { once: true },
  account_step: { once: true },
  account_ready: { once: true },
  review_shown: { once: true },
  checkout_canceled: { once: false },
  recoverable_error: { once: false },
};

/* The recoverable problems a homeowner can hit on the way to paying. */
const ERROR_CODES = new Set([
  "no_availability",
  "slot_taken",
  "hold_expired",
  "address_outside",
  "address_invalid",
  "address_unverified",
  "offer_ended",
  "already_member",
  "draft_invalid",
  "checkout_failed",
  "account_failed",
  "network",
]);

const HOW = new Set(["tap", "picked", "auto"]);

function clip(value, max = 120) {
  if (value === undefined || value === null) return null;
  const text = String(value).trim().slice(0, max);
  return text || null;
}

/* A path only: no query string, no fragment, no long tokens (a private link must never land here). */
function cleanRoute(value) {
  const raw = clip(value, 300);
  if (!raw || !raw.startsWith("/")) return null;
  return raw
    .split(/[?#]/)[0]
    .replace(/\/[A-Za-z0-9_-]{20,}(?=\/|$)/g, "/:token")
    .slice(0, 120);
}

function cleanHost(value) {
  const raw = clip(value, 200);
  if (!raw) return null;
  const host = raw.replace(/^https?:\/\//, "").split(/[/?#:]/)[0].toLowerCase().replace(/^www\./, "");
  return /^[a-z0-9.-]{1,120}$/.test(host) ? host : null;
}

/** mobile | tablet | desktop | unknown from the user agent (the agent itself is never stored). */
function deviceFromUserAgent(ua, { touch = false } = {}) {
  const s = String(ua || "");
  if (!s) return "unknown";
  if (/iPad|Tablet|Kindle|Silk|PlayBook|SM-T\d/i.test(s) || (/Android/i.test(s) && !/Mobile/i.test(s))) return "tablet";
  if (/Mobi|iPhone|iPod|Android|Windows Phone/i.test(s)) return "mobile";
  // iPadOS reports a Mac agent; a Mac with a touch screen is an iPad.
  if (/Macintosh/i.test(s) && touch) return "tablet";
  if (/Windows|Macintosh|X11|CrOS|Linux/i.test(s)) return "desktop";
  return "unknown";
}

const BOT_UA = /bot|crawl|spider|slurp|headless|lighthouse|preview|facebookexternalhit|pingdom|monitor/i;

/** The landing context a session started with, cleaned. */
function cleanLanding(raw) {
  const l = raw && typeof raw === "object" ? raw : {};
  const refSource = clip(l.refSource, 20);
  return {
    landingRoute: cleanRoute(l.route),
    referrerHost: cleanHost(l.referrer),
    utmSource: clip(l.utmSource, 100),
    utmMedium: clip(l.utmMedium, 100),
    utmCampaign: clip(l.utmCampaign, 150),
    utmContent: clip(l.utmContent, 150),
    utmTerm: clip(l.utmTerm, 150),
    hasFbclid: !!l.fbclid,
    hasGclid: !!(l.gclid || l.gbraid || l.wbraid),
    hasOppref: !!l.oppref,
    refSource: refSource && ["event", "qr", "referral"].includes(refSource.toLowerCase()) ? refSource.toLowerCase() : null,
  };
}

/** classifySource() for a cleaned landing context. Our own pages as referrer count as no referrer. */
function sourceOf(landing) {
  const host = landing.referrerHost && !/(^|\.)profixter\.com$/.test(landing.referrerHost) ? landing.referrerHost : null;
  const key = classifySource({
    utmSource: landing.utmSource,
    utmMedium: landing.utmMedium,
    utmCampaign: landing.utmCampaign,
    refSource: landing.refSource,
    landingPath: landing.landingRoute,
    fbclid: landing.hasFbclid ? "1" : null,
    gclid: landing.hasGclid ? "1" : null,
    referrer: host ? `https://${host}/` : null,
  }).key;
  // ChatGPT Ads tag their own visits; keep them apart from "Other".
  if (key === "other" && /chatgpt|openai/i.test(String(landing.utmSource || landing.referrerHost || ""))) {
    return String(landing.utmMedium || "").toLowerCase() === "paid" ? "chatgpt_ads" : "chatgpt";
  }
  return key;
}

const expiry = (at) => new Date(at.getTime() + RETENTION_DAYS * 24 * 60 * 60 * 1000);

/**
 * The documents for one browser batch, or [] if nothing in it is acceptable.
 * `meta` is what the route knows and the browser cannot forge: the user agent,
 * whether this environment or page is a test, and the time.
 */
function browserEventDocs(body, { userAgent = "", testReason = null, now = new Date() } = {}) {
  const b = body && typeof body === "object" ? body : {};
  const sid = String(b.sid || "");
  const vid = String(b.vid || "");
  if (!ID_RE.test(sid) || (vid && !ID_RE.test(vid))) return [];
  if (BOT_UA.test(String(userAgent))) return [];
  const hv = HOMEPAGE_VERSION_RE.test(String(b.hv || "")) ? String(b.hv) : null;
  const landing = cleanLanding(b.landing);
  const source = sourceOf(landing);
  const device = deviceFromUserAgent(userAgent, { touch: b.touch === true });
  const clientTest = b.t === 1 || b.t === true ? "client_flag" : null;
  const reason = testReason || clientTest;
  const events = Array.isArray(b.events) ? b.events.slice(0, 20) : [];
  const docs = [];
  for (const e of events) {
    const name = String(e?.name || "");
    const rule = BROWSER_EVENTS[name];
    if (!rule) continue;
    const plan = PLANS.has(String(e.plan || "")) ? String(e.plan) : null;
    const cycle = CYCLES.has(String(e.cycle || "")) ? String(e.cycle) : null;
    const code = ERROR_CODES.has(String(e.code || "")) ? String(e.code) : null;
    if (name === "plan_selected" && !plan) continue;
    if (name === "recoverable_error" && !code) continue;
    const eid = ID_RE.test(String(e.eid || "")) ? String(e.eid) : null;
    if (!rule.once && !eid) continue;
    // A browser clock can be off: accept its time only within a day of ours, never in the future.
    const sent = Date.parse(e.at);
    const at = Number.isFinite(sent) && sent <= now.getTime() + 60e3 && sent >= now.getTime() - 864e5 ? new Date(sent) : now;
    const dedupeKey =
      rule.once === "plan" ? `${sid}|${name}|${plan}|${cycle || "-"}` : rule.once ? `${sid}|${name}` : `${sid}|${name}|${eid}`;
    docs.push({
      at,
      name,
      origin: "browser",
      sid,
      vid: vid || null,
      hv,
      route: cleanRoute(e.route || b.route),
      ...landing,
      source,
      device,
      plan,
      cycle,
      how: HOW.has(String(e.how || "")) ? String(e.how) : null,
      code,
      signedIn: typeof b.signedIn === "boolean" ? b.signedIn : null,
      gpc: b.gpc === true,
      test: !!reason,
      testReason: reason,
      dedupeKey,
      expiresAt: expiry(at),
    });
  }
  return docs;
}

/** Insert, ignoring rows a retry already wrote. Returns how many were new. */
async function insertEvents(docs) {
  if (!docs.length) return 0;
  try {
    const r = await FunnelEvent.insertMany(docs, { ordered: false });
    return r.length;
  } catch (error) {
    // Duplicate keys are the dedupe working; anything else is a real failure.
    const writeErrors = error?.writeErrors || [];
    if (writeErrors.length && writeErrors.every((w) => (w.code || w.err?.code) === 11000)) {
      return docs.length - writeErrors.length;
    }
    throw error;
  }
}

/* The funnel context a checkout carries in its Stripe metadata (pf_*). */
function funnelFromBody(raw) {
  const f = raw && typeof raw === "object" ? raw : {};
  const sid = ID_RE.test(String(f.sid || "")) ? String(f.sid) : "";
  if (!sid) return null;
  return {
    sid,
    vid: ID_RE.test(String(f.vid || "")) ? String(f.vid) : "",
    hv: HOMEPAGE_VERSION_RE.test(String(f.hv || "")) ? String(f.hv) : "",
    test: f.t === 1 || f.t === true,
  };
}
function funnelMetadata(funnel) {
  if (!funnel) return {};
  return { pf_sid: funnel.sid, pf_vid: funnel.vid || "", pf_hv: funnel.hv || "", ...(funnel.test ? { pf_test: "1" } : {}) };
}

/**
 * A server milestone. The session's landing context, device and test flag are
 * copied from that session's own earliest browser event, so a server event
 * reports under the same source as the visit that led to it. With no session
 * (a checkout opened somewhere that sends none) it is still written, sid null.
 */
async function recordServerEvent({ name, sid = null, checkoutSessionId = null, plan = null, cycle = null, code = null, kind = null, amountCents = null, test = false, testReason = null, at = new Date(), dedupeKey }) {
  try {
    let context = null;
    let sessionId = sid && ID_RE.test(String(sid)) ? String(sid) : null;
    if (!sessionId && checkoutSessionId) {
      const started = await FunnelEvent.findOne({ checkoutSessionId, name: "checkout_started" }).select("sid").lean();
      sessionId = started?.sid || null;
    }
    if (sessionId) {
      context = await FunnelEvent.findOne({ sid: sessionId, origin: "browser" })
        .sort({ at: 1 })
        .select("vid hv landingRoute referrerHost utmSource utmMedium utmCampaign utmContent utmTerm hasFbclid hasGclid hasOppref refSource source device test testReason")
        .lean();
    }
    const contextTest = context?.test ? context.testReason || "session_test" : null;
    const reason = testReason || (test ? "flagged" : null) || contextTest;
    const doc = {
      at,
      name,
      origin: "server",
      sid: sessionId,
      vid: context?.vid || null,
      hv: context?.hv || null,
      route: null,
      landingRoute: context?.landingRoute || null,
      referrerHost: context?.referrerHost || null,
      utmSource: context?.utmSource || null,
      utmMedium: context?.utmMedium || null,
      utmCampaign: context?.utmCampaign || null,
      utmContent: context?.utmContent || null,
      utmTerm: context?.utmTerm || null,
      hasFbclid: !!context?.hasFbclid,
      hasGclid: !!context?.hasGclid,
      hasOppref: !!context?.hasOppref,
      refSource: context?.refSource || null,
      source: context ? context.source || "direct" : null,
      device: context?.device || "unknown",
      plan: PLANS.has(String(plan || "")) ? String(plan) : null,
      cycle: CYCLES.has(String(cycle || "")) ? String(cycle) : null,
      code: clip(code, 60),
      kind: clip(kind, 40),
      amountCents: Number.isFinite(Number(amountCents)) ? Math.round(Number(amountCents)) : null,
      checkoutSessionId: clip(checkoutSessionId, 200),
      test: !!reason,
      testReason: reason,
      dedupeKey: dedupeKey || undefined,
      expiresAt: expiry(at),
    };
    await insertEvents([doc]);
    return doc;
  } catch (error) {
    // Measurement never breaks a checkout or a webhook.
    console.warn(JSON.stringify({ level: "warn", event: "funnel_event_write_failed", name, message: String(error?.message || error).slice(0, 160) }));
    return null;
  }
}

module.exports = {
  BROWSER_EVENTS,
  ERROR_CODES,
  RETENTION_DAYS,
  browserEventDocs,
  insertEvents,
  recordServerEvent,
  funnelFromBody,
  funnelMetadata,
  deviceFromUserAgent,
  cleanRoute,
  cleanLanding,
  sourceOf,
};
