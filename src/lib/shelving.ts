// backend/src/lib/shelving.ts
// Shelf & line tracking is optional. It is OFF until an admin switches it on in Settings:
// many warehouses do not place goods on named shelves, and forcing the step on them only
// produces wrong data. Older settings rows have no flag, so "missing" means off.
export const shelvingOn = (s: { useShelves?: boolean | null } | null | undefined): boolean => s?.useShelves === true;

export const SHELVING_OFF_MESSAGE = "Shelves & lines are switched off. An admin can turn them on in Settings.";
