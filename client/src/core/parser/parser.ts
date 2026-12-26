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
} from "../model/types";
import { createColumn, createEntity, createRelation } from "../model/factory";
import { applyColumnChanges, getPrimaryKeyColumns, redefineColumn, setPrimaryKey } from "../model/keys";
import {
  isRecoveryStatementStartAt,
  readColumnType,
  readDefaultExpressionTokens,
} from "./tokenReaders";

/** A relation whose target is looked up once every table has been read. */
interface PendingRelation {
  relation: Relation;
  foreignKey: ParsedForeignKey;
}

interface ParserState {
  tokens: Token[];
  input: string;
  pos: number;
  entities: Entity[];
  entityByNormName: Map<string, Entity>;
  entityById: Map<string, Entity>;
  columnByNormName: Map<string, Map<string, Column>>;
  columnIndex: Map<Column, number>;
  duplicateColumnsByNormName: Map<string, Map<string, Column[]>>;
  removedColumns: Set<Column>;
  entitiesWithRemovedColumns: Set<Entity>;
  pendingRelations: PendingRelation[];
  alters: AlterDirective[];
  foreignKeys: ParsedForeignKey[];
  unreadKeys: UnreadKey[];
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

function readQualifiedIdentifier(state: ParserState): string | null {
  const first = readIdentifier(state);
  if (!first) return null;
  let name = first;
  while (matchSymbol(state, ".")) {
    advance(state);
    const part = readIdentifier(state);
    if (!part) break;
    name = part;
  }
  return name;
}

/** The token's text if it is a name with capitals that is not in quotes. See WrittenName. */
function unquotedNameOf(state: ParserState, token: Token | undefined): string | undefined {
  if (!token || !/[A-Z]/.test(token.value)) return undefined;
  return /["'`[]/.test(state.input[token.position] ?? "") ? undefined : token.value;
}

function readSqlStringLiteral(state: ParserState, allowBackslashEscapes: boolean): string | null {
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

function findEntityByName(state: ParserState, tableName: string): Entity | undefined {
  return state.entityByNormName.get(normName(tableName));
}

function findColumnByName(state: ParserState, entity: Entity, columnName: string): Column | undefined {
  return state.columnByNormName.get(entity.id)?.get(normName(columnName));
}

function registerEntity(
  state: ParserState,
  entity: Entity,
  colMap: Map<string, Column>,
  duplicateColMap?: Map<string, Column[]>,
): void {
  state.entities.push(entity);
  state.entityById.set(entity.id, entity);
  const key = normName(entity.name);
  if (!state.entityByNormName.has(key)) {
    state.entityByNormName.set(key, entity);
  }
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
type ForeignKeyTarget = Pick<ParsedForeignKey, "targetTable" | "targetColumn" | "name" | "line" | "onDelete" | "onUpdate">;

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
    if (matchKeyword(state, "REFERENCES")) {
      const referenceToken = advance(state)!;
      const refTable = isRecoveryStatementStart(state)
        ? null
        : readQualifiedIdentifier(state);
      if (!refTable) {
        addWarning(state, referenceToken.position, "Malformed REFERENCES constraint ignored", "REFERENCES");
        state.unreadKeys.push({ tableName, key: "foreign" });
        continue;
      }
      const target: ForeignKeyTarget = {
        targetTable: refTable,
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
      if (inlineRef) inlineRef = { ...inlineRef, ...actions };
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

  return {
    column: createColumn({
      name: colName,
      unquotedName,
      type: colType,
      nullable,
      isPrimaryKey: isPK,
      isForeignKey,
      isUnique,
      isAutoIncrement,
      defaultValue,
      comment,
    }),
    inlineRef,
  };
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

/** Applies an ALTER to a table of the same text. False when the table is not in it. */
function applyAlterToCreatedEntity(state: ParserState, alter: AlterDirective, position: number): boolean {
  const entity = findEntityByName(state, alter.tableName);
  if (!entity) return false;

  switch (alter.kind) {
    case "addColumn":
    case "modifyColumn":
      upsertColumn(state, entity, alter.column);
      return true;
    case "dropColumn":
      removeColumn(state, entity, alter.columnName);
      return true;
    case "alterColumn": {
      const column = findColumnByName(state, entity, alter.columnName);
      if (column) Object.assign(column, applyColumnChanges(column, alter.changes));
      else warnMissingColumns(state, position, alter.tableName, [alter.columnName]);
      return true;
    }
    case "addPrimaryKey": {
      const columns = alter.columnNames.map((name) => findColumnByName(state, entity, name));
      const found = columns.filter((column) => column !== undefined);
      if (found.length < columns.length) {
        warnMissingColumns(state, position, alter.tableName, alter.columnNames.filter((_, index) => !columns[index]));
      }
      if (found.length > 0) setPrimaryKey(entity.columns, found);
      return true;
    }
    case "renameColumn": {
      const existing = findColumnByName(state, entity, alter.from);
      if (existing) {
        upsertColumn(state, entity, redefineColumn(existing, alter.column));
        if (normName(alter.from) !== normName(alter.column.name)) {
          removeColumn(state, entity, alter.from);
        }
      } else {
        upsertColumn(state, entity, alter.column);
      }
      return true;
    }
  }
}

function warnMissingColumns(state: ParserState, position: number, tableName: string, names: string[]): void {
  addWarning(state, position, `ALTER TABLE ${tableName}: no column ${names.join(", ")} - skipped`, tableName);
}

function queueOrApplyAlter(state: ParserState, alter: AlterDirective, position: number): void {
  if (!applyAlterToCreatedEntity(state, alter, position)) {
    state.alters.push(alter);
  }
}

/** Keeps a foreign key, and draws it if the table that holds it is in the same text. */
function addForeignKey(state: ParserState, tableName: string, columnName: string, target: ForeignKeyTarget): void {
  const foreignKey: ParsedForeignKey = {
    sourceTable: tableName,
    sourceColumn: columnName,
    cardinality: "N:1",
    ...target,
  };
  state.foreignKeys.push(foreignKey);
  const entity = findEntityByName(state, tableName);
  if (!entity) return;
  const column = findColumnByName(state, entity, columnName);
  if (!column) {
    state.warnings.push({
      line: target.line,
      message: `FOREIGN KEY ignored: missing source column ${tableName}.${columnName}`,
      snippet: columnName,
    });
    return;
  }
  column.isForeignKey = true;
  state.pendingRelations.push({
    foreignKey,
    relation: createRelation({
      sourceEntityId: entity.id,
      sourceColumnId: column.id,
      targetEntityId: "",
      targetColumnId: "",
      cardinality: "N:1",
      source: "ddl",
      name: target.name,
      onDelete: target.onDelete,
      onUpdate: target.onUpdate,
    }),
  });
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
  constraintName: string | undefined,
  malformedMessage: string,
): { column: string; target: ForeignKeyTarget } | null {
  advance(state); // consume FOREIGN
  const reject = (message: string): null => {
    addWarning(state, startToken.position, message, constraintName ?? "FOREIGN KEY");
    state.unreadKeys.push({ tableName, key: "foreign" });
    skipToListDelimiter(state);
    return null;
  };
  if (!expectKeyword(state, "KEY")) return reject(malformedMessage);

  consumeOptionalMySqlFkIndexName(state);
  const fkCols = readIdentifierList(state);
  if (!fkCols || !expectKeyword(state, "REFERENCES")) return reject(malformedMessage);

  const refTable = isRecoveryStatementStart(state) ? null : readQualifiedIdentifier(state);
  // Without a column list the key refers to the primary key of the other table.
  const hasRefCols = matchSymbol(state, "(");
  const refCols = refTable && hasRefCols ? readIdentifierList(state) : null;

  if (fkCols.length !== 1 || (refCols && refCols.length !== 1)) return reject("Composite FOREIGN KEY ignored");
  if (!refTable || (hasRefCols && !refCols)) return reject(malformedMessage);

  const actions = readForeignKeyActions(state);
  skipToListDelimiter(state);
  return {
    column: fkCols[0],
    target: {
      targetTable: refTable,
      targetColumn: refCols?.[0],
      name: constraintName,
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

function parseCreateTable(state: ParserState): void {
  // skip optional IF NOT EXISTS
  if (matchKeyword(state, "IF")) {
    advance(state);
    expectKeyword(state, "NOT");
    expectKeyword(state, "EXISTS");
  }

  const tableName = isRecoveryStatementStart(state) ? null : readQualifiedIdentifier(state);
  const unquotedName = unquotedNameOf(state, state.tokens[state.pos - 1]);
  if (!tableName) {
    state.errors.push({
      line: getLineNumber(state.newlineOffsets, peek(state)?.position ?? 0),
      message: "Expected table name",
      snippet: "",
    });
    skipToNextStatement(state);
    return;
  }

  if (!expectSymbol(state, "(")) {
    skipToNextStatement(state);
    return;
  }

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
      tableLevelPKs.push(...parsePrimaryKeyConstraint(state, tableName));
      skipToListDelimiter(state);
      expectSymbol(state, ",");
      continue;
    }

    // CONSTRAINT [name] { FOREIGN KEY | PRIMARY KEY | UNIQUE | CHECK | ... }
    if (matchKeyword(state, "CONSTRAINT")) {
      const constraintToken = advance(state)!;
      const constraintName =
        isBareConstraintTypeKeyword(state) || isRecoveryStatementStart(state)
          ? null
          : readIdentifier(state);

      if (matchKeyword(state, "FOREIGN")) {
        const fk = parseTableForeignKey(
          state, tableName, constraintToken, constraintName ?? undefined, "Malformed FOREIGN KEY constraint ignored",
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

      addWarning(
        state,
        constraintToken.position,
        "Unsupported CONSTRAINT ignored",
        constraintName ?? "CONSTRAINT",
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
    if (matchKeyword(state, "CHECK") || matchKeyword(state, "INDEX") || matchKeyword(state, "KEY")) {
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
  registerEntity(state, entity, localColByNormName, duplicateColMap);

  for (const { column, target } of tableLevelFKs) {
    addForeignKey(state, tableName, column, target);
  }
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
  const tableName = readQualifiedIdentifier(state);
  consumeOptionalIndexMethod(state);
  const columnNames = tableName ? readIndexColumnList(state) : null;
  consumeIndexOptions(state);
  const hasUnsupportedSuffix =
    peek(state) !== null && !matchSymbol(state, ";") && !isStatementStart(state);
  skipToNextStatement(state);

  if (!isUnique) return;
  if (!tableName || !columnNames || hasUnsupportedSuffix) {
    addWarning(state, indexPosition, "Unsupported UNIQUE INDEX ignored", tableName ?? "UNIQUE INDEX");
    if (tableName) state.unreadKeys.push({ tableName, key: "unique" });
    return;
  }
  if (columnNames.length !== 1) {
    addWarning(state, indexPosition, "Composite UNIQUE INDEX ignored", columnNames.join(", "));
    return;
  }

  queueOrApplyAlter(
    state,
    { kind: "alterColumn", tableName, columnName: columnNames[0], changes: { isUnique: true } },
    indexPosition,
  );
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
  const tableName = isRecoveryStatementStart(state) ? null : readQualifiedIdentifier(state);
  if (!tableName) {
    skipToNextStatement(state);
    return;
  }
  expectSymbol(state, "*"); // PostgreSQL: descendant tables too

  do {
    parseAlterAction(state, tableName, position);
    skipToListDelimiter(state);
  } while (expectSymbol(state, ","));
  skipToNextStatement(state);
}

/** Actions that change nothing the diagram shows. Dumps are full of them, so they give no warning. */
const SILENT_ALTER_ACTIONS = new Set([
  "OWNER", "CLUSTER", "REPLICA", "ENABLE", "DISABLE", "FORCE", "VALIDATE",
  "ENGINE", "AUTO_INCREMENT", "ROW_FORMAT", "ALGORITHM", "LOCK",
]);

function parseAlterAction(state: ParserState, tableName: string, tablePosition: number): void {
  const actionToken = peek(state);
  const position = actionToken?.position ?? tablePosition;
  const warnSkipped = (what: string, snippet = tableName) =>
    addWarning(state, position, `ALTER TABLE ${tableName}: ${what} skipped`, snippet);

  if (expectKeyword(state, "ADD")) {
    parseAlterAdd(state, tableName, tablePosition);
    return;
  }

  if (expectKeyword(state, "DROP")) {
    const target = peek(state);
    if (target?.type === "KEYWORD" && ["PRIMARY", "FOREIGN", "CONSTRAINT", "INDEX", "KEY", "CHECK"].includes(target.value.toUpperCase())) {
      warnSkipped(`unsupported DROP ${target.value.toUpperCase()}`, target.value);
      return;
    }
    expectKeyword(state, "COLUMN");
    if (matchKeyword(state, "IF") && state.tokens[state.pos + 1]?.value.toUpperCase() === "EXISTS") {
      advance(state);
      advance(state);
    }
    const columnName = isRecoveryStatementStart(state) ? null : readIdentifier(state);
    if (columnName) queueOrApplyAlter(state, { kind: "dropColumn", tableName, columnName }, position);
    return;
  }

  if (expectKeyword(state, "MODIFY")) {
    expectKeyword(state, "COLUMN");
    const parsed = parseColumnDefinition(state, tableName);
    if (!parsed) return;
    queueOrApplyAlter(state, { kind: "modifyColumn", tableName, column: parsed.column }, position);
    if (parsed.inlineRef) addForeignKey(state, tableName, parsed.column.name, parsed.inlineRef);
    return;
  }

  if (expectKeyword(state, "CHANGE")) {
    expectKeyword(state, "COLUMN");
    const from = isRecoveryStatementStart(state) ? null : readIdentifier(state);
    const parsed = parseColumnDefinition(state, tableName);
    if (!from || !parsed) return;
    queueOrApplyAlter(state, { kind: "renameColumn", tableName, from, column: parsed.column }, position);
    if (parsed.inlineRef) addForeignKey(state, tableName, parsed.column.name, parsed.inlineRef);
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
      queueOrApplyAlter(state, { kind: "alterColumn", tableName, columnName, changes }, position);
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
  warnSkipped("unsupported operation");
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

function parseAlterAdd(state: ParserState, tableName: string, tablePosition: number): void {
  const startToken = peek(state);
  const position = startToken?.position ?? tablePosition;
  let constraintName: string | undefined;
  const hasConstraint = expectKeyword(state, "CONSTRAINT");
  if (hasConstraint && !isBareConstraintTypeKeyword(state) && !isRecoveryStatementStart(state)) {
    constraintName = readIdentifier(state) ?? undefined;
  }

  if (matchKeyword(state, "FOREIGN")) {
    const foreignKey = parseTableForeignKey(
      state, tableName, peek(state)!, constraintName, `ALTER TABLE ${tableName}: malformed FOREIGN KEY ignored`,
    );
    if (foreignKey) addForeignKey(state, tableName, foreignKey.column, foreignKey.target);
    return;
  }
  if (matchKeyword(state, "PRIMARY")) {
    const columnNames = parsePrimaryKeyConstraint(state, tableName);
    if (columnNames.length > 0) queueOrApplyAlter(state, { kind: "addPrimaryKey", tableName, columnNames }, position);
    return;
  }
  if (matchKeyword(state, "UNIQUE")) {
    const columnName = parseUniqueConstraint(state, tableName);
    if (columnName) {
      queueOrApplyAlter(state, { kind: "alterColumn", tableName, columnName, changes: { isUnique: true } }, position);
    }
    return;
  }
  if (hasConstraint) {
    addWarning(state, position, `ALTER TABLE ${tableName}: unsupported ADD CONSTRAINT skipped`, constraintName ?? "CONSTRAINT");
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

  // MySQL: ADD COLUMN (a INT, b INT)
  const isList = expectSymbol(state, "(");
  do {
    const parsed = parseColumnDefinition(state, tableName);
    if (!parsed) break;
    queueOrApplyAlter(state, { kind: "addColumn", tableName, column: parsed.column }, position);
    if (parsed.inlineRef) addForeignKey(state, tableName, parsed.column.name, parsed.inlineRef);
  } while (isList && expectSymbol(state, ","));
  if (isList) expectSymbol(state, ")");
}

/** ADD followed by an index, a check or a partition instead of a column. */
function isNonColumnAdd(state: ParserState): boolean {
  if (matchKeyword(state, "CHECK") || matchKeyword(state, "INDEX") || matchKeyword(state, "KEY")) return true;
  const next = state.tokens[state.pos + 1];
  if (matchWord(state, "FULLTEXT") || matchWord(state, "SPATIAL")) {
    return next?.type === "KEYWORD" && ["INDEX", "KEY"].includes(next.value.toUpperCase());
  }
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

  const resolved: Relation[] = [];
  for (const { relation, foreignKey } of state.pendingRelations) {
    const sourceEntity = state.entityById.get(relation.sourceEntityId);
    if (!sourceEntity || !getColumnById(sourceEntity, relation.sourceColumnId)) {
      addWarning(state, 0, "FOREIGN KEY ignored: missing source endpoint", relation.name ?? foreignKey.sourceColumn);
      continue;
    }
    // A table that is not in this text can still be on the canvas. Smart Merge looks there.
    const targetEntity = findEntityByName(state, foreignKey.targetTable);
    if (!targetEntity) continue;

    let targetColumn: Column | undefined;
    if (foreignKey.targetColumn === undefined) {
      const key = getPrimaryKeyColumns(targetEntity.columns);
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

export function parse(tokens: Token[], input: string): {
  entities: Entity[];
  relations: Relation[];
  alters: AlterDirective[];
  foreignKeys: ParsedForeignKey[];
  unreadKeys: UnreadKey[];
  errors: ParseError[];
  warnings: ParseWarning[];
} {
  const state: ParserState = {
    tokens,
    input,
    pos: 0,
    entities: [],
    entityByNormName: new Map(),
    entityById: new Map(),
    columnByNormName: new Map(),
    columnIndex: new Map(),
    duplicateColumnsByNormName: new Map(),
    removedColumns: new Set(),
    entitiesWithRemovedColumns: new Set(),
    pendingRelations: [],
    alters: [],
    foreignKeys: [],
    unreadKeys: [],
    errors: [],
    warnings: [],
    newlineOffsets: computeNewlineOffsets(input),
  };

  for (const token of state.tokens) {
    if (token.unterminated) {
      state.errors.push({
        line: getLineNumber(state.newlineOffsets, token.position),
        message: token.type === "LITERAL" ? "Unterminated string literal" : "Unterminated quoted identifier",
        snippet: token.value,
      });
    }
  }

  while (state.pos < state.tokens.length) {
    if (matchKeyword(state, "CREATE")) {
      advance(state);
      if (matchKeyword(state, "TABLE")) {
        advance(state);
        parseCreateTable(state);
        continue;
      }
      if (matchKeyword(state, "INDEX") || matchKeyword(state, "UNIQUE")) {
        parseCreateIndex(state);
        continue;
      }
      skipToNextStatement(state);
      continue;
    }

    if (matchKeyword(state, "ALTER")) {
      advance(state);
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
          const tblName = readQualifiedIdentifier(state);
          if (tblName && expectKeyword(state, "IS")) {
            const commentText = readSqlStringLiteral(state, false);
            if (commentText !== null) {
              const ent = findEntityByName(state, tblName);
              if (ent) ent.comment = commentText;
            }
          }
        } else if (matchKeyword(state, "COLUMN")) {
          advance(state);
          const parts: string[] = [];
          const first = readIdentifier(state);
          if (first) parts.push(first);
          while (matchSymbol(state, ".")) {
            advance(state);
            const part = readIdentifier(state);
            if (!part) break;
            parts.push(part);
          }
          const tblName = parts.length >= 2 ? parts[parts.length - 2] : null;
          const colName = parts.length >= 1 ? parts[parts.length - 1] : null;
          if (colName && expectKeyword(state, "IS")) {
            const commentText = readSqlStringLiteral(state, false);
            if (commentText !== null && tblName) {
              const ent = findEntityByName(state, tblName);
              if (ent) {
                const col = findColumnByName(state, ent, colName);
                if (col) col.comment = commentText;
              }
            }
          }
        }
      }
      skipToNextStatement(state);
      continue;
    }

    // unknown statement - warn and skip
    const t = advance(state)!;
    if (t.type === "KEYWORD" && !["SET", "NO", "ACTION", "CASCADE", "RESTRICT"].includes(t.value.toUpperCase())) {
      state.warnings.push({
        line: getLineNumber(state.newlineOffsets, t.position),
        message: `Unsupported statement starting with '${t.value}' - skipped`,
        snippet: t.value,
      });
    }
    if (t.type !== "SYMBOL" || t.value !== ";") {
      skipToNextStatement(state);
    }
  }

  for (const entity of state.entitiesWithRemovedColumns) {
    entity.columns = entity.columns.filter((col) => !state.removedColumns.has(col));
  }

  return {
    entities: state.entities,
    relations: resolveRelations(state),
    alters: state.alters,
    foreignKeys: state.foreignKeys,
    unreadKeys: state.unreadKeys,
    errors: state.errors,
    warnings: state.warnings,
  };
}
