// backend/src/controllers/restaurant.controller.ts
import { RequestHandler, Response } from "express";
import bcrypt from "bcryptjs";
import prisma from "../config/database";
import { AppError, NotFoundError } from "../utils/appError";
import { assertStrongPassword, REVOKE_SESSIONS } from "../utils/password";
import { cloudinary, UPLOAD_OPTIONS } from "../lib/cloudinary";
import { r2PublicReady, putObject, publicUrlFor } from "../lib/r2";
import { randomBytes } from "crypto";
import { suggestionFrom } from "../lib/catalog";
import { RsRequest } from "../middlewares/restaurantAccess";
import { controlData } from "./restaurantControls.controller";
import { cleanPrinterHost, cleanPrinterPort } from "../lib/restaurantPrinters";
import { inTx } from "../services/restaurantStock.service";
import { catMap, cleanStation, feedStation, mayWorkStation, newBatchId, shouldAutoPrint, splitByStation, stationFilter, stationOfCategory, stationOfItem, stationOfTicket, STATION_LABEL } from "../lib/restaurantStations";
import { outOfStockIds } from "../lib/restaurantMenuStock";
import { ACTIVE, CREATABLE_ROLES, QR_TOKEN_SHAPE, RuleError, allowHit, boardFrom, buildTicket, checkTransition, guestCheck, guestView, newQrToken, policyFor, reportFrom, ticketNumber } from "../lib/restaurantLogic";

type H = (req: RsRequest, res: Response) => Promise<any>;
const h = (fn: H): RequestHandler => (req, res, next) => { fn(req as RsRequest, res).catch((e) => next(e instanceof RuleError ? new AppError(e.message, e.status) : e)); };
const ok = (res: Response, data: any, status = 200, extra: object = {}) => res.status(status).json({ status: "success", data, ...extra });
const txt = (v: any, label: string, max = 200, required = true) => {
  const s = typeof v === "string" ? v.trim() : "";
  if (required && !s) throw new AppError(`${label} is required`, 400);
  if (s.length > max) throw new AppError(`${label} is too long`, 400);
  return s;
};
const optTxt = (v: any, max = 300) => { const s = typeof v === "string" ? v.trim() : ""; return s ? s.slice(0, max) : null; };
const url = (v: any, label: string) => { const s = optTxt(v, 600); if (s && !/^https?:\/\//i.test(s)) throw new AppError(`${label} must start with http:// or https://`, 400); return s; };
const money = (v: any, label: string) => { const n = Number(v); if (!Number.isFinite(n) || n < 0 || n > 1e9) throw new AppError(`${label} is invalid`, 400); return Math.round(n * 100) / 100; };
const oid = (v: any, label = "Id") => { if (!/^[a-f0-9]{24}$/i.test(String(v ?? ""))) throw new AppError(`${label} is invalid`, 400); return String(v); };
/** "" → no setting (follow the category / the guess); "BAR" or "KITCHEN"; anything else is refused. */
const stationIn = (v: any) => { try { return cleanStation(v); } catch (e: any) { throw new AppError(e.message, 400); } };
const must = async <T,>(p: Promise<T | null>, what: string): Promise<T> => { const r = await p; if (!r) throw new NotFoundError(`${what} not found`); return r; };

const SETTING_FIELDS = ["name", "tagline", "logo", "background", "tiktokUrl", "instagramUrl", "facebookUrl", "googleReviewUrl", "websiteUrl", "allergensUrl", "privacyUrl", "currencySymbol"] as const;
const PUBLIC_FIELDS = ["name", "tagline", "logo", "background", "tiktokUrl", "instagramUrl", "facebookUrl", "googleReviewUrl", "websiteUrl", "allergensUrl", "privacyUrl", "currencySymbol"];
async function settings(): Promise<any> {
  return (await prisma.restaurantSetting.findUnique({ where: { key: "main" } })) ?? (await prisma.restaurantSetting.create({ data: { key: "main" } }).catch(async () => prisma.restaurantSetting.findUnique({ where: { key: "main" } })));
}

// ── public menu (no sign-in) ────────────────────────────────────────────────
export const publicMenu = h(async (_req, res) => {
  const [s, cats, items] = await Promise.all([settings(), prisma.restaurantCategory.findMany({ where: { isActive: true }, orderBy: [{ sortOrder: "asc" }, { name: "asc" }] }), prisma.restaurantItem.findMany({ where: { isAvailable: true }, orderBy: [{ sortOrder: "asc" }, { name: "asc" }] })]);
  let shown = items as any[];
  if (s?.hideOutOfStock === true) {                         // the admin chose "only products in stock"; the default shows every product
    const [stock, recipes] = await Promise.all([prisma.restaurantStockItem.findMany({}), prisma.restaurantRecipe.findMany({})]);
    const gone = outOfStockIds(shown, recipes as any, new Map((stock as any[]).map((x) => [x.id, x])));
    shown = shown.filter((i) => !gone.has(i.id));
  }
  res.setHeader("Cache-Control", "public, max-age=30");
  ok(res, {
    site: Object.fromEntries(PUBLIC_FIELDS.map((k) => [k, s?.[k] ?? null])),
    categories: (cats as any[]).map((c) => ({ id: c.id, name: c.name, nameIt: c.nameIt, parentId: c.parentId })),
    items: shown.map((i) => ({ id: i.id, name: i.name, nameIt: i.nameIt, description: i.description, descriptionIt: i.descriptionIt, price: i.price, categoryId: i.categoryId, image: i.image, allergens: i.allergens })),
  });
});

// ── me / settings ───────────────────────────────────────────────────────────
export const me = h(async (req, res) => { const s = await settings(); ok(res, { id: req.rs!.id, name: req.rs!.name, role: req.rs!.role, station: req.rs!.station ?? null, policy: req.rs!.policy, soundEnabled: s?.soundEnabled !== false }); });
export const getSettings = h(async (_req, res) => ok(res, await settings()));
export const putSettings = h(async (req, res) => {
  const b = req.body ?? {}; const data: any = {};
  for (const k of SETTING_FIELDS) if (b[k] !== undefined) data[k] = k === "name" ? txt(b[k], "Name", 80) : k === "currencySymbol" ? (txt(b[k], "Currency symbol", 5)) : ["logo", "background", "tiktokUrl", "instagramUrl", "facebookUrl", "googleReviewUrl", "websiteUrl", "allergensUrl", "privacyUrl"].includes(k) ? url(b[k], k) : optTxt(b[k], 160);
  if (b.soundEnabled !== undefined) data.soundEnabled = !!b.soundEnabled;
  if (b.hideOutOfStock !== undefined) data.hideOutOfStock = !!b.hideOutOfStock;
  // printer addresses: "" clears one; anything odd is refused with a plain message (the apps print straight to these over the Wi-Fi)
  try {
    for (const p of ["kitchen", "bar"] as const) {
      if (b[`${p}PrinterIp`] !== undefined) data[`${p}PrinterIp`] = cleanPrinterHost(b[`${p}PrinterIp`]);
      if (b[`${p}PrinterPort`] !== undefined) data[`${p}PrinterPort`] = cleanPrinterPort(b[`${p}PrinterPort`]);
    }
  } catch (e: any) { throw new AppError(e.message, 400); }
  Object.assign(data, controlData(b)); // thresholds and rules the owner sets
  await settings();
  ok(res, await prisma.restaurantSetting.update({ where: { key: "main" }, data }));
});
export const uploadImage = h(async (req, res) => {
  const file = (req as any).file as Express.Multer.File | undefined;
  if (!file) throw new AppError("No file provided", 400);
  if (!/^image\/(jpe?g|png|webp)$/i.test(file.mimetype)) throw new AppError("Upload a JPG, PNG or WebP image", 400);
  // R2 (public bucket) when it is set up, otherwise Cloudinary as before
  if (r2PublicReady()) {
    const ext = file.mimetype.toLowerCase().includes("png") ? "png" : file.mimetype.toLowerCase().includes("webp") ? "webp" : "jpg";
    const key = `restaurant/menu/${Date.now().toString(36)}-${randomBytes(5).toString("hex")}.${ext}`;
    await putObject(key, file.buffer, file.mimetype.toLowerCase().replace("image/jpg", "image/jpeg"));
    return ok(res, { url: publicUrlFor(key) });
  }
  if (!process.env.CLOUDINARY_CLOUD_NAME) throw new AppError("Image storage is not configured yet. Ask an admin to set the R2 keys (R2_PUBLIC_URL) or the Cloudinary keys.", 503);
  const r = await cloudinary.uploader.upload(`data:${file.mimetype};base64,${Buffer.from(file.buffer).toString("base64")}`, { ...UPLOAD_OPTIONS, folder: "nigittriple/restaurant" });
  ok(res, { url: r.secure_url });
});

// ── tables ──────────────────────────────────────────────────────────────────
/** The customer QR secret goes only to people who manage tables (it is what the printed code carries). Old tables get one the first time they look. */
export const listTables = h(async (req, res) => {
  const rows = (await prisma.restaurantTable.findMany({ orderBy: [{ sortOrder: "asc" }, { name: "asc" }] })) as any[];
  if (!req.rs!.policy.canEditTables) return ok(res, rows.map(({ qrToken, ...t }) => t));
  for (const t of rows) if (!t.qrToken) { t.qrToken = newQrToken(); await prisma.restaurantTable.update({ where: { id: t.id }, data: { qrToken: t.qrToken } }); }
  ok(res, rows);
});
export const rotateTableQr = h(async (req, res) => {
  const id = oid(req.params.id); await must(prisma.restaurantTable.findUnique({ where: { id } }), "Table");
  ok(res, await prisma.restaurantTable.update({ where: { id }, data: { qrToken: newQrToken() } }));
});
const tableData = (b: any, partial: boolean) => {
  const d: any = {};
  if (!partial || b.name !== undefined) d.name = txt(b.name, "Table name", 40);
  if (b.zone !== undefined) d.zone = optTxt(b.zone, 40);
  if (b.seats !== undefined) { const n = b.seats === "" || b.seats === null ? null : Number(b.seats); if (n !== null && (!Number.isInteger(n) || n < 1 || n > 100)) throw new AppError("Seats must be 1 to 100", 400); d.seats = n; }
  if (b.sortOrder !== undefined) d.sortOrder = Math.trunc(Number(b.sortOrder) || 0);
  if (b.isActive !== undefined) d.isActive = !!b.isActive;
  return d;
};
export const createTable = h(async (req, res) => {
  const d = tableData(req.body ?? {}, false);
  if (await prisma.restaurantTable.findFirst({ where: { name: { equals: d.name, mode: "insensitive" } } })) throw new AppError(`There is already a table called "${d.name}"`, 409);
  ok(res, await prisma.restaurantTable.create({ data: { ...d, qrToken: newQrToken() } }), 201);
});
export const updateTable = h(async (req, res) => {
  const id = oid(req.params.id); const d = tableData(req.body ?? {}, true);
  await must(prisma.restaurantTable.findUnique({ where: { id } }), "Table");
  if (d.name && (await prisma.restaurantTable.findFirst({ where: { name: { equals: d.name, mode: "insensitive" }, NOT: { id } } }))) throw new AppError(`There is already a table called "${d.name}"`, 409);
  if (d.isActive === false && (await prisma.restaurantOrder.count({ where: { tableId: id, status: { in: [...ACTIVE] } } }))) throw new AppError("This table still has open orders", 409);
  ok(res, await prisma.restaurantTable.update({ where: { id }, data: d }));
});
export const deleteTable = h(async (req, res) => {
  const id = oid(req.params.id); await must(prisma.restaurantTable.findUnique({ where: { id } }), "Table");
  if (await prisma.restaurantOrder.count({ where: { tableId: id } })) throw new AppError("This table has order history. Switch it off instead of deleting it.", 409);
  await prisma.restaurantTable.delete({ where: { id } }); ok(res, { id });
});

// ── menu categories & items ─────────────────────────────────────────────────
/** Each category and item also carries `effectiveStation`: where it is prepared once the category, its section and the section name are taken into account. */
export const listCategories = h(async (_req, res) => {
  const cats = (await prisma.restaurantCategory.findMany({ orderBy: [{ sortOrder: "asc" }, { name: "asc" }] })) as any[]; const by = catMap(cats);
  ok(res, cats.map((c) => ({ ...c, effectiveStation: stationOfCategory(c, by) })));
});
const catData = async (b: any, partial: boolean, selfId?: string) => {
  const d: any = {};
  if (!partial || b.name !== undefined) d.name = txt(b.name, "Name", 60);
  if (b.nameIt !== undefined) d.nameIt = optTxt(b.nameIt, 60);
  if (b.sortOrder !== undefined) d.sortOrder = Math.trunc(Number(b.sortOrder) || 0);
  if (b.isActive !== undefined) d.isActive = !!b.isActive;
  if (b.station !== undefined) d.station = stationIn(b.station);
  if (b.parentId !== undefined) {
    if (!b.parentId) d.parentId = null;
    else {
      const p: any = await must(prisma.restaurantCategory.findUnique({ where: { id: oid(b.parentId, "Parent") } }), "Parent category");
      if (p.parentId) throw new AppError("Categories go two levels deep: a section (Drinks, Food…) and its groups", 400);
      if (selfId && p.id === selfId) throw new AppError("A category cannot be inside itself", 400);
      d.parentId = p.id;
    }
  }
  return d;
};
export const createCategory = h(async (req, res) => ok(res, await prisma.restaurantCategory.create({ data: await catData(req.body ?? {}, false) }), 201));
export const updateCategory = h(async (req, res) => {
  const id = oid(req.params.id); await must(prisma.restaurantCategory.findUnique({ where: { id } }), "Category");
  const d = await catData(req.body ?? {}, true, id);
  if (d.parentId && (await prisma.restaurantCategory.count({ where: { parentId: id } }))) throw new AppError("This section has groups under it, so it cannot move inside another", 400);
  ok(res, await prisma.restaurantCategory.update({ where: { id }, data: d }));
});
export const deleteCategory = h(async (req, res) => {
  const id = oid(req.params.id); await must(prisma.restaurantCategory.findUnique({ where: { id } }), "Category");
  if (await prisma.restaurantCategory.count({ where: { parentId: id } })) throw new AppError("Remove or move the groups inside it first", 409);
  if (await prisma.restaurantItem.count({ where: { categoryId: id } })) throw new AppError("Move or remove the menu items in it first", 409);
  await prisma.restaurantCategory.delete({ where: { id } }); ok(res, { id });
});

export const listItems = h(async (req, res) => {
  const q = typeof req.query.q === "string" ? req.query.q.trim() : "";
  const where: any = {}; if (q) where.name = { contains: q, mode: "insensitive" }; if (req.query.categoryId) where.categoryId = oid(req.query.categoryId);
  const [rows, cats] = await Promise.all([prisma.restaurantItem.findMany({ where, orderBy: [{ sortOrder: "asc" }, { name: "asc" }] }), prisma.restaurantCategory.findMany({})]);
  const by = catMap(cats as any[]);
  ok(res, (rows as any[]).map((i) => ({ ...i, effectiveStation: stationOfItem(i, by) })));
});
const itemData = async (b: any, partial: boolean) => {
  const d: any = {};
  if (!partial || b.name !== undefined) d.name = txt(b.name, "Name", 120);
  if (b.nameIt !== undefined) d.nameIt = optTxt(b.nameIt, 120);
  if (b.description !== undefined) d.description = (optTxt(b.description, 600) ?? "");
  if (b.descriptionIt !== undefined) d.descriptionIt = optTxt(b.descriptionIt, 600);
  if (!partial || b.price !== undefined) d.price = money(b.price, "Price");
  if (!partial || b.categoryId !== undefined) { const id = oid(b.categoryId, "Category"); await must(prisma.restaurantCategory.findUnique({ where: { id } }), "Category"); d.categoryId = id; }
  if (b.image !== undefined) d.image = url(b.image, "Image");
  if (b.allergens !== undefined) d.allergens = (Array.isArray(b.allergens) ? b.allergens : String(b.allergens).split(",")).map((x: any) => String(x).trim()).filter(Boolean).slice(0, 20);
  if (b.isAvailable !== undefined) d.isAvailable = !!b.isAvailable;
  if (b.station !== undefined) d.station = stationIn(b.station);
  if (b.sortOrder !== undefined) d.sortOrder = Math.trunc(Number(b.sortOrder) || 0);
  if (b.warehouseProductId !== undefined) {
    if (!b.warehouseProductId) d.warehouseProductId = null;
    else { const w = await must(prisma.warehouseProduct.findUnique({ where: { id: oid(b.warehouseProductId, "Warehouse product") }, select: { id: true } }), "Warehouse product"); d.warehouseProductId = (w as any).id; }
  }
  return d;
};
export const createItem = h(async (req, res) => ok(res, await prisma.restaurantItem.create({ data: await itemData(req.body ?? {}, false) }), 201));
export const updateItem = h(async (req, res) => { const id = oid(req.params.id); await must(prisma.restaurantItem.findUnique({ where: { id } }), "Menu item"); ok(res, await prisma.restaurantItem.update({ where: { id }, data: await itemData(req.body ?? {}, true) })); });
export const deleteItem = h(async (req, res) => { const id = oid(req.params.id); await must(prisma.restaurantItem.findUnique({ where: { id } }), "Menu item"); await prisma.restaurantItem.delete({ where: { id } }); ok(res, { id }); }); // old tickets keep their own copy of name and price

/** Warehouse suggestions for "add a menu item / kitchen stock item": a read-only list, never stock or cost. */
export const suggestions = h(async (req, res) => {
  const q = typeof req.query.q === "string" ? req.query.q.trim() : "";
  const where: any = { status: "ACTIVE" };
  if (q) where.OR = [{ name: { contains: q, mode: "insensitive" } }, { barcode: { contains: q } }, { sku: { contains: q, mode: "insensitive" } }];
  const rows = (await prisma.warehouseProduct.findMany({ where, orderBy: { name: "asc" }, take: Math.min(50, Math.max(1, Number(req.query.limit) || 20)) })) as any[];
  const ids = rows.map((r) => r.id);
  const [onMenu, inStock] = ids.length ? await Promise.all([prisma.restaurantItem.findMany({ where: { warehouseProductId: { in: ids } }, select: { warehouseProductId: true } }), prisma.restaurantStockItem.findMany({ where: { warehouseProductId: { in: ids } }, select: { warehouseProductId: true } })]) : [[], []];
  const a = new Set((onMenu as any[]).map((x) => x.warehouseProductId)), b = new Set((inStock as any[]).map((x) => x.warehouseProductId));
  ok(res, rows.map((w) => ({ id: w.id, name: w.name, sku: w.sku, barcode: w.barcode, image: (w.images ?? [])[0] ?? null, onMenu: a.has(w.id), inKitchenStock: b.has(w.id), prefill: suggestionFrom(w), stockPrefill: { name: w.name, sku: w.sku ?? null, barcode: w.barcode ?? null, description: w.shortDescription || w.description || null, image: (w.images ?? [])[0] ?? null, unit: "pcs", unitsPerPiece: 1, warehouseProductId: w.id } })));
});

// ── floor & orders ──────────────────────────────────────────────────────────
export const board = h(async (_req, res) => {
  const [tables, orders, s] = await Promise.all([prisma.restaurantTable.findMany({ where: { isActive: true } }), prisma.restaurantOrder.findMany({ where: { status: { in: [...ACTIVE] } }, select: { tableId: true, status: true, createdAt: true } }), settings()]);
  ok(res, { tables: boardFrom(tables as any[], orders as any[]), soundEnabled: s?.soundEnabled !== false });
});
export const listOrders = h(async (req, res) => {
  const q = req.query; const where: any = {};
  if (q.tableId) where.tableId = oid(q.tableId, "Table");
  if (q.active === "1") where.status = { in: [...ACTIVE] }; else if (typeof q.status === "string" && q.status) where.status = q.status;
  const st = feedStation(req.rs!.role, req.rs!.station, q.station); if (st) Object.assign(where, stationFilter(st));
  if (q.from || q.to) { where.createdAt = {}; if (q.from) where.createdAt.gte = new Date(String(q.from)); if (q.to) where.createdAt.lte = new Date(String(q.to)); }
  // a waiter sees the tickets of their own tables' day work; the kitchen sees all active ones
  const take = Math.min(500, Math.max(1, Number(q.limit) || 100));
  ok(res, await prisma.restaurantOrder.findMany({ where, orderBy: { createdAt: q.active === "1" ? "asc" : "desc" }, take }));
});
/** What the kitchen screen polls: every active ticket plus whether the admin wants the "new order" sound. */
export const feed = h(async (req, res) => {
  // ?station=BAR|KITCHEN. A kitchen account locked to one station always gets its own, whatever it asks for; no station = every ticket.
  const st = feedStation(req.rs!.role, req.rs!.station, req.query.station);
  const [orders, s] = await Promise.all([prisma.restaurantOrder.findMany({ where: { status: { in: [...ACTIVE] }, ...(st ? stationFilter(st) : {}) }, orderBy: { createdAt: "asc" }, take: 300 }), settings()]);
  ok(res, { orders, station: st, soundEnabled: s?.soundEnabled !== false, at: new Date().toISOString() });
});
/** First line of an order's history. It must never stop an order from being taken, so a failure here is only logged. */
const logCreated = (o: any, byName: string, byRole: string) => prisma.restaurantOrderEvent.create({ data: { orderId: o.id, orderNumber: o.number, kind: "STATUS", fromStatus: null, toStatus: o.status ?? "NOT_ATTENDED", byId: o.waiterId ?? null, byName, byRole } }).catch((e: any) => console.error("[restaurant] order history:", e?.message));
/** The menu rows an order needs, plus where each one is prepared. */
const menuFor = async (items: any) => {
  const ids = (Array.isArray(items) ? items : []).map((x: any) => String(x?.itemId)).filter((x: string) => /^[a-f0-9]{24}$/i.test(x));
  const [menu, cats] = await Promise.all([ids.length ? prisma.restaurantItem.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, price: true, isAvailable: true, categoryId: true, station: true } }) : Promise.resolve([]), ids.length ? prisma.restaurantCategory.findMany({}) : Promise.resolve([])]);
  const by = catMap(cats as any[]); const where = new Map((menu as any[]).map((m) => [String(m.id), stationOfItem(m, by)]));
  return { menu: menu as any[], stationOf: (itemId: string) => where.get(String(itemId)) ?? "KITCHEN" as const };
};
/**
 * One sent order becomes one ticket per station: food to the kitchen, drinks to the bar, each with its own number, status and total.
 * They are made together (all or none) and share a batchId. Returns the tickets, kitchen first.
 */
const placeTickets = async (base: any, lines: any[], stationOf: (itemId: string) => "KITCHEN" | "BAR"): Promise<any[]> => {
  const parts = splitByStation(lines, stationOf); const batchId = newBatchId();
  for (let i = 0; i < 5; i++) {
    try {
      const made = await inTx(async (db) => {
        const nums: string[] = []; while (nums.length < parts.length) { const n = ticketNumber(); if (!nums.includes(n)) nums.push(n); }
        if (await db.restaurantOrder.count({ where: { number: { in: nums } } })) throw Object.assign(new Error("ticket number clash"), { code: "P2002" });
        const out: any[] = [];
        for (let k = 0; k < parts.length; k++) out.push(await db.restaurantOrder.create({ data: { ...base, items: parts[k].lines as any, total: parts[k].total, station: parts[k].station, batchId, number: nums[k] } }));
        return out;
      });
      return made;
    } catch (e: any) { if (e?.code !== "P2002") throw e; } // ticket number clash: try again with new numbers
  }
  throw new AppError("Could not create the order. Try again.", 500);
};
export const createOrder = h(async (req, res) => {
  const b = req.body ?? {};
  const table: any = await must(prisma.restaurantTable.findUnique({ where: { id: oid(b.tableId, "Table") } }), "Table");
  if (!table.isActive) throw new AppError("This table is switched off", 400);
  const { menu, stationOf } = await menuFor(b.items);
  const { lines } = buildTicket(b.items, menu);
  const base = { tableId: table.id, tableName: table.name, customerName: optTxt(b.customerName, 80), customerPhone: optTxt(b.customerPhone, 30), note: optTxt(b.note, 300), source: "STAFF", waiterId: req.rs!.id, waiterName: req.rs!.name };
  const tickets = await placeTickets(base, lines, stationOf);
  for (const o of tickets) await logCreated(o, req.rs!.name, req.rs!.role);
  // the first ticket is the answer (as before); `tickets` lists every station's ticket so the screen can say "sent to kitchen and bar"
  ok(res, { ...tickets[0], tickets, batchId: tickets[0].batchId }, 201);
});
// ── guests: the customer QR code on the table (no sign-in) ─────────────────
const guestHits = new Map<string, number[]>();
const tableByToken = async (tok: unknown): Promise<any> => {
  const t: any = typeof tok === "string" && QR_TOKEN_SHAPE.test(tok) ? await prisma.restaurantTable.findFirst({ where: { qrToken: tok } }) : null;
  if (!t || !t.isActive) throw new NotFoundError("This QR code is not valid any more. Please ask your waiter.");
  return t;
};
export const guestTable = h(async (req, res) => {
  const t = await tableByToken(req.params.token);
  const orders = (await prisma.restaurantOrder.findMany({ where: { tableId: t.id, status: { in: [...ACTIVE] } }, orderBy: { createdAt: "asc" }, take: 20 })) as any[];
  res.setHeader("Cache-Control", "no-store");
  ok(res, { table: { name: t.name }, orders: orders.map(guestView) });
});
export const guestOrder = h(async (req, res) => {
  const t = await tableByToken(req.params.token);
  const b = req.body ?? {};
  const { menu, stationOf } = await menuFor(b.items);
  const { lines, total } = buildTicket(b.items, menu);
  // the limit counts orders people sent, not tickets: food and a drink together is one order
  const waiting = (await prisma.restaurantOrder.findMany({ where: { tableId: t.id, source: "GUEST", status: { in: [...ACTIVE] } }, select: { id: true, batchId: true } })) as any[];
  guestCheck(new Set(waiting.map((o) => o.batchId ?? o.id)).size, lines, total);
  // counted only for orders that would really be created, so typing mistakes never use up the allowance
  if (!allowHit(guestHits, `${req.ip}|${t.id}`)) throw new AppError("Too many orders from this device. Please call your waiter.", 429);
  const base = { tableId: t.id, tableName: t.name, customerName: optTxt(b.customerName, 80), customerPhone: null, note: optTxt(b.note, 300), source: "GUEST", waiterId: null, waiterName: "Guest" };
  const tickets = await placeTickets(base, lines, stationOf);
  for (const o of tickets) await logCreated(o, "Guest", "GUEST");
  const views = tickets.map(guestView); const first = views[0];
  // one answer for the guest: all the ticket numbers, the whole total
  ok(res, { ...first, number: views.map((v) => v.number).join(" + "), items: views.flatMap((v) => v.items as any[]), total: Math.round(views.reduce((a, v) => a + v.total, 0) * 100) / 100, tickets: views }, 201);
});

// ── printing: each station's screen prints its own tickets ─────────────────────
/** Auto-print: the station screen asks "may I print this?" and exactly one screen is told yes, once. Old tickets and finished ones are never printed by themselves. */
export const printClaim = h(async (req, res) => {
  const id = oid(req.params.id); const o: any = await must(prisma.restaurantOrder.findUnique({ where: { id } }), "Order");
  if (!mayWorkStation(req.rs!.role, req.rs!.station, o.station)) throw new AppError("This ticket belongs to the other station", 403);
  if (!shouldAutoPrint(o)) return ok(res, { order: o, claimed: false });
  const r = await prisma.restaurantOrder.updateMany({ where: { id, printedAt: null }, data: { printedAt: new Date(), printedByName: req.rs!.name, printCount: (o.printCount ?? 0) + 1 } });
  ok(res, { order: await prisma.restaurantOrder.findUnique({ where: { id } }), claimed: r.count > 0 });
});
/** Count one more printed copy and write it on the order's history. Shared by "Print again" and by a second press of "Print". */
async function countReprint(req: any, o: any) {
  const id = String(o.id); const n = (o.printCount ?? 0) + 1;
  const updated = await prisma.restaurantOrder.update({ where: { id }, data: { printCount: n, printedAt: o.printedAt ?? new Date(), printedByName: o.printedByName ?? req.rs!.name } });
  await prisma.restaurantOrderEvent.create({ data: { orderId: id, orderNumber: o.number, kind: "REPRINT", reason: `Printed again at the ${STATION_LABEL[stationOfTicket(o)].toLowerCase()} (copy ${n})`, byId: req.rs!.id, byName: req.rs!.name, byRole: req.rs!.role } }).catch((e: any) => console.error("[restaurant] reprint history:", e?.message));
  return { updated, copy: n };
}
/** Reprint: always allowed for the station's people (a jam, a lost slip); counted, and written on the order's history. */
export const reprint = h(async (req, res) => {
  const id = oid(req.params.id); const o: any = await must(prisma.restaurantOrder.findUnique({ where: { id } }), "Order");
  if (!mayWorkStation(req.rs!.role, req.rs!.station, o.station)) throw new AppError("This ticket belongs to the other station", 403);
  ok(res, (await countReprint(req, o)).updated);
});
/**
 * The Print button on the tablet and desktop apps. The first press is the real print: it claims the ticket (so a station screen that prints
 * by itself never prints it again) and is not a "reprint". Any later press is a reprint: counted and written on the history.
 * The app builds the slip and sends it to the printer itself; the server only keeps the count.
 */
export const printNow = h(async (req, res) => {
  const id = oid(req.params.id); const o: any = await must(prisma.restaurantOrder.findUnique({ where: { id } }), "Order");
  if (!mayWorkStation(req.rs!.role, req.rs!.station, o.station)) throw new AppError("This ticket belongs to the other station", 403);
  if (o.status === "CANCELLED") throw new AppError("A cancelled order is not printed", 400);
  const firstCopy = (o.printCount ?? 0) + 1;
  const claim = await prisma.restaurantOrder.updateMany({ where: { id, printedAt: null }, data: { printedAt: new Date(), printedByName: req.rs!.name, printCount: firstCopy } });
  if (claim.count > 0) return ok(res, { order: await prisma.restaurantOrder.findUnique({ where: { id } }), first: true, copy: firstCopy });
  const fresh: any = await prisma.restaurantOrder.findUnique({ where: { id } });
  const { updated, copy } = await countReprint(req, fresh ?? o);
  ok(res, { order: updated, first: false, copy });
});

// ── reports ─────────────────────────────────────────────────────────────────
export const reports = h(async (req, res) => {
  const to = req.query.to ? new Date(String(req.query.to)) : new Date(); const from = req.query.from ? new Date(String(req.query.from)) : new Date(to.getTime() - 30 * 86_400_000);
  if (isNaN(+from) || isNaN(+to)) throw new AppError("Dates are invalid", 400);
  const orders = (await prisma.restaurantOrder.findMany({ where: { createdAt: { gte: from, lte: to } }, take: 20000 })) as any[];
  ok(res, { from: from.toISOString(), to: to.toISOString(), ...reportFrom(orders) });
});

// ── staff (admin only) ──────────────────────────────────────────────────────
const STAFF_SELECT = { id: true, name: true, email: true, phone: true, role: true, appAccess: true, lastLogin: true, restaurantStation: true };
/** Only a kitchen account can be locked to a station; everyone else works where their role says. */
const staffStation = (role: string, v: any) => (role === "KITCHEN" ? stationIn(v) : null);
export const listStaff = h(async (_req, res) => {
  const users = (await prisma.user.findMany({ where: { appAccess: { has: "RESTAURANT" } as any }, select: STAFF_SELECT, orderBy: { name: "asc" } })) as any[];
  ok(res, users.filter((u) => ["MANAGER", "ACCOUNTANT", "WAITER", "KITCHEN", "ADMIN"].includes(u.role)));
});
export const createStaff = h(async (req, res) => {
  const b = req.body ?? {}; const role = String(b.role ?? "");
  if (!(CREATABLE_ROLES as readonly string[]).includes(role)) throw new AppError(`Role must be one of: ${CREATABLE_ROLES.join(", ")}`, 400);
  const email = txt(b.email, "Email", 120).toLowerCase(); if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new AppError("Email is invalid", 400);
  if (await prisma.user.findUnique({ where: { email } })) throw new AppError("A user with this email already exists", 409);
  assertStrongPassword(b.password);
  const u: any = await prisma.user.create({ data: { name: txt(b.name, "Name", 80), email, phone: optTxt(b.phone, 30), password: await bcrypt.hash(b.password, 12), role: role as any, restaurantStation: staffStation(role, b.station), appAccess: ["RESTAURANT"] as any, emailVerified: true }, select: STAFF_SELECT });
  ok(res, u, 201);
});
const restaurantStaff = async (id: string) => {
  const u: any = await must(prisma.user.findUnique({ where: { id }, select: STAFF_SELECT }), "Staff member");
  if (!(u.appAccess ?? []).includes("RESTAURANT") || !["MANAGER", "ACCOUNTANT", "WAITER", "KITCHEN"].includes(u.role)) throw new AppError("That is not a restaurant staff account you can change here", 400);
  return u;
};
export const updateStaff = h(async (req, res) => {
  const id = oid(req.params.id); const b = req.body ?? {}; const u = await restaurantStaff(id); const d: any = {};
  if (b.name !== undefined) d.name = txt(b.name, "Name", 80);
  if (b.phone !== undefined) d.phone = optTxt(b.phone, 30);
  if (b.role !== undefined) { if (!(CREATABLE_ROLES as readonly string[]).includes(String(b.role))) throw new AppError("That role is not allowed here", 400); d.role = b.role; }
  // a change of role or of station re-checks the pair: only a kitchen account keeps a station
  if (b.station !== undefined || b.role !== undefined) d.restaurantStation = staffStation(String(d.role ?? u.role), b.station !== undefined ? b.station : u.restaurantStation);
  if (b.password) { assertStrongPassword(b.password); d.password = await bcrypt.hash(b.password, 12); Object.assign(d, REVOKE_SESSIONS, { restaurantRefreshToken: null, previousRestaurantRefreshToken: null, previousRestaurantRefreshExpiresAt: null }); }
  if (!Object.keys(d).length) throw new AppError("Nothing to change", 400);
  ok(res, await prisma.user.update({ where: { id }, data: d, select: STAFF_SELECT }));
});
/** "Remove" takes away restaurant access and ends their restaurant session; the account and its history are kept. */
export const removeStaff = h(async (req, res) => {
  const id = oid(req.params.id); const u: any = await restaurantStaff(id);
  if (id === req.rs!.id) throw new AppError("You cannot remove yourself", 400);
  await prisma.user.update({ where: { id }, data: { appAccess: (u.appAccess as string[]).filter((a) => a !== "RESTAURANT") as any, restaurantRefreshToken: null, previousRestaurantRefreshToken: null, previousRestaurantRefreshExpiresAt: null } });
  ok(res, { id });
});
void policyFor;
