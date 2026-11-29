import { z } from "zod";
import { blockKind, category, isoDate, optionalText, timezone } from "./common";

// Request shapes for /api/availability. Time-range rules (end after start, 24 hour max)
// and overlap checks live in services/availability.ts.

export const MAX_NOTE = 200;
export const MAX_SERIES_WEEKS = 12;
export const MAX_SERIES_SLOTS = 7;

const range = { startsAt: isoDate, endsAt: isoDate };

export const listQuery = z.object({
  from: isoDate.optional(),
  to: isoDate.optional(),
});

export const scopeQuery = z.object({
  scope: z.enum(["one", "future", "series"], { error: "must be one, future or series" }).default("one"),
});

// category is required for AVAILABLE blocks and ignored for BUSY ones (checked in the service)
export const createBody = z.object({
  kind: blockKind.default("AVAILABLE"),
  category: category.optional(),
  ...range,
  note: optionalText(MAX_NOTE),
});

export const bulkBody = z.object({
  kind: blockKind.default("AVAILABLE"),
  category: category.optional(),
  note: optionalText(MAX_NOTE),
  slots: z
    .array(z.object(range), { error: "must be a list of time ranges" })
    .min(1, `must contain 1 to ${MAX_SERIES_SLOTS} time ranges`)
    .max(MAX_SERIES_SLOTS, `must contain 1 to ${MAX_SERIES_SLOTS} time ranges`),
  weeks: z
    .number({ error: `must be a whole number from 1 to ${MAX_SERIES_WEEKS}` })
    .int(`must be a whole number from 1 to ${MAX_SERIES_WEEKS}`)
    .min(1, `must be a whole number from 1 to ${MAX_SERIES_WEEKS}`)
    .max(MAX_SERIES_WEEKS, `must be a whole number from 1 to ${MAX_SERIES_WEEKS}`),
  timezone,
});

export const updateBody = z.object({
  kind: blockKind.optional(),
  category: category.optional(),
  startsAt: isoDate.optional(),
  endsAt: isoDate.optional(),
  note: optionalText(MAX_NOTE),
  timezone: timezone.optional(),
});
