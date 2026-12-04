// Regression: contact.routes is mounted at the bare API prefix and does
// router.use(protect, staffOrAdmin), which swallows EVERY path mounted after it.
// Public endpoints (guest product requests, email approval links) must be
// mounted BEFORE it, or guests get "Not authorized, token invalid".
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const src = readFileSync(join(__dirname, "../src/app.ts"), "utf8");
const idx = (s: string) => {
  const i = src.indexOf(s);
  assert.ok(i >= 0, `app.ts must mount ${s}`);
  return i;
};
const contact = idx("app.use(API_PREFIX, contactRoutes)");
for (const p of ["/product-requests", "/approval-links", "/warehouse"]) {
  assert.ok(idx("`${API_PREFIX}" + p + "`") < contact, `${p} must be mounted before contactRoutes`);
}
console.log("mountOrder: all tests passed");
