// Run: npx tsx tests/approvalEmail.test.ts
// The three admin request emails embed a PERSONAL one-time link per admin.
import assert from "node:assert/strict";
import path from "node:path";

const stub = (id: string, exports: any) => {
  const p = require.resolve(id);
  require.cache[p] = { id: p, filename: p, loaded: true, children: [], paths: [], path: path.dirname(p), exports } as any;
};

// no Resend key and SMTP configured: mail must keep going out through SMTP (the fallback)
process.env.SMTP_HOST = "smtp.test"; process.env.EMAIL_FROM = "shop@x.com"; delete process.env.RESEND_API_KEY;
// capture outgoing mail
const sent: Array<{ to: string; subject: string; html: string; text?: string }> = [];
stub("nodemailer", { __esModule: true, default: { createTransport: () => ({ sendMail: async (m: any) => { sent.push(m); } }) } });
stub("@prisma/client", { Prisma: {}, PrismaClient: class {} });

// tiny fake db
let enabled = true;
let failCreate = false;
const links: any[] = [];
stub("../src/config/database", {
  __esModule: true,
  default: {
    siteSetting: { findFirst: async () => ({ id: "S", emailApprovalEnabled: enabled }) },
    user: { findMany: async () => [
      { id: "A1", email: "boss@shop.com" },
      { id: "A2", email: "second@shop.com" },
    ] },
    approvalLink: { create: async ({ data }: any) => { if (failCreate) throw new Error("db down"); links.push(data); return data; } },
  },
});
process.env.ADMIN_URL = "https://admin.shop.test";
process.env.EMAIL_FROM = "x@y.z";

const LINK = /https:\/\/admin\.shop\.test\/approve\/[A-Za-z0-9_-]{43}/;
const flush = () => new Promise((r) => setTimeout(r, 20));

(async () => {
  const email = await import("../src/services/email.service");

  const stockParams = { productName: "Milo", productSku: "S1", requestedBy: "P", requestedByRole: "STAFF", currentQty: 5, requestedQty: 9, source: "INVENTORY", autoApproved: false };
  const voidParams = { posOrderNumber: "POS-1", orderTotal: 1000, requestedBy: "P", requestedByRole: "STAFF", reason: "wrong" };
  const delParams = { productName: "Milo", productSku: "S1", requestedBy: "P", requestedByRole: "STAFF", reason: "dup",
    relatedRecords: { reviews: 0, orderItems: 0, posOrderItems: 0, cartItems: 0, wishlistItems: 0, inventoryLogs: 0, stockApprovals: 0, variations: 0, hasOrderHistory: false } };

  const cases: Array<[string, (e: string[], p: any) => Promise<void>, any]> = [
    ["stock", email.sendAdminStockNotificationEmail as any, stockParams],
    ["void", email.sendAdminVoidRequestEmail as any, voidParams],
    ["delete", email.sendAdminProductDeleteRequestEmail as any, delParams],
  ];

  for (const [name, fn, params] of cases) {
    // with requestId: each ADMIN gets own link, non-admin does not
    sent.length = 0; links.length = 0; enabled = true;
    await fn(["boss@shop.com", "second@shop.com", "nobody@x.com"], { ...params, requestId: "R1" });
    await flush();
    assert.equal(sent.length, 3, `${name}: all three recipients mailed`);
    const byTo = Object.fromEntries(sent.map((m) => [m.to, m]));
    assert.match(byTo["boss@shop.com"].html, LINK, `${name}: boss has link`);
    assert.match(byTo["boss@shop.com"].html, /Review &amp; decide/, `${name}: button label`);
    assert.match(byTo["boss@shop.com"].html, /works once/i, `${name}: one-time notice`);
    assert.match(byTo["boss@shop.com"].html, /admin\/(stock-approvals|pos\/void-requests|products\/delete-requests)/, `${name}: normal admin button kept`);
    assert.doesNotMatch(byTo["nobody@x.com"].html, /\/approve\//, `${name}: non-admin gets no link`);
    const l1 = byTo["boss@shop.com"].html.match(LINK)![0];
    const l2 = byTo["second@shop.com"].html.match(LINK)![0];
    assert.notEqual(l1, l2, `${name}: links are per admin`);
    assert.equal(links.length, 2);
    assert.ok(!byTo["boss@shop.com"].text?.includes("/approve/"), `${name}: plain-text part has no token`);

    // no requestId → no link (old callers unchanged)
    sent.length = 0; links.length = 0;
    await fn(["boss@shop.com"], params);
    await flush();
    assert.equal(sent.length, 1);
    assert.doesNotMatch(sent[0].html, /\/approve\//, `${name}: no requestId → no link`);
    assert.equal(links.length, 0);

    // feature off → email still goes, no link
    sent.length = 0; enabled = false;
    await fn(["boss@shop.com"], { ...params, requestId: "R1" });
    await flush();
    assert.equal(sent.length, 1);
    assert.doesNotMatch(sent[0].html, /\/approve\//, `${name}: switch off → no link`);

    // link creation throws → email STILL sent, without link
    sent.length = 0; enabled = true; failCreate = true;
    await fn(["boss@shop.com"], { ...params, requestId: "R1" });
    await flush();
    failCreate = false;
    assert.equal(sent.length, 1, `${name}: email survives link failure`);
    assert.doesNotMatch(sent[0].html, /\/approve\//);
  }

  // auto-approved stock emails never get a link even with a requestId
  sent.length = 0; links.length = 0;
  await email.sendAdminStockNotificationEmail(["boss@shop.com"], { ...stockParams, autoApproved: true, requestId: "R9" } as any);
  await flush();
  assert.doesNotMatch(sent[0].html, /\/approve\//, "auto-approved: no link");
  assert.equal(links.length, 0);

  console.log("approvalEmail: all tests passed");
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
