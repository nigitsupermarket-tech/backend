// backend/src/lib/warehouseActivity.ts
// Turns one warehouse API call into a line for the activity log. Pure: the middleware feeds it
// the method, the route pattern, the params, the body and the response, and gets back what to
// record (or null when the call is not worth a line: reads, page memory, validation errors).
export interface ReqInfo { method: string; route: string; params: Record<string, string>; body?: any; status: number; data?: any }
export interface Described { action: string; entity: string; entityId?: string; label?: string; summary: string }

/** Plain-English name of what the first part of the URL is about. */
export const ENTITY_LABEL: Record<string, string> = {
  units: "unit type", locations: "location", "surcharge-rules": "surcharge rule", suppliers: "supplier", routes: "route",
  outlets: "outlet", bins: "shelf/line", rates: "exchange rate", catalog: "product", pricing: "pricing record", imports: "import",
  "purchase-orders": "purchase order", invoices: "stock invoice", approvals: "approval", transfers: "stock transfer",
  relocations: "shelf move", adjustments: "stock adjustment", settings: "warehouse settings", uploads: "upload", records: "record",
  export: "export", reports: "report",
};
// Deleting one of these only switches it off (it stays on past documents); the rest are really removed.
const SOFT_DELETE = new Set(["units", "locations", "surcharge-rules", "suppliers", "routes", "outlets", "pricing"]);

const VERBS: Record<string, string> = {
  submit: "SUBMIT", receive: "RECEIVE", cancel: "CANCEL", approve: "APPROVE", reject: "REJECT", refresh: "REFRESH",
  default: "SET_DEFAULT", delete: "DELETE", restore: "RESTORE", confirm: "UPLOAD", images: "UPLOAD",
};
const PAST: Record<string, string> = { CREATE: "Created", UPDATE: "Updated", DEACTIVATE: "Deactivated", DELETE: "Deleted", CANCEL: "Cancelled", APPROVE: "Approved", REJECT: "Rejected", RESTORE: "Restored", REFRESH: "Refreshed", SET_DEFAULT: "Set the default" };
// POST routes that only calculate something: nothing changed, nothing to log.
const QUIET = new Set(["presign", "landed-preview", "pricing-preview"]);

const labelOf = (o: any): string | undefined => {
  const v = o?.poNumber ?? o?.invoiceNo ?? o?.number ?? o?.name ?? o?.code ?? o?.currency;
  return typeof v === "string" && v.trim() ? v.trim() : undefined;
};

export function describeRequest(r: ReqInfo): Described | null {
  const parts = r.route.split("/").filter(Boolean);
  const entity = parts[0] ?? "";
  if (!entity) return null;
  if (r.status === 403) return { action: "DENIED", entity, entityId: r.params?.id, summary: `Not allowed: ${r.method} ${r.route}` };
  if (r.status < 200 || r.status >= 300) return null;
  const noun = ENTITY_LABEL[entity] ?? entity.replace(/-/g, " ");

  if (r.method === "GET") return entity === "export" && parts[1] ? { action: "EXPORT", entity, summary: `Exported ${parts[1].replace(/-/g, " ")}` } : null;
  if (entity === "last-page") return null;

  const tail = parts.length > 1 && !parts[parts.length - 1].startsWith(":") ? parts[parts.length - 1] : "";
  if (QUIET.has(tail)) return null;
  // /imports/preview and /pricing/rules style routes are "create" on a sub-resource.
  const sub = entity === "pricing" && parts[1] && !parts[1].startsWith(":") ? `pricing ${parts[1] === "rules" ? "rule" : parts[1] === "proposals" ? "price proposal" : parts[1]}` : null;
  const what = sub ?? noun;

  let action = tail && VERBS[tail] ? VERBS[tail] : "";
  if (tail === "price-proposals") return { action: "CREATE", entity, entityId: r.params?.id, label: labelOf(r.data), summary: `Created price proposal${labelOf(r.data) ? ` ${labelOf(r.data)}` : ""}` };
  if (!action) {
    if (tail === "preview" || (tail === "rules" && r.method === "POST")) action = "CREATE";
    else if (r.method === "POST") action = "CREATE";
    else if (r.method === "PUT" || r.method === "PATCH") action = "UPDATE";
    else if (r.method === "DELETE") action = SOFT_DELETE.has(entity) ? "DEACTIVATE" : "DELETE";
    else action = r.method;
  }
  const entityId = r.params?.id ?? (typeof r.data?.id === "string" ? r.data.id : undefined);
  const label = labelOf(r.data) ?? labelOf(r.body);

  // Approval-style answers already carry a readable sentence from the service.
  if (typeof r.data?.summary === "string" && r.data.summary) {
    const text = r.data.status === "PENDING_APPROVAL" ? `Requested approval: ${r.data.summary}` : r.data.summary;
    return { action, entity, entityId, label, summary: text };
  }
  if (action === "UPLOAD") return { action, entity, entityId, summary: "Uploaded a document" };
  if (entity === "settings") return { action, entity, summary: "Updated warehouse settings" };
  const verb = PAST[action] ?? action.charAt(0) + action.slice(1).toLowerCase().replace(/_/g, " ");
  return { action, entity, entityId, label, summary: `${verb} ${what}${label ? ` ${label}` : ""}` };
}
