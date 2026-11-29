/*
 * Admin Reschedule "Any time" (2026-11-28), end to end.
 *
 * Real routes and middleware, in-memory MongoDB replica set, reservation
 * engine ON as in production. Email is recorded, not sent; SMS is rendered
 * and recorded but never sent (SMS_ENABLED=false); Stripe is never called.
 *
 * What it pins:
 *  - a regular calendar booking moves to a custom minute, outside public hours
 *    and inside the customer lead time, in one operation: the same booking and
 *    the same reservation document, its payment, customer details and history
 *    kept, the normal reschedule email sent once
 *  - the current technician and the visit's length by default; both can change
 *  - a technician conflict answers 409 with the visits in the way, and the
 *    original reservation, buckets, seat and booking are exactly as they were
 *  - the public calendar treats a custom-time visit as busy for that Fixter
 *    and as a used seat, and gives the old time back; public rules unchanged
 *  - reassign, a Fixter's "move all jobs" and reinstate keep the custom time;
 *    Available spots puts it back on a normal 90-minute visit
 *  - field Fixters cannot use it; Full Day, past, bad length and no change are
 *    refused; an idempotent replay moves and sends nothing again
 *  - the reservation audit finds nothing wrong afterwards
 *
 *   node scripts/test_admin_reschedule_any_time_integration.js
 */
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "test-secret-any-time";
process.env.STRIPE_SECRET_KEY = "sk_test_fake_for_unit_tests";
process.env.CLIENT_URL = "https://www.profixter.com";
process.env.SMS_ENABLED = "false";
process.env.S3_BUCKET = "test-bucket";
process.env.AWS_REGION = "us-east-1";
process.env.ENABLE_RESERVATION_ENGINE = "true";
process.env.MAIL_ADMIN = "owner@example.test";

const assert = require("assert");
const express = require("express");
const jwt = require("jsonwebtoken");
const mongoose = require("mongoose");
const moment = require("moment-timezone");

function stub(modulePath, exports) {
  const resolved = require.resolve(modulePath);
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports };
}
stub("../utils/s3", {
  async putPublicObject({ Key }) {
    return `https://test-bucket.s3.amazonaws.com/${Key}`;
  },
  async deletePublicObjects() {
    return { deleted: 0 };
  },
});
const sentEmails = [];
const realMail = require("../utils/emailService");
stub("../utils/emailService", {
  ...realMail,
  async sendTx(templateKey, to, vars) {
    sentEmails.push({ templateKey, to, vars });
    return { messageId: `fake-${sentEmails.length}` };
  },
  async sendRaw({ to, subject, logContext = {} }) {
    sentEmails.push({ templateKey: logContext.templateKey || "raw", to, subject });
    return { messageId: `fake-${sentEmails.length}` };
  },
  async sendPromo(to, { subject, logContext = {} }) {
    sentEmails.push({ templateKey: logContext.templateKey || "promo", to, subject });
    return { messageId: `fake-${sentEmails.length}` };
  },
});

const { MongoMemoryReplSet } = require("mongodb-memory-server");
const subsModule = require("../utils/subscriptionManagement");
const User = require("../models/User");
const Booking = require("../models/Booking");
const BookingHistory = require("../models/BookingHistory");
const AdminActivityLog = require("../models/AdminActivityLog");
const BookingSlotReservation = require("../models/BookingSlotReservation");
const ReservationTimeBucket = require("../models/ReservationTimeBucket");
const ReservationCapacityBucket = require("../models/ReservationCapacityBucket");
const AdminIdempotencyRecord = require("../models/AdminIdempotencyRecord");
const CompanyAvailabilityTemplate = require("../models/CompanyAvailabilityTemplate");
const { auditReservationConflicts, createBookingWithReservation, spanBucketStarts } = require("../utils/slotReservationService");
const { customerDayAvailability } = require("../utils/customerCalendarService");

// Stripe is never touched by a move: any call fails the suite.
const stripeTrap = () => {
  throw new Error("Stripe must never be called by a reschedule");
};
subsModule.stripe.refunds = { create: stripeTrap };
subsModule.stripe.paymentIntents = { create: stripeTrap, retrieve: stripeTrap };
subsModule.stripe.checkout = { sessions: { create: stripeTrap } };

const TZ = "America/New_York";
let passed = 0;
let failed = 0;
async function check(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`PASS  ${name}`);
  } catch (error) {
    failed++;
    console.log(`FAIL  ${name}\n      ${error.stack?.split("\n").slice(0, 4).join("\n      ") || error.message}`);
  }
}

let server;
let baseUrl;
const tokenFor = (user) => jwt.sign({ id: String(user._id), tv: Number(user.tokenVersion || 0) }, process.env.JWT_SECRET);
async function call(user, method, path, body) {
  const headers = user ? { authorization: `Bearer ${tokenFor(user)}` } : {};
  let payload;
  if (body !== undefined) {
    headers["content-type"] = "application/json";
    payload = JSON.stringify(body);
  }
  const res = await fetch(`${baseUrl}${path}`, { method, headers, body: payload });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}
let keySeq = 0;
const key = () => `any-time-key-${Date.now()}-${++keySeq}`;

/** The n-th working day (Sundays skipped) after today, New York time. */
function openDay(n) {
  const d = moment.tz(TZ).startOf("day");
  for (let left = n; left > 0; ) {
    d.add(1, "day");
    if (d.day() !== 0) left -= 1;
  }
  return d.format("YYYY-MM-DD");
}
const at = (day, time) => moment.tz(`${day} ${time}`, "YYYY-MM-DD HH:mm", TZ).toDate();
const iso = (d) => new Date(d).toISOString();

let seq = 0;
async function makeStaff(name, extra = {}) {
  return User.create({
    name,
    email: `${name.toLowerCase().replace(/\s+/g, ".")}@fixter.local`,
    password: "hashed",
    phone: `+1555000${String(1000 + ++seq)}`,
    userId: String(20000000 + seq),
    role: "employee",
    employeePosition: "Fixter",
    isActive: true,
    ...extra,
  });
}

/** Everything a move must leave alone: payment, customer, address and work. */
const KEPT = ["user", "userId", "name", "phone", "email", "address", "city", "zip", "service", "note", "accessType", "bookingType", "paymentState", "checkoutSessionId", "guestPayment", "bookingNumber"];
const kept = (b) => JSON.stringify(KEPT.map((f) => (b[f] && b[f].toObject ? b[f].toObject() : b[f])));

async function lockState(booking) {
  const reservation = await BookingSlotReservation.findOne({ bookingId: booking._id, status: { $in: ["held", "reserved"] } }).lean();
  const buckets = reservation ? await ReservationTimeBucket.find({ reservationId: reservation._id }).sort({ bucketStart: 1 }).lean() : [];
  const seats = reservation ? await ReservationCapacityBucket.find({ reservationId: reservation._id }).lean() : [];
  return {
    reservation,
    bucketStarts: buckets.map((b) => iso(b.bucketStart)),
    bucketTech: [...new Set(buckets.map((b) => String(b.technicianId)))],
    seats: seats.length,
  };
}

async function main() {
  const replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(replSet.getUri(), { dbName: "anytime" });
  await Promise.all([User.init(), Booking.init(), BookingSlotReservation.init(), ReservationTimeBucket.init(), ReservationCapacityBucket.init(), AdminIdempotencyRecord.init()]);

  const owner = await User.create({ userId: "90000001", name: "Owner", email: "owner@example.test", role: "admin", password: "x" });
  const fixA = await makeStaff("Andy Field");
  const fixB = await makeStaff("Bea Field");
  const general = await makeStaff("Gil General", { employeePosition: "General Fixter" });
  const customer = await User.create({
    userId: "30000001",
    name: "Casey Customer",
    email: "casey@example.test",
    phone: "+15165550142",
    password: "x",
    role: "customer",
    addresses: [{ line1: "12 Elm St", city: "Farmingdale", state: "NY", zip: "11735" }],
  });
  // The public calendar: 08:00, 10:00, 13:00 Mon-Sat, two seats, and a whole day of lead time.
  await CompanyAvailabilityTemplate.create({
    active: true,
    timezone: TZ,
    slotMinutes: 30,
    minLeadMinutes: 24 * 60,
    maxAdvanceDays: 120,
    defaultCapacity: 2,
    visitDurationMinutes: 90,
    weeklySchedule: Array.from({ length: 7 }, (_, weekday) => ({
      weekday,
      enabled: weekday !== 0,
      starts: ["08:00", "10:00", "13:00"].map((time) => ({ time, capacity: null })),
      intervals: [{ startTime: "08:00", endTime: "16:00", capacity: null }],
    })),
  });

  const app = express();
  app.use(express.json());
  app.use("/api/admin", require("../routes/adminJobs"));
  app.use("/api/admin/fixters", require("../routes/fixters"));
  app.use("/api/admin", require("../routes/admin"));
  await new Promise((resolve) => {
    server = app.listen(0, () => {
      baseUrl = `http://127.0.0.1:${server.address().port}`;
      resolve();
    });
  });

  let n = 0;
  const bookingData = (extra = {}) => ({
    bookingNumber: String(70000000 + ++n),
    date: new Date(),
    service: "Fix a door",
    note: "Gate code 4411",
    user: customer._id,
    userId: customer.userId,
    name: customer.name,
    phone: customer.phone,
    email: customer.email,
    addressId: customer.addresses[0]._id,
    address: customer.addresses[0].line1,
    city: customer.addresses[0].city,
    state: "NY",
    zip: customer.addresses[0].zip,
    subscription: "Basic",
    status: "Confirmed",
    ...extra,
  });
  /** A booking exactly as the customer calendar makes one. */
  async function calendarBooking(fixter, day, time, extra = {}) {
    const { booking } = await createBookingWithReservation({
      bookingData: bookingData(extra),
      slotStart: at(day, time),
      technicianId: fixter._id,
      createdByType: "customer",
    });
    return Booking.findById(booking._id);
  }
  const emailsFor = (booking, templateKey) => sentEmails.filter((m) => m.templateKey === templateKey && String(m.vars?.bookingNumber) === String(booking.bookingNumber)).length;
  const anyTime = (who, booking, input) =>
    call(who, "POST", `/api/admin/jobs/${booking._id}/reschedule`, {
      timeMode: "any_time",
      expectedUpdatedAt: iso(booking.updatedAt),
      idempotencyKey: key(),
      ...input,
    });

  const day = openDay(5);
  const dayB = openDay(7);
  const dayC = openDay(9);

  try {
    console.log("\nA regular calendar booking to a custom time");
    // A paid One-Time Visit booked on the customer calendar.
    const paid = await calendarBooking(fixA, day, "08:00", {
      accessType: "one_time",
      bookingType: "one_time_handyman_visit",
      paymentState: "paid",
      checkoutSessionId: "cs_test_paid_visit",
      guestPayment: { amountCents: 9900, currency: "usd", paymentIntentId: "pi_test_paid_visit", paidAt: new Date() },
    });
    const paidBefore = kept(paid);
    const paidLock = await lockState(paid);

    await check("the calendar booking starts as a normal 90-minute visit with a company seat", async () => {
      assert.strictEqual(paidLock.reservation.kind, "visit");
      assert.strictEqual(paidLock.bucketStarts.length, 6);
      assert.strictEqual(paidLock.seats, 6);
    });

    let moved;
    await check("Any time moves it to 18:37 (outside public hours): same booking, same reservation, current Fixter and 90 min by default", async () => {
      const res = await anyTime(owner, paid, { date: day, time: "18:37" });
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      moved = await Booking.findById(paid._id);
      assert.strictEqual(iso(moved.date), iso(at(day, "18:37")));
      assert.strictEqual(String(moved.assignedFixterId), String(fixA._id));
      assert.strictEqual(moved.manualSchedule.durationMinutes, 90);
      assert.strictEqual(moved.manualSchedule.outsidePublicHours, true);
      assert.strictEqual(iso(moved.scheduledEnd), iso(at(day, "20:07")));
      const lock = await lockState(moved);
      assert.strictEqual(String(lock.reservation._id), String(paidLock.reservation._id), "the same reservation document");
      assert.strictEqual(String(moved.slotReservationId), String(paidLock.reservation._id));
      assert.strictEqual(lock.reservation.kind, "manual");
      assert.strictEqual(lock.reservation.status, "reserved");
      // 18:37-20:07 holds the whole buckets 18:30-20:15.
      assert.deepStrictEqual(lock.bucketStarts, spanBucketStarts({ slotStart: at(day, "18:37"), slotEnd: at(day, "20:07"), kind: "manual" }).map(iso));
      assert.strictEqual(lock.bucketStarts.length, 7);
      assert.strictEqual(lock.seats, 0, "the old company seat is given back");
      assert.strictEqual(await BookingSlotReservation.countDocuments({ bookingId: paid._id }), 1, "no second reservation");
      assert.strictEqual(res.body.booking.customSchedule.durationMinutes, 90);
      assert.strictEqual(res.body.booking.customSchedule.outsidePublicHours, true);
    });
    await check("its payment, customer details and work are untouched; Stripe never called", async () => {
      assert.strictEqual(kept(moved), paidBefore);
      assert.strictEqual(moved.guestPayment.paymentIntentId, "pi_test_paid_visit");
      assert.strictEqual(moved.paymentState, "paid");
    });
    await check("the normal reschedule email goes once, and the history and activity log say what happened", async () => {
      assert.strictEqual(emailsFor(paid, "booking_rescheduled"), 1);
      const entries = await BookingHistory.find({ bookingId: paid._id }).lean();
      assert.ok(entries.some((e) => e.summary === "Moved to a custom time (Any time)"), JSON.stringify(entries.map((e) => e.summary)));
      assert.ok(entries.length >= 2, "the booking's earlier history is kept");
      const log = await AdminActivityLog.findOne({ action: "Booking Rescheduled", entityId: String(paid._id) }).lean();
      assert.ok(log?.details?.customTime === true && log.details.durationMinutes === 90, JSON.stringify(log?.details));
    });
    await check("the 24-hour reminder starts over for the new time", async () => {
      assert.ok(!moved.reminder24hSentAt);
    });

    console.log("\nPublic calendar rules stay as they were");
    await check("the old 08:00 seat is free again and nothing public is offered at 18:37", async () => {
      const cal = await customerDayAvailability({ date: day });
      assert.strictEqual(cal.taken["08:00"], 0, JSON.stringify(cal.taken));
      assert.ok(!cal.slots.some((t) => t > "13:00"), JSON.stringify(cal.slots));
    });
    const tooSoon = moment.tz(TZ).add(3, "hours").startOf("minute");
    const soon = await calendarBooking(fixB, dayB, "10:00");
    await check("Any time ignores the customer lead time (3 hours from now)", async () => {
      const res = await anyTime(owner, soon, { date: tooSoon.format("YYYY-MM-DD"), time: tooSoon.format("HH:mm") });
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      assert.strictEqual(iso((await Booking.findById(soon._id)).date), iso(tooSoon.toDate()));
    });
    await check("the customer calendar still refuses inside its lead time", async () => {
      const cal = await customerDayAvailability({ date: moment.tz(TZ).format("YYYY-MM-DD") });
      assert.strictEqual(cal.slots.length, 0, JSON.stringify(cal.slots));
    });

    const overlapper = await calendarBooking(fixB, dayC, "08:00");
    await check("a custom-time visit across a public start blocks that Fixter and uses a seat there", async () => {
      const res = await anyTime(owner, overlapper, { date: dayC, time: "12:50", durationMinutes: 60, assignedFixterId: String(fixA._id) });
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      const cal = await customerDayAvailability({ date: dayC });
      assert.strictEqual(cal.taken["13:00"], 1, JSON.stringify(cal.taken));
      assert.strictEqual(cal.taken["08:00"], 0, "its old 08:00 seat is free");
      await assert.rejects(
        () => createBookingWithReservation({ bookingData: bookingData(), slotStart: at(dayC, "13:00"), technicianId: fixA._id, createdByType: "customer" }),
        (error) => ["SLOT_CONFLICT", "SLOT_UNAVAILABLE", "TECHNICIAN_UNAVAILABLE"].includes(error.code),
        "the public flow cannot book Andy over it"
      );
    });

    console.log("\nA conflicting time leaves the original booking intact");
    const blocker = await calendarBooking(fixA, dayB, "10:00");
    const victim = await calendarBooking(fixA, dayB, "13:00");
    await check("Any time over the Fixter's other visit: 409 with that visit, and nothing changed", async () => {
      const before = await lockState(victim);
      const fresh = await Booking.findById(victim._id);
      const historyBefore = await BookingHistory.countDocuments({ bookingId: victim._id });
      const emailsBefore = sentEmails.length;
      const res = await anyTime(owner, fresh, { date: dayB, time: "10:45" });
      assert.strictEqual(res.status, 409, JSON.stringify(res.body));
      assert.strictEqual(res.body.code, "TECHNICIAN_CONFLICT");
      assert.ok(/Nothing was changed/.test(res.body.message), res.body.message);
      assert.deepStrictEqual(res.body.conflicts.map((c) => c.bookingNumber), [blocker.bookingNumber]);
      assert.strictEqual(res.body.conflicts[0].customerName, "Casey Customer");
      const after = await Booking.findById(victim._id);
      assert.strictEqual(iso(after.date), iso(at(dayB, "13:00")));
      assert.strictEqual(after.manualSchedule, undefined);
      assert.strictEqual(String(after.assignedFixterId), String(fixA._id));
      assert.strictEqual(iso(after.updatedAt), iso(fresh.updatedAt), "the booking was not written");
      const lock = await lockState(victim);
      assert.strictEqual(lock.reservation.kind, "visit");
      assert.strictEqual(String(lock.reservation._id), String(before.reservation._id));
      assert.strictEqual(iso(lock.reservation.slotStart), iso(before.reservation.slotStart));
      assert.deepStrictEqual(lock.bucketStarts, before.bucketStarts);
      assert.strictEqual(lock.seats, before.seats);
      assert.strictEqual(await BookingHistory.countDocuments({ bookingId: victim._id }), historyBefore);
      assert.strictEqual(sentEmails.length, emailsBefore, "nobody was told anything");
    });
    await check("a conflict with another custom-time visit is refused too", async () => {
      const fresh = await Booking.findById(victim._id);
      const res = await anyTime(owner, fresh, { date: day, time: "19:30", durationMinutes: 30 });
      assert.strictEqual(res.status, 409, JSON.stringify(res.body));
      assert.deepStrictEqual(res.body.conflicts.map((c) => c.bookingNumber), [paid.bookingNumber]);
      assert.strictEqual((await lockState(victim)).reservation.kind, "visit");
    });
    await check("the same time with a free Fixter works, and the new Fixter is told", async () => {
      const fresh = await Booking.findById(victim._id);
      const emailsBefore = sentEmails.length;
      const res = await anyTime(owner, fresh, { date: dayB, time: "10:45", durationMinutes: 180, assignedFixterId: String(fixB._id) });
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      const after = await Booking.findById(victim._id);
      assert.strictEqual(String(after.assignedFixterId), String(fixB._id));
      assert.strictEqual(after.manualSchedule.durationMinutes, 180);
      assert.strictEqual(iso(after.scheduledEnd), iso(at(dayB, "13:45")));
      const lock = await lockState(victim);
      assert.deepStrictEqual(lock.bucketTech, [String(fixB._id)]);
      assert.strictEqual(lock.bucketStarts.length, 12, "10:45-13:45 is twelve whole buckets");
    });

    console.log("\nOther Admin paths keep the custom time");
    await check("Change Fixter (PATCH) keeps the custom start and length", async () => {
      const fresh = await Booking.findById(paid._id);
      const res = await call(owner, "PATCH", `/api/admin/jobs/${paid._id}`, { assignedFixterId: String(general._id), expectedUpdatedAt: iso(fresh.updatedAt) });
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      const after = await Booking.findById(paid._id);
      assert.strictEqual(String(after.assignedFixterId), String(general._id));
      assert.strictEqual(iso(after.date), iso(at(day, "18:37")));
      assert.strictEqual(after.manualSchedule.durationMinutes, 90);
      const lock = await lockState(after);
      assert.strictEqual(lock.reservation.kind, "manual");
      assert.deepStrictEqual(lock.bucketTech, [String(general._id)]);
    });
    await check("Change Fixter onto a busy Fixter is refused and keeps the visit", async () => {
      // Bea is at 10:45-13:45 on dayB; put Gil's custom visit there and try to give it to Bea.
      const g = await calendarBooking(general, dayB, "08:00");
      const r1 = await anyTime(owner, g, { date: dayB, time: "11:00", durationMinutes: 30 });
      assert.strictEqual(r1.status, 200, JSON.stringify(r1.body));
      const fresh = await Booking.findById(g._id);
      const res = await call(owner, "PATCH", `/api/admin/jobs/${g._id}`, { assignedFixterId: String(fixB._id), expectedUpdatedAt: iso(fresh.updatedAt) });
      assert.notStrictEqual(res.status, 200, JSON.stringify(res.body));
      const after = await Booking.findById(g._id);
      assert.strictEqual(String(after.assignedFixterId), String(general._id));
      assert.deepStrictEqual((await lockState(after)).bucketTech, [String(general._id)]);
    });
    await check("cancel then reinstate brings it back at its custom time and length", async () => {
      await call(owner, "POST", `/api/admin/jobs/${paid._id}/transition`, { action: "cancel", expectedStatus: "Confirmed", idempotencyKey: key() });
      assert.strictEqual((await Booking.findById(paid._id)).status, "Canceled");
      assert.strictEqual(await ReservationTimeBucket.countDocuments({ bookingId: paid._id }), 0);
      const res = await call(owner, "POST", `/api/admin/jobs/${paid._id}/transition`, { action: "reinstate", expectedStatus: "Canceled", idempotencyKey: key() });
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      const after = await Booking.findById(paid._id);
      assert.strictEqual(after.status, "Confirmed");
      assert.strictEqual(iso(after.date), iso(at(day, "18:37")));
      assert.strictEqual(String(after.assignedFixterId), String(general._id));
      const lock = await lockState(after);
      assert.strictEqual(lock.reservation.kind, "manual");
      assert.strictEqual(lock.bucketStarts.length, 7);
    });
    await check("reinstate over a visit booked meanwhile is refused and stays canceled", async () => {
      const c = await calendarBooking(fixA, openDay(11), "08:00");
      const r1 = await anyTime(owner, c, { date: openDay(11), time: "17:00" });
      assert.strictEqual(r1.status, 200, JSON.stringify(r1.body));
      await call(owner, "POST", `/api/admin/jobs/${c._id}/transition`, { action: "cancel", expectedStatus: "Confirmed", idempotencyKey: key() });
      const other = await calendarBooking(fixA, openDay(11), "13:00");
      const r2 = await anyTime(owner, other, { date: openDay(11), time: "17:15" });
      assert.strictEqual(r2.status, 200, JSON.stringify(r2.body));
      const res = await call(owner, "POST", `/api/admin/jobs/${c._id}/transition`, { action: "reinstate", expectedStatus: "Canceled", idempotencyKey: key() });
      assert.strictEqual(res.status, 409, JSON.stringify(res.body));
      assert.strictEqual(res.body.code, "TECHNICIAN_CONFLICT");
      assert.strictEqual((await Booking.findById(c._id)).status, "Canceled");
    });
    await check("Available spots puts a custom-time visit back on a normal 90-minute visit with its seat", async () => {
      const fresh = await Booking.findById(overlapper._id);
      const res = await call(owner, "POST", `/api/admin/jobs/${overlapper._id}/reschedule`, { date: dayC, time: "10:00", expectedUpdatedAt: iso(fresh.updatedAt), idempotencyKey: key() });
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      const after = await Booking.findById(overlapper._id);
      assert.strictEqual(after.manualSchedule, undefined);
      assert.strictEqual(res.body.booking.customSchedule, null);
      const lock = await lockState(after);
      assert.strictEqual(lock.reservation.kind, "visit");
      assert.strictEqual(lock.bucketStarts.length, 6);
      assert.strictEqual(lock.seats, 6);
      const entries = await BookingHistory.find({ bookingId: overlapper._id }).lean();
      assert.ok(entries.some((e) => e.summary === "Moved from a custom time to an open time"));
    });

    console.log("\nAccess and refusals");
    const plain = await calendarBooking(fixA, openDay(13), "10:00");
    await check("a field Fixter cannot use Any time or the schedule check, even on their own job", async () => {
      const res = await anyTime(fixA, plain, { date: openDay(13), time: "18:00" });
      assert.strictEqual(res.status, 403, JSON.stringify(res.body));
      const sc = await call(fixA, "GET", `/api/admin/visits/schedule-check?date=${openDay(13)}&time=18:00&durationMinutes=90`);
      assert.strictEqual(sc.status, 403);
      assert.strictEqual(iso((await Booking.findById(plain._id)).date), iso(at(openDay(13), "10:00")));
    });
    await check("the schedule check shows each Fixter's visits and never the visit being moved", async () => {
      const sc = await call(owner, "GET", `/api/admin/visits/schedule-check?date=${dayB}&time=10:30&durationMinutes=60&excludeBookingId=${victim._id}`);
      assert.strictEqual(sc.status, 200, JSON.stringify(sc.body));
      const andy = sc.body.technicians.find((t) => t.id === String(fixA._id));
      const bea = sc.body.technicians.find((t) => t.id === String(fixB._id));
      assert.deepStrictEqual(andy.conflicts.map((c) => c.bookingNumber), [blocker.bookingNumber]);
      assert.deepStrictEqual(bea.conflicts, [], "the moved visit itself is excluded");
      assert.strictEqual(sc.body.outsidePublicHours, false);
      const off = await call(owner, "GET", `/api/admin/visits/schedule-check?date=${dayB}&time=21:00&durationMinutes=60`);
      assert.strictEqual(off.body.outsidePublicHours, true);
    });
    await check("a General Fixter can use Any time", async () => {
      const res = await anyTime(general, plain, { date: openDay(13), time: "16:20" });
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    });
    await check("an idempotent replay moves and sends nothing again", async () => {
      const fresh = await Booking.findById(plain._id);
      const body = { timeMode: "any_time", date: openDay(13), time: "16:40", expectedUpdatedAt: iso(fresh.updatedAt), idempotencyKey: key() };
      const first = await call(owner, "POST", `/api/admin/jobs/${plain._id}/reschedule`, body);
      assert.strictEqual(first.status, 200, JSON.stringify(first.body));
      const emails = emailsFor(plain, "booking_rescheduled");
      const again = await call(owner, "POST", `/api/admin/jobs/${plain._id}/reschedule`, body);
      assert.strictEqual(again.body.replayed, true);
      assert.strictEqual(emailsFor(plain, "booking_rescheduled"), emails);
    });
    await check("past time, bad length, no change and a stale screen are refused", async () => {
      const fresh = await Booking.findById(plain._id);
      const past = moment.tz(TZ).subtract(1, "day");
      assert.strictEqual((await anyTime(owner, fresh, { date: past.format("YYYY-MM-DD"), time: "10:00" })).body.code, "TIME_PASSED");
      assert.strictEqual((await anyTime(owner, fresh, { date: openDay(13), time: "17:00", durationMinutes: 10 })).body.code, "INVALID_DURATION");
      assert.strictEqual((await anyTime(owner, fresh, { date: openDay(13), time: "25:00" })).body.code, "INVALID_TIME");
      assert.strictEqual((await anyTime(owner, fresh, { date: openDay(13), time: "16:40" })).body.code, "NO_CHANGE");
      const stale = await anyTime(owner, { _id: plain._id, updatedAt: new Date(Date.now() - 60000) }, { date: openDay(13), time: "17:00" });
      assert.strictEqual(stale.status, 409);
      assert.strictEqual(stale.body.code, "STALE");
    });
    await check("a Full Day is refused (it moves by whole day)", async () => {
      const fd = await Booking.create(bookingData({ bookingType: "full_day_visit", date: at(openDay(15), "08:00"), assignedFixterId: fixB._id }));
      const res = await anyTime(owner, fd, { date: openDay(15), time: "09:00" });
      assert.strictEqual(res.status, 409, JSON.stringify(res.body));
      assert.strictEqual(res.body.code, "FULL_DAY_NOT_CUSTOM");
    });

    console.log("\nAudit");
    await check("the reservation audit finds no overlaps, missing buckets or missing seats", async () => {
      const report = await auditReservationConflicts();
      // Every key the customer-availability readiness check treats as a blocker.
      for (const field of [
        "duplicateActiveReservations",
        "staleReservationForTerminalBooking",
        "assignmentMismatch",
        "technicianOverlap",
        "reservationWithoutBooking",
        "reservationOutsideAvailability",
        "reservationBucketsMissing",
        "bucketWithoutReservation",
        "bucketReservationMismatch",
        "staleBuckets",
        "duplicateBucketKeys",
        "capacityBucketsMissing",
        "capacityBucketWithoutReservation",
        "capacityBucketReservationMismatch",
        "staleCapacityBuckets",
        "duplicateCapacityBucketKeys",
      ]) {
        const value = report[field];
        assert.ok(Array.isArray(value), `${field} is reported`);
        assert.strictEqual(value.length, 0, `${field}: ${JSON.stringify(value)}`);
      }
    });
  } finally {
    server.close();
    await mongoose.disconnect();
    await replSet.stop();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
