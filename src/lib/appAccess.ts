// backend/src/lib/appAccess.ts
//
// Which client apps a user may sign in to. ADMIN and ACCOUNTANT may enter every
// app; everyone else needs the app on their `appAccess` list. The list is
// stored on the user and enforced on the SERVER (login + every warehouse
// route) — hiding menu items in a client is never the control.

export const APPS = ["WAREHOUSE", "SUPERMARKET", "RESTAURANT"] as const;
export type AppName = (typeof APPS)[number];

const ALL_APP_ROLES = ["ADMIN", "ACCOUNTANT"];
// Roles that predate appAccess: they keep the supermarket app until an admin
// assigns something else, so deploying this never locks anyone out.
const LEGACY_SUPERMARKET_ROLES = ["STAFF", "MANAGER", "SALES"];

export const isApp = (v: unknown): v is AppName =>
  typeof v === "string" && (APPS as readonly string[]).includes(v);

export function sanitizeAppAccess(input: unknown): AppName[] {
  if (!Array.isArray(input)) return [];
  const out: AppName[] = [];
  for (const v of input) {
    const u = typeof v === "string" ? v.toUpperCase() : "";
    if (isApp(u) && !out.includes(u)) out.push(u);
  }
  return out;
}

export function effectiveAppAccess(role: string, stored?: string[] | null): AppName[] {
  if (ALL_APP_ROLES.includes(role)) return [...APPS];
  const list = sanitizeAppAccess(stored ?? []);
  if (list.length === 0 && LEGACY_SUPERMARKET_ROLES.includes(role)) return ["SUPERMARKET"];
  return list;
}

export function canEnterApp(role: string, stored: string[] | null | undefined, app: AppName): boolean {
  if (!isApp(app) || role === "CUSTOMER") return false;
  return effectiveAppAccess(role, stored).includes(app);
}
