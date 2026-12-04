// backend/scripts/seed-warehouse-more.ts
// Adds a fuller starting set of warehouse set-up records. Run after seed:warehouse:
//     npm run seed:warehouse:more            (add --dry to only list what would be added)
//
// Covers: unit types, surcharge rules, locations and routes.
// Deliberately NOT seeded (they are the business's own data): outlets/customers, suppliers,
// pricing rules, exchange rates, and shelves/lines.
// Idempotent: a record is added only when no existing one has the same code (units, locations)
// or the same name (surcharge rules, routes). Nothing is ever edited or removed.

export const MORE_UNITS = [
  { name: "Crate", code: "CRT", piecesPer: 12, sortOrder: 10 },
  { name: "Case", code: "CSE", piecesPer: 12, sortOrder: 11 },
  { name: "Dozen", code: "DZN", piecesPer: 12, sortOrder: 12 },
  { name: "Outer", code: "OUT", piecesPer: 6, sortOrder: 13 },
  { name: "Half Carton", code: "HCT", piecesPer: 12, sortOrder: 14 },
  { name: "Box", code: "BOX", piecesPer: 10, sortOrder: 15 },
  { name: "Tray", code: "TRY", piecesPer: 30, sortOrder: 16 },
  { name: "Bundle", code: "BND", piecesPer: 10, sortOrder: 17 },
  { name: "Sack", code: "SCK", piecesPer: 1, sortOrder: 18 },
  { name: "Bag", code: "BAG", piecesPer: 1, sortOrder: 19 },
  { name: "Drum", code: "DRM", piecesPer: 1, sortOrder: 20 },
  { name: "Jerrycan", code: "JRC", piecesPer: 1, sortOrder: 21 },
  { name: "Bottle", code: "BTL", piecesPer: 1, sortOrder: 22 },
  { name: "Can", code: "CAN", piecesPer: 1, sortOrder: 23 },
  { name: "Jar", code: "JAR", piecesPer: 1, sortOrder: 24 },
  { name: "Sachet", code: "SCH", piecesPer: 1, sortOrder: 25 },
  { name: "Roll", code: "ROL", piecesPer: 1, sortOrder: 26 },
  { name: "Kilogram", code: "KGM", piecesPer: 1, sortOrder: 27 },
  { name: "Litre", code: "LTR", piecesPer: 1, sortOrder: 28 },
  { name: "Pair", code: "PAR", piecesPer: 2, sortOrder: 29 },
];

export const MORE_RULES = [
  { name: "Clearing Agent Fee", category: "CUSTOMS", method: "VALUE", currency: "NGN", requiresDocument: true },
  { name: "Insurance", category: "OTHER", method: "VALUE", currency: "NGN", requiresDocument: true },
  { name: "Form M & Bank Charges", category: "OTHER", method: "VALUE", currency: "NGN", requiresDocument: true },
  { name: "Inspection & Regulatory Fees (NAFDAC / SON)", category: "CUSTOMS", method: "EQUAL", currency: "NGN", requiresDocument: true },
  { name: "Port Handling & Shipping Line Charges", category: "LOGISTICS", method: "PER_PACK", currency: "NGN", requiresDocument: true },
  { name: "Haulage / Trucking to Warehouse", category: "LOGISTICS", method: "WEIGHT", currency: "NGN", requiresDocument: true },
  { name: "Offloading Labour", category: "LOGISTICS", method: "PER_PACK", currency: "NGN", requiresDocument: false },
  { name: "Cold-Chain / Reefer Charges", category: "STORAGE", method: "VOLUME", currency: "NGN", requiresDocument: true },
  { name: "Air Freight", category: "FREIGHT", method: "WEIGHT", currency: "NGN", requiresDocument: true },
  { name: "Other Charges", category: "OTHER", method: "VALUE", currency: "NGN", requiresDocument: false },
];

export const MORE_LOCATIONS = [
  { code: "CLD01", name: "Cold Room", kind: "WAREHOUSE", condition: "Chilled (2–8°C)" },
  { code: "TRN01", name: "Goods in Transit", kind: "TRANSIT" },
  { code: "QRN01", name: "Quarantine / Inspection", kind: "QUARANTINE" },
  { code: "DMG01", name: "Damaged & Write-off", kind: "DAMAGED" },
];

export const MORE_ROUTES = [
  { name: "Apapa Port, Lagos → Abuja", origin: "Apapa Port, Lagos", destination: "Abuja", mode: "ROAD", transitDays: 4 },
  { name: "Tin Can Port, Lagos → Abuja", origin: "Tin Can Port, Lagos", destination: "Abuja", mode: "ROAD", transitDays: 4 },
  { name: "Lagos Airport → Abuja", origin: "Murtala Muhammed Airport, Lagos", destination: "Abuja", mode: "AIR", transitDays: 2 },
  { name: "Kano → Abuja", origin: "Kano", destination: "Abuja", mode: "ROAD", transitDays: 2 },
];

async function main() {
  const dry = process.argv.includes("--dry");
  const prisma = (await import("../src/config/database")).default as any;
  const counts: Record<string, number> = {};
  const note = (what: string) => { counts[what] = (counts[what] ?? 0) + 1; };

  for (const u of MORE_UNITS) {
    if (await prisma.unitType.findFirst({ where: { OR: [{ code: u.code }, { name: u.name }] } })) continue;
    if (!dry) await prisma.unitType.create({ data: u });
    note("unit types");
  }
  for (const r of MORE_RULES) {
    if (await prisma.surchargeRule.findFirst({ where: { name: r.name } })) continue;
    if (!dry) await prisma.surchargeRule.create({ data: r });
    note("surcharge rules");
  }
  for (const l of MORE_LOCATIONS) {
    if (await prisma.warehouseLocation.findFirst({ where: { code: l.code } })) continue;
    if (!dry) await prisma.warehouseLocation.create({ data: l });
    note("locations");
  }
  for (const r of MORE_ROUTES) {
    if (await prisma.warehouseRoute.findFirst({ where: { name: r.name } })) continue;
    if (!dry) await prisma.warehouseRoute.create({ data: r });
    note("routes");
  }
  const summary = Object.entries(counts).map(([k, v]) => `${v} ${k}`).join(", ") || "nothing new";
  console.log(`${dry ? "[dry run] Would add" : "Added"}: ${summary}.`);
  await prisma.$disconnect();
}

if (require.main === module) main().catch((e) => { console.error(e); process.exit(1); });
