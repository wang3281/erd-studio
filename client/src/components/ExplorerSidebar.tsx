import { memo, useEffect, useRef, useState } from "react";
import type { DomainGroup } from "../core/model/domains";
import type { Theme } from "../canvas/constants";
import { Icon } from "./Icon";

interface ExplorerSidebarProps {
  groups: DomainGroup[];
  hiddenEntityIds: ReadonlySet<string>;
  activeDomains: string[];
  selectedEntityId: string | null;
  theme: Theme;
  onChangeDomains: (keys: string[]) => void;
  onChangeHidden: (entityIds: string[]) => void;
  onSelectTable: (entityId: string) => void;
  onInvite: () => void;
  onToggleTheme: () => void;
}

function TriStateCheckbox({ checked, mixed, label, onChange }: {
  checked: boolean;
  mixed: boolean;
  label: string;
  onChange: () => void;
}) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = mixed;
  }, [mixed]);
  return <input ref={ref} type="checkbox" checked={checked} aria-label={label} onChange={onChange} />;
}

export const ExplorerSidebar = memo(function ExplorerSidebar({
  groups,
  hiddenEntityIds,
  activeDomains,
  selectedEntityId,
  theme,
  onChangeDomains,
  onChangeHidden,
  onSelectTable,
  onInvite,
  onToggleTheme,
}: ExplorerSidebarProps) {
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const total = groups.reduce((sum, group) => sum + group.entities.length, 0);
  const shownGroups = activeDomains.length > 0
    ? groups.filter((group) => activeDomains.includes(group.domain.key))
    : groups;

  const setHidden = (entityIds: string[], hidden: boolean) => {
    const next = new Set(hiddenEntityIds);
    for (const id of entityIds) {
      if (hidden) next.add(id);
      else next.delete(id);
    }
    onChangeHidden([...next]);
  };

  return (
    <aside className="explorer" aria-label="테이블 탐색기" lang="ko">
      <section className="explorer-domains">
        <h2 id="explorer-domains-title">도메인</h2>
        <div className="chips" role="group" aria-labelledby="explorer-domains-title">
          <button type="button" className="chip" aria-pressed={activeDomains.length === 0} onClick={() => onChangeDomains([])}>
            전체
          </button>
          {groups.map(({ domain }) => {
            const active = activeDomains.includes(domain.key);
            return (
              <button
                key={domain.key}
                type="button"
                className="chip"
                aria-pressed={active}
                onClick={() => onChangeDomains(
                  active ? activeDomains.filter((key) => key !== domain.key) : [...activeDomains, domain.key],
                )}
              >
                <span className="domain-dot" style={{ backgroundColor: domain.color[theme] }} />
                {domain.label}
              </button>
            );
          })}
        </div>
      </section>

      <section className="explorer-tables">
        <div className="explorer-tables-header">
          <h2>테이블 <span>{total}</span></h2>
          {hiddenEntityIds.size > 0 && (
            <button type="button" className="link-button" onClick={() => onChangeHidden([])}>
              숨긴 {hiddenEntityIds.size}개 모두 표시
            </button>
          )}
        </div>
        {total === 0 && <p className="explorer-empty">아직 테이블이 없습니다.</p>}
        <ul className="tree">
          {shownGroups.map(({ domain, entities }) => {
            const ids = entities.map((entity) => entity.id);
            const visibleCount = ids.filter((id) => !hiddenEntityIds.has(id)).length;
            const open = !collapsed.has(domain.key);
            return (
              <li key={domain.key}>
                <div className="tree-folder">
                  <TriStateCheckbox
                    checked={visibleCount === ids.length}
                    mixed={visibleCount > 0 && visibleCount < ids.length}
                    label={`${domain.label} 전체를 캔버스에 표시`}
                    onChange={() => setHidden(ids, visibleCount === ids.length)}
                  />
                  <button
                    type="button"
                    className="tree-toggle"
                    aria-expanded={open}
                    onClick={() => setCollapsed((previous) => {
                      const next = new Set(previous);
                      if (open) next.add(domain.key);
                      else next.delete(domain.key);
                      return next;
                    })}
                  >
                    <span className="tree-chevron"><Icon name="chevron" /></span>
                    <span className="domain-dot" style={{ backgroundColor: domain.color[theme] }} />
                    <span className="tree-label">{domain.label}</span>
                    <span className="tree-count">{visibleCount < ids.length ? `${visibleCount}/${ids.length}` : ids.length}</span>
                  </button>
                </div>
                {open && (
                  <ul>
                    {entities.map((entity) => {
                      const hidden = hiddenEntityIds.has(entity.id);
                      return (
                        <li key={entity.id} className="tree-table" data-hidden={hidden || undefined}>
                          <input
                            type="checkbox"
                            checked={!hidden}
                            aria-label={`${entity.name} 캔버스에 표시`}
                            onChange={() => setHidden([entity.id], !hidden)}
                          />
                          <button
                            type="button"
                            aria-current={entity.id === selectedEntityId || undefined}
                            title={entity.comment ? `${entity.name} · ${entity.comment}` : entity.name}
                            onClick={() => onSelectTable(entity.id)}
                          >
                            <code>{entity.name}</code>
                            {entity.comment && <span>{entity.comment}</span>}
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </li>
            );
          })}
        </ul>
      </section>

      {/* On phones the header has no room for these, so only there they are shown here. */}
      <div className="explorer-actions">
        <button type="button" onClick={onInvite}><Icon name="invite" />초대</button>
        <button type="button" onClick={onToggleTheme}>
          <Icon name={theme === "dark" ? "sun" : "theme"} />{theme === "dark" ? "밝은 테마로" : "어두운 테마로"}
        </button>
      </div>
    </aside>
  );
});
