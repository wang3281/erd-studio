import type { Token } from "./tokenizer";

export interface TokenRead<T> {
  value: T;
  nextPosition: number;
}

const DEFAULT_TERMINATOR_KEYWORDS = new Set([
  "NOT", "NULL", "PRIMARY", "UNIQUE", "REFERENCES", "COMMENT", "AUTO_INCREMENT",
  // MySQL: `DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP` — the ON UPDATE
  // clause is a separate column attribute, not part of the default expression.
  "ON",
]);

function isWord(token: Token | undefined): token is Token {
  return token?.type === "IDENTIFIER" || token?.type === "KEYWORD";
}

const PRECEDING_QUERY_CLAUSE_WORDS = new Set([
  "JOIN", "STRAIGHT_JOIN", "FROM", "SELECT", "DISTINCT", "LATERAL",
]);

const PRECEDING_ONLY_QUERY_WORDS = new Set([
  "FROM", "JOIN", "STRAIGHT_JOIN", "UPDATE",
]);

// Target keywords present in tokenizer.ts SQL_KEYWORDS: quoted identifiers like
// `"table"` or `"default"` tokenize as IDENTIFIER rather than KEYWORD and must
// not be treated as DDL target keywords.
const QUOTABLE_DDL_TARGET_KEYWORDS = new Set([
  "TABLE", "UNIQUE", "INDEX", "TYPE", "DEFAULT", "COLUMN", "CONSTRAINT",
]);

const DDL_OBJECT_TARGET_WORDS = new Set([
  "TABLE", "INDEX", "VIEW", "SCHEMA", "TYPE", "SEQUENCE", "TRIGGER",
  "FUNCTION", "PROCEDURE", "DATABASE", "EXTENSION", "DOMAIN", "ROLE",
  "USER", "POLICY", "RULE", "EVENT", "AGGREGATE", "COLLATION",
  "CONVERSION", "OPERATOR", "PUBLICATION", "STATISTICS", "SUBSCRIPTION",
  "TABLESPACE",
]);

const CREATE_DIRECT_TARGET_WORDS = new Set([
  ...DDL_OBJECT_TARGET_WORDS, "ENUM",
]);

const CREATE_PAREN_TARGET_WORDS = new Set([
  "TABLE", "VIEW", "FUNCTION", "PROCEDURE", "TYPE", "AGGREGATE", "OPERATOR",
]);

const CREATE_SEMI_TARGET_WORDS = new Set([
  "DATABASE", "SCHEMA", "SEQUENCE", "ROLE", "USER", "EXTENSION", "TYPE", "PUBLICATION",
]);

const DROP_PAREN_TARGET_WORDS = new Set([
  "FUNCTION", "PROCEDURE", "AGGREGATE", "OPERATOR",
]);

const DROP_ON_TARGET_WORDS = new Set([
  "INDEX", "TRIGGER", "POLICY", "RULE",
]);

const ALTER_ON_TARGET_WORDS = new Set([
  "TRIGGER", "POLICY", "RULE", "STATISTICS",
]);

const ALTER_DEFAULT_PRIV_NEXT_WORDS = new Set([
  "FOR", "IN", "GRANT", "REVOKE",
]);

const ALTER_AFTER_DISALLOWED_NAME_WORDS = new Set([
  "ADD", "DROP", "MODIFY", "CHANGE", "ALTER", "RENAME", "SET", "RESET",
  "OWNER", "ENABLE", "DISABLE", "VALIDATE", "ON", "TO", "WITH", "COMMENT",
  "ENGINE", "IDENTIFIED", "PASSWORD", "RESTART", "INCREMENT", "PARTITION",
  "CLUSTER", "INHERIT", "NO", "ATTACH", "DETACH", "CONVERT", "CHARACTER",
  "DEFAULT", "FORCE", "ALGORITHM", "LOCK", "DEPENDS", "UPDATE", "CACHE",
  "CYCLE", "OWNED", "REFRESH",
]);

const ALTER_AFTER_COMMENT_COMMA_WORDS = new Set([
  "ADD", "DROP", "MODIFY", "CHANGE", "ALTER", "RENAME", "ENGINE",
  "DEFAULT", "COLLATE", "CHARACTER", "CHARSET", "AUTO_INCREMENT",
  "COMMENT", "ROW_FORMAT", "TABLESPACE", "ALGORITHM", "LOCK", "FORCE",
  "CONVERT", "ENABLE", "DISABLE", "PARTITION",
]);

const CREATE_USER_AFTER_COMMA_WORDS = new Set([
  "IDENTIFIED", "DEFAULT", "WITH", "PASSWORD", "REQUIRE", "COMMENT",
  "ACCOUNT", "ATTRIBUTE", "FAILED_LOGIN_ATTEMPTS", "PASSWORD_LOCK_TIME",
]);

const COMMENT_ON_TARGET_WORDS = new Set([
  "TABLE", "COLUMN", "INDEX", "VIEW", "SCHEMA", "TYPE", "TRIGGER",
  "FUNCTION", "PROCEDURE", "SEQUENCE", "DATABASE", "CONSTRAINT",
  "DOMAIN", "EXTENSION", "ROLE", "POLICY", "RULE",
]);

const COLUMN_MODIFIER_KEYWORDS = new Set([
  "NOT", "NULL", "DEFAULT", "PRIMARY", "UNIQUE", "REFERENCES",
  "CHECK", "AUTO_INCREMENT", "ON", "IS",
]);

const SQL_TYPE_KEYWORDS = new Set([
  "INT", "INTEGER", "BIGINT", "SMALLINT", "TINYINT", "FLOAT",
  "DOUBLE", "DECIMAL", "NUMERIC", "CHAR", "VARCHAR", "TEXT", "CLOB", "BLOB",
  "DATE", "TIME", "TIMESTAMP", "DATETIME", "BOOLEAN", "SERIAL", "BIGSERIAL",
  "UUID", "JSON", "JSONB",
]);

// Column-only constraint keywords that can NEVER immediately follow a DDL object name
// or the closing `)` of a CREATE TABLE (...) statement.
const COLUMN_ONLY_AFTER_KEYWORDS = new Set([
  "NOT", "NULL", "PRIMARY", "UNIQUE", "REFERENCES", "CHECK", "AUTO_INCREMENT", "CONSTRAINT",
]);

const EXTRA_COLUMN_MODIFIER_WORDS = new Set([
  "SRID", "STORAGE", "COMPRESSION", "VIRTUAL", "STORED",
  "DEFERRABLE", "INITIALLY", "COLUMN_FORMAT", "IDENTITY",
  "GENERATED", "INVISIBLE", "VISIBLE", "UNSIGNED", "ZEROFILL",
  "SIGNED", "ENFORCED", "CHARACTER", "CHARSET", "MATCH",
  "WITH", "WITHOUT",
]);

const EXTRA_SQL_TYPE_WORDS = new Set([
  "INT2", "INT4", "INT8", "FLOAT4", "FLOAT8", "BOOL", "BYTEA",
  "TIMESTAMPTZ", "TIMETZ", "REAL", "MEDIUMINT", "TINYTEXT",
  "MEDIUMTEXT", "LONGTEXT", "VARBINARY", "BINARY", "CITEXT",
  "HSTORE", "INET", "CIDR", "MACADDR", "MACADDR8", "XML", "MONEY",
  "INTERVAL", "BIT", "YEAR", "NVARCHAR", "NCHAR", "NUMBER", "VARCHAR2",
  "SMALLSERIAL", "MEDIUMBLOB", "LONGBLOB", "TINYBLOB", "ENUM",
  "GEOMETRY", "GEOGRAPHY", "POINT", "POLYGON", "LINESTRING",
  "TSVECTOR", "TSQUERY", "REGCLASS", "OID", "ARRAY",
]);

const COLUMN_ONLY_AFTER_IDENTIFIERS = new Set([
  "GENERATED", "STORED", "VIRTUAL", "DEFERRABLE", "INITIALLY",
  "UNSIGNED", "ZEROFILL", "SIGNED", "INVISIBLE", "VISIBLE",
  "SRID", "ENFORCED",
]);

const GRANT_REVOKE_SINGLE_PRIVILEGE_WORDS = new Set([
  "SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES",
  "TRIGGER", "CREATE", "ALTER", "DROP", "CONNECT", "TEMPORARY", "TEMP",
  "EXECUTE", "USAGE", "INDEX", "MAINTAIN", "EVENT", "FILE", "PROCESS",
  "PROXY", "RELOAD", "SHUTDOWN", "SUPER",
]);

const GRANT_REVOKE_DDL_PRIVILEGE_SECOND_WORDS = new Set([
  "TABLE", "TABLES", "TABLESPACE", "TEMPORARY", "VIEW", "ROUTINE", "USER",
  "ROLE", "SESSION", "SEQUENCE", "TRIGGER", "INDEX", "DATABASE", "SCHEMA",
  "TYPE", "FUNCTION", "PROCEDURE", "SYNONYM", "ANY", "PUBLIC", "HISTORY",
]);

const REVOKE_OPTION_PREFIX_WORDS = new Set([
  "GRANT", "ADMIN", "INHERIT", "SET",
]);

const ROLE_GRANT_WITH_NEXT_WORDS = new Set([
  "ADMIN", "GRANT", "INHERIT", "SET", "HIERARCHY",
]);

const ON_DELETE_ACTION_WORDS = new Set([
  "CASCADE", "RESTRICT", "SET", "NO",
]);

const SQL_EXPRESSION_DISALLOWED_WORDS = new Set([
  // Boolean / logical / comparison / pattern / arithmetic operators
  "AND", "OR", "XOR", "IN", "LIKE", "ILIKE", "SIMILAR", "BETWEEN",
  "REGEXP", "RLIKE", "GLOB", "MATCH", "DIV", "MOD", "OVERLAPS",
  "ISNULL", "NOTNULL", "DISTINCT",
  // Alias / collation / conditional keywords
  "AS", "COLLATE", "ESCAPE", "CASE", "WHEN", "THEN", "ELSE", "END",
  // Boolean / unknown literals
  "TRUE", "FALSE", "UNKNOWN",
  // Query / clause / set-operation keywords
  "FROM", "WHERE", "USING", "JOIN", "STRAIGHT_JOIN", "LEFT", "RIGHT", "INNER", "OUTER",
  "FULL", "CROSS", "NATURAL", "HAVING", "LIMIT", "OFFSET", "FETCH",
  "FOR", "UNION", "EXCEPT", "INTERSECT", "SELECT", "BY", "ASC", "DESC",
  "NULLS", "OVER", "WINDOW", "FILTER", "WITHIN",
]);

function wordUpperAt(tokens: Token[], index: number): string {
  const token = tokens[index];
  return isWord(token) ? token.value.toUpperCase() : "";
}

function isPrecededByQueryOrQualifier(tokens: Token[], position: number): boolean {
  const prev = tokens[position - 1];
  if (!prev) return false;
  if (prev.type === "SYMBOL" && prev.value === ".") return true;
  const prevUpper = wordUpperAt(tokens, position - 1);
  if (PRECEDING_QUERY_CLAUSE_WORDS.has(prevUpper)) return true;
  if (prevUpper === "ONLY") {
    const prev2 = tokens[position - 2];
    if (prev2?.type === "SYMBOL" && prev2.value === ",") return true;
    return PRECEDING_ONLY_QUERY_WORDS.has(wordUpperAt(tokens, position - 2));
  }
  if (prevUpper === "ALL" && wordUpperAt(tokens, position - 2) === "SELECT") {
    return true;
  }
  return false;
}

function consumeQualifiedWord(tokens: Token[], startPos: number): number {
  if (!isWord(tokens[startPos])) return -1;
  let pos = startPos + 1;
  for (let dots = 0; dots < 2; dots++) {
    if (tokens[pos]?.type === "SYMBOL" && tokens[pos].value === "." && isWord(tokens[pos + 1])) {
      pos += 2;
    } else {
      break;
    }
  }
  return pos;
}

const ALTER_CASE2_NAME_PRECEDING_WORDS = new Set([
  "COLUMN", "ADD", "DROP", "MODIFY", "CHANGE", "TO", "AFTER",
  "CONSTRAINT", "INDEX", "KEY", "RENAME", "ALTER", "TABLE",
  "EXISTS", "ONLY", "REFERENCES", "TABLESPACE",
]);

function isPrecededByChangeColumn(tokens: Token[], position: number): boolean {
  let changePos: number;
  const prev = tokens[position - 1];
  if (prev?.type === "KEYWORD" && prev.value.toUpperCase() === "CHANGE") {
    changePos = position - 1;
  } else if (
    prev?.type === "KEYWORD" &&
    prev.value.toUpperCase() === "COLUMN" &&
    tokens[position - 2]?.type === "KEYWORD" &&
    tokens[position - 2].value.toUpperCase() === "CHANGE"
  ) {
    changePos = position - 2;
  } else {
    return false;
  }

  // Case 1: `ALTER TABLE [IF EXISTS] [ONLY] [cat.][schema.]tbl CHANGE [COLUMN] ...`
  let idx = changePos - 1;
  if (isWord(tokens[idx])) {
    idx--;
    for (let dots = 0; dots < 2; dots++) {
      if (tokens[idx]?.type === "SYMBOL" && tokens[idx].value === "." && isWord(tokens[idx - 1])) {
        idx -= 2;
      } else {
        break;
      }
    }
    if (wordUpperAt(tokens, idx) === "ONLY") {
      idx -= 1;
    }
    if (wordUpperAt(tokens, idx) === "EXISTS" && wordUpperAt(tokens, idx - 1) === "IF") {
      idx -= 2;
    }
    if (
      tokens[idx]?.type === "KEYWORD" &&
      tokens[idx].value.toUpperCase() === "TABLE" &&
      tokens[idx - 1]?.type === "KEYWORD" &&
      tokens[idx - 1].value.toUpperCase() === "ALTER"
    ) {
      return true;
    }
  }

  // Case 2: multi-action `ALTER TABLE tbl ..., CHANGE [COLUMN] ...`
  if (tokens[changePos - 1]?.type === "SYMBOL" && tokens[changePos - 1].value === ",") {
    let depth = 0;
    const minIdx = Math.max(0, changePos - 65);
    for (let i = changePos - 2; i >= minIdx; i--) {
      const tok = tokens[i];
      if (tok.type === "SYMBOL") {
        if (tok.value === ";") return false;
        if (tok.value === ")") {
          depth++;
        } else if (tok.value === "(") {
          if (depth === 0) return false;
          depth--;
        }
        continue;
      }
      if (depth === 0 && isWord(tok)) {
        const u = tok.value.toUpperCase();
        if (
          tok.type === "KEYWORD" &&
          u === "TABLE" &&
          tokens[i - 1]?.type === "KEYWORD" &&
          tokens[i - 1].value.toUpperCase() === "ALTER" &&
          !isPrecededByQueryOrQualifier(tokens, i - 1)
        ) {
          return true;
        }
        if (
          u === "SELECT" ||
          (tok.type === "KEYWORD" &&
            (u === "CREATE" || u === "INSERT" || u === "UPDATE" || u === "DELETE"))
        ) {
          const prevTok = tokens[i - 1];
          const prevUpper = wordUpperAt(tokens, i - 1);
          const isObviousDmlStmt =
            (u === "UPDATE" && isWord(tokens[i + 1]) && wordUpperAt(tokens, i + 2) === "SET") ||
            (u === "DELETE" && wordUpperAt(tokens, i + 1) === "FROM") ||
            (u === "INSERT" && wordUpperAt(tokens, i + 1) === "INTO");
          if (isObviousDmlStmt) {
            return false;
          }
          const isOnAction = (u === "UPDATE" || u === "DELETE") && prevUpper === "ON";
          const isMemberName =
            (prevTok?.type === "SYMBOL" && prevTok.value === ".") ||
            ALTER_CASE2_NAME_PRECEDING_WORDS.has(prevUpper) ||
            (isWord(prevTok) &&
              (wordUpperAt(tokens, i - 2) === "CHANGE" ||
                (wordUpperAt(tokens, i - 2) === "COLUMN" && wordUpperAt(tokens, i - 3) === "CHANGE")));
          if (!isOnAction && !isMemberName) {
            return false;
          }
        }
      }
    }
  }

  return false;
}

function isTargetWord(token: Token | undefined, targetSet: Set<string>): boolean {
  if (!isWord(token)) return false;
  const upper = token.value.toUpperCase();
  if (!targetSet.has(upper)) return false;
  if (QUOTABLE_DDL_TARGET_KEYWORDS.has(upper) && token.type !== "KEYWORD") {
    return false;
  }
  return true;
}

function isExactTargetWord(token: Token | undefined, expected: string): boolean {
  if (!isWord(token) || token.value.toUpperCase() !== expected) return false;
  if (QUOTABLE_DDL_TARGET_KEYWORDS.has(expected) && token.type !== "KEYWORD") {
    return false;
  }
  return true;
}

// Matches MySQL `ON UPDATE CURRENT_TIMESTAMP` and FK `ON DELETE|UPDATE <action>`.
function isColumnOnActionClause(tokens: Token[], onPos: number): boolean {
  if (tokens[onPos]?.type !== "KEYWORD" || tokens[onPos].value.toUpperCase() !== "ON") {
    return false;
  }
  const onTarget = tokens[onPos + 1];
  if (!onTarget || onTarget.type !== "KEYWORD") return false;
  const onWord = onTarget.value.toUpperCase();
  const afterOnWord = wordUpperAt(tokens, onPos + 2);
  return (
    (onWord === "UPDATE" && (afterOnWord === "CURRENT_TIMESTAMP" || ON_DELETE_ACTION_WORDS.has(afterOnWord))) ||
    (onWord === "DELETE" && ON_DELETE_ACTION_WORDS.has(afterOnWord))
  );
}

function findMatchingCloseParen(tokens: Token[], openParenPos: number, maxScan = 64): number {
  let depth = 1;
  const limit = Math.min(tokens.length, openParenPos + 1 + maxScan);
  for (let i = openParenPos + 1; i < limit; i++) {
    const tok = tokens[i];
    if (tok.type === "SYMBOL") {
      if (tok.value === ";") return -1;
      if (tok.value === "(") {
        depth++;
      } else if (tok.value === ")") {
        depth--;
        if (depth === 0) return i;
      }
    }
  }
  return -1;
}

function hasDisallowedAfterCloseParen(tokens: Token[], closePos: number): boolean {
  const afterClose = tokens[closePos + 1];
  if (!afterClose) return false;
  if (afterClose.type === "SYMBOL" && (afterClose.value === "," || afterClose.value === ")")) {
    return true;
  }
  if (afterClose.type === "KEYWORD") {
    return COLUMN_ONLY_AFTER_KEYWORDS.has(afterClose.value.toUpperCase());
  }
  if (afterClose.type === "IDENTIFIER") {
    return COLUMN_ONLY_AFTER_IDENTIFIERS.has(afterClose.value.toUpperCase());
  }
  return false;
}

function looksLikeCreateParenBody(
  tokens: Token[],
  openParenPos: number,
  targetUpper: string,
): boolean {
  const closePos = findMatchingCloseParen(tokens, openParenPos, 64);
  if (closePos >= 0) {
    if (hasDisallowedAfterCloseParen(tokens, closePos)) return false;
    if (targetUpper === "VIEW" && wordUpperAt(tokens, closePos + 1) !== "AS") {
      return false;
    }
  }

  const tok2 = tokens[openParenPos + 1];
  const tok3 = tokens[openParenPos + 2];

  if (targetUpper === "TABLE") {
    if (!tok2) return false;
    if (tok2.type === "SYMBOL" && tok2.value === ")") {
      return true;
    }
    if (!isWord(tok2)) return false;
    const u2 = tok2.value.toUpperCase();
    const u3 = wordUpperAt(tokens, openParenPos + 2);

    if ((u2 === "PRIMARY" || u2 === "FOREIGN") && u3 === "KEY") return true;
    if (
      (u2 === "UNIQUE" || u2 === "CHECK" || u2 === "INDEX" || u2 === "KEY") &&
      ((tok3?.type === "SYMBOL" && tok3.value === "(") || isWord(tok3))
    ) {
      return true;
    }
    if ((u2 === "CONSTRAINT" || u2 === "LIKE") && isWord(tok3)) return true;

    if (!isWord(tok3)) return false;
    if (SQL_EXPRESSION_DISALLOWED_WORDS.has(u3)) return false;
    if (tok3.type === "KEYWORD" && COLUMN_MODIFIER_KEYWORDS.has(u3)) return false;
    if (
      tok2.type === "KEYWORD" &&
      u2 === "NOT" &&
      !SQL_TYPE_KEYWORDS.has(u3) &&
      !EXTRA_SQL_TYPE_WORDS.has(u3)
    ) {
      return false;
    }
    const tok4 = tokens[openParenPos + 3];
    if (tok4 && isWord(tok4)) {
      const u4 = tok4.value.toUpperCase();
      if (SQL_EXPRESSION_DISALLOWED_WORDS.has(u4) && u4 !== "COLLATE" && u4 !== "AS") {
        return false;
      }
    }
    return true;
  }

  if (!tok2) return false;
  if (tok2.type === "SYMBOL" && tok2.value === ")") return true;
  if (!isWord(tok2)) return false;
  if (tok3?.type === "SYMBOL") {
    if (targetUpper === "VIEW") {
      return tok3.value === "," || tok3.value === ")";
    }
    if (
      tok3.value === ">" ||
      tok3.value === "<" ||
      tok3.value === "!" ||
      tok3.value === "+" ||
      tok3.value === "-" ||
      tok3.value === "*" ||
      tok3.value === "/" ||
      tok3.value === "%"
    ) {
      return false;
    }
  }
  return true;
}

function isValidCommentOptionContinuation(
  tokens: Token[],
  commentPos: number,
  allowCommaAlter: boolean,
): boolean {
  let litPos = commentPos + 1;
  if (tokens[litPos]?.type === "SYMBOL" && tokens[litPos].value === "=") {
    litPos++;
  }
  const lit = tokens[litPos];
  if (!lit || lit.type !== "LITERAL" || !lit.value.startsWith("'")) {
    return false;
  }
  const afterLit = tokens[litPos + 1];
  if (!afterLit) return true;
  if (afterLit.type === "SYMBOL") {
    if (afterLit.value === ";") return true;
    if (afterLit.value === ")") return false;
    if (afterLit.value === ",") {
      return allowCommaAlter && ALTER_AFTER_COMMENT_COMMA_WORDS.has(wordUpperAt(tokens, litPos + 2));
    }
    return false;
  }
  return true;
}

function isValidAlterAction(
  tokens: Token[],
  afterPos: number,
  targetUpper: string,
): boolean {
  const afterTok = tokens[afterPos];
  if (!isWord(afterTok)) return false;
  const afterUpper = afterTok.value.toUpperCase();
  if (!ALTER_AFTER_DISALLOWED_NAME_WORDS.has(afterUpper)) return false;
  const after2Upper = wordUpperAt(tokens, afterPos + 1);

  if (afterUpper === "DEFAULT") {
    return after2Upper === "CHARACTER" || after2Upper === "CHARSET" || after2Upper === "COLLATE";
  }
  if (afterUpper === "COMMENT") {
    return isValidCommentOptionContinuation(tokens, afterPos, true);
  }
  if (afterUpper === "UPDATE") {
    return targetUpper === "EXTENSION" && !isColumnOnActionClause(tokens, afterPos - 1);
  }
  if (afterUpper === "ON") {
    return ALTER_ON_TARGET_WORDS.has(targetUpper) && isWord(tokens[afterPos + 1]) && !isColumnOnActionClause(tokens, afterPos);
  }
  if (afterUpper === "WITH") {
    if (after2Upper === "TIME" && wordUpperAt(tokens, afterPos + 2) === "ZONE") return false;
    if (tokens[afterPos + 1]?.type === "SYMBOL" && tokens[afterPos + 1].value === "(") {
      const closePos = findMatchingCloseParen(tokens, afterPos + 1, 64);
      if (closePos >= 0 && hasDisallowedAfterCloseParen(tokens, closePos)) return false;
    }
    return true;
  }
  if (afterUpper === "CHARACTER") {
    return after2Upper === "SET";
  }
  if (afterUpper === "NO") {
    return isWord(tokens[afterPos + 1]);
  }
  return true;
}

function isValidCommaObjectList(
  tokens: Token[],
  commaPos: number,
  targetUpper: string,
  kind: "DROP" | "CREATE",
  allowNextStmtCheck: boolean,
): boolean {
  const allowHost = targetUpper === "USER" || targetUpper === "ROLE";
  let cursor = commaPos;
  const MAX_ITEMS = 32;

  for (let count = 0; count < MAX_ITEMS; count++) {
    if (tokens[cursor]?.type !== "SYMBOL" || tokens[cursor].value !== ",") return false;
    cursor++;

    const itemTok = tokens[cursor];
    if (!itemTok) return false;
    if (allowHost && itemTok.type === "LITERAL" && itemTok.value.startsWith("'")) {
      cursor++;
    } else if (isWord(itemTok)) {
      cursor++;
      for (let dots = 0; dots < 2; dots++) {
        if (tokens[cursor]?.type === "SYMBOL" && tokens[cursor].value === "." && isWord(tokens[cursor + 1])) {
          cursor += 2;
        } else {
          break;
        }
      }
    } else {
      return false;
    }

    const maybeHost = tokens[cursor];
    if (
      allowHost &&
      maybeHost &&
      ((maybeHost.type === "LITERAL" && maybeHost.value.startsWith("'")) ||
        (maybeHost.type === "IDENTIFIER" &&
          !SQL_EXPRESSION_DISALLOWED_WORDS.has(maybeHost.value.toUpperCase()) &&
          !EXTRA_SQL_TYPE_WORDS.has(maybeHost.value.toUpperCase()) &&
          !EXTRA_COLUMN_MODIFIER_WORDS.has(maybeHost.value.toUpperCase())))
    ) {
      const afterHost = tokens[cursor + 1];
      const afterHostUpper = wordUpperAt(tokens, cursor + 1);
      if (
        !afterHost ||
        (afterHost.type === "SYMBOL" && (afterHost.value === ";" || afterHost.value === ",")) ||
        (kind === "DROP" && (afterHostUpper === "CASCADE" || afterHostUpper === "RESTRICT")) ||
        (kind === "CREATE" && CREATE_USER_AFTER_COMMA_WORDS.has(afterHostUpper)) ||
        (allowNextStmtCheck && isRecoveryStatementStartInternal(tokens, cursor + 1, false))
      ) {
        cursor++;
      }
    }

    const next = tokens[cursor];
    if (!next) return true;
    if (next.type === "SYMBOL") {
      if (next.value === ";") return true;
      if (next.value === ",") continue;
      if (kind === "DROP" && next.value === "(" && DROP_PAREN_TARGET_WORDS.has(targetUpper)) {
        const innerTok = tokens[cursor + 1];
        if (!innerTok || (innerTok.type !== "SYMBOL" && !isWord(innerTok)) || (innerTok.type === "SYMBOL" && innerTok.value !== ")")) {
          return false;
        }
        const closePos = findMatchingCloseParen(tokens, cursor, 64);
        if (closePos < 0) return false;
        cursor = closePos + 1;
        const afterSig = tokens[cursor];
        if (!afterSig) return true;
        if (afterSig.type === "SYMBOL" && afterSig.value === ";") return true;
        if (afterSig.type === "SYMBOL" && afterSig.value === ",") continue;
        const afterSigUpper = wordUpperAt(tokens, cursor);
        if (afterSigUpper === "CASCADE" || afterSigUpper === "RESTRICT") return true;
        return allowNextStmtCheck && isRecoveryStatementStartInternal(tokens, cursor, false);
      }
      return false;
    }
    const nextUpper = wordUpperAt(tokens, cursor);
    if (kind === "DROP" && (nextUpper === "CASCADE" || nextUpper === "RESTRICT")) return true;
    if (kind === "CREATE" && CREATE_USER_AFTER_COMMA_WORDS.has(nextUpper)) return true;
    return allowNextStmtCheck && isRecoveryStatementStartInternal(tokens, cursor, false);
  }
  return false;
}

function isValidDropContinuation(
  tokens: Token[],
  namePos: number,
  targetUpper: string,
  allowNextStmtCheck: boolean,
): boolean {
  const afterTok = tokens[namePos + 1];
  if (!afterTok) return true;
  const afterUpper = wordUpperAt(tokens, namePos + 1);

  if (afterTok.type === "SYMBOL") {
    if (afterTok.value === ";") return true;
    if (afterTok.value === ".") return isWord(tokens[namePos + 2]);
    if (afterTok.value === ",") {
      return isValidCommaObjectList(tokens, namePos + 1, targetUpper, "DROP", allowNextStmtCheck);
    }
    if (afterTok.value === "(" && DROP_PAREN_TARGET_WORDS.has(targetUpper)) {
      const innerTok = tokens[namePos + 2];
      if (!innerTok || (innerTok.type !== "SYMBOL" && !isWord(innerTok)) || (innerTok.type === "SYMBOL" && innerTok.value !== ")")) {
        return false;
      }
      const closePos = findMatchingCloseParen(tokens, namePos + 1, 64);
      if (closePos < 0) return false;
      const afterSig = tokens[closePos + 1];
      if (!afterSig) return true;
      if (afterSig.type === "SYMBOL") {
        if (afterSig.value === ";") return true;
        if (afterSig.value === ",") {
          return isValidCommaObjectList(tokens, closePos + 1, targetUpper, "DROP", allowNextStmtCheck);
        }
        return false;
      }
      const afterSigUpper = wordUpperAt(tokens, closePos + 1);
      if (afterSigUpper === "CASCADE" || afterSigUpper === "RESTRICT") return true;
      return allowNextStmtCheck && isRecoveryStatementStartInternal(tokens, closePos + 1, false);
    }
    return false;
  }

  if (afterUpper === "CASCADE" || afterUpper === "RESTRICT") return true;

  if (afterUpper === "ON" && DROP_ON_TARGET_WORDS.has(targetUpper)) {
    return isWord(tokens[namePos + 2]) && !isColumnOnActionClause(tokens, namePos + 1);
  }

  if (
    targetUpper === "DATABASE" &&
    afterUpper === "WITH" &&
    tokens[namePos + 2]?.type === "SYMBOL" &&
    tokens[namePos + 2].value === "("
  ) {
    return true;
  }
  if (targetUpper === "TABLESPACE" && afterUpper === "ENGINE") {
    return true;
  }

  if (
    (targetUpper === "USER" || targetUpper === "ROLE") &&
    ((afterTok.type === "LITERAL" && afterTok.value.startsWith("'")) ||
      (afterTok.type === "IDENTIFIER" &&
        !SQL_EXPRESSION_DISALLOWED_WORDS.has(afterUpper) &&
        !EXTRA_SQL_TYPE_WORDS.has(afterUpper) &&
        !EXTRA_COLUMN_MODIFIER_WORDS.has(afterUpper)))
  ) {
    const afterHost = tokens[namePos + 2];
    if (!afterHost) return true;
    if (afterHost.type === "SYMBOL") {
      if (afterHost.value === ";") return true;
      if (afterHost.value === ",") {
        return isValidCommaObjectList(tokens, namePos + 2, targetUpper, "DROP", allowNextStmtCheck);
      }
      return false;
    }
    const afterHostUpper = wordUpperAt(tokens, namePos + 2);
    if (afterHostUpper === "CASCADE" || afterHostUpper === "RESTRICT") return true;
    return allowNextStmtCheck && isRecoveryStatementStartInternal(tokens, namePos + 2, false);
  }

  return allowNextStmtCheck && isRecoveryStatementStartInternal(tokens, namePos + 1, false);
}

type DdlNameKind = "CREATE" | "ALTER" | "DROP" | "INSERT_INTO" | "INSERT_IGNORE";

function isValidDdlObjectName(
  tokens: Token[],
  namePos: number,
  kind: DdlNameKind,
  targetUpper: string,
  allowNextStmtCheck: boolean,
): boolean {
  const nameTok = tokens[namePos];
  if (!isWord(nameTok)) return false;
  const nameUpper = nameTok.value.toUpperCase();
  const afterTok = tokens[namePos + 1];
  const afterUpper = wordUpperAt(tokens, namePos + 1);

  if (kind === "CREATE" && targetUpper === "INDEX" && nameTok.type === "KEYWORD" && nameUpper === "ON") {
    if (!isWord(afterTok)) return false;
    const afterAfter = tokens[namePos + 2];
    if (
      afterTok.type === "KEYWORD" &&
      (afterUpper === "DELETE" || afterUpper === "UPDATE") &&
      !(afterAfter?.type === "SYMBOL" && (afterAfter.value === "(" || afterAfter.value === "."))
    ) {
      return false;
    }
    return true;
  }

  if (kind === "INSERT_IGNORE" && nameTok.type === "KEYWORD" && nameUpper === "INTO") {
    return isValidDdlObjectName(tokens, namePos + 1, "INSERT_INTO", "", allowNextStmtCheck);
  }

  // Reject impossible continuations right after any DDL object name across all kinds:
  // numeric literals (`drop event SRID 4326`), closing parens (`drop user INT4)`),
  // and column-only constraint keywords (`create user my_mod NOT NULL`).
  if (afterTok?.type === "LITERAL" && !afterTok.value.startsWith("'")) {
    return false;
  }
  if (afterTok?.type === "SYMBOL" && afterTok.value === ")") {
    return false;
  }
  if (afterTok?.type === "KEYWORD" && (COLUMN_ONLY_AFTER_KEYWORDS.has(afterUpper) || afterUpper === "IS")) {
    return false;
  }
  if (afterTok?.type === "IDENTIFIER" && COLUMN_ONLY_AFTER_IDENTIFIERS.has(afterUpper)) {
    return false;
  }

  if (nameTok.type === "KEYWORD" && nameUpper === "COMMENT" && afterTok?.type === "LITERAL" && afterTok.value.startsWith("'")) {
    return false;
  }

  if (nameUpper === "CHARACTER" && afterUpper === "SET") {
    return false;
  }
  if (
    (nameUpper === "USE" || nameUpper === "FORCE" || nameUpper === "IGNORE") &&
    (afterUpper === "INDEX" || afterUpper === "KEY")
  ) {
    return false;
  }
  if ((nameUpper === "ORDER" || nameUpper === "GROUP") && afterUpper === "BY") {
    return false;
  }

  if (kind === "DROP") {
    return isValidDropContinuation(tokens, namePos, targetUpper, allowNextStmtCheck);
  }

  // Reject `,` immediately after object names for ALTER/INSERT and non-USER/ROLE CREATE
  // (or USER/ROLE CREATE without a valid comma-separated user/role list).
  if (afterTok?.type === "SYMBOL" && afterTok.value === ",") {
    if (kind === "CREATE" && (targetUpper === "USER" || targetUpper === "ROLE")) {
      return isValidCommaObjectList(tokens, namePos + 1, targetUpper, "CREATE", allowNextStmtCheck);
    }
    return false;
  }

  // Reject inline column modifiers (`COMMENT '...'`, `DEFAULT <val>`,
  // `ON UPDATE CURRENT_TIMESTAMP`, `ON DELETE|UPDATE <action>`) after any object name.
  if (afterTok?.type === "KEYWORD" && afterUpper === "COMMENT") {
    if (
      (kind !== "CREATE" && kind !== "ALTER") ||
      !isValidCommentOptionContinuation(tokens, namePos + 1, kind === "ALTER")
    ) {
      return false;
    }
  }
  if (afterTok?.type === "KEYWORD" && afterUpper === "DEFAULT") {
    const after2Upper = wordUpperAt(tokens, namePos + 2);
    if (kind === "ALTER") {
      if (after2Upper !== "CHARACTER" && after2Upper !== "CHARSET" && after2Upper !== "COLLATE") {
        return false;
      }
    } else if (kind === "INSERT_INTO") {
      if (after2Upper !== "VALUES") return false;
    } else if (kind === "CREATE") {
      if (
        after2Upper !== "ROLE" &&
        after2Upper !== "CHARACTER" &&
        after2Upper !== "CHARSET" &&
        after2Upper !== "COLLATE" &&
        after2Upper !== "TABLESPACE"
      ) {
        return false;
      }
    } else {
      return false;
    }
  }
  if (afterTok?.type === "KEYWORD" && afterUpper === "ON" && isColumnOnActionClause(tokens, namePos + 1)) {
    return false;
  }

  const isRestrictedName =
    SQL_EXPRESSION_DISALLOWED_WORDS.has(nameUpper) ||
    EXTRA_COLUMN_MODIFIER_WORDS.has(nameUpper) ||
    EXTRA_SQL_TYPE_WORDS.has(nameUpper) ||
    (nameTok.type === "KEYWORD" &&
      (COLUMN_MODIFIER_KEYWORDS.has(nameUpper) ||
        SQL_TYPE_KEYWORDS.has(nameUpper) ||
        nameUpper === "CONSTRAINT"));

  if (!isRestrictedName && afterTok?.type === "SYMBOL" && afterTok.value === "(") {
    if (kind === "CREATE") {
      if (!CREATE_PAREN_TARGET_WORDS.has(targetUpper)) return false;
      const closePos = findMatchingCloseParen(tokens, namePos + 1, 64);
      if (closePos >= 0 && hasDisallowedAfterCloseParen(tokens, closePos)) return false;
    } else if (kind === "ALTER") {
      if (!DROP_PAREN_TARGET_WORDS.has(targetUpper)) return false;
      const closePos = findMatchingCloseParen(tokens, namePos + 1, 64);
      if (closePos >= 0 && hasDisallowedAfterCloseParen(tokens, closePos)) return false;
    }
  }

  if (isRestrictedName) {
    if (kind === "CREATE") {
      if (afterTok?.type === "SYMBOL") {
        if (afterTok.value === ".") return isWord(tokens[namePos + 2]);
        if (afterTok.value === ";") return CREATE_SEMI_TARGET_WORDS.has(targetUpper);
        if (afterTok.value === "(" && CREATE_PAREN_TARGET_WORDS.has(targetUpper)) {
          return looksLikeCreateParenBody(tokens, namePos + 1, targetUpper);
        }
        return false;
      }
      if (afterTok?.type === "KEYWORD" && afterUpper === "ON" && targetUpper === "INDEX") {
        return isWord(tokens[namePos + 2]);
      }
      if (
        afterUpper === "AS" &&
        (targetUpper === "VIEW" || targetUpper === "TABLE" || targetUpper === "TYPE" || targetUpper === "DOMAIN")
      ) {
        return true;
      }
      if (
        targetUpper === "TABLE" &&
        ((afterUpper === "LIKE" && isWord(tokens[namePos + 2])) ||
          (afterUpper === "PARTITION" && wordUpperAt(tokens, namePos + 2) === "OF"))
      ) {
        return true;
      }
      return false;
    }
    if (kind === "ALTER") {
      if (afterTok?.type === "SYMBOL" && afterTok.value === ".") {
        return isWord(tokens[namePos + 2]);
      }
      return isValidAlterAction(tokens, namePos + 1, targetUpper);
    }
    if (kind === "INSERT_INTO") {
      if (afterTok?.type === "SYMBOL") {
        if (afterTok.value === ".") return isWord(tokens[namePos + 2]);
        if (afterTok.value === "(") {
          const closePos = findMatchingCloseParen(tokens, namePos + 1, 64);
          if (closePos >= 0 && hasDisallowedAfterCloseParen(tokens, closePos)) return false;
          const innerTok = tokens[namePos + 2];
          if (!isWord(innerTok)) return false;
          const innerNext = tokens[namePos + 3];
          if (innerNext?.type === "SYMBOL" && innerNext.value !== "," && innerNext.value !== ")") {
            return false;
          }
          return true;
        }
        return false;
      }
      if (afterUpper === "VALUES" || afterUpper === "SELECT" || afterUpper === "TABLE") {
        return true;
      }
      if (afterUpper === "DEFAULT") {
        return wordUpperAt(tokens, namePos + 2) === "VALUES";
      }
      if (afterUpper === "SET") {
        return isWord(tokens[namePos + 2]) && tokens[namePos + 3]?.type === "SYMBOL" && tokens[namePos + 3].value === "=";
      }
      return false;
    }
    return false;
  }

  return true;
}

interface ParsedDdlHeader {
  targetUpper: string;
  namePos: number;
  hasPrefixOrClause: boolean;
}

function parseCreateHeader(tokens: Token[], position: number): ParsedDdlHeader | null {
  let targetPos = position + 1;
  if (wordUpperAt(tokens, targetPos) === "OR") {
    if (wordUpperAt(tokens, targetPos + 1) !== "REPLACE") return null;
    targetPos += 2;
  }

  const tok = tokens[targetPos];
  if (!isWord(tok)) return null;
  const upper = tok.value.toUpperCase();

  // Handle SQL prefix modifiers strictly (`GLOBAL/LOCAL TEMP[ORARY] TABLE/VIEW/SEQUENCE`,
  // `UNLOGGED TABLE/SEQUENCE`, `UNIQUE/FULLTEXT/SPATIAL INDEX`, `MATERIALIZED/RECURSIVE VIEW`).
  if (upper === "GLOBAL" || upper === "LOCAL") {
    const tempWord = wordUpperAt(tokens, targetPos + 1);
    if (tempWord !== "TEMPORARY" && tempWord !== "TEMP") return null;
    targetPos += 1;
  }
  const modUpper = wordUpperAt(tokens, targetPos);
  if (modUpper === "TEMPORARY" || modUpper === "TEMP") {
    const nextTok = tokens[targetPos + 1];
    if (
      !isExactTargetWord(nextTok, "TABLE") &&
      !isExactTargetWord(nextTok, "VIEW") &&
      !isExactTargetWord(nextTok, "SEQUENCE")
    ) {
      return null;
    }
    targetPos += 1;
  } else if (modUpper === "UNLOGGED") {
    const nextTok = tokens[targetPos + 1];
    if (!isExactTargetWord(nextTok, "TABLE") && !isExactTargetWord(nextTok, "SEQUENCE")) {
      return null;
    }
    targetPos += 1;
  } else if (modUpper === "UNIQUE" || modUpper === "FULLTEXT" || modUpper === "SPATIAL") {
    if (modUpper === "UNIQUE" && tokens[targetPos]?.type !== "KEYWORD") return null;
    if (!isExactTargetWord(tokens[targetPos + 1], "INDEX")) return null;
    targetPos += 1;
  } else if (modUpper === "MATERIALIZED" || modUpper === "RECURSIVE") {
    if (!isExactTargetWord(tokens[targetPos + 1], "VIEW")) return null;
    targetPos += 1;
  }

  const finalTarget = tokens[targetPos];
  if (!isTargetWord(finalTarget, CREATE_DIRECT_TARGET_WORDS)) return null;
  const targetUpper = finalTarget.value.toUpperCase();
  let namePos = targetPos + 1;
  let hasPrefixOrClause = targetPos > position + 1;
  if (targetUpper === "INDEX" && wordUpperAt(tokens, namePos) === "CONCURRENTLY") {
    namePos++;
    hasPrefixOrClause = true;
  }
  if (
    wordUpperAt(tokens, namePos) === "IF" &&
    wordUpperAt(tokens, namePos + 1) === "NOT" &&
    wordUpperAt(tokens, namePos + 2) === "EXISTS"
  ) {
    namePos += 3;
    hasPrefixOrClause = true;
  }
  return { targetUpper, namePos, hasPrefixOrClause };
}

function isCreateStatementAt(tokens: Token[], position: number, allowNextStmtCheck: boolean): boolean {
  if (isPrecededByQueryOrQualifier(tokens, position)) return false;
  const header = parseCreateHeader(tokens, position);
  if (!header) return false;
  return isValidDdlObjectName(tokens, header.namePos, "CREATE", header.targetUpper, allowNextStmtCheck);
}

type ParsedAlterHeader =
  | { kind: "SPECIAL" }
  | { kind: "OBJECT"; targetUpper: string; namePos: number };

function parseAlterHeader(tokens: Token[], position: number): ParsedAlterHeader | null {
  let targetPos = position + 1;
  const tok = tokens[targetPos];
  if (!isWord(tok)) return null;
  const upper = tok.value.toUpperCase();

  if (upper === "DEFAULT") {
    if (tok.type !== "KEYWORD") return null;
    return wordUpperAt(tokens, targetPos + 1) === "PRIVILEGES" &&
      ALTER_DEFAULT_PRIV_NEXT_WORDS.has(wordUpperAt(tokens, targetPos + 2))
      ? { kind: "SPECIAL" }
      : null;
  }
  if (upper === "SYSTEM") {
    const action = wordUpperAt(tokens, targetPos + 1);
    return (action === "SET" || action === "RESET") && isWord(tokens[targetPos + 2])
      ? { kind: "SPECIAL" }
      : null;
  }
  if (upper === "MATERIALIZED") {
    if (!isExactTargetWord(tokens[targetPos + 1], "VIEW")) return null;
    targetPos += 1;
  }

  const finalTarget = tokens[targetPos];
  if (!isTargetWord(finalTarget, DDL_OBJECT_TARGET_WORDS)) return null;
  let namePos = targetPos + 1;
  if (wordUpperAt(tokens, namePos) === "IF" && wordUpperAt(tokens, namePos + 1) === "EXISTS") {
    namePos += 2;
  }
  return { kind: "OBJECT", targetUpper: finalTarget.value.toUpperCase(), namePos };
}

function isAlterStatementAt(tokens: Token[], position: number, allowNextStmtCheck: boolean): boolean {
  if (isPrecededByQueryOrQualifier(tokens, position)) return false;
  const header = parseAlterHeader(tokens, position);
  if (!header) return false;
  if (header.kind === "SPECIAL") return true;
  return isValidDdlObjectName(tokens, header.namePos, "ALTER", header.targetUpper, allowNextStmtCheck);
}

function isRoleGrantTerminator(
  tokens: Token[],
  index: number,
  allowNextStmtCheck: boolean,
): boolean {
  const tok = tokens[index];
  if (!tok) return true;
  if (tok.type === "SYMBOL") return tok.value === ";";
  const upper = wordUpperAt(tokens, index);
  if (upper === "WITH") {
    return ROLE_GRANT_WITH_NEXT_WORDS.has(wordUpperAt(tokens, index + 1));
  }
  if (upper === "GRANTED") {
    return wordUpperAt(tokens, index + 1) === "BY";
  }
  if (upper === "IDENTIFIED") {
    const next = wordUpperAt(tokens, index + 1);
    return next === "BY" || next === "WITH";
  }
  if (upper === "CASCADE" || upper === "RESTRICT") {
    const after = tokens[index + 1];
    if (!after) return true;
    if (after.type === "SYMBOL") return after.value === ";";
    return allowNextStmtCheck && isRecoveryStatementStartInternal(tokens, index + 1, false);
  }
  return allowNextStmtCheck && isRecoveryStatementStartInternal(tokens, index, false);
}

function isValidGranteeToken(token: Token | undefined): boolean {
  if (!token) return false;
  if (token.type === "LITERAL") return token.value.startsWith("'");
  return (
    token.type === "IDENTIFIER" &&
    !SQL_EXPRESSION_DISALLOWED_WORDS.has(token.value.toUpperCase())
  );
}

// Consumes one grantee (`user`, `'user'`, or MySQL `user@host` / `'user'@'%'` where `@`
// is skipped by the tokenizer) and returns the index immediately after it, or -1 if invalid.
function consumeRoleGrantee(
  tokens: Token[],
  index: number,
  allowNextStmtCheck: boolean,
): number {
  if (!isValidGranteeToken(tokens[index])) return -1;
  let next = index + 1;
  if (isRoleGrantTerminator(tokens, next, allowNextStmtCheck)) {
    return next;
  }
  const host = tokens[next];
  if (
    host &&
    ((host.type === "IDENTIFIER" &&
      !SQL_EXPRESSION_DISALLOWED_WORDS.has(host.value.toUpperCase()) &&
      host.value.toUpperCase() !== "ORDER" &&
      host.value.toUpperCase() !== "GROUP") ||
      (host.type === "LITERAL" && host.value.startsWith("'")))
  ) {
    const afterHost = tokens[next + 1];
    if (
      isRoleGrantTerminator(tokens, next + 1, allowNextStmtCheck) ||
      (afterHost?.type === "SYMBOL" && afterHost.value === ",")
    ) {
      next++;
    }
  }
  return next;
}

function hasValidRoleGranteeList(
  tokens: Token[],
  startIndex: number,
  allowNextStmtCheck: boolean,
): boolean {
  let cursor = consumeRoleGrantee(tokens, startIndex, allowNextStmtCheck);
  if (cursor < 0) return false;

  const MAX_GRANTEES = 64;
  for (let count = 1; count < MAX_GRANTEES; count++) {
    if (isRoleGrantTerminator(tokens, cursor, allowNextStmtCheck)) return true;
    const sep = tokens[cursor];
    if (sep?.type !== "SYMBOL" || sep.value !== ",") return false;
    cursor = consumeRoleGrantee(tokens, cursor + 1, allowNextStmtCheck);
    if (cursor < 0) return false;
  }
  return isRoleGrantTerminator(tokens, cursor, allowNextStmtCheck);
}

function consumePrivilegeColumnList(
  tokens: Token[],
  openParenIndex: number,
  budget: { remaining: number },
): number {
  let cursor = openParenIndex + 1;
  if (--budget.remaining < 0) return -1;
  if (!isWord(tokens[cursor])) return -1;
  cursor++;

  const MAX_COLS = 32;
  for (let count = 1; count < MAX_COLS; count++) {
    if (--budget.remaining < 0) return -1;
    const tok = tokens[cursor];
    if (!tok || tok.type !== "SYMBOL") return -1;
    if (tok.value === ")") return cursor + 1;
    if (tok.value !== ",") return -1;
    cursor++;
    if (--budget.remaining < 0) return -1;
    if (!isWord(tokens[cursor])) return -1;
    cursor++;
  }
  const closeTok = tokens[cursor];
  return closeTok?.type === "SYMBOL" && closeTok.value === ")" ? cursor + 1 : -1;
}

function consumePrivilegeItem(
  tokens: Token[],
  index: number,
  budget: { remaining: number },
): { next: number; allowsDirectTarget: boolean } | null {
  const tok = tokens[index];
  if (!isWord(tok)) return null;
  if (--budget.remaining < 0) return null;

  const w1 = tok.value.toUpperCase();
  let cursor = index + 1;

  if (w1 === "ALL") {
    if (wordUpperAt(tokens, cursor) === "PRIVILEGES") {
      cursor++;
      if (--budget.remaining < 0) return null;
    }
    if (tokens[cursor]?.type === "SYMBOL" && tokens[cursor].value === "(") {
      const afterCols = consumePrivilegeColumnList(tokens, cursor, budget);
      if (afterCols < 0) return null;
      return { next: afterCols, allowsDirectTarget: false };
    }
    return { next: cursor, allowsDirectTarget: true };
  }

  if (w1 === "GRANT") {
    if (wordUpperAt(tokens, cursor) !== "OPTION") return null;
    if (--budget.remaining < 0) return null;
    return { next: cursor + 1, allowsDirectTarget: true };
  }

  const w2 = wordUpperAt(tokens, cursor);
  if (w1 === "CREATE" && w2 === "TEMPORARY" && wordUpperAt(tokens, cursor + 1) === "TABLES") {
    budget.remaining -= 2;
    if (budget.remaining < 0) return null;
    return { next: cursor + 2, allowsDirectTarget: true };
  }
  if (
    (w1 === "CREATE" || w1 === "ALTER" || w1 === "DROP" || w1 === "DELETE") &&
    GRANT_REVOKE_DDL_PRIVILEGE_SECOND_WORDS.has(w2)
  ) {
    cursor++;
    if (--budget.remaining < 0) return null;
    if (w2 === "ANY" && GRANT_REVOKE_DDL_PRIVILEGE_SECOND_WORDS.has(wordUpperAt(tokens, cursor))) {
      cursor++;
      if (--budget.remaining < 0) return null;
    }
    return { next: cursor, allowsDirectTarget: true };
  }
  if (
    (w1 === "SHOW" && (w2 === "VIEW" || w2 === "DATABASES")) ||
    (w1 === "LOCK" && w2 === "TABLES") ||
    (w1 === "REPLICATION" && (w2 === "SLAVE" || w2 === "CLIENT"))
  ) {
    if (--budget.remaining < 0) return null;
    return { next: cursor + 1, allowsDirectTarget: false };
  }

  if (!GRANT_REVOKE_SINGLE_PRIVILEGE_WORDS.has(w1)) return null;
  if (tokens[cursor]?.type === "SYMBOL" && tokens[cursor].value === "(") {
    const afterCols = consumePrivilegeColumnList(tokens, cursor, budget);
    if (afterCols < 0) return null;
    cursor = afterCols;
  }
  return { next: cursor, allowsDirectTarget: false };
}

function matchCommentOnTargetPos(tokens: Token[], position: number): number {
  const first = tokens[position];
  if (!first || first.type !== "KEYWORD" || first.value.toUpperCase() !== "COMMENT") {
    return -1;
  }
  if (isPrecededByQueryOrQualifier(tokens, position)) {
    return -1;
  }
  const second = tokens[position + 1];
  if (!second || second.type !== "KEYWORD" || second.value.toUpperCase() !== "ON") {
    return -1;
  }
  let targetPos = position + 2;
  if (wordUpperAt(tokens, targetPos) === "MATERIALIZED") {
    if (!isExactTargetWord(tokens[targetPos + 1], "VIEW")) return -1;
    targetPos += 1;
  }
  if (!isTargetWord(tokens[targetPos], COMMENT_ON_TARGET_WORDS)) {
    return -1;
  }
  const tok3 = tokens[targetPos + 1];
  if (!isWord(tok3)) return -1;
  const next3 = tok3.value.toUpperCase();
  if ((next3 === "ORDER" || next3 === "GROUP") && wordUpperAt(tokens, targetPos + 2) === "BY") {
    return -1;
  }
  if (
    SQL_EXPRESSION_DISALLOWED_WORDS.has(next3) ||
    (tok3.type === "KEYWORD" && (next3 === "IS" || next3 === "NOT"))
  ) {
    const tok4 = tokens[targetPos + 2];
    const isQualifiedOrIs =
      (tok4?.type === "SYMBOL" && tok4.value === ".") ||
      (tok4?.type === "KEYWORD" && tok4.value.toUpperCase() === "IS");
    if (!isQualifiedOrIs) return -1;
  }
  return targetPos;
}

const COMMENT_ON_SCOPED_TARGET_WORDS = new Set([
  "CONSTRAINT", "TRIGGER", "POLICY", "RULE",
]);

function hasCommentOnIsClause(tokens: Token[], targetPos: number): boolean {
  const targetUpper = wordUpperAt(tokens, targetPos);
  let cursor = consumeQualifiedWord(tokens, targetPos + 1);
  if (cursor < 0) return false;
  if (COMMENT_ON_SCOPED_TARGET_WORDS.has(targetUpper) && wordUpperAt(tokens, cursor) === "ON") {
    let onTargetPos = cursor + 1;
    if (
      targetUpper === "CONSTRAINT" &&
      wordUpperAt(tokens, onTargetPos) === "DOMAIN" &&
      isWord(tokens[onTargetPos + 1])
    ) {
      onTargetPos++;
    }
    cursor = consumeQualifiedWord(tokens, onTargetPos);
    if (cursor < 0) return false;
  }
  if (
    DROP_PAREN_TARGET_WORDS.has(targetUpper) &&
    tokens[cursor]?.type === "SYMBOL" &&
    tokens[cursor].value === "("
  ) {
    const closePos = findMatchingCloseParen(tokens, cursor, 64);
    if (closePos < 0) return false;
    cursor = closePos + 1;
  }
  const isTok = tokens[cursor];
  const valTok = tokens[cursor + 1];
  return (
    isTok?.type === "KEYWORD" &&
    isTok.value.toUpperCase() === "IS" &&
    !!valTok &&
    ((valTok.type === "LITERAL" && valTok.value.startsWith("'")) ||
      (valTok.type === "KEYWORD" && valTok.value.toUpperCase() === "NULL"))
  );
}

export function isCommentOnStatementAt(tokens: Token[], position: number): boolean {
  const targetPos = matchCommentOnTargetPos(tokens, position);
  if (targetPos < 0) return false;
  if (isPrecededByChangeColumn(tokens, position)) {
    return hasCommentOnIsClause(tokens, targetPos);
  }
  return true;
}

function isGrantOrRevokeStatementAt(
  tokens: Token[],
  position: number,
  kw: "GRANT" | "REVOKE",
  allowNextStmtCheck: boolean,
): boolean {
  if (isPrecededByQueryOrQualifier(tokens, position)) return false;

  const tok1 = tokens[position + 1];
  if (!isWord(tok1)) return false;
  const next1 = tok1.value.toUpperCase();
  const next2 = wordUpperAt(tokens, position + 2);

  // Form 1: REVOKE [GRANT|ADMIN|INHERIT|SET] OPTION FOR <priv_or_role...>
  if (
    kw === "REVOKE" &&
    REVOKE_OPTION_PREFIX_WORDS.has(next1) &&
    next2 === "OPTION" &&
    wordUpperAt(tokens, position + 3) === "FOR" &&
    isWord(tokens[position + 4])
  ) {
    return true;
  }

  // Form 2: Privilege-level GRANT/REVOKE with bounded privilege list verification
  // requiring `ON <target>` (or direct `TO`/`FROM` + valid grantee list for
  // `ALL [PRIVILEGES]`, `GRANT OPTION`, and multi-word DDL system privileges).
  const budget = { remaining: 128 };
  let privCursor = position + 1;
  let allAllowDirectTarget = true;
  let privCount = 0;
  let trailingComma = false;
  const MAX_PRIVILEGES = 32;

  while (privCount < MAX_PRIVILEGES) {
    const item = consumePrivilegeItem(tokens, privCursor, budget);
    if (!item) break;
    trailingComma = false;
    privCount++;
    if (!item.allowsDirectTarget) allAllowDirectTarget = false;
    privCursor = item.next;
    const sep = tokens[privCursor];
    if (sep?.type === "SYMBOL" && sep.value === ",") {
      privCursor++;
      trailingComma = true;
      continue;
    }
    break;
  }

  if (privCount > 0 && !trailingComma) {
    const afterPriv = tokens[privCursor];
    const afterPrivUpper = wordUpperAt(tokens, privCursor);
    if (afterPriv?.type === "KEYWORD" && afterPrivUpper === "ON") {
      const targetTok = tokens[privCursor + 1];
      if (targetTok?.type === "SYMBOL" && targetTok.value === "*") {
        return true;
      }
      if (isWord(targetTok)) {
        return !isColumnOnActionClause(tokens, privCursor);
      }
      return false;
    }
    if (
      allAllowDirectTarget &&
      (kw === "GRANT"
        ? afterPriv?.type === "KEYWORD" && afterPrivUpper === "TO"
        : afterPrivUpper === "FROM")
    ) {
      return hasValidRoleGranteeList(tokens, privCursor + 1, allowNextStmtCheck);
    }
  }

  // Form 3: Role-level GRANT <role> [, ...] TO <grantee> [, ...] / REVOKE <role> [, ...] FROM <grantee> [, ...]
  let roleCursor = position + 1;
  let roleCount = 0;
  let roleTrailingComma = false;
  const MAX_ROLES = 32;

  while (roleCount < MAX_ROLES) {
    const roleTok = tokens[roleCursor];
    if (!roleTok) break;
    const roleUpper = roleTok.value.toUpperCase();
    const validRole =
      (roleTok.type === "IDENTIFIER" && !SQL_EXPRESSION_DISALLOWED_WORDS.has(roleUpper)) ||
      roleUpper === "ALL";
    if (!validRole) break;
    roleTrailingComma = false;
    roleCount++;
    roleCursor++;
    const sep = tokens[roleCursor];
    if (sep?.type === "SYMBOL" && sep.value === ",") {
      roleCursor++;
      roleTrailingComma = true;
      continue;
    }
    break;
  }

  if (roleCount === 0 || roleTrailingComma) return false;

  const prepTok = tokens[roleCursor];
  const prepUpper = wordUpperAt(tokens, roleCursor);
  const hasTargetPreposition =
    kw === "GRANT"
      ? prepTok?.type === "KEYWORD" && prepUpper === "TO"
      : prepUpper === "FROM";
  if (!hasTargetPreposition) return false;

  return hasValidRoleGranteeList(tokens, roleCursor + 1, allowNextStmtCheck);
}

function parseDropHeader(tokens: Token[], position: number): ParsedDdlHeader | null {
  let targetPos = position + 1;
  const tok1 = tokens[targetPos];
  if (!isWord(tok1)) return null;
  const next1 = tok1.value.toUpperCase();

  if (next1 === "TEMPORARY") {
    if (!isExactTargetWord(tokens[targetPos + 1], "TABLE")) return null;
    targetPos += 1;
  } else if (next1 === "MATERIALIZED") {
    if (!isExactTargetWord(tokens[targetPos + 1], "VIEW")) return null;
    targetPos += 1;
  }

  const finalTarget = tokens[targetPos];
  if (!isTargetWord(finalTarget, DDL_OBJECT_TARGET_WORDS)) return null;
  const targetUpper = finalTarget.value.toUpperCase();
  let namePos = targetPos + 1;
  let hasPrefixOrClause = targetPos > position + 1;
  if (targetUpper === "INDEX" && wordUpperAt(tokens, namePos) === "CONCURRENTLY") {
    namePos++;
    hasPrefixOrClause = true;
  }
  if (wordUpperAt(tokens, namePos) === "IF" && wordUpperAt(tokens, namePos + 1) === "EXISTS") {
    namePos += 2;
    hasPrefixOrClause = true;
  }
  return { targetUpper, namePos, hasPrefixOrClause };
}

function isDropStatementAt(tokens: Token[], position: number, allowNextStmtCheck: boolean): boolean {
  if (isPrecededByQueryOrQualifier(tokens, position)) return false;
  const header = parseDropHeader(tokens, position);
  if (!header) return false;
  return isValidDdlObjectName(tokens, header.namePos, "DROP", header.targetUpper, allowNextStmtCheck);
}

function isInsertStatementAt(tokens: Token[], position: number, allowNextStmtCheck: boolean): boolean {
  if (isPrecededByQueryOrQualifier(tokens, position)) return false;
  const tok1 = tokens[position + 1];
  if (!isWord(tok1)) return false;
  const next1 = tok1.value.toUpperCase();

  if (tok1.type === "KEYWORD" && next1 === "INTO") {
    return isValidDdlObjectName(tokens, position + 2, "INSERT_INTO", "", allowNextStmtCheck);
  }
  if (next1 === "IGNORE") {
    return isValidDdlObjectName(tokens, position + 2, "INSERT_IGNORE", "", allowNextStmtCheck);
  }
  return false;
}

const CREATE_AS_QUERY_START_WORDS = new Set(["SELECT", "WITH", "TABLE", "VALUES"]);
const TRANSACTION_BEGIN_NEXT_WORDS = new Set([
  "TRANSACTION", "WORK", "ISOLATION", "READ", "DEFERRED", "IMMEDIATE", "EXCLUSIVE",
]);
const ALTER_SET_WORD_ARG_KEYWORDS = new Set([
  "SCHEMA", "TABLESPACE", "STORAGE", "COMPRESSION", "PUBLICATION",
]);
const ALTER_LOCK_MODES = new Set(["DEFAULT", "NONE", "SHARED", "EXCLUSIVE"]);

function isValidAlterSetActionAfterChange(tokens: Token[], setPos: number): boolean {
  const after1 = tokens[setPos + 1];
  if (!after1) return false;
  if (after1.type === "SYMBOL") {
    return after1.value === "(";
  }
  if (!isWord(after1)) return false;
  const u1 = after1.value.toUpperCase();
  const after2 = tokens[setPos + 2];
  const u2 = wordUpperAt(tokens, setPos + 2);

  // Reject standalone session/config assignments: SET <var> =|:=|TO ..., SET schema.x = ...
  if (after2?.type === "SYMBOL" && (after2.value === "=" || after2.value === "." || after2.value === ":")) {
    return false;
  }
  if (u2 === "TO") {
    return false;
  }

  if (u1 === "DEFAULT") return !!after2 && u2 !== "ROLE";
  if (u1 === "NOT") return u2 === "NULL";
  if (u1 === "DATA") return u2 === "TYPE";
  if (u1 === "ACCESS") return u2 === "METHOD";
  if (u1 === "EXPRESSION") return u2 === "AS";
  if (u1 === "GENERATED") return u2 === "ALWAYS" || u2 === "BY";
  if (u1 === "WITH") return u2 === "OIDS";
  if (u1 === "WITHOUT") return u2 === "OIDS" || u2 === "CLUSTER";
  if (u1 === "STATISTICS") return after2?.type === "LITERAL" && !after2.value.startsWith("'");
  if (u1 === "LOGGED" || u1 === "UNLOGGED") return true;
  if (ALTER_SET_WORD_ARG_KEYWORDS.has(u1)) return isWord(after2);
  return false;
}

function isValidAlterLockAction(tokens: Token[], lockPos: number): boolean {
  const after1 = tokens[lockPos + 1];
  if (after1?.type === "SYMBOL" && after1.value === "=") {
    return ALTER_LOCK_MODES.has(wordUpperAt(tokens, lockPos + 2));
  }
  const u1 = wordUpperAt(tokens, lockPos + 1);
  return ALTER_LOCK_MODES.has(u1) && wordUpperAt(tokens, lockPos + 2) !== "IN";
}

function isValidAlterWithActionAfterChange(
  tokens: Token[],
  withPos: number,
  targetUpper: string,
): boolean {
  if (targetUpper === "TABLE") return false;
  const after1 = tokens[withPos + 1];
  if (!after1) return false;
  const u1 = wordUpperAt(tokens, withPos + 1);
  if (u1 === "RECURSIVE") return false;
  if (isWord(after1)) {
    const after2 = tokens[withPos + 2];
    if (wordUpperAt(tokens, withPos + 2) === "AS") return false;
    if (after2?.type === "SYMBOL" && after2.value === "(") {
      const closePos = findMatchingCloseParen(tokens, withPos + 2, 64);
      if (closePos >= 0 && wordUpperAt(tokens, closePos + 1) === "AS") return false;
    }
  }
  return isValidAlterAction(tokens, withPos, targetUpper);
}

// Immediately after MySQL `ALTER TABLE <tbl> CHANGE [COLUMN]`, the next three tokens
// can be a legitimate `<old_col> <new_col> <type>` rename where `<old_col>` is a recovery
// keyword (e.g. `drop user INT`, `drop user my_custom_type;`, `drop function my_type(foo);`,
// `insert into my_custom_type;`, `create table INT`, `alter table INT`).
// Only treat `position` as a recovery statement start when the tokens form an unambiguous
// top-level statement that cannot be a valid `<old_col> <new_col> <type> [col_attrs]` clause.
function isUnambiguousStatementAfterChangeColumn(
  tokens: Token[],
  position: number,
  kw: string,
): boolean {
  if (kw === "COMMENT") {
    return isCommentOnStatementAt(tokens, position);
  }

  if (kw === "CREATE") {
    const header = parseCreateHeader(tokens, position);
    if (!header) return false;
    const { targetUpper, namePos, hasPrefixOrClause } = header;

    if (targetUpper === "INDEX" && tokens[namePos]?.type === "KEYWORD" && wordUpperAt(tokens, namePos) === "ON") {
      return isWord(tokens[namePos + 1]) && !isColumnOnActionClause(tokens, namePos);
    }

    const afterNamePos = consumeQualifiedWord(tokens, namePos);
    if (afterNamePos < 0) return false;
    const afterTok = tokens[afterNamePos];
    const afterUpper = wordUpperAt(tokens, afterNamePos);

    if (targetUpper === "TABLE") {
      if (afterTok?.type === "SYMBOL" && afterTok.value === "(") {
        return looksLikeCreateParenBody(tokens, afterNamePos, "TABLE");
      }
      if (afterUpper === "AS") {
        return CREATE_AS_QUERY_START_WORDS.has(wordUpperAt(tokens, afterNamePos + 1));
      }
      if (afterUpper === "LIKE" && isWord(tokens[afterNamePos + 1])) return true;
      if (afterUpper === "PARTITION" && wordUpperAt(tokens, afterNamePos + 1) === "OF") return true;
      return false;
    }

    if (targetUpper === "INDEX") {
      return (
        afterTok?.type === "KEYWORD" &&
        afterUpper === "ON" &&
        isWord(tokens[afterNamePos + 1]) &&
        !isColumnOnActionClause(tokens, afterNamePos)
      );
    }

    if (targetUpper === "VIEW") {
      let asPos = afterNamePos;
      if (afterTok?.type === "SYMBOL" && afterTok.value === "(") {
        const closePos = findMatchingCloseParen(tokens, afterNamePos, 64);
        if (closePos < 0) return false;
        asPos = closePos + 1;
      }
      return wordUpperAt(tokens, asPos) === "AS" && CREATE_AS_QUERY_START_WORDS.has(wordUpperAt(tokens, asPos + 1));
    }

    if (targetUpper === "TYPE" || targetUpper === "DOMAIN") {
      const asNext = wordUpperAt(tokens, afterNamePos + 1);
      return afterUpper === "AS" && (asNext === "ENUM" || asNext === "RANGE");
    }

    if (targetUpper === "FUNCTION" || targetUpper === "PROCEDURE") {
      if (afterTok?.type === "SYMBOL" && afterTok.value === "(") {
        const closePos = findMatchingCloseParen(tokens, afterNamePos, 64);
        if (closePos < 0) return false;
        const postSig = wordUpperAt(tokens, closePos + 1);
        if (postSig === "RETURNS" || postSig === "AS" || postSig === "LANGUAGE") {
          return true;
        }
        if (targetUpper === "PROCEDURE" && postSig === "BEGIN") {
          const afterBegin = tokens[closePos + 2];
          if (!afterBegin || (afterBegin.type === "SYMBOL" && afterBegin.value === ";")) {
            return false;
          }
          return !TRANSACTION_BEGIN_NEXT_WORDS.has(wordUpperAt(tokens, closePos + 2));
        }
      }
      return false;
    }

    return hasPrefixOrClause && isCreateStatementAt(tokens, position, false);
  }

  if (kw === "ALTER") {
    const header = parseAlterHeader(tokens, position);
    if (!header) return false;
    if (header.kind === "SPECIAL") return true;
    let afterNamePos = consumeQualifiedWord(tokens, header.namePos);
    if (afterNamePos < 0) return false;
    if (
      DROP_PAREN_TARGET_WORDS.has(header.targetUpper) &&
      tokens[afterNamePos]?.type === "SYMBOL" &&
      tokens[afterNamePos].value === "("
    ) {
      const closePos = findMatchingCloseParen(tokens, afterNamePos, 64);
      if (closePos < 0) return false;
      afterNamePos = closePos + 1;
    }
    const afterUpper = wordUpperAt(tokens, afterNamePos);
    if (afterUpper === "COMMENT" || afterUpper === "CHARACTER") return false;
    if (afterUpper === "ALTER" && isAlterStatementAt(tokens, afterNamePos, false)) return false;
    if (afterUpper === "DROP") {
      if (isDropStatementAt(tokens, afterNamePos, false)) return false;
      const dropHeader = parseDropHeader(tokens, afterNamePos);
      if (dropHeader && isWord(tokens[dropHeader.namePos])) {
        return false;
      }
    }
    if (afterUpper === "SET") {
      return isValidAlterSetActionAfterChange(tokens, afterNamePos);
    }
    if (afterUpper === "RESET") {
      return tokens[afterNamePos + 1]?.type === "SYMBOL" && tokens[afterNamePos + 1].value === "(";
    }
    if (afterUpper === "LOCK") {
      return isValidAlterLockAction(tokens, afterNamePos);
    }
    if (afterUpper === "WITH") {
      return isValidAlterWithActionAfterChange(tokens, afterNamePos, header.targetUpper);
    }
    if (afterUpper === "RENAME") {
      const after2Upper = wordUpperAt(tokens, afterNamePos + 1);
      if ((after2Upper === "TABLE" || after2Upper === "USER") && isWord(tokens[afterNamePos + 2])) {
        return false;
      }
    }
    if (afterUpper === "CLUSTER") {
      return (
        header.targetUpper === "TABLE" &&
        wordUpperAt(tokens, afterNamePos + 1) === "ON" &&
        isWord(tokens[afterNamePos + 2])
      );
    }
    if (afterUpper === "ATTACH" || afterUpper === "DETACH") {
      return header.targetUpper === "TABLE" && wordUpperAt(tokens, afterNamePos + 1) === "PARTITION";
    }
    if (afterUpper === "REFRESH") {
      return header.targetUpper === "COLLATION" && wordUpperAt(tokens, afterNamePos + 1) === "VERSION";
    }
    if (afterUpper === "CACHE") {
      const after2 = tokens[afterNamePos + 1];
      return header.targetUpper === "SEQUENCE" && after2?.type === "LITERAL" && !after2.value.startsWith("'");
    }
    if (afterUpper === "RESTART") {
      return header.targetUpper === "SEQUENCE" && wordUpperAt(tokens, afterNamePos + 1) === "WITH";
    }
    if (afterUpper === "UPDATE") {
      if (header.targetUpper !== "EXTENSION" || isColumnOnActionClause(tokens, afterNamePos - 1)) {
        return false;
      }
      const after2 = tokens[afterNamePos + 1];
      return (
        !after2 ||
        (after2.type === "SYMBOL" && after2.value === ";") ||
        (wordUpperAt(tokens, afterNamePos + 1) === "TO" && wordUpperAt(tokens, afterNamePos + 2) !== "SET")
      );
    }
    return isValidAlterAction(tokens, afterNamePos, header.targetUpper);
  }

  if (kw === "DROP") {
    const header = parseDropHeader(tokens, position);
    if (!header) return false;
    if (header.hasPrefixOrClause) {
      return isDropStatementAt(tokens, position, false);
    }
    let afterNamePos = consumeQualifiedWord(tokens, header.namePos);
    if (afterNamePos < 0) return false;
    if (
      DROP_PAREN_TARGET_WORDS.has(header.targetUpper) &&
      tokens[afterNamePos]?.type === "SYMBOL" &&
      tokens[afterNamePos].value === "("
    ) {
      const closePos = findMatchingCloseParen(tokens, afterNamePos, 64);
      if (closePos < 0) return false;
      afterNamePos = closePos + 1;
    }
    const afterUpper = wordUpperAt(tokens, afterNamePos);
    if (afterUpper === "CASCADE" || afterUpper === "RESTRICT") return true;
    if (
      afterUpper === "ON" &&
      DROP_ON_TARGET_WORDS.has(header.targetUpper) &&
      isWord(tokens[afterNamePos + 1]) &&
      !isColumnOnActionClause(tokens, afterNamePos)
    ) {
      return true;
    }
    if (
      header.targetUpper === "DATABASE" &&
      afterUpper === "WITH" &&
      tokens[afterNamePos + 1]?.type === "SYMBOL" &&
      tokens[afterNamePos + 1].value === "("
    ) {
      return true;
    }
    return header.targetUpper === "TABLESPACE" && afterUpper === "ENGINE";
  }

  if (kw === "INSERT") {
    const tok1 = tokens[position + 1];
    if (!isWord(tok1)) return false;
    const next1 = tok1.value.toUpperCase();
    let namePos: number;
    let hasIgnoreInto = false;
    if (tok1.type === "KEYWORD" && next1 === "INTO") {
      namePos = position + 2;
    } else if (next1 === "IGNORE") {
      if (tokens[position + 2]?.type === "KEYWORD" && wordUpperAt(tokens, position + 2) === "INTO") {
        namePos = position + 3;
        hasIgnoreInto = true;
      } else {
        namePos = position + 2;
      }
    } else {
      return false;
    }
    let afterNamePos = consumeQualifiedWord(tokens, namePos);
    if (afterNamePos < 0) return false;
    const isQualifiedName = afterNamePos > namePos + 1;
    const nameUpper = wordUpperAt(tokens, namePos);
    if (
      !hasIgnoreInto &&
      !isQualifiedName &&
      (SQL_TYPE_KEYWORDS.has(nameUpper) || EXTRA_SQL_TYPE_WORDS.has(nameUpper))
    ) {
      return false;
    }
    if (tokens[afterNamePos]?.type === "SYMBOL" && tokens[afterNamePos].value === "(") {
      const closePos = findMatchingCloseParen(tokens, afterNamePos, 64);
      if (closePos < 0 || !isWord(tokens[afterNamePos + 1])) return false;
      afterNamePos = closePos + 1;
    }
    const bodyUpper = wordUpperAt(tokens, afterNamePos);
    if (bodyUpper === "VALUES" || bodyUpper === "VALUE") {
      const nextBody = tokens[afterNamePos + 1];
      return (
        (nextBody?.type === "SYMBOL" && nextBody.value === "(") ||
        wordUpperAt(tokens, afterNamePos + 1) === "ROW"
      );
    }
    if (bodyUpper === "OVERRIDING") return true;
    if (bodyUpper === "DEFAULT") {
      return wordUpperAt(tokens, afterNamePos + 1) === "VALUES";
    }
    if (hasIgnoreInto && (bodyUpper === "SELECT" || bodyUpper === "TABLE")) {
      return true;
    }
    return false;
  }

  if (kw === "GRANT" || kw === "REVOKE") {
    if (!isGrantOrRevokeStatementAt(tokens, position, kw, false)) return false;
    const requiredPrep = kw === "GRANT" ? "TO" : "FROM";
    const limit = Math.min(tokens.length, position + 64);
    for (let i = position + 2; i < limit; i++) {
      const t = tokens[i];
      if (t.type === "SYMBOL" && t.value === ";") break;
      if (isWord(t)) {
        const u = t.value.toUpperCase();
        if (u === requiredPrep && isValidGranteeToken(tokens[i + 1])) {
          return true;
        }
        if (
          i > position + 2 &&
          t.type === "KEYWORD" &&
          ((u === "CREATE" && isCreateStatementAt(tokens, i, false)) ||
            (u === "ALTER" && isAlterStatementAt(tokens, i, false)) ||
            (u === "COMMENT" && matchCommentOnTargetPos(tokens, i) >= 0))
        ) {
          break;
        }
      }
    }
    return false;
  }

  return false;
}

function isRecoveryStatementStartInternal(
  tokens: Token[],
  position: number,
  allowNextStmtCheck: boolean,
): boolean {
  const first = tokens[position];
  if (!first || first.type !== "KEYWORD") return false;
  const kw = first.value.toUpperCase();
  if (isPrecededByChangeColumn(tokens, position)) {
    return isUnambiguousStatementAfterChangeColumn(tokens, position, kw);
  }
  if (kw === "CREATE") return isCreateStatementAt(tokens, position, allowNextStmtCheck);
  if (kw === "ALTER") return isAlterStatementAt(tokens, position, allowNextStmtCheck);
  if (kw === "COMMENT") return isCommentOnStatementAt(tokens, position);
  if (kw === "DROP") return isDropStatementAt(tokens, position, allowNextStmtCheck);
  if (kw === "INSERT") return isInsertStatementAt(tokens, position, allowNextStmtCheck);
  if (kw === "GRANT" || kw === "REVOKE") {
    return isGrantOrRevokeStatementAt(tokens, position, kw, allowNextStmtCheck);
  }
  return false;
}

// Matches unambiguous top-level SQL statement starts for recovery inside
// CREATE TABLE (...) bodies and ALTER TABLE clauses without breaking legitimate
// unquoted column/table names (e.g. create, alter, comment, drop, insert, grant, revoke).
export function isRecoveryStatementStartAt(tokens: Token[], position: number): boolean {
  return isRecoveryStatementStartInternal(tokens, position, true);
}

function consumeWords(tokens: Token[], position: number, words: string[]): TokenRead<string[]> | null {
  const consumed: string[] = [];
  let nextPosition = position;
  for (const word of words) {
    const token = tokens[nextPosition];
    if (!isWord(token) || token.value.toUpperCase() !== word) return null;
    consumed.push(token.value);
    nextPosition++;
  }
  return { value: consumed, nextPosition };
}

function isSymbolAt(tokens: Token[], position: number, symbol: string): boolean {
  const token = tokens[position];
  return token?.type === "SYMBOL" && token.value === symbol;
}

export function readColumnType(tokens: Token[], position: number): TokenRead<string> | null {
  const first = tokens[position];
  if (!isWord(first)) return null;

  let result = first.value;
  let nextPosition = position + 1;
  // schema.type, as pg_dump writes every type that a schema defines
  while (isSymbolAt(tokens, nextPosition, ".") && isWord(tokens[nextPosition + 1])) {
    result += `.${tokens[nextPosition + 1].value}`;
    nextPosition += 2;
  }
  const normalizedType = first.value.toUpperCase();
  const immediateSuffix = normalizedType === "DOUBLE"
    ? consumeWords(tokens, nextPosition, ["PRECISION"])
    : normalizedType === "CHARACTER"
      ? consumeWords(tokens, nextPosition, ["VARYING"])
      : null;
  if (immediateSuffix) {
    result += ` ${immediateSuffix.value.join(" ")}`;
    nextPosition = immediateSuffix.nextPosition;
  }

  if (tokens[nextPosition]?.type === "SYMBOL" && tokens[nextPosition].value === "(") {
    nextPosition++;
    let depth = 1;
    const parts: string[] = ["("];
    while (nextPosition < tokens.length && depth > 0) {
      const token = tokens[nextPosition];
      if (
        (token.type === "SYMBOL" && token.value === ";") ||
        isRecoveryStatementStartAt(tokens, nextPosition)
      ) {
        break;
      }
      nextPosition++;
      if (token.type === "SYMBOL" && token.value === "(") depth++;
      if (token.type === "SYMBOL" && token.value === ")") depth--;
      if (depth > 0) parts.push(token.value);
    }
    parts.push(")");
    result += parts.join("");
  }

  if (normalizedType === "TIMESTAMP" || normalizedType === "TIME") {
    const suffix = consumeWords(tokens, nextPosition, ["WITH", "TIME", "ZONE"])
      ?? consumeWords(tokens, nextPosition, ["WITHOUT", "TIME", "ZONE"]);
    if (suffix) {
      result += ` ${suffix.value.join(" ")}`;
      nextPosition = suffix.nextPosition;
    }
  }
  if (["INT", "INTEGER", "BIGINT", "SMALLINT", "TINYINT"].includes(normalizedType)) {
    const suffix = consumeWords(tokens, nextPosition, ["UNSIGNED"]);
    if (suffix) {
      result += ` ${suffix.value[0]}`;
      nextPosition = suffix.nextPosition;
    }
  }
  // PostgreSQL array dimensions: text[], int[3][3]
  while (isSymbolAt(tokens, nextPosition, "[")) {
    const size = tokens[nextPosition + 1];
    const hasSize = size?.type === "LITERAL" && /^\d+$/.test(size.value);
    if (!isSymbolAt(tokens, nextPosition + (hasSize ? 2 : 1), "]")) break;
    result += `[${hasSize ? size.value : ""}]`;
    nextPosition += hasSize ? 3 : 2;
  }
  return { value: result, nextPosition };
}

const ESCAPE_CHARACTERS: Record<string, string> = { b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };
const STRING_ESCAPE = /''|\\(?:x([0-9A-Fa-f]{1,2})|([0-7]{1,3})|u([0-9A-Fa-f]{4})|U([0-9A-Fa-f]{8})|([^]))/g;

function unescapeString(text: string): string {
  let result = "";
  let done = 0;
  let bytes: number[] = [];
  const addBytes = () => {
    if (bytes.length > 0) result += new TextDecoder("utf-8", { ignoreBOM: true }).decode(Uint8Array.from(bytes));
    bytes = [];
  };
  for (const match of text.matchAll(STRING_ESCAPE)) {
    const [escape, hex, octal, unicode, longUnicode, character] = match;
    if (match.index > done) {
      addBytes();
      result += text.slice(done, match.index);
    }
    done = match.index + escape.length;
    // `\x` and octal escapes are bytes, and several of them can make up one character.
    if (hex ?? octal) {
      bytes.push(hex ? parseInt(hex, 16) : parseInt(octal, 8) & 0xff);
      continue;
    }
    addBytes();
    const code = parseInt(unicode ?? longUnicode ?? "", 16);
    if (unicode) result += String.fromCharCode(code);
    else if (longUnicode) result += code <= 0x10ffff ? String.fromCodePoint(code) : "\ufffd";
    else result += character === undefined ? "'" : ESCAPE_CHARACTERS[character] ?? character;
  }
  addBytes();
  return result + text.slice(done);
}

/** The text of a PostgreSQL string with escapes, `E'it\'s'`, which is two tokens. Null for anything else. */
export function readEscapeString(tokens: Token[], position: number): string | null {
  const prefix = tokens[position];
  const literal = tokens[position + 1];
  if (prefix?.type !== "IDENTIFIER" || !/^e$/i.test(prefix.value)) return null;
  if (literal?.type !== "LITERAL" || !literal.value.startsWith("'") || literal.position !== prefix.position + 1) return null;
  return unescapeString(literal.value.slice(1, literal.unterminated ? undefined : -1));
}

export function readDefaultExpressionTokens(tokens: Token[], position: number): TokenRead<string | undefined> {
  const parts: Token[] = [];
  let depth = 0;
  let nextPosition = position;

  while (nextPosition < tokens.length) {
    const token = tokens[nextPosition];
    if (
      (token.type === "SYMBOL" && token.value === ";") ||
      isRecoveryStatementStartAt(tokens, nextPosition)
    ) {
      break;
    }
    if (depth === 0) {
      if (token.type === "SYMBOL" && (token.value === "," || token.value === ")")) break;
      if (token.type === "KEYWORD" && parts.length > 0 && DEFAULT_TERMINATOR_KEYWORDS.has(token.value.toUpperCase())) break;
    }
    const escapeString = readEscapeString(tokens, nextPosition);
    if (escapeString !== null) {
      parts.push({ ...tokens[nextPosition + 1], value: `'${escapeString.replace(/'/g, "''")}'` });
      nextPosition += 2;
      continue;
    }
    nextPosition++;
    parts.push(token);
    if (token.type === "SYMBOL" && (token.value === "(" || token.value === "[")) depth++;
    if (token.type === "SYMBOL" && token.value === "]" && depth > 0) depth--;
    if (token.type === "SYMBOL" && token.value === ")") {
      depth--;
      if (depth < 0) {
        parts.pop();
        nextPosition--;
        break;
      }
    }
  }

  let value = "";
  let last = ""; // Reading it from the growing string takes quadratic time.
  for (const token of parts) {
    if ((token.type === "IDENTIFIER" || token.type === "KEYWORD" || token.type === "LITERAL") && /[a-zA-Z0-9_')]/.test(last)) {
      value += " ";
    }
    value += token.value;
    last = token.value.at(-1) ?? last;
  }
  return { value: value || undefined, nextPosition };
}
