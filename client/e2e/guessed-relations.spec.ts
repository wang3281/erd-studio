import { expect, test, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";

/** A table on the left for each of these, and `users` on the right. All have the key in their first row. */
const CHILDREN = ["orders", "carts", "visits", "reviews"];

const createTable = (name: string, x: number, y: number) => ({
  id: name, name, position: { x, y }, width: 220, height: 96,
  columns: [
    { id: "user_id", name: "user_id", type: "INT", nullable: false, isPrimaryKey: name === "users", isForeignKey: false },
    { id: "memo", name: "memo", type: "TEXT", nullable: true, isPrimaryKey: false, isForeignKey: false },
  ],
});
const ENTITIES = [createTable("users", 500, 300), ...CHILDREN.map((name, i) => createTable(name, 0, i * 200))];

const relate = (child: string, changes: object) => ({
  id: child, sourceEntityId: child, sourceColumnId: "user_id", targetEntityId: "users", targetColumnId: "user_id",
  cardinality: "N:1", source: "inferred", ...changes,
});
const GUESS = relate("orders", {});
const CONFIRMED = [
  relate("carts", { source: "ddl" }),
  relate("visits", { source: "ai" }),
  relate("reviews", { onDelete: "CASCADE" }), // a guess that somebody has edited
];

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("erd-tool:welcome-dismissed", "1"));
});

const toolbar = (page: Page, name: string) => page.locator(".toolbar").getByRole("button", { name, exact: true });
const statusbar = (page: Page) => page.locator(".statusbar");

async function openFile(page: Page, relations: object[]) {
  const choosing = page.waitForEvent("filechooser");
  await toolbar(page, "Import").click();
  await (await choosing).setFiles({
    name: "shop.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify({ version: 1, name: "shop", entities: ENTITIES, relations })),
  });
  await expect(statusbar(page)).toContainText(`Relations: ${relations.length}`);
}

async function startExport(page: Page, format: string) {
  const downloading = page.waitForEvent("download");
  await toolbar(page, "Export").click();
  await page.getByRole("menuitem", { name: format }).click();
  return async () => readFileSync(await (await downloading).path());
}

const exportFile = async (page: Page, format: string) => (await startExport(page, format))();

/** Where the relations come from, as a JSON export says. */
async function readSources(page: Page): Promise<string[]> {
  const { relations } = JSON.parse(String(await exportFile(page, "JSON (.json)"))) as { relations: Array<{ source: string }> };
  return relations.map(({ source }) => source);
}

/** Clicks the key columns of two tables, one after the other. */
async function draw(page: Page, from: string, to: string) {
  await toolbar(page, "N:1").click();
  const params = new URL(page.url()).searchParams;
  const [x, y, zoom] = ["x", "y", "zoom"].map((key) => Number(params.get(key)));
  const box = (await page.locator(".canvas-container > canvas").boundingBox())!;
  for (const name of [from, to]) {
    const { position } = ENTITIES.find((entity) => entity.name === name)!;
    await page.mouse.click(
      box.x + box.width / 2 + ((position.x + 30 - x) * zoom) / 100,
      box.y + box.height / 2 + ((position.y + 54 - y) * zoom) / 100,
    );
  }
  await expect(statusbar(page)).not.toContainText("Mode: Add Relation");
}

test("a relation can be drawn over a guess once, and not over any other relation", async ({ page }) => {
  await page.goto("/");
  await openFile(page, [GUESS, ...CONFIRMED]);
  await page.waitForTimeout(500); // the address bar follows the camera after a short delay

  for (const { sourceEntityId } of CONFIRMED) await draw(page, sourceEntityId, "users");
  expect(await readSources(page)).toEqual(["inferred", "ddl", "ai", "inferred"]);

  await draw(page, "orders", "users");
  expect(await readSources(page)).toEqual(["ddl", "ai", "inferred", "manual"]);
  await draw(page, "users", "orders");
  expect(await readSources(page)).toEqual(["ddl", "ai", "inferred", "manual"]);

  await toolbar(page, "Undo").click();
  expect(await readSources(page)).toEqual(["inferred", "ddl", "ai", "inferred"]);
});

test("a text export names the guesses, also while they are hidden, and says nothing about it", async ({ page }) => {
  await page.goto("/");
  await openFile(page, [GUESS]);
  await expect(toolbar(page, "Inferred")).toHaveAttribute("aria-pressed", "false");
  for (const format of ["DDL - PostgreSQL (.sql)", "DDL - MySQL (.sql)", "Mermaid (.mmd)", "DBML (.dbml)"]) {
    const text = String(await exportFile(page, format));
    expect(text.match(/left out: .*$/gm)).toEqual(["left out: orders.user_id and users.user_id"]);
    expect(await page.locator(".toast").allTextContents()).toEqual([]);
  }
});

test("a picture has the guesses only if they were shown when it was started", async ({ page }) => {
  let release = () => {};
  const released = new Promise<void>((resolve) => { release = resolve; });
  await page.route(/image\.worker/, async (route) => {
    await released;
    await route.continue();
  });
  await page.goto("/");
  await openFile(page, [GUESS, ...CONFIRMED]);

  const finishExport = await startExport(page, "PNG (.png)");
  await toolbar(page, "Inferred").click(); // too late for this picture
  await expect(toolbar(page, "Inferred")).toHaveAttribute("aria-pressed", "true");
  release();
  const hidden = await finishExport();
  const shown = await exportFile(page, "PNG (.png)");

  // Everything is shown now, so this is the picture with all relations but the guess.
  await openFile(page, CONFIRMED);
  const withoutGuess = await exportFile(page, "PNG (.png)");
  expect(shown.equals(withoutGuess)).toBe(false);
  expect(hidden.equals(withoutGuess)).toBe(true);

  // A file can hold a guess beside a declared relation. The canvas shows both, and so does the picture.
  const declared = relate("orders", { id: "declared", source: "ddl" });
  await openFile(page, [GUESS, declared]);
  const both = await exportFile(page, "PNG (.png)");
  await openFile(page, [declared]);
  expect(both.equals(await exportFile(page, "PNG (.png)"))).toBe(false);
});

test("AI is not told about guesses, so it can confirm one", async ({ page }) => {
  let prompt = "";
  await page.route("**/api/auth/me", (route) => route.fulfill({
    json: { ok: true, canEdit: true, editorRole: "editor", canUseAI: true, user: null },
  }));
  await page.route("**/api/ai/chat/completions", async (route) => {
    prompt = (route.request().postDataJSON() as { messages: Array<{ content: string }> }).messages[1].content;
    const suggestion = {
      sourceEntityName: "orders", sourceColumnName: "user_id", targetEntityName: "users", targetColumnName: "user_id",
      cardinality: "N:1", reasoning: "Same name", confidence: "high",
    };
    await route.fulfill({ json: { choices: [{ message: { content: JSON.stringify({ summary: "", suggestions: [suggestion] }) } }] } });
  });
  await page.goto("/");
  await expect(statusbar(page)).toContainText("New draft");
  await openFile(page, [GUESS, ...CONFIRMED]);

  await toolbar(page, "AI Infer").click();
  await expect.poll(() => prompt.match(/^.* -> .*$/gm)).toEqual(CONFIRMED.map(({ id }) => `  ${id}.user_id -> users.user_id (N:1)`));
  await page.getByRole("button", { name: "Apply (1)", exact: true }).click();
  expect(await readSources(page)).toEqual(["ddl", "ai", "inferred", "ai"]);
});
