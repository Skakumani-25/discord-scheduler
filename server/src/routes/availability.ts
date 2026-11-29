import { Router } from "express";
import { prisma } from "../db";
import { parse, validIdParam } from "../middleware/validate";
import { bulkBody, createBody, listQuery, scopeQuery, updateBody } from "../schemas/availability";
import {
  AvailabilityError,
  buildWeeklySeries,
  categoryFor,
  checkRange,
  createBlocks,
  deleteBlocks,
  updateBlocks,
  type BlockChanges,
} from "../services/availability";

// Input is checked by the zod schemas in schemas/availability.ts; time-range and overlap
// failures throw AvailabilityError. Both become 4xx JSON via the global error handler.
const router = Router();
router.param("id", validIdParam);

// List my blocks (optionally within a date range)
router.get("/", async (req, res) => {
  const { from, to } = parse(listQuery, req.query);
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
  const body = parse(createBody, req.body);
  const block = {
    kind: body.kind,
    category: categoryFor(body.kind, body.category),
    startsAt: body.startsAt,
    endsAt: body.endsAt,
    note: body.note ?? null,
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
  const body = parse(bulkBody, req.body);
  const base = { kind: body.kind, category: categoryFor(body.kind, body.category), note: body.note ?? null };
  for (const slot of body.slots) checkRange(slot.startsAt, slot.endsAt);
  const blocks = await createBlocks(res.locals.userId, buildWeeklySeries(base, body.slots, body.weeks, body.timezone));
  res.status(201).json(blocks);
});

// Edit a block: any of { startsAt, endsAt, note, kind, category, timezone? }, ?scope=one|future|series
// For future/series the time change is applied to each block as the same local-time
// shift in `timezone` (default: my saved timezone). Returns the updated blocks.
router.put("/:id", async (req, res) => {
  const { scope } = parse(scopeQuery, req.query);
  const { timezone, ...fields } = parse(updateBody, req.body);
  const changes: BlockChanges = Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined));
  if (Object.keys(changes).length === 0) {
    throw new AvailabilityError("Nothing to update");
  }
  const blocks = await updateBlocks(res.locals.userId, req.params.id, changes, scope, timezone);
  if (!blocks) {
    res.status(404).json({ error: "Not found" });
    return;
  }
  res.json(blocks);
});

// Delete one of my blocks, ?scope=one|future|series. Returns { deleted: count }.
router.delete("/:id", async (req, res) => {
  const { scope } = parse(scopeQuery, req.query);
  const deleted = await deleteBlocks(res.locals.userId, req.params.id, scope);
  if (deleted === null) {
    res.status(404).json({ error: "Not found" });
    return;
  }
  res.json({ deleted });
});

export default router;
