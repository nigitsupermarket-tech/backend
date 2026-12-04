// backend/src/lib/approvalState.ts
// The life of a warehouse approval request.
//
//   PENDING ──claim──▶ PROCESSING ──stock + movements committed──▶ APPLIED
//      │                   │ failure                                  (older rows say APPROVED: same thing)
//      │                   ▼
//      │                FAILED ──retry──▶ PROCESSING
//      └──reject──▶ REJECTED
//
// APPLIED is only ever written after the stock change and its movement records are saved, so "approved"
// can never mean "approved but the stock was not moved". A request left in PROCESSING by a crash is
// picked up again after STALE_PROCESSING_MS.
export type ApprovalStatus = "PENDING" | "PROCESSING" | "APPLIED" | "FAILED" | "REJECTED" | "APPROVED";

export const STALE_PROCESSING_MS = 5 * 60 * 1000;

export const isApplied = (s: string) => s === "APPLIED" || s === "APPROVED";
/** Still needs someone's attention: waiting, being applied, or failed and retryable. */
export const isOpen = (s: string) => s === "PENDING" || s === "PROCESSING" || s === "FAILED";

export interface Claim { ok: boolean; resume: boolean; reason?: string }

export function claimable(a: { status: string; processingAt?: Date | string | null }, now = new Date()): Claim {
  switch (a.status) {
    case "PENDING": return { ok: true, resume: false };
    case "FAILED": return { ok: true, resume: true };
    case "PROCESSING": {
      const at = a.processingAt ? new Date(a.processingAt).getTime() : 0;
      return now.getTime() - at >= STALE_PROCESSING_MS
        ? { ok: true, resume: true }
        : { ok: false, resume: false, reason: "This request is being applied right now" };
    }
    case "APPLIED": case "APPROVED": return { ok: false, resume: false, reason: "This request was already approved and applied" };
    case "REJECTED": return { ok: false, resume: false, reason: "This request was rejected" };
    default: return { ok: false, resume: false, reason: "Request is no longer pending" };
  }
}

/** Anyone but the owner is barred from deciding their own request. */
export const selfDecisionBlocked = (actorId: string, actorRole: string, requestedBy: string) => actorId === requestedBy && actorRole !== "ADMIN";

/** Words for the queue. */
export const statusLabel = (s: string) => ({ PENDING: "Waiting", PROCESSING: "Applying", APPLIED: "Approved", APPROVED: "Approved", FAILED: "Failed — retry or reject", REJECTED: "Rejected" } as Record<string, string>)[s] ?? s;
