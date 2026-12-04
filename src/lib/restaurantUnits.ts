// backend/src/lib/restaurantUnits.ts
// Unit names and conversions for the restaurant's own stock and recipes: kg/g, litre/ml and plain counts.
// Only units of the SAME kind convert (weight to weight, volume to volume); anything else is refused, never guessed.

const ALIAS: Record<string, string> = {
  gram: "g", grams: "g", gm: "g", gms: "g", kilogram: "kg", kilograms: "kg", kgs: "kg", kilo: "kg", milligram: "mg", milligrams: "mg",
  millilitre: "ml", milliliter: "ml", millilitres: "ml", milliliters: "ml", mls: "ml", litre: "l", liter: "l", litres: "l", liters: "l", ltr: "l", lt: "l",
  centilitre: "cl", centiliter: "cl", cls: "cl",
  pc: "pcs", pcs: "pcs", piece: "pcs", pieces: "pcs", each: "pcs", unit: "pcs", units: "pcs", ea: "pcs",
};
// factor = how many of the base unit (g for weight, ml for volume) make one of this unit
const KIND: Record<string, { kind: "weight" | "volume"; factor: number }> = {
  mg: { kind: "weight", factor: 0.001 }, g: { kind: "weight", factor: 1 }, kg: { kind: "weight", factor: 1000 },
  ml: { kind: "volume", factor: 1 }, cl: { kind: "volume", factor: 10 }, l: { kind: "volume", factor: 1000 },
};

export const normUnit = (u: unknown): string => {
  const s = String(u ?? "").trim().toLowerCase().replace(/\.$/, "");
  return ALIAS[s] ?? s;
};
export const r3 = (n: number) => Math.round(n * 1000) / 1000;
export const r2 = (n: number) => Math.round(n * 100) / 100;

/** Can `from` be turned into `to`? Same unit always can; weight/weight and volume/volume can. */
export function canConvert(from: unknown, to: unknown): boolean {
  const a = normUnit(from), b = normUnit(to);
  if (a === b) return true;
  const ka = KIND[a], kb = KIND[b];
  return !!ka && !!kb && ka.kind === kb.kind;
}

export function convertQty(qty: number, from: unknown, to: unknown): number {
  const a = normUnit(from), b = normUnit(to);
  if (a === b) return qty;
  const ka = KIND[a], kb = KIND[b];
  if (!ka || !kb || ka.kind !== kb.kind) throw new Error(`Cannot convert "${String(from).trim()}" to "${String(to).trim()}" (different kinds of unit)`);
  return (qty * ka.factor) / kb.factor;
}
