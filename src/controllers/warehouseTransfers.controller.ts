// backend/src/controllers/warehouseTransfers.controller.ts
// Warehouse view of restaurant transfers: dispatch, status, approval history, and the outstanding / discrepancy reports.
import prisma from "../config/database";
import { AppError, NotFoundError } from "../utils/appError";
import { h, actor } from "./warehouse.controller";
import { dispatchTransfer, resolveDiscrepancy } from "../services/transfer.service";
import { discrepancySummary, isTransfer, outstandingTransfers } from "../lib/transfers";

const ok = (res: any, data: any) => res.json({ status: "success", data });
const oid = (v: any) => { if (!/^[a-f0-9]{24}$/i.test(String(v ?? ""))) throw new AppError("Id is invalid", 400); return String(v); };

export const dispatch = h(async (req, res) => {
  const b = req.body ?? {};
  ok(res, await dispatchTransfer(oid(req.params.id), { lines: Array.isArray(b.lines) ? b.lines : undefined, note: typeof b.note === "string" ? b.note : undefined, attachmentIds: Array.isArray(b.attachmentIds) ? b.attachmentIds : [] }, actor(req)));
});

/** Every invoice to a restaurant, with how far the receiving has got. */
export const listTransfers = h(async (req, res) => {
  const where: any = { toType: "RESTAURANT" }; if (typeof req.query.status === "string" && req.query.status) where.status = req.query.status;
  const invs = (await prisma.warehouseInvoice.findMany({ where, orderBy: { createdAt: "desc" }, take: 200 })) as any[];
  const ids = invs.map((i) => i.id);
  const [receipts, disc] = ids.length ? await Promise.all([prisma.restaurantReceipt.findMany({ where: { transferId: { in: ids } } }), prisma.restaurantDiscrepancy.findMany({ where: { transferId: { in: ids } } })]) : [[], []];
  ok(res, invs.map((i) => {
    const rs = (receipts as any[]).filter((r) => String(r.transferId) === String(i.id)); const ds = (disc as any[]).filter((d) => String(d.transferId) === String(i.id));
    const received = rs.reduce((a, r) => a + (r.lines ?? []).reduce((x: number, l: any) => x + l.good + l.damaged, 0), 0);
    const sent = (i.dispatchedItems ?? []).reduce((a: number, l: any) => a + l.pieces, 0);
    return { id: i.id, invoiceNo: i.invoiceNo, status: i.status, toName: i.toName, totalNgn: i.totalNgn, createdByName: i.createdByName, approvedByName: i.approvedByName ?? null, dispatchedByName: i.dispatchedByName ?? null, dispatchedAt: i.dispatchedAt ?? null, receivedAt: i.receivedAt ?? null, closedAt: i.closedAt ?? null, lifecycle: i.lifecycle ?? null, createdAt: i.createdAt, sentPieces: sent, receivedPieces: received, receipts: rs.length, openDiscrepancies: ds.filter((d) => d.status === "OPEN").length };
  }));
});

export const getTransfer = h(async (req, res) => {
  const inv: any = await prisma.warehouseInvoice.findUnique({ where: { id: oid(req.params.id) } });
  if (!inv || inv.toType !== "RESTAURANT") throw new NotFoundError("Transfer not found");
  const [approvals, receipts, discrepancies] = await Promise.all([
    prisma.warehouseApproval.findMany({ where: { action: "STORE_INVOICE" }, orderBy: { createdAt: "asc" }, take: 1000 }),
    prisma.restaurantReceipt.findMany({ where: { transferId: inv.id }, orderBy: { receivedAt: "asc" } }),
    prisma.restaurantDiscrepancy.findMany({ where: { transferId: inv.id }, orderBy: { createdAt: "asc" } }),
  ]);
  // the approvals queue stores which invoice each request is for inside its payload
  const mine = (approvals as any[]).filter((a) => String(a.payload?.invoiceId) === String(inv.id)).map((a) => ({ id: a.id, status: a.status, requestedByName: a.requestedByName, requestedByRole: a.requestedByRole, createdAt: a.createdAt, reviewedByName: a.reviewedByName ?? null, reviewedAt: a.reviewedAt ?? null, reviewNote: a.reviewNote ?? null }));
  ok(res, { invoice: inv, isTransfer: isTransfer(inv), approvals: mine, receipts, discrepancies });
});

export const outstanding = h(async (_req, res) => {
  const invs = (await prisma.warehouseInvoice.findMany({ where: { toType: "RESTAURANT", status: { in: ["DISPATCHED", "PARTIALLY_RECEIVED"] } }, take: 500 })) as any[];
  const receipts = invs.length ? ((await prisma.restaurantReceipt.findMany({ where: { transferId: { in: invs.map((i) => i.id) } } })) as any[]) : [];
  ok(res, outstandingTransfers(invs, receipts));
});

export const discrepancies = h(async (req, res) => {
  const where: any = {}; if (req.query.status === "OPEN" || req.query.status === "RESOLVED") where.status = req.query.status;
  const rows = (await prisma.restaurantDiscrepancy.findMany({ where, orderBy: { createdAt: "desc" }, take: 500 })) as any[];
  ok(res, { summary: discrepancySummary(rows), rows });
});

export const resolve = h(async (req, res) => ok(res, await resolveDiscrepancy(oid(req.params.id), req.body?.resolution, req.body?.note, actor(req))));
