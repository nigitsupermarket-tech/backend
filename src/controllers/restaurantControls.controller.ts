// backend/src/controllers/restaurantControls.controller.ts
// Restaurant stock control, transfers (receiving), recipes, stocktakes, order/revenue controls and role-based reports.
// Every permission is enforced here or in the route's needR(); the screens only hide what the server would refuse anyway.
import { buildNotifications } from "../lib/restaurantNotifications";
import { RequestHandler, Response } from "express";
import prisma from "../config/database";
import { AppError, NotFoundError } from "../utils/appError";
import { cloudinary, UPLOAD_OPTIONS } from "../lib/cloudinary";
import { r2PublicReady, putObject, publicUrlFor } from "../lib/r2";
import { randomBytes } from "crypto";
import { RsRequest } from "../middlewares/restaurantAccess";
import { RuleError } from "../lib/restaurantLogic";
import { mayWorkStation } from "../lib/restaurantStations";
import {
  LOSS_CATEGORIES,
  LOSS_TO_TYPE,
  LossCategory,
  evidenceList,
  ledgerProblems,
} from "../lib/restaurantStock";
import {
  cleanRecipeLines,
  portionCost,
  recipeAt,
  TRACKING_MODES,
  CONSUME_STAGES,
} from "../lib/restaurantRecipes";
import { viewLines } from "../lib/restaurantStocktake";
import {
  consumptionPatterns,
  consumptionReport,
  dashboardFor,
  expectedVsActual,
  repeatedAdjustments,
  wastageReport,
} from "../lib/restaurantReports";
import {
  discrepancySummary,
  outstandingTransfers,
  isTransfer,
} from "../lib/transfers";
import { r2, r3 } from "../lib/restaurantUnits";
import * as stock from "../services/restaurantStock.service";
import * as ops from "../services/restaurantOps.service";
import {
  receiveTransfer,
  resolveDiscrepancy,
} from "../services/transfer.service";

type H = (req: RsRequest, res: Response) => Promise<any>;
const h =
  (fn: H): RequestHandler =>
  (req, res, next) => {
    fn(req as RsRequest, res).catch((e) =>
      next(e instanceof RuleError ? new AppError(e.message, e.status) : e),
    );
  };
const ok = (res: Response, data: any, status = 200, extra: object = {}) =>
  res.status(status).json({ status: "success", data, ...extra });
const oid = (v: any, label = "Id") => {
  if (!/^[a-f0-9]{24}$/i.test(String(v ?? "")))
    throw new AppError(`${label} is invalid`, 400);
  return String(v);
};
const txt = (v: any, label: string, max = 200, required = true) => {
  const s = typeof v === "string" ? v.trim() : "";
  if (required && !s) throw new AppError(`${label} is required`, 400);
  if (s.length > max) throw new AppError(`${label} is too long`, 400);
  return s;
};
const optTxt = (v: any, max = 300) => {
  const s = typeof v === "string" ? v.trim() : "";
  return s ? s.slice(0, max) : null;
};
const num = (v: any, label: string, { min = 0, max = 1e9 } = {}) => {
  const n = Number(v);
  if (!Number.isFinite(n) || n < min || n > max)
    throw new AppError(`${label} is invalid`, 400);
  return n;
};
const must = async <T>(p: Promise<T | null>, what: string): Promise<T> => {
  const r = await p;
  if (!r) throw new NotFoundError(`${what} not found`);
  return r;
};
const who = (req: RsRequest) => ({
  id: req.rs!.id,
  name: req.rs!.name,
  role: req.rs!.role,
});
const limited = (req: RsRequest) => req.rs!.policy.reportScope !== "FULL";
const key = (v: any) =>
  typeof v === "string" && v.length >= 8 ? v.slice(0, 80) : null;
const MONEY = ["costPerUnit", "unitCost", "value"];
const noMoney = (row: any) => {
  if (!row) return row;
  const c = { ...row };
  for (const k of MONEY) delete c[k];
  return c;
};
const range = (q: any) => {
  const to = q.to ? new Date(String(q.to)) : new Date();
  const from = q.from
    ? new Date(String(q.from))
    : new Date(+to - 30 * 86_400_000);
  if (isNaN(+from) || isNaN(+to)) throw new AppError("Dates are invalid", 400);
  return { from, to };
};

// ── photos (evidence) ───────────────────────────────────────────────────────
export const uploadEvidence = h(async (req, res) => {
  const file = (req as any).file as Express.Multer.File | undefined;
  if (!file) throw new AppError("No file provided", 400);
  if (!/^image\/(jpe?g|png|webp)$/i.test(file.mimetype))
    throw new AppError("Upload a JPG, PNG or WebP photo", 400);
  if (r2PublicReady()) {
    const ext = file.mimetype.toLowerCase().includes("png")
      ? "png"
      : file.mimetype.toLowerCase().includes("webp")
        ? "webp"
        : "jpg";
    const k = `restaurant/evidence/${Date.now().toString(36)}-${randomBytes(5).toString("hex")}.${ext}`;
    await putObject(
      k,
      file.buffer,
      file.mimetype.toLowerCase().replace("image/jpg", "image/jpeg"),
    );
    return ok(res, { url: publicUrlFor(k) });
  }
  if (!process.env.CLOUDINARY_CLOUD_NAME)
    throw new AppError(
      "Photo storage is not set up yet. Ask the owner to set the R2 keys.",
      503,
    );
  const r = await cloudinary.uploader.upload(
    `data:${file.mimetype};base64,${Buffer.from(file.buffer).toString("base64")}`,
    { ...UPLOAD_OPTIONS, folder: "nigittriple/restaurant-evidence" },
  );
  ok(res, { url: r.secure_url });
});

// ── stock items: the restaurant's OWN list ──────────────────────────────────
export const listStock = h(async (req, res) => {
  const rows = (
    (await prisma.restaurantStockItem.findMany({
      orderBy: { name: "asc" },
    })) as any[]
  ).filter((s) => (req.query.archived === "1" ? true : s.isActive !== false));
  ok(res, limited(req) ? rows.map(noMoney) : rows);
});
const stockData = async (b: any, partial: boolean) => {
  const d: any = {};
  if (!partial || b.name !== undefined) d.name = txt(b.name, "Name", 120);
  if (b.unit !== undefined) d.unit = txt(b.unit, "Unit", 20);
  if (b.lowAt !== undefined) d.lowAt = num(b.lowAt, "Low-stock level");
  for (const [k, max] of [
    ["sku", 60],
    ["barcode", 60],
    ["category", 60],
    ["description", 600],
  ] as const)
    if (b[k] !== undefined) d[k] = optTxt(b[k], max);
  if (b.image !== undefined) {
    const u = optTxt(b.image, 600);
    if (u && !/^https?:\/\//i.test(u))
      throw new AppError("Image must start with http:// or https://", 400);
    d.image = u;
  }
  if (b.unitsPerPiece !== undefined)
    d.unitsPerPiece =
      b.unitsPerPiece === "" || b.unitsPerPiece === null
        ? null
        : num(b.unitsPerPiece, "Units per piece", { min: 0.001, max: 1e6 });
  if (b.costPerUnit !== undefined)
    d.costPerUnit =
      b.costPerUnit === "" || b.costPerUnit === null
        ? null
        : num(b.costPerUnit, "Cost per unit");
  if (b.isActive !== undefined) {
    d.isActive = !!b.isActive;
    d.archivedAt = d.isActive ? null : new Date();
  }
  // the warehouse product is only ever a reference: stored, never followed
  if (b.warehouseProductId !== undefined) {
    if (!b.warehouseProductId) d.warehouseProductId = null;
    else {
      await must(
        prisma.warehouseProduct.findUnique({
          where: { id: oid(b.warehouseProductId, "Warehouse product") },
          select: { id: true },
        }),
        "Warehouse product",
      );
      d.warehouseProductId = String(b.warehouseProductId);
    }
  }
  return d;
};
export const createStock = h(async (req, res) => {
  const b = req.body ?? {};
  const d = await stockData(b, false);
  const qty =
    b.qty === undefined || b.qty === ""
      ? 0
      : num(b.qty, "Quantity", { max: 1e7 });
  // stock cannot be conjured by whoever sets the product up: it arrives by delivery, or by an owner-approved correction
  if (qty > 0 && req.rs!.role !== "ADMIN")
    throw new AppError(
      "Only the owner can enter an opening quantity. Create the item at 0, then receive a delivery or ask for an adjustment.",
      403,
    );
  const row: any = await prisma.restaurantStockItem.create({
    data: { ...d, qty: 0 },
  });
  if (qty > 0)
    await stock.record({
      itemId: row.id,
      input: {
        type: "ADJUSTMENT",
        qty,
        reason: "Opening quantity entered by the owner",
      },
      actor: who(req),
      requestedBy: who(req),
      approvedBy: who(req),
      idempotencyKey: `opening:${row.id}`,
    });
  ok(
    res,
    await prisma.restaurantStockItem.findUnique({ where: { id: row.id } }),
    201,
  );
});
export const updateStock = h(async (req, res) => {
  const id = oid(req.params.id);
  const b = req.body ?? {};
  if (b.qty !== undefined)
    throw new AppError(
      "A quantity is never overwritten. Use usage, wastage, a delivery or an adjustment request.",
      400,
    );
  await must(
    prisma.restaurantStockItem.findUnique({ where: { id } }),
    "Stock item",
  );
  ok(
    res,
    await prisma.restaurantStockItem.update({
      where: { id },
      data: await stockData(b, true),
    }),
  );
});
/** Items with any history are archived, never deleted. */
export const deleteStock = h(async (req, res) => {
  const id = oid(req.params.id);
  await must(
    prisma.restaurantStockItem.findUnique({ where: { id } }),
    "Stock item",
  );
  const used =
    (await prisma.restaurantStockMovement.count({ where: { itemId: id } })) ||
    ((await prisma.restaurantRecipe.findMany({ take: 500 })) as any[]).some(
      (r) => (r.lines ?? []).some((l: any) => String(l.stockItemId) === id),
    ) ||
    (await prisma.restaurantItem.count({ where: { directStockItemId: id } }));
  if (used) {
    await prisma.restaurantStockItem.update({
      where: { id },
      data: { isActive: false, archivedAt: new Date() },
    });
    return ok(res, { id, archived: true });
  }
  await prisma.restaurantStockItem.delete({ where: { id } });
  ok(res, { id, archived: false });
});

// movements the kitchen and managers record themselves
const qtyBody = (b: any) => {
  const q = Number(b?.qty);
  if (!Number.isFinite(q) || q <= 0)
    throw new AppError("Enter a quantity greater than 0", 400);
  return q;
};
export const recordUsage = h(async (req, res) => {
  const b = req.body ?? {};
  const r = await stock.record({
    itemId: oid(req.params.id),
    input: {
      type: "USAGE",
      qty: qtyBody(b),
      reason: optTxt(b.reason, 200) ?? "Manual usage",
    },
    actor: who(req),
    idempotencyKey: key(b.idempotencyKey),
  });
  ok(
    res,
    { movement: r.movement, item: r.item, replay: r.replay },
    r.replay ? 200 : 201,
  );
});
export const recordWastage = h(async (req, res) => {
  const b = req.body ?? {};
  const cat = String(b.category ?? "") as LossCategory;
  if (
    !(LOSS_CATEGORIES as readonly string[]).includes(cat) ||
    cat === "UNEXPLAINED_VARIANCE"
  )
    throw new AppError("Choose what kind of loss this is", 400);
  const r = await stock.record({
    itemId: oid(req.params.id),
    input: {
      type: LOSS_TO_TYPE[cat],
      lossCategory: cat,
      qty: qtyBody(b),
      reason: optTxt(b.reason, 300),
      evidenceUrls: evidenceList(b.evidenceUrls),
    },
    actor: who(req),
    idempotencyKey: key(b.idempotencyKey),
  });
  ok(
    res,
    { movement: r.movement, item: r.item, replay: r.replay },
    r.replay ? 200 : 201,
  );
});
export const recordReturn = h(async (req, res) => {
  const b = req.body ?? {};
  const r = await stock.record({
    itemId: oid(req.params.id),
    input: {
      type: "CUSTOMER_RETURN",
      qty: qtyBody(b),
      reason:
        optTxt(b.reason, 200) ?? "Returned by a customer and kept (unopened)",
    },
    actor: who(req),
    idempotencyKey: key(b.idempotencyKey),
  });
  ok(
    res,
    { movement: r.movement, item: r.item, replay: r.replay },
    r.replay ? 200 : 201,
  );
});
/** The owner's own correction. Everyone else asks (adjustment request) and the owner decides. */
export const ownerAdjust = h(async (req, res) => {
  const b = req.body ?? {};
  const delta = Number(b.delta);
  if (!Number.isFinite(delta) || delta === 0)
    throw new AppError("Enter how much to add (+) or remove (−)", 400);
  const r = await stock.record({
    itemId: oid(req.params.id),
    input: {
      type: "ADJUSTMENT",
      qty: delta,
      reason: optTxt(b.reason, 300),
      evidenceUrls: evidenceList(b.evidenceUrls),
    },
    actor: who(req),
    requestedBy: who(req),
    approvedBy: who(req),
    idempotencyKey: key(b.idempotencyKey),
  });
  ok(
    res,
    { movement: r.movement, item: r.item, replay: r.replay },
    r.replay ? 200 : 201,
  );
});
export const reverse = h(async (req, res) => {
  const r = await stock.reverseMovement(
    oid(req.params.id),
    req.body?.reason,
    who(req),
  );
  ok(res, { movement: r.movement, item: r.item }, 201);
});

export const movements = h(async (req, res) => {
  const q = req.query;
  const where: any = {};
  if (q.itemId) where.itemId = oid(q.itemId);
  if (typeof q.type === "string" && q.type) where.type = q.type;
  if (q.userId) where.userId = oid(q.userId);
  if (typeof q.refType === "string" && q.refType) where.refType = q.refType;
  if (q.refId) where.refId = String(q.refId);
  if (q.from || q.to) {
    const { from, to } = range(q);
    where.createdAt = { gte: from, lte: to };
  }
  const rows = (await prisma.restaurantStockMovement.findMany({
    where,
    orderBy: { createdAt: "desc" },
    take: Math.min(500, Math.max(1, Number(q.limit) || 100)),
  })) as any[];
  ok(res, limited(req) ? rows.map(noMoney) : rows);
});
/** Does an item's history add up? Anyone who can see stock can check it. */
export const audit = h(async (req, res) => {
  const id = oid(req.params.id);
  const item: any = await must(
    prisma.restaurantStockItem.findUnique({ where: { id } }),
    "Stock item",
  );
  const rows = (await prisma.restaurantStockMovement.findMany({
    where: { itemId: id },
  })) as any[];
  const problems = ledgerProblems(rows, item.qty);
  ok(res, {
    itemId: id,
    qty: item.qty,
    movements: rows.length,
    consistent: problems.length === 0,
    problems,
  });
});
// the stock log the app kept before the audit trail existed; read only
export const legacyLog = h(async (req, res) =>
  ok(
    res,
    await prisma.restaurantStockLog.findMany({
      where: req.query.itemId ? { itemId: oid(req.query.itemId) } : {},
      orderBy: { createdAt: "desc" },
      take: 200,
    }),
  ),
);

// ── adjustment requests ─────────────────────────────────────────────────────
export const requestAdjustment = h(async (req, res) =>
  ok(res, await ops.requestAdjustment(req.body, who(req)), 201),
);
export const listAdjustments = h(async (req, res) => {
  const where: any = {};
  if (typeof req.query.status === "string" && req.query.status)
    where.status = req.query.status;
  if (!req.rs!.policy.canApproveAdjustment && req.rs!.role !== "MANAGER")
    where.requestedBy = req.rs!.id; // the kitchen sees its own requests
  ok(
    res,
    await prisma.restaurantAdjustmentRequest.findMany({
      where,
      orderBy: { createdAt: "desc" },
      take: 200,
    }),
  );
});
export const approveAdjustment = h(async (req, res) =>
  ok(
    res,
    await ops.reviewAdjustment(
      oid(req.params.id),
      true,
      req.body?.note,
      who(req),
    ),
  ),
);
export const rejectAdjustment = h(async (req, res) =>
  ok(
    res,
    await ops.reviewAdjustment(
      oid(req.params.id),
      false,
      req.body?.note,
      who(req),
    ),
  ),
);
export const cancelAdjustment = h(async (req, res) =>
  ok(res, await ops.cancelAdjustment(oid(req.params.id), who(req))),
);

// ── transfers from the warehouse ────────────────────────────────────────────
async function myInvoices(statuses: string[]) {
  const set: any = await prisma.restaurantSetting.findUnique({
    where: { key: "main" },
  });
  const where: any = { toType: "RESTAURANT", status: { in: statuses } };
  if (set?.warehouseOutletId) where.outletId = set.warehouseOutletId;
  return (await prisma.warehouseInvoice.findMany({
    where,
    orderBy: { createdAt: "desc" },
    take: 200,
  })) as any[];
}
const pub = (i: any) => ({
  id: i.id,
  invoiceNo: i.invoiceNo,
  status: i.status,
  toName: i.toName,
  dispatchedAt: i.dispatchedAt ?? null,
  dispatchedByName: i.dispatchedByName ?? null,
  dispatchNote: i.dispatchNote ?? null,
  createdByName: i.createdByName,
  approvedByName: i.approvedByName ?? null,
  receivedAt: i.receivedAt ?? null,
  closedAt: i.closedAt ?? null,
  items: (i.dispatchedItems ?? []).map((l: any) => ({
    lineIndex: l.index,
    productId: l.productId,
    sku: l.sku,
    name: l.name,
    unit: l.unitName,
    dispatched: l.pieces,
    unitPrice: l.unitPrice,
  })),
});
export const listTransfers = h(async (req, res) => {
  const all = req.query.all === "1";
  const invs = await myInvoices(
    all
      ? ["DISPATCHED", "PARTIALLY_RECEIVED", "RECEIVED", "CLOSED"]
      : ["DISPATCHED", "PARTIALLY_RECEIVED"],
  );
  const ids = invs.map((i) => i.id);
  const receipts = ids.length
    ? ((await prisma.restaurantReceipt.findMany({
        where: { transferId: { in: ids } },
      })) as any[])
    : [];
  const disc = ids.length
    ? ((await prisma.restaurantDiscrepancy.findMany({
        where: { transferId: { in: ids } },
      })) as any[])
    : [];
  ok(
    res,
    invs.map((i) => {
      const rs = receipts.filter((r) => String(r.transferId) === String(i.id));
      const got = rs.reduce(
        (a, r) =>
          a +
          (r.lines ?? []).reduce(
            (x: number, l: any) => x + l.good + l.damaged,
            0,
          ),
        0,
      );
      const sent = (i.dispatchedItems ?? []).reduce(
        (a: number, l: any) => a + l.pieces,
        0,
      );
      return {
        ...pub(i),
        items: undefined,
        sentPieces: r3(sent),
        receivedPieces: r3(got),
        receipts: rs.length,
        openDiscrepancies: disc.filter(
          (d) => String(d.transferId) === String(i.id) && d.status === "OPEN",
        ).length,
      };
    }),
  );
});
export const getTransfer = h(async (req, res) => {
  const id = oid(req.params.id);
  const inv = (
    await myInvoices(["DISPATCHED", "PARTIALLY_RECEIVED", "RECEIVED", "CLOSED"])
  ).find((i) => String(i.id) === id);
  if (!inv || !isTransfer(inv)) throw new NotFoundError("Transfer not found");
  const [receipts, discrepancies, items] = await Promise.all([
    prisma.restaurantReceipt.findMany({
      where: { transferId: id },
      orderBy: { receivedAt: "asc" },
    }),
    prisma.restaurantDiscrepancy.findMany({
      where: { transferId: id },
      orderBy: { createdAt: "asc" },
    }),
    prisma.restaurantStockItem.findMany({ orderBy: { name: "asc" } }),
  ]);
  const stockItems = (items as any[]).filter((s) => s.isActive !== false);
  // the restaurant's own stock item each line will go into: matched by the optional warehouse reference, then chosen by the person receiving
  const suggestedFor = (productId: string) =>
    stockItems.find((s) => String(s.warehouseProductId) === String(productId))
      ?.id ?? null;
  ok(res, {
    transfer: {
      ...pub(inv),
      items: pub(inv).items.map((l: any) => ({
        ...l,
        suggestedStockItemId: suggestedFor(l.productId),
      })),
    },
    receipts,
    discrepancies,
    stockItems: stockItems.map((s) => ({
      id: s.id,
      name: s.name,
      unit: s.unit,
      unitsPerPiece: s.unitsPerPiece ?? 1,
    })),
  });
});
export const receive = h(async (req, res) => {
  const id = oid(req.params.id);
  const b = req.body ?? {};
  const r = await receiveTransfer(
    id,
    {
      lines: Array.isArray(b.lines) ? b.lines : [],
      isFinal: b.isFinal === true,
      note: optTxt(b.note, 300) ?? undefined,
      idempotencyKey: b.idempotencyKey,
    },
    who(req),
  );
  ok(res, r, r.replay ? 200 : 201);
});
export const discrepancies = h(async (req, res) => {
  const where: any = {};
  if (req.query.status === "OPEN" || req.query.status === "RESOLVED")
    where.status = req.query.status;
  const rows = (await prisma.restaurantDiscrepancy.findMany({
    where,
    orderBy: { createdAt: "desc" },
    take: 300,
  })) as any[];
  ok(res, { summary: discrepancySummary(rows), rows });
});
export const resolveDisc = h(async (req, res) =>
  ok(
    res,
    await resolveDiscrepancy(
      oid(req.params.id),
      req.body?.resolution,
      req.body?.note,
      who(req),
    ),
  ),
);

// ── recipes ─────────────────────────────────────────────────────────────────
export const listRecipes = h(async (_req, res) => {
  const [items, recipes, stockRows] = await Promise.all([
    prisma.restaurantItem.findMany({
      orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
    }),
    prisma.restaurantRecipe.findMany({
      orderBy: { effectiveFrom: "desc" },
      take: 2000,
    }),
    prisma.restaurantStockItem.findMany({}),
  ]);
  const sm = new Map((stockRows as any[]).map((s) => [String(s.id), s]));
  ok(
    res,
    (items as any[]).map((i) => {
      const cur = recipeAt(
        (recipes as any[]).filter(
          (r) => String(r.itemId) === String(i.id),
        ) as any,
        String(i.id),
      );
      return {
        id: i.id,
        name: i.name,
        price: i.price,
        trackingMode: i.trackingMode ?? "NOT_INVENTORY_TRACKED",
        directStockItemId: i.directStockItemId ?? null,
        directQtyPerSale: i.directQtyPerSale ?? null,
        recipeVersion: cur?.version ?? null,
        ingredients: cur?.lines.length ?? 0,
        portionCost: cur ? portionCost(cur as any, sm as any) : null,
        versions: (recipes as any[]).filter(
          (r) => String(r.itemId) === String(i.id),
        ).length,
      };
    }),
  );
});
export const recipeVersions = h(async (req, res) =>
  ok(
    res,
    await prisma.restaurantRecipe.findMany({
      where: { itemId: oid(req.params.itemId) },
      orderBy: { version: "desc" },
    }),
  ),
);
/** Saving a recipe never edits the old one: it adds the next version, so past orders keep the recipe they were made with. */
export const saveRecipe = h(async (req, res) => {
  const itemId = oid(req.params.itemId);
  const item: any = await must(
    prisma.restaurantItem.findUnique({ where: { id: itemId } }),
    "Menu item",
  );
  const stockRows = (await prisma.restaurantStockItem.findMany({})) as any[];
  const lines = cleanRecipeLines(
    req.body?.lines,
    new Map(stockRows.map((s) => [String(s.id), s])),
  );
  const eff = req.body?.effectiveFrom
    ? new Date(String(req.body.effectiveFrom))
    : new Date();
  if (isNaN(+eff)) throw new AppError("Effective date is invalid", 400);
  const last = (
    (await prisma.restaurantRecipe.findMany({ where: { itemId } })) as any[]
  ).reduce((m, r) => Math.max(m, r.version), 0);
  const row = await prisma.restaurantRecipe.create({
    data: {
      itemId,
      itemName: item.name,
      version: last + 1,
      effectiveFrom: eff,
      lines: lines as any,
      yieldNote: optTxt(req.body?.yieldNote, 120),
      note: optTxt(req.body?.note, 300),
      createdBy: req.rs!.id,
      createdByName: req.rs!.name,
    },
  });
  if (!item.trackingMode || item.trackingMode === "NOT_INVENTORY_TRACKED")
    await prisma.restaurantItem.update({
      where: { id: itemId },
      data: { trackingMode: "RECIPE_TRACKED" },
    });
  ok(res, row, 201);
});
export const setTracking = h(async (req, res) => {
  const id = oid(req.params.id);
  const b = req.body ?? {};
  const item: any = await must(
    prisma.restaurantItem.findUnique({ where: { id } }),
    "Menu item",
  );
  const mode = String(b.trackingMode ?? "");
  if (!(TRACKING_MODES as readonly string[]).includes(mode))
    throw new AppError("Choose how stock is tracked for this dish", 400);
  const data: any = { trackingMode: mode };
  if (mode === "DIRECT_STOCK_TRACKED") {
    const s: any = await must(
      prisma.restaurantStockItem.findUnique({
        where: { id: oid(b.directStockItemId, "Stock item") },
      }),
      "Stock item",
    );
    if (s.isActive === false)
      throw new AppError("That stock item is archived", 400);
    data.directStockItemId = s.id;
    data.directQtyPerSale =
      b.directQtyPerSale === undefined || b.directQtyPerSale === ""
        ? 1
        : num(b.directQtyPerSale, "Quantity per sale", {
            min: 0.001,
            max: 1e5,
          });
  } else {
    data.directStockItemId = null;
    data.directQtyPerSale = null;
  }
  void item;
  ok(res, await prisma.restaurantItem.update({ where: { id }, data }));
});
export const orderConsumption = h(async (req, res) =>
  ok(
    res,
    await prisma.restaurantConsumption.findFirst({
      where: { orderId: oid(req.params.id) },
    }),
  ),
);

// ── stocktakes ──────────────────────────────────────────────────────────────
const stView = (s: any) => ({ ...s, lines: viewLines(s, s.lines ?? []) });
export const listStocktakes = h(async (req, res) => {
  const rows = (await prisma.restaurantStocktake.findMany({
    orderBy: { createdAt: "desc" },
    take: 100,
  })) as any[];
  const mine = rows.filter(
    (s) =>
      req.rs!.policy.canStocktake ||
      req.rs!.policy.canViewStocktake ||
      (s.assignedTo ?? []).some((a: any) => String(a.id) === req.rs!.id),
  );
  ok(
    res,
    mine.map((s) => ({
      id: s.id,
      number: s.number,
      title: s.title,
      status: s.status,
      blind: s.blind,
      assignedTo: s.assignedTo,
      createdByName: s.createdByName,
      createdAt: s.createdAt,
      approvedAt: s.approvedAt ?? null,
      lines: (s.lines ?? []).length,
      counted: (s.lines ?? []).filter((l: any) => l.countedQty != null).length,
    })),
  );
});
export const getStocktake = h(async (req, res) => {
  const s: any = await must(
    prisma.restaurantStocktake.findUnique({
      where: { id: oid(req.params.id) },
    }),
    "Stocktake",
  );
  const assigned = (s.assignedTo ?? []).some(
    (a: any) => String(a.id) === req.rs!.id,
  );
  if (
    !req.rs!.policy.canStocktake &&
    !req.rs!.policy.canViewStocktake &&
    !assigned
  )
    throw new AppError("You do not have permission to do that", 403);
  const v = stView(s);
  if (limited(req)) v.lines = v.lines.map(noMoney);
  ok(res, v);
});
/** Who a stocktake can be assigned to: kitchen and manager accounts with restaurant access. */
export const counters = h(async (_req, res) =>
  ok(
    res,
    (
      (await prisma.user.findMany({
        where: { role: { in: ["KITCHEN", "MANAGER"] } },
        select: { id: true, name: true, role: true, appAccess: true },
      })) as any[]
    )
      .filter((u) => (u.appAccess ?? []).includes("RESTAURANT"))
      .map((u) => ({ id: u.id, name: u.name, role: u.role })),
  ),
);
export const startStocktake = h(async (req, res) =>
  ok(res, stView(await ops.startStocktake(req.body, who(req))), 201),
);
export const countItem = h(async (req, res) =>
  ok(res, stView(await ops.countItem(oid(req.params.id), req.body, who(req)))),
);
export const explainLine = h(async (req, res) =>
  ok(
    res,
    stView(await ops.explainLine(oid(req.params.id), req.body, who(req))),
  ),
);
export const submitStocktake = h(async (req, res) =>
  ok(res, stView(await ops.submitStocktake(oid(req.params.id), who(req)))),
);
export const approveStocktake = h(async (req, res) => {
  const r = await ops.approveStocktake(
    oid(req.params.id),
    req.body?.note,
    who(req),
  );
  ok(res, { ...r, stocktake: stView(r.stocktake) });
});
export const cancelStocktake = h(async (req, res) =>
  ok(res, stView(await ops.cancelStocktake(oid(req.params.id), who(req)))),
);

// ── orders: status (with history), discounts, refunds, cancellation review ──
export const setStatus = h(async (req, res) => {
  // a kitchen account locked to the bar cannot move kitchen tickets (and the reverse); admin, manager and waiters (READY → SERVED) are not restricted by this
  if (req.rs!.role === "KITCHEN" && req.rs!.station) {
    const o: any = await prisma.restaurantOrder.findUnique({
      where: { id: oid(req.params.id) },
      select: { station: true },
    });
    if (o && !mayWorkStation(req.rs!.role, req.rs!.station, o.station))
      throw new AppError("This ticket belongs to the other station", 403);
  }
  const r = await ops.changeOrderStatus(
    oid(req.params.id),
    String(req.body?.status ?? ""),
    req.body?.reason,
    who(req),
  );
  ok(res, r.order);
});
export const orderEvents = h(async (req, res) =>
  ok(
    res,
    await prisma.restaurantOrderEvent.findMany({
      where: { orderId: oid(req.params.id) },
      orderBy: { createdAt: "asc" },
    }),
  ),
);
export const discount = h(async (req, res) =>
  ok(res, await ops.applyDiscount(oid(req.params.id), req.body, who(req))),
);
export const refund = h(async (req, res) =>
  ok(res, await ops.requestRefund(oid(req.params.id), req.body, who(req)), 201),
);
export const listRefunds = h(async (req, res) => {
  const where: any = {};
  if (typeof req.query.status === "string" && req.query.status)
    where.status = req.query.status;
  ok(
    res,
    await prisma.restaurantRefund.findMany({
      where,
      orderBy: { createdAt: "desc" },
      take: 200,
    }),
  );
});
export const approveRefund = h(async (req, res) =>
  ok(
    res,
    await ops.reviewRefund(oid(req.params.id), true, req.body?.note, who(req)),
  ),
);
export const rejectRefund = h(async (req, res) =>
  ok(
    res,
    await ops.reviewRefund(oid(req.params.id), false, req.body?.note, who(req)),
  ),
);
export const cancelReview = h(async (req, res) =>
  ok(
    res,
    await ops.reviewCancellation(oid(req.params.id), req.body?.note, who(req)),
  ),
);

// ── reports and the role-based dashboard ────────────────────────────────────
export const stockReports = h(async (req, res) => {
  const { from, to } = range(req.query);
  const kind = String(req.query.kind ?? "wastage");
  const lim = limited(req);
  const moves = (await prisma.restaurantStockMovement.findMany({
    where: { createdAt: { gte: new Date(+from - 30 * 86_400_000), lte: to } },
    take: 50000,
  })) as any[];
  const inWin = moves.filter((m) => +new Date(m.createdAt) >= +from);
  if (kind === "wastage")
    return ok(
      res,
      wastageReport(inWin, {
        from,
        to,
        userId: lim ? req.rs!.id : undefined,
        withMoney: !lim,
      }),
    );
  if (kind === "consumption")
    return ok(res, consumptionReport(inWin, { from, to, withMoney: !lim }));
  if (lim) throw new AppError("You do not have permission to do that", 403);
  if (kind === "patterns")
    return ok(res, {
      repeatedAdjustments: repeatedAdjustments(moves, 30, to),
      unusualConsumption: consumptionPatterns(moves, to),
    });
  if (kind === "stocktakes")
    return ok(
      res,
      expectedVsActual(
        (await prisma.restaurantStocktake.findMany({
          where: { status: "APPROVED" },
          orderBy: { approvedAt: "desc" },
          take: 30,
        })) as any[],
      ),
    );
  if (kind === "discrepancies") {
    const rows = (await prisma.restaurantDiscrepancy.findMany({
      take: 500,
      orderBy: { createdAt: "desc" },
    })) as any[];
    return ok(res, { summary: discrepancySummary(rows), rows });
  }
  throw new AppError("Unknown report", 400);
});

export const dashboard = h(async (req, res) => {
  const days = Math.min(180, Math.max(1, Number(req.query.days) || 30));
  const now = new Date();
  const from = new Date(+now - days * 86_400_000);
  const set: any =
    (await prisma.restaurantSetting.findUnique({ where: { key: "main" } })) ??
    {};
  const [
    orders,
    events,
    moves,
    stockRows,
    menu,
    recipes,
    adj,
    refunds,
    disc,
    st,
    inv,
  ] = await Promise.all([
    prisma.restaurantOrder.findMany({
      where: { createdAt: { gte: from } },
      take: 20000,
    }),
    prisma.restaurantOrderEvent.findMany({
      where: { createdAt: { gte: from }, kind: "STATUS" },
      take: 50000,
    }),
    prisma.restaurantStockMovement.findMany({
      where: { createdAt: { gte: new Date(+from - 30 * 86_400_000) } },
      take: 50000,
    }),
    prisma.restaurantStockItem.findMany({}),
    prisma.restaurantItem.findMany({}),
    prisma.restaurantRecipe.findMany({ take: 3000 }),
    prisma.restaurantAdjustmentRequest.findMany({
      orderBy: { createdAt: "desc" },
      take: 200,
    }),
    prisma.restaurantRefund.findMany({
      orderBy: { createdAt: "desc" },
      take: 200,
    }),
    prisma.restaurantDiscrepancy.findMany({
      orderBy: { createdAt: "desc" },
      take: 500,
    }),
    prisma.restaurantStocktake.findMany({
      orderBy: { createdAt: "desc" },
      take: 40,
    }),
    myInvoices(["DISPATCHED", "PARTIALLY_RECEIVED"]),
  ]);
  const sm = new Map((stockRows as any[]).map((s) => [String(s.id), s]));
  const costs = new Map<string, number | null>();
  for (const m of menu as any[]) {
    const r = recipeAt(
      (recipes as any[]).filter(
        (x) => String(x.itemId) === String(m.id),
      ) as any,
      String(m.id),
    );
    costs.set(String(m.id), r ? portionCost(r as any, sm as any) : null);
  }
  const receipts = inv.length
    ? ((await prisma.restaurantReceipt.findMany({
        where: { transferId: { in: inv.map((i) => i.id) } },
      })) as any[])
    : [];
  const data = dashboardFor(req.rs!.role, req.rs!.id, {
    now,
    days,
    orders: orders as any[],
    events: events as any[],
    moves: moves as any[],
    stock: stockRows as any[],
    menu: menu as any[],
    portionCosts: costs,
    adjustmentRequests: adj as any[],
    refunds: refunds as any[],
    discrepancies: disc as any[],
    stocktakes: st as any[],
    outstanding: outstandingTransfers(inv, receipts, now),
  });
  ok(res, { ...data, currencySymbol: set.currencySymbol ?? "₦" });
});

/** The bell: what needs this person now (see lib/restaurantNotifications). */
export const notifications = h(async (req, res) => {
  const [adj, refunds, orders, st, stockRows, inv] = await Promise.all([
    prisma.restaurantAdjustmentRequest.findMany({
      orderBy: { createdAt: "desc" },
      take: 150,
    }),
    prisma.restaurantRefund.findMany({
      where: { status: "PENDING" },
      take: 100,
    }),
    prisma.restaurantOrder.findMany({
      where: { cancelReview: "PENDING" },
      take: 100,
    }),
    prisma.restaurantStocktake.findMany({
      where: { status: { in: ["OPEN", "SUBMITTED"] } },
      take: 60,
    }),
    prisma.restaurantStockItem.findMany({}),
    myInvoices(["DISPATCHED", "PARTIALLY_RECEIVED"]),
  ]);
  ok(
    res,
    buildNotifications(req.rs!.role, req.rs!.id, {
      now: new Date(),
      adjustmentRequests: adj as any[],
      refunds: refunds as any[],
      orders: orders as any[],
      stocktakes: st as any[],
      stock: stockRows as any[],
      incoming: inv as any[],
    }),
  );
});

// ── control settings (owner) ────────────────────────────────────────────────
export const CONTROL_FIELDS = [
  "consumeAt",
  "significantLossValue",
  "evidenceAboveValue",
  "discountLimitPct",
  "materialVariancePct",
  "materialVarianceValue",
  "warehouseOutletId",
] as const;
export function controlData(b: any): Record<string, any> {
  const d: any = {};
  if (b.consumeAt !== undefined) {
    if (!(CONSUME_STAGES as readonly string[]).includes(String(b.consumeAt)))
      throw new AppError(
        "Ingredients can be used when the kitchen starts (ATTENDING) or finishes (READY)",
        400,
      );
    d.consumeAt = String(b.consumeAt);
  }
  for (const k of [
    "significantLossValue",
    "evidenceAboveValue",
    "materialVarianceValue",
  ])
    if (b[k] !== undefined)
      d[k] = b[k] === "" || b[k] === null ? null : num(b[k], k);
  for (const k of ["discountLimitPct", "materialVariancePct"])
    if (b[k] !== undefined)
      d[k] = b[k] === "" || b[k] === null ? null : num(b[k], k, { max: 100 });
  if (b.warehouseOutletId !== undefined)
    d.warehouseOutletId = b.warehouseOutletId
      ? oid(b.warehouseOutletId, "Outlet")
      : null;
  return d;
}
export const outlets = h(async (_req, res) =>
  ok(
    res,
    (
      (await prisma.warehouseOutlet.findMany({
        where: { type: "RESTAURANT", isActive: true },
      })) as any[]
    ).map((o) => ({ id: o.id, name: o.name })),
  ),
);
void r2;
