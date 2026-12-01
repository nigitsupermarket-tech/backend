// Run: npx tsx tests/approvalCore.test.ts
// Exercises the exported approve/reject cores against an in-memory fake of
// the Prisma client (module-stubbed before the controllers are imported).
import assert from "node:assert/strict";
import path from "node:path";
import Module from "node:module";

// ── in-memory fake prisma ───────────────────────────────────────────
type Row = Record<string, any>;
const tables: Record<string, Row[]> = {
  stockApprovalRequest: [],
  voidApprovalRequest: [],
  productDeleteApprovalRequest: [],
  product: [],
  activityLog: [],
};
const model = (name: string) => ({
  findUnique: async ({ where }: any) => tables[name].find((r) => r.id === where.id) ?? null,
  update: async ({ where, data }: any) => {
    const row = tables[name].find((r) => r.id === where.id);
    if (!row) throw new Error("not found");
    Object.assign(row, data);
    return row;
  },
  create: async ({ data }: any) => {
    tables[name].push({ ...data });
    return data;
  },
});
const fakePrisma: any = new Proxy({}, { get: (_t, k: string) => (k in tables ? model(k) : undefined) });

const dbPath = require.resolve("../src/config/database");
(Module as any)._cache?.[dbPath];
require.cache[dbPath] = {
  id: dbPath, filename: dbPath, loaded: true, children: [], paths: [], path: path.dirname(dbPath),
  exports: { __esModule: true, default: fakePrisma },
} as any;

// The generated Prisma client may be absent (offline sandbox); the controllers
// only need the error classes at runtime, so stub the package too.
const pcPath = require.resolve("@prisma/client");
class PrismaClientKnownRequestError extends Error {}
class PrismaClientValidationError extends Error {}
require.cache[pcPath] = {
  id: pcPath, filename: pcPath, loaded: true, children: [], paths: [], path: path.dirname(pcPath),
  exports: { Prisma: { PrismaClientKnownRequestError, PrismaClientValidationError }, PrismaClient: class {} },
} as any;

const reset = () => {
  for (const k of Object.keys(tables)) tables[k] = [];
};
const actor = { id: "A1", name: "Boss" };
const flush = () => new Promise((r) => setTimeout(r, 10)); // activityLogger is fire-and-forget

(async () => {
  const stock = await import("../src/controllers/stockApproval.controller");
  const pos = await import("../src/controllers/pos.controller");
  const prod = await import("../src/controllers/product.controller");

  const cases: Array<{ name: string; table: string; reject: Function; approve: Function; seed: Row }> = [
    { name: "stock", table: "stockApprovalRequest", reject: stock.rejectStockCore, approve: stock.approveStockCore,
      seed: { id: "R1", productId: "P1", productName: "Milo", productSku: "S", status: "PENDING" } },
    { name: "void", table: "voidApprovalRequest", reject: pos.rejectVoidCore, approve: pos.approveVoidCore,
      seed: { id: "R1", posOrderId: "O1", posOrderNumber: "POS-1", status: "PENDING" } },
    { name: "product delete", table: "productDeleteApprovalRequest", reject: prod.rejectProductDeleteCore, approve: prod.approveProductDeleteCore,
      seed: { id: "R1", productId: "P1", productName: "Milo", productSku: "S", status: "PENDING" } },
  ];

  for (const c of cases) {
    assert.equal(typeof c.reject, "function", `${c.name}: reject core exported`);
    assert.equal(typeof c.approve, "function", `${c.name}: approve core exported`);

    // reject: PENDING → REJECTED with reviewer fields
    reset();
    tables[c.table] = [{ ...c.seed }];
    tables.product = [{ id: "P1", pendingDeleteRequest: true }];
    await c.reject("R1", actor, "not needed", "email-link");
    const row = tables[c.table][0];
    assert.equal(row.status, "REJECTED", `${c.name}: status`);
    assert.equal(row.reviewedBy, "A1", `${c.name}: reviewedBy`);
    assert.equal(row.reviewedByName, "Boss", `${c.name}: reviewedByName`);
    assert.equal(row.reviewNote, "not needed", `${c.name}: note stored`);
    assert.ok(row.reviewedAt instanceof Date, `${c.name}: reviewedAt`);
    await flush();
    assert.equal(tables.activityLog.length, 1, `${c.name}: one activity row`);
    assert.equal(tables.activityLog[0].userId, "A1");
    assert.equal(tables.activityLog[0].metadata.via, "email-link", `${c.name}: via recorded`);

    // default via is "app"
    reset();
    tables[c.table] = [{ ...c.seed }];
    tables.product = [{ id: "P1", pendingDeleteRequest: true }];
    await c.reject("R1", actor, "x");
    await flush();
    assert.equal(tables.activityLog[0].metadata.via, "app", `${c.name}: default via`);

    // guards: not pending / not found — for reject AND approve
    for (const [label, fn] of [["reject", c.reject], ["approve", c.approve]] as const) {
      reset();
      tables[c.table] = [{ ...c.seed, status: "APPROVED" }];
      await assert.rejects(fn("R1", actor, "n"), /no longer pending/i, `${c.name} ${label}: not pending`);
      reset();
      await assert.rejects(fn("missing", actor, "n"), /not found/i, `${c.name} ${label}: not found`);
    }
  }

  // delete-reject unfreezes the product
  reset();
  tables.productDeleteApprovalRequest = [{ ...cases[2].seed }];
  tables.product = [{ id: "P1", pendingDeleteRequest: true }];
  await prod.rejectProductDeleteCore("R1", actor, "keep it");
  assert.equal(tables.product[0].pendingDeleteRequest, false, "product unfrozen on delete-reject");

  console.log("approvalCore: all tests passed");
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
