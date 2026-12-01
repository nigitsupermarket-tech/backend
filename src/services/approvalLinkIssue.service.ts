// backend/src/services/approvalLinkIssue.service.ts
//
// Creates the per-admin one-time approval links that get embedded in the
// request emails. Imported by email.service.ts, so this file may depend on
// prisma ONLY — never on controllers (would create an import cycle).
import prisma from "../config/database";
import {
  generateToken,
  hashToken,
  type ApprovalRequestType,
} from "../lib/approvalLinkToken";

export async function createApprovalLinks(
  params: {
    requestType: ApprovalRequestType;
    requestId: string;
    recipientEmails: string[];
  },
  db: typeof prisma = prisma,
): Promise<Map<string, string>> {
  const urls = new Map<string, string>();

  // Master switch: off (or no settings row yet) → no links at all.
  const settings = await db.siteSetting.findFirst();
  if (!(settings as any)?.emailApprovalEnabled) return urls;

  const wanted = new Set(
    params.recipientEmails.map((e) => e.trim().toLowerCase()).filter(Boolean),
  );
  if (wanted.size === 0) return urls;

  // Only real, current ADMIN accounts may receive an approval link. Emails
  // are matched case-insensitively in JS (Mongo `in` is case-sensitive).
  const admins = await db.user.findMany({
    where: { role: "ADMIN" },
    select: { id: true, email: true },
  });

  const base = process.env.ADMIN_URL || process.env.CLIENT_URL || "";
  for (const admin of admins) {
    const email = admin.email.toLowerCase();
    if (!wanted.has(email) || urls.has(email)) continue;
    const token = generateToken();
    await db.approvalLink.create({
      data: {
        requestType: params.requestType,
        requestId: params.requestId,
        tokenHash: hashToken(token),
        recipientEmail: email,
        adminUserId: admin.id,
        // Written explicitly (not left unset) so the atomic claim's
        // `usedAt: null` filter matches on MongoDB.
        usedAt: null,
      },
    });
    urls.set(email, `${base}/approve/${token}`);
  }
  return urls;
}
