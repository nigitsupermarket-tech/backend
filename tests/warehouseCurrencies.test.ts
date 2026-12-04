// Run: npx tsx tests/warehouseCurrencies.test.ts
// Common-currency list, sign handling and the currency seed plan (pure).
import assert from "node:assert/strict";
import fs from "node:fs";
import { CURRENCIES, currencyInfo, symbolFor, cleanSymbol } from "../src/lib/currencies";
import { planCurrencySeed } from "../scripts/seed-warehouse-currencies";

// the list is sane
assert.ok(CURRENCIES.length >= 25);
assert.equal(new Set(CURRENCIES.map((c) => c.code)).size, CURRENCIES.length, "codes are unique");
for (const c of CURRENCIES) {
  assert.match(c.code, /^[A-Z]{3}$/); assert.ok(c.name.length > 2); assert.ok(c.symbol.length >= 1 && [...c.symbol].length <= 6, `${c.code} sign`); assert.ok(c.indicativeNgn > 0);
}
for (const must of ["NGN", "USD", "EUR", "GBP", "CNY", "AED", "ZAR", "GHS", "XOF"]) assert.ok(currencyInfo(must), `${must} is listed`);
assert.equal(currencyInfo("usd")?.symbol, "$");
assert.equal(currencyInfo("NGN")?.indicativeNgn, 1);

// sign lookup: saved wins, then the list, then the code
assert.equal(symbolFor("EUR"), "€");
assert.equal(symbolFor("EUR", "Eur."), "Eur.");
assert.equal(symbolFor("EUR", "  "), "€");
assert.equal(symbolFor("QQQ"), "QQQ");
assert.equal(symbolFor("qqq", null), "QQQ");

// typed sign
assert.deepEqual(cleanSymbol(undefined), { value: null });
assert.deepEqual(cleanSymbol("  "), { value: null });
assert.deepEqual(cleanSymbol(" € "), { value: "€" });
assert.match(cleanSymbol("1234567")!.error!, /at most 6/);

// seed plan
let p = planCurrencySeed([]);
assert.equal(p.create.length, CURRENCIES.length - 1, "everything but NGN is new"); assert.deepEqual(p.skipped, ["NGN"]);
p = planCurrencySeed([{ currency: "USD", symbol: "$", currencyName: "US Dollar" }, { currency: "EUR" }, { currency: "eur", symbol: "€" }]);
assert.ok(!p.create.some((c) => c.code === "USD" || c.code === "EUR"), "currencies that already have a rate never get a second one");
assert.deepEqual(p.fillSign, ["EUR"], "EUR has a sign but no name on any row, so only the missing bit is filled");
assert.ok(p.skipped.includes("USD") && p.skipped.includes("NGN"));
// a currency that exists with no sign is only back-filled
p = planCurrencySeed([{ currency: "GBP" }]);
assert.deepEqual(p.fillSign, ["GBP"]); assert.ok(!p.create.some((c) => c.code === "GBP"));

// the script never edits a rate value or deletes anything
const src = fs.readFileSync("scripts/seed-warehouse-currencies.ts", "utf8");
assert.ok(!src.includes(".delete(") && !src.includes("deleteMany"), "nothing is removed");
assert.ok(!/updateMany\([^)]*rateNgn/.test(src), "existing rates are never rewritten");

// the client copy of the list must match the server's
const client = fs.readFileSync("../warehouse/src/lib/currencies.ts", "utf8");
for (const c of CURRENCIES) assert.ok(client.includes(`code: "${c.code}"`) && client.includes(`symbol: "${c.symbol}"`), `client list has ${c.code}`);
console.log("warehouseCurrencies: all tests passed");
