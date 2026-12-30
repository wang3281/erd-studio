import { expect } from "vitest";

const LEAST_MS = 20;
const TRIES = 3;

/** CPU time of this process in milliseconds, which other programs on the machine do not add to. */
function cpuTime(run: () => unknown): number {
  const start = process.cpuUsage();
  run();
  const { user, system } = process.cpuUsage(start);
  return (user + system) / 1000;
}

/**
 * Law: four times the input takes about four times as long. Quadratic work
 * takes sixteen times as long, on every machine, so no limit in seconds is needed.
 *
 * `make(size)` builds the input, and `run` must not change it. The size doubles
 * until the time can be measured, or `largest` is reached, which is the largest
 * input that the app accepts. `smallest` is for work that is quadratic with a
 * small factor: next to steady work it only shows when the input is large.
 */
export function expectSteadyGrowth<T>(what: string, make: (size: number) => T, run: (input: T) => unknown, largest: number, smallest = largest / 256): void {
  let size = Math.max(1, Math.ceil(smallest));
  run(make(size));
  while (size * 4 < largest && cpuTime(() => run(make(size))) < LEAST_MS) size *= 2;
  const inputs = [make(size), make(size * 4)] as const;
  let ratio = Infinity;
  for (let i = 0; i < TRIES && ratio > 8; i++) {
    const small = Math.min(...Array.from({ length: 3 }, () => cpuTime(() => run(inputs[0]))));
    const large = cpuTime(() => run(inputs[1]));
    if (large < LEAST_MS * 4) return;
    ratio = Math.min(ratio, large / small);
  }
  expect(ratio, `${what}: ${size * 4} takes ${ratio.toFixed(1)} times as long as ${size}`).toBeLessThan(8);
}
