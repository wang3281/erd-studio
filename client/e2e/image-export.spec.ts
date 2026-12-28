import { expect, test, type Download, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("erd-tool:welcome-dismissed", "1"));
  await page.goto("/");
});

const exportButton = (page: Page) => page.locator(".toolbar").getByRole("button", { name: "Export" });

async function openSample(page: Page) {
  await page.getByRole("button", { name: "이커머스 샘플 보기" }).click();
  await expect(page.locator(".statusbar")).toContainText("Entities: 7");
}

async function clickPNG(page: Page) {
  await exportButton(page).click();
  await page.getByRole("menuitem", { name: "PNG (.png)" }).click();
}

/** Size of the pictures, and how many of their color values are far apart. */
async function comparePictures(page: Page, downloads: Download[]) {
  const files = await Promise.all(downloads.map(async (download) => readFileSync(await download.path(), "base64")));
  return page.evaluate(async (files) => {
    const [a, b] = await Promise.all(files.map(async (file) => {
      const image = await createImageBitmap(await (await fetch(`data:image/png;base64,${file}`)).blob());
      const ctx = new OffscreenCanvas(image.width, image.height).getContext("2d")!;
      ctx.drawImage(image, 0, 0);
      return ctx.getImageData(0, 0, image.width, image.height);
    }));
    if (a.width !== b.width || a.height !== b.height) throw new Error("The pictures have different sizes");
    let different = 0;
    // Every fourth value is the opacity, which is always full.
    for (let i = 0; i < a.data.length; i++) if (Math.abs(a.data[i] - b.data[i]) > 64) different++;
    return { width: a.width, height: a.height, different };
  }, files);
}

test("an image is drawn beside the work: same picture as on the page, of the diagram at the click", async ({ page }) => {
  await openSample(page);
  await page.evaluate(() => { Object.assign(window, { NativeWorker: Worker, Worker: undefined }); });
  const [onPage] = await Promise.all([page.waitForEvent("download"), clickPNG(page)]);
  await page.evaluate(() => {
    window.Worker = (window as unknown as { NativeWorker: typeof Worker }).NativeWorker;
    // From here on only the worker can make a picture.
    HTMLCanvasElement.prototype.toBlob = (done) => done(null);
  });

  let started = 0;
  let release = () => {};
  const released = new Promise<void>((resolve) => { release = resolve; });
  await page.route(/image\.worker/, async (route) => {
    started++;
    await released;
    await route.continue();
  });
  const downloading = page.waitForEvent("download");
  await clickPNG(page);
  await expect(exportButton(page)).toHaveAttribute("aria-busy", "true");
  await expect(exportButton(page)).toBeFocused();

  // A second click starts nothing, and what is changed now is not in the picture.
  await exportButton(page).click();
  const item = page.getByRole("menuitem", { name: "Creating PNG…" });
  await expect(item).toHaveAttribute("aria-disabled", "true");
  await item.click({ force: true }); // Without force, Playwright waits until the first export is over.
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Add Entity", exact: true }).click();
  await expect(page.locator(".statusbar")).toContainText("Entities: 8");
  await expect(page.getByRole("alert")).toHaveCount(0);
  release();

  const inWorker = await downloading;
  await expect(exportButton(page)).toHaveAttribute("aria-busy", "false");
  expect(started).toBe(1);
  const { width, height, different } = await comparePictures(page, [onPage, inWorker]);
  expect(width * height).toBeGreaterThan(1_000_000);
  // The corners of the cards are smoothed a little differently. A wrong font changes tens of thousands.
  expect(different).toBeLessThan(100);
});

test("an image does not need the worker, and the person hears about it when there is none", async ({ page }) => {
  await clickPNG(page);
  await expect(page.getByText("The diagram is empty, so there is no image to export")).toBeVisible();

  await openSample(page);
  await page.route(/image\.worker/, (route) => route.abort());
  await Promise.all([page.waitForEvent("download"), clickPNG(page)]);

  await page.evaluate(() => { HTMLCanvasElement.prototype.toBlob = (done) => done(null); });
  await clickPNG(page);
  await expect(page.getByRole("alert")).toContainText("Failed to create the PNG image");
  await expect(exportButton(page)).toHaveAttribute("aria-busy", "false");
});
