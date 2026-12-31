import { describe, it } from "vitest";
import { hasCatalogue, readEntries, toDrawing, toLines, toPlain, type Entry } from "./columns";
import { drawColumns, drawComments, drawDefaults, drawKeys, drawName, drawRelations, drawText, drawTwins, NAMES, TEXTS, WORDS } from "./drawings";
import { expect as expectFacts, findProblems } from "./facts";
import type { Target } from "./targets";
import { expectAtLeast, expectOnlyKnown } from "../lib/known";
import { draw, read, writeSQL, type Schema, type SQLDialect } from "../product/export";
import { importSQL } from "../product/sql";
import { readCatalogue } from "../sql/catalogue";

/** The statements in the export of an imported diagram that are others in the next export of this export. */
function findChanges(schema: Schema, dialect: SQLDialect): string[] {
  const { text } = writeSQL(schema, dialect);
  // Comments tell a person what was left out, and the import has no place for them.
  const [before, after] = [text, writeSQL(importSQL(text).schema, dialect).text].map((script) => script.split("\n").filter((line) => line && !line.startsWith("--")));
  return [...before.filter((line) => !after.includes(line)).map((line) => `- ${line.trim()}`), ...after.filter((line) => !before.includes(line)).map((line) => `+ ${line.trim()}`)];
}

/** The import of the app as the reader of its own export. */
const app = (format: SQLDialect): Target => ({
  format,
  write: (schema) => writeSQL(schema, format),
  async read(text) {
    const { schema, isBlocked } = importSQL(text);
    if (isBlocked) throw new Error("The import has errors");
    return [...expectFacts(read(schema), format).facts, ...findChanges(schema, format).map((change) => `statement ${change}`)].map((fact) => ({ fact, detail: "" }));
  },
  stop: async () => {},
});

describe.each(["postgresql", "mysql"] as const)("The app reads its own export for %s", (dialect) => {
  const topics = {
    // The databases say what becomes of longer names. Names that differ in their capitals are among the twins.
    names: () => [...new Map([...NAMES, ...WORDS].map((name) => [name.toLowerCase(), name])).values()].filter((name) => Buffer.byteLength(name) <= 63).map((name) => drawName(name)),
    twins: () => drawTwins().filter(({ title }) => !title.includes("characters")),
    words: () => drawColumns(WORDS),
    keys: drawKeys,
    relations: drawRelations,
    comments: drawComments,
    defaults: drawDefaults,
    texts: () => TEXTS.map(drawText),
  };

  /** The law of `findProblems`: the import finds the whole diagram. And the next export has the same statements. */
  it.each(Object.entries(topics))("%s", async (topic, make) => {
    const cells = make();
    expectAtLeast(4, "diagrams", cells.length);
    await expectOnlyKnown(`${dialect}-again-${topic}`, await findProblems(cells, app(dialect), { isLoose: topic === "texts" }));
  });

  /** Law: a type comes back as it is, and what the app has once made of a column stays. */
  it("types and defaults", async () => {
    const entries = readEntries(dialect);
    expectAtLeast(1000, "columns", entries.length);
    await expectOnlyKnown(`${dialect}-again-columns`, toLines(entries.flatMap((entry): { entry: Entry; outcome: string }[] => {
      const { schema } = importSQL(writeSQL(draw(toDrawing([[entry]])), dialect).text);
      // The app has a counter apart from its type, and these two words of MySQL say nothing.
      const [before, after] = [entry.type, read(schema).tables[0].columns[0].type]
        .map((type) => toPlain(type).replace(/^(small|big)?serial$/, (_, size = "") => `${size}int${size ? "" : "eger"}`).replace(/ signed\b| precision\b/, ""));
      const changes = findChanges(schema, dialect);
      return [
        ...(before === after ? [] : [{ entry: { type: entry.type, title: entry.title }, outcome: before.startsWith(after) ? `loses${before.slice(after.length)}` : `comes back as ${after}` }]),
        ...(changes.length > 0 ? [{ entry, outcome: changes.join("\n    ") }] : []),
      ];
    })));
  });

  /** Law: what the app has made of a script that the import knows stays as it is. */
  it.runIf(hasCatalogue(dialect))("scripts that the import knows", async () => {
    const cases = readCatalogue(dialect);
    expectAtLeast(300, "scripts", cases.length);
    await expectOnlyKnown(`${dialect}-again-scripts`, cases.flatMap(({ title, sql }) => {
      const changes = findChanges(importSQL(sql).schema, dialect);
      return changes.length > 0 ? [[title, ...changes.map((change) => `    ${change}`)].join("\n")] : [];
    }));
  });
});
