// backend/src/routes/productRequest.routes.ts
import { Router } from "express";
import {
  createProductRequest,
  listProductRequests,
  getPendingRequestCount,
  updateProductRequest,
} from "../controllers/productRequest.controller";
import { protect, optionalAuth, staffOrAdmin } from "../middlewares/auth.middleware";

const router = Router();

// Public: shoppers (guests included) ask for a product. Login is optional.
router.post("/", optionalAuth, createProductRequest);

// Staff side — ADMIN, MANAGER, STAFF, SALES. ACCOUNTANT and customers are
// rejected (staffOrAdmin).
router.get("/pending-count", protect, staffOrAdmin, getPendingRequestCount);
router.get("/", protect, staffOrAdmin, listProductRequests);
router.patch("/:id", protect, staffOrAdmin, updateProductRequest);

export default router;
