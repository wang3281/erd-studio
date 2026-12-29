import { useEffect, useRef, useState, type ClipboardEvent, type DragEvent } from "react";
import { useAppState, useAppDispatch } from "../state/hooks";
import { LARGE_DDL_LENGTH, useParsedDDL } from "../hooks/useParsedDDL";
import { readSQLFile } from "../core/parser/sqlFile";
import { layoutByDomain } from "../core/layout/domain";
import { recalcEntityDimensions } from "../canvas/measure";
import { ModalFrame } from "./ModalFrame";
import { DiffPreviewModal } from "./DiffPreviewModal";
import { diffSchema, isAllUnchanged, prepareSmartMergeInput } from "../core/merge";
import type { ERDSchema, ParseError } from "../core/model/types";
import type { SchemaDiff } from "../core/merge";
import { getSizeProblem } from "../core/storage/index";
import { LargeDDLCard } from "./LargeDDLCard";
import { canApplyDDLImport, normalizeLineBreaks } from "./ddlImportState";

const SAMPLE_DDL = `CREATE TABLE users (
  id BIGINT PRIMARY KEY,
  email VARCHAR(255) NOT NULL,
  name VARCHAR(255),
  created_at TIMESTAMP NOT NULL
);

CREATE TABLE orders (
  id BIGINT PRIMARY KEY,
  user_id BIGINT NOT NULL,
  order_number VARCHAR(100) NOT NULL,
  total_amount DECIMAL(10,2) NOT NULL,
  created_at TIMESTAMP NOT NULL,
  CONSTRAINT fk_orders_user FOREIGN KEY (user_id) REFERENCES users(id)
);`;

const PASTED_TITLE = "Pasted SQL";
const TYPING_PAUSE_MS = 200;

type ImportMode = "replace" | "smartMerge";

function hasFiles(event: DragEvent): boolean {
  return event.dataTransfer.types.includes("Files");
}

export function DDLImportModal({ onImported }: { onImported: () => void }) {
  const state = useAppState();
  const dispatch = useAppDispatch();
  const [ddl, setDDL] = useState("");
  /** The title of the card that stands in for the text field, or null while the field is there. */
  const [cardTitle, setCardTitle] = useState<string | null>(null);
  /** Set while a file is being read, and after that if there was a problem with it. */
  const [fileStatus, setFileStatus] = useState<{ problem: string | null } | null>(null);
  const [isDropTarget, setIsDropTarget] = useState(false);
  const [mode, setMode] = useState<ImportMode>("smartMerge");
  const [showExample, setShowExample] = useState(false);
  const [pending, setPending] = useState<{ incoming: ERDSchema; diff: SchemaDiff; hasSkippedParts: boolean } | null>(null);
  const [importNotice, setImportNotice] = useState<string | null>(null);

  const hasCard = cardTitle !== null;
  const { preview, isParsing } = useParsedDDL(ddl, hasCard ? 0 : TYPING_PAUSE_MS);
  const isBusy = isParsing || fileStatus?.problem === null;
  const isLarge = ddl.length >= LARGE_DDL_LENGTH;

  // The field and the card replace each other, and the focus must not get lost with them.
  const cardRef = useRef<HTMLDivElement>(null);
  const fieldRef = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const field = fieldRef.current;
    (field ?? cardRef.current)?.focus();
    // After a short text, as a paste leaves the cursor, so that a second paste does not land before the first.
    if (field && field.textLength < LARGE_DDL_LENGTH) field.setSelectionRange(field.textLength, field.textLength);
  }, [hasCard]);

  const latestFile = useRef<File | null>(null);
  /**
   * A text that is too long for the field gets a card with that title, if there is one.
   * The newest text wins, also over a file that is still being read.
   */
  const changeDDL = (text: string, title?: string) => {
    latestFile.current = null;
    setFileStatus(null);
    setDDL(text);
    setCardTitle(title && text.length >= LARGE_DDL_LENGTH ? title : null);
  };

  if (!state.ui.showDDLModal) return null;

  const openFile = async (file: File) => {
    latestFile.current = file;
    setFileStatus({ problem: null });
    const { sql, problem } = await readSQLFile(file);
    if (latestFile.current !== file) return;
    if (problem === null) changeDDL(normalizeLineBreaks(sql), file.name);
    else setFileStatus({ problem });
  };

  const handlePaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const pasted = normalizeLineBreaks(event.clipboardData.getData("text/plain"));
    if (pasted.length < LARGE_DDL_LENGTH) return;
    event.preventDefault();
    const { value, selectionStart, selectionEnd } = event.currentTarget;
    changeDDL(value.slice(0, selectionStart) + pasted + value.slice(selectionEnd), PASTED_TITLE);
  };

  const handleDrop = (event: DragEvent) => {
    setIsDropTarget(false);
    if (!hasFiles(event)) return;
    event.preventDefault();
    const { files } = event.dataTransfer;
    if (files.length === 1) void openFile(files[0]);
    else setFileStatus({ problem: "Drop one SQL file at a time." });
  };

  const chooseFile = () => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = ".sql,.ddl,.txt";
    input.onchange = () => {
      const file = input.files?.[0];
      if (file) void openFile(file);
    };
    input.click();
  };

  const handleImport = () => {
    if (isBusy || !preview || !canApplyDDLImport(state.isEditor, preview)) return;
    setImportNotice(null);
    const normalized = preview.schema.entities.map(recalcEntityDimensions);

    if (mode === "replace") {
      if (normalized.length === 0 && preview.alters.length > 0) {
        setImportNotice("ALTER-only imports require Smart Merge.");
        return;
      }
      const problem = getSizeProblem({ entities: normalized, relations: preview.schema.relations });
      if (problem) {
        setImportNotice(problem);
        return;
      }
      const laid = layoutByDomain(normalized, preview.schema.relations);
      const schema = { ...preview.schema, entities: laid };
      dispatch({ type: "IMPORT_SCHEMA", schema });
      onImported();
      closeAll();
      return;
    }

    // smartMerge: do not pre-layout incoming; applyDiff reuses existing entity positions
    // and lays only the newly-added entities via findEmptyPosition.
    const baseIncoming: ERDSchema = { ...preview.schema, entities: normalized };
    const prepared = prepareSmartMergeInput(state.schema, {
      ...preview,
      schema: baseIncoming,
    });
    const diff = diffSchema(state.schema, prepared.incoming, prepared.diffOptions);
    diff.warnings.unshift(...prepared.warnings);
    // Tables that the DDL leaves out are shown, so that a table that is gone does not pass for a match.
    if (isAllUnchanged(diff) && diff.leftOut.length === 0) {
      setImportNotice(preview.warnings.length + diff.warnings.length > 0
        ? ["No changes to apply, but parts of this DDL were skipped.", ...diff.warnings].join(" ")
        : "No changes detected — your diagram already matches this DDL.");
      return;
    }
    setPending({ incoming: prepared.incoming, diff, hasSkippedParts: preview.warnings.length + diff.warnings.length > 0 });
  };

  const handleApplyMerge = (mergedSchema: ERDSchema) => {
    if (!state.isEditor) return;
    const problem = getSizeProblem(mergedSchema);
    if (problem) {
      setPending(null);
      setImportNotice(problem);
      return;
    }
    // Nothing is there yet that a new table has to fit in with.
    const schema = state.schema.entities.length === 0
      ? { ...mergedSchema, entities: layoutByDomain(mergedSchema.entities, mergedSchema.relations) }
      : mergedSchema;
    dispatch({ type: "APPLY_SCHEMA_DIFF", schema });
    onImported();
    closeAll();
  };

  const closeAll = () => {
    dispatch({ type: "TOGGLE_DDL_MODAL" });
    changeDDL("");
    setShowExample(false);
    setPending(null);
    setImportNotice(null);
  };

  if (pending) {
    return (
      <DiffPreviewModal
        current={state.schema}
        incoming={pending.incoming}
        diff={pending.diff}
        hasSkippedParts={pending.hasSkippedParts}
        onCancel={closeAll}
        onBack={() => setPending(null)}
        onApply={handleApplyMerge}
      />
    );
  }

  const counts = !isBusy && preview && (
    <div className="preview">
      <p>
        Tables: {preview.schema.entities.length}
        {" | "}
        Alters: {preview.alters.length}
        {" | "}
        FK: {preview.foreignKeys.length}
        {" | "}
        Inferred: {preview.schema.relations.filter((relation) => relation.source === "inferred").length}
      </p>
    </div>
  );

  return (
    <ModalFrame
      ariaLabelledBy="ddl-import-title"
      ariaDescribedBy="ddl-import-description"
      onClose={closeAll}
      onDragOver={(event) => {
        if (!hasFiles(event)) return;
        event.preventDefault();
        setIsDropTarget(true);
      }}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setIsDropTarget(false);
      }}
      onDrop={handleDrop}
    >
      <h2 id="ddl-import-title">Import DDL</h2>
      <p id="ddl-import-description" className="dialog-message">
        Paste SQL CREATE TABLE statements or drop a .sql file here to generate your ERD. Start with
        the example if you want a working format.
      </p>

      <div className="ddl-intro-actions">
        <button type="button" onClick={() => setShowExample((current) => !current)}>
          {showExample ? "Hide Example" : "Show Example"}
        </button>
        <button
          type="button"
          onClick={() => {
            changeDDL(SAMPLE_DDL);
            setShowExample(true);
          }}
        >
          Paste Example
        </button>
        <button type="button" onClick={chooseFile}>Open SQL File…</button>
      </div>

      {showExample && (
        <pre className="ddl-example" aria-label="DDL example">
          {SAMPLE_DDL}
        </pre>
      )}

      {hasCard ? (
        <LargeDDLCard
          ref={cardRef}
          title={cardTitle}
          ddl={ddl}
          className={isDropTarget ? "ddl-drop-target" : undefined}
          onPaste={(text) => changeDDL(normalizeLineBreaks(text), PASTED_TITLE)}
          onEdit={() => setCardTitle(null)}
          onRemove={() => changeDDL("")}
        />
      ) : (
        <textarea
          ref={fieldRef}
          className={isDropTarget ? "ddl-drop-target" : undefined}
          value={ddl}
          onPaste={handlePaste}
          onChange={(e) => changeDDL(e.target.value)}
          placeholder="Paste SQL DDL here..."
          rows={12}
          aria-label="DDL input"
        />
      )}

      {/* Always there, so that a screen reader notices when its contents change. */}
      <div role="status">
        {fileStatus?.problem && <p className="ddl-file-problem error">{fileStatus.problem}</p>}
        {isBusy && (
          <p className="ddl-progress">
            <span className="ai-spinner" aria-hidden="true" />
            Reading the SQL…
          </p>
        )}
        {isLarge && counts}
      </div>
      {/* The counts of a short text change with each key press, which is too often to announce. */}
      {!isLarge && counts}

      {preview && (
        <div className="preview-problems" aria-busy={isBusy}>
          <ProblemList kind="error" problems={preview.errors} count={preview.errorCount} />
          <ProblemList kind="warning" problems={preview.warnings} count={preview.warningCount} />
          {mode === "replace" && preview.foreignKeys.length > preview.schema.relations.filter((relation) => relation.source === "ddl").length && (
            <div className="preview-warnings">
              <p className="warning">
                Replace cannot resolve foreign keys whose target tables are not included in this DDL.
                Use Smart Merge to resolve them against the current diagram.
              </p>
            </div>
          )}
        </div>
      )}

      {importNotice && (
        <p className="dialog-message" role="status">{importNotice}</p>
      )}

      <div className="modal-footer">
        <label aria-label="Replace current diagram">
          <input type="radio" value="replace" checked={mode === "replace"} onChange={() => setMode("replace")} />
          Replace current diagram
        </label>
        <label aria-label="Smart merge with current diagram">
          <input type="radio" value="smartMerge" checked={mode === "smartMerge"} onChange={() => setMode("smartMerge")} />
          Smart Merge (preview diff)
        </label>
        <div className="modal-spacer" />
        <button onClick={closeAll}>Cancel</button>
        <button
          className="btn-primary"
          onClick={handleImport}
          disabled={isBusy || !canApplyDDLImport(state.isEditor, preview)}
        >
          {mode === "replace" ? "Import" : "Continue…"}
        </button>
      </div>
    </ModalFrame>
  );
}

function ProblemList({ kind, problems, count }: { kind: "error" | "warning"; problems: ParseError[]; count: number }) {
  if (count === 0) return null;
  const rest = count - problems.length;
  return (
    <div className={`preview-${kind}s`}>
      {problems.map((problem, i) => (
        <p key={i} className={kind}>Line {problem.line}: {problem.message}</p>
      ))}
      {rest > 0 && <p className={kind}>… and {rest.toLocaleString("en-US")} more {rest === 1 ? kind : `${kind}s`}</p>}
    </div>
  );
}
