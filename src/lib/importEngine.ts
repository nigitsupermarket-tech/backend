// backend/src/lib/importEngine.ts
//
// Reads the two spreadsheets the business has and turns them into a plan:
//   • WAREHOUSE_STOCK — the old warehouse system's stock list (Itemcode, Description, Qty, SellingPrice, Group)
//   • PRODUCTS_SHEET  — the store's product export (name, slug, sku, barcode, … 41 columns)
// Everything here is pure (no database): the service loads products/categories, calls these
// functions, shows the plan to the admin, and applies it on approval.
import { cleanProductInput, generateSku, slugify, uniqueSlug } from "./catalog";

export type Template = "WAREHOUSE_STOCK" | "PRODUCTS_SHEET";
export type RawRow = Record<string, unknown> & { __row: number };

const key = (h: unknown) => String(h ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
const text = (v: unknown) => (v === null || v === undefined ? "" : String(v).replace(/\s+/g, " ").trim());

// ── reading the sheet ────────────────────────────────────────────────────────
const STOCK_ALIASES: Record<string, string[]> = {
  code: ["itemcode", "code", "barcode", "itemno", "sku"],
  name: ["description", "name", "item", "product", "productname"],
  qty: ["qty", "quantity", "stock", "onhand", "balance"],
  price: ["sellingprice", "price", "unitprice"],
  group: ["group", "category", "department"],
  cost: ["cost", "costprice", "unitcost"],
  batch: ["batch", "batchno", "lot", "lotno"],
  expiry: ["expiry", "expirydate", "exp", "expirationdate", "bestbefore"],
  shelf: ["shelf", "rack"],
  line: ["line", "level", "row", "bin"],
};
const pickCol = (cols: Set<string>, aliases: string[]) => aliases.find((a) => cols.has(a));

export interface ParsedSheet { template: Template; rows: RawRow[] }

/** Finds the header row (title rows above it are fine) and decides which sheet this is. */
export function parseSheet(aoa: unknown[][]): ParsedSheet {
  for (let i = 0; i < Math.min(aoa.length, 15); i++) {
    const cols = new Set((aoa[i] ?? []).map(key).filter(Boolean));
    if (cols.size < 3) continue;
    const isStock = !!pickCol(cols, STOCK_ALIASES.code) && !!pickCol(cols, STOCK_ALIASES.name) && !!pickCol(cols, STOCK_ALIASES.qty) && !cols.has("slug");
    const isProducts = cols.has("name") && (cols.has("sku") || cols.has("barcode")) && (cols.has("price") || cols.has("categoryid"));
    if (!isStock && !isProducts) continue;
    const headers = (aoa[i] as unknown[]).map(key);
    const rows: RawRow[] = [];
    for (let r = i + 1; r < aoa.length; r++) {
      const line = aoa[r] ?? [];
      if (!line.some((c) => c !== null && c !== undefined && String(c).trim() !== "")) continue;
      const o: RawRow = { __row: r + 1 };
      headers.forEach((h, c) => { if (h && !(h in o)) o[h] = line[c]; });
      rows.push(o);
    }
    return { template: isProducts && !isStock ? "PRODUCTS_SHEET" : "WAREHOUSE_STOCK", rows };
  }
  throw new Error("Could not recognise this file. Expect either the old warehouse stock list (Itemcode, Description, Qty…) or the store product export (name, sku, barcode…).");
}

// ── the old warehouse stock sheet ────────────────────────────────────────────
export type Flag = "NON_STOCK" | "BAD_QTY" | "NO_NAME" | "DUPLICATE_CODE" | "ZERO_QTY";
export interface StockRow {
  rowNo: number; code: string; name: string; qty: number; price: number | null; cost: number | null; group: string;
  batchNo: string | null; expiry: string | null; shelf: string | null; line: string | null; flags: Flag[];
}

export const groupKey = (g: unknown) => text(g).toUpperCase();

// Lines that are services or paperwork, not goods on a shelf.
const NON_STOCK = /^TEST$|\bLOGISTICS?\b|\bDELIVERY\b|^TRANSPORT\b|\bRENT OF\b|^CERTIFICATE\b|\bCUSTOMS? CLEARANCE\b|\bFREIGHT\b/i;
export const isNonStock = (name: string) => NON_STOCK.test(text(name));

const toNum = (v: unknown): number | null => {
  if (v === null || v === undefined || String(v).trim() === "") return null;
  const n = typeof v === "number" ? v : Number(String(v).replace(/,/g, "").trim());
  return Number.isFinite(n) ? n : NaN;
};
const toDay = (v: unknown): string | null => {
  if (v === null || v === undefined || String(v).trim() === "") return null;
  const d = v instanceof Date ? v : typeof v === "number" ? new Date(Math.round((v - 25569) * 86400000)) : new Date(String(v));
  return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
};

export function normalizeStockRows(raw: RawRow[]): StockRow[] {
  const cols = new Set(raw.length ? Object.keys(raw[0]) : []);
  const c = Object.fromEntries(Object.entries(STOCK_ALIASES).map(([k, a]) => [k, pickCol(cols, a)])) as Record<string, string | undefined>;
  const seen = new Set<string>();
  return raw.map((r) => {
    const flags: Flag[] = [];
    const name = text(c.name ? r[c.name] : "");
    const code = text(c.code ? r[c.code] : "");
    const q = toNum(c.qty ? r[c.qty] : null);
    const qty = q === null ? 0 : q;
    if (!name) flags.push("NO_NAME");
    if (Number.isNaN(qty) || qty < 0) flags.push("BAD_QTY");
    else if (qty === 0) flags.push("ZERO_QTY");
    if (isNonStock(name)) flags.push("NON_STOCK");
    if (code) { if (seen.has(code)) flags.push("DUPLICATE_CODE"); seen.add(code); }
    const price = toNum(c.price ? r[c.price] : null);
    const cost = toNum(c.cost ? r[c.cost] : null);
    return {
      rowNo: r.__row, code, name, qty: Number.isNaN(qty) ? 0 : qty,
      price: price === null || Number.isNaN(price) ? null : price, cost: cost === null || Number.isNaN(cost) ? null : cost,
      group: text(c.group ? r[c.group] : ""), batchNo: text(c.batch ? r[c.batch] : "") || null,
      expiry: toDay(c.expiry ? r[c.expiry] : null), shelf: text(c.shelf ? r[c.shelf] : "").toUpperCase() || null, line: text(c.line ? r[c.line] : "").toUpperCase() || null, flags,
    };
  });
}

// ── matching rows to the product list ────────────────────────────────────────
export interface CatalogProduct { id: string; name: string; sku: string; barcode?: string | null; categoryId?: string | null; [k: string]: any }
export interface Index {
  byBarcode: Map<string, string[]>; byBarcodeNoZeros: Map<string, string[]>; bySku: Map<string, string[]>; byName: Map<string, string[]>;
}
const normName = (s: unknown) => String(s ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
const noZeros = (s: string) => (/^\d+$/.test(s) ? s.replace(/^0+/, "") : "");
const push = (m: Map<string, string[]>, k: string, id: string) => { if (!k) return; const a = m.get(k); if (a) a.push(id); else m.set(k, [id]); };

export function buildIndex(products: CatalogProduct[]): Index {
  const ix: Index = { byBarcode: new Map(), byBarcodeNoZeros: new Map(), bySku: new Map(), byName: new Map() };
  for (const p of products) {
    const bc = text(p.barcode);
    push(ix.byBarcode, bc, p.id);
    push(ix.byBarcodeNoZeros, noZeros(bc), p.id);
    push(ix.bySku, text(p.sku).toUpperCase(), p.id);
    push(ix.byName, normName(p.name), p.id);
  }
  return ix;
}

export type Match = { productId: string; by: "barcode" | "sku" | "barcode-no-zeros" | "name" } | { ambiguous: number } | null;

export function matchProduct(ix: Index, q: { code: string; name: string }): Match {
  const code = text(q.code);
  const tiers: [Map<string, string[]>, string, "barcode" | "sku" | "barcode-no-zeros" | "name"][] = [
    [ix.byBarcode, code, "barcode"],
    [ix.bySku, code.toUpperCase(), "sku"],
    [ix.byBarcodeNoZeros, noZeros(code), "barcode-no-zeros"],
    [ix.byName, normName(q.name), "name"],
  ];
  for (const [m, k, by] of tiers) {
    if (!k) continue;
    const hit = m.get(k);
    if (!hit) continue;
    return hit.length === 1 ? { productId: hit[0], by } : { ambiguous: hit.length };
  }
  return null;
}

/** Group → category, by what the products that DID match already use. */
export function suggestCategories(rows: { group: string; categoryId?: string | null }[]) {
  const tally = new Map<string, Map<string, number>>();
  for (const r of rows) {
    if (!r.categoryId) continue;
    const g = groupKey(r.group);
    const t = tally.get(g) ?? new Map<string, number>();
    t.set(r.categoryId, (t.get(r.categoryId) ?? 0) + 1);
    tally.set(g, t);
  }
  const out: Record<string, { categoryId: string; share: number; matched: number }> = {};
  for (const [g, t] of tally) {
    const total = [...t.values()].reduce((a, b) => a + b, 0);
    const [categoryId, n] = [...t.entries()].sort((a, b) => b[1] - a[1])[0];
    out[g] = { categoryId, share: Math.round((n / total) * 100) / 100, matched: total };
  }
  return out;
}

// ── planning a stock import ──────────────────────────────────────────────────
export type MatchedStockRow = StockRow & { match: Match };
export interface StockImportOptions {
  selected: number[]; createMissing: boolean; usePriceForNew: boolean;
  categoryMap: Record<string, string>; defaultCategoryId?: string | null;
}
export interface NewProduct { rowNo: number; name: string; barcode: string | null; sku: string; slug: string; categoryId: string; price: number; status: "DRAFT"; description: string; [k: string]: any }
export interface Opening {
  rowNo: number; productId: string | null; createIndex: number | null; name: string; qty: number; cost: number | null;
  batchNo: string; expiry: string | null; shelf: string | null; line: string | null;
}
export interface Skipped { rowNo: number; name: string; reason: string }

/** What is ticked by default: real goods that either exist in the store or are actually on the shelf. */
export function defaultSelection(rows: MatchedStockRow[]): number[] {
  return rows
    .filter((r) => !r.flags.some((f) => ["NON_STOCK", "BAD_QTY", "NO_NAME", "DUPLICATE_CODE"].includes(f)))
    .filter((r) => (r.match && "productId" in r) || r.qty > 0)
    .map((r) => r.rowNo);
}

type Taken = { skus: Set<string>; slugs: Set<string> };

function draftProduct(base: { rowNo: number; name: string; barcode: string | null; categoryId: string; price: number; sku?: string }, taken: Taken): NewProduct {
  let sku = base.sku && !taken.skus.has(base.sku.toUpperCase()) ? base.sku.toUpperCase() : generateSku(base.name);
  while (taken.skus.has(sku)) sku = generateSku(base.name);
  taken.skus.add(sku);
  const slug = uniqueSlug(slugify(base.name), taken.slugs);
  taken.slugs.add(slug);
  return { rowNo: base.rowNo, name: base.name, barcode: base.barcode, sku, slug, categoryId: base.categoryId, price: base.price, status: "DRAFT", description: "" };
}

export function planStockImport(rows: MatchedStockRow[], opts: StockImportOptions, takenIn: Taken, today: Date) {
  const taken: Taken = { skus: new Set(takenIn.skus), slugs: new Set(takenIn.slugs) };
  const sel = new Set(opts.selected);
  const defaultBatch = `OPENING-${today.toISOString().slice(0, 10).replace(/-/g, "")}`;
  const creates: NewProduct[] = []; const openings: Opening[] = []; const skipped: Skipped[] = []; const problems: string[] = [];
  const needCategory = new Set<string>();

  for (const r of rows) {
    if (!sel.has(r.rowNo)) continue;
    const skip = (reason: string) => skipped.push({ rowNo: r.rowNo, name: r.name, reason });
    if (r.flags.includes("NO_NAME")) { skip("No description"); continue; }
    if (r.flags.includes("BAD_QTY")) { skip("Invalid quantity"); continue; }
    if (r.flags.includes("DUPLICATE_CODE")) { skip("Duplicate item code in this file"); continue; }
    const base = { rowNo: r.rowNo, name: r.name, qty: r.qty, cost: r.cost, batchNo: r.batchNo ?? defaultBatch, expiry: r.expiry, shelf: r.shelf, line: r.line };
    const m = r.match;
    if (m && "ambiguous" in m) { skip(`Matches ${m.ambiguous} products by name — fix the duplicate in the product list first`); continue; }
    if (m && "productId" in m) {
      if (r.qty > 0) openings.push({ ...base, productId: m.productId, createIndex: null });
      continue;
    }
    if (!opts.createMissing) { skip("Not in the product list"); continue; }
    const categoryId = opts.categoryMap[groupKey(r.group)] || opts.defaultCategoryId || null;
    if (!categoryId) { needCategory.add(groupKey(r.group) || "(no group)"); skip("No category chosen for its group"); continue; }
    const idx = creates.length;
    creates.push(draftProduct({ rowNo: r.rowNo, name: r.name, barcode: r.code || null, categoryId, price: opts.usePriceForNew ? r.price ?? 0 : 0 }, taken));
    if (r.qty > 0) openings.push({ ...base, productId: null, createIndex: idx });
  }
  for (const g of needCategory) problems.push(`Choose a category for the group "${g}"`);
  return {
    openings, creates, skipped, problems,
    totals: { selected: sel.size, matched: openings.filter((o) => o.productId).length, toCreate: creates.length, skipped: skipped.length, pieces: openings.reduce((a, o) => a + o.qty, 0) },
  };
}

// ── the store product sheet ──────────────────────────────────────────────────
export interface CatalogRow { rowNo: number; code: string; name: string; input: Record<string, any>; price: number | null; error?: string }

const ALLOWED_FROM_SHEET = [
  "name", "sku", "barcode", "description", "shortDescription", "categoryId", "brandId", "tags", "images", "netWeight",
  "unitsPerCarton", "origin", "weight", "isHalal", "isOrganic", "isKosher", "isVegan", "isGlutenFree", "naifdaNumber",
  "storageInstructions", "ingredients", "allergens", "isScalable", "scaleUnit", "minOrderQty", "maxOrderQty", "scaleStep",
];
const lowerKeyMap = Object.fromEntries(ALLOWED_FROM_SHEET.map((k) => [key(k), k]));

/** A cell may hold a JSON array ('["a","b"]') or a comma list ("a,b"). */
const cellList = (v: unknown): string[] | undefined => {
  if (v === null || v === undefined || String(v).trim() === "") return undefined;
  const s = String(v).trim();
  if (s.startsWith("[")) { try { const a = JSON.parse(s); if (Array.isArray(a)) return a.map(String); } catch { /* fall through to comma list */ } }
  return s.split(",").map((x) => x.trim()).filter(Boolean);
};

export function normalizeProductRows(raw: RawRow[]): CatalogRow[] {
  return raw.map((r) => {
    const body: Record<string, any> = {};
    for (const [k, v] of Object.entries(r)) {
      const f = lowerKeyMap[k];
      if (!f || v === null || v === undefined || String(v).trim() === "") continue;
      body[f] = ["tags", "images", "allergens"].includes(f) ? cellList(v) : v;
    }
    const price = toNum(r["price"]);
    const base = { rowNo: r.__row, code: text(r["barcode"]), name: text(r["name"]), price: price === null || Number.isNaN(price) ? null : price };
    try { return { ...base, input: cleanProductInput(body, { partial: true }) }; }
    catch (e: any) { return { ...base, input: {}, error: e.message }; }
  });
}

export interface CatalogOptions {
  selected: number[]; mode: "FILL_BLANKS" | "OVERWRITE" | "CREATE_ONLY"; usePriceForNew: boolean;
  validCategoryIds: Set<string>; validBrandIds: Set<string>;
}
const IDENTITY = new Set(["sku", "barcode"]);
const isBlank = (v: unknown) => v === null || v === undefined || v === "" || v === false || (Array.isArray(v) && v.length === 0);
const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

export function planCatalogImport(rows: CatalogRow[], ix: Index, existing: Map<string, Record<string, any>>, opts: CatalogOptions, takenIn: Taken) {
  const taken: Taken = { skus: new Set(takenIn.skus), slugs: new Set(takenIn.slugs) };
  const sel = new Set(opts.selected);
  const creates: NewProduct[] = []; const updates: { rowNo: number; productId: string; name: string; changes: { field: string; from: any; to: any }[] }[] = []; const skipped: Skipped[] = []; const problems: string[] = [];
  for (const r of rows) {
    if (!sel.has(r.rowNo)) continue;
    const skip = (reason: string) => skipped.push({ rowNo: r.rowNo, name: r.name, reason });
    if (r.error) { skip(r.error); continue; }
    if (!r.name) { skip("No name"); continue; }
    const m = matchProduct(ix, { code: r.input.barcode ?? r.code, name: r.name }) ?? (r.input.sku ? matchProduct(ix, { code: r.input.sku, name: "" }) : null);
    if (m && "ambiguous" in m) { skip(`Matches ${m.ambiguous} products — fix the duplicate first`); continue; }
    if (m) {
      if (opts.mode === "CREATE_ONLY") { skip("Already exists"); continue; }
      const cur = existing.get(m.productId) ?? {};
      const changes: { field: string; from: any; to: any }[] = [];
      for (const [f, to] of Object.entries(r.input)) {
        if (IDENTITY.has(f) || to === null || to === undefined) continue;
        if (f === "categoryId" && !opts.validCategoryIds.has(String(to))) continue;
        if (f === "brandId" && !opts.validBrandIds.has(String(to))) continue;
        const from = cur[f];
        if (same(from, to)) continue;
        if (opts.mode === "FILL_BLANKS" && !isBlank(from)) continue;
        changes.push({ field: f, from: from ?? null, to });
      }
      if (changes.length) updates.push({ rowNo: r.rowNo, productId: m.productId, name: r.name, changes });
      continue;
    }
    const categoryId = r.input.categoryId;
    if (!categoryId || !opts.validCategoryIds.has(String(categoryId))) { skip("Category is missing or not in this system"); continue; }
    const d = draftProduct({ rowNo: r.rowNo, name: r.name, barcode: r.input.barcode ?? null, categoryId, price: opts.usePriceForNew ? r.price ?? 0 : 0, sku: r.input.sku }, taken);
    const extra = { ...r.input }; delete extra.name; delete extra.sku; delete extra.barcode; delete extra.categoryId;
    if (extra.brandId && !opts.validBrandIds.has(String(extra.brandId))) delete extra.brandId;
    creates.push({ ...extra, ...d });
  }
  return { creates, updates, skipped, problems, totals: { selected: sel.size, toCreate: creates.length, toUpdate: updates.length, skipped: skipped.length } };
}
