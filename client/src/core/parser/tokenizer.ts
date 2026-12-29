export interface Token {
  type: "KEYWORD" | "IDENTIFIER" | "SYMBOL" | "LITERAL" | "WHITESPACE";
  value: string;
  position: number;
  unterminated?: boolean;
}

export interface TokenizeOptions { backslashEscapes?: boolean | "auto"; }

type Dialect = "mysql" | "postgres" | "neutral" | "mixed";
type StmtKind = "create_table" | "alter_table" | "create_type" | "comment_on" | "set" | "other";
interface StatementMeta { start: number; end: number; dialect: Dialect; noBackslashEscapes: boolean; ansiQuotes: boolean; }
/** `close` is the position after the quote that the scan stopped at, or -1 if there was none. */
interface StringScanResult { end: number; terminated: boolean; ambiguous: boolean; close: number; isMultiline?: boolean; budgeted?: boolean; }
interface BsCache { start: number; close: number; lineEnd: number; opens?: boolean; }
interface CmtCache extends BsCache { pos: number; mask: number; }
type ModeFrame = { kind: "concat" | "concat_ws" | "replace" | "paren" | "other"; arg: number; vals: (string | null | undefined)[] };

const ws = (s: string): Set<string> => new Set(s.split(" "));
// Exact baseline HEAD (8600c30) keyword & symbol sets (locked parser.ts / tokenReaders.ts contract).
const SQL_KEYWORDS = ws("CREATE TABLE ALTER ADD CONSTRAINT FOREIGN KEY REFERENCES PRIMARY NOT NULL DEFAULT INT INTEGER BIGINT SMALLINT TINYINT FLOAT DOUBLE DECIMAL NUMERIC CHAR VARCHAR TEXT CLOB BLOB DATE TIME TIMESTAMP DATETIME BOOLEAN SERIAL BIGSERIAL UUID JSON JSONB UNIQUE INDEX CHECK ON DELETE UPDATE CASCADE SET RESTRICT NO ACTION IF EXISTS DROP INSERT INTO VALUES GRANT REVOKE AUTO_INCREMENT COMMENT COLUMN IS MODIFY CHANGE RENAME TO TYPE");
const SYMBOLS = ws("( ) , ; . = + - * / % : [ ] < > ! | &");
const VALID_AFTER_STRING_SYMBOLS = ws(") , ; : = + - * / % < > ! | & ] #");
const EXPR_OP_SYMBOLS = ws("( , + - * / % = < > ! | & :");
const COMMENT_ON_FIRST_WORDS = ws("TABLE COLUMN INDEX SCHEMA VIEW MATERIALIZED SEQUENCE TYPE DOMAIN EXTENSION FUNCTION PROCEDURE ROUTINE AGGREGATE TRIGGER POLICY RULE CONSTRAINT DATABASE ROLE TABLESPACE COLLATION CONVERSION LANGUAGE PROCEDURAL PUBLICATION SUBSCRIPTION SERVER STATISTICS FOREIGN EVENT ACCESS LARGE TEXT OPERATOR CAST TRANSFORM");
const MYSQL_TYPE_WORDS = ws("TINYINT MEDIUMINT LONGTEXT MEDIUMTEXT TINYTEXT TINYBLOB MEDIUMBLOB LONGBLOB DATETIME");
const MYSQL_SIGN_BASE_TYPES = ws("TINYINT SMALLINT MEDIUMINT INT INTEGER BIGINT FLOAT DOUBLE DECIMAL NUMERIC PRECISION UNSIGNED");
const PG_TYPE_WORDS = ws("BIGSERIAL SMALLSERIAL TIMESTAMPTZ TIMETZ JSONB BYTEA INET CIDR MACADDR MACADDR8 TSVECTOR TSQUERY INT4RANGE INT8RANGE NUMRANGE TSRANGE TSTZRANGE DATERANGE REGCLASS CITEXT HSTORE");
const PG_QUOTED_IDENT_PREV_WORDS = ws("TABLE COLUMN INDEX VIEW SCHEMA REFERENCES CONSTRAINT ADD DROP ALTER MODIFY CHANGE INTO FROM JOIN EXISTS ONLY TYPE SEQUENCE TRIGGER DOMAIN");
const DDL_OBJECT_NAME_PREV_WORDS = ws("TABLE COLUMN INDEX VIEW SCHEMA CONSTRAINT REFERENCES ADD DROP ALTER MODIFY CHANGE RENAME TO FROM JOIN INTO EXISTS ONLY SELECT WHERE AND OR NOT SET HAVING WHEN ON BY AS DEFAULT UPDATE DELETE INSERT GROUP ORDER RETURNING VALUES CASE THEN ELSE PARTITION TABLESPACE USING METHOD KEY AFTER FIRST FULLTEXT SPATIAL UNIQUE CHECK COLLATE INHERIT LIKE ILIKE BETWEEN FOR OF TRIGGER RULE ESCAPE");
const CORE_SQL_TYPES = ws("INT INTEGER BIGINT SMALLINT TINYINT MEDIUMINT FLOAT DOUBLE REAL DECIMAL NUMERIC CHAR VARCHAR TEXT CLOB BLOB DATE TIME TIMESTAMP TIMESTAMPTZ DATETIME BOOLEAN BOOL SERIAL BIGSERIAL SMALLSERIAL UUID JSON JSONB BYTEA ENUM BIT BINARY VARBINARY INT2 INT4 INT8 FLOAT4 FLOAT8 INET CIDR INTERVAL MONEY XML TINYTEXT MEDIUMTEXT LONGTEXT TINYBLOB MEDIUMBLOB LONGBLOB");
const MISSING_COMMA_EXCLUDED_WORDS = ws("NOT NULL PRIMARY UNIQUE CHECK REFERENCES DEFAULT CONSTRAINT GENERATED COLLATE WITH WITHOUT AT AS IS IN ON TO OR AND CASE WHEN THEN ELSE CAST FROM FOR LIKE ILIKE BETWEEN SIMILAR ESCAPE FOREIGN SET CHARACTER CHARSET AUTO_INCREMENT STORED VIRTUAL DEFERRABLE INITIALLY USING ENFORCED MATCH");
const VALID_POST_LITERAL_WORDS = new Set([...MISSING_COMMA_EXCLUDED_WORDS, ...ws("COMMENT VISIBLE INVISIBLE SRID COLUMN_FORMAT STORAGE AFTER FIRST ALGORITHM LOCK FORCE KEY FULLTEXT SPATIAL AUTOEXTEND_SIZE ENGINE_ATTRIBUTE SECONDARY_ENGINE_ATTRIBUTE END TIME ZONE OVER FILTER ORDER GROUP HAVING LIMIT OFFSET ASC DESC NULLS ENGINE ROW_FORMAT TABLESPACE PARTITION KEY_BLOCK_SIZE PACK_KEYS CHECKSUM COMPRESSION ENCRYPTION AVG_ROW_LENGTH MAX_ROWS MIN_ROWS DATA INDEX INSERT_METHOD UNION CONNECTION PASSWORD SECONDARY_ENGINE START STATS_PERSISTENT STATS_AUTO_RECALC STATS_SAMPLE_PAGES DELAY_KEY_WRITE INHERITS UESCAPE NOTNULL ISNULL INTERSECT EXCEPT WHERE FETCH WINDOW CREATE ALTER DROP INSERT UPDATE DELETE GRANT REVOKE USE SELECT BEGIN COMMIT TRUNCATE MERGE REPLACE SHOW EXPLAIN DO COPY PRAGMA NOTIFY LOAD RESET DISCARD E N B X U DATE TIMESTAMP TIMESTAMPTZ TIMETZ INTERVAL")]);
const INLINE_CMT_SKIP_ATTRS = ws("NOT NULL UNIQUE PRIMARY KEY AUTO_INCREMENT VISIBLE INVISIBLE");
const TOP_LEVEL_STMT_STARTERS = ws("CREATE ALTER DROP COMMENT INSERT UPDATE DELETE SELECT WITH SET GRANT REVOKE USE SHOW EXPLAIN DO COPY PRAGMA TRUNCATE BEGIN COMMIT ROLLBACK VACUUM ANALYZE MERGE REPLACE CALL SAVEPOINT DESCRIBE UNLOCK NOTIFY LOAD RESET DISCARD");
const TABLE_DDL_PREFIX_MODS = ws("OR REPLACE TEMPORARY TEMP GLOBAL LOCAL UNLOGGED FOREIGN EXTERNAL VIRTUAL");
const PRE_EQ_EXPR_WORDS = ws("WHERE AND OR NOT SET ON HAVING WHEN IF SELECT CASE THEN ELSE RETURN RETURNING DEFAULT USING FROM LIKE ILIKE ESCAPE");
const TABLE_OPTION_VALUE_KEYS = ws("TABLE TABLESPACE ENGINE CHARSET COLLATE");
const ALTER_DROP_SUBWORDS = ws("COLUMN CONSTRAINT INDEX KEY PRIMARY FOREIGN CHECK PARTITION DEFAULT");
const ALTER_SET_SUBWORDS = ws("DEFAULT NOT DATA STORAGE STATISTICS TABLESPACE LOGGED UNLOGGED SCHEMA COMPRESSION GENERATED ACCESS WITHOUT WITH EXPRESSION");
const ALTER_RECOVERY_ACTIONS = ws("ADD DROP ALTER MODIFY CHANGE RENAME SET COMMENT ENGINE CONVERT");
const SET_SCOPE_WORDS = ws("SESSION GLOBAL LOCAL PERSIST PERSIST_ONLY");

// --- Section 2: Core Lexical Primitives & unescapeSqlStringLiteral ---

const isWsAt = (s: string, p: number): boolean => { const c = s.charCodeAt(p); return c === 32 || c === 9 || c === 10 || c === 13 || c === 12 || c === 11 || (c >= 128 && /\s/.test(s[p])); };
const isAsciiWordStart = (c: number): boolean => (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;
const isAsciiWordChar = (c: number): boolean => isAsciiWordStart(c) || (c >= 48 && c <= 57) || c === 36;
const wordStartLen = (s: string, p: number): number => { const c = s.charCodeAt(p); if (c < 128) return isAsciiWordStart(c) ? 1 : 0; const cp = String.fromCodePoint(s.codePointAt(p) ?? 0); return /[\p{L}_]/u.test(cp) ? cp.length : 0; };
const skipWs = (s: string, p: number, lim = s.length): number => { while (p < lim && isWsAt(s, p)) p++; return p; };
const skipHws = (s: string, p: number, lim = s.length): number => { while (p < lim && (s[p] === " " || s[p] === "\t")) p++; return p; };
const isValidLiteralBoundary = (s: string, end: number): boolean => end >= s.length || isWsAt(s, end) || VALID_AFTER_STRING_SYMBOLS.has(s[end]);
const peekNextAsciiWord = (s: string, p: number, lim = s.length): { upper: string; end: number } | null => { const q = skipWs(s, p, lim); return q < lim ? readAsciiWord(s, q) : null; };
const isDdlColScope = (stmtKind: StmtKind, parenDepth: number): boolean => (stmtKind === "create_table" && parenDepth === 1) || (stmtKind === "alter_table" && parenDepth === 0);

function scanWordEnd(input: string, start: number, limit = input.length): number {
  let i = start;
  while (i < limit) {
    const c = input.charCodeAt(i);
    if (c < 128) { if (!isAsciiWordChar(c)) break; i++; }
    else { const ch = String.fromCodePoint(input.codePointAt(i) ?? 0); if (!/[\p{L}\p{M}\p{N}_$]/u.test(ch)) break; i += ch.length; }
  }
  return i;
}

function readAsciiWord(input: string, pos: number, maxLen = 40): { upper: string; end: number } | null {
  if (pos >= input.length || !isAsciiWordStart(input.charCodeAt(pos))) return null;
  let end = pos + 1;
  for (const lim = Math.min(input.length, pos + maxLen + 1); end < lim && isAsciiWordChar(input.charCodeAt(end)); end++);
  if (end - pos > maxLen || (end < input.length && input.charCodeAt(end) >= 128 && /[\p{L}\p{M}\p{N}_$]/u.test(String.fromCodePoint(input.codePointAt(end) ?? 0)))) return null;
  return { upper: input.slice(pos, end).toUpperCase(), end };
}

const hasOddPrecedingBackslashes = (input: string, pos: number): boolean => { let c = 0; while (pos > 0 && input[--pos] === "\\") c++; return (c & 1) === 1; };

/** What stands before an opening quote: DEFAULT ', IS ', (', =' or ,' */
const BEFORE_OPENING_QUOTE = /(?:\b(?:DEFAULT|COMMENT|IS|LIKE|SELECT|WHEN|THEN|ELSE|AND|OR|BETWEEN|ESCAPE|SEPARATOR)[ \t]+|(?:[(=,]|<>|\|\|)[ \t]*)[nNeE]?$/i;

/** How much of a line is read, so that the time stays linear in the length of the text. */
const MAX_LINE_REST = 500;

/** Whether the quote at `pos` opens a string, and does not close one that ends with a word or symbol like the above. */
function isOpeningQuote(input: string, pos: number, useBackslash: boolean, limit: number): boolean {
  if (!BEFORE_OPENING_QUOTE.test(input.slice(Math.max(0, pos - 24), pos))) return false;
  if (pos + 1 < input.length && !isWsAt(input, pos + 1) && !",);]:|".includes(input[pos + 1])) return true;
  // If it opens a string, that string and all later ones on this line are closed.
  let isInside = true, wasClosed = false;
  for (let i = pos + 1; i < limit && input[i] !== "\n" && input[i] !== "\r"; i++) {
    if (wasClosed && i > pos + MAX_LINE_REST) return true;
    if (!isInside && input[i] === "-" && input[i + 1] === "-") break;
    if (input[i] === "\\" && (input[i + 1] === "'" || input[i + 1] === "\\")) {
      if (useBackslash && isInside) i++;
      else if (input[i + 1] === "'") return wasClosed;
    } else if (input[i] === "'") {
      if (isInside && input[i + 1] === "'") i++;
      else if (isInside && !isValidLiteralBoundary(input, i + 1)) return false;
      else { isInside = !isInside; wasClosed = true; }
    }
  }
  return !isInside;
}

/**
 * A string can run over several lines. If its closing quote is missing, the next
 * quote is the opening one of another string. It usually stands where a string
 * opens, or what follows it cannot follow a string. Such a string ends with its
 * first line, so that only this line is lost.
 */
function scanSingleQuoted(input: string, start: number, useBackslash: boolean, maxEnd = input.length): StringScanResult {
  const limit = Math.min(input.length, maxEnd);
  let i = start + 1, bs = 0, ambiguous = useBackslash, lineEnd = -1, close = -1;
  while (i < limit) {
    const ch = input[i];
    if (ch === "\\") { if (useBackslash && (input[i + 1] === "\\" || input[i + 1] === "'")) i += 2; else { bs++; i++; } continue; }
    if (ch === "'") {
      if (!useBackslash) { if ((bs & 1) === 1) ambiguous = true; bs = 0; }
      if (input[i + 1] === "'") { i += 2; continue; }
      close = i + 1; break;
    }
    bs = 0;
    if (lineEnd < 0 && (ch === "\n" || ch === "\r")) lineEnd = i;
    i++;
  }
  const closes = close >= 0 && (lineEnd < 0 || (isValidLiteralBoundary(input, close) && !isInvalidGluedQuote(input, start, close) && !isOpeningQuote(input, close - 1, useBackslash, limit)));
  if (closes) return { end: close, terminated: true, ambiguous, close, isMultiline: lineEnd >= 0 };
  const budgeted = close < 0 && lineEnd < 0 && i < input.length;
  return { end: lineEnd < 0 ? i : lineEnd, terminated: false, ambiguous, close, budgeted };
}

/** From an escaped quote inside the last scanned string, the scan would find the same closing quote again. */
function scanBackslashCached(input: string, start: number, cache: BsCache): StringScanResult {
  const { start: from, close } = cache, stop = close < 0 ? input.length : close;
  if (from < 0 || start < from || start >= stop || (start > from && !hasOddPrecedingBackslashes(input, start))) {
    const bs = scanSingleQuoted(input, start, true);
    if (from < 0 || (close >= 0 && (bs.close < 0 || bs.close > close))) { cache.start = start; cache.close = bs.close; cache.lineEnd = start; cache.opens = undefined; }
    return bs;
  }
  if (start >= cache.lineEnd) for (cache.lineEnd = start + 1; cache.lineEnd < stop && input[cache.lineEnd] !== "\n" && input[cache.lineEnd] !== "\r"; cache.lineEnd++);
  const { lineEnd } = cache;
  const closes = close >= 0 && (lineEnd >= close || (isValidLiteralBoundary(input, close) && !isInvalidGluedQuote(input, start, close) && !(cache.opens ??= isOpeningQuote(input, close - 1, true, input.length))));
  return closes ? { end: close, terminated: true, ambiguous: true, close, isMultiline: lineEnd < close } : { end: lineEnd, terminated: false, ambiguous: true, close };
}

/**
 * Whether each reading of a string ends where a string can end. If the one with
 * backslashes ends on its first line, the other one, which goes on to the next
 * lines, has only met the opening quote of a later string.
 */
function compareReadings(input: string, std: StringScanResult, bs: StringScanResult): { stdLocal: boolean; bsLocal: boolean } {
  const bsLocal = bs.terminated && isValidLiteralBoundary(input, bs.end);
  const stdLocal = std.terminated && isValidLiteralBoundary(input, std.end) && !(bsLocal && std.isMultiline && !bs.isMultiline);
  return { stdLocal, bsLocal };
}

function scanDollarString(input: string, start: number, maxEnd = input.length): { end: number; terminated: boolean; budgeted: boolean } | null {
  let tag: string | null = input[start + 1] === "$" ? "$$" : null;
  if (!tag && start + 2 < input.length && isAsciiWordStart(input.charCodeAt(start + 1))) {
    for (let j = start + 2, max = Math.min(input.length, start + 66); j < max; j++) {
      const c = input.charCodeAt(j);
      if (c === 36) { tag = input.slice(start, j + 1); break; }
      if (!isAsciiWordChar(c)) break;
    }
  }
  if (!tag) return null;
  const bodyStart = start + tag.length, limit = Math.min(input.length, maxEnd);
  if (limit >= input.length) { const ci = input.indexOf(tag, bodyStart); return ci >= 0 ? { end: ci + tag.length, terminated: true, budgeted: false } : { end: input.length, terminated: false, budgeted: false }; }
  for (let k = bodyStart, endSearch = limit - tag.length; k <= endSearch; k++) if (input.charCodeAt(k) === 36 && input.startsWith(tag, k)) return { end: k + tag.length, terminated: true, budgeted: false };
  return { end: Math.max(start + 1, limit), terminated: false, budgeted: true };
}

function scanQuotedDelim(input: string, start: number, closeChar: string, limit = input.length, collect = true): { inner: string; end: number; terminated: boolean } {
  let i = start + 1, inner = "";
  while (i < limit) {
    if (input[i] === closeChar) { if (input[i + 1] === closeChar) { if (collect) inner += closeChar; i += 2; continue; } return { inner, end: i + 1, terminated: true }; }
    if (collect) inner += input[i]; i++;
  }
  return { inner, end: i, terminated: false };
}

/**
 * Whether the `[` at `pos` belongs to a PostgreSQL array (`text[]`, `int[3]`,
 * `ARRAY['a']`) and does not open a quoted name as in SQL Server. A name never
 * is empty, and one of digits only does not touch the word before it.
 */
function isArrayBracket(input: string, pos: number): boolean {
  let inside = pos + 1; while (inside < input.length && isWsAt(input, inside)) inside++;
  if (input[inside] === "]") return true;
  let prev = pos - 1; while (prev >= 0 && isWsAt(input, prev)) prev--;
  if (prev < 0) return false;
  const isAdjacent = prev === pos - 1;
  let afterDigits = inside; while (input[afterDigits] >= "0" && input[afterDigits] <= "9") afterDigits++;
  if (afterDigits > inside && input[skipWs(input, afterDigits)] === "]") return isAdjacent && (/[\p{L}\p{N}_$)\]"`]/u.test(input[prev]));
  if (input.slice(Math.max(0, prev - 4), prev + 1).toUpperCase() !== "ARRAY" || (prev >= 5 && isAsciiWordChar(input.charCodeAt(prev - 5)))) return false;
  return isAdjacent || input[inside] === "'" || afterDigits > inside;
}

/** After one array that never ends, further ones are looked for this far only, or broken input takes quadratic time. */
const OPEN_ARRAY_SCAN_LIMIT = 512;

/** The end of an array bracket, past the strings, comments and brackets inside it. */
function scanArrayBracket(input: string, start: number, limit = input.length): { end: number; terminated: boolean } {
  let depth = 0, i = start;
  while (i < limit) {
    const ch = input[i];
    if (ch === "'") { i = Math.max(i + 1, scanSingleQuoted(input, i, false, limit).end); continue; }
    if (ch === "-" && input[i + 1] === "-") { while (i < limit && input[i] !== "\n") i++; continue; }
    if (ch === "[") depth++;
    else if (ch === "]" && --depth === 0) return { end: i + 1, terminated: true };
    i++;
  }
  return { end: i, terminated: false };
}

function skipBlockComment(input: string, start: number, limit = input.length): { end: number; closed: boolean; sawNewline: boolean } {
  let i = start + 2, sawNewline = false;
  while (i < limit - 1) {
    if (input[i] === "*" && input[i + 1] === "/") return { end: i + 2, closed: true, sawNewline };
    if (input[i] === "\n" || input[i] === "\r") sawNewline = true;
    i++;
  }
  return { end: Math.min(limit, i + 2), closed: false, sawNewline };
}

export function unescapeSqlStringLiteral(raw: string, unterminated: boolean, allowBackslashEscapes: boolean): string {
  const inner = !unterminated && raw.length >= 2 && raw.endsWith("'") ? raw.slice(1, -1) : raw.slice(1);
  if (allowBackslashEscapes) { const bs = scanSingleQuoted(raw, 0, true); if (bs.end === raw.length && bs.terminated === !unterminated) return inner.replace(/''|\\'|\\\\/g, (m) => (m === "\\\\" ? "\\" : "'")); }
  return inner.replace(/''/g, "'");
}

// --- Section 3: Tier 1 Directives, Context & Statement-Boundary Helpers ---

const isPgEscapeStringPrefix = (tokens: Token[], quotePos: number): boolean => { const prev = tokens[tokens.length - 1]; return prev !== undefined && prev.type === "IDENTIFIER" && (prev.value === "E" || prev.value === "e") && prev.position + 1 === quotePos && (tokens.length < 2 || tokens[tokens.length - 2].value !== "."); };

const isCommentOnStartAt = (input: string, afterCommentEnd: number): boolean => { const w1 = peekNextAsciiWord(input, afterCommentEnd, Math.min(input.length, afterCommentEnd + 128)); return w1?.upper === "ON" && COMMENT_ON_FIRST_WORDS.has(peekNextAsciiWord(input, w1.end, Math.min(input.length, w1.end + 128))?.upper ?? ""); };

function isInlineMySqlCommentContext(tokens: Token[], parenDepth: number, stmtKind: StmtKind, cmtAfterOp = false): boolean {
  const len = tokens.length, last = tokens[len - 1];
  if (!last) return false;
  if (last.type === "KEYWORD" && last.value.toUpperCase() === "COMMENT") return stmtKind === "create_table" || stmtKind === "alter_table" || len === 1;
  if (cmtAfterOp || (stmtKind !== "create_table" && stmtKind !== "alter_table") || parenDepth !== 0 || last.type !== "SYMBOL" || last.value !== "=" || len < 2 || tokens[len - 2].type !== "KEYWORD" || tokens[len - 2].value.toUpperCase() !== "COMMENT") return false;
  if (len < 3) return true;
  const prev = tokens[len - 3];
  if (prev.type === "SYMBOL" && prev.value !== ")" && prev.value !== ",") return false;
  if (!PRE_EQ_EXPR_WORDS.has(prev.value.toUpperCase())) return true;
  const k = len - 4 >= 0 && tokens[len - 4].type === "SYMBOL" && tokens[len - 4].value === "=" ? len - 5 : len - 4, keyUp = k >= 0 ? tokens[k].value.toUpperCase() : "";
  return TABLE_OPTION_VALUE_KEYS.has(keyUp) || (keyUp === "SET" && k >= 1 && tokens[k - 1].value.toUpperCase() === "CHARACTER");
}

function hasInlineMysqlCommentAfter(input: string, pos: number, parenDepth: number, cache: CmtCache): boolean {
  const isTop = parenDepth === 0, seen = isTop ? 1 : 2, val = isTop ? 4 : 8;
  if (pos === cache.pos) { if (cache.mask & seen) return (cache.mask & val) !== 0; } else { cache.pos = pos; cache.mask = 0; }
  const done = (r: boolean): boolean => { cache.mask |= seen | (r ? val : 0); return r; };
  let p = skipHws(input, pos), w = readAsciiWord(input, p, 20);
  for (let n = 0; w && w.upper !== "COMMENT" && n < 4; n++, p = skipHws(input, p), w = readAsciiWord(input, p, 20)) {
    if (INLINE_CMT_SKIP_ATTRS.has(w.upper)) p = w.end;
    else if (w.upper === "COLLATE" || w.upper === "CHARSET") { const id = readAsciiWord(input, skipHws(input, w.end), 64); if (!id) return done(false); p = id.end; }
    else if (w.upper === "CHARACTER") { const s = readAsciiWord(input, skipHws(input, w.end), 8), id = s?.upper === "SET" ? readAsciiWord(input, skipHws(input, s.end), 64) : null; if (!id) return done(false); p = id.end; }
    else return done(false);
  }
  if (w?.upper !== "COMMENT") return done(false);
  p = skipHws(input, w.end); if (isTop && input[p] === "=") p = skipHws(input, p + 1);
  if (input[p] !== "'" || input[p + 1] === "'") return done(false);
  const cScan = scanBackslashCached(input, p, cache);
  return done(cScan.terminated && isValidLiteralBoundary(input, cScan.end));
}

const sqlModesOf = (s: string | null | undefined): Set<string> | null => !s || s.length < 4 ? null : new Set(s.toUpperCase().split(",").map((x) => x.trim()));
const hasAnsiMode = (m: Set<string> | null): boolean => m !== null && (m.has("ANSI_QUOTES") || m.has("ANSI"));
const sqlModeKindOf = (w: string): ModeFrame["kind"] => w === "REPLACE" ? "replace" : w === "CONCAT" ? "concat" : w === "CONCAT_WS" ? "concat_ws" : "other";
const putModeVal = (f: ModeFrame, v: string | null): void => { const cur = f.vals[f.arg]; f.vals[f.arg] = v === null || cur === null ? null : cur === undefined ? v : cur.length + v.length <= 512 ? cur + v : null; };
const readSqlModeLit = (input: string, s: number, lim: number): { val: string; end: number } => { if (input[s] !== "'") { const sc = scanQuotedDelim(input, s, '"', lim); return { val: sc.inner, end: sc.end }; } const sc = scanSingleQuoted(input, s, false, lim); return { val: input.slice(s + 1, sc.terminated ? sc.end - 1 : sc.end), end: sc.end }; };

function applySqlModeExpr(input: string, afterEqPos: number, curNoBs: boolean, curAnsi: boolean): { noBackslashEscapes: boolean; ansiQuotes: boolean } {
  const p = skipWs(input, afterEqPos, Math.min(input.length, afterEqPos + 128));
  if (input[p] === "'" || (input[p] === '"' && !curAnsi)) { const m = sqlModesOf(readSqlModeLit(input, p, Math.min(input.length, p + 512)).val); return { noBackslashEscapes: m?.has("NO_BACKSLASH_ESCAPES") ?? false, ansiQuotes: hasAnsiMode(m) }; }
  const fn = readAsciiWord(input, p, 24)?.upper;
  if (fn === "DEFAULT") return { noBackslashEscapes: false, ansiQuotes: false };
  const q = input[p] === "(" ? p : fn ? skipWs(input, p + fn.length, Math.min(input.length, p + fn.length + 64)) : -1;
  if (q < 0 || input[q] !== "(") return { noBackslashEscapes: curNoBs, ansiQuotes: curAnsi };
  const stack: ModeFrame[] = [{ kind: fn ? sqlModeKindOf(fn) : "paren", arg: 0, vals: [] }], lim = Math.min(input.length, q + 512);
  let noBs = curNoBs, ansi = curAnsi;
  for (let k = q + 1; k < lim && stack.length > 0; ) {
    const c = input[k], top = stack[stack.length - 1];
    if (c === "'" || c === '"') { const lit = readSqlModeLit(input, k, lim); putModeVal(top, c === "'" || !curAnsi ? lit.val : null); k = lit.end; continue; }
    if (c === "\n" || c === "\r") { const nw = readAsciiWord(input, skipHws(input, k + 1, lim), 16); if (nw && TOP_LEVEL_STMT_STARTERS.has(nw.upper) && !(nw.upper === "REPLACE" && input[skipWs(input, nw.end, lim)] === "(")) break; k++; continue; }
    if (isWsAt(input, k)) { k++; continue; }
    if ((c === "-" && input[k + 1] === "-") || c === "#") { while (k < lim && input[k] !== "\n") k++; continue; }
    if (c === "/" && input[k + 1] === "*") { k = skipBlockComment(input, k, lim).end; continue; }
    if (c === "(" || c === ",") { if (c === "(") stack.push({ kind: "paren", arg: 0, vals: [] }); else top.arg++; k++; continue; }
    if (c === ";") break;
    if (c === ")") {
      const f = stack.pop(), par = stack[stack.length - 1];
      let folded: string | null | undefined;
      if (f?.kind === "paren" && f.arg === 0 && typeof f.vals[0] === "string") folded = f.vals[0];
      else if (f?.kind === "replace") {
        const [s0, s1, s2] = f.vals;
        if (typeof s0 === "string" && typeof s1 === "string" && typeof s2 === "string") { const pts = s1 && s0.includes(s1) ? s0.split(s1) : null; folded = !pts ? s0 : s0.length + (pts.length - 1) * (s2.length - s1.length) <= 512 ? pts.join(s2) : null; }
        else { const n = sqlModesOf(s1), r = sqlModesOf(s2); if (r?.has("NO_BACKSLASH_ESCAPES")) noBs = true; else if (n?.has("NO_BACKSLASH_ESCAPES")) noBs = false; if (hasAnsiMode(r)) ansi = true; else if (hasAnsiMode(n)) ansi = false; }
      } else if (f && (f.kind === "concat" || f.kind === "concat_ws")) {
        const isWs = f.kind === "concat_ws", start = isWs ? 1 : 0, sep = isWs && typeof f.vals[0] === "string" ? f.vals[0] : "";
        let allStr = f.vals.length > start && (!isWs || typeof f.vals[0] === "string"), total = 0;
        for (let j = start; allStr && j < f.vals.length; j++) { const v = f.vals[j]; if (typeof v !== "string") allStr = false; else { total += v.length + (j > start ? sep.length : 0); if (total > 512) allStr = false; } }
        if (allStr) folded = (isWs ? f.vals.slice(1) : f.vals).join(sep);
        else for (let j = start; j < f.vals.length; j++) { const m = sqlModesOf(f.vals[j]); if (m?.has("NO_BACKSLASH_ESCAPES")) noBs = true; if (hasAnsiMode(m)) ansi = true; }
      }
      if (par) putModeVal(par, folded ?? null);
      else if (typeof folded === "string") { const m = sqlModesOf(folded); noBs = m?.has("NO_BACKSLASH_ESCAPES") ?? false; ansi = hasAnsiMode(m); }
      k++; continue;
    }
    if (isAsciiWordStart(input.charCodeAt(k))) {
      const w = readAsciiWord(input, k, 24);
      if (!w) { top.vals[top.arg] = null; k = scanWordEnd(input, k + 1, lim); continue; }
      if (c === "_" && input[w.end] === "'") { k = w.end; continue; }
      const np = skipWs(input, w.end, lim);
      if (np < lim && input[np] === "(") { stack.push({ kind: sqlModeKindOf(w.upper), arg: 0, vals: [] }); k = np + 1; } else { top.vals[top.arg] = null; k = w.end; }
      continue;
    }
    top.vals[top.arg] = null; k++;
  }
  return { noBackslashEscapes: noBs, ansiQuotes: ansi };
}

function isInvalidGluedQuote(input: string, quotePos: number, litEnd: number): boolean {
  if (quotePos === 0) return false;
  const prevCode = input.charCodeAt(quotePos - 1);
  if (prevCode >= 128) return /[\p{L}\p{M}\p{N}_$]/u.test(String.fromCodePoint(input.codePointAt(quotePos - 1) ?? 0));
  if (!isAsciiWordChar(prevCode)) return false;
  let k = quotePos - 1;
  for (const minStart = Math.max(0, quotePos - 32); k > minStart && isAsciiWordChar(input.charCodeAt(k - 1)); k--);
  if (k > 0 && (isAsciiWordChar(input.charCodeAt(k - 1)) || input.charCodeAt(k - 1) >= 128)) return true;
  const word = input.slice(k, quotePos), up = word.toUpperCase();
  if (word[0] === "_" || up === "E" || up === "N" || up === "U" || CORE_SQL_TYPES.has(up) || PG_TYPE_WORDS.has(up)) return false;
  if (word.charCodeAt(0) >= 48 && word.charCodeAt(0) <= 57) return true;
  const inner = input.slice(quotePos + 1, litEnd - 1);
  return up === "B" ? !/^[01]*$/.test(inner) : up === "X" ? !/^[0-9a-fA-F]*$/.test(inner) : true;
}

function isNewlineTableDdlRecovery(input: string, wordEnd: number, upper: string): boolean {
  if (upper !== "CREATE" && upper !== "ALTER") return false;
  const lim = Math.min(input.length, wordEnd + 256);
  let w = peekNextAsciiWord(input, wordEnd, lim), mods = 0;
  while (w && upper === "CREATE" && mods++ < 4 && TABLE_DDL_PREFIX_MODS.has(w.upper)) w = peekNextAsciiWord(input, w.end, lim);
  if (!w) return false;
  if (upper === "CREATE" && (w.upper === "UNIQUE" || w.upper === "INDEX")) return w.upper === "INDEX" || peekNextAsciiWord(input, w.end, lim)?.upper === "INDEX";
  if (w.upper !== "TABLE") return false;
  let p = skipWs(input, w.end, lim);
  const next = p < lim ? readAsciiWord(input, p) : null;
  if (next) {
    if (next.upper === "IF" || (upper === "ALTER" && next.upper === "ONLY")) return true;
    if (MISSING_COMMA_EXCLUDED_WORDS.has(next.upper)) return false;
    p = next.end;
  } else if (p < lim && (input[p] === '"' || input[p] === "`" || input[p] === "[")) { const sc = scanQuotedDelim(input, p, input[p] === "[" ? "]" : input[p], Math.min(input.length, p + 256), false); if (!sc.terminated) return false; p = sc.end; }
  else if (p < lim && /[\p{L}_]/u.test(String.fromCodePoint(input.codePointAt(p) ?? 0))) p = scanWordEnd(input, p, Math.min(input.length, p + 256));
  else return false;
  p = skipWs(input, p, Math.min(input.length, p + 256));
  if (input[p] === ".") return true;
  if (upper === "CREATE") {
    if (input[p] === "(") { const q = skipWs(input, p + 1, Math.min(input.length, p + 64)); return q < input.length && !(input[q] >= "0" && input[q] <= "9"); }
    const after = readAsciiWord(input, p)?.upper;
    return after === "AS" || after === "LIKE";
  }
  return ALTER_RECOVERY_ACTIONS.has(readAsciiWord(input, p)?.upper ?? "");
}

function isSqlModeOrGucSetAt(input: string, wordEnd: number): boolean {
  const len = input.length, p = skipWs(input, wordEnd, Math.min(len, wordEnd + 64)), isSys = input[p] === "@" && input[p + 1] === "@";
  let w = isSys ? readAsciiWord(input, p + 2, 16) : readAsciiWord(input, p, 32);
  if (w && SET_SCOPE_WORDS.has(w.upper)) { const d = skipWs(input, w.end, Math.min(len, w.end + 64)); w = isSys ? (input[d] === "." ? peekNextAsciiWord(input, d + 1, Math.min(len, d + 65)) : null) : peekNextAsciiWord(input, w.end, Math.min(len, w.end + 64)); }
  if (w?.upper === "SQL_MODE" || (!isSys && w?.upper === "STANDARD_CONFORMING_STRINGS")) {
    const q = skipWs(input, w.end, Math.min(len, w.end + 64)); return input[q] === "=" || (w.upper === "SQL_MODE" ? input[q] === ":" && input[q + 1] === "=" : readAsciiWord(input, q, 4)?.upper === "TO");
  }
  return ((input[p] === "@" && !isSys) || w?.upper === "NAMES") && /\bsql_mode\s*:?=/i.test(input.slice(p, Math.min(len, p + 128)).split(/[\r\n;]/, 1)[0]);
}

function shouldBreakStmt(input: string, wordEnd: number, upper: string, parenDepth: number, lineHasNonWs: boolean, prevSym: string, prevWord: string, stmtKind: StmtKind): boolean {
  if (parenDepth > 0) return !lineHasNonWs && (isNewlineTableDdlRecovery(input, wordEnd, upper) || (upper === "COMMENT" && prevWord !== "JOIN" && prevWord !== "FROM" && prevSym !== "." && isCommentOnStartAt(input, wordEnd)) || (upper === "SET" && isSqlModeOrGucSetAt(input, wordEnd)));
  if (upper === "COMMENT" && prevWord !== "JOIN" && prevWord !== "FROM" && prevSym !== "." && isCommentOnStartAt(input, wordEnd)) return true;
  if (prevSym === ")" && (upper === "CREATE" || upper === "ALTER") && isNewlineTableDdlRecovery(input, wordEnd, upper)) return true;
  if (lineHasNonWs || prevSym === "," || prevSym === "=" || TABLE_OPTION_VALUE_KEYS.has(prevWord) || prevWord === "CHARACTER") return false;
  if (!TOP_LEVEL_STMT_STARTERS.has(upper) || (upper === "COMMENT" && (stmtKind === "create_table" || stmtKind === "alter_table"))) return false;
  if (stmtKind === "alter_table") {
    const nwObj = peekNextAsciiWord(input, wordEnd), nw = nwObj?.upper ?? "";
    const afterNw = nwObj ? input[skipWs(input, nwObj.end)] : "";
    if ((upper === "DROP" && ALTER_DROP_SUBWORDS.has(nw)) || (upper === "ALTER" && (nw === "COLUMN" || nw === "INDEX" || nw === "CONSTRAINT")) ||
        (upper === "SET" && afterNw !== "=" && afterNw !== "." && !(nw === "SCHEMA" && afterNw === "'") && (prevWord === "COLUMN" || ALTER_SET_SUBWORDS.has(nw)))) return false;
  }
  return true;
}

function classifyStmtStart(input: string, wordEnd: number, upper: string): { kind: StmtKind; pgMarker: boolean } {
  if (upper === "CREATE") {
    let pg = false, mods = 0, w = peekNextAsciiWord(input, wordEnd);
    while (w && mods++ < 4 && TABLE_DDL_PREFIX_MODS.has(w.upper)) { if (w.upper === "UNLOGGED") pg = true; w = peekNextAsciiWord(input, w.end); }
    return w?.upper === "TABLE" ? { kind: "create_table", pgMarker: pg } : w?.upper === "TYPE" ? { kind: "create_type", pgMarker: true } : { kind: "other", pgMarker: pg || w?.upper === "EXTENSION" };
  }
  if (upper === "ALTER") return { kind: peekNextAsciiWord(input, wordEnd)?.upper === "TABLE" ? "alter_table" : "other", pgMarker: false };
  if (upper === "COMMENT" && isCommentOnStartAt(input, wordEnd)) return { kind: "comment_on", pgMarker: true };
  return { kind: upper === "SET" ? "set" : "other", pgMarker: false };
}

const isCtasSelect = (stmtKind: StmtKind, parenDepth: number, upper: string, prevSym: string, prevWord: string): boolean =>
  stmtKind === "create_table" && parenDepth === 0 && (upper === "SELECT" || (upper === "AS" && prevSym !== "." && prevWord !== "EXISTS") || (upper === "VALUES" && prevWord === "FOR")) && prevSym !== "=" && !TABLE_OPTION_VALUE_KEYS.has(prevWord) && prevWord !== "SET";
const isAlterExprStart = (input: string, wordEnd: number, stmtKind: StmtKind, parenDepth: number, upper: string, prevWord: string, prev2Word: string): boolean =>
  stmtKind === "alter_table" && parenDepth === 0 && ((upper === "DEFAULT" && prevWord === "SET" && prev2Word !== "CHARACTER") || (upper === "USING" && !/^(?:BTREE|HASH|RTREE)$/.test(readAsciiWord(input, skipWs(input, wordEnd), 8)?.upper ?? "")));

// --- Section 4: Tier 2 Strictly O(N) 2-Pass Statement, Document Dialect & Confirmed '#' Pre-Scanner ---

function prescanStatements(input: string): { statements: StatementMeta[]; docDialect: Dialect; hashComments: Set<number> } {
  const runPass = (confirmed: Set<number> | null) => {
    const statements: StatementMeta[] = [], hashComments = new Set<number>(), tentative: { hashes: number[]; dialect: Dialect; parenDepth: number; endedBySemi: boolean; sawSemi: boolean }[] = [];
    const bsCache: BsCache = { start: -1, close: -1, lineEnd: -1 }, cmtCache: CmtCache = { start: -1, close: -1, lineEnd: -1, pos: -1, mask: 0 }, len = input.length;
    let stmtStart = 0, hasMysql = false, hasPostgres = false, docMysql = false, docPostgres = false, curNoBs = false, curAnsi = false, nextNoBs = false, nextAnsi = false;
    let parenDepth = 0, stmtKind: StmtKind = "other", isAtStmtStart = true, lineHasNonWs = false, lineHadAmbiguousQuote = false, sawGenerated = false, cmtEqBlocked = false, inAlterExpr = false, ambigBsEnd = -1, changeSkip = 0;
    let prevWord = "", prev2Word = "", prevSym = "", prevWasDelim = true, prevWasDot = false, prevWasLit = false, stmtHashSawSemi = false, stmtTentativeHashes: number[] | null = null, arrayOpen = false, i = 0;
    const markAtom = (isLit = false): void => { lineHasNonWs = true; isAtStmtStart = false; prev2Word = prevWord; prevWord = ""; prevSym = ""; prevWasDelim = false; prevWasDot = false; prevWasLit = isLit; };
    const finishStmt = (endPos: number, endedBySemi: boolean): void => {
      if (endPos > stmtStart) {
        const dialect: Dialect = hasMysql && hasPostgres ? "mixed" : hasMysql ? "mysql" : hasPostgres ? "postgres" : "neutral";
        if (hasMysql) docMysql = true; if (hasPostgres) docPostgres = true;
        statements.push({ start: stmtStart, end: endPos, dialect, noBackslashEscapes: curNoBs, ansiQuotes: curAnsi });
        if (stmtTentativeHashes) tentative.push({ hashes: stmtTentativeHashes, dialect, parenDepth, endedBySemi, sawSemi: stmtHashSawSemi });
      }
      stmtStart = endPos; hasMysql = false; hasPostgres = false; curNoBs = nextNoBs; curAnsi = nextAnsi;
      parenDepth = 0; stmtKind = "other"; isAtStmtStart = true; lineHadAmbiguousQuote = endPos < ambigBsEnd;
      prevWord = ""; prev2Word = ""; prevSym = ""; prevWasDelim = true; prevWasDot = false; prevWasLit = false; sawGenerated = false; cmtEqBlocked = false; inAlterExpr = false; changeSkip = 0; stmtTentativeHashes = null; stmtHashSawSemi = false;
    };
    while (i < len) {
      const ch = input[i];
      if (isWsAt(input, i)) { if (ch === "\n" || ch === "\r") { lineHasNonWs = false; lineHadAmbiguousQuote = false; ambigBsEnd = -1; } i++; continue; }
      if (ch === "-" && input[i + 1] === "-") { while (i < len && input[i] !== "\n") i++; continue; }
      if (ch === "#") {
        if (isAtStmtStart && !lineHadAmbiguousQuote) { docMysql = true; hashComments.add(i); while (i < len && input[i] !== "\n") i++; continue; }
        if (i >= ambigBsEnd && !hasPostgres && (hasMysql || confirmed === null || (confirmed.size > 0 && confirmed.has(i)))) {
          hashComments.add(i); if (confirmed !== null || hasMysql) { while (i < len && input[i] !== "\n") i++; continue; }
          (stmtTentativeHashes ??= []).push(i); let lastNonWs = "", qChar = "", inBlk = false;
          for (i++; i < len && input[i] !== "\n"; i++) { const c = input[i]; if (inBlk) { if (c === "*" && input[i + 1] === "/") { inBlk = false; i++; } } else if (qChar) { if (c === qChar) { qChar = ""; lastNonWs = c; } } else if (c === "-" && input[i + 1] === "-") { while (i < len && input[i] !== "\n") i++; break; } else if (c === "/" && input[i + 1] === "*") { inBlk = true; i++; } else if (c === "'" || c === '"') { qChar = c; lastNonWs = c; } else if (!isWsAt(input, i)) lastNonWs = c; }
          if (parenDepth === 0 && lastNonWs === ";") stmtHashSawSemi = true; else if (stmtKind === "create_table" && parenDepth === 1 && lastNonWs === ",") { markAtom(); prevWasDelim = true; } continue;
        }
        markAtom(); prevSym = "#"; i++; continue;
      }
      if (ch === "/" && input[i + 1] === "*") {
        if (!lineHadAmbiguousQuote && input[i + 2] === "!" && input.charCodeAt(i + 3) >= 48 && input.charCodeAt(i + 3) <= 57) hasMysql = true;
        const bc = skipBlockComment(input, i);
        if (bc.sawNewline) { lineHasNonWs = false; lineHadAmbiguousQuote = false; ambigBsEnd = -1; }
        i = bc.end; continue;
      }
      if (ch === "$") { const ds = scanDollarString(input, i); if (ds) { if (ds.terminated && !lineHadAmbiguousQuote) hasPostgres = true; i = ds.end; markAtom(true); } else i++; continue; }
      if (ch === "'") {
        if (prevWord === "E" && !prevWasDot && i > 0 && (input[i - 1] === "E" || input[i - 1] === "e") && (i < 2 || !isAsciiWordChar(input.charCodeAt(i - 2)))) {
          if (!lineHadAmbiguousQuote) hasPostgres = true; i = scanBackslashCached(input, i, bsCache).end;
        } else {
          const isInlineCmt = !curNoBs && !inAlterExpr && (stmtKind === "create_table" || stmtKind === "alter_table") && ((prevWord === "COMMENT" && prevSym !== "=") || (parenDepth === 0 && prevSym === "=" && prev2Word === "COMMENT" && !cmtEqBlocked));
          const std = scanSingleQuoted(input, i, false);
          if (isInlineCmt && !lineHadAmbiguousQuote) hasMysql = true;
          if (!std.ambiguous || curNoBs || stmtKind === "comment_on") i = std.end;
          else {
            const bs = scanBackslashCached(input, i, bsCache);
            const { stdLocal, bsLocal } = compareReadings(input, std, bs);
            if (stdLocal !== bsLocal) i = stdLocal ? std.end : bs.end;
            else if (!stdLocal) { lineHadAmbiguousQuote = true; i = std.terminated && !bs.terminated ? bs.end : std.end; }
            else if (isInlineCmt || (hasMysql && !hasPostgres)) i = bs.end;
            else if (!inAlterExpr && (stmtKind === "create_table" || stmtKind === "alter_table") && hasInlineMysqlCommentAfter(input, bs.end, parenDepth, cmtCache)) { if (!lineHadAmbiguousQuote) hasMysql = true; i = bs.end; }
            else { if (bs.end > std.end && bs.end > ambigBsEnd) ambigBsEnd = bs.end; lineHadAmbiguousQuote = true; i = std.end; }
          }
        }
        markAtom(true); continue;
      }
      if (ch === "`" || ch === '"' || ch === "[") {
        const arr = ch === "[" && isArrayBracket(input, i) ? scanArrayBracket(input, i, arrayOpen ? Math.min(len, i + OPEN_ARRAY_SCAN_LIMIT) : len) : null;
        if (arr && !arr.terminated) arrayOpen = true;
        if (arr?.terminated) { if (!lineHadAmbiguousQuote && (prevWord !== "" || prevSym === ")")) hasPostgres = true; i = arr.end; }
        else {
          const sc = scanQuotedDelim(input, i, ch === "[" ? "]" : ch, len, false);
          if (!lineHadAmbiguousQuote) {
            if (ch === "`") hasMysql = true;
            else if (ch === '"' && !curAnsi) { const np = skipWs(input, sc.end); if (prevWasDot || input[np] === "." || (stmtKind === "create_table" && parenDepth === 1 && prevWasDelim) || (PG_QUOTED_IDENT_PREV_WORDS.has(prevWord) && !(prevWord === "FROM" && parenDepth > 0 && (stmtKind === "create_table" || stmtKind === "alter_table" || input[np] === ")" || (np < len && "+-*/%|&".includes(input[np])) || readAsciiWord(input, np, 3)?.upper === "FOR"))) || (prevWord === "ON" && (input[np] === "(" || readAsciiWord(input, np, 8)?.upper === "USING"))) hasPostgres = true; }
            else if (ch === "[" && prevWord === "ARRAY") hasPostgres = true;
          }
          if (changeSkip > 0) changeSkip--; i = sc.end;
        }
        markAtom(); continue;
      }
      if (SYMBOLS.has(ch)) {
        if (ch === ":" && input[i + 1] === ":") { if (!lineHadAmbiguousQuote) hasPostgres = true; i += 2; markAtom(); prevSym = ":"; continue; }
        if (ch === "(") { parenDepth++; prevWasDelim = true; }
        else if (ch === ")") { if (parenDepth > 0) parenDepth--; prevWasDelim = false; }
        else if (ch === ";") { if (parenDepth === 0) { i++; finishStmt(i, true); continue; } prevWasDelim = true; }
        else { prevWasDelim = ch === ","; if (ch === "," && parenDepth === 0) { changeSkip = 0; inAlterExpr = false; } }
        prevWasDot = ch === "."; prevSym = ch; prev2Word = prevWord; prevWord = ""; prevWasLit = false;
        lineHasNonWs = true; isAtStmtStart = false; i++; continue;
      }
      if (ch >= "0" && ch <= "9") { while (i < len && ((input[i] >= "0" && input[i] <= "9") || input[i] === ".")) i++; markAtom(true); continue; }
      const wLen = wordStartLen(input, i);
      if (wLen > 0) {
        const start = i; i = scanWordEnd(input, i + wLen);
        const upper = input.slice(start, i).toUpperCase();
        if (!isAtStmtStart && shouldBreakStmt(input, i, upper, parenDepth, lineHasNonWs, prevSym, prevWord, stmtKind)) finishStmt(start, false);
        if (isAtStmtStart) { const cls = classifyStmtStart(input, i, upper); stmtKind = cls.kind; if (cls.pgMarker && !lineHadAmbiguousQuote) hasPostgres = true; isAtStmtStart = false; }
        else if (isCtasSelect(stmtKind, parenDepth, upper, prevSym, prevWord)) { stmtKind = "other"; sawGenerated = false; }
        else if (isAlterExprStart(input, i, stmtKind, parenDepth, upper, prevWord, prev2Word)) inAlterExpr = true;
        const inChangeCols = changeSkip > 0; if (inChangeCols && !(upper === "COLUMN" && prevWord === "CHANGE")) changeSkip--;
        if (!lineHadAmbiguousQuote) {
          if (input[start] === "_" && input[i] === "'") hasMysql = true;
          else if (stmtKind === "create_table" || stmtKind === "alter_table") {
            const inColScope = isDdlColScope(stmtKind, parenDepth), isAtTimeZone = prevWord === "ZONE" && prev2Word === "TIME";
            const canBeType = !inAlterExpr && !prevWasDelim && !prevWasLit && prevSym === "" && !DDL_OBJECT_NAME_PREV_WORDS.has(prevWord) && !isAtTimeZone;
            const nxPos = skipWs(input, i), nxCh = input[nxPos];
            if (!inAlterExpr && upper === "AUTO_INCREMENT" && nxCh !== "(" && parenDepth <= (stmtKind === "create_table" ? 1 : 0) && (prevSym === "" || prevSym === ")" || (parenDepth === 0 && prevSym === ",")) && !isAtTimeZone && prevWord !== "TYPE" && (!DDL_OBJECT_NAME_PREV_WORDS.has(prevWord) || prevWord === "UNIQUE" || prevWord === "KEY") && (parenDepth === 0 || !prevWasDelim)) hasMysql = true;
            else if (!inAlterExpr && !prevWasLit && stmtKind === "alter_table" && parenDepth === 0 && upper === "CHANGE" && !inChangeCols && (prevSym === "," || (prevSym === "" && !DDL_OBJECT_NAME_PREV_WORDS.has(prevWord) && !isAtTimeZone && prevWord !== "TYPE" && prev2Word !== "COLUMN" && prev2Word !== "ADD")) && nxCh !== ";" && nxCh !== "," && nxCh !== ")" && nxCh !== "(") { hasMysql = true; changeSkip = 2; }
            else if (!inAlterExpr && (upper === "UNSIGNED" || upper === "ZEROFILL") && nxCh !== "(" && inColScope && !prevWasDelim && (MYSQL_SIGN_BASE_TYPES.has(prevWord) || prevSym === ")")) hasMysql = true;
            else if (inColScope && canBeType && !(stmtKind === "alter_table" && prevWord === "TYPE") && MYSQL_TYPE_WORDS.has(upper)) { const aCh = nxCh === "(" ? input[skipWs(input, nxPos + 1)] : "", nw = readAsciiWord(input, nxPos)?.upper ?? ""; if ((nxCh !== "(" || (aCh >= "0" && aCh <= "9")) && (!CORE_SQL_TYPES.has(nw) || (nw === "BINARY" && input[skipWs(input, nxPos + 6)] !== "("))) hasMysql = true; }
            else if (inColScope && canBeType && !inChangeCols && PG_TYPE_WORDS.has(upper) && !CORE_SQL_TYPES.has(readAsciiWord(input, nxPos)?.upper ?? "")) hasPostgres = true;
            else if ((upper === "ENUM" || upper === "SET") && inColScope && canBeType && nxCh === "(") {
              const aPos = skipWs(input, nxPos + 1), a = input[aPos], sc = !curAnsi && a === '"' ? scanQuotedDelim(input, aPos, '"', Math.min(len, aPos + 256), false) : null, nc = sc?.terminated ? input[skipWs(input, sc.end, Math.min(len, sc.end + 64))] : "";
              if (a === "'" || ((nc === "," || nc === ")") && !(stmtKind === "alter_table" && upper === "SET" && (prev2Word === "" || prev2Word === "TABLE" || prev2Word === "ONLY" || prev2Word === "EXISTS" || prev2Word === "ALTER")))) hasMysql = true;
            }
            else if (!inAlterExpr && parenDepth === 0 && (prevSym === "" || prevSym === ")" || prevSym === ",") && ((upper === "ENGINE" && !isAtTimeZone && !DDL_OBJECT_NAME_PREV_WORDS.has(prevWord) && (nxCh === "=" || (nxPos < len && isAsciiWordStart(input.charCodeAt(nxPos)) && !MISSING_COMMA_EXCLUDED_WORDS.has(readAsciiWord(input, nxPos)?.upper ?? "")))) || (upper === "CHARSET" && (prevWord === "DEFAULT" ? prev2Word !== "SET" : !DDL_OBJECT_NAME_PREV_WORDS.has(prevWord) && !isAtTimeZone) && (nxCh === "=" || ((prevWord === "DEFAULT" || prevSym === ")") && nxPos < len && isAsciiWordStart(input.charCodeAt(nxPos))))) || (upper === "SET" && prevWord === "CHARACTER" && prev2Word !== "COLUMN" && prev2Word !== "TABLE" && prev2Word !== "ALTER" && prev2Word !== "ONLY" && nxCh !== "(" && !ALTER_SET_SUBWORDS.has(readAsciiWord(input, nxPos)?.upper ?? "")) || (upper === "COLLATE" && nxCh === "=" && (prevWord === "DEFAULT" ? prev2Word !== "SET" : !DDL_OBJECT_NAME_PREV_WORDS.has(prevWord) && !isAtTimeZone)))) hasMysql = true;
            else if (upper === "GENERATED") sawGenerated = true;
            else if (upper === "IDENTITY" && prevWord === "AS" && sawGenerated) hasPostgres = true;
            else if ((upper === "ZONE" && prevWord === "TIME" && (prev2Word === "WITH" || prev2Word === "WITHOUT")) || (stmtKind === "create_table" && parenDepth === 0 && upper === "OF" && prevWord === "PARTITION")) hasPostgres = true;
          } else if (upper === "ZONE" && prevWord === "TIME" && (prev2Word === "WITH" || prev2Word === "WITHOUT")) hasPostgres = true;
        }
        if (stmtKind === "set" && parenDepth === 0 && !lineHadAmbiguousQuote) {
          if (upper === "SQL_MODE") {
            hasMysql = true;
            const q = skipWs(input, i), eqEnd = input[q] === ":" && input[q + 1] === "=" ? q + 2 : input[q] === "=" ? q + 1 : -1;
            if (eqEnd >= 0) { const res = applySqlModeExpr(input, eqEnd, nextNoBs, nextAnsi); nextNoBs = res.noBackslashEscapes; nextAnsi = res.ansiQuotes; }
          } else if (upper === "STANDARD_CONFORMING_STRINGS") hasPostgres = true;
        }
        if (upper === "COMMENT") cmtEqBlocked = inAlterExpr || (prevSym !== "" && prevSym !== ")" && prevSym !== ",") || (stmtKind === "alter_table" && parenDepth === 0 && PRE_EQ_EXPR_WORDS.has(prevWord) && prevWord !== "SELECT" && prevWord !== "SET" && !TABLE_OPTION_VALUE_KEYS.has(prev2Word)); lineHasNonWs = true; prev2Word = prevWord; prevWord = upper; prevSym = ""; prevWasDelim = false; prevWasDot = false; prevWasLit = false; continue;
      }
      markAtom(); prevSym = ch; i++;
    }
    finishStmt(len, false);
    return { statements, docDialect: (docMysql && docPostgres ? "mixed" : docMysql ? "mysql" : docPostgres ? "postgres" : "neutral") as Dialect, hashComments, tentative };
  };
  const p1 = runPass(null);
  if (p1.tentative.length === 0) return p1;
  const confirmed = new Set<number>(), mysqlNeutral: number[][] = []; let needsPass2 = false;
  for (const t of p1.tentative) {
    if (t.dialect === "mysql" && t.parenDepth === 0) { for (const h of t.hashes) confirmed.add(h); }
    else if (t.dialect === "neutral" && p1.docDialect === "mysql" && t.parenDepth === 0 && (t.endedBySemi || !t.sawSemi)) mysqlNeutral.push(t.hashes); else needsPass2 = true;
  }
  if (!needsPass2) return p1;
  const p2Set = mysqlNeutral.length > 0 ? new Set(confirmed) : confirmed; if (p2Set !== confirmed) for (const hs of mysqlNeutral) for (const h of hs) p2Set.add(h);
  const p2 = runPass(p2Set); return p2.docDialect !== "mysql" && mysqlNeutral.length > 0 ? runPass(confirmed) : p2;
}

const resolveStatementDialect = (s: Dialect, doc: Dialect): "mysql" | "postgres" | "ambiguous" =>
  s === "postgres" || s === "mysql" ? s : s === "neutral" && (doc === "postgres" || doc === "mysql") ? doc : "ambiguous";

// --- Section 5: Tier 3 Strictly Bounded Single-Statement Fallback ---

interface Tier3Cursor {
  pos: number; useBackslash: boolean; parenDepth: number; stmtKind: StmtKind;
  failed: boolean; ended: boolean; budgeted: boolean; endedOnLineComment: boolean; steps: number;
  sawCommaAtBody: boolean; afterCommentAtBody: boolean; afterLiteral: boolean; prevWasExprOp: boolean; prevWasCloseParen: boolean;
}

function advanceTier3(input: string, cur: Tier3Cursor, stopAtStmtEnd: boolean, stopPos: number, maxSteps: number): void {
  const len = input.length;
  let lineHasNonWs = true;
  const finishAtom = (afterLit = false): void => {
    if (cur.parenDepth === 1) cur.sawCommaAtBody = false;
    cur.afterCommentAtBody = false; cur.afterLiteral = afterLit; cur.prevWasExprOp = false; cur.prevWasCloseParen = false; lineHasNonWs = true;
  };
  const markComment = (): void => { if (cur.stmtKind === "create_table" && cur.parenDepth === 1 && !cur.sawCommaAtBody && !cur.prevWasExprOp) cur.afterCommentAtBody = true; };
  while (cur.pos < len && cur.pos < stopPos) {
    if (cur.steps >= maxSteps) { cur.budgeted = true; return; }
    const p = cur.pos, ch = input[p];
    if (isWsAt(input, p)) {
      let q = p;
      for (const lim = Math.min(len, stopPos, p + (maxSteps - cur.steps) + 1); q < lim && isWsAt(input, q); q++) if (input[q] === "\n" || input[q] === "\r") lineHasNonWs = false;
      cur.steps += q - p; cur.pos = q; continue;
    }
    if ((ch === "-" && input[p + 1] === "-") || (cur.useBackslash && ch === "#")) {
      let q = p + (ch === "#" ? 1 : 2);
      for (const lim = Math.min(len, p + (maxSteps - cur.steps) + 1); q < lim && input[q] !== "\n"; q++);
      cur.steps += q - p; cur.pos = q; cur.endedOnLineComment = true;
      if (cur.steps >= maxSteps && q < len && input[q] !== "\n") { cur.budgeted = true; return; }
      markComment(); continue;
    }
    if (ch === "/" && input[p + 1] === "*") {
      const bc = skipBlockComment(input, p, Math.min(len, p + (maxSteps - cur.steps) + 2));
      cur.steps += Math.max(2, bc.end - p); cur.pos = bc.end; cur.endedOnLineComment = false;
      if (!bc.closed) { if (bc.end >= len) cur.failed = true; else cur.budgeted = true; return; }
      markComment(); continue;
    }
    if ((ch === "*" && input[p + 1] === "/") || ch === "\\") { cur.failed = true; return; }
    if (ch === "'") {
      const isPgEsc = !cur.useBackslash && p > 0 && (input[p - 1] === "E" || input[p - 1] === "e") && (p < 2 || (input.charCodeAt(p - 2) < 128 && !isAsciiWordChar(input.charCodeAt(p - 2)) && input[p - 2] !== "."));
      const lim = Math.min(len, p + (maxSteps - cur.steps) + 2), sc = scanSingleQuoted(input, p, cur.useBackslash || isPgEsc, lim);
      cur.steps += Math.max(1, (sc.terminated ? sc.end : sc.close >= 0 ? sc.close : lim) - p); cur.pos = sc.end; cur.endedOnLineComment = false;
      if (sc.budgeted) { cur.budgeted = true; return; }
      if (!sc.terminated || !isValidLiteralBoundary(input, sc.end) || isInvalidGluedQuote(input, p, sc.end)) { cur.failed = true; return; }
      finishAtom(true); continue;
    }
    if (ch === '"' || ch === "`" || ch === "[") {
      const lim = Math.min(len, p + (maxSteps - cur.steps) + 2);
      const sc = ch === "[" && isArrayBracket(input, p) ? scanArrayBracket(input, p, lim) : scanQuotedDelim(input, p, ch === "[" ? "]" : ch, lim, false);
      cur.steps += Math.max(1, sc.end - p); cur.pos = sc.end; cur.endedOnLineComment = false;
      if (!sc.terminated) { if (sc.end >= len) cur.failed = true; else cur.budgeted = true; return; }
      finishAtom(); continue;
    }
    if (ch === "$") {
      const ds = scanDollarString(input, p, Math.min(len, p + (maxSteps - cur.steps) + 2));
      if (ds) {
        cur.steps += Math.max(1, ds.end - p); cur.pos = ds.end; cur.endedOnLineComment = false;
        if (!ds.terminated) { if (ds.budgeted) cur.budgeted = true; else cur.failed = true; return; }
        finishAtom(); continue;
      }
    }
    if (SYMBOLS.has(ch)) {
      cur.endedOnLineComment = false; cur.afterLiteral = false; cur.prevWasCloseParen = ch === ")";
      if (ch === "(") { cur.parenDepth++; cur.prevWasExprOp = true; cur.afterCommentAtBody = false; }
      else if (ch === ")") { cur.parenDepth--; cur.afterCommentAtBody = false; cur.prevWasExprOp = false; if (cur.parenDepth < 0) { cur.failed = true; return; } }
      else if (ch === ",") { if (cur.parenDepth === 1) { cur.sawCommaAtBody = true; cur.afterCommentAtBody = false; } cur.prevWasExprOp = true; }
      else if (ch === ";") {
        if (cur.parenDepth > 0) { cur.failed = true; return; }
        cur.steps++; cur.pos++; cur.ended = true; cur.stmtKind = "other"; cur.sawCommaAtBody = false; cur.afterCommentAtBody = false; cur.prevWasExprOp = false; lineHasNonWs = true;
        if (stopAtStmtEnd) return; continue;
      } else { cur.prevWasExprOp = EXPR_OP_SYMBOLS.has(ch); cur.afterCommentAtBody = false; }
      cur.steps++; cur.pos++; lineHasNonWs = true; continue;
    }
    const wLen = wordStartLen(input, p);
    if (wLen > 0) {
      const wordLim = Math.min(len, p + (maxSteps - cur.steps) + 2), q = scanWordEnd(input, p + wLen, wordLim);
      if (q === wordLim && q < len && scanWordEnd(input, q, Math.min(len, q + 2)) > q) { cur.steps += q - p; cur.pos = q; cur.budgeted = true; return; }
      const upper = input.slice(p, q).toUpperCase(), isCmtOn = upper === "COMMENT" && isCommentOnStartAt(input, q);
      if (stopAtStmtEnd && cur.parenDepth === 0 && ((!lineHasNonWs && (isCmtOn || (TOP_LEVEL_STMT_STARTERS.has(upper) && !(upper === "COMMENT" && (cur.stmtKind === "create_table" || cur.stmtKind === "alter_table"))))) || (cur.prevWasCloseParen && (isCmtOn || isNewlineTableDdlRecovery(input, q, upper))))) { cur.ended = true; return; }
      cur.steps += q - p; cur.pos = q; cur.endedOnLineComment = false;
      if (cur.afterLiteral && (cur.stmtKind === "create_table" || cur.stmtKind === "alter_table") && !(input[p] === "_" && input[q] === "'") && !VALID_POST_LITERAL_WORDS.has(upper)) { cur.failed = true; return; }
      if (cur.afterCommentAtBody && cur.stmtKind === "create_table" && cur.parenDepth === 1 && !cur.sawCommaAtBody && !MISSING_COMMA_EXCLUDED_WORDS.has(upper)) {
        const hLim = Math.min(len, q + Math.max(0, maxSteps - cur.steps) + 2), hEnd = skipHws(input, q, hLim);
        cur.steps += hEnd - q; cur.pos = hEnd;
        if (hEnd === hLim && hEnd < len && (input[hEnd] === " " || input[hEnd] === "\t")) { cur.budgeted = true; return; }
        if (CORE_SQL_TYPES.has(readAsciiWord(input, hEnd)?.upper ?? "")) { cur.failed = true; return; }
      }
      finishAtom(); continue;
    }
    cur.steps++; cur.pos++; cur.endedOnLineComment = false; finishAtom();
  }
  if ((stopAtStmtEnd || !cur.ended) && cur.pos >= len && cur.parenDepth > 0) cur.failed = true;
}

function disambiguateInStatement(input: string, stdEnd: number, bsEnd: number, parenDepth: number, stmtKind: StmtKind, stmtEnd: number, preferBackslash: boolean, budget: { remaining: number }): { chooseBs: boolean; cacheUntil: number } {
  const perSideMax = Math.floor(budget.remaining / 2);
  if (perSideMax <= 0) return { chooseBs: preferBackslash, cacheUntil: -1 };
  const mk = (pos: number, useBackslash: boolean): Tier3Cursor => ({ pos, useBackslash, parenDepth, stmtKind, failed: false, ended: false, budgeted: false, endedOnLineComment: false, steps: 0, sawCommaAtBody: false, afterCommentAtBody: false, afterLiteral: true, prevWasExprOp: false, prevWasCloseParen: false });
  const cStd = mk(stdEnd, false), cBs = mk(bsEnd, true);
  advanceTier3(input, cStd, true, input.length, perSideMax); advanceTier3(input, cBs, true, input.length, perSideMax);
  const align = (lag: Tier3Cursor, lead: Tier3Cursor): void => { advanceTier3(input, lag, false, lead.pos, perSideMax); if (!lag.failed && !lag.budgeted && !lag.endedOnLineComment && lead.pos < lag.pos && lead.pos !== stmtEnd) advanceTier3(input, lead, false, lag.pos, perSideMax); };
  if (!cStd.failed && !cBs.failed && !cStd.budgeted && !cBs.budgeted) { if (cStd.pos < cBs.pos) align(cStd, cBs); else if (cBs.pos < cStd.pos) align(cBs, cStd); }
  budget.remaining -= Math.max(2, cStd.steps + cBs.steps);
  const chooseBs = cStd.failed !== cBs.failed ? cStd.failed : preferBackslash, winner = chooseBs ? cBs : cStd;
  return { chooseBs, cacheUntil: !winner.failed && !winner.budgeted ? winner.pos : -1 };
}

// --- Section 6: Main tokenize() Loop ---

export function tokenize(input: string, options?: TokenizeOptions): Token[] {
  const tokens: Token[] = [], escapeMode = options?.backslashEscapes ?? "auto";
  const prescan = escapeMode === "auto" ? prescanStatements(input) : null;
  const statements = prescan?.statements ?? [], docDialect: Dialect = prescan?.docDialect ?? "neutral", hashComments = prescan?.hashComments;
  const bsCache: BsCache = { start: -1, close: -1, lineEnd: -1 };
  let stmtIdx = 0, stmtCacheUntil = -1, stmtCacheUseBs = false;
  let stmtBudget = { remaining: statements.length > 0 ? Math.max(128, (statements[0].end - statements[0].start) * 6) : 128 };
  let parenDepth = 0, stmtKind: StmtKind = "other", inCommentOnStmt = false, inAlterExpr = false, isAtStmtStart = true, lineHasNonWs = false, cmtAfterOp = false, prevSym = "", prevWord = "", i = 0;
  let arrayEnd = 0, arrayOpen = false; // Up to `arrayEnd` every "[" is a symbol.

  const emitAtom = (tok: Token, nextPos: number): void => { tokens.push(tok); i = nextPos; lineHasNonWs = true; isAtStmtStart = false; prevSym = ""; prevWord = ""; };

  while (i < input.length) {
    while (stmtIdx + 1 < statements.length && i >= statements[stmtIdx].end) { const s = statements[++stmtIdx]; stmtBudget = { remaining: Math.max(128, (s.end - s.start) * 6) }; stmtCacheUntil = -1; }
    const curStmt: StatementMeta | undefined = statements[stmtIdx], ch = input[i];

    if (isWsAt(input, i)) { if (ch === "\n" || ch === "\r") lineHasNonWs = false; i++; continue; }
    if (ch === "-" && input[i + 1] === "-") { while (i < input.length && input[i] !== "\n") i++; continue; }
    if (ch === "#" && (escapeMode === true || (escapeMode === "auto" && (hashComments?.has(i) || curStmt?.dialect === "mysql" || (i < stmtCacheUntil && stmtCacheUseBs))))) { while (i < input.length && input[i] !== "\n") i++; continue; }
    if (ch === "/" && input[i + 1] === "*") { const bc = skipBlockComment(input, i); if (bc.sawNewline) lineHasNonWs = false; i = bc.end; continue; }
    if (ch === "$") { const ds = scanDollarString(input, i); if (ds) emitAtom({ type: "LITERAL", value: input.slice(i, ds.end), position: i, ...(ds.terminated ? {} : { unterminated: true }) }, ds.end); else i++; continue; }
    if (ch === "'") {
      const start = i;
      let scan: StringScanResult;
      if (escapeMode !== "auto") scan = scanSingleQuoted(input, start, escapeMode);
      else {
        const std = scanSingleQuoted(input, start, false);
        if (!std.ambiguous) scan = std;
        else if (isPgEscapeStringPrefix(tokens, start)) scan = scanBackslashCached(input, start, bsCache);
        else if (curStmt?.noBackslashEscapes) scan = std;
        else if (inCommentOnStmt && parenDepth === 0 && tokens[tokens.length - 1]?.type === "KEYWORD" && tokens[tokens.length - 1].value.toUpperCase() === "IS") { inCommentOnStmt = false; scan = std; }
        else {
          const bs = scanBackslashCached(input, start, bsCache);
          const { stdLocal, bsLocal } = compareReadings(input, std, bs);
          if (std.end === bs.end && std.terminated === bs.terminated) scan = std;
          else if (stdLocal !== bsLocal) scan = stdLocal ? std : bs;
          else if (!stdLocal) scan = std.terminated !== bs.terminated ? (std.terminated ? bs : std) : std;
          else if (start < stmtCacheUntil) scan = stmtCacheUseBs ? bs : std;
          else if (curStmt?.dialect === "postgres" && (inAlterExpr || !isInlineMySqlCommentContext(tokens, parenDepth, stmtKind, cmtAfterOp))) scan = std;
          else {
            const inlineCmt = !inAlterExpr && isInlineMySqlCommentContext(tokens, parenDepth, stmtKind, cmtAfterOp);
            const resolved = curStmt ? resolveStatementDialect(curStmt.dialect, docDialect) : "ambiguous";
            const res = disambiguateInStatement(input, std.end, bs.end, parenDepth, stmtKind, curStmt?.end ?? input.length, inlineCmt || resolved === "mysql", stmtBudget);
            if (res.cacheUntil > start) { stmtCacheUntil = curStmt ? Math.min(res.cacheUntil, curStmt.end) : res.cacheUntil; stmtCacheUseBs = res.chooseBs; }
            scan = res.chooseBs ? bs : std;
          }
        }
      }
      emitAtom({ type: "LITERAL", value: input.slice(start, scan.end), position: start, ...(scan.terminated ? {} : { unterminated: true }) }, scan.end); continue;
    }
    if (ch === "[" && i >= arrayEnd && isArrayBracket(input, i)) { const arr = scanArrayBracket(input, i, arrayOpen ? Math.min(input.length, i + OPEN_ARRAY_SCAN_LIMIT) : input.length); if (arr.terminated) arrayEnd = arr.end; else arrayOpen = true; }
    if ((ch === "[" && i >= arrayEnd) || ch === '"' || ch === "`") { const sc = scanQuotedDelim(input, i, ch === "[" ? "]" : ch); emitAtom({ type: "IDENTIFIER", value: sc.inner, position: i, ...(sc.terminated ? {} : { unterminated: true }) }, sc.end); continue; }
    if (SYMBOLS.has(ch)) {
      tokens.push({ type: "SYMBOL", value: ch, position: i });
      if (ch === "(") parenDepth++;
      else if (ch === ")" && parenDepth > 0) parenDepth--;
      else if (ch === ";" && parenDepth === 0) { stmtKind = "other"; inCommentOnStmt = false; inAlterExpr = false; isAtStmtStart = true; stmtCacheUntil = -1; }
      else if (ch === "," && parenDepth === 0) inAlterExpr = false;
      if (ch !== ";") isAtStmtStart = false;
      lineHasNonWs = true; prevSym = ch; prevWord = ""; i++; continue;
    }
    if (ch >= "0" && ch <= "9") { let end = i; while (end < input.length && ((input[end] >= "0" && input[end] <= "9") || input[end] === ".")) end++; emitAtom({ type: "LITERAL", value: input.slice(i, end), position: i }, end); continue; }
    const wLen = wordStartLen(input, i);
    if (wLen > 0) {
      const start = i; i = scanWordEnd(input, i + wLen);
      const word = input.slice(start, i), upper = word.toUpperCase();
      tokens.push({ type: SQL_KEYWORDS.has(upper) ? "KEYWORD" : "IDENTIFIER", value: word, position: start });
      if (!isAtStmtStart && shouldBreakStmt(input, i, upper, parenDepth, lineHasNonWs, prevSym, prevWord, stmtKind)) { parenDepth = 0; stmtKind = "other"; inCommentOnStmt = false; inAlterExpr = false; isAtStmtStart = true; stmtCacheUntil = -1; }
      if (isAtStmtStart) { stmtKind = classifyStmtStart(input, i, upper).kind; if (stmtKind === "comment_on") inCommentOnStmt = true; isAtStmtStart = false; }
      else if (isCtasSelect(stmtKind, parenDepth, upper, prevSym, prevWord)) stmtKind = "other";
      else if (isAlterExprStart(input, i, stmtKind, parenDepth, upper, prevWord, tokens[tokens.length - 3]?.value.toUpperCase() ?? "")) inAlterExpr = true;
      if (upper === "COMMENT") cmtAfterOp = prevSym !== "" && prevSym !== ")" && prevSym !== ","; lineHasNonWs = true; prevSym = ""; prevWord = upper; continue;
    }
    lineHasNonWs = true; isAtStmtStart = false; prevSym = ch; prevWord = ""; i++;
  }
  return tokens;
}
