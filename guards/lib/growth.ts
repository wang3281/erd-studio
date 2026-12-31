import { expect } from "vitest";

const LEAST_MS = 20;
/** Steady work can look slower beside other programs, and quadratic work never looks steady. So it takes many tries to say that work is slow, and one to say that it is not. */
const TRIES = 9;
/** After so much time one try is as good as many, and quadratic work would take minutes. */
const ENOUGH_MS = 2000;

/** Between steady work, which is 1, and quadratic work, which is 2: 8 times as long for four times the input. */
const HALFWAY = 1.5;
/**
 * For work with a known quadratic part that costs next to nothing at the sizes that the app takes, but lies near the
 * halfway line, where the answer would change from run to run: 11 times as long for four times the input.
 */
export const NEARLY_QUADRATIC = 1.75;
/** Work that is still too short after so many runs is no work. */
const MOST_RUNS = 100_000;

/** What the comparison needs next: an input of a size, or the time that the work on an input takes. */
type Step<T> = { size: number } | { input: T };
type Steps<T, Result> = Generator<Step<T>, Result, T | number>;

function* make<T>(size: number): Steps<T, T> { return (yield { size }) as T; }
function* time<T>(input: T): Steps<T, number> { return (yield { input }) as number; }

/** CPU time of this process in milliseconds since `start`, which other programs on the machine do not add to. */
function cpuTimeSince(start: NodeJS.CpuUsage): number {
  const { user, system } = process.cpuUsage(start);
  return (user + system) / 1000;
}

/** The time for `large` as a multiple of the time for `small`, or nothing if both are too short to say. */
function* compareTimes<T>(small: T, large: T, limit: number, isAlwaysTimed: boolean): Steps<T, number | undefined> {
  let ratio = Infinity;
  let spent = 0;
  for (let i = 0; i < TRIES && ratio > limit && spent < ENOUGH_MS; i++) {
    const before = Math.min(yield* time(small), yield* time(small), yield* time(small));
    const after = yield* time(large);
    if (!isAlwaysTimed && after < LEAST_MS * 4) return undefined;
    ratio = Math.min(ratio, after / before);
    spent += after;
  }
  return ratio;
}

/** What is wrong with the growth, or nothing. `isAlwaysTimed` says that also short work has a time. */
function* findGrowth<T>(largest: number, smallest: number, isAlwaysTimed = false, power = HALFWAY): Steps<T, string | undefined> {
  let size = Math.max(1, Math.ceil(smallest));
  yield* time(yield* make<T>(size));
  while (size * 4 < largest && (yield* time(yield* make<T>(size))) < LEAST_MS) size *= 2;
  const steps = [[size, size * 4]];
  if (largest >= size * 8) steps.push([size * 4, Math.min(size * 16, Math.floor(largest))]);
  const slow: string[] = [];
  for (const [small, large] of steps) {
    const limit = (large / small) ** power;
    const ratio = yield* compareTimes(yield* make<T>(small), yield* make<T>(large), limit, isAlwaysTimed);
    if (ratio === undefined || ratio <= limit) return undefined;
    slow.push(`${large} takes ${ratio.toFixed(1)} times as long as ${small}`);
  }
  return slow.join(", and ");
}

/**
 * Law: four times the input takes about four times as long. Quadratic work
 * takes sixteen times as long, on every machine, so no limit in seconds is needed.
 *
 * `make(size)` builds the input, and `run` must not change it. The size doubles
 * until the time can be measured, or `largest` is reached, which is the largest
 * input that the app accepts. `smallest` is for work that is quadratic with a
 * small factor: next to steady work it only shows when the input is large.
 *
 * Steady work also slows down once, where the input outgrows the cache of the
 * processor. Quadratic work does so at every step, so the next step must agree
 * if the app accepts an input of that size.
 */
export function expectSteadyGrowth<T>(what: string, make: (size: number) => T, run: (input: T) => unknown, largest: number, smallest = largest / 256): void {
  const steps = findGrowth<T>(largest, smallest);
  let next = steps.next();
  while (!next.done) {
    const step = next.value;
    if ("size" in step) next = steps.next(make(step.size));
    else {
      const start = process.cpuUsage();
      const result = run(step.input);
      if (result instanceof Promise) throw new Error("The time of this work is not known when it returns. Use expectSteadyGrowthOfAsync.");
      next = steps.next(cpuTimeSince(start));
    }
  }
  if (next.value) expect.fail(`${what}: ${next.value}`);
}

/**
 * The same law for work that ends later. Nothing else may run in this process meanwhile, because its time would
 * count too. Work that is too short for the clock runs again and again, so there is always a comparison, also for
 * quadratic work that is short at every size that the app accepts. The first run on an input does not count, because the
 * app can remember something for the next one, and a small input would have more of those. `prepare` gets the input ready before each
 * run, and its time does not count. With `smallest` as a quarter of `largest` only the largest inputs are compared.
 * `power` moves the line, such as to `NEARLY_QUADRATIC`.
 */
export async function expectSteadyGrowthOfAsync<T>(
  what: string, make: (size: number) => T | Promise<T>, run: (input: T) => Promise<unknown>, largest: number, smallest = largest / 256, prepare?: (input: T) => unknown, power = HALFWAY,
): Promise<void> {
  const time = async (input: T): Promise<number> => {
    let spent = 0;
    await prepare?.(input);
    await run(input);
    for (let runs = 1; runs <= MOST_RUNS; runs++) {
      await prepare?.(input);
      const start = process.cpuUsage();
      await run(input);
      spent += cpuTimeSince(start);
      if (spent >= LEAST_MS) return spent / runs;
    }
    return expect.fail(`${what}: the time of ${MOST_RUNS} runs is too short to compare`);
  };
  const steps = findGrowth<T>(largest, smallest, true, power);
  let next = steps.next();
  while (!next.done) next = steps.next("size" in next.value ? await make(next.value.size) : await time(next.value.input));
  if (next.value) expect.fail(`${what}: ${next.value}`);
}
