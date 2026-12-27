import type { Column, Entity, Relation } from "../model/types";

/** A table with only the columns that a new relation can be made of. */
export interface CandidateTable {
  entity: Entity;
  /** Primary and unique columns, which a relation can refer to. */
  keys: Column[];
  /** The keys, and the columns without a relation that can hold a value of some key. */
  columns: Column[];
  /** Ids of the columns that already refer to another table. */
  linked: ReadonlySet<string>;
}

/**
 * Types that share a family can hold the same key. A UUID is often kept in 16
 * bytes or in 32 to 38 characters. The first match counts.
 */
const TYPE_FAMILIES: ReadonlyArray<readonly [RegExp, readonly string[]]> = [
  [/^(?:bool|boolean|bit)\b|^tinyint\s*\(\s*1\s*\)/, ["boolean"]],
  [/^(?:tiny|small|medium|big)?(?:int|integer|serial)[248]?\b/, ["integer"]],
  [/^(?:number|numeric|decimal|dec)\b(?!\s*\([^)]*,\s*-?\s*[1-9])/, ["integer"]],
  [/^(?:number|numeric|decimal|dec|float[48]?|real|double|(?:small)?money|binary_(?:float|double))\b/, ["decimal"]],
  [/^(?:n?(?:var)?char2?|character(?:\s+varying)?)\s*\(\s*3[2-8]\b/, ["text", "uuid"]],
  [/^(?:n?(?:var)?char2?|character|national|bpchar|citext|n?text|tinytext|string)\b/, ["text"]],
  [/^(?:uuid|uniqueidentifier)\b/, ["uuid"]],
  [/^(?:(?:var)?binary|raw)\b/, ["binary", "uuid"]],
  [/^date\b/, ["date"]],
  [/^(?:timestamp|(?:small)?datetime)/, ["timestamp"]],
  [/^(?:time|timetz|interval|year)\b/, ["time"]],
  [/^(?:jsonb?|xml|xmltype|(?:medium|long)text|(?:tiny|medium|long)?blob|n?clob|bytea|image)\b/, ["document"]],
  [/^(?:enum|set)\b/, ["enum"]],
];

/** Undefined for a type that is not known here, such as a domain or an enum with a name of its own. */
export function typeFamilies(type: string): readonly string[] | undefined {
  const name = type.trim().toLowerCase();
  return TYPE_FAMILIES.find(([pattern]) => pattern.test(name))?.[1];
}

export function selectCandidates(entities: readonly Entity[], relations: readonly Relation[]): CandidateTable[] {
  const linkedByEntity = new Map<string, Set<string>>();
  for (const relation of relations) {
    // The table with the foreign key is the source, except in a 1:N relation.
    const [entityId, columnId] = relation.cardinality === "1:N"
      ? [relation.targetEntityId, relation.targetColumnId]
      : [relation.sourceEntityId, relation.sourceColumnId];
    const linked = linkedByEntity.get(entityId);
    if (linked) linked.add(columnId);
    else linkedByEntity.set(entityId, new Set([columnId]));
  }

  const isKey = (column: Column) => column.isPrimaryKey || Boolean(column.isUnique);
  const keyTypes = new Set(entities.flatMap(({ columns }) => columns.filter(isKey).map(({ type }) => type)));
  // A column of an unknown type is always kept. A key of an unknown type only keeps those: if it kept
  // every column, one enum in one key would bring the whole schema back into the text.
  const keyFamilies = new Set([...keyTypes].flatMap((type) => typeFamilies(type) ?? []));
  const fitsKey = new Map<string, boolean>();
  const canReferToKey = ({ type }: Column) => {
    let fits = fitsKey.get(type);
    if (fits === undefined) {
      fits = typeFamilies(type)?.some((family) => keyFamilies.has(family)) ?? true;
      fitsKey.set(type, fits);
    }
    return fits;
  };

  return entities.map((entity) => {
    const linked = linkedByEntity.get(entity.id) ?? new Set<string>();
    return {
      entity,
      keys: entity.columns.filter(isKey),
      columns: entity.columns.filter((column) => isKey(column) || (!linked.has(column.id) && canReferToKey(column))),
      linked,
    };
  });
}
