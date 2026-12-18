import assert from "node:assert/strict";
import { scaleLinkedClauses } from "../src/lib/scaleFilter";

// "true" → must have a non-null, non-empty ware code
assert.deepEqual(scaleLinkedClauses("true"), [
  { scaleWareCode: { not: null } },
  { scaleWareCode: { not: "" } },
]);

// "false" → null, missing (Prisma null match) or empty string
assert.deepEqual(scaleLinkedClauses("false"), [
  { OR: [{ scaleWareCode: null }, { scaleWareCode: "" }] },
]);

// anything else → no filter at all
for (const v of [undefined, "", "all", "TRUE", "1", null, ["true"]]) {
  assert.deepEqual(scaleLinkedClauses(v), [], `value ${JSON.stringify(v)}`);
}

// result is safe to append to an existing AND (search/barcode case)
const where: any = { AND: [{ OR: [{ name: "x" }] }] };
where.AND = [...(where.AND || []), ...scaleLinkedClauses("true")];
assert.equal(where.AND.length, 3);

console.log("scaleFilter: all passed");
