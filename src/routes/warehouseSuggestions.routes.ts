// backend/src/routes/warehouseSuggestions.routes.ts
// Read-only: lets the store's (and later the restaurant app's) "Add product" form pick a warehouse catalogue item to
// pre-fill from. Staff of the store/POS only; it never exposes stock, costs or prices.
import { Router } from "express";
import { protect, staffOrAdmin } from "../middlewares/auth.middleware";
import { catalogSuggestions } from "../controllers/warehouseExtras.controller";

const r = Router();
r.get("/", protect, staffOrAdmin, catalogSuggestions);
export default r;
