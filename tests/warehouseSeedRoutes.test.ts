// Run: npx tsx tests/warehouseSeedRoutes.test.ts
// The route seed plan (pure): international routes from Italy and the UK, old routes replaced, re-runs safe.
import assert from "node:assert/strict";
import { ROUTE_SEEDS, planRouteSeed } from "../scripts/seed-warehouse-routes";

assert.equal(new Set(ROUTE_SEEDS.map((r) => r.name)).size, ROUTE_SEEDS.length, "names are unique (the app requires it)");
const intl = ROUTE_SEEDS.filter((r) => r.mode === "SEA" || r.mode === "AIR");
assert.ok(intl.length / ROUTE_SEEDS.length >= 0.85, "mostly international");
assert.ok(ROUTE_SEEDS.filter((r) => /, IT/.test(r.name)).length >= 6, "Italy is well covered");
assert.ok(ROUTE_SEEDS.filter((r) => /, GB/.test(r.name)).length >= 5, "UK is well covered");
for (const r of intl) {
  assert.match(r.destination, /Port Harcourt/, `${r.name} ends in Port Harcourt`);
  assert.match(r.origin, /Italy|United Kingdom/);
  assert.ok(["SEA", "AIR"].includes(r.mode) && r.transitDays > 0 && r.consignmentNote.length > 40);
}
assert.ok(ROUTE_SEEDS.filter((r) => r.mode === "AIR").every((r) => r.transitDays <= 5), "air is quick");
assert.ok(ROUTE_SEEDS.filter((r) => r.mode === "SEA").every((r) => r.transitDays >= 20), "sea is weeks");
assert.ok(ROUTE_SEEDS.every((r) => ["SEA", "AIR", "ROAD", "RAIL"].includes(r.mode)), "modes the app accepts");

// first run: old routes go, all seeds added
const old = [{ id: "r1", name: "Genoa, IT → Lagos", mode: "SEA" }, { id: "r2", name: "Shenzhen → Lagos" }];
const p1 = planRouteSeed(old);
assert.deepEqual(p1.remove.map((r) => r.id), ["r1", "r2"]);
assert.equal(p1.create.length, ROUTE_SEEDS.length); assert.equal(p1.update.length, 0);

// re-run after seeding: nothing to remove, nothing to change, ids kept
const seeded = ROUTE_SEEDS.map((s, i) => ({ id: `s${i}`, ...s }));
const p2 = planRouteSeed(seeded);
assert.equal(p2.remove.length + p2.create.length + p2.update.length, 0); assert.equal(p2.unchanged.length, ROUTE_SEEDS.length);

// an edited / deactivated seeded route is put back in place (same id), not duplicated
const edited = seeded.map((s, i) => (i === 0 ? { ...s, transitDays: 99, isActive: false } : s));
const p3 = planRouteSeed(edited);
assert.deepEqual(p3.update.map((u) => u.id), ["s0"]); assert.equal(p3.create.length, 0);
// a duplicate of a seeded name is removed, an extra custom route is removed
const p4 = planRouteSeed([...seeded, { id: "dup", name: seeded[1].name }, { id: "x", name: "My own route" }]);
assert.deepEqual(p4.remove.map((r) => r.id).sort(), ["dup", "x"]);
assert.equal(planRouteSeed([]).create.length, ROUTE_SEEDS.length, "works on an empty list");
console.log("warehouseSeedRoutes: all tests passed");
