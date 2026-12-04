// backend/src/lib/restaurantStock.ts
// The restaurant's OWN stock ledger rules (pure, tested without a database). Nothing here knows about the warehouse:
// the restaurant keeps its own quantities, and a transfer reaches them only as an ordinary RECEIPT movement.
import { RuleError } from "./restaurantLogic";
import { r2, r3 } from "./restaurantUnits";

export const MOVEMENT_TYPES = ["RECEIPT", "USAGE", "WASTAGE", "SPOILAGE", "EXPIRY", "DAMAGE", "STAFF_MEAL", "CUSTOMER_RETURN", "STOCKTAKE_VARIANCE", "ADJUSTMENT", "REVERSAL"] as const;
export type MovementType = (typeof MOVEMENT_TYPES)[number];
/** +1 adds stock, -1 removes it, 0 = the caller states the sign (a correction can go either way). */
export const DIRECTION: Record<MovementType, 1 | -1 | 0> = { RECEIPT: 1, USAGE: -1, WASTAGE: -1, SPOILAGE: -1, EXPIRY: -1, DAMAGE: -1, STAFF_MEAL: -1, CUSTOMER_RETURN: 1, STOCKTAKE_VARIANCE: 0, ADJUSTMENT: 0, REVERSAL: 0 };
/** Movements that are losses (everything that takes stock out without selling or cooking it). */
export const LOSS_TYPES: MovementType[] = ["WASTAGE", "SPOILAGE", "EXPIRY", "DAMAGE", "STAFF_MEAL"];

export const LOSS_CATEGORIES = ["SPOILAGE", "EXPIRED", "PREPARATION_WASTE", "DAMAGED", "STAFF_MEAL", "CUSTOMER_RETURN", "SUSPECTED_THEFT", "UNEXPLAINED_VARIANCE"] as const;
export type LossCategory = (typeof LOSS_CATEGORIES)[number];
export const LOSS_LABEL: Record<LossCategory, string> = { SPOILAGE: "Spoilage", EXPIRED: "Expired goods", PREPARATION_WASTE: "Preparation waste", DAMAGED: "Damaged goods", STAFF_MEAL: "Staff meal", CUSTOMER_RETURN: "Customer return (thrown away)", SUSPECTED_THEFT: "Suspected theft", UNEXPLAINED_VARIANCE: "Unexplained variance" };
/** The ledger type each way of recording a loss uses. A returned dish that is thrown away is a WASTAGE; a resellable return is a CUSTOMER_RETURN movement (stock goes back up). */
export const LOSS_TO_TYPE: Record<LossCategory, MovementType> = { SPOILAGE: "SPOILAGE", EXPIRED: "EXPIRY", PREPARATION_WASTE: "WASTAGE", DAMAGED: "DAMAGE", STAFF_MEAL: "STAFF_MEAL", CUSTOMER_RETURN: "WASTAGE", SUSPECTED_THEFT: "WASTAGE", UNEXPLAINED_VARIANCE: "ADJUSTMENT" };

export const DEFAULTS = { significantLossValue: 20_000, evidenceAboveValue: 50_000, significantShare: 0.25 };
export interface LossRules { significantLossValue?: number | null; evidenceAboveValue?: number | null }

export interface StockLike { id: string; name: string; unit: string; qty: number; costPerUnit?: number | null }
export interface MovementInput {
  type: MovementType;
  /** Directional types: the amount, positive. ADJUSTMENT / STOCKTAKE_VARIANCE / REVERSAL: signed. */
  qty: number;
  reason?: string | null;
  lossCategory?: LossCategory | null;
  evidenceUrls?: string[];
  /** order consumption: stock never goes below 0; the gap is recorded instead of refusing the kitchen */
  floorAtZero?: boolean;
  unitCost?: number | null;
}
export interface MovementPlan {
  type: MovementType; lossCategory: LossCategory | null; qtyBefore: number; qty: number; qtyAfter: number;
  unitCost: number | null; value: number | null; reason: string | null; evidenceUrls: string[];
  flagged: boolean; flagNote: string | null; shortfall: number | null; significant: boolean;
}

const fail = (m: string, status = 400): never => { throw new RuleError(m, status); };
export const isHttps = (u: unknown): u is string => typeof u === "string" && /^https:\/\/[^\s]{4,500}$/i.test(u);
export const cleanEvidence = (v: unknown): string[] => (Array.isArray(v) ? v : []).filter(isHttps).slice(0, 6);
/** Reject evidence that is not a real https link (the form sends what the upload gave back). */
export function evidenceList(v: unknown): string[] {
  const raw = Array.isArray(v) ? v : v ? [v] : [];
  const ok = raw.filter(isHttps);
  if (ok.length !== raw.length) fail("Evidence must be photos uploaded through the app");
  return ok.slice(0, 6);
}

/** What one movement would do, or a plain-English reason it cannot be done. */
export function planMovement(item: StockLike, input: MovementInput, rules: LossRules = {}): MovementPlan {
  if (!(MOVEMENT_TYPES as readonly string[]).includes(input.type)) fail("Unknown movement type");
  const dir = DIRECTION[input.type];
  const raw = Number(input.qty);
  if (!Number.isFinite(raw) || raw === 0 || Math.abs(raw) > 1e7) fail("Enter a quantity greater than 0");
  if (dir !== 0 && raw < 0) fail("Enter the quantity as a positive number");
  let qty = r3(dir === 0 ? raw : dir * Math.abs(raw));
  const before = r3(item.qty);
  let shortfall: number | null = null;
  if (before + qty < -1e-9) {
    if (!input.floorAtZero) fail(`Only ${before} ${item.unit} of ${item.name} left`);
    shortfall = r3(-(before + qty)); qty = r3(-before);
  }
  const after = r3(before + qty);
  const cost = input.unitCost ?? item.costPerUnit ?? null;
  const value = cost != null ? r2(Math.abs(qty) * cost) : null;
  const reason = (input.reason ?? "").trim() || null;
  const evidenceUrls = input.evidenceUrls ?? [];
  const category = input.lossCategory ?? null;
  if (category && !(LOSS_CATEGORIES as readonly string[]).includes(category)) fail("Unknown loss reason");

  const isLoss = (LOSS_TYPES as string[]).includes(input.type);
  const sigValue = rules.significantLossValue ?? DEFAULTS.significantLossValue;
  const evValue = rules.evidenceAboveValue ?? DEFAULTS.evidenceAboveValue;
  // "Significant" = a lot of money, or a big share of what was on the shelf. Staff meals are routine, so only the money test applies.
  const bigShare = isLoss && input.type !== "STAFF_MEAL" && before >= 1 && Math.abs(qty) >= before * DEFAULTS.significantShare;
  const significant = isLoss && ((value != null && value >= sigValue) || bigShare);
  const theft = category === "SUSPECTED_THEFT";

  if (isLoss || input.type === "ADJUSTMENT" || input.type === "REVERSAL") {
    if (!reason || reason.length < 3) fail("Say why (a few words)");
  }
  if (significant || theft) {
    if (!reason || reason.length < 15) fail(theft ? "Describe what you saw (at least a sentence). This is only flagged for the owner to look at; it is not an accusation" : `This loss is significant${value != null ? ` (about ${value.toLocaleString()})` : ""}: explain what happened in a sentence`);
  }
  if (value != null && value >= evValue && (isLoss || input.type === "ADJUSTMENT") && !evidenceUrls.length) fail(`This is worth about ${value.toLocaleString()}: attach a photo`);

  const flagged = significant || theft || shortfall != null;
  const flagNote = theft ? "Marked as suspected theft: for the owner to look at, not a conclusion" : significant ? "Significant loss" : shortfall != null ? `Needed more than the recorded stock (short by ${shortfall})` : null;
  return { type: input.type, lossCategory: category, qtyBefore: before, qty, qtyAfter: after, unitCost: cost, value, reason, evidenceUrls, flagged, flagNote, shortfall, significant };
}

/** Movement number: RSM-YYMMDD-XXXXX */
export const movementNo = (now = new Date(), rnd = Math.random) => {
  const d = `${String(now.getUTCFullYear()).slice(2)}${String(now.getUTCMonth() + 1).padStart(2, "0")}${String(now.getUTCDate()).padStart(2, "0")}`;
  return `RSM-${d}-${Math.floor(rnd() * 36 ** 5).toString(36).toUpperCase().padStart(5, "0")}`;
};

/** Weighted-average cost after adding stock: it moves with each delivery instead of being overwritten by the last price. */
export function blendedCost(oldQty: number, oldCost: number | null | undefined, addQty: number, addCost: number | null | undefined): number | null {
  if (addCost == null) return oldCost ?? null;
  if (oldCost == null || oldQty <= 0) return Math.round(addCost * 1e4) / 1e4;
  return Math.round(((oldQty * oldCost + addQty * addCost) / (oldQty + addQty)) * 1e4) / 1e4;
}

// ── audit consistency ───────────────────────────────────────────────────────
export interface LedgerRow { itemId: string; qtyBefore: number; qty: number; qtyAfter: number; createdAt: Date | string; movementNo?: string }
/** Check one item's ledger: every row adds up, and each row starts where the one before ended. Returns the problems found (empty = consistent). */
export function ledgerProblems(rows: LedgerRow[], currentQty?: number): string[] {
  const out: string[] = [];
  const sorted = [...rows].sort((a, b) => +new Date(a.createdAt) - +new Date(b.createdAt));
  let prev: LedgerRow | null = null;
  for (const r of sorted) {
    if (Math.abs(r.qtyBefore + r.qty - r.qtyAfter) > 1e-6) out.push(`${r.movementNo ?? "a movement"}: before + moved does not equal after`);
    if (prev && Math.abs(prev.qtyAfter - r.qtyBefore) > 1e-6) out.push(`${r.movementNo ?? "a movement"}: starts at ${r.qtyBefore} but the one before ended at ${prev.qtyAfter}`);
    prev = r;
  }
  if (prev && currentQty != null && Math.abs(prev.qtyAfter - currentQty) > 1e-6) out.push(`The last movement ends at ${prev.qtyAfter} but the stock shows ${currentQty}`);
  return out;
}
