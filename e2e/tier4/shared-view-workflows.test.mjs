import assert from "node:assert/strict";
import { test } from "node:test";
import { startBrowserApp } from "../helpers/browser-harness.mjs";

const COPIED = "현재 포커스 화면 링크가 복사되었습니다";

async function openSavedSample(app, name) {
  const { page } = app;
  await app.gotoApp("/");
  await app.unlockEditor();
  await page.getByRole("button", { name: "이커머스 샘플 보기" }).click();
  await page.locator(".toolbar").getByRole("button", { name: "Save As", exact: true }).click();
  await page.getByLabel("Project name").fill(name);
  await page.getByRole("button", { name: "Save Copy" }).click();
  await page.locator(".statusbar").filter({ hasText: "Saved" }).waitFor({ timeout: 5_000 });
}

async function openTeammate(app, url, viewport = { width: 1280, height: 800 }) {
  const context = await app.browser.newContext({ viewport });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error));
  await page.goto(url);
  return { page, errors };
}

/** The address bar follows the view after a short delay. */
async function waitForSearch(page, pattern) {
  await page.waitForFunction((source) => new RegExp(source).test(decodeURIComponent(location.search)), pattern.source);
  return new URL(page.url());
}

test("T4-11 (Teammate Persona): a copied link reopens the same focus, filter and camera for someone else", async () => {
  const app = await startBrowserApp({ serverEnv: { PROJECT_READ_ACCESS: "public" } });
  try {
    const { page } = app;
    await app.context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: app.url });
    await openSavedSample(app, "쇼핑몰 v2");

    await page.getByRole("button", { name: "주문/결제", exact: true }).first().click();
    await page.getByRole("button", { name: /^orders/ }).click();
    await page.getByRole("tab", { name: "관계 흐름" }).click();
    await page.getByRole("button", { name: "2단계" }).click();
    await page.getByRole("button", { name: "확대" }).click();
    await page.getByRole("button", { name: "공유", exact: true }).click();
    await page.locator(".toast").filter({ hasText: COPIED }).waitFor({ timeout: 3_000 });

    const link = new URL(await page.evaluate(() => navigator.clipboard.readText()));
    assert.equal(link.searchParams.get("project"), "쇼핑몰 v2");
    assert.equal(link.searchParams.get("domain"), "order");
    assert.equal(link.searchParams.get("focus"), "orders");
    assert.equal(link.searchParams.get("depth"), "2");
    // The address bar says the same thing as the button.
    assert.equal((await waitForSearch(page, /depth=2/)).search, link.search);

    const teammate = await openTeammate(app, link.href);
    await teammate.page.locator(".statusbar").filter({ hasText: "Entities: 7" }).waitFor({ timeout: 5_000 });
    assert.equal(await teammate.page.getByRole("heading", { name: "orders" }).innerText(), "orders");
    assert.equal(
      await teammate.page.getByRole("button", { name: "주문/결제", exact: true }).first().getAttribute("aria-pressed"),
      "true",
    );
    assert.ok((await teammate.page.locator(".statusbar").innerText()).includes(`Zoom: ${link.searchParams.get("zoom")}%`));
    // The view that opened describes itself with the link it came from.
    await teammate.page.waitForTimeout(600);
    assert.equal(new URL(teammate.page.url()).search, link.search);

    // Both people see each other. Coming back to a tab refreshes the list without waiting for the next heartbeat.
    const comeBack = () => page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await teammate.page.locator('.avatars[aria-label*="2명"]').waitFor({ timeout: 5_000 });
    await comeBack();
    await page.locator('.avatars[aria-label*="2명"]').waitFor({ timeout: 5_000 });
    await teammate.page.goto("about:blank");
    await comeBack();
    await page.locator('.avatars[aria-label*="1명"]').waitFor({ timeout: 5_000 });

    assert.deepEqual(teammate.errors, []);
    assert.deepEqual(app.pageErrors, []);
  } finally {
    await app.close();
  }
});

test("T4-12 (Teammate Persona): a link to a private project asks for the password, then opens the shared join path", async () => {
  const app = await startBrowserApp();
  try {
    await openSavedSample(app, "private-shop");
    const url = `${app.url}/?project=private-shop&path=users,discount_coupons`;
    const { page, errors } = await openTeammate(app, url);

    await page.getByText("비공개 프로젝트입니다", { exact: false }).waitFor({ timeout: 5_000 });
    await page.locator(".statusbar").filter({ hasText: "Entities: 0" }).waitFor();
    await page.getByRole("button", { name: "잠금 풀기" }).click();
    await page.locator('input[type="password"]').fill(app.server.editPassword);
    await page.getByRole("button", { name: "Unlock", exact: true }).click();

    await page.locator(".statusbar").filter({ hasText: "Entities: 7" }).waitFor({ timeout: 5_000 });
    const banner = page.getByRole("region", { name: "조인 경로" });
    assert.match(await banner.innerText(), /조인 3번/);
    assert.deepEqual(
      (await banner.getByRole("listitem").allInnerTexts()).filter((text) => /[a-z]/.test(text)),
      ["users", "orders", "order_items", "discount_coupons"],
    );

    // A link to something that does not exist says so instead of showing an empty app.
    const missing = await openTeammate(app, `${app.url}/?project=nope`);
    await missing.page.getByText("비공개 프로젝트입니다", { exact: false }).waitFor({ timeout: 5_000 });
    await page.goto(`${app.url}/?project=nope`);
    await page.getByText("nope", { exact: false }).first().waitFor({ timeout: 5_000 });
    assert.equal(await page.getByRole("button", { name: "잠금 풀기" }).count(), 0);

    assert.deepEqual([...errors, ...missing.errors, ...app.pageErrors], []);
  } finally {
    await app.close();
  }
});
