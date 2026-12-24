import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { AppDispatchContext, AppStateContext } from "../../state/context";
import { createInitialState } from "../../state/reducer";
import { createEntity } from "../../core/model/factory";
import { Toolbar } from "../Toolbar";

function renderToolbar(overrides = {}): string {
  return renderToStaticMarkup(
    <AppStateContext.Provider value={{ ...createInitialState(), isEditor: true, ...overrides }}>
      <AppDispatchContext.Provider value={() => {}}>
        <Toolbar />
      </AppDispatchContext.Provider>
    </AppStateContext.Provider>,
  );
}

describe("Toolbar accessibility", () => {
  it.each([
    [{ isEditor: false, isAdmin: false }, "Read only", "unlock for editing"],
    [{ isEditor: true, isAdmin: false }, "Editing", "switch to read-only mode"],
    [{ isEditor: true, isAdmin: true }, "Admin", "switch to read-only mode"],
  ])("includes the visible lock status and action in its accessible name: %s", (state, label, action) => {
    const html = renderToolbar(state);

    expect(html).toContain(`aria-label="${label} — ${action}"`);
    expect(html).toContain(`>${label}</button>`);
  });

  it("exposes toggle state without marking ordinary action buttons as toggles", () => {
    const html = renderToolbar();

    expect(html).toMatch(/<button[^>]*aria-label="Inferred"[^>]*aria-pressed="false"/);
    expect(html).toMatch(/<button[^>]*aria-label="1:N"[^>]*aria-pressed="false"/);
    expect(html).toMatch(/<button[^>]*aria-label="Theme"[^>]*aria-pressed="false"/);
    expect(html).not.toMatch(/<button[^>]*aria-label="Add Entity"[^>]*aria-pressed=/);
  });

  it("offers sign out only when an OAuth session is present", () => {
    expect(renderToolbar({ authUserEmail: "user@example.com" })).toContain('aria-label="Sign Out"');
    expect(renderToolbar()).not.toContain('aria-label="Sign Out"');
  });

  it("does not offer another OAuth login when the signed-in account lacks AI access", () => {
    const initial = createInitialState();
    const html = renderToolbar({
      authUserEmail: "user@example.com",
      canUseAI: false,
      aiAccessStatus: "disabled",
      schema: {
        ...initial.schema,
        entities: [createEntity({ name: "users" }), createEntity({ name: "orders" })],
      },
    });

    expect(html).toMatch(/<button(?=[^>]*aria-label="AI Infer")(?=[^>]*disabled)[^>]*>/);
    expect(html).toContain("AI access is not enabled for this account");
  });

  it("requires Save As before a new draft can use Save", () => {
    const initial = createInitialState();
    const html = renderToolbar({
      persistence: {
        ...initial.persistence,
        serverReachable: true,
        hasPersistedProject: false,
      },
    });

    expect(html).toMatch(/<button(?=[^>]*aria-label="Save")(?=[^>]*disabled)[^>]*>/);
    expect(html).toContain("New drafts require Save As");
    expect(html).toMatch(/<button(?=[^>]*aria-label="Save As")(?![^>]*disabled)[^>]*>/);
  });

  it("renders cleanly with optional onNotify and gates Import button by edit permission", () => {
    const editableHtml = renderToStaticMarkup(
      <AppStateContext.Provider value={{ ...createInitialState(), isEditor: true }}>
        <AppDispatchContext.Provider value={() => {}}>
          <Toolbar onNotify={() => {}} />
        </AppDispatchContext.Provider>
      </AppStateContext.Provider>,
    );
    expect(editableHtml).toMatch(/<button(?=[^>]*aria-label="Import")(?![^>]*disabled)[^>]*>/);

    const readOnlyHtml = renderToStaticMarkup(
      <AppStateContext.Provider value={{ ...createInitialState(), isEditor: false }}>
        <AppDispatchContext.Provider value={() => {}}>
          <Toolbar onNotify={() => {}} />
        </AppDispatchContext.Provider>
      </AppStateContext.Provider>,
    );
    expect(readOnlyHtml).toMatch(/<button(?=[^>]*aria-label="Import")(?=[^>]*disabled)[^>]*>/);
  });
});
