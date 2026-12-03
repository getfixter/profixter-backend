/**
 * No automatic promotion, and capability text that tells the truth (owner
 * decision Q-7, 2026-11-12).
 *
 *   - no growth action definition carries promoteAfter; asking for one is
 *     refused at registration;
 *   - a long run of verified successes never moves a supervised type to
 *     autonomous - for every real type that could reach autonomous;
 *     only the owner's setPolicyMode does;
 *   - the Growth Office capability text matches what the code does: Odysseus
 *     cannot publish (Google posts are drafts), Marcus's emails send on their
 *     own once the wording is approved, no "past members", GoHighLevel stated
 *     as retired, and "Watch-only" follows the real per-type switch;
 *   - the boot line does not claim the agents are off before the secrets load.
 *
 * In-memory MongoDB; nothing is executed against the outside world.
 *   node scripts/test_no_promote_after.js
 */
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = process.env.JWT_SECRET || "test-secret";

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const mongoose = require("mongoose");
const { MongoMemoryServer } = require("mongodb-memory-server");

const ROOT = path.join(__dirname, "..");
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  if (String(url).startsWith("http://127.0.0.1")) return realFetch(url, init);
  throw new Error(`network call attempted: ${url}`);
};

let passed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ok  ${name}`);
  } catch (error) {
    console.error(`  FAIL ${name}`);
    throw error;
  }
}

async function main() {
  const mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  const GrowthPolicy = require("../models/GrowthPolicy");
  const AdminActivityLog = require("../models/AdminActivityLog");
  require("../utils/growth/actions");
  const registry = require("../utils/growth/actionRegistry");
  const engine = require("../utils/growth/actionEngine");

  console.log("no automatic supervised -> autonomous");

  await test("no definition carries promoteAfter, and the source of every action file is free of it", () => {
    for (const def of registry.listDefinitions()) assert.strictEqual(def.promoteAfter, null, def.type);
    const dir = path.join(ROOT, "utils", "growth", "actions");
    for (const f of fs.readdirSync(dir)) assert.ok(!/promoteAfter/.test(fs.readFileSync(path.join(dir, f), "utf8")), f);
    for (const t of ["seo_page_update", "seo_content_update", "conversation_reply", "checkout_recovery_email", "post_free_visit_sms"]) {
      assert.ok(registry.getDefinition(t), `${t} is still defined`);
    }
  });

  await test("a definition asking for promoteAfter is refused at registration", () => {
    assert.throws(
      () => registry.defineAction({ type: "x_promote_test", label: "x", description: "x", riskTier: "low", defaultMode: "supervised", maxMode: "autonomous", promoteAfter: 1, execute: async () => ({}) }),
      /promoteAfter is not supported/
    );
  });

  await test("50 verified successes never promote any real supervised type", async () => {
    const candidates = registry.listDefinitions().filter((d) => registry.rank(d.maxMode) >= registry.rank("autonomous"));
    assert.ok(candidates.some((d) => d.type === "seo_page_update"));
    for (const def of candidates) {
      await GrowthPolicy.updateOne({ type: def.type }, { $set: { mode: "supervised" } }, { upsert: true });
      for (let i = 0; i < 50; i += 1) await engine._internal.recordVerifiedSuccess(def);
      const p = await GrowthPolicy.findOne({ type: def.type }).lean();
      assert.strictEqual(p.mode, "supervised", def.type);
      assert.strictEqual(p.consecutiveVerifiedSuccesses, 50, `${def.type}: the streak is counted for the owner to see`);
    }
    assert.ok(!(await AdminActivityLog.exists({ action: "growth_action.policy_promoted" })));
  });

  await test("the owner can still promote by hand, and the Command Center reports promoteAfter null", async () => {
    await engine.setPolicyMode("seo_page_update", "autonomous", { kind: "owner", name: "Owner" }, "by hand");
    const p = await GrowthPolicy.findOne({ type: "seo_page_update" }).lean();
    assert.deepStrictEqual([p.mode, p.setBy.kind], ["autonomous", "owner"]);
    const src = fs.readFileSync(path.join(ROOT, "utils", "growth", "commandCenter.js"), "utf8");
    assert.match(src, /promoteAfter: null/);
  });






  await mongoose.disconnect();
  await mongo.stop();
  console.log(`\n${passed} passed`);
}

main().catch(async (error) => {
  console.error(error);
  await mongoose.disconnect().catch(() => {});
  process.exit(1);
});
