// Run: npx tsx tests/warehouseService.test.ts
// DB-layer integration: submitAction → approval queue → approve/reject, with an in-memory fake Prisma.
import assert from "node:assert/strict";
import path from "node:path";

const stub = (id: string, exports: any) => {
  const p = require.resolve(id);
  require.cache[p] = { id: p, filename: p, loaded: true, children: [], paths: [], path: path.dirname(p), exports } as any;
};
type Row = Record<string, any>;
const T: Record<string, Row[]> = {};
const MODELS = ["warehouseGrn","warehouseStocktake","warehouseStocktakeLine","warehouseSetting","purchaseOrder","warehouseLocation","warehouseBatch","warehouseMovement","warehouseInvoice","warehouseApproval","attachment","product","warehouseProduct","inventoryLog","siteSetting","warehouseSnapshot","warehouseActivity"];
let seq = 0;
const DEFAULTS: Record<string, Row> = { warehouseApproval: { status: "PENDING" }, warehouseBatch: { status: "ACTIVE" }, attachment: { confirmed: false } };
const matchVal = (rv: any, v: any) => (v && typeof v === "object" && !(v instanceof Date) && !Array.isArray(v) ? (("in" in v ? v.in.includes(rv) : true) && ("gt" in v ? rv > v.gt : true) && ("gte" in v ? rv >= v.gte : true) && ("lt" in v ? rv < v.lt : true) && ("lte" in v ? rv <= v.lte : true) && ("not" in v ? rv !== v.not : true)) : rv === v);
const match = (r: Row, w: Row = {}) => Object.entries(w).every(([k, v]) => matchVal(r[k], v));
const applyData = (r: Row, data: Row) => { for (const [k, v] of Object.entries(data)) r[k] = v && typeof v === "object" && !(v instanceof Date) && !Array.isArray(v) && "set" in v ? (v as any).set : v; };
const model = (n: string) => ({
  findFirst: async ({ where }: any = {}) => T[n].find((r) => match(r, where)) ?? null,
  findMany: async ({ where }: any = {}) => T[n].filter((r) => match(r, where)),
  findUnique: async ({ where }: any) => T[n].find((r) => match(r, where)) ?? null,
  count: async ({ where }: any = {}) => T[n].filter((r) => match(r, where)).length,
  create: async ({ data }: any) => { const row = { id: `${n}${++seq}`, createdAt: new Date(), ...(DEFAULTS[n] ?? {}), ...data }; T[n].push(row); return row; },
  update: async ({ where, data }: any) => { const r = T[n].find((x) => match(x, where)); if (!r) throw new Error("not found"); applyData(r, data); return r; },
  updateMany: async ({ where, data }: any) => { const rows = T[n].filter((r) => match(r, where)); rows.forEach((r) => applyData(r, data)); return { count: rows.length }; },
});
const fake: any = new Proxy({}, { get: (_t, k: string) => k === "$transaction" ? (fn: any) => fn(fake) : MODELS.includes(k) ? model(k) : undefined });
stub("@prisma/client", { Prisma: { PrismaClientKnownRequestError: class extends Error {}, PrismaClientValidationError: class extends Error {} }, PrismaClient: class {} });
stub("../src/config/database", { __esModule: true, default: fake });

const reset = () => {
  for (const m of MODELS) T[m] = [];
  T.warehouseSetting = [{ id: "S", requiredUploads: [], baseCurrency: "NGN" }];
  T.warehouseLocation = [{ id: "L1", code: "WH01", name: "Central", isActive: true }, { id: "L2", code: "WH02", name: "Depot", isActive: true }];
  T.product = [{ id: "P1", stockQuantity: 5 }];
  T.warehouseProduct = T.product.map((p: any) => ({ ...p, status: "ACTIVE" })); T.product.forEach((p: any) => { p.warehouseProductId = p.id; });
  T.purchaseOrder = [{
    id: "PO1", poNumber: "PO-1", supplierName: "Mirato", status: "DRAFT", currency: "EUR", exchangeRate: 2, attachmentIds: [],
    items: [{ productId: "P1", sku: "S1", name: "Foam", unitName: "Carton", piecesPerUnit: 10, unitQty: 10, unitCost: 10, weightKg: 1, receivedPieces: 0 }],
    surcharges: [{ name: "Freight", method: "WEIGHT", amountNgn: 400, amount: 400, currency: "NGN", category: "FREIGHT", attachmentIds: [] }],
  }];
};
const ADMIN = { id: "A1", name: "Boss", role: "ADMIN" };
const STAFF = { id: "U1", name: "Precious", role: "WAREHOUSE" };

(async () => {
  const svc = await import("../src/services/warehouse.service");
  const rej = async (p: Promise<any>, re: RegExp) => { try { await p; } catch (e: any) { assert.match(e.message, re); return; } assert.fail("should have thrown"); };

  // 1) restricted role: PO submit is queued, then admin approves → APPROVED
  reset();
  let r = await svc.submitAction("PO_SUBMIT", { poId: "PO1" }, STAFF);
  assert.equal(r.status, "PENDING_APPROVAL");
  assert.equal(T.purchaseOrder[0].status, "PENDING_APPROVAL");
  assert.equal(T.warehouseApproval.length, 1);
  await svc.approveWarehouseCore(T.warehouseApproval[0].id, ADMIN, "ok");
  assert.equal(T.purchaseOrder[0].status, "APPROVED");
  assert.equal(T.warehouseApproval[0].status, "APPLIED");
  await rej(svc.approveWarehouseCore(T.warehouseApproval[0].id, ADMIN), /already approved|no longer pending/i); // no double-apply

  // 2) admin receives directly: batch at landed cost, movement, PO partially received
  r = await svc.submitAction("PO_RECEIVE", { poId: "PO1", locationId: "L1", lines: [{ itemIndex: 0, pieces: 60, batchNo: "B1", expiryDate: "2027-01-01" }] }, ADMIN);
  assert.equal(r.status, "APPLIED");
  assert.equal(T.warehouseBatch.length, 1);
  assert.equal(T.warehouseBatch[0].qty, 60);
  assert.equal(T.warehouseBatch[0].costNgn, 24); // (100*10*2 + 400)/100
  assert.equal(T.warehouseMovement[0].type, "PURCHASE_RECEIPT");
  assert.equal(T.purchaseOrder[0].status, "PARTIALLY_RECEIVED");
  assert.equal(T.purchaseOrder[0].items[0].receivedPieces, 60);
  // over-receive refused for everyone, before anything queues
  await rej(svc.submitAction("PO_RECEIVE", { poId: "PO1", locationId: "L1", lines: [{ itemIndex: 0, pieces: 999, batchNo: "B2" }] }, STAFF), /exceeds/i);
  assert.equal(T.warehouseApproval.length, 1);
  // receiving the same batch again merges quantity
  await svc.submitAction("PO_RECEIVE", { poId: "PO1", locationId: "L1", lines: [{ itemIndex: 0, pieces: 40, batchNo: "B1" }] }, ADMIN);
  assert.equal(T.warehouseBatch.length, 1);
  assert.equal(T.warehouseBatch[0].qty, 100);
  assert.equal(T.purchaseOrder[0].status, "RECEIVED");

  // 3) transfer between locations (admin)
  await svc.submitAction("TRANSFER", { batchId: T.warehouseBatch[0].id, qty: 30, toLocationId: "L2" }, ADMIN);
  assert.equal(T.warehouseBatch[0].qty, 70);
  assert.equal(T.warehouseBatch.find((b) => b.locationId === "L2")!.qty, 30);
  await rej(svc.submitAction("TRANSFER", { batchId: T.warehouseBatch[0].id, qty: 71, toLocationId: "L2" }, ADMIN), /only 70/i);

  // 4) store invoice: staff creates → pending; stock untouched until approval
  const mkInvoice = (pieces: number) => {
    T.warehouseInvoice.push({ id: "INV1", invoiceNo: "WINV-1", status: "DRAFT", fromLocationId: "L1", fromName: "Central", toName: "Supermarket", totalNgn: pieces * 30, attachmentIds: [], items: [{ productId: "P1", sku: "S1", name: "Foam", unitName: "Pcs", piecesPerUnit: 1, unitQty: pieces, pieces, unitPrice: 30, lineTotal: pieces * 30 }] });
  };
  mkInvoice(50);
  const before = T.product[0].stockQuantity;
  r = await svc.submitAction("STORE_INVOICE", { invoiceId: "INV1" }, STAFF);
  assert.equal(r.status, "PENDING_APPROVAL");
  assert.equal(T.warehouseInvoice[0].status, "PENDING_APPROVAL");
  assert.equal(T.product[0].stockQuantity, before);
  const apr = T.warehouseApproval.find((a) => a.action === "STORE_INVOICE")!;
  await svc.approveWarehouseCore(apr.id, ADMIN, undefined, "email-link");
  assert.equal(T.product[0].stockQuantity, before + 50);
  assert.equal(T.warehouseBatch[0].qty, 20); // 70 - 50
  assert.equal(T.warehouseInvoice[0].status, "APPROVED");
  assert.equal(T.inventoryLog[0].reference, "warehouse-invoice:INV1");
  assert.ok(T.warehouseMovement.some((m) => m.type === "STORE_DISPATCH" && m.qty === -50));

  // 5) rejecting returns the invoice to REJECTED and moves no stock
  T.warehouseInvoice.length = 0; mkInvoice(10);
  await svc.submitAction("STORE_INVOICE", { invoiceId: "INV1" }, STAFF);
  const apr2 = T.warehouseApproval.filter((a) => a.action === "STORE_INVOICE")[1];
  const stock = T.product[0].stockQuantity;
  await svc.rejectWarehouseCore(apr2.id, ADMIN, "wrong qty");
  assert.equal(T.warehouseInvoice[0].status, "REJECTED");
  assert.equal(T.warehouseInvoice[0].rejectNote, "wrong qty");

  // 5b) a supermarket dispatch needs the store product to be linked to the warehouse one; nothing is matched by name
  T.warehouseInvoice.length = 0; mkInvoice(5); T.product[0].warehouseProductId = null;
  await assert.rejects(svc.submitAction("STORE_INVOICE", { invoiceId: "INV1" }, STAFF), /Add these to the store first.*Foam/);
  assert.equal(T.warehouseInvoice[0].status, "DRAFT", "refused before anything was queued or moved");
  T.warehouseInvoice[0].toType = "RESTAURANT"; // a restaurant just receives goods: no store product needed
  r = await svc.submitAction("STORE_INVOICE", { invoiceId: "INV1" }, STAFF); assert.equal(r.status, "PENDING_APPROVAL");
  T.product[0].warehouseProductId = "P1";
  assert.equal(T.product[0].stockQuantity, stock);

  // 6) stock moved between request and approval → approval fails cleanly (FAILED, retryable) and the document stays waiting
  T.warehouseInvoice.length = 0; mkInvoice(15);
  await svc.submitAction("STORE_INVOICE", { invoiceId: "INV1" }, STAFF);
  const apr3 = T.warehouseApproval.filter((a) => a.action === "STORE_INVOICE")[2];
  T.warehouseBatch[0].qty = 5; // someone else dispatched it meanwhile
  await rej(svc.approveWarehouseCore(apr3.id, ADMIN), /short|not enough/i);
  assert.equal(T.warehouseApproval.find((a) => a.id === apr3.id)!.status, "FAILED");
  assert.match(T.warehouseApproval.find((a) => a.id === apr3.id)!.failureReason, /short|not enough/i);
  assert.equal(T.warehouseInvoice[0].status, "PENDING_APPROVAL");

  // 7) required uploads (admin-configured) block submission until a confirmed file is attached
  reset();
  T.warehouseSetting[0].requiredUploads = ["PO_SUPPLIER_INVOICE"];
  await rej(svc.submitAction("PO_SUBMIT", { poId: "PO1" }, STAFF), /required document missing: po supplier invoice/i);
  T.attachment.push({ id: "AT1", kind: "PO_SUPPLIER_INVOICE", confirmed: false });
  T.purchaseOrder[0].attachmentIds = ["AT1"];
  await rej(svc.submitAction("PO_SUBMIT", { poId: "PO1" }, STAFF), /required document missing/i); // unconfirmed upload doesn't count
  T.attachment[0].confirmed = true;
  r = await svc.submitAction("PO_SUBMIT", { poId: "PO1" }, STAFF);
  assert.equal(r.status, "PENDING_APPROVAL");
  // a PO without surcharges doesn't need a surcharge receipt
  reset(); T.warehouseSetting[0].requiredUploads = ["SURCHARGE_RECEIPT"]; T.purchaseOrder[0].surcharges = [];
  assert.equal((await svc.submitAction("PO_SUBMIT", { poId: "PO1" }, ADMIN)).status, "APPLIED");

  // 8) adjustment / write-off
  reset();
  await svc.submitAction("PO_SUBMIT", { poId: "PO1" }, ADMIN);
  await svc.submitAction("PO_RECEIVE", { poId: "PO1", locationId: "L1", lines: [{ itemIndex: 0, pieces: 100, batchNo: "B1" }] }, ADMIN);
  await svc.submitAction("ADJUSTMENT", { batchId: T.warehouseBatch[0].id, delta: -18, type: "DAMAGE_WRITEOFF", reason: "Broken box" }, ADMIN);
  assert.equal(T.warehouseBatch[0].qty, 82);
  assert.equal(T.warehouseMovement.at(-1)!.qty, -18);
  await rej(svc.submitAction("ADJUSTMENT", { batchId: T.warehouseBatch[0].id, delta: -1, type: "DAMAGE_WRITEOFF", reason: "" }, STAFF), /reason/i);

    // 9) shelving off (the default): a shelf sent with a receipt is ignored; the goods are simply in the location
  reset();
  T.purchaseOrder[0].status = "APPROVED";
  r = await svc.submitAction("PO_RECEIVE", { poId: "PO1", locationId: "L1", lines: [{ itemIndex: 0, pieces: 10, batchNo: "S1", binId: "NO-SUCH-SHELF" }] }, ADMIN);
  assert.equal(r.status, "APPLIED");
  assert.equal(T.warehouseBatch[0].binId ?? null, null);
  assert.equal(T.warehouseBatch[0].shelf ?? null, null);

console.log("warehouseService: all tests passed");
})().catch((e) => { console.error(e); process.exit(1); });
