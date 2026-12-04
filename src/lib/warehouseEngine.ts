// backend/src/lib/warehouseEngine.ts
//
// Pure planners for every stock-affecting warehouse action. Each takes the
// current state and returns exactly what the DB layer must write (or throws a
// plain-English error) — so the rules are unit-tested without a database and
// the executor in warehouse.service.ts is a thin, dumb applier.
import { allocateFefo, PickBatch } from "./batchAllocation";
import { computeLandedCost, AllocMethod } from "./landedCost";
import { binCode } from "./binRules";
import { ADJUSTMENT_TYPES, WRITEOFF_TYPES } from "./ledger";

const EPS = 1e-9;
const fail = (m: string): never => { throw new Error(m); };

export interface PoItemLike {
  productId: string; sku: string; name: string; unitName: string;
  piecesPerUnit: number; unitQty: number; unitCost: number;
  weightKg?: number | null; volumeCbm?: number | null; receivedPieces?: number;
}
export interface PoLike {
  id: string; poNumber: string; status: string; currency: string; exchangeRate: number;
  items: PoItemLike[];
  surcharges: { name: string; method: string; amountNgn: number }[];
}
export interface MovementPlan {
  type: string; productId: string; sku: string; productName: string;
  batchId?: string; batchNo?: string; fromName?: string; toName?: string;
  fromBin?: string; toBin?: string;
  fromLocationId?: string; toLocationId?: string;
  qtyBefore?: number; qtyAfter?: number; reversalOf?: string;
  qty: number; refType?: string; refId?: string; note?: string;
}
export interface BinRef { id: string; shelf: string; line: string }

export const poOrderedPieces = (i: PoItemLike) => i.unitQty * i.piecesPerUnit;

export function poLandedLines(po: PoLike) {
  return computeLandedCost({
    items: po.items.map((i, idx) => ({
      key: String(idx), pieces: poOrderedPieces(i), unitCost: i.unitCost, piecesPerUnit: i.piecesPerUnit,
      weightKg: i.weightKg ?? undefined, volumeCbm: i.volumeCbm ?? undefined,
    })),
    rate: po.exchangeRate,
    surcharges: po.surcharges.map((s) => ({ name: s.name, method: s.method as AllocMethod, amountNgn: s.amountNgn })),
  });
}

// ── Receiving goods against an approved PO ───────────────────────────────────
export function planPoReceipt(
  po: PoLike,
  lines: { itemIndex: number; pieces: number; batchNo: string; expiryDate?: Date | null; bin?: BinRef | null }[],
  location: { id: string; name: string },
) {
  if (!["APPROVED", "PARTIALLY_RECEIVED"].includes(po.status)) fail("Only an approved purchase order can be received");
  if (!lines.length) fail("Nothing to receive");

  const landed = poLandedLines(po);
  const receivedNow: Record<number, number> = {};
  const batches: any[] = [];
  const movements: MovementPlan[] = [];

  for (const l of lines) {
    const item = po.items[l.itemIndex];
    if (!item) fail("That purchase order line does not exist");
    if (!(l.pieces > 0)) fail("Quantity must be greater than 0");
    if (!l.batchNo || !l.batchNo.trim()) fail("A batch number is required for every received line");
    receivedNow[l.itemIndex] = (receivedNow[l.itemIndex] ?? 0) + l.pieces;
    const outstanding = poOrderedPieces(item) - (item.receivedPieces ?? 0);
    if (receivedNow[l.itemIndex] > outstanding + EPS)
      fail(`${item.name}: receiving ${receivedNow[l.itemIndex]} exceeds the ${outstanding} still outstanding`);

    const cost = landed.lines[l.itemIndex].landedPerPiece;
    batches.push({
      productId: item.productId, sku: item.sku, productName: item.name,
      locationId: location.id, locationName: location.name,
      batchNo: l.batchNo.trim(), expiryDate: l.expiryDate ?? null,
      qty: l.pieces, costNgn: Math.round(cost * 100) / 100, poId: po.id, poNumber: po.poNumber,
      ...(l.bin ? { binId: l.bin.id, shelf: l.bin.shelf, line: l.bin.line } : {}),
    });
    movements.push({
      type: "PURCHASE_RECEIPT", productId: item.productId, sku: item.sku, productName: item.name,
      batchNo: l.batchNo.trim(), fromName: po.poNumber, toName: location.name, qty: l.pieces,
      toBin: l.bin ? binCode(l.bin.shelf, l.bin.line) : undefined,
      toLocationId: location.id,
      refType: "PO", refId: po.id,
    });
  }

  const itemReceived = po.items.map((i, idx) => (i.receivedPieces ?? 0) + (receivedNow[idx] ?? 0));
  const done = po.items.every((i, idx) => itemReceived[idx] + EPS >= poOrderedPieces(i));
  return { batches, movements, itemReceived, newStatus: done ? "RECEIVED" : "PARTIALLY_RECEIVED" };
}

// ── Warehouse → store invoice (applied on approval) ──────────────────────────
export interface InvBatch extends PickBatch { productId: string; sku: string; productName: string; batchNo: string; locationId: string }

export function planStoreInvoice(
  inv: { id: string; invoiceNo: string; fromLocationId: string; fromName: string; toName: string; items: { productId: string; sku: string; name: string; pieces: number }[] },
  batches: InvBatch[],
) {
  if (!inv.items.length) fail("This invoice has no items");
  // Several lines of one product draw from the same batches, so sum first.
  const need = new Map<string, { pieces: number; sku: string; name: string }>();
  for (const it of inv.items) {
    if (!(it.pieces > 0)) fail(`${it.name}: quantity must be greater than 0`);
    const cur = need.get(it.productId) ?? { pieces: 0, sku: it.sku, name: it.name };
    cur.pieces += it.pieces;
    need.set(it.productId, cur);
  }

  const deductions: { batchId: string; productId: string; qty: number }[] = [];
  const movements: MovementPlan[] = [];
  const storeIncrements: { productId: string; pieces: number }[] = [];
  const byId = new Map(batches.map((b) => [b.id, b]));

  for (const [productId, n] of need) {
    const pool = batches.filter((b) => b.productId === productId && b.locationId === inv.fromLocationId);
    const { picks, shortfall } = allocateFefo(pool, n.pieces);
    if (shortfall > 0) fail(`${n.name}: not enough stock at ${inv.fromName} (short by ${shortfall})`);
    for (const p of picks) {
      const b = byId.get(p.batchId)!;
      deductions.push({ batchId: p.batchId, productId, qty: p.qty });
      movements.push({
        type: "STORE_DISPATCH", productId, sku: n.sku, productName: n.name, batchId: b.id, batchNo: b.batchNo,
        fromName: inv.fromName, toName: inv.toName, qty: -p.qty, refType: "INVOICE", refId: inv.id, note: inv.invoiceNo,
        fromLocationId: inv.fromLocationId, qtyBefore: b.qty, qtyAfter: Math.round((b.qty - p.qty) * 1e6) / 1e6,
      });
    }
    storeIncrements.push({ productId, pieces: n.pieces });
  }
  return { deductions, storeIncrements, movements };
}

// ── Internal transfer between locations ──────────────────────────────────────
type BatchLike = { id: string; productId: string; sku: string; productName: string; batchNo: string; qty: number; expiryDate: Date | null; costNgn: number; locationId: string; locationName: string; binId?: string | null; shelf?: string | null; line?: string | null };
const placeOf = (b: { shelf?: string | null; line?: string | null }) => (b.shelf && b.line ? binCode(b.shelf, b.line) : undefined);

export function planTransfer(
  batch: BatchLike,
  qty: number,
  to: { id: string; name: string },
  toBin?: (BinRef & { locationId: string }) | null,
) {
  if (!(qty > 0)) fail("Quantity must be greater than 0");
  if (to.id === batch.locationId) fail("Destination must be a different location");
  if (toBin && toBin.locationId !== to.id) fail("That shelf/line is not in the destination location");
  if (qty > batch.qty + EPS) fail(`Only ${batch.qty} available in this batch`);
  const sourceQty = Math.max(0, batch.qty - qty);
  return {
    sourceQty,
    sourceStatus: sourceQty <= EPS ? "DEPLETED" : "ACTIVE",
    destination: {
      productId: batch.productId, sku: batch.sku, productName: batch.productName, batchNo: batch.batchNo,
      expiryDate: batch.expiryDate, costNgn: batch.costNgn, locationId: to.id, locationName: to.name, qty,
      ...(toBin ? { binId: toBin.id, shelf: toBin.shelf, line: toBin.line } : {}),
    },
    movement: {
      type: "INTERNAL_TRANSFER", productId: batch.productId, sku: batch.sku, productName: batch.productName,
      batchId: batch.id, batchNo: batch.batchNo, fromName: batch.locationName, toName: to.name, qty,
      fromBin: placeOf(batch), toBin: toBin ? binCode(toBin.shelf, toBin.line) : undefined,
      fromLocationId: batch.locationId, toLocationId: to.id, qtyBefore: batch.qty, qtyAfter: sourceQty,
    } as MovementPlan,
  };
}

// ── Move stock between shelves/lines inside ONE location ─────────────────────
export function planRelocate(batch: BatchLike, qty: number, toBin: BinRef & { locationId: string }) {
  if (!(qty > 0)) fail("Quantity must be greater than 0");
  if (toBin.locationId !== batch.locationId) fail("That shelf is in a different location — use a transfer instead");
  if (toBin.id === batch.binId) fail("This stock is already on that shelf/line");
  if (qty > batch.qty + EPS) fail(`Only ${batch.qty} available in this batch`);
  const sourceQty = Math.max(0, batch.qty - qty);
  return {
    sourceQty,
    sourceStatus: sourceQty <= EPS ? "DEPLETED" : "ACTIVE",
    destination: {
      productId: batch.productId, sku: batch.sku, productName: batch.productName, batchNo: batch.batchNo,
      expiryDate: batch.expiryDate, costNgn: batch.costNgn, locationId: batch.locationId, locationName: batch.locationName,
      qty, binId: toBin.id, shelf: toBin.shelf, line: toBin.line,
    },
    movement: {
      type: "BIN_RELOCATION", productId: batch.productId, sku: batch.sku, productName: batch.productName,
      batchId: batch.id, batchNo: batch.batchNo, fromName: batch.locationName, toName: batch.locationName,
      fromBin: placeOf(batch), toBin: binCode(toBin.shelf, toBin.line), qty,
      fromLocationId: batch.locationId, toLocationId: batch.locationId, qtyBefore: batch.qty, qtyAfter: sourceQty,
    } as MovementPlan,
  };
}

// ── Manual adjustment / write-off ────────────────────────────────────────────
export function planAdjustment(
  batch: { id: string; productId: string; sku: string; productName: string; batchNo: string; qty: number; locationName: string },
  delta: number,
  type: string,
  reason: string,
) {
  if (!delta) fail("Adjustment cannot be zero");
  if (!reason || !reason.trim()) fail("A reason is required");
  if (!ADJUSTMENT_TYPES.includes(type as any)) fail("Unknown adjustment category");
  if (type === "STOCKTAKE_VARIANCE") fail("A stocktake variance can only come from an approved stocktake");
  if ((WRITEOFF_TYPES as readonly string[]).includes(type) && delta > 0) fail("A write-off must decrease stock");
  if (delta < 0 && -delta > batch.qty + EPS) fail(`Only ${batch.qty} available in this batch`);
  const newQty = Math.max(0, batch.qty + delta);
  return {
    newQty,
    newStatus: newQty <= EPS ? "DEPLETED" : "ACTIVE",
    movement: {
      type, productId: batch.productId, sku: batch.sku, productName: batch.productName, batchId: batch.id, batchNo: batch.batchNo,
      fromName: delta < 0 ? batch.locationName : undefined, toName: delta > 0 ? batch.locationName : undefined,
      qty: delta, note: reason.trim(), qtyBefore: batch.qty, qtyAfter: newQty,
    } as MovementPlan,
  };
}
