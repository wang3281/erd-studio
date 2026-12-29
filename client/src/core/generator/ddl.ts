import { dropSettledGuesses, getRelationFlow, isGuess } from "../model/graph";
import { getPrimaryKeyColumns } from "../model/keys";
import type { Column, Entity, ERDSchema, ReferentialAction, Relation, WrittenName } from "../model/types";
import { toMysqlDefault, toPostgresDefault } from "./dialectDefaults";
import { isReservedWord } from "./reservedWords";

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

export function quoteIdentifier({ name, unquotedName }: WrittenName, dialect: SQLDialect): string {
  const isUnquoted = unquotedName === name;
  const cleaned = normalizeSingleLineText(name);
  const safeName = cleaned.trim().length > 0 ? cleaned : "unnamed";
  // PostgreSQL turns a name without quotes into lower case. A name with capitals
  // keeps them only in quotes, unless the DDL it came from had none either.
  const bareName = dialect === "mysql" || isUnquoted
    ? /^[A-Za-z_][A-Za-z0-9_]*$/
    : /^[a-z_][a-z0-9_]*$/;
  if (bareName.test(safeName) && !isReservedWord(safeName, dialect)) {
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
    // MySQL has no such casts. The column gives the value its type anyway.
    if (castType !== null) {
      return dialect === "postgresql" ? `${safeLiteral}::${normalizePostgresNonEnumType(castType)}` : safeLiteral;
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
  // The import puts a space into b'0'.
  if (/^[bB] ?'[01]+'$/.test(normalized)) return normalized.replace(" ", "");

  if (trimmed.startsWith("'")) {
    return parseStringDefault(trimmed, dialect, true);
  }

  const arrMatch = /^ARRAY ?\[ ?\] ?:: ?(.+)$/i.exec(normalized);
  if (arrMatch) {
    const validatedType = validateSafeNonEnumSqlType(arrMatch[1]);
    if (validatedType === null || dialect === "mysql") return null; // MySQL has no arrays
    return `ARRAY[]::${normalizePostgresNonEnumType(validatedType)}`;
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
  INT4: "SERIAL",
  INTEGER: "SERIAL",
  BIGINT: "BIGSERIAL",
  INT8: "BIGSERIAL",
  SMALLINT: "SMALLSERIAL",
  INT2: "SMALLSERIAL",
};

// Imports read serial as an integer that counts up, but it can also be typed in the editor.
const PG_BASE_BY_SERIAL: Record<string, string> = {
  SERIAL: "INTEGER",
  BIGSERIAL: "BIGINT",
  SMALLSERIAL: "SMALLINT",
};

const getSerialBase = ({ type }: Column): string | undefined => PG_BASE_BY_SERIAL[type.trim().toUpperCase()];
const isCounter = (column: Column): boolean => column.isAutoIncrement === true || getSerialBase(column) !== undefined;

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
  if (/^YEAR(?: ?\( ?4 ?\))?$/.test(coreUpper)) {
    return `SMALLINT${arraySuffix}`;
  }
  if (/^(?:FLOAT|REAL) ?\( ?\d+ ?, ?\d+ ?\)$/.test(coreUpper)) {
    return `REAL${arraySuffix}`;
  }
  const national = /^NVARCHAR( ?\( ?\d+ ?\))$/.exec(coreUpper);
  if (national) return `VARCHAR${national[1]}${arraySuffix}`;
  return `${coreType}${arraySuffix}`;
}

// Map a MySQL-flavored type to its PostgreSQL equivalent. `check` carries an
// inline constraint when the type only translates with one (ENUM). Types that
// are valid in both dialects pass through untouched.
function mapTypeToPostgres(rawType: string, quotedName: string): MappedType {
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

// Every type name of MySQL and MariaDB, without parameters.
const MYSQL_TYPES = new Set([
  "BIT", "BOOL", "BOOLEAN", "TINYINT", "SMALLINT", "MEDIUMINT", "MIDDLEINT", "INT", "INTEGER", "BIGINT",
  "INT1", "INT2", "INT3", "INT4", "INT8", "DEC", "DECIMAL", "NUMERIC", "FIXED",
  "FLOAT", "FLOAT4", "FLOAT8", "DOUBLE", "DOUBLE PRECISION", "REAL",
  "DATE", "DATETIME", "TIMESTAMP", "TIME", "YEAR",
  "CHAR", "CHARACTER", "NCHAR", "NATIONAL CHAR", "NATIONAL CHARACTER",
  "VARCHAR", "NVARCHAR", "VARCHARACTER", "CHAR VARYING", "CHARACTER VARYING",
  "NATIONAL VARCHAR", "NATIONAL CHAR VARYING", "NATIONAL CHARACTER VARYING",
  "BINARY", "VARBINARY", "TINYBLOB", "BLOB", "MEDIUMBLOB", "LONGBLOB",
  "TINYTEXT", "TEXT", "MEDIUMTEXT", "LONGTEXT", "LONG", "LONG VARCHAR", "LONG VARBINARY",
  "JSON", "GEOMETRY", "POINT", "LINESTRING", "POLYGON", "MULTIPOINT", "MULTILINESTRING", "MULTIPOLYGON",
  "GEOMETRYCOLLECTION", "GEOMCOLLECTION", "VECTOR", "INET4", "INET6",
]);

// PostgreSQL types that have a good match in MySQL. The network types are as
// long as their longest text.
const MYSQL_BY_POSTGRES_TYPE: Record<string, string> = {
  JSONB: "JSON",
  UUID: "CHAR(36)",
  BYTEA: "BLOB",
  INET: "VARCHAR(43)",
  CIDR: "VARCHAR(43)",
  MACADDR: "VARCHAR(17)",
  MACADDR8: "VARCHAR(23)",
  MONEY: "DECIMAL(19,2)",
  NAME: "VARCHAR(63)",
  OID: "INT UNSIGNED",
  GEOGRAPHY: "GEOMETRY",
  CITEXT: "TEXT",
  CLOB: "TEXT",
  HSTORE: "TEXT",
  TSQUERY: "TEXT",
  TSVECTOR: "TEXT",
  XML: "TEXT",
};

interface MappedType {
  type: string;
  check?: string;
  /** What a comment in the SQL has to say about the type. */
  note?: string;
}

const noteOnLength = (type: string, checkedType: string) => `${type} instead of ${checkedType}, because MySQL needs a length`;

// Map a PostgreSQL-flavored type to its MySQL equivalent.
function mapTypeToMysql(rawType: string): MappedType {
  const trimmed = rawType.trim();
  if (trimmed.length === 0 || hasUnsafeSqlSequence(trimmed)) {
    return { type: "TEXT" };
  }

  if (/^(?:ENUM|SET)\b/i.test(trimmed)) {
    const parsed = parseEnumOrSetType(trimmed, "mysql");
    return { type: parsed ? `${parsed.kind}(${parsed.literals.join(",")})` : "TEXT" };
  }

  const type = validateSafeNonEnumSqlType(trimmed);
  if (!type) return { type: "TEXT" };
  if (type.endsWith("]")) return { type: "JSON" }; // MySQL has no arrays

  const [, name, parameters = "", zone] =
    /^([^(]*?)(?: ?(\([^)]*\)))?(?: (WITH TIME ZONE|WITHOUT TIME ZONE|(?:UN)?SIGNED.*|ZEROFILL))?$/.exec(type.toUpperCase())!;
  if (name === "TIMESTAMPTZ" || (name === "TIMESTAMP" && zone === "WITH TIME ZONE")) return { type: `TIMESTAMP${parameters}` };
  if (name === "TIMESTAMP" && zone === "WITHOUT TIME ZONE") return { type: `DATETIME${parameters}` };
  if (name === "TIMETZ" || (name === "TIME" && zone)) return { type: `TIME${parameters}` };
  if (name === "DOUBLE PRECISION" && !zone) return { type: `DOUBLE${parameters}` };
  if (/^VARCHAR$| VARYING$/.test(name) && parameters === "" && name !== "BIT VARYING") return { type: "VARCHAR(255)", note: noteOnLength("VARCHAR(255)", type) };
  if (name === "GEOMETRY") return { type: name };

  // An extension puts its types into a schema, as in public.citext.
  const match = MYSQL_BY_POSTGRES_TYPE[name.slice(name.lastIndexOf(".") + 1)];
  if (match) return { type: match };
  if (MYSQL_TYPES.has(name)) return { type };
  // Most often an enum that CREATE TYPE defines
  return { type: "VARCHAR(255)", note: `VARCHAR(255) instead of ${type}, which MySQL does not have` };
}

const INTEGER_KIND: Record<string, string> = {
  INT1: "TINYINT", INT2: "SMALLINT", INT3: "MEDIUMINT", MIDDLEINT: "MEDIUMINT", INT4: "INT", INTEGER: "INT", INT8: "BIGINT",
};

/** The size and sign of an integer type, or null for another type. */
function getIntegerKind(type: string): string | null {
  const match = /^((?:TINY|SMALL|MEDIUM|MIDDLE|BIG)?INT|INTEGER|INT[12348])(?: ?\( ?\d+ ?\))?( UNSIGNED)?(?: SIGNED| ZEROFILL)*$/.exec(type.toUpperCase());
  return match ? `${INTEGER_KIND[match[1]] ?? match[1]}${match[2] ?? ""}` : null;
}

const INTEGER_SIZES = ["TINYINT", "SMALLINT", "MEDIUMINT", "INT", "BIGINT"];

/** Orders integer kinds by the largest number that they hold. */
function rankIntegerKind(kind: string): number {
  const [size, unsigned] = kind.split(" ");
  return INTEGER_SIZES.indexOf(size) * 2 + (unsigned ? 1 : 0);
}

/** Columns that foreign keys connect, directly or through others. They all need the same type. */
interface KeyGroup {
  columns: Column[];
  isAutoIncrement: boolean;
  /** The largest integer type among them in MySQL, or null if none is an integer. */
  mysqlInteger: { type: string; kind: string } | null;
}

function groupByForeignKey(foreignKeys: readonly ForeignKey[]): ReadonlyMap<Column, KeyGroup> {
  const groupByColumn = new Map<Column, KeyGroup>();
  const getGroup = (column: Column): KeyGroup => {
    const existing = groupByColumn.get(column);
    if (existing) return existing;
    const { type } = mapTypeToMysql(getSerialBase(column) ?? column.type);
    const kind = getIntegerKind(type);
    const group = { columns: [column], isAutoIncrement: isCounter(column), mysqlInteger: kind ? { type, kind } : null };
    groupByColumn.set(column, group);
    return group;
  };
  for (const { childColumn, parentColumn } of foreignKeys) {
    const [small, large] = [getGroup(childColumn), getGroup(parentColumn)].sort((a, b) => a.columns.length - b.columns.length);
    if (small === large) continue;
    for (const column of small.columns) {
      large.columns.push(column);
      groupByColumn.set(column, large);
    }
    large.isAutoIncrement ||= small.isAutoIncrement;
    if (small.mysqlInteger && (!large.mysqlInteger || rankIntegerKind(small.mysqlInteger.kind) > rankIntegerKind(large.mysqlInteger.kind))) {
      large.mysqlInteger = small.mysqlInteger;
    }
  }
  return groupByColumn;
}

/** The type of a column in the other database, where it also has to fit its keys. */
function mapColumnType(column: Column, group: KeyGroup | undefined, dialect: SQLDialect): MappedType {
  const columnType = getSerialBase(column) ?? column.type;
  if (dialect === "postgresql") {
    const mapped = mapTypeToPostgres(columnType, quoteIdentifier(column, dialect));
    // A TINYINT(1) that numbers rows is no boolean.
    if (mapped.type === "BOOLEAN" && /^TINYINT\b/i.test(columnType) && (isCounter(column) || group)) return { type: "SMALLINT" };
    // Only an integer can count up, and a BIGINT UNSIGNED that refers to it has to follow.
    const needsInteger = isCounter(column) || (group?.isAutoIncrement && /\bUNSIGNED\b/i.test(columnType));
    return needsInteger && /^(?:NUMERIC|DECIMAL)\b/i.test(mapped.type) ? { type: "BIGINT" } : mapped;
  }

  const mapped = mapTypeToMysql(columnType);
  // InnoDB wants integers of one size and sign at both ends of a foreign key. PostgreSQL does not.
  const kind = getIntegerKind(mapped.type);
  if (kind && group?.mysqlInteger && kind !== group.mysqlInteger.kind) {
    const { type } = group.mysqlInteger;
    return { type, note: `${type} instead of ${mapped.type}, because both ends of a foreign key need one type` };
  }
  if (column.isPrimaryKey || group) {
    // The note goes into a comment, so it can only name a type that was checked.
    const checkedType = validateSafeNonEnumSqlType(columnType.trim()) ?? mapped.type;
    if (isLongText(mapped.type)) return { type: "VARCHAR(255)", note: noteOnLength("VARCHAR(255)", checkedType) };
    if (isLongBinary(mapped.type)) return { type: "VARBINARY(255)", note: noteOnLength("VARBINARY(255)", checkedType) };
  }
  return mapped;
}

const isLongText = (type: string): boolean => /^(?:TINY|MEDIUM|LONG)?TEXT\b/i.test(type);
const isLongBinary = (type: string): boolean => /^(?:TINY|MEDIUM|LONG)?BLOB\b/i.test(type);

/** How much of a text MySQL can compare for a UNIQUE key: 3072 bytes, or all of a TINYTEXT. Null means all of it. */
function getUniquePrefix(type: string): number | null {
  if (/^TINY(?:TEXT|BLOB)\b/i.test(type)) return isLongText(type) ? 63 : 255;
  return isLongText(type) || isLongBinary(type) ? 768 : null;
}

/**
 * Whether the database takes a foreign key between two types. This is for
 * relations that the app guessed from column names and somebody edited: they
 * must not change the types of a table, or make the SQL fail.
 */
function canRefer(childType: string, parentType: string, dialect: SQLDialect): boolean {
  const getFamily = (type: string): string => {
    const integer = getIntegerKind(type);
    if (integer) return dialect === "mysql" ? integer : "integer";
    if (dialect === "postgresql" && /^(?:NUMERIC|DECIMAL)\b/i.test(type)) return "numeric";
    if (/^(?:N?VARCHAR|(?:NATIONAL )?CHAR(?:ACTER)?(?: VARYING)?)\b/i.test(type)) return "text";
    if (dialect === "postgresql" && /^TEXT$/i.test(type)) return "text";
    return type.toUpperCase();
  };
  const child = getFamily(childType);
  const parent = getFamily(parentType);
  if (dialect === "mysql" && [child, parent].some((type) => getUniquePrefix(type) !== null || type === "JSON")) return false;
  return child === parent || (child === "integer" && parent === "numeric");
}

interface FormatColumnOptions {
  dialect: SQLDialect;
  mapped: MappedType;
  isInlinePrimaryKey: boolean;
  isAutoIncrement: boolean;
  /** The UNIQUE key stands at the end of the table, because it takes only so much of the column. */
  uniquePrefix: number | null;
  onDefaultOmitted?: (column: Column) => void;
}

function formatColumn(col: Column, options: FormatColumnOptions): string {
  const { dialect, mapped, isAutoIncrement } = options;
  let type = mapped.type;
  let emitNotNull = !col.nullable;
  if (isAutoIncrement && dialect === "postgresql") {
    type = PG_SERIAL_BY_BASE[type.toUpperCase()];
    emitNotNull = false; // serial types are implicitly NOT NULL
  }

  const parts = [quoteIdentifier(col, dialect), type];
  if (emitNotNull) parts.push("NOT NULL");
  if (isAutoIncrement && dialect === "mysql") parts.push("AUTO_INCREMENT");
  if (options.isInlinePrimaryKey) parts.push("PRIMARY KEY");
  if (col.isUnique && !options.uniquePrefix) parts.push("UNIQUE");
  if (col.defaultValue !== undefined && col.defaultValue !== "") {
    // An array literal is not JSON, which is what an array column becomes in MySQL.
    const isArrayAsJson = dialect === "mysql" && col.type.trim().endsWith("]");
    const safeValue = isArrayAsJson ? null : sanitizeDefaultValue(col.defaultValue, dialect);
    const translate = dialect === "mysql" ? toMysqlDefault : toPostgresDefault;
    const defaultValue = safeValue === null ? null : translate(safeValue, type, col.type.trim());
    if (defaultValue !== null) {
      parts.push(`DEFAULT ${defaultValue}`);
    } else if (col.defaultValue.trim() !== "") {
      options.onDefaultOmitted?.(col);
    }
  }
  if (mapped.check) parts.push(mapped.check);
  if (dialect === "mysql" && col.comment) {
    parts.push(`COMMENT ${quoteString(col.comment, dialect)}`);
  }
  return parts.join(" ");
}

/** A foreign key, with the ends found. */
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
function findColumnsWithoutIndex(entity: Entity, needsIndex: (column: Column) => boolean): Column[] {
  const [firstKeyColumn] = getPrimaryKeyColumns(entity.columns);
  return entity.columns.filter((column) => column !== firstKeyColumn && !column.isUnique && needsIndex(column));
}

// PostgreSQL cuts longer names, and MySQL refuses more than 64 characters.
const MAX_NAME_BYTES = 63;

function cutToBytes(text: string, limit: number): string {
  let bytes = 0;
  let end = 0;
  for (const character of text) {
    const code = character.codePointAt(0)!;
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
    if (bytes > limit) return text.slice(0, end);
    end += character.length;
  }
  return text;
}

export function generateDDL(schema: ERDSchema, options: GenerateDDLOptions = {}): string {
  const dialect = options.dialect ?? "postgresql";
  const quote = (item: WrittenName) => quoteIdentifier(item, dialect);
  const lines: string[] = [];
  const comments: string[] = [];
  const confirmed = schema.relations.filter((relation) => !isGuess(relation));
  const foreignKeys = findForeignKeys({ ...schema, relations: confirmed });
  const keyGroups = groupByForeignKey(foreignKeys.filter(({ relation }) => relation.cardinality !== "N:M" && relation.source !== "inferred"));
  const mappedTypes = new Map(
    schema.entities.flatMap((entity) => entity.columns).map((col) => [col, mapColumnType(col, keyGroups.get(col), dialect)]),
  );
  const isRefused = ({ relation, childColumn, parentColumn }: ForeignKey) =>
    relation.source === "inferred" && !canRefer(mappedTypes.get(childColumn)!.type, mappedTypes.get(parentColumn)!.type, dialect);
  const constraints = foreignKeys.filter((key) => key.relation.cardinality !== "N:M" && !isRefused(key));
  const referredColumns = new Set(constraints.map(({ parentColumn }) => parentColumn));

  for (const entity of schema.entities) {
    const pkCols = getPrimaryKeyColumns(entity.columns);
    const useInlinePK = pkCols.length <= 1;
    const columnsByNote = new Map<string, string[]>();
    const addNote = (col: Column, note: string) => {
      const columns = columnsByNote.get(note) ?? [];
      columnsByNote.set(note, columns);
      columns.push(`${quote(entity)}.${quote(col)}`);
    };

    const canCount = (col: Column) => {
      const { type } = mappedTypes.get(col)!;
      if (!isCounter(col)) return false;
      if (dialect === "postgresql") return type.toUpperCase() in PG_SERIAL_BY_BASE;
      return getIntegerKind(type) !== null || /^(?:FLOAT|DOUBLE|REAL|BOOL)/i.test(type);
    };
    // MySQL counts only one column of a table.
    const countedByMysql = pkCols.find(canCount) ?? entity.columns.find(canCount);

    const getUniqueKeyPrefix = (col: Column) => (dialect === "mysql" && col.isUnique ? getUniquePrefix(mappedTypes.get(col)!.type) : null);

    const colDefs = entity.columns.map((col) => {
      const mapped = mappedTypes.get(col)!;
      const isAutoIncrement = dialect === "mysql" ? col === countedByMysql : canCount(col);
      if (mapped.note) addNote(col, mapped.note);
      if (isCounter(col) && !isAutoIncrement) {
        addNote(col, `auto-increment left out, ${canCount(col) ? "MySQL has it for one column of a table" : "only an integer can have it"}`);
      }
      return `  ${formatColumn(col, {
        dialect,
        mapped,
        isAutoIncrement,
        isInlinePrimaryKey: useInlinePK && col.isPrimaryKey,
        uniquePrefix: getUniqueKeyPrefix(col),
        onDefaultOmitted: options.onDefaultOmitted,
      })}`;
    });

    if (!useInlinePK) {
      const pkNames = pkCols.map(quote).join(", ");
      colDefs.push(`  PRIMARY KEY (${pkNames})`);
    }
    for (const col of entity.columns) {
      const prefix = getUniqueKeyPrefix(col);
      if (prefix) colDefs.push(`  UNIQUE KEY (${quote(col)}(${prefix}))`);
    }
    if (dialect === "mysql") {
      const needsIndex = (col: Column) => (col === countedByMysql || referredColumns.has(col)) && mappedTypes.get(col)!.type !== "JSON";
      colDefs.push(...findColumnsWithoutIndex(entity, needsIndex).map((column) => `  KEY (${quote(column)})`));
    }

    lines.push(`CREATE TABLE ${quote(entity)} (`);
    lines.push(colDefs.join(",\n"));
    if (dialect === "mysql" && entity.comment) {
      lines.push(`) COMMENT=${quoteString(entity.comment, dialect)};\n`);
    } else {
      lines.push(");\n");
    }
    for (const [note, columns] of columnsByNote) lines.push(`-- ${columns.join(", ")}: ${note}\n`);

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

  const usedNames = new Set(confirmed.map((rel) => rel.name?.toLowerCase()));
  const writtenNames = new Set<string>();
  const countByStem = new Map<string, number>();
  const uniqueName = (base: string) => {
    let name = cutToBytes(base, MAX_NAME_BYTES);
    if (usedNames.has(name.toLowerCase())) {
      const stem = cutToBytes(base, MAX_NAME_BYTES - "_99999".length);
      let count = countByStem.get(stem.toLowerCase()) ?? 2;
      while (usedNames.has(`${stem}_${count}`.toLowerCase())) count++;
      countByStem.set(stem.toLowerCase(), count + 1);
      name = `${stem}_${count}`;
    }
    usedNames.add(name.toLowerCase());
    return name;
  };

  for (const foreignKey of foreignKeys) {
    const { relation: rel, child, childColumn: childCol, parent, parentColumn: parentCol } = foreignKey;
    if (rel.cardinality === "N:M") {
      lines.push(
        `-- N:M between ${quote(child)}.${quote(childCol)} and ${quote(parent)}.${quote(parentCol)}: no foreign key, this needs a join table`,
      );
      continue;
    }

    if (isRefused(foreignKey)) {
      lines.push(
        `-- Inferred FK (based on matching column name) left out, the types differ: ${quote(child)}.${quote(childCol)} and ${quote(parent)}.${quote(parentCol)}`,
      );
      continue;
    }

    const hasName = rel.name !== undefined && normalizeSingleLineText(rel.name).trim().length > 0;
    // PostgreSQL lets every table use the same name for a constraint. MySQL has one list for all of them.
    const isTaken = hasName && dialect === "mysql" && writtenNames.has(rel.name!.toLowerCase());
    const constraintName = quote(hasName && !isTaken
      ? { name: rel.name!, unquotedName: rel.unquotedName }
      : { name: uniqueName(hasName ? rel.name! : `fk_${child.name}_${childCol.name}`) });
    if (hasName) writtenNames.add(rel.name!.toLowerCase());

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

  const guesses = findForeignKeys({ ...schema, relations: dropSettledGuesses(schema.relations).filter(isGuess) }).map(
    ({ child, childColumn, parent, parentColumn }) =>
      `-- Inferred FK (based on matching column name) left out: ${quote(child)}.${quote(childColumn)} and ${quote(parent)}.${quote(parentColumn)}\n`,
  );
  return lines.join("\n") + "\n" + guesses.join("");
}
