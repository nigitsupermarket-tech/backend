// backend/src/services/restaurantOps.service.ts
// Restaurant operations that touch stock or money: order status (with the history, the ingredient deduction and the cancellation
// rules), discounts, refunds, adjustment requests and stocktakes. Each public function is one transaction.
import { RuleError, checkTransition, policyFor } from "../lib/restaurantLogic";
import { planConsumption, consumeStage, reachedStage, RecipeLike } from "../lib/restaurantRecipes";
import { cancelCheck, planDiscount, planRefund, discountOf, refundedOf } from "../lib/restaurantOrders";
import { MovementInput, planMovement, evidenceList } from "../lib/restaurantStock";
import { newLine, recordCount, checkSubmit, planApproval, mayCount, stocktakeNumber, breakdownFor, StocktakeLine, Rules } from "../lib/restaurantStocktake";
import { r2, r3 } from "../lib/restaurantUnits";
import { applyMovement, inTx, StockConflict, Actor, lossRules } from "./restaurantStock.service";

const settings = async (db: any) => ((await db.restaurantSetting.findUnique({ where: { key: "main" } })) ?? {}) as any;
const code = (p: string, now = new Date()) => `${p}-${String(now.getUTCFullYear()).slice(2)}${String(now.getUTCMonth() + 1).padStart(2, "0")}${String(now.getUTCDate()).padStart(2, "0")}-${Math.floor(Math.random() * 36 ** 4).toString(36).toUpperCase().padStart(4, "0")}`;
const event = (db: any, o: any, kind: string, who: Actor, extra: any = {}) => db.restaurantOrderEvent.create({ data: { orderId: o.id, orderNumber: o.number, kind, byId: who.id, byName: who.name, byRole: who.role, ...extra } });

// ── ingredients leave stock when the order reaches the configured stage ─────
async function consumeOrder(db: any, o: any, who: Actor) {
  // the claim: an order is deducted once, whatever happens next (a double press, a retry, going back and forth between statuses)
  const claim = await db.restaurantOrder.updateMany({ where: { id: o.id, consumedAt: null }, data: { consumedAt: new Date() } });
  if (!claim.count) return null;
  const lines = (o.items ?? []) as { itemId: string; name: string; qty: number }[];
  const menuRows: any[] = await db.restaurantItem.findMany({ where: { id: { in: lines.map((l) => l.itemId) } } });
  const recipes: any[] = await db.restaurantRecipe.findMany({ where: { itemId: { in: menuRows.map((m) => String(m.id)) } } });
  const ids = new Set<string>(); for (const r of recipes) for (const l of r.lines ?? []) ids.add(String(l.stockItemId)); for (const m of menuRows) if (m.directStockItemId) ids.add(String(m.directStockItemId));
  const stockRows: any[] = ids.size ? await db.restaurantStockItem.findMany({ where: { id: { in: [...ids] } } }) : [];
  const plan = planConsumption(lines, new Map(menuRows.map((m) => [String(m.id), m])), recipes as RecipeLike[], new Map(stockRows.map((s) => [String(s.id), s])), new Date());
  const rules = await lossRules(db);
  const made = new Map<string, string>();
  for (const t of plan.totals) {
    if (t.qty <= 0) continue;
    const r = await applyMovement(db, { itemId: t.stockItemId, input: { type: "USAGE", qty: t.qty, reason: `Order ${o.number}`, floorAtZero: true }, actor: who, rules, ref: { type: "ORDER", id: o.id, no: o.number }, idempotencyKey: `consume:${o.id}:${t.stockItemId}` });
    made.set(t.stockItemId, String(r.movement.id));
  }
  if (plan.lines.length || plan.skipped.length) {
    await db.restaurantConsumption.create({ data: { orderId: o.id, orderNumber: o.number, lines: plan.lines.map((l) => ({ ...l, movementId: made.get(l.stockItemId) ?? null })), skipped: plan.skipped } });
    await event(db, o, "CONSUMPTION", who, { reason: `${plan.lines.length} ingredient line(s) deducted${plan.skipped.length ? `, ${plan.skipped.length} dish(es) without a recipe` : ""}` });
  }
  return plan;
}

export async function changeOrderStatus(orderId: string, to: string, reason: unknown, who: Actor) {
  return inTx(async (db) => {
    const o: any = await db.restaurantOrder.findUnique({ where: { id: orderId } });
    if (!o) throw new RuleError("Order not found", 404);
    checkTransition(who.role, o.status, to, o.station);
    if (o.status === to) return { order: o, replay: true };               // pressing the same button twice changes nothing
    const data: any = { status: to, statusById: who.id, statusByName: who.name, statusAt: new Date() };
    if (to === "CANCELLED") {
      const c = cancelCheck(o, reason);
      data.cancelReason = c.reason; data.cancelledAfterPrep = c.afterPrep; if (c.afterPrep) data.cancelReview = "PENDING";
    }
    const r = await db.restaurantOrder.updateMany({ where: { id: o.id, status: o.status }, data });
    if (!r.count) throw new StockConflict();
    await event(db, o, "STATUS", who, { fromStatus: o.status, toStatus: to, reason: to === "CANCELLED" ? data.cancelReason : null });
    if (to !== "CANCELLED" && reachedStage(to, consumeStage((await settings(db)).consumeAt))) await consumeOrder(db, { ...o, ...data }, who);
    return { order: await db.restaurantOrder.findUnique({ where: { id: o.id } }), replay: false };
  });
}

/** The owner looks at a cancellation made after the food was prepared. Nothing is restored automatically: the food existed. */
export async function reviewCancellation(orderId: string, note: unknown, who: Actor) {
  const n = String(note ?? "").trim(); if (n.length < 3) throw new RuleError("Write a short note");
  return inTx(async (db) => {
    const o: any = await db.restaurantOrder.findUnique({ where: { id: orderId } });
    if (!o) throw new RuleError("Order not found", 404);
    const r = await db.restaurantOrder.updateMany({ where: { id: o.id, cancelReview: "PENDING" }, data: { cancelReview: "REVIEWED", cancelReviewNote: n.slice(0, 300), cancelReviewByName: who.name } });
    if (!r.count) throw new RuleError("This cancellation is not waiting for review", 409);
    await event(db, o, "CANCEL_REVIEW", who, { reason: n.slice(0, 300) });
    return db.restaurantOrder.findUnique({ where: { id: o.id } });
  });
}

export async function applyDiscount(orderId: string, body: any, who: Actor) {
  return inTx(async (db) => {
    const o: any = await db.restaurantOrder.findUnique({ where: { id: orderId } });
    if (!o) throw new RuleError("Order not found", 404);
    const p = planDiscount(who.role, o, body ?? {}, (await settings(db)).discountLimitPct);
    const r = await db.restaurantOrder.updateMany({ where: { id: o.id, status: o.status, discountAmount: o.discountAmount ?? null }, data: { discountAmount: p.amount, discountType: p.type, discountReason: p.reason, discountById: who.id, discountByName: who.name } });
    if (!r.count) throw new StockConflict();
    await event(db, o, "DISCOUNT", who, { amount: p.amount, reason: `${p.type === "COMPLIMENTARY" ? "Complimentary" : `Discount ${p.percent}%`}: ${p.reason}` });
    return db.restaurantOrder.findUnique({ where: { id: o.id } });
  });
}

export async function requestRefund(orderId: string, body: any, who: Actor) {
  return inTx(async (db) => {
    const o: any = await db.restaurantOrder.findUnique({ where: { id: orderId } });
    if (!o) throw new RuleError("Order not found", 404);
    const pending = (await db.restaurantRefund.findMany({ where: { orderId: o.id, status: "PENDING" } })).reduce((a: number, x: any) => a + x.amount, 0);
    const p = planRefund(o, body?.amount, body?.reason, pending);
    const refund = await db.restaurantRefund.create({ data: { number: code("RF"), orderId: o.id, orderNumber: o.number, amount: p.amount, reason: p.reason, requestedBy: who.id, requestedByName: who.name } });
    // the owner's own refund is the owner's decision: nobody is above them to approve it
    return who.role === "ADMIN" ? settleRefund(db, refund, true, "Made by the owner", who, o) : refund;
  });
}
async function settleRefund(db: any, refund: any, approve: boolean, note: string, who: Actor, order?: any) {
  const claim = await db.restaurantRefund.updateMany({ where: { id: refund.id, status: "PENDING" }, data: { status: approve ? "APPROVED" : "REJECTED", reviewedBy: who.id, reviewedByName: who.name, reviewedAt: new Date(), reviewNote: note.slice(0, 300) || null } });
  if (!claim.count) throw new RuleError("This refund was already decided", 409);
  const o: any = order ?? (await db.restaurantOrder.findUnique({ where: { id: refund.orderId } }));
  if (approve) {
    const m = await db.restaurantOrder.updateMany({ where: { id: o.id, refundedAmount: o.refundedAmount ?? null }, data: { refundedAmount: r2(refundedOf(o) + refund.amount) } });
    if (!m.count) throw new StockConflict();
  }
  await event(db, o, "REFUND", who, { amount: refund.amount, reason: `${approve ? "Refund approved" : "Refund declined"}: ${refund.reason}` });
  return db.restaurantRefund.findUnique({ where: { id: refund.id } });
}
export async function reviewRefund(id: string, approve: boolean, note: unknown, who: Actor) {
  return inTx(async (db) => {
    const f: any = await db.restaurantRefund.findUnique({ where: { id } });
    if (!f) throw new RuleError("Refund not found", 404);
    if (String(f.requestedBy) === who.id) throw new RuleError("You cannot decide your own request", 403);
    return settleRefund(db, f, approve, String(note ?? ""), who);
  });
}

// ── adjustment requests ─────────────────────────────────────────────────────
export async function requestAdjustment(body: any, who: Actor) {
  return inTx(async (db) => {
    const item: any = await db.restaurantStockItem.findUnique({ where: { id: String(body?.itemId ?? "") } });
    if (!item || item.isActive === false) throw new RuleError("Stock item not found", 404);
    const reason = String(body?.reason ?? "").trim();
    if (reason.length < 10) throw new RuleError("Explain why the stock is wrong, in a sentence");
    const delta = r3(Number(body?.delta));
    const evidenceUrls = evidenceList(body?.evidenceUrls);
    planMovement(item, { type: "ADJUSTMENT", qty: delta, reason, evidenceUrls }, await lossRules(db)); // refuse now what could never be applied
    return db.restaurantAdjustmentRequest.create({ data: { number: code("ADJ"), itemId: item.id, itemName: item.name, unit: item.unit, delta, reason, evidenceUrls, requestedBy: who.id, requestedByName: who.name, requestedByRole: who.role } });
  });
}
export async function reviewAdjustment(id: string, approve: boolean, note: unknown, who: Actor) {
  return inTx(async (db) => {
    const r: any = await db.restaurantAdjustmentRequest.findUnique({ where: { id } });
    if (!r) throw new RuleError("Request not found", 404);
    if (String(r.requestedBy) === who.id) throw new RuleError("You cannot approve your own request", 403);
    const claim = await db.restaurantAdjustmentRequest.updateMany({ where: { id, status: "PENDING" }, data: { status: approve ? "APPROVED" : "REJECTED", reviewedBy: who.id, reviewedByName: who.name, reviewedAt: new Date(), reviewNote: String(note ?? "").trim().slice(0, 300) || null } });
    if (!claim.count) throw new RuleError("This request was already decided", 409);
    if (approve) {
      const { movement } = await applyMovement(db, { itemId: r.itemId, input: { type: "ADJUSTMENT", qty: r.delta, reason: r.reason, evidenceUrls: r.evidenceUrls ?? [] }, actor: who, requestedBy: { id: r.requestedBy, name: r.requestedByName }, approvedBy: who, approvalId: r.id, ref: { type: "ADJUSTMENT", id: r.id, no: r.number }, idempotencyKey: `adjustment:${r.id}` });
      await db.restaurantAdjustmentRequest.update({ where: { id }, data: { movementId: movement.id } });
    }
    return db.restaurantAdjustmentRequest.findUnique({ where: { id } });
  });
}
export async function cancelAdjustment(id: string, who: Actor) {
  return inTx(async (db) => {
    const r: any = await db.restaurantAdjustmentRequest.findUnique({ where: { id } });
    if (!r) throw new RuleError("Request not found", 404);
    if (String(r.requestedBy) !== who.id && who.role !== "ADMIN") throw new RuleError("Only the person who asked can withdraw a request", 403);
    const c = await db.restaurantAdjustmentRequest.updateMany({ where: { id, status: "PENDING" }, data: { status: "CANCELLED" } });
    if (!c.count) throw new RuleError("This request was already decided", 409);
    return db.restaurantAdjustmentRequest.findUnique({ where: { id } });
  });
}

// ── stocktake ───────────────────────────────────────────────────────────────
const stRules = (s: any): Rules => ({ materialVariancePct: s.materialVariancePct ?? null, materialVarianceValue: s.materialVarianceValue ?? null });
export async function startStocktake(body: any, who: Actor) {
  return inTx(async (db) => {
    const title = String(body?.title ?? "").trim().slice(0, 80) || `Stocktake ${new Date().toISOString().slice(0, 10)}`;
    const all: any[] = (await db.restaurantStockItem.findMany({})).filter((s: any) => s.isActive !== false);
    const pick = Array.isArray(body?.itemIds) && body.itemIds.length ? new Set(body.itemIds.map(String)) : null;
    const items = all.filter((s) => !pick || pick.has(String(s.id))).sort((a, b) => a.name.localeCompare(b.name));
    if (!items.length) throw new RuleError("There is nothing to count");
    // expected figures come from each item's own movements since the last approved stocktake
    const done: any[] = await db.restaurantStocktake.findMany({ where: { status: "APPROVED" } });
    const lastBy = new Map<string, number>(); for (const s of done) for (const l of s.lines ?? []) lastBy.set(l.stockItemId, Math.max(lastBy.get(l.stockItemId) ?? 0, +new Date(s.approvedAt ?? 0)));
    const moves: any[] = await db.restaurantStockMovement.findMany({ where: { itemId: { in: items.map((i) => String(i.id)) } } });
    const lines: StocktakeLine[] = items.map((it) => newLine(it, moves.filter((m) => String(m.itemId) === String(it.id) && +new Date(m.createdAt) > (lastBy.get(String(it.id)) ?? 0))));
    const users: any[] = Array.isArray(body?.assignedTo) && body.assignedTo.length ? await db.user.findMany({ where: { id: { in: body.assignedTo.map(String) } }, select: { id: true, name: true, role: true, appAccess: true } }) : [];
    const assignedTo = users.map((u) => ({ id: String(u.id), name: u.name }));
    return db.restaurantStocktake.create({ data: { number: stocktakeNumber(), title, blind: !!body?.blind, assignedTo, lines, createdBy: who.id, createdByName: who.name } });
  });
}
export async function countItem(id: string, body: any, who: Actor) {
  return inTx(async (db) => {
    const s: any = await db.restaurantStocktake.findUnique({ where: { id } });
    if (!s) throw new RuleError("Stocktake not found", 404);
    if (s.status !== "OPEN") throw new RuleError("This stocktake is closed for counting", 409);
    if (!mayCount(s.assignedTo ?? [], who.id, policyFor(who.role).canStocktake)) throw new RuleError("You are not assigned to count in this stocktake", 403);
    const lines: StocktakeLine[] = s.lines; const i = lines.findIndex((l) => String(l.stockItemId) === String(body?.stockItemId));
    if (i < 0) throw new RuleError("That item is not part of this stocktake");
    const item: any = await db.restaurantStockItem.findUnique({ where: { id: lines[i].stockItemId } });
    const next = [...lines]; next[i] = recordCount(lines[i], body?.qty, item?.qty ?? 0, who, body?.explanation);
    const r = await db.restaurantStocktake.updateMany({ where: { id, status: "OPEN" }, data: { lines: next } });
    if (!r.count) throw new StockConflict();
    return db.restaurantStocktake.findUnique({ where: { id } });
  });
}
export async function explainLine(id: string, body: any, who: Actor) {
  return inTx(async (db) => {
    const s: any = await db.restaurantStocktake.findUnique({ where: { id } });
    if (!s || s.status !== "OPEN") throw new RuleError("This stocktake is closed for counting", 409);
    if (!mayCount(s.assignedTo ?? [], who.id, policyFor(who.role).canStocktake)) throw new RuleError("You are not assigned to count in this stocktake", 403);
    const next = (s.lines as StocktakeLine[]).map((l) => (String(l.stockItemId) === String(body?.stockItemId) ? { ...l, explanation: String(body?.explanation ?? "").trim().slice(0, 300) || null } : l));
    await db.restaurantStocktake.updateMany({ where: { id, status: "OPEN" }, data: { lines: next } });
    return db.restaurantStocktake.findUnique({ where: { id } });
  });
}
export async function submitStocktake(id: string, who: Actor) {
  return inTx(async (db) => {
    const s: any = await db.restaurantStocktake.findUnique({ where: { id } });
    if (!s) throw new RuleError("Stocktake not found", 404);
    if (s.status !== "OPEN") throw new RuleError("This stocktake was already submitted", 409);
    if (!mayCount(s.assignedTo ?? [], who.id, policyFor(who.role).canStocktake)) throw new RuleError("You are not assigned to this stocktake", 403);
    checkSubmit(s.lines, stRules(await settings(db)));
    const r = await db.restaurantStocktake.updateMany({ where: { id, status: "OPEN" }, data: { status: "SUBMITTED", submittedAt: new Date() } });
    if (!r.count) throw new StockConflict();
    return db.restaurantStocktake.findUnique({ where: { id } });
  });
}
/** Approving turns each difference into a STOCKTAKE_VARIANCE movement (a change, never an overwrite) and locks the session for good. */
export async function approveStocktake(id: string, note: unknown, who: Actor) {
  return inTx(async (db) => {
    const s: any = await db.restaurantStocktake.findUnique({ where: { id } });
    if (!s) throw new RuleError("Stocktake not found", 404);
    if (s.status !== "SUBMITTED") throw new RuleError(s.status === "APPROVED" ? "This stocktake was already approved" : "Submit the counts first", 409);
    const plan = planApproval(s.lines, who, stRules(await settings(db)));
    const claim = await db.restaurantStocktake.updateMany({ where: { id, status: "SUBMITTED" }, data: { status: "APPROVED", approvedBy: who.id, approvedByName: who.name, approvedAt: new Date(), approvalNote: String(note ?? "").trim().slice(0, 300) || null } });
    if (!claim.count) throw new StockConflict();
    const lines: StocktakeLine[] = [...s.lines];
    for (const a of plan.adjustments) {
      const l = lines.find((x) => x.stockItemId === a.stockItemId)!;
      const { movement } = await applyMovement(db, { itemId: a.stockItemId, input: { type: "STOCKTAKE_VARIANCE", qty: a.delta, reason: `Stocktake ${s.number}: ${a.explanation}`, floorAtZero: true }, actor: who, requestedBy: l.countedBy ? { id: l.countedBy, name: l.countedByName ?? "" } : null, approvedBy: who, ref: { type: "STOCKTAKE", id: s.id, no: s.number }, idempotencyKey: `stocktake:${s.id}:${a.stockItemId}` });
      l.movementId = String(movement.id);
    }
    await db.restaurantStocktake.update({ where: { id }, data: { lines } });
    return { stocktake: await db.restaurantStocktake.findUnique({ where: { id } }), adjustments: plan.adjustments.length, selfApproved: plan.selfApproved };
  });
}
export async function cancelStocktake(id: string, who: Actor) {
  return inTx(async (db) => {
    const s: any = await db.restaurantStocktake.findUnique({ where: { id } });
    if (!s) throw new RuleError("Stocktake not found", 404);
    const r = await db.restaurantStocktake.updateMany({ where: { id, status: { in: ["OPEN", "SUBMITTED"] } }, data: { status: "CANCELLED" } });
    if (!r.count) throw new RuleError("This stocktake can no longer be cancelled", 409);
    void who; return db.restaurantStocktake.findUnique({ where: { id } });
  });
}
export { breakdownFor, discountOf };
export type { MovementInput };
