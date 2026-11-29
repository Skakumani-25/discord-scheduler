import { describe, expect, it } from "vitest";
import { findOverlaps, parseOverlapQuery, type OverlapBlock, type OverlapOptions, type OverlapWindow } from "./overlap";

// Fixed "now" so tests are deterministic; blocks sit on 2030-01-01 unless noted
const NOW = new Date("2030-01-01T00:00:00.000Z");
const t = (hhmm: string, day = "2030-01-01") => `${day}T${hhmm}:00.000Z`;
const free = (start: string, end: string, category = "GAMING"): OverlapBlock => ({
  category,
  startsAt: t(start),
  endsAt: t(end),
});
const busy = (start: string, end: string): OverlapBlock => ({ ...free(start, end, "OTHER"), kind: "BUSY" });

const run = (blocks: Record<string, OverlapBlock[]>, ids = Object.keys(blocks), options: OverlapOptions = {}) =>
  findOverlaps(blocks, ids, { now: NOW, ...options });
// Just the times, in chronological order
const spans = (result: OverlapWindow[]) =>
  result.map((w) => [w.startsAt.slice(11, 16), w.endsAt.slice(11, 16)]).sort((a, b) => a[0].localeCompare(b[0]));

describe("findOverlaps: intersecting members", () => {
  it("returns nothing when nobody has blocks", () => {
    expect(run({ a: [], b: [] })).toEqual([]);
    expect(run({}, ["a", "b"])).toEqual([]);
  });

  it("returns nothing for an empty member list", () => {
    expect(run({ a: [free("10:00", "12:00")] }, [])).toEqual([]);
  });

  it("returns one member's own free time", () => {
    expect(run({ a: [free("10:00", "12:00")] })).toEqual([
      { startsAt: t("10:00"), endsAt: t("12:00"), freeUserIds: ["a"], missingUserIds: [] },
    ]);
  });

  it("returns identical blocks whole", () => {
    expect(spans(run({ a: [free("10:00", "12:00")], b: [free("10:00", "12:00")] }))).toEqual([["10:00", "12:00"]]);
  });

  it("returns the shared part of a partial overlap", () => {
    expect(spans(run({ a: [free("10:00", "12:00")], b: [free("11:00", "14:00")] }))).toEqual([["11:00", "12:00"]]);
  });

  it("returns nothing when members never overlap, or only touch", () => {
    expect(run({ a: [free("10:00", "12:00")], b: [free("13:00", "15:00")] })).toEqual([]);
    expect(run({ a: [free("10:00", "12:00")], b: [free("12:00", "14:00")] })).toEqual([]);
  });

  it("intersects across three or more members", () => {
    const result = run({
      a: [free("09:00", "17:00")],
      b: [free("10:00", "13:00"), free("14:00", "16:00")],
      c: [free("12:00", "15:00")],
      d: [free("08:00", "20:00")],
    });
    expect(spans(result)).toEqual([["12:00", "13:00"], ["14:00", "15:00"]]);
    expect(result.every((w) => w.freeUserIds.join() === "a,b,c,d")).toBe(true);
  });

  it("returns nothing when one requested member has no blocks", () => {
    expect(run({ a: [free("10:00", "12:00")] }, ["a", "b"])).toEqual([]);
  });

  it("merges one member's touching blocks into one window", () => {
    expect(spans(run({ a: [free("10:00", "11:00"), free("11:00", "12:00")], b: [free("10:30", "11:30")] }))).toEqual([
      ["10:30", "11:30"],
    ]);
    expect(spans(run({ a: [free("10:00", "11:00"), free("11:00", "12:00")] }))).toEqual([["10:00", "12:00"]]);
  });

  it("merges nested and overlapping blocks", () => {
    expect(
      spans(run({ a: [free("09:00", "17:00"), free("10:00", "11:00"), free("16:00", "18:00")], b: [free("08:00", "20:00")] }))
    ).toEqual([["09:00", "18:00"]]);
  });

  it("handles unsorted input", () => {
    const result = run({
      a: [free("15:00", "16:00"), free("09:00", "10:00"), free("12:00", "13:00")],
      b: [free("12:30", "15:30"), free("08:00", "09:45")],
    });
    expect(spans(result)).toEqual([["09:00", "09:45"], ["12:30", "13:00"], ["15:00", "15:30"]]);
  });

  it("only counts blocks of the chosen category, and merges across categories for ALL", () => {
    const blocks = { a: [free("10:00", "11:00", "GAMING"), free("11:00", "12:00", "MOVIE")] };
    expect(spans(run(blocks, ["a"], { category: "MOVIE" }))).toEqual([["11:00", "12:00"]]);
    expect(spans(run(blocks, ["a"], { category: "ALL" }))).toEqual([["10:00", "12:00"]]);
  });

  it("ignores blocks of users not requested", () => {
    expect(spans(run({ a: [free("10:00", "12:00")], z: [free("13:00", "14:00")] }, ["a"]))).toEqual([["10:00", "12:00"]]);
  });

  it("drops zero-length blocks and never returns zero-length windows", () => {
    const result = run({ a: [free("10:00", "10:00"), free("11:00", "12:00")], b: [free("12:00", "13:00")] }, ["a", "b"], {
      minMinutes: 1,
    });
    expect(result).toEqual([]);
  });

  it("accepts Date objects and other offsets, and returns ISO UTC strings", () => {
    const result = run({
      a: [{ category: "GAMING", startsAt: new Date(t("10:00")), endsAt: new Date(t("11:00")) }],
      b: [{ category: "GAMING", startsAt: "2030-01-01T05:00:00-05:00", endsAt: t("12:00") }],
    });
    expect(result.map((w) => [w.startsAt, w.endsAt])).toEqual([[t("10:00"), t("11:00")]]);
  });
});

describe("findOverlaps: busy blocks", () => {
  it("removes a window that busy time fully covers", () => {
    expect(run({ a: [free("10:00", "11:00"), busy("09:00", "12:00")], b: [free("09:00", "12:00")] })).toEqual([]);
  });

  it("splits a window in two", () => {
    const result = run({ a: [free("09:00", "17:00"), busy("12:00", "13:00")], b: [free("10:00", "16:00")] });
    expect(spans(result)).toEqual([["10:00", "12:00"], ["13:00", "16:00"]]);
  });

  it("trims a window when busy time covers its edge", () => {
    expect(spans(run({ a: [free("10:00", "14:00"), busy("13:00", "15:00")] }))).toEqual([["10:00", "13:00"]]);
    expect(spans(run({ a: [free("10:00", "14:00"), busy("09:00", "10:30")] }))).toEqual([["10:30", "14:00"]]);
    // Touching busy time takes nothing away
    expect(spans(run({ a: [free("10:00", "14:00"), busy("14:00", "15:00")] }))).toEqual([["10:00", "14:00"]]);
  });

  it("handles several overlapping busy blocks inside one free block", () => {
    const result = run(
      { a: [free("08:00", "20:00"), busy("09:00", "10:00"), busy("09:30", "11:00"), busy("15:00", "16:00")] },
      ["a"],
      { minMinutes: 1 }
    );
    expect(spans(result)).toEqual([["08:00", "09:00"], ["11:00", "15:00"], ["16:00", "20:00"]]);
  });

  it("applies busy time whatever category is chosen", () => {
    const result = run({ a: [free("10:00", "14:00", "MOVIE"), busy("11:00", "12:00")] }, ["a"], { category: "MOVIE" });
    expect(spans(result)).toEqual([["10:00", "11:00"], ["12:00", "14:00"]]);
  });

  it("never counts busy blocks as free time", () => {
    expect(run({ a: [busy("10:00", "12:00")] })).toEqual([]);
  });
});

describe("findOverlaps: length, buffer, search window", () => {
  it("filters windows shorter than minMinutes (default 30)", () => {
    const blocks = { a: [free("10:00", "10:20"), free("11:00", "11:30"), free("13:00", "15:00")] };
    expect(spans(run(blocks))).toEqual([["11:00", "11:30"], ["13:00", "15:00"]]);
    expect(spans(run(blocks, ["a"], { minMinutes: 60 }))).toEqual([["13:00", "15:00"]]);
    expect(spans(run(blocks, ["a"], { minMinutes: 10 }))).toHaveLength(3);
  });

  it("shrinks each window by the buffer at both ends before checking the length", () => {
    const blocks = { a: [free("10:00", "12:00"), free("14:00", "14:50")] };
    expect(spans(run(blocks, ["a"], { bufferMinutes: 15 }))).toEqual([["10:15", "11:45"]]);
    // 50 minutes minus 2 x 15 leaves 20, under the 30 minute default
    expect(spans(run(blocks, ["a"], { bufferMinutes: 15, minMinutes: 20 }))).toEqual([
      ["10:15", "11:45"],
      ["14:15", "14:35"],
    ]);
    // A buffer that eats the whole window drops it
    expect(run(blocks, ["a"], { bufferMinutes: 60, minMinutes: 1 })).toHaveLength(0);
  });

  it("clips windows to from/to", () => {
    const result = run({ a: [free("08:00", "12:00"), free("14:00", "18:00")] }, ["a"], {
      from: new Date(t("09:00")),
      to: new Date(t("15:00")),
    });
    expect(spans(result)).toEqual([["09:00", "12:00"], ["14:00", "15:00"]]);
  });

  it("searches from now for 14 days by default", () => {
    const far = { category: "GAMING", startsAt: "2030-01-14T23:00:00.000Z", endsAt: "2030-01-15T02:00:00.000Z" };
    const result = run({ a: [far] });
    expect(result.map((w) => [w.startsAt, w.endsAt])).toEqual([["2030-01-14T23:00:00.000Z", "2030-01-15T00:00:00.000Z"]]);
  });

  it("excludes past windows and clips one in progress to now", () => {
    const now = new Date(t("11:00"));
    const blocks = { a: [free("08:00", "10:00"), free("10:30", "12:00")] };
    expect(spans(findOverlaps(blocks, ["a"], { now }))).toEqual([["11:00", "12:00"]]);
    // A from in the past still never returns past time
    expect(spans(findOverlaps(blocks, ["a"], { now, from: new Date(t("00:00")) }))).toEqual([["11:00", "12:00"]]);
  });

  it("drops an in-progress window whose remaining time is under the minimum", () => {
    expect(findOverlaps({ a: [free("10:00", "11:10")] }, ["a"], { now: new Date(t("10:50")) })).toEqual([]);
  });

  it("returns nothing for a search window entirely in the past or empty", () => {
    const blocks = { a: [free("10:00", "12:00")] };
    expect(run(blocks, ["a"], { from: new Date("2029-12-01T00:00:00Z"), to: new Date("2029-12-02T00:00:00Z") })).toEqual([]);
    expect(run(blocks, ["a"], { from: new Date(t("11:00")), to: new Date(t("11:00")) })).toEqual([]);
  });

  it("caps the number of results, keeping the best ranked", () => {
    const blocks = { a: Array.from({ length: 20 }, (_, h) => free(`${String(h).padStart(2, "0")}:00`, `${String(h).padStart(2, "0")}:${h === 7 ? "59" : "30"}`)) };
    const result = run(blocks, ["a"], { maxResults: 3 });
    expect(result).toHaveLength(3);
    expect(result[0].startsAt).toBe(t("07:00"));
    expect(run(blocks)).toHaveLength(20);
  });
});

describe("findOverlaps: partial mode", () => {
  const blocks = {
    a: [free("09:00", "17:00")],
    b: [free("10:00", "13:00")],
    c: [free("12:00", "18:00")],
  };

  it("defaults to requiring everyone", () => {
    expect(spans(run(blocks))).toEqual([["12:00", "13:00"]]);
  });

  it("returns at-least-K windows with who is free and missing, ranked by count then length", () => {
    expect(run(blocks, ["a", "b", "c"], { minMembers: 2 })).toEqual([
      { startsAt: t("12:00"), endsAt: t("13:00"), freeUserIds: ["a", "b", "c"], missingUserIds: [] },
      { startsAt: t("13:00"), endsAt: t("17:00"), freeUserIds: ["a", "c"], missingUserIds: ["b"] },
      { startsAt: t("10:00"), endsAt: t("12:00"), freeUserIds: ["a", "b"], missingUserIds: ["c"] },
    ]);
  });

  it("with K = 1 covers every free moment without overlapping windows", () => {
    const result = run(blocks, ["a", "b", "c"], { minMembers: 1, minMinutes: 1 });
    expect(result.map((w) => w.freeUserIds.length)).toEqual([3, 2, 2, 1, 1]);
    expect(spans(result)).toEqual([
      ["09:00", "10:00"],
      ["10:00", "12:00"],
      ["12:00", "13:00"],
      ["13:00", "17:00"],
      ["17:00", "18:00"],
    ]);
    expect(result.find((w) => w.startsAt === t("17:00"))!.missingUserIds).toEqual(["a", "b"]);
  });

  it("breaks ties by start time", () => {
    const result = run({ a: [free("14:00", "15:00"), free("10:00", "11:00")], b: [] }, ["a", "b"], { minMembers: 1 });
    expect(result.map((w) => w.startsAt)).toEqual([t("10:00"), t("14:00")]);
  });

  it("lists a member as missing when they're requested but have no blocks", () => {
    expect(run({ a: [free("10:00", "11:00")] }, ["a", "ghost"], { minMembers: 1 })[0].missingUserIds).toEqual(["ghost"]);
  });
});

describe("findOverlaps: daily hours", () => {
  const LA = "America/Los_Angeles";
  const allDay = (from: string, to: string): OverlapBlock => ({ category: "GAMING", startsAt: from, endsAt: to });
  const iso = (result: OverlapWindow[]) => result.map((w) => [w.startsAt, w.endsAt]).sort((a, b) => a[0].localeCompare(b[0]));
  const now = new Date("2026-01-01T00:00:00Z");

  it("keeps 9 AM to 11 PM local across the March spring-forward change", () => {
    // Mar 7 is PST (UTC-8); clocks jump at 2 AM on Mar 8 to PDT (UTC-7)
    // From midnight PST on Mar 7
    const result = findOverlaps({ a: [allDay("2026-03-07T08:00:00Z", "2026-03-10T00:00:00Z")] }, ["a"], {
      now,
      from: new Date("2026-03-07T08:00:00Z"),
      to: new Date("2026-03-10T00:00:00Z"),
      hours: { startHour: 9, endHour: 23, tz: LA },
    });
    expect(iso(result)).toEqual([
      ["2026-03-07T17:00:00.000Z", "2026-03-08T07:00:00.000Z"],
      ["2026-03-08T16:00:00.000Z", "2026-03-09T06:00:00.000Z"],
      ["2026-03-09T16:00:00.000Z", "2026-03-10T00:00:00.000Z"],
    ]);
  });

  it("keeps 9 AM to 11 PM local across the November fall-back change", () => {
    // Oct 31 is PDT (UTC-7); clocks fall back at 2 AM on Nov 1 to PST (UTC-8)
    // From midnight PDT on Oct 31
    const result = findOverlaps({ a: [allDay("2026-10-31T07:00:00Z", "2026-11-03T00:00:00Z")] }, ["a"], {
      now,
      from: new Date("2026-10-31T07:00:00Z"),
      to: new Date("2026-11-03T00:00:00Z"),
      hours: { startHour: 9, endHour: 23, tz: LA },
    });
    expect(iso(result)).toEqual([
      ["2026-10-31T16:00:00.000Z", "2026-11-01T06:00:00.000Z"],
      ["2026-11-01T17:00:00.000Z", "2026-11-02T07:00:00.000Z"],
      ["2026-11-02T17:00:00.000Z", "2026-11-03T00:00:00.000Z"],
    ]);
  });

  it("wraps hours past midnight, including the night clocks spring forward", () => {
    const result = findOverlaps({ a: [allDay("2026-03-07T12:00:00Z", "2026-03-09T12:00:00Z")] }, ["a"], {
      now,
      from: new Date("2026-03-07T12:00:00Z"),
      to: new Date("2026-03-09T12:00:00Z"),
      hours: { startHour: 22, endHour: 2, tz: LA },
    });
    expect(iso(result)).toEqual([
      // 10 PM PST to 2 AM, which is the instant clocks jump to 3 AM PDT: 4 hours
      ["2026-03-08T06:00:00.000Z", "2026-03-08T10:00:00.000Z"],
      // 10 PM PDT to 2 AM PDT
      ["2026-03-09T05:00:00.000Z", "2026-03-09T09:00:00.000Z"],
    ]);
  });

  it("skips a local hour that doesn't exist", () => {
    // 2-4 AM on Mar 8: 2-3 AM never happens, so only 3-4 AM PDT remains
    const result = findOverlaps({ a: [allDay("2026-03-08T00:00:00Z", "2026-03-09T00:00:00Z")] }, ["a"], {
      now,
      from: new Date("2026-03-08T00:00:00Z"),
      to: new Date("2026-03-09T00:00:00Z"),
      hours: { startHour: 2, endHour: 4, tz: LA },
    });
    expect(iso(result)).toEqual([["2026-03-08T10:00:00.000Z", "2026-03-08T11:00:00.000Z"]]);
  });

  it("counts a repeated local hour both times", () => {
    // Midnight to 2 AM on Nov 1 lasts 3 hours: 1 AM happens in PDT, then again in PST
    const result = findOverlaps({ a: [allDay("2026-11-01T00:00:00Z", "2026-11-02T00:00:00Z")] }, ["a"], {
      now,
      from: new Date("2026-11-01T00:00:00Z"),
      to: new Date("2026-11-02T00:00:00Z"),
      hours: { startHour: 0, endHour: 2, tz: LA },
    });
    expect(iso(result)).toEqual([["2026-11-01T07:00:00.000Z", "2026-11-01T10:00:00.000Z"]]);
  });

  it("applies the hours to the overlap, not just to each block", () => {
    const result = findOverlaps(
      {
        a: [allDay("2026-03-07T15:00:00Z", "2026-03-07T20:00:00Z")],
        b: [allDay("2026-03-07T16:00:00Z", "2026-03-07T22:00:00Z")],
      },
      ["a", "b"],
      { now, from: new Date("2026-03-07T00:00:00Z"), to: new Date("2026-03-08T00:00:00Z"), hours: { startHour: 9, endHour: 11, tz: LA } }
    );
    // 9-11 AM PST is 17:00-19:00Z
    expect(iso(result)).toEqual([["2026-03-07T17:00:00.000Z", "2026-03-07T19:00:00.000Z"]]);
  });
});

// ---- Randomized check against a minute-by-minute brute force --------------------

function rng(seed: number) {
  // mulberry32
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let x = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

const MIN = 60_000;
// Three days spanning the March 2026 US spring-forward change
const SPAN_START = Date.parse("2026-03-07T00:00:00Z") / MIN;
const SPAN_MINUTES = 3 * 24 * 60;
const ZONES = ["UTC", "America/Los_Angeles"];
const localHour = Object.fromEntries(
  ZONES.map((tz) => {
    const fmt = new Intl.DateTimeFormat("en-US", { timeZone: tz, hour: "numeric", hourCycle: "h23" });
    return [tz, Array.from({ length: SPAN_MINUTES }, (_, m) => Number(fmt.format(new Date((SPAN_START + m) * MIN))))];
  })
);

type Spec = { kind: string; category: string; start: number; end: number }; // minutes into the span

function bruteForce(blocks: Record<string, Spec[]>, ids: string[], o: Required<Pick<OverlapOptions, "category" | "minMinutes" | "bufferMinutes" | "minMembers">> & { from: number; to: number; now: number; hours?: { startHour: number; endHour: number; tz: string } }) {
  const inHours = (m: number) => {
    if (!o.hours) return true;
    const h = localHour[o.hours.tz][m];
    const { startHour: s, endHour: e } = o.hours;
    return e > s ? h >= s && h < e : h >= s || h < e;
  };
  const freeAt = (id: string, m: number) => {
    const bs = blocks[id] ?? [];
    const covered = bs.some((b) => b.kind === "AVAILABLE" && (o.category === "ALL" || b.category === o.category) && b.start <= m && b.end >= m + 1);
    const isBusy = bs.some((b) => b.kind === "BUSY" && b.start < m + 1 && b.end > m);
    return covered && !isBusy;
  };
  const pieces: { start: number; end: number; ids: string[] }[] = [];
  for (let m = Math.max(o.from, o.now); m < o.to; m++) {
    const who = inHours(m) ? ids.filter((id) => freeAt(id, m)).sort() : [];
    if (who.length < o.minMembers || who.length === 0) continue;
    const last = pieces[pieces.length - 1];
    if (last && last.end === m && last.ids.join() === who.join()) last.end = m + 1;
    else pieces.push({ start: m, end: m + 1, ids: who });
  }
  return pieces
    .map((p) => ({ ...p, start: p.start + o.bufferMinutes, end: p.end - o.bufferMinutes }))
    .filter((p) => p.end - p.start >= Math.max(o.minMinutes, 1))
    .sort((a, b) => b.ids.length - a.ids.length || b.end - b.start - (a.end - a.start) || a.start - b.start)
    .slice(0, 100)
    .map((p) => ({
      startsAt: new Date((SPAN_START + p.start) * MIN).toISOString(),
      endsAt: new Date((SPAN_START + p.end) * MIN).toISOString(),
      freeUserIds: p.ids,
      missingUserIds: ids.filter((id) => !p.ids.includes(id)),
    }));
}

describe("findOverlaps: randomized against brute force", () => {
  it("matches a minute-by-minute check on 600 random small inputs", () => {
    const rand = rng(20261129);
    const int = (lo: number, hi: number) => lo + Math.floor(rand() * (hi - lo + 1));
    const pick = <T,>(xs: readonly T[]) => xs[int(0, xs.length - 1)];

    let withResults = 0;
    for (let run = 0; run < 600; run++) {
      const ids = ["a", "b", "c", "d"].slice(0, int(1, 4));
      const blocks: Record<string, Spec[]> = {};
      for (const id of ids) {
        blocks[id] = Array.from({ length: int(0, 6) }, () => {
          const start = int(0, SPAN_MINUTES - 1);
          return {
            kind: rand() < 0.25 ? "BUSY" : "AVAILABLE",
            category: pick(["GAMING", "MOVIE"]),
            start,
            end: Math.min(SPAN_MINUTES, start + int(0, 30 * 60)),
          };
        });
      }
      const from = int(0, SPAN_MINUTES / 2);
      const o = {
        category: pick(["ALL", "ALL", "GAMING"]),
        minMinutes: pick([1, 15, 30, 90]),
        bufferMinutes: pick([0, 0, 0, 10, 45]),
        minMembers: int(1, ids.length),
        from,
        to: int(from + 1, SPAN_MINUTES),
        now: int(0, SPAN_MINUTES / 4),
        hours: rand() < 0.5 ? undefined : (() => {
          const startHour = int(0, 23);
          let endHour = int(1, 24);
          if (endHour === startHour) endHour = (startHour % 23) + 1;
          return { startHour, endHour, tz: pick(ZONES) };
        })(),
      };

      const asBlocks = Object.fromEntries(
        Object.entries(blocks).map(([id, bs]) => [
          id,
          bs.map((b) => ({
            kind: b.kind,
            category: b.category,
            startsAt: new Date((SPAN_START + b.start) * MIN),
            endsAt: new Date((SPAN_START + b.end) * MIN),
          })),
        ])
      );
      const at = (m: number) => new Date((SPAN_START + m) * MIN);
      const actual = findOverlaps(asBlocks, ids, {
        ...o,
        from: at(o.from),
        to: at(o.to),
        now: at(o.now),
      });
      const expected = bruteForce(blocks, ids, o);
      if (expected.length > 0) withResults++;
      if (JSON.stringify(actual) !== JSON.stringify(expected)) {
        // Print the failing case so it can be turned into a fixed test
        expect({ run, blocks, o, actual }).toEqual({ run, blocks, o, actual: expected });
      }
    }
    // Guard against a generator that only ever produces empty results
    expect(withResults).toBeGreaterThan(150);
  });
});

describe("parseOverlapQuery", () => {
  const CATS = ["GAMING", "STUDYING", "TALKING", "MOVIE", "OTHER"];
  const now = new Date("2030-01-01T00:00:00Z");
  const parse = (q: Record<string, unknown>) => parseOverlapQuery(q, CATS, now);

  it("fills in defaults", () => {
    expect(parse({})).toEqual({
      query: {
        category: "ALL",
        minMinutes: 30,
        bufferMinutes: 0,
        from: now,
        to: new Date("2030-01-15T00:00:00Z"),
      },
    });
  });

  it("parses every option", () => {
    const result = parse({
      category: "MOVIE",
      minMinutes: "60",
      from: "2030-01-02T00:00:00Z",
      to: "2030-02-01T00:00:00Z",
      userIds: "a, b,,a",
      minMembers: "2",
      bufferMinutes: "15",
      startHour: "18",
      endHour: "2",
      tz: "America/Los_Angeles",
    });
    expect(result).toEqual({
      query: {
        category: "MOVIE",
        minMinutes: 60,
        bufferMinutes: 15,
        minMembers: 2,
        from: new Date("2030-01-02T00:00:00Z"),
        to: new Date("2030-02-01T00:00:00Z"),
        hours: { startHour: 18, endHour: 2, tz: "America/Los_Angeles" },
        userIds: ["a", "b"],
      },
    });
  });

  it("defaults to to 14 days after from", () => {
    expect(parse({ from: "2030-03-01T00:00:00Z" })).toMatchObject({ query: { to: new Date("2030-03-15T00:00:00Z") } });
  });

  it.each([
    ["an unknown category", { category: "PARTY" }],
    ["minMinutes 0", { minMinutes: "0" }],
    ["minMinutes over 24 hours", { minMinutes: "1441" }],
    ["fractional minMinutes", { minMinutes: "30.5" }],
    ["negative bufferMinutes", { bufferMinutes: "-5" }],
    ["bufferMinutes over 240", { bufferMinutes: "241" }],
    ["minMembers 0", { minMembers: "0" }],
    ["text minMembers", { minMembers: "all" }],
    ["a malformed from", { from: "tomorrow" }],
    ["to before from", { from: "2030-01-05T00:00:00Z", to: "2030-01-04T00:00:00Z" }],
    ["to equal to from", { from: "2030-01-05T00:00:00Z", to: "2030-01-05T00:00:00Z" }],
    ["a range over 60 days", { from: "2030-01-01T00:00:00Z", to: "2030-03-02T03:00:01Z" }],
    ["startHour without endHour", { startHour: "9", tz: "UTC" }],
    ["endHour without startHour", { endHour: "17", tz: "UTC" }],
    ["equal hours", { startHour: "9", endHour: "9", tz: "UTC" }],
    ["startHour 24", { startHour: "24", endHour: "2", tz: "UTC" }],
    ["endHour 0", { startHour: "9", endHour: "0", tz: "UTC" }],
    ["hours without tz", { startHour: "9", endHour: "17" }],
    ["an invalid tz", { startHour: "9", endHour: "17", tz: "Mars/Base" }],
    ["an abbreviation tz", { tz: "PST" }],
    ["an empty userIds", { userIds: " , " }],
    ["a repeated parameter", { minMinutes: ["30", "60"] }],
    ["a nested parameter", { userIds: { a: "1" } }],
  ])("rejects %s", (_label, q) => {
    expect(parse(q)).toHaveProperty("error");
  });

  it("allows 60 days (plus an hour for a DST change), and hours 0 to 24", () => {
    expect(parse({ from: "2030-01-01T00:00:00Z", to: "2030-03-02T00:00:00Z" })).toHaveProperty("query");
    // Sep 20 to Nov 19 2026 in Los Angeles: 60 local days, 60 days + 1 hour in UTC
    expect(parse({ from: "2026-09-20T07:00:00Z", to: "2026-11-19T08:00:00Z" })).toHaveProperty("query");
    expect(parse({ startHour: "0", endHour: "24", tz: "UTC" })).toHaveProperty("query");
  });
});
