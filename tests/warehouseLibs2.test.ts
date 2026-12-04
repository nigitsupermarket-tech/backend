// Run: npx tsx tests/warehouseLibs2.test.ts
// Pure rules added in the third warehouse round: delete-with-snapshot rules, outlet pricing,
// shelving switch, activity descriptions, reports and the dashboard numbers.
import assert from "node:assert/strict";
import { policyFor, needsApproval, canApproveAction } from "../src/lib/warehousePolicy";
import { DELETE_KINDS, canRequestDelete, deletableKinds, deletesDirectly, blockers, recordLabel } from "../src/lib/deleteRules";
import { outletChannel, ruleAppliesTo } from "../src/lib/pricing";
import { shelvingOn } from "../src/lib/shelving";
import { describeRequest } from "../src/lib/warehouseActivity";
import * as R from "../src/lib/warehouseReports";
import { buildDashboard } from "../src/lib/warehouseDashboard";

// ── policy: deletes ──────────────────────────────────────────────────────────
for (const role of ["ADMIN", "MANAGER"]) {
  assert.equal(deletesDirectly(role), true, `${role} deletes without approval`);
  assert.equal(needsApproval(role, "DELETE_RECORD"), false);
}
for (const role of ["ACCOUNTANT", "STAFF", "WAREHOUSE"]) {
  assert.equal(deletesDirectly(role), false);
  assert.equal(needsApproval(role, "DELETE_RECORD"), true, `${role} needs approval to delete`);
}
assert.equal(needsApproval("MANAGER", "TRANSFER"), true, "managers still need approval for stock moves");
assert.equal(needsApproval("ADMIN", "IMPORT"), true, "imports stay always-approval");
assert.equal(canApproveAction("MANAGER", policyFor("MANAGER"), "DELETE_RECORD"), true, "a manager may approve a delete");
assert.equal(canApproveAction("MANAGER", policyFor("MANAGER"), "TRANSFER"), false, "…but nothing else");
assert.equal(canApproveAction("ADMIN", policyFor("ADMIN"), "TRANSFER"), true);
assert.equal(canApproveAction("WAREHOUSE", policyFor("WAREHOUSE"), "DELETE_RECORD"), false);
assert.equal(policyFor("ADMIN").canViewActivity && policyFor("MANAGER").canViewActivity, true);
assert.equal(policyFor("WAREHOUSE").canViewActivity || policyFor("ACCOUNTANT").canViewActivity, false);
assert.equal(policyFor("ACCOUNTANT").canViewReports && policyFor("MANAGER").canViewReports && policyFor("ADMIN").canViewReports, true);
assert.equal(policyFor("WAREHOUSE").canViewReports, false);
assert.equal(policyFor("ADMIN").canDeleteRecords && policyFor("MANAGER").canDeleteRecords, true);
assert.equal(policyFor("STAFF").canDeleteRecords, false);

// ── who may delete / request deletion of what ────────────────────────────────
assert.deepEqual([...DELETE_KINDS].sort(), ["bin", "location", "outlet", "pricing-rule", "rate", "route", "supplier", "surcharge-rule", "unit"]);
assert.deepEqual(deletableKinds("ADMIN", policyFor("ADMIN")).sort(), [...DELETE_KINDS].sort());
assert.equal(canRequestDelete("pricing-rule", "MANAGER", policyFor("MANAGER")), false, "pricing rules stay an admin matter");
assert.equal(canRequestDelete("unit", "MANAGER", policyFor("MANAGER")), true, "a manager may delete master data");
assert.equal(canRequestDelete("rate", "ACCOUNTANT", policyFor("ACCOUNTANT")), true);
assert.equal(canRequestDelete("unit", "ACCOUNTANT", policyFor("ACCOUNTANT")), false);
assert.equal(canRequestDelete("supplier", "WAREHOUSE", policyFor("WAREHOUSE")), true, "PO writers may ask to remove a supplier");
assert.equal(canRequestDelete("location", "WAREHOUSE", policyFor("WAREHOUSE")), false);
assert.equal(canRequestDelete("outlet", "STAFF", policyFor("STAFF")), true);

// ── things that block a delete ───────────────────────────────────────────────
assert.deepEqual(blockers("unit", "Crate (CRT)", {}), []);
assert.deepEqual(blockers("surcharge-rule", "Freight", { openPOs: 9 }), [], "a rule is copied into a PO, so deleting it is safe");
assert.match(blockers("location", "Central", { stockPieces: 12 })[0], /still holds 12 piece/);
assert.match(blockers("location", "Central", { bins: 3 })[0], /3 shelf/);
assert.match(blockers("location", "Central", { openPOs: 2 })[0], /2 open purchase order/);
assert.match(blockers("supplier", "Mirato", { openPOs: 1 })[0], /1 open purchase order/);
assert.match(blockers("route", "Genoa", { openPOs: 1 })[0], /open purchase order/);
assert.match(blockers("outlet", "Cafe", { openInvoices: 2 })[0], /2 invoice/);
assert.match(blockers("outlet", "Cafe", { pricingRules: 1 })[0], /1 pricing rule/);
assert.match(blockers("rate", "EUR rate", { lastRateInUse: true })[0], /only .*rate/i);
assert.match(blockers("bin", "A-1", { stockPieces: 4 })[0], /still holds 4 piece/);
assert.equal(blockers("location", "Central", { stockPieces: 1, bins: 1 }).length, 2, "every reason is listed");
assert.equal(recordLabel("unit", { name: "Crate", code: "CRT" }), "Crate (CRT)");
assert.equal(recordLabel("location", { name: "Central", code: "WH01" }), "Central (WH01)");
assert.equal(recordLabel("rate", { currency: "EUR", rateNgn: 1800 }), "EUR @ ₦1,800");
assert.equal(recordLabel("bin", { shelf: "A", line: "3", code: "A-3" }), "A-3");
assert.equal(recordLabel("supplier", { name: "Mirato" }), "Mirato");

// ── outlet-based pricing ─────────────────────────────────────────────────────
assert.equal(outletChannel({ id: "o1", type: "SUPERMARKET" }), "SUPERMARKET", "the supermarket keeps the plain channel so prices still reach the store");
assert.equal(outletChannel({ id: "o2", type: "RESTAURANT" }), "RESTAURANT:o2", "each other outlet has its own price list");
assert.equal(ruleAppliesTo({ outletId: "o2", channel: "RESTAURANT" }, { outletId: "o2", type: "RESTAURANT" }), true);
assert.equal(ruleAppliesTo({ outletId: "o3", channel: "RESTAURANT" }, { outletId: "o2", type: "RESTAURANT" }), false, "a rule for another outlet does not apply");
assert.equal(ruleAppliesTo({ outletId: null, channel: "RESTAURANT" }, { outletId: "o2", type: "RESTAURANT" }), true, "an older rule with no outlet still applies to its channel");
assert.equal(ruleAppliesTo({ channel: undefined }, { outletId: "o1", type: "SUPERMARKET" }), true);
assert.equal(ruleAppliesTo({ outletId: null, channel: "RESTAURANT" }, { outletId: "o1", type: "SUPERMARKET" }), false);

// ── shelving switch ──────────────────────────────────────────────────────────
assert.equal(shelvingOn(null), false);
assert.equal(shelvingOn({}), false, "older settings rows have no flag: off");
assert.equal(shelvingOn({ useShelves: null }), false);
assert.equal(shelvingOn({ useShelves: false }), false);
assert.equal(shelvingOn({ useShelves: true }), true);

// ── describing a request for the activity log ────────────────────────────────
const d = (o: any) => describeRequest({ method: "POST", route: "/x", params: {}, status: 200, ...o });
assert.equal(d({ method: "GET", route: "/stock" }), null, "reads are not logged");
assert.equal(d({ method: "PUT", route: "/last-page" }), null, "page memory is noise");
assert.equal(d({ method: "POST", route: "/uploads/presign" }), null);
let x = d({ method: "POST", route: "/purchase-orders", status: 201, data: { id: "p1", poNumber: "PO-1" } })!;
assert.deepEqual([x.action, x.entity, x.entityId, x.label, x.summary], ["CREATE", "purchase-orders", "p1", "PO-1", "Created purchase order PO-1"]);
x = d({ method: "PUT", route: "/suppliers/:id", params: { id: "s1" }, body: { name: "Mirato" } })!;
assert.deepEqual([x.action, x.entityId, x.summary], ["UPDATE", "s1", "Updated supplier Mirato"]);
x = d({ method: "DELETE", route: "/suppliers/:id", params: { id: "s1" } })!;
assert.deepEqual([x.action, x.summary], ["DEACTIVATE", "Deactivated supplier"]);
x = d({ method: "POST", route: "/purchase-orders/:id/submit", params: { id: "p1" }, data: { status: "APPLIED", summary: "Approve purchase order PO-1 (Mirato)" } })!;
assert.deepEqual([x.action, x.entity, x.entityId, x.summary], ["SUBMIT", "purchase-orders", "p1", "Approve purchase order PO-1 (Mirato)"]);
x = d({ method: "POST", route: "/purchase-orders/:id/receive", params: { id: "p1" }, data: { status: "PENDING_APPROVAL", approvalId: "a1", summary: "Receive 40 pieces of PO-1 into Central" } })!;
assert.equal(x.summary, "Requested approval: Receive 40 pieces of PO-1 into Central");
x = d({ method: "POST", route: "/records/delete", data: { status: "APPLIED", summary: "Delete unit Crate (CRT)" } })!;
assert.deepEqual([x.action, x.entity, x.summary], ["DELETE", "records", "Delete unit Crate (CRT)"]);
x = d({ method: "PUT", route: "/settings", body: { useShelves: true } })!;
assert.deepEqual([x.action, x.entity, x.summary], ["UPDATE", "settings", "Updated warehouse settings"]);
x = d({ method: "GET", route: "/export/stock" })!;
assert.deepEqual([x.action, x.summary], ["EXPORT", "Exported stock"], "downloads are logged");
x = d({ method: "POST", route: "/rates", status: 201, data: { id: "r1", currency: "EUR" } })!;
assert.equal(x.summary, "Created exchange rate EUR");
x = d({ method: "POST", route: "/suppliers", status: 403 })!;
assert.deepEqual([x.action, x.entity], ["DENIED", "suppliers"], "a refused attempt is recorded");
assert.equal(d({ method: "POST", route: "/suppliers", status: 400 }), null, "validation failures are not");
assert.equal(d({ method: "POST", route: "/suppliers", status: 500 }), null);

// ── reports ──────────────────────────────────────────────────────────────────
const now = new Date("2026-12-02T12:00:00Z");
const ctx = { now, showCosts: true, expiryAlertDays: 60 };
const batches: any[] = [
  { id: "b1", productId: "P1", sku: "F1", productName: "Foam", locationId: "L1", locationName: "Central", batchNo: "B1", qty: 10, costNgn: 60, expiryDate: new Date("2026-12-20"), status: "ACTIVE" },
  { id: "b2", productId: "P1", sku: "F1", productName: "Foam", locationId: "L2", locationName: "Annex", batchNo: "B2", qty: 5, costNgn: 80, expiryDate: null, status: "ACTIVE" },
  { id: "b3", productId: "P2", sku: "W1", productName: "Wine", locationId: "L1", locationName: "Central", batchNo: "B3", qty: 20, costNgn: 100, expiryDate: new Date("2026-11-01"), status: "ACTIVE" },
  { id: "b4", productId: "P3", sku: "O1", productName: "Oil", locationId: "L1", locationName: "Central", batchNo: "B4", qty: 0, costNgn: 10, expiryDate: null, status: "DEPLETED" },
];
const meta = new Map([["P1", { categoryId: "C1", categoryName: "Snacks", price: 100 }], ["P2", { categoryId: "C2", categoryName: "Wine", price: 150 }], ["P3", { categoryId: "C1", categoryName: "Snacks", price: 20 }]]);
let rep = R.stockValuation(batches, meta, { groupBy: "product" }, ctx);
assert.deepEqual(rep.rows.map((r) => [r.sku, r.pieces, r.value]), [["W1", 20, 2000], ["F1", 15, 1000]], "biggest value first; empty batches left out");
assert.equal(rep.rows[1].avgCost, 66.67);
assert.deepEqual([rep.totals!.pieces, rep.totals!.value], [35, 3000]);
rep = R.stockValuation(batches, meta, { groupBy: "location" }, ctx);
assert.deepEqual(rep.rows.map((r) => [r.name, r.pieces, r.value]), [["Central", 30, 2600], ["Annex", 5, 400]]);
rep = R.stockValuation(batches, meta, { groupBy: "category" }, ctx);
assert.deepEqual(rep.rows.map((r) => [r.name, r.pieces, r.value]), [["Wine", 20, 2000], ["Snacks", 15, 1000]]);
rep = R.stockValuation(batches, meta, { groupBy: "product", locationId: "L2" }, ctx);
assert.deepEqual(rep.rows.map((r) => r.sku), ["F1"], "location filter");
rep = R.stockValuation(batches, meta, { groupBy: "product" }, { ...ctx, showCosts: false });
assert.equal("value" in rep.rows[0], false, "no money for roles that may not see it");
assert.equal(rep.columns.some((c) => c.kind === "money"), false);
assert.equal(rep.totals!.value, undefined);

rep = R.expiryReport(batches, { days: 60 }, ctx);
assert.deepEqual(rep.rows.map((r) => [r.batchNo, r.daysLeft]), [["B3", -31], ["B1", 18]], "expired first, then the soonest");
assert.deepEqual([rep.totals!.expiredPieces, rep.totals!.expiredValue, rep.totals!.soonPieces], [20, 2000, 10]);
rep = R.expiryReport(batches, { days: 10 }, ctx);
assert.deepEqual(rep.rows.map((r) => r.batchNo), ["B3"], "only what is expired or inside the window");

const moves: any[] = [
  { id: "m1", type: "PURCHASE_RECEIPT", productId: "P1", productName: "Foam", sku: "F1", qty: 30, createdAt: new Date("2026-11-20T09:00:00Z"), performedByName: "Ada" },
  { id: "m2", type: "STORE_DISPATCH", productId: "P1", productName: "Foam", sku: "F1", qty: -10, createdAt: new Date("2026-11-25T09:00:00Z"), performedByName: "Ada" },
  { id: "m3", type: "STORE_DISPATCH", productId: "P1", productName: "Foam", sku: "F1", qty: -5, createdAt: new Date("2026-11-28T09:00:00Z"), performedByName: "Bola" },
  { id: "m4", type: "ADJUSTMENT", productId: "P2", productName: "Wine", sku: "W1", qty: -1, createdAt: new Date("2026-09-01T09:00:00Z"), performedByName: "Ada" },
  { id: "m5", type: "STORE_DISPATCH", productId: "P2", productName: "Wine", sku: "W1", qty: -3, createdAt: new Date("2026-08-01T09:00:00Z"), performedByName: "Ada" },
];
rep = R.movementSummary(moves, { from: new Date("2026-11-01"), groupBy: "type" }, ctx);
assert.deepEqual(rep.rows.map((r) => [r.name, r.count, r.inbound, r.outbound]), [["PURCHASE_RECEIPT", 1, 30, 0], ["STORE_DISPATCH", 2, 0, 15]]);
assert.deepEqual([rep.totals!.inbound, rep.totals!.outbound, rep.totals!.net], [30, 15, 15]);
rep = R.movementSummary(moves, { from: new Date("2026-11-01"), groupBy: "day" }, ctx);
assert.deepEqual(rep.rows.map((r) => r.name), ["2026-11-20", "2026-11-25", "2026-11-28"], "days in order");
rep = R.movementSummary(moves, { from: new Date("2026-11-01"), groupBy: "user" }, ctx);
assert.deepEqual(rep.rows.map((r) => [r.name, r.count]), [["Ada", 2], ["Bola", 1]]);
rep = R.movementSummary(moves, { to: new Date("2026-10-01"), groupBy: "product" }, ctx);
assert.deepEqual(rep.rows.map((r) => r.name), ["Wine"], "to-date filter");

const pos: any[] = [
  { id: "po1", poNumber: "PO-1", supplierId: "S1", supplierName: "Mirato", status: "RECEIVED", currency: "EUR", exchangeRate: 1800, createdAt: new Date("2026-11-10"), items: [{ unitQty: 10, piecesPerUnit: 10, unitCost: 2 }], surcharges: [{ amountNgn: 40000 }] },
  { id: "po2", poNumber: "PO-2", supplierId: "S2", supplierName: "Other", status: "CANCELLED", currency: "NGN", exchangeRate: 1, createdAt: new Date("2026-11-11"), items: [{ unitQty: 1, piecesPerUnit: 1, unitCost: 5 }], surcharges: [] },
  { id: "po3", poNumber: "PO-3", supplierId: "S1", supplierName: "Mirato", status: "APPROVED", currency: "NGN", exchangeRate: 1, createdAt: new Date("2026-08-11"), items: [{ unitQty: 2, piecesPerUnit: 5, unitCost: 100 }], surcharges: [] },
];
rep = R.purchasesReport(pos, {}, ctx);
assert.deepEqual(rep.rows.map((r) => [r.poNumber, r.pieces, r.goodsNgn, r.surchargesNgn, r.totalNgn]), [["PO-1", 100, 360000, 40000, 400000], ["PO-3", 10, 1000, 0, 1000]], "newest first; cancelled orders left out by default");
assert.deepEqual([rep.totals!.count, rep.totals!.totalNgn], [2, 401000]);
assert.deepEqual(R.purchasesReport(pos, { status: "CANCELLED" }, ctx).rows.map((r) => r.poNumber), ["PO-2"]);
assert.deepEqual(R.purchasesReport(pos, { supplierId: "S1", from: new Date("2026-11-01") }, ctx).rows.map((r) => r.poNumber), ["PO-1"]);

const invs: any[] = [
  { id: "i1", invoiceNo: "W-1", status: "APPROVED", toName: "Supermarket", outletId: "o1", approvedAt: new Date("2026-11-25"), items: [{ productId: "P1", name: "Foam", sku: "F1", pieces: 10, lineTotal: 1000 }], totalNgn: 1000 },
  { id: "i2", invoiceNo: "W-2", status: "APPROVED", toName: "Cafe", outletId: "o2", approvedAt: new Date("2026-10-15"), items: [{ productId: "P2", name: "Wine", sku: "W1", pieces: 5, lineTotal: 500 }], totalNgn: 500 },
  { id: "i3", invoiceNo: "W-3", status: "DRAFT", toName: "Supermarket", outletId: "o1", approvedAt: null, items: [{ productId: "P1", name: "Foam", sku: "F1", pieces: 99, lineTotal: 9999 }], totalNgn: 9999 },
];
rep = R.dispatchesReport(invs, { groupBy: "outlet" }, ctx);
assert.deepEqual(rep.rows.map((r) => [r.name, r.invoices, r.pieces, r.valueNgn]), [["Supermarket", 1, 10, 1000], ["Cafe", 1, 5, 500]], "only approved invoices count");
rep = R.dispatchesReport(invs, { groupBy: "month" }, ctx);
assert.deepEqual(rep.rows.map((r) => [r.name, r.valueNgn]), [["2026-10", 500], ["2026-11", 1000]]);
rep = R.dispatchesReport(invs, { groupBy: "product", outletId: "o1" }, ctx);
assert.deepEqual(rep.rows.map((r) => [r.name, r.pieces]), [["Foam", 10]]);
rep = R.dispatchesReport(invs, { groupBy: "outlet", from: new Date("2026-11-01") }, ctx);
assert.deepEqual(rep.rows.map((r) => r.name), ["Supermarket"]);

const slowBatches = [...batches, { id: "b5", productId: "P4", sku: "N1", productName: "Never moved", locationId: "L1", locationName: "Central", batchNo: "B5", qty: 3, costNgn: 7, expiryDate: null, status: "ACTIVE" }];
rep = R.slowMoving(slowBatches, moves, { days: 30 }, ctx);
assert.deepEqual(rep.rows.map((r) => [r.sku, r.idleDays]), [["N1", null], ["W1", 123]], "never-moved first, recently moved products left out");
assert.equal(rep.rows[0].value, 21);

const approvals: any[] = [
  { id: "a1", action: "DELETE_RECORD", status: "APPROVED", requestedByName: "Ada", createdAt: new Date("2026-11-20T10:00:00Z"), reviewedAt: new Date("2026-11-20T12:00:00Z") },
  { id: "a2", action: "TRANSFER", status: "REJECTED", requestedByName: "Ada", createdAt: new Date("2026-11-21T10:00:00Z"), reviewedAt: new Date("2026-11-21T14:00:00Z") },
  { id: "a3", action: "TRANSFER", status: "PENDING", requestedByName: "Bola", createdAt: new Date("2026-11-22T10:00:00Z"), reviewedAt: null },
];
rep = R.approvalsReport(approvals, {}, ctx);
assert.deepEqual(rep.rows.map((r) => [r.name, r.requested, r.approved, r.rejected, r.pending, r.avgHours]), [["TRANSFER", 2, 0, 1, 1, 4], ["DELETE_RECORD", 1, 1, 0, 0, 2]]);

rep = R.pricingReport(batches, meta, ctx);
assert.deepEqual(rep.rows.map((r) => [r.sku, r.avgCost, r.storePrice, r.marginPct]), [["W1", 100, 150, 33.33], ["F1", 66.67, 100, 33.33]]);

// ── dashboard ────────────────────────────────────────────────────────────────
const dash = buildDashboard({
  batches, movements: moves, pos, invoices: invs, approvals,
  products: [{ id: "P1", categoryId: "C1", name: "Foam" }, { id: "P2", categoryId: "C2", name: "Wine" }], categories: [{ id: "C1", name: "Snacks" }, { id: "C2", name: "Wine" }], openRequests: 4,
}, ctx);
assert.deepEqual([dash.totalPieces, dash.stockValue, dash.skuCount], [35, 3000, 2]);
assert.deepEqual([dash.expired, dash.expiringSoon], [1, 1], "counts of batches, not pieces");
assert.equal(dash.openPOs, 1, "approved counts as open; received and cancelled do not");
assert.equal(dash.pendingApprovals, 1);
assert.equal(dash.movementTrend.length, 30);
assert.deepEqual(dash.movementTrend[29], { date: "2026-12-02", inbound: 0, outbound: 0 }, "today is the last point");
assert.deepEqual(dash.movementTrend.find((p) => p.date === "2026-11-25"), { date: "2026-11-25", inbound: 0, outbound: 10 });
assert.deepEqual(dash.expiryBuckets.map((b) => [b.label, b.pieces]), [["Expired", 20], ["0–30 days", 10], ["31–60 days", 0], ["61–90 days", 0], ["Over 90 days", 0], ["No expiry date", 5]]);
assert.deepEqual(dash.stockByLocation.map((l) => [l.name, l.pieces, l.value]), [["Central", 30, 2600], ["Annex", 5, 400]]);
assert.deepEqual(dash.topProducts.map((p) => p.sku), ["W1", "F1"]);
assert.deepEqual(dash.stockByCategory.map((c) => [c.name, c.value]), [["Wine", 2000], ["Snacks", 1000]]);
assert.equal(dash.dispatchesByMonth.length, 6);
assert.deepEqual(dash.dispatchesByMonth[5], { month: "2026-12", value: 0, invoices: 0 });
assert.deepEqual(dash.dispatchesByMonth[4], { month: "2026-11", value: 1000, invoices: 1 });
assert.deepEqual(dash.topOutlets.map((o) => [o.name, o.value]), [["Supermarket", 1000], ["Cafe", 500]]);
assert.deepEqual(dash.pendingByAction, [{ action: "TRANSFER", count: 1 }]);
assert.ok(dash.attention.some((a) => /expired/i.test(a.text) && a.level === "danger"), "an expired batch needs attention");
assert.ok(dash.attention.some((a) => /waiting for approval/i.test(a.text)), "old approvals need attention");
assert.ok(dash.attention.some((a) => /customer/i.test(a.text)), "customer stock requests are surfaced");
const blind = buildDashboard({ batches, movements: moves, pos, invoices: invs, approvals, products: [], categories: [], openRequests: 0 }, { ...ctx, showCosts: false });
assert.equal(blind.stockValue, undefined);
assert.equal(blind.stockByLocation[0].value, undefined);
assert.equal(blind.dispatchesByMonth[4].value, undefined);
assert.equal(blind.topProducts[0].value, undefined);

console.log("warehouseLibs2: all assertions passed");
