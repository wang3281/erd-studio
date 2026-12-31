import { describe, it } from "vitest";
import { expectAtLeast, expectOnlyKnown } from "../lib/known";
import { createDiagram, exportSQL, readRelations, readTables, replaceWith, type Diagram } from "../product/merge";
import { checkMerge, describeDiagram, differ, lawOf } from "./check";

/**
 * Law: a script can come in parts. Whatever part of a database the diagram has
 * and whatever part the SQL has, a Smart Merge gives the tables of both, and the
 * foreign keys between them. Tables that share a name in two schemas stay two
 * tables, and a key goes to the right one or the app says that it does not.
 */
describe("a database that comes in parts", () => {
  const PATHS = ["a", "x.a", "y.a", "b"];
  /** Where a table is: in the diagram, in the SQL, in both or in neither of them. */
  const PLACES = ["D", "S", "B", "-"];
  const NUMBERS = [0, 1, 2];
  const isIn = (place: string, part: string) => place === part || place === "B";

  /** The same names in other letters say nothing new. */
  const isFirstOfItsKind = (paths: string[]) => {
    const swap = (path: string, one: string, other: string) => path.replace(/\w/g, (letter) => (letter === one ? other : letter === other ? one : letter));
    const twins = [paths.map((path) => swap(path, "a", "b")), paths.map((path) => swap(path, "x", "y")), paths.map((path) => swap(swap(path, "a", "b"), "x", "y"))];
    return twins.every((twin) => twin.join() >= paths.join() || twin.some((path) => !PATHS.includes(path)));
  };
  const databases = PATHS.flatMap((one) => PATHS.flatMap((two) => PATHS.map((three) => [one, two, three])))
    .filter((paths) => new Set(paths).size === 3 && isFirstOfItsKind(paths));

  /**
   * Each table has a column that no other has, by which it can be told from the
   * others. That is its primary key, or all keys have the same name.
   */
  const create = (keys: "id" | "own", paths: string[], number: number, target?: number) => {
    const nameKey = (table: number) => (keys === "id" ? "id" : `own_${table}`);
    // From a table in another schema, a bare name means one thing in PostgreSQL and another in MySQL.
    const schema = target !== undefined && paths[number].includes(".") && !paths[target].includes(".") ? "public." : "";
    return `CREATE TABLE ${paths[number]} (${nameKey(number)} INT PRIMARY KEY, ${keys === "id" ? `own_${number}` : "id"} INT, ref INT${target === undefined ? "" : ` REFERENCES ${schema}${paths[target]} (${nameKey(target)})`});`;
  };
  const numberOf = (diagram: Diagram, table: number) =>
    readTables(diagram)[table]?.columns.flatMap(({ name }) => (name.startsWith("own_") ? [name.slice(4)] : [])).join("+");

  for (const keys of ["id", "own"] as const) it(`keeps tables and keys apart, primary keys with ${keys === "id" ? "the same name" : "different names"}`, async () => {
    let count = 0;
    const found: string[] = [];
    for (const paths of databases) {
      for (const [child, parent] of NUMBERS.flatMap((one) => NUMBERS.map((other) => [one, other]))) {
        if (child === parent) continue;
        const placesByFault = new Map<string, string[]>();
        for (const places of PLACES.flatMap((one) => PLACES.flatMap((two) => PLACES.map((three) => [one, two, three])))) {
          const other = NUMBERS.find((number) => number !== child && number !== parent)!;
          if (!isIn(places[child], "S") || places[other] === "B") continue;
          count++;
          const write = (part: string) => NUMBERS.filter((number) => isIn(places[number], part)).map((number) => create(keys, paths, number, number === child ? parent : undefined)).join("\n");
          const first = write("D");
          const { after, messages, problems } = checkMerge(first ? replaceWith(first).diagram : createDiagram(), write("S"));
          const faults = problems.map(lawOf);
          const expected = NUMBERS.filter((number) => places[number] !== "-").join();
          if (messages.length === 0 && readTables(after).map((_, index) => numberOf(after, index)).sort().join() !== expected) faults.push("a table is lost without a word");
          const relations = readRelations(after).map((relation) => `${numberOf(after, relation.child[0])} ${numberOf(after, relation.parent[0])}`);
          if (relations.some((relation) => relation !== `${child} ${parent}`)) faults.push("the key leads to the wrong table");
          if (relations.length === 0 && places[parent] !== "-" && messages.length === 0) faults.push("the key is lost without a word");
          for (const fault of new Set(faults)) placesByFault.set(fault, [...(placesByFault.get(fault) ?? []), places.join("")]);
        }
        if (placesByFault.size > 0) {
          found.push([`${paths.join(", ")}: key ${paths[child]} -> ${paths[parent]}`, ...[...placesByFault].map(([fault, where]) => `    ${fault}: ${where.join(" ")}`)].join("\n"));
        }
      }
    }
    expectAtLeast(800, "merges", count);
    await expectOnlyKnown(`names-${keys === "id" ? "same" : "different"}-keys`, found);
  });
});

/** Law: a name is only a name, whatever stands in it, and two paths that look alike when they are joined stay two. */
describe("names with other characters", () => {
  const SIGNS = [".", "|", "->", " ", "  ", ",", ";", ":", "/", "-", "_", "'", "\"", "`", "(", "*", "%", "\\", "$$", "--"];
  const WORDS = ["select", "1st", "\u65e5\u672c", "\u00dcn\u00ef", "__proto__", "constructor", "toString", "n".repeat(63)];
  const quote = (name: string) => `"${name.replaceAll("\"", "\"\"")}"`;

  /** Two tables whose name and column are the same text in a row, and a table with a key to each of them. */
  const write = (names: string[], actions: string) => {
    const tables = [[names[0], names[1]], [names[2], names[3]]].map((pair) => pair.map(quote));
    return [
      ...tables.map(([table, column]) => `CREATE TABLE ${table} (${column} INT PRIMARY KEY, note INT);`),
      `CREATE TABLE child (id INT PRIMARY KEY, ${tables.map(([table, column], index) => `${quote(`to ${names[index * 2]}`)} INT REFERENCES ${table} (${column})${index === 0 ? actions : ""}`).join(", ")});`,
    ].join("\n");
  };

  it("are not taken apart", async () => {
    const found: string[] = [];
    const all = [...SIGNS.map((sign) => [`p${sign}q`, "r", "p", `q${sign}r`]), ...WORDS.map((word) => [word, word, `${word}s`, word])];
    expectAtLeast(20, "names", all.length);
    for (const names of all) {
      const { diagram } = replaceWith(write(names, ""));
      const scripts = {
        "the same": write(names, ""),
        "own export": exportSQL(diagram),
        "another key": write(names, " ON DELETE CASCADE"),
        "a new column": `ALTER TABLE ${quote(names[0])} ADD COLUMN more INT;`,
        "a new name": `ALTER TABLE ${quote(names[0])} CHANGE COLUMN ${quote(names[1])} fresh INT NOT NULL;`,
      };
      for (const [what, sql] of Object.entries(scripts)) {
        const { after, saysSame, problems } = checkMerge(diagram, sql);
        const faults = problems.map(lawOf);
        const isNothing = what === "the same" || what === "own export";
        if (saysSame !== isNothing) faults.push(saysSame ? "says that nothing changes" : "says that something changes");
        const expected = isNothing ? describeDiagram(diagram)
          : what === "another key" ? describeDiagram(replaceWith(sql).diagram)
          : describeDiagram(replaceWith(`${write(names, "")}\n${sql}`).diagram);
        if (differ(expected, describeDiagram(after)).length > 0) faults.push("makes something else of it");
        if (faults.length > 0) found.push([`${quote(names[0])}.${quote(names[1])}, ${what}`, ...new Set(faults)].join("\n    "));
      }
    }
    await expectOnlyKnown("names-odd", found);
  });
});
