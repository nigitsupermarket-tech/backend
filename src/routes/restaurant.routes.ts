// backend/src/routes/restaurant.routes.ts — mounted at /restaurant
import { Router } from "express";
import multer from "multer";
import { restaurantAccess, needR } from "../middlewares/restaurantAccess";
import * as c from "../controllers/restaurant.controller";
import * as x from "../controllers/restaurantControls.controller";
import { Response, NextFunction } from "express";
import { AppError } from "../utils/appError";
import { RsRequest } from "../middlewares/restaurantAccess";
import { RPolicy } from "../lib/restaurantLogic";

const imageUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024, files: 1 } });
const evidenceUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 6 * 1024 * 1024, files: 1 } });
const anyOf = (...keys: (keyof RPolicy)[]) => (req: RsRequest, _res: Response, next: NextFunction) => (keys.some((k) => req.rs?.policy[k]) ? next() : next(new AppError("You do not have permission to do that", 403)));
const r = Router();

// public: the menu page everyone sees
r.get("/public/menu", c.publicMenu);
// the customer QR code on a table: no sign-in, the secret in the code is the key
r.get("/public/table/:token", c.guestTable);
r.post("/public/table/:token/orders", c.guestOrder);

// everything below needs a restaurant sign-in
r.use(restaurantAccess);
r.get("/me", c.me);
r.get("/settings", c.getSettings);
r.put("/settings", needR("canManageSettings"), c.putSettings);
r.post("/images", needR("canEditMenu"), imageUpload.single("file"), c.uploadImage);
r.post("/stock/image", needR("canEditStock"), imageUpload.single("file"), c.uploadImage); // a photo for a stock item (before /stock/:id)

// floor
r.get("/tables", c.listTables);
r.post("/tables", needR("canEditTables"), c.createTable);
r.put("/tables/:id", needR("canEditTables"), c.updateTable);
r.delete("/tables/:id", needR("canEditTables"), c.deleteTable);
r.post("/tables/:id/qr", needR("canEditTables"), c.rotateTableQr); // new customer QR secret: old printed codes stop working
r.get("/board", needR("canFloor"), c.board);

// menu (the floor needs to read it to take orders; the dashboard to manage it)
r.get("/categories", c.listCategories);
r.post("/categories", needR("canEditMenu"), c.createCategory);
r.put("/categories/:id", needR("canEditMenu"), c.updateCategory);
r.delete("/categories/:id", needR("canEditMenu"), c.deleteCategory);
r.get("/items", c.listItems);
r.post("/items", needR("canEditMenu"), c.createItem);
r.put("/items/:id", needR("canEditMenu"), c.updateItem);
r.delete("/items/:id", needR("canEditMenu"), c.deleteItem);
r.get("/suggestions", needR("canEditMenu"), c.suggestions);

// orders
r.get("/orders", needR("canViewOrders"), c.listOrders);
r.get("/orders/feed", needR("canKitchen"), c.feed);
r.post("/orders", needR("canTakeOrders"), c.createOrder);
r.post("/orders/:id/print-claim", needR("canKitchen"), c.printClaim); // a station screen asks to print a new ticket: one screen gets "yes", once
r.post("/orders/:id/print", anyOf("canKitchen", "canTakeOrders"), c.printNow); // the Print button in the tablet / desktop app: first press prints, later presses are reprints
r.post("/orders/:id/reprint", anyOf("canKitchen", "canTakeOrders"), c.reprint); // print the slip again (counted and logged)
r.patch("/orders/:id/status", x.setStatus); // the rule inside decides: kitchen/manager/admin any step, waiter READY → SERVED

// restaurant stock: the restaurant's OWN quantities, changed only through audited movements
r.get("/stock", needR("canViewStock"), x.listStock);
r.post("/stock", needR("canEditStock"), x.createStock);
r.get("/stock/movements", needR("canViewStock"), x.movements);
r.get("/stock/legacy-log", needR("canViewStock"), x.legacyLog);
r.get("/stock/reports", needR("canViewStock"), x.stockReports);
r.get("/stock/adjustment-requests", needR("canViewStock"), x.listAdjustments);
r.post("/stock/adjustment-requests", needR("canRequestAdjustment"), x.requestAdjustment);
r.post("/stock/adjustment-requests/:id/approve", needR("canApproveAdjustment"), x.approveAdjustment);
r.post("/stock/adjustment-requests/:id/reject", needR("canApproveAdjustment"), x.rejectAdjustment);
r.post("/stock/adjustment-requests/:id/cancel", needR("canRequestAdjustment"), x.cancelAdjustment);
r.post("/stock/movements/:id/reverse", needR("canApproveAdjustment"), x.reverse);
r.put("/stock/:id", needR("canEditStock"), x.updateStock);
r.delete("/stock/:id", needR("canEditStock"), x.deleteStock);
r.get("/stock/:id/audit", needR("canViewStock"), x.audit);
r.post("/stock/:id/usage", needR("canRecordUsage"), x.recordUsage);
r.post("/stock/:id/wastage", needR("canRecordWastage"), x.recordWastage);
r.post("/stock/:id/return", needR("canRecordWastage"), x.recordReturn);
r.post("/stock/:id/adjust", needR("canAdjustStock"), x.ownerAdjust); // the owner's own correction; everyone else asks
r.post("/evidence", anyOf("canReceive", "canRecordWastage", "canRequestAdjustment"), evidenceUpload.single("file"), x.uploadEvidence);

// transfers from the warehouse: confirm what physically arrived
r.get("/transfers", anyOf("canReceive", "canViewStock"), x.listTransfers);
r.get("/transfers/discrepancies", anyOf("canReceive", "canViewStock"), x.discrepancies);
r.post("/transfers/discrepancies/:id/resolve", needR("canResolveDiscrepancy"), x.resolveDisc);
r.get("/transfers/:id", anyOf("canReceive", "canViewStock"), x.getTransfer);
r.post("/transfers/:id/receive", needR("canReceive"), x.receive);

// recipes and how each dish uses stock
r.get("/recipes", needR("canViewStock"), x.listRecipes);
r.get("/recipes/:itemId/versions", needR("canViewStock"), x.recipeVersions);
r.post("/recipes/:itemId", needR("canManageRecipes"), x.saveRecipe);
r.put("/items/:id/tracking", needR("canManageRecipes"), x.setTracking);
r.get("/orders/:id/consumption", needR("canViewStock"), x.orderConsumption);

// stocktakes
r.get("/stocktakes", anyOf("canStocktake", "canViewStocktake", "canCount"), x.listStocktakes);
r.get("/stocktakes/counters", needR("canStocktake"), x.counters);
r.post("/stocktakes", needR("canStocktake"), x.startStocktake);
r.get("/stocktakes/:id", anyOf("canStocktake", "canViewStocktake", "canCount"), x.getStocktake);
r.post("/stocktakes/:id/count", needR("canCount"), x.countItem);
r.post("/stocktakes/:id/explain", needR("canCount"), x.explainLine);
r.post("/stocktakes/:id/submit", needR("canCount"), x.submitStocktake);
r.post("/stocktakes/:id/approve", needR("canStocktake"), x.approveStocktake); // material differences: the owner, enforced inside
r.post("/stocktakes/:id/cancel", needR("canStocktake"), x.cancelStocktake);

// order controls
r.get("/orders/:id/events", needR("canViewOrders"), x.orderEvents);
r.post("/orders/:id/discount", needR("canDiscount"), x.discount);
r.post("/orders/:id/refund", needR("canRequestRefund"), x.refund);
r.post("/orders/:id/cancel-review", needR("canReviewCancellations"), x.cancelReview);
r.get("/refunds", anyOf("canRequestRefund", "canApproveRefund"), x.listRefunds);
r.post("/refunds/:id/approve", needR("canApproveRefund"), x.approveRefund);
r.post("/refunds/:id/reject", needR("canApproveRefund"), x.rejectRefund);

r.get("/notifications", x.notifications); // the bell: each role sees only what is for it
r.get("/dashboard", x.dashboard); // every role gets its own cut of the numbers; the server decides what is in it
r.get("/outlets", needR("canManageSettings"), x.outlets);

r.get("/reports", needR("canViewReports"), c.reports);

// staff: admin only
r.get("/staff", needR("canManageStaff"), c.listStaff);
r.post("/staff", needR("canManageStaff"), c.createStaff);
r.put("/staff/:id", needR("canManageStaff"), c.updateStaff);
r.delete("/staff/:id", needR("canManageStaff"), c.removeStaff);

export default r;
