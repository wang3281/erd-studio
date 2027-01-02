/**
 * The diagram without a browser: what the canvas shows for a state of the app,
 * where it puts tables and lines, and what a click or a camera move does. If a
 * function moves or changes its form, change it here. The guards stay as they are.
 */
import { createRequire } from "node:module";
import { getColors } from "../../client/src/canvas/constants";
import { getWheelZoomFactor } from "../../client/src/canvas/events";
import { drawFlow, getFlowPaths, getVisibleCards, getVisibleRuns } from "../../client/src/canvas/flow";
import { hitTest, type HitTarget } from "../../client/src/canvas/hitTest";
import { recalcEntityDimensions } from "../../client/src/canvas/measure";
import { render } from "../../client/src/canvas/renderer";
import { clampZoom, getNextZoomStep, type Viewport } from "../../client/src/canvas/viewport";
import { drawImage } from "../../client/src/core/export/image";
import { layoutByDomain } from "../../client/src/core/layout/domain";
import { autoLayout, findEmptyPosition, layoutGrid } from "../../client/src/core/layout/index";
import { resolveDomains } from "../../client/src/core/model/domains";
import type { Cardinality, Column, Entity, EntityStatus, Relation } from "../../client/src/core/model/types";
import { parseSharedView, type RelationNotation } from "../../client/src/core/share/viewUrl";
import { resolveCameraMove, type CameraMove } from "../../client/src/diagram/camera";
import { createProjector } from "../../client/src/diagram/projection";
import { applySharedView, buildViewSearch } from "../../client/src/diagram/sharedView";
import { useDiagram, type Diagram as Derived } from "../../client/src/diagram/useDiagram";
import type { Selection, ViewState } from "../../client/src/state/types";

export type { CameraMove, Cardinality, Column, EntityStatus, HitTarget, Relation, Selection, Viewport };
export type Table = Entity;

export interface Diagram {
  entities: Table[];
  relations: Relation[];
}

interface Box { x: number; y: number; width: number; height: number }
interface Size { width: number; height: number }

/** Everything that a person can set about how the diagram looks. */
export interface View extends ViewState {
  viewport: Viewport;
  selection: Selection;
  showInferred: boolean;
  /** While a relation is being added, the two columns are picked on the canvas. */
  isAddingRelation: boolean;
  /** Where the relation that is being added starts. */
  pickedColumn?: { entityId: string; columnId: string };
  hoveredRelationId?: string;
  theme: "light" | "dark";
}

export const DEFAULT_VIEW: View = {
  viewport: { offsetX: 0, offsetY: 0, zoom: 1 },
  selection: { type: "none" },
  domains: [], hiddenEntityIds: [], detail: "auto", notation: "arrow", depth: 1, path: null,
  showInferred: true, isAddingRelation: false, theme: "light",
};

/** The largest diagram that the app opens. */
export const LIMITS = { tables: 2_000, relations: 10_000, columns: 500 };

/** Gives a card the size that its texts need. */
export const measureTable = (table: Table): Table => recalcEntityDimensions(table);

type Arrange = (diagram: Diagram, options?: Record<string, number>) => Table[];

/** All that can put the tables of a diagram in their places, and the names of the settings that are lengths or counts. */
export const LAYOUTS: Record<string, { arrange: Arrange; lengths: readonly string[]; counts: readonly string[] }> = {
  "from top to bottom": {
    arrange: ({ entities, relations }, options) => autoLayout(entities, relations, { ...options, direction: "TB" }),
    lengths: ["padding", "layerGap", "nodeGap"], counts: [],
  },
  "from left to right": {
    arrange: ({ entities, relations }, options) => autoLayout(entities, relations, { ...options, direction: "LR" }),
    lengths: ["padding", "layerGap", "nodeGap"], counts: [],
  },
  "as a grid": {
    arrange: ({ entities }, options) => layoutGrid(entities, options),
    lengths: ["startX", "startY", "gapX", "gapY"], counts: ["maxColumnsPerRow"],
  },
  "by domain": { arrange: ({ entities, relations }) => layoutByDomain(entities, relations), lengths: [], counts: [] },
};

export const findFreePlace = (tables: Table[], table?: Size): { x: number; y: number } => findEmptyPosition(tables, table);

export function getDomainKeys(tables: Table[]): string[] {
  const domains = resolveDomains(tables);
  return tables.map(({ id }) => domains.get(id)!.key);
}

const { createElement } = createRequire(new URL("../../client/package.json", import.meta.url))("react");
const { renderToStaticMarkup } = createRequire(new URL("../../client/package.json", import.meta.url))("react-dom/server");

function derive({ entities, relations }: Diagram, view: View): Derived {
  let derived: Derived | undefined;
  const Reader = () => {
    derived = useDiagram({
      schema: { version: 1, name: "", viewport: { x: 0, y: 0, zoom: 1 }, entities, relations },
      viewport: view.viewport,
      selection: view.selection,
      view,
      ui: { showDDLModal: false, showProjectList: false, showInferredRelations: view.showInferred, showAIModal: false, showAISettingsModal: false },
      mode: view.isAddingRelation ? "addRelation" : "select",
    });
    return null;
  };
  renderToStaticMarkup(createElement(Reader));
  return derived!;
}

/** The diagram as the canvas shows it in one view. */
export interface Scene {
  /** The cards, with the rows that they show and in the size that they are drawn. */
  tables: readonly (Table & { hiddenColumnCount?: number })[];
  relations: readonly Relation[];
  /** The corners of each line in the coordinates of the diagram, from the source of the relation to its target. */
  routes: ReadonlyMap<string, { points: { x: number; y: number }[] }>;
  domainBoxes: readonly (Box & { key: string; label: string })[];
  /** What stays bright, or null if nothing is dimmed. */
  highlighted: { entityIds: ReadonlySet<string>; relationIds: ReadonlySet<string> } | null;
  joinPath: { order: string[] } | null;
  /** Draws a frame and returns the boxes that moving dashes keep out of. */
  draw(context: unknown, size: Size): readonly Box[];
  /** Draws the moving dashes, which lie on the frame. */
  drawDashes(context: unknown, size: Size, keepClear: readonly Box[]): void;
  hit(x: number, y: number): HitTarget;
}

export function openScene(diagram: Diagram, options: Partial<View> = {}): Scene {
  const view = { ...DEFAULT_VIEW, ...options };
  const { viewport, theme, showInferred } = view;
  const derived = derive(diagram, view);
  const { display, routes, flows, emphasis, level, focusIds, domains, domainBoxes, joinPath } = derived;
  return {
    tables: display.entities,
    relations: display.relations.filter(({ source }) => showInferred || (source !== "inferred" && source !== "ai")),
    routes,
    domainBoxes,
    highlighted: emphasis,
    joinPath,
    draw: (context, { width, height }) => render(
      context as CanvasRenderingContext2D, display, viewport, view.selection, width, height, getColors(theme), showInferred,
      view.hoveredRelationId, routes,
      { level, notation: view.notation, emphasis, focusIds, domains, domainBoxes, flows, pickedColumn: view.pickedColumn, theme },
    ),
    drawDashes(context, { width, height }, keepClear) {
      if (!emphasis || emphasis.kind === "domain") return;
      const runs = getFlowPaths(display, routes, emphasis.relationIds, viewport, flows)
        .flatMap((path) => getVisibleRuns(path, viewport.zoom, width, height));
      if (runs.length === 0) return;
      const cards = getVisibleCards(display.entities, viewport, width, height);
      drawFlow(context as CanvasRenderingContext2D, runs, viewport.zoom, 0, getColors(theme), [...cards, ...keepClear]);
    },
    hit: (x, y) => hitTest(display, viewport, x, y, routes, { showInferredRelations: showInferred, activeRelationIds: emphasis?.relationIds }),
  };
}

/** What lies over the canvas: buttons and banners down to `top`, and a box in a corner. */
export interface Screen extends Size {
  top: number;
  corner: Box | null;
}

/** The view after a camera move, or null if the canvas stays as it is. */
export function moveCamera(diagram: Diagram, options: Partial<View>, move: CameraMove, { width, height, top, corner }: Screen): Viewport | null {
  const view = { ...DEFAULT_VIEW, ...options };
  return resolveCameraMove(move, {
    schema: diagram, viewport: view.viewport, width, height, topInset: top, minimap: corner,
    hiddenEntityIds: new Set(view.hiddenEntityIds),
    detail: view.isAddingRelation ? "full" : view.detail,
  });
}

/** The zoom after the + or − button. */
export const stepZoom = (zoom: number, direction: 1 | -1): number => clampZoom(getNextZoomStep(zoom, direction));
/** The zoom after one turn of the wheel. */
export const turnWheel = (zoom: number, deltaY: number, deltaMode = 0): number => clampZoom(zoom * getWheelZoomFactor({ deltaY, deltaMode }));

/** Copies the link to a view and opens it with the same diagram. `camera` is where the view then moves to. */
export function reopenFromLink(diagram: Diagram, view: View, size: Size) {
  const search = buildViewSearch({
    schema: { version: 1, name: "", viewport: { x: 0, y: 0, zoom: 1 }, ...diagram },
    viewport: view.viewport, selection: view.selection, view, isSample: false,
    ui: { showDDLModal: false, showProjectList: false, showInferredRelations: view.showInferred, showAIModal: false, showAISettingsModal: false },
    persistence: { serverReachable: true, dirty: false, hasPersistedProject: false, serverSchema: null, saveState: "saved", lostProject: null, browserDraftAvailable: null },
  }, size, "");
  return { search, ...applySharedView(parseSharedView(search), diagram, resolveDomains(diagram.entities)) };
}

/** The exported picture on a canvas from `createCanvas`, or null if it cannot be drawn, which the page reports. */
export const drawPicture = <C>(diagram: Diagram, notation: RelationNotation, createCanvas: (width: number, height: number) => C): C | null =>
  drawImage(diagram, "light", notation, createCanvas as never) as C | null;

/** A canvas that stays open: it keeps what it has worked out for as long as it can. */
export function openSession() {
  const project = createProjector();
  return ({ entities, relations }: Diagram, level: "overview" | "keys" | "full", hidden: ReadonlySet<string>) => project(entities, relations, level, hidden);
}
