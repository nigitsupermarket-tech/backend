// Run: npx tsx tests/warehousePricing.test.ts
// Admin pricing rules → selling prices from a PO's landed cost.
import assert from "node:assert/strict";
import { validateRule, priceFor, marginPct, pickRuleForProduct, buildProposalLines } from "../src/lib/pricing";

// ── validation ───────────────────────────────────────────────────────────────
assert.equal(validateRule({ name: "Std", method: "MARKUP_PERCENT", value: 25, roundTo: 10 }), null);
assert.match(validateRule({ name: "", method: "MARKUP_PERCENT", value: 25, roundTo: 10 })!, /name/i);
assert.match(validateRule({ name: "x", method: "NOPE" as any, value: 1, roundTo: 10 })!, /method/i);
assert.match(validateRule({ name: "x", method: "MARKUP_PERCENT", value: -1, roundTo: 10 })!, /value/i);
assert.match(validateRule({ name: "x", method: "MARGIN_PERCENT", value: 100, roundTo: 10 })!, /below 100/i);
assert.match(validateRule({ name: "x", method: "FIXED_AMOUNT", value: 0, roundTo: 10 })!, /greater than 0/i);
assert.match(validateRule({ name: "x", method: "MARKUP_PERCENT", value: 10, roundTo: -5 })!, /rounding/i);
assert.equal(validateRule({ name: "x", method: "MARKUP_PERCENT", value: 0, roundTo: 0 }), null, "0% markup and no rounding are fine");

// ── price computation (rounds UP to the step) ────────────────────────────────
assert.equal(priceFor(1000, { name: "a", method: "MARKUP_PERCENT", value: 25, roundTo: 10 }), 1250);
assert.equal(priceFor(1003, { name: "a", method: "MARKUP_PERCENT", value: 25, roundTo: 10 }), 1260, "1253.75 → 1260");
assert.equal(priceFor(1000, { name: "a", method: "MARGIN_PERCENT", value: 20, roundTo: 10 }), 1250, "profit is 20% of the price");
assert.equal(priceFor(1000, { name: "a", method: "FIXED_AMOUNT", value: 300, roundTo: 50 }), 1300);
assert.equal(priceFor(1010, { name: "a", method: "FIXED_AMOUNT", value: 300, roundTo: 50 }), 1350);
assert.equal(priceFor(99.5, { name: "a", method: "MARKUP_PERCENT", value: 10, roundTo: 0 }), 109.45, "no rounding keeps 2dp");
assert.throws(() => priceFor(0, { name: "a", method: "MARKUP_PERCENT", value: 10, roundTo: 10 }), /cost/i);

assert.equal(marginPct(1250, 1000), 20);
assert.equal(marginPct(1000, 1000), 0);
assert.equal(marginPct(0, 1000), 0, "no price → 0, never NaN/Infinity");

// ── which rule applies ───────────────────────────────────────────────────────
const rules = [
  { id: "r1", name: "General", method: "MARKUP_PERCENT" as const, value: 20, roundTo: 10, isDefault: true },
  { id: "r2", name: "Wine", method: "MARGIN_PERCENT" as const, value: 30, roundTo: 50, categoryId: "C-WINE" },
  { id: "r3", name: "Inactive wine", method: "MARKUP_PERCENT" as const, value: 99, roundTo: 10, categoryId: "C-WINE", isActive: false },
];
assert.equal(pickRuleForProduct(rules, "C-WINE")?.id, "r2", "category rule beats the default");
assert.equal(pickRuleForProduct(rules, "C-OTHER")?.id, "r1");
assert.equal(pickRuleForProduct(rules, undefined)?.id, "r1");
assert.equal(pickRuleForProduct(rules.slice(1), "C-OTHER"), undefined, "no default and no category match → none");

// ── proposal lines ───────────────────────────────────────────────────────────
const items = [
  { productId: "P1", sku: "S1", name: "Red wine", landedPerPiece: 1000, categoryId: "C-WINE", currentPrice: 1500 },
  { productId: "P2", sku: "S2", name: "Rice", landedPerPiece: 400, categoryId: "C-FOOD", currentPrice: 0 },
  { productId: "P3", sku: "S3", name: "Cheese", landedPerPiece: 2000, categoryId: "C-FOOD" },
];
const lines = buildProposalLines(items, rules, {
  P3: { method: "FIXED_AMOUNT", value: 500, roundTo: 100 }, // per-item override: ₦500 on top
});
assert.equal(lines.length, 3);
assert.deepEqual([lines[0].ruleName, lines[0].price, lines[0].marginPct], ["Wine", 1450, 31.03], "1000/(1-.3)=1428.57 → 1450");
assert.deepEqual([lines[1].ruleName, lines[1].price], ["General", 480]);
assert.deepEqual([lines[2].ruleName, lines[2].method, lines[2].price, lines[2].ruleId ?? null], ["Custom", "FIXED_AMOUNT", 2500, null]);
assert.equal(lines[0].currentPrice, 1500);
assert.equal(lines[2].currentPrice ?? null, null);
// a per-item override naming a rule uses that rule
const byRule = buildProposalLines(items.slice(1, 2), rules, { P2: { ruleId: "r2" } });
assert.equal(byRule[0].ruleName, "Wine");
assert.equal(byRule[0].price, 600, "400/(0.7)=571.4 → 600");
// no rule anywhere → clear error naming the product
assert.throws(() => buildProposalLines(items.slice(1, 2), rules.slice(1), {}), /Rice.*no pricing rule/i);
assert.throws(() => buildProposalLines([{ ...items[1], landedPerPiece: 0 }], rules, {}), /Rice.*cost/i);
assert.throws(() => buildProposalLines(items.slice(1, 2), rules, { P2: { method: "MARKUP_PERCENT", value: -5 } }), /value/i, "override is validated too");

console.log("warehousePricing: all tests passed");
