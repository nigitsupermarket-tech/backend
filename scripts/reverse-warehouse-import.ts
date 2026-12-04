// backend/scripts/reverse-warehouse-import.ts
// Undoes the warehouse opening-stock import(s): removes the stock it loaded, the products it created, the
// approval requests/email links it used, the import record itself, and (unless told otherwise) the warehouse
// activity log — so nothing is left behind.
//
//     npx tsx scripts/reverse-warehouse-import.ts --dry              show exactly what would be removed
//     npx tsx scripts/reverse-warehouse-import.ts --yes              do it
// Options:
//     --import IMP-2026...    only this import number (repeatable). Default: every opening-stock (STOCK) import.
//     --keep-activity         do not touch the warehouse activity log (default: it is emptied)
//     --no-backup             do not write the safety copy (default: a JSON copy goes to scripts/backups first)
//     --drafts                also remove EVERY store product that is still a Draft with price 0 and no stock and has never been
//                             ordered, sold or used (catches leftovers when the import record is already gone)
//     --force                 go ahead even if some imported stock has since been moved, sold or used (see below)
//
// It REFUSES (unless --force) when removing would damage real records: a batch from the import that has had later
// movements (transfer, dispatch, adjustment…), or a product that already appears on an order, POS sale, PO or
// elsewhere. Those are listed so you can deal with them first. Store stock (Product.stockQuantity) is never touched.
import * as fs from "fs";
import * as path from "path";

export interface Imp { id: string; number: string; createdAt: Date | string; rows?: { code?: string }[] }
export interface Mov { id: string; type: string; refType?: string | null; refId?: string | null; batchId?: string | null; idempotencyKey?: string | null; movementNo?: string }
export interface Bat { id: string; productId: string; refKey?: string | null; poNumber?: string | null; batchNo?: string }
export interface Prod { id: string; name: string; barcode?: string | null; status: string; importRef?: string | null; createdAt: Date | string; warehouse?: boolean }
export interface ReversalInput { imports: Imp[]; movements: Mov[]; batches: Bat[]; products: Prod[]; productsInUse: Set<string>; batchesOutsideImport: Bat[] }
export interface ReversalPlan { movementIds: string[]; batchIds: string[]; productIds: string[]; warehouseProductIds: string[]; stampedProducts: number; unstampedProducts: number; blockers: string[] }

const startsWith = (v: string | null | undefined, p: string) => typeof v === "string" && v.startsWith(p);

/** What removing these imports would delete, and what stands in the way. Pure. */
export function planReversal(i: ReversalInput): ReversalPlan {
  const movementIds = new Set<string>(), batchIds = new Set<string>(), productIds = new Set<string>(), whIds = new Set<string>();
  const blockers: string[] = []; let stamped = 0, unstamped = 0;
  for (const imp of i.imports) {
    const prefix = `imp:${imp.id}:`;
    const myBatches = i.batches.filter((b) => startsWith(b.refKey, prefix) || (b.poNumber === imp.number && !b.refKey));
    const myBatchIds = new Set(myBatches.map((b) => b.id));
    const mine = i.movements.filter((m) => (m.refType === "IMPORT" && m.refId === imp.id) || startsWith(m.idempotencyKey, prefix));
    mine.forEach((m) => movementIds.add(m.id)); myBatches.forEach((b) => batchIds.add(b.id));
    // anything that happened to these batches AFTER the import means the stock has moved on
    for (const m of i.movements) if (m.batchId && myBatchIds.has(m.batchId) && !mine.includes(m)) blockers.push(`Batch ${i.batches.find((b) => b.id === m.batchId)?.batchNo ?? m.batchId} has a later ${m.type} movement${m.movementNo ? ` (${m.movementNo})` : ""}`);
    // products the import created: stamped ones, plus unstamped DRAFTs from older attempts whose barcode is a code in the sheet
    const codes = new Set((imp.rows ?? []).map((r) => String(r.code ?? "").trim()).filter(Boolean));
    const since = new Date(imp.createdAt).getTime();
    for (const p of i.products) {
      const isStamped = startsWith(p.importRef, prefix);
      const isLegacy = !p.warehouse && !p.importRef && p.status === "DRAFT" && new Date(p.createdAt).getTime() >= since && !!p.barcode && codes.has(String(p.barcode).trim());
      if (!isStamped && !isLegacy) continue;
      if (i.productsInUse.has(p.id)) { blockers.push(`Product "${p.name}" is already used on an order, sale, purchase order or similar`); continue; }
      if (isLegacy && i.batchesOutsideImport.some((b) => b.productId === p.id)) { blockers.push(`Product "${p.name}" also has stock that is not from this import`); continue; }
      if (!productIds.has(p.id) && !whIds.has(p.id)) { (p.warehouse ? whIds : productIds).add(p.id); isStamped ? stamped++ : unstamped++; }
    }
  }
  return { movementIds: [...movementIds], batchIds: [...batchIds], productIds: [...productIds], warehouseProductIds: [...whIds], stampedProducts: stamped, unstampedProducts: unstamped, blockers: [...new Set(blockers)] };
}

const arg = (n: string) => { const i = process.argv.indexOf(n); return i >= 0 ? process.argv[i + 1] : undefined; };
const args = (n: string) => process.argv.flatMap((a, i) => (a === n ? [process.argv[i + 1]] : []));
const has = (n: string) => process.argv.includes(n);
const chunks = <T,>(a: T[], n = 500) => Array.from({ length: Math.ceil(a.length / n) }, (_, i) => a.slice(i * n, i * n + n));

async function main() {
  const dry = has("--dry"), yes = has("--yes");
  if (!dry && !yes) { console.error("This deletes data. Run with --dry to see what would happen, then with --yes to do it."); process.exit(1); }
  const prisma = (await import("../src/config/database")).default as any;
  const wanted = args("--import");
  const imports: any[] = await prisma.warehouseImport.findMany({ where: { kind: "STOCK", ...(wanted.length ? { number: { in: wanted } } : {}) } });
  if (!imports.length) console.log("No opening-stock imports found.");
  const ids = imports.map((x) => x.id);

  const movements: any[] = []; for (const c of chunks(ids, 50)) movements.push(...(await prisma.warehouseMovement.findMany({ where: { OR: [{ refType: "IMPORT", refId: { in: c } }, ...c.map((id: string) => ({ idempotencyKey: { startsWith: `imp:${id}:` } }))] } })));
  const batches: any[] = []; for (const imp of imports) batches.push(...(await prisma.warehouseBatch.findMany({ where: { OR: [{ refKey: { startsWith: `imp:${imp.id}:` } }, { poNumber: imp.number }] } })));
  // later movements on those batches
  const batchIds = [...new Set(batches.map((b) => b.id))];
  for (const c of chunks(batchIds)) movements.push(...(await prisma.warehouseMovement.findMany({ where: { batchId: { in: c } } })));
  const movUniq = [...new Map(movements.map((m) => [m.id, m])).values()];

  const products: any[] = [];
  for (const imp of imports) {
    products.push(...(await prisma.product.findMany({ where: { importRef: { startsWith: `imp:${imp.id}:` } }, select: { id: true, name: true, barcode: true, status: true, importRef: true, createdAt: true } })));
    const codes = [...new Set((imp.rows ?? []).map((r: any) => String(r.code ?? "").trim()).filter(Boolean))] as string[];
    for (const c of chunks(codes)) products.push(...(await prisma.product.findMany({ where: { status: "DRAFT", importRef: null, createdAt: { gte: imp.createdAt }, barcode: { in: c } }, select: { id: true, name: true, barcode: true, status: true, importRef: true, createdAt: true } })));
  }
  // imports made after the catalogue split create WAREHOUSE products; older ones created store products (handled above)
  for (const imp of imports) products.push(...(await prisma.warehouseProduct.findMany({ where: { importRef: { startsWith: `imp:${imp.id}:` } }, select: { id: true, name: true, barcode: true, status: true, importRef: true, createdAt: true } })).map((p: any) => ({ ...p, warehouse: true })));
  const prodUniq = [...new Map(products.map((p) => [p.id, p])).values()];
  const pids = prodUniq.map((p) => p.id);
  const used = new Set<string>();
  for (const c of chunks(pids)) {
    for (const [model, field] of [["orderItem", "productId"], ["pOSOrderItem", "productId"], ["cartItem", "productId"], ["wishlistItem", "productId"], ["review", "productId"], ["inventoryLog", "productId"], ["productRequest", "productId"]] as const) {
      const m = prisma[model] ?? prisma[model.charAt(0).toLowerCase() + model.slice(1)]; if (!m) continue;
      (await m.findMany({ where: { [field]: { in: c } }, select: { [field]: true } })).forEach((r: any) => used.add(r[field]));
    }
  }
  for (const po of await prisma.purchaseOrder.findMany({ select: { items: true } })) for (const it of po.items ?? []) if (pids.includes(it.productId)) used.add(it.productId);
  for (const inv of await prisma.warehouseInvoice.findMany({ select: { items: true } })) for (const it of inv.items ?? []) if (pids.includes(it.productId)) used.add(it.productId);
  const outside: any[] = []; for (const c of chunks(pids)) outside.push(...(await prisma.warehouseBatch.findMany({ where: { productId: { in: c } } })).filter((b: any) => !batchIds.includes(b.id)));

  const extraDraftIds: string[] = [];
  if (has("--drafts")) {
    const drafts: any[] = await prisma.product.findMany({ where: { status: "DRAFT", price: 0, stockQuantity: 0 }, select: { id: true, name: true } });
    const dids = drafts.map((d) => d.id).filter((id) => !pids.includes(id));
    const dUsed = new Set<string>();
    for (const c of chunks(dids)) for (const model of ["orderItem", "pOSOrderItem", "cartItem", "wishlistItem", "review", "inventoryLog", "productRequest"]) { const m = prisma[model]; if (m) (await m.findMany({ where: { productId: { in: c } }, select: { productId: true } })).forEach((r: any) => dUsed.add(r.productId)); }
    extraDraftIds.push(...dids.filter((id) => !dUsed.has(id)));
  }
  const plan = planReversal({ imports, movements: movUniq, batches, products: prodUniq, productsInUse: used, batchesOutsideImport: outside });
  const approvals = (await prisma.warehouseApproval.findMany({ where: { action: "IMPORT" } })).filter((a: any) => ids.includes(a.payload?.importId));
  const activity = has("--keep-activity") ? 0 : await prisma.warehouseActivity.count();
  console.log(`Imports: ${imports.map((x) => x.number).join(", ") || "none"}`);
  console.log(`Will remove: ${plan.movementIds.length} stock movements, ${plan.batchIds.length} batches, ${plan.productIds.length + plan.warehouseProductIds.length} products (${plan.stampedProducts} stamped by the import, ${plan.unstampedProducts} left by older attempts), ${extraDraftIds.length ? extraDraftIds.length + " other unused draft store product(s), " : ""}${approvals.length} approval request(s), ${imports.length} import record(s)${has("--keep-activity") ? "" : `, ${activity} activity-log entries`}.`);
  if (plan.blockers.length) { console.log(`\n${has("--force") ? "WARNING" : "STOPPED"} — ${plan.blockers.length} thing(s) stand in the way:`); plan.blockers.slice(0, 40).forEach((b) => console.log("   • " + b)); }
  if (plan.blockers.length && !has("--force")) { console.log("\nNothing was changed. Sort those out, or add --force if you are sure."); await prisma.$disconnect(); return; }
  if (dry) { console.log("\n[dry run] Nothing was changed."); await prisma.$disconnect(); return; }

  if (!has("--no-backup")) {
    const dir = path.join(__dirname, "backups"); fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `reversed-import-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
    const links = approvals.length ? await prisma.approvalLink.findMany({ where: { requestType: "WAREHOUSE", requestId: { in: approvals.map((a: any) => a.id) } } }) : [];
    fs.writeFileSync(file, JSON.stringify({ imports, approvals, links, movements: movUniq.filter((m) => plan.movementIds.includes(m.id)), batches: batches.filter((b) => plan.batchIds.includes(b.id)), products: prodUniq.filter((p) => plan.productIds.includes(p.id) || plan.warehouseProductIds.includes(p.id)), activity: has("--keep-activity") ? [] : await prisma.warehouseActivity.findMany({}) }));
    console.log(`Safety copy: ${file}  (delete this file too if you want no trace at all)`);
  }
  for (const c of chunks(plan.movementIds)) await prisma.warehouseMovement.deleteMany({ where: { id: { in: c } } });
  for (const c of chunks(plan.batchIds)) await prisma.warehouseBatch.deleteMany({ where: { id: { in: c } } });
  for (const c of chunks(plan.productIds)) { await prisma.warehouseProductPrice.deleteMany({ where: { productId: { in: c } } }); await prisma.product.deleteMany({ where: { id: { in: c } } }); }
  for (const c of chunks(extraDraftIds)) await prisma.product.deleteMany({ where: { id: { in: c } } });
  for (const c of chunks(plan.warehouseProductIds)) { await prisma.warehouseProductPrice.deleteMany({ where: { productId: { in: c } } }); await prisma.warehouseProduct.deleteMany({ where: { id: { in: c } } }); }
  if (approvals.length) { await prisma.approvalLink.deleteMany({ where: { requestType: "WAREHOUSE", requestId: { in: approvals.map((a: any) => a.id) } } }); await prisma.warehouseApproval.deleteMany({ where: { id: { in: approvals.map((a: any) => a.id) } } }); }
  await prisma.warehouseImport.deleteMany({ where: { id: { in: ids } } });
  if (!has("--keep-activity")) console.log(`Activity log: ${(await prisma.warehouseActivity.deleteMany({})).count} entries removed.`);
  console.log("Done. The warehouse is back to how it was before the import.");
  await prisma.$disconnect();
}
if (require.main === module) main().catch((e) => { console.error(e); process.exit(1); });
