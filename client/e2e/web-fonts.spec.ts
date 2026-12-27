import { expect, test, type Route } from "@playwright/test";

const TEXTS = [
  "customer_address_id",
  "office -> waffle != AVATAR",
  "주문 상세 내역",
  "뷁 쀍 걺 낋",
  "회원\n등급\t이름",
  "결제 금액 cafe\u0301".normalize("NFD"),
  "가격 ₩1,000 → 할인",
  "Đơn hàng, Заказ, 注文",
];

test("measures a text once, and like the browser does now, in whatever order web fonts arrive", async ({ page }) => {
  const held: Route[] = [];
  await page.route("**/*.woff2", (route) => { held.push(route); });
  await page.goto("/");

  const measure = () => page.evaluate(async (texts) => {
    const load = (path: string) => import(path);
    const { calcEntityWidth } = await load("/src/canvas/measure.ts");
    const { FONTS } = await load("/src/canvas/constants.ts");
    const prototype = CanvasRenderingContext2D.prototype;
    const { measureText } = prototype;
    const ctx = document.createElement("canvas").getContext("2d")!;
    ctx.font = FONTS.headerComment;
    let calls = 0;
    prototype.measureText = function (text) {
      calls++;
      return measureText.call(this, text);
    };
    const measured = texts.map((text) => calcEntityWidth({ name: "", comment: text.repeat(20), columns: [] }));
    prototype.measureText = measureText;
    return { calls, measured, expected: texts.map((text) => Math.ceil(measureText.call(ctx, text.repeat(20)).width + 40)) };
  }, TEXTS);
  const countSettled = () => page.evaluate(() => [...document.fonts].filter(({ status }) => status === "loaded" || status === "error").length);

  const first = await measure();
  expect(first.measured).toEqual(first.expected);
  expect((await measure()).calls).toBe(0);

  await expect.poll(() => held.length).toBeGreaterThan(8);
  for (let i = 0; held.length > 0; i++) {
    const settled = await countSettled();
    const route = held.splice(i % 2 === 0 ? 0 : -1, 1)[0];
    await (i % 4 === 3 ? route.abort() : route.continue());
    await expect.poll(countSettled).toBeGreaterThan(settled);
    const { measured, expected } = await measure();
    expect(measured).toEqual(expected);
  }
  const last = await measure();
  expect(last.calls).toBe(0);
  expect(last.measured).not.toEqual(first.measured);
});

test("measures like the browser does now after stylesheets with fonts have come and gone", async ({ page }) => {
  await page.goto("/");
  const steps = await page.evaluate(async () => {
    const load = (path: string) => import(path);
    const { calcEntityWidth } = await load("/src/canvas/measure.ts");
    const { FONTS } = await load("/src/canvas/constants.ts");
    const ctx = document.createElement("canvas").getContext("2d")!;
    ctx.font = FONTS.headerComment;
    const texts: string[] = [];
    const measure = () => texts.map((text) => calcEntityWidth({ name: "", comment: text.repeat(20), columns: [] }));
    // Like the canvas, which listens before the first card is measured and measures all of them again in the event.
    let measured: number[] = [];
    document.fonts.addEventListener("loadingdone", () => { measured = measure(); });

    const style = document.createElement("style");
    style.textContent = "@font-face { font-family: Other; src: url(data:font/woff2;base64,AAAA) }";
    const appFonts = [...document.styleSheets].filter((sheet) => [...sheet.cssRules].some((rule) => rule instanceof CSSFontFaceRule));
    const switchAppFonts = (disabled: boolean) => {
      for (const sheet of appFonts) sheet.disabled = disabled;
      return document.fonts.size;
    };
    // Whether the browser replaces the objects of all web fonts for each of these depends on its version.
    const changes = [
      ["뷁 쀍", () => {}],
      ["쬈 뗇", () => document.head.prepend(style)],
      ["꿻 휇", () => style.remove()],
      ["뾇 쿝", () => switchAppFonts(true) + switchAppFonts(false)],
    ] as const;
    const steps = [];
    for (const [text, change] of changes) {
      change();
      texts.push(text);
      const fallback = measure().at(-1);
      do await new Promise((resolve) => setTimeout(resolve, 100)); while (document.fonts.status !== "loaded");
      steps.push({ fallback, measured, expected: texts.map((text) => Math.ceil(ctx.measureText(text.repeat(20)).width + 40)) });
    }
    return steps;
  });
  expect(steps).toHaveLength(4);
  for (const { fallback, measured, expected } of steps) {
    expect(measured).toEqual(expected);
    expect(measured.at(-1)).not.toBe(fallback);
  }
});
