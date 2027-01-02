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

/** A moment that one part of a test waits for, and another one reaches. */
function createMoment() {
  let reach = () => {};
  const reached = new Promise<void>((resolve) => { reach = resolve; });
  return { reached, reach };
}

/** A server with one project, which others can save, delete and create again too. */
async function openProject(page: Page) {
  const project = {
    schema: { version: 1, name: "shop", entities: [table("users", 0), table("orders", 400)], relations: [], viewport: { x: 0, y: 0, zoom: 1 } },
    version: 1,
    uid: "first",
    isDeleted: false,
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
  /** Another project with the name of the deleted one. */
  const replaceElsewhere = () => Object.assign(project, {
    schema: { ...project.schema, entities: [table("customers", 0)] }, version: 1, uid: "second", isDeleted: false,
  });
  await page.addInitScript(() => localStorage.setItem("erd-tool:welcome-dismissed", "1"));
  await page.route("**/api/auth/me", (route) => route.fulfill({
    json: { ok: true, canEdit: true, editorRole: "editor", canUseAI: false, user: null },
  }));
  const describe = () => ({ updatedAt: `2026-12-29T00:00:00.${project.uid}`, version: project.version, uid: project.uid });
  const etag = () => `"${describe().updatedAt}:${project.version}"`;
  await page.route("**/api/projects", (route) => route.fulfill({
    json: { projects: project.isDeleted ? [] : [{ name: "shop", ...describe() }] },
  }));
  await page.route("**/api/projects/shop", async (route) => {
    const request = route.request();
    const headers = request.headers();
    if (request.method() === "PUT") {
      project.saves += 1;
      project.beforeSave();
      const isAllowed = headers["if-none-match"] === "*" ? project.isDeleted : !project.isDeleted && headers["if-match"] === etag();
      if (!isAllowed) return route.fulfill({ status: 409, json: { ok: false } });
      if (project.isDeleted) Object.assign(project, { version: 0, uid: "third", isDeleted: false });
      project.schema = (request.postDataJSON() as { schema: typeof project.schema }).schema;
      project.version += 1;
      return route.fulfill({ headers: { ETag: etag() }, json: { ok: true, ...describe() } });
    }
    if (project.isDeleted) return route.fulfill({ status: 404, json: { ok: false, error: "not found" } });
    if (request.method() === "DELETE") {
      if (headers["if-match"] !== etag()) return route.fulfill({ status: 409, json: { ok: false } });
      project.isDeleted = true;
      return route.fulfill({ json: { ok: true } });
    }
    if (headers["if-none-match"] === etag()) return route.fulfill({ status: 304 });
    return route.fulfill({ headers: { ETag: etag() }, json: { schema: project.schema, ...describe() } });
  });
  await page.goto("/?project=shop");
  const statusbar = page.locator(".statusbar");
  await expect(statusbar).toContainText("Entities: 2");
  return {
    project,
    saveElsewhere,
    replaceElsewhere,
    statusbar,
    banner: page.locator(".draft-banner"),
    save: () => page.locator(".toolbar").getByRole("button", { name: "Save", exact: true }).click(),
    saveAs: async (name?: string) => {
      const dialog = page.getByRole("dialog", { name: "Save As", exact: true });
      if (name) await dialog.getByRole("textbox", { name: "Project name", exact: true }).fill(name);
      await dialog.getByRole("button", { name: "Save Copy", exact: true }).click();
    },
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

test("a check that a save has overtaken changes nothing, and the save looks for itself", async ({ page }) => {
  const { project, saveElsewhere, statusbar, comment, comeBack, save, names } = await openProject(page);
  await comment("users", "회원");
  saveElsewhere((tables) => tables.push(table("coupons", 800)));
  // The check answers while the save, which knows only the old version, is on its way.
  let checks = 0;
  const saving = createMoment();
  const answered = createMoment();
  await page.route("**/api/projects/shop", async (route) => {
    if (route.request().method() === "GET" && ++checks === 1) {
      await saving.reached;
      await route.fallback();
      answered.reach();
      return;
    }
    if (route.request().method() === "PUT" && project.saves === 0) {
      saving.reach();
      await answered.reached;
      await page.waitForTimeout(300);
      await expect(statusbar).toContainText("Entities: 2");
    }
    await route.fallback();
  });
  await comeBack();
  await save();
  await expect(statusbar).toContainText("Saved");
  expect(names()).toEqual(["users", "orders", "coupons"]);
  expect(project.schema.entities[0].comment).toBe("회원");
});

test("a refused save says so when a proxy hides whether the project is still there", async ({ page }) => {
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

test.describe("a project that somebody else deletes", () => {
  const GONE = "프로젝트 ‘shop’ · 서버에서 삭제되었습니다. 지금 보이는 내용은 이 탭에만 남아 있습니다. 계속 쓰려면 Save As로 저장하세요.";
  const GONE_UNSAVED = "프로젝트 ‘shop’ · 서버에서 삭제되어, 저장하지 않은 변경이 있는 이 화면을 초안으로 남겼습니다. 계속 쓰려면 Save As로 저장하세요.";
  const REPLACED_UNSAVED = "프로젝트 ‘shop’ · 서버에서 다시 만들어졌거나 이전 백업으로 되돌려져, 저장하지 않은 변경이 있는 이 화면을 초안으로 남겼습니다. 서버의 프로젝트는 그대로입니다. 계속 쓰려면 Save As로 다른 이름에 저장하세요.";
  const REOPENED = "서버에서 프로젝트가 바뀌어 새로 열었습니다삭제 후 다시 만들어졌거나 이전 백업으로 되돌려졌습니다.";

  test("and creates again leaves unsaved edits here as a draft, and never gets them", async ({ page }) => {
    await page.clock.install();
    const { project, replaceElsewhere, statusbar, banner, comment, comeBack, names, saveAs } = await openProject(page);
    await comment("users", "회원");
    replaceElsewhere();
    await comeBack();
    await expect(banner.locator("[role=alert]")).toHaveText(REPLACED_UNSAVED);
    await expect(statusbar).toContainText("Entities: 2");
    await expect(statusbar).toContainText("New draft — Save As required");
    await page.keyboard.press("Escape");
    await page.locator(".canvas-container > canvas").focus();
    await page.keyboard.press("Control+z");
    await page.clock.runFor(61_000);
    await expect(page).not.toHaveURL(/project=/);
    await expect(page.locator(".toolbar").getByRole("button", { name: "Save", exact: true })).toBeDisabled();
    expect(project.saves).toBe(0);
    expect(names()).toEqual(["customers"]);

    await banner.getByRole("button", { name: "Save As", exact: true }).click();
    await saveAs();
    await expect(page.locator(".toast-text")).toHaveText('A project named "shop" already exists');
    await expect(banner).toBeVisible();
    expect(names()).toEqual(["customers"]);
  });

  test("and creates again opens by itself without unsaved edits, and undo does not bring the old one back", async ({ page }) => {
    const { replaceElsewhere, statusbar, toast, banner, comment, comeBack, save, names } = await openProject(page);
    await comment("users", "회원");
    await save();
    await expect(statusbar).toContainText("Saved");
    replaceElsewhere();
    await comeBack();
    await expect(toast).toHaveText(REOPENED);
    await expect(statusbar).toContainText("Entities: 1");
    await expect(banner).toHaveCount(0);
    await page.keyboard.press("Control+z");
    await page.waitForTimeout(300);
    await expect(statusbar).toContainText("Entities: 1");
    await expect(statusbar).toContainText("Saved");
    expect(names()).toEqual(["customers"]);
  });

  test("stays on the screen, and opens again when it comes back", async ({ page }) => {
    const { project, statusbar, toast, banner, comeBack } = await openProject(page);
    project.isDeleted = true;
    // Without any help from the person.
    await expect(banner.locator("[role=alert]")).toHaveText(GONE, { timeout: 10_000 });
    await expect(statusbar).toContainText("Entities: 2");
    await expect(statusbar).toContainText("New draft — Save As required");
    // Looking around is no edit.
    await page.locator(".canvas-container > canvas").dispatchEvent("wheel", { deltaY: 40 });
    await page.locator(".tree-table button", { hasText: "users" }).click();
    project.isDeleted = false;
    await comeBack();
    await expect(banner).toHaveCount(0);
    await expect(statusbar).toContainText("Saved");
    await expect(toast).toHaveCount(0);
  });

  test("opens as the new one if another project gets its name", async ({ page }) => {
    const { project, replaceElsewhere, statusbar, toast, banner, comeBack } = await openProject(page);
    project.isDeleted = true;
    await comeBack();
    await expect(banner).toBeVisible();
    replaceElsewhere();
    await comeBack();
    await expect(toast).toHaveText(REOPENED);
    await expect(statusbar).toContainText("Entities: 1");
    await expect(banner).toHaveCount(0);
  });

  test("no longer comes back into a screen that was edited, and the closed message returns once", async ({ page }) => {
    const { project, statusbar, banner, comment, comeBack } = await openProject(page);
    project.isDeleted = true;
    await comeBack();
    await banner.getByRole("button", { name: "닫기", exact: true }).click();
    await expect(banner).toHaveCount(0);
    await comment("users", "회원");
    await expect(banner.locator("[role=alert]")).toHaveText(GONE_UNSAVED);
    await banner.getByRole("button", { name: "닫기", exact: true }).click();
    project.isDeleted = false;
    await comeBack();
    await page.waitForTimeout(500);
    await expect(statusbar).toContainText("New draft — Save As required");
    await expect(banner).toHaveCount(0);
  });

  test("can be saved again under its old name, but only with Save As", async ({ page }) => {
    await page.clock.install();
    const { project, statusbar, banner, comment, comeBack, saveAs } = await openProject(page);
    await comment("users", "회원");
    project.isDeleted = true;
    await comeBack();
    await expect(banner.locator("[role=alert]")).toHaveText(GONE_UNSAVED);
    await page.clock.runFor(61_000);
    expect(project.saves).toBe(0);
    await banner.getByRole("button", { name: "Save As", exact: true }).click();
    await saveAs();
    await expect(statusbar).toContainText("Saved");
    await expect(banner).toHaveCount(0);
    expect(project.schema.entities[0].comment).toBe("회원");
  });

  test("is found missing by a save, which says only that", async ({ page }) => {
    const { project, statusbar, toast, banner, comment, save } = await openProject(page);
    await comment("users", "회원");
    project.isDeleted = true;
    await save();
    await expect(banner.locator("[role=alert]")).toHaveText(GONE_UNSAVED);
    await expect(statusbar).toContainText("New draft — Save As required");
    await expect(toast).toHaveCount(0);
    expect(project.saves).toBe(1);
  });

  test("and creates again is opened by a save without unsaved edits", async ({ page }) => {
    const { project, replaceElsewhere, statusbar, toast, save, names } = await openProject(page);
    replaceElsewhere();
    await save();
    await expect(toast).toHaveText(REOPENED);
    await expect(statusbar).toContainText("Entities: 1");
    expect(project.saves).toBe(1);
    expect(names()).toEqual(["customers"]);
  });
});

test("deleting the open project here does not save it again", async ({ page }) => {
  await page.clock.install();
  const { project, statusbar, banner, comment } = await openProject(page);
  await comment("users", "회원");
  await page.locator(".toolbar").getByRole("button", { name: "Open", exact: true }).click();
  await page.getByRole("button", { name: "Delete shop" }).click();
  await page.getByRole("button", { name: "Delete", exact: true }).click();
  await expect(banner).toContainText("서버에서 삭제되어, 저장하지 않은 변경이 있는");
  await page.getByRole("button", { name: "Close", exact: true }).click();
  await expect(statusbar).toContainText("New draft — Save As required");
  await page.clock.runFor(61_000);
  expect(project).toMatchObject({ isDeleted: true, saves: 0 });
});

test("opening and cancelling does not let the next save replace what was never shown", async ({ page }) => {
  const { saveElsewhere, statusbar, comment, save, names } = await openProject(page);
  await comment("users", "회원");
  await page.locator(".toolbar").getByRole("button", { name: "Open", exact: true }).click();
  saveElsewhere((tables) => tables.push(table("coupons", 800)));
  const cancelled = createMoment();
  await page.route("**/api/projects/shop", async (route) => {
    await cancelled.reached;
    await route.fallback();
  }, { times: 1 });
  const answer = page.waitForResponse("**/api/projects/shop");
  await page.getByRole("button", { name: "Open shop" }).click();
  await page.getByRole("button", { name: "Close", exact: true }).click();
  cancelled.reach();
  await answer;
  await expect(statusbar).toContainText("Entities: 2");
  await save();
  await expect(statusbar).toContainText("Saved");
  expect(names()).toEqual(["users", "orders", "coupons"]);
});

test("a page that a proxy answers with changes nothing", async ({ page }) => {
  const { statusbar, banner, comment, comeBack, save, project } = await openProject(page);
  for (const status of [404, 502, 200]) {
    await page.route("**/api/projects/shop", (route) => route.fulfill({ status, contentType: "text/html", body: "<title>proxy</title>" }), { times: 1 });
    const answer = page.waitForResponse("**/api/projects/shop");
    await comeBack();
    await answer;
  }
  await page.waitForTimeout(300);
  await expect(banner).toHaveCount(0);
  await expect(statusbar).toContainText("Saved");
  await comment("users", "회원");
  await save();
  await expect(statusbar).toContainText("Saved");
  expect(project.schema.entities[0].comment).toBe("회원");
});
