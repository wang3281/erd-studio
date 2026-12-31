import { Parser } from "@dbml/core";
import mermaid from "mermaid";
import { startMySQL, startPostgres, type Fact } from "../lib/judges";
import { writeDBML, writeMermaid, writeSelects, writeSQL, type Drawing, type Export, type Schema, type SQLDialect } from "../product/export";

export type Format = SQLDialect | "dbml" | "mermaid";

/** A busy machine needs minutes for some thousand tables, and that says nothing about the app. */
export const DATABASE_LIMIT = 900_000;

/** A format that the app writes, and the official reader of that format. */
export interface Target {
  format: Format;
  write(schema: Schema): Export;
  /** What the reader finds in a text, as facts of the kind that the databases give. It rejects a text that it refuses. */
  read(text: string, drawing: Drawing): Promise<Fact[]>;
  /** The names of the columns that the query template of each table gives, or null if it is not one query that runs. */
  select?(schema: Schema): Promise<(string[] | null)[]>;
  /** The rows of the queries, in the database that the last text left. */
  query?(script: string): Promise<unknown[][][]>;
  stop(): Promise<void>;
}

const fact = (text: string): Fact => ({ fact: text, detail: "" });

/**
 * Whether a script says something else on a server with other settings. Both databases have
 * a setting for the backslash in quotes, which is an ordinary sign or changes the next one.
 * MySQL has no spelling that is the same in both ways, so there only the end of a text counts.
 */
function dependsOnSettings(script: string, format: SQLDialect): boolean {
  const escaped = /'(?:[^'\\]|''|\\[^])*'/.source;
  const others = `${/--.*|"(?:[^"]|"")*"|`(?:[^`]|``)*`/.source}${format === "postgresql" ? `|\\bE${escaped}` : ""}`;
  const [ordinary, changing] = [/'(?:[^']|'')*'/.source, escaped].map((literal, index) =>
    script.replace(new RegExp(`${others}|(${literal})`, "g"), (_, text?: string) => {
      if (!text || format === "mysql") return "''";
      return index ? text.replace(/\\([^])/g, "$1") : text;
    }));
  return ordinary !== changing;
}

export async function startSQL(format: SQLDialect): Promise<Target> {
  const judge = format === "postgresql" ? await startPostgres() : await startMySQL(process.env.GUARDS_MYSQL_URL!);
  return {
    format,
    write: (schema) => writeSQL(schema, format),
    read: async (text) => [
      ...(await judge.describe(text)).map(({ fact, detail }) => ({ fact: / default (?!null\b)/i.test(detail) ? `${fact} (has a default)` : fact, detail })),
      ...(dependsOnSettings(text, format) ? [fact("statement that a setting of the server changes")] : []),
    ],
    async select(schema) {
      const found: (string[] | null)[] = [];
      for (const query of writeSelects(schema, format)) {
        const results = await judge.query(query).catch(() => []);
        found.push(results.length === 1 ? results[0].columns : null);
      }
      return found;
    },
    query: async (script) => (await judge.query(script)).map(({ rows }) => rows),
    stop: () => judge.stop(),
  };
}

const note = (text: string | null | undefined) => (text ? ` -- ${text}` : "");

/** An end of a relation in a diagram language, which says how many rows there can be. */
const pair = (ends: string[], actions = "") => `relation ${ends.sort().join(" to ")}${actions}`;

/** White space, control characters, and quotes around a text do not count. */
const isSameText = (...texts: [string, string]) => {
  const [a, b] = texts.map((text) => text.replace(/[\s\p{Cc}]+/gu, "").replace(/^'(.*)'$/, "$1"));
  return a === b;
};

export const dbml: Target = {
  format: "dbml",
  write: writeDBML,
  async read(text, { tables }) {
    const { schemas } = new Parser().parse(text, "dbmlv2");
    const full = (schema: string | null | undefined, name: string) => (schema && schema !== "public" ? `${schema}.${name}` : name);
    const facts = schemas.flatMap((schema) => schema.tables.flatMap((table) => {
      const name = full(schema.name, table.name);
      const inline = table.fields.filter(({ pk }) => pk).map((field) => field.name);
      const keys = [inline, ...table.indexes.filter(({ pk }) => pk).map(({ columns }) => columns.map(({ value }) => String(value)))].filter(({ length }) => length);
      return [
        fact(`table ${name}${note(table.note)}`),
        ...table.fields.map((field, index) => ({
          fact: `column ${name}.${field.name} #${index + 1}${field.not_null || keys.flat().includes(field.name) ? " not null" : ""}`
            + `${field.increment ? " counts up" : ""}${note(field.note)}${field.dbdefault && !/^\(?null\)?$/i.test(String(field.dbdefault.value)) ? " (has a default)" : ""}`,
          detail: [full(field.type.schemaName, field.type.type_name), field.dbdefault?.value].filter((part) => part !== undefined).join(" default "),
        })),
        ...keys.map((columns) => fact(`primary key ${name} (${columns.join(", ")})`)),
        ...table.fields.filter(({ unique }) => unique).map((field) => fact(`unique ${name} (${field.name})`)),
      ];
    }));
    // Types and defaults are found by their places, because a fact has only names.
    schemas[0]?.tables.forEach((table, index) => table.fields.forEach(({ type, dbdefault }, place) => {
      const drawn = tables[index]?.name === table.name ? tables[index].columns[place] : undefined;
      if (!drawn) return;
      const shown = type.type_name.startsWith(`${type.schemaName}.`) ? type.type_name : full(type.schemaName, type.type_name);
      if (!isSameText(drawn.type, shown)) facts.push({ fact: `column ${table.name}.${drawn.name} has the type ${shown}`, detail: "" });
      if (dbdefault && !isSameText(drawn.defaultValue ?? "", String(dbdefault.value))) facts.push({ fact: `column ${table.name}.${drawn.name} has another default`, detail: "" });
    }));
    const refs = schemas.flatMap(({ refs }) => refs).map(({ endpoints, onDelete, onUpdate }) => fact(pair(
      endpoints.map((end) => `${full(end.schemaName, end.tableName)} (${end.fieldNames.join(", ")}) ${end.relation === "*" ? "many" : "one"}`),
      `${onDelete ? ` on delete ${onDelete}` : ""}${onUpdate ? ` on update ${onUpdate}` : ""}`,
    )));
    return [...facts, ...refs];
  },
  stop: async () => {},
};

/** Mermaid has no quotes for some names, so it is enough that a reader still sees the letters and digits. */
export const letters = (text: string) => text.normalize("NFKC").replace(/[^\p{L}\p{N}]/gu, "");
const isReadable = (drawn: string, ...shown: string[]) => shown.some((text) => letters(text).includes(letters(drawn)));

export const mermaidER: Target = {
  format: "mermaid",
  write: writeMermaid,
  async read(text, { tables }) {
    const model = (await mermaid.prepare(text)).parse.model as MermaidModel;
    // The app writes no other statement, so whatever else is there came out of a name or a comment.
    const { entities, relationships, direction, warnings, ...others } = model;
    const facts = [...Object.entries(others).filter(([, value]) => value.length), ...Object.entries((await mermaid.parse(text)).config)]
      .map(([part]) => fact(`statement ${part}`));
    if (direction !== "TB") facts.push(fact(`statement direction ${direction}`));
    facts.push(...warnings.map(() => fact("statement that Mermaid warns of")));
    // From here on, tables and columns have the names of the drawing. Where Mermaid shows another one, a fact says so.
    const names = new Map(entities.map(({ name }, index) => [name, tables[index]?.name ?? name]));
    for (const [index, { name, alias, attributes }] of entities.entries()) {
      const table = names.get(name)!;
      facts.push(fact(`table ${table}`));
      if (!isReadable(table, name, alias)) facts.push(fact(`table ${table} is shown as ${name}`));
      const seen = new Set<string>();
      attributes.forEach((attribute, place) => {
        const drawn = tables[index]?.columns[place];
        const column = `column ${table}.${drawn?.name ?? attribute.name}`;
        const shown = `${attribute.name} ${attribute.comment}`;
        const isSame = isReadable(drawn?.comment ?? "", attribute.comment);
        facts.push({ fact: `${column} #${place + 1} ${attribute.keys.join()}${note(isSame ? drawn?.comment : attribute.comment)}`, detail: "" });
        if (drawn && !isReadable(drawn.name, shown)) facts.push(fact(`${column} is shown as ${attribute.name}`));
        if (drawn && !isReadable(drawn.type, attribute.type)) facts.push(fact(`${column} has the type ${attribute.type}`));
        if (seen.has(shown)) facts.push(fact(`${column} looks like another one`));
        seen.add(shown);
      });
    }
    const count = { onlyOne: "one", zeroOrOne: "one", zeroOrMore: "many", oneOrMore: "many", mdParent: "parent" };
    return [...facts, ...relationships.map(({ from, to }) => fact(pair([from, to].map((end) => `${names.get(end.name)} ${count[end.cardinality]}`))))];
  },
  stop: async () => {},
};

interface MermaidModel extends Record<"title" | "accTitle" | "accDescr", string>, Record<"subgraphs" | "classes" | "warnings", unknown[]> {
  direction: string;
  entities: { name: string; alias: string; attributes: { type: string; name: string; keys: string[]; comment: string }[] }[];
  relationships: Record<"from" | "to", { name: string; cardinality: "onlyOne" | "zeroOrOne" | "zeroOrMore" | "oneOrMore" | "mdParent" }>[];
}
