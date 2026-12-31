import type { Fact } from "../lib/judges";
import { compare } from "../lib/judges";
import { draw, type Drawing, type DrawnRelation, type DrawnTable, type End } from "../product/export";
import { letters, type Format, type Target } from "./targets";

/** A small diagram of the catalogue. */
export interface Cell {
  title: string;
  drawing: Drawing;
  /** The same in pieces, to say which of them is at fault. */
  pieces?: Cell[];
}

/** What a database makes of a name: PostgreSQL ignores capitals outside of quotes, and cuts at 63 bytes. */
export function getStoredName({ name, isUnquoted }: { name: string; isUnquoted?: boolean }, format: Format): string {
  if (format !== "postgresql") return name;
  const folded = isUnquoted ? name.replace(/[A-Z]+/g, (capitals) => capitals.toLowerCase()) : name;
  return new TextDecoder().decode(Buffer.from(folded).subarray(0, 63)).replace(/\uFFFD$/, "");
}

/** The app makes these from equal column names, and nobody has confirmed them, so no export may present them as a fact. */
export const isGuess = ({ source, cardinality, onDelete, onUpdate }: DrawnRelation): boolean =>
  source === "inferred" && cardinality === "N:1" && !onDelete && !onUpdate;

/** The N side holds the key. In a pair of equals it is the one that refers to a key. */
export function getChildAndParent({ tables }: Drawing, { from, to, cardinality }: DrawnRelation): [child: End, parent: End] {
  const isKey = ([table, column]: End) => tables[table].key?.join() === String(column);
  const isTurned = cardinality === "1:N" || (cardinality === "1:1" && isKey(from) && !isKey(to));
  return isTurned ? [to, from] : [from, to];
}

interface Expected {
  facts: string[];
  /** Pairs of columns that a comment has to name, because the format has no way to say how they belong together. */
  mentions: [End, End][];
}

/** What a reader of the format has to find in the export, by the drawing alone. */
export function expect({ tables, relations }: Drawing, format: Format): Expected {
  const isSQL = format === "postgresql" || format === "mysql";
  const table = (place: number) => getStoredName(tables[place], format);
  const column = ([place, index]: End) => getStoredName(tables[place].columns[index], format);
  const note = (text: string | undefined) => (text ? ` -- ${text}` : "");

  const facts = tables.flatMap(({ comment, columns, key = [] }, place) => [
    `table ${table(place)}${format === "mermaid" ? "" : note(comment)}`,
    ...columns.map((drawn, index) => {
      const start = `column ${table(place)}.${column([place, index])} #${index + 1}`;
      if (format === "mermaid") {
        const isChild = relations.some((relation) => getChildAndParent({ tables, relations }, relation)[0].join() === `${place},${index}`);
        return `${start} ${[key.includes(index) && "PK", isChild && "FK", drawn.isUnique && key.join() !== String(index) && "UK"].filter(Boolean).join()}${note(drawn.comment)}`;
      }
      const isCounter = drawn.isCounter || (isSQL && /^\s*(small|big)?serial[248]?\s*$/i.test(drawn.type));
      const isRequired = drawn.isRequired || key.includes(index) || (isSQL && isCounter);
      const hasDefault = drawn.defaultValue !== undefined && !/^\s*(\(?null\)?)?\s*$/i.test(drawn.defaultValue);
      return `${start}${isRequired ? " not null" : ""}${isCounter ? " counts up" : ""}${note(drawn.comment)}${hasDefault ? " (has a default)" : ""}`;
    }),
    ...(key.length && format !== "mermaid" ? [`primary key ${table(place)} (${key.map((index) => column([place, index])).join(", ")})`] : []),
    ...columns.flatMap(({ isUnique }, index) => (isUnique && format !== "mermaid" && key.join() !== String(index) ? [`unique ${table(place)} (${column([place, index])})`] : [])),
  ]);

  const mentions: Expected["mentions"] = [];
  const settled = new Set(relations.filter((relation) => !isGuess(relation)).flatMap(({ from, to }) => [`${from}-${to}`, `${to}-${from}`]));
  for (const relation of relations) {
    const { from, to, cardinality, onDelete, onUpdate } = relation;
    if (isGuess(relation) || (isSQL && cardinality === "N:M")) {
      if (!settled.has(`${from}-${to}`) || cardinality === "N:M") mentions.push([from, to]);
      continue;
    }
    const actions = [["delete", onDelete], ["update", onUpdate]]
      .map(([event, action]) => (action && !(isSQL && action === "NO ACTION") ? ` on ${event} ${action.toLowerCase()}` : "")).join("");
    if (isSQL) {
      const [child, parent] = getChildAndParent({ tables, relations }, relation);
      facts.push(`foreign key ${table(child[0])} (${column(child)}) to ${table(parent[0])} (${column(parent)})${actions}`);
      if (cardinality === "1:1" && tables[child[0]].key?.join() !== String(child[1])) facts.push(`unique ${table(child[0])} (${column(child)})`);
    } else {
      const ends = [from, to].map((end, index) =>
        `${table(end[0])}${format === "dbml" ? ` (${column(end)})` : ""} ${cardinality.split(":")[index] === "1" ? "one" : "many"}`);
      facts.push(`relation ${ends.sort().join(" to ")}${format === "dbml" ? actions : ""}`);
    }
  }
  // The databases are asked for foreign keys and unique columns, and not how often they have them.
  return { facts: isSQL ? [...new Set(facts)] : facts, mentions };
}

function merge(cells: readonly Cell[]): Drawing {
  const tables: DrawnTable[] = [];
  const relations: DrawnRelation[] = [];
  for (const { drawing } of cells) {
    const shift = ([table, column]: End): End => [table + tables.length, column];
    relations.push(...drawing.relations.map((relation) => ({ ...relation, from: shift(relation.from), to: shift(relation.to) })));
    tables.push(...drawing.tables);
  }
  return { tables, relations };
}

/** Whether a line has a name on its own, and not as a part of another name. */
export function hasWord(line: string, name: string): boolean {
  const at = line.indexOf(name);
  return at >= 0 && (!/^[\p{L}\p{N}_]/u.test(line.slice(at + name.length)) && !/[\p{L}\p{N}_]$/u.test(line.slice(0, at)) || hasWord(line.slice(at + 1), name));
}

/** Each comment line, with the line that follows the comment, since a comment is about what it stands above. */
function readNotes(text: string): string[] {
  const lines = text.split("\n");
  const isComment = (line: string) => /^\s*(--|\/\/|%%)/.test(line);
  return lines.flatMap((line, index) => (isComment(line) ? [`${line}\n${lines.slice(index).find((next) => next && !isComment(next)) ?? ""}`] : []));
}

export interface Options {
  /** White space and control characters do not count, for texts that a format cannot hold as they are. */
  isLoose?: boolean;
}

/**
 * Exports all cells as one diagram and gives the problems of each. It gives null if the
 * reader refuses the text, or finds something that belongs to none of the cells.
 */
async function check(cells: readonly Cell[], target: Target, { isLoose }: Options): Promise<string[][] | null> {
  const plain = (text: string) => (isLoose ? text.replace(/[\s\p{Cc}]+/gu, "") : text.replace(/\r\n?/g, "\n"));
  const drawing = merge(cells);
  const schema = draw(drawing);
  const { text, withoutDefault } = target.write(schema);
  const actual = await target.read(text, drawing);
  const notes = readNotes(text);
  const selected = await target.select?.(schema);

  const owners = new Map(cells.flatMap((cell, index) => cell.drawing.tables.map((table) => [plain(getStoredName(table, target.format)), index] as const)));
  const longest = [...owners.keys()].sort((a, b) => b.length - a.length);
  const factsByCell = cells.map((): Fact[] => []);
  for (const { fact } of actual) {
    const about = plain(fact).replace(plain("primary key "), "").replace(plain("foreign key "), "").replace(plain(/^\w+ /.exec(fact)![0]), "");
    const owner = cells.length === 1 ? 0 : owners.get(longest.find((name) => about.startsWith(name) && (isLoose || /^($|[ .])/.test(about.slice(name.length)))) ?? "");
    if (owner === undefined) return null;
    factsByCell[owner].push({ fact: plain(fact), detail: "" });
  }

  const left = new Set(withoutDefault.map(({ table, column }) => `${table}\n${column}`));
  let place = 0;
  return cells.map((cell, index) => {
    const tables = cell.drawing.tables.map((table) => ({
      ...table, columns: table.columns.map((column) => (left.has(`${table.name}\n${column.name}`) ? { ...column, defaultValue: undefined } : column)),
    }));
    const { facts, mentions } = expect({ ...cell.drawing, tables }, target.format);
    const nameOf = ([table, column]: End) => [tables[table].name, tables[table].columns[column].name];
    // A comment can write an unusual name in the way that the format needs, as long as one recognises it.
    const plainest = (name: string) => letters(name).toLowerCase();
    const has = (line: string, name: string) => hasWord(line, name) || (!/^[A-Za-z]\w*$/.test(name) && plainest(line).includes(plainest(name)));
    const naming = (names: string[]) => (line: string) => names.every((name) => has(line, name));
    const pairs = mentions.map((ends) => ends.flatMap(nameOf));
    // What a comment says about a guess is no reason for anything else.
    const reasons = notes.filter((line) => !pairs.some((names) => naming(names)(line)));
    const isExplained = (problem: string) => tables.some((table) => table.columns.some((column, index) => {
      if (problem === `+ ${plain(`unique ${table.name} (${column.name})`)}`) return table.key?.join() === String(index); // as each key is
      const isAbout = [`${table.name}.${column.name} #`, `${table.name} (${column.name})`].some((name) => problem.includes(plain(name)));
      return isAbout && reasons.some(naming([table.name, column.name]));
    }));
    const problems = compare(facts.map((fact) => ({ fact: plain(fact), detail: "" })), factsByCell[index]).filter((problem) => !isExplained(problem));
    for (const names of pairs) if (!notes.some(naming(names))) problems.push(`! not a word about ${names.slice(0, 2).join(".")} and ${names.slice(2).join(".")}`);
    for (const table of tables) {
      const names = selected?.[place++];
      const drawn = table.columns.map((column) => getStoredName(column, target.format));
      if (selected && !names) problems.push(`! the query of ${table.name} does not run`);
      else if (names && plain(names.join("\n")) !== plain(drawn.join("\n"))) problems.push(`! the query of ${table.name} gives ${names.join()}`);
    }
    return problems;
  });
}

/** So many small diagrams make a large one. */
const TOGETHER = 50;

interface Found {
  title: string;
  problems: string[];
}

async function search(cells: readonly Cell[], target: Target, options: Options): Promise<Found[]> {
  let refusal = "";
  const problems = await check(cells, target, options).catch((error: Error & { code?: string; errno?: number; fatal?: boolean }) => {
    if (error.fatal) throw error; // the connection is gone, and that is no answer
    // The driver has no name for the newest errors of MySQL, only their number.
    const reason = error.code ?? error.errno;
    refusal = `REFUSED${reason === undefined ? "" : ` (${reason})`}`;
    return null;
  });
  if (!problems && cells.length > 1) {
    const middle = cells.length >> 1;
    return [...await search(cells.slice(0, middle), target, options), ...await search(cells.slice(middle), target, options)];
  }
  const found: Found[] = [];
  for (const [index, { title, pieces }] of cells.entries()) {
    const own = problems?.[index] ?? [refusal];
    if (own.length === 0) continue;
    const alone = pieces ? await search(pieces, target, options) : [];
    found.push(...(alone.length > 0 ? alone : [{ title, problems: own }]));
  }
  return found;
}

/** Shows what cannot be seen, cuts what is long, and leaves out the numbers that only tell the tables of a topic apart. */
const print = (problem: string) => problem
  .replace(/[\p{Cc}\u2028\u2029\ufeff]/gu, (sign) => JSON.stringify(sign).slice(1, -1))
  .replace(/(?<=\p{L})(?:_\d+)+(?![\p{L}\p{N}_])/gu, "").replace(/([^\s.()]{24})[^\s.()]{16,}/gu, "$1…");

/**
 * Law: the reader of the format takes the export of any diagram, and finds every table,
 * column, key, relation and comment of it, and nothing else. What the format cannot
 * hold is named in a comment.
 *
 * Many cells are one diagram, which is cut in halves until the cells at fault are alone.
 * Gives one entry for each set of problems, with all cells that have it.
 */
export async function findProblems(cells: readonly Cell[], target: Target, options: Options = {}): Promise<string[]> {
  const titles = new Map<string, string[]>();
  for (let start = 0; start < cells.length; start += TOGETHER) {
    for (const { title, problems } of await search(cells.slice(start, start + TOGETHER), target, options)) {
      const text = problems.map((problem) => `    ${print(problem)}`).join("\n");
      titles.set(text, [...titles.get(text) ?? [], title]);
    }
  }
  return [...titles].map(([problems, own]) => [...own, problems].join("\n"));
}
