// Run: npx tsx tests/warehouseCatalog.test.ts
// Product create/edit rules for the warehouse app (same Product model as the store; no price or stock).
import assert from "node:assert/strict";
import { slugify, generateSku, uniqueSlug, cleanProductInput, FORBIDDEN_FIELDS, toWarehouseProduct, suggestionFrom } from "../src/lib/catalog";

const CAT = "69e5aa4f40cdaab22a0a1b02";
const BRAND = "69e5aa5940cdaab22a0a1b0b";

// ── slug + sku (same shapes the store produces) ──────────────────────────────
assert.equal(slugify("CASA GRAZIA RED WINE PER MARI NERO DAVOLA 75CL"), "casa-grazia-red-wine-per-mari-nero-davola-75cl");
assert.equal(slugify("  Cheese & Ham (1kg)!  "), "cheese-ham-1kg");
assert.equal(slugify("%%%"), "");
assert.equal(generateSku("Casa Grazia Red Wine", () => 0.5), "CASGRARE-7FFFF", "first 3 words, 3 letters each, max 8, then 5 hex");
assert.match(generateSku("Whole wheat croisant"), /^WHOWHECR-[0-9A-F]{5}$/);
assert.match(generateSku("%%%"), /^PROD-[0-9A-F]{5}$/);
assert.equal(uniqueSlug("rice", new Set(["rice", "rice-2"])), "rice-3");
assert.equal(uniqueSlug("rice", new Set()), "rice");
assert.equal(uniqueSlug("", new Set()).startsWith("product-"), true, "empty slug still yields something unique");

// ── create: required fields + clean-up ───────────────────────────────────────
assert.throws(() => cleanProductInput({}, { partial: false }), /name is required/i);
assert.throws(() => cleanProductInput({ name: "Rice" }, { partial: false }), /category is required/i);
assert.throws(() => cleanProductInput({ name: "R", categoryId: CAT }, { partial: false }), /at least 2/i);
assert.throws(() => cleanProductInput({ name: "Rice", categoryId: "nope" }, { partial: false }), /category/i);
const ok = cleanProductInput({
  name: "  Basmati Rice 5kg ", categoryId: CAT, brandId: BRAND, barcode: " 8033897923512 ", sku: "rice-5kg",
  netWeight: "5kg", unitsPerCarton: "4", weight: "5.2", isHalal: true, isOrganic: "true", allergens: ["Nuts", " Nuts ", ""],
  tags: "rice, staple ,", images: ["https://cdn.example.com/a.jpg"], storageInstructions: "  cool, dry  ", origin: "",
}, { partial: false });
assert.equal(ok.name, "Basmati Rice 5kg");
assert.equal(ok.barcode, "8033897923512");
assert.equal(ok.sku, "RICE-5KG");
assert.equal(ok.unitsPerCarton, 4);
assert.equal(ok.weight, 5.2);
assert.equal(ok.isHalal, true);
assert.equal(ok.isOrganic, true);
assert.deepEqual(ok.allergens, ["Nuts"]);
assert.deepEqual(ok.tags, ["rice", "staple"]);
assert.equal(ok.storageInstructions, "cool, dry");
assert.equal(ok.origin, null, "blank text becomes null");
assert.equal(ok.brandId, BRAND);

// ── validation of individual fields ──────────────────────────────────────────
const bad = (body: any, re: RegExp) => assert.throws(() => cleanProductInput({ name: "Rice", categoryId: CAT, ...body }, { partial: false }), re);
bad({ barcode: "a b" }, /barcode/i);
bad({ sku: "x" }, /sku/i);
bad({ unitsPerCarton: 0 }, /units per carton/i);
bad({ unitsPerCarton: 2.5 }, /units per carton/i);
bad({ weight: -1 }, /weight/i);
bad({ shelfLifeDays: -3 }, /shelf life/i);
bad({ images: ["javascript:alert(1)"] }, /image/i);
bad({ images: Array.from({ length: 21 }, (_, i) => `https://x.com/${i}.jpg`) }, /image/i);
bad({ brandId: "zzz" }, /brand/i);
bad({ scaleStep: 0, isScalable: true }, /step/i);

// ── the warehouse never sets prices or stock ─────────────────────────────────
for (const f of ["price", "comparePrice", "costPrice", "stockQuantity", "status", "pricePerUnit", "isFeatured", "isOnPromotion"]) {
  assert.ok(FORBIDDEN_FIELDS.includes(f), `${f} is forbidden`);
  bad({ [f]: 1 }, /not set here|cannot be set/i);
}
// ...but an empty value for one of them is harmless (forms send blanks)
assert.doesNotThrow(() => cleanProductInput({ name: "Rice", categoryId: CAT, price: "" }, { partial: false }));

// ── partial (edit): only what was sent comes back ────────────────────────────
const p = cleanProductInput({ origin: "Italy" }, { partial: true });
assert.deepEqual(p, { origin: "Italy" });
assert.deepEqual(cleanProductInput({}, { partial: true }), {});
assert.throws(() => cleanProductInput({ name: "" }, { partial: true }), /name/i, "can't blank the name");
assert.equal(cleanProductInput({ brandId: "" }, { partial: true }).brandId, null, "brand can be cleared");

// the pack unit (Carton, Crate, Dozen…) is saved, trimmed, cleared when blank, and limited in length
assert.equal(cleanProductInput({ packUnitName: "  Crate " }, { partial: true }).packUnitName, "Crate");
assert.equal(cleanProductInput({ packUnitName: "" }, { partial: true }).packUnitName, null);
assert.throws(() => cleanProductInput({ packUnitName: "x".repeat(31) }, { partial: true }), /Pack unit/);
// ── warehouse catalogue keeps only warehouse fields; suggestions pre-fill the store form ──
const cleaned = cleanProductInput({ name: "Rice", categoryId: CAT, trackInventory: true, isScalable: true, scaleUnit: "kg", allowBackorder: true, origin: "Italy" }, { partial: false });
assert.ok("trackInventory" in cleaned && "isScalable" in cleaned, "shared rules accept store settings");
assert.deepEqual(toWarehouseProduct(cleaned), { name: "Rice", categoryId: CAT, origin: "Italy" }, "store-only settings are dropped for the warehouse list");
const sug = suggestionFrom({ id: "W1", name: "Rice", sku: "RICE-1", categoryId: CAT, barcode: "123", description: "", images: [], tags: ["a"], unitsPerCarton: 4, packUnitName: "Carton", status: "ACTIVE", importRef: "imp:x:1" });
assert.deepEqual(sug, { warehouseProductId: "W1", name: "Rice", categoryId: CAT, barcode: "123", tags: ["a"], unitsPerCarton: 4, packUnitName: "Carton" }, "prefill: no sku/status/stock, empty values left out, and the link id included");

console.log("warehouseCatalog: all tests passed");
