import { expect, test, type Page } from "@playwright/test";

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("erd-tool:welcome-dismissed", "1"));
});

const answer = (body: unknown) => ({ contentType: "application/json", body: JSON.stringify(body) });

async function serveSession(page: Page) {
  await page.route("**/api/auth/me", (route) => route.fulfill(answer({ ok: true, canEdit: true, editorRole: "editor" })));
}

test("a link asks for its project before the app has arrived, and only once", async ({ page }) => {
  await serveSession(page);
  let projectRequests = 0;
  await page.route("**/api/projects/shop", (route) => {
    projectRequests += 1;
    const column = { id: "c1", name: "id", type: "INT", nullable: false, isPrimaryKey: true, isForeignKey: false };
    const entity = { id: "e1", name: "orders", columns: [column], position: { x: 0, y: 0 }, width: 200, height: 80 };
    const schema = { version: 1, name: "shop", entities: [entity], relations: [], viewport: { x: 0, y: 0, zoom: 1 } };
    return route.fulfill(answer({ schema, updatedAt: "2026-01-01T00:00:00.000Z", version: 1 }));
  });
  // The app is held back until the project has been asked for.
  const asked = page.waitForRequest("**/api/projects/shop");
  await page.route("**/src/App.tsx*", async (route) => {
    await asked;
    await route.continue();
  });

  await page.goto("/?project=shop");
  await expect(page.getByRole("status").filter({ hasText: "Entities:" })).toContainText("Entities: 1");
  expect(projectRequests).toBe(1);
});

test("a dialog whose code cannot be loaded says so, and opens on the next try", async ({ page }) => {
  await serveSession(page);
  const code = "**/src/components/DDLImportModal.tsx*";
  let requests = 0;
  await page.route(code, (route) => {
    requests += 1;
    return route.fulfill({ status: 404 });
  });
  await page.goto("/");
  const open = page.locator(".toolbar").getByRole("button", { name: "DDL Import" });
  const dialog = page.getByRole("dialog", { name: "Import DDL" });

  await open.click();
  await expect(dialog.getByRole("alert")).toContainText("could not be loaded");
  await expect(dialog.getByRole("button", { name: "Reload Page" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(open).toBeFocused();

  // A retry that fails too leaves the focus in the dialog, where Escape works.
  await open.click();
  await expect(dialog.getByRole("alert")).toBeVisible();
  const requestsBefore = requests;
  await dialog.getByRole("button", { name: "Try Again" }).press("Enter");
  await expect.poll(() => requests).toBeGreaterThan(requestsBefore);
  await expect(dialog.getByRole("alert")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);

  await open.click();
  await expect(dialog.getByRole("alert")).toBeVisible();
  await page.unroute(code);
  await dialog.getByRole("button", { name: "Try Again" }).click();
  await expect(dialog.getByRole("textbox", { name: "DDL input" })).toBeVisible();

  // Nothing of the stand-in is left behind: the page is usable again, and the focus is where it was.
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(open).toBeFocused();
  await expect(page.locator("[inert]")).toHaveCount(0);
});

test("the code of a dialog is fetched before anyone opens it", async ({ page }) => {
  await serveSession(page);
  const code = page.waitForRequest("**/src/components/DDLImportModal.tsx*");
  await page.goto("/");
  await code;
  await expect(page.getByRole("dialog")).toHaveCount(0);
});
