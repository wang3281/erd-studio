import assert from "node:assert/strict";
import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { it } from "node:test";
import { readConfig } from "../config";
import { connect, PASSWORD, startErdServer } from "./helpers";

/** An address that answers whatever a test needs, and records what it was asked. */
async function withServer(answer: RequestListener, run: (url: URL, requests: string[]) => Promise<void>): Promise<void> {
  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    res.setHeader("Content-Type", "application/json");
    answer(req, res);
  });
  await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve); });
  try {
    await run(new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}`), requests);
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

it("reads the settings of the server", () => {
  assert.deepEqual(readConfig({}), { appUrl: new URL("http://localhost:5173"), password: undefined });
  assert.equal(readConfig({ EDIT_PASSWORD: "[SET_LOCALLY]" }).password, undefined);
  assert.equal(readConfig({ EDIT_PASSWORD: " a b " }).password, " a b ");
  assert.equal(readConfig({ APP_BASE_URL: "https://erd.example " }).appUrl.origin, "https://erd.example");
  for (const address of ["erd.example", "ftp://erd.example", "https://user:pass@erd.example"]) {
    assert.throws(() => readConfig({ APP_BASE_URL: address }), /APP_BASE_URL must be/);
  }
});

it("reads a public server without a password, and says what is missing to write", async () => {
  const erd = await startErdServer({ PROJECT_READ_ACCESS: "public" });
  try {
    const reader = await connect(erd.url, null);
    assert.match(await reader.call("list_projects"), /no projects yet/);
    assert.match(await reader.fail("create_project", { name: "x" }), /needs the editor password\. Set EDIT_PASSWORD/);
    await (await connect(erd.url)).call("create_project", { name: "x" });
    assert.match(await reader.call("read_schema", { project: "x" }), /has no tables yet/);
  } finally {
    await erd.stop();
  }
});

it("explains that the address of the app must be the same everywhere", async () => {
  const erd = await startErdServer({ APP_BASE_URL: "http://localhost:5173" });
  try {
    assert.match(await (await connect(erd.url)).fail("list_projects"), /APP_BASE_URL of this MCP server and of the ERD Studio server must be the same/);
  } finally {
    await erd.stop();
  }
});

it("sends a wrong password only once, because the server locks the address after ten", async () => {
  await withServer((_, res) => res.writeHead(401).end('{"ok":false}'), async (url, requests) => {
    const { fail } = await connect(url);
    for (let attempt = 0; attempt < 3; attempt += 1) assert.match(await fail("list_projects"), /EDIT_PASSWORD is not the editor password/);
    assert.equal(requests.filter((request) => request === "POST /api/auth/login").length, 1);
  });
});

it("signs in again when the session has ended, once for calls at the same time", async () => {
  let session = 1;
  let logins = 0;
  await withServer((req, res) => {
    if (req.url === "/api/auth/login") {
      logins += 1;
      let body = "";
      req.on("data", (chunk) => { body += chunk; }).on("end", () => {
        assert.deepEqual(JSON.parse(body), { password: PASSWORD });
        res.setHeader("Set-Cookie", `erd-editor-session=${session}; Path=/; HttpOnly`).end('{"ok":true}');
      });
    } else if (req.headers.cookie === `erd-editor-session=${session}`) {
      res.end('{"projects":[]}');
    } else {
      res.writeHead(401).end('{"ok":false}');
    }
  }, async (url) => {
    const { call } = await connect(url);
    await Promise.all([call("list_projects"), call("list_projects")]);
    assert.equal(logins, 1);
    session = 2;
    await call("list_projects");
    assert.equal(logins, 2);
  });
});

it("says what to do when nothing or something else answers", async () => {
  let address: URL | undefined;
  await withServer((_, res) => res.setHeader("Content-Type", "text/html").end("<!doctype html>"), async (url) => {
    address = url;
    assert.match(await (await connect(url)).fail("list_projects"), /unexpected answer \(200\)\. Is the ERD Studio server running/);
  });
  assert.match(await (await connect(address!)).fail("list_projects"), /does not answer at .* \(ECONNREFUSED\)\. Start its server and its app/);
});

it("does not follow a redirect, which could take the password to somebody else", async () => {
  await withServer((_, res) => res.end('{"ok":true,"projects":[]}'), async (elsewhere, received) => {
    await withServer((req, res) => {
      if (req.url === "/api/auth/login") res.writeHead(307, { Location: new URL("/login", elsewhere).href }).end();
      else res.writeHead(401).end('{"ok":false}');
    }, async (url, requests) => {
      assert.match(await (await connect(url)).fail("list_projects"), /does not answer at/);
      assert.deepEqual(requests, ["GET /api/projects", "POST /api/auth/login"]);
      assert.deepEqual(received, []);
    });
  });
});

it("gives up when others keep saving, without overwriting them", async () => {
  const schema = { version: 1, name: "x", entities: [], relations: [], viewport: { x: 0, y: 0, zoom: 1 } };
  let version = 0;
  await withServer((req, res) => {
    version += 1;
    if (req.method === "PUT") res.writeHead(409).end('{"ok":false}');
    else res.setHeader("ETag", `"${version}"`).end(JSON.stringify({ schema }));
  }, async (url, requests) => {
    const { fail } = await connect(url);
    assert.match(await fail("edit_schema", { project: "x", operations: [{ op: "add_table", table: "a" }] }), /nothing was changed/);
    assert.equal(requests.filter((request) => request.startsWith("PUT")).length, 10);
  });
});
