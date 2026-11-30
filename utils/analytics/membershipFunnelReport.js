/**
 * The membership funnel report (2026-12): the last N complete New York days.
 *
 * Read only from models/FunnelEvent (test rows excluded) plus a cross-check of
 * the paid memberships against the Subscriptions themselves. Every number has
 * a stated definition in DEFINITIONS, which the Admin panel and the script
 * print beside it.
 *
 * Rates are given ONLY inside the homepage cohort: sessions whose first event
 * in the window was a homepage view, followed through the later steps by the
 * same session id. Totals outside the cohort are counts, never divided.
 */
const FunnelEvent = require("../../models/FunnelEvent");

const TZ_OFFSET_FALLBACK = -5;

/* New York midnight for the given UTC instant's NY calendar date, as a UTC Date. */
function nyMidnight(date) {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(date);
  // Find the UTC instant of 00:00 New York on that date (DST-safe: try both offsets).
  for (const off of [-5, -4, TZ_OFFSET_FALLBACK]) {
    const candidate = new Date(`${parts}T00:00:00${off < 0 ? "-" : "+"}${String(Math.abs(off)).padStart(2, "0")}:00`);
    const back = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23" }).format(candidate);
    if (back.startsWith(parts) && /, 00$|\s00$/.test(back)) return candidate;
  }
  return new Date(`${parts}T05:00:00Z`);
}
function nyDate(date) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(date);
}

/** [start, end) of the last `days` complete New York days before `now`. */
function windowFor(days, now = new Date()) {
  const end = nyMidnight(now);
  let start = end;
  for (let i = 0; i < days; i++) start = nyMidnight(new Date(start.getTime() - 12 * 3600e3));
  return { start, end };
}

const DEFINITIONS = {
  homepageSessions: "Sessions that viewed the homepage. A session is one browser tab-group's visit, ended after 30 minutes without activity (pseudonymous id, no personal data). Counts only real browsers on www.profixter.com; tests and staff are excluded.",
  homepageVisitors: "Distinct browsers (the site's anonymous browser id) that viewed the homepage. A browser that clears its storage counts again.",
  plansShown: "Sessions in which the plan cards were actually on screen (at least half of the plans section visible).",
  planSelected: "Sessions in which someone pressed a plan's Choose button (the plan is recorded).",
  timeChosen: "Sessions in which someone tapped a visit time. The automatically preselected time does not count.",
  detailsCompleted: "Sessions that finished the address and contact step.",
  checkoutStarted: "Stripe checkout pages actually created by the server for a membership.",
  newPaid: "New paid memberships: first membership payment verified by the Stripe webhook - live mode, paid, charged above $0, not a staff sale, by an account with no earlier paid membership. Renewals, complimentary, gift-covered, staff and test payments are excluded. Counted whether or not the purchase can be tied to a visit (no session = attribution unknown).",
  firstVisitConfirmed: "Paid first visits booked on the calendar at the time the customer chose.",
  cohort: "Homepage cohort: sessions whose first event in the window was a homepage view. Each later step counts a cohort session only if the same session reached it, so the rates are real step-to-step rates.",
};

const COHORT_STEPS = [
  ["home_view", "Viewed homepage"],
  ["plans_shown", "Saw the plans"],
  ["plan_selected", "Chose a plan"],
  ["time_chosen", "Tapped a visit time"],
  ["details_completed", "Finished address and details"],
  ["checkout_started", "Reached Stripe checkout"],
  ["membership_paid", "Paid: new membership"],
  ["first_visit_confirmed", "First visit booked"],
];

const pct = (n, d) => (d > 0 ? Math.round((n / d) * 1000) / 10 : null);

async function buildMembershipFunnelReport({ days = 7, now = new Date() } = {}) {
  const span = Math.min(Math.max(Number(days) || 7, 1), 90);
  const { start, end } = windowFor(span, now);
  const events = await FunnelEvent.find({ at: { $gte: start, $lt: end }, test: { $ne: true } })
    .select("at name origin sid vid source device plan cycle code kind how checkoutSessionId")
    .sort({ at: 1 })
    .lean();
  const testRows = await FunnelEvent.countDocuments({ at: { $gte: start, $lt: end }, test: true });

  const paidNew = events.filter((e) => e.name === "membership_paid" && e.kind === "new_paid");
  const isStep = (e, name) => (name === "membership_paid" ? e.name === name && e.kind === "new_paid" : e.name === name);

  const sessionsWith = (name) => new Set(events.filter((e) => isStep(e, name) && e.sid).map((e) => e.sid));
  const homeSessions = sessionsWith("home_view");
  const homeVisitors = new Set(events.filter((e) => e.name === "home_view" && e.vid).map((e) => e.vid));

  // A session's first event in the window (ties: a homepage view counts as first, it is what the page logs on load).
  const firstBySid = new Map();
  for (const e of events) {
    if (!e.sid) continue;
    const prev = firstBySid.get(e.sid);
    if (!prev || e.at < prev.at || (+e.at === +prev.at && e.name === "home_view")) firstBySid.set(e.sid, e);
  }
  // Cohort: sessions that began with a homepage view.
  const cohort = new Set([...firstBySid].filter(([, e]) => e.name === "home_view").map(([sid]) => sid));
  const cohortRows = COHORT_STEPS.map(([name, label]) => ({ step: name, label, sessions: [...sessionsWith(name)].filter((s) => cohort.has(s)).length }));
  cohortRows.forEach((r, i) => {
    r.ofPrevious = i === 0 ? null : pct(r.sessions, cohortRows[i - 1].sessions);
    r.ofCohort = pct(r.sessions, cohortRows[0].sessions);
  });

  // Breakdowns: a session's source and device are those of its first event.
  const breakdown = (field) => {
    const rows = new Map();
    const row = (k) => {
      const key = k || "unknown";
      if (!rows.has(key)) rows.set(key, { key, homepageSessions: 0, plansShown: 0, planSelected: 0, checkoutStarted: 0, newPaid: 0 });
      return rows.get(key);
    };
    const firstOf = (sid) => firstBySid.get(sid)?.[field];
    for (const sid of homeSessions) row(firstOf(sid)).homepageSessions += 1;
    for (const sid of sessionsWith("plans_shown")) row(firstOf(sid)).plansShown += 1;
    for (const sid of sessionsWith("plan_selected")) row(firstOf(sid)).planSelected += 1;
    for (const e of events.filter((x) => x.name === "checkout_started")) row(e.sid ? firstOf(e.sid) : "unknown").checkoutStarted += 1;
    for (const e of paidNew) row(e.sid ? firstOf(e.sid) || e[field] : "unknown").newPaid += 1;
    return [...rows.values()].sort((a, b) => b.homepageSessions - a.homepageSessions || b.newPaid - a.newPaid);
  };

  const byPlan = {};
  for (const e of events.filter((x) => x.name === "plan_selected")) byPlan[e.plan] = (byPlan[e.plan] || 0) + 1;
  const paidByPlan = {};
  for (const e of paidNew) paidByPlan[`${e.plan || "?"}_${e.cycle || "?"}`] = (paidByPlan[`${e.plan || "?"}_${e.cycle || "?"}`] || 0) + 1;
  const errors = {};
  for (const e of events.filter((x) => ["recoverable_error", "payment_failed", "first_visit_failed", "checkout_expired", "checkout_canceled"].includes(x.name))) {
    const k = e.name === "recoverable_error" ? e.code : e.name + (e.code ? `:${e.code}` : "");
    errors[k] = (errors[k] || 0) + 1;
  }
  const otherPayments = {};
  for (const e of events.filter((x) => x.name === "membership_paid" && x.kind !== "new_paid")) otherPayments[e.kind] = (otherPayments[e.kind] || 0) + 1;

  // Cross-check against the Subscriptions (the webhook's stored verdict).
  let subscriptionsNewPaid = null;
  try {
    const Subscription = require("../../models/Subscription");
    subscriptionsNewPaid = await Subscription.countDocuments({ "acquisition.kind": "new_paid", "acquisition.verifiedAt": { $gte: start, $lt: end } });
  } catch {
    subscriptionsNewPaid = null;
  }

  const timeChosenAuto = events.filter((e) => e.name === "visit_continue" && e.how === "auto").length;

  return {
    window: { days: span, from: nyDate(start), to: nyDate(new Date(end.getTime() - 1)), startUtc: start.toISOString(), endUtc: end.toISOString(), timeZone: "America/New_York" },
    totals: {
      homepageSessions: homeSessions.size,
      homepageVisitors: homeVisitors.size,
      plansShown: sessionsWith("plans_shown").size,
      planSelected: sessionsWith("plan_selected").size,
      timeChosen: sessionsWith("time_chosen").size,
      visitKeptPreselected: timeChosenAuto,
      detailsCompleted: sessionsWith("details_completed").size,
      checkoutStarted: events.filter((e) => e.name === "checkout_started").length,
      newPaid: paidNew.length,
      newPaidUnattributed: paidNew.filter((e) => !e.sid).length,
      firstVisitConfirmed: events.filter((e) => e.name === "first_visit_confirmed").length,
      subscriptionsNewPaid,
    },
    planSelectionsByPlan: byPlan,
    newPaidByPlan: paidByPlan,
    cohort: cohortRows,
    bySource: breakdown("source"),
    byDevice: breakdown("device"),
    errors,
    otherMembershipPayments: otherPayments,
    excludedTestEvents: testRows,
    definitions: DEFINITIONS,
    dataStarts: "Events are recorded from the membership homepage's release (2026-12). Earlier days have no rows, which is not the same as zero activity.",
  };
}

module.exports = { buildMembershipFunnelReport, windowFor, DEFINITIONS };
