// backend/src/lib/restaurantOrders.ts
// Revenue controls on restaurant orders: cancellation, discounts, complimentary meals and refunds (pure, tested without a database).
import { RuleError } from "./restaurantLogic";
import { r2 } from "./restaurantUnits";

const fail = (m: string, status = 400): never => { throw new RuleError(m, status); };
export interface OrderMoney { total: number; discountAmount?: number | null; refundedAmount?: number | null; status: string; consumedAt?: Date | string | null }

export const discountOf = (o: OrderMoney) => r2(o.discountAmount ?? 0);
export const refundedOf = (o: OrderMoney) => r2(o.refundedAmount ?? 0);
/** What the customer really paid for: the ticket, less discount, less refunds. */
export const netOf = (o: OrderMoney) => Math.max(0, r2(o.total - discountOf(o) - refundedOf(o)));

/** A reason is mandatory for every cancellation; one after the ingredients were used is also flagged for the owner. */
export function cancelCheck(o: { status: string; consumedAt?: Date | string | null }, reason: unknown) {
  const r = String(reason ?? "").trim();
  if (r.length < 3) fail("Say why the order is cancelled (a few words)");
  if (r.length > 300) fail("The reason is too long");
  return { reason: r, afterPrep: !!o.consumedAt };
}

export const DEFAULT_DISCOUNT_LIMIT_PCT = 10;
export type DiscountType = "DISCOUNT" | "COMPLIMENTARY";
/**
 * Work out a discount. A manager may take off up to the set percentage of the ticket; anything bigger, and any complimentary meal,
 * is the owner's call. The ticket's own total is never changed: the discount is recorded beside it.
 */
export function planDiscount(role: string, o: OrderMoney, input: { type?: string; amount?: unknown; percent?: unknown; reason?: unknown }, limitPct?: number | null) {
  if (o.status === "CANCELLED") fail("A cancelled order cannot be discounted");
  if (discountOf(o) > 0) fail("This order already has a discount. Ask the owner to change it.", 409);
  const type: DiscountType = input.type === "COMPLIMENTARY" ? "COMPLIMENTARY" : "DISCOUNT";
  const reason = String(input.reason ?? "").trim();
  if (reason.length < 3) fail("Say why (a few words)");
  let amount: number;
  if (type === "COMPLIMENTARY") amount = o.total;
  else if (input.percent !== undefined && input.percent !== "" && input.percent !== null) { const p = Number(input.percent); if (!Number.isFinite(p) || p <= 0 || p > 100) fail("Percent must be between 0 and 100"); amount = r2((o.total * p) / 100); }
  else { amount = r2(Number(input.amount)); if (!Number.isFinite(amount) || amount <= 0) fail("Enter the discount amount or percent"); }
  if (amount > o.total + 1e-9) fail("A discount cannot be more than the order total");
  const limit = limitPct ?? DEFAULT_DISCOUNT_LIMIT_PCT; const pct = o.total > 0 ? (amount / o.total) * 100 : 0;
  if (role !== "ADMIN" && (type === "COMPLIMENTARY" || pct > limit + 1e-9)) fail(type === "COMPLIMENTARY" ? "A complimentary meal needs the owner" : `More than ${limit}% off needs the owner`, 403);
  return { type, amount, reason, percent: r2(pct) };
}

/** A refund is for an order that was served; the total of refunds cannot exceed what was paid. */
export function planRefund(o: OrderMoney, amountIn: unknown, reason: unknown, pendingAmount = 0) {
  if (o.status !== "SERVED") fail("Only a served order can be refunded");
  const amount = r2(Number(amountIn)); if (!Number.isFinite(amount) || amount <= 0) fail("Enter the refund amount");
  const r = String(reason ?? "").trim(); if (r.length < 3) fail("Say why (a few words)");
  const room = r2(o.total - discountOf(o) - refundedOf(o) - pendingAmount);
  if (amount > room + 1e-9) fail(`At most ${room.toLocaleString()} can still be refunded on this order`);
  return { amount, reason: r };
}
