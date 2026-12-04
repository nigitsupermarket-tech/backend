// backend/src/services/warehouseActivity.service.ts
// The warehouse activity log: who did what, when. Writing a line never fails a request — a
// logging problem must not stop someone receiving stock — but the line IS written before the
// response goes out, because on a serverless host work left running after the reply can be cut off.
import { NextFunction, Response } from "express";
import prisma from "../config/database";
import type { WhRequest } from "../middlewares/warehouseAccess";
import { describeRequest } from "../lib/warehouseActivity";

export interface ActivityEntry {
  userId?: string | null; userName: string; userRole?: string | null;
  action: string; entity: string; entityId?: string | null; label?: string | null; summary: string;
  via?: "app" | "email-link" | "system"; ip?: string | null;
}

export async function recordActivity(e: ActivityEntry): Promise<void> {
  try {
    await prisma.warehouseActivity.create({
      data: {
        userId: e.userId || undefined, userName: e.userName, userRole: e.userRole ?? undefined, action: e.action, entity: e.entity,
        entityId: e.entityId ?? undefined, label: e.label ?? undefined, summary: e.summary.slice(0, 400), via: e.via ?? "app", ip: e.ip ?? undefined,
      } as any,
    });
  } catch (err: any) { console.error("[warehouse-activity] could not write:", err?.message); }
}

const ipOf = (req: WhRequest) => (req.headers["x-forwarded-for"] as string | undefined)?.split(",")[0]?.trim() || req.socket?.remoteAddress || null;

/**
 * Mounted after the access check. Records every change a signed-in person makes (and refused
 * attempts) by looking at the finished response. Handlers that log themselves (approvals, which
 * can also be decided from an email link) set res.locals.audited to skip this one.
 */
export function auditTrail(req: WhRequest, res: Response, next: NextFunction) {
  if (!req.wh) return next();
  const base = { userId: req.wh.id, userName: req.wh.name, userRole: req.wh.role, ip: ipOf(req) };
  const describe = (status: number, data?: any) => describeRequest({ method: req.method, route: req.route?.path ?? req.path, params: req.params as any, body: req.body, status, data });

  const json = res.json.bind(res);
  res.json = ((body: any) => {
    if (res.locals.audited) return json(body);
    const d = describe(res.statusCode, body?.data);
    if (!d) return json(body);
    recordActivity({ ...base, ...d }).finally(() => json(body));
    return res;
  }) as typeof res.json;

  // Downloads are sent as files, not JSON.
  if (req.method === "GET" && req.path.startsWith("/export/")) {
    const send = res.send.bind(res);
    res.send = ((body: any) => {
      const d = describe(res.statusCode);
      if (!d) return send(body);
      recordActivity({ ...base, ...d }).finally(() => send(body));
      return res;
    }) as typeof res.send;
  }
  next();
}

// ── reading the log ──────────────────────────────────────────────────────────
export interface ActivityQuery { userId?: string; entity?: string; action?: string; q?: string; from?: Date; to?: Date; page: number; limit: number }

export async function listActivity(q: ActivityQuery) {
  const where: any = {};
  if (q.userId) where.userId = q.userId;
  if (q.entity) where.entity = q.entity;
  if (q.action) where.action = q.action;
  if (q.from || q.to) where.createdAt = { ...(q.from ? { gte: q.from } : {}), ...(q.to ? { lte: q.to } : {}) };
  const text = q.q?.trim().toLowerCase();
  if (!text) {
    const [rows, total] = await Promise.all([
      prisma.warehouseActivity.findMany({ where, orderBy: { createdAt: "desc" }, skip: (q.page - 1) * q.limit, take: q.limit }),
      prisma.warehouseActivity.count({ where }),
    ]);
    return { rows, total, pages: Math.max(1, Math.ceil(total / q.limit)) };
  }
  // Free text is matched here (the database has no cheap contains-on-several-fields); capped to the newest 3,000.
  const all = ((await prisma.warehouseActivity.findMany({ where, orderBy: { createdAt: "desc" }, take: 3000 })) as any[])
    .filter((r) => `${r.summary} ${r.label ?? ""} ${r.userName}`.toLowerCase().includes(text));
  return { rows: all.slice((q.page - 1) * q.limit, q.page * q.limit), total: all.length, pages: Math.max(1, Math.ceil(all.length / q.limit)) };
}
