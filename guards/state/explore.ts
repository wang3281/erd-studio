import type { createRandom } from "../lib/random";

/** Only there to end a test that hangs. The machine may be busy with other things. */
export const TIME_LIMIT = 900_000;

/** What is given around the steps, in words. The first of all settings is the usual one. */
type Setting = Record<string, string>;
interface Finding<S> { problem: string; setting: S; steps: string[] }

/** Whether all steps of `part` are in `steps`, in that order. */
function contains(steps: string[], part: string[]): boolean {
  let next = 0;
  for (const step of steps) if (step === part[next]) next++;
  return next === part.length;
}

/**
 * Walks through random sequences of steps. For each problem it looks for the
 * shortest sequence that still shows it, so that the list of known faults reads
 * like instructions and does not change with the numbers.
 */
export async function explore<S extends Setting>(options: {
  random: ReturnType<typeof createRandom>;
  count: number;
  length: number;
  settings: S[];
  /** How often each step comes up. */
  steps: Record<string, number>;
  /** What can go wrong within a step, which is then written as `step, but trouble`. Null if nothing does this time. */
  pickTrouble?: (step: string) => string | null;
  /** Takes the steps from the start and returns what was wrong on the way. */
  run: (setting: S, steps: string[]) => Promise<Iterable<string>>;
}): Promise<string[]> {
  const { random, count, length, settings, pickTrouble, run } = options;
  const [usual] = settings;
  const names = Object.entries(options.steps).flatMap(([name, times]) => Array.from({ length: times }, () => name));
  /** Each walk only uses some of the steps. That way it gets deeper than with all of them, and other walks use the others. */
  const pickNames = (): string[] => {
    const some = new Set(Object.keys(options.steps).filter(() => random.next() < 0.5));
    return some.size > 0 ? names.filter((name) => some.has(name)) : names;
  };
  const pickStep = (from: string[]): string => {
    const name = random.pick(from);
    const trouble = pickTrouble?.(name);
    return trouble ? `${name}, but ${trouble}` : name;
  };
  /** The setting itself, and those with less that is special. */
  const simplify = (setting: S): S[] => settings.filter((other) => Object.keys(other).every((key) => other[key] === setting[key] || other[key] === usual[key]));
  const show = async (problem: string, setting: S, steps: string[]) => [...await run(setting, steps)].includes(problem);

  let findings: Finding<S>[] = [];
  const isKnown = ({ problem, setting, steps }: Finding<S>) => findings.some((known) =>
    known.problem === problem && contains(steps, known.steps) && simplify(setting).includes(known.setting));

  for (let i = 0; i < count; i++) {
    const setting = settings[i % settings.length];
    const some = pickNames();
    const walk = Array.from({ length }, () => pickStep(some));
    for (const problem of await run(setting, walk)) {
      if (isKnown({ problem, setting, steps: walk })) continue;
      let steps = walk;
      for (let index = steps.length - 1; index >= 0; index--) {
        const shorter = steps.filter((_, place) => place !== index);
        if (await show(problem, setting, shorter)) steps = shorter;
      }
      for (const [index, step] of steps.entries()) {
        const easier = steps.with(index, step.split(", but ")[0]);
        if (easier[index] !== step && await show(problem, setting, easier)) steps = easier;
      }
      let simplest = setting;
      for (const other of simplify(setting).reverse()) if (await show(problem, other, steps)) simplest = other;
      const finding = { problem, setting: simplest, steps };
      if (isKnown(finding)) continue;
      // What was found before by a detour is said better now.
      findings = findings.filter((known) => !(known.problem === problem && contains(known.steps, steps) && simplify(known.setting).includes(simplest)));
      findings.push(finding);
    }
  }

  const sayAll = (steps: string[]) => steps.join(" > ");
  // Of what only happens in an unusual setting, one example each is enough.
  const isExample = ({ problem, setting, steps }: Finding<S>) => setting === usual || !findings.some((other) =>
    other.problem === problem && other.setting === setting && sayAll(other.steps).length < sayAll(steps).length);
  const describe = ({ problem, setting, steps }: Finding<S>) => {
    const unusual = Object.keys(setting).filter((key) => setting[key] !== usual[key]).map((key) => setting[key]);
    return `${problem}\n    ${sayAll([...(unusual.length > 0 ? [`(${unusual.join(", ")})`] : []), ...steps])}`;
  };
  return findings.filter(isExample).map(describe).sort();
}
