// backend/src/lib/productRequest.ts
//
// "Request this product" — a shopper asks for stock we don't have (product
// out of stock, or they want more than is available). Pure logic with injected
// dependencies so every rule is unit-testable without a database
// (see tests/productRequest.test.ts).
//
// Rules worth knowing:
//  - The request KIND and the AVAILABLE quantity are computed here from live
//    stock. Whatever the browser sends for those is ignored.
//  - A request whose quantity is already in stock is refused (just add to cart).
//  - Everyone needs a phone number (WhatsApp preferred); guests also need a name, email optional; logged-in users use their profile.
//  - The same person asking again for the same product merges into their open
//    request (keeping the larger quantity) instead of piling up duplicates.
//  - A hidden "website" field is a honeypot: bots that fill it get a fake
//    success and nothing is stored.

export class ProductRequestError extends Error {
  constructor(message: string, public status: number = 400) {
    super(message);
    this.name = "ProductRequestError";
  }
}

export interface RequestInput {
  productId: string;
  variationId?: string;
  requestedQty: number;
  name?: string;
  email?: string;
  phone?: string;
  note?: string;
  website?: string; // honeypot
}

export interface RequestDeps {
  findProduct(id: string): Promise<{
    id: string;
    name: string;
    sku?: string | null;
    status: string;
    stockQuantity: number;
    isScalable?: boolean;
    scaleUnit?: string | null;
    variations?: Array<{ id: string; label: string; stockQuantity: number | null; isActive: boolean }>;
  } | null>;
  findUser(id: string): Promise<{ id: string; name: string; email?: string | null; phone?: string | null } | null>;
  findPending(q: {
    productId: string;
    variationId: string | null;
    userId: string | null;
    email: string | null;
    phone: string | null;
  }): Promise<{ id: string; requestedQty: number } | null>;
  create(data: Record<string, any>): Promise<{ id: string }>;
  updateExisting(id: string, data: { requestedQty: number; note?: string }): Promise<void>;
}

const OBJECT_ID = /^[a-f0-9]{24}$/i;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export const MAX_REQUEST_QTY = 100000;

/** Keep digits (and a leading +); returns null if it can't be a phone number. */
export function normalisePhone(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  const digits = trimmed.replace(/\D/g, "");
  if (digits.length < 7 || digits.length > 15) return null;
  return trimmed.startsWith("+") ? `+${digits}` : digits;
}

const clean = (v: unknown) => (typeof v === "string" ? v.trim() : "");

export async function submitProductRequest(
  input: RequestInput,
  userId: string | undefined,
  deps: RequestDeps,
): Promise<{ id: string; deduped: boolean }> {
  // Honeypot — pretend it worked.
  if (clean(input.website)) return { id: "", deduped: false };

  if (!OBJECT_ID.test(clean(input.productId))) throw new ProductRequestError("Invalid product.");
  const qty = input.requestedQty;
  if (typeof qty !== "number" || !Number.isFinite(qty) || qty <= 0 || qty > MAX_REQUEST_QTY)
    throw new ProductRequestError("Please enter a valid quantity.");

  const note = clean(input.note);
  if (note.length > 500) throw new ProductRequestError("Note is too long (500 characters max).");

  const product = await deps.findProduct(input.productId);
  if (!product || product.status !== "ACTIVE") throw new ProductRequestError("Product not found.", 404);

  // Resolve availability from live data, never from the client.
  let available = product.stockQuantity;
  let variationId: string | null = null;
  let variationLabel: string | null = null;
  if (input.variationId) {
    const v = (product.variations ?? []).find((x) => x.id === input.variationId && x.isActive);
    if (!v) throw new ProductRequestError("Variation not found.", 404);
    variationId = v.id;
    variationLabel = v.label;
    available = v.stockQuantity ?? product.stockQuantity;
  }
  if (qty <= available)
    throw new ProductRequestError("That quantity is in stock — you can add it to your cart instead.");

  // Who is asking?
  let name = clean(input.name);
  let email: string | null = clean(input.email).toLowerCase() || null;
  let phone: string | null = clean(input.phone) ? normalisePhone(input.phone) : null;
  let uid: string | null = null;
  const user = userId ? await deps.findUser(userId) : null;
  if (user) {
    uid = user.id;
    name = user.name;
    email = user.email?.toLowerCase() ?? email;
    phone = phone ?? normalisePhone(user.phone) ?? null;
  } else {
    if (!name || name.length > 100) throw new ProductRequestError("Please enter your name (100 characters max).");
    if (clean(input.email) && !EMAIL.test(email!)) throw new ProductRequestError("Please enter a valid email address.");
    if (clean(input.phone) && !phone) throw new ProductRequestError("Please enter a valid phone number.");
  }
  // Phone is mandatory for everyone — we follow up on WhatsApp / by call.
  if (!phone) throw new ProductRequestError("Please give a phone number (WhatsApp preferred) so we can reach you.");

  const existing = await deps.findPending({ productId: product.id, variationId, userId: uid, email, phone });
  if (existing) {
    await deps.updateExisting(existing.id, {
      requestedQty: Math.max(existing.requestedQty, qty),
      ...(note ? { note } : {}),
    });
    return { id: existing.id, deduped: true };
  }

  const created = await deps.create({
    productId: product.id,
    productName: product.name,
    productSku: product.sku ?? null,
    variationId,
    variationLabel,
    kind: available <= 0 ? "OUT_OF_STOCK" : "MORE_QUANTITY",
    requestedQty: qty,
    availableQty: Math.max(available, 0),
    unit: product.isScalable ? product.scaleUnit ?? null : null,
    userId: uid,
    name,
    email,
    phone,
    note: note || null,
    status: "PENDING",
  });
  return { id: created.id, deduped: false };
}

export const REQUEST_STATUSES = ["PENDING", "FULFILLED", "DECLINED"] as const;
export type RequestStatus = (typeof REQUEST_STATUSES)[number];

/** Validates the body of the admin "update request" call. */
export function parseStatusUpdate(body: any): { status: RequestStatus; adminNote?: string } {
  const status = body?.status;
  if (typeof status !== "string" || !(REQUEST_STATUSES as readonly string[]).includes(status))
    throw new ProductRequestError("Status must be PENDING, FULFILLED or DECLINED.");
  const adminNote = clean(body?.adminNote);
  if (adminNote.length > 500) throw new ProductRequestError("Note is too long (500 characters max).");
  return { status: status as RequestStatus, adminNote: adminNote || undefined };
}
