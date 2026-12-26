import { expect, test, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import AxeBuilder from "@axe-core/playwright";

const TABLES = ["users", "shipping_addresses", "orders", "order_items", "payments", "products", "discount_coupons"];

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("erd-tool:welcome-dismissed", "1"));
});

async function openSample(page: Page) {
  await page.goto("/");
  await page.getByRole("button", { name: "이커머스 샘플 보기" }).click();
  await expect(page.getByRole("status")).toContainText("Entities: 7");
}

const table = (page: Page, name: string) => page.locator(".tree-table button", { has: page.getByText(name, { exact: true }) });
const drawer = (page: Page) => page.getByRole("complementary", { name: "테이블 상세 정보" });
const param = (page: Page, key: string) => new URL(page.url()).searchParams.get(key);

/** Table positions in world coordinates, read from a JSON export. */
async function readPositions(page: Page): Promise<Map<string, { x: number; y: number }>> {
  await page.locator(".toolbar").getByRole("button", { name: "Export" }).click();
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    page.getByRole("menuitem", { name: "JSON (.json)" }).click(),
  ]);
  const { entities } = JSON.parse(readFileSync(await download.path(), "utf8")) as {
    entities: Array<{ name: string; position: { x: number; y: number } }>;
  };
  return new Map(entities.map((entity) => [entity.name, entity.position]));
}

/** Where the header of a table is on screen, from its position and the camera in the address bar. */
async function headerPoint(page: Page, name: string) {
  const position = (await readPositions(page)).get(name)!;
  await page.waitForTimeout(500); // the address bar follows after a short delay
  const [x, y, zoom] = ["x", "y", "zoom"].map((key) => Number(param(page, key)));
  const box = (await page.locator(".canvas-container > canvas").boundingBox())!;
  const scale = zoom / 100;
  return {
    x: box.x + box.width / 2 + (position.x + 30 - x) * scale,
    y: box.y + box.height / 2 + (position.y + 12 - y) * scale,
  };
}

test("focus: selecting a table opens its details and follows its relations", async ({ page }) => {
  await openSample(page);

  // The sample opens on orders.
  await expect(drawer(page).getByRole("heading", { level: 2 })).toHaveText("orders");
  await expect(drawer(page)).toContainText("주문");
  await expect(drawer(page).locator(".column-list li")).toHaveCount(7);
  await expect(page.locator(".flow-overlay canvas")).toHaveAttribute("data-active", "true");
  await expect.poll(() => param(page, "focus")).toBe("orders");
  expect(param(page, "depth")).toBe("1");

  await drawer(page).getByRole("tab", { name: "관계 흐름" }).click();
  await expect(drawer(page).locator(".link-list button")).toHaveCount(4);
  await drawer(page).getByRole("button", { name: /^payments/ }).click();
  await expect(drawer(page).getByRole("heading", { level: 2 })).toHaveText("payments");
  // Still on the same tab, one click from the way back.
  await expect(drawer(page).getByRole("tab", { name: "관계 흐름" })).toHaveAttribute("aria-selected", "true");
  await drawer(page).getByRole("button", { name: "3단계" }).click();
  await expect.poll(() => new URL(page.url()).search).toMatch(/focus=payments&depth=3/);

  await page.keyboard.press("Escape");
  await expect(drawer(page)).toHaveCount(0);
  await expect(page.locator(".flow-overlay canvas")).toHaveAttribute("data-active", "false");
});

test("search: physical, logical and column names jump to the table", async ({ page }) => {
  await openSample(page);
  for (const [query, name] of [["discount", "discount_coupons"], ["회원", "users"], ["paid_at", "payments"]]) {
    await page.keyboard.press("Control+k");
    await page.getByRole("combobox", { name: "Search tables and columns" }).fill(query);
    await page.keyboard.press("Enter");
    await expect(drawer(page).getByRole("heading", { level: 2 })).toHaveText(name);
  }
  await expect(drawer(page).locator("[data-selected] .column-name")).toHaveText("paid_at");
});

test("filters: domains and checkboxes decide what is on the canvas", async ({ page }) => {
  await openSample(page);
  const chips = page.locator(".chips");
  await chips.getByRole("button", { name: "인증/회원" }).click();
  await chips.getByRole("button", { name: "상품/재고" }).click();
  await expect.poll(() => param(page, "domain")).toBe("member,product");
  await expect(page.locator(".tree-table")).toHaveCount(4);
  await chips.getByRole("button", { name: "전체" }).click();
  await expect(page.locator(".tree-table")).toHaveCount(7);

  await page.getByRole("checkbox", { name: "payments 캔버스에 표시" }).uncheck();
  await expect.poll(() => param(page, "hide")).toBe("payments");
  // Jumping to a hidden table brings it back.
  await table(page, "payments").click();
  await expect(page.getByRole("checkbox", { name: "payments 캔버스에 표시" })).toBeChecked();
});

test("pathfinder: Shift+click on two tables lights the shortest join path", async ({ page }) => {
  // With orders in focus, as the sample opens. The first click only sets the
  // start: the view stays put, so the second table is still where it was.
  await openSample(page);

  const banner = page.getByRole("region", { name: "조인 경로" });
  const from = await headerPoint(page, "users");
  const to = await headerPoint(page, "discount_coupons");
  await page.keyboard.down("Shift");
  await page.mouse.click(from.x, from.y);
  await expect(banner).toContainText("도착 테이블을 선택하세요");
  await page.mouse.click(to.x, to.y);
  await page.keyboard.up("Shift");

  await expect(banner).toContainText("조인 3번");
  await expect(banner.getByRole("button", { name: /^(users|orders|order_items|discount_coupons)$/ })).toHaveCount(4);
  await expect.poll(() => param(page, "path")).toBe("users,discount_coupons");

  await page.keyboard.press("Escape");
  await expect(banner).toHaveCount(0);

  // The same without a pointer: start in the drawer, finish in the explorer.
  await table(page, "payments").click();
  await drawer(page).getByRole("tab", { name: "관계 흐름" }).click();
  await drawer(page).getByRole("button", { name: "여기서 조인 경로 찾기" }).click();
  await table(page, "products").click();
  await expect(banner).toContainText("조인 3번");
});

test("sharing: the link is copied with a notice, and a reload brings the view back", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await openSample(page);
  await table(page, "users").click();
  await page.getByRole("button", { name: "전체", exact: true }).last().click();
  await drawer(page).getByRole("button", { name: "이 상태로 링크 복사" }).click();
  await expect(page.locator(".toast")).toContainText("현재 포커스 화면 링크가 복사되었습니다");
  // Everybody has the sample, so there is nothing to warn about.
  await expect(page.locator(".toast")).not.toContainText("다른 사람은 이 링크로 열 수 없습니다");
  const sampleLink = await page.evaluate(() => navigator.clipboard.readText());
  await expect.poll(() => page.url()).toBe(sampleLink);
  await page.reload();
  await expect(drawer(page).getByRole("heading", { level: 2 })).toHaveText("users");
  await expect.poll(() => page.url()).toBe(sampleLink);

  // Once it is changed it is a draft. Offline there is no server copy, and the notice says so.
  await page.locator(".toolbar").getByRole("button", { name: "Add Entity" }).click();
  // The new, empty table opened on the edit tab. That is not carried over.
  await table(page, "users").click();
  await drawer(page).getByRole("button", { name: "이 상태로 링크 복사" }).click();
  await expect(page.locator(".toast")).toContainText("다른 사람은 이 링크로 열 수 없습니다");
  const link = await page.evaluate(() => navigator.clipboard.readText());
  expect(link).not.toContain("sample=");
  await expect.poll(() => page.url()).toBe(link);

  await drawer(page).getByRole("button", { name: "SELECT 쿼리 복사" }).click();
  await expect(page.locator(".toast")).toContainText("users SELECT 쿼리가 복사되었습니다");
  expect(await page.evaluate(() => navigator.clipboard.readText())).toMatch(/^-- 회원\nSELECT\n {2}id,[\s\S]+FROM users\nLIMIT 100;\n$/);
  await drawer(page).getByRole("combobox", { name: "SELECT 쿼리를 실행할 데이터베이스" }).selectOption("mysql");

  await page.waitForTimeout(1_200); // the local draft is written after a pause
  await page.reload();
  await page.getByRole("button", { name: "Restore" }).click();
  await expect(drawer(page).getByRole("heading", { level: 2 })).toHaveText("users");
  await expect(drawer(page).getByRole("combobox")).toHaveValue("mysql"); // remembered
  await expect.poll(() => page.url()).toBe(link);
});

test("links: a view in the address bar is not applied to an unrelated diagram", async ({ page }) => {
  await page.goto("/?focus=orders&zoom=300&x=90000&y=90000&hide=users");
  await page.getByRole("button", { name: "이커머스 샘플 보기" }).click();
  await expect(page.getByRole("checkbox", { name: "users 캔버스에 표시" })).toBeChecked();
  await expect.poll(() => param(page, "hide")).toBeNull();
  expect(Number(param(page, "zoom"))).toBeLessThanOrEqual(100);
  await expect(page.locator(".toast")).toHaveCount(0);
});

test("relation mode: every column can be picked, and Escape leaves the mode", async ({ page }) => {
  await openSample(page);
  await page.getByRole("button", { name: "뷰 초기화" }).click();
  const relations = page.getByRole("status");
  await expect(relations).toContainText("Relations: 7");

  await page.locator(".toolbar").getByRole("button", { name: "1:N", exact: true }).click();
  await expect(relations).toContainText("Mode: Add Relation");
  await page.keyboard.press("Escape");
  await expect(relations).not.toContainText("Mode: Add Relation");

  await page.locator(".toolbar").getByRole("button", { name: "1:N", exact: true }).click();
  // `email` and `recipient_name` are not keys, so at this zoom they are normally folded away.
  const row = async (name: string, index: number) => {
    const header = await headerPoint(page, name);
    const zoom = Number(param(page, "zoom")) / 100;
    return { x: header.x, y: header.y + (58 - 12 + 28 * (index + 0.5)) * zoom };
  };
  const [from, to] = [await row("users", 1), await row("shipping_addresses", 2)];
  await page.mouse.click(from.x, from.y);
  await page.mouse.click(to.x, to.y);
  await expect(relations).toContainText("Relations: 8");
  await expect(relations).not.toContainText("Mode: Add Relation");
});

test("keyboard: focus is never lost when a panel closes, and shortcuts work after a checkbox", async ({ page }) => {
  await openSample(page);
  const focused = () => page.evaluate(() => document.activeElement?.tagName);
  await drawer(page).getByRole("tab", { name: "관계 흐름" }).click();
  await drawer(page).getByRole("button", { name: /^payments/ }).focus();
  await page.keyboard.press("Enter");
  await expect(drawer(page).getByRole("heading", { level: 2 })).toBeFocused();
  await drawer(page).getByRole("button", { name: "여기서 조인 경로 찾기" }).focus();
  await page.keyboard.press("Enter");
  expect(await focused()).toBe("CANVAS");
  await page.getByRole("button", { name: "조인 경로 닫기" }).focus();
  await page.keyboard.press("Enter");
  expect(await focused()).toBe("CANVAS");

  await table(page, "orders").click();
  await page.getByRole("checkbox", { name: "users 캔버스에 표시" }).click();
  await page.keyboard.press("Escape");
  await expect(drawer(page)).toHaveCount(0);
});

test("canvas: a new table and an imported file are brought into view", async ({ page }) => {
  await openSample(page);
  await page.getByRole("button", { name: "뷰 초기화" }).click();
  const canvas = (await page.locator(".canvas-container > canvas").boundingBox())!;
  await page.mouse.move(canvas.x + 300, canvas.y + 300);
  await page.mouse.wheel(3_000, 0);
  await page.locator(".toolbar").getByRole("button", { name: "Add Entity" }).click();
  await expect(drawer(page).getByRole("heading", { level: 2 })).toHaveText("table_8");
  const visible = (await page.locator(".canvas-container > canvas").boundingBox())!; // the drawer took some
  const added = await headerPoint(page, "table_8");
  expect(added.x).toBeGreaterThan(visible.x);
  expect(added.x).toBeLessThan(visible.x + visible.width);
  expect(added.y).toBeGreaterThan(visible.y);
  expect(added.y).toBeLessThan(visible.y + visible.height);

  // Nor does a join path that is on screen dim it.
  await table(page, "users").click();
  await drawer(page).getByRole("tab", { name: "관계 흐름" }).click();
  await drawer(page).getByRole("button", { name: "여기서 조인 경로 찾기" }).click();
  await table(page, "payments").click();
  await expect.poll(() => param(page, "path")).toBe("users,payments");
  await page.locator(".toolbar").getByRole("button", { name: "Add Entity" }).click();
  await expect.poll(() => param(page, "focus")).toBe("table_9");
  expect(param(page, "path")).toBeNull();

  // Far away from everything, then a file is imported.
  await page.mouse.move(canvas.x + 300, canvas.y + 300); // from the export menu
  await page.mouse.wheel(20_000, 20_000);
  await expect.poll(() => Number(param(page, "x"))).toBeGreaterThan(10_000);
  const imported = { id: "e", name: "imported", position: { x: 0, y: 0 }, width: 200, height: 68, columns: [] };
  const choosing = page.waitForEvent("filechooser");
  await page.locator(".toolbar").getByRole("button", { name: "Import", exact: true }).click();
  await (await choosing).setFiles({
    name: "small.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify({ version: 1, name: "small", entities: [imported], relations: [] })),
  });
  await expect(page.getByRole("status")).toContainText("Entities: 1");
  await expect.poll(() => Number(param(page, "x"))).toBeLessThan(1_000);
});

test("dialogs: ending Korean input with Enter selects nothing, and a press beside the dialog keeps the focus", async ({ page }) => {
  await openSample(page);
  const client = await page.context().newCDPSession(page);
  const opener = page.locator(".toolbar").getByRole("button", { name: "Find" });
  const dialog = page.getByRole("dialog");
  await opener.click();
  const input = dialog.getByRole("combobox");
  await expect(input).toBeFocused();
  await client.send("Input.imeSetComposition", { text: "결제", selectionStart: 2, selectionEnd: 2 });
  await client.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 229 });
  await expect(dialog).toBeVisible();
  await client.send("Input.insertText", { text: "결제" });
  await page.keyboard.press("Enter");
  await expect(dialog).toHaveCount(0);
  await expect(drawer(page).getByRole("heading", { level: 2 })).toHaveText("payments");

  await opener.click();
  await expect(input).toBeFocused();
  await page.mouse.click(5, 400);
  await expect(dialog).toHaveCount(0);
  await expect(opener).toBeFocused();
});

test.describe("on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test("a tap only does what was tapped, although the drawer opens under the finger", async ({ page }) => {
    await openSample(page);
    await page.getByRole("button", { name: "뷰 초기화" }).click();
    const point = await headerPoint(page, "payments");
    // Bring payments to where the + button will be once the drawer is open.
    const spot = { x: 354, y: 439 };
    const zoom = param(page, "zoom");
    const client = await page.context().newCDPSession(page);
    const touch = (type: "touchStart" | "touchMove" | "touchEnd", at?: { x: number; y: number }) =>
      client.send("Input.dispatchTouchEvent", { type, touchPoints: at ? [at] : [] });
    const from = { x: 60, y: 500 };
    await touch("touchStart", from);
    for (let step = 1; step <= 12; step++) {
      await touch("touchMove", {
        x: from.x + ((spot.x - point.x) * step) / 12,
        y: from.y + ((spot.y - point.y) * step) / 12,
      });
      await page.waitForTimeout(16);
    }
    // Chromium leaves out the click of a tap that comes right after a fast swipe.
    await page.waitForTimeout(300);
    await touch("touchEnd");
    await page.waitForTimeout(600);
    await page.touchscreen.tap(spot.x, spot.y);
    await expect(drawer(page).getByRole("heading", { level: 2 })).toHaveText("payments");
    await expect(drawer(page).getByRole("tab", { name: "컬럼 정보" })).toHaveAttribute("aria-selected", "true");
    await page.waitForTimeout(500);
    expect(param(page, "zoom")).toBe(zoom);
  });

  test("two fingers zoom around their middle, and never select a table", async ({ page }) => {
    await openSample(page);
    await page.getByRole("button", { name: "뷰 초기화" }).click();
    await expect.poll(() => param(page, "focus")).toBeNull();
    await page.waitForTimeout(500);
    const before = Number(param(page, "zoom"));
    const client = await page.context().newCDPSession(page);
    const fingers = (...points: Array<[number, number]>) => points.map(([x, y], id) => ({ x, y, id }));
    const touch = (type: "touchStart" | "touchMove" | "touchEnd", touchPoints: ReturnType<typeof fingers>) =>
      client.send("Input.dispatchTouchEvent", { type, touchPoints });
    await touch("touchStart", fingers([180, 450]));
    await touch("touchStart", fingers([180, 450], [220, 450]));
    for (let step = 1; step <= 5; step++) await touch("touchMove", fingers([180 - 12 * step, 450], [220 + 12 * step, 450]));
    await touch("touchEnd", []);
    await expect.poll(() => Number(param(page, "zoom"))).toBeGreaterThan(before * 3);
    await expect(drawer(page)).toHaveCount(0);
  });

  test("the explorer makes way for the table it opens, and holds the menu items", async ({ page }) => {
    await openSample(page);
    await page.getByRole("button", { name: "테이블 탐색기 펼치기" }).click();
    await page.getByRole("button", { name: "밝은 테마로", exact: true }).click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
    await page.getByRole("button", { name: "초대", exact: true }).click();
    await expect(page.getByRole("dialog")).toBeVisible();
    await page.keyboard.press("Escape");
    await table(page, "payments").click();
    await expect(page.getByRole("complementary", { name: "테이블 탐색기" })).toHaveCount(0);
    await expect(drawer(page).getByRole("heading", { level: 2 })).toHaveText("payments");

    // On its side, the drawer stands beside the canvas and scrolls as a whole.
    await page.setViewportSize({ width: 844, height: 390 });
    await drawer(page).getByRole("tab", { name: "편집" }).click();
    await drawer(page).getByRole("textbox").first().scrollIntoViewIfNeeded();
    await expect(drawer(page).getByRole("textbox").first()).toBeInViewport({ ratio: 1 });
    expect((await page.locator(".canvas-container").boundingBox())!.width).toBeGreaterThan(400);
  });
});

for (const [width, height, theme] of [[1440, 900, "dark"], [1024, 768, "light"], [390, 844, "dark"]] as const) {
  test(`fits and is accessible at ${width}x${height} in the ${theme} theme`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.addInitScript((value) => localStorage.setItem("erd-tool:theme", value), theme);
    await page.setViewportSize({ width, height });
    await openSample(page);
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    const fits = () => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);
    expect(await fits()).toBe(true);

    const violations = async () => (await new AxeBuilder({ page }).analyze()).violations
      .map(({ id, impact, nodes }) => ({ id, impact, nodes: nodes.map((node) => node.target.join(" ")) }));
    expect(await violations()).toEqual([]);

    if (width < 960) await page.getByRole("button", { name: "테이블 탐색기 펼치기" }).click();
    for (const name of TABLES) await expect(table(page, name)).toBeVisible();
    await drawer(page).getByRole("tab", { name: "관계 흐름" }).click({ force: true });
    expect(await fits()).toBe(true);
    expect(await violations()).toEqual([]);
  });
}
