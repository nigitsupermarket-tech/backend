import assert from "node:assert/strict";
import { outOfStockIds } from "../src/lib/restaurantMenuStock";

const stock = new Map<string, any>([
  ["beer", { id: "beer", name: "Beer", unit: "pcs", qty: 0 }],
  ["wine", { id: "wine", name: "Wine", unit: "pcs", qty: 5 }],
  ["flour", { id: "flour", name: "Flour", unit: "kg", qty: 0.1 }],
  ["cheese", { id: "cheese", name: "Cheese", unit: "kg", qty: 4 }],
]);
const recipes: any[] = [
  { id: "r1", itemId: "pizza", version: 1, effectiveFrom: "2026-01-01", lines: [{ stockItemId: "flour", stockItemName: "Flour", qty: 250, unit: "g", wastagePct: 0 }, { stockItemId: "cheese", stockItemName: "Cheese", qty: 100, unit: "g", wastagePct: 0 }] },
  { id: "r2", itemId: "salad", version: 1, effectiveFrom: "2026-01-01", lines: [{ stockItemId: "cheese", stockItemName: "Cheese", qty: 50, unit: "g", wastagePct: 0 }] },
];
const items: any[] = [
  { id: "beerItem", trackingMode: "DIRECT_STOCK_TRACKED", directStockItemId: "beer" },                       // zero stock -> out
  { id: "wineItem", trackingMode: "DIRECT_STOCK_TRACKED", directStockItemId: "wine", directQtyPerSale: 6 },    // one sale needs 6, has 5 -> out
  { id: "wineGlass", trackingMode: "DIRECT_STOCK_TRACKED", directStockItemId: "wine", directQtyPerSale: 1 },   // fine
  { id: "pizza", trackingMode: "RECIPE_TRACKED" },                                                             // flour short -> out
  { id: "salad", trackingMode: "RECIPE_TRACKED" },                                                             // fine
  { id: "newDish", trackingMode: "RECIPE_TRACKED" },                                                           // no recipe yet -> never hidden
  { id: "untracked" },                                                                                         // not inventory tracked -> never hidden
  { id: "ghost", trackingMode: "DIRECT_STOCK_TRACKED", directStockItemId: "missing" },                         // stock item gone -> never hidden
];
const gone = outOfStockIds(items, recipes, stock, new Date("2026-06-01"));
assert.deepEqual([...gone].sort(), ["beerItem", "pizza", "wineItem"]);
assert.equal(outOfStockIds([], recipes, stock).size, 0);
console.log("restaurantMenuStock: all tests passed");
