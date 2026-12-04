import { stockHasLeft } from "./transfers";
// backend/src/lib/warehouseReports.ts
// Advanced reports. Pure: the controller loads rows (batches, movements, POs, invoices,
// approvals) and picks a builder; each builder returns the same shape so the page and the
// CSV/Excel export can show any report without knowing which one it is.
// Money columns are removed here for roles that may not see costs — never trust the screen to hide them.
export type ColKind = "text" | "number" | "money" | "date" | "percent";
export interface Column { key: string; label: string; kind: ColKind }
export interface Report {
  type: string; title: string; columns: Column[]; rows: Record<string, any>[]; totals?: Record<string, any>;
  chart?: { label: string; points: { label: string; value: number }[] };
}
export interface ReportCtx { now: Date; showCosts: boolean; expiryAlertDays: number }
export interface ProductMeta { categoryId?: string | null; categoryName?: string | null; price?: number | null }

export const REPORT_LIST: { type: string; title: string; description: string; needsCosts?: boolean }[] = [
  { type: "stock-valuation", title: "Stock valuation", description: "What is on the shelves and what it is worth, by product, location or category." },
  { type: "expiry", title: "Expiry & write-off risk", description: "Batches that are expired or about to expire, with the value at risk." },
  { type: "movements", title: "Stock movements", description: "Goods in and out over a period, by type, product, day or person." },
  { type: "purchases", title: "Purchases", description: "Purchase orders over a period: goods, surcharges and landed total.", needsCosts: true },
  { type: "dispatches", title: "Dispatches to outlets", description: "What left for the supermarket and other customers, by outlet, product or month." },
  { type: "slow-moving", title: "Slow-moving stock", description: "Products sitting in the warehouse with no dispatch for a while.", },
  { type: "approvals", title: "Approvals", description: "How many requests were made, decided and how long they waited." },
  { type: "pricing", title: "Cost vs store price", description: "Average landed cost against the store price and the margin it leaves.", needsCosts: true },
];

const r2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
const DAY = 86400000;
const iso = (d: Date | string) => new Date(d).toISOString().slice(0, 10);
const when = (d: any): number => (d ? new Date(d).getTime() : NaN);
const inRange = (d: any, from?: Date, to?: Date) => {
  const t = when(d);
  if (Number.isNaN(t)) return false;
  return (!from || t >= from.getTime()) && (!to || t <= to.getTime());
};
const live = (b: any) => (b.qty ?? 0) > 0;

/** Removes money from a finished report when the viewer may not see costs. */
function finish(rep: Report, ctx: ReportCtx, moneyTotals: string[] = []): Report {
  if (ctx.showCosts) return rep;
  const money = new Set(rep.columns.filter((c) => c.kind === "money").map((c) => c.key));
  const rows = rep.rows.map((r) => Object.fromEntries(Object.entries(r).filter(([k]) => !money.has(k))));
  const totals = rep.totals ? Object.fromEntries(Object.entries(rep.totals).filter(([k]) => !moneyTotals.includes(k) && !money.has(k))) : undefined;
  return { ...rep, columns: rep.columns.filter((c) => c.kind !== "money"), rows, totals, chart: rep.chart && [...money].some((k) => k === "value" || k === "valueNgn") ? undefined : rep.chart };
}

// ── stock valuation ──────────────────────────────────────────────────────────
export function stockValuation(batches: any[], meta: Map<string, ProductMeta>, opts: { groupBy: "product" | "location" | "category"; locationId?: string }, ctx: ReportCtx): Report {
  const rows = batches.filter(live).filter((b) => !opts.locationId || b.locationId === opts.locationId);
  const g = new Map<string, { sku?: string; name: string; pieces: number; value: number }>();
  for (const b of rows) {
    const key = opts.groupBy === "product" ? b.productId : opts.groupBy === "location" ? b.locationId : meta.get(b.productId)?.categoryId ?? "none";
    const name = opts.groupBy === "product" ? b.productName : opts.groupBy === "location" ? b.locationName : meta.get(b.productId)?.categoryName ?? "No category";
    const e = g.get(key) ?? { sku: opts.groupBy === "product" ? b.sku : undefined, name, pieces: 0, value: 0 };
    e.pieces += b.qty; e.value += b.qty * (b.costNgn ?? 0); g.set(key, e);
  }
  const list = [...g.values()].map((e) => ({ ...(e.sku !== undefined ? { sku: e.sku } : {}), name: e.name, pieces: e.pieces, ...(opts.groupBy === "product" ? { avgCost: e.pieces ? r2(e.value / e.pieces) : 0 } : {}), value: r2(e.value) }))
    .sort((a, b) => (ctx.showCosts ? b.value - a.value : b.pieces - a.pieces));
  const columns: Column[] = [
    ...(opts.groupBy === "product" ? [{ key: "sku", label: "SKU", kind: "text" as const }] : []),
    { key: "name", label: opts.groupBy === "product" ? "Product" : opts.groupBy === "location" ? "Location" : "Category", kind: "text" },
    { key: "pieces", label: "Pieces", kind: "number" },
    ...(opts.groupBy === "product" ? [{ key: "avgCost", label: "Avg cost / piece", kind: "money" as const }] : []),
    { key: "value", label: "Value", kind: "money" },
  ];
  const totals = { pieces: list.reduce((a, r) => a + r.pieces, 0), value: r2(list.reduce((a, r) => a + r.value, 0)) };
  const useValue = ctx.showCosts;
  return finish({ type: "stock-valuation", title: "Stock valuation", columns, rows: list, totals, chart: { label: useValue ? "Value (₦)" : "Pieces", points: list.slice(0, 10).map((r) => ({ label: r.name, value: useValue ? r.value : r.pieces })) } }, ctx);
}

// ── expiry ───────────────────────────────────────────────────────────────────
export function expiryReport(batches: any[], opts: { days: number }, ctx: ReportCtx): Report {
  const now = ctx.now.getTime();
  const list = batches.filter(live).filter((b) => b.expiryDate).map((b) => ({ b, t: when(b.expiryDate) }))
    .map(({ b, t }) => ({ b, t, daysLeft: Math.ceil((t - now) / DAY) })).filter((x) => x.daysLeft <= opts.days).sort((a, c) => a.t - c.t);
  const rows = list.map(({ b, daysLeft }) => ({
    sku: b.sku, name: b.productName, batchNo: b.batchNo, location: b.locationName, expiry: iso(b.expiryDate), daysLeft, pieces: b.qty, value: r2(b.qty * (b.costNgn ?? 0)),
  }));
  const expired = list.filter((x) => x.t < now);
  const soon = list.filter((x) => x.t >= now);
  const totals = {
    expiredPieces: expired.reduce((a, x) => a + x.b.qty, 0), expiredValue: r2(expired.reduce((a, x) => a + x.b.qty * (x.b.costNgn ?? 0), 0)),
    soonPieces: soon.reduce((a, x) => a + x.b.qty, 0), soonValue: r2(soon.reduce((a, x) => a + x.b.qty * (x.b.costNgn ?? 0), 0)),
  };
  return finish({
    type: "expiry", title: "Expiry & write-off risk", rows, totals,
    columns: [
      { key: "sku", label: "SKU", kind: "text" }, { key: "name", label: "Product", kind: "text" }, { key: "batchNo", label: "Batch", kind: "text" }, { key: "location", label: "Location", kind: "text" },
      { key: "expiry", label: "Expiry", kind: "date" }, { key: "daysLeft", label: "Days left", kind: "number" }, { key: "pieces", label: "Pieces", kind: "number" }, { key: "value", label: "Value at cost", kind: "money" },
    ],
  }, ctx, ["expiredValue", "soonValue"]);
}

// ── movements ────────────────────────────────────────────────────────────────
export function movementSummary(moves: any[], opts: { from?: Date; to?: Date; groupBy: "type" | "product" | "day" | "user" }, ctx: ReportCtx): Report {
  const g = new Map<string, { count: number; inbound: number; outbound: number }>();
  for (const m of moves) {
    if (!inRange(m.createdAt, opts.from, opts.to)) continue;
    const key = opts.groupBy === "type" ? m.type : opts.groupBy === "product" ? m.productName : opts.groupBy === "day" ? iso(m.createdAt) : m.performedByName;
    const e = g.get(key) ?? { count: 0, inbound: 0, outbound: 0 };
    e.count++; if (m.qty >= 0) e.inbound += m.qty; else e.outbound += -m.qty; g.set(key, e);
  }
  const rows = [...g.entries()].map(([name, e]) => ({ name, count: e.count, inbound: e.inbound, outbound: e.outbound, net: e.inbound - e.outbound }))
    .sort((a, b) => (opts.groupBy === "day" ? a.name.localeCompare(b.name) : b.inbound + b.outbound - (a.inbound + a.outbound)));
  const totals = { count: rows.reduce((a, r) => a + r.count, 0), inbound: rows.reduce((a, r) => a + r.inbound, 0), outbound: rows.reduce((a, r) => a + r.outbound, 0), net: rows.reduce((a, r) => a + r.net, 0) };
  const label = { type: "Type", product: "Product", day: "Day", user: "Person" }[opts.groupBy];
  return finish({
    type: "movements", title: "Stock movements", rows, totals,
    columns: [{ key: "name", label, kind: "text" }, { key: "count", label: "Movements", kind: "number" }, { key: "inbound", label: "Pieces in", kind: "number" }, { key: "outbound", label: "Pieces out", kind: "number" }, { key: "net", label: "Net", kind: "number" }],
    chart: { label: "Pieces out", points: rows.slice(0, opts.groupBy === "day" ? 31 : 10).map((r) => ({ label: r.name, value: r.outbound })) },
  }, ctx);
}

// ── purchases ────────────────────────────────────────────────────────────────
export function purchasesReport(pos: any[], opts: { from?: Date; to?: Date; supplierId?: string; status?: string }, ctx: ReportCtx): Report {
  const list = pos
    .filter((p) => (opts.status ? p.status === opts.status : p.status !== "CANCELLED"))
    .filter((p) => !opts.supplierId || p.supplierId === opts.supplierId)
    .filter((p) => (!opts.from && !opts.to) || inRange(p.createdAt, opts.from, opts.to))
    .sort((a, b) => when(b.createdAt) - when(a.createdAt));
  const rows = list.map((p) => {
    const pieces = (p.items ?? []).reduce((a: number, i: any) => a + i.unitQty * i.piecesPerUnit, 0);
    const goods = (p.items ?? []).reduce((a: number, i: any) => a + i.unitQty * i.piecesPerUnit * i.unitCost * (p.exchangeRate ?? 1), 0);
    const sur = (p.surcharges ?? []).reduce((a: number, s: any) => a + (s.amountNgn ?? 0), 0);
    return { poNumber: p.poNumber, supplierName: p.supplierName, status: p.status, currency: p.currency, date: iso(p.createdAt), pieces, goodsNgn: r2(goods), surchargesNgn: r2(sur), totalNgn: r2(goods + sur) };
  });
  const sum = (k: string) => r2(rows.reduce((a, r: any) => a + r[k], 0));
  return finish({
    type: "purchases", title: "Purchases", rows, totals: { count: rows.length, pieces: sum("pieces"), goodsNgn: sum("goodsNgn"), surchargesNgn: sum("surchargesNgn"), totalNgn: sum("totalNgn") },
    columns: [
      { key: "poNumber", label: "PO", kind: "text" }, { key: "supplierName", label: "Supplier", kind: "text" }, { key: "status", label: "Status", kind: "text" }, { key: "currency", label: "Currency", kind: "text" }, { key: "date", label: "Date", kind: "date" },
      { key: "pieces", label: "Pieces", kind: "number" }, { key: "goodsNgn", label: "Goods (₦)", kind: "money" }, { key: "surchargesNgn", label: "Surcharges (₦)", kind: "money" }, { key: "totalNgn", label: "Landed total (₦)", kind: "money" },
    ],
  }, ctx, ["goodsNgn", "surchargesNgn", "totalNgn"]);
}

// ── dispatches ───────────────────────────────────────────────────────────────
export function dispatchesReport(invoices: any[], opts: { from?: Date; to?: Date; outletId?: string; groupBy: "outlet" | "product" | "month" }, ctx: ReportCtx): Report {
  const list = invoices.filter((i) => stockHasLeft(i as any)).filter((i) => !opts.outletId || i.outletId === opts.outletId)
    .filter((i) => (!opts.from && !opts.to) || inRange(i.approvedAt ?? i.createdAt, opts.from, opts.to));
  const g = new Map<string, { invoices: Set<string>; pieces: number; valueNgn: number }>();
  const add = (key: string, id: string, pieces: number, value: number) => {
    const e = g.get(key) ?? { invoices: new Set<string>(), pieces: 0, valueNgn: 0 };
    e.invoices.add(id); e.pieces += pieces; e.valueNgn += value; g.set(key, e);
  };
  for (const inv of list) {
    if (opts.groupBy === "product") for (const it of inv.items ?? []) add(it.name, inv.id, it.pieces, it.lineTotal);
    else {
      const pieces = (inv.items ?? []).reduce((a: number, i: any) => a + i.pieces, 0);
      add(opts.groupBy === "outlet" ? inv.toName : iso(inv.approvedAt ?? inv.createdAt).slice(0, 7), inv.id, pieces, inv.totalNgn ?? 0);
    }
  }
  const rows = [...g.entries()].map(([name, e]) => ({ name, invoices: e.invoices.size, pieces: e.pieces, valueNgn: r2(e.valueNgn) }))
    .sort((a, b) => (opts.groupBy === "month" ? a.name.localeCompare(b.name) : b.valueNgn - a.valueNgn));
  const label = { outlet: "Outlet", product: "Product", month: "Month" }[opts.groupBy];
  return finish({
    type: "dispatches", title: "Dispatches to outlets", rows,
    totals: { invoices: new Set(list.map((i) => i.id)).size, pieces: rows.reduce((a, r) => a + r.pieces, 0), valueNgn: r2(rows.reduce((a, r) => a + r.valueNgn, 0)) },
    columns: [{ key: "name", label, kind: "text" }, { key: "invoices", label: "Invoices", kind: "number" }, { key: "pieces", label: "Pieces", kind: "number" }, { key: "valueNgn", label: "Value (₦)", kind: "money" }],
    chart: { label: "Value (₦)", points: rows.slice(0, 12).map((r) => ({ label: r.name, value: r.valueNgn })) },
  }, ctx, ["valueNgn"]);
}

// ── slow-moving ──────────────────────────────────────────────────────────────
export function slowMoving(batches: any[], moves: any[], opts: { days: number }, ctx: ReportCtx): Report {
  const now = ctx.now.getTime();
  const last = new Map<string, number>();
  for (const m of moves) if (m.type === "STORE_DISPATCH") last.set(m.productId, Math.max(last.get(m.productId) ?? 0, when(m.createdAt)));
  const stock = new Map<string, { sku: string; name: string; pieces: number; value: number }>();
  for (const b of batches.filter(live)) {
    const e = stock.get(b.productId) ?? { sku: b.sku, name: b.productName, pieces: 0, value: 0 };
    e.pieces += b.qty; e.value += b.qty * (b.costNgn ?? 0); stock.set(b.productId, e);
  }
  const rows = [...stock.entries()].map(([id, e]) => {
    const t = last.get(id);
    return { sku: e.sku, name: e.name, pieces: e.pieces, value: r2(e.value), lastOutbound: t ? iso(new Date(t)) : null, idleDays: t ? Math.floor((now - t) / DAY) : null };
  }).filter((r) => r.idleDays === null || r.idleDays >= opts.days)
    .sort((a, b) => (a.idleDays === null ? (b.idleDays === null ? 0 : -1) : b.idleDays === null ? 1 : b.idleDays - a.idleDays));
  return finish({
    type: "slow-moving", title: "Slow-moving stock", rows, totals: { products: rows.length, pieces: rows.reduce((a, r) => a + r.pieces, 0), value: r2(rows.reduce((a, r) => a + r.value, 0)) },
    columns: [{ key: "sku", label: "SKU", kind: "text" }, { key: "name", label: "Product", kind: "text" }, { key: "pieces", label: "Pieces", kind: "number" }, { key: "value", label: "Value at cost", kind: "money" }, { key: "lastOutbound", label: "Last dispatched", kind: "date" }, { key: "idleDays", label: "Days idle", kind: "number" }],
  }, ctx);
}

// ── approvals ────────────────────────────────────────────────────────────────
export function approvalsReport(approvals: any[], opts: { from?: Date; to?: Date }, ctx: ReportCtx): Report {
  const g = new Map<string, { requested: number; approved: number; rejected: number; pending: number; hours: number[] }>();
  for (const a of approvals) {
    if ((opts.from || opts.to) && !inRange(a.createdAt, opts.from, opts.to)) continue;
    const e = g.get(a.action) ?? { requested: 0, approved: 0, rejected: 0, pending: 0, hours: [] };
    e.requested++;
    if (a.status === "APPROVED") e.approved++; else if (a.status === "REJECTED") e.rejected++; else e.pending++;
    if (a.reviewedAt && a.status !== "PENDING") e.hours.push((when(a.reviewedAt) - when(a.createdAt)) / 3600000);
    g.set(a.action, e);
  }
  const rows = [...g.entries()].map(([name, e]) => ({ name, requested: e.requested, approved: e.approved, rejected: e.rejected, pending: e.pending, avgHours: e.hours.length ? Math.round((e.hours.reduce((a, h) => a + h, 0) / e.hours.length) * 10) / 10 : null }))
    .sort((a, b) => b.requested - a.requested);
  return finish({
    type: "approvals", title: "Approvals", rows, totals: { requested: rows.reduce((a, r) => a + r.requested, 0), pending: rows.reduce((a, r) => a + r.pending, 0) },
    columns: [{ key: "name", label: "Action", kind: "text" }, { key: "requested", label: "Requested", kind: "number" }, { key: "approved", label: "Approved", kind: "number" }, { key: "rejected", label: "Rejected", kind: "number" }, { key: "pending", label: "Waiting", kind: "number" }, { key: "avgHours", label: "Avg hours to decide", kind: "number" }],
  }, ctx);
}

// ── cost vs store price ──────────────────────────────────────────────────────
export function pricingReport(batches: any[], meta: Map<string, ProductMeta>, ctx: ReportCtx): Report {
  const columns: Column[] = [{ key: "sku", label: "SKU", kind: "text" }, { key: "name", label: "Product", kind: "text" }, { key: "pieces", label: "Pieces", kind: "number" }, { key: "avgCost", label: "Avg landed cost", kind: "money" }, { key: "storePrice", label: "Store price", kind: "money" }, { key: "marginPct", label: "Margin", kind: "percent" }];
  if (!ctx.showCosts) return { type: "pricing", title: "Cost vs store price", columns: [], rows: [] };
  const g = new Map<string, { sku: string; name: string; pieces: number; value: number }>();
  for (const b of batches.filter(live)) {
    const e = g.get(b.productId) ?? { sku: b.sku, name: b.productName, pieces: 0, value: 0 };
    e.pieces += b.qty; e.value += b.qty * (b.costNgn ?? 0); g.set(b.productId, e);
  }
  const rows = [...g.entries()].map(([id, e]) => {
    const avg = e.value / e.pieces; const price = meta.get(id)?.price ?? 0;
    return { sku: e.sku, name: e.name, pieces: e.pieces, avgCost: r2(avg), storePrice: price, marginPct: price > 0 ? r2(((price - avg) / price) * 100) : null, _v: e.value };
  }).sort((a, b) => b._v - a._v).map(({ _v, ...r }) => r);
  return { type: "pricing", title: "Cost vs store price", columns, rows, totals: { products: rows.length } };
}
