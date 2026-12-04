// Document upload rules (Cloudflare R2). An admin chooses which kinds are
// mandatory (WarehouseSetting.requiredUploads); actions refuse to proceed
// until each required kind has at least one file attached.
export const UPLOAD_KINDS = [
  "PO_SUPPLIER_INVOICE",   // supplier's invoice for a purchase order
  "SURCHARGE_RECEIPT",     // receipt for freight/customs/etc.
  "GOODS_RECEIPT",         // goods received note when receiving stock
  "DISPATCH_PROOF",        // signed proof for a warehouse→store invoice
  "ADJUSTMENT_EVIDENCE",   // photo/report for damage or write-off
  "OTHER",
] as const;
export type UploadKind = (typeof UPLOAD_KINDS)[number];

export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
const ALLOWED_TYPES = [
  "application/pdf", "image/jpeg", "image/png", "image/webp", "image/heic",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "application/vnd.ms-excel", "text/csv",
];

/** Required kinds (within `scope`, i.e. relevant to this action) that have no attachment yet. */
export function missingUploads(scope: string[], required: string[], attachments: { kind: string }[]): string[] {
  const have = new Set(attachments.map((a) => a.kind));
  return scope.filter((k) => required.includes(k) && !have.has(k));
}

export function validateUploadRequest(r: { kind: string; fileName: string; contentType: string; size: number }): string | null {
  if (!(UPLOAD_KINDS as readonly string[]).includes(r.kind)) return "Unknown upload kind";
  if (!r.fileName || !r.fileName.trim()) return "File name is required";
  if (!ALLOWED_TYPES.includes(r.contentType)) return "File type not allowed (PDF, image, Excel or CSV only)";
  if (!(r.size > 0)) return "File is empty (size must be above 0)";
  if (r.size > MAX_UPLOAD_BYTES) return "File is larger than the 10MB limit";
  return null;
}

export function buildObjectKey(kind: string, fileName: string, id: string, now = new Date()): string {
  const safe = fileName.replace(/\.\.+/g, ".").replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^[._]+/, "").slice(-80) || "file";
  const y = now.getUTCFullYear();
  const m = String(now.getUTCMonth() + 1).padStart(2, "0");
  return `warehouse/${kind}/${y}/${m}/${id}-${safe}`;
}
