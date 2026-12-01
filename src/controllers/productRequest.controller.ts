// backend/src/controllers/productRequest.controller.ts
import { Request, Response, NextFunction } from "express";
import prisma from "../config/database";
import { AuthRequest } from "../middlewares/auth.middleware";
import { log as logActivity } from "../utils/activityLogger";
import {
  submitProductRequest,
  parseStatusUpdate,
  ProductRequestError,
  REQUEST_STATUSES,
  type RequestDeps,
} from "../lib/productRequest";

const OBJECT_ID = /^[a-f0-9]{24}$/i;

const deps: RequestDeps = {
  findProduct: (id) =>
    prisma.product.findUnique({
      where: { id },
      select: {
        id: true, name: true, sku: true, status: true, stockQuantity: true,
        isScalable: true, scaleUnit: true,
        variations: { select: { id: true, label: true, stockQuantity: true, isActive: true } },
      },
    }) as any,
  findUser: (id) =>
    prisma.user.findUnique({ where: { id }, select: { id: true, name: true, email: true, phone: true } }),
  findPending: ({ productId, variationId, userId, email, phone }) => {
    const who: any[] = [];
    if (userId) who.push({ userId });
    if (email) who.push({ email });
    if (phone) who.push({ phone });
    if (who.length === 0) return Promise.resolve(null);
    return prisma.productRequest.findFirst({
      where: { status: "PENDING", productId, variationId, OR: who },
      select: { id: true, requestedQty: true },
    });
  },
  create: (data) => prisma.productRequest.create({ data: data as any, select: { id: true } }),
  updateExisting: async (id, data) => {
    await prisma.productRequest.update({ where: { id }, data });
  },
};

const fail = (res: Response, err: unknown) => {
  if (err instanceof ProductRequestError)
    return res.status(err.status).json({ success: false, message: err.message });
  return null;
};

// POST /api/v1/product-requests  — public (optionalAuth); guests allowed
export const createProductRequest = async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const out = await submitProductRequest(req.body ?? {}, req.user?.userId, deps);
    res.status(out.deduped ? 200 : 201).json({
      success: true,
      message: out.deduped
        ? "We already have your request for this product — we've updated it."
        : "Request received. We'll get back to you soon.",
      data: out,
    });
  } catch (err) {
    if (!fail(res, err)) next(err);
  }
};

// GET /api/v1/product-requests?status=&page=&limit=  — staff roles (not ACCOUNTANT)
export const listProductRequests = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const status = String(req.query.status || "");
    const page = Math.max(1, parseInt(String(req.query.page || "1"), 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(String(req.query.limit || "20"), 10) || 20));
    const where: any = (REQUEST_STATUSES as readonly string[]).includes(status) ? { status } : {};

    const [requests, total, pending, fulfilled, declined] = await Promise.all([
      prisma.productRequest.findMany({
        where, orderBy: { createdAt: "desc" }, skip: (page - 1) * limit, take: limit,
      }),
      prisma.productRequest.count({ where }),
      prisma.productRequest.count({ where: { status: "PENDING" } }),
      prisma.productRequest.count({ where: { status: "FULFILLED" } }),
      prisma.productRequest.count({ where: { status: "DECLINED" } }),
    ]);
    res.status(200).json({
      success: true,
      data: {
        requests,
        counts: { PENDING: pending, FULFILLED: fulfilled, DECLINED: declined },
        pagination: { page, limit, total, pages: Math.max(1, Math.ceil(total / limit)) },
      },
    });
  } catch (err) {
    next(err);
  }
};

// GET /api/v1/product-requests/pending-count  — drives the sidebar badge
export const getPendingRequestCount = async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const count = await prisma.productRequest.count({ where: { status: "PENDING" } });
    res.status(200).json({ success: true, data: { count } });
  } catch (err) {
    next(err);
  }
};

// PATCH /api/v1/product-requests/:id  { status, adminNote? }
export const updateProductRequest = async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const id = String(req.params.id);
    if (!OBJECT_ID.test(id))
      return res.status(404).json({ success: false, message: "Request not found." });
    const { status, adminNote } = parseStatusUpdate(req.body);

    const existing = await prisma.productRequest.findUnique({ where: { id } });
    if (!existing) return res.status(404).json({ success: false, message: "Request not found." });

    const handler = await prisma.user.findUnique({
      where: { id: req.user!.userId },
      select: { name: true },
    });
    const reopened = status === "PENDING";
    const updated = await prisma.productRequest.update({
      where: { id },
      data: reopened
        ? { status, handledBy: null, handledByName: null, handledAt: null, adminNote: adminNote ?? existing.adminNote }
        : { status, handledBy: req.user!.userId, handledByName: handler?.name ?? "Staff", handledAt: new Date(), adminNote: adminNote ?? null },
    });

    logActivity({
      userId: req.user!.userId,
      action: `product request ${status.toLowerCase()}`,
      entity: "product_request",
      entityId: id,
      metadata: { productName: existing.productName, requestedQty: existing.requestedQty, from: existing.status, to: status },
      req,
    });
    res.status(200).json({ success: true, message: "Request updated", data: { request: updated } });
  } catch (err) {
    if (!fail(res, err)) next(err);
  }
};
