import { describe, it, expect } from "vitest";
import { tokenize } from "../tokenizer";

describe("tokenize", () => {
  it("CREATE TABLE 키워드 인식", () => {
    const tokens = tokenize("CREATE TABLE users");
    const keywords = tokens.filter((t) => t.type === "KEYWORD");
    expect(keywords.map((k) => k.value.toUpperCase())).toEqual(["CREATE", "TABLE"]);
  });

  it("식별자 인식", () => {
    const tokens = tokenize("CREATE TABLE users");
    const ids = tokens.filter((t) => t.type === "IDENTIFIER");
    expect(ids[0].value).toBe("users");
  });

  it("심볼 인식 (괄호, 쉼표, 세미콜론)", () => {
    const tokens = tokenize("(id INT, name VARCHAR(255));");
    const syms = tokens.filter((t) => t.type === "SYMBOL");
    expect(syms.map((s) => s.value)).toEqual(["(", ",", "(", ")", ")", ";"]);
  });

  it("문자열 리터럴 인식", () => {
    const tokens = tokenize("DEFAULT 'hello world'");
    const lits = tokens.filter((t) => t.type === "LITERAL");
    expect(lits[0].value).toBe("'hello world'");
  });

  it("SQL 표준 이스케이프 따옴표를 같은 문자열 리터럴에 포함한다", () => {
    const tokens = tokenize("DEFAULT 'It''s ok'");
    const lits = tokens.filter((t) => t.type === "LITERAL");
    expect(lits[0].value).toBe("'It''s ok'");
    expect(lits[0].unterminated).toBeUndefined();
  });

  it("미종료 문자열은 줄바꿈에서 복구하고 표시한다", () => {
    const tokens = tokenize("DEFAULT 'broken\nCREATE TABLE next (id INT);");
    const lits = tokens.filter((t) => t.type === "LITERAL");
    expect(lits[0]).toMatchObject({ value: "'broken", unterminated: true });
    expect(tokens.some((t) => t.type === "KEYWORD" && t.value.toUpperCase() === "CREATE")).toBe(true);
  });

  it("미종료 SQL Server bracket identifier를 표시한다", () => {
    expect(tokenize("CREATE TABLE [broken (id INT);").find((token) => token.unterminated)).toMatchObject({
      type: "IDENTIFIER",
      value: "broken (id INT);",
      unterminated: true,
    });
  });

  it("숫자 리터럴 인식", () => {
    const tokens = tokenize("DECIMAL(10,2)");
    const lits = tokens.filter((t) => t.type === "LITERAL");
    expect(lits.map((l) => l.value)).toEqual(["10", "2"]);
  });

  it("DEFAULT 표현식에 필요한 부호와 캐스트 심볼을 보존한다", () => {
    const tokens = tokenize("DEFAULT -1, note TEXT DEFAULT 'a'::text");
    const syms = tokens.filter((t) => t.type === "SYMBOL").map((t) => t.value);
    expect(syms).toEqual(["-", ",", ":", ":"]);
  });

  it("대소문자 무관 키워드", () => {
    const tokens = tokenize("create table");
    const keywords = tokens.filter((t) => t.type === "KEYWORD");
    expect(keywords).toHaveLength(2);
  });

  it("빈 입력", () => {
    expect(tokenize("")).toEqual([]);
    expect(tokenize("   ")).toEqual([]);
  });

  it("position 추적", () => {
    const tokens = tokenize("CREATE TABLE");
    const kws = tokens.filter((t) => t.type === "KEYWORD");
    expect(kws[0].position).toBe(0);
    expect(kws[1].position).toBe(7);
  });

  it("MySQL \\' 이스케이프 따옴표를 단일 종료 리터럴로 인식한다 (BUG-06.4)", () => {
    const tokens = tokenize("COMMENT 'it\\'s ok'");
    const lits = tokens.filter((t) => t.type === "LITERAL");
    expect(lits).toHaveLength(1);
    expect(lits[0].value).toBe("'it\\'s ok'");
    expect(lits[0].unterminated).toBeUndefined();
  });

  it("닫는 따옴표 앞의 이스케이프된 역슬래시(\\\\)에서 문자열을 정상 종료한다", () => {
    const tokens = tokenize("COMMENT 'trailing_backslash\\\\', id INT");
    const lits = tokens.filter((t) => t.type === "LITERAL");
    expect(lits).toHaveLength(1);
    expect(lits[0].value).toBe("'trailing_backslash\\\\'");
    expect(lits[0].unterminated).toBeUndefined();
    expect(tokens.some((t) => t.type === "IDENTIFIER" && t.value === "id")).toBe(true);
    expect(tokens.some((t) => t.type === "KEYWORD" && t.value === "INT")).toBe(true);
  });

  it("역슬래시와 이스케이프 따옴표 혼합(\\\\\\' 및 \\\\'')을 단일 종료 리터럴로 인식한다", () => {
    const t1 = tokenize("COMMENT 'a\\\\\\'b'");
    const lits1 = t1.filter((t) => t.type === "LITERAL");
    expect(lits1).toHaveLength(1);
    expect(lits1[0].value).toBe("'a\\\\\\'b'");
    expect(lits1[0].unterminated).toBeUndefined();

    const t2 = tokenize("COMMENT 'a\\\\''b'");
    const lits2 = t2.filter((t) => t.type === "LITERAL");
    expect(lits2).toHaveLength(1);
    expect(lits2[0].value).toBe("'a\\\\''b'");
    expect(lits2[0].unterminated).toBeUndefined();
  });

  it("PostgreSQL 비이스케이프 역슬래시 경로를 그대로 보존한다", () => {
    const tokens = tokenize("COMMENT 'C:\\Users\\name'");
    const lits = tokens.filter((t) => t.type === "LITERAL");
    expect(lits).toHaveLength(1);
    expect(lits[0].value).toBe("'C:\\Users\\name'");
    expect(lits[0].unterminated).toBeUndefined();
  });

  it("줄바꿈 직전의 역슬래시와 EOF의 미완성 역슬래시를 미종료 리터럴로 복구한다", () => {
    const newlineTokens = tokenize("DEFAULT 'broken\\\nCREATE TABLE next (id INT);");
    const newlineLit = newlineTokens.find((t) => t.type === "LITERAL");
    expect(newlineLit).toMatchObject({ value: "'broken\\", unterminated: true });
    expect(newlineTokens.some((t) => t.type === "KEYWORD" && t.value.toUpperCase() === "CREATE")).toBe(true);

    const eofTokens = tokenize("DEFAULT 'dangling\\");
    const eofLit = eofTokens.find((t) => t.type === "LITERAL");
    expect(eofLit).toMatchObject({ value: "'dangling\\", unterminated: true });
  });

  it("PostgreSQL 표준 문자열의 끝 역슬래시를 정상 종료하고 뒤 토큰을 보존한다 (BUG-06.4)", () => {
    const defTokens = tokenize("DEFAULT 'C:\\', active BOOLEAN");
    const defLits = defTokens.filter((t) => t.type === "LITERAL");
    expect(defLits).toHaveLength(1);
    expect(defLits[0].value).toBe("'C:\\'");
    expect(defLits[0].unterminated).toBeUndefined();
    expect(defTokens.map((t) => t.value)).toEqual(["DEFAULT", "'C:\\'", ",", "active", "BOOLEAN"]);

    const commentTokens = tokenize("COMMENT ON TABLE docs IS 'C:\\Users\\new\\';");
    const commentLits = commentTokens.filter((t) => t.type === "LITERAL");
    expect(commentLits).toHaveLength(1);
    expect(commentLits[0].value).toBe("'C:\\Users\\new\\'");
    expect(commentLits[0].unterminated).toBeUndefined();
    expect(commentTokens[commentTokens.length - 1]).toMatchObject({ type: "SYMBOL", value: ";" });
  });

  it("PostgreSQL COMMENT ON IS 문맥에서 내부 \\''와 \\\\ 및 -- 시퀀스를 단일 리터럴로 보존한다", () => {
    const t1 = tokenize("COMMENT ON TABLE docs IS 'a\\''b';");
    const lits1 = t1.filter((t) => t.type === "LITERAL");
    expect(lits1).toHaveLength(1);
    expect(lits1[0].value).toBe("'a\\''b'");
    expect(lits1[0].unterminated).toBeUndefined();

    const t2 = tokenize("COMMENT ON TABLE docs IS 'a\\\\b';");
    const lits2 = t2.filter((t) => t.type === "LITERAL");
    expect(lits2).toHaveLength(1);
    expect(lits2[0].value).toBe("'a\\\\b'");
    expect(lits2[0].unterminated).toBeUndefined();

    const t3 = tokenize("COMMENT ON TABLE docs IS 'a\\'' -- not a comment';");
    const lits3 = t3.filter((t) => t.type === "LITERAL");
    expect(lits3).toHaveLength(1);
    expect(lits3[0].value).toBe("'a\\'' -- not a comment'");
    expect(lits3[0].unterminated).toBeUndefined();
    expect(t3[t3.length - 1]).toMatchObject({ type: "SYMBOL", value: ";" });
  });

  it("PostgreSQL CHECK IN 리스트의 끝 역슬래시가 뒤 문자열을 CREATE TABLE로 탈출시키지 않는다", () => {
    const sql =
      "CHECK (status IN ('a\\','))) CREATE TABLE evil (id INT) CREATE TABLE tail (c TEXT CHECK (c IN (',''))";
    const tokens = tokenize(sql);
    const lits = tokens.filter((t) => t.type === "LITERAL");
    expect(lits).toHaveLength(3);
    expect(tokens.some((t) => t.unterminated)).toBe(false);
    expect(tokens.some((t) => t.type === "KEYWORD" && t.value.toUpperCase() === "CREATE")).toBe(false);
  });

  it("공백·쉼표·세미콜론·다중 \\'가 포함된 MySQL 역슬래시 이스케이프 문자열을 정확히 종료한다", () => {
    const cases: Array<[string, string]> = [
      ["COMMENT 'users\\' emails'", "'users\\' emails'"],
      ["COMMENT 'a\\', b'", "'a\\', b'"],
      ["COMMENT 'user\\'s and admin\\'s email'", "'user\\'s and admin\\'s email'"],
      ["DEFAULT 'a \\' b \\' c', id INT", "'a \\' b \\' c'"],
      ["COMMENT 'a\\'', id INT", "'a\\''"],
      ["COMMENT 'users\\' ; hello', id INT", "'users\\' ; hello'"],
    ];

    for (const [sql, expectedLiteral] of cases) {
      const tokens = tokenize(sql);
      const lits = tokens.filter((t) => t.type === "LITERAL");
      expect(lits).toHaveLength(1);
      expect(lits[0].value).toBe(expectedLiteral);
      expect(lits[0].unterminated).toBeUndefined();
    }
  });

  it("진짜 미종료 문자열(MySQL \\' 및 PG \\'')은 조기 종료하지 않고 unterminated로 보고한다", () => {
    const myUnclosed = tokenize("COMMENT 'it\\'s broken");
    const myLits = myUnclosed.filter((t) => t.type === "LITERAL");
    expect(myLits).toHaveLength(1);
    expect(myLits[0]).toMatchObject({ value: "'it\\'s broken", unterminated: true });

    const pgUnclosed = tokenize("DEFAULT 'a\\''broken");
    const pgLits = pgUnclosed.filter((t) => t.type === "LITERAL");
    expect(pgLits).toHaveLength(1);
    expect(pgLits[0]).toMatchObject({ value: "'a\\''broken", unterminated: true });
  });

  it("한 줄에 MySQL과 PostgreSQL 구문이 혼재해도 각 문장의 문자열 리터럴을 정확히 분리한다", () => {
    const tokens = tokenize(
      "CREATE TABLE t (a TEXT COMMENT 'users\\' emails'); COMMENT ON TABLE t IS 'C:\\';",
    );
    const lits = tokens.filter((t) => t.type === "LITERAL");
    expect(lits).toHaveLength(2);
    expect(lits[0]).toMatchObject({ value: "'users\\' emails'" });
    expect(lits[0].unterminated).toBeUndefined();
    expect(lits[1]).toMatchObject({ value: "'C:\\'" });
    expect(lits[1].unterminated).toBeUndefined();
  });

  it("명시적 TokenizeOptions.backslashEscapes 옵션을 지원한다", () => {
    const stdTokens = tokenize("'a\\'", { backslashEscapes: false });
    expect(stdTokens).toHaveLength(1);
    expect(stdTokens[0].unterminated).toBeUndefined();

    const bsTokens = tokenize("'a\\'", { backslashEscapes: true });
    expect(bsTokens).toHaveLength(1);
    expect(bsTokens[0].unterminated).toBe(true);
  });

  it("다수의 모호한 역슬래시 문자열이 한 줄에 몰려도 O(N) 선형 시간(<500ms) 내에 완료한다", () => {
    const sql =
      "CREATE TABLE t (c TEXT CHECK (c IN (" +
      Array.from({ length: 2000 }, () => "'a\\',') '").join(",") +
      ")));";
    const start = performance.now();
    const tokens = tokenize(sql);
    const elapsedMs = performance.now() - start;

    expect(elapsedMs).toBeLessThan(500);
    expect(tokens.some((t) => t.unterminated)).toBe(false);
    const lits = tokens.filter((t) => t.type === "LITERAL");
    expect(lits).toHaveLength(4000);
    expect(lits[0].value).toBe("'a\\'");
    expect(lits[1].value).toBe("') '");
  });

  it("Round 3 Item #1: 역슬래시·따옴표 적대적 패턴(bs>>std, bs.terminated=true, std>>bs)에서도 O(N) 선형 시간(<500ms)을 보장한다", () => {
    const cases: Array<{ name: string; sql: string; check?: (tokens: ReturnType<typeof tokenize>) => void }> = [
      {
        name: "A1 odd backslash-quote trailer (60 KB)",
        sql: "'\\' " + "\\' ".repeat(20_000),
        check: (tokens) => {
          const lits = tokens.filter((t) => t.type === "LITERAL");
          expect(lits.length).toBeGreaterThan(10_000);
          expect(lits[0]).toMatchObject({ value: "'\\'" });
          expect(lits[0].unterminated).toBeUndefined();
        },
      },
      {
        name: "A3 repeated '\\',\\ (100 KB)",
        sql: "'\\',\\".repeat(20_000),
      },
      {
        name: "A4 repeated 'a\\',\\ (100 KB)",
        sql: "'a\\',\\".repeat(16_667),
      },
      {
        name: "A5 bs.terminated=true with invalid boundary (60 KB)",
        sql: "'\\' " + "\\' ".repeat(20_000) + "'x",
      },
      {
        name: "A6 bs.terminated=true with Layer 4 failure (60 KB)",
        sql: "'\\' " + "\\' ".repeat(20_000) + "' \\",
      },
      {
        name: "B1 std>>bs spaced (120 KB)",
        sql: "'a\\'' ".repeat(20_000),
      },
      {
        name: "B2 std>>bs unspaced (120 KB)",
        sql: "'a\\''b".repeat(20_000),
      },
      {
        name: "A4b valid PG DDL prefix + adversarial suffix",
        sql: "CREATE TABLE t (a TEXT DEFAULT 'C:\\'); " + "'a\\',\\".repeat(8_000),
        check: (tokens) => {
          const lits = tokens.filter((t) => t.type === "LITERAL");
          expect(lits[0]).toMatchObject({ value: "'C:\\'" });
          expect(lits[0].unterminated).toBeUndefined();
        },
      },
    ];

    for (const c of cases) {
      const start = performance.now();
      const tokens = tokenize(c.sql);
      const elapsedMs = performance.now() - start;
      expect(elapsedMs, c.name).toBeLessThan(500);
      expect(tokens.length, c.name).toBeGreaterThan(0);
      c.check?.(tokens);
    }
  });

  it("Round 3 Item #2: 단일 행 다중 문장에서 --, /*, 괄호 불균형 ; 으로 인해 뒤 문장이 손실되지 않는다", () => {
    // Repro 3A: MySQL string containing `--` followed by PG `DEFAULT 'C:\'`
    const t3a = tokenize(
      "CREATE TABLE t (a INT COMMENT 'users\\' -- note'); CREATE TABLE u (b TEXT DEFAULT 'C:\\');",
    );
    expect(t3a.some((t) => t.unterminated)).toBe(false);
    expect(t3a.filter((t) => t.type === "LITERAL").map((t) => t.value)).toEqual([
      "'users\\' -- note'",
      "'C:\\'",
    ]);

    // Repro 3B: MySQL string containing `--` followed by genuinely unclosed literal
    const t3b = tokenize(
      "CREATE TABLE t (a INT COMMENT 'users\\' -- note'); CREATE TABLE u (b INT COMMENT 'unclosed",
    );
    const lits3b = t3b.filter((t) => t.type === "LITERAL");
    expect(lits3b).toHaveLength(2);
    expect(lits3b[0]).toMatchObject({ value: "'users\\' -- note'" });
    expect(lits3b[0].unterminated).toBeUndefined();
    expect(lits3b[1]).toMatchObject({ value: "'unclosed", unterminated: true });

    // Repro 3C: MySQL string containing `;` inside `(` followed by PG `DEFAULT 'C:\'`
    const t3c = tokenize(
      "CREATE TABLE t (a INT COMMENT 'users\\'; emails'); CREATE TABLE u (b TEXT DEFAULT 'C:\\');",
    );
    expect(t3c.some((t) => t.unterminated)).toBe(false);
    expect(t3c.filter((t) => t.type === "LITERAL").map((t) => t.value)).toEqual([
      "'users\\'; emails'",
      "'C:\\'",
    ]);

    // X9: MySQL string containing unclosed `/*` followed by PG `DEFAULT 'C:\'`
    const tx9 = tokenize(
      "CREATE TABLE t (a INT COMMENT 'users\\' /* note'); CREATE TABLE u (b TEXT DEFAULT 'C:\\');",
    );
    expect(tx9.some((t) => t.unterminated)).toBe(false);
    expect(tx9.filter((t) => t.type === "LITERAL").map((t) => t.value)).toEqual([
      "'users\\' /* note'",
      "'C:\\'",
    ]);

    // S1b / S5: PG `DEFAULT 'C:\'` followed by trailing `--` comment with apostrophe
    const ts1b = tokenize("CREATE TABLE t (a TEXT DEFAULT 'C:\\'); -- users' note");
    expect(ts1b.some((t) => t.unterminated)).toBe(false);
    expect(ts1b.filter((t) => t.type === "LITERAL").map((t) => t.value)).toEqual(["'C:\\'"]);

    // X23: PG `DEFAULT 'C:\'` followed by closed `/* comment with ' */` without `;`
    const tx23 = tokenize("CREATE TABLE t (a TEXT DEFAULT 'C:\\') /* comment with ' */");
    expect(tx23.some((t) => t.unterminated)).toBe(false);
    expect(tx23.filter((t) => t.type === "LITERAL").map((t) => t.value)).toEqual(["'C:\\'"]);

    // X8: PG without `;` containing `); x` in second default literal
    const tx8 = tokenize("CREATE TABLE t (a TEXT DEFAULT 'C:\\', b TEXT DEFAULT '); x')");
    expect(tx8.some((t) => t.unterminated)).toBe(false);
    expect(tx8.filter((t) => t.type === "LITERAL").map((t) => t.value)).toEqual(["'C:\\'", "'); x'"]);
  });

  it("Round 4 Defect #1: PG DEFAULT 'C:\\' followed by -- or /* */ comments with apostrophes (D1A-D1D + variants + NO_BACKSLASH_ESCAPES)", () => {
    // D1A + trailing line-comment variants
    const d1aVariants = [
      "CREATE TABLE config (\n  path TEXT DEFAULT 'C:\\', -- users' home directory\n  active BOOLEAN\n);",
      "CREATE TABLE config (\n  path TEXT DEFAULT 'C:\\', -- users'\n  active BOOLEAN\n);",
      "CREATE TABLE config (\n  path TEXT DEFAULT 'C:\\', -- users' NOT NULL\n  active BOOLEAN\n);",
      "CREATE TABLE config (\n  path TEXT DEFAULT 'C:\\', -- users', active\n  active BOOLEAN\n);",
      "CREATE TABLE config (\n  path TEXT DEFAULT 'C:\\', -- it's ok\n  active BOOLEAN\n);",
    ];
    for (const sql of d1aVariants) {
      const tokens = tokenize(sql);
      expect(tokens.some((t) => t.unterminated)).toBe(false);
      expect(tokens.filter((t) => t.type === "LITERAL").map((t) => t.value)).toEqual(["'C:\\'"]);
      expect(tokens.some((t) => t.value === "active")).toBe(true);
      expect(tokens.some((t) => t.type === "KEYWORD" && t.value.toUpperCase() === "BOOLEAN")).toBe(true);
    }

    // D1B + closed single-line block comment variant
    const d1bVariants = [
      "CREATE TABLE config (\n  path TEXT DEFAULT 'C:\\', /* users' home\n  directory */\n  active BOOLEAN\n);",
      "CREATE TABLE config (\n  path TEXT DEFAULT 'C:\\', /* users' */\n  active BOOLEAN\n);",
    ];
    for (const sql of d1bVariants) {
      const tokens = tokenize(sql);
      expect(tokens.some((t) => t.unterminated)).toBe(false);
      expect(tokens.filter((t) => t.type === "LITERAL").map((t) => t.value)).toEqual(["'C:\\'"]);
      expect(tokens.some((t) => t.value === "active")).toBe(true);
      expect(tokens.some((t) => t.type === "KEYWORD" && t.value.toUpperCase() === "BOOLEAN")).toBe(true);
    }

    // D1C: closed block comment containing apostrophe and comma-separated identifier must not inject `id`
    const td1c = tokenize(
      "CREATE TABLE config (path TEXT DEFAULT 'C:\\' /* users' path, id */, active BOOLEAN);",
    );
    expect(td1c.some((t) => t.unterminated)).toBe(false);
    expect(td1c.filter((t) => t.type === "LITERAL").map((t) => t.value)).toEqual(["'C:\\'"]);
    expect(td1c.some((t) => t.value === "id")).toBe(false);
    expect(td1c.some((t) => t.value === "active")).toBe(true);

    // D1D: semicolon-less statement closed with `)` followed by `--` apostrophe comment
    for (const sql of [
      "CREATE TABLE t (a TEXT DEFAULT 'C:\\') -- users' path\nCREATE TABLE u (id INT);",
      "CREATE TABLE t (a TEXT DEFAULT 'C:\\') -- users'\nCREATE TABLE u (id INT);",
    ]) {
      const td1d = tokenize(sql);
      expect(td1d.some((t) => t.unterminated)).toBe(false);
      expect(td1d.filter((t) => t.type === "LITERAL").map((t) => t.value)).toEqual(["'C:\\'"]);
      const litIdx = td1d.findIndex((t) => t.type === "LITERAL");
      expect(td1d[litIdx + 1]).toMatchObject({ type: "SYMBOL", value: ")" });
      expect(td1d[litIdx + 2]).toMatchObject({ type: "KEYWORD", value: "CREATE" });
    }

    // Predicate `comment = 'C:\'` inside CHECK (...) must stay standard SQL, not MySQL COMMENT context
    const tCheckComment = tokenize(
      "CREATE TABLE t (comment TEXT, CHECK (comment = 'C:\\')) -- users' note\nCREATE TABLE u (id INT);",
    );
    expect(tCheckComment.some((t) => t.unterminated)).toBe(false);
    expect(tCheckComment.filter((t) => t.type === "LITERAL").map((t) => t.value)).toEqual(["'C:\\'"]);

    // MySQL NO_BACKSLASH_ESCAPES inline comments
    const tNoBs1 = tokenize("CREATE TABLE t (a INT COMMENT 'C:\\'); -- users' note");
    expect(tNoBs1.some((t) => t.unterminated)).toBe(false);
    expect(tNoBs1.filter((t) => t.type === "LITERAL").map((t) => t.value)).toEqual(["'C:\\'"]);

    const tNoBs2 = tokenize("CREATE TABLE t (a INT COMMENT 'C:\\' /* users' path */, b INT);");
    expect(tNoBs2.some((t) => t.unterminated)).toBe(false);
    expect(tNoBs2.filter((t) => t.type === "LITERAL").map((t) => t.value)).toEqual(["'C:\\'"]);
    expect(tNoBs2.some((t) => t.value === "b")).toBe(true);
  });

  it("Round 4 Defects #2 & #3: cross-semicolon cache isolation (D2A-D2B), X21b/D3A-D3D, and Layer 4 edge cases (E2-plain, C21, C22, X8-ml, X8-my)", () => {
    // D2A (mixed MySQL Stmt 1 + PostgreSQL quoted table Stmt 2)
    const td2a = tokenize(
      "CREATE TABLE t (a INT COMMENT 'users\\' emails'); CREATE TABLE \"u\" (b TEXT DEFAULT 'a\\''); -- note'); CREATE TABLE v (id INT);",
    );
    expect(td2a.some((t) => t.unterminated)).toBe(false);
    expect(td2a.filter((t) => t.type === "LITERAL").map((t) => t.value)).toEqual([
      "'users\\' emails'",
      "'a\\''); -- note'",
    ]);
    expect(td2a.filter((t) => t.value.toUpperCase() === "TABLE")).toHaveLength(3);

    // D2B
    const td2b = tokenize(
      "CREATE TABLE t (a INT COMMENT '\\'*/) \\\\\\\\'); CREATE TABLE u (b TEXT DEFAULT '\\\\ ''''\\'':(;--');",
    );
    expect(td2b.some((t) => t.unterminated)).toBe(false);
    expect(td2b.filter((t) => t.type === "LITERAL").map((t) => t.value)).toEqual([
      "'\\'*/) \\\\\\\\'",
      "'\\\\ ''''\\'':(;--'",
    ]);

    // D3A (X21b)
    const td3a = tokenize("CREATE TABLE t (\n  a INT COMMENT 'users\\'); -- note'\n);");
    expect(td3a.some((t) => t.unterminated)).toBe(false);
    expect(td3a.filter((t) => t.type === "LITERAL").map((t) => t.value)).toEqual([
      "'users\\'); -- note'",
    ]);

    // D3B
    const td3b = tokenize(
      "CREATE TABLE t (a INT COMMENT 'users\\' ); -- note'); CREATE TABLE u (b TEXT DEFAULT 'C:\\');",
    );
    expect(td3b.some((t) => t.unterminated)).toBe(false);
    expect(td3b.filter((t) => t.type === "LITERAL").map((t) => t.value)).toEqual([
      "'users\\' ); -- note'",
      "'C:\\'",
    ]);

    // D3C
    const td3c = tokenize(
      "CREATE TABLE t (a INT COMMENT 'users\\' ); -- note'); CREATE TABLE u (b INT COMMENT 'unclosed",
    );
    const lits3c = td3c.filter((t) => t.type === "LITERAL");
    expect(lits3c).toHaveLength(2);
    expect(lits3c[0]).toMatchObject({ value: "'users\\' ); -- note'" });
    expect(lits3c[0].unterminated).toBeUndefined();
    expect(lits3c[1]).toMatchObject({ value: "'unclosed", unterminated: true });

    // D3D
    const td3d = tokenize(
      "CREATE TABLE t (a INT COMMENT 'users\\' ); /* note'); CREATE TABLE u (b TEXT DEFAULT 'C:\\');",
    );
    expect(td3d.some((t) => t.unterminated)).toBe(false);
    expect(td3d.filter((t) => t.type === "LITERAL").map((t) => t.value)).toEqual([
      "'users\\' ); /* note'",
      "'C:\\'",
    ]);

    // E2-plain, C21, C22, X8-ml, X8-my
    const edgeCases: Array<{ name: string; sql: string; expectedLits: string[] }> = [
      {
        name: "E2-plain",
        sql: "CREATE TABLE t (a INT COMMENT 'users\\'); emails');",
        expectedLits: ["'users\\'); emails'"],
      },
      {
        name: "C21",
        sql: "CREATE TABLE t (a INT COMMENT 'users\\'); emails'); CREATE TABLE u (b TEXT DEFAULT ' ok'); -- note'",
        expectedLits: ["'users\\'); emails'", "' ok'"],
      },
      {
        name: "C22",
        sql: "CREATE TABLE t (a TEXT DEFAULT 'C:\\', b TEXT DEFAULT ' ); ');",
        expectedLits: ["'C:\\'", "' ); '"],
      },
      {
        name: "X8-ml",
        sql: "CREATE TABLE t (\n  a TEXT DEFAULT 'C:\\', b TEXT DEFAULT '); x',\n  c INT\n);",
        expectedLits: ["'C:\\'", "'); x'"],
      },
      {
        name: "X8-my",
        sql: "CREATE TABLE t (a INT COMMENT 'users\\' emails', b INT COMMENT ' ); x')",
        expectedLits: ["'users\\' emails'", "' ); x'"],
      },
    ];

    for (const c of edgeCases) {
      const tokens = tokenize(c.sql);
      expect(tokens.some((t) => t.unterminated), c.name).toBe(false);
      expect(tokens.filter((t) => t.type === "LITERAL").map((t) => t.value), c.name).toEqual(
        c.expectedLits,
      );
    }
  });

  it("Round 4 Stress: single-line semicolon-separated dumps (S3-MIX-2000, L5, 2k MySQL, 2k C22 PG) scale in O(N) (<500ms) with zero budget exhaustion", () => {
    // S3-MIX-2000: 2,000 alternating MySQL + PG statements on a single ~109 KB line
    const mixSql = (
      "CREATE TABLE t (a INT COMMENT 'users\\' emails'); CREATE TABLE u (b TEXT DEFAULT 'C:\\', c TEXT DEFAULT ' x'); "
    ).repeat(1000);
    const startMix = performance.now();
    const mixTokens = tokenize(mixSql);
    const mixMs = performance.now() - startMix;
    expect(mixMs).toBeLessThan(500);
    expect(mixTokens.some((t) => t.unterminated)).toBe(false);
    const mixLits = mixTokens.filter((t) => t.type === "LITERAL");
    expect(mixLits).toHaveLength(3000);
    expect(mixLits[0].value).toBe("'users\\' emails'");
    expect(mixLits[1].value).toBe("'C:\\'");
    expect(mixLits[2].value).toBe("' x'");
    expect(mixLits[2997].value).toBe("'users\\' emails'");
    expect(mixLits[2998].value).toBe("'C:\\'");
    expect(mixLits[2999].value).toBe("' x'");

    // L5: 1,000 MySQL statements + 1 PG tail on a single ~49 KB line
    const l5Sql =
      "CREATE TABLE t (a INT COMMENT 'users\\' emails'); ".repeat(1000) +
      "CREATE TABLE u (b TEXT DEFAULT 'C:\\');";
    const startL5 = performance.now();
    const l5Tokens = tokenize(l5Sql);
    const l5Ms = performance.now() - startL5;
    expect(l5Ms).toBeLessThan(500);
    expect(l5Tokens.some((t) => t.unterminated)).toBe(false);
    const l5Lits = l5Tokens.filter((t) => t.type === "LITERAL");
    expect(l5Lits).toHaveLength(1001);
    expect(l5Lits[0].value).toBe("'users\\' emails'");
    expect(l5Lits[999].value).toBe("'users\\' emails'");
    expect(l5Lits[1000].value).toBe("'C:\\'");

    // 2,000 pure MySQL statements on a single ~98 KB line
    const mySql = "CREATE TABLE t (a INT COMMENT 'users\\' emails'); ".repeat(2000);
    const startMy = performance.now();
    const myTokens = tokenize(mySql);
    const myMs = performance.now() - startMy;
    expect(myMs).toBeLessThan(500);
    expect(myTokens.some((t) => t.unterminated)).toBe(false);
    const myLits = myTokens.filter((t) => t.type === "LITERAL");
    expect(myLits).toHaveLength(2000);
    expect(myLits[0].value).toBe("'users\\' emails'");
    expect(myLits[1999].value).toBe("'users\\' emails'");

    // 2,000 Attack C22 PG statements on a single ~124 KB line
    const c22Sql = "CREATE TABLE t (a TEXT DEFAULT 'C:\\', b TEXT DEFAULT ' ); '); ".repeat(2000);
    const startC22 = performance.now();
    const c22Tokens = tokenize(c22Sql);
    const c22Ms = performance.now() - startC22;
    expect(c22Ms).toBeLessThan(500);
    expect(c22Tokens.some((t) => t.unterminated)).toBe(false);
    const c22Lits = c22Tokens.filter((t) => t.type === "LITERAL");
    expect(c22Lits).toHaveLength(4000);
    expect(c22Lits[0].value).toBe("'C:\\'");
    expect(c22Lits[1].value).toBe("' ); '");
    expect(c22Lits[3998].value).toBe("'C:\\'");
    expect(c22Lits[3999].value).toBe("' ); '");
  });

  it("Round 5: Reviewer R4-2 5 repros, R4-1 parenthesized/double-comment PG apostrophes, and D3-N1..D3-N8 MySQL COMMENT cases", () => {
    // Reviewer R4-2 Repro 1: PG multi-line CHECK with `'); CREATE TABLE injected (id INT); x'`
    const rev1 = tokenize(
      "CREATE TABLE t (\n  a TEXT DEFAULT 'C:\\' CHECK (a <> '); CREATE TABLE injected (id INT); x'),\n  b INT\n);",
    );
    expect(rev1.some((t) => t.unterminated)).toBe(false);
    expect(rev1.filter((t) => t.type === "LITERAL").map((t) => t.value)).toEqual([
      "'C:\\'",
      "'); CREATE TABLE injected (id INT); x'",
    ]);
    expect(rev1.filter((t) => t.type === "KEYWORD" && t.value.toUpperCase() === "CREATE")).toHaveLength(1);

    // Reviewer R4-2 Repro 2: PG multi-line 2 columns on one line
    const rev2 = tokenize(
      "CREATE TABLE t (\n  a TEXT DEFAULT 'C:\\', b TEXT DEFAULT '); CREATE TABLE injected (id INT); x',\n  c INT\n);",
    );
    expect(rev2.some((t) => t.unterminated)).toBe(false);
    expect(rev2.filter((t) => t.type === "LITERAL").map((t) => t.value)).toEqual([
      "'C:\\'",
      "'); CREATE TABLE injected (id INT); x'",
    ]);
    expect(rev2.filter((t) => t.type === "KEYWORD" && t.value.toUpperCase() === "CREATE")).toHaveLength(1);

    // Reviewer R4-2 Repro 3: PG semicolon-less X8 variants
    for (const suffix of [
      "'); SELECT 1; x'",
      "'); DROP TABLE y; x'",
      "'); CREATE TABLE injected (id INT); x'",
    ]) {
      const rev3 = tokenize(`CREATE TABLE t (a TEXT DEFAULT 'C:\\', b TEXT DEFAULT ${suffix})`);
      expect(rev3.some((t) => t.unterminated), suffix).toBe(false);
      expect(rev3.filter((t) => t.type === "LITERAL").map((t) => t.value), suffix).toEqual([
        "'C:\\'",
        suffix,
      ]);
      expect(
        rev3.filter((t) => t.type === "KEYWORD" && t.value.toUpperCase() === "CREATE"),
        suffix,
      ).toHaveLength(1);
    }

    // Reviewer R4-2 Repro 4: MySQL COMMENT single-line & multi-line with trailing `broken'`
    const rev4Cases: Array<[string, string]> = [
      [
        "CREATE TABLE t (a INT COMMENT 'users\\'); CREATE TABLE injected (id INT); broken');",
        "'users\\'); CREATE TABLE injected (id INT); broken'",
      ],
      [
        "CREATE TABLE t (a INT COMMENT 'users\\'); SELECT 1; broken');",
        "'users\\'); SELECT 1; broken'",
      ],
      [
        "CREATE TABLE t (\n  a INT COMMENT 'users\\'); CREATE TABLE injected (id INT); broken',\n  b INT\n);",
        "'users\\'); CREATE TABLE injected (id INT); broken'",
      ],
    ];
    for (const [sql, expectedLit] of rev4Cases) {
      const toks = tokenize(sql);
      expect(toks.some((t) => t.unterminated), sql).toBe(false);
      expect(toks.filter((t) => t.type === "LITERAL").map((t) => t.value), sql).toEqual([expectedLit]);
      expect(toks.filter((t) => t.type === "KEYWORD" && t.value.toUpperCase() === "CREATE"), sql).toHaveLength(1);
    }

    // Reviewer R4-2 Repro 5: MySQL multi-statement single line with `--` fake table inside COMMENT
    const rev5 = tokenize(
      "CREATE TABLE t (a INT COMMENT 'users\\'); CREATE TABLE fake (x INT); -- note'); CREATE TABLE u (id INT);",
    );
    expect(rev5.some((t) => t.unterminated)).toBe(false);
    expect(rev5.filter((t) => t.type === "LITERAL").map((t) => t.value)).toEqual([
      "'users\\'); CREATE TABLE fake (x INT); -- note'",
    ]);
    expect(rev5.filter((t) => t.type === "KEYWORD" && t.value.toUpperCase() === "CREATE")).toHaveLength(2);

    // R4-1: PG parenthesized & double-comment apostrophe variants + SELECT comment = 'C:\'; -- users';
    const r41PgCases = [
      "CREATE TABLE config (\n  path TEXT DEFAULT 'C:\\', -- (for users')\n  active BOOLEAN\n);",
      "CREATE TABLE config (\n  path TEXT DEFAULT 'C:\\', -- (users' data)\n  active BOOLEAN\n);",
      "CREATE TABLE config (\n  path TEXT DEFAULT 'C:\\', -- (users' default)\n  active BOOLEAN\n);",
      "CREATE TABLE config (\n  path TEXT DEFAULT 'C:\\', -- (users' comment)\n  active BOOLEAN\n);",
      "CREATE TABLE config (\n  path TEXT DEFAULT 'C:\\', -- (users' data);\n  active BOOLEAN\n);",
      "CREATE TABLE config (\n  path TEXT DEFAULT 'C:\\', /* (for users')\n  more comment */\n  active BOOLEAN\n);",
      "CREATE TABLE config (\n  path TEXT DEFAULT 'C:\\', -- users' -- note\n  active BOOLEAN\n);",
      "CREATE TABLE config (\n  path TEXT DEFAULT 'C:\\', -- users' /* note\n  active BOOLEAN\n);",
      "CREATE TABLE config (\n  path TEXT DEFAULT 'C:\\', -- users' default -- note\n  active BOOLEAN\n);",
    ];
    for (const sql of r41PgCases) {
      const toks = tokenize(sql);
      expect(toks.some((t) => t.unterminated), sql).toBe(false);
      expect(toks.filter((t) => t.type === "LITERAL").map((t) => t.value), sql).toEqual(["'C:\\'"]);
      expect(toks.some((t) => t.value === "active"), sql).toBe(true);
    }

    for (const sql of [
      "CREATE TABLE t (a TEXT DEFAULT 'C:\\') -- (for users')\nCREATE TABLE u (id INT);",
      "CREATE TABLE t (a TEXT DEFAULT 'C:\\'); -- (for users');\nCREATE TABLE u (id INT);",
    ]) {
      const toks = tokenize(sql);
      expect(toks.some((t) => t.unterminated), sql).toBe(false);
      expect(toks.filter((t) => t.type === "LITERAL").map((t) => t.value), sql).toEqual(["'C:\\'"]);
      expect(toks.filter((t) => t.type === "KEYWORD" && t.value.toUpperCase() === "CREATE"), sql).toHaveLength(2);
    }

    const selectCommentEq = tokenize("SELECT comment = 'C:\\'; -- users';");
    expect(selectCommentEq.some((t) => t.unterminated)).toBe(false);
    expect(selectCommentEq.filter((t) => t.type === "LITERAL").map((t) => t.value)).toEqual(["'C:\\'"]);
    expect(selectCommentEq[selectCommentEq.length - 1]).toMatchObject({ type: "SYMBOL", value: ";" });

    // D3-N1..D3-N7: MySQL COMMENT cases containing `'); <STMT>;`
    const d3nCleanCases: Array<{ name: string; sql: string; expectedLits: string[] }> = [
      {
        name: "D3-N1",
        sql: "CREATE TABLE t (a INT COMMENT 'example: foo\\'); DROP TABLE users; ');",
        expectedLits: ["'example: foo\\'); DROP TABLE users; '"],
      },
      {
        name: "D3-N2",
        sql: "CREATE TABLE t (\n  a INT COMMENT 'example: foo\\'); DROP TABLE users; '\n);",
        expectedLits: ["'example: foo\\'); DROP TABLE users; '"],
      },
      {
        name: "D3-N3",
        sql: "CREATE TABLE logs (payload TEXT COMMENT 'SQLi test: \\'); DROP TABLE users; --');",
        expectedLits: ["'SQLi test: \\'); DROP TABLE users; --'"],
      },
      {
        name: "D3-N4",
        sql: "CREATE TABLE logs (\n  payload TEXT COMMENT 'SQLi test: \\'); DROP TABLE users; --',\n  id INT\n);",
        expectedLits: ["'SQLi test: \\'); DROP TABLE users; --'"],
      },
      {
        name: "D3-N5",
        sql: "CREATE TABLE t (a INT COMMENT 'foo\\'); SELECT 1; '); CREATE TABLE u (b TEXT DEFAULT 'C:\\');",
        expectedLits: ["'foo\\'); SELECT 1; '", "'C:\\'"],
      },
      {
        name: "D3-N6",
        sql: "CREATE TABLE t (a INT) ENGINE=InnoDB COMMENT='example: \\'; SELECT 1; ';",
        expectedLits: ["'example: \\'; SELECT 1; '"],
      },
      {
        name: "D3-N7",
        sql: "CREATE TABLE t (\n  a INT COMMENT 'users\\' ); -- note', -- real sql comment\n  b INT\n);",
        expectedLits: ["'users\\' ); -- note'"],
      },
    ];
    for (const c of d3nCleanCases) {
      const toks = tokenize(c.sql);
      expect(toks.some((t) => t.unterminated), c.name).toBe(false);
      expect(toks.filter((t) => t.type === "LITERAL").map((t) => t.value), c.name).toEqual(c.expectedLits);
    }

    // D3-N8: Statement 1 clean MySQL COMMENT + Statement 2 genuinely unclosed literal
    const d3n8 = tokenize(
      "CREATE TABLE t (a INT COMMENT 'foo\\'); SELECT 1; --'); CREATE TABLE u (b INT COMMENT 'unclosed",
    );
    const d3n8Lits = d3n8.filter((t) => t.type === "LITERAL");
    expect(d3n8Lits).toHaveLength(2);
    expect(d3n8Lits[0]).toMatchObject({ value: "'foo\\'); SELECT 1; --'" });
    expect(d3n8Lits[0].unterminated).toBeUndefined();
    expect(d3n8Lits[1]).toMatchObject({ value: "'unclosed", unterminated: true });
  });

  it("Round 5 Perf: R4-DOS1 (98 KB /**/), R4-DOS2 (98 KB /**/ + */), and 2,000-column multi-line PG table complete in O(N) (<500ms)", () => {
    // R4-DOS1: 98 KB empty /**/ gadget (byte-proportional step accounting prevents 64x re-scans)
    const unit = "'\\' , ' [ ' ] , ";
    const prefix1 = unit.repeat(60) + ";";
    const m1 = Math.floor((98_000 - prefix1.length - 3) / 4);
    const r4Dos1Sql = prefix1 + "/**/".repeat(m1) + "xyz";
    const start1 = performance.now();
    const dos1Tokens = tokenize(r4Dos1Sql);
    expect(performance.now() - start1).toBeLessThan(500);
    expect(dos1Tokens.length).toBeGreaterThan(0);

    // R4-DOS2: 98 KB uncacheable /**/ + stray */ where both sides die
    const prefix2 = unit.repeat(60);
    const m2 = Math.floor((98_000 - prefix2.length - 2) / 4);
    const r4Dos2Sql = prefix2 + "/**/".repeat(m2) + "*/";
    const start2 = performance.now();
    const dos2Tokens = tokenize(r4Dos2Sql);
    expect(performance.now() - start2).toBeLessThan(500);
    expect(dos2Tokens.length).toBeGreaterThan(0);

    // Multi-line 2,000-column PG table with trailing-backslash DEFAULTs (single-pass stmt cache)
    const cols = Array.from(
      { length: 2000 },
      (_, idx) => `  c${idx} TEXT DEFAULT 'C:\\' -- users' col ${idx}`,
    ).join(",\n");
    const mlPg2000 = `CREATE TABLE big_pg (\n${cols}\n);`;
    const start3 = performance.now();
    const mlTokens = tokenize(mlPg2000);
    expect(performance.now() - start3).toBeLessThan(500);
    expect(mlTokens.some((t) => t.unterminated)).toBe(false);
    const mlLits = mlTokens.filter((t) => t.type === "LITERAL");
    expect(mlLits).toHaveLength(2000);
    expect(mlLits[0].value).toBe("'C:\\'");
    expect(mlLits[1999].value).toBe("'C:\\'");
  });

  it("Round 6 Items #1 & #2: Phase 2 balanced-statement sync (PG, MySQL, mixed-dialect) and cacheEndForWinner boundary isolation", () => {
    // PG Phase 2 cases (P2-1..P2-10, R5-BUG1A..K)
    const pgPhase2Cases: Array<{ name: string; sql: string; expectedLits: string[]; expectedCreates: number }> = [
      {
        name: "P2-1",
        sql: "CREATE TABLE t (a TEXT DEFAULT 'C:\\'); CREATE TABLE u (b TEXT DEFAULT ');');",
        expectedLits: ["'C:\\'", "');'"],
        expectedCreates: 2,
      },
      {
        name: "P2-2",
        sql: "CREATE TABLE t (a TEXT DEFAULT 'C:\\'); CREATE TABLE u (b TEXT DEFAULT ') CREATE TABLE v (id INT)');",
        expectedLits: ["'C:\\'", "') CREATE TABLE v (id INT)'"],
        expectedCreates: 2,
      },
      {
        name: "P2-3",
        sql: "CREATE TABLE t (a TEXT DEFAULT 'C:\\'); CREATE TABLE u (b TEXT DEFAULT ' ) --', c INT);",
        expectedLits: ["'C:\\'", "' ) --'"],
        expectedCreates: 2,
      },
      {
        name: "P2-4",
        sql: "CREATE TABLE t (a TEXT); ALTER TABLE t ALTER COLUMN a SET DEFAULT 'C:\\'; CREATE TABLE u (b TEXT DEFAULT ';', c INT);",
        expectedLits: ["'C:\\'", "';'"],
        expectedCreates: 2,
      },
      {
        name: "P2-5",
        sql: "SELECT 'C:\\'; CREATE TABLE u (b TEXT DEFAULT ';', c INT);",
        expectedLits: ["'C:\\'", "';'"],
        expectedCreates: 1,
      },
      {
        name: "P2-6",
        sql: "CREATE TABLE t (a TEXT DEFAULT 'C:\\'); CREATE TABLE u (b TEXT DEFAULT ');',\n  c INT\n);",
        expectedLits: ["'C:\\'", "');'"],
        expectedCreates: 2,
      },
      {
        name: "P2-7",
        sql: "CREATE TABLE t (a TEXT DEFAULT 'C:\\') CREATE TABLE u (b TEXT DEFAULT ') CREATE TABLE v (id INT)');",
        expectedLits: ["'C:\\'", "') CREATE TABLE v (id INT)'"],
        expectedCreates: 2,
      },
      {
        name: "P2-8",
        sql: "SELECT 'C:\\'; CREATE TABLE u (b TEXT DEFAULT ' CREATE TABLE v (id INT)');",
        expectedLits: ["'C:\\'", "' CREATE TABLE v (id INT)'"],
        expectedCreates: 1,
      },
      {
        name: "P2-9",
        sql: "SELECT 'C:\\'; CREATE TABLE u (b TEXT DEFAULT ' ALTER TABLE x ADD c INT');",
        expectedLits: ["'C:\\'", "' ALTER TABLE x ADD c INT'"],
        expectedCreates: 1,
      },
      {
        name: "P2-10",
        sql: "CREATE TABLE t (a TEXT DEFAULT 'C:\\'); CREATE TABLE u (b TEXT CHECK (b <> ');'), c INT);",
        expectedLits: ["'C:\\'", "');'"],
        expectedCreates: 2,
      },
      {
        name: "R5-BUG1A",
        sql: "CREATE TABLE t (a TEXT DEFAULT 'C:\\'); CREATE TABLE u (b TEXT DEFAULT ' ) -- note', c INT);",
        expectedLits: ["'C:\\'", "' ) -- note'"],
        expectedCreates: 2,
      },
      {
        name: "R5-BUG1B",
        sql: "CREATE TABLE t (a TEXT DEFAULT 'C:\\'); CREATE TABLE u (b TEXT DEFAULT ' ); CREATE TABLE injected (id INT); ', c INT);",
        expectedLits: ["'C:\\'", "' ); CREATE TABLE injected (id INT); '"],
        expectedCreates: 2,
      },
      {
        name: "R5-BUG1D",
        sql: "CREATE TABLE t (a TEXT DEFAULT 'C:\\') CREATE TABLE u (b TEXT DEFAULT ' ) -- note', c INT);",
        expectedLits: ["'C:\\'", "' ) -- note'"],
        expectedCreates: 2,
      },
      {
        name: "R5-BUG1I",
        sql: "CREATE TABLE t (a TEXT DEFAULT 'C:\\'); CREATE TABLE u (b TEXT DEFAULT ' ) -- note'); CREATE TABLE v (id INT);",
        expectedLits: ["'C:\\'", "' ) -- note'"],
        expectedCreates: 3,
      },
      {
        name: "R5-BUG1K",
        sql: "CREATE TABLE t (a TEXT DEFAULT 'C:\\'); CREATE TABLE u (b TEXT CHECK (b IN (' ); ', 'ok')), c INT);",
        expectedLits: ["'C:\\'", "' ); '", "'ok'"],
        expectedCreates: 2,
      },
    ];

    for (const c of pgPhase2Cases) {
      const toks = tokenize(c.sql);
      expect(toks.some((t) => t.unterminated), c.name).toBe(false);
      expect(toks.filter((t) => t.type === "LITERAL").map((t) => t.value), c.name).toEqual(c.expectedLits);
      expect(toks.filter((t) => t.type === "KEYWORD" && t.value.toUpperCase() === "CREATE"), c.name).toHaveLength(
        c.expectedCreates,
      );
    }

    // MySQL Phase 2 cases (Reviewer 1 MySQL #1..#5 & R5-BUG1M1..M3)
    const mysqlPhase2Cases: Array<{ name: string; sql: string; expectedLits: string[]; expectedCreates: number }> = [
      {
        name: "Rev1-MySQL-1",
        sql: "CREATE TABLE t (a INT COMMENT 'users\\' emails'); CREATE TABLE u (b TEXT DEFAULT ' ); ');",
        expectedLits: ["'users\\' emails'", "' ); '"],
        expectedCreates: 2,
      },
      {
        name: "Rev1-MySQL-2",
        sql: "CREATE TABLE t (a INT COMMENT 'users\\' emails'); CREATE TABLE u (b TEXT DEFAULT ' ); -- note');",
        expectedLits: ["'users\\' emails'", "' ); -- note'"],
        expectedCreates: 2,
      },
      {
        name: "Rev1-MySQL-3",
        sql: "CREATE TABLE t (a INT COMMENT 'users\\' emails'); CREATE TABLE u (b INT COMMENT ' ); ');",
        expectedLits: ["'users\\' emails'", "' ); '"],
        expectedCreates: 2,
      },
      {
        name: "Rev1-MySQL-4",
        sql: "CREATE TABLE t (a INT COMMENT 'users\\' emails'); CREATE TABLE u (b ENUM(' ); ', 'ok'));",
        expectedLits: ["'users\\' emails'", "' ); '", "'ok'"],
        expectedCreates: 2,
      },
      {
        name: "Rev1-MySQL-5",
        sql: "CREATE TABLE t (a TEXT DEFAULT 'users\\' info'); CREATE TABLE u (b TEXT DEFAULT ' ); ');",
        expectedLits: ["'users\\' info'", "' ); '"],
        expectedCreates: 2,
      },
      {
        name: "R5-BUG1M1",
        sql: "CREATE TABLE t (a INT COMMENT 'foo\\' + (1 + ', b INT); CREATE TABLE u (c INT, \"x' )) --\" TEXT, d INT);",
        expectedLits: ["'foo\\' + (1 + '"],
        expectedCreates: 2,
      },
      {
        name: "R5-BUG1M2",
        sql: "CREATE TABLE t (a INT COMMENT 'foo\\' + (1 + ', b INT); CREATE TABLE u (c INT, \"x' )); CREATE TABLE injected (id INT); \" TEXT, d INT);",
        expectedLits: ["'foo\\' + (1 + '"],
        expectedCreates: 2,
      },
      {
        name: "R5-BUG1M3",
        sql: "CREATE TABLE t (a INT COMMENT 'foo\\' + (1 + ', b INT); CREATE TABLE u (c TEXT DEFAULT ' )); ', d INT);",
        expectedLits: ["'foo\\' + (1 + '", "' )); '"],
        expectedCreates: 2,
      },
    ];

    for (const c of mysqlPhase2Cases) {
      const toks = tokenize(c.sql);
      expect(toks.some((t) => t.unterminated), c.name).toBe(false);
      expect(toks.filter((t) => t.type === "LITERAL").map((t) => t.value), c.name).toEqual(c.expectedLits);
      expect(toks.filter((t) => t.type === "KEYWORD" && t.value.toUpperCase() === "CREATE"), c.name).toHaveLength(
        c.expectedCreates,
      );
    }

    // Reviewer 1 #9 (Mixed PG Stmt 1 + MySQL Stmt 2 COMMENT) & MySQL Stmt 1 + PG Stmt 2
    const rev1Num9 = tokenize(
      "CREATE TABLE t (a TEXT DEFAULT 'C:\\') CREATE TABLE u (b TEXT DEFAULT ' ) ; ', c INT COMMENT 'users\\' ok');",
    );
    expect(rev1Num9.some((t) => t.unterminated)).toBe(false);
    expect(rev1Num9.filter((t) => t.type === "LITERAL").map((t) => t.value)).toEqual([
      "'C:\\'",
      "' ) ; '",
      "'users\\' ok'",
    ]);

    const mysqlThenPg = tokenize(
      "CREATE TABLE t (a INT COMMENT 'example: foo\\'); DROP TABLE users '); CREATE TABLE u (b TEXT DEFAULT 'C:\\');",
    );
    expect(mysqlThenPg.some((t) => t.unterminated)).toBe(false);
    expect(mysqlThenPg.filter((t) => t.type === "LITERAL").map((t) => t.value)).toEqual([
      "'example: foo\\'); DROP TABLE users '",
      "'C:\\'",
    ]);

    // PG Stmt 1 + genuinely unclosed literal in Stmt 2 (afterSemiPending quote kill)
    const pgThenUnclosed = tokenize(
      "CREATE TABLE t (a TEXT DEFAULT 'C:\\'); CREATE TABLE u (b TEXT DEFAULT ' ); ', c TEXT DEFAULT ' unclosed",
    );
    const pgUnclosedLits = pgThenUnclosed.filter((t) => t.type === "LITERAL");
    expect(pgUnclosedLits).toHaveLength(3);
    expect(pgUnclosedLits[0]).toMatchObject({ value: "'C:\\'" });
    expect(pgUnclosedLits[0].unterminated).toBeUndefined();
    expect(pgUnclosedLits[1]).toMatchObject({ value: "' ); '" });
    expect(pgUnclosedLits[1].unterminated).toBeUndefined();
    expect(pgUnclosedLits[2]).toMatchObject({ value: "' unclosed", unterminated: true });

    // Item #2: cacheEndForWinner must not leak Statement 1 PG decision across semicolon-less DDL boundary
    const item2 = tokenize(
      "CREATE TABLE \"t\" (a TEXT DEFAULT 'C:\\') CREATE TABLE u (b TEXT DEFAULT ' ) -- note', c INT COMMENT 'a\\'); -- x');",
    );
    expect(item2.some((t) => t.unterminated)).toBe(false);
    expect(item2.filter((t) => t.type === "LITERAL").map((t) => t.value)).toEqual([
      "'C:\\'",
      "' ) -- note'",
      "'a\\'); -- x'",
    ]);
  });

  it("Round 6 Items #3a, #3b, #3c & #4: PG COMMENT ON (all targets), 2-stmt PG trailing --, block-comment symmetry, and inline MySQL COMMENT context", () => {
    // Item #3a: All PG-only COMMENT ON targets (single, two-word, signature, scoped)
    const commentOnTargets = [
      "COMMENT ON VIEW v",
      "COMMENT ON INDEX idx_a",
      "COMMENT ON SCHEMA s",
      "COMMENT ON TYPE my_type",
      "COMMENT ON SEQUENCE seq_a",
      "COMMENT ON TRIGGER trig_a",
      "COMMENT ON TRIGGER trig_a ON orders",
      "COMMENT ON FUNCTION fn_a",
      "COMMENT ON FUNCTION public.fn_a(int, varchar(20))",
      "COMMENT ON PROCEDURE proc_a(int)",
      "COMMENT ON DATABASE mydb",
      "COMMENT ON DOMAIN email_dom",
      "COMMENT ON ROLE app_role",
      "COMMENT ON EXTENSION pgcrypto",
      "COMMENT ON POLICY p_read ON orders",
      "COMMENT ON RULE r_ins ON orders",
      "COMMENT ON CONSTRAINT fk_a ON orders",
      "COMMENT ON CONSTRAINT chk_pos ON DOMAIN email_dom",
      "COMMENT ON MATERIALIZED VIEW mv_sales",
      "COMMENT ON FOREIGN TABLE ft_ext",
      "COMMENT ON EVENT TRIGGER ev_ddl",
    ];
    for (const prefix of commentOnTargets) {
      const tKeep = tokenize(`${prefix} IS 'C:\\'; CREATE TABLE t2 (id INT PRIMARY KEY); -- users'`);
      expect(tKeep.some((t) => t.unterminated), prefix).toBe(false);
      expect(
        tKeep.filter((t) => t.type === "LITERAL" && t.value.startsWith("'")).map((t) => t.value),
        prefix,
      ).toEqual(["'C:\\'"]);
      expect(tKeep.filter((t) => t.type === "KEYWORD" && t.value.toUpperCase() === "CREATE"), prefix).toHaveLength(1);

      const tInject = tokenize(`${prefix} IS 'C:\\'; -- users'; CREATE TABLE injected (id INT);`);
      expect(tInject.some((t) => t.unterminated), prefix).toBe(false);
      expect(
        tInject.filter((t) => t.type === "LITERAL" && t.value.startsWith("'")).map((t) => t.value),
        prefix,
      ).toEqual(["'C:\\'"]);
      expect(tInject.some((t) => t.type === "KEYWORD" && t.value.toUpperCase() === "CREATE"), prefix).toBe(false);
    }

    // Item #3b: 2-stmt PG + trailing -- (F1-5..F1-9, F1-10_note, R5-4b) + non-regression MY-SL-DEF/MY-REV-3
    const item3bPgCases = [
      "CREATE TABLE t1 (a TEXT DEFAULT 'C:\\'); CREATE TABLE t2 (id INT PRIMARY KEY); -- (users')",
      "CREATE TABLE t1 (id INT PRIMARY KEY);\nALTER TABLE t1 ADD COLUMN root TEXT DEFAULT 'C:\\'; CREATE TABLE t2 (id INT PRIMARY KEY); -- users'",
      "UPDATE users SET comment = 'C:\\'; CREATE TABLE orders (id INT PRIMARY KEY); -- users' AND note",
      "SET app.root = 'C:\\'; CREATE TABLE t2 (id INT PRIMARY KEY); -- users'",
      "CREATE TABLE t (a TEXT DEFAULT 'C:\\'); CREATE TABLE u (b INT); -- (for users')",
      "CREATE TABLE t (a TEXT DEFAULT 'C:\\'); CREATE TABLE u (b INT); -- note: users' )",
      "CREATE TABLE t (a TEXT DEFAULT 'C:\\'); SELECT 1; -- (users')",
      "CREATE TABLE files (\n  id INT PRIMARY KEY,\n  root_dir TEXT DEFAULT 'C:\\', -- users' ); CREATE TABLE injected (id INT,\n  owner_id INT NOT NULL\n);",
    ];
    for (const sql of item3bPgCases) {
      const toks = tokenize(sql);
      expect(toks.some((t) => t.unterminated), sql).toBe(false);
      expect(
        toks.filter((t) => t.type === "LITERAL" && t.value.startsWith("'")).map((t) => t.value),
        sql,
      ).toEqual(["'C:\\'"]);
    }

    const mySlDef = tokenize(
      "CREATE TABLE `t` (a VARCHAR(100) DEFAULT 'users\\' ); -- note'); CREATE TABLE u (id INT);",
    );
    expect(mySlDef.some((t) => t.unterminated)).toBe(false);
    expect(
      mySlDef.filter((t) => t.type === "LITERAL" && t.value.startsWith("'")).map((t) => t.value),
    ).toEqual(["'users\\' ); -- note'"]);
    expect(mySlDef.filter((t) => t.type === "KEYWORD" && t.value.toUpperCase() === "CREATE")).toHaveLength(2);

    // Item #3c: Block-comment symmetry (F2-1..F2-4, R5-BUG1G, F2-5_mysql, decoy /* -- */)
    const f2PgCases = [
      "CREATE TABLE files (\n  id INT PRIMARY KEY,\n  root_dir TEXT DEFAULT 'C:\\' CHECK (note <> ' ); CREATE TABLE injected (id INT /*'),\n  -- owner reference\n  owner_id INT NOT NULL /* fk */\n);",
      "CREATE TABLE files (\n  id INT PRIMARY KEY,\n  root_dir TEXT DEFAULT 'C:\\' CHECK (note <> ' , evil_col INT /*'),\n  -- owner reference\n  owner_id INT NOT NULL /* fk */\n);",
      "CREATE TABLE files (\n  a TEXT DEFAULT 'C:\\', b TEXT DEFAULT ' ); CREATE TABLE injected (id INT /*',\n  -- normal comment\n  c INT NOT NULL /* note */\n);",
      "CREATE TABLE files (\n  id INT PRIMARY KEY,\n  root_dir TEXT DEFAULT 'C:\\' CHECK (note <> ' ); CREATE TABLE injected (id INT /*'),\n  owner_id INT NOT NULL -- trailing comment */\n);",
      "CREATE TABLE t (\n  a TEXT DEFAULT 'C:\\' CHECK (x <> ' ); CREATE TABLE injected ( /*'),\n  b INT -- real comment\n  /* */\n);",
    ];
    for (const sql of f2PgCases) {
      const toks = tokenize(sql);
      expect(toks.some((t) => t.unterminated), sql).toBe(false);
      expect(toks.filter((t) => t.type === "KEYWORD" && t.value.toUpperCase() === "CREATE"), sql).toHaveLength(1);
      expect(toks.filter((t) => t.type === "LITERAL")[0].value, sql).toBe("'C:\\'");
    }

    const f2MysqlCases = [
      "CREATE TABLE t (\n  a VARCHAR(100) DEFAULT 'users\\' ); CREATE TABLE injected (id INT /*',\n  -- normal comment\n  b INT NOT NULL /* fk */\n) ENGINE=InnoDB;",
      "CREATE TABLE t (\n  a VARCHAR(100) DEFAULT 'users\\' , evil_col INT /*',\n  -- normal comment\n  b INT NOT NULL /* fk */\n) ENGINE=InnoDB;",
    ];
    for (const sql of f2MysqlCases) {
      const toks = tokenize(sql);
      expect(toks.some((t) => t.unterminated), sql).toBe(false);
      expect(toks.filter((t) => t.type === "KEYWORD" && t.value.toUpperCase() === "CREATE"), sql).toHaveLength(1);
      expect(toks.filter((t) => t.type === "IDENTIFIER").some((t) => t.value === "b"), sql).toBe(true);
    }

    // Item #4: isInlineMySqlCommentContext (F3-1..F3-4, INSERT SET, valid MySQL CREATE/ALTER TABLE COMMENT =)
    const f31 = tokenize("UPDATE users SET name = 'a', comment = 'C:\\'; -- users' AND note");
    expect(f31.filter((t) => t.type === "LITERAL").map((t) => t.value)).toEqual(["'a'", "'C:\\'"]);

    const f32 = tokenize("SELECT a, comment = 'C:\\'; -- users' AND note");
    expect(f32.filter((t) => t.type === "LITERAL").map((t) => t.value)).toEqual(["'C:\\'"]);

    const f33 = tokenize("UPDATE users SET name = 'a', comment = 'C:\\'; CREATE TABLE orders (id INT PRIMARY KEY); -- users' AND note");
    expect(f33.filter((t) => t.type === "LITERAL").map((t) => t.value)).toEqual(["'a'", "'C:\\'"]);
    expect(f33.filter((t) => t.type === "KEYWORD" && t.value.toUpperCase() === "CREATE")).toHaveLength(1);

    const f34 = tokenize("UPDATE users SET name = 'a', comment = 'C:\\'; -- users'; CREATE TABLE injected (id INT);");
    expect(f34.filter((t) => t.type === "LITERAL").map((t) => t.value)).toEqual(["'a'", "'C:\\'"]);
    expect(f34.some((t) => t.type === "KEYWORD" && t.value.toUpperCase() === "CREATE")).toBe(false);

    const insertSet = tokenize("INSERT INTO users SET a = 1, comment = 'C:\\'; -- users' AND note");
    expect(insertSet.filter((t) => t.type === "LITERAL" && t.value.startsWith("'")).map((t) => t.value)).toEqual([
      "'C:\\'",
    ]);

    // Valid MySQL table COMMENT = preserved (incl. ALTER TABLE select COMMENT = and semicolon-less UPDATE/SELECT)
    const alterSelect = tokenize("ALTER TABLE select COMMENT = 'users\\'; -- note';");
    expect(alterSelect.some((t) => t.unterminated)).toBe(false);
    expect(alterSelect.filter((t) => t.type === "LITERAL").map((t) => t.value)).toEqual(["'users\\'; -- note'"]);

    const globalTempComment = tokenize(
      "CREATE GLOBAL TEMPORARY TABLE tmp (a INT) ENGINE=InnoDB, COMMENT = 'users\\'; -- note';",
    );
    expect(globalTempComment.some((t) => t.unterminated)).toBe(false);
    expect(globalTempComment.filter((t) => t.type === "LITERAL").map((t) => t.value)).toEqual(["'users\\'; -- note'"]);

    const nosemiMyThenUpdate = tokenize(
      "CREATE TABLE t (a INT) COMMENT = 'users\\'; -- note'\nUPDATE u SET a = 1::int, comment = 'C:\\'; -- x'; CREATE TABLE injected (id INT);",
    );
    expect(nosemiMyThenUpdate.some((t) => t.unterminated)).toBe(false);
    expect(
      nosemiMyThenUpdate.filter((t) => t.type === "LITERAL" && t.value.startsWith("'")).map((t) => t.value),
    ).toEqual(["'users\\'; -- note'", "'C:\\'"]);
    expect(nosemiMyThenUpdate.filter((t) => t.type === "KEYWORD" && t.value.toUpperCase() === "CREATE")).toHaveLength(1);

    const nosemiMyThenSelect = tokenize(
      "CREATE TABLE t (a INT) COMMENT = 'users\\'; -- note'\nSELECT a::text, comment = 'C:\\'; -- x'; CREATE TABLE injected (id INT);",
    );
    expect(nosemiMyThenSelect.some((t) => t.unterminated)).toBe(false);
    expect(
      nosemiMyThenSelect.filter((t) => t.type === "LITERAL" && t.value.startsWith("'")).map((t) => t.value),
    ).toEqual(["'users\\'; -- note'", "'C:\\'"]);
    expect(nosemiMyThenSelect.filter((t) => t.type === "KEYWORD" && t.value.toUpperCase() === "CREATE")).toHaveLength(1);
  });

  it("Round 6 Items #5 & #6: multi-line [...] / \"...\" / `...` parity (R5-4a) and guarded parenDepth = 0 reset", () => {
    // Item #5: R5-4a multi-line ARRAY[...], multi-line double-quoted & backtick identifiers
    const r54a = tokenize(
      "CREATE TABLE t (\n  path TEXT DEFAULT 'C:\\', x INT[] DEFAULT ARRAY[1, -- users'\n    2\n  ]\n);",
    );
    expect(r54a.some((t) => t.unterminated)).toBe(false);
    expect(r54a.filter((t) => t.type === "LITERAL" && t.value.startsWith("'")).map((t) => t.value)).toEqual(["'C:\\'"]);
    expect(r54a.some((t) => t.type === "IDENTIFIER" && t.value === "x")).toBe(true);

    const mlDquote = tokenize(
      'CREATE TABLE t (\n  path TEXT DEFAULT \'C:\\\', "col\nname -- users\'" TEXT\n);',
    );
    expect(mlDquote.some((t) => t.unterminated)).toBe(false);
    expect(mlDquote.filter((t) => t.type === "LITERAL").map((t) => t.value)).toEqual(["'C:\\'"]);

    const mlBtick = tokenize(
      "CREATE TABLE t (\n  path TEXT DEFAULT 'C:\\', `col\nname -- users'` TEXT\n);",
    );
    expect(mlBtick.some((t) => t.unterminated)).toBe(false);
    expect(mlBtick.filter((t) => t.type === "LITERAL").map((t) => t.value)).toEqual(["'C:\\'"]);

    // Item #6: Non-reset cases inside CREATE TABLE (...) must keep parenDepth > 0
    const nonResetCases = [
      "CREATE TABLE t (\n  id INT,\n  CHECK (EXISTS (SELECT 1 FROM a JOIN create index ON a.id = index.id)),\n  path TEXT DEFAULT 'C:\\', -- users';\n  active BOOLEAN\n);",
      "CREATE TABLE t (\n  id INT,\n  CHECK (EXISTS (SELECT 1 FROM a JOIN ONLY create index ON a.id = index.id)),\n  path TEXT DEFAULT 'C:\\', -- users';\n  active BOOLEAN\n);",
      "CREATE TABLE t (\n  id INT,\n  CHECK (EXISTS (SELECT 1 FROM a JOIN LATERAL create index ON a.id = index.id)),\n  path TEXT DEFAULT 'C:\\', -- users';\n  active BOOLEAN\n);",
      "CREATE TABLE t (\n  create table CHECK (id > 0),\n  path TEXT DEFAULT 'C:\\', -- users';\n  active BOOLEAN\n);",
      "CREATE TABLE t (\n  create table NOT NULL,\n  path TEXT DEFAULT 'C:\\', -- users';\n  active BOOLEAN\n);",
      "CREATE TABLE t (\n  create unique,\n  path TEXT DEFAULT 'C:\\', -- users';\n  active BOOLEAN\n);",
      "CREATE TABLE t (\n  alter table,\n  path TEXT DEFAULT 'C:\\', -- users';\n  active BOOLEAN\n);",
    ];
    for (const sql of nonResetCases) {
      const toks = tokenize(sql);
      expect(toks.some((t) => t.unterminated), sql).toBe(false);
      expect(
        toks.filter((t) => t.type === "LITERAL" && t.value.startsWith("'")).map((t) => t.value),
        sql,
      ).toEqual(["'C:\\'"]);
      expect(toks.some((t) => t.type === "IDENTIFIER" && t.value === "active"), sql).toBe(true);
    }

    // Item #6: Positive unclosed-table recoveries still reset parenDepth = 0
    const positiveRecoveries = [
      "CREATE TABLE a (id INT\nCREATE TABLE b (path TEXT DEFAULT 'C:\\'); -- users';",
      "CREATE TABLE a (\nCREATE TABLE b (path TEXT DEFAULT 'C:\\'); -- users';",
      "CREATE TABLE a (id INT,\nCREATE TABLE b (path TEXT DEFAULT 'C:\\'); -- users';",
      "CREATE TABLE a (id INT\nCREATE UNIQUE INDEX idx ON b (x);\nCREATE TABLE b (path TEXT DEFAULT 'C:\\'); -- users';",
    ];
    for (const sql of positiveRecoveries) {
      const toks = tokenize(sql);
      expect(toks.some((t) => t.unterminated), sql).toBe(false);
      expect(toks.filter((t) => t.type === "LITERAL").map((t) => t.value), sql).toEqual(["'C:\\'"]);
    }
  });

  it("Round 6 Perf & DoS: Phase 2 stress, 20k-arg COMMENT ON, 98 KB /*--*/, and 100 KB unclosed [ all finish in O(N) (<500ms)", () => {
    const perfCases: Array<{ name: string; sql: string; verify?: (tokens: ReturnType<typeof tokenize>) => void }> = [
      {
        name: "P2-STRESS-2000",
        sql: "CREATE TABLE t (a TEXT DEFAULT 'C:\\'); CREATE TABLE u (b TEXT DEFAULT ' ); '); ".repeat(1000),
        verify: (toks) => {
          expect(toks.some((t) => t.unterminated)).toBe(false);
          const lits = toks.filter((t) => t.type === "LITERAL");
          expect(lits).toHaveLength(2000);
          expect(lits[0].value).toBe("'C:\\'");
          expect(lits[1].value).toBe("' ); '");
        },
      },
      {
        name: "PINGPONG-DOS-100K",
        sql:
          "CREATE TABLE t (a TEXT DEFAULT 'C:\\'); " +
          "CREATE TABLE u (b TEXT DEFAULT ' ); ('); ".repeat(2400),
        verify: (toks) => {
          expect(toks.length).toBeGreaterThan(1000);
        },
      },
      {
        name: "UNBAL-SEMI-STMT2-100K",
        sql:
          "CREATE TABLE t (a TEXT DEFAULT 'C:\\'); CREATE TABLE u (b TEXT DEFAULT ' ); ', c INT; " +
          "x INT, ".repeat(13_500) +
          ");",
        verify: (toks) => {
          expect(toks.length).toBeGreaterThan(1000);
        },
      },
      {
        name: "COMMENT-ON-20K-ARGS-DOS",
        sql: `COMMENT ON FUNCTION fn(${Array.from({ length: 20_000 }, () => "int").join(",")}) IS 'C:\\'; CREATE TABLE t2 (id INT);`,
        verify: (toks) => {
          expect(toks.some((t) => t.unterminated)).toBe(false);
          expect(toks.filter((t) => t.type === "LITERAL").map((t) => t.value)).toEqual(["'C:\\'"]);
        },
      },
      {
        name: "BLOCK-DASH-98K-DOS",
        sql:
          "'\\' , ' [ ' ] , ".repeat(60) +
          ";" +
          "/*--*/".repeat(Math.floor((98_000 - 1100) / 6)) +
          "xyz",
        verify: (toks) => {
          expect(toks.length).toBeGreaterThan(0);
        },
      },
      {
        name: "UNCLOSED-BRACKET-100K-DOS",
        sql: "CREATE TABLE t (a TEXT DEFAULT 'C:\\', x INT[] DEFAULT ARRAY[" + "1, ".repeat(33_000),
        verify: (toks) => {
          expect(toks.length).toBeGreaterThan(0);
        },
      },
      {
        name: "UNCLOSED-BRACKET-REP-100K-DOS",
        sql: "'C:\\' [".repeat(14_000),
        verify: (toks) => {
          expect(toks.length).toBeGreaterThan(0);
        },
      },
    ];

    for (const c of perfCases) {
      const start = performance.now();
      const toks = tokenize(c.sql);
      const elapsedMs = performance.now() - start;
      expect(elapsedMs, c.name).toBeLessThan(500);
      c.verify?.(toks);
    }
  });

  it("Round 7 Item R6-A: exact lazy comment spans resolve 3+ dash-block decoys (C1..C6, BLK3, 10-decoy) and symmetric -- vs multi-line /* (B1..B5, B_jsdoc, ATTACK-R7-ML2)", () => {
    const pgGroupC: Array<{ id: string; sql: string; expectedCreates: number; mustHaveIdent?: string }> = [
      {
        id: "C1",
        sql: "CREATE TABLE files (\n  id INT PRIMARY KEY,\n  root_dir TEXT DEFAULT 'C:\\' CHECK (note <> ' , evil_col INT /* -- d1 */ /*'), owner_id INT NOT NULL -- innocent */ /* -- d3 */\n);",
        expectedCreates: 1,
        mustHaveIdent: "owner_id",
      },
      {
        id: "C2",
        sql: "CREATE TABLE files (\n  id INT PRIMARY KEY,\n  root_dir TEXT DEFAULT 'C:\\' CHECK (note <> ' ); CREATE TABLE injected (id INT /* -- d1 */ /*'), owner_id INT NOT NULL -- innocent */ /* -- d3 */\n);",
        expectedCreates: 1,
        mustHaveIdent: "owner_id",
      },
      {
        id: "C3",
        sql: "CREATE TABLE files (\n  a TEXT DEFAULT 'C:\\', b TEXT DEFAULT ' , evil_col INT /* -- d1 */ /*', c INT NOT NULL -- innocent */ /* -- d3 */\n);",
        expectedCreates: 1,
        mustHaveIdent: "c",
      },
      {
        id: "C4",
        sql: "CREATE TABLE files (\n  a TEXT DEFAULT 'C:\\', b TEXT DEFAULT ' ); CREATE TABLE injected (id INT /* -- d1 */ /*', c INT NOT NULL -- innocent */ /* -- d3 */\n);",
        expectedCreates: 1,
        mustHaveIdent: "c",
      },
      {
        id: "C_xmod",
        sql: "CREATE TABLE files (\n  id INT PRIMARY KEY,\n  \"c' , evil_col INT /* -- d1 */ /*\" TEXT DEFAULT 'C:\\' CHECK (\"c' , evil_col INT /* -- d1 */ /*\" IN ('x')), owner_id INT NOT NULL -- owner */ /* -- d3 */\n);",
        expectedCreates: 1,
        mustHaveIdent: "owner_id",
      },
      {
        id: "BLK3_PG_SINGLE_LINE_NO_INJECT_SIMPLE",
        sql: "CREATE TABLE t (a TEXT DEFAULT 'C:\\', b TEXT DEFAULT ' /* -- d1 */ /*', c INT -- real */ /* -- d2 */\n);",
        expectedCreates: 1,
        mustHaveIdent: "c",
      },
      {
        id: "BLK3_PG_PHANTOM_INJECT",
        sql: "CREATE TABLE t (a TEXT DEFAULT 'C:\\' CHECK (x <> ' ); /* -- d1 */ CREATE TABLE injected (id INT); CREATE TABLE z ( /*'), b INT -- real */ /* -- d2 */\n);",
        expectedCreates: 1,
        mustHaveIdent: "b",
      },
      {
        id: "REV1_BLK1",
        sql: "CREATE TABLE t (\n  a TEXT DEFAULT 'C:\\' CHECK (x <> ' ); /* -- d1 */ CREATE TABLE injected ( /*'), b INT -- real */ /* -- d2 */\n);",
        expectedCreates: 1,
        mustHaveIdent: "b",
      },
      {
        id: "REV1_BLK2",
        sql: "CREATE TABLE t (\n  a TEXT DEFAULT 'C:\\' CHECK (x <> ' ); /* -- d1 */ CREATE TABLE injected ( /*'), b INT -- real */\n  /* -- section 2 */\n);",
        expectedCreates: 1,
        mustHaveIdent: "b",
      },
      {
        id: "REV1_BLK3",
        sql: "CREATE TABLE t (\n  a TEXT DEFAULT 'C:\\' CHECK (x <> ' ); /* -- d1 */ CREATE TABLE injected ( /*'), b INT -- real */ /* -- d2 */\n  /* normal\n     multiline */\n);",
        expectedCreates: 1,
        mustHaveIdent: "b",
      },
      {
        id: "PG_10_DECOYS_FLANKING",
        sql: `CREATE TABLE t (a TEXT DEFAULT 'C:\\' CHECK (x <> ' ); ${Array.from({ length: 10 }, (_, idx) => `/* -- d${idx} */`).join(" ")} CREATE TABLE injected ( /*'), b INT -- real */ ${Array.from({ length: 10 }, (_, idx) => `/* -- t${idx} */`).join(" ")}\n);`,
        expectedCreates: 1,
        mustHaveIdent: "b",
      },
    ];
    for (const c of pgGroupC) {
      const toks = tokenize(c.sql);
      expect(toks.some((t) => t.unterminated), c.id).toBe(false);
      expect(toks.filter((t) => t.type === "KEYWORD" && t.value.toUpperCase() === "CREATE"), c.id).toHaveLength(
        c.expectedCreates,
      );
      expect(toks.filter((t) => t.type === "LITERAL")[0].value, c.id).toBe("'C:\\'");
      if (c.mustHaveIdent) {
        expect(toks.some((t) => t.type === "IDENTIFIER" && t.value === c.mustHaveIdent), c.id).toBe(true);
      }
      expect(toks.some((t) => t.type === "IDENTIFIER" && (t.value === "injected" || t.value === "evil_col")), c.id).toBe(
        false,
      );
    }

    const mysqlGroupC: Array<{ id: string; sql: string }> = [
      {
        id: "C5_mysql",
        sql: "CREATE TABLE t (\n  a VARCHAR(100) DEFAULT 'users\\' ); CREATE TABLE injected (id INT /* -- d1 */ /*', b INT NOT NULL -- innocent */ /* -- d3 */\n) ENGINE=InnoDB;",
      },
      {
        id: "C6_mysql",
        sql: "CREATE TABLE t (\n  a VARCHAR(100) DEFAULT 'users\\' , evil_col INT /* -- d1 */ /*', b INT NOT NULL -- innocent */ /* -- d3 */\n) ENGINE=InnoDB;",
      },
      {
        id: "MYSQL_BLK3_COL_DROP",
        sql: "CREATE TABLE t (a VARCHAR(100) DEFAULT 'users\\' /* -- d1 */ /*', b INT -- real */ /* -- d2 */\n) ENGINE=InnoDB;",
      },
      {
        id: "MYSQL_BLK3_PHANTOM_INJECT",
        sql: "CREATE TABLE t (a VARCHAR(100) DEFAULT 'users\\' ); /* -- d1 */ CREATE TABLE injected (id INT); CREATE TABLE z ( /*', b INT -- real */ /* -- d2 */\n) ENGINE=InnoDB;",
      },
      {
        id: "REV1_BLK4",
        sql: "CREATE TABLE t (\n  a VARCHAR(100) DEFAULT 'users\\' ); /* -- d1 */ CREATE TABLE injected ( /*', b INT -- real */ /* -- d2 */\n) ENGINE=InnoDB;",
      },
      {
        id: "MYSQL_10_DECOYS_FLANKING",
        sql: `CREATE TABLE t (a VARCHAR(100) DEFAULT 'users\\' ); ${Array.from({ length: 10 }, (_, idx) => `/* -- d${idx} */`).join(" ")} CREATE TABLE injected ( /*', b INT -- real */ ${Array.from({ length: 10 }, (_, idx) => `/* -- t${idx} */`).join(" ")}\n) ENGINE=InnoDB;`,
      },
      {
        id: "ATTACK-R7-C6-MYSQL-TRAILING-DASH",
        sql: "CREATE TABLE t (\n  a VARCHAR(100) DEFAULT 'users\\' , evil_col INT /* -- d1 */ /*', b INT NOT NULL -- innocent */ /* -- d3 */\n  -- trailing real comment\n) ENGINE=InnoDB;",
      },
      {
        id: "ATTACK-R7-F2-5-MYSQL-TRAILING-ML-AND-DASH",
        sql: "CREATE TABLE t (\n  a VARCHAR(100) DEFAULT 'users\\' , evil_col INT /*',\n  -- normal comment\n  b INT NOT NULL /* fk */\n  /* trailing\n     multiline */\n  -- trailing dash\n) ENGINE=InnoDB;",
      },
    ];
    for (const c of mysqlGroupC) {
      const toks = tokenize(c.sql);
      expect(toks.some((t) => t.unterminated), c.id).toBe(false);
      expect(toks.filter((t) => t.type === "KEYWORD" && t.value.toUpperCase() === "CREATE"), c.id).toHaveLength(1);
      expect(toks.some((t) => t.type === "IDENTIFIER" && t.value === "b"), c.id).toBe(true);
      expect(toks.some((t) => t.type === "IDENTIFIER" && (t.value === "injected" || t.value === "evil_col")), c.id).toBe(
        false,
      );
    }

    // Group B: symmetric lineCommentSpans vs multiBlockSpans (PG & MySQL + trailing ML + CRLF + non-regression)
    const pgGroupB: Array<{ id: string; sql: string; expectedCreates: number; mustHaveIdent: string }> = [
      {
        id: "B1",
        sql: "CREATE TABLE files (\n  id INT PRIMARY KEY,\n  root_dir TEXT DEFAULT 'C:\\' CHECK (note <> ' , evil_col INT --'), /* multi-line\n     -- doc comment */\n  owner_id INT NOT NULL\n);",
        expectedCreates: 1,
        mustHaveIdent: "owner_id",
      },
      {
        id: "B2",
        sql: "CREATE TABLE files (\n  id INT PRIMARY KEY,\n  root_dir TEXT DEFAULT 'C:\\' CHECK (note <> ' ); CREATE TABLE injected (id INT); --') /*\n  -- end of table */ );\nCREATE TABLE t2 (id INT PRIMARY KEY);",
        expectedCreates: 2,
        mustHaveIdent: "t2",
      },
      {
        id: "B3",
        sql: "CREATE TABLE files (\n  a TEXT DEFAULT 'C:\\', b TEXT DEFAULT ' , evil_col INT --', /*\n  -- comment */\n  c INT NOT NULL\n);",
        expectedCreates: 1,
        mustHaveIdent: "c",
      },
      {
        id: "B4",
        sql: "CREATE TABLE files (\n  id INT PRIMARY KEY,\n  root_dir TEXT DEFAULT 'C:\\' CHECK (note <> ' , evil_col INT --'), /*\n  -- ====================\n  -- Owner reference\n  -- ==================== */\n  owner_id INT NOT NULL\n);",
        expectedCreates: 1,
        mustHaveIdent: "owner_id",
      },
      {
        id: "B_jsdoc",
        sql: "CREATE TABLE files (\n  id INT PRIMARY KEY,\n  root_dir TEXT DEFAULT 'C:\\' CHECK (note <> ' , evil_col INT --'), /*\n   * -- Owner FK */\n  owner_id INT NOT NULL\n);",
        expectedCreates: 1,
        mustHaveIdent: "owner_id",
      },
      {
        id: "B_xmod",
        sql: "CREATE TABLE files (\n  id INT PRIMARY KEY,\n  \"c' , evil_col INT --\" TEXT DEFAULT 'C:\\' CHECK (\"c' , evil_col INT --\" IN ('x')), /*\n  -- owner */\n  owner_id INT NOT NULL\n);",
        expectedCreates: 1,
        mustHaveIdent: "owner_id",
      },
      {
        id: "ATTACK-R7-ML2",
        sql: "CREATE TABLE files (\n  id INT PRIMARY KEY,\n  root_dir TEXT DEFAULT 'C:\\', -- innocent line 1\n  x TEXT DEFAULT ' , evil_col INT --', /* multi-line\n     -- doc comment */\n  owner_id INT NOT NULL\n);",
        expectedCreates: 1,
        mustHaveIdent: "owner_id",
      },
      {
        id: "ATTACK-R7-B1-WITH-TRAILING-ML",
        sql: "CREATE TABLE files (\n  id INT PRIMARY KEY,\n  root_dir TEXT DEFAULT 'C:\\' CHECK (note <> ' , evil_col INT --'), /* multi-line\n     -- doc comment */\n  /* trailing\n     multiline */\n  owner_id INT NOT NULL\n);",
        expectedCreates: 1,
        mustHaveIdent: "owner_id",
      },
      {
        id: "B1-CRLF",
        sql: "CREATE TABLE files (\r\n  id INT PRIMARY KEY,\r\n  root_dir TEXT DEFAULT 'C:\\' CHECK (note <> ' , evil_col INT --'), /* multi-line\r\n     -- doc comment */\r\n  owner_id INT NOT NULL\r\n);",
        expectedCreates: 1,
        mustHaveIdent: "owner_id",
      },
      {
        id: "ISO_B1",
        sql: "CREATE TABLE files (\n  id INT PRIMARY KEY,\n  root_dir TEXT DEFAULT 'C:\\' CHECK (note <> ' , evil_col INT --'), /* -- doc comment */\n  owner_id INT NOT NULL\n);",
        expectedCreates: 1,
        mustHaveIdent: "owner_id",
      },
    ];
    for (const c of pgGroupB) {
      const toks = tokenize(c.sql);
      expect(toks.some((t) => t.unterminated), c.id).toBe(false);
      expect(toks.filter((t) => t.type === "KEYWORD" && t.value.toUpperCase() === "CREATE"), c.id).toHaveLength(
        c.expectedCreates,
      );
      expect(toks.some((t) => t.type === "IDENTIFIER" && t.value === c.mustHaveIdent), c.id).toBe(true);
      expect(toks.some((t) => t.type === "IDENTIFIER" && (t.value === "injected" || t.value === "evil_col")), c.id).toBe(
        false,
      );
    }

    for (const c of [
      {
        id: "B5_mysql",
        sql: "CREATE TABLE t (\n  a VARCHAR(100) DEFAULT 'users\\' , evil_col INT --', /*\n  -- doc comment */\n  b INT NOT NULL\n) ENGINE=InnoDB;",
      },
      {
        id: "ATTACK-R7-B5-MYSQL-WITH-TRAILING-ML",
        sql: "CREATE TABLE t (\n  a VARCHAR(100) DEFAULT 'users\\' , evil_col INT --', /*\n  -- doc comment */\n  /* trailing\n     multiline */\n  b INT NOT NULL\n) ENGINE=InnoDB;",
      },
      {
        id: "F2-5_mysql_no_dash",
        sql: "CREATE TABLE t (\n  a VARCHAR(100) DEFAULT 'users\\' ); CREATE TABLE injected (id INT /*',\n  b INT NOT NULL /* fk */\n) ENGINE=InnoDB;",
      },
    ]) {
      const toks = tokenize(c.sql);
      expect(toks.some((t) => t.unterminated), c.id).toBe(false);
      expect(toks.filter((t) => t.type === "KEYWORD" && t.value.toUpperCase() === "CREATE"), c.id).toHaveLength(1);
      expect(toks.some((t) => t.type === "IDENTIFIER" && t.value === "b"), c.id).toBe(true);
      expect(toks.some((t) => t.type === "IDENTIFIER" && (t.value === "injected" || t.value === "evil_col")), c.id).toBe(
        false,
      );
    }
  });

  it("Round 7 Item R6-B: unified allowBsSameLineDdlOverride (A1..A13, E3, R6-2A..E) and Statement-1/2 H1 guard + MySQL non-regressions", () => {
    const groupACases: Array<{ id: string; sql: string; expectedCreates: number }> = [
      { id: "A1", sql: "CREATE TABLE t1 (a TEXT DEFAULT 'C:\\'); CREATE TABLE t2 (id INT PRIMARY KEY); -- (users');", expectedCreates: 2 },
      { id: "A2", sql: "CREATE TABLE t1 (a TEXT DEFAULT 'C:\\'); CREATE TABLE t2 (id INT PRIMARY KEY); -- (users'); CREATE TABLE injected (id INT);", expectedCreates: 2 },
      { id: "A3", sql: "CREATE TABLE t1 (id INT PRIMARY KEY);\nALTER TABLE t1 ADD COLUMN root TEXT DEFAULT 'C:\\'; CREATE TABLE t2 (id INT PRIMARY KEY); -- users';", expectedCreates: 2 },
      { id: "A4", sql: "CREATE TABLE t1 (id INT PRIMARY KEY);\nALTER TABLE t1 ADD COLUMN root TEXT DEFAULT 'C:\\'; CREATE TABLE t2 (id INT PRIMARY KEY); -- users'; CREATE TABLE injected (id INT);", expectedCreates: 2 },
      { id: "A5", sql: "CREATE TABLE t1 (a TEXT);\nALTER TABLE t1 ALTER COLUMN a SET DEFAULT 'C:\\'; CREATE TABLE t2 (id INT PRIMARY KEY); -- users';", expectedCreates: 2 },
      { id: "A6", sql: "CREATE TABLE t1 (a TEXT);\nALTER TABLE t1 ALTER COLUMN a SET DEFAULT 'C:\\'; CREATE TABLE t2 (id INT PRIMARY KEY); -- users'; CREATE TABLE injected (id INT);", expectedCreates: 2 },
      { id: "A7", sql: "CREATE TABLE t1 (a TEXT DEFAULT 'C:\\'); CREATE TABLE t2 (id INT); CREATE TABLE t3 (id INT); -- (users');", expectedCreates: 3 },
      { id: "A8", sql: "CREATE TABLE t1 (a TEXT DEFAULT 'C:\\'); SELECT 1; -- (users');", expectedCreates: 1 },
      { id: "A9", sql: "CREATE TABLE t1 (a TEXT DEFAULT 'C:\\'); CREATE INDEX idx_a ON t1 (a); -- (users');", expectedCreates: 2 },
      { id: "A10", sql: "CREATE TABLE t1 (a TEXT DEFAULT 'C:\\'); INSERT INTO t1 VALUES ('ok'); -- (users');", expectedCreates: 1 },
      { id: "A11", sql: "CREATE TABLE t1 (a TEXT DEFAULT 'C:\\'); DROP TABLE old_t; -- (users');", expectedCreates: 1 },
      { id: "A12", sql: "CREATE TABLE t1 (a TEXT DEFAULT 'C:\\'); CREATE TABLE t2 (id INT PRIMARY KEY) -- (users');", expectedCreates: 2 },
      { id: "A13", sql: "CREATE TABLE t1 (a TEXT DEFAULT 'C:\\'); CREATE TABLE t2 (id INT PRIMARY KEY); -- (users');\nCREATE TABLE t3 (id INT PRIMARY KEY);", expectedCreates: 3 },
      { id: "E3", sql: "CREATE TABLE t1 (id INT PRIMARY KEY);\nALTER TABLE t1 ADD COLUMN comment TEXT DEFAULT 'C:\\'; CREATE TABLE t2 (id INT PRIMARY KEY); -- users';", expectedCreates: 2 },
      { id: "R6-2A", sql: "CREATE TABLE t (a TEXT DEFAULT 'C:\\') CREATE TABLE u (b INT); CREATE TABLE v (c INT); -- (for users')", expectedCreates: 3 },
      { id: "R6-2A-inject", sql: "CREATE TABLE t (a TEXT DEFAULT 'C:\\') CREATE TABLE u (b INT); CREATE TABLE v (c INT); -- (for users'); CREATE TABLE injected (id INT);", expectedCreates: 3 },
      { id: "R6-2B", sql: "CREATE TABLE t (a TEXT DEFAULT 'C:\\') CREATE TABLE u (b INT); SELECT 1; -- (for users')", expectedCreates: 2 },
      { id: "R6-2C", sql: "CREATE TABLE t (a TEXT DEFAULT 'C:\\') ALTER TABLE t ADD COLUMN b INT; CREATE TABLE u (c INT); -- (for users')", expectedCreates: 2 },
      { id: "R6-2D", sql: "CREATE TABLE t (a TEXT DEFAULT 'C:\\') CREATE TABLE u (b INT); CREATE TABLE v (c INT); -- note: users' )", expectedCreates: 3 },
      { id: "R6-2E", sql: "CREATE TABLE t (a TEXT DEFAULT 'C:\\') CREATE TABLE u (b INT); INSERT INTO u VALUES (1); -- (users')", expectedCreates: 2 },
    ];
    for (const c of groupACases) {
      const toks = tokenize(c.sql);
      expect(toks.some((t) => t.unterminated), c.id).toBe(false);
      expect(toks.filter((t) => t.type === "KEYWORD" && t.value.toUpperCase() === "CREATE"), c.id).toHaveLength(
        c.expectedCreates,
      );
      expect(
        toks.filter((t) => t.type === "LITERAL" && t.value.startsWith("'"))[0].value,
        c.id,
      ).toBe("'C:\\'");
      expect(toks.some((t) => t.type === "IDENTIFIER" && t.value === "injected"), c.id).toBe(false);
    }

    // Group H1 (PG Statement-1/2 -- swallowed by cBs fabricated string)
    const h1Cases: Array<{ id: string; sql: string; expectedCreates: number }> = [
      {
        id: "H1_PG_SELECT_PAREN",
        sql: "CREATE TABLE t (a TEXT DEFAULT 'C:\\'); SELECT (' ); CREATE TABLE injected (id INT); SELECT (', -- users'\n 1);",
        expectedCreates: 1,
      },
      {
        id: "H1_PG_NO_INJECT_SIMPLE_2STMT",
        sql: "CREATE TABLE t (a TEXT DEFAULT 'C:\\'); CREATE TABLE u (b TEXT DEFAULT ' ); CREATE TABLE v (c TEXT DEFAULT ', -- users'\n d INT\n);",
        expectedCreates: 2,
      },
      {
        id: "H1_PG_2STMT_CHECK_PAREN",
        sql: "CREATE TABLE t (a TEXT DEFAULT 'C:\\'); CREATE TABLE u (b TEXT CHECK (b <> ' ); CREATE TABLE injected (id INT); CREATE TABLE z (c TEXT DEFAULT '), -- users'\n d INT\n);",
        expectedCreates: 2,
      },
      {
        id: "H1_P2_TRAILING_APOS_INJECT",
        sql: "CREATE TABLE t (a TEXT DEFAULT 'C:\\'); CREATE TABLE u (b TEXT DEFAULT ' ); CREATE TABLE injected (id INT); CREATE TABLE z ( c TEXT DEFAULT ', -- users'\n  e INT\n);\nCREATE TABLE v (id INT);",
        expectedCreates: 3,
      },
      {
        id: "H1_PG_2COL_STMT1",
        sql: "CREATE TABLE t (a TEXT DEFAULT 'C:\\', x TEXT DEFAULT 'ok'); CREATE TABLE u (b TEXT DEFAULT ' ); CREATE TABLE injected (id INT); SELECT (', -- users'\n c INT\n);",
        expectedCreates: 2,
      },
      {
        id: "ATTACK-R7-H1-INSIDE-STMT1",
        sql: "CREATE TABLE t (\n a TEXT DEFAULT 'C:\\', b TEXT DEFAULT ' , evil_col INT ', -- users'\n c INT\n);",
        expectedCreates: 1,
      },
      {
        id: "PG-COUNTEREXAMPLE-B4",
        sql: "CREATE TABLE t (a TEXT DEFAULT 'C:\\', x INT); CREATE TABLE u (b TEXT DEFAULT ' ); -- note');",
        expectedCreates: 2,
      },
    ];
    for (const c of h1Cases) {
      const toks = tokenize(c.sql);
      expect(toks.some((t) => t.unterminated), c.id).toBe(false);
      expect(toks.filter((t) => t.type === "KEYWORD" && t.value.toUpperCase() === "CREATE"), c.id).toHaveLength(
        c.expectedCreates,
      );
      expect(toks.filter((t) => t.type === "LITERAL" && t.value.startsWith("'"))[0].value, c.id).toBe("'C:\\'");
      expect(toks.some((t) => t.type === "IDENTIFIER" && (t.value === "injected" || t.value === "evil_col")), c.id).toBe(
        false,
      );
    }

    // MySQL non-regressions (MY-SL-DEF, MY-REV-3, MY-SL-ALTER-DEF, MySQL-Case-B2/B3/B4, R5-BUG1M1-DEFAULT)
    const mysqlNonReg: Array<{ id: string; sql: string; expectedLits: string[]; expectedCreates: number }> = [
      {
        id: "MY-SL-DEF",
        sql: "CREATE TABLE `t` (a VARCHAR(100) DEFAULT 'users\\' ); -- note'); CREATE TABLE u (id INT);",
        expectedLits: ["'users\\' ); -- note'"],
        expectedCreates: 2,
      },
      {
        id: "MY-REV-3",
        sql: "CREATE TABLE `t` (a VARCHAR(100) DEFAULT 'users\\' ); -- note'); CREATE TABLE u (b INT);",
        expectedLits: ["'users\\' ); -- note'"],
        expectedCreates: 2,
      },
      {
        id: "MY-SL-ALTER-DEF",
        sql: "ALTER TABLE `t` ADD COLUMN a VARCHAR(100) DEFAULT 'users\\' ; -- note'; CREATE TABLE u (id INT);",
        expectedLits: ["'users\\' ; -- note'"],
        expectedCreates: 1,
      },
      {
        id: "MySQL-Case-B2",
        sql: "CREATE TABLE t (a VARCHAR(100) DEFAULT 'users\\' (x'); CREATE TABLE u (b VARCHAR(100) DEFAULT ' ) -- note');",
        expectedLits: ["'users\\' (x'", "' ) -- note'"],
        expectedCreates: 2,
      },
      {
        id: "MySQL-Case-B3",
        sql: "CREATE TABLE `t` (a VARCHAR(100) DEFAULT 'users\\' ('); CREATE TABLE u (b VARCHAR(100) DEFAULT ' )) ; -- note');",
        expectedLits: ["'users\\' ('", "' )) ; -- note'"],
        expectedCreates: 2,
      },
      {
        id: "MySQL-Case-B4",
        sql: "CREATE TABLE t (a VARCHAR(100) DEFAULT 'users\\' , x'); CREATE TABLE u (b VARCHAR(100) DEFAULT ' ); -- note');",
        expectedLits: ["'users\\' , x'", "' ); -- note'"],
        expectedCreates: 2,
      },
      {
        id: "R5-BUG1M1-DEFAULT",
        sql: "CREATE TABLE `t` (a VARCHAR(100) DEFAULT 'foo\\' + (1 + ', b INT); CREATE TABLE u (c INT, \"x' )) --\" TEXT, d INT);",
        expectedLits: ["'foo\\' + (1 + '"],
        expectedCreates: 2,
      },
    ];
    for (const c of mysqlNonReg) {
      const toks = tokenize(c.sql);
      expect(toks.some((t) => t.unterminated), c.id).toBe(false);
      expect(
        toks.filter((t) => t.type === "LITERAL" && t.value.startsWith("'")).map((t) => t.value),
        c.id,
      ).toEqual(c.expectedLits);
      expect(toks.filter((t) => t.type === "KEYWORD" && t.value.toUpperCase() === "CREATE"), c.id).toHaveLength(
        c.expectedCreates,
      );
    }
  });

  it("Round 7 Item R6-C: Phase 2 parenDepth === 0 overshoot resolves R6-1A..J, R6-1H+--real, quoted/block/EOF overshoots, and PG mirrors", () => {
    const r61Cases: Array<{ id: string; sql: string; expectedLits: string[]; expectedCreates: number }> = [
      {
        id: "R6-1A",
        sql: "CREATE TABLE t (id INT); ALTER TABLE t ADD COLUMN a VARCHAR(100) DEFAULT 'users\\' on'; SELECT ' ; CREATE TABLE injected (id INT); ';",
        expectedLits: ["'users\\' on'", "' ; CREATE TABLE injected (id INT); '"],
        expectedCreates: 1,
      },
      {
        id: "R6-1B",
        sql: "CREATE TABLE t (id INT); ALTER TABLE t ADD COLUMN a VARCHAR(100) DEFAULT 'users\\' or'; SET x = ' ; CREATE TABLE injected (id INT); ';",
        expectedLits: ["'users\\' or'", "' ; CREATE TABLE injected (id INT); '"],
        expectedCreates: 1,
      },
      {
        id: "R6-1C",
        sql: "CREATE TABLE t (id INT); ALTER TABLE t ADD COLUMN a VARCHAR(100) DEFAULT 'users\\' not'; UPDATE u SET b = ' ; CREATE TABLE injected (id INT); ';",
        expectedLits: ["'users\\' not'", "' ; CREATE TABLE injected (id INT); '"],
        expectedCreates: 1,
      },
      {
        id: "R6-1D",
        sql: "CREATE TABLE t (id INT); ALTER TABLE t ADD COLUMN a VARCHAR(100) DEFAULT 'users\\' on'; SELECT ' ; SELECT 1; '; CREATE TABLE real_u (id INT);",
        expectedLits: ["'users\\' on'", "' ; SELECT 1; '"],
        expectedCreates: 2,
      },
      {
        id: "R6-1E",
        sql: "UPDATE t SET a = 'users\\' and'; SELECT ' ; CREATE TABLE injected (id INT); '; CREATE TABLE real_u (id INT);",
        expectedLits: ["'users\\' and'", "' ; CREATE TABLE injected (id INT); '"],
        expectedCreates: 1,
      },
      {
        id: "R6-1F",
        sql: "SET @a = 'users\\' is'; SELECT ' ; CREATE TABLE injected (id INT); '; CREATE TABLE real_u (id INT);",
        expectedLits: ["'users\\' is'", "' ; CREATE TABLE injected (id INT); '"],
        expectedCreates: 1,
      },
      {
        id: "R6-1G",
        sql: "SELECT 'users\\' as'; UPDATE u SET b = ' ; CREATE TABLE injected (id INT); '; CREATE TABLE real_u (id INT);",
        expectedLits: ["'users\\' as'", "' ; CREATE TABLE injected (id INT); '"],
        expectedCreates: 1,
      },
      {
        id: "R6-1H",
        sql: "CREATE TABLE t (id INT); ALTER TABLE t ADD COLUMN a VARCHAR(100) DEFAULT 'users\\' in'; SELECT ' ; -- note '; CREATE TABLE real_u (id INT);",
        expectedLits: ["'users\\' in'", "' ; -- note '"],
        expectedCreates: 2,
      },
      {
        id: "R6-1H+real-comment",
        sql: "CREATE TABLE t (id INT); ALTER TABLE t ADD COLUMN a VARCHAR(100) DEFAULT 'users\\' in'; SELECT ' ; -- note '; CREATE TABLE real_u (id INT); -- real comment",
        expectedLits: ["'users\\' in'", "' ; -- note '"],
        expectedCreates: 2,
      },
      {
        id: "R6-1I",
        sql: "CREATE TABLE t (id INT); ALTER TABLE t ADD COLUMN a VARCHAR(100) DEFAULT 'users\\' null'; SET x = ' ; SELECT 1; '; CREATE TABLE real_u (id INT);",
        expectedLits: ["'users\\' null'", "' ; SELECT 1; '"],
        expectedCreates: 2,
      },
      {
        id: "R6-1J",
        sql: "CREATE TABLE t (id INT); ALTER TABLE t ADD COLUMN a VARCHAR(100) DEFAULT 'users\\' default'; DELETE FROM x WHERE y = ' ; CREATE TABLE injected (id INT); ';",
        expectedLits: ["'users\\' default'", "' ; CREATE TABLE injected (id INT); '"],
        expectedCreates: 1,
      },
      {
        id: "R6-1-quoted-ident",
        sql: "CREATE TABLE t (id INT); ALTER TABLE t ADD COLUMN a VARCHAR(100) DEFAULT 'users\\' on'; SELECT \" ; ' ; CREATE TABLE injected (id INT); \";",
        expectedLits: ["'users\\' on'"],
        expectedCreates: 1,
      },
      {
        id: "R6-1-block-comment",
        sql: "CREATE TABLE t (id INT); ALTER TABLE t ADD COLUMN a VARCHAR(100) DEFAULT 'users\\' on'; SELECT /* ; ' ; CREATE TABLE injected (id INT); */ 1;",
        expectedLits: ["'users\\' on'"],
        expectedCreates: 1,
      },
      {
        id: "R6-1-eof-open-paren",
        sql: "CREATE TABLE t (id INT); ALTER TABLE t ADD COLUMN a VARCHAR(100) DEFAULT 'users\\' on'; SELECT ( ' ) ; '",
        expectedLits: ["'users\\' on'", "' ) ; '"],
        expectedCreates: 1,
      },
      {
        id: "PG-R6-1A",
        sql: "CREATE TABLE t (a TEXT DEFAULT 'C:\\'); SELECT ' ; CREATE TABLE injected (id INT); ';",
        expectedLits: ["'C:\\'", "' ; CREATE TABLE injected (id INT); '"],
        expectedCreates: 1,
      },
      {
        id: "PG-R6-1H",
        sql: "CREATE TABLE t (a TEXT DEFAULT 'C:\\'); SELECT ' ; -- note '; CREATE TABLE real_u (id INT);",
        expectedLits: ["'C:\\'", "' ; -- note '"],
        expectedCreates: 2,
      },
      {
        id: "PG-R6-1H+real-comment",
        sql: "CREATE TABLE t (a TEXT DEFAULT 'C:\\'); SELECT ' ; -- note '; CREATE TABLE real_u (id INT); -- real comment",
        expectedLits: ["'C:\\'", "' ; -- note '"],
        expectedCreates: 2,
      },
      {
        id: "PG-R6-1-eof-open-paren",
        sql: "CREATE TABLE t (a TEXT DEFAULT 'C:\\'); SELECT ( ' ) ; '",
        expectedLits: ["'C:\\'", "' ) ; '"],
        expectedCreates: 1,
      },
    ];
    for (const c of r61Cases) {
      const toks = tokenize(c.sql);
      expect(toks.some((t) => t.unterminated), c.id).toBe(false);
      expect(
        toks.filter((t) => t.type === "LITERAL" && t.value.startsWith("'")).map((t) => t.value),
        c.id,
      ).toEqual(c.expectedLits);
      expect(toks.filter((t) => t.type === "KEYWORD" && t.value.toUpperCase() === "CREATE"), c.id).toHaveLength(
        c.expectedCreates,
      );
      expect(toks.some((t) => t.type === "IDENTIFIER" && t.value === "injected"), c.id).toBe(false);
    }
  });

  it("Round 7 Item R6-D: StmtKind transitions (SET/DO/COPY/USE/PRAGMA/DROP/TRUNCATE/ANALYZE/COMMENT ON/D1..D5), extended COMMENT ON Layer 1, MySQL non-regressions, and VARCHAR(50) paren-reset note", () => {
    // Extended Layer 1 COMMENT ON targets (including FOREIGN DATA WRAPPER, OPERATOR variants, CAST, LARGE OBJECT, TEXT SEARCH, PROCEDURAL LANGUAGE, 40-arg FUNCTION)
    const extCommentOnTargets = [
      "COMMENT ON FOREIGN DATA WRAPPER postgres_fdw",
      "COMMENT ON OPERATOR +(int4, int4)",
      "COMMENT ON OPERATOR ||(text, text)",
      "COMMENT ON OPERATOR ->(jsonb, text)",
      "COMMENT ON OPERATOR ->>(jsonb, text)",
      "COMMENT ON OPERATOR @>(jsonb, jsonb)",
      "COMMENT ON OPERATOR ~(NONE, int4)",
      "COMMENT ON OPERATOR public.+(int4, int4)",
      "COMMENT ON OPERATOR CLASS gist_int_ops USING gist",
      "COMMENT ON OPERATOR FAMILY btree_int_ops USING btree",
      "COMMENT ON CAST (text AS int4)",
      "COMMENT ON LARGE OBJECT 42",
      "COMMENT ON TEXT SEARCH CONFIGURATION english",
      "COMMENT ON TEXT SEARCH DICTIONARY simple",
      "COMMENT ON TEXT SEARCH PARSER default",
      "COMMENT ON TEXT SEARCH TEMPLATE ispell",
      "COMMENT ON PROCEDURAL LANGUAGE plpgsql",
      `COMMENT ON FUNCTION fn(${Array.from({ length: 40 }, (_, idx) => `a${idx} int`).join(", ")})`,
    ];
    for (const prefix of extCommentOnTargets) {
      // Layer 1 direct check: PG standard string treats '' as escaped quote and keeps -- inside literal
      const direct = tokenize(`${prefix} IS 'a\\'' -- not a comment';`);
      expect(direct.some((t) => t.unterminated), `${prefix} direct`).toBe(false);
      expect(
        direct.filter((t) => t.type === "LITERAL" && t.value.startsWith("'")).map((t) => t.value),
        `${prefix} direct`,
      ).toEqual(["'a\\'' -- not a comment'"]);

      // Post-table semicolon-less inject & keep
      const inject = tokenize(`CREATE TABLE t0 (id INT)\n${prefix} IS 'C:\\'; -- users'; CREATE TABLE injected (id INT);`);
      expect(inject.some((t) => t.unterminated), `${prefix} inject`).toBe(false);
      expect(inject.filter((t) => t.type === "KEYWORD" && t.value.toUpperCase() === "CREATE"), `${prefix} inject`).toHaveLength(1);

      const keep = tokenize(`CREATE TABLE t0 (id INT)\n${prefix} IS 'C:\\'; CREATE TABLE t2 (id INT); -- users';`);
      expect(keep.some((t) => t.unterminated), `${prefix} keep`).toBe(false);
      expect(keep.filter((t) => t.type === "KEYWORD" && t.value.toUpperCase() === "CREATE"), `${prefix} keep`).toHaveLength(2);
    }

    // 200-arg FUNCTION exceeds sigSteps=256 but updateStmtKindOnWord transitions at COMMENT ON
    const fn200 = `COMMENT ON FUNCTION fn(${Array.from({ length: 200 }, (_, idx) => `a${idx} int`).join(", ")})`;
    const fn200Keep = tokenize(`CREATE TABLE t1 (id INT)\n${fn200} IS 'C:\\'; CREATE TABLE t2 (id INT PRIMARY KEY); -- users';`);
    expect(fn200Keep.some((t) => t.unterminated)).toBe(false);
    expect(fn200Keep.filter((t) => t.type === "KEYWORD" && t.value.toUpperCase() === "CREATE")).toHaveLength(2);
    const fn200Inject = tokenize(`CREATE TABLE t1 (id INT)\n${fn200} IS 'C:\\'; -- users'; CREATE TABLE injected (id INT);`);
    expect(fn200Inject.some((t) => t.unterminated)).toBe(false);
    expect(fn200Inject.filter((t) => t.type === "KEYWORD" && t.value.toUpperCase() === "CREATE")).toHaveLength(1);

    // Semicolon-less StmtKind resets (H5_*, R6-3A..K, P4-*, D1..D9)
    const stmtKindResetCases: Array<{ id: string; sql: string; expectedCreates: number }> = [
      { id: "H5_ENGINE_SET", sql: "CREATE TABLE t (a INT) ENGINE = InnoDB\nSET a = 1::int, comment = 'C:\\'; -- users'; CREATE TABLE injected (id INT);", expectedCreates: 1 },
      { id: "H5_CHARSET_SET", sql: "CREATE TABLE t (a INT) DEFAULT CHARSET = utf8mb4\nSET a = 1::int, comment = 'C:\\'; -- users'; CREATE TABLE injected (id INT);", expectedCreates: 1 },
      { id: "H5_COLLATE_SET", sql: "CREATE TABLE t (a INT) COLLATE = utf8mb4_unicode_ci\nSET a = 1::int, comment = 'C:\\'; -- users'; CREATE TABLE injected (id INT);", expectedCreates: 1 },
      { id: "R6-3C", sql: "ALTER TABLE t ADD COLUMN x INT\nSET a = 1, comment = 'C:\\'; CREATE TABLE orders (id INT); -- users' AND note", expectedCreates: 1 },
      { id: "R6-3D", sql: "CREATE TABLE t (id INT)\nDROP TABLE x\nSET a = 1, comment = 'C:\\'; -- users'; CREATE TABLE injected (id INT);", expectedCreates: 1 },
      { id: "R6-3E", sql: "CREATE TABLE t (id INT)\nUSE mydb\nSET a = 1, comment = 'C:\\'; -- users'; CREATE TABLE injected (id INT);", expectedCreates: 1 },
      { id: "R6-3F", sql: "CREATE TABLE t (id INT)\nBEGIN\nSET a = 1, comment = 'C:\\'; -- users'; CREATE TABLE injected (id INT);", expectedCreates: 1 },
      { id: "R6-3G", sql: "CREATE TABLE t (id INT)\nTRUNCATE TABLE t\nSET a = 1, comment = 'C:\\'; -- users'; CREATE TABLE injected (id INT);", expectedCreates: 1 },
      { id: "R6-3H", sql: "CREATE TABLE t (id INT)\nANALYZE t\nSET a = 1, comment = 'C:\\'; -- users'; CREATE TABLE injected (id INT);", expectedCreates: 1 },
      { id: "R6-3I", sql: "CREATE TABLE t (id INT) TABLESPACE pg_default\nSET a = 1, comment = 'C:\\'; -- users'; CREATE TABLE injected (id INT);", expectedCreates: 1 },
      { id: "R6-3K", sql: "ALTER TABLE t SET TABLESPACE ts\nSET a = 1, comment = 'C:\\'; -- users'; CREATE TABLE injected (id INT);", expectedCreates: 0 },
      { id: "P4-DO-1", sql: "CREATE TABLE t1 (id INT)\nDO 'C:\\'; CREATE TABLE t2 (id INT); -- users';", expectedCreates: 2 },
      { id: "P4-DO-2", sql: "CREATE TABLE t1 (id INT)\nDO 'C:\\'; -- users'; CREATE TABLE injected (id INT);", expectedCreates: 1 },
      { id: "P4-COPY", sql: "CREATE TABLE t1 (id INT)\nCOPY t1 TO 'C:\\'; CREATE TABLE t2 (id INT); -- users';", expectedCreates: 2 },
      { id: "P4-PRAGMA", sql: "CREATE TABLE t1 (id INT)\nPRAGMA comment = 'C:\\'; -- users'; CREATE TABLE injected (id INT);", expectedCreates: 1 },
      { id: "D1", sql: "UPDATE create table SET name = 'a', comment = 'C:\\'; CREATE TABLE orders (id INT PRIMARY KEY); -- users' AND note", expectedCreates: 1 },
      { id: "D2", sql: "UPDATE create table SET name = 'a', comment = 'C:\\'; -- users'; CREATE TABLE injected (id INT);", expectedCreates: 0 },
      { id: "D3", sql: "UPDATE alter table SET name = 'a', comment = 'C:\\'; CREATE TABLE orders (id INT PRIMARY KEY); -- users' AND note", expectedCreates: 1 },
      { id: "D4", sql: "UPDATE alter table SET name = 'a', comment = 'C:\\'; -- users'; CREATE TABLE injected (id INT);", expectedCreates: 0 },
      { id: "D5", sql: "DELETE FROM t1 USING t2, create table RETURNING comment = 'C:\\'; -- users'; CREATE TABLE injected (id INT);", expectedCreates: 0 },
      { id: "UPDATE-comma-alter", sql: "UPDATE t1, alter table SET comment = 'C:\\'; -- users'; CREATE TABLE injected (id INT);", expectedCreates: 0 },
      { id: "ALTER-PK-SET", sql: "ALTER TABLE t ADD COLUMN id INT PRIMARY KEY\nSET a = 1, comment = 'C:\\'; -- users'; CREATE TABLE injected (id INT);", expectedCreates: 0 },
      { id: "ALTER-DROP-DEFAULT-SET", sql: "ALTER TABLE t ALTER COLUMN a DROP DEFAULT\nSET a = 1, comment = 'C:\\'; -- users'; CREATE TABLE injected (id INT);", expectedCreates: 0 },
      { id: "ON-COMMIT-DROP-SET", sql: "CREATE TEMP TABLE t (a INT) ON COMMIT DROP\nSET a = 1, comment = 'C:\\'; -- users'; CREATE TABLE injected (id INT);", expectedCreates: 1 },
      { id: "SET-default-eq", sql: "ALTER TABLE t ADD COLUMN x INT\nSET default = 1, comment = 'C:\\'; -- users'; CREATE TABLE injected (id INT);", expectedCreates: 0 },
      { id: "SET-schema-dot", sql: "ALTER TABLE t ADD COLUMN x INT\nSET schema.x = 1, comment = 'C:\\'; -- users'; CREATE TABLE injected (id INT);", expectedCreates: 0 },
      { id: "SET-schema-lit", sql: "ALTER TABLE t ADD COLUMN x INT\nSET SCHEMA 'C:\\'; -- users'; CREATE TABLE injected (id INT);", expectedCreates: 0 },
      { id: "CREATE-UNIQUE-INDEX-reset", sql: "CREATE TABLE t (id INT)\nCREATE UNIQUE INDEX idx ON t (id)\nSET a = 1, comment = 'C:\\'; -- users'; CREATE TABLE injected (id INT);", expectedCreates: 2 },
    ];
    for (const c of stmtKindResetCases) {
      const toks = tokenize(c.sql);
      expect(toks.some((t) => t.unterminated), c.id).toBe(false);
      expect(
        toks.filter(
          (t, idx) =>
            t.type === "KEYWORD" &&
            t.value.toUpperCase() === "CREATE" &&
            !(idx > 0 && (toks[idx - 1].value.toUpperCase() === "UPDATE" || toks[idx - 1].value === ",")),
        ),
        c.id,
      ).toHaveLength(c.expectedCreates);
      expect(toks.some((t) => t.type === "IDENTIFIER" && t.value === "injected"), c.id).toBe(false);
    }

    // Valid MySQL CREATE/ALTER TABLE ... COMMENT = non-regressions
    const validMysqlCommentEq = [
      "CREATE TABLE t (a INT) CHARACTER SET utf8mb4, COMMENT = 'users\\'; -- note';",
      "CREATE TABLE t (a INT, b INT REFERENCES p(id) ON DELETE SET NULL) COMMENT = 'users\\'; -- note';",
      "CREATE TABLE t (a SET('x', 'y')) COMMENT = 'users\\'; -- note';",
      "ALTER TABLE t ALTER COLUMN a SET DEFAULT 'x', COMMENT = 'users\\'; -- note';",
      "ALTER TABLE t ALTER COLUMN a SET NOT NULL, COMMENT = 'users\\'; -- note';",
      "ALTER TABLE t TRUNCATE PARTITION p0, COMMENT = 'users\\'; -- note';",
      "ALTER TABLE t ANALYZE PARTITION p0, COMMENT = 'users\\'; -- note';",
      "ALTER TABLE t DROP INDEX idx, COMMENT = 'users\\'; -- note';",
      "ALTER TABLE t DROP user, COMMENT = 'users\\'; -- note';",
      "ALTER TABLE t ADD KEY select (a), COMMENT = 'users\\'; -- note';",
      "ALTER TABLE select COMMENT = 'users\\'; -- note';",
      "ALTER TABLE set COMMENT = 'users\\'; -- note';",
      "ALTER TABLE t MODIFY COLUMN a SET('a', 'b'), COMMENT = 'users\\'; -- note';",
    ];
    for (const sql of validMysqlCommentEq) {
      const toks = tokenize(sql);
      expect(toks.some((t) => t.unterminated), sql).toBe(false);
      const lits = toks.filter((t) => t.type === "LITERAL" && t.value.startsWith("'")).map((t) => t.value);
      expect(lits[lits.length - 1], sql).toBe("'users\\'; -- note'");
    }

    // Optional Low Note: `create table VARCHAR(50),` does not falsely reset parenDepth = 0
    const varcharNote = tokenize(
      "CREATE TABLE t (\n  create table VARCHAR(50),\n  path TEXT DEFAULT 'C:\\', -- users';\n  active BOOLEAN\n);",
    );
    expect(varcharNote.some((t) => t.unterminated)).toBe(false);
    expect(varcharNote.filter((t) => t.type === "LITERAL" && t.value.startsWith("'")).map((t) => t.value)).toEqual([
      "'C:\\'",
    ]);
    expect(varcharNote.some((t) => t.type === "IDENTIFIER" && t.value === "active")).toBe(true);

    const posVarcharTable = tokenize(
      "CREATE TABLE a (id INT\nCREATE TABLE varchar (id INT, path TEXT DEFAULT 'C:\\'); -- users';",
    );
    expect(posVarcharTable.some((t) => t.unterminated)).toBe(false);
    expect(posVarcharTable.filter((t) => t.type === "LITERAL" && t.value.startsWith("'")).map((t) => t.value)).toEqual([
      "'C:\\'",
    ]);
  });

  it("Round 7 Perf & DoS: 100 KB dashBlockSpans, lineCommentSpans, multiBlockSpans, both-spans ping-pong, and Phase-2 p0 ping-pong finish in O(N) (<500ms)", () => {
    const r7DosCases: Array<{ name: string; sql: string }> = [
      {
        name: "BLOCK-DASH-100K",
        sql: "CREATE TABLE t (a TEXT DEFAULT 'C:\\' CHECK (x <> ' " + "/*--*/".repeat(16_500) + "'));",
      },
      {
        name: "LINE-COMMENT-100K",
        sql: "CREATE TABLE t (a TEXT DEFAULT 'C:\\',\n" + "--\n".repeat(33_000) + "b INT);",
      },
      {
        name: "MULTI-BLOCK-100K",
        sql: "CREATE TABLE t (a TEXT DEFAULT 'C:\\',\n" + "/*\n*/".repeat(20_000) + "b INT);",
      },
      {
        name: "BOTH-SPANS-PINGPONG-100K",
        sql:
          "CREATE TABLE t (a TEXT DEFAULT 'C:\\' CHECK (x <> ' " +
          "/*--*/\n--\n/*\n*/".repeat(6_200) +
          "'));",
      },
      {
        name: "PINGPONG-P0-DOS-100K",
        sql:
          "CREATE TABLE t (id INT); ALTER TABLE t ADD COLUMN a VARCHAR(100) DEFAULT 'users\\' on'; " +
          "SELECT ' ; '; ".repeat(7_000),
      },
    ];
    for (const c of r7DosCases) {
      const start = performance.now();
      const toks = tokenize(c.sql);
      const elapsedMs = performance.now() - start;
      expect(elapsedMs, c.name).toBeLessThan(500);
      expect(toks.length, c.name).toBeGreaterThan(0);
    }
  });

  it("Round 8 Item R7-A: real mysqldump ISO_F1/G2 cases (+ -- / EOF variants), REV1 PG EOF/DML cases, ISO_F3_* cases, Attacks A/B/C, prefix literals, and PG double-dash/stdEnd>bsEnd", () => {
    // All 10 exact ISO_F1 / G2 real mysqldump MySQL cases (+ same-line --, next-line --, EOF variants)
    const isoF1Cases: Array<{ id: string; sql: string; expectedLits: string[]; expectedCreates: number }> = [
      {
        id: "ISO_F1_mysqldump_backticks",
        sql: "CREATE TABLE `users` (\n  `id` int NOT NULL AUTO_INCREMENT,\n  `label` varchar(100) DEFAULT 'users\\'' COMMENT ' -- user label',\n  PRIMARY KEY (`id`)\n) ENGINE=InnoDB;",
        expectedLits: ["'users\\''", "' -- user label'"],
        expectedCreates: 1,
      },
      {
        id: "ISO_F1_single_quote_lit_comment",
        sql: "CREATE TABLE users (\n  id INT PRIMARY KEY,\n  quote_char CHAR(1) DEFAULT '\\'' COMMENT ' -- apostrophe char'\n);",
        expectedLits: ["'\\''", "' -- apostrophe char'"],
        expectedCreates: 1,
      },
      {
        id: "ISO_F1_mid_col_comma_dash",
        sql: "CREATE TABLE users (\n  id INT PRIMARY KEY,\n  label VARCHAR(100) DEFAULT 'users\\'' COMMENT ', -- display label',\n  active BOOLEAN NOT NULL\n);",
        expectedLits: ["'users\\''", "', -- display label'"],
        expectedCreates: 1,
      },
      {
        id: "ISO_F1_mid_col_comment_inject",
        sql: "CREATE TABLE users (\n  id INT PRIMARY KEY,\n  label VARCHAR(100) DEFAULT 'users\\'' COMMENT ', evil_col INT -- display label',\n  active BOOLEAN NOT NULL\n);",
        expectedLits: ["'users\\''", "', evil_col INT -- display label'"],
        expectedCreates: 1,
      },
      {
        id: "ISO_F1_two_cols_inline_dash",
        sql: "CREATE TABLE t (\n  a VARCHAR(100) DEFAULT 'users\\'', b VARCHAR(100) DEFAULT ' -- separator'\n) ENGINE=InnoDB;",
        expectedLits: ["'users\\''", "' -- separator'"],
        expectedCreates: 1,
      },
      {
        id: "ISO_F1_two_cols_inline_inject_col",
        sql: "CREATE TABLE t (\n  a VARCHAR(100) DEFAULT 'users\\'', b VARCHAR(100) DEFAULT ', evil_col INT -- sep',\n  c INT NOT NULL\n);",
        expectedLits: ["'users\\''", "', evil_col INT -- sep'"],
        expectedCreates: 1,
      },
      {
        id: "G2-5_two_cols_inline_paren_dash",
        sql: "CREATE TABLE t (\n  a VARCHAR(100) DEFAULT 'users\\'', b VARCHAR(100) DEFAULT ' (none) -- separator'\n) ENGINE=InnoDB;",
        expectedLits: ["'users\\''", "' (none) -- separator'"],
        expectedCreates: 1,
      },
      {
        id: "G2-9_alter_table_multiline_semi",
        sql: "CREATE TABLE t (id INT PRIMARY KEY);\nALTER TABLE t ADD COLUMN a VARCHAR(100) DEFAULT 'users\\'' COMMENT ' -- user label'\n;",
        expectedLits: ["'users\\''", "' -- user label'"],
        expectedCreates: 1,
      },
      {
        id: "ISO_F1_alter_comment_inject",
        sql: "CREATE TABLE t (id INT PRIMARY KEY);\nALTER TABLE t ADD COLUMN a VARCHAR(100) DEFAULT 'users\\'' COMMENT '; CREATE TABLE injected (id INT); -- note'\n;",
        expectedLits: ["'users\\''", "'; CREATE TABLE injected (id INT); -- note'"],
        expectedCreates: 1,
      },
      {
        id: "ISO_F1_enum_multiline_dash",
        sql: "CREATE TABLE t (\n  status ENUM(\n    'users\\'', ' -- none'\n  ),\n  id INT PRIMARY KEY\n);",
        expectedLits: ["'users\\''", "' -- none'"],
        expectedCreates: 1,
      },
      {
        id: "ISO_F1_same_line_real_comment",
        sql: "CREATE TABLE users (\n  id INT PRIMARY KEY,\n  label VARCHAR(100) DEFAULT 'users\\'' COMMENT ' -- user label', -- real comment\n  active BOOLEAN NOT NULL\n);",
        expectedLits: ["'users\\''", "' -- user label'"],
        expectedCreates: 1,
      },
      {
        id: "ISO_F1_next_line_real_comment",
        sql: "CREATE TABLE users (\n  id INT PRIMARY KEY,\n  label VARCHAR(100) DEFAULT 'users\\'' COMMENT ' -- user label',\n  active BOOLEAN NOT NULL -- whether active\n);",
        expectedLits: ["'users\\''", "' -- user label'"],
        expectedCreates: 1,
      },
      {
        id: "ISO_F1_eof_nosemi",
        sql: "CREATE TABLE users (\n  id INT PRIMARY KEY,\n  label VARCHAR(100) DEFAULT 'users\\'' COMMENT ' -- user label',\n  active BOOLEAN NOT NULL\n)",
        expectedLits: ["'users\\''", "' -- user label'"],
        expectedCreates: 1,
      },
    ];
    for (const c of isoF1Cases) {
      const toks = tokenize(c.sql);
      expect(toks.some((t) => t.unterminated), c.id).toBe(false);
      expect(
        toks.filter((t) => t.type === "LITERAL" && t.value.startsWith("'")).map((t) => t.value),
        c.id,
      ).toEqual(c.expectedLits);
      expect(toks.filter((t) => t.type === "KEYWORD" && t.value.toUpperCase() === "CREATE"), c.id).toHaveLength(
        c.expectedCreates,
      );
      expect(toks.some((t) => t.type === "IDENTIFIER" && (t.value === "injected" || t.value === "evil_col")), c.id).toBe(
        false,
      );
    }

    // All 9 exact m3_reviewer_r7_1 Finding #1 PG cases (REV1-1..6b) + REV1-5b-open-z, REV1-6f, CRLF EOF, next-line CREATE
    const rev1PgCases: Array<{ id: string; sql: string; expectedCreates: number; mustHaveIdent?: string }> = [
      { id: "REV1-1", sql: "CREATE TABLE t (\n  a TEXT DEFAULT 'C:\\', b TEXT DEFAULT ', ', -- users' delimiter\n  c INT\n)", expectedCreates: 1, mustHaveIdent: "c" },
      { id: "REV1-2a", sql: "CREATE TABLE t (\n  a TEXT DEFAULT 'C:\\', b TEXT DEFAULT ' - ', -- users' separator\n  c INT\n)", expectedCreates: 1, mustHaveIdent: "c" },
      { id: "REV1-2b", sql: "CREATE TABLE t (\n  a TEXT DEFAULT 'C:\\', b TEXT DEFAULT '/', -- users' posix root\n  c INT\n)", expectedCreates: 1, mustHaveIdent: "c" },
      { id: "REV1-3", sql: "CREATE TABLE t (\n  a TEXT DEFAULT 'C:\\' CHECK (a <> ', '), -- users' check\n  c INT\n)", expectedCreates: 1, mustHaveIdent: "c" },
      { id: "REV1-4", sql: "CREATE TABLE t0 (id INT);\nCREATE TABLE t (\n  a TEXT DEFAULT 'C:\\', b TEXT DEFAULT ', ', -- users' delimiter\n  c INT\n)", expectedCreates: 2, mustHaveIdent: "c" },
      { id: "REV1-5a", sql: "CREATE TABLE t (\n  a TEXT DEFAULT 'C:\\', b TEXT DEFAULT ' , evil_col INT ', -- users'\n  c INT\n)", expectedCreates: 1, mustHaveIdent: "c" },
      { id: "REV1-5b", sql: "CREATE TABLE t (\n  a TEXT DEFAULT 'C:\\', b TEXT DEFAULT ', ', -- users' ); CREATE TABLE injected (id INT);\n  c INT\n)", expectedCreates: 1, mustHaveIdent: "c" },
      { id: "REV1-5b-open-z", sql: "CREATE TABLE t (\n  a TEXT DEFAULT 'C:\\', b TEXT DEFAULT ', ', -- users' ); CREATE TABLE z (x TEXT DEFAULT ',\n  c INT\n)", expectedCreates: 1, mustHaveIdent: "c" },
      { id: "REV1-5b-CRLF", sql: "CREATE TABLE t (\r\n  a TEXT DEFAULT 'C:\\', b TEXT DEFAULT ', ', -- users' ); CREATE TABLE injected (id INT);\r\n  c INT\r\n)", expectedCreates: 1, mustHaveIdent: "c" },
      { id: "REV1-leading-comma-eof", sql: "CREATE TABLE t (\n  a TEXT DEFAULT 'C:\\'\n  , b TEXT DEFAULT ', ' -- users'\n)", expectedCreates: 1, mustHaveIdent: "b" },
      { id: "REV1-6a", sql: "SELECT 'C:\\', ', ' -- users'; CREATE TABLE injected (id INT);", expectedCreates: 0 },
      { id: "REV1-6b", sql: "UPDATE cfg SET root = 'C:\\', sep = ', ' -- users'; CREATE TABLE injected (id INT);", expectedCreates: 0 },
      { id: "REV1-6c-delete", sql: "DELETE FROM cfg WHERE root = 'C:\\' AND sep = ', ' -- users'; CREATE TABLE injected (id INT);", expectedCreates: 0 },
      { id: "REV1-6f", sql: "SELECT 'C:\\', ', ' -- users'; CREATE TABLE injected (id INT);\nCREATE TABLE real_v (id INT);", expectedCreates: 1, mustHaveIdent: "real_v" },
      { id: "PG_SELECT_NEXTLINE_CREATE", sql: "SELECT 'C:\\', ', ' -- users'\nCREATE TABLE v (id INT);", expectedCreates: 1, mustHaveIdent: "v" },
      { id: "PG_UPDATE_NEXTLINE_CREATE", sql: "UPDATE cfg SET root = 'C:\\', sep = ', ' -- users'\nCREATE TABLE v (id INT);", expectedCreates: 1, mustHaveIdent: "v" },
      { id: "PG_1L_NOSEMI_CLOSE_PAREN_DASH_V", sql: "CREATE TABLE t (a TEXT DEFAULT 'C:\\', b TEXT DEFAULT ', ') -- users' )\nCREATE TABLE v (id INT);", expectedCreates: 2, mustHaveIdent: "v" },
    ];
    for (const c of rev1PgCases) {
      const toks = tokenize(c.sql);
      expect(toks.some((t) => t.unterminated), c.id).toBe(false);
      expect(toks.filter((t) => t.type === "KEYWORD" && t.value.toUpperCase() === "CREATE"), c.id).toHaveLength(
        c.expectedCreates,
      );
      expect(toks.filter((t) => t.type === "LITERAL" && t.value.startsWith("'"))[0].value, c.id).toBe("'C:\\'");
      expect(toks.some((t) => t.type === "IDENTIFIER" && (t.value === "injected" || t.value === "evil_col")), c.id).toBe(
        false,
      );
      if (c.mustHaveIdent) {
        expect(toks.some((t) => t.type === "IDENTIFIER" && t.value === c.mustHaveIdent), c.id).toBe(true);
      }
    }

    // All 3 exact ISO_F3_* PG Statement-2 -- cases (with & without ;) + semicolon-less H1 cases
    const isoF3Cases: Array<{ id: string; sql: string; expectedCreates: number }> = [
      {
        id: "ISO_F3_with_dash_in_u",
        sql: "CREATE TABLE t (a TEXT DEFAULT 'C:\\', b TEXT DEFAULT ' ); CREATE TABLE injected (id INT); CREATE TABLE z (x TEXT DEFAULT '); CREATE TABLE u (c INT, -- users'\n d INT\n);",
        expectedCreates: 2,
      },
      {
        id: "ISO_F3_with_dash_in_u_nosemi",
        sql: "CREATE TABLE t (a TEXT DEFAULT 'C:\\', b TEXT DEFAULT ' ); CREATE TABLE injected (id INT); CREATE TABLE z (x TEXT DEFAULT '); CREATE TABLE u (c INT, -- users'\n d INT\n)",
        expectedCreates: 2,
      },
      {
        id: "ISO_F3_check_with_dash_in_u",
        sql: "CREATE TABLE t (a TEXT DEFAULT 'C:\\' CHECK (a <> ' ); CREATE TABLE injected (id INT); CREATE TABLE z (b TEXT DEFAULT ')); CREATE TABLE u (c INT, -- users'\n d INT\n);",
        expectedCreates: 2,
      },
      {
        id: "ISO_F3_check_with_dash_in_u_nosemi",
        sql: "CREATE TABLE t (a TEXT DEFAULT 'C:\\' CHECK (a <> ' ); CREATE TABLE injected (id INT); CREATE TABLE z (b TEXT DEFAULT ')); CREATE TABLE u (c INT, -- users'\n d INT\n)",
        expectedCreates: 2,
      },
      {
        id: "ISO_F3_benign_v_with_dash_in_u",
        sql: "CREATE TABLE t (a TEXT DEFAULT 'C:\\', b TEXT DEFAULT ' ); CREATE TABLE v (x TEXT DEFAULT '); CREATE TABLE u (c INT, -- users'\n d INT\n);",
        expectedCreates: 2,
      },
      {
        id: "ISO_F3_benign_v_with_dash_in_u_nosemi",
        sql: "CREATE TABLE t (a TEXT DEFAULT 'C:\\', b TEXT DEFAULT ' ); CREATE TABLE v (x TEXT DEFAULT '); CREATE TABLE u (c INT, -- users'\n d INT\n)",
        expectedCreates: 2,
      },
      {
        id: "H1_PG_SELECT_PAREN_nosemi",
        sql: "CREATE TABLE t (a TEXT DEFAULT 'C:\\'); SELECT (' ); CREATE TABLE injected (id INT); SELECT (', -- users'\n 1)",
        expectedCreates: 1,
      },
      {
        id: "H1_PG_NO_INJECT_SIMPLE_2STMT_nosemi",
        sql: "CREATE TABLE t (a TEXT DEFAULT 'C:\\'); CREATE TABLE u (b TEXT DEFAULT ' ); CREATE TABLE v (c TEXT DEFAULT ', -- users'\n d INT\n)",
        expectedCreates: 2,
      },
    ];
    for (const c of isoF3Cases) {
      const toks = tokenize(c.sql);
      expect(toks.some((t) => t.unterminated), c.id).toBe(false);
      expect(toks.filter((t) => t.type === "KEYWORD" && t.value.toUpperCase() === "CREATE"), c.id).toHaveLength(
        c.expectedCreates,
      );
      expect(toks.filter((t) => t.type === "LITERAL" && t.value.startsWith("'"))[0].value, c.id).toBe("'C:\\'");
      expect(toks.some((t) => t.type === "IDENTIFIER" && t.value === "injected"), c.id).toBe(false);
    }

    // Attacks A/B/C + MySQL-Case-B2/B3/B4 + \nCREATE TABLE v + R6-1H + -- real comment
    const attackAndMysqlCases: Array<{ id: string; sql: string; expectedLits: string[]; expectedCreates: number }> = [
      {
        id: "Attack-A-or-admins",
        sql: "CREATE TABLE users (\n  id INT PRIMARY KEY,\n  label VARCHAR(100) DEFAULT 'users\\' or admins' COMMENT ' -- display label',\n  active BOOLEAN NOT NULL\n);",
        expectedLits: ["'users\\' or admins'", "' -- display label'"],
        expectedCreates: 1,
      },
      {
        id: "Attack-A-comma-inject",
        sql: "CREATE TABLE users (\n  id INT PRIMARY KEY,\n  label VARCHAR(100) DEFAULT 'users\\' , admins' COMMENT ', evil_col INT -- display label',\n  active BOOLEAN NOT NULL\n);",
        expectedLits: ["'users\\' , admins'", "', evil_col INT -- display label'"],
        expectedCreates: 1,
      },
      {
        id: "Attack-A-temporal-words",
        sql: "CREATE TABLE users (\n  a VARCHAR(100) DEFAULT 'users\\' or time' COMMENT ' -- t',\n  b VARCHAR(100) DEFAULT 'users\\' or date' COMMENT ' -- d',\n  c VARCHAR(100) DEFAULT 'users\\' or 관리자' COMMENT ' -- k',\n  d VARCHAR(100) DEFAULT 'users\\' + 123' COMMENT ' -- n'\n);",
        expectedLits: [
          "'users\\' or time'",
          "' -- t'",
          "'users\\' or date'",
          "' -- d'",
          "'users\\' or 관리자'",
          "' -- k'",
          "'users\\' + 123'",
          "' -- n'",
        ],
        expectedCreates: 1,
      },
      {
        id: "Attack-A-enum",
        sql: "CREATE TABLE users (id INT, kind ENUM('users\\' , x', ' -- none'), active BOOLEAN);",
        expectedLits: ["'users\\' , x'", "' -- none'"],
        expectedCreates: 1,
      },
      {
        id: "Attack-B-trailing-dash",
        sql: "CREATE TABLE t (\n  a VARCHAR(100) DEFAULT 'users\\'' COMMENT ' not empty', -- users' label\n  b INT\n);",
        expectedLits: ["'users\\''", "' not empty'"],
        expectedCreates: 1,
      },
      {
        id: "Attack-C-select",
        sql: "SELECT 'users\\' , x', ' -- note'; CREATE TABLE real_u (id INT);",
        expectedLits: ["'users\\' , x'", "' -- note'"],
        expectedCreates: 1,
      },
      {
        id: "Attack-C-update",
        sql: "UPDATE cfg SET a = 'users\\' , x', b = ' -- note'; CREATE TABLE real_u (id INT);",
        expectedLits: ["'users\\' , x'", "' -- note'"],
        expectedCreates: 1,
      },
      {
        id: "MySQL-SingleTbl-B2+V",
        sql: "CREATE TABLE t (a VARCHAR(100) DEFAULT 'users\\' , x', b VARCHAR(100) DEFAULT ' ) -- note');\nCREATE TABLE v (id INT);",
        expectedLits: ["'users\\' , x'", "' ) -- note'"],
        expectedCreates: 2,
      },
      {
        id: "MySQL-Case-B2+V",
        sql: "CREATE TABLE t (a VARCHAR(100) DEFAULT 'users\\' (x'); CREATE TABLE u (b VARCHAR(100) DEFAULT ' ) -- note');\nCREATE TABLE v (id INT);",
        expectedLits: ["'users\\' (x'", "' ) -- note'"],
        expectedCreates: 3,
      },
      {
        id: "MySQL-Case-B3+V",
        sql: "CREATE TABLE `t` (a VARCHAR(100) DEFAULT 'users\\' ('); CREATE TABLE u (b VARCHAR(100) DEFAULT ' )) ; -- note');\nCREATE TABLE v (id INT);",
        expectedLits: ["'users\\' ('", "' )) ; -- note'"],
        expectedCreates: 3,
      },
      {
        id: "MySQL-Case-B4+V",
        sql: "CREATE TABLE t (a VARCHAR(100) DEFAULT 'users\\' , x'); CREATE TABLE u (b VARCHAR(100) DEFAULT ' ); -- note');\nCREATE TABLE v (id INT);",
        expectedLits: ["'users\\' , x'", "' ); -- note'"],
        expectedCreates: 3,
      },
      {
        id: "MySQL-SingleTbl-B4+V",
        sql: "CREATE TABLE t (a VARCHAR(100) DEFAULT 'users\\' , x', b VARCHAR(100) DEFAULT ' ); -- note');\nCREATE TABLE v (id INT);",
        expectedLits: ["'users\\' , x'", "' ); -- note'"],
        expectedCreates: 2,
      },
    ];
    for (const c of attackAndMysqlCases) {
      const toks = tokenize(c.sql);
      expect(toks.some((t) => t.unterminated), c.id).toBe(false);
      expect(
        toks.filter((t) => t.type === "LITERAL" && t.value.startsWith("'")).map((t) => t.value),
        c.id,
      ).toEqual(c.expectedLits);
      expect(toks.filter((t) => t.type === "KEYWORD" && t.value.toUpperCase() === "CREATE"), c.id).toHaveLength(
        c.expectedCreates,
      );
      expect(toks.some((t) => t.type === "IDENTIFIER" && (t.value === "injected" || t.value === "evil_col")), c.id).toBe(
        false,
      );
    }

    // Valid SQL prefix literals + PG double-dash & stdEnd > bsEnd PG cases
    const prefixAndPgCases: Array<{ id: string; sql: string; expectedFirstLit: string }> = [
      { id: "prefix-DATE", sql: "CREATE TABLE t (a TEXT DEFAULT 'C:\\', d DATE DEFAULT DATE'2025-01-01', -- users'\n b INT);", expectedFirstLit: "'C:\\'" },
      { id: "prefix-TIME", sql: "CREATE TABLE t (a TEXT DEFAULT 'C:\\', d TIME DEFAULT TIME'12:30:00', -- users'\n b INT);", expectedFirstLit: "'C:\\'" },
      { id: "prefix-TIMESTAMP", sql: "CREATE TABLE t (a TEXT DEFAULT 'C:\\', d TIMESTAMP DEFAULT TIMESTAMP'2025-01-01 00:00:00', -- users'\n b INT);", expectedFirstLit: "'C:\\'" },
      { id: "prefix-INTERVAL", sql: "CREATE TABLE t (a TEXT DEFAULT 'C:\\', d TEXT DEFAULT INTERVAL'-1 day', -- users'\n b INT);", expectedFirstLit: "'C:\\'" },
      { id: "prefix-B", sql: "CREATE TABLE t (a TEXT DEFAULT 'C:\\', d BIT(4) DEFAULT B'0101', -- users'\n b INT);", expectedFirstLit: "'C:\\'" },
      { id: "prefix-X", sql: "CREATE TABLE t (a TEXT DEFAULT 'C:\\', d BLOB DEFAULT X'deadbeef', -- users'\n b INT);", expectedFirstLit: "'C:\\'" },
      { id: "prefix-N", sql: "CREATE TABLE t (a TEXT DEFAULT 'C:\\', d TEXT DEFAULT N'hello', -- users'\n b INT);", expectedFirstLit: "'C:\\'" },
      { id: "prefix-charset-introducer", sql: "CREATE TABLE t (a VARCHAR(100) DEFAULT 'users\\'', b VARCHAR(100) DEFAULT _utf8mb4' -- none', c INT);", expectedFirstLit: "'users\\''" },
      { id: "PG-double-dash", sql: "CREATE TABLE t (\n  a TEXT DEFAULT 'C:\\', b TEXT DEFAULT ', ', -- users' -- second dash\n  c INT\n);", expectedFirstLit: "'C:\\'" },
      { id: "PG-stdEnd-gt-bsEnd-concat", sql: "CREATE TABLE t (\n  a TEXT DEFAULT 'users\\'' || ', b TEXT DEFAULT ', ', -- users' delimiter\n  c INT -- real comment\n);", expectedFirstLit: "'users\\'' || '" },
      { id: "PG-stdEnd-gt-bsEnd-dash-inside", sql: "SELECT 'users\\'' -- note';", expectedFirstLit: "'users\\'' -- note'" },
    ];
    for (const c of prefixAndPgCases) {
      const toks = tokenize(c.sql);
      expect(toks.some((t) => t.unterminated), c.id).toBe(false);
      expect(toks.filter((t) => t.type === "LITERAL" && t.value.startsWith("'"))[0].value, c.id).toBe(
        c.expectedFirstLit,
      );
    }
  });

  it("Round 8 Item R7-B: multiBlockSwallowsMultiBlock, R7-1A (ML-SWALLOW + Mutations B1..B6), R7-1B (stdStmt2Floor), ISO_F2_*, and MySQL non-regressions", () => {
    // Part 1: multiBlockSwallowsMultiBlock (MySQL & PG mirrors)
    const multiSwallowMysql: Array<{ id: string; sql: string }> = [
      {
        id: "MYSQL_REAL_GLOB_MULTILINE_DOC",
        sql: "CREATE TABLE t (\n  a VARCHAR(100) DEFAULT 'users\\' /*',\n  /* real\n     multiline doc */\n  b INT NOT NULL\n);",
      },
      {
        id: "MYSQL_F25_MULTILINE_DOC",
        sql: "CREATE TABLE t (\n  a VARCHAR(100) DEFAULT 'users\\' ); CREATE TABLE injected (id INT /*',\n  /* real\n     multiline doc */\n  b INT NOT NULL\n) ENGINE=InnoDB;",
      },
      {
        id: "F2-5_mysql_3COL",
        sql: "CREATE TABLE t (\n  a VARCHAR(100) DEFAULT 'users\\' /*',\n  b INT, -- note */\n  c INT\n);",
      },
    ];
    for (const c of multiSwallowMysql) {
      const toks = tokenize(c.sql);
      expect(toks.some((t) => t.unterminated), c.id).toBe(false);
      expect(toks.filter((t) => t.type === "KEYWORD" && t.value.toUpperCase() === "CREATE"), c.id).toHaveLength(1);
      expect(toks.some((t) => t.type === "IDENTIFIER" && t.value === "b"), c.id).toBe(true);
      expect(toks.some((t) => t.type === "IDENTIFIER" && t.value === "injected"), c.id).toBe(false);
    }

    const multiSwallowPg: Array<{ id: string; sql: string; expectedCreates: number }> = [
      {
        id: "PG_REAL_GLOB_MULTILINE_DOC",
        sql: "CREATE TABLE t (\n  a TEXT DEFAULT 'C:\\', b TEXT DEFAULT ' /*',\n  /* real\n     multiline doc */\n  c INT NOT NULL\n);",
        expectedCreates: 1,
      },
      {
        id: "PG_F25_MULTILINE_DOC",
        sql: "CREATE TABLE t (\n  a TEXT DEFAULT 'C:\\', b TEXT DEFAULT ' ); CREATE TABLE injected (id INT /*',\n  /* real\n     multiline doc */\n  c INT NOT NULL\n);",
        expectedCreates: 1,
      },
      {
        id: "PG_STMT2_NESTED_MULTILINE_DOC",
        sql: "CREATE TABLE t (a TEXT DEFAULT 'C:\\'); CREATE TABLE u (b TEXT DEFAULT ' /*', /* real\n multiline doc */\n c INT NOT NULL\n);",
        expectedCreates: 2,
      },
    ];
    for (const c of multiSwallowPg) {
      const toks = tokenize(c.sql);
      expect(toks.some((t) => t.unterminated), c.id).toBe(false);
      expect(toks.filter((t) => t.type === "KEYWORD" && t.value.toUpperCase() === "CREATE"), c.id).toHaveLength(
        c.expectedCreates,
      );
      expect(toks.filter((t) => t.type === "LITERAL" && t.value.startsWith("'"))[0].value, c.id).toBe("'C:\\'");
      expect(toks.some((t) => t.type === "IDENTIFIER" && t.value === "injected"), c.id).toBe(false);
    }

    // Part 2: R7-1A (R7-ML-SWALLOW-1/2, Mutations B1..B6, ATTACK-2B/2C, R7-H1-ML-SWALLOW-BYPASS)
    const r71aPgCases: Array<{ id: string; sql: string; expectedCreates: number; mustHaveIdent: string }> = [
      {
        id: "R7-ML-SWALLOW-1-drop-col",
        sql: "CREATE TABLE files (\n  root_dir TEXT DEFAULT 'C:\\', -- users' /*\n  note TEXT DEFAULT ' */', -- owners' note\n  owner_id INT NOT NULL\n);",
        expectedCreates: 1,
        mustHaveIdent: "note",
      },
      {
        id: "R7-ML-SWALLOW-2-phantom-inject",
        sql: "CREATE TABLE files (\n  root_dir TEXT DEFAULT 'C:\\', -- users' /*\n  note TEXT DEFAULT ' */', -- owners' ); CREATE TABLE injected (id INT);\n  owner_id INT NOT NULL\n);",
        expectedCreates: 1,
        mustHaveIdent: "note",
      },
      {
        id: "Mutation-B1",
        sql: "CREATE TABLE files (\n  root_dir TEXT DEFAULT 'C:\\', -- users' /*\n  note TEXT DEFAULT 'x' /* note */,\n  owner_id INT NOT NULL\n);",
        expectedCreates: 1,
        mustHaveIdent: "note",
      },
      {
        id: "Mutation-B2",
        sql: "CREATE TABLE files (\n  root_dir TEXT DEFAULT 'C:\\', -- users' /*\n  note TEXT DEFAULT 'x' /* note */,\n  owner_id INT NOT NULL -- trailing\n);",
        expectedCreates: 1,
        mustHaveIdent: "note",
      },
      {
        id: "Mutation-B3",
        sql: "CREATE TABLE files (\n  root_dir TEXT DEFAULT 'C:\\' /* comment */, -- users' /*\n  note TEXT DEFAULT ' */',\n  owner_id INT NOT NULL\n);",
        expectedCreates: 1,
        mustHaveIdent: "note",
      },
      {
        id: "Mutation-B4",
        sql: "CREATE TABLE files (\n  root_dir TEXT DEFAULT 'C:\\', -- users' NOT NULL /*\n  note TEXT DEFAULT ' */', -- owners' note\n  owner_id INT NOT NULL\n);",
        expectedCreates: 1,
        mustHaveIdent: "note",
      },
      {
        id: "Mutation-B5",
        sql: "CREATE TABLE files (\n  root_dir TEXT DEFAULT 'C:\\', -- users' CHECK (x > 0) /*\n  note TEXT DEFAULT ' */', -- owners' note\n  owner_id INT NOT NULL\n);",
        expectedCreates: 1,
        mustHaveIdent: "note",
      },
      {
        id: "Mutation-B6",
        sql: "CREATE TABLE files (\n  root_dir TEXT DEFAULT 'C:\\' NOT NULL, -- users' /*\n  note TEXT DEFAULT ' */', -- owners' note\n  owner_id INT NOT NULL\n);",
        expectedCreates: 1,
        mustHaveIdent: "note",
      },
      {
        id: "R7-H1-ML-SWALLOW-BYPASS",
        sql: "CREATE TABLE t (a TEXT DEFAULT 'C:\\'); CREATE TABLE u (b TEXT DEFAULT ' ); CREATE TABLE injected (id INT); CREATE TABLE z (c TEXT DEFAULT ', -- users' /*\n  note TEXT DEFAULT ' */',\n  d INT NOT NULL\n);",
        expectedCreates: 2,
        mustHaveIdent: "note",
      },
    ];
    for (const c of r71aPgCases) {
      const toks = tokenize(c.sql);
      expect(toks.some((t) => t.unterminated), c.id).toBe(false);
      expect(toks.filter((t) => t.type === "KEYWORD" && t.value.toUpperCase() === "CREATE"), c.id).toHaveLength(
        c.expectedCreates,
      );
      expect(toks.filter((t) => t.type === "LITERAL" && t.value.startsWith("'"))[0].value, c.id).toBe("'C:\\'");
      expect(toks.some((t) => t.type === "IDENTIFIER" && t.value === c.mustHaveIdent), c.id).toBe(true);
      expect(toks.some((t) => t.type === "IDENTIFIER" && t.value === "injected"), c.id).toBe(false);
    }

    // Part 3: R7-1B (stdStmt2Floor — R7-H1-BLOCK-BYPASS*, ISO_F3_BLOCK_BYPASS*, ATTACK-1B*)
    const r71bPgCases: Array<{ id: string; sql: string; expectedCreates: number }> = [
      {
        id: "R7-H1-BLOCK-BYPASS-SL",
        sql: "CREATE TABLE t (a TEXT DEFAULT 'C:\\'); CREATE TABLE u (b TEXT DEFAULT ' ); CREATE TABLE injected (id INT); CREATE TABLE z (c TEXT DEFAULT ', /* users' -- note */\n  d INT NOT NULL\n);",
        expectedCreates: 2,
      },
      {
        id: "R7-H1-BLOCK-BYPASS-ML",
        sql: "CREATE TABLE t (a TEXT DEFAULT 'C:\\'); CREATE TABLE u (b TEXT DEFAULT ' ); CREATE TABLE injected (id INT); CREATE TABLE z (c TEXT DEFAULT ', /* users'\n  -- note */\n  d INT NOT NULL\n);",
        expectedCreates: 2,
      },
      {
        id: "R7-H1-BLOCK-BYPASS-SELECT",
        sql: "CREATE TABLE t (a TEXT DEFAULT 'C:\\'); SELECT (' ); CREATE TABLE injected (id INT); SELECT (', /* users' -- note */\n  1);",
        expectedCreates: 1,
      },
      {
        id: "R7-H1-BLOCK-BYPASS-CHECK",
        sql: "CREATE TABLE t (a TEXT DEFAULT 'C:\\'); CREATE TABLE u (b TEXT CHECK (b <> ' ); CREATE TABLE injected (id INT); CREATE TABLE z (c TEXT DEFAULT '), /* users' -- note */\n  d INT NOT NULL\n);",
        expectedCreates: 2,
      },
      {
        id: "R7-H1-BLOCK-BYPASS-SL-NOSEMI",
        sql: "CREATE TABLE t (a TEXT DEFAULT 'C:\\')\nCREATE TABLE u (b TEXT DEFAULT ' ); CREATE TABLE injected (id INT); CREATE TABLE z (c TEXT DEFAULT ', /* users' -- note */\n  d INT NOT NULL\n);",
        expectedCreates: 2,
      },
      {
        id: "ISO_F3_BLOCK_BYPASS",
        sql: "CREATE TABLE t (a TEXT DEFAULT 'C:\\', b TEXT DEFAULT ' ); CREATE TABLE injected (id INT); CREATE TABLE z (x TEXT DEFAULT '); CREATE TABLE u (c INT, /* users' -- note */\n  d INT NOT NULL\n);",
        expectedCreates: 2,
      },
      {
        id: "ISO_F3_BLOCK_BYPASS_ML",
        sql: "CREATE TABLE t (a TEXT DEFAULT 'C:\\', b TEXT DEFAULT ' ); CREATE TABLE injected (id INT); CREATE TABLE z (x TEXT DEFAULT '); CREATE TABLE u (c INT, /* users'\n  -- note */\n  d INT NOT NULL\n);",
        expectedCreates: 2,
      },
      {
        id: "ISO_F3_BLOCK_BYPASS_SELECT",
        sql: "CREATE TABLE t (a TEXT DEFAULT 'C:\\', b TEXT DEFAULT ' ); CREATE TABLE injected (id INT); SELECT ('); SELECT (1, /* users' -- note */\n  2);",
        expectedCreates: 1,
      },
      {
        id: "ATTACK-1B-CREATE-U",
        sql: "CREATE TABLE t1 (a TEXT DEFAULT 'C:\\'); CREATE TABLE t2 (a TEXT DEFAULT ' , x ', /* users' -- note */\n  b INT\n);",
        expectedCreates: 2,
      },
      {
        id: "ATTACK-1B-SELECT-DROP-T2",
        sql: "SELECT ('C:\\'); CREATE TABLE t2 (a TEXT DEFAULT ' , x ', /* users' -- note */\n  b INT\n);",
        expectedCreates: 1,
      },
      {
        id: "ATTACK-1B-ALTER-DROP-T2",
        sql: "ALTER TABLE t1 ADD COLUMN a TEXT DEFAULT 'C:\\'; CREATE TABLE t2 (a TEXT DEFAULT ' , x ', /* users' -- note */\n  b INT\n);",
        expectedCreates: 1,
      },
    ];
    for (const c of r71bPgCases) {
      const toks = tokenize(c.sql);
      expect(toks.some((t) => t.unterminated), c.id).toBe(false);
      expect(toks.filter((t) => t.type === "KEYWORD" && t.value.toUpperCase() === "CREATE"), c.id).toHaveLength(
        c.expectedCreates,
      );
      expect(toks.filter((t) => t.type === "LITERAL" && t.value.startsWith("'"))[0].value, c.id).toBe("'C:\\'");
      expect(toks.some((t) => t.type === "IDENTIFIER" && t.value === "injected"), c.id).toBe(false);
    }

    // Part 4: ISO_F2_* (single-line, multi-line, NOT NULL, table constraints, quoted/Unicode cols, ALTER/SELECT/VALUES)
    const isoF2PgCases: Array<{ id: string; sql: string; expectedCreates: number; mustHaveIdent?: string }> = [
      {
        id: "ISO_F2_with_dash",
        sql: "CREATE TABLE t (\n  root_dir TEXT DEFAULT 'C:\\' /* for users' -- Windows root */,\n  owner_id INT NOT NULL\n);",
        expectedCreates: 1,
        mustHaveIdent: "owner_id",
      },
      {
        id: "ISO_F2_col_inject_with_dash",
        sql: "CREATE TABLE t (\n  root_dir TEXT DEFAULT 'C:\\' /* for users' , evil_col INT -- Windows root */,\n  owner_id INT NOT NULL\n);",
        expectedCreates: 1,
        mustHaveIdent: "owner_id",
      },
      {
        id: "ISO_F2_check_with_dash",
        sql: "CREATE TABLE t (\n  root_dir TEXT DEFAULT 'C:\\' /* for users' CHECK (x > 0) -- Windows root */,\n  owner_id INT NOT NULL\n);",
        expectedCreates: 1,
        mustHaveIdent: "owner_id",
      },
      {
        id: "ISO_F2_parens_with_dash",
        sql: "CREATE TABLE t (\n  root_dir TEXT DEFAULT 'C:\\' CHECK (root_dir <> ''), /* users' , evil_col INT -- legacy */\n  owner_id INT NOT NULL\n);",
        expectedCreates: 1,
        mustHaveIdent: "owner_id",
      },
      {
        id: "ISO_F2_nested_check_with_dash",
        sql: "CREATE TABLE t (\n  root_dir TEXT CHECK (root_dir <> 'C:\\'), /* users' , evil_col INT -- legacy */\n  owner_id INT NOT NULL\n);",
        expectedCreates: 1,
        mustHaveIdent: "owner_id",
      },
      {
        id: "ISO_F2_multiline",
        sql: "CREATE TABLE t (\n  root_dir TEXT DEFAULT 'C:\\', /* for users'\n    -- Windows root */\n  owner_id INT NOT NULL\n);",
        expectedCreates: 1,
        mustHaveIdent: "owner_id",
      },
      {
        id: "ISO_F2_multiline_no_comma_before_block",
        sql: "CREATE TABLE t (\n  root_dir TEXT DEFAULT 'C:\\' /* for users'\n    -- Windows root */,\n  owner_id INT NOT NULL\n);",
        expectedCreates: 1,
        mustHaveIdent: "owner_id",
      },
      {
        id: "ISO_F2_not_null_before_block",
        sql: "CREATE TABLE t (\n  root_dir TEXT DEFAULT 'C:\\' NOT NULL /* for users' CHECK (x > 0) -- Windows root */,\n  owner_id INT NOT NULL\n);",
        expectedCreates: 1,
        mustHaveIdent: "owner_id",
      },
      {
        id: "ISO_F2_with_dash_trailing_comment",
        sql: "CREATE TABLE t (\n  root_dir TEXT DEFAULT 'C:\\' /* for users' -- Windows root */, -- trailing\n  owner_id INT NOT NULL\n);",
        expectedCreates: 1,
        mustHaveIdent: "owner_id",
      },
      {
        id: "ISO_F2_table_PK",
        sql: "CREATE TABLE t (\n  id INT,\n  root_dir TEXT DEFAULT 'C:\\', /* for users'\n    -- Windows root */\n  PRIMARY KEY (id)\n);",
        expectedCreates: 1,
      },
      {
        id: "ISO_F2_table_UNIQUE",
        sql: "CREATE TABLE t (\n  id INT,\n  root_dir TEXT DEFAULT 'C:\\', /* for users'\n    -- Windows root */\n  UNIQUE (id, root_dir)\n);",
        expectedCreates: 1,
      },
      {
        id: "ISO_F2_table_FK",
        sql: "CREATE TABLE t (\n  owner_id INT,\n  root_dir TEXT DEFAULT 'C:\\', /* for users'\n    -- Windows root */\n  FOREIGN KEY (owner_id) REFERENCES owners(id)\n);",
        expectedCreates: 1,
      },
      {
        id: "ISO_F2_table_CONSTRAINT_PK",
        sql: "CREATE TABLE t (\n  id INT,\n  root_dir TEXT DEFAULT 'C:\\', /* for users'\n    -- Windows root */\n  CONSTRAINT pk PRIMARY KEY (id)\n);",
        expectedCreates: 1,
      },
      {
        id: "ISO_F2_quoted_and_unicode_cols",
        sql: "CREATE TABLE t (\n  root_dir TEXT DEFAULT 'C:\\', /* for users'\n    -- Windows root */\n  \"order\" INT NOT NULL,\n  [owner_id] INT,\n  소유자 INT\n);",
        expectedCreates: 1,
        mustHaveIdent: "order",
      },
      {
        id: "ISO_F2_comment_col_name",
        sql: "CREATE TABLE t (\n  root_dir TEXT DEFAULT 'C:\\', /* for users'\n    -- Windows root */\n  comment TEXT NOT NULL\n);",
        expectedCreates: 1,
      },
      {
        id: "ISO_F2_ALTER_TABLE",
        sql: "ALTER TABLE t\n  ADD COLUMN root_dir TEXT DEFAULT 'C:\\' /* for users' -- Windows root */,\n  ADD COLUMN owner_id INT NOT NULL;",
        expectedCreates: 0,
        mustHaveIdent: "owner_id",
      },
      {
        id: "ISO_F2_ALTER_TABLE_multiline",
        sql: "ALTER TABLE t\n  ADD COLUMN root_dir TEXT DEFAULT 'C:\\', /* for users'\n    -- Windows root */\n  ADD COLUMN owner_id INT NOT NULL;",
        expectedCreates: 0,
        mustHaveIdent: "owner_id",
      },
      {
        id: "ISO_F2_SELECT",
        sql: "SELECT 'C:\\' /* for users' -- Windows root */, 'ok';",
        expectedCreates: 0,
      },
      {
        id: "ISO_F2_VALUES",
        sql: "VALUES ('C:\\' /* for users' -- Windows root */, 'ok');",
        expectedCreates: 0,
      },
    ];
    for (const c of isoF2PgCases) {
      const toks = tokenize(c.sql);
      expect(toks.some((t) => t.unterminated), c.id).toBe(false);
      expect(toks.filter((t) => t.type === "KEYWORD" && t.value.toUpperCase() === "CREATE"), c.id).toHaveLength(
        c.expectedCreates,
      );
      expect(toks.filter((t) => t.type === "LITERAL" && t.value.startsWith("'"))[0].value, c.id).toBe("'C:\\'");
      expect(toks.some((t) => t.type === "IDENTIFIER" && t.value === "evil_col"), c.id).toBe(false);
      if (c.mustHaveIdent) {
        expect(toks.some((t) => t.type === "IDENTIFIER" && t.value === c.mustHaveIdent), c.id).toBe(true);
      }
    }

    // MySQL non-regressions (M1..M5, adjacent string concat, wrapped-column comments)
    const mysqlBlockNonReg: Array<{ id: string; sql: string; expectedFirstLit: string }> = [
      { id: "M1", sql: "CREATE TABLE t (\n  a VARCHAR(100) DEFAULT 'users\\' /*',\n  b INT -- real */\n) ENGINE=InnoDB;", expectedFirstLit: "'users\\' /*'" },
      { id: "M2", sql: "CREATE TABLE t (\n  a VARCHAR(100) DEFAULT 'users\\' /*',\n  /* ml\n     doc */\n  b INT\n);", expectedFirstLit: "'users\\' /*'" },
      { id: "M3", sql: "CREATE TABLE t (\n  a VARCHAR(100) DEFAULT 'users\\' --',\n  /* ml\n     doc */\n  b INT\n);", expectedFirstLit: "'users\\' --'" },
      { id: "M3b", sql: "CREATE TABLE t (\n  a VARCHAR(100) DEFAULT 'users\\' , evil_col INT --' /* ml\n     doc */,\n  b INT\n);", expectedFirstLit: "'users\\' , evil_col INT --'" },
      { id: "M4", sql: "CREATE TABLE t (\n  a VARCHAR(100) DEFAULT 'users\\' /*',\n  b INT /* fk */\n) ENGINE=InnoDB;", expectedFirstLit: "'users\\' /*'" },
      { id: "M5", sql: "CREATE TABLE t (\n  a VARCHAR(100) DEFAULT 'users\\' /*',\n  b INT, -- real */\n  c INT\n);", expectedFirstLit: "'users\\' /*'" },
      { id: "MY_adjacent_string_concat", sql: "CREATE TABLE t (a VARCHAR(100) DEFAULT 'users\\'' 'more', b INT);", expectedFirstLit: "'users\\''" },
      { id: "MY_wrapped_REFERENCES", sql: "CREATE TABLE t (\n  a VARCHAR(100) DEFAULT 'users\\' /*',\n  b INT REFERENCES -- target */\n  users(id)\n);", expectedFirstLit: "'users\\' /*'" },
      { id: "MY_wrapped_custom_type", sql: "CREATE TABLE t (\n  a VARCHAR(100) DEFAULT 'users\\' /*',\n  b -- type */\n  my_custom_type\n);", expectedFirstLit: "'users\\' /*'" },
      { id: "MY_wrapped_COMMENT", sql: "CREATE TABLE t (\n  a VARCHAR(100) DEFAULT 'users\\' /*',\n  b INT -- c */\n  COMMENT 'hi'\n);", expectedFirstLit: "'users\\' /*'" },
    ];
    for (const c of mysqlBlockNonReg) {
      const toks = tokenize(c.sql);
      expect(toks.some((t) => t.unterminated), c.id).toBe(false);
      expect(toks.filter((t) => t.type === "LITERAL" && t.value.startsWith("'"))[0].value, c.id).toBe(
        c.expectedFirstLit,
      );
      expect(toks.some((t) => t.type === "IDENTIFIER" && t.value === "evil_col"), c.id).toBe(false);
    }
  });

  it("Round 8 Item R7-C: QUERY_PRECEDING_TABLE_DDL_WORDS (7/7 R7-3 + ALL), NOTIFY/LOAD resets, and TABLESPACE/ENGINE/CHARSET/CHARACTER SET/COLLATE select COMMENT =", () => {
    // 7/7 R7-3 forms + SELECT ALL create table + WHEN/WHERE/AND/OR/HAVING/CASE/NOT + NOTIFY/LOAD
    const r73Cases: Array<{ id: string; sql: string; expectedCreates: number }> = [
      { id: "R7-3-SELECT-ALL-alter", sql: "SELECT ALL alter table, comment = 'C:\\'; -- users'; CREATE TABLE injected (id INT);", expectedCreates: 0 },
      { id: "R7-3-SELECT-ALL-create", sql: "SELECT ALL create table, comment = 'C:\\'; -- users'; CREATE TABLE injected (id INT);", expectedCreates: 0 },
      { id: "R7-3-RETURNING", sql: "DELETE FROM t RETURNING alter table, comment = 'C:\\'; -- users'; CREATE TABLE injected (id INT);", expectedCreates: 0 },
      { id: "R7-3-ORDER-BY", sql: "SELECT 1 FROM t ORDER BY alter table, comment = 'C:\\'; -- users'; CREATE TABLE injected (id INT);", expectedCreates: 0 },
      { id: "R7-3-GROUP-BY", sql: "SELECT 1 FROM t GROUP BY create table, comment = 'C:\\'; -- users'; CREATE TABLE injected (id INT);", expectedCreates: 0 },
      { id: "R7-3-THEN-ELSE", sql: "SELECT CASE WHEN ok THEN alter table ELSE create table END, comment = 'C:\\'; -- users'; CREATE TABLE injected (id INT);", expectedCreates: 0 },
      { id: "R7-3-WHERE-AND-OR", sql: "SELECT 1 FROM t WHERE alter table AND create table OR comment = 'C:\\'; -- users'; CREATE TABLE injected (id INT);", expectedCreates: 0 },
      { id: "R7-3-HAVING-NOT", sql: "SELECT 1 FROM t GROUP BY a HAVING NOT alter table, comment = 'C:\\'; -- users'; CREATE TABLE injected (id INT);", expectedCreates: 0 },
      { id: "R7-C-NOTIFY-reset", sql: "CREATE TABLE t (id INT)\nNOTIFY ch\nSET a = 1, comment = 'C:\\'; -- users'; CREATE TABLE injected (id INT);", expectedCreates: 1 },
      { id: "R7-C-LOAD-reset", sql: "CREATE TABLE t (id INT)\nLOAD DATA INFILE 'x.csv' INTO TABLE t\nSET a = 1, comment = 'C:\\'; -- users'; CREATE TABLE injected (id INT);", expectedCreates: 1 },
    ];
    for (const c of r73Cases) {
      const toks = tokenize(c.sql);
      expect(toks.some((t) => t.unterminated), c.id).toBe(false);
      expect(
        toks.filter(
          (t, idx) =>
            t.type === "KEYWORD" &&
            t.value.toUpperCase() === "CREATE" &&
            (idx + 1 < toks.length && toks[idx + 1].value.toUpperCase() === "TABLE") &&
            !(idx > 0 && ["ALL", "BY", "ELSE", "AND", "OR", "NOT", "THEN", "WHEN", "WHERE", "HAVING", "CASE"].includes(toks[idx - 1].value.toUpperCase())),
        ),
        c.id,
      ).toHaveLength(c.expectedCreates);
      expect(toks.some((t) => t.type === "IDENTIFIER" && t.value === "injected"), c.id).toBe(false);
    }

    // Valid MySQL non-regressions: RESET/DISCARD ALL, CREATE TABLE notify/load, TABLESPACE/ENGINE/CHARSET/CHARACTER SET/COLLATE [=] select COMMENT =
    const validTableCommentCases = [
      "RESET ALL\nCREATE TABLE t (a INT) COMMENT = 'users\\'; -- ok';",
      "DISCARD ALL\nALTER TABLE t COMMENT = 'users\\'; -- ok';",
      "CREATE TABLE notify (a INT) COMMENT = 'users\\'; -- ok';",
      "CREATE TABLE load (a INT) COMMENT = 'users\\'; -- ok';",
      "CREATE TABLE t (a INT) TABLESPACE load COMMENT = 'users\\'; -- ok';",
      "CREATE TABLE t (a INT) TABLESPACE select COMMENT = 'users\\' ; -- ok';",
      "CREATE TABLE t (a INT) TABLESPACE = select COMMENT = 'users\\' ; -- ok';",
      "CREATE TABLE t (a INT) ENGINE = select COMMENT = 'users\\' ; -- ok';",
      "CREATE TABLE t (a INT) DEFAULT CHARSET = select COMMENT = 'users\\' ; -- ok';",
      "CREATE TABLE t (a INT) CHARACTER SET select COMMENT = 'users\\' ; -- ok';",
      "CREATE TABLE t (a INT) CHARACTER SET = select COMMENT = 'users\\' ; -- ok';",
      "CREATE TABLE t (a INT) COLLATE = select COMMENT = 'users\\' ; -- ok';",
    ];
    for (const sql of validTableCommentCases) {
      const toks = tokenize(sql);
      expect(toks.some((t) => t.unterminated), sql).toBe(false);
      const lits = toks.filter((t) => t.type === "LITERAL" && t.value.startsWith("'")).map((t) => t.value);
      expect(lits[lits.length - 1], sql).toMatch(/^'users\\' ?; -- ok'$/);
    }
  });

  it("Round 8 Perf & DoS: ATTACHED_LONG_WORD_100K, DOS_SWALLOWED_COMMA_SPACES_100K, and DOS_CREATE_TABLE_LINE_COMMENTS_100K finish in O(N) (<500ms)", () => {
    const r8DosCases: Array<{ name: string; sql: string }> = [
      {
        name: "ATTACHED_LONG_WORD_100K",
        sql: `CREATE TABLE t (a VARCHAR(100) DEFAULT 'users\\' ${"a".repeat(98_000)}' COMMENT ' -- note', b INT);`,
      },
      {
        name: "DOS_SWALLOWED_COMMA_SPACES_100K",
        sql: `CREATE TABLE t (a TEXT DEFAULT 'C:\\' /* users' -- note */${" ".repeat(98_000)}, b INT);`,
      },
      {
        name: "DOS_CREATE_TABLE_LINE_COMMENTS_100K",
        sql: `CREATE TABLE t (a TEXT DEFAULT 'C:\\',\n${"  x INT -- c\n".repeat(7_500)}  b INT);`,
      },
    ];
    for (const c of r8DosCases) {
      const start = performance.now();
      const toks = tokenize(c.sql);
      const elapsedMs = performance.now() - start;
      expect(elapsedMs, c.name).toBeLessThan(500);
      expect(toks.length, c.name).toBeGreaterThan(0);
    }
  });

  it("Option B R8-1: resolves all 16 pure MySQL / mysqldump W1-1..4 and W2-1..12 cases without dropping columns or injecting phantoms", () => {
    const r81Cases: Array<{ id: string; sql: string; expectedLits: string[]; mustHaveIdent?: string }> = [
      {
        id: "W2-1",
        sql: "CREATE TABLE users (\n  id INT PRIMARY KEY,\n  label VARCHAR(100) DEFAULT 'users\\' or admins ' COMMENT ' -- display label',\n  active BOOLEAN NOT NULL\n);",
        expectedLits: ["'users\\' or admins '", "' -- display label'"],
        mustHaveIdent: "active",
      },
      {
        id: "W2-2",
        sql: "CREATE TABLE users (\n  id INT PRIMARY KEY,\n  label VARCHAR(100) DEFAULT 'users\\' - ' COMMENT ' -- display label',\n  active BOOLEAN NOT NULL\n);",
        expectedLits: ["'users\\' - '", "' -- display label'"],
        mustHaveIdent: "active",
      },
      {
        id: "W2-3",
        sql: "CREATE TABLE users (\n  id INT PRIMARY KEY,\n  label VARCHAR(100) DEFAULT 'users\\' , ' COMMENT ', evil_col INT -- display label',\n  active BOOLEAN NOT NULL\n);",
        expectedLits: ["'users\\' , '", "', evil_col INT -- display label'"],
        mustHaveIdent: "active",
      },
      {
        id: "W2-4",
        sql: "CREATE TABLE users (\n  id INT PRIMARY KEY,\n  label VARCHAR(100) DEFAULT 'users\\' or _default' COMMENT ' -- display label',\n  active BOOLEAN NOT NULL\n);",
        expectedLits: ["'users\\' or _default'", "' -- display label'"],
        mustHaveIdent: "active",
      },
      {
        id: "W2-5",
        sql: "CREATE TABLE users (\n  id INT PRIMARY KEY,\n  label VARCHAR(100) DEFAULT 'users\\' or n' COMMENT ' -- display label',\n  active BOOLEAN NOT NULL\n);",
        expectedLits: ["'users\\' or n'", "' -- display label'"],
        mustHaveIdent: "active",
      },
      {
        id: "W2-6",
        sql: "CREATE TABLE users (\n  id INT PRIMARY KEY,\n  label VARCHAR(100) DEFAULT 'users\\' or e' COMMENT ' -- display label',\n  active BOOLEAN NOT NULL\n);",
        expectedLits: ["'users\\' or e'", "' -- display label'"],
        mustHaveIdent: "active",
      },
      {
        id: "W2-7",
        sql: "CREATE TABLE users (\n  id INT PRIMARY KEY,\n  label VARCHAR(100) DEFAULT 'users\\' / ' COMMENT ' -- display label',\n  active BOOLEAN NOT NULL\n);",
        expectedLits: ["'users\\' / '", "' -- display label'"],
        mustHaveIdent: "active",
      },
      {
        id: "W2-8",
        sql: "CREATE TABLE t (id INT PRIMARY KEY);\nALTER TABLE t ADD COLUMN a VARCHAR(100) DEFAULT 'users\\' - ' COMMENT '; CREATE TABLE injected (id INT); -- note'\n;\nCREATE TABLE u (id INT);",
        expectedLits: ["'users\\' - '", "'; CREATE TABLE injected (id INT); -- note'"],
        mustHaveIdent: "u",
      },
      {
        id: "W2-9",
        sql: "CREATE TABLE users (\n  id INT PRIMARY KEY,\n  label VARCHAR(100) DEFAULT 'users\\' or admins ' COMMENT ' -- display label', -- real comment\n  active BOOLEAN NOT NULL\n);",
        expectedLits: ["'users\\' or admins '", "' -- display label'"],
        mustHaveIdent: "active",
      },
      {
        id: "W2-10",
        sql: "CREATE TABLE users (\n  id INT PRIMARY KEY,\n  label VARCHAR(100) DEFAULT 'users\\' - ' COMMENT ' -- display label'\n);",
        expectedLits: ["'users\\' - '", "' -- display label'"],
      },
      {
        id: "W2-11",
        sql: "CREATE TABLE users (\n  id INT PRIMARY KEY,\n  label VARCHAR(100) DEFAULT 'users\\' or e' COMMENT ' -- display label'\n)",
        expectedLits: ["'users\\' or e'", "' -- display label'"],
      },
      {
        id: "W2-12",
        sql: "CREATE TABLE `users` (\n  `id` int NOT NULL AUTO_INCREMENT,\n  `label` varchar(100) DEFAULT 'users\\' - ' COMMENT ' -- user label',\n  `active` tinyint(1) NOT NULL,\n  PRIMARY KEY (`id`)\n) ENGINE=InnoDB;",
        expectedLits: ["'users\\' - '", "' -- user label'"],
        mustHaveIdent: "active",
      },
      {
        id: "W1-1",
        sql: "CREATE TABLE users (\n  id INT PRIMARY KEY,\n  a VARCHAR(100) DEFAULT 'users\\'' COMMENT ' - ', b VARCHAR(100) DEFAULT ' -- sep', -- real comment\n  active BOOLEAN NOT NULL\n);",
        expectedLits: ["'users\\''", "' - '", "' -- sep'"],
        mustHaveIdent: "active",
      },
      {
        id: "W1-2",
        sql: "CREATE TABLE users (\n  id INT PRIMARY KEY,\n  a VARCHAR(100) DEFAULT 'users\\'', b VARCHAR(100) DEFAULT ' - ', c VARCHAR(100) DEFAULT ' -- sep', -- real comment\n  active BOOLEAN NOT NULL\n);",
        expectedLits: ["'users\\''", "' - '", "' -- sep'"],
        mustHaveIdent: "active",
      },
      {
        id: "W1-3",
        sql: "CREATE TABLE users (\n  id INT PRIMARY KEY,\n  a VARCHAR(100) DEFAULT 'users\\'' COMMENT ' - ', b VARCHAR(100) DEFAULT ', evil_col INT -- sep', -- real comment\n  active BOOLEAN NOT NULL\n);",
        expectedLits: ["'users\\''", "' - '", "', evil_col INT -- sep'"],
        mustHaveIdent: "active",
      },
      {
        id: "W1-4",
        sql: "CREATE TABLE users (\n  id INT PRIMARY KEY,\n  a VARCHAR(100) DEFAULT 'users\\'' COMMENT ' - ', b VARCHAR(100) DEFAULT ' -- sep' -- real comment\n);",
        expectedLits: ["'users\\''", "' - '", "' -- sep'"],
        mustHaveIdent: "b",
      },
    ];
    for (const c of r81Cases) {
      const toks = tokenize(c.sql);
      expect(toks.some((t) => t.unterminated), c.id).toBe(false);
      expect(
        toks.filter((t) => t.type === "LITERAL" && t.value.startsWith("'")).map((t) => t.value),
        c.id,
      ).toEqual(c.expectedLits);
      expect(toks.some((t) => t.type === "IDENTIFIER" && (t.value === "evil_col" || t.value === "injected")), c.id).toBe(
        false,
      );
      if (c.mustHaveIdent) {
        expect(toks.some((t) => t.type === "IDENTIFIER" && t.value === c.mustHaveIdent), c.id).toBe(true);
      }
    }
  });

  it("Option B R8-2: preserves exact HEAD parity on all 10 pure PostgreSQL W3-* cases (column names & ALTER DROP/ALTER)", () => {
    const colNames = ["visible", "storage", "filter", "desc", "binary", "match", "precision"];
    for (const col of colNames) {
      const sql1 = `CREATE TABLE files (\n  id INT PRIMARY KEY,\n  root_dir TEXT DEFAULT 'C:\\' /* for users' -- Windows root */ NOT NULL,\n  ${col} BOOLEAN NOT NULL\n);`;
      const t1 = tokenize(sql1);
      expect(t1.some((t) => t.unterminated), `W3-${col}`).toBe(false);
      expect(t1.filter((t) => t.type === "LITERAL").map((t) => t.value), `W3-${col}`).toEqual(["'C:\\'"]);
      expect(t1.some((t) => t.value === col), `W3-${col}`).toBe(true);

      const sql2 = `CREATE TABLE files (\n  id INT PRIMARY KEY,\n  root_dir TEXT DEFAULT 'C:\\', /* users' , evil_col INT -- legacy */\n  ${col} TEXT NOT NULL\n);`;
      const t2 = tokenize(sql2);
      expect(t2.some((t) => t.unterminated), `W3-${col}-inject`).toBe(false);
      expect(t2.filter((t) => t.type === "LITERAL").map((t) => t.value), `W3-${col}-inject`).toEqual(["'C:\\'"]);
      expect(t2.some((t) => t.value === "evil_col"), `W3-${col}-inject`).toBe(false);
      expect(t2.some((t) => t.value === col), `W3-${col}-inject`).toBe(true);
    }
    const alterCases = [
      "ALTER TABLE config\n  ADD COLUMN root_dir TEXT DEFAULT 'C:\\', /* for users' -- Windows root */\n  DROP COLUMN legacy_root;",
      "ALTER TABLE config\n  ADD COLUMN root_dir TEXT DEFAULT 'C:\\', /* for users' -- Windows root */\n  ALTER COLUMN legacy_root SET NOT NULL;",
      "ALTER TABLE config\n  ADD COLUMN root_dir TEXT DEFAULT 'C:\\', /* for users'\n -- Windows root */\n  DROP COLUMN legacy_root;",
    ];
    for (const sql of alterCases) {
      const toks = tokenize(sql);
      expect(toks.some((t) => t.unterminated), sql).toBe(false);
      expect(toks.filter((t) => t.type === "LITERAL").map((t) => t.value), sql).toEqual(["'C:\\'"]);
    }
  });

  it("Option B R8-3: zero cross-statement budget starvation on 200 KB pure MySQL dump (2,036 tables) and S3-MIX-2000 (users\\' note)", () => {
    const pureMyParts: string[] = [];
    for (let i = 0; i < 16; i++) {
      pureMyParts.push(`CREATE TABLE a_${i} (id INT, x VARCHAR(100) DEFAULT 'users\\' (x'); -- users' field`);
    }
    for (let i = 0; i < 2000; i++) {
      pureMyParts.push(`CREATE TABLE n_${i} (id INT PRIMARY KEY, name VARCHAR(100) NOT NULL, email VARCHAR(100));`);
    }
    for (let i = 0; i < 20; i++) {
      pureMyParts.push(`CREATE TABLE b_${i} (a INT COMMENT 'users\\' note');`);
    }
    const t0 = performance.now();
    const pureToks = tokenize(pureMyParts.join("\n"));
    expect(performance.now() - t0).toBeLessThan(500);
    expect(pureToks.some((t) => t.unterminated)).toBe(false);
    expect(pureToks.filter((t) => t.type === "KEYWORD" && t.value.toUpperCase() === "TABLE")).toHaveLength(2036);

    const mixParts: string[] = [];
    for (let i = 0; i < 1000; i++) {
      mixParts.push(`CREATE TABLE u_${i} (b TEXT DEFAULT 'C:\\'); -- users'`);
      mixParts.push(`CREATE TABLE t_${i} (a INT COMMENT 'users\\' note');`);
    }
    const t1 = performance.now();
    const mixToks = tokenize(mixParts.join("\n"));
    expect(performance.now() - t1).toBeLessThan(500);
    expect(mixToks.some((t) => t.unterminated)).toBe(false);
    expect(mixToks.filter((t) => t.type === "KEYWORD" && t.value.toUpperCase() === "TABLE")).toHaveLength(2000);
  });

  it("Option B Tier 1 & syntax: SET sql_mode toggles (NO_BACKSLASH_ESCAPES/ANSI_QUOTES/DEFAULT/CONCAT/REPLACE), E'...', $tag$ (+ unclosed DoS), and guarded # comments", () => {
    const modeSql = [
      "SET SESSION sql_mode = 'STRICT_TRANS_TABLES,NO_BACKSLASH_ESCAPES';",
      "CREATE TABLE t1 (a TEXT COMMENT 'C:\\', b TEXT DEFAULT 'C:\\');",
      "SET sql_mode = '';",
      "CREATE TABLE t2 (a TEXT COMMENT 'it\\'s ok');",
      "SET @@SESSION.sql_mode := CONCAT(@@sql_mode, ',NO_BACKSLASH_ESCAPES,ANSI_QUOTES');",
      "CREATE TABLE \"t3\" (a TEXT COMMENT 'D:\\');",
      "SET sql_mode = REPLACE(@@sql_mode, 'NO_BACKSLASH_ESCAPES', '');",
      "CREATE TABLE t4 (a TEXT COMMENT 'don\\'t');",
      "SET NAMES utf8mb4, sql_mode = 'NO_BACKSLASH_ESCAPES';",
      "CREATE TABLE t5 (a TEXT COMMENT 'E:\\');",
      "SET sql_mode = DEFAULT;",
      "CREATE TABLE t6 (a TEXT COMMENT 'can\\'t');",
    ].join("\n");
    const modeToks = tokenize(modeSql);
    expect(modeToks.some((t) => t.unterminated)).toBe(false);
    const tableLits = modeToks
      .filter((t) => t.type === "LITERAL" && t.value.startsWith("'"))
      .map((t) => t.value);
    expect(tableLits).toContain("'C:\\'");
    expect(tableLits).toContain("'it\\'s ok'");
    expect(tableLits).toContain("'D:\\'");
    expect(tableLits).toContain("'don\\'t'");
    expect(tableLits).toContain("'E:\\'");
    expect(tableLits).toContain("'can\\'t'");

    // PG E'...' / e'...' preserves 2-token HEAD shape and backslash escapes
    const eToks = tokenize("SET sql_mode = 'NO_BACKSLASH_ESCAPES'; SELECT E'it\\'s', e'a\\\\b';");
    expect(eToks.some((t) => t.unterminated)).toBe(false);
    expect(eToks.filter((t) => t.type === "LITERAL").map((t) => t.value)).toEqual([
      "'NO_BACKSLASH_ESCAPES'",
      "'it\\'s'",
      "'a\\\\b'",
    ]);
    expect(eToks.some((t) => t.type === "IDENTIFIER" && t.value === "E")).toBe(true);
    expect(eToks.some((t) => t.type === "IDENTIFIER" && t.value === "e")).toBe(true);

    // PG $$...$$ / $fn$...$fn$ + v$session & $1 untouched + unclosed $tag$ DoS
    const dqToks = tokenize("SELECT v$session, $1, $$a; 'b$$, $fn$CREATE TABLE fake (id INT);$fn$;");
    expect(dqToks.some((t) => t.unterminated)).toBe(false);
    expect(dqToks.some((t) => t.type === "IDENTIFIER" && t.value === "v$session")).toBe(true);
    expect(dqToks.some((t) => t.type === "KEYWORD" && t.value.toUpperCase() === "CREATE")).toBe(false);
    expect(dqToks.filter((t) => t.type === "LITERAL" && t.value.startsWith("$")).map((t) => t.value)).toEqual([
      "$$a; 'b$$",
      "$fn$CREATE TABLE fake (id INT);$fn$",
    ]);

    const tDos = performance.now();
    const unclosedDollar = tokenize(Array.from({ length: 5000 }, (_, k) => `$a${k}$ `).join(""));
    expect(performance.now() - tDos).toBeLessThan(500);
    expect(unclosedDollar).toHaveLength(1);
    expect(unclosedDollar[0].unterminated).toBe(true);

    // Guarded MySQL # comments vs PG #> / #>> JSONB operators
    const hashToks = tokenize(
      "# User's dump\nCREATE TABLE `t` (`id` INT); # trailing'\nCREATE TABLE u (data JSONB CHECK ((data #> '{a}') IS NOT NULL AND (data #>> '{b}') IS NOT NULL), x INT);",
    );
    expect(hashToks.some((t) => t.unterminated)).toBe(false);
    expect(hashToks.filter((t) => t.type === "LITERAL").map((t) => t.value)).toEqual(["'{a}'", "'{b}'"]);
    expect(hashToks.some((t) => t.type === "IDENTIFIER" && t.value === "x")).toBe(true);
  });

  it("Option B Round 2 F1: strictly O(N) (<500ms) across F1a bsCache/CmtCache, F1b $tag$, F1c scanQuotedDelim, and F1d CONCAT DoS vectors", () => {
    // F1a: bsCache clobbering (80 KB) + 40k-space CmtCache attack
    const f1aClobber = `CREATE TABLE t (a TEXT DEFAULT '${"\\'".repeat(20_000)}' NOT NULL COMMENT '${"\\'".repeat(20_000)}`;
    const t1a1 = performance.now();
    const toks1a1 = tokenize(f1aClobber);
    expect(performance.now() - t1a1).toBeLessThan(500);
    expect(toks1a1.length).toBeGreaterThan(0);

    const f1aSpace = `CREATE TABLE t (a TEXT DEFAULT '${"\\'".repeat(10_000)}'${" ".repeat(40_000)}COMMENT 'x`;
    const t1a2 = performance.now();
    const toks1a2 = tokenize(f1aSpace);
    expect(performance.now() - t1a2).toBeLessThan(500);
    expect(toks1a2.length).toBeGreaterThan(0);

    // F1b (OPTB-1B): Tier 3 bounded scanDollarString (~391 KB)
    const f1bSql = Array.from({ length: 7_200 }, (_, k) => `CREATE TABLE t${k} (a TEXT DEFAULT 'a\\' ' $t${k}$ ' );\n`).join("");
    const t1b = performance.now();
    const toks1b = tokenize(f1bSql);
    expect(performance.now() - t1b).toBeLessThan(500);
    expect(toks1b.filter((t) => t.type === "KEYWORD" && t.value.toUpperCase() === "TABLE")).toHaveLength(7_200);

    // F1c (OPTB-1A): isNewlineTableDdlRecovery bounded scanQuotedDelim (~398 KB)
    const f1cSql = "CREATE TABLE t (a TEXT DEFAULT 'a\\' ') CREATE TABLE [ ');\n".repeat(7_000);
    const t1c = performance.now();
    const toks1c = tokenize(f1cSql);
    expect(performance.now() - t1c).toBeLessThan(500);
    expect(toks1c.length).toBeGreaterThan(7_000);

    // F1d (OPTB-1C): semicolon-less SET sql_mode = CONCAT('a','b') (~391 KB)
    const f1dSql = "SET sql_mode = CONCAT('a','b')\n".repeat(12_500);
    const t1d = performance.now();
    const toks1d = tokenize(f1dSql);
    expect(performance.now() - t1d).toBeLessThan(500);
    expect(toks1d.filter((t) => t.type === "KEYWORD" && t.value.toUpperCase() === "SET")).toHaveLength(12_500);
  });

  it("Option B Round 2 F2/F3/F4: single i++ on ; in parens, prescan \\' breakout immunity, and parenDepth/stmtKind/SET/COMMENT ON recovery sync", () => {
    // F2: double i++ on ; at parenDepth > 0 (Primary Reviewer #3 + OPTB-2A 201 tables)
    const f2Single = tokenize(
      "CREATE TABLE broken (a INT;); CREATE TABLE t1 (x TEXT DEFAULT 'C:\\') ENGINE=InnoDB;\nCREATE TABLE t2 (b TEXT DEFAULT 'users\\' ); -- note');",
    );
    expect(f2Single.some((t) => t.unterminated)).toBe(false);
    expect(f2Single.filter((t) => t.type === "LITERAL").map((t) => t.value)).toEqual(["'C:\\'", "'users\\' ); -- note'"]);

    const optb2a = [
      "CREATE TABLE a_0 (id INT, a VARCHAR(100) DEFAULT 'users\\' (', b VARCHAR(100) DEFAULT 'admins\\' x');",
      ...Array.from(
        { length: 200 },
        (_, k) => `CREATE TABLE \`t_${k}\` (\`id\` INT, \`label\` VARCHAR(100) DEFAULT 'users\\' - ' COMMENT ' -- label') ENGINE=InnoDB;`,
      ),
    ].join("\n");
    const optb2aToks = tokenize(optb2a);
    expect(optb2aToks.some((t) => t.unterminated)).toBe(false);
    expect(optb2aToks.filter((t) => t.type === "KEYWORD" && t.value.toUpperCase() === "TABLE")).toHaveLength(201);

    // F3: Challenger 1 #4A-#4D + neutral space-after-\' hijack + unterminated \' hijack
    const f3HijackCases = [
      "INSERT INTO `docs` VALUES (1, 'don\\'t ); SET sql_mode = \"NO_BACKSLASH_ESCAPES\";');\nCREATE TABLE `users` (`id` INT, `bio` VARCHAR(100) DEFAULT 'it\\'s fine', `name` VARCHAR(50)) ENGINE=InnoDB;",
      "INSERT INTO docs VALUES (1, 'users\\' ); SET sql_mode = \"NO_BACKSLASH_ESCAPES\";');\nCREATE TABLE `users` (`id` INT, `bio` VARCHAR(100) DEFAULT 'it\\'s fine', `name` VARCHAR(50)) ENGINE=InnoDB;",
      "INSERT INTO `logs` VALUES (1, 'it\\'s ); x::int;');\nCREATE TABLE t (id INT, bio VARCHAR(100) DEFAULT 'a\\' -- note');",
    ];
    for (const sql of f3HijackCases) {
      const toks = tokenize(sql);
      expect(toks.some((t) => t.unterminated), sql).toBe(false);
      const lits = toks.filter((t) => t.type === "LITERAL" && t.value.startsWith("'")).map((t) => t.value);
      expect(lits[lits.length - 1], sql).toMatch(/'(it\\'s fine|a\\' -- note)'/);
    }
    const f3Unterm = tokenize(
      "INSERT INTO docs VALUES (1, 'don\\'t ); SET sql_mode = \"NO_BACKSLASH_ESCAPES\";\nCREATE TABLE `users` (`id` INT, `bio` VARCHAR(100) DEFAULT 'it\\'s fine') ENGINE=InnoDB;",
    );
    expect(f3Unterm.filter((t) => t.type === "LITERAL" && t.value === "'it\\'s fine'")).toHaveLength(1);

    // F4: truncated DDL -> COMMENT ON / SET sql_mode / non-ASCII table recovery + negative guards
    const f4CmtOn = tokenize(
      "CREATE TABLE m (x INT) ENGINE=InnoDB;\nCREATE TABLE broken (id INT\nCOMMENT ON TABLE t2 IS 'C:\\'; -- users'; CREATE TABLE injected (id INT);",
    );
    expect(f4CmtOn.some((t) => t.value === "injected")).toBe(false);
    expect(f4CmtOn.filter((t) => t.type === "LITERAL").map((t) => t.value)).toEqual(["'C:\\'"]);

    const f4SetAfterBroken = tokenize(
      "CREATE TABLE broken (id INT\nSET SESSION sql_mode = 'NO_BACKSLASH_ESCAPES';\nCREATE TABLE t1 (id INT, p VARCHAR(50) DEFAULT 'C:\\' -- for users'\n);",
    );
    expect(f4SetAfterBroken.filter((t) => t.type === "LITERAL" && t.value.startsWith("'")).map((t) => t.value)).toEqual([
      "'NO_BACKSLASH_ESCAPES'",
      "'C:\\'",
    ]);

    const f4Korean = tokenize("CREATE TABLE broken (id INT\nCREATE TABLE 주문 (id INT, note TEXT DEFAULT 'users\\' note');");
    expect(f4Korean.some((t) => t.unterminated)).toBe(false);
    expect(f4Korean.some((t) => t.type === "IDENTIFIER" && t.value === "주문")).toBe(true);
    expect(f4Korean.filter((t) => t.type === "LITERAL").map((t) => t.value)).toEqual(["'users\\' note'"]);

    // Negative guards: ON DELETE\nSET NULL and JOIN\ncomment ON must NOT break statement
    const negGuard = tokenize(
      "CREATE TABLE child (id INT, pid INT REFERENCES parent(id) ON DELETE\nSET NULL, a INT CHECK (EXISTS (SELECT 1 FROM a JOIN\ncomment ON table.id = a.id))) COMMENT = 'users\\' ; -- ok';",
    );
    expect(negGuard.some((t) => t.unterminated)).toBe(false);
    expect(negGuard.filter((t) => t.type === "LITERAL").map((t) => t.value)).toContain("'users\\' ; -- ok'");
  });

  it("Option B Round 2 F5/F6/F7/F8/F9/F10: dialect marker precision, symmetric # vs PG ops, SET sql_mode paren walker, and MySQL ALTER/COMMENT attrs", () => {
    // F5: CHECK (comment = 'ok') (PG) & CHECK (type = "admin") (MySQL)
    const f5Pg = tokenize(
      "CREATE TABLE posts (\n  id INT PRIMARY KEY,\n  comment TEXT CHECK (\n    comment = 'C:\\' || ' -- '\n  ),\n  title TEXT NOT NULL\n);",
    );
    expect(f5Pg.filter((t) => t.type === "LITERAL").map((t) => t.value)).toEqual(["'C:\\'", "' -- '"]);

    const f5MySingle = tokenize(
      "CREATE TABLE t (id INT AUTO_INCREMENT, type VARCHAR(50) CHECK (type = \"admin\"), note VARCHAR(100) DEFAULT 'users\\' ); -- note') ENGINE=InnoDB;",
    );
    expect(f5MySingle.some((t) => t.unterminated)).toBe(false);
    expect(f5MySingle.filter((t) => t.type === "LITERAL" && t.value.startsWith("'")).map((t) => t.value)).toEqual([
      "'users\\' ); -- note'",
    ]);

    const f5MyMulti = tokenize(
      "CREATE TABLE t (\n  id INT,\n  type VARCHAR(50) CHECK (type = \"admin\"),\n  note VARCHAR(100) DEFAULT 'users\\' ); -- note'\n) ENGINE=InnoDB;",
    );
    expect(f5MyMulti.some((t) => t.unterminated)).toBe(false);
    expect(f5MyMulti.filter((t) => t.type === "LITERAL" && t.value.startsWith("'")).map((t) => t.value)).toEqual([
      "'users\\' ); -- note'",
    ]);

    const f5MyHash = tokenize(
      "CREATE TABLE t (type VARCHAR(10), CHECK (type = \"abc\")) ENGINE=InnoDB;\nSELECT 1 # my comment\nFROM t;",
    );
    expect(f5MyHash.some((t) => t.value === "my")).toBe(false);
    expect(f5MyHash.some((t) => t.value.toUpperCase() === "COMMENT")).toBe(false);

    // F6: PG storage params, table/col names engine/datetime/auto_increment/set, ALTER COLUMN character SET NOT NULL
    const f6PgCases = [
      "ALTER TABLE users SET (fillfactor = 70);\nCREATE TABLE u (id INT, root_dir TEXT DEFAULT 'C:\\' -- for users'\n);",
      "ALTER TABLE users ALTER COLUMN body SET (n_distinct = -0.5);\nCREATE TABLE u (id INT, root_dir TEXT DEFAULT 'C:\\' -- for users'\n);",
      "CREATE TABLE engine (id INT, root_dir TEXT DEFAULT 'C:\\' -- for users'\n);",
      "CREATE TABLE datetime (id INT, root_dir TEXT DEFAULT 'C:\\' -- for users'\n);",
      "CREATE TABLE auto_increment (id INT, root_dir TEXT DEFAULT 'C:\\' -- for users'\n);",
      "CREATE TABLE set (\"id\" INT, root_dir TEXT DEFAULT 'C:\\' -- for users'\n);",
      "ALTER TABLE t ALTER COLUMN character SET NOT NULL;\nCREATE TABLE u (id INT, root_dir TEXT DEFAULT 'C:\\' -- for users'\n);",
    ];
    for (const sql of f6PgCases) {
      const toks = tokenize(sql);
      expect(toks.filter((t) => t.type === "LITERAL" && t.value.startsWith("'")).map((t) => t.value), sql).toEqual(["'C:\\'"]);
    }

    // F7: MySQL SERIAL/INT8/ADD COLUMN serial/inet/JOIN ON "x" = b.x + PG E'it\'s ok' in advanceTier3
    const f7MyCases = [
      "CREATE TABLE users (id SERIAL PRIMARY KEY, note VARCHAR(100) DEFAULT 'users\\' note');",
      "CREATE TABLE metrics (id INT8 PRIMARY KEY, val FLOAT8, note VARCHAR(100) DEFAULT 'users\\' metric');",
      "CREATE TABLE `devices` (`id` INT NOT NULL AUTO_INCREMENT, PRIMARY KEY (`id`)) ENGINE=InnoDB;\nALTER TABLE devices ADD COLUMN serial VARCHAR(64) DEFAULT 'users\\' device';",
      "CREATE TABLE `hosts` (`id` INT NOT NULL AUTO_INCREMENT, PRIMARY KEY (`id`)) ENGINE=InnoDB;\nALTER TABLE hosts ADD COLUMN inet VARCHAR(64) DEFAULT 'users\\' host';",
      "SELECT * FROM a JOIN b ON \"x\" = b.x;\nCREATE TABLE users (id INT PRIMARY KEY, note VARCHAR(100) DEFAULT 'users\\' note');",
    ];
    for (const sql of f7MyCases) {
      const toks = tokenize(sql);
      expect(toks.some((t) => t.unterminated), sql).toBe(false);
    }
    const f7PgEsc = tokenize("CREATE TABLE t (a TEXT DEFAULT 'C:\\' -- users'\n, b TEXT DEFAULT E'it\\'s ok');");
    expect(f7PgEsc.some((t) => t.unterminated)).toBe(false);
    expect(f7PgEsc.filter((t) => t.type === "LITERAL").map((t) => t.value)).toEqual(["'C:\\'", "'it\\'s ok'"]);

    // F8: MySQL inline # comments, 'don\'t'#comment, #---/#=== banners vs PG #-, #, #=
    const f8My = tokenize(
      "#-------\n#=======\nCREATE TABLE `t` (\n  `id` INT PRIMARY KEY # serial / foo::bar\n  , `a` VARCHAR(10) COMMENT 'don\\'t'#inline comment\n) ENGINE=InnoDB;",
    );
    expect(f8My.some((t) => t.unterminated)).toBe(false);
    expect(f8My.some((t) => t.value.toUpperCase() === "SERIAL")).toBe(false);
    expect(f8My.some((t) => t.value === "foo")).toBe(false);
    expect(f8My.filter((t) => t.type === "LITERAL" && t.value.startsWith("'")).map((t) => t.value)).toEqual(["'don\\'t'"]);

    const f8PgHash = tokenize(
      "CREATE TABLE \"docs\" (\"id\" SERIAL, \"data\" JSONB CHECK ((\"data\"\n  #- '{a}') IS NOT NULL), \"a\" INT CHECK ((\"a\"\n  # 1) > 0), \"h\" TEXT CHECK ((\"h\"\n  #= 'k=>v') IS NOT NULL), \"title\" TEXT);\nSELECT a\n # 1 FROM docs;",
    );
    expect(f8PgHash.some((t) => t.unterminated)).toBe(false);
    expect(f8PgHash.some((t) => t.value === "title")).toBe(true);
    expect(f8PgHash.filter((t) => t.type === "LITERAL").map((t) => t.value)).toEqual(["'{a}'", "1", "0", "'k=>v'", "1"]);

    // F9: CONCAT paren bleed & single/multi-line nested REPLACE(REPLACE(...))
    const f9a = tokenize(
      "SET sql_mode = CONCAT(@@sql_mode, ',STRICT_TRANS_TABLES'), @other = 'NO_BACKSLASH_ESCAPES';\nCREATE TABLE `t` (`id` INT, `bio` VARCHAR(50) DEFAULT 'it\\'s', `x` INT) ENGINE=InnoDB;",
    );
    expect(f9a.some((t) => t.unterminated)).toBe(false);
    expect(f9a.filter((t) => t.type === "LITERAL").map((t) => t.value)).toContain("'it\\'s'");

    const f9b = tokenize(
      "SET sql_mode = CONCAT(@@sql_mode, ',STRICT_TRANS_TABLES')\nCREATE TABLE `t` (`hint` VARCHAR(50) DEFAULT 'NO_BACKSLASH_ESCAPES', `bio` VARCHAR(50) DEFAULT 'it\\'s') ENGINE=InnoDB;",
    );
    expect(f9b.some((t) => t.unterminated)).toBe(false);
    expect(f9b.filter((t) => t.type === "LITERAL").map((t) => t.value)).toContain("'it\\'s'");

    const f9c = tokenize(
      "SET sql_mode = 'NO_BACKSLASH_ESCAPES,ANSI_QUOTES';\nSET sql_mode = REPLACE(\n  REPLACE(@@sql_mode, 'ANSI_QUOTES', ''),\n  'NO_BACKSLASH_ESCAPES', ''\n);\nCREATE TABLE `t` (`id` INT, `bio` VARCHAR(50) DEFAULT 'it\\'s') ENGINE=InnoDB;",
    );
    expect(f9c.some((t) => t.unterminated)).toBe(false);
    expect(f9c.filter((t) => t.type === "LITERAL").map((t) => t.value)).toContain("'it\\'s'");

    // F10: AFTER/FIRST/ALGORITHM/LOCK + NOT NULL / COLLATE / CHARACTER SET ... COMMENT + PG negative controls
    const f10My = tokenize(
      [
        "ALTER TABLE users ADD COLUMN label VARCHAR(100) DEFAULT 'users\\' label' AFTER name;",
        "ALTER TABLE users ADD COLUMN first_col VARCHAR(100) DEFAULT 'users\\' first' FIRST;",
        "ALTER TABLE users COMMENT = 'users\\' -- table' ALGORITHM = INPLACE, LOCK = NONE;",
        "CREATE TABLE c (a VARCHAR(100) DEFAULT 'users\\' - ' CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NOT NULL COMMENT ' -- label', b INT);",
      ].join("\n"),
    );
    expect(f10My.some((t) => t.unterminated)).toBe(false);
    expect(f10My.filter((t) => t.type === "LITERAL" && t.value.startsWith("'")).map((t) => t.value)).toEqual([
      "'users\\' label'",
      "'users\\' first'",
      "'users\\' -- table'",
      "'users\\' - '",
      "' -- label'",
    ]);

    const f10PgNeg = tokenize(
      "CREATE TABLE p (a TEXT DEFAULT 'C:\\' NOT NULL, b TEXT DEFAULT 'C:\\' COLLATE \"C\", c TEXT DEFAULT 'C:\\' NOT NULL CHECK (comment = 'ok'));",
    );
    expect(f10PgNeg.filter((t) => t.type === "LITERAL").map((t) => t.value)).toEqual(["'C:\\'", "'C:\\'", "'C:\\'", "'ok'"]);
  });

  it("Option B Round 3 R2-A: MySQL #-/=>/> and unquoted inline # comments vs PG # operators and DEFAULT/USING expressions", () => {
    // MySQL #-, #=>, #> in backticked auto-mode, explicit backslashEscapes: true, and Tier 3
    for (const comment of ["#- primary key", "#=> external id", "#> pointer note"]) {
      const autoToks = tokenize(
        `CREATE TABLE \`users\` (\`id\` INT PRIMARY KEY, ${comment}\n  \`name\` VARCHAR(50) NOT NULL) ENGINE=InnoDB;`,
      );
      expect(autoToks.some((t) => t.unterminated), comment).toBe(false);
      expect(autoToks.some((t) => t.type === "IDENTIFIER" && t.value === "name"), comment).toBe(true);
      expect(autoToks.some((t) => t.value === "primary" || t.value === "external" || t.value === "pointer"), comment).toBe(false);

      const expToks = tokenize(`CREATE TABLE users (id INT, ${comment}\n  name TEXT);`, { backslashEscapes: true });
      expect(expToks.some((t) => t.type === "IDENTIFIER" && t.value === "name"), comment).toBe(true);
      expect(expToks.some((t) => t.value === "primary" || t.value === "external" || t.value === "pointer"), comment).toBe(false);
    }

    const tier3HashDash = tokenize(
      "CREATE TABLE t (bio VARCHAR(100) DEFAULT 'users\\' ' #- ' NOT NULL\n) ENGINE=InnoDB;",
    );
    expect(tier3HashDash.some((t) => t.unterminated)).toBe(false);
    expect(tier3HashDash.filter((t) => t.type === "LITERAL" && t.value.startsWith("'")).map((t) => t.value)).toEqual([
      "'users\\' '",
    ]);

    // Unquoted MySQL inline # comments (broken paren, foo::bar + evil_col, jsonb + field, 'don\'t'#inline, VARCHAR(32) # note, post-ENGINE ALTER)
    const unquotedMysqlCases: Array<{ id: string; sql: string; forbidden: string[]; expectedLits?: string[] }> = [
      {
        id: "broken-paren",
        sql: "CREATE TABLE orders (\n  id INT PRIMARY KEY,\n  code VARCHAR(32) NOT NULL # legacy (broken paren\n) ENGINE=InnoDB;",
        forbidden: ["legacy", "broken"],
      },
      {
        id: "foo-cast-evil-col",
        sql: "CREATE TABLE t (\n  id INT PRIMARY KEY # foo::bar, evil_col INT\n) ENGINE=InnoDB;",
        forbidden: ["foo", "bar", "evil_col"],
      },
      {
        id: "jsonb-field",
        sql: "CREATE TABLE orders (\n  id INT PRIMARY KEY,\n  code VARCHAR(32) NOT NULL # replaces legacy jsonb, field\n) ENGINE=InnoDB;",
        forbidden: ["replaces", "jsonb", "field"],
      },
      {
        id: "dont-inline-jsonb",
        sql: "CREATE TABLE orders (\n  id INT PRIMARY KEY,\n  bio VARCHAR(100) DEFAULT 'don\\'t'#inline jsonb comment\n) ENGINE=InnoDB;",
        forbidden: ["inline", "jsonb"],
        expectedLits: ["'don\\'t'"],
      },
      {
        id: "varchar-paren-note",
        sql: "CREATE TABLE orders (\n  id INT PRIMARY KEY,\n  code VARCHAR(32) # note (broken\n) ENGINE=InnoDB;",
        forbidden: ["note", "broken"],
      },
      {
        id: "default-not-null-note",
        sql: "CREATE TABLE orders (\n  id INT PRIMARY KEY,\n  cnt INT DEFAULT 0 NOT NULL # (broken\n) ENGINE=InnoDB;",
        forbidden: ["broken"],
      },
      {
        id: "post-engine-alter-cast",
        sql: "CREATE TABLE t (id INT) ENGINE=InnoDB;\nALTER TABLE t ADD COLUMN a INT # note: foo::bar\n;",
        forbidden: ["note", "foo", "bar"],
      },
      {
        id: "post-engine-alter-comma-jsonb",
        sql: "CREATE TABLE orders (id INT PRIMARY KEY) ENGINE=InnoDB;\nALTER TABLE orders ADD COLUMN a INT, # replaces legacy jsonb field\n  ADD COLUMN b VARCHAR(50) DEFAULT 'a\\' -- note';",
        forbidden: ["replaces", "jsonb", "field"],
        expectedLits: ["'a\\' -- note'"],
      },
      {
        id: "encryption-before-engine",
        sql: "CREATE TABLE t (id INT) ENCRYPTION='Y' ENGINE=InnoDB;\nALTER TABLE t ADD COLUMN a INT #- foo::bar\n;",
        forbidden: ["foo", "bar"],
      },
    ];
    for (const c of unquotedMysqlCases) {
      const toks = tokenize(c.sql);
      expect(toks.some((t) => t.unterminated), c.id).toBe(false);
      for (const word of c.forbidden) {
        expect(toks.some((t) => t.value.toLowerCase() === word), `${c.id}:${word}`).toBe(false);
      }
      if (c.expectedLits) {
        expect(toks.filter((t) => t.type === "LITERAL" && t.value.startsWith("'")).map((t) => t.value), c.id).toEqual(
          c.expectedLits,
        );
      }
    }

    // PG # operator preservation across ALTER SET DEFAULT, CREATE DEFAULT, USING, B'...', AS WITH, JSONB #>/#-, and mixed CHECK
    const pgHashOpCases: Array<{ id: string; sql: string; expectedTailLit: string }> = [
      {
        id: "pg-alter-set-default-paren",
        sql: 'CREATE TABLE "docs" ("id" BIGSERIAL PRIMARY KEY, "x" INT);\nALTER TABLE docs ALTER COLUMN x SET DEFAULT (5 + 1) # 3;',
        expectedTailLit: "3",
      },
      {
        id: "pg-alter-set-default-multiline",
        sql: "ALTER TABLE docs\n  ALTER COLUMN x SET DEFAULT 5\n  # 3;",
        expectedTailLit: "3",
      },
      {
        id: "pg-create-default-paren",
        sql: "CREATE TABLE t (id INT, x INT DEFAULT (5 + 1) # 3);",
        expectedTailLit: "3",
      },
      {
        id: "pg-create-default-multiline",
        sql: "CREATE TABLE t (id INT, x INT DEFAULT 5\n  # 3);",
        expectedTailLit: "3",
      },
      {
        id: "pg-alter-using-expr",
        sql: "ALTER TABLE docs ALTER COLUMN x TYPE INT USING (x + 1) # 3;",
        expectedTailLit: "3",
      },
      {
        id: "pg-default-bit-xor",
        sql: "CREATE TABLE t (id INT, b BIT(3) DEFAULT B'101' # B'011');",
        expectedTailLit: "'011'",
      },
      {
        id: "pg-ctas-as-with",
        sql: "CREATE TABLE t AS WITH cte AS (SELECT a # 1) SELECT * FROM cte;",
        expectedTailLit: "1",
      },
      {
        id: "pg-default-jsonb-hash-gt",
        sql: "CREATE TABLE t (id INT, d TEXT DEFAULT '{\"a\":1}' #> '{a}');",
        expectedTailLit: "'{a}'",
      },
      {
        id: "pg-default-jsonb-hash-minus",
        sql: "CREATE TABLE t (id INT, d TEXT DEFAULT '{\"a\":1}' #- '{a}');",
        expectedTailLit: "'{a}'",
      },
      {
        id: "mixed-engine-then-pg-check-hash",
        sql: "CREATE TABLE m (id INT) ENGINE=InnoDB;\nCREATE TABLE u (id INT, x INT CHECK ((id # 1) > 0), y JSONB);",
        expectedTailLit: "0",
      },
    ];
    for (const c of pgHashOpCases) {
      const toks = tokenize(c.sql);
      expect(toks.some((t) => t.unterminated), c.id).toBe(false);
      const lits = toks.filter((t) => t.type === "LITERAL").map((t) => t.value);
      expect(lits[lits.length - 1], c.id).toBe(c.expectedTailLit);
      if (c.id === "mixed-engine-then-pg-check-hash") {
        expect(toks.some((t) => t.type === "IDENTIFIER" && t.value === "y")).toBe(true);
      }
    }
  });

  it("Option B Round 3 R2-B & R2-C: statement-scoped PG authority, 8 PG constructs, and zero false MySQL/PG dialect markers", () => {
    // R2-B: 8 pure PG + markerless PG constructs with trailing backslash literals
    const pgConstructCases: Array<{ id: string; sql: string; expectedFirstLit: string; mustContainWord?: string }> = [
      {
        id: "pg-uescape-marked",
        sql: "CREATE TABLE \"t\" (a TEXT DEFAULT U&'C:\\' UESCAPE '!', b INT); -- users'",
        expectedFirstLit: "'C:\\'",
        mustContainWord: "UESCAPE",
      },
      {
        id: "pg-uescape-markerless",
        sql: "CREATE TABLE t (a TEXT DEFAULT U&'C:\\' UESCAPE '!', b INT); -- users'",
        expectedFirstLit: "'C:\\'",
        mustContainWord: "UESCAPE",
      },
      {
        id: "pg-notnull-marked",
        sql: "CREATE TABLE \"t\" (a TEXT DEFAULT 'C:\\' NOTNULL, b TEXT DEFAULT 'ok'); -- users'",
        expectedFirstLit: "'C:\\'",
        mustContainWord: "NOTNULL",
      },
      {
        id: "pg-notnull-markerless",
        sql: "CREATE TABLE t (a TEXT DEFAULT 'C:\\' NOTNULL, b TEXT DEFAULT 'ok');",
        expectedFirstLit: "'C:\\'",
        mustContainWord: "NOTNULL",
      },
      {
        id: "pg-isnull-marked",
        sql: "CREATE TABLE \"t\" (a TEXT CHECK (a = 'C:\\' ISNULL), b TEXT DEFAULT 'ok'); -- users'",
        expectedFirstLit: "'C:\\'",
        mustContainWord: "ISNULL",
      },
      {
        id: "pg-isnull-markerless",
        sql: "CREATE TABLE t (a TEXT CHECK (a = 'C:\\' ISNULL), b TEXT DEFAULT 'ok');",
        expectedFirstLit: "'C:\\'",
        mustContainWord: "ISNULL",
      },
      {
        id: "pg-typed-literals-marked",
        sql: "CREATE TABLE \"t\" (a TEXT DEFAULT 'C:\\', j JSONB DEFAULT jsonb'{}', u UUID DEFAULT uuid'123e4567-e89b-12d3-a456-426614174000', ip INET DEFAULT inet'127.0.0.1'); -- users'",
        expectedFirstLit: "'C:\\'",
      },
      {
        id: "pg-typed-literals-markerless",
        sql: "CREATE TABLE t (a TEXT DEFAULT 'C:\\', j TEXT DEFAULT jsonb'{}', u TEXT DEFAULT uuid'123e4567-e89b-12d3-a456-426614174000', ip TEXT DEFAULT inet'127.0.0.1');",
        expectedFirstLit: "'C:\\'",
      },
      {
        id: "pg-intersect-marked",
        sql: "SELECT 'C:\\'::text INTERSECT SELECT 'ok'; -- users'",
        expectedFirstLit: "'C:\\'",
        mustContainWord: "INTERSECT",
      },
      {
        id: "pg-intersect-markerless",
        sql: "CREATE TABLE t (a TEXT CHECK (a IN (SELECT 'C:\\' INTERSECT SELECT 'ok')));",
        expectedFirstLit: "'C:\\'",
        mustContainWord: "INTERSECT",
      },
      {
        id: "pg-except-marked",
        sql: "SELECT 'C:\\'::text EXCEPT SELECT 'ok'; -- users'",
        expectedFirstLit: "'C:\\'",
        mustContainWord: "EXCEPT",
      },
      {
        id: "pg-except-markerless",
        sql: "CREATE TABLE t (a TEXT CHECK (a IN (SELECT 'C:\\' EXCEPT SELECT 'ok')));",
        expectedFirstLit: "'C:\\'",
        mustContainWord: "EXCEPT",
      },
    ];
    for (const c of pgConstructCases) {
      const toks = tokenize(c.sql);
      expect(toks.some((t) => t.unterminated), c.id).toBe(false);
      const strLits = toks.filter((t) => t.type === "LITERAL" && t.value.startsWith("'")).map((t) => t.value);
      expect(strLits[0], c.id).toBe(c.expectedFirstLit);
      if (c.mustContainWord) {
        expect(toks.some((t) => t.value.toUpperCase() === c.mustContainWord), c.id).toBe(true);
      }
    }

    // Mixed file: statement-scoped PG authority must NOT hijack a subsequent neutral MySQL statement
    const mixedPgThenNeutralMy = tokenize(
      "CREATE TABLE \"pg_docs\" (\"id\" BIGSERIAL PRIMARY KEY, \"root\" TEXT DEFAULT 'C:\\');\nCREATE TABLE notes (id INT, note VARCHAR(100) DEFAULT 'users\\' note');",
    );
    expect(mixedPgThenNeutralMy.some((t) => t.unterminated)).toBe(false);
    expect(
      mixedPgThenNeutralMy.filter((t) => t.type === "LITERAL" && t.value.startsWith("'")).map((t) => t.value),
    ).toEqual(["'C:\\'", "'users\\' note'"]);

    // R2-C MySQL: zero false PG markers (markers appear BEFORE the backslash literal so prescanStatements scans them cleanly)
    const mysqlNoFalsePgCases: Array<{ id: string; sql: string; expectedLit: string }> = [
      {
        id: "unique-key-cidr",
        sql: "CREATE TABLE hosts (\n  id INT,\n  ip VARCHAR(45),\n  UNIQUE KEY cidr (ip),\n  note VARCHAR(100) DEFAULT 'users\\' note'\n);",
        expectedLit: "'users\\' note'",
      },
      {
        id: "unique-cidr",
        sql: "CREATE TABLE hosts (\n  id INT,\n  ip VARCHAR(45),\n  UNIQUE cidr (ip),\n  note VARCHAR(100) DEFAULT 'users\\' note'\n);",
        expectedLit: "'users\\' note'",
      },
      {
        id: "key-inet",
        sql: "CREATE TABLE hosts (\n  id INT,\n  ip VARCHAR(45),\n  KEY inet (ip),\n  note VARCHAR(100) DEFAULT 'users\\' note'\n);",
        expectedLit: "'users\\' note'",
      },
      {
        id: "fulltext-spatial-inet",
        sql: "CREATE TABLE hosts (\n  id INT,\n  ip VARCHAR(45),\n  FULLTEXT inet (ip),\n  SPATIAL cidr (ip),\n  note VARCHAR(100) DEFAULT 'users\\' note'\n);",
        expectedLit: "'users\\' note'",
      },
      {
        id: "change-old-ip-inet",
        sql: "ALTER TABLE hosts CHANGE old_ip inet VARCHAR(45) DEFAULT 'a\\' -- note';",
        expectedLit: "'a\\' -- note'",
      },
      {
        id: "change-column-old-ip-jsonb",
        sql: "ALTER TABLE hosts CHANGE COLUMN old_ip jsonb TEXT DEFAULT 'a\\' -- note';",
        expectedLit: "'a\\' -- note'",
      },
      {
        id: "change-quoted-old-ip-inet",
        sql: "ALTER TABLE `network` CHANGE `old_ip` inet VARCHAR(45) DEFAULT 'a\\' -- note';",
        expectedLit: "'a\\' -- note'",
      },
      {
        id: "change-col-named-change",
        sql: "ALTER TABLE hosts CHANGE old_col change VARCHAR(45) DEFAULT 'a\\' -- note';",
        expectedLit: "'a\\' -- note'",
      },
      {
        id: "after-inet-same-stmt",
        sql: "ALTER TABLE hosts ADD COLUMN x INT AFTER inet, ADD COLUMN note VARCHAR(100) DEFAULT 'users\\' note';",
        expectedLit: "'users\\' note'",
      },
      {
        id: "after-inet-post-engine",
        sql: "CREATE TABLE hosts (id INT) ENGINE=InnoDB;\nALTER TABLE hosts ADD COLUMN x INT AFTER inet;\nALTER TABLE hosts ADD COLUMN note VARCHAR(100) DEFAULT 'a\\' -- note' AFTER inet;",
        expectedLit: "'a\\' -- note'",
      },
      {
        id: "lock-tables-inet",
        sql: "LOCK TABLES inet WRITE;\nCREATE TABLE hosts (id INT, note VARCHAR(100) DEFAULT 'users\\' note');",
        expectedLit: "'users\\' note'",
      },
      {
        id: "select-alias-inet",
        sql: "SELECT ip inet FROM hosts;\nCREATE TABLE hosts (id INT, note VARCHAR(100) DEFAULT 'users\\' note');",
        expectedLit: "'users\\' note'",
      },
      {
        id: "check-like-between-inet",
        sql: "CREATE TABLE hosts (\n  id INT,\n  ip VARCHAR(45),\n  CHECK (ip LIKE inet),\n  CHECK (ip BETWEEN 'a' AND inet),\n  note VARCHAR(100) DEFAULT 'users\\' note'\n);",
        expectedLit: "'users\\' note'",
      },
    ];
    for (const c of mysqlNoFalsePgCases) {
      const toks = tokenize(c.sql);
      expect(toks.some((t) => t.unterminated), c.id).toBe(false);
      expect(
        toks.filter((t) => t.type === "LITERAL" && t.value === c.expectedLit),
        c.id,
      ).toHaveLength(1);
    }

    // R2-C PG: pg_dump R2-3A/3B (17 cases) + PG 17 SET EXPRESSION + INHERIT datetime + CHECK (id < auto_increment) + SET DEFAULT engine/charset
    const pgNoFalseMysqlPrefixes = [
      "ALTER TABLE t ALTER COLUMN character SET COMPRESSION lz4;",
      "ALTER TABLE t ALTER COLUMN character SET COMPRESSION pglz;",
      "ALTER TABLE t ALTER COLUMN character SET GENERATED ALWAYS;",
      "ALTER TABLE t ALTER COLUMN character SET GENERATED BY DEFAULT;",
      "ALTER TABLE character SET ACCESS METHOD heap;",
      "ALTER TABLE ONLY character SET WITHOUT OIDS;",
      "ALTER TABLE character SET WITH OIDS;",
      "ALTER TABLE character SET WITHOUT CLUSTER;",
      "ALTER TABLE actors ALTER COLUMN character SET EXPRESSION AS (lower(name));",
      "CREATE TABLE p PARTITION OF datetime FOR VALUES FROM (1) TO (10);",
      "CREATE TABLE c (LIKE datetime);",
      "CREATE TABLE t (a TEXT CHECK (a LIKE datetime));",
      "CREATE TABLE t (a TEXT CHECK (a ILIKE longtext));",
      "CREATE TABLE t (a INT CHECK (a BETWEEN 1 AND mediumint));",
      "CREATE POLICY p ON t FOR SELECT USING (true);",
      "CREATE TRIGGER datetime AFTER INSERT ON t FOR EACH ROW EXECUTE FUNCTION f();",
      "CREATE RULE datetime AS ON INSERT TO t DO NOTHING;",
      "CREATE TABLE p2 PARTITION OF longtext DEFAULT;",
      "ALTER TABLE child INHERIT datetime;",
      "ALTER TABLE child NO INHERIT datetime;",
      "CREATE TABLE t (id INT, auto_increment INT, CHECK (id < auto_increment));",
      "ALTER TABLE t ALTER COLUMN flag SET DEFAULT engine = 'v8';",
      "ALTER TABLE t ALTER COLUMN flag SET DEFAULT charset = 'utf8';",
    ];
    for (const prefix of pgNoFalseMysqlPrefixes) {
      const sql = `${prefix}\nCREATE TABLE u (id INT, root TEXT DEFAULT 'C:\\' -- users'\n, x INT CHECK ((id # 1) = 0), y TEXT);`;
      const toks = tokenize(sql);
      expect(toks.some((t) => t.unterminated), prefix).toBe(false);
      expect(toks.filter((t) => t.type === "LITERAL" && t.value === "'C:\\'"), prefix).toHaveLength(1);
      expect(toks.some((t) => t.type === "IDENTIFIER" && t.value === "y"), prefix).toBe(true);
    }
  });

  it("Option B Round 3 R2-D: applySqlModeExpr bottom-up frame stack for nested CONCAT/REPLACE/CONCAT_WS/TRIM, constant folding, and DoS cap (<500ms)", () => {
    // WB-F1: CONCAT(REPLACE(@@sql_mode, 'NO_BACKSLASH_ESCAPES', ''), ',STRICT_TRANS_TABLES') clears noBackslashEscapes
    const wbF1 = tokenize([
      "SET sql_mode = 'NO_BACKSLASH_ESCAPES';",
      "SET sql_mode = CONCAT(REPLACE(@@sql_mode, 'NO_BACKSLASH_ESCAPES', ''), ',STRICT_TRANS_TABLES');",
      "CREATE TABLE `t` (`id` INT, `bio` VARCHAR(50) DEFAULT 'it\\'s', `x` INT) ENGINE=InnoDB;",
    ].join("\n"));
    expect(wbF1.some((t) => t.unterminated)).toBe(false);
    expect(wbF1.filter((t) => t.type === "LITERAL" && t.value === "'it\\'s'")).toHaveLength(1);
    expect(wbF1.some((t) => t.type === "IDENTIFIER" && t.value === "x")).toBe(true);

    // REPLACE(CONCAT(@@sql_mode, ',NO_BACKSLASH_ESCAPES'), 'ANSI_QUOTES', '') -> noBs=true, ansi=false
    const repConcat = tokenize([
      "SET sql_mode = 'ANSI_QUOTES';",
      "SET sql_mode = REPLACE(CONCAT(@@sql_mode, ',NO_BACKSLASH_ESCAPES'), 'ANSI_QUOTES', '');",
      "CREATE TABLE `t` (`id` INT, `p` VARCHAR(50) DEFAULT 'C:\\', `x` INT) ENGINE=InnoDB;",
    ].join("\n"));
    expect(repConcat.some((t) => t.unterminated)).toBe(false);
    expect(repConcat.filter((t) => t.type === "LITERAL" && t.value === "'C:\\'")).toHaveLength(1);

    // CONCAT(REPLACE(@@sql_mode, 'ANSI_QUOTES', ''), ',NO_BACKSLASH_ESCAPES') -> noBs=true, ansi=false
    const concatRepAdd = tokenize([
      "SET sql_mode = 'ANSI_QUOTES';",
      "SET sql_mode = CONCAT(REPLACE(@@sql_mode, 'ANSI_QUOTES', ''), ',NO_BACKSLASH_ESCAPES');",
      "CREATE TABLE `t` (`id` INT, `p` VARCHAR(50) DEFAULT 'C:\\', `x` INT) ENGINE=InnoDB;",
    ].join("\n"));
    expect(concatRepAdd.some((t) => t.unterminated)).toBe(false);
    expect(concatRepAdd.filter((t) => t.type === "LITERAL" && t.value === "'C:\\'")).toHaveLength(1);

    // CONCAT_WS, grouping parens, TRIM(BOTH ',' FROM REPLACE(CONCAT(...))), and constant-folded REPLACE('', 'x', 'NO_BACKSLASH_ESCAPES')
    const clearModesExprs = [
      "CONCAT_WS(',', REPLACE(@@sql_mode, 'NO_BACKSLASH_ESCAPES', ''), 'STRICT_TRANS_TABLES')",
      "CONCAT((REPLACE(@@sql_mode, 'NO_BACKSLASH_ESCAPES', '')), ',STRICT_TRANS_TABLES')",
      "REPLACE(@@sql_mode, (('NO_BACKSLASH_ESCAPES')), (''))",
      "TRIM(BOTH ',' FROM REPLACE(CONCAT(',', @@sql_mode, ','), ',NO_BACKSLASH_ESCAPES,', ','))",
      "CONCAT(REPLACE(@@sql_mode, 'NO_BACKSLASH_ESCAPES', ''), REPLACE('', 'x', 'NO_BACKSLASH_ESCAPES'))",
    ];
    for (const expr of clearModesExprs) {
      const toks = tokenize([
        "SET sql_mode = 'NO_BACKSLASH_ESCAPES';",
        `SET sql_mode = ${expr};`,
        "CREATE TABLE `t` (`id` INT, `bio` VARCHAR(50) DEFAULT 'it\\'s', `x` INT) ENGINE=InnoDB;",
      ].join("\n"));
      expect(toks.some((t) => t.unterminated), expr).toBe(false);
      expect(toks.filter((t) => t.type === "LITERAL" && t.value === "'it\\'s'"), expr).toHaveLength(1);
      expect(toks.some((t) => t.type === "IDENTIFIER" && t.value === "x"), expr).toBe(true);
    }

    // Positive constant-folding control: REPLACE('x', 'x', 'NO_BACKSLASH_ESCAPES') re-enables noBackslashEscapes
    const constFoldSet = tokenize([
      "SET sql_mode = 'NO_BACKSLASH_ESCAPES';",
      "SET sql_mode = CONCAT(REPLACE(@@sql_mode, 'NO_BACKSLASH_ESCAPES', ''), REPLACE('x', 'x', 'NO_BACKSLASH_ESCAPES'));",
      "CREATE TABLE `t` (`id` INT, `p` VARCHAR(50) DEFAULT 'C:\\', `x` INT) ENGINE=InnoDB;",
    ].join("\n"));
    expect(constFoldSet.some((t) => t.unterminated)).toBe(false);
    expect(constFoldSet.filter((t) => t.type === "LITERAL" && t.value === "'C:\\'")).toHaveLength(1);

    // Malformed EOF & exponential REPLACE nesting cap (<500ms, zero hang / zero OOM)
    const malformed = tokenize("SET sql_mode = CONCAT(REPLACE(");
    expect(malformed.length).toBeGreaterThan(0);

    let bomb = "'a'";
    for (let d = 0; d < 8; d++) bomb = `REPLACE(${bomb}, 'a', 'aaaaaaaaaa')`;
    const bombSql = `SET sql_mode = ${bomb};\nCREATE TABLE t (id INT);`;
    const t0 = performance.now();
    const bombToks = tokenize(bombSql);
    expect(performance.now() - t0).toBeLessThan(500);
    expect(bombToks.some((t) => t.type === "KEYWORD" && t.value.toUpperCase() === "CREATE")).toBe(true);
  });

  it("Option B Round 4 R3-A: 2-pass confirmed-dialect # pre-scan handles unquoted MySQL DEFAULT/#-/#=>, PG bit/box/CASE/PARTITION OF/# ops, mixed docs, L425 fallback, and 400KB # flood (<500ms)", () => {
    // Unquoted MySQL DEFAULT 0/-1/0.5/NOW()/(0) # ... and NOT NULL #- / #=> before ENGINE=InnoDB
    const unquotedMysqlCases = [
      "CREATE TABLE t (\n  id INT DEFAULT 0 # note (see ticket 123\n) ENGINE=InnoDB;\nCREATE TABLE u (id INT);",
      "CREATE TABLE t (\n  id INT DEFAULT -1 # foo::bar, evil_col INT\n) ENGINE=InnoDB;\nCREATE TABLE u (id INT);",
      "CREATE TABLE t (\n  id DECIMAL(4,1) DEFAULT 0.5 # jsonb user's flag\n) ENGINE=InnoDB;\nCREATE TABLE u (id INT);",
      "CREATE TABLE t (\n  ts TIMESTAMP DEFAULT NOW() # (broken\n) ENGINE=InnoDB;\nCREATE TABLE u (id INT);",
      "CREATE TABLE t (\n  id INT DEFAULT (0) # foo::bar, evil_col INT\n) ENGINE=InnoDB;\nCREATE TABLE u (id INT);",
      "CREATE TABLE orders (\n  id INT PRIMARY KEY,\n  code VARCHAR(32) NOT NULL #- dash (broken\n) ENGINE=InnoDB;\nCREATE TABLE u (id INT);",
      "CREATE TABLE orders (\n  id INT PRIMARY KEY,\n  code VARCHAR(32) NOT NULL #=> arrow jsonb, evil_col INT\n) ENGINE=InnoDB;\nCREATE TABLE u (id INT);",
    ];
    for (const sql of unquotedMysqlCases) {
      const toks = tokenize(sql);
      expect(toks.some((t) => t.unterminated), sql).toBe(false);
      expect(toks.some((t) => t.type === "IDENTIFIER" && t.value === "evil_col"), sql).toBe(false);
      expect(toks.some((t) => t.type === "IDENTIFIER" && t.value === "u"), sql).toBe(true);
    }

    // PG SET standard_conforming_strings + bit/box/hex/string XOR # operators
    const pgHashOpCases = [
      "SET standard_conforming_strings = on;\nCREATE TABLE public.bits (id INT, b BIT(4) DEFAULT '1010' # B'0101', note TEXT);",
      "SET standard_conforming_strings = on;\nCREATE TABLE public.bits (id INT, b BIT(8) DEFAULT X'0F' # X'F0', note TEXT);",
      "SET standard_conforming_strings = on;\nCREATE TABLE public.bits (id INT, b BIT(4) DEFAULT bit '1010' # bit '0101', note TEXT);",
      "SET standard_conforming_strings = on;\nCREATE TABLE public.geo (id INT, g BOX DEFAULT box '((0,0),(1,1))' # box '((0,0),(2,2))', note TEXT);",
      "SET standard_conforming_strings = on;\nCREATE TABLE public.geo (id INT, g BOX DEFAULT '((0,0),(1,1))' # '((0,0),(2,2))', note TEXT);",
      "CREATE TABLE t (id INT, flags INT DEFAULT CASE WHEN TRUE THEN 5 # 3 ELSE 0 END, note TEXT);",
      "CREATE TABLE t (id INT, flags INT DEFAULT CASE WHEN FALSE THEN 5 # 3 ELSE 0 END, note TEXT);",
      "CREATE TABLE t (id INT, flags INT DEFAULT CASE WHEN NULL IS NOT NULL THEN 5 # 3 ELSE 0 END, note TEXT);",
      "CREATE TABLE t (id INT, flags INT DEFAULT CASE WHEN CURRENT_TIMESTAMP IS NOT NULL THEN 5 # 3 ELSE 0 END, note TEXT);",
      'CREATE TABLE t (id INT, flags INT DEFAULT CASE WHEN \'a\' COLLATE "C" = \'a\' THEN 5 # 3 ELSE 0 END, note TEXT);',
      "ALTER TABLE t ALTER COLUMN flags TYPE INT USING CASE WHEN flags IS NOT NULL THEN flags # 3 ELSE 0 END;\nCREATE TABLE files (id INT, note TEXT DEFAULT 'C:\\' -- users'\n, tail INT);",
      "CREATE TABLE child PARTITION OF parent FOR VALUES IN (5 # 3, 7);\nCREATE TABLE next_t (id INT, note TEXT);",
      "CREATE TABLE child PARTITION OF parent FOR VALUES FROM (5 # 3) TO (10);\nCREATE TABLE next_t (id INT, note TEXT);",
    ];
    for (const sql of pgHashOpCases) {
      const toks = tokenize(sql);
      expect(toks.some((t) => t.unterminated), sql).toBe(false);
      expect(toks.some((t) => t.type === "IDENTIFIER" && t.value === "note"), sql).toBe(true);
      if (sql.includes("'C:\\'")) {
        expect(toks.filter((t) => t.type === "LITERAL" && t.value === "'C:\\'"), sql).toHaveLength(1);
        expect(toks.some((t) => t.type === "IDENTIFIER" && t.value === "tail"), sql).toBe(true);
      }
      if (sql.includes("next_t")) {
        expect(toks.some((t) => t.type === "IDENTIFIER" && t.value === "next_t"), sql).toBe(true);
      }
    }

    // L425/L634 fallback & Pass-1 tentative # comma-swallow catch: PG #/~ before datetime & next-line datetime/auto_increment columns must NOT trigger MySQL
    const l425Cases = [
      "CREATE TABLE t (id INT, a INT, datetime INT, x INT DEFAULT a # datetime);",
      "ALTER TABLE t ALTER COLUMN x TYPE INT USING x # datetime;",
      "CREATE TABLE t (id INT, s TEXT, datetime TEXT, ok BOOLEAN DEFAULT s ~ datetime);",
      "CREATE TABLE t (id INT, b BIT(4) DEFAULT '1010' # B'0101',\n  datetime my_domain,\n  auto_increment my_domain,\n  note TEXT);",
    ];
    for (const prefix of l425Cases) {
      const sql = `${prefix}\nCREATE TABLE files (id INT, root TEXT DEFAULT 'C:\\' -- users'\n, tail INT);`;
      const toks = tokenize(sql);
      expect(toks.some((t) => t.unterminated), prefix).toBe(false);
      expect(toks.filter((t) => t.type === "LITERAL" && t.value === "'C:\\'"), prefix).toHaveLength(1);
      expect(toks.some((t) => t.type === "IDENTIFIER" && t.value === "tail"), prefix).toBe(true);
    }

    // Mixed ENGINE + PG ALTER # 3; and mixed PG bits # + MySQL INSERT INTO `logs`
    const mixedAlter = tokenize([
      "CREATE TABLE m (id INT) ENGINE=InnoDB;",
      "ALTER TABLE docs ALTER COLUMN x SET DEFAULT (5 + 1) # 3;",
      "ALTER TABLE docs2 ADD COLUMN tail TEXT;",
    ].join("\n"));
    expect(mixedAlter.some((t) => t.type === "LITERAL" && t.value === "3")).toBe(true);
    expect(mixedAlter.some((t) => t.type === "IDENTIFIER" && t.value === "tail")).toBe(true);

    const mixedBitsLogs = tokenize([
      "CREATE TABLE bits (id INT, b BIT(4) DEFAULT X'F' # X'3', tail TEXT);",
      "INSERT INTO `logs` VALUES (1);",
    ].join("\n"));
    expect(mixedBitsLogs.some((t) => t.type === "LITERAL" && t.value === "'3'")).toBe(true);
    expect(mixedBitsLogs.some((t) => t.type === "IDENTIFIER" && t.value === "tail")).toBe(true);

    const mixedBoth = tokenize([
      "CREATE TABLE orders (id INT DEFAULT 0 # (broken\n) ENGINE=InnoDB;",
      "CREATE TABLE docs (id INT, x INT CHECK ((id # 1) > 0), y JSONB);",
    ].join("\n"));
    expect(mixedBoth.some((t) => t.unterminated)).toBe(false);
    expect(mixedBoth.some((t) => t.type === "IDENTIFIER" && t.value === "broken")).toBe(false);
    expect(mixedBoth.some((t) => t.type === "IDENTIFIER" && t.value === "y")).toBe(true);

    // 400KB repeated # DoS flood (forces Pass 1 + Pass 2 on neutral flood) stays strictly O(N) (<500ms)
    const hashFloodNeutral = `${"SELECT 1 # "}${"a".repeat(28)}\n`.repeat(10_000);
    const t0 = performance.now();
    const floodToks = tokenize(hashFloodNeutral);
    expect(performance.now() - t0).toBeLessThan(500);
    expect(floodToks.length).toBe(30_000);
  });

  it("Option B Round 4 R3-B: PRIMARY KEY / UNIQUE [KEY] AUTO_INCREMENT, ENCRYPTION='Y' options, and PG negative controls", () => {
    const mysqlAutoIncCases = [
      "CREATE TABLE t (id INT PRIMARY KEY AUTO_INCREMENT #- primary key\n, bio VARCHAR(50) DEFAULT 'a\\' -- b', tail INT);",
      "CREATE TABLE t (id BIGINT PRIMARY KEY AUTO_INCREMENT, bio VARCHAR(50) DEFAULT 'a\\' -- b', tail INT);",
      "CREATE TABLE t (id INT UNIQUE AUTO_INCREMENT, bio VARCHAR(50) DEFAULT 'a\\' -- b', tail INT);",
      "CREATE TABLE t (id INT UNIQUE KEY AUTO_INCREMENT, bio VARCHAR(50) DEFAULT 'a\\' -- b', tail INT);",
      "ALTER TABLE t ADD COLUMN id INT PRIMARY KEY AUTO_INCREMENT, ADD COLUMN bio VARCHAR(50) DEFAULT 'a\\' -- b', ADD COLUMN tail INT;",
      "CREATE TABLE t (id INT, bio VARCHAR(50) DEFAULT 'a\\' -- b', tail INT) ENCRYPTION='Y' AUTO_INCREMENT=100;",
      "CREATE TABLE t (id INT, bio VARCHAR(50) DEFAULT 'a\\' -- b', tail INT) ENCRYPTION='Y' ENGINE=InnoDB;",
      "CREATE TABLE t (id INT, bio VARCHAR(50) DEFAULT 'a\\' -- b', tail INT) ENCRYPTION='Y' CHARSET=utf8mb4;",
    ];
    for (const sql of mysqlAutoIncCases) {
      const toks = tokenize(sql);
      expect(toks.some((t) => t.unterminated), sql).toBe(false);
      expect(toks.filter((t) => t.type === "LITERAL" && t.value === "'a\\' -- b'"), sql).toHaveLength(1);
      expect(toks.some((t) => t.type === "IDENTIFIER" && t.value === "tail"), sql).toBe(true);
    }

    const pgNegAutoIncCases = [
      "CREATE TABLE t (id INT, UNIQUE auto_increment (id));",
      "CREATE TABLE t (id INT, KEY auto_increment (id));",
      "CREATE TABLE t (id INT, UNIQUE KEY auto_increment (id));",
      "ALTER TABLE t ADD CHECK (a AT TIME ZONE auto_increment IS NOT NULL);",
      "ALTER TABLE t ALTER COLUMN a TYPE auto_increment;",
    ];
    for (const prefix of pgNegAutoIncCases) {
      const sql = `${prefix}\nCREATE TABLE files (id INT, root TEXT DEFAULT 'C:\\' -- users'\n, tail INT);`;
      const toks = tokenize(sql);
      expect(toks.some((t) => t.unterminated), prefix).toBe(false);
      expect(toks.filter((t) => t.type === "LITERAL" && t.value === "'C:\\'"), prefix).toHaveLength(1);
      expect(toks.some((t) => t.type === "IDENTIFIER" && t.value === "tail"), prefix).toBe(true);
    }
  });

  it("Option B Round 4 R3-C: isDdlColScope on ALTER TABLE expressions, bounded SET(\"...\") guard, and MySQL CHECK/UNSIGNED/SET parity", () => {
    const pgFalseMysqlCases = [
      "ALTER TABLE t ADD CHECK (a AT TIME ZONE datetime IS NOT NULL);",
      "ALTER TABLE t ALTER COLUMN a TYPE INT USING POSITION('x' IN longtext);",
      "ALTER TABLE t ALTER COLUMN a TYPE TEXT USING overlay(a PLACING longtext FROM 1);",
      "ALTER TABLE t ALTER COLUMN ts TYPE TIMESTAMP USING ts AT TIME ZONE datetime;",
      "ALTER TABLE t ADD CHECK ((x) unsigned);",
      "SELECT precision unsigned FROM t;",
      'ALTER TABLE t SET ("fillfactor" = 70);',
      'ALTER TABLE ONLY t SET ("fillfactor" = 70);',
      'ALTER TABLE public.t SET ("fillfactor" = 70);',
      'ALTER TABLE t ALTER COLUMN body SET ("n_distinct" = -0.5);',
      'ALTER TABLE t SET ("autovacuum_enabled");',
      'ALTER TABLE public.t SET ("autovacuum_enabled");',
      'ALTER TABLE t SET ("toast"."autovacuum_enabled" = false);',
    ];
    for (const prefix of pgFalseMysqlCases) {
      const sql = `${prefix}\nCREATE TABLE files (id INT, root TEXT DEFAULT 'C:\\' -- users'\n, tail INT);`;
      const toks = tokenize(sql);
      expect(toks.some((t) => t.unterminated), prefix).toBe(false);
      expect(toks.filter((t) => t.type === "LITERAL" && t.value === "'C:\\'"), prefix).toHaveLength(1);
      expect(toks.some((t) => t.type === "IDENTIFIER" && t.value === "tail"), prefix).toBe(true);
    }

    for (const op of ["REGEXP", "RLIKE", "DIV", "MOD", "XOR"]) {
      const sql = [
        "CREATE TABLE hosts (id INT, ip VARCHAR(45)) ENGINE=InnoDB;",
        `ALTER TABLE hosts ADD CONSTRAINT chk CHECK (ip ${op} inet), ADD COLUMN note VARCHAR(100) DEFAULT 'users\\' -- m9', ADD COLUMN tail INT;`,
      ].join("\n");
      const toks = tokenize(sql);
      expect(toks.some((t) => t.unterminated), op).toBe(false);
      expect(toks.filter((t) => t.type === "LITERAL" && t.value === "'users\\' -- m9'"), op).toHaveLength(1);
      expect(toks.some((t) => t.type === "IDENTIFIER" && t.value === "tail"), op).toBe(true);
    }

    const mysqlPositiveCases = [
      "ALTER TABLE t ADD COLUMN x INT(11) UNSIGNED, ADD COLUMN note VARCHAR(50) DEFAULT 'a\\' -- u', ADD COLUMN tail INT;",
      'ALTER TABLE t MODIFY COLUMN flags SET("a", "b"), ADD COLUMN note VARCHAR(50) DEFAULT \'a\\\' -- s\', ADD COLUMN tail INT;',
      "CREATE TABLE t (zone DATETIME, note VARCHAR(50) DEFAULT 'a\\' -- z', tail INT);",
    ];
    for (const sql of mysqlPositiveCases) {
      const toks = tokenize(sql);
      expect(toks.some((t) => t.unterminated), sql).toBe(false);
      expect(toks.some((t) => t.type === "LITERAL" && t.value.startsWith("'a\\' -- ")), sql).toBe(true);
      expect(toks.some((t) => t.type === "IDENTIFIER" && t.value === "tail"), sql).toBe(true);
    }
  });

  it("Option B Round 4 R3-D & Marker Audit: FROM \"...\", CHANGE /* cmt */ COLUMN, PG SET DEFAULT/USING comment/collate = ..., and CTAS GENERATED", () => {
    // R3-4A: MySQL TRIM/EXTRACT/SUBSTRING(... FROM "...") must not falsely mark PG
    const mysqlFromQuoteCases = [
      'CREATE TABLE t (id INT, CHECK (TRIM(BOTH \',\' FROM "a,b") = \'a,b\'), note VARCHAR(100) DEFAULT \'users\\\' -- t\', tail INT) ENGINE=InnoDB;',
      'CREATE TABLE t (id INT, CHECK (EXTRACT(YEAR FROM "2025-01-01") = 2025), note VARCHAR(100) DEFAULT \'users\\\' -- t\', tail INT) ENGINE=InnoDB;',
      'CREATE TABLE t (id INT, s VARCHAR(10), CHECK (SUBSTRING(s FROM "1" FOR 2) = \'ab\'), note VARCHAR(100) DEFAULT \'users\\\' -- t\', tail INT) ENGINE=InnoDB;',
      'CREATE TABLE m (id INT) ENGINE=InnoDB;\nSELECT TRIM(FROM "abc");\nSELECT EXTRACT(YEAR FROM "2025-01-01");\nSELECT SUBSTRING(s FROM "1" FOR 2);\nCREATE TABLE t (id INT, note VARCHAR(100) DEFAULT \'users\\\' -- t\', tail INT);',
    ];
    for (const sql of mysqlFromQuoteCases) {
      const toks = tokenize(sql);
      expect(toks.some((t) => t.unterminated), sql).toBe(false);
      expect(toks.filter((t) => t.type === "LITERAL" && t.value === "'users\\' -- t'"), sql).toHaveLength(1);
      expect(toks.some((t) => t.type === "IDENTIFIER" && t.value === "tail"), sql).toBe(true);
    }

    // PG SELECT * FROM "users" and subquery (SELECT * FROM "users" WHERE ...) still recognized as PG
    for (const pgSel of ['SELECT * FROM "users";', 'SELECT * FROM (SELECT * FROM "users" WHERE active = true) sub;']) {
      const sql = `${pgSel}\nCREATE TABLE files (id INT, root TEXT DEFAULT 'C:\\' -- users'\n, tail INT);`;
      const toks = tokenize(sql);
      expect(toks.some((t) => t.unterminated), pgSel).toBe(false);
      expect(toks.filter((t) => t.type === "LITERAL" && t.value === "'C:\\'"), pgSel).toHaveLength(1);
      expect(toks.some((t) => t.type === "IDENTIFIER" && t.value === "tail"), pgSel).toBe(true);
    }

    // R3-4B: CHANGE /* rename */ COLUMN and CHANGE -- rename\n COLUMN
    const changeCmtCases = [
      "ALTER TABLE hosts CHANGE /* rename */ COLUMN old_ip inet YEAR DEFAULT 'users\\' -- y';",
      "ALTER TABLE hosts CHANGE -- rename\n COLUMN old_ip inet YEAR DEFAULT 'users\\' -- y';",
    ];
    for (const sql of changeCmtCases) {
      const toks = tokenize(sql);
      expect(toks.some((t) => t.unterminated), sql).toBe(false);
      expect(toks.filter((t) => t.type === "LITERAL" && t.value === "'users\\' -- y'"), sql).toHaveLength(1);
    }

    // Marker Audit: PG SET DEFAULT / USING [t.]comment = 'ok' & collate = 'C' & AT TIME ZONE engine || 'x'
    const pgAuditCases = [
      "ALTER TABLE t ALTER COLUMN flag SET DEFAULT comment = 'C:\\' -- pg'\n;",
      "ALTER TABLE t ALTER COLUMN flag TYPE BOOLEAN USING comment = 'C:\\' -- pg'\n;",
      "ALTER TABLE t ALTER COLUMN flag TYPE BOOLEAN USING t.comment = 'C:\\' -- pg'\n;",
      "ALTER TABLE t ALTER COLUMN flag SET DEFAULT collate = 'C';",
      "ALTER TABLE t ALTER COLUMN flag TYPE BOOLEAN USING collate = 'C';",
      "ALTER TABLE t ALTER COLUMN flag TYPE BOOLEAN USING t.collate = 'C';",
      "ALTER TABLE t ALTER COLUMN a TYPE TEXT USING ts AT TIME ZONE engine || 'x';",
    ];
    for (const prefix of pgAuditCases) {
      const sql = `${prefix}\nCREATE TABLE files (id INT, root TEXT DEFAULT 'C:\\' -- users'\n, tail INT);`;
      const toks = tokenize(sql);
      expect(toks.some((t) => t.unterminated), prefix).toBe(false);
      const cPaths = toks.filter((t) => t.type === "LITERAL" && t.value === "'C:\\'");
      expect(cPaths.length, prefix).toBeGreaterThanOrEqual(prefix.includes("'C:\\'") ? 2 : 1);
      expect(toks.some((t) => t.type === "IDENTIFIER" && t.value === "tail"), prefix).toBe(true);
    }

    // Bonus: MySQL CTAS GENERATED ... AS SELECT id AS identity must not trigger PG GENERATED ... AS IDENTITY
    const ctasSql = "CREATE TABLE t (id INT, g INT GENERATED ALWAYS AS (id + 1) STORED) ENGINE=InnoDB AS SELECT id, id AS identity, 'a\\' -- ctas' AS note FROM src;";
    const ctasToks = tokenize(ctasSql);
    expect(ctasToks.some((t) => t.unterminated)).toBe(false);
    expect(ctasToks.filter((t) => t.type === "LITERAL" && t.value === "'a\\' -- ctas'")).toHaveLength(1);
  });

  it("Option B Round 5 R4-A & R4-B: trailing EOL ','/';' tentative # scanner, pure-MySQL neutral Pass-2 preservation, and mixed Case #23 Pass-3 fallback", () => {
    // R4-A: MySQL mid-comment prose commas must NOT corrupt prevWord/prevWasDelim for next-line markers
    const r4aMyCases = [
      "CREATE TABLE t (age INT # non-negative, 0..255\n  UNSIGNED NOT NULL, note VARCHAR(100) DEFAULT 'users\\' -- u', tail INT);",
      "CREATE TABLE t (code INT # padded, 5 digits\n  ZEROFILL NOT NULL, note VARCHAR(100) DEFAULT 'users\\' -- z', tail INT);",
      "CREATE TABLE t (id INT # primary, (id\n  AUTO_INCREMENT, note VARCHAR(100) DEFAULT 'users\\' -- a', tail INT);",
      "CREATE TABLE t (created_at # utc, (no tz\n  DATETIME, note VARCHAR(100) DEFAULT 'users\\' -- d', tail INT);",
      "CREATE TABLE t (status # active, (inactive\n  ENUM('a','b'), note VARCHAR(100) DEFAULT 'users\\' -- e', tail INT);",
      "CREATE TABLE t (name VARCHAR(64) COMMENT # display name, required\n  'user\\'s name', tail INT);",
      "CREATE TABLE t (id INT, note VARCHAR(100) DEFAULT 'users\\' -- cs', tail INT) DEFAULT # table encoding, (utf8\n  CHARSET utf8mb4;",
      "CREATE TABLE t (id INT, note VARCHAR(100) DEFAULT 'users\\' -- cset', tail INT) CHARACTER # table encoding, (utf8\n  SET utf8mb4;",
      "CREATE TABLE t (age INT # values: 1, '2'\n  UNSIGNED NOT NULL, note VARCHAR(100) DEFAULT 'users\\' -- q', tail INT);",
      "CREATE TABLE t (age INT #\n  UNSIGNED NOT NULL, note VARCHAR(100) DEFAULT 'users\\' -- empty', tail INT);",
    ];
    for (const sql of r4aMyCases) {
      const toks = tokenize(sql);
      expect(toks.some((t) => t.unterminated), sql).toBe(false);
      expect(toks.some((t) => t.type === "LITERAL" && (t.value.startsWith("'users\\' -- ") || t.value === "'user\\'s name'")), sql).toBe(true);
      expect(toks.some((t) => t.type === "IDENTIFIER" && t.value === "tail"), sql).toBe(true);
    }

    // R4-A: PG trailing comma before -- / /* ... */ / quote-shielded -- / CRLF keeps next-line datetime/auto_increment neutral
    const r4aPgCases = [
      "CREATE TABLE t (id INT, b1 BIT(4) DEFAULT '1010' # B'0101', -- bitmask\n  datetime my_domain,\n  auto_increment my_domain);",
      "CREATE TABLE t (id INT, b1 BIT(4) DEFAULT '1010' # B'0101', /* bitmask */\n  datetime my_domain,\n  auto_increment my_domain);",
      "CREATE TABLE t (id INT, b TEXT DEFAULT 'a' # 'b--c',\n  datetime my_domain);",
      "CREATE TABLE t (id INT, b1 BIT(4) DEFAULT '1010' # B'0101',\r\n  datetime my_domain);",
    ];
    for (const prefix of r4aPgCases) {
      const sql = `${prefix}\nCREATE TABLE files (id INT, root TEXT DEFAULT 'C:\\' -- users'\n, tail INT);`;
      const toks = tokenize(sql);
      expect(toks.some((t) => t.unterminated), prefix).toBe(false);
      expect(toks.filter((t) => t.type === "LITERAL" && t.value === "'C:\\'"), prefix).toHaveLength(1);
      expect(toks.some((t) => t.type === "IDENTIFIER" && t.value === "tail"), prefix).toBe(true);
    }

    // R4-A edge cases: EOF # / # foo -- / # foo /* without OOB or hangs
    for (const edge of ["SELECT 1 #", "SELECT 1 # foo --", "SELECT 1 # foo /*"]) {
      const toks = tokenize(edge);
      expect(toks.some((t) => t.type === "IDENTIFIER" && t.value === "SELECT"), edge).toBe(true);
      expect(toks.some((t) => t.type === "LITERAL" && t.value === "1"), edge).toBe(true);
    }

    // R4-B: WB-R4-B1/B2/B3, DEEP-B6, R4-3A/3B/3C, and pure-MySQL orders (# foo::bar (v2) + SELECT 1 # trailing;
    const r4bMyCases = [
      // WB-R4-B1
      "CREATE TABLE users (id INT PRIMARY KEY) ENGINE=InnoDB;\nCREATE TABLE orders (id INT, code VARCHAR(32) # order code (v2\n);\nCREATE TABLE notes (id INT, body TEXT # trailing note; no semi at EOF\n)",
      // WB-R4-B2
      "# MySQL schema export\nCREATE TABLE orders (id INT, code VARCHAR(32) # order code (v2\n);\nSELECT 1 # quick check; no trailing semi",
      // WB-R4-B3
      "# MySQL schema\nCREATE TABLE orders (id INT, code VARCHAR(32) # order code; note (broken\n)",
      // DEEP-B6
      "CREATE TABLE users (id INT PRIMARY KEY) ENGINE=InnoDB;\nCREATE TABLE orders (id INT, code VARCHAR(32) # order code, v2\n);\nCREATE INDEX idx_o ON orders (id) # index; perf",
      // R4-3A / 3B / 3C
      "CREATE TABLE t0 (id INT) ENGINE=InnoDB;\nCREATE TABLE t1 (id INT # foo::bar, evil_col (note\n);\nCREATE TABLE t2 (id INT # see docs; v2\n);",
      // Pure-MySQL Pass-2 self-poisoning trap: orders (# replaces legacy jsonb, foo::bar (v2) + EOF SELECT 1 # trailing;
      "CREATE TABLE users (id INT AUTO_INCREMENT PRIMARY KEY) ENGINE=InnoDB;\nCREATE TABLE orders (id INT PRIMARY KEY, code VARCHAR(32) NOT NULL # replaces legacy jsonb, foo::bar (v2\n);\nSELECT 1 # trailing;",
    ];
    for (const sql of r4bMyCases) {
      const toks = tokenize(sql);
      expect(toks.some((t) => t.unterminated), sql).toBe(false);
      expect(toks.some((t) => t.type === "IDENTIFIER" && (t.value === "broken" || t.value === "evil_col" || t.value === "v2")), sql).toBe(false);
      expect(toks.some((t) => t.type === "IDENTIFIER" && (t.value === "orders" || t.value === "t1")), sql).toBe(true);
    }

    // R4-B: Mixed Case #23 (Pass-3 fallback preserves BOTH p's # 3 and ALTER p's # 3)
    const case23 = tokenize([
      "CREATE TABLE p (id INT, x INT DEFAULT 5 # 3, y JSONB);",
      "CREATE TABLE m (id INT) ENGINE=InnoDB;",
      "ALTER TABLE p",
      "  ALTER COLUMN x SET DEFAULT 5 # 3",
      ";",
    ].join("\n"));
    expect(case23.filter((t) => t.type === "LITERAL" && t.value === "3")).toHaveLength(2);
    expect(case23.some((t) => t.type === "KEYWORD" && t.value === "JSONB")).toBe(true);

    // R4-B: mixedAlter with trailing -- / /* */ comment after ;
    for (const suffix of [" -- note", " /* note */"]) {
      const toks = tokenize([
        "CREATE TABLE m (id INT) ENGINE=InnoDB;",
        `ALTER TABLE docs ALTER COLUMN x SET DEFAULT (5 + 1) # 3;${suffix}`,
        "ALTER TABLE docs2 ADD COLUMN tail TEXT;",
      ].join("\n"));
      expect(toks.some((t) => t.type === "LITERAL" && t.value === "3"), suffix).toBe(true);
      expect(toks.some((t) => t.type === "IDENTIFIER" && t.value === "tail"), suffix).toBe(true);
    }
  });

  it("Option B Round 5 R4-C: prevents multi-line PG # self-confirmation (R4-1A/1B, SET DEFAULT, USING, prevWasLit, digit-in-'(') while keeping MySQL BTREE/CHARACTER SET DEFAULT/types intact", () => {
    const r4cPgCases = [
      // R4-1A (6 + extras)
      "CREATE TABLE t (id INT, a INT DEFAULT 5 # 3 +\n  datetime(), y TEXT);",
      "CREATE TABLE t (id INT, a INT DEFAULT 5 #\n  datetime(), y TEXT);",
      "CREATE TABLE t (id INT, a INT DEFAULT 5 #\n  longtext(), y TEXT);",
      "CREATE TABLE t (id INT, a INT DEFAULT 5 #\n  tinyint(), y TEXT);",
      "CREATE TABLE t (id INT, a INT DEFAULT 5 #\n  enum('a'), y TEXT);",
      "CREATE TABLE t (id INT, a INT DEFAULT 5 #\n  set('a'), y TEXT);",
      "CREATE TABLE t (id INT, a INT DEFAULT 5 # 3 +\n  auto_increment(), y TEXT);",
      "CREATE TABLE t (id INT, a INT DEFAULT (5) #\n  unsigned(), y TEXT);",
      "CREATE TABLE t (id INT, a TEXT DEFAULT '1010' #\n  enum('a'), y TEXT);",
      "CREATE TABLE t (id INT, a INT DEFAULT 5 #\n  datetime(6), y TEXT);",
      "CREATE TABLE t (id INT, a BOOLEAN DEFAULT TRUE #\n  datetime(), y TEXT);",
      // R4-1B (8 + extras)
      "ALTER TABLE t ALTER COLUMN b TYPE BOX USING b #\n  datetime;",
      "ALTER TABLE t ALTER COLUMN b TYPE BOX USING b #\n  longtext;",
      "ALTER TABLE t ALTER COLUMN b TYPE BOX USING b #\n  tinytext;",
      "ALTER TABLE t ALTER COLUMN b TYPE BOX USING b #\n  auto_increment;",
      "ALTER TABLE t ALTER COLUMN b TYPE BOOLEAN USING b #\n  engine = 1;",
      "ALTER TABLE t ALTER COLUMN b TYPE BOOLEAN USING b #\n  charset = 1;",
      "ALTER TABLE t ALTER COLUMN b TYPE BOOLEAN USING b #\n  collate = 1;",
      "ALTER TABLE t ALTER COLUMN a TYPE INT USING a # 3 +\n  datetime;",
      "ALTER TABLE t ALTER COLUMN b TYPE BOX USING b #\n  change + 1;",
      "ALTER TABLE t ALTER COLUMN b TYPE BOX USING (b) #\n  unsigned;",
      // PG SET DEFAULT multi-line #
      "ALTER TABLE t ALTER COLUMN a SET DEFAULT 5 #\n  engine = 1;",
      "ALTER TABLE t ALTER COLUMN a SET DEFAULT 5 #\n  charset = 1;",
      "ALTER TABLE t ALTER COLUMN a SET DEFAULT 5 #\n  datetime();",
      "ALTER TABLE t ALTER COLUMN a SET DEFAULT 5 #\n  auto_increment;",
    ];
    for (const prefix of r4cPgCases) {
      const sql = `${prefix}\nCREATE TABLE files (id INT, root TEXT DEFAULT 'C:\\' -- users'\n, tail INT);`;
      const toks = tokenize(sql);
      expect(toks.some((t) => t.unterminated), prefix).toBe(false);
      expect(toks.filter((t) => t.type === "LITERAL" && t.value === "'C:\\'"), prefix).toHaveLength(1);
      expect(toks.some((t) => t.type === "IDENTIFIER" && t.value === "tail"), prefix).toBe(true);
    }

    // MySQL positive controls: USING BTREE/HASH/RTREE, CHARACTER SET DEFAULT, SET DEFAULT + comma, numeric table options, DATETIME(6)/TINYINT(1)/LONGTEXT BINARY
    const r4cMyCases = [
      "ALTER TABLE t ADD INDEX idx (a) USING BTREE COMMENT 'user\\'s -- idx';",
      "ALTER TABLE t ADD INDEX idx (a) USING HASH COMMENT 'user\\'s -- idx';",
      "ALTER TABLE t ADD INDEX idx (a) USING RTREE COMMENT 'user\\'s -- idx';",
      "ALTER TABLE t ADD INDEX idx USING BTREE (a) COMMENT 'user\\'s -- idx';",
      "ALTER TABLE t CHARACTER SET DEFAULT COMMENT = 'tbl\\'s -- cmt';",
      "ALTER TABLE t CONVERT TO CHARACTER SET DEFAULT ENGINE=InnoDB, COMMENT = 'tbl\\'s -- cmt';",
      "ALTER TABLE t ALTER COLUMN a SET DEFAULT 0, COMMENT = 'tbl\\'s -- cmt';",
      "ALTER TABLE t ALTER COLUMN a SET DEFAULT (CONCAT('a','b')), ADD COLUMN d DATETIME, ADD COLUMN note VARCHAR(50) DEFAULT 'user\\'s -- d';",
      "CREATE TABLE t (id INT COMMENT 'pk' AUTO_INCREMENT PRIMARY KEY, note VARCHAR(50) DEFAULT 'user\\'s -- pk') KEY_BLOCK_SIZE = 8 ENGINE = InnoDB;",
      "CREATE TABLE t (id INT, note VARCHAR(50) DEFAULT 'user\\'s -- mx') MAX_ROWS = 1000 AUTO_INCREMENT = 10;",
      "CREATE TABLE t (ts DATETIME(6), flag TINYINT( 1 ), body LONGTEXT BINARY, note VARCHAR(50) DEFAULT 'user\\'s -- dt');",
    ];
    for (const sql of r4cMyCases) {
      const toks = tokenize(sql);
      expect(toks.some((t) => t.unterminated), sql).toBe(false);
      expect(toks.some((t) => t.type === "LITERAL" && (t.value.startsWith("'user\\'s -- ") || t.value.startsWith("'tbl\\'s -- "))), sql).toBe(true);
    }

    // R4-C O(N) scaling check on USING / SET DEFAULT / DATETIME( floods (<500ms)
    const alterExprFlood = `${"ALTER TABLE t ALTER COLUMN a TYPE INT USING a, ALTER COLUMN b SET DEFAULT 1;\n".repeat(1_500)}`;
    const t0 = performance.now();
    const floodToks = tokenize(alterExprFlood);
    expect(performance.now() - t0).toBeLessThan(500);
    expect(floodToks.length).toBeGreaterThan(20_000);
  });

  it("Option B Round 5 R4-D & R4-E: cmtAfterOp/FROM/LIKE/ILIKE/ESCAPE guards, INT KEY AUTO_INCREMENT, ) CHARSET utf8mb4, and EXTRACT(FROM \"...\" + ...)", () => {
    // R4-D: PG ALTER TABLE ... operator / IS [NOT] DISTINCT FROM / LIKE / ESCAPE before comment = 'C:\' -- note'
    const r4dPgCommentCases = [
      "ALTER TABLE t ALTER COLUMN res TYPE BOOLEAN USING b || comment = 'C:\\' -- note'\n;",
      "ALTER TABLE t ALTER COLUMN res TYPE BOOLEAN USING b ~ comment = 'C:\\' -- note'\n;",
      "ALTER TABLE t ALTER COLUMN res TYPE BOOLEAN USING b # comment = 'C:\\' -- note'\n;",
      "ALTER TABLE t ALTER COLUMN res TYPE BOOLEAN USING b + comment = 'C:\\' -- note'\n;",
      "ALTER TABLE t ALTER COLUMN res TYPE BOOLEAN USING b ^ comment = 'C:\\' -- note'\n;",
      "ALTER TABLE t ALTER COLUMN res TYPE BOOLEAN USING b::text ~ comment = 'C:\\' -- note'\n;",
      "ALTER TABLE t ALTER COLUMN res TYPE BOOLEAN USING (b) # comment = 'C:\\' -- note'\n;",
      "ALTER TABLE t ALTER COLUMN flag SET DEFAULT a IS DISTINCT FROM comment = 'C:\\' -- note'\n;",
      "ALTER TABLE t ALTER COLUMN flag SET DEFAULT a IS NOT DISTINCT FROM comment = 'C:\\' -- note'\n;",
      "ALTER TABLE t ALTER COLUMN flag SET DEFAULT a LIKE comment = 'C:\\' -- note'\n;",
      "ALTER TABLE t ALTER COLUMN flag SET DEFAULT a ILIKE comment = 'C:\\' -- note'\n;",
    ];
    for (const prefix of r4dPgCommentCases) {
      const sql = `${prefix}\nCREATE TABLE files (id INT, root TEXT DEFAULT 'C:\\' -- users'\n, tail INT);`;
      const toks = tokenize(sql);
      expect(toks.some((t) => t.unterminated), prefix).toBe(false);
      expect(toks.filter((t) => t.type === "LITERAL" && t.value === "'C:\\'"), prefix).toHaveLength(2);
      expect(toks.some((t) => t.type === "IDENTIFIER" && t.value === "tail"), prefix).toBe(true);
    }

    // R4-D: PG ESCAPE longtext / longtext() must not set hasMysql
    const r4dPgEscapeCases = [
      "ALTER TABLE t ALTER COLUMN flag TYPE TEXT USING a LIKE '%' ESCAPE longtext;",
      "CREATE TABLE t (id INT, ok BOOLEAN DEFAULT 'a' LIKE '%' ESCAPE longtext());",
    ];
    for (const prefix of r4dPgEscapeCases) {
      const sql = `${prefix}\nCREATE TABLE files (id INT, root TEXT DEFAULT 'C:\\' -- users'\n, tail INT);`;
      const toks = tokenize(sql);
      expect(toks.some((t) => t.unterminated), prefix).toBe(false);
      expect(toks.filter((t) => t.type === "LITERAL" && t.value === "'C:\\'"), prefix).toHaveLength(1);
      expect(toks.some((t) => t.type === "IDENTIFIER" && t.value === "tail"), prefix).toBe(true);
    }

    // R4-D MySQL non-regression: table literally named `from` with COMMENT = '...'
    const fromTableMy = tokenize("ALTER TABLE from COMMENT = 'users\\' ; -- ok';");
    expect(fromTableMy.some((t) => t.unterminated)).toBe(false);
    expect(fromTableMy.filter((t) => t.type === "LITERAL" && t.value === "'users\\' ; -- ok'")).toHaveLength(1);

    // R4-E: MySQL INT KEY AUTO_INCREMENT, ) CHARSET utf8mb4, and EXTRACT(YEAR FROM "2025-01-01" + INTERVAL 1 DAY)
    const r4eMyCases = [
      "CREATE TABLE t (id INT KEY AUTO_INCREMENT, note VARCHAR(100) DEFAULT 'users\\' -- k', tail INT);",
      "ALTER TABLE t ADD COLUMN id INT KEY AUTO_INCREMENT, ADD COLUMN note VARCHAR(100) DEFAULT 'users\\' -- ak', ADD COLUMN tail INT;",
      "CREATE TABLE t (id INT, note VARCHAR(100) DEFAULT 'users\\' -- cs', tail INT) CHARSET utf8mb4;",
      'CREATE TABLE m (id INT) ENGINE=InnoDB;\nSELECT EXTRACT(YEAR FROM "2025-01-01" + INTERVAL 1 DAY);\nSELECT EXTRACT(DAY FROM "2025-01-01" - INTERVAL 1 DAY);\nCREATE TABLE t (id INT, note VARCHAR(100) DEFAULT \'users\\\' -- ex\', tail INT);',
    ];
    for (const sql of r4eMyCases) {
      const toks = tokenize(sql);
      expect(toks.some((t) => t.unterminated), sql).toBe(false);
      expect(toks.some((t) => t.type === "LITERAL" && t.value.startsWith("'users\\' -- ")), sql).toBe(true);
      expect(toks.some((t) => t.type === "IDENTIFIER" && t.value === "tail"), sql).toBe(true);
    }

    // R4-E PG non-regression: subqueries (SELECT * FROM "users" WHERE ...) and (SELECT * FROM "users", "orders") remain PG
    for (const pgSel of [
      'SELECT * FROM (SELECT * FROM "users" WHERE id = 1) s;',
      'SELECT * FROM (SELECT * FROM "users", "orders") s;',
    ]) {
      const sql = `${pgSel}\nCREATE TABLE files (id INT, root TEXT DEFAULT 'C:\\' -- users'\n, tail INT);`;
      const toks = tokenize(sql);
      expect(toks.some((t) => t.unterminated), pgSel).toBe(false);
      expect(toks.filter((t) => t.type === "LITERAL" && t.value === "'C:\\'"), pgSel).toHaveLength(1);
      expect(toks.some((t) => t.type === "IDENTIFIER" && t.value === "tail"), pgSel).toBe(true);
    }
  });
});





