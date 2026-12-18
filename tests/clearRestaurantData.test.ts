import assert from "node:assert/strict";
import { clearRestaurantData } from "../scripts/clear-restaurant-data";

const mk = () => {
  const t: Record<string, any[]> = { restaurantOrder: [{}, {}, {}], restaurantOrderEvent: [{}, {}], restaurantConsumption: [{}], restaurantRefund: [], restaurantItem: [{}, {}], restaurantCategory: [{}], restaurantTable: [{}], restaurantSetting: [{}],
    restaurantStockItem: [{ qty: 5 }, { qty: 9 }], restaurantStockMovement: [{}], restaurantStockLog: [{}], restaurantReceipt: [{}], restaurantAdjustmentRequest: [], restaurantDiscrepancy: [{}], restaurantStocktake: [{}], restaurantRecipe: [{}] };
  const db: any = new Proxy({}, { get: (_x, m: string) => ({ count: async () => t[m].length, deleteMany: async () => { t[m].length = 0; }, updateMany: async (a: any) => { t[m].forEach((r) => Object.assign(r, a.data)); } }) });
  return { t, db };
};
(async () => {
  const quiet = () => {};
  let { t, db } = mk();
  const dry = await clearRestaurantData(db, { yes: false, stockHistory: false }, quiet);
  assert.equal(t.restaurantOrder.length, 3, "a dry run deletes nothing"); assert.equal(dry[0].count, 3);
  ({ t, db } = mk());
  await clearRestaurantData(db, { yes: true, stockHistory: false }, quiet);
  assert.equal(t.restaurantOrder.length + t.restaurantOrderEvent.length + t.restaurantConsumption.length + t.restaurantRefund.length, 0, "orders and their history are gone");
  assert.equal(t.restaurantItem.length, 2, "the menu items stay"); assert.equal(t.restaurantCategory.length, 1); assert.equal(t.restaurantTable.length, 1); assert.equal(t.restaurantSetting.length, 1); assert.equal(t.restaurantRecipe.length, 1, "recipes stay");
  assert.deepEqual(t.restaurantStockItem.map((s) => s.qty), [5, 9], "stock untouched by default"); assert.equal(t.restaurantStockMovement.length, 1);
  ({ t, db } = mk());
  await clearRestaurantData(db, { yes: true, stockHistory: true }, quiet);
  assert.equal(t.restaurantStockMovement.length + t.restaurantReceipt.length + t.restaurantStocktake.length + t.restaurantDiscrepancy.length, 0, "stock history cleared on request");
  assert.deepEqual(t.restaurantStockItem.map((s) => s.qty), [0, 0], "stock quantities back to zero, items kept"); assert.equal(t.restaurantItem.length, 2);
  console.log("clearRestaurantData: all tests passed");
})().catch((e) => { console.error(e); process.exit(1); });
