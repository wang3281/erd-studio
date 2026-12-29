import type { Entity } from "./types";

/**
 * Tables from different database schemas can have the same name. In a link and
 * for the MCP server the second `users` is `users~2`, counted in schema order.
 */
export function createTableNaming(entities: readonly Entity[]) {
  const byName = new Map<string, Entity[]>();
  for (const entity of entities) {
    const same = byName.get(entity.name);
    if (same) same.push(entity);
    else byName.set(entity.name, [entity]);
  }
  const normalize = (name: string) => name.normalize("NFC").toLowerCase();
  return {
    nameOf: (id: string): string | undefined => {
      const entity = entities.find((candidate) => candidate.id === id);
      const index = entity ? byName.get(entity.name)!.indexOf(entity) : 0;
      return entity && index > 0 ? `${entity.name}~${index + 1}` : entity?.name;
    },
    find: (name: string): Entity | undefined => {
      const exact = byName.get(name)?.[0];
      if (exact) return exact;
      const numbered = /^(.+)~(\d{1,4})$/.exec(name);
      return (numbered && byName.get(numbered[1])?.[Number(numbered[2]) - 1])
        ?? entities.find((candidate) => normalize(candidate.name) === normalize(name));
    },
  };
}
