// Wall-clock arithmetic in an IANA zone, so "same time next week" stays at the same
// local time across DST changes instead of drifting by an hour.

function zonedParts(ms: number, tz: string) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(new Date(ms));
  const get = (type: string) => Number(parts.find((p) => p.type === type)!.value);
  return {
    year: get("year"),
    month: get("month"),
    day: get("day"),
    hour: get("hour"),
    minute: get("minute"),
    second: get("second"),
  };
}

// Zone's offset from UTC at an instant, in ms
function offsetMs(ms: number, tz: string) {
  const p = zonedParts(ms, tz);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(ms / 1000) * 1000;
}

// The instant whose wall-clock time in tz is `wall` (wall fields encoded as a UTC timestamp)
function wallToInstant(wall: number, tz: string) {
  // Two passes settle the offset around DST transitions
  let ms = wall - offsetMs(wall, tz);
  ms = wall - offsetMs(ms, tz);
  return ms;
}

// An instant's wall-clock time in tz, encoded as a UTC timestamp (keeps milliseconds)
function instantToWall(ms: number, tz: string) {
  const p = zonedParts(ms, tz);
  const subSecond = ms - Math.floor(ms / 1000) * 1000;
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) + subSecond;
}

// How far `to` is from `from` on the wall clock in tz (ignores DST jumps between them)
export function wallDiffInZone(from: Date, to: Date, tz: string): number {
  return instantToWall(to.getTime(), tz) - instantToWall(from.getTime(), tz);
}

// Move an instant by `wallMs` of wall-clock time in tz, so 7 PM + 1h is 8 PM local
// even if the result lands on the other side of a DST change
export function shiftWallInZone(date: Date, wallMs: number, tz: string): Date {
  const wall = instantToWall(date.getTime(), tz) + wallMs;
  const subSecond = ((wall % 1000) + 1000) % 1000;
  return new Date(wallToInstant(wall - subSecond, tz) + subSecond);
}

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

export function addWeeksInZone(date: Date, weeks: number, tz: string): Date {
  return shiftWallInZone(date, weeks * WEEK_MS, tz);
}

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
// Zones never change offset twice within this long, so sampling at this step finds every change
const OFFSET_SAMPLE_MS = 6 * HOUR_MS;

// [start, end) split wherever tz's UTC offset changes, each piece with its constant offset.
// Offset changes happen on whole minutes, so each one is located to the exact minute.
export function offsetSegments(startMs: number, endMs: number, tz: string) {
  const segments: { start: number; end: number; offset: number }[] = [];
  let segStart = startMs;
  let offset = offsetMs(startMs, tz);
  for (let t = startMs; t < endMs; ) {
    const next = Math.min(t + OFFSET_SAMPLE_MS, endMs);
    if (next < endMs && offsetMs(next, tz) !== offset) {
      // Binary search on whole minutes for the first instant with the new offset
      let lo = Math.floor(t / MINUTE_MS);
      let hi = Math.ceil(next / MINUTE_MS);
      while (hi - lo > 1) {
        const mid = Math.floor((lo + hi) / 2);
        if (offsetMs(mid * MINUTE_MS, tz) === offset) lo = mid;
        else hi = mid;
      }
      const change = Math.max(hi * MINUTE_MS, segStart);
      segments.push({ start: segStart, end: change, offset });
      segStart = change;
      offset = offsetMs(change, tz);
      t = change;
    } else {
      t = next;
    }
  }
  segments.push({ start: segStart, end: endMs, offset });
  return segments.filter((s) => s.start < s.end);
}

/**
 * The parts of [start, end) whose local hour in tz is in [startHour, endHour), sorted and
 * disjoint. endHour <= startHour wraps past midnight (22 to 2 means 10 PM to 2 AM). Works
 * from the actual offset at each instant, so skipped hours are simply absent and a
 * repeated hour (clocks falling back) counts both times.
 */
export function localHourIntervals(startMs: number, endMs: number, startHour: number, endHour: number, tz: string) {
  const out: { start: number; end: number }[] = [];
  const span = (endHour > startHour ? endHour - startHour : endHour + 24 - startHour) * HOUR_MS;
  for (const seg of offsetSegments(startMs, endMs, tz)) {
    // Local wall time = instant + offset within this segment
    const firstDay = Math.floor((seg.start + seg.offset) / DAY_MS) - 1;
    const lastDay = Math.floor((seg.end + seg.offset) / DAY_MS);
    for (let day = firstDay; day <= lastDay; day++) {
      const s = Math.max(day * DAY_MS + startHour * HOUR_MS - seg.offset, seg.start);
      const e = Math.min(day * DAY_MS + startHour * HOUR_MS + span - seg.offset, seg.end);
      if (s >= e) continue;
      const last = out[out.length - 1];
      if (last && s <= last.end) last.end = Math.max(last.end, e);
      else out.push({ start: s, end: e });
    }
  }
  return out;
}
