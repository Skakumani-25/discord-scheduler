import { randomUUID } from "node:crypto";
import { BlockKind, Category, Prisma, type AvailabilityBlock } from "@prisma/client";
import { prisma } from "../db";
import { isValidTimeZone } from "./timezone";
import { addWeeksInZone, shiftWallInZone, wallDiffInZone } from "./zonedTime";

export const MAX_NOTE = 200;
export const MAX_BLOCK_MS = 24 * 60 * 60 * 1000;
export const MAX_SERIES_WEEKS = 12;
export const MAX_SERIES_SLOTS = 7;

// "one": just this block; "future": this and later blocks in its series; "series": all of it
export type Scope = "one" | "future" | "series";
const SCOPES: Scope[] = ["one", "future", "series"];

/**
 * A client error with a message that's safe to show. The global error handler
 * turns it into `{ error: message }` with this status.
 */
export class AvailabilityError extends Error {
  status: number;
  expose = true;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

type Tx = Prisma.TransactionClient;

export type BlockInput = {
  kind: BlockKind;
  category: Category;
  startsAt: Date;
  endsAt: Date;
  note: string | null;
};

// ---- Validation --------------------------------------------------------------

export function parseKind(value: unknown): BlockKind {
  if (value === undefined) return BlockKind.AVAILABLE;
  if (!Object.values(BlockKind).includes(value as BlockKind)) {
    throw new AvailabilityError("kind must be AVAILABLE or BUSY");
  }
  return value as BlockKind;
}

// BUSY blocks have no category; OTHER is stored only to keep the column non-null
export function parseCategory(kind: BlockKind, value: unknown): Category {
  if (kind === BlockKind.BUSY) return Category.OTHER;
  if (!Object.values(Category).includes(value as Category)) throw new AvailabilityError("Invalid category");
  return value as Category;
}

// undefined when not given (so an edit can leave the note alone)
export function parseNote(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== "string" || value.length > MAX_NOTE) {
    throw new AvailabilityError(`Note must be text of at most ${MAX_NOTE} characters`);
  }
  return value.trim() || null;
}

export function parseDate(value: unknown, name: string): Date {
  const date = typeof value === "string" ? new Date(value) : new Date(NaN);
  if (isNaN(date.getTime())) throw new AvailabilityError(`${name} must be an ISO date`);
  return date;
}

export function checkRange(start: Date, end: Date) {
  if (end <= start) throw new AvailabilityError("End time must be after start time");
  if (end.getTime() - start.getTime() > MAX_BLOCK_MS) {
    throw new AvailabilityError("A block can be at most 24 hours long");
  }
}

export function parseScope(value: unknown): Scope {
  if (value === undefined) return "one";
  if (!SCOPES.includes(value as Scope)) throw new AvailabilityError("scope must be one, future or series");
  return value as Scope;
}

export function parseTimezone(value: unknown): string {
  if (!isValidTimeZone(value)) throw new AvailabilityError("timezone must be an IANA name like America/New_York");
  return value;
}

export function parseWeeks(value: unknown): number {
  if (!Number.isInteger(value) || (value as number) < 1 || (value as number) > MAX_SERIES_WEEKS) {
    throw new AvailabilityError(`weeks must be a whole number from 1 to ${MAX_SERIES_WEEKS}`);
  }
  return value as number;
}

// ---- Overlap rules -----------------------------------------------------------
// A user's blocks of the same kind may not overlap (touching end-to-start is fine).
// AVAILABLE and BUSY may overlap; busy wins when finding shared free time.

const KIND_LABEL: Record<BlockKind, string> = { AVAILABLE: "free", BUSY: "busy" };

function overlapError(kind: BlockKind) {
  return new AvailabilityError(
    `That time overlaps one of your other ${KIND_LABEL[kind]} blocks. Change or delete that block first.`,
    409
  );
}

// Within the request itself (e.g. two slots, or a series edit that moves blocks into each other)
function assertNoSelfOverlap(blocks: Pick<BlockInput, "kind" | "startsAt" | "endsAt">[]) {
  for (const kind of Object.values(BlockKind)) {
    const sorted = blocks.filter((b) => b.kind === kind).sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime());
    let latestEnd = -Infinity;
    for (const b of sorted) {
      if (b.startsAt.getTime() < latestEnd) throw overlapError(kind);
      latestEnd = Math.max(latestEnd, b.endsAt.getTime());
    }
  }
}

// Against the user's saved blocks, ignoring `excludeIds` (the blocks being edited)
async function assertNoStoredOverlap(
  tx: Tx,
  userId: string,
  blocks: Pick<BlockInput, "kind" | "startsAt" | "endsAt">[],
  excludeIds: string[] = []
) {
  const clash = await tx.availabilityBlock.findFirst({
    where: {
      userId,
      ...(excludeIds.length > 0 && { id: { notIn: excludeIds } }),
      OR: blocks.map((b) => ({ kind: b.kind, startsAt: { lt: b.endsAt }, endsAt: { gt: b.startsAt } })),
    },
    select: { kind: true },
  });
  if (clash) throw overlapError(clash.kind);
}

// Serializes one user's writes so two concurrent requests can't both pass the overlap check
async function lockUser(tx: Tx, userId: string) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${userId}))`;
}

// ---- Writes ------------------------------------------------------------------

type NewBlock = BlockInput & { seriesId?: string | null; seriesIndex?: number | null };

export async function createBlocks(userId: string, blocks: NewBlock[]): Promise<AvailabilityBlock[]> {
  assertNoSelfOverlap(blocks);
  return prisma.$transaction(async (tx) => {
    await lockUser(tx, userId);
    await assertNoStoredOverlap(tx, userId, blocks);
    const created = await tx.availabilityBlock.createManyAndReturn({
      data: blocks.map((b) => ({ ...b, userId })),
    });
    return created.sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime());
  });
}

/**
 * Each slot repeated weekly for `weeks` weeks (week 0 included) at the same wall-clock
 * time in `tz`, so 7 PM stays 7 PM after a DST change. With more than one week the
 * blocks form a series: a shared random seriesId, numbered by start time.
 */
export function buildWeeklySeries(
  base: Omit<BlockInput, "startsAt" | "endsAt">,
  slots: { startsAt: Date; endsAt: Date }[],
  weeks: number,
  tz: string
): NewBlock[] {
  const blocks = slots
    .flatMap((slot) =>
      Array.from({ length: weeks }, (_, w) => ({
        ...base,
        startsAt: addWeeksInZone(slot.startsAt, w, tz),
        endsAt: addWeeksInZone(slot.endsAt, w, tz),
      }))
    )
    .sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime());
  if (weeks === 1) return blocks;
  const seriesId = randomUUID();
  return blocks.map((b, i) => ({ ...b, seriesId, seriesIndex: i }));
}

// The blocks a scope covers, always limited to the owner's own blocks
function scopeWhere(target: AvailabilityBlock, scope: Scope): Prisma.AvailabilityBlockWhereInput {
  if (scope === "one" || !target.seriesId) return { id: target.id, userId: target.userId };
  return {
    userId: target.userId,
    seriesId: target.seriesId,
    ...(scope === "future" && { startsAt: { gte: target.startsAt } }),
  };
}

// Number of blocks deleted, or null if the block isn't one of the user's
export async function deleteBlocks(userId: string, id: string, scope: Scope): Promise<number | null> {
  return prisma.$transaction(async (tx) => {
    const target = await tx.availabilityBlock.findFirst({ where: { id, userId } });
    if (!target) return null;
    const { count } = await tx.availabilityBlock.deleteMany({ where: scopeWhere(target, scope) });
    return count;
  });
}

export type BlockChanges = {
  kind?: BlockKind;
  category?: unknown;
  startsAt?: Date;
  endsAt?: Date;
  note?: string | null;
};

/**
 * Edit a block, or with scope future/series every block it covers. New times are applied
 * to the other blocks as the same wall-clock shift in `tz` (moving this one from 7 to
 * 8 PM moves each of them to 8 PM local, across DST too). Returns null if the block
 * isn't the user's.
 */
export async function updateBlocks(
  userId: string,
  id: string,
  changes: BlockChanges,
  scope: Scope,
  timezone: string | undefined
): Promise<AvailabilityBlock[] | null> {
  return prisma.$transaction(async (tx) => {
    await lockUser(tx, userId);
    const target = await tx.availabilityBlock.findFirst({ where: { id, userId } });
    if (!target) return null;
    const scoped = await tx.availabilityBlock.findMany({
      where: scopeWhere(target, scope),
      orderBy: { startsAt: "asc" },
    });

    const newStart = changes.startsAt ?? target.startsAt;
    const newEnd = changes.endsAt ?? target.endsAt;
    let tz = "UTC";
    if (scoped.length > 1 && (changes.startsAt || changes.endsAt)) {
      tz = timezone ?? (await tx.user.findUnique({ where: { id: userId }, select: { timezone: true } }))?.timezone ?? "UTC";
    }
    const startShift = wallDiffInZone(target.startsAt, newStart, tz);
    const endShift = wallDiffInZone(target.endsAt, newEnd, tz);

    const updated = scoped.map((b) => {
      const kind = changes.kind ?? b.kind;
      const keepCategory = kind === BlockKind.AVAILABLE && b.kind === BlockKind.AVAILABLE && changes.category === undefined;
      if (kind === BlockKind.AVAILABLE && b.kind === BlockKind.BUSY && changes.category === undefined) {
        throw new AvailabilityError("Choose a category when changing a busy block to free");
      }
      const startsAt = b.id === target.id ? newStart : shiftWallInZone(b.startsAt, startShift, tz);
      const endsAt = b.id === target.id ? newEnd : shiftWallInZone(b.endsAt, endShift, tz);
      checkRange(startsAt, endsAt);
      return {
        id: b.id,
        kind,
        category: keepCategory ? b.category : parseCategory(kind, changes.category),
        startsAt,
        endsAt,
        note: changes.note !== undefined ? changes.note : b.note,
      };
    });

    assertNoSelfOverlap(updated);
    await assertNoStoredOverlap(tx, userId, updated, updated.map((b) => b.id));

    const saved: AvailabilityBlock[] = [];
    for (const { id: blockId, ...data } of updated) {
      saved.push(await tx.availabilityBlock.update({ where: { id: blockId }, data }));
    }
    return saved;
  });
}

// ---- Reads -------------------------------------------------------------------

export const memberBlockSelect = {
  id: true,
  userId: true,
  kind: true,
  category: true,
  startsAt: true,
  endsAt: true,
  note: true,
} as const;

type MemberBlockRow = Prisma.AvailabilityBlockGetPayload<{ select: typeof memberBlockSelect }>;

// How a block looks to other group members: busy blocks are just "busy", with no
// note or (placeholder) category
export function memberBlockView(b: MemberBlockRow) {
  if (b.kind === BlockKind.BUSY) {
    return { id: b.id, userId: b.userId, kind: b.kind, category: null, startsAt: b.startsAt, endsAt: b.endsAt, note: null };
  }
  return b;
}
