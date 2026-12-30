import { expect, test, type Page } from "@playwright/test";

interface Table {
  id: string;
  name: string;
  comment?: string;
  position: { x: number; y: number };
  width: number;
  height: number;
  columns: Array<{ id: string; name: string; type: string; nullable: boolean; isPrimaryKey: boolean; isForeignKey: boolean }>;
}

const table = (name: string, x: number): Table => ({
  id: name,
  name,
  position: { x, y: 0 },
  width: 220,
  height: 64,
  columns: [{ id: `${name}_id`, name: "id", type: "BIGINT", nullable: false, isPrimaryKey: true, isForeignKey: false }],
});

/** A server with one project, which others can save too. */
async function openProject(page: Page) {
  const project = {
    schema: { version: 1, name: "shop", entities: [table("users", 0), table("orders", 400)], relations: [], viewport: { x: 0, y: 0, zoom: 1 } },
    version: 1,
    saves: 0,
    beforeSave: () => {},
  };
  /** As an AI or a teammate would. */
  const saveElsewhere = (change: (tables: Table[]) => void) => {
    const schema = structuredClone(project.schema);
    change(schema.entities);
    project.schema = schema;
    project.version += 1;
  };
  await page.addInitScript(() => localStorage.setItem("erd-tool:welcome-dismissed", "1"));
  await page.route("**/api/auth/me", (route) => route.fulfill({
    json: { ok: true, canEdit: true, editorRole: "editor", canUseAI: false, user: null },
  }));
  await page.route("**/api/projects/shop", async (route) => {
    const request = route.request();
    const etag = () => `"${project.version}"`;
    if (request.method() === "PUT") {
      project.saves += 1;
      project.beforeSave();
      if (request.headers()["if-match"] !== etag()) return route.fulfill({ status: 409, json: { ok: false } });
      project.schema = (request.postDataJSON() as { schema: typeof project.schema }).schema;
      project.version += 1;
      return route.fulfill({ headers: { ETag: etag() }, json: { ok: true, updatedAt: "2026-12-29T00:00:00.000Z" } });
    }
    if (request.headers()["if-none-match"] === etag()) return route.fulfill({ status: 304 });
    return route.fulfill({ headers: { ETag: etag() }, json: { schema: project.schema, updatedAt: "2026-12-29T00:00:00.000Z" } });
  });
  await page.goto("/?project=shop");
  const statusbar = page.locator(".statusbar");
  await expect(statusbar).toContainText("Entities: 2");
  return {
    project,
    saveElsewhere,
    statusbar,
    toast: page.locator(".toast-text"),
    names: () => project.schema.entities.map(({ name }) => name),
    /** Coming back to the tab asks at once, instead of within 5 seconds. */
    comeBack: () => page.evaluate(() => document.dispatchEvent(new Event("visibilitychange"))),
    comment: async (tableName: string, text: string) => {
      await page.locator(".tree-table button", { hasText: tableName }).click();
      await page.getByRole("tab", { name: "편집", exact: true }).click();
      await page.getByLabel(/^Comment/).first().fill(text);
    },
  };
}

test("what somebody else saves appears in the open project, and undo takes it back", async ({ page }) => {
  const { saveElsewhere, statusbar, toast } = await openProject(page);
  saveElsewhere((tables) => {
    tables[1].comment = "주문";
    tables.push(table("coupons", 800));
  });
  // Without any help from the person.
  await expect(statusbar).toContainText("Entities: 3", { timeout: 10_000 });
  await expect(toast).toContainText("다른 곳에서 바뀐 내용을 반영했습니다");
  await expect(toast).toContainText("추가 coupons · 변경 orders");
  await expect(statusbar).toContainText("Saved");

  await page.keyboard.press("Control+z");
  await expect(statusbar).toContainText("Entities: 2");
  await expect(statusbar).toContainText("Unsaved changes");
});

test("a save keeps what somebody else saved in the meantime", async ({ page }) => {
  const { project, saveElsewhere, statusbar, comment, names } = await openProject(page);
  await comment("users", "회원");
  await expect(statusbar).toContainText("Unsaved changes");
  saveElsewhere((tables) => {
    tables[0].columns[0].type = "UUID";
    tables.push(table("coupons", 800));
  });
  // And once more between the look at their changes and the second try.
  project.beforeSave = () => {
    if (project.saves === 2) saveElsewhere((tables) => tables.push(table("refunds", 1200)));
  };
  await page.locator(".toolbar").getByRole("button", { name: "Save", exact: true }).click();
  await expect(statusbar).toContainText("Entities: 4");
  await expect(statusbar).toContainText("Saved");
  expect(project.saves).toBe(3);
  expect(names()).toEqual(["users", "orders", "coupons", "refunds"]);
  expect(project.schema.entities[0]).toMatchObject({ comment: "회원", columns: [{ type: "UUID" }] });
});

test("a save uses what a check of the server has just brought", async ({ page }) => {
  const { project, saveElsewhere, statusbar, comment, comeBack, names } = await openProject(page);
  await comment("users", "회원");
  saveElsewhere((tables) => tables.push(table("coupons", 800)));
  // The check answers while the save, which knows only the old version, is on its way.
  await page.route("**/api/projects/shop", async (route) => {
    if (route.request().method() === "PUT" && project.saves === 0) await expect(statusbar).toContainText("Entities: 3");
    await route.fallback();
  });
  await comeBack();
  await page.locator(".toolbar").getByRole("button", { name: "Save", exact: true }).click();
  await expect(statusbar).toContainText("Saved");
  expect(names()).toEqual(["users", "orders", "coupons"]);
  expect(project.schema.entities[0].comment).toBe("회원");
});

test("a deleted project is not saved again without a word", async ({ page }) => {
  const { statusbar, comment, toast } = await openProject(page);
  await comment("users", "회원");
  await page.route("**/api/projects/shop", (route) =>
    route.fulfill({ status: route.request().method() === "PUT" ? 409 : 404, json: { ok: false } }));
  await page.locator(".toolbar").getByRole("button", { name: "Save", exact: true }).click();
  await expect(toast).toContainText("Save conflict");
  await expect(statusbar).toContainText("Save failed");
});

test("the diagram stands still under a preview, and follows when it is closed", async ({ page }) => {
  const { saveElsewhere, statusbar, comeBack } = await openProject(page);
  await page.getByRole("button", { name: "DDL Import", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Import DDL", exact: true });
  await expect(dialog).toBeVisible();
  saveElsewhere((tables) => tables.push(table("coupons", 800)));
  await comeBack();
  await page.waitForTimeout(500);
  await expect(statusbar).toContainText("Entities: 2");
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await comeBack();
  await expect(statusbar).toContainText("Entities: 3");
});

test("a table that only moved elsewhere moves here without a message", async ({ page }) => {
  const { saveElsewhere, statusbar, toast, comeBack } = await openProject(page);
  const answer = page.waitForResponse((response) => response.url().endsWith("/api/projects/shop") && response.status() === 200);
  saveElsewhere((tables) => { tables[1].position = { x: 900, y: 300 }; });
  await comeBack();
  await answer;
  await page.waitForTimeout(300);
  await expect(toast).toHaveCount(0);
  await expect(statusbar).toContainText("Saved");
});

test("unsaved changes are saved by themselves, together with what somebody else saved", async ({ page }) => {
  await page.clock.install();
  const { project, saveElsewhere, statusbar, names, comment } = await openProject(page);
  await comment("users", "Mine");
  saveElsewhere((tables) => tables.push(table("coupons", 800)));
  await page.clock.runFor(31_000);
  await expect(statusbar).toContainText("Saved");
  expect(names()).toEqual(["users", "orders", "coupons"]);
  expect(project.schema.entities[0].comment).toBe("Mine");
});
