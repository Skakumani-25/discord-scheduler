import { z } from "zod";
import { category, isoDate, optionalText, rsvpStatus, snowflake, timezone, userStatus } from "./common";

// Request shapes for groups, server groups, events and /api/me. Rules that need the
// database (membership, roles, channels in the guild) stay in the routes.

export const createGroupBody = z.object({
  name: z.string({ error: "must be 1 to 50 characters" }).trim().min(1, "must be 1 to 50 characters").max(50, "must be 1 to 50 characters"),
});

export const joinGroupBody = z.object({
  code: z
    .string({ error: "Enter an invite code" })
    .trim()
    .max(32, "Invalid invite code")
    .transform((v) => v.toUpperCase()),
});

export const guildBody = z.object({ guildId: snowflake });

export const meetingChannelBody = z.object({
  channelId: snowflake,
  label: optionalText(100),
});

export const announcementChannelBody = z.object({
  channelId: z.union([snowflake, z.null()], { error: "must be a Discord id or null" }),
});

export const MAX_DESCRIPTION = 1000;

export const createEventBody = z.object({
  title: z.string({ error: "must be 1 to 100 characters" }).trim().min(1, "must be 1 to 100 characters").max(100, "must be 1 to 100 characters"),
  category,
  startsAt: isoDate,
  endsAt: isoDate,
  description: optionalText(MAX_DESCRIPTION),
  // "" or null: no voice channel
  voiceChannelId: z
    .union([snowflake, z.literal(""), z.null()], { error: "must be a Discord id" })
    .optional()
    .transform((v) => v || null),
});

export const updateEventBody = z.object({
  startsAt: isoDate.optional(),
  endsAt: isoDate.optional(),
});

export const rsvpBody = z.object({ status: rsvpStatus });

export const MAX_REMINDER_MINUTES = 7 * 24 * 60;

export const settingsBody = z.object({
  timezone: timezone.optional(),
  reminderMinutes: z
    .number({ error: `must be a whole number of minutes from 0 to ${MAX_REMINDER_MINUTES}` })
    .int(`must be a whole number of minutes from 0 to ${MAX_REMINDER_MINUTES}`)
    .min(0, `must be a whole number of minutes from 0 to ${MAX_REMINDER_MINUTES}`)
    .max(MAX_REMINDER_MINUTES, `must be a whole number of minutes from 0 to ${MAX_REMINDER_MINUTES}`)
    .optional(),
  showPresence: z.boolean({ error: "must be true or false" }).optional(),
});

// Shape only; services/userStatus.ts checks the note length and expiry rules
export const statusBody = z.object({
  status: userStatus.nullable(),
  note: z.string({ error: "must be text" }).max(500).nullable().optional(),
  expiresAt: z.string({ error: "must be an ISO date" }).max(40).nullable().optional(),
});
