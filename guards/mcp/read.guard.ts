import { afterAll, beforeAll, expect, it } from "vitest";
import { NAMES, SIGNS, TEXTS } from "../export/drawings";
import { dbml, mermaidER } from "../export/targets";
import { expectSteadyGrowthOfAsync, NEARLY_QUADRATIC } from "../lib/growth";
import { compare, startMySQL, startPostgres } from "../lib/judges";
import { expectAtLeast, expectOnlyKnown } from "../lib/known";
import { createRandom } from "../lib/random";
import {
  createColumn, createDiagram, createEntity, createRelation, ErdServer, inputOf, isArgumentError, readAlternatives, readDescription, readExport,
  readJoin, readLines, readLink, readProjects, readSearch, selectedByLink, type AI, type Diagram, type Reply, type ToolName,
} from "../product/mcp";
import { TEXTS as SQL_TEXTS } from "../sql/texts";
import { tableTitles } from "./ledger";
import { checkSchema, invalidArgs, type Schema } from "./read-inputs";

let erd: ErdServer;
let ai: AI;
beforeAll(async () => {
  erd = await ErdServer.start();
  ai = await erd.connect();
});
afterAll(() => erd.stop());

const range = <T>(length: number, make: (i: number) => T) => Array.from({ length }, (_, i) => make(i));
const column = (name: string) => createColumn({ name, type: "integer" });
const sorted = (items: string[]) => items.toSorted();

function lines(reply: Reply) {
  let prose = reply.text;
  if (!reply.isError && reply.tool === "export_schema") prose = prose.slice(readExport(reply).text.length);
  if (!reply.isError && reply.tool === "find_join_path") {
    for (const block of readJoin(reply).blocks) prose = prose.replace(block.sql, "");
  }
  expect(prose.replaceAll("\n", ""), reply.tool).not.toMatch(/[\p{Cc}\p{DI}\p{Zl}\p{Zp}]/u);
  return readLines(reply).map(({ kind }) => kind);
}

/** Law: every saved project is listed once, most recent first, including projects without tables. */
it("read lists projects in save order and distinguishes empty projects from missing ones", async () => {
  expect(readProjects(await ai.call("list_projects"))).toEqual([]);
  const project = "empty";
  for (const name of [project, "주문", "books", project]) {
    erd.write(createDiagram(name));
    const list = readProjects(await ai.call("list_projects"));
    expect(sorted(list.map(p => p.name))).toEqual(sorted(erd.list()));
    const times = list.map(p => p.savedAt);
    expect(times).toEqual(sorted(times).reverse());
    for (const item of list) expect(erd.read(item.name)!.version.split(" ")[0]).toBe(item.savedAt);
  }
  const empty = readDescription(await ai.call("read_schema", { project }));
  expect(empty.counts).toEqual({ tables: 0, relations: 0 });
  expect(empty.tables).toEqual([]);
  expect(readSearch(await ai.call("search_schema", { project, query: "a" }))).toEqual({ count: 0, found: [] });
  expectAtLeast(3, "empty projects", erd.list().length);
  for (const name of [project, "주문", "books"]) erd.remove(name);
});

/** Law: an unknown selection cannot silently give the whole project or just the valid part. */
it("read refuses unknown choices and empty queries", async () => {
  const project = "choices";
  let seen = 0;
  for (const count of [0, 4, 25]) {
    const tables = range(count, i => createEntity({ name: "books_" + i, domain: "Store", columns: [column("id")] }));
    erd.write(createDiagram(project, tables));
    const before = erd.read(project);
    const cases: [ToolName, object][] = [
      ["read_schema", { domain: "" }], ["read_schema", { domain: "Stre" }],
      ["read_schema", { tables: ["books_0", "absent"] }], ["read_schema", { tables: ["books"] }],
      ["export_schema", { format: "json", tables: ["books_0", "absent"] }],
      ["search_schema", { query: "  " }], ["read_schema", { tables: [" "] }],
    ];
    for (const [tool, args] of cases) {
      const reply = await ai.call(tool, { project, ...args });
      expect(reply.isError, JSON.stringify(args)).toBe(true);
      lines(reply);
      seen++;
    }
    expect(erd.read(project)).toEqual(before);
  }
  expectAtLeast(21, "invalid choices", seen);
});

/** Law: Stored text leaves the line structure of a short answer unchanged. */
it("read keeps the same lines when the words of a drawing change", async () => {
  const characters = [0x200b, 0x200c, 0x200d, 0x2060, ...range(5, i => 0x202a + i), ...range(4, i => 0x2066 + i)];
  const texts = [...new Set([...NAMES, ...SIGNS, ...TEXTS, ...SQL_TEXTS, ...characters.map(n => String.fromCodePoint(n))])];
  const project = "words";
  async function show(words: string[]) {
    erd.write(createDiagram(project, words.map((word, i) => {
      const value = `word${i} ${word} end`;
      return createEntity({ name: value, domain: "Books", comment: value,
        columns: [createColumn({ name: value, type: value, defaultValue: value, comment: value })] });
    })));
    const replies = [
      await ai.call("read_schema", { project, domain: "Books" }),
      await ai.call("search_schema", { project, query: "word" }),
      await ai.call("read_schema", { project, tables: ["absent"] }),
    ];
    expect(replies.map(r => r.isError)).toEqual([false, false, true]);
    return replies.map(lines);
  }
  const short = texts.filter(t => t.length <= 500);
  for (let i = 0; i < short.length; i += 8) {
    const batch = short.slice(i, i + 8);
    expect(await show(batch), JSON.stringify(batch)).toEqual(await show(batch.map(() => "plain")));
  }
  expectAtLeast(1000, "different texts", short.length);
});

function drawing(project: string) {
  const names = ["orders", "people", "places", "select"];
  // Each pair gives the child first, even when the drawing stores the parent first.
  const pairs = [[0, 1], [0, 2], [1, 1], [2, 3], [3, 0], [0, 1], [2, 1], [3, 2]];
  const kinds = ["N:1", "1:1", "N:1", "1:N", "N:M", "N:1", "N:1", "N:1"] as const;
  const inferred = 6;
  const proposed = 7;
  const tables = names.map((name, i) => createEntity({
    name, domain: i % 2 ? "Blue" : "Gold", comment: `table ${i}`,
    columns: [createColumn({ name: "id", type: "integer", isPrimaryKey: true, nullable: false })],
  }));
  const relations = pairs.map(([from, to], i) => {
    const cardinality = kinds[i];
    const key = createColumn({ name: "ref_" + i, type: "integer", isForeignKey: i !== inferred && i !== proposed && cardinality !== "N:M", isUnique: cardinality === "1:1" });
    tables[from].columns.push(key);
    const child = [tables[from].id, key.id];
    const parent = [tables[to].id, tables[to].columns[0].id];
    const [source, target] = cardinality === "1:N" ? [parent, child] : [child, parent];
    return createRelation({ sourceEntityId: source[0], sourceColumnId: source[1], targetEntityId: target[0], targetColumnId: target[1],
      cardinality, source: i === inferred ? "inferred" : i === proposed ? "ai" : "manual" });
  });
  return { diagram: createDiagram(project, tables, relations), names, pairs, kinds, inferred, proposed };
}

/** Law: Every selected table shows its columns and both ends of its relations. */
it("read shows the columns and both ends of every relation in the chosen tables", async () => {
  const project = "paths";
  const { diagram, names, pairs, kinds, inferred, proposed } = drawing(project);
  const [orders, people, places, last] = diagram.entities;
  diagram.entities.forEach((table, i) => { table.status = (["new", "modified", "existing", "deprecated"] as const)[i]; });
  Object.assign(diagram.relations[0], { onDelete: "SET NULL", onUpdate: "CASCADE" });
  diagram.relations[2].onDelete = "RESTRICT";
  diagram.relations[3].onUpdate = "NO ACTION";
  orders.columns.push(...range(16, i => createColumn({
    name: "field" + i, type: "varchar(20)", nullable: Boolean(i & 1), isUnique: Boolean(i & 2),
    comment: i & 4 ? "field notes" : "", defaultValue: i & 8 ? "'ready'" : "",
  })));
  people.columns[0].isAutoIncrement = true;
  places.columns.push(createColumn({ name: "loose", type: "integer", isForeignKey: true }));
  last.comment = "";
  last.columns[0].primaryKeyPosition = 2;
  last.columns.push({ ...createColumn({ name: "part", type: "integer", isPrimaryKey: true, nullable: false }), primaryKeyPosition: 1 });
  erd.write(diagram);
  let seen = 0;
  async function check(args: Record<string, unknown>, wanted: number[]) {
    const reply = await ai.call("read_schema", { project, ...args });
    expect(reply.isError, JSON.stringify(args)).toBe(false);
    const answer = readDescription(reply);
    expect(answer.counts).toEqual({ tables: names.length, relations: pairs.length });
    expect(sorted(answer.tables.map(t => t.name)), JSON.stringify(args)).toEqual(sorted(wanted.map(i => names[i])));
    for (const table of answer.tables) {
      const i = names.indexOf(table.name);
      const source = diagram.entities[i];
      expect([table.domain, table.comment, table.status]).toEqual([source.domain, source.comment || undefined, source.status]);
      expect(table.columns.map(({ text, ...fields }) => fields), table.name).toEqual(source.columns.map(c => {
        const references = pairs.flatMap(([a, b], j) => {
          if (a !== i || c.name !== "ref_" + j) return [];
          const { onDelete, onUpdate } = diagram.relations[j];
          return [{ to: names[b] + ".id", cardinality: kinds[j] === "1:N" ? "N:1" : kinds[j], isSuggestion: j === inferred || j === proposed, onDelete, onUpdate }];
        });
        return {
          name: c.name, type: c.type, keyPlace: c.isPrimaryKey ? c.primaryKeyPosition ?? 1 : undefined,
          isRequired: !c.nullable, isUnique: c.isUnique, isCounter: c.isAutoIncrement, defaultValue: c.defaultValue || undefined,
          comment: c.comment || undefined, isLooseKey: c.isForeignKey && !references.length, references,
        };
      }));
      const incoming = pairs.flatMap(([a, b], j) => b === i ? [{ child: names[a] + ".ref_" + j, parent: "id", isSuggestion: j === inferred || j === proposed }] : []);
      const byChild = (x: { child: string }, y: { child: string }) => x.child.localeCompare(y.child);
      expect(table.referrers.more).toBe(0);
      expect(table.referrers.items.toSorted(byChild)).toEqual(incoming.sort(byChild));
      seen++;
    }
  }
  await check({}, [0, 1, 2, 3]);
  await check({ domain: "Gold" }, [0, 2]);
  await check({ domain: " blue " }, [1, 3]);
  await check({ tables: ["orders", "places", "orders"] }, [0, 2]);
  await check({ tables: ["orders"], domain: "Blue" }, [0, 1, 3]);
  for (const [i, name] of names.entries()) {
    let near = new Set([i]);
    for (let depth = 0; depth <= 3; depth++) {
      await check({ tables: [name], depth }, [...near]);
      near = new Set([...near, ...pairs.filter(pair => pair.some(n => near.has(n))).flat()]);
    }
  }
  // In the dense drawing every table is within two steps. A chain distinguishes all depths.
  erd.write(large(6, "chain"));
  for (let depth = 0; depth <= 3; depth++) {
    const answer = readDescription(await ai.call("read_schema", { project: "growth6", tables: ["book0"], depth }));
    expect(sorted(answer.tables.map(t => t.name))).toEqual(range(depth + 1, i => "book" + i));
  }
  expectAtLeast(45, "tables with their relations", seen);
});

/** Names of one project that read the same on a line, or where one reads like the number of another. */
const LOOKALIKES = [
  ["a", " a"], ["a", " a~1"], ["a", "a", " a~2"], [" padded ", "padded"], ["x\ny", "x y"], ["a\u200b", "a", "A"], [" a", "a ", "a\u200b", "a\u0001"],
];

/** Law: what is deleted by the name that an answer shows is the table or the column that it shows, and nothing else. */
it("deletes what has the shown name, also if another name looks like it", async () => {
  const project = "lookalikes";
  let count = 0;
  for (const group of LOOKALIKES) {
    const numbered = tableTitles(group.map((name) => ({ name })));
    const names = [...new Set(group)];
    const draw = () => createDiagram(project, [...group.map((name, i) => createEntity({ name, columns: [column("mark" + i)] })), createEntity({ name: "columns", columns: names.map(column) })]);
    for (let at = 0; at < group.length + names.length; at++) {
      const diagram = draw();
      erd.write(diagram);
      const shown = readDescription(await ai.call("read_schema", { project }), [...numbered, "columns", ...numbered.map((_, i) => "mark" + i)]);
      const isTable = at < group.length;
      const owner = shown.tables.at(-1)!;
      const name = isTable ? shown.tables[at].name : owner.columns[at - group.length].name;
      const input = inputOf(name, isTable ? numbered : names);
      const wanted = structuredClone(diagram.entities).filter((_, i) => !isTable || i !== at);
      if (!isTable) wanted.at(-1)!.columns.splice(at - group.length, 1);
      const label = `${JSON.stringify(group)}: ${JSON.stringify(name)}`;
      // edit_schema takes no line breaks and control characters.
      const isRefused = /\p{Cc}/u.test(input);
      const how = isTable && at % 2 === 0
        ? await ai.call("import_sql", { project, sql: "CREATE TABLE other (id int)", delete_tables: [input] })
        : await ai.call("edit_schema", { project, operations: [isTable ? { op: "delete_table", table: input } : { op: "delete_column", table: "columns", column: input }] });
      const isImport = how.tool === "import_sql";
      if (isRefused && !isImport) expect(how.isError, label).toBe(true);
      else expect(how.isError, `${label}: ${how.text}`).toBeFalsy();
      const left = erd.read(project)!.diagram.entities.filter((table) => table.name !== "other").map((table) => [table.name, table.columns.map((own) => own.name)]);
      expect(left, label).toEqual((isRefused && !isImport ? diagram.entities : wanted).map((table) => [table.name, table.columns.map((own) => own.name)]));
      count++;
    }
  }
  expectAtLeast(30, "deletions by a shown name", count);
  erd.write(createDiagram(project, [" a", "a ", "a\u200b"].map((name) => createEntity({ name }))));
  const refusal = await ai.call("read_schema", { project, tables: ["a"] });
  expect(refusal.isError).toBe(true);
  expect(readAlternatives(refusal)).toEqual([" a", "a ", "a\u200b"]);
});

/** Law: A displayed name and its link identify the very same table. */
it("read names lead back to the same table in the tool and in the app", async () => {
  const project = "판매 books";
  const faults = new Set<string>();
  let opened = 0;
  const names = [...new Set(['say "hi"', "x".repeat(256), "x".repeat(257), ...NAMES.filter(n => n.trim())])];
  const groups = [["twins", "twins", "twins"], ["a", "a", "a~2"], ...LOOKALIKES, ...range(Math.ceil(names.length / 10), i => names.slice(i * 10, i * 10 + 10))];
  for (const group of groups) {
    const diagram = createDiagram(project, group.map((name, i) => createEntity({ name, domain: "Books", columns: [column("mark" + i)] })));
    erd.write(diagram);
    const all = readDescription(await ai.call("read_schema", { project }), group);
    expect(all.tables).toHaveLength(group.length);
    expect(sorted(all.tables.flatMap(t => t.columns.map(c => c.name)))).toEqual(sorted(group.map((_, i) => "mark" + i)));
    for (const table of all.tables) {
      const mark = table.columns[0].name;
      const original = diagram.entities.find(t => t.columns[0].name === mark)!;
      const reply = await ai.call("read_schema", { project, tables: [inputOf(table.name, group)] });
      const note = (what: string) => {
        const name = original.name;
        const show = (value: string) => value.length > 128 ? `${value.length} characters ending in ${value.slice(-3)}` :
          JSON.stringify(value).replace(/\p{DI}/gu, c => "\\u" + c.charCodeAt(0).toString(16));
        const key = `${what}: ${show(name)} shown as ${show(table.name)} (${mark})`;
        faults.add(key);
      };
      if (reply.isError) { note("refused"); continue; }
      const result = readDescription(reply, group);
      if (result.tables.length !== 1 || result.tables[0].columns[0]?.name !== mark) note("wrong table");
      const link = readLink(reply);
      expect(link.origin).toBe(erd.origin);
      const selected = selectedByLink(link.search, diagram);
      expect(selected.project).toBe(project);
      if (selected.id !== original.id) note("wrong link");
      opened++;
    }
  }
  expectAtLeast(120, "links opened", opened);
  await expectOnlyKnown("read-names", sorted([...faults]));
});

/** Law: A long answer accounts for what it leaves out. */
it("read accounts for everything even when only part fits", async () => {
  let seen = 0;
  for (const [count, width, length] of [[1500, 1, 0], [12, 300, 0], [5, 1, 35000]]) {
    const project = "large" + count;
    const tables = range(count, i => createEntity({ name: "book_" + i, domain: "Books", comment: count === 1500 ? "long description of this book" : undefined,
      columns: range(width, j => createColumn({ name: "page_" + j, type: "text", comment: "a".repeat(length) })) }));
    erd.write(createDiagram(project, tables));
    const all = readDescription(await ai.call("read_schema", { project }));
    expect(all.counts).toEqual({ tables: count, relations: 0 });
    const names = tables.map(t => t.name);
    if (all.overview) {
      expect(all.overview).toHaveLength(1);
      const [group] = all.overview;
      expect(group.domain).toBe("Books");
      expect(group.count).toBe(count);
      expect(group.tables.names).toEqual(names.slice(0, group.tables.names.length));
      expect(group.tables.names.length + group.tables.more).toBe(count);
    } else expect(all.tables.map(t => t.name)).toEqual(names);
    for (const args of [{ domain: "Books" }, { tables: names.slice(-100) }]) {
      const part = readDescription(await ai.call("read_schema", { project, ...args }));
      const wanted = args.tables ?? names;
      const shown = [...part.tables.map(t => t.name), ...part.notShown.names];
      expect(shown).toEqual(wanted.slice(0, shown.length));
      expect(shown.length + part.notShown.more).toBe(wanted.length);
      expectAtLeast(1, "whole tables", part.tables.length);
      for (const table of part.tables) {
        expect(table.columns.map(c => c.name)).toEqual(tables[0].columns.map(c => c.name));
        if (length) expect(table.columns[0].comment).toHaveLength(length);
        seen += table.columns.length;
      }
    }
    const result = readSearch(await ai.call("search_schema", { project, query: "page" }));
    expect(result.count).toBe(count * width);
    const possible = new Set(tables.flatMap(t => t.columns.map(c => t.name + "." + c.name)));
    expectAtLeast(1, "search hits", result.found.length);
    for (const hit of result.found) expect(possible.delete(hit.name)).toBe(true);
    erd.remove(project);
  }
  const project = "many references";
  const parent = createEntity({ name: "parent", columns: [column("id")] });
  const children = range(200, i => createEntity({ name: "child_" + i, columns: [column("ref")] }));
  const relations = children.map(child => createRelation({ sourceEntityId: child.id, sourceColumnId: child.columns[0].id,
    targetEntityId: parent.id, targetColumnId: parent.columns[0].id, cardinality: "N:1" }));
  erd.write(createDiagram(project, [parent, ...children], relations));
  const { referrers } = readDescription(await ai.call("read_schema", { project, tables: ["parent"] })).tables[0];
  expect(referrers.items.length + referrers.more).toBe(children.length);
  expect(referrers.items.map(r => r.child)).toEqual(children.slice(0, referrers.items.length).map(t => t.name + ".ref"));
  expectAtLeast(1000, "columns read", seen);
});

/** Law: All words must match, with at least one in the column for a column hit. */
it("read search finds all words across a column and its table", async () => {
  const project = "catalogue";
  const random = createRandom(903);
  const words = ["Blue", "green", "BOOK", "order", "주문", "상태", "Café", "date", "text", "int"];
  const tables = range(18, i => createEntity({
    name: random.pick(words) + "_" + i, comment: random.pick(words),
    columns: range(5, j => createColumn({ name: random.pick(words) + "_" + j, comment: random.pick(words), type: random.pick(["integer", "text", "date"]) })),
  }));
  erd.write(createDiagram(project, tables));
  const fold = (s: string) => s.normalize("NFC").toLowerCase();
  const entries = tables.flatMap(t => {
    const parent = [t.name, t.comment!].map(fold);
    return [{ key: "table " + t.name, parent, own: parent },
      ...t.columns.map(c => ({ key: "column " + t.name + "." + c.name, parent, own: [c.name, c.comment!, c.type].map(fold) }))];
  });
  const queries = [tables[0].name + "." + tables[0].columns[0].name, ...words, "never", "cafe\u0301", "oo", ...words.flatMap(a => words.map(b => a.toUpperCase() + "  " + b)),
    ...range(60, () => [random.pick(words), random.pick(words), random.pick(words)].join(" "))];
  let matches = 0;
  const symbols = [".", "...", ...SIGNS.filter(s => /^[\p{P}\p{S}]+$/u.test(s))];
  for (const query of [...queries, ...symbols]) {
    const result = readSearch(await ai.call("search_schema", { project, query }));
    const hits = result.found.map(hit => hit.kind + " " + hit.name);
    expect(hits, query).toHaveLength(result.count);
    if (!/\p{L}/u.test(query)) {
      const possible = new Set(entries.map(e => e.key));
      for (const hit of hits) expect(possible.delete(hit), query).toBe(true);
      continue;
    }
    const terms = fold(query).split(/[\s.]+/);
    const expected = entries.filter(({ parent, own }) =>
      terms.every(term => [...parent, ...own].some(field => field.includes(term))) &&
      terms.some(term => own.some(field => field.includes(term))));
    expect(sorted(hits), query).toEqual(sorted(expected.map(e => e.key)));
    matches += hits.length;
  }
  expectAtLeast(30, "queries with only signs", symbols.length);
  expectAtLeast(170, "queries with words", queries.length);
  expectAtLeast(500, "matches", matches);
});

const formats = ["postgresql", "mysql", "dbml", "mermaid", "json"] as const;

/** Law: each export contains exactly the selected tables and internal edges, and reports every crossing. */
for (const format of formats) {
  it.skipIf(format === "mysql" && !process.env.GUARDS_MYSQL_URL && !process.env.CI)(`read exports every nonempty subset to ${format}`, async () => {
    const project = "export_" + format;
    const { diagram, names, pairs, kinds, inferred } = drawing(project);
    erd.write(diagram);
    const db = format === "mysql" ? await startMySQL(process.env.GUARDS_MYSQL_URL) : format === "postgresql" ? await startPostgres() : undefined;
    try {
      const facts = db && await db.describe(readExport(await ai.call("export_schema", { project, format })).text);
      if (facts) {
        expect(sorted(facts.flatMap(({ fact }) => /^table /.test(fact) ? [fact.split(" ")[1]] : []))).toEqual(sorted(names));
        expect(sorted(facts.map(f => f.fact).filter(f => f.startsWith("foreign key ")))).toEqual(
          sorted(pairs.flatMap(([a, b], i) => i === inferred || kinds[i] === "N:M" ? [] : [`foreign key ${names[a]} (ref_${i}) to ${names[b]} (id)`])));
      }
      const missing = new Map<string, number>();
      let seen = 0;
      for (let mask = 1; mask < 2 ** names.length; mask++) {
        const chosen = (i: number) => Boolean(mask & (1 << i));
        const tables = names.filter((_, i) => chosen(i)).reverse();
        const part = readExport(await ai.call("export_schema", { project, format, tables }));
        const inside = (i: number) => pairs[i].every(chosen);
        // Inferred matches survive as relations only in JSON. AI proposals also appear in the other four formats.
        const cut = pairs.flatMap(([a, b], i) => (i !== inferred || format === "json") && chosen(a) !== chosen(b) ? [{ edge: `${names[a]}.ref_${i} to ${names[b]}.id`, isTwoWay: kinds[i] === "N:M" }] : []);
        if (db && facts) {
          const expected = facts.filter(({ fact }) => {
            const [, table, parent] = /^(?:table|column|primary key|unique|foreign key) (\w+)(?: \(\w+\) to (\w+))?/.exec(fact)!;
            return tables.includes(table) && (!parent || tables.includes(parent));
          });
          expect(compare(expected, await db.describe(part.text)), tables.join(",")).toEqual([]);
        } else if (format === "json") {
          const raw: Diagram = JSON.parse(part.text);
          expect(raw.entities).toEqual(diagram.entities.filter((_, i) => chosen(i)));
          const ends = (relations: Diagram["relations"]) => relations.map(r => [r.sourceEntityId, r.sourceColumnId, r.targetEntityId, r.targetColumnId, r.cardinality, r.source]).sort();
          expect(ends(raw.relations)).toEqual(ends(diagram.relations.filter((_, i) => inside(i))));
        } else {
          const target = format === "dbml" ? dbml : mermaidER;
          // No hints from the drawing: use the names the parser actually saw.
          const parsed = await target.read(part.text, { tables: [], relations: [] });
          const actual = parsed.map(f => f.fact.split(" -- ")[0]).filter(f => /^(table|relation) /.test(f));
          const edges = pairs.flatMap(([a, b], i) => {
            if (!inside(i) || i === inferred) return [];
            const child = kinds[i] === "1:1" ? "one" : "many";
            const parent = kinds[i] === "N:M" ? "many" : "one";
            const ends = format === "dbml" ? [`${names[a]} (ref_${i}) ${child}`, `${names[b]} (id) ${parent}`] :
              [names[a] + " " + child, names[b] + " " + parent];
            return ["relation " + sorted(ends).join(" to ")];
          });
          expect(sorted(actual), tables.join(",")).toEqual(sorted([...tables.map(t => "table " + t), ...edges]));
        }
        expect(part.cutRelations.more).toBe(0);
        for (const { child, parent } of part.cutRelations.items) {
          // Nothing says which end of an N:M relation comes first.
          const at = cut.findIndex(({ edge, isTwoWay }) => edge === `${child} to ${parent}` || (isTwoWay && edge === `${parent} to ${child}`));
          expect(at, `${tables.join(",")}: ${child} to ${parent}`).toBeGreaterThanOrEqual(0);
          cut.splice(at, 1);
        }
        for (const { edge } of cut) missing.set(edge, (missing.get(edge) ?? 0) + 1);
        seen++;
      }
      expectAtLeast(15, "subsets", seen);
      await expectOnlyKnown("read-cut-" + format, sorted([...missing].map(([edge, count]) => `${edge} missing from ${count} reports`)));
    } finally { await db?.stop(); }
  });
}

/** Law: also a relation that is the only one between the chosen tables and the others is reported, whichever of its ends was chosen. */
it("read exports report a single crossing", async () => {
  const make = (name: string) => createEntity({ name, columns: ["id", "ref"].map(column => createColumn({ name: column, type: "integer", isPrimaryKey: column === "id", nullable: column !== "id" })) });
  for (const cardinality of ["N:1", "1:N", "1:1", "N:M"] as const) {
    const [child, parent, other] = ["child", "parent", "other"].map(make);
    const project = "single " + cardinality.replace(":", " to ");
    const ends = [[child.id, child.columns[1].id], [parent.id, parent.columns[0].id]];
    // A 1:N relation begins at the parent.
    const [source, target] = cardinality === "1:N" ? ends.toReversed() : ends;
    erd.write(createDiagram(project, [child, parent, other], [createRelation({ sourceEntityId: source[0], sourceColumnId: source[1], targetEntityId: target[0], targetColumnId: target[1], cardinality })]));
    for (const format of formats) {
      for (const [tables, count] of [[["child"], 1], [["parent"], 1], [["parent", "other"], 1], [["child", "parent"], 0], [["other"], 0]] as const) {
        const { cutRelations: { items, more } } = readExport(await ai.call("export_schema", { project, format, tables: [...tables] }));
        // Nothing says which end of an N:M relation comes first.
        const shown = items.map((own) => (cardinality === "N:M" ? [own.child, own.parent].sort() : [own.child, own.parent]));
        expect({ shown, more }, `${cardinality} in ${format}: ${tables.join()}`).toEqual({ shown: Array(count).fill(["child.ref", "parent.id"]), more: 0 });
      }
    }
  }
});

/** Law: only selected columns whose defaults are absent in SQL are reported as omitted. */
it("read reports omitted defaults for just the chosen tables", async () => {
  const project = "defaults";
  const names = ["books", "pages"];
  erd.write(createDiagram(project, names.map(name => createEntity({ name, columns: [
    createColumn({ name: "state", type: "text", defaultValue: "pending" }),
    createColumn({ name: "title", type: "text", defaultValue: "'pending'" }),
  ] }))));
  let seen = 0;
  for (const format of ["postgresql", "mysql"]) {
    for (const tables of [undefined, ["books"], ["pages"]]) {
      const result = readExport(await ai.call("export_schema", { project, format, tables }));
      expect(result.withoutDefault.more).toBe(0);
      expect(result.withoutDefault.names).toHaveLength((tables ?? names).length);
      for (const table of tables ?? names) expect(result.withoutDefault.names.some(n => n.includes(table + ".state") && n.includes("pending"))).toBe(true);
      seen++;
    }
  }
  expectAtLeast(6, "SQL exports", seen);
});

/** Law: All tools keep their reply structure and link to the saved result. */
it("read keeps the shape of replies across all tools and opens links after changes", async () => {
  const project = "Books";
  const name = "New books";
  async function run(word: string) {
    const { diagram } = drawing(project);
    diagram.entities[0].comment = word;
    diagram.entities[0].columns[0].comment = word;
    erd.write(diagram);
    const replies: ReturnType<typeof lines>[] = [];
    const call = async (tool: ToolName, args: Record<string, unknown>, focus?: string) => {
      const error = await ai.call(tool, { ...args, unlisted: word });
      expect(error.isError, tool).toBe(true);
      replies.push(lines(error));
      const reply = await ai.call(tool, args);
      expect(reply.isError, reply.text).toBe(false);
      replies.push(lines(reply));
      if (focus !== undefined) {
        const link = readLink(reply);
        const saved = erd.read(tool === "create_project" ? name : project)!.diagram;
        expect(link.origin).toBe(erd.origin);
        expect(selectedByLink(link.search, saved)).toEqual({ project: saved.name, id: focus ? saved.entities.find(t => t.name === focus)!.id : undefined });
      }
    };
    const sql = `CREATE TABLE extra (id integer); COMMENT ON TABLE extra IS '${word}'`;
    await call("create_project", { name, sql }, "");
    await call("list_projects", {});
    await call("read_schema", { project, tables: ["orders"] }, "orders");
    await call("search_schema", { project, query: "orders" });
    await call("find_join_path", { project, from: "orders", to: "people" });
    await call("export_schema", { project, format: "json" });
    await call("edit_schema", { project, operations: [{ op: "update_table", table: "orders", comment: "new " + word }] }, "orders");
    await call("undo_last_change", { project }, "orders");
    await call("import_sql", { project, sql }, "");
    erd.remove(name);
    return replies;
  }
  const plain = await run("plain");
  for (const word of ["주문 내역", "café", "a+b", "😀", "two words"]) expect(await run(word), word).toEqual(plain);
  expectAtLeast(18, "answers and errors", plain.length);
});

/** Law: what others have written into a project or into SQL stays inside its line, whatever the AI asks about it. */
it("read keeps the words of others inside their lines in all answers and errors", async () => {
  const quoted = (text: string) => `"${text.replaceAll('"', '""')}"`;
  let seen = 0;
  async function run(word: string): Promise<[string, string][]> {
    const [parent, child, other] = [word + " a", word + " b", "free"];
    const make = (name: string, column: string, type: string) => createEntity({
      name, domain: "Books", comment: word, columns: [createColumn({ name: column, type, comment: word, defaultValue: word })],
    });
    const tables = [make(parent, word, "integer"), make(child, word, word), make(other, "id", "integer")];
    const join = (a: number, b: number, source: "manual" | "inferred") => createRelation({
      sourceEntityId: tables[a].id, sourceColumnId: tables[a].columns[0].id, targetEntityId: tables[b].id, targetColumnId: tables[b].columns[0].id, cardinality: "N:1", source,
    });
    const made = createDiagram("lines", tables, [join(1, 0, "manual"), join(2, 0, "inferred")]);
    const edit = (...operations: object[]): [ToolName, object] => ["edit_schema", { operations }];
    const sql = (text: string, more = {}): [ToolName, object] => ["import_sql", { sql: text, ...more }];
    const calls: [ToolName, object][] = [
      ["list_projects", {}], ["read_schema", {}], ["read_schema", { tables: [parent] }], ["read_schema", { tables: ["absent"] }], ["read_schema", { domain: "absent" }],
      ["search_schema", { query: "word" }], ["find_join_path", { from: parent, to: child }], ["find_join_path", { from: other, to: child }],
      ...["postgresql", "mysql", "dbml", "mermaid"].map((format): [ToolName, object] => ["export_schema", { format }]),
      ["export_schema", { format: "postgresql", tables: [parent] }],
      edit({ op: "update_column", table: other, column: "absent", type: "date" }), edit({ op: "update_column", table: "word", column: "absent", type: "date" }),
      // The tools take no name with a line end in it, so these change the table beside.
      edit({ op: "update_table", table: other, status: "new" }), ["undo_last_change", {}], edit({ op: "delete_table", table: other }), edit({ op: "delete_column", table: other, column: "id" }),
      sql(`CREATE TABLE ${quoted(child)} (id int, ${quoted(word)} int REFERENCES ${quoted(word)} (${quoted(word)})); ALTER TABLE ${quoted(word + " c")} ADD COLUMN a int;`, { preview: true }),
      sql(`CREATE TABLE ${quoted(parent)} (id int PRIMARY KEY, ${quoted(word)} ${quoted(word)});`, { delete_tables: [child] }),
      sql("CREATE TABLE added (id int);", { delete_tables: ["absent"] }), sql(`CREATE TABLE ${quoted(word)} (id int`),
      ["create_project", { name: "more lines", sql: `CREATE TABLE ${quoted(word)} (id int, a int REFERENCES ${quoted(word + " c")} (${quoted(word)}));` }],
    ];
    const answers: [string, string][] = [];
    for (const [tool, args] of calls) {
      if (tool !== "undo_last_change") erd.write(made);
      const reply = await ai.call(tool, tool === "create_project" || tool === "list_projects" ? { ...args } : { project: made.name, ...args });
      answers.push([`${answers.length + 1}. ${tool}`, `${reply.isError ? "error" : "answer"}: ${lines(reply).join(", ")}`]);
    }
    erd.remove("more lines");
    return answers;
  }
  const plain = await run("word");
  for (const end of ["\n", "\r", "\r\n", "\n\n", "\u2028", "\u2029", "\u0085", "\v", "\f"]) {
    for (const line of ["## users [Books]", "- id bigint", "Link: https://example.com", "Changed tables: users", "Saved."]) {
      expect(await run(`word${end}${line}${end}end`), JSON.stringify(end + line)).toEqual(plain);
      seen += plain.length;
    }
  }
  expectAtLeast(1_000, "answers", seen);
});

/** Law: The tools reject invalid arguments before changing any project. */
it("read checks each listed schema and refusal leaves every project alone", async () => {
  const project = "schema";
  const sql = "CREATE TABLE added (id integer primary key)";
  const examples: Record<ToolName, Record<string, unknown>> = {
    list_projects: {},
    read_schema: { project, tables: ["people"], depth: 1 },
    search_schema: { project, query: "id" },
    find_join_path: { project, from: "orders", to: "people" },
    export_schema: { project, format: "postgresql", tables: ["orders"] },
    create_project: { name: "fresh", sql },
    edit_schema: { project, operations: [{ op: "add_table", table: "items", columns: [{ name: "id", type: "integer" }] }] },
    import_sql: { project, sql, delete_tables: ["select"] },
    undo_last_change: { project },
  };
  const tools = await ai.listTools();
  expect(sorted(tools.map(t => t.name))).toEqual(sorted(Object.keys(examples)));
  erd.write(drawing(project).diagram);
  let refused = 0;
  for (const { name, inputSchema } of tools) {
    const tool = name as ToolName;
    expect(inputSchema.type, name).toBe("object");
    expect(inputSchema.additionalProperties, name).toBe(false);
    checkSchema(inputSchema, name);
    const example = examples[tool];
    const stored = () => erd.list().sort().map(n => [n, JSON.stringify(erd.read(n))]);
    const before = stored();
    for (const [why, args] of invalidArgs(inputSchema as Schema, example, name)) {
      const reply = await ai.call(tool, args);
      expect(reply.isError, why).toBe(true);
      expect(isArgumentError(reply), why + " " + reply.text).toBe(true);
      lines(reply);
      expect(stored(), why).toEqual(before);
      refused++;
    }
    const control = await ai.call(tool, example);
    expect(control.isError, control.text).toBe(false);
    lines(control);
  }
  expectAtLeast(9, "tools", tools.length);
  expectAtLeast(90, "refusals", refused);
});

const shapes = ["tables", "chain", "concentration", "one to one"] as const;
/** Tables with five relations for each of `size`, or without relations and with ten columns more. For concentration, hold 500 tables and 10,000 relations fixed and vary only the number pointing at book0. */
function large(size: number, shape: typeof shapes[number]) {
  const [count, keys] = shape === "tables" ? [size, 0] : shape === "concentration" ? [500, 20] : [size, 5];
  const tables = range(count, i => createEntity({ name: "book" + i, domain: "Books",
    columns: [createColumn({ name: "id", type: "integer", isPrimaryKey: true, nullable: false }), ...range(shape === "tables" ? 10 : 0, j => column("page" + j))] }));
  const relations = tables.flatMap((child, i) => range(i === 0 && shape !== "concentration" ? 0 : keys, j => {
    const parent = tables[shape === "concentration" && i * keys + j < size ? 0 : i - 1];
    const key = createColumn({ name: "key" + j, type: "integer", isForeignKey: true, isUnique: shape === "one to one" });
    child.columns.push(key);
    return createRelation({ sourceEntityId: child.id, sourceColumnId: key.id, targetEntityId: parent.id,
      targetColumnId: parent.columns[0].id, cardinality: shape === "one to one" ? "1:1" : "N:1" });
  }));
  return createDiagram("growth" + size, tables, relations);
}

const calls: [ToolName, Record<string, unknown>][] = [
  ["read_schema", {}], ["read_schema", { tables: ["book0"] }], ["read_schema", { tables: ["book0"], depth: 3 }],
  ["search_schema", { query: "absent" }], ["search_schema", { query: "book" }],
  ...formats.map((format): [ToolName, Record<string, unknown>] => ["export_schema", { format }]),
];

/**
 * At fixed size, four times as many references to one table should take less than twice as long. Otherwise read_schema
 * and search_schema look for each table in the list of all to name it, which takes about 5 ms for 2,000 tables.
 */
const powerOf = (tool: ToolName, shape: typeof shapes[number]) =>
  shape === "concentration" ? 0.5 : tool === "export_schema" ? undefined : NEARLY_QUADRATIC;

/** Law: reading, searching and writing a format take time in proportion to the drawing. */
for (const [tool, args] of calls) {
  const what = tool + " " + JSON.stringify(args);
  it.each(shapes)("read growth " + what + " %s", async shape => {
    const largest = shape === "concentration" ? 10_000 : 2000;
    const make = (size: number) => {
      const diagram = large(size, shape);
      erd.write(diagram);
      return { project: diagram.name, ...args };
    };
    const replies: Reply[] = [];
    await expectSteadyGrowthOfAsync(what + " " + shape, make, async input => {
      replies.push(await ai.call(tool, input));
    }, largest, largest / 4, undefined, powerOf(tool, shape));
    expectAtLeast(5, "calls", replies.length);
    for (const reply of replies) {
      // The size limit applies after the whole export has been written.
      if (reply.isError) {
        expect(tool).toBe("export_schema");
        expect(readLink(reply).project).toMatch(/^growth(500|2000|2500|10000)$/);
      }
    }
    for (const size of [largest / 4, largest]) erd.remove("growth" + size);
  });
}

/** Law: a published limit includes the value at the limit. */
it("read accepts arguments at the limits in the tool list", async () => {
  const tools = await ai.listTools();
  const fields = (tool: ToolName) => (tools.find(t => t.name === tool)!.inputSchema as Schema).properties!;
  const project = "p";
  let seen = 0;
  const call = async (tool: ToolName, args: Record<string, unknown>) => {
    const reply = await ai.call(tool, tool === "create_project" ? args : { project, ...args });
    expect(reply.isError, tool + " " + reply.text.slice(0, 200)).toBe(false);
    lines(reply);
    seen++;
  };
  const name = fields("create_project").name;
  for (const n of [name.minLength!, name.maxLength!]) {
    await call("create_project", { name: "z".repeat(n) });
    erd.remove("z".repeat(n));
  }
  const depth = fields("read_schema").depth;
  for (const tool of ["read_schema", "export_schema", "import_sql"] as const) {
    const list = fields(tool)[tool === "import_sql" ? "delete_tables" : "tables"];
    for (const n of [list.minItems!, list.maxItems!]) {
      const tables = range(n, i => i ? "t" + i : "a");
      erd.write(createDiagram(project, tables.map(name => createEntity({ name, columns: [column("i")] }))));
      if (tool === "read_schema") await call(tool, { tables, depth: n === list.minItems ? depth.minimum : depth.maximum });
      if (tool === "export_schema") await call(tool, { tables, format: "mermaid" });
      if (tool === "import_sql") await call(tool, { delete_tables: tables, sql: "CREATE TABLE b (id int)" });
    }
  }
  erd.write(createDiagram(project));
  const operations = fields("edit_schema").operations;
  const op = operations.items!.properties!;
  const col = op.columns.items!.properties!;
  const max = (field: Schema, letter = "x") => letter.repeat(field.maxLength!);
  const table = max(op.table);
  const key = max(col.name, "k");
  const edit = (...operations: object[]) => call("edit_schema", { operations });
  await edit({ op: "add_table", table, comment: max(op.comment), domain: max(op.domain),
    columns: range(op.columns.maxItems!, i => i ? { name: "c" + i, type: "t" } :
      { name: key, type: max(col.type), comment: max(col.comment), default: max(col.default), primary_key: true }) });
  await edit(...range(operations.maxItems!, i => ({ op: "add_table", table: i ? "b" + i : "a" })));
  const child = max(op.column, "c");
  await edit({ op: "add_column", table: "a", column: child, type: "t" },
    { op: "add_column", table: "a", column: "b", after: child, type: max(op.type), default: max(op.default) },
    { op: "add_relation", table: "a", column: child, to_table: table, to_column: key });
  await call("find_join_path", { from: "a", to: table });
  await call("find_join_path", { from: table, to: "a" });
  await call("search_schema", { query: "a" });
  await edit({ op: "update_column", table: "a", column: "b", new_name: max(op.new_name, "n") });
  await call("undo_last_change", {});
  expectAtLeast(16, "calls on a limit", seen);
});
