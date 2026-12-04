import assert from "node:assert/strict";
import { computeLandedCost, suggestPrice, allocate } from "../src/lib/landedCost";

const close = (a: number, b: number, eps = 0.01) => assert.ok(Math.abs(a - b) <= eps, `${a} !~ ${b}`);

// ── allocate(): exact, largest-remainder rounding ──
{
  const r = allocate(100, [1, 1, 1]);
  assert.equal(r.reduce((a, b) => a + b, 0), 100); // 33.34 + 33.33 + 33.33
  assert.deepEqual(r, [33.34, 33.33, 33.33]);
  assert.deepEqual(allocate(0, [1, 2]), [0, 0]);
  assert.deepEqual(allocate(90, [0, 0]), [45, 45]); // all-zero weights → even split
  assert.deepEqual(allocate(10, [3]), [10]);
}

// ── suggestPrice ──
assert.equal(suggestPrice(5260, { markupPct: 30, roundTo: 5 }), 6840); // 6838 → up to 6840
assert.equal(suggestPrice(5000, { marginPct: 20, roundTo: 1 }), 6250); // 5000/(1-.2)
assert.equal(suggestPrice(100, { markupPct: 0, roundTo: 1 }), 100);
assert.throws(() => suggestPrice(100, { marginPct: 100 }));

// ── computeLandedCost ──
const items = [
  { key: "a", pieces: 100, unitCost: 10, piecesPerUnit: 10, weightKg: 1, volumeCbm: 0.01 }, // FOB 1000 → ₦ 1000*rate
  { key: "b", pieces: 100, unitCost: 30, piecesPerUnit: 20, weightKg: 3, volumeCbm: 0.01 }, // FOB 3000
];
// rate 2 → FOB NGN: a=2000, b=6000, total 8000
let r = computeLandedCost({ items, rate: 2, surcharges: [{ name: "Freight", method: "WEIGHT", amountNgn: 400 }] });
assert.equal(r.totals.fobForeign, 4000);
assert.equal(r.totals.fobNgn, 8000);
assert.equal(r.totals.surchargeNgn, 400);
assert.equal(r.totals.landedNgn, 8400);
// weight: a=100kg b=300kg → 100 / 300
assert.equal(r.lines[0].allocatedNgn, 100);
assert.equal(r.lines[1].allocatedNgn, 300);
close(r.lines[0].landedPerPiece, (2000 + 100) / 100); // 21
close(r.lines[1].landedPerPiece, (6000 + 300) / 100); // 63
close(r.lines[0].landedPerUnit, 21 * 10);
close(r.totals.upliftPct, 5); // 400/8000

// multiple methods add up; every method conserves the amount exactly
for (const method of ["WEIGHT", "VALUE", "VOLUME", "PER_UNIT", "PER_PACK", "EQUAL"]) {
  const x = computeLandedCost({ items, rate: 1, surcharges: [{ name: method, method: method as any, amountNgn: 1234.57 }] });
  close(x.lines.reduce((s, l) => s + l.allocatedNgn, 0), 1234.57, 0.001);
}
// PER_PACK: a has 10 packs, b has 5 → 2/3 : 1/3
r = computeLandedCost({ items, rate: 1, surcharges: [{ name: "x", method: "PER_PACK", amountNgn: 300 }] });
assert.equal(r.lines[0].allocatedNgn, 200);
assert.equal(r.lines[1].allocatedNgn, 100);
// WEIGHT with no weights falls back to VALUE instead of NaN
r = computeLandedCost({ items: items.map((i) => ({ ...i, weightKg: undefined })), rate: 1, surcharges: [{ name: "f", method: "WEIGHT", amountNgn: 400 }] });
assert.equal(r.lines[0].allocatedNgn, 100); // value 1000:3000
// pricing + margin on each line
r = computeLandedCost({ items, rate: 2, surcharges: [], pricing: { markupPct: 25, roundTo: 1 } });
close(r.lines[0].suggestedPrice!, 20 * 1.25); // landed 20/piece
close(r.lines[0].marginPct!, 20); // (25-20)/25
close(r.lines[0].markupPct!, 25);
// current price → margin vs that price
r = computeLandedCost({ items: [{ ...items[0], currentPrice: 18 }], rate: 2, surcharges: [] });
assert.ok(r.lines[0].marginPct! < 0); // selling at a loss is visible
// empty/zero edge cases don't NaN
r = computeLandedCost({ items: [{ key: "z", pieces: 0, unitCost: 5, piecesPerUnit: 1 }], rate: 1, surcharges: [{ name: "f", method: "VALUE", amountNgn: 10 }] });
assert.ok(Number.isFinite(r.lines[0].landedPerPiece));
console.log("landedCost: all tests passed");
