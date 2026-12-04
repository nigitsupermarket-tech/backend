// Run: npx tsx tests/warehouseReverseImport.test.ts
import assert from "node:assert/strict";
import { planReversal } from "../scripts/reverse-warehouse-import";
const imp = { id: "I1", number: "IMP-1", createdAt: new Date("2026-12-03T05:00:00Z"), rows: [{ code: "S1" }, { code: "S2" }, { code: "S3" }] };
const T = (h: number) => new Date(Date.UTC(2026, 11, 3, 5 + h));
const base = () => ({
  imports: [imp],
  batches: [{ id: "B1", productId: "P1", refKey: "imp:I1:2", batchNo: "OPEN-1" }, { id: "B2", productId: "P2", refKey: "imp:I1:3", batchNo: "OPEN-2" }, { id: "B3", productId: "P3", refKey: null, poNumber: "IMP-1", batchNo: "OLD" }, { id: "BX", productId: "PX", refKey: null, poNumber: "PO-9", batchNo: "REAL" }],
  movements: [{ id: "M1", type: "OPENING_BALANCE", refType: "IMPORT", refId: "I1", batchId: "B1" }, { id: "M2", type: "OPENING_BALANCE", refType: "IMPORT", refId: "I1", batchId: "B2", idempotencyKey: "imp:I1:3" }, { id: "M3", type: "OPENING_BALANCE", refType: "IMPORT", refId: "I1", batchId: "B3" }, { id: "MX", type: "PURCHASE_RECEIPT", refType: "PO", refId: "PO9", batchId: "BX" }],
  products: [
    { id: "P1", name: "Foam", barcode: "S1", status: "DRAFT", importRef: "imp:I1:2", createdAt: T(1) },
    { id: "P2", name: "Cheese", barcode: "S2", status: "DRAFT", importRef: "imp:I1:3", createdAt: T(1) },
    { id: "P3", name: "Old attempt", barcode: "S3", status: "DRAFT", importRef: null, createdAt: T(1) },
    { id: "PX", name: "Real product", barcode: "S9", status: "ACTIVE", importRef: null, createdAt: T(-99) },
    { id: "PY", name: "Active store product with a sheet code", barcode: "S1", status: "ACTIVE", importRef: null, createdAt: T(2) },
    { id: "PZ", name: "Draft before the import", barcode: "S2", status: "DRAFT", importRef: null, createdAt: T(-5) },
  ],
  productsInUse: new Set<string>(), batchesOutsideImport: [] as any[],
});
let p = planReversal(base());
assert.deepEqual(p.movementIds.sort(), ["M1", "M2", "M3"], "only the import's movements");
assert.deepEqual(p.batchIds.sort(), ["B1", "B2", "B3"], "keyed and older keyless import batches, not other batches");
assert.deepEqual(p.productIds.sort(), ["P1", "P2", "P3"], "stamped + unstamped draft from an older attempt; never an ACTIVE product or one that pre-dates the import");
assert.equal(p.stampedProducts, 2); assert.equal(p.unstampedProducts, 1); assert.deepEqual(p.blockers, []);
// stock has since moved on → refuse
let b = base(); b.movements.push({ id: "MT", type: "INTERNAL_TRANSFER", refType: "TRANSFER", refId: "T1", batchId: "B1", movementNo: "MV-77" } as any);
p = planReversal(b); assert.ok(p.blockers.some((x) => /later INTERNAL_TRANSFER movement \(MV-77\)/.test(x)), "later movement blocks");
// a product that has been sold is never deleted
b = base(); b.productsInUse.add("P1"); p = planReversal(b);
assert.ok(!p.productIds.includes("P1") && p.blockers.some((x) => /"Foam" is already used/.test(x)));
// an older-attempt product that also has real stock is kept
b = base(); b.batchesOutsideImport.push({ id: "BO", productId: "P3" }); p = planReversal(b);
assert.ok(!p.productIds.includes("P3") && p.blockers.some((x) => /Old attempt/.test(x)));
// two imports at once; nothing to do for none
// imports made after the catalogue split: stamped WAREHOUSE products are removed from their own list
b = base(); b.products.push({ id: "W1", name: "Wh item", barcode: "S1", status: "ACTIVE", importRef: "imp:I1:2", createdAt: T(1), warehouse: true } as any);
p = planReversal(b); assert.deepEqual(p.warehouseProductIds, ["W1"]); assert.ok(!p.productIds.includes("W1"));
assert.deepEqual(planReversal({ ...base(), imports: [] }), { movementIds: [], batchIds: [], productIds: [], warehouseProductIds: [], stampedProducts: 0, unstampedProducts: 0, blockers: [] });
console.log("warehouseReverseImport: all tests passed");
