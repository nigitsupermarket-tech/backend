// backend/scripts/seed-warehouse-routes.ts
// 1) Deletes EVERY record in the warehouse Activity Log.
// 2) Replaces the Routes & Consignments with international routes into Port Harcourt, mostly from
//    Italy and the UK (sea freight into Onne / Port Harcourt, air freight into Port Harcourt airport),
//    plus two domestic legs. Routes that are not in the list below are removed.
//
//     npm run seed:warehouse:routes            (does it)
//     npm run seed:warehouse:routes -- --dry   (only report what would happen; changes nothing)
//
// Safety:
//  • Before anything is deleted, the activity log and the routes are written to scripts/backups/*.json.
//  • A removed route is also saved as a snapshot, so it can be restored from "Deleted records" in the app.
//  • Purchase orders keep their route NAME (originNote); only their link to a removed route is cleared,
//    so printed/old orders still show where they shipped from.
//  • Re-running is safe: routes with the same name are updated in place (their ids, and any PO that uses
//    them, are kept); the activity log is simply emptied again.
import * as fs from "fs";
import * as path from "path";

export interface RouteSeed { name: string; origin: string; destination: string; mode: "SEA" | "AIR" | "ROAD" | "RAIL"; transitDays: number; consignmentNote: string; isActive: boolean }

const PH = "Port Harcourt, Rivers State, Nigeria";
const SEA_DEST = "Onne Port / Port Harcourt Port, Rivers State, Nigeria";
const AIR_DEST = "Port Harcourt International Airport (Omagwo), Rivers State, Nigeria";
const DOCS_IN = "Documents: commercial invoice, packing list, bill of lading / air waybill, Form M, certificate of origin (EUR.1 or equivalent), SON/NAFDAC papers where they apply. Clearing agent collects at the port and delivers to the warehouse.";

const sea = (city: string, country: string, via: string, days: number, extra = ""): RouteSeed => ({
  name: `${city}, ${country} → Port Harcourt (sea)`, origin: `${city}, ${country === "IT" ? "Italy" : "United Kingdom"}`, destination: SEA_DEST, mode: "SEA", transitDays: days,
  consignmentNote: `Sea freight in containers from ${city} (${via}) to Onne Port, then by road to Port Harcourt. ${extra}${DOCS_IN}`.replace(/\s+/g, " ").trim(), isActive: true,
});
const air = (city: string, country: string, days: number): RouteSeed => ({
  name: `${city}, ${country} → Port Harcourt (air)`, origin: `${city}, ${country === "IT" ? "Italy" : "United Kingdom"}`, destination: AIR_DEST, mode: "AIR", transitDays: days,
  consignmentNote: `Air freight for urgent or high-value goods, usually connecting via Lagos or Abuja. ${DOCS_IN}`, isActive: true,
});

export const ROUTE_SEEDS: RouteSeed[] = [
  // Italy
  sea("Genoa", "IT", "Genova port", 28, "Main route for Italian dry goods and coffee. "),
  sea("La Spezia", "IT", "La Spezia port", 30),
  sea("Livorno", "IT", "Livorno port", 30),
  sea("Naples", "IT", "Napoli port", 27),
  sea("Salerno", "IT", "Salerno port", 27),
  sea("Trieste", "IT", "Trieste port", 34),
  air("Milan Malpensa", "IT", 4),
  air("Rome Fiumicino", "IT", 4),
  // United Kingdom
  sea("Felixstowe", "GB", "Felixstowe port", 28),
  sea("Southampton", "GB", "Southampton port", 26),
  sea("London Gateway", "GB", "DP World London Gateway", 28),
  sea("Liverpool", "GB", "Port of Liverpool", 24),
  air("London Heathrow", "GB", 3),
  air("Manchester", "GB", 4),
  // Domestic legs
  { name: "Lagos (Apapa) → Port Harcourt (road)", origin: "Apapa Port, Lagos, Nigeria", destination: PH, mode: "ROAD", transitDays: 4, isActive: true,
    consignmentNote: "Goods cleared at Lagos and trucked to Port Harcourt. Waybill and clearing papers travel with the truck." },
  { name: "Onne Port → Port Harcourt warehouse (road)", origin: "Onne Port, Rivers State, Nigeria", destination: PH, mode: "ROAD", transitDays: 1, isActive: true,
    consignmentNote: "Last leg from the port to the warehouse after customs release." },
];

export interface ExistingRoute { id: string; name: string; origin?: string | null; destination?: string | null; mode?: string | null; transitDays?: number | null; consignmentNote?: string | null; isActive?: boolean }
export interface RoutePlan { remove: ExistingRoute[]; create: RouteSeed[]; update: { id: string; data: RouteSeed }[]; unchanged: string[] }

const same = (a: ExistingRoute, s: RouteSeed) =>
  (a.origin ?? null) === s.origin && (a.destination ?? null) === s.destination && (a.mode ?? null) === s.mode && (a.transitDays ?? null) === s.transitDays && (a.consignmentNote ?? null) === s.consignmentNote && a.isActive !== false;

/** What the seed will do, given the routes that exist now. Pure. Matching is by exact name (names are unique). */
export function planRouteSeed(existing: ExistingRoute[], seeds: RouteSeed[] = ROUTE_SEEDS): RoutePlan {
  const want = new Map(seeds.map((s) => [s.name, s]));
  const plan: RoutePlan = { remove: [], create: [], update: [], unchanged: [] };
  const have = new Set<string>();
  for (const e of existing) {
    const s = want.get(e.name);
    if (!s) { plan.remove.push(e); continue; }
    if (have.has(e.name)) { plan.remove.push(e); continue; } // a duplicate of a seeded name
    have.add(e.name);
    if (same(e, s)) plan.unchanged.push(e.name); else plan.update.push({ id: e.id, data: s });
  }
  for (const s of seeds) if (!have.has(s.name)) plan.create.push(s);
  return plan;
}

async function main() {
  const dry = process.argv.includes("--dry");
  const prisma = (await import("../src/config/database")).default as any;
  const [activity, routes] = await Promise.all([prisma.warehouseActivity.findMany({}), prisma.warehouseRoute.findMany({})]);
  const plan = planRouteSeed(routes);
  console.log(`Activity log: ${activity.length} records ${dry ? "would be" : "will be"} deleted.`);
  console.log(`Routes: remove ${plan.remove.length}, update ${plan.update.length}, add ${plan.create.length}, already correct ${plan.unchanged.length}.`);
  plan.remove.forEach((r) => console.log(`   − ${r.name}`));
  if (dry) { console.log("[dry run] Nothing was changed."); await prisma.$disconnect(); return; }

  // 1. back everything up first
  const dir = path.join(__dirname, "backups"); fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `warehouse-routes-and-activity-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
  fs.writeFileSync(file, JSON.stringify({ activity, routes }, null, 2));
  console.log(`Backup written: ${file}`);

  // 2. activity log
  const del = await prisma.warehouseActivity.deleteMany({});
  console.log(`Deleted ${del.count} activity records.`);

  // 3. routes — snapshot (so they can be restored in the app), unlink POs, then remove
  const admin = await prisma.user.findFirst({ where: { role: "ADMIN" }, select: { id: true, name: true } });
  for (const r of plan.remove) {
    if (admin) {
      await prisma.warehouseSnapshot.create({ data: { kind: "route", recordId: r.id, label: r.name, data: JSON.parse(JSON.stringify(r)), reason: "Replaced by the international route list (seed)", deletedBy: admin.id, deletedByName: admin.name || "Admin" } });
    }
    await prisma.purchaseOrder.updateMany({ where: { routeId: r.id }, data: { routeId: null } });
    await prisma.warehouseRoute.delete({ where: { id: r.id } });
  }
  if (!admin && plan.remove.length) console.log("No admin user found, so removed routes were not saved as restorable snapshots (they are in the backup file).");
  for (const u of plan.update) await prisma.warehouseRoute.update({ where: { id: u.id }, data: { ...u.data } });
  for (const s of plan.create) await prisma.warehouseRoute.create({ data: { ...s } });
  console.log(`Routes done: ${plan.remove.length} removed, ${plan.update.length} updated, ${plan.create.length} added.`);
  await prisma.$disconnect();
}

if (require.main === module) main().catch((e) => { console.error(e); process.exit(1); });
