// Run: npx tsx tests/warehouseOpeningLocate.test.ts
import assert from "node:assert/strict";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { locate } from "../scripts/build-opening-stock-from-downloads";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dl-"));
const put = (n: string, age: number) => { const p = path.join(dir, n); fs.writeFileSync(p, "x"); const t = new Date(Date.now() - age * 1000); fs.utimesSync(p, t, t); };
put("INVENTORY DECEMBER 02 2026.xlsx", 10); put("INVENTORY NOVEMBER.xlsx", 5000); put("products-1796218269783.xlsx", 20);
put("NigitTriple-Opening-Stock (1).xlsx", 1); put("stock-on-hand.xlsx", 2); put("~$INVENTORY DECEMBER 02 2026.xlsx", 0); put("photo.png", 0);
const f = locate(dir);
assert.equal(path.basename(f.inventory!), "INVENTORY DECEMBER 02 2026.xlsx", "newest INVENTORY file, not the lock file or the older one");
assert.equal(path.basename(f.products!), "products-1796218269783.xlsx");
assert.ok(f.others.includes("stock-on-hand.xlsx") && !f.others.includes("photo.png"));
const empty = fs.mkdtempSync(path.join(os.tmpdir(), "dl-")); assert.deepEqual(locate(empty), { inventory: null, products: null, others: [] });
console.log("warehouseOpeningLocate: all tests passed");
