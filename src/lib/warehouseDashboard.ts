import { stockHasLeft } from "./transfers";
// backend/src/lib/warehouseDashboard.ts
// The numbers behind the dashboard. Pure: the controller loads the rows, this works out every
// tile and chart. Money is left out (undefined) for roles that may not see costs.
export interface DashCtx { now: Date; showCosts: boolean; expiryAlertDays: number }
export interface DashInput {
  batches: any[]; movements: any[]; pos: any[]; invoices: any[]; approvals: any[];
  products: { id: string; categoryId?: string | null; name?: string }[]; categories: { id: string; name: string }[];
  openRequests: number;
}
export interface Attention { level: "danger" | "warn" | "info"; text: string; href: string }

const DAY = 86400000;
const r2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
const iso = (d: Date | string) => new Date(d).toISOString().slice(0, 10);
const t = (d: any) => (d ? new Date(d).getTime() : NaN);
const OPEN_PO = ["PENDING_APPROVAL", "APPROVED", "PARTIALLY_RECEIVED"];

export function buildDashboard(d: DashInput, ctx: DashCtx) {
  const money = ctx.showCosts;
  const m = (n: number) => (money ? r2(n) : undefined);
  const now = ctx.now.getTime();
  const live = d.batches.filter((b) => (b.qty ?? 0) > 0);
  const value = (b: any) => b.qty * (b.costNgn ?? 0);

  // headline numbers
  const horizon = now + ctx.expiryAlertDays * DAY;
  const exp = (b: any) => t(b.expiryDate);
  const expiredB = live.filter((b) => b.expiryDate && exp(b) < now);
  const soonB = live.filter((b) => b.expiryDate && exp(b) >= now && exp(b) <= horizon);

  // last 30 days of movement, one point per day (today last)
  const days: string[] = [];
  for (let i = 29; i >= 0; i--) days.push(iso(new Date(now - i * DAY)));
  const trend = new Map(days.map((x) => [x, { date: x, inbound: 0, outbound: 0 }]));
  for (const mv of d.movements) { const p = trend.get(iso(mv.createdAt)); if (!p) continue; if (mv.qty >= 0) p.inbound += mv.qty; else p.outbound += -mv.qty; }

  // expiry buckets
  const bucket = (label: string, f: (b: any) => boolean) => { const rows = live.filter(f); return { label, pieces: rows.reduce((a, b) => a + b.qty, 0), value: m(rows.reduce((a, b) => a + value(b), 0)) }; };
  const left = (b: any) => Math.ceil((exp(b) - now) / DAY);
  const expiryBuckets = [
    bucket("Expired", (b) => !!b.expiryDate && exp(b) < now),
    bucket("0–30 days", (b) => !!b.expiryDate && exp(b) >= now && left(b) <= 30),
    bucket("31–60 days", (b) => !!b.expiryDate && exp(b) >= now && left(b) > 30 && left(b) <= 60),
    bucket("61–90 days", (b) => !!b.expiryDate && exp(b) >= now && left(b) > 60 && left(b) <= 90),
    bucket("Over 90 days", (b) => !!b.expiryDate && exp(b) >= now && left(b) > 90),
    bucket("No expiry date", (b) => !b.expiryDate),
  ];

  // stock by location / product / category
  const group = <K extends string>(keyOf: (b: any) => string, nameOf: (b: any) => string, extra?: (b: any) => Record<string, any>) => {
    const g = new Map<string, { name: string; pieces: number; value: number } & Record<string, any>>();
    for (const b of live) { const k = keyOf(b); const e = g.get(k) ?? { name: nameOf(b), pieces: 0, value: 0, ...(extra?.(b) ?? {}) }; e.pieces += b.qty; e.value += value(b); g.set(k, e); }
    return [...g.values()].sort((a, c) => (money ? c.value - a.value : c.pieces - a.pieces));
  };
  const catOf = new Map(d.products.map((p) => [p.id, p.categoryId ?? null]));
  const catName = new Map(d.categories.map((c) => [c.id, c.name]));
  const stockByLocation = group((b) => b.locationId, (b) => b.locationName).map((e) => ({ name: e.name, pieces: e.pieces, value: m(e.value) }));
  const topProducts = group((b) => b.productId, (b) => b.productName, (b) => ({ sku: b.sku })).slice(0, 8).map((e) => ({ name: e.name, sku: e.sku, pieces: e.pieces, value: m(e.value) }));
  const stockByCategory = group((b) => catOf.get(b.productId) ?? "none", (b) => catName.get(catOf.get(b.productId) ?? "") ?? "No category").slice(0, 8).map((e) => ({ name: e.name, pieces: e.pieces, value: m(e.value) }));

  // dispatches: the last six months, and who received the most
  const approved = d.invoices.filter((i) => stockHasLeft(i as any));
  const months: string[] = [];
  const nd = new Date(now);
  for (let i = 5; i >= 0; i--) months.push(iso(new Date(Date.UTC(nd.getUTCFullYear(), nd.getUTCMonth() - i, 1))).slice(0, 7));
  const dispatchesByMonth = months.map((mo) => {
    const rows = approved.filter((i) => iso(i.approvedAt ?? i.createdAt).slice(0, 7) === mo);
    return { month: mo, value: m(rows.reduce((a, i) => a + (i.totalNgn ?? 0), 0)), invoices: rows.length };
  });
  const byOutlet = new Map<string, { name: string; value: number; invoices: number }>();
  for (const i of approved) { const e = byOutlet.get(i.toName) ?? { name: i.toName, value: 0, invoices: 0 }; e.value += i.totalNgn ?? 0; e.invoices++; byOutlet.set(i.toName, e); }
  const topOutlets = [...byOutlet.values()].sort((a, b) => b.value - a.value).slice(0, 5).map((e) => ({ name: e.name, value: m(e.value), invoices: e.invoices }));

  // purchase pipeline + approvals waiting
  const status = new Map<string, number>();
  for (const p of d.pos) status.set(p.status, (status.get(p.status) ?? 0) + 1);
  const poPipeline = [...status.entries()].map(([s, count]) => ({ status: s, count }));
  const pending = d.approvals.filter((a) => a.status === "PENDING");
  const pendAction = new Map<string, number>();
  for (const a of pending) pendAction.set(a.action, (pendAction.get(a.action) ?? 0) + 1);
  const pendingByAction = [...pendAction.entries()].map(([action, count]) => ({ action, count })).sort((a, b) => b.count - a.count);

  // things that need someone today
  const attention: Attention[] = [];
  if (expiredB.length) attention.push({ level: "danger", text: `${expiredB.length} batch(es) have expired — ${expiredB.reduce((a, b) => a + b.qty, 0)} pieces to write off or move`, href: "/batches" });
  if (soonB.length) attention.push({ level: "warn", text: `${soonB.length} batch(es) expire within ${ctx.expiryAlertDays} days`, href: "/batches" });
  const old = pending.filter((a) => now - t(a.createdAt) > 2 * DAY);
  if (old.length) attention.push({ level: "warn", text: `${old.length} request(s) have been waiting for approval for more than 2 days`, href: "/approvals" });
  else if (pending.length) attention.push({ level: "info", text: `${pending.length} request(s) waiting for approval`, href: "/approvals" });
  if (d.openRequests > 0) attention.push({ level: "info", text: `${d.openRequests} customer request(s) for stock that ran out in the store`, href: "/customer-requests" });

  return {
    totalPieces: live.reduce((a, b) => a + b.qty, 0),
    stockValue: m(live.reduce((a, b) => a + value(b), 0)),
    skuCount: new Set(live.map((b) => b.productId)).size,
    locationCount: new Set(live.map((b) => b.locationId)).size,
    expiringSoon: soonB.length, expired: expiredB.length,
    expiredValue: m(expiredB.reduce((a, b) => a + value(b), 0)),
    openPOs: d.pos.filter((p) => OPEN_PO.includes(p.status)).length,
    pendingInvoices: d.invoices.filter((i) => i.status === "PENDING_APPROVAL").length,
    pendingApprovals: pending.length,
    openRequests: d.openRequests,
    expiryAlertDays: ctx.expiryAlertDays,
    movementTrend: [...trend.values()],
    expiryBuckets, stockByLocation, topProducts, stockByCategory, dispatchesByMonth, topOutlets, poPipeline, pendingByAction, attention,
  };
}
