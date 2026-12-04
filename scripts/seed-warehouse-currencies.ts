// backend/scripts/seed-warehouse-currencies.ts
// Adds common currencies (with their sign) to the Exchange Rates module so they can be picked on
// suppliers and purchase orders. Run:
//     npm run seed:warehouse:currencies            (add --dry to only list what would be added)
//     npm run seed:warehouse:currencies -- --live  (take today's market rate from the rate service)
//
// The starting rates are ROUGH placeholders (see lib/currencies.ts). Without --live they are saved with
// a note saying so; review them under Exchange Rates before costing real purchase orders, or switch the
// module to API mode and press "Refresh now".
// Idempotent: a currency that already has a rate is never given another rate and its rates are never
// changed — only a missing sign / name is filled in. NGN is the base currency and is skipped.
import { CURRENCIES, CurrencyInfo } from "../src/lib/currencies";
import { fetchExternalRate } from "../src/lib/exchangeRates";

export interface SeedPlan { create: CurrencyInfo[]; fillSign: string[]; skipped: string[] }

/** Decide, from the currencies that already have a rate row, what the seed should do. Pure. */
export function planCurrencySeed(existing: { currency: string; symbol?: string | null; currencyName?: string | null }[], base = "NGN"): SeedPlan {
  const have = new Map<string, { symbol: boolean; name: boolean }>();
  for (const r of existing) {
    const k = r.currency.toUpperCase(); const cur = have.get(k) ?? { symbol: false, name: false };
    have.set(k, { symbol: cur.symbol || !!r.symbol, name: cur.name || !!r.currencyName });
  }
  const plan: SeedPlan = { create: [], fillSign: [], skipped: [] };
  for (const c of CURRENCIES) {
    if (c.code === base) { plan.skipped.push(c.code); continue; }
    const h = have.get(c.code);
    if (!h) plan.create.push(c);
    else if (!h.symbol || !h.name) plan.fillSign.push(c.code);
    else plan.skipped.push(c.code);
  }
  return plan;
}

async function main() {
  const dry = process.argv.includes("--dry");
  const live = process.argv.includes("--live");
  const prisma = (await import("../src/config/database")).default as any;
  const existing = await prisma.exchangeRate.findMany({ select: { currency: true, symbol: true, currencyName: true } });
  const plan = planCurrencySeed(existing);
  let created = 0, liveCount = 0, filled = 0; const failed: string[] = [];

  for (const c of plan.create) {
    let rate = c.indicativeNgn; let source = "MANUAL"; let note = "Seeded starting value (rough). Update before relying on it.";
    if (live) {
      try { rate = Math.round((await fetchExternalRate(c.code, "NGN")) * 10000) / 10000; source = "API"; note = "Fetched when seeding"; liveCount++; }
      catch { failed.push(c.code); }
    }
    if (!dry) {
      await prisma.exchangeRate.create({ data: { currency: c.code, currencyName: c.name, symbol: c.symbol, rateNgn: rate, source, isDefault: true, note } });
    }
    created++;
  }
  for (const code of plan.fillSign) {
    const c = CURRENCIES.find((x) => x.code === code)!;
    if (!dry) {
      await prisma.exchangeRate.updateMany({ where: { currency: code, symbol: null }, data: { symbol: c.symbol } });
      await prisma.exchangeRate.updateMany({ where: { currency: code, currencyName: null }, data: { currencyName: c.name } });
    }
    filled++;
  }
  console.log(`${dry ? "[dry run] Would add" : "Added"} ${created} currencies${live ? ` (${liveCount} with a live rate)` : ""}; ${dry ? "would fill" : "filled"} the sign on ${filled} existing; ${plan.skipped.length} already complete.`);
  if (failed.length) console.log(`Live rate unavailable for ${failed.join(", ")} — the rough starting value was used.`);
  if (!live && created) console.log("The starting rates are rough placeholders. Review them under Exchange Rates, or re-run with --live.");
  await prisma.$disconnect();
}

if (require.main === module) main().catch((e) => { console.error(e); process.exit(1); });
