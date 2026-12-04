// backend/src/services/restaurantStock.service.ts
// The ONLY place that changes a restaurant stock quantity. Every change is one movement written in the SAME transaction as the
// quantity, guarded two ways: (1) compare-and-set on the quantity that was read, so two people changing the same item at once
// cannot lose an update, and (2) an idempotency key, so a repeated request (double tap, retry, replay) cannot move stock twice.
import prisma from "../config/database";
import { RuleError } from "../lib/restaurantLogic";
import { planMovement, movementNo, blendedCost, LossRules, MovementInput, MovementType } from "../lib/restaurantStock";

export interface Actor { id: string; name: string; role: string }
export class StockConflict extends RuleError { constructor() { super("Someone else just changed this stock. Please try again.", 409); } }

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Run `fn` in one transaction, re-running it from scratch when another change got in first. */
export async function inTx<T>(fn: (db: any) => Promise<T>): Promise<T> {
  let last: any;
  for (let i = 0; i < 6; i++) {
    try { return await (prisma as any).$transaction((tx: any) => fn(tx)); }
    catch (e: any) {
      last = e;
      if (e instanceof StockConflict || e?.code === "P2034") { await sleep(15 + Math.random() * 45); continue; }
      throw e;
    }
  }
  throw last instanceof StockConflict ? last : new StockConflict();
}

export async function lossRules(db: any = prisma): Promise<LossRules> {
  const s: any = await db.restaurantSetting.findUnique({ where: { key: "main" } });
  return { significantLossValue: s?.significantLossValue ?? null, evidenceAboveValue: s?.evidenceAboveValue ?? null };
}

export interface ApplyArgs {
  itemId: string; input: MovementInput; actor: Actor; rules?: LossRules;
  ref?: { type: string; id?: string | null; no?: string | null };
  requestedBy?: { id: string; name: string } | null; approvedBy?: { id: string; name: string } | null; approvalId?: string | null;
  idempotencyKey?: string | null; reversalOf?: string | null;
  /** RECEIPT only: the cost of the stock arriving, blended into the item's average cost */
  receiptCost?: number | null;
}
/**
 * Apply ONE movement inside the caller's transaction `db`. Returns the movement; `replay` = it had already been applied
 * under this idempotency key, so nothing changed.
 */
export async function applyMovement(db: any, a: ApplyArgs): Promise<{ movement: any; item: any; replay: boolean }> {
  if (a.idempotencyKey) {
    const old = await db.restaurantStockMovement.findFirst({ where: { idempotencyKey: a.idempotencyKey } });
    if (old) return { movement: old, item: await db.restaurantStockItem.findUnique({ where: { id: a.itemId } }), replay: true };
  }
  const item: any = await db.restaurantStockItem.findUnique({ where: { id: a.itemId } });
  if (!item) throw new RuleError("Stock item not found", 404);
  if (item.isActive === false) throw new RuleError(`${item.name} is archived. Restore it before using it.`, 409);
  const plan = planMovement(item, a.input, a.rules ?? (await lossRules(db)));
  const data: any = { qty: plan.qtyAfter };
  if (a.input.type === "RECEIPT" && a.receiptCost != null) data.costPerUnit = blendedCost(item.qty, item.costPerUnit, plan.qty, a.receiptCost);
  // compare-and-set: only applies if the quantity is still what we read
  const r = await db.restaurantStockItem.updateMany({ where: { id: a.itemId, qty: item.qty }, data });
  if (!r.count) throw new StockConflict();
  const movement = await db.restaurantStockMovement.create({
    data: {
      movementNo: movementNo(), itemId: item.id, itemName: item.name, unit: item.unit, type: plan.type, lossCategory: plan.lossCategory,
      qtyBefore: plan.qtyBefore, qty: plan.qty, qtyAfter: plan.qtyAfter, reason: plan.reason, unitCost: plan.unitCost, value: plan.value,
      userId: a.actor.id, userName: a.actor.name, userRole: a.actor.role,
      refType: a.ref?.type ?? null, refId: a.ref?.id ?? null, refNo: a.ref?.no ?? null,
      requestedBy: a.requestedBy?.id ?? null, requestedByName: a.requestedBy?.name ?? null,
      approvedBy: a.approvedBy?.id ?? null, approvedByName: a.approvedBy?.name ?? null, approvalId: a.approvalId ?? null,
      evidenceUrls: plan.evidenceUrls, flagged: plan.flagged || null, flagNote: plan.flagNote, shortfall: plan.shortfall,
      idempotencyKey: a.idempotencyKey ?? null, reversalOf: a.reversalOf ?? null,
    },
  });
  return { movement, item: { ...item, qty: plan.qtyAfter }, replay: false };
}

/** One call = one transaction = one movement. */
export const record = (a: ApplyArgs) => inTx((db) => applyMovement(db, a));

// ── undo a mistake: a REVERSAL that points back at the original ─────────────
const REVERSIBLE: MovementType[] = ["USAGE", "WASTAGE", "SPOILAGE", "EXPIRY", "DAMAGE", "STAFF_MEAL", "CUSTOMER_RETURN", "ADJUSTMENT"];
export async function reverseMovement(id: string, reason: string, actor: Actor) {
  return inTx(async (db) => {
    const m: any = await db.restaurantStockMovement.findUnique({ where: { id } });
    if (!m) throw new RuleError("Movement not found", 404);
    const key = `reverse:${m.id}`;
    const done = await db.restaurantStockMovement.findFirst({ where: { reversalOf: m.id } });
    if (done) throw new RuleError(`This was already reversed by ${done.movementNo}`, 409);
    if (m.type === "REVERSAL") throw new RuleError("A reversal cannot itself be reversed. Record a new correction instead.");
    if (!REVERSIBLE.includes(m.type)) throw new RuleError(m.type === "RECEIPT" ? "A delivery is corrected through the transfer's discrepancy, not a reversal" : m.type === "STOCKTAKE_VARIANCE" ? "A stocktake difference is corrected by a new stocktake" : "This kind of movement cannot be reversed");
    if (m.refType === "ORDER") throw new RuleError("Stock used by an order is not restored: the food was prepared");
    if (String(reason ?? "").trim().length < 5) throw new RuleError("A reason is required to reverse a movement");
    return applyMovement(db, { itemId: m.itemId, input: { type: "REVERSAL", qty: -m.qty, reason: `Reversal of ${m.movementNo}: ${String(reason).trim()}` }, actor, ref: { type: "MOVEMENT", id: m.id, no: m.movementNo }, approvedBy: actor, requestedBy: actor, idempotencyKey: key, reversalOf: m.id });
  });
}
