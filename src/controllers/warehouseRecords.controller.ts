// backend/src/controllers/warehouseRecords.controller.ts
// Delete-with-snapshot, the deleted-records list, restore, the activity log and the reports.
import { RequestHandler } from "express";
import prisma from "../config/database";
import { AppError, NotFoundError } from "../utils/appError";
import { WhRequest } from "../middlewares/warehouseAccess";
import * as svc from "../services/warehouse.service";
import { listSnapshots, restoreSnapshot } from "../services/warehouseRecords.service";
import { listActivity, recordActivity } from "../services/warehouseActivity.service";
import { canRequestDelete, isDeleteKind, KIND_INFO } from "../lib/deleteRules";
import * as R from "../lib/warehouseReports";
import { toBuffer } from "../lib/exports";

type H = (req: WhRequest, res: any) => Promise<void>;
const h = (fn: H): RequestHandler => (req, res, next) => { fn(req as WhRequest, res).catch(next); };
const actor = (req: WhRequest) => ({ id: req.wh!.id, name: req.wh!.name, role: req.wh!.role });
const date = (v: any): Date | undefined => { if (!v) return undefined; const d = new Date(String(v)); return Number.isNaN(d.getTime()) ? undefined : d; };
const endOfDay = (d?: Date) => (d ? new Date(d.getTime() + 86400000 - 1) : undefined);

// ── delete / restore ─────────────────────────────────────────────────────────
export const requestDelete = h(async (req, res) => {
  const { kind, id, reason } = req.body ?? {};
  if (!isDeleteKind(String(kind))) throw new AppError("Unknown kind of record", 400);
  if (!canRequestDelete(kind, req.wh!.role, req.wh!.policy)) throw new AppError("You do not have permission to delete this kind of record", 403);
  if (!id) throw new AppError("Choose the record to delete", 400);
  res.json({ status: "success", data: await svc.submitAction("DELETE_RECORD", { kind, id: String(id), reason: reason ? String(reason).slice(0, 300) : undefined, requestedBy: req.wh!.id, requestedByName: req.wh!.name }, actor(req)) });
});
export const deletedRecords = h(async (req, res) => {
  res.json({ status: "success", data: await listSnapshots(req.query.kind ? String(req.query.kind) : undefined) });
});
export const restoreRecord = h(async (req, res) => {
  const out = await restoreSnapshot(String(req.params.id), { id: req.wh!.id, name: req.wh!.name });
  res.locals.audited = true;
  await recordActivity({ userId: req.wh!.id, userName: req.wh!.name, userRole: req.wh!.role, action: "RESTORE", entity: "records", entityId: String(req.params.id), label: out.label, summary: `Restored ${KIND_INFO[out.kind].label} ${out.label}` });
  res.json({ status: "success", data: out });
});

// ── activity log ─────────────────────────────────────────────────────────────
export const activity = h(async (req, res) => {
  const q = req.query as Record<string, string | undefined>;
  const page = Math.max(1, parseInt(q.page ?? "1", 10) || 1);
  const limit = Math.min(200, Math.max(1, parseInt(q.limit ?? "50", 10) || 50));
  const data = await listActivity({ userId: q.userId, entity: q.entity, action: q.action, q: q.q, from: date(q.from), to: endOfDay(date(q.to)), page, limit });
  res.json({ status: "success", data: { ...data, page } });
});

// ── reports ──────────────────────────────────────────────────────────────────
export const reportList = h(async (req, res) => {
  const costs = req.wh!.policy.canSeeCosts;
  res.json({ status: "success", data: R.REPORT_LIST.filter((r) => costs || !r.needsCosts) });
});

async function meta(productIds: string[]): Promise<Map<string, R.ProductMeta>> {
  const out = new Map<string, R.ProductMeta>();
  if (!productIds.length) return out;
  const [products, cats] = await Promise.all([
    prisma.warehouseProduct.findMany({ where: { id: { in: productIds } } }) as Promise<any[]>,
    prisma.category.findMany({ select: { id: true, name: true } }) as Promise<any[]>,
  ]);
  // retail value uses the supermarket price the warehouse has set (or nothing yet)
  const retail = new Map<string, number>(((await prisma.warehouseProductPrice.findMany({ where: { productId: { in: productIds }, channel: "SUPERMARKET" } })) as any[]).map((x) => [x.productId, x.price]));
  const name = new Map(cats.map((c) => [c.id, c.name]));
  for (const p of products) out.set(p.id, { categoryId: p.categoryId ?? null, categoryName: name.get(p.categoryId) ?? null, price: retail.get(p.id) ?? null });
  return out;
}

async function build(req: WhRequest): Promise<R.Report> {
  const type = String(req.params.type);
  const q = req.query as Record<string, string | undefined>;
  const info = R.REPORT_LIST.find((r) => r.type === type);
  if (!info) throw new NotFoundError("Unknown report");
  if (info.needsCosts && !req.wh!.policy.canSeeCosts) throw new AppError("You do not have permission to see this report", 403);
  const s = await svc.getSettings();
  const ctx: R.ReportCtx = { now: new Date(), showCosts: req.wh!.policy.canSeeCosts, expiryAlertDays: s.expiryAlertDays };
  const from = date(q.from), to = endOfDay(date(q.to));
  const live = async () => (await prisma.warehouseBatch.findMany({ where: { qty: { gt: 0 } } })) as any[];
  const pick = <T extends string>(v: string | undefined, ok: readonly T[], d: T): T => (ok.includes(v as T) ? (v as T) : d);
  const days = (d: number) => Math.min(3650, Math.max(1, parseInt(q.days ?? String(d), 10) || d));

  switch (type) {
    case "stock-valuation": { const b = await live(); return R.stockValuation(b, await meta([...new Set(b.map((x) => x.productId))] as string[]), { groupBy: pick(q.groupBy, ["product", "location", "category"] as const, "product"), locationId: q.locationId }, ctx); }
    case "expiry": return R.expiryReport(await live(), { days: days(s.expiryAlertDays) }, ctx);
    case "movements": return R.movementSummary((await prisma.warehouseMovement.findMany({ orderBy: { createdAt: "desc" }, take: 50000 })) as any[], { from, to, groupBy: pick(q.groupBy, ["type", "product", "day", "user"] as const, "type") }, ctx);
    case "purchases": return R.purchasesReport((await prisma.purchaseOrder.findMany({ orderBy: { createdAt: "desc" }, take: 5000 })) as any[], { from, to, supplierId: q.supplierId, status: q.status }, ctx);
    case "dispatches": return R.dispatchesReport((await prisma.warehouseInvoice.findMany({ orderBy: { createdAt: "desc" }, take: 5000 })) as any[], { from, to, outletId: q.outletId, groupBy: pick(q.groupBy, ["outlet", "product", "month"] as const, "outlet") }, ctx);
    case "slow-moving": return R.slowMoving(await live(), (await prisma.warehouseMovement.findMany({ orderBy: { createdAt: "desc" }, take: 50000 })) as any[], { days: days(60) }, ctx);
    case "approvals": return R.approvalsReport((await prisma.warehouseApproval.findMany({ orderBy: { createdAt: "desc" }, take: 5000 })) as any[], { from, to }, ctx);
    case "pricing": { const b = await live(); return R.pricingReport(b, await meta([...new Set(b.map((x) => x.productId))] as string[]), ctx); }
    default: throw new NotFoundError("Unknown report");
  }
}

export const report = h(async (req, res) => { res.json({ status: "success", data: await build(req) }); });

/** CSV or Excel of any report. The download is written to the activity log as an export. */
export const reportFile = h(async (req, res) => {
  const rep = await build(req);
  const format = req.query.format === "csv" ? "csv" : "xlsx";
  const label = (c: R.Column) => c.label;
  const rows = rep.rows.map((r) => Object.fromEntries(rep.columns.map((c) => [label(c), r[c.key]])));
  const buf = toBuffer(rep.columns.map(label), rows, rep.title, format);
  res.setHeader("Content-Type", format === "csv" ? "text/csv; charset=utf-8" : "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.setHeader("Content-Disposition", `attachment; filename="${rep.type}-${new Date().toISOString().slice(0, 10)}.${format}"`);
  res.locals.audited = true;
  await recordActivity({ userId: req.wh!.id, userName: req.wh!.name, userRole: req.wh!.role, action: "EXPORT", entity: "reports", label: rep.title, summary: `Exported the ${rep.title} report (${format.toUpperCase()})` });
  res.send(buf);
});
