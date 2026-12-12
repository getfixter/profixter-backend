/**
 * The Free Visit program ended (owner, 2026-12-12).
 *
 * New free visits are refused: the guest request (POST /api/free-visit-requests)
 * and a non-member's free first visit through POST /api/bookings. Everything
 * already on record is untouched - existing free visits can still be confirmed,
 * rescheduled, completed, converted to a paid visit and seen in Admin, and the
 * owner's "Free Visit - Admin" gift is a separate admin path.
 *
 * A code default, not an env var: the EB environment is at its size limit.
 * FREE_VISIT_PROGRAM_OPEN=true reopens it (tests that cover the old flow).
 */
const FREE_VISIT_ENDED = {
  code: "FREE_VISIT_ENDED",
  message:
    "Profixter no longer offers a free visit. Book a One-Time Visit at profixter.com/book/handyman, or see the membership plans at profixter.com/membership/plans.",
};

function freeVisitProgramOpen() {
  return String(process.env.FREE_VISIT_PROGRAM_OPEN || "").toLowerCase() === "true";
}

module.exports = { FREE_VISIT_ENDED, freeVisitProgramOpen };
