import { stockHasLeft } from "./transfers";
// backend/src/lib/reconcile.ts
// Compares the warehouse's own books with the store's. Report only: nothing here ever writes stock.
//
// Stock model: warehouse batches are the warehouse's stock. An approved dispatch takes pieces out of them.
// To the SUPERMARKET it adds the same pieces to Product.stockQuantity (shared by the shop, ecommerce and
// POS, which then deduct on sale). To a restaurant or other customer it only hands the goods over: their
// stock is independent and is not tracked here. So for each product the books should satisfy:
//   1. warehouse on hand  = receipts + openings ± adjustments − dispatches        (the movement ledger)
//   2. pieces dispatched to the supermarket = pieces the store log says it received from those invoices
//   3. store stock = where its own log chain says it should be
export interface RecProduct { id: string; sku: string; name: string; stockQuantity: number }
export interface RecBatch { productId: string; qty: number }
export interface RecMove { productId: string; type: string; qty: number }
export interface RecInvoice { id: string; invoiceNo: string; status: string; lifecycle?: string | null; toType?: string | null; items: { productId: string; pieces: number }[] }
export interface RecLog { productId: string; type: string; previousQty: number; newQty: number; reference?: string | null; createdAt: Date | string }

/** Movement types that change the warehouse total. Transfers and shelf moves only shuffle stock and net to zero. */
export const BALANCE_TYPES = ["PURCHASE_RECEIPT", "OPENING_BALANCE", "STORE_DISPATCH", "DAMAGE_WRITEOFF", "EXPIRY_WRITEOFF", "ADJUSTMENT", "STOCKTAKE_VARIANCE", "OPENING_BALANCE_CORRECTION", "OTHER_AUTHORIZED_ADJUSTMENT", "REVERSAL"];
const r = (n: number) => Math.round(n * 1e6) / 1e6;

export interface RecRow {
  productId: string; sku: string; name: string;
  warehouseOnHand: number; ledgerBalance: number; ledgerVariance: number;
  dispatchedToStore: number; storeReceived: number; dispatchVariance: number;
  dispatchedToOthers: number;
  storeStock: number; storeExpected: number | null; storeVariance: number | null;
  sold: number; returned: number;
  issues: string[];
}

export function reconcile(input: { products: RecProduct[]; batches: RecBatch[]; movements: RecMove[]; invoices: RecInvoice[]; logs: RecLog[] }) {
  const by = <T extends { productId: string }>(xs: T[]) => { const m = new Map<string, T[]>(); for (const x of xs) m.set(x.productId, [...(m.get(x.productId) ?? []), x]); return m; };
  const batches = by(input.batches), moves = by(input.movements), logs = by(input.logs);
  const dispatch = new Map<string, { store: number; others: number }>();
  for (const inv of input.invoices) {
    if (!stockHasLeft(inv as any)) continue;
    const toStore = !inv.toType || inv.toType === "SUPERMARKET";
    for (const it of inv.items) { const d = dispatch.get(it.productId) ?? { store: 0, others: 0 }; if (toStore) d.store += it.pieces; else d.others += it.pieces; dispatch.set(it.productId, d); }
  }
  const rows: RecRow[] = [];
  for (const p of input.products) {
    const onHand = r((batches.get(p.id) ?? []).reduce((s, b) => s + b.qty, 0));
    const ledger = r((moves.get(p.id) ?? []).filter((m) => BALANCE_TYPES.includes(m.type)).reduce((s, m) => s + m.qty, 0));
    const d = dispatch.get(p.id) ?? { store: 0, others: 0 };
    const plog = (logs.get(p.id) ?? []).slice().sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
    const fromWh = r(plog.filter((l) => (l.reference ?? "").startsWith("warehouse-invoice:")).reduce((s, l) => s + (l.newQty - l.previousQty), 0));
    const sold = r(-plog.filter((l) => ["SALE", "POS_SALE", "ONLINE_SALE", "OVERSOLD"].includes(l.type)).reduce((s, l) => s + (l.newQty - l.previousQty), 0));
    const returned = r(plog.filter((l) => ["RETURN", "ONLINE_RETURN"].includes(l.type)).reduce((s, l) => s + (l.newQty - l.previousQty), 0));
    const expected = plog.length ? r(plog[0].previousQty + plog.reduce((s, l) => s + (l.newQty - l.previousQty), 0)) : null;
    const row: RecRow = {
      productId: p.id, sku: p.sku, name: p.name,
      warehouseOnHand: onHand, ledgerBalance: ledger, ledgerVariance: r(onHand - ledger),
      dispatchedToStore: r(d.store), storeReceived: fromWh, dispatchVariance: r(d.store - fromWh), dispatchedToOthers: r(d.others),
      storeStock: p.stockQuantity, storeExpected: expected, storeVariance: expected == null ? null : r(p.stockQuantity - expected),
      sold, returned, issues: [],
    };
    if (Math.abs(row.ledgerVariance) > 1e-9) row.issues.push(`Warehouse batches (${onHand}) do not match the movement ledger (${ledger})`);
    if (Math.abs(row.dispatchVariance) > 1e-9) row.issues.push(row.dispatchVariance > 0 ? `${row.dispatchVariance} pieces approved for the store are missing from the store's log` : `${-row.dispatchVariance} more pieces appear in the store's log than were dispatched`);
    if (row.storeVariance != null && Math.abs(row.storeVariance) > 1e-9) row.issues.push(`Store stock (${p.stockQuantity}) differs from its own log by ${row.storeVariance}`);
    rows.push(row);
  }
  const issues = rows.filter((x) => x.issues.length);
  return {
    rows,
    totals: { products: rows.length, withIssues: issues.length, warehouseOnHand: r(rows.reduce((s, x) => s + x.warehouseOnHand, 0)), dispatchedToStore: r(rows.reduce((s, x) => s + x.dispatchedToStore, 0)), dispatchedToOthers: r(rows.reduce((s, x) => s + x.dispatchedToOthers, 0)), soldFromStore: r(rows.reduce((s, x) => s + x.sold, 0)) },
  };
}
