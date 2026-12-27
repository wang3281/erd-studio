import { quoteIdentifier } from "../generator/ddl";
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
      return b.comment === undefined || (a.comment ?? "") === b.comment;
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

function entityCommentChanged(a: Entity, b: Entity): boolean {
  return b.comment !== undefined && (a.comment ?? "") !== b.comment;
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
  const entityFieldsChanged = entityCommentChanged(current, incoming) ? (["comment"] as const) : [];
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

/** For relations that have no key of their own to be listed under. */
function describeRelation(rel: Relation, lookup: RelationLookup): string {
  const end = (entityId: string, columnId: string) =>
    `${lookup.resolveEntityKey(entityId) ?? ""}.${lookup.resolveColumnKey(entityId, columnId) ?? ""}`;
  return `${end(rel.sourceEntityId, rel.sourceColumnId)}->${end(rel.targetEntityId, rel.targetColumnId)}|${rel.cardinality}`;
}

/**
 * Relations that were drawn or suggested in the app and that applyDiff drops,
 * because the merge removes a column or table they need. `diff.relations` holds
 * only relations from the DDL, so the preview has to list these too.
 */
export function findLostRelations(
  current: ERDSchema,
  diff: SchemaDiff,
  removeEntityIds: readonly string[] = [],
): { relation: Relation; key: string }[] {
  const hardDeleted = new Set(removeEntityIds);
  const goneEntityIds = new Set<string>();
  const goneColumns = new Set<string>();
  for (const d of diff.entities) {
    if (d.kind === "removed" && hardDeleted.has(d.currentEntity.id)) {
      goneEntityIds.add(d.currentEntity.id);
    } else if (d.kind === "modified") {
      // A renamed column is listed as removed and added, and keeps its id.
      const addedIds = new Set(d.columns.map(({ kind, incoming }) => (kind === "added" ? incoming?.id : undefined)));
      for (const { kind, current: column } of d.columns) {
        if (kind === "removed" && column && !addedIds.has(column.id)) goneColumns.add(columnRef(d.currentEntity.id, column.id));
      }
    }
  }
  const isGone = (entityId: string, columnId: string) =>
    goneEntityIds.has(entityId) || goneColumns.has(columnRef(entityId, columnId));

  const lookup = makeLookup(current);
  return current.relations
    .filter((rel) => rel.source !== "ddl" &&
      (isGone(rel.sourceEntityId, rel.sourceColumnId) || isGone(rel.targetEntityId, rel.targetColumnId)))
    .map((relation) => ({ relation, key: describeRelation(relation, lookup) }));
}

export function relationKey(rel: Relation, lookup: RelationLookup): string | null {
  const sE = lookup.resolveEntityKey(rel.sourceEntityId);
  const sC = lookup.resolveColumnKey(rel.sourceEntityId, rel.sourceColumnId);
  const tE = lookup.resolveEntityKey(rel.targetEntityId);
  const tC = lookup.resolveColumnKey(rel.targetEntityId, rel.targetColumnId);
  if (!sE || !sC || !tE || !tC) return null;
  return `${sE}.${sC}->${tE}.${tC}|${rel.cardinality}`;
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
): { mapped: boolean; key: string | null; unmapped?: "source" | "target" | "both"; resolved: IncomingResolution } {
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
    return { mapped: false, key: null, unmapped: "both", resolved };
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
  return { mapped: true, key, unmapped, resolved };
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

  // Relations: only ddl-source ones participate in diff. non-ddl are carried through at apply.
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
  const currentLookup = makeLookup(current, renamedColumns);
  const incomingLookup = makeLookup(incoming);

  const currentDdl = current.relations.filter((r) => r.source === "ddl");
  const incomingDdl = incoming.relations.filter((r) => r.source === "ddl");

  // Relations are matched by the names at both ends. The ones that names cannot
  // tell apart are followed by id instead: a table or column without a name, a
  // table that shares its name, or a second relation between the same columns.
  const currentByRelKey = new Map<string, Relation>();
  const followedById: Array<{ key: string | null; rel: Relation }> = [];
  for (const r of currentDdl) {
    const key = relationKey(r, currentLookup);
    const isShadowed = shadowedEntityIds.has(r.sourceEntityId) || shadowedEntityIds.has(r.targetEntityId);
    if (key === null || isShadowed || currentByRelKey.has(key)) followedById.push({ key, rel: r });
    else currentByRelKey.set(key, r);
  }

  const merged = mergedNameSets(current, incoming);
  const incomingByRelKey = new Map<string, { rel: Relation; unmapped?: "source" | "target" | "both" }>();
  for (const r of incomingDdl) {
    const res = resolveIncomingAgainstCurrent(
      r,
      incomingLookup,
      merged.entityNames,
      merged.columnNamesByEntity,
    );
    if (!res.key) {
      warnings.push(`DDL relation skipped: endpoints could not be resolved (${rendererForRel(r)}).`);
      continue;
    }
    if (!incomingByRelKey.has(res.key)) {
      incomingByRelKey.set(res.key, { rel: r, unmapped: res.unmapped });
    }
  }

  const relationDiffs: RelationDiff[] = [];
  const followedDiffs: RelationDiff[] = [];
  for (const [index, { key, rel }] of followedById.entries()) {
    // An import that repeats this relation means this line, unless another one
    // already stands for it.
    if (key !== null && incomingByRelKey.has(key) && !currentByRelKey.has(key)) {
      currentByRelKey.set(key, rel);
      continue;
    }
    const isGone = goneColumns.has(columnRef(rel.sourceEntityId, rel.sourceColumnId)) ||
      goneColumns.has(columnRef(rel.targetEntityId, rel.targetColumnId));
    followedDiffs.push({
      kind: isGone ? "removed" : "unchanged",
      key: `${key ?? describeRelation(rel, currentLookup)}|#${index + 2}`,
      currentRelation: rel,
    });
  }
  for (const [k, payload] of incomingByRelKey) {
    const existing = currentByRelKey.get(k);
    if (existing) {
      const hasSameActions = existing.onDelete === payload.rel.onDelete && existing.onUpdate === payload.rel.onUpdate;
      relationDiffs.push({
        kind: hasSameActions ? "unchanged" : "modified",
        key: k,
        currentRelation: existing,
        incomingRelation: payload.rel,
      });
    } else {
      relationDiffs.push({
        kind: "added",
        key: k,
        incomingRelation: payload.rel,
        unmapped: payload.unmapped,
      });
    }
  }
  const incomingColKeysByEntity = new Map<Entity, Set<string>>();
  for (const [k, rel] of currentByRelKey) {
    if (!incomingByRelKey.has(k)) {
      if (
        mode === "partial" &&
        currentRelationStillValidForPartial(rel, currentLookup, incomingByKey, incomingColKeysByEntity)
      ) {
        relationDiffs.push({ kind: "unchanged", key: k, currentRelation: rel });
      } else {
        relationDiffs.push({ kind: "removed", key: k, currentRelation: rel });
      }
    }
  }
  relationDiffs.push(...followedDiffs);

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

  return { mode, entities: entityDiffs, relations: relationDiffs, warnings, stats };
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
