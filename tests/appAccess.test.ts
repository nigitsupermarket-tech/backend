import assert from "node:assert/strict";
import { canEnterApp, effectiveAppAccess, sanitizeAppAccess, APPS } from "../src/lib/appAccess";

assert.deepEqual([...APPS], ["WAREHOUSE", "SUPERMARKET", "RESTAURANT"]);

// Admin + accountant enter every app regardless of the list
for (const role of ["ADMIN", "ACCOUNTANT"])
  for (const app of APPS) assert.equal(canEnterApp(role, [], app), true, `${role}/${app}`);

// Others need the app on their list
assert.equal(canEnterApp("MANAGER", ["WAREHOUSE"], "WAREHOUSE"), true);
assert.equal(canEnterApp("MANAGER", ["WAREHOUSE"], "SUPERMARKET"), false);
assert.equal(canEnterApp("STAFF", ["SUPERMARKET", "WAREHOUSE"], "WAREHOUSE"), true);
assert.equal(canEnterApp("WAREHOUSE", ["WAREHOUSE"], "WAREHOUSE"), true);
assert.equal(canEnterApp("WAREHOUSE", ["WAREHOUSE"], "SUPERMARKET"), false);
assert.equal(canEnterApp("SALES", ["RESTAURANT"], "WAREHOUSE"), false);
// customers never
assert.equal(canEnterApp("CUSTOMER", ["WAREHOUSE"], "WAREHOUSE"), false);
// unknown app / garbage → false
assert.equal(canEnterApp("STAFF", ["SUPERMARKET"], "NOPE" as any), false);

// legacy staff with no list keep the supermarket app (nobody locked out on deploy)
assert.deepEqual(effectiveAppAccess("STAFF", []), ["SUPERMARKET"]);
assert.deepEqual(effectiveAppAccess("MANAGER", undefined), ["SUPERMARKET"]);
assert.deepEqual(effectiveAppAccess("SALES", null), ["SUPERMARKET"]);
assert.deepEqual(effectiveAppAccess("WAREHOUSE", []), []); // new role never inherits supermarket
assert.deepEqual(effectiveAppAccess("CUSTOMER", []), []);
assert.deepEqual(effectiveAppAccess("STAFF", ["WAREHOUSE"]), ["WAREHOUSE"]);
assert.deepEqual(effectiveAppAccess("ADMIN", []), [...APPS]);
assert.deepEqual(effectiveAppAccess("ACCOUNTANT", []), [...APPS]);

// sanitize: dedupe, drop junk, uppercase
assert.deepEqual(sanitizeAppAccess(["warehouse", "WAREHOUSE", "bogus", 5 as any]), ["WAREHOUSE"]);
assert.deepEqual(sanitizeAppAccess(undefined), []);
assert.deepEqual(sanitizeAppAccess("WAREHOUSE" as any), []);
console.log("appAccess: all tests passed");
