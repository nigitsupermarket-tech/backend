// backend/src/lib/catalog.ts
// Product create/edit rules for the warehouse app. The warehouse uses the SAME
// Product model as the store (one product master), but never sets prices, stock
// or storefront flags — those belong to the pricing flow and the store admin.

/** Fields the warehouse must never write on a product. */
export const FORBIDDEN_FIELDS = [
  "price", "comparePrice", "costPrice", "stockQuantity", "status", "pricePerUnit",
  "isFeatured", "isNewArrival", "isOnPromotion", "promotionEndsAt", "scaleWareCode", "variations", "scalePresets",
];

export function slugify(text: string): string {
  return String(text ?? "")
    .toLowerCase().replace(/[^a-z0-9\s-]/g, "").replace(/\s+/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "").trim();
}

/** Same pattern the store's import uses: up to 3 words × 3 letters (max 8), then 5 hex digits. */
export function generateSku(name: string, rand: () => number = Math.random): string {
  const prefix = String(name ?? "").trim().split(/\s+/).slice(0, 3)
    .map((w) => w.replace(/[^a-zA-Z0-9]/g, "").toUpperCase().slice(0, 3)).join("").slice(0, 8) || "PROD";
  const suffix = Math.floor(rand() * 0xfffff).toString(16).toUpperCase().padStart(5, "0");
  return `${prefix}-${suffix}`;
}

export function uniqueSlug(base: string, taken: Set<string>): string {
  const root = base || `product-${Math.random().toString(36).slice(2, 8)}`;
  if (!taken.has(root)) return root;
  for (let n = 2; ; n++) if (!taken.has(`${root}-${n}`)) return `${root}-${n}`;
}

const HEX24 = /^[a-f0-9]{24}$/i;
const empty = (v: unknown) => v === undefined || v === null || (typeof v === "string" && v.trim() === "");

const TEXT: Record<string, [string, number]> = {
  description: ["Description", 5000], shortDescription: ["Short description", 500], netWeight: ["Net weight", 40],
  packageSize: ["Package size", 80], origin: ["Origin", 80], ingredients: ["Ingredients", 3000], servingSize: ["Serving size", 80],
  servingsPerPack: ["Servings per pack", 80], storageInstructions: ["Storage instructions", 500], naifdaNumber: ["NAFDAC number", 40],
  scaleUnit: ["Scale unit", 20], packUnitName: ["Pack unit", 30],
};
const BOOL = ["isHalal", "isOrganic", "isKosher", "isVegan", "isGlutenFree", "requiresRefrigeration", "requiresFreezing", "isScalable", "trackInventory", "allowBackorder"];
const FLOAT: Record<string, string> = { weight: "Weight", length: "Length", width: "Width", height: "Height" };
const SCALE_POS: Record<string, string> = { minOrderQty: "Minimum order", maxOrderQty: "Maximum order", scaleStep: "Scale step" };

const asBool = (v: unknown) => v === true || (typeof v === "string" && ["true", "1", "yes", "y"].includes(v.trim().toLowerCase())) || v === 1;
const list = (v: unknown): string[] => {
  const raw = Array.isArray(v) ? v : typeof v === "string" ? v.split(",") : [];
  return [...new Set(raw.map((x) => String(x ?? "").trim()).filter(Boolean))];
};

/**
 * Validate and tidy a product body. `partial` (edit) returns only the keys that were sent;
 * a full create also requires a name and a category. Throws one Error listing every problem.
 */
export function cleanProductInput(body: any, { partial }: { partial: boolean }): Record<string, any> {
  const b = body ?? {};
  const errs: string[] = [];
  const out: Record<string, any> = {};
  const sent = (k: string) => k in b && b[k] !== undefined;

  for (const f of FORBIDDEN_FIELDS) if (sent(f) && !empty(b[f]) && !(Array.isArray(b[f]) && b[f].length === 0))
    errs.push(`${f} cannot be set here — prices are set through Pricing and stock through receipts or imports`);

  if (!partial || sent("name")) {
    const name = typeof b.name === "string" ? b.name.trim() : "";
    if (!name) errs.push("Name is required");
    else if (name.length < 2) errs.push("Name must be at least 2 characters");
    else if (name.length > 200) errs.push("Name is too long (200 characters max)");
    else out.name = name;
  }
  if (!partial || sent("categoryId")) {
    if (empty(b.categoryId)) errs.push("Category is required");
    else if (!HEX24.test(String(b.categoryId))) errs.push("Choose a valid category");
    else out.categoryId = String(b.categoryId);
  }
  if (sent("brandId")) {
    if (empty(b.brandId)) out.brandId = null;
    else if (!HEX24.test(String(b.brandId))) errs.push("Choose a valid brand");
    else out.brandId = String(b.brandId);
  }
  if (sent("sku") && !empty(b.sku)) {
    const sku = String(b.sku).trim().toUpperCase();
    if (!/^[A-Z0-9][A-Z0-9._/-]{1,39}$/.test(sku)) errs.push("SKU must be 2–40 letters, numbers, dots, dashes or slashes");
    else out.sku = sku;
  }
  if (sent("barcode")) {
    if (empty(b.barcode)) out.barcode = null;
    else {
      const code = String(b.barcode).trim();
      if (!/^[A-Za-z0-9._-]{3,32}$/.test(code)) errs.push("Barcode must be 3–32 letters or numbers with no spaces");
      else out.barcode = code;
    }
  }
  for (const [k, [label, max]] of Object.entries(TEXT)) {
    if (!sent(k)) continue;
    const s = typeof b[k] === "string" ? b[k].trim() : empty(b[k]) ? "" : String(b[k]).trim();
    if (s.length > max) errs.push(`${label} is too long (${max} characters max)`);
    else out[k] = s || null;
  }
  if (sent("unitsPerCarton") && !empty(b.unitsPerCarton)) {
    const n = Number(b.unitsPerCarton);
    if (!Number.isInteger(n) || n < 1) errs.push("Units per carton must be a whole number, 1 or more"); else out.unitsPerCarton = n;
  } else if (sent("unitsPerCarton")) out.unitsPerCarton = null;
  if (sent("shelfLifeDays") && !empty(b.shelfLifeDays)) {
    const n = Number(b.shelfLifeDays);
    if (!Number.isInteger(n) || n < 0) errs.push("Shelf life must be a whole number of days, 0 or more"); else out.shelfLifeDays = n;
  } else if (sent("shelfLifeDays")) out.shelfLifeDays = null;
  for (const [k, label] of Object.entries(FLOAT)) {
    if (!sent(k)) continue;
    if (empty(b[k])) { out[k] = null; continue; }
    const n = Number(b[k]);
    if (!Number.isFinite(n) || n < 0) errs.push(`${label} must be 0 or more`); else out[k] = n;
  }
  for (const k of BOOL) if (sent(k)) out[k] = asBool(b[k]);
  for (const k of ["tags", "allergens"]) if (sent(k)) out[k] = list(b[k]);
  if (sent("images")) {
    const imgs = list(b.images);
    if (imgs.length > 20) errs.push("At most 20 images per product");
    else if (imgs.some((u) => !/^https:\/\//i.test(u))) errs.push("Every image must be an https:// link");
    else out.images = imgs;
  }
  const scalable = sent("isScalable") ? asBool(b.isScalable) : undefined;
  for (const [k, label] of Object.entries(SCALE_POS)) {
    if (!sent(k)) continue;
    if (empty(b[k])) { out[k] = null; continue; }
    const n = Number(b[k]);
    if (!(Number.isFinite(n) && n > 0)) errs.push(`${label} must be greater than 0`); else out[k] = n;
  }
  if (scalable && sent("scaleStep") && empty(b.scaleStep)) errs.push("Scale step is required for a product sold by weight");

  if (errs.length) throw new Error(errs.join("; "));
  return out;
}

/** The only fields a warehouse catalogue item holds. Store-only settings the shared form rules also accept
 *  (stock tracking, scale/weighing, back-orders) are dropped, so they can never leak into the warehouse list. */
export const WAREHOUSE_PRODUCT_FIELDS = [
  "name", "sku", "barcode", "description", "shortDescription", "categoryId", "brandId", "images", "tags", "allergens",
  "netWeight", "packageSize", "unitsPerCarton", "packUnitName", "origin", "ingredients", "servingSize", "servingsPerPack",
  "storageInstructions", "shelfLifeDays", "requiresRefrigeration", "requiresFreezing", "isOrganic", "isHalal", "isKosher",
  "isVegan", "isGlutenFree", "naifdaNumber", "weight", "length", "width", "height",
];
export function toWarehouseProduct(input: Record<string, any>): Record<string, any> {
  return Object.fromEntries(Object.entries(input).filter(([k]) => WAREHOUSE_PRODUCT_FIELDS.includes(k)));
}
/** What the store's "Add product" form is pre-filled with when someone picks a warehouse suggestion. */
export function suggestionFrom(w: any) {
  const pick = (...k: string[]) => Object.fromEntries(k.filter((x) => w[x] !== undefined && w[x] !== null && !(Array.isArray(w[x]) && !w[x].length) && w[x] !== "").map((x) => [x, w[x]]));
  return {
    warehouseProductId: w.id,
    ...pick("name", "description", "shortDescription", "categoryId", "brandId", "barcode", "images", "tags", "allergens", "netWeight", "packageSize", "unitsPerCarton", "packUnitName", "origin", "ingredients", "servingSize", "servingsPerPack", "storageInstructions", "shelfLifeDays", "requiresRefrigeration", "requiresFreezing", "isOrganic", "isHalal", "isKosher", "isVegan", "isGlutenFree", "naifdaNumber", "weight", "length", "width", "height"),
  };
}
