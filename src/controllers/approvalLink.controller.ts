// backend/src/controllers/approvalLink.controller.ts
//
// PUBLIC endpoints (no login) behind the emailed approval links.
//  GET  /api/v1/approval-links/:token            → request details (read-only)
//  POST /api/v1/approval-links/:token/decision   → approve / decline (once)
// The unguessable token IS the credential. Every "can't use this link"
// reason returns the same generic 404 so nothing leaks to a prober.
import { Request, Response, NextFunction } from "express";
import {
  getLinkDetails,
  submitLinkDecision,
  LinkInvalidError,
  DecisionInputError,
} from "../lib/approvalLinkToken";
import { AppError } from "../utils/appError";
import { buildApprovalDeps } from "../services/approvalLinkDecision.service";

const noStore = (res: Response) => {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Robots-Tag", "noindex, nofollow");
};

const invalid = (res: Response) =>
  res.status(404).json({ success: false, message: "This link is no longer valid." });

export const getApprovalLink = async (req: Request, res: Response, next: NextFunction) => {
  noStore(res);
  try {
    const data = await getLinkDetails(String(req.params.token), buildApprovalDeps());
    res.status(200).json({ success: true, data });
  } catch (err) {
    if (err instanceof LinkInvalidError) return invalid(res);
    next(err);
  }
};

export const decideApprovalLink = async (req: Request, res: Response, next: NextFunction) => {
  noStore(res);
  try {
    const { decision, note } = req.body ?? {};
    const out = await submitLinkDecision(
      String(req.params.token),
      decision,
      typeof note === "string" ? note : undefined,
      buildApprovalDeps(),
    );
    res.status(200).json({ success: true, data: out });
  } catch (err) {
    if (err instanceof LinkInvalidError) return invalid(res);
    if (err instanceof DecisionInputError)
      return res.status(400).json({ success: false, message: err.message });
    // The action itself failed (order already voided, product gone…). The link
    // was released, so the admin may retry — but a 404 here would make the page
    // claim "link no longer valid", which is wrong. Report it as a conflict.
    if (err instanceof AppError) {
      const status = err.statusCode === 404 ? 409 : err.statusCode;
      return res.status(status).json({ success: false, message: err.message });
    }
    next(err);
  }
};
