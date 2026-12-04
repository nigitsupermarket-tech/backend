// backend/scripts/attach-warehouse-product-images.ts
// Gives imported warehouse products a photo by matching their names to the menu items whose photos were already identified
// (scripts/restaurant-menu). Safe by default: a dry run that writes a report and changes nothing.
//
//   npm run images:warehouse              dry run: writes scripts/product-image-report.csv
//   npm run images:warehouse -- --apply   uploads the photos and saves them on the matched products
//   --replace   also consider products that already have a photo     --min=0.8  --margin=0.1   matching strictness
// A product is matched only when its size and year agree and no other photo is nearly as good; the rest are listed as "ambiguous" or "none" for a human.
import "dotenv/config";
import fs from "fs";
import path from "path";
import { MENU } from "./restaurant-menu/menu";
import { planProductImages, type Candidate } from "../src/lib/productImageMatch";

const argv = process.argv.slice(2); const has = (f: string) => argv.includes(f);
const num = (k: string, d: number) => { const a = argv.find((x) => x.startsWith(`--${k}=`)); return a ? Number(a.split("=")[1]) : d; };
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80) || "product";
const csv = (v: unknown) => `"${String(v ?? "").replace(/"/g, '""')}"`;

async function main() {
  const apply = has("--apply"); const replace = has("--replace");
  const cands: Candidate[] = []; const seen = new Set<string>();
  for (const s of MENU) for (const g of s.groups) for (const i of g.items) if (i.img !== undefined && !seen.has(`${i.img}|${i.name}`)) { seen.add(`${i.img}|${i.name}`); cands.push({ img: i.img, name: i.name }); }
  const dir = path.join(__dirname, "restaurant-menu", "images");
  const { default: prisma } = await import("../src/config/database");
  const { r2PublicReady, putObject, publicUrlFor } = await import("../src/lib/r2");
  try {
    const products = (await (prisma as any).warehouseProduct.findMany({ select: { id: true, sku: true, name: true, images: true } })) as any[];
    const plan = planProductImages(products, cands, { replace, min: num("min", 0.8), margin: num("margin", 0.1) });
    const matched = plan.filter((p) => p.result.status === "match");
    const amb = plan.filter((p) => p.result.status === "ambiguous");
    const report = ["status,sku,product,menu item,photo,score,runner-up"].concat(plan.map((p) => [p.result.status, p.sku, p.name, p.result.menuName ?? "", p.result.img !== undefined ? String(p.result.img).padStart(3, "0") + ".jpg" : "", p.result.score.toFixed(2), p.result.runnerUp?.menuName ?? ""].map(csv).join(","))).join("\n");
    const out = path.join(__dirname, "product-image-report.csv"); fs.writeFileSync(out, report);
    console.log(`${products.length} products, ${plan.length} without a photo: ${matched.length} matched, ${amb.length} ambiguous, ${plan.length - matched.length - amb.length} no match.\nReport: ${out}`);
    if (!apply) { console.log("Dry run: nothing changed. Check the report, then run again with --apply."); return; }
    if (!r2PublicReady()) { const miss = ["R2_ACCOUNT_ID", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY", "R2_BUCKET"].filter((k) => !process.env[k]); if (!/^https:\/\//.test((process.env.R2_PUBLIC_URL || "").trim())) miss.push("R2_PUBLIC_URL"); console.error(`Photo storage is not set up. Missing in backend/.env: ${miss.join(", ")}`); process.exit(1); }
    let done = 0, skipped = 0;
    for (const p of matched) {
      const file = path.join(dir, `${String(p.result.img).padStart(3, "0")}.jpg`);
      if (!fs.existsSync(file)) { skipped++; console.log(`  ! photo file ${path.basename(file)} is missing for ${p.name}`); continue; }
      const key = `warehouse/products/${slug(p.sku)}.jpg`;
      await putObject(key, fs.readFileSync(file), "image/jpeg");
      const r = await (prisma as any).warehouseProduct.updateMany({ where: replace ? { id: p.id } : { id: p.id, images: { isEmpty: true } }, data: { images: [publicUrlFor(key)] } });
      if (r.count) done++; else skipped++;
    }
    console.log(`Updated ${done} products${skipped ? `, skipped ${skipped}` : ""}. Ambiguous and unmatched ones were left alone: see the report.`);
  } finally { await (prisma as any).$disconnect?.(); }
}
main().catch((e) => { console.error(e); process.exit(1); });
