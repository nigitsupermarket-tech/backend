// Run: npx tsx tests/warehouseBins.test.ts
// Shelf/line rules, bin-aware receipts/transfers/relocations, and stock search filters.
import assert from "node:assert/strict";
import { binCode, cleanBinPart, expandShelf, binIsEmpty } from "../src/lib/binRules";
import { planPoReceipt, planTransfer, planRelocate } from "../src/lib/warehouseEngine";
import { filterBatches, sortBatches, paginate, summarizeByProduct, filterMovements } from "../src/lib/stockSearch";

// ── bin naming ───────────────────────────────────────────────────────────────
assert.equal(binCode("A", "3"), "A-3");
assert.equal(cleanBinPart("  a1 "), "A1");
assert.throws(() => cleanBinPart(""), /required/i);
assert.throws(() => cleanBinPart("A".repeat(13)), /12/);
assert.throws(() => cleanBinPart("A<B"), /letters|numbers/i);
assert.deepEqual(expandShelf("b", 3).map((b) => b.code), ["B-1", "B-2", "B-3"]);
assert.deepEqual(expandShelf("B", ["top", "Mid", "top"]).map((b) => b.code), ["B-TOP", "B-MID"], "dedupes and uppercases");
assert.throws(() => expandShelf("B", 0), /at least one/i);
assert.throws(() => expandShelf("B", 61), /60/);
// a bin can be deleted only when nothing is stored on it
assert.equal(binIsEmpty([{ binId: "b1", qty: 0 }, { binId: "b2", qty: 5 }], "b1"), true);
assert.equal(binIsEmpty([{ binId: "b1", qty: 0.001 }], "b1"), false);
assert.equal(binIsEmpty([], "b1"), true);

// ── receipt into a shelf ─────────────────────────────────────────────────────
const po: any = {
  id: "PO1", poNumber: "PO-1", status: "APPROVED", currency: "NGN", exchangeRate: 1,
  items: [{ productId: "P1", sku: "S1", name: "Foam", unitName: "Pcs", piecesPerUnit: 1, unitQty: 100, unitCost: 10, receivedPieces: 0 }],
  surcharges: [],
};
{
  const r = planPoReceipt(po, [{ itemIndex: 0, pieces: 40, batchNo: "B1", bin: { id: "bin1", shelf: "A", line: "3" } }], { id: "L1", name: "Central" });
  assert.equal(r.batches[0].binId, "bin1");
  assert.equal(r.batches[0].shelf, "A");
  assert.equal(r.batches[0].line, "3");
  assert.equal(r.movements[0].toBin, "A-3");
  const none = planPoReceipt(po, [{ itemIndex: 0, pieces: 40, batchNo: "B1" }], { id: "L1", name: "Central" });
  assert.equal(none.batches[0].binId ?? null, null, "bin is optional");
}

// ── transfers: destination can be a bin ──────────────────────────────────────
const batch: any = { id: "b", productId: "P1", sku: "S1", productName: "Foam", batchNo: "B1", qty: 50, expiryDate: null, costNgn: 12, locationId: "L1", locationName: "Central", binId: "bin1", shelf: "A", line: "3" };
{
  const t = planTransfer(batch, 20, { id: "L2", name: "Annex" }, { id: "bin9", shelf: "C", line: "1", locationId: "L2" });
  assert.equal(t.destination.binId, "bin9");
  assert.equal(t.movement.fromBin, "A-3");
  assert.equal(t.movement.toBin, "C-1");
  assert.throws(() => planTransfer(batch, 20, { id: "L2", name: "Annex" }, { id: "bin9", shelf: "C", line: "1", locationId: "L3" }), /not in/i);
}

// ── relocation inside one location ───────────────────────────────────────────
{
  const r = planRelocate(batch, 20, { id: "bin2", shelf: "B", line: "2", locationId: "L1" });
  assert.equal(r.sourceQty, 30);
  assert.equal(r.sourceStatus, "ACTIVE");
  assert.deepEqual([r.destination.binId, r.destination.shelf, r.destination.line, r.destination.qty], ["bin2", "B", "2", 20]);
  assert.equal(r.movement.type, "BIN_RELOCATION");
  assert.equal(r.movement.fromBin, "A-3");
  assert.equal(r.movement.toBin, "B-2");
  assert.equal(r.movement.qty, 20);
  assert.equal(planRelocate(batch, 50, { id: "bin2", shelf: "B", line: "2", locationId: "L1" }).sourceStatus, "DEPLETED");
  assert.throws(() => planRelocate(batch, 20, { id: "bin1", shelf: "A", line: "3", locationId: "L1" }), /already/i);
  assert.throws(() => planRelocate(batch, 20, { id: "bin2", shelf: "B", line: "2", locationId: "L2" }), /different location|transfer/i);
  assert.throws(() => planRelocate(batch, 51, { id: "bin2", shelf: "B", line: "2", locationId: "L1" }), /only 50/i);
  assert.throws(() => planRelocate(batch, 0, { id: "bin2", shelf: "B", line: "2", locationId: "L1" }), /greater than 0/i);
  // unplaced stock can be put on a shelf
  const unplaced = { ...batch, binId: null, shelf: null, line: null };
  assert.equal(planRelocate(unplaced, 5, { id: "bin2", shelf: "B", line: "2", locationId: "L1" }).movement.fromBin, undefined);
}

// ── stock search ─────────────────────────────────────────────────────────────
const d = (s: string) => new Date(s);
const NOW = d("2026-12-02T00:00:00Z");
const rows: any[] = [
  { id: "1", productId: "P1", sku: "CASGRARE-88310", productName: "CASA GRAZIA RED WINE 75CL", locationId: "L1", locationName: "Central", batchNo: "OPEN-1", expiryDate: d("2026-12-20"), qty: 6, status: "ACTIVE", binId: "bin1", shelf: "A", line: "3", receivedAt: d("2026-01-01") },
  { id: "2", productId: "P1", sku: "CASGRARE-88310", productName: "CASA GRAZIA RED WINE 75CL", locationId: "L1", locationName: "Central", batchNo: "OPEN-2", expiryDate: null, qty: 10, status: "ACTIVE", binId: "bin2", shelf: "B", line: "1", receivedAt: d("2026-02-01") },
  { id: "3", productId: "P2", sku: "S-92269", productName: "SWEET ROASTED ALMOND 45 GR", locationId: "L2", locationName: "Annex", batchNo: "X9", expiryDate: d("2026-11-01"), qty: 94, status: "ACTIVE", binId: null, shelf: null, line: null, receivedAt: d("2026-03-01") },
  { id: "4", productId: "P3", sku: "ZZ", productName: "Damaged item", locationId: "L1", locationName: "Central", batchNo: "D1", expiryDate: null, qty: 2, status: "DAMAGED", binId: "bin1", shelf: "A", line: "3", receivedAt: d("2026-04-01") },
];
const ids = (r: any[]) => r.map((x) => x.id);
assert.deepEqual(ids(filterBatches(rows, { q: "casa grazia" }, NOW)), ["1", "2"]);
assert.deepEqual(ids(filterBatches(rows, { q: "grazia open-2" }, NOW)), ["2"], "every word must match, across name and batch");
assert.deepEqual(ids(filterBatches(rows, { q: "a-3" }, NOW)), ["1", "4"], "searches the shelf-line code");
assert.deepEqual(ids(filterBatches(rows, { q: "88310" }, NOW)), ["1", "2"], "sku");
assert.deepEqual(ids(filterBatches(rows, { locationId: "L2" }, NOW)), ["3"]);
assert.deepEqual(ids(filterBatches(rows, { shelf: "A" }, NOW)), ["1", "4"]);
assert.deepEqual(ids(filterBatches(rows, { shelf: "A", line: "3" }, NOW)), ["1", "4"]);
assert.deepEqual(ids(filterBatches(rows, { binId: "bin2" }, NOW)), ["2"]);
assert.deepEqual(ids(filterBatches(rows, { unplaced: true }, NOW)), ["3"]);
assert.deepEqual(ids(filterBatches(rows, { status: "DAMAGED" }, NOW)), ["4"]);
assert.deepEqual(ids(filterBatches(rows, { expiry: "expired" }, NOW)), ["3"]);
assert.deepEqual(ids(filterBatches(rows, { expiry: "soon", soonDays: 30 }, NOW)), ["1"]);
assert.deepEqual(ids(filterBatches(rows, { expiry: "none" }, NOW)), ["2", "4"]);
assert.deepEqual(ids(filterBatches(rows, { minQty: 10 }, NOW)), ["2", "3"]);
assert.deepEqual(ids(filterBatches(rows, { maxQty: 6 }, NOW)), ["1", "4"]);
assert.deepEqual(ids(filterBatches(rows, { productId: "P2" }, NOW)), ["3"]);
assert.deepEqual(ids(filterBatches(rows, {}, NOW)), ["1", "2", "3", "4"]);

assert.deepEqual(ids(sortBatches(rows, "expiry", "asc")), ["3", "1", "2", "4"], "no expiry last");
assert.deepEqual(ids(sortBatches(rows, "qty", "desc")), ["3", "2", "1", "4"]);
assert.deepEqual(ids(sortBatches(rows, "name", "asc")), ["1", "2", "4", "3"]);
assert.deepEqual(ids(sortBatches(rows, "location", "asc")), ["3", "1", "4", "2"], "location name, then shelf-line (Annex < Central; A-3 < B-1)");

const pg = paginate([1, 2, 3, 4, 5], 2, 2);
assert.deepEqual(pg, { rows: [3, 4], total: 5, page: 2, pages: 3 });
assert.deepEqual(paginate([1, 2], 9, 5).rows, [1, 2], "page past the end clamps");

const sum = summarizeByProduct(rows.filter((r) => r.status === "ACTIVE"));
assert.equal(sum.length, 2);
const p1 = sum.find((s) => s.productId === "P1")!;
assert.equal(p1.qty, 16);
assert.equal(p1.batches, 2);
assert.deepEqual(p1.places, ["Central · A-3", "Central · B-1"]);
assert.equal(p1.earliestExpiry?.toISOString(), d("2026-12-20").toISOString());
assert.deepEqual(sum.find((s) => s.productId === "P2")!.places, ["Annex"]);

// ── movements filter ─────────────────────────────────────────────────────────
const mv: any[] = [
  { id: "m1", type: "PURCHASE_RECEIPT", productName: "Foam", sku: "S1", batchNo: "B1", fromName: "PO-1", toName: "Central", toBin: "A-3", createdAt: d("2026-12-01T10:00:00Z") },
  { id: "m2", type: "INTERNAL_TRANSFER", productName: "Foam", sku: "S1", batchNo: "B1", fromName: "Central", toName: "Annex", fromBin: "A-3", createdAt: d("2026-12-02T10:00:00Z") },
  { id: "m3", type: "BIN_RELOCATION", productName: "Rice", sku: "R1", batchNo: "B2", fromName: "Central", toName: "Central", fromBin: "A-3", toBin: "B-2", createdAt: d("2026-11-20T10:00:00Z") },
];
const mi = (r: any[]) => r.map((x) => x.id);
assert.deepEqual(mi(filterMovements(mv, { q: "foam" })), ["m1", "m2"]);
assert.deepEqual(mi(filterMovements(mv, { type: "BIN_RELOCATION" })), ["m3"]);
assert.deepEqual(mi(filterMovements(mv, { location: "annex" })), ["m2"]);
assert.deepEqual(mi(filterMovements(mv, { bin: "b-2" })), ["m3"]);
assert.deepEqual(mi(filterMovements(mv, { bin: "A-3" })), ["m1", "m2", "m3"], "from or to bin");
assert.deepEqual(mi(filterMovements(mv, { from: "2026-12-01", to: "2026-12-01" })), ["m1"], "whole days, inclusive");
assert.deepEqual(mi(filterMovements(mv, { q: "b2" })), ["m3"], "batch number");

console.log("warehouseBins: all tests passed");
