import { Router } from "express";
import { prisma } from "../db";
import {
  AvailabilityError,
  MAX_SERIES_SLOTS,
  buildWeeklySeries,
  checkRange,
  createBlocks,
  deleteBlocks,
  parseCategory,
  parseDate,
  parseKind,
  parseNote,
  parseScope,
  parseTimezone,
  parseWeeks,
  updateBlocks,
  type BlockChanges,
} from "../services/availability";

// Validation and overlap failures throw AvailabilityError, which the global error
// handler turns into a 4xx JSON response with its message.
const router = Router();

function parseOptionalDate(value: unknown): Date | null | "invalid" {
  if (value === undefined) return null;
  if (typeof value !== "string") return "invalid";
  const date = new Date(value);
  return isNaN(date.getTime()) ? "invalid" : date;
}

// List my blocks (optionally within a date range)
router.get("/", async (req, res) => {
  const from = parseOptionalDate(req.query.from);
  const to = parseOptionalDate(req.query.to);
  if (from === "invalid" || to === "invalid") {
    res.status(400).json({ error: "from and to must be ISO dates" });
    return;
  }
  const blocks = await prisma.availabilityBlock.findMany({
    where: {
      userId: res.locals.userId,
      ...(from && { endsAt: { gte: from } }),
      ...(to && { startsAt: { lte: to } }),
    },
    orderBy: { startsAt: "asc" },
  });
  res.json(blocks);
});

// Create a block: { kind?: AVAILABLE | BUSY, category (ignored for BUSY), startsAt, endsAt, note? }
router.post("/", async (req, res) => {
  const { kind: rawKind, category, startsAt, endsAt, note } = req.body ?? {};
  const kind = parseKind(rawKind);
  const block = {
    kind,
    category: parseCategory(kind, category),
    startsAt: parseDate(startsAt, "startsAt"),
    endsAt: parseDate(endsAt, "endsAt"),
    note: parseNote(note) ?? null,
  };
  checkRange(block.startsAt, block.endsAt);
  const [created] = await createBlocks(res.locals.userId, [block]);
  res.status(201).json(created);
});

// Create a weekly repeating series in one transaction
// { kind?, category, note?, slots: [{ startsAt, endsAt }] (1-7), weeks: 1-12, timezone }
// Each slot repeats at the same local time in `timezone` (an IANA name). With weeks > 1
// all the blocks share one new seriesId.
router.post("/bulk", async (req, res) => {
  const { kind: rawKind, category, note, slots, weeks, timezone } = req.body ?? {};
  const kind = parseKind(rawKind);
  const base = { kind, category: parseCategory(kind, category), note: parseNote(note) ?? null };
  const count = parseWeeks(weeks);
  const tz = parseTimezone(timezone);
  if (!Array.isArray(slots) || slots.length < 1 || slots.length > MAX_SERIES_SLOTS) {
    throw new AvailabilityError(`slots must contain 1 to ${MAX_SERIES_SLOTS} time ranges`);
  }
  const parsed = slots.map((slot) => {
    const range = { startsAt: parseDate(slot?.startsAt, "startsAt"), endsAt: parseDate(slot?.endsAt, "endsAt") };
    checkRange(range.startsAt, range.endsAt);
    return range;
  });
  const blocks = await createBlocks(res.locals.userId, buildWeeklySeries(base, parsed, count, tz));
  res.status(201).json(blocks);
});

// Edit a block: any of { startsAt, endsAt, note, kind, category, timezone? }, ?scope=one|future|series
// For future/series the time change is applied to each block as the same local-time
// shift in `timezone` (default: my saved timezone). Returns the updated blocks.
router.put("/:id", async (req, res) => {
  const scope = parseScope(req.query.scope);
  const { startsAt, endsAt, note, kind, category, timezone } = req.body ?? {};
  const changes: BlockChanges = {
    ...(kind !== undefined && { kind: parseKind(kind) }),
    ...(category !== undefined && { category }),
    ...(startsAt !== undefined && { startsAt: parseDate(startsAt, "startsAt") }),
    ...(endsAt !== undefined && { endsAt: parseDate(endsAt, "endsAt") }),
    ...(note !== undefined && { note: parseNote(note) }),
  };
  if (Object.keys(changes).length === 0) {
    throw new AvailabilityError("Nothing to update");
  }
  const tz = timezone === undefined ? undefined : parseTimezone(timezone);
  const blocks = await updateBlocks(res.locals.userId, req.params.id, changes, scope, tz);
  if (!blocks) {
    res.status(404).json({ error: "Not found" });
    return;
  }
  res.json(blocks);
});

// Delete one of my blocks, ?scope=one|future|series. Returns { deleted: count }.
router.delete("/:id", async (req, res) => {
  const scope = parseScope(req.query.scope);
  const deleted = await deleteBlocks(res.locals.userId, req.params.id, scope);
  if (deleted === null) {
    res.status(404).json({ error: "Not found" });
    return;
  }
  res.json({ deleted });
});

export default router;
