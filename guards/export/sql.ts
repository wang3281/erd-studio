import { afterAll, beforeAll, describe, it } from "vitest";
import { drawScripts } from "./columns";
import { drawColumns, drawComments, drawDefaults, drawKeys, drawName, drawRelations, drawText, drawTwins, NAMES, TEXTS, WORDS } from "./drawings";
import { findProblems } from "./facts";
import { DATABASE_LIMIT, startSQL, type Target } from "./targets";
import { expectAtLeast, expectOnlyKnown } from "../lib/known";
import type { SQLDialect } from "../product/export";

const LISTS: Record<SQLDialect, (isReserved: boolean) => string> = {
  postgresql: (isReserved) => `select word from pg_get_keywords() where (catcode <> 'U') = ${isReserved} order by word`,
  mysql: (isReserved) => `select lower(word) from information_schema.keywords where reserved = ${Number(isReserved)} order by word`,
};

/** The law stands at `findProblems`. Here a database is the judge, and it also runs the query that the app offers for each table. */
export function guardSQL(format: SQLDialect): void {
  describe.skipIf(format === "mysql" && !process.env.GUARDS_MYSQL_URL && !process.env.CI)(`${format} creates the whole diagram from its export`, { timeout: DATABASE_LIMIT }, () => {
    let target: Target;
    beforeAll(async () => { target = await startSQL(format); });
    afterAll(() => target?.stop());

    const topics = {
      // Only PostgreSQL makes something else of a name with capitals that has no quotes.
      names: () => [...NAMES.map((name) => drawName(name)), ...NAMES.filter((name) => format === "postgresql" && /^\p{L}*[A-Z]\p{L}*$/u.test(name)).map((name) => drawName(name, true))],
      twins: drawTwins,
      keys: drawKeys,
      relations: drawRelations,
      comments: drawComments,
      defaults: drawDefaults,
      scripts: drawScripts,
    };
    it.each(Object.entries(topics))("%s", async (topic, draw) => {
      const cells = draw();
      expectAtLeast(20, "diagrams", cells.length);
      await expectOnlyKnown(`${format}-${topic}`, await findProblems(cells, target));
    });

    it("words that the database lists", async () => {
      const [reserved, others] = await Promise.all([true, false].map(async (isReserved) =>
        (await target.query!(LISTS[format](isReserved)))[0].map(([word]) => String(word))));
      expectAtLeast(100, "reserved words", reserved.length);
      // The driver for MySQL gives up when it reads a column of this name.
      const words = [...reserved, ...others, ...WORDS].filter((word) => format !== "mysql" || word !== "__proto__");
      const tables = await findProblems(reserved.map((word) => drawName(word)), target);
      await expectOnlyKnown(`${format}-words`, [...tables, ...await findProblems(drawColumns(words), target)]);
    });

    it("no text adds a statement, or loses a part", async () => {
      expectAtLeast(200, "texts", TEXTS.length);
      await expectOnlyKnown(`${format}-texts`, await findProblems(TEXTS.map(drawText), target, { isLoose: true }));
    });
  });
}
