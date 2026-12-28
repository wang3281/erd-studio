import { describe, expect, it, vi } from "vitest";
import { readSQLFile } from "../sqlFile";

const SQL = "CREATE TABLE 회원 (id INT);\n";

function utf16(text: string, littleEndian: boolean): Uint8Array<ArrayBuffer> {
  const view = new DataView(new ArrayBuffer(text.length * 2));
  for (let i = 0; i < text.length; i++) view.setUint16(i * 2, text.charCodeAt(i), littleEndian);
  return new Uint8Array(view.buffer);
}

const fileOf = (...parts: BlobPart[]) => new File(parts, "dump.sql");
const bytes = (...values: number[]) => new Uint8Array(values);

describe("readSQLFile", () => {
  it.each([
    ["UTF-8", fileOf(SQL)],
    ["UTF-8 with a mark", fileOf(bytes(0xef, 0xbb, 0xbf), SQL)],
    ["UTF-16 LE with a mark", fileOf(bytes(0xff, 0xfe), utf16(SQL, true))],
    ["UTF-16 BE with a mark", fileOf(bytes(0xfe, 0xff), utf16(SQL, false))],
  ])("reads %s", async (_, file) => {
    expect(await readSQLFile(file)).toEqual({ sql: SQL, problem: null });
  });

  it.each([
    ["EUC-KR", fileOf("CREATE TABLE ", bytes(0xc8, 0xb8, 0xbf, 0xf8)), /is not a UTF-8 text file/],
    ["UTF-16 without a mark", fileOf(utf16("CREATE TABLE a", true)), /is not a UTF-8 text file/],
    ["a pg_dump archive", fileOf("PGDMP", bytes(1, 14, 0, 4, 8)), /is not a UTF-8 text file/],
    ["an empty file", fileOf("\n"), /is empty/],
  ])("says what is wrong with %s", async (_, file, problem) => {
    expect((await readSQLFile(file)).problem).toMatch(problem);
  });

  it("does not read a file over the size limit, and reports one that cannot be read", async () => {
    const arrayBuffer = vi.fn().mockRejectedValue(new Error("gone"));

    expect((await readSQLFile({ name: "a.sql", size: 25 * 1024 * 1024 + 1, arrayBuffer })).problem).toMatch(/25 MB size limit/);
    expect(arrayBuffer).not.toHaveBeenCalled();
    expect((await readSQLFile({ name: "a.sql", size: 1, arrayBuffer })).problem).toMatch(/could not be read/);
  });
});
