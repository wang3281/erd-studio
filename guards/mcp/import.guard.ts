import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { compare, type Fact, startMySQL, startPostgres } from "../lib/judges";
import { expectAtLeast } from "../lib/known";
import { createRandom } from "../lib/random";
import { createColumn, createTable, listChanges, writeCreate, type Database } from "../merge/database";
import { createDiagram, ErdServer, readCreation, readImport, type AI, type Diagram, type Relation } from "../product/mcp";
import { mergeSQL, replaceWith, type SQLDialect } from "../product/merge";
import { describeSchema, readSQL } from "../product/sql";
import { readCatalogue } from "../sql/catalogue";
import { checkReport } from "./import-diff";

let erd: ErdServer;
let ai: AI;
let serial = 0;
const fresh = () => `import-${++serial}`;
beforeAll(async () => {
  erd = await ErdServer.start();
  ai = await erd.connect();
});
afterAll(async () => {
  await ai.close();
  await erd.stop();
});

const confirmed = ({ source }: Relation) => source === "ddl" || source === "manual";

// Keep column order and both ends, including which of two tables of the same name.
function contents({ entities, relations }: Diagram, onlyConfirmed = false) {
  const end = (table: string, column: string) => {
    const index = entities.findIndex(({ id }) => id === table);
    const at = entities[index]?.columns.findIndex(({ id }) => id === column);
    if (index < 0 || at < 0) throw new Error("Relation without an end");
    return [index, at];
  };
  return {
    tables: entities.map(({ id, position, width, height, columns, status, ...table }) => ({
      ...table, status: onlyConfirmed ? undefined : status, columns: columns.map(({ id, ...column }) => column),
    })),
    keys: relations.filter((key) => !onlyConfirmed || confirmed(key)).map(({ id, sourceEntityId, sourceColumnId, targetEntityId, targetColumnId, ...key }) => ({
      ...key, from: end(sourceEntityId, sourceColumnId), to: end(targetEntityId, targetColumnId),
    })),
  };
}

type Source = { sql: string } | { file: string };
async function create(source: Source) {
  const name = fresh();
  const reply = await ai.call("create_project", { name, ...source });
  expect(reply.isError, JSON.stringify(source) + reply.text).toBe(false);
  const diagram = erd.read(name)!.diagram;
  const report = readCreation(reply);
  expect(report).toMatchObject({ tables: diagram.entities.length, relations: diagram.relations.length });
  return { diagram, report };
}

async function apply(project: string, source: Source, delete_tables?: string[]) {
  const reply = await ai.call("import_sql", { project, ...source, delete_tables });
  expect(reply.isError, JSON.stringify(source) + reply.text).toBe(false);
  return { diagram: erd.read(project)!.diagram, report: readImport(reply) };
}

async function empty(source: Source) {
  const project = fresh();
  erd.write(createDiagram(project));
  return apply(project, source);
}

async function refuse(source: Record<string, unknown>) {
  const name = fresh();
  const creation = await ai.call("create_project", { name, ...source });
  expect(erd.read(name)).toBeNull();
  expect(creation.isError, JSON.stringify(source)).toBe(true);
  erd.write({ ...replaceWith("CREATE TABLE users (id INT);").diagram, name });
  const before = erd.read(name);
  const reply = await ai.call("import_sql", { project: name, ...source });
  expect(erd.read(name), JSON.stringify(source)).toEqual(before);
  expect(reply.isError, JSON.stringify(source)).toBe(true);
}

for (const dialect of ["postgresql", "mysql"] as const) {
  it(`import of the ${dialect} manual agrees with Replace and Smart Merge, or saves nothing on errors`, async () => {
    let accepted = 0;
    for (const { sql } of readCatalogue(dialect)) {
      const parsed = readSQL(sql);
      if (parsed.isBlocked) {
        await refuse({ sql });
      } else if (parsed.schema.entities.length) {
        const created = await create({ sql });
        const imported = await empty({ sql });
        expect(contents(created.diagram), sql).toEqual(contents(replaceWith(sql).diagram));
        expect(contents(imported.diagram), sql).toEqual(contents(mergeSQL(createDiagram("start"), sql).after));
        for (const { report } of [created, imported]) expect(report.skipped, sql).toBe(parsed.messages.length);
        accepted++;
      }
    }
    expectAtLeast(dialect === "mysql" ? 630 : 550, "scripts", accepted);
  });
}

function base(): Database {
  const users = createTable("users", [createColumn("a", "INT", { isUnique: true })]);
  const orders = createTable("orders", [createColumn("user_id", "INT"), createColumn("b", "INT")]);
  return { tables: [users, orders], keys: [{ name: "buyer", child: orders.columns[1], parent: users.columns[0], actions: "ON DELETE CASCADE" }] };
}

const script = (db: Database, dialect: SQLDialect = "mysql") => db.tables.map((table) => writeCreate(db, table, dialect)).join("\n");

// These scripts use only integer types and numeric defaults.
const factOf = ({ fact, detail }: Fact) => fact.startsWith("column ") ? fact + " " + detail.toLowerCase().replace(/^integer\b/, "int") : fact;

const url = process.env.GUARDS_MYSQL_URL;
for (const dialect of ["postgresql", "mysql"] as const) {
  it.skipIf(dialect === "mysql" && !url && !process.env.CI)(`import into a new project agrees with ${dialect} and reports omitted rules`, async () => {
    const judge = await (dialect === "mysql" ? startMySQL(url!) : startPostgres());
    try {
      const random = createRandom(92);
      let seen = 0, omitted = 0;
      for (const action of ["", "ON DELETE SET NULL", "ON UPDATE CASCADE", "ON DELETE CASCADE ON UPDATE CASCADE"]) {
        for (const target of [0, 1, null]) {
          for (const rule of ["", "CHECK (b > 0)", "UNIQUE (b, user_id)"]) {
            const db = base();
            const [users, orders] = db.tables;
            if (target === null) {
              users.columns[0].name = "user_id";
              db.keys = [];
            } else Object.assign(db.keys[0], { parent: users.columns[target], actions: action });
            orders.primaryKey = random.pick([[orders.columns[0]], [orders.columns[2], orders.columns[0]]]);
            orders.columns.push(createColumn("cost", random.pick(["INT", "BIGINT"]), { defaultValue: "2", isRequired: random.pick([true, false]) }));
            const sql = script(db, dialect).replace(/\);$/, rule ? `, ${rule});` : ");");
            const facts = await judge.describe(sql);
            const rules = await judge.rules();
            const created = await create({ sql });
            const imported = await empty({ sql });
            expect(contents(created.diagram, true), sql).toEqual(contents(imported.diagram, true));
            for (const { diagram, report } of [created, imported]) {
              const actual = describeSchema({ ...diagram, relations: diagram.relations.filter(confirmed) });
              expect(compare(facts, actual, factOf), sql).toEqual([]);
              if (rule) {
                expect(rules.length, sql).toBeGreaterThan(0);
                expect(report.skipped + report.warnings.names.length, sql).toBeGreaterThan(0);
              }
            }
            seen++;
            if (rule) omitted++;
          }
        }
      }
      expectAtLeast(36, "schemas", seen);
      expectAtLeast(24, "omitted rules", omitted);
    } finally {
      await judge.stop();
    }
  });
}

async function merge(before: Diagram, sql: string, remove?: string[]) {
  const project = before.name;
  const story = JSON.stringify({ sql, remove });
  erd.write(before);
  const saved = erd.read(project)!;
  const preview = await ai.call("import_sql", { project, sql, preview: true, delete_tables: remove });
  expect(erd.read(project), story).toEqual(saved);
  expect(preview.isError, story + preview.text).toBe(false);
  const { diagram, report } = await apply(project, { sql }, remove);
  expect(erd.read(project)!.version !== saved.version, story).toBe(report.isChange);
  expect(report.isPreview).toBe(false);
  expect(readImport(preview), story).toEqual({ ...report, isPreview: true });
  const deleteLeftOut = remove?.map((name) => before.entities.findIndex((table) => table.name === name));
  expect(contents(diagram), story).toEqual(contents(mergeSQL(before, sql, { deleteLeftOut }).after));
  const mentioned = readSQL(sql).schema.entities.map(({ name }) => name);
  checkReport(saved.diagram, diagram, report, mentioned, story);
  const first = erd.read(project)!;
  const again = await apply(project, { sql });
  expect(erd.read(project), story).toEqual(first);
  checkReport(first.diagram, again.diagram, again.report, mentioned, story);
  return report;
}

it("import previews and reports the changes it saves, then changes nothing", async () => {
  const before = replaceWith(script(base())).diagram;
  Object.assign(before.entities[0], { domain: "sales", headerColor: "#123456", comment: "staff", status: "existing" });
  let seen = 0;
  for (const dialect of ["mysql", "postgresql"] as const) {
    const inputs = new Set<string>();
    for (const change of listChanges(base())) {
      const db = base();
      if (!change.run(db, dialect)) continue;
      if (db.keys.some((key, i) => db.keys.some((other, j) => i < j && key.child === other.child && key.parent === other.parent))) continue;
      inputs.add(script(db, dialect));
    }
    for (const actions of ["", "ON UPDATE CASCADE", "ON DELETE SET NULL"]) {
      const db = base();
      db.keys[0].actions = actions;
      inputs.add(script(db, dialect));
    }
    for (const sql of inputs) {
      await merge({ ...before, name: fresh() }, sql);
      seen++;
    }
  }
  expectAtLeast(330, "changes", seen);
});

it("import deletes just the selected absent tables, or refuses the whole request", async () => {
  const db = base();
  db.tables.push(createTable("items", []), createTable("logs", []));
  const before = replaceWith(script(db)).diagram;
  let accepted = 0, refused = 0;
  for (const table of db.tables) {
    const sql = `CREATE TABLE ${table.name} (id INT PRIMARY KEY, extra BIGINT);`;
    const left = db.tables.filter((other) => other !== table).map(({ name }) => name);
    for (let bits = 1; bits < 8; bits++) {
      const remove = left.filter((_, i) => bits & (1 << i));
      const project = fresh();
      const start = { ...before, name: project };
      for (const wrong of [table.name, "missing"]) {
        erd.write(start);
        const saved = erd.read(project);
        for (const preview of [true, false]) {
          const args = { project, sql, delete_tables: [...remove, wrong], preview };
          const reply = await ai.call("import_sql", args);
          expect(erd.read(project), JSON.stringify(args)).toEqual(saved);
          expect(reply.isError, JSON.stringify(args)).toBe(true);
          refused++;
        }
      }
      const report = await merge(start, sql, remove);
      expect(report.deleted.names.toSorted()).toEqual(remove.toSorted());
      const kept = db.tables.map(({ name }) => name).filter((name) => !remove.includes(name));
      expect(erd.read(project)!.diagram.entities.map(({ name }) => name).sort()).toEqual(kept.sort());
      accepted++;
    }
  }
  expectAtLeast(28, "deletions", accepted);
  expectAtLeast(112, "invalid lists", refused);
});

it("import rejects unreadable or empty SQL even with readable tables beside errors", async () => {
  const valid = script(base());
  let errors = 0;
  for (const sql of ["", "  ", "-- comment", "SELECT 1;", "/* no tables */"]) await refuse({ sql });
  for (const damage of ["CREATE TABLE (a INT);", "CREATE TABLE ;", 'CREATE TABLE "x', "CREATE TABLE `x", "CREATE TABLE x (a INT DEFAULT '"]) {
    for (const sql of [damage, valid + "\n" + damage, damage + "\n" + valid]) {
      expect(readSQL(sql).isBlocked, sql).toBe(true);
      await refuse({ sql });
      errors++;
    }
  }
  expectAtLeast(15, "parse errors", errors);
});

it("import reads an SQL file like inline text and refuses other paths", async () => {
  const dir = mkdtempSync(join(tmpdir(), "erd-import-"));
  try {
    const sql = script(base()) + '\nCREATE TABLE "배송" (id INT PRIMARY KEY, "주소" TEXT);';
    const inline = [await create({ sql }), await empty({ sql })];
    let seen = 0;
    for (const ext of ["sql", "ddl", "SQL", "DDL"]) {
      const file = join(dir, "도표." + ext);
      for (const bytes of [Buffer.from(sql), Buffer.from("\uFEFF" + sql), Buffer.from("\uFEFF" + sql, "utf16le"), Buffer.from("\uFEFF" + sql, "utf16le").swap16()]) {
        writeFileSync(file, bytes);
        const loaded = [await create({ file }), await empty({ file })];
        loaded.forEach(({ diagram, report }, i) => {
          expect(contents(diagram)).toEqual(contents(inline[i].diagram));
          expect(report).toEqual(inline[i].report);
          seen++;
        });
      }
    }
    const file = join(dir, "도표.sql");
    const folder = join(dir, "folder.sql");
    mkdirSync(folder);
    writeFileSync(join(dir, "other.txt"), sql);
    for (const source of [{ file: relative(process.cwd(), file) }, { file: join(dir, "other.txt") }, { file: join(dir, "missing.sql") }, { file: folder }, { file, sql }]) {
      await refuse(source);
    }
    expectAtLeast(32, "file imports", seen);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

it("import applies ALTER to existing tables and warns about missing targets", async () => {
  const before = replaceWith(script(base())).diagram;
  let seen = 0;
  for (const table of before.entities) {
    for (const column of ["price", "score", "amount"]) {
      for (const type of ["INT", "BIGINT NOT NULL", "INT DEFAULT 1"]) {
        const sql = `ALTER TABLE ${table.name} ADD COLUMN ${column} ${type};`;
        const name = fresh();
        const creation = await ai.call("create_project", { name, sql });
        expect(creation.isError, sql).toBe(true);
        expect(erd.read(name)).toBeNull();
        erd.write({ ...before, name });
        const { diagram, report } = await apply(name, { sql });
        expect(contents(diagram), sql).toEqual(contents(mergeSQL(before, sql).after));
        expect(report.changed.map(({ name }) => name), sql).toEqual([table.name]);
        const first = erd.read(name);
        await apply(name, { sql });
        expect(erd.read(name), sql).toEqual(first);
        const source = { sql: "CREATE TABLE other (id INT); " + sql };
        for (const result of [await create(source), await empty(source)]) {
          expect(result.report.warnings.names.length, sql).toBeGreaterThan(0);
        }
        seen++;
      }
    }
  }
  expectAtLeast(18, "ALTER statements", seen);
});

it("import keeps hand-drawn keys until an end disappears and never replaces an existing project", async () => {
  let seen = 0;
  for (const reversed of [false, true]) {
    const before = replaceWith(script(base())).diagram;
    const key = before.relations[0];
    key.source = "manual";
    if (reversed) {
      [key.sourceEntityId, key.targetEntityId] = [key.targetEntityId, key.sourceEntityId];
      [key.sourceColumnId, key.targetColumnId] = [key.targetColumnId, key.sourceColumnId];
      key.cardinality = "1:N";
    }
    await merge({ ...before, name: fresh() }, "CREATE TABLE orders (id INT PRIMARY KEY);");
    for (const sql of ["CREATE TABLE items (id INT);", "CREATE TABLE users (id INT PRIMARY KEY);"]) {
      for (const remove of [undefined, ["orders"]]) {
        const name = fresh();
        erd.write({ ...before, name });
        const saved = erd.read(name);
        const reply = await ai.call("create_project", { name, sql });
        expect(erd.read(name)).toEqual(saved);
        expect(reply.isError).toBe(true);
        await merge({ ...before, name }, sql, remove);
        seen++;
      }
    }
  }
  expectAtLeast(8, "manual keys", seen);
});

it("import warns when a foreign key cannot be drawn", async () => {
  let seen = 0;
  for (const parent of ["users", "items", "products"]) {
    for (const column of ["id", "code"]) {
      const sql = `CREATE TABLE orders (a INT, FOREIGN KEY (a) REFERENCES ${parent} (${column}));`;
      for (const { diagram, report } of [await create({ sql }), await empty({ sql })]) {
        expect(diagram.relations, sql).toEqual([]);
        expect(report.warnings.names.length, sql).toBeGreaterThan(0);
        seen++;
      }
    }
  }
  expectAtLeast(12, "foreign keys without a parent", seen);
});

it("import reports several changes together, including confirmation of a suggestion", async () => {
  const db = base();
  const before = replaceWith(script(db)).diagram;
  before.relations[0].source = "ai";
  before.entities[1].columns[1].isForeignKey = false;
  expectAtLeast(1, "suggestions", before.relations.filter((key) => !confirmed(key)).length);
  let seen = 0;
  for (const name of ["items", "products", "customers", "sales"]) {
    db.tables.push(createTable(name, [createColumn("a", "INT")]));
    db.tables[0].columns.push(createColumn(name, "INT"));
    db.tables[1].columns.push(createColumn(name, "BIGINT"));
    await merge({ ...before, name: fresh() }, script(db));
    seen++;
  }
  expectAtLeast(4, "combined changes", seen);
});
