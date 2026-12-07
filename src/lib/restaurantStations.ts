// backend/src/lib/restaurantStations.ts
// Bar and kitchen: which station prepares what, how one sent order becomes one ticket per station, and who may work a station.
// Pure (tested without a database). Restaurant only: nothing here is used by the warehouse or the store front.

export const STATIONS = ["KITCHEN", "BAR"] as const;
export type Station = (typeof STATIONS)[number];
export const STATION_LABEL: Record<Station, string> = { KITCHEN: "Kitchen", BAR: "Bar" };

/** "BAR" | "KITCHEN" (any case) → the station; empty → null; anything else is a mistake worth refusing. */
export function cleanStation(v: unknown): Station | null {
  const s = typeof v === "string" ? v.trim().toUpperCase() : "";
  if (!s) return null;
  if ((STATIONS as readonly string[]).includes(s)) return s as Station;
  throw new Error("Station must be Bar or Kitchen");
}
/** A ticket without a station is one made before stations existed: it belongs to the kitchen. */
export const stationOfTicket = (o: { station?: string | null }): Station => (o.station === "BAR" ? "BAR" : "KITCHEN");

/** Section names that mean "drinks". Only used when nobody has set a station, so the owner never has to for the usual menu. */
const BAR_WORDS = /\b(drinks?|wines?|beers?|ciders?|cocktails?|mocktails?|beverages?|spirits?|liquors?|liqueurs?|juices?|smoothies?|sodas?|coffee|tea|bar)\b/i;
export const inferStation = (name: string | null | undefined): Station => (BAR_WORDS.test(String(name ?? "")) ? "BAR" : "KITCHEN");

export interface CatLite { id: string; name: string; parentId?: string | null; station?: string | null }
export interface ItemStationInput { station?: string | null; categoryId: string }

const valid = (s: unknown): Station | null => (s === "BAR" || s === "KITCHEN" ? s : null);

/** Category's station: its own setting, else its section's, else guessed from the section's name. */
export function stationOfCategory(cat: CatLite | undefined, byId: Map<string, CatLite>): Station {
  if (!cat) return "KITCHEN";
  const own = valid(cat.station); if (own) return own;
  const parent = cat.parentId ? byId.get(String(cat.parentId)) : undefined;
  const up = valid(parent?.station); if (up) return up;
  return inferStation((parent ?? cat).name);
}
/** An item goes where it says, else where its category goes. */
export function stationOfItem(item: ItemStationInput, byId: Map<string, CatLite>): Station {
  return valid(item.station) ?? stationOfCategory(byId.get(String(item.categoryId)), byId);
}
export const catMap = (cats: CatLite[]) => new Map(cats.map((c) => [String(c.id), c]));

export interface StationTicket<L> { station: Station; lines: L[]; total: number }
/**
 * One sent order → one ticket per station that has something on it. Lines keep the order the waiter added them in;
 * kitchen first, then bar, so the usual "food and a drink" order always gives the same pair.
 */
export function splitByStation<L extends { itemId: string; qty: number; price: number }>(lines: L[], stationOf: (itemId: string) => Station): StationTicket<L>[] {
  const by = new Map<Station, L[]>();
  for (const l of lines) { const s = stationOf(l.itemId); (by.get(s) ?? by.set(s, []).get(s)!).push(l); }
  return STATIONS.filter((s) => by.has(s)).map((s) => {
    const ls = by.get(s)!;
    return { station: s, lines: ls, total: Math.round(ls.reduce((a, l) => a + l.qty * l.price, 0) * 100) / 100 };
  });
}

/**
 * May this person work (see, change, print) tickets of `station`?
 * Admin and manager: always. A kitchen account locked to a station: only that one. Anyone else with a station screen: both.
 */
export function mayWorkStation(role: string, locked: string | null | undefined, station: string | null | undefined): boolean {
  if (role === "ADMIN" || role === "MANAGER") return true;
  const mine = valid(locked);
  return !mine || mine === stationOfTicket({ station });
}
/** The station a feed request should show: a locked person always gets their own, whatever they ask for. */
export function feedStation(role: string, locked: string | null | undefined, asked: unknown): Station | null {
  if (role !== "ADMIN" && role !== "MANAGER") { const mine = valid(locked); if (mine) return mine; }
  const a = typeof asked === "string" ? asked.trim().toUpperCase() : "";
  return valid(a);
}
/** Mongo filter for a station: old tickets (no station) count as KITCHEN. */
export const stationFilter = (s: Station): any => (s === "BAR" ? { station: "BAR" } : { OR: [{ station: "KITCHEN" }, { station: null }] });

/** Same-send tickets share this id. */
export const newBatchId = (rnd: () => number = Math.random) => `B${Date.now().toString(36).toUpperCase()}${Math.floor(rnd() * 36 ** 4).toString(36).toUpperCase().padStart(4, "0")}`;

/** Tickets younger than this may still be auto-printed (a screen that was off when the order came in prints it when it comes back). */
export const AUTO_PRINT_WINDOW_MS = 30 * 60_000;
/** Is this ticket one a station screen should print by itself? Never old tickets, never ones already printed, never finished ones. */
export function shouldAutoPrint(o: { station?: string | null; printedAt?: Date | string | null; status: string; createdAt: Date | string }, now = Date.now()): boolean {
  if (!valid(o.station) || o.printedAt) return false;
  if (o.status === "SERVED" || o.status === "CANCELLED") return false;
  return now - new Date(o.createdAt).getTime() <= AUTO_PRINT_WINDOW_MS;
}
