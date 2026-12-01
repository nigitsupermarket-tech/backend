// Run: npx tsx tests/productRequestHttp.test.ts
// Real router + real JWT role checks + real controller over an in-memory Prisma.
import assert from "node:assert/strict";
import path from "node:path";
import http from "node:http";

const stub = (id: string, exports: any) => {
  const p = require.resolve(id);
  require.cache[p] = { id: p, filename: p, loaded: true, children: [], paths: [], path: path.dirname(p), exports } as any;
};
type Row = Record<string, any>;
const T: Record<string, Row[]> = {};
let seq = 0;
const reset = () => {
  for (const k of ["productRequest", "product", "user", "activityLog"]) T[k] = [];
  T.product = [
    { id: "64b000000000000000000001", name: "Milo", sku: "M1", status: "ACTIVE", stockQuantity: 3, isScalable: false, variations: [] },
    { id: "64b000000000000000000002", name: "Gone", sku: "G1", status: "ACTIVE", stockQuantity: 0, isScalable: false, variations: [] },
  ];
  T.user = [{ id: "64b0000000000000000000aa", name: "Chidi", email: "chidi@mail.com", phone: "08011112222" }];
};
const matchOne = (r: Row, k: string, v: any): boolean => {
  if (k === "OR") return (v as Row[]).some((c) => Object.entries(c).every(([kk, vv]) => matchOne(r, kk, vv)));
  if (v && typeof v === "object" && !(v instanceof Date)) {
    if ("in" in v) return v.in.includes(r[k]);
    if ("not" in v) return r[k] !== v.not;
  }
  return r[k] === v;
};
const match = (r: Row, w: Row = {}) => Object.entries(w).every(([k, v]) => matchOne(r, k, v));
const model = (n: string) => ({
  findFirst: async ({ where }: any = {}) => T[n].find((r) => match(r, where)) ?? null,
  findMany: async ({ where, skip = 0, take = 1e9 }: any = {}) => T[n].filter((r) => match(r, where)).slice(skip, skip + take),
  findUnique: async ({ where }: any) => T[n].find((r) => match(r, where)) ?? null,
  count: async ({ where }: any = {}) => T[n].filter((r) => match(r, where)).length,
  create: async ({ data }: any) => { const row = { id: `64c${String(++seq).padStart(21, "0")}`, createdAt: new Date(), ...data }; T[n].push(row); return row; },
  update: async ({ where, data }: any) => { const r = T[n].find((x) => match(x, where)); if (!r) throw Object.assign(new Error("nf"), { code: "P2025" }); Object.assign(r, data); return r; },
  groupBy: async () => [],
});
const fake: any = new Proxy({}, { get: (_t, k: string) => (k in T ? model(k) : undefined) });
stub("@prisma/client", { Prisma: { PrismaClientKnownRequestError: class extends Error {}, PrismaClientValidationError: class extends Error {} }, PrismaClient: class {} });
stub("../src/config/database", { __esModule: true, default: fake });
const flush = () => new Promise((r) => setTimeout(r, 20));

(async () => {
  const express = (await import("express")).default;
  const routes = (await import("../src/routes/productRequest.routes")).default;
  const { errorHandler } = await import("../src/middlewares/errorHandler");
  const { generateAccessToken } = await import("../src/utils/jwt");
  const tok = (role: string, id = "64b0000000000000000000aa") => generateAccessToken({ userId: id, email: "x@y.z", role });

  const app = express();
  app.use(express.json());
  app.use("/api/v1/product-requests", routes);
  app.use(errorHandler);
  const server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${(server.address() as any).port}/api/v1/product-requests`;
  const call = (method: string, p: string, body?: any, token?: string) =>
    fetch(base + p, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const MILO = "64b000000000000000000001", GONE = "64b000000000000000000002";

  reset();
  // guest submits for out-of-stock product
  let r = await call("POST", "/", { productId: GONE, requestedQty: 5, name: "Ada", phone: "0803 123 4567" });
  assert.equal(r.status, 201);
  assert.equal(T.productRequest.length, 1);
  assert.equal(T.productRequest[0].kind, "OUT_OF_STOCK");
  // same guest again → merged
  r = await call("POST", "/", { productId: GONE, requestedQty: 9, name: "Ada", phone: "08031234567" });
  assert.equal(r.status, 200);
  assert.equal(T.productRequest.length, 1, "no duplicate");
  assert.equal(T.productRequest[0].requestedQty, 9);
  // logged-in customer, quantity beyond stock
  r = await call("POST", "/", { productId: MILO, requestedQty: 10 }, tok("CUSTOMER"));
  assert.equal(r.status, 201);
  assert.equal(T.productRequest[1].userId, "64b0000000000000000000aa");
  assert.equal(T.productRequest[1].kind, "MORE_QUANTITY");
  // validation error is a clean 400 with a message
  r = await call("POST", "/", { productId: MILO, requestedQty: 10, name: "Ada" });
  assert.equal(r.status, 400);
  assert.match(((await r.json()) as any).message, /whatsapp/i);
  // honeypot: looks successful, stores nothing
  const before = T.productRequest.length;
  r = await call("POST", "/", { productId: MILO, requestedQty: 10, name: "Bot", phone: "08031234567", website: "spam" });
  assert.equal(r.status, 201); assert.equal(T.productRequest.length, before);

  // ── staff side: role gating ──
  assert.equal((await call("GET", "/")).status, 401, "anonymous cannot list");
  assert.equal((await call("GET", "/", undefined, tok("CUSTOMER"))).status, 403, "customer cannot list");
  assert.equal((await call("GET", "/", undefined, tok("ACCOUNTANT"))).status, 403, "accountant excluded");
  assert.equal((await call("GET", "/pending-count", undefined, tok("ACCOUNTANT"))).status, 403);
  for (const role of ["ADMIN", "MANAGER", "STAFF", "SALES"]) {
    const l = await call("GET", "/", undefined, tok(role));
    assert.equal(l.status, 200, `${role} can list`);
    const c: any = await (await call("GET", "/pending-count", undefined, tok(role))).json();
    assert.equal(c.data.count, 2, `${role} sees pending count`);
  }
  const list: any = await (await call("GET", "/?status=PENDING", undefined, tok("ADMIN"))).json();
  assert.equal(list.data.requests.length, 2);
  assert.equal(list.data.counts.PENDING, 2);

  // ── handling a request ──
  const id = T.productRequest[0].id;
  assert.equal((await call("PATCH", `/${id}`, { status: "FULFILLED" }, tok("ACCOUNTANT"))).status, 403);
  assert.equal((await call("PATCH", `/${id}`, { status: "NOPE" }, tok("STAFF"))).status, 400);
  r = await call("PATCH", `/${id}`, { status: "FULFILLED", adminNote: "back Friday" }, tok("STAFF", "64b0000000000000000000bb"));
  assert.equal(r.status, 200);
  assert.equal(T.productRequest[0].status, "FULFILLED");
  assert.equal(T.productRequest[0].adminNote, "back Friday");
  assert.equal(T.productRequest[0].handledBy, "64b0000000000000000000bb");
  assert.ok(T.productRequest[0].handledAt instanceof Date);
  const c2: any = await (await call("GET", "/pending-count", undefined, tok("ADMIN"))).json();
  assert.equal(c2.data.count, 1, "badge count drops after handling");
  // reopen clears handler fields
  await call("PATCH", `/${id}`, { status: "PENDING" }, tok("ADMIN"));
  assert.equal(T.productRequest[0].handledBy, null);
  assert.equal((await call("PATCH", `/does-not-exist`, { status: "DECLINED" }, tok("ADMIN"))).status, 404);
  await flush();
  assert.ok(T.activityLog.length >= 2, "handling is logged");

  server.close();
  console.log("productRequestHttp: all tests passed");
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
