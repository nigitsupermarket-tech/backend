import assert from "node:assert/strict";
import { bestMatch, parseName } from "../src/lib/productImageMatch";

assert.equal(parseName("HEINEKEN BEER CAN 33CL").sizeCl, 33);
assert.equal(parseName("BEER HEINEKEN CL 33 IMPORTED").sizeCl, 33);
assert.equal(parseName("JUICE 1L").sizeCl, 100);
assert.equal(parseName("WINE 0.75 L").sizeCl, 75);
assert.deepEqual(parseName("CORTALTO WHITE WINE PECORINO 2018 75CL").years, ["2018"]);

const menu = [
  { img: 1, name: "Beer Heineken Cl 33 Imported" }, { img: 2, name: "Beer Beck's Cl 33 Imported" }, { img: 3, name: "Beer Corona Cl 33 Imported" },
  { img: 4, name: "Beer Heineken Alchol Free Cl 33 Imported" }, { img: 5, name: "Johnnie Walker Black Label Whisky Cl 70 (Bottle)" },
  { img: 6, name: "Cortalto Pecorino White Wine 2018" }, { img: 7, name: "Cortalto Pecorino White Wine 2021" },
  { img: 8, name: "Beer Paulaner Weissbier Cl 50" }, { img: 9, name: "Beer Paulaner Lager Cl 50" },
];
const m = (n: string) => bestMatch(n, menu);
assert.equal(m("HEINEKEN BEER CAN 33CL").img, 1);              // size and brand agree
assert.equal(m("BECKS ORIGINAL PLIS BEER 33CL").status, "none"); // Original/Plis are extra words: too weak to trust
assert.equal(m("BECKS BEER 33CL").img, 2);                     // spelling variant
assert.equal(m("HEINEKEN BEER CAN 50CL").status, "none");      // other size, never matched
assert.equal(m("JOHNNIE WALKER BLACK LABEL WHISKY 70CL").img, 5);
assert.equal(m("CORTALTO WHITE WINE PECORINO 2018 75CL").img, 6); // vintage must agree
assert.equal(m("CORTALTO WHITE WINE PECORINO 2019 75CL").status, "none");
assert.equal(m("PAULANER MUNCHEN BEER 33CL").status, "none");  // size differs from both Paulaners
assert.equal(bestMatch("LEMON TONIC CHANTRY WELL 200ML", [{ img: 1, name: "Chantry Well Old Tonic (Imported 20 Cl)" }]).status, "none"); // a different flavour
assert.equal(bestMatch("YOGA JUICE PEACH 1L", [{ img: 1, name: "Yoga Juice Peach Lt 1" }]).img, 1);
assert.equal(bestMatch("ASTORIA SPARKLING 150CL", [{ img: 1, name: "Astoria Sparkling" }]).status, "none"); // size unknown on the menu side
assert.equal(m("STAINLESS STEEL EGG WHISK").status, "none");
console.log("productImageMatch: all tests passed");
