// backend/src/lib/deleteRules.ts
// Deleting set-up records (units, locations, suppliers…). Pure rules: which kinds exist, who may
// delete or ask to delete each, what a record is called in messages, and what blocks a delete.
// The service loads the facts (stock on hand, open documents…) and applies these.
import { Policy, deletesDirectly } from "./warehousePolicy";

export const DELETE_KINDS = ["unit", "location", "supplier", "surcharge-rule", "route", "outlet", "pricing-rule", "rate", "bin"] as const;
export type DeleteKind = (typeof DELETE_KINDS)[number];
export const isDeleteKind = (k: unknown): k is DeleteKind => (DELETE_KINDS as readonly string[]).includes(String(k));

export { deletesDirectly };

/** Prisma model and the plain-English name used in messages. */
export const KIND_INFO: Record<DeleteKind, { model: string; label: string }> = {
  unit: { model: "unitType", label: "unit type" },
  location: { model: "warehouseLocation", label: "location" },
  supplier: { model: "supplier", label: "supplier" },
  "surcharge-rule": { model: "surchargeRule", label: "surcharge rule" },
  route: { model: "warehouseRoute", label: "route" },
  outlet: { model: "warehouseOutlet", label: "outlet / customer" },
  "pricing-rule": { model: "pricingRule", label: "pricing rule" },
  rate: { model: "exchangeRate", label: "exchange rate" },
  bin: { model: "warehouseBin", label: "shelf / line" },
};

/** May this role delete (admin, manager) or ask to delete (others) this kind of record? */
export function canRequestDelete(kind: DeleteKind, role: string, p: Policy): boolean {
  if (kind === "pricing-rule") return p.canManagePricing; // pricing stays an admin matter, even for managers
  if (role === "ADMIN" || role === "MANAGER") return true;
  switch (kind) {
    case "unit": case "location": case "surcharge-rule": case "bin": return p.canEditMasterData;
    case "supplier": case "route": return p.canEditPOs;
    case "outlet": return p.canManageOutlets || p.canMoveStock;
    case "rate": return p.canManageRates;
  }
}
export const deletableKinds = (role: string, p: Policy): DeleteKind[] => DELETE_KINDS.filter((k) => canRequestDelete(k, role, p));

/** Facts about a record, loaded by the service. Anything not loaded counts as "none". */
export interface Facts {
  stockPieces?: number; openPOs?: number; openInvoices?: number; pendingImports?: number;
  bins?: number; pricingRules?: number; lastRateInUse?: boolean;
}

/** Everything that stops this record being deleted right now (empty = fine). */
export function blockers(kind: DeleteKind, label: string, f: Facts): string[] {
  const out: string[] = [];
  const n = (v?: number) => v ?? 0;
  if (kind === "location") {
    if (n(f.stockPieces) > 0) out.push(`${label} still holds ${f.stockPieces} piece(s). Transfer the stock elsewhere first.`);
    if (n(f.bins) > 0) out.push(`${label} still has ${f.bins} shelf/line(s). Delete them first.`);
    if (n(f.openPOs) > 0) out.push(`${f.openPOs} open purchase order(s) deliver to ${label}.`);
    if (n(f.openInvoices) > 0) out.push(`${f.openInvoices} invoice(s) waiting to leave ${label}.`);
    if (n(f.pendingImports) > 0) out.push(`${f.pendingImports} import(s) waiting for approval go into ${label}.`);
  }
  if (kind === "supplier" || kind === "route") {
    if (n(f.openPOs) > 0) out.push(`${label} is on ${f.openPOs} open purchase order(s). Finish or cancel them first.`);
  }
  if (kind === "outlet") {
    if (n(f.openInvoices) > 0) out.push(`${f.openInvoices} invoice(s) for ${label} are not finished yet.`);
    if (n(f.pricingRules) > 0) out.push(`${f.pricingRules} pricing rule(s) apply to ${label}. Delete or change them first.`);
  }
  if (kind === "rate" && f.lastRateInUse) out.push(`${label} is the only rate for a currency your suppliers use. Add a new rate first.`);
  if (kind === "bin" && n(f.stockPieces) > 0) out.push(`${label} still holds ${f.stockPieces} piece(s). Move the stock to another shelf first.`);
  return out;
}

const naira = (n: number) => `₦${Number(n).toLocaleString("en-US")}`;
/** A short name for a record, for confirmations, approvals and the activity log. */
export function recordLabel(kind: DeleteKind, r: Record<string, any>): string {
  switch (kind) {
    case "unit": case "location": return r.code ? `${r.name} (${r.code})` : String(r.name ?? "");
    case "rate": return `${r.currency} @ ${naira(r.rateNgn)}`;
    case "bin": return String(r.code ?? `${r.shelf}-${r.line}`);
    default: return String(r.name ?? "");
  }
}
