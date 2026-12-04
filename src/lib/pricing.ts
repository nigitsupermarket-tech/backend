// backend/src/lib/pricing.ts
// Admin pricing rules → selling price per piece from a PO's landed cost.
// Pure: the controller loads rules/products, this decides the numbers.
export type PriceMethod = "MARKUP_PERCENT" | "MARGIN_PERCENT" | "FIXED_AMOUNT";
export const PRICE_METHODS: PriceMethod[] = ["MARKUP_PERCENT", "MARGIN_PERCENT", "FIXED_AMOUNT"];

export interface Rule {
  id?: string; name: string; method: PriceMethod; value: number; roundTo: number;
  categoryId?: string | null; isDefault?: boolean; isActive?: boolean;
}
export interface PriceLineOut {
  productId: string; sku: string; name: string; landedCostNgn: number;
  ruleId?: string | null; ruleName: string; method: PriceMethod; value: number; roundTo: number;
  price: number; marginPct: number; currentPrice?: number | null;
}
export interface Override { ruleId?: string; method?: PriceMethod; value?: number; roundTo?: number }

const r2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

// ── who a rule applies to: an outlet (supermarket, restaurant, any customer) ─
/**
 * The price-list key for an outlet. The supermarket keeps the plain "SUPERMARKET" channel — that is
 * the one that also lands in the store's own price. Every other outlet gets its own list.
 */
export const outletChannel = (o: { id: string; type: string }): string => (o.type === "SUPERMARKET" ? "SUPERMARKET" : `${o.type}:${o.id}`);

/** A rule made for an outlet applies to that outlet only; an older rule (no outlet) applies to its channel type. */
export const ruleAppliesTo = (r: { outletId?: string | null; channel?: string | null }, target: { outletId?: string | null; type: string }): boolean =>
  r.outletId ? r.outletId === target.outletId : (r.channel ?? "SUPERMARKET") === target.type;

export function validateRule(r: { name?: string; method?: string; value?: number; roundTo?: number }): string | null {
  if (!r.name || !String(r.name).trim()) return "Rule name is required";
  if (!PRICE_METHODS.includes(r.method as PriceMethod)) return "Unknown pricing method";
  const v = Number(r.value);
  if (!Number.isFinite(v) || v < 0) return "Value must be 0 or more";
  if (r.method === "MARGIN_PERCENT" && v >= 100) return "Margin must be below 100%";
  if (r.method === "FIXED_AMOUNT" && !(v > 0)) return "A fixed amount must be greater than 0";
  const rt = Number(r.roundTo ?? 0);
  if (!Number.isFinite(rt) || rt < 0) return "Rounding must be 0 or more";
  return null;
}

/** Selling price per piece, rounded UP to the rule's step (or to 2dp when the step is 0). */
export function priceFor(landed: number, rule: { method: PriceMethod; value: number; roundTo: number }): number {
  if (!(landed > 0)) throw new Error("Landed cost must be greater than 0");
  let raw: number;
  if (rule.method === "MARGIN_PERCENT") raw = landed / (1 - rule.value / 100);
  else if (rule.method === "FIXED_AMOUNT") raw = landed + rule.value;
  else raw = landed * (1 + rule.value / 100);
  const step = rule.roundTo > 0 ? rule.roundTo : 0;
  return step ? Math.ceil(raw / step - 1e-9) * step : r2(raw);
}

/** Profit as a percentage of the selling price. */
export const marginPct = (price: number, cost: number) => (price > 0 ? r2(((price - cost) / price) * 100) : 0);

/** Category rule first, then the default rule. Inactive rules never apply. */
export function pickRuleForProduct(rules: Rule[], categoryId?: string | null): Rule | undefined {
  const live = rules.filter((r) => r.isActive !== false);
  return (categoryId ? live.find((r) => r.categoryId && r.categoryId === categoryId) : undefined) ?? live.find((r) => r.isDefault);
}

export function buildProposalLines(
  items: { productId: string; sku: string; name: string; landedPerPiece: number; categoryId?: string | null; currentPrice?: number | null }[],
  rules: Rule[],
  overrides: Record<string, Override> = {},
): PriceLineOut[] {
  return items.map((it) => {
    if (!(it.landedPerPiece > 0)) throw new Error(`${it.name}: landed cost must be greater than 0`);
    const o = overrides[it.productId];
    let rule: Rule | undefined; let custom = false;
    if (o?.ruleId) {
      rule = rules.find((r) => r.id === o.ruleId);
      if (!rule) throw new Error(`${it.name}: that pricing rule no longer exists`);
    } else if (o?.method) {
      rule = { name: "Custom", method: o.method, value: Number(o.value), roundTo: o.roundTo ?? 10 };
      custom = true;
      const bad = validateRule(rule);
      if (bad) throw new Error(`${it.name}: ${bad}`);
    } else {
      rule = pickRuleForProduct(rules, it.categoryId);
      if (!rule) throw new Error(`${it.name}: no pricing rule applies — choose one or enter a percentage`);
    }
    const price = priceFor(it.landedPerPiece, rule);
    return {
      productId: it.productId, sku: it.sku, name: it.name, landedCostNgn: it.landedPerPiece,
      ruleId: custom ? null : rule.id ?? null, ruleName: rule.name, method: rule.method, value: rule.value, roundTo: rule.roundTo,
      price, marginPct: marginPct(price, it.landedPerPiece), currentPrice: it.currentPrice ?? null,
    };
  });
}
