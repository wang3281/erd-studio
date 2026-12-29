import { memo, useMemo, useState } from "react";
import type { Entity, ERDSchema, Relation } from "../core/model/types";
import type { ColumnDiff, EntityDiff, NamedRelation, RelationDiff, SchemaDiff } from "../core/merge";
import { applyDiff, findLostRelations, findRelationsOfTables, isAllUnchanged, isSuggestion } from "../core/merge";
import { ModalFrame } from "./ModalFrame";
import { RowList } from "./RowList";
import { toggleId } from "./diffPreviewState";

// What App.css makes of a row with one line of text.
const TABLE_ROW_HEIGHT = 52;
const RELATION_ROW_HEIGHT = 37;

interface DiffPreviewModalProps {
  current: ERDSchema;
  incoming: ERDSchema;
  diff: SchemaDiff;
  /** Whether the import dialog lists parts of the DDL that were skipped. diff.warnings are not part of it. */
  hasSkippedParts: boolean;
  onCancel: () => void;
  onBack: () => void;
  onApply: (mergedSchema: ERDSchema) => void;
}

export function DiffPreviewModal({
  current,
  incoming,
  diff,
  hasSkippedParts,
  onCancel,
  onBack,
  onApply,
}: DiffPreviewModalProps) {
  /** Tables that the DDL leaves out and that the user wants gone. */
  const [deletedIds, setDeletedIds] = useState<ReadonlySet<string>>(new Set());

  const lostRelations = useMemo(() => findLostRelations(current, diff), [current, diff]);
  const deletedRelations = useMemo(() => {
    const alreadyGone = new Set([
      ...lostRelations.map(({ relation }) => relation),
      ...diff.relations.filter(({ kind }) => kind === "removed").map(({ currentRelation }) => currentRelation),
    ]);
    return findRelationsOfTables(current, deletedIds).filter(({ relation }) => !alreadyGone.has(relation));
  }, [current, diff, lostRelations, deletedIds]);

  const relationCounts = useMemo(() => countRelations(current.relations), [current.relations]);

  const hasNoChanges = isAllUnchanged(diff);
  const exceptions = [
    ...(lostRelations.length > 0 ? ["the relations listed first"] : []),
    ...(deletedRelations.length > 0 ? ["the relations of the deleted tables"] : []),
  ].join(" and ");
  const removedForeignKeys = diff.stats.relationsRemoved +
    deletedRelations.filter(({ relation }) => relation.source === "ddl").length;

  const handleApply = () => {
    const result = applyDiff(current, incoming, diff, { removeEntityIds: [...deletedIds] });
    onApply(result.schema);
  };

  return (
    <ModalFrame
      ariaLabelledBy="diff-preview-title"
      ariaDescribedBy="diff-preview-summary"
      onClose={onCancel}
    >
      {/* Without this, "Delete all" gets the focus if the DDL changes no table. */}
      <h2 id="diff-preview-title" tabIndex={-1} data-initial-focus>Smart Merge — Diff Preview</h2>
      <p id="diff-preview-summary" className="dialog-message">
        {!hasNoChanges && (
          <>
            Review what will change before applying. Existing layout, colors, comments and manual
            relations will be preserved{exceptions && `, except for ${exceptions}`}.
          </>
        )}
        {hasNoChanges && describeNoChanges(hasSkippedParts, diff.warnings.length > 0)}
      </p>

      <ul className="diff-stats">
        <li>
          <strong>{diff.stats.entitiesAdded}</strong> added
        </li>
        <li>
          <strong>{diff.stats.entitiesModified}</strong> modified
        </li>
        <li>
          <strong>{deletedIds.size}</strong> removed
        </li>
        {diff.leftOut.length > deletedIds.size && (
          <li>
            <strong>{diff.leftOut.length - deletedIds.size}</strong> not in this DDL, kept
          </li>
        )}
        <li>
          +{diff.stats.relationsAdded} / ~{diff.stats.relationsModified} / −{removedForeignKeys} FK
        </li>
      </ul>

      <div className="diff-sections">
        <ChangeSections diff={diff} lostRelations={lostRelations} />
        {diff.leftOut.length > 0 && (
          <LeftOutSection
            tables={diff.leftOut}
            deletedIds={deletedIds}
            deletedRelations={deletedRelations}
            relationCounts={relationCounts}
            onChange={setDeletedIds}
          />
        )}
      </div>

      <div className="modal-footer">
        <button type="button" onClick={onBack}>Back</button>
        <div className="modal-spacer" />
        <button type="button" onClick={onCancel}>Cancel</button>
        <button
          type="button"
          className="btn-primary"
          onClick={handleApply}
          disabled={hasNoChanges && deletedIds.size === 0}
        >
          Apply Smart Merge
        </button>
      </div>
    </ModalFrame>
  );
}

/** What the DDL changes. Apart, so that choosing a table to delete does not draw these rows again. */
const ChangeSections = memo(function ChangeSections({ diff, lostRelations }: { diff: SchemaDiff; lostRelations: NamedRelation[] }) {
  const added = diff.entities.filter((e) => e.kind === "added");
  const modified = diff.entities.filter((e) => e.kind === "modified");
  const relAdded = diff.relations.filter((r) => r.kind === "added");
  const relRemoved = diff.relations.filter((r) => r.kind === "removed");
  const relModified = diff.relations.filter((r) => r.kind === "modified");

  return (
    <>
      {lostRelations.length > 0 && (
        <DiffSection title={`Manual or suggested relations that will be removed (${lostRelations.length})`} variant="removed">
          <p className="dialog-message">
            The merge removes a column that these relations need. To keep them, go back and leave
            it in the DDL.
          </p>
          <RemovedRelationRows relations={lostRelations} />
        </DiffSection>
      )}

      {added.length > 0 && (
        <DiffSection title={`Added (${added.length})`} variant="added">
          <RowList items={added} rowHeight={TABLE_ROW_HEIGHT} asideWidth={33} text={(e) => e.displayName}>
            {(e) => <EntityRow key={e.key} entity={e} />}
          </RowList>
        </DiffSection>
      )}

      {modified.length > 0 && (
        <DiffSection title={`Modified (${modified.length})`} variant="modified">
          <RowList items={modified} rowHeight={TABLE_ROW_HEIGHT} asideWidth={29} text={(e) => e.displayName}>
            {(e) => <EntityRow key={e.key} entity={e} />}
          </RowList>
        </DiffSection>
      )}

      {(relAdded.length > 0 || relModified.length > 0 || relRemoved.length > 0) && (
        <DiffSection title={`Relations (+${relAdded.length} / ~${relModified.length} / −${relRemoved.length})`} variant="neutral">
          <RowList items={relAdded} rowHeight={RELATION_ROW_HEIGHT} text={(r) => `+ ${formatRelKey(r.key)}`}>
            {(r) => (
              <div key={`add-${r.key}`} className="diff-row diff-row-added">
                <span className="diff-row-name">+ {formatRelKey(r.key)}</span>
              </div>
            )}
          </RowList>
          {/* Not a RowList: whether the actions need a line of their own is not known before the row is drawn. */}
          {relModified.map((r) => (
            <div key={`mod-${r.key}`} className="diff-row diff-row-modified">
              <span className="diff-row-name">~ {formatRelKey(r.key)}</span>
              <span className="diff-row-meta">{formatRelationChange(r)}</span>
            </div>
          ))}
          <RowList items={relRemoved} rowHeight={RELATION_ROW_HEIGHT} text={(r) => `− ${formatRelKey(r.key)}`}>
            {(r) => (
              <div key={`rm-${r.key}`} className="diff-row diff-row-removed">
                <span className="diff-row-name">− {formatRelKey(r.key)}</span>
              </div>
            )}
          </RowList>
        </DiffSection>
      )}

      {diff.warnings.length > 0 && (
        <DiffSection title="Warnings" variant="warn">
          {diff.warnings.map((w, i) => (
            <p key={i} className="warning">{w}</p>
          ))}
        </DiffSection>
      )}
    </>
  );
});

function RemovedRelationRows({ relations }: { relations: NamedRelation[] }) {
  return (
    <RowList items={relations} rowHeight={RELATION_ROW_HEIGHT} text={({ key }) => `− ${formatRelKey(key)}`}>
      {({ relation, key }) => (
        <div key={relation.id} className="diff-row diff-row-removed">
          <span className="diff-row-name">− {formatRelKey(key)}</span>
        </div>
      )}
    </RowList>
  );
}

interface LeftOutSectionProps {
  tables: Entity[];
  deletedIds: ReadonlySet<string>;
  deletedRelations: NamedRelation[];
  relationCounts: ReadonlyMap<string, number>;
  onChange: (deletedIds: ReadonlySet<string>) => void;
}

/** The DDL can be a part of the database or all of it. Only the user knows whether a table that it lacks is gone. */
function LeftOutSection({ tables, deletedIds, deletedRelations, relationCounts, onChange }: LeftOutSectionProps) {
  const isAllDeleted = deletedIds.size === tables.length;
  return (
    <DiffSection title={`Not in this DDL (${tables.length})`} variant="neutral">
      <p className="dialog-message">
        These tables stay on the canvas. If the database no longer has them, choose the ones to
        delete.
      </p>
      {tables.length > 1 && (
        <label className="diff-row-action diff-delete-all">
          <input
            type="checkbox"
            checked={isAllDeleted}
            ref={(input) => {
              if (input) input.indeterminate = deletedIds.size > 0 && !isAllDeleted;
            }}
            onChange={() => onChange(new Set(isAllDeleted ? [] : tables.map(({ id }) => id)))}
          />
          Delete all {tables.length}
        </label>
      )}
      <RowList items={tables} rowHeight={TABLE_ROW_HEIGHT} asideWidth={112} text={({ name }) => name}>
        {(table) => (
          <LeftOutRow
            key={table.id}
            table={table}
            relationCount={relationCounts.get(table.id) ?? 0}
            isDeleted={deletedIds.has(table.id)}
            onToggle={() => onChange(toggleId(deletedIds, table.id))}
          />
        )}
      </RowList>
      {deletedRelations.length > 0 && (
        <>
          <p className="dialog-message">These relations go with them ({deletedRelations.length}):</p>
          <RemovedRelationRows relations={deletedRelations} />
        </>
      )}
    </DiffSection>
  );
}

interface DiffSectionProps {
  title: string;
  variant: "added" | "modified" | "removed" | "warn" | "neutral";
  children: React.ReactNode;
}

function DiffSection({ title, variant, children }: DiffSectionProps) {
  return (
    <section className={`diff-section diff-section-${variant}`}>
      <h3 className="diff-section-title">{title}</h3>
      {children}
    </section>
  );
}

function EntityRow({ entity }: { entity: EntityDiff }) {
  const [expanded, setExpanded] = useState(false);
  const cls =
    entity.kind === "added"
      ? "diff-row diff-row-added"
      : entity.kind === "modified"
        ? "diff-row diff-row-modified"
        : "diff-row";
  const counts = countColumnDiffs(entity.columns);
  return (
    <div className={cls}>
      <button
        type="button"
        className="diff-row-toggle"
        onClick={() => setExpanded((prev) => !prev)}
        aria-expanded={expanded}
      >
        <span className="diff-row-name">{entity.displayName}</span>
        <span className="diff-row-meta">
          {entity.kind === "added" && `${entity.incomingEntity?.columns.length ?? 0} cols`}
          {entity.kind === "modified" && (
            <>
              {counts.added > 0 && <span className="diff-pill diff-pill-added">+{counts.added}</span>}
              {counts.modified > 0 && <span className="diff-pill diff-pill-modified">~{counts.modified}</span>}
              {counts.removed > 0 && <span className="diff-pill diff-pill-removed">−{counts.removed}</span>}
            </>
          )}
        </span>
      </button>
      {expanded && <ul className="diff-col-list">{entity.columns.map((c, i) => <ColumnRow key={i} col={c} />)}</ul>}
    </div>
  );
}

interface LeftOutRowProps {
  table: Entity;
  relationCount: number;
  isDeleted: boolean;
  onToggle: () => void;
}

function LeftOutRow({ table, relationCount, isDeleted, onToggle }: LeftOutRowProps) {
  const [expanded, setExpanded] = useState(false);
  return (
    <div className={isDeleted ? "diff-row diff-row-removed" : "diff-row"}>
      <button
        type="button"
        className="diff-row-toggle"
        onClick={() => setExpanded((prev) => !prev)}
        aria-expanded={expanded}
      >
        <span className="diff-row-name">{table.name}</span>
        <span className="diff-row-meta">
          {table.columns.length} cols
          {relationCount > 0 && `, ${relationCount} ${relationCount === 1 ? "relation" : "relations"}`}
        </span>
      </button>
      <label className="diff-row-action">
        <input type="checkbox" checked={isDeleted} onChange={onToggle} aria-label={`Delete ${table.name}`} />
        Delete
      </label>
      {expanded && (
        <ul className="diff-col-list">
          {table.columns.map((c) => (
            <li key={c.id} className="diff-col">
              <code>{c.name}</code> <span className="diff-col-type">{c.type}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function ColumnRow({ col }: { col: ColumnDiff }) {
  const name = col.incoming?.name ?? col.current?.name ?? "";
  const type = col.incoming?.type ?? col.current?.type ?? "";
  const cls = `diff-col diff-col-${col.kind}`;
  if (col.kind === "modified") {
    return (
      <li className={cls}>
        <code>{name}</code> <span className="diff-col-type">{type}</span>
        <span className="diff-col-changed">
          {col.changedFields?.map((f) => (
            <span key={f} className="diff-pill diff-pill-modified">{f}</span>
          ))}
        </span>
      </li>
    );
  }
  return (
    <li className={cls}>
      <code>{name}</code> <span className="diff-col-type">{type}</span>
    </li>
  );
}

function countColumnDiffs(diffs: ColumnDiff[]) {
  return {
    added: diffs.filter((c) => c.kind === "added").length,
    modified: diffs.filter((c) => c.kind === "modified").length,
    removed: diffs.filter((c) => c.kind === "removed").length,
  };
}

function formatActions(relation: Relation | undefined): string {
  const parts = [
    ...(relation?.onDelete ? [`ON DELETE ${relation.onDelete}`] : []),
    ...(relation?.onUpdate ? [`ON UPDATE ${relation.onUpdate}`] : []),
  ];
  return parts.join(" ") || "no action set";
}

/** A suggestion becomes a foreign key when the DDL has it. */
function formatRelationChange({ currentRelation, incomingRelation, isReversed }: RelationDiff): string {
  const before = formatActions(currentRelation);
  const after = formatActions(incomingRelation);
  const parts = isReversed ? ["turned to the direction in the DDL"] : [];
  if (currentRelation && isSuggestion(currentRelation)) parts.push(`suggested → in the DDL, ${after}`);
  else if (before !== after) parts.push(`${before} → ${after}`);
  return parts.join("; ");
}

function describeNoChanges(hasSkippedParts: boolean, hasWarnings: boolean): string {
  if (hasSkippedParts) return "The DDL changes nothing, but parts of it were skipped. Go back to see them.";
  if (hasWarnings) return "The DDL changes nothing, but parts of it were skipped. See the warnings below.";
  return "The tables in this DDL already match the diagram.";
}

/** By the id of a table. A relation from a table to itself counts once. */
function countRelations(relations: Relation[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const { sourceEntityId, targetEntityId } of relations) {
    for (const id of new Set([sourceEntityId, targetEntityId])) counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  return counts;
}

function formatRelKey(key: string): string {
  // key shape: src.col->tgt.col|cardinality
  return key.replaceAll("|", "  ");
}
