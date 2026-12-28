import { expect, test, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";

const SMALL_DDL = `
CREATE TABLE users (
  id BIGINT PRIMARY KEY,
  email VARCHAR(255) NOT NULL
);
CREATE TABLE orders (
  id BIGINT PRIMARY KEY,
  user_id BIGINT NOT NULL REFERENCES users(id)
);
`;

async function importSmallSchema(page: Page) {
  await page.getByRole("button", { name: "DDL Import", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Import DDL", exact: true });
  await dialog.getByRole("textbox", { name: "DDL input", exact: true }).fill(SMALL_DDL);
  await dialog.getByRole("radio", { name: "Replace current diagram", exact: true }).check();
  await dialog.getByRole("button", { name: "Import", exact: true }).click();
  await expect(page.getByRole("status")).toContainText("Entities: 2");
}

/** Names of the backed-up schemas with their tables, or null when there are none. */
async function readDraftSlot(page: Page): Promise<string[] | null> {
  return page.evaluate(() => new Promise<string[] | null>((resolve) => {
    const req = indexedDB.open("erd-studio", 1);
    req.onsuccess = () => {
      const db = req.result;
      const get = db.transaction("drafts", "readonly").objectStore("drafts").getAll();
      get.onsuccess = () => {
        db.close();
        const names = (get.result as Array<{ schemaJSON: string }>).map(({ schemaJSON }) => {
          const { entities } = JSON.parse(schemaJSON) as { entities: Array<{ name: string }> };
          return entities.map((entity) => entity.name).join(" ");
        });
        resolve(names.length > 0 ? names.sort() : null);
      };
      get.onerror = () => { db.close(); resolve(null); };
    };
    req.onerror = () => resolve(null);
  }));
}

test.beforeEach(async ({ context }) => {
  await context.addInitScript(() => {
    localStorage.setItem("erd-tool:welcome-dismissed", "1");
  });
});

test("offline edits survive a reload and can be restored", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("status")).toContainText("Local draft — kept in this browser");
  await expect(page.getByRole("region", { name: "Unsaved draft" })).toHaveCount(0);

  await importSmallSchema(page);
  await expect.poll(() => readDraftSlot(page), { timeout: 5_000 }).not.toBeNull();

  await page.reload();
  const banner = page.getByRole("region", { name: "Unsaved draft" });
  await expect(banner).toBeVisible();
  await expect(banner).toContainText("(2 tables)");
  // Nothing is restored until the user asks for it.
  await expect(page.getByRole("status")).toContainText("Entities: 0");

  const axe = await new AxeBuilder({ page }).include(".draft-banner").analyze();
  expect(axe.violations).toEqual([]);

  await banner.getByRole("button", { name: "Restore draft", exact: true }).click();
  await expect(banner).toHaveCount(0);
  await expect(page.getByRole("status")).toContainText("Entities: 2");
  await expect(page.getByRole("status")).toContainText("Relations: 1");

  // The restored draft is still unsaved work and keeps being backed up.
  await page.reload();
  await expect(page.getByRole("region", { name: "Unsaved draft" })).toContainText("(2 tables)");
});

test("discarding the offered draft removes it", async ({ page }) => {
  await page.goto("/");
  await importSmallSchema(page);
  await expect.poll(() => readDraftSlot(page), { timeout: 5_000 }).not.toBeNull();

  await page.reload();
  const banner = page.getByRole("region", { name: "Unsaved draft" });
  await banner.getByRole("button", { name: "Discard", exact: true }).click();
  await expect(banner).toHaveCount(0);
  await expect.poll(() => readDraftSlot(page), { timeout: 5_000 }).toBeNull();

  await page.reload();
  await expect(page.getByRole("status")).toContainText("Entities: 0");
  await expect(page.getByRole("region", { name: "Unsaved draft" })).toHaveCount(0);
});

test("a confirmed server save clears the browser draft", async ({ page }) => {
  let savedBody: unknown = null;
  await page.route("**/api/auth/me", (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ ok: true, canEdit: true, editorRole: "editor", canUseAI: false, user: null }),
  }));
  await page.route("**/api/projects/**", async (route) => {
    if (route.request().method() === "PUT") {
      savedBody = route.request().postDataJSON();
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        headers: { ETag: '"2026-11-01T13:00:00.000Z"' },
        body: JSON.stringify({ updatedAt: "2026-11-01T13:00:00.000Z" }),
      });
      return;
    }
    await route.fulfill({ status: 404, body: "{}" });
  });

  await page.goto("/");
  await expect(page.getByRole("status")).toContainText("New draft — Save As required");
  await importSmallSchema(page);
  await expect.poll(() => readDraftSlot(page), { timeout: 5_000 }).not.toBeNull();

  await page.getByRole("button", { name: "Save As", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Save As", exact: true });
  await dialog.getByRole("textbox", { name: "Project name", exact: true }).fill("shop");
  await dialog.getByRole("button", { name: "Save Copy", exact: true }).click();
  // Scope to the status bar: the success toast is also a status region.
  await expect(page.locator(".statusbar")).toContainText("Saved");
  expect(savedBody).not.toBeNull();

  await expect.poll(() => readDraftSlot(page), { timeout: 5_000 }).toBeNull();
  await page.reload();
  await expect(page.getByRole("region", { name: "Unsaved draft" })).toHaveCount(0);
});

test("work done while an older draft is offered is backed up, and restoring that one keeps it", async ({ page }) => {
  await page.goto("/");
  await importSmallSchema(page);
  await expect.poll(() => readDraftSlot(page), { timeout: 5_000 }).toEqual(["users orders"]);

  // The banner is ignored and something else is started.
  await page.reload();
  const banner = page.getByRole("region", { name: "Unsaved draft" });
  await expect(banner).toContainText("(2 tables)");
  await page.locator(".toolbar").getByRole("button", { name: "Add Entity" }).click();
  await expect.poll(() => readDraftSlot(page), { timeout: 5_000 }).toEqual(["table_1", "users orders"]);

  await page.reload();
  await expect(banner).toContainText("(1 table)");
  await expect(banner).toContainText("1 more after this one.");
  await banner.getByRole("button", { name: "Restore draft", exact: true }).click();
  await expect(page.getByRole("status")).toContainText("Entities: 1");

  // Restoring the older one swaps the two. Neither is lost.
  await expect(banner).toContainText("(2 tables)");
  await banner.getByRole("button", { name: "Restore draft", exact: true }).click();
  await expect(page.getByRole("status")).toContainText("Entities: 2");
  await expect(banner).toContainText("(1 table)");
  await expect.poll(() => readDraftSlot(page), { timeout: 5_000 }).toEqual(["table_1", "users orders"]);

  await banner.getByRole("button", { name: "Discard", exact: true }).click();
  await expect(banner).toHaveCount(0);
  await expect.poll(() => readDraftSlot(page), { timeout: 5_000 }).toEqual(["users orders"]);
});

const addEntity = (page: Page) => page.locator(".toolbar").getByRole("button", { name: "Add Entity" }).click();
const bannerOf = (page: Page) => page.getByRole("region", { name: "Unsaved draft" });
const restore = (page: Page) => bannerOf(page).getByRole("button", { name: "Restore draft", exact: true }).click();

test("an edit made right before a reload is not lost", async ({ page }) => {
  await page.goto("/");
  // Steady work never leaves the pause that the regular backup waits for.
  for (let i = 0; i < 4; i++) {
    await addEntity(page);
    await page.waitForTimeout(300);
  }
  await page.reload();
  await expect(bannerOf(page)).toContainText("(4 tables)");
});

test("work in a tab that is still open is not offered to another one", async ({ page, context }) => {
  await page.goto("/");
  await importSmallSchema(page);
  await expect.poll(() => readDraftSlot(page), { timeout: 5_000 }).toEqual(["users orders"]);

  const second = await context.newPage();
  await second.goto("/");
  await addEntity(second);
  await expect.poll(() => readDraftSlot(page), { timeout: 5_000 }).toEqual(["table_1", "users orders"]);
  await expect(bannerOf(second)).toHaveCount(0);

  // Once that tab is closed, it is.
  await addEntity(page);
  await page.close({ runBeforeUnload: false });
  await expect.poll(() => readDraftSlot(second), { timeout: 5_000 }).toEqual(["table_1", "users orders table_3"]);
  const third = await context.newPage();
  await third.goto("/");
  await expect(bannerOf(third)).toContainText("(3 tables)");
  await expect(bannerOf(third)).not.toContainText("more after this one");
});

test("a page in the back/forward cache does not hide its work from the next visit", async ({ page, context }) => {
  await page.goto("/");
  await addEntity(page);
  await expect.poll(() => readDraftSlot(page), { timeout: 5_000 }).toEqual(["table_1"]);
  // Playwright runs without that cache. These are the events a page gets on its way in and out.
  const leave = (type: "pagehide" | "pageshow") =>
    page.evaluate((name) => { dispatchEvent(new PageTransitionEvent(name, { persisted: true })); }, type);
  const visit = async () => {
    const tab = await context.newPage();
    await tab.goto("/");
    await expect(tab.getByRole("status")).toContainText("Entities: 0");
    await tab.waitForTimeout(500);
    const offered = await bannerOf(tab).count();
    await tab.close();
    return offered;
  };
  expect(await visit()).toBe(0);
  await leave("pagehide");
  expect(await visit()).toBe(1);
  await leave("pageshow");
  expect(await visit()).toBe(0);
});

test("after a reload a tab is offered its own work first, with the view it had", async ({ page, context }) => {
  await page.goto("/");
  await importSmallSchema(page);
  await page.getByRole("button", { name: /^orders/ }).click();
  await expect.poll(() => page.url()).toContain("focus=orders");
  await page.waitForTimeout(1_200);

  const other = await context.newPage();
  await other.goto("/");
  await addEntity(other);
  await other.waitForTimeout(1_200);
  await other.close();

  await page.reload();
  await expect(bannerOf(page)).toContainText("(2 tables)");
  await expect(bannerOf(page)).toContainText("1 more after this one.");
  await restore(page);
  await expect(page.locator(".drawer h2")).toHaveText("orders");
  await expect(bannerOf(page)).toContainText("(1 table)");
});

test("every draft can be reached, and a double click acts on one of them only", async ({ page, context }) => {
  for (const tables of [1, 2, 3]) {
    const tab = await context.newPage();
    await tab.goto("/");
    for (let i = 0; i < tables; i++) await addEntity(tab);
    await tab.waitForTimeout(1_200);
    await tab.close();
  }
  await page.goto("/");
  for (const tables of ["(3 tables)", "(2 tables)", "(1 table)", "(3 tables)"]) {
    await expect(bannerOf(page)).toContainText(tables);
    await restore(page);
    await expect(page.getByRole("status")).toContainText(`Entities: ${tables[1]}`);
  }

  await expect(bannerOf(page)).toContainText("(2 tables)");
  await bannerOf(page).getByRole("button", { name: "Discard", exact: true }).dblclick();
  await expect(bannerOf(page)).toContainText("(1 table)");
  await expect.poll(() => readDraftSlot(page), { timeout: 5_000 }).toEqual(["table_1", "table_1 table_2 table_3"]);

  // From the keyboard, the next draft is answered from the same place.
  await addEntity(page);
  await page.waitForTimeout(1_200);
  await restore(page);
  await expect(bannerOf(page)).toContainText("(4 tables)");
  await bannerOf(page).getByRole("button", { name: "Restore draft", exact: true }).focus();
  await page.keyboard.press("Enter");
  await expect(bannerOf(page)).toContainText("(1 table)");
  await expect(bannerOf(page).getByRole("button", { name: "Restore draft", exact: true })).toBeFocused();
});

test("an edit made while the one before it is being stored survives a reload", async ({ page }) => {
  // A slow disk: every transaction reports back late.
  await page.addInitScript(() => {
    const descriptor = Object.getOwnPropertyDescriptor(IDBTransaction.prototype, "oncomplete")!;
    Object.defineProperty(IDBTransaction.prototype, "oncomplete", {
      ...descriptor,
      set(handler: () => void) {
        descriptor.set!.call(this, () => setTimeout(handler, 700));
      },
    });
  });
  await page.goto("/");
  await addEntity(page);
  await page.waitForTimeout(1_150);
  await addEntity(page);
  await addEntity(page);
  await page.reload();
  await expect(bannerOf(page)).toContainText("(3 tables)", { timeout: 10_000 });
});

test("says so when the browser cannot store the work that a project replaces", async ({ page }) => {
  await page.addInitScript(() => {
    IDBObjectStore.prototype.put = () => { throw new DOMException("full", "QuotaExceededError"); };
  });
  await openShopOverUnsavedWork(page);
  await expect(bannerOf(page)).toContainText("(2 tables)");
  await expect(bannerOf(page)).toContainText("The browser could not store it");
});

async function openShopOverUnsavedWork(page: Page) {
  await page.route("**/api/auth/me", (route) => route.fulfill({
    json: { ok: true, canEdit: true, editorRole: "editor", canUseAI: false, user: null },
  }));
  await page.route("**/api/projects", (route) => route.fulfill({
    json: { projects: [{ name: "shop", updatedAt: "2026-11-01T13:00:00.000Z" }] },
  }));
  await page.route("**/api/projects/shop", (route) => route.fulfill({
    headers: { ETag: '"2026-11-01T13:00:00.000Z"' },
    json: { schema: { version: 1, name: "shop", entities: [], relations: [], viewport: { x: 0, y: 0, zoom: 1 } } },
  }));
  await page.goto("/");
  await expect(page.locator(".statusbar")).toContainText("New draft");
  await importSmallSchema(page);

  await page.locator(".toolbar").getByRole("button", { name: "Open", exact: true }).click();
  await page.getByRole("button", { name: "Open shop" }).click();
  await expect(page.locator(".statusbar")).toContainText("Entities: 0");
}

test("opening a saved project keeps the unsaved work it replaces on offer", async ({ page }) => {
  await openShopOverUnsavedWork(page);
  await expect(bannerOf(page)).toContainText("(2 tables)");
  await expect(bannerOf(page)).not.toContainText("could not store");
  await restore(page);
  await expect(page.locator(".statusbar")).toContainText("Entities: 2");
  await expect(bannerOf(page)).toHaveCount(0);
});

test("looking at the sample leaves nothing behind", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "이커머스 샘플 보기" }).click();
  await expect(page.getByRole("status")).toContainText("Entities: 7");
  await page.waitForTimeout(1_500);
  expect(await readDraftSlot(page)).toBeNull();
  await page.goto("/");
  await expect(page.getByRole("status")).toContainText("Entities: 0");
  await expect(page.getByRole("region", { name: "Unsaved draft" })).toHaveCount(0);
});

/** Moves the camera with the wheel, one step at a time. */
async function pan(page: Page, steps: number, pauseMs: number) {
  const box = (await page.locator(".canvas-container > canvas").boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  for (let i = 0; i < steps; i++) {
    await page.mouse.wheel(0, 40);
    await page.waitForTimeout(pauseMs);
  }
}

/** How often this tab wrote a draft to IndexedDB, and where the camera was in the last one. */
async function countDraftWrites(page: Page) {
  await page.addInitScript(() => {
    const written: string[] = [];
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (...args) {
      written.push((args[0] as { schemaJSON: string }).schemaJSON);
      return put.apply(this, args);
    };
    Object.assign(window, { written });
  });
  return () => page.evaluate(() => {
    const { written } = window as unknown as { written: string[] };
    const { viewport } = JSON.parse(written.at(-1) ?? "{}") as { viewport?: { y: number } };
    return { count: written.length, cameraY: viewport?.y };
  });
}

test("moving the camera writes no draft, and where it ended up is kept when the page is hidden or left", async ({ page, context }) => {
  const writes = await countDraftWrites(page);
  await page.goto("/");
  await addEntity(page);
  await expect.poll(async () => (await writes()).count).toBe(1);
  await page.waitForTimeout(500);
  const start = (await writes()).cameraY!;

  await pan(page, 3, 1_200);
  expect(await writes()).toEqual({ count: 1, cameraY: start });

  // Playwright's tabs are never hidden. This is what a page gets when another tab is opened, and when it is back.
  const setVisibility = (value: "hidden" | "visible", lastStep = 0) => page.evaluate(([state, deltaY]) => {
    if (deltaY) document.querySelector(".canvas-container > canvas")!.dispatchEvent(new WheelEvent("wheel", { deltaY }));
    Object.defineProperty(document, "visibilityState", { value: state, configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
  }, [value, lastStep] as const);
  await setVisibility("hidden");
  await expect.poll(writes).toEqual({ count: 2, cameraY: start - 120 });
  await page.waitForTimeout(200);
  await setVisibility("visible");
  await setVisibility("hidden");
  await page.waitForTimeout(1_200);
  expect((await writes()).count).toBe(2);

  // Hidden so soon after the last step of a pan that the app gets to it afterwards.
  await setVisibility("visible");
  await setVisibility("hidden", 40);
  await expect.poll(writes).toEqual({ count: 3, cameraY: start - 160 });
  await setVisibility("visible");

  await pan(page, 1, 100);
  await page.close({ runBeforeUnload: false });
  const next = await context.newPage();
  await next.goto("/");
  await expect(bannerOf(next)).toContainText("(1 table)");
  const stored = await next.evaluate(() => new Promise<number>((resolve) => {
    const request = indexedDB.open("erd-studio", 1);
    request.onsuccess = () => {
      const all = request.result.transaction("drafts").objectStore("drafts").getAll();
      all.onsuccess = () => {
        request.result.close();
        resolve((JSON.parse((all.result[0] as { schemaJSON: string }).schemaJSON) as { viewport: { y: number } }).viewport.y);
      };
    };
  }));
  expect(stored).toBe(start - 200);
});

test("an edit is backed up while the camera keeps moving", async ({ page }) => {
  const writes = await countDraftWrites(page);
  await page.goto("/");
  await addEntity(page);
  await pan(page, 16, 100);
  expect((await writes()).count).toBe(1);
});

test("after a save only an edit made meanwhile is unsaved, not a camera move", async ({ page }) => {
  let answer = () => {};
  await page.route("**/api/auth/me", (route) => route.fulfill({
    json: { ok: true, canEdit: true, editorRole: "editor", canUseAI: false, user: null },
  }));
  await page.route("**/api/projects/**", async (route) => {
    await new Promise<void>((resolve) => { answer = resolve; });
    await route.fulfill({
      headers: { ETag: '"2026-11-01T13:00:00.000Z"' },
      json: { updatedAt: "2026-11-01T13:00:00.000Z" },
    });
  });
  const status = page.locator(".statusbar-persistence");
  const message = page.locator(".toast-text");
  // Dispatched, because the Save As dialog lies over the canvas while it saves.
  const moveCamera = async () => {
    await page.locator(".canvas-container > canvas").dispatchEvent("wheel", { deltaY: 40 });
    await page.waitForTimeout(100);
  };
  await page.goto("/");
  await expect(status).toHaveText("New draft — Save As required");
  await addEntity(page);
  await page.getByRole("button", { name: "Save As", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Save As", exact: true });
  await dialog.getByRole("textbox", { name: "Project name", exact: true }).fill("shop");
  await dialog.getByRole("button", { name: "Save Copy", exact: true }).click();
  await expect(status).toHaveText("Saving…");
  await moveCamera();
  answer();
  await expect(status).toHaveText("Saved");
  await expect(dialog).toHaveCount(0);
  await expect(message).toHaveText('Saved as "shop"');

  const save = page.locator(".toolbar").getByRole("button", { name: "Save", exact: true });
  await addEntity(page);
  await save.click();
  await expect(status).toHaveText("Saving…");
  await moveCamera();
  answer();
  await expect(status).toHaveText("Saved");
  await expect(message).toHaveText("Saved");
  await expect.poll(() => readDraftSlot(page)).toBeNull();

  await addEntity(page);
  await save.click();
  await expect(status).toHaveText("Saving…");
  await addEntity(page);
  await moveCamera();
  answer();
  await expect(status).toHaveText("Unsaved changes");
  await expect.poll(() => readDraftSlot(page), { timeout: 5_000 }).toEqual(["table_1 table_2 table_3 table_4"]);
});
