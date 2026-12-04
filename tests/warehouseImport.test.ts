// Run: npx tsx tests/warehouseImport.test.ts
// Spreadsheet import (old warehouse stock sheet + store product sheet) and export columns.
import assert from "node:assert/strict";
import {
  parseSheet, normalizeStockRows, isNonStock, buildIndex, matchProduct, suggestCategories, groupKey,
  defaultSelection, planStockImport, normalizeProductRows, planCatalogImport,
} from "../src/lib/importEngine";
import { PRODUCT_COLUMNS, productToRow, stockToRows, toBuffer } from "../src/lib/exports";
import * as XLSX from "xlsx";

const CAT_WINE = "69e5aa4f40cdaab22a0a1b02";
const CAT_SNACK = "69e5aa3e40cdaab22a0a1af4";

// ── the old warehouse sheet: title rows above the header, codes as text ──────
const legacy: unknown[][] = [
  [null, null, "NIGIT TRIPLE INDUSTRY LTD"],
  [],
  ["SN", "Itemcode", "Description", "Qty", "SellingPrice", "Group"],
  [1, "000001", "TEST", 9960, 500000, "General"],
  [2, "8033897920368", " CASA GRAZIA RED WINE PER MARI NERO DAVOLA 75CL ", 6, 37500, "WINE"],
  [3, "7846001163", "PEZZELLA GROUND HAZELNUT 30G", 12, 3150, "DRY SNACK & FRUIT"],
  [4, "010705202530", "ASSORTED CHEESE FIRST SALT X KG", 19.803, 30000, "FROZEN DIARY PRODUCT "],
  [5, "0102", "SAN GIORGIO ROLLS 80G", 0, 127800, "CAKE"],
  [6, "9999", "SWEET ROASTED ALMOND 45 GR", 94, 1000, "DRY SNACK & FRUIT"],
  [7, "9999", "DUPLICATE CODE ITEM", 5, 10, "WINE"],
  [8, "1234", "BROKEN QTY ITEM", "abc", 10, "WINE"],
  [9, "002009", "LOGISTICS AND DELIVERY BY KG", 0, 1700, "NA"],
  [10, "5555", "", 3, 10, "WINE"],
  [11, "6666", "NEGATIVE ITEM", -4, 10, "WINE"],
];
const parsed = parseSheet(legacy);
assert.equal(parsed.template, "WAREHOUSE_STOCK");
assert.equal(parsed.rows.length, 11);
assert.equal((parsed.rows[0] as any).__row, 4, "1-based sheet row numbers (header was row 3)");
assert.throws(() => parseSheet([["a", "b"], [1, 2]]), /recogni[sz]e|columns/i);

const rows = normalizeStockRows(parsed.rows);
const byNo = (n: number) => rows.find((r) => r.rowNo === n)!;
assert.equal(byNo(5).name, "CASA GRAZIA RED WINE PER MARI NERO DAVOLA 75CL", "trimmed");
assert.equal(byNo(5).code, "8033897920368");
assert.equal(byNo(4).code, "000001", "leading zeros survive");
assert.equal(byNo(7).qty, 19.803, "kg stock keeps its decimals");
assert.equal(groupKey("FROZEN DIARY PRODUCT "), "FROZEN DIARY PRODUCT", "trailing space doesn't make a new group");
assert.ok(byNo(4).flags.includes("NON_STOCK"), "TEST");
assert.ok(byNo(12).flags.includes("NON_STOCK"), "logistics");
assert.ok(byNo(8).flags.includes("ZERO_QTY"));
assert.ok(byNo(10).flags.includes("DUPLICATE_CODE"), "second use of code 9999");
assert.ok(!byNo(9).flags.includes("DUPLICATE_CODE"), "first use is fine");
assert.ok(rows.find((r) => r.name === "BROKEN QTY ITEM")!.flags.includes("BAD_QTY"));
assert.ok(rows.find((r) => r.name === "NEGATIVE ITEM")!.flags.includes("BAD_QTY"));
assert.ok(rows.find((r) => r.code === "5555")!.flags.includes("NO_NAME"));
for (const n of ["TEST", "LOGISTICS/DELIVERY", "TRANSPORT", "RENT OF COOLING VAN", "CERTIFICATE SANITARY (DDPP)", "CUSTOM CLEARANCE ABUJA", "AIIR FREIGHT FRANCE TO NIGERIA", "TRANSPORT/DELIVERY IN FRANCE"])
  assert.ok(isNonStock(n), n);
for (const n of ["LINES INTERVALLO SANITARY PADS EXTRA PROTECTION 28S", "FROZEN CHEESE EMMENTAL BLOCK KG", "ISOTHERMIC BOX", "TESTA ROSSA PASTA"])
  assert.ok(!isNonStock(n), n);

// ── matching against the product list ────────────────────────────────────────
const products = [
  { id: "P1", name: "CASA GRAZIA RED WINE PER MARI NERO DAVOLA 75CL", sku: "CASGRARE-88310", barcode: "8033897920368", categoryId: CAT_WINE },
  { id: "P2", name: "Pezzella Ground Hazelnut 30g", sku: "PEZ-1", barcode: "007846001163", categoryId: CAT_SNACK },   // stored WITH the zeros
  { id: "P3", name: "SWEET ROASTED ALMOND 45 GR", sku: "S-92269", barcode: "8423371002466", categoryId: CAT_SNACK },
  { id: "P4", name: "Twin A", sku: "TWA", barcode: "111", categoryId: CAT_WINE },
  { id: "P5", name: "TWIN-A", sku: "TWA2", barcode: "222", categoryId: CAT_WINE },
];
const idx = buildIndex(products);
assert.deepEqual(matchProduct(idx, { code: "8033897920368", name: "x" }), { productId: "P1", by: "barcode" });
assert.deepEqual(matchProduct(idx, { code: "S-92269", name: "x" }), { productId: "P3", by: "sku" });
assert.deepEqual(matchProduct(idx, { code: "7846001163", name: "x" }), { productId: "P2", by: "barcode-no-zeros" }, "zeros dropped by the old system");
assert.deepEqual(matchProduct(idx, { code: "0000", name: "sweet roasted ALMOND 45gr" }), { productId: "P3", by: "name" });
assert.deepEqual(matchProduct(idx, { code: "0000", name: "Twin a" }), { ambiguous: 2 }, "two products share that name → never guess");
assert.equal(matchProduct(idx, { code: "000", name: "Nothing like it" }), null);
assert.equal(matchProduct(idx, { code: "", name: "" }), null);

// ── category suggestions from rows that already matched ──────────────────────
const sugg = suggestCategories([
  { group: "WINE", categoryId: CAT_WINE }, { group: "WINE", categoryId: CAT_WINE }, { group: "WINE", categoryId: CAT_WINE }, { group: "WINE ", categoryId: CAT_SNACK },
  { group: "COOKING SAUCE", categoryId: CAT_WINE }, { group: "COOKING SAUCE", categoryId: CAT_SNACK }, { group: "COOKING SAUCE", categoryId: "69e5aa4a40cdaab22a0a1afe" },
  { group: "CAKE", categoryId: null },
]);
assert.equal(sugg["WINE"].categoryId, CAT_WINE);
assert.equal(sugg["WINE"].share, 0.75);
assert.equal(sugg["WINE"].matched, 4);
assert.ok(sugg["COOKING SAUCE"].share < 0.6, "a scattered group is reported with its low share so the UI can ask a human");
assert.equal(sugg["CAKE"], undefined, "no matched products → no suggestion");

// ── what gets imported ───────────────────────────────────────────────────────
const withMatch = rows.map((r) => ({ ...r, match: matchProduct(idx, { code: r.code, name: r.name }) }));
const sel = defaultSelection(withMatch);
assert.ok(!sel.includes(4), "TEST is not selected by default");
assert.ok(!sel.includes(12), "logistics is not selected by default");
assert.ok(!sel.includes(8), "unmatched and zero stock is not selected by default");
assert.ok(sel.includes(5) && sel.includes(6) && sel.includes(7) === true && sel.includes(9));

const taken = { skus: new Set(products.map((p) => p.sku)), slugs: new Set<string>() };
const plan = planStockImport(withMatch, {
  selected: [5, 6, 7, 9, 10, 11], createMissing: true, usePriceForNew: true,
  categoryMap: { "DRY SNACK & FRUIT": CAT_SNACK, WINE: CAT_WINE }, defaultCategoryId: null,
}, taken, new Date("2026-12-02T00:00:00Z"));
// rows 5 (P1), 6 (P2 by zero-stripped code), 9 (P3 by sku? "9999" no → by name) are matched; 7 (cheese) has no category; 10 duplicate; 11 broken
assert.deepEqual(plan.openings.filter((o) => o.productId).map((o) => [o.rowNo, o.productId, o.qty]), [[5, "P1", 6], [6, "P2", 12], [9, "P3", 94]]);
assert.ok(plan.problems.some((p) => /FROZEN DIARY PRODUCT/.test(p)), "a group with no category blocks the import with its name");
assert.ok(plan.skipped.some((s) => s.rowNo === 10 && /duplicate/i.test(s.reason)));
assert.ok(plan.skipped.some((s) => s.rowNo === 11 && /quantity/i.test(s.reason)));
assert.equal(plan.openings[0].batchNo, "OPENING-20261202");
assert.equal(plan.totals.pieces, 6 + 12 + 94);

const plan2 = planStockImport(withMatch, {
  selected: [5, 7], createMissing: true, usePriceForNew: true, categoryMap: { "FROZEN DIARY PRODUCT": CAT_WINE }, defaultCategoryId: null,
}, taken, new Date("2026-12-02T00:00:00Z"));
assert.deepEqual(plan2.problems, []);
assert.equal(plan2.creates.length, 1);
const c = plan2.creates[0];
assert.equal(c.name, "ASSORTED CHEESE FIRST SALT X KG");
assert.equal(c.barcode, "010705202530");
assert.equal(c.categoryId, CAT_WINE);
assert.equal(c.price, 30000, "old sheet price is kept for NEW products when the admin asks for it");
assert.match(c.sku, /^[A-Z0-9]{1,8}-[0-9A-F]{5}$/);
assert.equal(c.slug, "assorted-cheese-first-salt-x-kg");
const op = plan2.openings.find((o) => o.rowNo === 7)!;
assert.equal(op.productId, null);
assert.equal(op.createIndex, 0);
assert.equal(op.qty, 19.803);
const free = planStockImport(withMatch, { selected: [7], createMissing: true, usePriceForNew: false, categoryMap: { "FROZEN DIARY PRODUCT": CAT_WINE } }, taken, new Date("2026-12-02T00:00:00Z"));
assert.equal(free.creates[0].price, 0, "without the option new products get no price");
const noCreate = planStockImport(withMatch, { selected: [7], createMissing: false, usePriceForNew: false, categoryMap: {} }, taken, new Date("2026-12-02T00:00:00Z"));
assert.equal(noCreate.creates.length, 0);
assert.ok(noCreate.skipped.some((s) => /not in the product list/i.test(s.reason)));
// matched row with zero qty creates no batch but is not an error
const zero = planStockImport([{ ...withMatch.find((r) => r.rowNo === 5)!, qty: 0 }], { selected: [5], createMissing: false, usePriceForNew: false, categoryMap: {} }, taken, new Date("2026-12-02T00:00:00Z"));
assert.equal(zero.openings.length, 0);
assert.equal(zero.problems.length, 0);
// two new rows with the same name never produce the same slug/sku
const twin = planStockImport([
  { ...withMatch.find((r) => r.rowNo === 7)!, rowNo: 100, code: "A1", match: null },
  { ...withMatch.find((r) => r.rowNo === 7)!, rowNo: 101, code: "A2", match: null },
], { selected: [100, 101], createMissing: true, usePriceForNew: false, categoryMap: { "FROZEN DIARY PRODUCT": CAT_WINE } }, taken, new Date("2026-12-02T00:00:00Z"));
assert.notEqual(twin.creates[0].slug, twin.creates[1].slug);
assert.notEqual(twin.creates[0].sku, twin.creates[1].sku);
// shelf + line columns carry through
const placed = planStockImport([{ ...withMatch.find((r) => r.rowNo === 5)!, shelf: "A", line: "3", batchNo: "LOT9", expiry: "2027-05-01" }],
  { selected: [5], createMissing: false, usePriceForNew: false, categoryMap: {} }, taken, new Date("2026-12-02T00:00:00Z"));
assert.deepEqual([placed.openings[0].shelf, placed.openings[0].line, placed.openings[0].batchNo, placed.openings[0].expiry], ["A", "3", "LOT9", "2027-05-01"]);

// ── the store product sheet ──────────────────────────────────────────────────
const sheet: unknown[][] = [
  ["name", "slug", "sku", "barcode", "description", "price", "costPrice", "stockQuantity", "categoryId", "brandId", "status", "tags", "images", "netWeight", "unitsPerCarton", "origin", "isHalal", "allergens"],
  ["Casa Grazia Red", "casa-grazia-red", "CASGRARE-88310", "8033897920368", "Nice wine", 37500, 20000, 6, CAT_WINE, null, "ACTIVE", null, null, "75cl", 6, "Italy", true, null],
  ["Brand New Biscuit", "brand-new-biscuit", "BNB-1", "5000000000017", null, 900, null, 40, CAT_SNACK, null, "ACTIVE", "snack,biscuit", '["https://cdn.x.com/a.jpg"]', "200g", 12, null, false, '["Gluten"]'],
  ["Bad Category", "bad-category", "BC-1", "5000000000024", null, 100, null, 1, "not-an-id", null, "ACTIVE", null, null, null, null, null, false, null],
];
const ps = parseSheet(sheet);
assert.equal(ps.template, "PRODUCTS_SHEET");
const cr = normalizeProductRows(ps.rows);
assert.equal(cr.length, 3);
assert.equal(cr[1].input.unitsPerCarton, 12);
assert.deepEqual(cr[1].input.tags, ["snack", "biscuit"]);
assert.deepEqual(cr[1].input.images, ["https://cdn.x.com/a.jpg"], "JSON arrays in cells are understood");
assert.deepEqual(cr[1].input.allergens, ["Gluten"]);
assert.ok(!("price" in cr[1].input) && !("stockQuantity" in cr[1].input) && !("status" in cr[1].input), "price, stock and status columns are never imported as product edits");
assert.equal(cr[1].price, 900, "…but the sheet price is remembered for NEW products");
assert.match(cr[2].error ?? "", /category/i);

const existing = [
  { id: "P1", name: "Casa Grazia Red", sku: "CASGRARE-88310", barcode: "8033897920368", categoryId: CAT_WINE, origin: null, netWeight: "70cl", unitsPerCarton: null, tags: [], allergens: [], isHalal: false },
];
const cat = planCatalogImport(cr, buildIndex(existing), new Map(existing.map((e) => [e.id, e])), {
  selected: [2, 3, 4], mode: "FILL_BLANKS", usePriceForNew: false, validCategoryIds: new Set([CAT_WINE, CAT_SNACK]), validBrandIds: new Set(),
}, { skus: new Set(["CASGRARE-88310"]), slugs: new Set(["casa-grazia-red"]) });
const up = cat.updates.find((u) => u.productId === "P1")!;
assert.deepEqual(up.changes.map((x) => x.field).sort(), ["description", "isHalal", "origin", "unitsPerCarton"], "fill-blanks fills only empty fields (netWeight 70cl is kept)");
assert.equal(cat.creates.length, 1);
assert.equal(cat.creates[0].name, "Brand New Biscuit");
assert.equal(cat.creates[0].price, 0);
assert.equal(cat.creates[0].status ?? "DRAFT", "DRAFT");
assert.ok(cat.skipped.some((s) => s.rowNo === 4));
const over = planCatalogImport(cr, buildIndex(existing), new Map(existing.map((e) => [e.id, e])), {
  selected: [2], mode: "OVERWRITE", usePriceForNew: false, validCategoryIds: new Set([CAT_WINE]), validBrandIds: new Set(),
}, { skus: new Set(), slugs: new Set() });
assert.ok(over.updates[0].changes.some((x) => x.field === "netWeight" && x.from === "70cl" && x.to === "75cl"));
const createOnly = planCatalogImport(cr, buildIndex(existing), new Map(existing.map((e) => [e.id, e])), {
  selected: [2, 3], mode: "CREATE_ONLY", usePriceForNew: true, validCategoryIds: new Set([CAT_WINE, CAT_SNACK]), validBrandIds: new Set(),
}, { skus: new Set(["CASGRARE-88310"]), slugs: new Set() });
assert.equal(createOnly.updates.length, 0);
assert.equal(createOnly.creates[0].price, 900, "usePriceForNew carries the sheet price onto new products only");

// ── export: products use the store's own columns, and re-import cleanly ──────
assert.equal(PRODUCT_COLUMNS.length, 41);
assert.deepEqual(PRODUCT_COLUMNS.slice(0, 7), ["name", "slug", "sku", "barcode", "description", "shortDescription", "price"]);
assert.equal(PRODUCT_COLUMNS[40], "variations");
const row = productToRow({ name: "Rice", slug: "rice", sku: "R-1", barcode: "123456", description: "", price: 10, tags: ["a", "b"], images: ["https://x/y.jpg"], isHalal: true, categoryId: CAT_WINE, variations: [] });
assert.equal(row.tags, "a,b");
assert.equal(row.images, '["https://x/y.jpg"]');
assert.equal(row.variations, "[]");
assert.equal(row.isHalal, true);
const buf = toBuffer(PRODUCT_COLUMNS, [row], "Products", "xlsx");
const back = XLSX.read(buf, { type: "buffer" });
const aoa = XLSX.utils.sheet_to_json<unknown[]>(back.Sheets["Products"], { header: 1 }) as unknown[][];
assert.equal(parseSheet(aoa).template, "PRODUCTS_SHEET");
assert.equal(normalizeProductRows(parseSheet(aoa).rows)[0].input.name, "Rice");
// csv
const csv = toBuffer(["a", "b"], [{ a: "x,y", b: 'he said "hi"' }], "S", "csv").toString("utf8");
assert.equal(csv.replace(/\r\n/g, "\n").trim(), 'a,b\n"x,y","he said ""hi"""');
// stock export hides cost unless allowed
const stockRows = (ok: boolean) => stockToRows([{ sku: "S1", productName: "Foam", batchNo: "B1", locationName: "Central", shelf: "A", line: "3", qty: 5, costNgn: 12, expiryDate: new Date("2027-01-31T00:00:00Z"), status: "ACTIVE" } as any], ok);
assert.equal(stockRows(true)[0]["Cost per piece (NGN)"], 12);
assert.ok(!("Cost per piece (NGN)" in stockRows(false)[0]), "cost-blind roles never get cost in an export");
assert.equal(stockRows(true)[0]["Shelf / line"], "A-3");
assert.equal(stockRows(true)[0]["Expiry"], "2027-01-31");

console.log("warehouseImport: all tests passed");
