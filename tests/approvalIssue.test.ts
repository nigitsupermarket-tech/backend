// Run: npx tsx tests/approvalIssue.test.ts
// Link issuing + production ApprovalDeps against an in-memory fake Prisma.
import assert from "node:assert/strict";
import path from "node:path";

// Stub modules that need a generated Prisma client / real DB (offline-safe).
const stub = (id: string, exports: any) => {
  const p = require.resolve(id);
  require.cache[p] = { id: p, filename: p, loaded: true, children: [], paths: [], path: path.dirname(p), exports } as any;
};
stub("@prisma/client", { Prisma: { PrismaClientKnownRequestError: class extends Error {}, PrismaClientValidationError: class extends Error {} }, PrismaClient: class {} });
stub("../src/config/database", { __esModule: true, default: {} });

type Row = Record<string, any>;
function makeDb(seed: Partial<Record<string, Row[]>> = {}) {
  const t: Record<string, Row[]> = {
    approvalLink: [], siteSetting: [{ id: "S", emailApprovalEnabled: true }], user: [
      { id: "A1", email: "Boss@Shop.com", name: "Boss", role: "ADMIN" },
      { id: "A2", email: "second@shop.com", name: "Second", role: "ADMIN" },
      { id: "U1", email: "staff@shop.com", name: "Staff", role: "STAFF" },
    ],
    stockApprovalRequest: [], voidApprovalRequest: [], productDeleteApprovalRequest: [],
    ...(seed as any),
  };
  let n = 0;
  const match = (r: Row, where: Row = {}) => Object.entries(where).every(([k, v]) => {
    if (v && typeof v === "object" && !(v instanceof Date)) {
      if ("not" in v) return r[k] !== v.not;
      if ("in" in v) return v.in.includes(r[k]);
    }
    return r[k] === v;
  });
  const model = (name: string) => ({
    findFirst: async () => t[name][0] ?? null,
    findMany: async ({ where }: any = {}) => t[name].filter((r) => match(r, where)),
    findUnique: async ({ where }: any) => t[name].find((r) => match(r, where)) ?? null,
    create: async ({ data }: any) => { const row = { id: `${name}${++n}`, usedAt: null, ...data }; t[name].push(row); return row; },
    update: async ({ where, data }: any) => { const r = t[name].find((x) => match(x, where))!; Object.assign(r, data); return r; },
    updateMany: async ({ where, data }: any) => {
      const rows = t[name].filter((r) => match(r, where)); rows.forEach((r) => Object.assign(r, data)); return { count: rows.length };
    },
  });
  const db: any = new Proxy({}, { get: (_x, k: string) => (k in t ? model(k) : undefined) });
  return { db, t };
}

(async () => {
  const { createApprovalLinks } = await import("../src/services/approvalLinkIssue.service");
  const { buildApprovalDeps } = await import("../src/services/approvalLinkDecision.service");
  const { hashToken } = await import("../src/lib/approvalLinkToken");
  process.env.ADMIN_URL = "https://admin.shop.test";

  // ── issue: only active ADMIN recipients get a link; case-insensitive ──
  {
    const { db, t } = makeDb();
    const m = await createApprovalLinks(
      { requestType: "STOCK", requestId: "R1", recipientEmails: ["boss@shop.com", "STAFF@shop.com", "stranger@x.com"] }, db);
    assert.deepEqual([...m.keys()], ["boss@shop.com"], "staff + unknown get no link");
    const url = m.get("boss@shop.com")!;
    assert.match(url, /^https:\/\/admin\.shop\.test\/approve\/[A-Za-z0-9_-]{43}$/);
    const token = url.split("/approve/")[1];
    assert.equal(t.approvalLink.length, 1);
    assert.equal(t.approvalLink[0].tokenHash, hashToken(token), "only the hash is stored");
    assert.ok(!JSON.stringify(t.approvalLink).includes(token), "raw token never stored");
    assert.equal(t.approvalLink[0].adminUserId, "A1");
    assert.equal(t.approvalLink[0].requestType, "STOCK");
  }
  // ── each recipient gets a distinct link ──
  {
    const { db, t } = makeDb();
    const m = await createApprovalLinks({ requestType: "VOID", requestId: "R2", recipientEmails: ["boss@shop.com", "second@shop.com"] }, db);
    assert.equal(m.size, 2);
    assert.notEqual(m.get("boss@shop.com"), m.get("second@shop.com"));
    assert.equal(t.approvalLink.length, 2);
  }
  // ── feature off → nothing created ──
  {
    const { db, t } = makeDb({ siteSetting: [{ id: "S", emailApprovalEnabled: false }] });
    const m = await createApprovalLinks({ requestType: "STOCK", requestId: "R1", recipientEmails: ["boss@shop.com"] }, db);
    assert.equal(m.size, 0);
    assert.equal(t.approvalLink.length, 0);
  }
  // ── no settings row at all → off ──
  {
    const { db } = makeDb({ siteSetting: [] });
    assert.equal((await createApprovalLinks({ requestType: "STOCK", requestId: "R1", recipientEmails: ["boss@shop.com"] }, db)).size, 0);
  }

  // ── production deps ──
  {
    const { db, t } = makeDb({
      stockApprovalRequest: [{ id: "R1", status: "PENDING", productName: "Milo", productSku: "S1", requestedByName: "Precious", currentQty: 5, requestedQty: 9, reason: "recount", createdAt: new Date(), source: "INVENTORY" }],
    });
    const ran: any[] = [];
    const deps = buildApprovalDeps(db, async (...a: any[]) => { ran.push(a); });
    assert.equal(await deps.isEnabled(), true);
    t.siteSetting[0].emailApprovalEnabled = false;
    assert.equal(await deps.isEnabled(), false, "kill switch is read live, never cached");
    t.siteSetting[0].emailApprovalEnabled = true;

    const view = await deps.loadRequest("STOCK", "R1");
    assert.equal(view!.status, "PENDING");
    assert.equal(view!.requestedBy, "Precious");
    assert.equal((view!.summary as any).requestedQty, 9);
    assert.equal(await deps.loadRequest("STOCK", "nope"), null);

    assert.deepEqual(await deps.getActiveAdmin("A1"), { id: "A1", name: "Boss" });
    assert.equal(await deps.getActiveAdmin("U1"), null, "non-admin rejected");
    assert.equal(await deps.getActiveAdmin("ghost"), null);

    // claim is atomic: first wins, second loses
    const { db: db2, t: t2 } = makeDb();
    const d2 = buildApprovalDeps(db2, async () => {});
    t2.approvalLink.push({ id: "L1", requestType: "STOCK", requestId: "R1", tokenHash: "h", recipientEmail: "a", adminUserId: "A1", usedAt: null });
    t2.approvalLink.push({ id: "L2", requestType: "STOCK", requestId: "R1", tokenHash: "h2", recipientEmail: "b", adminUserId: "A2", usedAt: null });
    assert.equal(await d2.claimLink("L1", "APPROVE"), true);
    assert.equal(await d2.claimLink("L1", "APPROVE"), false, "second claim loses");
    assert.equal(t2.approvalLink[0].decision, "APPROVE");
    await d2.releaseLink("L1");
    assert.equal(t2.approvalLink[0].usedAt, null, "release re-arms the link");
    assert.equal(await d2.claimLink("L1", "REJECT"), true);
    await d2.markSiblingsUsed("STOCK", "R1", "L1", "REJECT");
    assert.ok(t2.approvalLink[1].usedAt instanceof Date, "sibling link killed");
    assert.equal(await d2.claimLink("L2", "APPROVE"), false);

    const found = await d2.findLinkByHash("h2");
    assert.equal(found!.id, "L2");
    assert.equal(await d2.findLinkByHash("zzz"), null);

    await deps.runDecision("STOCK", "R1", "APPROVE", { id: "A1", name: "Boss" }, "ok");
    assert.equal(ran.length, 1, "injected runner is used");
  }

  console.log("approvalIssue: all tests passed");
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
