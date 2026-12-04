import assert from "node:assert/strict";
import { allocateFefo } from "../src/lib/batchAllocation";
import { missingUploads, validateUploadRequest, buildObjectKey, UPLOAD_KINDS } from "../src/lib/uploadRules";
import { fetchExternalRate, pickDefaultRate } from "../src/lib/exchangeRates";
import { policyFor, needsApproval } from "../src/lib/warehousePolicy";

// ── FEFO: earliest expiry first; no-expiry last; skips non-ACTIVE and empty ──
{
  const d = (s: string) => new Date(s);
  const batches = [
    { id: "late", qty: 50, expiryDate: d("2027-06-01"), status: "ACTIVE", receivedAt: d("2026-01-01") },
    { id: "none", qty: 50, expiryDate: null, status: "ACTIVE", receivedAt: d("2025-01-01") },
    { id: "soon", qty: 30, expiryDate: d("2026-12-20"), status: "ACTIVE", receivedAt: d("2026-02-01") },
    { id: "bad", qty: 99, expiryDate: d("2026-12-01"), status: "DAMAGED", receivedAt: d("2026-02-01") },
    { id: "empty", qty: 0, expiryDate: d("2026-12-02"), status: "ACTIVE", receivedAt: d("2026-02-01") },
  ];
  let r = allocateFefo(batches, 70);
  assert.deepEqual(r.picks, [{ batchId: "soon", qty: 30 }, { batchId: "late", qty: 40 }]);
  assert.equal(r.shortfall, 0);
  r = allocateFefo(batches, 200);
  assert.equal(r.shortfall, 200 - 130);
  assert.deepEqual(r.picks.map((p) => p.batchId), ["soon", "late", "none"]);
  assert.deepEqual(allocateFefo(batches, 0).picks, []);
  assert.throws(() => allocateFefo(batches, -1));
  // fractional kg stock
  assert.equal(allocateFefo([{ id: "a", qty: 2.5, expiryDate: null, status: "ACTIVE", receivedAt: d("2026-01-01") }], 1.25).picks[0].qty, 1.25);
}

// ── required uploads ──
{
  assert.ok(UPLOAD_KINDS.includes("PO_SUPPLIER_INVOICE"));
  const atts = [{ kind: "PO_SUPPLIER_INVOICE" }];
  assert.deepEqual(missingUploads(["PO_SUPPLIER_INVOICE", "GOODS_RECEIPT"], ["PO_SUPPLIER_INVOICE"], atts), []); // not required here
  assert.deepEqual(missingUploads(["PO_SUPPLIER_INVOICE", "GOODS_RECEIPT"], ["GOODS_RECEIPT"], atts), ["GOODS_RECEIPT"]);
  assert.deepEqual(missingUploads(["PO_SUPPLIER_INVOICE"], ["PO_SUPPLIER_INVOICE"], atts), []);
  assert.deepEqual(missingUploads([], ["GOODS_RECEIPT"], []), []); // nothing required → nothing missing
  assert.deepEqual(missingUploads(["GOODS_RECEIPT"], ["GOODS_RECEIPT"], []), ["GOODS_RECEIPT"]);

  const ok = { kind: "PO_SUPPLIER_INVOICE", fileName: "inv 1.pdf", contentType: "application/pdf", size: 1000 };
  assert.equal(validateUploadRequest(ok), null);
  assert.match(validateUploadRequest({ ...ok, contentType: "application/x-msdownload" })!, /type/i);
  assert.match(validateUploadRequest({ ...ok, size: 11 * 1024 * 1024 })!, /10 ?MB/i);
  assert.match(validateUploadRequest({ ...ok, size: 0 })!, /empty|size/i);
  assert.match(validateUploadRequest({ ...ok, kind: "HACK" })!, /kind/i);
  assert.match(validateUploadRequest({ ...ok, fileName: "" })!, /name/i);

  const k = buildObjectKey("PO_SUPPLIER_INVOICE", "../../etc/pass wd?.pdf", "abc123");
  assert.match(k, /^warehouse\/PO_SUPPLIER_INVOICE\/\d{4}\/\d{2}\/abc123-/);
  assert.ok(!k.includes("..") && !k.includes(" ") && !k.includes("?"));
}

// ── exchange rates ──
(async () => {
  const fakeFetch = (body: any, ok = true) => async () => ({ ok, status: ok ? 200 : 500, json: async () => body }) as any;
  // base EUR → rates.NGN is NGN per 1 EUR
  assert.equal(await fetchExternalRate("EUR", "NGN", { fetchImpl: fakeFetch({ result: "success", rates: { NGN: 1720.5 } }) }), 1720.5);
  await assert.rejects(fetchExternalRate("EUR", "NGN", { fetchImpl: fakeFetch({}, false) }), /rate/i);
  await assert.rejects(fetchExternalRate("EUR", "NGN", { fetchImpl: fakeFetch({ result: "success", rates: {} }) }), /rate/i);
  await assert.rejects(fetchExternalRate("EUR", "NGN", { fetchImpl: fakeFetch({ result: "success", rates: { NGN: -5 } }) }), /rate/i);
  await assert.rejects(fetchExternalRate("eur$", "NGN", { fetchImpl: fakeFetch({}) }), /currency/i);
  let seen = "";
  await fetchExternalRate("USD", "NGN", { urlTemplate: "https://x.test/v6/latest/{BASE}", fetchImpl: async (u: any) => { seen = String(u); return { ok: true, status: 200, json: async () => ({ result: "success", rates: { NGN: 1 } }) } as any; } });
  assert.equal(seen, "https://x.test/v6/latest/USD");

  const rows = [
    { currency: "EUR", rateNgn: 1700, isDefault: false, effectiveAt: new Date("2026-01-02") },
    { currency: "EUR", rateNgn: 1650, isDefault: true, effectiveAt: new Date("2026-01-01") },
    { currency: "USD", rateNgn: 1500, isDefault: false, effectiveAt: new Date("2026-01-01") },
  ];
  assert.equal(pickDefaultRate(rows, "EUR"), 1650); // explicit default wins over newer non-default
  assert.equal(pickDefaultRate(rows, "USD"), 1500); // no default flagged → newest
  assert.equal(pickDefaultRate(rows, "NGN"), 1);    // base currency is always 1
  assert.equal(pickDefaultRate(rows, "GBP"), null);

  // ── role policy ──
  assert.equal(needsApproval("ADMIN", "TRANSFER"), false);
  for (const role of ["MANAGER", "STAFF", "WAREHOUSE"])
    for (const a of ["PO_SUBMIT", "PO_RECEIVE", "TRANSFER", "ADJUSTMENT", "STORE_INVOICE"] as const)
      assert.equal(needsApproval(role, a), true, `${role}/${a}`);
  assert.equal(policyFor("ADMIN").canApprove, true);
  for (const r of ["MANAGER", "STAFF", "WAREHOUSE", "ACCOUNTANT"]) assert.equal(policyFor(r).canApprove, false, r);
  assert.equal(policyFor("ACCOUNTANT").canManageRates, true);
  assert.equal(policyFor("ADMIN").canManageRates, true);
  assert.equal(policyFor("MANAGER").canManageRates, false);
  assert.equal(policyFor("WAREHOUSE").canSeeCosts, false);
  assert.equal(policyFor("MANAGER").canSeeCosts, true);
  assert.equal(policyFor("ACCOUNTANT").canMoveStock, false); // read-only on stock
  assert.equal(policyFor("WAREHOUSE").canMoveStock, true);
  assert.equal(policyFor("ACCOUNTANT").canEditMasterData, false);
  assert.equal(policyFor("ADMIN").canEditMasterData, true);
  assert.equal(policyFor("CUSTOMER").canView, false);

  // ── products, pricing, import, outlets, relocation ──
  for (const a of ["PRODUCT_SAVE", "RELOCATE"] as const) {
    assert.equal(needsApproval("ADMIN", a), false, `ADMIN/${a}`);
    for (const role of ["MANAGER", "STAFF", "WAREHOUSE"]) assert.equal(needsApproval(role, a), true, `${role}/${a}`);
  }
  for (const a of ["PRICE_SYNC", "IMPORT"] as const)
    for (const role of ["ADMIN", "MANAGER", "STAFF", "WAREHOUSE", "ACCOUNTANT"]) assert.equal(needsApproval(role, a), true, `always: ${role}/${a}`);
  assert.deepEqual(["ADMIN", "MANAGER", "STAFF", "WAREHOUSE", "ACCOUNTANT"].map((r) => policyFor(r).canEditProducts), [true, true, true, true, false]);
  assert.deepEqual(["ADMIN", "MANAGER", "STAFF", "WAREHOUSE", "ACCOUNTANT"].map((r) => policyFor(r).canManagePricing), [true, false, false, false, false], "only the admin sets prices");
  assert.deepEqual(["ADMIN", "MANAGER", "STAFF", "WAREHOUSE", "ACCOUNTANT"].map((r) => policyFor(r).canViewPricing), [true, false, false, false, true]);
  assert.deepEqual(["ADMIN", "MANAGER", "STAFF", "WAREHOUSE", "ACCOUNTANT"].map((r) => policyFor(r).canImport), [true, true, false, false, false]);
  assert.deepEqual(["ADMIN", "MANAGER", "STAFF", "WAREHOUSE", "ACCOUNTANT"].map((r) => policyFor(r).canManageOutlets), [true, false, false, false, false]);
  assert.equal(policyFor("CUSTOMER").canEditProducts, false);
  console.log("warehouseLibs: all tests passed");
})();
