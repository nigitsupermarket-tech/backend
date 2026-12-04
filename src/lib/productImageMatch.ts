// backend/src/lib/productImageMatch.ts
// Match a warehouse product name to a named, photographed menu item. Pure text work, no database.
// Safety first: a wrong bottle photo is worse than none, so sizes and vintages must agree and a close second place blocks the match.

const STOP = new Set(["THE", "OF", "AND", "DI", "DE", "IMPORTED", "IMPORT", "PER", "PCS", "BOTTLE", "SHOT", "ONLY", "CAN", "CL", "ML", "L", "LT"]);
const ALIAS: Record<string, string> = { WHISKEY: "WHISKY", BECKS: "BECK", BECK: "BECK", BUDWISER: "BUDWEISER", JOHNNIE: "JOHNNY", J: "JOHNNY", WALKER: "WALKER", REDLABEL: "RED", ALCHOL: "ALCOHOL", ALCHOHOL: "ALCOHOL" };

export interface Parsed { tokens: string[]; sizeCl: number | null; years: string[] }

export function parseName(raw: string): Parsed {
  let s = raw.toUpperCase().replace(/\((SHOT|BOTTLE)\)/g, " ").replace(/['’`]/g, "").replace(/(?<!\d)\.|\.(?!\d)/g, "").replace(/&/g, " AND ");
  let sizeCl: number | null = null;
  s = s.replace(/(\d+(?:[.,]\d+)?)\s*(CL|ML|LT|L)\b|\b(CL|ML|LT)\s*(\d+(?:[.,]\d+)?)/g, (_m, a, u, u2, b) => {
    const n = Number(String(a ?? b).replace(",", ".")); const unit = u ?? u2;
    const cl = unit === "CL" ? n : unit === "ML" ? n / 10 : n * 100; // L and LT are litres
    if (sizeCl === null) sizeCl = Math.round(cl * 10) / 10; return " ";
  });
  const years = [...s.matchAll(/\b(19|20)\d{2}\b/g)].map((m) => m[0]);
  s = s.replace(/\b(19|20)\d{2}\b/g, " ").replace(/\b\d+\s*(YRS|YEARS|YR|Y)\b/g, (m) => ` ${m.replace(/\s+/g, "")} `);
  const tokens = s.replace(/[^A-Z0-9]+/g, " ").split(" ").filter(Boolean).map((t) => ALIAS[t] ?? t).filter((t) => !STOP.has(t));
  return { tokens, sizeCl, years };
}

const lev = (a: string, b: string) => { const m = a.length, n = b.length; const d = Array.from({ length: m + 1 }, (_, i) => [i, ...Array(n).fill(0)]); for (let j = 1; j <= n; j++) d[0][j] = j; for (let i = 1; i <= m; i++) for (let j = 1; j <= n; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)); return d[m][n]; };
const same = (a: string, b: string) => a === b || (a.length >= 5 && b.length >= 5 && lev(a, b) <= 1) || (a.length >= 4 && b.length >= 4 && (a.startsWith(b) || b.startsWith(a)));

/** 0..1, or 0 when the two cannot be the same product (different size or vintage). */
export function score(a: Parsed, b: Parsed): number {
  if (a.sizeCl !== null && b.sizeCl !== null && Math.abs(a.sizeCl - b.sizeCl) > 0.5) return 0;
  // the menu line states no size: only trust a standard full bottle (70, 75 or 100 cl); a can or a magnum is another pack
  if (a.sizeCl !== null && b.sizeCl === null && ![70, 75, 100].includes(a.sizeCl)) return 0;
  if (a.years.length && b.years.length && !a.years.some((y) => b.years.includes(y))) return 0;
  if (!a.tokens.length || !b.tokens.length) return 0;
  const used = new Set<number>(); let hit = 0;
  for (const t of a.tokens) { const i = b.tokens.findIndex((u, k) => !used.has(k) && same(t, u)); if (i >= 0) { used.add(i); hit++; } }
  return hit / Math.max(a.tokens.length, b.tokens.length);
}

export interface Candidate { img: number; name: string }
export interface MatchResult { status: "match" | "ambiguous" | "none"; img?: number; menuName?: string; score: number; runnerUp?: { img: number; menuName: string; score: number } }

export function bestMatch(productName: string, candidates: Candidate[], opts: { min?: number; margin?: number } = {}): MatchResult {
  const min = opts.min ?? 0.8, margin = opts.margin ?? 0.1; const p = parseName(productName);
  const scored = candidates.map((c) => ({ img: c.img, menuName: c.name, score: score(p, parseName(c.name)) })).filter((x) => x.score > 0).sort((a, b) => b.score - a.score);
  const top = scored[0]; if (!top || top.score < min) return { status: "none", score: top?.score ?? 0 };
  const rival = scored.find((x) => x.img !== top.img);
  if (rival && top.score - rival.score < margin) return { status: "ambiguous", score: top.score, img: top.img, menuName: top.menuName, runnerUp: rival };
  return { status: "match", score: top.score, img: top.img, menuName: top.menuName };
}

export interface ProductRow { id: string; sku: string; name: string; images?: string[] }
export interface PlanRow { id: string; sku: string; name: string; result: MatchResult }
/** Only products without a photo are considered, unless `replace` is set. */
export function planProductImages(products: ProductRow[], candidates: Candidate[], opts: { replace?: boolean; min?: number; margin?: number } = {}): PlanRow[] {
  return products.filter((p) => opts.replace || !(p.images ?? []).length).map((p) => ({ id: p.id, sku: p.sku, name: p.name, result: bestMatch(p.name, candidates, opts) }));
}
