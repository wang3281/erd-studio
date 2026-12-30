import {
  CARD_GAP_X, CARD_GAP_Y, DOMAIN_BOX_PADDING, DOMAIN_LABEL_HEIGHT, TARGET_ASPECT,
} from "../../client/src/core/layout/domain";
import { findEmptyPosition } from "../../client/src/core/layout/index";
import { resolveDomains } from "../../client/src/core/model/domains";
import type { Entity } from "../../client/src/core/model/types";

interface Box { left: number; top: number; right: number; bottom: number }

const toBox = ({ position: { x, y }, width, height }: Entity): Box => ({ left: x, top: y, right: x + width, bottom: y + height });
const overlaps = (a: Box, b: Box) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
const surround = (a: Box, b: Box): Box => ({
  left: Math.min(a.left, b.left), top: Math.min(a.top, b.top), right: Math.max(a.right, b.right), bottom: Math.max(a.bottom, b.bottom),
});
const getArea = ({ left, top, right, bottom }: Box) => (right - left) * (bottom - top);
/** How small a box is shown when it fits on the screen. */
const getSize = ({ left, top, right, bottom }: Box) => Math.max((right - left) / TARGET_ASPECT, bottom - top);

/** The box that the app draws around the tables of a domain. */
const withFrame = ({ left, top, right, bottom }: Box): Box => ({
  left: left - DOMAIN_BOX_PADDING,
  top: top - DOMAIN_BOX_PADDING - DOMAIN_LABEL_HEIGHT,
  right: right + DOMAIN_BOX_PADDING,
  bottom: bottom + DOMAIN_BOX_PADDING,
});

/**
 * Puts new tables next to the tables of their domain, where the box of the
 * domain stays smallest and reaches no table of another one. All others stay.
 */
export function placeNewTables(entities: readonly Entity[], newIds: ReadonlySet<string>): Entity[] {
  const domains = resolveDomains(entities);
  const placed = entities.filter(({ id }) => !newIds.has(id));
  for (const table of entities.filter(({ id }) => newIds.has(id))) {
    const isMate = ({ id }: Entity) => domains.get(id)?.key === domains.get(table.id)?.key;
    placed.push({ ...table, position: findPlaceInDomain(table, placed.filter(isMate), placed) ?? findEmptyPosition(placed, table) });
  }
  const byId = new Map(placed.map((entity) => [entity.id, entity]));
  return entities.map(({ id }) => byId.get(id)!);
}

function findPlaceInDomain(table: Entity, mates: readonly Entity[], placed: readonly Entity[]): Entity["position"] | undefined {
  if (mates.length === 0) return undefined;
  const mateBoxes = mates.map(toBox);
  const domainBox = mateBoxes.reduce(surround);
  const boxes = placed.map(toBox);
  // Where tables of several domains are mixed already, that cannot be avoided.
  const otherBoxes = placed.filter((entity) => !mates.includes(entity)).map(toBox)
    .filter((other) => !overlaps(other, withFrame(domainBox)));
  return mateBoxes
    .flatMap(({ left, top, right, bottom }) => [{ x: right + CARD_GAP_X, y: top }, { x: left, y: bottom + CARD_GAP_Y }])
    .map((position) => {
      const box = toBox({ ...table, position });
      return { position, box, grown: surround(domainBox, box) };
    })
    .sort((a, b) => getSize(a.grown) - getSize(b.grown) || getArea(a.grown) - getArea(b.grown))
    .find(({ box, grown }) =>
      !boxes.some((other) => overlaps(other, box)) && !otherBoxes.some((other) => overlaps(other, withFrame(grown))))
    ?.position;
}
