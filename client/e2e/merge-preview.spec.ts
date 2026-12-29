import { expect, test, type Page } from "@playwright/test";

const TABLES = 500;
const NAMES = Array.from({ length: TABLES }, (_, i) => `table_${i}`);
const DDL = NAMES.map((name, i) => (
  `CREATE TABLE ${name} (id INT PRIMARY KEY, up INT${i === 0 ? "" : ` REFERENCES table_${i - 1}(id)`});`
)).join("\n");

async function openImport(page: Page, ddl: string) {
  await page.getByRole("button", { name: "DDL Import", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Import DDL", exact: true });
  await dialog.getByRole("textbox", { name: "DDL input", exact: true }).fill(ddl);
  return dialog;
}

async function openPreview(page: Page) {
  await page.addInitScript(() => localStorage.setItem("erd-tool:welcome-dismissed", "1"));
  await page.goto("/");
  const dialog = await openImport(page, DDL);
  await dialog.getByRole("button", { name: "Continue…", exact: true }).click();
  const preview = page.getByRole("dialog", { name: "Smart Merge — Diff Preview", exact: true });
  await expect(preview.getByRole("heading", { name: `Added (${TABLES})`, exact: true })).toBeVisible();
  await expect(preview.getByRole("heading", { name: `Relations (+${TABLES - 1} / ~0 / −0)`, exact: true })).toBeAttached();
  return preview;
}

/** Puts tables on an empty canvas and opens the merge of another DDL. */
async function openMergeOf(page: Page, canvas: string, ddl: string) {
  await page.addInitScript(() => localStorage.setItem("erd-tool:welcome-dismissed", "1"));
  await page.goto("/");
  const first = await openImport(page, canvas);
  await first.getByRole("radio", { name: "Replace current diagram", exact: true }).check();
  await first.getByRole("button", { name: "Import", exact: true }).click();
  const second = await openImport(page, ddl);
  await second.getByRole("radio", { name: "Smart merge with current diagram", exact: true }).check();
  await second.getByRole("button", { name: "Continue…", exact: true }).click();
  return page.getByRole("dialog", { name: "Smart Merge — Diff Preview", exact: true });
}

const focusedName = (page: Page) => page.evaluate(() => document.activeElement?.querySelector(".diff-row-name")?.textContent);

test("a large merge preview draws the rows near the visible part and leaves none out", async ({ page }) => {
  const preview = await openPreview(page);
  const rows = preview.locator(".diff-row");
  expect(await rows.count()).toBeLessThan(300);
  // The rows that are not drawn are there as text, for the browser's search and screen readers.
  const text = await preview.innerText();
  expect(text.match(/table_\d+$/gm)).toEqual(NAMES);
  expect(text.match(/^\+ table_\d+\.up/gm)).toHaveLength(TABLES - 1);

  // The end is there in the same frame, not after more rows were drawn.
  const reachesEnd = await preview.evaluate((dialog) => {
    dialog.scrollTop = dialog.scrollHeight;
    const last = [...dialog.querySelectorAll(".diff-row")].at(-1)!.getBoundingClientRect();
    return last.bottom < dialog.getBoundingClientRect().bottom && dialog.querySelectorAll(".diff-row").length < 300;
  });
  expect(reachesEnd).toBe(true);
  await expect(rows.last()).toContainText("table_499.up->table_498.id");

  // On the way back up, every row is drawn before it can be seen.
  const seenAsText = await preview.evaluate(async (dialog) => {
    let seen = 0;
    while (dialog.scrollTop > 0) {
      dialog.scrollTop -= 600;
      for (let i = 0; i < 3; i++) await new Promise(requestAnimationFrame);
      const { top, bottom } = dialog.getBoundingClientRect();
      seen += [...dialog.querySelectorAll(".row-group-text")].filter((group) => {
        const box = group.getBoundingClientRect();
        return box.bottom > top && box.top < bottom;
      }).length;
    }
    return seen;
  });
  expect(seenAsText).toBe(0);
  await expect(rows).toHaveCount(2 * TABLES - 1);
});

// Otherwise a name that the browser's search found moves out of view when its row is drawn.
for (const width of [1280, 390]) test(`the rows of a large merge preview are as high as the text that stood for them, ${width} px wide`, async ({ page }) => {
  const ddl = (prefix: string, action: string) => Array.from({ length: 250 }, (_, i) => {
    const name = (n: number) => `${prefix}_${["orders", "customer_addresses", "product_category_translations_of_all_regions_and_shops"][n % 3]}_${n}`;
    return `CREATE TABLE ${name(i)} (id INT PRIMARY KEY, up_id INT${i === 0 ? "" : ` REFERENCES ${name(i - 1)}(id)${action}`});`;
  }).join("\n");
  const missing = Array.from({ length: 250 }, (_, i) => `ALTER TABLE missing_customer_addresses_${i} ADD COLUMN a INT;`).join("\n");

  const preview = await openMergeOf(page, `${ddl("old", "")}\n${ddl("rest", "")}`, [ddl("old", " ON DELETE CASCADE"), ddl("new", ""), missing].join("\n"));
  await expect(preview.getByRole("heading", { name: "Relations (+249 / ~249 / −0)", exact: true })).toBeAttached();
  await expect(preview.getByRole("heading", { name: "Not in this DDL (250)", exact: true })).toBeAttached();
  await expect(preview.getByRole("heading", { name: "Warnings", exact: true })).toBeAttached();
  await page.setViewportSize({ width, height: 844 });

  const heights = () => preview.locator(".row-group, .row-group-text").evaluateAll((groups) => (
    groups.map((group) => (group as HTMLElement).offsetHeight)
  ));
  expect(await preview.locator(".row-group-text").count()).toBeGreaterThan(0);
  const atOpening = await heights();
  await preview.evaluate(async (dialog) => {
    for (let group; (group = dialog.querySelector(".row-group-text"));) {
      group.scrollIntoView();
      await new Promise(requestAnimationFrame);
    }
  });
  const errors = (await heights()).map((height, i) => Math.abs(atOpening[i] / height - 1));
  expect(Math.max(...errors)).toBeLessThan(0.05);
});

test("Tab reaches every table of a large merge preview from both sides", async ({ page }) => {
  const preview = await openPreview(page);
  // Sent without a pause, so that the browser draws nothing in between.
  const tab = (key: string, times: number) => Promise.all(Array.from({ length: times }, () => page.keyboard.press(key)));

  await preview.locator(".diff-row-toggle").first().focus();
  await tab("Tab", 230);
  expect(await focusedName(page)).toBe("table_230");

  await preview.getByRole("button", { name: "Back", exact: true }).focus();
  await tab("Shift+Tab", 230);
  expect(await focusedName(page)).toBe("table_270");

  await page.keyboard.press("Escape");
  await expect(preview).toHaveCount(0);
  await expect(page.getByRole("button", { name: "DDL Import", exact: true })).toBeFocused();
});

test("opening a table in a large merge preview does not render the relations again", async ({ page }) => {
  const preview = await openPreview(page);
  const toggle = preview.getByRole("button", { name: /^table_1 / });
  // Every relation row that is rendered writes its name with replaceAll.
  const names = await toggle.evaluate(async (button) => {
    const original = String.prototype.replaceAll;
    let calls = 0;
    String.prototype.replaceAll = function (this: string, ...args: Parameters<typeof original>) {
      calls++;
      return original.apply(this, args);
    } as typeof original;
    (button as HTMLElement).focus();
    (button as HTMLElement).click();
    await new Promise(requestAnimationFrame);
    String.prototype.replaceAll = original;
    return calls;
  });
  expect(names).toBe(0);
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(preview.locator(".diff-col")).toHaveCount(2);
});

test("tables that the DDL leaves out are shown, and go only if they are chosen", async ({ page }) => {
  const TWO = "CREATE TABLE users (id INT PRIMARY KEY); CREATE TABLE orders (id INT PRIMARY KEY, user_id INT REFERENCES users(id));";
  const THREE = `${TWO} CREATE TABLE old_orders (id INT PRIMARY KEY, order_id INT REFERENCES orders(id));`;
  const preview = await openMergeOf(page, THREE, TWO);
  await expect(preview).toContainText("The tables in this DDL already match the diagram.");
  await expect(preview.locator(".diff-stats")).toContainText("0 removed");
  await expect(preview.locator(".diff-stats")).toContainText("1 not in this DDL, kept");
  const apply = preview.getByRole("button", { name: "Apply Smart Merge", exact: true });
  await expect(apply).toBeDisabled();

  const choice = preview.getByRole("checkbox", { name: "Delete old_orders", exact: true });
  await expect(choice).not.toBeChecked();
  await choice.check();
  await expect(preview.locator(".diff-stats")).toContainText("1 removed");
  await expect(preview.locator(".diff-stats")).toContainText("−1 FK");
  await expect(preview).toContainText("These relations go with them (1)");
  await apply.click();
  await expect(preview).toHaveCount(0);
  const tables = page.getByRole("complementary").getByRole("button", { name: /^(users|orders|old_orders)\b/ });
  await expect(tables).toHaveCount(2);

  // One step takes the merge back.
  await page.keyboard.press("ControlOrMeta+z");
  await expect(tables).toHaveCount(3);

  // The same DDL as on the canvas has nothing to show.
  const again = await openImport(page, THREE);
  await again.getByRole("button", { name: "Continue…", exact: true }).click();
  await expect(again).toContainText("No changes detected — your diagram already matches this DDL.");
});

test("all tables that the DDL leaves out can be chosen at once", async ({ page }) => {
  const table = (name: string) => `CREATE TABLE ${name} (id INT PRIMARY KEY);`;
  const preview = await openMergeOf(page, ["kept", "gone_1", "gone_2", "gone_3"].map(table).join(" "), table("kept"));

  const all = preview.getByRole("checkbox", { name: "Delete all 3", exact: true });
  const single = preview.getByRole("checkbox", { name: /^Delete gone_/ });
  await single.first().check();
  expect(await all.evaluate((input: HTMLInputElement) => input.indeterminate)).toBe(true);
  await all.check();
  for (const checkbox of await single.all()) await expect(checkbox).toBeChecked();
  await expect(preview.locator(".diff-stats")).not.toContainText("not in this DDL");
  await all.uncheck();
  for (const checkbox of await single.all()) await expect(checkbox).not.toBeChecked();
  await expect(preview.locator(".diff-stats")).toContainText("3 not in this DDL, kept");
});

test("the preview opens on its title, and keeps the focus inside", async ({ page }) => {
  const table = (name: string) => `CREATE TABLE ${name} (id INT PRIMARY KEY);`;
  const preview = await openMergeOf(page, ["kept", "gone_1", "gone_2"].map(table).join(" "), table("kept"));
  const title = preview.getByRole("heading", { name: "Smart Merge — Diff Preview", exact: true });
  await expect(title).toBeFocused();
  // Space opened the preview, and a second press must not choose anything.
  await page.keyboard.press("Space");
  await expect(preview.locator(".diff-stats")).toContainText("0 removed");

  await page.keyboard.press("Shift+Tab");
  await expect(preview.getByRole("button", { name: "Cancel", exact: true })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(preview.getByRole("checkbox", { name: "Delete all 2", exact: true })).toBeFocused();
});

test("the preview says which relations and warnings to expect", async ({ page }) => {
  const TWO = "CREATE TABLE users (id INT PRIMARY KEY); CREATE TABLE orders (id INT PRIMARY KEY, user_id INT REFERENCES users(id));";
  const canvas = `${TWO} CREATE TABLE gone (id INT PRIMARY KEY, order_id INT REFERENCES orders(id));`;
  const preview = await openMergeOf(page, canvas, `${TWO} CREATE TABLE added (id INT PRIMARY KEY);`);
  await expect(preview).toContainText("relations will be preserved.");
  await preview.getByRole("checkbox", { name: "Delete gone", exact: true }).check();
  await expect(preview).toContainText("relations will be preserved, except for the relations of the deleted tables.");
  await preview.getByRole("button", { name: "Cancel", exact: true }).click();

  const again = await openImport(page, `${TWO} ALTER TABLE nowhere ADD COLUMN x INT;`);
  await again.getByRole("button", { name: "Continue…", exact: true }).click();
  await expect(preview).toContainText("See the warnings below.");
});

test("long names and types stay inside the preview on a phone", async ({ page }) => {
  const table = (name: string, rest = "") => `CREATE TABLE ${name} (id INT PRIMARY KEY${rest});`;
  const names = [2023, 2024].map((year) => `customer_subscription_billing_history_${year}`);
  const values = Array.from({ length: 12 }, (_, i) => `'status_value_${i}'`).join(", ");
  const preview = await openMergeOf(
    page,
    [...names.map((name) => table(name, `, status ENUM(${values})`)), table("kept")].join(" "),
    `${table("kept")} ALTER TABLE customer_subscription_billing_history_identifier_of_previous ADD COLUMN x INT;`,
  );
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(preview.locator(".diff-row-name")).toHaveText(names);
  await preview.locator(".diff-row-toggle").first().click();
  await expect(preview.locator(".diff-col")).toHaveCount(2);
  expect(await preview.evaluate((dialog) => dialog.scrollWidth - dialog.clientWidth)).toBeLessThanOrEqual(0);
});
