import { describe, it } from "vitest";
import { expectAtLeast, expectOnlyKnown } from "../lib/known";
import { createDiagram, replaceWith } from "../product/merge";
import { readCatalogue } from "../sql/catalogue";
import { checkMerge, describeDiagram, differ, isSame, lawOf } from "./check";
import { splitStatements } from "./statements";

/** What a table can be made of and a diagram has no place for. A later import has to bring it along. */
const isHelper = (statement: string) => /^\s*(create|alter|set|select)\s+(or\s+replace\s+)?(type|domain|schema|extension|sequence|function|search_path|pg_catalog)\b/i.test(statement);
const isAboutTables = (statement: string) => !isHelper(statement);

describe("SQL of the manual, imported into a diagram that exists", () => {
  const cases = readCatalogue("postgresql");

  /**
   * Law: a script means the same when its statements come in two imports. What
   * it means at once, PostgreSQL judges in folder `sql`.
   */
  it("means the same in two parts", async () => {
    const found = new Map<string, string[]>();
    let count = 0;
    // What a column can be does not depend on the import, and the other guards have it.
    for (const { section, title, sql } of cases.filter((entry) => entry.section !== "column")) {
      const statements = splitStatements(sql);
      // Around the entry. The other statements are the same for the whole section.
      const own = statements.findIndex((_, index) => statements.slice(0, index + 1).join("").length > sql.indexOf(title));
      const cuts = section === "script" ? statements.map((_, index) => index) : [own, own + 1];
      const atOnce = replaceWith(sql);
      const expected = describeDiagram(atOnce.diagram);
      const wrongs = new Set<string>();
      for (const at of cuts) {
        if (!statements.slice(0, at).some(isAboutTables) || !statements.slice(at).some(isAboutTables)) continue;
        count++;
        const first = statements.slice(0, at);
        const { after, messages, problems } = checkMerge(replaceWith(first.join("")).diagram, [...first.filter(isHelper), ...statements.slice(at)].join(""));
        const differences = differ(expected, describeDiagram(after));
        if (differences.length > 0 && messages.length > atOnce.messages.length) differences.push("  and says that it leaves something out");
        const wrong = [...differences, ...problems.map((problem) => `! ${problem}`)].join("\n");
        if (wrong) wrongs.add(wrong);
      }
      if (wrongs.size > 0) found.set(title, [...wrongs]);
    }
    expectAtLeast(200, "merges", count);
    await expectOnlyKnown("manual-in-parts", [...found].map(([title, wrongs]) => [title, ...wrongs.join("\n  or\n").split("\n").map((line) => `    ${line}`)].join("\n")));
  });

  /** Laws: the same SQL again is nothing new, and SQL about another table changes only that. */
  it("changes nothing that it does not name", async () => {
    const found: string[] = [];
    for (const { title, sql } of cases) {
      const { diagram } = replaceWith(sql);
      const problems: string[] = [];
      const again = checkMerge(diagram, sql);
      problems.push(...again.problems);
      if (!again.saysSame) problems.push("the same SQL again: is said to change something");
      if (!isSame(diagram, again.after)) problems.push(...["the same SQL again: changes the diagram", ...differ(describeDiagram(diagram), describeDiagram(again.after))]);

      const other = checkMerge(diagram, "CREATE TABLE unrelated (id integer PRIMARY KEY);");
      problems.push(...other.problems);
      const { after } = other;
      if (!isSame(diagram, { ...after, entities: after.entities.filter(({ name }) => name !== "unrelated") })) problems.push("SQL about another table: changes the diagram");

      const { after: first } = checkMerge(createDiagram(), sql);
      const differences = differ(describeDiagram(diagram), describeDiagram(first));
      if (differences.length > 0) problems.push("Smart Merge into an empty diagram: is not the same as Replace", ...differences);
      if (problems.length > 0) found.push([title, ...[...new Set(problems.map((problem) => (/^[-+]/.test(problem) ? problem : lawOf(problem))))].map((problem) => `    ${problem}`)].join("\n"));
    }
    expectAtLeast(300, "scripts", cases.length);
    await expectOnlyKnown("manual-again", found);
  });
});
