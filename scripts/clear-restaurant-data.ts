// backend/scripts/clear-restaurant-data.ts
//
// Clears the restaurant's ORDER data (the test orders, their status history and everything hanging off them) and KEEPS the products.
//
//     npm run clear:restaurant                 (shows what it WOULD delete, changes nothing)
//     npm run clear:restaurant -- --yes        (really deletes)
//
// Deleted:    every order (all tickets, kitchen and bar, with their status and print counts), the history of each order (status changes,
//             discounts, refund and cancel reviews, reprints), the stock each order took out (consumption records) and the refunds.
// Kept:       the MENU (categories, dishes, prices, photos, recipes, tracking), the tables and their QR codes, the staff, the restaurant
//             settings (including the printer addresses) and the STOCK (every stock item with its quantity and history).
//
// Option      --stock-history   ALSO clear the stock history (movements, logs, receipts, adjustment requests, discrepancies, stocktakes) and
//                               set every stock item's quantity back to 0. Use it when the test orders also moved the stock and you want a clean start.
//                               The stock items themselves are kept.
//
// It cannot be undone: take a database backup first (MongoDB Atlas > Backup, or mongodump).
import "dotenv/config";

export interface ClearOptions { yes: boolean; stockHistory: boolean }
export interface ClearStep { label: string; model: string; kind: "delete" | "zero-qty" }

export const orderSteps = (): ClearStep[] => [
  { label: "orders (all tickets)", model: "restaurantOrder", kind: "delete" },
  { label: "order history (status, discounts, reviews, reprints)", model: "restaurantOrderEvent", kind: "delete" },
  { label: "stock consumed by orders", model: "restaurantConsumption", kind: "delete" },
  { label: "refunds", model: "restaurantRefund", kind: "delete" },
];
export const stockSteps = (): ClearStep[] => [
  { label: "stock movements", model: "restaurantStockMovement", kind: "delete" },
  { label: "stock logs", model: "restaurantStockLog", kind: "delete" },
  { label: "stock receipts", model: "restaurantReceipt", kind: "delete" },
  { label: "stock adjustment requests", model: "restaurantAdjustmentRequest", kind: "delete" },
  { label: "stock discrepancies", model: "restaurantDiscrepancy", kind: "delete" },
  { label: "stocktakes", model: "restaurantStocktake", kind: "delete" },
  { label: "stock quantities (set to 0, the items are kept)", model: "restaurantStockItem", kind: "zero-qty" },
];

/** Counts what is there; with `yes` deletes it. `db` is the Prisma client (or anything shaped like it, so this is testable). */
export async function clearRestaurantData(db: any, opts: ClearOptions, log: (s: string) => void = console.log) {
  const steps = [...orderSteps(), ...(opts.stockHistory ? stockSteps() : [])];
  const report: { label: string; count: number }[] = [];
  for (const st of steps) {
    const count: number = await db[st.model].count();
    report.push({ label: st.label, count });
    if (opts.yes && count) {
      if (st.kind === "delete") await db[st.model].deleteMany({});
      else await db[st.model].updateMany({ where: {}, data: { qty: 0 } });
    }
    log(`${opts.yes ? (count ? "cleared " : "nothing  ") : "would clear"}  ${String(count).padStart(6)}  ${st.label}`);
  }
  return report;
}

async function main() {
  const args = process.argv.slice(2); const opts: ClearOptions = { yes: args.includes("--yes"), stockHistory: args.includes("--stock-history") };
  const { default: prisma } = await import("../src/config/database");
  try {
    console.log(opts.yes ? "Clearing restaurant order data (the products stay)…\n" : "DRY RUN: nothing is deleted. Add --yes to really clear.\n");
    await clearRestaurantData(prisma, opts);
    const [items, cats, tables, stock] = await Promise.all([prisma.restaurantItem.count(), prisma.restaurantCategory.count(), prisma.restaurantTable.count(), prisma.restaurantStockItem.count()]);
    console.log(`\nKept: ${items} menu items, ${cats} categories, ${tables} tables, ${stock} stock items, staff and settings.`);
    if (!opts.yes) console.log("\nRun again with --yes to delete.");
  } finally { await prisma.$disconnect(); }
}
if (require.main === module) main().catch((e) => { console.error(e); process.exit(1); });
