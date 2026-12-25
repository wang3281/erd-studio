import { useState } from "react";
import { MAX_DISPLAY_NAME_LENGTH } from "../state/preferences";
import { ModalFrame } from "./ModalFrame";

export function InviteDialog({
  link,
  displayName,
  onCopy,
  onSaveDisplayName,
  onClose,
}: {
  /** Null while the diagram has not been saved to the server. */
  link: string | null;
  displayName: string;
  onCopy: (link: string) => void;
  onSaveDisplayName: (name: string) => void;
  onClose: () => void;
}) {
  const [name, setName] = useState(displayName);
  const close = () => {
    if (name.trim() !== displayName) onSaveDisplayName(name.trim());
    onClose();
  };

  return (
    <ModalFrame ariaLabelledBy="invite-title" ariaDescribedBy="invite-description" className="modal-sm" onClose={close}>
      <form
        className="dialog-stack"
        lang="ko"
        onSubmit={(event) => {
          event.preventDefault();
          close();
        }}
      >
        <h2 id="invite-title">팀원 초대</h2>
        {link ? (
          <>
            <p id="invite-description" className="dialog-message">
              이 링크를 팀원에게 보내세요. 받는 사람은 이 서버에 접속할 수 있어야 하고, 비공개 프로젝트라면 팀 비밀번호로
              잠금을 풀어야 합니다. 비밀번호는 링크에 들어 있지 않으니 따로 전달하세요.
            </p>
            <div className="invite-link">
              <input readOnly value={link} aria-label="프로젝트 링크" onFocus={(event) => event.target.select()} />
              <button type="button" className="btn-primary" onClick={() => onCopy(link)}>복사</button>
            </div>
          </>
        ) : (
          <p id="invite-description" className="dialog-message">
            아직 이 브라우저에만 있는 초안이라 초대할 링크가 없습니다. 편집 도구 모음의 Save As로 서버에 저장하면
            팀원과 함께 볼 수 있습니다.
          </p>
        )}
        <label className="dialog-field">
          팀원에게 보일 내 이름
          <input
            type="text"
            value={name}
            maxLength={MAX_DISPLAY_NAME_LENGTH}
            placeholder="예: 김개발"
            autoComplete="nickname"
            onChange={(event) => setName(event.target.value)}
          />
        </label>
        <div className="modal-footer">
          <div className="modal-spacer" />
          <button type="submit">완료</button>
        </div>
      </form>
    </ModalFrame>
  );
}
