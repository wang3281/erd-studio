import { describe, it } from "vitest";
import { drawScripts, drawTypes } from "./columns";
import { drawColumns, drawComments, drawDefaults, drawKeys, drawName, drawRelations, drawText, drawTwins, NAMES, TEXTS, WORDS } from "./drawings";
import { findProblems } from "./facts";
import { dbml, mermaidER } from "./targets";
import { expectAtLeast, expectOnlyKnown } from "../lib/known";

/** The law stands at `findProblems`. Here the parsers of DBML and Mermaid are the judges. */
describe.each([dbml, mermaidER])("The parser of $format finds the whole diagram in its export", (target) => {
  const topics = {
    names: () => [...WORDS, ...NAMES].map((name) => drawName(name)),
    twins: drawTwins,
    keys: drawKeys,
    relations: drawRelations,
    comments: drawComments,
    defaults: drawDefaults,
    types: drawTypes,
    scripts: drawScripts,
  };
  it.each(Object.entries(topics))("%s", async (topic, draw) => {
    const cells = draw();
    expectAtLeast(10, "diagrams", cells.length);
    await expectOnlyKnown(`${target.format}-${topic}`, await findProblems(cells, target));
  });

  it("words as columns", async () => {
    await expectOnlyKnown(`${target.format}-words`, await findProblems(drawColumns(WORDS), target));
  });

  it("no text adds a statement, or loses a part", async () => {
    expectAtLeast(200, "texts", TEXTS.length);
    await expectOnlyKnown(`${target.format}-texts`, await findProblems(TEXTS.map(drawText), target, { isLoose: true }));
  });
});
