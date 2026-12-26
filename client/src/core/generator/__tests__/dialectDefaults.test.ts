import { describe, expect, it } from "vitest";
import { toMysqlDefault, toPostgresDefault } from "../dialectDefaults";

describe("toMysqlDefault", () => {
  it.each<[value: string, type: string, expected: string | null]>([
    // the current time, with the precision of the column
    ["now()", "DATETIME", "now()"],
    ["now()", "TIMESTAMP(3)", "CURRENT_TIMESTAMP(3)"],
    ["CURRENT_TIMESTAMP(6)", "DATETIME(6)", "CURRENT_TIMESTAMP(6)"],
    ["CURRENT_TIMESTAMP(6)", "DATETIME", "CURRENT_TIMESTAMP"],
    ["transaction_timestamp()", "TIMESTAMP", "CURRENT_TIMESTAMP"],
    ["CURRENT_TIMESTAMP", "DATE", "(CURRENT_DATE)"],
    ["now()", "TIME", "(CURRENT_TIME)"],
    ["now()", "TIME(3)", "(CURRENT_TIME(3))"],
    ["CURRENT_TIMESTAMP(3)", "VARCHAR(40)", "(CURRENT_TIMESTAMP(3))"],
    ["(now(6))", "VARCHAR(40)", "(now(6))"],
    ["(current_timestamp(3))", "TIME(3)", "(current_timestamp(3))"],
    ["now()", "VARCHAR(40)", "(CURRENT_TIMESTAMP)"],
    ["CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP", "DATETIME", "CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP"],
    // functions need parentheses
    ["CURRENT_DATE", "DATE", "(CURRENT_DATE)"],
    ["gen_random_uuid()", "CHAR(36)", "(UUID())"],
    ["(uuid())", "CHAR(36)", "(uuid())"],
    ["(1 + 2)", "INT", "(1 + 2)"],
    ["nextval('s')", "INT", null],
    // literals for types that take only an expression
    ["'a'", "TEXT", "('a')"],
    ["'{}'", "JSON", "('{}')"],
    ["NULL", "JSON", "NULL"],
    ["'a'", "VARCHAR(5)", "'a'"],
    ["0", "INT", "0"],
    ["'5'", "INT", "'5'"],
    ["'101'", "BIT(3)", "b'101'"],
    ["b'101'", "BIT(3)", "b'101'"],
    ["b'101'", "BIT", null],
    ["'t'", "BOOLEAN", "TRUE"],
    ["'false'", "BOOLEAN", "FALSE"],
    ["'NaN'", "DOUBLE", null],
    ["'-Infinity'", "DOUBLE", null],
    ["'(0,0)'", "POINT", null],
    // dates
    ["'2024-01-01'", "DATE", "'2024-01-01'"],
    ["'2024-01-01 10:00:00+00'", "TIMESTAMP", "'2024-01-01 10:00:00'"],
    ["'2024-01-01 10:00:00+09'", "TIMESTAMP", null],
    ["'infinity'", "TIMESTAMP", null],
    ["'1970-01-01 00:00:00'", "TIMESTAMP", null],
    ["'1970-01-01 00:00:00'", "DATETIME", "'1970-01-01 00:00:00'"],
    ["'2040-01-01 00:00:00'", "TIMESTAMP", null],
    ["'0000-00-00 00:00:00'", "TIMESTAMP", "'0000-00-00 00:00:00'"],
  ])("writes %s for %s as %s", (value, type, expected) => {
    expect(toMysqlDefault(value, type)).toBe(expected);
  });

  it("writes the bytes of a bytea column", () => {
    expect(toMysqlDefault("'\\\\xdeadBEEF'", "BLOB", "bytea")).toBe("(X'deadBEEF')");
    expect(toMysqlDefault("'\\\\x'", "BLOB", "bytea")).toBe("(X'')");
    expect(toMysqlDefault("'abc'", "BLOB", "bytea")).toBe("('abc')");
    expect(toMysqlDefault("'\\\\001'", "BLOB", "bytea")).toBeNull();
    expect(toMysqlDefault("'\\\\x41'", "BLOB", "BLOB")).toBe("('\\\\x41')");
  });
});

describe("toPostgresDefault", () => {
  it.each<[value: string, type: string, expected: string | null]>([
    ["current_timestamp()", "TIMESTAMP", "current_timestamp"],
    ["current_timestamp(6)", "TIMESTAMP(6)", "current_timestamp(6)"],
    ["now()", "TIMESTAMP", "now()"],
    ["now(3)", "TIMESTAMP(3)", "CURRENT_TIMESTAMP(3)"],
    ["localtime()", "TIMESTAMP", "LOCALTIMESTAMP"],
    ["utc_timestamp()", "TIMESTAMP", null],
    ["(uuid())", "CHAR(36)", "gen_random_uuid()"],
    ["uuid_short()", "BIGINT", null],
    ["(json_object())", "JSON", "'{}'"],
    ["json_array()", "JSON", "'[]'"],
    ["1", "BOOLEAN", "TRUE"],
    ["'0'", "BOOLEAN", "FALSE"],
    ["2", "BOOLEAN", null],
    ["b'1'", "BOOLEAN", "TRUE"],
    ["'1'::boolean", "BOOLEAN", "'1'::boolean"],
    ["b'101'", "SMALLINT", "5"],
    ["B'101'", "BIT VARYING(8)", "B'101'"],
    ["true", "BOOLEAN", "true"],
    ["TRUE", "SMALLINT", "1"],
    ["b'1'", "BIT(4)", "b'0001'"],
    ["0", "BIT(1)", "b'0'"],
    ["'0000-00-00'", "DATE", null],
    ["'2020-00-00 00:00:00'", "TIMESTAMP", null],
    ["'0000-00-00'", "VARCHAR(10)", "'0000-00-00'"],
    ["'a'", "TEXT", "'a'"],
    ["NULL", "TEXT", "NULL"],
  ])("writes %s for %s as %s", (value, type, expected) => {
    expect(toPostgresDefault(value, type)).toBe(expected);
  });
});
