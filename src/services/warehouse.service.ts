// backend/src/services/warehouse.service.ts
//
// DB layer for warehouse actions. The rules live in lib/warehouseEngine.ts
// (pure, unit-tested); this file loads state, calls a planner, and applies the
// resulting plan in one transaction.
//
// Every stock-affecting action goes through submitAction():
//   • ADMIN            → applied immediately.
//   • everyone else    → validated now, queued as a WarehouseApproval, applied
//                        when an admin approves (dashboard OR email link).
import prisma from "../config/database";
import { AppError, NotFoundError } from "../utils/appError";
import { runWithRetry } from "../lib/stockSafety";
import { sendWarehouseApprovalEmail } from "./email.service";
import { needsApproval, WarehouseAction } from "../lib/warehousePolicy";
import { missingUploads } from "../lib/uploadRules";
import {
  planPoReceipt, planStoreInvoice, planTransfer, planAdjustment, MovementPlan,
} from "../lib/warehouseEngine";
import { prepareExtra } from "./warehouseExtras.service";
import { prepareControl } from "./warehouseControls.service";
import { prepareDelete } from "./warehouseRecords.service";
import { recordActivity } from "./warehouseActivity.service";
import { shelvingOn } from "../lib/shelving";
import { canEnterApp } from "../lib/appAccess";
import { claimable, STALE_PROCESSING_MS, selfDecisionBlocked } from "../lib/approvalState";
import { pendingPieces, assertWithinAvailable } from "../lib/grn";
import { isAdjustmentType, evidenceRule, reasonOk, planReversal, WRITEOFF_TYPES } from "../lib/ledger";
import { allowedLocations, mayUse, LOCATION_DENIED } from "../lib/locationAccess";

export type Actor = {
  id: string; name: string; role: string;
  // Filled in when a queued request is applied, so every movement records who asked, who approved and which request it was.
  approvalId?: string; requestedBy?: string; requestedByName?: string; approvedBy?: string; approvedByName?: string;
  grnId?: string; evidenceIds?: string[];
};

// ── small helpers ────────────────────────────────────────────────────────────
export const asBadRequest = <T>(fn: () => T): T => {
  try { return fn(); } catch (e: any) { throw e instanceof AppError ? e : new AppError(e.message || "Invalid request", 400); }
};

export async function getSettings() {
  const existing = await prisma.warehouseSetting.findFirst();
  return existing ?? (await prisma.warehouseSetting.create({ data: {} }));
}

const rand = () => Math.random().toString(36).slice(2, 6).toUpperCase();
export const newNumber = (prefix: string) => {
  const d = new Date();
  const ymd = `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, "0")}${String(d.getUTCDate()).padStart(2, "0")}`;
  return `${prefix}-${ymd}-${rand()}`;
};

/**
 * The batch row a quantity should be merged into: same product, location and batch number AND the same shelf.
 * Compared in JS because "no shelf" is stored as null on new rows but absent on old ones.
 */
export async function findSameBatch(db: any, d: { productId: string; locationId: string; batchNo: string; binId?: string | null; poId?: string | null }, matchPo = false) {
  const rows = await db.warehouseBatch.findMany({ where: { productId: d.productId, locationId: d.locationId, batchNo: d.batchNo } });
  return rows.find((r: any) => (r.binId ?? null) === (d.binId ?? null) && (!matchPo || (r.poId ?? null) === (d.poId ?? null))) ?? null;
}

const MOVEMENT_PREFIX: Record<string, string> = {
  PURCHASE_RECEIPT: "RCV", INTERNAL_TRANSFER: "TRF", STORE_DISPATCH: "DSP", BIN_RELOCATION: "REL", OPENING_BALANCE: "OPN",
  STOCKTAKE_VARIANCE: "STK", REVERSAL: "REV",
};
export const movementData = (m: MovementPlan, actor: Actor) => ({
  movementNo: newNumber(MOVEMENT_PREFIX[m.type] ?? "ADJ"),
  fromBin: m.fromBin ?? null, toBin: m.toBin ?? null,
  type: m.type, productId: m.productId, sku: m.sku, productName: m.productName,
  batchId: m.batchId ?? null, batchNo: m.batchNo ?? null, fromName: m.fromName ?? null, toName: m.toName ?? null,
  qty: m.qty, refType: m.refType ?? null, refId: m.refId ?? null, note: m.note ?? null,
  performedBy: actor.id, performedByName: actor.name,
  // Ledger trail: who asked, who approved, which request, where from/to, and the balance before/after.
  approvalId: actor.approvalId ?? null,
  requestedBy: actor.requestedBy ?? actor.id, requestedByName: actor.requestedByName ?? actor.name,
  approvedBy: actor.approvedBy ?? (actor.role === "ADMIN" ? actor.id : null), approvedByName: actor.approvedByName ?? (actor.role === "ADMIN" ? actor.name : null),
  sourceLocationId: m.fromLocationId ?? null, destinationLocationId: m.toLocationId ?? null,
  qtyBefore: m.qtyBefore ?? null, qtyAfter: m.qtyAfter ?? null,
  reversalOf: m.reversalOf ?? null, grnId: actor.grnId ?? (m as any).grnId ?? null,
  evidenceIds: actor.evidenceIds ?? [], idempotencyKey: (m as any).idempotencyKey ?? null,
});

// ── required-upload gate ─────────────────────────────────────────────────────
const UPLOAD_SCOPE: Record<WarehouseAction, string[]> = {
  PO_SUBMIT: ["PO_SUPPLIER_INVOICE", "SURCHARGE_RECEIPT"],
  PO_RECEIVE: ["GOODS_RECEIPT"],
  TRANSFER: [],
  ADJUSTMENT: ["ADJUSTMENT_EVIDENCE"],
  STORE_INVOICE: ["DISPATCH_PROOF"],
  PRODUCT_SAVE: [], PRICE_SYNC: [], IMPORT: [], RELOCATE: [], DELETE_RECORD: [],
  PO_CANCEL: [], STOCKTAKE_ADJUST: [], REVERSAL: [],
};

async function attachmentIdsFor(action: WarehouseAction, payload: any): Promise<string[]> {
  if (action === "PO_SUBMIT") {
    const po = await prisma.purchaseOrder.findUnique({ where: { id: payload.poId } });
    if (!po) throw new NotFoundError("Purchase order not found");
    return [...(po.attachmentIds ?? []), ...(po.surcharges ?? []).flatMap((s: any) => s.attachmentIds ?? [])];
  }
  if (action === "STORE_INVOICE") {
    const inv = await prisma.warehouseInvoice.findUnique({ where: { id: payload.invoiceId } });
    if (!inv) throw new NotFoundError("Invoice not found");
    return inv.attachmentIds ?? [];
  }
  return payload.attachmentIds ?? [];
}

export async function assertRequiredUploads(action: WarehouseAction, payload: any) {
  const { requiredUploads } = await getSettings();
  let scope = UPLOAD_SCOPE[action];
  if (action === "PO_SUBMIT") {
    // A PO without surcharges has no surcharge receipt to ask for.
    const po = await prisma.purchaseOrder.findUnique({ where: { id: payload.poId }, select: { surcharges: true } });
    if (!po || po.surcharges.length === 0) scope = scope.filter((k) => k !== "SURCHARGE_RECEIPT");
    // A rule flagged "document required" always needs its own receipt, whatever the global setting says.
    const ruleIds = (po?.surcharges ?? []).map((s: any) => s.ruleId).filter(Boolean);
    const rules = ruleIds.length ? await prisma.surchargeRule.findMany({ where: { id: { in: ruleIds }, requiresDocument: true } }) : [];
    for (const s of (po?.surcharges ?? []) as any[]) {
      const rule = rules.find((r: any) => r.id === s.ruleId);
      if (!rule) continue;
      const ok = s.attachmentIds?.length ? (await prisma.attachment.findMany({ where: { id: { in: s.attachmentIds }, confirmed: true } })).length > 0 : false;
      if (!ok) throw new AppError(`Required document missing: receipt for ${s.name}`, 400);
    }
  }
  if (!scope.some((k) => requiredUploads.includes(k))) return;
  const ids = await attachmentIdsFor(action, payload);
  const atts = ids.length ? await prisma.attachment.findMany({ where: { id: { in: ids }, confirmed: true } }) : [];
  const missing = missingUploads(scope, requiredUploads, atts);
  if (missing.length) throw new AppError(`Required document missing: ${missing.join(", ").replace(/_/g, " ").toLowerCase()}`, 400);
}

// ── executors: prepare() validates + plans, apply() writes ───────────────────
export interface Details { title: string; facts: [string, string][]; lines?: Record<string, any>[] }
export type Plan = { summary: string; apply: (actor: Actor) => Promise<void>; details?: Details };

async function prepare(action: WarehouseAction, p: any): Promise<Plan> {
  switch (action) {
    case "PO_SUBMIT": {
      const po = await prisma.purchaseOrder.findUnique({ where: { id: p.poId } });
      if (!po) throw new NotFoundError("Purchase order not found");
      if (!["DRAFT", "PENDING_APPROVAL"].includes(po.status)) throw new AppError("This purchase order was already processed", 400);
      if (!po.items.length) throw new AppError("Add at least one item first", 400);
      return {
        summary: `Approve purchase order ${po.poNumber} (${po.supplierName})`,
        details: {
          title: `Purchase order ${po.poNumber}`,
          facts: [["Supplier", po.supplierName], ["Currency", `${po.currency ?? "NGN"}${po.exchangeRate && po.exchangeRate !== 1 ? ` @ ${po.exchangeRate}` : ""}`], ["Lines", String(po.items.length)]],
          lines: po.items.map((i: any) => ({ product: i.name, sku: i.sku, qty: i.unitQty * i.piecesPerUnit, unitCost: i.unitCost })),
        },
        apply: async (actor) => {
          await prisma.purchaseOrder.update({ where: { id: po.id }, data: { status: "APPROVED", approvedBy: actor.id, approvedByName: actor.name, approvedAt: new Date() } });
        },
      };
    }

    case "PO_RECEIVE": {
      const po = await prisma.purchaseOrder.findUnique({ where: { id: p.poId } });
      if (!po) throw new NotFoundError("Purchase order not found");
      const loc = await prisma.warehouseLocation.findUnique({ where: { id: p.locationId } });
      if (!loc || !loc.isActive) throw new NotFoundError("Receiving location not found");
      // With shelving switched off the goods are simply "in the location": any shelf sent is ignored.
      const shelves = shelvingOn(await getSettings());
      const binIds = shelves ? ([...new Set((p.lines ?? []).map((l: any) => l.binId).filter(Boolean))] as string[]) : [];
      const bins = binIds.length ? await prisma.warehouseBin.findMany({ where: { id: { in: binIds } } }) : [];
      for (const id of binIds) {
        const bin = bins.find((b: any) => b.id === id);
        if (!bin || bin.locationId !== loc.id) throw new AppError("That shelf/line is not in the receiving location", 400);
      }
      const lines = (p.lines ?? []).map((l: any) => {
        const bin = shelves && l.binId ? bins.find((b: any) => b.id === l.binId) : null;
        return { ...l, expiryDate: l.expiryDate ? new Date(l.expiryDate) : null, bin: bin ? { id: bin.id, shelf: bin.shelf, line: bin.line } : null };
      });
      const plan = asBadRequest(() => planPoReceipt(po as any, lines, { id: loc.id, name: loc.name }));
      // Other deliveries already recorded but not yet booked also use up what is outstanding.
      const grns = (await prisma.warehouseGrn.findMany({ where: { poId: po.id } })) as any[];
      asBadRequest(() => assertWithinAvailable(po as any, lines, pendingPieces(grns, po.id, p.grnId)));
      const pieces = plan.batches.reduce((s: number, b: any) => s + b.qty, 0);
      const delta = po.items.map((i: any, idx: number) => plan.itemReceived[idx] - (i.receivedPieces ?? 0));
      return {
        summary: `Receive ${pieces} pieces of ${po.poNumber} into ${loc.name}${p.deliveryRef ? ` (delivery ${p.deliveryRef})` : ""}`,
        details: {
          title: `Goods receipt for ${po.poNumber}`,
          facts: [["Purchase order", po.poNumber], ["Supplier", po.supplierName], ["Receiving location", loc.name], ["Delivery note", p.deliveryRef || "—"], ["Pieces", String(pieces)], ...(p.verifyNote ? [["Manager's check", String(p.verifyNote)] as [string, string]] : [])],
          lines: plan.batches.map((b: any) => ({ product: b.productName, sku: b.sku, batch: b.batchNo, qty: b.qty, shelf: b.shelf ? `${b.shelf}-${b.line}` : null, expiry: b.expiryDate })),
        },
        apply: async (actor) => {
          await runWithRetry(() => prisma.$transaction(async (tx: any) => {
            // Re-read the order INSIDE the transaction: another delivery may have been booked since this was planned.
            const fresh = await tx.purchaseOrder.findUnique({ where: { id: po.id } });
            if (!fresh || !["APPROVED", "PARTIALLY_RECEIVED"].includes(fresh.status)) throw new AppError(`Purchase order ${po.poNumber} can no longer be received (${fresh?.status ?? "missing"})`, 409);
            const now = fresh.items.map((i: any, idx: number) => (i.receivedPieces ?? 0) + delta[idx]);
            fresh.items.forEach((i: any, idx: number) => {
              if (delta[idx] > 0 && now[idx] > i.unitQty * i.piecesPerUnit + 1e-9) throw new AppError(`${i.name}: another delivery was booked meanwhile — only ${i.unitQty * i.piecesPerUnit - (i.receivedPieces ?? 0)} still outstanding`, 409);
            });
            for (const b of plan.batches) {
              const same = await findSameBatch(tx, b, true);
              if (same) await tx.warehouseBatch.update({ where: { id: same.id }, data: { qty: same.qty + b.qty, status: "ACTIVE" } });
              else await tx.warehouseBatch.create({ data: b });
            }
            for (const m of plan.movements) await tx.warehouseMovement.create({ data: movementData({ ...m, refId: po.id }, actor) });
            const done = fresh.items.every((i: any, idx: number) => now[idx] + 1e-9 >= i.unitQty * i.piecesPerUnit);
            await tx.purchaseOrder.update({
              where: { id: po.id },
              data: { status: done ? "RECEIVED" : "PARTIALLY_RECEIVED", items: { set: fresh.items.map((i: any, idx: number) => ({ ...i, receivedPieces: now[idx] })) } },
            });
            if (p.grnId) await tx.warehouseGrn.update({ where: { id: p.grnId }, data: { status: "RECEIVED", approvalId: actor.approvalId ?? null, receivedAt: new Date() } });
          }));
        },
      };
    }

    case "TRANSFER": {
      const batch = await prisma.warehouseBatch.findUnique({ where: { id: p.batchId } });
      if (!batch) throw new NotFoundError("Batch not found");
      const to = await prisma.warehouseLocation.findUnique({ where: { id: p.toLocationId } });
      if (!to || !to.isActive) throw new NotFoundError("Destination location not found");
      const wantBin = p.toBinId && shelvingOn(await getSettings());
      const toBin = wantBin ? await prisma.warehouseBin.findUnique({ where: { id: p.toBinId } }) : null;
      if (wantBin && !toBin) throw new NotFoundError("Shelf/line not found");
      const plan = asBadRequest(() => planTransfer(batch as any, Number(p.qty), { id: to.id, name: to.name }, toBin ? { id: toBin.id, shelf: toBin.shelf, line: toBin.line, locationId: toBin.locationId } : null));
      return {
        summary: `Transfer ${p.qty} × ${batch.productName} (${batch.batchNo}) ${batch.locationName} → ${to.name}`,
        details: { title: "Transfer between locations", facts: [["Product", `${batch.productName} (${batch.sku})`], ["Batch", batch.batchNo], ["From", batch.locationName], ["To", to.name], ["Quantity", String(p.qty)], ["Left at source", String(plan.sourceQty ?? "")]] },
        apply: async (actor) => {
          await runWithRetry(() => prisma.$transaction(async (tx: any) => {
            const fresh = await tx.warehouseBatch.findUnique({ where: { id: batch.id } });
            if (!fresh || fresh.qty + 1e-9 < plan.destination.qty) throw new AppError("Stock changed — not enough left in this batch", 409);
            await tx.warehouseBatch.update({ where: { id: batch.id }, data: { qty: fresh.qty - plan.destination.qty, status: fresh.qty - plan.destination.qty <= 1e-9 ? "DEPLETED" : fresh.status } });
            const d = plan.destination;
            const same = await findSameBatch(tx, d as any);
            if (same) await tx.warehouseBatch.update({ where: { id: same.id }, data: { qty: same.qty + d.qty, status: "ACTIVE" } });
            else await tx.warehouseBatch.create({ data: { ...d, poId: batch.poId, poNumber: batch.poNumber } });
            await tx.warehouseMovement.create({ data: movementData(plan.movement, actor) });
          }));
        },
      };
    }

    case "ADJUSTMENT": {
      const batch = await prisma.warehouseBatch.findUnique({ where: { id: p.batchId } });
      if (!batch) throw new NotFoundError("Batch not found");
      const st = await getSettings();
      const delta = Number(p.delta);
      const plan = asBadRequest(() => planAdjustment(batch as any, delta, p.type, p.reason));
      const valueNgn = Math.abs(delta) * (batch.costNgn ?? 0);
      const ev = evidenceRule({ type: p.type, delta, valueNgn, evidenceCount: (p.attachmentIds ?? []).length, confirmed: !!p.confirmHighValue }, st as any);
      if (ev.problems.length) throw new AppError(ev.problems[0], 400);
      if (!reasonOk(p.type, String(p.reason ?? ""), ev.high)) throw new AppError(ev.high || (WRITEOFF_TYPES as readonly string[]).includes(p.type) ? "Give a clear reason (at least 10 characters)" : "A reason is required", 400);
      return {
        summary: `${String(p.type).replace(/_/g, " ").toLowerCase()}: ${delta > 0 ? "+" : ""}${delta} × ${batch.productName} (${batch.batchNo}) — ${p.reason}`,
        details: {
          title: "Stock adjustment",
          facts: [["Category", String(p.type).replace(/_/g, " ")], ["Product", `${batch.productName} (${batch.sku})`], ["Batch", batch.batchNo], ["Location", batch.locationName], ["Change", `${delta > 0 ? "+" : ""}${delta} pieces`], ["Balance", `${batch.qty} → ${plan.newQty}`], ["Value", `₦${Math.round(valueNgn).toLocaleString()}${ev.high ? " — HIGH VALUE" : ""}`], ["Reason", String(p.reason)], ["Evidence files", String((p.attachmentIds ?? []).length)]],
        },
        apply: async (actor) => {
          await runWithRetry(() => prisma.$transaction(async (tx: any) => {
            const fresh = await tx.warehouseBatch.findUnique({ where: { id: batch.id } });
            if (!fresh) throw new NotFoundError("Batch not found");
            const again = asBadRequest(() => planAdjustment(fresh, delta, p.type, p.reason));
            await tx.warehouseBatch.update({
              where: { id: batch.id },
              data: { qty: again.newQty, status: p.type === "DAMAGE_WRITEOFF" && again.newQty > 0 ? fresh.status : again.newStatus },
            });
            await tx.warehouseMovement.create({ data: movementData(again.movement, { ...actor, evidenceIds: actor.evidenceIds?.length ? actor.evidenceIds : (p.attachmentIds ?? []) }) });
          }));
        },
      };
    }

    case "PO_CANCEL":
    case "STOCKTAKE_ADJUST":
    case "REVERSAL":
      return prepareControl(action, p);

    case "RELOCATE":
    case "PRODUCT_SAVE":
    case "PRICE_SYNC":
    case "IMPORT":
      return prepareExtra(action, p);

    case "DELETE_RECORD":
      return prepareDelete(p);

    case "STORE_INVOICE": {
      const inv = await prisma.warehouseInvoice.findUnique({ where: { id: p.invoiceId } });
      if (!inv) throw new NotFoundError("Invoice not found");
      if (!["DRAFT", "PENDING_APPROVAL"].includes(inv.status)) throw new AppError("This invoice was already processed", 400);
      const batches = await prisma.warehouseBatch.findMany({ where: { locationId: inv.fromLocationId, productId: { in: inv.items.map((i: any) => i.productId) } } });
      const plan = asBadRequest(() => planStoreInvoice(inv as any, batches as any));
      // Warehouse products are their own list. A supermarket dispatch adds stock to the STORE's product, which must have
      // been created from (linked to) this warehouse product first; nothing is matched by name. Others just receive goods.
      const toStoreNow = !inv.toType || inv.toType === "SUPERMARKET";
      // A restaurant transfer is only AUTHORISED here. The stock leaves the warehouse when the goods are dispatched (see transfer.service).
      const authoriseOnly = inv.toType === "RESTAURANT";
      const storeIdOf = new Map<string, string>();
      if (toStoreNow && plan.storeIncrements.length) {
        const links = (await prisma.product.findMany({ where: { warehouseProductId: { in: plan.storeIncrements.map((i: any) => i.productId) } }, select: { id: true, warehouseProductId: true } })) as any[];
        for (const l of links) if (!storeIdOf.has(l.warehouseProductId)) storeIdOf.set(l.warehouseProductId, l.id);
        const unlinked = plan.storeIncrements.filter((i: any) => !storeIdOf.has(i.productId)).map((i: any) => inv.items.find((x: any) => x.productId === i.productId)?.name ?? i.productId);
        if (unlinked.length) throw new AppError(`Add these to the store first (Add product → pick the warehouse suggestion), then dispatch: ${[...new Set(unlinked)].slice(0, 8).join(", ")}${unlinked.length > 8 ? ` and ${unlinked.length - 8} more` : ""}`, 400);
      }
      return {
        summary: `Dispatch invoice ${inv.invoiceNo}: ${inv.items.length} line(s), ₦${inv.totalNgn.toLocaleString()} from ${inv.fromName} to ${inv.toName}`,
        details: {
          title: `Dispatch invoice ${inv.invoiceNo}`,
          facts: [["From", inv.fromName], ["To", `${inv.toName} (${inv.toType ?? "SUPERMARKET"})`], ["Total", `₦${inv.totalNgn.toLocaleString()}`], ["Effect", authoriseOnly ? "Authorises the transfer. Warehouse stock leaves when the goods are dispatched, and the restaurant adds only what it confirms it received" : !inv.toType || inv.toType === "SUPERMARKET" ? "Takes stock out of the warehouse and adds it to the store's stock" : "Takes stock out of the warehouse only — the customer keeps its own stock"]],
          lines: inv.items.map((i: any) => ({ product: i.name, sku: i.sku, qty: i.pieces, price: i.unitPrice })),
        },
        apply: async (actor) => {
          if (authoriseOnly) {
            // compare-and-set so approving twice cannot do anything the second time
            const r = await (prisma as any).warehouseInvoice.updateMany({ where: { id: inv.id, status: { in: ["DRAFT", "PENDING_APPROVAL"] } }, data: { status: "APPROVED", lifecycle: "TRANSFER", approvalId: actor.approvalId ?? null, approvedBy: actor.id, approvedByName: actor.name, approvedAt: new Date() } });
            if (!r.count) throw new AppError("This invoice was already processed", 409);
            return;
          }
          await runWithRetry(() => prisma.$transaction(async (tx: any) => {
            for (const d of plan.deductions) {
              const b = await tx.warehouseBatch.findUnique({ where: { id: d.batchId } });
              if (!b || b.qty + 1e-9 < d.qty) throw new AppError("Stock changed while approving — please retry", 409);
              await tx.warehouseBatch.update({ where: { id: b.id }, data: { qty: b.qty - d.qty, status: b.qty - d.qty <= 1e-9 ? "DEPLETED" : b.status } });
            }
            for (const m of plan.movements) await tx.warehouseMovement.create({ data: movementData(m, actor) });
            // Only the supermarket's own stock is topped up; a restaurant or other customer just receives goods.
            const toStore = !inv.toType || inv.toType === "SUPERMARKET";
            for (const inc of toStore ? plan.storeIncrements : []) {
              const storeId = storeIdOf.get(inc.productId)!;
              const prod = await tx.product.findUnique({ where: { id: storeId }, select: { stockQuantity: true } });
              if (!prod) throw new AppError("A product on this invoice no longer exists in the store", 409);
              await tx.product.update({ where: { id: storeId }, data: { stockQuantity: prod.stockQuantity + inc.pieces } });
              await tx.inventoryLog.create({
                data: {
                  productId: storeId, type: "PURCHASE", quantity: inc.pieces, previousQty: prod.stockQuantity, newQty: prod.stockQuantity + inc.pieces,
                  reason: `Warehouse dispatch ${inv.invoiceNo}`, reference: `warehouse-invoice:${inv.id}`, performedBy: actor.id, performedByName: actor.name,
                },
              });
            }
            await tx.warehouseInvoice.update({ where: { id: inv.id }, data: { status: "APPROVED", approvedBy: actor.id, approvedByName: actor.name, approvedAt: new Date() } });
          }));
        },
      };
    }
  }
}

// ── location access ──────────────────────────────────────────────────────────
/** The locations an action touches (source and destination), for the per-location access check. */
async function actionLocations(action: WarehouseAction, p: any): Promise<string[]> {
  const out: (string | null | undefined)[] = [];
  if (action === "PO_RECEIVE") out.push(p.locationId);
  else if (action === "TRANSFER") { const b = await prisma.warehouseBatch.findUnique({ where: { id: p.batchId } }); out.push(b?.locationId, p.toLocationId); }
  else if (action === "ADJUSTMENT" || action === "RELOCATE") { const b = await prisma.warehouseBatch.findUnique({ where: { id: p.batchId } }); out.push(b?.locationId); }
  else if (action === "STORE_INVOICE") { const i = await prisma.warehouseInvoice.findUnique({ where: { id: p.invoiceId } }); out.push(i?.fromLocationId); }
  return out.filter(Boolean).map(String) as string[];
}

export async function allowedFor(actor: { id: string; role: string }): Promise<string[] | null> {
  if (actor.role === "ADMIN" || actor.role === "ACCOUNTANT") return null;
  const st: any = await getSettings();
  if (st.locationAccess !== true) return null;
  const locs = (await prisma.warehouseLocation.findMany({ where: { isActive: true }, select: { id: true } })) as any[];
  const u: any = await prisma.user.findUnique({ where: { id: actor.id }, select: { warehouseLocationIds: true } });
  return allowedLocations({ role: actor.role, warehouseLocationIds: u?.warehouseLocationIds ?? [] }, st, locs.map((l) => l.id));
}

export async function assertLocationAccess(action: WarehouseAction, p: any, actor: { id: string; role: string }) {
  const allowed = await allowedFor(actor);
  if (allowed == null) return;
  for (const id of await actionLocations(action, p)) if (!mayUse(allowed, id)) throw new AppError(LOCATION_DENIED, 403);
}

// ── public API ───────────────────────────────────────────────────────────────
export async function submitAction(action: WarehouseAction, payload: any, actor: Actor) {
  await assertLocationAccess(action, payload, actor);
  const plan = await prepare(action, payload); // validates (throws 400/404) for everyone
  await assertRequiredUploads(action, payload);

  if (!needsApproval(actor.role, action)) {
    await plan.apply({ ...actor, grnId: payload.grnId, evidenceIds: payload.attachmentIds });
    return { status: "APPLIED" as const, summary: plan.summary };
  }

  const approval = await prisma.warehouseApproval.create({
    data: {
      action, summary: plan.summary, payload, requestedBy: actor.id, requestedByName: actor.name, requestedByRole: actor.role,
      reference: plan.details?.title ?? null, details: (plan.details as any) ?? undefined, evidenceIds: payload.attachmentIds ?? [],
    } as any,
  });
  // Mark the document itself as waiting.
  if (action === "PO_SUBMIT") await prisma.purchaseOrder.update({ where: { id: payload.poId }, data: { status: "PENDING_APPROVAL" } });
  if (action === "STORE_INVOICE") await prisma.warehouseInvoice.update({ where: { id: payload.invoiceId }, data: { status: "PENDING_APPROVAL" } });
  if (action === "PRICE_SYNC") await prisma.priceProposal.update({ where: { id: payload.proposalId }, data: { status: "PENDING_APPROVAL" } });
  if (action === "IMPORT") await prisma.warehouseImport.update({ where: { id: payload.importId }, data: { status: "PENDING_APPROVAL" } });
  if (action === "PO_RECEIVE" && payload.grnId) await prisma.warehouseGrn.update({ where: { id: payload.grnId }, data: { approvalId: approval.id } }).catch(() => {});
  // Fire-and-forget: a mail problem must never fail the request itself.
  recipients(action).then((to) => {
    if (!to.length) return;
    return sendWarehouseApprovalEmail(to, { approvalId: approval.id, action, summary: plan.summary, requestedBy: actor.name, requestedByRole: actor.role, details: plan.details });
  }).catch((e: any) => console.error("[warehouse] approval email failed:", e?.message));
  return { status: "PENDING_APPROVAL" as const, approvalId: approval.id, summary: plan.summary };
}

/** Admins get every request. A delete request also goes to managers (they may approve it — from the page; the one-click link is admin-only). */
async function recipients(action: WarehouseAction): Promise<string[]> {
  const cfg: any = await prisma.siteSetting.findFirst();
  const out = new Map<string, string>();
  for (const e of (cfg?.adminNotificationEmails ?? []) as string[]) out.set(e.trim().toLowerCase(), e);
  if (action === "DELETE_RECORD") {
    const managers = (await prisma.user.findMany({ where: { role: "MANAGER" }, select: { email: true, role: true, appAccess: true } })) as any[];
    for (const m of managers) if (m.email && canEnterApp(m.role, m.appAccess as string[], "WAREHOUSE")) out.set(String(m.email).trim().toLowerCase(), m.email);
  }
  return [...out.values()];
}

type Via = "app" | "email-link";

/** Has this request's effect already been saved? Used when a crashed or failed request is retried, so nothing is applied twice. */
async function alreadyApplied(a: any): Promise<boolean> {
  const p: any = a.payload ?? {};
  if (a.action === "IMPORT") return false; // import repairs itself line by line
  if (a.action === "PO_SUBMIT") { const po = await prisma.purchaseOrder.findUnique({ where: { id: p.poId } }); return !!po && po.status === "APPROVED"; }
  if (a.action === "PRICE_SYNC") { const pr = await prisma.priceProposal.findUnique({ where: { id: p.proposalId } }); return !!pr && pr.status === "APPLIED"; }
  if (a.action === "PO_CANCEL") { const po = await prisma.purchaseOrder.findUnique({ where: { id: p.poId } }); return !!po && ["CANCELLED", "CLOSED_SHORT"].includes(po.status); }
  if (["PO_RECEIVE", "TRANSFER", "ADJUSTMENT", "RELOCATE", "STORE_INVOICE", "STOCKTAKE_ADJUST", "REVERSAL"].includes(a.action))
    return (await prisma.warehouseMovement.count({ where: { approvalId: a.id } })) > 0;
  return false;
}

export async function approveWarehouseCore(id: string, actor: { id: string; name: string; role?: string }, note?: string, via: Via = "app") {
  const a: any = await prisma.warehouseApproval.findUnique({ where: { id } });
  if (!a) throw new NotFoundError("Request not found");
  if (actor.role && selfDecisionBlocked(actor.id, actor.role, a.requestedBy)) throw new AppError("You cannot approve your own request", 403);
  const c = claimable(a);
  if (!c.ok) throw new AppError(c.reason ?? "Request is no longer pending", 400);

  // Claim: PENDING/FAILED → PROCESSING, or a PROCESSING row whose worker died. Only one caller can win.
  const where: any = a.status === "PROCESSING" ? { id, status: "PROCESSING", processingAt: { lt: new Date(Date.now() - STALE_PROCESSING_MS) } } : { id, status: a.status };
  const claimed = await prisma.warehouseApproval.updateMany({
    where,
    data: { status: "PROCESSING", processingAt: new Date(), attempts: (a.attempts ?? 0) + 1, failureReason: null, reviewedBy: actor.id, reviewedByName: actor.name, reviewedAt: new Date(), reviewNote: note || null },
  });
  if (claimed.count !== 1) throw new AppError("This request is already being handled", 409);

  const ctx: Actor = { id: actor.id, name: actor.name, role: "ADMIN", approvalId: id, requestedBy: a.requestedBy, requestedByName: a.requestedByName, approvedBy: actor.id, approvedByName: actor.name, evidenceIds: a.evidenceIds ?? [], grnId: (a.payload as any)?.grnId };
  try {
    if (!(c.resume && (await alreadyApplied(a)))) {
      const plan = await prepare(a.action as WarehouseAction, a.payload);
      await plan.apply(ctx);
    }
  } catch (e: any) {
    // Nothing is half-done: the stock change is one transaction (or, for imports, repairs itself on retry).
    await prisma.warehouseApproval.update({ where: { id }, data: { status: "FAILED", failureReason: String(e?.message ?? e).slice(0, 300) } });
    throw e;
  }
  await prisma.warehouseApproval.update({ where: { id }, data: { status: "APPLIED", appliedAt: new Date() } });
  await recordActivity({ userId: actor.id, userName: actor.name, action: "APPROVE", entity: "approvals", entityId: id, label: a.action, summary: `Approved: ${a.summary}`, via: via === "email-link" ? "email-link" : "app" });
  return { action: a.action as string, summary: a.summary as string };
}

export async function rejectWarehouseCore(id: string, actor: { id: string; name: string; role?: string }, note?: string, via: Via = "app") {
  const a: any = await prisma.warehouseApproval.findUnique({ where: { id } });
  if (!a) throw new NotFoundError("Request not found");
  if (!["PENDING", "FAILED"].includes(a.status)) throw new AppError(a.status === "PROCESSING" ? "This request is being applied right now" : "Request is no longer pending", 400);
  const claimed = await prisma.warehouseApproval.updateMany({
    where: { id, status: a.status },
    data: { status: "REJECTED", reviewedBy: actor.id, reviewedByName: actor.name, reviewedAt: new Date(), reviewNote: note || null },
  });
  if (claimed.count !== 1) throw new AppError("Request is no longer pending", 400);
  const p: any = a.payload;
  if (a.action === "PO_SUBMIT") await prisma.purchaseOrder.update({ where: { id: p.poId }, data: { status: "DRAFT" } }).catch(() => {});
  if (a.action === "STORE_INVOICE") await prisma.warehouseInvoice.update({ where: { id: p.invoiceId }, data: { status: "REJECTED", rejectNote: note || null } }).catch(() => {});
  if (a.action === "PRICE_SYNC") await prisma.priceProposal.update({ where: { id: p.proposalId }, data: { status: "REJECTED", rejectNote: note || null } }).catch(() => {});
  if (a.action === "IMPORT") await prisma.warehouseImport.update({ where: { id: p.importId }, data: { status: "REJECTED" } }).catch(() => {});
  if (a.action === "PO_RECEIVE" && p.grnId) await prisma.warehouseGrn.update({ where: { id: p.grnId }, data: { status: "REJECTED" } }).catch(() => {});
  if (a.action === "STOCKTAKE_ADJUST" && p.stocktakeId) await prisma.warehouseStocktake.update({ where: { id: p.stocktakeId }, data: { status: "SUBMITTED", approvalId: null } }).catch(() => {});
  await recordActivity({ userId: actor.id, userName: actor.name, action: "REJECT", entity: "approvals", entityId: id, label: a.action, summary: `Rejected: ${a.summary}${note ? ` — ${note}` : ""}`, via: via === "email-link" ? "email-link" : "app" });
  return { action: a.action as string, summary: a.summary as string };
}
