/**
 * Is this membership checkout a NEW PAID MEMBERSHIP? (2026-12)
 *
 * One verdict, decided once by the Stripe webhook from Stripe's own session
 * and our records, then stored on the Subscription (acquisition.kind) and in
 * the funnel log (FunnelEvent membership_paid). Everything that reports a
 * paid conversion reads it: the server Meta Subscribe, the confirmation
 * page's browser Subscribe / GA4 event (via /api/track/last-purchase-by-session)
 * and ChatGPT Ads (via /api/track/membership-by-session). So a renewal, a
 * complimentary or gifted start, a staff sale, a Stripe test payment or a
 * second delivery of the same webhook can never count.
 *
 * Kinds, first match wins:
 *   test           Stripe test mode, or a checkout opened from a test session
 *   staff_sale     opened by staff (Admin pay-by-phone, payment link, gift)
 *   unpaid         Stripe does not say "paid" (a $0 trial is "no_payment_required")
 *   zero_charge    nothing charged now (a gift-covered trial, a 100% code)
 *   staff_account  the buyer is an employee or admin account
 *   returning      the account already had a paid membership before this one
 *   new_paid       everything else: the conversion
 *
 * "Paid before" means another Subscription of this account that actually
 * started (not incomplete), was not complimentary, and was created earlier.
 * A complimentary membership that later turns into a paid one IS a first
 * payment.
 */
const NEVER_STARTED = new Set(["incomplete", "incomplete_expired"]);

function chargedCents(session) {
  const subtotal = Number(session?.amount_subtotal);
  const discount = Number(session?.total_details?.amount_discount || 0);
  if (Number.isFinite(subtotal) && session.amount_subtotal !== null) return Math.max(0, subtotal - discount);
  const total = Number(session?.amount_total);
  return Number.isFinite(total) ? Math.max(0, total) : 0;
}

function isStaffUser(user) {
  const admin = String(process.env.MAIL_ADMIN || "getfixter@gmail.com").toLowerCase();
  return user?.role === "employee" || user?.role === "admin" || String(user?.email || "").toLowerCase() === admin;
}

function isComplimentary(sub) {
  return sub?.paymentMethod === "complimentary" || !!sub?.complimentary?.grantedAt;
}

async function hadPaidMembershipBefore({ userId, subscription }) {
  const Subscription = require("../../models/Subscription");
  const others = await Subscription.find({ user: userId, _id: { $ne: subscription?._id } })
    .select("status paymentMethod complimentary createdAt stripeSubscriptionId")
    .lean();
  const before = subscription?.createdAt ? new Date(subscription.createdAt) : new Date();
  return others.some((s) => !NEVER_STARTED.has(s.status) && !isComplimentary(s) && (!s.createdAt || new Date(s.createdAt) <= before));
}

/** The verdict for a completed membership checkout. Pure apart from one read of the account's other memberships. */
async function classifyMembershipCheckout({ session, user, subscription }) {
  const m = session?.metadata || {};
  const amountCents = chargedCents(session);
  let kind;
  if (session?.livemode === false || m.pf_test === "1") kind = "test";
  else if (m.adminInitiated || m.adminGiftRecipientId) kind = "staff_sale";
  else if (session?.payment_status !== "paid") kind = "unpaid";
  else if (amountCents <= 0) kind = "zero_charge";
  else if (isStaffUser(user)) kind = "staff_account";
  else if (await hadPaidMembershipBefore({ userId: user?._id, subscription })) kind = "returning";
  else kind = "new_paid";
  return {
    kind,
    amountCents,
    checkoutSessionId: session?.id || null,
    funnelSessionId: m.pf_sid || null,
    homepageVersion: m.pf_hv || null,
  };
}

/**
 * Decide, store on the Subscription (once per checkout) and write the funnel
 * milestone. Returns the verdict; a failure to store never loses the verdict
 * for the caller, which still needs it to decide about Meta.
 */
async function recordMembershipPayment({ session, user, subscription }) {
  const verdict = await classifyMembershipCheckout({ session, user, subscription });
  try {
    const Subscription = require("../../models/Subscription");
    await Subscription.updateOne(
      { _id: subscription._id, "acquisition.checkoutSessionId": { $ne: session.id } },
      { $set: { acquisition: { ...verdict, verifiedAt: new Date() } } }
    );
  } catch (error) {
    console.warn(JSON.stringify({ level: "warn", event: "membership_acquisition_write_failed", message: String(error?.message || error).slice(0, 160) }));
  }
  const { recordServerEvent } = require("./funnelEvents");
  await recordServerEvent({
    name: "membership_paid",
    sid: verdict.funnelSessionId,
    checkoutSessionId: session.id,
    plan: String(subscription.subscriptionType || session.metadata?.plan || "").toLowerCase(),
    cycle: subscription.billingCycle || session.metadata?.billingCycle || null,
    kind: verdict.kind,
    amountCents: verdict.amountCents,
    test: verdict.kind === "test",
    testReason: verdict.kind === "test" ? "stripe_test_mode" : verdict.kind === "staff_account" ? "staff" : null,
    dedupeKey: `membership_paid|${session.id}`,
  });
  return verdict;
}

/** For the proof endpoints: a stored verdict that is not new_paid refuses; none stored (older checkouts) defers to their own checks. */
function countsAsConversion(subscription) {
  const kind = subscription?.acquisition?.kind;
  return !kind || kind === "new_paid";
}

module.exports = { classifyMembershipCheckout, recordMembershipPayment, countsAsConversion, chargedCents, isComplimentary };
