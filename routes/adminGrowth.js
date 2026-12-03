const express = require("express");
const auth = require("../middleware/auth");
const { requirePermission, PERMISSIONS } = require("../middleware/authorize");
const GrowthAction = require("../models/GrowthAction");
const AdminActivityLogModel = require("../models/AdminActivityLog");
require("../utils/growth/actions");
const engine = require("../utils/growth/actionEngine");
const { buildCommandCenter } = require("../utils/growth/commandCenter");

/**
 * Growth Command Center API.
 *
 * Reading is the Growth permission, its own section, independent of Overview.
 * Deciding is the owner's alone - approving an action sends something to a
 * customer or spends money, and changing a policy decides what will run
 * unattended from then on - so those routes need the owner key, which no
 * employee section grants.
 */
const router = express.Router();

router.use(auth);
router.use((req, res, next) => {
  res.set("Cache-Control", "private, no-store");
  next();
});

const canRead = requirePermission(PERMISSIONS.GROWTH_READ);
const ownerOnly = requirePermission(PERMISSIONS.ADMIN);

function ownerActor(req) {
  const user = req.accessUser || {};
  return { kind: "owner", name: user.name || user.email || "Owner", userId: user._id || null };
}

function fail(res, error, fallback) {
  const status = error?.status || 500;
  if (status >= 500) console.error(fallback, error);
  return res.status(status).json({ message: status >= 500 ? fallback : error.message, ...(status < 500 && error?.code ? { code: error.code } : {}) });
}

router.get("/summary", canRead, async (req, res) => {
  try {
    res.json(await buildCommandCenter());
  } catch (error) {
    fail(res, error, "The Command Center is temporarily unavailable.");
  }
});

router.get("/actions", canRead, async (req, res) => {
  try {
    const filter = {};
    if (req.query.status && GrowthAction.STATUSES.includes(String(req.query.status))) {
      filter.status = String(req.query.status);
    }
    if (req.query.type) filter.type = String(req.query.type).slice(0, 80);
    const limit = Math.min(Number(req.query.limit) || 50, 200);
    const rows = await GrowthAction.find(filter).sort({ createdAt: -1 }).limit(limit).lean();
    res.json({ actions: rows.map(({ payload, ...rest }) => rest) });
  } catch (error) {
    fail(res, error, "Could not load actions.");
  }
});

router.post("/actions/:id/approve", ownerOnly, async (req, res) => {
  try {
    res.json({ action: await engine.approve(req.params.id, ownerActor(req), req.body?.note || "") });
  } catch (error) {
    fail(res, error, "Could not approve that action.");
  }
});

router.post("/actions/:id/reject", ownerOnly, async (req, res) => {
  try {
    res.json({ action: await engine.reject(req.params.id, ownerActor(req), req.body?.note || "") });
  } catch (error) {
    fail(res, error, "Could not reject that action.");
  }
});

router.post("/actions/:id/rollback", ownerOnly, async (req, res) => {
  try {
    res.json({ action: await engine.rollback(req.params.id, ownerActor(req)) });
  } catch (error) {
    fail(res, error, "Could not roll back that action.");
  }
});

router.put("/policies/:type", ownerOnly, async (req, res) => {
  try {
    const mode = String(req.body?.mode || "");
    res.json({ policy: await engine.setPolicyMode(req.params.type, mode, ownerActor(req), req.body?.note || "") });
  } catch (error) {
    if (/Unknown growth mode/.test(error?.message || "")) error.status = 400;
    fail(res, error, "Could not change that policy.");
  }
});

/* ------------------------------------------------------------------ */
/* Agents                                                              */
/* ------------------------------------------------------------------ */

/*
 * The Kingdom agents (King Arthur, Odysseus, Leonidas, Marcus) were retired on
 * 2026-12-03 with their run, chat, pause/guidance, findings and Growth Office
 * routes. Their AgentRun / AgentFinding / Council records are kept as history.
 */

/* ------------------------------------------------------------------ */
/* Email playbooks: agents draft, the owner approves the wording        */
/* ------------------------------------------------------------------ */

const EmailPlaybook = require("../models/EmailPlaybook");
const { templateOf, playbookText } = require("../utils/growth/actions/playbookEmail");
const { checkCopy } = require("../utils/agents/copyRules");
const { SEGMENT_DEFS } = require("../utils/growth/segments");

router.get("/playbooks", canRead, async (req, res) => {
  try {
    const rows = await EmailPlaybook.find({}).sort({ updatedAt: -1 }).limit(50).lean();
    const stats = await GrowthAction.aggregate([
      { $match: { type: "playbook_email" } },
      { $group: { _id: { key: "$payload.playbookKey", status: "$status" }, n: { $sum: 1 } } },
    ]);
    res.json({
      playbooks: rows.map((p) => ({
        ...p,
        id: String(p._id),
        segmentLabel: SEGMENT_DEFS[p.segment]?.label || p.segment,
        copyProblems: checkCopy(playbookText(p)),
        sends: Object.fromEntries(stats.filter((s) => s._id.key === p.key).map((s) => [s._id.status, s.n])),
      })),
    });
  } catch (error) {
    fail(res, error, "Could not load playbooks.");
  }
});

/** The email exactly as a customer would see it, with a sample name. */
router.get("/playbooks/:key/preview", canRead, async (req, res) => {
  try {
    const pb = await EmailPlaybook.findOne({ key: req.params.key }).lean();
    if (!pb) return res.status(404).json({ message: "Not found" });
    const { renderMarketingEmail } = require("../utils/marketing/marketingRenderer");
    const out = renderMarketingEmail(templateOf(pb), { name: "Sam", email: "preview@profixter.com" });
    res.json({ subject: out.subject, html: out.html, text: out.text });
  } catch (error) {
    fail(res, error, "Could not render the preview.");
  }
});

router.post("/playbooks/:key/approve", ownerOnly, async (req, res) => {
  try {
    const pb = await EmailPlaybook.findOne({ key: req.params.key });
    if (!pb) return res.status(404).json({ message: "Not found" });
    if (pb.status === "retired") return res.status(409).json({ message: "This playbook was retired." });
    const problems = checkCopy(playbookText(pb));
    if (problems.length) return res.status(400).json({ message: `Cannot approve: ${problems.join(" ")}` });
    const actor = ownerActor(req);
    pb.status = "approved";
    pb.approvedBy = actor.name;
    pb.approvedAt = new Date();
    pb.approvedVersion = pb.version;
    pb.statusNote = String(req.body?.note || "").slice(0, 300);
    await pb.save();
    await AdminActivityLogModel.create({
      action: "growth_playbook.approved",
      entityType: "email_playbook",
      entityId: pb.key,
      entityName: pb.name,
      actorUserId: actor.userId,
      actorName: actor.name,
      actorRole: "owner",
      details: { version: pb.version, segment: pb.segment },
    });
    res.json({ playbook: pb.toObject() });
  } catch (error) {
    fail(res, error, "Could not approve that playbook.");
  }
});

router.post("/playbooks/:key/retire", ownerOnly, async (req, res) => {
  try {
    const actor = ownerActor(req);
    const pb = await EmailPlaybook.findOneAndUpdate(
      { key: req.params.key },
      { $set: { status: "retired", retiredAt: new Date(), statusNote: String(req.body?.note || "").slice(0, 300) } },
      { new: true }
    ).lean();
    if (!pb) return res.status(404).json({ message: "Not found" });
    await AdminActivityLogModel.create({
      action: "growth_playbook.retired",
      entityType: "email_playbook",
      entityId: pb.key,
      entityName: pb.name,
      actorUserId: actor.userId,
      actorName: actor.name,
      actorRole: "owner",
      details: { version: pb.version },
    });
    res.json({ playbook: pb });
  } catch (error) {
    fail(res, error, "Could not retire that playbook.");
  }
});

/* ------------------------------------------------------------------ */
/* Outreach (postal mail) and conversations                            */
/* ------------------------------------------------------------------ */

const { OutreachRecipient, OutreachWave } = require("../models/Outreach");
const ConversationThread = require("../models/ConversationThread");

router.get("/outreach", canRead, async (req, res) => {
  try {
    const { audienceSummary, waveResults } = require("../utils/outreach/audience");
    const [audience, waves] = await Promise.all([audienceSummary(), OutreachWave.find({}).sort({ createdAt: -1 }).limit(20).lean()]);
    const withResults = [];
    for (const w of waves) withResults.push({ ...w, results: ["exported", "mailed"].includes(w.status) ? await waveResults(w.key) : null });
    res.json({ audience, waves: withResults, costPerPieceCents: Number(process.env.MAIL_COST_PER_PIECE_CENTS) || 95 });
  } catch (error) {
    fail(res, error, "Could not load outreach.");
  }
});

async function waveDecision(req, res, update, allowedFrom, action) {
  const actor = ownerActor(req);
  const w = await OutreachWave.findOneAndUpdate({ key: req.params.key, status: { $in: allowedFrom } }, { $set: update(actor) }, { new: true }).lean();
  if (!w) return res.status(409).json({ message: "That wave is not in a state that allows this." });
  await AdminActivityLogModel.create({ action: `growth_mail_wave.${action}`, entityType: "mail_wave", entityId: w.key, entityName: w.name, actorUserId: actor.userId, actorName: actor.name, actorRole: "owner", details: { size: w.size, estimatedCostCents: w.estimatedCostCents } });
  return res.json({ wave: w });
}

/** Approving a wave approves its SPEND (estimatedCostCents) and its copy. */
router.post("/outreach/waves/:key/approve", ownerOnly, (req, res) =>
  waveDecision(req, res, (a) => ({ status: "approved", approvedBy: a.name, approvedAt: new Date(), statusNote: String(req.body?.note || "").slice(0, 300) }), ["draft"], "approved").catch((e) => fail(res, e, "Could not approve."))
);
router.post("/outreach/waves/:key/cancel", ownerOnly, (req, res) =>
  waveDecision(req, res, () => ({ status: "cancelled", statusNote: String(req.body?.note || "").slice(0, 300) }), ["draft", "approved"], "cancelled").catch((e) => fail(res, e, "Could not cancel."))
);
router.post("/outreach/waves/:key/mailed", ownerOnly, (req, res) =>
  waveDecision(req, res, () => ({ status: "mailed", mailedAt: new Date() }), ["exported"], "mailed").catch((e) => fail(res, e, "Could not update."))
);

/**
 * The mailing file for the print vendor: name, address, and each person's
 * tracked URL (www.profixter.com/m/<wave>-<code>, also used for the QR). Owner
 * only; selects mailable homeowners not mailed in 90 days and marks them.
 */
router.post("/outreach/waves/:key/export", ownerOnly, async (req, res) => {
  try {
    const wave = await OutreachWave.findOne({ key: req.params.key, status: "approved" });
    if (!wave) return res.status(409).json({ message: "Only an approved wave can be exported." });
    const ninety = new Date(Date.now() - 90 * 864e5);
    const people = await OutreachRecipient.find({ eligible: true, zip: { $in: wave.targetZips }, $or: [{ lastMailedAt: null }, { lastMailedAt: { $lt: ninety } }] })
      .sort({ zip: 1 })
      .limit(wave.size)
      .lean();
    const esc = (v) => `"${String(v || "").replace(/"/g, '""')}"`;
    const site = (process.env.MARKETING_SITE_BASE_URL || "https://www.profixter.com").replace(/\/+$/, "");
    const lines = ["first_name,last_name,address1,city,state,zip,personal_url"];
    for (const p of people) lines.push([p.firstName, p.lastName, p.address1, p.city, p.state, p.zip, `${site}/m/${wave.key}-${p.code}`].map(esc).join(","));
    await OutreachRecipient.updateMany({ _id: { $in: people.map((p) => p._id) } }, { $set: { lastMailedAt: new Date() }, $addToSet: { waves: wave.key } });
    wave.status = "exported";
    wave.exportedAt = new Date();
    wave.size = people.length;
    await wave.save();
    const actor = ownerActor(req);
    await AdminActivityLogModel.create({ action: "growth_mail_wave.exported", entityType: "mail_wave", entityId: wave.key, entityName: wave.name, actorUserId: actor.userId, actorName: actor.name, actorRole: "owner", details: { rows: people.length } });
    res.set("Cache-Control", "no-store");
    res.set("Content-Type", "text/csv; charset=utf-8");
    res.set("Content-Disposition", `attachment; filename="profixter-${wave.key}.csv"`);
    res.send(lines.join("\n"));
  } catch (error) {
    fail(res, error, "Could not export that wave.");
  }
});

/** Conversation inbox for the owner: escalations first. */
router.get("/conversations", canRead, async (req, res) => {
  try {
    const rows = await ConversationThread.find({}).sort({ status: 1, lastInboundAt: -1 }).limit(60).lean();
    const order = { escalated: 0, reply_proposed: 1, needs_reply: 2, replied: 3, closed: 4, opted_out: 5 };
    rows.sort((a, b) => (order[a.status] ?? 9) - (order[b.status] ?? 9) || new Date(b.lastInboundAt) - new Date(a.lastInboundAt));
    res.json({
      threads: rows.map((t) => ({
        id: String(t._id),
        status: t.status,
        intent: t.intent,
        summary: t.summary,
        channel: t.channel,
        firstName: t.firstName,
        town: t.town,
        escalationReason: t.escalationReason,
        lastInboundAt: t.lastInboundAt,
        messages: (t.messages || []).slice(-6).map((m) => ({ direction: m.direction, by: m.by, body: String(m.body || "").slice(0, 600), at: m.at })),
      })),
      // read-only history: the GoHighLevel reply agent was retired on 2026-11-12
      enabled: false,
      retired: true,
    });
  } catch (error) {
    fail(res, error, "Could not load conversations.");
  }
});

module.exports = router;
