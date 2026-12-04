// backend/src/middlewares/warehouseAccess.ts
// Warehouse API gate. Unlike restrictTo (which trusts the JWT claim), this reads
// the user from the DB on every call, so removing someone's WAREHOUSE access or
// changing their role takes effect immediately, not at token expiry.
import { Response, NextFunction } from "express";
import prisma from "../config/database";
import { AppError } from "../utils/appError";
import { AuthRequest, protect } from "./auth.middleware";
import { canEnterApp } from "../lib/appAccess";
import { policyFor, Policy } from "../lib/warehousePolicy";

export interface WhRequest extends AuthRequest {
  wh?: { policy: Policy; name: string; role: string; id: string };
}

const check = async (req: WhRequest, _res: Response, next: NextFunction) => {
  try {
    const u = await prisma.user.findUnique({ where: { id: req.user!.userId }, select: { id: true, name: true, role: true, appAccess: true } });
    if (!u) throw new AppError("Account not found", 401);
    if (!canEnterApp(u.role, u.appAccess as string[], "WAREHOUSE")) throw new AppError("You do not have access to the warehouse", 403);
    const policy = policyFor(u.role);
    if (!policy.canView) throw new AppError("You do not have access to the warehouse", 403);
    req.wh = { policy, name: u.name, role: u.role, id: u.id };
    next();
  } catch (e) { next(e); }
};

export const warehouseAccess = [protect, check];

export const need = (key: keyof Policy) => (req: WhRequest, _res: Response, next: NextFunction) =>
  req.wh?.policy[key] ? next() : next(new AppError("You do not have permission to do that", 403));
