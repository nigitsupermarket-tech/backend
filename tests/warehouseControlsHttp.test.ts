// Run: npx tsx tests/warehouseControlsHttp.test.ts
// Real HTTP → router → access guard → controllers → services, in-memory Prisma with failure injection.
import assert from "node:assert/strict";
import path from "node:path";
import http from "node:http";

const stub = (id: string, exports: any) => { const p = require.resolve(id); require.cache[p] = { id: p, filename: p, loaded: true, children: [], paths: [], path: path.dirname(p), exports } as any; };
type Row = Record<string, any>;
const T: Record<string, Row[]> = {};
const MODELS = ["user","warehouseSetting","purchaseOrder","warehouseLocation","warehouseBatch","warehouseMovement","warehouseInvoice","warehouseApproval","attachment","product","warehouseProduct","inventoryLog","siteSetting","warehouseBin","priceProposal","warehouseProductPrice","warehouseImport","category","brand","warehouseSnapshot","warehouseActivity","warehouseGrn","warehouseStocktake","warehouseStocktakeLine","approvalLink","supplier","unitType","surchargeRule","warehouseRoute","warehouseOutlet","pricingRule","exchangeRate"];
const DEFAULTS: Record<string, Row> = { warehouseApproval: { status: "PENDING", attempts: 0 }, warehouseBatch: { status: "ACTIVE" }, attachment: { confirmed: true }, warehouseLocation: { isActive: true } };
let seq = 0;
const FAIL: Record<string, number> = {}; // "model.op" → number of upcoming calls that must throw
const NTH: Record<string, number> = {}; const CALLS: Record<string, number> = {}; // fail exactly the Nth call from now
const maybeFail = (k: string) => { if (NTH[k] !== undefined) { CALLS[k] = (CALLS[k] ?? 0) + 1; if (CALLS[k] === NTH[k]) { delete NTH[k]; throw new Error(`injected failure at ${k} #${CALLS[k]}`); } } if ((FAIL[k] ?? 0) > 0) { FAIL[k]--; throw new Error(`injected failure at ${k}`); } };
const mv = (rv: any, v: any) => (v && typeof v === "object" && !(v instanceof Date) && !Array.isArray(v) ? (("in" in v ? v.in.includes(rv) : true) && ("gt" in v ? rv > v.gt : true) && ("gte" in v ? rv >= v.gte : true) && ("lt" in v ? rv < v.lt : true) && ("lte" in v ? rv <= v.lte : true) && ("not" in v ? rv !== v.not : true)) : rv === v);
const match = (r: Row, w: Row = {}) => Object.entries(w).every(([k, v]) => k === "OR" ? true : mv(r[k], v));
const apply = (r: Row, d: Row) => { for (const [k, v] of Object.entries(d)) r[k] = v && typeof v === "object" && !(v instanceof Date) && !Array.isArray(v) && "set" in v ? (v as any).set : v; };
const model = (n: string) => ({
  findFirst: async ({ where }: any = {}) => T[n].find((r) => match(r, where)) ?? null,
  findMany: async ({ where }: any = {}) => T[n].filter((r) => match(r, where)),
  findUnique: async ({ where }: any) => T[n].find((r) => match(r, where)) ?? null,
  count: async ({ where }: any = {}) => T[n].filter((r) => match(r, where)).length,
  createMany: async ({ data }: any) => { maybeFail(`${n}.create`); for (const d of data) T[n].push({ id: `${n}${++seq}`, createdAt: new Date(), ...(DEFAULTS[n] ?? {}), ...d }); return { count: data.length }; },
  create: async ({ data }: any) => { maybeFail(`${n}.create`); const row = { id: `${n}${++seq}`, createdAt: new Date(), ...(DEFAULTS[n] ?? {}), ...data }; T[n].push(row); return row; },
  update: async ({ where, data }: any) => { maybeFail(`${n}.update`); const r = T[n].find((x) => match(x, where)); if (!r) throw Object.assign(new Error("nf"), { code: "P2025" }); apply(r, data); return r; },
  updateMany: async ({ where, data }: any) => { const rows = T[n].filter((r) => match(r, where)); rows.forEach((r) => apply(r, data)); return { count: rows.length }; },
  delete: async ({ where }: any) => { const i = T[n].findIndex((r) => match(r, where)); if (i < 0) throw new Error("nf"); T[n].splice(i, 1); return {}; },
});
const fake: any = new Proxy({}, { get: (_t, k: string) => k === "$transaction" ? (fn: any) => fn(fake) : MODELS.includes(k) ? model(k) : undefined });
stub("@prisma/client", { Prisma: { PrismaClientKnownRequestError: class extends Error {}, PrismaClientValidationError: class extends Error {} }, PrismaClient: class {} });
stub("../src/config/database", { __esModule: true, default: fake });

const CAT = "69e5aa4f40cdaab22a0a1b02";
const mkPo = (over: Row = {}) => ({ id: "PO1", poNumber: "PO-1", supplierName: "Mirato", status: "APPROVED", currency: "NGN", exchangeRate: 1, attachmentIds: [], surcharges: [], items: [{ productId: "P1", sku: "S1", name: "Foam", unitName: "Carton", piecesPerUnit: 10, unitQty: 10, unitCost: 10, receivedPieces: 0 }], ...over });
const reset = () => {
  for (const m of MODELS) T[m] = [];
  for (const k of Object.keys(FAIL)) delete FAIL[k];
  for (const k of Object.keys(NTH)) delete NTH[k]; for (const k of Object.keys(CALLS)) delete CALLS[k];
  T.warehouseSetting = [{ id: "S", baseCurrency: "NGN", requiredUploads: [], useShelves: true, evidenceRequired: [], requireVerification: false, locationAccess: false }];
  T.user = [
    { id: "ADM", name: "Boss", role: "ADMIN", appAccess: [], email: "boss@x.com" },
    { id: "MGR", name: "Manager", role: "MANAGER", appAccess: ["WAREHOUSE"], warehouseLocationIds: [] },
    { id: "MG2", name: "Manager Two", role: "MANAGER", appAccess: ["WAREHOUSE"], warehouseLocationIds: [] },
    { id: "WHS", name: "Precious", role: "WAREHOUSE", appAccess: ["WAREHOUSE"], warehouseLocationIds: [] },
    { id: "STF", name: "Staff", role: "STAFF", appAccess: ["WAREHOUSE"], warehouseLocationIds: [] },
    { id: "ACC", name: "Acc", role: "ACCOUNTANT", appAccess: [] },
  ];
  T.warehouseLocation = [{ id: "L1", code: "WH01", name: "Central", isActive: true }, { id: "L2", code: "WH02", name: "Depot", isActive: true }];
  T.product = [{ id: "P1", name: "Foam", sku: "S1", price: 100, stockQuantity: 0, categoryId: CAT }, { id: "P2", name: "Cheese", sku: "S2", price: 300, stockQuantity: 0, categoryId: CAT }];
  T.warehouseProduct = T.product.map((p: any) => ({ ...p, status: "ACTIVE" })); T.product.forEach((p: any) => { p.warehouseProductId = p.id; });
  T.purchaseOrder = [mkPo()];
  T.siteSetting = [{ id: "SS", adminNotificationEmails: [] }];
};
const batch = (o: Row = {}) => { const b = { id: `B${++seq}`, productId: "P1", sku: "S1", productName: "Foam", batchNo: "B1", locationId: "L1", locationName: "Central", qty: 100, costNgn: 10, status: "ACTIVE", ...o }; T.warehouseBatch.push(b); return b; };

(async () => {
  const express = (await import("express")).default;
  const { errorHandler } = await import("../src/middlewares/errorHandler");
  const routes = (await import("../src/routes/warehouse.routes")).default;
  const { generateAccessToken } = await import("../src/utils/jwt");
  const svc = await import("../src/services/warehouse.service");
  const { buildApprovalDeps } = await import("../src/services/approvalLinkDecision.service");
  const app = express(); app.use(express.json()); app.use("/api/v1/warehouse", routes); app.use(errorHandler);
  const server = http.createServer(app); await new Promise<void>((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${(server.address() as any).port}/api/v1/warehouse`;
  const call = async (who: string | null, method: string, url: string, body?: any) => {
    const u = T.user.find((x) => x.id === who);
    const headers: any = { "content-type": "application/json" };
    if (u) headers.authorization = `Bearer ${generateAccessToken({ userId: u.id, email: `${u.id}@x.com`, role: u.role })}`;
    const r = await fetch(base + url, { method, headers, body: body ? JSON.stringify(body) : undefined });
    const text = await r.text(); let b: any = {}; try { b = JSON.parse(text); } catch { b = { text }; }
    return { status: r.status, body: b };
  };
  const approve = (id: string, who = "ADM") => call(who, "POST", `/approvals/${id}/approve`);
  const recv = (who: string, lines: any[], extra: Row = {}) => call(who, "POST", "/purchase-orders/PO1/receive", { locationId: "L1", lines, ...extra });
  const line = (pieces: number, batchNo = "B1", itemIndex = 0) => ({ itemIndex, pieces, batchNo });

  // ═══ 1) approval state machine ═══
  reset(); let b1 = batch();
  let r = await call("STF", "POST", "/adjustments", { batchId: b1.id, delta: -4, type: "ADJUSTMENT", reason: "Count correction" });
  assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.data.status, "PENDING_APPROVAL");
  const apId = r.body.data.approvalId;
  assert.equal(T.warehouseApproval[0].status, "PENDING");
  assert.ok(T.warehouseApproval[0].details?.facts?.length > 3, "request carries full details for the approver");
  assert.equal((await approve(apId, "STF")).status, 403);
  assert.equal((await approve(apId, "MGR")).status, 403, "managers do not approve stock");
  assert.equal(b1.qty, 100, "nothing moved before approval");
  r = await approve(apId); assert.equal(r.status, 200);
  const ap = T.warehouseApproval[0];
  assert.deepEqual([ap.status, ap.attempts, !!ap.appliedAt], ["APPLIED", 1, true]);
  assert.equal(b1.qty, 96);
  const mvA = T.warehouseMovement[0];
  assert.deepEqual([mvA.approvalId, mvA.requestedBy, mvA.requestedByName, mvA.approvedBy, mvA.approvedByName, mvA.performedBy, mvA.qtyBefore, mvA.qtyAfter], [apId, "STF", "Staff", "ADM", "Boss", "ADM", 100, 96], "ledger names requester, approver, request and balances");
  assert.equal((await approve(apId)).status, 400, "double approval refused");
  assert.equal(b1.qty, 96, "…and nothing applied twice");

  // concurrent approvals: exactly one wins
  reset(); b1 = batch();
  await call("STF", "POST", "/adjustments", { batchId: b1.id, delta: -10, type: "ADJUSTMENT", reason: "Count correction" });
  const both = await Promise.all([approve(T.warehouseApproval[0].id), approve(T.warehouseApproval[0].id)]);
  assert.ok(both.every((x) => [200, 400, 409].includes(x.status)));
  assert.equal(both.filter((x) => x.status === 200).length, 1, "one decision wins");
  assert.equal(b1.qty, 90, "applied exactly once");
  assert.equal(T.warehouseMovement.length, 1);

  // failure → FAILED with a reason → retry succeeds → still applied once
  reset(); b1 = batch();
  await call("STF", "POST", "/adjustments", { batchId: b1.id, delta: -50, type: "ADJUSTMENT", reason: "Count correction" });
  b1.qty = 20; // stock moved meanwhile
  r = await approve(T.warehouseApproval[0].id); assert.ok(r.status >= 400);
  assert.deepEqual([T.warehouseApproval[0].status, /not enough|Cannot|only/i.test(T.warehouseApproval[0].failureReason)], ["FAILED", true]);
  assert.equal((await call("ADM", "GET", "/approvals/pending-count")).body.data.count, 1, "a failed request still needs a decision");
  b1.qty = 100;
  assert.equal((await approve(T.warehouseApproval[0].id)).status, 200, "retry from FAILED");
  assert.deepEqual([T.warehouseApproval[0].status, b1.qty, T.warehouseMovement.length], ["APPLIED", 50, 1]);
  // reject from FAILED
  reset(); b1 = batch();
  await call("STF", "POST", "/adjustments", { batchId: b1.id, delta: -50, type: "ADJUSTMENT", reason: "Count correction" });
  b1.qty = 20; await approve(T.warehouseApproval[0].id);
  assert.equal((await call("ADM", "POST", `/approvals/${T.warehouseApproval[0].id}/reject`, { note: "no longer needed" })).status, 200);
  assert.equal(T.warehouseApproval[0].status, "REJECTED");

  // interrupted AFTER the transaction committed (worker died before writing APPLIED): approving again must not re-apply
  reset(); b1 = batch();
  await call("STF", "POST", "/adjustments", { batchId: b1.id, delta: -10, type: "ADJUSTMENT", reason: "Count correction" });
  const crashed = T.warehouseApproval[0];
  await approve(crashed.id); // applied: batch 90, movement stamped
  Object.assign(crashed, { status: "PROCESSING", processingAt: new Date(Date.now() - 10 * 60 * 1000), appliedAt: null }); // pretend the process died right there
  assert.equal(b1.qty, 90);
  assert.equal((await approve(crashed.id)).status, 200, "stale PROCESSING is recoverable");
  assert.deepEqual([crashed.status, b1.qty, T.warehouseMovement.length], ["APPLIED", 90, 1], "recovered without double-deducting");
  // a FRESH processing claim is someone else's work
  Object.assign(crashed, { status: "PROCESSING", processingAt: new Date() });
  assert.equal((await approve(crashed.id)).status, 400);
  assert.equal(b1.qty, 90);
  // legacy rows
  crashed.status = "APPROVED";
  assert.equal((await approve(crashed.id)).status, 400, "old APPROVED rows are final");

  // no self-approval for restricted roles (delete requests are the one thing managers approve)
  reset();
  T.warehouseApproval = [{ id: "AP9", action: "DELETE_RECORD", status: "PENDING", summary: "Delete", payload: {}, requestedBy: "MGR", requestedByName: "Manager", requestedByRole: "MANAGER", attempts: 0 }];
  assert.equal((await approve("AP9", "MGR")).status, 403, "a manager cannot approve their own request");

  // ═══ 2) opening-stock import: interruption at every stage ═══
  const importRows = [
    { rowNo: 2, code: "S1", name: "Foam", qty: 20, price: 100, cost: 5, group: "G", batchNo: "OPEN-1", expiry: null, shelf: null, line: null, flags: [] },
    { rowNo: 3, code: "S2", name: "Cheese", qty: 7, price: 300, cost: 9, group: "G", batchNo: "OPEN-2", expiry: null, shelf: null, line: null, flags: [] },
  ];
  const mkImport = () => { reset(); T.warehouseImport = [{ id: "IM1", number: "IMP-1", kind: "STOCK", sourceType: "FIRST_IMPORT", template: "WAREHOUSE_STOCK", status: "PREVIEW", reason: "Moving off the old system", locationId: "L1", options: { selected: [2, 3], createMissing: false, usePriceForNew: false, categoryMap: {} }, rows: importRows }]; };
  const runImport = async () => { await svc.submitAction("IMPORT", { importId: "IM1" }, { id: "ADM", name: "Boss", role: "ADMIN" }); return T.warehouseApproval[T.warehouseApproval.length - 1].id; };
  const assertImportComplete = (label: string) => {
    assert.equal(T.warehouseBatch.length, 2, `${label}: no duplicate batches`);
    assert.equal(T.warehouseMovement.filter((m) => m.type === "OPENING_BALANCE").length, 2, `${label}: every batch has exactly one OPENING_BALANCE movement`);
    for (const bt of T.warehouseBatch) assert.equal(T.warehouseMovement.filter((m) => m.batchId === bt.id).length, 1, `${label}: ${bt.productName}`);
    assert.deepEqual(T.warehouseBatch.map((x) => x.qty).sort((a, b) => a - b), [7, 20], `${label}: quantities counted once`);
    assert.equal(T.warehouseImport[0].status, "APPLIED", label);
    assert.equal(T.warehouseApproval[0].status, "APPLIED", label);
  };
  // (a) clean run
  mkImport(); let iid = await runImport(); assert.equal((await approve(iid)).status, 200); assertImportComplete("clean");
  // (b) THE BUG: batch saved, movement creation fails → retry must create the movement, not skip the line
  mkImport(); iid = await runImport(); FAIL["warehouseMovement.create"] = 1;
  assert.ok((await approve(iid)).status >= 400);
  assert.equal(T.warehouseApproval[0].status, "FAILED"); assert.equal(T.warehouseBatch.length, 2); assert.equal(T.warehouseMovement.length, 0, "batches saved but their movements were not — the old bug's state; the retry must write the movements, not skip the lines");
  assert.equal(T.warehouseImport[0].status, "PENDING_APPROVAL", "not marked applied");
  assert.equal((await approve(iid)).status, 200); assertImportComplete("batch-then-movement failure");
  // (c) failure on the very first batch write
  mkImport(); iid = await runImport(); FAIL["warehouseBatch.create"] = 1;
  assert.ok((await approve(iid)).status >= 400); assert.equal(T.warehouseBatch.length, 0, "the bulk batch write failed as a whole");
  assert.equal((await approve(iid)).status, 200); assertImportComplete("first batch failure");
  // (e) everything written but the final status update fails
  mkImport(); iid = await runImport(); FAIL["warehouseImport.update"] = 1;
  assert.ok((await approve(iid)).status >= 400); assert.equal(T.warehouseMovement.length, 2);
  assert.equal((await approve(iid)).status, 200); assertImportComplete("final status failure");
  // (f) interrupted three times in a row, still converges
  mkImport(); iid = await runImport();
  for (const k of ["warehouseMovement.create", "warehouseBatch.create", "warehouseMovement.create"]) { FAIL[k] = 1; await approve(iid); delete FAIL[k]; }
  for (let n = 0; n < 3 && T.warehouseImport[0].status !== "APPLIED"; n++) await approve(iid);
  assert.equal(T.warehouseImport[0].status, "APPLIED"); assertImportComplete("repeated interruptions");
  // (g) a batch made by the OLD code (no refKey, no movement) is adopted, not duplicated
  mkImport(); iid = await runImport();
  T.warehouseBatch.push({ id: "OLDB", productId: "P1", sku: "S1", productName: "Foam", locationId: "L1", locationName: "Central", batchNo: "OPEN-1", qty: 20, costNgn: 5, poNumber: "IMP-1", status: "ACTIVE" });
  assert.equal((await approve(iid)).status, 200); assertImportComplete("legacy orphan batch");
  assert.equal(T.warehouseBatch.find((x) => x.id === "OLDB")!.refKey, "imp:IM1:2", "adopted and keyed");

  // (h) out of time: stops cleanly saying how far it got, and the next approval finishes without duplicates
  mkImport(); iid = await runImport(); process.env.WH_IMPORT_BUDGET_MS = "-1";
  const slow = await approve(iid); assert.ok(slow.status >= 400);
  assert.equal(T.warehouseApproval[0].status, "FAILED"); assert.match(String(T.warehouseApproval[0].failureReason), /Loaded \d+ of 2 stock lines so far — approve again to continue/);
  assert.equal(T.warehouseImport[0].status, "PENDING_APPROVAL", "not marked applied when stopped for time");
  delete process.env.WH_IMPORT_BUDGET_MS;
  assert.equal((await approve(iid)).status, 200); assertImportComplete("stopped for time, then finished");

  // (i) new warehouse products: an interrupted import must not make them twice on retry (SKUs are random per attempt)
  mkImport(); T.warehouseProduct = []; T.product = []; T.warehouseImport[0].options = { selected: [2, 3], createMissing: true, usePriceForNew: false, categoryMap: {}, defaultCategoryId: CAT };
  iid = await runImport(); FAIL["warehouseProduct.create"] = 1; assert.ok((await approve(iid)).status >= 400); delete FAIL["warehouseProduct.create"];
  assert.equal(T.warehouseProduct.length, 0, "the bulk product write failed as a whole, nothing half-made");
  assert.equal((await approve(iid)).status, 200);
  assert.equal(T.warehouseProduct.length, 2, "the retry made both, no duplicates"); assert.ok(T.warehouseProduct.every((x) => /^imp:IM1:\d+$/.test(x.importRef)), "products are stamped with their import");
  assert.equal(new Set(T.warehouseProduct.map((x) => x.barcode)).size, 2); assertImportComplete("new products, interrupted");
  assert.equal(T.product.length, 0, "the store's product list is never touched by an import");
  // a warehouse product that already exists (same barcode) is reused, not duplicated
  mkImport(); T.warehouseProduct = [{ id: "OLD1", name: "Foam", sku: "OLDSKU", barcode: "S1", status: "ACTIVE", importRef: null, categoryId: CAT }]; T.product = [];
  T.warehouseImport[0].options = { selected: [2, 3], createMissing: true, usePriceForNew: false, categoryMap: {}, defaultCategoryId: CAT };
  iid = await runImport(); assert.equal((await approve(iid)).status, 200);
  assert.equal(T.warehouseProduct.length, 2, "the existing product was reused, only the other was created"); assert.equal(T.warehouseBatch.filter((b) => b.productId === "OLD1").length, 1);

  // ═══ 3) GRN: one per delivery, duplicates, partials, races ═══
  reset();
  r = await recv("WHS", [line(40)], { deliveryRef: "dn-1001", requestKey: "k1" });
  assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.data.status, "PENDING_APPROVAL");
  const g1 = T.warehouseGrn[0]; assert.deepEqual([g1.deliveryRef, g1.status, g1.poNumber], ["DN-1001", "PENDING", "PO-1"]);
  assert.match(g1.grnNo, /^GRN-/);
  r = await recv("WHS", [line(40)], { deliveryRef: "dn-1001" }); assert.equal(r.status, 409, "same delivery note twice");
  r = await recv("WHS", [line(40)], { deliveryRef: "dn-9", requestKey: "k1" }); assert.equal(r.body.data.duplicate, true, "double-click returns the same delivery"); assert.equal(T.warehouseGrn.length, 1);
  r = await recv("WHS", [line(70)], { deliveryRef: "dn-1002" }); assert.equal(r.status, 400); assert.match(r.body.message, /exceeds the 60 still free.*already waiting/s, "pending delivery uses up the outstanding quantity");
  r = await recv("WHS", [line(60)], { deliveryRef: "dn-1002" }); assert.equal(r.status, 200, "multiple partial deliveries are fine");
  assert.equal(T.warehouseGrn.length, 2);
  r = await call("WHS", "GET", "/purchase-orders/PO1/outstanding");
  assert.deepEqual([r.body.data[0].ordered, r.body.data[0].received, r.body.data[0].pending, r.body.data[0].available], [100, 0, 100, 0]);
  assert.equal((await approve(T.warehouseApproval[0].id)).status, 200);
  assert.deepEqual([T.warehouseGrn[0].status, T.purchaseOrder[0].status, T.purchaseOrder[0].items[0].receivedPieces], ["RECEIVED", "PARTIALLY_RECEIVED", 40]);
  assert.equal(T.warehouseMovement[0].grnId, T.warehouseGrn[0].id, "movement traces back to its delivery note");
  assert.equal((await approve(T.warehouseApproval[1].id)).status, 200);
  assert.deepEqual([T.purchaseOrder[0].status, T.purchaseOrder[0].items[0].receivedPieces, T.warehouseBatch.reduce((s, x) => s + x.qty, 0)], ["RECEIVED", 100, 100]);
  assert.equal((await recv("ADM", [line(1)])).status, 400, "fully received order");
  // race: a delivery is booked outside the queue between request and approval → apply-time re-check, never over-receive
  reset();
  await recv("WHS", [line(80)], { deliveryRef: "A" });
  T.purchaseOrder[0].items[0].receivedPieces = 50; // someone else booked 50 meanwhile (e.g. via an admin)
  r = await approve(T.warehouseApproval[0].id); assert.ok(r.status >= 400);
  assert.equal(T.warehouseApproval[0].status, "FAILED"); assert.equal(T.warehouseBatch.length, 0, "nothing received");
  // the owner receives directly
  reset(); r = await recv("ADM", [line(100)], { deliveryRef: "OWNER-1" });
  assert.deepEqual([r.body.data.status, T.warehouseGrn[0].status, T.purchaseOrder[0].status], ["APPLIED", "RECEIVED", "RECEIVED"]);
  // validation failure leaves no dangling delivery note
  reset(); r = await recv("ADM", [{ itemIndex: 0, pieces: 5, batchNo: "" }]); assert.equal(r.status, 400); assert.ok(T.warehouseGrn.every((g) => g.status === "CANCELLED"), "a refused delivery does not use up the outstanding quantity");

  // manager verification stage
  reset(); T.warehouseSetting[0].requireVerification = true;
  r = await recv("WHS", [line(30), line(20, "B2")], { deliveryRef: "V1" });
  assert.equal(r.body.data.status, "AWAITING_VERIFICATION"); assert.equal(T.warehouseApproval.length, 0, "the owner is not asked until a manager has checked");
  const gv = T.warehouseGrn[0];
  assert.equal((await call("WHS", "POST", `/grns/${gv.id}/verify`, {})).status, 403, "warehouse staff cannot verify");
  r = await call("MGR", "POST", `/grns/${gv.id}/verify`, { counts: [30, 15] });
  assert.equal(r.status, 400); assert.match(r.body.message, /say why/);
  r = await call("MGR", "POST", `/grns/${gv.id}/verify`, { counts: [30, 15], note: "5 cartons crushed on arrival" });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual([gv.status, gv.discrepancyPieces, gv.recordedLines.length, gv.lines.map((l: any) => l.pieces)], ["VERIFIED", 5, 2, [30, 15]]);
  const vap = T.warehouseApproval[0];
  assert.deepEqual([vap.verifiedByName, vap.verifyNote, vap.status, vap.requestedBy], ["Manager", "5 cartons crushed on arrival", "PENDING", "WHS"], "manager verification is recorded but is not the owner's authorization");
  assert.equal(T.warehouseBatch.length, 0, "still no stock until the owner approves");
  assert.equal((await call("MGR", "POST", `/approvals/${vap.id}/approve`)).status, 403, "verification ≠ authorization");
  assert.equal((await call("MGR", "POST", `/grns/${gv.id}/verify`, {})).status, 400, "already checked");
  await approve(vap.id); assert.equal(T.warehouseBatch.reduce((s, x) => s + x.qty, 0), 45, "the verified count is what goes into stock");
  reset(); T.warehouseSetting[0].requireVerification = true; // self-verification
  T.user.push({ id: "MGX", name: "Mgr Receiver", role: "MANAGER", appAccess: ["WAREHOUSE"] });
  await recv("MGX", [line(10)], { deliveryRef: "S1" });
  assert.equal((await call("MGX", "POST", `/grns/${T.warehouseGrn[0].id}/verify`, {})).status, 403, "someone else must check a delivery you recorded");

  // ═══ 4) PO cancellation ═══
  reset(); T.purchaseOrder = [mkPo({ status: "DRAFT" })];
  assert.equal((await call("STF", "POST", "/purchase-orders/PO1/cancel", {})).status, 200, "drafts cancel as before"); assert.equal(T.purchaseOrder[0].status, "CANCELLED");
  reset(); // approved PO
  assert.equal((await call("STF", "POST", "/purchase-orders/PO1/cancel", { reason: "changed mind" })).status, 403, "staff cannot cancel an approved order");
  assert.equal((await call("WHS", "POST", "/purchase-orders/PO1/cancel", { reason: "changed mind" })).status, 403);
  assert.equal((await call("MGR", "POST", "/purchase-orders/PO1/cancel", {})).status, 400, "manager must give a reason");
  r = await call("MGR", "POST", "/purchase-orders/PO1/cancel", { reason: "Supplier cannot deliver" });
  assert.equal(r.body.data.status, "PENDING_APPROVAL"); assert.equal(T.purchaseOrder[0].status, "APPROVED", "still approved until the owner decides");
  await recv("WHS", [line(30)], { deliveryRef: "D1" }); // a receipt is waiting when the cancellation lands
  assert.equal((await approve(r.body.data.approvalId)).status, 200);
  const po = T.purchaseOrder[0];
  assert.deepEqual([po.status, po.cancelReason, po.cancelledByName], ["CANCELLED", "Supplier cannot deliver", "Manager"], "who asked and why is kept");
  assert.equal(T.warehouseApproval.find((a) => a.action === "PO_RECEIVE")!.status, "REJECTED", "stale receipt request invalidated");
  assert.equal(T.warehouseGrn[0].status, "CANCELLED");
  r = await recv("ADM", [line(10)]); assert.equal(r.status, 400); assert.match(r.body.message, /cancelled/i, "a cancelled order cannot receive");
  // partially received → closed short (what arrived stays)
  reset(); await recv("ADM", [line(40)], { deliveryRef: "P1" });
  r = await call("ADM", "POST", "/purchase-orders/PO1/cancel", { reason: "Supplier short-shipped the rest" }); assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual([T.purchaseOrder[0].status, T.warehouseBatch.reduce((s, x) => s + x.qty, 0)], ["CLOSED_SHORT", 40]);
  assert.equal((await recv("ADM", [line(10)])).status, 400);
  assert.equal((await call("ADM", "POST", "/purchase-orders/PO1/cancel", { reason: "again please" })).status, 400, "already closed");

  // ═══ 5) adjustment categories, evidence, high value ═══
  reset(); b1 = batch({ costNgn: 5000 });
  r = await call("ADM", "POST", "/adjustments", { batchId: b1.id, delta: -1, type: "STOCKTAKE_VARIANCE", reason: "manual attempt" }); assert.equal(r.status, 400, "a stocktake variance can only come from a stocktake");
  r = await call("ADM", "POST", "/adjustments", { batchId: b1.id, delta: -1, type: "OTHER_AUTHORIZED_ADJUSTMENT", reason: "Owner approved write-down" }); assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(T.warehouseMovement[0].type, "OTHER_AUTHORIZED_ADJUSTMENT"); assert.equal(T.warehouseMovement[0].approvedBy, "ADM", "owner direct action is attributed");
  r = await call("ADM", "POST", "/adjustments", { batchId: b1.id, delta: -1, type: "OPENING_BALANCE_CORRECTION", reason: "typed 100, was 10" }); assert.equal(r.status, 200);
  await call("ADM", "PUT", "/settings", { evidenceRequired: ["DAMAGE_WRITEOFF"] });
  r = await call("ADM", "POST", "/adjustments", { batchId: b1.id, delta: -1, type: "DAMAGE_WRITEOFF", reason: "Fell from the top shelf" }); assert.equal(r.status, 400); assert.match(r.body.message, /evidence/i);
  T.attachment.push({ id: "ATT1", confirmed: true });
  r = await call("ADM", "POST", "/adjustments", { batchId: b1.id, delta: -1, type: "DAMAGE_WRITEOFF", reason: "Fell from the top shelf", attachmentIds: ["ATT1"] }); assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(T.warehouseMovement[T.warehouseMovement.length - 1].evidenceIds, ["ATT1"], "evidence travels with the movement");
  r = await call("ADM", "POST", "/adjustments", { batchId: b1.id, delta: -30, type: "ADJUSTMENT", reason: "Large count correction here" }); assert.equal(r.status, 400); assert.match(r.body.message, /₦150,000.*attach/s, "₦150,000 write-down needs evidence");
  r = await call("ADM", "POST", "/adjustments", { batchId: b1.id, delta: -30, type: "ADJUSTMENT", reason: "Large count correction here", attachmentIds: ["ATT1"] }); assert.equal(r.status, 400); assert.match(r.body.message, /confirm/i);
  r = await call("ADM", "POST", "/adjustments", { batchId: b1.id, delta: -30, type: "ADJUSTMENT", reason: "Large count correction here", attachmentIds: ["ATT1"], confirmHighValue: true }); assert.equal(r.status, 200, JSON.stringify(r.body));
  r = await call("ADM", "POST", "/adjustments", { batchId: b1.id, delta: -1, type: "EXPIRY_WRITEOFF", reason: "bad" }); assert.equal(r.status, 400, "write-offs need a real reason");
  assert.equal((await call("STF", "PUT", "/settings", { evidenceRequired: [] })).status, 403);
  assert.equal((await call("ADM", "PUT", "/settings", { evidenceRequired: ["NOPE"] })).status, 400);

  // ═══ 6) reversal & immutability ═══
  reset(); b1 = batch();
  await call("ADM", "POST", "/adjustments", { batchId: b1.id, delta: -10, type: "ADJUSTMENT", reason: "Mistyped count" });
  const orig = T.warehouseMovement[0]; const snapshot = JSON.stringify(orig);
  assert.equal((await call("WHS", "POST", `/movements/${orig.id}/reverse`, { reason: "Mistyped count earlier" })).status, 403);
  assert.equal((await call("ADM", "POST", `/movements/${orig.id}/reverse`, {})).status, 400, "reason required");
  r = await call("ADM", "POST", `/movements/${orig.id}/reverse`, { reason: "Count was right after all" }); assert.equal(r.status, 200, JSON.stringify(r.body));
  const rev = T.warehouseMovement[1]; assert.deepEqual([rev.type, rev.qty, rev.reversalOf, b1.qty], ["REVERSAL", 10, orig.id, 100]);
  assert.equal(JSON.stringify(orig), snapshot, "the original movement is untouched");
  assert.equal((await call("ADM", "POST", `/movements/${orig.id}/reverse`, { reason: "Trying twice" })).status, 400, "no double reversal");
  assert.equal((await call("ADM", "POST", `/movements/${rev.id}/reverse`, { reason: "Undo the undo" })).status, 400);
  r = await call("MGR", "POST", `/movements/${T.warehouseMovement[0].id}/reverse`, { reason: "Trying as a manager" }); assert.equal(r.status, 400, "already reversed");
  assert.equal((await call("ADM", "PUT", `/movements/${orig.id}`, { qty: 1 })).status, 404, "there is no way to edit a movement");
  assert.equal((await call("ADM", "DELETE", `/movements/${orig.id}`)).status, 404, "…or delete one");

  // ═══ 7) stocktake ═══
  reset(); const sa = batch({ batchNo: "A", qty: 10 }), sb = batch({ id: "SB", productId: "P2", sku: "S2", productName: "Cheese", batchNo: "B", qty: 5, costNgn: 20 });
  assert.equal((await call("WHS", "POST", "/stocktakes", { locationId: "L1" })).status, 403, "starting a count is a manager's job");
  assert.equal((await call("MGR", "POST", "/stocktakes", { locationId: "L2" })).status, 400, "nothing to count there");
  r = await call("MGR", "POST", "/stocktakes", { locationId: "L1", assignedTo: ["WHS"], note: "Monthly count" }); assert.equal(r.status, 200, JSON.stringify(r.body));
  const stId = r.body.data.id; assert.equal(r.body.data.lineCount, 2);
  assert.equal((await call("MGR", "POST", "/stocktakes", { locationId: "L1" })).status, 409, "a second count over the same stock is refused");
  assert.equal((await call("STF", "GET", `/stocktakes/${stId}`)).status, 403, "unassigned staff cannot open it");
  r = await call("WHS", "GET", `/stocktakes/${stId}`); assert.equal(r.status, 200);
  assert.ok(r.body.data.lines.every((l: any) => !("expectedQty" in l) && !("liveQty" in l) && !("variance" in l)), "blind count: counter sees no system quantity");
  assert.equal((await call("MGR", "GET", `/stocktakes/${stId}`)).body.data.lines[0].expectedQty, undefined, "…and neither does anyone else while counting");
  const lineA = T.warehouseStocktakeLine.find((l) => l.batchId === sa.id)!, lineB = T.warehouseStocktakeLine.find((l) => l.batchId === "SB")!;
  assert.deepEqual([lineA.expectedQty, lineB.expectedQty], [10, 5], "expected quantity captured at start");
  assert.equal((await call("WHS", "PUT", `/stocktakes/${stId}/lines/${lineA.id}`, { countedQty: -1 })).status, 400);
  assert.equal((await call("WHS", "PUT", `/stocktakes/${stId}/lines/${lineA.id}`, { countedQty: 7 })).status, 200);
  assert.equal((await call("WHS", "POST", `/stocktakes/${stId}/submit`)).status, 400, "cannot hand in with uncounted lines");
  assert.equal((await call("WHS", "PUT", `/stocktakes/${stId}/lines/${lineB.id}`, { countedQty: 0 })).status, 200, "0 = counted, found none");
  r = await call("WHS", "POST", `/stocktakes/${stId}/unexpected`, { productId: "P1", batchNo: "FOUND-1", countedQty: 3, explanation: "Behind the pallets" }); assert.equal(r.status, 200);
  sa.qty = 8; // two pieces were dispatched while the count was under way
  r = await call("WHS", "POST", `/stocktakes/${stId}/submit`); assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(T.warehouseStocktake[0].status, "SUBMITTED");
  r = await call("MGR", "GET", `/stocktakes/${stId}`); const L = r.body.data.lines;
  const va = L.find((l: any) => l.id === lineA.id), vb = L.find((l: any) => l.id === lineB.id), vu = L.find((l: any) => l.unexpected);
  assert.deepEqual([va.expectedQty, va.liveQty, va.countedQty, va.variance, va.movedDuringCount, va.kind], [10, 8, 7, -1, -2, "SHORT"], "variance is against the live balance; the movement during the count is shown");
  assert.deepEqual([vb.kind, vb.variance], ["MISSING", -5]); assert.equal(vu.kind, "UNEXPECTED");
  assert.equal(r.body.data.summary.counted, 3);
  r = await call("MGR", "POST", `/stocktakes/${stId}/request-approval`); assert.equal(r.status, 400); assert.match(r.body.message, /explanation/i, "every variance needs a reason");
  for (const [id, text] of [[lineA.id, "One cracked carton"], [lineB.id, "Sold to a walk-in, not scanned"]]) assert.equal((await call("MGR", "PUT", `/stocktakes/${stId}/lines/${id}/review`, { explanation: text })).status, 200);
  assert.equal(T.warehouseBatch.find((x) => x.id === sa.id)!.qty, 8, "nothing is overwritten by counting");
  r = await call("MGR", "POST", `/stocktakes/${stId}/request-approval`); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.data.status, "PENDING_APPROVAL");
  assert.equal(T.warehouseStocktake[0].status, "PENDING_APPROVAL");
  assert.equal(T.warehouseBatch.find((x) => x.id === sa.id)!.qty, 8, "stock unchanged until the owner approves");
  assert.equal((await call("MGR", "POST", `/approvals/${r.body.data.approvalId}/approve`)).status, 403);
  const exp = await call("MGR", "GET", `/stocktakes/${stId}/export`); assert.equal(exp.status, 200); assert.match(exp.body.text, /Product.*Batch.*Location.*System.*Physical.*Variance.*Explanation.*Status/);
  r = await approve(r.body.data.approvalId); assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual([T.warehouseBatch.find((x) => x.id === sa.id)!.qty, T.warehouseBatch.find((x) => x.id === "SB")!.qty, T.warehouseBatch.find((x) => x.batchNo === "FOUND-1")!.qty], [7, 0, 3], "counted figures become the balances");
  const stk = T.warehouseMovement.filter((m) => m.type === "STOCKTAKE_VARIANCE");
  assert.deepEqual(stk.map((m) => m.qty).sort((a, b) => a - b), [-5, -1, 3], "one linked adjustment per variance");
  assert.ok(stk.every((m) => m.approvalId && m.refType === "STOCKTAKE" && m.requestedByName === "Manager" && m.approvedBy === "ADM"));
  assert.deepEqual([T.warehouseStocktake[0].status, T.warehouseStocktakeLine.every((l) => ["APPLIED", "NONE"].includes(l.adjustment))], ["COMPLETED", true]);
  // shelving off: shelf scope is ignored, counting is at location level
  reset(); T.warehouseSetting[0].useShelves = false; batch({ binId: "BIN1", shelf: "A", line: "1", qty: 4 }); batch({ batchNo: "B2", qty: 6, binId: "BIN2", shelf: "B", line: "1" });
  r = await call("MGR", "POST", "/stocktakes", { locationId: "L1", binIds: ["BIN1"] }); assert.equal(r.body.data.lineCount, 2, "bin scope only applies when shelving is on");
  reset(); batch({ binId: "BIN1", shelf: "A", line: "1", qty: 4 }); batch({ batchNo: "B2", qty: 6, binId: "BIN2", shelf: "B", line: "1" });
  r = await call("MGR", "POST", "/stocktakes", { locationId: "L1", binIds: ["BIN1"] }); assert.equal(r.body.data.lineCount, 1, "shelving on: shelf-level count");
  // category scope + owner runs a count and applies it straight away
  reset(); batch({ qty: 5 }); batch({ productId: "P2", sku: "S2", productName: "Cheese", batchNo: "C", qty: 9 });
  T.warehouseProduct[1].categoryId = "OTHERCAT";
  r = await call("ADM", "POST", "/stocktakes", { locationId: "L1", categoryIds: [CAT], blind: false }); assert.equal(r.body.data.lineCount, 1, "category scope");
  const own = T.warehouseStocktake[0]; const ol = T.warehouseStocktakeLine[0];
  assert.equal((await call("ADM", "GET", `/stocktakes/${own.id}`)).body.data.lines[0].expectedQty, 5, "non-blind count shows the system quantity");
  await call("ADM", "PUT", `/stocktakes/${own.id}/lines/${ol.id}`, { countedQty: 4 }); await call("ADM", "POST", `/stocktakes/${own.id}/submit`);
  await call("ADM", "PUT", `/stocktakes/${own.id}/lines/${ol.id}/review`, { explanation: "One damaged unit" });
  r = await call("ADM", "POST", `/stocktakes/${own.id}/request-approval`); assert.equal(r.body.data.status, "APPLIED");
  assert.deepEqual([T.warehouseBatch[0].qty, own.status], [4, "COMPLETED"], "the owner can execute directly, with the explanation on record");
  // rejection returns it for rework
  reset(); batch({ qty: 5 }); await call("ADM", "POST", "/stocktakes", { locationId: "L1" });
  const rj = T.warehouseStocktake[0], rl = T.warehouseStocktakeLine[0];
  await call("ADM", "PUT", `/stocktakes/${rj.id}/lines/${rl.id}`, { countedQty: 1 }); await call("ADM", "POST", `/stocktakes/${rj.id}/submit`); await call("MGR", "PUT", `/stocktakes/${rj.id}/lines/${rl.id}/review`, { explanation: "Lost somewhere" });
  r = await call("MGR", "POST", `/stocktakes/${rj.id}/request-approval`); await call("ADM", "POST", `/approvals/${r.body.data.approvalId}/reject`, { note: "recount first" });
  assert.deepEqual([rj.status, T.warehouseBatch[0].qty], ["SUBMITTED", 5], "rejected → back to review; stock never changed");
  assert.equal((await call("MGR", "POST", `/stocktakes/${rj.id}/cancel`)).status, 200);

  // ═══ 8) location access ═══
  reset(); b1 = batch({ locationId: "L1" }); const b2 = batch({ id: "BL2", locationId: "L2", locationName: "Depot", batchNo: "D1" });
  assert.equal((await call("WHS", "GET", "/batches")).body.data.length, 2, "switch off: no restriction, nothing to set up");
  assert.equal((await call("WHS", "PUT", "/access/users/WHS", { locationIds: ["L1"] })).status, 403, "only the owner assigns locations");
  assert.equal((await call("ADM", "PUT", "/access/users/WHS", { locationIds: ["NOPE"] })).status, 400);
  assert.equal((await call("ADM", "PUT", "/access/users/WHS", { locationIds: ["L1"] })).status, 200);
  await call("ADM", "PUT", "/settings", { locationAccess: true });
  assert.deepEqual((await call("WHS", "GET", "/batches")).body.data.map((x: any) => x.id), [b1.id], "stock list limited to assigned locations");
  r = await call("WHS", "POST", "/transfers", { batchId: b2.id, toLocationId: "L1", qty: 1 }); assert.equal(r.status, 403, "source outside their locations");
  r = await call("WHS", "POST", "/transfers", { batchId: b1.id, toLocationId: "L2", qty: 1 }); assert.equal(r.status, 403, "destination outside their locations");
  r = await call("WHS", "POST", "/transfers", { batchId: b1.id, toLocationId: "L1", qty: 1 }); assert.notEqual(r.status, 403);
  assert.equal((await call("WHS", "POST", "/adjustments", { batchId: b2.id, delta: -1, type: "ADJUSTMENT", reason: "not my depot" })).status, 403);
  assert.equal((await recv("WHS", [line(5)], { locationId: "L2" })).status, 403, "cannot receive into someone else's location");
  assert.equal((await call("STF", "GET", "/batches")).body.data.length, 0, "unassigned staff see no stock");
  assert.equal((await call("MGR", "GET", "/batches")).body.data.length, 2, "a manager with no assignment supervises everywhere");
  await call("ADM", "PUT", "/access/users/MGR", { locationIds: ["L2"] });
  assert.deepEqual((await call("MGR", "GET", "/batches")).body.data.map((x: any) => x.id), ["BL2"], "manager scope");
  assert.equal((await call("MGR", "POST", "/stocktakes", { locationId: "L1" })).status, 403, "stocktake access follows location access");
  assert.equal((await call("ADM", "GET", "/batches")).body.data.length, 2, "owner sees everything");
  T.warehouseLocation.pop(); T.warehouseBatch.pop();
  assert.equal((await call("WHS", "GET", "/batches")).body.data.length, 1, "single location: works without setup");
  assert.equal((await call("STF", "GET", "/batches")).body.data.length, 1);

  // ═══ 9) dispatches: supermarket vs restaurant ═══
  reset(); b1 = batch({ qty: 50 });
  const dispatch = async (toType: string) => { T.warehouseInvoice = [{ id: "INV1", invoiceNo: "W-1", status: "DRAFT", fromLocationId: "L1", fromName: "Central", toName: "Dest", toType, totalNgn: 1000, dispatchedAt: null, items: [{ productId: "P1", sku: "S1", name: "Foam", pieces: 10, unitPrice: 100 }], attachmentIds: [] }]; const x = await svc.submitAction("STORE_INVOICE", { invoiceId: "INV1" }, { id: "WHS", name: "Precious", role: "WAREHOUSE" }); await approve(x.approvalId!); };
  await dispatch("SUPERMARKET");
  assert.deepEqual([b1.qty, T.product[0].stockQuantity], [40, 10], "supermarket: warehouse down, store stock up by the same");
  assert.equal(T.inventoryLog.length, 1);
  await dispatch("RESTAURANT");
  assert.deepEqual([b1.qty, T.product[0].stockQuantity], [40, 10], "restaurant: approval only authorises — nothing leaves until it is dispatched");
  await (await import("../src/services/transfer.service")).dispatchTransfer("INV1", {}, { id: "WHS", name: "Precious", role: "WAREHOUSE" });
  assert.deepEqual([b1.qty, T.product[0].stockQuantity], [30, 10], "restaurant: warehouse down only — its stock is independent");
  assert.equal(T.inventoryLog.length, 1, "no store log for a restaurant dispatch");
  const dm = T.warehouseMovement.filter((m) => m.type === "STORE_DISPATCH"); assert.ok(dm.every((m) => m.sourceLocationId === "L1" && m.approvalId && m.qtyBefore != null));
  // never negative
  T.warehouseInvoice = [{ id: "INV2", invoiceNo: "W-2", status: "DRAFT", fromLocationId: "L1", fromName: "Central", toName: "Dest", toType: "SUPERMARKET", totalNgn: 1, items: [{ productId: "P1", sku: "S1", name: "Foam", pieces: 31, unitPrice: 1 }], attachmentIds: [] }];
  await assert.rejects(svc.submitAction("STORE_INVOICE", { invoiceId: "INV2" }, { id: "ADM", name: "Boss", role: "ADMIN" }), /enough|short|stock/i);
  assert.equal(b1.qty, 30, "warehouse stock never goes negative");

  // ═══ 10) reports, permissions, email-link details ═══
  reset(); b1 = batch({ qty: 20 });
  for (const u of ["WHS", "STF"]) for (const p of ["/control/dashboard", "/control/alerts", "/control/loss", "/control/reconciliation", "/control/employees"]) assert.equal((await call(u, "GET", p)).status, 403, `${u} ${p}`);
  for (const p of ["/control/dashboard", "/control/alerts", "/control/loss", "/control/reconciliation", "/control/employees"]) assert.equal((await call("ADM", "GET", p)).status, 200, p);
  for (let i = 0; i < 3; i++) await call("ADM", "POST", "/adjustments", { batchId: b1.id, delta: -1, type: "DAMAGE_WRITEOFF", reason: "Dropped during loading" });
  r = await call("ADM", "GET", "/control/alerts"); assert.ok(r.body.data.some((a: any) => a.kind === "FREQUENT_DAMAGE_WRITEOFF"), "repeated damage write-offs flagged");
  r = await call("ADM", "GET", "/control/loss"); assert.deepEqual([r.body.data.totalPieces, r.body.data.totalValueNgn, r.body.data.byType[0].key], [3, 30, "DAMAGE_WRITEOFF"]);
  r = await call("ADM", "GET", "/control/dashboard"); assert.ok(r.body.data.byLocation.length && r.body.data.writeoffs.damagePieces === 3);
  T.warehouseMovement.length = 0;
  r = await call("ADM", "GET", "/control/reconciliation"); assert.ok(r.body.data.rows.some((x: any) => /do not match the movement ledger/.test(x.issues.join())), "books out of step are reported…");
  assert.equal(b1.qty, 17, "…and never auto-corrected");
  await call("ADM", "PUT", "/settings", { alertConfig: { damageWriteoffs: 99 } }); assert.equal(T.warehouseSetting[0].alertConfig.damageWriteoffs, 99);
  // the approval link shows the details with no login
  reset(); b1 = batch({ qty: 20 });
  await call("STF", "POST", "/adjustments", { batchId: b1.id, delta: -4, type: "DAMAGE_WRITEOFF", reason: "Crushed in the rain, whole pallet" });
  const deps = buildApprovalDeps(fake, async () => {}); const view = await deps.loadRequest("WAREHOUSE", T.warehouseApproval[0].id);
  const s: any = view!.summary; assert.ok(s.details.facts.some(([k, v]: any) => k === "Product" && /Foam/.test(v)) && s.details.facts.some(([k, v]: any) => k === "Reason" && /Crushed/.test(v)), "email link carries product, quantities and reason");
  T.warehouseApproval[0].status = "FAILED"; assert.ok(await deps.loadRequest("WAREHOUSE", T.warehouseApproval[0].id), "failed requests stay decidable");

  server.close();
  console.log("warehouseControlsHttp: all tests passed");
})().catch((e) => { console.error(e); process.exit(1); });
