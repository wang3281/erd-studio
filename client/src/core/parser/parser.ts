import { unescapeSqlStringLiteral, type Token } from "./tokenizer";
import type {
  AlterDirective,
  Entity,
  Column,
  Relation,
  ParseError,
  ParseWarning,
  ParsedForeignKey,
} from "../model/types";
import { createColumn, createEntity, createRelation } from "../model/factory";
import {
  isRecoveryStatementStartAt,
  readColumnType,
  readDefaultExpressionTokens,
} from "./tokenReaders";

interface ParserState {
  tokens: Token[];
  pos: number;
  entities: Entity[];
  entityByNormName: Map<string, Entity>;
  entityById: Map<string, Entity>;
  columnByNormName: Map<string, Map<string, Column>>;
  columnIndex: Map<Column, number>;
  duplicateColumnsByNormName: Map<string, Map<string, Column[]>>;
  removedColumns: Set<Column>;
  entitiesWithRemovedColumns: Set<Entity>;
  relations: Relation[];
  alters: AlterDirective[];
  foreignKeys: ParsedForeignKey[];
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
function skipReferentialAction(state: ParserState): void {
  if (expectKeyword(state, "CASCADE") || expectKeyword(state, "RESTRICT")) return;
  if (matchKeyword(state, "NO")) {
    advance(state);
    expectKeyword(state, "ACTION");
    return;
  }
  if (matchKeyword(state, "SET")) {
    advance(state);
    if (!expectKeyword(state, "NULL")) expectKeyword(state, "DEFAULT");
  }
}

const FK_MATCH_TYPES = new Set(["SIMPLE", "FULL", "PARTIAL"]);

// Consume repeated `[MATCH SIMPLE|FULL|PARTIAL] ON DELETE|UPDATE <action>`
// clauses. Parses the clause structure instead of eating a keyword set, so a
// bare DEFAULT/NOT NULL column modifier after the FK actions is left for the
// column-modifier loop. MATCH must be consumed here too: left behind, its
// action's trailing NULL/DEFAULT would corrupt column metadata.
function skipForeignKeyActions(state: ParserState): void {
  for (;;) {
    if (matchWord(state, "MATCH")) {
      const next = state.tokens[state.pos + 1];
      const matchType =
        next && (next.type === "KEYWORD" || next.type === "IDENTIFIER") ? next.value.toUpperCase() : "";
      if (!FK_MATCH_TYPES.has(matchType)) return;
      advance(state);
      advance(state);
      continue;
    }
    if (!matchKeyword(state, "ON")) return;
    const next = state.tokens[state.pos + 1];
    const verb = next && next.type === "KEYWORD" ? next.value.toUpperCase() : "";
    if (verb !== "DELETE" && verb !== "UPDATE") return;
    advance(state);
    advance(state);
    skipReferentialAction(state);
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

function parseColumnDefinition(state: ParserState): {
  column: Column;
  inlineRef: { refTable: string; refColumn: string; line: number } | null;
} | null {
  if (isRecoveryStatementStart(state)) return null;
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
  let inlineRef: { refTable: string; refColumn: string; line: number } | null = null;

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
        continue;
      }
      if (matchSymbol(state, "(")) {
        const refCols = readIdentifierList(state);
        if (refCols && refCols.length === 1) {
          isForeignKey = true;
          inlineRef = {
            refTable,
            refColumn: refCols[0],
            line: getLineNumber(state.newlineOffsets, referenceToken.position),
          };
        } else {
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
      }
      skipForeignKeyActions(state);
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
    // unknown modifier - skip
    advance(state);
  }

  return {
    column: createColumn({
      name: colName,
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
    const updated = { ...column, id: existing.id };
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

function applyAlterToCreatedEntity(state: ParserState, alter: AlterDirective): boolean {
  const entity = findEntityByName(state, alter.tableName);
  if (!entity) return false;

  if (alter.kind === "addColumn" || alter.kind === "modifyColumn") {
    upsertColumn(state, entity, alter.column);
    return true;
  }
  if (alter.kind === "dropColumn") {
    removeColumn(state, entity, alter.columnName);
    return true;
  }
  const existing = findColumnByName(state, entity, alter.from);
  if (existing) {
    upsertColumn(state, entity, { ...alter.column, id: existing.id });
    if (normName(alter.from) !== normName(alter.column.name)) {
      removeColumn(state, entity, alter.from);
    }
  } else {
    upsertColumn(state, entity, alter.column);
  }
  return true;
}

function queueOrApplyAlter(state: ParserState, alter: AlterDirective): void {
  if (!applyAlterToCreatedEntity(state, alter)) {
    state.alters.push(alter);
  }
}

function warnAdditionalAlterActions(state: ParserState, tableName: string): void {
  if (matchSymbol(state, ",")) {
    addWarning(state, peek(state)?.position ?? 0, `ALTER TABLE ${tableName}: additional ALTER actions skipped`, tableName);
  }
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

function parseTableForeignKey(
  state: ParserState,
  startToken: Token,
  constraintName?: string,
): { column: string; refTable: string; refColumn: string; name?: string; line: number } | null {
  advance(state); // consume FOREIGN
  const snippet = constraintName ?? "FOREIGN KEY";
  if (!expectKeyword(state, "KEY")) {
    addWarning(state, startToken.position, "Malformed FOREIGN KEY constraint ignored", snippet);
    skipToListDelimiter(state);
    return null;
  }

  consumeOptionalMySqlFkIndexName(state);
  const fkCols = readIdentifierList(state);
  if (!fkCols || !expectKeyword(state, "REFERENCES")) {
    addWarning(state, startToken.position, "Malformed FOREIGN KEY constraint ignored", snippet);
    skipToListDelimiter(state);
    return null;
  }

  const refTable = isRecoveryStatementStart(state)
    ? null
    : readQualifiedIdentifier(state);
  const refCols = refTable ? readIdentifierList(state) : null;

  if (fkCols.length !== 1 || (refCols && refCols.length !== 1)) {
    addWarning(state, startToken.position, "Composite FOREIGN KEY ignored", snippet);
    skipForeignKeyActions(state);
    skipToListDelimiter(state);
    return null;
  }

  if (!refTable || !refCols) {
    addWarning(state, startToken.position, "Malformed FOREIGN KEY constraint ignored", snippet);
    skipToListDelimiter(state);
    return null;
  }

  skipForeignKeyActions(state);
  skipToListDelimiter(state);
  return {
    column: fkCols[0],
    refTable,
    refColumn: refCols[0],
    name: constraintName,
    line: getLineNumber(state.newlineOffsets, startToken.position),
  };
}

function parseCreateTable(state: ParserState): void {
  // skip optional IF NOT EXISTS
  if (matchKeyword(state, "IF")) {
    advance(state);
    expectKeyword(state, "NOT");
    expectKeyword(state, "EXISTS");
  }

  const tableName = isRecoveryStatementStart(state) ? null : readQualifiedIdentifier(state);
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
  const tableLevelFKs: Array<{
    column: string;
    refTable: string;
    refColumn: string;
    name?: string;
    line: number;
  }> = [];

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
    // PRIMARY KEY [USING method] (col[(len)] [ASC|DESC], ...)
    if (matchKeyword(state, "PRIMARY")) {
      const pkToken = advance(state)!;
      expectKeyword(state, "KEY");
      if (matchWord(state, "USING")) {
        advance(state);
        if (!isRecoveryStatementStart(state)) {
          readIdentifier(state);
        }
      }
      if (expectSymbol(state, "(")) {
        const pkCols: string[] = [];
        let warnedMalformed = false;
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
            addWarning(state, pkToken.position, "Malformed PRIMARY KEY constraint ignored", "PRIMARY KEY");
          }
        } else {
          tableLevelPKs.push(...pkCols);
          if (pkCols.length === 0 && !warnedMalformed) {
            addWarning(state, pkToken.position, "Empty PRIMARY KEY constraint ignored", "PRIMARY KEY");
          }
        }
      } else {
        addWarning(state, pkToken.position, "Malformed PRIMARY KEY constraint ignored", "PRIMARY KEY");
      }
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
        const fk = parseTableForeignKey(state, constraintToken, constraintName ?? undefined);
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
      const fk = parseTableForeignKey(state, foreignToken);
      if (fk) tableLevelFKs.push(fk);
      expectSymbol(state, ",");
      continue;
    }

    // UNIQUE [KEY | INDEX] [USING method] [name] [USING method] (col[(len)] [ASC|DESC], ...) [options]
    if (matchKeyword(state, "UNIQUE")) {
      const uniqueToken = advance(state)!;
      if (matchKeyword(state, "KEY") || matchKeyword(state, "INDEX")) {
        advance(state);
      }
      if (matchWord(state, "USING")) {
        advance(state);
        if (!isRecoveryStatementStart(state)) {
          readIdentifier(state);
        }
      }
      if (
        !matchSymbol(state, "(") &&
        !matchWord(state, "USING") &&
        !isRecoveryStatementStart(state)
      ) {
        readIdentifier(state);
      }
      if (matchWord(state, "USING")) {
        advance(state);
        if (!isRecoveryStatementStart(state)) {
          readIdentifier(state);
        }
      }

      const uniqueColumns = readIndexColumnList(state);
      if (uniqueColumns) {
        if (uniqueColumns.length === 1) {
          tableLevelUniques.push(uniqueColumns[0]);
        } else {
          addWarning(state, uniqueToken.position, "Composite UNIQUE ignored", uniqueColumns.join(", "));
        }
        skipToListDelimiter(state);
      } else {
        addWarning(state, uniqueToken.position, "Unsupported UNIQUE constraint ignored", "UNIQUE");
        skipToListDelimiter(state);
      }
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

    const parsed = parseColumnDefinition(state);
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

    if (inlineRef) {
      tableLevelFKs.push({
        column: col.name,
        refTable: inlineRef.refTable,
        refColumn: inlineRef.refColumn,
        line: inlineRef.line,
      });
    }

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

  // apply table-level PKs
  for (const pkName of tableLevelPKs) {
    const col = localColByNormName.get(normName(pkName));
    if (col) {
      col.isPrimaryKey = true;
      col.nullable = false;
    }
  }

  for (const uniqueName of tableLevelUniques) {
    const col = localColByNormName.get(normName(uniqueName));
    if (col) {
      col.isUnique = true;
    }
  }

  const entity = createEntity({ name: tableName, comment: tableComment, columns });
  registerEntity(state, entity, localColByNormName, duplicateColMap);

  // resolve table-level FKs
  for (const fk of tableLevelFKs) {
    state.foreignKeys.push({
      sourceTable: tableName,
      sourceColumn: fk.column,
      targetTable: fk.refTable,
      targetColumn: fk.refColumn,
      cardinality: "N:1",
      name: fk.name,
      line: fk.line,
    });
    const srcCol = localColByNormName.get(normName(fk.column));
    if (!srcCol) {
      state.warnings.push({
        line: fk.line,
        message: `FOREIGN KEY ignored: missing source column ${tableName}.${fk.column}`,
        snippet: fk.column,
      });
      continue;
    }
    srcCol.isForeignKey = true;

    // defer relation creation - will resolve after all tables parsed
    state.relations.push(
      createRelation({
        sourceEntityId: entity.id,
        sourceColumnId: srcCol.id,
        targetEntityId: `__unresolved__${fk.refTable}`,
        targetColumnId: `__unresolved__${fk.refColumn}`,
        cardinality: "N:1",
        source: "ddl",
        name: fk.name,
      })
    );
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

  if (matchKeyword(state, "IF")) {
    advance(state);
    expectKeyword(state, "NOT");
    expectKeyword(state, "EXISTS");
  }

  if (!matchKeyword(state, "ON")) {
    readIdentifier(state);
  }

  if (!expectKeyword(state, "ON")) {
    skipToNextStatement(state);
    return;
  }

  const tableName = readQualifiedIdentifier(state);
  const columnNames = tableName ? readIndexColumnList(state) : null;
  const hasUnsupportedSuffix =
    peek(state) !== null && !matchSymbol(state, ";") && !isStatementStart(state);
  skipToNextStatement(state);

  if (!isUnique) return;
  if (!tableName || !columnNames || hasUnsupportedSuffix) {
    addWarning(state, indexPosition, "Unsupported UNIQUE INDEX ignored", tableName ?? "UNIQUE INDEX");
    return;
  }
  if (columnNames.length !== 1) {
    addWarning(state, indexPosition, "Composite UNIQUE INDEX ignored", columnNames.join(", "));
    return;
  }

  const entity = findEntityByName(state, tableName);
  if (!entity) return;

  const column = findColumnByName(state, entity, columnNames[0]);
  if (column) {
    column.isUnique = true;
  }
}

function parseAlterTable(state: ParserState): void {
  const alterPos = peek(state)?.position ?? 0;
  const alterLine = getLineNumber(state.newlineOffsets, alterPos);
  const tableName = isRecoveryStatementStart(state) ? null : readQualifiedIdentifier(state);
  if (!tableName) {
    skipToNextStatement(state);
    return;
  }

  if (expectKeyword(state, "ADD")) {
    let sawConstraint = false;
    let constraintPos = alterPos;
    let constraintName: string | undefined;
    if (matchKeyword(state, "CONSTRAINT")) {
      const constraintToken = advance(state)!;
      sawConstraint = true;
      constraintPos = constraintToken.position;
      if (!isBareConstraintTypeKeyword(state) && !isRecoveryStatementStart(state)) {
        constraintName = readIdentifier(state) ?? undefined;
      }
    }

    if (matchKeyword(state, "FOREIGN")) {
      const fkToken = advance(state)!;
      const snippet = constraintName ?? "FOREIGN KEY";
      if (!expectKeyword(state, "KEY")) {
        addWarning(state, fkToken.position, `ALTER TABLE ${tableName}: malformed FOREIGN KEY ignored`, snippet);
        skipToNextStatement(state);
        return;
      }

      consumeOptionalMySqlFkIndexName(state);
      const fkCols = readIdentifierList(state);
      if (!fkCols || !expectKeyword(state, "REFERENCES")) {
        addWarning(state, fkToken.position, `ALTER TABLE ${tableName}: malformed FOREIGN KEY ignored`, snippet);
        skipToNextStatement(state);
        return;
      }

      const refTable = isRecoveryStatementStart(state)
        ? null
        : readQualifiedIdentifier(state);
      const refCols = refTable ? readIdentifierList(state) : null;
      skipForeignKeyActions(state);

      if (fkCols.length !== 1 || (refCols && refCols.length !== 1)) {
        addWarning(state, fkToken.position, "Composite FOREIGN KEY ignored", snippet);
        warnAdditionalAlterActions(state, tableName);
        skipToNextStatement(state);
        return;
      }

      if (!refTable || !refCols) {
        addWarning(state, fkToken.position, `ALTER TABLE ${tableName}: malformed FOREIGN KEY ignored`, snippet);
        skipToNextStatement(state);
        return;
      }

      warnAdditionalAlterActions(state, tableName);
      skipToNextStatement(state);

      const fkCol = fkCols[0];
      const refCol = refCols[0];
      state.foreignKeys.push({
        sourceTable: tableName,
        sourceColumn: fkCol,
        targetTable: refTable,
        targetColumn: refCol,
        cardinality: "N:1",
        name: constraintName,
        line: alterLine,
      });
      const srcEntity = findEntityByName(state, tableName);
      if (srcEntity) {
        const srcCol = findColumnByName(state, srcEntity, fkCol);
        if (!srcCol) {
          addWarning(state, alterPos, `FOREIGN KEY ignored: missing source column ${tableName}.${fkCol}`, fkCol);
          return;
        }
        srcCol.isForeignKey = true;

        state.relations.push(
          createRelation({
            sourceEntityId: srcEntity.id,
            sourceColumnId: srcCol.id,
            targetEntityId: `__unresolved__${refTable}`,
            targetColumnId: `__unresolved__${refCol}`,
            cardinality: "N:1",
            source: "ddl",
            name: constraintName,
          })
        );
      }
      return;
    }

    if (sawConstraint) {
      state.warnings.push({
        line: getLineNumber(state.newlineOffsets, constraintPos),
        message: `ALTER TABLE ${tableName}: unsupported ADD CONSTRAINT skipped`,
        snippet: constraintName ?? "CONSTRAINT",
      });
      skipToNextStatement(state);
      return;
    }

    const hasColumnKeyword = expectKeyword(state, "COLUMN");
    if (
      !hasColumnKeyword &&
      (matchKeyword(state, "PRIMARY") ||
        matchKeyword(state, "UNIQUE") ||
        matchKeyword(state, "CHECK") ||
        matchKeyword(state, "INDEX") ||
        matchKeyword(state, "KEY"))
    ) {
      const kw = advance(state)!;
      addWarning(
        state,
        kw.position,
        `ALTER TABLE ${tableName}: unsupported ADD ${kw.value.toUpperCase()} skipped`,
        kw.value,
      );
      skipToNextStatement(state);
      return;
    }
    const parsed = parseColumnDefinition(state);
    warnAdditionalAlterActions(state, tableName);
    skipToNextStatement(state);
    if (parsed) {
      queueOrApplyAlter(state, { kind: "addColumn", tableName, column: parsed.column });
      if (parsed.inlineRef) {
        state.foreignKeys.push({
          sourceTable: tableName,
          sourceColumn: parsed.column.name,
          targetTable: parsed.inlineRef.refTable,
          targetColumn: parsed.inlineRef.refColumn,
          cardinality: "N:1",
          line: parsed.inlineRef.line,
        });
        const sourceEntity = findEntityByName(state, tableName);
        const sourceColumn = sourceEntity ? findColumnByName(state, sourceEntity, parsed.column.name) : undefined;
        if (sourceEntity && sourceColumn) {
          state.relations.push(createRelation({
            sourceEntityId: sourceEntity.id,
            sourceColumnId: sourceColumn.id,
            targetEntityId: `__unresolved__${parsed.inlineRef.refTable}`,
            targetColumnId: `__unresolved__${parsed.inlineRef.refColumn}`,
            cardinality: "N:1",
            source: "ddl",
          }));
        }
      }
    }
    return;
  }

  if (expectKeyword(state, "DROP")) {
    expectKeyword(state, "COLUMN");
    const columnName = isRecoveryStatementStart(state) ? null : readIdentifier(state);
    warnAdditionalAlterActions(state, tableName);
    skipToNextStatement(state);
    if (columnName) {
      queueOrApplyAlter(state, { kind: "dropColumn", tableName, columnName });
    }
    return;
  }

  if (expectKeyword(state, "MODIFY")) {
    expectKeyword(state, "COLUMN");
    const parsed = parseColumnDefinition(state);
    warnAdditionalAlterActions(state, tableName);
    skipToNextStatement(state);
    if (parsed) {
      queueOrApplyAlter(state, { kind: "modifyColumn", tableName, column: parsed.column });
    }
    return;
  }

  if (expectKeyword(state, "CHANGE")) {
    expectKeyword(state, "COLUMN");
    const from = isRecoveryStatementStart(state) ? null : readIdentifier(state);
    const parsed = parseColumnDefinition(state);
    warnAdditionalAlterActions(state, tableName);
    skipToNextStatement(state);
    if (from && parsed) {
      queueOrApplyAlter(state, { kind: "renameColumn", tableName, from, column: parsed.column });
    }
    return;
  }

  const nextAfterAlter = state.tokens[state.pos + 1];
  const isNextAlterTable =
    matchKeyword(state, "ALTER") &&
    nextAfterAlter?.type === "KEYWORD" &&
    nextAfterAlter.value.toUpperCase() === "TABLE";
  if ((!isNextAlterTable && expectKeyword(state, "ALTER")) || expectKeyword(state, "RENAME")) {
    state.warnings.push({
      line: getLineNumber(state.newlineOffsets, peek(state)?.position ?? 0),
      message: `ALTER TABLE ${tableName}: this ALTER form is not supported yet - skipped`,
      snippet: tableName,
    });
    skipToNextStatement(state);
    return;
  }

  state.warnings.push({
    line: getLineNumber(state.newlineOffsets, peek(state)?.position ?? 0),
    message: `ALTER TABLE ${tableName}: unsupported operation skipped`,
    snippet: tableName,
  });
  skipToNextStatement(state);
}

function resolveRelations(state: ParserState): void {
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

  const resolvedRelations: Relation[] = [];
  for (const rel of state.relations) {
    const sourceEntity = state.entityById.get(rel.sourceEntityId);
    const sourceColumn = sourceEntity ? getColumnById(sourceEntity, rel.sourceColumnId) : undefined;
    if (!sourceEntity || !sourceColumn) {
      addWarning(state, 0, "FOREIGN KEY ignored: missing source endpoint", rel.name ?? rel.sourceColumnId);
      continue;
    }
    if (rel.targetEntityId.startsWith("__unresolved__")) {
      const targetTableName = rel.targetEntityId.replace("__unresolved__", "");
      const targetEntity = findEntityByName(state, targetTableName);
      if (!targetEntity) {
        continue;
      }

      rel.targetEntityId = targetEntity.id;
      const targetColName = rel.targetColumnId.replace("__unresolved__", "");
      const targetCol = findColumnByName(state, targetEntity, targetColName);
      if (!targetCol) {
        continue;
      }
      rel.targetColumnId = targetCol.id;
    }
    resolvedRelations.push(rel);
  }
  state.relations = resolvedRelations;
}

export function parse(tokens: Token[], input: string): {
  entities: Entity[];
  relations: Relation[];
  alters: AlterDirective[];
  foreignKeys: ParsedForeignKey[];
  errors: ParseError[];
  warnings: ParseWarning[];
} {
  const state: ParserState = {
    tokens,
    pos: 0,
    entities: [],
    entityByNormName: new Map(),
    entityById: new Map(),
    columnByNormName: new Map(),
    columnIndex: new Map(),
    duplicateColumnsByNormName: new Map(),
    removedColumns: new Set(),
    entitiesWithRemovedColumns: new Set(),
    relations: [],
    alters: [],
    foreignKeys: [],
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

  resolveRelations(state);

  return {
    entities: state.entities,
    relations: state.relations,
    alters: state.alters,
    foreignKeys: state.foreignKeys,
    errors: state.errors,
    warnings: state.warnings,
  };
}
