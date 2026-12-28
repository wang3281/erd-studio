import { expect, test, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";

/** Tables with a comment that makes the text too long for the text field. */
function largeDDL(...tables: string[]): string {
  return tables.map((name) => `CREATE TABLE ${name} (id INT PRIMARY KEY);\n`).join("") + "-- row of a dump\n".repeat(15_000);
}

async function openDialog(page: Page) {
  await page.getByRole("button", { name: "DDL Import", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Import DDL", exact: true });
  // An open dialog takes the focus in the next frame. A paste before that would go to this button.
  await expect(dialog.getByRole("button", { name: "Show Example", exact: true })).toBeFocused();
  return {
    dialog,
    field: dialog.getByRole("textbox", { name: "DDL input", exact: true }),
    card: dialog.getByRole("group", { name: "DDL input", exact: true }),
    counts: dialog.getByText(/^Tables: /),
    submit: dialog.getByRole("button", { name: /^(Import|Continue…)$/ }),
  };
}

/** A real Ctrl+V where the focus is. The browser inserts nothing for an event that a script made. */
async function paste(page: Page, text: string) {
  await page.evaluate((text) => navigator.clipboard.writeText(text), text);
  await page.keyboard.press("ControlOrMeta+V");
}

test.beforeEach(async ({ context, page }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.addInitScript(() => localStorage.setItem("erd-tool:welcome-dismissed", "1"));
  await page.goto("/");
});

test("a large paste stays out of the text field and is parsed in one worker", async ({ page }) => {
  const workers: string[] = [];
  page.on("worker", (worker) => workers.push(worker.url()));
  let startWorker = () => {};
  const canStart = new Promise<void>((resolve) => { startWorker = resolve; });
  await page.route("**/parse.worker*", async (route) => {
    await canStart;
    await route.continue();
  });
  const { dialog, field, card, counts, submit } = await openDialog(page);

  await field.focus();
  await paste(page, "CREATE TABLE small (id INT);");
  await expect(field).toHaveValue("CREATE TABLE small (id INT);");
  await expect(counts).toContainText("Tables: 1 ");
  await expect(dialog.getByRole("status")).toBeEmpty();
  await field.selectText();
  await paste(page, largeDDL("a", "b"));
  await expect(field).toHaveCount(0);
  await expect(card).toBeFocused();
  await expect(card).toContainText("249 KB, 15,002 lines");

  await expect(dialog.getByRole("status")).toHaveText("Reading the SQL…");
  await expect(submit).toBeDisabled();
  await paste(page, largeDDL("a", "b", "c"));
  startWorker();
  await expect(dialog.getByRole("status")).toContainText("Tables: 3 ");
  await expect(submit).toBeEnabled();
  expect(workers).toHaveLength(1);

  for (const theme of ["light", "dark"]) {
    await page.evaluate((theme) => { document.documentElement.dataset.theme = theme; }, theme);
    await page.waitForTimeout(200); // The colors change with a transition.
    expect((await new AxeBuilder({ page }).include(".modal").analyze()).violations).toEqual([]);
  }

  await dialog.getByRole("radio", { name: "Replace current diagram", exact: true }).check();
  await submit.click();
  await expect(page.locator(".statusbar")).toContainText("Entities: 3");
  await expect.poll(() => page.workers().length).toBe(0);
});

test("a paste onto the card replaces the text once, whatever its length", async ({ page }) => {
  const { dialog, field, card, counts, submit } = await openDialog(page);
  await field.focus();
  await paste(page, largeDDL("a", "b"));
  await expect(card).toBeFocused();
  await paste(page, largeDDL("a", "b", "c"));
  await expect(counts).toContainText("Tables: 3 ");

  const short = "CREATE TABLE users (id INT PRIMARY KEY);\nCREATE TABLE orders (id INT, user_id INT REFERENCES users(id));\n";
  await paste(page, short);
  await expect(field).toBeFocused();
  await expect(field).toHaveValue(short);
  await expect(counts).toContainText("Tables: 2 ");
  await expect(counts).toContainText("FK: 1 ");
  await paste(page, "CREATE TABLE later (id INT);");
  await expect(field).toHaveValue(`${short}CREATE TABLE later (id INT);`);

  await dialog.getByRole("radio", { name: "Replace current diagram", exact: true }).check();
  await submit.click();
  await expect(page.locator(".statusbar")).toContainText("Entities: 3");
});

test("a text that is short enough without its Windows line breaks is left to the browser", async ({ page }) => {
  const { field } = await openDialog(page);
  const [before, after] = ["CREATE TABLE a (id INT);\n", "CREATE TABLE b (id INT);\n"];
  await field.fill(before + after);
  await field.evaluate((element: HTMLTextAreaElement, end) => element.setSelectionRange(end, end), before.length);

  await paste(page, "-- row of a dump\r\n".repeat(11_500));
  await paste(page, "-- next\n");
  await expect(field).toHaveValue(`${before}${"-- row of a dump\n".repeat(11_500)}-- next\n${after}`);
  await page.keyboard.press("ControlOrMeta+Z");
  await page.keyboard.press("ControlOrMeta+Z");
  await expect(field).toHaveValue(before + after);
});

test("a large text can be edited or removed", async ({ page }) => {
  const { dialog, field, card, counts, submit } = await openDialog(page);
  await field.fill("CREATE TABLE before (id INT);\n");
  await paste(page, largeDDL("a"));
  await expect(counts).toContainText("Tables: 2 ");

  await dialog.getByRole("button", { name: "Edit as text", exact: true }).click();
  await expect(field).toBeFocused();
  await expect(field).toHaveValue(`CREATE TABLE before (id INT);\n${largeDDL("a")}`);
  await field.evaluate((element: HTMLTextAreaElement) => element.setSelectionRange(0, 0));
  await page.keyboard.type("CREATE TABLE (;\n");
  await expect(dialog.locator(".error").first()).toBeVisible();
  await expect(submit).toBeDisabled();

  await field.selectText();
  await paste(page, largeDDL("a", "b", "c"));
  await expect(card).toBeFocused();
  await expect(counts).toContainText("Tables: 3 ");
  await dialog.getByRole("button", { name: "Remove", exact: true }).click();
  await expect(field).toBeFocused();
  await expect(field).toHaveValue("");
  await expect(counts).toHaveCount(0);
});

test("a large text is parsed on the page when the worker cannot start", async ({ page }) => {
  await page.route("**/parse.worker*", (route) => route.abort());
  const { field, counts, submit } = await openDialog(page);
  await field.focus();
  await paste(page, largeDDL("a", "b"));
  await expect(counts).toContainText("Tables: 2 ");
  await expect(submit).toBeEnabled();
});

test("SQL files can be opened and dropped", async ({ page }) => {
  const { dialog, field, card, counts } = await openDialog(page);
  const choose = async (name: string, content: string | Uint8Array) => {
    const chooser = page.waitForEvent("filechooser");
    await dialog.getByRole("button", { name: "Open SQL File…", exact: true }).click();
    await (await chooser).setFiles({ name, mimeType: "application/sql", buffer: Buffer.from(content) });
  };
  await choose("small.sql", "CREATE TABLE a (id INT);\r\n");
  await expect(field).toHaveValue("CREATE TABLE a (id INT);\n");

  await choose("euc-kr.sql", new Uint8Array([0xc8, 0xb8, 0xbf, 0xf8]));
  await expect(dialog.getByText("euc-kr.sql is not a UTF-8 text file.")).toBeVisible();
  await expect(field).toHaveValue("CREATE TABLE a (id INT);\n");

  // Beside the dialog, where the browser would otherwise leave the app for the file.
  await page.evaluate((text) => {
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(new File([text], "dump.sql"));
    for (const type of ["dragover", "drop"]) {
      const event = new DragEvent(type, { dataTransfer, bubbles: true, cancelable: true });
      if (document.querySelector(".modal-overlay")!.dispatchEvent(event)) throw new Error(`${type} was not handled`);
    }
  }, largeDDL("a", "b"));
  await expect(card).toContainText("dump.sql");
  await expect(counts).toContainText("Tables: 2 ");
  await expect(dialog.getByText("euc-kr.sql")).toHaveCount(0);

  // A file that takes long to read does not replace a newer text.
  await page.evaluate(() => {
    File.prototype.arrayBuffer = () => new Promise((resolve) => {
      document.addEventListener("file-is-read", () => resolve(new TextEncoder().encode("CREATE TABLE slow (id INT);").buffer));
    });
  });
  await choose("slow.sql", "CREATE TABLE slow (id INT);");
  await expect(dialog.getByRole("status")).toHaveText("Reading the SQL…");
  await dialog.getByRole("button", { name: "Remove", exact: true }).click();
  await field.fill("CREATE TABLE newer (id INT);");
  await page.evaluate(() => document.dispatchEvent(new Event("file-is-read")));
  await page.waitForTimeout(200);
  await expect(field).toHaveValue("CREATE TABLE newer (id INT);");
});
