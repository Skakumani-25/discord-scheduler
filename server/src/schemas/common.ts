import { z } from "zod";
import { BlockKind, Category, RsvpStatus, UserStatus } from "@prisma/client";
import { isValidTimeZone } from "../services/timezone";

// Building blocks for request schemas. Every string has a length cap.

export const isoDate = z
  .string({ error: "must be an ISO date" })
  .max(40, "must be an ISO date")
  .refine((v) => !isNaN(Date.parse(v)), "must be an ISO date")
  .transform((v) => new Date(v));

export const timezone = z
  .string({ error: "must be an IANA timezone like America/New_York" })
  .max(64)
  .refine(isValidTimeZone, "must be an IANA timezone like America/New_York");

export const snowflake = z.string({ error: "must be a Discord id" }).regex(/^\d{17,20}$/, "must be a Discord id");

export const category = z.enum(Category, { error: "must be one of GAMING, STUDYING, TALKING, MOVIE, OTHER" });
export const blockKind = z.enum(BlockKind, { error: "must be AVAILABLE or BUSY" });
export const rsvpStatus = z.enum(RsvpStatus, { error: "must be GOING, MAYBE or NOT_GOING" });
export const userStatus = z.enum(UserStatus, { error: "must be AVAILABLE, BUSY, AWAY or DND" });

// Optional free text: trimmed, empty becomes null, undefined means "not given"
export const optionalText = (max: number) =>
  z
    .string({ error: `must be text of at most ${max} characters` })
    .max(max, `must be at most ${max} characters`)
    .nullable()
    .optional()
    .transform((v) => (v === undefined ? undefined : v?.trim() || null));

// Query strings: a single value (repeated keys arrive as arrays and are rejected)
export const queryString = (max = 200) => z.string({ error: "must be given once" }).max(max);
