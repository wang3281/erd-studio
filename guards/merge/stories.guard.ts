import { describe, it } from "vitest";
import { expectAtLeast, expectOnlyKnown } from "../lib/known";
import { Faults, play, tellPairsOfChanges, tellSingleChanges } from "./story";

/**
 * Law: however the database changed and whatever the user drew in the meantime,
 * after a Smart Merge of its SQL the diagram shows the database and the drawing.
 * And the preview listed all of that.
 */
describe("the diagram follows the database", () => {
  const stories = {
    "single-changes": { tell: tellSingleChanges, atLeast: 400 },
    "pairs-of-changes": { tell: tellPairsOfChanges, atLeast: 1000 },
  };
  for (const [name, { tell, atLeast }] of Object.entries(stories)) {
    it(name, async () => {
      const faults = new Faults();
      let count = 0;
      for (const story of tell()) {
        const problems = play(story);
        if (problems !== null) count++;
        if (problems?.length) faults.add(story, problems);
      }
      expectAtLeast(atLeast, "stories", count);
      await expectOnlyKnown(name, faults.list());
    });
  }
});
