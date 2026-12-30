import { unescapeSqlStringLiteral, type Token } from "./tokenizer";
import type {
  AlterDirective,
  Entity,
  Column,
  ColumnChanges,
  Relation,
  ParseError,
  ParseWarning,
  ParsedForeignKey,
  ReferentialAction,
  ReferentialActions,
  UnreadKey,
  WrittenName,
} from "../model/types";
import { createColumn, createEntity, createRelation } from "../model/factory";
import { applyColumnChanges, getPrimaryKeyColumns, redefineColumn, replaceKeyColumn, setPrimaryKey } from "../model/keys";
import { MAX_COLUMNS_PER_ENTITY } from "../storage/index";
import {
  isRecoveryStatementStartAt,
  readColumnType,
  readDefaultExpressionTokens,
  readEscapeString,
} from "./tokenReaders";

/** A table name as a statement writes it. */
interface TableName {
  name: string;
  /** What stands right in front of the name: a schema, or a database in MySQL. */
  schema?: string;
}

/** The table that a statement is about, and its entity if the same text creates it. */
interface StatementTable extends TableName {
  entity?: Entity;
}

/** Where names without a schema belong, from `SET search_path` or `USE`. */
interface CurrentSchema {
  /** New tables go to the first one. */
  names: string[];
  /** Set by USE: a database, which has schemas of its own in SQL Server. */
  isDatabase: boolean;
}

/** A column that foreign keys name at one of their ends. A later CHANGE COLUMN changes the name for all of them. */
interface ColumnInKeys {
  name: string;
  keys: Set<PendingForeignKey>;
}

/** A foreign key whose target is looked up once every table has been read. */
interface PendingForeignKey {
  /** Absent if the table that holds the key is not in the text. */
  relation?: Relation;
  foreignKey: ParsedForeignKey;
  target: TableName;
  sourceColumn: ColumnInKeys;
  targetColumn?: ColumnInKeys;
  sourceSchema?: string;
  /** What was current where the key is written. */
  current: CurrentSchema;
}

/**
 * - "ambiguous": tables in several schemas have the name.
 * - "elsewhere": the statement names a schema, and the text has the name only in another one.
 */
type TableLookup = Entity | "ambiguous" | "elsewhere" | undefined;

interface ParserState {
  tokens: Token[];
  input: string;
  pos: number;
  entities: Entity[];
  /** The first table of each name and schema. The schema is "" where none is known. */
  tablesByName: Map<string, Map<string, Entity>>;
  current: CurrentSchema;
  /** What becomes current again after a transaction with `SET LOCAL`. */
  currentAfterCommit: CurrentSchema | null;
  entityById: Map<string, Entity>;
  columnByNormName: Map<string, Map<string, Column>>;
  columnIndex: Map<Column, number>;
  duplicateColumnsByNormName: Map<string, Map<string, Column[]>>;
  removedColumns: Set<Column>;
  entitiesWithRemovedColumns: Set<Entity>;
  /** The foreign keys of tables in this text, by table and name of the constraint. */
  foreignKeysByName: Map<string, PendingForeignKey>;
  droppedForeignKeys: Set<ParsedForeignKey>;
  /** The columns that hold foreign keys, by their table and name at this point of the text. */
  sourceColumns: Map<string, ColumnInKeys>;
  /** All foreign keys, and the changes of columns between them. The table that a key refers to can come later. */
  keySteps: (PendingForeignKey | { table: StatementTable; alter: AlterDirective })[];
  pendingForeignKeys: PendingForeignKey[];
  /** The parts of the text that do not run with the rest, the first one last. */
  separateParts: TextPart[];
  /** How many columns LIKE has copied. */
  copiedColumnCount: number;
  alters: AlterDirective[];
  foreignKeys: ParsedForeignKey[];
  unreadKeys: UnreadKey[];
  namedTables: Set<string>;
  /** Whether a DO block or an EXEC holds a foreign key. Its text is not read. */
  hasForeignKeyInCode: boolean;
  errors: ParseError[];
  warnings: ParseWarning[];
  newlineOffsets: number[];
}

function peek(state: ParserState): Token | null {
  return state.pos < state.tokens.length ? state.tokens[state.pos] : null;
}

function advance(state: ParserState): Token | null {
  if (state.pos < state.tokens.length) {
    return state.tokens[state.pos++];
  }
  return null;
}

function matchKeyword(state: ParserState, keyword: string): boolean {
  const t = peek(state);
  return t !== null && t.type === "KEYWORD" && t.value.toUpperCase() === keyword;
}

// Like matchKeyword but also accepts IDENTIFIER tokens, for SQL words that are
// not in the tokenizer's keyword list (e.g. GENERATED, IDENTITY).
function matchWord(state: ParserState, word: string): boolean {
  const t = peek(state);
  return t !== null && (t.type === "KEYWORD" || t.type === "IDENTIFIER") && t.value.toUpperCase() === word;
}

function expectKeyword(state: ParserState, keyword: string): boolean {
  if (matchKeyword(state, keyword)) {
    advance(state);
    return true;
  }
  return false;
}

function matchSymbol(state: ParserState, symbol: string): boolean {
  const t = peek(state);
  return t !== null && t.type === "SYMBOL" && t.value === symbol;
}

function expectSymbol(state: ParserState, symbol: string): boolean {
  if (matchSymbol(state, symbol)) {
    advance(state);
    return true;
  }
  return false;
}

function readIdentifier(state: ParserState): string | null {
  const t = peek(state);
  if (t && (t.type === "IDENTIFIER" || t.type === "KEYWORD")) {
    advance(state);
    return t.value;
  }
  return null;
}

function readTableName(state: ParserState): TableName | null {
  const table = readQualifiedName(state);
  if (table) state.namedTables.add(table.name);
  return table;
}

function readQualifiedName(state: ParserState): TableName | null {
  const first = readIdentifier(state);
  if (!first) return null;
  const parts = [first];
  while (matchSymbol(state, ".")) {
    advance(state);
    const part = readIdentifier(state);
    if (!part) break;
    parts.push(part);
  }
  return toTableName(parts);
}

function toTableName(parts: string[]): TableName {
  return { name: parts[parts.length - 1], ...(parts.length > 1 ? { schema: parts[parts.length - 2] } : {}) };
}

/** The token's text if it is a name with capitals that is not in quotes. See WrittenName. */
function unquotedNameOf(state: ParserState, token: Token | undefined): string | undefined {
  if (!token || !/[A-Z]/.test(token.value)) return undefined;
  return /["'`[]/.test(state.input[token.position] ?? "") ? undefined : token.value;
}

function readSqlStringLiteral(state: ParserState, allowBackslashEscapes: boolean): string | null {
  const escapeString = readEscapeString(state.tokens, state.pos);
  if (escapeString !== null) {
    state.pos += 2;
    return escapeString;
  }
  const t = peek(state);
  if (!t || t.type !== "LITERAL" || !t.value.startsWith("'")) return null;
  advance(state);
  return unescapeSqlStringLiteral(t.value, Boolean(t.unterminated), allowBackslashEscapes);
}

function computeNewlineOffsets(input: string): number[] {
  const offsets: number[] = [];
  for (let i = 0; i < input.length; i++) {
    if (input.charCodeAt(i) === 10) {
      offsets.push(i);
    }
  }
  return offsets;
}

// 1-based line number matching `input.substring(0, position).split("\n").length`
// via O(log L) binary search over precomputed '\n' offsets.
function getLineNumber(newlineOffsets: number[], position: number): number {
  let low = 0;
  let high = newlineOffsets.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (newlineOffsets[mid] < position) {
      low = mid + 1;
    } else {
      high = mid;
    }
  }
  return low + 1;
}

function addWarning(state: ParserState, position: number, message: string, snippet: string): void {
  state.warnings.push({ line: getLineNumber(state.newlineOffsets, position), message, snippet });
}

function normName(value: string): string {
  return value.normalize("NFC").toLowerCase();
}

/** Where PostgreSQL and SQL Server put a table that is written without a schema. */
const DEFAULT_SCHEMAS = ["public", "dbo"];

/** The table that a name in a statement means. */
function findEntity(state: ParserState, { name, schema }: TableName, { names, isDatabase } = state.current): TableLookup {
  const bySchema = state.tablesByName.get(normName(name));
  if (!bySchema) return undefined;
  if (schema !== undefined) {
    const schemaKey = normName(schema);
    // After USE, tables without a schema are known by their database.
    const inDatabase = isDatabase && DEFAULT_SCHEMAS.includes(schemaKey) ? bySchema.get(names[0]) : undefined;
    return bySchema.get(schemaKey) ?? bySchema.get("") ?? inDatabase ?? "elsewhere";
  }
  const hasDefault = isDatabase || names.length === 0;
  for (const key of [...names, "", ...(hasDefault ? DEFAULT_SCHEMAS : [])]) {
    const entity = bySchema.get(key);
    if (entity) return entity;
  }
  return bySchema.size === 1 ? firstOf(bySchema) : "ambiguous";
}

/** The table that a foreign key refers to. */
function findTargetEntity(
  state: ParserState,
  { target, sourceSchema, current }: PendingForeignKey,
): Exclude<TableLookup, "ambiguous"> {
  // MySQL looks in the database of the table that holds the key.
  const found = findEntity(state, target, current.isDatabase && sourceSchema !== undefined
    ? { ...current, names: [normName(sourceSchema)] }
    : current);
  if (target.schema !== undefined) {
    // `REFERENCES auth.users` in a script with its own `users` means another table.
    const schemaKey = normName(target.schema);
    const bySchema = state.tablesByName.get(normName(target.name));
    if (found && found === bySchema?.get("") && !DEFAULT_SCHEMAS.includes(schemaKey)) return "elsewhere";
  }
  if (found !== "ambiguous") return found;
  const bySchema = state.tablesByName.get(normName(target.name))!;
  return bySchema.get(normName(sourceSchema ?? "")) ?? firstOf(bySchema);
}

function firstOf(bySchema: Map<string, Entity>): Entity | undefined {
  return bySchema.values().next().value;
}

function findColumnByName(state: ParserState, entity: Entity, columnName: string): Column | undefined {
  return state.columnByNormName.get(entity.id)?.get(normName(columnName));
}

function registerEntity(
  state: ParserState,
  entity: Entity,
  { name, schema = state.current.names[0] ?? "" }: TableName,
  colMap: Map<string, Column>,
  duplicateColMap?: Map<string, Column[]>,
): void {
  state.entities.push(entity);
  state.entityById.set(entity.id, entity);
  const nameKey = normName(name);
  const schemaKey = normName(schema);
  const bySchema = state.tablesByName.get(nameKey) ?? new Map<string, Entity>();
  state.tablesByName.set(nameKey, bySchema);
  if (!bySchema.has(schemaKey)) bySchema.set(schemaKey, entity);
  state.columnByNormName.set(entity.id, colMap);
  if (duplicateColMap) {
    state.duplicateColumnsByNormName.set(entity.id, duplicateColMap);
  }
}

function readIdentifierList(state: ParserState): string[] | null {
  const savedPos = state.pos;
  if (!expectSymbol(state, "(")) return null;

  const names: string[] = [];
  while (state.pos < state.tokens.length && !matchSymbol(state, ")")) {
    const name = readIdentifier(state);
    if (!name) {
      state.pos = savedPos;
      return null;
    }
    names.push(name);

    if (matchSymbol(state, ",")) {
      advance(state);
      if (matchSymbol(state, ")")) {
        state.pos = savedPos;
        return null;
      }
      continue;
    }

    if (!matchSymbol(state, ")")) {
      state.pos = savedPos;
      return null;
    }
  }

  if (!expectSymbol(state, ")") || names.length === 0) {
    state.pos = savedPos;
    return null;
  }
  return names;
}

function consumeMySqlPrefixLength(state: ParserState): boolean {
  if (!matchSymbol(state, "(")) return false;
  const lenToken = state.tokens[state.pos + 1];
  const closeToken = state.tokens[state.pos + 2];
  if (
    lenToken &&
    lenToken.type === "LITERAL" &&
    /^\d+$/.test(lenToken.value) &&
    closeToken &&
    closeToken.type === "SYMBOL" &&
    closeToken.value === ")"
  ) {
    state.pos += 3;
    return true;
  }
  return false;
}

function consumeOptionalSortOrder(state: ParserState): void {
  if (matchWord(state, "ASC") || matchWord(state, "DESC")) {
    advance(state);
  }
  if (matchWord(state, "NULLS")) {
    const next = state.tokens[state.pos + 1];
    const nextVal =
      next && (next.type === "KEYWORD" || next.type === "IDENTIFIER")
        ? next.value.toUpperCase()
        : "";
    if (nextVal === "FIRST" || nextVal === "LAST") {
      advance(state);
      advance(state);
    }
  }
}

function readIndexColumnList(state: ParserState): string[] | null {
  const savedPos = state.pos;
  if (!expectSymbol(state, "(")) return null;

  const names: string[] = [];
  while (state.pos < state.tokens.length && !matchSymbol(state, ")")) {
    const name = readIdentifier(state);
    if (!name) {
      state.pos = savedPos;
      return null;
    }
    names.push(name);

    if (matchSymbol(state, "(") && !consumeMySqlPrefixLength(state)) {
      state.pos = savedPos;
      return null;
    }
    consumeOptionalSortOrder(state);

    if (matchSymbol(state, ",")) {
      advance(state);
      if (matchSymbol(state, ")")) {
        state.pos = savedPos;
        return null;
      }
      continue;
    }

    if (!matchSymbol(state, ")")) {
      state.pos = savedPos;
      return null;
    }
  }

  if (!expectSymbol(state, ")") || names.length === 0) {
    state.pos = savedPos;
    return null;
  }
  return names;
}

const NON_TABLE_OPTION_STATEMENT_STARTERS = new Set([
  "SELECT", "UPDATE", "DELETE", "PRAGMA", "USE", "BEGIN", "COMMIT",
  "ROLLBACK", "TRUNCATE", "ANALYZE", "VACUUM", "SAVEPOINT", "DESCRIBE",
  "UNLOCK", "DO", "COPY", "CALL", "EXPLAIN", "SHOW", "WITH", "MERGE", "REPLACE",
]);

const TABLE_OPTION_VALUE_PRECEDING_WORDS = new Set([
  "ENGINE", "CHARSET", "COLLATE", "TABLESPACE", "ON", "FOR",
]);

function isStatementStart(state: ParserState): boolean {
  return isRecoveryStatementStartAt(state.tokens, state.pos);
}

// Stops parseCreateTable's table-options scan before semicolon-less non-table
// statements (`SET a = 1, comment = '...'`, `SELECT`, `PRAGMA`, `UPDATE`, etc.)
// without breaking valid table options (`CHARACTER SET`, `TABLESPACE select`,
// `ENGINE = MERGE`, `WITH (fillfactor = 70)`, `ON COMMIT DELETE ROWS`).
function isNonTableOptionStatementStart(state: ParserState): boolean {
  const tok = peek(state);
  if (!tok || (tok.type !== "KEYWORD" && tok.type !== "IDENTIFIER")) return false;
  const upper = tok.value.toUpperCase();

  const isSet = upper === "SET";
  if (isSet || upper === "UPDATE" || upper === "DELETE") {
    if (tok.type !== "KEYWORD") return false;
  } else if (!NON_TABLE_OPTION_STATEMENT_STARTERS.has(upper)) {
    return false;
  }

  const prev = state.pos > 0 ? state.tokens[state.pos - 1] : null;
  if (prev) {
    if (prev.type === "SYMBOL" && (prev.value === "=" || prev.value === ".")) {
      return false;
    }
    if (prev.type === "KEYWORD" || prev.type === "IDENTIFIER") {
      const prevUpper = prev.value.toUpperCase();
      if (isSet && prevUpper === "CHARACTER") return false;
      if (TABLE_OPTION_VALUE_PRECEDING_WORDS.has(prevUpper)) return false;
      if (upper === "DELETE" && prevUpper === "COMMIT") {
        const next = state.tokens[state.pos + 1];
        if (
          next &&
          (next.type === "KEYWORD" || next.type === "IDENTIFIER") &&
          next.value.toUpperCase() === "ROWS"
        ) {
          return false;
        }
      }
    }
  }

  if (upper === "WITH") {
    const next = state.tokens[state.pos + 1];
    if (next?.type === "SYMBOL" && next.value === "(") return false;
    if (next && (next.type === "KEYWORD" || next.type === "IDENTIFIER")) {
      const nextUpper = next.value.toUpperCase();
      const next2 = state.tokens[state.pos + 2];
      const next2Upper =
        next2 && (next2.type === "KEYWORD" || next2.type === "IDENTIFIER")
          ? next2.value.toUpperCase()
          : "";
      if (nextUpper === "OIDS" && next2Upper !== "AS" && !(next2?.type === "SYMBOL" && next2.value === "(")) {
        return false;
      }
      if (nextUpper === "SYSTEM" && next2Upper === "VERSIONING") {
        return false;
      }
    }
  }

  return true;
}

function isRecoveryStatementStart(state: ParserState): boolean {
  return isRecoveryStatementStartAt(state.tokens, state.pos);
}

// Skip tokens inside a CREATE TABLE body or parenthesized list until the next
// `,` or `)` at paren depth 0, or a statement boundary (`;` or unambiguous
// statement start) at any paren depth. Does NOT consume the stopping delimiter.
function skipToListDelimiter(state: ParserState): void {
  let depth = 0;
  while (state.pos < state.tokens.length) {
    const t = peek(state)!;
    if ((t.type === "SYMBOL" && t.value === ";") || isRecoveryStatementStart(state)) {
      break;
    }
    if (t.type === "SYMBOL" && t.value === "(") {
      depth++;
      advance(state);
      continue;
    }
    if (t.type === "SYMBOL" && t.value === ")") {
      if (depth === 0) break;
      depth--;
      advance(state);
      continue;
    }
    if (depth === 0 && t.type === "SYMBOL" && t.value === ",") {
      break;
    }
    advance(state);
  }
}

// One referential action: CASCADE | RESTRICT | NO ACTION | SET NULL | SET DEFAULT.
function readReferentialAction(state: ParserState): ReferentialAction | undefined {
  if (expectKeyword(state, "CASCADE")) return "CASCADE";
  if (expectKeyword(state, "RESTRICT")) return "RESTRICT";
  if (expectKeyword(state, "NO")) return expectKeyword(state, "ACTION") ? "NO ACTION" : undefined;
  if (expectKeyword(state, "SET")) {
    if (expectKeyword(state, "NULL")) return "SET NULL";
    if (expectKeyword(state, "DEFAULT")) return "SET DEFAULT";
  }
  return undefined;
}

const FK_MATCH_TYPES = new Set(["SIMPLE", "FULL", "PARTIAL"]);

// Consume repeated `[MATCH SIMPLE|FULL|PARTIAL] ON DELETE|UPDATE <action>`
// clauses. Parses the clause structure instead of eating a keyword set, so a
// bare DEFAULT/NOT NULL column modifier after the FK actions is left for the
// column-modifier loop. MATCH must be consumed here too: left behind, its
// action's trailing NULL/DEFAULT would corrupt column metadata.
function readForeignKeyActions(state: ParserState): ReferentialActions {
  const actions: ReferentialActions = {};
  for (;;) {
    if (matchWord(state, "MATCH")) {
      const next = state.tokens[state.pos + 1];
      const matchType =
        next && (next.type === "KEYWORD" || next.type === "IDENTIFIER") ? next.value.toUpperCase() : "";
      if (!FK_MATCH_TYPES.has(matchType)) return actions;
      advance(state);
      advance(state);
      continue;
    }
    if (!matchKeyword(state, "ON")) return actions;
    const next = state.tokens[state.pos + 1];
    const verb = next && next.type === "KEYWORD" ? next.value.toUpperCase() : "";
    if (verb !== "DELETE" && verb !== "UPDATE") return actions;
    advance(state);
    advance(state);
    const action = readReferentialAction(state);
    if (action) actions[verb === "DELETE" ? "onDelete" : "onUpdate"] = action;
  }
}

function readDefaultExpression(state: ParserState): string | undefined {
  const result = readDefaultExpressionTokens(state.tokens, state.pos);
  state.pos = result.nextPosition;
  return result.value;
}

// Consume a balanced parenthesised group starting at the current "(" token.
// Used to skip inline constraint expressions (e.g. CHECK (id > 0)) so their
// inner ")" is not mistaken for the end of the column list. No-op if the
// current token is not "(".
function skipBalancedParens(state: ParserState): void {
  if (!matchSymbol(state, "(")) return;
  let depth = 0;
  while (state.pos < state.tokens.length) {
    const t = peek(state)!;
    if ((t.type === "SYMBOL" && t.value === ";") || isRecoveryStatementStart(state)) {
      break;
    }
    advance(state);
    if (t.type === "SYMBOL" && t.value === "(") depth++;
    else if (t.type === "SYMBOL" && t.value === ")") {
      depth--;
      if (depth === 0) break;
    }
  }
}

function skipToNextStatement(state: ParserState): void {
  while (state.pos < state.tokens.length) {
    const t = state.tokens[state.pos];
    if (t.type === "SYMBOL" && t.value === ";") {
      state.pos++;
      return;
    }
    if (
      t.type === "KEYWORD" &&
      (t.value.toUpperCase() === "CREATE" ||
        t.value.toUpperCase() === "ALTER" ||
        t.value.toUpperCase() === "COMMENT") &&
      isRecoveryStatementStartAt(state.tokens, state.pos)
    ) {
      return;
    }
    state.pos++;
  }
}

function parseColumnType(state: ParserState): string {
  if (isRecoveryStatementStart(state)) return "UNKNOWN";
  const result = readColumnType(state.tokens, state.pos);
  if (!result) return "UNKNOWN";
  state.pos = result.nextPosition;
  return result.value;
}

const SERIAL_TYPE_BASE: Record<string, string> = {
  SERIAL: "INTEGER",
  BIGSERIAL: "BIGINT",
  SMALLSERIAL: "SMALLINT",
};

/** The end of a foreign key that the declaring table does not name. */
interface ForeignKeyTarget extends Pick<ParsedForeignKey, "targetColumn" | "name" | "unquotedName" | "line" | "onDelete" | "onUpdate"> {
  table: TableName;
}

interface ParsedColumn {
  column: Column;
  inlineRef: ForeignKeyTarget | null;
}

/** CURRENT_TIMESTAMP, NOW() and the like, with an optional precision. */
function readCurrentTimestamp(state: ParserState): string | undefined {
  if (!matchWord(state, "CURRENT_TIMESTAMP") && !matchWord(state, "NOW")) return undefined;
  let expression = advance(state)!.value;
  if (expectSymbol(state, "(")) {
    const precision = matchSymbol(state, ")") ? "" : advance(state)?.value ?? "";
    expectSymbol(state, ")");
    expression += `(${precision})`;
  }
  return expression;
}

function parseColumnDefinition(state: ParserState, tableName: string): ParsedColumn | null {
  if (isRecoveryStatementStart(state)) return null;
  const columnPosition = peek(state)?.position ?? 0;
  const unquotedName = unquotedNameOf(state, state.tokens[state.pos]);
  const colName = readIdentifier(state);
  if (!colName) return null;

  let colType = parseColumnType(state);
  let nullable = true;
  let isPK = false;
  let isForeignKey = false;
  let isUnique = false;
  let isAutoIncrement = false;
  let defaultValue: string | undefined;
  let comment: string | undefined;
  let inlineRef: ForeignKeyTarget | null = null;
  let referenceName: WrittenName | undefined;
  let onUpdate: string | undefined;

  // PostgreSQL serial pseudo-types are sugar for an integer type plus an
  // auto-generated sequence; normalize to the base type and keep the flag so
  // dialect-aware export can re-emit them. Serial columns are implicitly NOT NULL.
  const serialBase = SERIAL_TYPE_BASE[colType.toUpperCase()];
  if (serialBase) {
    colType = serialBase;
    isAutoIncrement = true;
    nullable = false;
  }

  // column modifiers
  while (state.pos < state.tokens.length && !matchSymbol(state, ",") && !matchSymbol(state, ")") && !matchSymbol(state, ";")) {
    if (isRecoveryStatementStart(state)) break;
    if (matchKeyword(state, "NOT")) {
      advance(state);
      if (expectKeyword(state, "NULL")) {
        nullable = false;
      }
      continue;
    }
    if (matchKeyword(state, "NULL")) {
      advance(state);
      nullable = true;
      continue;
    }
    if (matchKeyword(state, "PRIMARY")) {
      advance(state);
      expectKeyword(state, "KEY");
      isPK = true;
      nullable = false;
      continue;
    }
    if (matchKeyword(state, "DEFAULT")) {
      advance(state);
      defaultValue = readDefaultExpression(state);
      continue;
    }
    if (matchKeyword(state, "CONSTRAINT")) {
      advance(state);
      // SQL Server allows FOREIGN KEY after the name.
      const next = state.tokens.slice(state.pos + 1, state.pos + 4).map(({ value }) => value).join(" ");
      if (/^(?:FOREIGN KEY )?REFERENCES\b/i.test(next)) {
        referenceName = readConstraintName(state);
        if (expectKeyword(state, "FOREIGN")) expectKeyword(state, "KEY");
      }
      continue;
    }
    if (matchKeyword(state, "REFERENCES")) {
      const referenceToken = advance(state)!;
      const refTable = isRecoveryStatementStart(state)
        ? null
        : readTableName(state);
      if (!refTable) {
        addWarning(state, referenceToken.position, "Malformed REFERENCES constraint ignored", "REFERENCES");
        state.unreadKeys.push({ tableName, key: "foreign" });
        continue;
      }
      const target: ForeignKeyTarget = {
        table: refTable,
        line: getLineNumber(state.newlineOffsets, referenceToken.position),
      };
      if (matchSymbol(state, "(")) {
        const refCols = readIdentifierList(state);
        if (refCols && refCols.length === 1) {
          isForeignKey = true;
          inlineRef = { ...target, targetColumn: refCols[0] };
        } else {
          state.unreadKeys.push({ tableName, key: "foreign" });
          addWarning(
            state,
            referenceToken.position,
            refCols && refCols.length > 1
              ? "Composite FOREIGN KEY ignored"
              : "Malformed REFERENCES constraint ignored",
            "REFERENCES",
          );
          if (!refCols) {
            skipBalancedParens(state);
          }
        }
      } else {
        isForeignKey = true;
        inlineRef = target;
      }
      const actions = readForeignKeyActions(state);
      if (inlineRef) inlineRef = { ...inlineRef, ...actions, ...referenceName };
      continue;
    }
    if (matchKeyword(state, "COMMENT")) {
      advance(state);
      const parsedComment = readSqlStringLiteral(state, true);
      if (parsedComment !== null) {
        comment = parsedComment;
      }
      continue;
    }
    if (matchKeyword(state, "UNIQUE")) {
      advance(state);
      isUnique = true;
      continue;
    }
    if (matchKeyword(state, "AUTO_INCREMENT") || matchKeyword(state, "SERIAL")) {
      advance(state);
      isAutoIncrement = true;
      nullable = false; // auto-increment columns are implicitly NOT NULL
      continue;
    }
    // PostgreSQL identity: GENERATED { ALWAYS | BY DEFAULT } AS IDENTITY [(...)].
    // Must be consumed as a unit — otherwise the DEFAULT branch above swallows
    // "AS IDENTITY" into defaultValue. GENERATED ALWAYS AS (expr) [STORED]
    // (a generated column) falls through to the balanced-paren skip unflagged.
    if (matchWord(state, "GENERATED")) {
      advance(state);
      if (matchWord(state, "ALWAYS")) {
        advance(state);
      } else if (matchWord(state, "BY")) {
        advance(state);
        if (matchKeyword(state, "DEFAULT")) advance(state);
      }
      if (matchWord(state, "AS")) advance(state);
      if (matchWord(state, "IDENTITY")) {
        advance(state);
        isAutoIncrement = true;
        nullable = false; // identity columns are implicitly NOT NULL
      }
      continue;
    }
    // Inline column constraint with a parenthesised expression, e.g.
    // `id INT CHECK (id > 0)` or `... CONSTRAINT c CHECK (...)`. The expression's
    // parentheses must be consumed as a balanced group; otherwise the inner ")"
    // is misread as the end of the column list and every following column is
    // silently dropped.
    if (matchKeyword(state, "CHECK")) {
      advance(state);
      skipBalancedParens(state);
      continue;
    }
    // A stray "(" here belongs to some constraint expression we don't model;
    // skip it as a balanced group rather than stepping one token in (which
    // would let its closing ")" terminate the column list prematurely).
    if (matchSymbol(state, "(")) {
      skipBalancedParens(state);
      continue;
    }
    if (matchWord(state, "ON") && state.tokens[state.pos + 1]?.value.toUpperCase() === "UPDATE") {
      advance(state);
      advance(state);
      onUpdate = readCurrentTimestamp(state);
      continue;
    }
    // unknown modifier - skip
    advance(state);
  }

  // MySQL sets the column again on every change. That is kept as part of the default value.
  if (onUpdate) {
    const initial = defaultValue ?? (nullable ? "NULL" : "");
    if (/^(?:NULL$|CURRENT_TIMESTAMP\b|NOW\b)/i.test(initial)) {
      defaultValue = `${initial} ON UPDATE ${onUpdate}`;
    } else {
      addWarning(state, columnPosition, `Column ${colName}: ON UPDATE ${onUpdate} skipped`, colName);
    }
  }

  const column = createColumn({
    name: colName,
    unquotedName,
    type: colType,
    nullable,
    isPrimaryKey: isPK,
    isForeignKey,
    isUnique,
    isAutoIncrement,
    comment,
  });
  // A column that counts up is never NULL, so one that can be NULL keeps nextval as its default value.
  const withDefault = nullable ? { ...column, defaultValue } : applyColumnChanges(column, { defaultValue });
  return { column: withDefault, inlineRef };
}

function upsertColumn(state: ParserState, entity: Entity, column: Column): void {
  const colKey = normName(column.name);
  let colMap = state.columnByNormName.get(entity.id);
  if (!colMap) {
    colMap = new Map<string, Column>();
    state.columnByNormName.set(entity.id, colMap);
  }
  const existing = colMap.get(colKey);
  if (existing) {
    const existingIndex = state.columnIndex.get(existing);
    const updated = redefineColumn(existing, column);
    if (existingIndex !== undefined) {
      entity.columns[existingIndex] = updated;
      state.columnIndex.delete(existing);
      state.columnIndex.set(updated, existingIndex);
    } else {
      const idx = entity.columns.length;
      entity.columns.push(updated);
      state.columnIndex.set(updated, idx);
    }
    colMap.set(colKey, updated);
    return;
  }
  const idx = entity.columns.length;
  entity.columns.push(column);
  state.columnIndex.set(column, idx);
  colMap.set(colKey, column);
}

function removeColumn(state: ParserState, entity: Entity, columnName: string): void {
  const colKey = normName(columnName);
  const colMap = state.columnByNormName.get(entity.id);
  const existing = colMap?.get(colKey);
  if (!existing) return;
  state.removedColumns.add(existing);
  state.columnIndex.delete(existing);
  colMap!.delete(colKey);
  const dupMap = state.duplicateColumnsByNormName.get(entity.id);
  const dups = dupMap?.get(colKey);
  if (dups) {
    for (const dup of dups) {
      state.removedColumns.add(dup);
      state.columnIndex.delete(dup);
    }
    dupMap!.delete(colKey);
  }
  state.entitiesWithRemovedColumns.add(entity);
}

/** Applies an ALTER to a table of the same text. */
function applyAlterToCreatedEntity(state: ParserState, entity: Entity, alter: AlterDirective, position: number): void {
  switch (alter.kind) {
    case "addColumn":
    case "modifyColumn":
      upsertColumn(state, entity, alter.column);
      return;
    case "dropColumn":
      removeColumn(state, entity, alter.columnName);
      return;
    case "alterColumn": {
      const column = findColumnByName(state, entity, alter.columnName);
      if (column) Object.assign(column, applyColumnChanges(column, alter.changes));
      else warnMissingColumns(state, position, alter.tableName, [alter.columnName]);
      return;
    }
    case "addPrimaryKey": {
      const columns = alter.columnNames.map((name) => findColumnByName(state, entity, name));
      const found = columns.filter((column) => column !== undefined);
      if (found.length < columns.length) {
        warnMissingColumns(state, position, alter.tableName, alter.columnNames.filter((_, index) => !columns[index]));
      }
      // Such a table is refused later anyway, and many keys on it would take quadratic time.
      if (entity.columns.length > MAX_COLUMNS_PER_ENTITY) {
        addWarning(state, position, `ALTER TABLE ${alter.tableName}: too many columns - PRIMARY KEY skipped`, alter.tableName);
      } else if (found.length > 0) {
        setPrimaryKey(entity.columns, found);
      }
      return;
    }
    case "renameColumn": {
      const existing = findColumnByName(state, entity, alter.from);
      if (existing) {
        const key = existing.isPrimaryKey && entity.columns.length <= MAX_COLUMNS_PER_ENTITY
          ? getPrimaryKeyColumns(entity.columns).filter((column) => !state.removedColumns.has(column))
          : [];
        upsertColumn(state, entity, redefineColumn(existing, alter.column));
        if (normName(alter.from) !== normName(alter.column.name)) {
          removeColumn(state, entity, alter.from);
          replaceKeyColumn(entity.columns, key, existing, findColumnByName(state, entity, alter.column.name));
        }
      } else {
        upsertColumn(state, entity, alter.column);
      }
      return;
    }
  }
}

function warnMissingColumns(state: ParserState, position: number, tableName: string, names: string[]): void {
  addWarning(state, position, `ALTER TABLE ${tableName}: no column ${names.join(", ")} - skipped`, tableName);
}

function queueOrApplyAlter(state: ParserState, table: StatementTable, alter: AlterDirective, position: number): void {
  if (alter.kind === "renameColumn" || alter.kind === "dropColumn") {
    changeColumnInKeys(state, state.sourceColumns, table, alter);
    state.keySteps.push({ table, alter });
  }
  if (table.entity) applyAlterToCreatedEntity(state, table.entity, alter, position);
  else state.alters.push(alter);
}

function getColumnRef({ name, entity }: StatementTable, columnName: string): string {
  return JSON.stringify([entity?.id ?? null, entity ? null : normName(name), normName(columnName)]);
}

function noteColumnInKey(columns: Map<string, ColumnInKeys>, table: StatementTable, columnName: string): ColumnInKeys {
  const ref = getColumnRef(table, columnName);
  const column = columns.get(ref) ?? { name: columnName, keys: new Set() };
  columns.set(ref, column);
  return column;
}

/** Foreign keys follow a column that gets another name, and go with one that is dropped. */
function changeColumnInKeys(state: ParserState, columns: Map<string, ColumnInKeys>, table: StatementTable, alter: AlterDirective): void {
  if (alter.kind !== "renameColumn" && alter.kind !== "dropColumn") return;
  const ref = getColumnRef(table, alter.kind === "renameColumn" ? alter.from : alter.columnName);
  const column = columns.get(ref);
  if (!column) return;
  columns.delete(ref);
  if (alter.kind === "dropColumn") {
    for (const pending of column.keys) removeForeignKey(state, pending);
  } else {
    column.name = alter.column.name;
    columns.set(getColumnRef(table, column.name), column);
  }
}

function removeForeignKey(state: ParserState, pending: PendingForeignKey): void {
  const { foreignKey, sourceColumn, relation } = pending;
  if (state.droppedForeignKeys.has(foreignKey)) return;
  state.droppedForeignKeys.add(foreignKey);
  sourceColumn.keys.delete(pending);
  const entity = relation && state.entityById.get(relation.sourceEntityId);
  const column = entity && findColumnByName(state, entity, sourceColumn.name);
  if (column && sourceColumn.keys.size === 0) column.isForeignKey = false;
}

/** Keeps a foreign key, and draws it if the table that holds it is in the same text. */
function addForeignKey(state: ParserState, { name: tableName, schema, entity }: StatementTable, columnName: string, end: ForeignKeyTarget): void {
  const { table: target, ...rest } = end;
  const foreignKey: ParsedForeignKey = {
    sourceTable: tableName,
    ...(entity ? { sourceEntityId: entity.id } : {}),
    sourceColumn: columnName,
    targetTable: target.name,
    cardinality: "N:1",
    ...rest,
  };
  state.foreignKeys.push(foreignKey);
  const pending: PendingForeignKey = {
    foreignKey,
    target,
    sourceColumn: noteColumnInKey(state.sourceColumns, { name: tableName, entity }, columnName),
    sourceSchema: schema,
    current: state.current,
  };
  pending.sourceColumn.keys.add(pending);
  state.keySteps.push(pending);
  if (!entity) {
    state.pendingForeignKeys.push(pending);
    return;
  }
  const column = findColumnByName(state, entity, columnName);
  if (!column) {
    state.warnings.push({
      line: end.line,
      message: `FOREIGN KEY ignored: missing source column ${tableName}.${columnName}`,
      snippet: columnName,
    });
    return;
  }
  column.isForeignKey = true;
  // PostgreSQL makes up such a name for a key without one.
  const nameKey = getConstraintRef(entity, end.name ?? `${tableName}_${columnName}_fkey`);
  const sameName = state.foreignKeysByName.get(nameKey);
  if (end.name !== undefined || !sameName || state.droppedForeignKeys.has(sameName.foreignKey)) {
    state.foreignKeysByName.set(nameKey, pending);
  }
  pending.relation = createRelation({
    sourceEntityId: entity.id,
    sourceColumnId: column.id,
    targetEntityId: "",
    targetColumnId: "",
    cardinality: "N:1",
    source: "ddl",
    name: end.name,
    unquotedName: end.unquotedName,
    onDelete: end.onDelete,
    onUpdate: end.onUpdate,
  });
  state.pendingForeignKeys.push(pending);
}

function getConstraintRef(entity: Entity, name: string): string {
  return JSON.stringify([entity.id, normName(name)]);
}

interface TextPart {
  start: number;
  end: number;
}

/** The part of a migration that undoes it, up to the next migration: goose, dbmate, sql-migrate, node-pg-migrate. */
const DOWN_PART = /^[ \t]*--[ \t]*(?:(?<start>\+(?:goose|migrate)[ \t]+Down|migrate:down|Down[ \t]+Migration)|\+(?:goose|migrate)[ \t]+Up|migrate:up|Up[ \t]+Migration)\b/gim;
/** The code of a routine in MySQL and SQL Server, up to the line that ends it. PostgreSQL has it in a string. */
const ROUTINE = /^[ \t]*(?:(?<start>(?:CREATE|ALTER)\b(?:(?!\b(?:TABLE|INDEX|VIEW)\b)[^\n;])*\b(?:PROC(?:EDURE)?|FUNCTION|TRIGGER|EVENT)\b)|(?:GO|DELIMITER\b.*)[ \t]*\r?$)/gim;

function findSeparateParts(input: string): TextPart[] {
  const parts: TextPart[] = [];
  for (const [marker, atEnd] of [[DOWN_PART, input.length], [ROUTINE, null]] as const) {
    let start: number | null = null;
    for (const { index, groups } of input.matchAll(marker)) {
      if (groups?.start !== undefined) start ??= index;
      else if (start !== null) {
        parts.push({ start, end: index });
        start = null;
      }
    }
    if (start !== null && atEnd !== null) parts.push({ start, end: atEnd });
  }
  return parts.sort((a, b) => b.start - a.start);
}

function isInSeparatePart({ tokens, pos, separateParts }: ParserState): boolean {
  const position = tokens[pos]?.position ?? 0;
  while (separateParts.length > 0 && separateParts[separateParts.length - 1].end < position) separateParts.pop();
  return separateParts.length > 0 && separateParts[separateParts.length - 1].start < position;
}

/** Reads `CONSTRAINT name` or `FOREIGN KEY name` after DROP. False, without a step, if this text has no such foreign key. */
function dropForeignKey(state: ParserState, entity: Entity): boolean {
  const start = state.pos;
  if (isInSeparatePart(state)) return false;
  if (expectKeyword(state, "CONSTRAINT") || (expectKeyword(state, "FOREIGN") && expectKeyword(state, "KEY"))) {
    if (matchKeyword(state, "IF") && state.tokens[state.pos + 1]?.value.toUpperCase() === "EXISTS") {
      advance(state);
      advance(state);
    }
    const nameKey = getConstraintRef(entity, readIdentifier(state) ?? "");
    const dropped = state.foreignKeysByName.get(nameKey);
    if (dropped) {
      state.foreignKeysByName.delete(nameKey);
      removeForeignKey(state, dropped);
      return true;
    }
  }
  state.pos = start;
  return false;
}

/** Reads the name after CONSTRAINT, which can be missing. */
function readConstraintName(state: ParserState): WrittenName | undefined {
  if (isBareConstraintTypeKeyword(state) || isRecoveryStatementStart(state)) return undefined;
  const unquotedName = unquotedNameOf(state, state.tokens[state.pos]);
  const name = readIdentifier(state);
  return name ? { name, ...(unquotedName ? { unquotedName } : {}) } : undefined;
}

const CONSTRAINT_TYPE_KEYWORDS = new Set(["FOREIGN", "PRIMARY", "UNIQUE", "CHECK"]);

function isBareConstraintTypeKeyword(state: ParserState): boolean {
  const cur = peek(state);
  if (!cur || cur.type !== "KEYWORD" || !CONSTRAINT_TYPE_KEYWORDS.has(cur.value.toUpperCase())) {
    return false;
  }
  const next = state.tokens[state.pos + 1];
  return !(next && next.type === "KEYWORD" && CONSTRAINT_TYPE_KEYWORDS.has(next.value.toUpperCase()));
}

function consumeOptionalMySqlFkIndexName(state: ParserState): void {
  if (
    !matchSymbol(state, "(") &&
    !matchKeyword(state, "REFERENCES") &&
    !isRecoveryStatementStart(state) &&
    state.tokens[state.pos + 1]?.type === "SYMBOL" &&
    state.tokens[state.pos + 1]?.value === "("
  ) {
    readIdentifier(state);
  }
}

/** Reads from FOREIGN up to the end of the constraint. Null, with a warning, for a key that cannot be drawn. */
function parseTableForeignKey(
  state: ParserState,
  tableName: string,
  startToken: Token,
  constraint: WrittenName | undefined,
  malformedMessage: string,
): { column: string; target: ForeignKeyTarget } | null {
  advance(state); // consume FOREIGN
  const reject = (message: string, columnNames?: string[]): null => {
    addWarning(state, startToken.position, message, constraint?.name ?? "FOREIGN KEY");
    state.unreadKeys.push({ tableName, key: "foreign", ...(columnNames ? { columnNames } : {}) });
    skipToListDelimiter(state);
    return null;
  };
  if (!expectKeyword(state, "KEY")) return reject(malformedMessage);

  consumeOptionalMySqlFkIndexName(state);
  const fkCols = readIdentifierList(state);
  if (!fkCols || !expectKeyword(state, "REFERENCES")) return reject(malformedMessage);

  const refTable = isRecoveryStatementStart(state) ? null : readTableName(state);
  // Without a column list the key refers to the primary key of the other table.
  const hasRefCols = matchSymbol(state, "(");
  const refCols = refTable && hasRefCols ? readIdentifierList(state) : null;

  if (fkCols.length !== 1 || (refCols && refCols.length !== 1)) return reject("Composite FOREIGN KEY ignored", fkCols);
  if (!refTable || (hasRefCols && !refCols)) return reject(malformedMessage, fkCols);

  const actions = readForeignKeyActions(state);
  skipToListDelimiter(state);
  return {
    column: fkCols[0],
    target: {
      table: refTable,
      targetColumn: refCols?.[0],
      ...constraint,
      line: getLineNumber(state.newlineOffsets, startToken.position),
      ...actions,
    },
  };
}

function consumeOptionalIndexMethod(state: ParserState): void {
  if (!matchWord(state, "USING")) return;
  advance(state);
  if (!isRecoveryStatementStart(state)) readIdentifier(state);
}

/** PRIMARY KEY [USING method] (col[(len)] [ASC|DESC], ...). The columns that could be read, in key order. */
function parsePrimaryKeyConstraint(state: ParserState, tableName: string): string[] {
  const pkToken = advance(state)!;
  expectKeyword(state, "KEY");
  // SQL Server
  if (matchWord(state, "CLUSTERED") || matchWord(state, "NONCLUSTERED")) advance(state);
  consumeOptionalIndexMethod(state);
  let pkCols: string[] = [];
  let warnedMalformed = false;
  if (expectSymbol(state, "(")) {
    while (state.pos < state.tokens.length && !matchSymbol(state, ")")) {
      if (matchSymbol(state, ";") || isRecoveryStatementStart(state)) {
        break;
      }
      const startPos = state.pos;
      const colName = readIdentifier(state);
      if (colName) {
        let validColumn = true;
        if (matchSymbol(state, "(")) {
          if (!consumeMySqlPrefixLength(state)) {
            validColumn = false;
            if (!warnedMalformed) {
              warnedMalformed = true;
              addWarning(state, pkToken.position, "Unsupported PRIMARY KEY expression ignored", colName);
            }
            skipToListDelimiter(state);
          }
        }
        if (validColumn) {
          consumeOptionalSortOrder(state);
          if (matchSymbol(state, ",") || matchSymbol(state, ")")) {
            pkCols.push(colName);
          }
        }
      }

      if (expectSymbol(state, ",")) {
        if ((!colName || matchSymbol(state, ")")) && !warnedMalformed) {
          warnedMalformed = true;
          addWarning(state, pkToken.position, "Malformed PRIMARY KEY column list ignored", "PRIMARY KEY");
        }
        continue;
      }

      if (
        peek(state) === null ||
        matchSymbol(state, ")") ||
        matchSymbol(state, ";") ||
        isRecoveryStatementStart(state)
      ) {
        break;
      }

      if (!warnedMalformed) {
        warnedMalformed = true;
        addWarning(
          state,
          peek(state)?.position ?? pkToken.position,
          "Unsupported PRIMARY KEY expression ignored",
          peek(state)?.value ?? "PRIMARY KEY",
        );
      }
      skipToListDelimiter(state);
      if (expectSymbol(state, ",")) continue;
      if (
        peek(state) === null ||
        matchSymbol(state, ")") ||
        matchSymbol(state, ";") ||
        isRecoveryStatementStart(state)
      ) {
        break;
      }
      if (state.pos === startPos) {
        advance(state);
      }
    }
    const closed = expectSymbol(state, ")");
    if (!closed) {
      if (!warnedMalformed) {
        warnedMalformed = true;
        addWarning(state, pkToken.position, "Malformed PRIMARY KEY constraint ignored", "PRIMARY KEY");
      }
      pkCols = [];
    } else if (pkCols.length === 0 && !warnedMalformed) {
      warnedMalformed = true;
      addWarning(state, pkToken.position, "Empty PRIMARY KEY constraint ignored", "PRIMARY KEY");
    }
  } else {
    warnedMalformed = true;
    addWarning(state, pkToken.position, "Malformed PRIMARY KEY constraint ignored", "PRIMARY KEY");
  }
  if (warnedMalformed) state.unreadKeys.push({ tableName, key: "primary" });
  return pkCols;
}

/** UNIQUE [KEY | INDEX] [name] [USING method] (col[(len)] [ASC|DESC]). The column, or null with a warning. */
function parseUniqueConstraint(state: ParserState, tableName: string): string | null {
  const uniqueToken = advance(state)!; // consume UNIQUE
  if (matchKeyword(state, "KEY") || matchKeyword(state, "INDEX")) advance(state);
  consumeOptionalIndexMethod(state);
  if (matchWord(state, "NULLS")) {
    // NULLS [NOT] DISTINCT
    advance(state);
    expectKeyword(state, "NOT");
    if (matchWord(state, "DISTINCT")) advance(state);
  }
  if (!matchSymbol(state, "(") && !matchWord(state, "USING") && !isRecoveryStatementStart(state)) {
    readIdentifier(state);
  }
  consumeOptionalIndexMethod(state);

  const columns = readIndexColumnList(state);
  if (columns?.length === 1) return columns[0];
  if (columns) {
    addWarning(state, uniqueToken.position, "Composite UNIQUE ignored", columns.join(", "));
  } else {
    addWarning(state, uniqueToken.position, "Unsupported UNIQUE constraint ignored", "UNIQUE");
    state.unreadKeys.push({ tableName, key: "unique" });
  }
  return null;
}

/**
 * Whether an index starts here, as MySQL, MariaDB and SQL Server write it into
 * a table: [FULLTEXT | SPATIAL | VECTOR] { KEY | INDEX } [name] (col, ...).
 * PostgreSQL reserves none of these words, so pg_dump writes a column called
 * key or index the same way: `key text NOT NULL`.
 */
function isIndexDefinition(state: ParserState): boolean {
  const first = peek(state);
  if (!first || isQuoted(state, first)) return false;
  const tokenAt = (offset: number): Token | undefined => state.tokens[state.pos + offset];
  const wordAt = (offset: number) => {
    const token = tokenAt(offset);
    return token?.type === "KEYWORD" || token?.type === "IDENTIFIER" ? token.value.toUpperCase() : "";
  };
  const opensListAt = (offset: number) => tokenAt(offset)?.type === "SYMBOL" && tokenAt(offset)!.value === "(";
  const isKeyOrIndex = (word: string) => word === "KEY" || word === "INDEX";

  const word = wordAt(0);
  if (word === "VECTOR") return isKeyOrIndex(wordAt(1));
  if (word === "FULLTEXT" || word === "SPATIAL") {
    if (isKeyOrIndex(wordAt(1))) return true;
  } else if (!isKeyOrIndex(word)) {
    return false;
  }
  if (opensListAt(1)) return true;

  // Now the name of the index, or the type of a column.
  if (opensListAt(2)) return !isTypeParameterList(state, state.pos + 2);
  if (!isKeyOrIndex(word)) return false;
  return (
    // A type does not start with a digit, but a name can: KEY 2fa (col)
    tokenAt(1)?.type === "LITERAL" ||
    wordAt(1) === "USING" ||
    // MariaDB: ADD INDEX IF NOT EXISTS name (col)
    (wordAt(1) === "IF" && wordAt(2) === "NOT") ||
    // MySQL has TYPE as an old word for USING. SQL Server: INDEX name [UNIQUE] [NONCLUSTERED] [HASH] (col)
    /^(?:USING|TYPE|CLUSTERED|NONCLUSTERED|HASH|COLUMNSTORE)$/.test(wordAt(2)) ||
    (wordAt(2) === "UNIQUE" && (opensListAt(3) || /^(?:CLUSTERED|NONCLUSTERED|HASH)$/.test(wordAt(3))))
  );
}

/** Whether `(` opens the parameters of a type, as in varchar(20) or geometry(Point, 4326), and not a list of columns. */
function isTypeParameterList(state: ParserState, open: number): boolean {
  const [typeName, , first, second, third, fourth] = state.tokens.slice(open - 1, open + 5);
  const isSymbol = (token: Token | undefined, value: string) => token?.type === "SYMBOL" && token.value === value;
  // The tokenizer reads an unquoted name such as 2fa as a number and a word.
  const isLiteral = (token: Token | undefined, next: Token | undefined) =>
    token?.type === "LITERAL" && !(next && next.type !== "SYMBOL" && next.position === token.position + token.value.length);

  if (isLiteral(first, second) || (isSymbol(second, ",") && isLiteral(third, fourth))) return true;
  return isSymbol(second, ")") && !isQuoted(state, first!) &&
    /^(?:N?VARCHAR|VARBINARY) MAX$|^GEO(?:METRY|GRAPHY) (?:MULTI)?(?:POINT|LINESTRING|POLYGON)Z?M?$|^NUMBER \*$/i.test(`${typeName.value} ${first!.value}`);
}

/** Words between CREATE and TABLE. */
const TABLE_KIND_WORDS = new Set(["OR", "REPLACE", "GLOBAL", "LOCAL", "TEMPORARY", "TEMP", "UNLOGGED", "FOREIGN", "EXTERNAL", "VIRTUAL"]);

/** Moves past TABLE, with any words in front of it. Null if another object is created. */
function readTableKind(state: ParserState): { isTemporary: boolean } | null {
  let position = state.pos;
  let isTemporary = false;
  while (TABLE_KIND_WORDS.has(state.tokens[position]?.value.toUpperCase() ?? "")) {
    if (/^TEMP/i.test(state.tokens[position].value)) isTemporary = true;
    position++;
  }
  const token = state.tokens[position];
  if (token?.type !== "KEYWORD" || token.value.toUpperCase() !== "TABLE") return null;
  state.pos = position + 1;
  return { isTemporary };
}

function parseCreateTable(state: ParserState, isTemporary: boolean): void {
  // skip optional IF NOT EXISTS
  if (expectKeyword(state, "IF")) {
    expectKeyword(state, "NOT");
    expectKeyword(state, "EXISTS");
  }

  const nameToken = peek(state);
  const table = isRecoveryStatementStart(state) ? null : readTableName(state);
  const unquotedName = unquotedNameOf(state, state.tokens[state.pos - 1]);
  if (isTemporary) {
    skipToNextStatement(state);
    return;
  }
  if (!table) {
    state.errors.push({
      line: getLineNumber(state.newlineOffsets, peek(state)?.position ?? 0),
      message: "Expected table name",
      snippet: "",
    });
    skipToNextStatement(state);
    return;
  }
  const tableName = table.name;

  const skipTable = (reason: string) => {
    addWarning(state, nameToken?.position ?? 0, `CREATE TABLE ${tableName}: ${reason} - skipped`, tableName);
    skipToNextStatement(state);
  };
  // PARTITION OF, LIKE, OF and AS SELECT
  if (!expectSymbol(state, "(")) return skipTable("no list of columns");

  const columns: Column[] = [];
  const tableLevelPKs: string[] = [];
  const tableLevelUniques: string[] = [];
  const tableLevelFKs: Array<{ column: string; target: ForeignKeyTarget }> = [];

  while (state.pos < state.tokens.length && !matchSymbol(state, ")")) {
    if (matchSymbol(state, ";") || isRecoveryStatementStart(state)) {
      const recoveryPos = peek(state)?.position ?? 0;
      if (matchSymbol(state, ";")) {
        advance(state);
      }
      state.warnings.push({
        line: getLineNumber(state.newlineOffsets, recoveryPos),
        message: `CREATE TABLE ${tableName}: statement ended before closing ')' - recovered at next statement`,
        snippet: tableName,
      });
      return;
    }
    if (matchKeyword(state, "PRIMARY")) {
      for (const name of parsePrimaryKeyConstraint(state, tableName)) tableLevelPKs.push(name);
      skipToListDelimiter(state);
      expectSymbol(state, ",");
      continue;
    }

    // CONSTRAINT [name] { FOREIGN KEY | PRIMARY KEY | UNIQUE | CHECK | ... }
    if (matchKeyword(state, "CONSTRAINT")) {
      const constraintToken = advance(state)!;
      const constraint = readConstraintName(state);

      if (matchKeyword(state, "FOREIGN")) {
        const fk = parseTableForeignKey(
          state, tableName, constraintToken, constraint, "Malformed FOREIGN KEY constraint ignored",
        );
        if (fk) tableLevelFKs.push(fk);
        expectSymbol(state, ",");
        continue;
      }

      if (
        matchKeyword(state, "PRIMARY") ||
        matchKeyword(state, "UNIQUE") ||
        matchKeyword(state, "CHECK")
      ) {
        continue;
      }

      noteSkippedForeignKey(state, tableName);
      addWarning(
        state,
        constraintToken.position,
        "Unsupported CONSTRAINT ignored",
        constraint?.name ?? "CONSTRAINT",
      );
      skipToListDelimiter(state);
      expectSymbol(state, ",");
      continue;
    }

    // FOREIGN KEY [index_name] (col) REFERENCES ...
    if (matchKeyword(state, "FOREIGN")) {
      const foreignToken = peek(state)!;
      const fk = parseTableForeignKey(
        state, tableName, foreignToken, undefined, "Malformed FOREIGN KEY constraint ignored",
      );
      if (fk) tableLevelFKs.push(fk);
      expectSymbol(state, ",");
      continue;
    }

    if (matchKeyword(state, "UNIQUE")) {
      const uniqueColumn = parseUniqueConstraint(state, tableName);
      if (uniqueColumn) tableLevelUniques.push(uniqueColumn);
      skipToListDelimiter(state);
      expectSymbol(state, ",");
      continue;
    }

    // CHECK/INDEX/KEY - skip
    if (matchKeyword(state, "CHECK") || isIndexDefinition(state)) {
      const kw = advance(state)!;
      state.warnings.push({
        line: getLineNumber(state.newlineOffsets, kw.position),
        message: `${kw.value.toUpperCase()} constraint ignored`,
        snippet: kw.value,
      });
      skipToListDelimiter(state);
      expectSymbol(state, ",");
      continue;
    }

    const copied = readLikeClause(state);
    if (copied === "unknown") return skipTable("could not copy the columns for LIKE");
    if (copied) {
      columns.push(...copied);
      expectSymbol(state, ",");
      continue;
    }

    const parsed = parseColumnDefinition(state, tableName);
    if (!parsed) {
      if (matchSymbol(state, "(")) {
        skipBalancedParens(state);
      } else {
        advance(state);
      }
      continue;
    }
    const { column: col, inlineRef } = parsed;
    columns.push(col);

    if (inlineRef) tableLevelFKs.push({ column: col.name, target: inlineRef });

    expectSymbol(state, ",");
  }

  expectSymbol(state, ")");

  // Table options after ')' (e.g. MySQL ENGINE=..., DEFAULT CHARSET=...,
  // PARTITION BY (...), COMMENT [=] 'text'; PostgreSQL INHERITS (...), WITH (...))
  let tableComment: string | undefined;
  while (state.pos < state.tokens.length && !matchSymbol(state, ";")) {
    if (isStatementStart(state) || isNonTableOptionStatementStart(state)) break;
    if (matchKeyword(state, "COMMENT")) {
      advance(state);
      expectSymbol(state, "=");
      const parsedComment = readSqlStringLiteral(state, true);
      if (parsedComment !== null) {
        tableComment = parsedComment;
      }
      continue;
    }
    if (matchSymbol(state, "(")) {
      skipBalancedParens(state);
      continue;
    }
    advance(state);
  }

  expectSymbol(state, ";");

  // Index columns by normalized name (first-wins) once for O(1) table-level PK/UNIQUE/FK resolution
  const localColByNormName = new Map<string, Column>();
  let duplicateColMap: Map<string, Column[]> | undefined;
  for (let i = 0; i < columns.length; i++) {
    const col = columns[i];
    state.columnIndex.set(col, i);
    const colKey = normName(col.name);
    if (!localColByNormName.has(colKey)) {
      localColByNormName.set(colKey, col);
    } else {
      if (!duplicateColMap) duplicateColMap = new Map<string, Column[]>();
      let dups = duplicateColMap.get(colKey);
      if (!dups) {
        dups = [];
        duplicateColMap.set(colKey, dups);
      }
      dups.push(col);
    }
  }

  // apply table-level PKs, after any that columns declare themselves
  const pkColumns = tableLevelPKs
    .map((name) => localColByNormName.get(normName(name)))
    .filter((column) => column !== undefined);
  if (pkColumns.length > 0) {
    setPrimaryKey(columns, [...new Set([...columns.filter((column) => column.isPrimaryKey), ...pkColumns])]);
  }

  for (const uniqueName of tableLevelUniques) {
    const col = localColByNormName.get(normName(uniqueName));
    if (col) {
      col.isUnique = true;
    }
  }

  const entity = createEntity({ name: tableName, unquotedName, comment: tableComment, columns });
  registerEntity(state, entity, table, localColByNormName, duplicateColMap);

  for (const { column, target } of tableLevelFKs) {
    addForeignKey(state, { ...table, entity }, column, target);
  }
}

const MAX_COPIED_COLUMNS = 40_000;

/** What can stand after a column called `like`, which SQLite allows. */
const TYPE_NAME = /^(?:(?:TINY|SMALL|MEDIUM|BIG)?INT|INT[248]|INTEGER|LONG|TEXT|STRING|N?(?:VAR)?CHAR|VARCHAR2|[BC]LOB|REAL|FLOAT|DOUBLE|NUMERIC|DECIMAL|NUMBER|BIT|BOOL(?:EAN)?|DATE(?:TIME)?|TIME(?:STAMP)?|JSONB?|UUID|ANY)$/i;

/**
 * Reads `LIKE table [INCLUDING …]` in a list of columns, and copies the columns
 * of the table if it is in this text. Null, without a step, for anything else.
 */
function readLikeClause(state: ParserState): Column[] | "unknown" | null {
  if (!matchWord(state, "LIKE") || isQuoted(state, peek(state)!)) return null;
  const start = state.pos;
  advance(state);
  const table = readTableName(state);
  const found = table ? findEntity(state, table) : undefined;
  const source = typeof found === "object" ? found : undefined;
  const isEnd = matchSymbol(state, ",") || matchSymbol(state, ")");
  if (!table || !(isEnd ? !TYPE_NAME.test(table.name) : matchWord(state, "INCLUDING") || matchWord(state, "EXCLUDING"))) {
    state.pos = start;
    return null;
  }
  const optionsStart = state.pos;
  skipToListDelimiter(state);
  if (!source || state.copiedColumnCount + source.columns.length > MAX_COPIED_COLUMNS) return "unknown";
  state.copiedColumnCount += source.columns.length;
  const options = state.tokens.slice(optionsStart, state.pos).map(({ value }) => value.toUpperCase());
  // The last one that names an option counts, as in INCLUDING ALL EXCLUDING INDEXES.
  const includes = (option: string) => (
    options[Math.max(options.lastIndexOf(option), options.lastIndexOf("ALL")) - 1] === "INCLUDING"
  );
  const hasKeys = includes("INDEXES"), hasDefaults = includes("DEFAULTS"), hasComments = includes("COMMENTS");
  return source.columns.filter((column) => !state.removedColumns.has(column)).map((column) => ({
    ...createColumn({
      name: column.name,
      unquotedName: column.unquotedName,
      type: column.type,
      nullable: column.nullable,
      isPrimaryKey: hasKeys && column.isPrimaryKey,
      isUnique: hasKeys && column.isUnique,
      isAutoIncrement: (hasDefaults || includes("IDENTITY")) && column.isAutoIncrement,
      defaultValue: hasDefaults ? column.defaultValue : undefined,
      comment: hasComments ? column.comment : undefined,
    }),
    ...(hasKeys && column.primaryKeyPosition ? { primaryKeyPosition: column.primaryKeyPosition } : {}),
  }));
}

function parseCreateIndex(state: ParserState): void {
  const indexPosition = peek(state)?.position ?? 0;
  let isUnique = false;
  if (matchKeyword(state, "UNIQUE")) {
    advance(state);
    isUnique = true;
  }

  if (!expectKeyword(state, "INDEX")) {
    skipToNextStatement(state);
    return;
  }

  if (matchWord(state, "CONCURRENTLY")) advance(state);
  if (matchKeyword(state, "IF")) {
    advance(state);
    expectKeyword(state, "NOT");
    expectKeyword(state, "EXISTS");
  }

  if (!matchKeyword(state, "ON")) {
    readIdentifier(state);
  }

  // MySQL can name the index method before the table, PostgreSQL after it.
  consumeOptionalIndexMethod(state);
  if (!expectKeyword(state, "ON")) {
    skipToNextStatement(state);
    return;
  }

  consumeOptionalOnly(state);
  const table = readTableName(state);
  const tableName = table?.name;
  consumeOptionalIndexMethod(state);
  const columnNames = table ? readIndexColumnList(state) : null;
  consumeIndexOptions(state);
  const hasUnsupportedSuffix =
    peek(state) !== null && !matchSymbol(state, ";") && !isStatementStart(state);
  skipToNextStatement(state);

  if (!isUnique) return;
  if (!table || !tableName || !columnNames || hasUnsupportedSuffix) {
    addWarning(state, indexPosition, "Unsupported UNIQUE INDEX ignored", tableName ?? "UNIQUE INDEX");
    if (tableName) state.unreadKeys.push({ tableName, key: "unique" });
    return;
  }
  if (columnNames.length !== 1) {
    addWarning(state, indexPosition, "Composite UNIQUE INDEX ignored", columnNames.join(", "));
    return;
  }

  const statementTable = findStatementTable(state, table, indexPosition, "CREATE UNIQUE INDEX");
  if (!statementTable) return;
  queueOrApplyAlter(
    state,
    statementTable,
    { kind: "alterColumn", tableName, columnName: columnNames[0], changes: { isUnique: true } },
    indexPosition,
  );
}

/** Null, with a warning, when it is not clear which table is meant. */
function findNamedTable(state: ParserState, table: TableName, position: number, statement: string): StatementTable | null {
  const entity = findEntity(state, table);
  if (typeof entity !== "string") return { ...table, entity };
  const message = entity === "ambiguous"
    ? `${statement} ${table.name}: tables in several schemas have this name - skipped`
    : `${statement} ${table.schema}.${table.name}: the table of this name is in another schema - skipped`;
  addWarning(state, position, message, table.name);
  return null;
}

/** The table that a COMMENT statement is about, if the DDL creates it. */
function findCommentedTable(state: ParserState, table: TableName, position: number, statement: string): Entity | null {
  const found = findNamedTable(state, table, position, statement);
  if (found && !found.entity) addWarning(state, position, `${statement} ${table.name}: this DDL does not create the table - skipped`, table.name);
  return found?.entity ?? null;
}

/** Like findNamedTable, for statements that can hold keys. */
function findStatementTable(state: ParserState, table: TableName, position: number, statement: string): StatementTable | null {
  const found = findNamedTable(state, table, position, statement);
  if (found) return found;
  for (const key of ["primary", "unique", "foreign"] as const) state.unreadKeys.push({ tableName: table.name, key });
  return null;
}

/** Parts of an index that say nothing about which rows are unique. A WHERE clause does, so it stays. */
function consumeIndexOptions(state: ParserState): void {
  for (;;) {
    if (matchWord(state, "USING")) {
      consumeOptionalIndexMethod(state);
    } else if (matchWord(state, "INCLUDE") || matchWord(state, "WITH")) {
      advance(state);
      skipBalancedParens(state);
    } else if (matchWord(state, "TABLESPACE")) {
      advance(state);
      readIdentifier(state);
    } else if (matchWord(state, "COMMENT") && state.tokens[state.pos + 1]?.type === "LITERAL") {
      advance(state);
      advance(state);
    } else if (matchWord(state, "NULLS")) {
      advance(state);
      expectKeyword(state, "NOT");
      if (matchWord(state, "DISTINCT")) advance(state);
    } else {
      return;
    }
  }
}

const ALTER_ACTION_WORDS = new Set([
  "ADD", "DROP", "ALTER", "MODIFY", "CHANGE", "RENAME", "SET", "RESET", "OWNER", "ENABLE", "DISABLE",
]);

/** PostgreSQL: ALTER TABLE ONLY users. A table can also be called "only", and then an action follows. */
function consumeOptionalOnly(state: ParserState): void {
  const token = peek(state);
  if (!token || token.type !== "IDENTIFIER" || token.value.toUpperCase() !== "ONLY") return;
  if (/["'`[]/.test(state.input[token.position] ?? "")) return;
  const next = state.tokens[state.pos + 1];
  if (!next || next.type === "SYMBOL" || next.type === "LITERAL") return;
  if (next.type === "KEYWORD" && ALTER_ACTION_WORDS.has(next.value.toUpperCase())) return;
  advance(state);
}

function parseAlterTable(state: ParserState): void {
  if (matchKeyword(state, "IF") && state.tokens[state.pos + 1]?.value.toUpperCase() === "EXISTS") {
    advance(state);
    advance(state);
  }
  consumeOptionalOnly(state);
  const position = peek(state)?.position ?? 0;
  const name = isRecoveryStatementStart(state) ? null : readTableName(state);
  const table = name && findStatementTable(state, name, position, "ALTER TABLE");
  if (!table) {
    skipToNextStatement(state);
    return;
  }
  expectSymbol(state, "*"); // PostgreSQL: descendant tables too

  let start: number;
  do {
    start = state.pos;
    parseAlterAction(state, table, position);
    skipToListDelimiter(state);
  } while (!hasBatchEnd(state, start) && expectSymbol(state, ","));
  skipToNextStatement(state);
}

function isQuoted(state: ParserState, token: Token): boolean {
  return state.input[token.position] !== token.value[0];
}

const BEFORE_TABLE_NAME = /^(?:INTO|ON|FROM|JOIN|REFERENCES|TABLES?|UPDATE|COPY|TRUNCATE)$/i;

/** Notes the tables that a skipped part names, from token `start` on. A table that it drops is none of them. */
function noteNamedTables(state: ParserState, start: number): void {
  const isWord = (token: Token | undefined) => token?.type === "IDENTIFIER" || token?.type === "KEYWORD";
  for (let index = start; index < state.pos; index++) {
    const { value } = state.tokens[index];
    if (!isWord(state.tokens[index]) || !BEFORE_TABLE_NAME.test(value) || !isWord(state.tokens[index + 1])) continue;
    if (/^TABLE$/i.test(value) && /^DROP$/i.test(state.tokens[index - 1]?.value ?? "")) continue;
    let last = index + 1;
    while (state.tokens[last + 1]?.value === "." && isWord(state.tokens[last + 2])) last += 2;
    if (last < state.pos) state.namedTables.add(state.tokens[last].value);
  }
}

/** What stands before a name in a list of ALTER TABLE actions. */
const BEFORE_NAME = /^(?:,|ADD|COLUMN|ALTER|MODIFY|CHANGE|DROP|RENAME|TO|EXISTS|CONSTRAINT|AFTER|REFERENCES)$/i;

/**
 * Whether a SQL Server batch ended since token `start`: a line with GO, or one
 * that starts with EXEC. Such scripts often have no semicolons, and a comma
 * after that belongs to another statement.
 */
function hasBatchEnd(state: ParserState, start: number): boolean {
  let depth = 0;
  for (let index = start; index < state.pos; index++) {
    const token = state.tokens[index];
    if (token.type === "SYMBOL" && token.value === "(") depth++;
    if (token.type === "SYMBOL" && token.value === ")") depth--;
    if (depth > 0 || token.type !== "IDENTIFIER" || !/^(?:GO|EXEC|EXECUTE)$/i.test(token.value) || isQuoted(state, token)) continue;
    const previous = state.tokens[index - 1];
    if (previous && BEFORE_NAME.test(previous.value) && !isQuoted(state, previous)) continue;
    if (!/(?:^|[\r\n])[ \t]*$/.test(state.input.slice(Math.max(0, token.position - 200), token.position))) continue;
    const afterWord = token.position + token.value.length;
    if (token.value.length > 2 || /^[ \t]*\d*[ \t]*(?:\r|\n|--|$)/.test(state.input.slice(afterWord, afterWord + 200))) return true;
  }
  return false;
}

const DROP_OBJECT_WORDS = new Set(["PRIMARY", "FOREIGN", "CONSTRAINT", "INDEX", "KEY", "CHECK"]);

/** `DROP key` and `DROP index` without a name after them drop a column in PostgreSQL. MySQL always names the index. */
function isDropOfColumnCalledKey(state: ParserState): boolean {
  if (!matchKeyword(state, "KEY") && !matchKeyword(state, "INDEX")) return false;
  const next = state.tokens[state.pos + 1];
  return !next || next.type === "SYMBOL" || /^(?:CASCADE|RESTRICT)$/i.test(next.value) ||
    isRecoveryStatementStartAt(state.tokens, state.pos + 1);
}

/** Actions that change nothing the diagram shows. Dumps are full of them, so they give no warning. */
const SILENT_ALTER_ACTIONS = new Set([
  "OWNER", "CLUSTER", "REPLICA", "ENABLE", "DISABLE", "FORCE", "VALIDATE",
  "ENGINE", "AUTO_INCREMENT", "ROW_FORMAT", "ALGORITHM", "LOCK",
]);

function parseAlterAction(state: ParserState, table: StatementTable, tablePosition: number): void {
  const tableName = table.name;
  const actionToken = peek(state);
  const position = actionToken?.position ?? tablePosition;
  const warnSkipped = (what: string, snippet = tableName) =>
    addWarning(state, position, `ALTER TABLE ${tableName}: ${what} skipped`, snippet);

  // SQL Server scripts every key as ALTER TABLE t WITH CHECK ADD CONSTRAINT ...
  if (matchWord(state, "WITH") && /^(?:NO)?CHECK$/i.test(state.tokens[state.pos + 1]?.value ?? "")) {
    advance(state);
    advance(state);
  }

  if (expectKeyword(state, "ADD")) {
    parseAlterAdd(state, table, tablePosition);
    return;
  }

  if (expectKeyword(state, "DROP")) {
    const target = peek(state);
    if (target?.type === "KEYWORD" && DROP_OBJECT_WORDS.has(target.value.toUpperCase()) && !isDropOfColumnCalledKey(state)) {
      if (table.entity && dropForeignKey(state, table.entity)) return;
      warnSkipped(`unsupported DROP ${target.value.toUpperCase()}`, target.value);
      return;
    }
    expectKeyword(state, "COLUMN");
    if (matchKeyword(state, "IF") && state.tokens[state.pos + 1]?.value.toUpperCase() === "EXISTS") {
      advance(state);
      advance(state);
    }
    const columnName = isRecoveryStatementStart(state) ? null : readIdentifier(state);
    if (columnName) queueOrApplyAlter(state, table, { kind: "dropColumn", tableName, columnName }, position);
    return;
  }

  if (expectKeyword(state, "MODIFY")) {
    expectKeyword(state, "COLUMN");
    const parsed = parseColumnDefinition(state, tableName);
    if (!parsed) return;
    queueOrApplyAlter(state, table, { kind: "modifyColumn", tableName, column: parsed.column }, position);
    if (parsed.inlineRef) addForeignKey(state, table, parsed.column.name, parsed.inlineRef);
    return;
  }

  if (expectKeyword(state, "CHANGE")) {
    expectKeyword(state, "COLUMN");
    const from = isRecoveryStatementStart(state) ? null : readIdentifier(state);
    const parsed = parseColumnDefinition(state, tableName);
    if (!from || !parsed) return;
    queueOrApplyAlter(state, table, { kind: "renameColumn", tableName, from, column: parsed.column }, position);
    if (parsed.inlineRef) addForeignKey(state, table, parsed.column.name, parsed.inlineRef);
    return;
  }

  const next = state.tokens[state.pos + 1];
  const isNextStatement =
    matchKeyword(state, "ALTER") && next?.type === "KEYWORD" && next.value.toUpperCase() === "TABLE";
  if (!isNextStatement && expectKeyword(state, "ALTER")) {
    expectKeyword(state, "COLUMN");
    const columnName = isRecoveryStatementStart(state) ? null : readIdentifier(state);
    const changes = columnName ? readColumnChanges(state) : null;
    if (columnName && changes) {
      queueOrApplyAlter(state, table, { kind: "alterColumn", tableName, columnName, changes }, position);
      return;
    }
    addWarning(state, position, `ALTER TABLE ${tableName}: this ALTER form is not supported yet - skipped`, tableName);
    return;
  }
  if (expectKeyword(state, "RENAME")) {
    addWarning(state, position, `ALTER TABLE ${tableName}: this ALTER form is not supported yet - skipped`, tableName);
    return;
  }

  if (actionToken && actionToken.type !== "SYMBOL" && SILENT_ALTER_ACTIONS.has(actionToken.value.toUpperCase())) return;
  noteSkippedForeignKey(state, tableName);
  warnSkipped("unsupported operation");
}

/** The import has the foreign key in a part that gets skipped, so the merge must not take it for gone. */
function noteSkippedForeignKey(state: ParserState, tableName: string): void {
  const start = state.pos;
  skipToListDelimiter(state);
  const skipped = state.tokens.slice(start, state.pos);
  noteNamedTables(state, start);
  state.pos = start;
  if (skipped.some(({ type, value }) => type === "KEYWORD" && /^(?:FOREIGN|REFERENCES)$/i.test(value))) {
    state.unreadKeys.push({ tableName, key: "foreign" });
  }
}

/** The part of ALTER COLUMN after the name. Null for a form that is not read. */
function readColumnChanges(state: ParserState): ColumnChanges | null {
  const start = state.pos;
  if (expectKeyword(state, "SET")) {
    if (expectKeyword(state, "DEFAULT")) return { defaultValue: readDefaultExpression(state) };
    if (expectKeyword(state, "NOT") && expectKeyword(state, "NULL")) return { nullable: false };
  } else if (expectKeyword(state, "DROP")) {
    if (expectKeyword(state, "DEFAULT")) return { defaultValue: undefined };
    if (expectKeyword(state, "NOT") && expectKeyword(state, "NULL")) return { nullable: true };
  } else if (expectKeyword(state, "ADD") && matchWord(state, "GENERATED")) {
    // GENERATED { ALWAYS | BY DEFAULT } AS IDENTITY, which is how pg_dump writes identity columns
    for (const word of ["GENERATED", "ALWAYS", "BY", "DEFAULT", "AS"]) {
      if (matchWord(state, word)) advance(state);
    }
    if (matchWord(state, "IDENTITY")) return { isAutoIncrement: true, nullable: false };
  }
  state.pos = start;
  return null;
}

function parseAlterAdd(state: ParserState, table: StatementTable, tablePosition: number, isInList = false): void {
  const tableName = table.name;
  const startToken = peek(state);
  const position = startToken?.position ?? tablePosition;
  const hasConstraint = expectKeyword(state, "CONSTRAINT");
  const constraint = hasConstraint ? readConstraintName(state) : undefined;

  if (matchKeyword(state, "FOREIGN")) {
    const foreignKey = parseTableForeignKey(
      state, tableName, peek(state)!, constraint, `ALTER TABLE ${tableName}: malformed FOREIGN KEY ignored`,
    );
    if (foreignKey) addForeignKey(state, table, foreignKey.column, foreignKey.target);
    return;
  }
  if (matchKeyword(state, "PRIMARY")) {
    const columnNames = parsePrimaryKeyConstraint(state, tableName);
    if (columnNames.length > 0) queueOrApplyAlter(state, table, { kind: "addPrimaryKey", tableName, columnNames }, position);
    return;
  }
  if (matchKeyword(state, "UNIQUE")) {
    const columnName = parseUniqueConstraint(state, tableName);
    if (columnName) {
      queueOrApplyAlter(state, table, { kind: "alterColumn", tableName, columnName, changes: { isUnique: true } }, position);
    }
    return;
  }
  if (hasConstraint) {
    noteSkippedForeignKey(state, tableName);
    addWarning(state, position, `ALTER TABLE ${tableName}: unsupported ADD CONSTRAINT skipped`, constraint?.name ?? "CONSTRAINT");
    return;
  }

  const hasColumnKeyword = expectKeyword(state, "COLUMN");
  if (!hasColumnKeyword && startToken && isNonColumnAdd(state)) {
    advance(state);
    addWarning(state, position, `ALTER TABLE ${tableName}: unsupported ADD ${startToken.value.toUpperCase()} skipped`, startToken.value);
    return;
  }
  if (matchKeyword(state, "IF") && state.tokens[state.pos + 1]?.value.toUpperCase() === "NOT") {
    advance(state);
    advance(state);
    expectKeyword(state, "EXISTS");
  }

  // MySQL and Oracle: ADD (a INT, b INT, PRIMARY KEY (a))
  if (!isInList && expectSymbol(state, "(")) {
    do {
      parseAlterAdd(state, table, tablePosition, true);
      skipToListDelimiter(state);
    } while (expectSymbol(state, ","));
    expectSymbol(state, ")");
    return;
  }

  const parsed = parseColumnDefinition(state, tableName);
  if (!parsed) return;
  queueOrApplyAlter(state, table, { kind: "addColumn", tableName, column: parsed.column }, position);
  if (parsed.inlineRef) addForeignKey(state, table, parsed.column.name, parsed.inlineRef);
}

/** ADD followed by an index, a check or a partition instead of a column. */
function isNonColumnAdd(state: ParserState): boolean {
  if (matchKeyword(state, "CHECK") || isIndexDefinition(state)) return true;
  const next = state.tokens[state.pos + 1];
  return matchWord(state, "PARTITION") && next?.type === "SYMBOL" && next.value === "(";
}

function resolveRelations(state: ParserState): Relation[] {
  const columnByIdByEntity = new Map<string, Map<string, Column>>();
  const getColumnById = (entity: Entity, columnId: string): Column | undefined => {
    let byId = columnByIdByEntity.get(entity.id);
    if (!byId) {
      byId = new Map<string, Column>();
      for (const col of entity.columns) {
        if (!byId.has(col.id)) byId.set(col.id, col);
      }
      columnByIdByEntity.set(entity.id, byId);
    }
    return byId.get(columnId);
  };

  const keyByEntity = new Map<Entity, Column[]>();
  const getKey = (entity: Entity): Column[] => {
    const key = keyByEntity.get(entity) ?? getPrimaryKeyColumns(entity.columns);
    keyByEntity.set(entity, key);
    return key;
  };

  const targetColumns = new Map<string, ColumnInKeys>();
  for (const step of state.keySteps) {
    if ("alter" in step) {
      changeColumnInKeys(state, targetColumns, step.table, step.alter);
      continue;
    }
    const { foreignKey, target } = step;
    const entity = findTargetEntity(state, step);
    if (foreignKey.targetColumn === undefined || entity === "elsewhere") continue;
    step.targetColumn = noteColumnInKey(targetColumns, { name: target.name, entity }, foreignKey.targetColumn);
    step.targetColumn.keys.add(step);
  }

  const resolved: Relation[] = [];
  for (const pending of state.pendingForeignKeys) {
    const { relation, foreignKey, target } = pending;
    if (state.droppedForeignKeys.has(foreignKey)) continue;
    foreignKey.sourceColumn = pending.sourceColumn.name;
    if (pending.targetColumn) foreignKey.targetColumn = pending.targetColumn.name;
    // A table that is not in this text can still be on the canvas. Smart Merge looks there.
    const targetEntity = findTargetEntity(state, pending);
    if (targetEntity === "elsewhere") {
      foreignKey.targetEntityId = null;
      state.warnings.push({
        line: foreignKey.line,
        message: `FOREIGN KEY ignored: ${target.schema}.${target.name} is not in this SQL`,
        snippet: foreignKey.sourceColumn,
      });
      continue;
    }
    if (targetEntity) foreignKey.targetEntityId = targetEntity.id;
    if (!relation) continue;
    const sourceEntity = state.entityById.get(relation.sourceEntityId);
    if (!sourceEntity || !getColumnById(sourceEntity, relation.sourceColumnId)) {
      addWarning(state, 0, "FOREIGN KEY ignored: missing source endpoint", relation.name ?? foreignKey.sourceColumn);
      continue;
    }
    if (!targetEntity) continue;

    let targetColumn: Column | undefined;
    if (foreignKey.targetColumn === undefined) {
      const key = getKey(targetEntity);
      if (key.length !== 1) {
        state.warnings.push({
          line: foreignKey.line,
          message: `FOREIGN KEY ignored: ${foreignKey.targetTable} has no primary key of one column to refer to`,
          snippet: foreignKey.sourceColumn,
        });
        continue;
      }
      targetColumn = key[0];
    } else {
      targetColumn = findColumnByName(state, targetEntity, foreignKey.targetColumn);
    }
    if (!targetColumn) continue;
    resolved.push({ ...relation, targetEntityId: targetEntity.id, targetColumnId: targetColumn.id });
  }
  return resolved;
}

const NO_SCHEMA: CurrentSchema = { names: [], isDatabase: false };
const MAX_SEARCH_PATH = 20;

/**
 * Reads the rest of a statement such as `SET search_path = app, public` or
 * `USE shop` after its first word. Dumps of older PostgreSQL versions and of
 * several MySQL databases name the schema only there.
 */
function readCurrentSchema(state: ParserState, first: Token): void {
  switch (first.value.toUpperCase()) {
    case "USE": {
      if (isRecoveryStatementStart(state)) return;
      if (/^(?:DATABASE|SCHEMA)$/i.test(peek(state)?.value ?? "") && state.tokens[state.pos + 1]?.type === "IDENTIFIER") advance(state);
      const database = readQualifiedName(state);
      if (database) state.current = { names: [normName(database.name)], isDatabase: true };
      return;
    }
    case "RESET":
      if (matchWord(state, "SEARCH_PATH") || matchWord(state, "ALL")) state.current = NO_SCHEMA;
      return;
    case "COMMIT":
    case "END":
    case "ROLLBACK":
      state.current = state.currentAfterCommit ?? state.current;
      state.currentAfterCommit = null;
      return;
    case "SET": {
      const isLocal = matchWord(state, "LOCAL");
      if (isLocal || matchWord(state, "SESSION")) advance(state);
      const names = readSearchPath(state);
      if (!names) return;
      state.currentAfterCommit = isLocal ? state.currentAfterCommit ?? state.current : null;
      state.current = { names, isDatabase: false };
    }
  }
}

/** The schemas in `search_path { = | TO } …` or `SCHEMA '…'`. Null for another setting. */
function readSearchPath(state: ParserState): string[] | null {
  if (matchWord(state, "SCHEMA")) {
    advance(state);
    const schema = readSqlStringLiteral(state, false);
    return schema === null ? null : [normName(schema)];
  }
  if (!matchWord(state, "SEARCH_PATH")) return null;
  advance(state);
  if (matchWord(state, "TO")) advance(state);
  else if (!expectSymbol(state, "=")) return null;
  const names: string[] = [];
  do {
    const literal = readSqlStringLiteral(state, false);
    if (literal === null && (matchKeyword(state, "DEFAULT") || isRecoveryStatementStart(state))) break;
    const name = literal ?? readIdentifier(state);
    // "$user" is the schema of the signed-in role, which usually does not exist.
    if (name && name !== "$user") names.push(normName(name));
  } while (names.length < MAX_SEARCH_PATH && expectSymbol(state, ","));
  return names;
}

/** A command of the psql client, such as `\c shop`, ends with its line. */
function skipPsqlCommand(state: ParserState, first: Token): boolean {
  if (first.position === 0 || state.input[first.position - 1] !== "\\") return false;
  const lineEnd = state.input.indexOf("\n", first.position);
  while (state.pos < state.tokens.length && (lineEnd < 0 || state.tokens[state.pos].position < lineEnd)) state.pos++;
  return true;
}

/** White space and SQL comments. The limits keep the time linear in the length of the text. */
const SQL_COMMENT = String.raw`(?:--[^\n]{0,200}\n|/\*(?:[^*]|\*(?!/)){0,200}\*/)`;
const GAP = String.raw`\s*(?:${SQL_COMMENT}\s*){0,5}`;
/** What stands between the parts that a string is put together from: quotes, `||`, `+`, a comma, a written line break. */
const JOINT = String.raw`(?:['"+|,\s]|\\[nrt]|\b[NE](?=')|${SQL_COMMENT}){0,200}`;

/**
 * The start of a foreign key, with up to four words for its name, and then its columns and REFERENCES. The text can also
 * end after the columns, or at the bracket before them.
 */
const FOREIGN_KEY_IN_CODE = new RegExp(
  String.raw`\bFOREIGN${GAP}KEY(?:(?=\s|--|/\*)${GAP}[\w$"${"`"}[\].%]+){0,4}${GAP}\(` +
  String.raw`(?:[^()]{1,500}\)${JOINT}(?:REFERENCES\b|(?<end>$))|["${"`"}[]?(?:'?$|'\s*(?:\|\||[+,])))`,
  "i",
);

/**
 * Whether the token is a string that adds a foreign key: `DO $$ … $$`, `EXEC('…')`, `SET @sql = '…'`. Tools write that
 * around a key that may exist already. Text that only looks a key up or drops it does not count. The name of the table
 * is not looked up.
 */
function isForeignKeyInCode(tokens: Token[], index: number): boolean {
  const { type, value } = tokens[index];
  // MySQL also has strings in double quotes.
  const match = type === "LITERAL" || type === "IDENTIFIER" ? FOREIGN_KEY_IN_CODE.exec(value) : null;
  if (match?.groups?.end === undefined) return match !== null;
  const next = tokens.slice(index + 1, index + 5).find((token) => token.type === type);
  return /^'?\s*REFERENCES\b/i.test(next?.value ?? "");
}

export function parse(tokens: Token[], input: string): {
  entities: Entity[];
  relations: Relation[];
  alters: AlterDirective[];
  foreignKeys: ParsedForeignKey[];
  unreadKeys: UnreadKey[];
  namedTables: Set<string>;
  errors: ParseError[];
  warnings: ParseWarning[];
} {
  const state: ParserState = {
    tokens,
    input,
    pos: 0,
    entities: [],
    tablesByName: new Map(),
    current: NO_SCHEMA,
    currentAfterCommit: null,
    entityById: new Map(),
    columnByNormName: new Map(),
    columnIndex: new Map(),
    duplicateColumnsByNormName: new Map(),
    removedColumns: new Set(),
    entitiesWithRemovedColumns: new Set(),
    foreignKeysByName: new Map(),
    droppedForeignKeys: new Set(),
    sourceColumns: new Map(),
    keySteps: [],
    separateParts: findSeparateParts(input),
    copiedColumnCount: 0,
    pendingForeignKeys: [],
    alters: [],
    foreignKeys: [],
    unreadKeys: [],
    namedTables: new Set(),
    hasForeignKeyInCode: false,
    errors: [],
    warnings: [],
    newlineOffsets: computeNewlineOffsets(input),
  };

  for (const [index, token] of state.tokens.entries()) {
    if (token.unterminated) {
      state.errors.push({
        line: getLineNumber(state.newlineOffsets, token.position),
        message: token.type === "LITERAL" ? "Unterminated string literal" : "Unterminated quoted identifier",
        snippet: token.value,
      });
    }
    if (isForeignKeyInCode(state.tokens, index)) {
      state.hasForeignKeyInCode = true;
      addWarning(state, token.position, "FOREIGN KEY inside a string or a code block - skipped", "FOREIGN KEY");
    }
  }

  while (state.pos < state.tokens.length) {
    if (matchKeyword(state, "CREATE")) {
      advance(state);
      const tableKind = readTableKind(state);
      if (tableKind) {
        parseCreateTable(state, tableKind.isTemporary);
        continue;
      }
      if (matchKeyword(state, "INDEX") || matchKeyword(state, "UNIQUE")) {
        parseCreateIndex(state);
        continue;
      }
      const start = state.pos;
      skipToNextStatement(state);
      noteNamedTables(state, start);
      continue;
    }

    if (matchKeyword(state, "ALTER")) {
      advance(state);
      while (/^(?:ONLINE|IGNORE|FOREIGN)$/i.test(peek(state)?.value ?? "")) advance(state); // older MySQL, and PostgreSQL
      if (matchKeyword(state, "TABLE")) {
        advance(state);
        parseAlterTable(state);
        continue;
      }
      skipToNextStatement(state);
      continue;
    }

    // COMMENT ON TABLE/COLUMN ... IS 'text' (PostgreSQL/Oracle)
    if (matchKeyword(state, "COMMENT")) {
      advance(state);
      if (expectKeyword(state, "ON")) {
        if (matchKeyword(state, "TABLE")) {
          advance(state);
          const position = peek(state)?.position ?? 0;
          const table = readTableName(state);
          if (table && expectKeyword(state, "IS")) {
            const commentText = readSqlStringLiteral(state, false);
            if (commentText !== null) {
              const entity = findCommentedTable(state, table, position, "COMMENT ON TABLE");
              if (entity) entity.comment = commentText;
            }
          }
        } else if (matchKeyword(state, "COLUMN")) {
          advance(state);
          const position = peek(state)?.position ?? 0;
          const parts: string[] = [];
          const first = readIdentifier(state);
          if (first) parts.push(first);
          while (matchSymbol(state, ".")) {
            advance(state);
            const part = readIdentifier(state);
            if (!part) break;
            parts.push(part);
          }
          const table = parts.length >= 2 ? toTableName(parts.slice(0, -1)) : null;
          if (table) state.namedTables.add(table.name);
          const colName = parts.length >= 1 ? parts[parts.length - 1] : null;
          if (colName && expectKeyword(state, "IS")) {
            const commentText = readSqlStringLiteral(state, false);
            if (commentText !== null && table) {
              const entity = findCommentedTable(state, table, position, "COMMENT ON COLUMN");
              const column = entity && findColumnByName(state, entity, colName);
              if (column) column.comment = commentText;
            }
          }
        }
      }
      skipToNextStatement(state);
      continue;
    }

    // unknown statement - warn and skip
    const t = advance(state)!;
    if (skipPsqlCommand(state, t)) continue;
    readCurrentSchema(state, t);
    if (t.type === "KEYWORD" && !["SET", "NO", "ACTION", "CASCADE", "RESTRICT"].includes(t.value.toUpperCase())) {
      state.warnings.push({
        line: getLineNumber(state.newlineOffsets, t.position),
        message: `Unsupported statement starting with '${t.value}' - skipped`,
        snippet: t.value,
      });
    }
    if (t.type !== "SYMBOL" || t.value !== ";") {
      const start = state.pos;
      skipToNextStatement(state);
      noteNamedTables(state, start - 1);
    }
  }
  if (state.hasForeignKeyInCode) {
    for (const { name } of state.entities) state.unreadKeys.push({ tableName: name, key: "foreign" });
  }

  for (const entity of state.entitiesWithRemovedColumns) {
    entity.columns = entity.columns.filter((col) => !state.removedColumns.has(col));
  }

  return {
    entities: state.entities,
    relations: resolveRelations(state),
    alters: state.alters,
    foreignKeys: state.foreignKeys.filter((foreignKey) => !state.droppedForeignKeys.has(foreignKey)),
    unreadKeys: state.unreadKeys,
    namedTables: state.namedTables,
    errors: state.errors,
    warnings: state.warnings,
  };
}
