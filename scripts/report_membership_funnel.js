/**
 * READ-ONLY. The membership funnel for the last 7 and 14 complete New York days
 * (utils/analytics/membershipFunnelReport), printed as plain tables.
 *
 *   MONGO_URI=... node scripts/report_membership_funnel.js [--json]
 *
 * Pseudonymous counts only. Test and staff activity is excluded; unknown
 * attribution is shown as its own row.
 */
const mongoose = require("mongoose");
const { buildMembershipFunnelReport } = require("../utils/analytics/membershipFunnelReport");

function table(rows, cols) {
  const w = cols.map(([k, h]) => Math.max(h.length, ...rows.map((r) => String(r[k] ?? "-").length)));
  const line = (vals) => vals.map((v, i) => String(v ?? "-").padEnd(w[i])).join("  ");
  return [line(cols.map(([, h]) => h)), line(w.map((n) => "-".repeat(n))), ...rows.map((r) => line(cols.map(([k]) => r[k])))].join("\n");
}

(async () => {
  await mongoose.connect(process.env.MONGO_URI, { readPreference: "secondaryPreferred", autoIndex: false });
  const reports = [await buildMembershipFunnelReport({ days: 7 }), await buildMembershipFunnelReport({ days: 14 })];
  if (process.argv.includes("--json")) {
    console.log(JSON.stringify(reports, null, 2));
  } else {
    for (const r of reports) {
      const t = r.totals;
      console.log(`\n=== Membership funnel: last ${r.window.days} days (${r.window.from} to ${r.window.to}, New York) ===`);
      console.log(table(
        [
          { m: "Homepage sessions", v: t.homepageSessions },
          { m: "Homepage visitors (browsers)", v: t.homepageVisitors },
          { m: "Sessions that saw the plans", v: t.plansShown },
          { m: "Sessions that chose a plan", v: t.planSelected },
          { m: "Sessions that tapped a time", v: t.timeChosen },
          { m: "Sessions that finished details", v: t.detailsCompleted },
          { m: "Stripe checkouts started", v: t.checkoutStarted },
          { m: "NEW PAID MEMBERSHIPS", v: t.newPaid },
          { m: "  of which attribution unknown", v: t.newPaidUnattributed },
          { m: "  cross-check: Subscriptions verified new_paid", v: t.subscriptionsNewPaid },
          { m: "First visits booked", v: t.firstVisitConfirmed },
        ],
        [["m", "Metric"], ["v", "Count"]]
      ));
      console.log("\nHomepage cohort (same session, step to step):");
      console.log(table(r.cohort.map((c) => ({ ...c, prev: c.ofPrevious === null ? "" : `${c.ofPrevious}%`, all: c.ofCohort === null ? "" : `${c.ofCohort}%` })), [["label", "Step"], ["sessions", "Sessions"], ["prev", "Of previous"], ["all", "Of cohort"]]));
      const cols = [["key", "Key"], ["homepageSessions", "Home sessions"], ["plansShown", "Saw plans"], ["planSelected", "Chose plan"], ["checkoutStarted", "Checkouts"], ["newPaid", "New paid"]];
      console.log("\nBy source:\n" + table(r.bySource, cols));
      console.log("\nBy device:\n" + table(r.byDevice, cols));
      console.log("\nPlan selections:", JSON.stringify(r.planSelectionsByPlan), " New paid by plan:", JSON.stringify(r.newPaidByPlan));
      console.log("Recoverable errors:", JSON.stringify(r.errors));
      console.log("Other membership payments (not counted):", JSON.stringify(r.otherMembershipPayments), " Test events excluded:", r.excludedTestEvents);
    }
    console.log("\nDefinitions:");
    for (const [k, v] of Object.entries(reports[0].definitions)) console.log(`- ${k}: ${v}`);
    console.log(`- ${reports[0].dataStarts}`);
  }
  await mongoose.disconnect();
})().catch((e) => {
  console.error(String(e?.message || e).replace(/mongodb(\+srv)?:\/\/\S+/g, "[uri]"));
  process.exit(1);
});
