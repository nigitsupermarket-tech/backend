// backend/src/services/approvalLinkDecision.service.ts
//
// Production wiring for lib/approvalLinkToken.ts: Prisma-backed ApprovalDeps
// plus the dispatcher onto the same approve/reject cores the in-app buttons use.
import prisma from "../config/database";
import type {
  ApprovalDeps,
  ApprovalRequestType,
  Decision,
  RequestView,
} from "../lib/approvalLinkToken";
import { approveStockCore, rejectStockCore } from "../controllers/stockApproval.controller";
import { approveVoidCore, rejectVoidCore } from "../controllers/pos.controller";
import { approveWarehouseCore, rejectWarehouseCore } from "./warehouse.service";
import {
  approveProductDeleteCore,
  rejectProductDeleteCore,
} from "../controllers/product.controller";

type Runner = ApprovalDeps["runDecision"];

// Every email-link decision is tagged via:"email-link" in the activity log.
export const runDecisionViaCores: Runner = async (type, id, decision, actor, note) => {
  const approve = decision === "APPROVE";
  switch (type) {
    case "STOCK":
      await (approve ? approveStockCore : rejectStockCore)(id, actor, note, "email-link");
      return;
    case "VOID":
      await (approve ? approveVoidCore : rejectVoidCore)(id, actor, note, "email-link");
      return;
    case "PRODUCT_DELETE":
      await (approve ? approveProductDeleteCore : rejectProductDeleteCore)(id, actor, note, "email-link");
      return;
    case "WAREHOUSE":
      await (approve ? approveWarehouseCore : rejectWarehouseCore)(id, actor, note, "email-link");
      return;
  }
};

export function buildApprovalDeps(
  db: typeof prisma = prisma,
  runDecision: Runner = runDecisionViaCores,
): ApprovalDeps {
  return {
    // Read live on every call — never cached — so the kill switch is instant.
    isEnabled: async () => !!(await db.siteSetting.findFirst() as any)?.emailApprovalEnabled,

    findLinkByHash: async (hash) => {
      const l = await db.approvalLink.findUnique({ where: { tokenHash: hash } });
      return l
        ? {
            id: l.id,
            requestType: l.requestType as ApprovalRequestType,
            requestId: l.requestId,
            recipientEmail: l.recipientEmail,
            adminUserId: l.adminUserId,
            usedAt: l.usedAt,
          }
        : null;
    },

    // Atomic: only one concurrent caller can flip usedAt from null.
    claimLink: async (id, decision) => {
      const r = await db.approvalLink.updateMany({
        where: { id, usedAt: null },
        data: { usedAt: new Date(), decision },
      });
      return r.count === 1;
    },

    releaseLink: async (id) => {
      await db.approvalLink.update({
        where: { id },
        data: { usedAt: null, decision: null },
      });
    },

    markSiblingsUsed: async (requestType, requestId, exceptLinkId, decision) => {
      await db.approvalLink.updateMany({
        where: { requestType, requestId, usedAt: null, id: { not: exceptLinkId } },
        data: { usedAt: new Date(), decision },
      });
    },

    loadRequest: async (type, id): Promise<RequestView | null> => {
      if (type === "STOCK") {
        const r = await db.stockApprovalRequest.findUnique({ where: { id } });
        return r && {
          status: r.status,
          requestedBy: r.requestedByName,
          requestedAt: r.createdAt,
          reason: r.reason,
          summary: {
            productName: r.productName,
            productSku: r.productSku,
            variationLabel: r.variationLabel,
            currentQty: r.currentQty,
            requestedQty: r.requestedQty,
            source: r.source,
          },
        };
      }
      if (type === "VOID") {
        const r = await db.voidApprovalRequest.findUnique({ where: { id } });
        return r && {
          status: r.status,
          requestedBy: r.requestedByName,
          requestedByRole: r.requestedByRole,
          requestedAt: r.createdAt,
          reason: r.reason,
          summary: { posOrderNumber: r.posOrderNumber, orderTotal: r.orderTotal },
        };
      }
      if (type === "WAREHOUSE") {
        const r = await db.warehouseApproval.findUnique({ where: { id } });
        return r && {
          status: r.status,
          requestedBy: r.requestedByName,
          requestedByRole: r.requestedByRole,
          requestedAt: r.createdAt,
          reason: null,
          summary: { action: r.action, description: r.summary, reference: (r as any).reference ?? null, details: (r as any).details ?? null, evidenceCount: ((r as any).evidenceIds ?? []).length, verifiedByName: (r as any).verifiedByName ?? null, verifyNote: (r as any).verifyNote ?? null, failureReason: (r as any).failureReason ?? null },
        };
      }
      const r = await db.productDeleteApprovalRequest.findUnique({ where: { id } });
      return r && {
        status: r.status,
        requestedBy: r.requestedByName,
        requestedByRole: r.requestedByRole,
        requestedAt: r.createdAt,
        reason: r.reason,
        summary: {
          productName: r.productName,
          productSku: r.productSku,
          relatedRecords: r.relatedRecords,
        },
      };
    },

    getActiveAdmin: async (userId) => {
      const u = await db.user.findUnique({
        where: { id: userId },
        select: { id: true, name: true, role: true },
      });
      return u && u.role === "ADMIN" ? { id: u.id, name: u.name } : null;
    },

    runDecision,
  };
}
