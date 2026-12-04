import { Router } from "express";
import { protect, restrictTo } from "../middlewares/auth.middleware";
import * as c from "../controllers/emailSettings.controller";
const r = Router();
r.use(protect, restrictTo("ADMIN"));
r.get("/", c.getEmail);
r.put("/", c.putEmail);
r.post("/test", c.testEmail);
export default r;
