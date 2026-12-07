// Run: npx tsx tests/restaurantStations.test.ts
// Bar and kitchen: where an item is prepared, how one order splits into tickets, who may work a station, which tickets auto-print.
import assert from "node:assert/strict";
import { catMap, cleanStation, feedStation, inferStation, mayWorkStation, newBatchId, shouldAutoPrint, splitByStation, stationFilter, stationOfCategory, stationOfItem, stationOfTicket, AUTO_PRINT_WINDOW_MS } from "../src/lib/restaurantStations";

// ── cleaning input ──
assert.equal(cleanStation("bar"), "BAR"); assert.equal(cleanStation(" Kitchen "), "KITCHEN"); assert.equal(cleanStation(""), null); assert.equal(cleanStation(null), null); assert.equal(cleanStation(undefined), null);
assert.throws(() => cleanStation("patio"), /Bar or Kitchen/);
assert.equal(stationOfTicket({}), "KITCHEN", "a ticket from before stations belongs to the kitchen"); assert.equal(stationOfTicket({ station: null }), "KITCHEN"); assert.equal(stationOfTicket({ station: "BAR" }), "BAR");

// ── guessing from the section name (only when nobody set a station) ──
for (const n of ["Drinks", "Wines", "Wine", "Beers & Ciders", "Cocktails", "Coffee & Tea", "Soft Drinks", "Bar Snacks", "Juices"]) assert.equal(inferStation(n), "BAR", n);
for (const n of ["Food", "Pizzas", "Pasta", "Steak", "Desserts", "Starters", "Teapot Cake", ""]) assert.equal(inferStation(n), "KITCHEN", n || "(empty)");
assert.equal(inferStation(null), "KITCHEN");

// ── which station an item goes to: item → category → section → name → kitchen ──
const cats = catMap([
  { id: "drinks", name: "Drinks" }, { id: "soft", name: "Soft", parentId: "drinks" }, { id: "food", name: "Food" }, { id: "pizza", name: "Pizza", parentId: "food" },
  { id: "bar-food", name: "Food", station: "BAR" }, { id: "bf-sub", name: "Bites", parentId: "bar-food" },
  { id: "snacks", name: "Snacks", parentId: "drinks", station: "KITCHEN" }, { id: "odd", name: "Chef Specials" },
]);
assert.equal(stationOfCategory(cats.get("soft"), cats), "BAR", "a group follows its section's name");
assert.equal(stationOfCategory(cats.get("pizza"), cats), "KITCHEN");
assert.equal(stationOfCategory(cats.get("bf-sub"), cats), "BAR", "a group follows its section's explicit setting over the name");
assert.equal(stationOfCategory(cats.get("snacks"), cats), "KITCHEN", "a group's own setting wins over its section");
assert.equal(stationOfCategory(cats.get("odd"), cats), "KITCHEN"); assert.equal(stationOfCategory(undefined, cats), "KITCHEN", "unknown category: kitchen");
assert.equal(stationOfItem({ categoryId: "soft" }, cats), "BAR"); assert.equal(stationOfItem({ categoryId: "soft", station: "KITCHEN" }, cats), "KITCHEN", "an item can override its category");
assert.equal(stationOfItem({ categoryId: "pizza", station: "BAR" }, cats), "BAR"); assert.equal(stationOfItem({ categoryId: "pizza", station: "nonsense" }, cats), "KITCHEN", "a bad stored value is ignored, not trusted");

// ── one order → one ticket per station ──
const L = (itemId: string, qty: number, price: number) => ({ itemId, name: itemId, qty, price });
const where = (m: Record<string, "KITCHEN" | "BAR">) => (id: string) => m[id];
let t = splitByStation([L("pizza", 2, 5000), L("cola", 3, 1000), L("pasta", 1, 6500.5), L("beer", 1, 1500)], where({ pizza: "KITCHEN", pasta: "KITCHEN", cola: "BAR", beer: "BAR" }));
assert.deepEqual(t.map((x) => x.station), ["KITCHEN", "BAR"]); assert.deepEqual(t[0].lines.map((l) => l.itemId), ["pizza", "pasta"], "waiter's order kept inside a ticket"); assert.deepEqual(t[1].lines.map((l) => l.itemId), ["cola", "beer"]);
assert.equal(t[0].total, 16500.5); assert.equal(t[1].total, 4500);
t = splitByStation([L("cola", 1, 1000)], where({ cola: "BAR" })); assert.equal(t.length, 1, "only drinks: no empty kitchen ticket"); assert.equal(t[0].station, "BAR");
t = splitByStation([L("beer", 1, 1500), L("pizza", 1, 5000)], where({ pizza: "KITCHEN", beer: "BAR" })); assert.deepEqual(t.map((x) => x.station), ["KITCHEN", "BAR"], "kitchen first whichever was added first");
assert.deepEqual(splitByStation([], where({})), []);
assert.equal(splitByStation([L("a", 3, 0.1), L("a2", 3, 0.2)], where({ a: "BAR", a2: "BAR" }))[0].total, 0.9, "money rounded to the kobo");
// the tickets add up to what the waiter rang in
const lines = [L("pizza", 2, 5000), L("cola", 3, 1000), L("beer", 1, 1500)]; const parts = splitByStation(lines, where({ pizza: "KITCHEN", cola: "BAR", beer: "BAR" }));
assert.equal(parts.reduce((a, p) => a + p.total, 0), lines.reduce((a, l) => a + l.qty * l.price, 0)); assert.equal(parts.flatMap((p) => p.lines).length, lines.length, "no line lost or doubled");

// ── who may work a station ──
assert.ok(mayWorkStation("ADMIN", "BAR", "KITCHEN") && mayWorkStation("MANAGER", "KITCHEN", "BAR"), "owner and manager are never restricted");
assert.ok(mayWorkStation("KITCHEN", null, "BAR") && mayWorkStation("KITCHEN", null, "KITCHEN") && mayWorkStation("KITCHEN", "", "BAR"), "an unlocked kitchen account works both");
assert.ok(mayWorkStation("KITCHEN", "BAR", "BAR") && !mayWorkStation("KITCHEN", "BAR", "KITCHEN"), "locked to the bar: bar only");
assert.ok(mayWorkStation("KITCHEN", "KITCHEN", "KITCHEN") && mayWorkStation("KITCHEN", "KITCHEN", null) && !mayWorkStation("KITCHEN", "KITCHEN", "BAR"), "old tickets are the kitchen's");
assert.ok(!mayWorkStation("KITCHEN", "BAR", null), "an old ticket is not the bar's");
// the feed
assert.equal(feedStation("KITCHEN", "BAR", "KITCHEN"), "BAR", "a locked account cannot ask for the other station"); assert.equal(feedStation("KITCHEN", "BAR", undefined), "BAR");
assert.equal(feedStation("KITCHEN", null, "bar"), "BAR"); assert.equal(feedStation("KITCHEN", null, undefined), null, "nothing asked, nothing locked: every ticket");
assert.equal(feedStation("MANAGER", "BAR", "KITCHEN"), "KITCHEN"); assert.equal(feedStation("ADMIN", null, "junk"), null);
assert.deepEqual(stationFilter("BAR"), { station: "BAR" }); assert.deepEqual(stationFilter("KITCHEN"), { OR: [{ station: "KITCHEN" }, { station: null }] }, "kitchen filter includes old tickets");

// ── batch ids ──
const a = newBatchId(), b = newBatchId(() => 0.5); assert.match(a, /^B[0-9A-Z]{5,}$/); assert.notEqual(a, b);

// ── auto-print rules ──
const now = Date.parse("2026-12-07T10:00:00Z"); const fresh = new Date(now - 60_000).toISOString();
const tk = (x: any = {}) => ({ station: "BAR", printedAt: null, status: "NOT_ATTENDED", createdAt: fresh, ...x });
assert.equal(shouldAutoPrint(tk(), now), true);
assert.equal(shouldAutoPrint(tk({ station: null }), now), false, "old tickets are never printed by themselves");
assert.equal(shouldAutoPrint(tk({ printedAt: new Date(now) }), now), false, "already printed");
assert.equal(shouldAutoPrint(tk({ status: "SERVED" }), now), false); assert.equal(shouldAutoPrint(tk({ status: "CANCELLED" }), now), false);
assert.equal(shouldAutoPrint(tk({ status: "ATTENDING" }), now), true, "a screen that was off still prints what is being prepared");
assert.equal(shouldAutoPrint(tk({ createdAt: new Date(now - AUTO_PRINT_WINDOW_MS - 1000).toISOString() }), now), false, "too old: a reprint button is there for that");
assert.equal(shouldAutoPrint(tk({ createdAt: new Date(now - AUTO_PRINT_WINDOW_MS + 1000).toISOString() }), now), true);
console.log("restaurantStations: all tests passed");
