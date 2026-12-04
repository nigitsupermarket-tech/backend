// backend/src/lib/locationAccess.ts
// Which warehouse locations a person may operate in. null means "all".
//  • ADMIN, ACCOUNTANT: all.
//  • Switch off (default) or only one active location: all — nothing to set up.
//  • MANAGER: their assigned locations if they have any, otherwise all (company-wide supervision).
//  • WAREHOUSE / STAFF: only their assigned locations (none assigned = none).
// Reports and read-only company views are never narrowed here; only stock-changing operations are.
export function allowedLocations(user: { role: string; warehouseLocationIds?: string[] | null }, settings: { locationAccess?: boolean | null }, activeLocationIds: string[]): string[] | null {
  if (user.role === "ADMIN" || user.role === "ACCOUNTANT") return null;
  if (settings.locationAccess !== true) return null;
  if (activeLocationIds.length <= 1) return null;
  const mine = (user.warehouseLocationIds ?? []).map(String);
  if (user.role === "MANAGER") return mine.length ? mine : null;
  return mine;
}
export const mayUse = (allowed: string[] | null | undefined, locationId?: string | null) => allowed == null || (!!locationId && allowed.includes(String(locationId)));
export const LOCATION_DENIED = "You are not assigned to that warehouse location";
