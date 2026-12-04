// backend/src/lib/approvalLinkToken.ts
//
// Pure orchestration for email approval links — deliberately free of Prisma
// and Express so every rule below is unit-testable with an in-memory fake
// (see tests/approvalLink.test.ts). Production wiring lives in
// services/approvalLinkDecision.service.ts.
//
// RULES THIS FILE ENFORCES
//  - A link never expires, works ONCE, and is tied to exactly ONE request.
//  - getLinkDetails (HTTP GET) NEVER changes state. Email scanners and mail
//    apps open links automatically; opening must only display details.
//  - submitLinkDecision (HTTP POST) atomically CLAIMS the link before doing
//    anything, so two admins pressing Approve at once cannot both succeed.
//  - If the underlying action fails (order already voided, product already
//    deleted…) the claim is RELEASED and the request stays PENDING — the same
//    outcome as a failed approval in the app.
//  - Every "can't use this link" reason (unknown, used, feature off, request
//    already decided, approver no longer an active ADMIN) throws the SAME
//    LinkInvalidError, so the public endpoint reveals nothing to a prober.
import crypto from "crypto";

export type ApprovalRequestType = "STOCK" | "VOID" | "PRODUCT_DELETE" | "WAREHOUSE";
export type Decision = "APPROVE" | "REJECT";

export class LinkInvalidError extends Error {
  constructor() {
    super("This link is no longer valid.");
    this.name = "LinkInvalidError";
  }
}

export class DecisionInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DecisionInputError";
  }
}

export interface LinkRecord {
  id: string;
  requestType: ApprovalRequestType;
  requestId: string;
  recipientEmail: string;
  adminUserId: string;
  usedAt: Date | null;
}

export interface RequestView {
  status: string;
  requestedBy: string;
  requestedByRole?: string | null;
  requestedAt: Date;
  reason?: string | null;
  summary: Record<string, unknown>;
}

export interface ApprovalDeps {
  isEnabled(): Promise<boolean>;
  findLinkByHash(hash: string): Promise<LinkRecord | null>;
  claimLink(id: string, decision: Decision): Promise<boolean>;
  releaseLink(id: string): Promise<void>;
  markSiblingsUsed(
    type: ApprovalRequestType,
    requestId: string,
    exceptLinkId: string,
    decision: Decision,
  ): Promise<void>;
  loadRequest(
    type: ApprovalRequestType,
    requestId: string,
  ): Promise<RequestView | null>;
  getActiveAdmin(userId: string): Promise<{ id: string; name: string } | null>;
  runDecision(
    type: ApprovalRequestType,
    requestId: string,
    decision: Decision,
    actor: { id: string; name: string },
    note?: string,
  ): Promise<void>;
}

/** 32 random bytes, base64url (43 chars). Only its hash is ever stored. */
export function generateToken(): string {
  return crypto.randomBytes(32).toString("base64url");
}

/** SHA-256 hex. Fast hashing is fine: the token already has 256 bits of entropy. */
export function hashToken(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

// Shared by GET and POST so both apply exactly the same validity rules.
async function resolveValidLink(token: string, deps: ApprovalDeps) {
  if (typeof token !== "string" || token.length === 0) throw new LinkInvalidError();
  if (!(await deps.isEnabled())) throw new LinkInvalidError();

  const link = await deps.findLinkByHash(hashToken(token));
  if (!link || link.usedAt) throw new LinkInvalidError();

  const request = await deps.loadRequest(link.requestType, link.requestId);
  if (!request || !["PENDING", "FAILED"].includes(request.status)) throw new LinkInvalidError();

  const admin = await deps.getActiveAdmin(link.adminUserId);
  if (!admin) throw new LinkInvalidError();

  return { link, request, admin };
}

export async function getLinkDetails(
  token: string,
  deps: ApprovalDeps,
): Promise<{ type: ApprovalRequestType; request: RequestView }> {
  const { link, request } = await resolveValidLink(token, deps);
  return { type: link.requestType, request };
}

export async function submitLinkDecision(
  token: string,
  decision: Decision,
  note: string | undefined,
  deps: ApprovalDeps,
): Promise<{ decision: Decision }> {
  if (decision !== "APPROVE" && decision !== "REJECT") {
    throw new DecisionInputError("decision must be APPROVE or REJECT");
  }
  const cleanNote = typeof note === "string" ? note.trim() : "";
  if (decision === "REJECT" && cleanNote.length === 0) {
    throw new DecisionInputError("A reason is required to decline a request.");
  }

  const { link, admin } = await resolveValidLink(token, deps);

  // Atomic claim: only one caller can flip usedAt from null.
  const claimed = await deps.claimLink(link.id, decision);
  if (!claimed) throw new LinkInvalidError();

  try {
    await deps.runDecision(
      link.requestType,
      link.requestId,
      decision,
      { id: admin.id, name: admin.name },
      cleanNote || undefined,
    );
  } catch (err) {
    await deps.releaseLink(link.id);
    throw err;
  }

  await deps.markSiblingsUsed(link.requestType, link.requestId, link.id, decision);
  return { decision };
}
