import assert from "node:assert/strict";
import { it } from "node:test";
import { createColumn, createEntity, createRelation, createSchema } from "../../../client/src/core/model/factory";
import { applyOperations, findTable, operationSchema } from "../edit";
import { mergeSql, parseSql } from "../importSql";
import { SchemaDescription } from "../describe";
import { describeJoinPath } from "../joinPath";

const schema = (...names: string[]) => ({ ...createSchema({ name: "test" }), entities: names.map(name => createEntity({ name })) });

it("lists exact alternatives for reads and deletion, escaping invisible characters", () => {
  const project = schema(" a", "a\u200b", "a\u0001", "a\u2028", "a\udb40\udc01");
  const alternatives = /" a", "a\\u200b", "a\\u0001", "a\\u2028", "a\\udb40\\udc01"/i;
  assert.throws(() => findTable(project, "a"), alternatives);
  assert.throws(() => mergeSql(project, parseSql("CREATE TABLE b (id int)"), ["a"]), alternatives);
  for (const table of project.entities) assert.equal(findTable(project, table.name), table);
  assert.throws(() => findTable(project, "no\nsuch"), /no such/);
});

it("resolves existing columns exactly and trims only new names", () => {
  const project = schema(" t ", "t");
  project.entities[0].columns = [" a", "a ", " b "].map(name => createColumn({ name, type: "int" }));
  const change = (column: string) => applyOperations(project, [operationSchema.parse({
    op: "update_column", table: " t ", column, after: " a", new_name: " c ",
  })]);
  assert.throws(() => change("a"), /" a", "a "/);
  assert.deepEqual(change("a ").schema.entities[0].columns.map(c => c.name), [" a", "c", " b "]);
  assert.equal(change("B").schema.entities[0].columns[1].name, "c");
  const added = applyOperations(project, [
    operationSchema.parse({ op: "add_table", table: " u ", columns: [{ name: " id ", type: "int" }] }),
    operationSchema.parse({ op: "add_column", table: "u", column: " x ", type: "int" }),
  ]).schema.entities.at(-1)!;
  assert.equal(added.name, "u");
  assert.deepEqual(added.columns.map(c => c.name), ["id", "x"]);
  for (const table of [" ", "a\nb", "a".repeat(129)]) assert.throws(() => operationSchema.parse({ op: "delete_table", table }));
});

it("identifies a duplicate even on a join without a condition", () => {
  const project = schema("x", "users", "users");
  project.relations.push(createRelation({ sourceEntityId: project.entities[0].id, targetEntityId: project.entities[2].id,
    sourceColumnId: "a", targetColumnId: "b", cardinality: "N:M" }));
  assert.match(describeJoinPath(project, "x", "users~2")[0], /no condition: .* \(users~2\)$/);
});

it("indexes columns once even for manual one-to-one keys", () => {
  const project = schema("child", "parent");
  const [child, parent] = project.entities;
  let visits = 0;
  for (const table of project.entities) {
    const other = createColumn({ name: "other", type: "int" });
    table.columns = [
      { ...other, get id() { visits++; return other.id; } },
      createColumn({ name: "id", type: "int", isForeignKey: table === child }),
    ];
  }
  for (let i = 0; i < 20; i++) {
    project.relations.push(createRelation({ sourceEntityId: child.id, targetEntityId: parent.id,
      sourceColumnId: child.columns[1].id, targetColumnId: parent.columns[1].id, cardinality: "1:1", source: "manual" }));
  }
  assert.match(describeJoinPath(project, "child", "parent")[0], /child.id = parent.id/);
  assert.equal(visits, 2);
});

it("shows a name exactly where the plain one leads to another table or column", () => {
  const groups = [["a", " a~1"], ["a", " a"], ["a", "a", " a~2"], [" a", "a "], ["x\ny", "x y"], [" alone "], ["a", '"a"', "\u200b"]];
  for (const names of groups) {
    const project = schema(...names);
    project.entities[0].columns = [...new Set(names)].map((name) => createColumn({ name, type: "int" }));
    const text = new SchemaDescription(project).describeTables(project.entities);
    const read = (shown: string) => (names.includes(shown) || !shown.startsWith('"') ? shown : JSON.parse(shown) as string);
    const titles = [...text.matchAll(/^## (.*) \[/gm)].map(([, shown]) => read(shown));
    assert.deepEqual(titles.map((name) => findTable(project, name)), project.entities, text);
    const columns = [...text.matchAll(/^- (.*) int$/gm)].map(([, shown]) => read(shown));
    for (const [index, column] of columns.entries()) {
      const [table] = applyOperations(project, [{ op: "delete_column", table: names[0], column }]).schema.entities;
      assert.deepEqual(table.columns, project.entities[0].columns.filter((_, at) => at !== index), text);
    }
  }
  assert.match(new SchemaDescription(schema(" alone ")).describeAll(), /^## alone \[/);
  assert.throws(() => mergeSql(schema("a", " a"), parseSql("CREATE TABLE b (id int)"), ["c"]), /They are: a, " a"\./);
  assert.throws(() => findTable(schema("users", "users"), "user"), /Similar names: users, users~2\./);
});

it("looks for the column to come after in the whole table", () => {
  const project = schema("t");
  project.entities[0].columns = ["a", "b", " a"].map((name) => createColumn({ name, type: "int" }));
  const move = (column: string, after: string) => applyOperations(project, [{ op: "update_column", table: "t", column, after }]).schema.entities[0].columns.map(({ name }) => name);
  assert.throws(() => move("a", "a"), /"a" cannot come after itself/);
  assert.deepEqual(move("b", "a"), ["a", "b", " a"]);
  assert.deepEqual(move("a", " a"), ["b", " a", "a"]);
});
