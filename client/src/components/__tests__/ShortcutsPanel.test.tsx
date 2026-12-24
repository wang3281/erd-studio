import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { ShortcutsPanel } from "../ShortcutsPanel";

describe("ShortcutsPanel", () => {
  it("renders Find entity (Cmd/Ctrl + K) alongside existing shortcuts when open", () => {
    const html = renderToStaticMarkup(<ShortcutsPanel open onClose={() => {}} />);

    expect(html).toContain("Keyboard Shortcuts");
    expect(html).toContain("Find entity");
    expect(html).toContain("Cmd/Ctrl + K");
    expect(html).toContain("Save As");
    expect(html).toContain("Cmd/Ctrl + Shift + S");
    expect(html).toContain("Undo");
    expect(html).toContain("Cmd/Ctrl + Z");
  });

  it("renders nothing when closed", () => {
    expect(renderToStaticMarkup(<ShortcutsPanel open={false} onClose={() => {}} />)).toBe("");
  });
});
