import type { ERDSchema } from "../model/types";

type Lists = Pick<ERDSchema, "entities" | "relations">;

/** A project below this size is sent as a whole, because that takes hardly longer. */
const MIN_PROJECT_LENGTH = 64 * 1024;

/** `[start, count]` stands for items of the stored list. The other steps are new or changed items. */
function describeList<T extends object>(
  stored: readonly T[],
  list: readonly T[],
  describeItem: (item: T) => object,
): object[] {
  const positions = new Map(stored.map((item, index) => [item, index]));
  const steps: object[] = [];
  let range: [start: number, count: number] | null = null;
  for (const item of list) {
    const position = positions.get(item);
    if (position === undefined) {
      range = null;
      steps.push(describeItem(item));
    } else if (range && range[0] + range[1] === position) {
      range[1]++;
    } else {
      range = [position, 1];
      steps.push(range);
    }
  }
  return steps;
}

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * The body of a PATCH that turns the stored project into `schema`, or null if the
 * whole project should be sent. `schemaJson` is `schema` as JSON.
 *
 * The app never changes a table or relation in place, so one that is still the
 * same object has not changed. A table that kept its columns has its position in
 * the stored list in their place. The server refuses the change unless its result
 * has the same checksum as `schemaJson`.
 */
export function createProjectChange(stored: Lists, schema: ERDSchema, schemaJson: string): Promise<string | null> | null {
  // Browsers offer crypto.subtle only on HTTPS pages and on localhost.
  if (schemaJson.length < MIN_PROJECT_LENGTH || !globalThis.crypto?.subtle) return null;
  const columnPositions = new Map(stored.entities.map((entity, index) => [entity.columns, index]));
  const changeJson = JSON.stringify({
    ...schema,
    entities: describeList(stored.entities, schema.entities, (entity) => ({
      ...entity,
      columns: columnPositions.get(entity.columns) ?? entity.columns,
    })),
    relations: describeList(stored.relations, schema.relations, (relation) => relation),
  });
  if (changeJson.length > schemaJson.length / 2) return null;
  return sha256(schemaJson).then((checksum) => `{"change":${changeJson},"sha256":"${checksum}"}`, () => null);
}
