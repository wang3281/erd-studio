import { DatabaseSync } from "node:sqlite";
import type { Fact } from "./judges";

const FACTS = `
  with tables as (
    select name, sql from pragma_table_list l join sqlite_schema using (type, name) where l.schema = 'main' and type = 'table' and name not like 'sqlite_%'
  ), columns as (
    select t.name as owner, t.sql, c.*, row_number() over (partition by t.name order by cid) as place, count(nullif(pk, 0)) over (partition by t.name) as keys
    from tables t join pragma_table_xinfo(t.name) c where c.hidden <> 1
  )
  select 'table ' || name as fact, '' as detail from tables
  union all
  -- By an old mistake, that the manual names, a column of a primary key can hold null here if nobody forbids it.
  select 'column ' || owner || '.' || name || ' #' || place || iif("notnull" or pk, ' not null', '') || iif(pk and keys = 1 and sql like '%autoincrement%', ' counts up', ''),
    type || iif(dflt_value is null, '', ' default ' || dflt_value) from columns
  union all
  select 'primary key ' || owner || ' (' || group_concat(name, ', ' order by pk) || ')', '' from columns where pk group by owner
  union
  select 'unique ' || t.name || ' (' || min(c.name) || ')', '' from tables t join pragma_index_list(t.name) i join pragma_index_info(i.name) c
    where i."unique" and i.origin <> 'pk' and not i.partial group by t.name, i.name having count(*) = 1 and min(c.cid) >= 0
  union
  select 'foreign key ' || t.name || ' (' || k."from" || ') to ' || p.name || ' (' ||
      coalesce(k."to", (select name from columns c where c.owner = p.name and c.pk)) || ')' ||
      iif(k.on_delete = 'NO ACTION', '', ' on delete ' || lower(k.on_delete)) || iif(k.on_update = 'NO ACTION', '', ' on update ' || lower(k.on_update)), ''
    from tables t join pragma_foreign_key_list(t.name) k join tables p on p.name = k."table" collate nocase
    where not exists (select 1 from pragma_foreign_key_list(t.name) other where other.id = k.id and other.seq > 0)
`;

/** What a real SQLite makes of a script, in the words of the other judges. Throws if it refuses the script. */
export function describeInSQLite(script: string): Fact[] {
  const database = new DatabaseSync(":memory:");
  try {
    database.exec(script);
    return (database.prepare(FACTS).all() as unknown as Fact[]).map(({ fact, detail }) => ({ fact, detail }));
  } finally {
    database.close();
  }
}
