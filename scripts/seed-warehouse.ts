// backend/scripts/seed-warehouse.ts
// Run once after `prisma db push`:  npm run seed:warehouse
// Idempotent: only creates what is missing, never edits or removes anything.
import prisma from "../src/config/database";

const UNITS = [
  { name: "Piece", code: "PCS", piecesPer: 1, sortOrder: 0 },
  { name: "Pack", code: "PCK", piecesPer: 6, sortOrder: 1 },
  { name: "Carton", code: "CTN", piecesPer: 24, sortOrder: 2 },
  { name: "Pallet", code: "PLT", piecesPer: 480, sortOrder: 3 },
];
const RULES = [
  { name: "Shipping Freight", category: "FREIGHT", method: "WEIGHT", currency: "NGN", requiresDocument: true },
  { name: "Port Customs & Tariffs", category: "CUSTOMS", method: "VALUE", currency: "NGN", requiresDocument: true },
  { name: "Terminal Storage & Demurrage", category: "STORAGE", method: "VOLUME", currency: "NGN", requiresDocument: false },
  { name: "Local Offloading & Logistics", category: "LOGISTICS", method: "PER_PACK", currency: "NGN", requiresDocument: false },
];

const OUTLETS = [{ name: "Supermarket", type: "SUPERMARKET" }];
// A starting point only — the admin edits or replaces it under Pricing rules.
const PRICING = [{ name: "Standard markup", method: "MARKUP_PERCENT", value: 25, roundTo: 10, channel: "SUPERMARKET", isDefault: true }];

async function main() {
  let added = 0;
  for (const u of UNITS) if (!(await prisma.unitType.findFirst({ where: { code: u.code } }))) { await prisma.unitType.create({ data: u }); added++; }
  for (const r of RULES) if (!(await prisma.surchargeRule.findFirst({ where: { name: r.name } }))) { await prisma.surchargeRule.create({ data: r }); added++; }
  if (!(await prisma.warehouseLocation.findFirst())) { await prisma.warehouseLocation.create({ data: { code: "WH01", name: "Main Warehouse", kind: "WAREHOUSE" } }); added++; }
  for (const o of OUTLETS) if (!(await prisma.warehouseOutlet.findFirst({ where: { name: o.name } }))) { await prisma.warehouseOutlet.create({ data: o }); added++; }
  if (!(await prisma.pricingRule.findFirst())) { for (const p of PRICING) { await prisma.pricingRule.create({ data: p }); added++; } }
  if (!(await prisma.warehouseSetting.findFirst())) { await prisma.warehouseSetting.create({ data: {} }); added++; }
  console.log(`Warehouse seed done. ${added} record(s) added.`);
}
main().catch((e) => { console.error(e); process.exit(1); }).finally(() => prisma.$disconnect());
