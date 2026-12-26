/**
 * Default values that one database writes and the other refuses. Both functions
 * take a value that is already known to be safe SQL, and the type that the
 * column gets. They return null for a value that has no counterpart.
 */

interface Call {
  name: string;
  precision: string;
}

/** `now()`, `CURRENT_TIMESTAMP(3)` or `(uuid())`: a function or keyword that takes at most a precision. */
function readCall(value: string): Call | null {
  const inner = /^\((.*)\)$/.exec(value)?.[1].trim() ?? value;
  const match = /^([A-Z_]\w*)(?: ?\( ?(\d*) ?\))?$/i.exec(inner);
  if (!match || /^(?:TRUE|FALSE|NULL)$/i.test(match[1])) return null;
  return { name: match[1].toUpperCase(), precision: match[2] ?? "" };
}

/** The length that BIT(8) gives. Without one it is a single bit. */
const getLength = (type: string): number => Number(/\d+/.exec(type)?.[0] ?? 1);

const NUMBER_TYPE_RE = /^(?:(?:TINY|SMALL|MEDIUM|BIG)?INT|INT[248]|INTEGER|DEC|DECIMAL|NUMERIC|FLOAT[48]?|DOUBLE|REAL)\b/i;
const BOOLEAN_TYPE_RE = /^BOOL(?:EAN)?$/i;
const DATE_OR_TIME_TYPE_RE = /^(?:DATE|TIME|DATETIME|TIMESTAMP)\b/i;

/** Four names for the same function in MySQL. */
const MYSQL_NOW = new Set(["CURRENT_TIMESTAMP", "NOW", "LOCALTIME", "LOCALTIMESTAMP"]);
const POSTGRES_NOW = new Set(["CLOCK_TIMESTAMP", "STATEMENT_TIMESTAMP", "TRANSACTION_TIMESTAMP"]);
const POSTGRES_UUID = new Set(["GEN_RANDOM_UUID", "UUID_GENERATE_V1", "UUID_GENERATE_V4"]);

/** `sourceType` is the type that the project has, where it can differ from what MySQL gets. */
export function toMysqlDefault(value: string, type: string, sourceType = type): string | null {
  if (/^NULL\b/i.test(value) || / ON UPDATE /i.test(value)) return value;
  if (/^\(? ?NEXTVAL\b/i.test(value)) return null; // MySQL has no sequences

  // MySQL takes an expression only in parentheses.
  const expression = value.startsWith("(") ? value : `(${value})`;
  const call = readCall(value);
  if (call) {
    if (POSTGRES_UUID.has(call.name)) return "(UUID())";
    if (!MYSQL_NOW.has(call.name) && !POSTGRES_NOW.has(call.name)) return expression;
    if (MYSQL_NOW.has(call.name) && value.startsWith("(")) return value; // written for MySQL

    const withPrecision = (name: string, precision: string | undefined) => (Number(precision ?? 0) > 0 ? `${name}(${precision})` : name);
    const [, kind, precision] = /^(DATETIME|TIMESTAMP|TIME)(?: ?\( ?(\d) ?\))?$/i.exec(type.toUpperCase()) ?? [];
    if (kind === "TIME") return `(${withPrecision("CURRENT_TIME", precision)})`;
    if (kind) {
      // The precision has to be the one of the column.
      if (MYSQL_NOW.has(call.name) && Number(call.precision) === Number(precision ?? 0)) return value;
      return withPrecision("CURRENT_TIMESTAMP", precision);
    }
    return /^DATE$/i.test(type) ? "(CURRENT_DATE)" : `(${withPrecision("CURRENT_TIMESTAMP", call.precision)})`;
  }

  const bits = /^b'([01]+)'$/i.exec(value)?.[1];
  if (/^BIT\b/i.test(type) && bits && bits.length > getLength(type)) return null;
  if (/^BYTEA$/i.test(sourceType) && value.startsWith("'")) {
    // PostgreSQL writes bytes as '\xdeadbeef', here with the backslash doubled for MySQL.
    const bytes = /^'\\\\x((?:[0-9a-f]{2})*)'$/i.exec(value)?.[1];
    if (bytes !== undefined) return `(X'${bytes}')`;
    if (value.includes("\\")) return null;
  }

  if (/^(?:(?:TINY|MEDIUM|LONG)?(?:TEXT|BLOB)|JSON)\b/i.test(type)) return expression;
  if (!value.startsWith("'")) return value;
  if (/^(?:GEOMETRY|POINT|POLYGON)\b/i.test(type)) return null; // PostgreSQL writes shapes as text
  if (/^BIT\b/i.test(type) && /^'[01]+'$/.test(value)) return `b${value}`;
  if (BOOLEAN_TYPE_RE.test(type) && /^'(?:t|true|f|false)'$/i.test(value)) return /^'t/i.test(value) ? "TRUE" : "FALSE";
  // PostgreSQL has 'NaN' and 'Infinity' for numbers.
  if (NUMBER_TYPE_RE.test(type) && /^'[-+]?[A-Z$]/i.test(value)) return null;
  return DATE_OR_TIME_TYPE_RE.test(type) ? toMysqlDateOrTime(value.slice(1, -1), type) : value;
}

function toMysqlDateOrTime(text: string, type: string): string | null {
  const TIME = "\\d:\\d\\d(?::\\d\\d(?:\\.\\d+)?)?";
  const withoutUtc = text.replace(new RegExp(`(${TIME}) ?(?:[-+]00(?::?00)?|Z|UTC)$`, "i"), "$1");
  // 'infinity', 'epoch', 'now', or a time in another time zone
  if (/^[-+]?[A-Z]/i.test(withoutUtc) || new RegExp(`${TIME} ?[-+A-Z]`, "i").test(withoutUtc)) return null;
  // A TIMESTAMP starts one second after 1970 and ends in 2038. MySQL also has a zero date.
  const isOutOfRange = withoutUtc <= "1970-01-01 00:00:00" || withoutUtc >= "2038-01-19 03:14:08";
  if (/^TIMESTAMP\b/i.test(type) && isOutOfRange && !withoutUtc.startsWith("0000-00-00")) return null;
  return `'${withoutUtc}'`;
}

export function toPostgresDefault(value: string, type: string): string | null {
  const call = readCall(value);
  switch (call?.name) {
    case undefined:
      break;
    case "UUID":
      return "gen_random_uuid()";
    case "JSON_OBJECT":
      return "'{}'";
    case "JSON_ARRAY":
      return "'[]'";
    case "UUID_SHORT":
    case "UTC_DATE":
    case "UTC_TIME":
    case "UTC_TIMESTAMP":
      return null;
    case "NOW":
      return call!.precision ? `CURRENT_TIMESTAMP(${call!.precision})` : value;
    case "LOCALTIME":
      // For MySQL this is a date and a time.
      if (/^TIMESTAMP\b/i.test(type)) return call!.precision ? `LOCALTIMESTAMP(${call!.precision})` : "LOCALTIMESTAMP";
      return value.replace(/ ?\( ?\)/, "");
    case "CURRENT_TIMESTAMP":
    case "LOCALTIMESTAMP":
    case "CURRENT_DATE":
    case "CURRENT_TIME":
      // MariaDB writes current_timestamp(). PostgreSQL has these without parentheses.
      return value.replace(/ ?\( ?\)/, "");
  }

  // MySQL has numbers for booleans. A TINYINT(1) can hold others than 0 and 1, which a boolean cannot.
  const number = /^(?:'(-?\d+(?:\.\d+)?)'|(-?\d+(?:\.\d+)?)|b'([01]+)')$/i.exec(value);
  if (BOOLEAN_TYPE_RE.test(type) && number) {
    const digits = Number(number[1] ?? number[2] ?? number[3]);
    return digits === 1 ? "TRUE" : digits === 0 ? "FALSE" : null;
  }
  const bits = /^(?:b'([01]+)'|([01]))$/i.exec(value);
  if (/^BIT\b(?! VARYING)/i.test(type) && bits) {
    // MySQL fills up on the left. PostgreSQL wants as many digits as the column has.
    return `b'${(bits[1] ?? bits[2]).padStart(getLength(type), "0")}'`;
  }
  if (NUMBER_TYPE_RE.test(type) && bits?.[1]) return String(BigInt(`0b${bits[1]}`));
  if (NUMBER_TYPE_RE.test(type) && /^(?:TRUE|FALSE)$/i.test(value)) return /^TRUE$/i.test(value) ? "1" : "0";
  // MySQL's zero dates, such as 0000-00-00 or 2020-00-00
  if (DATE_OR_TIME_TYPE_RE.test(type) && /^'(?:0000|\d{4}-00|\d{4}-\d\d-00)/.test(value)) return null;
  return value;
}
