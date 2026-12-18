import { Request, Response, NextFunction } from "express";
import { scaleLinkedClauses } from "../lib/scaleFilter";
import prisma from "../config/database";
import { AppError, NotFoundError } from "../utils/appError";
import { AuthRequest } from "../middlewares/auth.middleware";
import { log as logActivity } from "../utils/activityLogger";
import {
  deleteCloudinaryImages,
  deleteCloudinaryImage,
} from "../lib/cloudinary";
import { sendAdminProductDeleteRequestEmail } from "../services/email.service";
import { normalizeBarcode, barcodeLookupVariants } from "../utils/barcode";

// Roles that get to see/manage a frozen (pending-delete) product when they
// explicitly ask for it via ?includeFrozen=true — everyone else (public
// shoppers, and the POS terminal's own product search, which never passes
// this flag) gets the safe default with frozen products excluded.
const STAFF_SIDE_ROLES = ["ADMIN", "STAFF", "SALES", "MANAGER", "ACCOUNTANT"];

// ── Product variation helpers ──────────────────────────────────────────────
// Shared by createProduct/updateProduct to turn raw request-body variation
// objects into safe Prisma input, and to make sure a barcode always
// resolves to exactly one scannable thing (a product OR one variation).

export interface VariationInput {
  id?: string;
  label: string;
  quantity: number;
  price: number;
  compareAtPrice?: number | null;
  barcode?: string | null;
  sku?: string | null;
  stockQuantity?: number | null; // null/undefined = shared stock mode
  isDefault?: boolean;
  isActive?: boolean;
  sortOrder?: number;
}

export function toVariationCreateInput(v: VariationInput) {
  if (!v.label || !v.label.trim()) {
    throw new AppError("Every variation needs a label", 400);
  }
  if (!(v.quantity > 0)) {
    throw new AppError(`Variation "${v.label}" needs a quantity > 0`, 400);
  }
  if (!(v.price >= 0)) {
    throw new AppError(`Variation "${v.label}" needs a valid price`, 400);
  }
  return {
    label: v.label.trim(),
    quantity: Number(v.quantity),
    price: Number(v.price),
    compareAtPrice:
      v.compareAtPrice !== undefined && v.compareAtPrice !== null
        ? Number(v.compareAtPrice)
        : null,
    barcode: normalizeBarcode(v.barcode),
    sku: v.sku?.trim() || null,
    stockQuantity:
      v.stockQuantity !== undefined && v.stockQuantity !== null
        ? Number(v.stockQuantity)
        : null,
    isDefault: v.isDefault ?? false,
    isActive: v.isActive ?? true,
    sortOrder: v.sortOrder ?? 0,
  };
}

/**
 * Ensures none of the incoming variation barcodes collide with:
 *  - another product's own barcode,
 *  - another product's variation barcode,
 *  - a duplicate within this same payload.
 * `excludeProductId` lets updateProduct ignore the product's own existing
 * records when re-validating on save.
 */
export async function assertVariationBarcodesAvailable(
  incoming: VariationInput[],
  excludeProductId?: string,
) {
  const barcodes = incoming
    .map((v) => normalizeBarcode(v.barcode))
    .filter((b): b is string => !!b);
  if (barcodes.length === 0) return;

  const dupes = barcodes.filter((b, i) => barcodes.indexOf(b) !== i);
  if (dupes.length > 0) {
    throw new AppError(
      `Duplicate variation barcode in this product: ${dupes[0]}`,
      400,
    );
  }

  const [productClash, variationClash] = await Promise.all([
    prisma.product.findFirst({
      where: {
        barcode: { in: barcodes },
        ...(excludeProductId ? { NOT: { id: excludeProductId } } : {}),
      },
      select: { barcode: true },
    }),
    prisma.productVariation.findFirst({
      where: {
        barcode: { in: barcodes },
        ...(excludeProductId ? { NOT: { productId: excludeProductId } } : {}),
      },
      select: { barcode: true },
    }),
  ]);

  const clash = productClash?.barcode || variationClash?.barcode;
  if (clash) {
    throw new AppError(
      `Barcode "${clash}" is already in use by another product/variation`,
      409,
    );
  }
}

// Diffs `incoming` against whatever variations `productId` currently has in
// the database and writes exactly the difference: rows missing from the
// payload are deleted, rows carrying a known id are updated in place, rows
// without an id are newly created. Shared by the normal product-edit save
// (updateProduct below) and CSV bulk import, so there's exactly one place
// this logic lives rather than two copies that can quietly drift apart.
export async function applyProductVariations(
  productId: string,
  incoming: VariationInput[],
  performedBy?: { id?: string; name?: string },
) {
  await assertVariationBarcodesAvailable(incoming, productId);

  const product = await prisma.product.findUnique({
    where: { id: productId },
    select: { stockQuantity: true },
  });
  if (!product) throw new NotFoundError("Product not found");

  const existingVariations = await prisma.productVariation.findMany({
    where: { productId },
    select: { id: true, label: true, quantity: true, stockQuantity: true },
  });
  const existingMap = new Map(existingVariations.map((v) => [v.id, v]));
  const existingIds = new Set(existingVariations.map((v) => v.id));
  const incomingIds = new Set(
    incoming.filter((v) => v.id).map((v) => v.id as string),
  );
  const idsToDelete = [...existingIds].filter((eid) => !incomingIds.has(eid));

  // ── Reconcile shared-pool <-> dedicated-stock transfers ──────────────────
  // A variation's dedicated stockQuantity and the parent's shared
  // stockQuantity both represent the SAME physical inventory, just counted
  // two different ways. Without this, switching a variation to dedicated
  // stock (or changing how many packs it holds) left the shared pool
  // untouched — so the same stock silently got counted in both places.
  // Whenever a variation's OWN dedicated count changes (newly set,
  // cleared back to shared, adjusted, or the variation is deleted while
  // still holding dedicated stock), the equivalent amount — dedicated
  // packs × that variation's `quantity` — is pulled from or returned to
  // the shared pool here, with one InventoryLog "TRANSFER" entry per
  // variation so it's auditable exactly like a sale or manual adjustment.
  // This intentionally does NOT apply to a brand-new product's initial
  // variations (see createProduct) — at creation time an admin is
  // expected to enter accurate starting numbers for each pool directly,
  // there's no prior state to reconcile against.
  type Transfer = { variationLabel: string; delta: number; reason: string };
  const transfers: Transfer[] = [];

  for (const v of incoming) {
    const existing = v.id ? existingMap.get(v.id) : undefined;
    const oldDedicated = existing?.stockQuantity ?? null;
    const newDedicated =
      v.stockQuantity !== undefined && v.stockQuantity !== null
        ? Number(v.stockQuantity)
        : null;
    const qtyPerPack = Number(v.quantity) || existing?.quantity || 0;
    if (oldDedicated === newDedicated || qtyPerPack <= 0) continue;

    if (oldDedicated === null && newDedicated !== null) {
      transfers.push({
        variationLabel: v.label,
        delta: -(newDedicated * qtyPerPack),
        reason: `"${v.label}" switched to dedicated stock — ${newDedicated} pack(s) pulled from the shared pool`,
      });
    } else if (oldDedicated !== null && newDedicated === null) {
      transfers.push({
        variationLabel: v.label,
        delta: oldDedicated * qtyPerPack,
        reason: `"${v.label}" switched back to shared stock — ${oldDedicated} pack(s) returned to the shared pool`,
      });
    } else if (oldDedicated !== null && newDedicated !== null) {
      const packDelta = newDedicated - oldDedicated;
      transfers.push({
        variationLabel: v.label,
        delta: -(packDelta * qtyPerPack),
        reason:
          packDelta > 0
            ? `"${v.label}" dedicated stock increased by ${packDelta} pack(s) — pulled from the shared pool`
            : `"${v.label}" dedicated stock decreased by ${Math.abs(packDelta)} pack(s) — returned to the shared pool`,
      });
    }
  }

  // Deleted variations that still held dedicated stock return it to the pool
  for (const id of idsToDelete) {
    const existing = existingMap.get(id);
    if (
      existing &&
      existing.stockQuantity !== null &&
      existing.stockQuantity > 0
    ) {
      transfers.push({
        variationLabel: existing.label,
        delta: existing.stockQuantity * existing.quantity,
        reason: `"${existing.label}" removed — ${existing.stockQuantity} pack(s) returned to the shared pool`,
      });
    }
  }

  const ops: any[] = [
    ...(idsToDelete.length
      ? [
          prisma.productVariation.deleteMany({
            where: { id: { in: idsToDelete } },
          }),
        ]
      : []),
    ...incoming.map((v) => {
      const data = toVariationCreateInput(v);
      if (v.id && existingIds.has(v.id)) {
        return prisma.productVariation.update({ where: { id: v.id }, data });
      }
      return prisma.productVariation.create({ data: { ...data, productId } });
    }),
  ];

  if (transfers.length > 0) {
    // Applied sequentially so each log's previousQty/newQty is accurate
    // even when several variations change in the same save — never let
    // the shared pool go negative; a transfer that would take it below 0
    // is floored, and the log says so, so a mismatch is visible rather
    // than silently absorbed.
    let runningQty = product.stockQuantity;
    for (const t of transfers) {
      const rawNext = runningQty + t.delta;
      const nextQty = Math.max(0, rawNext);
      const wasClamped = rawNext < 0;
      ops.push(
        prisma.inventoryLog.create({
          data: {
            productId,
            type: "TRANSFER",
            quantity: t.delta,
            previousQty: runningQty,
            newQty: nextQty,
            reason: wasClamped
              ? `${t.reason} (shared pool floored at 0 — requested more than was available)`
              : t.reason,
            reference: "variation-stock-transfer",
            variationLabel: t.variationLabel,
            stockMode: "DEDICATED",
            performedBy: performedBy?.id,
            performedByName: performedBy?.name || "System",
          },
        }),
      );
      runningQty = nextQty;
    }
    ops.push(
      prisma.product.update({
        where: { id: productId },
        data: { stockQuantity: runningQty },
      }),
    );
  }

  await prisma.$transaction(ops);
}

// GET /api/v1/products/shippable
// Returns only products that have: at least 1 image, weight set, and price > 0
// Useful for shipping calculators, catalogue exports, and featured displays
// that require complete product data.
export const getShippableProducts = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const {
      page = "1",
      limit = "12",
      categoryId,
      brandId,
      minPrice,
      maxPrice,
      sort = "newest",
    } = req.query;

    const skip = (Number(page) - 1) * Number(limit);

    const where: any = {
      status: "ACTIVE",
      // Excluded from the storefront while a hard-delete request is
      // pending admin review — see requestProductDelete. `{ not: true }`
      // (not `{ equals: false }`) also matches products that predate
      // this field entirely.
      pendingDeleteRequest: { not: true },

      // Must have at least one image
      images: { isEmpty: false },

      // Must have weight defined and > 0
      weight: { not: null, gt: 0 },

      // Must have a price > 0
      price: { gt: 0 },
    };

    // Optional filters
    if (categoryId) where.categoryId = categoryId;
    if (brandId) where.brandId = brandId;
    if (minPrice) where.price = { ...where.price, gte: Number(minPrice) };
    if (maxPrice) where.price = { ...where.price, lte: Number(maxPrice) };

    const orderBy: any = {
      newest: { createdAt: "desc" },
      oldest: { createdAt: "asc" },
      "price-asc": { price: "asc" },
      "price-desc": { price: "desc" },
      "name-asc": { name: "asc" },
      "name-desc": { name: "desc" },
      popular: { salesCount: "desc" },
    }[sort as string] || { createdAt: "desc" };

    const [products, total] = await Promise.all([
      prisma.product.findMany({
        where,
        skip,
        take: Number(limit),
        orderBy,
        select: {
          id: true,
          name: true,
          slug: true,
          sku: true,
          barcode: true,
          shortDescription: true,
          price: true,
          comparePrice: true,
          images: true,
          weight: true,
          stockQuantity: true,
          trackInventory: true,
          lowStockThreshold: true,
          netWeight: true,
          status: true,
          isFeatured: true,
          isNewArrival: true,
          isOnPromotion: true,
          salesCount: true,
          // Scalable product fields
          isScalable: true,
          scaleUnit: true,
          pricePerUnit: true,
          minOrderQty: true,
          maxOrderQty: true,
          scaleStep: true,
          scaleWareCode: true,
          scalePresets: true,
          category: { select: { id: true, name: true, slug: true } },
          brand: { select: { id: true, name: true, slug: true, logo: true } },
          _count: { select: { reviews: true } },
        },
      }),
      prisma.product.count({ where }),
    ]);

    res.status(200).json({
      success: true,
      data: {
        products,
        pagination: {
          page: Number(page),
          limit: Number(limit),
          total,
          totalPages: Math.ceil(total / Number(limit)),
          hasMore: skip + products.length < total,
        },
      },
    });
  } catch (error) {
    next(error);
  }
};

// GET /api/v1/products/:id
export const getProduct = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
) => {
  try {
    const id = req.params.id as string;

    // MongoDB ObjectId is exactly 24 hex characters
    const isObjectId = /^[a-f\d]{24}$/i.test(id);

    const product = await prisma.product.findFirst({
      where: isObjectId ? { OR: [{ id }, { slug: id }] } : { slug: id },
      include: {
        category: true,
        brand: true,
        reviews: {
          where: { isApproved: true },
          include: { user: { select: { id: true, name: true, image: true } } },
          orderBy: { createdAt: "desc" },
          take: 10,
        },
        variations: {
          orderBy: [{ sortOrder: "asc" }, { quantity: "asc" }],
        },
        _count: { select: { reviews: true } },
      },
    });

    if (!product) throw new NotFoundError("Product not found");

    // Frozen (pending hard-delete) products behave as "not found" for
    // anyone who isn't a staff-side caller explicitly asking to see them
    // — same rule as getProducts, and the same reason: a customer
    // shouldn't be able to load a frozen product's page directly by URL
    // just because it's not in the listing anymore.
    const isStaffCaller =
      !!req.user && STAFF_SIDE_ROLES.includes(req.user.role);
    const includeFrozen = req.query.includeFrozen === "true";
    if (product.pendingDeleteRequest && !(isStaffCaller && includeFrozen)) {
      throw new NotFoundError("Product not found");
    }

    // Increment view count
    await prisma.product.update({
      where: { id: product.id },
      data: { viewCount: { increment: 1 } },
    });

    // Calculate average rating
    const avgRating = product.reviews.length
      ? product.reviews.reduce((sum, r) => sum + r.rating, 0) /
        product.reviews.length
      : 0;

    res.status(200).json({
      success: true,
      data: {
        product: { ...product, averageRating: Math.round(avgRating * 10) / 10 },
      },
    });
  } catch (error) {
    next(error);
  }
};

// POST /api/v1/products
export const createProduct = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
) => {
  try {
    const {
      name,
      slug,
      description,
      shortDescription,
      sku,
      barcode,
      price,
      comparePrice,
      costPrice,
      trackInventory,
      stockQuantity,
      lowStockThreshold,
      allowBackorder,
      images,
      videos,
      categoryId,
      brandId,
      tags,
      weight,
      length,
      width,
      height,
      // Grocery-specific fields
      netWeight,
      packageSize,
      unitsPerCarton,
      origin,
      ingredients,
      allergens,
      storageInstructions,
      shelfLifeDays,
      servingSize,
      servingsPerPack,
      naifdaNumber,
      requiresRefrigeration,
      requiresFreezing,
      isOrganic,
      isHalal,
      isKosher,
      isVegan,
      isGlutenFree,
      nutritionalInfo,
      isOnPromotion,
      promotionEndsAt,
      // SEO
      metaTitle,
      metaDescription,
      metaKeywords,
      status,
      isFeatured,
      isNewArrival,
      // Scalable product
      isScalable,
      scaleUnit,
      pricePerUnit,
      minOrderQty,
      maxOrderQty,
      scaleStep,
      scalePresets,
      scaleWareCode,
      variations,
      warehouseProductId,
    } = req.body;

    // SALES / ACCOUNTANT can never write stock, and SALES may not create
    // products at all (the admin UI already blocks this — enforced here too).
    const creatorRole = req.user?.role;
    const isAdminCreator = creatorRole === "ADMIN";
    if (creatorRole === "SALES")
      throw new AppError("Your role cannot create products", 403);

    // Validate unique slug
    const existingSlug = await prisma.product.findUnique({ where: { slug } });
    if (existingSlug)
      throw new AppError("Product with this slug already exists", 409);

    // Validate unique SKU
    const existingSku = await prisma.product.findUnique({ where: { sku } });
    if (existingSku)
      throw new AppError("Product with this SKU already exists", 409);

    // Validate category exists
    if (categoryId) {
      const category = await prisma.category.findUnique({
        where: { id: categoryId },
      });
      if (!category) throw new NotFoundError("Category not found");
    }

    // Validate variation barcodes are unique (against other products' own
    // barcode, other products' variation barcodes, and duplicates within
    // this payload) — a barcode must resolve to exactly one scannable thing.
    // Non-admins never write stock directly: any dedicated preset stock is
    // dropped (the preset starts on the shared pool) and the product's own
    // initial stock is deferred to an approval request created below.
    const incomingVariations: any[] = (
      Array.isArray(variations) ? variations : []
    ).map((v: any) => (isAdminCreator ? v : { ...v, stockQuantity: null }));
    const requestedInitialStock: number = isAdminCreator
      ? 0
      : Number(stockQuantity) > 0
        ? Number(stockQuantity)
        : 0;
    await assertVariationBarcodesAvailable(incomingVariations);

    // Validate scale ware code is available — not database-enforced (see
    // the schema comment on Product.scaleWareCode), so this is the only
    // thing standing between two products claiming the same scale code.
    const normalizedWareCode = scaleWareCode?.trim() || null;
    if (normalizedWareCode) {
      const existing = await prisma.product.findFirst({
        where: { scaleWareCode: normalizedWareCode },
      });
      if (existing) {
        throw new AppError(
          `Scale ware code "${normalizedWareCode}" is already linked to "${existing.name}"`,
          409,
        );
      }
    }

    // Optional: created from a warehouse suggestion. Only a link back to it; nothing else is shared.
    let linkedWarehouseId: string | undefined;
    if (warehouseProductId) {
      const w = /^[a-f0-9]{24}$/i.test(String(warehouseProductId)) ? await prisma.warehouseProduct.findUnique({ where: { id: String(warehouseProductId) }, select: { id: true } }) : null;
      if (!w) return next(new AppError("That warehouse product no longer exists", 400));
      linkedWarehouseId = w.id;
    }

    // Create product with all fields including SEO
    const product = await prisma.product.create({
      data: {
        warehouseProductId: linkedWarehouseId,
        name,
        slug,
        description: description || "",
        shortDescription,
        sku,
        // Canonical form — a stray ".00"/whitespace here makes the product unscannable.
        barcode: normalizeBarcode(barcode),
        price,
        comparePrice,
        costPrice,
        trackInventory: trackInventory ?? true,
        stockQuantity: isAdminCreator ? (stockQuantity ?? 0) : 0,
        lowStockThreshold: lowStockThreshold ?? 10,
        allowBackorder: allowBackorder ?? false,
        images: images ?? [],
        videos: videos ?? [],
        categoryId,
        brandId,
        tags: tags ?? [],
        weight,
        length,
        width,
        height,
        // Grocery-specific fields
        netWeight,
        packageSize,
        unitsPerCarton: unitsPerCarton ? Number(unitsPerCarton) : undefined,
        origin,
        ingredients,
        allergens: allergens ?? [],
        storageInstructions,
        shelfLifeDays: shelfLifeDays ? Number(shelfLifeDays) : undefined,
        servingSize,
        servingsPerPack,
        naifdaNumber,
        requiresRefrigeration: requiresRefrigeration ?? false,
        requiresFreezing: requiresFreezing ?? false,
        isOrganic: isOrganic ?? false,
        isHalal: isHalal ?? false,
        isKosher: isKosher ?? false,
        isVegan: isVegan ?? false,
        isGlutenFree: isGlutenFree ?? false,
        nutritionalInfo: nutritionalInfo ?? undefined,
        isOnPromotion: isOnPromotion ?? false,
        promotionEndsAt: promotionEndsAt
          ? new Date(promotionEndsAt)
          : undefined,
        // SEO fields
        metaTitle,
        metaDescription,
        metaKeywords,
        status: status ?? "DRAFT",
        isFeatured: isFeatured ?? false,
        isNewArrival: isNewArrival ?? false,
        // Scalable product fields
        isScalable: isScalable ?? false,
        scaleUnit: scaleUnit ?? null,
        pricePerUnit: pricePerUnit ?? null,
        minOrderQty: minOrderQty ?? null,
        maxOrderQty: maxOrderQty ?? null,
        scaleStep: scaleStep ?? null,
        scaleWareCode: normalizedWareCode,
        scalePresets: scalePresets ?? [],
        // Structured variations (dynamic per-preset pricing + stock)
        variations: incomingVariations.length
          ? { create: incomingVariations.map(toVariationCreateInput) }
          : undefined,
      },
      include: { category: true, brand: true, variations: true },
    });

    // Non-admin creator asked for initial stock → queue it for approval
    // instead of writing it (same pattern as the CSV import path).
    if (!isAdminCreator && requestedInitialStock > 0 && req.user?.userId) {
      const requester = await prisma.user.findUnique({
        where: { id: req.user.userId },
        select: { name: true },
      });
      await prisma.stockApprovalRequest.create({
        data: {
          productId: product.id,
          productName: product.name,
          productSku: product.sku,
          requestedBy: req.user.userId,
          requestedByName: requester?.name || "Staff",
          currentQty: 0,
          requestedQty: requestedInitialStock,
          reason: `Initial stock for new product by ${requester?.name || "staff"} (${req.user.role})`,
          source: "PRODUCT_FORM",
          status: "PENDING",
        },
      });
    }

    // Log inventory if initial stock provided (admin only — non-admin initial
    // stock is logged when its approval request is approved)
    if (isAdminCreator && stockQuantity && stockQuantity > 0) {
      const creator = (req as AuthRequest).user?.userId
        ? await prisma.user.findUnique({
            where: { id: (req as AuthRequest).user!.userId },
            select: { name: true },
          })
        : null;

      await prisma.inventoryLog.create({
        data: {
          productId: product.id,
          type: "PURCHASE",
          quantity: stockQuantity,
          previousQty: 0,
          newQty: stockQuantity,
          reason: "Initial stock",
          performedBy: (req as AuthRequest).user?.userId,
          performedByName: creator?.name,
        },
      });
    }

    logActivity({
      userId: (req as AuthRequest).user?.userId,
      action: "create product",
      entity: "product",
      entityId: product.id,
      metadata: {
        name: product.name,
        sku: product.sku,
        status: product.status,
      },
      req,
    });

    res.status(201).json({
      success: true,
      message: "Product created successfully",
      data: { product },
    });
  } catch (error) {
    next(error);
  }
};

// PUT /api/v1/products/:id
export const updateProduct = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
) => {
  try {
    const id = req.params.id as string;

    const product = await prisma.product.findUnique({ where: { id } });
    if (!product) throw new NotFoundError("Product not found");

    const {
      slug,
      sku,
      categoryId,
      brandId,
      variations,
      scaleWareCode,
      ...rest
    } = req.body;

    // Security: only admins can directly set stockQuantity via this endpoint.
    // MANAGER/STAFF must go through the stock-approval workflow, and
    // SALES/ACCOUNTANT cannot change stock at all.
    const isAdminCaller = req.user?.role === "ADMIN";
    // Pulled out of `rest` so it is applied explicitly (and logged) AFTER
    // variation transfers, never silently spread into the generic update.
    const requestedAdminStock: number | undefined =
      isAdminCaller &&
      rest.stockQuantity !== undefined &&
      rest.stockQuantity !== null &&
      rest.stockQuantity !== ""
        ? Number(rest.stockQuantity)
        : undefined;
    delete rest.stockQuantity;

    // Same canonicalisation as create — see utils/barcode.ts. Only touch the
    // field when the client actually sent it.
    if (rest.barcode !== undefined) {
      rest.barcode = normalizeBarcode(rest.barcode);
    }
    if (requestedAdminStock !== undefined && !(requestedAdminStock >= 0))
      throw new AppError("Stock quantity cannot be negative", 400);

    // If a new images array is supplied, delete any URLs that were removed
    if (Array.isArray(rest.images) && product.images.length > 0) {
      const newImageSet = new Set(rest.images as string[]);
      const removedImages = product.images.filter(
        (img) => !newImageSet.has(img),
      );
      if (removedImages.length > 0) {
        await deleteCloudinaryImages(removedImages);
      }
    }

    // Validate slug if changed
    if (slug && slug !== product.slug) {
      const existing = await prisma.product.findFirst({
        where: { slug, NOT: { id } },
      });
      if (existing) throw new AppError("Slug already in use", 409);
    }

    // Validate SKU if changed
    if (sku && sku !== product.sku) {
      const existing = await prisma.product.findFirst({
        where: { sku, NOT: { id } },
      });
      if (existing) throw new AppError("SKU already in use", 409);
    }

    // Validate scale ware code if changed — same pattern as slug/sku above.
    // Not enforced at the database level (see the schema comment on
    // Product.scaleWareCode for why: Prisma+MongoDB can't create a sparse
    // unique index, and this field is null on virtually every product).
    const normalizedWareCode =
      scaleWareCode !== undefined ? scaleWareCode?.trim() || null : undefined;
    if (normalizedWareCode && normalizedWareCode !== product.scaleWareCode) {
      const existing = await prisma.product.findFirst({
        where: { scaleWareCode: normalizedWareCode, NOT: { id } },
      });
      if (existing) {
        throw new AppError(
          `Scale ware code "${normalizedWareCode}" is already linked to "${existing.name}"`,
          409,
        );
      }
    }

    // ── Variations (structured presets) ─────────────────────────────────────
    // `variations` never gets spread into the Prisma `update` call directly —
    // a raw array isn't valid nested-write syntax. applyProductVariations
    // diffs it against what's currently stored and writes exactly the
    // difference. Sent as `undefined` (field simply absent from the body),
    // variations are left untouched entirely.
    if (variations !== undefined) {
      let incoming: VariationInput[] = Array.isArray(variations)
        ? variations
        : [];
      if (!isAdminCaller) {
        // Non-admins can't change any preset's stock: existing presets keep
        // their stored dedicated stock (whatever the client sent is ignored)
        // and new presets start on the shared pool. Otherwise this endpoint
        // would be a back door around the approval workflow — and a
        // dedicated-stock change also moves the shared pool.
        const stored = await prisma.productVariation.findMany({
          where: { productId: id },
          select: { id: true, stockQuantity: true },
        });
        const storedStock = new Map(stored.map((v) => [v.id, v.stockQuantity]));
        incoming = incoming.map((v) => ({
          ...v,
          stockQuantity: v.id ? (storedStock.get(v.id) ?? null) : null,
        }));
      }
      const actor = req.user?.userId
        ? await prisma.user.findUnique({
            where: { id: req.user.userId },
            select: { name: true },
          })
        : null;
      await applyProductVariations(id, incoming, {
        id: req.user?.userId,
        name: actor?.name,
      });
    }

    // Admin stock change (only present when the admin actually changed it).
    // Applied after variation transfers so an explicit admin number always
    // wins, and recorded in the inventory log like every other stock change.
    if (requestedAdminStock !== undefined) {
      const live = await prisma.product.findUnique({
        where: { id },
        select: { stockQuantity: true },
      });
      const liveQty = live?.stockQuantity ?? 0;
      if (liveQty !== requestedAdminStock) {
        const actor = req.user?.userId
          ? await prisma.user.findUnique({
              where: { id: req.user.userId },
              select: { name: true },
            })
          : null;
        await prisma.$transaction([
          prisma.product.update({
            where: { id },
            data: { stockQuantity: requestedAdminStock },
          }),
          prisma.inventoryLog.create({
            data: {
              productId: id,
              type: "ADJUSTMENT",
              quantity: Math.abs(requestedAdminStock - liveQty),
              previousQty: liveQty,
              newQty: requestedAdminStock,
              reason: "Product form edit by admin",
              reference: `admin:${req.user?.userId}`,
              performedBy: req.user?.userId,
              performedByName: actor?.name || "Admin",
            },
          }),
        ]);
      }
    }

    // Update product with all fields (stockQuantity is handled above)
    const updated = await prisma.product.update({
      where: { id },
      data: {
        ...rest,
        ...(slug && { slug }),
        ...(sku && { sku }),
        // category/brand are relations — Prisma rejects a bare
        // `categoryId`/`brandId` scalar on .update() for this schema
        // ("Unknown argument categoryId. Did you mean category?"), so they
        // go through explicit connect/disconnect instead of a plain field
        // assignment. This was silently broken before (any save that
        // changed a product's category, or cleared its brand, would have
        // thrown this exact error) — fixed here, and the same fix is
        // mirrored in the CSV import path in export.controller.ts.
        ...(categoryId && { category: { connect: { id: categoryId } } }),
        ...(brandId !== undefined && {
          brand: brandId ? { connect: { id: brandId } } : { disconnect: true },
        }),
        ...(normalizedWareCode !== undefined && {
          scaleWareCode: normalizedWareCode,
        }),
      },
      include: { category: true, brand: true, variations: true },
    });

    logActivity({
      userId: (req as AuthRequest).user?.userId,
      action: "update product",
      entity: "product",
      entityId: updated.id,
      metadata: {
        name: updated.name,
        sku: updated.sku,
        changedFields: Object.keys(rest),
      },
      req,
    });

    res.status(200).json({
      success: true,
      message: "Product updated successfully",
      data: { product: updated },
    });
  } catch (error) {
    next(error);
  }
};

// ── Related-records snapshot ──────────────────────────────────────────────
// Every record type still attached to a product, counted up so whoever is
// deciding whether to hard-delete it — the requester, the approving admin,
// and anyone reading the request afterwards — can see the full blast
// radius first. Order/POS order line items are NOT cascade-deleted (they
// keep their own productName/productSku snapshot for historical order
// display), so those counts are the most important ones to surface: they
// won't be removed, they'll just point at a product that no longer exists.
export async function getProductRelatedRecords(productId: string) {
  const [
    reviews,
    orderItems,
    posOrderItems,
    cartItems,
    wishlistItems,
    inventoryLogs,
    stockApprovals,
    variations,
  ] = await Promise.all([
    prisma.review.count({ where: { productId } }),
    prisma.orderItem.count({ where: { productId } }),
    prisma.pOSOrderItem.count({ where: { productId } }),
    prisma.cartItem.count({ where: { productId } }),
    prisma.wishlistItem.count({ where: { productId } }),
    prisma.inventoryLog.count({ where: { productId } }),
    prisma.stockApprovalRequest.count({ where: { productId } }),
    prisma.productVariation.count({ where: { productId } }),
  ]);

  return {
    reviews,
    orderItems,
    posOrderItems,
    cartItems,
    wishlistItems,
    inventoryLogs,
    stockApprovals,
    variations,
    // Order/POS history is the one stakeholders actually need a warning
    // about — those rows survive the delete but lose their live product
    // link. Everything else (reviews, cart/wishlist lines, variations,
    // logs, pending stock approvals) is cascade-deleted with the product.
    hasOrderHistory: orderItems > 0 || posOrderItems > 0,
  };
}

// GET /api/v1/products/:id/related-records
// Any staff-side role with product access can preview what a hard delete
// would take down before requesting or performing one.
export const getProductRelatedRecordsSummary = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
) => {
  try {
    const id = req.params.id as string;
    const product = await prisma.product.findUnique({
      where: { id },
      select: { id: true, name: true, sku: true },
    });
    if (!product) throw new NotFoundError("Product not found");

    const relatedRecords = await getProductRelatedRecords(id);

    res.status(200).json({ success: true, data: { product, relatedRecords } });
  } catch (error) {
    next(error);
  }
};

// ── Shared hard-delete execution ─────────────────────────────────────────
// Used by both the direct admin delete (deleteProduct) and by an admin
// approving a pending delete request (approveProductDeleteRequest) — the
// actual cascade-delete + image cleanup is identical either way, only
// *who* is allowed to trigger it (and whether an approval hop is required
// first) differs. Mirrors executeVoidOrder in pos.controller.ts.
const executeProductDelete = async (id: string) => {
  const product = await prisma.product.findUnique({ where: { id } });
  if (!product) throw new NotFoundError("Product not found");

  // Snapshot related records BEFORE deleting — this is what gets logged
  // and, for the approval path, stored back onto the request record so
  // the final counts (not just the counts at request time) are on file.
  const relatedRecords = await getProductRelatedRecords(id);

  // Delete all product images from Cloudinary before removing the DB record
  if (product.images && product.images.length > 0) {
    await deleteCloudinaryImages(product.images);
  }

  await prisma.product.delete({ where: { id } });

  return { product, relatedRecords };
};

// DELETE /api/v1/products/:id
// ADMIN-ONLY (also enforced by the `adminOnly` route middleware — the check
// here is defense-in-depth). STAFF and MANAGER must use requestProductDelete
// below instead, and wait for an admin to approve it.
export const deleteProduct = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
) => {
  try {
    if (req.user?.role !== "ADMIN") {
      throw new AppError(
        "Only an admin can delete a product directly. Please request approval from an admin instead.",
        403,
      );
    }
    const id = req.params.id as string;

    const { product, relatedRecords } = await executeProductDelete(id);

    logActivity({
      userId: req.user?.userId,
      action: "delete product",
      entity: "product",
      entityId: id,
      metadata: { name: product.name, sku: product.sku, relatedRecords },
      req,
    });

    res
      .status(200)
      .json({ success: true, message: "Product deleted successfully" });
  } catch (error) {
    next(error);
  }
};

// ============================================
// PRODUCT HARD-DELETE APPROVAL WORKFLOW
// ============================================
// Non-admin roles (STAFF, MANAGER) can't hard-delete a product directly —
// they submit a request here that sits PENDING until an admin approves or
// rejects it. Mirrors the POS void-request flow in pos.controller.ts.

// POST /api/v1/products/:id/delete-request
export const requestProductDelete = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
) => {
  try {
    if (req.user?.role === "ADMIN") {
      throw new AppError(
        "Admins can delete this product directly — no approval request needed.",
        400,
      );
    }

    const id = req.params.id as string;
    const { reason } = req.body;
    if (!reason || !String(reason).trim()) {
      throw new AppError(
        "A reason is required to request a product deletion",
        400,
      );
    }

    const product = await prisma.product.findUnique({ where: { id } });
    if (!product) throw new NotFoundError("Product not found");

    const existingPending = await prisma.productDeleteApprovalRequest.findFirst(
      { where: { productId: id, status: "PENDING" } },
    );
    if (existingPending) {
      throw new AppError(
        "A delete request for this product is already pending admin approval",
        400,
      );
    }

    const user = await prisma.user.findUnique({
      where: { id: req.user!.userId },
    });
    if (!user) throw new NotFoundError("User not found");

    const relatedRecords = await getProductRelatedRecords(id);

    const [request] = await prisma.$transaction([
      prisma.productDeleteApprovalRequest.create({
        data: {
          productId: id,
          productName: product.name,
          productSku: product.sku,
          requestedBy: req.user!.userId,
          requestedByName: user.name,
          requestedByRole: req.user!.role,
          reason: String(reason).trim(),
          relatedRecords,
          status: "PENDING",
        },
      }),
      // Freeze the product the moment a request goes in, not just once an
      // admin gets to it — this is what actually hides it from the
      // storefront/POS while the request is pending (see getProducts,
      // getProduct, createPOSOrder).
      prisma.product.update({
        where: { id },
        data: { pendingDeleteRequest: true },
      }),
    ]);

    // Notify admin notification emails (fire-and-forget)
    prisma.siteSetting
      .findFirst()
      .then((cfg) => {
        const adminEmails: string[] =
          (cfg as any)?.adminNotificationEmails ?? [];
        if (adminEmails.length === 0) return;
        sendAdminProductDeleteRequestEmail(adminEmails, {
          productName: product.name,
          productSku: product.sku,
          requestedBy: user.name,
          requestedByRole: req.user!.role,
          reason: String(reason).trim(),
          relatedRecords,
          requestId: request.id,
        }).catch((err) =>
          console.error(
            "[email] Product delete request notification failed:",
            err,
          ),
        );
      })
      .catch(() => {});

    logActivity({
      userId: req.user!.userId,
      action: "request product delete",
      entity: "product",
      entityId: id,
      metadata: {
        name: product.name,
        sku: product.sku,
        reason,
        relatedRecords,
      },
      req,
    });

    res.status(201).json({
      success: true,
      message: "Delete request submitted — awaiting admin approval",
      data: { request },
    });
  } catch (error) {
    next(error);
  }
};

// GET /api/v1/products/:id/delete-request
// Returns the most recent delete request for this product (or null) so the
// product edit/list UI can show a pending/approved/rejected banner instead
// of the delete/request button.
export const getProductDeleteRequestStatus = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
) => {
  try {
    const id = req.params.id as string;
    const request = await prisma.productDeleteApprovalRequest.findFirst({
      where: { productId: id },
      orderBy: { createdAt: "desc" },
    });
    res.status(200).json({ success: true, data: { request: request || null } });
  } catch (error) {
    next(error);
  }
};

// GET /api/v1/products/delete-requests
// Admin-only — the approval queue, mirrors getVoidRequests.
export const getProductDeleteRequests = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
) => {
  try {
    const { status, search, page = "1", limit = "20" } = req.query;

    const where: any = {};
    if (status) where.status = status;
    if (search) {
      where.OR = [
        { productName: { contains: search as string, mode: "insensitive" } },
        { productSku: { contains: search as string, mode: "insensitive" } },
        {
          requestedByName: { contains: search as string, mode: "insensitive" },
        },
      ];
    }

    const skip = (Number(page) - 1) * Number(limit);
    const [requests, total] = await Promise.all([
      prisma.productDeleteApprovalRequest.findMany({
        where,
        orderBy: { createdAt: "desc" },
        skip,
        take: Number(limit),
      }),
      prisma.productDeleteApprovalRequest.count({ where }),
    ]);

    res.status(200).json({
      success: true,
      data: {
        requests,
        pagination: {
          page: Number(page),
          limit: Number(limit),
          total,
          totalPages: Math.ceil(total / Number(limit)),
        },
      },
    });
  } catch (error) {
    next(error);
  }
};

// GET /api/v1/products/delete-requests/pending-count
export const getProductDeleteRequestsPendingCount = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
) => {
  try {
    const count = await prisma.productDeleteApprovalRequest.count({
      where: { status: "PENDING" },
    });
    res.status(200).json({ success: true, data: { count } });
  } catch (error) {
    next(error);
  }
};

// GET /api/v1/products/delete-requests/:id
// Admin-only — full detail view for the review page, including a FRESH
// related-records count (the product may have accumulated more orders/
// reviews/etc. since the request was first submitted).
export const getProductDeleteRequest = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
) => {
  try {
    const id = req.params.id as string;
    const request = await prisma.productDeleteApprovalRequest.findUnique({
      where: { id },
    });
    if (!request) throw new NotFoundError("Delete request not found");

    // The product may already be gone (request approved & product deleted
    // earlier) — that's fine, we just fall back to the stored snapshot.
    const currentRelatedRecords = await getProductRelatedRecords(
      request.productId,
    ).catch(() => null);

    res.status(200).json({
      success: true,
      data: {
        request,
        currentRelatedRecords: currentRelatedRecords ?? request.relatedRecords,
      },
    });
  } catch (error) {
    next(error);
  }
};

// PUT /api/v1/products/delete-requests/:id/approve
// Admin-only — approves the request AND performs the actual hard delete in
// one step.
type ApprovalVia = "app" | "email-link";

// Shared by the in-app handlers and the email-link flow.
export const approveProductDeleteCore = async (
  id: string,
  actor: { id: string; name: string },
  reviewNote?: string,
  via: ApprovalVia = "app",
  req?: Request,
) => {
  const request = await prisma.productDeleteApprovalRequest.findUnique({
    where: { id },
  });
  if (!request) throw new NotFoundError("Delete request not found");
  if (request.status !== "PENDING") {
    throw new AppError("Request is no longer pending", 400);
  }

  // Perform the actual hard delete — will throw (and leave the request
  // PENDING) if the product was already deleted by some other path.
  const { relatedRecords } = await executeProductDelete(request.productId);

  const updated = await prisma.productDeleteApprovalRequest.update({
    where: { id },
    data: {
      status: "APPROVED",
      reviewedBy: actor.id,
      reviewedByName: actor.name,
      reviewedAt: new Date(),
      reviewNote,
      relatedRecords, // refresh with the counts as of the actual delete
    },
  });

  logActivity({
    userId: actor.id,
    action: "approve product delete request",
    entity: "product",
    entityId: request.productId,
    metadata: {
      name: request.productName,
      sku: request.productSku,
      requestedByName: request.requestedByName,
      reviewNote,
      relatedRecords,
      via,
    },
    req,
  });
  return updated;
};

export const rejectProductDeleteCore = async (
  id: string,
  actor: { id: string; name: string },
  reviewNote?: string,
  via: ApprovalVia = "app",
  req?: Request,
) => {
  const request = await prisma.productDeleteApprovalRequest.findUnique({
    where: { id },
  });
  if (!request) throw new NotFoundError("Delete request not found");
  if (request.status !== "PENDING") {
    throw new AppError("Request is no longer pending", 400);
  }

  const updated = await prisma.productDeleteApprovalRequest.update({
    where: { id },
    data: {
      status: "REJECTED",
      reviewedBy: actor.id,
      reviewedByName: actor.name,
      reviewedAt: new Date(),
      reviewNote,
    },
  });

  // Unfreeze — the product goes back to normal storefront/POS
  // visibility now that the request is no longer pending. Guarded in
  // case the product was itself removed by some other path in the
  // meantime (rare, but this rejection should still succeed either way).
  await prisma.product
    .update({
      where: { id: request.productId },
      data: { pendingDeleteRequest: false },
    })
    .catch(() => null);

  logActivity({
    userId: actor.id,
    action: "reject product delete request",
    entity: "product",
    entityId: request.productId,
    metadata: {
      name: request.productName,
      sku: request.productSku,
      reviewNote,
      via,
    },
    req,
  });
  return updated;
};

// PUT /api/v1/products/delete-requests/:id/approve
// Admin-only — approves the request AND performs the actual hard delete in
// one step.
export const approveProductDeleteRequest = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
) => {
  try {
    const id = req.params.id as string;
    const { reviewNote } = req.body;
    const admin = await prisma.user.findUnique({
      where: { id: req.user!.userId },
    });
    const updated = await approveProductDeleteCore(
      id,
      { id: req.user!.userId, name: admin?.name as string },
      reviewNote,
      "app",
      req,
    );
    res.status(200).json({
      success: true,
      message: "Delete request approved — product permanently deleted",
      data: { request: updated },
    });
  } catch (error) {
    next(error);
  }
};

// PUT /api/v1/products/delete-requests/:id/reject
export const rejectProductDeleteRequest = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
) => {
  try {
    const id = req.params.id as string;
    const { reviewNote } = req.body;
    const admin = await prisma.user.findUnique({
      where: { id: req.user!.userId },
    });
    const updated = await rejectProductDeleteCore(
      id,
      { id: req.user!.userId, name: admin?.name as string },
      reviewNote,
      "app",
      req,
    );
    res.status(200).json({
      success: true,
      message: "Delete request rejected",
      data: { request: updated },
    });
  } catch (error) {
    next(error);
  }
};

// GET /api/v1/products/featured
export const getFeaturedProducts = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const { limit = "8" } = req.query;

    const products = await prisma.product.findMany({
      where: { isFeatured: true, status: "ACTIVE", pendingDeleteRequest: { not: true } },
      take: Number(limit),
      include: {
        category: { select: { id: true, name: true, slug: true } },
        brand: { select: { id: true, name: true, logo: true } },
        _count: { select: { reviews: true } },
      },
      orderBy: { createdAt: "desc" },
    });

    res.status(200).json({ success: true, data: { products } });
  } catch (error) {
    next(error);
  }
};

// GET /api/v1/products/new-arrivals
export const getNewArrivals = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const { limit = "8" } = req.query;

    const products = await prisma.product.findMany({
      where: { isNewArrival: true, status: "ACTIVE", pendingDeleteRequest: { not: true } },
      take: Number(limit),
      include: {
        category: { select: { id: true, name: true, slug: true } },
        brand: { select: { id: true, name: true, logo: true } },
        _count: { select: { reviews: true } },
      },
      orderBy: { createdAt: "desc" },
    });

    res.status(200).json({ success: true, data: { products } });
  } catch (error) {
    next(error);
  }
};

// PUT /api/v1/products/:id/inventory
export const updateInventory = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
) => {
  try {
    // This endpoint writes stock immediately with no approval step — unlike
    // the product-form and Inventory page, which route staff/sales changes
    // through /stock-approvals. Restricting it to admins keeps that the
    // ONLY path for anyone else to change stock, whether product-level or
    // a specific preset's dedicated stock.
    if (req.user?.role !== "ADMIN") {
      throw new AppError(
        "Only admins can adjust inventory directly. Submit a stock change request instead.",
        403,
      );
    }

    const id = req.params.id as string;
    const { type, quantity, reason, variationId } = req.body;

    const product = await prisma.product.findUnique({ where: { id } });
    if (!product) throw new NotFoundError("Product not found");

    // ── Dedicated variation stock adjustment ─────────────────────────────
    // If a variationId is supplied AND that variation tracks its own
    // dedicated stock, adjust the variation's stockQuantity instead of the
    // shared product pool — keeping the two fully independent, as intended.
    if (variationId) {
      const variation = await prisma.productVariation.findFirst({
        where: { id: variationId, productId: id },
      });
      if (!variation) throw new NotFoundError("Product variation not found");
      if (variation.stockQuantity === null) {
        throw new AppError(
          `"${variation.label}" uses shared stock — adjust the base product's stock instead, or switch it to dedicated stock first`,
          400,
        );
      }

      const prevVarQty = variation.stockQuantity;
      let newVarQty: number;
      if (type === "PURCHASE" || type === "RETURN") {
        newVarQty = prevVarQty + quantity;
      } else if (type === "SALE" || type === "ADJUSTMENT") {
        newVarQty = prevVarQty - quantity;
        if (newVarQty < 0) throw new AppError("Insufficient stock", 400);
      } else {
        newVarQty = quantity;
      }

      const actor = req.user?.userId
        ? await prisma.user.findUnique({
            where: { id: req.user.userId },
            select: { name: true },
          })
        : null;

      const [updatedVariation] = await prisma.$transaction([
        prisma.productVariation.update({
          where: { id: variationId },
          data: { stockQuantity: newVarQty },
        }),
        prisma.inventoryLog.create({
          data: {
            productId: id,
            type,
            quantity,
            previousQty: prevVarQty,
            newQty: newVarQty,
            reason,
            variationId,
            variationLabel: variation.label,
            stockMode: "DEDICATED",
            performedBy: req.user?.userId,
            performedByName: actor?.name,
          },
        }),
      ]);

      return res.status(200).json({
        success: true,
        message: "Variation inventory updated",
        data: { variation: updatedVariation },
      });
    }

    const previousQty = product.stockQuantity;
    let newQty: number;

    if (type === "PURCHASE" || type === "RETURN") {
      newQty = previousQty + quantity;
    } else if (type === "SALE" || type === "ADJUSTMENT") {
      newQty = previousQty - quantity;
      if (newQty < 0 && !product.allowBackorder)
        throw new AppError("Insufficient stock", 400);
    } else {
      newQty = quantity;
    }

    const actor = req.user?.userId
      ? await prisma.user.findUnique({
          where: { id: req.user.userId },
          select: { name: true },
        })
      : null;

    const [updated] = await prisma.$transaction([
      prisma.product.update({
        where: { id },
        data: {
          stockQuantity: newQty,
          status: newQty <= 0 ? "OUT_OF_STOCK" : "ACTIVE",
        },
      }),
      prisma.inventoryLog.create({
        data: {
          productId: id,
          type,
          quantity,
          previousQty,
          newQty,
          reason,
          performedBy: req.user?.userId,
          performedByName: actor?.name,
        },
      }),
    ]);

    res.status(200).json({
      success: true,
      message: "Inventory updated",
      data: { product: updated },
    });
  } catch (error) {
    next(error);
  }
};

// GET /api/v1/products
// ── Slug-to-ID resolver helpers ───────────────────────────────────────────────
// Accepts either a MongoDB ObjectId OR a slug string.  Returns the resolved ID.
async function resolveCategoryId(value: string): Promise<string | null> {
  const isObjectId = /^[a-f\d]{24}$/i.test(value);
  if (isObjectId) return value;
  const cat = await prisma.category.findUnique({
    where: { slug: value },
    select: { id: true },
  });
  return cat?.id ?? null;
}

async function resolveBrandId(value: string): Promise<string | null> {
  const isObjectId = /^[a-f\d]{24}$/i.test(value);
  if (isObjectId) return value;
  const brand = await prisma.brand.findUnique({
    where: { slug: value },
    select: { id: true },
  });
  return brand?.id ?? null;
}

export const getProducts = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
) => {
  try {
    const {
      page = "1",
      limit = "12",
      search,
      categoryId,
      categorySlug,
      brandId,
      brandSlug,
      minPrice,
      maxPrice,
      inStock,
      isFeatured,
      isNewArrival,
      isOnPromotion,
      barcode,
      status = "ACTIVE",
      sort = "newest",
      tags,
      includeFrozen,
      scaleLinked,
    } = req.query;

    const skip = (Number(page) - 1) * Number(limit);

    const where: any = {};

    // Respect status filter — omit clause entirely for "all" to fetch every status
    const statusUpper = (status as string | undefined)?.toUpperCase();
    if (statusUpper && statusUpper !== "ALL") {
      where.status = statusUpper; // e.g. "ACTIVE", "DRAFT", "OUT_OF_STOCK"
    }
    // "all" or missing → no status filter → admin sees every product

    // ── Frozen (pending hard-delete) products ──────────────────────────
    // Hidden from the storefront and from POS by default. Only a
    // staff-side, authenticated caller that explicitly asks for them
    // (the admin product list, so it can show the "pending deletion"
    // label — see delete-requests workflow) gets them included; a public
    // shopper or the POS terminal's product search never passes this
    // flag, so they get the safe default regardless of what `status` is
    // requested. `{ not: true }` (not `{ equals: false }`) also matches
    // products that predate this field entirely — see schema.prisma.
    const isStaffCaller = !!req.user && STAFF_SIDE_ROLES.includes(req.user.role);
    if (!(includeFrozen === "true" && isStaffCaller)) {
      where.pendingDeleteRequest = { not: true };
    }

    if (search) {
      where.OR = [
        { name: { contains: search as string, mode: "insensitive" } },
        { description: { contains: search as string, mode: "insensitive" } },
        { sku: { contains: search as string, mode: "insensitive" } },
        { barcode: { contains: search as string, mode: "insensitive" } },
        { tags: { has: search as string } },
      ];
    }

    // ── Category: accepts categorySlug OR categoryId (ObjectId or slug) ───────
    const rawCategoryValue = (categorySlug || categoryId) as string | undefined;
    if (rawCategoryValue) {
      const resolvedCatId = await resolveCategoryId(rawCategoryValue);
      if (resolvedCatId) where.categoryId = resolvedCatId;
    }

    // ── Brand: accepts brandSlug OR brandId (comma-separated slugs or IDs) ────
    const rawBrandValue = (brandSlug || brandId) as string | undefined;
    if (rawBrandValue) {
      const rawBrandIds = rawBrandValue.split(",").filter(Boolean);
      const resolvedBrandIds = (
        await Promise.all(rawBrandIds.map(resolveBrandId))
      ).filter(Boolean) as string[];
      if (resolvedBrandIds.length === 1) {
        where.brandId = resolvedBrandIds[0];
      } else if (resolvedBrandIds.length > 1) {
        where.brandId = { in: resolvedBrandIds };
      }
    }
    if (minPrice || maxPrice) {
      where.price = {};
      if (minPrice) where.price.gte = Number(minPrice);
      if (maxPrice) where.price.lte = Number(maxPrice);
    }
    if (inStock === "true") where.stockQuantity = { gt: 0 };
    if (isFeatured === "true") where.isFeatured = true;
    if (isNewArrival === "true") where.isNewArrival = true;
    if (isOnPromotion === "true") where.isOnPromotion = true;
    // A barcode scan can match either the product's own barcode OR a
    // specific variation's dedicated barcode (e.g. scanning a pre-labeled
    // "500g Pack" sticker) — POS relies on this to add the right preset
    // directly instead of falling back to the base product.
    if (barcode) {
      // Match the canonical code AND the legacy "<code>.00" form, so a scan
      // still resolves for rows the cleanup script hasn't fixed yet.
      const codes = barcodeLookupVariants(barcode);
      const barcodeOr = [
        { barcode: { in: codes } },
        { variations: { some: { barcode: { in: codes } } } },
      ];
      // If a text `search` OR clause is already set, AND the two together
      // instead of clobbering it (barcode scans normally arrive alone, but
      // this keeps combined queries correct too).
      if (where.OR) {
        where.AND = [...(where.AND || []), { OR: where.OR }, { OR: barcodeOr }];
        delete where.OR;
      } else {
        where.OR = barcodeOr;
      }
    }
    if (tags) where.tags = { hasSome: (tags as string).split(",") };

    // ── Scale machine link ───────────────────────────────────────────────
    // scaleLinked=true → only products linked to the physical scale;
    // scaleLinked=false → only the rest (see lib/scaleFilter.ts).
    const scaleClauses = scaleLinkedClauses(scaleLinked);
    if (scaleClauses.length) {
      where.AND = [...(where.AND || []), ...scaleClauses];
    }

    // ── Sorting ──────────────────────────────────────────────────────────────
    let products: any[];
    let total: number;

    if (sort === "random") {
      // Use MongoDB $sample via raw aggregation — never loads all rows into memory
      const sampleSize = Number(limit);
      const [raw, totalCount] = await Promise.all([
        (prisma as any).$runCommandRaw({
          aggregate: "products",
          pipeline: [
            {
              $match: {
                status: "ACTIVE",
                // "random" sort is a storefront-only affordance (this
                // path already hardcodes status: "ACTIVE" regardless of
                // whatever the caller asked for) — always exclude
                // pending-delete-frozen products here, same as every
                // other public listing.
                pendingDeleteRequest: { $ne: true },
                ...(Object.keys(where).length > 1
                  ? { $expr: { $and: [] } }
                  : {}),
              },
            },
            { $sample: { size: sampleSize } },
            {
              $project: {
                _id: 1,
                name: 1,
                slug: 1,
                description: 1,
                shortDescription: 1,
                sku: 1,
                barcode: 1,
                price: 1,
                comparePrice: 1,
                costPrice: 1,
                trackInventory: 1,
                stockQuantity: 1,
                lowStockThreshold: 1,
                allowBackorder: 1,
                images: 1,
                videos: 1,
                categoryId: 1,
                brandId: 1,
                tags: 1,
                netWeight: 1,
                packageSize: 1,
                unitsPerCarton: 1,
                isOnPromotion: 1,
                status: 1,
                isFeatured: 1,
                isNewArrival: 1,
                viewCount: 1,
                salesCount: 1,
                createdAt: 1,
                updatedAt: 1,
              },
            },
          ],
          cursor: {},
        }),
        prisma.product.count({ where }),
      ]);

      total = totalCount;
      const rawProducts = (raw as any)?.cursor?.firstBatch ?? [];

      console.log(
        `[getProducts/random] raw sample count: ${rawProducts.length}`,
      );
      if (rawProducts.length > 0) {
        const sample = rawProducts[0];
        console.log(
          `[getProducts/random] sample _id type: ${typeof sample._id}, value:`,
          sample._id,
        );
        console.log(
          `[getProducts/random] sample categoryId type: ${typeof sample.categoryId}, value:`,
          sample.categoryId,
        );
        console.log(
          `[getProducts/random] sample brandId type: ${typeof sample.brandId}, value:`,
          sample.brandId,
        );
      }

      // MongoDB $runCommandRaw returns ObjectId fields as { $oid: "hexstring" } objects,
      // NOT plain strings. Calling .toString() on them gives "[object Object]".
      // We must extract the $oid property explicitly.
      const extractOid = (v: any): string | null => {
        if (!v) return null;
        if (typeof v === "string") return v; // already a string
        if (typeof v.$oid === "string") return v.$oid; // { $oid: "..." } shape
        return null;
      };

      // Resolve category + brand IDs correctly
      const catIds = [
        ...new Set(
          rawProducts.map((p: any) => extractOid(p.categoryId)).filter(Boolean),
        ),
      ] as string[];
      const brandIds = [
        ...new Set(
          rawProducts.map((p: any) => extractOid(p.brandId)).filter(Boolean),
        ),
      ] as string[];

      console.log(`[getProducts/random] catIds:`, catIds);
      console.log(`[getProducts/random] brandIds:`, brandIds);

      const [cats, brands] = await Promise.all([
        catIds.length
          ? prisma.category.findMany({
              where: { id: { in: catIds } },
              select: { id: true, name: true, slug: true },
            })
          : [],
        brandIds.length
          ? prisma.brand.findMany({
              where: { id: { in: brandIds } },
              select: { id: true, name: true, slug: true, logo: true },
            })
          : [],
      ]);

      console.log(
        `[getProducts/random] resolved cats: ${cats.length}, brands: ${brands.length}`,
      );

      const catMap = Object.fromEntries(cats.map((c) => [c.id, c]));
      const brandMap = Object.fromEntries(brands.map((b) => [b.id, b]));

      products = rawProducts.map((p: any) => {
        const id = extractOid(p._id);
        const catId = extractOid(p.categoryId);
        const brandId = extractOid(p.brandId);
        return {
          ...p,
          id,
          categoryId: catId,
          brandId,
          category: catId ? (catMap[catId] ?? null) : null,
          brand: brandId ? (brandMap[brandId] ?? null) : null,
          _count: { reviews: 0 },
        };
      });
    } else {
      // Normal sorting — run products + count in parallel
      const orderBy: any = {
        newest: { createdAt: "desc" },
        oldest: { createdAt: "asc" },
        "price-asc": { price: "asc" },
        "price-desc": { price: "desc" },
        "name-asc": { name: "asc" },
        "name-desc": { name: "desc" },
        popular: { salesCount: "desc" },
      }[sort as string] || { createdAt: "desc" };

      [products, total] = await Promise.all([
        prisma.product.findMany({
          where,
          skip,
          take: Number(limit),
          orderBy,
          include: {
            category: { select: { id: true, name: true, slug: true } },
            brand: { select: { id: true, name: true, slug: true, logo: true } },
            variations: {
              where: { isActive: true },
              orderBy: [{ sortOrder: "asc" }, { quantity: "asc" }],
            },
            _count: { select: { reviews: true } },
          },
        }),
        prisma.product.count({ where }),
      ]);
    }

    res.status(200).json({
      success: true,
      data: {
        // Compute stockStatus from live DB values — not stored in DB, derived here.
        products: products.map((p: any) => ({
          ...p,
          stockStatus:
            p.stockQuantity <= 0
              ? "OUT_OF_STOCK"
              : p.stockQuantity <= p.lowStockThreshold
                ? "LOW_STOCK"
                : "IN_STOCK",
        })),
        pagination: {
          page: Number(page),
          limit: Number(limit),
          total,
          totalPages: Math.ceil(total / Number(limit)),
          hasMore: skip + products.length < total,
        },
      },
    });
  } catch (error) {
    next(error);
  }
};
