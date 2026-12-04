// backend/src/lib/binRules.ts
// Shelf + line ("bin") naming and deletion rules. Pure, so they are unit-tested.
export const binCode = (shelf: string, line: string) => `${shelf}-${line}`;

const OK = /^[A-Z0-9][A-Z0-9 ._/-]*$/;

/** One half of a bin name (a shelf or a line): trimmed, upper-cased, max 12 chars. */
export function cleanBinPart(v: unknown): string {
  const s = typeof v === "string" || typeof v === "number" ? String(v).trim().toUpperCase() : "";
  if (!s) throw new Error("Shelf and line names are required");
  if (s.length > 12) throw new Error("Shelf and line names can be at most 12 characters");
  if (!OK.test(s)) throw new Error("Use letters, numbers, spaces, dots, dashes or slashes only");
  return s;
}

/** A shelf with N lines (1..N) or an explicit list of line names → the bins to create. */
export function expandShelf(shelf: unknown, lines: number | unknown[]) {
  const sh = cleanBinPart(shelf);
  let names: string[];
  if (typeof lines === "number") {
    if (!Number.isInteger(lines) || lines < 1) throw new Error("Add at least one line");
    if (lines > 60) throw new Error("A shelf can have at most 60 lines at once");
    names = Array.from({ length: lines }, (_, i) => String(i + 1));
  } else {
    names = [...new Set((lines ?? []).map(cleanBinPart))];
    if (!names.length) throw new Error("Add at least one line");
    if (names.length > 60) throw new Error("A shelf can have at most 60 lines at once");
  }
  return names.map((line) => ({ shelf: sh, line, code: binCode(sh, line) }));
}

/** Nothing (not even a fraction of a piece) is stored on the bin. */
export const binIsEmpty = (batches: { binId?: string | null; qty: number }[], binId: string) =>
  !batches.some((b) => b.binId === binId && b.qty > 1e-9);
