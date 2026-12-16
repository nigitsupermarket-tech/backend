// backend/src/lib/restaurantPrinters.ts
// Kitchen and bar printer addresses. The apps (tablet, desktop) print by sending raw ESC/POS bytes to this address over the
// restaurant's Wi-Fi; the server only stores where each printer is, it never talks to a printer itself. Pure (tested without a database).

export const DEFAULT_PRINTER_PORT = 9100;

const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const HOSTNAME = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/i;

/** "" / null → no printer set; an IPv4 address or a host name → itself; anything else is refused (no http://, no :port, no path). */
export function cleanPrinterHost(v: unknown): string | null {
  const s = typeof v === "string" ? v.trim() : "";
  if (!s) return null;
  const m = IPV4.exec(s);
  if (m) { if (m.slice(1).every((p) => Number(p) <= 255)) return s; throw new Error("That is not a valid printer address (each part of an IP address is 0 to 255)"); }
  if (/^[\d.]+$/.test(s)) throw new Error("That is not a valid printer address (an IP address looks like 192.168.1.50)");
  if (HOSTNAME.test(s)) return s;
  throw new Error("That is not a valid printer address. Use the printer's IP address, for example 192.168.1.50");
}

/** "" / null → the default (9100); a whole number 1 to 65535 → itself; anything else is refused. */
export function cleanPrinterPort(v: unknown): number | null {
  if (v === null || v === undefined || (typeof v === "string" && !v.trim())) return null;
  const n = typeof v === "number" ? v : /^\d+$/.test(String(v).trim()) ? Number(String(v).trim()) : NaN;
  if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error("The printer port must be a whole number from 1 to 65535 (usually 9100)");
  return n;
}
