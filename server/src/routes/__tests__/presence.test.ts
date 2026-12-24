import test from "node:test";
import assert from "node:assert/strict";
import Fastify, { type FastifyInstance } from "fastify";
import { registerAuth } from "../../auth.js";
import type { AuthStore, EditorSessionStore } from "../../db.js";
import { registerPresenceRoutes } from "../presence.js";

const ORIGIN = { host: "localhost:3001", origin: "http://localhost:3001" };
const EDITOR = { ...ORIGIN, cookie: "erd-editor-session=editor-token" };
const ALICE = "alice-client-0001";
const BOB = "bob-client-000001";

const editorSessionStore: EditorSessionStore = {
  createEditorSession: (role, _hash, expiresAt) => ({ id: "s", role, expiresAt }),
  getEditorSessionByHash: () => ({ id: "s", role: "editor", expiresAt: "2099-01-01T00:00:00.000Z" }),
  deleteEditorSessionByHash: () => true,
};

interface Member {
  id: string;
  name: string | null;
  role: string;
  self: boolean;
}

async function withApp(
  options: Partial<Parameters<typeof registerPresenceRoutes>[1]> & { authStore?: AuthStore },
  run: (app: FastifyInstance) => Promise<void>,
): Promise<void> {
  const app = Fastify({ logger: false });
  const { authStore, ...presence } = options;
  registerAuth(app, { editPassword: "pw", editorSessionStore, authStore });
  registerPresenceRoutes(app, presence);
  try {
    await run(app);
  } finally {
    await app.close();
  }
}

async function beat(
  app: FastifyInstance,
  body: unknown,
  { project = "shop", headers = EDITOR as Record<string, string> } = {},
) {
  const res = await app.inject({ method: "POST", url: `/presence/${encodeURIComponent(project)}`, headers, payload: body as object });
  return { status: res.statusCode, members: (res.json() as { members?: Member[] }).members ?? [], raw: res.body };
}

test("presence lists everyone viewing the same project and marks the caller", async () => {
  await withApp({}, async (app) => {
    await beat(app, { clientId: ALICE, name: "앨리스" });
    const { members } = await beat(app, { clientId: BOB, name: "밥" });
    assert.deepEqual(members.map(({ name, role, self }) => ({ name, role, self })), [
      { name: "앨리스", role: "editor", self: false },
      { name: "밥", role: "editor", self: true },
    ]);

    const other = await beat(app, { clientId: BOB }, { project: "warehouse" });
    assert.equal(other.members.length, 1);
  });
});

test("presence never returns a client id", async () => {
  await withApp({}, async (app) => {
    await beat(app, { clientId: ALICE });
    const { raw, members } = await beat(app, { clientId: BOB });
    assert.equal(raw.includes(ALICE), false);
    assert.equal(raw.includes(BOB), false);
    assert.equal(new Set(members.map((member) => member.id)).size, 2);
  });
});

test("members expire without heartbeats and can leave at once", async () => {
  let clock = 1_000;
  await withApp({ memberTtlMs: 45_000, now: () => clock }, async (app) => {
    await beat(app, { clientId: ALICE });
    clock += 44_000;
    assert.equal((await beat(app, { clientId: BOB })).members.length, 2);
    clock += 2_000;
    assert.equal((await beat(app, { clientId: BOB })).members.length, 1);

    await beat(app, { clientId: ALICE });
    assert.deepEqual((await beat(app, { clientId: ALICE, leave: true })).members, []);
    assert.equal((await beat(app, { clientId: BOB })).members.length, 1);
  });
});

test("private projects need an editor session; public ones show readers as viewers", async () => {
  await withApp({ readAccess: "private" }, async (app) => {
    assert.equal((await beat(app, { clientId: ALICE }, { headers: ORIGIN })).status, 401);
  });
  await withApp({ readAccess: "public" }, async (app) => {
    const { status, members } = await beat(app, { clientId: ALICE }, { headers: ORIGIN });
    assert.equal(status, 200);
    assert.equal(members[0]?.role, "viewer");
  });
});

test("presence rejects cross-origin calls and malformed input", async () => {
  await withApp({}, async (app) => {
    assert.equal((await beat(app, { clientId: ALICE }, { headers: { ...EDITOR, origin: "https://evil.example" } })).status, 403);
    assert.equal((await beat(app, { clientId: ALICE }, { headers: { host: EDITOR.host, cookie: EDITOR.cookie } })).status, 403);
    assert.equal((await beat(app, { clientId: "short" })).status, 400);
    assert.equal((await beat(app, { clientId: 42 })).status, 400);
    assert.equal((await beat(app, [])).status, 400);
    assert.equal((await beat(app, { clientId: ALICE }, { project: "a/b" })).status, 400);
    assert.equal((await beat(app, { clientId: ALICE, name: "x".repeat(2_000) })).status, 413);
  });
});

test("names are reduced to one short line and fall back to null", async () => {
  await withApp({}, async (app) => {
    const name = async (value: unknown) => (await beat(app, { clientId: ALICE, name: value })).members[0]?.name;
    assert.equal(await name("  a\n\u0000b\u202E  c "), "a b c");
    assert.equal(await name("가".repeat(40)), "가".repeat(24));
    assert.equal(await name(" \u200B "), null);
    assert.equal(await name({ toString: "x" }), null);
  });
});

test("a signed-in account name wins over a nickname and its email stays private", async () => {
  const authStore = {
    getUserBySessionHash: () => ({ id: "u1", email: "private@example.com", displayName: "Real Name" }),
    getAIAccessGrantForUser: () => null,
  } as unknown as AuthStore;
  await withApp({ authStore }, async (app) => {
    const { members, raw } = await beat(app, { clientId: ALICE, name: "Someone Else" }, {
      headers: { ...EDITOR, cookie: `${EDITOR.cookie}; erd-session=user-token` },
    });
    assert.equal(members[0]?.name, "Real Name");
    assert.equal(raw.includes("private@example.com"), false);
  });
});

test("memory stays bounded by project, member and request limits", async () => {
  let clock = 0;
  await withApp({ maxProjects: 1, maxMembersPerProject: 2, now: () => clock }, async (app) => {
    for (let i = 0; i < 4; i++) await beat(app, { clientId: `client-number-000${i}` });
    assert.equal((await beat(app, { clientId: "client-number-0000" })).members.length, 2);
    assert.equal((await beat(app, { clientId: ALICE }, { project: "second" })).status, 503);
    clock += 60_000;
    assert.equal((await beat(app, { clientId: ALICE }, { project: "second" })).status, 200);
  });
  await withApp({ rateLimitMax: 2 }, async (app) => {
    await beat(app, { clientId: ALICE });
    await beat(app, { clientId: ALICE });
    assert.equal((await beat(app, { clientId: ALICE })).status, 429);
  });
});
