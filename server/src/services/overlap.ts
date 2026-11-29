import { isValidTimeZone } from "./timezone";
import { localHourIntervals } from "./zonedTime";

// Finding shared free time. Pure functions only: the caller loads the blocks.

export type OverlapBlock = {
  // AVAILABLE (the default) or BUSY; busy time is removed from a member's free time
  kind?: string;
  category: string;
  startsAt: Date | string;
  endsAt: Date | string;
};

export type OverlapOptions = {
  // A Category value, or "ALL" to accept any category. Busy blocks apply to every category.
  category?: string;
  // Shortest window to return, after the buffer is taken off
  minMinutes?: number;
  // Search window; defaults to now until DEFAULT_RANGE_DAYS later. Never searches the past.
  from?: Date;
  to?: Date;
  // "At least K of N": also return windows where only some members are free. Defaults to all.
  minMembers?: number;
  // Trimmed from both ends of every window
  bufferMinutes?: number;
  // Keep only these local hours each day; endHour <= startHour wraps past midnight
  hours?: { startHour: number; endHour: number; tz: string };
  maxResults?: number;
  // Injected for testability
  now?: Date;
};

export type OverlapWindow = {
  startsAt: string;
  endsAt: string;
  // Members free for this whole window, and the requested members who aren't
  freeUserIds: string[];
  missingUserIds: string[];
};

export const DEFAULT_MIN_MINUTES = 30;
export const MAX_MIN_MINUTES = 24 * 60;
export const DEFAULT_RANGE_DAYS = 14;
export const MAX_RANGE_DAYS = 60;
export const MAX_BUFFER_MINUTES = 240;
export const DEFAULT_MAX_RESULTS = 100;

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
// Lets "60 days" mean 60 calendar days in the user's zone, which is an hour longer in UTC
// when clocks fall back inside the range
const RANGE_SLACK_MS = 3 * 60 * MINUTE_MS;

type Interval = { start: number; end: number };

// Combine overlapping or touching intervals into disjoint, sorted intervals
export function mergeIntervals(intervals: Interval[]): Interval[] {
  const sorted = intervals.filter((iv) => iv.start < iv.end).sort((a, b) => a.start - b.start);
  const merged: Interval[] = [];
  for (const iv of sorted) {
    const last = merged[merged.length - 1];
    if (last && iv.start <= last.end) {
      last.end = Math.max(last.end, iv.end);
    } else {
      merged.push({ ...iv });
    }
  }
  return merged;
}

// Remove disjoint, sorted `cut` intervals from disjoint, sorted `from` intervals
export function subtractIntervals(from: Interval[], cut: Interval[]): Interval[] {
  const out: Interval[] = [];
  let j = 0;
  for (const iv of from) {
    let start = iv.start;
    while (j < cut.length && cut[j].end <= start) j++;
    for (let k = j; k < cut.length && cut[k].start < iv.end; k++) {
      if (cut[k].start > start) out.push({ start, end: cut[k].start });
      start = Math.max(start, cut[k].end);
    }
    if (start < iv.end) out.push({ start, end: iv.end });
  }
  return out;
}

// Intersect two disjoint, sorted interval lists
export function intersectIntervals(a: Interval[], b: Interval[]): Interval[] {
  const out: Interval[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const start = Math.max(a[i].start, b[j].start);
    const end = Math.min(a[i].end, b[j].end);
    if (start < end) out.push({ start, end });
    if (a[i].end < b[j].end) i++;
    else j++;
  }
  return out;
}

const toInterval = (b: OverlapBlock): Interval => ({
  start: new Date(b.startsAt).getTime(),
  end: new Date(b.endsAt).getTime(),
});

// One member's free time: their matching AVAILABLE blocks minus all their BUSY blocks
export function memberFreeTime(blocks: OverlapBlock[], category = "ALL"): Interval[] {
  const free = blocks.filter((b) => b.kind !== "BUSY" && (category === "ALL" || b.category === category));
  const busy = blocks.filter((b) => b.kind === "BUSY");
  return subtractIntervals(mergeIntervals(free.map(toInterval)), mergeIntervals(busy.map(toInterval)));
}

/**
 * Splits time into maximal pieces during which the same set of members is free, keeping
 * those where at least `minMembers` are. `free` holds each member's disjoint, sorted
 * intervals. Pieces are sorted and never overlap.
 */
function sweep(free: Map<string, Interval[]>, minMembers: number) {
  const edges: { at: number; id: string; delta: 1 | -1 }[] = [];
  for (const [id, intervals] of free) {
    for (const iv of intervals) {
      edges.push({ at: iv.start, id, delta: 1 }, { at: iv.end, id, delta: -1 });
    }
  }
  edges.sort((a, b) => a.at - b.at);

  const pieces: (Interval & { ids: string[] })[] = [];
  // Counts rather than a set, so an end and a start at the same instant can come in any order
  const open = new Map<string, number>();
  for (let i = 0; i < edges.length; ) {
    const at = edges[i].at;
    // Apply every edge at this instant before looking at the next piece
    for (; i < edges.length && edges[i].at === at; i++) {
      open.set(edges[i].id, (open.get(edges[i].id) ?? 0) + edges[i].delta);
    }
    if (i === edges.length) break;
    const ids = [...open].filter(([, n]) => n > 0).map(([id]) => id).sort();
    if (ids.length < minMembers) continue;
    const last = pieces[pieces.length - 1];
    if (last && last.end === at && last.ids.join() === ids.join()) last.end = edges[i].at;
    else pieces.push({ start: at, end: edges[i].at, ids });
  }
  return pieces;
}

/**
 * Time windows when the requested members are free: inside the search window, within
 * the daily hours if given, with busy time removed. With minMembers below the member
 * count, windows where only some are free are included too, each saying who is missing.
 * Ranked by how many are free, then by length (longest first), then by start time.
 */
export function findOverlaps(
  blocksByUser: Record<string, OverlapBlock[]>,
  memberIds: string[],
  options: OverlapOptions = {}
): OverlapWindow[] {
  const ids = [...new Set(memberIds)];
  const {
    category = "ALL",
    minMinutes = DEFAULT_MIN_MINUTES,
    bufferMinutes = 0,
    minMembers = ids.length,
    maxResults = DEFAULT_MAX_RESULTS,
    hours,
    now = new Date(),
  } = options;
  if (ids.length === 0 || minMembers < 1) return [];

  const from = options.from ?? now;
  const to = options.to ?? new Date(from.getTime() + DEFAULT_RANGE_DAYS * DAY_MS);
  const windowStart = Math.max(from.getTime(), now.getTime());
  const windowEnd = to.getTime();
  if (windowStart >= windowEnd) return [];

  // Where results may fall: the search window, narrowed to the daily hours
  const allowed = hours
    ? localHourIntervals(windowStart, windowEnd, hours.startHour, hours.endHour, hours.tz)
    : [{ start: windowStart, end: windowEnd }];

  const free = new Map<string, Interval[]>();
  for (const id of ids) {
    free.set(id, intersectIntervals(memberFreeTime(blocksByUser[id] ?? [], category), allowed));
  }

  const bufferMs = bufferMinutes * MINUTE_MS;
  const minMs = Math.max(minMinutes * MINUTE_MS, 1);
  return sweep(free, minMembers)
    .map((p) => ({ ...p, start: p.start + bufferMs, end: p.end - bufferMs }))
    .filter((p) => p.end - p.start >= minMs)
    .sort((a, b) => b.ids.length - a.ids.length || b.end - b.start - (a.end - a.start) || a.start - b.start)
    .slice(0, maxResults)
    .map((p) => ({
      startsAt: new Date(p.start).toISOString(),
      endsAt: new Date(p.end).toISOString(),
      freeUserIds: p.ids,
      missingUserIds: ids.filter((id) => !p.ids.includes(id)),
    }));
}

// ---- Query parsing -------------------------------------------------------------

export type OverlapQuery = Omit<OverlapOptions, "now" | "maxResults"> & {
  // A requested subset of members (not yet checked against the group), or undefined for all
  userIds?: string[];
};

type Query = Record<string, unknown>;

function wholeNumber(q: Query, name: string, min: number, max: number): number | undefined | string {
  const raw = q[name];
  if (raw === undefined || raw === "") return undefined;
  const n = typeof raw === "string" && /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isInteger(n) || n < min || n > max) return `${name} must be a whole number from ${min} to ${max}`;
  return n;
}

function isoDate(q: Query, name: string): Date | undefined | string {
  const raw = q[name];
  if (raw === undefined || raw === "") return undefined;
  const date = typeof raw === "string" ? new Date(raw) : new Date(NaN);
  return isNaN(date.getTime()) ? `${name} must be an ISO date` : date;
}

/**
 * Validates GET /api/groups/:id/overlaps query parameters. `categories` is the list of
 * valid Category values. Checks that need the group (userIds membership, minMembers
 * against the member count) are left to the caller.
 */
export function parseOverlapQuery(
  q: Query,
  categories: readonly string[],
  now = new Date()
): { query: OverlapQuery } | { error: string } {
  for (const [key, value] of Object.entries(q)) {
    if (typeof value !== "string") return { error: `${key} must be given once` };
  }

  const category = (q.category as string | undefined) || "ALL";
  if (category !== "ALL" && !categories.includes(category)) return { error: "Invalid category" };

  const minMinutes = wholeNumber(q, "minMinutes", 1, MAX_MIN_MINUTES);
  const bufferMinutes = wholeNumber(q, "bufferMinutes", 0, MAX_BUFFER_MINUTES);
  const minMembers = wholeNumber(q, "minMembers", 1, 10_000);
  const startHour = wholeNumber(q, "startHour", 0, 23);
  const endHour = wholeNumber(q, "endHour", 1, 24);
  const from = isoDate(q, "from");
  const to = isoDate(q, "to");
  for (const v of [minMinutes, bufferMinutes, minMembers, startHour, endHour, from, to]) {
    if (typeof v === "string") return { error: v };
  }

  const start = (from as Date | undefined) ?? now;
  const end = (to as Date | undefined) ?? new Date(start.getTime() + DEFAULT_RANGE_DAYS * DAY_MS);
  if (end <= start) return { error: "to must be after from" };
  if (end.getTime() - start.getTime() > MAX_RANGE_DAYS * DAY_MS + RANGE_SLACK_MS) {
    return { error: `The search range can be at most ${MAX_RANGE_DAYS} days` };
  }

  let hours: OverlapQuery["hours"];
  if (startHour !== undefined || endHour !== undefined) {
    if (startHour === undefined || endHour === undefined) return { error: "Give both startHour and endHour" };
    if (startHour === endHour) return { error: "startHour and endHour must differ" };
    if (q.tz === undefined) return { error: "tz is required with startHour and endHour" };
  }
  if (q.tz !== undefined && !isValidTimeZone(q.tz)) {
    return { error: "tz must be an IANA name like America/Los_Angeles" };
  }
  if (startHour !== undefined && endHour !== undefined) {
    hours = { startHour: startHour as number, endHour: endHour as number, tz: q.tz as string };
  }

  let userIds: string[] | undefined;
  if (q.userIds !== undefined) {
    userIds = [...new Set((q.userIds as string).split(",").map((s) => s.trim()).filter(Boolean))];
    if (userIds.length === 0) return { error: "Select at least one member" };
  }

  return {
    query: {
      category,
      minMinutes: (minMinutes as number | undefined) ?? DEFAULT_MIN_MINUTES,
      bufferMinutes: (bufferMinutes as number | undefined) ?? 0,
      ...(minMembers !== undefined && { minMembers: minMembers as number }),
      from: start,
      to: end,
      ...(hours && { hours }),
      ...(userIds && { userIds }),
    },
  };
}
