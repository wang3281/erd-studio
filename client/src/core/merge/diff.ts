import { normalizeSingleLineText, quoteIdentifier } from "../generator/ddl";
import { getRelationFlow } from "../model/graph";
import { getPrimaryKeyColumns } from "../model/keys";
import type { Column, Entity, ERDSchema, Relation, WrittenName } from "../model/types";
import type {
  ColumnDiff,
  ColumnField,
  DiffOptions,
  EntityDiff,
  RelationDiff,
  SchemaDiff,
} from "./types";

export function normName(value: string): string {
  return value.normalize("NFC").trim().toLowerCase();
}

function normType(value: string): string {
  return value.trim().replace(/\s+/g, " ").toLowerCase();
}

const COLUMN_FIELDS: ColumnField[] = [
  "type",
  "nullable",
  "isPrimaryKey",
  "isForeignKey",
  "isUnique",
  "isAutoIncrement",
  "defaultValue",
  "comment",
];

/**
 * Whether an import says nothing new about a comment. The SQL export writes a
 * comment of several lines in one, so that text stands for the lines.
 */
export function isSameComment(current: string | undefined, incoming: string | undefined): boolean {
  const text = current ?? "";
  return incoming === undefined || text === incoming || normalizeSingleLineText(text) === incoming;
}

function colFieldEqual(a: Column, b: Column, field: ColumnField): boolean {
  switch (field) {
    case "type":
      return normType(a.type) === normType(b.type);
    case "nullable":
      return Boolean(a.nullable) === Boolean(b.nullable);
    case "isPrimaryKey":
      return Boolean(a.isPrimaryKey) === Boolean(b.isPrimaryKey);
    case "isForeignKey":
      return Boolean(a.isForeignKey) === Boolean(b.isForeignKey);
    case "isUnique":
      return Boolean(a.isUnique) === Boolean(b.isUnique);
    case "isAutoIncrement":
      return Boolean(a.isAutoIncrement) === Boolean(b.isAutoIncrement);
    case "defaultValue":
      return (a.defaultValue ?? "") === (b.defaultValue ?? "");
    case "comment":
      return isSameComment(a.comment, b.comment);
  }
}

/**
 * Finds the canvas column that each incoming column stands for. No canvas column
 * is used twice, or the merged table would hold two columns with one id.
 *
 * What an ALTER leaves behind still carries the id of its canvas column, so ids
 * go first. A column with such an id and another name was renamed: it keeps the
 * id and is listed as added, and its canvas column as removed. The others are
 * matched by name, the nth of a name with the nth free canvas column.
 */
function pairColumns(current: Column[], incoming: Column[]): Map<Column, Column> {
  const pairs = new Map<Column, Column>();
  const currentById = new Map(current.map((c) => [c.id, c]));
  const taken = new Set<Column>();
  for (const inc of incoming) {
    const cur = currentById.get(inc.id);
    if (!cur || taken.has(cur)) continue;
    taken.add(cur);
    if (normName(cur.name) === normName(inc.name)) pairs.set(inc, cur);
  }
  const freeByKey = new Map<string, Column[]>();
  for (const cur of current) {
    if (taken.has(cur)) continue;
    const key = normName(cur.name);
    const free = freeByKey.get(key);
    if (free) free.push(cur);
    else freeByKey.set(key, [cur]);
  }
  for (const inc of incoming) {
    if (currentById.has(inc.id)) continue;
    const cur = freeByKey.get(normName(inc.name))?.shift();
    if (cur) pairs.set(inc, cur);
  }
  return pairs;
}

/**
 * The incoming columns that have another place in the primary key than on the
 * canvas. Columns that only one side has in the key do not count.
 */
function findMovedKeyColumns(current: Column[], incoming: Column[], pairs: Map<Column, Column>): Set<Column> {
  const incomingKey = getPrimaryKeyColumns(incoming).filter((column) => pairs.get(column)?.isPrimaryKey);
  const shared = new Set(incomingKey.map((column) => pairs.get(column)));
  const currentKey = getPrimaryKeyColumns(current).filter((column) => shared.has(column));
  return new Set(incomingKey.filter((column, index) => pairs.get(column) !== currentKey[index]));
}

/**
 * Whether two names mean the same thing in a database. `Type` without quotes and
 * `"type"` do in PostgreSQL, and the export writes the first as the second.
 */
export function isSameName(a: WrittenName, b: WrittenName): boolean {
  return a.name === b.name || quoteIdentifier(a, "postgresql") === quoteIdentifier(b, "postgresql");
}

/** Lists the incoming columns in their order, then the canvas columns that are gone. */
export function diffColumns(current: Column[], incoming: Column[]): ColumnDiff[] {
  const pairs = pairColumns(current, incoming);
  const movedInKey = findMovedKeyColumns(current, incoming, pairs);
  const out: ColumnDiff[] = [];

  for (const inc of incoming) {
    const cur = pairs.get(inc);
    if (!cur) {
      out.push({ kind: "added", incoming: inc });
      continue;
    }
    const changed: ColumnField[] = [];
    for (const f of COLUMN_FIELDS) {
      if (!colFieldEqual(cur, inc, f) || (f === "isPrimaryKey" && movedInKey.has(inc))) changed.push(f);
    }
    // Name casing change is preserved via incoming but not flagged as a diff field.
    const nameDiffers = !isSameName(cur, inc);
    if (changed.length === 0 && !nameDiffers) {
      out.push({ kind: "unchanged", current: cur, incoming: inc });
    } else {
      out.push({
        kind: "modified",
        current: cur,
        incoming: inc,
        changedFields: changed,
      });
    }
  }

  const kept = new Set(pairs.values());
  for (const cur of current) {
    if (!kept.has(cur)) out.push({ kind: "removed", current: cur });
  }

  return out;
}

export function diffEntity(current: Entity | undefined, incoming: Entity | undefined): EntityDiff {
  if (current && !incoming) {
    return {
      kind: "removed",
      key: normName(current.name),
      displayName: current.name,
      currentEntity: current,
      columns: current.columns.map<ColumnDiff>((c) => ({ kind: "removed", current: c })),
    };
  }
  if (!current && incoming) {
    return {
      kind: "added",
      key: normName(incoming.name),
      displayName: incoming.name,
      incomingEntity: incoming,
      columns: incoming.columns.map<ColumnDiff>((c) => ({ kind: "added", incoming: c })),
    };
  }
  if (!current || !incoming) {
    throw new Error("diffEntity requires at least one schema entity.");
  }
  const cols = diffColumns(current.columns, incoming.columns);
  const entityFieldsChanged = isSameComment(current.comment, incoming.comment) ? [] : (["comment"] as const);
  const anyColumnChange = cols.some((c) => c.kind !== "unchanged");
  const isModified = !isSameName(current, incoming) || anyColumnChange || (entityFieldsChanged?.length ?? 0) > 0;
  const base = {
    key: normName(incoming.name),
    displayName: incoming.name,
    currentEntity: current,
    incomingEntity: incoming,
    columns: cols,
  };
  if (!isModified) {
    return { kind: "unchanged", ...base };
  }
  return {
    kind: "modified",
    ...base,
    changedFields: entityFieldsChanged.length > 0 ? [...entityFieldsChanged] : undefined,
  };
}

function columnRef(entityId: string, columnId: string): string {
  return `${entityId}|${columnId}`;
}

interface RelationLookup {
  resolveEntityKey: (entityId: string) => string | undefined;
  resolveColumnKey: (entityId: string, columnId: string) => string | undefined;
}

/** `columnNames` holds the names that columns have after the merge, by `columnRef`, where they differ. */
function makeLookup(schema: ERDSchema, columnNames?: ReadonlyMap<string, string>): RelationLookup {
  const eMap = new Map<string, Entity>();
  for (const e of schema.entities) eMap.set(e.id, e);
  const colMapByEntityId = new Map<string, Map<string, Column>>();
  return {
    resolveEntityKey: (id) => {
      const e = eMap.get(id);
      return e ? normName(e.name) : undefined;
    },
    resolveColumnKey: (entityId, columnId) => {
      const newName = columnNames?.get(columnRef(entityId, columnId));
      if (newName !== undefined) return normName(newName);
      const e = eMap.get(entityId);
      if (!e) return undefined;
      let colMap = colMapByEntityId.get(entityId);
      if (!colMap) {
        colMap = new Map<string, Column>();
        for (const x of e.columns) {
          if (!colMap.has(x.id)) colMap.set(x.id, x);
        }
        colMapByEntityId.set(entityId, colMap);
      }
      const c = colMap.get(columnId);
      return c ? normName(c.name) : undefined;
    },
  };
}

/** The ends as the preview shows them. */
function describeRelation(rel: Relation, lookup: RelationLookup): string {
  const end = (entityId: string, columnId: string) =>
    `${lookup.resolveEntityKey(entityId) ?? ""}.${lookup.resolveColumnKey(entityId, columnId) ?? ""}`;
  return `${end(rel.sourceEntityId, rel.sourceColumnId)}->${end(rel.targetEntityId, rel.targetColumnId)}|${rel.cardinality}`;
}

/** A canvas relation with the text that the preview shows for it. */
export interface NamedRelation {
  relation: Relation;
  key: string;
}

/**
 * Relations that were drawn or suggested in the app and that applyDiff drops,
 * because the merge removes a column they need. `diff.relations` holds only
 * relations that the DDL has or had, so the preview has to list these too.
 */
export function findLostRelations(current: ERDSchema, diff: SchemaDiff): NamedRelation[] {
  const goneColumns = new Set<string>();
  for (const d of diff.entities) {
    if (d.kind !== "modified") continue;
    // A renamed column is listed as removed and added, and keeps its id.
    const addedIds = new Set(d.columns.map(({ kind, incoming }) => (kind === "added" ? incoming?.id : undefined)));
    for (const { kind, current: column } of d.columns) {
      if (kind === "removed" && column && !addedIds.has(column.id)) goneColumns.add(columnRef(d.currentEntity.id, column.id));
    }
  }
  const lookup = makeLookup(current);
  return current.relations
    .filter((rel) => rel.source !== "ddl" && (goneColumns.has(columnRef(rel.sourceEntityId, rel.sourceColumnId)) ||
      goneColumns.has(columnRef(rel.targetEntityId, rel.targetColumnId))))
    .map((relation) => ({ relation, key: describeRelation(relation, lookup) }));
}

/** The relations that go when these tables are deleted. */
export function findRelationsOfTables(current: ERDSchema, entityIds: ReadonlySet<string>): NamedRelation[] {
  const lookup = makeLookup(current);
  return current.relations
    .filter((rel) => entityIds.has(rel.sourceEntityId) || entityIds.has(rel.targetEntityId))
    .map((relation) => ({ relation, key: describeRelation(relation, lookup) }));
}

/** A foreign key by the names of its ends. The child is the column that holds it. */
interface ForeignKeyEnds {
  childTable: string;
  childColumn: string;
  parentTable: string;
  parentColumn: string;
}

/** Null if an end has no name. */
function findForeignKeyEnds(rel: Relation, lookup: RelationLookup, schema: ERDSchema): ForeignKeyEnds | null {
  const flow = getRelationFlow(rel, schema);
  const childTable = lookup.resolveEntityKey(flow.childEntityId);
  const childColumn = lookup.resolveColumnKey(flow.childEntityId, flow.childColumnId);
  const parentTable = lookup.resolveEntityKey(flow.parentEntityId);
  const parentColumn = lookup.resolveColumnKey(flow.parentEntityId, flow.parentColumnId);
  if (!childTable || !childColumn || !parentTable || !parentColumn) return null;
  return { childTable, childColumn, parentTable, parentColumn };
}

/** The cardinality is not part of it. The DDL does not have one, so it can only come from the app. */
function toMatchKey({ childTable, childColumn, parentTable, parentColumn }: ForeignKeyEnds): string {
  return JSON.stringify([childTable, childColumn, parentTable, parentColumn]);
}

/**
 * Whether the import would hold this foreign key if the database still had it.
 * That needs a CREATE TABLE of the child. A key that the import has but that was
 * not understood can be this one.
 */
export function isForeignKeyStated(
  { childTable, childColumn, parentTable }: Pick<ForeignKeyEnds, "childTable" | "childColumn" | "parentTable">,
  { createdEntityKeys, unclearForeignKeys }: DiffOptions,
): boolean {
  if (!createdEntityKeys?.has(childTable)) return false;
  return !unclearForeignKeys?.get(childTable)?.some(({ columnKeys, parentKey }) => (
    !columnKeys || columnKeys.includes(childColumn) || parentKey === parentTable
  ));
}

/** Suggested by the app or an AI. A foreign key in the DDL confirms it. */
export function isSuggestion({ source }: Relation): boolean {
  return source === "ai" || source === "inferred";
}

function hasSameActions(a: Relation, b: Relation): boolean {
  return a.onDelete === b.onDelete && a.onUpdate === b.onUpdate;
}

const SOURCES_BY_WEIGHT: ReadonlyArray<Relation["source"]> = ["ddl", "manual", "ai", "inferred"];

/** Which of several relations between the same columns stands for the foreign key of the DDL. */
function findStandIn(candidates: Relation[], incoming: Relation): Relation | undefined {
  const sorted = SOURCES_BY_WEIGHT.flatMap((source) => candidates.filter((candidate) => candidate.source === source));
  return sorted.find((candidate) => hasSameActions(candidate, incoming)) ?? sorted[0];
}

interface IncomingResolution {
  sourceEntityKey?: string;
  sourceColumnKey?: string;
  targetEntityKey?: string;
  targetColumnKey?: string;
}

function resolveIncomingAgainstCurrent(
  rel: Relation,
  incomingLookup: RelationLookup,
  currentEntityNames: Set<string>,
  currentColumnNamesByEntity: Map<string, Set<string>>,
): { key: string | null; unmapped?: "source" | "target" | "both"; resolved: IncomingResolution } {
  const sE = incomingLookup.resolveEntityKey(rel.sourceEntityId);
  const sC = incomingLookup.resolveColumnKey(rel.sourceEntityId, rel.sourceColumnId);
  const tE = incomingLookup.resolveEntityKey(rel.targetEntityId);
  const tC = incomingLookup.resolveColumnKey(rel.targetEntityId, rel.targetColumnId);

  const resolved: IncomingResolution = {
    sourceEntityKey: sE,
    sourceColumnKey: sC,
    targetEntityKey: tE,
    targetColumnKey: tC,
  };
  if (!sE || !sC || !tE || !tC) {
    return { key: null, unmapped: "both", resolved };
  }
  // Endpoints are considered resolvable if they exist in EITHER schema (current canvas
  // OR incoming DDL). The merged-name sets passed in are the union of both.
  const sourceInMerged = currentEntityNames.has(sE) && (currentColumnNamesByEntity.get(sE)?.has(sC) ?? false);
  const targetInMerged = currentEntityNames.has(tE) && (currentColumnNamesByEntity.get(tE)?.has(tC) ?? false);

  const key = `${sE}.${sC}->${tE}.${tC}|${rel.cardinality}`;
  const unmappedSrc = !sourceInMerged;
  const unmappedTgt = !targetInMerged;
  let unmapped: "source" | "target" | "both" | undefined;
  if (unmappedSrc && unmappedTgt) unmapped = "both";
  else if (unmappedSrc) unmapped = "source";
  else if (unmappedTgt) unmapped = "target";
  return { key, unmapped, resolved };
}

function buildIncomingNameSets(schema: ERDSchema): {
  entityNames: Set<string>;
  columnNamesByEntity: Map<string, Set<string>>;
} {
  const entityNames = new Set<string>();
  const columnNamesByEntity = new Map<string, Set<string>>();
  for (const e of schema.entities) {
    const ek = normName(e.name);
    entityNames.add(ek);
    columnNamesByEntity.set(ek, new Set(e.columns.map((c) => normName(c.name))));
  }
  return { entityNames, columnNamesByEntity };
}

export function diffSchema(current: ERDSchema, incoming: ERDSchema, options: DiffOptions = {}): SchemaDiff {
  const mode = options.mode ?? "full";
  const warnings: string[] = [];

  // Entity diff (key by lowercase name).
  const incomingByKey = new Map<string, Entity>();
  for (const e of incoming.entities) {
    const k = normName(e.name);
    if (incomingByKey.has(k)) {
      warnings.push(`Duplicate table in DDL: "${e.name}" — only the first occurrence is used.`);
      continue;
    }
    incomingByKey.set(k, e);
  }
  const currentByKey = new Map<string, Entity>();
  // Tables are matched by name, so only the first of several canvas tables with
  // the same name takes part in the diff. The others are left exactly as they are.
  const shadowedEntityIds = new Set<string>();
  const countByKey = new Map<string, number>();
  for (const e of current.entities) {
    const k = normName(e.name);
    countByKey.set(k, (countByKey.get(k) ?? 0) + 1);
    if (!currentByKey.has(k)) currentByKey.set(k, e);
    else shadowedEntityIds.add(e.id);
  }

  let entityDiffs: EntityDiff[] = [];
  // Iterate incoming first for stable ordering.
  for (const [k, inc] of incomingByKey) {
    const cur = currentByKey.get(k);
    entityDiffs.push(diffEntity(cur, inc));
  }
  // Removed: in current but not in incoming. Partial imports intentionally do
  // not treat absent tables as deletion requests.
  if (mode === "full") {
    for (const [k, cur] of currentByKey) {
      if (!incomingByKey.has(k)) {
        entityDiffs.push(diffEntity(cur, undefined));
      }
    }
  } else if (options.touchedEntityKeys) {
    const touched = options.touchedEntityKeys;
    entityDiffs = entityDiffs.filter((d) => touched.has(d.key));
  }
  for (const d of entityDiffs) {
    const count = countByKey.get(d.key) ?? 0;
    if (d.kind === "modified" && count > 1) {
      warnings.push(`The canvas has ${count} tables named "${d.currentEntity.name}" — only the first one is updated.`);
    }
  }

  // A relation follows a column that the import renames.
  const renamedColumns = new Map<string, string>();
  const goneColumns = new Set<string>();
  for (const d of entityDiffs) {
    if (d.kind !== "modified") continue;
    const incomingById = new Map(d.incomingEntity.columns.map((c) => [c.id, c]));
    for (const c of d.columns) {
      if (c.kind !== "removed" || !c.current) continue;
      const ref = columnRef(d.currentEntity.id, c.current.id);
      const renamedTo = incomingById.get(c.current.id);
      if (renamedTo) renamedColumns.set(ref, renamedTo.name);
      else goneColumns.add(ref);
    }
  }
  const losesColumn = (rel: Relation) => goneColumns.has(columnRef(rel.sourceEntityId, rel.sourceColumnId)) ||
    goneColumns.has(columnRef(rel.targetEntityId, rel.targetColumnId));
  const currentLookup = makeLookup(current, renamedColumns);
  const incomingLookup = makeLookup(incoming);

  // Foreign keys are matched by the names at both ends. The ones from the DDL that
  // names cannot tell apart are followed by id instead: a table or column without a
  // name, or a table that shares its name. Relations made in the app stay as they
  // are, but one that the DDL also has must not be drawn a second time.
  const currentByMatchKey = new Map<string, Array<{ rel: Relation; ends: ForeignKeyEnds }>>();
  const followedById: Array<{ ends: ForeignKeyEnds | null; rel: Relation }> = [];
  for (const rel of current.relations) {
    const isFromDdl = rel.source === "ddl";
    const ends = findForeignKeyEnds(rel, currentLookup, current);
    if (!ends || shadowedEntityIds.has(rel.sourceEntityId) || shadowedEntityIds.has(rel.targetEntityId)) {
      if (isFromDdl) followedById.push({ ends, rel });
      continue;
    }
    // The first is no foreign key, and applyDiff drops the second.
    if (!isFromDdl && (rel.cardinality === "N:M" || losesColumn(rel))) continue;
    const matchKey = toMatchKey(ends);
    const sameKey = currentByMatchKey.get(matchKey);
    if (sameKey) sameKey.push({ rel, ends });
    else currentByMatchKey.set(matchKey, [{ rel, ends }]);
  }

  const merged = mergedNameSets(current, incoming);
  const incomingByMatchKey = new Map<string, { rel: Relation; ends: ForeignKeyEnds; key: string; unmapped?: "source" | "target" | "both" }>();
  for (const rel of incoming.relations) {
    if (rel.source !== "ddl") continue;
    const { key, unmapped } = resolveIncomingAgainstCurrent(
      rel,
      incomingLookup,
      merged.entityNames,
      merged.columnNamesByEntity,
    );
    const ends = findForeignKeyEnds(rel, incomingLookup, incoming);
    if (!key || !ends) {
      warnings.push(`DDL relation skipped: endpoints could not be resolved (${rendererForRel(rel)}).`);
      continue;
    }
    const matchKey = toMatchKey(ends);
    if (!incomingByMatchKey.has(matchKey)) incomingByMatchKey.set(matchKey, { rel, ends, key, unmapped });
  }

  const relationDiffs: RelationDiff[] = [];
  const keyCounts = new Map<string, number>();
  const addRelationDiff = (kind: RelationDiff["kind"], text: string, rest: Omit<RelationDiff, "kind" | "key">) => {
    const count = (keyCounts.get(`${kind} ${text}`) ?? 0) + 1;
    keyCounts.set(`${kind} ${text}`, count);
    relationDiffs.push({ kind, key: count === 1 ? text : `${text}|#${count}`, ...rest });
  };

  const followed = followedById.filter(({ ends, rel }) => {
    // An import that repeats this relation means this line, unless another one
    // already stands for it.
    const matchKey = ends && toMatchKey(ends);
    if (!ends || !matchKey || !incomingByMatchKey.has(matchKey) || currentByMatchKey.has(matchKey)) return true;
    currentByMatchKey.set(matchKey, [{ rel, ends }]);
    return false;
  });

  const matched = new Set<Relation>();
  const drawnByChild = new Map<string, ForeignKeyEnds[]>();
  for (const { rel, ends } of [...currentByMatchKey.values()].flat()) {
    if (rel.source !== "manual") continue;
    const child = JSON.stringify([ends.childTable, ends.childColumn]);
    const drawn = drawnByChild.get(child);
    if (drawn) drawn.push(ends);
    else drawnByChild.set(child, [ends]);
  }
  for (const [matchKey, { rel, ends, key, unmapped }] of incomingByMatchKey) {
    // A 1:1 relation that was made in the app does not say which end holds the key.
    const reversed = currentByMatchKey.get(toMatchKey({
      childTable: ends.parentTable, childColumn: ends.parentColumn, parentTable: ends.childTable, parentColumn: ends.childColumn,
    }))?.map((own) => own.rel).filter((own) => own.source !== "ddl" && own.cardinality === "1:1") ?? [];
    const candidates = [...(currentByMatchKey.get(matchKey) ?? []).map((own) => own.rel), ...reversed].filter((own) => !matched.has(own));
    const existing = findStandIn(candidates, rel);
    if (existing) {
      matched.add(existing);
      addRelationDiff(!isSuggestion(existing) && hasSameActions(existing, rel) ? "unchanged" : "modified", describeRelation(existing, currentLookup), {
        currentRelation: existing,
        incomingRelation: rel,
        ...(reversed.includes(existing) ? { isReversed: true } : {}),
      });
      continue;
    }
    addRelationDiff("added", key, { incomingRelation: rel, unmapped });
    for (const drawn of drawnByChild.get(JSON.stringify([ends.childTable, ends.childColumn])) ?? []) {
      warnings.push(`The DDL links ${ends.childTable}.${ends.childColumn} to ${ends.parentTable}.${ends.parentColumn}. The relation to ${drawn.parentTable}.${drawn.parentColumn} was drawn in the app and stays.`);
    }
  }

  const incomingColKeysByEntity = new Map<Entity, Set<string>>();
  for (const [matchKey, sameKey] of currentByMatchKey) {
    for (const { rel, ends } of sameKey) {
      if (rel.source !== "ddl" || matched.has(rel)) continue;
      let stays: boolean;
      if (incomingByMatchKey.has(matchKey)) stays = !losesColumn(rel); // a second one between the same columns
      else if (mode === "full") stays = false;
      else {
        // The export writes N:M as a comment, so an import that lacks it says nothing.
        stays = currentRelationStillValidForPartial(rel, currentLookup, incomingByKey, incomingColKeysByEntity) &&
          (rel.cardinality === "N:M" || !isForeignKeyStated(ends, options));
      }
      addRelationDiff(stays ? "unchanged" : "removed", describeRelation(rel, currentLookup), { currentRelation: rel });
    }
  }
  for (const { rel } of followed) {
    addRelationDiff(losesColumn(rel) ? "removed" : "unchanged", describeRelation(rel, currentLookup), { currentRelation: rel });
  }

  // An import that only alters tables never names all of them.
  const leftOut = mode === "partial" && options.createdEntityKeys?.size
    ? current.entities.filter((e) => !incomingByKey.has(normName(e.name)))
    : [];

  const stats = {
    entitiesAdded: entityDiffs.filter((d) => d.kind === "added").length,
    entitiesModified: entityDiffs.filter((d) => d.kind === "modified").length,
    entitiesRemoved: entityDiffs.filter((d) => d.kind === "removed").length,
    entitiesUnchanged: entityDiffs.filter((d) => d.kind === "unchanged").length,
    relationsAdded: relationDiffs.filter((d) => d.kind === "added").length,
    relationsModified: relationDiffs.filter((d) => d.kind === "modified").length,
    relationsRemoved: relationDiffs.filter((d) => d.kind === "removed").length,
    relationsUnchanged: relationDiffs.filter((d) => d.kind === "unchanged").length,
    relationsUnmapped: relationDiffs.filter((d) => d.kind === "added" && d.unmapped).length,
  };

  return { mode, entities: entityDiffs, leftOut, relations: relationDiffs, warnings, stats };
}

function currentRelationStillValidForPartial(
  rel: Relation,
  currentLookup: RelationLookup,
  incomingByKey: Map<string, Entity>,
  incomingColKeysByEntity: Map<Entity, Set<string>>,
): boolean {
  const sourceEntityKey = currentLookup.resolveEntityKey(rel.sourceEntityId);
  const sourceColumnKey = currentLookup.resolveColumnKey(rel.sourceEntityId, rel.sourceColumnId);
  const targetEntityKey = currentLookup.resolveEntityKey(rel.targetEntityId);
  const targetColumnKey = currentLookup.resolveColumnKey(rel.targetEntityId, rel.targetColumnId);
  if (!sourceEntityKey || !sourceColumnKey || !targetEntityKey || !targetColumnKey) return false;
  return (
    partialEndpointStillValid(sourceEntityKey, sourceColumnKey, incomingByKey, incomingColKeysByEntity) &&
    partialEndpointStillValid(targetEntityKey, targetColumnKey, incomingByKey, incomingColKeysByEntity)
  );
}

function partialEndpointStillValid(
  entityKey: string,
  columnKey: string,
  incomingByKey: Map<string, Entity>,
  incomingColKeysByEntity: Map<Entity, Set<string>>,
): boolean {
  const incomingEntity = incomingByKey.get(entityKey);
  if (!incomingEntity) return true;
  let colKeys = incomingColKeysByEntity.get(incomingEntity);
  if (!colKeys) {
    colKeys = new Set(incomingEntity.columns.map((column) => normName(column.name)));
    incomingColKeysByEntity.set(incomingEntity, colKeys);
  }
  return colKeys.has(columnKey);
}

function mergedNameSets(current: ERDSchema, incoming: ERDSchema): {
  entityNames: Set<string>;
  columnNamesByEntity: Map<string, Set<string>>;
} {
  const cur = buildIncomingNameSets(current);
  const inc = buildIncomingNameSets(incoming);
  const entityNames = new Set<string>([...cur.entityNames, ...inc.entityNames]);
  const columnNamesByEntity = new Map<string, Set<string>>();
  for (const k of entityNames) {
    const set = new Set<string>();
    cur.columnNamesByEntity.get(k)?.forEach((v) => set.add(v));
    inc.columnNamesByEntity.get(k)?.forEach((v) => set.add(v));
    columnNamesByEntity.set(k, set);
  }
  return { entityNames, columnNamesByEntity };
}

function rendererForRel(r: Relation): string {
  return `${r.sourceEntityId}.${r.sourceColumnId}->${r.targetEntityId}.${r.targetColumnId}`;
}

export function isAllUnchanged(diff: SchemaDiff): boolean {
  const s = diff.stats;
  return (
    s.entitiesAdded === 0 &&
    s.entitiesModified === 0 &&
    s.entitiesRemoved === 0 &&
    s.relationsAdded === 0 &&
    s.relationsModified === 0 &&
    s.relationsRemoved === 0
  );
}
