// backend/src/routes/approvalLink.routes.ts — PUBLIC (token is the credential)
import { Router } from "express";
import { getApprovalLink, decideApprovalLink } from "../controllers/approvalLink.controller";

const router = Router();
router.get("/:token", getApprovalLink);
router.post("/:token/decision", decideApprovalLink);
export default router;
