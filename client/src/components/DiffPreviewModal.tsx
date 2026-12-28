import { useMemo, useState } from "react";
import type { ERDSchema, Relation } from "../core/model/types";
import type { ColumnDiff, EntityDiff, SchemaDiff } from "../core/merge";
import { applyDiff, findLostRelations } from "../core/merge";
import { ModalFrame } from "./ModalFrame";
import { RowList } from "./RowList";
import { toggleHardDeleteId } from "./diffPreviewState";

// What App.css makes of a row with one line of text.
const TABLE_ROW_HEIGHT = 52;
const RELATION_ROW_HEIGHT = 37;

interface DiffPreviewModalProps {
  current: ERDSchema;
  incoming: ERDSchema;
  diff: SchemaDiff;
  onCancel: () => void;
  onBack: () => void;
  onApply: (mergedSchema: ERDSchema) => void;
}

export function DiffPreviewModal({
  current,
  incoming,
  diff,
  onCancel,
  onBack,
  onApply,
}: DiffPreviewModalProps) {
  // Per-entity opt-in for hard delete (instead of deprecated marking).
  const [hardDeleteIds, setHardDeleteIds] = useState<Set<string>>(new Set());

  const added = useMemo(() => diff.entities.filter((e) => e.kind === "added"), [diff]);
  const modified = useMemo(() => diff.entities.filter((e) => e.kind === "modified"), [diff]);
  const removed = useMemo(() => diff.entities.filter((e) => e.kind === "removed"), [diff]);
  const relAdded = useMemo(() => diff.relations.filter((r) => r.kind === "added"), [diff]);
  const relRemoved = useMemo(() => diff.relations.filter((r) => r.kind === "removed"), [diff]);
  const relModified = useMemo(() => diff.relations.filter((r) => r.kind === "modified"), [diff]);
  const isPartialImport = diff.mode === "partial";
  const unmapped = useMemo(
    () => diff.relations.filter((r) => r.kind === "added" && r.unmapped),
    [diff],
  );

  const removeEntityIds = useMemo(
    () => (isPartialImport ? [] : Array.from(hardDeleteIds)),
    [isPartialImport, hardDeleteIds],
  );
  const lostRelations = useMemo(
    () => findLostRelations(current, diff, removeEntityIds),
    [current, diff, removeEntityIds],
  );

  const toggleHardDelete = (id: string) => {
    setHardDeleteIds((prev) => toggleHardDeleteId(prev, id));
  };

  const handleApply = () => {
    const result = applyDiff(current, incoming, diff, {
      markRemovedAsDeprecated: true,
      removeEntityIds,
    });
    onApply(result.schema);
  };

  return (
    <ModalFrame
      ariaLabelledBy="diff-preview-title"
      ariaDescribedBy="diff-preview-summary"
      onClose={onCancel}
    >
      <h2 id="diff-preview-title">Smart Merge — Diff Preview</h2>
      <p id="diff-preview-summary" className="dialog-message">
        Review what will change before applying. Existing layout, colors, comments and manual
        relations will be preserved{lostRelations.length > 0 && ", except for the relations listed first"}.
      </p>

      <ul className="diff-stats">
        <li>
          <strong>{diff.stats.entitiesAdded}</strong> added
        </li>
        <li>
          <strong>{diff.stats.entitiesModified}</strong> modified
        </li>
        <li>
          <strong>{diff.stats.entitiesRemoved}</strong> removed
        </li>
        <li>
          +{diff.stats.relationsAdded} / ~{diff.stats.relationsModified} / −{diff.stats.relationsRemoved} FK
        </li>
        {diff.stats.relationsUnmapped > 0 && (
          <li className="diff-stat-warn">{diff.stats.relationsUnmapped} unmapped</li>
        )}
      </ul>

      <div className="diff-sections">
        {lostRelations.length > 0 && (
          <DiffSection title={`Manual or suggested relations that will be removed (${lostRelations.length})`} variant="removed">
            <p className="dialog-message">
              The merge removes a column or table that these relations need. To keep them, go back
              and leave it in the DDL.
            </p>
            <RowList items={lostRelations} rowHeight={RELATION_ROW_HEIGHT} text={({ key }) => `− ${formatRelKey(key)}`}>
              {({ relation, key }) => (
                <div key={relation.id} className="diff-row diff-row-removed">
                  <span className="diff-row-name">− {formatRelKey(key)}</span>
                </div>
              )}
            </RowList>
          </DiffSection>
        )}

        {added.length > 0 && (
          <DiffSection title={`Added (${added.length})`} variant="added">
            <RowList items={added} rowHeight={TABLE_ROW_HEIGHT} text={(e) => e.displayName}>
              {(e) => <EntityRow key={e.key} entity={e} />}
            </RowList>
          </DiffSection>
        )}

        {modified.length > 0 && (
          <DiffSection title={`Modified (${modified.length})`} variant="modified">
            <RowList items={modified} rowHeight={TABLE_ROW_HEIGHT} text={(e) => e.displayName}>
              {(e) => <EntityRow key={e.key} entity={e} />}
            </RowList>
          </DiffSection>
        )}

        {removed.length > 0 && (
          <DiffSection
            title={isPartialImport
              ? `Removed (${removed.length}) - protected during partial import`
              : `Removed (${removed.length}) - kept on canvas as deprecated`}
            variant="removed"
          >
            <RowList items={removed} rowHeight={TABLE_ROW_HEIGHT} text={(e) => e.displayName}>
              {(e) => (
                <RemovedEntityRow
                  key={e.key}
                  entity={e}
                  hardDelete={hardDeleteIds.has(e.currentEntity.id)}
                  onToggleHardDelete={() => toggleHardDelete(e.currentEntity.id)}
                  allowHardDelete={!isPartialImport}
                />
              )}
            </RowList>
          </DiffSection>
        )}

        {(relAdded.length > 0 || relModified.length > 0 || relRemoved.length > 0) && (
          <DiffSection title={`Relations (+${relAdded.length} / ~${relModified.length} / −${relRemoved.length})`} variant="neutral">
            <RowList items={relAdded} rowHeight={RELATION_ROW_HEIGHT} text={(r) => `+ ${formatRelKey(r.key)}`}>
              {(r) => (
                <div key={`add-${r.key}`} className="diff-row diff-row-added">
                  <span className="diff-row-name">+ {formatRelKey(r.key)}</span>
                  {r.unmapped && <span className="diff-row-meta diff-stat-warn">unmapped: {r.unmapped}</span>}
                </div>
              )}
            </RowList>
            {/* Not a RowList: whether the actions need a line of their own is not known before the row is drawn. */}
            {relModified.map((r) => (
              <div key={`mod-${r.key}`} className="diff-row diff-row-modified">
                <span className="diff-row-name">~ {formatRelKey(r.key)}</span>
                <span className="diff-row-meta">
                  {formatActions(r.currentRelation)} → {formatActions(r.incomingRelation)}
                </span>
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

        {unmapped.length > 0 && (
          <DiffSection title="Unmapped" variant="warn">
            <p className="dialog-message">
              These DDL relations could not be re-bound to existing tables/columns and will be
              skipped on apply.
            </p>
            {unmapped.map((r) => (
              <div key={`um-${r.key}`} className="diff-row diff-row-warn">
                <span className="diff-row-name">{formatRelKey(r.key)}</span>
                <span className="diff-row-meta">{r.unmapped}</span>
              </div>
            ))}
          </DiffSection>
        )}

        {diff.warnings.length > 0 && (
          <DiffSection title="Warnings" variant="warn">
            {diff.warnings.map((w, i) => (
              <p key={i} className="warning">{w}</p>
            ))}
          </DiffSection>
        )}
      </div>

      <div className="modal-footer">
        <button type="button" onClick={onBack}>Back</button>
        <div className="modal-spacer" />
        <button type="button" onClick={onCancel}>Cancel</button>
        <button type="button" className="btn-primary" onClick={handleApply}>
          Apply Smart Merge
        </button>
      </div>
    </ModalFrame>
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

interface RemovedEntityRowProps {
  entity: Extract<EntityDiff, { kind: "removed" }>;
  hardDelete: boolean;
  onToggleHardDelete: () => void;
  allowHardDelete: boolean;
}

function RemovedEntityRow({
  entity,
  hardDelete,
  onToggleHardDelete,
  allowHardDelete,
}: RemovedEntityRowProps) {
  const [expanded, setExpanded] = useState(false);
  const cur = entity.currentEntity;
  return (
    <div className="diff-row diff-row-removed">
      <button
        type="button"
        className="diff-row-toggle"
        onClick={() => setExpanded((prev) => !prev)}
        aria-expanded={expanded}
      >
        <span className="diff-row-name">{entity.displayName}</span>
        <span className="diff-row-meta">{cur.columns.length} cols</span>
      </button>
      {allowHardDelete && (
        <label className="diff-row-action">
          <input
            type="checkbox"
            checked={hardDelete}
            onChange={onToggleHardDelete}
          />
          Delete from canvas
        </label>
      )}
      {expanded && (
        <ul className="diff-col-list">
          {cur.columns.map((c) => (
            <li key={c.id} className="diff-col diff-col-removed">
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

function formatRelKey(key: string): string {
  // key shape: src.col->tgt.col|cardinality
  return key.replaceAll("|", "  ");
}
