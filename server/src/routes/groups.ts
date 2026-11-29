import { Router } from "express";
import crypto from "node:crypto";
import { BlockKind, Category } from "@prisma/client";
import { prisma } from "../db";
import { parse, validIdParam } from "../middleware/validate";
import { createGroupBody, joinGroupBody } from "../schemas/groups";
import { memberBlockSelect, memberBlockView } from "../services/availability";
import { findOverlaps, parseOverlapQuery } from "../services/overlap";
import { statusSelect, withEffectiveStatus } from "../services/userStatus";
import { getPresence, type Presence } from "../bot/presence";

const router = Router();
router.param("id", validIdParam);

type PresenceMember = { userId: string; user: { discordId: string; showPresence: boolean } };

// userId -> live presence, or null for members who hide it. Callers must already have
// checked that the viewer is in the group, so presence only reaches co-members.
function memberPresence(members: PresenceMember[], guildId: string | null) {
  const visible = members.filter((m) => m.user.showPresence);
  const live = getPresence(
    visible.map((m) => m.user.discordId),
    { preferGuildId: guildId }
  );
  const out: Record<string, Presence | null> = {};
  for (const m of members) out[m.userId] = m.user.showPresence ? live.get(m.user.discordId)! : null;
  return out;
}

// My groups
router.get("/", async (_req, res) => {
  const memberships = await prisma.groupMember.findMany({
    where: { userId: res.locals.userId },
    include: { group: { include: { _count: { select: { members: true } } } } },
    orderBy: { joinedAt: "asc" },
  });
  res.json(
    memberships.map((m) => ({
      id: m.group.id,
      name: m.group.name,
      inviteCode: m.group.inviteCode,
      type: m.group.type,
      role: m.role,
      memberCount: m.group._count.members,
    }))
  );
});

// Create a group (creator becomes OWNER)
router.post("/", async (req, res) => {
  const { name } = parse(createGroupBody, req.body);
  const group = await prisma.group.create({
    data: {
      name,
      inviteCode: crypto.randomBytes(4).toString("hex").toUpperCase(),
      members: { create: { userId: res.locals.userId, role: "OWNER" } },
    },
    select: { id: true, name: true, inviteCode: true, type: true },
  });
  res.status(201).json(group);
});

// Join with an invite code
router.post("/join", async (req, res) => {
  const { code } = parse(joinGroupBody, req.body);
  const group = code ? await prisma.group.findUnique({ where: { inviteCode: code } }) : null;
  if (!group) {
    res.status(404).json({ error: "Invalid invite code" });
    return;
  }
  // Server groups are joined through Discord so membership is verified
  if (group.type === "DISCORD_SERVER") {
    res.status(400).json({ error: "Join Discord server groups from the Discord servers panel" });
    return;
  }
  await prisma.groupMember.upsert({
    where: { groupId_userId: { groupId: group.id, userId: res.locals.userId } },
    update: {},
    create: { groupId: group.id, userId: res.locals.userId },
  });
  res.json({ id: group.id, name: group.name });
});

// Group details: members plus their upcoming availability (members only)
router.get("/:id", async (req, res) => {
  const membership = await prisma.groupMember.findUnique({
    where: { groupId_userId: { groupId: req.params.id, userId: res.locals.userId } },
  });
  if (!membership) {
    res.status(404).json({ error: "Not found" });
    return;
  }
  const group = await prisma.group.findUnique({
    where: { id: req.params.id },
    include: {
      members: {
        include: {
          user: {
            select: {
              id: true,
              username: true,
              avatar: true,
              discordId: true,
              showPresence: true,
              ...statusSelect,
            },
          },
        },
      },
    },
  });
  if (!group) {
    res.status(404).json({ error: "Not found" });
    return;
  }
  const now = new Date();
  const presence = memberPresence(group.members, group.discordGuildId);
  const blocks = await prisma.availabilityBlock.findMany({
    where: {
      userId: { in: group.members.map((m) => m.userId) },
      endsAt: { gte: now },
    },
    select: memberBlockSelect,
    orderBy: { startsAt: "asc" },
  });
  res.json({
    id: group.id,
    name: group.name,
    inviteCode: group.inviteCode,
    type: group.type,
    discordGuildId: group.discordGuildId,
    announcementChannelId: group.announcementChannelId,
    role: membership.role,
    // user.status: their current status, or null if unset/expired
    // user.presence: live Discord presence, or null if they hide it
    members: group.members.map(({ user: { showPresence: _hidden, ...user }, ...m }) => ({
      ...m,
      user: { ...withEffectiveStatus(user, now), presence: presence[m.userId] },
    })),
    // Busy blocks show only as busy: no note or category
    blocks: blocks.map(memberBlockView),
  });
});

// Just the live presence map { userId: presence | null }, for polling (members only)
router.get("/:id/presence", async (req, res) => {
  const membership = await prisma.groupMember.findUnique({
    where: { groupId_userId: { groupId: req.params.id, userId: res.locals.userId } },
    include: {
      group: {
        select: {
          discordGuildId: true,
          members: {
            select: { userId: true, user: { select: { discordId: true, showPresence: true } } },
          },
        },
      },
    },
  });
  if (!membership) {
    res.status(404).json({ error: "Not found" });
    return;
  }
  res.json(memberPresence(membership.group.members, membership.group.discordGuildId));
});

// Shared free windows across members (members only)
// Query (all optional): category (Category or ALL), minMinutes (1-1440, default 30),
// from/to (ISO, default now to 14 days on, at most 60 days apart), userIds (comma-separated
// members, default everyone), minMembers (at least K of them free, default all),
// bufferMinutes (0-240, trimmed off each end), startHour (0-23) + endHour (1-24) + tz
// (IANA) to keep only those local hours each day. See services/overlap.ts.
router.get("/:id/overlaps", async (req, res) => {
  const membership = await prisma.groupMember.findUnique({
    where: { groupId_userId: { groupId: req.params.id, userId: res.locals.userId } },
  });
  if (!membership) {
    res.status(404).json({ error: "Not found" });
    return;
  }

  const now = new Date();
  const parsed = parseOverlapQuery(req.query, Object.values(Category), now);
  if ("error" in parsed) {
    res.status(400).json({ error: parsed.error });
    return;
  }
  const { userIds: requested, ...options } = parsed.query;

  const members = await prisma.groupMember.findMany({
    where: { groupId: req.params.id },
    select: { userId: true },
  });
  const memberSet = new Set(members.map((m) => m.userId));
  if (requested?.some((id) => !memberSet.has(id))) {
    res.status(400).json({ error: "userIds must all be members of this group" });
    return;
  }
  const userIds = requested ?? [...memberSet];
  if (options.minMembers !== undefined && options.minMembers > userIds.length) {
    res.status(400).json({ error: `minMembers can be at most the number of members searched (${userIds.length})` });
    return;
  }

  // Only the requested members' blocks that touch the search window
  const windowStart = options.from! > now ? options.from! : now;
  const blocks = await prisma.availabilityBlock.findMany({
    where: {
      userId: { in: userIds },
      startsAt: { lt: options.to },
      endsAt: { gt: windowStart },
      // Busy blocks count whatever the category, since they cut into free time
      ...(options.category !== "ALL" && {
        OR: [{ kind: BlockKind.BUSY }, { category: options.category as Category }],
      }),
    },
    select: { userId: true, kind: true, category: true, startsAt: true, endsAt: true },
  });

  const blocksByUser: Record<string, typeof blocks> = {};
  for (const b of blocks) (blocksByUser[b.userId] ??= []).push(b);

  res.json(findOverlaps(blocksByUser, userIds, { ...options, now }));
});

export default router;