import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";

// GET /api/groups/:id/overlaps with the database mocked. The overlap maths itself is
// covered in services/overlap.test.ts; this checks access, validation and the query.
const prismaMock = vi.hoisted(() => ({
  groupMember: { findUnique: vi.fn(), findMany: vi.fn() },
  availabilityBlock: { findMany: vi.fn() },
}));
vi.mock("../db", () => ({ prisma: prismaMock }));
vi.mock("../bot/presence", () => ({ getPresence: vi.fn() }));

import groupsRouter from "./groups";
import { errorHandler } from "../middleware/errors";

const GROUP = "g1";
const MEMBERS = ["u1", "u2", "u3"];

let server: Server;
let baseUrl: string;

beforeAll(async () => {
  const app = express();
  app.use((req, res, next) => {
    res.locals.userId = req.header("x-user") ?? "u1";
    next();
  });
  app.use("/api/groups", groupsRouter);
  app.use(errorHandler);
  await new Promise<void>((resolve) => {
    server = app.listen(0, resolve);
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/groups`;
});

afterAll(() => {
  server.close();
});

beforeEach(() => {
  vi.resetAllMocks();
  prismaMock.groupMember.findUnique.mockImplementation(async ({ where }) =>
    where.groupId_userId.groupId === GROUP && MEMBERS.includes(where.groupId_userId.userId) ? { role: "MEMBER" } : null
  );
  prismaMock.groupMember.findMany.mockResolvedValue(MEMBERS.map((userId) => ({ userId })));
  prismaMock.availabilityBlock.findMany.mockResolvedValue([]);
});

const get = (query: Record<string, string> = {}, user = "u1", group = GROUP) =>
  fetch(`${baseUrl}/${group}/overlaps?${new URLSearchParams(query)}`, { headers: { "x-user": user } });
const blockQuery = () => prismaMock.availabilityBlock.findMany.mock.calls[0][0];

describe("GET /api/groups/:id/overlaps", () => {
  it("returns 404 for non-members without loading anything", async () => {
    expect((await get({}, "outsider")).status).toBe(404);
    expect((await get({}, "u1", "other-group")).status).toBe(404);
    expect(prismaMock.groupMember.findMany).not.toHaveBeenCalled();
    expect(prismaMock.availabilityBlock.findMany).not.toHaveBeenCalled();
  });

  it("checks membership before validating, so non-members learn nothing", async () => {
    expect((await get({ minMinutes: "nope" }, "outsider")).status).toBe(404);
  });

  it("loads only the requested members' blocks in the search window, in one query", async () => {
    const res = await get({
      userIds: "u1,u3",
      from: "2099-01-01T00:00:00.000Z",
      to: "2099-01-08T00:00:00.000Z",
      category: "MOVIE",
    });
    expect(res.status).toBe(200);
    expect(prismaMock.availabilityBlock.findMany).toHaveBeenCalledOnce();
    expect(blockQuery().where).toEqual({
      userId: { in: ["u1", "u3"] },
      startsAt: { lt: new Date("2099-01-08T00:00:00.000Z") },
      endsAt: { gt: new Date("2099-01-01T00:00:00.000Z") },
      OR: [{ kind: "BUSY" }, { category: "MOVIE" }],
    });
  });

  it("defaults to every member, from now for 14 days, any category", async () => {
    const before = Date.now();
    await get();
    const { where } = blockQuery();
    expect(where.userId).toEqual({ in: MEMBERS });
    expect(where).not.toHaveProperty("OR");
    const start = where.endsAt.gt.getTime();
    expect(start).toBeGreaterThanOrEqual(before);
    expect(where.startsAt.lt.getTime() - start).toBe(14 * 24 * 60 * 60 * 1000);
  });

  it("never loads past blocks, even when from is in the past", async () => {
    const before = Date.now();
    await get({ from: "2000-01-01T00:00:00.000Z", to: "2000-01-10T00:00:00.000Z" });
    expect(blockQuery().where.endsAt.gt.getTime()).toBeGreaterThanOrEqual(before);
  });

  it("returns windows with who is free and missing in partial mode", async () => {
    prismaMock.availabilityBlock.findMany.mockResolvedValue([
      { userId: "u1", kind: "AVAILABLE", category: "GAMING", startsAt: new Date("2099-01-01T10:00:00Z"), endsAt: new Date("2099-01-01T12:00:00Z") },
      { userId: "u2", kind: "AVAILABLE", category: "GAMING", startsAt: new Date("2099-01-01T11:00:00Z"), endsAt: new Date("2099-01-01T13:00:00Z") },
      { userId: "u2", kind: "BUSY", category: "OTHER", startsAt: new Date("2099-01-01T11:00:00Z"), endsAt: new Date("2099-01-01T11:30:00Z") },
    ]);
    const res = await get({
      from: "2099-01-01T00:00:00.000Z",
      to: "2099-01-02T00:00:00.000Z",
      minMembers: "2",
      userIds: "u1,u2,u3",
    });
    expect(await res.json()).toEqual([
      {
        startsAt: "2099-01-01T11:30:00.000Z",
        endsAt: "2099-01-01T12:00:00.000Z",
        freeUserIds: ["u1", "u2"],
        missingUserIds: ["u3"],
      },
    ]);
  });

  it("applies daily hours in the given timezone", async () => {
    prismaMock.availabilityBlock.findMany.mockResolvedValue([
      { userId: "u1", kind: "AVAILABLE", category: "GAMING", startsAt: new Date("2099-01-01T00:00:00Z"), endsAt: new Date("2099-01-02T00:00:00Z") },
    ]);
    const res = await get({
      userIds: "u1",
      from: "2099-01-01T00:00:00.000Z",
      to: "2099-01-02T00:00:00.000Z",
      startHour: "9",
      endHour: "17",
      tz: "Asia/Tokyo",
    });
    // 9 AM-5 PM JST (UTC+9) is 00:00-08:00Z
    expect((await res.json()).map((w: { startsAt: string; endsAt: string }) => [w.startsAt, w.endsAt])).toEqual([
      ["2099-01-01T00:00:00.000Z", "2099-01-01T08:00:00.000Z"],
    ]);
  });

  it.each([
    ["an unknown category", { category: "PARTY" }],
    ["minMinutes over 24 hours", { minMinutes: "1441" }],
    ["a malformed from", { from: "soon" }],
    ["a range over 60 days", { from: "2099-01-01T00:00:00Z", to: "2099-03-15T00:00:00Z" }],
    ["hours without a timezone", { startHour: "9", endHour: "17" }],
    ["an invalid timezone", { startHour: "9", endHour: "17", tz: "Not/AZone" }],
    ["a negative buffer", { bufferMinutes: "-1" }],
    ["userIds with a non-member", { userIds: "u1,stranger" }],
    ["minMembers above the members searched", { userIds: "u1,u2", minMembers: "3" }],
    ["minMembers 0", { minMembers: "0" }],
  ])("rejects %s with 400", async (_label, query) => {
    const res = await get(query);
    expect(res.status).toBe(400);
    expect(typeof (await res.json()).error).toBe("string");
    expect(prismaMock.availabilityBlock.findMany).not.toHaveBeenCalled();
  });

  it("rejects a repeated parameter with 400", async () => {
    const res = await fetch(`${baseUrl}/${GROUP}/overlaps?minMinutes=30&minMinutes=60`, { headers: { "x-user": "u1" } });
    expect(res.status).toBe(400);
  });
});
