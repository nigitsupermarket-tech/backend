// Creates ONLY the indexes for the approval_links collection, using the same
// names Prisma would use — so a later `prisma db push` sees them as existing.
// Use this when `prisma db push` is blocked by unrelated schema drift.
// Run from backend/:  node scripts/create-approval-link-indexes.js
require("dotenv").config();
const { PrismaClient } = require("@prisma/client");
const prisma = new PrismaClient();

(async () => {
  const res = await prisma.$runCommandRaw({
    createIndexes: "approval_links",
    indexes: [
      { key: { tokenHash: 1 }, name: "approval_links_tokenHash_key", unique: true },
      { key: { requestType: 1, requestId: 1 }, name: "approval_links_requestType_requestId_idx" },
    ],
  });
  console.log("createIndexes result:", JSON.stringify(res));
})()
  .catch((e) => { console.error(e); process.exit(1); })
  .finally(() => prisma.$disconnect());
