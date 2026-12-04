// backend/src/lib/transfers.ts
// Warehouse → restaurant TRANSFER rules (pure, tested without a database).
//
//   DRAFT → PENDING_APPROVAL → APPROVED → DISPATCHED → PARTIALLY_RECEIVED | RECEIVED → CLOSED
//
// The two stocks stay independent: the warehouse loses stock when goods are DISPATCHED (its own movement rules), and the
// restaurant gains stock when it confirms what physically ARRIVED (its own receipt). Neither side ever reads or writes
// the other's quantities; the invoice is only the paper that travels between them.
import { RuleError } from "./restaurantLogic";
import { r2, r3 } from "./restaurantUnits";

const EPS = 1e-9;
const fail = (m: string, status = 400): never => { throw new RuleError(m, status); };

export const TRANSFER_LIFECYCLE = "TRANSFER";
export const AFTER_DISPATCH = ["DISPATCHED", "PARTIALLY_RECEIVED", "RECEIVED", "CLOSED"] as const;
export interface InvoiceLike { id?: string; invoiceNo?: string; status: string; lifecycle?: string | null; toType?: string | null; dispatchedAt?: Date | string | null }

/** An invoice that goes through the dispatch/receive lifecycle: made for a restaurant under this flow. */
export const isTransfer = (inv: InvoiceLike) => inv.lifecycle === TRANSFER_LIFECYCLE;
/** Did the goods leave the warehouse? New transfers: only once dispatched. Everything else (supermarket, older restaurant invoices): at approval, as before. */
export const stockHasLeft = (inv: InvoiceLike): boolean =>
  isTransfer(inv) ? (AFTER_DISPATCH as readonly string[]).includes(inv.status) : inv.status === "APPROVED";
/** An invoice that was approved before dispatch existed for restaurants: its stock already left at approval. */
export const isLegacyRestaurantApproved = (inv: InvoiceLike) => !isTransfer(inv) && inv.toType === "RESTAURANT" && inv.status === "APPROVED";
/** Statuses to ask the database for when "invoices whose goods have left" is wanted. */
export const LEFT_STATUSES = ["APPROVED", ...AFTER_DISPATCH];

/** Once goods are on the road, the invoice is a record: no edit, no cancel, no resubmission. */
export const EDITABLE_INVOICE_STATUSES = ["DRAFT", "REJECTED"];
export function assertInvoiceEditable(inv: InvoiceLike, what = "edited"): void {
  if (!EDITABLE_INVOICE_STATUSES.includes(inv.status)) fail(inv.status === "APPROVED" || (AFTER_DISPATCH as readonly string[]).includes(inv.status) ? `This invoice was approved and cannot be ${what}. Record any difference through the receiving discrepancy, not by editing the invoice.` : `Only draft invoices can be ${what}`);
}

// ── dispatch ────────────────────────────────────────────────────────────────
export interface InvItem { productId: string; sku: string; name: string; unitName?: string; piecesPerUnit?: number; pieces: number; unitPrice?: number }
export interface DispatchLine { index: number; productId: string; sku: string; name: string; unitName: string; invoicedPieces: number; pieces: number; unitPrice: number }
/** What the warehouse says physically left. Defaults to the invoice; a line may be sent short, with a note saying why. */
export function planDispatch(inv: InvoiceLike & { items: InvItem[] }, requested?: { index: number; pieces: number }[] | null, note?: string | null) {
  const legacy = isLegacyRestaurantApproved(inv);
  if (inv.toType !== "RESTAURANT") fail("Only an invoice to a restaurant goes through dispatch");
  if (inv.dispatchedAt || (AFTER_DISPATCH as readonly string[]).includes(inv.status)) fail("This transfer was already dispatched", 409);
  if (inv.status !== "APPROVED") fail(inv.status === "PENDING_APPROVAL" ? "This transfer is still waiting for approval" : inv.status === "DRAFT" ? "Submit this transfer for approval first" : `A ${inv.status.toLowerCase().replace(/_/g, " ")} invoice cannot be dispatched`);
  const asked = new Map((requested ?? []).map((r) => [Number(r.index), Number(r.pieces)]));
  for (const [i, p] of asked) {
    if (!inv.items[i]) fail("That line is not on this invoice");
    if (!Number.isFinite(p) || p < 0) fail("Dispatched quantity cannot be negative");
  }
  const lines: DispatchLine[] = inv.items.map((it, index) => {
    const pieces = r3(asked.has(index) ? asked.get(index)! : it.pieces);
    if (pieces > it.pieces + EPS) fail(`${it.name}: you cannot dispatch more (${pieces}) than the invoice says (${it.pieces})`);
    return { index, productId: it.productId, sku: it.sku, name: it.name, unitName: it.unitName ?? "Pcs", invoicedPieces: it.pieces, pieces, unitPrice: it.unitPrice ?? 0 };
  });
  if (!lines.some((l) => l.pieces > 0)) fail("Nothing to dispatch");
  const short = lines.filter((l) => l.pieces < l.invoicedPieces - EPS);
  if (short.length && (note ?? "").trim().length < 5) fail(`Say why ${short.length === 1 ? short[0].name + " is" : short.length + " lines are"} being sent short (a few words)`);
  return { lines, legacy, short: short.length > 0 };
}

// ── receiving ───────────────────────────────────────────────────────────────
export const DISCREPANCY_TYPES = ["SHORTAGE", "EXCESS", "DAMAGED", "WRONG_PRODUCT"] as const;
export type DiscrepancyType = (typeof DISCREPANCY_TYPES)[number];
export interface ReceiptLineInput { lineIndex: number; good?: number; damaged?: number; wrong?: number; reason?: string; evidenceUrls?: string[]; stockItemId?: string }
export interface PriorLine { lineIndex: number; good: number; damaged: number }
export interface ReceiptLine { lineIndex: number; productId: string; name: string; unit: string; dispatched: number; good: number; damaged: number; wrong: number; short: number; excess: number; reason: string; evidenceUrls: string[]; stockItemId: string | null; unitPrice: number }
export interface PlannedDiscrepancy { lineIndex: number; itemName: string; type: DiscrepancyType; qty: number; unit: string; value: number; reason: string; evidenceUrls: string[] }

const num = (v: unknown, label: string) => {
  const n = v === undefined || v === null || v === "" ? 0 : Number(v);
  if (!Number.isFinite(n) || n < 0 || n > 1e7) fail(`${label}: enter a number, 0 or more`);
  return r3(n);
};

/**
 * What a receiving record does: the quantity actually counted in (not the invoiced one), the shortages / excess / damage it creates,
 * and where the transfer stands afterwards. `prior` = what earlier receipts of the same transfer already accounted for.
 */
export function planReceipt(dispatched: DispatchLine[], prior: PriorLine[], input: ReceiptLineInput[], isFinal: boolean, currentStatus: string) {
  if (!["DISPATCHED", "PARTIALLY_RECEIVED"].includes(currentStatus)) fail(currentStatus === "RECEIVED" || currentStatus === "CLOSED" ? "This transfer was already received" : "This transfer has not been dispatched yet", 409);
  const given = new Map<number, ReceiptLineInput>();
  for (const l of input ?? []) {
    const i = Number(l?.lineIndex);
    if (!Number.isInteger(i) || !dispatched[i]) fail("A line on this receipt is not on the transfer");
    if (given.has(i)) fail("The same line appears twice on this receipt");
    given.set(i, l);
  }
  const accounted = new Map<number, number>();
  for (const p of prior) accounted.set(p.lineIndex, (accounted.get(p.lineIndex) ?? 0) + p.good + p.damaged);

  const lines: ReceiptLine[] = []; const discrepancies: PlannedDiscrepancy[] = []; let anyArrived = false; let allAccounted = true;
  for (const d of dispatched) {
    if (d.pieces <= EPS) continue; // nothing was sent on this line
    const l = given.get(d.index);
    const good = num(l?.good, `${d.name} (good)`), damaged = num(l?.damaged, `${d.name} (damaged)`), wrong = num(l?.wrong, `${d.name} (wrong product)`);
    const reason = String(l?.reason ?? "").trim();
    const ev = Array.isArray(l?.evidenceUrls) ? (l!.evidenceUrls as string[]).filter((u) => /^https:\/\//i.test(u)).slice(0, 6) : [];
    const before = accounted.get(d.index) ?? 0;
    const after = r3(before + good + damaged);
    const excess = after > d.pieces + EPS ? r3(after - d.pieces) : 0;
    const short = isFinal && after < d.pieces - EPS ? r3(d.pieces - after) : 0;
    if (after < d.pieces - EPS) allAccounted = false;
    if (good + damaged + wrong > 0) anyArrived = true;
    const unit = d.unitName;
    const add = (type: DiscrepancyType, qty: number) => discrepancies.push({ lineIndex: d.index, itemName: d.name, type, qty, unit, value: r2(qty * d.unitPrice), reason, evidenceUrls: ev });
    if (damaged > 0) add("DAMAGED", damaged);
    if (wrong > 0) add("WRONG_PRODUCT", wrong);
    if (excess > 0) add("EXCESS", excess);
    if (short > 0) add("SHORTAGE", short);
    const hasDiscrepancy = damaged > 0 || wrong > 0 || excess > 0 || short > 0;
    if (hasDiscrepancy && reason.length < 3) fail(`${d.name}: say why it differs from what was dispatched (a few words)`);
    if ((damaged > 0 || wrong > 0) && !ev.length) fail(`${d.name}: attach a photo of the ${damaged > 0 ? "damaged goods" : "wrong product"}`);
    lines.push({ lineIndex: d.index, productId: d.productId, name: d.name, unit, dispatched: d.pieces, good, damaged, wrong, short, excess, reason, evidenceUrls: ev, stockItemId: l?.stockItemId ? String(l.stockItemId) : null, unitPrice: d.unitPrice });
  }
  if (!anyArrived && !isFinal) fail("Enter what arrived, or mark the delivery complete if nothing more is coming");
  const newStatus = isFinal || allAccounted ? "RECEIVED" : "PARTIALLY_RECEIVED";
  return { lines, discrepancies, newStatus, stockLines: lines.filter((l) => l.good > 0) };
}

/** After a receipt or a resolution: is the whole transfer settled? */
export const closedWhen = (status: string, openDiscrepancies: number) => status === "RECEIVED" && openDiscrepancies === 0;

export const RESOLUTIONS = ["ACCEPTED", "CREDIT_DUE", "RESEND", "WRITTEN_OFF", "RETURNED"] as const;
export function checkResolution(resolution: unknown, note: unknown) {
  if (!(RESOLUTIONS as readonly string[]).includes(String(resolution))) fail(`Choose how it was settled: ${RESOLUTIONS.join(", ").replace(/_/g, " ").toLowerCase()}`);
  const n = String(note ?? "").trim();
  if (n.length < 5) fail("Write a short note on how it was settled");
  return { resolution: String(resolution), note: n.slice(0, 500) };
}

// ── reports ─────────────────────────────────────────────────────────────────
export const OVERDUE_DAYS = 2;
export interface ReceiptRow { transferId: string; lines: { lineIndex: number; good: number; damaged: number }[] }
/** Transfers that left the warehouse and have not been fully counted in at the restaurant. Oldest first. */
export function outstandingTransfers(invoices: any[], receipts: ReceiptRow[], now = new Date()) {
  const got = new Map<string, number>();
  for (const r of receipts) for (const l of r.lines ?? []) got.set(r.transferId, (got.get(r.transferId) ?? 0) + l.good + l.damaged);
  return invoices
    .filter((i) => isTransfer(i) && ["DISPATCHED", "PARTIALLY_RECEIVED"].includes(i.status))
    .map((i) => {
      const items: DispatchLine[] = (i.dispatchedItems ?? []) as DispatchLine[];
      const sent = r3(items.reduce((a, l) => a + l.pieces, 0)); const received = r3(got.get(String(i.id)) ?? 0);
      const outstanding = Math.max(0, r3(sent - received));
      const value = r2(items.reduce((a, l) => a + l.pieces * l.unitPrice, 0) * (sent ? outstanding / sent : 0));
      const days = Math.max(0, Math.floor((+now - +new Date(i.dispatchedAt ?? i.createdAt)) / 86_400_000));
      return { id: String(i.id), invoiceNo: i.invoiceNo, toName: i.toName, status: i.status, dispatchedAt: i.dispatchedAt ?? null, dispatchedByName: i.dispatchedByName ?? null, daysOut: days, overdue: days >= OVERDUE_DAYS, sentPieces: sent, receivedPieces: received, outstandingPieces: outstanding, outstandingValue: value };
    })
    .sort((a, b) => b.daysOut - a.daysOut || String(a.invoiceNo).localeCompare(String(b.invoiceNo)));
}

export function discrepancySummary(rows: { status: string; type: string; value?: number | null; createdAt: Date | string; qty: number }[], now = new Date()) {
  const open = rows.filter((r) => r.status === "OPEN");
  const byType: Record<string, { count: number; value: number }> = {};
  for (const r of open) { const t = (byType[r.type] ??= { count: 0, value: 0 }); t.count++; t.value = r2(t.value + (r.value ?? 0)); }
  const oldest = open.reduce((m, r) => Math.max(m, Math.floor((+now - +new Date(r.createdAt)) / 86_400_000)), 0);
  return { open: open.length, resolved: rows.length - open.length, openValue: r2(open.reduce((a, r) => a + (r.value ?? 0), 0)), byType, oldestOpenDays: oldest };
}
