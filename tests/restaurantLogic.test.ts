// Run: npx tsx tests/restaurantLogic.test.ts
import assert from "node:assert/strict";
import { policyFor, buildTicket, checkTransition, boardFrom, reportFrom, ticketNumber, RuleError, STATUS_LABEL, newQrToken, QR_TOKEN_SHAPE, guestCheck, allowHit, guestView, GUEST_LIMITS } from "../src/lib/restaurantLogic";

// ── who can do what ──
const P = (r: string) => policyFor(r);
assert.ok(P("ADMIN").canManageStaff && P("ADMIN").canManageSettings && P("ADMIN").canFloor && P("ADMIN").canAdmin);
assert.ok(!P("MANAGER").canManageStaff && !P("MANAGER").canManageSettings, "only the admin adds users or changes settings");
assert.ok(P("MANAGER").canFloor && P("MANAGER").canKitchen && P("MANAGER").canAdmin && P("MANAGER").canEditMenu && P("MANAGER").canEditTables);
const acc = P("ACCOUNTANT");
assert.ok(acc.canAdmin && acc.canViewReports && acc.canViewOrders && acc.canViewStock);
assert.ok(!acc.canFloor && !acc.canKitchen && !acc.canTakeOrders && !acc.canEditMenu && !acc.canEditTables && !acc.canEditStock && !acc.canAdjustStock && !acc.canSetStatus && !acc.canManageStaff, "accountant: no tables screen, view only");
const wt = P("WAITER"); assert.ok(wt.canFloor && wt.canTakeOrders && wt.canServe && !wt.canAdmin && !wt.canKitchen && !wt.canSetStatus && !wt.canViewReports);
const kt = P("KITCHEN"); assert.ok(kt.canKitchen && kt.canSetStatus && kt.canRequestAdjustment && kt.canRecordUsage && kt.canRecordWastage && !kt.canAdjustStock && !kt.canApproveAdjustment && !kt.canManageRecipes && !kt.canStocktake && kt.canCount && kt.reportScope === "LIMITED" && !kt.canFloor && !kt.canTakeOrders && !kt.canAdmin);
for (const r of ["CUSTOMER", "STAFF", "SALES", "WAREHOUSE", ""]) assert.ok(Object.values(P(r)).every((v) => v === false || v === "NONE"), `${r || "none"} has no restaurant rights`);

// ── building a ticket: prices come from the menu, never the client ──
const menu = [{ id: "a", name: "Margherita", price: 5000, isAvailable: true }, { id: "b", name: "Tiramisu", price: 2500.5, isAvailable: true }, { id: "c", name: "Sold out", price: 1, isAvailable: false }];
let t = buildTicket([{ itemId: "a", qty: 2, price: 1 }, { itemId: "b", qty: 1, note: " no cocoa " }], menu);
assert.equal(t.total, 12500.5); assert.deepEqual(t.lines[0], { itemId: "a", name: "Margherita", qty: 2, price: 5000 }); assert.equal(t.lines[1].note, "no cocoa");
t = buildTicket([{ itemId: "a", qty: 1 }, { itemId: "a", qty: 2 }], menu); assert.equal(t.lines.length, 1); assert.equal(t.lines[0].qty, 3, "same item, same note: merged");
assert.throws(() => buildTicket([{ itemId: "z", qty: 1 }], [...menu, { id: "z", name: "VAT And Service Charge", price: 0, isAvailable: true }]), /information line/, "a price-0 note can never be ordered");
t = buildTicket([{ itemId: "a", qty: 1 }, { itemId: "a", qty: 1, note: "well done" }], menu); assert.equal(t.lines.length, 2, "different note: separate line");
for (const bad of [[], null, [{ itemId: "zzz", qty: 1 }], [{ itemId: "c", qty: 1 }], [{ itemId: "a", qty: 0 }], [{ itemId: "a", qty: 1.5 }], [{ itemId: "a", qty: 100 }], [{ itemId: "a", qty: 60 }, { itemId: "a", qty: 60 }]])
  assert.throws(() => buildTicket(bad as any, menu), RuleError);
assert.throws(() => buildTicket(Array(61).fill({ itemId: "a", qty: 1 }), menu), /Too many/);

// ── status changes ──
const ok = (r: string, a: string, b: string) => checkTransition(r, a, b);
ok("KITCHEN", "NOT_ATTENDED", "ATTENDING"); ok("KITCHEN", "ATTENDING", "READY"); ok("KITCHEN", "READY", "SERVED"); ok("MANAGER", "NOT_ATTENDED", "CANCELLED"); ok("ADMIN", "READY", "ATTENDING");
ok("WAITER", "READY", "SERVED");
assert.throws(() => ok("WAITER", "NOT_ATTENDED", "SERVED"), /cannot become/, "not straight to served");
assert.throws(() => ok("WAITER", "NOT_ATTENDED", "ATTENDING"), (e: any) => e.status === 403, "a waiter cannot run the kitchen");
assert.throws(() => ok("ACCOUNTANT", "READY", "SERVED"), (e: any) => e.status === 403);
assert.throws(() => ok("KITCHEN", "SERVED", "READY"), /cannot become/, "served is final");
assert.throws(() => ok("KITCHEN", "CANCELLED", "ATTENDING"), /cannot become/, "cancelled is final");
assert.throws(() => ok("KITCHEN", "READY", "BANANA"), /Unknown status/);
assert.doesNotThrow(() => ok("WAITER", "READY", "READY"), "no change is not an error");
assert.equal(STATUS_LABEL.NOT_ATTENDED, "Not attended");

// ── floor board: badge counts only ACTIVE tickets ──
const tables = [{ id: "t2", name: "Table 10", sortOrder: 2 }, { id: "t1", name: "Table 2", sortOrder: 1 }, { id: "t3", name: "Terrace 1", sortOrder: 3, zone: "Terrace", seats: 4 }];
const d = (m: number) => new Date(Date.UTC(2026, 11, 3, 12, m));
const board = boardFrom(tables, [
  { tableId: "t1", status: "NOT_ATTENDED", createdAt: d(5) }, { tableId: "t1", status: "ATTENDING", createdAt: d(1) }, { tableId: "t1", status: "READY", createdAt: d(9) },
  { tableId: "t1", status: "SERVED", createdAt: d(0) }, { tableId: "t1", status: "CANCELLED", createdAt: d(0) }, { tableId: "gone", status: "READY", createdAt: d(0) },
]);
assert.deepEqual(board.map((r) => r.id), ["t1", "t2", "t3"], "ordered by sortOrder");
assert.deepEqual([board[0].active, board[0].notAttended, board[0].attending, board[0].ready], [3, 1, 1, 1], "served and cancelled never count");
assert.equal(board[0].oldestAt, d(1).toISOString()); assert.deepEqual([board[1].active, board[1].oldestAt], [0, null]);
assert.deepEqual([board[2].zone, board[2].seats], ["Terrace", 4]);

// ── reports: only served orders are sales ──
const line = (id: string, name: string, qty: number, price: number) => ({ itemId: id, name, qty, price });
const rep = reportFrom([
  { status: "SERVED", total: 15000, createdAt: d(0), waiterName: "Ada", tableName: "T1", items: [line("a", "Margherita", 2, 5000), line("b", "Cola", 5, 1000)] },
  { status: "SERVED", total: 5000, createdAt: new Date(Date.UTC(2026, 11, 4, 9)), waiterName: "Ada", tableName: "T2", items: [line("a", "Margherita", 1, 5000)] },
  { status: "READY", total: 7000, createdAt: d(0), waiterName: "Bola", tableName: "T1", items: [line("a", "Margherita", 1, 7000)] },
  { status: "CANCELLED", total: 9999, createdAt: d(0), waiterName: "Bola", tableName: "T1", items: [] },
]);
assert.deepEqual(rep.totals, { sales: 20000, discounts: 0, refunds: 0, net: 20000, complimentary: 0, complimentaryValue: 0, servedOrders: 2, average: 10000, averageNet: 10000, notYetServedValue: 7000, cancelled: 1, cancelledValue: 9999, cancelledAfterPreparation: 0 }, "old documents without discount fields still report");
const rep2 = reportFrom([
  { status: "SERVED", total: 10000, discountAmount: 1000, refundedAmount: 500, createdAt: d(0), waiterName: "Ada", tableName: "T1", items: [] },
  { status: "SERVED", total: 4000, discountAmount: 4000, discountType: "COMPLIMENTARY", createdAt: d(0), waiterName: "Ada", tableName: "T1", items: [] },
  { status: "CANCELLED", total: 3000, cancelledAfterPrep: true, createdAt: d(0), waiterName: "Ada", tableName: "T1", items: [] },
]);
assert.deepEqual([rep2.totals.sales, rep2.totals.discounts, rep2.totals.refunds, rep2.totals.net, rep2.totals.complimentary, rep2.totals.complimentaryValue, rep2.totals.cancelledAfterPreparation], [14000, 5000, 500, 8500, 1, 4000, 1], "net = sales - discounts - refunds");
assert.deepEqual(rep.byDay.map((x) => [x.date, x.sales]), [["2026-12-03", 15000], ["2026-12-04", 5000]]);
assert.deepEqual(rep.topItems, [{ name: "Cola", qty: 5, sales: 5000 }, { name: "Margherita", qty: 3, sales: 15000 }], "most sold first"); assert.equal(rep.byWaiter.length, 1); assert.equal(rep.byWaiter[0].name, "Ada");
assert.deepEqual(rep.byStatus, { SERVED: 2, READY: 1, CANCELLED: 1 });
assert.deepEqual([reportFrom([]).totals.sales, reportFrom([]).totals.net, reportFrom([]).totals.servedOrders], [0, 0, 0]);

assert.match(ticketNumber(new Date(Date.UTC(2026, 11, 3)), () => 0.5), /^RO-261203-[0-9A-Z]{4}$/);
// ── QR codes & guests ──
assert.match(newQrToken(), /^[A-Za-z0-9_-]{16}$/); assert.notEqual(newQrToken(), newQrToken()); assert.ok(QR_TOKEN_SHAPE.test(newQrToken())); assert.ok(!QR_TOKEN_SHAPE.test("short")); assert.ok(!QR_TOKEN_SHAPE.test("a".repeat(15) + "!"));
assert.doesNotThrow(() => guestCheck(2, [{ qty: 1 }], 5000)); assert.throws(() => guestCheck(3, [{ qty: 1 }], 5000), (e: any) => e instanceof RuleError && e.status === 429);
assert.throws(() => guestCheck(0, Array.from({ length: 26 }, () => ({ qty: 1 })), 5000), /call your waiter/); assert.throws(() => guestCheck(0, [{ qty: 1 }], 2_000_001), /too large/); assert.doesNotThrow(() => guestCheck(0, [{ qty: 1 }], 2_000_000));
const hits = new Map<string, number[]>(); const t0 = 1_000_000;
for (let i = 0; i < 6; i++) assert.equal(allowHit(hits, "ip", t0 + i), true); assert.equal(allowHit(hits, "ip", t0 + 10), false, "7th hit inside the window");
assert.equal(allowHit(hits, "other", t0), true, "another device is unaffected"); assert.equal(allowHit(hits, "ip", t0 + GUEST_LIMITS.windowMs + 6), true, "the window slides");
assert.deepEqual(Object.keys(guestView({ number: "RO-1", status: "READY", items: [], total: 1, createdAt: "x", customerName: "A", customerPhone: "1", waiterName: "W" })).sort(), ["createdAt", "items", "number", "source", "status", "total"]);
// ── role matrix from the inventory-control spec ──
const ad = P("ADMIN"), mg = P("MANAGER");
assert.ok(ad.canApproveAdjustment && ad.canAdjustStock && ad.canManageRecipes && ad.canStocktake && ad.reportScope === "FULL");
assert.ok(!mg.canApproveAdjustment && !mg.canAdjustStock && mg.canRequestAdjustment && mg.canRecordUsage && mg.canRecordWastage && mg.canManageRecipes && mg.canStocktake && mg.reportScope === "FULL", "the owner is the only approver");
assert.ok(!acc.canRecordUsage && !acc.canRecordWastage && !acc.canRequestAdjustment && !acc.canApproveAdjustment && !acc.canManageRecipes && !acc.canStocktake && acc.canViewStocktake && acc.reportScope === "FULL", "accountant is read only");
assert.ok(!wt.canViewStock && !wt.canRecordUsage && !wt.canRecordWastage && !wt.canRequestAdjustment && wt.reportScope === "NONE", "waiter has no stock rights");
console.log("restaurantLogic: all tests passed");

// ── bar tickets: a drink is not prepared, it goes waiting -> ready to serve -> served ──
{
  const bar = (r: string, a: string, b: string) => checkTransition(r, a, b, "BAR");
  bar("KITCHEN", "NOT_ATTENDED", "READY"); bar("KITCHEN", "READY", "SERVED"); bar("KITCHEN", "NOT_ATTENDED", "SERVED"); bar("WAITER", "READY", "SERVED");
  assert.throws(() => bar("KITCHEN", "NOT_ATTENDED", "ATTENDING"), /not prepared like a meal/, "no 'being prepared' for drinks");
  assert.throws(() => bar("WAITER", "NOT_ATTENDED", "SERVED"), (e: any) => e.status === 403, "a waiter still cannot skip ahead");
  assert.throws(() => bar("KITCHEN", "SERVED", "READY"), /cannot become/);
  assert.doesNotThrow(() => checkTransition("KITCHEN", "NOT_ATTENDED", "ATTENDING", "KITCHEN"), "the kitchen keeps its preparing step");
  assert.doesNotThrow(() => checkTransition("KITCHEN", "NOT_ATTENDED", "ATTENDING"), "a ticket without a station is the kitchen's");
}
console.log("restaurantLogic (bar flow): ok");
