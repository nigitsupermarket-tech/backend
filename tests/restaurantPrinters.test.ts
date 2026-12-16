// Run: npx tsx tests/restaurantPrinters.test.ts
// Kitchen and bar printer addresses (Wi-Fi thermal printers, raw ESC/POS on a TCP port).
import assert from "node:assert/strict";
import { cleanPrinterHost, cleanPrinterPort, DEFAULT_PRINTER_PORT } from "../src/lib/restaurantPrinters";

assert.equal(DEFAULT_PRINTER_PORT, 9100);
// host: empty = no printer set
assert.equal(cleanPrinterHost(""), null); assert.equal(cleanPrinterHost(null), null); assert.equal(cleanPrinterHost("   "), null); assert.equal(cleanPrinterHost(undefined), null);
assert.equal(cleanPrinterHost(" 192.168.1.50 "), "192.168.1.50");
assert.equal(cleanPrinterHost("10.0.0.7"), "10.0.0.7");
assert.equal(cleanPrinterHost("bar-printer.local"), "bar-printer.local");
for (const bad of ["192.168.1.999", "192.168.1", "http://192.168.1.5", "192.168.1.5:9100", "a b", "192.168.1.5/print", "<script>"]) assert.throws(() => cleanPrinterHost(bad), /printer address/i, bad);
// port: empty = default 9100
assert.equal(cleanPrinterPort(""), null); assert.equal(cleanPrinterPort(null), null); assert.equal(cleanPrinterPort(undefined), null);
assert.equal(cleanPrinterPort("9100"), 9100); assert.equal(cleanPrinterPort(9101), 9101); assert.equal(cleanPrinterPort(" 515 "), 515);
for (const bad of [0, 65536, -1, 91.5, "abc", "9100x"]) assert.throws(() => cleanPrinterPort(bad), /port/i, String(bad));
console.log("restaurantPrinters: all tests passed");
