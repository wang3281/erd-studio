import { expect, test, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";

const FOLDERS = ["alpha", "beta", "gamma"];
const TABLES = FOLDERS.flatMap((folder) => Array.from({ length: 70 }, (_, index) => `${folder}_${index}`));
const TWO_LINES = TABLES[1] = "alpha_values-of-all-sensors-since-2024";
const THREE_LINES = TABLES[2] = "alpha_values-of-all-sensors-since-2024-with-their-places-and-owners";
/** 30px for each folder and table, and the padding below them. */
const LIST_HEIGHT = (FOLDERS.length + TABLES.length) * 30 + 16;

/** The checkbox and the button of every row, in the order of the list. */
const TAB_STOPS = FOLDERS.flatMap((folder) => [
  `${folder} 전체를 캔버스에 표시`,
  `${folder}70`,
  ...TABLES.filter((name) => name.startsWith(folder)).flatMap((name) => [`${name} 캔버스에 표시`, name]),
]);

async function openTables(page: Page, tables: string[]) {
  await page.getByRole("button", { name: "DDL Import", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Import DDL", exact: true });
  await dialog.getByRole("textbox", { name: "DDL input", exact: true })
    .fill(tables.map((name) => `CREATE TABLE \`${name}\` (id INT);`).join("\n"));
  await dialog.getByRole("radio", { name: "Replace current diagram", exact: true }).check();
  await dialog.getByRole("button", { name: "Import", exact: true }).click();
  await expect(page.getByRole("status")).toContainText(`Entities: ${tables.length}`);
}

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("erd-tool:welcome-dismissed", "1"));
  await page.goto("/");
  await openTables(page, TABLES);
});

/** Tab as fast as the browser takes it, without waiting for a frame. Returns where the focus went. */
async function rushTab(page: Page, times: number, shift = false): Promise<Array<string | null>> {
  const stops = await page.evaluateHandle(() => {
    const seen: Array<string | null> = [];
    document.addEventListener("focusin", ({ target }) => {
      const element = target as Element;
      seen.push(element.getAttribute("aria-label") ?? element.textContent);
    });
    return seen;
  });
  const client = await page.context().newCDPSession(page);
  const press = { type: "rawKeyDown", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9, modifiers: shift ? 8 : 0 } as const;
  await Promise.all(Array.from({ length: times }, () => client.send("Input.dispatchKeyEvent", press)));
  return stops.jsonValue();
}

const rows = (page: Page) => page.locator(".tree-table");
const row = (page: Page, name: string) => rows(page).filter({ has: page.getByText(name, { exact: true }) });
const scrollTop = (page: Page) => page.locator(".tree").evaluate((list) => list.scrollTop);
const scrollTree = (page: Page, top: number) => page.locator(".tree").evaluate((list, value) => { list.scrollTop = value; }, top);

test("Tab reaches every table of an explorer that draws only some of them", async ({ page }) => {
  expect(await rows(page).count()).toBeLessThan(80);
  await page.locator(".chip").last().focus();
  expect(await rushTab(page, TAB_STOPS.length)).toEqual(TAB_STOPS);
  await expect(row(page, "gamma_69")).toBeInViewport({ ratio: 0.9 });
  expect(await rushTab(page, 60, true)).toEqual(TAB_STOPS.slice(-61, -1).reverse());
  expect(await rows(page).count()).toBeLessThan(80);
});

test("Tab goes on from the row used last, although it is scrolled away", async ({ page }) => {
  // The focus stays there, also through a dialog.
  const checkbox = row(page, "alpha_20").getByRole("checkbox");
  await checkbox.focus();
  await scrollTree(page, LIST_HEIGHT);
  await expect(row(page, "gamma_69")).toBeInViewport({ ratio: 0.9 });
  await expect(checkbox).toBeFocused();
  await page.keyboard.press("Control+k");
  await expect(page.getByRole("combobox", { name: "Search tables and columns" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(checkbox).toBeFocused();

  // The space above the drawn rows changes on the way, and the list must not follow it.
  await scrollTree(page, LIST_HEIGHT);
  await expect(row(page, "gamma_69")).toBeInViewport({ ratio: 0.9 });
  expect((await rushTab(page, 60)).at(-1)).toBe("alpha_50 캔버스에 표시");
  await expect(row(page, "alpha_60")).toBeAttached();
  await expect(row(page, "alpha_50")).toBeInViewport({ ratio: 0.9 });

  // A press beside the checkbox gives the focus to nothing, but Tab starts there.
  await row(page, "alpha_55").click({ position: { x: 5, y: 15 } });
  await scrollTree(page, LIST_HEIGHT);
  await expect(row(page, "gamma_69")).toBeInViewport({ ratio: 0.9 });
  await page.keyboard.press("Tab");
  await expect(row(page, "alpha_55").getByRole("checkbox")).toBeFocused();
  await expect(row(page, "alpha_55")).toBeInViewport({ ratio: 0.9 });
  await scrollTree(page, LIST_HEIGHT);
  await expect(row(page, "gamma_69")).toBeInViewport({ ratio: 0.9 });
  await page.keyboard.press("Shift+Tab");
  await expect(row(page, "alpha_54").getByRole("button")).toBeFocused();
  await expect(row(page, "alpha_54")).toBeInViewport({ ratio: 0.9 });
});

test("a name in the explorer takes the two lines that fit in its row", async ({ page }) => {
  const measure = (name: string) => row(page, name).locator("code").evaluate((element) => {
    const lines = (height: number) => Math.round(height / parseFloat(getComputedStyle(element).lineHeight));
    return {
      row: element.closest("li")!.offsetHeight,
      lines: lines(element.scrollHeight),
      drawnLines: lines(element.clientHeight),
      cutAtTheSide: element.scrollWidth > element.clientWidth,
    };
  });
  expect(await measure("alpha_3")).toEqual({ row: 30, lines: 1, drawnLines: 1, cutAtTheSide: false });
  expect(await measure(TWO_LINES)).toEqual({ row: 30, lines: 2, drawnLines: 2, cutAtTheSide: false });
  expect(await measure(THREE_LINES)).toEqual({ row: 30, lines: 3, drawnLines: 2, cutAtTheSide: false });
  // The list counts on this height also where text is enlarged.
  await page.addStyleTag({ content: ".tree code { font-size: 20px !important; }" });
  expect(await measure(TWO_LINES)).toMatchObject({ row: 30, drawnLines: 1 });
});

test("the explorer keeps its place when a filter is removed or set", async ({ page }) => {
  const filter = (name: string) => page.getByRole("group", { name: "도메인" }).getByRole("button", { name, exact: true });
  await filter("beta").click();
  await expect(rows(page)).toHaveCount(70);
  await scrollTree(page, 870);
  await expect(row(page, "beta_28")).toBeInViewport({ ratio: 0.9 });
  await filter("전체").click();
  // The folder before it has 71 rows.
  await expect.poll(() => scrollTop(page)).toBe(3000);
  await expect(row(page, "beta_28")).toBeInViewport({ ratio: 0.9 });

  // And when the event of the last scroll is still to come.
  await filter("beta").evaluate((button) => {
    document.querySelector(".tree")!.scrollTop = 2700;
    (button as HTMLElement).click();
  });
  await expect.poll(() => scrollTop(page)).toBe(570);
  await expect(row(page, "beta_18")).toBeInViewport({ ratio: 0.9 });

  // The betas alone are too few to scroll that far, but the way back is not forgotten.
  await filter("beta").click();
  await scrollTree(page, 3960);
  await expect(row(page, "beta_60")).toBeInViewport({ ratio: 0.9 });
  await filter("beta").click();
  await expect.poll(() => scrollTop(page)).toBeLessThan(1800);
  await filter("beta").click();
  await expect.poll(() => scrollTop(page)).toBe(3960);

  // Rows take the place of the space above the drawn ones, and nothing moves.
  await scrollTree(page, 990);
  await expect(row(page, "alpha_32")).toBeInViewport({ ratio: 0.9 });
  await filter("alpha").click();
  await expect(rows(page)).toHaveCount(70);
  await expect.poll(() => scrollTop(page)).toBe(990);
  await expect(row(page, "alpha_32")).toBeInViewport({ ratio: 0.9 });
  await filter("alpha").click();

  // Where the first tables on screen go, the next folder stays.
  for (const name of FOLDERS) await filter(name).click();
  await scrollTree(page, 3960);
  await expect(row(page, "beta_60")).toBeInViewport({ ratio: 0.9 });
  await filter("beta").click();
  await expect.poll(() => scrollTop(page)).toBe(1830);
  await expect(row(page, "gamma_0")).toBeInViewport({ ratio: 0.9 });
});

test("the explorer keeps its place when a filter leaves none of the rows on screen", async ({ page }) => {
  const filter = (name: string) => page.getByRole("group", { name: "도메인" }).getByRole("button", { name, exact: true });
  await openTables(page, TABLES.filter((name) => !/^beta_6/.test(name)));
  await scrollTree(page, 1650);
  await expect(row(page, "alpha_54")).toBeInViewport({ ratio: 0.9 });
  await expect(page.locator(".tree-folder", { hasText: "beta" })).not.toBeInViewport();
  // The betas alone are too few to scroll that far, so the list is at its end then.
  await filter("beta").click();
  await expect(row(page, "beta_59")).toBeInViewport({ ratio: 0.9 });
  const end = await scrollTop(page);
  expect(end).toBeLessThan(1650);
  await filter("전체").click();
  // The folder before them has 71 rows.
  await expect.poll(() => scrollTop(page)).toBe(71 * 30 + end);
  await expect(row(page, "beta_59")).toBeInViewport({ ratio: 0.9 });
});

test("the explorer does not follow a table to another group", async ({ page }) => {
  await scrollTree(page, 3000);
  await row(page, "beta_28").getByRole("button").click();
  await page.getByRole("tab", { name: "편집", exact: true }).click();
  await page.getByLabel("Domain (도메인)", { exact: true }).pressSequentially("gamma");
  await expect(page.locator(".tree-folder", { hasText: "gamma" })).toContainText("71");
  // One row less above the next table, which was the second on screen.
  await expect.poll(() => scrollTop(page)).toBe(2970);
  await expect(row(page, "beta_29")).toBeInViewport({ ratio: 0.9 });
});

test("the explorer is at its end again after the window was higher for a while", async ({ page }) => {
  const { width, height } = page.viewportSize()!;
  await scrollTree(page, LIST_HEIGHT);
  // Drawn as soon as the list knows where it is. A higher window draws rows further up as well.
  await expect(row(page, "gamma_40")).toBeAttached();
  await expect(row(page, "gamma_20")).not.toBeAttached();
  const end = await scrollTop(page);
  await page.setViewportSize({ width, height: height + 300 });
  await expect(row(page, "gamma_20")).toBeAttached();
  expect(await scrollTop(page)).toBe(end - 300);
  await page.setViewportSize({ width, height });
  await expect.poll(() => scrollTop(page)).toBe(end);
});

test("a filter and its end leave the explorer in its place in a low window", async ({ page }) => {
  // The whole panel scrolls there. The filters are then out of view, but may still have the focus.
  await page.setViewportSize({ width: 1280, height: 420 });
  await page.getByRole("group", { name: "도메인" }).getByRole("button", { name: "gamma", exact: true }).focus();
  const panel = page.locator(".explorer");
  const panelTop = () => panel.evaluate((element) => element.scrollTop);
  await panel.evaluate((element) => { element.scrollTop = 4000; });
  await expect(row(page, "beta_57")).toBeInViewport({ ratio: 0.9 });
  await page.keyboard.press("Space");
  await expect(rows(page)).toHaveCount(70);
  await expect.poll(panelTop).toBeLessThan(3000);
  await page.keyboard.press("Space");
  await expect.poll(panelTop).toBe(4000);
  await expect(row(page, "beta_57")).toBeInViewport({ ratio: 0.9 });
});

// With less motion, App.css gives every element a short transition, which must not move the rows.
for (const reducedMotion of ["no-preference", "reduce"] as const) {
  test(`the explorer shows its rows in the frame of a jump, with ${reducedMotion} for motion`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion });
    const tree = page.locator(".tree");
    expect(await tree.evaluate((list) => list.scrollHeight)).toBe(LIST_HEIGHT);
    // From where the folder of the target is drawn as well, so that the space above it changes.
    await scrollTree(page, 1500);
    await expect(row(page, "beta_0")).toBeAttached();
    const [scrollTop, tops] = await tree.evaluate((list) => new Promise<[number, number[]]>((resolve) => {
      list.scrollTop = 3000;
      // The scroll event comes right before this.
      requestAnimationFrame(() => {
        const { top, bottom } = list.getBoundingClientRect();
        const visible = [...list.querySelectorAll(".tree-table")].map((item) => item.getBoundingClientRect())
          .filter((box) => box.bottom > top && box.top < bottom);
        requestAnimationFrame(() => resolve([list.scrollTop, visible.map((box) => box.top - top)]));
      });
    }));
    expect(scrollTop).toBe(3000);
    expect(tops.length).toBeGreaterThan(10);
    expect(tops).toEqual(tops.map((_, index) => index * 30));
    expect((await new AxeBuilder({ page }).include(".explorer").analyze()).violations.map(({ id }) => id)).toEqual([]);
  });
}

test("the explorer shows its rows where the filters leave the list no room in the panel", async ({ page }) => {
  // As with a hundred folders and more. The list is then below the panel, and very low.
  await page.addStyleTag({ content: ".chips { height: 2000px; }" });
  await scrollTree(page, 3000);
  await expect(row(page, "beta_28")).toBeAttached();
});

test("the search draws more results as they are needed, up to the last", async ({ page }) => {
  await page.keyboard.press("Control+k");
  const search = page.getByRole("combobox", { name: "Search tables and columns" });
  const results = page.getByRole("option");
  const active = page.locator("[role=option][aria-selected=true]");
  await expect(search).toBeFocused();
  await expect(page.locator(".entity-navigator-summary")).toHaveText(`${TABLES.length} tables`);
  await expect(results).toHaveCount(61);
  expect((await new AxeBuilder({ page }).include(".entity-navigator").analyze()).violations.map(({ id }) => id)).toEqual([]);

  for (let step = 0; step < 62; step++) await search.press("ArrowDown");
  await expect(active).toContainText("alpha_62");
  await expect(active).toBeInViewport({ ratio: 0.9 });
  expect(await results.count()).toBeLessThan(150);

  // Around the start to the last result.
  await search.fill("a");
  await search.press("ArrowUp");
  await expect(active).toContainText("gamma_69");
  await expect(active).toBeInViewport({ ratio: 0.9 });
  await expect(results.nth(-2)).toContainText("gamma_68");
  await search.press("Enter");
  await expect(page.getByRole("complementary", { name: "테이블 상세 정보" }).getByRole("heading", { level: 2 }))
    .toHaveText("gamma_69");

  // The scroll bar covers the whole list, and Shift+Tab goes to its end.
  await page.keyboard.press("Control+k");
  await page.locator(".entity-navigator-results").evaluate((list) => { list.scrollTop = list.scrollHeight / 2; });
  await expect(results.filter({ hasText: "beta_35" })).toBeInViewport();
  await expect(search).toBeFocused();
  expect(await rushTab(page, 3, true)).toEqual(["gamma_691 columns", "gamma_681 columns", "gamma_671 columns"]);
});
