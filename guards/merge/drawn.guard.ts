import { describe, it } from "vitest";
import { expectAtLeast, expectOnlyKnown } from "../lib/known";
import { countLines, countLinesAfterSuggestion, draw, editRelation, exportSQL, readRelations, readTables, replaceWith, suggest, type Cardinality, type Diagram, type Place } from "../product/merge";
import { checkMerge, lawOf } from "./check";

/**
 * Two tables, `one` and `two`, each with a column `x` that can be an end of a
 * relation. The parent of a foreign key has to be a primary key or unique, which
 * is what every database asks for.
 */
const KINDS = ["primary", "unique", "plain"] as const;
type Kind = (typeof KINDS)[number];
type Ends = readonly [Kind, Kind];
const ENDS: Ends[] = KINDS.flatMap((one) => KINDS.map((two) => [one, two] as const));

const ONE: Place = [1, 1];
const TWO: Place = [2, 1];
const isParent = (kind: Kind) => kind !== "plain";
const isOn = ([table]: Place, [other]: Place) => table === other;

/** `keys` lists the tables that have a foreign key, and where that goes. `top` is a third table. */
function write([one, two]: Ends, keys: Partial<Record<"one" | "two", string[]>> = {}): string {
  const create = (name: "one" | "two", kind: Kind) => `CREATE TABLE ${name} (${[
    kind === "primary" ? "id INT" : "id INT PRIMARY KEY",
    `x INT${kind === "primary" ? " PRIMARY KEY" : kind === "unique" ? " UNIQUE" : ""}`,
    ...(keys[name] ?? []).map((target) => `FOREIGN KEY (x) REFERENCES ${target} (${target === "top" ? "id" : "x"})`),
  ].join(", ")});`;
  return ["CREATE TABLE top (id INT PRIMARY KEY);", create("one", one), create("two", two)].join("\n");
}

const MAKERS = {
  "draw one -> two": (diagram: Diagram, cardinality: Cardinality) => draw(diagram, ONE, TWO, cardinality),
  "draw two -> one": (diagram: Diagram, cardinality: Cardinality) => draw(diagram, TWO, ONE, cardinality),
  "suggest one -> two": (diagram: Diagram, cardinality: Cardinality) => suggest(diagram, ONE, TWO, cardinality),
  "suggest two -> one": (diagram: Diagram, cardinality: Cardinality) => suggest(diagram, TWO, ONE, cardinality),
};
const MAKER_NAMES = Object.keys(MAKERS) as (keyof typeof MAKERS)[];
const turn = (name: string) => (name.endsWith("one -> two") ? name.replace("one -> two", "two -> one") : name.replace("two -> one", "one -> two"));

/** Which table holds the relation between the two, or how many there are if it is not one. */
function childOf(diagram: Diagram): string {
  const between = readRelations(diagram).filter(({ child, parent }) => child[0] > 0 && parent[0] > 0);
  return between.length === 1 ? readTables(diagram)[between[0].child[0]].name : `${between.length} relations`;
}

/** Law: which table holds the key follows from what the user or the AI has said, and from what a database accepts. */
describe("a relation made in the app", () => {
  it("has the key at the right end", async () => {
    const found: string[] = [];
    let count = 0;
    const expect = (where: string, law: string, diagram: Diagram, child: string) => {
      count++;
      const actual = childOf(diagram);
      if (actual !== child) found.push(`${where}: ${law}\n    ${actual} holds the key, not ${child}`);
    };
    for (const ends of ENDS) {
      const start = replaceWith(write(ends)).diagram;
      for (const maker of MAKER_NAMES) {
        const make = MAKERS[maker];
        const [source, target] = maker.endsWith("one -> two") ? ["one", "two"] : ["two", "one"];
        const canBeParent = { one: isParent(ends[0]), two: isParent(ends[1]) } as Record<string, boolean>;
        const where = `one.x is ${ends[0]}, two.x is ${ends[1]}, ${maker}`;
        // The side with many rows holds the key.
        expect(`${where} N:1`, "many rows refer to one", make(start, "N:1"), source);
        expect(`${where} 1:N`, "many rows refer to one", make(start, "1:N"), target);
        // The AI is asked to name the table with the key first.
        if (maker.startsWith("suggest")) expect(`${where} 1:1`, "the suggestion names the child first", make(start, "1:1"), source);
        else {
          if (canBeParent[source] !== canBeParent[target]) expect(`${where} 1:1`, "only one of the columns can be referred to", make(start, "1:1"), canBeParent[source] ? target : source);
          else if (ends[0] !== ends[1]) expect(`${where} 1:1`, "the same as when it is drawn from the other end", make(start, "1:1"), childOf(MAKERS[turn(maker) as typeof maker](start, "1:1")));
        }
        for (const cardinality of ["N:1", "1:N"] as const) {
          const made = make(start, cardinality);
          const child = cardinality === "N:1" ? source : target;
          if (canBeParent[child === "one" ? "two" : "one"]) {
            expect(`${where} ${cardinality}`, "stays when it becomes 1:1", editRelation(made, 0, { cardinality: "1:1" }), child);
          }
        }
        for (const cardinality of ["N:1", "1:N", "1:1"] as const) {
          const made = make(start, cardinality);
          expect(`${where} ${cardinality}`, "the import of the own export", checkMerge(made, exportSQL(made)).after, childOf(made));
        }
      }
    }
    expectAtLeast(200, "relations", count);
    await expectOnlyKnown("drawn-ends", found);
  });

  /** Law: the canvas shows the same relations as the export, in the view that the user has. */
  it("shows on the canvas", async () => {
    const start = replaceWith(write(["primary", "plain"])).diagram;
    const found: string[] = [];
    for (const maker of MAKER_NAMES) {
      for (const cardinality of ["N:1", "1:N", "1:1"] as const) {
        const made = MAKERS[maker](start, cardinality);
        const exported = exportSQL(made).split("FOREIGN KEY").length - 1;
        const shown = maker.startsWith("suggest")
          ? countLinesAfterSuggestion(start, maker.endsWith("one -> two") ? ONE : TWO, maker.endsWith("one -> two") ? TWO : ONE, cardinality)
          : countLines(made);
        if (exported !== shown) found.push(`${maker} ${cardinality}: ${exported} in the export, ${shown} on the canvas`);
      }
    }
    await expectOnlyKnown("drawn-shown", found);
  });

  /**
   * Law: SQL has the last word. If it has a foreign key between the two columns,
   * that key is what the diagram and its export show, once, and only the columns
   * that hold a key are marked. If it has none, the relation stays as it was.
   */
  it("becomes the foreign key of the SQL", async () => {
    const found: string[] = [];
    let count = 0;
    for (const ends of ENDS) {
      for (const marked of [[], ["one"], ["two"], ["one", "two"]] as const) {
        const topKeys = Object.fromEntries(marked.map((name) => [name, ["top"]]));
        const start = replaceWith(write(ends, topKeys)).diagram;
        for (const maker of MAKER_NAMES) {
          for (const cardinality of ["N:1", "1:N", "1:1"] as const) {
            const made = MAKERS[maker](start, cardinality);
            for (const child of ["one", "two", null] as const) {
              const parent = child === "one" ? "two" : "one";
              if (child && !isParent(ends[parent === "one" ? 0 : 1])) continue;
              for (const keepsTop of marked.length > 0 ? [true, false] : [false]) {
                count++;
                const keys: Record<string, string[]> = keepsTop ? structuredClone(topKeys) as Record<string, string[]> : {};
                if (child) (keys[child] ??= []).push(parent);
                const sql = write(ends, keys);
                const { after, problems: common } = checkMerge(made, sql);
                const problems = common.map(lawOf);
                // A drawn 1:N says itself which end holds the key, so one in the other direction is a second one.
                const isSecond = child !== null && cardinality !== "1:1" && childOf(made) !== child;
                const expected = isSecond ? "2 relations" : child ?? childOf(made);
                if (childOf(after) !== expected) problems.push(`${childOf(after)} holds the key, not ${expected}`);
                const relations = readRelations(after);
                for (const place of [ONE, TWO]) {
                  const table = readTables(after)[place[0]];
                  const isMarked = table.columns[place[1]].hasForeignKeyMark;
                  if (keys[table.name]?.length && !isMarked) problems.push(`the column with the key is not marked`);
                  if (isMarked && !relations.some((relation) => isOn(relation.child, place))) problems.push(`a column without a key is marked`);
                }
                const again = checkMerge(after, sql);
                if (!again.saysSame) problems.push("the same SQL again is not the same");
                if (problems.length > 0) {
                  found.push([`one.x is ${ends[0]}, two.x is ${ends[1]}${marked.map((name) => `, ${name}.x -> top.id`).join("")}, ${maker} ${cardinality}, SQL has ${child ? `${child}.x -> ${parent}.x` : "no key between them"}${marked.length > 0 && !keepsTop ? " and none to top" : ""}`,
                    ...[...new Set(problems)].map((problem) => `    ${problem}`)].join("\n"));
                }
              }
            }
          }
        }
      }
    }
    expectAtLeast(1000, "merges", count);
    await expectOnlyKnown("drawn-in-sql", found);
  });
});
