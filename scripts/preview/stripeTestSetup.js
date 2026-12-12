#!/usr/bin/env node
/**
 * Create (once, idempotently) the Stripe SANDBOX products and prices the
 * preview needs for `start.js --stripe-test`, and write the config it reads.
 *
 *   node scripts/preview/stripeTestSetup.js --key <sk_test key file> \
 *        --out <config.json> [--webhook-secret <whsec file>]
 *
 * - Refuses anything but a sandbox sk_test_/rk_test_ key (readProviderKey), and
 *   double-checks with Stripe that the key is not livemode before writing.
 * - Amounts come from the code itself (PLAN_CATALOG, One-Time and Full Day
 *   defaults), so the sandbox charges exactly the current prices.
 * - Prices are found by lookup_key (pfx_preview_*), so a rerun reuses them.
 * - Only api.stripe.com is reachable while it runs.
 */
const fs = require("fs");
const path = require("path");

const BACKEND = path.resolve(__dirname, "..", "..");
const safety = require("./safety");

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--key") out.key = path.resolve(argv[++i]);
    else if (a === "--out") out.out = path.resolve(argv[++i]);
    else if (a === "--webhook-secret") out.webhookSecret = path.resolve(argv[++i]);
    else throw new Error(`Unknown option ${a}`);
  }
  if (!out.key || !out.out) throw new Error("usage: --key <file> --out <config.json> [--webhook-secret <file>]");
  return out;
}

/** The catalogue to mirror, read from the same code production runs. */
function catalogue() {
  const { PLAN_CATALOG } = require(path.join(BACKEND, "utils", "subscriptionManagement"));
  const items = [];
  for (const [plan, entry] of Object.entries(PLAN_CATALOG)) {
    for (const cycle of ["monthly", "annual"]) {
      const dollars = Number(entry[cycle]?.amount ?? entry[cycle]?.price ?? entry[cycle]);
      if (!Number.isFinite(dollars) || dollars <= 0) throw new Error(`no ${cycle} amount for ${plan}`);
      items.push({
        env: `STRIPE_PRICE_${plan.toUpperCase()}_${cycle.toUpperCase()}`,
        product: { key: `plan_${plan}`, name: `Profixter ${plan[0].toUpperCase()}${plan.slice(1)} Membership (preview)`, metadata: { profixter_plan: plan } },
        price: { lookup_key: `pfx_preview_${plan}_${cycle}`, unit_amount: Math.round(dollars * 100), recurring: { interval: cycle === "annual" ? "year" : "month" }, metadata: { profixter_plan: plan, billing_cycle: cycle } },
      });
    }
  }
  items.push({
    env: "STRIPE_PRICE_ONE_TIME_HANDYMAN_VISIT",
    product: { key: "one_time", name: "One-Time Handyman Visit (preview)", metadata: { profixter_product: "one_time_visit" } },
    price: { lookup_key: "pfx_preview_one_time_visit", unit_amount: 9900 },
  });
  items.push({
    env: "STRIPE_PRICE_FULL_DAY_VISIT",
    product: { key: "full_day", name: "Full Day Fixter (preview)", metadata: { profixter_product: "full_day_visit" } },
    price: { lookup_key: "pfx_preview_full_day_visit", unit_amount: 49900 },
  });
  return items;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const { key, allowHosts } = safety.readProviderKey(args.key, "stripe-test");
  safety.installNetworkGuard({ log: (l) => console.log(l), allowHosts });
  let webhookSecret = null;
  if (args.webhookSecret) {
    webhookSecret = fs.readFileSync(args.webhookSecret, "utf8").trim();
    if (!/^whsec_[A-Za-z0-9]+$/.test(webhookSecret)) throw new Error("the webhook secret file does not hold a whsec_ secret");
  }

  const Stripe = require(require.resolve("stripe", { paths: [BACKEND] }));
  const stripe = new Stripe(key);

  // Belt and braces: a test key never reports livemode, but check before writing anything.
  const probe = await stripe.products.list({ limit: 1 });
  if (probe.data[0] && probe.data[0].livemode) throw new Error("Stripe reports LIVE mode for this key: refusing");

  // Amounts must equal the published prices; refuse to mirror a catalogue that changed.
  const EXPECTED = {
    STRIPE_PRICE_BASIC_MONTHLY: 14900, STRIPE_PRICE_PLUS_MONTHLY: 24900, STRIPE_PRICE_PREMIUM_MONTHLY: 34900, STRIPE_PRICE_ELITE_MONTHLY: 49900,
    STRIPE_PRICE_BASIC_ANNUAL: 149000, STRIPE_PRICE_PLUS_ANNUAL: 249000, STRIPE_PRICE_PREMIUM_ANNUAL: 349000, STRIPE_PRICE_ELITE_ANNUAL: 499000,
    STRIPE_PRICE_ONE_TIME_HANDYMAN_VISIT: 9900, STRIPE_PRICE_FULL_DAY_VISIT: 49900,
  };
  const items = catalogue();
  for (const it of items) {
    if (EXPECTED[it.env] !== it.price.unit_amount) throw new Error(`${it.env}: catalogue ${it.price.unit_amount} differs from the published ${EXPECTED[it.env]}`);
  }

  const products = new Map();
  async function productFor(spec) {
    if (products.has(spec.key)) return products.get(spec.key);
    const found = await stripe.products.search({ query: `metadata['pfx_preview_key']:'${spec.key}'` }).catch(() => ({ data: [] }));
    const product = found.data.find((p) => p.active) || (await stripe.products.create({ name: spec.name, metadata: { ...spec.metadata, pfx_preview_key: spec.key } }));
    products.set(spec.key, product.id);
    return product.id;
  }

  const env = {};
  for (const it of items) {
    const existing = await stripe.prices.list({ lookup_keys: [it.price.lookup_key], active: true, limit: 1 });
    let price = existing.data[0];
    if (price && price.unit_amount !== it.price.unit_amount) throw new Error(`${it.price.lookup_key} exists with a different amount: fix it in the sandbox first`);
    if (!price) {
      price = await stripe.prices.create({ currency: "usd", product: await productFor(it.product), ...it.price });
      console.log(`created ${it.price.lookup_key} ${price.id} $${(it.price.unit_amount / 100).toFixed(2)}`);
    } else {
      console.log(`reused  ${it.price.lookup_key} ${price.id} $${(price.unit_amount / 100).toFixed(2)}`);
    }
    env[it.env] = price.id;
  }
  for (const plan of ["basic", "plus", "premium", "elite"]) {
    env[`STRIPE_PRODUCT_GIFT_${plan.toUpperCase()}`] = await productFor({ key: `gift_${plan}`, name: `Gift ${plan[0].toUpperCase()}${plan.slice(1)} Membership (preview)`, metadata: { profixter_gift_plan: plan } });
  }

  const config = { mode: "test", createdAt: new Date().toISOString(), webhookSecret, env };
  fs.mkdirSync(path.dirname(args.out), { recursive: true });
  fs.writeFileSync(args.out, JSON.stringify(config, null, 2));
  console.log(`wrote ${args.out} (${Object.keys(env).length} ids${webhookSecret ? ", webhook secret" : ""})`);
}

if (require.main === module) {
  main().catch((error) => {
    console.error(`stripeTestSetup: ${error.message}`);
    process.exit(1);
  });
}

module.exports = { catalogue };
