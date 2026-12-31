import { describe, it } from "vitest";
import { expectAtLeast, expectOnlyKnown } from "../lib/known";
import { readSQL } from "../product/sql";
import { FRAME, readPairs } from "./others";
import { report } from "./reading";
import { compareDiagrams } from "./same";

/** Statements of SQL Server that a diagram does not show, as its manual writes them. */
const FOLLOWERS = [
  "exec sp_rename 't2.id', 'id_new', 'column'", "exec sys.sp_addextendedproperty @name=N'MS_Description', @value=N'about, t2', @level0type=N'SCHEMA', @level0name=N'dbo'", "execute dbo.fill_it 'a', drop_it, 5",
  "insert into t2 (id) values (1), (2)", "insert t2 select 1, add_it from other", "update t2 set id = 1, note = 'x'", "delete from t2 where id in (1, 2)", "merge t2 using s on s.id = t2.id when matched then update set id = 1, a = 2;",
  "set identity_insert t2 on", "set ansi_nulls, quoted_identifier on", "print 'a, b'", "declare @a int, @b varchar(20) = 'x, y'", "select id, 1 from t2",
  "grant select, insert on t2 to reader", "deny delete on t2 to reader", "create nonclustered index i on t2 (id, note)", "create synonym s for t2", "update statistics t2",
  "if object_id('x') is not null drop table x", "begin transaction", "commit", "checkpoint", "truncate table t2", "drop index i on t2", "drop view v, w", "dbcc checkident ('t2', reseed, 5)", "waitfor delay '00:00:01'", "use other",
];

/**
 * Law: a script of another database gives the same diagram as the script for
 * PostgreSQL or MySQL that means the same, and no error.
 */
describe("scripts of other databases", () => {
  const pairs = readPairs();
  const put = (scripts: string[], by: string) => [...FRAME, ...scripts, "create table after_it (id int primary key, note varchar(20) default 'x, y')"].join(by) + by;

  for (const section of new Set(pairs.map((pair) => pair.section))) {
    it(section, async () => {
      const own = pairs.filter((pair) => pair.section === section);
      expectAtLeast(8, "scripts", own.length);
      await expectOnlyKnown(`others-${section}`, own.flatMap(({ script, meaning, end }) => {
        const sql = put([script], end);
        return report(script, [...compareDiagrams(put([meaning], ";\n"), sql), ...(readSQL(sql).isBlocked ? ["the import is blocked"] : [])]);
      }));
    });
  }

  /** Law: SQL Server needs no sign at the end of a statement, so the next one does not belong to it with or without one. */
  it("end where the next statement starts", async () => {
    const own = pairs.filter(({ section }) => section === "sqlserver");
    const count = (scripts: string[], by = "\ngo\n") => readSQL(put(scripts, by)).messages.length;
    const usual = new Map(FOLLOWERS.map((follower) => [follower, count([follower]) - count([])]));
    const found = new Map<string, string[]>();
    for (const { script } of own) {
      const alone = put([script], "\ngo\n");
      for (const [how, by] of [["after go", "\ngo\n"], ["on the next line", "\n"]]) {
        const wrong = FOLLOWERS.filter((follower) => {
          const together = script + by + follower;
          return compareDiagrams(alone, put([together], "\ngo\n")).length > 0 || count([together]) > count([script]) + usual.get(follower)!;
        });
        const title = [how, ...wrong.map((follower) => `    ${follower}`)].join("\n");
        if (wrong.length > 0) found.set(title, [...(found.get(title) ?? []), script]);
      }
    }
    await expectOnlyKnown("others-next", [...found].map(([title, scripts]) => `${title}\n${scripts.map((script) => `  is not apart from: ${script.replace(/\s*\n\s*/g, " ")}`).join("\n")}`));
  });
});
