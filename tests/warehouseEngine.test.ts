import assert from "node:assert/strict";
import { planPoReceipt, planStoreInvoice, planTransfer, planAdjustment, poOrderedPieces } from "../src/lib/warehouseEngine";

const d = (s: string) => new Date(s);
const po: any = {
  id: "po1", poNumber: "PO-1", currency: "EUR", exchangeRate: 2, status: "APPROVED",
  items: [
    { productId: "p1", sku: "S1", name: "Foam", unitName: "Carton", piecesPerUnit: 10, unitQty: 10, unitCost: 10, weightKg: 1, receivedPieces: 0 }, // 100 pcs
    { productId: "p2", sku: "S2", name: "Spray", unitName: "Carton", piecesPerUnit: 20, unitQty: 5, unitCost: 30, weightKg: 3, receivedPieces: 0 }, // 100 pcs
  ],
  surcharges: [{ name: "Freight", method: "WEIGHT", amountNgn: 400, amount: 400, currency: "NGN", category: "FREIGHT" }],
};
assert.equal(poOrderedPieces(po.items[0]), 100);

// ── receipt: landed cost becomes batch cost; partial then full ──
{
  const loc = { id: "L1", name: "Central" };
  const r = planPoReceipt(po, [{ itemIndex: 0, pieces: 60, batchNo: "B1", expiryDate: d("2027-01-01") }], loc);
  assert.equal(r.batches.length, 1);
  assert.equal(r.batches[0].qty, 60);
  assert.equal(r.batches[0].costNgn, 21); // (100*10*2 + 100 alloc)/100
  assert.equal(r.batches[0].batchNo, "B1");
  assert.equal(r.movements[0].type, "PURCHASE_RECEIPT");
  assert.equal(r.movements[0].qty, 60);
  assert.equal(r.itemReceived[0], 60);
  assert.equal(r.newStatus, "PARTIALLY_RECEIVED");
  // finish everything
  const po2 = { ...po, items: po.items.map((i: any, k: number) => ({ ...i, receivedPieces: k === 0 ? 60 : 0 })) };
  const r2 = planPoReceipt(po2, [{ itemIndex: 0, pieces: 40, batchNo: "B2" }, { itemIndex: 1, pieces: 100, batchNo: "B3" }], loc);
  assert.equal(r2.newStatus, "RECEIVED");
  // over-receiving, zero, bad index, wrong status, missing batch no
  assert.throws(() => planPoReceipt(po2, [{ itemIndex: 0, pieces: 41, batchNo: "x" }], loc), /exceeds|outstanding/i);
  assert.throws(() => planPoReceipt(po, [{ itemIndex: 0, pieces: 0, batchNo: "x" }], loc), /greater than 0/i);
  assert.throws(() => planPoReceipt(po, [{ itemIndex: 9, pieces: 1, batchNo: "x" }], loc), /line/i);
  assert.throws(() => planPoReceipt({ ...po, status: "DRAFT" }, [{ itemIndex: 0, pieces: 1, batchNo: "x" }], loc), /approved/i);
  assert.throws(() => planPoReceipt(po, [{ itemIndex: 0, pieces: 1, batchNo: " " }], loc), /batch/i);
  assert.throws(() => planPoReceipt(po, [], loc), /nothing/i);
  // same item twice in one receipt can't exceed outstanding combined
  assert.throws(() => planPoReceipt(po, [{ itemIndex: 0, pieces: 70, batchNo: "a" }, { itemIndex: 0, pieces: 70, batchNo: "b" }], loc), /exceeds|outstanding/i);
}

// ── store invoice: FEFO deduction + store increment ──
{
  const batches = [
    { id: "b1", productId: "p1", sku: "S1", productName: "Foam", batchNo: "B1", qty: 30, expiryDate: d("2026-12-20"), status: "ACTIVE", receivedAt: d("2026-01-01"), locationId: "L1" },
    { id: "b2", productId: "p1", sku: "S1", productName: "Foam", batchNo: "B2", qty: 50, expiryDate: d("2027-06-01"), status: "ACTIVE", receivedAt: d("2026-01-01"), locationId: "L1" },
    { id: "b3", productId: "p1", sku: "S1", productName: "Foam", batchNo: "B3", qty: 999, expiryDate: d("2026-12-01"), status: "ACTIVE", receivedAt: d("2026-01-01"), locationId: "OTHER" },
  ];
  const inv: any = { id: "i1", invoiceNo: "WINV-1", fromLocationId: "L1", fromName: "Central", toName: "Supermarket", items: [{ productId: "p1", sku: "S1", name: "Foam", pieces: 40, unitPrice: 5, lineTotal: 200 }] };
  const r = planStoreInvoice(inv, batches);
  assert.deepEqual(r.deductions, [{ batchId: "b1", productId: "p1", qty: 30 }, { batchId: "b2", productId: "p1", qty: 10 }]);
  assert.deepEqual(r.storeIncrements, [{ productId: "p1", pieces: 40 }]);
  assert.equal(r.movements.length, 2);
  assert.ok(r.movements.every((m) => m.type === "STORE_DISPATCH" && m.qty < 0));
  // short stock → clear error naming the product, nothing partial
  inv.items[0].pieces = 500;
  assert.throws(() => planStoreInvoice(inv, batches), /Foam.*short|not enough/i);
  // two lines of the same product are summed against the same batches
  inv.items = [{ productId: "p1", sku: "S1", name: "Foam", pieces: 50, unitPrice: 5, lineTotal: 250 }, { productId: "p1", sku: "S1", name: "Foam", pieces: 40, unitPrice: 5, lineTotal: 200 }];
  assert.throws(() => planStoreInvoice(inv, batches), /short|not enough/i); // 90 > 80 at L1
  assert.throws(() => planStoreInvoice({ ...inv, items: [] }, batches), /no items/i);
}

// ── transfer / adjustment ──
{
  const b: any = { id: "b1", productId: "p1", sku: "S1", productName: "Foam", batchNo: "B1", qty: 30, expiryDate: d("2027-01-01"), status: "ACTIVE", costNgn: 21, locationId: "L1", locationName: "Central" };
  const t = planTransfer(b, 12, { id: "L2", name: "Depot" });
  assert.equal(t.sourceQty, 18);
  assert.equal(t.destination.qty, 12);
  assert.equal(t.destination.locationId, "L2");
  assert.equal(t.destination.batchNo, "B1");
  assert.equal(t.destination.costNgn, 21);
  assert.equal(t.movement.type, "INTERNAL_TRANSFER");
  assert.throws(() => planTransfer(b, 31, { id: "L2", name: "x" }), /only 30/i);
  assert.throws(() => planTransfer(b, 5, { id: "L1", name: "x" }), /different/i);
  assert.throws(() => planTransfer(b, 0, { id: "L2", name: "x" }), /greater than 0/i);
  assert.equal(planTransfer(b, 30, { id: "L2", name: "x" }).sourceStatus, "DEPLETED");

  const a = planAdjustment(b, -18, "DAMAGE_WRITEOFF", "Broken pallet");
  assert.equal(a.newQty, 12);
  assert.equal(a.movement.qty, -18);
  assert.equal(a.movement.type, "DAMAGE_WRITEOFF");
  assert.throws(() => planAdjustment(b, -31, "DAMAGE_WRITEOFF", "x"), /only 30/i);
  assert.throws(() => planAdjustment(b, 0, "ADJUSTMENT", "x"), /zero/i);
  assert.throws(() => planAdjustment(b, -1, "ADJUSTMENT", " "), /reason/i);
  assert.equal(planAdjustment(b, 5, "ADJUSTMENT", "recount").newQty, 35);
  assert.throws(() => planAdjustment(b, 5, "DAMAGE_WRITEOFF", "x"), /decrease/i);
}
console.log("warehouseEngine: all tests passed");
