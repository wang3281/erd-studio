import { createRandom } from "../lib/random";
import { LAYOUTS, measureTable, type Cardinality, type Column, type Diagram, type EntityStatus, type Relation, type Table } from "../product/canvas";
import { installCanvas } from "./recorder";

export const canvases = installCanvas();

/** Which table refers to which, by their numbers. */
export const SHAPES: Record<string, (count: number, random: ReturnType<typeof createRandom>) => [from: number, to: number][]> = {
  "no relations": () => [],
  chain: (count) => range(count - 1).map((i) => [i + 1, i]),
  star: (count) => range(count - 1).map((i) => [i + 1, 0]),
  tree: (count) => range(count - 1).map((i) => [i + 1, i >> 1]),
  ring: (count) => range(count).map((i) => [i, (i + 1) % count]),
  "rings that share tables": (count) => range(count).flatMap((i) => [[i, (i + 1) % count], [i, (i + 3) % count]]),
  layers: (count) => range(count).flatMap((i) => range(5).map((k): [number, number] => [i, i - 5 - (i % 5) + k])).filter(([, to]) => to >= 0),
  "each to the five before it": (count) => range(count).flatMap((i) => range(Math.min(5, i)).map((k): [number, number] => [i, i - 1 - k])),
  "each with itself": (count) => range(count).map((i) => [i, i]),
  "several between the same two": (count) => range(count - 1).flatMap((i) => range(4).map((): [number, number] => [i + 1, i - (i % 2)])),
  "in both directions": (count) => range(count - 1).flatMap((i) => [[i + 1, i], [i, i + 1]]),
  random: (count, random) => (count === 0 ? [] : range(count * 2).map(() => [random.below(count), random.below(count)])),
};

export const range = (count: number): number[] => Array.from({ length: Math.max(0, count) }, (_, i) => i);

const WORDS = ["user", "order", "item", "product", "payment", "address", "log", "price", "stock", "parcel", "review", "coupon", "token", "ledger"];

/** Kinds of names, each made from a number so that all are different. */
export const NAMES: Record<string, (i: number) => string> = {
  short: (i) => `t${i}`,
  usual: (i) => `${WORDS[i % 14]}_${WORDS[(i * 5 + 3) % 14]}s${i}`,
  "of three words": (i) => `${WORDS[(i * 3) % 14]}_${WORDS[(i + 4) % 14]}_${WORDS[(i * 9 + 1) % 14]}_${i}`,
  "in capitals": (i) => `TB${WORDS[i % 14].toUpperCase()}HISTORY${i}`,
  Korean: (i) => `주문결제이력${i}`,
  "with emoji": (i) => `📦parcel🚚${i}`,
  "with spaces and signs": (i) => `"my" <table> & ${i} %, 'x'`,
  // PostgreSQL cuts a name off after 63 bytes.
  "as long as a database allows": (i) => `${"very_long_name_of_a_table_".repeat(3).slice(0, 60)}${i}`.slice(-63),
  "long and without a break": (i) => `${"abcdefghij".repeat(6)}${i}`,
};

const TYPES = ["bigint", "varchar(255)", "timestamp with time zone", "numeric(12,2)", "enum('a','b','c')", "text", "json"];
const STATUSES: (EntityStatus | undefined)[] = [undefined, undefined, "new", "existing", "modified", "deprecated"];
const COLORS = [undefined, undefined, "#FACC15", "#111827", "#808080", "red"];
export const CARDINALITIES: Cardinality[] = ["1:1", "1:N", "N:1", "N:M"];
export const SOURCES: Relation["source"][] = ["ddl", "manual", "inferred", "ai"];

export interface Recipe {
  tables: number;
  shape: string;
  /** The most columns that a table gets. */
  columns?: number;
  seed?: number;
  /** How the tables are put in their places. The default is what the button of the app does. */
  layout?: string;
  /** Kinds of table names, or all of them. */
  names?: string[];
  cardinalities?: readonly Cardinality[];
  sources?: readonly Relation["source"][];
  domains?: readonly (string | undefined)[];
}

/** A diagram whose tables and columns differ in all that a card can show. */
export function makeDiagram({
  tables, shape, columns = 8, seed = 1, layout = "by domain", names = Object.keys(NAMES), cardinalities = CARDINALITIES, sources = SOURCES,
  domains = [undefined, "주문/결제", "etc", "A domain with a rather long name", "b"],
}: Recipe): Diagram {
  const random = createRandom(seed);
  const entities = range(tables).map((i) => {
    const name = NAMES[random.pick(names)](i);
    const comment = random.pick([undefined, "주문 상세", "Everything that a customer has ordered, paid and sent back"]);
    const column = (k: number): Column => ({
      id: `${i}.${k}`,
      name: k === 0 ? "id" : NAMES[random.pick(names)](k + tables),
      type: random.pick(TYPES),
      nullable: random.below(2) === 0,
      isPrimaryKey: k === 0,
      isForeignKey: false,
      isUnique: random.below(5) === 0,
      comment: random.pick([undefined, undefined, "상태", "What it is for"]),
    });
    return {
      id: `${i}`, name, comment, status: random.pick(STATUSES), headerColor: random.pick(COLORS),
      domain: random.pick(domains),
      columns: range(random.pick([0, 1, 2, 3, columns >> 1, columns])).map(column),
      position: { x: 0, y: 0 }, width: 0, height: 0,
    };
  });
  const relations = SHAPES[shape](tables, random).map(([from, to], i): Relation => {
    const [child, parent] = [entities[from], entities[to]];
    for (const { id, columns: own } of [parent, child]) {
      if (own.length === 0) own.push({ id: `${id}.0`, name: "id", type: "bigint", nullable: false, isPrimaryKey: true, isForeignKey: false });
    }
    // A key that refers to another table is a column of its own, as in most databases.
    if (child.columns.length === 1) child.columns.push({ id: `${from}.1`, name: `f${i}`, type: "bigint", nullable: true, isPrimaryKey: false, isForeignKey: true });
    const key = child.columns[1 + random.below(child.columns.length - 1)];
    key.isForeignKey = true;
    const [cardinality, source] = [random.pick(cardinalities), random.pick(sources)];
    // In `1:N` the side that is written first is the one that is referred to.
    const ends = cardinality === "1:N" ? [parent.id, parent.columns[0].id, child.id, key.id] : [child.id, key.id, parent.id, parent.columns[0].id];
    return { id: `r${i}`, sourceEntityId: ends[0], sourceColumnId: ends[1], targetEntityId: ends[2], targetColumnId: ends[3], cardinality, source };
  });
  const measured = { entities: entities.map((table) => measureTable(table as Table)), relations };
  return { entities: LAYOUTS[layout].arrange(measured), relations };
}

/** Zoom levels from the smallest to the largest, close together where the canvas changes what it draws. */
export const ZOOMS = [0.1, 0.15, 0.17, 0.19, 0.25, 0.33, 0.4, 0.49, 0.5, 0.6, 0.67, 0.74, 0.75, 0.9, 1, 1.01, 1.25, 1.5, 2, 3];
