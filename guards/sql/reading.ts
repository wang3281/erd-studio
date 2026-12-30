import { compare, type Description, type Fact, type Judge } from "../lib/judges";
import { describeSchema, exportSQL, readSQL, type Import, type SQLDialect } from "../product/sql";
import { frame, type Case } from "./catalogue";
import { readTokens } from "./tokens";

/** A title, and under it what is wrong. Nothing at all if nothing is wrong. */
export const report = (title: string, problems: string[]): string[] =>
  problems.length > 0 ? [[title, ...problems.map((problem) => `    ${problem.replaceAll("\n", "\n    ")}`)].join("\n")] : [];

/** Each title once, and under it the lines that belong to it. */
export function listBelow(lines: [title: string, line: string][]): string[] {
  const parts = new Map<string, string[]>();
  for (const [title, line] of lines) parts.set(title, [...(parts.get(title) ?? []), line]);
  return [...parts].map(([title, own]) => [title, ...own.map((line) => `    ${line}`)].join("\n"));
}

/** What `some` holds more often than `others`. */
export function without<T>(some: T[], others: T[]): T[] {
  const left = [...others];
  return some.filter((item) => {
    const at = left.indexOf(item);
    if (at >= 0) left.splice(at, 1);
    return at < 0;
  });
}

/** What a database makes of each script, on its own or together with the others, which is faster. */
export async function describeAll(database: Judge, cases: Case[], before = cases[0].before): Promise<Description[]> {
  const described: Description[] = [];
  const named = cases.map((entry, index) => ({ entry, index, table: `t_${index}` })).filter(({ entry }) => hasOneTable(entry));
  const together = named.length < 2 ? [] : await database.describeMany(before, named.map(({ entry, table }) => renameTable(entry.own, table)));
  for (const [at, { table, index }] of named.entries()) if (together[at] && !together[at].refusal) described[index] = renameBack(together[at], table);
  // Many a statement changes nothing in a diagram, so its export is one that the database has seen.
  const seen = new Map<string, Description>();
  for (const [index, entry] of cases.entries()) {
    if (described[index]) continue;
    if (!seen.has(entry.sql)) seen.set(entry.sql, await describeOne(database, entry.sql));
    const { facts, ...rest } = seen.get(entry.sql)!;
    described[index] = { ...rest, facts: hasOneTable(entry) ? facts.filter(({ fact }) => IS_ABOUT_T.test(fact)) : facts };
  }
  return described;
}

async function describeOne(database: Judge, sql: string): Promise<Description> {
  try {
    return { facts: await database.describe(sql), rules: await database.rules() };
  } catch (error) {
    return { facts: [], rules: [], refusal: (error as Error).message };
  }
}

/** Sections whose entries are all about the one table `t`. */
export const hasOneTable = ({ section }: Case) => ["column", "element", "after"].includes(section);
const IS_ABOUT_T = /^[a-z ]+ t\b/;
const renameTable = (sql: string, name: string) => sql.replace(/\bt\b/g, name);
const renameBack = ({ facts, rules }: Description, name: string): Description => {
  const back = (text: string) => text.replaceAll(new RegExp(`\\b${name}\\b`, "g"), "t");
  return { facts: facts.map(({ fact, detail }) => ({ fact: back(fact), detail: back(detail) })), rules: rules.map(back) };
};

/** What the database makes of the exports of the imported scripts. */
export async function describeExports(database: Judge, dialect: SQLDialect, cases: Case[], imports: Import[]): Promise<Description[]> {
  const usual = splitStatements(exportSQL(readSQL(cases[0].before + cases[0].after).schema, dialect), dialect);
  return describeAll(database, cases.map((entry, index) => {
    const sql = exportSQL(imports[index].schema, dialect);
    const own = hasOneTable(entry) ? without(splitStatements(sql, dialect), usual).join(";\n") : "";
    return { ...entry, own, sql };
  }), usual.join(";\n"));
}

/** The same tables as `cases`, out of one script that the database itself wrote for all of them, and read by the app. */
export async function describeDump(database: Judge, dialect: SQLDialect, cases: Case[]): Promise<Description[]> {
  const dump = await database.dump(cases[0].before, cases.map(({ own }, index) => renameTable(own, `t_${index}`)));
  const own = cases.map((): string[] => []);
  const rest: string[] = [];
  for (const statement of splitStatements(exportSQL(readSQL(dump).schema, dialect), dialect)) {
    (own[Number(/\bt_(\d+)\b/.exec(statement)?.[1])] ?? rest).push(statement);
  }
  const described = await database.describeMany(rest.join(";\n"), own.map((statements) => statements.join(";\n")));
  return described.map((description, index) => renameBack(description, `t_${index}`));
}

export function splitStatements(sql: string, dialect: SQLDialect): string[] {
  const statements = [""];
  for (const { gap, text } of readTokens(sql, dialect)) {
    if (text === ";") statements.push("");
    else statements.push(statements.pop() + gap + text);
  }
  return statements.map((statement) => statement.trim()).filter(Boolean);
}

/**
 * MySQL 8 reads `REFERENCES` beside a column and forgets it without a word. A diagram
 * keeps the line, because it says what the author of the script meant.
 * And a column that is the whole primary key is unique with or without a key of its own.
 */
function withoutRepetition(facts: Fact[], { section, title }: Case, dialect: SQLDialect): Fact[] {
  const keys = new Set(facts.map(({ fact }) => fact));
  const isForgotten = dialect === "mysql" && section === "column" && /\breferences\b/.test(title);
  return facts.filter(({ fact }) =>
    !(isForgotten && fact.startsWith("foreign key t (c) ")) && !(fact.startsWith("unique ") && keys.has(fact.replace("unique ", "primary key "))));
}

export function findDifferences(dialect: SQLDialect, entry: Case, original: Description, exported: Description): string[] {
  if (exported.refusal) return [`the database refuses the export: ${exported.refusal.replace(/^.* for the right syntax to use/, "syntax error")}`];
  return foldOrder(compare(withoutRepetition(original.facts, entry, dialect), withoutRepetition(exported.facts, entry, dialect)));
}

const COLUMN = /^([-+]) column (.*) #(\d+)(( not null| counts up| --| :)[^]*)$/;

/**
 * One more column moves the number of all that follow it. Leaves out the numbers that
 * only moved, and says once that a table has its columns in another order.
 */
export function foldOrder(problems: string[]): string[] {
  const read = problems.map((problem) => ({ problem, parts: COLUMN.exec(problem) }));
  const moved = read.flatMap(({ parts }) => {
    const other = parts?.[1] === "-" && read.find(({ parts: its }) => its?.[1] === "+" && its[2] === parts[2] && its[4] === parts[4]);
    return parts && other ? [{ name: parts[2], table: parts[2].split(".")[0], from: Number(parts[3]), to: Number(other.parts![3]) }] : [];
  });
  const names = new Set(moved.map(({ name }) => name));
  const mixed = moved.filter((a) => moved.some((b) => a.table === b.table && (a.from < b.from) !== (a.to < b.to) && a !== b));
  return [
    ...read.filter(({ parts }) => !parts || !names.has(parts[2])).map(({ problem }) => problem),
    ...[...new Set(mixed.map(({ table }) => `the columns of ${table} are in another order`))],
  ];
}

/** What the frame of a section brings along: its rules in the database, and the lines of its messages. */
export async function readUsual(database: Judge, dialect: SQLDialect, section: string) {
  const { sql, before, after } = frame(dialect, section, "select 1");
  const { rules } = section === "statement" ? await describeOne(database, sql) : { rules: [] };
  const { messages, schema } = readSQL(before + after);
  return { rules, lines: messages.map(({ line }) => line), neighbours: listNeighbours(schema) };
}

/** Everything but the table `t`. */
const listNeighbours = (schema: Import["schema"]) => describeSchema(schema).map(({ fact }) => fact).filter((fact) => !IS_ABOUT_T.test(fact));

/** The differences, and whether the dialog said what it should beside the lines of the entry. */
export function judgeMessages(entry: Case, { schema, messages, notes, isBlocked }: Import, differences: string[], rules: string[], usual: Awaited<ReturnType<typeof readUsual>>): string[] {
  const [first, last] = entry.lines;
  if (hasOneTable(entry) && without(usual.neighbours, listNeighbours(schema)).length > 0) differences = [...differences, "takes a neighbour with it"];
  const lines = without(messages.map(({ line }) => line), usual.lines);
  const own = lines.filter((line) => line >= first && line <= last);
  const lost = [...differences, ...without(rules, usual.rules).filter((rule) => !rule.startsWith("INDEX")).map((rule) => `- ${rule}`)];
  return [
    ...(isBlocked ? ["the import is blocked"] : []),
    ...(own.length < lines.length ? ["a message beside another statement"] : []),
    ...(own.length > 0 && lost.length === 0 && rules.join() === usual.rules.join() ? ["a message, but nothing is lost"] : []),
    ...(own.length === 0 && lost.length > 0 ? [notes.length > 0 ? "a note without a line about this:" : "not a word about this:", ...lost] : differences),
  ];
}
