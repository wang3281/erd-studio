/** Strings, quoted names, comments, and the rows of a COPY, in which a semicolon ends nothing. */
const SKIPPED = /^copy [^;]* from stdin[^;]*;\r?\n[^]*?^\\\.$|\$(\w*)\$[^]*?\$\1\$|\be'(?:[^'\\]|\\[^]|'')*'|'(?:[^']|'')*'|"(?:[^"]|"")*"|--.*|\/\*[^]*?\*\/|;/gim;

/** The statements of a PostgreSQL script. Together they are the script again. */
export function splitStatements(sql: string): string[] {
  const statements: string[] = [];
  let start = 0;
  for (const { 0: text, index } of sql.matchAll(SKIPPED)) {
    if (text !== ";" && !/^copy /i.test(text)) continue;
    statements.push(sql.slice(start, index + text.length));
    start = index + text.length;
  }
  const rest = sql.slice(start);
  if (rest.trim()) statements.push(rest);
  return statements;
}
