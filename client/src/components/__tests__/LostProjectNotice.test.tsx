import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { LostProjectNotice } from "../LostProjectNotice";

type Props = Parameters<typeof LostProjectNotice>[0];
const noop = () => {};
const notice = (props: Partial<Props>) => renderToStaticMarkup(
  <LostProjectNotice name="주문 관리" reason="gone" isUnsaved={false} canEdit canSave onSaveAs={noop} onDismiss={noop} {...props} />,
);

describe("LostProjectNotice", () => {
  it("offers Save As only to people who can save", () => {
    expect(notice({})).toContain("<strong>프로젝트 ‘<bdi>주문 관리</bdi>’</strong> · 서버에서 삭제되었습니다. 지금 보이는 내용은 이 탭에만 남아 있습니다. 계속 쓰려면 Save As로 저장하세요.</p>");
    expect(notice({})).toContain(">Save As</button>");
    expect(notice({ canSave: false })).not.toContain(">Save As</button>");
    const viewer = notice({ canEdit: false, canSave: false });
    expect(viewer).toContain("이 탭에만 남아 있습니다.</p>");
    expect(viewer).toContain(">닫기</button>");
  });

  it("says what became of unsaved edits", () => {
    expect(notice({ isUnsaved: true })).toContain("서버에서 삭제되어, 저장하지 않은 변경이 있는 이 화면을 초안으로 남겼습니다. 계속 쓰려면 Save As로 저장하세요.");
    expect(notice({ isUnsaved: true, reason: "replaced" })).toContain("서버의 프로젝트는 그대로입니다. 계속 쓰려면 Save As로 다른 이름에 저장하세요.");
  });
});
