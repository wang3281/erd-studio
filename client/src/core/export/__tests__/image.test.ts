import { afterEach, describe, expect, it, vi } from "vitest";
import { exportToImage, MAX_EXPORT_AXIS, MAX_EXPORT_PIXELS } from "../image";
import { createColumn, createEntity, createRelation, createSchema } from "../../model/factory";

interface RecordedCanvas {
  width: number;
  height: number;
  clearRectCalls: Array<[number, number, number, number]>;
  fillRectCalls: Array<{ fillStyle: string; args: [number, number, number, number] }>;
  roundRectCalls: Array<[number, number, number, number]>;
  toBlobTypes: string[];
}

function stubCanvasEnvironment(options: { nullContext?: boolean } = {}) {
  const canvases: RecordedCanvas[] = [];
  const createElement = vi.fn((tagName: string) => {
    if (tagName !== "canvas") {
      throw new Error(`Unexpected tag: ${tagName}`);
    }
    const record: RecordedCanvas = {
      width: 0,
      height: 0,
      clearRectCalls: [],
      fillRectCalls: [],
      roundRectCalls: [],
      toBlobTypes: [],
    };
    canvases.push(record);

    let fillStyle = "";
    let strokeStyle = "";
    let font = "";

    const ctxObj: Record<string, unknown> = {
      clearRect: (x: number, y: number, w: number, h: number) => {
        record.clearRectCalls.push([x, y, w, h]);
      },
      fillRect: (x: number, y: number, w: number, h: number) => {
        record.fillRectCalls.push({ fillStyle, args: [x, y, w, h] });
      },
      roundRect: (x: number, y: number, w: number, h: number) => {
        record.roundRectCalls.push([x, y, w, h]);
      },
      beginPath: () => {},
      fill: () => {},
      restore: () => {},
      save: () => {},
      stroke: () => {},
      clip: () => {},
      moveTo: () => {},
      lineTo: () => {},
      arcTo: () => {},
      arc: () => {},
      setLineDash: () => {},
      fillText: () => {},
      measureText: (text: string) => ({ width: text.length * 8 }),
      shadowColor: "",
      shadowBlur: 0,
      shadowOffsetY: 0,
      lineWidth: 1,
      lineJoin: "miter" as CanvasLineJoin,
      lineCap: "butt" as CanvasLineCap,
      textBaseline: "alphabetic" as CanvasTextBaseline,
    };

    Object.defineProperty(ctxObj, "fillStyle", {
      get: () => fillStyle,
      set: (value: string) => {
        fillStyle = value;
      },
    });
    Object.defineProperty(ctxObj, "strokeStyle", {
      get: () => strokeStyle,
      set: (value: string) => {
        strokeStyle = value;
      },
    });
    Object.defineProperty(ctxObj, "font", {
      get: () => font,
      set: (value: string) => {
        font = value;
      },
    });

    const canvas = {
      get width() {
        return record.width;
      },
      set width(v: number) {
        record.width = v;
      },
      get height() {
        return record.height;
      },
      set height(v: number) {
        record.height = v;
      },
      getContext: (type: string) => {
        if (type !== "2d" || options.nullContext) return null;
        return ctxObj as unknown as CanvasRenderingContext2D;
      },
      toBlob: (callback: (blob: Blob | null) => void, type?: string) => {
        record.toBlobTypes.push(type ?? "");
        callback(new Blob(["png"], { type: type ?? "image/png" }));
      },
    };

    return canvas;
  });

  vi.stubGlobal("document", { createElement });
  return { canvases, createElement };
}

function makeEntity(name: string, x: number, y: number, width = 220, height = 96) {
  const e = createEntity({
    name,
    position: { x, y },
    columns: [createColumn({ name: "id", type: "INT", isPrimaryKey: true, nullable: false })],
  });
  e.width = width;
  e.height = height;
  return e;
}

describe("exportToImage", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("returns null for an empty schema without creating a canvas", async () => {
    const { createElement } = stubCanvasEnvironment();
    const result = await exportToImage(createSchema({ name: "empty" }));
    expect(result).toBeNull();
    expect(createElement).not.toHaveBeenCalled();
  });

  it("returns null when 2D canvas context is unavailable", async () => {
    stubCanvasEnvironment({ nullContext: true });
    const schema = createSchema({ name: "s" });
    schema.entities = [makeEntity("users", 80, 80)];

    const result = await exportToImage(schema);
    expect(result).toBeNull();
  });

  it("preserves crisp 2x scaling on normal diagrams and frames entity within canvas bounds", async () => {
    const { canvases } = stubCanvasEnvironment();
    const schema = createSchema({ name: "normal" });
    schema.entities = [makeEntity("users", 80, 80, 220, 96)];

    const blob = await exportToImage(schema);
    expect(blob).toBeInstanceOf(Blob);
    expect(canvases).toHaveLength(1);
    const canvas = canvases[0];
    expect(canvas.width).toBe(600);
    expect(canvas.height).toBe(352);
    expect(canvas.clearRectCalls).toEqual([[0, 0, 600, 352]]);
    expect(canvas.toBlobTypes).toEqual(["image/png"]);
    expect(canvas.roundRectCalls.length).toBeGreaterThan(0);
    for (const [rx, ry, rw, rh] of canvas.roundRectCalls) {
      expect(rx).toBeGreaterThanOrEqual(0);
      expect(ry).toBeGreaterThanOrEqual(0);
      expect(rx + rw).toBeLessThanOrEqual(canvas.width);
      expect(ry + rh).toBeLessThanOrEqual(canvas.height);
    }
  });

  it("leaves room for lines that run outside the tables", async () => {
    const { canvases } = stubCanvasEnvironment();
    const employees = makeEntity("employees", 80, 80, 220, 96);
    const manager = createColumn({ name: "manager_id", type: "INT", isForeignKey: true });
    employees.columns.push(manager);
    const schema = createSchema({ name: "self" });
    schema.entities = [employees];
    schema.relations = [createRelation({
      sourceEntityId: employees.id, sourceColumnId: manager.id,
      targetEntityId: employees.id, targetColumnId: employees.columns[0].id, cardinality: "N:1",
    })];

    await exportToImage(schema);
    const [canvas] = canvases;
    expect(canvas.width).toBeGreaterThan(600);
    for (const [rx, , rw] of canvas.roundRectCalls) expect(rx + rw).toBeLessThanOrEqual(canvas.width);
  });

  it("forwards light and dark theme background colors to the renderer", async () => {
    const { canvases } = stubCanvasEnvironment();
    const schema = createSchema({ name: "themed" });
    schema.entities = [makeEntity("users", 80, 80)];

    await exportToImage(schema, "light");
    await exportToImage(schema, "dark");

    expect(canvases[0].fillRectCalls[0].fillStyle).toBe("#F8FAFC");
    expect(canvases[1].fillRectCalls[0].fillStyle).toBe("#0D1117");
  });

  it("preserves full 2x scale for a single entity far from origin (x=1e9, y=1e9)", async () => {
    const { canvases } = stubCanvasEnvironment();
    const schema = createSchema({ name: "shifted" });
    schema.entities = [makeEntity("users", 1e9, 1e9, 220, 96)];

    const blob = await exportToImage(schema);
    expect(blob).toBeInstanceOf(Blob);
    expect(canvases[0].width).toBe(600);
    expect(canvases[0].height).toBe(352);
  });

  it("dynamically downscales when axis length exceeds MAX_EXPORT_AXIS at 2x (SEC-10)", async () => {
    const { canvases } = stubCanvasEnvironment();
    const schema = createSchema({ name: "wide" });
    // Span: contentW = 19920 + 80 = 20000, contentH = 120 + 80 = 200
    schema.entities = [
      makeEntity("left", 0, 0, 220, 120),
      makeEntity("right", 19_700, 0, 220, 120),
    ];

    const blob = await exportToImage(schema);
    expect(blob).toBeInstanceOf(Blob);
    const canvas = canvases[0];
    expect(canvas.width).toBeLessThanOrEqual(MAX_EXPORT_AXIS);
    expect(canvas.width).toBeGreaterThanOrEqual(1);
    expect(canvas.height).toBeGreaterThanOrEqual(1);
    expect(canvas.width * canvas.height).toBeLessThanOrEqual(MAX_EXPORT_PIXELS);
    expect(canvas.roundRectCalls.length).toBeGreaterThan(0);
    for (const [rx, ry, rw, rh] of canvas.roundRectCalls) {
      expect(rx).toBeGreaterThanOrEqual(0);
      expect(ry).toBeGreaterThanOrEqual(0);
      expect(rx + rw).toBeLessThanOrEqual(canvas.width + 1);
      expect(ry + rh).toBeLessThanOrEqual(canvas.height + 1);
    }
  });

  it("clamps total pixel budget to MAX_EXPORT_PIXELS before hitting MAX_EXPORT_AXIS (SEC-10)", async () => {
    const { canvases } = stubCanvasEnvironment();
    const schema = createSchema({ name: "square_budget" });
    // contentW = 5000, contentH = 5000 -> at 2x would be 10000x10000 = 100M px
    schema.entities = [
      makeEntity("tl", 0, 0, 220, 120),
      makeEntity("br", 4_700, 4_800, 220, 120),
    ];

    const blob = await exportToImage(schema);
    expect(blob).toBeInstanceOf(Blob);
    const canvas = canvases[0];
    expect(canvas.width).toBeLessThanOrEqual(8_000);
    expect(canvas.height).toBeLessThanOrEqual(8_000);
    expect(canvas.width * canvas.height).toBeLessThanOrEqual(MAX_EXPORT_PIXELS);
  });

  it("handles extreme square coordinates (0 to 1e9) safely within pixel budget and time", async () => {
    const { canvases } = stubCanvasEnvironment();
    const schema = createSchema({ name: "extreme_square" });
    schema.entities = [
      makeEntity("origin", 0, 0, 220, 96),
      makeEntity("far", 1e9, 1e9, 220, 96),
    ];

    const start = performance.now();
    const blob = await exportToImage(schema);
    const elapsedMs = performance.now() - start;

    expect(elapsedMs).toBeLessThan(250);
    expect(blob).toBeInstanceOf(Blob);
    const canvas = canvases[0];
    expect(Number.isInteger(canvas.width)).toBe(true);
    expect(Number.isInteger(canvas.height)).toBe(true);
    expect(canvas.width).toBeGreaterThanOrEqual(1);
    expect(canvas.height).toBeGreaterThanOrEqual(1);
    expect(canvas.width).toBeLessThanOrEqual(MAX_EXPORT_AXIS);
    expect(canvas.height).toBeLessThanOrEqual(MAX_EXPORT_AXIS);
    expect(canvas.width * canvas.height).toBeLessThanOrEqual(MAX_EXPORT_PIXELS);
  });

  it("handles extreme aspect ratios (100_000x10 and 1e9x100) without zero-height canvases", async () => {
    const { canvases } = stubCanvasEnvironment();

    const s1 = createSchema({ name: "aspect1" });
    s1.entities = [makeEntity("a", 0, 0, 100, 10), makeEntity("b", 99_900, 0, 100, 10)];
    expect(await exportToImage(s1)).toBeInstanceOf(Blob);
    expect(canvases[0].width).toBe(MAX_EXPORT_AXIS);
    expect(canvases[0].height).toBeGreaterThanOrEqual(1);
    expect(canvases[0].width * canvases[0].height).toBeLessThanOrEqual(MAX_EXPORT_PIXELS);

    const s2 = createSchema({ name: "aspect2" });
    s2.entities = [makeEntity("a", 0, 0, 100, 20), makeEntity("b", 1e9, 0, 100, 20)];
    expect(await exportToImage(s2)).toBeInstanceOf(Blob);
    expect(canvases[1].width).toBe(MAX_EXPORT_AXIS);
    expect(canvases[1].height).toBe(1);
    expect(canvases[1].width * canvases[1].height).toBeLessThanOrEqual(MAX_EXPORT_PIXELS);
  });

  it("returns null without allocating a canvas for non-finite coordinates or overflowing spans", async () => {
    const { createElement } = stubCanvasEnvironment();

    const badSchemas = [
      [makeEntity("nan_x", Number.NaN, 0)],
      [makeEntity("inf_y", 0, Number.POSITIVE_INFINITY)],
      [makeEntity("neg_inf_w", 0, 0, Number.NEGATIVE_INFINITY, 96)],
      [makeEntity("nan_h", 0, 0, 220, Number.NaN)],
      [makeEntity("lo", -1e308, 0), makeEntity("hi", 1e308, 0)],
    ];

    for (const entities of badSchemas) {
      const schema = createSchema({ name: "bad" });
      schema.entities = entities;
      expect(await exportToImage(schema)).toBeNull();
    }
    expect(createElement).not.toHaveBeenCalled();
  });

  it("handles negative finite entity dimensions cleanly with positive canvas sizes", async () => {
    const { canvases } = stubCanvasEnvironment();
    const schema = createSchema({ name: "neg_dims" });
    schema.entities = [makeEntity("neg", 80, 80, -100, -50)];

    const blob = await exportToImage(schema);
    expect(blob).toBeInstanceOf(Blob);
    expect(canvases[0].width).toBeGreaterThanOrEqual(1);
    expect(canvases[0].height).toBeGreaterThanOrEqual(1);
    expect(canvases[0].width).toBeLessThanOrEqual(MAX_EXPORT_AXIS);
    expect(canvases[0].height).toBeLessThanOrEqual(MAX_EXPORT_AXIS);
  });
});
