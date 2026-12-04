// tests/helpers/fakeDb.ts — an in-memory stand-in for Prisma/MongoDB for the inventory-control tests.
// What it adds over the older per-file fakes: every model on demand, null == undefined, gt/gte/lt/lte/in/notIn/not/has/contains,
// AND/OR/NOT, increment/decrement, and $transaction with a per-transaction undo journal (a thrown error puts every change back).
import path from "node:path";
export type Row = Record<string, any>;
export const T: Record<string, Row[]> = {};
let seq = 0;
export const nid = () => (++seq).toString(16).padStart(24, "0");
const tbl = (n: string) => (T[n] ??= []);
const norm = (v: any) => (v === undefined ? null : v);
const same = (a: any, b: any) => (a instanceof Date || b instanceof Date ? +new Date(a) === +new Date(b) : norm(a) === norm(b));
const cond = (rv: any, v: any): boolean => {
  if (v && typeof v === "object" && !(v instanceof Date) && !Array.isArray(v)) {
    const ci = (x: any) => String(x ?? "").toLowerCase();
    const mode = v.mode === "insensitive";
    let ok = true;
    if ("equals" in v) ok &&= mode ? ci(rv) === ci(v.equals) : same(rv, v.equals);
    if ("not" in v) ok &&= !cond(rv, v.not);
    if ("contains" in v) ok &&= ci(rv).includes(ci(v.contains));
    if ("in" in v) ok &&= v.in.some((x: any) => same(rv, x));
    if ("notIn" in v) ok &&= !v.notIn.some((x: any) => same(rv, x));
    if ("has" in v) ok &&= Array.isArray(rv) && rv.includes(v.has);
    if ("gt" in v) ok &&= rv != null && rv > v.gt;
    if ("gte" in v) ok &&= rv != null && rv >= v.gte;
    if ("lt" in v) ok &&= rv != null && rv < v.lt;
    if ("lte" in v) ok &&= rv != null && rv <= v.lte;
    return ok;
  }
  return same(rv, v);
};
const match = (r: Row, w: Row = {}): boolean => Object.entries(w).every(([k, v]) => k === "NOT" ? ![v].flat().some((x: any) => match(r, x)) : k === "OR" ? (v as Row[]).some((x) => match(r, x)) : k === "AND" ? [v].flat().every((x: any) => match(r, x as Row)) : cond(r[k], v));
const proj = (r: Row | null, sel?: Row) => (r && sel ? Object.fromEntries(Object.keys(sel).filter((k) => sel[k]).map((k) => [k, r[k]])) : r);
const patch = (r: Row, d: Row) => { for (const [k, v] of Object.entries(d)) { if (v && typeof v === "object" && !(v instanceof Date) && !Array.isArray(v)) { if ("increment" in v) { r[k] = (r[k] ?? 0) + v.increment; continue; } if ("decrement" in v) { r[k] = (r[k] ?? 0) - v.decrement; continue; } if ("set" in v) { r[k] = v.set; continue; } } r[k] = v; } };
const sorter = (ob: any) => { const keys = [ob].flat().flatMap((o: any) => Object.entries(o)); return (a: Row, b: Row) => { for (const [k, dir] of keys) { const x = a[k], y = b[k]; if (x === y) continue; const c = x > y ? 1 : -1; return dir === "desc" ? -c : c; } return 0; }; };
export const DEFAULTS: Record<string, Row> = {};

function modelFor(n: string, journal: (undo: () => void) => void) {
  const t = () => tbl(n);
  const take = (rows: Row[], { orderBy, skip, take, select }: any) => { let r = rows; if (orderBy) r = [...r].sort(sorter(orderBy)); return r.slice(skip ?? 0, take === undefined ? undefined : (skip ?? 0) + take).map((x) => proj(x, select)); };
  const insert = (data: Row) => { const row = { id: nid(), createdAt: new Date(), updatedAt: new Date(), ...(DEFAULTS[n] ?? {}), ...data }; t().push(row); journal(() => { const i = t().indexOf(row); if (i >= 0) t().splice(i, 1); }); return row; };
  const edit = (r: Row, d: Row) => { const before = { ...r }; patch(r, d); journal(() => { for (const k of Object.keys(r)) delete r[k]; Object.assign(r, before); }); };
  return {
    findFirst: async (a: any = {}) => proj(take(t().filter((r) => match(r, a.where)), { ...a, take: 1 })[0] ?? null, a.select),
    findMany: async (a: any = {}) => take(t().filter((r) => match(r, a.where)), a),
    findUnique: async (a: any) => proj(t().find((r) => match(r, a.where)) ?? null, a.select),
    count: async ({ where }: any = {}) => t().filter((r) => match(r, where)).length,
    create: async ({ data, select }: any) => proj(insert(data), select),
    createMany: async ({ data }: any) => { data.forEach((d: Row) => insert(d)); return { count: data.length }; },
    update: async ({ where, data, select }: any) => { const r = t().find((x) => match(x, where)); if (!r) throw Object.assign(new Error("Record not found"), { code: "P2025" }); edit(r, data); return proj(r, select); },
    updateMany: async ({ where, data }: any) => { const rows = t().filter((r) => match(r, where)); rows.forEach((r) => edit(r, data)); return { count: rows.length }; },
    upsert: async ({ where, create, update }: any) => { const r = t().find((x) => match(x, where)); if (r) { edit(r, update); return r; } return insert({ ...where, ...create }); },
    delete: async ({ where }: any) => { const i = t().findIndex((r) => match(r, where)); if (i < 0) throw Object.assign(new Error("Record not found"), { code: "P2025" }); const [row] = t().splice(i, 1); journal(() => t().splice(i, 0, row)); return row; },
    deleteMany: async ({ where }: any = {}) => { const gone = t().filter((r) => match(r, where)); for (const r of gone) { const i = t().indexOf(r); t().splice(i, 1); journal(() => t().splice(Math.min(i, t().length), 0, r)); } return { count: gone.length }; },
  };
}
const client = (journal: (u: () => void) => void): any => {
  const cache: Record<string, any> = {};
  return new Proxy({}, { get: (_t, k: string) => (k === "then" || typeof k === "symbol" ? undefined : k === "$transaction" ? txRunner : (cache[k] ??= modelFor(k, journal))) });
};
const txRunner = async (fn: any) => {
  const undo: (() => void)[] = []; const tx = client((u) => undo.push(u));
  try { return await fn(tx); } catch (e) { for (const u of undo.reverse()) u(); throw e; }
};
export const fake: any = client(() => {});

const stub = (id: string, exports: any) => { const p = id.startsWith(".") ? require.resolve(path.resolve(__dirname, "..", id)) : require.resolve(id); require.cache[p] = { id: p, filename: p, loaded: true, children: [], paths: [], path: path.dirname(p), exports } as any; };
/** Call once, before importing any app module. */
export function installFakeDb() {
  stub("@prisma/client", { Prisma: { PrismaClientKnownRequestError: class extends Error {}, PrismaClientValidationError: class extends Error {} }, PrismaClient: class {} });
  stub("../src/config/database", { __esModule: true, default: fake });
}
export const resetDb = () => { for (const k of Object.keys(T)) T[k] = []; };
export const ID = (s: string) => Buffer.from(s).toString("hex").padEnd(24, "0").slice(0, 24);
