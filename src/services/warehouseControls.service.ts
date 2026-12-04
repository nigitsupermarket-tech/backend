// backend/src/services/warehouseControls.service.ts
// The three approval-gated controls added to the warehouse: closing a purchase order, booking the result of a
// stocktake, and reversing a ledger movement. Each one validates now (prepare) and writes in one transaction (apply).
import prisma from "../config/database";
import { AppError, NotFoundError } from "../utils/appError";
import { runWithRetry } from "../lib/stockSafety";
import { planReversal } from "../lib/ledger";
import { adjustmentsFor, missingExplanations } from "../lib/stocktake";
import { movementData, type Plan, type Actor } from "./warehouse.service";

const r6 = (n: number) => Math.round(n * 1e6) / 1e6;

export async function prepareControl(action: "PO_CANCEL" | "STOCKTAKE_ADJUST" | "REVERSAL", p: any): Promise<Plan> {
  if (action === "PO_CANCEL") return prepareCancel(p);
  if (action === "STOCKTAKE_ADJUST") return prepareStocktake(p);
  return prepareReversal(p);
}

// ── Purchase order cancellation / closing short ──────────────────────────────
async function prepareCancel(p: any): Promise<Plan> {
  const po: any = await prisma.purchaseOrder.findUnique({ where: { id: p.poId } });
  if (!po) throw new NotFoundError("Purchase order not found");
  if (["CANCELLED", "CLOSED_SHORT", "RECEIVED"].includes(po.status)) throw new AppError(`This purchase order is already ${po.status.replace(/_/g, " ").toLowerCase()}`, 400);
  if (!p.reason || String(p.reason).trim().length < 5) throw new AppError("A reason is required to cancel a purchase order", 400);
  const received = po.items.reduce((s: number, i: any) => s + (i.receivedPieces ?? 0), 0);
  const ordered = po.items.reduce((s: number, i: any) => s + i.unitQty * i.piecesPerUnit, 0);
  const next = received > 0 ? "CLOSED_SHORT" : "CANCELLED";
  return {
    summary: `${received > 0 ? "Close short" : "Cancel"} purchase order ${po.poNumber} — ${String(p.reason).trim()}`,
    details: {
      title: `${received > 0 ? "Close short" : "Cancel"} ${po.poNumber}`,
      facts: [["Supplier", po.supplierName], ["Status now", po.status.replace(/_/g, " ")], ["Ordered", `${ordered} pieces`], ["Already received", `${received} pieces`], ["Will become", next === "CLOSED_SHORT" ? "Closed short — what was received stays in stock, the rest is cancelled" : "Cancelled — nothing was received"], ["Reason", String(p.reason).trim()]],
    },
    apply: async (actor: Actor) => {
      await runWithRetry(() => prisma.$transaction(async (tx: any) => {
        const fresh = await tx.purchaseOrder.findUnique({ where: { id: po.id } });
        if (!fresh || ["CANCELLED", "CLOSED_SHORT", "RECEIVED"].includes(fresh.status)) throw new AppError("This purchase order was already closed", 409);
        const got = fresh.items.reduce((s: number, i: any) => s + (i.receivedPieces ?? 0), 0);
        await tx.purchaseOrder.update({ where: { id: po.id }, data: { status: got > 0 ? "CLOSED_SHORT" : "CANCELLED", cancelReason: String(p.reason).trim(), cancelledBy: actor.requestedBy ?? actor.id, cancelledByName: actor.requestedByName ?? actor.name, cancelledAt: new Date() } });
        // Deliveries recorded but not booked can never be received now.
        const grns = (await tx.warehouseGrn.findMany({ where: { poId: po.id } })) as any[];
        for (const g of grns) if (["PENDING", "VERIFIED"].includes(g.status)) await tx.warehouseGrn.update({ where: { id: g.id }, data: { status: "CANCELLED" } });
        // Any receiving request still waiting for this order is now stale.
        const open = (await tx.warehouseApproval.findMany({ where: { action: "PO_RECEIVE", status: "PENDING" } })) as any[];
        for (const a of open) if ((a.payload as any)?.poId === po.id) await tx.warehouseApproval.update({ where: { id: a.id }, data: { status: "REJECTED", reviewNote: "Purchase order was cancelled", reviewedAt: new Date() } });
      }));
    },
  };
}

// ── Stocktake → adjustment movements ─────────────────────────────────────────
async function prepareStocktake(p: any): Promise<Plan> {
  const st: any = await prisma.warehouseStocktake.findUnique({ where: { id: p.stocktakeId } });
  if (!st) throw new NotFoundError("Stocktake not found");
  if (!["SUBMITTED", "PENDING_APPROVAL"].includes(st.status)) throw new AppError("This stocktake is not waiting for approval", 400);
  const lines: any[] = await prisma.warehouseStocktakeLine.findMany({ where: { stocktakeId: st.id } });
  const batchIds = lines.map((l) => l.batchId).filter(Boolean);
  const batches: any[] = batchIds.length ? await prisma.warehouseBatch.findMany({ where: { id: { in: batchIds } } }) : [];
  const live: Record<string, number> = Object.fromEntries(batches.map((b) => [b.id, b.qty]));
  const rows = adjustmentsFor(lines.map((l) => ({ ...l, id: l.id })), live);
  const bad = missingExplanations(rows);
  if (bad.length) throw new AppError(`Every variance needs an explanation — missing for ${bad.slice(0, 3).map((b) => b.productName).join(", ")}${bad.length > 3 ? ` and ${bad.length - 3} more` : ""}`, 400);
  const uncounted = lines.filter((l) => l.countedQty == null).length;
  if (uncounted) throw new AppError(`${uncounted} line(s) were never counted`, 400);
  const net = r6(rows.reduce((s, x) => s + x.delta, 0));
  return {
    summary: `Stocktake ${st.number} at ${st.locationName}: ${rows.length} variance(s), net ${net > 0 ? "+" : ""}${net} pieces`,
    details: {
      title: `Stocktake ${st.number}`,
      facts: [["Location", st.locationName], ["Counted lines", String(lines.length)], ["Variances", String(rows.length)], ["Net change", `${net > 0 ? "+" : ""}${net} pieces`], ["Submitted by", st.submittedByName ?? "—"]],
      lines: rows.map((x) => ({ product: x.productName, sku: x.sku, batch: x.batchNo, variance: x.delta, kind: x.kind, explanation: x.explanation })),
    },
    apply: async (actor: Actor) => {
      await runWithRetry(() => prisma.$transaction(async (tx: any) => {
        for (const row of rows) {
          const key = `stk:${st.id}:${row.lineId}`;
          if ((await tx.warehouseMovement.count({ where: { idempotencyKey: key } })) > 0) continue; // already booked by an earlier attempt
          const line = lines.find((l) => l.id === row.lineId)!;
          let batchId = row.batchId; let before = 0; let after: number;
          if (batchId) {
            const fresh = await tx.warehouseBatch.findUnique({ where: { id: batchId } });
            if (!fresh) throw new AppError(`Batch ${row.batchNo} no longer exists`, 409);
            before = fresh.qty; after = line.countedQty; // the counted figure becomes the balance
            await tx.warehouseBatch.update({ where: { id: batchId }, data: { qty: after, status: after <= 1e-9 ? "DEPLETED" : "ACTIVE" } });
          } else {
            // Found on the shelf but not on the books: record it as a new batch with the counted quantity.
            after = line.countedQty;
            const made = await tx.warehouseBatch.create({ data: { productId: line.productId, sku: line.sku, productName: line.productName, locationId: line.locationId, locationName: st.locationName, batchNo: line.batchNo || `STK-${st.number}`, qty: after, costNgn: 0, poNumber: st.number, refKey: key, ...(line.binId ? { binId: line.binId, shelf: line.shelf, line: line.line } : {}) } });
            batchId = made.id;
          }
          const mv = await tx.warehouseMovement.create({ data: movementData({ type: "STOCKTAKE_VARIANCE", productId: row.productId, sku: row.sku, productName: row.productName, batchId, batchNo: row.batchNo ?? undefined, fromName: row.delta < 0 ? st.locationName : `Stocktake ${st.number}`, toName: row.delta > 0 ? st.locationName : `Stocktake ${st.number}`, qty: r6(after - before), refType: "STOCKTAKE", refId: st.id, note: row.explanation ?? undefined, qtyBefore: before, qtyAfter: after, fromLocationId: st.locationId, toLocationId: st.locationId, idempotencyKey: key } as any, { ...actor, evidenceIds: line.photoIds ?? [] }) });
          await tx.warehouseStocktakeLine.update({ where: { id: line.id }, data: { adjustment: "APPLIED", adjustedBy: actor.id, movementId: mv.id } });
        }
        await tx.warehouseStocktake.update({ where: { id: st.id }, data: { status: "COMPLETED", completedAt: new Date(), approvalId: actor.approvalId ?? null, reviewedByName: actor.name } });
      }));
    },
  };
}

// ── Reversal of a ledger movement ────────────────────────────────────────────
async function prepareReversal(p: any): Promise<Plan> {
  const m: any = await prisma.warehouseMovement.findUnique({ where: { id: p.movementId } });
  if (!m) throw new NotFoundError("Movement not found");
  const prior: any = await prisma.warehouseMovement.findFirst({ where: { reversalOf: m.id } });
  const batch: any = m.batchId ? await prisma.warehouseBatch.findUnique({ where: { id: m.batchId } }) : null;
  let plan: ReturnType<typeof planReversal>;
  try { plan = planReversal(m, prior ?? undefined, batch, String(p.reason ?? "")); } catch (e: any) { throw new AppError(e.message, 400); }
  return {
    summary: `Reverse ${m.movementNo}: ${m.qty > 0 ? "-" : "+"}${Math.abs(m.qty)} × ${m.productName} — ${String(p.reason).trim()}`,
    details: { title: `Reversal of ${m.movementNo}`, facts: [["Original movement", `${m.movementNo} (${m.type.replace(/_/g, " ")})`], ["Product", `${m.productName} (${m.sku})`], ["Original change", `${m.qty > 0 ? "+" : ""}${m.qty}`], ["This reversal", `${plan.delta > 0 ? "+" : ""}${plan.delta}`], ["Batch balance", `${batch.qty} → ${batch.qty + plan.delta}`], ["Reason", String(p.reason).trim()]] },
    apply: async (actor: Actor) => {
      await runWithRetry(() => prisma.$transaction(async (tx: any) => {
        if (await tx.warehouseMovement.findFirst({ where: { reversalOf: m.id } })) throw new AppError("This movement was already reversed", 409);
        const fresh = await tx.warehouseBatch.findUnique({ where: { id: m.batchId } });
        if (!fresh || fresh.qty + plan.delta < -1e-9) throw new AppError("Stock changed — not enough left to reverse this", 409);
        const after = r6(fresh.qty + plan.delta);
        await tx.warehouseBatch.update({ where: { id: fresh.id }, data: { qty: after, status: after <= 1e-9 ? "DEPLETED" : "ACTIVE" } });
        await tx.warehouseMovement.create({ data: movementData({ type: "REVERSAL", productId: m.productId, sku: m.sku, productName: m.productName, batchId: fresh.id, batchNo: fresh.batchNo, fromName: fresh.locationName, toName: fresh.locationName, qty: plan.delta, refType: "MOVEMENT", refId: m.id, note: plan.note, qtyBefore: fresh.qty, qtyAfter: after, reversalOf: m.id, fromLocationId: fresh.locationId, toLocationId: fresh.locationId } as any, actor) });
      }));
    },
  };
}
