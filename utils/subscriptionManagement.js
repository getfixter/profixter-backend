const STRIPE_SECRET_KEY = String(process.env.STRIPE_SECRET_KEY || "").trim();
const stripe = require("stripe")(STRIPE_SECRET_KEY || "sk_test_missing_stripe_secret_key");
const Subscription = require("../models/Subscription");
const User = require("../models/User");
const { stampFirstVisitExemption } = require("./membershipFirstVisit");

function hasStripeSecretKey() {
  return !!STRIPE_SECRET_KEY;
}

if (!hasStripeSecretKey()) {
  console.error(
    JSON.stringify({
      level: "error",
      event: "stripe_config_missing",
      missing: ["STRIPE_SECRET_KEY"],
    })
  );
}

/*
 * The number of months an annual member is charged for. They get twelve.
 *
 * This is not a local convention: every annual Stripe price is exactly ten
 * times its monthly counterpart, so the offer and the money agree.
 */
const ANNUAL_MONTHS_CHARGED = 10;

/*
 * One canonical description of a membership plan: what it costs on each billing
 * cycle, and which Stripe price sells it.
 *
 * The monthly price table, the plan/cycle to price-id map, the env override keys
 * and the plan ranking are all derived from this below, so a plan, a price or a
 * Stripe id is only ever changed in one place.
 *
 * The prices here mirror live Stripe. Stripe stays authoritative: resolution
 * still prefers an env override, then price metadata, and only falls back to the
 * ids below.
 */
const PLAN_CATALOG = {
  basic: {
    rank: 1,
    stripeProductId: "prod_SPSlEbSDrLapFw",
    monthly: { price: 149, stripePriceId: "price_1RUdq2Bw0RtvSZjMnnI6uRgn" },
    annual: { price: 1490, stripePriceId: "price_1U3g22Bw0RtvSZjMRc5ecQP1" },
  },
  plus: {
    rank: 2,
    stripeProductId: "prod_SPSn3wOj7Wy1iP",
    monthly: { price: 249, stripePriceId: "price_1RUds8Bw0RtvSZjMFS1BoQEU" },
    annual: { price: 2490, stripePriceId: "price_1U3g4HBw0RtvSZjMQBVZnV3f" },
  },
  premium: {
    rank: 3,
    stripeProductId: "prod_SPSpk7OxYGlBeG",
    monthly: { price: 349, stripePriceId: "price_1RUdtWBw0RtvSZjMOo8Q1as9" },
    annual: { price: 3490, stripePriceId: "price_1U3g6fBw0RtvSZjMx1XMpek2" },
  },
  elite: {
    rank: 4,
    stripeProductId: "prod_SPSqqb31CpY3eL",
    monthly: { price: 499, stripePriceId: "price_1RUduRBw0RtvSZjMy6ySmgHk" },
    annual: { price: 4990, stripePriceId: "price_1U3g7XBw0RtvSZjMRSHEhcqC" },
  },
};

const PLAN_NAMES = Object.keys(PLAN_CATALOG);
const BILLING_CYCLES = ["monthly", "annual"];

/*
 * Prices we no longer sell.
 *
 * They are kept only so a webhook for a subscription created against one of them
 * can still be mapped back to a plan instead of throwing. They are never
 * resolved for a new checkout.
 *
 * This first annual set was archived, and two of them deleted outright, after
 * being priced at eleven months instead of ten. No subscription was ever created
 * against any of them, so this is belt-and-braces rather than a live concern.
 */
const RETIRED_PRICE_IDS = {
  annual: {
    basic: "price_1T1FWUBw0RtvSZjMFXMTrt9o",
    plus: "price_1T1FXiBw0RtvSZjMTmqGIl2d",
    premium: "price_1T1FYPBw0RtvSZjMEYMourmW",
    elite: "price_1T1FZGBw0RtvSZjMSoBGm4p6",
  },
};

function buildCycleMap(read) {
  return BILLING_CYCLES.reduce((byCycle, cycle) => {
    byCycle[cycle] = PLAN_NAMES.reduce((byPlan, plan) => {
      byPlan[plan] = read(PLAN_CATALOG[plan][cycle], plan, cycle);
      return byPlan;
    }, {});
    return byCycle;
  }, {});
}

const PLAN_PRICES = PLAN_NAMES.reduce((acc, plan) => {
  acc[plan] = PLAN_CATALOG[plan].monthly.price;
  return acc;
}, {});

const PLAN_ANNUAL_PRICES = PLAN_NAMES.reduce((acc, plan) => {
  acc[plan] = PLAN_CATALOG[plan].annual.price;
  return acc;
}, {});

const LEGACY_PRICE_MAP = buildCycleMap((entry) => entry.stripePriceId);

const PRICE_ENV_KEYS = buildCycleMap(
  (entry, plan, cycle) => `STRIPE_PRICE_${plan.toUpperCase()}_${cycle.toUpperCase()}`
);

const PRICE_CACHE_TTL_MS = 5 * 60 * 1000;
const priceResolutionCache = new Map();

// Retired ids are seeded first so a currently sold price always wins if an id
// were ever to appear in both.
const PRICE_LOOKUP = [RETIRED_PRICE_IDS, LEGACY_PRICE_MAP].reduce((acc, map) => {
  for (const [billingCycle, plans] of Object.entries(map)) {
    for (const [plan, priceId] of Object.entries(plans)) {
      if (priceId) acc[priceId] = { plan, billingCycle };
    }
  }
  return acc;
}, {});

function logPriceResolution(level, event, details = {}) {
  const payload = JSON.stringify({
    level,
    event,
    scope: "stripe_price_resolution",
    ...details,
  });
  if (level === "error") console.error(payload);
  else if (level === "warn") console.warn(payload);
  else console.log(payload);
}

function normalizePlanType(raw) {
  const plan = String(raw || "").trim().toLowerCase();
  return ["basic", "plus", "premium", "elite"].includes(plan) ? plan : null;
}

function normalizeBillingCycle(raw, fallback = "monthly") {
  return String(raw || "").trim().toLowerCase() === "annual" ? "annual" : fallback;
}

function getLegacyPriceId(plan, billingCycle = "monthly") {
  const normalizedPlan = normalizePlanType(plan);
  const normalizedCycle = normalizeBillingCycle(billingCycle);
  if (!normalizedPlan) return null;
  return LEGACY_PRICE_MAP[normalizedCycle]?.[normalizedPlan] || null;
}

function rememberPriceMapping(priceId, plan, billingCycle) {
  if (!priceId) return;
  PRICE_LOOKUP[String(priceId)] = {
    plan: normalizePlanType(plan),
    billingCycle: normalizeBillingCycle(billingCycle, "monthly"),
  };
}

function getStripeMetadataValue(price, key) {
  const direct = price?.metadata?.[key];
  if (direct) return direct;
  const product = price?.product;
  if (product && typeof product === "object") {
    return product.metadata?.[key] || null;
  }
  return null;
}

async function resolveStripePriceId({ plan, billingCycle = "monthly" }) {
  const normalizedPlan = normalizePlanType(plan);
  const normalizedCycle = normalizeBillingCycle(billingCycle, "monthly");
  const cacheKey = `${normalizedPlan || "invalid"}:${normalizedCycle}`;
  const cached = priceResolutionCache.get(cacheKey);

  if (cached && cached.expiresAt > Date.now()) {
    return cached.value;
  }

  if (!normalizedPlan) {
    const value = { priceId: null, source: null };
    priceResolutionCache.set(cacheKey, {
      value,
      expiresAt: Date.now() + PRICE_CACHE_TTL_MS,
    });
    logPriceResolution("warn", "stripe_price_resolution_failed", {
      requestedPlan: plan || null,
      billingCycle: normalizedCycle,
      source: null,
      found: false,
    });
    return value;
  }

  const envKey = PRICE_ENV_KEYS[normalizedCycle]?.[normalizedPlan] || null;
  const envPriceId = envKey ? String(process.env[envKey] || "").trim() : "";
  if (envPriceId) {
    rememberPriceMapping(envPriceId, normalizedPlan, normalizedCycle);
    const value = { priceId: envPriceId, source: "env" };
    priceResolutionCache.set(cacheKey, {
      value,
      expiresAt: Date.now() + PRICE_CACHE_TTL_MS,
    });
    logPriceResolution("info", "stripe_price_resolution_succeeded", {
      requestedPlan: normalizedPlan,
      billingCycle: normalizedCycle,
      source: value.source,
      found: true,
    });
    return value;
  }

  if (hasStripeSecretKey()) {
    try {
      const prices = await stripe.prices.list({
        active: true,
        limit: 100,
        expand: ["data.product"],
      });

      const matched = (prices.data || []).find((price) => {
        const metadataPlan = normalizePlanType(getStripeMetadataValue(price, "profixter_plan"));
        const metadataCycle = normalizeBillingCycle(
          getStripeMetadataValue(price, "billing_cycle"),
          ""
        );
        return metadataPlan === normalizedPlan && metadataCycle === normalizedCycle;
      });

      if (matched?.id) {
        rememberPriceMapping(matched.id, normalizedPlan, normalizedCycle);
        const value = { priceId: matched.id, source: "stripe_metadata" };
        priceResolutionCache.set(cacheKey, {
          value,
          expiresAt: Date.now() + PRICE_CACHE_TTL_MS,
        });
        logPriceResolution("info", "stripe_price_resolution_succeeded", {
          requestedPlan: normalizedPlan,
          billingCycle: normalizedCycle,
          source: value.source,
          found: true,
        });
        return value;
      }
    } catch (error) {
      logPriceResolution("warn", "stripe_price_metadata_lookup_failed", {
        requestedPlan: normalizedPlan,
        billingCycle: normalizedCycle,
        source: "stripe_metadata",
        found: false,
        message: error?.message || "Unable to query Stripe prices",
      });
    }
  }

  const legacyPriceId = getLegacyPriceId(normalizedPlan, normalizedCycle);
  if (legacyPriceId) {
    rememberPriceMapping(legacyPriceId, normalizedPlan, normalizedCycle);
    const value = { priceId: legacyPriceId, source: "legacy" };
    priceResolutionCache.set(cacheKey, {
      value,
      expiresAt: Date.now() + PRICE_CACHE_TTL_MS,
    });
    logPriceResolution("info", "stripe_price_resolution_succeeded", {
      requestedPlan: normalizedPlan,
      billingCycle: normalizedCycle,
      source: value.source,
      found: true,
    });
    return value;
  }

  const value = { priceId: null, source: null };
  priceResolutionCache.set(cacheKey, {
    value,
    expiresAt: Date.now() + PRICE_CACHE_TTL_MS,
  });
  logPriceResolution("error", "stripe_price_resolution_failed", {
    requestedPlan: normalizedPlan,
    billingCycle: normalizedCycle,
    source: null,
    found: false,
  });
  return value;
}

function getPlanAndBillingFromPrice(priceId) {
  return PRICE_LOOKUP[String(priceId || "")] || { plan: null, billingCycle: "monthly" };
}

function mapStripePriceToPlan(priceOrId) {
  const price =
    priceOrId && typeof priceOrId === "object"
      ? priceOrId
      : { id: String(priceOrId || "") };
  const mapped = getPlanAndBillingFromPrice(price.id);
  const metadataPlan = normalizePlanType(getStripeMetadataValue(price, "profixter_plan"));
  const metadataCycle = normalizeBillingCycle(
    getStripeMetadataValue(price, "billing_cycle"),
    mapped.billingCycle
  );
  const interval = String(price?.recurring?.interval || "").toLowerCase();
  const billingCycle =
    interval === "year"
      ? "annual"
      : interval === "month"
        ? "monthly"
        : metadataCycle;
  const plan = metadataPlan || mapped.plan;
  if (plan && price.id) {
    rememberPriceMapping(price.id, plan, billingCycle);
  }
  return {
    plan,
    billingCycle,
    priceId: price.id || null,
  };
}

function normalizeStripeStatus(status) {
  const normalized = String(status || "").trim().toLowerCase();
  const allowed = new Set([
    "active",
    "trialing",
    "past_due",
    "unpaid",
    "incomplete",
    "incomplete_expired",
    "canceled",
    "expired",
    "paused",
  ]);
  return allowed.has(normalized) ? normalized : "incomplete";
}

/* Stripe will not bill these again. */
const ENDED_STRIPE_STATUSES = new Set(["canceled", "incomplete_expired", "expired"]);
/* Stripe is billing, or still trying to: a second membership for the same home must not start. */
const BILLING_STRIPE_STATUSES = new Set(["active", "trialing", "past_due", "unpaid"]);
/* Waiting on the customer's payment rather than over: the fix is to pay, not to buy again. */
const PAYMENT_RECOVERY_STATUSES = new Set(["past_due", "unpaid"]);
/*
 * Set on a Stripe subscription just before it is canceled because another
 * subscription for the same home replaced it. The sync records the reason, and
 * the webhook sends the customer no "your membership has ended" notice for a
 * membership that, from their side, has not ended.
 */
const REPLACED_BY_METADATA_KEY = "profixterReplacedBy";
/* Thrown by the upsert when a home is already covered by another subscription's active record. */
const HOME_ALREADY_ACTIVE = "HOME_ALREADY_ACTIVE";

/** May a record be linked to this Stripe subscription? Only if no other one already owns it. */
function isAdoptableRecord(record, stripeSubscriptionId) {
  const owner = String(record?.stripeSubscriptionId || "");
  return !owner || owner === String(stripeSubscriptionId || "");
}

/**
 * The customer's Stripe subscriptions for one home that Stripe is still billing.
 *
 * Read from Stripe, not from our records, because our records are exactly what
 * can be wrong. A subscription belongs to the home when its metadata says so,
 * or - for subscriptions from before checkout stamped the address - when our
 * record for that subscription id says so.
 */
async function billingStripeSubscriptionsForAddress({ stripeCustomerId, addressId, stripeClient = stripe }) {
  if (!stripeCustomerId || !addressId) return [];
  const local = await Subscription.find({ addressId, stripeSubscriptionId: { $nin: [null, ""] } })
    .select("stripeSubscriptionId")
    .lean();
  const localIds = new Set(local.map((record) => String(record.stripeSubscriptionId)));

  const found = [];
  for await (const stripeSubscription of stripeClient.subscriptions.list({
    customer: String(stripeCustomerId),
    status: "all",
    limit: 100,
  })) {
    if (!BILLING_STRIPE_STATUSES.has(normalizeStripeStatus(stripeSubscription.status))) continue;
    const stamped = String(stripeSubscription.metadata?.addressId || "");
    if (stamped ? stamped === String(addressId) : localIds.has(String(stripeSubscription.id))) {
      found.push(stripeSubscription);
    }
  }
  return found;
}

function deriveAccessStatus(subscription) {
  const status = normalizeStripeStatus(subscription?.status);
  return ["active", "trialing"].includes(status) ? "active" : "inactive";
}

function subscriptionGrantsAccess(subscription, options = {}) {
  if (!subscription) return false;

  const now = options.now instanceof Date ? options.now : new Date();
  const stripeConfirmed = options.stripeConfirmed === true;
  const status = options.stripeStatus
    ? normalizeStripeStatus(options.stripeStatus)
    : String(subscription.status || "").trim().toLowerCase();

  if (!["active", "trialing"].includes(status)) return false;

  // Stripe-managed records use accessStatus as an additional safety latch.
  // Legacy/manual records do not because older admin-created records may not
  // have this field populated.
  if (
    subscription.stripeSubscriptionId &&
    String(subscription.accessStatus || "").toLowerCase() !== "active" &&
    !stripeConfirmed
  ) {
    return false;
  }

  const periodEnd = toDate(subscription.currentPeriodEnd);
  if (periodEnd && periodEnd.getTime() <= now.getTime() && !stripeConfirmed) {
    return false;
  }

  if (subscription.cancelAtPeriodEnd) {
    const accessEnd = toDate(subscription.currentPeriodEnd || subscription.cancellationDate);
    if (!accessEnd || accessEnd.getTime() <= now.getTime()) return false;
  }

  return true;
}

function timestampForSubscriptionSort(value) {
  const date = toDate(value);
  return date ? date.getTime() : 0;
}

function subscriptionStatusRank(subscription, options = {}) {
  const status = options.stripeStatus
    ? normalizeStripeStatus(options.stripeStatus)
    : normalizeStripeStatus(subscription?.status);

  if (status === "active") return 60;
  if (status === "trialing") return 55;
  if (status === "past_due") return 35;
  if (status === "unpaid") return 25;
  if (status === "incomplete") return 15;
  if (status === "paused") return 10;
  return 0;
}

function subscriptionAccessSortTuple(subscription, options = {}) {
  const stripeStatusBySubscriptionId = options.stripeStatusBySubscriptionId || new Map();
  const stripeSubscriptionId = String(subscription?.stripeSubscriptionId || "");
  const stripeStatus = stripeSubscriptionId
    ? stripeStatusBySubscriptionId.get(stripeSubscriptionId)
    : null;
  const stripeConfirmed = ["active", "trialing"].includes(normalizeStripeStatus(stripeStatus));
  const grantsAccess = subscriptionGrantsAccess(subscription, {
    now: options.now,
    stripeConfirmed,
    stripeStatus,
  });

  return [
    grantsAccess ? 1 : 0,
    subscriptionStatusRank(subscription, { stripeStatus }),
    timestampForSubscriptionSort(subscription?.currentPeriodEnd || subscription?.nextPaymentDate),
    timestampForSubscriptionSort(subscription?.createdAt || subscription?.startDate),
    timestampForSubscriptionSort(subscription?.updatedAt),
    subscription?.stripeSubscriptionId ? 1 : 0,
  ];
}

function compareSubscriptionAccess(left, right, options = {}) {
  const leftTuple = subscriptionAccessSortTuple(left, options);
  const rightTuple = subscriptionAccessSortTuple(right, options);

  for (let index = 0; index < leftTuple.length; index += 1) {
    if (leftTuple[index] !== rightTuple[index]) {
      return rightTuple[index] - leftTuple[index];
    }
  }

  return String(right?._id || "").localeCompare(String(left?._id || ""));
}

function selectCurrentSubscription(subscriptions = [], options = {}) {
  const candidates = (Array.isArray(subscriptions) ? subscriptions : [])
    .filter(Boolean)
    .slice();

  candidates.sort((left, right) => compareSubscriptionAccess(left, right, options));
  return candidates[0] || null;
}

function subscriptionSelectionDiagnostics(subscriptions = [], selected = null, options = {}) {
  return (Array.isArray(subscriptions) ? subscriptions : []).map((subscription) => {
    const stripeStatusBySubscriptionId = options.stripeStatusBySubscriptionId || new Map();
    const stripeSubscriptionId = String(subscription?.stripeSubscriptionId || "");
    const stripeStatus = stripeSubscriptionId
      ? stripeStatusBySubscriptionId.get(stripeSubscriptionId)
      : null;
    const stripeConfirmed = ["active", "trialing"].includes(normalizeStripeStatus(stripeStatus));

    return {
      subscriptionId: String(subscription?._id || ""),
      stripeSubscriptionId: subscription?.stripeSubscriptionId || null,
      subscriptionType: subscription?.subscriptionType || null,
      status: subscription?.status || null,
      accessStatus: subscription?.accessStatus || null,
      cancelAtPeriodEnd: !!subscription?.cancelAtPeriodEnd,
      currentPeriodEnd: subscription?.currentPeriodEnd || null,
      grantsAccess: subscriptionGrantsAccess(subscription, {
        now: options.now,
        stripeConfirmed,
        stripeStatus,
      }),
      selected: selected ? String(subscription?._id || "") === String(selected?._id || "") : false,
    };
  });
}

function isStripeSubscriptionMissingError(error) {
  return error?.statusCode === 404 || error?.code === "resource_missing";
}

function subscriptionAccessSnapshot(subscription) {
  return {
    status: subscription?.status || null,
    accessStatus: subscription?.accessStatus || null,
    currentPeriodEnd: subscription?.currentPeriodEnd || null,
    cancelAtPeriodEnd: !!subscription?.cancelAtPeriodEnd,
    cancellationDate: subscription?.cancellationDate || null,
  };
}

function accessSnapshotsEqual(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

function logSubscriptionAccessChange(subscription, oldState, reason) {
  const newState = subscriptionAccessSnapshot(subscription);
  if (accessSnapshotsEqual(oldState, newState)) return;

  console.log(
    JSON.stringify({
      level: "info",
      event: "subscription_access_reconciled",
      scope: "stripe_subscription_reconciliation",
      userId: String(subscription.userId || subscription.user || ""),
      subscriptionId: String(subscription._id || ""),
      stripeSubscriptionId: subscription.stripeSubscriptionId || null,
      oldStatus: oldState.status,
      newStatus: newState.status,
      oldAccessStatus: oldState.accessStatus,
      newAccessStatus: newState.accessStatus,
      reason,
    })
  );
}

async function markSubscriptionAccessInactive(subscription, reason, stripeSubscription = null) {
  const oldState = subscriptionAccessSnapshot(subscription);
  const canceledAt =
    toDate(stripeSubscription?.canceled_at) ||
    toDate(stripeSubscription?.ended_at) ||
    subscription.cancellationDate ||
    new Date();

  subscription.status = "canceled";
  subscription.accessStatus = "inactive";
  subscription.cancelAtPeriodEnd = false;
  subscription.cancellationDate = canceledAt;
  subscription.cancellationReason = reason;
  subscription.pendingPlan = null;
  subscription.pendingBillingCycle = null;
  subscription.pendingStripePriceId = null;
  subscription.pendingChangeEffectiveDate = null;

  await subscription.save();
  await syncLegacyUserSubscription(subscription.user);
  logSubscriptionAccessChange(subscription, oldState, reason);
  return subscription;
}

async function syncSubscriptionAccessFromStripe(subscription, stripeSubscription) {
  const oldState = subscriptionAccessSnapshot(subscription);
  const stripeStatus = normalizeStripeStatus(stripeSubscription?.status);

  if (!["active", "trialing"].includes(stripeStatus)) {
    return markSubscriptionAccessInactive(
      subscription,
      `stripe_status_${stripeStatus}`,
      stripeSubscription
    );
  }

  const period = handleCurrentPeriodStartEnd(stripeSubscription);
  const cancellation = handleCancelAtPeriodEnd(stripeSubscription);

  subscription.status = stripeStatus;
  subscription.accessStatus = "active";
  subscription.currentPeriodStart = period.currentPeriodStart;
  subscription.currentPeriodEnd = period.currentPeriodEnd;
  subscription.nextPaymentDate =
    period.currentPeriodEnd || subscription.nextPaymentDate || new Date();
  subscription.cancelAtPeriodEnd = cancellation.cancelAtPeriodEnd;
  subscription.cancellationDate = cancellation.cancellationDate;
  if (!cancellation.cancelAtPeriodEnd) {
    subscription.cancellationReason = null;
  }

  await subscription.save();
  await syncLegacyUserSubscription(subscription.user);
  logSubscriptionAccessChange(subscription, oldState, `stripe_status_${stripeStatus}`);
  return subscription;
}

async function verifySubscriptionAccess(subscription, options = {}) {
  if (!subscription) {
    return { grantsAccess: false, subscription: null, reason: "missing_local_subscription" };
  }

  if (!subscription.stripeSubscriptionId) {
    return {
      grantsAccess: subscriptionGrantsAccess(subscription),
      subscription,
      reason: subscriptionGrantsAccess(subscription)
        ? "legacy_local_access_valid"
        : "legacy_local_access_inactive",
    };
  }

  let stripeSubscription;
  try {
    stripeSubscription = await retrieveStripeSubscription(subscription.stripeSubscriptionId);
  } catch (error) {
    if (isStripeSubscriptionMissingError(error)) {
      const updated = await markSubscriptionAccessInactive(
        subscription,
        "stripe_subscription_missing"
      );
      return {
        grantsAccess: false,
        subscription: updated,
        reason: "stripe_subscription_missing",
      };
    }

    console.error(
      JSON.stringify({
        level: "error",
        event: "subscription_access_verification_failed",
        scope: "stripe_subscription_reconciliation",
        userId: String(subscription.userId || subscription.user || ""),
        subscriptionId: String(subscription._id || ""),
        stripeSubscriptionId: subscription.stripeSubscriptionId,
        message: error?.message || "Stripe verification failed",
        source: options.source || "unknown",
      })
    );
    return {
      grantsAccess: false,
      subscription,
      reason: "stripe_verification_failed",
      error,
    };
  }

  const updated = await syncSubscriptionAccessFromStripe(subscription, stripeSubscription);
  const stripeStatus = normalizeStripeStatus(stripeSubscription.status);
  return {
    grantsAccess: subscriptionGrantsAccess(updated, {
      stripeConfirmed: ["active", "trialing"].includes(stripeStatus),
    }),
    subscription: updated,
    stripeSubscription,
    reason: `stripe_status_${stripeStatus}`,
  };
}

async function reconcileActiveStripeSubscriptions(options = {}) {
  const subscriptions = await Subscription.find({
    status: { $in: ["active", "trialing"] },
    stripeSubscriptionId: { $nin: [null, ""] },
  }).sort({ updatedAt: 1 });

  const summary = {
    scanned: subscriptions.length,
    accessKept: 0,
    accessRemoved: 0,
    errors: 0,
  };

  for (const subscription of subscriptions) {
    const result = await verifySubscriptionAccess(subscription, {
      source: options.source || "scheduled_reconciliation",
    });

    if (result.error) summary.errors += 1;
    else if (result.grantsAccess) summary.accessKept += 1;
    else summary.accessRemoved += 1;
  }

  console.log(
    JSON.stringify({
      level: "info",
      event: "subscription_reconciliation_completed",
      scope: "stripe_subscription_reconciliation",
      source: options.source || "scheduled_reconciliation",
      ...summary,
    })
  );

  return summary;
}

function handleCancelAtPeriodEnd(stripeSubscription) {
  const hasCancelAt = !!stripeSubscription?.cancel_at;
  const cancelAtPeriodEnd = !!(stripeSubscription?.cancel_at_period_end || hasCancelAt);
  const cancellationDate = stripeSubscription?.cancel_at_period_end
    ? toDate(stripeSubscription.current_period_end)
    : hasCancelAt
      ? toDate(stripeSubscription.cancel_at)
      : toDate(stripeSubscription?.canceled_at) || null;
  return { cancelAtPeriodEnd, cancellationDate };
}

function handleCurrentPeriodStartEnd(stripeSubscription) {
  return {
    currentPeriodStart: toDate(stripeSubscription?.current_period_start),
    currentPeriodEnd: toDate(stripeSubscription?.current_period_end),
  };
}

function handleTrial(stripeSubscription) {
  return {
    trialStart: toDate(stripeSubscription?.trial_start),
    trialEnd: toDate(stripeSubscription?.trial_end),
  };
}

function latestInvoiceDetails(stripeSubscription) {
  const invoice =
    stripeSubscription?.latest_invoice &&
    typeof stripeSubscription.latest_invoice !== "string"
      ? stripeSubscription.latest_invoice
      : null;
  const paymentIntent =
    invoice?.payment_intent && typeof invoice.payment_intent !== "string"
      ? invoice.payment_intent
      : null;
  return {
    latestInvoiceId:
      typeof stripeSubscription?.latest_invoice === "string"
        ? stripeSubscription.latest_invoice
        : invoice?.id || null,
    latestInvoiceStatus: invoice?.status || null,
    latestPaymentIntentStatus: paymentIntent?.status || null,
  };
}

/*
 * What this plan actually charges per billing period.
 *
 * The cycle matters: an annual member is billed 1490, not 149, and callers that
 * pair this with a "/year" suffix were already passing a cycle in expectation of
 * that. Defaults to monthly so existing single-argument callers are unaffected.
 */
function getPlanPrice(plan, billingCycle = "monthly") {
  const entry = PLAN_CATALOG[String(plan || "").toLowerCase()];
  if (!entry) return 0;
  return entry[normalizeBillingCycle(billingCycle)].price;
}

function getPlanRank(plan) {
  return PLAN_CATALOG[String(plan || "").toLowerCase()]?.rank || 0;
}

function classifyPlanChange({
  currentPlan,
  currentBillingCycle,
  targetPlan,
  targetBillingCycle,
}) {
  const currentRank = getPlanRank(normalizePlanType(currentPlan));
  const targetRank = getPlanRank(normalizePlanType(targetPlan));
  const normalizedCurrentCycle = normalizeBillingCycle(currentBillingCycle, "monthly");
  const normalizedTargetCycle = normalizeBillingCycle(targetBillingCycle, "monthly");

  if (currentRank === targetRank && normalizedCurrentCycle === normalizedTargetCycle) {
    return "same";
  }

  if (targetRank > currentRank) {
    return "upgrade";
  }

  if (targetRank < currentRank) {
    return "downgrade";
  }

  if (normalizedCurrentCycle === "monthly" && normalizedTargetCycle === "annual") {
    return "upgrade";
  }

  return "downgrade";
}

function getStripeScheduleId(stripeSubscription) {
  if (!stripeSubscription?.schedule) return null;
  if (typeof stripeSubscription.schedule === "string") {
    return stripeSubscription.schedule;
  }
  return stripeSubscription.schedule?.id || null;
}

async function retrieveStripeSubscription(subscriptionId) {
  return stripe.subscriptions.retrieve(String(subscriptionId), {
    expand: ["items.data.price", "schedule", "latest_invoice.payment_intent"],
  });
}

async function retrieveStripeSubscriptionSchedule(scheduleId) {
  if (!scheduleId) return null;
  return stripe.subscriptionSchedules.retrieve(String(scheduleId), {
    expand: ["phases.items.price", "phases.items.price.product"],
  });
}

function getPendingPlanChange(stripeSubscription) {
  const schedule = stripeSubscription?.schedule;
  if (!schedule || typeof schedule === "string") {
    return {
      pendingPlan: null,
      pendingBillingCycle: null,
      pendingStripePriceId: null,
      pendingChangeEffectiveDate: null,
    };
  }

  if (!["active", "not_started"].includes(String(schedule.status || "").toLowerCase())) {
    return {
      pendingPlan: null,
      pendingBillingCycle: null,
      pendingStripePriceId: null,
      pendingChangeEffectiveDate: null,
    };
  }

  const currentPeriodEnd = Number(stripeSubscription?.current_period_end || 0);
  const phases = Array.isArray(schedule.phases) ? schedule.phases : [];
  const nextPhase =
    phases
      .filter((phase) => Number(phase?.start_date || 0) >= currentPeriodEnd)
      .sort((a, b) => Number(a.start_date || 0) - Number(b.start_date || 0))[0] || null;

  const nextItem = nextPhase?.items?.[0] || null;
  const nextPriceId =
    typeof nextItem?.price === "string" ? nextItem.price : nextItem?.price?.id || null;
  const nextPrice = typeof nextItem?.price === "string" ? nextPriceId : nextItem?.price || null;
  const { plan, billingCycle } = mapStripePriceToPlan(nextPrice);
  const currentItem = stripeSubscription?.items?.data?.[0] || null;
  const currentPriceId = currentItem?.price?.id || null;
  const currentMappedPrice = mapStripePriceToPlan(currentItem?.price || currentPriceId);
  const currentPlan = currentMappedPrice.plan;
  const currentCycle = currentMappedPrice.billingCycle;

  if (!plan || (plan === currentPlan && billingCycle === currentCycle)) {
    return {
      pendingPlan: null,
      pendingBillingCycle: null,
      pendingStripePriceId: null,
      pendingChangeEffectiveDate: null,
    };
  }

  return {
    pendingPlan: plan,
    pendingBillingCycle: billingCycle,
    pendingStripePriceId: nextPriceId,
    pendingChangeEffectiveDate: toDate(nextPhase?.start_date) || null,
  };
}

function getStripeSubscriptionItemForRecord({ subscription, stripeSubscription }) {
  const items = stripeSubscription?.items?.data || [];
  if (!items.length) return null;

  if (subscription?.stripeSubscriptionItemId) {
    const exactItem = items.find(
      (item) => String(item?.id || "") === String(subscription.stripeSubscriptionItemId)
    );
    if (exactItem) return exactItem;
  }

  if (subscription?.stripePriceId) {
    const exactPrice = items.find(
      (item) => String(item?.price?.id || "") === String(subscription.stripePriceId)
    );
    if (exactPrice) return exactPrice;
  }

  const targetPlan = normalizePlanType(subscription?.subscriptionType);
  const targetCycle = normalizeBillingCycle(subscription?.billingCycle, "monthly");
  const derivedMatch = items.find((item) => {
    const derived = getPlanAndBillingFromPrice(item?.price?.id || "");
    return derived.plan === targetPlan && derived.billingCycle === targetCycle;
  });
  if (derivedMatch) return derivedMatch;

  return items.length === 1 ? items[0] : null;
}

function toDate(value) {
  if (!value) return null;
  if (value instanceof Date) return value;
  if (typeof value === "number") return new Date(value * 1000);
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function serializeSubscription(subscription, address = null) {
  const grantsAccess = subscriptionGrantsAccess(subscription);
  const storedStatus = String(subscription.status || "").toLowerCase();
  const effectiveStatus =
    ["active", "trialing"].includes(storedStatus) && !grantsAccess
      ? "expired"
      : subscription.status;

  return {
    _id: String(subscription._id),
    addressId: subscription.addressId ? String(subscription.addressId) : null,
    address: address
      ? {
          _id: String(address._id),
          label: address.label,
          line1: address.line1,
          city: address.city,
          state: address.state,
          zip: address.zip,
          county: address.county || "",
        }
      : null,
    addressSnapshot: subscription.addressSnapshot || null,
    subscriptionType: String(subscription.subscriptionType || "").toLowerCase(),
    status: effectiveStatus,
    billingCycle: subscription.billingCycle || "monthly",
    startDate: subscription.startDate || null,
    latestPaymentDate: subscription.latestPaymentDate || null,
    nextPaymentDate: subscription.nextPaymentDate || null,
    currentPeriodStart: subscription.currentPeriodStart || null,
    currentPeriodEnd: subscription.currentPeriodEnd || subscription.nextPaymentDate || null,
    trialStart: subscription.trialStart || null,
    trialEnd: subscription.trialEnd || null,
    latestInvoiceId: subscription.latestInvoiceId || null,
    latestInvoiceStatus: subscription.latestInvoiceStatus || null,
    latestPaymentIntentStatus: subscription.latestPaymentIntentStatus || null,
    accessStatus: grantsAccess ? "active" : "inactive",
    cancelAtPeriodEnd: !!subscription.cancelAtPeriodEnd,
    cancellationDate: subscription.cancellationDate || null,
    cancellationReason: subscription.cancellationReason || null,
    pendingPlan: subscription.pendingPlan || null,
    pendingBillingCycle: subscription.pendingBillingCycle || null,
    pendingStripePriceId: subscription.pendingStripePriceId || null,
    pendingChangeEffectiveDate: subscription.pendingChangeEffectiveDate || null,
    planPrice: subscription.planPrice ?? null,
    stripeManaged: !!subscription.stripeSubscriptionId,
  };
}

async function syncLegacyUserSubscription(userId) {
  const user = await User.findById(userId);
  if (!user) return null;

  const candidates = await Subscription.find({
    user: user._id,
  }).sort({ currentPeriodEnd: -1, nextPaymentDate: -1, createdAt: -1, updatedAt: -1 });
  const activeSubs = candidates.filter((subscription) =>
    subscriptionGrantsAccess(subscription)
  );

  let chosen = null;
  if (user.defaultAddressId) {
    chosen = selectCurrentSubscription(
      activeSubs.filter((sub) => String(sub.addressId) === String(user.defaultAddressId))
    );
  }
  if (!chosen) chosen = selectCurrentSubscription(activeSubs);

  const $set = {};
  if (!chosen) {
    $set.subscription = null;
    $set.subscriptionStart = null;
    $set.subscriptionExpiry = null;
  } else {
    $set.subscription = String(chosen.subscriptionType || "").toLowerCase() || null;
    $set.subscriptionStart = chosen.startDate || null;
    $set.subscriptionExpiry =
      chosen.currentPeriodEnd || chosen.nextPaymentDate || chosen.cancellationDate || null;
    if (chosen.stripeCustomerId && !user.stripeCustomerId) {
      $set.stripeCustomerId = chosen.stripeCustomerId;
    }
  }

  // Use raw collection update to bypass Mongoose validation.
  // Some legacy User documents are missing required fields (name, userId) and
  // user.save() would throw a validation error, blocking every webhook event for those users.
  await User.collection.updateOne({ _id: user._id }, { $set });
  return user;
}

async function resolveUserStripeCustomerId(user) {
  if (user?.stripeCustomerId) return user.stripeCustomerId;
  if (!user?.email) return null;
  /*
   * 2026-11-20: never by an email only typed at checkout. A typo there would
   * bind this account to a stranger's Stripe customer (a guest who paid with
   * that address), and every later checkout would open on it.
   */
  if (user.emailUnconfirmedAt && !user.emailVerifiedAt) return null;

  const customers = await stripe.customers.list({
    email: String(user.email).toLowerCase(),
    limit: 10,
  });

  const customer = customers.data?.[0] || null;
  if (!customer) return null;

  user.stripeCustomerId = customer.id;
  await user.save();
  return customer.id;
}

async function resolveStripeSubscriptionForRecord({ subscription, user }) {
  if (subscription?.stripeSubscriptionId) {
    const direct = await retrieveStripeSubscription(subscription.stripeSubscriptionId);
    const metadata = direct?.metadata || {};
    const targetAddressId = subscription?.addressId ? String(subscription.addressId) : "";
    const customerId = String(direct?.customer || "");

    if (
      metadata.localSubscriptionId &&
      String(metadata.localSubscriptionId) !== String(subscription._id)
    ) {
      return null;
    }

    if (metadata.addressId && targetAddressId && String(metadata.addressId) !== targetAddressId) {
      return null;
    }

    if (
      customerId &&
      subscription?.stripeCustomerId &&
      customerId !== String(subscription.stripeCustomerId)
    ) {
      return null;
    }

    if (customerId && user?.stripeCustomerId && customerId !== String(user.stripeCustomerId)) {
      return null;
    }

    return direct;
  }

  const customerIds = new Set();
  if (subscription?.stripeCustomerId) customerIds.add(subscription.stripeCustomerId);
  if (user?.stripeCustomerId) customerIds.add(user.stripeCustomerId);

  if (!customerIds.size && user) {
    const resolvedCustomerId = await resolveUserStripeCustomerId(user);
    if (resolvedCustomerId) customerIds.add(resolvedCustomerId);
  }

  const candidates = [];
  for (const customerId of customerIds) {
    const result = await stripe.subscriptions.list({
      customer: customerId,
      status: "all",
      limit: 100,
      expand: ["data.items.data.price", "data.schedule"],
    });
    candidates.push(...result.data);
  }

  const targetPlan = normalizePlanType(subscription?.subscriptionType);
  const targetCycle = normalizeBillingCycle(subscription?.billingCycle, "monthly");
  const targetAddressId = subscription?.addressId ? String(subscription.addressId) : "";
  const targetNextPayment = subscription?.nextPaymentDate
    ? toDate(subscription.nextPaymentDate)?.getTime() || 0
    : 0;

  const scored = candidates
    .map((candidate) => {
      const item = candidate.items?.data?.[0];
      const priceId = item?.price?.id || "";
      const derived = getPlanAndBillingFromPrice(priceId);
      const metadata = candidate.metadata || {};
      const hasLocalMatch =
        !!metadata.localSubscriptionId &&
        String(metadata.localSubscriptionId) === String(subscription._id);
      const hasAddressMatch =
        !!targetAddressId && !!metadata.addressId && String(metadata.addressId) === targetAddressId;
      let score = 0;

      if (hasLocalMatch) {
        score += 300;
      }
      if (hasAddressMatch) {
        score += 200;
      }
      if (targetPlan && derived.plan === targetPlan) score += 40;
      if (targetCycle && derived.billingCycle === targetCycle) score += 20;
      if (subscription?.stripeCustomerId && String(candidate.customer) === String(subscription.stripeCustomerId)) {
        score += 15;
      }
      if (user?.stripeCustomerId && String(candidate.customer) === String(user.stripeCustomerId)) {
        score += 15;
      }

      if (targetNextPayment && candidate.current_period_end) {
        const delta = Math.abs(candidate.current_period_end * 1000 - targetNextPayment);
        if (delta < 3 * 24 * 60 * 60 * 1000) score += 10;
      }

      return { candidate, score, hasLocalMatch, hasAddressMatch };
    })
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score);

  const bestEntry = scored[0] || null;
  const secondEntry = scored[1] || null;
  if (!bestEntry) return null;

  if (secondEntry && bestEntry.score === secondEntry.score) {
    return null;
  }

  if (!bestEntry.hasLocalMatch && !bestEntry.hasAddressMatch) {
    return null;
  }

  const best = bestEntry.candidate;

  if (String(best.customer || "").trim() && !user?.stripeCustomerId && user) {
    user.stripeCustomerId = String(best.customer);
    await user.save();
  }

  return best;
}

async function upsertSubscriptionRecordFromStripe({
  stripeSubscription,
  user,
  addressIdHint = null,
  stripeCheckoutSessionId = null,
}) {
  if (!stripeSubscription || !user) return null;

  const scheduleId = getStripeScheduleId(stripeSubscription);
  let canonicalStripeSubscription = stripeSubscription;
  if (scheduleId && typeof stripeSubscription.schedule === "string") {
    canonicalStripeSubscription = await retrieveStripeSubscription(stripeSubscription.id);
  }
  if (scheduleId) {
    const expandedSchedule = await retrieveStripeSubscriptionSchedule(scheduleId);
    if (expandedSchedule) {
      canonicalStripeSubscription = {
        ...canonicalStripeSubscription,
        schedule: expandedSchedule,
      };
    }
  }

  const pendingChange = getPendingPlanChange(canonicalStripeSubscription);
  const item = canonicalStripeSubscription.items?.data?.[0] || null;
  const { plan, billingCycle, priceId } = mapStripePriceToPlan(item?.price || null);

  if (!plan) {
    throw new Error(`Unable to map Stripe price to local plan: ${priceId || "missing price id"}`);
  }

  /*
   * ONE STRIPE SUBSCRIPTION, ONE RECORD - MATCHED BY ITS OWN ID.
   *
   * A record that already belongs to a different Stripe subscription is never
   * taken over. It used to be: any live record for the same user and address
   * would do, so when a customer whose renewal had failed bought again, a
   * later sync of the OLD past-due subscription found the NEW subscription's
   * record and wrote itself over it. The customer had paid and was shown as
   * locked out (2026-10-30). The only records that may be adopted are ones no
   * Stripe subscription has claimed yet: legacy and admin-created memberships.
   */
  const metadata = canonicalStripeSubscription.metadata || {};
  const stripeStatus = normalizeStripeStatus(canonicalStripeSubscription.status);
  let subscription =
    (await Subscription.findOne({ stripeSubscriptionId: canonicalStripeSubscription.id })) ||
    null;

  if (!subscription && metadata.localSubscriptionId) {
    const stamped = await Subscription.findOne({
      _id: metadata.localSubscriptionId,
      user: user._id,
    });
    if (stamped && isAdoptableRecord(stamped, canonicalStripeSubscription.id)) subscription = stamped;
  }

  const addressId = metadata.addressId || addressIdHint || subscription?.addressId || null;
  if (!metadata.addressId) {
    console.warn(
      "[upsertSubscriptionFromStripe] No addressId in Stripe metadata — falling back:",
      JSON.stringify({
        stripeSubscriptionId: canonicalStripeSubscription.id,
        fallbackSource: addressIdHint ? "addressIdHint" : subscription?.addressId ? "existing subscription" : "none",
        resolvedAddressId: addressId || null,
      })
    );
  }
  const address = addressId ? user.addresses?.id(addressId) : null;
  if (!address) {
    /*
     * An ended subscription nobody can place - typically one from before
     * checkout stamped the address - is history, not an error. Throwing here
     * failed the whole webhook event, Stripe retried it for days, and every
     * retry re-ran the sync of the customer's other subscriptions.
     */
    if (ENDED_STRIPE_STATUSES.has(stripeStatus)) {
      if (subscription && subscription.status !== stripeStatus) {
        subscription.status = stripeStatus;
        subscription.accessStatus = "inactive";
        subscription.cancellationDate = subscription.cancellationDate || toDate(canonicalStripeSubscription.ended_at) || new Date();
        await subscription.save();
      }
      return subscription || null;
    }
    throw new Error("Unable to resolve subscription address for Stripe subscription");
  }

  if (!subscription) {
    subscription =
      (await Subscription.findOne({
        user: user._id,
        addressId: address._id,
        status: { $in: ["active", "trialing", "past_due", "unpaid", "incomplete"] },
        $or: [{ stripeSubscriptionId: null }, { stripeSubscriptionId: "" }, { stripeSubscriptionId: { $exists: false } }],
      }).sort({ updatedAt: -1 })) || null;
  }

  if (!subscription) {
    subscription = new Subscription({
      user: user._id,
      userId: user.userId,
      addressId: address._id,
      startDate: toDate(canonicalStripeSubscription.start_date) || new Date(),
      latestPaymentDate: toDate(canonicalStripeSubscription.current_period_start) || new Date(),
      nextPaymentDate: toDate(canonicalStripeSubscription.current_period_end) || new Date(),
    });
  }

  subscription.user = user._id;
  subscription.userId = user.userId;
  subscription.subscriptionType = plan;
  subscription.addressId = address._id;
  subscription.addressSnapshot = {
    line1: address.line1,
    city: address.city,
    state: address.state,
    zip: address.zip,
    county: address.county || "",
  };
  subscription.stripeCustomerId = String(
    canonicalStripeSubscription.customer || user.stripeCustomerId || ""
  );
  subscription.stripeSubscriptionId = canonicalStripeSubscription.id;
  subscription.stripeSubscriptionItemId = item?.id || null;
  subscription.stripePriceId = priceId;
  subscription.stripeCheckoutSessionId =
    stripeCheckoutSessionId || subscription.stripeCheckoutSessionId || null;
  subscription.billingCycle = billingCycle;
  // A membership bought after booking its first visit: that visit may come sooner than the member lead time.
  stampFirstVisitExemption(subscription, metadata);
  subscription.startDate =
    toDate(canonicalStripeSubscription.start_date) || subscription.startDate || new Date();
  const period = handleCurrentPeriodStartEnd(canonicalStripeSubscription);
  const trial = handleTrial(canonicalStripeSubscription);
  const cancellation = handleCancelAtPeriodEnd(canonicalStripeSubscription);
  const invoice = latestInvoiceDetails(canonicalStripeSubscription);

  subscription.latestPaymentDate =
    period.currentPeriodStart ||
    subscription.latestPaymentDate ||
    subscription.startDate ||
    new Date();
  subscription.nextPaymentDate =
    period.currentPeriodEnd ||
    subscription.nextPaymentDate ||
    subscription.latestPaymentDate ||
    new Date();
  subscription.currentPeriodStart = period.currentPeriodStart || subscription.currentPeriodStart || null;
  subscription.currentPeriodEnd = period.currentPeriodEnd || subscription.currentPeriodEnd || null;
  subscription.trialStart = trial.trialStart;
  subscription.trialEnd = trial.trialEnd;
  subscription.status = normalizeStripeStatus(canonicalStripeSubscription.status);
  subscription.accessStatus = deriveAccessStatus(canonicalStripeSubscription);
  subscription.cancelAtPeriodEnd = cancellation.cancelAtPeriodEnd;
  subscription.cancellationDate = cancellation.cancellationDate;
  subscription.latestInvoiceId = invoice.latestInvoiceId;
  subscription.latestInvoiceStatus = invoice.latestInvoiceStatus;
  subscription.latestPaymentIntentStatus = invoice.latestPaymentIntentStatus;
  if (["active", "trialing"].includes(String(subscription.status || "").toLowerCase()) && !subscription.cancelAtPeriodEnd) {
    subscription.cancellationReason = null;
  }
  /* Ended because another subscription for this home replaced it (see REPLACED_BY_METADATA_KEY). */
  if (subscription.status === "canceled" && metadata[REPLACED_BY_METADATA_KEY]) {
    subscription.cancellationReason = "replaced_by_new_subscription";
  }
  subscription.pendingPlan = pendingChange.pendingPlan;
  subscription.pendingBillingCycle = pendingChange.pendingBillingCycle;
  subscription.pendingStripePriceId = pendingChange.pendingStripePriceId;
  subscription.pendingChangeEffectiveDate = pendingChange.pendingChangeEffectiveDate;
  subscription.planPrice = getPlanPrice(plan, billingCycle);
  /*
   * A Stripe subscription is paid, never complimentary. A checkout opened before
   * the owner granted a complimentary membership and paid afterwards adopts
   * that record (the query above); it used to keep the grant's reason and date,
   * so the paid membership still read as complimentary. The grant itself stays
   * in the Admin activity log.
   */
  if (subscription.paymentMethod === "complimentary" || subscription.complimentary?.grantedAt) {
    subscription.complimentary = { reason: "", grantedBy: null, grantedByName: "", grantedAt: null };
  }
  subscription.paymentMethod = "card";

  try {
    await subscription.save();
  } catch (error) {
    /*
     * The home already has an active record backed by another Stripe
     * subscription, and the database allows one. The home stays covered by
     * that record; this is a double-billing problem for a person, not
     * something a retry can fix, so callers alert Admin and move on.
     */
    if (error?.code === 11000 && String(error?.message || "").includes("subscription_one_active_per_address_idx")) {
      const existing = await Subscription.findOne({
        user: user._id,
        addressId: address._id,
        status: { $in: ["active", "trialing"] },
      });
      throw Object.assign(new Error("This home already has an active membership record"), {
        code: HOME_ALREADY_ACTIVE,
        existing,
        stripeSubscription: canonicalStripeSubscription,
      });
    }
    throw error;
  }

  // Retire any other active membership record for the same address that no
  // Stripe subscription backs (legacy and admin-created ones): the record we
  // just synced supersedes it. This is the only place new active state is ever
  // written, so running dedup here covers every code path.
  //
  // A record backed by a DIFFERENT Stripe subscription is never touched. Marking
  // it canceled here would hide a subscription Stripe is still billing; two live
  // Stripe subscriptions for one home is a billing problem for a person to
  // resolve, and checkout surfaces it to Admin (see liveStripeSubscriptionSiblings).
  if (subscription.addressId && ["active", "trialing"].includes(subscription.status)) {
    await Subscription.updateMany(
      {
        user: user._id,
        addressId: subscription.addressId,
        _id: { $ne: subscription._id },
        status: { $in: ["active", "trialing"] },
        $or: [{ stripeSubscriptionId: null }, { stripeSubscriptionId: "" }, { stripeSubscriptionId: { $exists: false } }],
      },
      {
        $set: {
          status: "canceled",
          cancelAtPeriodEnd: false,
          cancellationDate: new Date(),
          cancellationReason: "duplicate_deactivated",
        },
      }
    );
  }

  if (!user.stripeCustomerId && subscription.stripeCustomerId) {
    user.stripeCustomerId = subscription.stripeCustomerId;
    await user.save();
  }

  await syncLegacyUserSubscription(user._id);
  return subscription;
}

async function findUserForStripeCustomerId(stripeCustomerId) {
  if (!stripeCustomerId) return null;
  return User.findOne({ stripeCustomerId: String(stripeCustomerId) });
}

async function syncCustomerFromStripe(stripeCustomerId) {
  if (!stripeCustomerId) return null;
  const customer = await stripe.customers.retrieve(String(stripeCustomerId));
  if (!customer || customer.deleted) return null;

  let user = await findUserForStripeCustomerId(customer.id);
  if (!user && customer.email) {
    // The customer record, never a Fixter account sharing the same email.
    user = await require("./userLookup").findBillingUserByEmail(customer.email);
  }
  if (!user) return null;

  if (!user.stripeCustomerId) {
    await User.collection.updateOne(
      { _id: user._id },
      { $set: { stripeCustomerId: String(customer.id) } }
    );
    user.stripeCustomerId = String(customer.id);
  }

  return user;
}

async function upsertSubscriptionFromStripe(input, options = {}) {
  if (typeof input === "string") {
    const stripeSubscription = await retrieveStripeSubscription(input);
    const stripeCustomerId = String(stripeSubscription?.customer || "");
    const user =
      options.user ||
      (stripeCustomerId ? await syncCustomerFromStripe(stripeCustomerId) : null);
    if (!user) return null;
    return upsertSubscriptionRecordFromStripe({
      stripeSubscription,
      user,
      addressIdHint: options.addressIdHint || null,
      stripeCheckoutSessionId: options.stripeCheckoutSessionId || null,
    });
  }

  return upsertSubscriptionRecordFromStripe(input || {});
}

async function handlePaymentFailure(invoice, stripeSubscription = null, user = null) {
  const resolvedSubscription =
    stripeSubscription ||
    (invoice?.subscription ? await retrieveStripeSubscription(String(invoice.subscription)) : null);
  if (!resolvedSubscription) return null;

  const resolvedUser =
    user ||
    (resolvedSubscription.customer
      ? await syncCustomerFromStripe(String(resolvedSubscription.customer))
      : null);
  if (!resolvedUser) return null;

  const subscription = await upsertSubscriptionRecordFromStripe({
    stripeSubscription: resolvedSubscription,
    user: resolvedUser,
    addressIdHint: resolvedSubscription.metadata?.addressId || null,
  });
  if (!subscription) return null;

  subscription.latestInvoiceId = invoice?.id || subscription.latestInvoiceId || null;
  subscription.latestInvoiceStatus = invoice?.status || subscription.latestInvoiceStatus || null;
  subscription.latestPaymentIntentStatus =
    typeof invoice?.payment_intent === "object"
      ? invoice.payment_intent?.status || subscription.latestPaymentIntentStatus || null
      : subscription.latestPaymentIntentStatus || null;
  if (["past_due", "unpaid", "incomplete_expired"].includes(subscription.status)) {
    subscription.cancellationReason = subscription.cancellationReason || "payment_failed";
  }
  await subscription.save();
  await syncLegacyUserSubscription(resolvedUser._id);
  return subscription;
}

/*
 * Stripe request options for one step of an admin-confirmed change. Every
 * mutating call in one change gets its own key derived from the change's key,
 * so a retried confirm replays each step at Stripe instead of repeating it.
 * Without a key, Stripe is called exactly as before.
 */
function stepOptions(idempotencyKey, step) {
  return idempotencyKey ? { idempotencyKey: `${String(idempotencyKey).slice(0, 200)}:${step}` } : undefined;
}

async function clearStripeSubscriptionSchedule(stripeSubscription, { idempotencyKey = null } = {}) {
  const scheduleId = getStripeScheduleId(stripeSubscription);
  if (!scheduleId) return null;
  await stripe.subscriptionSchedules.release(
    String(scheduleId),
    { preserve_cancel_date: false },
    stepOptions(idempotencyKey, "schedule-release")
  );
  return retrieveStripeSubscription(stripeSubscription.id);
}

async function applyStripeSubscriptionUpgrade({
  stripeSubscription,
  subscription,
  user,
  addressId,
  nextPriceId,
  idempotencyKey = null,
}) {
  const previousPendingChange = getPendingPlanChange(stripeSubscription);
  const activeStripeSubscription = await clearStripeSubscriptionSchedule(stripeSubscription, { idempotencyKey });
  const upgradeTarget = activeStripeSubscription || stripeSubscription;
  const upgradeItem = getStripeSubscriptionItemForRecord({
    subscription,
    stripeSubscription: upgradeTarget,
  });

  if (!upgradeItem?.id) {
    throw new Error("Stripe subscription item not found");
  }

  let updatedStripeSubscription;
  try {
    updatedStripeSubscription = await stripe.subscriptions.update(
      upgradeTarget.id,
      {
        proration_behavior: "always_invoice",
        payment_behavior: "pending_if_incomplete",
        items: [{ id: upgradeItem.id, price: nextPriceId }],
        expand: ["items.data.price", "schedule", "latest_invoice.payment_intent"],
      },
      stepOptions(idempotencyKey, "upgrade")
    );
  } catch (error) {
    if (previousPendingChange.pendingStripePriceId) {
      const restoredSubscription = await retrieveStripeSubscription(upgradeTarget.id);
      await scheduleStripeSubscriptionDowngrade({
        stripeSubscription: restoredSubscription,
        subscription,
        user,
        addressId: String(addressId),
        nextPriceId: previousPendingChange.pendingStripePriceId,
        idempotencyKey: idempotencyKey ? `${idempotencyKey}:restore` : null,
      });
    }
    throw error;
  }

  if (updatedStripeSubscription.pending_update) {
    if (previousPendingChange.pendingStripePriceId) {
      const restoredSubscription = await retrieveStripeSubscription(upgradeTarget.id);
      await scheduleStripeSubscriptionDowngrade({
        stripeSubscription: restoredSubscription,
        subscription,
        user,
        addressId: String(addressId),
        nextPriceId: previousPendingChange.pendingStripePriceId,
        idempotencyKey: idempotencyKey ? `${idempotencyKey}:restore` : null,
      });
    }

    const invoice =
      updatedStripeSubscription.latest_invoice &&
      typeof updatedStripeSubscription.latest_invoice !== "string"
        ? updatedStripeSubscription.latest_invoice
        : null;
    const paymentIntent =
      invoice?.payment_intent && typeof invoice.payment_intent !== "string"
        ? invoice.payment_intent
        : null;

    const error = new Error(
      paymentIntent?.status === "requires_action"
        ? "Stripe requires additional payment confirmation before the upgrade can be applied. Your current plan is unchanged."
        : "Stripe could not complete the prorated upgrade charge. Your current plan is unchanged."
    );
    error.statusCode = 402;
    error.code = "stripe_upgrade_payment_incomplete";
    throw error;
  }

  try {
    await stripe.subscriptions.update(
      updatedStripeSubscription.id,
      {
        metadata: {
          ...(upgradeTarget.metadata || {}),
          addressId: String(addressId),
          userId: String(user.userId || user._id),
          localSubscriptionId: String(subscription._id),
        },
      },
      stepOptions(idempotencyKey, "metadata")
    );
  } catch (metadataError) {
    console.warn(
      JSON.stringify({
        level: "warn",
        event: "subscription_upgrade_metadata_sync_failed",
        scope: "stripe_subscription_management",
        stripeSubscriptionId: updatedStripeSubscription.id,
        userId: String(user._id),
        addressId: String(addressId),
        message: metadataError?.message || "Unable to update Stripe subscription metadata",
      })
    );
  }

  return retrieveStripeSubscription(updatedStripeSubscription.id);
}

async function scheduleStripeSubscriptionDowngrade({
  stripeSubscription,
  subscription,
  user,
  addressId,
  nextPriceId,
  idempotencyKey = null,
}) {
  const item = getStripeSubscriptionItemForRecord({ subscription, stripeSubscription });
  if (!item?.id || !item?.price?.id) {
    throw new Error("Stripe subscription item not found");
  }

  let scheduleId = getStripeScheduleId(stripeSubscription);
  let schedule = scheduleId ? await retrieveStripeSubscriptionSchedule(scheduleId) : null;

  if (!schedule) {
    schedule = await stripe.subscriptionSchedules.create(
      { from_subscription: stripeSubscription.id },
      stepOptions(idempotencyKey, "schedule-create")
    );
    scheduleId = schedule.id;
    schedule = await retrieveStripeSubscriptionSchedule(scheduleId);
  }

  const scheduleMetadata = {
    ...(schedule?.metadata || {}),
    addressId: String(addressId),
    userId: String(user.userId || user._id),
    localSubscriptionId: String(subscription._id),
  };

  await stripe.subscriptionSchedules.update(String(scheduleId), {
    end_behavior: "release",
    metadata: scheduleMetadata,
    phases: [
      {
        start_date: stripeSubscription.current_period_start,
        end_date: stripeSubscription.current_period_end,
        items: [{ price: item.price.id, quantity: item.quantity || 1 }],
        metadata: scheduleMetadata,
        proration_behavior: "none",
      },
      {
        start_date: stripeSubscription.current_period_end,
        items: [{ price: nextPriceId, quantity: item.quantity || 1 }],
        metadata: scheduleMetadata,
        proration_behavior: "none",
      },
    ],
  }, stepOptions(idempotencyKey, "schedule-update"));

  return retrieveStripeSubscription(stripeSubscription.id);
}

async function getOwnedSubscriptionForAddress({ userId, addressId, statuses = null }) {
  const query = {
    user: userId,
    addressId,
  };

  if (Array.isArray(statuses) && statuses.length) {
    query.status = { $in: statuses };
  }

  /*
   * A home can hold more than one record - a past-due membership beside the one
   * that replaced it - so "most recently touched" is not good enough: whichever
   * a background sync wrote last would win. The record that grants access wins.
   */
  const candidates = await Subscription.find(query).sort({ updatedAt: -1 });
  return selectCurrentSubscription(candidates);
}

module.exports = {
  stripe,
  hasStripeSecretKey,
  ANNUAL_MONTHS_CHARGED,
  PLAN_CATALOG,
  PLAN_PRICES,
  PLAN_ANNUAL_PRICES,
  PRICE_MAP: LEGACY_PRICE_MAP,
  LEGACY_PRICE_MAP,
  RETIRED_PRICE_IDS,
  PRICE_LOOKUP,
  normalizePlanType,
  normalizeBillingCycle,
  getPriceId: getLegacyPriceId,
  getLegacyPriceId,
  resolveStripePriceId,
  getPlanAndBillingFromPrice,
  mapStripePriceToPlan,
  normalizeStripeStatus,
  ENDED_STRIPE_STATUSES,
  BILLING_STRIPE_STATUSES,
  PAYMENT_RECOVERY_STATUSES,
  REPLACED_BY_METADATA_KEY,
  HOME_ALREADY_ACTIVE,
  isAdoptableRecord,
  billingStripeSubscriptionsForAddress,
  deriveAccessStatus,
  subscriptionGrantsAccess,
  compareSubscriptionAccess,
  selectCurrentSubscription,
  subscriptionSelectionDiagnostics,
  verifySubscriptionAccess,
  reconcileActiveStripeSubscriptions,
  handleCancelAtPeriodEnd,
  handleCurrentPeriodStartEnd,
  handleTrial,
  handlePaymentFailure,
  getPlanPrice,
  getPlanRank,
  classifyPlanChange,
  toDate,
  serializeSubscription,
  syncLegacyUserSubscription,
  resolveUserStripeCustomerId,
  syncCustomerFromStripe,
  retrieveStripeSubscription,
  resolveStripeSubscriptionForRecord,
  getStripeSubscriptionItemForRecord,
  clearStripeSubscriptionSchedule,
  applyStripeSubscriptionUpgrade,
  scheduleStripeSubscriptionDowngrade,
  upsertSubscriptionFromStripe,
  getOwnedSubscriptionForAddress,
  getPendingPlanChange,
  getStripeScheduleId,
  stripeStepOptions: stepOptions,
};
