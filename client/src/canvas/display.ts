import type { Column, Entity, Relation } from "../core/model/types";
import type { Domain } from "../core/model/domains";
import { DOMAIN_BOX_PADDING, DOMAIN_LABEL_HEIGHT } from "../core/layout/domain";
import { FOOTER_HEIGHT, OVERVIEW_CARD_HEIGHT, ROW_HEIGHT, getHeaderHeight } from "./constants";

/** How much of a table card is drawn. */
export type DetailLevel = "overview" | "keys" | "full";
/** "auto" follows the zoom level; the others pin one level. */
export type DetailMode = "auto" | DetailLevel;

/**
 * < 50%: names only · 50–100%: keys and status · > 100%: every column.
 * Compared as whole percentages so the level always matches the zoom readout.
 */
export function detailLevelForZoom(zoom: number): DetailLevel {
  const percent = Math.round(zoom * 100);
  if (percent < 50) return "overview";
  return percent <= 100 ? "keys" : "full";
}

export function resolveDetailLevel(mode: DetailMode, zoom: number): DetailLevel {
  return mode === "auto" ? detailLevelForZoom(zoom) : mode;
}

const STATUS_NAME = /(?:^|_)(?:status|state|stage|phase)(?:_(?:cd|code|id|type))?$/i;
const STATUS_CAMEL = /[a-z0-9](?:Status|State|Stage|Phase)(?:Cd|Code|Id|Type)?$/;

export function isStatusColumn(column: Pick<Column, "name" | "comment">): boolean {
  return STATUS_NAME.test(column.name)
    || STATUS_CAMEL.test(column.name)
    || (column.comment?.includes("상태") ?? false);
}

/** An entity as drawn at one detail level: fewer columns, and a height to match. */
export interface DisplayEntity extends Entity {
  /** Columns left out at this level, shown as a "+N" footer. */
  hiddenColumnCount?: number;
}

export interface DisplaySchema {
  entities: DisplayEntity[];
  relations: Relation[];
}

/**
 * Project the model to what the canvas shows. Routing, hit testing and drawing
 * all take this projection, so lines and click targets match the visible card.
 * Positions and widths never change between levels, only heights shrink, so a
 * layout without overlaps stays that way.
 */
export function buildDisplaySchema(
  entities: Entity[],
  relations: Relation[],
  level: DetailLevel,
  hiddenEntityIds: ReadonlySet<string> = new Set(),
): DisplaySchema {
  const visible = hiddenEntityIds.size === 0
    ? entities
    : entities.filter((entity) => !hiddenEntityIds.has(entity.id));
  const visibleIds = new Set(visible.map((entity) => entity.id));
  const shownRelations = relations.filter(
    (relation) => visibleIds.has(relation.sourceEntityId) && visibleIds.has(relation.targetEntityId),
  );
  if (level === "full") return { entities: visible, relations: shownRelations };

  if (level === "overview") {
    return {
      entities: visible.map((entity) => ({
        ...entity,
        columns: [],
        hiddenColumnCount: entity.columns.length,
        height: Math.min(entity.height, OVERVIEW_CARD_HEIGHT),
      })),
      relations: shownRelations,
    };
  }

  const linkedColumns = new Set<string>();
  for (const relation of shownRelations) {
    linkedColumns.add(`${relation.sourceEntityId}:${relation.sourceColumnId}`);
    linkedColumns.add(`${relation.targetEntityId}:${relation.targetColumnId}`);
  }
  return {
    entities: visible.map((entity) => {
      const columns = entity.columns.filter((column) =>
        column.isPrimaryKey ||
        column.isForeignKey ||
        linkedColumns.has(`${entity.id}:${column.id}`) ||
        isStatusColumn(column));
      const hiddenColumnCount = entity.columns.length - columns.length;
      if (hiddenColumnCount === 0) return entity;
      return {
        ...entity,
        columns,
        hiddenColumnCount,
        height: getHeaderHeight(!!entity.comment) + ROW_HEIGHT * columns.length + FOOTER_HEIGHT,
      };
    }),
    relations: shownRelations,
  };
}

export interface DomainBox {
  key: string;
  label: string;
  color: Domain["color"];
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Bounding boxes around the visible tables of each domain, in world units. */
export function getDomainBoxes(
  entities: readonly Entity[],
  domains: ReadonlyMap<string, Domain>,
  onlyKeys?: ReadonlySet<string>,
): DomainBox[] {
  const boxes = new Map<string, { domain: Domain; minX: number; minY: number; maxX: number; maxY: number }>();
  for (const entity of entities) {
    const domain = domains.get(entity.id);
    if (!domain || (onlyKeys && !onlyKeys.has(domain.key))) continue;
    const { x, y } = entity.position;
    const box = boxes.get(domain.key);
    if (box) {
      box.minX = Math.min(box.minX, x);
      box.minY = Math.min(box.minY, y);
      box.maxX = Math.max(box.maxX, x + entity.width);
      box.maxY = Math.max(box.maxY, y + entity.height);
    } else {
      boxes.set(domain.key, { domain, minX: x, minY: y, maxX: x + entity.width, maxY: y + entity.height });
    }
  }
  return [...boxes.values()].map(({ domain, minX, minY, maxX, maxY }) => ({
    key: domain.key,
    label: domain.label,
    color: domain.color,
    x: minX - DOMAIN_BOX_PADDING,
    y: minY - DOMAIN_BOX_PADDING - DOMAIN_LABEL_HEIGHT,
    width: maxX - minX + DOMAIN_BOX_PADDING * 2,
    height: maxY - minY + DOMAIN_BOX_PADDING * 2 + DOMAIN_LABEL_HEIGHT,
  }));
}
