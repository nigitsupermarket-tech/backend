// External exchange-rate lookup + choosing which stored rate is "the default".
type FetchLike = (url: any, init?: any) => Promise<{ ok: boolean; status: number; json: () => Promise<any> }>;

export const DEFAULT_RATE_URL = "https://open.er-api.com/v6/latest/{BASE}";

/** NGN (or `to`) per 1 unit of `from`. Throws on anything that isn't a sane positive number. */
export async function fetchExternalRate(
  from: string,
  to: string,
  opts: { urlTemplate?: string; fetchImpl?: FetchLike; timeoutMs?: number } = {},
): Promise<number> {
  if (!/^[A-Za-z]{3}$/.test(from) || !/^[A-Za-z]{3}$/.test(to)) throw new Error("Invalid currency code");
  const url = (opts.urlTemplate || DEFAULT_RATE_URL).replace("{BASE}", from.toUpperCase());
  const f = opts.fetchImpl ?? (globalThis.fetch as unknown as FetchLike);
  const res = await f(url, { signal: AbortSignal.timeout(opts.timeoutMs ?? 8000) });
  if (!res.ok) throw new Error(`Exchange rate service error (${res.status})`);
  const body = await res.json();
  const rate = body?.rates?.[to.toUpperCase()];
  if (typeof rate !== "number" || !Number.isFinite(rate) || rate <= 0) throw new Error("Exchange rate not available for that currency");
  return rate;
}

export function pickDefaultRate(
  rows: { currency: string; rateNgn: number; isDefault: boolean; effectiveAt: Date }[],
  currency: string,
  base = "NGN",
): number | null {
  if (currency.toUpperCase() === base) return 1;
  const mine = rows.filter((r) => r.currency.toUpperCase() === currency.toUpperCase());
  if (mine.length === 0) return null;
  const flagged = mine.filter((r) => r.isDefault).sort((a, b) => b.effectiveAt.getTime() - a.effectiveAt.getTime());
  if (flagged.length) return flagged[0].rateNgn;
  return [...mine].sort((a, b) => b.effectiveAt.getTime() - a.effectiveAt.getTime())[0].rateNgn;
}
