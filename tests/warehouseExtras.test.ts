// Run: npx tsx tests/warehouseExtras.test.ts
// Shelf moves, product saves, price sync, imports and outlet-aware dispatch, through the approval queue.
import assert from "node:assert/strict";
import path from "node:path";

const stub = (id: string, exports: any) => {
  const p = require.resolve(id);
  require.cache[p] = { id: p, filename: p, loaded: true, children: [], paths: [], path: path.dirname(p), exports } as any;
};
type Row = Record<string, any>;
const T: Record<string, Row[]> = {};
const MODELS = ["warehouseGrn","warehouseStocktake","warehouseStocktakeLine","warehouseSetting","purchaseOrder","warehouseLocation","warehouseBatch","warehouseMovement","warehouseInvoice","warehouseApproval","attachment","product","warehouseProduct","inventoryLog","siteSetting","warehouseBin","priceProposal","warehouseProductPrice","warehouseImport","category","brand","warehouseSnapshot","warehouseActivity"];
let seq = 0;
const DEFAULTS: Record<string, Row> = { warehouseApproval: { status: "PENDING" }, warehouseBatch: { status: "ACTIVE" }, attachment: { confirmed: false } };
const matchVal = (rv: any, v: any) => (v && typeof v === "object" && !(v instanceof Date) && !Array.isArray(v) ? (("in" in v ? v.in.includes(rv) : true) && ("gt" in v ? rv > v.gt : true) && ("gte" in v ? rv >= v.gte : true) && ("lt" in v ? rv < v.lt : true) && ("lte" in v ? rv <= v.lte : true) && ("not" in v ? rv !== v.not : true)) : rv === v);
const match = (r: Row, w: Row = {}): boolean => Object.entries(w).every(([k, v]) => k === "NOT" ? !match(r, v as Row) : matchVal(r[k], v));
const applyData = (r: Row, data: Row) => { for (const [k, v] of Object.entries(data)) r[k] = v && typeof v === "object" && !(v instanceof Date) && !Array.isArray(v) && "set" in v ? (v as any).set : v; };
const model = (n: string) => ({
  findFirst: async ({ where }: any = {}) => T[n].find((r) => match(r, where)) ?? null,
  findMany: async ({ where }: any = {}) => T[n].filter((r) => match(r, where)),
  findUnique: async ({ where }: any) => T[n].find((r) => match(r, where)) ?? null,
  count: async ({ where }: any = {}) => T[n].filter((r) => match(r, where)).length,
  createMany: async ({ data }: any) => { for (const d of data) T[n].push({ id: `${n}${++seq}`, createdAt: new Date(), ...(DEFAULTS[n] ?? {}), ...d }); return { count: data.length }; },
  create: async ({ data }: any) => { const row = { id: `${n}${++seq}`, createdAt: new Date(), ...(DEFAULTS[n] ?? {}), ...data }; T[n].push(row); return row; },
  update: async ({ where, data }: any) => { const r = T[n].find((x) => match(x, where)); if (!r) throw new Error("not found"); applyData(r, data); return r; },
  updateMany: async ({ where, data }: any) => { const rows = T[n].filter((r) => match(r, where)); rows.forEach((r) => applyData(r, data)); return { count: rows.length }; },
  upsert: async ({ where, create, update }: any) => {
    const w = where.productId_channel ?? where;
    const r = T[n].find((x) => match(x, w));
    if (r) { applyData(r, update); return r; }
    const row = { id: `${n}${++seq}`, ...create }; T[n].push(row); return row;
  },
});
const fake: any = new Proxy({}, { get: (_t, k: string) => k === "$transaction" ? (fn: any) => fn(fake) : MODELS.includes(k) ? model(k) : undefined });
stub("@prisma/client", { Prisma: { PrismaClientKnownRequestError: class extends Error {}, PrismaClientValidationError: class extends Error {} }, PrismaClient: class {} });
stub("../src/config/database", { __esModule: true, default: fake });

const CAT = "69e5aa4f40cdaab22a0a1b02";
const reset = () => {
  for (const m of MODELS) T[m] = [];
  T.warehouseSetting = [{ id: "S", requiredUploads: [], baseCurrency: "NGN", useShelves: true }];
  T.warehouseLocation = [{ id: "L1", code: "WH01", name: "Central", isActive: true }];
  T.warehouseBin = [{ id: "B1", locationId: "L1", shelf: "A", line: "1", code: "A-1" }, { id: "B2", locationId: "L1", shelf: "A", line: "2", code: "A-2" }];
  T.category = [{ id: CAT }];
  T.product = [{ id: "P1", name: "Foam", sku: "FOAM-1", slug: "foam", barcode: "1111", price: 100, costPrice: 50, stockQuantity: 5, categoryId: CAT }];
  T.warehouseProduct = T.product.map((p: any) => ({ ...p, status: "ACTIVE" })); T.product.forEach((p: any) => { p.warehouseProductId = p.id; });
  T.warehouseBatch = [{ id: "BT1", productId: "P1", sku: "FOAM-1", productName: "Foam", locationId: "L1", locationName: "Central", batchNo: "B1", qty: 10, costNgn: 60, binId: "B1", shelf: "A", line: "1", status: "ACTIVE" }];
};
const ADMIN = { id: "A1", name: "Boss", role: "ADMIN" };
const STAFF = { id: "U1", name: "Precious", role: "WAREHOUSE" };

(async () => {
  const svc = await import("../src/services/warehouse.service");
  const rej = async (p: Promise<any>, re: RegExp) => { try { await p; } catch (e: any) { assert.match(e.message, re); return; } assert.fail("should have thrown"); };

  // 1) shelf move: queued for staff, split on approval, movement records both shelves
  reset();
  let r = await svc.submitAction("RELOCATE", { batchId: "BT1", qty: 4, toBinId: "B2" }, STAFF);
  assert.equal(r.status, "PENDING_APPROVAL");
  assert.equal(T.warehouseBatch[0].qty, 10, "nothing moves before approval");
  await svc.approveWarehouseCore(T.warehouseApproval[0].id, ADMIN);
  assert.equal(T.warehouseBatch.length, 2);
  assert.equal(T.warehouseBatch[0].qty, 6);
  assert.deepEqual([T.warehouseBatch[1].qty, T.warehouseBatch[1].shelf, T.warehouseBatch[1].line, T.warehouseBatch[1].batchNo], [4, "A", "2", "B1"]);
  assert.deepEqual([T.warehouseMovement[0].type, T.warehouseMovement[0].fromBin, T.warehouseMovement[0].toBin], ["BIN_RELOCATION", "A-1", "A-2"]);
  assert.match(T.warehouseMovement[0].movementNo, /^REL-/);
  await rej(svc.submitAction("RELOCATE", { batchId: "BT1", qty: 4, toBinId: "B1" }, ADMIN), /already on that shelf/i);
  // moving more onto a shelf that already holds the batch merges instead of duplicating
  await svc.submitAction("RELOCATE", { batchId: "BT1", qty: 6, toBinId: "B2" }, ADMIN);
  assert.equal(T.warehouseBatch.length, 2);
  assert.equal(T.warehouseBatch[1].qty, 10);
  assert.equal(T.warehouseBatch[0].status, "DEPLETED");

  // 2) warehouse catalogue: its own list; details only; the store's products are never touched
  reset();
  await rej(svc.submitAction("PRODUCT_SAVE", { input: { name: "Olive Oil", categoryId: CAT, price: 5000 } }, STAFF), /price cannot be set/i);
  await rej(svc.submitAction("PRODUCT_SAVE", { input: { name: "Olive Oil", categoryId: CAT, barcode: "1111" } }, STAFF), /already belongs to "Foam"/);
  r = await svc.submitAction("PRODUCT_SAVE", { input: { name: "Olive Oil", categoryId: CAT, barcode: "2222", tags: "oil,italian", trackInventory: true, isScalable: true } }, STAFF);
  assert.equal(r.status, "PENDING_APPROVAL");
  assert.equal(T.warehouseProduct.length, 1);
  await svc.approveWarehouseCore(T.warehouseApproval[0].id, ADMIN);
  const made = T.warehouseProduct[1];
  assert.deepEqual([made.name, made.status], ["Olive Oil", "ACTIVE"]);
  assert.match(made.sku, /^OLIOIL-[0-9A-F]{5}$/);
  assert.deepEqual(made.tags, ["oil", "italian"]);
  assert.ok(!("trackInventory" in made) && !("isScalable" in made) && !("price" in made) && !("stockQuantity" in made), "store-only fields never reach the warehouse list");
  assert.equal(T.product.length, 1, "the store's product list is untouched");
  r = await svc.submitAction("PRODUCT_SAVE", { productId: "P1", input: { origin: "Italy", netWeight: "500g" } }, ADMIN);
  assert.equal(r.status, "APPLIED");
  assert.deepEqual([T.warehouseProduct[0].origin, T.warehouseProduct[0].netWeight], ["Italy", "500g"]);
  assert.deepEqual([T.product[0].origin, T.product[0].price], [undefined, 100], "the store product was not edited");
  await rej(svc.submitAction("PRODUCT_SAVE", { productId: "P1", input: { stockQuantity: 99 } }, ADMIN), /cannot be set/i);
  await rej(svc.submitAction("PRODUCT_SAVE", { productId: "P1", input: {} }, ADMIN), /nothing to change/i);

  // 3) price sync: even the admin's own proposal needs a separate approval
  reset();
  T.priceProposal = [{ id: "PR1", number: "PRC-1", poId: "PO1", poNumber: "PO-1", channel: "SUPERMARKET", status: "DRAFT",
    lines: [{ productId: "P1", sku: "FOAM-1", name: "Foam", landedCostNgn: 82.5, price: 120, marginPct: 31.25 }] }];
  r = await svc.submitAction("PRICE_SYNC", { proposalId: "PR1" }, ADMIN);
  assert.equal(r.status, "PENDING_APPROVAL", "admin submissions are approved separately");
  assert.equal(T.priceProposal[0].status, "PENDING_APPROVAL");
  assert.equal(T.product[0].price, 100, "store price untouched until approved");
  await svc.approveWarehouseCore(T.warehouseApproval[0].id, ADMIN);
  assert.deepEqual([T.product[0].price, T.product[0].costPrice], [120, 82.5]);
  assert.equal(T.priceProposal[0].status, "APPLIED");
  assert.deepEqual([T.warehouseProductPrice[0].channel, T.warehouseProductPrice[0].price], ["SUPERMARKET", 120]);
  await rej(svc.submitAction("PRICE_SYNC", { proposalId: "PR1" }, ADMIN), /already processed/i);
  // restaurant channel is recorded but never touches the store product
  reset();
  T.priceProposal = [{ id: "PR2", number: "PRC-2", poId: "PO1", poNumber: "PO-1", channel: "RESTAURANT", status: "DRAFT", lines: [{ productId: "P1", sku: "FOAM-1", name: "Foam", landedCostNgn: 82.5, price: 140, marginPct: 40 }] }];
  await svc.submitAction("PRICE_SYNC", { proposalId: "PR2" }, ADMIN);
  await svc.approveWarehouseCore(T.warehouseApproval[0].id, ADMIN);
  assert.equal(T.product[0].price, 100);
  assert.deepEqual([T.warehouseProductPrice[0].channel, T.warehouseProductPrice[0].price], ["RESTAURANT", 140]);
  // rejecting returns it to the admin with the reason
  reset();
  T.priceProposal = [{ id: "PR3", number: "PRC-3", poId: "PO1", poNumber: "PO-1", channel: "SUPERMARKET", status: "DRAFT", lines: [{ productId: "P1", sku: "FOAM-1", name: "Foam", landedCostNgn: 82.5, price: 120, marginPct: 31 }] }];
  await svc.submitAction("PRICE_SYNC", { proposalId: "PR3" }, ADMIN);
  await svc.rejectWarehouseCore(T.warehouseApproval[0].id, ADMIN, "too high");
  assert.deepEqual([T.priceProposal[0].status, T.priceProposal[0].rejectNote], ["REJECTED", "too high"]);

  // 4) opening-stock import: reason required, admin approves, store stock untouched
  reset();
  const rows = [
    { rowNo: 2, code: "1111", name: "Foam", qty: 20, price: 100, cost: null, group: "WINE", batchNo: null, expiry: null, shelf: "B", line: "7", flags: [] },
    { rowNo: 3, code: "9999", name: "Brand New Cheese KG", qty: 12.5, price: 30000, cost: null, group: "CHEESE", batchNo: null, expiry: null, shelf: null, line: null, flags: [] },
  ];
  T.warehouseImport = [{ id: "IM1", number: "IMP-1", kind: "STOCK", sourceType: "FIRST_IMPORT", template: "WAREHOUSE_STOCK", status: "PREVIEW", reason: "", locationId: "L1",
    options: { selected: [2, 3], createMissing: true, usePriceForNew: true, categoryMap: { CHEESE: CAT } }, rows }];
  await rej(svc.submitAction("IMPORT", { importId: "IM1" }, ADMIN), /reason is required/i);
  T.warehouseImport[0].reason = "Moving off the old stock system";
  r = await svc.submitAction("IMPORT", { importId: "IM1" }, ADMIN);
  assert.equal(r.status, "PENDING_APPROVAL");
  assert.equal(T.warehouseImport[0].status, "PENDING_APPROVAL");
  assert.equal(T.warehouseBatch.length, 1, "nothing written before approval");
  await svc.approveWarehouseCore(T.warehouseApproval[0].id, ADMIN);
  assert.equal(T.warehouseImport[0].status, "APPLIED");
  assert.equal(T.warehouseBatch.length, 3);
  const opening = T.warehouseBatch.filter((b) => b.poNumber === "IMP-1");
  assert.deepEqual(opening.map((b) => [b.productName, b.qty]).sort(), [["Brand New Cheese KG", 12.5], ["Foam", 20]]);
  assert.deepEqual(opening.find((b) => b.productName === "Foam")!.shelf, "B");
  assert.ok(T.warehouseBin.some((b) => b.shelf === "B" && b.line === "7"), "an unknown shelf in the file is created");
  assert.equal(T.warehouseMovement.filter((m) => m.type === "OPENING_BALANCE").length, 2);
  assert.match(T.warehouseMovement[0].movementNo, /^OPN-/);
  const cheese = T.warehouseProduct.find((p) => p.name === "Brand New Cheese KG")!;
  assert.deepEqual([cheese.status, cheese.barcode, "price" in cheese, "stockQuantity" in cheese, "slug" in cheese], ["ACTIVE", "9999", false, false, false], "a new warehouse product: no store fields");
  assert.equal(T.product.length, 1, "no product was added to the store");
  assert.equal(T.product[0].stockQuantity, 5, "the store's own stock is never touched by an import");
  await rej(svc.approveWarehouseCore(T.warehouseApproval[0].id, ADMIN), /already approved|no longer pending/i);

  // 5) a restaurant invoice dispatches stock but does not add to the supermarket's shelf stock
  reset();
  for (const [toType, expected] of [["RESTAURANT", 5], ["SUPERMARKET", 8], [undefined, 8]] as const) {
    reset();
    T.warehouseInvoice = [{ id: "INV1", invoiceNo: "INV-1", status: "DRAFT", fromLocationId: "L1", fromName: "Central", toName: "Cafe", toType, totalNgn: 300, dispatchedAt: null,
      items: [{ productId: "P1", sku: "FOAM-1", name: "Foam", pieces: 3 }], attachmentIds: [] }];
    await svc.submitAction("STORE_INVOICE", { invoiceId: "INV1" }, ADMIN);
    assert.equal(T.product[0].stockQuantity, expected, String(toType));
    if (toType === "RESTAURANT") { assert.equal(T.warehouseBatch[0].qty, 10, "a restaurant invoice is only authorised by approval"); await (await import("../src/services/transfer.service")).dispatchTransfer("INV1", {}, ADMIN as any); }
    assert.equal(T.warehouseBatch[0].qty, 7);
  }

  console.log("warehouseExtras: all tests passed");
})();
