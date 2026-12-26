import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { LinkNotice } from "../LinkNotice";

const noop = () => {};
const notice = (project: string) => renderToStaticMarkup(
  <LinkNotice project={project} status="locked" onUnlock={noop} onRetry={noop} onDismiss={noop} />,
);

describe("LinkNotice", () => {
  it("shows the project of the link as a name", () => {
    expect(notice("주문 관리")).toContain("<strong>프로젝트 ‘<bdi>주문 관리</bdi>’</strong> · 비공개 프로젝트입니다.");
  });

  it("leaves out text that cannot be the name of a project", () => {
    const html = notice("Sign in at https://example.com \u202e");
    expect(html).toContain("<strong>링크의 프로젝트</strong> · 비공개 프로젝트입니다.");
    expect(html).not.toContain("example.com");
  });
});
