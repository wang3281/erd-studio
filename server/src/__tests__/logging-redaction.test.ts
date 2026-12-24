import { test } from "node:test";
import assert from "node:assert/strict";
import { Writable } from "node:stream";
import Fastify from "fastify";
import { serializeRequestForLog } from "../logging.js";
import { initDb } from "../db.js";
import { registerAuth } from "../auth.js";
import { registerOAuthRoutes } from "../routes/oauth.js";

test("request logger strips query-string secrets while preserving request metadata", () => {
  const serialized = serializeRequestForLog({
    method: "GET",
    url: "/api/auth/oauth/github/callback?code=SECRETCODE&state=SECRETSTATE",
    headers: { "accept-version": "1.0" },
    host: "erd.example.com",
    ip: "203.0.113.10",
    socket: { remotePort: 43210 },
  });

  assert.deepEqual(serialized, {
    method: "GET",
    url: "/api/auth/oauth/github/callback",
    version: "1.0",
    host: "erd.example.com",
    remoteAddress: "203.0.113.10",
    remotePort: 43210,
  });
  assert.doesNotMatch(serialized.url, /SECRETCODE|SECRETSTATE/);

  const arrayVersion = serializeRequestForLog({
    method: "GET",
    url: "/api/projects",
    headers: { "accept-version": ["2.0", "1.0"] },
    host: "erd.example.com",
    ip: "127.0.0.1",
  });
  assert.equal(arrayVersion.url, "/api/projects");
  assert.equal(arrayVersion.version, "2.0");
  assert.equal(arrayVersion.remotePort, undefined);
});

test("SRV-GAP-05: Fastify Pino debug logs never leak passwords, session tokens, OAuth code/state, Cookie, or Authorization headers", async () => {
  const lines: string[] = [];
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      lines.push(String(chunk));
      callback();
    },
  });

  const EDIT_PASSWORD = "super-secret-edit-password-987654";
  const COOKIE_SECRET = "secret-cookie-session-token-abcdef";
  const AUTH_SECRET = "secret-bearer-token-xyz789";
  const OAUTH_CODE_SECRET = "gh_secret_oauth_code_112233";
  const OAUTH_STATE_SECRET = "gh_secret_oauth_state_445566";

  const db = initDb(":memory:");
  const app = Fastify({
    logger: {
      level: "debug",
      stream,
      serializers: { req: serializeRequestForLog },
    },
  });

  try {
    await app.register(
      async (api) => {
        registerAuth(api, {
          editPassword: EDIT_PASSWORD,
          authStore: db,
          editorSessionStore: db,
        });
        registerOAuthRoutes(api, {
          authStore: db,
          editorSessionStore: db,
          githubClientId: "cid",
          githubClientSecret: "csec-secret-value-999",
          appBaseUrl: "http://localhost:3001",
        });
      },
      { prefix: "/api" },
    );
    await app.ready();

    const loginRes = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      headers: {
        host: "localhost:3001",
        origin: "http://localhost:3001",
        cookie: `erd-session=${COOKIE_SECRET}`,
        authorization: `Bearer ${AUTH_SECRET}`,
      },
      payload: { password: EDIT_PASSWORD },
    });
    assert.equal(loginRes.statusCode, 200);
    const issuedCookieToken = /erd-editor-session=([^;]+)/.exec(String(loginRes.headers["set-cookie"]))?.[1];
    assert.ok(issuedCookieToken);

    const callbackRes = await app.inject({
      method: "GET",
      url: `/api/auth/oauth/github/callback?code=${OAUTH_CODE_SECRET}&state=${OAUTH_STATE_SECRET}`,
      headers: {
        host: "localhost:3001",
        cookie: `erd-session=${COOKIE_SECRET}; erd-flow=not-matching`,
        authorization: `Bearer ${AUTH_SECRET}`,
      },
    });
    assert.equal(callbackRes.statusCode, 400);

    const combined = lines.join("");
    assert.ok(lines.length > 0, "expected Fastify Pino stream to emit request/response logs");
    assert.match(combined, /\/api\/auth\/oauth\/github\/callback/);
    for (const secret of [
      EDIT_PASSWORD,
      COOKIE_SECRET,
      AUTH_SECRET,
      OAUTH_CODE_SECRET,
      OAUTH_STATE_SECRET,
      issuedCookieToken,
      "csec-secret-value-999",
    ]) {
      assert.equal(
        combined.includes(secret),
        false,
        `log output must not contain secret ${secret}`,
      );
    }
  } finally {
    try {
      await app.close();
    } finally {
      db.close();
    }
  }
});
