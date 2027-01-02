import { afterAll, beforeAll, expect, it } from "vitest";
import { expectSteadyGrowthOfAsync } from "../lib/growth";
import { startPostgres, type Judge } from "../lib/judges";
import { expectAtLeast, expectOnlyKnown } from "../lib/known";
import { createRandom } from "../lib/random";
import {
  createColumn, createDiagram, createEntity, createRelation, ErdServer, readExport, readJoin, readJoinCondition,
  type AI, type Cardinality, type Diagram, type Relation,
} from "../product/mcp";

let erd: ErdServer;
let ai: AI;
let pg: Judge;
beforeAll(async () => {
  erd = await ErdServer.start();
  ai = await erd.connect();
  pg = await startPostgres();
});
afterAll(async () => {
  try { await erd.stop(); } finally { await pg.stop(); }
});

type Edge = [child: number, parent: number, source?: Relation["source"], kind?: Cardinality];
type Condition = ReturnType<typeof readJoinCondition>;
const sameKey = (key: Condition) => JSON.stringify([key.left, key.right].map((end) => JSON.stringify(end)).sort());
const pair = (a: string, b: string) => JSON.stringify([a, b].sort());
const tables = ({ left, right }: Condition) => pair(left[0], right[0]);

function draw(project: string, names: string[], edges: Edge[]) {
  const entities = names.map((name, i) => createEntity({
    name, columns: [createColumn({ name: ["id", "Key", "primary key", 'a"b'][i % 4], type: "integer", isPrimaryKey: true, nullable: false })],
  }));
  const suggestions: Condition[] = [];
  const many: Condition[] = [];
  const relations = edges.map(([a, b, source = "manual", cardinality = "N:1"], i) => {
    const child = entities[a], parent = entities[b];
    const isForeignKey = source === "manual" || source === "ddl";
    const column = cardinality === "N:M" ? child.columns[0] : createColumn({
      name: ["ref", "order id", 'ref"', "참조"][i % 4] + i, type: "integer", isForeignKey, isUnique: cardinality === "1:1",
    });
    if (cardinality === "N:M") many.push({ left: [child.name, column.name], right: [parent.name, parent.columns[0].name] });
    else {
      child.columns.push(column);
      if (!isForeignKey) suggestions.push({ left: [child.name, column.name], right: [parent.name, parent.columns[0].name] });
    }
    const ends = [[child.id, column.id], [parent.id, parent.columns[0].id]];
    if (cardinality === "1:N") ends.reverse();
    return createRelation({
      sourceEntityId: ends[0][0], sourceColumnId: ends[0][1], targetEntityId: ends[1][0], targetColumnId: ends[1][1], source, cardinality,
    });
  });
  return { diagram: createDiagram(project, entities, relations), suggestions, many };
}

async function foreignKeys(diagram: Diagram): Promise<Condition[]> {
  const relations = diagram.relations.filter((r) => r.cardinality !== "N:M" && (r.source === "manual" || r.source === "ddl"));
  const project = diagram.name + " confirmed";
  erd.write({ ...diagram, name: project, relations });
  const { text } = readExport(await ai.call("export_schema", { project, format: "postgresql" }));
  await pg.describe(text);
  const [{ rows }] = await pg.query(`
    select c.relname, a.attname, p.relname, b.attname
    from pg_constraint k join pg_class c on c.oid = k.conrelid join pg_class p on p.oid = k.confrelid
    join pg_attribute a on a.attrelid = c.oid and a.attnum = k.conkey[1]
    join pg_attribute b on b.attrelid = p.oid and b.attnum = k.confkey[1]
    where k.contype = 'f'`);
  expect(rows, project).toHaveLength(relations.length);
  return (rows as string[][]).map(([a, b, c, d]) => ({ left: [a, b], right: [c, d] }));
}

/** A join can follow a foreign key either way. */
function distances(from: string, keys: Condition[]) {
  const steps = new Map([[from, 0]]);
  for (const [table, distance] of steps) {
    for (const { left: [a], right: [b] } of keys) {
      if (a === table && !steps.has(b)) steps.set(b, distance + 1);
      if (b === table && !steps.has(a)) steps.set(a, distance + 1);
    }
  }
  return steps;
}

async function ask(project: string, from: string, to: string) {
  const reply = await ai.call("find_join_path", { project, from, to });
  expect(reply.isError, `${project}: ${from} to ${to}: ${reply.text}`).toBe(false);
  return readJoin(reply);
}

const names = ["users", "Order", "order", 'a"b', "item details", "주문", "a.b", "alone"];
const modes = ["foreign keys", "many to many", "suggestions"] as const;
function sample(mode: typeof modes[number], seed: number) {
  const random = createRandom(seed);
  const edges: Edge[] = [[0, 0], [1, 0, "ddl"], [1, 0], [2, 1, "manual", "1:N"], [3, 0], [2, 3], [4, 2, "ddl", "1:1"]];
  if (mode === "foreign keys") {
    for (let i = random.below(12); i > 0; i--) edges.push([random.below(7), random.below(7), random.pick(["manual", "ddl"]), random.pick(["N:1", "1:N", "1:1"])]);
  } else if (mode === "many to many") {
    edges.push([0, 2, "manual", "N:M"], [5, 0], [5, 2], [4, 6, "manual", "N:M"]);
    if (seed % 2) edges.push([6, 4], [6, 0]);
    edges.push([5, random.pick([1, 3, 4])]);
  } else {
    const source = seed % 2 ? "inferred" : "ai";
    edges.unshift([0, 4, source], [1, 0, source], [5, random.below(5), source], [6, 5, source]);
  }
  return draw(`join ${mode} seed ${seed}`, names, edges);
}

it.each(modes)("join paths with %s agree with PostgreSQL", async (mode) => {
  const seen = { calls: 0, absent: 0, sql: 0, alternatives: 0, missing: 0, suggested: 0, bridged: 0 };
  for (let seed = 1; seed <= 8; seed++) {
    const { diagram, suggestions, many } = sample(mode, seed);
    const keys = await foreignKeys(diagram);
    const confirmed = new Set(keys.map(sameKey));
    const proposed = new Set(suggestions.map(sameKey));
    // Only a table with two outward foreign keys can stand for an N:M relation.
    const bridges = new Set(many.filter(({ left: [a], right: [b] }) =>
      keys.some(({ left: [child], right: [parent] }) => parent === a &&
        keys.some((key) => key.left[0] === child && key.right[0] === b))).map(tables));
    erd.write(diagram);
    for (const from of names) {
      const steps = distances(from, keys);
      const possible = distances(from, [...keys, ...suggestions]);
      const drawn = distances(from, [...keys, ...suggestions, ...many]);
      for (const to of names) {
        const label = `${diagram.name}: ${from} to ${to}`;
        const { blocks, alternatives } = await ask(diagram.name, from, to);
        seen.calls++;
        const needsBridge = drawn.has(to) && !possible.has(to);
        expect(blocks.length > 0, label).toBe(drawn.has(to));
        if (!blocks.length) seen.absent++;
        const used = new Set<string>();
        for (const [index, block] of blocks.entries()) {
          const why = label + "\n" + block.sql;
          expect(block.start.table, why).toBe(from);
          let previous = from;
          let suggested = false;
          for (const { table, condition } of block.joins) {
            if (condition) {
              expect(tables(condition), why).toBe(pair(previous, table));
              const key = sameKey(condition);
              expect(confirmed.has(key) || proposed.has(key), why).toBe(true);
              used.add(key);
              suggested ||= !confirmed.has(key);
            } else expect(many.some((edge) => tables(edge) === pair(previous, table)), why).toBe(true);
            previous = table;
          }
          expect(previous, why).toBe(to);
          if (!index && !many.length) expect(block.joins, why).toHaveLength(steps.get(to) ?? possible.get(to)!);
          if (!index && steps.has(to)) expect(suggested, why).toBe(false);
          if (suggested) {
            seen.suggested++;
            expect(block.saysSuggested, why).toBe(true);
          }
          if (needsBridge) expect(block.hasMissingCondition, why).toBe(true);
          if (bridges.has(pair(from, to))) {
            seen.bridged++;
            expect(block.hasMissingCondition, why).toBe(false);
          }
          if (block.hasMissingCondition) seen.missing++;
          else {
            await expect(pg.query("SELECT 1 " + block.sql), why).resolves.toHaveLength(1);
            seen.sql++;
          }
        }
        for (const { condition, insteadOf } of alternatives) {
          const other = readJoinCondition(condition), original = readJoinCondition(insteadOf);
          const why = `${label}: ${condition} instead of ${insteadOf}`;
          expect(used.has(sameKey(original)), why).toBe(true);
          expect(confirmed.has(sameKey(original)), why).toBe(true);
          expect(confirmed.has(sameKey(other)), why).toBe(true);
          expect(tables(other), why).toBe(tables(original));
          expect(sameKey(other), why).not.toBe(sameKey(original));
          seen.alternatives++;
        }
      }
    }
  }
  expectAtLeast(500, "ordered pairs", seen.calls);
  expectAtLeast(200, "queries", seen.sql);
  expectAtLeast(100, "disconnected pairs", seen.absent);
  expectAtLeast(10, "alternative keys", seen.alternatives);
  if (mode === "many to many") {
    expectAtLeast(16, "paths with a join table", seen.bridged);
    expectAtLeast(30, "paths without a join table", seen.missing);
  }
  if (mode === "suggestions") expectAtLeast(100, "paths using suggestions", seen.suggested);
});

it.each([false, true])("join paths tell tables with the same name apart (occupied number: %s)", async (occupied) => {
  let skipped = 0;
  const found = new Map<string, string>();
  for (const name of names) {
    for (const kind of ["N:1", "N:M"] as const) {
      const project = `join doubles ${names.indexOf(name)} ${kind.replace(":", "")}`;
      const { diagram } = draw(project, [name, name, name, "link", ...(occupied ? [name + "~2"] : [])], [[1, 3, "manual", kind], [2, 3]]);
      erd.write(diagram);
      const labels = [name + (occupied ? "~4" : "~2"), "link", name + "~3"];
      for (const path of [labels, labels.toReversed()]) {
        const { blocks } = await ask(project, path[0], path[2]);
        expectAtLeast(1, project, blocks.length);
        for (const block of blocks) {
          skipped++;
          const actual = [block.start, ...block.joins].map(({ table, remark }) => remark ?? table);
          expect([block.start, ...block.joins].map((step) => step.table), project).toEqual([name, "link", name]);
          for (const [i, label] of path.entries()) {
            const fault = `${kind} at step ${i}`;
            if (actual[i] !== label && !found.has(fault)) found.set(fault, `${kind}: ${path.join(" to ")} shown as ${actual.join(" to ")}`);
          }
        }
      }
    }
  }
  expectAtLeast(32, "ambiguous blocks left out of SQL execution", skipped);
  await expectOnlyKnown("join-names", [...found.values()].sort());
});

it.each(["tree", "chain"])("join time grows with the diagram in a %s", async (shape) => {
  const found: string[] = [];
  // Self references add work without changing the distance between the ends.
  const make = (size: number) => {
    const list = Array.from({ length: size }, (_, i) => "t" + i);
    const edges = list.slice(1).flatMap((_, i): Edge[] => [
      [i + 1, shape === "tree" ? Math.floor(i / 2) : i], [i, i], [i, i], [i, i], [i, i],
    ]);
    const { diagram } = draw(`join ${shape} ${size}`, list, edges);
    erd.write(diagram);
    return { project: diagram.name, from: list[0], to: list[size - 1] };
  };
  try {
    await expectSteadyGrowthOfAsync(shape, make, async ({ project, from, to }) => {
      expectAtLeast(1, "paths", (await ask(project, from, to)).blocks.length);
    }, 2_000, 500);
  } catch (error) {
    if (!(error instanceof Error && error.message.startsWith(`${shape}: 2000 takes `))) throw error;
    found.push(`${shape}: joining the ends takes more than eight times as long for 2000 tables as for 500`);
  }
  await expectOnlyKnown(`join-growth-${shape}`, found);
});
