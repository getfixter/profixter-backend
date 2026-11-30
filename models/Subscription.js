const mongoose = require("mongoose");

const SubscriptionSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
    userId: { type: String, required: true, index: true }, // public 8-digit ID

    subscriptionType: {
      type: String,
      required: true,
      enum: ["basic", "plus", "premium", "elite"],
      index: true,
    },

    addressId: {
      type: mongoose.Schema.Types.ObjectId,
      required: true,
      index: true,
    },

    addressSnapshot: {
      line1: String,
      city: String,
      state: String,
      zip: String,
      county: String,
    },

    stripeCustomerId: { type: String, default: null, index: true },
    stripeSubscriptionId: { type: String, default: null, index: true, sparse: true },
    stripeSubscriptionItemId: { type: String, default: null },
    stripePriceId: { type: String, default: null },
    stripeCheckoutSessionId: { type: String, default: null },

    billingCycle: {
      type: String,
      enum: ["monthly", "annual"],
      default: "monthly",
      index: true,
    },

    startDate: { type: Date, required: true },
    latestPaymentDate: { type: Date, required: true },
    nextPaymentDate: { type: Date, required: true },
    currentPeriodStart: { type: Date, default: null },
    currentPeriodEnd: { type: Date, default: null },
    trialStart: { type: Date, default: null },
    trialEnd: { type: Date, default: null },
    latestInvoiceId: { type: String, default: null },
    latestInvoiceStatus: { type: String, default: null },
    latestPaymentIntentStatus: { type: String, default: null },
    accessStatus: {
      type: String,
      enum: ["active", "inactive"],
      default: "inactive",
      index: true,
    },

    /*
     * Bought after booking the first visit (utils/membershipFirstVisit): that
     * first visit may take an open time sooner than the member seven-day rule.
     * Granted once from the checkout's metadata; spent by the first booking.
     */
    firstVisitExemption: {
      grantedAt: { type: Date, default: null },
      usedAt: { type: Date, default: null },
      bookingId: { type: mongoose.Schema.Types.ObjectId, ref: "Booking", default: null },
    },

    /*
     * The checkout this membership was announced for (routes/webhook
     * handleCheckoutCompleted): Meta Subscribe, the welcome text and email, and
     * the owner's "Membership Started". Claimed once per checkout session, so a
     * retried or repeated checkout.session.completed never announces it twice.
     */
    startAnnounced: {
      sessionId: { type: String, default: null },
      at: { type: Date, default: null },
    },

    status: {
      type: String,
      enum: [
        "active",
        "trialing",
        "past_due",
        "unpaid",
        "incomplete",
        "incomplete_expired",
        "canceled",
        "expired",
        "paused",
      ],
      default: "active",
      index: true,
    },

    cancelAtPeriodEnd: { type: Boolean, default: false },
    cancellationDate: { type: Date, default: null },
    cancellationReason: { type: String, default: null },
    /*
     * Why the CUSTOMER says they left - optional, asked after the cancellation
     * is already scheduled, never as a condition of it. Kept apart from
     * cancellationReason, which the system overwrites with technical values
     * (payment_failed, admin_panel...) when access ends.
     */
    cancellationFeedback: {
      category: {
        type: String,
        enum: [null, "price", "not_using_enough", "list_done", "moving", "scheduling", "service_quality", "switching", "temporary", "other"],
        default: null,
      },
      note: { type: String, default: "" },
      submittedAt: { type: Date, default: null },
    },
    retentionOffer: {
      offeredAt: { type: Date, default: null },
      declinedAt: { type: Date, default: null },
      acceptedAt: { type: Date, default: null },
      stripeCouponId: { type: String, default: null },
      stripeDiscountId: { type: String, default: null },
      discountAmountCents: { type: Number, default: null },
      discountCurrency: { type: String, default: null },
      discountDescription: { type: String, default: null },
      lastErrorAt: { type: Date, default: null },
      lastErrorMessage: { type: String, default: null },
    },
    pendingPlan: {
      type: String,
      enum: ["basic", "plus", "premium", "elite", null],
      default: null,
    },
    pendingBillingCycle: {
      type: String,
      enum: ["monthly", "annual", null],
      default: null,
    },
    pendingStripePriceId: { type: String, default: null },
    pendingChangeEffectiveDate: { type: Date, default: null },

    /* Stamped once when Admin was told this home is billed by two subscriptions. */
    duplicateBillingAlertedAt: { type: Date, default: null },
    /*
     * A one-off "your membership is working again" notice after a repair.
     * Requested by an operator (scripts/ops/request_membership_restored_notice.js),
     * claimed and sent exactly once by jobs/membershipNotices.js. See there.
     */
    restorationNotice: {
      requestedAt: { type: Date, default: null },
      requestedBy: { type: String, default: null },
      claimedAt: { type: Date, default: null },
      emailSentAt: { type: Date, default: null },
      emailError: { type: String, default: null },
      smsMessageId: { type: String, default: null },
      smsStatus: { type: String, default: null },
      smsError: { type: String, default: null },
      skippedReason: { type: String, default: null },
    },
    /*
     * A membership the owner gave without payment (Admin "Complimentary",
     * owner-only, reason required). Never a fallback for a Stripe membership
     * that is missing or failing; refused while any other membership on the
     * home has not ended. paymentMethod is "complimentary" on these records.
     */
    complimentary: {
      reason: { type: String, default: "" },
      grantedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
      grantedByName: { type: String, default: "" },
      grantedAt: { type: Date, default: null },
    },
    /*
     * How this membership began, decided once by the Stripe webhook from the
     * checkout that created it (utils/analytics/membershipConversion). kind
     * "new_paid" is the only one counted as a new paid membership and the only
     * one reported to Meta, GA4 or ChatGPT Ads: a live, card-paid, customer
     * (not staff) checkout with a charge above zero, by an account that never
     * had a paid membership before. Everything else says why it is not one
     * (returning, staff_sale, staff_account, zero_charge, unpaid, test).
     * Records from before 2026-12 have none.
     */
    acquisition: {
      kind: { type: String, default: null },
      checkoutSessionId: { type: String, default: null },
      amountCents: { type: Number, default: null },
      funnelSessionId: { type: String, default: null },
      homepageVersion: { type: String, default: null },
      verifiedAt: { type: Date, default: null },
    },
    renewalAttempts: { type: Number, default: 0 },
    planPrice: { type: Number, default: 0 },
    paymentMethod: { type: String, default: "card" },
  },
  { timestamps: true }
);

SubscriptionSchema.index(
  { user: 1, addressId: 1, status: 1 },
  { name: "subscription_user_address_status_idx" }
);

// Enforce exactly one active subscription per (user, address) at the DB level.
// Run scripts/repair_subscriptions.js to eliminate existing duplicates before deploying,
// otherwise Mongoose will log an index-build error on startup (non-fatal, but the guard
// won't be active until duplicates are removed).
SubscriptionSchema.index(
  { user: 1, addressId: 1 },
  {
    name: "subscription_one_active_per_address_idx",
    unique: true,
    partialFilterExpression: { status: { $in: ["active", "trialing"] } },
  }
);

module.exports = mongoose.model("Subscription", SubscriptionSchema);
