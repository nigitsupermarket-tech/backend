// Which menu items are out of stock right now. Pure (unit-tested). Used by the public menu when the admin chose "show only products in stock".
// An item is out of stock when what ONE sale needs is more than what is on the shelf:
//  - DIRECT_STOCK_TRACKED: its stock item has less than one sale's worth (zero stock counts as out)
//  - RECIPE_TRACKED: any ingredient of its current recipe is short
//  - NOT_INVENTORY_TRACKED, no recipe yet, or a missing stock item: nothing to compare, so it is never hidden.
import { lineNeed, modeOf, recipeAt, type RecipeLike, type StockRef } from "./restaurantRecipes";

export interface MenuStockRef { id: string; trackingMode?: string | null; directStockItemId?: string | null; directQtyPerSale?: number | null }

export function outOfStockIds(items: MenuStockRef[], recipes: RecipeLike[], stock: Map<string, StockRef>, at = new Date()): Set<string> {
  const out = new Set<string>();
  for (const m of items) {
    const mode = modeOf(m);
    if (mode === "DIRECT_STOCK_TRACKED") {
      const s = m.directStockItemId ? stock.get(String(m.directStockItemId)) : undefined; if (!s) continue;
      const need = m.directQtyPerSale && m.directQtyPerSale > 0 ? m.directQtyPerSale : 1;
      if (s.qty < need) out.add(m.id);
    } else if (mode === "RECIPE_TRACKED") {
      const rec = recipeAt(recipes, m.id, at); if (!rec) continue;
      for (const l of rec.lines) { const s = stock.get(l.stockItemId); if (s && s.qty < lineNeed(l, s.unit)) { out.add(m.id); break; } }
    }
  }
  return out;
}
