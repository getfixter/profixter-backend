const mongoose = require("mongoose");
const moment = require("moment-timezone");
const Booking = require("../models/Booking");
const BookingSlotReservation = require("../models/BookingSlotReservation");
const ReservationTimeBucket = require("../models/ReservationTimeBucket");
const ReservationCapacityBucket = require("../models/ReservationCapacityBucket");
const User = require("../models/User");
const TechnicianAvailabilityTemplate = require("../models/TechnicianAvailabilityTemplate");
const {
  calculateDayAvailability,
  isFullDayBooking,
} = require("./availabilityService");
const {
  snapshot: bookingSnapshot,
  logBookingChanges,
  logBookingCreated,
  logReservationAction,
} = require("./bookingHistory");
const { runReservationTransaction } = require("./reservationTransaction");
const {
  clearedReminderState,
  isMaterialDateChange,
} = require("./bookingReminderPolicy");

const TIMEZONE = "America/New_York";
const VISIT_DURATION_MINUTES = 90;
const BUCKET_MINUTES = 15;
const ACTIVE_RESERVATION_STATUSES = ["held", "reserved"];

// Required on use: fullDayVisitService builds on this module, so a top-level
// require in the other direction would hand it a half-loaded export object.
function fullDayService() {
  return require("./fullDayVisitService");
}
const TERMINAL_BOOKING_STATUSES = new Set([
  "canceled",
  "cancelled",
  "completed",
  "complete",
  "done",
  "failed",
  "no-show",
  "noshow",
]);

function normalizeBookingStatus(status) {
  return String(status || "")
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, "-");
}

function isTerminalBookingStatus(status) {
  return TERMINAL_BOOKING_STATUSES.has(normalizeBookingStatus(status));
}

function reservationBlocksAvailability(reservation, now = new Date()) {
  if (reservation?.status === "reserved") return true;
  if (reservation?.status !== "held") return false;
  if (!reservation.holdExpiresAt) return true;
  const expiresAt = new Date(reservation.holdExpiresAt);
  if (Number.isNaN(expiresAt.getTime())) return true;
  return expiresAt > now;
}

function blockingReservationFilter(now = new Date()) {
  return {
    $or: [
      { status: "reserved" },
      {
        status: "held",
        $or: [
          { holdExpiresAt: null },
          { holdExpiresAt: { $gt: now } },
        ],
      },
    ],
  };
}

function appointmentTimeChanged(previousDate, nextDate) {
  const previousMs = new Date(previousDate).getTime();
  const nextMs = new Date(nextDate).getTime();
  if (!Number.isFinite(previousMs) || !Number.isFinite(nextMs)) return false;
  return previousMs !== nextMs;
}

/**
 * A moved appointment has had no reminders, so it starts with none recorded.
 *
 * The single source of the field list is the reminder policy, because a field
 * added there and forgotten here is a reminder that silently never resends
 * after a reschedule.
 */
function clearBookingReminderEmailState(booking) {
  for (const [field, value] of Object.entries(clearedReminderState())) {
    booking[field] = value === null ? undefined : value;
  }
}

function resetBookingReminderEmailStateForDateChange(booking, nextDate) {
  if (!isMaterialDateChange(booking?.date, nextDate)) return false;
  clearBookingReminderEmailState(booking);
  return true;
}

function reservationEngineEnabled() {
  return String(process.env.ENABLE_RESERVATION_ENGINE || "false").toLowerCase() === "true";
}

function serviceError(code, message, statusCode = 409) {
  const error = new Error(message);
  error.code = code;
  error.statusCode = statusCode;
  return error;
}

async function runReservationTransactionWithRetry(
  operation,
  attempts = 2,
  transactionRunner = runReservationTransaction
) {
  let lastError;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      return await transactionRunner(operation);
    } catch (error) {
      lastError = error;
      if (
        !["SLOT_CONFLICT", "SLOT_UNAVAILABLE"].includes(error?.code) ||
        attempt === attempts - 1
      ) {
        throw error;
      }
    }
  }
  throw lastError;
}

function reservationWindow(slotStart) {
  const start = moment(slotStart);
  if (!start.isValid()) {
    throw serviceError("INVALID_SLOT", "slotStart is invalid", 400);
  }
  return {
    slotStart: start.toDate(),
    slotEnd: start.clone().add(VISIT_DURATION_MINUTES, "minutes").toDate(),
    date: start.tz(TIMEZONE).format("YYYY-MM-DD"),
    time: start.tz(TIMEZONE).format("HH:mm"),
  };
}

function overlaps(leftStart, leftEnd, rightStart, rightEnd) {
  return new Date(leftStart) < new Date(rightEnd) &&
    new Date(leftEnd) > new Date(rightStart);
}

function reservationBucketStarts(slotStart, slotEnd) {
  const start = new Date(slotStart);
  const end = new Date(slotEnd);
  if (
    Number.isNaN(start.getTime()) ||
    Number.isNaN(end.getTime()) ||
    start.getTime() % (BUCKET_MINUTES * 60 * 1000) !== 0
  ) {
    throw serviceError(
      "INVALID_SLOT",
      "Reservation starts must align to a 15-minute boundary",
      400
    );
  }
  const starts = [];
  for (
    let cursor = start.getTime();
    cursor < end.getTime();
    cursor += BUCKET_MINUTES * 60 * 1000
  ) {
    starts.push(new Date(cursor));
  }
  return starts;
}

/*
 * The 15-minute buckets a reservation's span covers. A manual reservation
 * (any minute, any length) is widened outward to whole buckets: 23:37-01:07
 * holds 23:30-01:15, so a public 90-minute visit can never start inside it.
 */
function spanBucketStarts({ slotStart, slotEnd, kind = "visit" }) {
  if (kind !== "manual") return reservationBucketStarts(slotStart, slotEnd);
  const size = BUCKET_MINUTES * 60 * 1000;
  const start = Math.floor(new Date(slotStart).getTime() / size) * size;
  const end = Math.ceil(new Date(slotEnd).getTime() / size) * size;
  return reservationBucketStarts(new Date(start), new Date(end));
}

function bucketDocuments({
  technicianId,
  reservationId,
  bookingId,
  slotStart,
  slotEnd,
  status,
  expiresAt,
  kind = "visit",
}) {
  return spanBucketStarts({ slotStart, slotEnd, kind }).map((bucketStart) => ({
    technicianId,
    bucketStart,
    bucketEnd: new Date(
      bucketStart.getTime() + BUCKET_MINUTES * 60 * 1000
    ),
    reservationId,
    bookingId,
    status,
    expiresAt: status === "held" ? expiresAt : null,
  }));
}

function capacityBucketDocuments({
  reservationId,
  bookingId,
  slotStart,
  slotEnd,
  capacityUnit,
  status,
  expiresAt,
}) {
  return reservationBucketStarts(slotStart, slotEnd).map((bucketStart) => ({
    bucketStart,
    bucketEnd: new Date(
      bucketStart.getTime() + BUCKET_MINUTES * 60 * 1000
    ),
    capacityUnit,
    reservationId,
    bookingId,
    status,
    expiresAt: status === "held" ? expiresAt : null,
  }));
}

/*
 * COMPANY SEATS (2026-10-30)
 *
 * A slot has `capacity` company seats: the company's configured capacity for
 * that start. A seat is in use by every active reservation overlapping the
 * slot (its capacity buckets) and by every occupying booking that has no
 * reservation there - a booking from before the engine, or a Full Day whose
 * reservation covers only its first visit. The customer calendar counts the
 * same way (customerCalendarService), so a time it offers has a seat here.
 * Whether a Fixter is free is a separate question, answered by technician
 * selection and the technician time buckets.
 *
 * Until this date the seat count came from a technician-scope day, whose
 * capacity is always 1: the company could take one booking per start time
 * however many Fixters were free, while the calendar offered more.
 */
function slotSeatsInUse({ occupantBookingIds = [], reservations = [] }) {
  const holders = new Set(
    reservations.map((entry) => String(entry.reservationId || entry._id))
  );
  const reservedBookings = new Set(
    reservations.map((entry) => String(entry.bookingId))
  );
  const unreserved = new Set(
    occupantBookingIds
      .map(String)
      .filter((id) => !reservedBookings.has(id))
  );
  return holders.size + unreserved.size;
}

function chooseCapacityUnit({
  starts,
  occupied,
  capacity,
  usedCapacity = 0,
  occupantBookingIds,
}) {
  const unitTaken = (unit) =>
    starts.some((start) =>
      occupied.some(
        (entry) =>
          entry.capacityUnit === unit &&
          new Date(entry.bucketStart).getTime() === start.getTime()
      )
    );
  if (Array.isArray(occupantBookingIds)) {
    if (slotSeatsInUse({ occupantBookingIds, reservations: occupied }) >= capacity) {
      return null;
    }
    // Fewer holders than seats, so some unit is free at every start.
    for (let unit = 1; unit <= capacity; unit += 1) {
      if (!unitTaken(unit)) return unit;
    }
    return null;
  }
  for (let unit = 1; unit <= capacity; unit += 1) {
    const blocked =
      unit <= Math.max(0, Math.floor(Number(usedCapacity || 0))) ||
      unitTaken(unit);
    if (!blocked) return unit;
  }
  return null;
}

/*
 * The company side of a slot, for the seat count: its configured capacity and
 * the bookings occupying it (minus the one being reserved or moved). Null when
 * it cannot be read; the caller then keeps the technician-scope numbers,
 * which can only refuse more, never less.
 */
async function companySlotCapacity({ slotStart, excludeBookingId = null }) {
  try {
    const window = reservationWindow(slotStart);
    const day = await calculateDayAvailability({
      date: window.date,
      scope: "company",
    });
    const slot = (day.slots || []).find(
      (candidate) => candidate.time === window.time
    );
    if (!slot || !Array.isArray(slot.occupantBookingIds)) return null;
    return {
      capacity: Math.max(0, Math.floor(Number(slot.configuredCapacity || 0))),
      occupantBookingIds: slot.occupantBookingIds.filter(
        (id) => !excludeBookingId || String(id) !== String(excludeBookingId)
      ),
    };
  } catch (error) {
    console.error("company slot capacity unavailable:", error.message);
    return null;
  }
}

/** createCapacityBuckets / applyCapacityBucketMove arguments for a slot. */
function capacityArguments(availability, company, excludeBookingId = null) {
  if (company) {
    return {
      capacity: company.capacity,
      occupantBookingIds: company.occupantBookingIds,
    };
  }
  return {
    capacity: availability.slot?.totalCapacity,
    usedCapacity: Math.max(
      0,
      Number(availability.slot?.usedCapacity || 0) -
        Number(
          !!excludeBookingId &&
            (availability.slot?.bookings || []).some(
              (entry) => String(entry.id) === String(excludeBookingId)
            )
        )
    ),
  };
}

async function createCapacityBuckets({
  reservation,
  capacity,
  usedCapacity = 0,
  occupantBookingIds,
  session,
  CapacityBucketModel = ReservationCapacityBucket,
}) {
  const safeCapacity = Math.max(0, Math.floor(Number(capacity || 0)));
  if (!safeCapacity) {
    throw serviceError("SLOT_UNAVAILABLE", "This time is unavailable");
  }
  const starts = reservationBucketStarts(
    reservation.slotStart,
    reservation.slotEnd
  );
  const occupied = await CapacityBucketModel.find({
    bucketStart: { $in: starts },
  })
    .session(session)
    .lean();
  const capacityUnit = chooseCapacityUnit({
    starts,
    occupied,
    capacity: safeCapacity,
    usedCapacity,
    occupantBookingIds,
  });
  if (!capacityUnit) {
    throw serviceError("SLOT_UNAVAILABLE", "This time is fully booked");
  }
  const documents = capacityBucketDocuments({
    reservationId: reservation._id,
    bookingId: reservation.bookingId,
    slotStart: reservation.slotStart,
    slotEnd: reservation.slotEnd,
    capacityUnit,
    status: reservation.status,
    expiresAt: reservation.holdExpiresAt,
  });
  try {
    await CapacityBucketModel.insertMany(documents, {
      session,
      ordered: true,
    });
  } catch (error) {
    if (error?.code === 11000) {
      throw serviceError(
        "SLOT_CONFLICT",
        "Company capacity was reserved concurrently"
      );
    }
    throw error;
  }
  return documents;
}

function planBucketMove(oldBuckets, desiredDocuments) {
  const oldByKey = new Map(
    oldBuckets.map((bucket) => [
      `${bucket.technicianId}:${new Date(bucket.bucketStart).toISOString()}`,
      bucket,
    ])
  );
  const desiredKeys = new Set(
    desiredDocuments.map(
      (bucket) =>
        `${bucket.technicianId}:${new Date(bucket.bucketStart).toISOString()}`
    )
  );
  return {
    newOnly: desiredDocuments.filter(
      (bucket) =>
        !oldByKey.has(
          `${bucket.technicianId}:${new Date(bucket.bucketStart).toISOString()}`
        )
    ),
    oldOnly: oldBuckets.filter(
      (bucket) =>
        !desiredKeys.has(
          `${bucket.technicianId}:${new Date(bucket.bucketStart).toISOString()}`
        )
    ),
  };
}

async function applyBucketMove({
  oldBuckets,
  desiredDocuments,
  session,
  BucketModel = ReservationTimeBucket,
}) {
  const { newOnly, oldOnly } = planBucketMove(
    oldBuckets,
    desiredDocuments
  );
  if (newOnly.length) {
    try {
      await BucketModel.insertMany(newOnly, {
        session,
        ordered: true,
      });
    } catch (error) {
      if (error?.code === 11000) {
        throw serviceError(
          "SLOT_CONFLICT",
          "Technician has an overlapping reservation"
        );
      }
      throw error;
    }
  }
  const oldOnlyIds = oldOnly.map((bucket) => bucket._id);
  if (oldOnlyIds.length) {
    await BucketModel.deleteMany({
      _id: { $in: oldOnlyIds },
    }).session(session);
  }
  return { newOnly, oldOnly };
}

async function applyCapacityBucketMove({
  reservation,
  oldBuckets,
  capacity,
  usedCapacity = 0,
  occupantBookingIds,
  session,
  CapacityBucketModel = ReservationCapacityBucket,
}) {
  const safeCapacity = Math.max(0, Math.floor(Number(capacity || 0)));
  if (!safeCapacity) {
    throw serviceError("SLOT_UNAVAILABLE", "This time is unavailable");
  }
  const starts = reservationBucketStarts(
    reservation.slotStart,
    reservation.slotEnd
  );
  const occupied = await CapacityBucketModel.find({
    bucketStart: { $in: starts },
    reservationId: { $ne: reservation._id },
  })
    .session(session)
    .lean();
  const capacityUnit = chooseCapacityUnit({
    starts,
    occupied,
    capacity: safeCapacity,
    usedCapacity,
    occupantBookingIds,
  });
  if (!capacityUnit) {
    throw serviceError("SLOT_UNAVAILABLE", "This time is fully booked");
  }
  const desired = capacityBucketDocuments({
    reservationId: reservation._id,
    bookingId: reservation.bookingId,
    slotStart: reservation.slotStart,
    slotEnd: reservation.slotEnd,
    capacityUnit,
    status: reservation.status,
    expiresAt: reservation.holdExpiresAt,
  });
  const oldByKey = new Map(
    oldBuckets.map((entry) => [
      `${entry.capacityUnit}:${new Date(entry.bucketStart).toISOString()}`,
      entry,
    ])
  );
  const desiredKeys = new Set(
    desired.map(
      (entry) =>
        `${entry.capacityUnit}:${new Date(entry.bucketStart).toISOString()}`
    )
  );
  const newOnly = desired.filter(
    (entry) =>
      !oldByKey.has(
        `${entry.capacityUnit}:${new Date(entry.bucketStart).toISOString()}`
      )
  );
  const oldOnly = oldBuckets.filter(
    (entry) =>
      !desiredKeys.has(
        `${entry.capacityUnit}:${new Date(entry.bucketStart).toISOString()}`
      )
  );
  try {
    if (newOnly.length) {
      await CapacityBucketModel.insertMany(newOnly, {
        session,
        ordered: true,
      });
    }
  } catch (error) {
    if (error?.code === 11000) {
      throw serviceError(
        "SLOT_CONFLICT",
        "Company capacity was reserved concurrently"
      );
    }
    throw error;
  }
  if (oldOnly.length) {
    await CapacityBucketModel.deleteMany({
      _id: { $in: oldOnly.map((entry) => entry._id) },
    }).session(session);
  }
  return { capacityUnit, newOnly, oldOnly };
}

function assignmentFields(technician, reservation, assignmentSource) {
  return {
    assignedFixterId: technician._id,
    assignedFixterName: technician.name || "",
    assignedFixterEmail: technician.email || "",
    assignedFixterPosition: technician.employeePosition || "",
    scheduledStart: reservation.slotStart,
    scheduledEnd: reservation.slotEnd,
    slotReservationId: reservation._id,
    assignmentSource,
  };
}

function historyActor({ actorUser, createdByType }) {
  if (!actorUser) {
    return {
      actorUserId: null,
      actorName: createdByType === "customer" ? "Customer" : "System",
      actorEmail: "",
      actorRole: createdByType || "system",
      actorPosition: "",
    };
  }
  return {
    actorUserId: actorUser._id,
    actorName: actorUser.name || actorUser.email || "Unknown user",
    actorEmail: actorUser.email || "",
    actorRole: actorUser.role || createdByType || "system",
    actorPosition: actorUser.employeePosition || "",
  };
}

async function activeReservationForBooking(bookingId, session = null) {
  const query = BookingSlotReservation.findOne({
    bookingId,
    ...blockingReservationFilter(),
  });
  if (session) query.session(session);
  return query;
}

async function releaseExpiredHolds(
  session,
  now = new Date(),
  dependencies = {}
) {
  const ReservationModel =
    dependencies.ReservationModel || BookingSlotReservation;
  const BucketModel = dependencies.BucketModel || ReservationTimeBucket;
  const CapacityBucketModel =
    dependencies.CapacityBucketModel || ReservationCapacityBucket;
  const BookingModel = dependencies.BookingModel || Booking;
  const writeHistory = dependencies.logReservationAction || logReservationAction;
  const expired = await ReservationModel.find({
    status: "held",
    holdExpiresAt: { $lte: now },
  }).session(session);
  if (!expired.length) return 0;
  const reservationIds = expired.map((entry) => entry._id);
  await BucketModel.deleteMany({
    reservationId: { $in: reservationIds },
  }).session(session);
  await CapacityBucketModel.deleteMany({
    reservationId: { $in: reservationIds },
  }).session(session);
  await ReservationModel.updateMany(
    { _id: { $in: reservationIds } },
    {
      $set: {
        status: "released",
        releasedAt: now,
        releaseReason: "Hold expired",
      },
    },
    { session }
  );
  const bookings = await BookingModel.find({
    slotReservationId: { $in: reservationIds },
  }).session(session);
  for (const booking of bookings) {
    const reservation = expired.find(
      (entry) => String(entry._id) === String(booking.slotReservationId)
    );
    booking.assignedFixterId = null;
    booking.assignedFixterName = "";
    booking.assignedFixterEmail = "";
    booking.assignedFixterPosition = "";
    booking.scheduledStart = null;
    booking.scheduledEnd = null;
    booking.slotReservationId = null;
    booking.assignmentSource = "";
    await booking.save({ session });
    await writeHistory({
      bookingId: booking._id,
      actionType: "reservation_released",
      summary: "Reservation hold expired",
      actor: historyActor({ createdByType: "system" }),
      changes: [
        {
          field: "reservation",
          label: "Reservation",
          oldValue: reservation
            ? `${reservation.slotStart.toISOString()}–${reservation.slotEnd.toISOString()}`
            : "Held reservation",
          newValue: "Hold expired",
        },
      ],
      session,
    });
  }
  return expired.length;
}

async function createReservationBuckets({
  reservation,
  session,
  BucketModel = ReservationTimeBucket,
}) {
  const documents = bucketDocuments({
    technicianId: reservation.technicianId,
    reservationId: reservation._id,
    bookingId: reservation.bookingId,
    slotStart: reservation.slotStart,
    slotEnd: reservation.slotEnd,
    status: reservation.status,
    expiresAt: reservation.holdExpiresAt,
    kind: reservation.kind,
  });
  try {
    await BucketModel.insertMany(documents, {
      session,
      ordered: true,
    });
  } catch (error) {
    if (error?.code === 11000) {
      throw serviceError(
        "SLOT_CONFLICT",
        "Technician has an overlapping reservation"
      );
    }
    throw error;
  }
  return documents;
}

async function deleteReservationBuckets({
  reservationId,
  session,
  BucketModel = ReservationTimeBucket,
  CapacityBucketModel = ReservationCapacityBucket,
}) {
  const [technicianBuckets, capacityBuckets] = await Promise.all([
    BucketModel.deleteMany({ reservationId }).session(session),
    CapacityBucketModel.deleteMany({ reservationId }).session(session),
  ]);
  return { technicianBuckets, capacityBuckets };
}

async function ensureReservationLocks(
  reservationId,
  { dependencies = {} } = {}
) {
  const ReservationModel =
    dependencies.ReservationModel || BookingSlotReservation;
  const BucketModel = dependencies.BucketModel || ReservationTimeBucket;
  const CapacityBucketModel =
    dependencies.CapacityBucketModel || ReservationCapacityBucket;
  const getAvailability =
    dependencies.availabilityForTechnician || availabilityForTechnician;
  const transactionRunner =
    dependencies.runReservationTransaction || runReservationTransaction;
  // Injected availability (tests) comes without a company calendar behind it.
  const getCompanyCapacity =
    dependencies.companySlotCapacity ||
    (dependencies.availabilityForTechnician ? async () => null : companySlotCapacity);
  return transactionRunner(async (session) => {
    const reservation = await ReservationModel.findById(reservationId).session(
      session
    );
    if (!reservation || !reservationBlocksAvailability(reservation)) {
      return { repaired: false, reason: "inactive" };
    }
    // Admin's own time (kind "manual") is not a public slot, so public availability cannot judge it.
    if (reservation.kind === "manual") return { repaired: false, reason: "manual" };
    const availability = await getAvailability({
      technicianId: reservation.technicianId,
      slotStart: reservation.slotStart,
      excludeBookingId: reservation.bookingId,
    });
    if (!availability.available || availability.slot?.totalCapacity <= 0) {
      throw serviceError(
        "TECHNICIAN_UNAVAILABLE",
        availability.reason || "Reservation is outside availability"
      );
    }
    const [oldTechnicianBuckets, oldCapacityBuckets] = await Promise.all([
      BucketModel.find({ reservationId: reservation._id }).session(session),
      CapacityBucketModel.find({ reservationId: reservation._id }).session(
        session
      ),
    ]);
    const desiredTechnicianBuckets = bucketDocuments({
      technicianId: reservation.technicianId,
      reservationId: reservation._id,
      bookingId: reservation.bookingId,
      slotStart: reservation.slotStart,
      slotEnd: reservation.slotEnd,
      status: reservation.status,
      expiresAt: reservation.holdExpiresAt,
    });
    const technicianMove = await applyBucketMove({
      oldBuckets: oldTechnicianBuckets,
      desiredDocuments: desiredTechnicianBuckets,
      session,
      BucketModel,
    });
    const company = await getCompanyCapacity({
      slotStart: reservation.slotStart,
      excludeBookingId: reservation.bookingId,
    });
    const capacityMove = await applyCapacityBucketMove({
      reservation,
      oldBuckets: oldCapacityBuckets,
      ...capacityArguments(availability, company, reservation.bookingId),
      session,
      CapacityBucketModel,
    });
    return {
      repaired:
        technicianMove.newOnly.length > 0 ||
        capacityMove.newOnly.length > 0,
      technicianBucketsAdded: technicianMove.newOnly.length,
      capacityBucketsAdded: capacityMove.newOnly.length,
    };
  });
}

async function technicianOverlap({
  technicianId,
  slotStart,
  slotEnd,
  excludeReservationId = null,
  now = new Date(),
}) {
  // MongoDB uniquely protects exact starts. Arbitrary 90-minute interval
  // overlap is checked here because MongoDB has no native exclusion constraint.
  const query = {
    technicianId,
    ...blockingReservationFilter(now),
    slotStart: { $lt: slotEnd },
    slotEnd: { $gt: slotStart },
  };
  if (excludeReservationId) query._id = { $ne: excludeReservationId };
  return BookingSlotReservation.findOne(query).lean();
}

async function assertNoTechnicianOverlap({
  technicianId,
  slotStart,
  slotEnd,
  excludeReservationId = null,
  findOverlap = technicianOverlap,
}) {
  const conflict = await findOverlap({
    technicianId,
    slotStart,
    slotEnd,
    excludeReservationId,
  });
  if (conflict) {
    throw serviceError(
      "SLOT_CONFLICT",
      "Technician has an overlapping 90-minute reservation"
    );
  }
}

async function availabilityForTechnician({
  technicianId,
  slotStart,
  excludeBookingId = null,
}) {
  const window = reservationWindow(slotStart);
  let day;
  try {
    day = await calculateDayAvailability({
      date: window.date,
      scope: "technician",
      technicianId,
    });
  } catch (error) {
    if (error.code === "SHADOW_FOUNDATION_NOT_READY") throw error;
    throw error;
  }
  const slot = day.slots.find(
    (candidate) =>
      candidate.time === window.time &&
      new Date(
        moment.tz(
          `${window.date} ${candidate.endTime}`,
          "YYYY-MM-DD HH:mm",
          TIMEZONE
        )
      ).getTime() === window.slotEnd.getTime()
  );
  const technicianState = slot?.technicians?.find(
    (technician) => String(technician.id) === String(technicianId)
  );
  /*
   * A Full Day already owns this Fixter's whole day. Its reservation buckets
   * normally refuse the write on their own, but the decision cannot rest on
   * them alone: a Full Day whose reservation was narrowed to its first 90
   * minutes would otherwise leave the rest of the day open to anyone who asks
   * the API directly. The booking is the authority on what was sold.
   */
  const fullDayConflict = (technicianState?.fullDayBookingIds || []).some(
    (id) => !excludeBookingId || String(id) !== String(excludeBookingId)
  );
  const scheduleDiagnostics = day?.scheduleDiagnostics || {};
  const unavailableReason =
    (fullDayConflict ? "Booked for a Full Day" : "") ||
    technicianState?.unavailableReason ||
    (!slot
      ? `No company start matches ${window.date} ${window.time}; check company hours, day/slot closures, start interval, and 90-minute fit`
      : "Technician is unavailable");
  return {
    available:
      !!slot &&
      !!technicianState?.available &&
      !fullDayConflict &&
      slot.totalCapacity > 0,
    reason: unavailableReason,
    slot,
    day,
    window,
    diagnostics: {
      ...scheduleDiagnostics,
      requestedStart: window.time,
      requestedEnd: moment(window.slotEnd)
        .tz(TIMEZONE)
        .format("HH:mm"),
    },
  };
}

async function bookingCountsByTechnician(technicianIds, slotStart) {
  const local = moment(slotStart).tz(TIMEZONE);
  const dayStart = local.clone().startOf("day").toDate();
  const dayEnd = local.clone().add(1, "day").startOf("day").toDate();
  const weekStart = local.clone().startOf("isoWeek").toDate();
  const weekEnd = local.clone().endOf("isoWeek").add(1, "millisecond").toDate();
  const [dayBookings, weekBookings] = await Promise.all([
    Booking.find({
      assignedFixterId: { $in: technicianIds },
      date: { $gte: dayStart, $lt: dayEnd },
    })
      .select("assignedFixterId status")
      .lean(),
    Booking.find({
      assignedFixterId: { $in: technicianIds },
      date: { $gte: weekStart, $lt: weekEnd },
    })
      .select("assignedFixterId status")
      .lean(),
  ]);
  const countByTechnician = (bookings) => {
    const counts = new Map();
    for (const booking of bookings) {
      if (isTerminalBookingStatus(booking.status)) continue;
      const key = String(booking.assignedFixterId);
      counts.set(key, (counts.get(key) || 0) + 1);
    }
    return counts;
  };
  return {
    day: countByTechnician(dayBookings),
    week: countByTechnician(weekBookings),
  };
}

function rankEligibleTechnicians(technicians) {
  return [...technicians].sort(
    (left, right) =>
      Number(right.isDefaultFixter) - Number(left.isDefaultFixter) ||
      left.dayBookingCount - right.dayBookingCount ||
      left.weekBookingCount - right.weekBookingCount ||
      String(left.id).localeCompare(String(right.id))
  );
}

async function findEligibleTechnicians({
  slotStart,
  excludeReservationId = null,
  excludeBookingId = null,
  includeDiagnostics = false,
  dependencies = {},
}) {
  const UserModel = dependencies.UserModel || User;
  const TechnicianTemplateModel =
    dependencies.TechnicianTemplateModel || TechnicianAvailabilityTemplate;
  const getBookingCounts =
    dependencies.bookingCountsByTechnician || bookingCountsByTechnician;
  const getAvailability =
    dependencies.availabilityForTechnician || availabilityForTechnician;
  const findOverlap = dependencies.technicianOverlap || technicianOverlap;
  const window = reservationWindow(slotStart);
  const technicians = await UserModel.find({
    role: "employee",
    isActive: { $ne: false },
    employeePosition: { $in: ["Fixter", "General Fixter"] },
  })
    .select(
      "_id name email role isActive employeePosition employeeAvailabilityStatus isDefaultFixter"
    )
    .lean();
  const templates = includeDiagnostics && technicians.length
    ? await TechnicianTemplateModel.find({
        technicianId: { $in: technicians.map((technician) => technician._id) },
        active: true,
      })
        .select("technicianId inheritCompanyHours weeklySchedule active")
        .lean()
    : [];
  const templateByTechnician = new Map(
    templates.map((template) => [String(template.technicianId), template])
  );
  const counts = await getBookingCounts(
    technicians.map((technician) => technician._id),
    window.slotStart
  );

  const evaluated = await Promise.all(
    technicians.map(async (technician) => {
      const availability = await getAvailability({
        technicianId: technician._id,
        slotStart: window.slotStart,
        excludeBookingId,
      });
      const conflict = availability.available
        ? await findOverlap({
            technicianId: technician._id,
            slotStart: window.slotStart,
            slotEnd: window.slotEnd,
            excludeReservationId,
          })
        : null;
      return {
        id: String(technician._id),
        name: technician.name,
        email: technician.email,
        position: technician.employeePosition,
        isDefaultFixter: !!technician.isDefaultFixter,
        accountActive: technician.isActive !== false,
        availabilityStatus:
          technician.employeeAvailabilityStatus || "Available",
        scheduleSource:
          templateByTechnician.get(String(technician._id))
            ?.inheritCompanyHours === false
            ? "technician"
            : "company_inherited",
        dayBookingCount: counts.day.get(String(technician._id)) || 0,
        weekBookingCount: counts.week.get(String(technician._id)) || 0,
        available: availability.available && !conflict,
        reason: conflict
          ? "Conflicts with another 90-minute reservation"
          : availability.available
            ? ""
            : availability.reason,
        rejectionCode: conflict
          ? "reservation_overlap"
          : availability.available
            ? null
            : availability.slot
              ? "technician_or_capacity_unavailable"
              : "no_matching_company_start",
        requestedDate: window.date,
        requestedTime: window.time,
        requestedEnd: window.slotEnd,
        availabilityDiagnostics: availability.diagnostics || null,
      };
    })
  );
  let excluded = [];
  if (includeDiagnostics) {
    const structurallyExcluded = await UserModel.find({
      $or: [
        { role: "employee" },
        { employeePosition: { $in: ["Fixter", "General Fixter"] } },
        { isDefaultFixter: true },
      ],
      _id: { $nin: technicians.map((technician) => technician._id) },
    })
      .select(
        "_id name email role isActive employeePosition employeeAvailabilityStatus isDefaultFixter"
      )
      .lean();
    excluded = structurallyExcluded.map((technician) => {
      const reasons = [];
      if (technician.role !== "employee") {
        reasons.push(`Role is ${technician.role || "unset"}, not employee`);
      }
      if (technician.isActive === false) {
        reasons.push("Employee account is inactive");
      }
      if (!["Fixter", "General Fixter"].includes(technician.employeePosition)) {
        reasons.push(
          `Position is ${technician.employeePosition || "unset"}, not Fixter or General Fixter`
        );
      }
      return {
        id: String(technician._id),
        name: technician.name,
        email: technician.email,
        position: technician.employeePosition,
        isDefaultFixter: !!technician.isDefaultFixter,
        accountActive: technician.isActive !== false,
        availabilityStatus:
          technician.employeeAvailabilityStatus || "Available",
        available: false,
        rejectionCode: "account_not_eligible",
        reason: reasons.join("; ") || "Account does not meet technician rules",
      };
    });
  }
  const available = rankEligibleTechnicians(
    evaluated.filter((technician) => technician.available)
  );
  return {
    slotStart: window.slotStart,
    slotEnd: window.slotEnd,
    available,
    unavailable: [
      ...evaluated.filter((technician) => !technician.available),
      ...excluded,
    ],
    evaluatedTechnicians: [...evaluated, ...excluded],
    recommended: available[0] || null,
  };
}

async function reserveSlotForBooking({
  bookingId,
  technicianId = null,
  slotStart = null,
  status = "reserved",
  holdExpiresAt = null,
  createdByType = "system",
  actorUser = null,
  assignmentSource = "automatic",
  historyAction = "reservation_created",
}) {
  if (!mongoose.isValidObjectId(bookingId)) {
    throw serviceError("INVALID_BOOKING", "Booking id is invalid", 400);
  }
  const booking = await Booking.findById(bookingId);
  if (!booking) throw serviceError("BOOKING_NOT_FOUND", "Booking not found", 404);
  if (isTerminalBookingStatus(booking.status)) {
    throw serviceError("BOOKING_INACTIVE", "Canceled or completed bookings cannot be reserved");
  }
  const desiredStart = slotStart || booking.date;
  // A custom-time visit's reservation is written by moveToCustomTime only; a public 90-minute one here would cut its length.
  if (booking.manualSchedule) throw manualVisitReserveError();
  if (isFullDayBooking(booking)) {
    return fullDayService().moveFullDayReservation({
      booking,
      technicianId,
      slotStart: desiredStart,
      actorUser,
      createdByType,
      assignmentSource,
    });
  }
  const window = reservationWindow(desiredStart);

  let selectedId = technicianId;
  if (!selectedId) {
    const options = await findEligibleTechnicians({
      slotStart: window.slotStart,
      excludeBookingId: booking._id,
    });
    selectedId = options.recommended?.id;
    if (!selectedId) {
      throw serviceError("TECHNICIAN_UNAVAILABLE", "No eligible technician is available");
    }
  }
  const technician = await User.findOne({
    _id: selectedId,
    role: "employee",
    isActive: { $ne: false },
    employeePosition: { $in: ["Fixter", "General Fixter"] },
  }).lean();
  if (!technician) {
    throw serviceError("TECHNICIAN_UNAVAILABLE", "Technician is invalid or inactive");
  }
  const availability = await availabilityForTechnician({
    technicianId: technician._id,
    slotStart: window.slotStart,
    excludeBookingId: booking._id,
  });
  if (!availability.available) {
    await logReservationAction({
      bookingId: booking._id,
      actionType: "reservation_conflict",
      summary: "Reservation rejected: technician unavailable",
      actor: historyActor({ actorUser, createdByType }),
      changes: [{
        field: "reservation",
        label: "Reservation",
        oldValue: "None",
        newValue: availability.reason,
      }],
    });
    throw serviceError("TECHNICIAN_UNAVAILABLE", availability.reason);
  }
  const company = await companySlotCapacity({
    slotStart: window.slotStart,
    excludeBookingId: booking._id,
  });
  try {
    return await runReservationTransaction(async (session) => {
      await releaseExpiredHolds(session);
      const transactionalBooking = await Booking.findById(bookingId).session(
        session
      );
      if (!transactionalBooking) {
        throw serviceError("BOOKING_NOT_FOUND", "Booking not found", 404);
      }
      if (isTerminalBookingStatus(transactionalBooking.status)) {
        throw serviceError(
          "BOOKING_INACTIVE",
          "Canceled or completed bookings cannot be reserved"
        );
      }
      const existing = await activeReservationForBooking(
        transactionalBooking._id,
        session
      );
      if (existing) {
        throw serviceError(
          "BOOKING_ALREADY_RESERVED",
          "Booking already has an active reservation"
        );
      }

      const [reservation] = await BookingSlotReservation.create(
        [
          {
            bookingId: transactionalBooking._id,
            technicianId: technician._id,
            slotStart: window.slotStart,
            slotEnd: window.slotEnd,
            timezone: TIMEZONE,
            status,
            holdExpiresAt,
            createdByType,
            createdBy: actorUser?._id || null,
          },
        ],
        { session }
      );
      await createReservationBuckets({ reservation, session });
      await createCapacityBuckets({
        reservation,
        ...capacityArguments(availability, company, transactionalBooking._id),
        session,
      });

      Object.assign(
        transactionalBooking,
        assignmentFields(technician, reservation, assignmentSource)
      );
      resetBookingReminderEmailStateForDateChange(
        transactionalBooking,
        window.slotStart
      );
      transactionalBooking.date = window.slotStart;
      await transactionalBooking.save({ session });

      if (historyAction) {
        await logReservationAction({
          bookingId: transactionalBooking._id,
          actionType: historyAction,
          summary:
            historyAction === "reservation_backfilled"
              ? "Reservation backfilled"
              : "Reservation created",
          actor: historyActor({ actorUser, createdByType }),
          changes: [
            {
              field: "reservation",
              label: "Reservation",
              oldValue: "None",
              newValue: `${technician.name} · ${window.slotStart.toISOString()}–${window.slotEnd.toISOString()}`,
            },
          ],
          session,
        });
      }
      return {
        booking: transactionalBooking,
        reservation,
        technician,
      };
    });
  } catch (error) {
    if (error?.code === 11000) {
      throw serviceError("SLOT_CONFLICT", "Booking or technician slot was reserved concurrently");
    }
    if (error.code === "SLOT_CONFLICT") {
      // Conflict history cannot be in the rolled-back transaction.
      await logReservationAction({
        bookingId: booking._id,
        actionType: "reservation_conflict",
        summary: "Reservation rejected: slot conflict",
        actor: historyActor({ actorUser, createdByType }),
        changes: [{
          field: "reservation",
          label: "Reservation",
          oldValue: "None",
          newValue: "Overlapping 90-minute reservation",
        }],
      });
    }
    throw error;
  }
}

async function createBookingWithReservation({
  bookingData,
  slotStart,
  technicianId = null,
  reservationStatus = "reserved",
  holdExpiresAt = null,
  createdByType = "customer",
  actorUser = null,
  assignmentSource = "automatic",
  /*
   * Optional work that must commit or roll back with the booking: the free
   * visit lifetime check (beforeCreate, so it cannot see the booking it is
   * deciding about) and the guest request's lead (afterCreate). Both run on
   * every transaction attempt, so they must be safe to repeat.
   */
  beforeCreate = null,
  afterCreate = null,
  dependencies = {},
}) {
  const BookingModel = dependencies.BookingModel || Booking;
  const ReservationModel =
    dependencies.ReservationModel || BookingSlotReservation;
  const BucketModel = dependencies.BucketModel || ReservationTimeBucket;
  const CapacityBucketModel =
    dependencies.CapacityBucketModel || ReservationCapacityBucket;
  const UserModel = dependencies.UserModel || User;
  const getEligible =
    dependencies.findEligibleTechnicians || findEligibleTechnicians;
  const getAvailability =
    dependencies.availabilityForTechnician || availabilityForTechnician;
  const transactionRunner =
    dependencies.runReservationTransaction || runReservationTransaction;
  const releaseExpired =
    dependencies.releaseExpiredHolds || releaseExpiredHolds;
  const writeBookingCreated =
    dependencies.logBookingCreated || logBookingCreated;
  const writeReservationAction =
    dependencies.logReservationAction || logReservationAction;
  const getCompanyCapacity =
    dependencies.companySlotCapacity ||
    (dependencies.availabilityForTechnician ? async () => null : companySlotCapacity);
  const window = reservationWindow(slotStart);
  let selectedId = technicianId;
  if (!selectedId) {
    const options = await getEligible({
      slotStart: window.slotStart,
    });
    selectedId = options.recommended?.id;
    if (!selectedId) {
      throw serviceError(
        "SLOT_UNAVAILABLE",
        "This time is no longer available"
      );
    }
  }
  const technician = await UserModel.findOne({
    _id: selectedId,
    role: "employee",
    isActive: { $ne: false },
    employeePosition: { $in: ["Fixter", "General Fixter"] },
  }).lean();
  if (!technician) {
    throw serviceError(
      "SLOT_UNAVAILABLE",
      "No eligible technician is available"
    );
  }
  const availability = await getAvailability({
    technicianId: technician._id,
    slotStart: window.slotStart,
  });
  if (!availability.available || availability.slot?.totalCapacity <= 0) {
    throw serviceError(
      "SLOT_UNAVAILABLE",
      availability.reason || "This time is unavailable"
    );
  }
  const company = await getCompanyCapacity({ slotStart: window.slotStart });
  const seatArguments = capacityArguments(availability, company);

  try {
    return await runReservationTransactionWithRetry(async (session) => {
      await releaseExpired(session);
      if (typeof beforeCreate === "function") await beforeCreate(session);
      const [booking] = await BookingModel.create(
        [{ ...bookingData, date: window.slotStart }],
        { session }
      );
      const [reservation] = await ReservationModel.create(
        [{
          bookingId: booking._id,
          technicianId: technician._id,
          slotStart: window.slotStart,
          slotEnd: window.slotEnd,
          timezone: TIMEZONE,
          status: reservationStatus,
          holdExpiresAt,
          createdByType,
          createdBy: actorUser?._id || null,
        }],
        { session }
      );
      await createReservationBuckets({
        reservation,
        session,
        BucketModel,
      });
      await createCapacityBuckets({
        reservation,
        ...seatArguments,
        session,
        CapacityBucketModel,
      });
      Object.assign(
        booking,
        assignmentFields(technician, reservation, assignmentSource)
      );
      await booking.save({ session });
      await writeBookingCreated({
        booking,
        actor: historyActor({ actorUser, createdByType }),
        session,
      });
      await writeReservationAction({
        bookingId: booking._id,
        actionType:
          reservationStatus === "held"
            ? "reservation_hold_created"
            : "reservation_created",
        summary:
          reservationStatus === "held"
            ? "Reservation hold created"
            : "Reservation created",
        actor: historyActor({ actorUser, createdByType }),
        changes: [{
          field: "reservation",
          label: "Reservation",
          oldValue: "None",
          newValue: `${window.slotStart.toISOString()}-${window.slotEnd.toISOString()}`,
        }],
        session,
      });
      if (typeof afterCreate === "function") {
        await afterCreate({ session, booking, reservation, technician });
      }
      return { booking, reservation, technician };
    },
    Math.max(2, Number(seatArguments.capacity || 1) + 1),
    transactionRunner);
  } catch (error) {
    if (
      error?.code === 11000 ||
      ["SLOT_CONFLICT", "TECHNICIAN_UNAVAILABLE"].includes(error?.code)
    ) {
      throw serviceError(
        "SLOT_UNAVAILABLE",
        "This time is no longer available"
      );
    }
    throw error;
  }
}

/* ------------------------------------------------------------------ */
/* Admin's own time (kind "manual", "Any time", 2026-11-28)            */
/* ------------------------------------------------------------------ */

/*
 * Staff may move a visit to any minute of any day for any length (Reschedule,
 * "Any time"), outside public hours and inside the booking lead time too.
 * Public rules are untouched: nothing here runs for a customer, and the
 * public calendar keeps offering only its own slots. What a custom-time visit
 * shares with every other visit is the technician lock - an ordinary
 * reservation document and buckets - so the public calendar never offers
 * that technician over it.
 *
 * A conflict (the technician already has a visit overlapping the new time)
 * is refused with the list of those visits, and nothing is changed. The check
 * runs inside the transaction, and the bucket indexes refuse a visit booked in
 * between, so a technician is never double-booked silently.
 */
const MANUAL_MIN_MINUTES = 15;
const MANUAL_MAX_MINUTES = 24 * 60;

function manualVisitReserveError() {
  return serviceError(
    "CUSTOM_TIME_VISIT",
    "This visit is at a custom time. Change it with Reschedule in Admin (Any time, or Available spots to put it back on an open time)."
  );
}

function manualWindow(slotStart, durationMinutes) {
  const start = new Date(slotStart);
  const minutes = Math.round(Number(durationMinutes));
  if (Number.isNaN(start.getTime()) || start.getTime() % 60000 !== 0) {
    throw serviceError("INVALID_SLOT", "Choose a valid start time", 400);
  }
  if (!Number.isFinite(minutes) || minutes < MANUAL_MIN_MINUTES || minutes > MANUAL_MAX_MINUTES) {
    throw serviceError("INVALID_DURATION", `The length must be ${MANUAL_MIN_MINUTES} minutes to 24 hours`, 400);
  }
  return { slotStart: start, slotEnd: new Date(start.getTime() + minutes * 60000), durationMinutes: minutes };
}

async function activeFixter(technicianId) {
  if (!mongoose.isValidObjectId(technicianId)) throw serviceError("TECHNICIAN_REQUIRED", "Choose the technician", 400);
  const technician = await User.findOne({
    _id: technicianId,
    role: "employee",
    isActive: { $ne: false },
    employeePosition: { $in: ["Fixter", "General Fixter"] },
  }).lean();
  if (!technician) throw serviceError("TECHNICIAN_UNAVAILABLE", "That technician is not an active Fixter", 409);
  return technician;
}

/**
 * The technician's visits that overlap [slotStart, slotEnd): every active
 * reservation (held times and Full Days included), plus any older assigned
 * booking with no reservation, taken as its 90 minutes. Sorted by start.
 */
async function technicianConflicts({ technicianId, slotStart, slotEnd, excludeBookingId = null, session = null, now = new Date() }) {
  const reservationQuery = BookingSlotReservation.find({
    technicianId,
    ...blockingReservationFilter(now),
    slotStart: { $lt: slotEnd },
    slotEnd: { $gt: slotStart },
  }).lean();
  if (session) reservationQuery.session(session);
  const reservations = (await reservationQuery).filter(
    (entry) => !excludeBookingId || String(entry.bookingId) !== String(excludeBookingId)
  );
  const bookingIds = reservations.map((entry) => entry.bookingId);
  const legacyQuery = Booking.find({
    assignedFixterId: technicianId,
    slotReservationId: null,
    date: { $gt: new Date(new Date(slotStart).getTime() - VISIT_DURATION_MINUTES * 60000), $lt: slotEnd },
  })
    .select("_id bookingNumber date status name service")
    .lean();
  const bookedQuery = bookingIds.length
    ? Booking.find({ _id: { $in: bookingIds } }).select("_id bookingNumber date status name service").lean()
    : null;
  if (session) {
    legacyQuery.session(session);
    bookedQuery?.session(session);
  }
  const [legacy, booked] = await Promise.all([legacyQuery, bookedQuery || []]);
  const byId = new Map(booked.map((entry) => [String(entry._id), entry]));
  const rows = reservations.map((entry) => {
    const booking = byId.get(String(entry.bookingId));
    return {
      bookingId: booking ? String(booking._id) : null,
      bookingNumber: booking?.bookingNumber || "",
      customerName: booking?.name || (entry.signInHold ? "Time held for a customer signing in" : ""),
      service: booking?.service || "",
      start: entry.slotStart,
      end: entry.slotEnd,
      held: entry.status === "held",
    };
  });
  for (const booking of legacy) {
    if (isTerminalBookingStatus(booking.status)) continue;
    if (excludeBookingId && String(booking._id) === String(excludeBookingId)) continue;
    rows.push({
      bookingId: String(booking._id),
      bookingNumber: booking.bookingNumber || "",
      customerName: booking.name || "",
      service: booking.service || "",
      start: booking.date,
      end: new Date(new Date(booking.date).getTime() + VISIT_DURATION_MINUTES * 60000),
      held: false,
    });
  }
  return rows.sort((a, b) => new Date(a.start) - new Date(b.start));
}

function technicianConflictError(technician, conflicts) {
  const error = serviceError(
    "TECHNICIAN_CONFLICT",
    `${technician.name || "This technician"} already has ${conflicts.length === 1 ? "a visit" : `${conflicts.length} visits`} at that time. Nothing was changed.`
  );
  error.conflicts = conflicts;
  return error;
}

/**
 * Move a booking to Admin's own time: a start to the minute, a length and a
 * technician, in one transaction on the same booking. A regular visit's own
 * reservation document becomes kind "manual" (its 90-minute time buckets and
 * its company seat are given back, the new span's buckets taken); a
 * custom-time visit is simply moved again. Only the schedule changes: the
 * booking id, payment, customer details and history stay; this never calls
 * Stripe. When the technician has anything overlapping, TECHNICIAN_CONFLICT
 * (with .conflicts) is thrown before any write, and the transaction leaves
 * the original reservation exactly as it was.
 */
async function moveToCustomTime({
  bookingId,
  slotStart,
  durationMinutes,
  technicianId,
  outsidePublicHours = null,
  actorUser = null,
  createdByType = "admin",
  assignmentSource = "admin",
  transactionRunner = runReservationTransaction,
}) {
  const window = manualWindow(slotStart, durationMinutes);
  const technician = await activeFixter(technicianId);
  try {
    return await transactionRunner(async (session) => {
      await releaseExpiredHolds(session);
      const booking = await Booking.findById(bookingId).session(session);
      if (!booking) throw serviceError("BOOKING_NOT_FOUND", "Booking not found", 404);
      if (isTerminalBookingStatus(booking.status)) {
        throw serviceError("BOOKING_INACTIVE", "This job was canceled or completed, so it cannot be moved or reassigned.");
      }
      if (isFullDayBooking(booking)) {
        throw serviceError("FULL_DAY_NOT_CUSTOM", "A Full Day moves by whole day. Use Available spots.");
      }
      const reservation = await activeReservationForBooking(booking._id, session);
      if (reservation?.status === "held") {
        throw serviceError("PAYMENT_IN_PROGRESS", "This time is held while the customer pays. Move it once the payment is through.");
      }
      if (reservation && reservation.kind === "full_day") {
        throw serviceError("FULL_DAY_NOT_CUSTOM", "A Full Day moves by whole day. Use Available spots.");
      }
      const conflicts = await technicianConflicts({
        technicianId: technician._id,
        slotStart: window.slotStart,
        slotEnd: window.slotEnd,
        excludeBookingId: booking._id,
        session,
      });
      if (conflicts.length) throw technicianConflictError(technician, conflicts);

      const wasCustom = Boolean(booking.manualSchedule);
      const oldValue = reservation
        ? `${booking.assignedFixterName || "Technician"} · ${reservation.slotStart.toISOString()}–${reservation.slotEnd.toISOString()}${reservation.kind === "manual" ? " (custom time)" : ""}`
        : "None";
      let target = reservation;
      if (reservation) {
        // The same document: its old buckets and company seat go, the new span's buckets come.
        await deleteReservationBuckets({ reservationId: reservation._id, session });
        reservation.kind = "manual";
        reservation.technicianId = technician._id;
        reservation.slotStart = window.slotStart;
        reservation.slotEnd = window.slotEnd;
        await reservation.save({ session });
      } else {
        [target] = await BookingSlotReservation.create(
          [{
            bookingId: booking._id,
            technicianId: technician._id,
            kind: "manual",
            slotStart: window.slotStart,
            slotEnd: window.slotEnd,
            timezone: TIMEZONE,
            status: "reserved",
            createdByType,
            createdBy: actorUser?._id || null,
          }],
          { session }
        );
      }
      await ReservationTimeBucket.insertMany(
        bucketDocuments({
          technicianId: technician._id,
          reservationId: target._id,
          bookingId: booking._id,
          slotStart: window.slotStart,
          slotEnd: window.slotEnd,
          status: target.status,
          expiresAt: target.holdExpiresAt,
          kind: "manual",
        }),
        { session, ordered: true }
      );

      resetBookingReminderEmailStateForDateChange(booking, window.slotStart);
      booking.date = window.slotStart;
      Object.assign(booking, assignmentFields(technician, target, assignmentSource));
      booking.manualSchedule = {
        durationMinutes: window.durationMinutes,
        outsidePublicHours: outsidePublicHours === null ? Boolean(booking.manualSchedule?.outsidePublicHours) : Boolean(outsidePublicHours),
        setAt: new Date(),
        setBy: actorUser?._id || null,
      };
      await booking.save({ session });
      await logReservationAction({
        bookingId: booking._id,
        actionType: "reservation_moved",
        summary: wasCustom ? "Custom-time reservation moved" : "Moved to a custom time (Any time)",
        actor: historyActor({ actorUser, createdByType }),
        changes: [{
          field: "reservation",
          label: "Reservation",
          oldValue,
          newValue: `${technician.name || "Technician"} · ${window.slotStart.toISOString()}–${window.slotEnd.toISOString()} (custom time)`,
        }],
        session,
      });
      return { booking, reservation: target, technician, wasCustom };
    });
  } catch (error) {
    // Something was booked for this technician in between: say so rather than double-book.
    if (error?.code === 11000) {
      throw serviceError("TECHNICIAN_CONFLICT", `${technician.name || "This technician"} was just booked at that time. Check again. Nothing was changed.`);
    }
    throw error;
  }
}

/* ------------------------------------------------------------------ */
/* Sign-in holds                                                       */
/* ------------------------------------------------------------------ */

/*
 * Book a Handyman holds the chosen time while the customer signs in or
 * registers (Customer Experience 4.0). The hold is an ordinary "held"
 * reservation - same technician choice, availability check, buckets and
 * expiry as any other - so it blocks the slot for everyone else, cannot be
 * double-booked, and stops blocking the moment holdExpiresAt passes
 * (blockingReservationFilter), with releaseExpiredHolds clearing it on the
 * next reservation transaction. It belongs to nobody's booking yet: its
 * bookingId is a fresh id, and the customer holds a token
 * "<reservationId>.<secret>" whose hash is stored.
 *
 * When the real booking is made, the route releases the hold and reserves
 * the time for the booking straight after (consumeSignInHold), so the
 * customer's own hold never stands in their way.
 *
 * Thirty minutes (2026-11-03, was 20): long enough to register, choose a
 * membership and reach Stripe. A membership checkout then extends it to cover
 * the Stripe page (utils/membershipFirstVisit).
 */
const SIGN_IN_HOLD_MINUTES = 30;
const crypto = require("crypto");

function hashHoldSecret(secret) {
  return crypto.createHash("sha256").update(String(secret || "")).digest("hex");
}

function parseHoldToken(token) {
  const [id, secret] = String(token || "").split(".");
  if (!mongoose.isValidObjectId(id) || !/^[A-Za-z0-9_-]{20,64}$/.test(String(secret || ""))) return null;
  return { id, secret };
}

async function findOwnedHold(token, session = null) {
  const parsed = parseHoldToken(token);
  if (!parsed) return null;
  const query = BookingSlotReservation.findOne({ _id: parsed.id, signInHold: true });
  if (session) query.session(session);
  const hold = await query;
  if (!hold || hold.holdSecretHash !== hashHoldSecret(parsed.secret)) return null;
  return hold;
}

async function releaseHoldDocument(hold, session, reason) {
  await ReservationTimeBucket.deleteMany({ reservationId: hold._id }).session(session);
  await ReservationCapacityBucket.deleteMany({ reservationId: hold._id }).session(session);
  await BookingSlotReservation.updateOne(
    { _id: hold._id, status: "held" },
    { $set: { status: "released", releasedAt: new Date(), releaseReason: reason } },
    { session }
  );
}

/** Release a sign-in hold the caller owns. Safe to call twice, and for an expired or unknown token. */
async function releaseSignInHold(token, reason = "Sign-in hold released") {
  const hold = await findOwnedHold(token);
  if (!hold || hold.status !== "held") return { released: false };
  await runReservationTransaction(async (session) => {
    const fresh = await findOwnedHold(token, session);
    if (fresh && fresh.status === "held") await releaseHoldDocument(fresh, session, reason);
  });
  return { released: true };
}

/**
 * Hold a 90-minute visit slot for a customer who is about to sign in.
 * With the token of their current hold: the same slot is extended, a
 * different slot replaces it (the old one is released first).
 * Returns { token, holdExpiresAt, slotStart } or throws SLOT_UNAVAILABLE.
 */
async function createSignInHold({ slotStart, token = null, minutes = SIGN_IN_HOLD_MINUTES, now = new Date() }) {
  const window = reservationWindow(slotStart);
  const holdExpiresAt = new Date(now.getTime() + minutes * 60 * 1000);

  const current = token ? await findOwnedHold(token) : null;
  if (current && current.status === "held" && reservationBlocksAvailability(current, now)) {
    if (new Date(current.slotStart).getTime() === window.slotStart.getTime()) {
      await BookingSlotReservation.updateOne({ _id: current._id, status: "held" }, { $set: { holdExpiresAt } });
      return { token, holdExpiresAt, slotStart: window.slotStart, extended: true };
    }
    await releaseSignInHold(token, "Customer chose another time");
  }

  const options = await findEligibleTechnicians({ slotStart: window.slotStart });
  const selectedId = options.recommended?.id;
  if (!selectedId) throw serviceError("SLOT_UNAVAILABLE", "This time is no longer available");
  const technician = await User.findOne({
    _id: selectedId,
    role: "employee",
    isActive: { $ne: false },
    employeePosition: { $in: ["Fixter", "General Fixter"] },
  }).lean();
  if (!technician) throw serviceError("SLOT_UNAVAILABLE", "No eligible technician is available");
  const availability = await availabilityForTechnician({ technicianId: technician._id, slotStart: window.slotStart });
  if (!availability.available || availability.slot?.totalCapacity <= 0) {
    throw serviceError("SLOT_UNAVAILABLE", availability.reason || "This time is unavailable");
  }

  const company = await companySlotCapacity({ slotStart: window.slotStart });
  const seatArguments = capacityArguments(availability, company);
  const secret = crypto.randomBytes(24).toString("base64url");
  try {
    const reservation = await runReservationTransactionWithRetry(async (session) => {
      await releaseExpiredHolds(session);
      const [created] = await BookingSlotReservation.create(
        [{
          bookingId: new mongoose.Types.ObjectId(),
          technicianId: technician._id,
          slotStart: window.slotStart,
          slotEnd: window.slotEnd,
          timezone: TIMEZONE,
          status: "held",
          holdExpiresAt,
          createdByType: "customer",
          signInHold: true,
          holdSecretHash: hashHoldSecret(secret),
        }],
        { session }
      );
      await createReservationBuckets({ reservation: created, session });
      await createCapacityBuckets({
        reservation: created,
        ...seatArguments,
        session,
      });
      return created;
    }, Math.max(2, Number(seatArguments.capacity || 1) + 1));
    return { token: `${reservation._id}.${secret}`, holdExpiresAt, slotStart: window.slotStart, extended: false };
  } catch (error) {
    if (error?.code === 11000 || ["SLOT_CONFLICT", "TECHNICIAN_UNAVAILABLE"].includes(error?.code)) {
      throw serviceError("SLOT_UNAVAILABLE", "This time is no longer available");
    }
    throw error;
  }
}

/**
 * A membership checkout page expired unpaid: free the hold it was opened with.
 * Only when the hold still belongs to that page - a newer checkout for the
 * same visit re-tags the hold, and the old page's expiry must not free it.
 */
async function releaseCheckoutHold({ holdId, checkoutSessionId, reason = "Membership checkout expired unpaid" }) {
  if (!mongoose.isValidObjectId(holdId) || !checkoutSessionId) return { released: false };
  let released = false;
  await runReservationTransaction(async (session) => {
    const hold = await BookingSlotReservation.findOne({ _id: holdId, signInHold: true, status: "held", checkoutSessionId }).session(session);
    if (!hold) return;
    await releaseHoldDocument(hold, session, reason);
    released = true;
  });
  return { released };
}

/**
 * The booking is about to be made: free the customer's own hold so the
 * booking can take the time. Only a hold for that exact slot is released; a
 * stale token, or a hold for another time, is left to expire on its own.
 */
async function consumeSignInHold(token, slotStart) {
  if (!token) return { released: false };
  const hold = await findOwnedHold(token);
  if (!hold || hold.status !== "held") return { released: false };
  const window = reservationWindow(slotStart);
  if (new Date(hold.slotStart).getTime() !== window.slotStart.getTime()) return { released: false };
  return releaseSignInHold(token, "Used for the customer's booking");
}

async function promoteHeldReservationForBooking({
  bookingId,
  actorUser = null,
  createdByType = "system",
}) {
  if (!mongoose.isValidObjectId(bookingId)) {
    throw serviceError("INVALID_BOOKING", "Booking id is invalid", 400);
  }

  return runReservationTransaction(async (session) => {
    const booking = await Booking.findById(bookingId).session(session);
    if (!booking) throw serviceError("BOOKING_NOT_FOUND", "Booking not found", 404);
    if (isTerminalBookingStatus(booking.status)) {
      throw serviceError("BOOKING_INACTIVE", "Canceled or completed bookings cannot be reserved");
    }

    const reservation = await BookingSlotReservation.findOne({
      bookingId: booking._id,
      status: { $in: ["held", "reserved"] },
    }).session(session);
    if (!reservation) {
      throw serviceError("RESERVATION_NOT_FOUND", "Booking reservation hold was not found", 404);
    }
    if (reservation.status === "reserved") {
      return { booking, reservation };
    }

    const oldValue = `${reservation.slotStart.toISOString()}-${reservation.slotEnd.toISOString()} (held)`;
    reservation.status = "reserved";
    reservation.holdExpiresAt = null;
    await reservation.save({ session });

    await ReservationTimeBucket.updateMany(
      { reservationId: reservation._id },
      { $set: { status: "reserved" }, $unset: { expiresAt: 1 } },
      { session }
    );
    await ReservationCapacityBucket.updateMany(
      { reservationId: reservation._id },
      { $set: { status: "reserved" }, $unset: { expiresAt: 1 } },
      { session }
    );

    await logReservationAction({
      bookingId: booking._id,
      actionType: "reservation_hold_paid",
      summary: "Reservation hold converted after payment",
      actor: historyActor({ actorUser, createdByType }),
      changes: [
        {
          field: "reservation",
          label: "Reservation",
          oldValue,
          newValue: `${reservation.slotStart.toISOString()}-${reservation.slotEnd.toISOString()} (reserved)`,
        },
      ],
      session,
    });

    return { booking, reservation };
  });
}

async function releaseReservationForBooking({
  bookingId,
  reason = "Released",
  actorUser = null,
  createdByType = "system",
  clearAssignment = true,
}) {
  return runReservationTransaction(async (session) => {
    const booking = await Booking.findById(bookingId).session(session);
    if (!booking) {
      throw serviceError("BOOKING_NOT_FOUND", "Booking not found", 404);
    }
    const reservation = await BookingSlotReservation.findOne({
      bookingId: booking._id,
      status: { $in: ACTIVE_RESERVATION_STATUSES },
    }).session(session);
    if (!reservation) {
      throw serviceError(
        "RESERVATION_NOT_FOUND",
        "Active reservation not found",
        404
      );
    }
    const oldDescription = `${booking.assignedFixterName || "Technician"} · ${reservation.slotStart.toISOString()}–${reservation.slotEnd.toISOString()}`;
    await deleteReservationBuckets({
      reservationId: reservation._id,
      session,
    });
    reservation.status = "released";
    reservation.releasedAt = new Date();
    reservation.releaseReason = reason;
    await reservation.save({ session });

    if (clearAssignment) {
      booking.assignedFixterId = null;
      booking.assignedFixterName = "";
      booking.assignedFixterEmail = "";
      booking.assignedFixterPosition = "";
      booking.scheduledStart = null;
      booking.scheduledEnd = null;
      booking.slotReservationId = null;
      booking.assignmentSource = "";
      await booking.save({ session });
    }
    await logReservationAction({
      bookingId: booking._id,
      actionType: "reservation_released",
      summary: "Reservation released",
      actor: historyActor({ actorUser, createdByType }),
      changes: [
        {
          field: "reservation",
          label: "Reservation",
          oldValue: oldDescription,
          newValue: reason,
        },
      ],
      session,
    });
    return { booking, reservation };
  });
}

async function transitionBookingWithReservation({
  bookingId,
  actorUser = null,
  createdByType = "customer",
  reason = "Booking canceled",
  status = "Canceled",
  clearAssignment = true,
  dependencies = {},
}) {
  const BookingModel = dependencies.BookingModel || Booking;
  const ReservationModel =
    dependencies.ReservationModel || BookingSlotReservation;
  const BucketModel = dependencies.BucketModel || ReservationTimeBucket;
  const CapacityBucketModel =
    dependencies.CapacityBucketModel || ReservationCapacityBucket;
  const transactionRunner =
    dependencies.runReservationTransaction || runReservationTransaction;
  const writeBookingChanges =
    dependencies.logBookingChanges || logBookingChanges;
  const writeReservationAction =
    dependencies.logReservationAction || logReservationAction;
  return transactionRunner(async (session) => {
    const booking = await BookingModel.findById(bookingId).session(session);
    if (!booking) {
      throw serviceError("BOOKING_NOT_FOUND", "Booking not found", 404);
    }
    const before = bookingSnapshot(booking);
    const reservation = await ReservationModel.findOne({
      bookingId: booking._id,
      status: { $in: ACTIVE_RESERVATION_STATUSES },
    }).session(session);
    if (reservation) {
      await deleteReservationBuckets({
        reservationId: reservation._id,
        session,
        BucketModel,
        CapacityBucketModel,
      });
      reservation.status = "released";
      reservation.releasedAt = new Date();
      reservation.releaseReason = reason;
      await reservation.save({ session });
    }
    booking.statusHistory = (booking.statusHistory || []).concat({
      status: booking.status,
      date: new Date(),
    });
    booking.status = status;
    if (clearAssignment) {
      booking.assignedFixterId = null;
      booking.assignedFixterName = "";
      booking.assignedFixterEmail = "";
      booking.assignedFixterPosition = "";
      booking.scheduledStart = null;
      booking.scheduledEnd = null;
      booking.slotReservationId = null;
      booking.assignmentSource = "";
    }
    await booking.save({ session });
    const actor = historyActor({ actorUser, createdByType });
    await writeBookingChanges({
      bookingId: booking._id,
      before,
      after: bookingSnapshot(booking),
      actor,
      session,
    });
    if (reservation) {
      await writeReservationAction({
        bookingId: booking._id,
        actionType: "reservation_released",
        summary: "Reservation released",
        actor,
        changes: [{
          field: "reservation",
          label: "Reservation",
          oldValue: `${reservation.slotStart.toISOString()}-${reservation.slotEnd.toISOString()}`,
          newValue: reason,
        }],
        session,
      });
    }
    return { booking, reservation };
  });
}

async function cancelBookingWithReservation(options) {
  return transitionBookingWithReservation({
    ...options,
    status: "Canceled",
    clearAssignment: true,
  });
}

async function moveReservationForBooking({
  bookingId,
  technicianId,
  slotStart = null,
  actorUser = null,
  createdByType = "admin",
  assignmentSource = "admin",
}) {
  const booking = await Booking.findById(bookingId);
  if (!booking) throw serviceError("BOOKING_NOT_FOUND", "Booking not found", 404);
  // A Canceled or Completed booking is never moved or reassigned (checked
  // again inside the transaction, where a racing cancel cannot slip past).
  if (isTerminalBookingStatus(booking.status)) {
    throw serviceError("BOOKING_INACTIVE", "This job was canceled or completed, so it cannot be moved or reassigned.");
  }
  const desiredStart = slotStart || booking.date;
  // A visit is 90 minutes from its start. A Full Day is not, and rebuilding it
  // from reservationWindow() is exactly how Confirm once shrank a paid Full
  // Day to 8:00-9:30 and put the rest of the day back on sale.
  if (isFullDayBooking(booking)) {
    return fullDayService().moveFullDayReservation({
      booking,
      technicianId,
      slotStart: desiredStart,
      actorUser,
      createdByType,
      assignmentSource,
    });
  }
  /*
   * A custom-time visit ("Any time"). A new technician at the same time keeps
   * its custom start and length, with the custom-time conflict check
   * (reassign, a Fixter's "move all jobs", confirm with a technician). A move
   * to another start is a move to an open time ("Available spots"): it
   * becomes a normal 90-minute visit again, by the public rules below.
   */
  if (booking.manualSchedule && new Date(desiredStart).getTime() === new Date(booking.date).getTime()) {
    return moveToCustomTime({
      bookingId: booking._id,
      slotStart: booking.date,
      durationMinutes: booking.manualSchedule.durationMinutes || VISIT_DURATION_MINUTES,
      technicianId,
      actorUser,
      createdByType,
      assignmentSource,
    });
  }
  const window = reservationWindow(desiredStart);
  const technician = await User.findOne({
    _id: technicianId,
    role: "employee",
    isActive: { $ne: false },
    employeePosition: { $in: ["Fixter", "General Fixter"] },
  }).lean();
  if (!technician) {
    throw serviceError(
      "TECHNICIAN_UNAVAILABLE",
      "Technician is invalid or inactive"
    );
  }
  const availability = await availabilityForTechnician({
    technicianId: technician._id,
    slotStart: window.slotStart,
    excludeBookingId: booking._id,
  });
  if (!availability.available) {
    throw serviceError("TECHNICIAN_UNAVAILABLE", availability.reason);
  }
  const moveCompany = await companySlotCapacity({
    slotStart: window.slotStart,
    excludeBookingId: bookingId,
  });

  const previous = await activeReservationForBooking(booking._id);
  if (!previous) {
    return reserveSlotForBooking({
      bookingId,
      technicianId,
      slotStart: desiredStart,
      createdByType,
      actorUser,
      assignmentSource,
      historyAction: "reservation_moved",
    });
  }

  try {
    return await runReservationTransaction(async (session) => {
      await releaseExpiredHolds(session);
      const transactionalBooking = await Booking.findById(bookingId).session(
        session
      );
      const reservation = await activeReservationForBooking(
        bookingId,
        session
      );
      // Review fix 4 (2026-11-13): the status precondition lives inside the
      // move transaction. A customer cancel that landed after the route's
      // freshness check must not be re-reserved, reassigned or announced.
      if (transactionalBooking && isTerminalBookingStatus(transactionalBooking.status)) {
        throw serviceError(
          "BOOKING_INACTIVE",
          "This job was canceled or completed, so it cannot be moved or reassigned."
        );
      }
      if (!transactionalBooking || !reservation) {
        throw serviceError(
          "RESERVATION_NOT_FOUND",
          "Active reservation not found",
          404
        );
      }
      const oldDescription = `${transactionalBooking.assignedFixterName || "Technician"} ·${reservation.slotStart.toISOString()}–${reservation.slotEnd.toISOString()}`;
      const oldBuckets = await ReservationTimeBucket.find({
        reservationId: reservation._id,
      }).session(session);
      const oldCapacityBuckets = await ReservationCapacityBucket.find({
        reservationId: reservation._id,
      }).session(session);
      const desiredDocuments = bucketDocuments({
        technicianId: technician._id,
        reservationId: reservation._id,
        bookingId: transactionalBooking._id,
        slotStart: window.slotStart,
        slotEnd: window.slotEnd,
        status: reservation.status,
        expiresAt: reservation.holdExpiresAt,
      });
      await applyBucketMove({
        oldBuckets,
        desiredDocuments,
        session,
      });

      reservation.technicianId = technician._id;
      reservation.slotStart = window.slotStart;
      reservation.slotEnd = window.slotEnd;
      // Back from a custom time to an open one: a normal 90-minute visit, with its company seat (taken just below).
      const leftCustomTime = reservation.kind === "manual";
      if (leftCustomTime) reservation.kind = "visit";
      if (transactionalBooking.manualSchedule) transactionalBooking.manualSchedule = undefined;
      await applyCapacityBucketMove({
        reservation,
        oldBuckets: oldCapacityBuckets,
        ...capacityArguments(availability, moveCompany, transactionalBooking._id),
        session,
      });
      await reservation.save({ session });
      Object.assign(
        transactionalBooking,
        assignmentFields(technician, reservation, assignmentSource)
      );
      resetBookingReminderEmailStateForDateChange(
        transactionalBooking,
        window.slotStart
      );
      transactionalBooking.date = window.slotStart;
      await transactionalBooking.save({ session });
      await logReservationAction({
        bookingId,
        actionType: "reservation_moved",
        summary: leftCustomTime ? "Moved from a custom time to an open time" : "Reservation moved",
        actor: historyActor({ actorUser, createdByType }),
        changes: [
          {
            field: "reservation",
            label: "Reservation",
            oldValue: oldDescription,
            newValue: `${technician.name} · ${window.slotStart.toISOString()}–${window.slotEnd.toISOString()}`,
          },
        ],
        session,
      });
      return {
        booking: transactionalBooking,
        reservation,
        technician,
      };
    });
  } catch (error) {
    if (error?.code === 11000) {
      throw serviceError(
        "SLOT_CONFLICT",
        "Technician slot was reserved concurrently"
      );
    }
    throw error;
  }
}

async function backfillReservationsForFutureBookings({
  write = false,
  bookingIds = null,
  dependencies = {},
} = {}) {
  const BookingModel = dependencies.BookingModel || Booking;
  const getActiveReservation =
    dependencies.activeReservationForBooking || activeReservationForBooking;
  const getOptions =
    dependencies.findEligibleTechnicians || findEligibleTechnicians;
  const reserve = dependencies.reserveSlotForBooking || reserveSlotForBooking;
  const ensureLocks =
    dependencies.ensureReservationLocks || ensureReservationLocks;
  const now = new Date();
  const bookingQuery = {
    date: { $gte: now },
    ...(Array.isArray(bookingIds) && bookingIds.length
      ? { _id: { $in: bookingIds } }
      : {}),
  };
  const futureBookings = await BookingModel.find(bookingQuery).sort({ date: 1 });
  const bookings = futureBookings.filter(
    (booking) => !isTerminalBookingStatus(booking.status)
  );
  const report = {
    dryRun: !write,
    totalFutureBookings: futureBookings.length,
    terminalBookingsSkipped: futureBookings.length - bookings.length,
    activeFutureBookings: bookings.length,
    alreadyReserved: 0,
    repairedReservationLocks: 0,
    canReserve: 0,
    created: 0,
    noEligibleTechnician: 0,
    conflicts: 0,
    outsideWorkingHours: 0,
    missingFoundation: 0,
    plannedAssignments: [],
    issues: [],
    errors: [],
  };
  for (const booking of bookings) {
    try {
      const existingReservation = await getActiveReservation(booking._id);
      if (existingReservation) {
        report.alreadyReserved += 1;
        if (write) {
          const repair = await ensureLocks(existingReservation._id);
          if (repair?.repaired) report.repairedReservationLocks += 1;
        }
        continue;
      }
      const options = await getOptions({
        slotStart: booking.date,
        includeDiagnostics: true,
      });
      const preferred = booking.assignedFixterId
        ? options.available.find(
            (technician) =>
              String(technician.id) === String(booking.assignedFixterId)
          )
        : null;
      const selected = preferred || options.recommended;
      if (!selected) {
        report.noEligibleTechnician += 1;
        report.issues.push({
          category: "noEligibleTechnician",
          bookingId: String(booking._id),
          slotStart: booking.date,
          assignedFixterId: booking.assignedFixterId
            ? String(booking.assignedFixterId)
            : null,
          techniciansEvaluated: options.evaluatedTechnicians ||
            options.unavailable ||
            [],
        });
        continue;
      }
      report.canReserve += 1;
      report.plannedAssignments.push({
        bookingId: String(booking._id),
        requestedStart: booking.date,
        technicianId: selected.id,
        technicianName: selected.name || "",
        isDefaultFixter: !!selected.isDefaultFixter,
        dayBookingCount: selected.dayBookingCount || 0,
        weekBookingCount: selected.weekBookingCount || 0,
        assignmentReason: preferred
          ? "existing_booking_assignment_is_eligible"
          : selected.isDefaultFixter
            ? "default_fixter_then_workload_ranking"
            : "workload_ranking",
      });
      if (write) {
        await reserve({
          bookingId: booking._id,
          technicianId: selected.id,
          slotStart: booking.date,
          createdByType: "system",
          assignmentSource: "backfill",
          historyAction: "reservation_backfilled",
        });
        report.created += 1;
      }
    } catch (error) {
      let category = null;
      if (error.code === "SHADOW_FOUNDATION_NOT_READY") {
        report.missingFoundation += 1;
        category = "missingFoundation";
      } else if (error.code === "SLOT_CONFLICT") {
        report.conflicts += 1;
        category = "slotConflict";
      } else if (error.code === "TECHNICIAN_UNAVAILABLE") {
        report.outsideWorkingHours += 1;
        category = "outsideWorkingHours";
      } else {
        report.errors.push({
          bookingId: String(booking._id),
          message: error.message,
        });
      }
      if (category) {
        report.issues.push({
          category,
          bookingId: String(booking._id),
          slotStart: booking.date,
          message: error.message,
        });
      }
    }
  }
  return report;
}

function analyzeReservationAudit({ bookings, reservations, now = new Date() }) {
  const bookingById = new Map(bookings.map((booking) => [String(booking._id), booking]));
  const activeReservations = reservations.filter((entry) =>
    reservationBlocksAvailability(entry, now)
  );
  const staleExpiredHolds = reservations
    .filter(
      (entry) =>
        entry.status === "held" &&
        entry.holdExpiresAt &&
        new Date(entry.holdExpiresAt) <= now
    )
    .map((entry) => ({
      reservationId: String(entry._id),
      bookingId: String(entry.bookingId),
      holdExpiresAt: entry.holdExpiresAt,
      actionNeeded: "release",
    }));
  const activeByBooking = new Map();
  for (const reservation of activeReservations) {
    const key = String(reservation.bookingId);
    activeByBooking.set(key, [...(activeByBooking.get(key) || []), reservation]);
  }
  const technicianOverlaps = [];
  const byTechnician = new Map();
  for (const reservation of activeReservations) {
    const key = String(reservation.technicianId);
    byTechnician.set(key, [...(byTechnician.get(key) || []), reservation]);
  }
  for (const [technicianId, entries] of byTechnician) {
    entries.sort((left, right) => new Date(left.slotStart) - new Date(right.slotStart));
    for (let index = 1; index < entries.length; index += 1) {
      if (
        overlaps(
          entries[index - 1].slotStart,
          entries[index - 1].slotEnd,
          entries[index].slotStart,
          entries[index].slotEnd
        )
      ) {
        technicianOverlaps.push({
          technicianId,
          reservationIds: [
            String(entries[index - 1]._id),
            String(entries[index]._id),
          ],
        });
      }
    }
  }
  const assignmentMismatch = activeReservations
    .filter((reservation) => {
      const booking = bookingById.get(String(reservation.bookingId));
      return (
        booking &&
        String(booking.assignedFixterId || "") !==
          String(reservation.technicianId)
      );
    })
    .map((reservation) => String(reservation._id));
  const staleReservations = activeReservations
    .filter((reservation) => {
      const booking = bookingById.get(String(reservation.bookingId));
      return booking && isTerminalBookingStatus(booking.status);
    })
    .map((reservation) => ({
      reservationId: String(reservation._id),
      bookingId: String(reservation.bookingId),
      bookingStatus:
        bookingById.get(String(reservation.bookingId))?.status || "",
      normalizedStatus: normalizeBookingStatus(
        bookingById.get(String(reservation.bookingId))?.status
      ),
      actionNeeded: "release",
    }));
  const missingReservations = bookings
    .filter(
      (booking) =>
        !isTerminalBookingStatus(booking.status) &&
        !(activeByBooking.get(String(booking._id)) || []).length
    )
    .map((booking) => String(booking._id));
  const reservationsWithoutBookings = activeReservations
    // A sign-in hold has no booking yet by design; it expires on its own.
    .filter((reservation) => !reservation.signInHold && !bookingById.has(String(reservation.bookingId)))
    .map((reservation) => String(reservation._id));
  const duplicateActiveReservations = [...activeByBooking.entries()]
    .filter(([, entries]) => entries.length > 1)
    .map(([bookingId, entries]) => ({
      bookingId,
      reservationIds: entries.map((entry) => String(entry._id)),
    }));
  return {
    bookingById,
    activeReservations,
    activeByBooking,
    technicianOverlaps,
    assignmentMismatch,
    staleReservations,
    staleExpiredHolds,
    missingReservations,
    reservationsWithoutBookings,
    duplicateActiveReservations,
    // Compatibility aliases for the original report keys.
    reservationsForCanceledBookings: staleReservations.map(
      (entry) => entry.reservationId
    ),
    futureBookingsWithoutReservations: missingReservations,
    bookingsWithMultipleActiveReservations: duplicateActiveReservations,
  };
}

function analyzeReservationBucketAudit({
  bookings,
  reservations,
  buckets,
  now = new Date(),
}) {
  const bookingById = new Map(
    bookings.map((booking) => [String(booking._id), booking])
  );
  const reservationById = new Map(
    reservations.map((reservation) => [
      String(reservation._id),
      reservation,
    ])
  );
  const bucketsByReservation = new Map();
  for (const bucket of buckets) {
    const key = String(bucket.reservationId);
    bucketsByReservation.set(key, [
      ...(bucketsByReservation.get(key) || []),
      bucket,
    ]);
  }
  const reservationBucketsMissing = [];
  const bucketReservationMismatch = [];
  const staleBuckets = [];
  const bucketWithoutReservation = [];
  const bucketsByTechnicianTime = new Map();
  for (const bucket of buckets) {
    const key = `${bucket.technicianId}:${new Date(
      bucket.bucketStart
    ).toISOString()}`;
    bucketsByTechnicianTime.set(key, [
      ...(bucketsByTechnicianTime.get(key) || []),
      bucket,
    ]);
  }

  for (const reservation of reservations.filter((entry) =>
    ACTIVE_RESERVATION_STATUSES.includes(entry.status)
  )) {
    const expected = new Set(
      spanBucketStarts(reservation).map((value) => value.toISOString())
    );
    const actual = bucketsByReservation.get(String(reservation._id)) || [];
    const actualStarts = new Set(
      actual.map((bucket) => new Date(bucket.bucketStart).toISOString())
    );
    const missing = [...expected].filter((value) => !actualStarts.has(value));
    if (missing.length) {
      reservationBucketsMissing.push({
        reservationId: String(reservation._id),
        missingBucketStarts: missing,
      });
    }
    for (const bucket of actual) {
      if (
        String(bucket.technicianId) !== String(reservation.technicianId) ||
        String(bucket.bookingId) !== String(reservation.bookingId) ||
        !expected.has(new Date(bucket.bucketStart).toISOString())
      ) {
        bucketReservationMismatch.push(String(bucket._id));
      }
    }
  }

  for (const bucket of buckets) {
    const reservation = reservationById.get(String(bucket.reservationId));
    if (!reservation) {
      bucketWithoutReservation.push(String(bucket._id));
      continue;
    }
    const booking = bookingById.get(String(reservation.bookingId));
    const expiredHeld =
      reservation.status === "held" &&
      reservation.holdExpiresAt &&
      new Date(reservation.holdExpiresAt) <= now;
    if (
      reservation.status === "released" ||
      expiredHeld ||
      (booking && isTerminalBookingStatus(booking.status))
    ) {
      staleBuckets.push(String(bucket._id));
    }
  }

  const overlapAnalysis = analyzeReservationAudit({
    bookings,
    reservations,
    now,
  });
  const overlapsNotReflectedInBuckets = overlapAnalysis.technicianOverlaps
    .filter((overlap) => {
      const bucketSets = overlap.reservationIds.map(
        (reservationId) =>
          new Set(
            (bucketsByReservation.get(reservationId) || []).map((bucket) =>
              new Date(bucket.bucketStart).toISOString()
            )
          )
      );
      return ![...bucketSets[0]].some((value) => bucketSets[1].has(value));
    });

  return {
    reservationBucketsMissing,
    bucketWithoutReservation,
    bucketReservationMismatch: Array.from(
      new Set(bucketReservationMismatch)
    ),
    overlapsNotReflectedInBuckets,
    staleBuckets: Array.from(new Set(staleBuckets)),
    duplicateBucketKeys: [...bucketsByTechnicianTime.entries()]
      .filter(([, entries]) => entries.length > 1)
      .map(([key, entries]) => ({
        key,
        bucketIds: entries.map((entry) => String(entry._id)),
      })),
  };
}

function analyzeReservationCapacityBucketAudit({
  bookings,
  reservations,
  buckets,
  now = new Date(),
}) {
  const bookingById = new Map(
    bookings.map((booking) => [String(booking._id), booking])
  );
  const reservationById = new Map(
    reservations.map((reservation) => [
      String(reservation._id),
      reservation,
    ])
  );
  const byReservation = new Map();
  const byKey = new Map();
  for (const bucket of buckets) {
    const reservationId = String(bucket.reservationId);
    byReservation.set(reservationId, [
      ...(byReservation.get(reservationId) || []),
      bucket,
    ]);
    const key = `${new Date(bucket.bucketStart).toISOString()}:${bucket.capacityUnit}`;
    byKey.set(key, [...(byKey.get(key) || []), bucket]);
  }
  const capacityBucketsMissing = [];
  const capacityBucketWithoutReservation = [];
  const capacityBucketReservationMismatch = [];
  const staleCapacityBuckets = [];
  // A custom-time visit (kind "manual") takes no company seat buckets.
  for (const reservation of reservations.filter((entry) =>
    reservationBlocksAvailability(entry, now) && entry.kind !== "manual"
  )) {
    const expected = reservationBucketStarts(
      reservation.slotStart,
      reservation.slotEnd
    );
    const actual = byReservation.get(String(reservation._id)) || [];
    const actualStarts = new Set(
      actual.map((entry) => new Date(entry.bucketStart).toISOString())
    );
    const missing = expected
      .map((entry) => entry.toISOString())
      .filter((entry) => !actualStarts.has(entry));
    if (missing.length) {
      capacityBucketsMissing.push({
        reservationId: String(reservation._id),
        missingBucketStarts: missing,
      });
    }
    for (const bucket of actual) {
      if (
        String(bucket.bookingId) !== String(reservation.bookingId) ||
        !expected.some(
          (entry) =>
            entry.getTime() === new Date(bucket.bucketStart).getTime()
        )
      ) {
        capacityBucketReservationMismatch.push(String(bucket._id));
      }
    }
  }
  for (const bucket of buckets) {
    const reservation = reservationById.get(String(bucket.reservationId));
    if (!reservation) {
      capacityBucketWithoutReservation.push(String(bucket._id));
      continue;
    }
    const booking = bookingById.get(String(reservation.bookingId));
    if (
      !reservationBlocksAvailability(reservation, now) ||
      (booking && isTerminalBookingStatus(booking.status))
    ) {
      staleCapacityBuckets.push(String(bucket._id));
    }
  }
  return {
    capacityBucketsMissing,
    capacityBucketWithoutReservation,
    capacityBucketReservationMismatch: [
      ...new Set(capacityBucketReservationMismatch),
    ],
    staleCapacityBuckets: [...new Set(staleCapacityBuckets)],
    duplicateCapacityBucketKeys: [...byKey.entries()]
      .filter(([, entries]) => entries.length > 1)
      .map(([key, entries]) => ({
        key,
        bucketIds: entries.map((entry) => String(entry._id)),
      })),
  };
}

async function auditReservationConflicts({ dependencies = {} } = {}) {
  const BookingModel = dependencies.BookingModel || Booking;
  const ReservationModel =
    dependencies.ReservationModel || BookingSlotReservation;
  const BucketModel =
    dependencies.BucketModel || ReservationTimeBucket;
  const CapacityBucketModel =
    dependencies.CapacityBucketModel || ReservationCapacityBucket;
  const getOptions =
    dependencies.findEligibleTechnicians || findEligibleTechnicians;
  const getAvailability =
    dependencies.availabilityForTechnician || availabilityForTechnician;
  const now = new Date();
  const [futureBookings, initialReservations, buckets, capacityBuckets] =
    await Promise.all([
    BookingModel.find({
      date: { $gte: now },
    }).lean(),
    ReservationModel.find({
      $or: [
        { status: { $in: ACTIVE_RESERVATION_STATUSES } },
        { slotStart: { $gte: now } },
      ],
    }).lean(),
    BucketModel.find({}).lean(),
    CapacityBucketModel.find({}).lean(),
  ]);
  const bucketReservationIds = Array.from(
    new Set(
      [...buckets, ...capacityBuckets].map((bucket) =>
        String(bucket.reservationId)
      )
    )
  );
  const bucketReservations = bucketReservationIds.length
    ? await ReservationModel.find({
        _id: { $in: bucketReservationIds },
      }).lean()
    : [];
  const reservationMap = new Map();
  for (const reservation of [
    ...initialReservations,
    ...bucketReservations,
  ]) {
    reservationMap.set(String(reservation._id), reservation);
  }
  const reservations = Array.from(reservationMap.values());
  const linkedBookingIds = Array.from(
    new Set(reservations.map((reservation) => String(reservation.bookingId)))
  );
  const linkedBookings = linkedBookingIds.length
    ? await BookingModel.find({ _id: { $in: linkedBookingIds } }).lean()
    : [];
  const completeBookingMap = new Map();
  for (const booking of [...futureBookings, ...linkedBookings]) {
    completeBookingMap.set(String(booking._id), booking);
  }
  const bookings = Array.from(completeBookingMap.values());
  const {
    bookingById,
    activeReservations,
    technicianOverlaps,
    assignmentMismatch,
    staleReservations,
    staleExpiredHolds,
    missingReservations,
    reservationsWithoutBookings,
    duplicateActiveReservations,
  } = analyzeReservationAudit({ bookings, reservations, now });
  const outsideAvailability = [];
  const noEligibleTechnician = [];
  const outsideWorkingHours = [];
  for (const booking of futureBookings.filter(
    (entry) =>
      !isTerminalBookingStatus(entry.status) &&
      missingReservations.includes(String(entry._id))
  )) {
    try {
      const options = await getOptions({ slotStart: booking.date });
      if (!options.available.length) {
        const reasons = options.unavailable.map((entry) =>
          String(entry.reason || "").toLowerCase()
        );
        const outsideSchedule =
          reasons.length > 0 &&
          reasons.every(
            (reason) =>
              reason.includes("outside schedule") ||
              reason.includes("does not fit")
          );
        (outsideSchedule ? outsideWorkingHours : noEligibleTechnician).push(
          String(booking._id)
        );
      }
    } catch (error) {
      if (error.code === "SHADOW_FOUNDATION_NOT_READY") {
        noEligibleTechnician.push(String(booking._id));
      } else {
        outsideWorkingHours.push(String(booking._id));
      }
    }
  }
  for (const reservation of activeReservations) {
    const booking = bookingById.get(String(reservation.bookingId));
    if (!booking) continue;
    // Admin's own time ("Any time", kind "manual") is outside public hours on purpose.
    if (reservation.kind === "manual") continue;
    try {
      const availability = await getAvailability({
        technicianId: reservation.technicianId,
        slotStart: reservation.slotStart,
      });
      if (!availability.available) outsideAvailability.push(String(reservation._id));
    } catch {
      outsideAvailability.push(String(reservation._id));
    }
  }
  const bucketAudit = analyzeReservationBucketAudit({
    bookings,
    reservations,
    buckets,
    now,
  });
  const capacityBucketAudit = analyzeReservationCapacityBucketAudit({
    bookings,
    reservations,
    buckets: capacityBuckets,
    now,
  });
  return {
    generatedAt: new Date(),
    missingReservation: missingReservations,
    duplicateActiveReservations,
    staleReservationForTerminalBooking: staleReservations,
    staleExpiredHolds,
    assignmentMismatch,
    technicianOverlap: technicianOverlaps,
    reservationWithoutBooking: reservationsWithoutBookings,
    reservationOutsideAvailability: outsideAvailability,
    noEligibleTechnician,
    outsideWorkingHours,
    ...bucketAudit,
    ...capacityBucketAudit,
    // Compatibility aliases for existing consumers.
    futureBookingsWithoutReservations: missingReservations,
    reservationsWithoutBookings,
    bookingsWithMultipleActiveReservations: duplicateActiveReservations,
    technicianOverlaps,
    reservationsForCanceledBookings: staleReservations.map(
      (entry) => entry.reservationId
    ),
    reservationsOutsideAvailability: outsideAvailability,
  };
}

module.exports = {
  MANUAL_MAX_MINUTES,
  MANUAL_MIN_MINUTES,
  manualWindow,
  moveToCustomTime,
  spanBucketStarts,
  technicianConflicts,
  ACTIVE_RESERVATION_STATUSES,
  TERMINAL_BOOKING_STATUSES,
  TIMEZONE,
  VISIT_DURATION_MINUTES,
  analyzeReservationAudit,
  analyzeReservationBucketAudit,
  analyzeReservationCapacityBucketAudit,
  applyCapacityBucketMove,
  activeReservationForBooking,
  applyBucketMove,
  assignmentFields,
  assertNoTechnicianOverlap,
  auditReservationConflicts,
  backfillReservationsForFutureBookings,
  blockingReservationFilter,
  bucketDocuments,
  capacityBucketDocuments,
  cancelBookingWithReservation,
  createBookingWithReservation,
  createSignInHold,
  releaseSignInHold,
  releaseCheckoutHold,
  slotSeatsInUse,
  companySlotCapacity,
  consumeSignInHold,
  SIGN_IN_HOLD_MINUTES,
  createCapacityBuckets,
  createReservationBuckets,
  deleteReservationBuckets,
  ensureReservationLocks,
  findEligibleTechnicians,
  isTerminalBookingStatus,
  moveReservationForBooking,
  overlaps,
  planBucketMove,
  promoteHeldReservationForBooking,
  resetBookingReminderEmailStateForDateChange,
  normalizeBookingStatus,
  rankEligibleTechnicians,
  releaseExpiredHolds,
  releaseReservationForBooking,
  reservationBlocksAvailability,
  reservationEngineEnabled,
  reservationBucketStarts,
  reservationWindow,
  reserveSlotForBooking,
  transitionBookingWithReservation,
};
