import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import jwt from "jsonwebtoken";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";

// Sweeps every route that takes a group, event or availability id, through the real app
// (auth, CSRF, validation, routers), as a user who doesn't belong. Each must answer 404,
// exactly like a missing id, and must not write anything.
vi.hoisted(() => {
  process.env.JWT_SECRET = "test-jwt-secret";
  process.env.TOKEN_ENCRYPTION_KEY = "test-encryption-key";
  process.env.CLIENT_URL = "http://app.test";
});

const prismaMock = vi.hoisted(() => {
  const mock: Record<string, Record<string, ReturnType<typeof vi.fn>> | ReturnType<typeof vi.fn>> = {
    $transaction: vi.fn(),
    $executeRaw: vi.fn(),
    user: { findUnique: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
    group: { findUnique: vi.fn(), findMany: vi.fn(), create: vi.fn(), update: vi.fn() },
    groupMember: { findUnique: vi.fn(), findMany: vi.fn(), upsert: vi.fn() },
    event: { findUnique: vi.fn(), findMany: vi.fn(), create: vi.fn(), update: vi.fn(), delete: vi.fn() },
    eventRsvp: { upsert: vi.fn() },
    meetingChannel: { findUnique: vi.fn(), findMany: vi.fn(), create: vi.fn(), deleteMany: vi.fn() },
    availabilityBlock: {
      findFirst: vi.fn(),
      findMany: vi.fn(),
      createManyAndReturn: vi.fn(),
      update: vi.fn(),
      deleteMany: vi.fn(),
    },
  };
  return mock;
});
vi.mock("../db", () => ({ prisma: prismaMock }));
vi.mock("../bot/client", () => ({ getBot: () => null }));
vi.mock("../bot/presence", () => ({ getPresence: vi.fn(() => new Map()) }));
vi.mock("../bot/announcements", () => ({ announceEvent: vi.fn() }));
vi.mock("../services/reminderSync", () => ({
  syncReminder: vi.fn(),
  recomputeEventReminders: vi.fn(),
  recomputeUserReminders: vi.fn(),
}));

import app from "../app";

const GROUP = "group1";
const EVENT = "event1";
const BLOCK = "block1";
const OWNER = "owner";
const OUTSIDER = "outsider";
const SNOWFLAKE = "444444444444444444";

let server: Server;
let base: string;

beforeAll(async () => {
  await new Promise<void>((resolve) => {
    server = app.listen(0, resolve);
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => {
  server.close();
});

const m = prismaMock as unknown as Record<string, Record<string, ReturnType<typeof vi.fn>>> & {
  $transaction: ReturnType<typeof vi.fn>;
};

beforeEach(() => {
  vi.resetAllMocks();
  m.$transaction.mockImplementation(async (fn: (tx: unknown) => unknown) => fn(prismaMock));
  m.user.findUnique.mockResolvedValue({ tokenVersion: 0, timezone: "UTC", discordId: "1" });
  // Only OWNER belongs to GROUP
  m.groupMember.findUnique.mockImplementation(async ({ where }) =>
    where.groupId_userId.userId === OWNER && where.groupId_userId.groupId === GROUP
      ? { role: "OWNER", group: { id: GROUP, type: "DISCORD_SERVER", discordGuildId: SNOWFLAKE, members: [] } }
      : null
  );
  m.event.findUnique.mockResolvedValue({ id: EVENT, groupId: GROUP, creatorId: OWNER, startsAt: new Date(), endsAt: new Date() });
  // OWNER's block: queries scoped to another user find nothing, as in the database
  m.availabilityBlock.findFirst.mockImplementation(async ({ where }) =>
    where.id === BLOCK && where.userId === OWNER ? { id: BLOCK, userId: OWNER, seriesId: null } : null
  );
});

function call(method: string, path: string, user: string, body?: unknown) {
  return fetch(`${base}${path}`, {
    method,
    headers: {
      Cookie: `token=${jwt.sign({ userId: user, v: 0 }, process.env.JWT_SECRET!)}`,
      "Content-Type": "application/json",
      Origin: "http://app.test",
      "X-Requested-With": "XMLHttpRequest",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

const future = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString();

// [method, path, valid body] for every route keyed by someone else's id
const ROUTES: [string, string, unknown?][] = [
  ["GET", `/api/groups/${GROUP}`],
  ["GET", `/api/groups/${GROUP}/presence`],
  ["GET", `/api/groups/${GROUP}/overlaps`],
  ["GET", `/api/groups/${GROUP}/meeting-channels`],
  ["POST", `/api/groups/${GROUP}/meeting-channels`, { channelId: SNOWFLAKE }],
  ["DELETE", `/api/groups/${GROUP}/meeting-channels/${SNOWFLAKE}`],
  ["GET", `/api/groups/${GROUP}/voice-channels`],
  ["GET", `/api/groups/${GROUP}/text-channels`],
  ["PUT", `/api/groups/${GROUP}/announcement-channel`, { channelId: null }],
  ["GET", `/api/groups/${GROUP}/events`],
  ["POST", `/api/groups/${GROUP}/events`, { title: "Raid", category: "GAMING", startsAt: future(1), endsAt: future(2) }],
  ["PUT", `/api/events/${EVENT}/rsvp`, { status: "GOING" }],
  ["PATCH", `/api/events/${EVENT}`, { startsAt: future(3), endsAt: future(4) }],
  ["DELETE", `/api/events/${EVENT}`],
  ["PUT", `/api/availability/${BLOCK}`, { note: "mine now" }],
  ["PUT", `/api/availability/${BLOCK}?scope=series`, { note: "mine now" }],
  ["DELETE", `/api/availability/${BLOCK}`],
  ["DELETE", `/api/availability/${BLOCK}?scope=future`],
  ["DELETE", `/api/availability/${BLOCK}?scope=series`],
];

const WRITES: [string, string][] = [
  ["group", "create"],
  ["group", "update"],
  ["groupMember", "upsert"],
  ["event", "create"],
  ["event", "update"],
  ["event", "delete"],
  ["eventRsvp", "upsert"],
  ["meetingChannel", "create"],
  ["meetingChannel", "deleteMany"],
  ["availabilityBlock", "createManyAndReturn"],
  ["availabilityBlock", "update"],
  ["availabilityBlock", "deleteMany"],
];

describe("non-members and other users get 404 and change nothing", () => {
  it.each(ROUTES)("%s %s", async (method, path, body) => {
    const res = await call(method, path, OUTSIDER, body);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "Not found" });
    for (const [model, fn] of WRITES) expect(m[model][fn], `${model}.${fn}`).not.toHaveBeenCalled();
    // Nothing is read for the group's members either
    expect(m.availabilityBlock.findMany).not.toHaveBeenCalled();
  });

  it("looks up availability blocks only within the requester's own blocks", async () => {
    await call("DELETE", `/api/availability/${BLOCK}?scope=series`, OUTSIDER);
    expect(m.availabilityBlock.findFirst).toHaveBeenCalledWith({ where: { id: BLOCK, userId: OUTSIDER } });
  });
});

describe("the sweep isn't vacuous", () => {
  // The same requests as a member reach the routes (any status but the outsider's 404)
  it.each(ROUTES.filter(([, path]) => path.includes(GROUP) && !path.includes("channels")))(
    "%s %s works for a member",
    async (method, path, body) => {
      m.groupMember.findMany.mockResolvedValue([{ userId: OWNER }]);
      m.group.findUnique.mockResolvedValue({ id: GROUP, members: [], discordGuildId: null });
      m.event.findMany.mockResolvedValue([]);
      m.availabilityBlock.findMany.mockResolvedValue([]);
      m.event.create.mockImplementation(async ({ data }) => ({ ...data, id: EVENT, creator: { id: OWNER, username: "o" }, rsvps: [] }));
      const res = await call(method, path, OWNER, body);
      expect(res.status).toBeLessThan(400);
    }
  );
});

describe("ids in bodies and queries", () => {
  it("rejects overlap userIds outside the group", async () => {
    m.groupMember.findMany.mockResolvedValue([{ userId: OWNER }]);
    const res = await call("GET", `/api/groups/${GROUP}/overlaps?userIds=${OWNER},${OUTSIDER}`, OWNER);
    expect(res.status).toBe(400);
    expect(m.availabilityBlock.findMany).not.toHaveBeenCalled();
  });

  it("rejects an event voice channel that isn't one of the group's", async () => {
    m.meetingChannel.findUnique.mockResolvedValue(null);
    const res = await call("POST", `/api/groups/${GROUP}/events`, OWNER, {
      title: "Raid",
      category: "GAMING",
      startsAt: future(1),
      endsAt: future(2),
      voiceChannelId: SNOWFLAKE,
    });
    expect(res.status).toBe(400);
    expect(m.meetingChannel.findUnique).toHaveBeenCalledWith({
      where: { groupId_channelId: { groupId: GROUP, channelId: SNOWFLAKE } },
    });
    expect(m.event.create).not.toHaveBeenCalled();
  });

  it("ignores a creatorId or userId smuggled into a body", async () => {
    m.meetingChannel.findUnique.mockResolvedValue(null);
    m.event.create.mockImplementation(async ({ data }) => ({ ...data, id: EVENT, creator: { id: OWNER, username: "o" }, rsvps: [] }));
    await call("POST", `/api/groups/${GROUP}/events`, OWNER, {
      title: "Raid",
      category: "GAMING",
      startsAt: future(1),
      endsAt: future(2),
      creatorId: OUTSIDER,
      groupId: "other-group",
    });
    const { data } = m.event.create.mock.calls[0][0];
    expect(data.creatorId).toBe(OWNER);
    expect(data.groupId).toBe(GROUP);
  });

  it("creates availability for the requester only, whatever userId the body claims", async () => {
    m.availabilityBlock.findFirst.mockResolvedValue(null);
    m.availabilityBlock.createManyAndReturn.mockImplementation(async ({ data }) => data);
    await call("POST", "/api/availability", OUTSIDER, { category: "GAMING", startsAt: future(1), endsAt: future(2), userId: OWNER });
    expect(m.availabilityBlock.createManyAndReturn.mock.calls[0][0].data[0].userId).toBe(OUTSIDER);
  });
});
