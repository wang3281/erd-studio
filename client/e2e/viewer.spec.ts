import { expect, test, type Page } from "@playwright/test";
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

/** Where the header of a table is on screen, from the shared camera and the saved draft. */
async function headerPoint(page: Page, name: string) {
  const readPosition = () => page.evaluate((tableName) => new Promise<{ x: number; y: number } | null>((resolve) => {
    const open = indexedDB.open("erd-studio", 1);
    open.onsuccess = () => {
      const get = open.result.transaction("drafts", "readonly").objectStore("drafts").get("current");
      get.onsuccess = () => {
        open.result.close();
        const entities = JSON.parse(get.result?.schemaJSON ?? "{}").entities as
          Array<{ name: string; position: { x: number; y: number } }> | undefined;
        resolve(entities?.find((entity) => entity.name === tableName)?.position ?? null);
      };
    };
  }), name);
  await expect.poll(readPosition).not.toBeNull();
  const position = (await readPosition())!;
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
    await page.getByRole("combobox").fill(query);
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
  await openSample(page);
  await page.getByRole("button", { name: "뷰 초기화" }).click();
  await expect(drawer(page)).toHaveCount(0);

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
  // Offline there is no server copy, and the notice says so.
  await expect(page.locator(".toast")).toContainText("다른 사람은 이 링크로 열 수 없습니다");
  const link = await page.evaluate(() => navigator.clipboard.readText());
  await expect.poll(() => page.url()).toBe(link);

  await drawer(page).getByRole("button", { name: "SELECT 쿼리 템플릿 복사" }).click();
  await expect(page.locator(".toast")).toContainText("users SELECT 쿼리가 복사되었습니다");
  expect(await page.evaluate(() => navigator.clipboard.readText())).toMatch(/^-- 회원\nSELECT\n {2}id,[\s\S]+FROM users\nLIMIT 100;\n$/);

  await page.waitForTimeout(1_200); // the local draft is written after a pause
  await page.reload();
  await page.getByRole("button", { name: "Restore" }).click();
  await expect(drawer(page).getByRole("heading", { level: 2 })).toHaveText("users");
  await expect.poll(() => page.url()).toBe(link);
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
