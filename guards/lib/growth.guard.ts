import { describe, expect, it } from "vitest";
import { expectSteadyGrowth, expectSteadyGrowthOfAsync } from "./growth";

const STEP = 2_000;
/** Keeps the processor busy for `steps` equal steps. */
function work(steps: number): number {
  let sum = 0;
  for (let i = 0; i < steps * STEP; i++) sum = (sum * 31 + i) | 0;
  return sum;
}
const later = () => new Promise(setImmediate);

/** Law: the check of the growth finds quadratic work wherever it stands, and lets steady work pass. */
describe("The check of the growth", () => {
  const same = (size: number) => size;

  it("finds quadratic work that ends at once", () => {
    expectSteadyGrowth("steady", same, (size) => work(size * 30), 2_000);
    expect(() => expectSteadyGrowth("quadratic", same, (size) => work(size * size / 10), 2_000)).toThrow(/quadratic: .* times as long as/);
  });

  it("finds quadratic work that ends later, before and after a pause", async () => {
    await expectSteadyGrowthOfAsync("steady", same, async (size) => { await later(); work(size * 30); }, 800);
    for (const [before, after] of [[1, 0], [0, 1]]) {
      const run = async (size: number) => { work(before * size * size / 10); await later(); work(after * size * size / 10); };
      await expect(expectSteadyGrowthOfAsync("quadratic", same, run, 800)).rejects.toThrow(/quadratic: .* times as long as/);
    }
  });

  it("finds quadratic work that is short at every size, and leaves out what comes before a run", async () => {
    const brief = (steps: number) => { let sum = 0; for (let i = 0; i < steps; i++) sum = (sum * 31 + i) | 0; return sum; };
    let ran = 0;
    // The largest one takes far less than the clock needs.
    await expectSteadyGrowthOfAsync("steady", same, async (size) => { ran++; brief(size * 200); }, 400, 100, (size) => { work(size * size / 200); });
    expect(ran).toBeGreaterThan(100);
    await expect(expectSteadyGrowthOfAsync("quadratic", same, async (size) => { brief(size * size / 2); }, 800, 200)).rejects.toThrow(/quadratic: 800 takes .* times as long as 200/);
  });

  it("does not take what only the first run on an input has to do for growth", async () => {
    let last = 0;
    await expectSteadyGrowthOfAsync("steady", same, async (size) => {
      if (last !== size) work(size * 60);
      last = size;
      work(size / 50);
    }, 2_000, 500);
  });

  it("does not take work that ends later for work that has ended", () => {
    expect(() => expectSteadyGrowth("later", same, async (size) => { await later(); work(size * size); }, 2_000)).toThrow(/expectSteadyGrowthOfAsync/);
  });
});
