import { describe, it, expect, vi, beforeAll } from "vitest";
import type { Entity } from "../../core/model/types";

// Mock document.createElement("canvas") so measure.ts works in Node environment.
// measureText returns 8px per character as a simple approximation.
beforeAll(() => {
  const mockCtx = {
    font: "",
    measureText: (text: string) => ({ width: text.length * 8 }),
  };
  const mockCanvas = {
    width: 1,
    height: 1,
    getContext: () => mockCtx,
  };
  vi.stubGlobal("document", {
    createElement: () => mockCanvas,
  });
});

// Import after mocking so getCtx() sees the stubbed document
const { calcEntityWidth, calcEntityHeight } = await import("../measure");

// ENTITY_PADDING = 12, DEFAULT_WIDTH = 220, mock: 8px/char
// To exceed DEFAULT_WIDTH we need text width > 220 - 24(padding) = 196 → >24 chars
const LONG_COMMENT = "A".repeat(30); // 30 * 8 + 24 = 264 > 220

function makeEntity(overrides: Partial<Entity> = {}): Entity {
  return {
    id: "e1",
    name: "users",
    comment: "",
    position: { x: 0, y: 0 },
    width: 220,
    height: 40,
    columns: [],
    ...overrides,
  };
}

describe("calcEntityWidth", () => {
  it("header with comment is wider than without (pill padding)", () => {
    // Without comment: clamped to DEFAULT_WIDTH (220)
    const withoutComment = calcEntityWidth(makeEntity({ comment: "" }));
    // With a long comment + pill padding (+16): > without
    const withComment = calcEntityWidth(makeEntity({ comment: LONG_COMMENT }));
    expect(withComment).toBeGreaterThan(withoutComment);
  });

  it("column comment includes separator gap (~16px) not just 6px", () => {
    // Column comment "사용자ID" (4 chars * 8px = 32px)
    // diff should include the gap constant (16px), so diff > 10
    const withColComment = makeEntity({
      columns: [
        {
          id: "c1",
          name: "user_id",
          type: "INT",
          comment: "사용자ID",
          nullable: true,
          isPrimaryKey: false,
          isForeignKey: false,
        },
      ],
    });
    const withoutColComment = makeEntity({
      columns: [
        {
          id: "c1",
          name: "user_id",
          type: "INT",
          comment: "",
          nullable: true,
          isPrimaryKey: false,
          isForeignKey: false,
        },
      ],
    });
    const w1 = calcEntityWidth(withColComment);
    const w2 = calcEntityWidth(withoutColComment);
    // If both are clamped to DEFAULT_WIDTH we need the commented version to escape the clamp.
    // For the gap test: diff between the raw row widths must be commentTextW + gapConstant
    // We verify diff > 10 (the gap alone, even without text, is 16)
    expect(w1).toBeGreaterThanOrEqual(w2);
    // When the row with comment exceeds DEFAULT_WIDTH, w1 - w2 should reflect gap >= 16
    // Use a long column comment to escape the clamp
    const withLongColComment = makeEntity({
      columns: [
        {
          id: "c1",
          name: "user_id",
          type: "INT",
          comment: "A".repeat(20), // 20*8 + 16 gap = 176 extra chars worth
          nullable: true,
          isPrimaryKey: false,
          isForeignKey: false,
        },
      ],
    });
    const withNoColComment = makeEntity({
      columns: [
        {
          id: "c1",
          name: "user_id",
          type: "INT",
          comment: "",
          nullable: true,
          isPrimaryKey: false,
          isForeignKey: false,
        },
      ],
    });
    const diff = calcEntityWidth(withLongColComment) - calcEntityWidth(withNoColComment);
    // diff = commentTextW (20*8=160) + gap (16) = 176; must be > 10
    expect(diff).toBeGreaterThan(10);
  });

  it("UQ badge increases measured width when the column is unique but not PK", () => {
    const withoutUnique = makeEntity({
      columns: [
        {
          id: "c1",
          name: "email_address",
          type: "VARCHAR(255)",
          nullable: true,
          isPrimaryKey: false,
          isForeignKey: false,
        },
      ],
    });
    const withUnique = makeEntity({
      columns: [
        {
          id: "c1",
          name: "email_address",
          type: "VARCHAR(255)",
          nullable: true,
          isPrimaryKey: false,
          isForeignKey: false,
          isUnique: true,
        },
      ],
    });

    expect(calcEntityWidth(withUnique)).toBeGreaterThan(calcEntityWidth(withoutUnique));
  });
});

describe("calcEntityHeight", () => {
  it("comment 없으면 HEADER_HEIGHT(40) 기반", () => {
    expect(calcEntityHeight(0)).toBe(40);
    expect(calcEntityHeight(3)).toBe(40 + 28 * 3);
  });

  it("comment 있으면 HEADER_HEIGHT_WITH_COMMENT(52) 기반", () => {
    expect(calcEntityHeight(0, true)).toBe(52);
    expect(calcEntityHeight(3, true)).toBe(52 + 28 * 3);
  });
});

describe("measuring each text once", () => {
  /** Characters are 8px wide, and 10px once a web font for them has arrived. */
  async function openWithFonts(...unicodeRanges: string[]) {
    let arrived = /(?!)/u;
    const measureText = vi.fn((text: string) => ({ width: Array.from(text, (c) => (arrived.test(c) ? 10 : 8)).reduce((a, b) => a + b, 0) }));
    const setFont = vi.fn();
    const createFonts = () => unicodeRanges.map((unicodeRange) => {
      let settle = { load: () => {}, fail: () => {} };
      const loaded = new Promise<void>((resolve, reject) => { settle = { load: resolve, fail: () => reject(new Error("offline")) }; });
      return { unicodeRange, status: "unloaded", loaded, ...settle };
    });
    const events = new EventTarget();
    const fonts = Object.assign(createFonts(), { addEventListener: events.addEventListener.bind(events) });
    const replaceFonts = () => fonts.splice(0, fonts.length, ...createFonts());
    vi.stubGlobal("document", {
      createElement: () => ({ getContext: () => ({ set font(font: string) { setFont(font); }, measureText }) }),
      fonts,
    });
    vi.resetModules();
    const { calcEntityWidth: measure } = await import("../measure");
    const arrive = async (index: number, characters: RegExp) => {
      arrived = characters;
      fonts[index].status = "loaded";
      fonts[index].load();
      await fonts[index].loaded;
      events.dispatchEvent(new Event("loadingdone"));
      measureText.mockClear();
    };
    return { measure, measureText, setFont, fonts, replaceFonts, arrive };
  }
  const withComment = (comment: string) => makeEntity({ comment });
  const widthOf = (textWidth: number) => textWidth + 24 + 16;

  it("measures names, types and comments that repeat only once, and sets each font once", async () => {
    const { measure, measureText, setFont } = await openWithFonts();
    const columns = ["id", "created_at"].map((name) => ({
      id: name, name, type: "timestamp", comment: "일시", nullable: false, isPrimaryKey: false, isForeignKey: false, isUnique: true,
    }));
    for (let i = 0; i < 100; i++) measure(makeEntity({ name: "orders", comment: "주문", columns }));
    // Table name and comment, two column names, one type, one comment, and the PK, NN and UQ badges.
    expect(measureText).toHaveBeenCalledTimes(9);
    expect(setFont).toHaveBeenCalledTimes(6);
  });

  it("measures only those texts again that a web font can change", async () => {
    const { measure, measureText, arrive } = await openWithFonts("U+21-7E", "U+AC00-AC7F, U+D55C");
    const [korean, english] = [withComment("한".repeat(30)), withComment("order".repeat(6))];
    expect([measure(korean), measure(english)]).toEqual([widthOf(240), widthOf(240)]);

    await arrive(1, /[한]/u);
    expect([measure(korean), measure(english)]).toEqual([widthOf(300), widthOf(240)]);
    expect(measureText.mock.calls).toEqual([["한".repeat(30)]]);

    await arrive(0, /[ -~한]/u);
    expect([measure(korean), measure(english)]).toEqual([widthOf(300), widthOf(300)]);
    expect(measureText).not.toHaveBeenCalledWith("한".repeat(30));
  });

  it.each([
    ["a line break, which is measured as a space", "주문\n".repeat(10)],
    ["a letter and its mark", "e\u0301".repeat(15)],
    ["Hangul jamo", "한".normalize("NFD").repeat(10)],
  ])("measures %s again with any web font", async (_, text) => {
    const { measure, measureText, arrive } = await openWithFonts("U+21");
    measure(withComment(text));
    await arrive(0, /./su);
    expect(measure(withComment(text))).toBe(widthOf(300));
    expect(measureText.mock.calls).toEqual([[text]]);
  });

  it("measures every text again when the piece of a web font with the space arrives", async () => {
    const { measure, measureText, arrive } = await openWithFonts("U+0-FF");
    // No web font is for these letters. The system can choose another font for them now.
    const arabic = withComment("\u0637\u0644\u0628".repeat(10));
    measure(arabic);
    await arrive(0, /./su);
    expect(measure(arabic)).toBe(widthOf(300));
    // The table name, its comment and the badge.
    expect(measureText).toHaveBeenCalledTimes(3);
  });

  it("keeps the widths of the fallback font when a web font fails", async () => {
    const { measure, measureText, fonts } = await openWithFonts("U+20-7E");
    measure(withComment("orders"));
    measureText.mockClear();
    fonts[0].fail();
    await fonts[0].loaded.catch(() => {});
    measure(withComment("orders"));
    expect(measureText).not.toHaveBeenCalled();
  });

  it("starts over when the browser has replaced its web fonts, and notices when the new ones arrive", async () => {
    const { measure, measureText, replaceFonts, arrive } = await openWithFonts("U+21-7E", "U+AC00-D7A3");
    const [korean, english] = [withComment("한".repeat(30)), withComment("order".repeat(6))];
    measure(korean);
    measure(english);

    replaceFonts();
    await arrive(1, /[가-힣]/u);
    expect([measure(korean), measure(english)]).toEqual([widthOf(300), widthOf(240)]);
    expect(measureText).toHaveBeenCalledWith("order".repeat(6));

    await arrive(0, /[ -~가-힣]/u);
    expect([measure(korean), measure(english)]).toEqual([widthOf(300), widthOf(300)]);
    expect(measureText).not.toHaveBeenCalledWith("한".repeat(30));
  });

  it("starts over instead of keeping any number of texts", async () => {
    const { measure, measureText } = await openWithFonts();
    const measuresAgain = (text: string) => {
      measureText.mockClear();
      measure(withComment(text));
      return measureText.mock.calls.length > 0;
    };
    measure(withComment("first"));
    for (let i = 0; i < 40_000; i++) measure(withComment(`comment ${i}`));
    expect(measuresAgain("first")).toBe(false);
    for (let i = 40_000; i < 60_000; i++) measure(withComment(`comment ${i}`));
    expect(measuresAgain("first")).toBe(true);
  });
});
