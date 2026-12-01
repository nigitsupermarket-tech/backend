// Run: npx tsx tests/productRequest.test.ts
import assert from "node:assert/strict";
import {
  submitProductRequest,
  ProductRequestError,
  parseStatusUpdate,
  type RequestDeps,
} from "../src/lib/productRequest";

const PID = "64b000000000000000000001";
const VID = "64b000000000000000000002";
const USER = "64b0000000000000000000aa";

function make(over: Partial<{ product: any; user: any; pending: any }> = {}) {
  const created: any[] = [];
  const updated: any[] = [];
  const state = {
    product: over.product === undefined
      ? { id: PID, name: "Milo 400g", sku: "MLO-1", status: "ACTIVE", stockQuantity: 3, isScalable: false, scaleUnit: null, variations: [] }
      : over.product,
    user: over.user === undefined ? null : over.user,
    pending: over.pending ?? null,
  };
  const deps: RequestDeps = {
    findProduct: async () => state.product,
    findUser: async () => state.user,
    findPending: async (q) => { (deps as any).lastQuery = q; return state.pending; },
    create: async (d) => { created.push(d); return { id: "REQ1" }; },
    updateExisting: async (id, d) => { updated.push([id, d]); },
  };
  return { deps, created, updated };
}
const guest = { name: "Ada", phone: "0803 123 4567" };
const bad = (p: Promise<unknown>, re: RegExp, status?: number) =>
  assert.rejects(p, (e: any) => e instanceof ProductRequestError && re.test(e.message) && (status ? e.status === status : true));

(async () => {
  // out of stock → OUT_OF_STOCK, server decides kind + availability
  {
    const { deps, created } = make({ product: { id: PID, name: "Milo", sku: "M", status: "ACTIVE", stockQuantity: 0, isScalable: false, variations: [] } });
    const r = await submitProductRequest({ productId: PID, requestedQty: 5, ...guest, kind: "MORE_QUANTITY", availableQty: 999 } as any, undefined, deps);
    assert.deepEqual(r, { id: "REQ1", deduped: false });
    assert.equal(created[0].kind, "OUT_OF_STOCK", "client-sent kind ignored");
    assert.equal(created[0].availableQty, 0, "client-sent availableQty ignored");
    assert.equal(created[0].status, "PENDING");
    assert.equal(created[0].productName, "Milo");
    assert.equal(created[0].userId ?? null, null);
  }
  // more than available → MORE_QUANTITY
  {
    const { deps, created } = make();
    await submitProductRequest({ productId: PID, requestedQty: 10, ...guest, note: "  for a party  " }, undefined, deps);
    assert.equal(created[0].kind, "MORE_QUANTITY");
    assert.equal(created[0].availableQty, 3);
    assert.equal(created[0].note, "for a party");
    assert.equal(created[0].phone, "08031234567", "phone stored normalised (digits only)");
  }
  // quantity fits in stock → polite rejection (should just add to cart)
  { const { deps, created } = make(); await bad(submitProductRequest({ productId: PID, requestedQty: 2, ...guest }, undefined, deps), /in stock/i, 400); assert.equal(created.length, 0); }
  // variation uses its own stock, falling back to product stock when null
  {
    const product = { id: PID, name: "Rice", sku: "R", status: "ACTIVE", stockQuantity: 100, isScalable: true, scaleUnit: "kg", variations: [{ id: VID, label: "50kg bag", stockQuantity: 1, isActive: true }] };
    const { deps, created } = make({ product });
    await submitProductRequest({ productId: PID, variationId: VID, requestedQty: 4, ...guest }, undefined, deps);
    assert.equal(created[0].variationLabel, "50kg bag");
    assert.equal(created[0].availableQty, 1);
    assert.equal(created[0].unit, "kg");
    await bad(submitProductRequest({ productId: PID, variationId: "64b0000000000000000000ff", requestedQty: 4, ...guest }, undefined, deps), /variation/i, 404);
  }
  // logged-in user: profile fills contact; no guest fields needed
  {
    const { deps, created } = make({ user: { id: USER, name: "Chidi", email: "Chidi@Mail.com", phone: "08011112222" } });
    await submitProductRequest({ productId: PID, requestedQty: 10 }, USER, deps);
    assert.equal(created[0].userId, USER);
    assert.equal(created[0].name, "Chidi");
    assert.equal(created[0].email, "chidi@mail.com", "email lowercased");
  }
  // logged-in user WITHOUT a phone on file must supply one; a supplied one is used
  {
    const { deps, created } = make({ user: { id: USER, name: "Chidi", email: "c@mail.com", phone: null } });
    await bad(submitProductRequest({ productId: PID, requestedQty: 10 }, USER, deps), /whatsapp/i, 400);
    await submitProductRequest({ productId: PID, requestedQty: 10, phone: "0803 999 8888" }, USER, deps);
    assert.equal(created[0].phone, "08039998888");
  }
  // guest validation
  {
    const { deps, created } = make();
    await bad(submitProductRequest({ productId: PID, requestedQty: 10, phone: "08031234567" }, undefined, deps), /name/i, 400);
    await bad(submitProductRequest({ productId: PID, requestedQty: 10, name: "Ada" }, undefined, deps), /whatsapp/i, 400);
    // email alone is no longer enough — phone/WhatsApp is mandatory
    await bad(submitProductRequest({ productId: PID, requestedQty: 10, name: "Ada", email: "ada@mail.com" }, undefined, deps), /whatsapp/i, 400);
    await bad(submitProductRequest({ productId: PID, requestedQty: 10, name: "Ada", email: "nope" }, undefined, deps), /email/i, 400);
    await bad(submitProductRequest({ productId: PID, requestedQty: 10, name: "Ada", phone: "12" }, undefined, deps), /phone/i, 400);
    await bad(submitProductRequest({ productId: PID, requestedQty: 10, name: "A".repeat(101), phone: "08031234567" }, undefined, deps), /name/i, 400);
    await bad(submitProductRequest({ productId: PID, requestedQty: 10, ...guest, note: "x".repeat(501) }, undefined, deps), /note/i, 400);
    assert.equal(created.length, 0);
  }
  // quantity + product validation
  {
    const { deps } = make();
    for (const q of [0, -1, NaN, Infinity, 100001, "5" as any, null as any])
      await bad(submitProductRequest({ productId: PID, requestedQty: q, ...guest }, undefined, deps), /quantity/i, 400);
    await bad(submitProductRequest({ productId: "not-an-id", requestedQty: 5, ...guest }, undefined, deps), /product/i, 400);
    const { deps: d2 } = make({ product: null });
    await bad(submitProductRequest({ productId: PID, requestedQty: 5, ...guest }, undefined, d2), /not found/i, 404);
    const { deps: d3 } = make({ product: { id: PID, name: "X", sku: "x", status: "DRAFT", stockQuantity: 0, variations: [] } });
    await bad(submitProductRequest({ productId: PID, requestedQty: 5, ...guest }, undefined, d3), /not found/i, 404);
  }
  // honeypot: bots filling the hidden field get a fake success, nothing saved
  {
    const { deps, created } = make();
    const r = await submitProductRequest({ productId: PID, requestedQty: 10, ...guest, website: "http://spam" } as any, undefined, deps);
    assert.equal(r.deduped, false); assert.equal(created.length, 0);
  }
  // duplicate pending request from same person/product → merged, not duplicated
  {
    const { deps, created, updated } = make({ pending: { id: "OLD", requestedQty: 6 } });
    const r = await submitProductRequest({ productId: PID, requestedQty: 10, ...guest, note: "update" }, undefined, deps);
    assert.deepEqual(r, { id: "OLD", deduped: true });
    assert.equal(created.length, 0);
    assert.equal(updated[0][0], "OLD");
    assert.equal(updated[0][1].requestedQty, 10, "keeps the larger quantity");
    const { deps: d2, updated: u2 } = make({ pending: { id: "OLD", requestedQty: 20 } });
    await submitProductRequest({ productId: PID, requestedQty: 10, ...guest }, undefined, d2);
    assert.equal(u2[0][1].requestedQty, 20);
    // the lookup is scoped by product, variation and contact
    assert.equal((deps as any).lastQuery.productId, PID);
    assert.equal((deps as any).lastQuery.phone, "08031234567", "phone normalised for matching");
  }
  // ── admin status update parsing ──
  assert.deepEqual(parseStatusUpdate({ status: "FULFILLED", adminNote: "  restocked Friday " }), { status: "FULFILLED", adminNote: "restocked Friday" });
  assert.deepEqual(parseStatusUpdate({ status: "DECLINED" }), { status: "DECLINED", adminNote: undefined });
  assert.deepEqual(parseStatusUpdate({ status: "PENDING" }), { status: "PENDING", adminNote: undefined });
  for (const b of [{}, { status: "DONE" }, { status: 5 }, null, undefined])
    assert.throws(() => parseStatusUpdate(b as any), (e: any) => e instanceof ProductRequestError && /status/i.test(e.message));
  assert.throws(() => parseStatusUpdate({ status: "DECLINED", adminNote: "x".repeat(501) }), /note/i);

  console.log("productRequest: all tests passed");
})().catch((e) => { console.error(e); process.exit(1); });
