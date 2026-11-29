import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";

// The interactive transaction runs its callback against the same mock
const prismaMock = vi.hoisted(() => {
  const mock = {
    $executeRaw: vi.fn(),
    $transaction: vi.fn(),
    user: { findUnique: vi.fn() },
    availabilityBlock: {
      createManyAndReturn: vi.fn(),
      findFirst: vi.fn(),
      findMany: vi.fn(),
      deleteMany: vi.fn(),
      update: vi.fn(),
    },
  };
  return mock;
});
vi.mock("../db", () => ({ prisma: prismaMock }));

import availabilityRouter from "./availability";
import { errorHandler } from "../middleware/errors";

let server: Server;
let baseUrl: string;

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use((_req, res, next) => {
    res.locals.userId = "u1";
    next();
  });
  app.use("/api/availability", availabilityRouter);
  app.use(errorHandler);
  await new Promise<void>((resolve) => {
    server = app.listen(0, resolve);
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/availability`;
});

afterAll(() => {
  server.close();
});

beforeEach(() => {
  vi.resetAllMocks();
  prismaMock.$transaction.mockImplementation(async (fn: (tx: unknown) => unknown) => fn(prismaMock));
  prismaMock.user.findUnique.mockResolvedValue({ timezone: "America/New_York" });
  prismaMock.availabilityBlock.findFirst.mockResolvedValue(null);
  prismaMock.availabilityBlock.createManyAndReturn.mockImplementation(async ({ data }) =>
    data.map((d: object, i: number) => ({ id: `b${i}`, ...d }))
  );
  prismaMock.availabilityBlock.update.mockImplementation(async ({ where, data }) => ({ id: where.id, ...data }));
});

const send = (method: string, path: string, body?: unknown) =>
  fetch(`${baseUrl}${path}`, {
    method,
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const bulk = (body: unknown) => send("POST", "/bulk", body);
const createdData = () => prismaMock.availabilityBlock.createManyAndReturn.mock.calls[0][0].data;
const iso = (d: Date | string) => new Date(d).toISOString();

const NY = "America/New_York";
// Thu Oct 29 2026, 7-10 PM EDT, and Fri Oct 30, 7-10 PM EDT. US clocks fall back Nov 1.
const thu = { startsAt: "2026-10-29T23:00:00.000Z", endsAt: "2026-10-30T02:00:00.000Z" };
const fri = { startsAt: "2026-10-30T23:00:00.000Z", endsAt: "2026-10-31T02:00:00.000Z" };

describe("POST /api/availability", () => {
  it("defaults to an AVAILABLE block", async () => {
    const res = await send("POST", "", { category: "GAMING", ...thu, note: " ranked " });
    expect(res.status).toBe(201);
    expect(createdData()).toEqual([
      { kind: "AVAILABLE", category: "GAMING", startsAt: new Date(thu.startsAt), endsAt: new Date(thu.endsAt), note: "ranked", userId: "u1" },
    ]);
  });

  it("stores BUSY blocks with the placeholder category, ignoring the one sent", async () => {
    const res = await send("POST", "", { kind: "BUSY", category: "MOVIE", ...thu });
    expect(res.status).toBe(201);
    expect(createdData()[0]).toMatchObject({ kind: "BUSY", category: "OTHER" });
  });

  it("allows a BUSY block without any category", async () => {
    expect((await send("POST", "", { kind: "BUSY", ...thu })).status).toBe(201);
  });

  it.each([
    ["an invalid kind", { kind: "MAYBE", category: "GAMING", ...thu }],
    ["an AVAILABLE block without a category", { kind: "AVAILABLE", ...thu }],
    ["end before start", { category: "GAMING", startsAt: thu.endsAt, endsAt: thu.startsAt }],
    ["a malformed date", { category: "GAMING", startsAt: "tonight", endsAt: thu.endsAt }],
    ["a block over 24 hours", { category: "GAMING", startsAt: thu.startsAt, endsAt: "2026-10-31T00:00:00.000Z" }],
    ["a note over 200 characters", { category: "GAMING", ...thu, note: "x".repeat(201) }],
  ])("rejects %s with 400", async (_label, body) => {
    const res = await send("POST", "", body);
    expect(res.status).toBe(400);
    expect(typeof (await res.json()).error).toBe("string");
    expect(prismaMock.availabilityBlock.createManyAndReturn).not.toHaveBeenCalled();
  });

  it("rejects overlapping a stored block of the same kind with 409", async () => {
    prismaMock.availabilityBlock.findFirst.mockResolvedValue({ kind: "AVAILABLE" });
    const res = await send("POST", "", { category: "GAMING", ...thu });
    expect(res.status).toBe(409);
    expect(prismaMock.availabilityBlock.createManyAndReturn).not.toHaveBeenCalled();
    // Only this user's blocks of the same kind that actually intersect are checked
    const { where } = prismaMock.availabilityBlock.findFirst.mock.calls[0][0];
    expect(where.userId).toBe("u1");
    expect(where.OR).toEqual([
      { kind: "AVAILABLE", startsAt: { lt: new Date(thu.endsAt) }, endsAt: { gt: new Date(thu.startsAt) } },
    ]);
  });

  it("takes a per-user lock before checking for overlaps", async () => {
    await send("POST", "", { kind: "BUSY", ...thu });
    expect(prismaMock.$executeRaw).toHaveBeenCalledOnce();
    expect(prismaMock.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(
      prismaMock.availabilityBlock.findFirst.mock.invocationCallOrder[0]
    );
  });
});

describe("POST /api/availability/bulk", () => {
  it("creates a weekly series sharing one new seriesId, numbered by start time", async () => {
    const res = await bulk({ category: "GAMING", note: " raids ", slots: [fri, thu], weeks: 3, timezone: NY });

    expect(res.status).toBe(201);
    expect(prismaMock.availabilityBlock.createManyAndReturn).toHaveBeenCalledOnce();
    expect(prismaMock.$transaction).toHaveBeenCalledOnce();
    const data = createdData();
    expect(data).toHaveLength(6);
    const seriesIds = new Set(data.map((d: { seriesId: string }) => d.seriesId));
    expect(seriesIds.size).toBe(1);
    expect([...seriesIds][0]).toMatch(/^[0-9a-f-]{36}$/);
    expect(data.map((d: { seriesIndex: number }) => d.seriesIndex)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(data.every((d: { userId: string; kind: string; category: string; note: string }) =>
      d.userId === "u1" && d.kind === "AVAILABLE" && d.category === "GAMING" && d.note === "raids")).toBe(true);
    const starts = (await res.json()).map((b: { startsAt: string }) => b.startsAt);
    expect(starts).toEqual([...starts].sort());
  });

  it("uses a new seriesId for every series", async () => {
    await bulk({ category: "GAMING", slots: [thu], weeks: 2, timezone: NY });
    await bulk({ category: "GAMING", slots: [fri], weeks: 2, timezone: NY });
    const [a, b] = prismaMock.availabilityBlock.createManyAndReturn.mock.calls.map((c) => c[0].data[0].seriesId);
    expect(a).not.toBe(b);
  });

  it("keeps 7 PM local across the US fall-back change", async () => {
    await bulk({ category: "GAMING", slots: [thu], weeks: 3, timezone: NY });
    // 7-10 PM EDT is 23:00-02:00Z; after Nov 1, 7-10 PM EST is 00:00-03:00Z
    expect(createdData().map((d: { startsAt: Date; endsAt: Date }) => [iso(d.startsAt), iso(d.endsAt)])).toEqual([
      ["2026-10-29T23:00:00.000Z", "2026-10-30T02:00:00.000Z"],
      ["2026-11-06T00:00:00.000Z", "2026-11-06T03:00:00.000Z"],
      ["2026-11-13T00:00:00.000Z", "2026-11-13T03:00:00.000Z"],
    ]);
  });

  it("keeps 7 PM local across the US spring-forward change", async () => {
    // Thu Mar 5 2026, 7 PM EST = 00:00Z Mar 6; clocks spring forward Mar 8
    await bulk({ category: "GAMING", slots: [{ startsAt: "2026-03-06T00:00:00.000Z", endsAt: "2026-03-06T02:00:00.000Z" }], weeks: 2, timezone: NY });
    expect(createdData().map((d: { startsAt: Date }) => iso(d.startsAt))).toEqual([
      "2026-03-06T00:00:00.000Z",
      "2026-03-12T23:00:00.000Z",
    ]);
  });

  it("repeats in the timezone sent, not the saved one", async () => {
    // Europe/London falls back Oct 25 2026: 7 PM BST (18:00Z) -> 7 PM GMT (19:00Z)
    await bulk({ category: "GAMING", slots: [{ startsAt: "2026-10-22T18:00:00.000Z", endsAt: "2026-10-22T20:00:00.000Z" }], weeks: 2, timezone: "Europe/London" });
    expect(createdData().map((d: { startsAt: Date }) => iso(d.startsAt))).toEqual([
      "2026-10-22T18:00:00.000Z",
      "2026-10-29T19:00:00.000Z",
    ]);
    expect(prismaMock.user.findUnique).not.toHaveBeenCalled();
  });

  it("does not make a series for a single week", async () => {
    await bulk({ category: "TALKING", slots: [thu, fri], weeks: 1, timezone: NY });
    const data = createdData();
    expect(data).toHaveLength(2);
    expect(data.every((d: object) => !("seriesId" in d))).toBe(true);
  });

  it("creates busy series without a category", async () => {
    await bulk({ kind: "BUSY", slots: [thu], weeks: 2, timezone: NY });
    expect(createdData().every((d: { kind: string; category: string }) => d.kind === "BUSY" && d.category === "OTHER")).toBe(true);
  });

  it("allows the maximum of 7 slots x 12 weeks", async () => {
    const slots = Array.from({ length: 7 }, (_, i) => ({
      startsAt: new Date(Date.parse(thu.startsAt) + i * 86_400_000).toISOString(),
      endsAt: new Date(Date.parse(thu.endsAt) + i * 86_400_000).toISOString(),
    }));
    const res = await bulk({ category: "GAMING", slots, weeks: 12, timezone: NY });
    expect(res.status).toBe(201);
    expect(createdData()).toHaveLength(84);
  });

  it.each([
    ["an invalid category", { category: "PARTY", slots: [thu], weeks: 1, timezone: NY }],
    ["an invalid kind", { kind: "FREE", category: "GAMING", slots: [thu], weeks: 1, timezone: NY }],
    ["missing weeks", { category: "GAMING", slots: [thu], timezone: NY }],
    ["0 weeks", { category: "GAMING", slots: [thu], weeks: 0, timezone: NY }],
    ["13 weeks", { category: "GAMING", slots: [thu], weeks: 13, timezone: NY }],
    ["fractional weeks", { category: "GAMING", slots: [thu], weeks: 1.5, timezone: NY }],
    ["string weeks", { category: "GAMING", slots: [thu], weeks: "2", timezone: NY }],
    ["a missing timezone", { category: "GAMING", slots: [thu], weeks: 2 }],
    ["an unknown timezone", { category: "GAMING", slots: [thu], weeks: 2, timezone: "Mars/Olympus" }],
    ["an abbreviation timezone", { category: "GAMING", slots: [thu], weeks: 2, timezone: "EST" }],
    ["no slots", { category: "GAMING", slots: [], weeks: 1, timezone: NY }],
    ["slots not an array", { category: "GAMING", slots: thu, weeks: 1, timezone: NY }],
    ["more than 7 slots", { category: "GAMING", slots: Array(8).fill(thu), weeks: 1, timezone: NY }],
    ["a slot ending before it starts", { category: "GAMING", slots: [{ startsAt: thu.endsAt, endsAt: thu.startsAt }], weeks: 1, timezone: NY }],
    ["a malformed slot", { category: "GAMING", slots: [{ startsAt: "soon", endsAt: thu.endsAt }], weeks: 1, timezone: NY }],
    ["a slot over 24 hours", { category: "GAMING", slots: [{ startsAt: thu.startsAt, endsAt: "2026-10-31T00:00:00.000Z" }], weeks: 1, timezone: NY }],
    ["a non-text note", { category: "GAMING", slots: [thu], note: 5, weeks: 1, timezone: NY }],
  ])("rejects %s with 400", async (_label, body) => {
    expect((await bulk(body)).status).toBe(400);
    expect(prismaMock.availabilityBlock.createManyAndReturn).not.toHaveBeenCalled();
  });

  it("rejects slots that overlap each other with 409, before touching the database", async () => {
    const res = await bulk({ category: "GAMING", slots: [thu, thu], weeks: 2, timezone: NY });
    expect(res.status).toBe(409);
    expect(prismaMock.$transaction).not.toHaveBeenCalled();
  });

  it("allows free and busy to overlap, but checks each against its own kind", async () => {
    const res = await bulk({ kind: "BUSY", slots: [thu], weeks: 2, timezone: NY });
    expect(res.status).toBe(201);
    const { where } = prismaMock.availabilityBlock.findFirst.mock.calls[0][0];
    expect(where.OR.every((c: { kind: string }) => c.kind === "BUSY")).toBe(true);
  });

  it("rejects a series where any week overlaps a stored block, creating nothing", async () => {
    prismaMock.availabilityBlock.findFirst.mockResolvedValue({ kind: "AVAILABLE" });
    const res = await bulk({ category: "GAMING", slots: [thu], weeks: 4, timezone: NY });
    expect(res.status).toBe(409);
    expect(prismaMock.availabilityBlock.findFirst.mock.calls[0][0].where.OR).toHaveLength(4);
    expect(prismaMock.availabilityBlock.createManyAndReturn).not.toHaveBeenCalled();
  });
});

// A stored 3-week series; week 2 is after the fall-back change
const SERIES = "series-1";
const seriesBlocks = [
  { id: "s0", userId: "u1", kind: "AVAILABLE", category: "GAMING", note: "raids", seriesId: SERIES, seriesIndex: 0, startsAt: new Date("2026-10-29T23:00:00.000Z"), endsAt: new Date("2026-10-30T02:00:00.000Z") },
  { id: "s1", userId: "u1", kind: "AVAILABLE", category: "GAMING", note: "raids", seriesId: SERIES, seriesIndex: 1, startsAt: new Date("2026-11-06T00:00:00.000Z"), endsAt: new Date("2026-11-06T03:00:00.000Z") },
  { id: "s2", userId: "u1", kind: "AVAILABLE", category: "GAMING", note: "raids", seriesId: SERIES, seriesIndex: 2, startsAt: new Date("2026-11-13T00:00:00.000Z"), endsAt: new Date("2026-11-13T03:00:00.000Z") },
];
const single = { ...seriesBlocks[0], id: "x1", seriesId: null, seriesIndex: null };

// findFirst finds the block only when it's owned by the requesting user, like the real query
function storeHas(...blocks: typeof seriesBlocks) {
  prismaMock.availabilityBlock.findFirst.mockImplementation(async ({ where }) => {
    if (where.OR) return null; // overlap check: no clashes
    return blocks.find((b) => b.id === where.id && b.userId === where.userId) ?? null;
  });
}

describe("DELETE /api/availability/:id", () => {
  beforeEach(() => {
    prismaMock.availabilityBlock.deleteMany.mockResolvedValue({ count: 2 });
  });

  it("defaults to deleting only this block", async () => {
    storeHas(seriesBlocks[1]);
    prismaMock.availabilityBlock.deleteMany.mockResolvedValue({ count: 1 });
    const res = await send("DELETE", "/s1");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ deleted: 1 });
    expect(prismaMock.availabilityBlock.deleteMany).toHaveBeenCalledWith({ where: { id: "s1", userId: "u1" } });
  });

  it("scope=future deletes this and later blocks in the series", async () => {
    storeHas(seriesBlocks[1]);
    const res = await send("DELETE", "/s1?scope=future");
    expect(await res.json()).toEqual({ deleted: 2 });
    expect(prismaMock.availabilityBlock.deleteMany).toHaveBeenCalledWith({
      where: { userId: "u1", seriesId: SERIES, startsAt: { gte: seriesBlocks[1].startsAt } },
    });
  });

  it("scope=series deletes the whole series", async () => {
    storeHas(seriesBlocks[1]);
    prismaMock.availabilityBlock.deleteMany.mockResolvedValue({ count: 3 });
    const res = await send("DELETE", "/s1?scope=series");
    expect(await res.json()).toEqual({ deleted: 3 });
    expect(prismaMock.availabilityBlock.deleteMany).toHaveBeenCalledWith({ where: { userId: "u1", seriesId: SERIES } });
  });

  it("treats future/series on a block outside a series as just that block", async () => {
    storeHas(single);
    await send("DELETE", "/x1?scope=series");
    expect(prismaMock.availabilityBlock.deleteMany).toHaveBeenCalledWith({ where: { id: "x1", userId: "u1" } });
  });

  it.each(["one", "future", "series"])("returns 404 for another user's block (scope=%s) and deletes nothing", async (scope) => {
    storeHas({ ...seriesBlocks[0], userId: "u2" });
    const res = await send("DELETE", `/s0?scope=${scope}`);
    expect(res.status).toBe(404);
    expect(prismaMock.availabilityBlock.findFirst).toHaveBeenCalledWith({ where: { id: "s0", userId: "u1" } });
    expect(prismaMock.availabilityBlock.deleteMany).not.toHaveBeenCalled();
  });

  it("rejects an unknown scope", async () => {
    expect((await send("DELETE", "/s0?scope=everything")).status).toBe(400);
    expect(prismaMock.availabilityBlock.deleteMany).not.toHaveBeenCalled();
  });
});

describe("PUT /api/availability/:id", () => {
  it("edits only this block by default", async () => {
    storeHas(seriesBlocks[1]);
    prismaMock.availabilityBlock.findMany.mockResolvedValue([seriesBlocks[1]]);
    const res = await send("PUT", "/s1", { note: "  casual  ", startsAt: "2026-11-06T01:00:00.000Z" });
    expect(res.status).toBe(200);
    expect(prismaMock.availabilityBlock.findMany.mock.calls[0][0].where).toEqual({ id: "s1", userId: "u1" });
    expect(prismaMock.availabilityBlock.update).toHaveBeenCalledOnce();
    expect(prismaMock.availabilityBlock.update.mock.calls[0][0]).toMatchObject({
      where: { id: "s1" },
      data: { note: "casual", startsAt: new Date("2026-11-06T01:00:00.000Z"), endsAt: seriesBlocks[1].endsAt },
    });
  });

  it("scope=series shifts every block by the same local-time offset across DST", async () => {
    storeHas(seriesBlocks[0]);
    prismaMock.availabilityBlock.findMany.mockResolvedValue(seriesBlocks);
    // Move week 0 from 7-10 PM EDT to 8-10 PM EDT
    const res = await send("PUT", "/s0?scope=series", { startsAt: "2026-10-30T00:00:00.000Z", timezone: NY });
    expect(res.status).toBe(200);
    expect(prismaMock.availabilityBlock.findMany.mock.calls[0][0].where).toEqual({ userId: "u1", seriesId: SERIES });
    const updates = prismaMock.availabilityBlock.update.mock.calls.map(([{ where, data }]) => [where.id, iso(data.startsAt), iso(data.endsAt)]);
    // Later weeks stay at 8-10 PM local, which is EST (UTC-5) after Nov 1
    expect(updates).toEqual([
      ["s0", "2026-10-30T00:00:00.000Z", "2026-10-30T02:00:00.000Z"],
      ["s1", "2026-11-06T01:00:00.000Z", "2026-11-06T03:00:00.000Z"],
      ["s2", "2026-11-13T01:00:00.000Z", "2026-11-13T03:00:00.000Z"],
    ]);
  });

  it("scope=future limits the edit to this and later blocks, using my saved timezone by default", async () => {
    storeHas(seriesBlocks[1]);
    prismaMock.availabilityBlock.findMany.mockResolvedValue(seriesBlocks.slice(1));
    const res = await send("PUT", "/s1?scope=future", { kind: "BUSY", endsAt: "2026-11-06T04:00:00.000Z" });
    expect(res.status).toBe(200);
    expect(prismaMock.availabilityBlock.findMany.mock.calls[0][0].where).toEqual({
      userId: "u1",
      seriesId: SERIES,
      startsAt: { gte: seriesBlocks[1].startsAt },
    });
    expect(prismaMock.user.findUnique).toHaveBeenCalled();
    const data = prismaMock.availabilityBlock.update.mock.calls.map(([{ data }]) => data);
    expect(data.map((d) => [d.kind, d.category, iso(d.endsAt)])).toEqual([
      ["BUSY", "OTHER", "2026-11-06T04:00:00.000Z"],
      ["BUSY", "OTHER", "2026-11-13T04:00:00.000Z"],
    ]);
  });

  it("excludes the edited blocks from the overlap check", async () => {
    storeHas(seriesBlocks[0]);
    prismaMock.availabilityBlock.findMany.mockResolvedValue(seriesBlocks);
    await send("PUT", "/s0?scope=series", { note: "x" });
    const overlapCall = prismaMock.availabilityBlock.findFirst.mock.calls.find(([{ where }]) => where.OR)!;
    expect(overlapCall[0].where.id).toEqual({ notIn: ["s0", "s1", "s2"] });
  });

  it("rejects moving onto another block of the same kind with 409", async () => {
    prismaMock.availabilityBlock.findFirst.mockImplementation(async ({ where }) =>
      where.OR ? { kind: "AVAILABLE" } : single
    );
    prismaMock.availabilityBlock.findMany.mockResolvedValue([single]);
    expect((await send("PUT", "/x1", { startsAt: "2026-10-29T22:00:00.000Z" })).status).toBe(409);
    expect(prismaMock.availabilityBlock.update).not.toHaveBeenCalled();
  });

  it("returns 404 for another user's block", async () => {
    storeHas({ ...single, userId: "u2" });
    const res = await send("PUT", "/x1?scope=series", { note: "mine now" });
    expect(res.status).toBe(404);
    expect(prismaMock.availabilityBlock.update).not.toHaveBeenCalled();
  });

  it.each([
    ["end before start", { endsAt: "2026-10-29T22:00:00.000Z" }],
    ["a block over 24 hours", { endsAt: "2026-10-31T00:00:00.000Z" }],
    ["a malformed date", { startsAt: "later" }],
    ["an invalid kind", { kind: "SOMETIMES" }],
    ["an invalid category", { category: "NAPPING" }],
    ["an invalid timezone", { note: "x", timezone: "Nowhere" }],
    ["an empty body", {}],
  ])("rejects %s with 400", async (_label, body) => {
    storeHas(single);
    prismaMock.availabilityBlock.findMany.mockResolvedValue([single]);
    expect((await send("PUT", "/x1", body)).status).toBe(400);
    expect(prismaMock.availabilityBlock.update).not.toHaveBeenCalled();
  });

  it("requires a category when turning a busy block into a free one", async () => {
    const busy = { ...single, kind: "BUSY", category: "OTHER" };
    storeHas(busy);
    prismaMock.availabilityBlock.findMany.mockResolvedValue([busy]);
    expect((await send("PUT", "/x1", { kind: "AVAILABLE" })).status).toBe(400);
    expect((await send("PUT", "/x1", { kind: "AVAILABLE", category: "MOVIE" })).status).toBe(200);
  });
});
