// backend/src/lib/restaurantNotifications.ts
// The bell: what needs THIS person right now. Pure: the controller loads the rows, this decides who sees what.
// The owner gets decisions to make (with quick approve / reject); others get what is waiting for them and what was decided on their requests.

export interface Note { id: string; kind: "adjustment" | "refund" | "cancel" | "stocktake" | "transfer" | "count" | "decided" | "stock"; title: string; detail?: string; href: string; at?: string | Date | null; quick?: "adjustment" | "refund"; level: "action" | "info" | "alert" }
export interface NotifyInput {
  adjustmentRequests: any[]; refunds: any[]; orders: any[]; stocktakes: any[]; incoming: any[]; stock: any[]; now: Date;
}
const D3 = 3 * 86_400_000;
const nm = (n: number) => (n > 0 ? `+${n}` : String(n));

export function buildNotifications(role: string, userId: string, d: NotifyInput) {
  const out: Note[] = []; const mine = (x: any) => String(x.requestedBy) === String(userId);
  if (role === "ADMIN") {
    for (const r of d.adjustmentRequests.filter((x) => x.status === "PENDING" && !mine(x)))
      out.push({ id: String(r.id), kind: "adjustment", level: "action", quick: "adjustment", title: `${r.itemName}: ${nm(r.delta)} ${r.unit}`, detail: `${r.requestedByName} · “${r.reason}”`, href: "/admin/stock/requests/", at: r.createdAt });
    for (const r of d.refunds.filter((x) => x.status === "PENDING" && !mine(x)))
      out.push({ id: String(r.id), kind: "refund", level: "action", quick: "refund", title: `Refund ${r.orderNumber}: ${r.amount}`, detail: `${r.requestedByName} · “${r.reason}”`, href: "/admin/orders/", at: r.createdAt });
    for (const o of d.orders.filter((x) => x.cancelReview === "PENDING"))
      out.push({ id: String(o.id), kind: "cancel", level: "action", title: `Cancelled after cooking started: ${o.number}`, detail: o.cancelReason ? `“${o.cancelReason}”` : undefined, href: "/admin/orders/", at: o.statusAt ?? o.createdAt });
    for (const s of d.stocktakes.filter((x) => x.status === "SUBMITTED"))
      out.push({ id: String(s.id), kind: "stocktake", level: "action", title: `Stocktake ${s.number} is ready to approve`, detail: s.title, href: `/admin/stocktakes/?id=${s.id}`, at: s.submittedAt ?? s.createdAt });
  } else {
    for (const s of d.stocktakes.filter((x) => x.status === "OPEN" && (x.assignedTo ?? []).some((a: any) => String(a.id) === String(userId))))
      out.push({ id: String(s.id), kind: "count", level: "action", title: `Count stock: ${s.number}`, detail: s.title, href: `/admin/stocktakes/?id=${s.id}`, at: s.createdAt });
    for (const r of d.adjustmentRequests.filter((x) => mine(x) && x.status !== "PENDING" && x.status !== "CANCELLED" && x.reviewedAt && +d.now - +new Date(x.reviewedAt) < D3))
      out.push({ id: String(r.id), kind: "decided", level: "info", title: `${r.itemName}: your request was ${String(r.status).toLowerCase()}`, detail: r.reviewNote ? `“${r.reviewNote}”` : undefined, href: "/admin/stock/requests/", at: r.reviewedAt });
  }
  if (["ADMIN", "MANAGER", "KITCHEN"].includes(role)) for (const t of d.incoming)
    out.push({ id: String(t.id), kind: "transfer", level: "action", title: `Delivery on the way: ${t.invoiceNo}`, detail: t.status === "PARTIALLY_RECEIVED" ? "Part received, more to count in" : "Count it in when it arrives", href: "/admin/transfers/", at: t.dispatchedAt ?? t.createdAt });
  if (["ADMIN", "MANAGER", "KITCHEN", "ACCOUNTANT"].includes(role)) {
    const rows = d.stock.filter((s) => s.isActive !== false);
    const o = rows.filter((s) => s.qty <= 0).length; const l = rows.filter((s) => s.qty > 0 && s.lowAt > 0 && s.qty <= s.lowAt).length;
    if (o + l > 0) out.push({ id: "stock", kind: "stock", level: "alert", title: [o ? `${o} out of stock` : "", l ? `${l} running low` : ""].filter(Boolean).join(" · "), href: "/admin/stock/" });
  }
  const rank = { action: 0, alert: 1, info: 2 } as const;
  out.sort((a, b) => rank[a.level] - rank[b.level] || +new Date(b.at ?? 0) - +new Date(a.at ?? 0));
  return { count: out.filter((x) => x.level === "action").length, total: out.length, items: out.slice(0, 40) };
}
