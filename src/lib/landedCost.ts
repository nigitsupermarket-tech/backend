// backend/src/lib/landedCost.ts
//
// Pure landed-cost engine: converts supplier (FOB) cost to NGN, spreads each
// surcharge across the PO lines by its allocation method, and derives the true
// cost per piece / per pack plus a suggested selling price and margin.
// No I/O, so the frontend and the PO controller share identical numbers.

export type AllocMethod = "WEIGHT" | "VALUE" | "VOLUME" | "PER_UNIT" | "PER_PACK" | "EQUAL";

export interface LCItem {
  key: string;
  pieces: number;        // total pieces on the PO line
  unitCost: number;      // supplier cost per piece, in PO currency
  piecesPerUnit: number; // pieces in one pack/carton
  weightKg?: number;     // per piece
  volumeCbm?: number;    // per piece
  currentPrice?: number; // live selling price per piece, to show margin against
}
export interface LCSurcharge { name: string; method: AllocMethod; amountNgn: number }
export interface PricingRule { markupPct?: number; marginPct?: number; roundTo?: number }

const r2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

/** Split `amount` by `weights`, 2dp, summing EXACTLY to the amount (largest remainder). */
export function allocate(amount: number, weights: number[]): number[] {
  const n = weights.length;
  if (n === 0) return [];
  const cents = Math.round(amount * 100);
  let w = weights.map((x) => (Number.isFinite(x) && x > 0 ? x : 0));
  let total = w.reduce((a, b) => a + b, 0);
  if (total === 0) { w = w.map(() => 1); total = n; }
  const exact = w.map((x) => (cents * x) / total);
  const floors = exact.map(Math.floor);
  let left = cents - floors.reduce((a, b) => a + b, 0);
  const order = exact.map((e, i) => ({ i, frac: e - floors[i] })).sort((a, b) => b.frac - a.frac || a.i - b.i);
  for (let k = 0; left > 0; k = (k + 1) % n, left--) floors[order[k].i] += 1;
  return floors.map((c) => c / 100);
}

export function suggestPrice(landed: number, rule: PricingRule = {}): number {
  const roundTo = rule.roundTo && rule.roundTo > 0 ? rule.roundTo : 1;
  let raw: number;
  if (rule.marginPct !== undefined) {
    if (rule.marginPct >= 100) throw new Error("Margin must be below 100%");
    raw = landed / (1 - rule.marginPct / 100);
  } else {
    raw = landed * (1 + (rule.markupPct ?? 0) / 100);
  }
  return Math.ceil(raw / roundTo - 1e-9) * roundTo;
}

function weightsFor(method: AllocMethod, items: LCItem[], fobNgn: number[]): number[] {
  const by = (f: (i: LCItem, idx: number) => number) => items.map(f);
  let w: number[];
  switch (method) {
    case "WEIGHT": w = by((i) => i.pieces * (i.weightKg ?? 0)); break;
    case "VOLUME": w = by((i) => i.pieces * (i.volumeCbm ?? 0)); break;
    case "PER_UNIT": w = by((i) => i.pieces); break;
    case "PER_PACK": w = by((i) => (i.piecesPerUnit > 0 ? i.pieces / i.piecesPerUnit : 0)); break;
    case "EQUAL": w = by(() => 1); break;
    default: w = fobNgn; // VALUE
  }
  // A method with no usable data (e.g. WEIGHT with no weights) falls back to value.
  if (method !== "VALUE" && method !== "EQUAL" && w.every((x) => !(x > 0))) return fobNgn;
  return w;
}

export function computeLandedCost(input: {
  items: LCItem[];
  rate: number; // NGN per 1 unit of PO currency
  surcharges: LCSurcharge[];
  pricing?: PricingRule;
}) {
  const { items, rate, surcharges, pricing } = input;
  const fobNgn = items.map((i) => r2(i.pieces * i.unitCost * rate));
  const alloc = items.map(() => 0);
  for (const s of surcharges) {
    const parts = allocate(s.amountNgn, weightsFor(s.method, items, fobNgn));
    parts.forEach((p, i) => (alloc[i] = r2(alloc[i] + p)));
  }

  const lines = items.map((i, idx) => {
    const pieces = i.pieces > 0 ? i.pieces : 0;
    const per = (n: number) => (pieces > 0 ? n / pieces : 0);
    const fobPerPiece = per(fobNgn[idx]);
    const landedTotal = fobNgn[idx] + alloc[idx];
    const landedPerPiece = per(landedTotal);
    const price = pricing ? suggestPrice(landedPerPiece, pricing) : undefined;
    const compare = i.currentPrice ?? price;
    return {
      key: i.key,
      pieces,
      fobNgnTotal: fobNgn[idx],
      fobPerPiece,
      allocatedNgn: alloc[idx],
      allocatedPerPiece: per(alloc[idx]),
      landedTotal: r2(landedTotal),
      landedPerPiece,
      landedPerUnit: landedPerPiece * (i.piecesPerUnit > 0 ? i.piecesPerUnit : 1),
      suggestedPrice: price,
      marginPct: compare && compare > 0 ? ((compare - landedPerPiece) / compare) * 100 : undefined,
      markupPct: compare && landedPerPiece > 0 ? ((compare - landedPerPiece) / landedPerPiece) * 100 : undefined,
    };
  });

  const fobForeign = r2(items.reduce((s, i) => s + i.pieces * i.unitCost, 0));
  const fobTotal = r2(fobNgn.reduce((a, b) => a + b, 0));
  const surchargeNgn = r2(surcharges.reduce((s, x) => s + x.amountNgn, 0));
  const pieces = items.reduce((s, i) => s + (i.pieces > 0 ? i.pieces : 0), 0);
  return {
    lines,
    totals: {
      fobForeign,
      fobNgn: fobTotal,
      surchargeNgn,
      landedNgn: r2(fobTotal + surchargeNgn),
      upliftPct: fobTotal > 0 ? (surchargeNgn / fobTotal) * 100 : 0,
      pieces,
      avgOverheadPerPiece: pieces > 0 ? surchargeNgn / pieces : 0,
    },
  };
}
