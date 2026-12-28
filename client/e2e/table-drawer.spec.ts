import { expect, test, type Page } from "@playwright/test";

const COLUMNS = Array.from({ length: 40 }, (_, index) => `field_${index}`);
const DDL = `CREATE TABLE wide (id INT PRIMARY KEY, ${COLUMNS.map((name) => `${name} INT`).join(", ")});`;

/** Which rows of the column list React writes to while `action` runs. It clears the unused `name` of each input it updates. */
async function writtenRows(page: Page, action: () => Promise<void>): Promise<number[]> {
  await page.evaluate(() => {
    const rows = [...document.querySelectorAll(".column-editor-block")];
    const written = new Set<number>();
    const original = Element.prototype.removeAttribute;
    Element.prototype.removeAttribute = function (name) {
      if (this.matches(".column-editor-block input")) written.add(rows.indexOf(this.closest(".column-editor-block")!));
      original.call(this, name);
    };
    Object.assign(window, { stopCounting: () => { Element.prototype.removeAttribute = original; return [...written]; } });
  });
  await action();
  return page.evaluate(() => (window as unknown as { stopCounting: () => number[] }).stopCounting());
}

test("editing one column of a wide table leaves the rows of the others alone, and so does moving the camera", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("erd-tool:welcome-dismissed", "1"));
  await page.goto("/");
  await page.getByRole("button", { name: "DDL Import", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Import DDL", exact: true });
  await dialog.getByRole("textbox", { name: "DDL input", exact: true }).fill(DDL);
  await dialog.getByRole("radio", { name: "Replace current diagram", exact: true }).check();
  await dialog.getByRole("button", { name: "Import", exact: true }).click();
  await page.locator(".tree-table button", { hasText: "wide" }).click();
  await page.getByRole("tab", { name: "편집", exact: true }).click();
  await expect(page.locator(".column-editor-block")).toHaveCount(41);

  expect(await writtenRows(page, async () => {
    await page.getByLabel("field_4 comment", { exact: true }).fill("상태");
    await expect(page.getByLabel("field_4 comment", { exact: true })).toHaveValue("상태");
  })).toEqual([5]);

  const zoom = page.getByRole("status").filter({ hasText: "Zoom:" });
  const before = await zoom.textContent();
  expect(await writtenRows(page, async () => {
    await page.locator(".canvas-container > canvas").hover();
    await page.keyboard.down("Control");
    await page.mouse.wheel(0, 200);
    await page.keyboard.up("Control");
    await expect(zoom).not.toHaveText(before!);
  })).toEqual([]);
});
