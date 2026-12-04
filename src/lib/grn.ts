// backend/src/lib/grn.ts
// Goods Received Notes: one per physical delivery. Pure rules for duplicates and for how much of a PO is
// still open to receive, counting deliveries that are recorded but not yet booked.
const EPS = 1e-9;
export interface GrnLine { itemIndex: number; pieces: number }
export interface GrnLike { id: string; grnNo?: string; poId: string; status: string; deliveryRef?: string | null; lines: GrnLine[] }

/** Deliveries that are recorded and waiting (not yet stock, not dead). */
export const OPEN_GRN = ["PENDING", "VERIFIED"];
export const isLiveGrn = (g: { status: string }) => g.status !== "REJECTED" && g.status !== "CANCELLED";

export const normRef = (r: unknown) => String(r ?? "").trim().toUpperCase().replace(/\s+/g, " ");

/** The same supplier delivery note on the same PO may only be booked once. */
export function duplicateDelivery(grns: GrnLike[], poId: string, deliveryRef: unknown, exceptId?: string): GrnLike | undefined {
  const ref = normRef(deliveryRef);
  if (!ref) return undefined;
  return grns.find((g) => g.poId === poId && g.id !== exceptId && isLiveGrn(g) && normRef(g.deliveryRef) === ref);
}

/** Pieces waiting in open GRNs for each PO line, optionally leaving one GRN out (the one being decided). */
export function pendingPieces(grns: GrnLike[], poId: string, exceptId?: string): Record<number, number> {
  const out: Record<number, number> = {};
  for (const g of grns) {
    if (g.poId !== poId || g.id === exceptId || !OPEN_GRN.includes(g.status)) continue;
    for (const l of g.lines) out[l.itemIndex] = (out[l.itemIndex] ?? 0) + l.pieces;
  }
  return out;
}

export interface OutstandingRow { itemIndex: number; ordered: number; received: number; pending: number; outstanding: number; available: number }
/** ordered − received = outstanding; minus pending deliveries = still free to book. */
export function outstanding(po: { items: { unitQty: number; piecesPerUnit: number; receivedPieces?: number }[] }, pending: Record<number, number> = {}): OutstandingRow[] {
  return po.items.map((i, idx) => {
    const ordered = i.unitQty * i.piecesPerUnit; const received = i.receivedPieces ?? 0; const p = pending[idx] ?? 0;
    return { itemIndex: idx, ordered, received, pending: p, outstanding: Math.max(0, ordered - received), available: Math.max(0, ordered - received - p) };
  });
}

/** Throws a plain-English error if these lines would take a PO line past what is still free. */
export function assertWithinAvailable(po: { items: { name: string; unitQty: number; piecesPerUnit: number; receivedPieces?: number }[] }, lines: GrnLine[], pending: Record<number, number>) {
  const want: Record<number, number> = {};
  for (const l of lines) want[l.itemIndex] = (want[l.itemIndex] ?? 0) + l.pieces;
  const rows = outstanding(po, pending);
  for (const [k, w] of Object.entries(want)) {
    const r = rows[Number(k)]; if (!r) throw new Error("That purchase order line does not exist");
    if (w > r.available + EPS) {
      const waiting = r.pending > 0 ? `, and ${r.pending} more ${r.pending === 1 ? "is" : "are"} already waiting in another delivery note` : "";
      throw new Error(`${po.items[Number(k)].name}: receiving ${w} exceeds the ${r.available} still free to receive (${r.outstanding} outstanding${waiting})`);
    }
  }
}

/** Pieces that differ between what was recorded and what the manager counted. */
export const discrepancy = (recorded: GrnLine[], verified: GrnLine[]): number => {
  const sum = (ls: GrnLine[]) => ls.reduce((s, l) => s + l.pieces, 0);
  return Math.abs(sum(recorded) - sum(verified));
};
