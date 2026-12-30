import { PGlite } from "@electric-sql/pglite";
import { pgDump } from "@electric-sql/pglite-tools/pg_dump";
import mysql from "mysql2/promise";

/**
 * Real databases that say what a script means. A judge runs a script in an
 * empty database and lists what is there afterwards. Two scripts mean the same
 * if their lists are equal. Nothing in here knows how the app reads SQL.
 */
export interface Judge {
  /** Rejects with the message of the database if it refuses a statement. */
  describe(script: string): Promise<Fact[]>;
  /** The script that the tool of the database itself writes for what `script` creates, and `further` ones that it does not refuse. */
  dump(script: string, further?: string[]): Promise<string>;
  /**
   * The conditions for rows of the script described last that several columns or an expression
   * make, and its indexes. A diagram of tables, columns and keys has no place for them.
   */
  rules(): Promise<string[]>;
  /**
   * Faster than `describe` for many scripts that create one table each, whose name ends in
   * `_` and the place of the script in the list. `base` runs before them.
   */
  describeMany(base: string, scripts: string[]): Promise<Description[]>;
  /** Every word that means something to the database, and whether it is a name only in quotes. */
  keywords(): Promise<Keyword[]>;
  /** Runs more statements in the database that the last script left. One entry for each. */
  query(script: string): Promise<Rows[]>;
  stop(): Promise<void>;
}

export interface Description {
  facts: Fact[];
  rules: string[];
  /** Why the database did not take the script. */
  refusal?: string;
}

interface Rule {
  owner: string;
  rule: string;
}

export interface Keyword {
  word: string;
  isReserved: boolean;
}

export interface Rows {
  columns: string[];
  rows: unknown[][];
}

export interface Fact {
  /** What every database can hold, such as `column orders.id #1 not null`. */
  fact: string;
  /** Type and default, which each database writes in its own way. */
  detail: string;
}

/** The facts of `script`, or the refusal as one fact, so that it shows up in a comparison. */
export async function judge(database: Judge, script: string): Promise<Fact[]> {
  return database.describe(script).catch((error: Error) => [{ fact: `REFUSED: ${error.message}`, detail: "" }]);
}

export const inFull = ({ fact, detail }: Fact): string => (detail ? `${fact} : ${detail}` : fact);
export const portable = ({ fact }: Fact): string => fact;

/** What `actual` lacks of `expected` (-) and has too much (+). */
export function compare(expected: Fact[], actual: Fact[], text: (fact: Fact) => string = inFull): string[] {
  const refusal = actual.find(({ fact }) => fact.startsWith("REFUSED"));
  if (refusal) return [refusal.fact];
  const missing = expected.map(text);
  const extra: string[] = [];
  for (const fact of actual.map(text)) {
    const at = missing.indexOf(fact);
    if (at < 0) extra.push(fact);
    else missing.splice(at, 1);
  }
  return [...missing.map((fact) => `- ${fact}`), ...extra.map((fact) => `+ ${fact}`)].sort((a, b) => (a.slice(2) < b.slice(2) ? -1 : 1));
}

/** Gives each script of `describeMany` the lines about its own table. */
function splitByTable(facts: Fact[], rules: Rule[], refusals: (string | undefined)[]): Description[] {
  const parts: Description[] = refusals.map((refusal) => ({ facts: [], rules: [], refusal }));
  for (const fact of facts) parts[Number(/^(?:table|column|primary key|unique|foreign key) \w+_(\d+)\b/.exec(fact.fact)?.[1])]?.facts.push(fact);
  for (const { owner, rule } of rules) parts[Number(/_(\d+)$/.exec(owner)?.[1])]?.rules.push(rule);
  return parts;
}

const POSTGRES_FACTS = `
  with own as (
    select oid, nspname from pg_namespace where nspname not like 'pg\\_%' and nspname <> 'information_schema'
  ), tables as (
    select c.oid, c.relname as name from pg_class c join own on own.oid = c.relnamespace
    where c.relkind in ('r', 'p', 'f') and not c.relispartition
  ), columns as (
    select t.oid, t.name as table_name, a.attname as name, a.attnum, a.attnotnull, format_type(a.atttypid, a.atttypmod) as type,
      row_number() over (partition by t.oid order by a.attnum) as place, a.attgenerated <> '' as is_generated,
      a.attidentity <> '' or pg_get_expr(d.adbin, d.adrelid) like 'nextval(%' as counts_up,
      pg_get_expr(d.adbin, d.adrelid) as default_value
    from tables t join pg_attribute a on a.attrelid = t.oid and a.attnum > 0 and not a.attisdropped
      left join pg_attrdef d on d.adrelid = t.oid and d.adnum = a.attnum
  ), keys as (
    select k.*, (select string_agg(a.attname, ', ' order by p.place) from unnest(k.conkey) with ordinality p(num, place)
      join pg_attribute a on a.attrelid = k.conrelid and a.attnum = p.num) as columns
    from pg_constraint k
  )
  select 'table ' || name || coalesce(' -- ' || obj_description(oid, 'pg_class'), '') as fact, '' as detail from tables
  union all
  select 'column ' || table_name || '.' || name || ' #' || place || case when attnotnull then ' not null' else '' end ||
      case when counts_up then ' counts up' else '' end || coalesce(' -- ' || col_description(oid, attnum), ''),
    type || case when default_value is null or counts_up or is_generated then '' else ' default ' || default_value end from columns
  union all
  select 'primary key ' || t.name || ' (' || k.columns || ')', '' from keys k join tables t on t.oid = k.conrelid where k.contype = 'p'
  union
  select 'unique ' || t.name || ' (' || a.attname || ')', '' from pg_index i join tables t on t.oid = i.indrelid
    join pg_attribute a on a.attrelid = i.indrelid and a.attnum = i.indkey[0]
    where i.indisunique and not i.indisprimary and i.indnkeyatts = 1 and i.indpred is null
  union
  select 'foreign key ' || t.name || ' (' || k.columns || ') to ' || p.name || ' (' ||
      (select string_agg(a.attname, ', ' order by r.place) from unnest(k.confkey) with ordinality r(num, place)
        join pg_attribute a on a.attrelid = k.confrelid and a.attnum = r.num) || ')' ||
      case k.confdeltype when 'c' then ' on delete cascade' when 'n' then ' on delete set null' when 'd' then ' on delete set default'
        when 'r' then ' on delete restrict' else '' end ||
      case k.confupdtype when 'c' then ' on update cascade' when 'n' then ' on update set null' when 'd' then ' on update set default'
        when 'r' then ' on update restrict' else '' end, ''
    from keys k join tables t on t.oid = k.conrelid join tables p on p.oid = k.confrelid
    where k.contype = 'f' and array_length(k.conkey, 1) = 1
`;

const POSTGRES_RULES = `
  with own as (
    select c.oid, c.relname as owner from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname not like 'pg\\_%' and n.nspname <> 'information_schema' and not c.relispartition
  )
  select owner, pg_get_constraintdef(k.oid) as rule from pg_constraint k join own on own.oid = k.conrelid
    where k.contype in ('c', 'x') or k.contype in ('u', 'f') and array_length(k.conkey, 1) > 1
  union all
  select owner, case when i.indisunique then 'UNIQUE ' else '' end || 'INDEX' || regexp_replace(pg_get_indexdef(i.indexrelid), '^.* USING \\w+', '')
    from pg_index i join own on own.oid = i.indrelid
    where (not i.indisunique or i.indnkeyatts > 1 or i.indpred is not null or i.indexprs is not null) and not i.indisprimary
      and not exists (select from pg_constraint k where k.conindid = i.indexrelid and k.contype in ('u', 'x'))
  union all
  select owner, 'GENERATED ALWAYS AS (' || pg_get_expr(d.adbin, d.adrelid) || ')' from pg_attribute a join own on own.oid = a.attrelid
    join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum where a.attgenerated <> ''
  order by 1, 2
`;

const EMPTY_POSTGRES = `
  rollback;
  reset all;
  do $$ declare name text; begin
    for name in select nspname from pg_namespace where nspname not like 'pg\\_%' and nspname <> 'information_schema' loop
      execute format('drop schema %I cascade', name);
    end loop;
    for name in select extname from pg_extension where extname <> 'plpgsql' loop
      execute format('drop extension if exists %I cascade', name);
    end loop;
  end $$;
  create schema public;
`;

export async function startPostgres(): Promise<Judge & { database: PGlite }> {
  const database = await PGlite.create();
  let isEmpty = false;
  const run = async (script: string, isKept = false) => {
    await database.exec(isEmpty ? "rollback" : EMPTY_POSTGRES);
    // To roll everything back is faster than to delete it, unless the script itself ends the transaction.
    isEmpty = !isKept && !/\b(?:begin|commit|end)\s*;/i.test(script);
    if (isEmpty) await database.exec("begin");
    // `COPY … FROM stdin` is the only statement whose rows are not SQL. The rows do not matter here.
    await database.exec(script.replace(/^copy [^;]* from stdin[^;]*;\r?\n[^]*?^\\\.$/gim, ""));
  };
  const readFacts = async () => (await database.query<Fact>(`select * from (${POSTGRES_FACTS}) facts order by fact collate "C"`)).rows;
  const readRules = async () => (await database.query<Rule>(POSTGRES_RULES)).rows;
  return {
    database,
    async describe(script) {
      await run(script);
      return readFacts();
    },
    async describeMany(base, scripts) {
      await run(base);
      const refusals: (string | undefined)[] = [];
      for (const script of scripts) {
        await database.exec("savepoint before_script");
        refusals.push(await database.exec(script).then(() => undefined, (error: Error) => error.message));
        if (refusals.at(-1)) await database.exec("rollback to before_script");
      }
      return splitByTable(await readFacts(), await readRules(), refusals);
    },
    async dump(script, further = []) {
      await run(script, true);
      for (const more of further) await database.exec(more).catch(() => undefined);
      return (await pgDump({ pg: database })).text();
    },
    rules: async () => (await readRules()).map(({ rule }) => rule),
    keywords: async () => (await database.query<Keyword>(
      `select word, catcode in ('R', 'T') as "isReserved" from pg_get_keywords() order by word collate "C"`,
    )).rows,
    async query(script) {
      // In an open transaction, one refused statement would block all that follow.
      if (isEmpty) await database.exec("commit");
      isEmpty = false;
      const results = await database.exec(script, { rowMode: "array" });
      return results.map(({ fields, rows }) => ({ columns: fields.map(({ name }) => name), rows: rows as unknown as unknown[][] }));
    },
    stop: () => database.close(),
  };
}

const MYSQL_FACTS = `
  select concat('table ', table_name, if(table_comment = '', '', concat(' -- ', table_comment))) as fact, '' as detail
    from information_schema.tables where table_schema = database() and table_type = 'BASE TABLE'
  union all
  select concat('column ', c.table_name, '.', column_name, ' #', ordinal_position, if(is_nullable = 'NO', ' not null', ''),
      if(extra like '%auto_increment%', ' counts up', ''), if(column_comment = '', '', concat(' -- ', column_comment))),
    concat(column_type, if(column_default is null or generation_expression <> '', '', concat(' default ', column_default)),
      if(extra like '%on update%', regexp_replace(extra, '.*(on update .*)', ' $1', 1, 0, 'i'), ''))
    from information_schema.columns c join information_schema.tables t using (table_schema, table_name)
    where c.table_schema = database() and table_type = 'BASE TABLE'
  union all
  select concat('primary key ', table_name, ' (', group_concat(column_name order by seq_in_index separator ', '), ')'), ''
    from information_schema.statistics where table_schema = database() and index_name = 'PRIMARY' group by table_name
  union all
  select concat('unique ', table_name, ' (', min(column_name), ')'), ''
    from information_schema.statistics where table_schema = database() and index_name <> 'PRIMARY' and non_unique = 0
    group by table_name, index_name having count(*) = 1 and min(column_name) is not null
  union all
  select concat('foreign key ', k.table_name, ' (', min(column_name), ') to ', k.referenced_table_name, ' (', min(referenced_column_name), ')',
      if(min(delete_rule) = 'NO ACTION', '', concat(' on delete ', lower(min(delete_rule)))),
      if(min(update_rule) = 'NO ACTION', '', concat(' on update ', lower(min(update_rule))))), ''
    from information_schema.key_column_usage k join information_schema.referential_constraints r
      on r.constraint_schema = k.constraint_schema and r.constraint_name = k.constraint_name and r.table_name = k.table_name
    where k.table_schema = database() and k.referenced_table_name is not null
    group by k.table_name, k.constraint_name, k.referenced_table_name having count(*) = 1
`;

const MYSQL_RULES = `
  select table_name as owner, concat('CHECK ', check_clause) as rule
    from information_schema.check_constraints c join information_schema.table_constraints t using (constraint_schema, constraint_name)
    where constraint_schema = database() and constraint_type = 'CHECK'
  union all
  select table_name, concat(if(non_unique, '', 'UNIQUE '), 'INDEX (', group_concat(coalesce(column_name, expression) order by seq_in_index separator ', '), ')')
    from information_schema.statistics where table_schema = database() and index_name <> 'PRIMARY'
    group by table_name, index_name, non_unique having min(non_unique) = 1 or count(*) > 1 or min(column_name) is null
  union all
  select table_name, concat('FOREIGN KEY (', group_concat(column_name order by ordinal_position separator ', '), ')')
    from information_schema.key_column_usage where table_schema = database() and referenced_table_name is not null
    group by table_name, constraint_name having count(*) > 1
  union all
  select table_name, concat('GENERATED ALWAYS AS (', generation_expression, ')') from information_schema.columns
    where table_schema = database() and generation_expression <> ''
  order by 1, 2
`;

/** The name of the database in the scripts of the catalogue. Each judge has its own, so that guards can run side by side. */
const DATABASE = "guards_database";

/** Uses the MySQL server that `GUARDS_MYSQL_URL` names, in a database of its own that it deletes at the end. */
export async function startMySQL(url: string | undefined): Promise<Judge> {
  if (!url) throw new Error("GUARDS_MYSQL_URL does not name a MySQL server.");
  const own = `guards_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
  const database = await mysql.createConnection({ uri: url, multipleStatements: true, charset: "utf8mb4" });
  // What it refuses depends on these: the length of a file name, and the length of CURRENT_USER.
  const [[server]] = await database.query<mysql.RowDataPacket[]>("select concat(regexp_substr(version(), '^[0-9]+.[0-9]+'), ', ', current_user(), ', ', @@innodb_file_per_table) as facts");
  if (server.facts !== "8.4, root@%, 1") {
    await database.end();
    throw new Error(`The known lists hold for a MySQL as guards/README.md starts it: 8.4, root@%, a file for each table. This one is ${server.facts}`);
  }
  const run = async (script: string) => {
    await database.query(`unlock tables; rollback; set session sql_mode = default; set foreign_key_checks = 1; set names utf8mb4;
      drop database if exists ${own}; create database ${own}; use ${own}`);
    await database.query(script.replaceAll(DATABASE, own));
  };
  const readFacts = async () => {
    const [rows] = await database.query<mysql.RowDataPacket[]>(MYSQL_FACTS);
    const facts = rows.map(({ fact, detail }) => ({ fact: String(fact), detail: String(detail).replaceAll(own, DATABASE) }));
    // Two equal keys are one fact. MySQL itself would also drop names that differ only in capitals or accents.
    return [...new Map(facts.map((fact) => [`${fact.fact}\n${fact.detail}`, fact])).values()]
      .sort((a, b) => (a.fact < b.fact ? -1 : 1));
  };
  const readRules = async () => (await database.query<mysql.RowDataPacket[]>(MYSQL_RULES))[0] as Rule[];
  return {
    async describe(script) {
      await run(script);
      return readFacts();
    },
    async describeMany(base, scripts) {
      await run(base);
      const refusals: (string | undefined)[] = [];
      for (const script of scripts) {
        refusals.push(await database.query(script.replaceAll(DATABASE, own)).then(() => undefined, (error: Error) => error.message));
      }
      return splitByTable(await readFacts(), await readRules(), refusals);
    },
    async dump(script, further = []) {
      await run(script);
      for (const more of further) await database.query(more.replaceAll(DATABASE, own)).catch(() => undefined);
      const [tables] = await database.query<mysql.RowDataPacket[]>("show full tables where table_type = 'BASE TABLE'");
      const parts = ["SET FOREIGN_KEY_CHECKS=0;"];
      for (const row of tables) {
        const [[table]] = await database.query<mysql.RowDataPacket[]>("show create table ??", [Object.values(row)[0]]);
        parts.push(`${String(table["Create Table"])};`);
      }
      return parts.join("\n\n").replaceAll(own, DATABASE);
    },
    rules: async () => (await readRules()).map(({ rule }) => rule),
    async keywords() {
      const [rows] = await database.query<mysql.RowDataPacket[]>(
        "select lower(word) as word, reserved as isReserved from information_schema.keywords order by word",
      );
      return rows.map(({ word, isReserved }) => ({ word: String(word), isReserved: Boolean(isReserved) }));
    },
    async query(script) {
      // The driver has a list for a single statement, and a list of lists for several.
      const [rows, fields] = await database.query({ sql: script, rowsAsArray: true }) as unknown as [unknown[], unknown[]];
      const isSingle = !Array.isArray(fields?.[0]) && !(fields ?? []).includes(undefined);
      const results = isSingle ? [[rows, fields]] : rows.map((result, index) => [result, fields[index]]);
      return results.map(([result, names]) => ({
        columns: ((names ?? []) as mysql.FieldPacket[]).map(({ name }) => name), rows: Array.isArray(result) ? result as unknown[][] : [],
      }));
    },
    async stop() {
      await database.query(`drop database if exists ${own}`);
      await database.end();
    },
  };
}
