// backend/src/lib/restaurantStocktake.ts
// The restaurant's own stocktake rules (pure, tested without a database).
//
//   expected = opening stock + confirmed receipts + customer returns − usage − wastage/losses ± approved corrections
//
// The count is compared with the expected figure and the difference becomes a VARIANCE movement as a *change*, once approved.
// The expected balance is never silently replaced by the count, and a closed stocktake never changes again.
import { RuleError } from "./restaurantLogic";
import { LOSS_TYPES } from "./restaurantStock";
import { r2, r3 } from "./restaurantUnits";

const fail = (m: string, status = 400): never => { throw new RuleError(m, status); };
export const DEFAULT_MATERIAL_PCT = 5;
export const DEFAULT_MATERIAL_VALUE = 10_000;

export interface Breakdown { opening: number; receipts: number; returns: number; usage: number; losses: number; corrections: number; expected: number }
export interface MoveLite { itemId: string; type: string; qty: number; qtyBefore: number; qtyAfter: number; createdAt: Date | string }

/** Where the expected quantity comes from, built from this item's own movements since the last approved stocktake. */
export function breakdownFor(currentQty: number, moves: MoveLite[]): Breakdown {
  const sorted = [...moves].sort((a, b) => +new Date(a.createdAt) - +new Date(b.createdAt));
  const opening = sorted.length ? sorted[0].qtyBefore : currentQty;
  let receipts = 0, returns = 0, usage = 0, losses = 0, corrections = 0;
  for (const m of sorted) {
    if (m.type === "RECEIPT") receipts += m.qty;
    else if (m.type === "CUSTOMER_RETURN") returns += m.qty;
    else if (m.type === "USAGE") usage += -m.qty;
    else if ((LOSS_TYPES as string[]).includes(m.type)) losses += -m.qty;
    else corrections += m.qty; // ADJUSTMENT, REVERSAL, STOCKTAKE_VARIANCE: all approved by someone
  }
  return { opening: r3(opening), receipts: r3(receipts), returns: r3(returns), usage: r3(usage), losses: r3(losses), corrections: r3(corrections), expected: r3(opening + receipts + returns - usage - losses + corrections) };
}

export interface CountEntry { qty: number; by: string; byName: string; at: string }
export interface StocktakeLine {
  stockItemId: string; name: string; unit: string; costPerUnit?: number | null;
  expected: number; breakdown: Breakdown;
  countedQty?: number | null; systemAtCount?: number | null; variance?: number | null; explanation?: string | null;
  countedBy?: string | null; countedByName?: string | null; countedAt?: string | null; countLog: CountEntry[]; movementId?: string | null;
}
export interface Rules { materialVariancePct?: number | null; materialVarianceValue?: number | null }

export const newLine = (item: { id: string; name: string; unit: string; qty: number; costPerUnit?: number | null }, moves: MoveLite[]): StocktakeLine => {
  const b = breakdownFor(item.qty, moves);
  return { stockItemId: item.id, name: item.name, unit: item.unit, costPerUnit: item.costPerUnit ?? null, expected: r3(item.qty), breakdown: { ...b, expected: r3(item.qty) }, countedQty: null, systemAtCount: null, variance: null, explanation: null, countedBy: null, countedByName: null, countedAt: null, countLog: [], movementId: null };
};

/** Record (or redo) a count. The system quantity is read at that moment, so movements made during counting are accounted for. */
export function recordCount(line: StocktakeLine, counted: unknown, systemNow: number, who: { id: string; name: string }, explanation?: unknown, now = new Date()): StocktakeLine {
  const q = Number(counted);
  if (counted === "" || counted === null || counted === undefined || !Number.isFinite(q) || q < 0 || q > 1e7) fail(`${line.name}: enter what you counted (0 or more)`);
  const qty = r3(q);
  const sys = r3(systemNow);
  const ex = explanation === undefined ? line.explanation : String(explanation ?? "").trim().slice(0, 300) || null;
  return { ...line, countedQty: qty, systemAtCount: sys, variance: r3(qty - sys), explanation: ex ?? null, countedBy: who.id, countedByName: who.name, countedAt: now.toISOString(), countLog: [...line.countLog, { qty, by: who.id, byName: who.name, at: now.toISOString() }] };
}

export const valueOf = (l: StocktakeLine) => (l.variance != null && l.costPerUnit != null ? r2(Math.abs(l.variance) * l.costPerUnit) : null);
/** A difference that is more than a rounding slip: a share of the expected quantity, or a sum of money. */
export function isMaterial(l: StocktakeLine, rules: Rules = {}): boolean {
  if (!l.variance) return false;
  const base = Math.max(Math.abs(l.systemAtCount ?? l.expected), 1);
  const pct = rules.materialVariancePct ?? DEFAULT_MATERIAL_PCT, val = rules.materialVarianceValue ?? DEFAULT_MATERIAL_VALUE;
  const v = valueOf(l);
  return (Math.abs(l.variance) / base) * 100 > pct || (v != null && v >= val);
}

/** May this person enter counts here? Assigned counters, and anyone who runs stocktakes. */
export const mayCount = (assigned: { id: string }[], userId: string, canStocktake: boolean) => canStocktake || assigned.some((a) => String(a.id) === String(userId));

/** Everything must be counted and every difference explained before the session goes for approval. */
export function checkSubmit(lines: StocktakeLine[], rules: Rules = {}) {
  const missing = lines.filter((l) => l.countedQty == null);
  if (missing.length) fail(`${missing.length} item${missing.length === 1 ? "" : "s"} not counted yet (${missing.slice(0, 3).map((l) => l.name).join(", ")}${missing.length > 3 ? "…" : ""})`);
  for (const l of lines) {
    if (!l.variance) continue;
    const need = isMaterial(l, rules) ? 10 : 3;
    if ((l.explanation ?? "").trim().length < need) fail(`${l.name}: explain the difference (${l.variance > 0 ? "more" : "less"} than expected by ${Math.abs(l.variance)} ${l.unit})${need > 3 ? " in a sentence" : ""}`);
  }
}

/** What approving does: the corrections to make, and who is allowed to approve them. */
export function planApproval(lines: StocktakeLine[], approver: { id: string; role: string }, rules: Rules = {}) {
  const diffs = lines.filter((l) => l.variance);
  const material = diffs.filter((l) => isMaterial(l, rules));
  if (material.length && approver.role !== "ADMIN") fail(`${material.length} material difference${material.length === 1 ? "" : "s"} (${material.slice(0, 3).map((l) => l.name).join(", ")}): only the owner can approve these`, 403);
  const counters = new Set(diffs.map((l) => l.countedBy));
  return { adjustments: diffs.map((l) => ({ stockItemId: l.stockItemId, name: l.name, delta: l.variance as number, material: isMaterial(l, rules), explanation: l.explanation ?? "" })), selfApproved: counters.has(approver.id) };
}

/** Blind sessions hide what the system expects until the counting is finished, from everybody. */
export function viewLines(session: { status: string; blind: boolean }, lines: StocktakeLine[]): StocktakeLine[] {
  if (!session.blind || session.status !== "OPEN") return lines;
  return lines.map((l) => ({ ...l, expected: null as any, breakdown: null as any, systemAtCount: null, variance: null, costPerUnit: null }));
}

export const stocktakeNumber = (now = new Date(), rnd = Math.random) => `ST-${String(now.getUTCFullYear()).slice(2)}${String(now.getUTCMonth() + 1).padStart(2, "0")}${String(now.getUTCDate()).padStart(2, "0")}-${Math.floor(rnd() * 36 ** 3).toString(36).toUpperCase().padStart(3, "0")}`;
