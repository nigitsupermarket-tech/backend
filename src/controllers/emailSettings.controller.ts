// backend/src/controllers/emailSettings.controller.ts — one email setting for all three apps (admin only)
import { RequestHandler, Response } from "express";
import prisma from "../config/database";
import { AppError } from "../utils/appError";
import { AuthRequest } from "../middlewares/auth.middleware";
import { resolveEmailCfg, maskKey, sendViaResend } from "../lib/emailProvider";
import { resetEmailConfigCache, sendEmail } from "../services/email.service";

const h = (fn: (req: AuthRequest, res: Response) => Promise<any>): RequestHandler => (req, res, next) => { fn(req as AuthRequest, res).catch(next); };
const view = (row: any) => {
  const cfg = resolveEmailCfg(row);
  return { provider: cfg.provider, chosen: row?.provider ?? "RESEND", fromName: cfg.fromName, fromEmail: cfg.fromEmail, hasKey: !!cfg.resendApiKey, keyHint: maskKey(cfg.resendApiKey), keyFrom: row?.resendApiKey ? "settings" : cfg.resendApiKey ? "environment" : null };
};

export const getEmail = h(async (_req, res) => { res.json({ status: "success", data: view(await prisma.emailSetting.findUnique({ where: { key: "main" } })) }); });
export const putEmail = h(async (req, res) => {
  const b = req.body ?? {}; const data: any = {};
  if (b.provider !== undefined) { if (!["RESEND", "SMTP"].includes(b.provider)) throw new AppError("Provider must be RESEND or SMTP", 400); data.provider = b.provider; }
  if (b.fromName !== undefined) { const s = String(b.fromName).trim(); if (!s || s.length > 80) throw new AppError("From name is required (80 characters max)", 400); data.fromName = s; }
  if (b.fromEmail !== undefined) { const s = String(b.fromEmail).trim().toLowerCase(); if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(s)) throw new AppError("From email is invalid", 400); data.fromEmail = s; }
  // the key is write-only: blank/missing keeps the saved one, "" with clearKey removes it
  if (typeof b.resendApiKey === "string" && b.resendApiKey.trim()) { const k = b.resendApiKey.trim(); if (!/^re_[A-Za-z0-9_\-]{10,}$/.test(k)) throw new AppError("That does not look like a Resend API key (it starts with re_)", 400); data.resendApiKey = k; }
  if (b.clearKey === true) data.resendApiKey = null;
  const row = await prisma.emailSetting.upsert({ where: { key: "main" }, update: data, create: { key: "main", ...data } });
  resetEmailConfigCache();
  res.json({ status: "success", data: view(row) });
});
export const testEmail = h(async (req, res) => {
  const to = String(req.body?.to ?? req.user?.email ?? "").trim();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(to)) throw new AppError("Enter an email address to send the test to", 400);
  resetEmailConfigCache();
  const row = await prisma.emailSetting.findUnique({ where: { key: "main" } }); const cfg = resolveEmailCfg(row);
  const msg = { to, subject: "Test email from your settings", html: "<p>This is a test. If you can read it, email is working.</p>" };
  try { if (cfg.provider === "RESEND") await sendViaResend(cfg, msg); else await sendEmail(msg); }
  catch (e: any) { throw new AppError(e?.message || "The test email failed", 502); }
  res.json({ status: "success", data: { sent: true, provider: cfg.provider, to } });
});
