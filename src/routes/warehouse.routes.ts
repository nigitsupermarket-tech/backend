// backend/src/routes/warehouse.routes.ts
// Mounted BEFORE contactRoutes in app.ts (see comment there).
import { Router } from "express";
import { warehouseAccess, need } from "../middlewares/warehouseAccess";
import multer from "multer";
import * as c from "../controllers/warehouse.controller";
import * as x from "../controllers/warehouseExtras.controller";
import * as k from "../controllers/warehouseRecords.controller";
import * as q from "../controllers/warehouseControls.controller";
import * as t from "../controllers/warehouseTransfers.controller";
import { auditTrail } from "../services/warehouseActivity.service";

const sheetUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 15 * 1024 * 1024, files: 1 } });
const imageUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024, files: 1 } });

const r = Router();
r.use(warehouseAccess);
r.use(auditTrail);

r.get("/me", c.me);
r.get("/dashboard", c.dashboard);
r.get("/last-page", x.getLastPage);
r.put("/last-page", x.putLastPage);

// settings: everyone reads (needed for required-upload hints); admin writes
r.get("/settings", c.getSettings);
r.put("/settings", need("canEditMasterData"), c.updateSettings);

// exchange rates — admin + accountant
r.get("/rates", c.listRates);
r.get("/rates/current", c.getCurrentRate);
r.post("/rates", need("canManageRates"), c.createRate);
r.post("/rates/refresh", need("canManageRates"), c.refreshRate);
r.patch("/rates/:id/default", need("canManageRates"), c.makeRateDefault);
// Deleting a rate is now a snapshot delete: POST /records/delete { kind: "rate", id }
r.delete("/rates/:id", need("canManageRates"), (req, _res, next) => { req.body = { kind: "rate", id: req.params.id }; next(); }, k.requestDelete);

// master data
for (const [path, k] of [["units", c.units], ["locations", c.locations], ["surcharge-rules", c.surchargeRules]] as const) {
  r.get(`/${path}`, k.list);
  r.post(`/${path}`, need("canEditMasterData"), k.create);
  r.put(`/${path}/:id`, need("canEditMasterData"), k.update);
  r.delete(`/${path}/:id`, need("canEditMasterData"), k.remove);
}
// Suppliers and routes can be created by anyone who writes purchase orders (also inline on the PO page);
// removing them is an admin job.
r.get("/suppliers", c.suppliers.list);
r.post("/suppliers", need("canEditPOs"), x.checkSupplier, c.suppliers.create);
r.put("/suppliers/:id", need("canEditPOs"), x.checkSupplier, c.suppliers.update);
r.delete("/suppliers/:id", need("canEditMasterData"), c.suppliers.remove);
r.get("/routes", x.routes.list);
r.post("/routes", need("canEditPOs"), x.checkRoute, x.routes.create);
r.put("/routes/:id", need("canEditPOs"), x.checkRoute, x.routes.update);
r.delete("/routes/:id", need("canEditMasterData"), x.routes.remove);
// customers / outlets that invoices go to
r.get("/outlets", x.outlets.list);
r.post("/outlets", need("canManageOutlets"), x.checkOutlet, x.outlets.create);
r.put("/outlets/:id", need("canManageOutlets"), x.checkOutlet, x.outlets.update);
r.delete("/outlets/:id", need("canManageOutlets"), x.outlets.remove);
// shelves and lines
r.get("/bins", x.listBins);
r.post("/bins", need("canEditMasterData"), x.createBins);
r.put("/bins/:id", need("canEditMasterData"), x.updateBin);
r.delete("/bins/:id", need("canEditMasterData"), (req, _res, next) => { req.body = { kind: "bin", id: req.params.id }; next(); }, k.requestDelete);

// uploads (R2)
r.get("/uploads", c.listUploads);
r.post("/uploads/presign", need("canMoveStock"), c.presign);
r.post("/uploads/:id/confirm", need("canMoveStock"), c.confirmUpload);
r.get("/uploads/:id/url", c.uploadUrl);

r.get("/products", c.searchProducts);

// product catalogue — same products as the store; details only, never price or stock
r.get("/catalog/lookups", x.catalogLookups);
r.get("/catalog/products", x.catalogList);
r.post("/catalog/products", need("canEditProducts"), x.catalogCreate);
r.post("/catalog/images", need("canEditProducts"), imageUpload.single("file"), x.catalogImage);
r.get("/catalog/products/:id", x.catalogGet);
r.put("/catalog/products/:id", need("canEditProducts"), x.catalogUpdate);

// pricing — admin sets the rules and approves the sync; accountant can read
r.get("/pricing/rules", need("canViewPricing"), x.listRulesWithMethods);
r.post("/pricing/rules", need("canManagePricing"), x.checkRule, x.pricingRules.create);
r.put("/pricing/rules/:id", need("canManagePricing"), x.checkRule, x.pricingRules.update);
r.delete("/pricing/rules/:id", need("canManagePricing"), x.pricingRules.remove);
r.get("/pricing/proposals", need("canViewPricing"), x.listProposals);
r.get("/pricing/proposals/:id", need("canViewPricing"), x.getProposal);
r.post("/pricing/proposals/:id/submit", need("canManagePricing"), x.submitProposal);
r.post("/pricing/proposals/:id/cancel", need("canManagePricing"), x.cancelProposal);

// spreadsheet import / export
r.get("/imports", need("canImport"), x.listImports);
r.post("/imports/preview", need("canImport"), sheetUpload.single("file"), x.previewImport);
r.get("/imports/template/:kind", need("canImport"), x.importTemplate);
r.get("/imports/:id", need("canImport"), x.getImport);
r.put("/imports/:id", need("canImport"), x.updateImport);
r.post("/imports/:id/submit", need("canImport"), x.submitImport);
r.delete("/imports/:id", need("canImport"), x.deleteImport);
r.get("/export/products", x.exportProducts);
r.get("/export/stock", x.exportStock);
r.get("/export/movements", x.exportMovements);

// "request more stock" asks that customers made on the storefront
r.get("/customer-requests", x.customerRequests);

// purchase orders
r.get("/purchase-orders", c.listPOs);
r.post("/purchase-orders/landed-preview", need("canSeeCosts"), c.previewLanded);
r.post("/purchase-orders", need("canEditPOs"), c.createPO);
r.get("/purchase-orders/:id", c.getPO);
r.put("/purchase-orders/:id", need("canEditPOs"), c.updatePO);
r.post("/purchase-orders/:id/submit", need("canEditPOs"), c.submitPO);
r.post("/purchase-orders/:id/receive", need("canMoveStock"), q.receivePO);
r.post("/purchase-orders/:id/cancel", need("canEditPOs"), q.cancelPO);
r.get("/purchase-orders/:id/outstanding", q.poOutstanding);

// delivery notes (GRN): one per physical delivery
r.get("/grns", q.listGrns);
r.get("/grns/:id", q.getGrn);
r.post("/grns/:id/verify", need("canVerify"), q.verifyGrn);
r.post("/grns/:id/cancel", need("canMoveStock"), q.cancelGrn);

// reversal of a ledger movement (manager asks, owner authorizes)
r.post("/movements/:id/reverse", need("canVerify"), q.reverseMovement);

// stocktake & reconciliation
r.get("/stocktakes", q.listStocktakes);
r.post("/stocktakes", need("canStocktake"), q.createStocktake);
r.get("/stocktakes/:id", q.getStocktake);
r.put("/stocktakes/:id/lines/:lineId", q.countLine);
r.post("/stocktakes/:id/unexpected", q.addUnexpected);
r.post("/stocktakes/:id/submit", q.submitStocktake);
r.put("/stocktakes/:id/lines/:lineId/review", need("canStocktake"), q.explainLine);
r.post("/stocktakes/:id/request-approval", need("canStocktake"), q.requestStocktakeApproval);
r.post("/stocktakes/:id/cancel", need("canStocktake"), q.cancelStocktake);
r.get("/stocktakes/:id/export", need("canStocktake"), q.exportStocktake);

// who may work in which location
r.get("/access/users", need("canStocktake"), q.accessUsers);
r.put("/access/users/:id", need("canEditMasterData"), q.setUserLocations);

// owner control reports
r.get("/control/dashboard", need("canViewReports"), q.controlDashboard);
r.get("/control/alerts", need("canViewReports"), q.alerts);
r.get("/control/employees", need("canViewReports"), q.employees);
r.get("/control/loss", need("canViewReports"), q.lossReport);
r.get("/control/reconciliation", need("canViewReports"), q.reconciliation);
r.post("/purchase-orders/:id/pricing-preview", need("canViewPricing"), x.pricingPreview);
r.post("/purchase-orders/:id/price-proposals", need("canManagePricing"), x.createProposal);

// stock
r.get("/stock", c.stockSummary);
r.get("/batches", c.listBatches);
r.get("/batches/expiring", c.expiring);
r.get("/movements", c.listMovements);
r.post("/transfers", need("canMoveStock"), c.transfer);
r.post("/relocations", need("canMoveStock"), c.relocate);
r.post("/adjustments", need("canMoveStock"), c.adjust);

// warehouse → store invoices
r.get("/invoices", c.listInvoices);
r.post("/invoices", need("canMoveStock"), c.createInvoice);
r.get("/invoices/:id", c.getInvoice);
r.put("/invoices/:id", need("canMoveStock"), c.updateInvoice);
r.post("/invoices/:id/submit", need("canMoveStock"), c.submitInvoice);
r.post("/invoices/:id/cancel", need("canMoveStock"), c.cancelInvoice);
// restaurant transfers: the warehouse records that the goods physically left; the restaurant counts them in (see restaurant routes)
r.post("/invoices/:id/dispatch", need("canMoveStock"), t.dispatch);
r.get("/transfers", t.listTransfers);
r.get("/transfers/outstanding", t.outstanding);
r.get("/transfers/discrepancies", t.discrepancies);
r.post("/transfers/discrepancies/:id/resolve", need("canApprove"), t.resolve);
r.get("/transfers/:id", t.getTransfer);

// delete with snapshot, deleted records, restore
r.post("/records/delete", k.requestDelete);
r.get("/records/deleted", need("canDeleteRecords"), k.deletedRecords);
r.post("/records/restore/:id", need("canDeleteRecords"), k.restoreRecord);

// activity log and reports
r.get("/activity", need("canViewActivity"), k.activity);
r.get("/reports", need("canViewReports"), k.reportList);
r.get("/reports/:type/file", need("canViewReports"), k.reportFile);
r.get("/reports/:type", need("canViewReports"), k.report);

// approvals
r.get("/approvals", c.listApprovals);
r.get("/approvals/pending-count", c.pendingCount);
r.post("/approvals/:id/approve", c.canDecide, c.approve);
r.post("/approvals/:id/reject", c.canDecide, c.reject);

export default r;
