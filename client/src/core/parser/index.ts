import { blankCopyData } from "./copyData";
import { tokenize } from "./tokenizer";
import { parse } from "./parser";
import { inferRelations } from "./inferRelations";
import type { ParseResult } from "../model/types";
import { createSchema } from "../model/factory";

export { tokenize } from "./tokenizer";

export function parseDDL(ddl: string): ParseResult {
  const sql = blankCopyData(ddl);
  const tokens = tokenize(sql);
  const { entities, relations, alters, foreignKeys, unreadKeys, namedTables, errors, warnings } = parse(tokens, sql);

  const inferred = inferRelations(entities, relations);

  const schema = createSchema({ name: "Imported" });
  schema.entities = entities;
  schema.relations = [...relations, ...inferred];

  return { schema, alters, foreignKeys, unreadKeys, namedTables, errors, warnings };
}
