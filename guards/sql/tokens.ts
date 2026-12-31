import type { SQLDialect } from "../product/sql";

export interface Token {
  kind: "word" | "name" | "string" | "number" | "symbol" | "comment";
  text: string;
  /** The blanks and line breaks before it. */
  gap: string;
  /** From 1. */
  line: number;
}

/** The lexical rules of the two manuals, in the order in which they apply. Comments of PostgreSQL can hold others, here up to two levels. */
const RULES: Record<SQLDialect, [Token["kind"], RegExp][]> = {
  postgresql: [
    ["comment", /--[^\n]*|\/\*(?:[^*/]|\*(?!\/)|\/(?!\*)|\/\*(?:[^*]|\*(?!\/))*\*\/)*\*\//y],
    ["string", /[eE]'(?:[^'\\]|''|\\[^])*'|(?:[bBxXnN]|[uU]&)?'(?:[^']|'')*'|\$(\w*)\$[^]*?\$\1\$/y],
    ["name", /(?:[uU]&)?"(?:[^"]|"")*"/y],
    ["number", /(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/y],
    ["word", /[\p{L}_][\p{L}\p{N}_$]*/uy],
    ["symbol", /::|[<>=~!@#%^&|?*/+-]+|[^]/y],
  ],
  mysql: [
    // What stands in `/*!50100 … */` is SQL, so only its two ends count as symbols.
    ["comment", /--(?=\s)[^\n]*|#[^\n]*|\/\*(?!!)[^]*?\*\//y],
    ["symbol", /\/\*!\d*|\*\//y],
    ["string", /(?:[bBxXnN]|_\w+)?'(?:[^'\\]|''|\\[^])*'|"(?:[^"\\]|""|\\[^])*"/y],
    ["name", /`(?:[^`]|``)*`(?:@`(?:[^`]|``)*`)?|@@?[\w$.]+/y],
    ["number", /(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?(?![\p{L}\p{N}_$])/uy],
    ["word", /[\p{L}\p{N}_$]+/uy],
    ["symbol", /->>?|<=>|<<|>>|[<>!:]=|<>|&&|\|\||[^]/y],
  ],
};

export function readTokens(sql: string, dialect: SQLDialect): Token[] {
  const tokens: Token[] = [];
  const blanks = /\s*/y;
  for (let at = 0, line = 1; ; ) {
    blanks.lastIndex = at;
    const gap = blanks.exec(sql)![0];
    at += gap.length;
    line += gap.split("\n").length - 1;
    if (at >= sql.length) return tokens;
    for (const [kind, rule] of RULES[dialect]) {
      rule.lastIndex = at;
      const text = rule.exec(sql)?.[0];
      if (!text) continue;
      tokens.push({ kind, text, gap, line });
      at += text.length;
      line += text.split("\n").length - 1;
      break;
    }
  }
}
