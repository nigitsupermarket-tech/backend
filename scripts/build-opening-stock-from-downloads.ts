// Finds the two spreadsheets in your Downloads folder and builds the opening-stock preview from them.
//   npx tsx scripts/build-opening-stock-from-downloads.ts
// Looks for (newest match wins):
//   • the old warehouse list  → a file starting with "INVENTORY"   (.xlsx / .xls / .csv)
//   • the store's product export → a file starting with "products-" (.xlsx / .xls / .csv)
// Options:  --dir "D:\some\folder"   look somewhere else      --inventory <file>  --products <file>   pick the files yourself
//           --out opening-stock.json   where to write the result
// It only READS the spreadsheets and writes one .json preview. Nothing in the database is touched.
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

const SHEET = /\.(xlsx|xls|csv)$/i;
export interface Found { inventory: string | null; products: string | null; others: string[] }

/** Pick the newest INVENTORY* and products-* sheet in a folder (ignores Excel's ~$ lock files). Pure apart from reading the folder. */
export function locate(dir: string): Found {
  const files = fs.readdirSync(dir).filter((f) => SHEET.test(f) && !f.startsWith("~$"))
    .map((f) => ({ f, t: fs.statSync(path.join(dir, f)).mtimeMs }))
    .sort((a, b) => b.t - a.t);
  const pick = (re: RegExp) => files.find((x) => re.test(x.f))?.f ?? null;
  const inventory = pick(/^inventory/i), products = pick(/^products[-_ ]/i);
  const used = new Set([inventory, products]);
  return { inventory: inventory && path.join(dir, inventory), products: products && path.join(dir, products), others: files.map((x) => x.f).filter((f) => !used.has(f)) };
}

function arg(name: string) { const i = process.argv.indexOf(name); return i >= 0 ? process.argv[i + 1] : undefined; }

function main() {
  const dir = arg("--dir") ?? path.join(os.homedir(), "Downloads");
  if (!fs.existsSync(dir)) { console.error(`Folder not found: ${dir}\nUse --dir "<folder>" to point at the right one.`); process.exit(1); }
  const found = locate(dir);
  const inventory = arg("--inventory") ?? found.inventory, products = arg("--products") ?? found.products;
  const out = arg("--out") ?? "opening-stock.json";
  console.log(`Looking in: ${dir}`);
  if (!inventory || !products) {
    console.error(`\nCould not find ${!inventory ? "the INVENTORY file (a name starting with INVENTORY)" : ""}${!inventory && !products ? " or " : ""}${!products ? "the products export (a name starting with products-)" : ""}.`);
    console.error("Spreadsheets I can see there:\n  " + (found.others.slice(0, 15).join("\n  ") || "(none)"));
    console.error('\nPass them yourself:  --inventory "<file>" --products "<file>"');
    process.exit(1);
  }
  console.log(`Warehouse list : ${inventory}\nStore products : ${products}\nWriting        : ${path.resolve(out)}\n`);
  // run the existing builder with these paths
  process.argv = [process.argv[0], process.argv[1], inventory, products, out];
  require("./build-opening-stock-sheet");
}

if (require.main === module) main();
