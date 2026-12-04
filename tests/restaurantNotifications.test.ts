import assert from "node:assert/strict";
import { buildNotifications } from "../src/lib/restaurantNotifications";

const now = new Date("2026-12-04T12:00:00Z");
const d = {
  now,
  adjustmentRequests: [
    { id: "a1", status: "PENDING", itemName: "Gin", unit: "bottle", delta: -2, reason: "broken", requestedBy: "k1", requestedByName: "Kay", createdAt: "2026-12-04T10:00:00Z" },
    { id: "a2", status: "PENDING", itemName: "Rum", unit: "bottle", delta: 1, reason: "found one", requestedBy: "own", requestedByName: "Owner", createdAt: "2026-12-04T09:00:00Z" },
    { id: "a3", status: "REJECTED", itemName: "Wine", unit: "bottle", delta: -1, reason: "x", requestedBy: "k1", requestedByName: "Kay", reviewedAt: "2026-12-03T10:00:00Z", reviewNote: "recount" },
    { id: "a4", status: "APPROVED", itemName: "Old", unit: "bottle", delta: -1, reason: "x", requestedBy: "k1", requestedByName: "Kay", reviewedAt: "2026-11-20T10:00:00Z" },
  ],
  refunds: [{ id: "r1", status: "PENDING", orderNumber: "T-1", amount: 3000, reason: "cold", requestedBy: "m1", requestedByName: "Mo", createdAt: "2026-12-04T11:00:00Z" }],
  orders: [{ id: "o1", number: "T-9", cancelReview: "PENDING", cancelReason: "guest left", createdAt: "2026-12-04T08:00:00Z" }],
  stocktakes: [{ id: "s1", status: "SUBMITTED", number: "ST-1", title: "Bar", createdAt: "2026-12-03T10:00:00Z" }, { id: "s2", status: "OPEN", number: "ST-2", title: "Kitchen", assignedTo: [{ id: "k1" }], createdAt: "2026-12-04T07:00:00Z" }],
  incoming: [{ id: "i1", invoiceNo: "INV-5", status: "DISPATCHED", dispatchedAt: "2026-12-04T06:00:00Z" }],
  stock: [{ qty: 0, lowAt: 2 }, { qty: 1, lowAt: 3 }, { qty: 9, lowAt: 3 }, { qty: 0, lowAt: 0, isActive: false }],
};
const owner = buildNotifications("ADMIN", "own", d);
assert.equal(owner.items.filter((x) => x.kind === "adjustment").length, 1);       // never asked to approve your own request
assert.equal(owner.items.find((x) => x.kind === "adjustment")!.quick, "adjustment");
assert.ok(owner.items.some((x) => x.kind === "refund" && x.quick === "refund"));
assert.ok(owner.items.some((x) => x.kind === "cancel") && owner.items.some((x) => x.kind === "stocktake" && x.href.includes("s1")));
assert.ok(owner.items.some((x) => x.kind === "transfer"));
assert.equal(owner.items.find((x) => x.kind === "stock")!.title, "1 out of stock · 1 running low"); // archived item ignored
assert.equal(owner.count, 5);                                                      // adjustment, refund, cancel, stocktake, transfer
assert.equal(owner.items[0].level, "action");                                      // decisions first
assert.equal(owner.items.at(-1)!.kind, "stock");

const kitchen = buildNotifications("KITCHEN", "k1", d);
assert.ok(!kitchen.items.some((x) => ["adjustment", "refund", "cancel", "stocktake"].includes(x.kind))); // no decisions for the kitchen
assert.ok(kitchen.items.some((x) => x.kind === "count" && x.href.includes("s2")));
const dec = kitchen.items.filter((x) => x.kind === "decided"); assert.equal(dec.length, 1); assert.match(dec[0].title, /rejected/); // recent outcome only
assert.ok(kitchen.items.some((x) => x.kind === "transfer"));

const waiter = buildNotifications("WAITER", "w1", d); assert.equal(waiter.total, 0);
const acct = buildNotifications("ACCOUNTANT", "x", d); assert.deepEqual(acct.items.map((x) => x.kind), ["stock"]);
console.log("restaurantNotifications: all tests passed");
