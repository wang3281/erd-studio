import { memo, useEffect, useId, useMemo, useRef, useState } from "react";
import type { SQLDialect } from "../core/generator/ddl";
import type { Column, Entity } from "../core/model/types";
import { getTableLinks, getTablesById, type TableLink } from "../core/model/graph";
import { MAX_FOCUS_DEPTH } from "../core/share/viewUrl";
import { getColors } from "../canvas/constants";
import { useAppDispatch, useAppState } from "../state/hooks";
import { loadSelectDialect, saveSelectDialect } from "../state/preferences";
import type { Diagram } from "../diagram/useDiagram";
import { EntityEditor } from "./EntityEditor";
import { Icon } from "./Icon";
import { RelationEditor } from "./RelationEditor";

type Tab = "columns" | "flow" | "edit";

interface TableDrawerProps {
  diagram: Diagram;
  onSelectTable: (entityId: string) => void;
  onStartPath: (entityId: string) => void;
  onShare: () => void;
  onCopySelect: (entity: Entity, dialect: SQLDialect) => void;
  onClose: () => void;
}

/** Details of the selected table or relation. Renders nothing while nothing is selected. */
export function TableDrawer(props: TableDrawerProps) {
  const { selection, schema } = useAppState();
  if (selection.type === "relation") {
    return (
      <aside className="drawer" aria-label="Property panel">
        <div className="drawer-body">
          <RelationEditor relationId={selection.relationId} />
        </div>
      </aside>
    );
  }
  if (selection.type !== "entity" && selection.type !== "column") return null;
  const entity = schema.entities.find((candidate) => candidate.id === selection.entityId);
  if (!entity) return null;
  return (
    <TableDetails
      {...props}
      entity={entity}
      selectedColumnId={selection.type === "column" ? selection.columnId : null}
    />
  );
}

function TableDetails({
  diagram,
  entity,
  selectedColumnId,
  onSelectTable,
  onStartPath,
  onShare,
  onCopySelect,
  onClose,
}: TableDrawerProps & { entity: Entity; selectedColumnId: string | null }) {
  const { isEditor, theme } = useAppState();
  const [dialect, setDialect] = useState(loadSelectDialect);
  const baseId = useId();
  // The chosen tab stays put while walking from table to table. A table without
  // columns has nothing to read yet, so it opens where columns are added.
  const opened = (chosen: Tab) => ({
    entityId: entity.id,
    chosen,
    tab: isEditor && entity.columns.length === 0 ? "edit" as const : chosen,
  });
  const [current, setCurrent] = useState<{ entityId: string; chosen: Tab; tab: Tab }>(() => opened("columns"));
  if (current.entityId !== entity.id) setCurrent(opened(current.chosen));
  const tabs: Array<{ key: Tab; label: string }> = [
    { key: "columns", label: "컬럼 정보" },
    { key: "flow", label: "관계 흐름" },
    ...(isEditor ? [{ key: "edit" as const, label: "편집" }] : []),
  ];
  const tab = tabs.some(({ key }) => key === current.tab) ? current.tab : "columns";
  const select = (next: Tab) => setCurrent({ entityId: entity.id, chosen: next, tab: next });

  // Going to another table from in here, or from the join path, removes the
  // button that was pressed. The new table's name takes over the focus.
  const headingRef = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (document.activeElement === document.body) headingRef.current?.focus({ preventScroll: true });
  }, [entity.id]);

  const domain = diagram.domains.get(entity.id);
  const status = entity.status ? getColors(theme).entityStatus[entity.status] : undefined;

  const onTabKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const index = tabs.findIndex(({ key }) => key === tab);
    const next = event.key === "ArrowRight" ? (index + 1) % tabs.length
      : event.key === "ArrowLeft" ? (index - 1 + tabs.length) % tabs.length
        : event.key === "Home" ? 0
          : event.key === "End" ? tabs.length - 1
            : -1;
    if (next === -1) return;
    event.preventDefault();
    select(tabs[next].key);
    event.currentTarget.querySelectorAll<HTMLButtonElement>("[role='tab']")[next]?.focus();
  };

  return (
    <aside className="drawer" aria-label="테이블 상세 정보" lang="ko">
      <header className="drawer-header">
        <div className="drawer-title">
          <h2 ref={headingRef} tabIndex={-1}><code>{entity.name || "이름 없는 테이블"}</code></h2>
          <p>{entity.comment || "논리명 없음"}</p>
        </div>
        <button type="button" className="icon-button" aria-label="상세 정보 닫기" title="닫기 (Esc)" onClick={onClose}>
          <Icon name="close" />
        </button>
        <p className="drawer-meta">
          {domain && (
            <span className="domain-tag">
              <span className="domain-dot" style={{ backgroundColor: domain.color[theme] }} />
              {domain.label}
            </span>
          )}
          {status && <span className="status-tag" style={{ background: status.bg, color: status.fg }}>{status.label}</span>}
          <span>컬럼 {entity.columns.length}개</span>
        </p>
      </header>

      <div className="tabs" role="tablist" aria-label="상세 정보 종류" onKeyDown={onTabKeyDown}>
        {tabs.map(({ key, label }) => (
          <button
            key={key}
            type="button"
            role="tab"
            id={`${baseId}-${key}`}
            aria-selected={key === tab}
            aria-controls={`${baseId}-panel`}
            tabIndex={key === tab ? 0 : -1}
            onClick={() => select(key)}
          >
            {label}
          </button>
        ))}
      </div>

      <div
        key={`${entity.id}-${tab}`}
        className="drawer-body"
        role="tabpanel"
        id={`${baseId}-panel`}
        aria-labelledby={`${baseId}-${tab}`}
        tabIndex={0}
      >
        {tab === "columns" && <ColumnList columns={entity.columns} selectedColumnId={selectedColumnId} />}
        {tab === "flow" && <RelationFlowPanel entity={entity} onSelectTable={onSelectTable} onStartPath={onStartPath} />}
        {tab === "edit" && (
          <div lang="en"><EntityEditor entity={entity} canEdit={isEditor} domainLabel={domain?.label} /></div>
        )}
      </div>

      {tab !== "edit" && (
        <footer className="drawer-footer">
          <button type="button" className="btn-primary" onClick={onShare}>
            <Icon name="link" />이 상태로 링크 복사
          </button>
          <div className="select-copy">
            <button type="button" onClick={() => onCopySelect(entity, dialect)}>
              <Icon name="copy" />SELECT 쿼리 복사
            </button>
            <select
              aria-label="SELECT 쿼리를 실행할 데이터베이스"
              value={dialect}
              onChange={(event) => {
                const chosen: SQLDialect = event.target.value === "mysql" ? "mysql" : "postgresql";
                setDialect(chosen);
                saveSelectDialect(chosen);
              }}
            >
              <option value="postgresql">PostgreSQL</option>
              <option value="mysql">MySQL</option>
            </select>
          </div>
        </footer>
      )}
    </aside>
  );
}

// The lists below are memoized because the drawer renders again with every step of the camera.

const ColumnList = memo(function ColumnList({ columns, selectedColumnId }: {
  columns: Column[];
  selectedColumnId: string | null;
}) {
  const selectedRef = useRef<HTMLLIElement>(null);
  useEffect(() => {
    selectedRef.current?.scrollIntoView({ block: "nearest" });
  }, [selectedColumnId]);

  if (columns.length === 0) return <p className="drawer-empty">아직 컬럼이 없습니다.</p>;
  return (
    <ul className="column-list">
      {columns.map((column) => {
        const selected = column.id === selectedColumnId;
        return (
          <li key={column.id} ref={selected ? selectedRef : undefined} data-selected={selected || undefined}>
            <div className="column-line">
              <code className="column-name">{column.name}</code>
              {column.isPrimaryKey && <span className="key-badge key-pk"><Icon name="key" />PK</span>}
              {column.isForeignKey && <span className="key-badge key-fk"><Icon name="link" />FK</span>}
              {column.isUnique && !column.isPrimaryKey && <span className="key-badge key-uq">UQ</span>}
              <code className="column-type">{column.type}</code>
            </div>
            <div className="column-line column-note">
              <span>{column.comment || "설명 없음"}</span>
              <span className="nullable">{column.nullable ? "NULL 허용" : "NOT NULL"}</span>
            </div>
          </li>
        );
      })}
    </ul>
  );
});

function RelationFlowPanel({
  entity,
  onSelectTable,
  onStartPath,
}: {
  entity: Entity;
  onSelectTable: (entityId: string) => void;
  onStartPath: (entityId: string) => void;
}) {
  const { schema: { entities, relations }, view, ui: { showInferredRelations } } = useAppState();
  const dispatch = useAppDispatch();
  const { upstream, downstream } = useMemo(
    () => getTableLinks({ entities, relations }, entity.id, { showInferredRelations }),
    [entities, relations, entity.id, showInferredRelations],
  );
  const depths = Array.from({ length: MAX_FOCUS_DEPTH }, (_, index) => index + 1);

  return (
    <div className="flow-panel">
      <div className="depth-control" role="group" aria-label="강조할 관계 단계">
        <span>강조 범위</span>
        {depths.map((depth) => (
          <button
            key={depth}
            type="button"
            aria-pressed={view.depth === depth}
            onClick={() => dispatch({ type: "SET_VIEW", changes: { depth } })}
          >
            {depth}단계
          </button>
        ))}
      </div>
      <LinkList title="부모 테이블" hint="이 테이블이 참조하는 곳 (Upstream)" entities={entities} links={upstream} onSelectTable={onSelectTable} />
      <LinkList title="자식 테이블" hint="이 테이블을 참조하는 곳 (Downstream)" entities={entities} links={downstream} onSelectTable={onSelectTable} />
      <button type="button" className="path-start" onClick={() => onStartPath(entity.id)}>
        <Icon name="path" />여기서 조인 경로 찾기
      </button>
      <p className="hint">캔버스에서 Shift를 누른 채 두 테이블을 차례로 클릭해도 됩니다.</p>
    </div>
  );
}

const LinkList = memo(function LinkList({ title, hint, entities, links, onSelectTable }: {
  title: string;
  hint: string;
  entities: Entity[];
  links: TableLink[];
  onSelectTable: (entityId: string) => void;
}) {
  const tables = getTablesById(entities);
  const describe = (entityId: string, columnId: string) => {
    const entity = tables.get(entityId);
    return { entity, column: entity?.columns.find((candidate) => candidate.id === columnId)?.name ?? "?" };
  };

  return (
    <section>
      <h3>{title} <span>{links.length}</span></h3>
      <p className="hint">{hint}</p>
      {links.length === 0 ? (
        <p className="drawer-empty">없음</p>
      ) : (
        <ul className="link-list">
          {links.map(({ relation, flow, entityId }) => {
            const child = describe(flow.childEntityId, flow.childColumnId);
            const parent = describe(flow.parentEntityId, flow.parentColumnId);
            const target = tables.get(entityId);
            return (
              <li key={relation.id}>
                <button type="button" onClick={() => onSelectTable(entityId)}>
                  <span className="link-name">
                    <code>{target?.name}</code>
                    {target?.comment && <span>{target.comment}</span>}
                    <span className="cardinality">{flow.label}</span>
                  </span>
                  <code className="link-columns">
                    {child.entity?.name}.{child.column} → {parent.entity?.name}.{parent.column}
                  </code>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
});
