// backend/src/middlewares/restaurantAccess.ts
// Restaurant API gate. Reads the user from the DB on every call (like the warehouse gate), so removing someone's
// restaurant access or changing their role takes effect at once, not at token expiry.
import { Response, NextFunction } from "express";
import prisma from "../config/database";
import { AppError } from "../utils/appError";
import { AuthRequest, protect } from "./auth.middleware";
import { canEnterApp } from "../lib/appAccess";
import { policyFor, RPolicy, RESTAURANT_ROLES } from "../lib/restaurantLogic";

export interface RsRequest extends AuthRequest { rs?: { policy: RPolicy; name: string; role: string; id: string; station: string | null } }

const check = async (req: RsRequest, _res: Response, next: NextFunction) => {
  try {
    const u = await prisma.user.findUnique({ where: { id: req.user!.userId }, select: { id: true, name: true, role: true, appAccess: true, restaurantStation: true } });
    if (!u) throw new AppError("Account not found", 401);
    if (!(RESTAURANT_ROLES as readonly string[]).includes(u.role) || !canEnterApp(u.role, u.appAccess as string[], "RESTAURANT")) throw new AppError("You do not have access to the restaurant", 403);
    req.rs = { policy: policyFor(u.role), name: u.name, role: u.role, id: u.id, station: (u as any).restaurantStation ?? null };
    next();
  } catch (e) { next(e); }
};
export const restaurantAccess = [protect, check];
export const needR = (key: keyof RPolicy) => (req: RsRequest, _res: Response, next: NextFunction) =>
  req.rs?.policy[key] ? next() : next(new AppError("You do not have permission to do that", 403));
