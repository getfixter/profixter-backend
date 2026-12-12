// routes/bookings.js
const adminSubjects = require("../utils/adminSubjects");
const generalFixterNotify = require("../utils/generalFixterNotify");
const smsNotify = require("../utils/sms/smsNotifications");
const {
  findActiveGift,
  syntheticGiftSubscription,
} = require("../utils/gifts/giftAccess");
const express = require("express");
const router = express.Router();
const multer = require("multer");
const mongoose = require("mongoose");
const moment = require("moment-timezone");

const Booking = require("../models/Booking");
const {
  firstVisitExemptionActive,
  claimFirstVisitExemption,
  releaseFirstVisitExemption,
  attachFirstVisitBooking,
} = require("../utils/membershipFirstVisit");
const {
  createFirstVisitDraft,
  fulfillFirstVisitDraft,
  closeFirstVisitDraftsFor,
  firstVisitDraftView,
} = require("../utils/membershipFirstVisitFulfillment");
const MembershipFirstVisitDraft = require("../models/MembershipFirstVisitDraft");
const User = require("../models/User");
const { contactRequiredBody, missingBookingContact } = require("../utils/bookingContact");
const Subscription = require("../models/Subscription");
const VisitEntitlement = require("../models/VisitEntitlement");
const CalendarConfig = require("../models/CalendarConfig");
const SlotCounter = require("../models/SlotCounter");
const {
  snapshot: bookingSnapshot,
  logBookingChanges,
  logBookingCreated,
} = require("../utils/bookingHistory");

const auth = require("../middleware/auth");
const { ensureNotBlacklisted } = require("../middleware/blacklist");
const mail = require("../utils/emailService");
const { deletePublicObjects, putPublicObject } = require("../utils/s3");
const { libraryLabel, readLibraryReference } = require("../utils/bookingLibrary");
const { syncLeadFromBooking } = require("../utils/freeVisit/guestVisit");
const {
  CUSTOMER_MESSAGES: FREE_VISIT_MESSAGES,
  acquireFreeVisitLock,
  blockedError: freeVisitBlockedError,
  checkFreeVisitEligibility,
} = require("../utils/freeVisit/eligibility");

/*
 * The lifetime free-visit rule's refusal, in the codes the booker already
 * understands: INTRO_VISIT_CONSUMED shows "used", INTRO_VISIT_CLAIMED "booked".
 */
/*
 * What a repeated online free-visit submit gets back: the booking the first
 * press made, in the same shape as a fresh one, so the browser shows the same
 * confirmation however many times the request arrived.
 */
function bookingCreatedBody(booking, extra = {}) {
  return {
    message: "Booking created",
    ...extra,
    booking: {
      bookingNumber: booking.bookingNumber,
      service: booking.service,
      date: new Date(booking.date).toISOString(),
      time: moment.tz(booking.date, "America/New_York").format("HH:mm"),
      status: booking.status || "Pending",
    },
  };
}

function readClientKey(value) {
  const key = String(value || "");
  return /^[A-Za-z0-9_-]{8,64}$/.test(key) ? key : "";
}

function freeVisitRefusal(result) {
  return {
    code: result.code === "FREE_VISIT_USED" ? "INTRO_VISIT_CONSUMED" : "INTRO_VISIT_CLAIMED",
    message: FREE_VISIT_MESSAGES[result.code] || "Your free first visit is not available.",
  };
}
const {
  MAX_PHOTO_BYTES,
  MAX_PHOTOS,
  ensureSanitized,
  sanitizeUploadedPhotos,
  stemOf,
} = require("../utils/imageSanitizer");
const {
  subscriptionGrantsAccess,
  hasStripeSecretKey,
  resolveUserStripeCustomerId,
  stripe,
  verifySubscriptionAccess,
} = require("../utils/subscriptionManagement");
const {
  MEMBER_VISIT_LEAD_ERROR_CODE,
  bookingYMD,
  earliestMemberVisitYMD,
  isBeforeEarliestMemberVisit,
  memberVisitLeadMessage,
} = require("../utils/bookingLeadTime");
const {
  cancelBookingWithReservation,
  consumeSignInHold,
  createBookingWithReservation,
  createSignInHold,
  isTerminalBookingStatus,
  releaseSignInHold,
  reservationEngineEnabled,
  SIGN_IN_HOLD_MINUTES,
} = require("../utils/slotReservationService");
const { rateLimit: holdRateLimit } = require("../utils/rateLimit");
const { clientIp: holdClientIp } = require("../utils/auth/clientIp");
const {
  suggestNextAvailableSlots,
} = require("../utils/customerCalendarService");
const {
  INTRO_VISIT_STATUS,
  INTRO_VISIT_SERVICE,
  getIntroVisitState,
  claimIntroVisitAtomic,
  attachBookingToClaim,
  releaseIntroVisitClaim,
} = require("../utils/introVisitEligibility");
const {
  isAddressInServiceArea,
  outOfServiceAreaMessage,
  outOfServiceAreaVisitMessage,
} = require("../utils/serviceArea");
const {
  getOneTimeVisitSettings,
  publicOneTimeVisitSettings,
  validateOneTimeTask,
} = require("../utils/oneTimeVisitSettings");
const { paidVisitCheckoutTimes } = require("../utils/oneTimeVisitPaymentFlow");
const {
  getFullDayVisitSettings,
  publicFullDayVisitSettings,
} = require("../utils/fullDayVisitSettings");
const {
  FULL_DAY_PRODUCT_KIND,
  FULL_DAY_SERVICE,
  assertFullDayBookable,
  createFullDayBooking,
  fullDayAvailabilityForRange,
  releaseFullDayCapacity,
} = require("../utils/fullDayVisitService");
const {
  consumeIncludedFullDay,
  consumeLoyaltyFullDay,
  includedFullDayState,
  loyaltyFullDayState,
  restoreFullDayBenefit,
} = require("../utils/fullDayEntitlements");
const { effectivePlanForSubscription } = require("../utils/loyalty/effectivePlan");
const { checkoutMetadataFrom } = require("../utils/metaBrowserIds");
const {
  uploadAppointmentPhotos,
  storeAppointmentImages,
} = require("../utils/bookingAttachments");
const {
  actorSnapshot,
  appendPublicNote,
  appendContentUpdate,
  canCustomerAddAppointmentDetails,
} = require("../utils/bookingContentUpdates");
const {
  ensureVisitEntitlementIndexesOnce,
} = require("../utils/visitEntitlementIndexSafety");

const BOOKINGS_ROUTE_VERSION = "v5.1-capacity-gated";
console.log("Loaded routes/bookings.js", BOOKINGS_ROUTE_VERSION);
const CLIENT_URL = process.env.CLIENT_URL || "https://www.profixter.com";

router.get("/__version", (_req, res) => res.json({ v: BOOKINGS_ROUTE_VERSION }));

/* ---------- Upload config ---------- */
const S3_BUCKET = process.env.S3_BUCKET;
const S3_PREFIX = (process.env.S3_PREFIX || "uploads").replace(/\/+$/, "");
const storage = multer.memoryStorage();
const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    /*
     * 20 MB covers any phone photograph, including 48 MP frames, while ten
     * 50 MB files at once was a quarter of this instance's memory before a
     * single one had been decoded.
     */
    fileSize: MAX_PHOTO_BYTES,
    files: MAX_PHOTOS,
  },
});

const safeName = (name) =>
  name
    .normalize("NFKD")
    .replace(/[^\w.\-]+/g, "_")
    .replace(/_+/g, "_")
    .slice(0, 120);

async function uploadBookingImages({ files = [], bookingDate, bookingNumber }) {
  const images = [];
  const uploadedS3Keys = [];
  const yyyy = bookingDate.getFullYear();
  const mm = String(bookingDate.getMonth() + 1).padStart(2, "0");
  const dd = String(bookingDate.getDate()).padStart(2, "0");
  const formattedDate = `${yyyy}-${mm}-${dd}`;

  if (S3_BUCKET) {
    const baseKey = `${S3_PREFIX}/${formattedDate}/booking-${bookingNumber}`;

    /*
     * Sanitize the whole batch first, then write. A file that turns out not to
     * be an image rejects the request before anything has been stored, so
     * there is never a half-uploaded set of photos to go back and delete.
     */
    const prepared = [];
    for (const f of files || []) prepared.push(await ensureSanitized(f));

    for (let i = 0; i < (files || []).length; i += 1) {
      const f = files[i];
      const ready = prepared[i];
      const stem = safeName(stemOf(f.originalname));
      const key = `${baseKey}/${Date.now()}-${stem}${ready.ext}`;
      const url = await putPublicObject({
        Bucket: S3_BUCKET,
        Key: key,
        Body: ready.buffer,
        /* What we produced, not what the upload claimed to be. */
        ContentType: ready.contentType,
      });
      uploadedS3Keys.push(key);
      images.push(url);
    }
  } else {
    for (const f of files || []) {
      images.push(`local://${safeName(f.originalname)}`);
    }
  }

  return { images, uploadedS3Keys };
}

async function releaseLegacySlotCounter(bookingDate, cfg) {
  const tz = cfg?.timezone || "America/New_York";
  const ymd = ymdInTZ(new Date(bookingDate), tz);
  const hh = hhmmInTZ(new Date(bookingDate), tz);
  await SlotCounter.updateOne({ ymd, time: hh }, { $inc: { count: -1 } });
}

/* ---------- TZ helpers ---------- */
const ymdInTZ = (d, tz) =>
  new Intl.DateTimeFormat("en-CA", { timeZone: tz }).format(d);
const hhmmInTZ = (d, tz) =>
  new Intl.DateTimeFormat("en-GB", {
    timeZone: tz,
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(d);

/**
 * The plan to gate booking on, and how many appointments it allows.
 *
 * Reads the effective plan rather than subscriptionType, so a member part-way
 * through a Loyalty tier upgrade gets the capacity the higher plan allows while
 * still paying for their own. That is the only plan-driven entitlement the
 * booking system enforces today, and routing it through the same seam as
 * everything else means a benefit added to a plan later is inherited by the
 * loyalty reward without this feature being touched.
 *
 * Falls back to the paid plan if the loyalty lookup fails: booking must never
 * depend on it.
 */
async function resolvePlanCapacity(activeSub) {
  const paidPlan = String(activeSub?.subscriptionType || "").toLowerCase();
  if (!activeSub) return { plan: "", paidPlan: "", bookingLimit: 0, loyaltyUpgrade: null };

  const effective = await effectivePlanForSubscription(activeSub);
  const plan = effective.plan || paidPlan;

  return {
    plan,
    paidPlan,
    bookingLimit: plan === "basic" ? 1 : plan ? 2 : 0,
    loyaltyUpgrade:
      effective.source === "loyalty" ? { plan: effective.plan, until: effective.until } : null,
  };
}

async function resolveBookingSubscription(user, address, options = {}) {
  const hasAnyAddressSubs = await Subscription.exists({
    user: user._id,
    addressId: { $nin: [null, undefined] },
  });

  let candidate = await Subscription.findOne({
    user: user._id,
    addressId: address._id,
    status: { $in: ["active", "trialing"] },
  }).sort({ updatedAt: -1 });

  if (!candidate && !hasAnyAddressSubs) {
    const addrless = await Subscription.findOne({
      user: user._id,
      addressId: { $in: [null, undefined] },
      status: { $in: ["active", "trialing"] },
    }).sort({ updatedAt: -1 });

    if (
      addrless &&
      user.defaultAddressId &&
      String(user.defaultAddressId) === String(address._id)
    ) {
      candidate = addrless;
    }
  }

  /*
   * No paid membership. Before giving up, check for a gift.
   *
   * Ordered second on purpose: a paying member must resolve to their own
   * subscription exactly as before, so this branch is unreachable for
   * anybody who has one and their behaviour cannot move.
   *
   * Whether the gift is live is computed from its dates here and now, not
   * read from a flag a background job was supposed to set — so a late or
   * missed lifecycle sweep can never stop somebody booking with a gift
   * they hold.
   */
  if (!candidate) {
    const gift = await findActiveGift(user._id, address._id);
    if (gift) {
      return {
        subscription: syntheticGiftSubscription(gift),
        staleSubscription: false,
        reason: "gift_access_valid",
        isGift: true,
      };
    }
    return { subscription: null, staleSubscription: false, reason: "not_found" };
  }

  if (!options.verifyStripe || !candidate.stripeSubscriptionId) {
    const grantsAccess = subscriptionGrantsAccess(candidate);
    return {
      subscription: grantsAccess ? candidate : null,
      staleSubscription: !grantsAccess,
      reason: grantsAccess ? "local_access_valid" : "local_access_inactive",
    };
  }

  const verification = await verifySubscriptionAccess(candidate, {
    source: "booking_access",
  });
  return {
    subscription: verification.grantsAccess ? verification.subscription : null,
    staleSubscription: !verification.grantsAccess,
    reason: verification.reason,
  };
}

/* ---------- GET /api/bookings (all user bookings) ---------- */
router.get("/", auth, async (req, res) => {
  try {
    /*
     * A visit booked as a guest (the homepage form) while this customer was
     * already signed in is joined here, so it appears without signing in
     * again. Same rule as sign-in (utils/freeVisit/guestLink): only on a
     * phone or email this account has proved, never past an email owned by
     * another account or a phone another customer proved. Never fails the list.
     */
    let justLinked = new Set();
    try {
      const me = await User.findById(req.user.id).select("_id role userId phone email phoneVerifiedAt emailVerifiedAt").lean();
      const { linkGuestFreeVisitIds } = require("../utils/freeVisit/guestLink");
      justLinked = new Set((await linkGuestFreeVisitIds(me, { via: "my_visits" })).map(String));
    } catch (error) {
      console.error("GET /bookings guest link failed:", error?.message || error);
    }

    const bookings = await Booking.find({ user: req.user.id })
      .select(
        "-assignedFixterId -assignedFixterName -assignedFixterEmail -assignedFixterPosition -slotReservationId -adminNote -contentUpdates"
      )
      .sort({ date: 1 })
      .lean();

    /*
     * A free visit's card offers "Upgrade to a handyman visit", and says how
     * an upgrade already under way stands (utils/freeVisit/conversion.js).
     * The server decides; the card only shows it. Nothing internal is sent.
     */
    try {
      const conv = require("../utils/freeVisit/conversion");
      const FreeVisitConversion = require("../models/FreeVisitConversion");
      const relevant = bookings.filter((b) => conv.isUnconvertedFreeVisit(b) || conv.isConverted(b)).map((b) => b._id);
      const rows = relevant.length
        ? await FreeVisitConversion.find({
            booking: { $in: relevant },
            $or: [{ status: { $in: [...FreeVisitConversion.LIVE_STATUSES, "converted", "closed"] } }, { "payment.extraSessionIds.0": { $exists: true } }],
          })
            .sort({ createdAt: -1 })
            .lean()
        : [];
      const latest = new Map();
      for (const row of rows) if (!latest.has(String(row.booking))) latest.set(String(row.booking), row);
      for (const booking of bookings) {
        if (!conv.isUnconvertedFreeVisit(booking) && !conv.isConverted(booking)) continue;
        booking.upgrade = {
          freeVisit: conv.isUnconvertedFreeVisit(booking),
          converted: conv.isConverted(booking),
          current: conv.customerConversionView(latest.get(String(booking._id)) || null, booking),
        };
      }
    } catch (error) {
      console.error("GET /bookings upgrade state failed:", error?.message || error);
    }
    /*
     * "Leave a tip" on a completed visit: the same server-issued, attributed
     * link the completion email carries (utils/fixterTips tipUrlForBooking). It
     * used to be the old static Stripe link, which records nothing on the
     * website (the 2026-11-25 missing tip). The Fixter id is read here only to
     * seal it inside the encrypted token; it is not sent to the browser.
     */
    try {
      const { tipUrlForBooking } = require("../utils/fixterTips");
      const completed = bookings.filter((b) => String(b.status || "").toLowerCase() === "completed");
      if (completed.length) {
        const fixters = new Map(
          (await Booking.find({ _id: { $in: completed.map((b) => b._id) } }).select("_id assignedFixterId").lean()).map((b) => [
            String(b._id),
            b.assignedFixterId || null,
          ])
        );
        for (const booking of completed) {
          booking.tipUrl = tipUrlForBooking({ _id: booking._id, user: booking.user, assignedFixterId: fixters.get(String(booking._id)) });
        }
      }
    } catch (error) {
      console.error("GET /bookings tip links failed:", error?.message || error);
    }

    /* Its Stripe ids and the visit's former type are Admin's, not the card's. */
    for (const booking of bookings) {
      delete booking.freeVisitConversion;
      if (justLinked.has(String(booking._id))) booking.linkedJustNow = true;
    }

    return res.json(bookings);
  } catch (e) {
    console.error("GET /bookings error:", e);
    res.status(500).json({ message: "Server error" });
  }
});

/* ---------- GET /api/bookings/next?addressId=... ---------- */
router.get("/next", auth, async (req, res) => {
  try {
    const { addressId } = req.query;
    if (!addressId) {
      return res.status(400).json({ message: "Missing addressId" });
    }

    const me = await User.findById(req.user.id);
    if (!me) {
      return res.status(401).json({ message: "User not found or session expired." });
    }

    const subdoc = me.addresses?.id?.(addressId);
    if (!subdoc) {
      return res.status(400).json({ message: "Address not found on your account." });
    }

    const access = await resolveBookingSubscription(me, subdoc, {
      verifyStripe: false,
    });
    const activeSub = access.subscription;

    const capacity = await resolvePlanCapacity(activeSub);
    let plan = capacity.plan;
    let hasSubscription = !!activeSub;

    let bookingLimit = capacity.bookingLimit;
    let freeFirstVisitAvailable = false;
    let introVisitStatus = null;
    let introVisitServiceable = false;

    let hasAnyBookings = false;

    if (!hasSubscription && !access.staleSubscription) {
      const anyBooking = await Booking.exists({ user: me._id });
      hasAnyBookings = !!anyBooking;

      // Eligibility now comes from persistent per-property acquisition state,
      // reconciled against the claimed booking. This matches the rule enforced
      // by POST / below, which the previous `!hasAnyBookings` check did not.
      const introState = await getIntroVisitState({
        user: me,
        address: subdoc,
        Booking,
      });
      introVisitStatus = introState.status;
      introVisitServiceable = isAddressInServiceArea(subdoc);
      // Display must match enforcement in POST / exactly, including the
      // service-area gate, so an eligible-looking CTA is never rejected.
      freeFirstVisitAvailable = introState.isAvailable && introVisitServiceable;

      // One free visit per person for life, across guest requests and accounts.
      if (freeFirstVisitAvailable) {
        const lifetime = await checkFreeVisitEligibility({
          phone: me.phone,
          email: me.email,
          address: subdoc,
          userId: me._id,
        });
        if (lifetime.decision === "blocked") {
          freeFirstVisitAvailable = false;
          introVisitStatus = lifetime.code === "FREE_VISIT_USED" ? INTRO_VISIT_STATUS.CONSUMED : INTRO_VISIT_STATUS.CLAIMED;
        }
      }

      if (freeFirstVisitAvailable) {
        plan = "free";
        bookingLimit = 1;
      } else {
        plan = "";
        bookingLimit = 0;
      }
    }

    const now = new Date();
    const futureBookings = await Booking.find({
      user: req.user.id,
      addressId: subdoc._id,
      date: { $gte: now },
    })
      .sort({ date: 1 })
      .lean();
    const activeBookings = futureBookings.filter(
      (booking) => !isTerminalBookingStatus(booking.status)
    );
    const activeCount = activeBookings.length;
    const next = activeBookings[0] || null;

    return res.json({
      plan,
      hasSubscription,
      freeFirstVisitAvailable,
      introVisitStatus,
      introVisitServiceable,
      bookingLimit,
      activeCount,
      hasAnyBookings,
      subscriptionAccessBlocked: access.staleSubscription,
      activeBookings: activeBookings.map((booking) => ({
        _id: String(booking._id),
        date: booking.date,
        status: booking.status,
        service: booking.service,
        bookingNumber: booking.bookingNumber,
        addressId: booking.addressId,
      })),
      future: next
        ? {
            _id: String(next._id),
            date: next.date,
            status: next.status,
            service: next.service,
            bookingNumber: next.bookingNumber,
            addressId: next.addressId,
            /* A free visit: the overview links to "Upgrade to a handyman visit" on its card. */
            freeVisit: require("../utils/freeVisit/conversion").isUnconvertedFreeVisit(next),
          }
        : null,
    });
  } catch (e) {
    console.error("GET /bookings/next error:", e);
    res.status(500).json({ message: "Server error" });
  }
});

/**
 * How the crew should read the booking, in plain words.
 *
 * accessType alone is misleading for a Full Day: a paid one is stored as
 * "one_time", so bookingType has to be checked first.
 */
function bookingTypeLabel(b) {
  if (b?.bookingType === "full_day_visit") return "Full Day";
  const access = String(b?.accessType || "").toLowerCase();
  if (access === "membership") return "Membership visit";
  if (access === "one_time") return "One-Time Visit";
  if (access === "free_first_visit") return b?.freeVisitPurpose === "consultation" ? "Free Visit (to-do list review, no labor)" : "Free first visit";
  if (access === "admin") return "Booked by admin";
  return "";
}

function buildAddressLineFromBooking(b) {
  return [b.address, b.city, b.state, b.zip].filter(Boolean).join(", ");
}

// Customers may only append missing appointment details before the visit window closes.
router.post("/:id/add-details", auth, uploadAppointmentPhotos, async (req, res) => {
  try {
    const { id } = req.params;
    if (!id || !mongoose.isValidObjectId(id)) {
      return res.status(400).json({ message: "Invalid booking id" });
    }

    const allowedBodyFields = new Set(["note"]);
    const disallowedFields = Object.keys(req.body || {}).filter(
      (key) => !allowedBodyFields.has(key)
    );
    if (disallowedFields.length) {
      return res.status(400).json({
        message: "You can only add new notes or photos.",
      });
    }

    const booking = await Booking.findOne({ _id: id, user: req.user.id });
    if (!booking) return res.status(404).json({ message: "Booking not found" });

    const eligibility = canCustomerAddAppointmentDetails(booking);
    if (!eligibility.allowed) {
      return res.status(400).json({ message: eligibility.message });
    }

    const noteText = String(req.body?.note || "").trim();
    const files = req.files || [];
    if (!noteText && !files.length) {
      return res.status(400).json({
        message: "You can only add new notes or photos.",
      });
    }
    if (noteText.length > 5000) {
      return res.status(400).json({ message: "Appointment note is too long." });
    }

    const me = await User.findById(req.user.id).lean();
    const actor = actorSnapshot(me, "customer");
    const before = bookingSnapshot(booking);
    const imageUpload = await storeAppointmentImages({
      files,
      bookingDate: booking.date,
      bookingNumber: booking.bookingNumber,
      source: "customer",
    });

    if (noteText) {
      appendPublicNote(booking, noteText, {
        source: "customer",
        actorName: actor.actorName,
      });
    }
    if (imageUpload.images.length) {
      booking.images = (booking.images || []).concat(imageUpload.images);
    }
    appendContentUpdate(booking, {
      actor,
      source: "customer",
      noteAdded: noteText,
      imagesAdded: imageUpload.images,
    });

    await booking.save();
    await logBookingChanges({
      bookingId: booking._id,
      before,
      after: bookingSnapshot(booking),
      actor,
    });

    const responseBooking = booking.toObject();
    delete responseBooking.adminNote;
    delete responseBooking.contentUpdates;
    delete responseBooking.assignedFixterId;
    delete responseBooking.assignedFixterName;
    delete responseBooking.assignedFixterEmail;
    delete responseBooking.assignedFixterPosition;
    delete responseBooking.slotReservationId;

    return res.json({
      message: "Appointment details added.",
      booking: responseBooking,
    });
  } catch (error) {
    console.error("Customer appointment detail update failed:", error.message);
    return res.status(error?.statusCode || 500).json({
      message: error.message || "Failed to update appointment details.",
    });
  }
});

/* ---------- CANCEL/DELETE handler (shared) ---------- */
async function cancelOrDelete(req, res) {
  try {
    const { id } = req.params;
    if (!id || !mongoose.isValidObjectId(id)) {
      return res.status(400).json({ message: "Invalid booking id" });
    }

    let booking = await Booking.findOne({ _id: id, user: req.user.id });
    if (!booking) return res.status(404).json({ message: "Booking not found" });
    const me = await User.findById(req.user.id).lean();
    const before = bookingSnapshot(booking);
    const useReservationEngine = reservationEngineEnabled();

    const status = String(booking.status || "").toLowerCase();
    const deletable = new Set(["pending", "complete", "completed"]);
    const isFullDay = booking.bookingType === "full_day_visit";

    // Order matters: give the benefit back while the booking still says what it
    // was scheduled for, because two of the three conditions are read off it.
    let fullDayRestore = null;
    if (isFullDay) {
      try {
        /*
         * Whichever kind of free day this booking spent, give that one back.
         * Each helper refuses a booking that is not its own, so calling both is
         * safe and neither can return the wrong benefit. They also end
         * differently on purpose: an included day is released by ending the
         * record's life, because the record IS the consumption, while a Loyalty
         * day goes back to `paid`, because there the record IS the benefit and
         * cancelling it would destroy what the member earned.
         */
        fullDayRestore = await restoreFullDayBenefit({ booking });
      } catch (error) {
        console.error("Full Day entitlement restore failed:", error.message);
      }
    }

    if (isFullDay) {
      // A Full Day holds a whole workday, not one slot. Releasing it through the
      // single-slot decrement below would hand back one hour and silently keep
      // the rest of the day off the calendar.
      try {
        await releaseFullDayCapacity(booking);
      } catch (error) {
        console.log("Full Day capacity release error:", error.message);
      }
      if (useReservationEngine) {
        const result = await cancelBookingWithReservation({
          bookingId: booking._id,
          actorUser: me,
          createdByType: "customer",
          reason: "Canceled by customer",
        });
        booking = result.booking;
      }
    } else if (useReservationEngine) {
      const result = await cancelBookingWithReservation({
        bookingId: booking._id,
        actorUser: me,
        createdByType: "customer",
        reason: "Canceled by customer",
      });
      booking = result.booking;
    } else try {
      const cfg = await CalendarConfig.findOne().lean();
      const tz = cfg?.timezone || "America/New_York";
      const ymd = ymdInTZ(new Date(booking.date), tz);
      const hh = hhmmInTZ(new Date(booking.date), tz);
      await SlotCounter.updateOne({ ymd, time: hh }, { $inc: { count: -1 } });
    } catch (e) {
      console.log("slot decrement (cancel/delete) error:", e.message);
    }

    // A Full Day is never deleted. It may have spent a membership benefit or
    // taken $499, and both of those are questions someone will ask later.
    if (!useReservationEngine && !isFullDay && deletable.has(status)) {
      await Booking.deleteOne({ _id: booking._id });
      return res.json({ ok: true, action: "deleted", message: "Booking deleted." });
    }

    if (!useReservationEngine || (isFullDay && booking.status !== "Canceled")) {
      booking.statusHistory = (booking.statusHistory || []).concat({
        status: booking.status,
        date: new Date(),
      });
      booking.status = "Canceled";
      await booking.save();
      await logBookingChanges({
        bookingId: booking._id,
        before,
        after: bookingSnapshot(booking),
        actor: {
          actorUserId: me?._id || null,
          actorName: me?.name || booking.name || "Customer",
          actorEmail: me?.email || booking.email || "",
          actorRole: "customer",
          actorPosition: "",
        },
      });
    }

    // A confirmed homepage visit's lead follows its visit.
    if (booking?.guestRequestId) {
      await syncLeadFromBooking(booking.toObject ? booking.toObject() : booking).catch((e) =>
        console.error("free visit lead sync (customer cancel) failed:", e.message)
      );
    }

    // emails on cancel (best effort)
    try {
      const addressLine = buildAddressLineFromBooking(booking);
      const isoDate = booking?.date ? new Date(booking.date).toISOString() : null;

      if (me?.email) {
        await mail.sendTx(
          "booking_canceled",
          me.email,
          {
            name: me.name || me.email.split("@")[0],
            bookingNumber: booking.bookingNumber,
          },
          {
            bccAdmin: false,
            logContext: {
              bookingId: booking._id,
              bookingNumber: booking.bookingNumber,
              customerName: booking.name || me.name || "",
              customerEmail: booking.email || me.email || "",
              recipientName: me.name || booking.name || "",
              recipientEmail: me.email,
              emailType: "transactional",
              source: "bookingCancel",
            },
          }
        );
      }

      await mail.sendTx(
        "admin_booking_canceled",
        process.env.MAIL_ADMIN || "getfixter@gmail.com",
        {
          name: me?.name || booking.name || "-",
          phone: me?.phone || booking.phone || "-",
          address: addressLine || "-",
          userId: me?.userId || booking.userId || "-",
          bookingId: String(booking._id),
          bookingNumber: booking.bookingNumber || booking._id,
          service: booking.service || "-",
          date: isoDate,
        },
        {
          bccAdmin: false,
          logContext: {
            templateKey: "admin_booking_canceled",
            bookingId: booking._id,
            bookingNumber: booking.bookingNumber,
            customerName: booking.name || me?.name || "",
            customerEmail: booking.email || me?.email || "",
            recipientEmail: process.env.MAIL_ADMIN || "getfixter@gmail.com",
            emailType: "admin",
            source: "bookingCancel",
          },
        }
      );
    } catch (e) {
      console.log("Mail booking_canceled/admin_booking_canceled error:", e.message);
    }

    /*
     * The cancellation text.
     *
     * Nothing has to cancel pending reminders. The reminder sweep selects
     * only bookings whose status is Confirmed, so this booking stops being
     * selectable the moment its status changed above, and no reminder can
     * be enqueued for it afterwards. There is no queue to drain and
     * therefore no queue that can fall out of step with the booking.
     */
    await smsNotify.notifyBookingCancelled(booking, me, "bookingCancel");

    // Crew copy. Separate try block so a General Fixter delivery problem can
    // never suppress the customer or Admin email above.
    try {
      await generalFixterNotify.bookingCanceled(mail, {
        bookingId: booking._id,
        bookingNumber: booking.bookingNumber,
        customerName: booking.name || me?.name || "",
        customerEmail: booking.email || me?.email || "",
        date: booking.date,
        service: booking.service,
        bookingType: bookingTypeLabel(booking),
        address: buildAddressLineFromBooking(booking),
        source: "bookingCancel",
      });
    } catch (e) {
      console.log("General Fixter booking_canceled notify error:", e.message);
    }

    return res.json({
      ok: true,
      action: "canceled",
      message: "Booking canceled.",
      ...(isFullDay
        ? {
            // Told plainly so the customer knows whether the day they gave up
            // is back in their account or gone for this period.
            includedFullDayRestored: !!fullDayRestore?.restored,
            includedFullDayRestoreReason: fullDayRestore?.reason || "",
          }
        : {}),
    });
  } catch (e) {
    console.error("cancelOrDelete error:", e);
    res.status(500).json({ message: "Server error" });
  }
}

/* ---------- Cancellation aliases ---------- */
router.delete("/cancel/:id", auth, cancelOrDelete);
router.post("/cancel/:id", auth, cancelOrDelete);
router.delete("/:id", auth, cancelOrDelete);
router.post("/:id/cancel", auth, cancelOrDelete);

/* ---------- GET /api/bookings/one-time/config ---------- */
router.get("/one-time/config", async (_req, res) => {
  try {
    const settings = await getOneTimeVisitSettings();
    return res.json(publicOneTimeVisitSettings(settings));
  } catch (error) {
    console.error("One-time settings load error:", error.message);
    return res.status(500).json({ message: "Unable to load one-time visit settings." });
  }
});

/* ---------- POST /api/bookings/one-time/checkout ---------- */
router.post(
  "/one-time/checkout",
  auth,
  ensureNotBlacklisted,
  upload.array("images", 10),
  sanitizeUploadedPhotos,
  async (req, res) => {
    let booking = null;
    let entitlement = null;
    let counterStamped = null;
    const uploadedS3Keys = [];
    let legacyCfg = null;

    try {
      if (!hasStripeSecretKey()) {
        return res.status(503).json({
          message: "Secure checkout is temporarily unavailable. Please try again shortly.",
          code: "STRIPE_NOT_CONFIGURED",
        });
      }

      const oneTimeSettings = await getOneTimeVisitSettings();
      if (!oneTimeSettings.enabled) {
        return res.status(503).json({
          message: "One-Time Handyman Visit booking is temporarily unavailable.",
          code: "ONE_TIME_VISIT_DISABLED",
        });
      }

      const priceId = oneTimeSettings.stripePriceId;
      if (!priceId) {
        return res.status(503).json({
          message: "One-Time Handyman Visit checkout is not configured yet.",
          code: "ONE_TIME_PRICE_NOT_CONFIGURED",
        });
      }

      const me = await User.findById(req.user.id);
      if (!me) {
        return res.status(401).json({ message: "User not found or session expired." });
      }
      const missingContact = missingBookingContact(me);
      if (missingContact.length) return res.status(400).json(contactRequiredBody(missingContact));

      const { addressId, selectedTask, note, date, requestedDate, requestedTime } = req.body;
      if (!addressId || !mongoose.isValidObjectId(addressId)) {
        return res.status(400).json({ message: "Please choose an address for this booking." });
      }
      if (!note || String(note).trim().split(/\s+/).filter(Boolean).length < 3) {
        return res.status(400).json({ message: "Describe the task in at least a few words." });
      }
      const library = readLibraryReference(req.body);
      if (!library.ok) {
        return res.status(library.status).json({ message: library.message, code: library.code });
      }
      /*
       * Photos help but are optional (Customer Experience 4.0): the owner
       * reviews every request and can ask for one. Old pages still send a
       * photo or a Profixter example, which is kept exactly as before.
       */

      // Required field only. The owner, not this code, decides which jobs
      // to take: never refuse or redirect on the task or the note.
      const scope = validateOneTimeTask(oneTimeSettings, selectedTask, note);
      if (!scope.ok) {
        return res.status(400).json({ message: scope.message, code: scope.code });
      }

      const subdoc = me.addresses?.id?.(addressId);
      if (!subdoc) {
        return res.status(400).json({ message: "Address not found on your account." });
      }

      /*
       * One press, one checkout. A double tap, a retry or a refresh carries the
       * same clientRequestId; while that booking's Stripe page is still open it
       * is handed back instead of holding a second slot and a second session.
       */
      const checkoutClientKey = readClientKey(req.body.clientRequestId);
      if (checkoutClientKey) {
        const earlier = await Booking.findOne({
          user: me._id,
          checkoutClientKey,
          paymentState: "pending",
          status: { $nin: ["Canceled", "Cancelled"] },
        }).lean();
        if (earlier?.entitlementId) {
          const earlierEntitlement = await VisitEntitlement.findById(earlier.entitlementId).lean();
          const sessionId = earlierEntitlement?.stripeCheckoutSessionId;
          const openSession = sessionId ? await stripe.checkout.sessions.retrieve(sessionId).catch(() => null) : null;
          if (openSession?.status === "open" && openSession.url) {
            return res.json({
              url: openSession.url,
              bookingId: String(earlier._id),
              entitlementId: String(earlier.entitlementId),
              holdExpiresAt: earlier.paymentHoldExpiresAt,
              reused: true,
            });
          }
        }
      }
      const returnToHandyman = String(req.body.returnTo || "") === "handyman";

      const useReservationEngine = reservationEngineEnabled();
      const requestedStart =
        useReservationEngine &&
        /^\d{4}-\d{2}-\d{2}$/.test(String(requestedDate || "")) &&
        /^\d{2}:\d{2}$/.test(String(requestedTime || ""))
          ? moment.tz(
              `${requestedDate} ${requestedTime}`,
              "YYYY-MM-DD HH:mm",
              true,
              "America/New_York"
            )
          : null;
      const bookingDate = requestedStart?.isValid()
        ? requestedStart.toDate()
        : new Date(date);
      if (Number.isNaN(bookingDate.getTime())) {
        return res.status(400).json({ message: "Invalid date." });
      }

      // The hold outlives the Stripe page by a short grace (utils/oneTimeVisitPaymentFlow).
      const { pageExpiresAt, holdExpiresAt } = paidVisitCheckoutTimes(oneTimeSettings.holdMinutes);
      legacyCfg = useReservationEngine ? null : await CalendarConfig.findOne().lean();
      if (!useReservationEngine) {
        const capacity = Math.max(1, Number(legacyCfg?.maxConcurrent ?? 1));
        const ymd = ymdInTZ(bookingDate, legacyCfg?.timezone || "America/New_York");
        const hh = hhmmInTZ(bookingDate, legacyCfg?.timezone || "America/New_York");
        const gate = await SlotCounter.findOneAndUpdate(
          {
            ymd,
            time: hh,
            $or: [{ count: { $lt: capacity } }, { count: { $exists: false } }],
          },
          {
            $inc: { count: 1 },
            $setOnInsert: { ymd, time: hh },
          },
          { upsert: true, new: true, setDefaultsOnInsert: true }
        );
        if (!gate || gate.count > capacity) {
          return res.status(409).json({
            code: "SLOT_UNAVAILABLE",
            message: "This time is fully booked. Please choose another time.",
          });
        }
        counterStamped = { ymd, time: hh };
      }

      const bookingNumber = Math.floor(10000000 + Math.random() * 90000000).toString();
      const uploadResult = await uploadBookingImages({
        files: req.files || [],
        bookingDate,
        bookingNumber,
      });
      uploadedS3Keys.push(...uploadResult.uploadedS3Keys);

      await ensureVisitEntitlementIndexesOnce();

      entitlement = await VisitEntitlement.create({
        user: me._id,
        userId: me.userId,
        addressId: subdoc._id,
        addressSnapshot: {
          line1: subdoc.line1 || "",
          city: subdoc.city || "",
          state: subdoc.state || "",
          zip: subdoc.zip || "",
          county: subdoc.county || "",
        },
        status: "pending_payment",
        priceCents: oneTimeSettings.priceCents,
        currency: oneTimeSettings.currency,
        durationMinutes: oneTimeSettings.durationMinutes,
        holdExpiresAt,
      });

      const bookingData = {
        bookingNumber,
        date: bookingDate,
        service: "One-Time Handyman Visit",
        selectedTask: scope.selectedTask,
        user: req.user.id,
        userId: me.userId,
        name: me.name,
        phone: me.phone,
        email: me.email,
        addressId: subdoc._id,
        address: subdoc.line1 || "",
        unit: subdoc.unit || "",
        city: subdoc.city || "",
        state: subdoc.state || "",
        zip: subdoc.zip || "",
        county: subdoc.county || "",
        subscription: "One-Time Visit",
        accessType: "one_time",
        bookingType: "one_time_handyman_visit",
        paymentState: "pending",
        paymentStatus: "Pending",
        entitlementId: entitlement._id,
        paymentHoldExpiresAt: holdExpiresAt,
        isFreeFirstVisit: false,
        note: String(note || "").trim(),
        images: uploadResult.images,
        libraryReference: library.key,
        status: "Pending",
        ...(checkoutClientKey ? { checkoutClientKey } : {}),
      };

      if (useReservationEngine) {
        // Their own sign-in hold on this time (Book a Handyman) gives way to the booking.
        await consumeSignInHold(req.body.holdToken, bookingDate).catch(() => null);
        const result = await createBookingWithReservation({
          bookingData,
          slotStart: bookingDate,
          createdByType: "customer",
          actorUser: me,
          assignmentSource: "automatic",
          reservationStatus: "held",
          holdExpiresAt,
        });
        booking = result.booking;
      } else {
        booking = new Booking(bookingData);
        await booking.save();
        await logBookingCreated({
          booking,
          actor: {
            actorUserId: me?._id || null,
            actorName: me?.name || booking.name || "Customer",
            actorEmail: me?.email || booking.email || "",
            actorRole: "customer",
            actorPosition: "",
          },
        });
      }

      entitlement.bookingId = booking._id;
      await entitlement.save();

      const stripeCustomerId = await resolveUserStripeCustomerId(me);
      const sessionConfig = {
        mode: "payment",
        payment_method_types: ["card"],
        line_items: [{ price: priceId, quantity: 1 }],
        client_reference_id: String(booking._id),
        metadata: {
          productKind: "one_time_handyman_visit",
          bookingId: String(booking._id),
          entitlementId: String(entitlement._id),
          userMongoId: String(me._id),
          userId: String(me.userId || me._id),
          addressId: String(subdoc._id),
          // Meta browser ids for the server Purchase (utils/metaBrowserIds.js).
          ...checkoutMetadataFrom(req.body),
        },
        payment_intent_data: {
          metadata: {
            productKind: "one_time_handyman_visit",
            bookingId: String(booking._id),
            entitlementId: String(entitlement._id),
            userMongoId: String(me._id),
            userId: String(me.userId || me._id),
            addressId: String(subdoc._id),
          },
        },
        success_url: `${CLIENT_URL}/book/confirmation?booking_id=${booking._id}&session_id={CHECKOUT_SESSION_ID}`,
        /*
         * Back to the page they came from, with their draft: the new Book a
         * Handyman flow, or the One-Time tab (the old URL lost the tab and
         * landed on the membership view).
         */
        cancel_url: String(req.body.returnTo || "") === "welcome"
          ? `${CLIENT_URL}/start?canceled=1&booking_id=${booking._id}`
          : returnToHandyman
          ? `${CLIENT_URL}/book/handyman?canceled=1&booking_id=${booking._id}`
          : `${CLIENT_URL}/book?visit=additional&canceled=true&booking_id=${booking._id}`,
        expires_at: Math.floor(pageExpiresAt.getTime() / 1000),
      };

      if (stripeCustomerId) {
        sessionConfig.customer = stripeCustomerId;
      } else {
        sessionConfig.customer_email = me.email;
      }

      const checkoutSession = await stripe.checkout.sessions.create(sessionConfig);
      if (!checkoutSession?.url) {
        throw new Error("Stripe checkout did not return a redirect URL");
      }

      entitlement.stripeCheckoutSessionId = checkoutSession.id;
      entitlement.stripeCustomerId = checkoutSession.customer
        ? String(checkoutSession.customer)
        : stripeCustomerId || null;
      await entitlement.save();

      return res.json({
        url: checkoutSession.url,
        bookingId: String(booking._id),
        entitlementId: String(entitlement._id),
        holdExpiresAt,
      });
    } catch (error) {
      console.error("One-time checkout booking error:", error.stack || error.message);
      try {
        if (booking?._id) {
          if (reservationEngineEnabled()) {
            await cancelBookingWithReservation({
              bookingId: booking._id,
              actorUser: req.authUser || null,
              createdByType: "system",
              reason: "One-time checkout setup failed",
            });
          } else {
            booking.status = "Canceled";
            booking.paymentState = "failed";
            await booking.save();
          }
          await Booking.updateOne(
            { _id: booking._id },
            {
              $set: {
                status: "Canceled",
                paymentState: "failed",
                paymentStatus: "Failed",
              },
            }
          );
        }
      } catch (cleanupError) {
        console.error("One-time booking cleanup failed:", cleanupError.message);
      }
      try {
        if (counterStamped) {
          await SlotCounter.updateOne(
            { ymd: counterStamped.ymd, time: counterStamped.time },
            { $inc: { count: -1 } }
          );
        }
      } catch (_) {}
      try {
        if (entitlement?._id) {
          entitlement.status = "payment_failed";
          await entitlement.save();
        }
      } catch (_) {}
      try {
        if (uploadedS3Keys.length) {
          await deletePublicObjects({ Bucket: S3_BUCKET, Keys: uploadedS3Keys });
        }
      } catch (_) {}

      if (
        ["SLOT_UNAVAILABLE", "SLOT_CONFLICT", "TECHNICIAN_UNAVAILABLE"].includes(
          error?.code
        )
      ) {
        return res.status(409).json({
          code: "SLOT_UNAVAILABLE",
          message: "This time is no longer available. Please choose another time.",
        });
      }
      return res.status(error?.statusCode || 500).json({
        message: error.message || "Unable to start one-time checkout.",
        code: error.code || "ONE_TIME_CHECKOUT_FAILED",
      });
    }
  }
);

/*
 * A membership's first visit, saved before the Stripe page opens
 * (utils/membershipFirstVisitFulfillment): the job, the home, the photos and
 * the held time, so the Stripe webhook books it once the payment is confirmed
 * - whether or not the customer comes back. Photos are sanitized and stored
 * exactly as a booking's are. The checkout then names this draft.
 */
router.post(
  "/first-visit-draft",
  auth,
  ensureNotBlacklisted,
  upload.array("images", MAX_PHOTOS),
  sanitizeUploadedPhotos,
  async (req, res) => {
    try {
      const me = await User.findById(req.user.id);
      if (!me) return res.status(404).json({ message: "User not found" });
      const addressId = String(req.body?.addressId || "");
      const home = mongoose.isValidObjectId(addressId) ? me.addresses?.id?.(addressId) : null;
      if (!home) return res.status(400).json({ message: "Address not found on your account.", code: "ADDRESS_REQUIRED" });
      // A membership's first visit is booked only where we work (2026-11-19, the same ZIP list as every booking).
      if (!isAddressInServiceArea(home)) return res.status(400).json({ code: "OUT_OF_SERVICE_AREA", message: outOfServiceAreaVisitMessage(), field: "address" });
      const date = String(req.body?.requestedDate || "");
      const time = String(req.body?.requestedTime || "");
      const start = /^\d{4}-\d{2}-\d{2}$/.test(date) && /^\d{2}:\d{2}$/.test(time) ? moment.tz(`${date} ${time}`, "YYYY-MM-DD HH:mm", true, "America/New_York") : null;
      if (!start?.isValid() || start.isBefore(moment())) {
        return res.status(409).json({ code: "SLOT_UNAVAILABLE", message: "That time has passed. Pick another - everything else is saved." });
      }
      const task = String(req.body?.note || req.body?.service || "").trim();
      if (task.split(/\s+/).filter(Boolean).length < 3) return res.status(400).json({ message: "Tell us in a few words what needs doing.", code: "TASK_REQUIRED" });
      const { images, uploadedS3Keys } = await uploadBookingImages({ files: req.files || [], bookingDate: start.toDate(), bookingNumber: `fv${Date.now()}` });
      const draft = await createFirstVisitDraft({
        user: me,
        addressId: home._id,
        service: task.slice(0, 120),
        note: task,
        images,
        s3Keys: uploadedS3Keys,
        requestedDate: date,
        requestedTime: time,
        slotStart: start.toDate(),
        holdToken: String(req.body?.holdToken || ""),
      });
      return res.status(201).json({ draftId: String(draft._id) });
    } catch (error) {
      console.error("first visit draft failed:", error.message);
      return res.status(500).json({ message: "Could not save your visit. Please try again." });
    }
  }
);

/* The same, found by the Stripe checkout that paid for it: the membership homepage's confirmation has only the session id. */
router.get("/first-visit-draft/by-session/:sessionId", auth, async (req, res) => {
  const { firstVisitDraftViewBySession } = require("../utils/membershipFirstVisitFulfillment");
  const view = await firstVisitDraftViewBySession(req.params.sessionId, req.user.id);
  if (!view) return res.status(404).json({ message: "Not found" });
  return res.json(view);
});

/* Where the customer's first visit stands (the success page shows this; it never books anything). */
router.get("/first-visit-draft/:id", auth, async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ message: "Not found" });
  const view = await firstVisitDraftView(req.params.id, req.user.id);
  if (!view) return res.status(404).json({ message: "Not found" });
  return res.json(view);
});

/*
 * The success page's "finish it now": only for the customer's own draft, only
 * when Stripe itself says the checkout is complete and paid, and then through
 * the same exactly-once fulfillment the webhook uses.
 */
router.post("/first-visit-draft/:id/fulfill", auth, async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ message: "Not found" });
    const draft = await MembershipFirstVisitDraft.findOne({ _id: req.params.id, user: req.user.id });
    if (!draft) return res.status(404).json({ message: "Not found" });
    if (["draft", "checkout_open"].includes(draft.status) && draft.checkoutSessionId) {
      const session = await stripe.checkout.sessions.retrieve(draft.checkoutSessionId);
      const paid = session?.status === "complete" && ["paid", "no_payment_required"].includes(String(session?.payment_status || ""));
      if (paid) {
        await MembershipFirstVisitDraft.updateOne({ _id: draft._id, status: { $in: ["draft", "checkout_open"] } }, { $set: { status: "paid", paidAt: new Date() } });
      }
    }
    await fulfillFirstVisitDraft(draft._id);
    return res.json(await firstVisitDraftView(draft._id, req.user.id));
  } catch (error) {
    console.error("first visit fulfill (success page) failed:", error.message);
    return res.status(500).json({ message: "We're still confirming your payment." });
  }
});

/*
 * Book a Handyman: hold the chosen time while the customer signs in or
 * registers (utils/slotReservationService createSignInHold). Public - the
 * customer has no account yet - so it is rate limited, takes only a day and a
 * time, and can only ever hold one 90-minute visit slot per token, for
 * SIGN_IN_HOLD_MINUTES. Sending the current token again extends it (same
 * time) or moves it (new time). Without the reservation engine it holds
 * nothing and says so; the booking still re-checks the time when it is made.
 */
const signInHoldLimit = holdRateLimit({ windowMs: 15 * 60 * 1000, limit: 40, keyResolver: (req) => `signin_hold:${holdClientIp(req)}` });

router.post("/hold", signInHoldLimit, async (req, res) => {
  try {
    const date = String(req.body?.requestedDate || "");
    const time = String(req.body?.requestedTime || "");
    const start = /^\d{4}-\d{2}-\d{2}$/.test(date) && /^\d{2}:\d{2}$/.test(time)
      ? moment.tz(`${date} ${time}`, "YYYY-MM-DD HH:mm", true, "America/New_York")
      : null;
    if (!start?.isValid() || start.isBefore(moment())) {
      return res.status(400).json({ message: "Pick a day and time.", code: "DATE_UNAVAILABLE" });
    }
    if (!reservationEngineEnabled()) return res.json({ held: false, token: null });
    const hold = await createSignInHold({ slotStart: start.toDate(), token: req.body?.token || null });
    return res.json({ held: true, token: hold.token, holdExpiresAt: hold.holdExpiresAt, minutes: SIGN_IN_HOLD_MINUTES });
  } catch (error) {
    if (error?.code === "SLOT_UNAVAILABLE") {
      return res.status(409).json({ message: "That time was just taken. Pick another - everything else is saved.", code: "SLOT_UNAVAILABLE" });
    }
    console.error("sign-in hold failed:", error.message);
    return res.status(500).json({ message: "Could not hold that time." });
  }
});

router.post("/hold/release", signInHoldLimit, async (req, res) => {
  try {
    const result = await releaseSignInHold(req.body?.token || "");
    return res.json(result);
  } catch (error) {
    console.error("sign-in hold release failed:", error.message);
    return res.status(500).json({ message: "Could not release that time." });
  }
});

/*
 * Back from Stripe without paying. The checkout is expired at Stripe, which
 * sends checkout.session.expired, and the webhook's existing handler cancels
 * the booking and releases the held slot - the same path as a hold running
 * out, just now instead of in thirty minutes. Only the customer's own pending
 * booking, and only while it is unpaid.
 */
router.post("/one-time/:id/abandon", auth, async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ message: "Invalid booking" });
    const booking = await Booking.findOne({ _id: req.params.id, user: req.user.id }).lean();
    if (!booking) return res.status(404).json({ message: "Booking not found" });
    if (booking.paymentState !== "pending") return res.json({ released: false, paymentState: booking.paymentState });
    const entitlement = booking.entitlementId ? await VisitEntitlement.findById(booking.entitlementId).lean() : null;
    const sessionId = entitlement?.stripeCheckoutSessionId;
    if (sessionId) {
      const session = await stripe.checkout.sessions.retrieve(sessionId).catch(() => null);
      if (session?.status === "open") await stripe.checkout.sessions.expire(sessionId);
    }
    return res.json({ released: true });
  } catch (error) {
    console.error("one-time abandon failed:", error.message);
    return res.status(500).json({ message: "Could not release the time." });
  }
});

/* ================================================================== */
/* Full Day Fixter                                                    */
/* ================================================================== */

/** Best effort, like every other booking email here: never fail a booking on mail. */
async function sendFullDayConfirmationEmails({
  booking,
  user,
  settings,
  included,
  periodEnd = null,
}) {
  const addressLine = buildAddressLineFromBooking(booking);
  const timeRange = booking.scheduledStart && booking.scheduledEnd
    ? {
        startTime: moment(booking.scheduledStart).tz("America/New_York").format("h:mm A"),
        endTime: moment(booking.scheduledEnd).tz("America/New_York").format("h:mm A"),
      }
    : { startTime: "", endTime: "" };
  const price = `$${Math.round((settings.priceCents || 49900) / 100)}`;

  try {
    await mail.sendTx(
      "full_day_visit_booked",
      booking.email || user.email,
      {
        name: booking.name || user.name || "there",
        bookingNumber: booking.bookingNumber,
        date: booking.date,
        address: addressLine,
        approximateHours: settings.approximateHours,
        included,
        price,
        periodEnd,
        ...timeRange,
      },
      {
        bccAdmin: false,
        logContext: {
          bookingId: booking._id,
          bookingNumber: booking.bookingNumber,
          customerName: booking.name || user.name || "",
          customerEmail: booking.email || user.email || "",
          recipientEmail: booking.email || user.email || "",
          emailType: included ? "transactional" : "billing",
          source: included ? "fullDayIncluded" : "fullDayPaid",
        },
      }
    );
  } catch (error) {
    console.error("full_day_visit_booked email failed:", error.message);
  }

  /*
   * The Full Day confirmation.
   *
   * Covers both routes into a Full Day: the $499 purchase and the one
   * included with an Elite membership. The customer gets the same message
   * either way, because the thing they booked is the same thing.
   *
   * The template quotes a date and no start time, and never the words "90
   * minutes". A paid Full Day carries accessType "one_time" and would be
   * described as a One-Time Visit by any check that looked at that field
   * first; the vocabulary function tests bookingType for Full Day before
   * anything else precisely to stop that.
   */
  await smsNotify.notifyBookingConfirmed(booking, user, included ? "fullDayIncluded" : "fullDayPaid");

  try {
    await mail.sendTx(
      "admin_full_day_booked",
      process.env.MAIL_ADMIN || "getfixter@gmail.com",
      {
        name: booking.name || user.name || "-",
        phone: booking.phone || user.phone || "-",
        address: addressLine || "-",
        userId: booking.userId || user.userId || "-",
        bookingId: String(booking._id),
        bookingNumber: booking.bookingNumber,
        date: booking.date,
        fixter: booking.assignedFixterName || "",
        paymentSummary: included
          ? "Included with Elite membership"
          : `${price} paid`,
        note: booking.note || "",
        ...timeRange,
      },
      {
        bccAdmin: false,
        logContext: {
          templateKey: "admin_full_day_booked",
          bookingId: booking._id,
          bookingNumber: booking.bookingNumber,
          recipientEmail: process.env.MAIL_ADMIN || "getfixter@gmail.com",
          emailType: "admin",
          source: "fullDay",
        },
      }
    );
    // A Full Day is a booking too, so the crew gets the same "New booking"
    // notification they get for anything else. One notification type, fired
    // wherever a booking is actually created.
    await generalFixterNotify.bookingCreated(mail, {
      bookingId: booking._id,
      bookingNumber: booking.bookingNumber,
      customerName: booking.name || user.name || "",
      customerEmail: booking.email || user.email || "",
      phone: booking.phone || user.phone || "",
      date: booking.date,
      service: booking.service,
      bookingType: bookingTypeLabel(booking),
      address: addressLine,
      assignedTo: booking.assignedFixterName || "",
      note: booking.note || "",
      source: "fullDay",
    });
  } catch (error) {
    console.error("admin_full_day_booked email failed:", error.message);
  }
}

/* ---------- GET /api/bookings/full-day/config ---------- */
router.get("/full-day/config", async (_req, res) => {
  try {
    const settings = await getFullDayVisitSettings();
    return res.json(publicFullDayVisitSettings(settings));
  } catch (error) {
    console.error("Full Day settings load error:", error.message);
    return res
      .status(500)
      .json({ message: "Unable to load Full Day settings." });
  }
});

/* ---------- GET /api/bookings/full-day/availability ---------- */
router.get("/full-day/availability", async (req, res) => {
  try {
    res.set("Cache-Control", "no-store, no-cache, must-revalidate");
    const from = String(req.query.from || "").trim();
    const to = String(req.query.to || from).trim();
    const availability = await fullDayAvailabilityForRange({ from, to });
    return res.json(availability);
  } catch (error) {
    return res.status(error?.statusCode || 500).json({
      code: error?.code || "FULL_DAY_AVAILABILITY_ERROR",
      message: error?.message || "Unable to load Full Day availability.",
    });
  }
});

/* ---------- GET /api/bookings/full-day/eligibility ---------- */
/**
 * What this customer would pay. Elite members get one Full Day per billing
 * period included; everyone else, and an Elite member who has already used
 * theirs, pays. The frontend needs to know which before it shows a price, so
 * this is computed here rather than inferred from the plan name on the client.
 */
router.get("/full-day/eligibility", auth, async (req, res) => {
  try {
    const me = await User.findById(req.user.id);
    if (!me) {
      return res.status(401).json({ message: "User not found or session expired." });
    }
    const addressId = req.query.addressId || me.defaultAddressId;
    const subdoc = addressId ? me.addresses?.id?.(addressId) : null;
    if (!subdoc) {
      return res.json({
        includedAvailable: false,
        includedUsed: false,
        periodEnd: null,
        reason: "no_address",
      });
    }
    const state = await includedFullDayState({ user: me, addressId: subdoc._id });
    const loyalty = await loyaltyFullDayState({ user: me, addressId: subdoc._id });
    return res.json({
      addressId: String(subdoc._id),
      includedAvailable: state.entitled && !state.used,
      includedUsed: state.entitled && state.used,
      isElite: state.entitled || state.reason === "no_billing_period",
      periodStart: state.periodStart,
      periodEnd: state.periodEnd,
      reason: state.reason,
      /*
       * Loyalty Full Days are reported separately from the included one, and
       * deliberately so: they are extra, they do not reset with the billing
       * period, and they carry their own expiry. Folding them into
       * includedAvailable would make an Elite member who has used this period's
       * Full Day look as though they had not.
       */
      loyaltyAvailable: loyalty.available,
      loyaltyExpiresAt: loyalty.next?.expiresAt || null,
      /* Either source means the customer pays nothing for this day. */
      freeDayAvailable: (state.entitled && !state.used) || loyalty.available > 0,
    });
  } catch (error) {
    console.error("Full Day eligibility error:", error.message);
    return res.status(500).json({ message: "Unable to check Full Day eligibility." });
  }
});

/* ---------- POST /api/bookings/full-day/book ---------- */
/**
 * The Elite member's included Full Day. No money changes hands, so there is no
 * Stripe hold to hide behind: the entitlement is spent first, and only then is
 * the day taken. Spending first is deliberate. It is the step protected by a
 * unique index, so two taps of the button collide there, where the loser gets a
 * clean refusal, instead of colliding over calendar capacity where the loser
 * would have already burned the benefit.
 */
router.post(
  "/full-day/book",
  auth,
  ensureNotBlacklisted,
  upload.array("images", 10),
  sanitizeUploadedPhotos,
  async (req, res) => {
    let entitlement = null;
    let booking = null;
    const uploadedS3Keys = [];

    try {
      const settings = await getFullDayVisitSettings();
      if (!settings.enabled) {
        return res.status(503).json({
          message: "Full Day Fixter booking is temporarily unavailable.",
          code: "FULL_DAY_DISABLED",
        });
      }

      const me = await User.findById(req.user.id);
      if (!me) {
        return res.status(401).json({ message: "User not found or session expired." });
      }
      const missingContact = missingBookingContact(me);
      if (missingContact.length) return res.status(400).json(contactRequiredBody(missingContact));

      const { addressId, date, note } = req.body;
      if (!addressId || !mongoose.isValidObjectId(addressId)) {
        return res.status(400).json({ message: "Please choose an address for this booking." });
      }
      const subdoc = me.addresses?.id?.(addressId);
      if (!subdoc) {
        return res.status(400).json({ message: "Address not found on your account." });
      }
      if (!note || String(note).trim().split(/\s+/).filter(Boolean).length < 3) {
        return res.status(400).json({
          message: "Tell us what you would like done, in at least a few words.",
        });
      }
      if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date || ""))) {
        return res.status(400).json({ message: "Please choose a date." });
      }
      // Photos are optional for a Full Day; a Profixter example, if chosen, is kept.
      const library = readLibraryReference(req.body);
      if (!library.ok) {
        return res.status(library.status).json({ message: library.message, code: library.code });
      }

      const state = await includedFullDayState({ user: me, addressId: subdoc._id });
      const loyalty = await loyaltyFullDayState({ user: me, addressId: subdoc._id });

      /*
       * Two ways to have a Full Day at no charge, and the included one is spent
       * first.
       *
       * That order matters to the customer. The included day resets every
       * billing period and is lost if unused; a Loyalty day was earned, lives
       * for ninety days and can wait. Spending the perishable one first is what
       * a member would choose if they were asked, so they are not asked.
       */
      const useIncluded = state.entitled && !state.used;
      const useLoyalty = !useIncluded && loyalty.available > 0;

      if (!useIncluded && !useLoyalty) {
        if (state.entitled && state.used) {
          return res.status(409).json({
            code: "FULL_DAY_BENEFIT_ALREADY_USED",
            message:
              "You have already used your included Full Day for this billing period. You can book another for $499.",
          });
        }
        return res.status(403).json({
          code:
            state.reason === "no_billing_period"
              ? "FULL_DAY_BILLING_PERIOD_UNKNOWN"
              : "FULL_DAY_NOT_INCLUDED",
          message:
            state.reason === "no_billing_period"
              ? "We could not confirm your current billing period. Please contact us and we will book this for you."
              : "A Full Day is included with Elite. Choose the $499 Full Day instead.",
        });
      }

      // Fail before spending anything if the day is already gone.
      await assertFullDayBookable({ date });
      await ensureVisitEntitlementIndexesOnce();

      entitlement = useIncluded
        ? await consumeIncludedFullDay({
            user: me,
            addressId: subdoc._id,
            addressSnapshot: {
              line1: subdoc.line1 || "",
              city: subdoc.city || "",
              state: subdoc.state || "",
              zip: subdoc.zip || "",
              county: subdoc.county || "",
            },
            periodStart: state.periodStart,
            periodEnd: state.periodEnd,
            durationMinutes: settings.approximateHours * 60,
          })
        : await consumeLoyaltyFullDay({ entitlementId: loyalty.next._id, user: me });

      const bookingNumber = Math.floor(10000000 + Math.random() * 90000000).toString();
      const uploadResult = await uploadBookingImages({
        files: req.files || [],
        bookingDate: new Date(`${date}T12:00:00Z`),
        bookingNumber,
      });
      uploadedS3Keys.push(...uploadResult.uploadedS3Keys);

      const result = await createFullDayBooking({
        date,
        actorUser: me,
        createdByType: "customer",
        bookingData: {
          bookingNumber,
          service: FULL_DAY_SERVICE,
          selectedTask: FULL_DAY_SERVICE,
          user: req.user.id,
          userId: me.userId,
          name: me.name,
          phone: me.phone,
          email: me.email,
          addressId: subdoc._id,
          address: subdoc.line1 || "",
          unit: subdoc.unit || "",
          city: subdoc.city || "",
          state: subdoc.state || "",
          zip: subdoc.zip || "",
          county: subdoc.county || "",
          subscription: "Elite",
          accessType: "membership",
          bookingType: "full_day_visit",
          paymentState: "not_required",
          paymentStatus: "Included with Elite",
          entitlementId: entitlement._id,
          isFreeFirstVisit: false,
          note: String(note || "").trim(),
          images: uploadResult.images,
          libraryReference: library.key,
          status: "Pending",
        },
      });
      booking = result.booking;

      // The day is booked and the benefit is spent. Linking the two is
      // bookkeeping, so a failure here is logged rather than turned into an
      // error that tells the customer their booking did not happen.
      try {
        entitlement.bookingId = booking._id;
        await entitlement.save();
      } catch (linkError) {
        console.error("Full Day entitlement link failed:", linkError.message);
      }

      await sendFullDayConfirmationEmails({
        booking,
        user: me,
        settings,
        included: true,
        periodEnd: state.periodEnd,
      });

      return res.json({
        bookingId: String(booking._id),
        bookingNumber: booking.bookingNumber,
        entitlementId: String(entitlement._id),
        date: booking.date,
        scheduledStart: booking.scheduledStart,
        scheduledEnd: booking.scheduledEnd,
        included: true,
        /*
         * Which benefit paid for this day. Both cost the customer nothing, so
         * `included` stays true for either, but a confirmation screen that says
         * "your included Full Day" when they actually spent a Loyalty one would
         * leave them thinking they still had the other.
         */
        source: useLoyalty ? "loyalty_benefit" : "membership_benefit",
      });
    } catch (error) {
      console.error("Full Day booking error:", error.stack || error.message);
      try {
        if (!booking && entitlement?._id) {
          /*
           * The benefit was taken but the day was not. Give it straight back —
           * and the two kinds are given back in OPPOSITE directions, because
           * the record means opposite things.
           *
           * An included Full Day is recognised by the ABSENCE of a record, so
           * ending this record's life is what releases it. A Loyalty Full Day
           * is the record, so "canceled" would destroy the benefit the member
           * earned rather than return it; it goes back to `paid`, which is
           * where it started.
           */
          if (entitlement.source === "loyalty_benefit") {
            entitlement.status = "paid";
          } else {
            entitlement.status = "canceled";
          }
          entitlement.consumedAt = null;
          await entitlement.save();
        }
      } catch (cleanupError) {
        console.error("Full Day entitlement rollback failed:", cleanupError.message);
      }
      try {
        if (!booking && uploadedS3Keys.length) {
          await deletePublicObjects({ Bucket: S3_BUCKET, Keys: uploadedS3Keys });
        }
      } catch (_) {}
      return res.status(error?.statusCode || 500).json({
        code: error?.code || "FULL_DAY_BOOKING_FAILED",
        message: error?.message || "Unable to book your Full Day.",
      });
    }
  }
);

/* ---------- POST /api/bookings/full-day/checkout ---------- */
/**
 * The paid Full Day. Same shape as the one-time visit checkout: the day is held
 * for the length of the hold, Stripe is given the same deadline through
 * expires_at, and the webhook is what turns a hold into a reservation. Nothing
 * about the payment lives in this route beyond starting it.
 */
router.post(
  "/full-day/checkout",
  auth,
  ensureNotBlacklisted,
  upload.array("images", 10),
  sanitizeUploadedPhotos,
  async (req, res) => {
    let booking = null;
    let entitlement = null;
    const uploadedS3Keys = [];

    try {
      if (!hasStripeSecretKey()) {
        return res.status(503).json({
          message: "Secure checkout is temporarily unavailable. Please try again shortly.",
          code: "STRIPE_NOT_CONFIGURED",
        });
      }
      const settings = await getFullDayVisitSettings();
      if (!settings.enabled) {
        return res.status(503).json({
          message: "Full Day Fixter booking is temporarily unavailable.",
          code: "FULL_DAY_DISABLED",
        });
      }
      const priceId = settings.stripePriceId;
      if (!priceId) {
        return res.status(503).json({
          message: "Full Day checkout is not configured yet.",
          code: "FULL_DAY_PRICE_NOT_CONFIGURED",
        });
      }

      const me = await User.findById(req.user.id);
      if (!me) {
        return res.status(401).json({ message: "User not found or session expired." });
      }
      const missingContact = missingBookingContact(me);
      if (missingContact.length) return res.status(400).json(contactRequiredBody(missingContact));

      const { addressId, date, note } = req.body;
      if (!addressId || !mongoose.isValidObjectId(addressId)) {
        return res.status(400).json({ message: "Please choose an address for this booking." });
      }
      const subdoc = me.addresses?.id?.(addressId);
      if (!subdoc) {
        return res.status(400).json({ message: "Address not found on your account." });
      }
      if (!note || String(note).trim().split(/\s+/).filter(Boolean).length < 3) {
        return res.status(400).json({
          message: "Tell us what you would like done, in at least a few words.",
        });
      }
      if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date || ""))) {
        return res.status(400).json({ message: "Please choose a date." });
      }
      // Photos are optional for a Full Day; a Profixter example, if chosen, is kept.
      const library = readLibraryReference(req.body);
      if (!library.ok) {
        return res.status(library.status).json({ message: library.message, code: library.code });
      }
      if (!isAddressInServiceArea(subdoc)) {
        return res.status(403).json({
          message: outOfServiceAreaMessage(),
          code: "OUT_OF_SERVICE_AREA",
        });
      }

      await assertFullDayBookable({ date });

      const { pageExpiresAt, holdExpiresAt } = paidVisitCheckoutTimes(settings.holdMinutes);
      const bookingNumber = Math.floor(10000000 + Math.random() * 90000000).toString();
      const uploadResult = await uploadBookingImages({
        files: req.files || [],
        bookingDate: new Date(`${date}T12:00:00Z`),
        bookingNumber,
      });
      uploadedS3Keys.push(...uploadResult.uploadedS3Keys);

      await ensureVisitEntitlementIndexesOnce();
      entitlement = await VisitEntitlement.create({
        user: me._id,
        userId: me.userId,
        addressId: subdoc._id,
        addressSnapshot: {
          line1: subdoc.line1 || "",
          city: subdoc.city || "",
          state: subdoc.state || "",
          zip: subdoc.zip || "",
          county: subdoc.county || "",
        },
        kind: "full_day_visit",
        source: "purchase",
        status: "pending_payment",
        priceCents: settings.priceCents,
        currency: settings.currency,
        durationMinutes: settings.approximateHours * 60,
        holdExpiresAt,
      });

      const result = await createFullDayBooking({
        date,
        actorUser: me,
        createdByType: "customer",
        reservationStatus: "held",
        holdExpiresAt,
        bookingData: {
          bookingNumber,
          service: FULL_DAY_SERVICE,
          selectedTask: FULL_DAY_SERVICE,
          user: req.user.id,
          userId: me.userId,
          name: me.name,
          phone: me.phone,
          email: me.email,
          addressId: subdoc._id,
          address: subdoc.line1 || "",
          unit: subdoc.unit || "",
          city: subdoc.city || "",
          state: subdoc.state || "",
          zip: subdoc.zip || "",
          county: subdoc.county || "",
          subscription: "Full Day Fixter",
          accessType: "one_time",
          bookingType: "full_day_visit",
          paymentState: "pending",
          paymentStatus: "Pending",
          entitlementId: entitlement._id,
          paymentHoldExpiresAt: holdExpiresAt,
          isFreeFirstVisit: false,
          note: String(note || "").trim(),
          images: uploadResult.images,
          libraryReference: library.key,
          status: "Pending",
        },
      });
      booking = result.booking;

      entitlement.bookingId = booking._id;
      await entitlement.save();

      const stripeCustomerId = await resolveUserStripeCustomerId(me);
      const metadata = {
        productKind: FULL_DAY_PRODUCT_KIND,
        bookingId: String(booking._id),
        entitlementId: String(entitlement._id),
        userMongoId: String(me._id),
        userId: String(me.userId || me._id),
        addressId: String(subdoc._id),
        // Meta browser ids for the server Purchase (utils/metaBrowserIds.js).
        ...checkoutMetadataFrom(req.body),
      };
      const sessionConfig = {
        mode: "payment",
        payment_method_types: ["card"],
        line_items: [{ price: priceId, quantity: 1 }],
        client_reference_id: String(booking._id),
        metadata,
        payment_intent_data: { metadata },
        success_url: `${CLIENT_URL}/book/confirmation?booking_id=${booking._id}&session_id={CHECKOUT_SESSION_ID}`,
        /*
         * Mobile redesign (2026-12): a Full Day chosen in Book a Handyman goes
         * back there, where the draft (day, job, address) is waiting and the
         * pending checkout is released; the Full Day page keeps its own URL.
         */
        cancel_url: String(req.body.returnTo || "") === "handyman"
          ? `${CLIENT_URL}/book/handyman?canceled=1&booking_id=${booking._id}`
          : `${CLIENT_URL}/book?visit=full-day&canceled=true&booking_id=${booking._id}`,
        expires_at: Math.floor(pageExpiresAt.getTime() / 1000),
      };
      if (stripeCustomerId) sessionConfig.customer = stripeCustomerId;
      else sessionConfig.customer_email = me.email;

      const checkoutSession = await stripe.checkout.sessions.create(sessionConfig);
      if (!checkoutSession?.url) {
        throw new Error("Stripe checkout did not return a redirect URL");
      }

      entitlement.stripeCheckoutSessionId = checkoutSession.id;
      entitlement.stripeCustomerId = checkoutSession.customer
        ? String(checkoutSession.customer)
        : stripeCustomerId || null;
      await entitlement.save();

      return res.json({
        url: checkoutSession.url,
        bookingId: String(booking._id),
        entitlementId: String(entitlement._id),
        holdExpiresAt,
      });
    } catch (error) {
      console.error("Full Day checkout error:", error.stack || error.message);
      try {
        if (booking?._id) {
          await releaseFullDayCapacity(booking);
          await Booking.updateOne(
            { _id: booking._id },
            {
              $set: {
                status: "Canceled",
                paymentState: "failed",
                paymentStatus: "Failed",
              },
            }
          );
        }
      } catch (cleanupError) {
        console.error("Full Day booking cleanup failed:", cleanupError.message);
      }
      try {
        if (entitlement?._id) {
          entitlement.status = "payment_failed";
          await entitlement.save();
        }
      } catch (_) {}
      try {
        if (uploadedS3Keys.length) {
          await deletePublicObjects({ Bucket: S3_BUCKET, Keys: uploadedS3Keys });
        }
      } catch (_) {}

      if (["FULL_DAY_UNAVAILABLE", "SLOT_UNAVAILABLE", "SLOT_CONFLICT"].includes(error?.code)) {
        return res.status(409).json({
          code: "FULL_DAY_UNAVAILABLE",
          message: "That day is no longer available. Please choose another date.",
        });
      }
      return res.status(error?.statusCode || 500).json({
        code: error?.code || "FULL_DAY_CHECKOUT_FAILED",
        message: error?.message || "Unable to start Full Day checkout.",
      });
    }
  }
);

/* ---------- POST /api/bookings (create) ---------- */
router.post(
  "/",
  auth,
  ensureNotBlacklisted,
  upload.array("images", 10),
  sanitizeUploadedPhotos,
  async (req, res) => {
    res.set("X-Bookings-Route", BOOKINGS_ROUTE_VERSION);

    console.log("📸 FILE COUNT RECEIVED:", req.files?.length);
    console.log("📦 PAYLOAD SIZE (bytes):", req.headers["content-length"]);

    let counterStamped = null;
    const uploadedS3Keys = [];
    let bookingCommitted = false;
    // Declared out here so the catch block can release a reserved offer.
    let introVisitClaimed = false;
    // The new membership's first-visit exemption, spent just before the booking is written.
    let firstVisitClaimedFor = null;
    let lifetimeCheck = null;
    let clientKey = "";

    try {
      const me = await User.findById(req.user.id);
      if (!me) {
        return res.status(401).json({ message: "User not found or session expired." });
      }
      const missingContact = missingBookingContact(me);
      if (missingContact.length) return res.status(400).json(contactRequiredBody(missingContact));

      const { service, date, note, requestedDate, requestedTime } = req.body;
      const addressId = req.body.addressId;

      if (!service || !date || !note) {
        return res.status(400).json({ message: "Missing required fields." });
      }
      const library = readLibraryReference(req.body);
      if (!library.ok) {
        return res.status(library.status).json({ message: library.message, code: library.code });
      }

      /*
       * The same online free-visit submit again - a double tap, a refresh
       * while the first was in flight, a retry after a dropped connection -
       * returns the booking it already made. Checked before every free-visit
       * rule, because once the first press has booked, those rules would
       * (correctly) refuse a second free visit and the customer would read a
       * refusal for the booking they just made.
       */
      clientKey = readClientKey(req.body.clientRequestId);
      if (clientKey) {
        const made = await Booking.findOne({ user: me._id, freeVisitClientKey: clientKey }).lean();
        if (made) return res.json(bookingCreatedBody(made, { duplicate: true }));
      }

      if (!addressId || !mongoose.isValidObjectId(addressId)) {
        return res
          .status(400)
          .json({ message: "Please choose an address for this booking." });
      }

      const useReservationEngine = reservationEngineEnabled();
      const requestedStart =
        useReservationEngine &&
        /^\d{4}-\d{2}-\d{2}$/.test(String(requestedDate || "")) &&
        /^\d{2}:\d{2}$/.test(String(requestedTime || ""))
          ? moment.tz(
              `${requestedDate} ${requestedTime}`,
              "YYYY-MM-DD HH:mm",
              true,
              "America/New_York"
            )
          : null;
      const bookingDate = requestedStart?.isValid()
        ? requestedStart.toDate()
        : new Date(date);
      if (Number.isNaN(bookingDate.getTime())) {
        return res.status(400).json({ message: "Invalid date." });
      }

      const subdoc = me.addresses?.id?.(addressId);
      if (!subdoc) {
        return res.status(400).json({ message: "Address not found on your account." });
      }

      const access = await resolveBookingSubscription(me, subdoc, {
        verifyStripe: true,
      });
      const activeSub = access.subscription;

      let usingFreeFirstVisit = false;

      const capacity = await resolvePlanCapacity(activeSub);
      let plan = capacity.plan;
      let bookingLimit = capacity.bookingLimit;

      if (access.staleSubscription) {
        return res.status(403).json({
          message:
            "Your membership could not be verified as active. Please update billing or contact support before booking.",
          code: "SUBSCRIPTION_ACCESS_INACTIVE",
        });
      }

      /*
       * THE SEVEN-DAY RULE, AND THE ONLY PLACE IT IS ENFORCED.
       *
       * Members book regular visits at least seven calendar days out. It is
       * checked here, on the server, against the date the customer actually
       * asked for — because until now the lead time existed only in what the
       * calendar chose to display, and a direct POST to this endpoint would
       * happily take tomorrow. A rule the API does not check is a suggestion.
       *
       * `activeSub` is the discriminator and it is exactly the right one: the
       * branch below is the First Visit Free path, which keeps the company
       * template's own lead time. One-Time Visits and Full Days have their own
       * endpoints and are untouched. So is anything an administrator books —
       * this route is the customer's.
       */
      /*
       * Except the first visit of a membership bought after booking it
       * (utils/membershipFirstVisit): that one may take the time the customer
       * held before paying. Read here; spent atomically below.
       */
      const firstVisitExempt = Boolean(activeSub) && firstVisitExemptionActive(activeSub);
      // A retry of the press that spent it (a dropped connection, a second tap): the booking it already made.
      const spentOn = activeSub?.firstVisitExemption?.bookingId;
      if (spentOn && !firstVisitExempt) {
        const made = await Booking.findOne({ _id: spentOn, user: me._id }).lean();
        if (made && new Date(made.date).getTime() === bookingDate.getTime() && !/cancel/i.test(String(made.status || ""))) {
          return res.json(bookingCreatedBody(made, { duplicate: true }));
        }
      }
      if (activeSub) {
        const requestedYMD = bookingYMD(bookingDate);
        if (isBeforeEarliestMemberVisit(requestedYMD) && !firstVisitExempt) {
          const earliest = earliestMemberVisitYMD();
          return res.status(400).json({
            code: MEMBER_VISIT_LEAD_ERROR_CODE,
            message: memberVisitLeadMessage(),
            earliestBookableDate: earliest,
          });
        }
      }

      if (!activeSub) {
        /* The Free Visit program ended (2026-12-12): no new free first visits (utils/freeVisit/program). */
        {
          const { FREE_VISIT_ENDED, freeVisitProgramOpen } = require("../utils/freeVisit/program");
          if (!freeVisitProgramOpen()) return res.status(410).json(FREE_VISIT_ENDED);
        }
        // The introductory offer is only extended to serviceable properties.
        // ZIP is used because the user-entered county string is not trustworthy.
        if (!isAddressInServiceArea(subdoc)) {
          return res.status(403).json({
            message: outOfServiceAreaMessage(),
            code: "OUT_OF_SERVICE_AREA",
          });
        }

        // Persistent per-property state, reconciled against the claimed
        // booking. Survives booking cancellation, deletion and cleanup.
        const introState = await getIntroVisitState({
          user: me,
          address: subdoc,
          Booking,
        });

        if (introState.status === INTRO_VISIT_STATUS.CONSUMED) {
          return res.status(403).json({
            message:
              "You already used your free first visit for this address. Please purchase a subscription to book again.",
            code: "INTRO_VISIT_CONSUMED",
          });
        }

        if (introState.status === INTRO_VISIT_STATUS.CLAIMED) {
          return res.status(403).json({
            message:
              "Your free first visit is already booked for this address. Please complete or cancel it before booking again.",
            code: "INTRO_VISIT_CLAIMED",
          });
        }

        if (String(service) !== INTRO_VISIT_SERVICE) {
          return res.status(400).json({
            message:
              'Free first visit is available for "Labor Only" only. Please select "Labor Only" or purchase a plan.',
          });
        }

        // Job photos are an operational requirement: technicians review them
        // before the visit so they arrive with the right tools and materials.
        // Enforced server-side here so a crafted request cannot skip it.
        // Scoped to the free-visit branch so member validation is untouched.
        // The closest Profixter Library example is an accepted stand-in when
        // the customer has no photo to hand; real photos can follow later.
        if (!req.files?.length && !library.key) {
          return res.status(400).json({
            message:
              "Add a photo, or choose the closest Profixter example, so your technician can prepare.",
            code: "PHOTO_REQUIRED",
          });
        }

        /*
         * ONE FREE VISIT PER PERSON, FOR LIFE - not only per address.
         * Checked against every free visit on record, guest or account, by
         * account, phone, email and address (utils/freeVisit/eligibility), and
         * again under the shared lock inside the booking transaction below.
         */
        lifetimeCheck = await checkFreeVisitEligibility({
          phone: me.phone,
          email: me.email,
          address: subdoc,
          userId: me._id,
        });
        if (lifetimeCheck.decision === "blocked") {
          const refusal = freeVisitRefusal(lifetimeCheck);
          return res.status(403).json(refusal);
        }

        // Reserve the offer BEFORE creating the booking. Only one concurrent
        // request can win this update, which closes the double-claim race.
        const won = await claimIntroVisitAtomic({
          UserModel: User,
          userId: me._id,
          addressId: subdoc._id,
        });

        if (!won) {
          return res.status(403).json({
            message:
              "Your free first visit is already booked for this address. Please complete or cancel it before booking again.",
            code: "INTRO_VISIT_CLAIMED",
          });
        }

        introVisitClaimed = true;
        usingFreeFirstVisit = true;
        plan = "free";
        bookingLimit = 1;
      }

      const futureAddressBookings = await Booking.find({
        user: req.user.id,
        addressId: subdoc._id,
        date: { $gte: new Date() },
        // A "Free Visit — Admin" is the owner's gift, never part of the plan's allowance.
        accessType: { $ne: "admin" },
      })
        .select("status")
        .lean();
      const activeCount = futureAddressBookings.filter(
        (booking) => !isTerminalBookingStatus(booking.status)
      ).length;

      /*
       * The refusal a customer actually reads.
       *
       * The rule is unchanged; only the words are. It used to talk about
       * "active bookings at a time", which customers consistently heard as a
       * monthly allowance being used up — so the message now says what is
       * actually true (a visit is already booked) and what happens next (book
       * again once it is done). The internal vocabulary above is untouched.
       */
      if (bookingLimit > 0 && activeCount >= bookingLimit) {
        return res.status(400).json({
          message:
            bookingLimit === 1
              ? "You already have a visit booked for this address. Once it's completed you can book the next one."
              : "You already have two visits booked for this address. Once one of them is completed you can book the next one.",
        });
      }

      const cfg = useReservationEngine
        ? null
        : await CalendarConfig.findOne().lean();
      const tz = cfg?.timezone || "America/New_York";
      if (!useReservationEngine) {
        const capacity = Math.max(1, Number(cfg?.maxConcurrent ?? 1));
        const ymd = ymdInTZ(bookingDate, tz);
        const hh = hhmmInTZ(bookingDate, tz);
        const gate = await SlotCounter.findOneAndUpdate(
          {
            ymd,
            time: hh,
            $or: [{ count: { $lt: capacity } }, { count: { $exists: false } }],
          },
          {
            $inc: { count: 1 },
            $setOnInsert: { ymd, time: hh },
          },
          { upsert: true, new: true, setDefaultsOnInsert: true }
        );
        if (!gate || gate.count > capacity) {
          return res.status(409).json({
            code: "SLOT_UNAVAILABLE",
            message: "This time is fully booked. Please choose another time.",
          });
        }
        counterStamped = { ymd, time: hh };
      }

      const bookingNumber = Math.floor(10000000 + Math.random() * 90000000).toString();

      const images = [];
      const yyyy = bookingDate.getFullYear();
      const mm = String(bookingDate.getMonth() + 1).padStart(2, "0");
      const dd = String(bookingDate.getDate()).padStart(2, "0");
      const formattedDate = `${yyyy}-${mm}-${dd}`;

      if (S3_BUCKET) {
        const baseKey = `${S3_PREFIX}/${formattedDate}/booking-${bookingNumber}`;

        /*
         * Sanitize the batch before storing any of it.
         *
         * What stood here re-encoded only files whose NAME ended in a known
         * extension, and when sharp threw it logged a warning and uploaded the
         * original bytes anyway - so the one input most likely to be hostile
         * was the one that reached S3 untouched, wearing a Content-Type the
         * client chose. ensureSanitized decides from the bytes and has no such
         * escape hatch.
         */
        const prepared = [];
        for (const f of req.files || []) prepared.push(await ensureSanitized(f));

        for (let i = 0; i < (req.files || []).length; i += 1) {
          const f = req.files[i];
          const ready = prepared[i];
          const stem = safeName(stemOf(f.originalname));
          const key = `${baseKey}/${Date.now()}-${stem}${ready.ext}`;
          const url = await putPublicObject({
            Bucket: S3_BUCKET,
            Key: key,
            Body: ready.buffer,
            ContentType: ready.contentType,
          });
          uploadedS3Keys.push(key);
          images.push(url);
        }
      } else {
        for (const f of req.files || []) {
          images.push(`local://${safeName(f.originalname)}`);
        }
      }

      const bookingData = {
        bookingNumber,
        date: bookingDate,
        service,
        user: req.user.id,
        userId: me.userId,
        name: me.name,
        phone: me.phone,
        email: me.email,

        addressId: subdoc._id,
        address: subdoc.line1 || "",
        unit: subdoc.unit || "",
        city: subdoc.city || "",
        state: subdoc.state || "",
        zip: subdoc.zip || "",
        county: subdoc.county || "",

        subscription: usingFreeFirstVisit
          ? "Free visit"
          : activeSub.subscriptionType,
        accessType: usingFreeFirstVisit ? "free_first_visit" : "membership",
        bookingType: "membership_visit",
        paymentState: "not_required",
        isFreeFirstVisit: usingFreeFirstVisit,
        freeFirstVisitClaimedAt: usingFreeFirstVisit ? new Date() : null,
        note,
        images,
        libraryReference: library.key,
        status: "Pending",
      };
      if (usingFreeFirstVisit) {
        bookingData.freeVisitChannel = "online";
        if (clientKey) bookingData.freeVisitClientKey = clientKey;
      }
      /*
       * An online free visit is never approved by the booking itself. It is
       * reserved, then waits in "Pending Confirmation" for the owner, exactly
       * like a callback request (utils/freeVisit/guestVisit: confirm/decline),
       * and the confirmed-appointment email and text go out only then. A
       * possible repeat the lifetime check could not decide alone is flagged
       * on the same booking for the owner to verify before approving.
       */
      const applyLifetime = (result) => {
        const now = new Date();
        bookingData.freeVisitIdentity = {
          phone: result.identity.phone,
          email: result.identity.email,
          addressKey: result.identity.addressKey,
          userId: me._id,
          capturedAt: now,
        };
        bookingData.freeVisitReview = {
          required: result.decision === "review",
          reasons: result.decision === "review" ? result.reasons : [],
          matches: result.matches.slice(0, 10),
          checkedAt: now,
        };
        bookingData.status = "Pending Confirmation";
      };
      if (usingFreeFirstVisit && lifetimeCheck) applyLifetime(lifetimeCheck);
      // The first booking of the membership spends its exemption, whatever the date; two at once cannot both have it.
      if (firstVisitExempt) {
        if (await claimFirstVisitExemption(activeSub._id)) firstVisitClaimedFor = activeSub._id;
        else if (isBeforeEarliestMemberVisit(bookingYMD(bookingDate))) {
          return res.status(400).json({
            code: MEMBER_VISIT_LEAD_ERROR_CODE,
            message: memberVisitLeadMessage(),
            earliestBookableDate: earliestMemberVisitYMD(),
          });
        }
      }
      let booking;
      if (useReservationEngine) {
        // Their own sign-in hold on this time (Book a Handyman) gives way to the booking.
        await consumeSignInHold(req.body.holdToken, bookingDate).catch(() => null);
        const result = await createBookingWithReservation({
          bookingData,
          slotStart: bookingDate,
          createdByType: "customer",
          actorUser: me,
          assignmentSource: "automatic",
          // The same check again, under the lock, so a guest request and this
          // booking for the same person cannot both get through at once.
          beforeCreate: usingFreeFirstVisit
            ? async (session) => {
                await acquireFreeVisitLock(session);
                const again = await checkFreeVisitEligibility(
                  { phone: me.phone, email: me.email, address: subdoc, userId: me._id },
                  { session, excludeAccountAddress: { userId: me._id, addressId: subdoc._id } }
                );
                if (again.decision === "blocked") throw freeVisitBlockedError(again);
                applyLifetime(again);
              }
            : null,
        });
        booking = result.booking;
      } else {
        booking = new Booking(bookingData);
        await booking.save();
        await logBookingCreated({
          booking,
          actor: {
            actorUserId: me?._id || null,
            actorName: me?.name || booking.name || "Customer",
            actorEmail: me?.email || booking.email || "",
            actorRole: "customer",
            actorPosition: "",
          },
        });
      }
      bookingCommitted = true;
      if (firstVisitClaimedFor) {
        await attachFirstVisitBooking(firstVisitClaimedFor, booking._id).catch(() => null);
        // A first visit the server could not book (needs_admin) is now booked by the customer: close it.
        await closeFirstVisitDraftsFor(firstVisitClaimedFor, booking._id).catch(() => null);
      }

      // The offer was already reserved atomically before creation. Link the
      // booking to it so cancellation and completion can reconcile later.
      if (usingFreeFirstVisit) {
        try {
          await attachBookingToClaim({
            UserModel: User,
            userId: me._id,
            addressId: subdoc._id,
            bookingId: booking._id,
          });
        } catch (e) {
          console.error("attachBookingToClaim failed:", e.message);
        }
      }

      // emails (best effort)
      try {
        const addressLine = [subdoc.line1, subdoc.city, subdoc.state, subdoc.zip]
          .filter(Boolean)
          .join(", ");

        const nyTime = new Date(booking.date).toLocaleString("en-US", {
          timeZone: tz,
          weekday: "long",
          year: "numeric",
          month: "long",
          day: "numeric",
          hour: "2-digit",
          minute: "2-digit",
          hour12: true,
        });

        await mail.sendTx(
          "booking_created",
          me.email,
          {
            name: me.name || me.email.split("@")[0],
            bookingNumber: booking.bookingNumber,
            date: booking.date,
            service: booking.service,
            address: addressLine,
          },
          {
            bccAdmin: false,
            logContext: {
              bookingId: booking._id,
              bookingNumber: booking.bookingNumber,
              customerName: me.name || booking.name || "",
              customerEmail: me.email || booking.email || "",
              recipientName: me.name || "",
              recipientEmail: me.email,
              emailType: "transactional",
              source: "bookingCreate",
            },
          }
        );

        await mail.sendPromo(process.env.MAIL_ADMIN || "getfixter@gmail.com", {
          subject: adminSubjects.booking(usingFreeFirstVisit ? "Free visit to approve" : "New Booking", { name: me.name, date: bookingDate }),
          html: `
              <h2>${usingFreeFirstVisit ? "Online free visit - awaiting your approval" : "New Booking Created"}</h2>
              ${
                usingFreeFirstVisit
                  ? "<p>Booked online with the customer's own account and address. The time is held; nothing is sent to the customer as confirmed until you approve it in Admin &gt; Jobs.</p>"
                  : ""
              }
              <ul>
                <li><strong>Name:</strong> ${me.name}</li>
                <li><strong>Email:</strong> ${me.email}</li>
                <li><strong>Phone:</strong> ${me.phone || "-"}</li>
                <li><strong>Service:</strong> ${booking.service}</li>
                <li><strong>Date:</strong> ${nyTime}</li>
                <li><strong>Address:</strong> ${addressLine}</li>
                <li><strong>Booking #:</strong> ${booking.bookingNumber}</li>
                ${
                  booking.libraryReference
                    ? `<li><strong>Job type (Profixter example):</strong> ${libraryLabel(booking.libraryReference)}</li>`
                    : ""
                }
                <li><strong>Customer photos:</strong> ${(booking.images || []).length || "Not added yet"}</li>
                ${
                  booking.freeVisitReview?.required
                    ? `<li><strong>Verify this free visit:</strong> possible repeat customer (${(booking.freeVisitReview.reasons || []).join(", ").replace(/_/g, " ")}). Check before you approve it.</li>`
                    : ""
                }
              </ul>
            `,
          logContext: {
            templateKey: "admin_booking_created",
            bookingId: booking._id,
            bookingNumber: booking.bookingNumber,
            customerName: me.name || booking.name || "",
            customerEmail: me.email || booking.email || "",
            recipientEmail: process.env.MAIL_ADMIN || "getfixter@gmail.com",
            emailType: "admin",
            source: "bookingCreate",
          },
        });
      } catch (mailErr) {
        console.log("Mail booking_created error:", mailErr.message);
      }

      /*
       * The confirmation text.
       *
       * Outside the mail try block on purpose: the two channels are
       * independent, and a mail failure that also swallowed the text would
       * be the same coupling that let an unrelated SMS process suppress the
       * 24-hour reminder email. smsNotify never throws, so no guard is
       * needed here and none is added, which keeps the booking response
       * unaffected by anything the SMS system does.
       */
      // An online free visit is not confirmed yet: its confirmation text and
      // the crew's copy are sent once, when the owner approves it.
      if (!usingFreeFirstVisit) await smsNotify.notifyBookingConfirmed(booking, me, "bookingCreate");

      // Crew copy, kept separate so it cannot affect the customer or Admin mail.
      if (!usingFreeFirstVisit) try {
        await generalFixterNotify.bookingCreated(mail, {
          bookingId: booking._id,
          bookingNumber: booking.bookingNumber,
          customerName: me.name || booking.name || "",
          customerEmail: me.email || booking.email || "",
          phone: me.phone || booking.phone || "",
          date: booking.date,
          service: booking.service,
          bookingType: bookingTypeLabel(booking),
          address: addressLine,
          note: [
            booking.libraryReference ? `Job type (Profixter example): ${libraryLabel(booking.libraryReference)}` : "",
            booking.note || "",
          ]
            .filter(Boolean)
            .join("\n"),
          source: "bookingCreate",
        });
      } catch (notifyErr) {
        console.log("General Fixter booking_created notify error:", notifyErr.message);
      }

      const nycTime = bookingDate.toLocaleTimeString("en-US", {
        timeZone: tz,
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      });

      return res.json({
        message: "Booking created",
        booking: {
          bookingNumber,
          service,
          date: bookingDate.toISOString(),
          time: nycTime,
          status: booking.status || "Pending",
        },
      });
    } catch (error) {
      console.error("❌ Booking Error:", error.stack || error.message);

      // The introductory offer was reserved before booking creation. If the
      // booking never committed, hand it back so the customer is not left
      // holding a claim they could not use. Never releases a consumed offer.
      try {
        if (firstVisitClaimedFor && !bookingCommitted) await releaseFirstVisitExemption(firstVisitClaimedFor);
      } catch (releaseError) {
        console.error("releaseFirstVisitExemption failed:", releaseError?.message);
      }

      try {
        if (introVisitClaimed && !bookingCommitted) {
          await releaseIntroVisitClaim({
            UserModel: User,
            userId: req.user.id,
            addressId: req.body.addressId,
          });
        }
      } catch (releaseError) {
        console.error("releaseIntroVisitClaim failed:", releaseError?.message);
      }

      try {
        if (counterStamped && !bookingCommitted) {
          await SlotCounter.updateOne(
            { ymd: counterStamped.ymd, time: counterStamped.time },
            { $inc: { count: -1 } }
          );
        }
      } catch (_) {}
      try {
        if (uploadedS3Keys.length && !bookingCommitted) {
          await deletePublicObjects({
            Bucket: S3_BUCKET,
            Keys: uploadedS3Keys,
          });
        }
      } catch (cleanupError) {
        console.error(
          "S3 booking upload cleanup failed:",
          cleanupError?.message || cleanupError
        );
      }

      // A concurrent copy of the same submit won: answer with its booking.
      if (clientKey && !bookingCommitted) {
        try {
          const made = await Booking.findOne({ user: req.user.id, freeVisitClientKey: clientKey }).lean();
          if (made) return res.json(bookingCreatedBody(made, { duplicate: true }));
        } catch (_) {}
      }

      const msg = (error && (error.message || "")).toString();
      if (error?.code === "FREE_VISIT_USED" || error?.code === "FREE_VISIT_ACTIVE") {
        return res.status(403).json(freeVisitRefusal(error.eligibility || { code: error.code }));
      }
      if (
        ["SLOT_UNAVAILABLE", "SLOT_CONFLICT", "TECHNICIAN_UNAVAILABLE"].includes(
          error?.code
        )
      ) {
        let suggestions = [];
        try {
          suggestions = await suggestNextAvailableSlots({
            slotStart:
              req.body?.requestedDate && req.body?.requestedTime
                ? moment.tz(
                    `${req.body.requestedDate} ${req.body.requestedTime}`,
                    "YYYY-MM-DD HH:mm",
                    "America/New_York"
                  ).toDate()
                : new Date(req.body?.date),
          });
        } catch (_) {}
        return res.status(409).json({
          code: "SLOT_UNAVAILABLE",
          message: "This time is no longer available. Please choose another time.",
          suggestions,
        });
      }
      if (error?.code === "TRANSACTIONS_UNAVAILABLE") {
        return res.status(503).json({
          code: "TRANSACTIONS_UNAVAILABLE",
          message: "Booking is temporarily unavailable. Please try again later.",
        });
      }
      if (error?.name === "ValidationError" || /validation failed/i.test(msg)) {
        const first =
          (error.errors && Object.values(error.errors)[0]?.message) || msg;
        return res.status(400).json({ message: first });
      }

      return res.status(500).json({ message: "Booking failed", error: msg });
    }
  }
);

module.exports = router;
/* Reused by Admin's "Create Visit" (utils/admin/adminVisits.js) so a member's limit is one rule. */
module.exports.resolveBookingSubscription = resolveBookingSubscription;
module.exports.resolvePlanCapacity = resolvePlanCapacity;
/* Guest checkout (routes/guestBookings.js) stores photos exactly as a signed-in booking does. */
module.exports.uploadBookingImages = uploadBookingImages;
