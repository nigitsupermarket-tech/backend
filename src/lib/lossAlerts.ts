// backend/src/lib/lossAlerts.ts
// Suspicious-activity signals and the owner's loss report. These are leads to investigate, never
// findings of wrongdoing: each one says what was seen, how often, and which records to open.
import { WRITEOFF_TYPES, ADJUSTMENT_TYPES } from "./ledger";

export interface AlertConfig {
  windowDays: number;          // look-back period
  repeatedAdjustments: number; // adjustments to one product
  damageWriteoffs: number;     // damage write-offs by one person or on one product
  expiryWriteoffs: number;
  repeatedShortages: number;   // short stocktake lines at one location
  transferBurst: number;       // transfers by one person in one day
  backAndForth: number;        // times one batch moves between the same two places
  rejectedRequests: number;    // rejected requests from one person
  largeCorrectionNgn: number;  // one correction worth at least this much
  receivingDiscrepancies: number; // delivery notes where the manager's count differed
  hoursStart: number;          // operating hours, local 24h clock
  hoursEnd: number;
  tzOffsetHours: number;       // Nigeria = +1
}
export const DEFAULT_ALERTS: AlertConfig = { windowDays: 30, repeatedAdjustments: 3, damageWriteoffs: 3, expiryWriteoffs: 3, repeatedShortages: 3, transferBurst: 8, backAndForth: 2, rejectedRequests: 3, largeCorrectionNgn: 100_000, receivingDiscrepancies: 2, hoursStart: 7, hoursEnd: 19, tzOffsetHours: 1 };
export const alertConfig = (raw: unknown): AlertConfig => {
  const out: any = { ...DEFAULT_ALERTS };
  if (raw && typeof raw === "object") for (const k of Object.keys(DEFAULT_ALERTS)) { const v = Number((raw as any)[k]); if (Number.isFinite(v) && v >= 0) out[k] = v; }
  return out;
};

export interface Mv { id: string; movementNo: string; type: string; productId: string; productName: string; qty: number; performedBy: string; performedByName: string; createdAt: Date | string; batchId?: string | null; fromName?: string | null; toName?: string | null }
export interface Ap { id: string; action: string; status: string; requestedBy: string; requestedByName: string; createdAt: Date | string }
export interface GrnRow { id: string; grnNo: string; createdBy: string; createdByName: string; discrepancyPieces: number; poNumber: string; createdAt: Date | string }
export interface Alert { kind: string; severity: "info" | "warn" | "high"; title: string; detail: string; count: number; refs: string[]; productId?: string; userId?: string }

const when = (d: Date | string) => new Date(d).getTime();
const localHour = (d: Date | string, tz: number) => (new Date(d).getUTCHours() + tz + 24) % 24;
const inWindow = (d: Date | string, now: Date, days: number) => when(d) >= now.getTime() - days * 86400000;
const sev = (count: number, need: number): Alert["severity"] => (count >= need * 2 ? "high" : "warn");

export function buildAlerts(
  input: { movements: Mv[]; approvals: Ap[]; grns: GrnRow[]; costByBatch?: Record<string, number> },
  cfgRaw: unknown = null,
  now = new Date(),
): Alert[] {
  const c = alertConfig(cfgRaw);
  const mv = input.movements.filter((m) => inWindow(m.createdAt, now, c.windowDays));
  const alerts: Alert[] = [];
  const group = <T,>(xs: T[], key: (x: T) => string) => { const m = new Map<string, T[]>(); for (const x of xs) { const k = key(x); m.set(k, [...(m.get(k) ?? []), x]); } return m; };
  const refs = (xs: Mv[]) => xs.slice(0, 8).map((x) => x.movementNo);

  // repeated adjustments on one product (hand-made ones; stocktake variances are counted separately)
  for (const [pid, xs] of group(mv.filter((m) => ["ADJUSTMENT", "OPENING_BALANCE_CORRECTION", "OTHER_AUTHORIZED_ADJUSTMENT"].includes(m.type)), (m) => m.productId))
    if (xs.length >= c.repeatedAdjustments) alerts.push({ kind: "REPEATED_ADJUSTMENTS", severity: sev(xs.length, c.repeatedAdjustments), title: `${xs[0].productName}: adjusted ${xs.length} times`, detail: `${xs.length} manual adjustments in ${c.windowDays} days (net ${xs.reduce((s, x) => s + x.qty, 0)} pieces).`, count: xs.length, refs: refs(xs), productId: pid });

  // damage / expiry write-offs, per product and per person
  for (const [type, need, label] of [["DAMAGE_WRITEOFF", c.damageWriteoffs, "damage write-offs"], ["EXPIRY_WRITEOFF", c.expiryWriteoffs, "expiry write-offs"]] as const) {
    const rows = mv.filter((m) => m.type === type);
    for (const [pid, xs] of group(rows, (m) => `p:${m.productId}`)) if (xs.length >= need) alerts.push({ kind: `FREQUENT_${type}`, severity: sev(xs.length, need), title: `${xs[0].productName}: ${xs.length} ${label}`, detail: `${-xs.reduce((s, x) => s + x.qty, 0)} pieces written off in ${c.windowDays} days.`, count: xs.length, refs: refs(xs), productId: pid.slice(2) });
    for (const [uid, xs] of group(rows, (m) => `u:${m.performedBy}`)) if (xs.length >= need) alerts.push({ kind: `FREQUENT_${type}_BY_PERSON`, severity: sev(xs.length, need), title: `${xs[0].performedByName}: ${xs.length} ${label}`, detail: `Carried out by the same person across ${new Set(xs.map((x) => x.productId)).size} product(s).`, count: xs.length, refs: refs(xs), userId: uid.slice(2) });
  }

  // repeated shortages (stocktake variances that took stock away) at one location
  for (const [loc, xs] of group(mv.filter((m) => m.type === "STOCKTAKE_VARIANCE" && m.qty < 0), (m) => m.fromName ?? "—"))
    if (xs.length >= c.repeatedShortages) alerts.push({ kind: "REPEATED_SHORTAGES", severity: sev(xs.length, c.repeatedShortages), title: `${loc}: ${xs.length} stocktake shortages`, detail: `${-xs.reduce((s, x) => s + x.qty, 0)} pieces found short across ${new Set(xs.map((x) => x.productId)).size} product(s).`, count: xs.length, refs: refs(xs) });

  // unusual transfer patterns: bursts by one person in a day, and the same batch bouncing between two places
  const transfers = mv.filter((m) => m.type === "INTERNAL_TRANSFER");
  for (const [k, xs] of group(transfers, (m) => `${m.performedBy}|${new Date(m.createdAt).toISOString().slice(0, 10)}`))
    if (xs.length >= c.transferBurst) alerts.push({ kind: "TRANSFER_BURST", severity: sev(xs.length, c.transferBurst), title: `${xs[0].performedByName}: ${xs.length} transfers in one day`, detail: `On ${k.split("|")[1]}.`, count: xs.length, refs: refs(xs), userId: k.split("|")[0] });
  for (const [, xs] of group(transfers.filter((m) => m.batchId), (m) => `${m.batchId}|${[m.fromName, m.toName].sort().join("<>")}`))
    if (xs.length >= c.backAndForth + 1) alerts.push({ kind: "TRANSFER_BACK_AND_FORTH", severity: "warn", title: `${xs[0].productName}: moved ${xs.length} times between ${xs[0].fromName} and ${xs[0].toName}`, detail: "The same stock keeps moving between the same two places.", count: xs.length, refs: refs(xs), productId: xs[0].productId });

  // outside operating hours
  const off = mv.filter((m) => { const h = localHour(m.createdAt, c.tzOffsetHours); return h < c.hoursStart || h >= c.hoursEnd; });
  for (const [uid, xs] of group(off, (m) => m.performedBy)) alerts.push({ kind: "OFF_HOURS_ACTIVITY", severity: xs.length >= 5 ? "high" : "info", title: `${xs[0].performedByName}: ${xs.length} stock change(s) outside ${c.hoursStart}:00–${c.hoursEnd}:00`, detail: "Stock moved at unusual hours.", count: xs.length, refs: refs(xs), userId: uid });

  // repeated rejected requests
  const rej = input.approvals.filter((a) => a.status === "REJECTED" && inWindow(a.createdAt, now, c.windowDays));
  for (const [uid, xs] of group(rej, (a) => a.requestedBy)) if (xs.length >= c.rejectedRequests) alerts.push({ kind: "REPEATED_REJECTIONS", severity: sev(xs.length, c.rejectedRequests), title: `${xs[0].requestedByName}: ${xs.length} requests rejected`, detail: `Rejected in ${c.windowDays} days (${[...new Set(xs.map((x) => x.action))].join(", ")}).`, count: xs.length, refs: [], userId: uid });

  // large corrections (value known from the batch cost)
  for (const m of mv.filter((x) => (ADJUSTMENT_TYPES as readonly string[]).includes(x.type) && x.qty < 0)) {
    const cost = m.batchId ? input.costByBatch?.[m.batchId] : undefined;
    if (cost && -m.qty * cost >= c.largeCorrectionNgn) alerts.push({ kind: "LARGE_CORRECTION", severity: (WRITEOFF_TYPES as readonly string[]).includes(m.type) ? "high" : "warn", title: `${m.productName}: ${-m.qty} pieces removed (₦${Math.round(-m.qty * cost).toLocaleString()})`, detail: `${m.type.replace(/_/g, " ").toLowerCase()} by ${m.performedByName}.`, count: 1, refs: [m.movementNo], productId: m.productId, userId: m.performedBy });
  }

  // receiving discrepancies (manager's count differed from the delivery note)
  const gr = input.grns.filter((g) => g.discrepancyPieces > 0 && inWindow(g.createdAt, now, c.windowDays));
  for (const [uid, xs] of group(gr, (g) => g.createdBy)) if (xs.length >= c.receivingDiscrepancies) alerts.push({ kind: "RECEIVING_DISCREPANCIES", severity: sev(xs.length, c.receivingDiscrepancies), title: `${xs[0].createdByName}: ${xs.length} deliveries with a different count`, detail: `${xs.reduce((s, x) => s + x.discrepancyPieces, 0)} pieces differ in total.`, count: xs.length, refs: xs.slice(0, 8).map((x) => x.grnNo), userId: uid });

  const rank = { high: 0, warn: 1, info: 2 } as const;
  return alerts.sort((a, b) => rank[a.severity] - rank[b.severity] || b.count - a.count);
}

/** Who did what, over the window — for the owner's employee-activity view. */
export function employeeActivity(movements: Mv[], approvals: Ap[], now = new Date(), cfgRaw: unknown = null) {
  const c = alertConfig(cfgRaw);
  const by = new Map<string, any>();
  const row = (id: string, name: string) => { if (!by.has(id)) by.set(id, { userId: id, name, moves: 0, adjustments: 0, writeoffs: 0, transfers: 0, dispatches: 0, requests: 0, rejected: 0, offHours: 0 }); return by.get(id); };
  for (const m of movements) {
    if (!inWindow(m.createdAt, now, c.windowDays)) continue;
    const r = row(m.performedBy, m.performedByName); r.moves++;
    if ((ADJUSTMENT_TYPES as readonly string[]).includes(m.type)) r.adjustments++;
    if ((WRITEOFF_TYPES as readonly string[]).includes(m.type)) r.writeoffs++;
    if (m.type === "INTERNAL_TRANSFER") r.transfers++;
    if (m.type === "STORE_DISPATCH") r.dispatches++;
    const h = localHour(m.createdAt, c.tzOffsetHours); if (h < c.hoursStart || h >= c.hoursEnd) r.offHours++;
  }
  for (const a of approvals) { if (!inWindow(a.createdAt, now, c.windowDays)) continue; const r = row(a.requestedBy, a.requestedByName); r.requests++; if (a.status === "REJECTED") r.rejected++; }
  return [...by.values()].sort((a, b) => b.moves + b.requests - (a.moves + a.requests));
}
