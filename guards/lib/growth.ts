import { expect } from "vitest";

const LEAST_MS = 20;
const TRIES = 3;
/** After so much time one try is as good as three, and quadratic work would take minutes. */
const ENOUGH_MS = 2000;

/** CPU time of this process in milliseconds, which other programs on the machine do not add to. */
function cpuTime(run: () => unknown): number {
  const start = process.cpuUsage();
  run();
  const { user, system } = process.cpuUsage(start);
  return (user + system) / 1000;
}

/** The time for `large` as a multiple of the time for `small`, or nothing if both are too short to say. */
function compareTimes<T>(small: T, large: T, run: (input: T) => unknown, limit: number): number | undefined {
  let ratio = Infinity;
  let spent = 0;
  for (let i = 0; i < TRIES && ratio > limit && spent < ENOUGH_MS; i++) {
    const before = Math.min(...Array.from({ length: 3 }, () => cpuTime(() => run(small))));
    const after = cpuTime(() => run(large));
    if (after < LEAST_MS * 4) return undefined;
    ratio = Math.min(ratio, after / before);
    spent += after;
  }
  return ratio;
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
  let size = Math.max(1, Math.ceil(smallest));
  run(make(size));
  while (size * 4 < largest && cpuTime(() => run(make(size))) < LEAST_MS) size *= 2;
  const steps = [[size, size * 4]];
  if (largest >= size * 8) steps.push([size * 4, Math.min(size * 16, Math.floor(largest))]);
  const slow: string[] = [];
  for (const [small, large] of steps) {
    // Halfway between steady and quadratic: 8 for four times the input.
    const limit = (large / small) ** 1.5;
    const ratio = compareTimes(make(small), make(large), run, limit);
    if (ratio === undefined || ratio < limit) return;
    slow.push(`${large} takes ${ratio.toFixed(1)} times as long as ${small}`);
  }
  expect.fail(`${what}: ${slow.join(", and ")}`);
}
