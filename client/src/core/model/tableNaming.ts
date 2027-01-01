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

/** After exact lookup, keep all lookalikes so the caller can refuse an ambiguous name. */
export function matchShownName<T extends { name: string }>(
  items: readonly T[], name: string, given: (item: T) => string = (item) => item.name,
): T[] {
  const wanted = shown(name);
  if (wanted) {
    const matches = items.filter((item) => shown(given(item)) === wanted);
    if (matches.length) return matches;
  }
  const lower = folded(name);
  const first = items.find((item) => folded(item.name) === lower);
  if (first) return [first];
  const lowerShown = wanted.toLowerCase();
  return wanted ? items.filter((item) => shown(given(item)).toLowerCase() === lowerShown) : [];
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
  const matches = (name: string): Entity[] => {
    const exact = byName.get(name)?.[0] ?? byGiven.get(name);
    if (exact) return [exact];
    const numbered = /^(.+)~(\d{1,4})$/s.exec(name);
    const legacy = numbered && byName.get(numbered[1])?.[Number(numbered[2]) - 1];
    return legacy ? [legacy] : matchShownName(entities, name, (entity) => nameOf(entity.id)!);
  };
  const find = (name: string) => {
    const found = matches(name);
    return found.length === 1 ? found[0] : undefined;
  };
  return { nameOf, find, matches };
}
