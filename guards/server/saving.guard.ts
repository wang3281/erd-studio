import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { expectAtLeast, expectOnlyKnown } from "../lib/known";
import { createRandom } from "../lib/random";
import { emptyProject, Page, startServer, type Schema, type Server } from "../product/server";
import { expectNoFaults } from "./outside";

let server: Server;
let cookie: string;
beforeAll(async () => {
  server = await startServer();
  cookie = server.signIn("editor");
});
afterAll(() => server.stop());

const address = (name: string) => `/api/projects/${encodeURIComponent(name)}`;
const read = (name: string, headers = {}) => server.ask({ url: address(name), headers: { cookie, ...headers } });
const put = (name: string, schema: unknown, headers = {}) => server.ask({ method: "PUT", url: address(name), body: { schema }, headers: { cookie, ...headers } });

/**
 * RFC 9110, sections 8.8.3 and 13.1: `*`, or a list of `"tag"` and `W/"tag"`.
 * Elements that are written in another way are kept as `odd`.
 */
function readCondition(value: string): { any: boolean; tags: string[]; odd: string[] } {
  if (value.trim() === "*") return { any: true, tags: [], odd: [] };
  const elements = value.match(/(?:"[^"]*"|[^,"])+|"/g)?.map((element) => element.trim()).filter(Boolean) ?? [];
  const isTag = (element: string) => /^(W\/)?"[\x21\x23-\x7e\x80-\xff]*"$/.test(element);
  return { any: false, tags: elements.filter(isTag).map((tag) => tag.replace(/^W\//, "").slice(1, -1)), odd: elements.filter((element) => !isTag(element)) };
}

describe("Conditions of a request", () => {
  /**
   * Law: with If-Match or If-None-Match a project changes only if the standard says
   * that the condition is true. One that cannot be read never lets a change pass.
   */
  it("mean what RFC 9110 says", async () => {
    let current = "";
    const TAGS: Record<string, () => string> = {
      "the current version": () => `"${current}"`,
      "the current version, weak": () => `W/"${current}"`,
      "the current version without quotes": () => current,
      "another version": () => `"${current.replace(/\d+$/, (version) => String(Number(version) + 1))}"`,
      "another tag": () => '"abc"',
      "another tag, weak": () => 'W/"abc"',
      "a tag with a star": () => '"*"',
      "a weak tag with a star": () => 'W/"*"',
      "a star": () => "*",
      "an empty tag": () => '""',
      "a tag with a comma": () => '"a,b"',
      "text without quotes": () => "abc",
      "an open quote": () => '"abc',
      "two quotes too many": () => `""${current}""`,
      "nothing": () => "",
    };
    const names = Object.keys(TAGS);
    const forms: [string, () => string][] = [
      ...names.map((name) => [name, TAGS[name]] as [string, () => string]),
      ...names.map((name) => [`spaces around ${name}`, () => `  ${TAGS[name]()}\t`] as [string, () => string]),
      ...names.flatMap((first) => names.map((second) => [`${first}, ${second}`, () => `${TAGS[first]()}, ${TAGS[second]()}`] as [string, () => string])),
      ["only commas", () => ", ,"],
      ["100 other tags and the current one", () => [...Array.from({ length: 100 }, (_, i) => `"${i}"`), `"${current}"`].join()],
    ];
    const shop = emptyProject("shop");
    const BODIES: Record<string, () => object | undefined> = {
      PUT: () => ({ schema: shop }),
      PATCH: () => ({ change: shop, sha256: createHash("sha256").update(JSON.stringify(shop)).digest("hex") }),
      DELETE: () => undefined,
    };
    const problems: string[] = [];
    let count = 0;
    const attempt = async (exists: boolean, method: string, header: string, form: string, write: () => unknown) => {
      const now = await read("shop");
      if (exists) current = JSON.parse((now.status === 200 ? now : await put("shop", shop)).headers.etag!);
      else if (now.status === 200) await server.ask({ method: "DELETE", url: address("shop"), headers: { cookie, "if-match": now.headers.etag } });
      const value = write();
      const inBody = header === "expectedUpdatedAt";
      const { any, tags, odd } = inBody ? { any: false, tags: [] as string[], odd: [value] as unknown[] } : readCondition(String(value));
      const isReadable = any || (odd.length === 0 && tags.length > 0);
      // A current version without quotes is not a tag, but it cannot be mistaken for anything else.
      const matches = exists && (any || tags.includes(current) || (header !== "if-none-match" && odd.includes(current)));
      const { status } = await server.ask({ method, url: address("shop"), headers: { cookie, ...(inBody ? {} : { [header]: String(value) }) }, body: inBody ? { schema: shop, [header]: value } : BODIES[method]() });
      count++;
      const what = `${method} of ${exists ? "a" : "no"} project with ${header}: ${form}`;
      if (status < 300 && !(header === "if-none-match" ? !matches && isReadable : matches)) problems.push(`${what}: passes`);
      if (status >= 500) problems.push(`${what}: status ${status}`);
      // PATCH and DELETE ask for the version that they build on, and a weak tag never has to be taken.
      const mustPass = header === "if-none-match" ? any && !exists && method === "PUT" : matches && isReadable && (!any || method === "PUT") && !String(value).includes("W/");
      if (mustPass && status >= 300) problems.push(`${what}: is refused`);
    };
    for (const exists of [true, false]) {
      for (const [form, write] of forms) {
        for (const method of Object.keys(BODIES)) for (const header of ["if-match", "if-none-match"]) await attempt(exists, method, header, form, write);
      }
      for (const [form, write] of [...Object.entries(TAGS), ["a number", () => 5], ["a list", () => []], ["an object", () => ({})], ["true", () => true]] as [string, () => unknown][]) await attempt(exists, "PUT", "expectedUpdatedAt", form, write);
    }
    expectAtLeast(2_500, "conditions", count);
    await expectOnlyKnown("conditions", problems);
  });

  /** RFC 9110, section 12.5.3. The content is the same in each coding, and nobody gets one that he has excluded. */
  it("choose a coding that the reader takes", async () => {
    const schema = emptyProject("large", { note: "x".repeat(100_000) });
    await put("large", schema);
    const plain = (await read("large", { "accept-encoding": "identity" })).text;
    const weights = ["", ";q=1", ";q=0.5", "; q=0.001", ";q=0", ";q=0.000", ";Q=0"];
    const coded = ["gzip", "GZIP", "x-gzip", "*"].flatMap((coding) => weights.map((weight) => coding + weight));
    const forms = ["", "identity", "br", "deflate, br", ...coded, ...coded.flatMap((form) => [`identity, ${form}`, `br, ${form} `, `identity;q=0, ${form}`, `gzip;q=0, ${form}`])];
    for (const form of forms) {
      const { headers, bytes } = await read("large", { "accept-encoding": form });
      const coding = headers["content-encoding"];
      expect(coding === "gzip" ? gunzipSync(bytes).toString() : bytes.toString(), form).toBe(plain);
      expect(headers.vary, form).toMatch(/accept-encoding/i);
      const own = new Map(form.toLowerCase().split(",").map((part) => part.split(";").map((text) => text.trim())).map(([name, weight = "q=1"]) => [name.replace("x-", ""), Number(weight.slice(2))]));
      if (coding) expect(own.get(coding) ?? own.get("*") ?? 0, `${coding} for ${form}`).toBeGreaterThan(0);
    }
  });
});

describe("A saved project", () => {
  /** Law: what can be saved is read back byte for byte, whatever JSON it holds. */
  it("is read back as it was sent", async () => {
    const nested = (depth: number) => "[".repeat(depth) + "]".repeat(depth);
    const nestedObjects = (depth: number) => '{"a":'.repeat(depth) + "1" + "}".repeat(depth);
    const texts: Record<string, string> = {
      ...Object.fromEntries([1, 10, 100, 500, 999, 1_000, 1_001, 1_500, 2_000, 3_000].flatMap((depth) => [[`${depth} nested lists`, nested(depth)], [`${depth} nested objects`, nestedObjects(depth)]])),
      ...Object.fromEntries(["0", "-0", "1e400", "-1e-400", "1.0", "1E5", "0.1", "9007199254740993", "123456789012345678901234567890"].map((number) => [`the number ${number}`, number])),
      ...Object.fromEntries(["", "\u0000", "\\", '"', "/", "\u2028\u2029", "\u007f\u0085", "\ufeff", "\ufffe\uffff", "\ud83d\ude00", "\ud83d", "\ude00", "e\u0301\u00e9", "\u202eabc", "\u1112\u1161\u11ab", "<script>", "'; --", "%00%zz", "\r\n\t"].map((text) => [`the text ${JSON.stringify(text)}`, JSON.stringify(text)])),
      ...Object.fromEntries(["__proto__", "constructor", "toString", "", "a.b", "0", "length", "schema"].map((key) => [`the key "${key}"`, `{${JSON.stringify(key)}:{"a":1},"b":2,"10":3,"9":4}`])),
      "the same key twice": '{"a":1,"a":2}',
      "spaces between all parts": '{ "a" : [ 1 , 2 ] , "b" : null }',
      "a long text": JSON.stringify("\uac00".repeat(300_000)),
      "a long list": `[${"0,".repeat(100_000)}0]`,
    };
    const faults: string[] = [];
    let saved = 0;
    for (const [what, text] of Object.entries(texts)) {
      const sent = `{"version":1,"name":"any","entities":[],"note":${text}}`;
      const { status } = await server.ask({ method: "PUT", url: address("any"), body: `{"schema":${sent}}`, headers: { cookie } });
      if (status >= 500) faults.push(`${what}: ${status} when saved`);
      if (status !== 200) continue;
      saved++;
      const answer = await read("any");
      if (answer.status !== 200) { faults.push(`${what}: ${answer.status} when read`); continue; }
      // As the app writes it, which is how it sends every project.
      if (!answer.text.startsWith(`{"schema":${JSON.stringify(JSON.parse(sent))},"`)) faults.push(`${what}: something else is read`);
    }
    expectAtLeast(50, "projects", saved);
    expectNoFaults(faults);
  });

  /**
   * Law: after a save that the app calls successful the server has exactly what the
   * app has, and after a refused one it has what it had. The app sends large
   * projects as a change to the last one, so the steps are those of a long session.
   */
  it("is what the app has, however it got there", async () => {
    const random = createRandom(1);
    const page = new Page(server, cookie);
    let id = 0;
    const table = (): Schema["entities"][number] => ({
      id: `t${++id}`, name: `table_${id}`, position: { x: id * 10, y: 0 }, width: 200, height: 100,
      columns: Array.from({ length: random.below(8) }, (_, i) => ({ id: `c${id}_${i}`, name: `column_${i}`, type: "varchar(100)", nullable: true, isPrimaryKey: i === 0, isForeignKey: false, comment: random.pick(["", "가", "a \\ \"b\"", "\ud83d"]) })),
    });
    let schema: Schema = { version: 1, name: "session", entities: Array.from({ length: 200 }, table), relations: [], viewport: { x: 0, y: 0, zoom: 1 } };
    const past = [schema];
    const change = <T>(list: T[], at: number, make: (item: T) => T) => list.map((item, i) => (i === at ? make(item) : item));
    const steps: ((schema: Schema) => Schema)[] = [
      (s) => ({ ...s, entities: change(s.entities, random.below(s.entities.length), (entity) => ({ ...entity, position: { x: random.below(1_000), y: 0.5 } })) }),
      (s) => ({ ...s, entities: change(s.entities, random.below(s.entities.length), (entity) => ({ ...entity, columns: entity.columns.toReversed() })) }),
      (s) => ({ ...s, entities: change(s.entities, random.below(s.entities.length), (entity) => ({ ...table(), columns: entity.columns })) }),
      (s) => ({ ...s, entities: s.entities.toSpliced(random.below(s.entities.length), 0, table(), table()) }),
      (s) => ({ ...s, entities: s.entities.toSpliced(random.below(s.entities.length), 3) }),
      (s) => ({ ...s, entities: [...s.entities.slice(50), ...s.entities.slice(0, 50)] }),
      (s) => ({ ...s, entities: s.entities.toSorted((a, b) => (a.name < b.name ? -1 : 1)) }),
      (s) => ({ ...s, relations: [...s.relations, { id: `r${++id}`, sourceEntityId: "t1", sourceColumnId: "c1_0", targetEntityId: "t2", targetColumnId: "c2_0", cardinality: "N:1", source: "manual" }] }),
      (s) => ({ ...s, relations: s.relations.slice(1).toReversed() }),
      (s) => ({ ...s, viewport: { x: -random.next(), y: 1e21, zoom: 1e-7 } }),
      (s) => s,
      () => random.pick(past),
    ];
    const onServer = async () => (await read("session")).text.replace(/^\{"schema":(.*),"updatedAt".*$/s, "$1");
    await page.save(schema, true);
    for (let i = 0; i < 80; i++) {
      schema = random.pick(steps)(random.pick(steps)(schema));
      past.push(schema);
      if (random.below(8) === 0) {
        const theirs = emptyProject("session", { by: i });
        await put("session", theirs);
        await expect(page.save(schema), `step ${i}: a conflict`).rejects.toThrow();
        expect(await onServer(), `step ${i}`).toBe(JSON.stringify(theirs));
        await page.load("session");
      }
      await page.save(schema);
      expect(await onServer(), `step ${i}`).toBe(JSON.stringify(schema));
      if (random.below(8) === 0) expect(await page.load("session"), `step ${i}: reload`).not.toBeNull();
    }
    expectAtLeast(20, "changes", page.methods.filter((method) => method === "PATCH").length);
  });

  /** Law: a name that the app lets people type works for saving, listing, opening, being there and deleting. */
  it("can have any name that the dialog takes", async () => {
    const printable = Array.from({ length: 95 }, (_, i) => String.fromCharCode(32 + i));
    const words = ["café", "Müller", "Łódź", "Ελλάδα", "заказ", "Հայերեն", "עברית", "عربي", "हिन्दी", "বাংলা", "தமிழ்", "ไทย", "ລາວ", "မြန်မာ", "ქართული", "አማርኛ", "ខ្មែរ", "ひらがな", "カタカナ", "注文", "한국어", "ㅋㅋ", "Tiếng Việt", "😀", "№ 5", "5 €", "½", "“a”", "a\u00a0b", "e\u0301"];
    const lengths = [1, 2, 10, 50, 64, 80, 99, 100, 101, 110, 119, 120, 121, 128, 200, 255, 256, 257, 300];
    const names: [string, string][] = [
      ...printable.map((sign): [string, string] => ["signs", `a${sign}b`]),
      ...words.map((word): [string, string] => ["words", word]),
      ...lengths.flatMap((length): [string, string][] => [["lengths, Latin", "a".repeat(length)], ["lengths, Korean", "가".repeat(length)]]),
      ...[".", "..", "...", "-", "_", "con", "null", "undefined", "__proto__", "constructor", "0", "a..b", "a/..", "projects"].map((name): [string, string] => ["special names", name]),
    ];
    const problems = new Map<string, string[]>();
    for (const [kind, name] of names) {
      const steps = {
        save: () => put(name, emptyProject(name), { "if-none-match": "*" }),
        open: () => read(name),
        "be in": () => server.ask({ method: "POST", url: `/api/presence/${encodeURIComponent(name)}`, body: { clientId: "0123456789abcdef" }, headers: { cookie } }),
        delete: async () => server.ask({ method: "DELETE", url: address(name), headers: { cookie, "if-match": (await read(name)).headers.etag } }),
      };
      const failed: string[] = [];
      for (const [step, run] of Object.entries(steps)) {
        if ((await run()).status !== 200) failed.push(step);
        if (step === "save" && failed.length > 0) break;
      }
      const what = `${kind}, cannot ${failed.join(", ")}`;
      if (failed.length > 0) problems.set(what, [...problems.get(what) ?? [], kind.startsWith("lengths") ? String(name.length) : JSON.stringify(name)]);
    }
    await expectOnlyKnown("project-names", [...problems].map(([what, list]) => `${what}: ${list.join(" ")}`));
  });
});
