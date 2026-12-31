/** What a field can hold instead of what it should, in anything that was written as JSON. */
export const ODD_VALUES = [undefined, null, "", "x", 0, -1, 2, 1.5, 1e308, -1e308, 5e-324, true, [], [null], {}, { a: 1 }];

export interface Damage { path: string; value: unknown; damaged: unknown }

/** Copies of `whole`, each with one odd value in one place. Of a list, only the first item is changed. */
export function* damage(whole: unknown, change: (part: unknown) => unknown = (part) => part, path = ""): Generator<Damage> {
  if (typeof whole !== "object" || whole === null) return;
  const keys = Array.isArray(whole) ? Object.keys(whole).slice(0, 1) : Object.keys(whole);
  for (const key of keys) {
    const part = (whole as Record<string, unknown>)[key];
    const put = (value: unknown) => change(Array.isArray(whole) ? whole.with(Number(key), value) : { ...whole, [key]: value });
    const place = Array.isArray(whole) ? `${path}[]` : path ? `${path}.${key}` : key;
    for (const value of ODD_VALUES) yield { path: place, value, damaged: put(value) };
    yield* damage(part, put, place);
  }
}

export const describeValue = (value: unknown): string => value === undefined ? "is missing" : `is ${JSON.stringify(value)}`;
