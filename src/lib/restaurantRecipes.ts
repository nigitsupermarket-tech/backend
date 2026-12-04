// backend/src/lib/restaurantRecipes.ts
// Recipes and what an order takes out of the restaurant's own stock (pure, tested without a database).
import { RuleError } from "./restaurantLogic";
import { canConvert, convertQty, normUnit, r2, r3 } from "./restaurantUnits";

export const TRACKING_MODES = ["RECIPE_TRACKED", "DIRECT_STOCK_TRACKED", "NOT_INVENTORY_TRACKED"] as const;
export type TrackingMode = (typeof TRACKING_MODES)[number];
export const modeOf = (m: { trackingMode?: string | null }): TrackingMode => ((TRACKING_MODES as readonly string[]).includes(String(m.trackingMode)) ? (m.trackingMode as TrackingMode) : "NOT_INVENTORY_TRACKED");
/** When ingredients leave stock. ATTENDING = the kitchen has started the dish (the default); READY = when it is finished. */
export const CONSUME_STAGES = ["ATTENDING", "READY"] as const;
export const consumeStage = (s?: string | null) => ((CONSUME_STAGES as readonly string[]).includes(String(s)) ? String(s) : "ATTENDING");
const RANK: Record<string, number> = { NOT_ATTENDED: 0, ATTENDING: 1, READY: 2, SERVED: 3, CANCELLED: -1 };
/** Has the order reached the stage at which stock is used? (READY and SERVED count as having passed ATTENDING.) */
export const reachedStage = (status: string, stage: string) => (RANK[status] ?? -1) >= (RANK[stage] ?? 99) && status !== "CANCELLED";

export interface RecipeLine { stockItemId: string; stockItemName: string; qty: number; unit: string; wastagePct: number }
export interface RecipeLike { id: string; itemId: string; version: number; effectiveFrom: Date | string; lines: RecipeLine[] }
export interface StockRef { id: string; name: string; unit: string; qty: number; costPerUnit?: number | null; isActive?: boolean | null }

const fail = (m: string): never => { throw new RuleError(m, 400); };

/** Check what a manager typed for a recipe against the restaurant's own stock items. */
export function cleanRecipeLines(raw: unknown, stock: Map<string, StockRef>): RecipeLine[] {
  const arr = Array.isArray(raw) ? raw : [];
  if (!arr.length) fail("Add at least one ingredient");
  if (arr.length > 40) fail("A recipe can have at most 40 ingredients");
  const seen = new Set<string>(); const out: RecipeLine[] = [];
  for (const l of arr) {
    const s = stock.get(String(l?.stockItemId));
    if (!s || s.isActive === false) fail("An ingredient is not in the restaurant's stock list");
    if (seen.has(s!.id)) fail(`${s!.name} is listed twice`);
    seen.add(s!.id);
    const qty = Number(l?.qty);
    if (!Number.isFinite(qty) || qty <= 0 || qty > 1e6) fail(`${s!.name}: enter the quantity needed for one portion`);
    const unit = String(l?.unit ?? s!.unit).trim() || s!.unit;
    if (!canConvert(unit, s!.unit)) fail(`${s!.name}: "${unit}" cannot be converted to the stock unit "${s!.unit}" (use the same kind of unit, e.g. g with kg)`);
    const w = l?.wastagePct === undefined || l?.wastagePct === "" ? 0 : Number(l.wastagePct);
    if (!Number.isFinite(w) || w < 0 || w > 100) fail(`${s!.name}: preparation allowance must be 0 to 100%`);
    out.push({ stockItemId: s!.id, stockItemName: s!.name, qty: r3(qty), unit, wastagePct: r2(w) });
  }
  return out;
}

/** The recipe in force at `at`: the newest one that has started. Older versions stay for the orders that used them. */
export function recipeAt(recipes: RecipeLike[], itemId: string, at = new Date()): RecipeLike | null {
  const mine = recipes.filter((r) => r.itemId === itemId && +new Date(r.effectiveFrom) <= +at);
  mine.sort((a, b) => +new Date(b.effectiveFrom) - +new Date(a.effectiveFrom) || b.version - a.version);
  return mine[0] ?? null;
}

/** Stock units one portion needs of one ingredient, preparation allowance included. */
export function lineNeed(l: RecipeLine, stockUnit: string): number {
  return r3(convertQty(l.qty * (1 + l.wastagePct / 100), l.unit, stockUnit));
}
/** What one portion costs to make, from the average costs learned at receiving (null when an ingredient has no cost yet). */
export function portionCost(r: RecipeLike, stock: Map<string, StockRef>): number | null {
  let t = 0;
  for (const l of r.lines) { const s = stock.get(l.stockItemId); if (!s || s.costPerUnit == null) return null; t += lineNeed(l, s.unit) * s.costPerUnit; }
  return r2(t);
}

export interface OrderLine { itemId: string; name: string; qty: number }
export interface MenuRef { id: string; name: string; trackingMode?: string | null; directStockItemId?: string | null; directQtyPerSale?: number | null }
export interface ConsumptionLine { itemId: string; itemName: string; qty: number; mode: TrackingMode; recipeId?: string; recipeVersion?: number; stockItemId: string; stockItemName: string; qtyUsed: number; unit: string }
/**
 * What an order should take out of stock: one line per ingredient per dish, using the recipe version in force `at`.
 * Dishes that are tracked but have no recipe (or whose ingredient was archived) are reported in `skipped`, never guessed at.
 */
export function planConsumption(lines: OrderLine[], menu: Map<string, MenuRef>, recipes: RecipeLike[], stock: Map<string, StockRef>, at = new Date()) {
  const out: ConsumptionLine[] = []; const skipped: { itemId: string; itemName: string; why: string }[] = [];
  for (const o of lines) {
    const m = menu.get(o.itemId); if (!m) { skipped.push({ itemId: o.itemId, itemName: o.name, why: "The dish is no longer on the menu" }); continue; }
    const mode = modeOf(m);
    if (mode === "NOT_INVENTORY_TRACKED") continue;
    if (mode === "DIRECT_STOCK_TRACKED") {
      const s = m.directStockItemId ? stock.get(String(m.directStockItemId)) : undefined;
      if (!s) { skipped.push({ itemId: m.id, itemName: m.name, why: "Its stock item is missing" }); continue; }
      out.push({ itemId: m.id, itemName: m.name, qty: o.qty, mode, stockItemId: s.id, stockItemName: s.name, qtyUsed: r3(o.qty * (m.directQtyPerSale && m.directQtyPerSale > 0 ? m.directQtyPerSale : 1)), unit: s.unit });
      continue;
    }
    const rec = recipeAt(recipes, m.id, at);
    if (!rec) { skipped.push({ itemId: m.id, itemName: m.name, why: "No recipe yet" }); continue; }
    for (const l of rec.lines) {
      const s = stock.get(l.stockItemId);
      if (!s) { skipped.push({ itemId: m.id, itemName: `${m.name} → ${l.stockItemName}`, why: "Ingredient is missing from stock" }); continue; }
      out.push({ itemId: m.id, itemName: m.name, qty: o.qty, mode, recipeId: rec.id, recipeVersion: rec.version, stockItemId: s.id, stockItemName: s.name, qtyUsed: r3(lineNeed(l, s.unit) * o.qty), unit: s.unit });
    }
  }
  // one movement per ingredient: dishes that share an ingredient are added together
  const byStock = new Map<string, { stockItemId: string; qty: number; parts: ConsumptionLine[] }>();
  for (const l of out) { const g = byStock.get(l.stockItemId) ?? { stockItemId: l.stockItemId, qty: 0, parts: [] }; g.qty = r3(g.qty + l.qtyUsed); g.parts.push(l); byStock.set(l.stockItemId, g); }
  return { lines: out, skipped, totals: [...byStock.values()] };
}

/** Is `unit` valid text for a recipe unit? (used by the form's hint) */
export const unitHint = (stockUnit: string) => normUnit(stockUnit);
