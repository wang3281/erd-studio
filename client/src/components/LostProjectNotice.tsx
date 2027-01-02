/** Shown while the screen holds a project that is no longer on the server. */
export function LostProjectNotice({
  name,
  reason,
  isUnsaved,
  canEdit,
  canSave,
  onSaveAs,
  onDismiss,
}: {
  name: string;
  /** Whether nothing has this name any more, or another project or an older backup has it. */
  reason: "gone" | "replaced";
  isUnsaved: boolean;
  canEdit: boolean;
  /** With the permission to edit, and while the server can be reached. */
  canSave: boolean;
  onSaveAs: () => void;
  onDismiss: () => void;
}) {
  const message = !isUnsaved
    ? `서버에서 삭제되었습니다. 지금 보이는 내용은 이 탭에만 남아 있습니다.${canEdit ? " 계속 쓰려면 Save As로 저장하세요." : ""}`
    : reason === "gone"
      ? "서버에서 삭제되어, 저장하지 않은 변경이 있는 이 화면을 초안으로 남겼습니다. 계속 쓰려면 Save As로 저장하세요."
      : "서버에서 다시 만들어졌거나 이전 백업으로 되돌려져, 저장하지 않은 변경이 있는 이 화면을 초안으로 남겼습니다. 서버의 프로젝트는 그대로입니다. 계속 쓰려면 Save As로 다른 이름에 저장하세요.";
  return (
    <section className="draft-banner" aria-label="서버에 없는 프로젝트" lang="ko">
      <p className="draft-banner-message" role="alert">
        <strong>프로젝트 ‘<bdi>{name}</bdi>’</strong> · {message}
      </p>
      <div className="draft-banner-actions">
        <button type="button" onClick={onDismiss}>닫기</button>
        {canSave && <button type="button" className="btn-primary" onClick={onSaveAs}>Save As</button>}
      </div>
    </section>
  );
}
