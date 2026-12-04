// backend/src/lib/restaurantReports.ts
// Stock-control reports and the role-based dashboard (pure, tested without a database).
// These FLAG patterns for a person to look at. None of them says that anyone did anything wrong.
import { LOSS_LABEL, LOSS_TYPES, LossCategory } from "./restaurantStock";
import { netOf, discountOf, refundedOf } from "./restaurantOrders";
import { r2, r3 } from "./restaurantUnits";

export interface Move { id?: string; itemId: string; itemName: string; unit: string; type: string; lossCategory?: string | null; qty: number; value?: number | null; reason?: string | null; userId: string; userName: string; refType?: string | null; flagged?: boolean | null; flagNote?: string | null; shortfall?: number | null; requestedBy?: string | null; approvedBy?: string | null; createdAt: Date | string }
const isLoss = (m: Move) => (LOSS_TYPES as string[]).includes(m.type);
const day = (d: Date | string) => new Date(d).toISOString().slice(0, 10);
const inRange = (d: Date | string, from?: Date, to?: Date) => (!from || +new Date(d) >= +from) && (!to || +new Date(d) <= +to);
const bump = <T extends { qty: number; value: number; count: number }>(m: Map<string, T>, key: string, init: () => T, qty: number, value: number | null | undefined) => { const r = m.get(key) ?? init(); r.qty = r3(r.qty + qty); r.value = r2(r.value + (value ?? 0)); r.count++; m.set(key, r); };

// ── wastage and losses ──────────────────────────────────────────────────────
export function wastageReport(moves: Move[], opts: { from?: Date; to?: Date; userId?: string; withMoney?: boolean } = {}) {
  const rows = moves.filter((m) => isLoss(m) && inRange(m.createdAt, opts.from, opts.to) && (!opts.userId || m.userId === opts.userId));
  const money = opts.withMoney !== false;
  const byProduct = new Map<string, { itemId: string; name: string; unit: string; qty: number; value: number; count: number }>();
  const byStaff = new Map<string, { userId: string; name: string; qty: number; value: number; count: number }>();
  const byReason = new Map<string, { reason: string; label: string; qty: number; value: number; count: number }>();
  for (const m of rows) {
    const q = Math.abs(m.qty);
    bump(byProduct, m.itemId, () => ({ itemId: m.itemId, name: m.itemName, unit: m.unit, qty: 0, value: 0, count: 0 }), q, m.value);
    bump(byStaff, m.userId, () => ({ userId: m.userId, name: m.userName, qty: 0, value: 0, count: 0 }), q, m.value);
    const key = m.lossCategory ?? m.type; bump(byReason, key, () => ({ reason: key, label: (LOSS_LABEL as any)[key] ?? key.replace(/_/g, " ").toLowerCase(), qty: 0, value: 0, count: 0 }), q, m.value);
  }
  const strip = <T extends { value: number }>(a: T[]) => (money ? a : a.map((x) => ({ ...x, value: null })));
  const sort = <T extends { value: number; qty: number }>(a: T[]) => a.sort((x, y) => y.value - x.value || y.qty - x.qty);
  return {
    totals: { entries: rows.length, value: money ? r2(rows.reduce((a, m) => a + (m.value ?? 0), 0)) : null, flagged: rows.filter((m) => m.flagged).length },
    byProduct: strip(sort([...byProduct.values()])), byStaff: strip(sort([...byStaff.values()])), byReason: strip(sort([...byReason.values()])),
    flagged: rows.filter((m) => m.flagged).slice(-30).reverse().map((m) => ({ id: m.id, at: m.createdAt, item: m.itemName, qty: Math.abs(m.qty), unit: m.unit, who: m.userName, reason: m.reason ?? null, note: m.flagNote ?? null, value: money ? m.value ?? null : null })),
  };
}

// ── patterns worth a look ───────────────────────────────────────────────────
/** Several corrections by the same person on the same item, or lots of "unexplained" entries. */
export function repeatedAdjustments(moves: Move[], windowDays = 30, now = new Date(), min = 3) {
  const from = new Date(+now - windowDays * 86_400_000);
  const adj = moves.filter((m) => (m.type === "ADJUSTMENT" || m.type === "STOCKTAKE_VARIANCE" || m.lossCategory === "UNEXPLAINED_VARIANCE") && +new Date(m.createdAt) >= +from);
  const groups = new Map<string, Move[]>();
  for (const m of adj) { const k = `${m.userId}|${m.itemId}`; groups.set(k, [...(groups.get(k) ?? []), m]); }
  const out = [...groups.values()].filter((g) => g.length >= min).map((g) => {
    const neg = g.filter((m) => m.qty < 0).length;
    return { who: g[0].userName, item: g[0].itemName, count: g.length, decreases: neg, netQty: r3(g.reduce((a, m) => a + m.qty, 0)), unit: g[0].unit, note: `${g.length} corrections to ${g[0].itemName} by ${g[0].userName} in ${windowDays} days (${neg} downward). Worth asking what is behind them.` };
  });
  return out.sort((a, b) => b.count - a.count);
}

/** Days where an item was used far more than usual. Needs a week of history; says "unusual", never "wrong". */
export function consumptionPatterns(moves: Move[], now = new Date(), lookbackDays = 30, minDays = 7) {
  const from = +now - lookbackDays * 86_400_000;
  const per = new Map<string, { name: string; unit: string; days: Map<string, number> }>();
  for (const m of moves) {
    if ((m.type !== "USAGE" && !isLoss(m)) || +new Date(m.createdAt) < from) continue;
    const e = per.get(m.itemId) ?? { name: m.itemName, unit: m.unit, days: new Map() }; const d = day(m.createdAt);
    e.days.set(d, (e.days.get(d) ?? 0) + Math.abs(m.qty)); per.set(m.itemId, e);
  }
  const out: { itemId: string; item: string; date: string; used: number; typical: number; ratio: number; unit: string; note: string }[] = [];
  for (const [itemId, e] of per) {
    const days = [...e.days.entries()].sort((a, b) => a[0].localeCompare(b[0]));
    if (days.length < minDays) continue;
    const [lastDate, last] = days[days.length - 1]; const before = days.slice(0, -1).map((d) => d[1]);
    const mean = before.reduce((a, b) => a + b, 0) / before.length; const sd = Math.sqrt(before.reduce((a, b) => a + (b - mean) ** 2, 0) / before.length);
    if (mean > 0 && last > mean + 2 * sd && last >= mean * 1.5) out.push({ itemId, item: e.name, date: lastDate, used: r3(last), typical: r3(mean), ratio: r2(last / mean), unit: e.unit, note: `${e.name}: ${r3(last)} ${e.unit} used on ${lastDate}, against about ${r3(mean)} on a normal day.` });
  }
  return out.sort((a, b) => b.ratio - a.ratio);
}

/** Ingredient consumption: what orders took out (the recipes' theory) against everything else that left the shelf. */
export function consumptionReport(moves: Move[], opts: { from?: Date; to?: Date; withMoney?: boolean } = {}) {
  const money = opts.withMoney !== false;
  const m = new Map<string, { itemId: string; name: string; unit: string; fromOrders: number; manualUsage: number; losses: number; shortfall: number; value: number }>();
  for (const x of moves) {
    if (!inRange(x.createdAt, opts.from, opts.to)) continue;
    if (x.type !== "USAGE" && !isLoss(x)) continue;
    const e = m.get(x.itemId) ?? { itemId: x.itemId, name: x.itemName, unit: x.unit, fromOrders: 0, manualUsage: 0, losses: 0, shortfall: 0, value: 0 };
    const q = Math.abs(x.qty);
    if (x.type === "USAGE" && x.refType === "ORDER") e.fromOrders = r3(e.fromOrders + q); else if (x.type === "USAGE") e.manualUsage = r3(e.manualUsage + q); else e.losses = r3(e.losses + q);
    e.shortfall = r3(e.shortfall + (x.shortfall ?? 0)); e.value = r2(e.value + (x.value ?? 0)); m.set(x.itemId, e);
  }
  return [...m.values()].map((e) => ({ ...e, total: r3(e.fromOrders + e.manualUsage + e.losses), value: money ? e.value : null })).sort((a, b) => b.total - a.total);
}

export function expectedVsActual(stocktakes: { number: string; title: string; status: string; approvedAt?: Date | string | null; lines: any[] }[]) {
  const rows: any[] = [];
  for (const s of stocktakes) for (const l of s.lines ?? []) {
    if (l.countedQty == null) continue;
    rows.push({ stocktake: s.number, title: s.title, status: s.status, date: s.approvedAt ?? null, item: l.name, unit: l.unit, expected: l.systemAtCount ?? l.expected, counted: l.countedQty, variance: l.variance ?? 0, value: l.costPerUnit != null && l.variance ? r2(Math.abs(l.variance) * l.costPerUnit) : null, explanation: l.explanation ?? null });
  }
  return { rows, totals: { lines: rows.length, withDifference: rows.filter((r) => r.variance).length, shortValue: r2(rows.filter((r) => r.variance < 0).reduce((a, r) => a + (r.value ?? 0), 0)), overValue: r2(rows.filter((r) => r.variance > 0).reduce((a, r) => a + (r.value ?? 0), 0)) } };
}


/** The stock card: how many items are fine, running low or out, with the worst ones listed (with their photo). */
export function stockSummary(rows: any[]) {
  const pick = (s: any) => ({ id: s.id, name: s.name, qty: s.qty, unit: s.unit, lowAt: s.lowAt ?? 0, image: s.image ?? null });
  const out = rows.filter((s) => s.qty <= 0).map(pick);
  const low = rows.filter((s) => s.qty > 0 && s.lowAt > 0 && s.qty <= s.lowAt).map(pick).sort((a, b) => a.qty / a.lowAt - b.qty / b.lowAt);
  return { items: rows.length, ok: rows.length - out.length - low.length, outCount: out.length, lowCount: low.length, out: out.slice(0, 10), low: low.slice(0, 10) };
}

// ── the role-based dashboard ────────────────────────────────────────────────
export interface DashInput {
  now: Date; days: number; tzOffsetMin?: number;
  orders: any[]; events: any[]; moves: Move[]; stock: any[]; menu: any[]; portionCosts: Map<string, number | null>;
  adjustmentRequests: any[]; refunds: any[]; discrepancies: any[]; stocktakes: any[]; outstanding: any[];
}
const hourOf = (d: Date | string, tz: number) => new Date(+new Date(d) + tz * 60_000).getUTCHours();

export function salesBlock(orders: any[], menu: Map<string, any>, costs: Map<string, number | null>, tz: number) {
  const served = orders.filter((o) => o.status === "SERVED");
  const gross = r2(served.reduce((a, o) => a + o.total, 0)), disc = r2(served.reduce((a, o) => a + discountOf(o), 0)), ref = r2(served.reduce((a, o) => a + refundedOf(o), 0));
  const comp = served.filter((o) => o.discountType === "COMPLIMENTARY");
  const cancelled = orders.filter((o) => o.status === "CANCELLED"); const afterPrep = cancelled.filter((o) => o.cancelledAfterPrep);
  const days = new Map<string, { date: string; net: number; orders: number }>(); const hours = new Array(24).fill(0);
  const items = new Map<string, { name: string; qty: number; sales: number; cost: number | null; costed: boolean }>();
  for (const o of served) {
    const d = day(o.createdAt); const x = days.get(d) ?? { date: d, net: 0, orders: 0 }; x.net = r2(x.net + netOf(o)); x.orders++; days.set(d, x);
    hours[hourOf(o.createdAt, tz)]++;
    for (const l of o.items ?? []) { const e = items.get(l.itemId) ?? { name: l.name, qty: 0, sales: 0, cost: 0, costed: true }; e.qty += l.qty; e.sales = r2(e.sales + l.qty * l.price); const c = costs.get(l.itemId); if (c == null) e.costed = false; else e.cost = r2((e.cost ?? 0) + c * l.qty); items.set(l.itemId, e); }
  }
  const net = r2(gross - disc - ref);
  return {
    gross, discounts: disc, refunds: ref, net, servedOrders: served.length, averageTicket: served.length ? r2(net / served.length) : 0,
    discountRate: gross ? r2((disc / gross) * 100) : 0, complimentary: { count: comp.length, value: r2(comp.reduce((a, o) => a + discountOf(o), 0)) },
    cancelled: { count: cancelled.length, value: r2(cancelled.reduce((a, o) => a + o.total, 0)), afterPreparation: afterPrep.length, afterPreparationValue: r2(afterPrep.reduce((a, o) => a + o.total, 0)), rate: orders.length ? r2((cancelled.length / orders.length) * 100) : 0 },
    byDay: [...days.values()].sort((a, b) => a.date.localeCompare(b.date)), byHour: hours,
    topItems: [...items.values()].sort((a, b) => b.sales - a.sales).slice(0, 8).map((e) => ({ name: e.name, qty: e.qty, sales: e.sales, foodCostPct: e.costed && e.cost != null && e.sales > 0 ? r2((e.cost / e.sales) * 100) : null })),
  };
}

export function prepTimes(orders: any[], events: any[]) {
  const ready = new Map<string, any>();
  for (const e of events) if (e.kind === "STATUS" && e.toStatus === "READY" && !ready.has(String(e.orderId))) ready.set(String(e.orderId), e);
  const mins: number[] = []; const by = new Map<string, number[]>();
  for (const o of orders) { const e = ready.get(String(o.id)); if (!e) continue; const m = (+new Date(e.createdAt) - +new Date(o.createdAt)) / 60_000; if (m < 0 || m > 600) continue; mins.push(m); const k = String(e.byId ?? e.byName); by.set(k, [...(by.get(k) ?? []), m]); }
  const avg = (a: number[]) => (a.length ? r2(a.reduce((x, y) => x + y, 0) / a.length) : null);
  return { averageMinutes: avg(mins), samples: mins.length, byUser: by, avg };
}

export function dashboardFor(role: string, userId: string, d: DashInput) {
  const tz = d.tzOffsetMin ?? 60;
  const menu = new Map(d.menu.map((m) => [String(m.id), m]));
  const out: any = { role, days: d.days, generatedAt: d.now.toISOString(), blocks: [] as string[] };
  const add = (k: string, v: any) => { out[k] = v; out.blocks.push(k); };
  const prep = prepTimes(d.orders, d.events);
  const money = role === "ADMIN" || role === "MANAGER" || role === "ACCOUNTANT";
  const stockRows = d.stock.filter((s) => s.isActive !== false);

  if (role === "WAITER") {
    const mine = d.orders.filter((o) => String(o.waiterId) === userId);
    const served = mine.filter((o) => o.status === "SERVED");
    add("mine", { orders: mine.length, served: served.length, sales: r2(served.reduce((a, o) => a + netOf(o), 0)), averageTicket: served.length ? r2(served.reduce((a, o) => a + netOf(o), 0) / served.length) : 0, cancelled: mine.filter((o) => o.status === "CANCELLED").length, open: mine.filter((o) => ["NOT_ATTENDED", "ATTENDING", "READY"].includes(o.status)).length, byHour: (() => { const h = new Array(24).fill(0); for (const o of served) h[hourOf(o.createdAt, tz)]++; return h; })() });
    return out;
  }

  if (role === "KITCHEN") {
    const myMoves = d.moves.filter((m) => m.userId === userId);
    const today = day(d.now);
    add("operations", { queue: d.orders.filter((o) => ["NOT_ATTENDED", "ATTENDING"].includes(o.status)).length, ready: d.orders.filter((o) => o.status === "READY").length, averagePrepMinutes: prep.averageMinutes, myAveragePrepMinutes: prep.avg(prep.byUser.get(userId) ?? []) });
    add("stock", stockSummary(stockRows));
    add("mine", { usageToday: myMoves.filter((m) => m.type === "USAGE" && day(m.createdAt) === today).length, wastageToday: myMoves.filter((m) => isLoss(m) && day(m.createdAt) === today).length, wastageInPeriod: wastageReport(d.moves, { userId, withMoney: false }).totals.entries, openRequests: d.adjustmentRequests.filter((r) => String(r.requestedBy) === userId && r.status === "PENDING").length });
    add("incoming", { transfers: d.outstanding.length });
    add("assignedStocktakes", d.stocktakes.filter((s) => s.status === "OPEN" && (s.assignedTo ?? []).some((a: any) => String(a.id) === userId)).map((s) => ({ id: s.id, number: s.number, title: s.title })));
    return out;
  }

  // ADMIN, MANAGER, ACCOUNTANT
  add("sales", salesBlock(d.orders, menu, d.portionCosts, tz));
  const value = r2(stockRows.reduce((a, s) => a + s.qty * (s.costPerUnit ?? 0), 0));
  add("stock", { ...stockSummary(stockRows), value, uncosted: stockRows.filter((s) => s.costPerUnit == null).length });
  const waste = wastageReport(d.moves);
  const used = d.moves.filter((m) => m.type === "USAGE").reduce((a, m) => a + (m.value ?? 0), 0);
  add("losses", { value: waste.totals.value, entries: waste.totals.entries, flagged: waste.totals.flagged, shareOfUsagePct: used + (waste.totals.value ?? 0) > 0 ? r2(((waste.totals.value ?? 0) / (used + (waste.totals.value ?? 0))) * 100) : 0, byReason: waste.byReason.slice(0, 6), byProduct: waste.byProduct.slice(0, 5), byStaff: role === "ACCOUNTANT" ? [] : waste.byStaff.slice(0, 5) });
  const openDisc = d.discrepancies.filter((x) => x.status === "OPEN");
  add("transfers", { outstanding: d.outstanding.length, overdue: d.outstanding.filter((t: any) => t.overdue).length, outstandingValue: r2(d.outstanding.reduce((a: number, t: any) => a + t.outstandingValue, 0)), openDiscrepancies: openDisc.length, openDiscrepancyValue: r2(openDisc.reduce((a, x) => a + (x.value ?? 0), 0)) });
  if (role === "ADMIN") add("approvals", { adjustments: d.adjustmentRequests.filter((r) => r.status === "PENDING").length, refunds: d.refunds.filter((r) => r.status === "PENDING").length, cancellationsToReview: d.orders.filter((o) => o.cancelReview === "PENDING").length, stocktakesToApprove: d.stocktakes.filter((s) => s.status === "SUBMITTED").length, ownerCorrections: d.moves.filter((m) => m.type === "ADJUSTMENT" && m.requestedBy && m.requestedBy === m.approvedBy).length });
  if (role === "ADMIN" || role === "MANAGER") {
    add("patterns", { repeatedAdjustments: repeatedAdjustments(d.moves, Math.max(d.days, 30), d.now), unusualConsumption: consumptionPatterns(d.moves, d.now).slice(0, 5) });
    const byWaiter = new Map<string, { name: string; orders: number; sales: number; cancelled: number; discounts: number }>();
    for (const o of d.orders) { const k = o.waiterName; const w = byWaiter.get(k) ?? { name: k, orders: 0, sales: 0, cancelled: 0, discounts: 0 }; w.orders++; if (o.status === "SERVED") w.sales = r2(w.sales + netOf(o)); if (o.status === "CANCELLED") w.cancelled++; w.discounts = r2(w.discounts + discountOf(o)); byWaiter.set(k, w); }
    add("operations", { averagePrepMinutes: prep.averageMinutes, prepSamples: prep.samples, waiters: [...byWaiter.values()].sort((a, b) => b.sales - a.sales).slice(0, 8), open: d.orders.filter((o) => ["NOT_ATTENDED", "ATTENDING", "READY"].includes(o.status)).length });
  }
  if (!money) delete out.sales;
  return out;
}
export const LABELS = LOSS_LABEL as Record<LossCategory, string>;
