import { afterEach, describe, expect, it, vi } from "vitest";
import { getDomainBoxes } from "../display";
import { createOccupiedSpace, createPrintView, render, wrapName, type Bounds, type RenderView } from "../renderer";
import type { RouteResult } from "../routing";
import type { Viewport } from "../viewport";
import { createColumn, createEntity, createRelation, createSchema } from "../../core/model/factory";
import { COLORS } from "../constants";

function createMockContext() {
  const fillTextCalls: Array<{ text: string; fillStyle: string; font: string; args: unknown[] }> = [];
  const fillRectCalls: Array<{ fillStyle: string; args: unknown[] }> = [];
  const stateStack: Array<{ fillStyle: string; strokeStyle: string; font: string }> = [];
  const stackMetrics = { saveCount: 0, restoreCount: 0, depth: 0, minDepth: 0 };
  const roundRect = vi.fn();
  const arc = vi.fn();
  let fillStyle = "";
  let strokeStyle = "";
  let font = "";

  const save = vi.fn(() => {
    stateStack.push({ fillStyle, strokeStyle, font });
    stackMetrics.saveCount += 1;
    stackMetrics.depth += 1;
  });
  const restore = vi.fn(() => {
    stackMetrics.restoreCount += 1;
    stackMetrics.depth -= 1;
    stackMetrics.minDepth = Math.min(stackMetrics.minDepth, stackMetrics.depth);
    const saved = stateStack.pop();
    if (saved) {
      fillStyle = saved.fillStyle;
      strokeStyle = saved.strokeStyle;
      font = saved.font;
    }
  });

  const fillText = vi.fn((...args: unknown[]) => {
    fillTextCalls.push({ text: String(args[0]), fillStyle, font, args });
  });
  const fillRect = vi.fn((...args: unknown[]) => {
    fillRectCalls.push({ fillStyle, args });
  });

  const ctx: Record<string, unknown> = {
    clearRect: vi.fn(),
    fillRect,
    beginPath: vi.fn(),
    roundRect,
    fill: vi.fn(),
    restore,
    save,
    stroke: vi.fn(),
    clip: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    arcTo: vi.fn(),
    arc,
    setLineDash: vi.fn(),
    fillText,
    measureText: vi.fn((text: string) => ({ width: text.length * 8 })),
    shadowColor: "",
    shadowBlur: 0,
    shadowOffsetY: 0,
    lineWidth: 1,
    lineJoin: "miter" as CanvasLineJoin,
    lineCap: "butt" as CanvasLineCap,
    textBaseline: "alphabetic" as CanvasTextBaseline,
  };

  Object.defineProperty(ctx, "fillStyle", {
    get: () => fillStyle,
    set: (value: string) => { fillStyle = value; },
  });
  Object.defineProperty(ctx, "strokeStyle", {
    get: () => strokeStyle,
    set: (value: string) => { strokeStyle = value; },
  });
  Object.defineProperty(ctx, "font", {
    get: () => font,
    set: (value: string) => { font = value; },
  });

  return {
    ctx: ctx as unknown as CanvasRenderingContext2D,
    fillText,
    fillTextCalls,
    fillRectCalls,
    roundRect,
    arc,
    stackMetrics,
  };
}

function buildTwoEntitySchema(opts: { cardinality?: "1:N" | "N:1" | "N:M" | "1:1" } = {}) {
  const source = createEntity({
    name: "orders",
    position: { x: 80, y: 80 },
    columns: [
      createColumn({ name: "id", type: "uuid", isPrimaryKey: true, nullable: false }),
      createColumn({ name: "customer_id", type: "uuid", isForeignKey: true, nullable: false }),
    ],
  });
  const target = createEntity({
    name: "customers",
    position: { x: 420, y: 80 },
    columns: [
      createColumn({ name: "id", type: "uuid", isPrimaryKey: true, nullable: false }),
    ],
  });
  const relation = createRelation({
    sourceEntityId: source.id,
    sourceColumnId: source.columns[1].id,
    targetEntityId: target.id,
    targetColumnId: target.columns[0].id,
    cardinality: opts.cardinality ?? "N:1",
    source: "manual",
  });

  const schema = createSchema({ name: "test" });
  schema.entities = [source, target];
  schema.relations = [relation];
  return { schema, relation, source, target };
}

function buildParallelRelationSchema() {
  const target = createEntity({
    name: "customers",
    position: { x: 80, y: 80 },
    columns: [
      createColumn({ name: "id", type: "uuid", isPrimaryKey: true, nullable: false }),
    ],
  });
  const source = createEntity({
    name: "orders",
    position: { x: 760, y: 80 },
    columns: [
      createColumn({ name: "id", type: "uuid", isPrimaryKey: true, nullable: false }),
      createColumn({ name: "customer_id", type: "uuid", isForeignKey: true, nullable: false }),
      createColumn({ name: "billing_customer_id", type: "uuid", isForeignKey: true, nullable: false }),
      createColumn({ name: "shipping_customer_id", type: "uuid", isForeignKey: true, nullable: false }),
    ],
  });
  const relations = source.columns.slice(1).map((column) => createRelation({
    sourceEntityId: source.id,
    sourceColumnId: column.id,
    targetEntityId: target.id,
    targetColumnId: target.columns[0].id,
    cardinality: "N:1",
    source: "manual",
  }));

  const schema = createSchema({ name: "parallel" });
  schema.entities = [target, source];
  schema.relations = relations;
  return { schema, relations };
}

function buildSingleEntitySchema() {
  const entity = createEntity({
    name: "orders",
    position: { x: 80, y: 80 },
    columns: [createColumn({ name: "id", type: "uuid", isPrimaryKey: true, nullable: false })],
  });

  const schema = createSchema({ name: "single" });
  schema.entities = [entity];
  return { schema, entity };
}

interface Dot { x: number; y: number; radius: number; color: string }

/** Draws an empty diagram in a browser with OffscreenCanvas and collects the dots in device pixels, row by row. */
function drawGridOnly(viewport: Viewport, scale: number, width: number, height: number) {
  const canvases: Array<{ width: number; height: number; dots: Dot[] }> = [];
  vi.stubGlobal("OffscreenCanvas", class {
    dots: Dot[] = [];
    width: number;
    height: number;
    constructor(width: number, height: number) {
      this.width = width;
      this.height = height;
      canvases.push(this);
    }
    getContext() {
      let path: Array<Omit<Dot, "color">> = [];
      const context = {
        canvas: this,
        fillStyle: "",
        beginPath: () => { path = []; },
        moveTo: vi.fn(),
        arc: (x: number, y: number, radius: number) => { path.push({ x, y, radius }); },
        fill: () => { for (const dot of path) this.dots.push({ ...dot, color: context.fillStyle }); },
      };
      return context;
    }
  });
  const { ctx, arc } = createMockContext();
  const rows: Dot[][] = [];
  const screenTransform = [scale, 0, 0, scale, 0, 0];
  const savedTransforms: number[][] = [];
  let transform = screenTransform;
  Object.assign(ctx, {
    save: () => { savedTransforms.push(transform); },
    restore: () => { transform = savedTransforms.pop() ?? transform; },
    getTransform: () => ({ a: transform[0] }),
    setTransform: (...values: number[]) => { transform = values; },
    drawImage: (source: (typeof canvases)[number], ...[sx, sy, sw, sh, dx, dy, dw, dh]: number[]) => {
      // The places are device pixels, so the scale of the screen must not count a second time.
      expect(transform).toEqual([1, 0, 0, 1, 0, 0]);
      // Whole pixels at their own size, or the browser would blur the copy.
      expect([sx, sy, sw, sh, dx, dy].every(Number.isInteger) && sw === dw && sh === dh).toBe(true);
      const inside = source.dots.filter((dot) => dot.y - scale >= sy && dot.y + scale <= sy + sh);
      rows.push(inside.map((dot) => ({ ...dot, x: dot.x - sx + dx, y: dot.y - sy + dy })));
    },
  });
  render(ctx, createSchema({ name: "empty" }), viewport, { type: "none" }, width, height);
  // Everything after the grid is drawn at the scale of the screen again.
  expect(transform).toEqual(screenTransform);
  return { rows, canvases, arcsOnScreen: arc.mock.calls.length };
}

describe("render", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("grid 점들을 점당 fill 대신 단일 패스로 배칭해 그린다", () => {
    const schema = createSchema({ name: "empty" });
    const { ctx, arc } = createMockContext();

    render(ctx, schema, { offsetX: 0, offsetY: 0, zoom: 1 }, { type: "none" }, 400, 300);

    // grid 점은 여러 개 그려지지만(arc 다수), fill은 배칭되어 1회여야 한다
    expect(arc.mock.calls.length).toBeGreaterThan(1);
    expect((ctx.fill as ReturnType<typeof vi.fn>).mock.calls.length).toBe(1);
  });

  it.each([
    { zoom: 0.255, scale: 2 },
    { zoom: 0.273, scale: 1 },
    { zoom: 0.273137, scale: 1.5 },
    { zoom: 1, scale: 1.25 },
    { zoom: 0.83, scale: 2.625 },
    { zoom: 0.45, scale: 0.75 },
  ])("copies a few rows of grid dots to their exact place at $zoom on a $scale screen", ({ zoom, scale }) => {
    const viewport = { offsetX: -1717.31, offsetY: 903.77, zoom };
    const step = 20 * zoom;
    const { rows, canvases, arcsOnScreen } = drawGridOnly(viewport, scale, 2560, 1440);

    const dotsPerRow = Math.ceil((2560 - (viewport.offsetX % step)) / step);
    expect(arcsOnScreen).toBe(0);
    expect(canvases).toHaveLength(1);
    expect(canvases[0].width).toBe(Math.ceil(2560 * scale));
    expect(canvases[0].dots).toHaveLength(dotsPerRow * 4);
    expect(canvases[0].dots.every((dot) => dot.radius === scale && dot.color === COLORS.gridDot)).toBe(true);
    expect(rows).toHaveLength(Math.ceil((1440 - (viewport.offsetY % step)) / step));

    let farthest = 0;
    rows.forEach((row, rowIndex) => {
      expect(row).toHaveLength(dotsPerRow);
      const y = ((viewport.offsetY % step) + rowIndex * step) * scale;
      row.forEach((dot, index) => {
        const x = ((viewport.offsetX % step) + index * step) * scale;
        farthest = Math.max(farthest, Math.abs(dot.x - x), Math.abs(dot.y - y));
      });
    });
    expect(farthest).toBeLessThanOrEqual(1 / 8 + 1e-6);
  });

  it("draws the grid dots one by one if the browser gives no canvas to copy from", () => {
    vi.stubGlobal("OffscreenCanvas", class {
      getContext() {
        return null;
      }
    });
    const { ctx, arc } = createMockContext();
    Object.assign(ctx, { getTransform: () => ({ a: 1 }) });
    render(ctx, createSchema({ name: "empty" }), { offsetX: 0, offsetY: 0, zoom: 1 }, { type: "none" }, 400, 300);
    expect(arc).toHaveBeenCalledTimes(20 * 15);
  });

  it("makes no canvas for the grid while the diagram has no width", () => {
    expect(drawGridOnly({ offsetX: 0, offsetY: 0, zoom: 1 }, 1, 0, 300).canvases).toHaveLength(0);
  });

  it("주입된 라우트 맵으로 관계선을 그린다 (hitTest와 공유 캐시)", () => {
    const { schema, relation } = buildTwoEntitySchema();
    const { ctx } = createMockContext();

    const injected = new Map<string, RouteResult>();
    injected.set(relation.id, {
      srcSide: "right",
      tgtSide: "left",
      points: [
        { x: 1111, y: 777 },
        { x: 2222, y: 777 },
      ],
    });

    render(ctx, schema, { offsetX: 0, offsetY: 0, zoom: 1 }, { type: "none" }, 1200, 800, COLORS, true, undefined, injected);

    // zoom 1 / offset 0 → world == screen 좌표이므로 주입한 라우트의 시작점이 그대로 그려져야 한다
    expect(ctx.moveTo).toHaveBeenCalledWith(1111, 777);
  });

  it.each([
    ["N:1", "1 : N"],
    ["1:N", "1 : N"],
    ["1:1", "1 : 1"],
    ["N:M", "N : M"],
  ] as const)("%s 관계는 부모에서 자식으로 읽는 '%s' 배지로 그린다", (cardinality, label) => {
    const { schema } = buildTwoEntitySchema({ cardinality });

    const { ctx, fillText } = createMockContext();

    render(ctx, schema, { offsetX: 0, offsetY: 0, zoom: 1 }, { type: "none" }, 1200, 800);

    expect(fillText).toHaveBeenCalledWith(label, expect.any(Number), expect.any(Number));
  });

  it("관계선 양 끝에 엔드포인트 도트를 그린다", () => {
    const { schema } = buildTwoEntitySchema();
    const { ctx, arc } = createMockContext();

    render(ctx, schema, { offsetX: 0, offsetY: 0, zoom: 1 }, { type: "none" }, 1200, 800);

    // drawRelationEndpoint() draws 2 arcs per endpoint (ring + fill) × 2 endpoints = 4 arcs
    expect(arc.mock.calls.length).toBeGreaterThanOrEqual(4);
  });

  it("나란한 관계의 cardinality 배지는 서로 겹치지 않는다", () => {
    const { schema } = buildParallelRelationSchema();
    const { ctx } = createMockContext();

    const badges = render(ctx, schema, { offsetX: 0, offsetY: 0, zoom: 1 }, { type: "none" }, 1400, 800);

    expect(badges.length).toBeGreaterThan(0);
    for (const [index, a] of badges.entries()) {
      for (const b of badges.slice(index + 1)) {
        const apart = a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y;
        expect(apart).toBe(true);
      }
    }
  });

  it("호버된 관계선에 pin 라벨 'entity.column' 을 양 끝에 그린다", () => {
    const { schema, relation } = buildTwoEntitySchema();
    const { ctx, fillText } = createMockContext();

    render(
      ctx,
      schema,
      { offsetX: 0, offsetY: 0, zoom: 1 },
      { type: "none" },
      1200,
      800,
      undefined,
      true,
      relation.id,
    );

    expect(fillText).toHaveBeenCalledWith("orders.customer_id", expect.any(Number), expect.any(Number));
    expect(fillText).toHaveBeenCalledWith("customers.id", expect.any(Number), expect.any(Number));
  });

  it("호버가 아니면 pin 라벨을 그리지 않는다", () => {
    const { schema } = buildTwoEntitySchema();
    const { ctx, fillText } = createMockContext();

    render(ctx, schema, { offsetX: 0, offsetY: 0, zoom: 1 }, { type: "none" }, 1200, 800);

    const pinCalls = fillText.mock.calls.filter((call) => {
      const text = call[0];
      return typeof text === "string" && text.includes(".");
    });
    expect(pinCalls).toHaveLength(0);
  });

  it("호버 상태라도 zoom이 너무 낮으면 pin 라벨을 생략한다", () => {
    const { schema, relation } = buildTwoEntitySchema();
    const { ctx, fillTextCalls } = createMockContext();

    render(
      ctx,
      schema,
      { offsetX: 0, offsetY: 0, zoom: 0.5 },
      { type: "none" },
      1200,
      800,
      undefined,
      true,
      relation.id,
    );

    expect(fillTextCalls.some((call) => call.text.includes("."))).toBe(false);
  });

  it("renders entity.headerColor when set", () => {
    const { schema, entity } = buildSingleEntitySchema();
    entity.headerColor = "#ff00aa";
    const { ctx, fillRectCalls } = createMockContext();

    render(ctx, schema, { offsetX: 0, offsetY: 0, zoom: 1 }, { type: "none" }, 1200, 800);

    expect(fillRectCalls.some((call) => call.fillStyle === "#ff00aa")).toBe(true);
  });

  it("falls back to colors.entityHeader when headerColor is undefined", () => {
    const { schema } = buildSingleEntitySchema();
    const { ctx, fillRectCalls } = createMockContext();

    render(ctx, schema, { offsetX: 0, offsetY: 0, zoom: 1 }, { type: "none" }, 1200, 800);

    expect(fillRectCalls.some((call) => call.fillStyle === COLORS.entityHeader)).toBe(true);
  });

  it("picks dark text color for light headerColor", () => {
    const { schema, entity } = buildSingleEntitySchema();
    entity.headerColor = "#FFEE00";
    const { ctx, fillTextCalls } = createMockContext();

    render(ctx, schema, { offsetX: 0, offsetY: 0, zoom: 1 }, { type: "none" }, 1200, 800);

    const titleCall = fillTextCalls.find((call) => call.text === entity.name);
    expect(titleCall?.fillStyle).toBe("#0F172A");
  });

  it("renders status badge label when entity.status is set", () => {
    const base = buildSingleEntitySchema();
    const withStatus = buildSingleEntitySchema();
    withStatus.entity.status = "new";

    const baseCtx = createMockContext();
    const statusCtx = createMockContext();

    render(baseCtx.ctx, base.schema, { offsetX: 0, offsetY: 0, zoom: 1 }, { type: "none" }, 1200, 800);
    render(statusCtx.ctx, withStatus.schema, { offsetX: 0, offsetY: 0, zoom: 1 }, { type: "none" }, 1200, 800);

    expect(statusCtx.fillTextCalls.some((call) => call.text === "신규")).toBe(true);
    expect(statusCtx.roundRect.mock.calls.length).toBeGreaterThan(baseCtx.roundRect.mock.calls.length);
  });

  it("title maxWidth accounts for status pill width", () => {
    const base = buildSingleEntitySchema();
    const withStatus = buildSingleEntitySchema();
    base.entity.name = "very_long_entity_name";
    withStatus.entity.name = "very_long_entity_name";
    withStatus.entity.status = "deprecated";

    const baseCtx = createMockContext();
    const statusCtx = createMockContext();

    render(baseCtx.ctx, base.schema, { offsetX: 0, offsetY: 0, zoom: 1 }, { type: "none" }, 1200, 800);
    render(statusCtx.ctx, withStatus.schema, { offsetX: 0, offsetY: 0, zoom: 1 }, { type: "none" }, 1200, 800);

    const baseTitleCall = baseCtx.fillTextCalls.find((call) => call.text === base.entity.name);
    const statusTitleCall = statusCtx.fillTextCalls.find((call) => call.text === withStatus.entity.name);
    expect(typeof baseTitleCall?.args[3]).toBe("number");
    expect(typeof statusTitleCall?.args[3]).toBe("number");
    expect(Number(statusTitleCall?.args[3])).toBeLessThan(Number(baseTitleCall?.args[3]));
  });

  it("renders a UQ badge with the unique badge color", () => {
    const { schema, entity } = buildSingleEntitySchema();
    entity.columns = [createColumn({ name: "email", type: "varchar", nullable: false, isUnique: true })];
    const { ctx, fillTextCalls } = createMockContext();

    render(ctx, schema, { offsetX: 0, offsetY: 0, zoom: 1 }, { type: "none" }, 1200, 800);

    const uqCall = fillTextCalls.find((call) => call.text === "UQ");
    const nnCall = fillTextCalls.find((call) => call.text === "NN");

    expect(uqCall?.fillStyle).toBe(COLORS.uqBadge);
    expect(typeof uqCall?.args[1]).toBe("number");
    expect(typeof nnCall?.args[1]).toBe("number");
    expect(Number(uqCall?.args[1])).toBeLessThan(Number(nnCall?.args[1]));
  });

  it("skips the UQ badge when the column is also a PK", () => {
    const { schema, entity } = buildSingleEntitySchema();
    entity.columns = [createColumn({ name: "id", type: "uuid", nullable: false, isPrimaryKey: true, isUnique: true })];
    const { ctx, fillTextCalls } = createMockContext();

    render(ctx, schema, { offsetX: 0, offsetY: 0, zoom: 1 }, { type: "none" }, 1200, 800);

    expect(fillTextCalls.some((call) => call.text === "UQ")).toBe(false);
  });

  it("50% 미만에서는 컬럼 텍스트 대신 테이블명과 컬럼 수를 10px 이상으로 표시한다", () => {
    const { schema, entity } = buildSingleEntitySchema();
    entity.columns.push(createColumn({ name: "customer_id", type: "uuid" }));
    entity.height += 28;
    const { ctx, fillTextCalls } = createMockContext();

    render(ctx, schema, { offsetX: 0, offsetY: 0, zoom: 0.25 }, { type: "none" }, 1200, 800);

    expect(fillTextCalls.some((call) => call.text === entity.name && call.font.includes("10px"))).toBe(true);
    expect(fillTextCalls.some((call) => call.text === "2 columns" && call.font.includes("10px"))).toBe(true);
    expect(fillTextCalls.some((call) => call.text === "customer_id")).toBe(false);
    expect(fillTextCalls.some((call) => call.text === "uuid")).toBe(false);
  });

  it("balances ctx.save() and ctx.restore() when overlapping cardinality labels are skipped (BUG-05)", () => {
    const { schema } = buildParallelRelationSchema();
    const { ctx, fillTextCalls, stackMetrics } = createMockContext();
    ctx.font = "16px sentinel-font";

    render(ctx, schema, { offsetX: 0, offsetY: 0, zoom: 1 }, { type: "none" }, 1400, 800);

    expect(fillTextCalls.some((call) => call.text === "1 : N")).toBe(true);
    expect(stackMetrics.saveCount).toBeGreaterThan(0);
    expect(stackMetrics.saveCount).toBe(stackMetrics.restoreCount);
    expect(stackMetrics.depth).toBe(0);
    expect(stackMetrics.minDepth).toBe(0);
  });

  it("does not leak canvas context stack across repeated frames with identical colliding routes", () => {
    const { schema, relations } = buildParallelRelationSchema();
    const { ctx, stackMetrics } = createMockContext();

    const injected = new Map<string, RouteResult>();
    for (const rel of relations) {
      injected.set(rel.id, {
        srcSide: "right",
        tgtSide: "left",
        points: [
          { x: 100, y: 200 },
          { x: 300, y: 200 },
        ],
      });
    }

    for (let frame = 0; frame < 5; frame++) {
      render(ctx, schema, { offsetX: 0, offsetY: 0, zoom: 1 }, { type: "none" }, 1400, 800, COLORS, true, undefined, injected);
      expect(stackMetrics.saveCount).toBe(stackMetrics.restoreCount);
      expect(stackMetrics.depth).toBe(0);
      expect(stackMetrics.minDepth).toBe(0);
    }
  });

  it("balances ctx.save() and ctx.restore() when a hovered relation pin overlaps its cardinality label", () => {
    const { schema, relation } = buildTwoEntitySchema();
    const { ctx, stackMetrics } = createMockContext();

    const injected = new Map<string, RouteResult>();
    injected.set(relation.id, {
      srcSide: "right",
      tgtSide: "left",
      points: [
        { x: 100, y: 200 },
        { x: 140, y: 200 },
      ],
    });

    render(ctx, schema, { offsetX: 0, offsetY: 0, zoom: 1 }, { type: "none" }, 1200, 800, COLORS, true, relation.id, injected);

    expect(stackMetrics.saveCount).toBe(stackMetrics.restoreCount);
    expect(stackMetrics.depth).toBe(0);
    expect(stackMetrics.minDepth).toBe(0);
  });

  it("ignores invalid or prototype-key runtime entity.status values without throwing or leaking context stack", () => {
    for (const badStatus of ["unknown", "toString", "__proto__", "constructor"]) {
      const { schema, entity } = buildSingleEntitySchema();
      entity.status = badStatus as never;
      const { ctx, fillTextCalls, stackMetrics } = createMockContext();

      expect(() =>
        render(ctx, schema, { offsetX: 0, offsetY: 0, zoom: 1 }, { type: "none" }, 1200, 800),
      ).not.toThrow();
      expect(fillTextCalls.some((call) => call.text === "undefined")).toBe(false);
      expect(stackMetrics.saveCount).toBe(stackMetrics.restoreCount);
      expect(stackMetrics.depth).toBe(0);
      expect(stackMetrics.minDepth).toBe(0);
    }
  });
});

describe("render - 화면 상태별 라벨", () => {
  const viewFor = (zoom: number, overrides: Partial<RenderView> = {}): RenderView =>
    createPrintView(zoom, { print: false, ...overrides });

  it("새 관계를 시작한 컬럼에 테두리를 그린다", () => {
    const column = createColumn({ name: "user_id", type: "INT" });
    const entity = createEntity({ name: "orders", columns: [createColumn({ name: "id", type: "INT" }), column], position: { x: 10, y: 20 } });
    const draw = (columnId?: string) => {
      const { ctx } = createMockContext();
      const rect = vi.fn();
      Object.assign(ctx, { rect });
      render(ctx, { ...createSchema({ name: "s" }), entities: [entity] }, { offsetX: 0, offsetY: 0, zoom: 1 }, { type: "none" }, 800, 600,
        COLORS, true, undefined, undefined, createPrintView(1, { pickedColumn: columnId ? { entityId: entity.id, columnId } : undefined }));
      return rect;
    };
    expect(draw()).not.toHaveBeenCalled();
    expect(draw(column.id)).toHaveBeenCalledExactlyOnceWith(11, 20 + 40 + 28, entity.width - 2, 28);
  });

  it("축소하면 배지를 줄여 카드 사이에 선이 보이게 한다", () => {
    const { schema } = buildTwoEntitySchema({ cardinality: "N:1" });
    const draw = (zoom: number) => {
      const { ctx, fillText } = createMockContext();
      const [badge] = render(
        ctx, schema, { offsetX: 0, offsetY: 0, zoom }, { type: "none" }, 1200, 800,
        COLORS, true, undefined, undefined, viewFor(zoom, { level: "keys" }),
      );
      return { badge, fillText };
    };
    expect(draw(1).fillText).toHaveBeenCalledWith("1 : N", expect.any(Number), expect.any(Number));
    const small = draw(0.6);
    expect(small.fillText).toHaveBeenCalledWith("1:N", expect.any(Number), expect.any(Number));
    expect(small.badge.width).toBeLessThan(draw(1).badge.width);
  });

  it.each([0.1, 0.25, 0.8])("%f배에서 도메인 이름은 카드에 가리지 않고, 점선이 비켜 갈 영역으로 돌려준다", (zoom) => {
    const { schema } = buildTwoEntitySchema();
    const [entity] = schema.entities;
    const color = { dark: "#38BDF8", light: "#0369A1" };
    const [box] = getDomainBoxes([entity], new Map([[entity.id, { key: "order", label: "주문/결제", color }]]));
    const { ctx, fillText } = createMockContext();
    const [label] = render(
      ctx, schema, { offsetX: 0, offsetY: 0, zoom }, { type: "none" }, 1200, 800,
      COLORS, true, undefined, undefined, viewFor(zoom, { domainBoxes: [{ ...box, width: 4_000 }] }),
    );
    expect(fillText).toHaveBeenCalledWith("주문/결제", expect.any(Number), expect.closeTo(label.y + label.height / 2));
    expect(label.y + label.height).toBeLessThanOrEqual(entity.position.y * zoom + 0.001);
  });

  it("간략 화면에서 이름이 길어도 논리명을 남긴다", () => {
    const { schema } = buildTwoEntitySchema();
    schema.entities[0] = { ...schema.entities[0], name: "discount_coupons", comment: "할인쿠폰", columns: [], width: 420, height: 120 };
    const { ctx, fillText } = createMockContext();
    render(
      ctx, { entities: [schema.entities[0]], relations: [] }, { offsetX: 0, offsetY: 0, zoom: 0.25 }, { type: "none" }, 1200, 800,
      COLORS, true, undefined, undefined, viewFor(0.25),
    );
    const texts = fillText.mock.calls.map(([text]) => text);
    expect(texts).toContain("discount_coupons");
    expect(texts).toContain("할인쿠폰");
  });
});

describe("render - 고정한 보기에서 너무 낮아진 행", () => {
  /** A row is 28 units high, so here it is 5 pixels. */
  const limit = 5 / 28;
  const below = limit - 0.001;
  const { schema, relation, source, target } = buildTwoEntitySchema();
  source.width = target.width = 400;
  target.position.x = 800;
  source.columns.push(...Array.from({ length: 498 }, (_, i) => createColumn({ name: `column_${i}`, type: "INT", isForeignKey: true })));
  source.height = 40 + 28 * 500;
  const draw = (level: RenderView["level"], zoom: number, hoveredRelationId?: string, offsetY = 0) => {
    const { ctx, fillText, roundRect } = createMockContext();
    const rect = vi.fn();
    Object.assign(ctx, { rect });
    const pickedColumn = { entityId: source.id, columnId: source.columns[9].id };
    const badges = render(
      ctx, schema, { offsetX: 0, offsetY, zoom }, { type: "none" }, 1200, 800,
      COLORS, true, hoveredRelationId, undefined, createPrintView(zoom, { print: false, level, pickedColumn }),
    );
    return { badges, rect, roundRect, fillText, texts: fillText.mock.calls.map(([text, , y]) => ({ text, y: Number(y) })) };
  };

  it.each(["keys", "full"] as const)("%s: 5픽셀보다 낮은 행은 그리지 않고 이름만 남긴다", (level) => {
    expect(draw(level, below).texts.map(({ text }) => text)).toEqual(["orders", "500 columns", "customers"]);
    expect(draw(level, limit).texts.length).toBeGreaterThan(500);
  });

  it("카드 크기는 그대로 두고, 화면보다 긴 카드에서도 이름은 위쪽에 둔다", () => {
    const top = 80 * below + 100;
    const { roundRect, texts } = draw("full", below, undefined, 100);
    expect(roundRect).toHaveBeenCalledWith(80 * below, top, source.width * below, source.height * below, 6 * below);
    expect(texts[0].y).toBeGreaterThan(top);
    expect(texts[0].y).toBeLessThan(top + 48);
    // A picture of a large diagram asks for the overview itself, and keeps the name in the middle.
    expect(draw("overview", below).texts[0].y).toBeGreaterThan(source.height * below / 2);
  });

  it("카드 위쪽이 화면 밖에 있어도 이름은 화면 안에 남고, 카드가 끝나면 함께 나간다", () => {
    const bottom = (80 + source.height) * below;
    const nameAt = (offsetY: number) => draw("full", below, undefined, offsetY).texts.find(({ text }) => text === "orders")?.y ?? NaN;
    // The middle of the card is on screen, its top is far above it.
    expect(nameAt(-bottom / 2)).toBeGreaterThan(48);
    expect(nameAt(-bottom / 2)).toBeLessThan(96);
    expect(nameAt(20 - bottom)).toBeLessThan(20);
    // The overview itself does not move its names.
    expect(draw("overview", below, undefined, -bottom / 2).texts[0].y).toBeLessThan(48);
  });

  it("새 관계를 시작한 컬럼의 테두리는 행이 있던 자리에 남고, 이름을 가리지 않는다", () => {
    const { rect, fillText } = draw("full", below);
    expect(rect).toHaveBeenCalledExactlyOnceWith(
      80 * below + 1, expect.closeTo((80 + 40 + 28 * 9) * below), source.width * below - 2, 28 * below);
    expect(rect.mock.invocationCallOrder[0]).toBeLessThan(fillText.mock.invocationCallOrder[0]);
  });

  it("관계 배지는 간략 화면처럼 강조한 선에만 붙인다", () => {
    expect(draw("full", limit).badges).toHaveLength(1);
    expect(draw("full", below).badges).toHaveLength(0);
    expect(draw("full", below, relation.id).badges).toHaveLength(1);
  });
});

describe("render - 화면 밖의 관계", () => {
  type Points = RouteResult["points"];
  /** One line per list of points, drawn on a canvas of 800 × 600. */
  const drawLines = (lines: Points[], zoom = 1) => {
    const { schema } = buildTwoEntitySchema();
    const relations = lines.map((_, index) => ({ ...schema.relations[0], id: `r${index}` }));
    const routes = new Map(lines.map((points, index): [string, RouteResult] =>
      [`r${index}`, { srcSide: "right", tgtSide: "left", points }]));
    const { ctx, fillText } = createMockContext();
    const badges = render(
      ctx, { entities: [], relations }, { offsetX: 0, offsetY: 0, zoom }, { type: "none" }, 800, 600,
      COLORS, true, undefined, routes, createPrintView(zoom, { print: false }),
    );
    return {
      badges,
      // Set back to a solid line once after each one.
      drawnLines: vi.mocked(ctx.setLineDash).mock.calls.length,
      measuredTexts: vi.mocked(ctx.measureText).mock.calls.length,
      drawnBadges: fillText.mock.calls.map(([, x, y]) => ({ x, y })),
    };
  };
  const across = (y: number, from = 100, to = 700): Points => [{ x: from, y }, { x: to, y }];
  const down = (x: number): Points => [{ x, y: 100 }, { x, y: 500 }];

  it("화면에 보이는 선과 배지만 그린다", () => {
    const lines = Array.from({ length: 200 }, (_, i) => across(i * 100 + 50));
    const { badges, drawnLines, drawnBadges, measuredTexts } = drawLines(lines);
    expect(drawnLines).toBe(6);
    expect(drawnBadges).toHaveLength(6);
    expect(measuredTexts).toBe(1);
    // Placed all the same, for the dashes that go around them.
    expect(badges).toHaveLength(200);
  });

  it("화면 바로 밖의 선도 끝 기호가 화면에 걸치므로 그린다", () => {
    // A crow's foot reaches 8 px to each side of its line, an arrow head 5.5 px.
    expect(drawLines([across(-7), across(607), down(-7), down(807)]).drawnLines).toBe(4);
    // Three times as far at 300%: these lines are 25 px outside the canvas.
    expect(drawLines([across(-25 / 3, 10, 250), across(625 / 3, 10, 250)], 3).drawnLines).toBe(2);
  });

  it("상자가 화면에 걸쳐도 선이 지나가지 않으면 그리지 않는다", () => {
    const around = [{ x: -100, y: -100 }, { x: 900, y: -100 }, { x: 900, y: 700 }];
    expect(drawLines([around]).drawnLines).toBe(0);
  });

  it("화면 밖 배지를 피해 자리를 옮긴 배지는 그 배지가 안 보여도 같은 자리에 둔다", () => {
    // The last line gets its badge first, from x -82 to -26. The other one would like to go from -52 to 4.
    const { drawnBadges } = drawLines([across(300, -524, 476), across(300, -584, 476)]);
    expect(drawnBadges).toEqual([{ x: 76, y: 300 }]);
  });

  it("직각이 아닌 모서리는 둥글린 부분이 선보다 멀리 나가므로 항상 그린다", () => {
    expect(drawLines([[{ x: 100, y: -300 }, { x: 102, y: -340 }, { x: 104, y: -300 }]]).drawnLines).toBe(1);
  });
});

describe("createOccupiedSpace", () => {
  it("모든 상자와 비교한 것과 같은 결과를 가까운 상자만 보고 낸다", () => {
    let reads = 0;
    const place = (i: number): Bounds => {
      const x = (i * 7_919) % 9_973 - 5_000;
      return { get x() { reads++; return x; }, y: (i * 104_729) % 4_999 - 2_500, width: 20 + i % 200, height: 16 + i % 50 };
    };
    const boxes = Array.from({ length: 1_000 }, (_, i) => place(i));
    const others = Array.from({ length: 1_000 }, (_, i) => place(i + 5_000));
    const overlapsAny = (box: Bounds) => boxes.some((other) =>
      box.x < other.x + other.width && box.x + box.width > other.x &&
      box.y < other.y + other.height && box.y + box.height > other.y);
    const expected = others.map(overlapsAny);

    reads = 0;
    const occupied = createOccupiedSpace(boxes.slice(0, 500));
    boxes.slice(500).forEach(occupied.add);
    expect(others.map(occupied.overlaps)).toEqual(expected);
    expect(new Set(expected).size).toBe(2);
    expect(reads).toBeLessThan(20_000);
  });
});

describe("wrapName", () => {
  const widthOf = (text: string) => [...text].reduce((sum, char) => sum + (char === "_" ? 5 : 6 + char.charCodeAt(0) % 5), 0);
  const createContext = () => {
    const measureText = vi.fn((text: string) => ({ width: widthOf(text) }));
    return { ctx: { measureText } as unknown as CanvasRenderingContext2D, measureText };
  };

  it("breaks at the underscore that balances the two lines best", () => {
    const parts = ["a", "", "order", "customer", "id", "mapping_history", "x_", "logs"];
    for (let seed = 1; seed <= 300; seed++) {
      const name = Array.from({ length: 2 + seed % 6 }, (_, i) => parts[(seed * (i + 3) + i * i) % parts.length]).join("_");
      const candidates = [...name].flatMap((char, i) => (char === "_" && i > 0 && i < name.length - 1
        ? [[name.slice(0, i + 1), name.slice(i + 1)]] : []));
      const widest = (lines: string[]) => Math.max(...lines.map(widthOf));
      const lines = wrapName(createContext().ctx, name, Math.max(1, widthOf(name) - 1));
      if (candidates.length === 0) expect(lines).toHaveLength(1);
      else expect(widest(lines), name).toBe(Math.min(...candidates.map(widest)));
    }
  });

  it("measures a very long name only a few times", () => {
    const { ctx, measureText } = createContext();
    expect(wrapName(ctx, "_".repeat(10_000), 200)).toHaveLength(2);
    expect(measureText.mock.calls.length).toBeLessThan(100);
  });
});
