import { describe, it } from "vitest";
import { expectAtLeast, expectOnlyKnown } from "../lib/known";
import { editColumn, editTable, readRelations, readTables, replaceWith, type Diagram } from "../product/merge";
import { checkMerge, isSame, lawOf } from "./check";

/**
 * In the app two tables or two columns can have the same name, or none yet. No
 * database has that, so SQL means at most one of them. These guards take every
 * way to give three things a name out of a small set.
 */
const NAMES = ["", " ", "a", "A", "b"];
const TRIPLES = NAMES.flatMap((one) => NAMES.flatMap((two) => NAMES.map((three) => [one, two, three])));
/** `-` is no name, `_` is a name that has only a space. */
const show = (names: readonly string[]) => names.map((name) => (name === "" ? "-" : name.replace(" ", "_"))).join(" ");

/** Keys lead from the second and third table to the first, and twice from the third to the second. */
const START = replaceWith(`
  CREATE TABLE t0 (id INT PRIMARY KEY, c1 INT, c2 INT, c3 INT);
  CREATE TABLE t1 (id INT PRIMARY KEY, ref INT REFERENCES t0 (id));
  CREATE TABLE t2 (id INT PRIMARY KEY, ref INT REFERENCES t0 (id), next INT, note INT,
    CONSTRAINT one FOREIGN KEY (next) REFERENCES t1 (id) ON DELETE CASCADE, CONSTRAINT two FOREIGN KEY (next) REFERENCES t1 (id));
  ALTER TABLE t0 ADD FOREIGN KEY (c1) REFERENCES t1 (id);
  ALTER TABLE t0 ADD FOREIGN KEY (c3) REFERENCES t2 (id);
`).diagram;

/** Failures with the same faults in one entry, so that the list stays readable. */
class Findings {
  private readonly byFaults = new Map<string, string[]>();
  count = 0;

  add(what: string, names: readonly string[], problems: string[]): void {
    this.count++;
    if (problems.length === 0) return;
    const key = [what, ...new Set(problems)].join("\n    ");
    this.byFaults.set(key, [...(this.byFaults.get(key) ?? []), show(names)]);
  }

  list = (): string[] => [...this.byFaults].map(([key, names]) => `${key}\n        with ${[...new Set(names)].join(", ")}`);
}

/** Each table with the relations whose key it holds, by id. */
function signTables(diagram: Diagram): Map<string, string> {
  const relations = readRelations(diagram);
  return new Map(readTables(diagram).map((table, index) => [
    table.id,
    JSON.stringify([table, diagram.relations.filter((_, at) => relations[at].child[0] === index).sort((one, other) => (one.id < other.id ? -1 : 1))]),
  ]));
}

/** The part of a diagram that has only the tables with these places. */
const keepOnly = (diagram: Diagram, tables: readonly number[]): Diagram => {
  const entities = tables.map((index) => diagram.entities[index]);
  const ids = new Set(entities.map(({ id }) => id));
  return { ...diagram, entities, relations: diagram.relations.filter(({ sourceEntityId, targetEntityId }) => ids.has(sourceEntityId) && ids.has(targetEntityId)) };
};

describe("names that are there twice or not at all", () => {
  /** Law: SQL changes one table, and the others stay what they are with all their relations. */
  it("of tables", async () => {
    const findings = new Findings();
    const scripts = {
      "CREATE TABLE of another table": "CREATE TABLE other (id INT PRIMARY KEY);",
      "ADD COLUMN to a": "ALTER TABLE a ADD COLUMN x INT;",
      "CREATE TABLE a, which is the second": "CREATE TABLE a (id INT PRIMARY KEY, ref INT REFERENCES b (id));",
      "CREATE TABLE without a name": "CREATE TABLE \" \" (id INT PRIMARY KEY); CREATE TABLE other (id INT PRIMARY KEY, x INT REFERENCES \" \" (id));",
    };
    for (const names of TRIPLES) {
      const before = names.reduce((diagram, name, index) => editTable(diagram, index, { name }), START);
      for (const [what, sql] of Object.entries(scripts)) {
        const { after, problems } = checkMerge(before, sql);
        const faults = problems.map(lawOf);
        const now = signTables(after);
        const changed = [...signTables(before)].filter(([id, signature]) => now.get(id) !== signature);
        if (changed.length > (what.startsWith("CREATE TABLE of") ? 0 : 1)) faults.push(`changes ${changed.length} tables`);
        findings.add(what, names, faults);

        // Law: a table that the user ticks goes with its relations, and only that.
        if (what.startsWith("CREATE TABLE a,")) before.entities.forEach((ticked, index) => {
          const result = checkMerge(before, sql, { deleteLeftOut: [index] });
          const isGone = result.after.entities.every(({ id }) => id !== ticked.id);
          if (!isGone) return;
          const others = after.entities.flatMap((entity, at) => (entity.id === ticked.id ? [] : [at]));
          const wrong = result.problems.map(lawOf);
          if (!isSame(withStableIds(keepOnly(after, others), before), withStableIds(result.after, before))) wrong.push("changes more than the ticked table");
          findings.add(`${what}, and delete one that is left out`, names, wrong);
        });
      }
    }
    expectAtLeast(500, "merges", findings.count);
    await expectOnlyKnown("handmade-tables", findings.list());
  });

  /** Law: SQL about one column changes one column, and nothing else gets lost. */
  it("of columns", async () => {
    const findings = new Findings();
    const scripts: Record<string, { sql: string; gone: number; added: number; isNew?: true }> = {
      "ADD COLUMN x": { sql: "ALTER TABLE t0 ADD COLUMN x INT;", gone: 0, added: 1 },
      "ADD COLUMN x and NOT NULL of a": { sql: "ALTER TABLE t0 ADD COLUMN x INT; ALTER TABLE t0 ALTER COLUMN a SET NOT NULL;", gone: 0, added: 1 },
      "DROP COLUMN a": { sql: "ALTER TABLE t0 DROP COLUMN a;", gone: 1, added: 0 },
      "CHANGE COLUMN a c": { sql: "ALTER TABLE t0 CHANGE COLUMN a c INT;", gone: 0, added: 0, isNew: true },
      "CHANGE COLUMN a c, ADD COLUMN a": { sql: "ALTER TABLE t0 CHANGE COLUMN a c INT; ALTER TABLE t0 ADD COLUMN a INT;", gone: 0, added: 1, isNew: true },
      "CREATE TABLE with id, a and b": { sql: "CREATE TABLE t0 (id INT PRIMARY KEY, a INT, b INT);", gone: 3, added: 2 },
    };
    for (const names of TRIPLES) {
      const before = names.reduce((diagram, name, index) => editColumn(diagram, [0, index + 1], { name }), START);
      const count = (diagram: Diagram) => readTables(diagram)[0].columns.length;
      for (const [what, { sql, gone, added, isNew }] of Object.entries(scripts)) {
        const { after, problems } = checkMerge(before, sql);
        const faults = problems.map(lawOf);
        // A column that is not there cannot get another name, so it is a new one.
        const more = isNew && !names.some((name) => name.toLowerCase() === "a") ? 1 : 0;
        if (count(after) < count(before) - gone) faults.push(`takes ${count(before) - count(after)} columns away`);
        if (count(after) > count(before) + added + more) faults.push(`makes ${count(after) - count(before)} columns`);
        const ids = new Set(readTables(after)[0].columns.map(({ id }) => id));
        const lost = readRelations(before).filter(({ id, child, parent }) => !after.relations.some((relation) => relation.id === id) &&
          [child, parent].every(([table, column]) => table !== 0 || ids.has(readTables(before)[0].columns[column].id)));
        if (lost.length > 0 && !sql.startsWith("CREATE")) faults.push("a relation goes although both of its columns stay");
        findings.add(what, names, faults);
      }
    }
    expectAtLeast(500, "merges", findings.count);
    await expectOnlyKnown("handmade-columns", findings.list());
  });
});

/** Two merges give new things different ids. Here they get names that say which one it is. */
function withStableIds(diagram: Diagram, before: Diagram): Diagram {
  const old = new Set([before, START].flatMap(({ entities, relations }) => [...entities.flatMap(({ id, columns }) => [id, ...columns.map((column) => column.id)]), ...relations.map(({ id }) => id)]));
  const names = new Map<string, string>();
  const name = (id: string) => {
    if (old.has(id)) return id;
    if (!names.has(id)) names.set(id, `new ${names.size}`);
    return names.get(id)!;
  };
  return {
    ...diagram,
    entities: diagram.entities.map((entity) => ({ ...entity, id: name(entity.id), position: { x: 0, y: 0 }, columns: entity.columns.map((column) => ({ ...column, id: name(column.id) })) })),
    relations: diagram.relations.map((relation) => ({
      ...relation,
      id: name(relation.id),
      sourceEntityId: name(relation.sourceEntityId),
      sourceColumnId: name(relation.sourceColumnId),
      targetEntityId: name(relation.targetEntityId),
      targetColumnId: name(relation.targetColumnId),
    })),
  };
}
