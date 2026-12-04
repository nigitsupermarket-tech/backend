// backend/scripts/fix-import-categories.ts
// The opening-stock import put every NEW product in one default category (e.g. "Scalable Products").
// This puts them in the right one, using the old warehouse sheet's Group column (WINE, CAKE, FROZEN DIARY PRODUCT …).
//
//     npx tsx scripts/fix-import-categories.ts --dry                      (report only; changes nothing)
//     npx tsx scripts/fix-import-categories.ts                            (apply)
// Options:
//     --from "Scalable Products"      the wrong default category the import used (default shown)
//     --inventory "<file.xlsx>"       the old warehouse list (default: newest INVENTORY* in your Downloads folder)
//     --map "CAKE=Bakery" --map "GROUP=Category name"    decide a group yourself (repeatable)
//
// Only warehouse products made by an import that are still in the --from category and whose barcode is an item code from the sheet are touched.
// A group is matched to a category by name (ignoring case, spaces, symbols and plural "s"); groups with no match are
// listed so you can pass --map for them. Nothing else about a product is changed.
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

export const norm = (s: string) => s.toLowerCase().replace(/&/g, " and ").split(/[^a-z0-9]+/).filter(Boolean).map((w) => (w.length > 3 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w)).join("");
export interface Cat { id: string; name: string }
export interface GroupPlan { group: string; category: Cat | null; how: "name" | "map" | "none"; codes: string[] }

/** Decide each sheet group's category. Pure. `maps` are the person's own group → category-name choices. */
export function planCategoryFix(rows: { code: string; group: string }[], cats: Cat[], maps: Record<string, string> = {}): GroupPlan[] {
  const byNorm = new Map(cats.map((c) => [norm(c.name), c]));
  const mapNorm = new Map(Object.entries(maps).map(([g, c]) => [norm(g), c]));
  const groups = new Map<string, string[]>();
  for (const r of rows) { const g = (r.group || "").trim(); if (!g || !r.code) continue; (groups.get(g) ?? groups.set(g, []).get(g)!).push(r.code); }
  return [...groups.entries()].map(([group, codes]) => {
    const wanted = mapNorm.get(norm(group));
    const viaMap = wanted ? byNorm.get(norm(wanted)) : undefined;
    const viaName = byNorm.get(norm(group));
    const category = viaMap ?? (wanted ? null : viaName) ?? null;
    return { group, category, how: viaMap ? "map" as const : category ? "name" as const : "none" as const, codes };
  }).sort((a, b) => b.codes.length - a.codes.length);
}

const arg = (n: string) => { const i = process.argv.indexOf(n); return i >= 0 ? process.argv[i + 1] : undefined; };
const args = (n: string) => process.argv.flatMap((a, i) => (a === n ? [process.argv[i + 1]] : []));

async function main() {
  const dry = process.argv.includes("--dry");
  const XLSX = await import("xlsx");
  const { parseSheet, normalizeStockRows } = await import("../src/lib/importEngine");
  let file = arg("--inventory");
  if (!file) {
    const dir = path.join(os.homedir(), "Downloads");
    const { locate } = await import("./build-opening-stock-from-downloads");
    file = locate(dir).inventory ?? undefined;
    if (!file) { console.error(`No INVENTORY file found in ${dir}. Pass --inventory "<file>".`); process.exit(1); }
  }
  console.log(`Using ${file}`);
  const wb = XLSX.read(fs.readFileSync(file), { type: "buffer", cellDates: true });
  const ws = wb.Sheets[wb.SheetNames.find((n) => (XLSX.utils.sheet_to_json(wb.Sheets[n], { header: 1 }) as unknown[][]).length > 1) ?? wb.SheetNames[0]];
  const rows = normalizeStockRows(parseSheet(XLSX.utils.sheet_to_json<unknown[]>(ws, { header: 1, raw: true, defval: null }) as unknown[][]).rows);

  const prisma = (await import("../src/config/database")).default as any;
  const cats: Cat[] = await prisma.category.findMany({ select: { id: true, name: true } });
  const fromName = arg("--from") ?? "Scalable Products";
  const from = cats.find((c) => norm(c.name) === norm(fromName));
  if (!from) { console.error(`Category "${fromName}" not found. Categories: ${cats.map((c) => c.name).join(", ")}`); process.exit(1); }
  const maps: Record<string, string> = {}; for (const m of args("--map")) { const [g, ...c] = String(m).split("="); if (g && c.length) maps[g.trim()] = c.join("=").trim(); }
  const plan = planCategoryFix(rows, cats.filter((c) => c.id !== from.id), maps);

  let moved = 0; const none: GroupPlan[] = [];
  for (const g of plan) {
    if (!g.category) { none.push(g); continue; }
    const found = await prisma.warehouseProduct.findMany({ where: { categoryId: from.id, importRef: { not: null }, barcode: { in: g.codes } }, select: { id: true } });
    console.log(`${g.group.padEnd(32)} → ${g.category.name}  (${found.length} product(s))${g.how === "map" ? " [your choice]" : ""}`);
    if (!dry && found.length) await prisma.warehouseProduct.updateMany({ where: { id: { in: found.map((p: any) => p.id) } }, data: { categoryId: g.category.id } });
    moved += found.length;
  }
  console.log(`\n${dry ? "[dry run] Would move" : "Moved"} ${moved} product(s) out of "${from.name}".`);
  if (none.length) {
    console.log(`\nNo matching category for ${none.length} group(s) — create the category in the store, or choose one with --map "GROUP=Category":`);
    none.forEach((g) => console.log(`   ${g.group}  (${g.codes.length} items)`));
  }
  await prisma.$disconnect();
}
if (require.main === module) main().catch((e) => { console.error(e); process.exit(1); });
