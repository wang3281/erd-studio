import { expect, test } from "@playwright/test";

/** Text columns can refer to the text keys, so none is left out and the schema needs two requests. */
const LARGE_SCHEMA = {
  version: 1,
  name: "large",
  viewport: { x: 0, y: 0, zoom: 1 },
  relations: [],
  entities: Array.from({ length: 200 }, (_, table) => ({
    id: `table-${table}`,
    name: `table_${table}`,
    position: { x: (table % 20) * 400, y: Math.floor(table / 20) * 1_600 },
    width: 240,
    height: 1_500,
    columns: ["code", ...Array.from({ length: 60 }, (_, column) => `column_${table}_${column}`)].map((name, index) => ({
      id: `column-${table}-${index}`, name, type: "VARCHAR(20)", nullable: index > 0,
      isPrimaryKey: index === 0, isForeignKey: false, isUnique: false, isAutoIncrement: false,
    })),
  })),
};

test("a large schema is sent in parts, and the dialog counts them", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("erd-tool:welcome-dismissed", "1"));
  await page.route("**/api/auth/me", (route) => route.fulfill({
    json: { ok: true, canEdit: true, editorRole: "admin", canUseAI: true, user: null },
  }));
  let requests = 0;
  let answerSecond = () => {};
  const secondMayAnswer = new Promise<void>((resolve) => { answerSecond = resolve; });
  await page.route("**/api/ai/chat/completions", async (route) => {
    const { messages } = route.request().postDataJSON() as { messages: Array<{ content: string }> };
    const table = /TABLES TO CHECK:\nTABLE table_(\d+) /.exec(messages[1].content)![1];
    if (++requests > 1) await secondMayAnswer;
    const suggestion = {
      sourceEntityName: `table_${table}`, sourceColumnName: `column_${table}_0`,
      targetEntityName: "table_1", targetColumnName: "code",
      cardinality: "N:1", reasoning: "Same type", confidence: "high",
    };
    await route.fulfill({ json: { choices: [{ message: { content: JSON.stringify({ summary: "", suggestions: [suggestion] }) } }] } });
  });

  await page.goto("/");
  const fileChooser = page.waitForEvent("filechooser");
  await page.locator(".toolbar").getByRole("button", { name: "Import", exact: true }).click();
  await (await fileChooser).setFiles({ name: "large.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(LARGE_SCHEMA)) });
  await expect(page.locator(".statusbar")).toContainText("Entities: 200");

  await page.locator(".toolbar").getByRole("button", { name: "AI Infer", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "AI Relation Inference", exact: true });
  await expect(dialog.getByRole("status")).toHaveText("1 of 2 parts of the schema are done.");
  answerSecond();
  await expect(dialog).toContainText("This schema is too large to send as a whole");
  await dialog.getByRole("button", { name: "Apply (2)", exact: true }).click();
  await expect(page.locator(".statusbar")).toContainText("Relations: 2");
  expect(requests).toBe(2);
});
