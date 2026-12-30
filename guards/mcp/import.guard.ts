import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { expectSteadyGrowthOfAsync, NEARLY_QUADRATIC } from "../lib/growth";
import { compare, type Fact, startMySQL, startPostgres } from "../lib/judges";
import { expectAtLeast } from "../lib/known";
import { createRandom } from "../lib/random";
import { createColumn, createTable, listChanges, writeCreate, type Database } from "../merge/database";
import { createDiagram, ErdServer, readCreation, readImport, type AI, type Diagram, type Relation } from "../product/mcp";
import { mergeSQL, replaceWith, type SQLDialect } from "../product/merge";
import { readSQL } from "../product/sql";
import { readCatalogue } from "../sql/catalogue";
import { checkReport, storedFacts } from "./import-diff";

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
  /** Law: Both tools agree with the corresponding app import on readable input. */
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
  /** Law: Both tools preserve what the database creates and account for each omitted rule. */
  it.skipIf(dialect === "mysql" && !url && !process.env.CI)(`import into a new project agrees with ${dialect} and reports omitted rules`, async () => {
    const judge = await (dialect === "mysql" ? startMySQL(url) : startPostgres());
    try {
      const random = createRandom(92);
      let seen = 0, omitted = 0;
      for (const action of ["", "ON DELETE SET NULL", "ON UPDATE CASCADE", "ON DELETE CASCADE ON UPDATE CASCADE"]) {
        for (const target of [0, 1, null]) {
          const db = base();
          const [users, orders] = db.tables;
          if (target === null) {
            users.columns[0].name = "user_id";
            db.keys = [];
          } else Object.assign(db.keys[0], { parent: users.columns[target], actions: action });
          orders.primaryKey = random.pick([[orders.columns[0]], [orders.columns[2], orders.columns[0]]]);
          orders.columns.push(createColumn("cost", random.pick(["INT", "BIGINT"]), { defaultValue: "2", isRequired: random.pick([true, false]) }));
          let baseline = 0;
          for (const rules of [[], ["CHECK (b > 0)"], ["UNIQUE (b, user_id)"], ["CHECK (b > 0)", "UNIQUE (b, user_id)"]]) {
            const sql = script(db, dialect).replace(/\);$/, rules.length ? `, ${rules.join(", ")});` : ");");
            const facts = await judge.describe(sql);
            const count = (await judge.rules()).length;
            if (!rules.length) baseline = count;
            expect(count - baseline, sql).toBe(rules.length);
            const created = await create({ sql });
            const imported = await empty({ sql });
            for (const { diagram, report } of [created, imported]) {
              expect(compare(facts, storedFacts(diagram), factOf), sql).toEqual([]);
              expect(report.skipped + report.warnings.names.length + report.warnings.more, sql).toBe(count - baseline);
            }
            expect(contents(created.diagram, true), sql).toEqual(contents(imported.diagram, true));
            seen++;
            omitted += count - baseline;
          }
        }
      }
      expectAtLeast(48, "schemas", seen);
      expectAtLeast(48, "omitted rules", omitted);
    } finally {
      await judge.stop();
    }
  });
}

async function merge(before: Diagram, sql: string, mentioned: string[], remove?: string[]) {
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
  checkReport(saved.diagram, diagram, report, mentioned, story);
  const first = erd.read(project)!;
  const again = await apply(project, { sql });
  expect(erd.read(project), story).toEqual(first);
  checkReport(first.diagram, again.diagram, again.report, mentioned, story);
  return report;
}

/** Law: Preview and save tell the same story as the stored copies, and repeating the SQL changes nothing. */
it("import previews and reports the changes it saves, then changes nothing", async () => {
  const before = replaceWith(script(base())).diagram;
  Object.assign(before.entities[0], { domain: "sales", headerColor: "#123456", comment: "staff", status: "existing" });
  let seen = 0;
  for (const dialect of ["mysql", "postgresql"] as const) {
    const inputs = new Map<string, string[]>();
    for (const change of listChanges(base())) {
      const db = base();
      if (!change.run(db, dialect)) continue;
      if (db.keys.some((key, i) => db.keys.some((other, j) => i < j && key.child === other.child && key.parent === other.parent))) continue;
      inputs.set(script(db, dialect), db.tables.map(({ name }) => name));
    }
    for (const actions of ["", "ON UPDATE CASCADE", "ON DELETE SET NULL"]) {
      const db = base();
      db.keys[0].actions = actions;
      inputs.set(script(db, dialect), db.tables.map(({ name }) => name));
    }
    for (const [sql, mentioned] of inputs) {
      await merge({ ...before, name: fresh() }, sql, mentioned);
      seen++;
    }
  }
  expectAtLeast(330, "SQL and dialect pairs", seen);
});

/** Law: Deletion is independent of other changes and requires every selected table to be absent from the SQL. */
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
      const report = await merge(start, sql, [table.name], remove);
      expect(report.deleted.names.toSorted()).toEqual(remove.toSorted());
      const kept = db.tables.map(({ name }) => name).filter((name) => !remove.includes(name));
      expect(erd.read(project)!.diagram.entities.map(({ name }) => name).sort()).toEqual(kept.sort());
      accepted++;
    }
  }
  expectAtLeast(28, "valid deletion lists", accepted);
  let unchanged = 0;
  for (const table of db.tables.filter(({ name }) => name !== "orders")) {
    for (const other of db.tables.filter((item) => item !== table)) {
      const name = fresh();
      const report = await merge({ ...before, name }, writeCreate(db, table, "mysql"), [table.name], [other.name]);
      expect(report.deleted.names).toEqual([other.name]);
      expect(report.changed).toEqual([]);
      expect(erd.read(name)!.diagram.entities.map((item) => item.name).sort()).toEqual(db.tables.filter((item) => item !== other).map((item) => item.name).sort());
      unchanged++;
    }
  }
  expectAtLeast(9, "deletions with unchanged definitions", unchanged);
  expectAtLeast(112, "invalid lists", refused);
});

/** Law: Empty or broken SQL leaves even the project version alone. */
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

/** Law: An accepted file means the same as its text. Invalid file requests save nothing. */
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

/** Law: ALTER needs an existing table or a warning about its absence. */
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
          expect(result.report.warnings.names.length, sql).toBe(1);
        }
        seen++;
      }
    }
  }
  expectAtLeast(18, "ALTER statements", seen);
});

/** Law: A manual key survives while its ends do. Creation cannot overwrite a project. */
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
    await merge({ ...before, name: fresh() }, "CREATE TABLE orders (id INT PRIMARY KEY);", ["orders"]);
    for (const table of ["items", "users"]) {
      const sql = `CREATE TABLE ${table} (id INT PRIMARY KEY);`;
      for (const remove of [undefined, ["orders"]]) {
        const name = fresh();
        erd.write({ ...before, name });
        const saved = erd.read(name);
        const reply = await ai.call("create_project", { name, sql });
        expect(erd.read(name)).toEqual(saved);
        expect(reply.isError).toBe(true);
        await merge({ ...before, name }, sql, [table], remove);
        seen++;
      }
    }
  }
  expectAtLeast(8, "merges with a manual key", seen);
});

/** Law: A missing parent leaves a warning instead of a dangling key. */
it("import warns when a foreign key cannot be drawn", async () => {
  let seen = 0;
  for (const parent of ["users", "items", "products"]) {
    for (const column of ["id", "code"]) {
      const sql = `CREATE TABLE orders (a INT, FOREIGN KEY (a) REFERENCES ${parent} (${column}));`;
      for (const { diagram, report } of [await create({ sql }), await empty({ sql })]) {
        expect(diagram.relations, sql).toEqual([]);
        expect(report.warnings.names.length, sql).toBe(1);
        seen++;
      }
    }
  }
  expectAtLeast(12, "answers for foreign keys without a parent", seen);
});

/** Law: One report accounts for all changes, including suggestions that become keys. */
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
    await merge({ ...before, name: fresh() }, script(db), db.tables.map(({ name }) => name));
    seen++;
  }
  expectAtLeast(4, "combined changes", seen);
});

/** Law: Each independent omission adds a notice, including when several kinds occur together. */
it("import distinguishes omitted constraints from missing tables", async () => {
  const rules = ["CHECK (b > 0)", "UNIQUE (a, b)", "FOREIGN KEY (a) REFERENCES users (id)"];
  let seen = 0;
  for (let mask = 0; mask < 16; mask++) {
    const selected = rules.filter((_, i) => mask & (1 << i));
    const alter = mask & 8 ? " ALTER TABLE items ADD COLUMN price INT;" : "";
    const sql = `CREATE TABLE orders (${["a INT", "b INT", ...selected].join(", ")});${alter}`;
    for (const { diagram, report } of [await create({ sql }), await empty({ sql })]) {
      expect(diagram.relations, sql).toEqual([]);
      expect(report.skipped, sql).toBe(selected.filter((item) => item !== rules[2]).length);
      expect(report.warnings.names.length + report.warnings.more, sql).toBe(Number(!!alter) + Number(selected.includes(rules[2])));
      seen++;
    }
  }
  expectAtLeast(32, "answers for combinations of omissions", seen);
});

const many = (n: number, make: (i: number) => string, separator = "\n") => Array.from({ length: n }, (_, i) => make(i)).join(separator);
const tables = (n: number) => many(n, (i) => `CREATE TABLE ${i ? "AccountTransactionHistoryForBusinessUnit_" + i : "t0"} (id INT PRIMARY KEY);`);
const scales = [
  { what: "tables", largest: 2000, sql: tables },
  { what: "columns per table", largest: 500, sql: (n: number) => many(8, (i) => `CREATE TABLE t${i} (${many(n, (j) => `AccountTransactionField_${j} INT`, ", ")});`) },
  { what: "foreign keys", largest: 4000, sql: (n: number) => tables(1) + many(n / 10, (i) =>
    `CREATE TABLE child${i} (${many(10, (j) => `c${j} INT REFERENCES t0(id)`, ", ")});`) },
  { what: "existing tables", largest: 2000, sql: () => "CREATE TABLE t0 (id INT PRIMARY KEY, more INT);" },
];

for (const tool of ["import_sql", "create_project"] as const) {
  for (const { what, largest, sql } of scales) {
    const existing = what === "existing tables";
    if (existing && tool === "create_project") continue;
    /** Law: The work grows in step with the SQL or with the project it has to merge into, whose tables it looks for in the list of all. */
    it(`import growth of ${tool} with more ${what}`, async () => {
      const sizes = new Set<number>();
      const start = serial;
      const calls = what === "columns per table" ? 24 : existing ? 12 : 6;
      const make = (size: number) => {
        const project = fresh();
        if (tool === "import_sql") erd.write(existing ? { ...replaceWith(tables(size)).diagram, name: project } : createDiagram(project));
        const text = sql(size);
        const input = existing ? erd.read(project)!.diagram : readSQL(text).schema;
        const actual = what === "foreign keys" ? input.relations.filter(confirmed).length
          : what === "columns per table" ? Math.min(...input.entities.map((table) => table.columns.length)) : input.entities.length;
        expect(actual, what).toBe(size);
        return { project, size, text, names: Array.from({ length: 1024 }, fresh) };
      };
      await expectSteadyGrowthOfAsync(`${tool}: ${what}`, make, async ({ project, size, text, names }) => {
        // Batch short calls so that even the smaller input takes measurable CPU time.
        for (let i = 0; i < calls; i++) {
          const reply = tool === "create_project" ? await ai.call(tool, { name: names.pop(), sql: text })
            : await ai.call(tool, { project, sql: text, preview: true });
          if (reply.isError) throw new Error(reply.text);
        }
        sizes.add(size);
      }, largest, largest / (existing ? 8 : 4), undefined, existing ? NEARLY_QUADRATIC : undefined);
      for (let i = start + 1; i <= serial; i++) erd.remove(`import-${i}`);
      expectAtLeast(2, "sizes with successful calls", sizes.size);
    });
  }
}
