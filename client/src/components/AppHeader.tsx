import { useAppDispatch, useAppState } from "../state/hooks";
import type { PresenceMember } from "../core/presence/index";
import type { Diagram } from "../diagram/useDiagram";
import { Avatars } from "./Avatars";
import { Icon } from "./Icon";
import { LockToggle } from "./LockToggle";
import type { ToastTone } from "./Toast";

interface AppHeaderProps {
  diagram: Diagram;
  members: PresenceMember[];
  displayName: string;
  sidebarOpen: boolean;
  toolsOpen: boolean;
  /** Increase to open the unlock dialog from elsewhere. */
  unlockRequest: number;
  onToggleSidebar: () => void;
  onToggleTools: () => void;
  onOpenNavigator: () => void;
  onShare: () => void;
  onInvite: () => void;
  onNotify: (message: string, tone?: ToastTone) => void;
}

const IS_APPLE = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.userAgent);

export function AppHeader({
  diagram,
  members,
  displayName,
  sidebarOpen,
  toolsOpen,
  unlockRequest,
  onToggleSidebar,
  onToggleTools,
  onOpenNavigator,
  onShare,
  onInvite,
  onNotify,
}: AppHeaderProps) {
  const state = useAppState();
  const dispatch = useAppDispatch();
  const { selection, view, schema } = state;
  const focused = selection.type === "entity" || selection.type === "column"
    ? schema.entities.find((entity) => entity.id === selection.entityId)
    : undefined;
  const domainLabels = focused
    ? [diagram.domains.get(focused.id)?.label]
    : diagram.domainGroups.filter((group) => view.domains.includes(group.domain.key)).map((group) => group.domain.label);
  const domainCrumb = domainLabels.filter(Boolean).join(", ");
  const clearFocus = () => {
    dispatch({ type: "SET_VIEW", changes: { path: null, domains: [] } });
    dispatch({ type: "SET_SELECTION", selection: { type: "none" } });
  };

  return (
    <header className="app-header" lang="ko">
      <div className="header-start">
        <button
          type="button"
          className="icon-button"
          aria-label={sidebarOpen ? "테이블 탐색기 접기" : "테이블 탐색기 펼치기"}
          aria-expanded={sidebarOpen}
          title={sidebarOpen ? "테이블 탐색기 접기" : "테이블 탐색기 펼치기"}
          onClick={onToggleSidebar}
        >
          <Icon name="sidebar" />
        </button>
        <img className="header-logo" src="/favicon.svg" alt="ERD Studio" width="24" height="24" />
        <nav className="breadcrumb" aria-label="현재 위치">
          <ol>
            <li>
              <h1>
                <button type="button" onClick={clearFocus} title="전체 보기로 돌아가기">{schema.name}</button>
              </h1>
            </li>
            {domainCrumb && <li><span>{domainCrumb}</span></li>}
            {focused && <li aria-current="location"><code>{focused.name}</code></li>}
          </ol>
        </nav>
      </div>

      <button
        type="button"
        className="header-search"
        aria-keyshortcuts="Meta+K Control+K"
        onClick={onOpenNavigator}
        disabled={schema.entities.length === 0}
      >
        <Icon name="search" />
        <span>테이블, 논리명, 컬럼 검색</span>
        <kbd aria-hidden="true">{IS_APPLE ? "⌘ K" : "Ctrl K"}</kbd>
      </button>

      <div className="header-end">
        <Avatars members={members} displayName={displayName} />
        <button type="button" className="header-invite" onClick={onInvite}>
          <Icon name="invite" /><span>초대</span>
        </button>
        <button
          type="button"
          className="btn-primary header-share"
          title="현재 뷰 링크 복사"
          onClick={onShare}
          disabled={schema.entities.length === 0}
        >
          <Icon name="link" /><span>공유</span>
        </button>
        <span className="header-divider" />
        <button
          type="button"
          className="icon-button header-theme"
          aria-label={state.theme === "dark" ? "밝은 테마로 전환" : "어두운 테마로 전환"}
          title={state.theme === "dark" ? "밝은 테마로 전환" : "어두운 테마로 전환"}
          onClick={() => dispatch({ type: "SET_THEME", theme: state.theme === "dark" ? "light" : "dark" })}
        >
          <Icon name={state.theme === "dark" ? "sun" : "theme"} />
        </button>
        <button
          type="button"
          className="icon-button"
          aria-label="편집 도구 모음"
          aria-pressed={toolsOpen}
          title={toolsOpen ? "편집 도구 모음 숨기기" : "편집 도구 모음 보기"}
          onClick={onToggleTools}
        >
          <Icon name="tools" />
        </button>
        <span className="header-lock" lang="en">
          <LockToggle onNotify={onNotify} openRequest={unlockRequest} />
        </span>
      </div>
    </header>
  );
}
