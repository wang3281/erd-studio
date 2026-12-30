import { REFERENTIAL_ACTIONS, type Cardinality, type DrawnColumn, type Drawing, type DrawnRelation, type DrawnTable, type RelationSource } from "../product/export";
import type { Cell } from "./facts";

/**
 * The catalogue of diagrams: products of small sets of what a person can draw, type or
 * import. Each function gives cells for one topic. Names of tables are different in all
 * cells of a topic, unless the topic is names.
 */
export function product<T extends readonly (readonly unknown[])[]>(...sets: T): { -readonly [I in keyof T]: T[I][number] }[] {
  return sets.reduce<unknown[][]>((all, set) => all.flatMap((one) => set.map((item) => [...one, item])), [[]]) as never;
}

const id = (more: Partial<DrawnColumn> = {}): DrawnColumn => ({ name: "id", type: "integer", ...more });
const link = (from: DrawnRelation["from"], to: DrawnRelation["to"], more: Partial<DrawnRelation> = {}): DrawnRelation =>
  ({ from, to, cardinality: "N:1", source: "manual", ...more });
const long = (length: number, end = "") => "customer_order_line_item_history_".repeat(10).slice(0, length - end.length) + end;

/** What the two diagram languages give a meaning, by their manuals, and what every object of JavaScript has. */
export const WORDS = [
  ..."erDiagram PK FK UK one or zero more many only to optionally u style classDef class direction TB BT LR RL subgraph end title accTitle accDescr".split(" "),
  ..."Table TableGroup TablePartial Enum Ref Project Note Indexes Checks Records pk primary key null not unique increment default note headercolor as delete update cascade restrict set no action name type btree hash true false".split(" "),
  ...Object.getOwnPropertyNames(Object.prototype),
];

/** Names by the kinds of characters that they have, where these stand, and by length. */
export const NAMES: string[] = [
  ...product([" ", ".", "-", "$", "#", "@", "%", "&", "/", "\\", "'", '"', "`", ";", ":", ",", "?", "!", "*", "+", "=", "|", "~", "^", "<>", "()", "[]", "{}"], ["a{}b", "{}ab", "ab{}"])
    .map(([sign, form]) => form.replace("{}", () => sign)),
  "a__b", "_a", "__", "a--b", "a''b", 'a""b', "a``b", "1", "2020_sales", "3d", "1e5", "0x1F", "-", "-1",
  "주문", "주문 내역", "주문_items", "고객ID", "회원2", "2024년", "café", "ÉTÉ", "ñ", "straße", "İstanbul", "Заказ", "παραγγελία", "注文", "طلب", "ก่อน", "𠮷野家", "🛒", "order🛒", "e\u0301", "a\u00a0b", "a\u200bb",
  "Orders", "OrderItems", "ORDERS", "orderItems", "", " ",
  ...[1, 2, 30, 62, 63, 64, 65, 128, 300].map((length) => long(length)), ...[20, 21, 22, 64, 65].map((length) => "주문".repeat(length).slice(0, length)),
];

/** One name for a table and its key, to which another column refers. A third one only seems to, so that the name stands in a comment too. */
export function drawName(name: string, isUnquoted = false): Cell {
  return {
    title: `${JSON.stringify(name.length > 40 ? `${name.slice(0, 20)}… (${name.length} characters)` : name)}${isUnquoted ? " without quotes" : ""}`,
    drawing: {
      tables: [{ name, isUnquoted, columns: [{ name, isUnquoted, type: "integer" }, { name: "refers", type: "integer" }, { name: "guessed", type: "integer" }], key: [0] }],
      relations: [link([0, 1], [0, 0]), link([0, 2], [0, 0], { source: "inferred" })],
    },
  };
}

/** Many names as the columns of one table. The spellings stand in tables of their own, because MySQL ignores capitals in names of columns. */
export function drawColumns(names: readonly string[]): Cell[] {
  const capital = (word: string) => word[0].toUpperCase() + word.slice(1).toLowerCase();
  const spellings: [string, (word: string) => string, boolean][] = [
    ["small", (word) => word.toLowerCase(), false], ["capital", capital, false], ["unquoted", capital, true], ["large", (word) => word.toUpperCase(), true],
  ];
  return spellings.flatMap(([spelling, spell, isUnquoted]) => {
    const words = [...new Set(names.map(spell))];
    return Array.from({ length: Math.ceil(words.length / 100) }, (_, part): Cell => {
      const own = words.slice(part * 100, (part + 1) * 100);
      const toCell = (columns: string[], name: string): Cell => ({
        title: columns.length === 1 ? `column ${columns[0]}, ${spelling}` : name,
        drawing: { tables: [{ name, columns: columns.map((word) => ({ name: word, isUnquoted, type: "integer" })) }], relations: [] },
      });
      return { ...toCell(own, `words_${spelling}_${part}`), pieces: own.map((word, index) => toCell([word], `word_${spelling}_${part}_${index}`)) };
    });
  });
}

/** Names that are the same up to their last character, or but for their capitals. */
export function drawTwins(): Cell[] {
  const pairs = [
    ...[30, 50, 58, 60, 62, 63, 64, 65, 66, 70].map((length) => [`${length} characters, the last one differs`, long(length, "a"), long(length, "b")]),
    ["only the capitals differ", "Twin", "twin"], ["the end is a number", "twin_2", "twin_3"], ["a sign and a line", "twin-x", "twin_x"], ["equal", "twins", "twins"],
    ["only the capitals differ, without quotes", "Plain", "plain"],
  ];
  return pairs.flatMap(([title, a, b], index): Cell[] => {
    const isUnquoted = title.endsWith("without quotes");
    return [
      {
        title: `two tables: ${title}`,
        drawing: {
          tables: [{ name: a, isUnquoted, columns: [id()], key: [0] }, { name: b, isUnquoted, columns: [id()], key: [0] }, { name: `both_${index}`, columns: [id(), id({ name: "other" })] }],
          relations: [link([2, 0], [0, 0]), link([2, 1], [1, 0])],
        },
      },
      {
        title: `two columns: ${title}`,
        drawing: {
          tables: [{ name: `target_${index}`, columns: [id()], key: [0] }, { name: long(60 - String(index).length, `_${index}`), columns: [id({ name: a, isUnquoted }), id({ name: b, isUnquoted })] }],
          relations: [link([1, 0], [0, 0]), link([1, 1], [0, 0])],
        },
      },
    ];
  }).concat(drawMeetings());
}

/** Names that the export or the database makes, where another one is already there. */
function drawMeetings(): Cell[] {
  const parent = (name: string): DrawnTable => ({ name, columns: [id()], key: [0] });
  const child = (name: string, ...columns: string[]): DrawnTable => ({ name, columns: columns.map((column) => id({ name: column })) });
  return [
    { title: "a_b and c, a and b_c", drawing: { tables: [parent("meet_p"), child("meet_a_b", "c"), child("meet_a", "b_c")], relations: [link([1, 0], [0, 0]), link([2, 0], [0, 0])] } },
    { title: "two relations whose names differ in capitals", drawing: { tables: [parent("capital_p"), child("capital_a", "x"), child("capital_b", "x")], relations: [link([1, 0], [0, 0], { name: "Capital_Own" }), link([2, 0], [0, 0], { name: "capital_own" })] } },
    { title: "a relation has the name that another one gets", drawing: { tables: [parent("taken_p"), child("taken_a", "x", "y")], relations: [link([1, 0], [0, 0]), link([1, 1], [0, 0], { name: "fk_taken_a_x" })] } },
    { title: "a relation has the name of a table", drawing: { tables: [parent("shared_p"), child("shared_a", "x")], relations: [link([1, 0], [0, 0], { name: "shared_a" })] } },
    { title: "a relation has the name of a unique column", drawing: { tables: [parent("both_p"), { ...child("both_a", "x"), columns: [id({ name: "x", isUnique: true })] }], relations: [link([1, 0], [0, 0], { name: "x" })] } },
    { title: "a column has the name of its table", drawing: { tables: [{ ...child("own_name", "own_name", "other"), key: [0] }], relations: [link([0, 1], [0, 0])] } },
  ];
}

/** Defaults of columns that have a second task. */
export function drawDefaults(): Cell[] {
  const tasks: Record<string, Partial<DrawnColumn>> = {
    "a plain column": {}, "a required column": { isRequired: true }, "a unique column": { isUnique: true }, "the key": {}, "a counter in the key": { isCounter: true }, "a counter": { isCounter: true }, "a column that refers to a key": {},
  };
  const defaults = ["null", "NULL", "(null)", "''", "", " ", "0", "1", "'1'", "(1)"];
  return product(Object.keys(tasks), ["integer", "varchar(20)"], defaults).flatMap(([task, type, defaultValue], index): Cell[] => (tasks[task].isCounter && type !== "integer" ? [] : [{
    title: `${JSON.stringify(defaultValue)} of ${task}, ${type}`,
    drawing: {
      tables: [
        { name: `default_${index}`, columns: [id({ name: "c", type, defaultValue, ...tasks[task] }), id()], key: task.includes("key") && !task.includes("refers") ? [0] : [1] },
        ...(task.includes("refers") ? [{ name: `default_parent_${index}`, columns: [id({ type })], key: [0] }] : []),
      ],
      relations: task.includes("refers") ? [link([0, 0], [1, 0], { onDelete: "SET NULL" })] : [],
    },
  }]));
}

/** Every key of up to three columns, with a counter or a UNIQUE column in and outside of it, and tables with hardly anything. */
export function drawKeys(): Cell[] {
  const letters = "abc";
  const say = (columns: readonly number[]) => (columns.length ? columns.map((column) => letters[column]).join(", ") : "none");
  const keys = [[], [0], [1], [2], [0, 1], [1, 0], [2, 0], [1, 2], [0, 1, 2], [2, 1, 0], [1, 2, 0]];
  const cells = product(keys, [[], [0], [1], [0, 1]], [[], [0], [1, 2]]).map(([key, counters, unique], index): Cell => ({
    title: `key ${say(key)}; counter ${say(counters)}; unique ${say(unique)}`,
    drawing: {
      tables: [{
        name: `keys_${index}`, key: [...key],
        columns: [...letters].map((name, place) => id({ name, isCounter: counters.includes(place as never), isUnique: unique.includes(place as never), isRequired: key.includes(place as never) })),
      }],
      relations: [],
    },
  }));
  const many = (count: number, type: string) => Array.from({ length: count }, (_, index) => id({ name: `c${index}`, type }));
  const small: [string, DrawnTable[]][] = [
    ["a table without columns", [{ name: "empty", columns: [] }]],
    ["a table without columns, with a comment", [{ name: "empty_told", comment: "Nothing yet", columns: [] }]],
    ["a table with one column", [{ name: "single", columns: [id()] }]],
    ["a table with 20 columns of 1000 characters", [{ name: "broad", columns: many(20, "varchar(1000)") }]],
    ...[16, 17, 32, 33].map((count): [string, DrawnTable[]] => [`a key of ${count} columns`, [{ name: `key_of_${count}`, columns: many(count, "integer"), key: many(count, "").map((_, place) => place) }]]),
    ...[64, 65].map((count): [string, DrawnTable[]] => [`${count} unique columns`, [{ name: `unique_${count}`, columns: many(count, "integer").map((column) => ({ ...column, isUnique: true })) }]]),
    ["two empty tables", [{ name: "empty_1", columns: [] }, { name: "empty_2", columns: [] }]],
  ];
  return [...cells, ...small.map(([title, tables]) => ({ title, drawing: { tables, relations: [] } }))];
}

const SOURCES: RelationSource[] = ["manual", "ddl", "ai", "inferred"];
const CARDINALITIES: Cardinality[] = ["1:1", "1:N", "N:1", "N:M"];
/** Tables whose column `id` can be found by a key of some kind, or not. */
const PARENTS: Record<string, Omit<DrawnTable, "name">> = {
  "the key": { columns: [id(), id({ name: "other" })], key: [0] },
  "a unique column": { columns: [id({ isUnique: true }), id({ name: "other" })], key: [1] },
  "the first column of a key": { columns: [id(), id({ name: "other" })], key: [0, 1] },
  "the second column of a key": { columns: [id(), id({ name: "other" })], key: [1, 0] },
  "a column without a key": { columns: [id(), id({ name: "other" })], key: [1] },
};

/** Relations of each kind between two columns, drawn from either side, and with every pair of actions. */
export function drawRelations(): Cell[] {
  const kinds = product(Object.keys(PARENTS), SOURCES, CARDINALITIES, ["another table", "the same table"])
    // One source that is a fact and the one that is a guess are enough where the key is not the usual one.
    .filter(([parent, source]) => parent === "the key" || source === "ddl" || source === "inferred").map(([parent, source, cardinality, place], index): Cell => {
    const child = id({ name: `child_id` });
    const isSelf = place === "the same table";
    const tables: DrawnTable[] = isSelf
      ? [{ name: `rel_${index}`, ...PARENTS[parent], columns: [...PARENTS[parent].columns, child] }]
      : [{ name: `rel_${index}`, ...PARENTS[parent] }, { name: `rel_child_${index}`, columns: [id(), child], key: [0] }];
    const ends: [DrawnRelation["from"], DrawnRelation["to"]] = [isSelf ? [0, 2] : [1, 1], [0, 0]];
    if (cardinality === "1:N") ends.reverse();
    return { title: `${cardinality} ${source} to ${parent} of ${place}`, drawing: { tables, relations: [link(...ends, { cardinality, source })] } };
  });
  const actions = product(["can be empty", "is required", "is the key"], ["manual", "inferred"] as const, [undefined, ...REFERENTIAL_ACTIONS], [undefined, ...REFERENTIAL_ACTIONS])
    .filter(([child, source, onDelete, onUpdate]) => (source === "manual" && child === "can be empty") || !onDelete !== !onUpdate)
    .map(([child, source, onDelete, onUpdate], index): Cell => ({
      title: `on delete ${onDelete ?? "-"}, on update ${onUpdate ?? "-"}, ${source}, the column ${child}`,
      drawing: {
        tables: [
          { name: `act_${index}`, columns: [id()], key: [0] },
          { name: `act_child_${index}`, columns: [id({ name: "parent_id", isRequired: child !== "can be empty" })], key: child === "is the key" ? [0] : [] },
        ],
        relations: [link([1, 0], [0, 0], { onDelete, onUpdate, source })],
      },
    }));
  // The same two columns twice, two parents of one column, and a circle.
  const shapes: Record<string, (first: Partial<DrawnRelation>, second: Partial<DrawnRelation>) => DrawnRelation[]> = {
    "the same columns twice": (first, second) => [link([1, 1], [0, 0], first), link([1, 1], [0, 0], second)],
    "drawn from both ends": (first, second) => [link([1, 1], [0, 0], first), link([0, 0], [1, 1], { cardinality: "1:N", ...second })],
    "two parents of a column": (first, second) => [link([1, 1], [0, 0], first), link([1, 1], [2, 0], second)],
    "a circle": (first, second) => [link([1, 1], [0, 0], first), link([0, 1], [1, 0], second)],
    "a column to itself": (first) => [link([0, 0], [0, 0], first)],
  };
  const several = product(["", ", with equal names"], Object.keys(shapes), SOURCES, SOURCES)
    .filter(([name, shape, first, second]) => first === second || !(name || shape === "a column to itself"))
    .map(([name, shape, first, second], index): Cell => {
      const relations = shapes[shape]({ source: first, ...(name && { name: `own_${index}` }) }, { source: second, ...(name && { name: `own_${index}` }) });
      const tables = ["a", "b", "c"].slice(0, 1 + Math.max(...relations.flatMap(({ from, to }) => [from[0], to[0]])))
        .map((letter): DrawnTable => ({ name: `more_${letter}_${index}`, columns: [id(), id({ name: "ref" })], key: [0] }));
      return { title: `${shape}, ${first} and ${second}${name}`, drawing: { tables, relations } };
    });
  return [...kinds, ...actions, ...several];
}

export const SIGNS = [
  "'", '"', "`", "\\", "\\'", '\\"', "''", '""', "'''", "```", "]", "}", ")", "[", "{", "(", ";", ":", ",", "--", "/*", "*/", "//", "#", "%", "%%", "%%{", "}%%",
  "$$", "$1", "$&", "\0", "\b", "\x1a", "\x1b", "\x7f", "\n", "\r", "\r\n", "\t", "\v", "\f", "\u0085", "\u2028", "\u2029", "\ufeff", "<br>", "&quot;", "~", "?", "|", "=>",
];
const CLOSERS = ["'", '"', "`", "\\'", "''", ")", "]", "}", "\n", "*/", "'''", "$$"];
/** Statements of each format, after which something harmless follows. */
const STATEMENTS = [
  "); drop table neighbour; --", "; create table evil (id integer); --", "\n}\nTable evil {\n  id int\n}\n//", "]\n}\nRef: neighbour.id > neighbour.id\n//",
  "\n  }\n  evil {\n    int id\n  }\n", "\ndirection LR\n", "\n%%{init: {\"theme\": \"dark\"}}%%\n", "\nneighbour ||--|| neighbour : evil\n",
];

/** Texts that end the text around them, in any of the formats, alone or with a statement behind them. */
export const TEXTS: string[] = [
  ...product(SIGNS, ["a{}b", "{}ab", "ab{}", "a{0}{0}b"]).map(([sign, form]) => form.replace(/\{0?\}/g, () => sign)),
  ...product(CLOSERS, STATEMENTS).map(([closer, statement]) => `a${closer}${statement}`),
];

/** One text at every place that takes one. */
export function drawText(text: string, index: number): Cell {
  // No database has a name that ends with a space. That is one of the names above.
  const name = /\s$/.test(text) ? `${text}z` : text;
  const places: [string, Drawing][] = [
    ["name of a table", { tables: [{ name: `name_${index} ${name}`, columns: [id()] }], relations: [] }],
    ["comment of a table", { tables: [{ name: `told_${index}`, comment: text, columns: [id()] }], relations: [] }],
    ["name of a table in a comment", { tables: [{ name: `guess_${index} ${name}`, columns: [id(), id({ name: "refers" })], key: [0] }], relations: [link([0, 1], [0, 0], { source: "inferred" })] }],
    ["name of a column", { tables: [{ name: `column_${index}`, columns: [id(), id({ name: `c ${name}` })] }], relations: [] }],
    ["type", { tables: [{ name: `type_${index}`, columns: [id(), id({ name: "c", type: `int ${text}` })] }], relations: [] }],
    ["type with a parameter", { tables: [{ name: `param_${index}`, columns: [id(), id({ name: "c", type: `varchar(${text})` })] }], relations: [] }],
    ["value of an enum", { tables: [{ name: `enum_${index}`, columns: [id(), id({ name: "c", type: `enum('${text}')` })] }], relations: [] }],
    ["default", { tables: [{ name: `default_${index}`, columns: [id(), id({ name: "c", type: "varchar(200)", defaultValue: text })] }], relations: [] }],
    ["default in quotes", { tables: [{ name: `quoted_${index}`, columns: [id(), id({ name: "c", type: "varchar(200)", defaultValue: `'${text}'` })] }], relations: [] }],
    ["comment of a column", { tables: [{ name: `note_${index}`, columns: [id(), id({ name: "c", comment: text })] }], relations: [] }],
    ["name of a relation", {
      tables: [{ name: `parent_${index}`, columns: [id()], key: [0] }, { name: `child_${index}`, columns: [id()] }], relations: [link([1, 0], [0, 0], { name: `r ${name}` })],
    }],
  ];
  const pieces = places.map(([place, drawing]) => ({ title: `${place}: ${JSON.stringify(text)}`, drawing }));
  // All places at once need only one table.
  const columns = places.slice(3, 10).map(([, { tables: [{ columns: [, column] }] }], place) => ({ ...column, ...(place > 0 && { name: `c${place}` }) }));
  const tables: DrawnTable[] = [{ name: `t_${index} ${name}`, comment: text, columns: [id(), ...columns, id({ name: "refers" }), id({ name: "guessed" })], key: [0] }];
  const relations = [link([0, columns.length + 1], [0, 0], { name: `r${index} ${name}` }), link([0, columns.length + 2], [0, 0], { source: "inferred" })];
  return { title: JSON.stringify(text), drawing: { tables, relations }, pieces };
}

/** Comments that a person writes, and long ones. */
export function drawComments(): Cell[] {
  const texts = {
    "a line break": "First line\nsecond line", "a line break of Windows": "First line\r\nsecond line", "an empty line": "One\n\ntwo", "a tab": "a\tb",
    "a space at the end": "a ", "several spaces": "a   b", "Korean": "회원 상태 (활성/탈퇴)", "an emoji": "Cart 🛒", "a quote": "The user's \"own\" `name`", "a path": "C:\\new\\table",
    "255 characters": "x".repeat(255), "1024 characters": "x".repeat(1024), "1025 characters": "x".repeat(1025), "2048 characters": "x".repeat(2048), "2049 characters": "x".repeat(2049),
  };
  return Object.entries(texts).flatMap(([title, comment], index): Cell[] => [
    { title: `comment of a table: ${title}`, drawing: { tables: [{ name: `told_${index}`, comment, columns: [id()] }], relations: [] } },
    { title: `comment of a column: ${title}`, drawing: { tables: [{ name: `noted_${index}`, columns: [id({ comment })] }], relations: [] } },
  ]);
}
