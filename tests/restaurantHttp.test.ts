// Run: npx tsx tests/restaurantHttp.test.ts
// Real HTTP → restaurant router → access gate → controller, in-memory Prisma.
import assert from "node:assert/strict";
import path from "node:path";
import http from "node:http";

import { installFakeDb, T, ID as _ID, DEFAULTS, resetDb } from "./helpers/fakeDb";
installFakeDb();
type Row = Record<string, any>;
Object.assign(DEFAULTS, { restaurantOrder: { status: "NOT_ATTENDED", statusById: null, statusByName: null, statusAt: null }, restaurantItem: { isAvailable: true, allergens: [], sortOrder: 0 }, restaurantCategory: { isActive: true, sortOrder: 0 }, restaurantTable: { isActive: true, sortOrder: 0 }, restaurantStockItem: { qty: 0, lowAt: 0 }, restaurantSetting: { soundEnabled: true, currencySymbol: "₦", name: "Little Sicily" } });
const ID = _ID; // any label → a valid 24-hex id
const reset = () => {
  resetDb();
  T.user = [
    { id: ID("a"), name: "Boss", role: "ADMIN", appAccess: [], email: "boss@x.com" }, { id: ID("b"), name: "Manny", role: "MANAGER", appAccess: ["RESTAURANT"], email: "m@x.com" },
    { id: ID("c"), name: "Acc", role: "ACCOUNTANT", appAccess: [], email: "acc@x.com" }, { id: ID("d"), name: "Wendy", role: "WAITER", appAccess: ["RESTAURANT"], email: "w@x.com" },
    { id: ID("e"), name: "Kit", role: "KITCHEN", appAccess: ["RESTAURANT"], email: "k@x.com" }, { id: ID("f"), name: "Shopper", role: "CUSTOMER", appAccess: [], email: "c@x.com" },
    { id: ID("g"), name: "Store waiter", role: "WAITER", appAccess: ["SUPERMARKET"], email: "sw@x.com" },
  ];
  T.restaurantTable = [{ id: ID("t1"), name: "Table 1", zone: null, seats: 4, sortOrder: 1, isActive: true }, { id: ID("t2"), name: "Table 2", zone: null, seats: 2, sortOrder: 2, isActive: true }, { id: ID("t3"), name: "Closed", sortOrder: 3, isActive: false }];
  T.restaurantCategory = [{ id: ID("c1"), name: "Food", parentId: null, isActive: true, sortOrder: 1 }, { id: ID("c2"), name: "Pizza", parentId: ID("c1"), isActive: true, sortOrder: 1 }, { id: ID("c3"), name: "Hidden", parentId: null, isActive: false, sortOrder: 9 }];
  T.restaurantItem = [{ id: ID("i1"), name: "Margherita", price: 5000, categoryId: ID("c2"), isAvailable: true, allergens: [], description: "x" }, { id: ID("i2"), name: "Sold out", price: 100, categoryId: ID("c2"), isAvailable: false, allergens: [] }, { id: ID("i3"), name: "Tiramisu", price: 2500.5, categoryId: ID("c1"), isAvailable: true, allergens: [] }];
  T.warehouseProduct = [{ id: ID("w1"), name: "Mozzarella", sku: "MOZ", status: "ACTIVE", images: ["http://i/x.jpg"] }];
};

(async () => {
  const express = (await import("express")).default;
  const { errorHandler } = await import("../src/middlewares/errorHandler");
  const routes = (await import("../src/routes/restaurant.routes")).default;
  const { generateAccessToken } = await import("../src/utils/jwt");
  const app = express(); app.use(express.json()); app.use("/api/v1/restaurant", routes); app.use(errorHandler);
  const server = http.createServer(app); await new Promise<void>((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${(server.address() as any).port}/api/v1/restaurant`;
  const call = async (who: string | null, method: string, url: string, body?: any) => {
    const u = T.user.find((x) => x.id === (who ? ID(who) : ""));
    const headers: any = { "content-type": "application/json" };
    if (u) headers.authorization = `Bearer ${generateAccessToken({ userId: u.id, email: u.email, role: u.role })}`;
    const r = await fetch(base + url, { method, headers, body: body && method !== "GET" ? JSON.stringify(body) : undefined });
    const text = await r.text(); let b: any = {}; try { b = JSON.parse(text); } catch { b = { text }; }
    return { status: r.status, body: b };
  };
  const order = (who = "d", extra: any = {}) => call(who, "POST", "/orders", { tableId: ID("t1"), customerName: "Ada", items: [{ itemId: ID("i1"), qty: 2 }], ...extra });

  // ═══ public menu & sign-in gate ═══
  reset(); let r = await call(null, "GET", "/public/menu");
  assert.equal(r.status, 200); assert.deepEqual(r.body.data.items.map((i: any) => i.name).sort(), ["Margherita", "Tiramisu"], "only available items"); assert.deepEqual(r.body.data.categories.map((c: any) => c.name).sort(), ["Food", "Pizza"], "only active categories");
  assert.equal(r.body.data.site.name, "Little Sicily"); assert.equal("soundEnabled" in r.body.data.site, false, "no internal settings on the public page");
  assert.equal((await call(null, "GET", "/me")).status, 401);
  assert.equal((await call("f", "GET", "/me")).status, 403, "a shop customer is not restaurant staff");
  assert.equal((await call("g", "GET", "/me")).status, 403, "a waiter of another app has no restaurant access");
  for (const who of ["a", "b", "c", "d", "e"]) assert.equal((await call(who, "GET", "/me")).status, 200, who);
  r = await call("c", "GET", "/me"); assert.equal(r.body.data.policy.canFloor, false); assert.equal(r.body.data.policy.canViewReports, true);

  // ═══ waiter: taking orders ═══
  r = await order(); assert.equal(r.status, 201, JSON.stringify(r.body)); const o1 = r.body.data;
  assert.equal(o1.total, 10000); assert.equal(o1.items[0].name, "Margherita"); assert.equal(o1.status, "NOT_ATTENDED"); assert.equal(o1.waiterName, "Wendy"); assert.match(o1.number, /^RO-\d{6}-[0-9A-Z]{4}$/); assert.equal(o1.tableName, "Table 1");
  r = await order("d", { items: [{ itemId: ID("i1"), qty: 1, price: 1 }] }); assert.equal(r.body.data.total, 5000, "the client cannot set the price");
  assert.equal((await order("d", { items: [{ itemId: ID("i2"), qty: 1 }] })).status, 400, "sold-out item refused");
  assert.equal((await order("d", { items: [] })).status, 400); assert.equal((await order("d", { tableId: ID("t3") })).status, 400, "switched-off table");
  assert.equal((await order("d", { tableId: ID("t9") })).status, 404); assert.equal((await order("d", { tableId: "nope" })).status, 400);
  for (const who of ["e", "c"]) assert.equal((await order(who)).status, 403, `${who} cannot take orders`);
  assert.equal((await order("b")).status, 201, "a manager can");

  // ═══ floor board & kitchen feed ═══
  r = await call("d", "GET", "/board"); assert.equal(r.status, 200); const t1 = r.body.data.tables.find((t: any) => t.id === ID("t1")); assert.equal(t1.active, 3); assert.equal(t1.notAttended, 3); assert.equal(r.body.data.tables.length, 2, "switched-off tables are not on the floor");
  assert.equal((await call("e", "GET", "/board")).status, 403, "kitchen uses the feed, not the floor board"); assert.equal((await call("c", "GET", "/board")).status, 403);
  r = await call("e", "GET", "/orders/feed"); assert.equal(r.status, 200); assert.equal(r.body.data.orders.length, 3); assert.equal(r.body.data.soundEnabled, true);
  assert.equal((await call("d", "GET", "/orders/feed")).status, 403); assert.equal((await call("c", "GET", "/orders/feed")).status, 403);
  r = await call("d", "GET", `/orders?tableId=${ID("t1")}&active=1`); assert.equal(r.body.data.length, 3);

  // ═══ status changes ═══
  const st = (who: string, id: string, status: string) => call(who, "PATCH", `/orders/${id}/status`, { status });
  assert.equal((await st("d", o1.id, "ATTENDING")).status, 403, "a waiter cannot run the kitchen");
  r = await st("e", o1.id, "ATTENDING"); assert.equal(r.status, 200); assert.equal(r.body.data.status, "ATTENDING"); assert.equal(r.body.data.statusByName, "Kit");
  assert.equal((await st("d", o1.id, "SERVED")).status, 400, "not served before it is ready");
  assert.equal((await st("e", o1.id, "READY")).status, 200);
  r = await call("d", "GET", "/board"); const t1b = r.body.data.tables.find((t: any) => t.id === ID("t1")); assert.equal(t1b.ready, 1);
  assert.equal((await st("c", o1.id, "SERVED")).status, 403, "accountant is view only");
  assert.equal((await st("d", o1.id, "SERVED")).status, 200, "the waiter serves a ready order");
  assert.equal((await st("e", o1.id, "READY")).status, 400, "served is final"); assert.equal((await st("e", ID("zz"), "READY")).status, 404);
  r = await call("d", "GET", "/board"); assert.equal(r.body.data.tables.find((t: any) => t.id === ID("t1")).active, 2, "served tickets leave the badge");

  // ═══ accountant: look but do not touch ═══
  for (const u of ["/orders", "/reports", "/stock", "/stock/movements", "/tables", "/items", "/categories", "/settings"]) assert.equal((await call("c", "GET", u)).status, 200, `accountant reads ${u}`);
  for (const [m, u] of [["POST", "/tables"], ["POST", "/items"], ["POST", "/categories"], ["POST", "/stock"], ["PUT", "/settings"], ["POST", "/staff"], ["GET", "/staff"], ["POST", `/stock/${ID("x")}/adjust`], ["POST", `/stock/${ID("x")}/usage`], ["POST", `/stock/${ID("x")}/wastage`]] as const) assert.equal((await call("c", m, u, { name: "x" })).status, 403, `accountant cannot ${m} ${u}`);
  assert.equal((await call("c", "GET", "/suggestions")).status, 403);

  // ═══ manager vs admin ═══
  r = await call("b", "POST", "/tables", { name: "Table 9", seats: 6 }); assert.equal(r.status, 201); assert.equal((await call("b", "POST", "/tables", { name: "table 9" })).status, 409, "no duplicate names, any case");
  assert.equal((await call("b", "POST", "/categories", { name: "Wines" })).status, 201); const nc = T.restaurantCategory.find((c) => c.name === "Wines")!;
  assert.equal((await call("b", "POST", "/categories", { name: "Reds", parentId: ID("c2") })).status, 400, "only two levels");
  assert.equal((await call("b", "POST", "/categories", { name: "Reds", parentId: nc.id })).status, 201);
  r = await call("b", "POST", "/items", { name: "Chianti", price: "12000", categoryId: nc.id, warehouseProductId: ID("w1") }); assert.equal(r.status, 201); assert.equal(r.body.data.price, 12000); assert.equal(r.body.data.warehouseProductId, ID("w1"));
  assert.equal((await call("b", "POST", "/items", { name: "Bad", price: -5, categoryId: nc.id })).status, 400); assert.equal((await call("b", "POST", "/items", { name: "Bad", price: 5, categoryId: ID("nn") })).status, 404);
  assert.equal((await call("b", "POST", "/items", { name: "Bad", price: 5, categoryId: nc.id, warehouseProductId: ID("w9") })).status, 404, "must be a real warehouse product");
  assert.equal((await call("b", "POST", "/staff", { name: "N", email: "n@x.com", password: "Passw0rd!x", role: "WAITER" })).status, 403, "only the admin adds people");
  assert.equal((await call("b", "PUT", "/settings", { soundEnabled: false })).status, 403);
  r = await call("b", "GET", "/suggestions?q=mozz"); assert.equal(r.status, 200); assert.equal(r.body.data[0].name, "Mozzarella"); assert.equal(r.body.data[0].onMenu, true, "Chianti was linked to it above"); assert.equal(r.body.data[0].inKitchenStock, false);
  assert.equal("cost" in r.body.data[0], false);
  // a table with history cannot be deleted
  assert.equal((await call("b", "DELETE", `/tables/${ID("t1")}`)).status, 409); assert.equal((await call("b", "PUT", `/tables/${ID("t1")}`, { isActive: false })).status, 409, "open orders keep it on");
  assert.equal((await call("b", "DELETE", `/tables/${T.restaurantTable.find((t) => t.name === "Table 9")!.id}`)).status, 200);

  // ═══ admin: staff ═══
  r = await call("a", "POST", "/staff", { name: "Nina", email: "Nina@X.com", password: "Passw0rd!x", role: "WAITER" }); assert.equal(r.status, 201, JSON.stringify(r.body)); const nina = r.body.data;
  const row = T.user.find((u) => u.id === nina.id)!; assert.deepEqual(row.appAccess, ["RESTAURANT"]); assert.equal(row.email, "nina@x.com"); assert.notEqual(row.password, "Passw0rd!x", "stored hashed"); assert.equal("password" in nina, false);
  assert.equal((await call("a", "POST", "/staff", { name: "Dup", email: "nina@x.com", password: "Passw0rd!x", role: "WAITER" })).status, 409);
  assert.equal((await call("a", "POST", "/staff", { name: "Root", email: "r@x.com", password: "Passw0rd!x", role: "ADMIN" })).status, 400, "cannot create admins here");
  assert.equal((await call("a", "POST", "/staff", { name: "W", email: "w2@x.com", password: "weak", role: "WAITER" })).status, 400);
  assert.equal((await call("a", "POST", "/staff", { name: "W", email: "bad", password: "Passw0rd!x", role: "WAITER" })).status, 400);
  r = await call("a", "GET", "/staff"); assert.ok(r.body.data.every((u: any) => !("password" in u))); assert.ok(r.body.data.some((u: any) => u.email === "nina@x.com")); assert.ok(!r.body.data.some((u: any) => u.email === "c@x.com"), "shop customers are not listed");
  assert.equal((await call("a", "PUT", `/staff/${nina.id}`, { role: "KITCHEN" })).status, 200); assert.equal(T.user.find((u) => u.id === nina.id)!.role, "KITCHEN");
  assert.equal((await call("a", "PUT", `/staff/${nina.id}`, { role: "ADMIN" })).status, 400); assert.equal((await call("a", "PUT", `/staff/${ID("a")}`, { name: "x" })).status, 400, "the admin account is not edited here");
  T.user.find((u) => u.id === nina.id)!.restaurantRefreshToken = "tok";
  assert.equal((await call("a", "DELETE", `/staff/${nina.id}`)).status, 200); const gone = T.user.find((u) => u.id === nina.id)!; assert.deepEqual(gone.appAccess, []); assert.equal(gone.restaurantRefreshToken, null, "their session ends too"); assert.ok(gone, "the account is kept");
  assert.equal((await call("a", "DELETE", `/staff/${nina.id}`)).status, 400, "already removed");

  // ═══ settings and the kitchen sound ═══
  r = await call("a", "PUT", "/settings", { soundEnabled: false, googleReviewUrl: "https://g.page/r/x", name: "Little Sicily Abuja" }); assert.equal(r.status, 200); assert.equal(r.body.data.soundEnabled, false);
  assert.equal((await call("e", "GET", "/orders/feed")).body.data.soundEnabled, false, "the admin switch reaches the kitchen screen"); assert.equal((await call("e", "GET", "/me")).body.data.soundEnabled, false);
  assert.equal((await call("a", "PUT", "/settings", { facebookUrl: "javascript:alert(1)" })).status, 400, "links must be http(s)");
  assert.equal((await call(null, "GET", "/public/menu")).body.data.site.googleReviewUrl, "https://g.page/r/x");

  // ═══ kitchen stock (details are in restaurantInventory.test.ts) ═══
  assert.equal((await call("b", "POST", "/stock", { name: "Flour", unit: "kg", qty: 10 })).status, 403, "a manager cannot conjure stock: only the owner enters an opening quantity");
  r = await call("b", "POST", "/stock", { name: "Flour", unit: "kg", lowAt: 2 }); assert.equal(r.status, 201); const fl = r.body.data; assert.equal(fl.qty, 0);
  r = await call("a", "POST", "/stock", { name: "Sugar", unit: "kg", qty: 10 }); assert.equal(r.status, 201); assert.equal(r.body.data.qty, 10); assert.equal(T.restaurantStockMovement.length, 1, "the opening quantity is a ledger entry");
  const sg = r.body.data;
  r = await call("e", "POST", `/stock/${sg.id}/usage`, { qty: 3, reason: "Used" }); assert.equal(r.status, 201); assert.equal(r.body.data.item.qty, 7); assert.equal(T.restaurantStockMovement.at(-1)!.userName, "Kit");
  assert.equal((await call("e", "POST", `/stock/${sg.id}/usage`, { qty: 50 })).status, 400, "cannot go below zero"); assert.equal(T.restaurantStockItem.find((x) => x.id === sg.id)!.qty, 7);
  assert.equal((await call("e", "POST", `/stock/${sg.id}/usage`, { qty: 0 })).status, 400);
  assert.equal((await call("e", "POST", `/stock/${sg.id}/adjust`, { delta: 5, reason: "x" })).status, 403, "the kitchen has no direct adjustment");
  assert.equal((await call("b", "POST", `/stock/${sg.id}/adjust`, { delta: 5, reason: "x" })).status, 403, "neither has a manager: only the owner corrects stock directly");
  assert.equal((await call("e", "POST", "/stock", { name: "x" })).status, 403, "the kitchen does not set up items");
  assert.equal((await call("d", "GET", "/stock")).status, 403);
  void fl;

  // ═══ reports ═══
  r = await call("c", "GET", "/reports"); assert.equal(r.status, 200); assert.equal(r.body.data.totals.sales, 10000, "only the served order counts"); assert.equal(r.body.data.totals.servedOrders, 1); assert.equal(r.body.data.byWaiter[0].name, "Wendy");
  assert.equal((await call("d", "GET", "/reports")).status, 403); assert.equal((await call("c", "GET", "/reports?from=nonsense")).status, 400);

  // ═══ table QR codes & guest orders ═══
  reset();
  r = await call("d", "GET", "/tables"); assert.equal(r.status, 200); assert.ok(r.body.data.every((t: any) => !("qrToken" in t)), "a waiter never sees the customer QR secret");
  r = await call("a", "GET", "/tables"); const toks = r.body.data.map((t: any) => t.qrToken);
  assert.ok(toks.every((t: string) => /^[A-Za-z0-9_-]{16}$/.test(t)), "every table gets a secret the first time the admin looks"); assert.equal(new Set(toks).size, toks.length, "no two tables share a secret");
  const tok1 = r.body.data.find((t: any) => t.name === "Table 1").qrToken, tokClosed = r.body.data.find((t: any) => t.name === "Closed").qrToken;
  r = await call("b", "POST", "/tables", { name: "Table 9" }); assert.equal(r.status, 201); assert.match(r.body.data.qrToken, /^[A-Za-z0-9_-]{16}$/, "a new table is born with its secret");
  r = await call(null, "GET", `/public/table/${tok1}`); assert.equal(r.status, 200); assert.equal(r.body.data.table.name, "Table 1"); assert.deepEqual(r.body.data.orders, []);
  assert.equal((await call(null, "GET", "/public/table/not-a-real-code-at-all")).status, 404, "unknown code"); assert.equal((await call(null, "GET", "/public/table/x")).status, 404, "malformed code");
  assert.equal((await call(null, "GET", `/public/table/${tokClosed}`)).status, 404, "a switched-off table takes no orders");

  const g = (body: any, tk = tok1) => call(null, "POST", `/public/table/${tk}/orders`, body);
  r = await g({ items: [{ itemId: ID("i1"), qty: 2, price: 1 }], customerName: "Zed", customerPhone: "0803", note: "no salt" });
  assert.equal(r.status, 201, JSON.stringify(r.body)); assert.equal(r.body.data.total, 10000, "price comes from the menu"); assert.ok(!("customerName" in r.body.data) && !("customerPhone" in r.body.data), "the guest gets no personal data back");
  const gRow = T.restaurantOrder[0]; assert.equal(gRow.source, "GUEST"); assert.equal(gRow.waiterName, "Guest"); assert.equal(gRow.waiterId, null); assert.equal(gRow.tableName, "Table 1"); assert.equal(gRow.customerPhone, null, "a guest phone number is not stored"); assert.equal(gRow.customerName, "Zed");
  assert.equal((await g({ items: [{ itemId: ID("i2"), qty: 1 }] })).status, 400, "sold-out item refused"); assert.equal((await g({ items: [] })).status, 400); assert.equal((await g({ items: [{ itemId: ID("i1"), qty: 100 }] })).status, 400);
  r = await order("d"); assert.equal(r.body.data.source, "STAFF"); assert.equal(r.body.data.waiterName, "Wendy");
  r = await call("d", "GET", `/orders?tableId=${ID("t1")}`); assert.deepEqual(r.body.data.map((o: any) => o.source).sort(), ["GUEST", "STAFF"], "staff see who created each order");
  r = await call(null, "GET", `/public/table/${tok1}`); assert.equal(r.body.data.orders.length, 2, "the guest sees the orders on their table"); assert.ok(r.body.data.orders.every((o: any) => !("waiterName" in o) && !("customerPhone" in o)));
  assert.equal((await call(null, "GET", "/orders")).status, 401, "the QR code does not open the staff screens");
  assert.equal((await g({ items: [{ itemId: ID("i1"), qty: 1 }] }, tokClosed)).status, 404);
  // limits: 3 guest orders waiting per table, then 6 hits per device per 10 minutes
  assert.equal((await g({ items: [{ itemId: ID("i1"), qty: 1 }] })).status, 201); assert.equal((await g({ items: [{ itemId: ID("i1"), qty: 1 }] })).status, 201);
  r = await g({ items: [{ itemId: ID("i1"), qty: 1 }] }); assert.equal(r.status, 429); assert.match(r.body.message, /waiter/i);
  T.restaurantOrder.forEach((o) => (o.status = "SERVED"));
  for (let i = 0; i < 3; i++) assert.equal((await g({ items: [{ itemId: ID("i1"), qty: 1 }] })).status, 201);
  T.restaurantOrder.forEach((o) => (o.status = "SERVED"));
  r = await g({ items: [{ itemId: ID("i1"), qty: 1 }] }); assert.equal(r.status, 429); assert.match(r.body.message, /device/i, "one device cannot flood a table");
  // rotating the secret kills the printed code
  assert.equal((await call("d", "POST", `/tables/${ID("t1")}/qr`)).status, 403); r = await call("a", "POST", `/tables/${ID("t1")}/qr`); assert.equal(r.status, 200); assert.notEqual(r.body.data.qrToken, tok1);
  assert.equal((await call(null, "GET", `/public/table/${tok1}`)).status, 404, "the old printed code stops working"); assert.equal((await call(null, "GET", `/public/table/${r.body.data.qrToken}`)).status, 200);

  // ═══ printing from the tablet: the first press prints, later presses are marked reprints; printer addresses live in the settings ═══
  reset();
  r = await order("d"); assert.equal(r.status, 201); const pid = r.body.data.tickets[0].id;
  assert.equal((await call(null, "POST", `/orders/${pid}/print`)).status, 401);
  r = await call("d", "POST", `/orders/${pid}/print`); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.data.first, true, "first press = the real print"); assert.equal(r.body.data.copy, 1); assert.equal(r.body.data.order.printCount, 1);
  assert.ok(T.restaurantOrder.find((o) => o.id === pid)!.printedAt, "marked as printed, so a station screen never prints it a second time");
  assert.equal((T.restaurantOrderEvent ?? []).filter((e) => e.kind === "REPRINT").length, 0, "the first print is not a reprint in the history");
  r = await call("d", "POST", `/orders/${pid}/print`); assert.equal(r.body.data.first, false, "second press = a reprint"); assert.equal(r.body.data.copy, 2);
  assert.equal((T.restaurantOrderEvent ?? []).filter((e) => e.kind === "REPRINT").length, 1, "the reprint is written on the order's history");
  T.restaurantOrder.find((o) => o.id === pid)!.status = "CANCELLED"; assert.equal((await call("d", "POST", `/orders/${pid}/print`)).status, 400, "a cancelled ticket is not printed");
  r = await order("d", { items: [{ itemId: ID("i1"), qty: 1 }] }); const pid2 = r.body.data.tickets[0].id;
  r = await call("e", "POST", `/orders/${pid2}/print`); assert.equal(r.body.data.first, true, "the kitchen account may print too");
  assert.equal((await call("c", "POST", `/orders/${pid2}/print`)).status, 403, "an accountant cannot print slips");
  // printer addresses
  r = await call("a", "PUT", "/settings", { kitchenPrinterIp: " 192.168.1.50 ", barPrinterIp: "192.168.1.51", barPrinterPort: "9101" }); assert.equal(r.status, 200, JSON.stringify(r.body));
  r = await call("d", "GET", "/settings"); assert.equal(r.body.data.kitchenPrinterIp, "192.168.1.50"); assert.equal(r.body.data.barPrinterIp, "192.168.1.51"); assert.equal(r.body.data.barPrinterPort, 9101); assert.ok(r.body.data.kitchenPrinterPort == null, "empty port = 9100 in the apps");
  assert.equal((await call("a", "PUT", "/settings", { barPrinterIp: "http://192.168.1.51" })).status, 400, "an address with http:// is refused"); assert.equal((await call("a", "PUT", "/settings", { barPrinterPort: 70000 })).status, 400);
  assert.equal((await call("d", "PUT", "/settings", { barPrinterIp: "10.0.0.9" })).status, 403, "only the owner side changes printers");
  r = await call("a", "PUT", "/settings", { barPrinterIp: "" }); assert.ok(r.body.data.barPrinterIp == null, "empty clears a printer");
  r = await call(null, "GET", "/public/menu"); assert.ok(!JSON.stringify(r.body).includes("192.168.1.50"), "the public menu never shows where the printers are");

  // out-of-stock products: shown by default (no stock shown anywhere); the admin can choose to hide them
  {
    const cat = (await call("b", "POST", "/categories", { name: "Beers" })).body.data;
    const stk = (await call("b", "POST", "/stock", { name: "Becks bottle", unit: "pcs" })).body.data;
    const it = (await call("b", "POST", "/items", { name: "Becks", price: 4000, categoryId: cat.id })).body.data;
    assert.equal((await call("b", "PUT", `/items/${it.id}/tracking`, { trackingMode: "DIRECT_STOCK_TRACKED", directStockItemId: stk.id, directQtyPerSale: 1 })).status, 200, "tracked to one stock item");
    r = await call(null, "GET", "/public/menu"); assert.ok(r.body.data.items.some((i: any) => i.id === it.id), "zero stock is shown by default");
    assert.ok(!JSON.stringify(r.body.data.items).includes('"qty"') && !JSON.stringify(r.body.data.items).includes("stock"), "no stock figures in the menu");
    assert.equal((await call("d", "PUT", "/settings", { hideOutOfStock: true })).status, 403, "only the owner side decides");
    assert.equal((await call("a", "PUT", "/settings", { hideOutOfStock: true })).status, 200);
    r = await call(null, "GET", "/public/menu"); assert.ok(!r.body.data.items.some((i: any) => i.id === it.id), "hidden when out of stock and the admin chose to hide");
    T.restaurantStockItem.find((x) => x.id === stk.id)!.qty = 12;
    r = await call(null, "GET", "/public/menu"); assert.ok(r.body.data.items.some((i: any) => i.id === it.id), "back on the menu once there is stock");
    await call("a", "PUT", "/settings", { hideOutOfStock: false });
    T.restaurantStockItem.find((x) => x.id === stk.id)!.qty = 0;
    r = await call(null, "GET", "/public/menu"); assert.ok(r.body.data.items.some((i: any) => i.id === it.id), "switched back: zero stock shown again");
  }

  server.close(); console.log("restaurantHttp: all tests passed");
})().catch((e) => { console.error(e); process.exit(1); });
