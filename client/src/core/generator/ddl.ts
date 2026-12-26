import { getRelationFlow } from "../model/graph";
import { getPrimaryKeyColumns } from "../model/keys";
import type { Column, Entity, ERDSchema, ReferentialAction, Relation, WrittenName } from "../model/types";

export type SQLDialect = "postgresql" | "mysql";

export interface GenerateDDLOptions {
  dialect?: SQLDialect;
  /** Called for every column whose default value is left out, because it is not known to be safe SQL. */
  onDefaultOmitted?: (column: Column) => void;
}

export function normalizeSingleLineText(text: string): string {
  return text
    .replace(/[\r\n\t\u2028\u2029]+/g, " ")
    .replace(/\p{Cc}/gu, "");
}

function quoteString(text: string, dialect: SQLDialect): string {
  // Strip NUL and control characters and collapse newlines to single spaces so
  // string literals stay single-line and safe across SQL clients and round-trips.
  const clean = normalizeSingleLineText(text);
  // MySQL treats backslash as an escape character inside string literals
  // (unless NO_BACKSLASH_ESCAPES is set). In PostgreSQL that depends on
  // standard_conforming_strings, except in a string that starts with E.
  const prefix = dialect === "postgresql" && clean.includes("\\") ? "E" : "";
  return `${prefix}'${clean.replace(/\\/g, "\\\\").replace(/'/g, "''")}'`;
}

function hasUnsafeSqlSequence(text: string): boolean {
  return (
    /[\u2028\u2029\p{Cc}]/u.test(text) ||
    text.includes(";") ||
    text.includes("--") ||
    text.includes("/*") ||
    text.includes("*/")
  );
}

const RESERVED_IDENTIFIERS = new Set([
  "ACTION", "ADD", "ALL", "ALTER", "AND", "ANY", "AS", "ASC", "AUTO_INCREMENT",
  "BETWEEN", "BIGINT", "BIGSERIAL", "BINARY", "BLOB", "BOOLEAN", "BY", "CASCADE",
  "CASE", "CAST", "CHANGE", "CHAR", "CHECK", "CLOB", "COLLATE", "COLUMN", "COMMENT",
  "CONSTRAINT", "CREATE", "CROSS", "CURRENT_DATE", "CURRENT_TIME", "CURRENT_TIMESTAMP",
  "CURRENT_USER", "DATE", "DATETIME", "DECIMAL", "DEFAULT", "DELETE", "DESC",
  "DISTINCT", "DO", "DOUBLE", "DROP", "ELSE", "END", "EXCEPT", "EXISTS", "EXPLAIN",
  "FALSE", "FETCH", "FLOAT", "FOR", "FOREIGN", "FROM", "FULL", "GRANT", "GROUP",
  "HAVING", "IF", "IN", "INDEX", "INNER", "INSERT", "INT", "INTEGER", "INTERSECT",
  "INTO", "IS", "JOIN", "JSON", "JSONB", "KEY", "LATERAL", "LEFT", "LIKE", "LIMIT",
  "LOCALTIME", "LOCALTIMESTAMP", "LOCK", "MODIFY", "NATURAL", "NO", "NOT", "NULL",
  "NUMERIC", "OFFSET", "ON", "ONLY", "OR", "ORDER", "OUTER", "PRIMARY", "REFERENCES",
  "RENAME", "RESTRICT", "RETURNING", "REVOKE", "RIGHT", "SELECT", "SERIAL",
  "SESSION_USER", "SET", "SHOW", "SMALLINT", "SOME", "TABLE", "TEXT", "THEN", "TIME",
  "TIMESTAMP", "TINYINT", "TO", "TRUE", "TYPE", "UNION", "UNIQUE", "UNSIGNED",
  "UPDATE", "USE", "USER", "USING", "UUID", "VALUES", "VARCHAR", "WHEN", "WHERE",
  "WINDOW", "WITH", "ZEROFILL",
]);

export function quoteIdentifier({ name, unquotedName }: WrittenName, dialect: SQLDialect): string {
  const isUnquoted = unquotedName === name;
  const cleaned = normalizeSingleLineText(name);
  const safeName = cleaned.trim().length > 0 ? cleaned : "unnamed";
  // PostgreSQL turns a name without quotes into lower case. A name with capitals
  // keeps them only in quotes, unless the DDL it came from had none either.
  const bareName = dialect === "mysql" || isUnquoted
    ? /^[A-Za-z_][A-Za-z0-9_]*$/
    : /^[a-z_][a-z0-9_]*$/;
  if (bareName.test(safeName) && !RESERVED_IDENTIFIERS.has(safeName.toUpperCase())) {
    return safeName;
  }
  if (dialect === "mysql") {
    return `\`${safeName.replace(/`/g, "``")}\``;
  }
  // This one needs quotes for another reason, so write what PostgreSQL made of it.
  const stored = isUnquoted ? safeName.replace(/[A-Z]+/g, (letters) => letters.toLowerCase()) : safeName;
  return `"${stored.replace(/"/g, '""')}"`;
}

interface ParsedEnumOrSet {
  kind: "ENUM" | "SET";
  literals: string[];
}

function parseEnumOrSetValues(inner: string, allowBackslashEscapes: boolean): string[] | null {
  const values: string[] = [];
  let i = 0;

  while (i < inner.length) {
    while (i < inner.length && inner[i] === " ") i++;
    if (i >= inner.length || inner[i] !== "'") return null;

    const parsed = parseSqlStringLiteralPrefix(inner, allowBackslashEscapes, i);
    if (!parsed) return null;
    values.push(parsed.value);
    i = parsed.endIndex;

    while (i < inner.length && inner[i] === " ") i++;
    if (i === inner.length) break;
    if (inner[i] !== ",") return null;
    i++;
    while (i < inner.length && inner[i] === " ") i++;
    if (i >= inner.length) return null;
  }

  return values.length > 0 ? values : null;
}

function parseEnumOrSetType(trimmed: string, dialect: SQLDialect): ParsedEnumOrSet | null {
  if (hasUnsafeSqlSequence(trimmed)) return null;
  const match = /^(ENUM|SET)\s*\((.*)\)$/i.exec(trimmed);
  if (!match) return null;

  const kind = match[1].toUpperCase() as "ENUM" | "SET";
  const inner = match[2];
  // MySQL re-imports retain raw `\\`/`\'`-escaped ENUM/SET literals from
  // parseDDL, so try MySQL backslash parsing first for MySQL exports (keeping
  // MySQL generateDDL -> parseDDL round-trips idempotent), falling back to
  // SQL-standard `''` for PG-style trailing backslashes like `ENUM('a\','b')`.
  const preferBackslash = dialect === "mysql";
  const values =
    parseEnumOrSetValues(inner, preferBackslash) ??
    parseEnumOrSetValues(inner, !preferBackslash);
  if (!values) return null;
  return {
    kind,
    literals: values.map((v) => quoteString(v, dialect)),
  };
}

const SAFE_TYPE_PARAM = "(?:\\d+(?: (?:CHAR|BYTE))?|[A-Za-z_][A-Za-z0-9_]*)";
const SAFE_SQL_TYPE_RE = new RegExp(
  "^(?:DOUBLE PRECISION|(?:CHARACTER|CHAR) VARYING|NATIONAL (?:CHARACTER|CHAR)(?: VARYING)?|BIT VARYING|LONG (?:VARCHAR|VARBINARY)|[A-Za-z_][A-Za-z0-9_]*(?:\\.[A-Za-z_][A-Za-z0-9_]*)?)" +
    `(?: ?\\( ?${SAFE_TYPE_PARAM}(?: ?, ?${SAFE_TYPE_PARAM}){0,2} ?\\))?` +
    "(?: (?:WITH TIME ZONE|WITHOUT TIME ZONE|UNSIGNED(?: ZEROFILL)?|SIGNED|ZEROFILL))?" +
    "(?:\\[\\d*\\]){0,4}$",
  "i",
);

const DISALLOWED_TYPE_KEYWORDS = new Set([
  // DDL / DML / DCL / TCL / utility statement keywords
  "DROP", "SELECT", "DELETE", "INSERT", "UPDATE", "CREATE", "ALTER",
  "GRANT", "REVOKE", "TRUNCATE", "MERGE", "REPLACE", "EXEC", "EXECUTE",
  "CALL", "BEGIN", "COMMIT", "ROLLBACK", "SAVEPOINT", "RELEASE",
  "PRAGMA", "ATTACH", "DETACH", "COPY", "VACUUM", "ANALYZE", "ANALYSE",
  "REINDEX", "PREPARE", "DEALLOCATE", "DECLARE", "FETCH", "EXPLAIN",
  "SHOW", "USE", "LOCK", "RENAME", "MODIFY", "ADD", "CHANGE", "DO",
  "TRANSACTION",
  // Column / table constraint, generated-column, FK action & conflict keywords
  "AS", "CHECK", "DEFAULT", "PRIMARY", "FOREIGN", "REFERENCES", "UNIQUE",
  "CONSTRAINT", "GENERATED", "ALWAYS", "STORED", "VIRTUAL", "IDENTITY",
  "COLLATE", "AUTO_INCREMENT", "AUTOINCREMENT", "COMMENT", "DEFERRABLE",
  "INITIALLY", "DEFERRED", "IMMEDIATE", "KEY", "COLUMN", "CASCADE",
  "RESTRICT", "ACTION", "NO", "ABORT", "FAIL", "IGNORE", "CONFLICT", "RAISE",
  "NOT", "NULL", "ISNULL", "NOTNULL", "NOTHING",
  // Schema / database object keywords
  "TABLE", "INDEX", "INDEXED", "VIEW", "TRIGGER", "FUNCTION",
  "PROCEDURE", "DATABASE", "SCHEMA", "USER", "ROLE",
  // Query, join, expression, operator & literal keywords
  "UNION", "EXCEPT", "INTERSECT", "WHERE", "FROM", "ORDER", "GROUP",
  "HAVING", "LIMIT", "OFFSET", "INTO", "VALUES", "CASE", "WHEN", "THEN",
  "ELSE", "END", "WITH", "RETURNING", "ON", "IN", "IS", "OR", "AND",
  "JOIN", "LEFT", "RIGHT", "INNER", "OUTER", "FULL", "CROSS", "NATURAL",
  "DESC", "ASC", "DISTINCT", "CAST", "USING", "WINDOW", "LATERAL",
  "TRUE", "FALSE", "ALL", "ANY", "SOME", "BETWEEN", "LIKE", "EXISTS",
  "ESCAPE", "FOR", "TO", "BY", "IF", "OF", "ONLY",
  "ASYMMETRIC", "SYMMETRIC", "BOTH", "LEADING", "TRAILING", "PLACING", "VARIADIC",
  // Reserved niladic SQL functions
  "CURRENT_CATALOG", "CURRENT_DATE", "CURRENT_ROLE", "CURRENT_TIME",
  "CURRENT_TIMESTAMP", "CURRENT_USER", "LOCALTIME", "LOCALTIMESTAMP",
  "SESSION_USER", "SYSTEM_USER",
  // Handled by parseEnumOrSetType or modifier-only keywords
  "SET", "ENUM", "UNSIGNED", "ZEROFILL", "SIGNED",
]);

function validateSafeNonEnumSqlType(rawType: string): string | null {
  const trimmed = rawType.trim();
  if (trimmed.length === 0 || hasUnsafeSqlSequence(trimmed)) return null;
  const normalized = trimmed.replace(/ +/g, " ");
  const leadingToken = /^[A-Za-z_][A-Za-z0-9_]*/.exec(normalized);
  if (!leadingToken || DISALLOWED_TYPE_KEYWORDS.has(leadingToken[0].toUpperCase())) {
    return null;
  }
  if (!SAFE_SQL_TYPE_RE.test(normalized)) return null;
  const parenMatch = /\(([^)]*)\)/.exec(normalized);
  if (parenMatch) {
    for (const part of parenMatch[1].split(",")) {
      const param = part.trim();
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(param) && DISALLOWED_TYPE_KEYWORDS.has(param.toUpperCase())) {
        return null;
      }
    }
  }
  return normalized;
}

interface ParsedStringPrefix {
  value: string;
  endIndex: number;
}

function parseSqlStringLiteralPrefix(
  input: string,
  allowBackslashEscapes: boolean,
  startIndex = 0,
): ParsedStringPrefix | null {
  if (input[startIndex] !== "'") return null;
  let value = "";
  let i = startIndex + 1;
  while (i < input.length) {
    if (allowBackslashEscapes && input[i] === "\\" && (input[i + 1] === "\\" || input[i + 1] === "'")) {
      value += input[i + 1];
      i += 2;
      continue;
    }
    if (input[i] === "'") {
      if (input[i + 1] === "'") {
        value += "'";
        i += 2;
        continue;
      }
      return { value, endIndex: i + 1 };
    }
    value += input[i];
    i++;
  }
  return null;
}

function tryEmitStringDefault(
  trimmed: string,
  parsed: ParsedStringPrefix | null,
  dialect: SQLDialect,
  allowCast: boolean,
): string | null {
  if (!parsed) return null;
  const rest = trimmed.slice(parsed.endIndex).trim();
  const safeLiteral = quoteString(parsed.value, dialect);
  if (rest === "") return safeLiteral;
  if (allowCast && rest.startsWith("::")) {
    const castType = validateSafeNonEnumSqlType(rest.slice(2));
    if (castType !== null) {
      const normalizedCastType =
        dialect === "postgresql" ? normalizePostgresNonEnumType(castType) : castType;
      return `${safeLiteral}::${normalizedCastType}`;
    }
  }
  return null;
}

function parseStringDefault(trimmed: string, dialect: SQLDialect, allowCast: boolean): string | null {
  // MySQL re-imports retain raw `\\`/`\'`-escaped literals from parseDDL, so
  // try MySQL backslash parsing first for MySQL exports (keeping MySQL
  // generateDDL -> parseDDL round-trips idempotent), falling back to
  // SQL-standard `''` for PG-style trailing backslashes like `'a\'`.
  // PostgreSQL keeps SQL-standard `''` first and falls back to MySQL `\\`/`\'`
  // for MySQL-imported defaults like `'it\'s'`.
  const preferBackslash = dialect === "mysql";
  const primary = tryEmitStringDefault(
    trimmed,
    parseSqlStringLiteralPrefix(trimmed, preferBackslash),
    dialect,
    allowCast,
  );
  if (primary !== null) return primary;

  return tryEmitStringDefault(
    trimmed,
    parseSqlStringLiteralPrefix(trimmed, !preferBackslash),
    dialect,
    allowCast,
  );
}

const ON_UPDATE_CURRENT_TIMESTAMP =
  "(?: ON UPDATE (?:CURRENT_TIMESTAMP(?: ?\\( ?\\d{0,2} ?\\))?|NOW ?\\( ?\\d{0,2} ?\\)))?";

const SAFE_DEFAULT_FUNCTION_RE = new RegExp(
  "^(?:" +
    `CURRENT_TIMESTAMP(?: ?\\( ?\\d{0,2} ?\\))?${ON_UPDATE_CURRENT_TIMESTAMP}|` +
    `NOW ?\\( ?\\d{0,2} ?\\)${ON_UPDATE_CURRENT_TIMESTAMP}|` +
    `NULL${ON_UPDATE_CURRENT_TIMESTAMP}|` +
    "CURRENT_TIME(?: ?\\( ?\\d{0,2} ?\\))?|" +
    "LOCALTIME(?: ?\\( ?\\d{0,2} ?\\))?|" +
    "LOCALTIMESTAMP(?: ?\\( ?\\d{0,2} ?\\))?|" +
    "CURRENT_DATE(?: ?\\( ?\\))?|" +
    "CURRENT_USER|" +
    "UTC_TIMESTAMP ?\\( ?\\d{0,2} ?\\)|" +
    "UTC_TIME ?\\( ?\\d{0,2} ?\\)|" +
    "UTC_DATE ?\\( ?\\)|" +
    "UUID ?\\( ?\\)|" +
    "UUID_SHORT ?\\( ?\\)|" +
    "GEN_RANDOM_UUID ?\\( ?\\)|" +
    "UUID_GENERATE_V4 ?\\( ?\\)|" +
    "UUID_GENERATE_V1 ?\\( ?\\)|" +
    "CLOCK_TIMESTAMP ?\\( ?\\)|" +
    "STATEMENT_TIMESTAMP ?\\( ?\\)|" +
    "TRANSACTION_TIMESTAMP ?\\( ?\\)|" +
    "JSON_OBJECT ?\\( ?\\)|" +
    "JSON_ARRAY ?\\( ?\\)|" +
    "NEXTVAL ?\\( ?'[A-Za-z_][A-Za-z0-9_.]*'(?: ?:: ?REGCLASS)? ?\\)" +
    ")$",
  "i",
);

const SAFE_NUMERIC_LITERAL_RE = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?$/;
const SAFE_NUMERIC_ARITH_RE =
  /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?: ?[+\-*/] ?[+-]?(?:\d+(?:\.\d+)?|\.\d+))*$/;

function sanitizeDefaultValue(rawDefault: string, dialect: SQLDialect): string | null {
  const trimmed = rawDefault.trim();
  if (trimmed.length === 0 || hasUnsafeSqlSequence(trimmed)) return null;

  const normalized = trimmed.replace(/ +/g, " ");
  if (SAFE_NUMERIC_LITERAL_RE.test(normalized)) return normalized;
  if (/^(?:TRUE|FALSE|NULL)$/i.test(normalized)) return normalized;
  if (/^[bB]'[01]+'$/.test(normalized)) return normalized;

  if (trimmed.startsWith("'")) {
    return parseStringDefault(trimmed, dialect, true);
  }

  const arrMatch = /^ARRAY ?\[ ?\] ?:: ?(.+)$/i.exec(normalized);
  if (arrMatch) {
    const validatedType = validateSafeNonEnumSqlType(arrMatch[1]);
    if (validatedType !== null) {
      const normalizedCastType =
        dialect === "postgresql" ? normalizePostgresNonEnumType(validatedType) : validatedType;
      return `ARRAY[]::${normalizedCastType}`;
    }
    return null;
  }

  if (SAFE_DEFAULT_FUNCTION_RE.test(normalized)) {
    return dialect === "postgresql" ? normalized.replace(/ ON UPDATE .*$/i, "") : normalized;
  }

  if (trimmed.startsWith("(") && trimmed.endsWith(")")) {
    const innerRaw = trimmed.slice(1, -1).trim();
    const innerNormalized = innerRaw.replace(/ +/g, " ");
    if (innerNormalized.length === 0) return null;
    if (SAFE_NUMERIC_ARITH_RE.test(innerNormalized)) return `(${innerNormalized})`;
    if (/^(?:TRUE|FALSE|NULL)$/i.test(innerNormalized)) return `(${innerNormalized})`;
    if (SAFE_DEFAULT_FUNCTION_RE.test(innerNormalized) && !/\bON UPDATE\b/i.test(innerNormalized)) {
      return `(${innerNormalized})`;
    }
    if (innerRaw.startsWith("'")) {
      const safeStr = parseStringDefault(innerRaw, dialect, true);
      return safeStr !== null ? `(${safeStr})` : null;
    }
    return null;
  }

  return null;
}

/** MySQL's ON UPDATE CURRENT_TIMESTAMP, which is kept as part of the default value. */
export function isUpdatedByDatabase({ defaultValue }: Column): boolean {
  const normalized = defaultValue?.trim().replace(/ +/g, " ") ?? "";
  return / ON UPDATE /i.test(normalized) && SAFE_DEFAULT_FUNCTION_RE.test(normalized);
}

/** The default value alone. The NULL in front of ON UPDATE only says that there is none. */
export function getDefaultWithoutOnUpdate(column: Column): string | undefined {
  if (!isUpdatedByDatabase(column)) return column.defaultValue;
  const initial = column.defaultValue!.trim().replace(/ +ON +UPDATE .*$/i, "");
  return /^NULL$/i.test(initial) ? undefined : initial;
}

// PostgreSQL integer types that have a serial pseudo-type shorthand.
const PG_SERIAL_BY_BASE: Record<string, string> = {
  INT: "SERIAL",
  INTEGER: "SERIAL",
  BIGINT: "BIGSERIAL",
  SMALLINT: "SMALLSERIAL",
};

// MySQL unsigned integers exceed the range of the same-width signed
// PostgreSQL type, so they widen one step (pgloader's default casts).
const PG_UNSIGNED_WIDEN: Record<string, string> = {
  TINYINT: "SMALLINT",
  SMALLINT: "INTEGER",
  MEDIUMINT: "INTEGER",
  INT: "BIGINT",
  INTEGER: "BIGINT",
  BIGINT: "NUMERIC(20)",
};

const PG_SIGNED_INT_BASE: Record<string, string> = {
  TINYINT: "SMALLINT",
  SMALLINT: "SMALLINT",
  MEDIUMINT: "INTEGER",
  INT: "INTEGER",
  INTEGER: "INTEGER",
  BIGINT: "BIGINT",
};

// Normalize an already-validated non-ENUM/SET SQL type string for PostgreSQL
// (shared by column type mapping and PostgreSQL `::` / `ARRAY[]::` default casts).
function normalizePostgresNonEnumType(type: string): string {
  // Peel off any trailing array suffix (e.g. `[]`, `[10]`, `[][]`) first so
  // MySQL modifiers and type rewrites handle both scalar and array forms.
  const arrayMatch = /((?:\[\d*\])+)$/.exec(type);
  const arraySuffix = arrayMatch ? arrayMatch[1] : "";
  const withoutArray = arraySuffix ? type.slice(0, -arraySuffix.length) : type;

  // Strip MySQL-only sign/padding modifiers (`UNSIGNED [ZEROFILL]`, `ZEROFILL`, `SIGNED`)
  // across ALL base forms (multi-word, schema-qualified, parameterized, or array).
  const mysqlModMatch = / (UNSIGNED(?: ZEROFILL)?|ZEROFILL|SIGNED)$/i.exec(withoutArray);
  const isUnsigned = mysqlModMatch !== null && /^UNSIGNED\b/i.test(mysqlModMatch[1]);
  const coreType = mysqlModMatch ? withoutArray.slice(0, -mysqlModMatch[0].length) : withoutArray;
  const coreUpper = coreType.toUpperCase();

  if (isUnsigned) {
    const unsignedInt = /^(TINYINT|SMALLINT|MEDIUMINT|INT|INTEGER|BIGINT)(?: ?\( ?\d+ ?\))?$/.exec(coreUpper);
    if (unsignedInt) {
      return `${PG_UNSIGNED_WIDEN[unsignedInt[1]]}${arraySuffix}`;
    }
  }

  if (/^TINYINT ?\( ?1 ?\)$/.test(coreUpper)) {
    return `BOOLEAN${arraySuffix}`;
  }
  const intType = /^(TINYINT|SMALLINT|MEDIUMINT|INT|INTEGER|BIGINT)( ?\( ?\d+ ?\))?$/.exec(coreUpper);
  if (intType) {
    // INT/INTEGER/SMALLINT/BIGINT are valid PostgreSQL as-is; rewrite only
    // MySQL-specific bases and display widths like INT(11).
    const needsRewrite = intType[1] === "TINYINT" || intType[1] === "MEDIUMINT" || intType[2] !== undefined;
    return needsRewrite
      ? `${PG_SIGNED_INT_BASE[intType[1]]}${arraySuffix}`
      : `${coreType}${arraySuffix}`;
  }

  const datetime = /^DATETIME(?: ?\( ?(\d+) ?\))?$/.exec(coreUpper);
  if (datetime) return `TIMESTAMP${datetime[1] ? `(${datetime[1]})` : ""}${arraySuffix}`;
  if (/^DOUBLE(?: ?\( ?\d+ ?, ?\d+ ?\))?$/.test(coreUpper)) {
    return `DOUBLE PRECISION${arraySuffix}`;
  }
  if (coreUpper === "TINYTEXT" || coreUpper === "MEDIUMTEXT" || coreUpper === "LONGTEXT") {
    return `TEXT${arraySuffix}`;
  }
  if (/^(TINY|MEDIUM|LONG)?BLOB$/.test(coreUpper)) {
    return `BYTEA${arraySuffix}`;
  }
  if (/^(VAR)?BINARY(?: ?\( ?\d+ ?\))?$/.test(coreUpper)) {
    return `BYTEA${arraySuffix}`;
  }
  if (coreUpper === "YEAR") {
    return `SMALLINT${arraySuffix}`;
  }
  return `${coreType}${arraySuffix}`;
}

// Map a MySQL-flavored type to its PostgreSQL equivalent. `check` carries an
// inline constraint when the type only translates with one (ENUM). Types that
// are valid in both dialects pass through untouched.
function mapTypeToPostgres(rawType: string, quotedName: string): { type: string; check?: string } {
  const trimmed = rawType.trim();
  if (trimmed.length === 0 || hasUnsafeSqlSequence(trimmed)) {
    return { type: "TEXT" };
  }

  if (/^(?:ENUM|SET)\b/i.test(trimmed)) {
    const parsed = parseEnumOrSetType(trimmed, "postgresql");
    if (!parsed) return { type: "TEXT" };
    if (parsed.kind === "ENUM") {
      return { type: "TEXT", check: `CHECK (${quotedName} IN (${parsed.literals.join(",")}))` };
    }
    return { type: "TEXT" };
  }

  const type = validateSafeNonEnumSqlType(trimmed);
  if (!type) return { type: "TEXT" };

  return { type: normalizePostgresNonEnumType(type) };
}

// Map a PostgreSQL-flavored type to its MySQL equivalent.
function mapTypeToMysql(rawType: string): string {
  const trimmed = rawType.trim();
  if (trimmed.length === 0 || hasUnsafeSqlSequence(trimmed)) {
    return "TEXT";
  }

  if (/^(?:ENUM|SET)\b/i.test(trimmed)) {
    const parsed = parseEnumOrSetType(trimmed, "mysql");
    if (!parsed) return "TEXT";
    return `${parsed.kind}(${parsed.literals.join(",")})`;
  }

  const type = validateSafeNonEnumSqlType(trimmed);
  if (!type) return "TEXT";

  const upper = type.toUpperCase();

  if (upper.endsWith("]")) return "JSON"; // MySQL has no arrays
  if (upper === "JSONB") return "JSON";
  if (upper === "UUID") return "CHAR(36)";
  if (upper === "BYTEA") return "BLOB";
  if (upper === "TIMESTAMPTZ") return "TIMESTAMP";
  const tsWithTz = /^TIMESTAMP(?: ?\( ?(\d+) ?\))? WITH TIME ZONE$/.exec(upper);
  if (tsWithTz) return `TIMESTAMP${tsWithTz[1] ? `(${tsWithTz[1]})` : ""}`;
  const tsWithoutTz = /^TIMESTAMP(?: ?\( ?(\d+) ?\))? WITHOUT TIME ZONE$/.exec(upper);
  if (tsWithoutTz) return `DATETIME${tsWithoutTz[1] ? `(${tsWithoutTz[1]})` : ""}`;
  const timeTz = /^TIME(?: ?\( ?(\d+) ?\))? WITH(OUT)? TIME ZONE$/.exec(upper);
  if (timeTz) return `TIME${timeTz[1] ? `(${timeTz[1]})` : ""}`;
  if (upper === "DOUBLE PRECISION") return "DOUBLE";
  return type;
}

function formatColumn(
  col: Column,
  emitInlinePK: boolean,
  dialect: SQLDialect,
  onDefaultOmitted?: (column: Column) => void,
): string {
  const quotedName = quoteIdentifier(col, dialect);
  let type: string;
  let checkSuffix = "";
  if (dialect === "postgresql") {
    const mapped = mapTypeToPostgres(col.type, quotedName);
    type = mapped.type;
    checkSuffix = mapped.check ?? "";
  } else {
    type = mapTypeToMysql(col.type);
  }

  let identitySuffix = "";
  let emitNotNull = !col.nullable;
  if (col.isAutoIncrement && dialect === "postgresql") {
    const serial = PG_SERIAL_BY_BASE[type.trim().toUpperCase()];
    if (serial) {
      type = serial;
      emitNotNull = false; // serial types are implicitly NOT NULL
    } else {
      identitySuffix = "GENERATED BY DEFAULT AS IDENTITY";
    }
  }

  const parts = [quotedName, type];
  if (emitNotNull) parts.push("NOT NULL");
  if (col.isAutoIncrement && dialect === "mysql") parts.push("AUTO_INCREMENT");
  if (identitySuffix) parts.push(identitySuffix);
  if (emitInlinePK && col.isPrimaryKey) parts.push("PRIMARY KEY");
  if (col.isUnique) parts.push("UNIQUE");
  if (col.defaultValue !== undefined && col.defaultValue !== "") {
    // An array literal is not JSON, which is what an array column becomes in MySQL.
    const isArrayAsJson = dialect === "mysql" && col.type.trim().endsWith("]");
    let defaultValue = isArrayAsJson ? null : sanitizeDefaultValue(col.defaultValue, dialect);
    if (defaultValue !== null) {
      // TINYINT(1) → BOOLEAN rewrites carry numeric defaults that PostgreSQL
      // rejects on a boolean column; translate the 0/1 idiom alongside the type.
      if (dialect === "postgresql" && type === "BOOLEAN" && col.type.trim().toUpperCase() !== "BOOLEAN") {
        if (defaultValue === "1") defaultValue = "TRUE";
        else if (defaultValue === "0") defaultValue = "FALSE";
      }
      parts.push(`DEFAULT ${defaultValue}`);
    } else if (col.defaultValue.trim() !== "") {
      onDefaultOmitted?.(col);
    }
  }
  if (checkSuffix) parts.push(checkSuffix);
  if (dialect === "mysql" && col.comment) {
    parts.push(`COMMENT ${quoteString(col.comment, dialect)}`);
  }
  return parts.join(" ");
}

/** A foreign key to write, with the ends found. */
interface ForeignKey {
  relation: Relation;
  child: Entity;
  childColumn: Column;
  parent: Entity;
  parentColumn: Column;
}

function findForeignKeys(schema: ERDSchema): ForeignKey[] {
  const entityById = new Map<string, Entity>(schema.entities.map((entity) => [entity.id, entity]));
  return schema.relations.flatMap((relation) => {
    // The child holds the key. Which end that is depends on the cardinality.
    const flow = getRelationFlow(relation, schema);
    const child = entityById.get(flow.childEntityId);
    const parent = entityById.get(flow.parentEntityId);
    const childColumn = child?.columns.find((column) => column.id === flow.childColumnId);
    const parentColumn = parent?.columns.find((column) => column.id === flow.parentColumnId);
    return child && parent && childColumn && parentColumn ? [{ relation, child, childColumn, parent, parentColumn }] : [];
  });
}

/** Why InnoDB refuses an action on this column, or null if it does not. */
function whyInnoDbRefuses(action: ReferentialAction | undefined, childColumn: Column): string | null {
  if (action === "SET DEFAULT") return "InnoDB does not support it";
  if (action === "SET NULL" && (!childColumn.nullable || childColumn.isPrimaryKey)) return "the column cannot be NULL";
  return null;
}

/**
 * InnoDB wants an index that starts with the column, for AUTO_INCREMENT and for
 * a column that a foreign key refers to. Imports drop plain indexes, and in a
 * composite primary key the column can stand further back.
 */
function findColumnsWithoutIndex(entity: Entity, referredColumns: ReadonlySet<Column>): Column[] {
  const [firstKeyColumn] = getPrimaryKeyColumns(entity.columns);
  return entity.columns.filter((column) =>
    (column.isAutoIncrement || referredColumns.has(column)) &&
    column !== firstKeyColumn &&
    !column.isUnique &&
    // These cannot be indexed without a length.
    !/(?:TEXT|BLOB|JSON)$/.test(mapTypeToMysql(column.type).toUpperCase()),
  );
}

export function generateDDL(schema: ERDSchema, options: GenerateDDLOptions = {}): string {
  const dialect = options.dialect ?? "postgresql";
  const quote = (item: WrittenName) => quoteIdentifier(item, dialect);
  const lines: string[] = [];
  const comments: string[] = [];
  const foreignKeys = findForeignKeys(schema);
  const referredColumns = new Set(
    foreignKeys.filter(({ relation }) => relation.cardinality !== "N:M").map(({ parentColumn }) => parentColumn),
  );

  for (const entity of schema.entities) {
    const pkCols = getPrimaryKeyColumns(entity.columns);
    const useInlinePK = pkCols.length <= 1;

    const colDefs = entity.columns.map((col) =>
      `  ${formatColumn(col, useInlinePK, dialect, options.onDefaultOmitted)}`,
    );

    if (!useInlinePK) {
      const pkNames = pkCols.map(quote).join(", ");
      colDefs.push(`  PRIMARY KEY (${pkNames})`);
    }
    if (dialect === "mysql") {
      colDefs.push(...findColumnsWithoutIndex(entity, referredColumns).map((column) => `  KEY (${quote(column)})`));
    }

    lines.push(`CREATE TABLE ${quote(entity)} (`);
    lines.push(colDefs.join(",\n"));
    if (dialect === "mysql" && entity.comment) {
      lines.push(`) COMMENT=${quoteString(entity.comment, dialect)};\n`);
    } else {
      lines.push(");\n");
    }

    // PostgreSQL has no inline comment syntax; collect COMMENT ON statements.
    if (dialect === "postgresql") {
      for (const col of entity.columns.filter(isUpdatedByDatabase)) {
        lines.push(`-- ${quote(entity)}.${quote(col)}: ON UPDATE CURRENT_TIMESTAMP left out, PostgreSQL needs a trigger for it\n`);
      }
      if (entity.comment) {
        comments.push(`COMMENT ON TABLE ${quote(entity)} IS ${quoteString(entity.comment, dialect)};`);
      }
      for (const col of entity.columns) {
        if (col.comment) {
          comments.push(`COMMENT ON COLUMN ${quote(entity)}.${quote(col)} IS ${quoteString(col.comment, dialect)};`);
        }
      }
    }
  }

  const usedNames = new Set(schema.relations.map((rel) => rel.name?.toLowerCase()));
  const countByBase = new Map<string, number>();
  const uniqueName = (base: string) => {
    const baseKey = base.toLowerCase();
    let count = countByBase.get(baseKey) ?? 1;
    while (usedNames.has(count === 1 ? baseKey : `${baseKey}_${count}`)) count++;
    countByBase.set(baseKey, count + 1);
    const name = count === 1 ? base : `${base}_${count}`;
    usedNames.add(name.toLowerCase());
    return name;
  };

  for (const { relation: rel, child, childColumn: childCol, parent, parentColumn: parentCol } of foreignKeys) {
    if (rel.cardinality === "N:M") {
      lines.push(
        `-- N:M between ${quote(child)}.${quote(childCol)} and ${quote(parent)}.${quote(parentCol)}: no foreign key, this needs a join table`,
      );
      continue;
    }

    const hasName = rel.name !== undefined && normalizeSingleLineText(rel.name).trim().length > 0;
    const constraintName = quote(hasName
      ? { name: rel.name!, unquotedName: rel.unquotedName }
      : { name: uniqueName(`fk_${child.name}_${childCol.name}`) });

    if (rel.source === "inferred") {
      lines.push(`-- Inferred FK (based on matching column name)`);
    }
    let actions = "";
    for (const [event, action] of [["DELETE", rel.onDelete], ["UPDATE", rel.onUpdate]] as const) {
      const reason = dialect === "mysql" ? whyInnoDbRefuses(action, childCol) : null;
      if (reason) lines.push(`-- ON ${event} ${action} left out: ${reason}`);
      else if (action) actions += ` ON ${event} ${action}`;
    }
    lines.push(
      `ALTER TABLE ${quote(child)} ADD CONSTRAINT ${constraintName} FOREIGN KEY (${quote(childCol)}) REFERENCES ${quote(parent)} (${quote(parentCol)})${actions};`,
    );
  }

  if (comments.length > 0) {
    lines.push("");
    lines.push(...comments);
  }

  return lines.join("\n") + "\n";
}
