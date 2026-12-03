const AgentRun = require("../../models/AgentRun");

/**
 * Shared AI budget accounting (what is left of the agent runtime).
 *
 * RETIRED 2026-12-03 (owner decision): the Kingdom agents - King Arthur,
 * Odysseus (visibility), Leonidas (outreach) and Marcus (conversion) - were
 * permanently removed, with their schedules, manual and chat runs, admin
 * controls and the agent loop that called Claude for them. Nothing here calls
 * a model any more.
 *
 * What stays is used by features that are still live: the conversation reply
 * drafter (utils/conversation) and the plain-English explainer
 * (utils/growth/plainExplainer) read the AGENTS_ENABLED switch, the cost of a
 * model call and the shared daily / monthly budget, which is still measured
 * from AgentRun rows (kept as history). AgentRun, AgentFinding, AgentMemory
 * and the Council collections are kept untouched as the audit record.
 */

/* The names of the retired agents: no code path may run them again. */
const RETIRED_AGENTS = Object.freeze(["arthur", "visibility", "outreach", "conversion"]);

const MODEL = "claude-opus-5-5";
// US cents per token, from the published per-million prices ($4 in, $20 out,
// $0.20 cache read, 1.25x input for a 5-minute cache write).
const PRICE = { input: 400 / 1e6, output: 2000 / 1e6, cacheRead: 20 / 1e6, cacheWrite: 500 / 1e6 };
const DEFAULT_DAILY_BUDGET_CENTS = 500;
const WEB_SEARCH_CENTS = 1; // metered into the run budget, which is the hard cap on searching
const DEFAULT_MONTHLY_BUDGET_CENTS = 7500;

function agentsEnabled(env = process.env) {
  return env.AGENTS_ENABLED === "true" && Boolean(env.ANTHROPIC_API_KEY);
}

function dailyBudgetCents(env = process.env) {
  const n = Number(env.AGENTS_DAILY_BUDGET_CENTS);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_DAILY_BUDGET_CENTS;
}

function costOf(usage = {}) {
  return (
    (usage.input_tokens || 0) * PRICE.input +
    (usage.output_tokens || 0) * PRICE.output +
    (usage.cache_read_input_tokens || 0) * PRICE.cacheRead +
    (usage.cache_creation_input_tokens || 0) * PRICE.cacheWrite +
    // server-side web search: $10 per 1,000 searches, on top of the tokens
    (usage.server_tool_use?.web_search_requests || 0) * WEB_SEARCH_CENTS
  );
}

function monthlyBudgetCents(env = process.env) {
  const n = Number(env.AGENTS_MONTHLY_BUDGET_CENTS);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_MONTHLY_BUDGET_CENTS;
}

/** Metered agent spend since the 1st of this month (UTC), in cents. */
async function spentThisMonthCents(now = new Date()) {
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const [row] = await AgentRun.aggregate([
    { $match: { startedAt: { $gte: start } } },
    { $group: { _id: null, cents: { $sum: "$costCents" } } },
  ]);
  return row?.cents || 0;
}

/**
 * Worth one automatic retry: rate limits, overload, server errors and network
 * failures. A 400 (bad request), 401/403 (key, permission) or a refusal is not
 * - retrying would fail the same way and spend money doing it.
 */

async function spentTodayCents(now = new Date()) {
  const start = new Date(now);
  start.setUTCHours(0, 0, 0, 0);
  const [row] = await AgentRun.aggregate([
    { $match: { startedAt: { $gte: start } } },
    { $group: { _id: null, cents: { $sum: "$costCents" } } },
  ]);
  return row?.cents || 0;
}

module.exports = {
  RETIRED_AGENTS,
  MODEL,
  agentsEnabled,
  costOf,
  dailyBudgetCents,
  monthlyBudgetCents,
  spentThisMonthCents,
  spentTodayCents,
};
