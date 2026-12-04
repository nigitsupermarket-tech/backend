// Run: npx tsx tests/warehouseSeedMore.test.ts
// The extra seed must be safe to run twice and must not touch customers' or the business's own data.
import assert from "node:assert/strict";
import fs from "node:fs";
import { MORE_UNITS, MORE_RULES, MORE_LOCATIONS, MORE_ROUTES } from "../scripts/seed-warehouse-more";

const base = fs.readFileSync("scripts/seed-warehouse.ts", "utf8");
const baseCodes = [...base.matchAll(/code: "([A-Z0-9]+)"/g)].map((m) => m[1]);
const baseNames = [...base.matchAll(/name: "([^"]+)"/g)].map((m) => m[1]);

const unique = (xs: string[]) => new Set(xs.map((x) => x.toLowerCase())).size === xs.length;
assert.ok(unique(MORE_UNITS.map((u) => u.code)) && unique(MORE_UNITS.map((u) => u.name)), "unit codes and names are unique");
assert.ok(unique(MORE_LOCATIONS.map((l) => l.code)) && unique(MORE_RULES.map((r) => r.name)) && unique(MORE_ROUTES.map((r) => r.name)));
assert.deepEqual(MORE_UNITS.filter((u) => baseCodes.includes(u.code) || baseNames.includes(u.name)), [], "no clash with the first seed");
assert.deepEqual(MORE_LOCATIONS.filter((l) => baseCodes.includes(l.code)), []);
assert.ok(MORE_UNITS.some((u) => u.name === "Crate") && MORE_UNITS.some((u) => u.name === "Outer"), "crate and outer are there");
assert.ok(MORE_UNITS.every((u) => u.piecesPer >= 1));
assert.ok(MORE_ROUTES.every((r) => ["SEA", "AIR", "ROAD", "RAIL"].includes(r.mode)));
assert.ok(MORE_RULES.every((r) => ["WEIGHT", "VALUE", "VOLUME", "PER_UNIT", "PER_PACK", "EQUAL"].includes(r.method)));
assert.ok(MORE_RULES.every((r) => ["FREIGHT", "CUSTOMS", "STORAGE", "LOGISTICS", "OTHER"].includes(r.category)));
assert.ok(MORE_LOCATIONS.every((l) => ["WAREHOUSE", "TRANSIT", "QUARANTINE", "DAMAGED"].includes(l.kind)));
const src = fs.readFileSync("scripts/seed-warehouse-more.ts", "utf8");
for (const forbidden of ["warehouseOutlet.create", "supplier.create", "pricingRule.create", "exchangeRate.create", "warehouseBin.create"]) assert.ok(!src.includes(forbidden), `must not seed: ${forbidden}`);
console.log("warehouseSeedMore: all tests passed");
