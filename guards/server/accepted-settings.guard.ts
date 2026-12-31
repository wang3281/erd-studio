import { existsSync, mkdirSync } from "node:fs";
import { BlockList, isIPv6 } from "node:net";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { expectAtLeast, expectOnlyKnown } from "../lib/known";
import { emptyProject, runProgram } from "../product/server";
import { ALL_ON, findDifferences, findTrusted, names, observe } from "./observe";
import { expectNoFaults, newFolder, readTables } from "./outside";

// The start is the only place where a wrong setting has a clear message. What it takes must then work.

const HOSTS = ["erd.example", "ERD.Example", "localhost:5173", "erd.example:443", "erd.example:80", "192.0.2.1:8080", "[2001:db8::1]", "bücher.example", "somebody:word@erd.example", "somebody@erd.example", "erd example", "erd.example:99999", ""];
const PATHS = ["", "/", "/app", "/app/", "/a/b//", "/ä", "/app?x=1", "/#x"];
const ODD = ["HTTPS://erd.example", "erd.example", "//erd.example", "localhost:5173", "ftp://erd.example", "file:///app", "https:erd.example", "https:/erd.example", "javascript:0", "http", "http:\\\\erd.example", "*", "null"];
/** Each host once with each scheme, and each path once with each scheme. The parts do not depend on each other. */
const ADDRESSES = [...["http", "https"].flatMap((scheme) => [
  ...HOSTS.map((host) => `${scheme}://${host}`), ...PATHS.map((path) => `${scheme}://erd.example${path}`),
]), ...ODD];
/** What an address must be so that nobody can say it is wrong. */
const isPlain = (text: string) => {
  const url = URL.parse(text);
  return url !== null && /^https?:$/.test(url.protocol) && /^https?:\/\/[^/?#\\]/i.test(text) && !/[@?#]/.test(text);
};
const withoutSlashes = (path: string) => path.replace(/\/+$/, "");

/** The address of the app is the page that people come from and go back to. */
it("An address of the app that the start takes works for signing in", async () => {
  const faults: string[] = [];
  let taken = 0;
  for (const text of new Set(ADDRESSES)) {
    const outcome = await observe({ ...ALL_ON, APP_BASE_URL: text });
    if (outcome.refusal !== undefined) {
      if (isPlain(text) || !names(outcome, "APP_BASE_URL")) faults.push(`${text}: is refused: ${outcome.refusal}`);
      continue;
    }
    taken += 1;
    const url = URL.parse(text);
    if (!url?.host) {
      faults.push(`${text}: is taken`);
      continue;
    }
    const { origin, pathname, protocol } = url;
    const base = origin + withoutSlashes(pathname);
    const { seen } = outcome;
    const { "GitHub sign-in ends at": end, "GitHub calls": back = "nobody" } = seen;
    if (!seen["login with EDIT_PASSWORD"].startsWith("200")) faults.push(`${text}: nobody can sign in`);
    if (seen["login from another page"] !== "403") faults.push(`${text}: another page can sign in`);
    if (!back.startsWith(`${base}/`)) faults.push(`${text}: GitHub calls ${back}`);
    if (URL.parse(end, origin)?.href !== `${base}/`) faults.push(`${text}: sign-in ends at ${end}`);
    const cookies = seen["login with EDIT_PASSWORD"] + seen["login with ADMIN_PASSWORD"] + seen["GitHub sign-in"];
    const [all, secure] = [/HttpOnly/gi, /Secure/gi].map((attribute) => [...cookies.matchAll(attribute)].length);
    if (all < 3 || secure !== (protocol === "https:" ? all : 0)) faults.push(`${text}: ${secure} of ${all} cookies are Secure`);
  }
  expectAtLeast(20, "addresses that work", taken);
  expectNoFaults(faults);
});

/** The address of the AI is the one of its documentation, without the name of the call. */
it("An address of the AI that the start takes is the one that gets the requests", async () => {
  const faults: string[] = [];
  let taken = 0;
  for (const text of new Set(ADDRESSES)) {
    const outcome = await observe({ ...ALL_ON, LITELLM_BASE_URL: text });
    if (outcome.refusal !== undefined) {
      if (isPlain(text) || !names(outcome, "LITELLM_BASE_URL")) faults.push(`${text}: is refused`);
      continue;
    }
    taken += 1;
    const url = URL.parse(text);
    if (!url?.host) {
      faults.push(`${text}: is taken`);
      continue;
    }
    url.pathname = `${withoutSlashes(url.pathname)}/chat/completions`;
    const actual = outcome.seen["AI address"];
    if (actual !== url.href) faults.push(`${text}: ${actual} gets the request instead of ${url.href}`);
  }
  expectAtLeast(20, "addresses that work", taken);
  await expectOnlyKnown("ai-addresses", faults);
});

/** `Headers` knows which texts a request can carry. HTTP forbids a few more, which may also be refused. */
it("A key of the AI that the start takes arrives there as it is", async () => {
  const one = [9, 10, 13, 0x1f, 0x7f, 0x100, 0x20ac, 0x1f600].map((code) => `a${String.fromCodePoint(code)}b`);
  const many = String.fromCodePoint(...Array.from({ length: 0x7f - 0x20 }, (_, index) => 0x20 + index));
  const latin = String.fromCodePoint(...Array.from({ length: 0x100 - 0x80 }, (_, index) => 0x80 + index));
  const faults: string[] = [];
  for (const key of ["x", ...one, `a${many}b`, `a${latin}b`, "a b", "Bearer x", "\"x\"", "x".repeat(5_000)]) {
    const outcome = await observe({ ...ALL_ON, LITELLM_API_KEY: key });
    let sent: string | null = null;
    try { sent = new Headers({ authorization: `Bearer ${key}` }).get("authorization"); } catch { /* No request can carry it. */ }
    const label = JSON.stringify(key.slice(0, 20));
    const mayBeRefused = sent === null || [...key].some((letter) => letter < " " && letter !== "\t" || letter === "\x7f");
    if (mayBeRefused && names(outcome, "LITELLM_API_KEY")) continue;
    if (outcome.refusal !== undefined || outcome.seen["AI key"] !== sent) faults.push(`${label}: ${outcome.refusal ?? outcome.seen["AI key"]}`);
  }
  expectNoFaults(faults);
});

/** What the names in the setting stand for, as in the documentation of proxy-addr. */
const RANGES = {
  loopback: ["127.0.0.0/8", "::1"], linklocal: ["169.254.0.0/16", "fe80::/10"], uniquelocal: ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "fc00::/7"],
};
const PEERS = [
  "127.0.0.1", "127.8.9.10", "::1", "10.0.0.5", "10.0.0.6", "10.0.1.5", "172.16.0.1", "172.31.255.255", "172.32.0.0", "192.168.7.7",
  "169.254.1.1", "fe80::1", "fc00::1", "fdff::1", "2001:db8::5", "2001:db8:0:1::5", "192.0.2.9", "::ffff:10.0.0.5", "::ffff:192.0.2.9",
];
const typeOf = (address: string) => isIPv6(address) ? "ipv6" : "ipv4";

/** The operating system decides which addresses a range holds, and a name is only a short form of ranges. */
it("The server believes the proxies in the setting and nobody else", async () => {
  const faults: string[] = [];
  const settings = [
    "loopback", "linklocal", "uniquelocal", "10.0.0.5", "10.0.0.5/32", "10.0.0.0/30", "10.0.0.0/23", "::ffff:10.0.0.5", "2001:db8::5", "2001:DB8:0::5", "2001:db8::/64", "2001:db8::/32", "128.0.0.0/1",
    "127.0.0.1", "127.0.0.1/8", "::1", "::1/128", "10.0.0.5,192.0.2.9", " 10.0.0.5 , ::1 ", "loopback, 192.0.2.0/24", "uniquelocal,loopback",
  ];
  for (const text of [undefined, "false", ...settings]) {
    const program = await runProgram({ ...ALL_ON, TRUST_PROXY: text }, newFolder());
    if (!program.server) {
      if (!names({ refusal: program.output, seen: {} }, "TRUST_PROXY")) faults.push(`${text}: ${program.output}`);
      continue;
    }
    const list = new BlockList();
    for (const part of (text ?? "loopback").split(",").flatMap((name) => RANGES[name.trim() as keyof typeof RANGES] ?? [name.trim()])) {
      if (part === "false") continue;
      const [address, prefix] = part.split("/");
      list.addSubnet(address, prefix === undefined ? isIPv6(address) ? 128 : 32 : Number(prefix), typeOf(address));
    }
    const trusted = await findTrusted(program.server, PEERS);
    for (const peer of PEERS) {
      const isListed = list.check(peer, typeOf(peer)) || list.check(peer.replace("::ffff:", ""), typeOf(peer.replace("::ffff:", "")));
      if (trusted.includes(peer) !== isListed) faults.push(`${text}: ${peer} is ${isListed ? "not " : ""}believed`);
    }
    await program.stop();
  }
  for (const [name, ranges] of Object.entries(RANGES)) {
    const differences = findDifferences(await observe({ ...ALL_ON, TRUST_PROXY: ranges.join() }), await observe({ ...ALL_ON, TRUST_PROXY: name }));
    if (differences.length > 0) faults.push(`${ranges.join()} is not ${name}: ${differences.join("; ")}`);
  }
  expectNoFaults(faults);
});

/** The projects are in the file with this name, and nowhere else. */
it("Projects are still there after a restart, in the file of the setting", async () => {
  const faults: string[] = [];
  for (const path of [undefined, "", "a.db", "./a.db", "data/a.db", "new/data/a.db", "my data.db", "a?mode=memory", "a#b%20c.db", "données/설계.db", "file:a.db", "file:a.db?mode=memory", "a:b.db", "{}", "'a\".db", " a.db\n", "ABSOLUTE"]) {
    const folder = newFolder();
    mkdirSync(join(folder, "data"));
    const setting = path === "ABSOLUTE" ? join(folder, "data", "b.db") : path;
    const label = `DB_PATH=${JSON.stringify(path)}`;
    for (const isFirst of [true, false]) {
      const { server, output, stop } = await runProgram({ EDIT_PASSWORD: "editor", DB_PATH: setting }, folder);
      if (!server) {
        faults.push(`${label} is refused: ${output}`);
        break;
      }
      const cookie = (await server.ask({ method: "POST", url: "/api/auth/login", body: { password: "editor" } })).cookies[0];
      const call = { url: "/api/projects/shop", headers: { cookie } };
      const { status } = await server.ask(isFirst ? { ...call, method: "PUT", body: { schema: emptyProject("shop") } } : call);
      if (status !== 200) faults.push(`${label}: ${isFirst ? "saving" : "loading after a restart"} answers ${status}`);
      await stop();
    }
    const file = resolve(folder, setting?.trim() || "erd.db");
    const count = existsSync(file) ? readTables(file).projects.length : "no";
    if (count !== 1) faults.push(`${label}: the file has ${count} projects`);
  }
  expectNoFaults(faults);
});

/** Any text can be a password, and only this text is. */
it("The password of the setting signs in, and no other text does", async () => {
  const faults: string[] = [];
  for (const password of ["0", "é", "e\u0301", " a", "a ", "\ta\t", "a b", "a\nb", "\u00a0a", "#", "\"a\"", "$HOME", "null", "[object Object]", "x".repeat(1_000), "😀", "[set_locally]"]) {
    const { server, output, stop } = await runProgram({ EDIT_PASSWORD: password }, newFolder());
    const logIn = async (text: string) => (await server!.ask({ method: "POST", url: "/api/auth/login", body: { password: text } })).status;
    if (!server) faults.push(`${JSON.stringify(password)}: ${output}`);
    else {
      if (await logIn(password) !== 200) faults.push(`${JSON.stringify(password)} does not sign in`);
      for (const other of [password.trim(), `${password} `, password.toUpperCase(), password.slice(0, -1)]) {
        if (other !== password && await logIn(other) === 200) faults.push(`${JSON.stringify(other)} signs in for ${JSON.stringify(password)}`);
      }
    }
    await stop();
  }
  expect((await runProgram({ EDIT_PASSWORD: undefined }, newFolder())).server).toBeUndefined();
  expectNoFaults(faults);
});
