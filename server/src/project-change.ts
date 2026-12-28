type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function buildList(stored: unknown, steps: unknown): unknown[] | null {
  if (!Array.isArray(stored) || !Array.isArray(steps)) return null;
  const available = new Set(stored.keys());
  const list: unknown[] = [];
  for (const step of steps) {
    if (Array.isArray(step)) {
      const [start, count] = step;
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(count)) return null;
      for (let position = start; position < start + count; position++) {
        if (!available.delete(position)) return null;
        list.push(stored[position]);
      }
    } else if (!isObject(step)) {
      return null;
    } else if (typeof step.columns === "number") {
      if (!available.delete(step.columns)) return null;
      list.push({ ...step, columns: stored[step.columns]?.columns });
    } else {
      list.push(step);
    }
  }
  return list;
}

/**
 * The project that a change leads to, or null if the change does not fit the
 * stored project.
 *
 * `change` is the new project, but its two lists consist of steps. `[start, count]`
 * takes over items of the stored list, and an object is a new or changed item. A
 * table that kept its columns has the position of the stored table in their place.
 * Each stored item can be used once, so that a small request cannot ask for a
 * result that is larger than itself and the stored project together.
 */
export function applyProjectChange(storedJson: string, change: unknown): JsonObject | null {
  let stored: unknown;
  try {
    stored = JSON.parse(storedJson);
  } catch {
    return null;
  }
  if (!isObject(stored) || !isObject(change)) return null;
  const entities = buildList(stored.entities, change.entities);
  const relations = buildList(stored.relations ?? [], change.relations);
  return entities && relations && { ...change, entities, relations };
}
