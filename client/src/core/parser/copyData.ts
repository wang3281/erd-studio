const COPY_START = /^COPY[ \t]/gim;
const COPY_FROM_STDIN = /[ \t]FROM[ \t]+stdin\b/i;
const COPY_END = /^\\\.[ \t]*\r?$/gm;

/**
 * Blanks the rows that pg_dump writes between `COPY … FROM stdin;` and a line
 * with `\.`. They are data, and a value such as `image/*` in them would hide
 * the keys that follow. Every character becomes a space, so positions and line
 * numbers stay the same.
 */
export function blankCopyData(sql: string): string {
  const parts: string[] = [];
  let done = 0;
  COPY_START.lastIndex = 0;
  for (let start = COPY_START.exec(sql); start; start = COPY_START.exec(sql)) {
    const lineEnd = sql.indexOf("\n", start.index);
    if (lineEnd < 0) break;
    const line = sql.slice(start.index, lineEnd).trimEnd();
    if (!line.endsWith(";") || !COPY_FROM_STDIN.test(line)) continue;
    COPY_END.lastIndex = lineEnd + 1;
    const end = COPY_END.exec(sql);
    if (!end) break;
    const dataEnd = end.index + end[0].length;
    parts.push(sql.slice(done, lineEnd), sql.slice(lineEnd, dataEnd).replace(/[^\r\n]/g, " "));
    done = dataEnd;
    COPY_START.lastIndex = dataEnd;
  }
  return done === 0 ? sql : parts.join("") + sql.slice(done);
}
