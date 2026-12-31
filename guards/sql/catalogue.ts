import { readFileSync } from "node:fs";
import { mapToEnd } from "../lib/ends";
import { readSQL, type SQLDialect } from "../product/sql";

/** One script of the catalogue: `before`, `own` and `after`, and the lines that hold the part it is about. */
export interface Case {
  section: string;
  /** The entry itself. */
  title: string;
  before: string;
  own: string;
  after: string;
  sql: string;
  /** From 1, first and last. */
  lines: [number, number];
}

interface Frame {
  before: string;
  put: (line: string) => string;
}

export const AFTER = "\ncreate table after_it (id integer primary key);";

/**
 * Each section of `manual/<dialect>.txt` lists what the manual of the database
 * allows at one place, and a frame puts it there. The frame has tables before
 * and after that place, because a part that is read wrongly often takes its
 * neighbours with it.
 */
const FRAMES: Record<SQLDialect, Record<string, Frame>> = {
  postgresql: (() => {
    const base = `create table parent (id integer primary key, code text unique);
create table pair (x integer, y text, primary key (x, y));
create schema own;
create sequence own_seq;
create table t2 (id integer primary key, code text constraint t2_code_key unique);
`;
    const tables = `${base}create table base (b integer);
create function trigger_fn() returns trigger language plpgsql as 'begin return new; end';
create table t (
  a integer not null,
  b integer,
  z text default 'x',
  constraint t_z_key unique (z),
  constraint t_link foreign key (a) references t2 (id)
);
create unique index t_a_idx on t (a);
`;
    return {
      column: { before: base, put: (line) => `create table t (\n  a integer unique,\n  c ${line}\n,\n  z text\n);` },
      element: { before: base, put: (line) => `create table t (\n  a integer,\n  b integer,\n  z text,\n  span int4range,\n  ${line},\n  last_one text\n);` },
      after: { before: base, put: (line) => `create table t (\n  a integer,\n  b integer,\n  z text\n) ${line};` },
      create: { before: base, put: (line) => `${line} (\n  a integer,\n  b integer references parent\n);` },
      statement: { before: tables, put: (line) => `${line};` },
      script: { before: "", put: (line) => line },
    };
  })(),
  mysql: (() => {
    const base = `create table parent (id int primary key, code varchar(20) unique);
create table pair (x int, y varchar(20), primary key (x, y));
create table t2 (id int primary key, code varchar(20), constraint t2_code_key unique (code));
`;
    const tables = `${base}create table parts (a int, b int) partition by range (a) (partition p0 values less than (10), partition p1 values less than (20));
create table t (
  a int not null,
  b int,
  z varchar(20) default 'x',
  e int,
  place point not null srid 0,
  unique key t_z_key (z),
  key t_b_idx (b),
  constraint t_checked check (e > 0),
  constraint t_link foreign key (a) references parent (id)
);
`;
    return {
      column: { before: base, put: (line) => `create table t (\n  a int unique,\n  z varchar(20),\n  c ${line}\n,\n  last_one text\n);` },
      element: { before: base, put: (line) => `create table t (\n  a int,\n  b int,\n  z varchar(20),\n  place point not null srid 0,\n  ${line},\n  last_one text\n);` },
      after: { before: base, put: (line) => `create table t (\n  a int,\n  b int,\n  z varchar(20)\n) ${line};` },
      create: { before: base, put: (line) => `${line} (\n  a int,\n  b int,\n  foreign key (b) references parent (id)\n);` },
      statement: { before: tables, put: (line) => `${line};` },
      script: { before: "", put: (line) => line },
    };
  })(),
};

/** The names in the frames and entries of the catalogue. */
export const NAMES = /^(?:parent|pair|parts|base|t2?|[a-cemnxyz]|id|code|span|place|last_one|after_it|own|\w+_(?:idx|key|link|seq|parent|pair|t2|id))$/;

/** Puts a line at the place that a section is about. */
export function frame(dialect: SQLDialect, section: string, line: string): Case {
  const { before, put } = FRAMES[dialect][section];
  const own = put(line);
  const first = (before + own.slice(0, own.indexOf(line))).split("\n").length;
  const after = section === "script" ? "" : AFTER;
  return { section, title: line, before, own, after, sql: before + own + after, lines: [first, first + line.split("\n").length - 1] };
}

export function readCatalogue(dialect: SQLDialect): Case[] {
  const text = readFileSync(new URL(`manual/${dialect}.txt`, import.meta.url), "utf8");
  const cases = text.split(/^# /m).slice(1).flatMap((section) => {
    const [name, ...lines] = section.split("\n");
    const body = lines.filter((line, index) => index > 0 || !line.startsWith("-- ")).join("\n").trim();
    const entries = name === "script" ? body.split("\n---\n") : joinIndented(body.split("\n"));
    return entries.map((entry) => frame(dialect, name, entry));
  });
  mapToEnd(cases.map(({ sql }) => sql), readSQL);
  return cases;
}

/** An indented line belongs to the entry above it. */
function joinIndented(lines: string[]): string[] {
  const entries: string[] = [];
  for (const line of lines) {
    if (line.startsWith("  ")) entries.push(`${entries.pop()}\n${line}`);
    else if (line) entries.push(line);
  }
  return entries;
}
