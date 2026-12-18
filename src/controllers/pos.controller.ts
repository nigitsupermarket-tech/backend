// backend/src/controllers/pos.controller.ts
import {
  normalizeYmd,
  startOfDayWAT,
  endOfDayWAT,
  todayYmdWAT,
} from "../utils/dateRange";
import { Request, Response, NextFunction } from "express";
import prisma from "../config/database";
import { AppError, NotFoundError } from "../utils/appError";
import { AuthRequest } from "../middlewares/auth.middleware";
import { log as logActivity } from "../utils/activityLogger";
import { sendAdminVoidRequestEmail } from "../services/email.service";
import {
  runWithRetry,
  notifyOversold,
  type OversoldEvent,
} from "../lib/stockSafety";
import {
  findActiveVariation,
  resolveVariationLine,
  assertVariationStock,
} from "../lib/productVariation";

// ── helpers ──────────────────────────────────────────────────────────────────

const generatePOSOrderNumber = () => {
  const date = new Date();
  const yy = String(date.getFullYear()).slice(2);
  const mm = String(date.getMonth() + 1).padStart(2, "0");
  const dd = String(date.getDate()).padStart(2, "0");
  const rand = Math.floor(Math.random() * 9999)
    .toString()
    .padStart(4, "0");
  return `POS-${yy}${mm}${dd}-${rand}`;
};

const generateReceiptNumber = () => `RCT-${Date.now().toString().slice(-8)}`;

// ── POST /api/v1/pos/orders ───────────────────────────────────────────────────
export const createPOSOrder = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
) => {
  try {
    if (!req.user) throw new AppError("Authentication required", 401);
    const staffId = req.user.userId;

    // ── Require an open POS session ──────────────────────────────────────
    // ADMIN/MANAGER can ring up sales without opening a shift session (e.g.
    // covering a till briefly). Regular STAFF/SALES must have an open
    // session — this is what ties their sales to a shift for cash
    // reconciliation, and is what was missing for accounts like Patrick's
    // (15 completed sales with no session, so they never showed up
    // correctly on the POS Sessions page).
    //
    // `activeSessionId` is stored on the order itself (POSOrder.sessionId)
    // so session totals can be computed by an exact FK match instead of
    // guessing from a createdAt timestamp range.
    let activeSessionId: string | undefined;
    const openSession = await prisma.pOSSession.findFirst({
      where: { staffId, status: "OPEN" },
    });

    if (req.user.role !== "ADMIN" && req.user.role !== "MANAGER") {
      if (!openSession) {
        throw new AppError(
          "You must open a POS session before processing sales. Tap 'Open Session' to start your shift.",
          403,
        );
      }
    }
    activeSessionId = openSession?.id;

    const {
      items,
      subtotal,
      discountAmount,
      discountCode,
      total,
      paymentMethod,
      amountTendered,
      changeGiven,
      splitPayments,
      paymentReference,
      customerName,
      customerPhone,
      notes,
      // Set when this sale was rung up from a cart resumed off a hold — the
      // leftover draft (OPEN, or still SUSPENDED) gets deleted below.
      resumedFromOrderId,
    } = req.body;

    if (!items || items.length === 0) {
      throw new AppError("Order must have at least one item", 400);
    }

    // PERF FIX: fetch all products concurrently instead of one-by-one.
    // With 20+ items on a Nigerian network to Atlas, sequential awaits
    // were consuming several seconds before the transaction even opened —
    // contributing to (or causing) the 5000ms timeout that showed as
    // "Transaction already closed: A query cannot be executed on an
    // expired transaction." Running all lookups in parallel cuts this
    // phase from O(n × RTT) down to ~O(1 × RTT).
    const [products, staffUser] = await Promise.all([
      Promise.all(
        items.map((item: any) =>
          prisma.product.findUnique({
            where: { id: item.productId },
            include: { variations: true },
          }),
        ),
      ),
      // Snapshot the cashier's name onto every line item at sale time (see
      // processedByName on POSOrderItem) — same reasoning as
      // InventoryLog.performedByName: reports that need "who sold this"
      // per product/line shouldn't have to join through POSOrder -> User
      // (or lose that attribution if the user is ever removed later).
      prisma.user.findUnique({ where: { id: staffId }, select: { name: true } }),
    ]);
    const staffName = staffUser?.name || null;

    // Reject the whole sale if any item is a product currently frozen by
    // a pending hard-delete request — it shouldn't be sellable through
    // POS while that's outstanding (see requestProductDelete in
    // product.controller.ts). This is the server-side backstop: the POS
    // terminal's own product search/grid already excludes frozen
    // products from its results, so this only fires on a stale cached
    // grid, a barcode scan of something just frozen, or a direct API
    // call — but it must still be enforced here, not just hidden in the UI.
    const frozenItem = products.find((p) => p?.pendingDeleteRequest);
    if (frozenItem) {
      throw new AppError(
        `"${frozenItem.name}" is pending a deletion request and can't be sold right now.`,
        400,
      );
    }

    const validatedItems: any[] = [];
    // What actually gets written to POSOrderItem. Built server-side (not the
    // raw client `items`) so a selected variation's price/label/stock-mode
    // always reflects the authoritative product record, never a stale or
    // tampered client value.
    const preparedItems: any[] = [];
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      const product = products[i];
      if (!product)
        throw new NotFoundError(`Product ${item.productId} not found`);
      if (product.status !== "ACTIVE") {
        throw new AppError(`${product.name} is not currently available`, 400);
      }

      if (item.variationId) {
        // ── Structured preset/variation line (e.g. "500g Pack") ──────────
        const variation = findActiveVariation(product as any, item.variationId);
        const packCount = item.quantity > 0 ? item.quantity : 1;
        const resolved = resolveVariationLine(variation, packCount);
        assertVariationStock(
          product as any,
          variation,
          resolved,
          product.allowBackorder,
        );

        validatedItems.push({ product, item, variation, resolved });
        preparedItems.push({
          productId: item.productId,
          productName: item.productName,
          productSku: item.productSku,
          barcode: item.barcode ?? (variation as any).barcode ?? null,
          netWeight: item.netWeight ?? null,
          scaleUnit: product.scaleUnit ?? null,
          variationId: variation.id,
          variationLabel: variation.label,
          stockMode: resolved.stockMode,
          quantity: resolved.packCount,
          unitPrice: resolved.unitPrice,
          subtotal: resolved.subtotal,
          discountApplied: item.discountApplied ?? 0,
          processedById: staffId,
          processedByName: staffName,
        });
      } else {
        // ── Legacy fixed / free-form custom-weight line (unchanged) ──────
        if (product.trackInventory && product.stockQuantity < item.quantity) {
          // For scalable products, stockQuantity is in scale units (e.g. kg)
          const unit = product.isScalable
            ? ` ${product.scaleUnit || "unit"}`
            : "";
          throw new AppError(
            `Insufficient stock for ${product.name} (available: ${product.stockQuantity}${unit})`,
            400,
          );
        }
        validatedItems.push({ product, item });
        preparedItems.push({
          productId: item.productId,
          productName: item.productName,
          productSku: item.productSku,
          barcode: item.barcode ?? null,
          netWeight: item.netWeight ?? null,
          // Trust the server-side product record first, not whatever the
          // client happened to send — this is exactly the field that was
          // showing up empty in the Product Sales report for scalable
          // products sold through this free-weight path (see
          // buildProductSalesSection/buildProductSalesDetailSection in
          // report.controller.ts, which now also fall back to the live
          // product's scaleUnit for older rows missing this, but new
          // sales should just have it recorded correctly from the start).
          scaleUnit: product.scaleUnit ?? item.scaleUnit ?? null,
          quantity: item.quantity,
          unitPrice: item.unitPrice,
          subtotal: item.subtotal,
          discountApplied: item.discountApplied ?? 0,
          processedById: staffId,
          processedByName: staffName,
        });
      }
    }

    const posOrderNumber = generatePOSOrderNumber();
    const receiptNumber = generateReceiptNumber();

    // ── Order creation transaction ────────────────────────────────────────
    // PERF FIX: previously this looped through every cart item with two
    // sequential `await`s each (product.update + inventoryLog.create) inside
    // a single $transaction. With many items and a remote MongoDB connection
    // (Atlas/Neon over a Nigerian network), the cumulative round-trip time
    // could exceed Prisma's default 5000ms interactive-transaction timeout —
    // producing "Transaction already closed: A query cannot be executed on
    // an expired transaction" errors exactly like the one reported.
    //
    // Fix: (1) run all per-item updates concurrently with Promise.all instead
    // of sequentially, cutting wall-clock time roughly in half for
    // multi-item carts, and (2) explicitly raise the transaction's timeout
    // and maxWait as a safety margin for larger orders / slower networks.
    //
    // OVERSELLING SAFETY: stock was validated above, before this
    // transaction started — but two POS terminals (or a POS sale racing an
    // online order's payment confirmation) can both pass that check before
    // either one writes. Each decrement below is now a conditional
    // `updateMany` guarded on `stockQuantity: { gte: quantity }`, wrapped
    // in `runWithRetry` for MongoDB's transaction write-conflict semantics
    // — see lib/stockSafety.ts for the full explanation. A sale that loses
    // that race is already rung up and paid for at the register, so it's
    // floored at 0 and reported via `notifyOversold` rather than rejected.
    const { order: posOrder, events: oversoldEvents } = await runWithRetry(() =>
      prisma.$transaction(
        async (tx) => {
          const order = await tx.pOSOrder.create({
            data: {
              posOrderNumber,
              processedById: staffId,
              status: "COMPLETED",
              sessionId: activeSessionId ?? null,
              subtotal,
              discountAmount: discountAmount || 0,
              discountCode: discountCode || null,
              total,
              paymentMethod,
              amountTendered: amountTendered ?? null,
              changeGiven: changeGiven ?? null,
              splitPayments: splitPayments ?? undefined,
              paymentReference: paymentReference ?? null,
              customerName: customerName ?? null,
              customerPhone: customerPhone ?? null,
              notes: notes ?? null,
              receiptNumber,
              completedAt: new Date(),
              items: {
                create: preparedItems,
              },
            },
            include: { items: true },
          });

          // Run all per-item stock updates + inventory logs concurrently
          // instead of one-by-one — this is the main time saver for
          // multi-item carts. Each returns an OversoldEvent if its guarded
          // decrement lost the race, or null if it succeeded normally.
          const events = (
            await Promise.all(
              validatedItems
                .filter(({ product }) => product.trackInventory)
                .map(
                  async ({
                    product,
                    item,
                    variation,
                    resolved,
                  }): Promise<OversoldEvent | null> => {
                    if (variation && resolved) {
                      if (resolved.stockMode === "DEDICATED") {
                        // Dedicated stock — decrement the variation's own pack
                        // count, completely independent of the shared pool.
                        const prevQty = variation.stockQuantity ?? 0;
                        const result = await tx.productVariation.updateMany({
                          where: {
                            id: variation.id,
                            stockQuantity: { gte: resolved.packCount },
                          },
                          data: {
                            stockQuantity: { decrement: resolved.packCount },
                          },
                        });
                        if (result.count === 0) {
                          await tx.productVariation.update({
                            where: { id: variation.id },
                            data: { stockQuantity: 0 },
                          });
                          const shortfall =
                            resolved.packCount - Math.max(0, prevQty);
                          await tx.inventoryLog.create({
                            data: {
                              productId: product.id,
                              type: "OVERSOLD",
                              quantity: -resolved.packCount,
                              previousQty: prevQty,
                              newQty: 0,
                              reason: `⚠ Oversold — ${variation.label} (POS sale ${posOrderNumber}, only ${Math.max(0, prevQty)} of ${resolved.packCount} available)`,
                              reference: posOrderNumber,
                              variationId: variation.id,
                              variationLabel: variation.label,
                              stockMode: "DEDICATED",
                              performedBy: staffId,
                            },
                          });
                          return {
                            productId: product.id,
                            productName: product.name,
                            sku: product.sku,
                            shortfall: Math.max(0, shortfall),
                            unit: "pack(s)",
                            variationLabel: variation.label,
                            reference: posOrderNumber,
                            channel: "POS",
                          };
                        }
                        // Log the REAL before/after: read the stock after our own
                        // guarded decrement instead of trusting the pre-transaction
                        // snapshot (stale if another sale landed meanwhile).
                        const afterVar = await tx.productVariation.findUnique({
                          where: { id: variation.id },
                          select: { stockQuantity: true },
                        });
                        const newVarQty =
                          afterVar?.stockQuantity ?? prevQty - resolved.packCount;
                        await tx.inventoryLog.create({
                          data: {
                            productId: product.id,
                            type: "POS_SALE",
                            quantity: -resolved.packCount,
                            previousQty: newVarQty + resolved.packCount,
                            newQty: newVarQty,
                            reason: `POS sale — ${variation.label}`,
                            reference: posOrderNumber,
                            variationId: variation.id,
                            variationLabel: variation.label,
                            stockMode: "DEDICATED",
                            performedBy: staffId,
                          },
                        });
                        return null;
                      }
                      // Shared stock — deduct the equivalent base quantity (in
                      // scaleUnit) from the product's shared pool.
                      const sharedResult = await tx.product.updateMany({
                        where: {
                          id: product.id,
                          stockQuantity: { gte: resolved.baseQty },
                        },
                        data: {
                          stockQuantity: { decrement: resolved.baseQty },
                          salesCount: { increment: resolved.packCount },
                        },
                      });
                      if (sharedResult.count === 0) {
                        await tx.product.update({
                          where: { id: product.id },
                          data: {
                            stockQuantity: 0,
                            salesCount: { increment: resolved.packCount },
                          },
                        });
                        const shortfall =
                          resolved.baseQty - Math.max(0, product.stockQuantity);
                        await tx.inventoryLog.create({
                          data: {
                            productId: product.id,
                            type: "OVERSOLD",
                            quantity: -resolved.baseQty,
                            previousQty: product.stockQuantity,
                            newQty: 0,
                            reason: `⚠ Oversold — ${variation.label} (POS sale ${posOrderNumber}, only ${Math.max(0, product.stockQuantity)} of ${resolved.baseQty} available)`,
                            reference: posOrderNumber,
                            variationId: variation.id,
                            variationLabel: variation.label,
                            stockMode: "SHARED",
                            performedBy: staffId,
                          },
                        });
                        return {
                          productId: product.id,
                          productName: product.name,
                          sku: product.sku,
                          shortfall: Math.max(0, shortfall),
                          unit: product.scaleUnit || "unit(s)",
                          variationLabel: variation.label,
                          reference: posOrderNumber,
                          channel: "POS",
                        };
                      }
                      const afterShared = await tx.product.findUnique({
                        where: { id: product.id },
                        select: { stockQuantity: true },
                      });
                      const newSharedQty =
                        afterShared?.stockQuantity ??
                        product.stockQuantity - resolved.baseQty;
                      await tx.inventoryLog.create({
                        data: {
                          productId: product.id,
                          type: "POS_SALE",
                          quantity: -resolved.baseQty,
                          previousQty: newSharedQty + resolved.baseQty,
                          newQty: newSharedQty,
                          reason: `POS sale — ${variation.label}`,
                          reference: posOrderNumber,
                          variationId: variation.id,
                          variationLabel: variation.label,
                          stockMode: "SHARED",
                          performedBy: staffId,
                        },
                      });
                      return null;
                    }

                    // Legacy fixed / free-form custom-weight line — unchanged
                    // aside from the same guarded-decrement treatment.
                    const result = await tx.product.updateMany({
                      where: {
                        id: product.id,
                        stockQuantity: { gte: item.quantity },
                      },
                      data: {
                        stockQuantity: { decrement: item.quantity },
                        salesCount: { increment: item.quantity },
                      },
                    });
                    if (result.count === 0) {
                      await tx.product.update({
                        where: { id: product.id },
                        data: {
                          stockQuantity: 0,
                          salesCount: { increment: item.quantity },
                        },
                      });
                      const shortfall =
                        item.quantity - Math.max(0, product.stockQuantity);
                      await tx.inventoryLog.create({
                        data: {
                          productId: product.id,
                          type: "OVERSOLD",
                          quantity: -item.quantity,
                          previousQty: product.stockQuantity,
                          newQty: 0,
                          reason: `⚠ Oversold (POS sale ${posOrderNumber}, only ${Math.max(0, product.stockQuantity)} of ${item.quantity} available)`,
                          reference: posOrderNumber,
                          performedBy: staffId,
                        },
                      });
                      return {
                        productId: product.id,
                        productName: product.name,
                        sku: product.sku,
                        shortfall: Math.max(0, shortfall),
                        unit: product.isScalable
                          ? product.scaleUnit || "unit(s)"
                          : "unit(s)",
                        variationLabel: null,
                        reference: posOrderNumber,
                        channel: "POS",
                      };
                    }
                    const afterLegacy = await tx.product.findUnique({
                      where: { id: product.id },
                      select: { stockQuantity: true },
                    });
                    const newLegacyQty =
                      afterLegacy?.stockQuantity ??
                      product.stockQuantity - item.quantity;
                    await tx.inventoryLog.create({
                      data: {
                        productId: product.id,
                        type: "POS_SALE",
                        quantity: -item.quantity,
                        previousQty: newLegacyQty + item.quantity,
                        newQty: newLegacyQty,
                        reason: "POS sale",
                        reference: posOrderNumber,
                        performedBy: staffId,
                      },
                    });
                    return null;
                  },
                ),
            )
          ).filter((e): e is OversoldEvent => e !== null);

          if (discountCode) {
            await tx.discount.updateMany({
              where: { code: discountCode.toUpperCase() },
              data: { usageCount: { increment: 1 } },
            });
          }

          return { order, events };
        },
        {
          maxWait: 15_000, // time allowed waiting for a transaction slot
          timeout: 40_000, // time allowed for the transaction body to run
        },
      ),
    );

    await notifyOversold(oversoldEvents);

    // Remove the draft this sale replaced. Resuming a hold flips it to OPEN,
    // and the frontend used to "void" it afterwards — but voiding is
    // ADMIN-only, so for every other role that call failed silently and the
    // draft stayed OPEN forever (a ghost order in the POS list). A draft was
    // never charged and never touched stock, so it's simply deleted, exactly
    // like deleting a held order. Best-effort: the sale itself is already
    // committed, so a cleanup failure must never fail the request.
    if (typeof resumedFromOrderId === "string" && resumedFromOrderId) {
      try {
        const draft = await prisma.pOSOrder.findFirst({
          where: {
            id: resumedFromOrderId,
            status: { in: ["OPEN", "SUSPENDED"] },
          },
          select: { id: true },
        });
        if (draft) {
          await prisma.pOSOrderItem.deleteMany({
            where: { posOrderId: draft.id },
          });
          await prisma.pOSOrder.delete({ where: { id: draft.id } });
        }
      } catch (cleanupErr) {
        console.error("Failed to delete resumed POS draft:", cleanupErr);
      }
    }

    logActivity({
      userId: req.user?.userId,
      action: "create POS sale",
      entity: "order",
      entityId: posOrder.id,
      metadata: {
        posOrderNumber,
        total: posOrder.total,
        paymentMethod: posOrder.paymentMethod,
        customerName: posOrder.customerName || "Walk-In",
      },
      req,
    });

    res.status(201).json({
      success: true,
      message: "POS order created successfully",
      data: { order: { ...posOrder, posOrderNumber, receiptNumber } },
    });
  } catch (error) {
    next(error);
  }
};

// ── GET /api/v1/pos/orders ────────────────────────────────────────────────────
export const getPOSOrders = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
) => {
  try {
    const {
      page = "1",
      limit = "20",
      status,
      staffId,
      startDate,
      endDate,
      search,
    } = req.query;
    const skip = (Number(page) - 1) * Number(limit);

    const where: any = {};
    if (status) where.status = status;
    if (staffId) where.processedById = staffId;
    if (startDate || endDate) {
      where.createdAt = {};
      const startYmd = normalizeYmd(startDate as string);
      const endYmd = normalizeYmd(endDate as string);
      if (startYmd) where.createdAt.gte = startOfDayWAT(startYmd);
      if (endYmd) where.createdAt.lte = endOfDayWAT(endYmd);
    }
    if (search) {
      where.OR = [
        { posOrderNumber: { contains: search as string, mode: "insensitive" } },
        { customerName: { contains: search as string, mode: "insensitive" } },
        { customerPhone: { contains: search as string, mode: "insensitive" } },
        { receiptNumber: { contains: search as string, mode: "insensitive" } },
      ];
    }

    const [orders, total] = await Promise.all([
      prisma.pOSOrder.findMany({
        where,
        skip,
        take: Number(limit),
        orderBy: { createdAt: "desc" },
        include: {
          items: true,
          processedBy: { select: { id: true, name: true, role: true } },
        },
      }),
      prisma.pOSOrder.count({ where }),
    ]);

    res.status(200).json({
      success: true,
      data: {
        orders,
        pagination: {
          page: Number(page),
          limit: Number(limit),
          total,
          totalPages: Math.ceil(total / Number(limit)),
          hasMore: skip + orders.length < total,
        },
      },
    });
  } catch (error) {
    next(error);
  }
};

// ── GET /api/v1/pos/orders/:id ────────────────────────────────────────────────
// FIX: `const id = req.params.id as string` — Express types params as
//      Record<string, string | string[]>, but route params are always string.
export const getPOSOrder = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
) => {
  try {
    const id = req.params.id as string; // ✅ was: const { id } = req.params
    const order = await prisma.pOSOrder.findUnique({
      where: { id },
      include: {
        items: {
          include: {
            product: {
              select: { id: true, name: true, images: true, netWeight: true },
            },
          },
        },
        processedBy: { select: { id: true, name: true, role: true } },
      },
    });
    if (!order) throw new NotFoundError("POS order not found");
    res.status(200).json({ success: true, data: { order } });
  } catch (error) {
    next(error);
  }
};

// ── Shared void-execution logic ──────────────────────────────────────────────
// Used by both the direct admin void (voidPOSOrder) and by an admin
// approving a pending void request (approveVoidRequest) — the actual
// stock-restoration + status-flip work is identical either way, only *who*
// is allowed to trigger it (and whether an approval hop is required first)
// differs.
const executeVoidOrder = async (
  id: string,
  reason: string | undefined,
  performedBy: string | undefined,
) => {
  // Fetch the order (no include needed here — we get items inside tx below)
  const order = await prisma.pOSOrder.findUnique({ where: { id } });
  if (!order) throw new NotFoundError("POS order not found");
  if (order.status === "VOIDED") {
    throw new AppError("Order is already voided", 400);
  }
  if (order.status === "REFUNDED") {
    throw new AppError("Cannot void a refunded order", 400);
  }
  // Only COMPLETED orders have stock deducted, so only restore stock for those
  const restoreStock = order.status === "COMPLETED";

  // PERF FIX: the per-item `product.findUnique` used to happen *inside*
  // the transaction, adding a third round trip per item on top of the
  // update + inventory log — on a slow connection (Mongo Atlas + Nigeria
  // latency) that third read-per-item was tipping larger orders over the
  // transaction timeout ("Transaction already closed" / batch query on an
  // expired transaction). Reads don't need transactional isolation here,
  // so they're done up front, and the transaction body only does the
  // writes that actually need to be atomic.
  const orderItems = restoreStock
    ? await prisma.pOSOrderItem.findMany({ where: { posOrderId: id } })
    : [];
  const products = orderItems.length
    ? await prisma.product.findMany({
        where: {
          id: {
            in: orderItems
              .map((i) => i.productId)
              .filter((id): id is string => !!id),
          },
        },
      })
    : [];
  const productMap = new Map(products.map((p) => [p.id, p]));

  // For variation lines we need the variation's own quantity-per-pack (to
  // convert a pack count back into a shared-pool base quantity) and its
  // current dedicated stock (if any) to restore correctly.
  const variationIds = orderItems
    .filter((i) => i.variationId)
    .map((i) => i.variationId as string);
  const variations = variationIds.length
    ? await prisma.productVariation.findMany({
        where: { id: { in: variationIds } },
      })
    : [];
  const variationMap = new Map(variations.map((v) => [v.id, v]));

  await prisma.$transaction(
    async (tx) => {
      // 1. Mark voided — ATOMICALLY, only if it is still in the status we
      //    read above. Two admins voiding (or an approval + a direct void)
      //    at the same moment would otherwise both restore the same stock.
      const claimed = await tx.pOSOrder.updateMany({
        where: { id, status: order.status },
        data: {
          status: "VOIDED",
          voidedAt: new Date(),
          notes: reason ?? order.notes,
        },
      });
      if (claimed.count === 0) {
        throw new AppError("Order was already voided or changed", 409);
      }

      // 2. Restore stock — only for COMPLETED orders (hold/suspended
      //    orders never had stock deducted, so no restoration needed), and
      //    only for products that track inventory (an untracked product
      //    never had stock deducted, so "restoring" it would inflate it).
      //    Sequential: voids are rare/admin-only, and each log needs the
      //    real stock figure at the moment of the restore.
      if (restoreStock && orderItems.length > 0) {
        for (const item of orderItems) {
          const product = productMap.get(item.productId ?? "");
          const productId = item.productId;
          if (!product || !productId || !product.trackInventory) continue;

          const variation = item.variationId
            ? variationMap.get(item.variationId)
            : undefined;
          const label = item.variationLabel || variation?.label || "variation";
          const why = `POS void: ${reason || "no reason"}`;

          if (item.variationId && item.stockMode === "DEDICATED" && variation) {
            const updated = await tx.productVariation.update({
              where: { id: item.variationId },
              data: { stockQuantity: { increment: item.quantity } },
              select: { stockQuantity: true },
            });
            const newQty = updated.stockQuantity ?? item.quantity;
            await tx.inventoryLog.create({
              data: {
                productId,
                type: "RETURN",
                quantity: item.quantity,
                previousQty: newQty - item.quantity,
                newQty,
                reason: `${why} — ${label}`,
                reference: order.posOrderNumber,
                variationId: item.variationId,
                variationLabel: label,
                stockMode: "DEDICATED",
                performedBy: performedBy,
              },
            });
            continue;
          }

          // SHARED variation (item.quantity is a PACK COUNT → convert back to
          // the base scaleUnit amount) or a legacy/free-form line.
          const baseQty =
            item.variationId && variation
              ? variation.quantity * item.quantity
              : item.quantity;
          const updated = await tx.product.update({
            where: { id: productId },
            data: {
              stockQuantity: { increment: baseQty },
              salesCount: { decrement: item.quantity },
            },
            select: { stockQuantity: true },
          });
          await tx.inventoryLog.create({
            data: {
              productId,
              type: "RETURN",
              quantity: baseQty,
              previousQty: updated.stockQuantity - baseQty,
              newQty: updated.stockQuantity,
              reason: item.variationId ? `${why} — ${label}` : why,
              reference: order.posOrderNumber,
              variationId: item.variationId ?? undefined,
              variationLabel: item.variationId ? label : undefined,
              stockMode: item.variationId ? "SHARED" : undefined,
              performedBy: performedBy,
            },
          });
        }
      }
    },
    {
      maxWait: 15_000,
      timeout: 40_000, // headroom for larger orders on slower connections
    },
  );

  return order;
};

// ── PUT /api/v1/pos/orders/:id/void ──────────────────────────────────────────
// ADMIN-ONLY (also enforced by the `adminOnly` route middleware — the check
// here is defense-in-depth in case this handler is ever wired up elsewhere).
// Every other role must go through requestVoidOrder() below instead.

export const voidPOSOrder = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
) => {
  try {
    if (req.user?.role !== "ADMIN") {
      throw new AppError(
        "Only an admin can void an order directly. Please request approval from an admin instead.",
        403,
      );
    }
    const id = req.params.id as string;
    const { reason } = req.body;

    await executeVoidOrder(id, reason, req.user?.userId);

    logActivity({
      userId: req.user?.userId,
      action: "void POS order",
      entity: "pos_order",
      entityId: id,
      metadata: { reason },
      req,
    });

    res
      .status(200)
      .json({ success: true, message: "Order voided successfully" });
  } catch (error) {
    next(error);
  }
};

// ── POST /api/v1/pos/orders/:id/void-request ─────────────────────────────────
// Non-admin roles (STAFF, SALES, MANAGER) can't void an order directly —
// they submit a request here that sits PENDING until an admin approves or
// rejects it. Admins should use the direct voidPOSOrder endpoint instead;
// hitting this as an admin is rejected to avoid confusing double-flows.

export const requestVoidOrder = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
) => {
  try {
    if (req.user?.role === "ADMIN") {
      throw new AppError(
        "Admins can void this order directly — no approval request needed.",
        400,
      );
    }

    const id = req.params.id as string;
    const { reason } = req.body;
    if (!reason || !String(reason).trim()) {
      throw new AppError("A reason is required to request a void", 400);
    }

    const order = await prisma.pOSOrder.findUnique({ where: { id } });
    if (!order) throw new NotFoundError("POS order not found");
    if (order.status === "VOIDED") {
      throw new AppError("Order is already voided", 400);
    }
    if (order.status === "REFUNDED") {
      throw new AppError("Cannot void a refunded order", 400);
    }

    const existingPending = await prisma.voidApprovalRequest.findFirst({
      where: { posOrderId: id, status: "PENDING" },
    });
    if (existingPending) {
      throw new AppError(
        "A void request for this order is already pending admin approval",
        400,
      );
    }

    const user = await prisma.user.findUnique({
      where: { id: req.user!.userId },
    });
    if (!user) throw new NotFoundError("User not found");

    const request = await prisma.voidApprovalRequest.create({
      data: {
        posOrderId: id,
        posOrderNumber: order.posOrderNumber,
        orderTotal: order.total,
        requestedBy: req.user!.userId,
        requestedByName: user.name,
        requestedByRole: req.user!.role,
        reason: String(reason).trim(),
        status: "PENDING",
      },
    });

    // Notify admin notification emails (fire-and-forget)
    prisma.siteSetting
      .findFirst()
      .then((cfg) => {
        const adminEmails: string[] =
          (cfg as any)?.adminNotificationEmails ?? [];
        if (adminEmails.length === 0) return;
        sendAdminVoidRequestEmail(adminEmails, {
          posOrderNumber: order.posOrderNumber,
          orderTotal: order.total,
          requestedBy: user.name,
          requestedByRole: req.user!.role,
          reason: String(reason).trim(),
          requestId: request.id,
        }).catch((err) =>
          console.error("[email] Void request notification failed:", err),
        );
      })
      .catch(() => {});

    logActivity({
      userId: req.user!.userId,
      action: "request order void",
      entity: "pos_order",
      entityId: id,
      metadata: { posOrderNumber: order.posOrderNumber, reason },
      req,
    });

    res.status(201).json({
      success: true,
      message: "Void request submitted — awaiting admin approval",
      data: { request },
    });
  } catch (error) {
    next(error);
  }
};

// ── GET /api/v1/pos/orders/:id/void-request ───────────────────────────────────
// Returns the most recent void request for this order (or null) so the
// order-detail UI can show a pending/approved/rejected banner instead of
// the void/request form.

export const getOrderVoidRequestStatus = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
) => {
  try {
    const id = req.params.id as string;
    const request = await prisma.voidApprovalRequest.findFirst({
      where: { posOrderId: id },
      orderBy: { createdAt: "desc" },
    });
    res.status(200).json({ success: true, data: { request: request || null } });
  } catch (error) {
    next(error);
  }
};

// ── GET /api/v1/pos/void-requests ─────────────────────────────────────────────
// Admin-only — the approval queue, mirrors getStockRequests.

export const getVoidRequests = async (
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
        { posOrderNumber: { contains: search as string, mode: "insensitive" } },
        {
          requestedByName: { contains: search as string, mode: "insensitive" },
        },
      ];
    }

    const skip = (Number(page) - 1) * Number(limit);
    const [requests, total] = await Promise.all([
      prisma.voidApprovalRequest.findMany({
        where,
        orderBy: { createdAt: "desc" },
        skip,
        take: Number(limit),
      }),
      prisma.voidApprovalRequest.count({ where }),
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

// ── GET /api/v1/pos/void-requests/pending-count ───────────────────────────────
export const getVoidRequestsPendingCount = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
) => {
  try {
    const count = await prisma.voidApprovalRequest.count({
      where: { status: "PENDING" },
    });
    res.status(200).json({ success: true, data: { count } });
  } catch (error) {
    next(error);
  }
};

// ── PUT /api/v1/pos/void-requests/:id/approve ─────────────────────────────────
// Admin-only — approves the request AND performs the actual void + stock
// restoration in one step.

type ApprovalVia = "app" | "email-link";

// Shared by the in-app handlers and the email-link flow.
export const approveVoidCore = async (
  id: string,
  actor: { id: string; name: string },
  reviewNote?: string,
  via: ApprovalVia = "app",
  req?: Request,
) => {
  const request = await prisma.voidApprovalRequest.findUnique({
    where: { id },
  });
  if (!request) throw new NotFoundError("Void request not found");
  if (request.status !== "PENDING") {
    throw new AppError("Request is no longer pending", 400);
  }

  // Perform the actual void — will throw (and leave the request PENDING)
  // if the order was already voided/refunded by some other path since
  // the request was made.
  await executeVoidOrder(request.posOrderId, request.reason, actor.id);

  const updated = await prisma.voidApprovalRequest.update({
    where: { id },
    data: {
      status: "APPROVED",
      reviewedBy: actor.id,
      reviewedByName: actor.name,
      reviewedAt: new Date(),
      reviewNote,
    },
  });

  logActivity({
    userId: actor.id,
    action: "approve void request",
    entity: "pos_order",
    entityId: request.posOrderId,
    metadata: { posOrderNumber: request.posOrderNumber, reviewNote, via },
    req,
  });
  return updated;
};

export const rejectVoidCore = async (
  id: string,
  actor: { id: string; name: string },
  reviewNote?: string,
  via: ApprovalVia = "app",
  req?: Request,
) => {
  const request = await prisma.voidApprovalRequest.findUnique({
    where: { id },
  });
  if (!request) throw new NotFoundError("Void request not found");
  if (request.status !== "PENDING") {
    throw new AppError("Request is no longer pending", 400);
  }

  const updated = await prisma.voidApprovalRequest.update({
    where: { id },
    data: {
      status: "REJECTED",
      reviewedBy: actor.id,
      reviewedByName: actor.name,
      reviewedAt: new Date(),
      reviewNote,
    },
  });

  logActivity({
    userId: actor.id,
    action: "reject void request",
    entity: "pos_order",
    entityId: request.posOrderId,
    metadata: { posOrderNumber: request.posOrderNumber, reviewNote, via },
    req,
  });
  return updated;
};

export const approveVoidRequest = async (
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
    const updated = await approveVoidCore(
      id,
      { id: req.user!.userId, name: admin?.name as string },
      reviewNote,
      "app",
      req,
    );
    res.status(200).json({
      success: true,
      message: "Void request approved — order voided and stock restored",
      data: { request: updated },
    });
  } catch (error) {
    next(error);
  }
};

// ── PUT /api/v1/pos/void-requests/:id/reject ──────────────────────────────────
export const rejectVoidRequest = async (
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
    const updated = await rejectVoidCore(
      id,
      { id: req.user!.userId, name: admin?.name as string },
      reviewNote,
      "app",
      req,
    );
    res.status(200).json({
      success: true,
      message: "Void request rejected",
      data: { request: updated },
    });
  } catch (error) {
    next(error);
  }
};

// ── GET /api/v1/pos/stats ─────────────────────────────────────────────────────
export const getPOSStats = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
) => {
  try {
    const { date } = req.query;
    // Day boundaries in WAT (see utils/dateRange). Stats are COMPLETED-only
    // by design: held (SUSPENDED), OPEN and VOIDED orders never count
    // toward sales figures.
    const ymd = normalizeYmd(date as string) ?? todayYmdWAT();
    const targetDate = startOfDayWAT(ymd);
    const startOfDay = startOfDayWAT(ymd);
    const endOfDay = endOfDayWAT(ymd);

    const where = {
      status: "COMPLETED" as const,
      createdAt: { gte: startOfDay, lte: endOfDay },
    };

    const [stats, recentOrders, topProducts] = await Promise.all([
      prisma.pOSOrder.aggregate({
        where,
        _sum: { total: true, discountAmount: true },
        _count: { id: true },
      }),
      prisma.pOSOrder.findMany({
        where,
        take: 10,
        orderBy: { createdAt: "desc" },
        include: {
          processedBy: { select: { name: true } },
          items: { select: { productName: true, quantity: true } },
        },
      }),
      prisma.pOSOrderItem.groupBy({
        by: ["productId", "productName"],
        where: {
          posOrder: {
            createdAt: { gte: startOfDay, lte: endOfDay },
            status: "COMPLETED",
          },
        },
        _sum: { quantity: true, subtotal: true },
        orderBy: { _sum: { quantity: "desc" } },
        take: 5,
      }),
    ]);

    const cashStats = await prisma.pOSOrder.aggregate({
      where: { ...where, paymentMethod: "CASH" },
      _sum: { total: true },
      _count: { id: true },
    });
    const cardStats = await prisma.pOSOrder.aggregate({
      where: { ...where, paymentMethod: "CARD" },
      _sum: { total: true },
      _count: { id: true },
    });
    const transferStats = await prisma.pOSOrder.aggregate({
      where: { ...where, paymentMethod: "TRANSFER" },
      _sum: { total: true },
      _count: { id: true },
    });

    res.status(200).json({
      success: true,
      data: {
        date: ymd,
        totalOrders: stats._count.id,
        totalSales: stats._sum.total || 0,
        totalDiscount: stats._sum.discountAmount || 0,
        cashSales: cashStats._sum.total || 0,
        cashOrders: cashStats._count.id,
        cardSales: cardStats._sum.total || 0,
        cardOrders: cardStats._count.id,
        transferSales: transferStats._sum.total || 0,
        transferOrders: transferStats._count.id,
        recentOrders,
        topProducts,
      },
    });
  } catch (error) {
    next(error);
  }
};

// ── POST /api/v1/pos/sessions ─────────────────────────────────────────────────
export const openPOSSession = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
) => {
  try {
    if (!req.user) throw new AppError("Authentication required", 401);
    const { openingFloat = 0 } = req.body;

    const existingOpen = await prisma.pOSSession.findFirst({
      where: { staffId: req.user.userId, status: "OPEN" },
    });
    if (existingOpen) {
      return res.status(200).json({
        success: true,
        message: "Session already open",
        data: { session: existingOpen },
      });
    }

    const session = await prisma.pOSSession.create({
      data: { staffId: req.user.userId, openingFloat, status: "OPEN" },
    });

    logActivity({
      userId: req.user?.userId,
      action: "open POS session",
      entity: "session",
      entityId: session.id,
      metadata: { openingFloat },
      req,
    });

    res.status(201).json({
      success: true,
      message: "POS session opened",
      data: { session },
    });
  } catch (error) {
    next(error);
  }
};

// ── PUT /api/v1/pos/sessions/:id/close ───────────────────────────────────────
// FIX: cast req.params.id to string — fixes lines 468 and 520
export const closePOSSession = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
) => {
  try {
    const id = req.params.id as string; // ✅ was: const { id } = req.params
    const { closingFloat, notes } = req.body;

    const session = await prisma.pOSSession.findUnique({ where: { id } });
    if (!session) throw new NotFoundError("Session not found");
    if (session.status === "CLOSED")
      throw new AppError("Session already closed", 400);

    // Exact match via sessionId FK — replaces the old createdAt-range
    // guess, which could mis-attribute orders if sessions overlapped or a
    // cashier's clock/timestamps were off.
    const sessionWhere = {
      sessionId: session.id,
      status: "COMPLETED" as const,
    };

    const salesStats = await prisma.pOSOrder.aggregate({
      where: sessionWhere,
      _sum: { total: true },
      _count: { id: true },
    });

    const cashStats = await prisma.pOSOrder.aggregate({
      where: { ...sessionWhere, paymentMethod: "CASH" },
      _sum: { total: true },
    });

    const cardStats = await prisma.pOSOrder.aggregate({
      where: { ...sessionWhere, paymentMethod: "CARD" },
      _sum: { total: true },
    });

    const transferStats = await prisma.pOSOrder.aggregate({
      where: { ...sessionWhere, paymentMethod: "TRANSFER" },
      _sum: { total: true },
    });

    const cashSales = cashStats._sum.total || 0;
    const expectedCash = session.openingFloat + cashSales;
    const variance =
      closingFloat !== undefined ? closingFloat - expectedCash : undefined;

    const updated = await prisma.pOSSession.update({
      where: { id }, // ✅ id is now `string`, not `string | string[]`
      data: {
        closedAt: new Date(),
        closingFloat: closingFloat ?? null,
        expectedCash,
        variance: variance ?? null,
        totalSales: salesStats._sum.total || 0,
        totalOrders: salesStats._count.id,
        cashSales,
        cardSales: cardStats._sum.total || 0,
        transferSales: transferStats._sum.total || 0,
        notes: notes ?? null,
        status: "CLOSED",
      },
    });

    logActivity({
      userId: req.user?.userId,
      action: "close POS session",
      entity: "session",
      entityId: id,
      metadata: {
        totalOrders: updated.totalOrders,
        totalSales: updated.totalSales,
        closingFloat: updated.closingFloat,
        variance: updated.variance,
      },
      req,
    });

    res.status(200).json({
      success: true,
      message: "POS session closed",
      data: { session: updated },
    });
  } catch (error) {
    next(error);
  }
};

// ── GET /api/v1/pos/sessions ──────────────────────────────────────────────────
export const getPOSSessions = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
) => {
  try {
    const { page = "1", limit = "20" } = req.query;
    const skip = (Number(page) - 1) * Number(limit);
    const role = req.user?.role;

    // ── Helper: build the enriched session object for a given user ─────────
    // Returns the user's most relevant POSSession (preferring an OPEN one,
    // else their most recently CLOSED one), enriched with live stats. If the
    // user has never opened a session, returns a "NO_SESSION" placeholder so
    // they still appear in the roster.
    const buildSessionForUser = async (u: {
      id: string;
      name: string;
      email: string;
      role: string;
    }) => {
      const session =
        (await prisma.pOSSession.findFirst({
          where: { staffId: u.id, status: "OPEN" },
        })) ||
        (await prisma.pOSSession.findFirst({
          where: { staffId: u.id, status: "CLOSED" },
          orderBy: { openedAt: "desc" },
        }));

      const staff = { name: u.name, email: u.email, role: u.role };

      if (!session) {
        // No session record exists for this staff member, but they may
        // still have processed COMPLETED orders (e.g. via a role/account
        // that doesn't use session-gated POS access). Show their real
        // all-time totals instead of hardcoded zeros — this is what the
        // dashboard's "All-Time" column reflects too.
        const allTimeWhere = {
          processedById: u.id,
          status: "COMPLETED" as const,
        };

        const [liveStats, cashStats, cardStats, transferStats, recentOrders] =
          await Promise.all([
            prisma.pOSOrder.aggregate({
              where: allTimeWhere,
              _sum: { total: true },
              _count: { id: true },
            }),
            prisma.pOSOrder.aggregate({
              where: { ...allTimeWhere, paymentMethod: "CASH" },
              _sum: { total: true },
            }),
            prisma.pOSOrder.aggregate({
              where: { ...allTimeWhere, paymentMethod: "CARD" },
              _sum: { total: true },
            }),
            prisma.pOSOrder.aggregate({
              where: { ...allTimeWhere, paymentMethod: "TRANSFER" },
              _sum: { total: true },
            }),
            prisma.pOSOrder.findMany({
              where: allTimeWhere,
              orderBy: { createdAt: "desc" },
              take: 10,
              select: {
                id: true,
                posOrderNumber: true,
                receiptNumber: true,
                total: true,
                paymentMethod: true,
                customerName: true,
                createdAt: true,
              },
            }),
          ]);

        return {
          id: `no-session-${u.id}`,
          staffId: u.id,
          openedAt: null,
          closedAt: null,
          status: "NO_SESSION",
          openingFloat: 0,
          closingFloat: undefined,
          expectedCash: undefined,
          variance: undefined,
          totalSales: liveStats._sum.total || 0,
          totalOrders: liveStats._count.id,
          cashSales: cashStats._sum.total || 0,
          cardSales: cardStats._sum.total || 0,
          transferSales: transferStats._sum.total || 0,
          notes: undefined,
          recentOrders,
          staff,
        };
      }

      // CLOSED sessions already have their final totals persisted by
      // closePOSSession — use those, plus a recent-transactions list.
      if (session.status === "CLOSED") {
        const recentOrders = await prisma.pOSOrder.findMany({
          where: { sessionId: session.id, status: "COMPLETED" },
          orderBy: { createdAt: "desc" },
          take: 10,
          select: {
            id: true,
            posOrderNumber: true,
            receiptNumber: true,
            total: true,
            paymentMethod: true,
            customerName: true,
            createdAt: true,
          },
        });
        return { ...session, recentOrders, staff };
      }

      // OPEN session — compute live totals, payment-method breakdown, and a
      // recent-transactions list so the expanded panel shows real data.
      const baseWhere = {
        sessionId: session.id,
        status: "COMPLETED" as const,
      };

      const [liveStats, cashStats, cardStats, transferStats, recentOrders] =
        await Promise.all([
          prisma.pOSOrder.aggregate({
            where: baseWhere,
            _sum: { total: true },
            _count: { id: true },
          }),
          prisma.pOSOrder.aggregate({
            where: { ...baseWhere, paymentMethod: "CASH" },
            _sum: { total: true },
          }),
          prisma.pOSOrder.aggregate({
            where: { ...baseWhere, paymentMethod: "CARD" },
            _sum: { total: true },
          }),
          prisma.pOSOrder.aggregate({
            where: { ...baseWhere, paymentMethod: "TRANSFER" },
            _sum: { total: true },
          }),
          prisma.pOSOrder.findMany({
            where: baseWhere,
            orderBy: { createdAt: "desc" },
            take: 10,
            select: {
              id: true,
              posOrderNumber: true,
              receiptNumber: true,
              total: true,
              paymentMethod: true,
              customerName: true,
              createdAt: true,
            },
          }),
        ]);

      return {
        ...session,
        totalOrders: liveStats._count.id,
        totalSales: liveStats._sum.total || 0,
        cashSales: cashStats._sum.total || 0,
        cardSales: cardStats._sum.total || 0,
        transferSales: transferStats._sum.total || 0,
        recentOrders,
        staff,
      };
    };

    // ── Role-based roster ────────────────────────────────────────────────
    // ADMIN          → every user with role ADMIN/MANAGER/STAFF/SALES (i.e.
    //                  the full staff roster, including admins).
    // MANAGER        → every user EXCEPT admins (MANAGER/STAFF/SALES).
    // STAFF / SALES  → just themselves — covers the POS terminal's
    //                  "?limit=1" call used to check for an open session.
    let visibleRoles: string[];
    if (role === "ADMIN") {
      visibleRoles = ["ADMIN", "MANAGER", "STAFF", "SALES"];
    } else if (role === "MANAGER") {
      visibleRoles = ["MANAGER", "STAFF", "SALES"];
    } else {
      visibleRoles = [];
    }

    let total: number;
    let sessions: any[];

    if (visibleRoles.length > 0) {
      const [users, userCount] = await Promise.all([
        prisma.user.findMany({
          where: { role: { in: visibleRoles as any } },
          select: { id: true, name: true, email: true, role: true },
          orderBy: { name: "asc" },
          skip,
          take: Number(limit),
        }),
        prisma.user.count({ where: { role: { in: visibleRoles as any } } }),
      ]);

      total = userCount;
      sessions = await Promise.all(users.map(buildSessionForUser));
    } else {
      // Regular STAFF/SALES — only their own session, if any.
      const userId = req.user?.userId as string;
      const me = await prisma.user.findUnique({
        where: { id: userId },
        select: { id: true, name: true, email: true, role: true },
      });
      const own = me ? [await buildSessionForUser(me)] : [];
      total = own.length;
      sessions = own;
    }

    res.status(200).json({
      success: true,
      data: {
        sessions,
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

// ── POST /api/v1/pos/orders/:id/suspend ──────────────────────────────────────
// Pauses an OPEN transaction so the cashier can serve another customer.
// The cart items are preserved in the order; stock is NOT yet deducted.
export const suspendPOSOrder = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
) => {
  try {
    if (!req.user) throw new AppError("Authentication required", 401);
    const id = req.params.id as string;
    const { label } = req.body; // optional cashier note, e.g. "Customer checking wallet"

    const order = await prisma.pOSOrder.findUnique({ where: { id } });
    if (!order) throw new NotFoundError("POS order not found");
    if (order.status !== "OPEN") {
      throw new AppError(
        `Cannot suspend an order with status "${order.status}". Only OPEN orders can be suspended.`,
        400,
      );
    }

    const updated = await prisma.pOSOrder.update({
      where: { id },
      data: {
        status: "SUSPENDED",
        suspendedAt: new Date(),
        suspendLabel: label ?? null,
      },
      include: { items: true },
    });

    logActivity({
      userId: req.user.userId,
      action: "suspend POS order",
      entity: "order",
      entityId: id,
      metadata: {
        posOrderNumber: updated.posOrderNumber,
        label: label ?? null,
        itemCount: updated.items.length,
        total: updated.total,
      },
      req,
    });

    res.status(200).json({
      success: true,
      message: "Order suspended. You can resume it at any time.",
      data: { order: updated },
    });
  } catch (error) {
    next(error);
  }
};

// ── GET /api/v1/pos/orders/suspended ─────────────────────────────────────────
// Returns all currently-suspended orders for the active session / staff member.
export const getSuspendedOrders = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
) => {
  try {
    if (!req.user) throw new AppError("Authentication required", 401);

    const orders = await prisma.pOSOrder.findMany({
      where: {
        status: "SUSPENDED",
        processedById: req.user.userId, // only show the cashier their own holds
      },
      orderBy: { suspendedAt: "asc" }, // oldest first — FIFO
      include: { items: true },
    });

    res.status(200).json({ success: true, data: { orders } });
  } catch (error) {
    next(error);
  }
};

// ── PUT /api/v1/pos/orders/:id/resume ────────────────────────────────────────
// Moves a SUSPENDED order back to OPEN so the cashier can complete it.
export const resumePOSOrder = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
) => {
  try {
    if (!req.user) throw new AppError("Authentication required", 401);
    const id = req.params.id as string;

    const order = await prisma.pOSOrder.findUnique({
      where: { id },
      include: { items: true },
    });
    if (!order) throw new NotFoundError("POS order not found");
    if (order.status !== "SUSPENDED") {
      throw new AppError(
        `Cannot resume an order with status "${order.status}". Only SUSPENDED orders can be resumed.`,
        400,
      );
    }

    // Re-validate stock before resuming (items may have sold out while suspended)
    for (const item of order.items) {
      // A held item's product could have been hard-deleted while it sat
      // suspended (productId gets nulled by onDelete: SetNull) — nothing
      // to re-validate stock against in that case, so skip it same as a
      // product that was never found.
      if (!item.productId) continue;
      const product = await prisma.product.findUnique({
        where: { id: item.productId },
        include: { variations: true },
      });
      if (!product) continue;
      if (!product.trackInventory) continue;

      if (item.variationId) {
        const variation = product.variations.find(
          (v) => v.id === item.variationId,
        );
        if (!variation || !variation.isActive) {
          throw new AppError(
            `Stock changed while order was suspended — "${item.variationLabel || "an item"}" for ${product.name} is no longer available.`,
            400,
          );
        }
        const dedicated = variation.stockQuantity !== null;
        const available = dedicated
          ? (variation.stockQuantity as number)
          : product.stockQuantity;
        const required = dedicated
          ? item.quantity
          : variation.quantity * item.quantity;
        if (available < required) {
          throw new AppError(
            `Stock changed while order was suspended — ${product.name} (${variation.label}) now only has ${available} available.`,
            400,
          );
        }
        continue;
      }

      if (product.stockQuantity < item.quantity) {
        const unit = product.isScalable
          ? ` ${product.scaleUnit || "unit"}`
          : "";
        throw new AppError(
          `Stock changed while order was suspended — ${product.name} now only has ${product.stockQuantity}${unit} available (cart has ${item.quantity}${unit}).`,
          400,
        );
      }
    }

    const updated = await prisma.pOSOrder.update({
      where: { id },
      data: {
        status: "OPEN",
        suspendedAt: null,
        suspendLabel: null,
      },
      include: { items: true },
    });

    logActivity({
      userId: req.user.userId,
      action: "resume POS order",
      entity: "order",
      entityId: id,
      metadata: {
        posOrderNumber: updated.posOrderNumber,
        itemCount: updated.items.length,
        total: updated.total,
      },
      req,
    });

    res.status(200).json({
      success: true,
      message: "Order resumed.",
      data: { order: updated },
    });
  } catch (error) {
    next(error);
  }
};

// ── DELETE /api/v1/pos/orders/:id/suspended ──────────────────────────────────
// Deletes (or cancels) a SUSPENDED order. Open to every POS-permitted role
// (ADMIN, STAFF, SALES, MANAGER) — unlike voiding a COMPLETED order, this
// needs no approval gate: a suspended/held order never had stock deducted
// or payment taken, so there's nothing to restore and no financial impact.
// The order + its line items are hard-deleted outright (POSOrderItem
// cascades on POSOrder, see schema.prisma) rather than soft-cancelled,
// since a suspended cart was never a real sale to keep a record of.
export const deleteSuspendedOrder = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
) => {
  try {
    if (!req.user) throw new AppError("Authentication required", 401);
    const id = req.params.id as string;

    const order = await prisma.pOSOrder.findUnique({ where: { id } });
    if (!order) throw new NotFoundError("POS order not found");
    // OPEN is a held order that was resumed but never completed (or whose
    // cleanup failed). Like SUSPENDED, it never had stock deducted or
    // payment taken, so it's safe to delete the same way.
    if (order.status !== "SUSPENDED" && order.status !== "OPEN") {
      throw new AppError(
        `Cannot delete an order with status "${order.status}". Only SUSPENDED (held) or OPEN (unfinished draft) orders can be deleted this way.`,
        400,
      );
    }

    await prisma.pOSOrderItem.deleteMany({ where: { posOrderId: id } });
    await prisma.pOSOrder.delete({ where: { id } });

    logActivity({
      userId: req.user.userId,
      action: "delete suspended POS order",
      entity: "order",
      entityId: id,
      metadata: {
        posOrderNumber: order.posOrderNumber,
        suspendLabel: order.suspendLabel,
        total: order.total,
      },
      req,
    });

    res.status(200).json({
      success: true,
      message: "Suspended order deleted.",
    });
  } catch (error) {
    next(error);
  }
};

// ── POST /api/v1/pos/orders/hold ─────────────────────────────────────────────
// Creates an order directly in SUSPENDED status without touching stock.
// Used by the frontend "Hold Transaction" button.
export const holdNewPOSOrder = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
) => {
  try {
    if (!req.user) throw new AppError("Authentication required", 401);
    const staffId = req.user.userId;

    // Same session requirement as createPOSOrder — see comment there.
    let activeSessionId: string | undefined;
    const openSession = await prisma.pOSSession.findFirst({
      where: { staffId, status: "OPEN" },
    });
    if (req.user.role !== "ADMIN" && req.user.role !== "MANAGER") {
      if (!openSession) {
        throw new AppError(
          "You must open a POS session before processing sales. Tap 'Open Session' to start your shift.",
          403,
        );
      }
    }
    activeSessionId = openSession?.id;

    const {
      items,
      subtotal,
      discountAmount,
      discountCode,
      total,
      customerName,
      customerPhone,
      label,
    } = req.body;

    if (!items || items.length === 0) {
      throw new AppError("Order must have at least one item", 400);
    }

    const posOrderNumber = generatePOSOrderNumber();

    const posOrder = await prisma.pOSOrder.create({
      data: {
        posOrderNumber,
        processedById: staffId,
        status: "SUSPENDED",
        sessionId: activeSessionId ?? null,
        subtotal,
        discountAmount: discountAmount || 0,
        discountCode: discountCode || null,
        // paymentMethod is unknown yet — use a placeholder
        paymentMethod: "CASH",
        total,
        customerName: customerName ?? null,
        customerPhone: customerPhone ?? null,
        suspendedAt: new Date(),
        suspendLabel: label ?? null,
        items: {
          create: items.map((item: any) => ({
            productId: item.productId,
            productName: item.productName,
            productSku: item.productSku,
            barcode: item.barcode ?? null,
            netWeight: item.netWeight ?? null,
            scaleUnit: item.scaleUnit ?? null,
            variationId: item.variationId ?? null,
            variationLabel: item.variationLabel ?? null,
            quantity: item.quantity,
            unitPrice: item.unitPrice,
            subtotal: item.subtotal,
            discountApplied: item.discountApplied ?? 0,
          })),
        },
      },
      include: { items: true },
    });

    logActivity({
      userId: req.user.userId,
      action: "hold POS order",
      entity: "order",
      entityId: posOrder.id,
      metadata: {
        posOrderNumber,
        label: label ?? null,
        total: posOrder.total,
        itemCount: posOrder.items.length,
      },
      req,
    });

    res.status(201).json({
      success: true,
      message: "Transaction held successfully.",
      data: { order: posOrder },
    });
  } catch (error) {
    next(error);
  }
};

// GET /api/v1/pos/catalog?updatedSince=<ISO date>
//
// Feeds the POS terminal's offline product cache (IndexedDB on the
// frontend — see lib/pos-offline-cache.ts). Two modes:
//
//   • No `updatedSince`: full snapshot of every product the POS can sell
//     (ACTIVE, not frozen for hard-delete). Called once on first load, or
//     whenever the client's local cache is empty/corrupt.
//   • `updatedSince` given: only rows touched since that timestamp —
//     INCLUDING ones that moved OUT of ACTIVE (went OUT_OF_STOCK, DRAFT,
//     archived, etc.), so the client can evict them from its cache
//     instead of selling a discontinued product all day on stale data.
//
// Deliberately excludes description/images/nutritional-info/etc. — the
// POS terminal only needs enough to resolve a scan/search and price a
// line item instantly, and a lean payload is what makes syncing the
// *whole* catalog on a slow connection viable at all.
//
// Returns `serverTime` so the client stores THAT (not its own clock) as
// the next `updatedSince` cursor — avoids drift/skew between the
// terminal's clock and the server's.
export const getPOSCatalog = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
) => {
  try {
    const { updatedSince } = req.query;
    const serverTime = new Date();

    const isDelta = typeof updatedSince === "string" && updatedSince.length > 0;
    let since: Date | null = null;
    if (isDelta) {
      since = new Date(updatedSince as string);
      if (isNaN(since.getTime())) {
        throw new AppError("Invalid updatedSince timestamp", 400);
      }
    }

    const where: any = isDelta
      ? { updatedAt: { gt: since } }
      : { status: "ACTIVE", pendingDeleteRequest: { not: true } };

    const products = await prisma.product.findMany({
      where,
      select: {
        id: true,
        name: true,
        sku: true,
        barcode: true,
        price: true,
        comparePrice: true,
        stockQuantity: true,
        trackInventory: true,
        allowBackorder: true,
        lowStockThreshold: true,
        status: true,
        pendingDeleteRequest: true,
        isScalable: true,
        scaleUnit: true,
        scaleStep: true,
        scaleWareCode: true,
        // What a scalable product is actually PRICED by (price per scaleUnit)
        // and its order limits. Without pricePerUnit the POS falls back to
        // `price` (the fixed selling price) and a scale-label scan prices
        // every gram at the whole-product price.
        pricePerUnit: true,
        minOrderQty: true,
        maxOrderQty: true,
        images: true, // scalar String[] — client keeps only images[0] as its thumbnail
        updatedAt: true,
        variations: {
          select: {
            id: true,
            label: true,
            quantity: true,
            price: true,
            compareAtPrice: true,
            barcode: true,
            stockQuantity: true,
            isDefault: true,
            isActive: true,
            sortOrder: true,
          },
        },
      },
      orderBy: { updatedAt: "asc" },
    });

    res.status(200).json({
      success: true,
      data: {
        products,
        serverTime: serverTime.toISOString(),
        mode: isDelta ? "delta" : "full",
        count: products.length,
      },
    });
  } catch (error) {
    next(error);
  }
};

// GET /api/v1/pos/scale-barcode/:code
//
// Decodes a barcode printed by the CECON checkout scale itself (not a
// product's own static barcode — that's handled by the normal
// GET /products?barcode= lookup). These are 18 numeric digits laid out as:
//
//   digits 0-6   (7)  scale "Code" — the scale's own item identifier,
//                     matched here against Product.scaleWareCode
//   digits 7-11  (5)  net weight in grams, zero-padded
//   digits 12-17 (6)  unconfirmed (check digit + likely a per-print
//                     serial) — deliberately ignored; this app's own
//                     pricePerUnit is what prices the sale, not anything
//                     the scale printed on the label
//
// Confirmed by cross-referencing two real printed labels against the
// scale's own Merchandise export (matching Code exactly) and the printed
// Net Weight (matching the weight field exactly) — see integration notes.
const SCALE_BARCODE_PATTERN = /^\d{18}$/;

export const resolveScaleBarcode = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
) => {
  try {
    const code = req.params.code as string;

    if (!SCALE_BARCODE_PATTERN.test(code)) {
      throw new AppError(
        "Not a scale-printed barcode (expected 18 digits)",
        400,
      );
    }

    const wareCode = code.slice(0, 7);
    const weightGrams = parseInt(code.slice(7, 12), 10);

    const product = await prisma.product.findFirst({
      where: { scaleWareCode: wareCode, isScalable: true, status: "ACTIVE" },
    });

    if (!product) {
      // The scaleWareCode itself might be right but the match still fails
      // on isScalable/status — a bare 404 gives no way to tell those apart
      // from "nothing has this code at all". Look up by code alone (no
      // other filters) so the error can say exactly what's actually wrong.
      const anyMatch = await prisma.product.findFirst({
        where: { scaleWareCode: wareCode },
        select: { id: true, name: true, isScalable: true, status: true },
      });

      if (!anyMatch) {
        throw new NotFoundError(
          `No product has scale code "${wareCode}" set at all. Set its "Scale Ware Code" in the product editor to match what the scale prints.`,
        );
      }
      if (!anyMatch.isScalable) {
        throw new NotFoundError(
          `"${anyMatch.name}" has scale code "${wareCode}" set, but isn't marked as a scalable product — check "This product is sold by measurement/scale" on its Scale/Weight tab and save.`,
        );
      }
      throw new NotFoundError(
        `"${anyMatch.name}" has scale code "${wareCode}" set, but its status is ${anyMatch.status}, not ACTIVE — only active products can be scanned at checkout.`,
      );
    }

    // Always return kg here — the POS's addWeighedToCart already converts
    // kg → the product's own scaleUnit itself (matching how the live-scale
    // path feeds it too), so this endpoint shouldn't pre-convert as well.
    const weightKg = weightGrams / 1000;

    res.status(200).json({
      success: true,
      data: {
        product,
        weightKg,
      },
    });
  } catch (error) {
    next(error);
  }
};
