// Run: npx tsx tests/approvalHttp.test.ts
// End-to-end over real HTTP: router → controller → services → real approve/reject cores,
// with an in-memory fake Prisma.
import assert from "node:assert/strict";
import path from "node:path";
import http from "node:http";

const stub = (id: string, exports: any) => {
  const p = require.resolve(id);
  require.cache[p] = { id: p, filename: p, loaded: true, children: [], paths: [], path: path.dirname(p), exports } as any;
};
type Row = Record<string, any>;
const T: Record<string, Row[]> = {};
const resetDb = () => {
  for (const k of ["approvalLink","siteSetting","user","stockApprovalRequest","voidApprovalRequest","productDeleteApprovalRequest","product","activityLog","pOSOrder"]) T[k] = [];
  T.siteSetting = [{ id: "S", emailApprovalEnabled: true }];
  T.user = [{ id: "A1", email: "boss@shop.com", name: "Boss", role: "ADMIN" }, { id: "U1", email: "staff@shop.com", name: "Staff", role: "STAFF" }];
  T.stockApprovalRequest = [{ id: "R1", status: "PENDING", productId: "P1", productName: "Milo", productSku: "S1", requestedByName: "Precious", currentQty: 5, requestedQty: 9, reason: "recount", source: "INVENTORY", createdAt: new Date() }];
  T.voidApprovalRequest = [{ id: "V1", status: "PENDING", posOrderId: "O-missing", posOrderNumber: "POS-9", orderTotal: 100, requestedByName: "Precious", requestedByRole: "STAFF", reason: "oops", createdAt: new Date() }];
};
const match = (r: Row, w: Row = {}) => Object.entries(w).every(([k, v]) => (v && typeof v === "object" && !(v instanceof Date) && "not" in (v as any)) ? r[k] !== (v as any).not : r[k] === v);
const model = (n: string) => ({
  findFirst: async () => T[n][0] ?? null,
  findMany: async ({ where }: any = {}) => T[n].filter((r) => match(r, where)),
  findUnique: async ({ where }: any) => T[n].find((r) => match(r, where)) ?? null,
  create: async ({ data }: any) => { const row = { id: `${n}${T[n].length + 1}`, usedAt: null, ...data }; T[n].push(row); return row; },
  update: async ({ where, data }: any) => { const r = T[n].find((x) => match(x, where)); if (!r) throw new Error("not found"); Object.assign(r, data); return r; },
  updateMany: async ({ where, data }: any) => { const rows = T[n].filter((r) => match(r, where)); rows.forEach((r) => Object.assign(r, data)); return { count: rows.length }; },
});
const fake: any = new Proxy({}, { get: (_t, k: string) => (k in T ? model(k) : undefined) });
stub("@prisma/client", { Prisma: { PrismaClientKnownRequestError: class extends Error {}, PrismaClientValidationError: class extends Error {} }, PrismaClient: class {} });
stub("../src/config/database", { __esModule: true, default: fake });
process.env.ADMIN_URL = "https://admin.shop.test";

const flush = () => new Promise((r) => setTimeout(r, 20));

(async () => {
  const express = (await import("express")).default;
  const routes = (await import("../src/routes/approvalLink.routes")).default;
  const { errorHandler } = await import("../src/middlewares/errorHandler");
  const { createApprovalLinks } = await import("../src/services/approvalLinkIssue.service");

  const app = express();
  app.use(express.json());
  app.use("/api/v1/approval-links", routes);
  app.use(errorHandler);
  const server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${(server.address() as any).port}/api/v1/approval-links`;
  const get = (t: string) => fetch(`${base}/${t}`);
  const post = (t: string, body: any) => fetch(`${base}/${t}/decision`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const issue = async (type: any, id: string, email = "boss@shop.com") =>
    (await createApprovalLinks({ requestType: type, requestId: id, recipientEmails: [email] })).get(email)!.split("/approve/")[1];

  // 1) GET valid: 200, no-store, and NOT consumed by repeated opens
  resetDb();
  let tok = await issue("STOCK", "R1");
  for (let i = 0; i < 3; i++) {
    const r = await get(tok);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("cache-control"), "no-store");
    const j: any = await r.json();
    assert.equal(j.data.type, "STOCK");
    assert.equal(j.data.request.summary.requestedQty, 9);
  }
  assert.equal(T.approvalLink[0].usedAt, null, "GET never consumes");

  // 2) unknown token → identical generic 404
  const unknown = await get("nope-nope");
  assert.equal(unknown.status, 404);
  const unknownBody = await unknown.json();

  // 3) reject needs a note (400), then works once
  let r = await post(tok, { decision: "REJECT" });
  assert.equal(r.status, 400);
  assert.equal(T.approvalLink[0].usedAt, null, "bad input leaves link usable");
  r = await post(tok, { decision: "REJECT", note: "wrong count" });
  assert.equal(r.status, 200);
  assert.equal(T.stockApprovalRequest[0].status, "REJECTED");
  assert.equal(T.stockApprovalRequest[0].reviewedByName, "Boss");
  assert.equal(T.stockApprovalRequest[0].reviewNote, "wrong count");
  await flush();
  assert.equal(T.activityLog.length, 1);
  assert.equal(T.activityLog[0].metadata.via, "email-link");
  assert.equal(T.activityLog[0].userId, "A1");
  // second use: same generic 404 as unknown (no information leak)
  r = await post(tok, { decision: "REJECT", note: "again" });
  assert.equal(r.status, 404);
  assert.deepEqual(await r.json(), unknownBody, "used link is indistinguishable from unknown");
  assert.equal((await get(tok)).status, 404);

  // 4) action fails (order gone) → NOT shown as "link invalid" (409), link released, request still PENDING
  resetDb();
  tok = await issue("VOID", "V1");
  r = await post(tok, { decision: "APPROVE" });
  assert.equal(r.status, 409, "failed action must not look like an invalid link");
  assert.ok(((await r.json()) as any).message.length > 0);
  assert.equal(T.approvalLink[0].usedAt, null, "link released after failed action");
  assert.equal(T.voidApprovalRequest[0].status, "PENDING");

  // 5) kill switch: off → GET and POST both generic 404
  resetDb();
  tok = await issue("STOCK", "R1");
  T.siteSetting[0].emailApprovalEnabled = false;
  assert.equal((await get(tok)).status, 404);
  assert.equal((await post(tok, { decision: "REJECT", note: "x" })).status, 404);
  assert.equal(T.stockApprovalRequest[0].status, "PENDING");
  T.siteSetting[0].emailApprovalEnabled = true;
  assert.equal((await get(tok)).status, 200, "switch back on revives unused links");

  // 6) approver demoted after the email was sent → dead
  T.user[0].role = "STAFF";
  assert.equal((await get(tok)).status, 404);
  T.user[0].role = "ADMIN";

  // 7) request decided in the app first → link dead
  T.stockApprovalRequest[0].status = "APPROVED";
  assert.equal((await get(tok)).status, 404);

  // 8) race: two simultaneous decisions → exactly one wins
  resetDb();
  tok = await issue("STOCK", "R1");
  const [a, b] = await Promise.all([post(tok, { decision: "REJECT", note: "one" }), post(tok, { decision: "REJECT", note: "two" })]);
  assert.deepEqual([a.status, b.status].sort(), [200, 404]);
  await flush();
  assert.equal(T.activityLog.length, 1, "action ran exactly once");

  // 9) sibling links (second admin) die when the first is used
  resetDb();
  T.user.push({ id: "A2", email: "second@shop.com", name: "Second", role: "ADMIN" });
  const t1 = await issue("STOCK", "R1", "boss@shop.com");
  const t2 = await issue("STOCK", "R1", "second@shop.com");
  assert.equal((await post(t1, { decision: "REJECT", note: "no" })).status, 200);
  assert.equal((await get(t2)).status, 404, "other admin's link is dead too");

  // 10) garbage body / bad decision value
  resetDb();
  tok = await issue("STOCK", "R1");
  assert.equal((await post(tok, { decision: "DELETE_EVERYTHING" })).status, 400);
  assert.equal((await post(tok, undefined as any)).status, 400);
  assert.equal(T.approvalLink[0].usedAt, null);

  server.close();
  console.log("approvalHttp: all tests passed");
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
