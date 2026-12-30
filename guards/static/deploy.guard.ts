import { posix } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { expectAtLeast, expectOnlyKnown } from "../lib/known";
import { canImport, isProjectName, linkThatHides, makeProject, startApi, type Api } from "../product/static";
import { listFiles, readPackage, readText } from "./files";
import { findLocation, normalizePath, parseNginx, settingsFor, toBytes, type Directive } from "./nginx";

const servers = parseNginx(readText("deploy/nginx/erd.conf")).filter(({ name }) => name === "server");
const isHttps = (server: Directive) => server.block!.some(({ name, args }) => name === "listen" && args.includes("ssl"));
const app = servers.find(isHttps)!;
const trailFor = (target: string) => findLocation(app, normalizePath(target)).trail;
const isProxied = (target: string) => settingsFor(trailFor(target), "proxy_pass").length > 0 && trailFor(target).at(-1)!.block!.some(({ name }) => name === "proxy_pass");

/** Each character that a name can have, alone and in between, and each ending that a web server could take for a file. */
function listProjectNames(): string[] {
  const characters = Array.from({ length: 0x250 }, (_, code) => String.fromCodePoint(code)).concat("가", "힣");
  const endings = ["js", "mjs", "css", "svg", "png", "ico", "woff", "woff2", "ttf", "map", "json", "html", "htm", "php", "txt", "xml", "gz", "bak", "conf", "env"];
  return [...characters.flatMap((character) => [character, `a${character}b`, character.repeat(2)]), ...endings.flatMap((ending) => [`shop.${ending}`, `shop.${ending.toUpperCase()}`, `.${ending}`]), "assets", "favicon.svg"]
    .filter(isProjectName);
}

/** The routes in the table of the server's README, so that a new one is checked as soon as it is documented. */
const routes = [...readText("server/README.md").matchAll(/^\| (GET|POST|PUT|PATCH|DELETE) \| `(\/api\/[^`]*)` \|/gm)].map(([, method, path]) => ({ method: method!, path: path! }));

describe("the nginx example", () => {
  let api: Api;
  beforeAll(async () => { api = await startApi(); });
  afterAll(() => api.close());

  it("names the routes that the server has", () => {
    expectAtLeast(11, "routes", routes.length);
    expect(routes.filter(({ method, path }) => !api.has(method, path)).map(({ method, path }) => `${method} ${path}`)).toEqual([]);
  });

  /** Law: a request to the API reaches the server under the same path, whatever the project is called. */
  it("passes each project name on to the server", async () => {
    const names = listProjectNames();
    expectAtLeast(100, "names", names.length);
    const found: string[] = [];
    for (const { path } of routes) {
      for (const name of path.includes(":name") ? names : [""]) {
        const target = new URL(path.replace(":name", encodeURIComponent(name)), "https://erd.test").pathname;
        if (!isProxied(target)) found.push(`${path} with ${JSON.stringify(name)} is answered by nginx itself`);
        else if (normalizePath(target) !== path.replace(":name", name)) found.push(`${path} with ${JSON.stringify(name)} arrives as ${normalizePath(target)}`);
      }
    }
    await expectOnlyKnown("nginx-names", [...new Set(found)].sort());
  });

  /** Law: the server decides what is too large, because its answer says so in words that the app understands. */
  it("lets through each body that the server takes", async () => {
    const found: string[] = [];
    const withBody = routes.filter(({ method }) => ["POST", "PUT", "PATCH"].includes(method));
    expectAtLeast(6, "routes with a body", withBody.length);
    for (const { method, path } of withBody) {
      const target = path.replace(":name", "shop");
      const limit = toBytes(settingsFor(trailFor(target), "client_max_body_size")[0]?.[0] ?? "1m");
      const status = await api.send(method, target, limit + 1);
      if (status !== 413) found.push(`${method} ${path}: nginx stops at ${limit} bytes, but the server answers ${status} to more`);
    }
    expect(found).toEqual([]);
  });

  /** Law: what the app takes from a file can be saved. Each of the three has its own limits for that. */
  it("lets through the largest project that the app can import", async () => {
    const [tables, columns, relations] = [2_000, 40_000, 10_000];
    const project = makeProject(tables, columns, relations);
    expect(canImport(project)).toBe(true);
    // If the app takes more by now, raise the numbers above.
    for (const more of [makeProject(tables + 1, tables + 1, 0), makeProject(tables, columns + tables, 0), makeProject(100, 100, relations + 1)]) expect(canImport(more)).toBe(false);
    expect(await api.save(project)).toBe(200);
    expect(Buffer.byteLength(project)).toBeLessThan(toBytes(settingsFor(trailFor("/api/projects/shop"), "client_max_body_size")[0]?.[0] ?? "1m"));
  });

  /**
   * Law: a link that the app makes can be opened. Large databases have a thousand tables, and a
   * Hangul syllable takes nine characters in an address.
   */
  it("accepts the link of a large diagram", () => {
    const [count, size] = settingsFor([app], "large_client_header_buffers")[0] ?? ["4", "8k"];
    expect(Number(count)).toBeGreaterThanOrEqual(1);
    for (const name of ["customer_order_item", "고객주문상품"]) {
      const link = linkThatHides(Array.from({ length: 1_000 }, (_, index) => `${name}${index}`));
      expectAtLeast(15_000, "characters", link.length);
      expect(`GET ${link} HTTP/1.1`.length, `a link with 1,000 names such as ${name}0`).toBeLessThanOrEqual(toBytes(size!));
    }
  });

  /** Law: a browser keeps a file for long only if a new version of it has a new name. */
  it("caches only names that change with the contents", () => {
    const secondsOf = (target: string) => {
      const [value = "off"] = settingsFor(trailFor(target), "expires")[0] ?? [];
      const [, number, unit] = /^(\d+)([smhdwMy]?)$/.exec(value) ?? [];
      return number ? Number(number) * { "": 1, s: 1, m: 60, h: 3600, d: 86400, w: 604800, M: 2592000, y: 31536000 }[unit!]! : 0;
    };
    const fixedNames = [...listFiles("client/public").map((path) => path.slice("client/public".length)), "/", "/index.html", "/shop"];
    expectAtLeast(4, "files", fixedNames.length);
    expect(fixedNames.filter((path) => isProxied(path))).toEqual([]);
    expect(fixedNames.filter((path) => secondsOf(path) > 86_400)).toEqual([]);
    expect(secondsOf("/index.html")).toBe(0);
    expect(secondsOf("/assets/index-B1x9.js")).toBeGreaterThan(86_400);
  });

  /** Law: every answer has the headers for security. A block with an add_header of its own would lose them all. */
  it("protects every page", () => {
    const needed = ["Strict-Transport-Security", "Content-Security-Policy", "X-Content-Type-Options", "Referrer-Policy", "X-Frame-Options"];
    for (const target of ["/", "/index.html", "/favicon.svg", "/assets/index-B1x9.js", ...routes.map(({ path }) => path)]) {
      const headers = settingsFor(trailFor(target), "add_header");
      expect(needed.filter((name) => !headers.some(([header, , always]) => header === name && always === "always")), target).toEqual([]);
    }
    expect(servers.filter((server) => !isHttps(server)).every((server) => server.block!.some(({ name, args }) => name === "return" && args[1]!.startsWith("https://")))).toBe(true);
  });

  /** Law: the server learns the real address of the client from nginx, and nothing that the client made up. */
  it("overwrites what a client can claim about itself", () => {
    for (const { path } of routes) {
      const trail = trailFor(path);
      const sent = Object.fromEntries(settingsFor(trail, "proxy_set_header").map(([name, value]) => [name!.toLowerCase(), value]));
      expect(sent, path).toMatchObject({ host: "$host", "x-forwarded-for": "$remote_addr", "x-forwarded-proto": "$scheme", "x-forwarded-host": "" });
      expect(settingsFor(trail, "gzip"), `${path} must not be compressed by nginx`).toEqual([["off"]]);
    }
  });
});

describe("the systemd unit", () => {
  const unit = readText("deploy/systemd/erd-api.service");
  const valuesOf = (key: string) => [...unit.matchAll(new RegExp(`^${key}=(.*)$`, "gm"))].map(([, value]) => value!.trim());
  const folder = valuesOf("WorkingDirectory")[0]!;
  const canWrite = (path: string) => {
    if (!valuesOf("ProtectSystem").includes("strict")) return true;
    const full = posix.resolve(folder, path);
    return valuesOf("ReadWritePaths").flatMap((value) => value.split(/\s+/)).some((root) => full.startsWith(`${root}/`));
  };

  /** Law: with the documented settings the server can write to its database. */
  it("can write to the database where the documents put it", () => {
    const [, standard] = /^\| `DB_PATH` \| `([^`]+)` \|/m.exec(readText("server/README.md"))!;
    const places = ["deploy/systemd/erd-api.service", "deploy/README.md", "deploy/README.ko.md"];
    const named = places.map((path) => ({ path, found: [...readText(path).matchAll(/DB_PATH=([\w./-]*[\w-])/g)].map(([, value]) => value!) }));
    if (!canWrite(standard!)) expect(named.filter(({ found }) => found.length === 0).map(({ path }) => `${path} does not say where the database has to be`)).toEqual([]);
    expect(named.flatMap(({ path, found }) => found.filter((value) => !canWrite(value)).map((value) => `${path}: ${value}`))).toEqual([]);
  });

  /** Law: the unit starts what the build makes, in the same way as npm start. */
  it("starts the built server", () => {
    expect(valuesOf("ExecStart")).toEqual([`/usr/bin/${readPackage("server").scripts.start}`]);
  });

  it("runs without special rights", () => {
    expect(valuesOf("User")).not.toContain("root");
    for (const [key, value] of [["NoNewPrivileges", "true"], ["ProtectSystem", "strict"], ["ProtectHome", "true"], ["PrivateTmp", "true"], ["CapabilityBoundingSet", ""], ["UMask", "0077"]]) {
      expect(valuesOf(key!), key).toEqual([value]);
    }
  });
});
