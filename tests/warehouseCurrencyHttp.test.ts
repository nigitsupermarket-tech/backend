// Run: npx tsx tests/warehouseCurrencyHttp.test.ts
// Currency signs, creator-chosen PO currency, auto rate in API mode, naira conversion in pricing — over real HTTP.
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


  reset();
  let r: any;

  // 1) a currency is created with its sign
  r = await call("ADM", "POST", "/rates", { currency: "eur", rateNgn: 1700, symbol: " € ", currencyName: "Euro" });
  assert.equal(r.status, 201); assert.deepEqual([T.exchangeRate[0].symbol, T.exchangeRate[0].currencyName], ["€", "Euro"]);
  r = await call("ADM", "POST", "/rates", { currency: "GBP", rateNgn: 2000 });
  assert.equal(T.exchangeRate[1].symbol, "£", "no sign typed → the common-currency list supplies it");
  assert.equal(T.exchangeRate[1].currencyName, "British Pound");
  r = await call("ADM", "POST", "/rates", { currency: "QQQ", rateNgn: 3 });
  assert.equal(T.exchangeRate[2].symbol, null, "unknown code, nothing typed → no sign saved (the UI falls back to the code)");
  assert.equal((await call("ADM", "POST", "/rates", { currency: "EUR", rateNgn: 1, symbol: "1234567" })).status, 400);
  // a new rate with a different sign re-signs the currency's older entries
  await call("ADM", "POST", "/rates", { currency: "EUR", rateNgn: 1750, symbol: "Eur" });
  assert.ok(T.exchangeRate.filter((x) => x.currency === "EUR").every((x) => x.symbol === "Eur"));
  // a new rate with no sign keeps the one on file
  await call("ADM", "POST", "/rates", { currency: "EUR", rateNgn: 1760 });
  assert.equal(T.exchangeRate.filter((x) => x.currency === "EUR").at(-1)!.symbol, "Eur");
  r = await call("ACC", "GET", "/rates");
  assert.ok(r.body.data.every((x: any) => "symbol" in x || x.currency === "QQQ"), "the list returns the sign");
  assert.equal((await call("WHS", "POST", "/rates", { currency: "USD", rateNgn: 1500, symbol: "$" })).status, 403);

  // 2) the creator picks the PO currency; the supplier's is only the starting point
  T.supplier.push({ id: "SUP", name: "Mirato", currency: "EUR", isActive: true });
  const items = [{ productId: "P1", sku: "S1", name: "Foam", unitName: "Carton", piecesPerUnit: 10, unitQty: 10, unitCost: 10, weightKg: 1 }];
  const mk = (extra: any = {}) => ({ supplierId: "SUP", destinationId: "L1", items, surcharges: [], ...extra });
  r = await call("ADM", "POST", "/purchase-orders", mk());
  assert.equal(r.status, 201); assert.deepEqual([T.purchaseOrder[0].currency, T.purchaseOrder[0].exchangeRate], ["EUR", 1760], "default: the supplier's currency at its default rate");
  r = await call("ADM", "POST", "/purchase-orders", mk({ currency: "gbp", exchangeRate: 1 }));
  assert.equal(r.status, 201); assert.deepEqual([T.purchaseOrder[1].currency, T.purchaseOrder[1].exchangeRate], ["GBP", 2000], "chosen currency wins, rate comes from the module");
  r = await call("ADM", "POST", "/purchase-orders", mk({ currency: "NGN" }));
  assert.deepEqual([T.purchaseOrder[2].currency, T.purchaseOrder[2].exchangeRate], ["NGN", 1]);
  r = await call("ADM", "POST", "/purchase-orders", mk({ currency: "JPY" }));
  assert.equal(r.status, 400); assert.match(r.body.message, /No exchange rate for JPY/i, "manual mode: no rate, no PO");
  assert.equal((await call("ADM", "POST", "/purchase-orders", mk({ currency: "EURO" }))).status, 400);

  // editing keeps the saved currency unless a new one is sent; a role that cannot see costs can't change it
  const gbpId = T.purchaseOrder[1].id;
  r = await call("ADM", "PUT", `/purchase-orders/${gbpId}`, mk());
  assert.equal(r.status, 200); assert.equal(T.purchaseOrder[1].currency, "GBP", "edit without a currency keeps GBP");
  await call("ADM", "PUT", `/purchase-orders/${gbpId}`, mk({ currency: "EUR" }));
  assert.deepEqual([T.purchaseOrder[1].currency, T.purchaseOrder[1].exchangeRate], ["EUR", 1760], "changing the currency re-takes the rate");
  await call("ADM", "PUT", `/purchase-orders/${gbpId}`, mk({ currency: "GBP" }));
  await call("WHS", "PUT", `/purchase-orders/${gbpId}`, mk({ currency: "EUR", exchangeRate: 1, items: items.map((i) => ({ ...i, unitCost: 0.01 })) }));
  assert.deepEqual([T.purchaseOrder[1].currency, T.purchaseOrder[1].exchangeRate, T.purchaseOrder[1].items[0].unitCost], ["GBP", 2000, 10], "warehouse staff cannot change money fields");

  // 3) API mode: a currency with no rate yet is fetched, saved as the default and used
  T.warehouseSetting[0].exchangeRateMode = "API";
  const realFetch = globalThis.fetch; let hits = 0;
  globalThis.fetch = (async (url: any, init?: any) => String(url).includes("open.er-api.com")
    ? ({ ok: true, status: 200, json: async () => ({ rates: { NGN: 10.5 } }) })
    : realFetch(url, init)) as any;
  r = await call("ADM", "POST", "/purchase-orders", mk({ currency: "JPY" }));
  assert.equal(r.status, 201);
  const jpy = T.exchangeRate.filter((x) => x.currency === "JPY");
  assert.equal(jpy.length, 1); assert.deepEqual([jpy[0].rateNgn, jpy[0].source, jpy[0].isDefault, jpy[0].symbol], [10.5, "API", true, "¥"]);
  const jpyPo = T.purchaseOrder.at(-1)!; assert.deepEqual([jpyPo.currency, jpyPo.exchangeRate, jpyPo.rateId], ["JPY", 10.5, jpy[0].id]);
  await call("ADM", "POST", "/purchase-orders", mk({ currency: "JPY" })); void hits;
  assert.equal(T.exchangeRate.filter((x) => x.currency === "JPY").length, 1, "the second PO reuses the saved rate");
  // a failing rate service still gives a clear error
  globalThis.fetch = (async (url: any, init?: any) => String(url).includes("open.er-api.com") ? ({ ok: false, status: 503, json: async () => ({}) }) : realFetch(url, init)) as any;
  r = await call("ADM", "POST", "/purchase-orders", mk({ currency: "INR" }));
  assert.equal(r.status, 400); assert.match(r.body.message, /No exchange rate for INR/i);
  globalThis.fetch = realFetch; T.warehouseSetting[0].exchangeRateMode = "MANUAL";

  // 4) a supplier may invoice in any currency the module can supply
  r = await call("WHS", "POST", "/suppliers", { name: "Shenzhen Co", currency: "cny" });
  assert.equal(r.status, 400); assert.match(r.body.message, /no exchange rate for CNY/i);

  // 5) pricing recognises the PO currency: landed cost is in naira, and the preview says what it came from
  const outlet = (await call("ADM", "POST", "/outlets", { name: "Main Supermarket", type: "SUPERMARKET" })).body.data.id;
  await call("ADM", "POST", "/pricing/rules", { name: "Std", method: "MARKUP_PERCENT", value: 25, roundTo: 10, isDefault: true, outletId: outlet });
  const gbp = T.purchaseOrder[1]; gbp.status = "APPROVED"; // 100 pcs × £10 at ₦2,000 = ₦2,000,000 → ₦20,000 a piece
  r = await call("ADM", "POST", `/purchase-orders/${gbp.id}/pricing-preview`, { outletId: outlet });
  assert.equal(r.status, 200);
  assert.deepEqual([r.body.data.poCurrency, r.body.data.poRate], ["GBP", 2000]);
  assert.deepEqual([r.body.data.lines[0].landedCostNgn, r.body.data.lines[0].price], [20000, 25000]);
  const eur = T.purchaseOrder[0]; eur.status = "APPROVED"; // same goods in EUR at ₦1,760 → ₦17,600
  r = await call("ADM", "POST", `/purchase-orders/${eur.id}/pricing-preview`, { outletId: outlet });
  assert.deepEqual([r.body.data.poCurrency, r.body.data.lines[0].landedCostNgn, r.body.data.lines[0].price], ["EUR", 17600, 22000]);

  server.close();
  console.log("warehouseCurrencyHttp: all tests passed");
})().catch((e) => { console.error(e); process.exit(1); });
