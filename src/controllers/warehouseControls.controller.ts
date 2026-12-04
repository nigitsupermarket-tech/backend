// backend/src/controllers/warehouseControls.controller.ts
// GRNs (one per physical delivery), PO cancellation, stocktakes, reversals, location access and the owner's
// loss / alert / reconciliation reports. Everything stock-changing still goes through svc.submitAction.
import { LEFT_STATUSES, stockHasLeft } from "../lib/transfers";
import prisma from "../config/database";
import { AppError, NotFoundError } from "../utils/appError";
import * as svc from "../services/warehouse.service";
import { h, actor, str } from "./warehouse.controller";
import type { WhRequest } from "../middlewares/warehouseAccess";
import { recordActivity } from "../services/warehouseActivity.service";
import { duplicateDelivery, assertWithinAvailable, pendingPieces, outstanding, discrepancy, normRef } from "../lib/grn";
import { linesToCount, lineVariance, summarize, redactForCounter, uncounted, inScope } from "../lib/stocktake";
import { buildAlerts, employeeActivity, alertConfig } from "../lib/lossAlerts";
import { reconcile } from "../lib/reconcile";
import { ADJUSTMENT_TYPES, WRITEOFF_TYPES } from "../lib/ledger";
import { shelvingOn } from "../lib/shelving";
import { canEnterApp } from "../lib/appAccess";
import { mayUse, LOCATION_DENIED } from "../lib/locationAccess";

const log = (req: WhRequest, action: string, entity: string, entityId: string, label: string, summary: string) =>
  recordActivity({ userId: req.wh!.id, userName: req.wh!.name, userRole: req.wh!.role, action, entity, entityId, label, summary });
const must = async <T>(p: Promise<T | null>, what: string): Promise<T> => { const r = await p; if (!r) throw new NotFoundError(`${what} not found`); return r; };
const sinceDays = (d: any, dflt = 30) => new Date(Date.now() - Math.max(1, Math.min(365, Number(d) || dflt)) * 86400000);

async function assertLocation(req: WhRequest, locationId: string) {
  const allowed = await svc.allowedFor({ id: req.wh!.id, role: req.wh!.role });
  if (!mayUse(allowed, locationId)) throw new AppError(LOCATION_DENIED, 403);
}

// ── purchase order cancellation ──────────────────────────────────────────────
/** Drafts follow the old rules. Anything approved or part-received needs the owner: managers ask (with a reason), warehouse staff cannot. */
export const cancelPO = h(async (req, res) => {
  const po: any = await must(prisma.purchaseOrder.findUnique({ where: { id: String(req.params.id) } }), "Purchase order");
  const role = req.wh!.role;
  if (po.status === "DRAFT") {
    await prisma.purchaseOrder.update({ where: { id: po.id }, data: { status: "CANCELLED", cancelReason: String(req.body?.reason ?? "").trim() || null, cancelledBy: req.wh!.id, cancelledByName: req.wh!.name, cancelledAt: new Date() } });
    return res.json({ status: "success", data: { status: "APPLIED" } });
  }
  if (["CANCELLED", "CLOSED_SHORT", "RECEIVED"].includes(po.status)) throw new AppError("This order can no longer be cancelled", 400);
  if (role !== "ADMIN" && role !== "MANAGER") throw new AppError("Only a manager can ask to cancel an approved order, and only the owner can authorize it", 403);
  const reason = str(req.body?.reason, "A reason");
  res.json({ status: "success", data: await svc.submitAction("PO_CANCEL", { poId: po.id, reason }, actor(req)) });
});

// ── receiving: one GRN per physical delivery ─────────────────────────────────
const grnLines = (lines: any[]) => (lines ?? []).map((l) => ({ itemIndex: Number(l.itemIndex), pieces: Number(l.pieces), batchNo: String(l.batchNo ?? "").trim(), expiryDate: l.expiryDate ?? null, binId: l.binId ?? null }));

export const receivePO = h(async (req, res) => {
  const po: any = await must(prisma.purchaseOrder.findUnique({ where: { id: String(req.params.id) } }), "Purchase order");
  const { locationId, attachmentIds } = req.body ?? {};
  const lines = grnLines(req.body?.lines);
  const deliveryRef = normRef(req.body?.deliveryRef) || null;
  const requestKey = req.body?.requestKey ? String(req.body.requestKey).slice(0, 80) : null;
  if (!["APPROVED", "PARTIALLY_RECEIVED"].includes(po.status)) throw new AppError(["CANCELLED", "CLOSED_SHORT"].includes(po.status) ? "This purchase order was cancelled and cannot receive stock" : "Only an approved purchase order can be received", 400);
  if (!locationId) throw new AppError("Choose the receiving location", 400);
  await assertLocation(req, String(locationId));
  const grns: any[] = await prisma.warehouseGrn.findMany({ where: { poId: po.id } });
  // A double-click or retry of the same form returns the delivery already recorded.
  if (requestKey) { const same = grns.find((g) => g.requestKey === requestKey && g.createdBy === req.wh!.id); if (same) return res.json({ status: "success", data: { status: same.status, grnId: same.id, grnNo: same.grnNo, duplicate: true } }); }
  const dup = duplicateDelivery(grns, po.id, deliveryRef);
  if (dup) throw new AppError(`Delivery note ${deliveryRef} was already recorded for this order (${dup.grnNo})`, 409);
  try { assertWithinAvailable(po, lines, pendingPieces(grns, po.id)); } catch (e: any) { throw new AppError(e.message, 400); }
  const loc: any = await must(prisma.warehouseLocation.findUnique({ where: { id: String(locationId) } }), "Receiving location");
  const settings: any = await svc.getSettings();
  const grn: any = await prisma.warehouseGrn.create({ data: { grnNo: svc.newNumber("GRN"), poId: po.id, poNumber: po.poNumber, locationId: loc.id, locationName: loc.name, deliveryRef, requestKey, status: "PENDING", lines, attachmentIds: attachmentIds ?? [], createdBy: req.wh!.id, createdByName: req.wh!.name, discrepancyPieces: 0 } });
  const payload = { poId: po.id, locationId: loc.id, lines, attachmentIds, grnId: grn.id, deliveryRef };
  if (req.wh!.role !== "ADMIN" && settings.requireVerification === true) {
    await log(req, "CREATE", "grn", grn.id, grn.grnNo, `Recorded delivery ${grn.grnNo} for ${po.poNumber} — awaiting manager's check`);
    res.locals.audited = true;
    return res.json({ status: "success", data: { status: "AWAITING_VERIFICATION", grnId: grn.id, grnNo: grn.grnNo } });
  }
  try {
    const out = await svc.submitAction("PO_RECEIVE", payload, actor(req));
    res.json({ status: "success", data: { ...out, grnId: grn.id, grnNo: grn.grnNo } });
  } catch (e) { await prisma.warehouseGrn.update({ where: { id: grn.id }, data: { status: "CANCELLED" } }).catch(() => {}); throw e; }
});

export const listGrns = h(async (req, res) => {
  const where: any = {};
  if (req.query.poId) where.poId = String(req.query.poId);
  if (req.query.status) where.status = String(req.query.status);
  res.json({ status: "success", data: await prisma.warehouseGrn.findMany({ where, orderBy: { createdAt: "desc" }, take: 300 }) });
});
export const getGrn = h(async (req, res) => { res.json({ status: "success", data: await must(prisma.warehouseGrn.findUnique({ where: { id: String(req.params.id) } }), "Delivery note") }); });

/** The manager's check: confirms (or corrects) what actually arrived. This is NOT the owner's authorization — that still follows. */
export const verifyGrn = h(async (req, res) => {
  const g: any = await must(prisma.warehouseGrn.findUnique({ where: { id: String(req.params.id) } }), "Delivery note");
  if (g.status !== "PENDING") throw new AppError("This delivery was already checked or closed", 400);
  if (g.createdBy === req.wh!.id && req.wh!.role !== "ADMIN") throw new AppError("Someone else must check a delivery you recorded", 403);
  await assertLocation(req, g.locationId);
  const recorded = g.lines as any[];
  const counts: number[] | undefined = Array.isArray(req.body?.counts) ? req.body.counts.map(Number) : undefined;
  if (counts && (counts.length !== recorded.length || counts.some((n) => !Number.isFinite(n) || n < 0))) throw new AppError("Give a count for every line", 400);
  const verified = counts ? recorded.map((l, i) => ({ ...l, pieces: counts[i] })).filter((l) => l.pieces > 0) : recorded;
  if (!verified.length) throw new AppError("Nothing was received — cancel the delivery note instead", 400);
  const diff = discrepancy(recorded, verified);
  const note = String(req.body?.note ?? "").trim();
  if (diff > 0 && note.length < 3) throw new AppError("The count differs from the delivery note — say why", 400);
  const claimed = await prisma.warehouseGrn.updateMany({ where: { id: g.id, status: "PENDING" }, data: { status: "VERIFIED", lines: verified, recordedLines: recorded, discrepancyPieces: diff, verifiedBy: req.wh!.id, verifiedByName: req.wh!.name } });
  if (claimed.count !== 1) throw new AppError("This delivery was just checked by someone else", 409);
  const creator: any = await prisma.user.findUnique({ where: { id: g.createdBy }, select: { role: true } });
  const asCreator = { id: g.createdBy, name: g.createdByName, role: creator?.role && creator.role !== "ADMIN" ? creator.role : "WAREHOUSE" };
  try {
    const out: any = await svc.submitAction("PO_RECEIVE", { poId: g.poId, locationId: g.locationId, lines: verified, attachmentIds: g.attachmentIds, grnId: g.id, deliveryRef: g.deliveryRef, verifyNote: note || undefined }, asCreator);
    if (out.approvalId) await prisma.warehouseApproval.update({ where: { id: out.approvalId }, data: { verifiedBy: req.wh!.id, verifiedByName: req.wh!.name, verifiedAt: new Date(), verifyNote: note || null } });
    await log(req, "VERIFY", "grn", g.id, g.grnNo, `Checked delivery ${g.grnNo}${diff ? ` — ${diff} pieces differ from the note` : ""}`);
    res.locals.audited = true;
    res.json({ status: "success", data: { ...out, grnId: g.id, discrepancyPieces: diff } });
  } catch (e) { await prisma.warehouseGrn.update({ where: { id: g.id }, data: { status: "PENDING", lines: recorded } }).catch(() => {}); throw e; }
});

export const cancelGrn = h(async (req, res) => {
  const g: any = await must(prisma.warehouseGrn.findUnique({ where: { id: String(req.params.id) } }), "Delivery note");
  if (g.status !== "PENDING") throw new AppError("Only a delivery that has not been checked yet can be cancelled", 400);
  if (g.createdBy !== req.wh!.id && !req.wh!.policy.canVerify) throw new AppError("You cannot cancel this delivery note", 403);
  await prisma.warehouseGrn.update({ where: { id: g.id }, data: { status: "CANCELLED" } });
  res.json({ status: "success" });
});

export const poOutstanding = h(async (req, res) => {
  const po: any = await must(prisma.purchaseOrder.findUnique({ where: { id: String(req.params.id) } }), "Purchase order");
  const grns: any[] = await prisma.warehouseGrn.findMany({ where: { poId: po.id } });
  res.json({ status: "success", data: outstanding(po, pendingPieces(grns, po.id)).map((r) => ({ ...r, name: po.items[r.itemIndex].name, sku: po.items[r.itemIndex].sku })) });
});

// ── reversal ─────────────────────────────────────────────────────────────────
export const reverseMovement = h(async (req, res) => {
  const reason = str(req.body?.reason, "A reason");
  res.json({ status: "success", data: await svc.submitAction("REVERSAL", { movementId: String(req.params.id), reason, attachmentIds: req.body?.attachmentIds }, actor(req)) });
});

// ── stocktake ────────────────────────────────────────────────────────────────
const stView = async (st: any, req: WhRequest) => {
  const lines: any[] = await prisma.warehouseStocktakeLine.findMany({ where: { stocktakeId: st.id } });
  const counting = st.status === "COUNTING";
  const hide = counting && st.blind !== false; // a blind count stays blind to everyone until it is handed in
  const ids = lines.map((l) => l.batchId).filter(Boolean);
  const live: Record<string, number> = ids.length ? Object.fromEntries((await prisma.warehouseBatch.findMany({ where: { id: { in: ids } } })).map((b: any) => [b.id, b.qty])) : {};
  const out = lines.map((l) => {
    if (hide) return redactForCounter({ id: l.id, productId: l.productId, sku: l.sku, productName: l.productName, batchNo: l.batchNo, binId: l.binId, shelf: l.shelf, line: l.line, countedQty: l.countedQty, explanation: l.explanation, unexpected: l.unexpected, photoIds: l.photoIds }, true);
    const v = lineVariance(l, l.batchId ? live[l.batchId] : undefined);
    return { ...l, liveQty: v.live, variance: v.variance, kind: v.kind, movedDuringCount: v.movedDuringCount, location: st.locationName };
  });
  return { ...st, lines: out, summary: hide ? undefined : summarize(lines, live), canSeeExpected: !hide };
};
const canCount = (st: any, req: WhRequest) => req.wh!.policy.canStocktake || (req.wh!.policy.canCount && (st.assignedTo ?? []).includes(req.wh!.id));

export const createStocktake = h(async (req, res) => {
  const b = req.body ?? {};
  const loc: any = await must(prisma.warehouseLocation.findUnique({ where: { id: String(b.locationId) } }), "Location");
  await assertLocation(req, loc.id);
  const shelves = shelvingOn(await svc.getSettings());
  let productIds: string[] = Array.isArray(b.productIds) ? b.productIds.map(String) : [];
  if (Array.isArray(b.categoryIds) && b.categoryIds.length) {
    const prods: any[] = await prisma.warehouseProduct.findMany({ where: { categoryId: { in: b.categoryIds.map(String) } }, select: { id: true } });
    productIds = [...new Set([...productIds, ...prods.map((p) => p.id)])];
    if (!productIds.length) throw new AppError("No products in those categories", 400);
  }
  const binIds: string[] = shelves && Array.isArray(b.binIds) ? b.binIds.map(String) : []; // shelf-level counts exist only when shelving is switched on
  const open: any[] = await prisma.warehouseStocktake.findMany({ where: { locationId: loc.id, status: "COUNTING" } });
  for (const o of open) {
    const overlap = (!o.productIds?.length || !productIds.length || o.productIds.some((p: string) => productIds.includes(p))) && (!o.binIds?.length || !binIds.length || o.binIds.some((x: string) => binIds.includes(x)));
    if (overlap) throw new AppError(`${o.number} is already counting this part of ${loc.name}`, 409);
  }
  const batches: any[] = await prisma.warehouseBatch.findMany({ where: { locationId: loc.id, qty: { gt: 0 } } });
  const toCount = linesToCount(batches, { locationId: loc.id, binIds, productIds });
  if (!toCount.length) throw new AppError("There is no stock in that scope to count", 400);
  const assigned: string[] = Array.isArray(b.assignedTo) ? b.assignedTo.map(String) : [];
  const users: any[] = assigned.length ? await prisma.user.findMany({ where: { id: { in: assigned } }, select: { id: true, name: true } }) : [];
  const st: any = await prisma.warehouseStocktake.create({ data: { number: svc.newNumber("STK"), status: "COUNTING", locationId: loc.id, locationName: loc.name, binIds, productIds, blind: b.blind !== false, assignedTo: users.map((u) => u.id), assignedToNames: users.map((u) => u.name), note: b.note ? String(b.note).slice(0, 300) : null, createdBy: req.wh!.id, createdByName: req.wh!.name, startedAt: new Date() } });
  for (const l of toCount) await prisma.warehouseStocktakeLine.create({ data: { stocktakeId: st.id, ...l, adjustment: "NONE", unexpected: false, photoIds: [] } });
  await log(req, "CREATE", "stocktake", st.id, st.number, `Started stocktake ${st.number} at ${loc.name} (${toCount.length} lines)`);
  res.locals.audited = true;
  res.json({ status: "success", data: { ...st, lineCount: toCount.length } });
});

export const listStocktakes = h(async (req, res) => {
  const allowed = await svc.allowedFor({ id: req.wh!.id, role: req.wh!.role });
  let rows: any[] = await prisma.warehouseStocktake.findMany({ orderBy: { startedAt: "desc" }, take: 200 });
  if (allowed) rows = rows.filter((s) => mayUse(allowed, s.locationId));
  if (!req.wh!.policy.canStocktake) rows = rows.filter((s) => (s.assignedTo ?? []).includes(req.wh!.id));
  res.json({ status: "success", data: rows });
});
export const getStocktake = h(async (req, res) => {
  const st: any = await must(prisma.warehouseStocktake.findUnique({ where: { id: String(req.params.id) } }), "Stocktake");
  if (!canCount(st, req)) throw new AppError("You are not assigned to this stocktake", 403);
  await assertLocation(req, st.locationId);
  res.json({ status: "success", data: await stView(st, req) });
});

export const countLine = h(async (req, res) => {
  const st: any = await must(prisma.warehouseStocktake.findUnique({ where: { id: String(req.params.id) } }), "Stocktake");
  if (!canCount(st, req)) throw new AppError("You are not assigned to this stocktake", 403);
  await assertLocation(req, st.locationId);
  if (st.status !== "COUNTING") throw new AppError("This stocktake is no longer being counted", 400);
  const line: any = await must(prisma.warehouseStocktakeLine.findUnique({ where: { id: String(req.params.lineId) } }), "Line");
  if (line.stocktakeId !== st.id) throw new NotFoundError("Line not found");
  const q = Number(req.body?.countedQty);
  if (!Number.isFinite(q) || q < 0) throw new AppError("Enter the quantity you counted (0 if none)", 400);
  const data: any = { countedQty: q, countedBy: req.wh!.id, countedByName: req.wh!.name, countedAt: new Date() };
  if (req.body?.explanation !== undefined) data.explanation = String(req.body.explanation).slice(0, 500);
  if (Array.isArray(req.body?.photoIds)) data.photoIds = req.body.photoIds.map(String);
  res.json({ status: "success", data: await prisma.warehouseStocktakeLine.update({ where: { id: line.id }, data }) });
});

/** Something found on the shelf that the books do not have. */
export const addUnexpected = h(async (req, res) => {
  const st: any = await must(prisma.warehouseStocktake.findUnique({ where: { id: String(req.params.id) } }), "Stocktake");
  if (!canCount(st, req)) throw new AppError("You are not assigned to this stocktake", 403);
  if (st.status !== "COUNTING") throw new AppError("This stocktake is no longer being counted", 400);
  const prod: any = await must(prisma.warehouseProduct.findUnique({ where: { id: String(req.body?.productId) } }), "Product");
  const q = Number(req.body?.countedQty);
  if (!Number.isFinite(q) || q <= 0) throw new AppError("Enter how many you found", 400);
  const line = await prisma.warehouseStocktakeLine.create({ data: { stocktakeId: st.id, batchId: null, productId: prod.id, sku: prod.sku, productName: prod.name, batchNo: String(req.body?.batchNo ?? "").trim(), locationId: st.locationId, binId: shelvingOn(await svc.getSettings()) ? req.body?.binId ?? null : null, expectedQty: 0, countedQty: q, countedBy: req.wh!.id, countedByName: req.wh!.name, countedAt: new Date(), unexpected: true, explanation: req.body?.explanation ? String(req.body.explanation).slice(0, 500) : null, photoIds: [], adjustment: "NONE" } });
  res.json({ status: "success", data: line });
});

export const submitStocktake = h(async (req, res) => {
  const st: any = await must(prisma.warehouseStocktake.findUnique({ where: { id: String(req.params.id) } }), "Stocktake");
  if (!canCount(st, req)) throw new AppError("You are not assigned to this stocktake", 403);
  if (st.status !== "COUNTING") throw new AppError("This stocktake was already handed in", 400);
  const lines: any[] = await prisma.warehouseStocktakeLine.findMany({ where: { stocktakeId: st.id } });
  const left = uncounted(lines);
  if (left) throw new AppError(`${left} line(s) still have no count — enter 0 for anything you could not find`, 400);
  const claimed = await prisma.warehouseStocktake.updateMany({ where: { id: st.id, status: "COUNTING" }, data: { status: "SUBMITTED", submittedAt: new Date(), submittedByName: req.wh!.name } });
  if (claimed.count !== 1) throw new AppError("This stocktake was already handed in", 409);
  await log(req, "SUBMIT", "stocktake", st.id, st.number, `Handed in stocktake ${st.number}`);
  res.locals.audited = true;
  res.json({ status: "success", data: await stView({ ...st, status: "SUBMITTED" }, req) });
});

export const explainLine = h(async (req, res) => {
  const st: any = await must(prisma.warehouseStocktake.findUnique({ where: { id: String(req.params.id) } }), "Stocktake");
  if (!["SUBMITTED"].includes(st.status)) throw new AppError("Explanations are added while the count is being reviewed", 400);
  const line: any = await must(prisma.warehouseStocktakeLine.findUnique({ where: { id: String(req.params.lineId) } }), "Line");
  const data: any = {};
  if (req.body?.explanation !== undefined) data.explanation = String(req.body.explanation).slice(0, 500);
  if (Array.isArray(req.body?.photoIds)) data.photoIds = req.body.photoIds.map(String);
  if (req.body?.recount !== undefined) { const q = Number(req.body.recount); if (!Number.isFinite(q) || q < 0) throw new AppError("Recount is invalid", 400); data.countedQty = q; data.countedBy = req.wh!.id; data.countedByName = req.wh!.name; data.countedAt = new Date(); }
  res.json({ status: "success", data: await prisma.warehouseStocktakeLine.update({ where: { id: line.id }, data }) });
});

/** Send the reviewed count to the owner. Nothing changes in stock until the owner approves. */
export const requestStocktakeApproval = h(async (req, res) => {
  const st: any = await must(prisma.warehouseStocktake.findUnique({ where: { id: String(req.params.id) } }), "Stocktake");
  if (st.status !== "SUBMITTED") throw new AppError("Only a handed-in stocktake can be sent for approval", 400);
  await assertLocation(req, st.locationId);
  const out: any = await svc.submitAction("STOCKTAKE_ADJUST", { stocktakeId: st.id }, actor(req));
  if (out.status === "PENDING_APPROVAL") await prisma.warehouseStocktake.update({ where: { id: st.id }, data: { status: "PENDING_APPROVAL", approvalId: out.approvalId, reviewedByName: req.wh!.name } });
  res.json({ status: "success", data: out });
});

export const cancelStocktake = h(async (req, res) => {
  const st: any = await must(prisma.warehouseStocktake.findUnique({ where: { id: String(req.params.id) } }), "Stocktake");
  if (!["COUNTING", "SUBMITTED"].includes(st.status)) throw new AppError("This stocktake can no longer be cancelled", 400);
  await prisma.warehouseStocktake.update({ where: { id: st.id }, data: { status: "CANCELLED" } });
  await log(req, "CANCEL", "stocktake", st.id, st.number, `Cancelled stocktake ${st.number}`);
  res.locals.audited = true;
  res.json({ status: "success" });
});

const csv = (rows: (string | number | null | undefined)[][]) => rows.map((r) => r.map((c) => `"${String(c ?? "").replace(/"/g, '""')}"`).join(",")).join("\n");
export const exportStocktake = h(async (req, res) => {
  const st: any = await must(prisma.warehouseStocktake.findUnique({ where: { id: String(req.params.id) } }), "Stocktake");
  if (st.status === "COUNTING") throw new AppError("Export is available once counting is handed in", 400);
  const v: any = await stView(st, req);
  const body = csv([["Product", "Batch", "Location", "System", "Physical", "Variance", "Explanation", "Status"], ...v.lines.map((l: any) => [l.productName, l.batchNo, st.locationName, l.liveQty, l.countedQty, l.variance, l.explanation, l.kind])]);
  res.setHeader("Content-Type", "text/csv"); res.setHeader("Content-Disposition", `attachment; filename="${st.number}.csv"`);
  res.send(body);
});

// ── location access (who may work where) ─────────────────────────────────────
export const accessUsers = h(async (_req, res) => {
  const users: any[] = await prisma.user.findMany({ select: { id: true, name: true, email: true, role: true, appAccess: true, warehouseLocationIds: true } });
  res.json({ status: "success", data: users.filter((u) => canEnterApp(u.role, u.appAccess, "WAREHOUSE")).map((u) => ({ id: u.id, name: u.name, email: u.email, role: u.role, locationIds: u.warehouseLocationIds ?? [] })) });
});
export const setUserLocations = h(async (req, res) => {
  const ids: string[] = Array.isArray(req.body?.locationIds) ? [...new Set(req.body.locationIds.map(String))] as string[] : [];
  if (ids.length) { const found: any[] = await prisma.warehouseLocation.findMany({ where: { id: { in: ids } } }); if (found.length !== ids.length) throw new AppError("One of those locations does not exist", 400); }
  const u: any = await must(prisma.user.findUnique({ where: { id: String(req.params.id) } }), "User");
  await prisma.user.update({ where: { id: u.id }, data: { warehouseLocationIds: ids } });
  await log(req, "UPDATE", "access", u.id, u.name, `Set warehouse locations for ${u.name}: ${ids.length ? `${ids.length} location(s)` : "none (all, if a manager)"}`);
  res.locals.audited = true;
  res.json({ status: "success" });
});

// ── owner reports ────────────────────────────────────────────────────────────
async function alertInputs(days: number) {
  const since = sinceDays(days);
  const [movements, approvals, grns, batches] = await Promise.all([
    prisma.warehouseMovement.findMany({ where: { createdAt: { gte: since } }, orderBy: { createdAt: "desc" }, take: 5000 }),
    prisma.warehouseApproval.findMany({ where: { createdAt: { gte: since } }, take: 2000 }),
    prisma.warehouseGrn.findMany({ where: { createdAt: { gte: since } }, take: 1000 }),
    prisma.warehouseBatch.findMany({ select: { id: true, costNgn: true }, take: 10000 }),
  ]);
  return { movements: movements as any[], approvals: approvals as any[], grns: grns as any[], costByBatch: Object.fromEntries((batches as any[]).map((b) => [b.id, b.costNgn])) };
}
export const alerts = h(async (req, res) => {
  const st: any = await svc.getSettings();
  const inp = await alertInputs(Number(req.query.days) || alertConfig(st.alertConfig).windowDays);
  res.json({ status: "success", data: buildAlerts(inp, st.alertConfig) });
});
export const employees = h(async (req, res) => {
  const st: any = await svc.getSettings();
  const inp = await alertInputs(Number(req.query.days) || 30);
  res.json({ status: "success", data: employeeActivity(inp.movements, inp.approvals, new Date(), { ...(st.alertConfig ?? {}), windowDays: Number(req.query.days) || 30 }) });
});

/** Stock lost to damage, expiry, stocktake shortages and corrections — by type, product, place and person. */
export const lossReport = h(async (req, res) => {
  const days = Number(req.query.days) || 30;
  const inp = await alertInputs(days);
  const lossy = inp.movements.filter((m) => ((ADJUSTMENT_TYPES as readonly string[]).includes(m.type) || m.type === "REVERSAL") && m.qty < 0);
  const value = (m: any) => -m.qty * (m.batchId ? inp.costByBatch[m.batchId] ?? 0 : 0);
  const group = (key: (m: any) => string, label: (m: any) => string) => {
    const mp = new Map<string, any>();
    for (const m of lossy) { const k = key(m); const r = mp.get(k) ?? { key: k, label: label(m), pieces: 0, valueNgn: 0, count: 0 }; r.pieces += -m.qty; r.valueNgn += value(m); r.count++; mp.set(k, r); }
    return [...mp.values()].sort((a, b) => b.valueNgn - a.valueNgn || b.pieces - a.pieces);
  };
  const gains = inp.movements.filter((m) => m.type === "STOCKTAKE_VARIANCE" && m.qty > 0).reduce((s, m) => s + m.qty, 0);
  res.json({ status: "success", data: {
    days, totalPieces: lossy.reduce((s, m) => s + -m.qty, 0), totalValueNgn: Math.round(lossy.reduce((s, m) => s + value(m), 0)), foundPieces: gains,
    byType: group((m) => m.type, (m) => m.type.replace(/_/g, " ")), byProduct: group((m) => m.productId, (m) => m.productName).slice(0, 25),
    byLocation: group((m) => m.fromName ?? "—", (m) => m.fromName ?? "—"), byPerson: group((m) => m.performedBy, (m) => m.performedByName),
    recent: lossy.slice(0, 50).map((m) => ({ id: m.id, movementNo: m.movementNo, type: m.type, product: m.productName, qty: m.qty, by: m.performedByName, approvedBy: m.approvedByName, note: m.note, at: m.createdAt, valueNgn: Math.round(value(m)) })),
  } });
});

/** Warehouse books vs the store's. Read-only: it never changes a quantity. */
export const reconciliation = h(async (req, res) => {
  const [products, batches, movements, invoices, logs] = await Promise.all([
    prisma.product.findMany({ where: { warehouseProductId: { not: null } }, select: { id: true, sku: true, name: true, stockQuantity: true, warehouseProductId: true }, take: 20000 }),
    prisma.warehouseBatch.findMany({ take: 20000 }), prisma.warehouseMovement.findMany({ take: 50000 }),
    prisma.warehouseInvoice.findMany({ where: { status: { in: LEFT_STATUSES } }, take: 5000 }),
    prisma.inventoryLog.findMany({ take: 50000, orderBy: { createdAt: "asc" } }),
  ]);
  const touched = new Set([...(batches as any[]).map((b) => b.productId), ...(movements as any[]).map((m) => m.productId), ...(invoices as any[]).flatMap((i) => i.items.map((x: any) => x.productId))]);
  // Only store products created from a warehouse item can be compared; they are shown under the warehouse item's id.
  const asWarehouse = new Map<string, string>((products as any[]).map((p) => [p.id, p.warehouseProductId]));
  const rep = reconcile({ products: (products as any[]).map((p) => ({ ...p, id: p.warehouseProductId })).filter((p) => touched.has(p.id)), batches: batches as any, movements: movements as any, invoices: (invoices as any[]).map((i) => ({ id: i.id, invoiceNo: i.invoiceNo, status: i.status, lifecycle: i.lifecycle ?? null, toType: i.toType, items: i.items })), logs: (logs as any[]).filter((l) => asWarehouse.has(l.productId)).map((l) => ({ ...l, productId: asWarehouse.get(l.productId) })) as any });
  res.json({ status: "success", data: { ...rep, rows: rep.rows.filter((r) => r.issues.length || req.query.all === "1"), generatedAt: new Date() } });
});

/** One call for the owner's control panel: what needs attention, with ids to drill into. */
export const controlDashboard = h(async (_req, res) => {
  const st: any = await svc.getSettings();
  const since = sinceDays(30);
  const [open, stocktakes, grns, invoices, movements, locs, batches] = await Promise.all([
    prisma.warehouseApproval.findMany({ where: { status: { in: ["PENDING", "FAILED", "PROCESSING"] } }, orderBy: { createdAt: "desc" }, take: 50 }),
    prisma.warehouseStocktake.findMany({ orderBy: { startedAt: "desc" }, take: 20 }),
    prisma.warehouseGrn.findMany({ where: { status: { in: ["PENDING", "VERIFIED"] } }, take: 50 }),
    prisma.warehouseInvoice.findMany({ where: { status: "PENDING_APPROVAL" }, take: 50 }),
    prisma.warehouseMovement.findMany({ where: { createdAt: { gte: since } }, orderBy: { createdAt: "desc" }, take: 3000 }),
    prisma.warehouseLocation.findMany({ where: { isActive: true } }), prisma.warehouseBatch.findMany({ where: { qty: { gt: 0 } }, take: 20000 }),
  ]);
  const mv = movements as any[]; const bt = batches as any[];
  const byLocation = (locs as any[]).map((l) => ({ id: l.id, name: l.name, pieces: bt.filter((b) => b.locationId === l.id).reduce((s, b) => s + b.qty, 0), batches: bt.filter((b) => b.locationId === l.id).length }));
  const inp = { movements: mv, approvals: open as any[], grns: [] as any[], costByBatch: Object.fromEntries(bt.map((b) => [b.id, b.costNgn])) };
  res.json({ status: "success", data: {
    pendingApprovals: (open as any[]).map((a) => ({ id: a.id, action: a.action, summary: a.summary, requestedByName: a.requestedByName, status: a.status, createdAt: a.createdAt, verifiedByName: a.verifiedByName ?? null })),
    byLocation, totalPieces: bt.reduce((s, b) => s + b.qty, 0),
    pendingReceipts: (grns as any[]).map((g) => ({ id: g.id, grnNo: g.grnNo, poNumber: g.poNumber, status: g.status, locationName: g.locationName })),
    pendingDispatches: (invoices as any[]).map((i) => ({ id: i.id, invoiceNo: i.invoiceNo, toName: i.toName, totalNgn: i.totalNgn })),
    stocktakes: (stocktakes as any[]).map((s) => ({ id: s.id, number: s.number, status: s.status, locationName: s.locationName, startedAt: s.startedAt })),
    writeoffs: { damagePieces: mv.filter((m) => m.type === "DAMAGE_WRITEOFF").reduce((s, m) => s + -m.qty, 0), expiryPieces: mv.filter((m) => m.type === "EXPIRY_WRITEOFF").reduce((s, m) => s + -m.qty, 0), stocktakeShortPieces: mv.filter((m) => m.type === "STOCKTAKE_VARIANCE" && m.qty < 0).reduce((s, m) => s + -m.qty, 0) },
    recentMovements: mv.slice(0, 15).map((m) => ({ id: m.id, movementNo: m.movementNo, type: m.type, product: m.productName, qty: m.qty, by: m.performedByName, at: m.createdAt })),
    employees: employeeActivity(mv, open as any[], new Date(), st.alertConfig).slice(0, 8),
    alerts: buildAlerts(inp, st.alertConfig).slice(0, 12),
  } });
});
