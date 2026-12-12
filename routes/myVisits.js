/**
 * A customer's own visits: self-serve reschedule (mobile redesign, 2026-12).
 *
 * POLICY, unchanged from before: a member may cancel an included membership
 * visit themselves (POST /api/bookings/cancel/:id); anything paid (a One-Time
 * Visit, a paid Full Day) or a Free Visit request is changed by calling the
 * office, because moving or cancelling it touches money or the owner's review.
 * Reschedule follows the same line:
 *
 *   - only the signed-in customer's own booking;
 *   - only an included membership visit (accessType "membership", never a
 *     Full Day - a Full Day moves by whole day and spends a benefit);
 *   - only while it is Pending or Confirmed and still in the future;
 *   - only to a time the public member calendar offers right now (the same
 *     availability the customer sees, seven-day member lead time included);
 *   - the reservation moves exactly as an admin reschedule moves it
 *     (moveReservationForBooking), so seats, the technician and reminders
 *     stay consistent, and the customer gets the usual "rescheduled" email.
 *
 * Everything else answers CALL_TO_RESCHEDULE, which the page turns into a
 * call / text button.
 */
const express = require("express");
const mongoose = require("mongoose");
const moment = require("moment-timezone");
const auth = require("../middleware/auth");
const Booking = require("../models/Booking");
const User = require("../models/User");
const { snapshot: bookingSnapshot, logBookingChanges } = require("../utils/bookingHistory");
const {
  findEligibleTechnicians,
  moveReservationForBooking,
  reservationEngineEnabled,
  resetBookingReminderEmailStateForDateChange,
} = require("../utils/slotReservationService");
const { customerDayAvailability } = require("../utils/customerCalendarService");
const {
  TIMEZONE,
  earliestMemberVisitYMD,
  isBeforeEarliestMemberVisit,
  MEMBER_VISIT_LEAD_ERROR_CODE,
  memberVisitLeadMessage,
} = require("../utils/bookingLeadTime");
const { notifyRescheduled } = require("../utils/jobs/jobNotifications");

const router = express.Router();
const OFFICE_PHONE = "631-599-1363";

/** Can the customer move this visit themselves? (The page asks the same question with the same fields.) */
function selfServeReschedule(booking, now = new Date()) {
  const status = String(booking.status || "").toLowerCase();
  if (status !== "pending" && status !== "confirmed") return false;
  if (booking.bookingType === "full_day_visit") return false;
  if (String(booking.accessType || "") !== "membership") return false;
  if (booking.guestRequestId) return false;
  if (!booking.date || new Date(booking.date).getTime() <= now.getTime()) return false;
  return true;
}

function fail(res, status, code, message, extra = {}) {
  return res.status(status).json({ code, message, ...extra });
}

router.post("/:id/reschedule", auth, express.json(), async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) return fail(res, 400, "INVALID_BOOKING", "Invalid visit.");
    const booking = await Booking.findOne({ _id: id, user: req.user.id });
    if (!booking) return fail(res, 404, "NOT_FOUND", "Visit not found.");
    if (!selfServeReschedule(booking)) {
      return fail(res, 403, "CALL_TO_RESCHEDULE", `Please call or text ${OFFICE_PHONE} to change this visit.`, { phone: OFFICE_PHONE });
    }

    const date = String(req.body?.date || "");
    const time = String(req.body?.time || "");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}$/.test(time)) {
      return fail(res, 400, "TIME_REQUIRED", "Choose a day and a time.");
    }
    if (isBeforeEarliestMemberVisit(date)) {
      return fail(res, 400, MEMBER_VISIT_LEAD_ERROR_CODE, memberVisitLeadMessage(), { earliestBookableDate: earliestMemberVisitYMD() });
    }
    const newStart = moment.tz(`${date} ${time}`, "YYYY-MM-DD HH:mm", true, TIMEZONE);
    if (!newStart.isValid()) return fail(res, 400, "TIME_REQUIRED", "Choose a day and a time.");
    const previousDate = booking.date;
    if (new Date(previousDate).getTime() === newStart.valueOf()) {
      return fail(res, 400, "NO_CHANGE", "That is already your visit's time.");
    }

    const me = await User.findById(req.user.id).lean();
    const before = bookingSnapshot(booking);

    if (reservationEngineEnabled()) {
      // Only a time the member calendar is offering right now.
      const day = await customerDayAvailability({ date, memberVisit: true });
      if (!Array.isArray(day?.slots) || !day.slots.includes(time)) {
        return fail(res, 409, "SLOT_UNAVAILABLE", "That time was just taken. Please choose another.");
      }
      const options = await findEligibleTechnicians({
        slotStart: newStart.toDate(),
        excludeReservationId: booking.slotReservationId || null,
        excludeBookingId: booking._id,
      });
      const ids = new Set((options.available || []).map((t) => String(t.id)));
      const technicianId =
        booking.assignedFixterId && ids.has(String(booking.assignedFixterId))
          ? String(booking.assignedFixterId)
          : options.recommended?.id || null;
      if (!technicianId) return fail(res, 409, "SLOT_UNAVAILABLE", "That time was just taken. Please choose another.");
      await moveReservationForBooking({
        bookingId: booking._id,
        technicianId,
        slotStart: newStart.toDate(),
        actorUser: me,
        createdByType: "customer",
        assignmentSource: "system",
      });
    } else {
      resetBookingReminderEmailStateForDateChange(booking, newStart.toDate());
      booking.date = newStart.toDate();
      await booking.save();
    }

    const after = await Booking.findById(booking._id);
    await logBookingChanges({
      bookingId: after._id,
      before,
      after: bookingSnapshot(after),
      actor: {
        actorUserId: me?._id || null,
        actorName: me?.name || after.name || "Customer",
        actorEmail: me?.email || after.email || "",
        actorRole: "customer",
        actorPosition: "",
      },
    }).catch((e) => console.error("reschedule history log failed:", e.message));
    await notifyRescheduled(after, { previousDate, source: "customerReschedule" }).catch((e) =>
      console.error("customer reschedule notify failed:", e.message)
    );

    return res.json({
      ok: true,
      booking: { _id: String(after._id), date: after.date, status: after.status, bookingNumber: after.bookingNumber },
    });
  } catch (error) {
    const code = error?.code || "";
    if (code === "SLOT_UNAVAILABLE" || code === "TECHNICIAN_CONFLICT" || error?.statusCode === 409) {
      return fail(res, 409, "SLOT_UNAVAILABLE", "That time was just taken. Please choose another.");
    }
    console.error("POST /api/my-visits/:id/reschedule error:", error?.stack || error?.message || error);
    return fail(res, 500, "ERROR", `We couldn't move your visit. Please try again or call ${OFFICE_PHONE}.`);
  }
});

router.selfServeReschedule = selfServeReschedule;
module.exports = router;
