// backend/src/lib/stockSearch.ts
// Filtering, sorting and grouping for the stock-on-hand and movements tables.
// Pure functions over plain rows so the rules are testable without a database.
import { binCode } from "./binRules";

export interface BatchRow {
  id: string; productId: string; sku: string; productName: string;
  locationId: string; locationName: string; batchNo: string;
  expiryDate: Date | null; qty: number; status: string;
  binId?: string | null; shelf?: string | null; line?: string | null;
  receivedAt?: Date; costNgn?: number;
}
export interface StockFilter {
  q?: string; locationId?: string; shelf?: string; line?: string; binId?: string;
  unplaced?: boolean; status?: string; productId?: string;
  expiry?: "expired" | "soon" | "none" | "any"; soonDays?: number;
  minQty?: number; maxQty?: number;
}

const DAY = 86400000;
const norm = (s: unknown) => String(s ?? "").toLowerCase();
const placeCode = (b: BatchRow) => (b.shelf && b.line ? binCode(b.shelf, b.line) : "");

export function filterBatches<T extends BatchRow>(rows: T[], f: StockFilter, now = new Date()): T[] {
  const tokens = norm(f.q).split(/\s+/).filter(Boolean);
  const horizon = now.getTime() + (f.soonDays ?? 60) * DAY;
  return rows.filter((b) => {
    if (tokens.length) {
      const hay = norm([b.productName, b.sku, b.batchNo, b.locationName, placeCode(b)].join(" "));
      if (!tokens.every((t) => hay.includes(t))) return false;
    }
    if (f.locationId && b.locationId !== f.locationId) return false;
    if (f.productId && b.productId !== f.productId) return false;
    if (f.binId && b.binId !== f.binId) return false;
    if (f.shelf && norm(b.shelf) !== norm(f.shelf)) return false;
    if (f.line && norm(b.line) !== norm(f.line)) return false;
    if (f.unplaced && b.binId) return false;
    if (f.status && b.status !== f.status) return false;
    if (f.minQty !== undefined && b.qty < f.minQty) return false;
    if (f.maxQty !== undefined && b.qty > f.maxQty) return false;
    const exp = b.expiryDate ? b.expiryDate.getTime() : null;
    if (f.expiry === "none" && exp !== null) return false;
    if (f.expiry === "expired" && !(exp !== null && exp < now.getTime())) return false;
    if (f.expiry === "soon" && !(exp !== null && exp >= now.getTime() && exp <= horizon)) return false;
    return true;
  });
}

export type StockSort = "name" | "expiry" | "qty" | "location" | "received";
export function sortBatches<T extends BatchRow>(rows: T[], by: StockSort = "name", dir: "asc" | "desc" = "asc"): T[] {
  const sign = dir === "desc" ? -1 : 1;
  const cmpStr = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });
  const key: Record<StockSort, (a: T, b: T) => number> = {
    name: (a, b) => cmpStr(a.productName, b.productName) || cmpStr(a.batchNo, b.batchNo),
    // No expiry sorts last in ascending order.
    expiry: (a, b) => {
      const ea = a.expiryDate?.getTime(), eb = b.expiryDate?.getTime();
      if (ea == null && eb == null) return 0;
      return ea == null ? 1 : eb == null ? -1 : ea - eb;
    },
    qty: (a, b) => a.qty - b.qty,
    location: (a, b) => cmpStr(a.locationName, b.locationName) || cmpStr(placeCode(a), placeCode(b)),
    received: (a, b) => (a.receivedAt?.getTime() ?? 0) - (b.receivedAt?.getTime() ?? 0),
  };
  // Array.prototype.sort is stable, so ties keep their incoming order.
  const out = [...rows];
  out.sort((a, b) => sign * key[by](a, b));
  return out;
}

export function paginate<T>(rows: T[], page = 1, limit = 50) {
  const size = Math.max(1, Math.min(500, Math.floor(limit) || 50));
  const pages = Math.max(1, Math.ceil(rows.length / size));
  const p = Math.min(Math.max(1, Math.floor(page) || 1), pages);
  return { rows: rows.slice((p - 1) * size, p * size), total: rows.length, page: p, pages };
}

/** One line per product: total on hand, how many batches, and where it sits. */
export function summarizeByProduct(rows: BatchRow[]) {
  const m = new Map<string, { productId: string; sku: string; productName: string; qty: number; batches: number; places: string[]; earliestExpiry: Date | null }>();
  for (const b of rows) {
    const cur = m.get(b.productId) ?? { productId: b.productId, sku: b.sku, productName: b.productName, qty: 0, batches: 0, places: [], earliestExpiry: null };
    cur.qty += b.qty; cur.batches += 1;
    const place = placeCode(b) ? `${b.locationName} · ${placeCode(b)}` : b.locationName;
    if (!cur.places.includes(place)) cur.places.push(place);
    if (b.expiryDate && (!cur.earliestExpiry || b.expiryDate < cur.earliestExpiry)) cur.earliestExpiry = b.expiryDate;
    m.set(b.productId, cur);
  }
  return [...m.values()].map((r) => ({ ...r, places: r.places.sort() })).sort((a, b) => a.productName.localeCompare(b.productName));
}

// ── movements ────────────────────────────────────────────────────────────────
export interface MovementRow {
  id?: string; type: string; productName: string; sku: string; batchNo?: string | null;
  fromName?: string | null; toName?: string | null; fromBin?: string | null; toBin?: string | null; createdAt: Date;
}
export interface MovementFilter { q?: string; type?: string; location?: string; bin?: string; from?: string; to?: string }

export function filterMovements<T extends MovementRow>(rows: T[], f: MovementFilter): T[] {
  const tokens = norm(f.q).split(/\s+/).filter(Boolean);
  const loc = norm(f.location).trim();
  const bin = norm(f.bin).trim();
  const from = f.from ? new Date(`${f.from}T00:00:00.000Z`).getTime() : null;
  const to = f.to ? new Date(`${f.to}T23:59:59.999Z`).getTime() : null;
  return rows.filter((m) => {
    if (f.type && m.type !== f.type) return false;
    if (tokens.length) {
      const hay = norm([m.productName, m.sku, m.batchNo, m.fromName, m.toName].join(" "));
      if (!tokens.every((t) => hay.includes(t))) return false;
    }
    if (loc && !(norm(m.fromName).includes(loc) || norm(m.toName).includes(loc))) return false;
    if (bin && !(norm(m.fromBin) === bin || norm(m.toBin) === bin)) return false;
    const t = m.createdAt.getTime();
    if (from !== null && t < from) return false;
    if (to !== null && t > to) return false;
    return true;
  });
}
