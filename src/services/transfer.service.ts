// backend/src/services/transfer.service.ts
// Warehouse → restaurant transfers, the two halves and nothing in between:
//   dispatchTransfer()  — the WAREHOUSE records that the goods physically left (its own batches and movements change).
//   receiveTransfer()   — the RESTAURANT counts in what physically arrived (its own stock and movements change).
// Neither function reads or changes the other side's quantities. The invoice is the only thing both look at.
import prisma from "../config/database";
import { AppError } from "../utils/appError";
import { RuleError } from "../lib/restaurantLogic";
import { planDispatch, planReceipt, closedWhen, checkResolution, isTransfer } from "../lib/transfers";
import { planStoreInvoice } from "../lib/warehouseEngine";
import { r2, r3 } from "../lib/restaurantUnits";
import { assertLocationAccess, movementData, newNumber } from "./warehouse.service";
import { runWithRetry } from "../lib/stockSafety";
import { recordActivity } from "./warehouseActivity.service";
import { applyMovement, inTx, StockConflict, Actor } from "./restaurantStock.service";

const asApp = <T,>(fn: () => T): T => { try { return fn(); } catch (e: any) { throw e instanceof RuleError ? new AppError(e.message, e.status) : e; } };

// ── warehouse side ──────────────────────────────────────────────────────────
export async function dispatchTransfer(invoiceId: string, body: { lines?: { index: number; pieces: number }[]; note?: string; attachmentIds?: string[] }, actor: Actor) {
  const inv: any = await prisma.warehouseInvoice.findUnique({ where: { id: invoiceId } });
  if (!inv) throw new AppError("Invoice not found", 404);
  await assertLocationAccess("STORE_INVOICE", { invoiceId: inv.id }, actor);
  const plan = asApp(() => planDispatch(inv, body.lines, body.note));
  let stock: ReturnType<typeof planStoreInvoice> | null = null;
  if (!plan.legacy) {
    const ids = [...new Set(plan.lines.filter((l) => l.pieces > 0).map((l) => l.productId))];
    const batches = await prisma.warehouseBatch.findMany({ where: { locationId: inv.fromLocationId, productId: { in: ids } } });
    stock = asApp(() => planStoreInvoice({ id: inv.id, invoiceNo: inv.invoiceNo, fromLocationId: inv.fromLocationId, fromName: inv.fromName, toName: inv.toName, items: plan.lines.filter((l) => l.pieces > 0).map((l) => ({ productId: l.productId, sku: l.sku, name: l.name, pieces: l.pieces })) }, batches as any));
  }
  const now = new Date();
  // who prepared it and who approved it travel with every warehouse movement this dispatch makes
  const who = { ...actor, approvalId: inv.approvalId ?? undefined, requestedBy: inv.createdBy, requestedByName: inv.createdByName, approvedBy: inv.approvedBy ?? undefined, approvedByName: inv.approvedByName ?? undefined, evidenceIds: body.attachmentIds ?? [] };
  await runWithRetry(() => (prisma as any).$transaction(async (tx: any) => {
    // claim first: only one dispatch can ever win
    const claim = await tx.warehouseInvoice.updateMany({ where: { id: inv.id, status: "APPROVED", dispatchedAt: null }, data: { status: "DISPATCHED", lifecycle: "TRANSFER", dispatchedAt: now, dispatchedBy: actor.id, dispatchedByName: actor.name, dispatchNote: (body.note ?? "").trim() || null, dispatchEvidenceIds: body.attachmentIds ?? [], dispatchedItems: plan.lines } });
    if (!claim.count) throw new AppError("This transfer was already dispatched", 409);
    if (stock) {
      for (const d of stock.deductions) {
        const b = await tx.warehouseBatch.findUnique({ where: { id: d.batchId } });
        if (!b || b.qty + 1e-9 < d.qty) throw new AppError("Stock changed while dispatching. Please retry.", 409);
        await tx.warehouseBatch.update({ where: { id: b.id }, data: { qty: b.qty - d.qty, status: b.qty - d.qty <= 1e-9 ? "DEPLETED" : b.status } });
      }
      for (const m of stock.movements) await tx.warehouseMovement.create({ data: movementData({ ...m, note: `Dispatch ${inv.invoiceNo}` }, who as any) });
    }
  }));
  void recordActivity({ userId: actor.id, userName: actor.name, userRole: actor.role, action: "DISPATCH", entity: "invoice", entityId: inv.id, label: inv.invoiceNo, summary: `Dispatched ${inv.invoiceNo} to ${inv.toName}${plan.short ? " (some lines sent short)" : ""}${plan.legacy ? " (stock had already been deducted at approval)" : ""}` } as any);
  return prisma.warehouseInvoice.findUnique({ where: { id: inv.id } });
}

// ── restaurant side ─────────────────────────────────────────────────────────
const receiptNo = (now = new Date()) => newNumber("RR");
export interface ReceiveBody { lines?: any[]; isFinal?: boolean; note?: string; idempotencyKey?: string }

export async function receiveTransfer(transferId: string, body: ReceiveBody, actor: Actor) {
  const key = typeof body.idempotencyKey === "string" && body.idempotencyKey.length >= 8 ? body.idempotencyKey.slice(0, 80) : null;
  try { return await inTx(async (db) => {
    if (key) {
      const old = await db.restaurantReceipt.findFirst({ where: { transferId, idempotencyKey: key } });
      if (old) return { receipt: old, discrepancies: await db.restaurantDiscrepancy.findMany({ where: { receiptId: old.id } }), status: (await db.warehouseInvoice.findUnique({ where: { id: transferId } }))?.status, replay: true };
    }
    const inv: any = await db.warehouseInvoice.findUnique({ where: { id: transferId } });
    const set: any = await db.restaurantSetting.findUnique({ where: { key: "main" } });
    if (!inv || inv.toType !== "RESTAURANT" || (set?.warehouseOutletId && String(inv.outletId) !== String(set.warehouseOutletId))) throw new RuleError("Transfer not found", 404);
    if (!isTransfer(inv)) throw new RuleError("This invoice was approved before receiving existed and has no dispatch record", 409);
    const prior = (await db.restaurantReceipt.findMany({ where: { transferId } })).flatMap((r: any) => (r.lines ?? []).map((l: any) => ({ lineIndex: l.lineIndex, good: l.good, damaged: l.damaged })));
    const plan = planReceipt(inv.dispatchedItems ?? [], prior, body.lines ?? [], !!body.isFinal, inv.status);

    // which of the restaurant's own stock items each line goes into (its own copy of the product; the warehouse id is only a hint)
    const targets = new Map<number, any>();
    for (const l of plan.stockLines) {
      let item: any = null;
      if (l.stockItemId) item = await db.restaurantStockItem.findUnique({ where: { id: l.stockItemId } });
      else item = (await db.restaurantStockItem.findMany({ where: { warehouseProductId: l.productId } })).find((x: any) => x.isActive !== false) ?? null;
      if (!item || item.isActive === false) throw new RuleError(`${l.name}: choose which restaurant stock item this goes into (or add it to the stock list first)`);
      targets.set(l.lineIndex, item);
    }

    // claim the transfer: a second receipt landing at the same moment loses here and re-reads the new state
    const claim = await db.warehouseInvoice.updateMany({ where: { id: inv.id, status: inv.status, receiptCount: inv.receiptCount ?? null }, data: { receiptCount: (inv.receiptCount ?? 0) + 1 } });
    if (!claim.count) throw new StockConflict();

    const no = receiptNo();
    const receipt: any = await db.restaurantReceipt.create({ data: { receiptNo: no, transferId: inv.id, transferRef: inv.invoiceNo, lines: plan.lines, isFinal: !!body.isFinal, note: (body.note ?? "").trim().slice(0, 300) || null, receivedBy: actor.id, receivedByName: actor.name, idempotencyKey: key } });
    const stamped: any[] = plan.lines.map((l) => ({ ...l, stockItemId: targets.get(l.lineIndex)?.id ?? l.stockItemId, stockQty: 0, movementId: null }));
    for (const l of plan.stockLines) {
      const item = targets.get(l.lineIndex); const per = item.unitsPerPiece > 0 ? item.unitsPerPiece : 1;
      const qty = r3(l.good * per);
      const r = await applyMovement(db, { itemId: item.id, input: { type: "RECEIPT", qty, reason: `Delivery ${inv.invoiceNo} (${no})` }, actor, ref: { type: "TRANSFER", id: inv.id, no: inv.invoiceNo }, idempotencyKey: `receipt:${receipt.id}:${l.lineIndex}`, receiptCost: l.unitPrice > 0 ? r2(l.unitPrice / per * 1e4) / 1e4 : null });
      const s = stamped.find((x) => x.lineIndex === l.lineIndex); s.stockQty = qty; s.movementId = String(r.movement.id);
    }
    await db.restaurantReceipt.update({ where: { id: receipt.id }, data: { lines: stamped } });
    const made: any[] = [];
    for (const d of plan.discrepancies) made.push(await db.restaurantDiscrepancy.create({ data: { receiptId: receipt.id, transferId: inv.id, transferRef: inv.invoiceNo, lineIndex: d.lineIndex, itemName: d.itemName, type: d.type, qty: d.qty, unit: d.unit, value: d.value, reason: d.reason, evidenceUrls: d.evidenceUrls, reportedBy: actor.id, reportedByName: actor.name } }));
    const open = await db.restaurantDiscrepancy.count({ where: { transferId: inv.id, status: "OPEN" } });
    const status = closedWhen(plan.newStatus, open) ? "CLOSED" : plan.newStatus;
    await db.warehouseInvoice.update({ where: { id: inv.id }, data: { status, receivedAt: new Date(), ...(status === "CLOSED" ? { closedAt: new Date(), closedByName: "Closed automatically: received with nothing outstanding" } : {}) } });
    return { receipt: { ...receipt, lines: stamped }, discrepancies: made, status, replay: false };
  }); } catch (e: any) { throw e instanceof RuleError ? new AppError(e.message, e.status) : e; }
}

/** Settle a discrepancy (the owner, from either app). When the last one is settled on a received transfer, the transfer closes. */
export async function resolveDiscrepancy(id: string, resolution: unknown, note: unknown, actor: Actor) {
  const r = asApp(() => checkResolution(resolution, note));
  return inTx(async (db) => {
    const d: any = await db.restaurantDiscrepancy.findUnique({ where: { id } });
    if (!d) throw new AppError("Discrepancy not found", 404);
    const claim = await db.restaurantDiscrepancy.updateMany({ where: { id, status: "OPEN" }, data: { status: "RESOLVED", resolution: r.resolution, resolutionNote: r.note, resolvedBy: actor.id, resolvedByName: actor.name, resolvedAt: new Date() } });
    if (!claim.count) throw new AppError("This discrepancy was already settled", 409);
    const open = await db.restaurantDiscrepancy.count({ where: { transferId: d.transferId, status: "OPEN" } });
    const inv: any = await db.warehouseInvoice.findUnique({ where: { id: d.transferId } });
    if (inv && closedWhen(inv.status, open)) await db.warehouseInvoice.update({ where: { id: inv.id }, data: { status: "CLOSED", closedAt: new Date(), closedByName: actor.name } });
    return db.restaurantDiscrepancy.findUnique({ where: { id } });
  });
}
