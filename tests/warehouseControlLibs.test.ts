// Run: npx tsx tests/warehouseControlLibs.test.ts
import assert from "node:assert/strict";
import { claimable, STALE_PROCESSING_MS, selfDecisionBlocked, isApplied, isOpen } from "../src/lib/approvalState";
import { duplicateDelivery, pendingPieces, outstanding, assertWithinAvailable, discrepancy, normRef } from "../src/lib/grn";
import { linesToCount, lineVariance, summarize, redactForCounter, uncounted, adjustmentsFor, missingExplanations, inScope } from "../src/lib/stocktake";
import { evidenceRule, reasonOk, planReversal, isAdjustmentType, DEFAULT_HIGH_VALUE_NGN } from "../src/lib/ledger";
import { allowedLocations, mayUse } from "../src/lib/locationAccess";
import { buildAlerts, employeeActivity, alertConfig } from "../src/lib/lossAlerts";
import { reconcile } from "../src/lib/reconcile";
import { policyFor, needsApproval, canApproveAction } from "../src/lib/warehousePolicy";

const throws = (fn: () => any, re: RegExp) => assert.throws(fn, re);
const now = new Date("2026-12-03T10:00:00Z");

// ── approval state machine ───────────────────────────────────────────────────
assert.equal(claimable({ status: "PENDING" }).ok, true);
assert.deepEqual([claimable({ status: "FAILED" }).ok, claimable({ status: "FAILED" }).resume], [true, true]);
assert.equal(claimable({ status: "PROCESSING", processingAt: new Date(now.getTime() - 1000) }, now).ok, false, "fresh PROCESSING is someone else's");
assert.deepEqual([claimable({ status: "PROCESSING", processingAt: new Date(now.getTime() - STALE_PROCESSING_MS - 1) }, now).ok, claimable({ status: "PROCESSING", processingAt: new Date(now.getTime() - STALE_PROCESSING_MS - 1) }, now).resume], [true, true], "a crashed worker's claim is recoverable");
assert.equal(claimable({ status: "APPLIED" }).ok, false);
assert.equal(claimable({ status: "APPROVED" }).ok, false, "old rows count as applied");
assert.equal(claimable({ status: "REJECTED" }).ok, false);
assert.ok(isApplied("APPROVED") && isApplied("APPLIED") && !isApplied("PENDING"));
assert.ok(isOpen("FAILED") && isOpen("PROCESSING") && !isOpen("REJECTED"));
assert.equal(selfDecisionBlocked("u1", "MANAGER", "u1"), true);
assert.equal(selfDecisionBlocked("u1", "ADMIN", "u1"), false, "the owner may approve their own");
assert.equal(selfDecisionBlocked("u2", "MANAGER", "u1"), false);

// ── GRN rules ────────────────────────────────────────────────────────────────
assert.equal(normRef("  dn  123 "), "DN 123");
const g = (id: string, status: string, ref: string | null, lines: any[]) => ({ id, poId: "PO", status, deliveryRef: ref, lines });
const grns = [g("1", "PENDING", "dn-1", [{ itemIndex: 0, pieces: 30 }]), g("2", "VERIFIED", "DN-2", [{ itemIndex: 0, pieces: 20 }]), g("3", "REJECTED", "DN-3", [{ itemIndex: 0, pieces: 99 }]), g("4", "RECEIVED", "DN-4", [{ itemIndex: 0, pieces: 10 }])];
assert.equal(duplicateDelivery(grns, "PO", "DN-1")?.id, "1", "same note, case-insensitive");
assert.equal(duplicateDelivery(grns, "PO", "DN-3"), undefined, "a rejected delivery's note may be reused");
assert.equal(duplicateDelivery(grns, "PO", ""), undefined);
assert.equal(duplicateDelivery(grns, "OTHER", "DN-1"), undefined);
assert.equal(duplicateDelivery(grns, "PO", "DN-1", "1"), undefined, "ignore itself");
assert.deepEqual(pendingPieces(grns, "PO"), { 0: 50 }, "only PENDING/VERIFIED count; received ones are already in receivedPieces");
assert.deepEqual(pendingPieces(grns, "PO", "1"), { 0: 20 });
const po = { items: [{ name: "Foam", unitQty: 10, piecesPerUnit: 10, receivedPieces: 10 }] }; // ordered 100, got 10
const o = outstanding(po, { 0: 50 })[0];
assert.deepEqual([o.ordered, o.received, o.pending, o.outstanding, o.available], [100, 10, 50, 90, 40]);
assertWithinAvailable(po, [{ itemIndex: 0, pieces: 40 }], { 0: 50 });
throws(() => assertWithinAvailable(po, [{ itemIndex: 0, pieces: 41 }], { 0: 50 }), /exceeds the 40 still free.*already waiting/);
throws(() => assertWithinAvailable(po, [{ itemIndex: 5, pieces: 1 }], {}), /does not exist/);
throws(() => assertWithinAvailable(po, [{ itemIndex: 0, pieces: 30 }, { itemIndex: 0, pieces: 30 }], { 0: 50 }), /exceeds/, "two lines on one item add up");
assert.equal(discrepancy([{ itemIndex: 0, pieces: 30 }], [{ itemIndex: 0, pieces: 25 }]), 5);

// ── stocktake rules ──────────────────────────────────────────────────────────
const bs = [
  { id: "b1", productId: "p1", sku: "S1", productName: "Foam", batchNo: "B1", locationId: "L1", qty: 10, binId: "bin1" },
  { id: "b2", productId: "p2", sku: "S2", productName: "Cheese", batchNo: "B2", locationId: "L1", qty: 5, binId: "bin2" },
  { id: "b3", productId: "p1", sku: "S1", productName: "Foam", batchNo: "B3", locationId: "L2", qty: 7 },
  { id: "b4", productId: "p3", sku: "S3", productName: "Empty", batchNo: "B4", locationId: "L1", qty: 0 },
];
assert.equal(linesToCount(bs, { locationId: "L1" }).length, 2, "location scope, zero stock skipped");
assert.deepEqual(linesToCount(bs, { locationId: "L1", binIds: ["bin2"] }).map((l) => l.batchId), ["b2"], "shelf scope");
assert.deepEqual(linesToCount(bs, { locationId: "L1", productIds: ["p1"] }).map((l) => l.batchId), ["b1"], "product scope");
assert.equal(inScope({ locationId: "L1", productIds: ["p1"] }, { locationId: "L1", productId: "p1" }), true);
assert.equal(inScope({ locationId: "L1", productIds: ["p1"] }, { locationId: "L1", productId: "p2" }), false);
assert.equal(lineVariance({ expectedQty: 10, countedQty: null, batchId: "b1" }).kind, "UNCOUNTED");
assert.equal(lineVariance({ expectedQty: 10, countedQty: 10, batchId: "b1" }).kind, "MATCH");
assert.deepEqual([lineVariance({ expectedQty: 10, countedQty: 7, batchId: "b1" }).kind, lineVariance({ expectedQty: 10, countedQty: 7, batchId: "b1" }).variance], ["SHORT", -3]);
assert.equal(lineVariance({ expectedQty: 10, countedQty: 0, batchId: "b1" }).kind, "MISSING");
assert.equal(lineVariance({ expectedQty: 10, countedQty: 12, batchId: "b1" }).kind, "EXCESS");
assert.equal(lineVariance({ expectedQty: 0, countedQty: 4, batchId: null, unexpected: true }).kind, "UNEXPECTED");
// stock moved during the count: 10 expected at start, 6 left by dispatches, counted 6 → no real variance
const mid = lineVariance({ expectedQty: 10, countedQty: 6, batchId: "b1" }, 6);
assert.deepEqual([mid.kind, mid.variance, mid.movedDuringCount], ["MATCH", 0, -4], "variance is against the live balance, drift is shown");
const sm = summarize([{ expectedQty: 10, countedQty: 7, batchId: "b1" }, { expectedQty: 5, countedQty: 5, batchId: "b2" }, { expectedQty: 3, countedQty: null, batchId: "b3" }, { expectedQty: 0, countedQty: 2, unexpected: true, batchId: null }], { b1: 10, b2: 5, b3: 3 });
assert.deepEqual([sm.counted, sm.uncounted, sm.matched, sm.short, sm.unexpected, sm.shortPieces, sm.excessPieces, sm.netVariance], [3, 1, 1, 1, 1, 3, 2, -1]);
assert.equal("expectedQty" in redactForCounter({ id: "x", expectedQty: 5 }, true), false, "blind count hides the system quantity");
assert.equal((redactForCounter({ id: "x", expectedQty: 5 }, false) as any).expectedQty, 5);
assert.equal(uncounted([{ expectedQty: 1, countedQty: 0 }, { expectedQty: 1, countedQty: null }]), 1, "0 is a count; null is not");
const adj = adjustmentsFor([
  { id: "l1", batchId: "b1", productId: "p1", productName: "Foam", sku: "S1", batchNo: "B1", locationId: "L1", expectedQty: 10, countedQty: 8, explanation: "Spilled" },
  { id: "l2", batchId: "b2", productId: "p2", productName: "Cheese", sku: "S2", batchNo: "B2", locationId: "L1", expectedQty: 5, countedQty: 5 },
  { id: "l3", batchId: null, productId: "p9", productName: "Found", sku: "S9", batchNo: "X", locationId: "L1", expectedQty: 0, countedQty: 3, unexpected: true },
], { b1: 10, b2: 5 });
assert.deepEqual(adj.map((a) => [a.lineId, a.delta]), [["l1", -2], ["l3", 3]], "matches are left alone; nothing overwrites silently");
assert.deepEqual(missingExplanations(adj).map((a) => a.lineId), ["l3"]);

// ── adjustments & evidence ───────────────────────────────────────────────────
for (const t of ["ADJUSTMENT", "DAMAGE_WRITEOFF", "EXPIRY_WRITEOFF", "STOCKTAKE_VARIANCE", "OPENING_BALANCE_CORRECTION", "OTHER_AUTHORIZED_ADJUSTMENT"]) assert.ok(isAdjustmentType(t), t);
assert.equal(isAdjustmentType("STORE_DISPATCH"), false);
assert.equal(evidenceRule({ type: "ADJUSTMENT", delta: -1, valueNgn: 500, evidenceCount: 0 }).problems.length, 0, "nothing configured → no evidence demanded for small ones");
assert.equal(evidenceRule({ type: "DAMAGE_WRITEOFF", delta: -1, valueNgn: 500, evidenceCount: 0 }, { evidenceRequired: ["DAMAGE_WRITEOFF"] }).problems.length, 1);
assert.equal(evidenceRule({ type: "DAMAGE_WRITEOFF", delta: -1, valueNgn: 500, evidenceCount: 1 }, { evidenceRequired: ["DAMAGE_WRITEOFF"] }).problems.length, 0);
const big = evidenceRule({ type: "ADJUSTMENT", delta: -100, valueNgn: DEFAULT_HIGH_VALUE_NGN, evidenceCount: 0 });
assert.ok(big.high && big.problems.length === 2, "high-value: evidence AND an explicit confirmation");
assert.equal(evidenceRule({ type: "ADJUSTMENT", delta: -100, valueNgn: 150_000, evidenceCount: 1, confirmed: true }).problems.length, 0);
assert.equal(evidenceRule({ type: "ADJUSTMENT", delta: 100, valueNgn: 900_000, evidenceCount: 0 }).high, false, "adding stock is not a loss");
assert.equal(evidenceRule({ type: "ADJUSTMENT", delta: -1, valueNgn: 60_000, evidenceCount: 0 }, { highValueWriteoffNgn: 50_000 }).high, true, "owner can lower the limit");
assert.equal(reasonOk("DAMAGE_WRITEOFF", "broke", false), false);
assert.equal(reasonOk("DAMAGE_WRITEOFF", "fell off the pallet", false), true);
assert.equal(reasonOk("ADJUSTMENT", "typo", false), true);

// ── reversal ─────────────────────────────────────────────────────────────────
const mvOpen = { id: "m1", movementNo: "OPN-1", type: "OPENING_BALANCE", batchId: "b1", qty: 10, productId: "p1", sku: "S1", productName: "Foam" };
assert.equal(planReversal(mvOpen, undefined, { id: "b1", qty: 10 }, "Imported twice by mistake").delta, -10);
throws(() => planReversal(mvOpen, undefined, { id: "b1", qty: 4 }, "Imported twice by mistake"), /only 4 left/);
throws(() => planReversal(mvOpen, { ...mvOpen, id: "m2", movementNo: "REV-1" }, { id: "b1", qty: 10 }, "again please"), /already reversed by REV-1/);
throws(() => planReversal({ ...mvOpen, type: "REVERSAL" }, undefined, { id: "b1", qty: 10 }, "undo the undo"), /cannot itself be reversed/);
throws(() => planReversal({ ...mvOpen, type: "STORE_DISPATCH" }, undefined, { id: "b1", qty: 10 }, "oops sent"), /returns process/);
throws(() => planReversal(mvOpen, undefined, { id: "b1", qty: 10 }, "x"), /reason is required/);
throws(() => planReversal(mvOpen, undefined, null, "batch gone anyway"), /no longer exists/);
assert.equal(planReversal({ ...mvOpen, type: "DAMAGE_WRITEOFF", qty: -3 }, undefined, { id: "b1", qty: 1 }, "was not damaged").delta, 3, "reversing a write-off puts stock back");

// ── location access ──────────────────────────────────────────────────────────
const locs = ["L1", "L2"];
assert.equal(allowedLocations({ role: "ADMIN" }, { locationAccess: true }, locs), null);
assert.equal(allowedLocations({ role: "WAREHOUSE", warehouseLocationIds: [] }, { locationAccess: false }, locs), null, "switch off → nothing to set up");
assert.equal(allowedLocations({ role: "WAREHOUSE", warehouseLocationIds: [] }, { locationAccess: true }, ["L1"]), null, "single warehouse works without setup");
assert.deepEqual(allowedLocations({ role: "WAREHOUSE", warehouseLocationIds: ["L1"] }, { locationAccess: true }, locs), ["L1"]);
assert.deepEqual(allowedLocations({ role: "STAFF", warehouseLocationIds: [] }, { locationAccess: true }, locs), [], "unassigned staff reach nothing");
assert.equal(allowedLocations({ role: "MANAGER", warehouseLocationIds: [] }, { locationAccess: true }, locs), null, "unassigned manager supervises everywhere");
assert.deepEqual(allowedLocations({ role: "MANAGER", warehouseLocationIds: ["L2"] }, { locationAccess: true }, locs), ["L2"]);
assert.equal(mayUse(["L1"], "L2"), false); assert.equal(mayUse(null, "L2"), true); assert.equal(mayUse([], "L1"), false);

// ── alerts ───────────────────────────────────────────────────────────────────
const day = (n: number, h = 10) => new Date(Date.UTC(2026, 11, 3 - n, h - 1)); // h local (UTC+1)
const mvs = (type: string, n: number, extra: any = {}) => Array.from({ length: n }, (_, i) => ({ id: `${type}${i}${extra.productId ?? ""}`, movementNo: `${type}-${i}`, type, productId: "p1", productName: "Foam", qty: -2, performedBy: "u1", performedByName: "Ada", createdAt: day(i % 5), batchId: "b1", fromName: "Central", ...extra }));
const kinds = (a: any[]) => a.map((x) => x.kind);
let al = buildAlerts({ movements: [...mvs("ADJUSTMENT", 3), ...mvs("DAMAGE_WRITEOFF", 3)], approvals: [], grns: [] }, null, now);
assert.ok(kinds(al).includes("REPEATED_ADJUSTMENTS") && kinds(al).includes("FREQUENT_DAMAGE_WRITEOFF") && kinds(al).includes("FREQUENT_DAMAGE_WRITEOFF_BY_PERSON"));
assert.equal(buildAlerts({ movements: mvs("ADJUSTMENT", 2), approvals: [], grns: [] }, null, now).length, 0, "below threshold: quiet");
assert.ok(kinds(buildAlerts({ movements: mvs("EXPIRY_WRITEOFF", 3), approvals: [], grns: [] }, null, now)).includes("FREQUENT_EXPIRY_WRITEOFF"));
assert.ok(kinds(buildAlerts({ movements: mvs("STOCKTAKE_VARIANCE", 3), approvals: [], grns: [] }, null, now)).includes("REPEATED_SHORTAGES"));
assert.ok(kinds(buildAlerts({ movements: mvs("INTERNAL_TRANSFER", 8, { createdAt: day(1) }), approvals: [], grns: [] }, null, now)).includes("TRANSFER_BURST"));
assert.ok(kinds(buildAlerts({ movements: mvs("INTERNAL_TRANSFER", 3, { fromName: "A", toName: "B", createdAt: day(1) }), approvals: [], grns: [] }, null, now)).includes("TRANSFER_BACK_AND_FORTH"));
assert.ok(kinds(buildAlerts({ movements: mvs("INTERNAL_TRANSFER", 1, { createdAt: day(1, 23) }), approvals: [], grns: [] }, null, now)).includes("OFF_HOURS_ACTIVITY"), "11pm local");
assert.equal(kinds(buildAlerts({ movements: mvs("INTERNAL_TRANSFER", 1, { createdAt: day(1, 12) }), approvals: [], grns: [] }, null, now)).includes("OFF_HOURS_ACTIVITY"), false, "midday is normal");
const rej = Array.from({ length: 3 }, (_, i) => ({ id: `a${i}`, action: "ADJUSTMENT", status: "REJECTED", requestedBy: "u2", requestedByName: "Bola", createdAt: day(i) }));
assert.ok(kinds(buildAlerts({ movements: [], approvals: rej, grns: [] }, null, now)).includes("REPEATED_REJECTIONS"));
assert.ok(kinds(buildAlerts({ movements: mvs("ADJUSTMENT", 1, { qty: -500 }), approvals: [], grns: [], costByBatch: { b1: 300 } }, null, now)).includes("LARGE_CORRECTION"), "₦150,000 removal");
const gr = [1, 2].map((i) => ({ id: `g${i}`, grnNo: `GRN-${i}`, createdBy: "u3", createdByName: "Chi", discrepancyPieces: 4, poNumber: "PO", createdAt: day(i) }));
assert.ok(kinds(buildAlerts({ movements: [], approvals: [], grns: gr }, null, now)).includes("RECEIVING_DISCREPANCIES"));
assert.equal(kinds(buildAlerts({ movements: mvs("ADJUSTMENT", 3, { createdAt: day(40) }), approvals: [], grns: [] }, null, now)).length, 0, "outside the look-back window");
assert.equal(kinds(buildAlerts({ movements: mvs("ADJUSTMENT", 2), approvals: [], grns: [] }, { repeatedAdjustments: 2 }, now)).includes("REPEATED_ADJUSTMENTS"), true, "owner can tune thresholds");
assert.equal(alertConfig({ windowDays: "abc", repeatedAdjustments: -1 }).windowDays, 30, "junk config falls back to defaults");
assert.equal(employeeActivity([...mvs("DAMAGE_WRITEOFF", 2), ...mvs("INTERNAL_TRANSFER", 1)], rej, now)[0].userId.length > 0, true);

// ── reconciliation ───────────────────────────────────────────────────────────
const rec = reconcile({
  products: [{ id: "p1", sku: "S1", name: "Foam", stockQuantity: 30 }, { id: "p2", sku: "S2", name: "Cheese", stockQuantity: 0 }],
  batches: [{ productId: "p1", qty: 70 }, { productId: "p2", qty: 10 }],
  movements: [{ productId: "p1", type: "PURCHASE_RECEIPT", qty: 100 }, { productId: "p1", type: "STORE_DISPATCH", qty: -30 }, { productId: "p1", type: "INTERNAL_TRANSFER", qty: 0 }, { productId: "p2", type: "PURCHASE_RECEIPT", qty: 10 }, { productId: "p2", type: "STORE_DISPATCH", qty: -5 }],
  invoices: [{ id: "i1", invoiceNo: "W1", status: "APPROVED", toType: "SUPERMARKET", items: [{ productId: "p1", pieces: 30 }] }, { id: "i2", invoiceNo: "W2", status: "APPROVED", toType: "RESTAURANT", items: [{ productId: "p2", pieces: 5 }] }],
  logs: [{ productId: "p1", type: "PURCHASE", previousQty: 0, newQty: 30, reference: "warehouse-invoice:i1", createdAt: "2026-12-01" }],
});
const p1 = rec.rows.find((r) => r.productId === "p1")!, p2 = rec.rows.find((r) => r.productId === "p2")!;
assert.deepEqual([p1.warehouseOnHand, p1.ledgerBalance, p1.dispatchedToStore, p1.storeReceived, p1.issues.length], [70, 70, 30, 30, 0], "p1 is clean");
assert.deepEqual([p2.dispatchedToStore, p2.dispatchedToOthers], [0, 5], "restaurant dispatch leaves the store untouched — its stock is independent");
assert.equal(p2.issues.length, 1, "p2: batches 10 vs ledger 5 — shown, never auto-corrected");
assert.match(p2.issues[0], /do not match the movement ledger/);
const bad = reconcile({ products: [{ id: "p1", sku: "S", name: "F", stockQuantity: 25 }], batches: [{ productId: "p1", qty: 70 }], movements: [{ productId: "p1", type: "PURCHASE_RECEIPT", qty: 100 }, { productId: "p1", type: "STORE_DISPATCH", qty: -30 }], invoices: [{ id: "i", invoiceNo: "W", status: "APPROVED", items: [{ productId: "p1", pieces: 30 }] }], logs: [{ productId: "p1", type: "PURCHASE", previousQty: 0, newQty: 30, reference: "warehouse-invoice:i", createdAt: "2026-12-01" }] });
assert.match(bad.rows[0].issues.join("|"), /differs from its own log by -5/);
const miss = reconcile({ products: [{ id: "p1", sku: "S", name: "F", stockQuantity: 0 }], batches: [{ productId: "p1", qty: 70 }], movements: [{ productId: "p1", type: "PURCHASE_RECEIPT", qty: 100 }, { productId: "p1", type: "STORE_DISPATCH", qty: -30 }], invoices: [{ id: "i", invoiceNo: "W", status: "APPROVED", items: [{ productId: "p1", pieces: 30 }] }], logs: [] });
assert.match(miss.rows[0].issues.join("|"), /30 pieces approved for the store are missing/);
const sold = reconcile({ products: [{ id: "p1", sku: "S", name: "F", stockQuantity: 20 }], batches: [], movements: [], invoices: [], logs: [{ productId: "p1", type: "PURCHASE", previousQty: 0, newQty: 30, reference: "warehouse-invoice:i", createdAt: "2026-12-01" }, { productId: "p1", type: "POS_SALE", previousQty: 30, newQty: 25, createdAt: "2026-12-02" }, { productId: "p1", type: "ONLINE_SALE", previousQty: 25, newQty: 20, createdAt: "2026-12-02" }] });
assert.deepEqual([sold.rows[0].sold, sold.rows[0].storeVariance], [10, 0], "POS and ecommerce deductions come out of store stock only and reconcile");

// ── policy ───────────────────────────────────────────────────────────────────
assert.equal(policyFor("MANAGER").canVerify, true); assert.equal(policyFor("WAREHOUSE").canVerify, false); assert.equal(policyFor("ACCOUNTANT").canStocktake, false);
assert.equal(policyFor("WAREHOUSE").canCount, true); assert.equal(policyFor("MANAGER").canApprove, false, "managers never approve stock");
for (const a of ["PO_CANCEL", "STOCKTAKE_ADJUST", "REVERSAL"] as const) { assert.equal(needsApproval("MANAGER", a), true); assert.equal(needsApproval("ADMIN", a), false); assert.equal(canApproveAction("MANAGER", policyFor("MANAGER"), a), false); }
console.log("warehouseControlLibs: all tests passed");
