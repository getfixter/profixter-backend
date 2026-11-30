const express = require("express");
const router = express.Router();
const { isAddressInServiceArea, outOfServiceAreaVisitMessage } = require("../utils/serviceArea");
const auth = require("../middleware/auth");
const mongoose = require("mongoose");
const User = require("../models/User");
const { CLIENT_URL, CheckoutRefusal, openMembershipCheckout } = require("../utils/membershipCheckout");
const { createSignInHold, reservationEngineEnabled } = require("../utils/slotReservationService");
const {
  readFirstVisit,
  firstVisitExemptionEligible,
  checkoutExpiry,
  holdMinutesForCheckout,
  firstVisitCheckoutMetadata,
  tagHoldWithCheckout,
} = require("../utils/membershipFirstVisit");
const { draftForCheckout, attachDraftToCheckout } = require("../utils/membershipFirstVisitFulfillment");
const {
  WELCOME_OFFER_PERCENT,
  WELCOME_CHECKOUT_LIFETIME_S,
  WELCOME_OFFER_CYCLES,
  welcomeOfferStatus,
  activateCampaignOffer,
  campaignInfo,
  firstPaymentCents,
  planPriceCents,
  ensureWelcomeCoupon,
} = require("../utils/welcomeOffer");

function getClientIp(req) {
  const forwardedFor = req.headers["x-forwarded-for"];
  if (forwardedFor) return String(forwardedFor).split(",")[0].trim();
  return req.socket?.remoteAddress || "";
}

const { browserIdsFrom } = require("../utils/metaBrowserIds");
const { funnelFromBody, funnelMetadata, recordServerEvent } = require("../utils/analytics/funnelEvents");

function getCookie(req, name) {
  const cookie = req.headers.cookie || "";
  const parts = cookie.split(";").map((part) => part.trim());
  const found = parts.find((part) => part.startsWith(name + "="));
  return found ? decodeURIComponent(found.split("=").slice(1).join("=")) : null;
}

function logCheckout(level, event, details = {}) {
  const payload = JSON.stringify({
    level,
    event,
    scope: "stripe_checkout",
    ...details,
  });
  if (level === "error") console.error(payload);
  else if (level === "warn") console.warn(payload);
  else console.log(payload);
}

/* The home the offer is being asked about: one on the account, or one typed in Book a Handyman. */
function offerAddress(user, { addressId, line1, zip }) {
  if (addressId && mongoose.isValidObjectId(addressId)) {
    const home = (user.addresses || []).find((a) => String(a._id) === String(addressId));
    if (home) return { line1: home.line1, zip: home.zip };
  }
  if (line1 && zip) return { line1: String(line1).slice(0, 200), zip: String(zip).slice(0, 10) };
  return null;
}

/*
 * The new-customer welcome offer, as this customer may have it right now. The
 * screen counts down from expiresAt against serverNow, so the browser's own
 * clock never decides anything; checkout asks the same question again.
 */
/*
 * The answer the screen counts down from: eligibility, the window's end and
 * the server clock, and every plan's live price with its first-payment price.
 */
async function offerBody(user, query) {
  const status = await welcomeOfferStatus({ user, address: offerAddress(user, query || {}) });
  const body = { eligible: status.eligible, serverNow: new Date().toISOString(), percentOff: WELCOME_OFFER_PERCENT, reason: status.reason || "" };
  if (!status.eligible) return body;
  const prices = await planPriceCents();
  const plans = {};
  for (const [plan, cents] of Object.entries(prices)) {
    plans[plan] = {
      ...(cents.monthly != null ? { monthlyCents: cents.monthly, firstMonthCents: firstPaymentCents(cents.monthly) } : {}),
      ...(cents.annual != null ? { annualCents: cents.annual, firstYearCents: firstPaymentCents(cents.annual) } : {}),
    };
  }
  if (!Object.keys(plans).length) return { ...body, eligible: false };
  const campaign = campaignInfo(status.source);
  return {
    ...body,
    expiresAt: status.expiresAt.toISOString(),
    source: status.source,
    label: campaign ? campaign.label : "Welcome Offer",
    cycles: WELCOME_OFFER_CYCLES,
    plans,
  };
}

router.get("/welcome-offer", auth, async (req, res) => {
  try {
    const user = await User.findById(req.user.id).lean();
    if (!user) return res.status(404).json({ message: "User not found" });
    return res.json(await offerBody(user, req.query));
  } catch (error) {
    logCheckout("warn", "welcome_offer_status_failed", { message: error?.message || String(error) });
    // No offer is the safe answer: the regular price is always honest.
    return res.json({ eligible: false, serverNow: new Date().toISOString(), percentOff: WELCOME_OFFER_PERCENT });
  }
});

/*
 * A campaign's public facts, for its landing page: is it still running, and
 * until when. Nothing personal, nothing started.
 */
router.get("/welcome-offer/campaign/:id", (req, res) => {
  const campaign = campaignInfo(req.params.id);
  if (!campaign) return res.status(404).json({ active: false });
  return res.json({ id: campaign.id, label: campaign.label, active: campaign.active, endsAt: campaign.endsAt.toISOString(), percentOff: WELCOME_OFFER_PERCENT });
});

/*
 * The signed-in customer opened a campaign offer: their ten minutes start now,
 * once (utils/welcomeOffer.js activateCampaignOffer). Then the same answer as
 * GET /welcome-offer. A preview or a sent message never reaches here - it
 * needs the customer's own session.
 */
router.post("/welcome-offer/activate", auth, async (req, res) => {
  try {
    const user = await User.findById(req.user.id).lean();
    if (!user) return res.status(404).json({ message: "User not found" });
    const result = await activateCampaignOffer({ user, campaignId: req.body?.campaign, address: offerAddress(user, req.body || {}) });
    const body = await offerBody(user, req.body);
    return res.json({ ...body, activation: result.reason || "activated", campaign: result.campaign ? { id: result.campaign.id, active: result.campaign.active, endsAt: result.campaign.endsAt.toISOString() } : null });
  } catch (error) {
    logCheckout("warn", "welcome_offer_activate_failed", { message: error?.message || String(error) });
    return res.json({ eligible: false, serverNow: new Date().toISOString(), percentOff: WELCOME_OFFER_PERCENT });
  }
});

/*
 * The customer's own "Buy". Every protection against billing a home twice
 * lives in utils/membershipCheckout.js, which Admin's phone sales and payment
 * links use too; this route only supplies who is buying and their tracking.
 */
router.post("/create-checkout-session", auth, async (req, res) => {
  const { plan, addressId, billingCycle } = req.body;
  // The customer was shown the welcome price: never open a checkout at another price without telling them.
  const expectsWelcome = req.body?.welcomeOffer === true;
  try {
    /*
     * A friend's referral (/r/<code>) the browser still holds: recorded before
     * the checkout opens, so it rides on the subscription's metadata and the
     * reward follows the payment, promotion code or not. Never blocks a checkout.
     */
    const carried = require("../utils/referrals/engine").referralFromBody(req.body);
    if (carried) {
      const buyer = await User.findById(req.user.id).lean();
      if (buyer) await require("../utils/referrals/engine").bindReferral({ user: buyer, code: carried.code, capturedAt: carried.capturedAt, via: "checkout" });
    }
    let welcomeOffer = null;
    if (WELCOME_OFFER_CYCLES.includes(String(billingCycle || "monthly").toLowerCase())) {
      const user = await User.findById(req.user.id).lean();
      const status = user ? await welcomeOfferStatus({ user, address: offerAddress(user, { addressId }) }) : { eligible: false };
      if (status.eligible) {
        try {
          welcomeOffer = { couponId: await ensureWelcomeCoupon(), lifetimeSeconds: WELCOME_CHECKOUT_LIFETIME_S, required: expectsWelcome };
        } catch (error) {
          logCheckout("error", "welcome_offer_coupon_unavailable", { message: error?.message || String(error) });
        }
      }
      if (expectsWelcome && !welcomeOffer) {
        const ended = status.reason === "expired";
        return res.status(409).json({
          code: ended ? "WELCOME_OFFER_ENDED" : "WELCOME_OFFER_UNAVAILABLE",
          message: ended
            ? "The 20% offer has ended. The prices shown now are the regular prices."
            : status.reason === "home_redeemed"
              ? "This home has already used the 20% offer, so it doesn't apply again. The prices shown now are the regular prices."
              : status.reason === "redeemed"
                ? "This account has already used the 20% offer. The prices shown now are the regular prices."
                : "The 20% offer isn't available for this account. The prices shown now are the regular prices.",
        });
      }
    }
    /*
     * Booked before paying (utils/membershipFirstVisit): the time they chose is
     * held through the Stripe page, which expires with it. A time that is gone
     * refuses the checkout, so nobody pays for a visit we cannot keep.
     */
    const firstVisit = readFirstVisit(req.body?.firstVisit);
    let firstVisitMetadata = {};
    let firstVisitDraft = null;
    let firstVisitHoldToken = "";
    let firstVisitHoldExpiresAt = null;
    if (firstVisit) {
      /*
       * A membership that books its first visit (2026-11-19): only for a home
       * we serve, checked here as for every other booking (utils/serviceArea),
       * before any time is held or page opened. Buying a plan without booking
       * a visit is unchanged.
       */
      const buyer = await User.findById(req.user.id).select("addresses").lean();
      const home = (buyer?.addresses || []).find((a) => String(a._id) === String(addressId));
      if (home && !isAddressInServiceArea(home)) {
        return res.status(400).json({ code: "OUT_OF_SERVICE_AREA", message: outOfServiceAreaVisitMessage(), field: "address" });
      }
      if (firstVisit.slotStart <= new Date()) {
        return res.status(409).json({ code: "SLOT_UNAVAILABLE", message: "That time has passed. Pick another - everything else is saved." });
      }
      firstVisitHoldToken = firstVisit.holdToken;
      if (reservationEngineEnabled()) {
        // An older checkout page for this visit must not free the hold when it expires.
        await tagHoldWithCheckout(firstVisit.holdToken, null);
        try {
          const hold = await createSignInHold({ slotStart: firstVisit.slotStart, token: firstVisit.holdToken || null, minutes: holdMinutesForCheckout() });
          firstVisitHoldToken = hold.token;
          firstVisitHoldExpiresAt = hold.holdExpiresAt;
        } catch (error) {
          if (error?.code === "SLOT_UNAVAILABLE") {
            return res.status(409).json({ code: "SLOT_UNAVAILABLE", message: "That time was just taken. Pick another - everything else is saved." });
          }
          throw error;
        }
      }
      firstVisitMetadata = firstVisitCheckoutMetadata({
        exempt: await firstVisitExemptionEligible(req.user.id),
        requestedDate: firstVisit.requestedDate,
        requestedTime: firstVisit.requestedTime,
        holdToken: firstVisitHoldToken,
      });
      /*
       * The saved visit this payment books (utils/membershipFirstVisitFulfillment):
       * the webhook books it when Stripe confirms the payment, with or without
       * the customer coming back. It must be theirs, for this home and time.
       */
      if (req.body?.firstVisit?.draftId) {
        firstVisitDraft = await draftForCheckout({
          draftId: String(req.body.firstVisit.draftId),
          userId: req.user.id,
          addressId,
          requestedDate: firstVisit.requestedDate,
          requestedTime: firstVisit.requestedTime,
        });
        if (!firstVisitDraft) {
          return res.status(409).json({ code: "FIRST_VISIT_DRAFT_INVALID", message: "Your visit details changed. Please review them and continue again." });
        }
        firstVisitMetadata.firstVisitDraftId = String(firstVisitDraft._id);
      }
    }
    /*
     * The membership funnel's pseudonymous session (utils/analytics/funnelEvents):
     * carried on the Stripe session and subscription as pf_*, so the webhook's
     * verified payment joins the visit that led to it. Nothing personal.
     */
    const funnel = funnelFromBody(req.body?.funnel);
    const funnelMeta = funnelMetadata(funnel);
    const returnTo = String(req.body?.returnTo || "");
    const { session, eventId, trialEndUnix, welcomeOfferApplied } = await openMembershipCheckout({
      userId: req.user.id,
      plan,
      billingCycle,
      addressId,
      welcomeOffer,
      ...(firstVisit || funnel ? { metadata: { ...firstVisitMetadata, ...funnelMeta } } : {}),
      ...(firstVisit ? { expiresAt: checkoutExpiry() } : {}),
      /*
       * Started from Book a Handyman: the confirmation page still runs (it
       * fires the Subscribe the ad accounts count) and then hands the
       * customer back to finish booking the visit they already described.
       */
      /*
       * The welcome entry (2026-11-19, frontend WelcomeFlow) pays the same way and
       * lands on the same confirmation, which finishes the visit in Book a
       * Handyman; only a canceled page goes back to the welcome flow it came from.
       */
      /*
       * The membership homepage's purchase path (/join, 2026-12): the confirmation
       * page shows the membership and the first visit together; a canceled page
       * goes back to the review step with everything kept.
       */
      ...(returnTo === "join"
        ? {
            successUrl: `${CLIENT_URL}/confirmationpage?session_id={CHECKOUT_SESSION_ID}&next=join`,
            cancelUrl: `${CLIENT_URL}/join?step=review&canceled=1`,
          }
        : {}),
      ...(["handyman", "welcome"].includes(returnTo)
        ? {
            successUrl: `${CLIENT_URL}/confirmationpage?session_id={CHECKOUT_SESSION_ID}&next=handyman`,
            cancelUrl: String(req.body?.returnTo) === "welcome" ? `${CLIENT_URL}/start?canceled=membership` : `${CLIENT_URL}/book/handyman?canceled=membership`,
          }
        : {}),
      tracking: {
        // The browser sends its Meta cookies in the body: the site and the API
        // are different origins, so the cookies themselves never arrive here.
        fbp: browserIdsFrom(req.body).fbp || getCookie(req, "_fbp"),
        fbc: browserIdsFrom(req.body).fbc || getCookie(req, "_fbc"),
        sourceUrl: browserIdsFrom(req.body).sourceUrl || req.headers.referer || `${CLIENT_URL}/`,
        clientIp: getClientIp(req),
        userAgent: req.headers["user-agent"] || "",
      },
    });
    if (firstVisitHoldToken) await tagHoldWithCheckout(firstVisitHoldToken, session.id).catch(() => null);
    // A Stripe page actually exists now: the funnel's checkout_started, once per page.
    await recordServerEvent({
      name: "checkout_started",
      sid: funnel?.sid || null,
      checkoutSessionId: session.id,
      plan: String(plan || "").toLowerCase(),
      cycle: String(billingCycle || "monthly").toLowerCase(),
      test: !!funnel?.test || session.livemode === false,
      dedupeKey: `checkout_started|${session.id}`,
    });
    if (firstVisitDraft) await attachDraftToCheckout(firstVisitDraft, { checkoutSessionId: session.id, holdToken: firstVisitHoldToken });
    return res.status(200).json({
      url: session.url,
      eventId,
      sessionId: session.id,
      // The hold may have been renewed under a new token (an expired one cannot be extended).
      ...(firstVisit ? { holdToken: firstVisitHoldToken || null, holdExpiresAt: firstVisitHoldExpiresAt, firstVisitExempt: firstVisitMetadata.firstVisitExempt === "1" } : {}),
      // So the screen can say when the first charge happens instead of
      // leaving the customer to discover it on a statement.
      billingStartsAt: trialEndUnix ? new Date(trialEndUnix * 1000).toISOString() : null,
      welcomeOfferApplied: !!welcomeOfferApplied,
    });
  } catch (error) {
    if (error instanceof CheckoutRefusal) return res.status(error.status).json(error.body);
    logCheckout("error", "subscription_checkout_route_failed", { message: error?.message || String(error) });
    return res.status(500).json({
      message: "Unable to start secure checkout right now. Please try again.",
      code: "CHECKOUT_SESSION_CREATE_FAILED",
    });
  }
});

module.exports = router;
