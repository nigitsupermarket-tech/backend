// Run: npx tsx tests/approvalLink.test.ts
import assert from "node:assert/strict";
import {
  generateToken,
  hashToken,
  getLinkDetails,
  submitLinkDecision,
  LinkInvalidError,
  DecisionInputError,
  type ApprovalDeps,
  type LinkRecord,
  type RequestView,
} from "../src/lib/approvalLinkToken";

// ── In-memory fake of ApprovalDeps ──────────────────────────────────
function makeDeps(over: Partial<{
  enabled: boolean;
  link: LinkRecord | null;
  request: RequestView | null;
  admin: { id: string; name: string } | null;
  claimResult: boolean;
  runError: Error | null;
}> = {}) {
  const state = {
    enabled: over.enabled ?? true,
    link: (over.link === undefined
      ? {
          id: "L1",
          requestType: "STOCK",
          requestId: "R1",
          recipientEmail: "a@x.com",
          adminUserId: "A1",
          usedAt: null,
        }
      : over.link) as LinkRecord | null,
    request: (over.request === undefined
      ? {
          status: "PENDING",
          requestedBy: "Precious",
          requestedByRole: "STAFF",
          requestedAt: new Date("2026-12-01T10:00:00Z"),
          reason: "recount",
          summary: { productName: "Milo" },
        }
      : over.request) as RequestView | null,
    admin: over.admin === undefined ? { id: "A1", name: "Boss" } : over.admin,
    claimResult: over.claimResult ?? true,
    runError: over.runError ?? null,
  };
  const calls: Record<string, any[][]> = {
    claim: [],
    release: [],
    siblings: [],
    run: [],
  };
  const deps: ApprovalDeps = {
    isEnabled: async () => state.enabled,
    findLinkByHash: async (hash) =>
      state.link && hash === hashToken("good-token") ? state.link : null,
    claimLink: async (id, decision) => {
      calls.claim.push([id, decision]);
      return state.claimResult;
    },
    releaseLink: async (id) => {
      calls.release.push([id]);
    },
    markSiblingsUsed: async (t, r, except, d) => {
      calls.siblings.push([t, r, except, d]);
    },
    loadRequest: async () => state.request,
    getActiveAdmin: async () => state.admin,
    runDecision: async (t, r, d, actor, note) => {
      calls.run.push([t, r, d, actor, note]);
      if (state.runError) throw state.runError;
    },
  };
  return { deps, calls, state };
}

async function rejects(p: Promise<unknown>, ctor: Function, label: string) {
  await assert.rejects(p, (e: any) => e instanceof ctor, label);
}

(async () => {
  // ── token helpers ────────────────────────────────────────────────
  const t1 = generateToken();
  const t2 = generateToken();
  assert.match(t1, /^[A-Za-z0-9_-]{43}$/, "token is 32 bytes base64url");
  assert.notEqual(t1, t2);
  assert.match(hashToken("x"), /^[0-9a-f]{64}$/);
  assert.equal(hashToken("x"), hashToken("x"));
  assert.notEqual(hashToken("x"), hashToken("y"));

  // ── getLinkDetails: valid, and NEVER consumes the link ───────────
  {
    const { deps, calls, state } = makeDeps();
    for (let i = 0; i < 3; i++) {
      const r = await getLinkDetails("good-token", deps);
      assert.equal(r.type, "STOCK");
      assert.equal(r.request.requestedBy, "Precious");
    }
    assert.equal(calls.claim.length, 0, "GET never claims");
    assert.equal(state.link!.usedAt, null, "GET leaves link unused");
  }

  // ── getLinkDetails: every invalid case → LinkInvalidError ────────
  await rejects(getLinkDetails("wrong", makeDeps().deps), LinkInvalidError, "unknown token");
  await rejects(
    getLinkDetails("good-token", makeDeps({ link: { id: "L1", requestType: "STOCK", requestId: "R1", recipientEmail: "a@x.com", adminUserId: "A1", usedAt: new Date() } }).deps),
    LinkInvalidError,
    "used link",
  );
  await rejects(getLinkDetails("good-token", makeDeps({ enabled: false }).deps), LinkInvalidError, "feature off");
  await rejects(
    getLinkDetails("good-token", makeDeps({ request: { status: "APPROVED", requestedBy: "x", requestedAt: new Date(), summary: {} } }).deps),
    LinkInvalidError,
    "request already decided",
  );
  await rejects(getLinkDetails("good-token", makeDeps({ request: null }).deps), LinkInvalidError, "request missing");
  await rejects(getLinkDetails("good-token", makeDeps({ admin: null }).deps), LinkInvalidError, "approver no longer an active admin");

  // ── submitLinkDecision: reject needs a real note ─────────────────
  {
    const { deps, calls } = makeDeps();
    await rejects(submitLinkDecision("good-token", "REJECT", "   ", deps), DecisionInputError, "blank reject note");
    await rejects(submitLinkDecision("good-token", "REJECT", undefined, deps), DecisionInputError, "missing reject note");
    assert.equal(calls.claim.length, 0, "link untouched when note invalid");
  }

  // ── submitLinkDecision: approve success path ─────────────────────
  {
    const { deps, calls } = makeDeps();
    const res = await submitLinkDecision("good-token", "APPROVE", undefined, deps);
    assert.deepEqual(res, { decision: "APPROVE" });
    assert.equal(calls.claim.length, 1);
    assert.deepEqual(calls.claim[0], ["L1", "APPROVE"]);
    assert.deepEqual(calls.run[0], ["STOCK", "R1", "APPROVE", { id: "A1", name: "Boss" }, undefined]);
    assert.deepEqual(calls.siblings[0], ["STOCK", "R1", "L1", "APPROVE"]);
    assert.equal(calls.release.length, 0);
  }

  // ── reject success passes the trimmed note ───────────────────────
  {
    const { deps, calls } = makeDeps();
    await submitLinkDecision("good-token", "REJECT", "  wrong count  ", deps);
    assert.equal(calls.run[0][2], "REJECT");
    assert.equal(calls.run[0][4], "wrong count");
  }

  // ── race: someone else claimed first ─────────────────────────────
  {
    const { deps, calls } = makeDeps({ claimResult: false });
    await rejects(submitLinkDecision("good-token", "APPROVE", undefined, deps), LinkInvalidError, "lost the claim race");
    assert.equal(calls.run.length, 0, "action never runs without the claim");
  }

  // ── action fails → link released, error rethrown, siblings kept ──
  {
    const { deps, calls } = makeDeps({ runError: new Error("order already voided") });
    await assert.rejects(
      submitLinkDecision("good-token", "APPROVE", undefined, deps),
      /order already voided/,
    );
    assert.deepEqual(calls.release[0], ["L1"], "claim released");
    assert.equal(calls.siblings.length, 0, "siblings stay valid");
  }

  // ── feature off on POST ──────────────────────────────────────────
  {
    const { deps, calls } = makeDeps({ enabled: false });
    await rejects(submitLinkDecision("good-token", "APPROVE", undefined, deps), LinkInvalidError, "POST while off");
    assert.equal(calls.claim.length, 0);
  }

  console.log("approvalLink: all tests passed");
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
