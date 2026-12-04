// backend/src/lib/ledger.ts
// Adjustment categories, evidence rules and reversal planning for the movement ledger.
// Movements are never edited or deleted. A wrong one is answered with a REVERSAL that points back at it.
export const WRITEOFF_TYPES = ["DAMAGE_WRITEOFF", "EXPIRY_WRITEOFF"] as const;
/** Every category that changes a batch quantity by a stated difference. ADJUSTMENT and the two write-offs already existed. */
export const ADJUSTMENT_TYPES = ["ADJUSTMENT", "DAMAGE_WRITEOFF", "EXPIRY_WRITEOFF", "STOCKTAKE_VARIANCE", "OPENING_BALANCE_CORRECTION", "OTHER_AUTHORIZED_ADJUSTMENT"] as const;
export type AdjustmentType = (typeof ADJUSTMENT_TYPES)[number];
/** Categories a person may pick by hand (a stocktake variance only comes from an approved stocktake). */
export const MANUAL_ADJUSTMENT_TYPES: AdjustmentType[] = ["ADJUSTMENT", "DAMAGE_WRITEOFF", "EXPIRY_WRITEOFF", "OPENING_BALANCE_CORRECTION", "OTHER_AUTHORIZED_ADJUSTMENT"];
export const isAdjustmentType = (t: string): t is AdjustmentType => (ADJUSTMENT_TYPES as readonly string[]).includes(t);
export const DEFAULT_HIGH_VALUE_NGN = 100_000;

export interface EvidenceSettings { evidenceRequired?: string[]; highValueWriteoffNgn?: number | null }
export function evidenceRule(a: { type: string; delta: number; valueNgn: number; evidenceCount: number; confirmed?: boolean }, s: EvidenceSettings = {}) {
  const limit = s.highValueWriteoffNgn ?? DEFAULT_HIGH_VALUE_NGN;
  const decrease = a.delta < 0;
  const high = decrease && a.valueNgn >= limit;
  const required = (s.evidenceRequired ?? []).includes(a.type) || high;
  const problems: string[] = [];
  if (required && a.evidenceCount < 1) problems.push(high ? `This is worth ₦${Math.round(a.valueNgn).toLocaleString()} (limit ₦${limit.toLocaleString()}): attach a photo or document` : `Evidence is required for ${a.type.replace(/_/g, " ").toLowerCase()}: attach a photo or document`);
  if (high && !a.confirmed) problems.push(`High-value correction (₦${Math.round(a.valueNgn).toLocaleString()}): confirm that you have checked it`);
  return { required, high, problems, limit };
}

/** Reason must say something; high-risk categories need a proper sentence. */
export const reasonOk = (type: string, reason: string, high: boolean) => {
  const r = (reason ?? "").trim();
  return high || (WRITEOFF_TYPES as readonly string[]).includes(type) ? r.length >= 10 : r.length >= 3;
};

export interface MovementLike { id: string; movementNo: string; type: string; batchId?: string | null; qty: number; productId: string; sku: string; productName: string; batchNo?: string | null }
const REVERSIBLE = [...ADJUSTMENT_TYPES, "OPENING_BALANCE"];

/** What a reversal would do, or why it can't be done (a thrown plain-English error). */
export function planReversal(m: MovementLike, alreadyReversedBy: MovementLike | undefined, batch: { id: string; qty: number } | null, reason: string) {
  if (m.type === "REVERSAL") throw new Error("A reversal cannot itself be reversed — record a new correction instead");
  if (alreadyReversedBy) throw new Error(`This movement was already reversed by ${alreadyReversedBy.movementNo}`);
  if (!REVERSIBLE.includes(m.type)) {
    const why: Record<string, string> = {
      STORE_DISPATCH: "A dispatch to the store is undone through the returns process, not a reversal",
      INTERNAL_TRANSFER: "Undo a transfer by transferring the stock back",
      BIN_RELOCATION: "Undo a shelf move by moving the stock back",
      PURCHASE_RECEIPT: "Correct a receipt with an adjustment that explains what was wrong",
    };
    throw new Error(why[m.type] ?? "This kind of movement cannot be reversed");
  }
  if (!m.batchId || !batch) throw new Error("The batch this movement changed no longer exists");
  if (!reason || reason.trim().length < 5) throw new Error("A reason is required to reverse a movement");
  const delta = -m.qty;
  if (batch.qty + delta < -1e-9) throw new Error(`Cannot reverse: only ${batch.qty} left in the batch, and reversing needs to remove ${-delta}`);
  return { batchId: batch.id, delta, type: "REVERSAL" as const, note: `Reversal of ${m.movementNo}: ${reason.trim()}` };
}
