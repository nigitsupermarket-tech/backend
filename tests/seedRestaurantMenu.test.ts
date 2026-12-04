// Run: npx tsx tests/seedRestaurantMenu.test.ts
// The menu seed against an in-memory database: complete, idempotent, stock at zero, 9 tables, photos linked.
import assert from "node:assert/strict";
import * as fs from "fs";
import * as path from "path";
import { MENU, ALLERGENS } from "../scripts/restaurant-menu/menu";
import { seedRestaurant, photoKey, type SeedIO, type SeedOpts } from "../scripts/seed-restaurant-menu";

type Row = Record<string, any>;
const T: Record<string, Row[]> = { restaurantCategory: [], restaurantItem: [], restaurantStockItem: [], restaurantTable: [] };
let seq = 0; const nid = () => (++seq).toString(16).padStart(24, "0");
const cond = (rv: any, v: any): boolean => (v && typeof v === "object" && "equals" in v ? (v.mode === "insensitive" ? String(rv ?? "").toLowerCase() === String(v.equals).toLowerCase() : rv === v.equals) : (rv ?? null) === (v ?? null));
const match = (r: Row, w: Row = {}) => Object.entries(w).every(([k, v]) => cond(r[k], v));
const model = (n: string) => ({
  findFirst: async ({ where }: any = {}) => T[n].find((r) => match(r, where)) ?? null,
  create: async ({ data }: any) => { const row = { id: nid(), ...data }; T[n].push(row); return row; },
  update: async ({ where, data }: any) => { const r = T[n].find((x) => x.id === where.id)!; Object.assign(r, data); return r; },
});
const db: any = { restaurantCategory: model("restaurantCategory"), restaurantItem: model("restaurantItem"), restaurantStockItem: model("restaurantStockItem"), restaurantTable: model("restaurantTable") };
const clear = () => { for (const k of Object.keys(T)) T[k] = []; };
const snapshot = () => JSON.stringify(T);

const dir = path.join(__dirname, "..", "scripts", "restaurant-menu", "images");
const logs: string[] = [];
const io = (storage: boolean): SeedIO => ({
  uploadPhoto: async (key) => (storage ? `https://media.test/${key}` : null),
  readPhoto: (n) => { const p = path.join(dir, `${String(n).padStart(3, "0")}.jpg`); return fs.existsSync(p) ? fs.readFileSync(p) : null; },
  log: (s) => logs.push(s),
});
const O = (o: Partial<SeedOpts> = {}): SeedOpts => ({ dry: false, update: false, replaceImages: false, images: true, tables: 9, ...o });

(async () => {
  const all = MENU.flatMap((s) => s.groups.flatMap((g) => g.items.map((i) => ({ s: s.name, g: g.name, ...i }))));
  const stockNames = new Set(all.filter((i) => i.stock).map((i) => i.stock!.name.toLowerCase()));

  // ── the data itself ──
  assert.deepEqual(MENU.map((s) => s.name), ["Drinks", "Food", "Wines"]);
  assert.deepEqual(MENU[0].groups.map((g) => g.name), ["Coffee & Tea", "Water And Mineral Water", "Soft Drinks", "Beer", "Juices & Cocktail", "Mocktails", "Cocktails", "Spirits", "Scotch Whisky", "Irish Whiskey", "Cognac", "Informations"]);
  assert.deepEqual(MENU[1].groups.map((g) => g.name), ["Breakfast", "Pizzas", "Appetizers", "Toasts & Burger", "Pasta", "Main Courses", "Salads & Side Plate"]);
  assert.deepEqual(MENU[2].groups.map((g) => g.name), ["Wines Red", "Wines White", "Low Alcohol Flavored Wine", "Sparkling Bollicine", "Informations"]);
  for (const s of MENU) for (const g of s.groups) assert.equal(new Set(g.items.map((i) => i.name.toLowerCase())).size, g.items.length, `no duplicate name in ${g.name}`);
  const price = (g: string, n: string) => all.find((i) => i.g === g && i.name === n)?.price;
  assert.equal(price("Coffee & Tea", "Single Espresso"), 2000); assert.equal(price("Beer", "Heineken Beer Can 33 Cl"), 2500); assert.equal(price("Spirits", "Gin Gordons (Shot)"), 2000); assert.equal(price("Spirits", "Gin Gordons (Bottle)"), 25000);
  assert.equal(price("Spirits", "Tequila (1800 Gold)"), 80000); assert.equal(price("Scotch Whisky", "Macallan 15 Years"), 350000); assert.equal(price("Cognac", "Hennessy VSOP"), 200000); assert.equal(price("Pizzas", "Pizza Truffle"), 26000);
  assert.equal(price("Main Courses", "Lamb Rack French Trim ( 2 persons)"), 100000); assert.equal(price("Wines Red", "Brunello di Montalcino red wine"), 100000); assert.equal(price("Low Alcohol Flavored Wine", "Stella Rosa Tropical Mango"), 4000);
  assert.equal(all.filter((i) => i.price === 0).length, 2, "only the two VAT notes have no price"); assert.ok(all.filter((i) => i.price !== 0).every((i) => i.price >= 1000), "no price lost its zeros");
  assert.ok(all.every((i) => i.allergens.every((a) => Object.values(ALLERGENS).includes(a))));
  assert.deepEqual(all.find((i) => i.name === "Pizza Smooked Salmon")!.allergens, ["Gluten", "Fish", "Milk", "Nuts"]);
  const withImg = all.filter((i) => i.img !== undefined);
  for (const i of withImg) assert.ok(fs.existsSync(path.join(dir, `${String(i.img).padStart(3, "0")}.jpg`)), `photo file for ${i.name}`);
  assert.equal(new Set(withImg.map((i) => photoKey(i.name))).size, withImg.length, "two items never share a photo address"); assert.equal(photoKey("Heineken Beer Can 33 Cl"), "restaurant/menu/heineken-beer-can-33-cl.jpg"); assert.equal(photoKey("Heineken Beer Can 33 Cl"), photoKey("Heineken Beer Can 33 Cl"));
  assert.ok(withImg.every((i) => i.s !== "Food" || i.stock === undefined), "dishes are not stock items");

  // ── a dry run writes nothing ──
  clear(); let r = await seedRestaurant(db, O({ dry: true }), io(true)); assert.equal(snapshot(), JSON.stringify({ restaurantCategory: [], restaurantItem: [], restaurantStockItem: [], restaurantTable: [] }), "dry = no writes"); assert.equal(r.itemsCreated, all.length); assert.equal(r.tablesCreated, 9);

  // ── first real run ──
  clear(); r = await seedRestaurant(db, O(), io(true));
  assert.equal(T.restaurantCategory.filter((c) => !c.parentId).length, 3); assert.equal(T.restaurantCategory.length, 3 + 12 + 7 + 5);
  assert.equal(T.restaurantItem.length, all.length); assert.equal(r.itemsCreated, all.length);
  assert.equal(T.restaurantStockItem.length, stockNames.size); assert.ok(T.restaurantStockItem.every((s) => s.qty === 0), "every stock row starts at zero");
  assert.equal(T.restaurantTable.length, 9); assert.deepEqual(T.restaurantTable.map((t) => t.name), Array.from({ length: 9 }, (_, i) => `Table ${i + 1}`));
  assert.ok(T.restaurantTable.every((t) => /^[A-Za-z0-9_-]{16}$/.test(t.qrToken)) && new Set(T.restaurantTable.map((t) => t.qrToken)).size === 9, "each table has its own QR secret");
  const heineken = T.restaurantItem.find((i) => i.name === "Heineken Beer Can 33 Cl")!; assert.equal(heineken.price, 2500); assert.equal(heineken.image, "https://media.test/restaurant/menu/heineken-beer-can-33-cl.jpg"); assert.equal(heineken.isAvailable, true);
  assert.equal(T.restaurantItem.filter((i) => i.image).length, withImg.length, "every matched photo is linked");
  const beerCat = T.restaurantCategory.find((c) => c.name === "Beer")!; const drinks = T.restaurantCategory.find((c) => c.name === "Drinks")!; assert.equal(beerCat.parentId, drinks.id, "groups sit under their section");
  assert.equal(heineken.categoryId, beerCat.id);
  assert.ok(T.restaurantStockItem.some((s) => s.name === "Gin Gordons" && s.unit === "bottle"), "a spirit has ONE stock row (the bottle)"); assert.ok(!T.restaurantStockItem.some((s) => /\(Shot\)/.test(s.name)));
  assert.ok(!T.restaurantStockItem.some((s) => /pizza|pasta|croissant/i.test(s.name)), "no stock rows for dishes");
  assert.ok(T.restaurantStockItem.filter((s) => s.image).length > 20 && T.restaurantStockItem.filter((s) => s.image).every((s) => /^https:\/\//.test(s.image)), "stock rows get the item photo when there is one");
  assert.deepEqual(T.restaurantCategory.filter((c) => c.parentId === drinks.id).map((c) => c.sortOrder), Array.from({ length: 12 }, (_, i) => i + 1), "groups keep the menu order");

  // ── running again changes nothing; edits are respected ──
  const before = snapshot(); r = await seedRestaurant(db, O(), io(true)); assert.equal(snapshot(), before, "second run = no change"); assert.equal(r.itemsCreated, 0); assert.equal(r.itemsExisting, all.length); assert.equal(r.stockCreated, 0); assert.equal(r.tablesCreated, 0);
  heineken.price = 3000; heineken.image = "https://own/photo.jpg"; T.restaurantTable[0].qrToken = "KEEP-THIS-SECRET1"; await seedRestaurant(db, O(), io(true));
  assert.equal(heineken.price, 3000, "a price the manager changed is kept"); assert.equal(heineken.image, "https://own/photo.jpg", "their own photo is kept"); assert.equal(T.restaurantTable[0].qrToken, "KEEP-THIS-SECRET1");
  r = await seedRestaurant(db, O({ update: true }), io(true)); assert.equal(heineken.price, 2500, "--update restores the menu price"); assert.equal(heineken.image, "https://own/photo.jpg");
  await seedRestaurant(db, O({ replaceImages: true }), io(true)); assert.equal(heineken.image, "https://media.test/restaurant/menu/heineken-beer-can-33-cl.jpg", "--replace-images re-links photos");
  T.restaurantTable.pop(); T.restaurantTable[1].qrToken = undefined; r = await seedRestaurant(db, O(), io(true)); assert.equal(T.restaurantTable.length, 9, "a deleted table is made again"); assert.equal(r.tablesTokened, 1); assert.ok(T.restaurantTable[1].qrToken);

  // ── no photo storage yet: menu still made; a later run adds the photos ──
  clear(); logs.length = 0; r = await seedRestaurant(db, O(), io(false));
  assert.equal(T.restaurantItem.length, all.length); assert.equal(T.restaurantItem.filter((i) => i.image).length, 0); assert.equal(r.photosSkipped, true); assert.ok(logs.some((l) => /not set up/.test(l)));
  r = await seedRestaurant(db, O(), io(true)); assert.equal(T.restaurantItem.length, all.length, "no duplicates"); assert.equal(T.restaurantItem.filter((i) => i.image).length, withImg.length, "photos added to the existing items"); assert.equal(r.itemsCreated, 0);
  clear(); await seedRestaurant(db, O({ images: false }), io(true)); assert.equal(T.restaurantItem.filter((i) => i.image).length, 0, "--no-images");
  clear(); await seedRestaurant(db, O({ tables: 3 }), io(true)); assert.equal(T.restaurantTable.length, 3);

  console.log(`seedRestaurantMenu: all tests passed (${all.length} items, ${withImg.length} photos, ${stockNames.size} stock rows)`);
})().catch((e) => { console.error(e); process.exit(1); });
