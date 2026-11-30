import { Router } from "express";
import Settings from "../models/Settings.js";

const router = Router();

router.get("/", async (_req, res, next) => {
  try {
    let settings = await Settings.findOne({ key: "global" }).select("general").lean();

    res.status(200).json({ ...settings.general });
  } catch (error) {
    next(e);
  }
});

export default router;
