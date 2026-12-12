const adminSubjects = require("../utils/adminSubjects");
const express = require("express");
const mongoose = require("mongoose");
const auth = require("../middleware/auth");
const mail = require("../utils/emailService");
const smsNotify = require("../utils/sms/smsNotifications");
const { findActiveGift } = require("../utils/gifts/giftAccess");
const {
  sendAdminEventNotification,
} = require("../utils/adminLeadNotification");
const {
  buildSubscriptionCanceledAdminFields,
  shouldSendSubscriptionCanceledAdminEmail,
} = require("../utils/subscriptionCancellationAdminEmail");
const {
  resolveBillingPortalConfigurationId,
} = require("../utils/billingPortalConfiguration");
const User = require("../models/User");
const Subscription = require("../models/Subscription");
const {
  stripe,
  normalizePlanType,
  normalizeBillingCycle,
  resolveStripePriceId,
  classifyPlanChange,
  serializeSubscription,
  resolveStripeSubscriptionForRecord,
  applyStripeSubscriptionUpgrade,
  scheduleStripeSubscriptionDowngrade,
  upsertSubscriptionFromStripe,
  getOwnedSubscriptionForAddress,
  getStripeSubscriptionItemForRecord,
  clearStripeSubscriptionSchedule,
  subscriptionGrantsAccess,
  verifySubscriptionAccess,
  billingStripeSubscriptionsForAddress,
  PAYMENT_RECOVERY_STATUSES,
} = require("../utils/subscriptionManagement");
const {
  loyaltyStatusForSubscription,
} = require("../utils/loyalty/loyaltyProgress");
const {
  applyRetentionCouponToStripe,
  buildRetentionAcceptedAdminSections,
  calculateRetentionDiscountCents,
  describeCouponDiscount,
  evaluateRetentionOfferAcceptance,
  evaluateRetentionOfferDisplay,
  buildRetentionOfferDebug,
  getRetentionCouponId,
  getStripeDiscountId,
  planPriceToCents,
} = require("../utils/subscriptionRetentionOffer");

const router = express.Router();

function logPlanChange(level, event, details = {}) {
  const payload = JSON.stringify({
    level,
    event,
    scope: "subscription_plan_change",
    ...details,
  });
  if (level === "error") console.error(payload);
  else if (level === "warn") console.warn(payload);
  else console.log(payload);
}

function setRetentionOfferValue(subscription, field, value) {
  subscription.set(`retentionOffer.${field}`, value);
}

async function getOwnedAddress(userId, addressId) {
  const user = await User.findById(userId);
  if (!user) return { user: null, address: null };
  const address = user.addresses?.id(addressId) || null;
  return { user, address };
}

async function getAccessibleOwnedSubscription(user, address, source) {
  const candidate = await getOwnedSubscriptionForAddress({
    userId: user._id,
    addressId: address._id,
    statuses: ["active", "trialing"],
  });

  if (!candidate) return null;
  if (!candidate.stripeSubscriptionId) {
    return subscriptionGrantsAccess(candidate) ? candidate : null;
  }

  const verification = await verifySubscriptionAccess(candidate, { source });
  return verification.grantsAccess ? verification.subscription : null;
}

/**
 * Refuse a billing action that a gift member has no business performing.
 *
 * BELT AND BRACES, AND IT IS THE BRACES THAT MATTER.
 *
 * Every route below resolves its target through
 * getAccessibleOwnedSubscription, which can only ever return a Subscription
 * row owned by the caller. A gift is not one, so these routes already find
 * nothing and fail. This exists so the customer is told something true and
 * useful instead of "no subscription found", and so the refusal is visible
 * in the code rather than being an emergent property of a lookup.
 *
 * It is NOT the safety guarantee. That is the absence of any Stripe
 * customer id on a gift, which means there is nothing for the billing
 * portal to find even if every check here were deleted.
 */
async function refuseIfGiftOnly(req, res, addressId, action) {
  if (!addressId || !mongoose.isValidObjectId(addressId)) return false;

  const paid = await Subscription.exists({
    user: req.user.id,
    addressId,
    status: { $in: ["active", "trialing"] },
  });
  if (paid) return false;

  const gift = await findActiveGift(req.user.id, addressId);
  if (!gift) return false;

  console.warn(
    JSON.stringify({
      event: "gift_billing_action_refused",
      action,
      giftNumber: gift.giftNumber,
    })
  );

  res.status(403).json({
    code: "GIFT_MEMBERSHIP",
    message:
      "This is a gift membership, so there is no billing to manage. " +
      "You can start your own membership at any time.",
  });
  return true;
}

router.get("/my", auth, async (req, res) => {
  try {
    const me = await User.findById(req.user.id);
    if (!me) return res.status(404).json({ message: "User not found" });

    const subs = await Subscription.find({ user: me._id }).sort({
      status: 1,
      currentPeriodEnd: 1,
      updatedAt: -1,
    });

    const addrMap = new Map();
    for (const address of me.addresses || []) {
      addrMap.set(String(address._id), address);
    }

    return res.json({
      subscriptions: subs.map((subscription) =>
        serializeSubscription(
          subscription,
          subscription.addressId ? addrMap.get(String(subscription.addressId)) || null : null
        )
      ),
    });
  } catch (err) {
    console.error("GET /subscriptions/my error:", err);
    return res.status(500).json({ message: "Server error" });
  }
});

router.get("/check/address/:addressId", auth, async (req, res) => {
  try {
    const { addressId } = req.params;
    if (!mongoose.isValidObjectId(addressId)) {
      return res.status(400).json({ message: "Invalid addressId" });
    }

    const { user, address } = await getOwnedAddress(req.user.id, addressId);
    if (!user) return res.status(404).json({ message: "User not found" });
    if (!address) return res.status(404).json({ message: "Address not found" });

    const activeSub = await getAccessibleOwnedSubscription(
      user,
      address,
      "subscription_check"
    );

    if (!activeSub) return res.json({ active: false });

    return res.json({
      active: true,
      subscription: serializeSubscription(activeSub, address),
    });
  } catch (err) {
    console.error("GET /subscriptions/check/address error:", err);
    return res.status(500).json({ message: "Server error" });
  }
});

router.get("/manage/address/:addressId", auth, async (req, res) => {
  try {
    const { addressId } = req.params;
    if (!mongoose.isValidObjectId(addressId)) {
      return res.status(400).json({ message: "Invalid addressId" });
    }

    const { user, address } = await getOwnedAddress(req.user.id, addressId);
    if (!user) return res.status(404).json({ message: "User not found" });
    if (!address) return res.status(404).json({ message: "Address not found" });

    let subscription = await getAccessibleOwnedSubscription(
      user,
      address,
      "subscription_manage"
    );

    if (!subscription) {
      subscription = await getOwnedSubscriptionForAddress({
        userId: user._id,
        addressId: address._id,
        statuses: [
          "past_due",
          "unpaid",
          "incomplete",
          "canceled",
          "expired",
          "incomplete_expired",
        ],
      });
    }

    return res.json({
      subscription: subscription ? serializeSubscription(subscription, address) : null,
    });
  } catch (err) {
    console.error("GET /subscriptions/manage/address error:", err);
    return res.status(500).json({ message: "Server error" });
  }
});

/*
 * Mobile redesign (2026-12): before a customer confirms an upgrade or
 * downgrade, show the price and the date it takes effect. This reuses the
 * exact admin preview (Stripe invoices.createPreview with the same proration
 * the PATCH below applies), scoped to the signed-in customer's own home.
 * Read-only: nothing is changed at Stripe. The admin confirm token is not
 * returned; the customer confirms through the PATCH below, as before.
 */
router.get("/manage/address/:addressId/plan-change/preview", auth, async (req, res) => {
  const { previewPlanChange, MembershipActionError } = require("../utils/admin/membershipActions");
  try {
    const { addressId } = req.params;
    if (!mongoose.isValidObjectId(addressId)) {
      return res.status(400).json({ message: "Invalid addressId", code: "INVALID_ADDRESS_ID" });
    }
    if (await refuseIfGiftOnly(req, res, addressId, "change_plan")) return;
    const preview = await previewPlanChange({
      userId: req.user.id,
      addressId,
      plan: req.query.plan,
      cycle: req.query.billingCycle,
    });
    const { previewToken, expiresAt, ...shown } = preview;
    return res.json(shown);
  } catch (err) {
    if (err instanceof MembershipActionError) {
      const CUSTOMER_WORDING = {
        NO_MEMBERSHIP: "This home has no membership to change.",
        PAYMENT_ISSUE: "There is a payment problem on this membership. Update your card first, then change the plan.",
        NOT_STRIPE_MANAGED: "This membership can't be changed online. Call us and we'll change it for you.",
        CANCELLATION_SCHEDULED: "A cancellation is scheduled. Keep your membership first, then change the plan.",
        STRIPE_LINK_UNCERTAIN: "This membership can't be changed online. Call us and we'll change it for you.",
        NO_CHANGE: "That is already your plan.",
        FORBIDDEN_RECORD: "This account can't change a membership.",
      };
      return res.status(err.status).json({ message: CUSTOMER_WORDING[err.code] || err.message, code: err.code });
    }
    console.error("GET /subscriptions/manage/address/:addressId/plan-change/preview error:", err?.message || err);
    return res.status(500).json({ message: "We could not price this change. Nothing was changed." });
  }
});

router.patch("/manage/address/:addressId", auth, async (req, res) => {
  const { addressId } = req.params;
  // Changing plan means changing a Stripe subscription. A gift has none, and
  // the one it must never reach is the purchaser's.
  if (await refuseIfGiftOnly(req, res, addressId, "change_plan")) return;
  const targetPlan = normalizePlanType(req.body?.plan);
  const requestedCycle = normalizeBillingCycle(req.body?.billingCycle, "monthly");
  let logContext = {
    userId: req.user?.id || null,
    addressId: addressId || null,
    currentPlan: null,
    currentStripeSubscriptionIdExists: false,
    currentStripeItemIdExists: false,
    currentPriceId: null,
    requestedPlan: targetPlan || req.body?.plan || null,
    requestedBillingCycle: requestedCycle,
    resolvedNewPriceIdExists: false,
  };

  logPlanChange("info", "subscription_plan_change_start", logContext);

  try {
    if (!mongoose.isValidObjectId(addressId)) {
      return res.status(400).json({
        message: "Invalid addressId",
        code: "INVALID_ADDRESS_ID",
      });
    }
    if (!targetPlan) {
      return res.status(400).json({
        message: "Invalid target plan",
        code: "INVALID_TARGET_PLAN",
      });
    }

    const { user, address } = await getOwnedAddress(req.user.id, addressId);
    if (!user) {
      return res.status(404).json({ message: "User not found", code: "USER_NOT_FOUND" });
    }
    if (!address) {
      return res.status(404).json({
        message: "Address not found",
        code: "ADDRESS_NOT_FOUND",
      });
    }

    const subscription = await getAccessibleOwnedSubscription(
      user,
      address,
      "subscription_plan_change"
    );

    if (!subscription) {
      logPlanChange("warn", "subscription_plan_change_missing_subscription", logContext);
      return res.status(404).json({
        message: "No active subscription found for this address",
        code: "ACTIVE_SUBSCRIPTION_NOT_FOUND",
      });
    }

    logContext = {
      ...logContext,
      currentPlan: subscription.subscriptionType || null,
      currentStripeSubscriptionIdExists: !!subscription.stripeSubscriptionId,
      currentPriceId: subscription.stripePriceId || null,
    };

    if (subscription.cancelAtPeriodEnd) {
      return res.status(409).json({
        message:
          "Cancellation is already scheduled for this subscription. Please keep the current plan or start a new subscription later.",
        code: "SUBSCRIPTION_CANCELLATION_ALREADY_SCHEDULED",
      });
    }

    if (
      String(subscription.subscriptionType || "").toLowerCase() === targetPlan &&
      normalizeBillingCycle(subscription.billingCycle, "monthly") === requestedCycle
    ) {
      return res.status(400).json({
        message: "You are already on this plan",
        code: "SUBSCRIPTION_PLAN_ALREADY_SELECTED",
      });
    }

    const stripeSubscription = await resolveStripeSubscriptionForRecord({ subscription, user });
    if (!stripeSubscription) {
      logPlanChange("warn", "subscription_plan_change_stripe_link_missing", logContext);
      return res.status(409).json({
        message:
          "We could not safely link this older subscription to Stripe yet. This subscription is not ready for self-serve changes yet.",
        code: "STRIPE_SUBSCRIPTION_LINK_MISSING",
      });
    }

    const item = getStripeSubscriptionItemForRecord({
      subscription,
      stripeSubscription,
    });
    if (!item?.id) {
      logPlanChange("warn", "subscription_plan_change_item_missing", logContext);
      return res.status(409).json({
        message: "Stripe subscription item not found",
        code: "STRIPE_SUBSCRIPTION_ITEM_MISSING",
      });
    }
    logContext = {
      ...logContext,
      currentStripeItemIdExists: !!item?.id,
    };

    const priceResolution = await resolveStripePriceId({
      plan: targetPlan,
      billingCycle: requestedCycle,
    });
    const nextPriceId = priceResolution.priceId;
    if (!nextPriceId) {
      logPlanChange("error", "subscription_plan_change_price_missing", {
        ...logContext,
        priceResolutionSource: priceResolution.source || null,
      });
      return res.status(500).json({
        message: "Unable to map the requested plan",
        code: "PRICE_MAPPING_NOT_FOUND",
      });
    }
    logContext = {
      ...logContext,
      currentPriceId: item?.price?.id || subscription.stripePriceId || null,
      resolvedNewPriceIdExists: true,
      priceResolutionSource: priceResolution.source || null,
    };

    const changeType = classifyPlanChange({
      currentPlan: subscription.subscriptionType,
      currentBillingCycle: subscription.billingCycle,
      targetPlan,
      targetBillingCycle: requestedCycle,
    });

    let updatedStripeSubscription;
    if (changeType === "upgrade") {
      updatedStripeSubscription = await applyStripeSubscriptionUpgrade({
        stripeSubscription,
        subscription,
        user,
        addressId: String(address._id),
        nextPriceId,
      });
    } else {
      updatedStripeSubscription = await scheduleStripeSubscriptionDowngrade({
        stripeSubscription,
        subscription,
        user,
        addressId: String(address._id),
        nextPriceId,
      });
    }

    logPlanChange("info", "subscription_plan_change_stripe_success", {
      ...logContext,
      changeType,
      stripeSubscriptionId: updatedStripeSubscription?.id || stripeSubscription.id,
    });

    const updatedSubscription = await upsertSubscriptionFromStripe({
      stripeSubscription: updatedStripeSubscription,
      user,
      addressIdHint: String(address._id),
    });

    /*
     * The plan-change confirmation.
     *
     * Sent for an upgrade, which takes effect now. NOT sent for a
     * downgrade, which Stripe schedules for the next billing cycle: telling
     * somebody their plan "is now" the cheaper one while they still have
     * weeks of the more expensive one paid for would be wrong, and they
     * already saw the scheduled date in the response above.
     *
     * The key includes the resulting plan and cycle, so a customer who
     * upgrades and later changes again hears about both, while a retried
     * request for one change stays silent the second time.
     */
    if (changeType === "upgrade") {
      await smsNotify.notifyMembershipChanged(
        updatedSubscription,
        user,
        "subscriptionsRoute"
      );
    }

    return res.json({
      message:
        changeType === "upgrade"
          ? "Plan updated successfully"
          : "Plan change scheduled for your next billing cycle",
      subscription: serializeSubscription(updatedSubscription, address),
    });
  } catch (err) {
    logPlanChange("error", "subscription_plan_change_failed", {
      ...logContext,
      stripeErrorType: err?.type || null,
      stripeErrorCode: err?.code || null,
      stripeErrorParam: err?.param || null,
      statusCode: err?.statusCode || err?.status || 500,
      message: err?.message || "Unknown subscription update error",
    });
    return res.status(err?.statusCode || err?.status || 502).json({
      message:
        err?.code === "stripe_upgrade_payment_incomplete"
          ? err.message
          : "Unable to update plan right now",
      code:
        err?.code === "stripe_upgrade_payment_incomplete"
          ? "STRIPE_UPGRADE_PAYMENT_INCOMPLETE"
          : "SUBSCRIPTION_PLAN_CHANGE_FAILED",
    });
  }
});

/**
 * One property's Loyalty Benefits, for the account screen and the cancellation
 * screen alike.
 *
 * Both surfaces call this, so neither can describe the reward differently from
 * the other — the words are composed on the server for exactly that reason.
 * Answers for every shape of member, including the ones with nothing yet: an
 * annual member gets the annual framing, a member who joined yesterday gets a
 * meter at zero with a real date on it.
 */
/*
 * The booking page shows a newly earned Loyalty Benefit once. Dismissing it
 * stamps acknowledgedAt on the member's own grant, so it never returns, on
 * any device. Idempotent: a second call changes nothing.
 */
router.post("/loyalty/grants/:grantId/acknowledge", auth, async (req, res) => {
  try {
    const { grantId } = req.params;
    if (!mongoose.isValidObjectId(grantId)) {
      return res.status(400).json({ message: "Invalid grant id" });
    }
    const LoyaltyGrant = require("../models/LoyaltyGrant");
    const grant = await LoyaltyGrant.findOneAndUpdate(
      { _id: grantId, user: req.user.id },
      [{ $set: { acknowledgedAt: { $ifNull: ["$acknowledgedAt", "$$NOW"] } } }],
      { new: true }
    ).lean();
    if (!grant) return res.status(404).json({ message: "Not found" });
    return res.json({ ok: true, acknowledgedAt: grant.acknowledgedAt });
  } catch (err) {
    console.error("POST /subscriptions/loyalty/grants/:grantId/acknowledge error:", err?.message || err);
    return res.status(500).json({ message: "Server error" });
  }
});

router.get("/loyalty/address/:addressId", auth, async (req, res) => {
  try {
    const { addressId } = req.params;
    if (!mongoose.isValidObjectId(addressId)) {
      return res.status(400).json({ message: "Invalid addressId" });
    }

    const { user, address } = await getOwnedAddress(req.user.id, addressId);
    if (!user) return res.status(404).json({ message: "User not found" });
    if (!address) return res.status(404).json({ message: "Address not found" });

    /*
     * The stored record, without a Stripe round trip. This is a read for a
     * screen, and it runs on every account view — verifying against Stripe here
     * would add a network call to a page load to tell the customer something the
     * webhook has already written down.
     */
    const subscription = await getOwnedSubscriptionForAddress({
      userId: user._id,
      addressId: address._id,
      statuses: ["active", "trialing", "past_due", "unpaid"],
    });

    const status = await loyaltyStatusForSubscription({ user, subscription });
    return res.json({ loyalty: status });
  } catch (err) {
    console.error("GET /subscriptions/loyalty/address error:", err);
    return res.status(500).json({ message: "Unable to load Loyalty Benefits right now" });
  }
});

router.post("/manage/address/:addressId/retention-offer", auth, async (req, res) => {
  try {
    const { addressId } = req.params;
    if (await refuseIfGiftOnly(req, res, addressId, "retention_offer")) return;
    if (!mongoose.isValidObjectId(addressId)) {
      return res.status(400).json({ message: "Invalid addressId" });
    }

    const { user, address } = await getOwnedAddress(req.user.id, addressId);
    if (!user) return res.status(404).json({ message: "User not found" });
    if (!address) return res.status(404).json({ message: "Address not found" });

    const subscription = await getAccessibleOwnedSubscription(
      user,
      address,
      "subscription_retention_offer"
    );

    if (!subscription) {
      const reason = "active_subscription_not_found";
      return res.json({
        eligible: false,
        reason,
        debug: buildRetentionOfferDebug({ reason, env: process.env }),
      });
    }

    const availability = evaluateRetentionOfferDisplay(subscription, process.env);
    if (!availability.eligible) {
      return res.json({
        ...availability,
        debug: buildRetentionOfferDebug({
          subscription,
          reason: availability.reason,
          env: process.env,
        }),
      });
    }

    const stripeSubscription = await resolveStripeSubscriptionForRecord({ subscription, user });
    if (!stripeSubscription) {
      const reason = "stripe_subscription_unavailable";
      return res.json({
        eligible: false,
        reason,
        debug: buildRetentionOfferDebug({
          subscription,
          reason,
          env: process.env,
        }),
      });
    }

    if (
      stripeSubscription.cancel_at_period_end ||
      String(stripeSubscription.status || "").toLowerCase() === "canceled"
    ) {
      const reason = "stripe_subscription_cancellation_unavailable";
      return res.json({
        eligible: false,
        reason,
        debug: buildRetentionOfferDebug({
          subscription,
          stripeSubscription,
          reason,
          env: process.env,
        }),
      });
    }

    const now = new Date();
    setRetentionOfferValue(
      subscription,
      "offeredAt",
      subscription.retentionOffer?.offeredAt || now
    );
    setRetentionOfferValue(subscription, "lastErrorAt", null);
    setRetentionOfferValue(subscription, "lastErrorMessage", null);
    await subscription.save();

    return res.json({
      eligible: true,
      reason: "eligible",
      offer: {
        title: "Before you cancel...",
        discountLabel: "30% off your next monthly renewal",
        offeredAt: now,
      },
      subscription: serializeSubscription(subscription, address),
      debug: buildRetentionOfferDebug({
        subscription,
        stripeSubscription,
        reason: "eligible",
        env: process.env,
      }),
    });
  } catch (err) {
    console.error("POST /subscriptions/manage/address/:addressId/retention-offer error:", err);
    return res.status(500).json({
      message: "Unable to check retention offer right now",
      debug: buildRetentionOfferDebug({
        reason: "server_error",
        env: process.env,
      }),
    });
  }
});

router.post("/manage/address/:addressId/retention-offer/accept", auth, async (req, res) => {
  try {
    const { addressId } = req.params;
    if (await refuseIfGiftOnly(req, res, addressId, "retention_offer_accept")) return;
    if (!mongoose.isValidObjectId(addressId)) {
      return res.status(400).json({ message: "Invalid addressId" });
    }

    const { user, address } = await getOwnedAddress(req.user.id, addressId);
    if (!user) return res.status(404).json({ message: "User not found" });
    if (!address) return res.status(404).json({ message: "Address not found" });

    const subscription = await getAccessibleOwnedSubscription(
      user,
      address,
      "subscription_retention_accept"
    );

    if (!subscription) {
      return res.status(404).json({ message: "No active subscription found for this address" });
    }

    const acceptability = evaluateRetentionOfferAcceptance(subscription, process.env);
    if (!acceptability.eligible) {
      return res.status(409).json({
        message: "This retention offer is no longer available.",
        reason: acceptability.reason,
      });
    }

    const stripeSubscription = await resolveStripeSubscriptionForRecord({ subscription, user });
    if (!stripeSubscription) {
      return res.status(409).json({
        message:
          "We could not safely link this subscription to Stripe. Please contact support.",
      });
    }

    if (
      stripeSubscription.cancel_at_period_end ||
      String(stripeSubscription.status || "").toLowerCase() === "canceled"
    ) {
      return res.status(409).json({
        message: "This membership is already scheduled to cancel.",
        reason: "stripe_subscription_cancellation_unavailable",
      });
    }

    const couponId = getRetentionCouponId(process.env);
    let coupon;
    let updatedStripeSubscription;

    try {
      coupon = await stripe.coupons.retrieve(couponId);
      updatedStripeSubscription = await applyRetentionCouponToStripe({
        stripeClient: stripe,
        stripeSubscriptionId: stripeSubscription.id,
        couponId,
      });
    } catch (stripeErr) {
      const now = new Date();
      setRetentionOfferValue(subscription, "lastErrorAt", now);
      setRetentionOfferValue(
        subscription,
        "lastErrorMessage",
        stripeErr?.message || "Unable to apply retention coupon"
      );
      await subscription.save();

      console.error("subscription retention coupon apply failed:", {
        message: stripeErr?.message,
        type: stripeErr?.type,
        code: stripeErr?.code,
        stripeSubscriptionId: stripeSubscription.id,
        subscriptionId: String(subscription._id),
      });

      return res.status(stripeErr?.statusCode || stripeErr?.status || 502).json({
        message:
          "We couldn't apply the discount right now. You can try again or continue with cancellation.",
        reason: "retention_coupon_apply_failed",
      });
    }

    const acceptedAt = new Date();
    const planPriceCents = planPriceToCents(subscription.planPrice);
    const discountAmountCents = calculateRetentionDiscountCents(coupon, planPriceCents);
    const discountCurrency = coupon?.currency || "usd";
    const discountDescription = describeCouponDiscount(
      coupon,
      discountAmountCents,
      discountCurrency
    );

    setRetentionOfferValue(
      subscription,
      "offeredAt",
      subscription.retentionOffer?.offeredAt || acceptedAt
    );
    setRetentionOfferValue(subscription, "acceptedAt", acceptedAt);
    setRetentionOfferValue(subscription, "stripeCouponId", couponId);
    setRetentionOfferValue(
      subscription,
      "stripeDiscountId",
      getStripeDiscountId(updatedStripeSubscription)
    );
    setRetentionOfferValue(subscription, "discountAmountCents", discountAmountCents);
    setRetentionOfferValue(subscription, "discountCurrency", discountCurrency);
    setRetentionOfferValue(subscription, "discountDescription", discountDescription);
    setRetentionOfferValue(subscription, "lastErrorAt", null);
    setRetentionOfferValue(subscription, "lastErrorMessage", null);
    await subscription.save();

    try {
      await sendAdminEventNotification({
        subject: adminSubjects.membership("Membership Retained", { name: user?.name, plan: subscription?.subscriptionType }),
        heading: "RETENTION OFFER ACCEPTED",
        templateKey: "admin_retention_offer_accepted",
        replyToEmail: user.email,
        customerName: user.name || "",
        customerEmail: user.email,
        source: "subscriptionRetentionOffer",
        sections: buildRetentionAcceptedAdminSections({
          user,
          address,
          subscription,
          stripeSubscription: updatedStripeSubscription,
          coupon,
          couponId,
          acceptedAt,
        }),
      }, {
        logContext: {
          userId: user._id,
          subscriptionId: subscription._id,
        },
      });
    } catch (emailErr) {
      console.error("admin retention offer accepted email failed:", emailErr.message);
    }

    return res.json({
      message:
        "You're all set! Your next renewal will automatically receive 30% off. After that, your membership returns to the regular monthly price.",
      subscription: serializeSubscription(subscription, address),
      retentionOffer: {
        acceptedAt,
        nextRenewalDate: subscription.currentPeriodEnd || subscription.nextPaymentDate || null,
        discountDescription,
      },
    });
  } catch (err) {
    console.error("POST /subscriptions/manage/address/:addressId/retention-offer/accept error:", err);
    return res.status(500).json({
      message: "Unable to apply retention offer right now",
    });
  }
});

router.post("/manage/address/:addressId/cancel", auth, async (req, res) => {
  try {
    const { addressId } = req.params;
    if (await refuseIfGiftOnly(req, res, addressId, "cancel")) return;
    const retentionOfferDeclined = req.body?.retentionOfferDeclined === true;
    if (!mongoose.isValidObjectId(addressId)) {
      return res.status(400).json({ message: "Invalid addressId" });
    }

    const { user, address } = await getOwnedAddress(req.user.id, addressId);
    if (!user) return res.status(404).json({ message: "User not found" });
    if (!address) return res.status(404).json({ message: "Address not found" });

    const subscription = await getAccessibleOwnedSubscription(
      user,
      address,
      "subscription_cancel"
    );

    if (!subscription) {
      return res.status(404).json({ message: "No active subscription found for this address" });
    }

    const previousSubscriptionSnapshot = {
      _id: subscription._id,
      status: subscription.status,
      cancelAtPeriodEnd: subscription.cancelAtPeriodEnd,
      retentionOffer: {
        offeredAt: subscription.retentionOffer?.offeredAt || null,
        declinedAt: subscription.retentionOffer?.declinedAt || null,
        acceptedAt: subscription.retentionOffer?.acceptedAt || null,
      },
    };

    const stripeSubscription = await resolveStripeSubscriptionForRecord({ subscription, user });
    if (!stripeSubscription) {
      return res.status(409).json({
        message:
          "We could not safely link this older subscription to Stripe yet. This subscription is not ready for self-serve changes yet.",
      });
    }

    const activeStripeSubscription = await clearStripeSubscriptionSchedule(stripeSubscription);
    const cancellationTarget = activeStripeSubscription || stripeSubscription;
    const stripeSubscriptionBeforeSnapshot = {
      id: cancellationTarget.id,
      customer: cancellationTarget.customer,
      status: cancellationTarget.status,
      cancel_at_period_end: !!cancellationTarget.cancel_at_period_end,
    };
    const cancellationRequestedAt = new Date();

    const canceledStripeSubscription = await stripe.subscriptions.update(cancellationTarget.id, {
      cancel_at_period_end: true,
      metadata: {
        ...(cancellationTarget.metadata || {}),
        addressId: String(address._id),
        userId: String(user.userId || user._id),
        localSubscriptionId: String(subscription._id),
      },
      expand: ["items.data.price", "schedule"],
    });

    const updatedSubscription = await upsertSubscriptionFromStripe({
      stripeSubscription: canceledStripeSubscription,
      user,
      addressIdHint: String(address._id),
    });

    if (
      retentionOfferDeclined &&
      updatedSubscription &&
      !updatedSubscription.retentionOffer?.acceptedAt &&
      !updatedSubscription.retentionOffer?.declinedAt
    ) {
      const declinedAt = new Date();
      setRetentionOfferValue(
        updatedSubscription,
        "offeredAt",
        updatedSubscription.retentionOffer?.offeredAt || declinedAt
      );
      setRetentionOfferValue(updatedSubscription, "declinedAt", declinedAt);
      await updatedSubscription.save();
    }

    // Send cancellation scheduled email — self-serve path.
    // The webhook will skip this email because cancelAtPeriodEnd is already true locally.
    if (updatedSubscription?.cancelAtPeriodEnd) {
      try {
        const addrStr = updatedSubscription.addressSnapshot
          ? `${updatedSubscription.addressSnapshot.line1}, ${updatedSubscription.addressSnapshot.city}, ${updatedSubscription.addressSnapshot.state}`
          : null;
        await mail.sendTx("subscription_cancellation_scheduled", user.email, {
          name: user.name || user.email.split("@")[0],
          plan: (updatedSubscription.subscriptionType || "").replace(/^./, (c) => c.toUpperCase()),
          address: addrStr,
          accessEndDate: updatedSubscription.cancellationDate
            ? mail.formatNYCTime(updatedSubscription.cancellationDate.toISOString())
            : null,
        }, {
          bccAdmin: false,
          logContext: {
            userId: user._id,
            customerName: user.name || "",
            customerEmail: user.email,
            recipientName: user.name || "",
            recipientEmail: user.email,
            emailType: "billing",
            source: "subscriptionSelfServe",
          },
        });
      } catch (emailErr) {
        console.error("subscription_cancellation_scheduled email failed:", emailErr.message);
      }

      // Self-serve cancellation. Same distinction as the webhook path:
      // access continues to the period end, and the text says so.
      try {
        await smsNotify.notifyMembershipCancellationScheduled(
          subscription,
          user,
          "subscriptionsRoute"
        );
      } catch (smsErr) {
        console.error("cancellation SMS failed:", smsErr.message);
      }
    }

    if (shouldSendSubscriptionCanceledAdminEmail({
      previousSubscription: previousSubscriptionSnapshot,
      updatedSubscription,
      stripeSubscriptionBefore: stripeSubscriptionBeforeSnapshot,
    })) {
      try {
        const accessEndDate =
          updatedSubscription?.cancellationDate ||
          updatedSubscription?.currentPeriodEnd ||
          updatedSubscription?.nextPaymentDate ||
          null;

        await sendAdminEventNotification({
          subject: adminSubjects.membership("Membership Canceled", { name: user?.name, plan: subscription?.subscriptionType }),
          heading: "SUBSCRIPTION CANCELED",
          templateKey: "admin_subscription_canceled",
          replyToEmail: user.email,
          customerName: user.name || "",
          customerEmail: user.email,
          source: "subscriptionSelfServe",
          fields: buildSubscriptionCanceledAdminFields({
            user,
            address,
            subscription: updatedSubscription || subscription,
            stripeSubscription: canceledStripeSubscription,
            requestedAt: cancellationRequestedAt,
            accessEndDate,
            retentionOfferDeclined,
            formatDateTime: (value) =>
              mail.formatNYCTime(value instanceof Date ? value.toISOString() : value),
          }),
        }, {
          logContext: {
            userId: user._id,
            subscriptionId: updatedSubscription?._id || subscription._id,
          },
        });
      } catch (emailErr) {
        console.error("admin subscription cancellation email failed:", emailErr.message);
      }
    }

    return res.json({
      message: "Cancellation scheduled successfully",
      subscription: serializeSubscription(updatedSubscription, address),
    });
  } catch (err) {
    console.error("POST /subscriptions/manage/address/:addressId/cancel error:", err);
    return res.status(500).json({
      message: "Unable to cancel subscription right now",
    });
  }
});

router.post("/manage/address/:addressId/reactivate", auth, async (req, res) => {
  try {
    const { addressId } = req.params;
    if (await refuseIfGiftOnly(req, res, addressId, "reactivate")) return;
    if (!mongoose.isValidObjectId(addressId)) {
      return res.status(400).json({ message: "Invalid addressId" });
    }

    const { user, address } = await getOwnedAddress(req.user.id, addressId);
    if (!user) return res.status(404).json({ message: "User not found" });
    if (!address) return res.status(404).json({ message: "Address not found" });

    const subscription = await getAccessibleOwnedSubscription(
      user,
      address,
      "subscription_reactivate"
    );

    if (!subscription) {
      return res.status(404).json({ message: "No active subscription found for this address" });
    }

    if (!subscription.cancelAtPeriodEnd) {
      return res.status(400).json({ message: "Subscription is not scheduled for cancellation" });
    }

    const stripeSubscription = await resolveStripeSubscriptionForRecord({ subscription, user });
    if (!stripeSubscription) {
      return res.status(409).json({
        message:
          "We could not safely link this subscription to Stripe. Please contact support.",
      });
    }

    const reactivatedStripeSubscription = await stripe.subscriptions.update(
      stripeSubscription.id,
      {
        cancel_at_period_end: false,
        cancel_at: "",
        expand: ["items.data.price", "schedule"],
      }
    );

    const updatedSubscription = await upsertSubscriptionFromStripe({
      stripeSubscription: reactivatedStripeSubscription,
      user,
      addressIdHint: String(address._id),
    });

    return res.json({
      message: "Subscription reactivated successfully",
      subscription: serializeSubscription(updatedSubscription, address),
    });
  } catch (err) {
    console.error("POST /subscriptions/manage/address/:addressId/reactivate error:", err);
    return res.status(500).json({
      message: "Unable to reactivate subscription right now",
    });
  }
});

/**
 * Fix a failed membership payment.
 *
 * A past-due membership has not ended: Stripe is still retrying the renewal,
 * and paying it brings the membership straight back with nothing lost. So
 * this is the way out of a failed payment - never a second purchase, which is
 * what the account screen used to suggest (2026-10-30).
 *
 *   kind "invoice"  Stripe's own page for the unpaid renewal: pay it with this
 *                   or another card, and the membership is active again.
 *   kind "portal"   No unpaid invoice to point at: the billing portal, where
 *                   the card for the next attempt can be changed.
 *
 * Only a subscription on this account, for this home, that Stripe itself
 * reports as past_due or unpaid. Read from Stripe so a stale record can never
 * send somebody to pay an invoice that is already settled or void.
 */
router.post("/manage/address/:addressId/payment-recovery", auth, async (req, res) => {
  try {
    const { addressId } = req.params;
    if (!mongoose.isValidObjectId(addressId)) {
      return res.status(400).json({ message: "Invalid addressId" });
    }
    const { user, address } = await getOwnedAddress(req.user.id, addressId);
    if (!user) return res.status(404).json({ message: "User not found" });
    if (!address) return res.status(404).json({ message: "Address not found" });
    if (!user.stripeCustomerId) {
      return res.status(404).json({ message: "No membership payment needs attention.", code: "NO_PAYMENT_RECOVERY" });
    }

    const billing = await billingStripeSubscriptionsForAddress({
      stripeCustomerId: user.stripeCustomerId,
      addressId: address._id,
    });
    const recovering = billing.find((s) => PAYMENT_RECOVERY_STATUSES.has(s.status));
    if (!recovering) {
      return res.status(404).json({ message: "No membership payment needs attention.", code: "NO_PAYMENT_RECOVERY" });
    }

    const latestInvoiceId =
      typeof recovering.latest_invoice === "string" ? recovering.latest_invoice : recovering.latest_invoice?.id;
    if (latestInvoiceId) {
      const invoice = await stripe.invoices.retrieve(String(latestInvoiceId));
      if (
        invoice?.status === "open" &&
        invoice.hosted_invoice_url &&
        String(invoice.customer) === String(user.stripeCustomerId)
      ) {
        return res.json({ kind: "invoice", url: invoice.hosted_invoice_url, amountDue: invoice.amount_due });
      }
    }

    const portalParams = {
      customer: user.stripeCustomerId,
      return_url: `${process.env.CLIENT_URL || "https://www.profixter.com"}/account?tab=plan`,
    };
    const portalConfigurationId = resolveBillingPortalConfigurationId();
    if (portalConfigurationId) portalParams.configuration = portalConfigurationId;
    const portal = await stripe.billingPortal.sessions.create(portalParams);
    return res.json({ kind: "portal", url: portal.url });
  } catch (err) {
    console.error("POST /subscriptions/manage/address/:addressId/payment-recovery error:", err);
    return res.status(500).json({ message: "Unable to open the payment page right now" });
  }
});

router.post("/create-billing-portal-session", auth, async (req, res) => {
  try {
    const { addressId } = req.body;
    if (await refuseIfGiftOnly(req, res, addressId, "billing_portal")) return;

    const user = await User.findById(req.user.id);
    if (!user) return res.status(404).json({ message: "User not found" });

    // Prefer stripeCustomerId on the User record; fall back to any linked subscription.
    let stripeCustomerId = user.stripeCustomerId || null;

    if (!stripeCustomerId) {
      const query = {
        user: user._id,
        stripeCustomerId: { $ne: null },
        ...(addressId && mongoose.isValidObjectId(addressId)
          ? { addressId: new mongoose.Types.ObjectId(addressId) }
          : {}),
      };
      const sub = await Subscription.findOne(query).sort({ updatedAt: -1 });
      if (sub) stripeCustomerId = sub.stripeCustomerId;
    }

    if (!stripeCustomerId) {
      return res.status(400).json({
        message: "No billing account found for this subscription. Please contact support.",
        code: "NO_STRIPE_CUSTOMER",
      });
    }

    const portalSessionParams = {
      customer: stripeCustomerId,
      return_url: `${process.env.CLIENT_URL || "https://www.profixter.com"}/account?tab=plan`,
    };

    // Unset means Stripe's account default, whose plan list is Dashboard-managed
    // and offers monthly only. See utils/billingPortalConfiguration.js.
    const portalConfigurationId = resolveBillingPortalConfigurationId();
    if (portalConfigurationId) {
      portalSessionParams.configuration = portalConfigurationId;
    }

    const session = await stripe.billingPortal.sessions.create(portalSessionParams);

    return res.json({ url: session.url });
  } catch (err) {
    console.error("POST /subscriptions/create-billing-portal-session error:", err);
    return res.status(500).json({ message: "Unable to open billing portal right now" });
  }
});

router.delete("/:id", auth, async (_req, res) => {
  return res.status(405).json({
    message:
      "Direct subscription deletion is disabled. Please use the managed cancellation flow instead.",
  });
});

router.post("/", auth, async (_req, res) => {
  return res.status(403).json({
    message: "Direct subscription creation is disabled. Please use the Stripe checkout process.",
  });
});

/**
 * "Mind telling us why?" - optional feedback after a cancellation.
 *
 * Asked only once the cancellation is already scheduled, so it can never stand
 * between a customer and leaving. Applies to this customer's own subscription
 * for this address that is set to cancel or ended in the last 60 days; can be
 * answered or changed later. A note is optional, trimmed and capped.
 */
const CANCELLATION_FEEDBACK_CATEGORIES = new Set([
  "price",
  "not_using_enough",
  "list_done",
  "moving",
  "scheduling",
  "service_quality",
  "switching",
  "temporary",
  "other",
]);

router.post("/manage/address/:addressId/cancellation-feedback", auth, async (req, res) => {
  try {
    const { addressId } = req.params;
    if (!mongoose.isValidObjectId(addressId)) return res.status(400).json({ message: "Invalid addressId" });
    const category = String(req.body?.category || "");
    if (!CANCELLATION_FEEDBACK_CATEGORIES.has(category)) return res.status(400).json({ message: "Please choose a reason." });
    const note = String(req.body?.note || "").replace(/\s+/g, " ").trim().slice(0, 500);

    const { user, address } = await getOwnedAddress(req.user.id, addressId);
    if (!user || !address) return res.status(404).json({ message: "Address not found" });

    const since = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000);
    const subscription = await Subscription.findOne({
      user: user._id,
      addressId: address._id,
      $or: [{ cancelAtPeriodEnd: true }, { status: "canceled", cancellationDate: { $gte: since } }],
    }).sort({ updatedAt: -1 });
    if (!subscription) return res.status(404).json({ message: "No cancelled membership found for this address." });

    subscription.cancellationFeedback = { category, note, submittedAt: new Date() };
    await subscription.save();
    return res.json({ ok: true });
  } catch (err) {
    console.error("POST /subscriptions/manage/address/:addressId/cancellation-feedback error:", err.message);
    return res.status(500).json({ message: "Could not save that right now." });
  }
});

module.exports = router;
module.exports.CANCELLATION_FEEDBACK_CATEGORIES = CANCELLATION_FEEDBACK_CATEGORIES;
