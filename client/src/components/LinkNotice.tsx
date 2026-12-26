import { projectNameFromLink } from "../core/share/linkText";

export type LinkStatus = "loading" | "locked" | "missing" | "failed" | "offline";

const MESSAGES: Record<LinkStatus, string> = {
  loading: "프로젝트를 불러오는 중입니다.",
  locked: "비공개 프로젝트입니다. 팀 비밀번호로 잠금을 풀면 바로 열립니다.",
  missing: "서버에 이 이름의 프로젝트가 없습니다. 이름이 바뀌었거나 삭제되었을 수 있습니다.",
  failed: "프로젝트를 불러오지 못했습니다. 잠시 후 다시 시도하세요.",
  offline: "서버에 연결할 수 없어 공유된 프로젝트를 열지 못했습니다.",
};

/** Shown while a shared link names a project that is not open yet. */
export function LinkNotice({
  project,
  status,
  onUnlock,
  onRetry,
  onDismiss,
}: {
  project: string;
  status: LinkStatus;
  onUnlock: () => void;
  onRetry: () => void;
  onDismiss: () => void;
}) {
  const name = projectNameFromLink(project);
  return (
    <section className="draft-banner" aria-label="공유 링크" lang="ko">
      <p className="draft-banner-message" role={status === "loading" ? undefined : "alert"}>
        <strong>{name === null ? "링크의 프로젝트" : <>프로젝트 ‘<bdi>{name}</bdi>’</>}</strong> · {MESSAGES[status]}
      </p>
      {status !== "loading" && (
        <div className="draft-banner-actions">
          <button type="button" onClick={onDismiss}>닫기</button>
          {status === "locked" && <button type="button" className="btn-primary" onClick={onUnlock}>잠금 풀기</button>}
          {status === "failed" && <button type="button" className="btn-primary" onClick={onRetry}>다시 시도</button>}
        </div>
      )}
    </section>
  );
}
