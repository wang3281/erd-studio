import { expect, test, type Page } from "@playwright/test";

declare global {
  interface Window {
    /** When the frame of each paint began, on the browser's own clock. */
    flowPaints: number[];
  }
}

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem("erd-tool:welcome-dismissed", "1");
    window.flowPaints = [];
    // Only the moving dashes are drawn with this pattern, once per paint.
    const setLineDash = CanvasRenderingContext2D.prototype.setLineDash;
    CanvasRenderingContext2D.prototype.setLineDash = function (segments) {
      if (String([...segments]) === "5,13") window.flowPaints.push(Number(document.timeline.currentTime));
      setLineDash.call(this, segments);
    };
  });
});

/** The sample opens with a table selected. */
async function openSample(page: Page) {
  await page.goto("/");
  await page.getByRole("button", { name: "이커머스 샘플 보기" }).click();
  await expect(page.getByRole("status")).toContainText("Entities: 7");
  await expect(page.locator(".flow-overlay canvas")).toHaveAttribute("data-active", "true");
}

async function openSampleWithStoppedClock(page: Page) {
  await page.clock.install();
  await openSample(page);
  await page.clock.pauseAt(Date.now() + 60_000);
}

const pan = (page: Page, deltaX: number) => page.locator(".canvas-container > canvas").dispatchEvent("wheel", { deltaX });

/** Paints in one second of the stopped clock. */
async function countPaints(page: Page): Promise<number> {
  const before = await page.evaluate(() => window.flowPaints.length);
  await page.clock.runFor(1000);
  return await page.evaluate(() => window.flowPaints.length) - before;
}

/** Alpha of all pixels of the overlay together. */
const readInk = (page: Page) => page.locator(".flow-overlay canvas").evaluate((canvas: HTMLCanvasElement) => {
  const { data } = canvas.getContext("2d")!.getImageData(0, 0, canvas.width, canvas.height);
  return data.reduce((sum, value, index) => (index % 4 === 3 ? sum + value : sum), 0);
});

test("the dashes of a selected table rest while no line is on screen", async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 800 });
  await openSampleWithStoppedClock(page);
  const paints = await countPaints(page);
  expect(paints).toBeGreaterThan(25);
  expect(paints).toBeLessThan(35);

  // The whole diagram is now to the right of the window.
  await pan(page, -1300);
  await expect.poll(() => countPaints(page)).toBe(0);
  expect(await readInk(page)).toBe(0);

  await page.setViewportSize({ width: 2400, height: 800 });
  await expect.poll(() => countPaints(page)).toBeGreaterThan(0);
  expect(await readInk(page)).toBeGreaterThan(0);
  await expect.poll(() => page.locator(".flow-overlay canvas").evaluate((canvas: HTMLCanvasElement) =>
    canvas.width - Math.round(canvas.getBoundingClientRect().width * window.devicePixelRatio))).toBe(0);
});

test("the dashes never take a step after a single frame", async ({ page }) => {
  // Needs the real frames of the browser. A stopped clock makes its own, in step with every timer.
  await openSample(page);
  // A busy machine drops frames, so only the shortest time between two paints is certain.
  // It is polled because a new camera position or layout paints at once.
  await expect.poll(() => page.evaluate(async () => {
    window.flowPaints = [];
    await new Promise((resolve) => setTimeout(resolve, 1000));
    const gaps = window.flowPaints.slice(1).map((time, i) => time - window.flowPaints[i]);
    return gaps.length > 0 ? Math.min(...gaps) : 0;
  })).toBeGreaterThan(25);
});

test("the dashes are not drawn for people who prefer reduced motion", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await openSampleWithStoppedClock(page);
  await pan(page, 20);
  expect(await countPaints(page)).toBe(0);
  expect(await readInk(page)).toBe(0);
});
