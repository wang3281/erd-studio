import { normalizeSingleLineText } from "../generator/ddl";
import type { Entity } from "./types";

/**
 * Names and comments of a project come from anywhere. In an answer they must not
 * look like a line of their own, or hold characters that a person cannot see.
 */
export function oneLine(text: string): string {
  return normalizeSingleLineText(text).replace(/\p{DI}/gu, "").trim();
}

const shown = (name: string) => oneLine(name).normalize("NFC");
const folded = (name: string) => name.normalize("NFC").toLowerCase();

/**
 * Looks up names that no item has exactly, as an answer or a person may have written them.
 * Gives all items that look alike, so that the caller can refuse a name that is not clear.
 */
function createLooseLookup<T extends { name: string }>(items: readonly T[], given: (item: T) => string = (item) => item.name) {
  const build = () => {
    const [byShown, byShownFolded, firstFolded] = [new Map<string, T[]>(), new Map<string, T[]>(), new Map<string, T[]>()];
    for (const item of items) {
      const key = shown(given(item));
      for (const [map, entry] of [[byShown, key], [byShownFolded, key.toLowerCase()]] as const) {
        const same = map.get(entry);
        if (same) same.push(item);
        else map.set(entry, [item]);
      }
      if (!firstFolded.has(folded(item.name))) firstFolded.set(folded(item.name), [item]);
    }
    return { byShown, byShownFolded, firstFolded };
  };
  let index: ReturnType<typeof build> | undefined;
  return (name: string): T[] => {
    index ??= build();
    const key = shown(name);
    return (key && index.byShown.get(key)) || index.firstFolded.get(folded(name)) || (key && index.byShownFolded.get(key.toLowerCase())) || [];
  };
}

/** The column with this name, or all that look like it. */
export function matchColumns<T extends { name: string }>(columns: readonly T[], name: string): T[] {
  const exact = columns.find((column) => column.name === name);
  return exact ? [exact] : createLooseLookup(columns)(name);
}

/**
 * Tables from different database schemas can have the same name. In a link and
 * for the MCP server the second `users` is `users~2`, counted in schema order,
 * or has a higher number if another table is really called `users~2`.
 */
export function createTableNaming(entities: readonly Entity[]) {
  const byName = new Map<string, Entity[]>();
  for (const entity of entities) {
    const same = byName.get(entity.name);
    if (same) same.push(entity);
    else byName.set(entity.name, [entity]);
  }

  const names = new Map<string, string>();
  const byGiven = new Map<string, Entity>();
  for (const [name, same] of byName) {
    // Keep unoccupied numbers stable for old links.
    let spare = same.length;
    same.forEach((entity, index) => {
      let given = index ? `${name}~${index + 1}` : name;
      if (index) {
        while (byName.has(given) || byGiven.has(given)) given = `${name}~${++spare}`;
      }
      names.set(entity.id, given);
      byGiven.set(given, entity);
    });
  }

  const nameOf = (id: string) => names.get(id);
  const matchLoosely = createLooseLookup(entities, (entity) => nameOf(entity.id)!);
  const matches = (name: string): Entity[] => {
    const exact = byName.get(name)?.[0] ?? byGiven.get(name);
    if (exact) return [exact];
    const numbered = /^(.+)~(\d{1,4})$/s.exec(name);
    const legacy = numbered && byName.get(numbered[1])?.[Number(numbered[2]) - 1];
    return legacy ? [legacy] : matchLoosely(name);
  };
  const find = (name: string) => {
    const found = matches(name);
    return found.length === 1 ? found[0] : undefined;
  };
  return { nameOf, find, matches };
}
