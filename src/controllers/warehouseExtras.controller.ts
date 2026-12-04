// backend/src/controllers/warehouseExtras.controller.ts
// Shelves, routes, outlets, supplier checks, product catalogue, pricing, import/export,
// customer stock requests and last-page memory for the warehouse app.
import { Response, NextFunction, RequestHandler } from "express";
import { suggestionFrom } from "../lib/catalog";
import * as XLSX from "xlsx";
import prisma from "../config/database";
import { AppError, NotFoundError } from "../utils/appError";
import { WhRequest } from "../middlewares/warehouseAccess";
import * as svc from "../services/warehouse.service";
import { takenSkusAndSlugs } from "../services/warehouseExtras.service";
import { h, actor, num, str, crud, stripBatch, ensureRate, stockFilterFrom } from "./warehouse.controller";
import { expandShelf, binIsEmpty, binCode, cleanBinPart } from "../lib/binRules";
import { filterBatches, filterMovements } from "../lib/stockSearch";
import { validateRule, buildProposalLines, PRICE_METHODS, Override, outletChannel, ruleAppliesTo } from "../lib/pricing";
import { poLandedLines } from "../lib/warehouseEngine";
import {
  parseSheet, normalizeStockRows, normalizeProductRows, buildIndex, matchProduct, suggestCategories, groupKey, defaultSelection,
  planStockImport, planCatalogImport, MatchedStockRow, CatalogRow,
} from "../lib/importEngine";
import { PRODUCT_COLUMNS, productToRow, stockToRows, movementsToRows, toBuffer } from "../lib/exports";
import { cloudinary, UPLOAD_OPTIONS } from "../lib/cloudinary";

type Mw = (req: WhRequest, res: Response, next: NextFunction) => void;
const check = (fn: (req: WhRequest) => Promise<void> | void): RequestHandler => (req, _res, next) => {
  Promise.resolve(fn(req as WhRequest)).then(() => next(), next);
};
const ok = (res: Response, data: any, status = 200, extra: object = {}) => res.status(status).json({ status: "success", data, ...extra });
const qs = (v: any) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const dup = (e: any, what: string) => { if (e?.code === "P2002") throw new AppError(`${what} already exists`, 409); throw e; };

// ── route / consignment-note CRUD ────────────────────────────────────────────
export const routes = crud("warehouseRoute", ["name", "origin", "destination", "mode", "transitDays", "consignmentNote", "isActive"], ["name"], { name: "asc" });
export const checkRoute = check((req) => {
  const b = req.body ?? {};
  if (b.mode !== undefined && !["SEA", "AIR", "ROAD", "RAIL"].includes(b.mode)) throw new AppError("Mode must be sea, air, road or rail", 400);
  if (b.transitDays !== undefined && b.transitDays !== null && b.transitDays !== "") {
    const n = Number(b.transitDays);
    if (!Number.isInteger(n) || n < 0) throw new AppError("Transit days must be a whole number", 400);
    b.transitDays = n;
  } else if (b.transitDays === "") b.transitDays = null;
  if (typeof b.name === "string") b.name = b.name.trim();
  if (typeof b.consignmentNote === "string") b.consignmentNote = b.consignmentNote.trim().slice(0, 2000) || null;
});

// ── outlets (who invoices go to) ─────────────────────────────────────────────
export const outlets = crud("warehouseOutlet", ["name", "type", "contact", "phone", "email", "address", "isActive"], ["name"], { name: "asc" });
export const checkOutlet = check((req) => {
  const b = req.body ?? {};
  if (b.type !== undefined && !["SUPERMARKET", "RESTAURANT", "OTHER"].includes(b.type)) throw new AppError("Type must be supermarket, restaurant or other", 400);
  if (b.email && !/^\S+@\S+\.\S+$/.test(String(b.email))) throw new AppError("That email address does not look right", 400);
  if (typeof b.name === "string") b.name = b.name.trim();
});

// ── suppliers: the currency must have a rate in the Exchange rates module ────
export const checkSupplier = check(async (req) => {
  const b = req.body ?? {};
  if (b.currency === undefined || b.currency === null || b.currency === "") { if (b.currency === "") b.currency = "NGN"; return; }
  const cur = String(b.currency).trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(cur)) throw new AppError("Currency must be a 3-letter code", 400);
  b.currency = cur;
  const rate = await ensureRate(cur);
  if (!rate) throw new AppError(`There is no exchange rate for ${cur} yet. Add it under Exchange rates first.`, 400);
});

// ── shelves & lines ──────────────────────────────────────────────────────────
export const listBins = h(async (req, res) => {
  const where: any = {}; if (req.query.locationId) where.locationId = String(req.query.locationId);
  const bins = (await prisma.warehouseBin.findMany({ where })) as any[];
  const batches = (await prisma.warehouseBatch.findMany({ where: { qty: { gt: 0 } } })) as any[];
  const use = new Map<string, { pieces: number; products: Set<string> }>();
  for (const b of batches) if (b.binId) { const u = use.get(b.binId) ?? { pieces: 0, products: new Set() }; u.pieces += b.qty; u.products.add(b.productId); use.set(b.binId, u); }
  const locs = (await prisma.warehouseLocation.findMany({})) as any[];
  const q = (qs(req.query.q) ?? "").toLowerCase();
  const rows = bins
    .map((b) => ({ ...b, locationName: locs.find((l) => l.id === b.locationId)?.name ?? "", pieces: use.get(b.id)?.pieces ?? 0, products: use.get(b.id)?.products.size ?? 0 }))
    .filter((b) => !q || `${b.code} ${b.locationName} ${b.note ?? ""}`.toLowerCase().includes(q))
    .sort((a, b) => a.locationName.localeCompare(b.locationName) || a.shelf.localeCompare(b.shelf, undefined, { numeric: true }) || a.line.localeCompare(b.line, undefined, { numeric: true }));
  ok(res, rows);
});
export const createBins = h(async (req, res) => {
  const b = req.body ?? {};
  const loc = await prisma.warehouseLocation.findUnique({ where: { id: String(b.locationId ?? "") } });
  if (!loc || loc.isActive === false) throw new AppError("Choose a location", 400);
  let planned: { shelf: string; line: string; code: string }[];
  try { planned = expandShelf(b.shelf, Array.isArray(b.lines) ? b.lines : Number(b.lines)); } catch (e: any) { throw new AppError(e.message, 400); }
  const existing = (await prisma.warehouseBin.findMany({ where: { locationId: loc.id } })) as any[];
  const have = new Set(existing.map((x) => x.code));
  const fresh = planned.filter((p) => !have.has(p.code));
  const created: any[] = [];
  for (const p of fresh) {
    try { created.push(await prisma.warehouseBin.create({ data: { locationId: loc.id, ...p, note: b.note || null } })); } catch (e: any) { if (e?.code !== "P2002") throw e; }
  }
  ok(res, created, 201, { skipped: planned.length - created.length });
});
export const updateBin = h(async (req, res) => {
  const cur = await prisma.warehouseBin.findUnique({ where: { id: String(req.params.id) } });
  if (!cur) throw new NotFoundError("Shelf/line not found");
  ok(res, await prisma.warehouseBin.update({ where: { id: cur.id }, data: { note: req.body?.note ? String(req.body.note).slice(0, 200) : null } }));
});
/** A shelf/line can only be deleted while nothing is stored on it. */
export const deleteBin = h(async (req, res) => {
  const bin = await prisma.warehouseBin.findUnique({ where: { id: String(req.params.id) } });
  if (!bin) throw new NotFoundError("Shelf/line not found");
  const batches = (await prisma.warehouseBatch.findMany({ where: { binId: bin.id } })) as any[];
  if (!binIsEmpty(batches, bin.id)) {
    const pieces = batches.reduce((s, b) => s + Math.max(0, b.qty), 0);
    throw new AppError(`${binCode(bin.shelf, bin.line)} still holds ${pieces} piece(s). Move the stock to another shelf first.`, 409);
  }
  await prisma.warehouseBin.delete({ where: { id: bin.id } });
  ok(res, null);
});
export { cleanBinPart };

// ── product catalogue (same Product model as the store; no price/stock here) ─
export const catalogList = h(async (req, res) => {
  const q = qs(req.query.q);
  const where: any = {};
  if (q) where.OR = [{ name: { contains: q, mode: "insensitive" } }, { sku: { contains: q, mode: "insensitive" } }, { barcode: { contains: q } }];
  if (req.query.categoryId) where.categoryId = String(req.query.categoryId);
  if (req.query.status) where.status = String(req.query.status);
  const take = Math.min(100, Math.max(1, Number(req.query.limit) || 30));
  const page = Math.max(1, Number(req.query.page) || 1);
  const [rows, total] = await Promise.all([
    prisma.warehouseProduct.findMany({ where, orderBy: { name: "asc" }, skip: (page - 1) * take, take }),
    prisma.warehouseProduct.count({ where }),
  ]);
  const batches = rows.length ? ((await prisma.warehouseBatch.findMany({ where: { productId: { in: (rows as any[]).map((r) => r.id) }, qty: { gt: 0 } } })) as any[]) : [];
  const onHand = new Map<string, number>();
  for (const b of batches) onHand.set(b.productId, (onHand.get(b.productId) ?? 0) + b.qty);
  ok(res, (rows as any[]).map((p) => ({
    id: p.id, name: p.name, sku: p.sku, barcode: p.barcode, categoryId: p.categoryId, brandId: p.brandId, status: p.status,
    unitsPerCarton: p.unitsPerCarton, packUnitName: p.packUnitName, warehouseStock: onHand.get(p.id) ?? 0, images: (p.images ?? []).slice(0, 1),
  })), 200, { meta: { total, page, pages: Math.max(1, Math.ceil(total / take)) } });
});
export const catalogGet = h(async (req, res) => {
  const p: any = await prisma.warehouseProduct.findUnique({ where: { id: String(req.params.id) } });
  if (!p) throw new NotFoundError("Product not found");
  ok(res, p);
});
/** Read-only list the STORE (and later the restaurant app) uses to pre-fill "Add product". Not stock, not prices. */
export const catalogSuggestions = h(async (req, res) => {
  const q = qs(req.query.q);
  const where: any = { status: "ACTIVE" };
  if (q) where.OR = [{ name: { contains: q, mode: "insensitive" } }, { barcode: { contains: q } }, { sku: { contains: q, mode: "insensitive" } }];
  if (req.query.categoryId) where.categoryId = String(req.query.categoryId);
  const rows = (await prisma.warehouseProduct.findMany({ where, orderBy: { name: "asc" }, take: Math.min(50, Math.max(1, Number(req.query.limit) || 20)) })) as any[];
  // mark the ones already used so the picker can say so (a link, never a stock feed)
  const used = rows.length ? new Set(((await prisma.product.findMany({ where: { warehouseProductId: { in: rows.map((r) => r.id) } }, select: { warehouseProductId: true } })) as any[]).map((x) => x.warehouseProductId)) : new Set();
  ok(res, rows.map((w) => ({ id: w.id, name: w.name, sku: w.sku, barcode: w.barcode, categoryId: w.categoryId, image: (w.images ?? [])[0] ?? null, alreadyInStore: used.has(w.id), prefill: suggestionFrom(w) })));
});
export const catalogCreate = h(async (req, res) => ok(res, await svc.submitAction("PRODUCT_SAVE", { input: req.body ?? {} }, actor(req)), 201));
export const catalogUpdate = h(async (req, res) => ok(res, await svc.submitAction("PRODUCT_SAVE", { productId: String(req.params.id), input: req.body ?? {} }, actor(req))));
export const catalogLookups = h(async (_req, res) => {
  const [categories, brands] = await Promise.all([
    prisma.category.findMany({ select: { id: true, name: true, parentId: true } as any, orderBy: { name: "asc" } }),
    prisma.brand.findMany({ select: { id: true, name: true }, orderBy: { name: "asc" } }),
  ]);
  ok(res, { categories, brands });
});
export const catalogImage = h(async (req, res) => {
  const file = (req as any).file as Express.Multer.File | undefined;
  if (!file) throw new AppError("No file provided", 400);
  if (!/^image\/(jpe?g|png|webp)$/i.test(file.mimetype)) throw new AppError("Upload a JPG, PNG or WebP image", 400);
  if (!process.env.CLOUDINARY_CLOUD_NAME) throw new AppError("Image storage is not configured yet. Ask an admin to set the Cloudinary keys.", 503);
  const r = await cloudinary.uploader.upload(`data:${file.mimetype};base64,${Buffer.from(file.buffer).toString("base64")}`, { ...UPLOAD_OPTIONS, folder: "nigittriple/products" });
  ok(res, { url: r.secure_url });
});

// ── pricing rules (admin) ────────────────────────────────────────────────────
export const pricingRules = crud("pricingRule", ["name", "method", "value", "roundTo", "categoryId", "channel", "outletId", "outletName", "isDefault", "isActive", "note"], ["name"], { name: "asc" });
export const checkRule = check(async (req) => {
  const b = req.body ?? {};
  const merged = { name: b.name, method: b.method ?? "MARKUP_PERCENT", value: Number(b.value), roundTo: b.roundTo === undefined ? 10 : Number(b.roundTo) };
  if (req.method === "POST" || b.value !== undefined || b.method !== undefined || b.name !== undefined) {
    if (req.method === "PUT" && b.name === undefined) merged.name = "x";
    if (req.method === "PUT" && b.value === undefined) merged.value = 1;
    const err = validateRule(merged as any);
    if (err) throw new AppError(err, 400);
  }
  // "Applies to" is an outlet from Outlets & Customers. Its type decides the channel.
  if (req.method === "POST" && !b.outletId) throw new AppError("Choose the outlet this rule applies to", 400);
  if (b.outletId !== undefined) {
    const o: any = b.outletId ? await prisma.warehouseOutlet.findUnique({ where: { id: String(b.outletId) } }) : null;
    if (!o) throw new AppError("That outlet no longer exists", 400);
    b.outletName = o.name; b.channel = o.type;
  } else if (b.channel !== undefined && !["SUPERMARKET", "RESTAURANT", "OTHER"].includes(b.channel)) throw new AppError("Channel must be supermarket, restaurant or other", 400);
  for (const k of ["value", "roundTo"]) if (b[k] !== undefined) b[k] = Number(b[k]);
  if (b.categoryId === "") b.categoryId = null;
  b.createdBy = undefined;
  // One default per outlet (older rules with no outlet: one per channel).
  if (b.isDefault === true) {
    const where: any = b.outletId ? { outletId: b.outletId, isDefault: true } : { channel: b.channel ?? "SUPERMARKET", outletId: null, isDefault: true };
    await prisma.pricingRule.updateMany({ where, data: { isDefault: false } });
  }
});
export const listRulesWithMethods = h(async (_req, res) => ok(res, await prisma.pricingRule.findMany({ orderBy: { name: "asc" } }), 200, { methods: PRICE_METHODS }));

/** Who a price is for: an outlet (by id) or, for older callers, just a channel type. */
async function pricingTarget(body: any): Promise<{ channel: string; outletId?: string; outletName?: string; type: string }> {
  if (body?.outletId) {
    const o: any = await prisma.warehouseOutlet.findUnique({ where: { id: String(body.outletId) } });
    if (!o) throw new NotFoundError("Outlet not found");
    return { channel: outletChannel(o), outletId: o.id, outletName: o.name, type: o.type };
  }
  const t = ["SUPERMARKET", "RESTAURANT", "OTHER"].includes(body?.channel) ? body.channel : "SUPERMARKET";
  return { channel: t, type: t };
}
async function poPricingLines(poId: string, target: { type: string; outletId?: string }, overrides: Record<string, Override>) {
  const po: any = await prisma.purchaseOrder.findUnique({ where: { id: poId } });
  if (!po) throw new NotFoundError("Purchase order not found");
  if (!["APPROVED", "PARTIALLY_RECEIVED", "RECEIVED"].includes(po.status)) throw new AppError("Price a purchase order once it has been approved", 400);
  const landed = poLandedLines(po);
  const ids = po.items.map((i: any) => i.productId);
  const prods = (await prisma.warehouseProduct.findMany({ where: { id: { in: ids } }, select: { id: true, categoryId: true } })) as any[];
  const current = new Map<string, number>(((await prisma.warehouseProductPrice.findMany({ where: { productId: { in: ids }, channel: target.type === "SUPERMARKET" ? "SUPERMARKET" : (target as any).channel ?? target.type } })) as any[]).map((x) => [x.productId, x.price]));
  // A product may appear on several PO lines: price it once, at the pieces-weighted landed cost.
  const merged = new Map<string, { productId: string; sku: string; name: string; pieces: number; cost: number }>();
  po.items.forEach((i: any, idx: number) => {
    const pieces = i.unitQty * i.piecesPerUnit; const per = landed.lines[idx].landedPerPiece;
    const m = merged.get(i.productId) ?? { productId: i.productId, sku: i.sku, name: i.name, pieces: 0, cost: 0 };
    m.pieces += pieces; m.cost += pieces * per; merged.set(i.productId, m);
  });
  const items = [...merged.values()].map((m) => {
    const prod = prods.find((p) => p.id === m.productId);
    return { productId: m.productId, sku: m.sku, name: m.name, landedPerPiece: Math.round((m.cost / m.pieces) * 100) / 100, categoryId: prod?.categoryId ?? null, currentPrice: current.get(m.productId) ?? null };
  });
  const rules = ((await prisma.pricingRule.findMany({ where: { isActive: true } })) as any[]).filter((r) => ruleAppliesTo(r, target));
  return { po, items, rules, lines: buildProposalLines(items, rules, overrides) };
}
export const pricingPreview = h(async (req, res) => {
  const target = await pricingTarget(req.body);
  const { channel } = target;
  try {
    const r = await poPricingLines(String(req.params.id), target, req.body?.overrides ?? {});
    ok(res, { poNumber: r.po.poNumber, poCurrency: r.po.currency, poRate: r.po.exchangeRate, channel, outletId: target.outletId, outletName: target.outletName, lines: r.lines, rules: r.rules });
  } catch (e: any) {
    if (e instanceof AppError) throw e;
    // A missing rule / zero cost is shown beside the form, not as a crash.
    const rules = ((await prisma.pricingRule.findMany({ where: { isActive: true } })) as any[]).filter((r) => ruleAppliesTo(r, target));
    ok(res, { channel, outletId: target.outletId, outletName: target.outletName, lines: [], rules, error: e.message });
  }
});
export const createProposal = h(async (req, res) => {
  const target = await pricingTarget(req.body);
  const { channel } = target;
  let r: Awaited<ReturnType<typeof poPricingLines>>;
  try { r = await poPricingLines(String(req.params.id), target, req.body?.overrides ?? {}); }
  catch (e: any) { throw e instanceof AppError ? e : new AppError(e.message, 400); }
  await prisma.priceProposal.updateMany({ where: { poId: r.po.id, channel, status: "DRAFT" }, data: { status: "CANCELLED" } });
  const row = await prisma.priceProposal.create({
    data: { number: svc.newNumber("PRC"), poId: r.po.id, poNumber: r.po.poNumber, channel, outletId: target.outletId, outletName: target.outletName, status: "DRAFT", lines: r.lines as any, note: req.body?.note || null, createdBy: req.wh!.id, createdByName: req.wh!.name },
  });
  ok(res, row, 201);
});
export const listProposals = h(async (req, res) => {
  const where: any = {}; if (req.query.status) where.status = String(req.query.status); if (req.query.poId) where.poId = String(req.query.poId);
  ok(res, await prisma.priceProposal.findMany({ where, orderBy: { createdAt: "desc" }, take: 200 }));
});
export const getProposal = h(async (req, res) => {
  const p = await prisma.priceProposal.findUnique({ where: { id: String(req.params.id) } });
  if (!p) throw new NotFoundError("Price proposal not found");
  ok(res, p);
});
export const submitProposal = h(async (req, res) => ok(res, await svc.submitAction("PRICE_SYNC", { proposalId: String(req.params.id) }, actor(req))));
export const cancelProposal = h(async (req, res) => {
  const p = await prisma.priceProposal.findUnique({ where: { id: String(req.params.id) } });
  if (!p) throw new NotFoundError("Price proposal not found");
  if (!["DRAFT", "REJECTED"].includes(p.status)) throw new AppError("This proposal can no longer be cancelled", 400);
  await prisma.priceProposal.update({ where: { id: p.id }, data: { status: "CANCELLED" } });
  ok(res, null);
});

// ── import ───────────────────────────────────────────────────────────────────
const readAoa = (file: Express.Multer.File): unknown[][] => {
  try {
    const wb = XLSX.read(file.buffer, { type: "buffer", cellDates: true });
    const ws = wb.Sheets[wb.SheetNames[0]];
    if (!ws) throw new Error("empty");
    return XLSX.utils.sheet_to_json<unknown[]>(ws, { header: 1, raw: true, defval: null }) as unknown[][];
  } catch { throw new AppError("Could not read that file. Upload an .xlsx or .csv spreadsheet.", 400); }
};
const SOURCE_TYPES = ["FIRST_IMPORT", "ADDITIONAL", "CATALOG_SYNC"];

async function describeImport(imp: any) {
  const products = (await prisma.warehouseProduct.findMany({})) as any[];
  const ix = buildIndex(products);
  const taken = await takenSkusAndSlugs();
  const o: any = imp.options ?? {};
  if (imp.kind === "STOCK") {
    const rows: MatchedStockRow[] = (imp.rows as any[]).map((r) => ({ ...r, match: matchProduct(ix, { code: r.code, name: r.name }) }));
    const byId = new Map(products.map((p) => [p.id, p]));
    const sugg = suggestCategories(rows.map((r) => ({ group: r.group, categoryId: r.match && "productId" in r.match ? byId.get(r.match.productId)?.categoryId : null })));
    const groups = [...new Set(rows.map((r) => groupKey(r.group)))].sort().map((g) => {
      const s = sugg[g];
      return { group: g, rows: rows.filter((r) => groupKey(r.group) === g).length, suggestion: s ?? null, confident: !!s && s.share >= 0.6 && s.matched >= 2 };
    });
    const plan = planStockImport(rows, { selected: [], createMissing: true, usePriceForNew: false, categoryMap: {}, ...o }, taken, new Date());
    const kinds: Record<string, number> = {}; let ambiguous = 0, unmatched = 0;
    for (const r of rows) { const m: any = r.match; if (!m) unmatched++; else if ("ambiguous" in m) ambiguous++; else kinds[m.by] = (kinds[m.by] ?? 0) + 1; }
    return {
      rows: rows.map((r) => ({ ...r, matchedProductId: r.match && "productId" in r.match ? r.match.productId : null, matchBy: r.match && "by" in r.match ? r.match.by : null, ambiguous: r.match && "ambiguous" in r.match ? r.match.ambiguous : 0, match: undefined })),
      groups, plan: { totals: plan.totals, problems: plan.problems, skipped: plan.skipped.slice(0, 200) },
      stats: { total: rows.length, matched: Object.values(kinds).reduce((a, b) => a + b, 0), matchedBy: kinds, ambiguous, unmatched, nonStock: rows.filter((r) => r.flags.includes("NON_STOCK")).length, zeroQty: rows.filter((r) => r.flags.includes("ZERO_QTY")).length },
    };
  }
  const [cats, brands] = await Promise.all([prisma.category.findMany({ select: { id: true } }), prisma.brand.findMany({ select: { id: true } })]);
  const plan = planCatalogImport(imp.rows as CatalogRow[], ix, new Map(products.map((p) => [p.id, p])), {
    selected: [], mode: "FILL_BLANKS", usePriceForNew: false, ...o, validCategoryIds: new Set((cats as any[]).map((c) => c.id)), validBrandIds: new Set((brands as any[]).map((b) => b.id)),
  }, taken);
  return { rows: imp.rows, plan: { totals: plan.totals, creates: plan.creates.slice(0, 100).map((c: any) => ({ rowNo: c.rowNo, name: c.name, sku: c.sku })), updates: plan.updates.slice(0, 200), skipped: plan.skipped.slice(0, 200) }, stats: { total: (imp.rows as any[]).length, withErrors: (imp.rows as any[]).filter((r) => r.error).length } };
}

export const previewImport = h(async (req, res) => {
  const file = (req as any).file as Express.Multer.File | undefined;
  if (!file) throw new AppError("Choose a spreadsheet to import", 400);
  let parsed; try { parsed = parseSheet(readAoa(file)); } catch (e: any) { throw e instanceof AppError ? e : new AppError(e.message, 400); }
  const sourceType = SOURCE_TYPES.includes(String(req.body?.sourceType)) ? String(req.body.sourceType) : parsed.template === "WAREHOUSE_STOCK" ? "FIRST_IMPORT" : "CATALOG_SYNC";
  const kind = parsed.template === "WAREHOUSE_STOCK" ? "STOCK" : "PRODUCTS";
  const rows = kind === "STOCK" ? normalizeStockRows(parsed.rows) : normalizeProductRows(parsed.rows);
  // Starting choices: what is obviously real goods is ticked; groups the existing catalogue agrees on are pre-mapped.
  const base: any = { number: svc.newNumber("IMP"), kind, sourceType, template: parsed.template, fileName: file.originalname.slice(0, 200), status: "PREVIEW", rows: rows as any, reason: qs(req.body?.reason) ?? null, locationId: qs(req.body?.locationId) ?? null, createdBy: req.wh!.id, createdByName: req.wh!.name };
  let imp: any = await prisma.warehouseImport.create({ data: { ...base, options: {} } });
  const d0 = await describeImport(imp);
  let options: any;
  if (kind === "STOCK") {
    const products = (await prisma.warehouseProduct.findMany({ select: { id: true, name: true, sku: true, barcode: true, categoryId: true } })) as any[];
    const ix = buildIndex(products);
    const matched: MatchedStockRow[] = (rows as any[]).map((r) => ({ ...r, match: matchProduct(ix, { code: r.code, name: r.name }) }));
    options = {
      selected: defaultSelection(matched), createMissing: true, usePriceForNew: false,
      categoryMap: Object.fromEntries((d0 as any).groups.filter((g: any) => g.confident).map((g: any) => [g.group, g.suggestion.categoryId])), defaultCategoryId: null,
    };
  } else {
    options = { selected: (rows as CatalogRow[]).filter((r) => !r.error).map((r) => r.rowNo), mode: "FILL_BLANKS", usePriceForNew: false };
  }
  imp = await prisma.warehouseImport.update({ where: { id: imp.id }, data: { options } });
  ok(res, { id: imp.id, number: imp.number, kind, template: parsed.template, sourceType, ...(await describeImport(imp)), options }, 201);
});
export const listImports = h(async (_req, res) => {
  const rows = (await prisma.warehouseImport.findMany({ orderBy: { createdAt: "desc" }, take: 100 })) as any[];
  ok(res, rows.map(({ rows: _r, ...rest }) => rest));
});
export const getImport = h(async (req, res) => {
  const imp = await prisma.warehouseImport.findUnique({ where: { id: String(req.params.id) } });
  if (!imp) throw new NotFoundError("Import not found");
  const { rows: _r, ...head } = imp as any;
  ok(res, { ...head, ...(imp.status === "APPLIED" ? { rows: imp.rows } : await describeImport(imp)) });
});
export const updateImport = h(async (req, res) => {
  const imp: any = await prisma.warehouseImport.findUnique({ where: { id: String(req.params.id) } });
  if (!imp) throw new NotFoundError("Import not found");
  if (!["PREVIEW", "REJECTED"].includes(imp.status)) throw new AppError("This import can no longer be changed", 400);
  const b = req.body ?? {}; const data: any = {};
  if (b.reason !== undefined) data.reason = String(b.reason).trim().slice(0, 500);
  if (b.sourceType !== undefined) { if (!SOURCE_TYPES.includes(b.sourceType)) throw new AppError("Unknown source type", 400); data.sourceType = b.sourceType; }
  if (b.locationId !== undefined) {
    if (b.locationId) { const l = await prisma.warehouseLocation.findUnique({ where: { id: String(b.locationId) } }); if (!l) throw new AppError("Location not found", 400); data.locationId = l.id; data.locationName = l.name; }
    else { data.locationId = null; data.locationName = null; }
  }
  if (b.options !== undefined && typeof b.options === "object") {
    const o = b.options;
    data.options = {
      ...(imp.options ?? {}),
      ...(Array.isArray(o.selected) ? { selected: o.selected.map(Number).filter(Number.isFinite) } : {}),
      ...(o.createMissing !== undefined ? { createMissing: !!o.createMissing } : {}),
      ...(o.usePriceForNew !== undefined ? { usePriceForNew: !!o.usePriceForNew } : {}),
      ...(o.categoryMap && typeof o.categoryMap === "object" ? { categoryMap: o.categoryMap } : {}),
      ...(o.defaultCategoryId !== undefined ? { defaultCategoryId: o.defaultCategoryId || null } : {}),
      ...(o.mode !== undefined ? { mode: ["FILL_BLANKS", "OVERWRITE", "CREATE_ONLY"].includes(o.mode) ? o.mode : "FILL_BLANKS" } : {}),
    };
  }
  if (imp.status === "REJECTED") data.status = "PREVIEW";
  const saved = await prisma.warehouseImport.update({ where: { id: imp.id }, data });
  ok(res, { id: saved.id, ...(await describeImport(saved)), options: saved.options });
});
export const submitImport = h(async (req, res) => ok(res, await svc.submitAction("IMPORT", { importId: String(req.params.id) }, actor(req))));
export const deleteImport = h(async (req, res) => {
  const imp = await prisma.warehouseImport.findUnique({ where: { id: String(req.params.id) } });
  if (!imp) throw new NotFoundError("Import not found");
  if (!["PREVIEW", "REJECTED"].includes(imp.status)) throw new AppError("Only an import that has not been submitted can be discarded", 400);
  await prisma.warehouseImport.update({ where: { id: imp.id }, data: { status: "REJECTED", rows: [] as any } });
  ok(res, null);
});

// ── export ───────────────────────────────────────────────────────────────────
const send = (res: Response, buf: Buffer, name: string, format: string) => {
  res.setHeader("Content-Type", format === "csv" ? "text/csv; charset=utf-8" : "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.setHeader("Content-Disposition", `attachment; filename="${name}.${format}"`);
  res.send(buf);
};
const fmt = (req: WhRequest) => (req.query.format === "csv" ? "csv" : "xlsx");
const stamp = () => new Date().toISOString().slice(0, 10);
export const exportProducts = h(async (req, res) => {
  const where: any = {}; if (req.query.categoryId) where.categoryId = String(req.query.categoryId);
  const rows = (await prisma.warehouseProduct.findMany({ where, orderBy: { name: "asc" } })) as any[];
  const showMoney = req.wh!.policy.canViewPricing;
  send(res, toBuffer(PRODUCT_COLUMNS, rows.map((p) => productToRow(p, showMoney)), "Products", fmt(req) as any), `products-${stamp()}`, fmt(req));
});
const STOCK_COLS = ["SKU", "Product", "Batch", "Location", "Shelf / line", "Qty (pieces)", "Expiry", "Status"];
export const exportStock = h(async (req, res) => {
  const all = (await prisma.warehouseBatch.findMany({ where: { qty: { gt: 0 } } })) as any[];
  const rows = filterBatches(all, stockFilterFrom(req.query));
  const cost = req.wh!.policy.canSeeCosts;
  send(res, toBuffer(cost ? [...STOCK_COLS, "Cost per piece (NGN)"] : STOCK_COLS, stockToRows(rows, cost), "Stock on hand", fmt(req) as any), `stock-on-hand-${stamp()}`, fmt(req));
});
export const exportMovements = h(async (req, res) => {
  const all = (await prisma.warehouseMovement.findMany({ orderBy: { createdAt: "desc" }, take: 20000 })) as any[];
  const rows = filterMovements(all, { q: qs(req.query.q), location: qs(req.query.location), bin: qs(req.query.bin), from: qs(req.query.from), to: qs(req.query.to), ...(req.query.type ? { type: String(req.query.type) } : {}) });
  const cols = ["Date", "No", "Type", "SKU", "Product", "Batch", "From", "From shelf", "To", "To shelf", "Qty", "By", "Note"];
  send(res, toBuffer(cols, movementsToRows(rows), "Movements", fmt(req) as any), `stock-movements-${stamp()}`, fmt(req));
});
export const importTemplate = h(async (req, res) => {
  const kind = String(req.params.kind);
  if (kind === "stock") send(res, toBuffer(["Itemcode", "Description", "Qty", "SellingPrice", "Group", "Cost", "Batch", "Expiry", "Shelf", "Line"], [], "Opening stock", fmt(req) as any), "opening-stock-template", fmt(req));
  else if (kind === "products") send(res, toBuffer(PRODUCT_COLUMNS, [], "Products", fmt(req) as any), "products-template", fmt(req));
  else throw new NotFoundError("Unknown template");
});

// ── customer stock requests (from the storefront "request more stock" button) ─
export const customerRequests = h(async (req, res) => {
  const where: any = {}; if (req.query.status) where.status = String(req.query.status);
  const rows = (await prisma.productRequest.findMany({ where, orderBy: { createdAt: "desc" }, take: 200 })) as any[];
  const ids = [...new Set(rows.map((r) => r.productId).filter(Boolean))] as string[];
  const [prods, batches] = await Promise.all([
    ids.length ? prisma.product.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, sku: true, stockQuantity: true, warehouseProductId: true } }) : [],
    Promise.resolve(null),
  ]);
  // Requests are about STORE products; the warehouse figure is shown only when that product was created from a warehouse one.
  const linked = (prods as any[]).map((x) => x.warehouseProductId).filter(Boolean) as string[];
  const heldBatches = linked.length ? ((await prisma.warehouseBatch.findMany({ where: { productId: { in: linked }, qty: { gt: 0 } } })) as any[]) : [];
  const held = new Map<string, number>(); for (const b of heldBatches) held.set(b.productId, (held.get(b.productId) ?? 0) + b.qty);
  const wh = new Map<string, number>(); for (const x of prods as any[]) if (x.warehouseProductId) wh.set(x.id, held.get(x.warehouseProductId) ?? 0);
  void batches;
  ok(res, rows.map((r) => {
    const p = (prods as any[]).find((x) => x.id === r.productId);
    return { ...r, productName: p?.name ?? r.productName ?? null, sku: p?.sku ?? null, storeStock: p?.stockQuantity ?? null, warehouseStock: r.productId ? wh.get(r.productId) ?? 0 : null };
  }));
});

// ── last page memory ─────────────────────────────────────────────────────────
const LAST = "warehouse-last-page";
export const getLastPage = h(async (req, res) => {
  const d = await prisma.userDraftState.findUnique({ where: { userId_key: { userId: req.wh!.id, key: LAST } } });
  ok(res, { path: d?.path ?? null });
});
export const putLastPage = h(async (req, res) => {
  const path = typeof req.body?.path === "string" ? req.body.path : "";
  if (!/^\/[A-Za-z0-9/_\-?=&.%]*$/.test(path) || path.length > 300 || path.startsWith("//") || path.startsWith("/login")) return ok(res, null);
  await prisma.userDraftState.upsert({
    where: { userId_key: { userId: req.wh!.id, key: LAST } },
    create: { userId: req.wh!.id, key: LAST, path, payload: {} }, update: { path },
  });
  ok(res, null);
});

export { num, str, stripBatch, dup };
export type { Mw };
