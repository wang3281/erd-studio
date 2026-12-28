import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { exportToImage, type ImageRequest, type ImageResponse } from "../image";
import { createColumn, createEntity, createSchema } from "../../model/factory";
import type { EntityStatus, ERDSchema } from "../../model/types";

const FONT_FACE = ["Pretendard Variable", 'url("/assets/a.woff2")', { weight: "45 920", style: "normal", unicodeRange: "U+AC00-AC0F" }];

function makeSchema(): ERDSchema {
  const statuses: Array<EntityStatus | undefined> = [undefined, "new", "existing", "modified", "deprecated"];
  return {
    ...createSchema({ name: "쇼핑몰" }),
    entities: statuses.map((status, i) => ({
      ...createEntity({
        name: `주문_${i}`,
        position: { x: i * 400, y: 0 },
        columns: [
          createColumn({ name: "번호", type: "ENUM('ⓐ')", comment: "뷁 😀 → a comment that has to be cut", isPrimaryKey: true, nullable: false }),
          createColumn({ name: "code", type: "TEXT", isForeignKey: true, isUnique: true }),
        ],
      }),
      comment: i % 2 ? "결제 내역" : undefined,
      width: 260,
      height: 120,
      status,
    })),
  };
}

/** Writes down which texts are measured and drawn. Every other call does nothing. */
function createRecordingCanvas(log: string[], onDraw: () => void = () => {}) {
  const calls: Record<string, unknown> = {
    measureText: (text: string) => {
      log.push("measure");
      return { width: text.length * 8 };
    },
    fillText: (text: string) => {
      onDraw();
      log.push(`text:${text}`);
    },
    getTransform: () => ({ a: 1 }),
  };
  const ctx = new Proxy({}, { get: (_, name) => calls[name as string] ?? (() => {}), set: () => true });
  return {
    width: 0,
    height: 0,
    getContext: () => ctx,
    toBlob: (done: (blob: Blob) => void) => done(new Blob(["page"], { type: "image/png" })),
    convertToBlob: () => Promise.resolve(new Blob(["worker"], { type: "image/png" })),
  };
}

describe("exportToImage with a worker", () => {
  class FakeWorker extends EventTarget {
    static answer: (worker: FakeWorker, request: ImageRequest) => void;
    static readonly created: FakeWorker[] = [];
    onmessage: ((event: { data: ImageResponse }) => void) | null = null;
    onerror: ((event: unknown) => void) | null = null;
    terminate = vi.fn();
    constructor() {
      super();
      FakeWorker.created.push(this);
    }
    postMessage(request: ImageRequest) {
      FakeWorker.answer(this, request);
    }
    send(data: ImageResponse) {
      this.onmessage?.({ data });
    }
  }
  let drawnOnPage: number;

  beforeEach(() => {
    drawnOnPage = 0;
    FakeWorker.created.length = 0;
    class FontFaceRule {
      style = {
        getPropertyValue: (name: string) => ({
          "font-family": '"Pretendard Variable"', src: 'url("/assets/a.woff2")', "font-weight": "45 920", "unicode-range": "U+AC00-AC0F",
        })[name] ?? "",
      };
    }
    vi.stubGlobal("CSSFontFaceRule", FontFaceRule);
    vi.stubGlobal("Worker", FakeWorker);
    vi.stubGlobal("OffscreenCanvas", class { getContext() { return null; } });
    vi.stubGlobal("document", {
      createElement: () => createRecordingCanvas([], () => { drawnOnPage++; }),
      styleSheets: [
        { cssRules: [{ cssText: "body {}" }, new FontFaceRule()] },
        { get cssRules() { throw new DOMException("other origin", "SecurityError"); } },
      ],
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("draws nothing on the page when the worker returns the picture", async () => {
    let request: ImageRequest | undefined;
    FakeWorker.answer = (worker, data) => {
      request = data;
      worker.send("loaded");
      worker.send(new Blob(["worker"]));
    };
    const schema = makeSchema();

    expect(await (await exportToImage(schema, "dark", "crow"))?.text()).toBe("worker");
    expect(request).toMatchObject({ theme: "dark", notation: "crow", fonts: [FONT_FACE] });
    expect(request?.schema).toEqual({ entities: schema.entities, relations: schema.relations });
    expect(request?.fontWidth).toBeGreaterThan(0);
    expect(drawnOnPage).toBe(0);
    expect(FakeWorker.created).toHaveLength(1);
    expect(FakeWorker.created[0].terminate).toHaveBeenCalledOnce();
  });

  it.each<[string, (worker: FakeWorker) => void]>([
    ["cannot be loaded", (worker) => worker.onerror?.({})],
    ["cannot draw the picture", (worker) => worker.send(null)],
    ["fails after loading", (worker) => { worker.send("loaded"); worker.onerror?.({}); }],
    ["sends a picture that cannot be read", (worker) => { worker.send("loaded"); worker.dispatchEvent(new Event("messageerror")); }],
    ["does not take the schema", () => { throw new DOMException("no clone", "DataCloneError"); }],
  ])("draws on the page when the worker %s", async (_, answer) => {
    FakeWorker.answer = answer;
    expect(await (await exportToImage(makeSchema()))?.text()).toBe("page");
    expect(drawnOnPage).toBeGreaterThan(0);
    expect(FakeWorker.created[0].terminate).toHaveBeenCalledOnce();
  });

  it("draws on the page when the browser refuses workers", async () => {
    vi.stubGlobal("Worker", class { constructor() { throw new DOMException("policy", "SecurityError"); } });
    expect(await (await exportToImage(makeSchema()))?.text()).toBe("page");
  });

  it("waits for the files of the worker only so long, but for the drawing as long as it takes", async () => {
    vi.useFakeTimers();
    FakeWorker.answer = () => {};
    const stalled = exportToImage(makeSchema());
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await (await stalled)?.text()).toBe("page");

    FakeWorker.answer = (worker) => worker.send("loaded");
    const slow = exportToImage(makeSchema());
    await vi.advanceTimersByTimeAsync(60_000);
    FakeWorker.created[1].send(new Blob(["worker"]));
    expect(await (await slow)?.text()).toBe("worker");
  });
});

describe("image.worker", () => {
  let log: string[];
  let run: (request: Partial<ImageRequest>) => Promise<ImageResponse[]>;
  let loadFont: () => Promise<unknown>;

  beforeEach(async () => {
    log = [];
    loadFont = async () => {};
    const replies: ImageResponse[] = [];
    const scope = {
      onmessage: null as null | ((event: { data: unknown }) => Promise<void>),
      postMessage: (reply: ImageResponse) => { replies.push(reply); },
      fonts: {
        add: () => {},
        load: async (_font: string, text: string) => {
          await loadFont();
          log.push(`load:${text}`);
        },
      },
    };
    vi.stubGlobal("self", scope);
    vi.stubGlobal("FontFace", class {});
    vi.stubGlobal("OffscreenCanvas", function () { return createRecordingCanvas(log); });
    vi.resetModules();
    await import("../image.worker");
    // "Ag" is 16 wide on the canvas above, in each of the eight fonts.
    run = async (request) => {
      await scope.onmessage?.({ data: { schema: makeSchema(), theme: "light", notation: "arrow", fonts: [FONT_FACE], fontWidth: 128, ...request } });
      return replies;
    };
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("loads the fonts for every character it draws, before it uses one", async () => {
    expect(await run({})).toEqual(["loaded", expect.any(Blob)]);

    const loads = log.filter((entry) => entry.startsWith("load:"));
    expect(log.slice(0, loads.length)).toEqual(loads);
    const loaded = new Set(loads[0].slice("load:".length));
    const drawn = log.filter((entry) => entry.startsWith("text:")).map((entry) => entry.slice("text:".length)).join("");
    for (const label of ["뷁 😀 →", "ⓐ", "삭제예정", "…", "·"]) expect(drawn).toContain(label);
    expect([...drawn].filter((character) => !loaded.has(character))).toEqual([]);
  });

  it("leaves the drawing to the page when a font is missing or differs", async () => {
    expect(await run({ fontWidth: 127 })).toEqual([null]);
    loadFont = () => Promise.reject(new DOMException("offline", "NetworkError"));
    expect(await run({})).toEqual([null, null]);
    expect(log.some((entry) => entry.startsWith("text:"))).toBe(false);
  });
});
