// backend/src/lib/currencies.ts
// Common currencies: ISO code, name, sign, and a rough NGN-per-unit figure used ONLY by the seed script
// as a starting value. Real rates always live in the Exchange Rates module (edit or refresh them there).
export interface CurrencyInfo { code: string; name: string; symbol: string; indicativeNgn: number }

export const CURRENCIES: CurrencyInfo[] = [
  { code: "NGN", name: "Nigerian Naira", symbol: "₦", indicativeNgn: 1 },
  { code: "USD", name: "US Dollar", symbol: "$", indicativeNgn: 1500 },
  { code: "EUR", name: "Euro", symbol: "€", indicativeNgn: 1700 },
  { code: "GBP", name: "British Pound", symbol: "£", indicativeNgn: 2000 },
  { code: "CNY", name: "Chinese Yuan", symbol: "¥", indicativeNgn: 210 },
  { code: "JPY", name: "Japanese Yen", symbol: "¥", indicativeNgn: 10 },
  { code: "INR", name: "Indian Rupee", symbol: "₹", indicativeNgn: 17 },
  { code: "AED", name: "UAE Dirham", symbol: "د.إ", indicativeNgn: 410 },
  { code: "SAR", name: "Saudi Riyal", symbol: "﷼", indicativeNgn: 400 },
  { code: "TRY", name: "Turkish Lira", symbol: "₺", indicativeNgn: 35 },
  { code: "ZAR", name: "South African Rand", symbol: "R", indicativeNgn: 83 },
  { code: "GHS", name: "Ghanaian Cedi", symbol: "GH₵", indicativeNgn: 100 },
  { code: "KES", name: "Kenyan Shilling", symbol: "KSh", indicativeNgn: 11.6 },
  { code: "XOF", name: "West African CFA Franc", symbol: "CFA", indicativeNgn: 2.6 },
  { code: "XAF", name: "Central African CFA Franc", symbol: "FCFA", indicativeNgn: 2.6 },
  { code: "EGP", name: "Egyptian Pound", symbol: "E£", indicativeNgn: 30 },
  { code: "MAD", name: "Moroccan Dirham", symbol: "MAD", indicativeNgn: 150 },
  { code: "TZS", name: "Tanzanian Shilling", symbol: "TSh", indicativeNgn: 0.58 },
  { code: "UGX", name: "Ugandan Shilling", symbol: "USh", indicativeNgn: 0.41 },
  { code: "RWF", name: "Rwandan Franc", symbol: "FRw", indicativeNgn: 1.1 },
  { code: "CAD", name: "Canadian Dollar", symbol: "CA$", indicativeNgn: 1080 },
  { code: "AUD", name: "Australian Dollar", symbol: "A$", indicativeNgn: 980 },
  { code: "CHF", name: "Swiss Franc", symbol: "CHF", indicativeNgn: 1800 },
  { code: "SEK", name: "Swedish Krona", symbol: "kr", indicativeNgn: 150 },
  { code: "NOK", name: "Norwegian Krone", symbol: "kr", indicativeNgn: 145 },
  { code: "DKK", name: "Danish Krone", symbol: "kr", indicativeNgn: 228 },
  { code: "PLN", name: "Polish Złoty", symbol: "zł", indicativeNgn: 400 },
  { code: "BRL", name: "Brazilian Real", symbol: "R$", indicativeNgn: 270 },
  { code: "MYR", name: "Malaysian Ringgit", symbol: "RM", indicativeNgn: 340 },
  { code: "SGD", name: "Singapore Dollar", symbol: "S$", indicativeNgn: 1130 },
  { code: "THB", name: "Thai Baht", symbol: "฿", indicativeNgn: 43 },
  { code: "IDR", name: "Indonesian Rupiah", symbol: "Rp", indicativeNgn: 0.095 },
  { code: "PKR", name: "Pakistani Rupee", symbol: "Rs", indicativeNgn: 5.4 },
  { code: "HKD", name: "Hong Kong Dollar", symbol: "HK$", indicativeNgn: 193 },
  { code: "KRW", name: "South Korean Won", symbol: "₩", indicativeNgn: 1.1 },
];

const byCode = new Map(CURRENCIES.map((c) => [c.code, c]));
export const currencyInfo = (code: string) => byCode.get(String(code || "").toUpperCase());

/** The sign to show for a currency: a saved one wins, then the common-currency list, then the code itself. */
export const symbolFor = (code: string, saved?: string | null): string => (saved && saved.trim()) || currencyInfo(code)?.symbol || String(code || "").toUpperCase();

/** Trim a typed sign; empty → null; too long → error text. */
export function cleanSymbol(input: unknown): { value: string | null; error?: string } {
  if (input === undefined || input === null) return { value: null };
  const s = String(input).trim();
  if (!s) return { value: null };
  if ([...s].length > 6) return { value: null, error: "The currency sign can be at most 6 characters" };
  return { value: s };
}
