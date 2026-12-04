// backend/src/services/warehouseRecords.service.ts
//
// Deleting set-up records (units, locations, suppliers, routes, outlets, rates, shelves, rules)
// with a snapshot kept, and restoring from that snapshot. Reached through submitAction("DELETE_RECORD"),
// so admins and managers delete on their own authority and everyone else's request waits for one
// of them (page or email). The rules (who, what blocks it) live in lib/deleteRules.ts.
import prisma from "../config/database";
import { AppError, NotFoundError } from "../utils/appError";
import { DeleteKind, KIND_INFO, Facts, blockers, isDeleteKind, recordLabel } from "../lib/deleteRules";
import type { Actor, Plan } from "./warehouse.service";

const db = (kind: DeleteKind) => (prisma as any)[KIND_INFO[kind].model];
const OPEN_PO = ["DRAFT", "PENDING_APPROVAL", "APPROVED", "PARTIALLY_RECEIVED"];
const OPEN_INVOICE = ["DRAFT", "PENDING_APPROVAL"];
const live = (rows: any[], statuses: string[]) => rows.filter((r) => statuses.includes(r.status)).length;
const pieces = (rows: any[]) => rows.reduce((a, b) => a + Math.max(0, b.qty ?? 0), 0);

/** What else in the system still depends on this record. */
async function factsFor(kind: DeleteKind, rec: any): Promise<Facts> {
  switch (kind) {
    case "location": {
      const [batches, bins, pos, invoices, imports] = await Promise.all([
        prisma.warehouseBatch.findMany({ where: { locationId: rec.id } }),
        prisma.warehouseBin.findMany({ where: { locationId: rec.id } }),
        prisma.purchaseOrder.findMany({ where: { destinationId: rec.id } }),
        prisma.warehouseInvoice.findMany({ where: { fromLocationId: rec.id } }),
        prisma.warehouseImport.findMany({ where: { locationId: rec.id } }),
      ]);
      return { stockPieces: pieces(batches as any[]), bins: (bins as any[]).length, openPOs: live(pos as any[], OPEN_PO), openInvoices: live(invoices as any[], OPEN_INVOICE), pendingImports: live(imports as any[], ["PENDING_APPROVAL"]) };
    }
    case "supplier": return { openPOs: live((await prisma.purchaseOrder.findMany({ where: { supplierId: rec.id } })) as any[], OPEN_PO) };
    case "route": return { openPOs: live((await prisma.purchaseOrder.findMany({ where: { routeId: rec.id } })) as any[], OPEN_PO) };
    case "outlet": {
      const [invoices, rules] = await Promise.all([prisma.warehouseInvoice.findMany({ where: { outletId: rec.id } }), prisma.pricingRule.findMany({ where: { outletId: rec.id } })]);
      return { openInvoices: live(invoices as any[], OPEN_INVOICE), pricingRules: (rules as any[]).length };
    }
    case "rate": {
      const same = (await prisma.exchangeRate.findMany({ where: { currency: rec.currency } })) as any[];
      if (same.some((r) => r.id !== rec.id)) return {};
      const users = (await prisma.supplier.findMany({ where: { currency: rec.currency } })) as any[];
      return { lastRateInUse: users.some((s) => s.isActive !== false) };
    }
    case "bin": return { stockPieces: pieces((await prisma.warehouseBatch.findMany({ where: { binId: rec.id } })) as any[]) };
    default: return {};
  }
}

async function load(kind: DeleteKind, id: string) {
  const rec = await db(kind).findUnique({ where: { id } });
  if (!rec) throw new NotFoundError(`That ${KIND_INFO[kind].label} no longer exists`);
  const label = recordLabel(kind, rec);
  const why = blockers(kind, label, await factsFor(kind, rec));
  if (why.length) throw new AppError(`Can't delete ${label}. ${why.join(" ")}`, 409);
  return { rec, label };
}

export interface DeletePayload { kind: string; id: string; reason?: string; requestedBy?: string; requestedByName?: string }

export async function prepareDelete(p: DeletePayload): Promise<Plan> {
  if (!isDeleteKind(p.kind)) throw new AppError("Unknown kind of record", 400);
  const kind = p.kind;
  const { label } = await load(kind, String(p.id));
  return {
    summary: `Delete ${KIND_INFO[kind].label} ${label}${p.reason ? ` — ${p.reason}` : ""}`,
    apply: async (actor: Actor) => {
      // Look again: the record may have changed or gone between the request and the decision.
      const { rec, label: now } = await load(kind, String(p.id));
      const data = JSON.parse(JSON.stringify(rec));
      const snap = await prisma.warehouseSnapshot.create({
        data: {
          kind, recordId: rec.id, label: now, data, reason: p.reason?.trim() || undefined,
          deletedBy: p.requestedBy ?? actor.id, deletedByName: p.requestedByName ?? actor.name,
          ...(p.requestedBy && p.requestedBy !== actor.id ? { approvedBy: actor.id, approvedByName: actor.name } : {}),
        } as any,
      });
      try { await db(kind).delete({ where: { id: rec.id } }); }
      catch (e) { await prisma.warehouseSnapshot.delete({ where: { id: snap.id } }).catch(() => {}); throw e; }
    },
  };
}

// ── snapshots ────────────────────────────────────────────────────────────────
export async function listSnapshots(kind?: string) {
  const where: any = {}; if (kind) where.kind = kind;
  return prisma.warehouseSnapshot.findMany({ where, orderBy: { deletedAt: "desc" }, take: 300 });
}

// What must be unique for a record to be put back.
const UNIQUE: Partial<Record<DeleteKind, string[]>> = { unit: ["name", "code"], location: ["code"], route: ["name"], outlet: ["name"], "pricing-rule": ["name"] };

export async function restoreSnapshot(id: string, actor: { id: string; name: string }) {
  const snap: any = await prisma.warehouseSnapshot.findUnique({ where: { id } });
  if (!snap) throw new NotFoundError("Deleted record not found");
  if (snap.restoredAt) throw new AppError("This record was already restored", 400);
  if (!isDeleteKind(snap.kind)) throw new AppError("Unknown kind of record", 400);
  const kind: DeleteKind = snap.kind;
  const data: any = { ...snap.data };
  if (await db(kind).findUnique({ where: { id: data.id } })) throw new AppError("This record is already back", 409);
  for (const f of UNIQUE[kind] ?? []) {
    if (data[f] && (await db(kind).findFirst({ where: { [f]: data[f] } }))) throw new AppError(`Another ${KIND_INFO[kind].label} already uses the ${f} "${data[f]}". Rename it first.`, 409);
  }
  if (kind === "bin" && !(await prisma.warehouseLocation.findUnique({ where: { id: data.locationId } }))) throw new AppError("The location this shelf belonged to is gone. Restore the location first.", 409);
  await db(kind).create({ data });
  await prisma.warehouseSnapshot.update({ where: { id }, data: { restoredAt: new Date(), restoredByName: actor.name } });
  return { kind, label: snap.label };
}
