// Builds the unified opening-stock rows: the old warehouse INVENTORY list joined to the store's product export
// with the same matching the importer uses, so what is shown here is exactly what the import will do.
// Usage: npx tsx scripts/build-opening-stock-sheet.ts <INVENTORY.xlsx> <store-products.xlsx> <out.json>
import fs from "node:fs";
import * as XLSX from "xlsx";
import { parseSheet, normalizeStockRows, buildIndex, matchProduct } from "../src/lib/importEngine";

const read = (f: string) => {
  const wb = XLSX.read(fs.readFileSync(f), { type: "buffer", cellDates: true });
  const ws = wb.Sheets[wb.SheetNames.find((n) => (XLSX.utils.sheet_to_json(wb.Sheets[n], { header: 1 }) as unknown[][]).length > 1) ?? wb.SheetNames[0]];
  return XLSX.utils.sheet_to_json<unknown[]>(ws, { header: 1, raw: true, defval: null }) as unknown[][];
};
const [inv, store, out] = process.argv.slice(2);
const stock = normalizeStockRows(parseSheet(read(inv)).rows);
const products = (parseSheet(read(store)).rows as any[]).map((r, i) => ({ id: String(i), name: String(r.name ?? ""), sku: String(r.sku ?? ""), barcode: r.barcode == null ? null : String(r.barcode), price: r.price, stock: r.stockquantity ?? r.stock ?? null }));
const ix = buildIndex(products as any);

const rows: any[] = [], skipped: any[] = [];
for (const s of stock) {
  const m: any = matchProduct(ix, { code: s.code, name: s.name });
  const p = m && "productId" in m ? products[Number(m.productId)] : null;
  const status = p ? `Matched by ${m.by}` : m && "ambiguous" in m ? `Ambiguous (${m.ambiguous} products)` : "New product (not in store list)";
  const base = { sn: s.rowNo, code: s.code, name: s.name, qty: s.qty, price: s.price, group: s.group, matched: p ? p.name : "", status };
  const reason = s.flags.includes("NON_STOCK") ? "Service or paperwork line, not goods" : s.flags.includes("NO_NAME") ? "No description" : s.flags.includes("DUPLICATE_CODE") ? "Item code repeated" : s.flags.includes("BAD_QTY") ? "Quantity is not a valid number" : !p && s.qty <= 0 ? "Not in the store list and nothing on hand" : "";
  (reason ? skipped : rows).push(reason ? { ...base, reason } : base);
}
fs.writeFileSync(out, JSON.stringify({ rows, skipped, totals: { inventoryRows: stock.length, storeProducts: products.length } }));
const by = (k: string) => rows.reduce((a: any, r) => ((a[r[k].split(" (")[0]] = (a[r[k].split(" (")[0]] ?? 0) + 1), a), {});
console.log(JSON.stringify({ inventoryRows: stock.length, storeProducts: products.length, importRows: rows.length, skipped: skipped.length, match: by("status"), pieces: rows.reduce((a: number, r) => a + r.qty, 0) }, null, 1));
