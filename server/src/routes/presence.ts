import { createHmac, randomBytes } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { clientAddressKey, createLoginRateLimiter, editorsOnly, sameOriginOnly } from "../auth.js";
import { NAME_RE } from "./projects.js";

interface RouteOptions {
  /** Presence is kept for saved projects only, or anyone could make up names to fill the memory. */
  projectExists: (name: string) => boolean;
  readAccess?: "private" | "public";
  appBaseUrl?: string;
  /** A member that stops sending heartbeats disappears after this long. */
  memberTtlMs?: number;
  maxProjects?: number;
  maxMembersPerProject?: number;
  /** Over all projects, so that one visitor cannot take every place. */
  maxViewersPerAddress?: number;
  rateLimitMax?: number;
  now?: () => number;
}

interface PresenceBody {
  clientId?: unknown;
  name?: unknown;
  leave?: unknown;
}

interface Member {
  name: string | null;
  role: "editor" | "viewer";
  address: string;
  joinedAt: number;
  seenAt: number;
}

const DEFAULT_MEMBER_TTL_MS = 45_000;
const DEFAULT_MAX_PROJECTS = 500;
const DEFAULT_MAX_MEMBERS_PER_PROJECT = 50;
const DEFAULT_MAX_VIEWERS_PER_ADDRESS = 25;
const RATE_LIMIT_WINDOW_MS = 60_000;
/** Per IP. A heartbeat every 15 seconds leaves room for a whole office behind one address. */
const DEFAULT_RATE_LIMIT_MAX = 600;
const CLIENT_ID_RE = /^[A-Za-z0-9_-]{16,64}$/;
const MAX_NAME_LENGTH = 24;

function cleanName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const name = Array.from(value.slice(0, 256).replace(/[\p{C}\p{Z}]+/gu, " ").trim())
    .slice(0, MAX_NAME_LENGTH)
    .join("")
    .trim();
  return name || null;
}

/**
 * Who is looking at a project right now. Kept in memory only: this is one
 * process, and a restart is repaired by the next round of heartbeats.
 *
 * Responses never contain another browser's client id, which would let anyone
 * act as that member, or an email address.
 */
export function registerPresenceRoutes(
  app: FastifyInstance,
  {
    projectExists,
    readAccess = "private",
    appBaseUrl,
    memberTtlMs = DEFAULT_MEMBER_TTL_MS,
    maxProjects = DEFAULT_MAX_PROJECTS,
    maxMembersPerProject = DEFAULT_MAX_MEMBERS_PER_PROJECT,
    maxViewersPerAddress = DEFAULT_MAX_VIEWERS_PER_ADDRESS,
    rateLimitMax = DEFAULT_RATE_LIMIT_MAX,
    now = Date.now,
  }: RouteOptions,
): void {
  const projects = new Map<string, Map<string, Member>>();
  const idKey = randomBytes(32);
  const rateLimiter = createLoginRateLimiter({ windowMs: RATE_LIMIT_WINDOW_MS, maxAttempts: rateLimitMax, now });

  const publicId = (clientId: string) =>
    createHmac("sha256", idKey).update(clientId).digest("base64url").slice(0, 16);

  function dropExpired(project: string, members: Map<string, Member>): void {
    const oldest = now() - memberTtlMs;
    for (const [id, member] of members) {
      if (member.seenAt < oldest) members.delete(id);
    }
    if (members.size === 0) projects.delete(project);
  }

  function countViewersFrom(address: string): number {
    const oldest = now() - memberTtlMs;
    let count = 0;
    for (const members of projects.values()) {
      for (const member of members.values()) {
        if (member.address === address && member.role === "viewer" && member.seenAt >= oldest) count += 1;
      }
    }
    return count;
  }

  /** Whether a newcomer gets a place. An editor may take that of a viewer. */
  function makeRoom(members: Map<string, Member>, isEditor: boolean, address: string): boolean {
    if (!isEditor && countViewersFrom(address) >= maxViewersPerAddress) return false;
    if (members.size < maxMembersPerProject) return true;
    if (!isEditor) return false;
    let quietest: [string, Member] | undefined;
    for (const entry of members) {
      if (entry[1].role === "viewer" && (!quietest || entry[1].seenAt < quietest[1].seenAt)) quietest = entry;
    }
    return quietest !== undefined && members.delete(quietest[0]);
  }

  app.post<{ Params: { name: string }; Body: PresenceBody | null }>(
    "/presence/:name",
    {
      bodyLimit: 1024,
      onRequest: readAccess === "private"
        ? [sameOriginOnly(appBaseUrl), editorsOnly]
        : [sameOriginOnly(appBaseUrl)],
    },
    async (req, reply) => {
      const address = clientAddressKey(req.ip);
      if (!rateLimiter.check(address)) {
        return reply.code(429).send({ ok: false, error: "too many presence requests" });
      }

      const project = req.params.name;
      if (!NAME_RE.test(project)) {
        return reply.code(400).send({ ok: false, error: "invalid name" });
      }
      const body = req.body;
      if (!body || typeof body !== "object" || typeof body.clientId !== "string" || !CLIENT_ID_RE.test(body.clientId)) {
        return reply.code(400).send({ ok: false, error: "invalid clientId" });
      }

      const id = publicId(body.clientId);
      let members = projects.get(project);
      if (members) dropExpired(project, members);

      if (body.leave === true) {
        members?.delete(id);
        if (members?.size === 0) projects.delete(project);
        return { members: [] };
      }

      if (!projectExists(project)) {
        projects.delete(project);
        return reply.code(404).send({ ok: false, error: "not found" });
      }

      if (!members || !projects.has(project)) {
        if (projects.size >= maxProjects) {
          for (const [name, others] of projects) dropExpired(name, others);
        }
        if (projects.size >= maxProjects) {
          return reply.code(503).send({ ok: false, error: "presence is at capacity" });
        }
        members = new Map();
      }

      const existing = members.get(id);
      if (existing || makeRoom(members, req.isEditor, address)) {
        const seenAt = now();
        members.set(id, {
          // A signed-in account name wins, so it cannot be hidden behind a nickname.
          name: cleanName(req.currentUser?.displayName) ?? cleanName(body.name),
          role: req.isEditor ? "editor" : "viewer",
          address,
          joinedAt: existing?.joinedAt ?? seenAt,
          seenAt,
        });
        projects.set(project, members);
      }

      return {
        members: [...members]
          .sort(([, a], [, b]) => a.joinedAt - b.joinedAt)
          .map(([memberId, { name, role }]) => ({ id: memberId, name, role, self: memberId === id })),
      };
    },
  );
}
