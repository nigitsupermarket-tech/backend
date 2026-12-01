// Run: npx tsx tests/cartSchema.test.ts   (optionally: SCHEMA=/path/to/schema.prisma)
// Guards against the recurring "Cart sync issue" / `prisma db push` failure:
// @unique on an OPTIONAL Mongo field becomes a plain unique index, so only one
// guest cart (userId null) and one user cart (sessionId null) can ever exist.
// Uniqueness is enforced by the PARTIAL indexes in src/lib/cartIndexes.ts instead.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const file = process.env.SCHEMA || path.join(__dirname, "../prisma/schema.prisma");
const schema = fs.readFileSync(file, "utf8");
const block = (kind: string, name: string) => {
  const m = schema.match(new RegExp(`${kind}\\s+${name}\\s*\\{([\\s\\S]*?)\\n\\}`));
  assert.ok(m, `${kind} ${name} not found`);
  return m![1];
};

const cart = block("model", "Cart");
assert.doesNotMatch(cart, /^\s*userId\s+.*@unique/m, "Cart.userId must not be @unique (breaks guest carts)");
assert.doesNotMatch(cart, /^\s*sessionId\s+.*@unique/m, "Cart.sessionId must not be @unique (breaks user carts)");
assert.doesNotMatch(cart, /@@unique/, "no composite/plain unique on Cart");
assert.match(cart, /@@index\(\[userId\]\)/, "userId stays indexed for lookups");
assert.match(cart, /@@index\(\[sessionId\]\)/, "sessionId stays indexed for lookups");

// A 1:1 relation FORCES @unique on the FK, so User must hold carts as a list.
const user = block("model", "User");
assert.doesNotMatch(user, /^\s*cart\s+Cart\?/m, "User.cart must not be one-to-one (needs @unique)");
assert.match(user, /^\s*carts\s+Cart\[\]/m, "User.carts must be a list");

console.log("cartSchema: all tests passed");
