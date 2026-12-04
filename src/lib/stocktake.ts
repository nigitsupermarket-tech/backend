// backend/src/lib/stocktake.ts
// Pure rules for a stocktake. A count never writes stock: it produces variances, and only an approved
// adjustment (through the normal movement ledger) changes a balance.
//
// Moving stock during a count: expectedQty is the balance when counting began and is never overwritten.
// At review the live batch balance is read again; variance is measured against the LIVE balance (the
// true system quantity), and `movedDuringCount` shows how far it drifted so the reviewer can see it.
const EPS = 1e-9;

export interface BatchRow { id: string; productId: string; sku: string; productName: string; batchNo: string; locationId: string; qty: number; binId?: string | null; shelf?: string | null; line?: string | null; costNgn?: number }
export interface Scope { locationId: string; binIds?: string[]; productIds?: string[] }

/** The batches a session should count: in the location, with stock, inside any shelf/product limits. */
export function linesToCount(batches: BatchRow[], scope: Scope) {
  return batches
    .filter((b) => b.locationId === scope.locationId && b.qty > EPS)
    .filter((b) => !scope.binIds?.length || (b.binId && scope.binIds.includes(b.binId)))
    .filter((b) => !scope.productIds?.length || scope.productIds.includes(b.productId))
    .map((b) => ({ batchId: b.id, productId: b.productId, sku: b.sku, productName: b.productName, batchNo: b.batchNo, locationId: b.locationId, binId: b.binId ?? null, shelf: b.shelf ?? null, line: b.line ?? null, expectedQty: b.qty }));
}

/** Does an operation on this batch fall inside an open session's scope? (Used to freeze counted stock.) */
export const inScope = (s: Scope, b: { locationId: string; productId: string; binId?: string | null }) =>
  s.locationId === b.locationId && (!s.productIds?.length || s.productIds.includes(b.productId)) && (!s.binIds?.length || (!!b.binId && s.binIds.includes(b.binId)));

export type VarianceKind = "UNCOUNTED" | "MATCH" | "SHORT" | "EXCESS" | "MISSING" | "UNEXPECTED";
export interface LineLike { expectedQty: number; countedQty?: number | null; unexpected?: boolean; batchId?: string | null }

export function lineVariance(l: LineLike, liveQty?: number | null) {
  const live = l.unexpected || l.batchId == null ? 0 : (liveQty ?? l.expectedQty);
  const movedDuringCount = Math.round((live - l.expectedQty) * 1e6) / 1e6;
  if (l.countedQty == null) return { kind: "UNCOUNTED" as VarianceKind, variance: 0, live, movedDuringCount };
  const variance = Math.round((l.countedQty - live) * 1e6) / 1e6;
  let kind: VarianceKind;
  if (l.unexpected || l.batchId == null) kind = "UNEXPECTED";
  else if (Math.abs(variance) < EPS) kind = "MATCH";
  else if (variance < 0) kind = l.countedQty < EPS ? "MISSING" : "SHORT";
  else kind = "EXCESS";
  return { kind, variance, live, movedDuringCount };
}

export function summarize(lines: (LineLike & { costNgn?: number })[], liveById: Record<string, number> = {}) {
  const t = { lines: lines.length, counted: 0, uncounted: 0, matched: 0, short: 0, excess: 0, missing: 0, unexpected: 0, shortPieces: 0, excessPieces: 0, netVariance: 0, movedDuringCount: 0 };
  for (const l of lines) {
    const v = lineVariance(l, l.batchId ? liveById[l.batchId] : undefined);
    if (v.kind === "UNCOUNTED") { t.uncounted++; continue; }
    t.counted++;
    if (Math.abs(v.movedDuringCount) > EPS) t.movedDuringCount++;
    if (v.kind === "MATCH") t.matched++;
    else if (v.kind === "SHORT") t.short++;
    else if (v.kind === "MISSING") t.missing++;
    else if (v.kind === "EXCESS") t.excess++;
    else t.unexpected++;
    if (v.variance < 0) t.shortPieces += -v.variance; else t.excessPieces += v.variance;
    t.netVariance += v.variance;
  }
  t.netVariance = Math.round(t.netVariance * 1e6) / 1e6;
  return t;
}

/** While a count is under way the counter must not see what the system expects. */
export function redactForCounter<T extends object>(line: T, hide: boolean): Omit<T, "expectedQty"> & { expectedQty?: number } {
  if (!hide) return line as any;
  const { expectedQty: _e, ...rest } = line as any; return rest;
}

/** Counting can be handed in only when every line has a number (0 is a valid count) — no silent skips. */
export const uncounted = (lines: LineLike[]) => lines.filter((l) => l.countedQty == null).length;

export interface AdjustmentRow { lineId: string; batchId: string | null; productId: string; productName: string; sku: string; batchNo: string | null; locationId: string; delta: number; kind: VarianceKind; explanation?: string | null; costNgn?: number }
/** What the owner is asked to approve: one adjustment per line whose count differs. Matches and uncounted lines are left alone. */
export function adjustmentsFor(lines: (LineLike & { id: string; productId: string; productName: string; sku: string; batchNo?: string | null; locationId: string; explanation?: string | null; costNgn?: number })[], liveById: Record<string, number> = {}): AdjustmentRow[] {
  const out: AdjustmentRow[] = [];
  for (const l of lines) {
    const v = lineVariance(l, l.batchId ? liveById[l.batchId] : undefined);
    if (v.kind === "UNCOUNTED" || v.kind === "MATCH") continue;
    out.push({ lineId: l.id, batchId: l.batchId ?? null, productId: l.productId, productName: l.productName, sku: l.sku, batchNo: l.batchNo ?? null, locationId: l.locationId, delta: v.variance, kind: v.kind, explanation: l.explanation ?? null, costNgn: l.costNgn });
  }
  return out;
}

/** Every variance needs a reason before it is sent for approval. */
export const missingExplanations = (rows: AdjustmentRow[]) => rows.filter((r) => !r.explanation || r.explanation.trim().length < 3);
