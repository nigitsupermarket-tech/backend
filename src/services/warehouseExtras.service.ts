import { randomBytes } from "crypto";
// backend/src/services/warehouseExtras.service.ts
//
// Executors for the newer warehouse actions: RELOCATE (move stock between
// shelves), PRODUCT_SAVE, PRICE_SYNC and IMPORT. Same contract as the original
// four in warehouse.service.ts: prepare() validates and plans (throws 400/404),
// apply() writes. Everything here is reached through submitAction(), so the
// approval rules (page or email link) apply uniformly.
import prisma from "../config/database";
import { AppError, NotFoundError } from "../utils/appError";
import { runWithRetry } from "../lib/stockSafety";
import { WarehouseAction } from "../lib/warehousePolicy";
import { planRelocate } from "../lib/warehouseEngine";
import { cleanProductInput, toWarehouseProduct, generateSku, slugify, uniqueSlug } from "../lib/catalog";
import { binCode } from "../lib/binRules";
import { buildIndex, planCatalogImport, planStockImport, MatchedStockRow, CatalogRow, matchProduct } from "../lib/importEngine";
import { asBadRequest, findSameBatch, getSettings, movementData, newNumber, Actor, Plan } from "./warehouse.service";
import { shelvingOn, SHELVING_OFF_MESSAGE } from "../lib/shelving";

const chunk = <T,>(a: T[], n: number) => Array.from({ length: Math.ceil(a.length / n) }, (_, i) => a.slice(i * n, i * n + n));

export async function takenSkusAndSlugs() {
  // The warehouse list has its own SKUs and no slugs (slugs are a storefront thing).
  const all = await prisma.warehouseProduct.findMany({ select: { sku: true } });
  return { skus: new Set<string>(all.map((p: any) => String(p.sku).toUpperCase())), slugs: new Set<string>() };
}

export async function prepareExtra(action: WarehouseAction, p: any): Promise<Plan> {
  switch (action) {
    case "RELOCATE": return prepareRelocate(p);
    case "PRODUCT_SAVE": return prepareProductSave(p);
    case "PRICE_SYNC": return preparePriceSync(p);
    case "IMPORT": return prepareImport(p);
    default: throw new AppError("Unknown action", 400);
  }
}

// ── RELOCATE: shelf → shelf inside one location ──────────────────────────────
async function prepareRelocate(p: any): Promise<Plan> {
  if (!shelvingOn(await getSettings())) throw new AppError(SHELVING_OFF_MESSAGE, 400);
  const batch = await prisma.warehouseBatch.findUnique({ where: { id: p.batchId } });
  if (!batch) throw new NotFoundError("Batch not found");
  const bin = await prisma.warehouseBin.findUnique({ where: { id: p.toBinId } });
  if (!bin) throw new NotFoundError("Shelf/line not found");
  const plan = asBadRequest(() => planRelocate(batch as any, Number(p.qty), { id: bin.id, shelf: bin.shelf, line: bin.line, locationId: bin.locationId }));
  return {
    summary: `Move ${p.qty} × ${batch.productName} (${batch.batchNo}) to shelf ${binCode(bin.shelf, bin.line)} at ${batch.locationName}`,
    apply: async (actor: Actor) => {
      await runWithRetry(() => prisma.$transaction(async (tx: any) => {
        const fresh = await tx.warehouseBatch.findUnique({ where: { id: batch.id } });
        const again = asBadRequest(() => planRelocate(fresh, Number(p.qty), { id: bin.id, shelf: bin.shelf, line: bin.line, locationId: bin.locationId }));
        await tx.warehouseBatch.update({ where: { id: fresh.id }, data: { qty: again.sourceQty, status: again.sourceStatus === "DEPLETED" ? "DEPLETED" : fresh.status } });
        const d = again.destination;
        const same = await findSameBatch(tx, d);
        if (same) await tx.warehouseBatch.update({ where: { id: same.id }, data: { qty: same.qty + d.qty, status: "ACTIVE" } });
        else await tx.warehouseBatch.create({ data: { ...d, poId: fresh.poId ?? null, poNumber: fresh.poNumber ?? null } });
        await tx.warehouseMovement.create({ data: movementData(again.movement, actor) });
      }));
    },
  };
}

// ── PRODUCT_SAVE: create / edit a WAREHOUSE catalogue item (its own list — never the store's products) ─
/** A new warehouse catalogue row from an import plan row: warehouse fields only (no slug/price/store settings). */
/** A fresh Mongo ObjectId (hex), so rows can be inserted in bulk and still be referred to by id straight away. */
export const newObjectId = () => Buffer.concat([Buffer.from(Math.floor(Date.now() / 1000).toString(16).padStart(8, "0"), "hex"), randomBytes(8)]).toString("hex");
export function newWarehouseProduct(c: any, importRef: string) {
  return { description: "", images: [], tags: [], allergens: [], ...toWarehouseProduct(c), sku: c.sku, status: "ACTIVE", importRef } as any;
}
export async function takenWarehouseSkus() {
  return new Set<string>(((await prisma.warehouseProduct.findMany({ select: { sku: true } })) as any[]).map((p) => String(p.sku).toUpperCase()));
}
async function prepareProductSave(p: any): Promise<Plan> {
  const editing = !!p.productId;
  const current = editing ? await prisma.warehouseProduct.findUnique({ where: { id: p.productId } }) : null;
  if (editing && !current) throw new NotFoundError("Product not found");
  const input = toWarehouseProduct(asBadRequest(() => cleanProductInput(p.input, { partial: editing })));
  if (editing && !Object.keys(input).length) throw new AppError("Nothing to change", 400);

  if (input.categoryId && !(await prisma.category.findUnique({ where: { id: input.categoryId } }))) throw new AppError("That category does not exist", 400);
  if (input.brandId && !(await prisma.brand.findUnique({ where: { id: input.brandId } }))) throw new AppError("That brand does not exist", 400);
  const others = editing ? { NOT: { id: p.productId } } : {};
  if (input.barcode) {
    const dup = await prisma.warehouseProduct.findFirst({ where: { barcode: input.barcode, ...others }, select: { name: true } });
    if (dup) throw new AppError(`Barcode ${input.barcode} already belongs to "${dup.name}"`, 409);
  }
  if (input.sku) {
    const dup = await prisma.warehouseProduct.findFirst({ where: { sku: input.sku, ...others }, select: { name: true } });
    if (dup) throw new AppError(`SKU ${input.sku} already belongs to "${dup.name}"`, 409);
  }

  if (editing) {
    return {
      summary: `Edit warehouse product "${current!.name}": ${Object.keys(input).join(", ")}`,
      apply: async () => { await prisma.warehouseProduct.update({ where: { id: p.productId }, data: input }); },
    };
  }
  return {
    summary: `Create warehouse product "${input.name}"`,
    apply: async () => {
      const taken = await takenWarehouseSkus();
      let sku = input.sku as string | undefined;
      if (!sku || taken.has(sku)) { do { sku = generateSku(input.name); } while (taken.has(sku)); }
      await prisma.warehouseProduct.create({ data: { description: "", images: [], tags: [], allergens: [], ...input, sku, status: "ACTIVE" } as any });
    },
  };
}

// ── PRICE_SYNC: apply an approved price proposal ─────────────────────────────
async function preparePriceSync(p: any): Promise<Plan> {
  const prop = await prisma.priceProposal.findUnique({ where: { id: p.proposalId } });
  if (!prop) throw new NotFoundError("Price proposal not found");
  if (!["DRAFT", "PENDING_APPROVAL"].includes(prop.status)) throw new AppError("This price proposal was already processed", 400);
  if (!prop.lines.length) throw new AppError("The proposal has no lines", 400);
  const bad = prop.lines.find((l: any) => !(l.price > 0) || !(l.landedCostNgn > 0));
  if (bad) throw new AppError(`${bad.name}: price and cost must be greater than 0`, 400);
  const found = await prisma.warehouseProduct.findMany({ where: { id: { in: prop.lines.map((l: any) => l.productId) } }, select: { id: true } });
  if (found.length !== new Set(prop.lines.map((l: any) => l.productId)).size) throw new AppError("A product in this proposal no longer exists", 409);
  const toStore = prop.channel === "SUPERMARKET";
  // The store's price changes only for store products that were created from (linked to) the warehouse item.
  const storeIdOf = new Map<string, string>();
  if (toStore) for (const l of (await prisma.product.findMany({ where: { warehouseProductId: { in: prop.lines.map((x: any) => x.productId) } }, select: { id: true, warehouseProductId: true } })) as any[]) if (!storeIdOf.has(l.warehouseProductId)) storeIdOf.set(l.warehouseProductId, l.id);
  const notInStore = toStore ? prop.lines.filter((l: any) => !storeIdOf.has(l.productId)).length : 0;
  return {
    summary: `Set ${prop.lines.length} price(s) from ${prop.poNumber} for ${prop.outletName ?? prop.channel.split(":")[0].toLowerCase()}${toStore ? (notInStore ? ` (${notInStore} not in the store yet — kept as the warehouse price only)` : "") : " (stored for the future app)"}`,
    apply: async (actor: Actor) => {
      for (const group of chunk(prop.lines as any[], 25)) {
        await Promise.all(group.map(async (l: any) => {
          if (toStore && storeIdOf.has(l.productId)) await prisma.product.update({ where: { id: storeIdOf.get(l.productId)! }, data: { price: l.price, costPrice: Math.round(l.landedCostNgn * 100) / 100 } });
          await prisma.warehouseProductPrice.upsert({
            where: { productId_channel: { productId: l.productId, channel: prop.channel } },
            create: { productId: l.productId, channel: prop.channel, price: l.price, costNgn: l.landedCostNgn, proposalId: prop.id, poNumber: prop.poNumber },
            update: { price: l.price, costNgn: l.landedCostNgn, proposalId: prop.id, poNumber: prop.poNumber },
          });
        }));
      }
      await prisma.priceProposal.update({ where: { id: prop.id }, data: { status: "APPLIED", approvedBy: actor.id, approvedByName: actor.name, appliedAt: new Date() } });
    },
  };
}

// ── IMPORT: opening stock / product sheets ───────────────────────────────────
async function prepareImport(p: any): Promise<Plan> {
  const imp = await prisma.warehouseImport.findUnique({ where: { id: p.importId } });
  if (!imp) throw new NotFoundError("Import not found");
  if (!["PREVIEW", "PENDING_APPROVAL"].includes(imp.status)) throw new AppError("This import was already processed", 400);
  if (!imp.reason || String(imp.reason).trim().length < 5) throw new AppError("A reason is required for an import", 400);
  const options: any = imp.options ?? {};
  const taken = await takenSkusAndSlugs();

  if (imp.kind === "STOCK") {
    if (!imp.locationId) throw new AppError("Choose the location this stock goes into", 400);
    const loc = await prisma.warehouseLocation.findUnique({ where: { id: imp.locationId } });
    if (!loc || !loc.isActive) throw new AppError("Receiving location not found", 400);
    const products = await prisma.warehouseProduct.findMany({ select: { id: true, name: true, sku: true, barcode: true, categoryId: true } });
    const ix = buildIndex(products as any);
    // With shelving switched off, shelf/line columns in the sheet are ignored: stock goes into the location only.
    const useBins = shelvingOn(await getSettings());
    const rows: MatchedStockRow[] = (imp.rows as any[]).map((r) => ({ ...r, ...(useBins ? {} : { shelf: null, line: null }), match: matchProduct(ix, { code: r.code, name: r.name }) }));
    const plan = planStockImport(rows, options, taken, new Date());
    if (plan.problems.length) throw new AppError(plan.problems.join("; "), 400);
    if (!plan.openings.length && !plan.creates.length) throw new AppError("Nothing in this file can be imported with the current choices", 400);
    return {
      summary: `${imp.sourceType === "FIRST_IMPORT" ? "First import" : "Import"} ${imp.number} into ${loc.name}: ${plan.openings.length} stock line(s), ${plan.totals.pieces} pieces, ${plan.creates.length} new draft product(s) — ${imp.reason}`,
      apply: async (actor: Actor) => {
        // Not one big transaction (a thousand rows would exceed the time limit). Every write is idempotent on its
        // natural key, so re-approving after a stop never double-counts. To stay inside the server's time limit
        // the work is done in fast parallel groups with ONE look-up up front, and stops cleanly when the time
        // budget is used: the request goes to "failed — retry" saying how far it got, and the next approval
        // carries on from there (WH_IMPORT_BUDGET_MS, default 8000, raise it if the host allows longer requests).
        const started = Date.now();
        const budget = Number(process.env.WH_IMPORT_BUDGET_MS) || 8000;
        const timeUp = () => Date.now() - started > budget;
        const total = plan.openings.length;
        const stop = (done: number) => new AppError(`Loaded ${done} of ${total} stock lines so far — approve again to continue (nothing is duplicated)`, 500);

        // 1. new draft products. Each one carries "imp:<import>:<row>", so a retry finds what an earlier attempt
        // already made and only creates the rest (SKUs are random per attempt, so they cannot be used for this).
        const refOf = (c: any) => `imp:${imp.id}:${c.rowNo}`;
        const idByRef = new Map<string, string>(
          ((await prisma.warehouseProduct.findMany({ where: { importRef: { in: plan.creates.map(refOf) } }, select: { id: true, importRef: true } })) as any[]).map((x) => [x.importRef, x.id]),
        );
        // (a product left by an older, unstamped attempt is found by the barcode match when the import is planned, so it is reused, not duplicated)
        // One bulk insert per few hundred products (not one round-trip each): a thousand products take seconds, not minutes.
        const toMake = plan.creates.filter((c) => !idByRef.has(refOf(c)));
        for (const group of chunk(toMake, 300)) {
          if (timeUp()) throw new AppError(`Created ${plan.creates.length - toMake.length + toMake.indexOf(group[0])} of ${plan.creates.length} new products so far — approve again to continue (nothing is duplicated)`, 500);
          const rows = group.map((c) => { const id = newObjectId(); idByRef.set(refOf(c), id); return { id, ...newWarehouseProduct(c, refOf(c)) }; });
          await prisma.warehouseProduct.createMany({ data: rows });
        }
        const createdIds = plan.creates.map((c) => idByRef.get(refOf(c))!);

        // 2. shelves (few), resolved before the parallel work so two lines never create the same shelf twice
        const binCache = new Map<string, any>();
        const binFor = async (shelf: string | null, line: string | null) => {
          if (!shelf || !line) return null;
          const k = `${shelf}|${line}`;
          if (!binCache.has(k)) {
            const found = await prisma.warehouseBin.findFirst({ where: { locationId: loc.id, shelf, line } });
            binCache.set(k, found ?? (await prisma.warehouseBin.create({ data: { locationId: loc.id, shelf, line, code: binCode(shelf, line) } })));
          }
          return binCache.get(k);
        };
        for (const k of new Set(plan.openings.map((o) => `${o.shelf ?? ""}|${o.line ?? ""}`))) { const [sh, ln] = k.split("|"); await binFor(sh || null, ln || null); }

        // 3. what is already saved — three look-ups instead of five per line
        const keyOf = (o: any) => `imp:${imp.id}:${o.rowNo}`;
        const keys = plan.openings.map(keyOf);
        const batchByKey = new Map<string, any>(((await prisma.warehouseBatch.findMany({ where: { refKey: { in: keys } } })) as any[]).map((b) => [b.refKey, b]));
        // batches made by the older version of this code carry no key: adopt them instead of duplicating
        const legacyBatches = ((await prisma.warehouseBatch.findMany({ where: { poNumber: imp.number, locationId: loc.id } })) as any[]).filter((b) => !b.refKey);
        const movedKeys = new Set<string>(((await prisma.warehouseMovement.findMany({ where: { idempotencyKey: { in: keys } } })) as any[]).map((m) => m.idempotencyKey));
        const movedBatches = new Set<string>(((await prisma.warehouseMovement.findMany({ where: { refId: imp.id, type: "OPENING_BALANCE" } })) as any[]).map((m) => m.batchId).filter(Boolean));
        const nameOf = new Map(products.map((x: any) => [x.id, x]));
        let done = 0;

        // Work out what is missing, then write it in bulk: batches first, then their ledger movements.
        const newBatches: any[] = []; const todo: { o: any; productId: string; sku: any; bin: any; key: string; batch: any }[] = [];
        for (const o of plan.openings) {
          const productId = o.productId ?? createdIds[o.createIndex!];
          const prod: any = nameOf.get(productId) ?? plan.creates[o.createIndex!];
          const sku = prod?.sku ?? plan.creates[o.createIndex!]?.sku;
          const bin = o.shelf && o.line ? binCache.get(`${o.shelf}|${o.line}`) : null;
          const key = keyOf(o);
          let batch: any = batchByKey.get(key) ?? null;
          if (!batch) {
            batch = legacyBatches.find((r: any) => r.productId === productId && r.batchNo === o.batchNo && (r.binId ?? null) === (bin?.id ?? null)) ?? null;
            if (batch) { legacyBatches.splice(legacyBatches.indexOf(batch), 1); await prisma.warehouseBatch.update({ where: { id: batch.id }, data: { refKey: key } }); batchByKey.set(key, batch); }
          }
          if (!batch) {
            batch = {
              id: newObjectId(), productId, sku, productName: o.name, locationId: loc.id, locationName: loc.name, batchNo: o.batchNo,
              expiryDate: o.expiry ? new Date(o.expiry) : null, qty: o.qty, costNgn: o.cost ?? 0, poNumber: imp.number, refKey: key,
              ...(bin ? { binId: bin.id, shelf: bin.shelf, line: bin.line } : {}),
            };
            newBatches.push(batch);
          }
          todo.push({ o, productId, sku, bin, key, batch });
        }
        for (const group of chunk(newBatches, 300)) {
          if (timeUp()) throw stop(done);
          await prisma.warehouseBatch.createMany({ data: group });
        }
        const newMoves = todo.filter((t) => !movedKeys.has(t.key) && !movedBatches.has(t.batch.id)).map(({ o, productId, sku, bin, key, batch }) => ({
          id: newObjectId(),
          ...movementData({
            type: "OPENING_BALANCE", productId, sku, productName: o.name, batchId: batch.id, batchNo: o.batchNo,
            fromName: `Import ${imp.number}`, toName: loc.name, toBin: bin ? binCode(bin.shelf, bin.line) : undefined,
            qty: o.qty, refType: "IMPORT", refId: imp.id, note: imp.reason ?? undefined,
            toLocationId: loc.id, qtyBefore: 0, qtyAfter: o.qty, idempotencyKey: key,
          } as any, actor),
        }));
        for (const group of chunk(newMoves, 300)) {
          if (timeUp()) throw stop(done);
          await prisma.warehouseMovement.createMany({ data: group });
          done += group.length;
        }
        // APPLIED only when every line has both its batch and its ledger movement (verified from the database, not assumed).
        const savedBatches = (await prisma.warehouseBatch.findMany({ where: { refKey: { in: keys } } })) as any[];
        const byKey = (await prisma.warehouseMovement.findMany({ where: { idempotencyKey: { in: keys } } })) as any[];
        const byBatch = savedBatches.length ? ((await prisma.warehouseMovement.findMany({ where: { batchId: { in: savedBatches.map((b) => b.id) }, type: "OPENING_BALANCE" } })) as any[]) : [];
        const savedMoves = [...byKey, ...byBatch];
        const withMove = savedBatches.filter((b) => savedMoves.some((m) => m.idempotencyKey === `${b.refKey}` || m.batchId === b.id)).length;
        if (savedBatches.length !== keys.length || withMove !== keys.length) throw new AppError(`Import incomplete: ${withMove}/${keys.length} lines fully saved — approve again to finish`, 500);
        await prisma.warehouseImport.update({ where: { id: imp.id }, data: { status: "APPLIED", appliedAt: new Date() } });
      },
    };
  }

  // PRODUCTS sheet
  const [products, cats, brands] = await Promise.all([
    prisma.warehouseProduct.findMany({}),
    prisma.category.findMany({ select: { id: true } }),
    prisma.brand.findMany({ select: { id: true } }),
  ]);
  const ix = buildIndex(products as any);
  const plan = planCatalogImport(imp.rows as unknown as CatalogRow[], ix, new Map(products.map((x: any) => [x.id, x])), {
    selected: options.selected ?? [], mode: options.mode ?? "FILL_BLANKS", usePriceForNew: !!options.usePriceForNew,
    validCategoryIds: new Set(cats.map((c: any) => c.id)), validBrandIds: new Set(brands.map((b: any) => b.id)),
  }, taken);
  if (!plan.creates.length && !plan.updates.length) throw new AppError("Nothing in this file would change a product", 400);
  return {
    summary: `Product sheet ${imp.number}: ${plan.creates.length} new draft product(s), ${plan.updates.length} product(s) updated — ${imp.reason}`,
    apply: async () => {
      for (const group of chunk(plan.creates, 25)) {
        await Promise.all(group.map(async (c: any) => {
          if (await prisma.warehouseProduct.findFirst({ where: { sku: c.sku }, select: { id: true } })) return;
          await prisma.warehouseProduct.create({ data: newWarehouseProduct(c, `imp:${imp.id}:${c.rowNo}`) });
        }));
      }
      for (const group of chunk(plan.updates, 25)) {
        await Promise.all(group.map((u) => prisma.warehouseProduct.update({ where: { id: u.productId }, data: toWarehouseProduct(Object.fromEntries(u.changes.map((c) => [c.field, c.to]))) })));
      }
      await prisma.warehouseImport.update({ where: { id: imp.id }, data: { status: "APPLIED", appliedAt: new Date() } });
    },
  };
}

export { newNumber };
