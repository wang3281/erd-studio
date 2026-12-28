import { memo } from "react";
import type { DomainGroup } from "../core/model/domains";
import type { Theme } from "../canvas/constants";
import { ExplorerTree } from "./ExplorerTree";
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
  const total = groups.reduce((sum, group) => sum + group.entities.length, 0);
  const shownGroups = activeDomains.length > 0
    ? groups.filter((group) => activeDomains.includes(group.domain.key))
    : groups;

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
        <ExplorerTree
          groups={shownGroups}
          hiddenEntityIds={hiddenEntityIds}
          selectedEntityId={selectedEntityId}
          theme={theme}
          onChangeHidden={onChangeHidden}
          onSelectTable={onSelectTable}
        />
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
