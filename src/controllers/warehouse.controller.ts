// backend/src/controllers/warehouse.controller.ts
import { Response, NextFunction, RequestHandler } from "express";
import prisma from "../config/database";
import { AppError, NotFoundError } from "../utils/appError";
import { WhRequest } from "../middlewares/warehouseAccess";
import * as svc from "../services/warehouse.service";
import { computeLandedCost, AllocMethod } from "../lib/landedCost";
import { filterBatches, sortBatches, paginate, summarizeByProduct, filterMovements, StockFilter, StockSort } from "../lib/stockSearch";
import { poLandedLines, poOrderedPieces } from "../lib/warehouseEngine";
import { fetchExternalRate, pickDefaultRate } from "../lib/exchangeRates";
import { cleanSymbol, currencyInfo } from "../lib/currencies";
import { validateUploadRequest, buildObjectKey, UPLOAD_KINDS } from "../lib/uploadRules";
import { r2Configured, presignUpload, presignDownload } from "../lib/r2";
import { canApproveAction } from "../lib/warehousePolicy";
import { deletableKinds } from "../lib/deleteRules";
import { shelvingOn } from "../lib/shelving";
import { buildDashboard } from "../lib/warehouseDashboard";
import { ADJUSTMENT_TYPES } from "../lib/ledger";
import { alertConfig } from "../lib/lossAlerts";
import { mayUse } from "../lib/locationAccess";
import { assertInvoiceEditable } from "../lib/transfers";

type H = (req: WhRequest, res: Response) => Promise<any>;
export const h = (fn: H): RequestHandler => (req, res, next) => { fn(req as WhRequest, res).catch(next); };
export const actor = (req: WhRequest) => ({ id: req.wh!.id, name: req.wh!.name, role: req.wh!.role });
export const num = (v: any, label: string, { min = 0, allowZero = true } = {}) => {
  const n = Number(v);
  if (!Number.isFinite(n) || n < min || (!allowZero && n === 0)) throw new AppError(`${label} is invalid`, 400);
  return n;
};
export const str = (v: any, label: string) => {
  const s = typeof v === "string" ? v.trim() : "";
  if (!s) throw new AppError(`${label} is required`, 400);
  return s;
};
const pick = <T extends object>(src: any, keys: (keyof T)[]) => Object.fromEntries(keys.filter((k) => src?.[k] !== undefined).map((k) => [k, src[k]])) as Partial<T>;

// Hide money from roles that may not see it (STAFF / WAREHOUSE).
export const stripBatch = (b: any, ok: boolean) => { if (ok) return b; const { costNgn, ...rest } = b; return rest; };
const stripPo = (po: any, ok: boolean) => {
  if (ok) return po;
  return { ...po, exchangeRate: undefined, surcharges: (po.surcharges ?? []).map((s: any) => ({ name: s.name, category: s.category, method: s.method })), items: po.items.map(({ unitCost, ...r }: any) => r) };
};

// ── me ───────────────────────────────────────────────────────────────────────
export const me = h(async (req, res) => {
  // deletableKinds: which set-up records this person may delete (admins and managers at once, others by request).
  res.json({ status: "success", data: { id: req.wh!.id, name: req.wh!.name, role: req.wh!.role, policy: req.wh!.policy, deletableKinds: deletableKinds(req.wh!.role, req.wh!.policy) } });
});

// ── settings ─────────────────────────────────────────────────────────────────
const settingsOut = (s: any) => ({ ...s, useShelves: shelvingOn(s) });
export const getSettings = h(async (_req, res) => { res.json({ status: "success", data: settingsOut(await svc.getSettings()) }); });
export const updateSettings = h(async (req, res) => {
  const cur = await svc.getSettings();
  const b = req.body ?? {};
  const data: any = {};
  if (b.exchangeRateMode !== undefined) { if (!["MANUAL", "API"].includes(b.exchangeRateMode)) throw new AppError("Invalid rate mode", 400); data.exchangeRateMode = b.exchangeRateMode; }
  if (b.exchangeRateApiUrl !== undefined) {
    const u = String(b.exchangeRateApiUrl || "").trim();
    if (u && !/^https:\/\/.+\{BASE\}/i.test(u)) throw new AppError("API URL must be https and contain {BASE}", 400);
    data.exchangeRateApiUrl = u || null;
  }
  if (b.requiredUploads !== undefined) {
    if (!Array.isArray(b.requiredUploads) || b.requiredUploads.some((k: any) => !(UPLOAD_KINDS as readonly string[]).includes(k))) throw new AppError("Unknown upload kind", 400);
    data.requiredUploads = [...new Set(b.requiredUploads)];
  }
  if (b.expiryAlertDays !== undefined) data.expiryAlertDays = Math.round(num(b.expiryAlertDays, "Expiry alert days", { min: 1 }));
  if (b.defaultMarkupPct !== undefined) data.defaultMarkupPct = num(b.defaultMarkupPct, "Default markup");
  if (b.invoicePrefix !== undefined) data.invoicePrefix = str(b.invoicePrefix, "Invoice prefix").toUpperCase().slice(0, 8);
  if (b.useShelves !== undefined) { if (typeof b.useShelves !== "boolean") throw new AppError("Shelving must be on or off", 400); data.useShelves = b.useShelves; }
  if (b.requireVerification !== undefined) { if (typeof b.requireVerification !== "boolean") throw new AppError("Verification must be on or off", 400); data.requireVerification = b.requireVerification; }
  if (b.locationAccess !== undefined) { if (typeof b.locationAccess !== "boolean") throw new AppError("Location access must be on or off", 400); data.locationAccess = b.locationAccess; }
  if (b.evidenceRequired !== undefined) {
    if (!Array.isArray(b.evidenceRequired) || b.evidenceRequired.some((k: any) => !(ADJUSTMENT_TYPES as readonly string[]).includes(k))) throw new AppError("Unknown adjustment category", 400);
    data.evidenceRequired = [...new Set(b.evidenceRequired)];
  }
  if (b.highValueWriteoffNgn !== undefined) data.highValueWriteoffNgn = b.highValueWriteoffNgn === null ? null : num(b.highValueWriteoffNgn, "High-value limit", { min: 1 });
  if (b.alertConfig !== undefined) { if (typeof b.alertConfig !== "object" || b.alertConfig === null) throw new AppError("Alert settings are invalid", 400); data.alertConfig = alertConfig(b.alertConfig); }
  data.updatedBy = req.wh!.id;
  res.json({ status: "success", data: settingsOut(await prisma.warehouseSetting.update({ where: { id: cur.id }, data })) });
});

// ── exchange rates ───────────────────────────────────────────────────────────
export const listRates = h(async (_req, res) => {
  const rows = await prisma.exchangeRate.findMany({ orderBy: { effectiveAt: "desc" }, take: 300 });
  res.json({ status: "success", data: rows });
});
async function setDefault(id: string, currency: string) {
  await prisma.exchangeRate.updateMany({ where: { currency, isDefault: true }, data: { isDefault: false } });
  await prisma.exchangeRate.update({ where: { id }, data: { isDefault: true } });
}
/** The sign and name already on file for a currency (newest first), else the common-currency list. */
async function currencyMeta(currency: string) {
  const rows = ((await prisma.exchangeRate.findMany({ where: { currency }, orderBy: { effectiveAt: "desc" } })) as any[]);
  const info = currencyInfo(currency);
  return { symbol: rows.find((r) => r.symbol)?.symbol ?? info?.symbol ?? null, currencyName: rows.find((r) => r.currencyName)?.currencyName ?? info?.name ?? null };
}
export const createRate = h(async (req, res) => {
  const currency = str(req.body.currency, "Currency").toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) throw new AppError("Currency must be a 3-letter code", 400);
  const sym = cleanSymbol(req.body.symbol);
  if (sym.error) throw new AppError(sym.error, 400);
  const meta = await currencyMeta(currency);
  const row = await prisma.exchangeRate.create({
    data: {
      currency, rateNgn: num(req.body.rateNgn, "Rate", { min: 0, allowZero: false }), source: "MANUAL", note: req.body.note || null, setBy: req.wh!.id, setByName: req.wh!.name,
      symbol: sym.value ?? meta.symbol, currencyName: String(req.body.currencyName || "").trim() || meta.currencyName,
    },
  });
  // A sign typed on a new rate also becomes the sign of the currency's older entries, so the list stays consistent.
  if (sym.value) await prisma.exchangeRate.updateMany({ where: { currency }, data: { symbol: sym.value } });
  if (req.body.isDefault !== false) await setDefault(row.id, currency);
  res.status(201).json({ status: "success", data: row });
});
export const makeRateDefault = h(async (req, res) => {
  const r = await prisma.exchangeRate.findUnique({ where: { id: String(req.params.id) } });
  if (!r) throw new NotFoundError("Rate not found");
  await setDefault(r.id, r.currency);
  res.json({ status: "success" });
});
export const deleteRate = h(async (req, res) => { await prisma.exchangeRate.delete({ where: { id: String(req.params.id) } }); res.json({ status: "success" }); });
export const refreshRate = h(async (req, res) => {
  const currency = str(req.body.currency, "Currency").toUpperCase();
  const s = await svc.getSettings();
  if (s.exchangeRateMode !== "API") throw new AppError("Switch exchange rates to API mode in settings first", 400);
  let rate: number;
  try { rate = await fetchExternalRate(currency, s.baseCurrency, { urlTemplate: s.exchangeRateApiUrl || undefined }); }
  catch (e: any) { throw new AppError(e.message || "Could not fetch the rate", 502); }
  const row = await prisma.exchangeRate.create({ data: { currency, rateNgn: Math.round(rate * 10000) / 10000, source: "API", setBy: req.wh!.id, setByName: req.wh!.name, note: "Fetched from external API", ...(await currencyMeta(currency)) } });
  await setDefault(row.id, currency);
  res.json({ status: "success", data: row });
});
export const defaultRate = async (currency: string) => {
  const s = await svc.getSettings();
  const rows = await prisma.exchangeRate.findMany({ where: { currency: currency.toUpperCase() } });
  return pickDefaultRate(rows as any, currency, s.baseCurrency);
};
/** The rate a new document should use for a currency, and the row it came from (null for the base currency). */
export const currentRate = async (currency: string) => {
  const s = await svc.getSettings();
  const cur = currency.toUpperCase();
  const rows = await prisma.exchangeRate.findMany({ where: { currency: cur } });
  const rate = pickDefaultRate(rows as any, cur, s.baseCurrency);
  if (rate == null) return null;
  const row = (rows as any[]).find((r) => r.rateNgn === rate && r.isDefault) ?? (rows as any[]).find((r) => r.rateNgn === rate);
  return { currency: cur, rateNgn: rate, id: row?.id ?? null, effectiveAt: row?.effectiveAt ?? null, source: row?.source ?? null };
};
/**
 * The rate a document in `currency` should use. When the currency has none yet and the module is in API
 * mode, the live rate is fetched and saved as that currency's default so the PO can proceed; in manual
 * mode (or if the lookup fails) the caller gets null and shows "add a rate".
 */
export const ensureRate = async (currency: string) => {
  const have = await currentRate(currency);
  if (have) return have;
  const s = await svc.getSettings();
  if (s.exchangeRateMode !== "API") return null;
  const cur = currency.toUpperCase();
  let rate: number;
  try { rate = await fetchExternalRate(cur, s.baseCurrency, { urlTemplate: s.exchangeRateApiUrl || undefined }); } catch { return null; }
  const row: any = await prisma.exchangeRate.create({ data: { currency: cur, rateNgn: Math.round(rate * 10000) / 10000, source: "API", isDefault: true, note: "Fetched when a purchase order was created", ...(await currencyMeta(cur)) } });
  return { currency: cur, rateNgn: row.rateNgn, id: row.id, effectiveAt: row.effectiveAt ?? null, source: "API" };
};
export const getCurrentRate = h(async (req, res) => {
  const currency = str(String(req.query.currency ?? ""), "Currency").toUpperCase();
  const r = await currentRate(currency);
  if (!r) throw new AppError(`No exchange rate for ${currency}. Add one under Exchange rates.`, 404);
  res.json({ status: "success", data: r });
});

// ── generic master-data CRUD (units, locations, suppliers, surcharge rules) ──
export const crud = (model: "unitType" | "warehouseLocation" | "supplier" | "surchargeRule" | "warehouseRoute" | "warehouseOutlet" | "pricingRule", fields: string[], required: string[], order: any) => ({
  list: h(async (_req, res) => { res.json({ status: "success", data: await (prisma as any)[model].findMany({ orderBy: order }) }); }),
  create: h(async (req, res) => {
    for (const f of required) str(String(req.body?.[f] ?? ""), f);
    const data = pick<any>(req.body, fields as any);
    if (data.code) data.code = String(data.code).toUpperCase();
    try { res.status(201).json({ status: "success", data: await (prisma as any)[model].create({ data }) }); }
    catch (e: any) { if (e?.code === "P2002") throw new AppError("That name/code already exists", 409); throw e; }
  }),
  update: h(async (req, res) => {
    const data = pick<any>(req.body, fields as any);
    if (data.code) data.code = String(data.code).toUpperCase();
    try { res.json({ status: "success", data: await (prisma as any)[model].update({ where: { id: String(req.params.id) }, data }) }); }
    catch (e: any) { if (e?.code === "P2002") throw new AppError("That name/code already exists", 409); if (e?.code === "P2025") throw new NotFoundError("Not found"); throw e; }
  }),
  // Never hard-delete: documents reference these by id/name. Deactivate instead.
  remove: h(async (req, res) => { await (prisma as any)[model].update({ where: { id: String(req.params.id) }, data: { isActive: false } }); res.json({ status: "success" }); }),
});
export const units = crud("unitType", ["name", "code", "piecesPer", "isActive", "sortOrder"], ["name", "code"], { sortOrder: "asc" });
export const locations = crud("warehouseLocation", ["code", "name", "kind", "address", "capacity", "siteLead", "condition", "isActive"], ["code", "name"], { code: "asc" });
export const suppliers = crud("supplier", ["name", "country", "currency", "contact", "email", "phone", "address", "isActive"], ["name"], { name: "asc" });
export const surchargeRules = crud("surchargeRule", ["name", "category", "method", "defaultAmount", "currency", "requiresDocument", "description", "isActive"], ["name"], { name: "asc" });

// ── uploads (R2) ─────────────────────────────────────────────────────────────
export const presign = h(async (req, res) => {
  if (!r2Configured()) throw new AppError("File storage is not configured yet. Ask an admin to set the R2 keys.", 503);
  const { kind, fileName, contentType, size } = req.body ?? {};
  const err = validateUploadRequest({ kind, fileName, contentType, size: Number(size) });
  if (err) throw new AppError(err, 400);
  const id = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const key = buildObjectKey(kind, fileName, id);
  const att = await prisma.attachment.create({ data: { kind, key, fileName, contentType, size: Number(size), uploadedBy: req.wh!.id } });
  res.status(201).json({ status: "success", data: { id: att.id, uploadUrl: await presignUpload(key, contentType, Number(size)), headers: { "Content-Type": contentType } } });
});
export const confirmUpload = h(async (req, res) => {
  const a = await prisma.attachment.findUnique({ where: { id: String(req.params.id) } });
  if (!a || a.uploadedBy !== req.wh!.id) throw new NotFoundError("Upload not found");
  res.json({ status: "success", data: await prisma.attachment.update({ where: { id: a.id }, data: { confirmed: true } }) });
});
export const uploadUrl = h(async (req, res) => {
  const a = await prisma.attachment.findUnique({ where: { id: String(req.params.id) } });
  if (!a || !a.confirmed) throw new NotFoundError("File not found");
  res.json({ status: "success", data: { fileName: a.fileName, url: await presignDownload(a.key, a.fileName) } });
});
export const listUploads = h(async (req, res) => {
  const ids = String(req.query.ids || "").split(",").filter(Boolean);
  const rows = ids.length ? await prisma.attachment.findMany({ where: { id: { in: ids } } }) : [];
  res.json({ status: "success", data: rows.map((a: any) => ({ id: a.id, kind: a.kind, fileName: a.fileName, size: a.size, confirmed: a.confirmed })) });
});

// ── product lookup ───────────────────────────────────────────────────────────
export const searchProducts = h(async (req, res) => {
  const q = String(req.query.q || "").trim();
  const found = (await prisma.warehouseProduct.findMany({
    where: q ? { OR: [{ name: { contains: q, mode: "insensitive" } }, { sku: { contains: q, mode: "insensitive" } }, { barcode: { contains: q } }] } : {},
    select: { id: true, name: true, sku: true, unitsPerCarton: true, packUnitName: true },
    take: 20, orderBy: { name: "asc" },
  })) as any[];
  // price = what the warehouse has set for the supermarket (0 until a price proposal is approved)
  const priced = new Map<string, number>();
  if (found.length) for (const x of (await prisma.warehouseProductPrice.findMany({ where: { productId: { in: found.map((f) => f.id) }, channel: "SUPERMARKET" } })) as any[]) priced.set(x.productId, x.price);
  const held = new Map<string, number>();
  if (found.length) for (const b of (await prisma.warehouseBatch.findMany({ where: { productId: { in: found.map((x) => x.id) }, qty: { gt: 0 } } })) as any[]) held.set(b.productId, (held.get(b.productId) ?? 0) + b.qty);
  res.json({ status: "success", data: found.map((x) => ({ ...x, price: priced.get(x.id) ?? 0, warehouseStock: held.get(x.id) ?? 0 })) });
});

// ── purchase orders ──────────────────────────────────────────────────────────
const cleanItems = (items: any, withCosts = true) => {
  if (!Array.isArray(items) || !items.length) throw new AppError("Add at least one item", 400);
  return items.map((i: any, n: number) => ({
    productId: str(i.productId, `Item ${n + 1} product`), sku: str(i.sku, "SKU"), name: str(i.name, "Name"),
    unitTypeId: i.unitTypeId || null, unitName: String(i.unitName || "Pcs"),
    piecesPerUnit: num(i.piecesPerUnit ?? 1, "Pieces per unit", { min: 0, allowZero: false }),
    unitQty: num(i.unitQty, `Item ${n + 1} quantity`, { min: 0, allowZero: false }),
    unitCost: withCosts ? num(i.unitCost, `Item ${n + 1} cost`) : 0,
    weightKg: i.weightKg != null && i.weightKg !== "" ? num(i.weightKg, "Weight") : null,
    volumeCbm: i.volumeCbm != null && i.volumeCbm !== "" ? num(i.volumeCbm, "Volume") : null,
    receivedPieces: 0,
  }));
};
const cleanSurcharges = (list: any, rate: number, poCurrency: string) =>
  (Array.isArray(list) ? list : []).map((s: any) => {
    const currency = String(s.currency || "NGN").toUpperCase();
    const amount = num(s.amount, `${s.name || "Surcharge"} amount`);
    const method = ["WEIGHT", "VALUE", "VOLUME", "PER_UNIT", "PER_PACK", "EQUAL"].includes(s.method) ? s.method : "VALUE";
    // amount in NGN: NGN as-is, the PO's own currency at the PO rate; anything else needs an explicit NGN figure.
    const amountNgn = currency === "NGN" ? amount : currency === poCurrency ? Math.round(amount * rate * 100) / 100 : num(s.amountNgn, `${s.name} amount in NGN`);
    return { ruleId: s.ruleId || null, name: str(s.name, "Surcharge name"), category: s.category || "OTHER", method, amount, currency, amountNgn, attachmentIds: Array.isArray(s.attachmentIds) ? s.attachmentIds : [] };
  });

async function poBody(req: WhRequest, existing?: any) {
  const b = req.body ?? {};
  // Roles that can't see money never send it, and must never erase it: money fields
  // (currency, rate, surcharges, per-item cost) are carried over from the saved PO.
  const withCosts = req.wh!.policy.canSeeCosts;
  let destName: string | null = null;
  if (b.destinationId) { const l = await prisma.warehouseLocation.findUnique({ where: { id: b.destinationId } }); if (!l) throw new AppError("Destination not found", 400); destName = l.name; }
  let supplierName = String(b.supplierName || "").trim();
  let supplier: any = null;
  if (b.supplierId) { supplier = await prisma.supplier.findUnique({ where: { id: b.supplierId } }); if (!supplier) throw new AppError("Supplier not found", 400); supplierName = supplier.name; }
  if (!supplierName) throw new AppError("Supplier is required", 400);
  // The creator picks the PO currency (the supplier's currency is only the starting suggestion). The rate
  // always comes from the Exchange rates module (a typed-in rate is ignored); a specific rate row may be
  // picked with `rateId`. Roles that can't see costs keep the saved PO's currency.
  const currency = String(existing && !withCosts ? existing.currency : b.currency || existing?.currency || supplier?.currency || "NGN").trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) throw new AppError("Currency must be a 3-letter code", 400);
  let rate: number; let rateId: string | null = null;
  if (!withCosts) { rate = Number(existing?.exchangeRate ?? (await defaultRate(currency)) ?? 1); rateId = existing?.rateId ?? null; }
  else if (b.rateId) {
    const row = await prisma.exchangeRate.findUnique({ where: { id: String(b.rateId) } });
    if (!row || row.currency.toUpperCase() !== currency) throw new AppError(`That rate is not a ${currency} rate`, 400);
    rate = row.rateNgn; rateId = row.id;
  } else {
    const cur = await ensureRate(currency);
    if (!cur) throw new AppError(`No exchange rate for ${currency}. Add one under Exchange rates.`, 400);
    rate = cur.rateNgn; rateId = cur.id;
  }
  let originNote: string | null = b.originNote || null; let routeId: string | null = null;
  if (b.routeId) {
    const route = await prisma.warehouseRoute.findUnique({ where: { id: String(b.routeId) } });
    if (!route) throw new AppError("Route not found", 400);
    routeId = route.id; originNote = route.name;
  }
  return {
    supplierId: b.supplierId || null, supplierName, currency, exchangeRate: rate, rateId, routeId,
    destinationId: b.destinationId || null, destinationName: destName, originNote,
    expectedDate: b.expectedDate ? new Date(b.expectedDate) : null, notes: b.notes || null,
    unitDisplay: b.unitDisplay === "GROUP" ? "GROUP" : "ITEM",
    items: withCosts ? cleanItems(b.items) : cleanItems(b.items, false).map((i) => ({ ...i, unitCost: existing?.items?.find((o: any) => o.productId === i.productId)?.unitCost ?? 0 })),
    surcharges: withCosts ? cleanSurcharges(b.surcharges, rate, currency) : (existing?.surcharges ?? []),
    attachmentIds: Array.isArray(b.attachmentIds) ? b.attachmentIds : [],
  };
}
const withLanded = (po: any, markup?: number) => ({
  ...po,
  landed: computeLandedCost({
    items: po.items.map((i: any, idx: number) => ({ key: String(idx), pieces: poOrderedPieces(i), unitCost: i.unitCost, piecesPerUnit: i.piecesPerUnit, weightKg: i.weightKg ?? undefined, volumeCbm: i.volumeCbm ?? undefined })),
    rate: po.exchangeRate,
    surcharges: po.surcharges.map((s: any) => ({ name: s.name, method: s.method as AllocMethod, amountNgn: s.amountNgn })),
    pricing: markup != null ? { markupPct: markup, roundTo: 10 } : undefined,
  }),
});

export const listPOs = h(async (req, res) => {
  const where: any = {}; if (req.query.status) where.status = String(req.query.status);
  const rows = await prisma.purchaseOrder.findMany({ where, orderBy: { createdAt: "desc" }, take: 200 });
  const ok = req.wh!.policy.canSeeCosts;
  res.json({ status: "success", data: rows.map((p: any) => ({ ...stripPo(p, ok), itemCount: p.items.length, pieces: p.items.reduce((s: number, i: any) => s + poOrderedPieces(i), 0) })) });
});
export const getPO = h(async (req, res) => {
  const po = await prisma.purchaseOrder.findUnique({ where: { id: String(req.params.id) } });
  if (!po) throw new NotFoundError("Purchase order not found");
  const s = await svc.getSettings();
  const ok = req.wh!.policy.canSeeCosts;
  res.json({ status: "success", data: ok ? withLanded(po, s.defaultMarkupPct) : stripPo(po, false) });
});
export const previewLanded = h(async (req, res) => {
  if (!req.wh!.policy.canSeeCosts) throw new AppError("You do not have permission to do that", 403);
  const body = await poBody(req); const s = await svc.getSettings();
  res.json({ status: "success", data: withLanded(body, Number(req.body.markupPct ?? s.defaultMarkupPct)).landed });
});
export const createPO = h(async (req, res) => {
  const body = await poBody(req);
  const s = await svc.getSettings();
  void s;
  const po = await prisma.purchaseOrder.create({ data: { ...body, poNumber: svc.newNumber("PO"), createdBy: req.wh!.id, createdByName: req.wh!.name } as any });
  res.status(201).json({ status: "success", data: po });
});
export const updatePO = h(async (req, res) => {
  const cur = await prisma.purchaseOrder.findUnique({ where: { id: String(req.params.id) } });
  if (!cur) throw new NotFoundError("Purchase order not found");
  if (cur.status !== "DRAFT") throw new AppError("Only draft purchase orders can be edited", 400);
  const body = await poBody(req, cur);
  res.json({ status: "success", data: await prisma.purchaseOrder.update({ where: { id: cur.id }, data: body as any }) });
});
export const cancelPO = h(async (req, res) => {
  const cur = await prisma.purchaseOrder.findUnique({ where: { id: String(req.params.id) } });
  if (!cur) throw new NotFoundError("Purchase order not found");
  if (["PARTIALLY_RECEIVED", "RECEIVED", "CANCELLED"].includes(cur.status)) throw new AppError("This order can no longer be cancelled", 400);
  await prisma.purchaseOrder.update({ where: { id: cur.id }, data: { status: "CANCELLED" } });
  res.json({ status: "success" });
});
export const submitPO = h(async (req, res) => { res.json({ status: "success", data: await svc.submitAction("PO_SUBMIT", { poId: String(req.params.id) }, actor(req)) }); });
export const receivePO = h(async (req, res) => {
  const { locationId, lines, attachmentIds } = req.body ?? {};
  res.json({ status: "success", data: await svc.submitAction("PO_RECEIVE", { poId: String(req.params.id), locationId, lines, attachmentIds }, actor(req)) });
});
// ── stock: batches, movements, transfers, adjustments ───────────────────────
const qn = (v: any) => (v !== undefined && v !== "" && Number.isFinite(Number(v)) ? Number(v) : undefined);
const qs = (v: any) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
export const stockFilterFrom = (q: any): StockFilter => ({
  q: qs(q.q), locationId: qs(q.locationId), shelf: qs(q.shelf), line: qs(q.line), binId: qs(q.binId), productId: qs(q.productId),
  unplaced: q.unplaced === "1" || q.unplaced === "true", status: qs(q.status),
  expiry: ["expired", "soon", "none", "any"].includes(q.expiry) ? q.expiry : undefined, soonDays: qn(q.soonDays),
  minQty: qn(q.minQty), maxQty: qn(q.maxQty),
});
/** Stock on hand. Filters: q, locationId, shelf, line, binId, unplaced, status, expiry, soonDays, minQty, maxQty, productId. Sort: name|expiry|qty|location|received. */
export const listBatches = h(async (req, res) => {
  const rows = await prisma.warehouseBatch.findMany({ where: { qty: { gt: 0 } }, take: 5000 });
  const ok = req.wh!.policy.canSeeCosts;
  const f = stockFilterFrom(req.query);
  if (!f.status) f.status = undefined;
  const allowed = await svc.allowedFor({ id: req.wh!.id, role: req.wh!.role });
  const live = (rows as any[]).filter((b) => mayUse(allowed, b.locationId)).filter((b) => req.query.status ? true : ["ACTIVE", "QUARANTINE", "DAMAGED"].includes(b.status));
  const sorted = sortBatches(filterBatches(live, f), (["name", "expiry", "qty", "location", "received"].includes(String(req.query.sort)) ? String(req.query.sort) : "expiry") as StockSort, req.query.dir === "desc" ? "desc" : "asc");
  const paged = req.query.page || req.query.limit;
  const page = paged ? paginate(sorted, Number(req.query.page) || 1, Number(req.query.limit) || 50) : { rows: sorted, total: sorted.length, page: 1, pages: 1 };
  res.json({ status: "success", data: page.rows.map((b: any) => stripBatch(b, ok)), meta: { total: page.total, page: page.page, pages: page.pages, pieces: sorted.reduce((s: number, b: any) => s + b.qty, 0) } });
});
export const expiring = h(async (req, res) => {
  const s = await svc.getSettings();
  const days = Number(req.query.days) > 0 ? Number(req.query.days) : s.expiryAlertDays;
  const horizon = new Date(Date.now() + days * 86400000);
  const rows = await prisma.warehouseBatch.findMany({ where: { qty: { gt: 0 }, expiryDate: { not: null, lte: horizon } }, orderBy: { expiryDate: "asc" } });
  const now = Date.now();
  res.json({ status: "success", data: rows.map((b: any) => ({ ...stripBatch(b, req.wh!.policy.canSeeCosts), daysLeft: Math.ceil((b.expiryDate.getTime() - now) / 86400000), expired: b.expiryDate.getTime() < now })) });
});
export const stockSummary = h(async (req, res) => {
  const batches = (await prisma.warehouseBatch.findMany({ where: { qty: { gt: 0 } } })) as any[];
  const f = stockFilterFrom(req.query);
  const rows = filterBatches(batches, f);
  const ok = req.wh!.policy.canSeeCosts;
  const value = new Map<string, number>();
  for (const b of rows) value.set(b.productId, (value.get(b.productId) ?? 0) + b.qty * (b.costNgn ?? 0));
  res.json({ status: "success", data: summarizeByProduct(rows).map((r) => ({ ...r, value: ok ? Math.round((value.get(r.productId) ?? 0) * 100) / 100 : undefined })) });
});
export const listMovements = h(async (req, res) => {
  const where: any = {}; if (req.query.type) where.type = String(req.query.type); if (req.query.productId) where.productId = String(req.query.productId);
  const rows = (await prisma.warehouseMovement.findMany({ where, orderBy: { createdAt: "desc" }, take: 2000 })) as any[];
  const f = { q: qs(req.query.q), location: qs(req.query.location), bin: qs(req.query.bin), from: qs(req.query.from), to: qs(req.query.to) };
  res.json({ status: "success", data: filterMovements(rows, f).slice(0, 500) });
});
export const transfer = h(async (req, res) => { res.json({ status: "success", data: await svc.submitAction("TRANSFER", { batchId: req.body.batchId, qty: req.body.qty, toLocationId: req.body.toLocationId, toBinId: req.body.toBinId || undefined }, actor(req)) }); });
export const relocate = h(async (req, res) => { res.json({ status: "success", data: await svc.submitAction("RELOCATE", { batchId: req.body.batchId, qty: req.body.qty, toBinId: req.body.toBinId }, actor(req)) }); });
export const adjust = h(async (req, res) => { res.json({ status: "success", data: await svc.submitAction("ADJUSTMENT", { batchId: req.body.batchId, delta: Number(req.body.delta), type: req.body.type, reason: req.body.reason, attachmentIds: req.body.attachmentIds, confirmHighValue: req.body.confirmHighValue === true }, actor(req)) }); });

// ── warehouse → store invoices ───────────────────────────────────────────────
async function invoiceBody(req: WhRequest) {
  const b = req.body ?? {};
  const loc = await prisma.warehouseLocation.findUnique({ where: { id: b.fromLocationId } });
  if (!loc) throw new AppError("Choose the location goods leave from", 400);
  if (!Array.isArray(b.items) || !b.items.length) throw new AppError("Add at least one item", 400);
  const items = b.items.map((i: any, n: number) => {
    const piecesPerUnit = num(i.piecesPerUnit ?? 1, "Pieces per unit", { min: 0, allowZero: false });
    const unitQty = num(i.unitQty, `Item ${n + 1} quantity`, { min: 0, allowZero: false });
    const unitPrice = num(i.unitPrice, `Item ${n + 1} price`);
    const pieces = unitQty * piecesPerUnit;
    return { productId: str(i.productId, "Product"), sku: str(i.sku, "SKU"), name: str(i.name, "Name"), unitTypeId: i.unitTypeId || null, unitName: String(i.unitName || "Pcs"), piecesPerUnit, unitQty, pieces, unitPrice, lineTotal: Math.round(pieces * unitPrice * 100) / 100 };
  });
  // Deliver to a saved outlet (supermarket, restaurant, …); a typed name is only kept for older callers.
  let toName = String(b.toName || "").trim(); let toType: string = "SUPERMARKET"; let outletId: string | null = null;
  if (b.outletId) {
    const o = await prisma.warehouseOutlet.findUnique({ where: { id: String(b.outletId) } });
    if (!o || o.isActive === false) throw new AppError("Choose a customer to deliver to", 400);
    toName = o.name; toType = o.type; outletId = o.id;
  }
  if (!toName) {
    // Older callers sent nothing: that always meant the supermarket.
    const sm = ((await prisma.warehouseOutlet.findMany({ where: { type: "SUPERMARKET", isActive: true } })) as any[])[0];
    toName = sm?.name ?? "Supermarket"; outletId = sm?.id ?? null;
  }
  return { fromLocationId: loc.id, fromName: loc.name, toName, toType, outletId, unitDisplay: b.unitDisplay === "GROUP" ? "GROUP" : "ITEM", items, totalNgn: Math.round(items.reduce((s: number, i: any) => s + i.lineTotal, 0) * 100) / 100, notes: b.notes || null, attachmentIds: Array.isArray(b.attachmentIds) ? b.attachmentIds : [] };
}
export const listInvoices = h(async (req, res) => {
  const where: any = {}; if (req.query.status) where.status = String(req.query.status);
  res.json({ status: "success", data: await prisma.warehouseInvoice.findMany({ where, orderBy: { createdAt: "desc" }, take: 200 }) });
});
export const getInvoice = h(async (req, res) => {
  const inv = await prisma.warehouseInvoice.findUnique({ where: { id: String(req.params.id) } });
  if (!inv) throw new NotFoundError("Invoice not found");
  res.json({ status: "success", data: inv });
});
export const createInvoice = h(async (req, res) => {
  const s = await svc.getSettings();
  const body = await invoiceBody(req);
  res.status(201).json({ status: "success", data: await prisma.warehouseInvoice.create({ data: { ...body, invoiceNo: svc.newNumber(s.invoicePrefix), createdBy: req.wh!.id, createdByName: req.wh!.name } as any }) });
});
export const updateInvoice = h(async (req, res) => {
  const cur = await prisma.warehouseInvoice.findUnique({ where: { id: String(req.params.id) } });
  if (!cur) throw new NotFoundError("Invoice not found");
  try { assertInvoiceEditable(cur as any, "edited"); } catch (e: any) { throw new AppError(e.message, 400); }
  res.json({ status: "success", data: await prisma.warehouseInvoice.update({ where: { id: cur.id }, data: { ...(await invoiceBody(req)), status: "DRAFT", rejectNote: null } as any }) });
});
export const submitInvoice = h(async (req, res) => { res.json({ status: "success", data: await svc.submitAction("STORE_INVOICE", { invoiceId: String(req.params.id) }, actor(req)) }); });
export const cancelInvoice = h(async (req, res) => {
  const cur = await prisma.warehouseInvoice.findUnique({ where: { id: String(req.params.id) } });
  if (!cur) throw new NotFoundError("Invoice not found");
  try { assertInvoiceEditable(cur as any, "cancelled"); } catch (e: any) { throw new AppError(e.message, 400); }
  await prisma.warehouseInvoice.update({ where: { id: cur.id }, data: { status: "CANCELLED" } });
  res.json({ status: "success" });
});

// ── approvals (admins; managers for delete requests) ─────────────────────────
/** Route guard for approve/reject: admins decide everything, managers only deletions. */
export const canDecide: RequestHandler = (req, _res, next) => {
  (async () => {
    const r = req as WhRequest;
    const a = await prisma.warehouseApproval.findUnique({ where: { id: String(req.params.id) } });
    if (!a) throw new NotFoundError("Request not found");
    if (!canApproveAction(r.wh!.role, r.wh!.policy, a.action)) throw new AppError("You do not have permission to do that", 403);
  })().then(() => next(), next);
};
/** What this person may see in the queue: everything for admins; for managers their own plus all delete requests; for the rest their own. */
async function visibleApprovals(req: WhRequest, status?: string) {
  // "PENDING" means anything still needing a decision (waiting, or failed and retryable); "APPROVED" includes the newer APPLIED.
  const base: any = status ? { status: status === "PENDING" ? { in: ["PENDING", "FAILED", "PROCESSING"] } : status === "APPROVED" ? { in: ["APPROVED", "APPLIED"] } : status } : {};
  if (req.wh!.policy.canApprove) return (await prisma.warehouseApproval.findMany({ where: base, orderBy: { createdAt: "desc" }, take: 200 })) as any[];
  const own = (await prisma.warehouseApproval.findMany({ where: { ...base, requestedBy: req.wh!.id }, orderBy: { createdAt: "desc" }, take: 200 })) as any[];
  if (!req.wh!.policy.canDeleteRecords) return own;
  const deletes = (await prisma.warehouseApproval.findMany({ where: { ...base, action: "DELETE_RECORD" }, orderBy: { createdAt: "desc" }, take: 200 })) as any[];
  const seen = new Set(own.map((a) => a.id));
  return [...own, ...deletes.filter((a) => !seen.has(a.id))].sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
}
export const listApprovals = h(async (req, res) => {
  res.json({ status: "success", data: await visibleApprovals(req, req.query.status ? String(req.query.status) : undefined) });
});
export const pendingCount = h(async (req, res) => {
  const rows = await visibleApprovals(req, "PENDING");
  // The bell counts what is waiting for this person to decide, plus their own requests still open.
  res.json({ status: "success", data: { count: rows.length } });
});
export const approve = h(async (req, res) => {
  await svc.approveWarehouseCore(String(req.params.id), { id: req.wh!.id, name: req.wh!.name, role: req.wh!.role }, req.body?.note);
  res.locals.audited = true; // the core wrote its own activity line
  res.json({ status: "success" });
});
export const reject = h(async (req, res) => {
  await svc.rejectWarehouseCore(String(req.params.id), { id: req.wh!.id, name: req.wh!.name, role: req.wh!.role }, req.body?.note);
  res.locals.audited = true;
  res.json({ status: "success" });
});

// ── dashboard ────────────────────────────────────────────────────────────────
export const dashboard = h(async (req, res) => {
  const s = await svc.getSettings();
  const since = new Date(Date.now() - 32 * 86400000);
  const [batches, movements, pos, invoices, approvals, categories, requests, recent] = await Promise.all([
    prisma.warehouseBatch.findMany({ where: { qty: { gt: 0 } } }),
    prisma.warehouseMovement.findMany({ where: { createdAt: { gte: since } }, orderBy: { createdAt: "desc" }, take: 20000 }),
    prisma.purchaseOrder.findMany({ orderBy: { createdAt: "desc" }, take: 500 }),
    prisma.warehouseInvoice.findMany({ orderBy: { createdAt: "desc" }, take: 1500 }),
    prisma.warehouseApproval.findMany({ where: { status: "PENDING" } }),
    prisma.category.findMany({ select: { id: true, name: true } }),
    prisma.productRequest.findMany({ where: { status: "PENDING" } }),
    req.wh!.policy.canViewActivity ? prisma.warehouseActivity.findMany({ orderBy: { createdAt: "desc" }, take: 8 }) : Promise.resolve([]),
  ]);
  const ids = [...new Set((batches as any[]).map((b) => b.productId))];
  const products = ids.length ? await prisma.warehouseProduct.findMany({ where: { id: { in: ids } }, select: { id: true, categoryId: true, name: true } }) : [];
  const data = buildDashboard(
    { batches: batches as any[], movements: movements as any[], pos: pos as any[], invoices: invoices as any[], approvals: approvals as any[], products: products as any[], categories: categories as any[], openRequests: (requests as any[]).length },
    { now: new Date(), showCosts: req.wh!.policy.canSeeCosts, expiryAlertDays: s.expiryAlertDays },
  );
  res.json({ status: "success", data: { ...data, recentActivity: recent } });
});
