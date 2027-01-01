import type { DetailMode } from "../../canvas/display";

/**
 * The shared view, as URL query parameters.
 *
 * Tables are written by name, not id, so a link stays readable and keeps
 * working after the same DDL is imported again. Everything read back from a
 * URL is untrusted: values are bounded here and matched against the loaded
 * schema by the caller.
 *
 *   ?project=shop&domain=order&focus=orders&depth=1&zoom=85&x=420&y=310
 */
export type RelationNotation = "arrow" | "crow";

export interface SharedView {
  project?: string;
  /** Opens the built-in sample. Only without a project. */
  sample?: boolean;
  domains?: string[];
  focus?: string;
  depth?: number;
  /** A selected line: source table, source column, target table, target column. */
  relation?: [string, string, string, string];
  /** 1 = 100%. */
  zoom?: number;
  /** World coordinates at the middle of the canvas. */
  center?: { x: number; y: number };
  mode?: DetailMode;
  notation?: RelationNotation;
  /** Tables switched off in the explorer. At most one of `hide` and `only` is written. */
  hide?: string[];
  only?: string[];
  path?: { from: string; to: string };
  /** Also show inferred and AI-suggested relations. */
  inferred?: boolean;
}

export const VIEW_PARAM_KEYS = [
  "project", "sample", "domain", "focus", "depth", "relation", "zoom", "x", "y", "mode", "line", "hide", "only", "path", "inferred",
] as const;

export const MAX_FOCUS_DEPTH = 3;
const SAMPLE_NAME = "ecommerce";
const MAX_NAME_LENGTH = 256;
const MAX_LIST_ITEMS = 1_000;
const MAX_COORDINATE = 1_000_000;

// Commas separate list items, so a comma or percent sign inside a name gets
// one extra level of encoding.
function encodeItem(item: string): string {
  return item.replace(/[%,]/g, (ch) => encodeURIComponent(ch));
}

function decodeItem(item: string): string {
  return item.replace(/%2C/gi, ",").replace(/%25/g, "%");
}

function readItems(raw: string | null): string[] {
  return (raw ?? "")
    .split(",")
    .slice(0, MAX_LIST_ITEMS)
    .map(decodeItem)
    .filter((item) => item.trim().length > 0 && item.length <= MAX_NAME_LENGTH);
}

/** A set of names, without repeats. */
function readList(raw: string | null, trim = false): string[] | undefined {
  const items = readItems(raw).map((item) => trim ? item.trim() : item);
  return items.length > 0 ? [...new Set(items)] : undefined;
}

function readName(raw: string | null): string | undefined {
  return raw?.trim() && raw.length <= MAX_NAME_LENGTH ? raw : undefined;
}

function readNumber(raw: string | null, min: number, max: number): number | undefined {
  if (raw === null || !/^-?\d{1,9}(?:\.\d{1,6})?$/.test(raw.trim())) return undefined;
  const value = Number(raw);
  return value >= min && value <= max ? value : undefined;
}

export function parseSharedView(search: string): SharedView {
  const params = new URLSearchParams(search);
  const view: SharedView = {};

  const project = readName(params.get("project")?.trim() ?? null);
  if (project) view.project = project;
  else if (params.get("sample") === SAMPLE_NAME) view.sample = true;
  const domains = readList(params.get("domain"), true);
  if (domains) view.domains = domains;
  const focus = readName(params.get("focus"));
  if (focus) view.focus = focus;
  const depth = readNumber(params.get("depth"), 1, MAX_FOCUS_DEPTH);
  if (depth !== undefined) view.depth = Math.round(depth);
  // Both columns can be called `id`, so repeats count here.
  const [sourceTable, sourceColumn, targetTable, targetColumn, ...extra] = readItems(params.get("relation"));
  if (targetColumn && extra.length === 0) view.relation = [sourceTable, sourceColumn, targetTable, targetColumn];
  const zoom = readNumber(params.get("zoom"), 1, 1_000);
  if (zoom !== undefined) view.zoom = zoom / 100;
  const x = readNumber(params.get("x"), -MAX_COORDINATE, MAX_COORDINATE);
  const y = readNumber(params.get("y"), -MAX_COORDINATE, MAX_COORDINATE);
  if (x !== undefined && y !== undefined) view.center = { x, y };
  const mode = params.get("mode");
  if (mode === "overview" || mode === "keys" || mode === "full") view.mode = mode;
  if (params.get("line") === "crow") view.notation = "crow";
  const hide = readList(params.get("hide"));
  const only = readList(params.get("only"));
  if (only) view.only = only;
  else if (hide) view.hide = hide;
  const path = readList(params.get("path"));
  if (path?.length === 2) view.path = { from: path[0], to: path[1] };
  if (params.get("inferred") === "1") view.inferred = true;
  return view;
}

export function isEmptySharedView(view: SharedView): boolean {
  return Object.keys(view).length === 0;
}

/** Serialize without a leading "?". Defaults are left out to keep links short. */
export function serializeSharedView(view: SharedView): string {
  const pairs: Array<[string, string]> = [];
  const list = (items: string[]) => items.map(encodeItem).join(",");

  if (view.project) pairs.push(["project", view.project]);
  else if (view.sample) pairs.push(["sample", SAMPLE_NAME]);
  if (view.domains?.length) pairs.push(["domain", list(view.domains)]);
  if (view.focus) {
    pairs.push(["focus", view.focus]);
    pairs.push(["depth", String(view.depth ?? 1)]);
  }
  if (view.relation) pairs.push(["relation", list(view.relation)]);
  if (view.zoom !== undefined) pairs.push(["zoom", String(Math.round(view.zoom * 100))]);
  if (view.center) {
    pairs.push(["x", String(Math.round(view.center.x))]);
    pairs.push(["y", String(Math.round(view.center.y))]);
  }
  if (view.mode && view.mode !== "auto") pairs.push(["mode", view.mode]);
  if (view.notation === "crow") pairs.push(["line", "crow"]);
  if (view.only?.length) pairs.push(["only", list(view.only)]);
  else if (view.hide?.length) pairs.push(["hide", list(view.hide)]);
  if (view.path) pairs.push(["path", list([view.path.from, view.path.to])]);
  if (view.inferred) pairs.push(["inferred", "1"]);

  return pairs
    // A literal comma is legal in a query string and far easier to read.
    .map(([key, value]) => `${key}=${encodeURIComponent(value).replace(/%2C/g, ",")}`)
    .join("&");
}

/** Replace only this app's parameters, keeping any others already in the URL. */
export function mergeSharedView(currentSearch: string, view: SharedView): string {
  const rest = new URLSearchParams(currentSearch);
  for (const key of VIEW_PARAM_KEYS) rest.delete(key);
  const own = serializeSharedView(view);
  const other = rest.toString();
  const merged = [own, other].filter(Boolean).join("&");
  return merged ? `?${merged}` : "";
}
