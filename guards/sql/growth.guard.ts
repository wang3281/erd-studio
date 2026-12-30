import { describe, it } from "vitest";
import { expectSteadyGrowth } from "../lib/growth";
import { LARGEST_IMPORT, readSQL } from "../product/sql";

const repeat = (count: number, make: (index: number) => string, between = "\n") => Array.from({ length: count }, (_, index) => make(index)).join(between);
const wrap = (before: string, make: (index: number) => string, after: string, between = ", ") => (count: number) => before + repeat(count, make, between) + after;
const AFTER = "\ncreate table after_it (id int);";

/** Everything that a script can hold many of, or that can be long. */
const SCRIPTS: Record<string, (count: number) => string> = {
  tables: (count) => repeat(count, (i) => `create table t${i} (id int primary key, name varchar(20) not null default 'x');`),
  "tables of one name": (count) => repeat(count, () => "create table t (id int primary key, b int);"),
  "tables of one name in many schemas": (count) => repeat(count, (i) => `create table s${i}.t (id int primary key);\nalter table s${i}.t add b int;`),
  columns: wrap("create table t (", (i) => `c${i} int not null`, `);${AFTER}`),
  "columns of one name": wrap("create table t (", () => "c int not null", `);${AFTER}`),
  "foreign keys to one table": (count) => `create table p (id int primary key);\n${repeat(count, (i) => `create table t${i} (id int primary key, p int references p (id));`)}`,
  "foreign keys to the table before": (count) => repeat(count, (i) => `create table t${i} (id int primary key, p int, foreign key (p) references t${Math.max(0, i - 1)} (id));`),
  "foreign keys to the table after": (count) => repeat(count, (i) => `create table t${i} (id int primary key, p int, constraint k${i} foreign key (p) references t${i + 1} (id));`),
  "foreign keys of one table": (count) => `create table p (id int primary key);\ncreate table t (${repeat(count, (i) => `c${i} int`, ", ")}, ${repeat(count, (i) => `foreign key (c${i}) references p (id)`, ", ")});`,
  "foreign keys by ALTER": (count) => `create table p (id int primary key);\n${repeat(count, (i) => `create table t${i} (id int, p int);`)}\n${repeat(count, (i) => `alter table only t${i} add constraint k${i} foreign key (p) references p (id);`)}`,
  "foreign keys that are dropped again": (count) => `create table p (id int primary key);\ncreate table t (${repeat(count, (i) => `c${i} int constraint k${i} references p (id)`, ", ")});\n${repeat(count, (i) => `alter table t drop constraint k${i};`)}`,
  "foreign keys to nowhere": (count) => repeat(count, (i) => `create table t${i} (a int references missing${i} (id));`),
  "a primary key of many columns": (count) => `create table t (${repeat(count, (i) => `c${i} int`, ", ")}, primary key (${repeat(count, (i) => `c${i}`, ", ")}));`,
  "a primary key with one column many times": wrap("create table t (a int, primary key (", () => "a", `));${AFTER}`, ","),
  "a unique key with one column many times": wrap("create table t (a int, unique (", () => "a", `));${AFTER}`, ","),
  "a foreign key with one column many times": wrap("create table t (a int, foreign key (", () => "a", `) references t (a));${AFTER}`, ","),
  "unique keys": wrap("create table t (a int, ", (i) => `unique key k${i} (a)`, `);${AFTER}`),
  "keys and checks that a diagram does not hold": (count) => repeat(count, (i) => `create table t${i} (a int, b int, key (a), key x (b), index (a, b), check (a > 0), constraint c check (b > 0));`),
  "columns by ALTER": (count) => `create table t (a int);\n${repeat(count, (i) => `alter table t add column c${i} int not null;`)}`,
  "columns by one ALTER": wrap("create table t (a int);\nalter table t ", (i) => `add column c${i} int`, `;${AFTER}`),
  "columns that are dropped again": (count) => `create table t (${repeat(count, (i) => `c${i} int`, ", ")});\n${repeat(count, (i) => `alter table t drop column c${i};`)}`,
  "columns that are defined again": (count) => `create table t (${repeat(count, (i) => `c${i} int`, ", ")});\n${repeat(count, (i) => `alter table t modify c${i} bigint;`)}`,
  "columns that are renamed": (count) => `create table t (${repeat(count, (i) => `c${i} int`, ", ")});\n${repeat(count, (i) => `alter table t change c${i} d${i} bigint;`)}`,
  "defaults by ALTER": (count) => `create table t (${repeat(count, (i) => `c${i} int`, ", ")});\n${repeat(count, (i) => `alter table t alter column c${i} set default ${i};`)}`,
  "primary keys by ALTER": (count) => `${repeat(count, (i) => `create table t${i} (id int);`)}\n${repeat(count, (i) => `alter table t${i} add primary key (id);`)}`,
  "ALTER of tables that are not there": (count) => repeat(count, (i) => `alter table t${i} add column a int;`),
  comments: (count) => `${repeat(count, (i) => `create table t${i} (id int);`)}\n${repeat(count, (i) => `comment on table t${i} is 'about ${i}';\ncomment on column t${i}.id is 'about id';`)}`,
  "unique indexes": (count) => `${repeat(count, (i) => `create table t${i} (id int);`)}\n${repeat(count, (i) => `create unique index i${i} on t${i} (id);`)}`,
  "columns that many tables share": (count) => repeat(count, (i) => `create table t${i} (id${i} int primary key, id${i + 1} int, shared_id int);`),
  "statements that are skipped": (count) => repeat(count, (i) => `insert into t values (${i}, 'it''s');\nupdate t set a = 1;\ngrant select on t to public;`),
  "rows of one INSERT": wrap("create table t (a int, b text);\ninsert into t values ", (i) => `(${i}, 'it''s; x')`, `;${AFTER}`),
  "rows of COPY": (count) => `create table t (a int, b text);\ncopy t (a, b) from stdin;\n${repeat(count, (i) => `${i}\tit's /* x`)}\n\\.\n${AFTER}`,
  "COPY statements": (count) => repeat(count, (i) => `copy t (a) from stdin;\n${i}\tit's\n\\.\n`),
  batches: (count) => repeat(count, (i) => `create table t${i} (a int)\ngo\nalter table t${i} add b int\ngo`),
  "changes of the schema": (count) => repeat(count, (i) => `set search_path to s${i}, public;\ncreate table t${i} (a int);`),
  "a long search path": wrap("set search_path to ", (i) => `s${i}`, `;\ncreate table t (a int);${AFTER}`),
  "ways there and back": (count) => repeat(count, (i) => `-- migrate:up\ncreate table t${i} (a int);\n-- migrate:down\nalter table t${i} drop column a;`),
  routines: (count) => repeat(count, (i) => `delimiter ;;\ncreate procedure p${i}()\nbegin\n  select 1;\nend ;;\ndelimiter ;`),
  "functions in dollar quotes": (count) => repeat(count, (i) => `create function f${i}() returns int as $body$ begin return ${i}; end; $body$ language plpgsql;`),
  "tables like another": (count) => `create table t (${repeat(count, (i) => `c${i} int`, ", ")});\n${repeat(count, (i) => `create table l${i} (like missing);`)}`,
  "a long name": (count) => `create table ${"a".repeat(count)} (${"b".repeat(count)} int);${AFTER}`,
  "a long name in quotes": (count) => `create table "${"a \"\"".repeat(count)}" (id int);${AFTER}`,
  "a long string": (count) => `create table t (a text default '${"it''s ".repeat(count)}');${AFTER}`,
  "a long string with backslashes": (count) => `create table t (a text default E'${"\\'\\\\ ".repeat(count)}');${AFTER}`,
  "a long comment": (count) => `/* ${"it's * ".repeat(count)}*/\n-- ${"it's ".repeat(count)}\ncreate table t (a int);${AFTER}`,
  "many comments": (count) => `create table t (a int${repeat(count, () => "/* it's */ -- it's\n", "")});${AFTER}`,
  "comments in comments": (count) => `${"/* ".repeat(count)}${"*/ ".repeat(count)}\ncreate table t (a int);${AFTER}`,
  "many blanks": (count) => `create table t (a int${" ".repeat(count)}, b${"\n".repeat(count)}int);${AFTER}`,
  "a long default": (count) => `create table t (a int default (${"x ".repeat(count)}));${AFTER}`,
  "a long sum": wrap("create table t (a int default (", (i) => `${i}`, `));${AFTER}`, " + "),
  "a long check": wrap("create table t (a int check (", (i) => `a <> '${i}'`, `), b int);${AFTER}`, " and "),
  "a long type": wrap("create table t (a numeric(", (i) => `${i}`, `), b int);${AFTER}`),
  "a list of values": wrap("create table t (a enum(", (i) => `'v''${i}'`, `), b int);${AFTER}`),
  "an array of many dimensions": (count) => `create table t (a int${"[]".repeat(count)}, b int);${AFTER}`,
  "brackets in brackets": (count) => `create table t (a int default ${"(".repeat(count)}1${")".repeat(count)}, b int check ${"(".repeat(count)}b > 0${")".repeat(count)});${AFTER}`,
  "attributes of a column": (count) => `create table t (a int ${"not null ".repeat(count)}, b int);${AFTER}`,
  "options of a table": (count) => `create table t (a int) ${"engine=innodb ".repeat(count)};${AFTER}`,
  "brackets that stay open": (count) => `create table t (a int${" (".repeat(count)};${AFTER}`,
  "brackets that close too often": (count) => `create table t (a int${" )".repeat(count)};${AFTER}`,
  "tables without their last bracket": (count) => repeat(count, (i) => `create table t${i} (a int, b varchar(20;`),
  "types without their last bracket": (count) => repeat(count, (i) => `create table t${i} (a varchar(20, b int);`),
  "quotes that stay open": (count) => repeat(count, (i) => `create table t${i} (a text default 'oops, b int);`),
  "names whose quotes stay open": (count) => repeat(count, (i) => `create table t${i} ("a int);`),
  "strings with backslashes that stay open": (count) => repeat(count, (i) => `insert into t values ('${i}\\');`),
  "comments that stay open": (count) => repeat(count, () => "/* it's"),
  "comments with quotes after #": (count) => repeat(count, () => "# '"),
  "dollar quotes that stay open": (count) => repeat(count, (i) => `$a${i}$ x`),
  semicolons: (count) => `${";".repeat(count)}${AFTER}`,
  commas: (count) => `create table t (a int${",".repeat(count)});${AFTER}`,
  "words without a meaning": (count) => `${"word ".repeat(count)};${AFTER}`,
  "first words of statements": (count) => `${"create table alter table t add ".repeat(count)};${AFTER}`,
};

/** Law: a script of twice the length takes about twice the time, up to the largest that the dialog accepts, and none is too deep to be read. */
describe("reading takes time in step with the length", () => {
  for (const [what, make] of Object.entries(SCRIPTS)) {
    it(what, () => {
      const length = (make(2000).length - make(1000).length) / 1000;
      expectSteadyGrowth(what, make, readSQL, Math.floor(LARGEST_IMPORT / length));
    });
  }
});
