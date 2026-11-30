const mongoose = require("mongoose");
const { buildUserSearchFields } = require("../utils/userSearchFields");

const AddressSchema = new mongoose.Schema(
  {
    label: { type: String, default: "Address" },
    line1: { type: String, required: true },
    /*
     * Apartment / unit, on its own. Since signup asked for it the unit has been
     * folded into line1 (the address key: "Apt 1" and "Apt 2" are two homes),
     * and it still is; this copy only lets a screen show and edit it as a field.
     * Absent on addresses saved before it existed. See utils/formatAddress.
     */
    unit: { type: String, default: "", trim: true, maxlength: 40 },
    city: { type: String, required: true },
    state: { type: String, required: true, default: "NY" },
    zip: { type: String, required: true },
    county: { type: String, default: "" },

    /*
     * What the address lookup gave us, when the address came from one.
     *
     * All three are optional and absent on every address created before signup
     * started searching instead of asking for five fields, so nothing reads
     * them without a fallback. They are stored because they are free at the
     * point of collection and expensive to obtain later: placeId is a stable
     * handle for re-resolving the property, and the coordinates are a real
     * position rather than the ZIP centroid the membership map has to settle
     * for today.
     *
     * Coordinates are only ever written after being tested against their own
     * ZIP's polygon — see utils/addressVerification. Nothing about eligibility
     * reads them; that is still the ZIP allowlist's job.
     */
    placeId: { type: String, default: "" },
    lat: { type: Number, default: null },
    lng: { type: Number, default: null },

    // First Visit Free acquisition state, tracked per property.
    // Deliberately independent of the Booking lifecycle so cancel/delete/cleanup
    // can never reset a consumed offer. Absent on existing addresses; derived
    // lazily from booking history on first read (see utils/introVisitEligibility).
    introVisit: {
      status: {
        type: String,
        enum: ["available", "claimed", "consumed"],
        default: undefined,
      },
      bookingId: { type: mongoose.Schema.Types.ObjectId, default: null },
      claimedAt: { type: Date, default: null },
      consumedAt: { type: Date, default: null },
    },
  },
  { _id: true, timestamps: false }
);

const UserSchema = new mongoose.Schema(
  {
    userId: { type: String, required: true, unique: true },
    /*
     * Optional since sign-in by phone or email code: a verified customer may
     * not have told us their name yet, and is asked for it later, gently.
     */
    name: { type: String, default: "" },
    /**
     * Not unique on its own. See the {email, role} index below: one person may
     * hold a customer account and a separate Fixter account on the same address.
     */
    email: { type: String, lowercase: true, trim: true },
    password: { type: String, required: false }, // Optional for Google OAuth users
    phone: { type: String, required: false }, // Optional for Google OAuth users
    firstName: { type: String, trim: true, default: "" },
    lastName: { type: String, trim: true, default: "" },
    role: {
      type: String,
      enum: ["customer", "employee", "admin"],
      default: "customer",
      required: true,
      index: true,
    },
    employeePosition: {
      type: String,
      enum: ["Fixter", "General Fixter", "Telemarketer", null],
      default: null,
    },
    isActive: { type: Boolean, default: true, required: true, index: true },
    /*
     * Staff access (utils/adminAccess.js). employeeTitle is free text the owner
     * types ("Marketing Manager") and grants nothing. adminSections are the
     * Admin sections the owner switched on for this employee; permissions are
     * computed from them on every request. Both are empty for every account
     * that existed before them, so nobody gained access by their arrival.
     */
    employeeTitle: { type: String, trim: true, default: "", maxlength: 80 },
    adminSections: { type: [String], default: [] },
    /*
     * The SECTIONS_VERSION adminSections were last written under. Absent means
     * saved before versioning; no default, so an old record never looks current.
     */
    adminSectionsVersion: { type: Number },
    /**
     * Explicitly keep this account out of lifecycle marketing.
     *
     * For internal, demo and test accounts. Deliberately an explicit flag
     * rather than a guess at the address: excluding domains that merely look
     * like tests would eventually hide a real customer, and "test.com" is a
     * genuine registered domain somebody could be using.
     */
    excludeFromMarketing: { type: Boolean, default: false },
    mustChangePassword: { type: Boolean, default: false },
    /*
     * A one-time password Admin issued (utils/auth/temporaryPassword.js).
     * While issuedAt is set the account's password IS the temporary one: it
     * opens only the set-a-new-password screen, and stops working at
     * expiresAt or the moment a real password replaces it.
     */
    temporaryPassword: {
      issuedAt: { type: Date, default: null },
      expiresAt: { type: Date, default: null },
      issuedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
      issuedByName: { type: String, default: "" },
    },
    /*
     * A Telemarketer account set up from an invitation link
     * (utils/auth/staffSetup.js). While pending, the account has no usable
     * password and opens nothing. Only the SHA-256 of the link's token is kept.
     */
    staffSetup: {
      pending: { type: Boolean, default: false },
      tokenHash: { type: String, default: null },
      issuedAt: { type: Date, default: null },
      expiresAt: { type: Date, default: null },
      issuedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
      issuedByName: { type: String, default: "" },
      lastSentAt: { type: Date, default: null },
      lastSentTo: { type: String, default: "" },
      sendCount: { type: Number, default: 0 },
      completedAt: { type: Date, default: null },
      convertedAt: { type: Date, default: null },
    },
    /* Set when Admin created this account by phone. Provenance only. */
    adminCreated: {
      at: { type: Date, default: null },
      by: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
      byName: { type: String, default: "" },
      accessEmailSentAt: { type: Date, default: null },
      accessSmsSentAt: { type: Date, default: null },
    },
    isDefaultFixter: { type: Boolean, default: false },
    employeeAvailabilityStatus: {
      type: String,
      enum: ["Available", "Busy", "Vacation", "Sick", "Training", "Inactive"],
      default: "Available",
      index: true,
    },

    // Google OAuth
    googleId: { type: String, unique: true, sparse: true }, // Google user ID
    /** Apple's stable `sub` for this person. Never changes, even if they hide their email. */
    appleId: { type: String, unique: true, sparse: true },
    /*
     * PROOF, not presence. phone and email can hold values a customer typed
     * years ago that nobody ever confirmed. These stamps are set only when the
     * person proved control of the identifier (a code we sent, or a provider
     * that verified it), and only verified identifiers can ever sign anybody
     * into an existing account.
     */
    phoneVerifiedAt: { type: Date, default: null },
    emailVerifiedAt: { type: Date, default: null },
    /*
     * An email typed at checkout by a customer who proved their PHONE with a
     * code (2026-11-19): one code is enough to buy. Until it is verified it is
     * a receipt address only - it never opens this account (email code, Google,
     * Apple, password reset all refuse it; utils/auth/accounts inboxOpensAccount),
     * never links guest visits, and gets no marketing.
     */
    emailUnconfirmedAt: { type: Date, default: null },
    /**
     * Staff typed this email (Admin created the account, or Admin changed the
     * email), 2026-11-20. Until the customer proves it with a code it opens
     * nothing: no email code, Google, Apple or password reset, and the
     * temporary password works only together with a code to the phone
     * (utils/auth/accounts inboxOpensAccount / staffEmailUnproved). Accounts
     * Admin created before this field are recognised by adminCreated.at.
     */
    emailEnteredByStaffAt: { type: Date, default: null },
    /**
     * Staff typed this phone number on a call when Admin created the account,
     * 2026-11-20. A code to it signs the customer in directly while the account
     * trusts nothing else of theirs, and no other account lists the number
     * (routes/authV2.js phone verify; utils/auth/accounts staffPhoneUnproved).
     * Accounts Admin created earlier are recognised by adminCreated.at.
     */
    phoneEnteredByStaffAt: { type: Date, default: null },
    /** Admin changed the number after the account existed: it never opens the account by a code alone. */
    phoneChangedByStaffAt: { type: Date, default: null },
    /** Apple "Hide My Email" relay address: real and deliverable, but not their own inbox. */
    emailIsAppleRelay: { type: Boolean, default: false },
    /** How the account was first created, for reporting. Never used for access. */
    signupMethod: {
      type: String,
      enum: ["password", "phone", "email_code", "google", "apple", "admin", null],
      default: null,
    },
    /** Every way this person has signed in, e.g. ["password","phone","google"]. */
    authProviders: { type: [String], default: [] },
    /*
     * Bumped when a password is reset, which ends every session issued before.
     * Tokens carry it as "tv"; tokens from before this existed carry none and
     * count as 0, so nobody is signed out by its arrival.
     */
    tokenVersion: { type: Number, default: 0 },
    /*
     * When and under which wording the person accepted the Terms and Privacy
     * Policy by continuing (consentText "terms.continue.v1"). Accounts from
     * the old form accepted with a checkbox and have neither field.
     */
    termsAcceptedAt: { type: Date, default: null },
    termsVersion: { type: String, default: "" },

    // Legacy primary address (kept for backward compatibility)
    address: { type: String, default: "" },
    city: { type: String, default: "" },
    state: { type: String, default: "" },
    zip: { type: String, default: "" },
    county: { type: String, default: "" },

    // NEW: multi-address support
    addresses: { type: [AddressSchema], default: [] },
    defaultAddressId: { type: mongoose.Schema.Types.ObjectId, default: null },

    // Stripe
    stripeCustomerId: { type: String },

    search: {
      names: { type: [String], default: [] },
      emails: { type: [String], default: [] },
      phone: { type: String, default: "" },
      addresses: { type: [String], default: [] },
    },

    // Legacy single subscription flag (kept for older code/compat)
    subscription: { type: String, default: null },
    subscriptionExpiry: { type: Date, default: null },
    subscriptionStart: { type: Date, default: null },

    // ✅ Added: store latest purchase data for confirmation page tracking
    /**
     * The last checkout, and everything needed to report it to Meta.
     *
     * THE TRACKING FIELDS BELOW WERE BEING WRITTEN AND SILENTLY DISCARDED.
     *
     * routes/stripe.js has always generated an eventId at checkout and set it
     * here along with the click cookies, the IP and the user agent. None of
     * them were declared, and Mongoose strict mode drops undeclared paths on
     * write without complaining - so the field was set, the write succeeded,
     * and nothing arrived. The Stripe webhook then read lastPurchase.eventId,
     * found undefined, and fell back to an id derived from the Stripe session
     * that the browser has no way to know. Every membership conversion was
     * therefore sent to Meta twice under two different ids, and sent without
     * the fbp/fbc that connect it to the ad click.
     *
     * Declaring them is the whole fix. The behaviour the code always intended
     * starts working the moment the schema stops discarding it.
     */
    lastPurchase: {
      token: { type: String, default: null },
      stripeSessionId: { type: String, default: null },
      plan: { type: String, default: null },
      value: { type: Number, default: 0 },
      currency: { type: String, default: "USD" },
      createdAt: { type: Date, default: null },
      /* The id the browser must reuse so Meta counts one conversion, not two. */
      eventId: { type: String, default: null },
      billingCycle: { type: String, default: null },
      /* The webhook's verdict (utils/analytics/membershipConversion): only "new_paid" is reported as a conversion. */
      conversion: { type: String, default: null },
      addressId: { type: mongoose.Schema.Types.ObjectId, default: null },
      /* Meta's own identifiers, stored raw because Meta requires them raw. */
      fbp: { type: String, default: null },
      fbc: { type: String, default: null },
      sourceUrl: { type: String, default: null },
      clientIp: { type: String, default: null },
      userAgent: { type: String, default: null },
      phone: { type: String, default: null },
      updatedAt: { type: Date, default: null },
    },

    /**
     * Which ad, if any, produced this customer.
     *
     * Written once, when the account is created, from parameters that only ever
     * existed on the landing URL - this app routes on the client, so the first
     * tap after arrival replaces the query string and the campaign is gone.
     *
     * Kept on the user rather than only sent to Meta because the ad agency
     * needs to answer "which campaign produced paying members" against our own
     * data, not only inside Meta's attribution window.
     */
    /*
     * A Telemarketer's home address, recorded by the owner (optional). Used only
     * by the sales-desk self-referral check (a customer at the same address is
     * flagged for review, never refused). Returned only to the owner.
     */
    staffHomeAddress: {
      line1: { type: String, default: "", maxlength: 120 },
      unit: { type: String, default: "", maxlength: 40 },
      city: { type: String, default: "", maxlength: 60 },
      zip: { type: String, default: "", maxlength: 10 },
    },
    attribution: {
      utmSource: { type: String, default: null },
      utmMedium: { type: String, default: null },
      utmCampaign: { type: String, default: null },
      utmContent: { type: String, default: null },
      utmTerm: { type: String, default: null },
      fbclid: { type: String, default: null },
      landingPath: { type: String, default: null },
      referrer: { type: String, default: null },
      /* Click ids and Meta ad identity, from the ad URL parameters. */
      gclid: { type: String, default: null },
      campaignId: { type: String, default: null },
      adsetId: { type: String, default: null },
      adsetName: { type: String, default: null },
      adId: { type: String, default: null },
      adName: { type: String, default: null },
      /* ?source= on our own links (event QR, referral). */
      refSource: { type: String, default: null },
      /* ?ref= code (an employee's sales referral link, an event code). Evidence only. */
      refCode: { type: String, default: null },
      /* The first page this browser ever saw, marketing or not. */
      firstLandingPath: { type: String, default: null },
      firstReferrer: { type: String, default: null },
      firstSeenAt: { type: Date, default: null },
      fbclidAt: { type: Date, default: null },
      visitorId: { type: String, default: null },
      capturedAt: { type: Date, default: null },
    },

    /**
     * SMS communication preferences.
     *
     * BOTH CHANNELS NOW REQUIRE AN AFFIRMATIVE TICK. ABSENCE IS NEVER CONSENT.
     *
     * This used to be asymmetric: marketing needed an opt-in, and transactional
     * was allowed unless the customer had said no. The reasoning was that a
     * number given to book a visit was given in order to be texted about that
     * visit. A carrier reviewer read the same arrangement as making SMS a
     * condition of having an account - the customer could not create one
     * without handing over a number we would then text - and rejected the A2P
     * campaign for forced consent (error 30923).
     *
     * So absence now means NO on both channels. A customer registers, books and
     * pays with neither box ticked and is never texted; everything reaches them
     * by email exactly as before. The only thing that turns service SMS on is
     * the customer turning it on.
     *
     * Every field stays optional and absent on documents written before this
     * existed, so nothing is backfilled and no historical record is rewritten.
     * Nobody is grandfathered in: an account that predates the checkbox has no
     * transactionalEnabled, which now reads as off, which is the honest answer
     * because that customer was never actually asked.
     *
     * false and absent are both "not eligible" but they stay distinguishable
     * forever - false means a person chose to switch it off, absent means we
     * never asked - because only one of those is worth a follow-up conversation.
     *
     * None of this overrides SmsOptOut. A STOP from the handset wins over every
     * preference recorded here.
     */
    /**
     * A record that this account predates the current consent system.
     *
     * ADMINISTRATIVE PROVENANCE. NOT CONSENT. THE DISTINCTION IS THE POINT.
     *
     * 157 people registered under the previous flow, whose required checkbox
     * read "I agree to the Terms of Service and Privacy Policy" and said
     * nothing about messaging. Service SMS was never put to them as a question
     * - it was permitted by the absence of an opt-out, which is the exact
     * arrangement a carrier rejected as forced consent.
     *
     * So these fields say what is true and only what is true: this account
     * existed before we started asking properly. They do NOT say the customer
     * agreed to anything, and nothing in smsEligibility reads them. A test
     * asserts that: marking an account legacy leaves it exactly as ineligible
     * for SMS as it was a moment earlier.
     *
     * What they are FOR is answering, later and honestly, "who are the people
     * we have never asked?" - which is the list you would need to run a
     * proper re-consent campaign, and which is otherwise indistinguishable
     * from "people who declined".
     */
    legacyRegisteredUser: { type: Boolean, default: undefined },
    legacyCommunicationStateSource: { type: String, default: "" },
    legacyCommunicationStateMigratedAt: { type: Date, default: null },
    /*
     * A snapshot of createdAt taken at migration time. Duplicated on purpose:
     * the provenance record should be able to answer "what was the evidence"
     * without depending on another field staying untouched.
     */
    legacyRegisteredAt: { type: Date, default: null },

    /**
     * WHY this account's communication state is what it is.
     *
     * Admin needs to tell five situations apart that all look like a boolean
     * on a screen, and the boolean cannot say which it is:
     *
     *   current_web_consent          they ticked today's box themselves
     *   historical_legacy_migration  carried over from the old registration
     *   customer_opt_out             they turned it off
     *   admin_suppression            we turned it off for them
     *   carrier_stop                 they texted STOP to the handset
     *
     * It is DESCRIPTIVE. smsEligibility does not read it, and must not start:
     * the booleans and the SmsOptOut row remain the only things that decide
     * whether a message may go. This field exists so a person looking at a
     * customer can answer "why", which is otherwise unanswerable.
     */
    communicationStateBasis: { type: String, default: "" },

    /**
     * The provenance of a legacy consent migration, kept apart from the
     * consent record itself.
     *
     * migratedAt is when WE ran the migration. It is deliberately not written
     * into transactionalConsentAt, which holds the customer's original
     * registration date - the actual historical act. Conflating the two would
     * make every legacy account look like it consented on the afternoon
     * somebody ran a script.
     */
    legacyConsentMigration: {
      version: { type: String, default: "" },
      migratedAt: { type: Date, default: null },
      basis: { type: String, default: "" },
      historicalRegisteredAt: { type: Date, default: null },
    },

    smsPreferences: {
      transactionalEnabled: { type: Boolean, default: undefined },
      marketingEnabled: { type: Boolean, default: undefined },
      /** When and how they consented to service texts. Evidence, not decoration. */
      transactionalConsentAt: { type: Date, default: null },
      transactionalConsentSource: { type: String, default: "" },
      /** When and how they consented to marketing. Evidence, not decoration. */
      marketingConsentAt: { type: Date, default: null },
      marketingConsentSource: { type: String, default: "" },
      /*
       * When Admin records it: how the customer agreed (phone_call,
       * customer_email, customer_text, signed_form), what shows it, and who
       * recorded it. utils/consent/marketingSmsBasis.js reads these.
       */
      marketingConsentMethod: { type: String, default: "" },
      marketingConsentEvidence: { type: String, default: "" },
      marketingConsentRecordedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
      /* Last time Admin emailed the one-click confirmation link. */
      marketingConfirmRequestedAt: { type: Date, default: null },
      optedOutAt: { type: Date, default: null },
      optOutSource: { type: String, default: "" },
    },

    /**
     * Marketing EMAIL: the customer's own explicit choice, when they made one.
     *
     * Email follows the opt-out model US law (CAN-SPAM) sets for customers we
     * already serve: a registered customer may be sent marketing until they
     * unsubscribe, and every email carries a one-click unsubscribe. So the
     * GATE is the suppression list (EmailSuppression), which every send reads;
     * this records only the stronger evidence of somebody who switched it on
     * themselves in their account. Absent = never asked (still emailable under
     * the opt-out rule), never "agreed".
     */
    emailPreferences: {
      marketingConsentAt: { type: Date, default: null },
      marketingConsentSource: { type: String, default: "" },
      marketingConsentVersion: { type: String, default: "" },
      /*
       * Booking notices by email (utils/emailService SERVICE_EMAIL_KEYS).
       * Absent = on. Only Admin switches it off today; security, billing and
       * membership emails are never affected.
       */
      serviceEnabled: { type: Boolean, default: undefined },
      serviceChangedAt: { type: Date, default: null },
      serviceChangeSource: { type: String, default: "" },
    },

    /*
     * Post-visit review requests (jobs/bookingReviewRequests.js).
     *
     * reviewRequestLastAt is when this customer was last ASKED, whichever of
     * their bookings it was for. The job reserves it atomically before an
     * email goes out, so two bookings - or two servers - can never both ask
     * inside the cooldown.
     *
     * reviewedUs is the owner's own mark that this customer left a Google
     * review: set by hand in Admin, never guessed from review names. While it
     * is set nobody asks them again, and clearing it sends nothing for past
     * visits.
     */
    reviewRequestLastAt: { type: Date, default: null },
    reviewedUs: {
      at: { type: Date, default: null },
      by: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
      byName: { type: String, default: "" },
    },

    /*
     * Staff-only notes about the customer (Admin profile). Never shown to the
     * customer and never sent anywhere. Each note is written once and audited.
     */
    adminNotes: {
      type: [
        new mongoose.Schema(
          {
            text: { type: String, required: true, trim: true, maxlength: 2000 },
            authorId: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
            authorName: { type: String, default: "" },
            at: { type: Date, default: Date.now },
          },
          { _id: true }
        ),
      ],
      default: undefined,
    },
    /*
     * Archived in Admin: hidden from the default customer lists, nothing else.
     * The account, its sign-in, bookings, memberships and history are untouched,
     * and unarchiving puts it back. Admin never hard-deletes from the new screens.
     */
    archivedAt: { type: Date, default: null },
    archivedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    archivedByName: { type: String, default: "" },
    archiveReason: { type: String, default: "" },

    // Non-subscriber nurture sequence tracking
    nurture: {
      email1SentAt: { type: Date, default: null },
      email2SentAt: { type: Date, default: null },
      email3SentAt: { type: Date, default: null },
    },
  },
  { timestamps: true }
);

/**
 * One account per email PER ROLE, rather than one account per email.
 *
 * WHY THIS LOOSENED
 * The same person can be both a customer and a Fixter. Somebody who pays for
 * their own membership and also works here had to choose which one their email
 * belonged to, and creating their employee account meant either giving them a
 * second address or damaging the customer record they already had. Neither is
 * acceptable, so the two are now separate User documents that happen to share
 * an email.
 *
 * WHAT IT STILL GUARANTEES
 * Two customers can never share an email, and two employees can never share
 * one, which is the duplicate that actually causes harm. The database enforces
 * both; the application does not have to be trusted for it.
 *
 * WHAT IT DELIBERATELY DOES NOT DO
 * It does not merge the records, and nothing reads one to answer questions
 * about the other. Every lookup that could now match two documents goes through
 * utils/userLookup, which makes the caller say which kind of account it means.
 *
 * A note on the 115 legacy documents with role null: they predate the field and
 * are never rewritten. A null-role record and a customer record could in
 * principle share an email under this index, but no code path can create that,
 * because registration still refuses any email that already exists at all.
 */
UserSchema.index(
  { email: 1, role: 1 },
  {
    unique: true,
    // Replaces "user_email_role_unique_idx" via utils/migrations/userEmailIndex
    // (built first, old one dropped second, so uniqueness never lapses).
    name: "user_email_role_unique_partial_idx",
    /*
     * Only when there IS an email. A customer who signed in by phone has none,
     * and without this every such customer would collide on "no email". The
     * guarantee for real addresses is unchanged. New code never stores an
     * empty string (that is still a string, and would collide); it leaves the
     * field absent instead.
     */
    partialFilterExpression: { email: { $type: "string" } },
  }
);

/*
 * Phone numbers are deliberately NOT unique, verified or not: a household
 * shares one mobile, and each person keeps their own account on it (see
 * test_sms_integration "Shared phone numbers"). Signing in by phone code asks
 * which account to open when more than one has verified the same handset.
 */
UserSchema.index({ phone: 1, phoneVerifiedAt: 1 }, { name: "user_phone_verified_idx" });
UserSchema.index(
  { "staffSetup.tokenHash": 1 },
  { name: "user_staff_setup_token_idx", partialFilterExpression: { "staffSetup.tokenHash": { $type: "string" } } }
);

UserSchema.index(
  { isDefaultFixter: 1 },
  {
    unique: true,
    partialFilterExpression: { isDefaultFixter: true },
  }
);
UserSchema.index({ role: 1, isActive: 1, "search.names": 1 }, { name: "user_customer_search_names_idx" });
UserSchema.index({ role: 1, isActive: 1, "search.emails": 1 }, { name: "user_customer_search_emails_idx" });
UserSchema.index({ role: 1, isActive: 1, "search.phone": 1 }, { name: "user_customer_search_phone_idx" });
UserSchema.index({ role: 1, isActive: 1, "search.addresses": 1 }, { name: "user_customer_search_addresses_idx" });

UserSchema.pre("validate", function populateSearchFields(next) {
  this.search = buildUserSearchFields(this);
  next();
});

module.exports = mongoose.model("User", UserSchema);
