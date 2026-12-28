/** A comment, a string, a quoted name, a body in dollar quotes, or a line that can be a COPY statement. */
const NEXT_PART = /--|\/\*|\b[eE]'|['"]|(?<![\w$])\$(?:[A-Za-z_]\w*)?\$|^[Cc][Oo][Pp][Yy][ \t]/gm;
const COPY_FROM_STDIN = /[ \t]FROM[ \t]+stdin\b/i;
const COPY_END = /^\\\.[ \t]*\r?$/gm;

function endOfEscapeString(sql: string, start: number): number {
  for (let i = start; i < sql.length; i++) {
    if (sql[i] === "\\") i++;
    else if (sql[i] === "'") return i + 1;
  }
  return -1;
}

function endAfter(sql: string, text: string, start: number): number {
  const index = sql.indexOf(text, start);
  return index < 0 ? -1 : index + text.length;
}

/**
 * Blanks the rows that pg_dump writes between `COPY … FROM stdin;` and a line
 * with `\.`. They are data, and a value such as `image/*` in them would hide
 * the keys that follow. Every character becomes a space, so positions and line
 * numbers stay the same.
 */
export function blankCopyData(sql: string): string {
  if (!/^COPY[ \t]/im.test(sql)) return sql;
  const parts: string[] = [];
  let done = 0;
  NEXT_PART.lastIndex = 0;
  for (let part = NEXT_PART.exec(sql); part; part = NEXT_PART.exec(sql)) {
    const [text] = part;
    const start = part.index + text.length;
    let end: number;
    if (text === "--") {
      end = endAfter(sql, "\n", start);
    } else if (text === "/*") {
      end = endAfter(sql, "*/", start);
    } else if (text === "E'" || text === "e'") {
      end = endOfEscapeString(sql, start);
    } else if (!/^COPY/i.test(text)) {
      end = endAfter(sql, text, start);
    } else {
      const lineEnd = sql.indexOf("\n", start);
      if (lineEnd < 0) break;
      const line = sql.slice(part.index, lineEnd).trimEnd();
      if (!line.endsWith(";") || !COPY_FROM_STDIN.test(line)) continue;
      COPY_END.lastIndex = lineEnd + 1;
      const lastLine = COPY_END.exec(sql);
      if (!lastLine) break;
      end = lastLine.index + lastLine[0].length;
      parts.push(sql.slice(done, lineEnd), sql.slice(lineEnd, end).replace(/[^\r\n]+/g, (row) => " ".repeat(row.length)));
      done = end;
    }
    if (end < 0) break;
    // Back to the line break, so that the next line can start with COPY.
    NEXT_PART.lastIndex = text === "--" ? end - 1 : end;
  }
  return done === 0 ? sql : parts.join("") + sql.slice(done);
}
