// Run: npx tsx tests/warehouseFixCategories.test.ts
import assert from "node:assert/strict";
import { norm, planCategoryFix } from "../scripts/fix-import-categories";
const cats = [{ id: "1", name: "Wine" }, { id: "2", name: "Dry Snacks & Fruits" }, { id: "3", name: "Cakes" }, { id: "4", name: "Bakery" }];
assert.equal(norm("DRY SNACK & FRUIT"), norm("Dry Snacks & Fruits"), "case, symbols and plural ignored");
const rows = [{ code: "a", group: "WINE" }, { code: "b", group: "WINE" }, { code: "c", group: "CAKE" }, { code: "d", group: "DRY SNACK & FRUIT" }, { code: "e", group: "FROZEN DIARY PRODUCT " }, { code: "", group: "WINE" }, { code: "f", group: "" }];
const p = planCategoryFix(rows, cats);
const by = Object.fromEntries(p.map((g) => [g.group, g]));
assert.equal(by["WINE"].category?.id, "1"); assert.deepEqual(by["WINE"].codes, ["a", "b"], "rows without a code or group are ignored");
assert.equal(by["CAKE"].category?.id, "3"); assert.equal(by["DRY SNACK & FRUIT"].category?.id, "2");
assert.equal(by["FROZEN DIARY PRODUCT"].category, null, "unknown group is reported, not guessed"); assert.equal(by["FROZEN DIARY PRODUCT"].how, "none");
assert.equal(p[0].group, "WINE", "biggest group first");
const m = planCategoryFix(rows, cats, { CAKE: "Bakery", "frozen diary product": "Nonexistent" });
const bm = Object.fromEntries(m.map((g) => [g.group, g]));
assert.equal(bm["CAKE"].category?.id, "4"); assert.equal(bm["CAKE"].how, "map", "your own choice wins");
assert.equal(bm["FROZEN DIARY PRODUCT"].category, null, "a mapping to a missing category is not silently replaced");
console.log("warehouseFixCategories: all tests passed");
