import { recalcEntityDimensions } from "../canvas/measure";
import { layoutByDomain } from "../core/layout/domain";
import type { ERDSchema } from "../core/model/types";
import { createEcommerceSample } from "../core/samples/ecommerce";

/** The built-in sample, measured and arranged. The same tables end up in the same places every time. */
export function createArrangedSample(): ERDSchema {
  const sample = createEcommerceSample();
  return { ...sample, entities: layoutByDomain(sample.entities.map(recalcEntityDimensions), sample.relations) };
}
