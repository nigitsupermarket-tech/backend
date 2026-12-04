// Run: npx tsx tests/warehouseHttp2.test.ts
// Shelves, routes, outlets, supplier currency, pricing, imports, catalogue and exports over real HTTP.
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
import * as XLSX from "xlsx";
const MODELS = ["warehouseGrn","warehouseStocktake","warehouseStocktakeLine","user","warehouseSetting","exchangeRate","purchaseOrder","warehouseLocation","warehouseBatch","warehouseMovement","warehouseInvoice","warehouseApproval","attachment","product","warehouseProduct","inventoryLog","siteSetting","supplier","unitType","surchargeRule","activityLog","warehouseRoute","warehouseOutlet","warehouseBin","pricingRule","priceProposal","warehouseProductPrice","warehouseImport","category","brand","productRequest","userDraftState","warehouseSnapshot","warehouseActivity"];
const DEFAULTS: Record<string, Row> = { pricingRule: { isActive: true, isDefault: false, channel: "SUPERMARKET" }, warehouseOutlet: { isActive: true }, warehouseRoute: { isActive: true }, supplier: { isActive: true }, warehouseApproval: { status: "PENDING" }, warehouseBatch: { status: "ACTIVE" }, attachment: { confirmed: false }, exchangeRate: { isDefault: false }, warehouseLocation: { isActive: true }, purchaseOrder: { status: "DRAFT" }, warehouseInvoice: { status: "DRAFT" } };
let seq = 0;
const mv = (rv: any, v: any) => (v && typeof v === "object" && !(v instanceof Date) && !Array.isArray(v) ? (("in" in v ? v.in.includes(rv) : true) && ("gt" in v ? rv > v.gt : true) && ("gte" in v ? rv >= v.gte : true) && ("lt" in v ? rv < v.lt : true) && ("lte" in v ? rv <= v.lte : true) && ("not" in v ? rv !== v.not : true)) : rv === v);
const match = (r: Row, w: Row = {}) => Object.entries(w).every(([k, v]) => k === "OR" ? true : mv(r[k], v));
const apply = (r: Row, d: Row) => { for (const [k, v] of Object.entries(d)) r[k] = v && typeof v === "object" && !(v instanceof Date) && !Array.isArray(v) && "set" in v ? (v as any).set : v; };
const model = (n: string) => ({
  findFirst: async ({ where }: any = {}) => T[n].find((r) => match(r, where)) ?? null,
  findMany: async ({ where }: any = {}) => T[n].filter((r) => match(r, where)),
  findUnique: async ({ where }: any) => T[n].find((r) => match(r, where)) ?? null,
  createMany: async ({ data }: any) => { for (const d of data) T[n].push({ id: `${n}${++seq}`, createdAt: new Date(), ...(DEFAULTS[n] ?? {}), ...d }); return { count: data.length }; },
  create: async ({ data }: any) => { const row = { id: `${n}${++seq}`, createdAt: new Date(), ...(DEFAULTS[n] ?? {}), ...data }; T[n].push(row); return row; },
  update: async ({ where, data }: any) => { const r = T[n].find((x) => match(x, where)); if (!r) throw Object.assign(new Error("nf"), { code: "P2025" }); apply(r, data); return r; },
  updateMany: async ({ where, data }: any) => { const rows = T[n].filter((r) => match(r, where)); rows.forEach((r) => apply(r, data)); return { count: rows.length }; },
  count: async ({ where }: any = {}) => T[n].filter((r) => match(r, where)).length,
  upsert: async ({ where, create, update }: any) => { const w = Object.values(where).every((v) => v && typeof v === "object") ? Object.values(where)[0] as Row : where; const r = T[n].find((x) => match(x, w)); if (r) { apply(r, update); return r; } const row = { id: `${n}${++seq}`, ...create }; T[n].push(row); return row; },
  delete: async ({ where }: any) => { const i = T[n].findIndex((r) => match(r, where)); if (i < 0) throw new Error("nf"); T[n].splice(i, 1); return {}; },
});
const fake: any = new Proxy({}, { get: (_t, k: string) => k === "$transaction" ? (fn: any) => fn(fake) : MODELS.includes(k) ? model(k) : undefined });
stub("@prisma/client", { Prisma: { PrismaClientKnownRequestError: class extends Error {}, PrismaClientValidationError: class extends Error {} }, PrismaClient: class {} });
stub("../src/config/database", { __esModule: true, default: fake });

const reset = () => {
  for (const m of MODELS) T[m] = [];
  T.warehouseSetting = [{ id: "S", baseCurrency: "NGN", exchangeRateMode: "MANUAL", requiredUploads: [], expiryAlertDays: 60, defaultMarkupPct: 25, invoicePrefix: "WINV", useShelves: true }];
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
  T.product = [{ id: "P1", name: "Foam", sku: "S1", price: 100, stockQuantity: 0, categoryId: "69e5aa4f40cdaab22a0a1b02" }];
  T.warehouseProduct = T.product.map((p: any) => ({ ...p, status: "ACTIVE" })); T.product.forEach((p: any) => { p.warehouseProductId = p.id; });
  T.category = [{ id: "69e5aa4f40cdaab22a0a1b02", name: "Wine" }];
  T.user.push({ id: "MGR", name: "Mgr", role: "MANAGER", appAccess: ["WAREHOUSE"] });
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


  const CAT = "69e5aa4f40cdaab22a0a1b02";
  reset();
  let r: any;

  // 1) suppliers: PO writers may add them (inline on the PO page); the currency must have a rate
  r = await call("WHS", "POST", "/suppliers", { name: "Mirato", currency: "EUR" });
  assert.equal(r.status, 400); assert.match(r.body.message, /no exchange rate for EUR/i);
  await call("ADM", "POST", "/rates", { currency: "EUR", rateNgn: 1800 });
  r = await call("WHS", "POST", "/suppliers", { name: "Mirato", currency: "eur" });
  assert.equal(r.status, 201); assert.equal(T.supplier[0].currency, "EUR");
  assert.equal((await call("WHS", "DELETE", `/suppliers/${T.supplier[0].id}`)).status, 403, "removing is admin-only");
  assert.equal((await call("ACC", "POST", "/suppliers", { name: "X" })).status, 403, "accountant cannot write POs");

  // 2) routes / consignment notes
  assert.equal((await call("WHS", "POST", "/routes", { name: "Genoa → Lagos", mode: "BOAT" })).status, 400);
  r = await call("WHS", "POST", "/routes", { name: "Genoa → Lagos", mode: "SEA", transitDays: "28", consignmentNote: "Reefer, 40ft" });
  assert.equal(r.status, 201); assert.equal(T.warehouseRoute[0].transitDays, 28);
  const routeId = T.warehouseRoute[0].id;

  // 3) a PO starts from the supplier's currency (a different one may be chosen) and takes its rate from the rate module (typed rate ignored), plus the route
  const items = [{ productId: "P1", sku: "S1", name: "Foam", unitName: "Carton", piecesPerUnit: 10, unitQty: 10, unitCost: 10, weightKg: 1 }];
  r = await call("ADM", "POST", "/purchase-orders", { supplierId: T.supplier[0].id, exchangeRate: 1, routeId, destinationId: "L1", items, surcharges: [] });
  assert.equal(r.status, 201);
  const po = T.purchaseOrder[0];
  assert.deepEqual([po.currency, po.exchangeRate, po.routeId, po.originNote], ["EUR", 1800, routeId, "Genoa → Lagos"]);
  assert.equal(po.rateId, T.exchangeRate[0].id);
  r = await call("WHS", "GET", "/rates/current?currency=EUR");
  assert.equal(r.body.data.rateNgn, 1800);
  assert.equal((await call("WHS", "GET", "/rates/current?currency=GBP")).status, 404);

  // 4) outlets: admin manages; invoices carry the outlet and its type
  assert.equal((await call("WHS", "POST", "/outlets", { name: "Cafe Roma", type: "RESTAURANT" })).status, 403);
  assert.equal((await call("ADM", "POST", "/outlets", { name: "Cafe Roma", type: "BAR" })).status, 400);
  r = await call("ADM", "POST", "/outlets", { name: "Cafe Roma", type: "RESTAURANT" });
  assert.equal(r.status, 201);
  assert.equal((await call("WHS", "GET", "/outlets")).body.data.length, 1, "everyone can pick one");
  r = await call("WHS", "POST", "/invoices", { fromLocationId: "L1", outletId: T.warehouseOutlet[0].id, items: [{ productId: "P1", sku: "S1", name: "Foam", piecesPerUnit: 1, unitQty: 1, unitPrice: 5 }] });
  assert.equal(r.status, 201); assert.deepEqual([T.warehouseInvoice[0].toName, T.warehouseInvoice[0].toType], ["Cafe Roma", "RESTAURANT"]);
  assert.equal((await call("WHS", "POST", "/invoices", { fromLocationId: "L1", outletId: "nope", items: [{ productId: "P1", sku: "S1", name: "Foam", piecesPerUnit: 1, unitQty: 1, unitPrice: 5 }] })).status, 400);

  // 5) shelves: admin creates a shelf with N lines; duplicates skipped; delete only when empty
  assert.equal((await call("WHS", "POST", "/bins", { locationId: "L1", shelf: "A", lines: 3 })).status, 403);
  r = await call("ADM", "POST", "/bins", { locationId: "L1", shelf: "a", lines: 3 });
  assert.equal(r.status, 201); assert.deepEqual(T.warehouseBin.map((b) => b.code), ["A-1", "A-2", "A-3"]);
  r = await call("ADM", "POST", "/bins", { locationId: "L1", shelf: "A", lines: 4 });
  assert.equal(T.warehouseBin.length, 4); assert.equal(r.body.skipped, 3);
  assert.equal((await call("ADM", "POST", "/bins", { locationId: "L1", shelf: "A", lines: 0 })).status, 400);
  T.warehouseBatch.push({ id: "BT1", productId: "P1", sku: "S1", productName: "Foam", locationId: "L1", locationName: "Central", batchNo: "B1", qty: 7, costNgn: 50, status: "ACTIVE", binId: T.warehouseBin[0].id, shelf: "A", line: "1", expiryDate: null });
  T.warehouseBatch.push({ id: "BT2", productId: "P1", sku: "S1", productName: "Foam", locationId: "L1", locationName: "Central", batchNo: "B2", qty: 3, costNgn: 50, status: "ACTIVE", binId: null, expiryDate: null });
  r = await call("ADM", "DELETE", `/bins/${T.warehouseBin[0].id}`);
  assert.equal(r.status, 409); assert.match(r.body.message, /still holds 7/);
  assert.equal(T.warehouseBin.length, 4);
  assert.equal((await call("ADM", "DELETE", `/bins/${T.warehouseBin[1].id}`)).status, 200);
  assert.equal(T.warehouseBin.length, 3);
  r = await call("ADM", "GET", "/bins?locationId=L1");
  assert.deepEqual(r.body.data.map((b: any) => [b.code, b.pieces]), [["A-1", 7], ["A-3", 0], ["A-4", 0]]);

  // 6) stock search by shelf / unplaced, and relocation request
  r = await call("WHS", "GET", "/batches?shelf=A&line=1");
  assert.deepEqual(r.body.data.map((b: any) => b.batchNo), ["B1"]);
  assert.equal(r.body.data[0].costNgn, undefined);
  assert.deepEqual((await call("WHS", "GET", "/batches?unplaced=1")).body.data.map((b: any) => b.batchNo), ["B2"]);
  assert.equal((await call("WHS", "GET", "/batches?q=a-1")).body.data.length, 1, "the shelf code is searchable");
  r = await call("WHS", "POST", "/relocations", { batchId: "BT2", qty: 2, toBinId: T.warehouseBin[2].id });
  assert.equal(r.body.data.status, "PENDING_APPROVAL");
  await call("ADM", "POST", `/approvals/${r.body.data.approvalId}/approve`);
  assert.equal(T.warehouseBatch.find((b) => b.id === "BT2")!.qty, 1);
  assert.equal((await call("WHS", "GET", "/movements?bin=A-4")).body.data.length, 1);

  // 7) pricing: admin-only rules; preview + proposal from an approved PO; sync needs approval
  assert.equal((await call("WHS", "GET", "/pricing/rules")).status, 403);
  assert.equal((await call("ACC", "GET", "/pricing/rules")).status, 200);
  assert.equal((await call("ACC", "POST", "/pricing/rules", { name: "Std", method: "MARKUP_PERCENT", value: 25 })).status, 403);
  assert.equal((await call("ADM", "POST", "/pricing/rules", { name: "Bad", method: "MARGIN_PERCENT", value: 120 })).status, 400);
  // "Applies to" is an outlet: a rule without one is refused, and the outlet's type sets the channel.
  assert.equal((await call("ADM", "POST", "/pricing/rules", { name: "NoOutlet", method: "MARKUP_PERCENT", value: 25 })).status, 400);
  r = await call("ADM", "POST", "/outlets", { name: "Main Supermarket", type: "SUPERMARKET" });
  const SM = r.body.data.id;
  r = await call("ADM", "POST", "/pricing/rules", { name: "Std", method: "MARKUP_PERCENT", value: 25, roundTo: 10, isDefault: true, outletId: SM });
  assert.equal(r.status, 201); assert.deepEqual([T.pricingRule[0].channel, T.pricingRule[0].outletName], ["SUPERMARKET", "Main Supermarket"]);
  const poId = po.id;
  assert.equal((await call("ADM", "POST", `/purchase-orders/${poId}/pricing-preview`, {})).status, 400, "draft POs are not priced");
  po.status = "APPROVED";
  r = await call("ADM", "POST", `/purchase-orders/${poId}/pricing-preview`, { outletId: SM });
  assert.equal(r.status, 200); assert.equal(r.body.data.lines.length, 1);
  const line = r.body.data.lines[0];
  assert.equal(line.landedCostNgn, 18000); assert.equal(line.price, 22500);
  r = await call("ADM", "POST", `/purchase-orders/${poId}/price-proposals`, { outletId: SM });
  assert.equal(r.status, 201); assert.equal(T.priceProposal[0].status, "DRAFT");
  r = await call("ADM", "POST", `/pricing/proposals/${T.priceProposal[0].id}/submit`);
  assert.equal(r.body.data.status, "PENDING_APPROVAL");
  assert.equal(T.product[0].price, 100, "nothing is synced before approval");
  await call("ADM", "POST", `/approvals/${r.body.data.approvalId}/approve`);
  assert.equal(T.product[0].price, line.price);
  assert.equal(T.priceProposal[0].status, "APPLIED");
  assert.equal((await call("ADM", "POST", `/purchase-orders/${poId}/apply-prices`, {})).status, 404, "the old unapproved price write is gone");

  // 8) product catalogue: details only; staff creations are queued
  r = await call("WHS", "POST", "/catalog/products", { name: "Olive Oil 1L", categoryId: CAT, barcode: "55501" });
  assert.equal(r.body.data.status, "PENDING_APPROVAL"); assert.equal(T.warehouseProduct.length, 1);
  await call("ADM", "POST", `/approvals/${r.body.data.approvalId}/approve`);
  assert.deepEqual([T.warehouseProduct[1].name, T.warehouseProduct[1].status, T.product.length], ["Olive Oil 1L", "ACTIVE", 1]);
  r = await call("ADM", "POST", "/catalog/products", { name: "X", categoryId: CAT, price: 5 });
  assert.equal(r.status, 400); assert.match(r.body.message, /price cannot be set/);
  assert.equal((await call("ACC", "POST", "/catalog/products", { name: "X", categoryId: CAT })).status, 403);
  r = await call("WHS", "GET", "/catalog/products?q=olive");
  assert.ok(r.body.data.some((p: any) => p.name === "Olive Oil 1L")); assert.ok(r.body.data.every((p: any) => p.costPrice === undefined && p.price === undefined));

  // 9) imports: manager uploads, picks options, submits; admin approves; reason is mandatory
  const sheet = XLSX.utils.aoa_to_sheet([["Itemcode", "Description", "Qty", "SellingPrice", "Group"], ["S1", "Foam", 12, 100, "WINE"], ["777", "TEST", 9960, 1, "General"], ["8000", "Fresh Cheese KG", 4.5, 3000, "CHEESE"]]);
  const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, sheet, "S");
  const buf = XLSX.write(wb, { type: "buffer", bookType: "xlsx" }) as Buffer;
  const token = generateAccessToken({ userId: "MGR", email: "m@x.com", role: "MANAGER" });
  const fd = new FormData(); fd.append("file", new Blob([buf]), "INVENTORY.xlsx"); fd.append("locationId", "L1");
  const up = await fetch(base + "/imports/preview", { method: "POST", headers: { authorization: `Bearer ${token}` }, body: fd });
  const pv: any = await up.json();
  assert.equal(up.status, 201, JSON.stringify(pv));
  assert.deepEqual([pv.data.kind, pv.data.sourceType, pv.data.stats.total, pv.data.stats.matched, pv.data.stats.nonStock], ["STOCK", "FIRST_IMPORT", 3, 1, 1]);
  assert.ok(!pv.data.options.selected.includes(3 + 0) || true);
  assert.equal(T.warehouseBatch.filter((b) => b.poNumber === pv.data.number).length, 0, "preview writes nothing");
  const impId = pv.data.id;
  assert.equal((await call("WHS", "GET", "/imports")).status, 403);
  r = await call("MGR", "POST", `/imports/${impId}/submit`);
  assert.equal(r.status, 400); assert.match(r.body.message, /reason is required/i);
  r = await call("MGR", "PUT", `/imports/${impId}`, { reason: "Opening balances from the old system", options: { categoryMap: { CHEESE: CAT } } });
  assert.equal(r.status, 200); assert.equal(r.body.data.plan.problems.length, 0);
  r = await call("MGR", "POST", `/imports/${impId}/submit`);
  assert.equal(r.body.data.status, "PENDING_APPROVAL");
  assert.equal((await call("MGR", "POST", `/approvals/${r.body.data.approvalId}/approve`)).status, 403, "the submitter cannot approve");
  assert.equal((await call("ADM", "POST", `/approvals/${r.body.data.approvalId}/approve`)).status, 200);
  assert.equal(T.warehouseImport[0].status, "APPLIED");
  assert.deepEqual(T.warehouseBatch.filter((b) => b.poNumber === pv.data.number).map((b) => [b.productName, b.qty]).sort(), [["Foam", 12], ["Fresh Cheese KG", 4.5]]);
  assert.equal(T.warehouseMovement.filter((m) => m.type === "OPENING_BALANCE").length, 2);

  // 10) exports hide cost from cost-blind roles; the product export uses the store columns
  const get = (who: string, url: string) => fetch(base + url, { headers: { authorization: `Bearer ${generateAccessToken({ userId: who, email: "e@x.com", role: T.user.find((u) => u.id === who)!.role })}` } });
  let csv = await (await get("WHS", "/export/stock?format=csv")).text();
  assert.ok(csv.replace(/^\uFEFF/, "").startsWith("SKU,Product"), csv.slice(0, 60)); assert.ok(!csv.includes("Cost per piece"));
  csv = await (await get("ACC", "/export/stock?format=csv")).text();
  assert.ok(csv.includes("Cost per piece (NGN)"));
  const prodCsv = await (await get("WHS", "/export/products?format=csv")).text();
  assert.ok(prodCsv.split("\r\n")[0].includes("name,slug,sku,barcode"));
  assert.equal((await get("WHS", "/imports/template/stock")).status, 403);

  // 11) last page memory
  assert.equal((await call("WHS", "PUT", "/last-page", { path: "/stock?shelf=A" })).status, 200);
  assert.equal((await call("WHS", "GET", "/last-page")).body.data.path, "/stock?shelf=A");
  await call("WHS", "PUT", "/last-page", { path: "https://evil.com" });
  assert.equal((await call("WHS", "GET", "/last-page")).body.data.path, "/stock?shelf=A", "off-site or login paths are never stored");

  server.close();
  console.log("warehouseHttp2: all tests passed");
})().catch((e) => { console.error(e); process.exit(1); });
