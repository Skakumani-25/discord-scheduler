import { Router } from "express";
import { prisma } from "../db";
import { parse } from "../middleware/validate";
import { settingsBody, statusBody } from "../schemas/groups";
import { publicUserSelect } from "../services/session";
import { recomputeUserReminders } from "../services/reminderSync";
import { parseStatusInput, withEffectiveStatus } from "../services/userStatus";

const router = Router();

// Update my timezone and/or reminder lead time
router.put("/settings", async (req, res) => {
  const userId = res.locals.userId;
  const { timezone, reminderMinutes, showPresence } = parse(settingsBody, req.body);
  if (timezone === undefined && reminderMinutes === undefined && showPresence === undefined) {
    res.status(400).json({ error: "Nothing to update" });
    return;
  }

  const before = await prisma.user.findUnique({
    where: { id: userId },
    select: { reminderMinutes: true },
  });
  if (!before) {
    res.status(401).json({ error: "User not found" });
    return;
  }
  const user = await prisma.user.update({
    where: { id: userId },
    data: {
      ...(timezone !== undefined && { timezone }),
      ...(reminderMinutes !== undefined && { reminderMinutes }),
      ...(showPresence !== undefined && { showPresence }),
    },
    select: publicUserSelect,
  });
  if (reminderMinutes !== undefined && reminderMinutes !== before.reminderMinutes) {
    await recomputeUserReminders(userId);
  }
  res.json(withEffectiveStatus(user));
});

// Set my status { status, note?, expiresAt? }, or clear it with { status: null }
router.put("/status", async (req, res) => {
  const parsed = parseStatusInput(parse(statusBody, req.body));
  if ("error" in parsed) {
    res.status(400).json({ error: parsed.error });
    return;
  }
  const user = await prisma.user.update({
    where: { id: res.locals.userId },
    data: parsed.data,
    select: publicUserSelect,
  });
  res.json(withEffectiveStatus(user));
});

export default router;
