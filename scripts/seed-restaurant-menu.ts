// backend/scripts/seed-restaurant-menu.ts
//
// Fills the restaurant with the Little Sicily menu of 03/12/2026 and creates its tables.
//
//     npm run seed:restaurant:menu                 (does it)
//     npm run seed:restaurant:menu -- --dry        (only report what would happen; changes nothing)
//
// What it creates (only what is MISSING, so it is safe to run again):
//   • 3 sections (Drinks, Food, Wines) with their groups (Coffee & Tea, Pizzas, Wines Red …)
//   • every menu item with its price, description and allergens (235 lines; shots and bottles of a spirit are two lines)
//   • a kitchen STOCK row at ZERO for every counted product (bottles, cans, wines) so nothing sells before it is received
//   • tables "Table 1" … "Table 9", each with its own customer QR secret
//   • the product photos (scripts/restaurant-menu/images) uploaded to Cloudflare R2 and linked to their items
//
// Options
//   --update           also overwrite price / description / allergens of items that already exist
//   --replace-images   upload the photos again even for items that already have one
//   --no-images        skip the photos (a later run adds them to items that have none)
//   --tables=N         number of tables to make (default 9)
//
// Photos need the R2 keys in .env (R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET, R2_PUBLIC_URL).
// If they are missing the menu is still created, without photos, and the script says so.
import "dotenv/config";
import * as fs from "fs";
import { createHash } from "crypto";
import * as path from "path";
import { MENU, TABLE_COUNT, type SeedItem } from "./restaurant-menu/menu";
import { newQrToken } from "../src/lib/restaurantLogic";

export interface SeedOpts {
  dry: boolean;
  update: boolean;
  replaceImages: boolean;
  images: boolean;
  tables: number;
}
export interface SeedIO {
  /** Store one photo and return its public address, or null if photo storage is not set up. */
  uploadPhoto: (key: string, file: Buffer) => Promise<string | null>;
  readPhoto: (n: number) => Buffer | null;
  log: (s: string) => void;
}
export interface SeedReport {
  sections: number;
  groups: number;
  itemsCreated: number;
  itemsExisting: number;
  itemsUpdated: number;
  stockCreated: number;
  tablesCreated: number;
  tablesTokened: number;
  photosUploaded: number;
  photosMissing: number;
  photosSkipped: boolean;
}

export const slug = (s: string) =>
  s
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80) || "item";
/** Address of an item's photo in the bucket. Names that slug to the same text (two Stella Rosa lines differ only by quotes) get a short hash, the same one every run. */
const slugCount = new Map<string, number>();
for (const sec of MENU)
  for (const g of sec.groups)
    for (const i of g.items)
      if (i.img !== undefined)
        slugCount.set(slug(i.name), (slugCount.get(slug(i.name)) ?? 0) + 1);
export const photoKey = (name: string) =>
  `restaurant/menu/${slug(name)}${(slugCount.get(slug(name)) ?? 0) > 1 ? `-${createHash("sha1").update(name).digest("hex").slice(0, 6)}` : ""}.jpg`;
const ci = (v: string) => ({ equals: v, mode: "insensitive" as const });

export async function seedRestaurant(
  db: any,
  opts: SeedOpts,
  io: SeedIO,
): Promise<SeedReport> {
  const rep: SeedReport = {
    sections: 0,
    groups: 0,
    itemsCreated: 0,
    itemsExisting: 0,
    itemsUpdated: 0,
    stockCreated: 0,
    tablesCreated: 0,
    tablesTokened: 0,
    photosUploaded: 0,
    photosMissing: 0,
    photosSkipped: !opts.images,
  };
  const write = async <T>(fn: () => Promise<T>, fallback: T): Promise<T> =>
    opts.dry ? fallback : fn();
  let photosOff = !opts.images; // flips on if the first upload says "not configured"

  const photoFor = async (it: SeedItem): Promise<string | null> => {
    if (it.img === undefined || photosOff) return null;
    const file = io.readPhoto(it.img);
    if (!file) {
      rep.photosMissing++;
      io.log(
        `  ! photo ${String(it.img).padStart(3, "0")}.jpg is missing for "${it.name}"`,
      );
      return null;
    }
    if (opts.dry) {
      rep.photosUploaded++;
      return "(dry)";
    }
    const url = await io.uploadPhoto(photoKey(it.name), file);
    if (url === null) {
      photosOff = true;
      rep.photosSkipped = true;
      io.log(
        "  ! photo storage is not set up (R2_* keys in .env): continuing without photos. Run again after adding them and the photos will be added.",
      );
      return null;
    }
    rep.photosUploaded++;
    return url;
  };

  let secOrder = 0;
  for (const s of MENU) {
    secOrder++;
    let sec = await db.restaurantCategory.findFirst({
      where: { name: ci(s.name), parentId: null },
    });
    if (!sec) {
      sec = await write(
        () =>
          db.restaurantCategory.create({
            data: {
              name: s.name,
              nameIt: s.nameIt,
              parentId: null,
              sortOrder: secOrder,
              isActive: true,
            },
          }),
        { id: `dry-${s.name}` },
      );
      io.log(`+ section ${s.name}`);
    }
    rep.sections++;
    let grpOrder = 0;
    for (const g of s.groups) {
      grpOrder++;
      let grp =
        opts.dry && String(sec.id).startsWith("dry-")
          ? null
          : await db.restaurantCategory.findFirst({
              where: { name: ci(g.name), parentId: sec.id },
            });
      if (!grp) {
        grp = await write(
          () =>
            db.restaurantCategory.create({
              data: {
                name: g.name,
                nameIt: g.nameIt,
                parentId: sec.id,
                sortOrder: grpOrder,
                isActive: true,
              },
            }),
          { id: `dry-${s.name}-${g.name}` },
        );
      }
      rep.groups++;
      let order = 0,
        made = 0;
      for (const it of g.items) {
        order++;
        const found =
          opts.dry && String(grp.id).startsWith("dry-")
            ? null
            : await db.restaurantItem.findFirst({
                where: { categoryId: grp.id, name: ci(it.name) },
              });
        if (!found) {
          const image = await photoFor(it);
          await write(
            () =>
              db.restaurantItem.create({
                data: {
                  name: it.name,
                  description: it.description,
                  price: it.price,
                  categoryId: grp.id,
                  image,
                  allergens: it.allergens,
                  isAvailable: true,
                  sortOrder: order,
                },
              }),
            null,
          );
          rep.itemsCreated++;
          made++;
        } else {
          rep.itemsExisting++;
          const patch: any = {};
          if (opts.update) {
            patch.price = it.price;
            patch.description = it.description;
            patch.allergens = it.allergens;
          }
          if (it.img !== undefined && (opts.replaceImages || !found.image)) {
            const image = await photoFor(it);
            if (image) patch.image = image;
          }
          if (Object.keys(patch).length) {
            await write(
              () =>
                db.restaurantItem.update({
                  where: { id: found.id },
                  data: patch,
                }),
              null,
            );
            rep.itemsUpdated++;
          }
        }
        if (it.stock) {
          const have = await db.restaurantStockItem.findFirst({
            where: { name: ci(it.stock.name) },
          });
          if (!have) {
            await write(
              () =>
                db.restaurantStockItem.create({
                  data: {
                    name: it.stock!.name,
                    unit: it.stock!.unit,
                    qty: 0,
                    lowAt: 0,
                  },
                }),
              null,
            );
            rep.stockCreated++;
          }
        }
      }
      io.log(
        `  ${s.name} › ${g.name}: ${g.items.length} lines${made ? `, ${made} new` : ""}`,
      );
    }
  }

  for (let n = 1; n <= opts.tables; n++) {
    const name = `Table ${n}`;
    const t = await db.restaurantTable.findFirst({ where: { name: ci(name) } });
    if (!t) {
      await write(
        () =>
          db.restaurantTable.create({
            data: { name, sortOrder: n, isActive: true, qrToken: newQrToken() },
          }),
        null,
      );
      rep.tablesCreated++;
    } else if (!t.qrToken) {
      await write(
        () =>
          db.restaurantTable.update({
            where: { id: t.id },
            data: { qrToken: newQrToken() },
          }),
        null,
      );
      rep.tablesTokened++;
    }
  }
  return rep;
}

// ── command line ────────────────────────────────────────────────────────────
async function main() {
  const argv = process.argv.slice(2);
  const has = (f: string) => argv.includes(f);
  const tv = argv.find((a) => a.startsWith("--tables="));
  const tables = tv ? Number(tv.split("=")[1]) : TABLE_COUNT;
  if (!Number.isInteger(tables) || tables < 0 || tables > 200) {
    console.error("--tables must be a whole number from 0 to 200");
    process.exit(1);
  }
  const opts: SeedOpts = {
    dry: has("--dry"),
    update: has("--update"),
    replaceImages: has("--replace-images"),
    images: !has("--no-images"),
    tables,
  };

  const { default: prisma } = await import("../src/config/database");
  const { r2PublicReady, putObject, publicUrlFor } =
    await import("../src/lib/r2");
  const dir = path.join(__dirname, "restaurant-menu", "images");
  const io: SeedIO = {
    uploadPhoto: async (key, file) => {
      if (!r2PublicReady()) {
        const missing = [
          "R2_ACCOUNT_ID",
          "R2_ACCESS_KEY_ID",
          "R2_SECRET_ACCESS_KEY",
          "R2_BUCKET",
        ].filter((k) => !process.env[k]);
        if (!/^https:\/\//.test((process.env.R2_PUBLIC_URL || "").trim()))
          missing.push("R2_PUBLIC_URL (must start with https://)");
        console.log(`  ! missing in backend/.env: ${missing.join(", ")}`);
        return null;
      }
      await putObject(key, file, "image/jpeg");
      return publicUrlFor(key);
    },
    readPhoto: (n) => {
      const p = path.join(dir, `${String(n).padStart(3, "0")}.jpg`);
      return fs.existsSync(p) ? fs.readFileSync(p) : null;
    },
    log: (s) => console.log(s),
  };
  console.log(
    opts.dry
      ? "DRY RUN: nothing will be written.\n"
      : "Seeding the restaurant menu…\n",
  );
  try {
    const r = await seedRestaurant(prisma, opts, io);
    console.log(
      `\n${opts.dry ? "Would create" : "Created"}: ${r.itemsCreated} items (${r.itemsExisting} already existed${opts.update ? `, ${r.itemsUpdated} updated` : ""}), ${r.stockCreated} stock rows at 0, ${r.tablesCreated} tables${r.tablesTokened ? `, ${r.tablesTokened} QR secrets added` : ""}.`,
    );
    console.log(
      r.photosSkipped
        ? "Photos: skipped."
        : `Photos: ${r.photosUploaded} ${opts.dry ? "would be uploaded" : "uploaded"}${r.photosMissing ? `, ${r.photosMissing} files missing` : ""}.`,
    );
    if (!opts.dry)
      console.log(
        "\nNext: open the restaurant admin → Tables to print the QR codes, and Stock to receive opening quantities.",
      );
  } finally {
    await prisma.$disconnect();
  }
}
if (require.main === module)
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
