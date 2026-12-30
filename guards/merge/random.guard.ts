import { describe, it } from "vitest";
import { expectAtLeast, expectOnlyKnown } from "../lib/known";
import { Faults, tellStory } from "./story";

/** The same law as in `stories.guard.ts`, for long stories that nobody has thought of. The shortest one that fails is reported. */
describe("the diagram follows the database", () => {
  it("random-stories", async () => {
    const faults = new Faults();
    let imports = 0;
    for (let seed = 1; seed <= 300; seed++) {
      const { story, problems } = tellStory(seed);
      imports += story.steps.filter(({ does }) => does === "import").length;
      if (problems.length > 0) faults.add(story, problems);
    }
    expectAtLeast(300, "imports", imports);
    await expectOnlyKnown("random-stories", faults.list());
  });
});
