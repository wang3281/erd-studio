import { mock, test } from "node:test";
import assert from "node:assert/strict";
import { request } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { clientAddressKey, createTaskGate } from "../auth.js";
import { createServerApp, parseTrustProxy, readOptionalSetting, validateLitellmSettings, type ServerAppOptions } from "../index.js";

const ORIGIN = "http://localhost:3001";
const HEADERS = { host: "localhost:3001", origin: ORIGIN, "content-type": "application/json" };

async function withServer(
  options: Partial<ServerAppOptions>,
  run: (server: Awaited<ReturnType<typeof createServerApp>>) => Promise<void>,
): Promise<void> {
  const server = await createServerApp({
    dbPath: ":memory:",
    editPassword: "edit-password",
    adminPassword: "admin-password",
    appBaseUrl: ORIGIN,
    logger: false,
    ...options,
  });
  try {
    await run(server);
  } finally {
    await server.app.close();
    server.db.close();
  }
}

function login(app: Awaited<ReturnType<typeof createServerApp>>["app"], address: string, password = "wrong") {
  return app.inject({
    method: "POST",
    url: "/api/auth/login",
    headers: { ...HEADERS, "x-forwarded-for": address },
    payload: { password },
  });
}

function countStatuses(responses: Array<{ statusCode: number }>): Record<number, number> {
  const counts: Record<number, number> = {};
  for (const { statusCode } of responses) counts[statusCode] = (counts[statusCode] ?? 0) + 1;
  return counts;
}

test("a request without a session is refused before its body is read", { timeout: 10_000 }, async () => {
  await withServer({}, async ({ app }) => {
    await app.listen({ port: 0, host: "127.0.0.1" });
    const { port } = app.server.address() as AddressInfo;
    const cases = [
      { method: "PUT", path: "/api/projects/shop", origin: ORIGIN, status: 401 },
      { method: "PUT", path: "/api/projects/shop", origin: "https://elsewhere.example", status: 403 },
      { method: "PATCH", path: "/api/projects/shop", origin: ORIGIN, status: 401 },
      { method: "PATCH", path: "/api/projects/shop", origin: "https://elsewhere.example", status: 403 },
      { method: "DELETE", path: "/api/projects/shop", origin: ORIGIN, status: 401 },
      { method: "POST", path: "/api/ai/chat/completions", origin: ORIGIN, status: 401 },
      { method: "POST", path: "/api/presence/shop", origin: ORIGIN, status: 401 },
      { method: "POST", path: "/api/auth/logout", origin: "https://elsewhere.example", status: 403 },
    ];
    for (const { method, path, origin, status } of cases) {
      // Announces a body and never sends it, so only an answer that did not wait for it can arrive.
      const statusCode = await new Promise<number | undefined>((resolve, reject) => {
        const req = request({
          port, host: "127.0.0.1", method, path,
          headers: { origin, "content-type": "application/json", "content-length": 900 },
        }, (res) => {
          resolve(res.statusCode);
          res.resume();
          req.destroy();
        });
        req.on("error", reject);
        req.flushHeaders();
      });
      assert.equal(statusCode, status, `${method} ${path} from ${origin}`);
    }
  });
});

test("the rest of a refused body can still be sent, as a proxy does", { timeout: 20_000 }, async () => {
  await withServer({}, async ({ app }) => {
    const cookie = String((await login(app, "203.0.113.1", "edit-password")).headers["set-cookie"]).split(";")[0];
    await app.listen({ port: 0, host: "127.0.0.1" });
    const { port } = app.server.address() as AddressInfo;
    // Over the 17 MB that saving a project takes, so that an editor is refused too.
    const body = Buffer.alloc(18_000_000, " ");
    for (const { session, status } of [{ session: [], status: 401 }, { session: [`Cookie: ${cookie}`], status: 413 }]) {
      const socket = connect(port, "127.0.0.1");
      await new Promise<void>((resolve, reject) => {
        socket.on("error", reject);
        socket.once("close", () => reject(new Error(`the server hung up before the body was sent (${status})`)));
        socket.once("data", (answer) => {
          assert.match(answer.toString(), new RegExp(`^HTTP/1\\.1 ${status} `));
          setTimeout(() => socket.write(body.subarray(1_000), (error) => (error ? reject(error) : resolve())), 50);
        });
        socket.write([
          "PUT /api/projects/shop HTTP/1.1", "Host: localhost:3001", `Origin: ${ORIGIN}`, "Connection: close", ...session,
          "Content-Type: application/json", `Content-Length: ${body.length}`, "", "",
        ].join("\r\n"));
        socket.write(body.subarray(0, 1_000));
      });
      socket.destroy();
    }
  });
});

test("the connection ends after the answer when the client asks for it", { timeout: 10_000 }, async () => {
  await withServer({}, async ({ app }) => {
    await app.listen({ port: 0, host: "127.0.0.1" });
    const { port } = app.server.address() as AddressInfo;
    const put = `PUT /api/projects/shop HTTP/1.1\r\nHost: localhost:3001\r\nOrigin: ${ORIGIN}\r\nContent-Type: application/json\r\nConnection: close`;
    // Over the limit of every request but two.
    const logout = put.replace("PUT /api/projects/shop", "POST /api/auth/editor/logout");
    const large = "x".repeat(70_000);
    for (const [status, head, ...body] of [
      [404, "GET /nope HTTP/1.1\r\nHost: localhost\r\nConnection: close"],
      [404, "POST /healthz HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\nContent-Length: 0"],
      [404, "GET / HTTP/1.0"],
      [401, `${put}\r\nContent-Length: 2`, "{}"],
      [401, `${put.replace("HTTP/1.1", "HTTP/1.0")}\r\nContent-Length: 2`, "{", "}"],
      [401, `${put}\r\nTransfer-Encoding: chunked`, "2\r\n{}\r\n", "0\r\n\r\n"],
      [413, `${logout}\r\nContent-Length: 70001`, large, "x"],
      [413, `${logout}\r\nTransfer-Encoding: chunked`, `${large.length.toString(16)}\r\n${large}\r\n`, "0\r\n\r\n"],
    ] as const) {
      const answer = await new Promise<string>((resolve, reject) => {
        const socket = connect(port, "127.0.0.1");
        let received = "";
        socket.on("error", reject);
        socket.on("data", (chunk) => { received += chunk.toString(); });
        socket.on("close", () => resolve(received));
        socket.write(`${head}\r\n\r\n${body[0] ?? ""}`);
        if (body[1]) setTimeout(() => socket.write(body[1]), 100);
      });
      assert.match(answer, new RegExp(`^HTTP/1\\.1 ${status} `), head);
      if (body.length === 0) assert.match(answer, /^connection: close\r$/im, head);
    }
  });
});

test("a connection goes on after a body that was too large", { timeout: 10_000 }, async () => {
  await withServer({}, async ({ app }) => {
    await app.listen({ port: 0, host: "127.0.0.1" });
    const { port } = app.server.address() as AddressInfo;
    const answers = await new Promise<string>((resolve, reject) => {
      const socket = connect(port, "127.0.0.1");
      let received = "";
      const send = (head: string) => socket.write(`${head}\r\nHost: localhost:3001\r\n\r\n`);
      socket.on("error", reject);
      socket.on("close", () => resolve(received));
      socket.on("data", (chunk) => {
        const isFirst = received === "";
        received += chunk.toString();
        if (!isFirst) return;
        socket.write("x".repeat(69_000));
        send("GET /healthz HTTP/1.1\r\nConnection: close");
      });
      send(`POST /api/auth/editor/logout HTTP/1.1\r\nOrigin: ${ORIGIN}\r\nContent-Type: application/json\r\nContent-Length: 70000`);
      socket.write("x".repeat(1_000));
    });
    assert.deepEqual(answers.match(/HTTP\/1\.1 \d+/g), ["HTTP/1.1 413", "HTTP/1.1 200"]);
  });
});

test("only saving a project takes a large body", async () => {
  await withServer({}, async ({ app }) => {
    const cookie = String((await login(app, "203.0.113.1", "edit-password")).headers["set-cookie"]).split(";")[0];
    const name = "large";
    const payload = JSON.stringify({
      schema: { version: 1, name, entities: [{ comment: "x".repeat(4_900_000) }] },
    }, null, 2);
    const saved = await app.inject({ method: "PUT", url: `/api/projects/${name}`, headers: { ...HEADERS, cookie }, payload });
    assert.equal(saved.statusCode, 200);

    const logout = await app.inject({
      method: "POST", url: "/api/auth/editor/logout", headers: { ...HEADERS, cookie },
      payload: JSON.stringify({ padding: "x".repeat(70_000) }),
    });
    assert.equal(logout.statusCode, 413);
  });
});

test("receiving a request has a time limit", async () => {
  await withServer({}, async ({ app }) => {
    assert.equal(app.server.requestTimeout, 120_000);
  });
  await withServer({ requestTimeoutMs: 5_000 }, async ({ app }) => {
    assert.equal(app.server.requestTimeout, 5_000);
  });
});

test("rate limits count an IPv6 /64 as one client", () => {
  assert.equal(clientAddressKey("2001:db8:1:2::1"), clientAddressKey("2001:db8:1:2:ffff:ffff:ffff:ffff"));
  assert.notEqual(clientAddressKey("2001:db8:1:2::1"), clientAddressKey("2001:db8:1:3::1"));
  assert.equal(clientAddressKey("::ffff:203.0.113.7"), "203.0.113.7");
  assert.notEqual(clientAddressKey("203.0.113.7"), clientAddressKey("203.0.113.8"));
  assert.equal(clientAddressKey(undefined), clientAddressKey(""));
});

test("changing the IPv6 address inside a block gives no extra login attempts", async () => {
  await withServer({}, async ({ app }) => {
    const sameBlock = [];
    for (let i = 1; i <= 14; i++) sameBlock.push(await login(app, `2001:db8:1:1::${i.toString(16)}`));
    assert.deepEqual(countStatuses(sameBlock), { 401: 10, 429: 4 });

    // A whole /48 shares a higher limit.
    const sameNetwork = [];
    for (let i = 1; i <= 50; i++) sameNetwork.push(await login(app, `2001:db8:1:${(i + 1).toString(16)}::1`));
    assert.deepEqual(countStatuses(sameNetwork), { 401: 40, 429: 10 });

    assert.equal((await login(app, "2001:db8:2::1", "edit-password")).statusCode, 200);
    assert.equal((await login(app, "203.0.113.9", "edit-password")).statusCode, 200);
  });
});

test("a login that a full /48 refuses is not counted as an attempt of its own /64", async () => {
  mock.timers.enable({ apis: ["Date"], now: Date.now() });
  try {
    await withServer({}, async ({ app }) => {
      for (let i = 0; i < 50; i++) await login(app, `2001:db8:1:${(i % 5) + 1}::1`);
      mock.timers.tick(40_000);
      for (let i = 0; i < 12; i++) assert.equal((await login(app, "2001:db8:1:9::1", "edit-password")).statusCode, 429);
      mock.timers.tick(21_000);
      assert.equal((await login(app, "2001:db8:1:9::1", "edit-password")).statusCode, 200);
    });
  } finally {
    mock.timers.reset();
  }
});

test("logins sent at the same moment get no extra attempts", async () => {
  await withServer({}, async ({ app }) => {
    const responses = await Promise.all(Array.from({ length: 30 }, () => login(app, "203.0.113.20")));
    assert.deepEqual(countStatuses(responses), { 401: 10, 503: 20 });
    assert.equal((await login(app, "203.0.113.20", "admin-password")).statusCode, 429);

    // With the right password it is not the number of attempts that stands in the way.
    const crowd = await Promise.all(Array.from({ length: 30 }, () => login(app, "203.0.113.21", "edit-password")));
    assert.deepEqual(countStatuses(crowd), { 200: 10, 503: 20 });
    assert.equal(crowd.find((res) => res.statusCode === 503)?.headers["retry-after"], "2");
    assert.equal((await login(app, "203.0.113.21", "edit-password")).statusCode, 200);
  });
});

test("a login that finds no free place is not counted as an attempt", async () => {
  await withServer({}, async ({ app }) => {
    const crowd = Array.from({ length: 100 }, (_, i) => login(app, `198.51.100.${i + 1}`));
    const own = Array.from({ length: 9 }, () => login(app, "203.0.113.30"));
    const refused = (await Promise.all(crowd)).filter((res) => res.statusCode === 503);
    assert.ok(refused.length > 0);
    assert.equal(refused[0]?.headers["retry-after"], "2");
    const counted = (await Promise.all(own)).filter((res) => res.statusCode === 401).length;
    for (let i = counted; i < 10; i++) assert.equal((await login(app, "203.0.113.30")).statusCode, 401);
    assert.equal((await login(app, "203.0.113.30")).statusCode, 429);
  });
});

test("a task gate runs a few tasks at a time, in order, and turns the rest away", async () => {
  const gate = createTaskGate(2, 2);
  const started: number[] = [];
  const finish: Array<() => void> = [];
  const start = (id: number) => gate(async () => {
    started.push(id);
    await new Promise<void>((resolve) => finish.push(resolve));
    return id;
  });
  const first = start(1);
  const failing = gate(async () => {
    started.push(2);
    await new Promise<void>((resolve) => finish.push(resolve));
    throw new Error("failed");
  });
  const third = start(3);
  const fourth = start(4);
  assert.equal(await start(5), null);
  assert.deepEqual(started, [1, 2]);

  finish[1]?.();
  await assert.rejects(failing, /failed/);
  assert.deepEqual(started, [1, 2, 3]);
  finish[0]?.();
  assert.equal(await first, 1);
  finish[2]?.();
  finish[3]?.();
  assert.deepEqual([await third, await fourth], [3, 4]);
  assert.equal(await gate(async () => "free again"), "free again");
});

test("TRUST_PROXY names proxies and never everyone", async () => {
  assert.equal(parseTrustProxy(undefined), undefined);
  assert.equal(parseTrustProxy("  "), undefined);
  assert.equal(parseTrustProxy("false"), false);
  assert.equal(parseTrustProxy("loopback, 10.1.0.0/16,2001:db8::/32 , 192.0.2.4"), "loopback,10.1.0.0/16,2001:db8::/32,192.0.2.4");
  for (const bad of ["true", "1", "*", "0.0.0.0/0", "::/0", "10.0.0.0/33", "10.0.0.0/8/8", "proxy.internal", "loopback,", "10.0.0.0/"]) {
    assert.throws(() => parseTrustProxy(bad), /TRUST_PROXY must be/, bad);
  }

  const addressSeenBy = async (trustProxy: string | false | undefined) => {
    let seen: string | undefined;
    await withServer({ trustProxy }, async ({ app }) => {
      app.addHook("onRequest", async (req) => { seen = req.ip; });
      await app.inject({ method: "GET", url: "/healthz", remoteAddress: "10.1.2.3", headers: { "x-forwarded-for": "203.0.113.5" } });
    });
    return seen;
  };
  assert.equal(await addressSeenBy(parseTrustProxy(undefined)), "10.1.2.3");
  assert.equal(await addressSeenBy(parseTrustProxy("10.1.0.0/16")), "203.0.113.5");
});

test("LiteLLM settings that fetch would refuse are named at startup without repeating them", () => {
  assert.doesNotThrow(() => validateLitellmSettings(undefined, undefined));
  assert.doesNotThrow(() => validateLitellmSettings("", ""));
  assert.doesNotThrow(() => validateLitellmSettings("http://localhost:4000/v1", "sk-local_key.1"));
  assert.doesNotThrow(() => validateLitellmSettings("http://localhost:4000/v1", "sk with space é"));
  const cases: Array<[string, string | undefined, RegExp]> = [
    ["https://user:hunter2@llm.example/v1", undefined, /must not contain credentials/],
    ["user:hunter2@llm.example/v1", undefined, /must use http/],
    ["hunter2 is not a URL", undefined, /must be a valid URL/],
    ["https://llm.example/v1", "hunter2\nsecond", /LITELLM_API_KEY must not contain/],
    ["https://llm.example/v1", "비밀hunter2", /LITELLM_API_KEY must not contain/],
  ];
  for (const [url, key, message] of cases) {
    assert.throws(() => validateLitellmSettings(url, key), (err: Error) => {
      assert.match(err.message, message);
      assert.doesNotMatch(err.message, /hunter2/);
      return true;
    });
  }
});

test("a LiteLLM setting that was never filled in counts as not set", () => {
  assert.equal(readOptionalSetting(undefined), undefined);
  assert.equal(readOptionalSetting(" \n"), undefined);
  assert.equal(readOptionalSetting("[SET_LOCALLY]"), undefined);
  assert.equal(readOptionalSetting("sk-from-a-file\n"), "sk-from-a-file");
});
