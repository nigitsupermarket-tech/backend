// backend/src/lib/restaurantLogic.ts
// Pure rules for the restaurant app (tested without a database): who may do what, how a kitchen ticket is built,
// which status changes are allowed, the floor board and the reports.

import { randomBytes } from "crypto";

export const RESTAURANT_ROLES = ["ADMIN", "MANAGER", "ACCOUNTANT", "WAITER", "KITCHEN"] as const;
export type RRole = (typeof RESTAURANT_ROLES)[number];
/** Roles the admin may create in the restaurant (ADMIN accounts are made elsewhere). */
export const CREATABLE_ROLES = ["MANAGER", "ACCOUNTANT", "WAITER", "KITCHEN"] as const;

export interface RPolicy {
  /** floor = the tables screen; kitchen = the kitchen board; admin = the dashboard */
  canFloor: boolean; canTakeOrders: boolean; canKitchen: boolean; canAdmin: boolean;
  canSetStatus: boolean; canServe: boolean;
  canEditMenu: boolean; canEditTables: boolean; canEditStock: boolean; canViewStock: boolean;
  canViewReports: boolean; canViewOrders: boolean; canManageStaff: boolean; canManageSettings: boolean;
  /** stock controls */
  canRecordUsage: boolean; canRecordWastage: boolean;
  /** ask for an exceptional correction (the owner decides) */
  canRequestAdjustment: boolean;
  /** the owner only: approve other people's corrections, and make a correction directly */
  canApproveAdjustment: boolean; canAdjustStock: boolean;
  canManageRecipes: boolean;
  /** run stocktakes / count in one you are assigned to / look at them */
  canStocktake: boolean; canCount: boolean; canViewStocktake: boolean;
  /** transfers from the warehouse: confirm what physically arrived; settle a discrepancy (owner) */
  canReceive: boolean; canResolveDiscrepancy: boolean;
  /** revenue controls */
  canDiscount: boolean; canRequestRefund: boolean; canApproveRefund: boolean; canReviewCancellations: boolean;
  /** how much of the stock/finance reports this role sees: FULL (with money), LIMITED (kitchen: quantities, own entries), NONE */
  reportScope: "FULL" | "LIMITED" | "NONE";
}
const NONE: RPolicy = { canFloor: false, canTakeOrders: false, canKitchen: false, canAdmin: false, canSetStatus: false, canServe: false, canEditMenu: false, canEditTables: false, canEditStock: false, canViewStock: false, canViewReports: false, canViewOrders: false, canManageStaff: false, canManageSettings: false, canRecordUsage: false, canRecordWastage: false, canRequestAdjustment: false, canApproveAdjustment: false, canAdjustStock: false, canManageRecipes: false, canStocktake: false, canCount: false, canViewStocktake: false, canReceive: false, canResolveDiscrepancy: false, canDiscount: false, canRequestRefund: false, canApproveRefund: false, canReviewCancellations: false, reportScope: "NONE" };

export function policyFor(role: string): RPolicy {
  switch (role) {
    // the owner: everything, and the only one who approves exceptional corrections, big discounts, refunds and settles discrepancies
    case "ADMIN": return { ...NONE, canFloor: true, canTakeOrders: true, canKitchen: true, canAdmin: true, canSetStatus: true, canServe: true, canEditMenu: true, canEditTables: true, canEditStock: true, canViewStock: true, canViewReports: true, canViewOrders: true, canManageStaff: true, canManageSettings: true, canRecordUsage: true, canRecordWastage: true, canRequestAdjustment: true, canApproveAdjustment: true, canAdjustStock: true, canManageRecipes: true, canStocktake: true, canCount: true, canViewStocktake: true, canReceive: true, canResolveDiscrepancy: true, canDiscount: true, canRequestRefund: true, canApproveRefund: true, canReviewCancellations: true, reportScope: "FULL" };
    // the supervisor: runs the floor, kitchen, stock, recipes and stocktakes; ASKS the owner for corrections, big discounts and refunds
    case "MANAGER": return { ...NONE, canFloor: true, canTakeOrders: true, canKitchen: true, canAdmin: true, canSetStatus: true, canServe: true, canEditMenu: true, canEditTables: true, canEditStock: true, canViewStock: true, canViewReports: true, canViewOrders: true, canRecordUsage: true, canRecordWastage: true, canRequestAdjustment: true, canManageRecipes: true, canStocktake: true, canCount: true, canViewStocktake: true, canReceive: true, canDiscount: true, canRequestRefund: true, reportScope: "FULL" };
    // accountant: dashboard only, and only to LOOK (no tables screen, nothing editable)
    case "ACCOUNTANT": return { ...NONE, canAdmin: true, canViewStock: true, canViewReports: true, canViewOrders: true, canViewStocktake: true, reportScope: "FULL" };
    case "WAITER": return { ...NONE, canFloor: true, canTakeOrders: true, canServe: true, canViewOrders: true };
    // kitchen: records usage and wastage, may ask for a correction, counts only in a stocktake they are assigned to; never adjusts stock directly
    case "KITCHEN": return { ...NONE, canKitchen: true, canSetStatus: true, canViewStock: true, canViewOrders: true, canRecordUsage: true, canRecordWastage: true, canRequestAdjustment: true, canCount: true, canReceive: true, reportScope: "LIMITED" };
    default: return { ...NONE };
  }
}

// ── tickets ────────────────────────────────────────────────────────────────
export const ACTIVE = ["NOT_ATTENDED", "ATTENDING", "READY"] as const;
export const STATUSES = ["NOT_ATTENDED", "ATTENDING", "READY", "SERVED", "CANCELLED"] as const;
export type RStatus = (typeof STATUSES)[number];
export const STATUS_LABEL: Record<RStatus, string> = { NOT_ATTENDED: "Not attended", ATTENDING: "Being prepared", READY: "Ready", SERVED: "Served", CANCELLED: "Cancelled" };

export interface MenuLite { id: string; name: string; price: number; isAvailable: boolean }
export interface TicketLine { itemId: string; name: string; qty: number; price: number; note?: string }
export class RuleError extends Error { constructor(m: string, public status = 400) { super(m); } }

/** Turn what the waiter sent into a ticket: prices and names come from the MENU, never from the client. */
export function buildTicket(input: any, menu: MenuLite[]): { lines: TicketLine[]; total: number } {
  const raw = Array.isArray(input) ? input : [];
  if (!raw.length) throw new RuleError("Add at least one item");
  if (raw.length > 60) throw new RuleError("Too many lines on one ticket");
  const byId = new Map(menu.map((m) => [m.id, m]));
  const merged = new Map<string, TicketLine>();
  for (const l of raw) {
    const m = byId.get(String(l?.itemId));
    if (!m) throw new RuleError("An item on this order is not on the menu");
    if (!m.isAvailable) throw new RuleError(`"${m.name}" is not available right now`);
    if (!(m.price > 0)) throw new RuleError(`"${m.name}" is an information line, not something to order`);
    const qty = Number(l?.qty);
    if (!Number.isInteger(qty) || qty < 1 || qty > 99) throw new RuleError(`Quantity for "${m.name}" must be 1 to 99`);
    const note = typeof l?.note === "string" ? l.note.trim().slice(0, 200) : "";
    const key = `${m.id}|${note}`;
    const cur = merged.get(key);
    if (cur) { cur.qty += qty; if (cur.qty > 99) throw new RuleError(`Quantity for "${m.name}" must be 1 to 99`); }
    else merged.set(key, { itemId: m.id, name: m.name, qty, price: m.price, ...(note ? { note } : {}) });
  }
  const lines = [...merged.values()];
  return { lines, total: Math.round(lines.reduce((a, l) => a + l.qty * l.price, 0) * 100) / 100 };
}

const NEXT: Record<string, RStatus[]> = {
  NOT_ATTENDED: ["ATTENDING", "READY", "CANCELLED"],
  ATTENDING: ["NOT_ATTENDED", "READY", "CANCELLED"],
  READY: ["ATTENDING", "SERVED", "CANCELLED"],
  SERVED: [], CANCELLED: [],
};
// A drink is not prepared like a meal: bar tickets skip "being prepared" and only go waiting -> ready to serve -> served.
const NEXT_BAR: Record<string, RStatus[]> = {
  NOT_ATTENDED: ["READY", "SERVED", "CANCELLED"],
  READY: ["NOT_ATTENDED", "SERVED", "CANCELLED"],
  ATTENDING: ["READY", "SERVED", "CANCELLED"],   // only a ticket that was already being prepared before this rule existed
  SERVED: [], CANCELLED: [],
};
/** May `role` move a ticket from `from` to `to`? Kitchen/manager/admin set any allowed step; a waiter may only mark a READY ticket served. `station` BAR uses the drinks flow. */
export function checkTransition(role: string, from: string, to: string, station?: string | null): void {
  if (!(STATUSES as readonly string[]).includes(to)) throw new RuleError("Unknown status");
  if (!NEXT[from]) throw new RuleError("Unknown current status");
  if (from === to) return;
  const next = station === "BAR" ? NEXT_BAR : NEXT;
  if (station === "BAR" && to === "ATTENDING") throw new RuleError("Drinks are not prepared like a meal: mark them ready to serve, or served");
  if (!next[from].includes(to as RStatus)) throw new RuleError(`A ${STATUS_LABEL[from as RStatus].toLowerCase()} order cannot become ${STATUS_LABEL[to as RStatus].toLowerCase()}`);
  const p = policyFor(role);
  if (p.canSetStatus) return;
  if (p.canServe && from === "READY" && to === "SERVED") return;
  throw new RuleError("You do not have permission to change this order", 403);
}

// ── floor board ────────────────────────────────────────────────────────────
export interface BoardRow { id: string; name: string; zone: string | null; seats: number | null; active: number; notAttended: number; attending: number; ready: number; oldestAt: string | null }
export function boardFrom(tables: { id: string; name: string; zone?: string | null; seats?: number | null; sortOrder?: number }[], orders: { tableId: string; status: string; createdAt: Date | string }[]): BoardRow[] {
  const rows = new Map<string, BoardRow>(tables.map((t) => [t.id, { id: t.id, name: t.name, zone: t.zone ?? null, seats: t.seats ?? null, active: 0, notAttended: 0, attending: 0, ready: 0, oldestAt: null }]));
  for (const o of orders) {
    const r = rows.get(o.tableId); if (!r || !(ACTIVE as readonly string[]).includes(o.status)) continue;
    r.active++; if (o.status === "NOT_ATTENDED") r.notAttended++; else if (o.status === "ATTENDING") r.attending++; else r.ready++;
    const at = new Date(o.createdAt).toISOString(); if (!r.oldestAt || at < r.oldestAt) r.oldestAt = at;
  }
  const order = new Map(tables.map((t, i) => [t.id, t.sortOrder ?? i]));
  return [...rows.values()].sort((a, b) => (order.get(a.id)! - order.get(b.id)!) || a.name.localeCompare(b.name, undefined, { numeric: true }));
}

// ── reports ────────────────────────────────────────────────────────────────
export interface ReportOrder { status: string; total: number; createdAt: Date | string; waiterName: string; tableName: string; items: TicketLine[]; discountAmount?: number | null; discountType?: string | null; refundedAmount?: number | null; cancelledAfterPrep?: boolean | null }
export function reportFrom(orders: ReportOrder[]) {
  const byStatus: Record<string, number> = {}; const days = new Map<string, { date: string; orders: number; sales: number }>();
  const top = new Map<string, { name: string; qty: number; sales: number }>(); const waiters = new Map<string, { name: string; orders: number; sales: number }>(); const tables = new Map<string, { name: string; orders: number; sales: number }>();
  let sales = 0, served = 0, open = 0, discounts = 0, refunds = 0, comp = 0, compValue = 0, cancelledValue = 0, afterPrep = 0;
  for (const o of orders) {
    byStatus[o.status] = (byStatus[o.status] ?? 0) + 1;
    if (o.status === "CANCELLED") { cancelledValue += o.total; if (o.cancelledAfterPrep) afterPrep++; continue; }
    if ((ACTIVE as readonly string[]).includes(o.status)) { open += o.total; continue; }
    served++; sales += o.total; discounts += o.discountAmount ?? 0; refunds += o.refundedAmount ?? 0; if (o.discountType === "COMPLIMENTARY") { comp++; compValue += o.discountAmount ?? 0; }
    const d = new Date(o.createdAt).toISOString().slice(0, 10);
    const day = days.get(d) ?? { date: d, orders: 0, sales: 0 }; day.orders++; day.sales += o.total; days.set(d, day);
    for (const l of o.items ?? []) { const t = top.get(l.itemId) ?? { name: l.name, qty: 0, sales: 0 }; t.qty += l.qty; t.sales += l.qty * l.price; top.set(l.itemId, t); }
    const w = waiters.get(o.waiterName) ?? { name: o.waiterName, orders: 0, sales: 0 }; w.orders++; w.sales += o.total; waiters.set(o.waiterName, w);
    const t = tables.get(o.tableName) ?? { name: o.tableName, orders: 0, sales: 0 }; t.orders++; t.sales += o.total; tables.set(o.tableName, t);
  }
  const r2 = (n: number) => Math.round(n * 100) / 100;
  const fix = <T extends { sales: number }>(a: T[]) => a.map((x) => ({ ...x, sales: r2(x.sales) }));
  return {
    // sales = the value of served tickets as sent; discounts and refunds are shown beside it, and net is what was really earned
    totals: { sales: r2(sales), discounts: r2(discounts), refunds: r2(refunds), net: r2(sales - discounts - refunds), complimentary: comp, complimentaryValue: r2(compValue), servedOrders: served, average: served ? r2(sales / served) : 0, averageNet: served ? r2((sales - discounts - refunds) / served) : 0, notYetServedValue: r2(open), cancelled: byStatus.CANCELLED ?? 0, cancelledValue: r2(cancelledValue), cancelledAfterPreparation: afterPrep },
    byStatus, byDay: fix([...days.values()].sort((a, b) => a.date.localeCompare(b.date))),
    topItems: fix([...top.values()].sort((a, b) => b.qty - a.qty).slice(0, 10)),
    byWaiter: fix([...waiters.values()].sort((a, b) => b.sales - a.sales)), byTable: fix([...tables.values()].sort((a, b) => b.sales - a.sales)),
  };
}

/** A short human-friendly ticket number: RO-YYMMDD-XXXX */
export function ticketNumber(now = new Date(), rnd = Math.random): string {
  const d = `${String(now.getUTCFullYear()).slice(2)}${String(now.getUTCMonth() + 1).padStart(2, "0")}${String(now.getUTCDate()).padStart(2, "0")}`;
  return `RO-${d}-${Math.floor(rnd() * 36 ** 4).toString(36).toUpperCase().padStart(4, "0")}`;
}

// ── table QR codes & guest orders ───────────────────────────────────────────
/** Secret in a table's customer QR code: 96 random bits, URL-safe (16 characters). */
export const newQrToken = () => randomBytes(12).toString("base64url");
export const QR_TOKEN_SHAPE = /^[A-Za-z0-9_-]{16,64}$/;

/** What a customer may do from a table QR code. A printed code is public, so the limits are deliberately tight. */
export const GUEST_LIMITS = { openOrdersPerTable: 3, maxLines: 25, maxTotal: 2_000_000, perIpPerWindow: 6, windowMs: 10 * 60 * 1000 };

/** Refuse a guest order that looks like abuse. `openGuest` = guest orders on this table still waiting for the kitchen/waiter. */
export function guestCheck(openGuest: number, lines: { qty: number }[], total: number): void {
  if (openGuest >= GUEST_LIMITS.openOrdersPerTable) throw new RuleError("This table already has orders waiting. Please call your waiter to add more.", 429);
  if (lines.length > GUEST_LIMITS.maxLines) throw new RuleError("That is a lot of different items. Please call your waiter.", 400);
  if (total > GUEST_LIMITS.maxTotal) throw new RuleError("This order is too large to send from the table. Please call your waiter.", 400);
}

/** Sliding-window limiter, one list of timestamps per key. Returns true if this hit is allowed (and records it). */
export function allowHit(hits: Map<string, number[]>, key: string, now = Date.now(), max = GUEST_LIMITS.perIpPerWindow, windowMs = GUEST_LIMITS.windowMs): boolean {
  const recent = (hits.get(key) ?? []).filter((t) => now - t < windowMs);
  if (recent.length >= max) { hits.set(key, recent); return false; }
  recent.push(now); hits.set(key, recent);
  if (hits.size > 5000) for (const [k, v] of hits) if (!v.some((t) => now - t < windowMs)) hits.delete(k);
  return true;
}

/** What a customer sees of an order at their table: status and items, never names or phone numbers. */
export const guestView = (o: any) => ({ number: o.number, status: o.status, items: o.items, total: o.total, source: o.source ?? "STAFF", createdAt: o.createdAt });
