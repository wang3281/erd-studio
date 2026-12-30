import { existsSync, readFileSync } from "node:fs";
import { expect } from "vitest";
import { product, SIGNS } from "./drawings";
import { hasWord, type Cell } from "./facts";
import type { Target } from "./targets";
import { draw, read, type Drawing, type DrawnColumn, type DrawnRelation, type DrawnTable, type End, type SQLDialect } from "../product/export";
import { importSQL } from "../product/sql";
import { readCatalogue } from "../sql/catalogue";

/** A column as a script of one of the databases writes it. */
export interface Entry {
  type: string;
  value?: string;
  /** What a list calls the type, if the type repeats the value. */
  title?: string;
}

/** `<a|b>c` stands for ac and bc. */
const expand = (line: string): string[] => product(...line.split(/<((?:[^<>|]*\|)+[^<>|]*)>/).map((part, index) => (index % 2 ? part.split("|") : [part]))).map((parts) => parts.join(""));

function readSection(dialect: SQLDialect, section: string): string[] {
  const text = readFileSync(new URL(`manual/${dialect}.txt`, import.meta.url), "utf8");
  const lines = text.split(/^# /m).find((part) => part.startsWith(`${section}\n`))!.split("\n").slice(1);
  return lines.filter((line) => line && !line.startsWith("-- ")).flatMap(expand);
}

/** How the manual of the database writes a text. */
const quote = (text: string, dialect: SQLDialect): string =>
  `'${(dialect === "mysql" ? text.replaceAll("\\", "\\\\") : text).replaceAll("'", "''")}'`;

/** Texts that can stand between quotes, for defaults and for the values of an enum. */
const TEXTS = [...product(SIGNS, ["a{}b", "ab{}"]).map(([sign, form]) => form.replace("{}", () => sign)), "", "a, b", "(a)", "null", "주문 완료", "x".repeat(200)]
  .filter((text) => !text.includes("\0"));

/** The usual spelling of a type. Texts in it stay. */
export const toPlain = (type: string): string => type.replace(/'(?:[^']|'')*'|[^']+/g, (part) =>
  (part.startsWith("'") ? part : part.toLowerCase().replace(/ ?([(),]) ?/g, "$1").replace(/\)(?=\w)/g, ") ")));

export function readEntries(dialect: SQLDialect): Entry[] {
  const spellings = (type: string) => [type, type.toUpperCase().replace(/ ?\( ?/g, " ( ").replace(/ ?\)/g, " )").replace(/,/g, " , ")];
  // Whether a date can be read out of a random text is a matter of luck, and so is whether random bytes begin like a value of a list.
  const isLucky = (type: string, value: string) => /uuid|rand/.test(value) && (/date|time|bool|json/.test(type) || (value.includes("uuid_to_bin") && /^(enum|set)\b/.test(type)));
  return [
    ...readSection(dialect, "types").flatMap((type) => [...new Set(/['"]/.test(type) ? [type] : spellings(type))]).map((type) => ({ type })),
    ...product(readSection(dialect, "types with values"), readSection(dialect, "values")).filter(([type, value]) => !isLucky(type, value)).map(([type, value]) => ({ type, value })),
    ...TEXTS.map((text) => ({ type: "varchar(200)", value: quote(text, dialect) })),
    ...(dialect === "mysql" ? TEXTS.map((text) => ({ type: `enum(${quote(text, dialect)}, 'other')`, value: quote(text, dialect), title: "an enum with this value" })) : []),
  ];
}

/** The family of the import has a catalogue of scripts for each database that it reads. */
export const hasCatalogue = (dialect: SQLDialect): boolean => existsSync(new URL(`../sql/manual/${dialect}.txt`, import.meta.url));

/** The types and defaults of both databases as columns of a few tables. */
export function drawTypes(): Cell[] {
  const entries = (["postgresql", "mysql"] as const).flatMap((dialect): Entry[] => [
    ...readSection(dialect, "types").map((type) => ({ type })), ...readSection(dialect, "values").map((value) => ({ type: "text", value })),
  ]);
  const unique = [...new Map(entries.map((entry) => [`${entry.type} ${entry.value}`, entry])).values()];
  const toCell = (own: Entry[], index: number): Cell => {
    const { tables: [table], relations } = toDrawing([own]);
    const title = own.map(({ type, value }) => (value === undefined ? type : `default ${value}`)).join(", ");
    return { title, drawing: { tables: [{ ...table, name: `t_${index}` }], relations } };
  };
  return Array.from({ length: Math.ceil(unique.length / 40) }, (_, part) => {
    const own = unique.slice(part * 40, (part + 1) * 40);
    return { ...toCell(own, part), pieces: own.map((entry, index) => toCell([entry], index)) };
  });
}

/** What the import makes of the scripts that it knows: each table that is not like one before, with those that it refers to. */
export function drawScripts(): Cell[] {
  const seen = new Set<string>();
  return (["postgresql", "mysql"] as const).filter(hasCatalogue).flatMap(readCatalogue).flatMap(({ title, sql }, index) => {
    const { tables, relations } = read(importSQL(sql).schema);
    const texts = tables.map((table, place) => JSON.stringify([table, relations.filter(({ from, to }) => from[0] === place || to[0] === place)]));
    const kept = new Set(texts.flatMap((text, place) => (seen.has(text) ? [] : [place])));
    for (const { from, to } of relations) if (kept.has(from[0]) || kept.has(to[0])) kept.add(from[0]).add(to[0]);
    texts.forEach((text) => seen.add(text));
    if (kept.size === 0) return [];
    const places = [...kept].sort((a, b) => a - b);
    const move = ([table, column]: End): End => [places.indexOf(table), column];
    return [{
      title,
      drawing: {
        tables: places.map((place) => ({ ...tables[place], name: `${tables[place].name}_in_${index}` })),
        relations: relations.filter(({ from, to }) => kept.has(from[0]) && kept.has(to[0])).map((relation) => ({ ...relation, from: move(relation.from), to: move(relation.to) })),
      },
    }];
  });
}

/** What a database makes of a column, and what a new row gets in it. */
export interface Made {
  detail: string;
  value: string;
  /** The app says that it left something out or wrote something else. */
  isTold?: boolean;
}

/** Many columns are one table, but MySQL has one counter for a table. */
function toTables(entries: readonly Entry[]): Entry[][] {
  const tables: Entry[][] = [[]];
  for (const entry of entries) {
    if (/serial/i.test(entry.type)) tables.unshift([entry]);
    else if (tables.at(-1)!.length < 40) tables.at(-1)!.push(entry);
    else tables.push([entry]);
  }
  return tables.filter(({ length }) => length > 0);
}

/** Runs a script with the tables t0, t1, … that have the columns c0, c1, …, adds a row to each, and reads it. */
async function run(script: string, tables: readonly Entry[][], target: Target): Promise<Made[]> {
  const details = new Map((await target.read(script, { tables: [], relations: [] })).map(({ fact, detail }) => [fact.split(" #")[0], detail]));
  const made: Made[] = [];
  for (const [index, table] of tables.entries()) {
    const own = table.map((_, place) => details.get(`column t${index}.c${place}`) ?? expect.fail(`t${index}.c${place} is not there`));
    const asText = (detail: string, name: string) => {
      if (target.format === "postgresql") return /^money/.test(detail) ? `${name}::numeric::text` : `${name}::text`;
      if (/^bit/.test(detail)) return `bin(${name} + 0)`;
      if (/^(var)?binary|blob/.test(detail)) return `concat('0x', lower(hex(trim(trailing x'00' from ${name}))))`;
      return /^(geom|point|linestring|polygon|multi)/.test(detail) ? `st_astext(${name})` : `cast(${name} as char)`;
    };
    await target.query!(`insert into t${index} ${target.format === "postgresql" ? "default values" : "() values ()"}`);
    const [[row]] = await target.query!(`select ${own.map((detail, place) => asText(detail, `c${place}`)).join(", ")} from t${index}`);
    for (const [place, detail] of own.entries()) {
      const isList = /^(enum|set)\b/i.test(table[place].type);
      const isOpen = isList && await target.query!(`update t${index} set c${place} = 'none of these'`).then(() => true, () => false);
      made.push({ detail, value: `${toMeaning(row[place], table[place].value)}${isOpen ? ", or any other text," : ""}` });
    }
  }
  return made;
}

/** Functions that give something else each time, or on each server. Only the kind of their value counts. */
const CHANGES = /\b(now|current_\w+|session_user|local\w+|curdate|curtime|sysdate|utc_\w+|unix_timestamp|\w*uuid\w*|rand\w*|\w+_timestamp)\b(?!')/i;

/** Writes a value in one way, however the database writes it. */
function toMeaning(value: unknown, written = ""): string {
  if (value === null) return "nothing";
  const text = String(value).trimEnd();
  if (CHANGES.test(written) && !/^'/.test(written)) {
    if (/^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(text)) return "a UUID";
    if (/^\d{4}-\d\d-\d\d/.test(text)) return "a date";
    if (/^\d\d:\d\d/.test(text)) return "a time";
    return /^-?[\d.]+(e[+-]?\d+)?$/i.test(text) ? "a number" : "a text";
  }
  if (/^(t|f|true|false)$/.test(text)) return text.startsWith("t") ? "1" : "0";
  if (/^-?\d+(\.\d+)?(e[+-]?\d+)?$/.test(text)) return String(Number(text));
  return text.replace(/^\\x/, "0x").replace(/(:\d\d)(\.\d*?)0*(?=$|\+)/, (_, time, rest) => (rest === "." ? time : time + rest))
    .replace(/(:\d\d(?:\.\d+)?)\+00$/, "$1").replace(/^([\d.]+|[0-9a-f:]*::[0-9a-f:]*)\/(32|128)$/, "$1").replace(/^[[{].*[\]}]$/, (json) => json.replace(/\s/g, ""));
}

/** Two values of a number type can differ in the last digits that it holds. */
export const isSameValue = (a: string, b: string): boolean => a === b || (/\d$/.test(a) && Math.abs(Number(a) - Number(b)) < 1e-5 * Math.abs(Number(a)));

/** The database itself tries the columns one after the other, because some thousand questions and answers take too long. */
const TRY: Record<SQLDialect, string> = {
  postgresql: `
    create function pg_temp.try_defaults(type text, defaults text[]) returns setof integer language plpgsql as $try$
    begin
      execute 'create temp table probe (c ' || type || ')';
      for place in 1..cardinality(defaults) loop
        begin
          execute 'alter table probe alter c set default ' || defaults[place];
          execute 'insert into probe default values';
          return next place;
        exception when others then null;
        end;
      end loop;
      drop table probe;
    end $try$;`,
  mysql: `
    create procedure try_column(in definition longtext, out is_accepted int)
    begin
      -- 1265 is the refusal of a value that does not fit, which MySQL counts among the warnings.
      declare exit handler for sqlexception, 1265 set is_accepted = 0;
      drop temporary table if exists probe;
      set @statement = concat('create temporary table probe (c ', definition, ')');
      prepare attempt from @statement;
      execute attempt;
      insert into probe () values ();
      set is_accepted = 1;
    end;`,
};

/** MySQL can stop its clock. Some defaults only fit into their column at some hours of the day. */
const stopClock = (target: Target): string => (target.format === "mysql" ? "set timestamp = 1577873730;\n" : "");

/** The entries that the database itself takes, together with a new row. */
export async function findAccepted(entries: readonly Entry[], target: Target, settings = ""): Promise<Entry[]> {
  await target.read(`${stopClock(target)}${settings}select 1;`, { tables: [], relations: [] });
  await target.query!(TRY[target.format as SQLDialect]);
  const accepted: Entry[] = [];
  if (target.format === "mysql") {
    for (let start = 0; start < entries.length; start += 100) {
      const own = entries.slice(start, start + 100);
      const calls = own.map(({ type, value }, index) => `call try_column(${quote(`${type}${value === undefined ? "" : ` default ${value}`}`, "mysql")}, @accepted_${index});`);
      const [[row]] = (await target.query!(`${calls.join("\n")}\nselect ${own.map((_, index) => `@accepted_${index}`).join(", ")};`)).slice(-1);
      accepted.push(...own.filter((_, index) => Number(row[index]) === 1));
    }
    return accepted;
  }
  const byType = new Map<string, Entry[]>();
  for (const entry of entries) byType.set(entry.type, [...byType.get(entry.type) ?? [], entry]);
  const literal = (text: string) => `E'${text.replaceAll("\\", "\\\\").replaceAll("'", "''")}'`;
  for (const [type, own] of byType) {
    const [places] = await target.query!(`select * from pg_temp.try_defaults(${literal(type)}, array[${own.map(({ value = "null" }) => literal(value)).join(", ")}])`).catch(() => [[]]);
    accepted.push(...places.map(([place]) => own[Number(place) - 1]));
  }
  return accepted;
}

export const writeScript = (tables: readonly Entry[][]): string => tables.map((table, index) =>
  `create table t${index} (${table.map(({ type, value }, place) => `c${place} ${type}${value === undefined ? "" : ` default ${value}`}`).join(", ")});`).join("\n");

export const toDrawing = (tables: readonly Entry[][]): Drawing => ({
  tables: tables.map((table, index) => ({ name: `t${index}`, columns: table.map(({ type, value }, place) => ({ name: `c${place}`, type, defaultValue: value })) })),
  relations: [],
});

function exportScript(tables: readonly Entry[][], target: Target): { script: string; isTold: (table: number, column: number) => boolean } {
  const { text, withoutDefault } = target.write(draw(toDrawing(tables)));
  const notes = text.split("\n").filter((line) => line.startsWith("--"));
  const left = new Set(withoutDefault.map(({ table, column }) => `${table}.${column}`));
  return { script: text, isTold: (table, column) => left.has(`t${table}.c${column}`) || notes.some((line) => hasWord(line, `t${table}.c${column}`)) };
}

/** What each entry becomes, or the code of the refusal. A refused script is cut in halves until the entry at fault is alone. */
export async function make(entries: readonly Entry[], target: Target, { isExport, settings = "" }: { isExport: boolean; settings?: string }): Promise<(Made | string)[]> {
  const made: (Made | string)[] = [];
  const attempt = async (part: readonly Entry[]): Promise<void> => {
    if (part.length === 0) return;
    const tables = toTables(part);
    const { script, isTold } = isExport ? exportScript(tables, target) : { script: writeScript(tables), isTold: () => false };
    try {
      const own = await run(`${stopClock(target)}${settings}${script}`, tables, target);
      let place = 0;
      const byEntry = new Map<Entry, Made>();
      tables.forEach((table, index) => table.forEach((entry, column) => byEntry.set(entry, { ...own[place++], isTold: isTold(index, column) })));
      made.push(...part.map((entry) => byEntry.get(entry)!));
    } catch (error) {
      if (part.length === 1) made.push(`REFUSED (${(error as { code?: string }).code ?? (error as Error).message})`);
      else {
        await attempt(part.slice(0, part.length >> 1));
        await attempt(part.slice(part.length >> 1));
      }
    }
  };
  for (let start = 0; start < entries.length; start += 40) await attempt(entries.slice(start, start + 40));
  return made;
}

/** The drawing as a script, for names that need no quotes. */
function toSQL({ tables, relations }: Drawing): string {
  const names = (table: number, columns: readonly number[]) => columns.map((column) => tables[table].columns[column].name).join(", ");
  return [
    ...tables.map(({ name, columns, key = [] }, index) => `create table ${name} (${[
      ...columns.map((column) => `${column.name} ${column.type}${column.isUnique ? " unique" : ""}`), ...(key.length ? [`primary key (${names(index, key)})`] : []),
    ].join(", ")});`),
    ...relations.map(({ from, to }) => `alter table ${tables[from[0]].name} add foreign key (${names(from[0], [from[1]])}) references ${tables[to[0]].name} (${names(to[0], [to[1]])});`),
  ].join("\n");
}

/** Types whose columns can refer to each other, or not. */
const COMPARED: Record<SQLDialect, string[]> = {
  postgresql: ["integer", "bigint", "numeric(10,2)", "real", "varchar(20)", "text", "uuid", "timestamp", "timestamptz"],
  mysql: ["int", "tinyint", "int unsigned", "bigint", "decimal(10,2)", "varchar(20)", "varchar(200)", "binary(16)", "datetime"],
};

/** Each type as a key of every kind that the database allows for it, and foreign keys between two types. */
export async function drawTypedKeys(dialect: SQLDialect, target: Target): Promise<Cell[]> {
  const column = (type: string, more: Partial<DrawnColumn> = {}): DrawnColumn => ({ name: "a", type, ...more });
  const refer = (parent: DrawnTable, child: DrawnColumn, index: number, more: Partial<DrawnRelation> = {}): Drawing => ({
    tables: [parent, { name: `child_${index}`, columns: [child] }], relations: [{ from: [1, 0], to: [0, 0], cardinality: "N:1", source: "ddl", ...more }],
  });
  const cells = [...readSection(dialect, "types with values"), ...readSection(dialect, "types for keys")].flatMap((type, index): Cell[] => {
    const [key, unique] = [{ name: `parent_${index}`, columns: [column(type)], key: [0] }, { name: `other_${index}`, columns: [column(type, { isUnique: true })] }];
    const both = { name: `both_${index}`, columns: [column(type), { name: "b", type }], key: [0, 1] };
    return [
      { title: `the key is ${type}`, drawing: refer(key, column(type), 3 * index) },
      { title: `a unique column is ${type}`, drawing: refer(unique, column(type), 3 * index + 1) },
      { title: `both columns of the key are ${type}`, drawing: { tables: [both], relations: [] } },
    ];
  });
  const pairs = product(COMPARED[dialect], COMPARED[dialect]).map(([parent, child], index): Cell => ({
    title: `${child} refers to ${parent}`, drawing: refer({ name: `one_${index}`, columns: [column(parent)], key: [0] }, column(child), 1000 + index),
  }));
  await target.read("select 1;", { tables: [], relations: [] });
  const accepted: Cell[] = [];
  const refused: Cell[] = [];
  for (const cell of [...cells, ...pairs]) (await target.query!(toSQL(cell.drawing)).then(() => accepted, () => refused)).push(cell);
  return [
    ...accepted,
    // The app can guess such a relation from the names, and a person can edit it. The database never had it.
    ...refused.filter((cell) => pairs.includes(cell)).map(({ title, drawing }) => ({
      title: `${title}, as the app guessed`, drawing: { ...drawing, relations: drawing.relations.map((relation) => ({ ...relation, source: "inferred" as const, onDelete: "CASCADE" as const })) },
    })),
    // A counter without a number is a mistake, and the export has to live with it.
    ...accepted.flatMap(({ title }) => (title.startsWith("the key is ") ? [title.slice("the key is ".length)] : [])).map((type, index): Cell => ({
      title: `a counter is ${type}`, drawing: { tables: [{ name: `counter_${index}`, columns: [column(type, { isCounter: true })], key: [0] }], relations: [] },
    })),
  ];
}

/** Signs that nobody sees get a name. */
const show = (text: string) => text.replace(/[\p{Cc}\u2028\u2029\ufeff]/gu, (sign) => `<U+${sign.charCodeAt(0).toString(16).padStart(4, "0")}>`);

/** One paragraph for each thing that happens, with the types and defaults where it does. */
export function toLines(found: { entry: Entry; outcome: string }[]): string[] {
  const group = (pairs: [key: string, member: string][]) => {
    const groups = new Map<string, Set<string>>();
    for (const [key, member] of pairs) groups.set(key, (groups.get(key) ?? new Set()).add(member));
    return [...groups];
  };
  const byValue = group(found.map(({ entry: { type, value, title }, outcome }) => [JSON.stringify([outcome, value ?? ""]), title ?? toPlain(type)]));
  return group(byValue.map(([key, types]) => {
    const [outcome, value] = JSON.parse(key) as [string, string];
    // With a default, the first types say enough. Without one, the types are what goes wrong.
    const names = value && types.size > 8 ? [...[...types].slice(0, 6), `and ${types.size - 6} more`] : [...types];
    return [`${show(outcome)}\n    ${show(names.join(" | "))}`, value && `    default ${show(value.length > 60 ? `${value.slice(0, 60)}…` : value)}`];
  })).map(([title, values]) => [title, ...values].filter(Boolean).join("\n"));
}
