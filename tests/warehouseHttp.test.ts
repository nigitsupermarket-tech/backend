// Run: npx tsx tests/warehouseHttp.test.ts
// Real HTTP through router → access guard → controller → service, in-memory Prisma.
import assert from "node:assert/strict";
import path from "node:path";
import http from "node:http";

const stub = (id: string, exports: any) => {
  const p = require.resolve(id);
  require.cache[p] = { id: p, filename: p, loaded: true, children: [], paths: [], path: path.dirname(p), exports } as any;
};
type Row = Record<string, any>;
const T: Record<string, Row[]> = {};
const MODELS = ["warehouseGrn","warehouseStocktake","warehouseStocktakeLine","user","warehouseSetting","exchangeRate","purchaseOrder","warehouseLocation","warehouseBatch","warehouseMovement","warehouseInvoice","warehouseApproval","attachment","product","warehouseProduct","inventoryLog","siteSetting","supplier","unitType","surchargeRule","activityLog","warehouseRoute","warehouseOutlet","warehouseBin","pricingRule","priceProposal","warehouseProductPrice","warehouseImport","category","brand","productRequest","userDraftState","warehouseSnapshot","warehouseActivity"];
const DEFAULTS: Record<string, Row> = { warehouseApproval: { status: "PENDING" }, warehouseBatch: { status: "ACTIVE" }, attachment: { confirmed: false }, exchangeRate: { isDefault: false }, warehouseLocation: { isActive: true }, purchaseOrder: { status: "DRAFT" }, warehouseInvoice: { status: "DRAFT" } };
let seq = 0;
const mv = (rv: any, v: any) => (v && typeof v === "object" && !(v instanceof Date) && !Array.isArray(v) ? (("in" in v ? v.in.includes(rv) : true) && ("gt" in v ? rv > v.gt : true) && ("gte" in v ? rv >= v.gte : true) && ("lt" in v ? rv < v.lt : true) && ("lte" in v ? rv <= v.lte : true) && ("not" in v ? rv !== v.not : true)) : rv === v);
const match = (r: Row, w: Row = {}) => Object.entries(w).every(([k, v]) => k === "OR" ? true : mv(r[k], v));
const apply = (r: Row, d: Row) => { for (const [k, v] of Object.entries(d)) r[k] = v && typeof v === "object" && !(v instanceof Date) && !Array.isArray(v) && "set" in v ? (v as any).set : v; };
const model = (n: string) => ({
  findFirst: async ({ where }: any = {}) => T[n].find((r) => match(r, where)) ?? null,
  findMany: async ({ where }: any = {}) => T[n].filter((r) => match(r, where)),
  findUnique: async ({ where }: any) => T[n].find((r) => match(r, where)) ?? null,
  count: async ({ where }: any = {}) => T[n].filter((r) => match(r, where)).length,
  create: async ({ data }: any) => { const row = { id: `${n}${++seq}`, createdAt: new Date(), ...(DEFAULTS[n] ?? {}), ...data }; T[n].push(row); return row; },
  update: async ({ where, data }: any) => { const r = T[n].find((x) => match(x, where)); if (!r) throw Object.assign(new Error("nf"), { code: "P2025" }); apply(r, data); return r; },
  updateMany: async ({ where, data }: any) => { const rows = T[n].filter((r) => match(r, where)); rows.forEach((r) => apply(r, data)); return { count: rows.length }; },
  delete: async ({ where }: any) => { const i = T[n].findIndex((r) => match(r, where)); if (i < 0) throw new Error("nf"); T[n].splice(i, 1); return {}; },
});
const fake: any = new Proxy({}, { get: (_t, k: string) => k === "$transaction" ? (fn: any) => fn(fake) : MODELS.includes(k) ? model(k) : undefined });
stub("@prisma/client", { Prisma: { PrismaClientKnownRequestError: class extends Error {}, PrismaClientValidationError: class extends Error {} }, PrismaClient: class {} });
stub("../src/config/database", { __esModule: true, default: fake });

const reset = () => {
  for (const m of MODELS) T[m] = [];
  T.warehouseSetting = [{ id: "S", baseCurrency: "NGN", exchangeRateMode: "MANUAL", requiredUploads: [], expiryAlertDays: 60, defaultMarkupPct: 25, invoicePrefix: "WINV" }];
  T.user = [
    { id: "ADM", name: "Boss", role: "ADMIN", appAccess: [] },
    { id: "ACC", name: "Acc", role: "ACCOUNTANT", appAccess: [] },
    { id: "WHS", name: "Precious", role: "WAREHOUSE", appAccess: ["WAREHOUSE"] },
    { id: "WH2", name: "Nobody", role: "WAREHOUSE", appAccess: ["SUPERMARKET"] },
    { id: "STF", name: "Staff", role: "STAFF", appAccess: ["WAREHOUSE"] },
    { id: "OLD", name: "Legacy staff", role: "STAFF", appAccess: [] },
    { id: "CUS", name: "Shopper", role: "CUSTOMER", appAccess: ["WAREHOUSE"] },
  ];
  T.warehouseLocation = [{ id: "L1", code: "WH01", name: "Central", isActive: true }];
  T.product = [{ id: "P1", name: "Foam", sku: "S1", price: 100, stockQuantity: 0 }];
  T.warehouseProduct = T.product.map((p: any) => ({ ...p, status: "ACTIVE" })); T.product.forEach((p: any) => { p.warehouseProductId = p.id; });
};

(async () => {
  const express = (await import("express")).default;
  const { errorHandler } = await import("../src/middlewares/errorHandler");
  const routes = (await import("../src/routes/warehouse.routes")).default;
  const { generateAccessToken } = await import("../src/utils/jwt");
  const app = express(); app.use(express.json()); app.use("/api/v1/warehouse", routes); app.use(errorHandler);
  const server = http.createServer(app); await new Promise<void>((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${(server.address() as any).port}/api/v1/warehouse`;
  const call = async (who: string | null, method: string, url: string, body?: any) => {
    const u = T.user.find((x) => x.id === who);
    const headers: any = { "content-type": "application/json" };
    if (u) headers.authorization = `Bearer ${generateAccessToken({ userId: u.id, email: `${u.id}@x.com`, role: u.role })}`;
    const r = await fetch(base + url, { method, headers, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json().catch(() => ({})) as any };
  };

  // 1) who may enter (DB-checked, not token claim)
  reset();
  assert.equal((await call(null, "GET", "/me")).status, 401);
  assert.equal((await call("ADM", "GET", "/me")).status, 200);
  assert.equal((await call("ACC", "GET", "/me")).status, 200);
  assert.equal((await call("WHS", "GET", "/me")).status, 200);
  assert.equal((await call("STF", "GET", "/me")).status, 200);
  assert.equal((await call("WH2", "GET", "/me")).status, 403, "warehouse role with only supermarket access");
  assert.equal((await call("OLD", "GET", "/me")).status, 403, "legacy staff default to supermarket only");
  assert.equal((await call("CUS", "GET", "/me")).status, 403, "customers never");
  T.user.find((u) => u.id === "WHS")!.appAccess = []; // revoked after token was issued
  assert.equal((await call("WHS", "GET", "/me")).status, 403, "revocation is immediate");
  T.user.find((u) => u.id === "WHS")!.appAccess = ["WAREHOUSE"];

  // 2) exchange rates: admin + accountant only; manual default; latest default wins
  let r = await call("WHS", "POST", "/rates", { currency: "EUR", rateNgn: 1700 });
  assert.equal(r.status, 403);
  r = await call("ACC", "POST", "/rates", { currency: "eur", rateNgn: 1700 });
  assert.equal(r.status, 201);
  await call("ADM", "POST", "/rates", { currency: "EUR", rateNgn: 1800 });
  assert.equal(T.exchangeRate.filter((x) => x.isDefault).length, 1);
  assert.equal(T.exchangeRate.find((x) => x.isDefault)!.rateNgn, 1800);
  assert.equal((await call("ADM", "POST", "/rates/refresh", { currency: "EUR" })).status, 400, "API refresh needs API mode");
  assert.equal((await call("ADM", "POST", "/rates", { currency: "EU", rateNgn: 5 })).status, 400);
  assert.equal((await call("ADM", "POST", "/rates", { currency: "USD", rateNgn: -1 })).status, 400);

  // 3) master data: only admin writes; units
  assert.equal((await call("WHS", "POST", "/units", { name: "Carton", code: "ctn", piecesPer: 24 })).status, 403);
  r = await call("ADM", "POST", "/units", { name: "Carton", code: "ctn", piecesPer: 24 });
  assert.equal(r.status, 201); assert.equal(r.body.data.code, "CTN");
  assert.equal((await call("WHS", "GET", "/units")).status, 200);

  // 4) settings: only admin; unknown upload kinds refused
  assert.equal((await call("ACC", "PUT", "/settings", { expiryAlertDays: 30 })).status, 403);
  assert.equal((await call("ADM", "PUT", "/settings", { requiredUploads: ["NOPE"] })).status, 400);
  assert.equal((await call("ADM", "PUT", "/settings", { requiredUploads: ["GOODS_RECEIPT"], expiryAlertDays: 30 })).status, 200);
  assert.deepEqual(T.warehouseSetting[0].requiredUploads, ["GOODS_RECEIPT"]);
  await call("ADM", "PUT", "/settings", { requiredUploads: [] });

  // 5) PO: warehouse role creates in EUR at the default rate; cost hidden from them, visible to accountant
  const poReq = { supplierName: "Mirato", currency: "EUR", destinationId: "L1", items: [{ productId: "P1", sku: "S1", name: "Foam", unitName: "Carton", piecesPer: 10, piecesPerUnit: 10, unitQty: 10, unitCost: 10, weightKg: 1 }], surcharges: [{ name: "Freight", method: "WEIGHT", amount: 400, currency: "NGN" }] };
  r = await call("ADM", "POST", "/purchase-orders", poReq);
  assert.equal(r.status, 201); const poId = r.body.data.id;
  assert.equal(T.purchaseOrder[0].exchangeRate, 1800);
  assert.equal(T.purchaseOrder[0].surcharges[0].amountNgn, 400);
  assert.equal(T.purchaseOrder[0].status, "DRAFT");
  r = await call("WHS", "GET", `/purchase-orders/${poId}`);
  assert.equal(r.body.data.items[0].unitCost, undefined, "warehouse role must not see supplier cost");
  assert.equal(r.body.data.landed, undefined);
  r = await call("ACC", "GET", `/purchase-orders/${poId}`);
  assert.equal(r.body.data.items[0].unitCost, 10);
  assert.equal(r.body.data.landed.totals.landedNgn, 100 * 10 * 1800 + 400, "fob in NGN + surcharge");
  assert.equal((await call("ACC", "POST", "/purchase-orders", poReq)).status, 403, "accountant can't create POs");
  assert.equal((await call("WHS", "POST", "/purchase-orders/landed-preview", poReq)).status, 403);
  assert.equal((await call("ADM", "POST", "/purchase-orders", { ...poReq, currency: "GBP" })).status, 400, "no GBP rate on file");

  // 5b) staff who can't see costs must not wipe them when editing a costed draft, and can still create cost-less POs
  r = await call("ADM", "POST", "/purchase-orders", poReq); const costedId = r.body.data.id;
  const stripped = { supplierName: "Mirato", currency: "EUR", destinationId: "L1", items: [{ productId: "P1", sku: "S1", name: "Foam", unitName: "Carton", piecesPerUnit: 10, unitQty: 20 }] };
  assert.equal((await call("WHS", "PUT", `/purchase-orders/${costedId}`, stripped)).status, 200, "cost-less edit accepted");
  const kept = T.purchaseOrder.find((x) => x.id === costedId)!;
  assert.equal(kept.items[0].unitCost, 10, "supplier cost survives a warehouse edit");
  assert.equal(kept.items[0].unitQty, 20, "quantity change applied");
  assert.equal(kept.surcharges.length, 1, "surcharges survive");
  assert.equal(kept.exchangeRate, 1800, "locked rate survives");
  r = await call("WHS", "POST", "/purchase-orders", stripped);
  assert.equal(r.status, 201, "warehouse role can raise a quantity-only PO");
  assert.equal(T.purchaseOrder.find((x) => x.id === r.body.data.id)!.items[0].unitCost, 0);

  // a cost-blind role can't smuggle prices or surcharges into a PO
  r = await call("WHS", "POST", "/purchase-orders", { ...poReq, exchangeRate: 1, items: poReq.items.map((i) => ({ ...i, unitCost: 0.01 })) });
  assert.equal(r.status, 201);
  const sneaky = T.purchaseOrder.find((x) => x.id === r.body.data.id)!;
  assert.equal(sneaky.surcharges.length, 0); assert.equal(sneaky.items[0].unitCost, 0); assert.equal(sneaky.exchangeRate, 1800);
  T.purchaseOrder.splice(T.purchaseOrder.indexOf(sneaky), 1);

  // 6) submit → pending approval → admin approves via API → receive
  r = await call("WHS", "POST", `/purchase-orders/${poId}/submit`);
  assert.equal(r.body.data.status, "PENDING_APPROVAL");
  assert.equal((await call("WHS", "GET", "/approvals/pending-count")).body.data.count, 1);
  assert.equal((await call("STF", "GET", "/approvals")).body.data.length, 0, "others' requests are not visible");
  assert.equal((await call("WHS", "POST", `/approvals/${r.body.data.approvalId}/approve`)).status, 403);
  assert.equal((await call("ADM", "POST", `/approvals/${r.body.data.approvalId}/approve`)).status, 200);
  assert.equal(T.purchaseOrder[0].status, "APPROVED");
  r = await call("WHS", "POST", `/purchase-orders/${poId}/receive`, { locationId: "L1", lines: [{ itemIndex: 0, pieces: 100, batchNo: "B1", expiryDate: "2030-01-01" }] });
  assert.equal(r.body.data.status, "PENDING_APPROVAL");
  await call("ADM", "POST", `/approvals/${r.body.data.approvalId}/approve`);
  assert.equal(T.warehouseBatch[0].qty, 100);
  r = await call("WHS", "GET", "/batches");
  assert.equal(r.body.data[0].costNgn, undefined, "batch cost hidden from warehouse role");
  r = await call("ACC", "GET", "/batches");
  assert.equal(r.body.data[0].costNgn, 18004);

  // 7) invoice: create → submit → admin approve moves stock to the store
  r = await call("WHS", "POST", "/invoices", { fromLocationId: "L1", items: [{ productId: "P1", sku: "S1", name: "Foam", unitName: "Carton", piecesPerUnit: 10, unitQty: 3, unitPrice: 2500 }], unitDisplay: "GROUP" });
  assert.equal(r.status, 201); assert.equal(r.body.data.totalNgn, 75000); assert.equal(r.body.data.unitDisplay, "GROUP");
  const invId = r.body.data.id;
  r = await call("WHS", "POST", `/invoices/${invId}/submit`);
  assert.equal(r.body.data.status, "PENDING_APPROVAL");
  assert.equal(T.product[0].stockQuantity, 0);
  await call("ADM", "POST", `/approvals/${r.body.data.approvalId}/approve`);
  assert.equal(T.product[0].stockQuantity, 30);
  assert.equal(T.warehouseInvoice[0].status, "APPROVED");
  assert.equal((await call("WHS", "PUT", `/invoices/${invId}`, {})).status, 400, "approved invoices are locked");

  // 7b) a surcharge rule flagged "document required" blocks PO submission until its receipt is attached
  T.surchargeRule.push({ id: "SR1", name: "Customs", requiresDocument: true, isActive: true });
  r = await call("ADM", "POST", "/purchase-orders", { ...poReq, surcharges: [{ ruleId: "SR1", name: "Customs", method: "VALUE", amount: 500, currency: "NGN" }] });
  const docPo = r.body.data.id;
  r = await call("ADM", "POST", `/purchase-orders/${docPo}/submit`);
  assert.equal(r.status, 400); assert.match(r.body.message, /receipt for customs/i);
  T.attachment.push({ id: "AT9", kind: "SURCHARGE_RECEIPT", confirmed: true });
  T.purchaseOrder.find((x) => x.id === docPo)!.surcharges[0].attachmentIds = ["AT9"];
  assert.equal((await call("ADM", "POST", `/purchase-orders/${docPo}/submit`)).status, 200);

  // 8) dashboard hides stock value from non-cost roles
  assert.equal((await call("WHS", "GET", "/dashboard")).body.data.stockValue, undefined);
  assert.ok((await call("ACC", "GET", "/dashboard")).body.data.stockValue > 0);

  // 9) uploads without R2 configured → clear 503 (not a crash)
  assert.equal((await call("WHS", "POST", "/uploads/presign", { kind: "GOODS_RECEIPT", fileName: "a.pdf", contentType: "application/pdf", size: 10 })).status, 503);

  console.log("warehouseHttp: all tests passed");
  server.close();
})().catch((e) => { console.error(e); process.exit(1); });
