// Run: npx tsx tests/inventoryLibs.test.ts
// Pure rules of the inventory-control spec: units, the stock ledger, transfers, recipes, stocktakes, order controls, reports.
import assert from "node:assert/strict";
import { convertQty, canConvert, normUnit } from "../src/lib/restaurantUnits";
import { planMovement, ledgerProblems, blendedCost, movementNo, evidenceList } from "../src/lib/restaurantStock";
import { planDispatch, planReceipt, stockHasLeft, isLegacyRestaurantApproved, assertInvoiceEditable, outstandingTransfers, checkResolution, discrepancySummary } from "../src/lib/transfers";
import { cleanRecipeLines, recipeAt, planConsumption, portionCost, reachedStage } from "../src/lib/restaurantRecipes";
import { planDiscount, planRefund, cancelCheck, netOf } from "../src/lib/restaurantOrders";
import { newLine, recordCount, isMaterial, checkSubmit, planApproval, viewLines, breakdownFor } from "../src/lib/restaurantStocktake";
import { wastageReport, consumptionPatterns } from "../src/lib/restaurantReports";
const throws = (fn: () => any, re: RegExp, msg?: string) => assert.throws(fn, (e: any) => re.test(e.message), msg);
const flour = { id: "f", name: "Flour", unit: "kg", qty: 10, costPerUnit: 1000 };

// ── units ──
assert.equal(convertQty(250, "g", "kg"), 0.25); assert.equal(convertQty(2, "l", "ml"), 2000); assert.equal(normUnit(" KG "), "kg");
assert.equal(canConvert("g", "ml"), false, "weight and volume never convert"); throws(() => convertQty(1, "g", "ml"), /convert/i);

// ── ledger: every movement type records before, moved, after ──
let m = planMovement(flour, { type: "USAGE", qty: 3, reason: "lunch" }); assert.deepEqual([m.qtyBefore, m.qty, m.qtyAfter], [10, -3, 7]);
m = planMovement(flour, { type: "RECEIPT", qty: 5 }); assert.deepEqual([m.qtyBefore, m.qty, m.qtyAfter], [10, 5, 15]);
m = planMovement(flour, { type: "CUSTOMER_RETURN", qty: 1 }); assert.equal(m.qtyAfter, 11);
throws(() => planMovement(flour, { type: "USAGE", qty: 11 }), /left/, "stock cannot go negative");
m = planMovement(flour, { type: "USAGE", qty: 14, floorAtZero: true }); assert.deepEqual([m.qty, m.qtyAfter, m.shortfall, m.flagged], [-10, 0, 4, true], "order consumption records the gap instead of refusing the kitchen");
throws(() => planMovement(flour, { type: "USAGE", qty: -2 }), /positive/);
throws(() => planMovement(flour, { type: "WASTAGE", qty: 1 }), /why/i, "a loss needs a reason");
throws(() => planMovement(flour, { type: "ADJUSTMENT", qty: 2 }), /why/i, "an adjustment needs a reason");
m = planMovement(flour, { type: "ADJUSTMENT", qty: -2, reason: "Counted short" }); assert.equal(m.qtyAfter, 8, "adjustments are signed");
throws(() => planMovement(flour, { type: "DAMAGE", qty: 3, reason: "dropped" }), /significant/i, "a big loss needs a fuller explanation");
m = planMovement(flour, { type: "DAMAGE", qty: 3, reason: "dropped the whole sack on the floor" }); assert.ok(m.significant && m.flagged);
throws(() => planMovement({ ...flour, qty: 100 }, { type: "SPOILAGE", qty: 60, reason: "fridge failed overnight, all gone" }), /photo/, "a large value needs evidence");
m = planMovement({ ...flour, qty: 100 }, { type: "SPOILAGE", qty: 60, reason: "fridge failed overnight, all gone", evidenceUrls: ["https://x/y.jpg"] }); assert.equal(m.value, 60000);
throws(() => planMovement(flour, { type: "WASTAGE", qty: 0.1, lossCategory: "SUSPECTED_THEFT", reason: "short" }), /saw/i, "suspected theft needs a description");
m = planMovement(flour, { type: "WASTAGE", qty: 0.1, lossCategory: "SUSPECTED_THEFT", reason: "Bag was open and a third was missing" }); assert.equal(m.flagged, true); assert.match(m.flagNote!, /not a conclusion/);
assert.equal(planMovement(flour, { type: "STAFF_MEAL", qty: 0.5, reason: "staff lunch" }).significant, false, "routine staff meals are not flagged");
assert.deepEqual(evidenceList(["https://a/b.jpg"]), ["https://a/b.jpg"]); throws(() => evidenceList(["http://insecure/x"]), /photos/, "evidence must be an uploaded https photo");
assert.equal(blendedCost(10, 100, 10, 200), 150, "weighted average cost"); assert.match(movementNo(new Date(Date.UTC(2026, 11, 4))), /^RSM-261204-[A-Z0-9]{5}$/);
const t0 = (n: number) => new Date(Date.UTC(2026, 11, 4, 8, n));
assert.deepEqual(ledgerProblems([{ itemId: "f", qtyBefore: 0, qty: 10, qtyAfter: 10, createdAt: t0(0) }, { itemId: "f", qtyBefore: 10, qty: -3, qtyAfter: 7, createdAt: t0(1) }], 7), [], "a consistent history");
assert.ok(ledgerProblems([{ itemId: "f", qtyBefore: 0, qty: 10, qtyAfter: 10, createdAt: t0(0) }, { itemId: "f", qtyBefore: 9, qty: -3, qtyAfter: 6, createdAt: t0(1) }], 6).length, "a gap in the chain is found");
assert.ok(ledgerProblems([{ itemId: "f", qtyBefore: 0, qty: 10, qtyAfter: 10, createdAt: t0(0) }], 8).length, "a balance that does not match the history is found");

// ── transfers: lifecycle and dispatch ──
const inv: any = { id: "I1", invoiceNo: "WINV-1", status: "APPROVED", lifecycle: "TRANSFER", toType: "RESTAURANT", items: [{ productId: "P1", sku: "S", name: "Mozzarella", unitName: "Pcs", pieces: 20, unitPrice: 500 }] };
assert.equal(stockHasLeft({ status: "APPROVED", lifecycle: "TRANSFER" }), false, "approval alone does not move stock for a restaurant transfer");
assert.equal(stockHasLeft({ status: "DISPATCHED", lifecycle: "TRANSFER" }), true); assert.equal(stockHasLeft({ status: "APPROVED", lifecycle: null }), true, "old approved invoices already deducted");
assert.equal(isLegacyRestaurantApproved({ status: "APPROVED", toType: "RESTAURANT" }), true);
let pd = planDispatch(inv); assert.equal(pd.lines[0].pieces, 20); assert.equal(pd.short, false);
throws(() => planDispatch(inv, [{ index: 0, pieces: 25 }]), /more/, "cannot send more than invoiced");
throws(() => planDispatch(inv, [{ index: 0, pieces: 15 }]), /why/, "a short dispatch needs a note");
assert.equal(planDispatch(inv, [{ index: 0, pieces: 15 }], "only 15 on the shelf").short, true);
throws(() => planDispatch({ ...inv, status: "PENDING_APPROVAL" }), /waiting for approval/); throws(() => planDispatch({ ...inv, dispatchedAt: new Date() }), /already dispatched/);
throws(() => planDispatch({ ...inv, toType: "SUPERMARKET" }), /restaurant/i);
throws(() => assertInvoiceEditable({ status: "DISPATCHED" }, "edited"), /dispatched|cannot/i, "no silent edit after dispatch");
for (const s of ["PENDING_APPROVAL", "APPROVED", "PARTIALLY_RECEIVED", "CLOSED"]) throws(() => assertInvoiceEditable({ status: s }), /./, `${s} is not editable`);
assert.doesNotThrow(() => assertInvoiceEditable({ status: "DRAFT" }));

// ── transfers: receiving (the acceptance numbers: 20 sent, 18 arrive) ──
const sent = planDispatch(inv).lines;
let rc = planReceipt(sent, [], [{ lineIndex: 0, good: 18, reason: "2 never arrived" }], true, "DISPATCHED");
assert.equal(rc.newStatus, "RECEIVED"); assert.deepEqual(rc.discrepancies.map((d) => [d.type, d.qty, d.value]), [["SHORTAGE", 2, 1000]]); assert.equal(rc.stockLines[0].good, 18); assert.equal(rc.lines[0].dispatched, 20, "the original quantity is preserved");
throws(() => planReceipt(sent, [], [{ lineIndex: 0, good: 18 }], true, "DISPATCHED"), /why/, "a shortage needs a reason");
rc = planReceipt(sent, [], [{ lineIndex: 0, good: 12 }], false, "DISPATCHED"); assert.equal(rc.newStatus, "PARTIALLY_RECEIVED"); assert.equal(rc.discrepancies.length, 0, "no shortage until the delivery is declared complete");
const rc2 = planReceipt(sent, [{ lineIndex: 0, good: 12, damaged: 0 }], [{ lineIndex: 0, good: 8 }], false, "PARTIALLY_RECEIVED"); assert.equal(rc2.newStatus, "RECEIVED");
const rc3 = planReceipt(sent, [], [{ lineIndex: 0, good: 17, damaged: 1, reason: "box crushed", evidenceUrls: ["https://x/p.jpg"] }], true, "DISPATCHED"); assert.deepEqual(rc3.discrepancies.map((d) => d.type), ["DAMAGED", "SHORTAGE"], "1 damaged and 2 never arrived are two separate records"); assert.equal(rc3.stockLines[0].good, 17, "damaged goods never enter stock");
throws(() => planReceipt(sent, [], [{ lineIndex: 0, good: 15, damaged: 5, reason: "crushed" }], true, "DISPATCHED"), /photo/, "damaged goods need a photo");
const ex = planReceipt(sent, [], [{ lineIndex: 0, good: 22, reason: "two extra boxes" }], true, "DISPATCHED"); assert.deepEqual(ex.discrepancies.map((d) => [d.type, d.qty]), [["EXCESS", 2]]);
throws(() => planReceipt(sent, [{ lineIndex: 0, good: 20, damaged: 0 }], [{ lineIndex: 0, good: 1 }], true, "RECEIVED"), /already received/, "duplicate processing is refused");
throws(() => planReceipt(sent, [], [{ lineIndex: 0, good: 1 }], true, "APPROVED"), /not been dispatched/);
throws(() => planReceipt(sent, [], [{ lineIndex: 7, good: 1 }], true, "DISPATCHED"), /not on the transfer/); throws(() => planReceipt(sent, [], [], false, "DISPATCHED"), /Enter what arrived/);
throws(() => checkResolution("MAGIC", "x"), /./); assert.ok(checkResolution("CREDIT_DUE", "supplier will credit the 2 units"));
const now = new Date(Date.UTC(2026, 11, 10));
const out = outstandingTransfers([{ id: "I1", invoiceNo: "W1", lifecycle: "TRANSFER", status: "DISPATCHED", dispatchedAt: new Date(Date.UTC(2026, 11, 4)), dispatchedItems: [{ index: 0, pieces: 20, name: "Mozzarella", unitPrice: 500 }] }, { id: "I2", invoiceNo: "W2", lifecycle: "TRANSFER", status: "RECEIVED", dispatchedAt: new Date(Date.UTC(2026, 11, 4)), dispatchedItems: [] }], [], now);
assert.equal(out.length, 1, "only dispatched-but-unreceived transfers are outstanding"); assert.equal(out[0].overdue, true);
assert.equal(discrepancySummary([{ status: "OPEN", type: "SHORTAGE", qty: 2, value: 1000, createdAt: now }, { status: "RESOLVED", type: "DAMAGED", qty: 1, value: 500, createdAt: now }], now).open, 1);

// ── recipes: versions, units, one deduction per order ──
const stock = new Map<string, any>([["f", { id: "f", name: "Flour", unit: "kg", qty: 10, costPerUnit: 1000 }], ["c", { id: "c", name: "Cheese", unit: "kg", qty: 5, costPerUnit: 4000 }], ["cola", { id: "cola", name: "Cola", unit: "pcs", qty: 24, costPerUnit: 300 }]]);
const lines = cleanRecipeLines([{ stockItemId: "f", qty: 250, unit: "g" }, { stockItemId: "c", qty: 0.1, unit: "kg", wastagePct: 10 }], stock);
assert.equal(lines.length, 2); throws(() => cleanRecipeLines([{ stockItemId: "f", qty: 1, unit: "ml" }], stock), /convert|unit/i, "wrong kind of unit is refused"); throws(() => cleanRecipeLines([{ stockItemId: "zzz", qty: 1, unit: "kg" }], stock), /./); throws(() => cleanRecipeLines([], stock), /./);
const v1 = { id: "r1", itemId: "pz", version: 1, effectiveFrom: new Date(Date.UTC(2026, 0, 1)), lines }, v2 = { id: "r2", itemId: "pz", version: 2, effectiveFrom: new Date(Date.UTC(2026, 10, 1)), lines: [{ ...lines[0], qty: 300 }] };
assert.equal(recipeAt([v1, v2], "pz", new Date(Date.UTC(2026, 5, 1)))!.version, 1, "an order is judged by the recipe in force then"); assert.equal(recipeAt([v1, v2], "pz", new Date(Date.UTC(2026, 11, 1)))!.version, 2);
assert.equal(portionCost(v1 as any, stock as any), 690, "0.25 kg flour (250) + 0.1 kg cheese plus 10% waste (440)");
const menu = new Map<string, any>([["pz", { id: "pz", name: "Pizza", trackingMode: "RECIPE_TRACKED" }], ["gh", { id: "gh", name: "Ghost dish", trackingMode: "RECIPE_TRACKED" }], ["co", { id: "co", name: "Cola", trackingMode: "DIRECT_STOCK_TRACKED", directStockItemId: "cola", directQtyPerSale: 1 }], ["bx", { id: "bx", name: "Bread basket", trackingMode: "NOT_INVENTORY_TRACKED" }]]);
let pc = planConsumption([{ itemId: "pz", name: "Pizza", qty: 2 }, { itemId: "co", name: "Cola", qty: 3 }, { itemId: "bx", name: "Bread basket", qty: 1 }, { itemId: "gh", name: "Ghost dish", qty: 1 }], menu, [{ ...v1, itemId: "pz" }] as any, stock as any, new Date(Date.UTC(2026, 5, 1)));
assert.deepEqual(pc.skipped.map((x: any) => x.itemId), ["gh"], "an untracked dish or a dish with no recipe is listed, never guessed"); assert.equal(pc.totals.find((t: any) => t.stockItemId === "cola")!.qty, 3);
assert.equal(pc.totals.find((t: any) => t.stockItemId === "f")!.qty, 0.5, "250 g of flour × 2 portions, converted to kg");
assert.equal(reachedStage("READY", "ATTENDING"), true); assert.equal(reachedStage("NOT_ATTENDED", "ATTENDING"), false); assert.equal(reachedStage("CANCELLED", "ATTENDING"), false);

// ── order and revenue controls ──
const o = { total: 10000, status: "SERVED" };
throws(() => cancelCheck({ status: "SERVED" }, "no"), /./, "a served order cannot be cancelled"); throws(() => cancelCheck({ status: "NOT_ATTENDED" }, ""), /why the order/i, "a cancellation needs a reason");
assert.equal(planDiscount("MANAGER", o, { amount: 500, reason: "Regular guest" }).amount, 500); assert.equal(planDiscount("MANAGER", o, { percent: 10, reason: "Regular guest" }).amount, 1000);
throws(() => planDiscount("MANAGER", o, { percent: 25, reason: "Regular guest" }), /owner/i, "over the limit needs the owner"); assert.equal(planDiscount("ADMIN", o, { percent: 25, reason: "Regular guest" }).amount, 2500);
throws(() => planDiscount("MANAGER", o, { type: "COMPLIMENTARY", reason: "Birthday" }), /owner/i, "a complimentary meal is the owner's call"); throws(() => planDiscount("ADMIN", o, { percent: 5 }), /why/i);
assert.equal(planRefund(o, 3000, "Cold food").amount, 3000); throws(() => planRefund(o, 11000, "x y z"), /at most|refunded/i); throws(() => planRefund({ total: 100, status: "READY" }, 10, "why not"), /served/i);
assert.equal(netOf({ total: 10000, discountAmount: 1000, refundedAmount: 500, status: "SERVED" }), 8500);

// ── stocktake: the count never silently replaces the expected figure ──
const mv = (qtyBefore: number, qty: number, type: string, n: number) => ({ itemId: "f", type, qty, qtyBefore, qtyAfter: qtyBefore + qty, createdAt: t0(n) });
const history = [mv(0, 100, "RECEIPT", 0), mv(100, -3, "USAGE", 1), mv(97, -1, "DAMAGE", 2)];
const bd = breakdownFor(96, history); assert.deepEqual([bd.opening, bd.receipts, bd.usage, bd.losses, bd.expected], [0, 100, 3, 1, 96]);
let ln = newLine({ id: "f", name: "Flour", unit: "kg", qty: 96, costPerUnit: 1000 }, history);
ln = recordCount(ln, 90, 96, { id: "u", name: "Kit" }); assert.deepEqual([ln.countedQty, ln.expected, ln.variance, ln.systemAtCount], [90, 96, -6, 96], "expected stays; the variance is separate");
assert.equal(isMaterial(ln), true, "6 of 96 (6.25%) and ₦6,000 is material"); assert.equal(isMaterial(recordCount(ln, 95, 96, { id: "u", name: "Kit" })), false);
throws(() => recordCount(ln, "", 96, { id: "u", name: "Kit" }), /enter what you counted/i); assert.equal(recordCount(ln, 90, 94, { id: "u", name: "Kit" }).variance, -4, "movements during counting are accounted for"); assert.equal(ln.countLog.length, 1);
assert.equal(recordCount(ln, 91, 96, { id: "u", name: "Kit" }).countLog.length, 2, "a recount keeps the earlier count in the log");
throws(() => checkSubmit([ln]), /explain/i, "a variance must be explained before submitting"); assert.doesNotThrow(() => checkSubmit([{ ...ln, explanation: "Spilled while decanting" }]));
throws(() => planApproval([{ ...ln, explanation: "Spilled while decanting" }], { id: "m", role: "MANAGER" }), /owner/i, "only the owner approves a material variance"); assert.ok(planApproval([{ ...ln, explanation: "Spilled while decanting" }], { id: "a", role: "ADMIN" }));
const blind = viewLines({ status: "OPEN", blind: true }, [ln]); assert.equal(blind[0].expected, null as any, "a blind count hides the expected figure"); assert.equal(viewLines({ status: "SUBMITTED", blind: true }, [ln])[0].expected, 96, "revealed once submitted");

// ── reports ──
const loss = (n: number, type: string, cat: string, qty: number, who = "u1") => ({ itemId: "f", itemName: "Flour", unit: "kg", type, lossCategory: cat, qty: -qty, qtyBefore: 10, qtyAfter: 10 - qty, value: qty * 1000, userId: who, userName: who, createdAt: t0(n), flagged: false });
const wr = wastageReport([loss(1, "SPOILAGE", "SPOILAGE", 2), loss(2, "DAMAGE", "DAMAGED", 1, "u2")] as any, { from: t0(0), to: t0(30), withMoney: true });
assert.deepEqual([wr.totals.value, wr.totals.entries, wr.byReason.length], [3000, 2, 2]);
const wr2 = wastageReport([loss(1, "SPOILAGE", "SPOILAGE", 2), loss(2, "DAMAGE", "DAMAGED", 1, "u2")] as any, { from: t0(0), to: t0(30), userId: "u1", withMoney: false });
assert.deepEqual([wr2.totals.value, wr2.totals.entries, wr2.byProduct[0].value], [null, 1, null], "a limited view has no money and only the person's own entries");
void consumptionPatterns;
console.log("inventoryLibs: all tests passed");

// ── stock card summary
{
  const { stockSummary } = require("../src/lib/restaurantReports");
  const r = stockSummary([{ id: "1", name: "A", qty: 0, unit: "bottle", lowAt: 2 }, { id: "2", name: "B", qty: 1, unit: "bottle", lowAt: 4, image: "x" }, { id: "3", name: "C", qty: 2, unit: "bottle", lowAt: 4 }, { id: "4", name: "D", qty: 9, unit: "kg", lowAt: 3 }, { id: "5", name: "E", qty: 5, unit: "kg", lowAt: 0 }]);
  assert.equal(r.items, 5); assert.equal(r.outCount, 1); assert.equal(r.lowCount, 2); assert.equal(r.ok, 2);
  assert.deepEqual(r.low.map((x: any) => x.name), ["B", "C"]);   // worst (lowest share of the threshold) first
  assert.equal(r.out[0].name, "A"); assert.equal(r.low[0].image, "x");
  console.log("  stock summary ok");
}
