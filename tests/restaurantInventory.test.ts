// Run: npx tsx tests/restaurantInventory.test.ts
// The inventory-control spec end to end over real HTTP: warehouse → restaurant transfer, the ledger, adjustments, recipes and
// consumption, stocktakes, order controls and the role-based dashboard. Both routers share one in-memory database.
import assert from "node:assert/strict";
import http from "node:http";
import { installFakeDb, T, ID, DEFAULTS, resetDb } from "./helpers/fakeDb";
installFakeDb();
Object.assign(DEFAULTS, { restaurantAdjustmentRequest: { status: "PENDING" }, restaurantDiscrepancy: { status: "OPEN" }, restaurantRefund: { status: "PENDING" }, restaurantStocktake: { status: "OPEN", blind: false }, restaurantReceipt: { isFinal: false }, warehouseInvoice: { status: "DRAFT" }, warehouseApproval: { status: "PENDING" }, restaurantOrder: { status: "NOT_ATTENDED", statusById: null, statusByName: null, statusAt: null }, restaurantSetting: { soundEnabled: true, currencySymbol: "₦", name: "Little Sicily" }, warehouseBatch: { status: "ACTIVE" }, warehouseOutlet: { isActive: true }, warehouseLocation: { isActive: true }, restaurantItem: { isAvailable: true, allergens: [], sortOrder: 0 }, restaurantTable: { isActive: true, sortOrder: 0 }, restaurantCategory: { isActive: true, sortOrder: 0 }, restaurantStockItem: { qty: 0, lowAt: 0 } });
const U = { admin: ID("admin"), mgr: ID("mgr"), acc: ID("acc"), waiter: ID("waiter"), kit: ID("kit"), kit2: ID("kit2"), whs: ID("whs"), whs2: ID("whs2") };
const OUTLET = ID("outlet"), OTHER_OUTLET = ID("outlet2");
const IMG = "https://img.example/photo.jpg";

const reset = () => {
  resetDb();
  T.user = [
    { id: U.admin, name: "Boss", role: "ADMIN", appAccess: [], email: "boss@x.com" }, { id: U.mgr, name: "Manny", role: "MANAGER", appAccess: ["RESTAURANT"], email: "m@x.com" },
    { id: U.acc, name: "Acc", role: "ACCOUNTANT", appAccess: [], email: "acc@x.com" }, { id: U.waiter, name: "Wendy", role: "WAITER", appAccess: ["RESTAURANT"], email: "w@x.com" },
    { id: U.kit, name: "Kit", role: "KITCHEN", appAccess: ["RESTAURANT"], email: "k@x.com" }, { id: U.kit2, name: "Kat", role: "KITCHEN", appAccess: ["RESTAURANT"], email: "k2@x.com" },
    { id: U.whs, name: "Precious", role: "WAREHOUSE", appAccess: ["WAREHOUSE"], email: "p@x.com" }, { id: U.whs2, name: "Other", role: "WAREHOUSE", appAccess: ["WAREHOUSE"], email: "o@x.com" },
  ];
  T.warehouseSetting = [{ id: "S", baseCurrency: "NGN", exchangeRateMode: "MANUAL", requiredUploads: [], expiryAlertDays: 60, defaultMarkupPct: 25, invoicePrefix: "WINV", useShelves: false }];
  T.warehouseLocation = [{ id: ID("loc"), code: "WH01", name: "Central", isActive: true }];
  T.warehouseProduct = [{ id: ID("p1"), name: "Mozzarella", sku: "MOZ", status: "ACTIVE", images: [IMG], packUnitName: "Pack", unitsPerCarton: 12, barcode: "123" }];
  T.warehouseBatch = [{ id: ID("b1"), productId: ID("p1"), sku: "MOZ", productName: "Mozzarella", batchNo: "B1", locationId: ID("loc"), locationName: "Central", qty: 100, costNgn: 400, status: "ACTIVE" }];
  T.warehouseOutlet = [{ id: OUTLET, name: "Little Sicily", type: "RESTAURANT", isActive: true }, { id: OTHER_OUTLET, name: "Other Kitchen", type: "RESTAURANT", isActive: true }];
  T.restaurantSetting = [{ id: ID("set"), key: "main", name: "Little Sicily", currencySymbol: "₦", soundEnabled: true, warehouseOutletId: OUTLET }];
  T.restaurantTable = [{ id: ID("t1"), name: "Table 1", seats: 4, isActive: true, sortOrder: 1 }];
  T.restaurantCategory = [{ id: ID("c1"), name: "Pizza", parentId: null, isActive: true, sortOrder: 1 }];
  T.restaurantItem = [{ id: ID("i1"), name: "Margherita", price: 5000, categoryId: ID("c1"), isAvailable: true, allergens: [], description: "x" }, { id: ID("i2"), name: "Cola", price: 1000, categoryId: ID("c1"), isAvailable: true, allergens: [], description: "x" }];
};

(async () => {
  const express = (await import("express")).default;
  const { errorHandler } = await import("../src/middlewares/errorHandler");
  const wh = (await import("../src/routes/warehouse.routes")).default, rs = (await import("../src/routes/restaurant.routes")).default;
  const { generateAccessToken } = await import("../src/utils/jwt");
  const app = express(); app.use(express.json()); app.use("/api/v1/warehouse", wh); app.use("/api/v1/restaurant", rs); app.use(errorHandler);
  const server = http.createServer(app); await new Promise<void>((r) => server.listen(0, r));
  const root = `http://127.0.0.1:${(server.address() as any).port}/api/v1`;
  const send = (area: "warehouse" | "restaurant") => async (who: string | null, method: string, url: string, body?: any) => {
    const u = T.user.find((x) => x.id === who); const headers: any = { "content-type": "application/json" };
    if (u) headers.authorization = `Bearer ${generateAccessToken({ userId: u.id, email: u.email, role: u.role })}`;
    const r = await fetch(`${root}/${area}${url}`, { method, headers, body: body && method !== "GET" ? JSON.stringify(body) : undefined });
    const text = await r.text(); let b: any = {}; try { b = JSON.parse(text); } catch { b = { text }; }
    return { status: r.status, body: b, data: b.data };
  };
  const W = send("warehouse"), R = send("restaurant");
  const batchTotal = () => T.warehouseBatch.reduce((a, b) => a + b.qty, 0);
  const stockOf = (name: string) => T.restaurantStockItem.find((s) => s.name === name)!;
  let r: any;

  // ═══════════════ ACCEPTANCE SCENARIO ═══════════════
  reset();
  // the restaurant keeps its OWN stock list; a warehouse product id is only an optional reference
  r = await R(U.mgr, "POST", "/stock", { name: "Mozzarella", unit: "pcs", lowAt: 5, warehouseProductId: ID("p1") }); assert.equal(r.status, 201); assert.equal(r.data.qty, 0);
  const moz = r.data;
  // suggestions only prefill the form: nothing is created and nothing is linked for quantity
  r = await R(U.mgr, "GET", "/suggestions?q=mozz"); assert.equal(r.status, 200); assert.ok(r.data[0].stockPrefill && r.data[0].stockPrefill.name === "Mozzarella"); assert.equal(T.restaurantStockItem.length, 1, "a suggestion creates nothing");

  // 1) 100 units in the warehouse; a 20-unit invoice is created and sent for approval
  assert.equal(batchTotal(), 100);
  r = await W(U.whs, "POST", "/invoices", { fromLocationId: ID("loc"), outletId: OUTLET, items: [{ productId: ID("p1"), sku: "MOZ", name: "Mozzarella", piecesPerUnit: 1, unitQty: 20, unitPrice: 500 }] }); assert.equal(r.status, 201); const inv = r.data;
  assert.equal(inv.toType, "RESTAURANT"); assert.equal(inv.status, "DRAFT");
  r = await W(U.whs, "POST", `/invoices/${inv.id}/dispatch`, {}); assert.equal(r.status, 400, "a draft cannot be dispatched");
  r = await W(U.whs, "POST", `/invoices/${inv.id}/submit`); assert.equal(r.status, 200);
  const approval = T.warehouseApproval.find((a) => a.action === "STORE_INVOICE")!; assert.ok(approval, "the invoice waits for the owner");
  r = await W(U.whs, "POST", `/invoices/${inv.id}/dispatch`, {}); assert.equal(r.status, 400, "waiting for approval cannot be dispatched");
  r = await W(U.whs, "POST", `/approvals/${approval.id}/approve`, {}); assert.equal(r.status, 403, "the preparer cannot approve");
  r = await W(U.admin, "POST", `/approvals/${approval.id}/approve`, { note: "ok" }); assert.equal(r.status, 200);
  let wi = T.warehouseInvoice[0]; assert.equal(wi.status, "APPROVED"); assert.equal(wi.lifecycle, "TRANSFER");
  assert.equal(batchTotal(), 100, "approval alone does not move stock"); assert.equal(stockOf("Mozzarella").qty, 0, "nor does it touch the restaurant");
  r = await R(U.kit, "GET", "/transfers"); assert.equal(r.data.length, 0, "an approved but not dispatched transfer is not yet at the restaurant");

  // 2) dispatch: the warehouse stock leaves; the invoice can no longer be edited
  r = await W(U.whs, "POST", `/invoices/${inv.id}/dispatch`, { note: "Packed by Precious" }); assert.equal(r.status, 200);
  wi = T.warehouseInvoice[0]; assert.equal(wi.status, "DISPATCHED"); assert.equal(batchTotal(), 80, "20 left the warehouse"); assert.equal(stockOf("Mozzarella").qty, 0, "but the restaurant has not counted anything in yet");
  assert.equal((await W(U.whs, "POST", `/invoices/${inv.id}/dispatch`, {})).status, 409, "duplicate dispatch is refused"); assert.equal(batchTotal(), 80);
  assert.equal((await W(U.whs, "PUT", `/invoices/${inv.id}`, { fromLocationId: ID("loc"), items: [] })).status, 400, "no silent edit after dispatch");
  assert.equal((await W(U.whs, "POST", `/invoices/${inv.id}/cancel`, {})).status, 400, "nor a cancellation");
  assert.deepEqual(wi.dispatchedItems.map((l: any) => l.pieces), [20], "the dispatched quantity is preserved on the invoice");
  r = await W(U.whs, "GET", "/transfers/outstanding"); assert.equal(r.data.length, 1, "dispatched but not received shows on the warehouse outstanding report");

  // 3) the restaurant receives 18 of 20 and records the 2-unit shortage
  r = await R(U.kit, "GET", "/transfers"); assert.equal(r.data.length, 1); assert.equal(r.data[0].sentPieces, 20);
  r = await R(U.kit, "GET", `/transfers/${inv.id}`); assert.equal(r.status, 200); assert.equal(r.data.transfer.items[0].suggestedStockItemId, moz.id, "matched through the optional reference");
  assert.equal((await R(U.waiter, "POST", `/transfers/${inv.id}/receive`, { lines: [{ lineIndex: 0, good: 18, reason: "x y z" }], isFinal: true })).status, 403, "waiters do not receive stock");
  assert.equal((await R(U.acc, "POST", `/transfers/${inv.id}/receive`, { lines: [{ lineIndex: 0, good: 18, reason: "x y z" }], isFinal: true })).status, 403, "accountant is read only");
  assert.equal((await R(U.kit, "POST", `/transfers/${inv.id}/receive`, { lines: [{ lineIndex: 0, good: 18 }], isFinal: true })).status, 400, "a shortage needs a reason");
  assert.equal(stockOf("Mozzarella").qty, 0, "a refused receipt changes nothing");
  const rk = "receipt-key-0001";
  r = await R(U.kit, "POST", `/transfers/${inv.id}/receive`, { idempotencyKey: rk, isFinal: true, lines: [{ lineIndex: 0, good: 18, reason: "Two boxes never arrived" }] }); assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(stockOf("Mozzarella").qty, 18, "restaurant stock rises by exactly what was counted in"); assert.equal(batchTotal(), 80, "the warehouse is untouched by the receipt");
  assert.equal(T.restaurantDiscrepancy.length, 1); assert.deepEqual([T.restaurantDiscrepancy[0].type, T.restaurantDiscrepancy[0].qty, T.restaurantDiscrepancy[0].status], ["SHORTAGE", 2, "OPEN"]);
  assert.equal(T.warehouseInvoice[0].status, "RECEIVED", "not closed while a discrepancy is open");
  r = await R(U.kit, "POST", `/transfers/${inv.id}/receive`, { idempotencyKey: rk, isFinal: true, lines: [{ lineIndex: 0, good: 18, reason: "Two boxes never arrived" }] }); assert.equal(r.status, 200, "a retried request replays"); assert.equal(stockOf("Mozzarella").qty, 18, "and never counts twice");
  assert.equal((await R(U.kit, "POST", `/transfers/${inv.id}/receive`, { idempotencyKey: "another-key-0002", isFinal: true, lines: [{ lineIndex: 0, good: 18, reason: "again" }] })).status, 409, "a second receipt on a received transfer is refused"); assert.equal(stockOf("Mozzarella").qty, 18);
  r = await W(U.whs, "GET", "/transfers/outstanding"); assert.equal(r.data.length, 0, "no longer outstanding once received");
  r = await W(U.whs, "GET", "/transfers/discrepancies"); assert.equal(r.data.summary.open, 1, "the warehouse sees the unresolved discrepancy");
  r = await W(U.whs, "GET", `/transfers/${inv.id}`); assert.ok(r.data.approvals.length >= 1 && r.data.receipts.length === 1, "approval history and receiving status are visible to the warehouse");

  // 4) the kitchen uses 3 and records 1 damaged
  r = await R(U.kit, "POST", `/stock/${moz.id}/usage`, { qty: 3, reason: "Pizzas" }); assert.equal(r.status, 201); assert.equal(stockOf("Mozzarella").qty, 15);
  assert.equal((await R(U.kit, "POST", `/stock/${moz.id}/wastage`, { qty: 1, category: "DAMAGED" })).status, 400, "a loss needs a reason");
  r = await R(U.kit, "POST", `/stock/${moz.id}/wastage`, { qty: 1, category: "DAMAGED", reason: "Torn pack in the fridge" }); assert.equal(r.status, 201, JSON.stringify(r.body)); assert.equal(stockOf("Mozzarella").qty, 14);
  assert.equal(batchTotal(), 80, "the warehouse never changed");

  // 5) stocktake: blind count, a variance, an explanation, the owner approves
  r = await R(U.mgr, "POST", "/stocktakes", { title: "Weekly count", blind: true, itemIds: [moz.id], assignedTo: [U.kit] }); assert.equal(r.status, 201, JSON.stringify(r.body)); const st = r.data;
  r = await R(U.kit, "GET", `/stocktakes/${st.id}`); assert.equal(r.status, 200); assert.equal(r.data.lines[0].expected, null, "a blind count hides the expected figure from the counter");
  assert.equal((await R(U.kit2, "POST", `/stocktakes/${st.id}/count`, { stockItemId: moz.id, qty: 13 })).status, 403, "only assigned counters count");
  r = await R(U.kit, "POST", `/stocktakes/${st.id}/count`, { stockItemId: moz.id, qty: 13 }); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(stockOf("Mozzarella").qty, 14, "counting never changes the system quantity");
  assert.equal((await R(U.kit, "POST", `/stocktakes/${st.id}/submit`, {})).status, 400, "a variance must be explained before submitting");
  r = await R(U.kit, "POST", `/stocktakes/${st.id}/explain`, { stockItemId: moz.id, explanation: "One pack leaked and was thrown away" }); assert.equal(r.status, 200);
  r = await R(U.kit, "POST", `/stocktakes/${st.id}/submit`, {}); assert.equal(r.status, 200); assert.equal(r.data.lines[0].expected, 14, "expected is revealed once submitted");
  assert.equal((await R(U.kit, "POST", `/stocktakes/${st.id}/approve`, {})).status, 403, "the kitchen cannot approve");
  assert.equal((await R(U.mgr, "POST", `/stocktakes/${st.id}/approve`, {})).status, 403, "a material variance is the owner's to approve"); assert.equal(stockOf("Mozzarella").qty, 14);
  r = await R(U.admin, "POST", `/stocktakes/${st.id}/approve`, { note: "Accepted" }); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(stockOf("Mozzarella").qty, 13, "approval posts the variance as a movement");
  assert.ok((await R(U.admin, "POST", `/stocktakes/${st.id}/approve`, {})).status >= 400, "approving twice is refused"); assert.equal(stockOf("Mozzarella").qty, 13, "never posted twice");
  assert.equal(batchTotal(), 80, "still no cross-system change"); assert.equal(T.warehouseInvoice[0].status, "RECEIVED");

  // 6) history and reports
  r = await R(U.acc, "GET", `/stock/movements?itemId=${moz.id}`); assert.equal(r.status, 200);
  assert.deepEqual(r.data.map((m: any) => m.type).sort(), ["DAMAGE", "RECEIPT", "STOCKTAKE_VARIANCE", "USAGE"], "four movements, none lost");
  r = await R(U.kit, "GET", `/stock/${moz.id}/audit`); assert.deepEqual([r.data.consistent, r.data.qty], [true, 13], "the ledger adds up to the balance");
  r = await R(U.kit, "GET", `/stock/movements?itemId=${moz.id}`); assert.ok(r.data.every((m: any) => !("unitCost" in m) && !("value" in m)), "the kitchen sees no money");
  r = await R(U.mgr, "GET", "/stock/reports?kind=stocktakes"); assert.equal(r.status, 200); assert.ok(JSON.stringify(r.data).includes("Mozzarella"), "the variance report names the item");
  r = await R(U.mgr, "GET", "/stock/reports?kind=wastage"); assert.equal(r.data.totals.entries, 1);
  assert.equal((await R(U.kit, "GET", "/stock/reports?kind=patterns")).status, 403, "pattern reports are not for the kitchen");
  // the discrepancy is resolved by the owner and the transfer closes
  const disc = T.restaurantDiscrepancy[0];
  assert.equal((await R(U.mgr, "POST", `/transfers/discrepancies/${disc.id}/resolve`, { resolution: "CREDIT_DUE", note: "Warehouse will credit 2" })).status, 403);
  r = await R(U.admin, "POST", `/transfers/discrepancies/${disc.id}/resolve`, { resolution: "CREDIT_DUE", note: "Warehouse will credit 2" }); assert.equal(r.status, 200); assert.equal(T.warehouseInvoice[0].status, "CLOSED"); assert.equal(stockOf("Mozzarella").qty, 13, "resolving never moves stock");
  console.log("  acceptance scenario ok");

  // ═══════════════ PARTIAL RECEIPT, DAMAGED, WRONG OUTLET ═══════════════
  reset();
  r = await R(U.mgr, "POST", "/stock", { name: "Mozzarella", unit: "pcs", warehouseProductId: ID("p1") }); const m2 = r.data;
  r = await W(U.whs, "POST", "/invoices", { fromLocationId: ID("loc"), outletId: OUTLET, items: [{ productId: ID("p1"), sku: "MOZ", name: "Mozzarella", piecesPerUnit: 1, unitQty: 20, unitPrice: 500 }] }); const i2 = r.data;
  await W(U.whs, "POST", `/invoices/${i2.id}/submit`); await W(U.admin, "POST", `/approvals/${T.warehouseApproval[0].id}/approve`, {});
  assert.equal((await W(U.whs, "POST", `/invoices/${i2.id}/dispatch`, { lines: [{ index: 0, pieces: 15 }] })).status, 400, "sending short needs a reason");
  assert.equal((await W(U.whs, "POST", `/invoices/${i2.id}/dispatch`, { lines: [{ index: 0, pieces: 25 }], note: "more please" })).status, 400, "cannot dispatch more than invoiced");
  assert.equal((await W(U.whs, "POST", `/invoices/${i2.id}/dispatch`, { lines: [{ index: 0, pieces: 15 }], note: "Only 15 packed" })).status, 200); assert.equal(batchTotal(), 85);
  r = await R(U.kit, "POST", `/transfers/${i2.id}/receive`, { lines: [{ lineIndex: 0, good: 10 }] }); assert.equal(r.status, 201); assert.equal(T.warehouseInvoice[0].status, "PARTIALLY_RECEIVED"); assert.equal(stockOf("Mozzarella").qty, 10); assert.equal(T.restaurantDiscrepancy.length, 0, "a partial receipt is not a shortage yet");
  assert.equal((await R(U.kit, "POST", `/transfers/${i2.id}/receive`, { isFinal: true, lines: [{ lineIndex: 0, good: 4, damaged: 1 }] })).status, 400, "damage needs a reason and a photo");
  assert.equal((await R(U.kit, "POST", `/transfers/${i2.id}/receive`, { isFinal: true, lines: [{ lineIndex: 0, good: 4, damaged: 1, reason: "Crushed box", evidenceUrls: ["http://not-secure/x.jpg"] }] })).status, 400, "evidence must be https");
  r = await R(U.kit, "POST", `/transfers/${i2.id}/receive`, { isFinal: true, lines: [{ lineIndex: 0, good: 4, damaged: 1, reason: "Crushed box", evidenceUrls: [IMG] }] }); assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(stockOf("Mozzarella").qty, 14, "damaged units never enter stock"); assert.equal(T.warehouseInvoice[0].status, "RECEIVED"); assert.equal(T.restaurantReceipt.length, 2, "each receipt is kept; the first one is never rewritten");
  assert.deepEqual(T.restaurantDiscrepancy.map((d) => d.type), ["DAMAGED"], "the dispatched 15 were all accounted for (10 + 4 + 1)");
  // another restaurant's transfer is not visible to this one
  T.warehouseInvoice.push({ ...T.warehouseInvoice[0], id: ID("foreign"), outletId: OTHER_OUTLET, status: "DISPATCHED" });
  assert.equal((await R(U.kit, "GET", `/transfers/${ID("foreign")}`)).status, 404, "transfers for another outlet are not this restaurant's"); void m2;
  console.log("  partial/damaged ok");

  // ═══════════════ PERMISSIONS, REQUESTS AND IDEMPOTENCY ═══════════════
  reset();
  r = await R(U.admin, "POST", "/stock", { name: "Flour", unit: "kg", qty: 10, costPerUnit: 1000 }); const fl = r.data; assert.equal(fl.qty, 10);
  for (const [who, code] of [[U.waiter, 403], [U.acc, 403]] as const) assert.equal((await R(who, "POST", `/stock/${fl.id}/usage`, { qty: 1 })).status, code, `${who} cannot record usage`);
  assert.equal((await R(U.waiter, "GET", "/stock")).status, 403); assert.equal((await R(U.acc, "GET", "/stock")).status, 200, "accountant can view stock");
  assert.equal((await R(U.acc, "POST", `/stock/${fl.id}/wastage`, { qty: 1, category: "SPOILAGE", reason: "gone off" })).status, 403);
  assert.equal((await R(U.acc, "POST", "/stock/adjustment-requests", { itemId: fl.id, delta: 1, reason: "x y z" })).status, 403);
  // idempotency: the same key twice is one movement
  const k = "usage-key-12345"; await R(U.kit, "POST", `/stock/${fl.id}/usage`, { qty: 2, reason: "bread", idempotencyKey: k }); r = await R(U.kit, "POST", `/stock/${fl.id}/usage`, { qty: 2, reason: "bread", idempotencyKey: k });
  assert.equal(r.status, 200); assert.equal(stockOf("Flour").qty, 8, "a retried request never counts twice"); assert.equal(T.restaurantStockMovement.filter((m) => m.type === "USAGE").length, 1);
  // concurrency: two simultaneous uses of 6 from 8 — exactly one wins and the balance never goes negative
  const [a, b] = await Promise.all([R(U.kit, "POST", `/stock/${fl.id}/usage`, { qty: 6, reason: "a" }), R(U.kit2, "POST", `/stock/${fl.id}/usage`, { qty: 6, reason: "b" })]);
  assert.deepEqual([a.status, b.status].filter((s) => s < 300).length, 1, `one concurrent use wins: ${a.status}/${b.status}`); assert.equal(stockOf("Flour").qty, 2); assert.equal(ledgerOk(fl.id), true);
  // the kitchen cannot adjust directly; it asks, and the owner decides
  assert.equal((await R(U.kit, "POST", `/stock/${fl.id}/adjust`, { delta: 5, reason: "x y z" })).status, 403);
  r = await R(U.kit, "POST", "/stock/adjustment-requests", { itemId: fl.id, delta: 5, reason: "Found a sack in the dry store" }); assert.equal(r.status, 201, JSON.stringify(r.body)); const req = r.data; assert.equal(stockOf("Flour").qty, 2, "a request changes nothing");
  assert.equal((await R(U.kit, "POST", `/stock/adjustment-requests/${req.id}/approve`, {})).status, 403, "a requester cannot approve their own");
  assert.equal((await R(U.mgr, "POST", `/stock/adjustment-requests/${req.id}/approve`, {})).status, 403, "a manager is not an approver");
  r = await R(U.mgr, "POST", "/stock/adjustment-requests", { itemId: fl.id, delta: -1, reason: "Counted one short" }); const req2 = r.data; assert.equal(r.status, 201);
  r = await R(U.kit, "GET", "/stock/adjustment-requests"); assert.deepEqual(r.data.map((x: any) => x.id), [req.id], "the kitchen only sees its own requests");
  r = await R(U.admin, "POST", `/stock/adjustment-requests/${req.id}/approve`, { note: "Verified" }); assert.equal(r.status, 200); assert.equal(stockOf("Flour").qty, 7);
  const mv = T.restaurantStockMovement.at(-1)!; assert.equal(mv.type, "ADJUSTMENT"); assert.equal(mv.requestedByName ?? mv.requestedBy ? true : false, true, "the movement carries who asked"); assert.ok(mv.approvedBy, "and who approved");
  assert.equal((await R(U.admin, "POST", `/stock/adjustment-requests/${req.id}/approve`, {})).status >= 400, true, "approving twice is refused"); assert.equal(stockOf("Flour").qty, 7);
  r = await R(U.admin, "POST", `/stock/adjustment-requests/${req2.id}/reject`, { note: "Recount first" }); assert.equal(r.status, 200); assert.equal(stockOf("Flour").qty, 7);
  r = await R(U.admin, "POST", `/stock/${fl.id}/adjust`, { delta: -1, reason: "Owner correction" }); assert.equal(r.status, 201); assert.equal(stockOf("Flour").qty, 6);
  r = await R(U.admin, "POST", `/stock/movements/${mv.id}/reverse`, { reason: "Entered on the wrong item" }); assert.equal(r.status, 201); assert.equal(stockOf("Flour").qty, 1, "reversal is a new entry, the original stays");
  assert.equal((await R(U.admin, "POST", `/stock/movements/${mv.id}/reverse`, { reason: "again again" })).status >= 400, true, "one reversal per movement");
  assert.equal((await R(U.kit, "PUT", `/stock/${fl.id}`, { qty: 99 })).status, 403); assert.equal((await R(U.mgr, "PUT", `/stock/${fl.id}`, { qty: 99 })).status, 400, "a quantity is never overwritten");
  // archive instead of delete once there is history
  assert.equal((await R(U.mgr, "DELETE", `/stock/${fl.id}`)).data.archived, true); assert.equal(T.restaurantStockItem.length, 1); assert.equal((await R(U.mgr, "GET", "/stock")).data.length, 0, "archived items leave the list"); assert.equal(T.restaurantStockMovement.length > 0, true, "history is kept");
  console.log("  permissions/idempotency/concurrency ok");

  // ═══════════════ RECIPES AND ORDER CONSUMPTION ═══════════════
  reset();
  const cheese = (await R(U.admin, "POST", "/stock", { name: "Cheese", unit: "kg", qty: 5, costPerUnit: 4000 })).data, cola = (await R(U.admin, "POST", "/stock", { name: "Cola", unit: "pcs", qty: 24, costPerUnit: 300 })).data;
  assert.equal((await R(U.kit, "POST", `/recipes/${ID("i1")}`, { lines: [{ stockItemId: cheese.id, qty: 100, unit: "g" }] })).status, 403, "the kitchen does not manage recipes");
  r = await R(U.mgr, "POST", `/recipes/${ID("i1")}`, { lines: [{ stockItemId: cheese.id, qty: 100, unit: "g" }] }); assert.equal(r.status, 201); assert.equal(r.data.version, 1);
  r = await R(U.mgr, "POST", `/recipes/${ID("i1")}`, { lines: [{ stockItemId: cheese.id, qty: 150, unit: "g" }], effectiveFrom: new Date(Date.now() + 86_400_000 * 30).toISOString() }); assert.equal(r.data.version, 2, "an edit is a new version");
  assert.equal(T.restaurantRecipe.length, 2); assert.equal(T.restaurantRecipe[0].lines[0].qty, 100, "the old version is untouched");
  assert.equal((await R(U.mgr, "POST", `/recipes/${ID("i1")}`, { lines: [{ stockItemId: cheese.id, qty: 1, unit: "ml" }] })).status, 400, "weight cannot be a volume");
  assert.equal((await R(U.mgr, "PUT", `/items/${ID("i2")}/tracking`, { trackingMode: "DIRECT_STOCK_TRACKED", directStockItemId: cola.id, directQtyPerSale: 1 })).status, 200);
  r = await R(U.mgr, "PUT", "/settings", {}); void r;
  await R(U.admin, "PUT", "/settings", { consumeAt: "ATTENDING" });
  r = await R(U.waiter, "POST", "/orders", { tableId: ID("t1"), customerName: "Ada", items: [{ itemId: ID("i1"), qty: 2 }, { itemId: ID("i2"), qty: 3 }] }); assert.equal(r.status, 201); const o1 = r.data;
  assert.equal(stockOf("Cheese").qty, 5, "nothing is consumed before the kitchen starts");
  r = await R(U.kit, "PATCH", `/orders/${o1.id}/status`, { status: "ATTENDING" }); assert.equal(r.status, 200);
  assert.equal(stockOf("Cheese").qty, 4.8, "2 pizzas × 100 g, using the recipe version in force"); assert.equal(stockOf("Cola").qty, 21);
  assert.equal(T.restaurantConsumption.length, 1); assert.equal(T.restaurantConsumption[0].lines[0].recipeVersion, 1, "the recipe version is recorded");
  await R(U.kit, "PATCH", `/orders/${o1.id}/status`, { status: "ATTENDING" }); await R(U.kit, "PATCH", `/orders/${o1.id}/status`, { status: "READY" });
  assert.equal(stockOf("Cheese").qty, 4.8, "a repeated or later status never deducts twice"); assert.equal(T.restaurantConsumption.length, 1);
  assert.equal(T.restaurantOrderEvent.filter((e) => String(e.orderId) === String(o1.id)).length >= 3, true, "every status change is in the history");
  // cancellation after preparation: reason required, flagged for review, stock not restored by itself
  r = await R(U.waiter, "POST", "/orders", { tableId: ID("t1"), customerName: "Bo", items: [{ itemId: ID("i1"), qty: 1 }] }); const o2 = r.data; await R(U.kit, "PATCH", `/orders/${o2.id}/status`, { status: "ATTENDING" }); assert.equal(stockOf("Cheese").qty, 4.7);
  assert.equal((await R(U.mgr, "PATCH", `/orders/${o2.id}/status`, { status: "CANCELLED" })).status, 400, "a cancellation needs a reason");
  r = await R(U.mgr, "PATCH", `/orders/${o2.id}/status`, { status: "CANCELLED", reason: "Guest left before it came" }); assert.equal(r.status, 200); assert.equal(r.data.cancelledAfterPrep, true); assert.equal(r.data.cancelReview, "PENDING"); assert.equal(stockOf("Cheese").qty, 4.7, "consumed ingredients are not automatically restored");
  assert.equal((await R(U.kit, "POST", `/orders/${o2.id}/cancel-review`, { note: "ok" })).status, 403); assert.equal((await R(U.mgr, "POST", `/orders/${o2.id}/cancel-review`, { note: "Waiter confirmed" })).status, 403, "managers cancel, so the owner reviews"); r = await R(U.admin, "POST", `/orders/${o2.id}/cancel-review`, { note: "Waiter confirmed" }); assert.equal(r.status, 200); assert.equal(T.restaurantOrder.find((o) => o.id === o2.id)!.cancelReview, "REVIEWED");
  // discounts and refunds are controlled and recorded
  await R(U.kit, "PATCH", `/orders/${o1.id}/status`, { status: "SERVED" }); r = await R(U.waiter, "GET", "/orders"); void r;
  assert.equal((await R(U.waiter, "POST", `/orders/${o1.id}/discount`, { percent: 5, reason: "Regular" })).status, 403, "waiters cannot discount");
  assert.equal((await R(U.mgr, "POST", `/orders/${o1.id}/discount`, { percent: 30, reason: "Regular guest" })).status, 403, "over the limit is the owner's call");
  r = await R(U.mgr, "POST", `/orders/${o1.id}/discount`, { percent: 10, reason: "Regular guest" }); assert.equal(r.status, 200); assert.equal(T.restaurantOrder.find((o) => o.id === o1.id)!.discountAmount, 1300, "10% of ₦13,000");
  r = await R(U.mgr, "POST", `/orders/${o1.id}/refund`, { amount: 1000, reason: "Cold pizza" }); assert.equal(r.status, 201); const rf = r.data; assert.equal(rf.status, "PENDING");
  assert.equal((await R(U.mgr, "POST", `/refunds/${rf.id}/approve`, {})).status, 403, "a manager cannot approve their own refund request"); assert.equal((await R(U.admin, "POST", `/refunds/${rf.id}/approve`, {})).status, 200);
  assert.equal(T.restaurantOrder.find((o) => o.id === o1.id)!.refundedAmount, 1000);
  r = await R(U.acc, "GET", "/reports"); assert.equal(r.status, 200); assert.deepEqual([r.data.totals.sales, r.data.totals.discounts, r.data.totals.refunds, r.data.totals.net], [13000, 1300, 1000, 10700], "reports show gross, discounts, refunds and net");
  console.log("  recipes/orders ok");

  // ═══════════════ ROLE-BASED DASHBOARD ═══════════════
  r = await R(U.waiter, "GET", "/dashboard"); assert.equal(r.status, 200); assert.ok(r.data.mine && !r.data.sales && !r.data.stock && !r.data.losses, "a waiter sees only their own tickets");
  r = await R(U.kit, "GET", "/dashboard"); assert.ok(r.data.operations && r.data.stock && !r.data.sales && !r.data.approvals); assert.ok(!JSON.stringify(r.data).match(/costPerUnit|"value":\s*\d/), "the kitchen sees no money");
  r = await R(U.acc, "GET", "/dashboard"); assert.ok(r.data.sales && r.data.stock && r.data.losses && !r.data.approvals, "the accountant sees the numbers but nothing to approve");
  r = await R(U.mgr, "GET", "/dashboard"); assert.ok(r.data.sales && r.data.patterns && r.data.operations && !r.data.approvals);
  r = await R(U.waiter, "GET", "/notifications"); assert.equal(r.status, 200); assert.equal(r.data.total, 0, "the waiter's bell is empty");
  r = await R(U.admin, "GET", "/notifications"); assert.equal(r.status, 200); assert.ok(Array.isArray(r.data.items) && typeof r.data.count === "number", "the owner's bell loads");
  r = await R(U.kit, "GET", "/notifications"); assert.ok(!r.data.items.some((x: any) => x.quick), "the kitchen is never offered an approve button");
  await R(U.kit, "POST", "/stock/adjustment-requests", { itemId: cola.id, delta: 2, reason: "Found a crate" });
  r = await R(U.admin, "GET", "/dashboard"); assert.ok(r.data.approvals && r.data.sales && r.data.patterns); assert.equal(r.data.approvals.adjustments, 1, "the owner sees what is waiting for a decision"); assert.equal(r.data.approvals.refunds, 0);
  assert.equal((await R(null, "GET", "/dashboard")).status, 401);
  console.log("  dashboard ok");

  // ═══════════════ LEDGER AUDIT ACROSS EVERYTHING ═══════════════
  for (const s of T.restaurantStockItem) assert.equal(ledgerOk(s.id), true, `${s.name}: the history adds up to the balance`);
  server.close(); console.log("restaurantInventory: all tests passed");
})().catch((e) => { console.error(e); process.exit(1); });

function ledgerOk(itemId: string) {
  const { ledgerProblems } = require("../src/lib/restaurantStock");
  const item = T.restaurantStockItem.find((s) => s.id === itemId)!; const rows = T.restaurantStockMovement.filter((m) => String(m.itemId) === String(itemId));
  const p = ledgerProblems(rows, item.qty); if (p.length) console.error(item.name, p); return p.length === 0;
}
