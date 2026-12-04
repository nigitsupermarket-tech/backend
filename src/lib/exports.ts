// backend/src/lib/exports.ts
// Export builders. Products use the store's own 41 columns (the same sheet the
// store exports), so a file from either app can be read by the other.
import * as XLSX from "xlsx";

export const PRODUCT_COLUMNS = [
  "name", "slug", "sku", "barcode", "description", "shortDescription", "price", "comparePrice", "costPrice",
  "stockQuantity", "lowStockThreshold", "categoryId", "brandId", "status", "isFeatured", "isNewArrival", "isOnPromotion",
  "tags", "images", "netWeight", "unitsPerCarton", "origin", "weight", "isHalal", "isOrganic", "isKosher", "isVegan",
  "isGlutenFree", "naifdaNumber", "storageInstructions", "ingredients", "allergens", "isScalable", "scaleUnit",
  "pricePerUnit", "minOrderQty", "maxOrderQty", "scaleStep", "scalePresets", "scaleWareCode", "variations",
] as const;

const json = (v: unknown) => JSON.stringify(Array.isArray(v) ? v : []);

/** One product → one sheet row. `showMoney` false blanks price/cost (for roles that may not see them). */
export function productToRow(p: Record<string, any>, showMoney = true): Record<string, any> {
  const row: Record<string, any> = {};
  for (const c of PRODUCT_COLUMNS) row[c] = p[c] ?? null;
  row.tags = Array.isArray(p.tags) ? p.tags.join(",") : p.tags ?? null;
  row.images = json(p.images);
  row.allergens = json(p.allergens);
  row.scalePresets = json(p.scalePresets);
  row.variations = Array.isArray(p.variations) ? JSON.stringify(p.variations) : "[]";
  for (const b of ["isFeatured", "isNewArrival", "isOnPromotion", "isHalal", "isOrganic", "isKosher", "isVegan", "isGlutenFree", "isScalable"])
    row[b] = !!p[b];
  if (!showMoney) { row.price = null; row.comparePrice = null; row.costPrice = null; row.pricePerUnit = null; }
  return row;
}

const day = (d?: Date | string | null) => (d ? new Date(d).toISOString().slice(0, 10) : "");

export function stockToRows(batches: any[], showCost: boolean) {
  return batches.map((b) => {
    const r: Record<string, any> = {
      "SKU": b.sku, "Product": b.productName, "Batch": b.batchNo, "Location": b.locationName,
      "Shelf / line": b.shelf && b.line ? `${b.shelf}-${b.line}` : "",
      "Qty (pieces)": b.qty, "Expiry": day(b.expiryDate), "Status": b.status,
    };
    if (showCost) r["Cost per piece (NGN)"] = b.costNgn ?? "";
    return r;
  });
}

export function movementsToRows(ms: any[]) {
  return ms.map((m) => ({
    "Date": new Date(m.createdAt).toISOString().replace("T", " ").slice(0, 16), "No": m.movementNo, "Type": m.type,
    "SKU": m.sku, "Product": m.productName, "Batch": m.batchNo ?? "", "From": m.fromName ?? "", "From shelf": m.fromBin ?? "",
    "To": m.toName ?? "", "To shelf": m.toBin ?? "", "Qty": m.qty, "By": m.performedByName, "Note": m.note ?? "",
  }));
}

const csvCell = (v: unknown) => {
  const s = v === null || v === undefined ? "" : String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export function toBuffer(columns: readonly string[], rows: Record<string, any>[], sheetName: string, format: "xlsx" | "csv"): Buffer {
  if (format === "csv") {
    const lines = [columns.map(csvCell).join(",")];
    for (const r of rows) lines.push(columns.map((c) => csvCell(r[c])).join(","));
    return Buffer.from("﻿" + lines.join("\r\n") + "\r\n", "utf8");
  }
  const ws = XLSX.utils.json_to_sheet(rows, { header: [...columns] });
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, sheetName.slice(0, 31));
  return XLSX.write(wb, { type: "buffer", bookType: "xlsx" }) as Buffer;
}
