// Run: npx tsx tests/warehouseHttp3.test.ts
// Shelving switch, outlet pricing, delete-with-snapshot (admin/manager/others), activity log, reports and dashboard over real HTTP.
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
  findMany: async ({ where, orderBy, skip, take }: any = {}) => {
    let rows = T[n].filter((r) => match(r, where));
    const ob = orderBy && Object.entries(orderBy)[0];
    if (ob) rows = [...rows].sort((a, b) => (ob[1] === "desc" ? -1 : 1) * (a[ob[0]] > b[ob[0]] ? 1 : a[ob[0]] < b[ob[0]] ? -1 : 0));
    return rows.slice(skip ?? 0, take === undefined ? undefined : (skip ?? 0) + take);
  },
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
  T.warehouseSetting = [{ id: "S", baseCurrency: "NGN", exchangeRateMode: "MANUAL", requiredUploads: [], expiryAlertDays: 60, defaultMarkupPct: 25, invoicePrefix: "WINV", useShelves: false }];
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
  const wait = () => new Promise((res) => setTimeout(res, 5));

  // 1) shelving is OFF by default: shelf work is refused, receiving ignores shelves, settings can turn it on
  r = await call("ADM", "GET", "/settings");
  assert.equal(r.body.data.useShelves, false);
  T.warehouseBatch = [{ id: "BT1", productId: "P1", sku: "S1", productName: "Foam", locationId: "L1", locationName: "Central", batchNo: "B1", qty: 10, costNgn: 60, status: "ACTIVE" }];
  r = await call("ADM", "POST", "/relocations", { batchId: "BT1", qty: 1, toBinId: "B2" });
  assert.equal(r.status, 400); assert.match(r.body.message, /switched off/i);
  assert.equal((await call("WHS", "PUT", "/settings", { useShelves: true })).status, 403);
  assert.equal((await call("ADM", "PUT", "/settings", { useShelves: "yes" })).status, 400);
  r = await call("ADM", "PUT", "/settings", { useShelves: true });
  assert.equal(r.status, 200); assert.equal(r.body.data.useShelves, true);
  assert.equal((await call("ADM", "GET", "/settings")).body.data.useShelves, true);
  T.warehouseSetting[0].useShelves = undefined; // an old settings document with no value
  assert.equal((await call("ADM", "GET", "/settings")).body.data.useShelves, false, "missing means off");

  // 2) /me tells the app what this person may delete
  r = await call("ADM", "GET", "/me");
  assert.ok(r.body.data.deletableKinds.includes("unit") && r.body.data.deletableKinds.includes("pricing-rule"));
  r = await call("MGR", "GET", "/me");
  assert.ok(r.body.data.deletableKinds.includes("unit")); assert.ok(!r.body.data.deletableKinds.includes("pricing-rule"), "pricing rules stay admin-only");
  assert.deepEqual((await call("ACC", "GET", "/me")).body.data.deletableKinds, ["rate"], "an accountant manages rates, so may ask to delete one");

  // 3) delete with snapshot: admin and manager act at once, a snapshot is kept, restore brings it back
  T.unitType = [{ id: "U1", name: "Crate", code: "CRT", piecesPer: 12, isActive: true }, { id: "U2", name: "Pallet", code: "PLT", piecesPer: 100, isActive: true }];
  r = await call("ADM", "POST", "/records/delete", { kind: "unit", id: "U1", reason: "duplicate" });
  assert.equal(r.status, 200); assert.equal(r.body.data.status, "APPLIED");
  assert.equal(T.unitType.length, 1);
  assert.equal(T.warehouseSnapshot.length, 1);
  assert.deepEqual([T.warehouseSnapshot[0].kind, T.warehouseSnapshot[0].label, T.warehouseSnapshot[0].reason, T.warehouseSnapshot[0].deletedByName], ["unit", "Crate (CRT)", "duplicate", "Boss"]);
  assert.equal(T.warehouseSnapshot[0].data.piecesPer, 12, "the whole record is kept");
  r = await call("MGR", "POST", "/records/delete", { kind: "unit", id: "U2" });
  assert.equal(r.body.data.status, "APPLIED", "managers delete without approval");
  assert.equal((await call("ADM", "GET", "/records/deleted")).body.data.length, 2);
  assert.equal((await call("WHS", "GET", "/records/deleted")).status, 403);
  const snapId = T.warehouseSnapshot.find((x) => x.label.startsWith("Crate")).id;
  r = await call("MGR", "POST", `/records/restore/${snapId}`);
  assert.equal(r.status, 200); assert.equal(T.unitType.length, 1);
  assert.deepEqual([T.unitType[0].id, T.unitType[0].name], ["U1", "Crate"], "same id and fields come back");
  assert.ok(T.warehouseSnapshot.find((x) => x.id === snapId).restoredAt);
  assert.equal((await call("ADM", "POST", `/records/restore/${snapId}`)).status, 400, "only once");

  // 4) everyone else asks: the request waits, nothing is deleted, a manager can approve it from the page
  T.supplier = [{ id: "SP1", name: "Mirato", currency: "NGN", isActive: true }];
  assert.equal((await call("ACC", "POST", "/records/delete", { kind: "supplier", id: "SP1" })).status, 403, "accountant has no delete right");
  r = await call("WHS", "POST", "/records/delete", { kind: "supplier", id: "SP1", reason: "not used" });
  assert.equal(r.status, 200); assert.equal(r.body.data.status, "PENDING_APPROVAL");
  assert.equal(T.supplier.length, 1);
  assert.equal((await call("WHS", "POST", "/records/delete", { kind: "pricing-rule", id: "x" })).status, 403, "pricing rules: admin only");
  const approvalId = r.body.data.approvalId;
  assert.equal((await call("MGR", "GET", "/approvals/pending-count")).body.data.count, 1, "manager sees delete requests");
  assert.equal((await call("MGR", "GET", "/approvals")).body.data.length, 1);
  assert.equal((await call("WHS", "POST", `/approvals/${approvalId}/approve`)).status, 403, "the requester cannot approve their own");
  r = await call("MGR", "POST", `/approvals/${approvalId}/approve`);
  assert.equal(r.status, 200); assert.equal(T.supplier.length, 0);
  const snap = T.warehouseSnapshot.find((x) => x.kind === "supplier");
  assert.deepEqual([snap.deletedByName, snap.approvedByName], ["Precious", "Mgr"]);
  // managers still cannot approve other kinds of request
  T.warehouseApproval.push({ id: "AP9", action: "PRICE_SYNC", status: "PENDING", payload: {}, summary: "x", requestedBy: "WHS", requestedByName: "Precious" });
  assert.equal((await call("MGR", "POST", "/approvals/AP9/approve")).status, 403);
  assert.equal((await call("MGR", "GET", "/approvals?status=PENDING")).body.data.some((a: any) => a.id === "AP9"), false);

  // 5) things still in use cannot be deleted
  T.warehouseBatch = [{ id: "BT1", productId: "P1", sku: "S1", productName: "Foam", locationId: "L1", locationName: "Central", batchNo: "B1", qty: 10, costNgn: 60, status: "ACTIVE" }];
  r = await call("ADM", "POST", "/records/delete", { kind: "location", id: "L1" });
  assert.equal(r.status, 409); assert.match(r.body.message, /10 piece/);
  assert.ok(T.warehouseLocation.length === 1);
  assert.equal((await call("ADM", "POST", "/records/delete", { kind: "nonsense", id: "x" })).status, 400);
  assert.equal((await call("ADM", "POST", "/records/delete", { kind: "unit", id: "missing" })).status, 404);

  // 6) pricing rules are for an outlet; deleting a rate or shelf goes through the same snapshot
  assert.equal((await call("ADM", "POST", "/pricing/rules", { name: "R", method: "MARKUP_PERCENT", value: 20 })).status, 400);
  r = await call("ADM", "POST", "/outlets", { name: "Cafe Roma", type: "RESTAURANT" }); const CAFE = r.body.data.id;
  r = await call("ADM", "POST", "/outlets", { name: "Main Supermarket", type: "SUPERMARKET" }); const SM = r.body.data.id;
  r = await call("ADM", "POST", "/pricing/rules", { name: "Cafe markup", method: "MARKUP_PERCENT", value: 30, outletId: CAFE, isDefault: true });
  assert.equal(r.status, 201); assert.deepEqual([T.pricingRule[0].channel, T.pricingRule[0].outletName], ["RESTAURANT", "Cafe Roma"]);
  r = await call("ADM", "POST", "/pricing/rules", { name: "Super markup", method: "MARKUP_PERCENT", value: 20, outletId: SM, isDefault: true });
  assert.equal(T.pricingRule.filter((x) => x.isDefault).length, 2, "one default per outlet, not per type");
  r = await call("ADM", "POST", "/pricing/rules", { name: "Bad", method: "MARKUP_PERCENT", value: 20, outletId: "gone" });
  assert.equal(r.status, 400);
  r = await call("ADM", "POST", "/outlets/../records/delete", { kind: "outlet", id: CAFE });
  r = await call("ADM", "POST", "/records/delete", { kind: "outlet", id: CAFE });
  assert.equal(r.status, 409); assert.match(r.body.message, /pricing rule/i, "an outlet with rules cannot go");
  T.exchangeRate = [{ id: "X1", currency: "EUR", rateNgn: 1800, isDefault: true }];
  r = await call("ADM", "DELETE", "/rates/X1");
  assert.equal(r.status, 200); assert.equal(T.exchangeRate.length, 0);
  assert.equal(T.warehouseSnapshot.some((x) => x.kind === "rate"), true, "old delete route also keeps a snapshot");

  // 7) products list no longer carries the supermarket's stock
  r = await call("WHS", "GET", "/catalog/products");
  assert.equal(r.status, 200); assert.ok(r.body.data.length > 0);
  assert.ok(r.body.data.every((p: any) => !("storeStock" in p) && "warehouseStock" in p));

  // 8) activity log: changes are recorded; reads are not; a refused attempt is
  await wait();
  const before = T.warehouseActivity.length;
  await call("ADM", "GET", "/units"); await call("ADM", "GET", "/dashboard");
  assert.equal(T.warehouseActivity.length, before, "reading is not logged");
  r = await call("ADM", "POST", "/units", { name: "Outer", code: "OUT", piecesPer: 6 });
  assert.equal(r.status, 201);
  assert.equal(T.warehouseActivity.length, before + 1, "the line exists by the time the response arrives");
  const last = T.warehouseActivity[T.warehouseActivity.length - 1];
  assert.deepEqual([last.userName, last.action, last.entity], ["Boss", "CREATE", "units"]);
  assert.match(last.summary, /Outer/);
  await call("WHS", "POST", "/rates", { currency: "GBP", rateNgn: 2000 });
  assert.ok(T.warehouseActivity.some((a) => a.action === "DENIED" && a.userName === "Precious"));
  assert.ok(T.warehouseActivity.some((a) => a.action === "DELETE" && /Crate/.test(a.summary)), "deletes are logged");
  assert.ok(T.warehouseActivity.some((a) => a.action === "APPROVE" && a.entity === "approvals"), "approvals are logged once");
  assert.equal(T.warehouseActivity.filter((a) => a.action === "APPROVE").length, 1);

  // 9) reading the log: admin and manager only, filtered and paged
  assert.equal((await call("WHS", "GET", "/activity")).status, 403);
  assert.equal((await call("ACC", "GET", "/activity")).status, 403);
  r = await call("MGR", "GET", "/activity?limit=2&page=1");
  assert.equal(r.status, 200); assert.equal(r.body.data.rows.length, 2); assert.ok(r.body.data.total > 2); assert.ok(r.body.data.pages > 1);
  r = await call("ADM", "GET", "/activity?q=outer");
  assert.ok(r.body.data.total >= 1 && r.body.data.rows.every((a: any) => /outer/i.test(a.summary + (a.label ?? ""))));
  r = await call("ADM", "GET", "/activity?action=DENIED");
  assert.ok(r.body.data.rows.every((a: any) => a.action === "DENIED"));

  // 10) reports: who may see which; costs stay hidden from those who cannot see them
  T.warehouseBatch = [
    { id: "BT1", productId: "P1", sku: "S1", productName: "Foam", locationId: "L1", locationName: "Central", batchNo: "B1", qty: 10, costNgn: 60, status: "ACTIVE", expiryDate: null },
  ];
  assert.equal((await call("WHS", "GET", "/reports")).status, 403);
  r = await call("ACC", "GET", "/reports"); assert.equal(r.status, 200); assert.ok(r.body.data.some((x: any) => x.type === "stock-valuation"));
  r = await call("ADM", "GET", "/reports/stock-valuation?groupBy=location");
  assert.equal(r.status, 200); assert.equal(r.body.data.rows[0].pieces, 10); assert.equal(r.body.data.rows[0].value, 600);
  assert.equal((await call("ADM", "GET", "/reports/nope")).status, 404);
  r = await call("ADM", "GET", "/reports/expiry?days=30"); assert.equal(r.status, 200);
  assert.equal((await call("ADM", "GET", "/reports/purchases")).status, 200);
  const raw = await fetch(base + "/reports/stock-valuation/file?format=csv", { headers: { authorization: `Bearer ${generateAccessToken({ userId: "ADM", email: "a@x.com", role: "ADMIN" })}` } });
  assert.equal(raw.status, 200); assert.match(raw.headers.get("content-type") ?? "", /csv/);
  assert.match(await raw.text(), /Foam/);
  assert.ok(T.warehouseActivity.some((a) => a.action === "EXPORT" && /Stock valuation/i.test(a.summary)), "report downloads are logged");

  // 11) dashboard: totals, trend, buckets, attention; recent activity only for those who may see it
  r = await call("ADM", "GET", "/dashboard");
  assert.equal(r.status, 200);
  assert.equal(r.body.data.totalPieces, 10); assert.equal(r.body.data.stockValue, 600);
  assert.equal(r.body.data.movementTrend.length, 30);
  assert.ok(Array.isArray(r.body.data.expiryBuckets) && Array.isArray(r.body.data.attention));
  assert.ok(Array.isArray(r.body.data.recentActivity) && r.body.data.recentActivity.length > 0);
  r = await call("WHS", "GET", "/dashboard");
  assert.equal(r.status, 200); assert.ok(r.body.data.stockValue == null, "no costs for warehouse staff"); assert.equal(r.body.data.totalPieces, 10);
  assert.deepEqual(r.body.data.recentActivity, []);

  server.close();
  console.log("warehouseHttp3: all tests passed");
})().catch((e) => { console.error(e); process.exit(1); });
