import { MAX_IMPORT_FILE_BYTES } from "../storage/index";

type SQLFile = { sql: string; problem: null } | { sql: null; problem: string };

/**
 * Reads UTF-8, and UTF-16 with a byte order mark, which PowerShell and SQL
 * Server Management Studio write. Any other encoding would only be a guess.
 */
function decode(bytes: Uint8Array): string | null {
  const [first, second] = bytes;
  let encoding = "utf-8";
  if (first === 0xff && second === 0xfe) encoding = "utf-16le";
  if (first === 0xfe && second === 0xff) encoding = "utf-16be";
  try {
    const text = new TextDecoder(encoding, { fatal: true }).decode(bytes);
    // UTF-16 without the mark, or not text at all.
    return text.includes("\0") ? null : text;
  } catch {
    return null;
  }
}

export async function readSQLFile(file: Pick<File, "name" | "size" | "arrayBuffer">): Promise<SQLFile> {
  const fail = (reason: string): SQLFile => ({ sql: null, problem: `${file.name} ${reason}` });
  if (file.size > MAX_IMPORT_FILE_BYTES) {
    return fail("exceeds the 25 MB size limit. Export the schema without data, for example with pg_dump --schema-only or mysqldump --no-data.");
  }
  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(await file.arrayBuffer());
  } catch {
    return fail("could not be read.");
  }
  const sql = decode(bytes);
  if (sql === null) return fail("is not a UTF-8 text file. Save it as UTF-8, or export the schema as plain SQL without data, and open it again.");
  if (!sql.trim()) return fail("is empty.");
  return { sql, problem: null };
}
