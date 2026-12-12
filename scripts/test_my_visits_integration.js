/*
 * Mobile redesign (2026-12): customer self-serve pieces, end to end.
 *
 * Real routes and middleware, in-memory MongoDB replica set, reservation
 * engine ON as in production. Email is recorded, not sent; Stripe is never
 * called.
 *
 * What it pins:
 *  - POST /api/my-visits/:id/reschedule moves a member's included visit to a
 *    time the member calendar offers: same booking, same reservation, old time
 *    given back, history written, one "rescheduled" email
 *  - it refuses (CALL_TO_RESCHEDULE) paid One-Time visits, Full Days, other
 *    people's visits and past visits; inside the 7-day member lead time and a
 *    time the calendar is not offering are refused and nothing moves
 *  - POST /api/subscriptions/loyalty/grants/:id/acknowledge stamps the
 *    member's own grant once (a repeat keeps the first stamp) and refuses
 *    anyone else's
 *  - admin Today/Tomorrow rows carry a short description and up to three photos
 *
 *   node scripts/test_my_visits_integration.js
 */
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "test-secret-my-visits";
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
const LoyaltyGrant = require("../models/LoyaltyGrant");
const BookingSlotReservation = require("../models/BookingSlotReservation");
const ReservationTimeBucket = require("../models/ReservationTimeBucket");
const ReservationCapacityBucket = require("../models/ReservationCapacityBucket");
const CompanyAvailabilityTemplate = require("../models/CompanyAvailabilityTemplate");
const { createBookingWithReservation, auditReservationConflicts } = require("../utils/slotReservationService");
const { customerDayAvailability } = require("../utils/customerCalendarService");
const { toJobRow } = require("../utils/jobs/jobQueries");

const stripeTrap = () => {
  throw new Error("Stripe must never be called here");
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

async function main() {
  const replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(replSet.getUri(), { dbName: "myvisits" });
  await Promise.all([User.init(), Booking.init(), LoyaltyGrant.init(), BookingSlotReservation.init(), ReservationTimeBucket.init(), ReservationCapacityBucket.init()]);

  const fixA = await User.create({
    name: "Andy Field",
    email: "andy@fixter.local",
    password: "hashed",
    phone: "+15550001001",
    userId: "20000001",
    role: "employee",
    employeePosition: "Fixter",
    isActive: true,
  });
  const mkCustomer = (n) =>
    User.create({
      userId: `3000000${n}`,
      name: `Casey ${n}`,
      email: `casey${n}@example.test`,
      phone: `+1516555014${n}`,
      password: "x",
      role: "customer",
      addresses: [{ line1: `${n} Elm St`, city: "Farmingdale", state: "NY", zip: "11735" }],
    });
  const casey = await mkCustomer(1);
  const other = await mkCustomer(2);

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
  app.use("/api/my-visits", require("../routes/myVisits"));
  app.use("/api/subscriptions", require("../routes/subscriptions"));
  await new Promise((resolve) => {
    server = app.listen(0, () => {
      baseUrl = `http://127.0.0.1:${server.address().port}`;
      resolve();
    });
  });

  let n = 0;
  async function visit(customer, day, time, extra = {}) {
    const { booking } = await createBookingWithReservation({
      bookingData: {
        bookingNumber: String(71000000 + ++n),
        date: new Date(),
        service: "Fix a door",
        note: "Back door sticks at the top",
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
        subscription: "Plus",
        accessType: "membership",
        status: "Confirmed",
        ...extra,
      },
      slotStart: at(day, time),
      technicianId: fixA._id,
      createdByType: "customer",
    });
    return Booking.findById(booking._id);
  }

  const day = openDay(10);
  const dayB = openDay(12);

  try {
    console.log("\nReschedule an included member visit");
    const member = await visit(casey, day, "08:00");
    await check("the member calendar offers the new time before the move", async () => {
      const avail = await customerDayAvailability({ date: dayB, memberVisit: true });
      assert.ok(Array.isArray(avail.slots) && avail.slots.includes("10:00"), `slots: ${JSON.stringify(avail.slots)}`);
    });
    const reservationBefore = await BookingSlotReservation.findOne({ bookingId: member._id, status: { $in: ["held", "reserved"] } }).lean();
    const moved = await call(casey, "POST", `/api/my-visits/${member._id}/reschedule`, { date: dayB, time: "10:00" });
    await check("moves to the chosen time (200)", async () => {
      assert.strictEqual(moved.status, 200, JSON.stringify(moved.body));
      const after = await Booking.findById(member._id).lean();
      assert.strictEqual(new Date(after.date).toISOString(), at(dayB, "10:00").toISOString());
      assert.strictEqual(after.status, "Confirmed");
    });
    await check("same reservation document, now at the new start", async () => {
      const r = await BookingSlotReservation.findOne({ bookingId: member._id, status: { $in: ["held", "reserved"] } }).lean();
      assert.ok(r, "reservation kept");
      assert.strictEqual(String(r._id), String(reservationBefore._id));
      assert.strictEqual(new Date(r.slotStart).toISOString(), at(dayB, "10:00").toISOString());
    });
    await check("history written by the customer, one rescheduled email", async () => {
      const h = await BookingHistory.find({ bookingId: member._id }).lean();
      assert.ok(h.some((e) => /customer/i.test(String(e.actorRole || e.actor?.actorRole || ""))), JSON.stringify(h).slice(0, 300));
      const mails = sentEmails.filter((m) => String(m.vars?.bookingNumber) === String(member.bookingNumber));
      assert.strictEqual(mails.length, 1, JSON.stringify(mails.map((m) => m.templateKey)));
    });
    await check("the reservation audit finds nothing wrong", async () => {
      const audit = await auditReservationConflicts();
      const problems = Array.isArray(audit) ? audit : audit?.conflicts || audit?.problems || [];
      assert.strictEqual(problems.length, 0, JSON.stringify(audit).slice(0, 300));
    });

    console.log("\nRefusals leave everything as it was");
    const paid = await visit(casey, day, "13:00", { accessType: "one_time", subscription: "One-Time" });
    const fullDay = await visit(casey, day, "10:00", { bookingType: "full_day_visit" });
    for (const [label, b] of [["a paid One-Time Visit", paid], ["a Full Day", fullDay]]) {
      await check(`${label} answers CALL_TO_RESCHEDULE`, async () => {
        const r = await call(casey, "POST", `/api/my-visits/${b._id}/reschedule`, { date: dayB, time: "13:00" });
        assert.strictEqual(r.status, 403);
        assert.strictEqual(r.body.code, "CALL_TO_RESCHEDULE");
        const after = await Booking.findById(b._id).lean();
        assert.strictEqual(new Date(after.date).toISOString(), new Date(b.date).toISOString());
      });
    }
    await check("someone else's visit is not found", async () => {
      const r = await call(other, "POST", `/api/my-visits/${member._id}/reschedule`, { date: day, time: "13:00" });
      assert.strictEqual(r.status, 404);
    });
    await check("signed out is refused", async () => {
      const r = await call(null, "POST", `/api/my-visits/${member._id}/reschedule`, { date: day, time: "13:00" });
      assert.strictEqual(r.status, 401);
    });
    await check("inside the 7-day member lead time is refused", async () => {
      const r = await call(casey, "POST", `/api/my-visits/${member._id}/reschedule`, { date: openDay(2), time: "10:00" });
      assert.strictEqual(r.status, 400, JSON.stringify(r.body));
      assert.ok(r.body.earliestBookableDate, "names the earliest date");
    });
    await check("a time the calendar does not offer is refused (409)", async () => {
      const r = await call(casey, "POST", `/api/my-visits/${member._id}/reschedule`, { date: dayB, time: "09:15" });
      assert.strictEqual(r.status, 409, JSON.stringify(r.body));
      const after = await Booking.findById(member._id).lean();
      assert.strictEqual(new Date(after.date).toISOString(), at(dayB, "10:00").toISOString());
    });
    await check("the same time again is NO_CHANGE", async () => {
      const r = await call(casey, "POST", `/api/my-visits/${member._id}/reschedule`, { date: dayB, time: "10:00" });
      assert.strictEqual(r.status, 400);
      assert.strictEqual(r.body.code, "NO_CHANGE");
    });
    await check("a past visit is CALL_TO_RESCHEDULE", async () => {
      const past = await Booking.create({
        bookingNumber: "71999999",
        date: new Date(Date.now() - 3 * 86400000),
        service: "x",
        note: "old job here",
        user: casey._id,
        userId: casey.userId,
        name: casey.name,
        phone: casey.phone,
        email: casey.email,
        address: "1 Elm St",
        city: "Farmingdale",
        state: "NY",
        zip: "11735",
        subscription: "Plus",
        accessType: "membership",
        status: "Confirmed",
      });
      const r = await call(casey, "POST", `/api/my-visits/${past._id}/reschedule`, { date: dayB, time: "13:00" });
      assert.strictEqual(r.body.code, "CALL_TO_RESCHEDULE");
    });

    console.log("\nLoyalty popup acknowledgement");
    const grant = await LoyaltyGrant.create({
      user: casey._id,
      userId: casey.userId,
      addressId: casey.addresses[0]._id,
      milestone: 3,
      rewardKind: "tier_upgrade",
      rewardPlan: "premium",
      cycles: 1,
      effectiveFrom: new Date(),
      effectiveUntil: new Date(Date.now() + 30 * 86400000),
    });
    let first;
    await check("the member acknowledges their own grant", async () => {
      const r = await call(casey, "POST", `/api/subscriptions/loyalty/grants/${grant._id}/acknowledge`);
      assert.strictEqual(r.status, 200, JSON.stringify(r.body));
      first = (await LoyaltyGrant.findById(grant._id).lean()).acknowledgedAt;
      assert.ok(first, "stamped");
    });
    await check("a second acknowledgement keeps the first stamp", async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      const r = await call(casey, "POST", `/api/subscriptions/loyalty/grants/${grant._id}/acknowledge`);
      assert.strictEqual(r.status, 200);
      const again = (await LoyaltyGrant.findById(grant._id).lean()).acknowledgedAt;
      assert.strictEqual(new Date(again).toISOString(), new Date(first).toISOString());
    });
    await check("another customer cannot acknowledge it", async () => {
      const r = await call(other, "POST", `/api/subscriptions/loyalty/grants/${grant._id}/acknowledge`);
      assert.strictEqual(r.status, 404);
    });

    console.log("\nAdmin job rows");
    await check("rows carry a short description and up to three photos", async () => {
      const long = "word ".repeat(80);
      const row = toJobRow({ _id: new mongoose.Types.ObjectId(), date: new Date(), status: "Confirmed", note: long, images: ["a", "b", "c", "d"] });
      assert.ok(row.description.length <= 180 && row.description.endsWith("…"), row.description);
      assert.deepStrictEqual(row.photos, ["a", "b", "c"]);
      assert.strictEqual(row.photoCount, 4);
      const empty = toJobRow({ _id: new mongoose.Types.ObjectId(), date: new Date(), status: "Pending" });
      assert.strictEqual(empty.description, "");
      assert.deepStrictEqual(empty.photos, []);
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
