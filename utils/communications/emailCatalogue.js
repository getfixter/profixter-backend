/**
 * Every email key this application can write to EmailLog, and what we do about it.
 *
 * THE RULE THIS FILE ENFORCES: NO MYSTERY EMAIL.
 *
 * Before Phase 2 the Communications screen showed the 34 templates that go
 * through sendTx and silently omitted everything sent through sendRaw or
 * sendPromo - roughly twenty more keys, including contracts, invoices,
 * signature requests and every internal alert. An admin looking at
 * Communications would have concluded those did not exist.
 *
 * So every key is listed here with a disposition, and a test asserts that any
 * key appearing in a templateKey literal anywhere in the codebase has an entry.
 * Adding a new email without classifying it fails CI, which is the only way a
 * list like this stays true.
 *
 * THE THREE DISPOSITIONS
 *
 *   editable    Registered through sendTx with a token form. Admin controls the
 *               subject and body; the branded frame stays system-managed.
 *
 *   visible     Listed, described and previewable where possible, but the body
 *               is assembled at the call site rather than from a template - an
 *               internal alert built from a booking, a campaign whose copy the
 *               admin already wrote elsewhere. Making these editable would mean
 *               moving call-site logic into the database for no benefit.
 *
 *   generated   The body IS a generated document: a contract, an invoice, a
 *               change order, an executed signature packet. The content is
 *               legally or financially load-bearing and is produced from
 *               project data. Letting anybody retype it in an admin form would
 *               be the single most dangerous edit box in the product, so these
 *               are shown and explained and their content is never editable.
 */

const DISPOSITIONS = { EDITABLE: "editable", VISIBLE: "visible", GENERATED: "generated" };

/**
 * Keys that do NOT go through the sendTx registry.
 *
 * `category` mirrors the A/B/C classification: A customer-facing system mail,
 * B internal or operational, C generated document delivery.
 */
const NON_REGISTRY_EMAILS = {
  /* ---------------- A: customer-facing, security-critical ---------------- */
  native_signature_request: {
    label: "Signature request",
    category: "A",
    disposition: DISPOSITIONS.VISIBLE,
    audience: "Customer",
    channelClass: "transactional",
    trigger: "An admin sends a contract, estimate or change order for e-signature.",
    source: "utils/esign/signingEmails.js",
    protectedNote:
      "Carries a single-use signing link bound to one document and signer. The link and the " +
      "document summary are built at the call site from the signing record.",
  },
  native_signature_reminder: {
    label: "Signature reminder",
    category: "A",
    disposition: DISPOSITIONS.VISIBLE,
    audience: "Customer",
    channelClass: "transactional",
    trigger: "An admin re-sends an unsigned document.",
    source: "utils/esign/signingEmails.js",
    protectedNote: "Same single-use signing link as the original request.",
  },
  native_signature_completed: {
    label: "Signed document delivery",
    category: "C",
    disposition: DISPOSITIONS.GENERATED,
    audience: "Customer and internal",
    channelClass: "transactional",
    trigger: "All parties finish signing.",
    source: "utils/esign/signingEmails.js",
    protectedNote:
      "Delivers the executed document. The body reflects a completed legal signing ceremony, " +
      "including signer identities and timestamps, and must not be rewritable after the fact.",
  },

  /* -------------------- C: generated business documents ------------------ */
  premium_island_contract: {
    label: "Contract delivery",
    category: "C",
    disposition: DISPOSITIONS.GENERATED,
    audience: "Customer",
    channelClass: "transactional",
    trigger: "An admin issues a Premium Island Homes contract.",
    source: "routes/adminContracts.js",
    protectedNote: "Body is the generated contract with its terms. Editable copy would change a legal document.",
  },
  premium_island_change_order: {
    label: "Change order delivery",
    category: "C",
    disposition: DISPOSITIONS.GENERATED,
    audience: "Customer",
    channelClass: "transactional",
    trigger: "An admin issues a change order.",
    source: "routes/adminChangeOrders.js",
    protectedNote: "Body is the generated change order, including scope and price deltas.",
  },
  premium_island_invoice: {
    label: "Invoice delivery",
    category: "C",
    disposition: DISPOSITIONS.GENERATED,
    audience: "Customer",
    channelClass: "transactional",
    trigger: "An admin sends an unpaid invoice.",
    source: "routes/adminInvoices.js",
    protectedNote: "Body is the generated invoice with line items and amounts due.",
  },
  premium_island_paid_invoice: {
    label: "Paid invoice receipt",
    category: "C",
    disposition: DISPOSITIONS.GENERATED,
    audience: "Customer",
    channelClass: "transactional",
    trigger: "An invoice is marked Paid in Full.",
    source: "routes/adminInvoices.js",
    protectedNote: "Body is the generated receipt. It is a financial record.",
  },

  /* --------------------- B: internal and operational --------------------- */
  admin_lead_notification: {
    label: "Admin: new lead",
    category: "B",
    disposition: DISPOSITIONS.VISIBLE,
    audience: "Internal",
    channelClass: "internal",
    trigger: "A lead or estimate request arrives.",
    source: "utils/adminLeadNotification.js",
  },
  admin_free_visit_request: {
    label: "Admin: new free visit request",
    category: "B",
    disposition: DISPOSITIONS.VISIBLE,
    audience: "Internal",
    channelClass: "internal",
    trigger: "Somebody sends the homepage free-visit request (no account).",
    source: "routes/freeVisitRequests.js",
  },
  free_visit_request_received: {
    label: "Free visit request received",
    category: "B",
    disposition: DISPOSITIONS.VISIBLE,
    audience: "Customer",
    channelClass: "transactional",
    trigger: "Somebody sends the homepage free-visit request (no account).",
    source: "routes/freeVisitRequests.js",
  },
  membership_restored: {
    label: "Membership restored (apology)",
    category: "B",
    disposition: DISPOSITIONS.VISIBLE,
    audience: "Customer",
    channelClass: "transactional",
    trigger: "Sent once after an operator repairs a member's locked membership.",
    source: "utils/membershipRestoredNotice.js",
  },
  admin_account_created: {
    label: "Account created by Admin",
    category: "B",
    disposition: DISPOSITIONS.VISIBLE,
    audience: "Customer",
    channelClass: "transactional",
    trigger: "Admin creates the customer's account during a call, or resends the sign-in details.",
    source: "utils/admin/customerAccess.js",
  },
  payment_link: {
    label: "Payment link from Admin",
    category: "B",
    disposition: DISPOSITIONS.VISIBLE,
    audience: "Customer",
    channelClass: "transactional",
    trigger: "Admin sends a link to pay for a membership, One-Time Visit or Full Day.",
    source: "utils/admin/paymentLinks.js",
  },
  visit_converted: {
    label: "Free visit converted to a paid visit",
    category: "B",
    disposition: DISPOSITIONS.VISIBLE,
    audience: "Customer",
    channelClass: "transactional",
    trigger: "The customer paid an Admin conversion link and their free visit became a membership or One-Time visit (same day, time and address). Sent once.",
    source: "utils/freeVisit/conversion.js",
  },
  visit_conversion_attention: {
    label: "Payment received, visit not yet updated",
    category: "B",
    disposition: DISPOSITIONS.VISIBLE,
    audience: "Customer",
    channelClass: "transactional",
    trigger: "The customer paid a conversion link but their visit could not be converted safely (changed, cancelled, rule refused); says nothing changed yet and that we will call. Sent once.",
    source: "utils/freeVisit/conversion.js",
  },
  admin_visit_converted: {
    label: "Admin: free visit converted to paid",
    category: "B",
    disposition: DISPOSITIONS.VISIBLE,
    audience: "Internal",
    channelClass: "internal",
    trigger: "A free visit was converted in place after the customer paid a conversion link.",
    source: "utils/freeVisit/conversion.js",
  },
  admin_referral_reward: {
    label: "Admin: referral reward ready or needs a look",
    category: "B",
    disposition: DISPOSITIONS.VISIBLE,
    audience: "Internal",
    channelClass: "internal",
    trigger: "A referral reward became ready for approval, or a refund or chargeback changed one after it was pending, approved or mailed.",
    source: "utils/referrals/notify.js",
  },
  admin_visit_conversion_attention: {
    label: "Admin: paid conversion needs attention",
    category: "B",
    disposition: DISPOSITIONS.VISIBLE,
    audience: "Internal",
    channelClass: "internal",
    trigger: "A conversion link was paid but the visit could not be converted (or was paid twice); the owner should call the customer and retry or settle it.",
    source: "utils/freeVisit/conversion.js",
  },
  admin_event_notification: {
    label: "Admin: generic event",
    category: "B",
    disposition: DISPOSITIONS.VISIBLE,
    audience: "Internal",
    channelClass: "internal",
    trigger: "Fallback alert when a caller supplies no more specific key.",
    source: "utils/adminLeadNotification.js",
  },
  admin_booking_created: {
    label: "Admin: booking created",
    category: "B",
    disposition: DISPOSITIONS.VISIBLE,
    audience: "Internal",
    channelClass: "internal",
    trigger: "A customer books a visit.",
    source: "routes/bookings.js",
  },
  first_visit_pick_another_time: {
    label: "Membership active: pick your first visit time",
    category: "B",
    disposition: DISPOSITIONS.VISIBLE,
    audience: "Customer",
    channelClass: "transactional",
    trigger: "A paid membership's first visit could not be booked at the time chosen before paying (taken meanwhile, or the member lead time applies).",
    source: "utils/membershipFirstVisitFulfillment.js",
  },
  admin_first_visit_needs_admin: {
    label: "Admin: first visit not booked (action needed)",
    category: "B",
    disposition: DISPOSITIONS.VISIBLE,
    audience: "Internal",
    channelClass: "internal",
    trigger: "A paid membership's first visit could not be booked automatically; the owner should call the customer.",
    source: "utils/membershipFirstVisitFulfillment.js",
  },
  admin_membership_lead: {
    label: "Admin: membership lead",
    category: "B",
    disposition: DISPOSITIONS.VISIBLE,
    audience: "Internal",
    channelClass: "internal",
    trigger: "A membership callback request is submitted.",
    source: "utils/adminLeadNotification.js",
  },
  admin_callback_request: {
    label: "Admin: callback requested",
    category: "B",
    disposition: DISPOSITIONS.VISIBLE,
    audience: "Internal",
    channelClass: "internal",
    trigger: "Somebody presses Request a Callback in the Free Visit popup.",
    source: "routes/requests.js",
  },
  admin_one_time_visit_paid: {
    label: "Admin: One-Time Visit paid",
    category: "B",
    disposition: DISPOSITIONS.VISIBLE,
    audience: "Internal",
    channelClass: "internal",
    trigger: "A One-Time Visit payment succeeds.",
    source: "routes/webhook.js",
  },
  admin_paid_visit_without_booking: {
    label: "Admin: paid visit with no booking",
    category: "B",
    disposition: DISPOSITIONS.VISIBLE,
    audience: "Internal",
    channelClass: "internal",
    trigger: "Stripe reports a paid One-Time or Full Day page and no booking (or contact) matches it.",
    source: "routes/webhook.js",
  },
  admin_full_day_visit_paid: {
    label: "Admin: Full Day paid",
    category: "B",
    disposition: DISPOSITIONS.VISIBLE,
    audience: "Internal",
    channelClass: "internal",
    trigger: "A Full Day Service payment succeeds.",
    source: "routes/webhook.js",
  },
  admin_subscription_started: {
    label: "Admin: membership started",
    category: "B",
    disposition: DISPOSITIONS.VISIBLE,
    audience: "Internal",
    channelClass: "internal",
    trigger: "A membership becomes active.",
    source: "routes/webhook.js",
  },
  admin_subscription_canceled: {
    label: "Admin: membership cancelled",
    category: "B",
    disposition: DISPOSITIONS.VISIBLE,
    audience: "Internal",
    channelClass: "internal",
    trigger: "A membership is cancelled.",
    source: "routes/subscriptions.js",
  },
  admin_duplicate_membership_billing: {
    label: "Admin: two memberships billing one home",
    category: "B",
    disposition: DISPOSITIONS.VISIBLE,
    audience: "Internal",
    channelClass: "internal",
    trigger: "A membership checkout completes for a home Stripe is already billing.",
    source: "routes/webhook.js",
  },
  admin_tip_reconcile_alert: {
    label: "Admin: tip reconciliation",
    category: "B",
    disposition: DISPOSITIONS.VISIBLE,
    audience: "Internal",
    channelClass: "internal",
    trigger: "The hourly Stripe tip check finds a tip with no Profixter record, a difference or a dispute.",
    source: "jobs/tipReconcile.js",
  },
  admin_retention_offer_accepted: {
    label: "Admin: retention offer accepted",
    category: "B",
    disposition: DISPOSITIONS.VISIBLE,
    audience: "Internal",
    channelClass: "internal",
    trigger: "A member accepts a retention offer instead of cancelling.",
    source: "routes/subscriptions.js",
  },
  admin_invoice_paid_online: {
    label: "Admin: invoice paid online",
    category: "B",
    disposition: DISPOSITIONS.VISIBLE,
    audience: "Internal",
    channelClass: "internal",
    trigger: "A customer pays an invoice online.",
    source: "utils/invoicePaymentNotification.js",
  },
  general_fixter_booking_created: {
    label: "Partner: booking created",
    category: "B",
    disposition: DISPOSITIONS.VISIBLE,
    audience: "Partner / general Fixter",
    channelClass: "internal",
    trigger: "A booking is routed to a general Fixter partner.",
    source: "utils/generalFixterNotify.js",
  },
  general_fixter_booking_canceled: {
    label: "Partner: booking cancelled",
    category: "B",
    disposition: DISPOSITIONS.VISIBLE,
    audience: "Partner / general Fixter",
    channelClass: "internal",
    trigger: "A routed booking is cancelled.",
    source: "utils/generalFixterNotify.js",
  },

  /* ----------------------- Admin-authored marketing ---------------------- */
  campaign: {
    label: "Marketing campaign send",
    category: "A",
    disposition: DISPOSITIONS.VISIBLE,
    audience: "Customer",
    channelClass: "marketing",
    trigger: "An admin runs an email campaign.",
    source: "routes/adminCampaigns.js",
    protectedNote:
      "The body IS the campaign the admin already composed in the campaign editor. A second " +
      "template layer here would be two places to edit the same words.",
  },
  campaign_test: {
    label: "Marketing campaign test send",
    category: "B",
    disposition: DISPOSITIONS.VISIBLE,
    audience: "Internal",
    channelClass: "marketing",
    trigger: "An admin previews a campaign by sending it to the admin address.",
    source: "routes/adminCampaigns.js",
  },
  campaign_admin_copy: {
    label: "Marketing campaign admin copy",
    category: "B",
    disposition: DISPOSITIONS.VISIBLE,
    audience: "Internal",
    channelClass: "marketing",
    trigger: "A campaign run copies the admin address.",
    source: "routes/adminCampaigns.js",
  },
  promo: {
    label: "Promotional send (generic)",
    category: "A",
    disposition: DISPOSITIONS.VISIBLE,
    audience: "Customer",
    channelClass: "marketing",
    trigger: "Generic promotional transport used by campaign and nurture paths.",
    source: "utils/emailService.js sendPromo",
    protectedNote: "A transport, not a template: the caller supplies the subject and body.",
  },
  promo_markdown: {
    label: "Promotional send (markdown)",
    category: "A",
    disposition: DISPOSITIONS.VISIBLE,
    audience: "Customer",
    channelClass: "marketing",
    trigger: "Promotional transport that renders markdown supplied by the caller.",
    source: "utils/emailService.js sendPromoMarkdown",
    protectedNote: "A transport, not a template.",
  },
  "marketing:*": {
    label: "Marketing engine send",
    category: "A",
    disposition: DISPOSITIONS.VISIBLE,
    audience: "Customer",
    channelClass: "marketing",
    trigger: "The marketing engine sends one of its own configured templates.",
    source: "utils/marketing/marketingLibrary.js",
    dynamic: true,
    /*
     * This used to claim the marketing engine "already has an editor". It
     * does not, and saying so here was worse than saying nothing: an admin
     * reading the catalogue would have gone looking for a screen that has
     * never existed. routes/adminMarketing.js exposes status, the campaign
     * list, a preview, a dry run and history - all read-only.
     */
    protectedNote:
      "Key is marketing:<template id>. The copy lives in code, in " +
      "utils/marketing/marketingLibrary.js, and changing it is a deploy. Admin can " +
      "preview every campaign and see exactly who would receive what through " +
      "Marketing > Campaigns and the dry run, but cannot edit the wording.",
  },

  /* ------------------------- growth engine and agents ------------------------ */
  "growth:checkout_recovery_v1": {
    label: "Abandoned checkout reminder",
    category: "A",
    disposition: DISPOSITIONS.VISIBLE,
    audience: "Customer",
    channelClass: "marketing",
    trigger:
      "A membership checkout expired unpaid. Sent only through the growth engine (Admin > Growth), " +
      "under its trust policy: watch-only until automations are switched on, then each email needs the owner's approval unless the owner sets it to run on its own.",
    source: "utils/growth/actions/checkoutRecoveryEmail.js",
    protectedNote:
      "Marketing rules apply: marketable account, not unsubscribed, one-click unsubscribe, at most one " +
      "per person per 30 days. Copy lives in code next to those checks.",
  },
  "playbook:*": {
    label: "Approved follow-up emails (playbooks)",
    category: "A",
    disposition: DISPOSITIONS.VISIBLE,
    audience: "Customers in one predefined segment",
    channelClass: "marketing",
    trigger: "An agent drafts a playbook; the owner approves its wording in Admin > Growth; sends then follow the growth engine trust policy (watch-only first).",
    source: "utils/growth/actions/playbookEmail.js",
    protectedNote: "Key is playbook:<key>. Marketing rules, one-click unsubscribe, one per person per playbook, 4 quiet days after any other marketing email, no discounts or prices (copy rules).",
  },
  staff_setup_invite: {
    label: "Telemarketer account setup invitation",
    category: "B",
    disposition: DISPOSITIONS.VISIBLE,
    audience: "New Telemarketer (employee)",
    channelClass: "operational",
    trigger: "The owner presses Send or Resend invitation on Team for a Telemarketer who has not set a password yet.",
    source: "utils/auth/staffSetup.js",
    protectedNote:
      "Carries a single-use setup link that expires after 72 hours; each new invitation replaces the previous link. " +
      "The email log keeps a redacted copy, never the link. Copy lives in code next to the token handling.",
  },
  "agent:owner_report": {
    label: "Growth agent report / alert to the owner",
    category: "B",
    disposition: DISPOSITIONS.VISIBLE,
    audience: "Owner (MAIL_ADMIN)",
    channelClass: "operational",
    trigger: "The Growth Intelligence agent's weekly report (once per ISO week) or an urgent alert (max 2 a day).",
    source: "retired 2026-12-03 (utils/agents/tools.js, removed with the Kingdom agents)",
    protectedNote: "Written by the agent from aggregate business data; never sent to a customer. No longer sent: kept so past email-log rows stay labelled.",
  },
};

/** True when a logged key belongs to a dynamic family rather than a literal. */
function dynamicFamilyFor(key) {
  if (String(key || "").startsWith("marketing:")) return "marketing:*";
  if (String(key || "").startsWith("playbook:")) return "playbook:*";
  return null;
}

function nonRegistryEntry(key) {
  return NON_REGISTRY_EMAILS[key] || NON_REGISTRY_EMAILS[dynamicFamilyFor(key)] || null;
}

module.exports = { DISPOSITIONS, NON_REGISTRY_EMAILS, dynamicFamilyFor, nonRegistryEntry };
