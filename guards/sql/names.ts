import { mapToEnd } from "../lib/ends";
import type { Keyword } from "../lib/judges";
import { describeSchema, readSQL, type SQLDialect } from "../product/sql";
import { readCatalogue } from "./catalogue";

/** Every type of one word. Words that start a table and those that start a key look alike until the word after them. */
const TYPES = [...new Set((["postgresql", "mysql"] as const).flatMap((dialect) => {
  return readCatalogue(dialect).filter(({ section, title }) => section === "column" && /^\w+$/.test(title)).map(({ title }) => title);
}))];

/** Every place in a script that holds a name of the user. */
export const PLACES: Record<string, (name: string) => string> = {
  "a column": (name) => `create table t1 (a integer, ${name} integer not null, z integer);`,
  "the first column": (name) => `create table t1 (${name} integer, z integer);`,
  "the last column": (name) => `create table t1 (a integer, ${name} integer);`,
  "the only column": (name) => `create table t1 (${name} integer);`,
  "a column with a key": (name) => `create table t1 (a integer, ${name} integer primary key, z integer);`,
  "a column with a default": (name) => `create table t1 (${name} varchar(20) default 'x' not null, z integer);`,
  "a primary key": (name) => `create table t1 (a integer, ${name} integer, primary key (${name}, a));`,
  "a unique key": (name) => `create table t1 (a integer, ${name} integer, z integer, constraint one unique (${name}));`,
  "a foreign key": (name) => `create table t1 (a integer, ${name} integer, foreign key (${name}) references t2 (id));`,
  "the target of a foreign key": (name) => `create table t1 (a integer, ${name} integer primary key); create table t3 (b integer, foreign key (b) references t1 (${name}));`,
  "a check": (name) => `create table t1 (a integer, ${name} integer, check (${name} > 0 and a > 0), z integer);`,
  "add column": (name) => `create table t1 (a integer); alter table t1 add column ${name} integer not null;`,
  "add": (name) => `create table t1 (a integer); alter table t1 add ${name} integer;`,
  "add several": (name) => `create table t1 (a integer); alter table t1 add column b integer, add column ${name} integer, add column c integer;`,
  "drop column": (name) => `create table t1 (a integer, ${name} integer, z integer); alter table t1 drop column ${name};`,
  "drop": (name) => `create table t1 (a integer, ${name} integer, z integer); alter table t1 drop ${name};`,
  "drop several": (name) => `create table t1 (a integer, ${name} integer, z integer); alter table t1 drop ${name}, drop z;`,
  "alter column": (name) => `create table t1 (a integer, ${name} integer); alter table t1 alter column ${name} set default 5;`,
  "alter": (name) => `create table t1 (a integer, ${name} integer); alter table t1 alter ${name} set default 5;`,
  "a unique index": (name) => `create table t1 (a integer, ${name} integer); create unique index one on t1 (${name});`,
  "a key by ALTER": (name) => `create table t1 (a integer, ${name} integer); alter table t1 add primary key (${name});`,
  "a table": (name) => `create table ${name} (a integer primary key, b integer);`,
  "a table with a foreign key to itself": (name) => `create table ${name} (a integer primary key, b integer, foreign key (b) references ${name} (a));`,
  "the target table": (name) => `create table ${name} (a integer primary key); create table t1 (b integer, foreign key (b) references ${name} (a) on delete cascade);`,
  "the altered table": (name) => `create table ${name} (a integer); alter table ${name} add column b integer;`,
  "the table of an index": (name) => `create table ${name} (a integer, b integer); create unique index one on ${name} (b);`,
  "a constraint": (name) => `create table t1 (a integer, b integer, constraint ${name} foreign key (b) references t2 (id), z integer);`,
  "a dropped table": (name) => `create table ${name} (a integer); drop table ${name};`,
  "a temporary table": (name) => `create temporary table ${name} (a integer);`,
  "a view": (name) => `create view ${name} as select id from t2;`,
  "the table of an INSERT": (name) => `create table ${name} (a integer); insert into ${name} values (1);`,
  "an index": (name) => `create table t1 (a integer, b integer); create index ${name} on t1 (b);`,
  "a constraint by ALTER": (name) => `create table t1 (a integer, b integer); alter table t1 add constraint ${name} foreign key (b) references t2 (id);`,
};

const DIALECT_PLACES: Record<SQLDialect, typeof PLACES> = {
  postgresql: {
    "the last column with a type and a cast": (name) => `create table t1 (a integer, ${name} text default 'x'::text);`,
    "comment on column": (name) => `create table t1 (a integer, ${name} integer); comment on column t1.${name} is 'about it';`,
    "comment on table": (name) => `create table ${name} (a integer); comment on table ${name} is 'about it';`,
    "a schema": (name) => `create table ${name}.t1 (a integer primary key); create table ${name}.t3 (b integer references ${name}.t1 (a));`,
  },
  mysql: {
    "a column with a comment": (name) => `create table t1 (${name} int comment 'about it', a int comment 'about a');`,
    "modify": (name) => `create table t1 (a int, ${name} int); alter table t1 modify ${name} bigint not null;`,
    "change to": (name) => `create table t1 (a int, b int); alter table t1 change b ${name} bigint not null;`,
    "change from": (name) => `create table t1 (a int, ${name} int); alter table t1 change ${name} b bigint not null;`,
    "a key": (name) => `create table t1 (a int, b int, key ${name} (a), z int);`,
    "after": (name) => `create table t1 (a int, ${name} int, z int); alter table t1 add column b int after ${name};`,
  },
};

/** Names that need quotes, as every manual allows them: each symbol at each place, letters of other scripts, words of SQL. */
const SPECIAL_NAMES = [
  ...[..." !#$%&'()*+,-./:;<=>?@[\\]^_{|}~\"`"].flatMap((symbol) => [`a${symbol}b`, `${symbol}b`, `a${symbol}`, `a${symbol}${symbol}b`]).filter((name) => name.trim() === name),
  "2fast", "7", "한국어", "Ünicode", "имя", "名前", "CamelCase", "UPPER", "not null", "primary key", "x integer", "a.b.c", "x".repeat(60),
];
/** Names that no database here wants in quotes. */
const PLAIN_NAMES: Record<SQLDialect, string[]> = (() => {
  const postgresql = ["_a", "a_", "a1", "a$b", "x", "한국어", "ünicode", "имя", "名前", "x".repeat(60)];
  // MySQL takes a digit as the first letter too.
  return { postgresql, mysql: [...postgresql, "2fast", "7_a", "$a"] };
})();

export const NEUTRAL = "thing_x";

/** The names at each place that make a difference to a plain word there. */
export function findWrongNames(dialect: SQLDialect, keywords: Keyword[]): string[] {
  const quote = (name: string) => (dialect === "mysql" ? `\`${name.replaceAll("`", "``")}\`` : `"${name.replaceAll("\"", "\"\"")}"`);
  const names = [
    ...keywords.filter(({ isReserved }) => !isReserved).map(({ word }) => ({ name: word, written: word })),
    ...PLAIN_NAMES[dialect].map((name) => ({ name, written: name })),
    ...[...keywords.map(({ word }) => word), ...SPECIAL_NAMES].map((name) => ({ name, written: quote(name) })),
  ];
  return listPlaces(Object.entries({ ...PLACES, ...DIALECT_PLACES[dialect] }).map(([place, put]) => {
    return [place, findWrong(put, names)];
  })).concat(findWrongTypes(keywords.filter(({ isReserved }) => !isReserved).map(({ word }) => word)));
}

interface Name {
  name: string;
  written: string;
}

/** The names that make a difference to a plain word at their place. */
export function findWrong(put: (name: string) => string, names: Name[]): string[] {
  const isEachWrong = mapToEnd(names, ({ name, written }) => isWrong(put, name, written));
  return names.filter((_, index) => isEachWrong[index]).map(({ written }) => written);
}

/** The wrong names, below the places where they are wrong. */
export function listPlaces(found: [string, string[]][]): string[] {
  const places = new Map<string, string[]>();
  for (const [place, wrong] of found) if (wrong.length > 0) places.set(wrong.join("  "), [...(places.get(wrong.join("  ")) ?? []), place]);
  return [...places].map(([wrong, titles]) => `${titles.join(", ")}\n    ${wrong}`);
}

/** The words that some types hide if they are the name of the first column, with those types. */
export function findWrongTypes(words: string[]): string[] {
  const put = (types: string[]) => (name: string) => types.map((type, index) => `create table t_${index} (${name} ${type}, z ${type});`).join("\n");
  const all = put(TYPES);
  return words.flatMap((word) => {
    const types = isWrong(all, word, word) ? TYPES.filter((type) => isWrong(put([type]), word, word)) : [];
    return types.length > 0 ? [`the first column: ${word} ${types.join(", ")}`] : [];
  });
}

function isWrong(put: (name: string) => string, name: string, written: string): boolean {
  if (!usual.has(put)) usual.set(put, read(put(NEUTRAL)));
  return read(put(written)).join("\n") !== usual.get(put)!.map((fact) => fact.replaceAll(NEUTRAL, () => name)).sort().join("\n");
}

/** What is read with the plain word at each place. */
const usual = new Map<(name: string) => string, string[]>();

function read(script: string): string[] {
  const { schema, messages } = readSQL(`create table t2 (id integer primary key);\n${script}\ncreate table after_it (id integer primary key);`);
  // Whether two columns of one name belong together is a guess, which some names do not deserve.
  const facts = describeSchema(schema).filter(({ fact }) => !fact.startsWith("guess")).map(({ fact, detail }) => `${fact} : ${detail}`);
  return [...facts, `${messages.length} messages`].sort();
}
