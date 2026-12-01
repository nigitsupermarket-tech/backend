// Run: npx tsx tests/redactUrl.test.ts
import assert from "node:assert/strict";
import { redactApprovalToken } from "../src/lib/redactUrl";

assert.equal(redactApprovalToken("/api/v1/approval-links/abcDEF_123-xyz"), "/api/v1/approval-links/[redacted]");
assert.equal(redactApprovalToken("/api/v1/approval-links/abcDEF_123-xyz/decision"), "/api/v1/approval-links/[redacted]/decision");
assert.equal(redactApprovalToken("/api/v1/approval-links/tok?x=1"), "/api/v1/approval-links/[redacted]?x=1");
assert.equal(redactApprovalToken("/api/v1/products/123"), "/api/v1/products/123", "other URLs untouched");
assert.equal(redactApprovalToken(undefined), "", "undefined-safe");
assert.ok(!redactApprovalToken("/api/v1/approval-links/SECRETSECRET/decision").includes("SECRET"));
console.log("redactUrl: all tests passed");
