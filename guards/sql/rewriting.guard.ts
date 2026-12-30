import { describe, it } from "vitest";
import type { SQLDialect } from "../product/sql";
import { AFTER, frame, readCatalogue, type Case } from "./catalogue";
import { expectSameDiagrams, type Pair } from "./same";
import { readTokens } from "./tokens";

/** Two scripts that create the same tables with other statements, for the entries that can be written so. */
type Rewriting = (entry: Case, dialect: SQLDialect) => [string, string] | null;

/** The parts of a list between its commas, without those in brackets. */
function splitList(sql: string, dialect: SQLDialect): string[] {
  const parts = [""];
  let depth = 0;
  for (const { gap, text } of readTokens(sql, dialect)) {
    if (text === "(") depth++;
    if (text === ")") depth--;
    if (text === "," && depth === 0) parts.push("");
    else parts.push(parts.pop() + gap + text);
  }
  return parts.map((part) => part.trim());
}

const ALTER = /^(alter table (?:if exists )?(?:only )?\S+)(?: \*)? ([^]*)$/i;
const integer = (dialect: SQLDialect) => (dialect === "mysql" ? "int" : "integer");
/** The definition of `t` in the frame, without its last bracket. */
const openTable = (dialect: SQLDialect, section: string) => frame(dialect, section, "~").own.replace(/^.*~[^\n]*\n(,\n)?/m, "").replace(/\s*\);$/, "");

const REWRITINGS: Record<string, Rewriting> = {
  "without the last semicolon": ({ section, before, own }) => (section === "script" ? null : [before + own, before + own.replace(/;$/, "")]),
  "with empty statements": ({ section, before, own, after }) => (section === "script" ? null : [before + own + after, `;${before};${own};;\n;${after};`]),
  "one ALTER for every action": ({ title, before }, dialect) => {
    const [, table, actions] = ALTER.exec(title) ?? [];
    const parts = actions ? splitList(actions, dialect) : [];
    return parts.length > 1 ? [`${before}${title};`, `${before}${parts.map((part) => `${table} ${part};`).join("\n")}`] : null;
  },
  "one ALTER for several actions": ({ title, before }, dialect) => {
    const [, table, action] = ALTER.exec(title) ?? [];
    const [first, last] = ["first_new", "last_new"].map((name) => `add column ${name} ${integer(dialect)}`);
    return action ? [`${before}${table} ${first};\n${title};\n${table} ${last};`, `${before}${table} ${first}, ${action}, ${last};`] : null;
  },
  "a key or rule by ALTER": ({ section, title, before }, dialect) => {
    const table = openTable(dialect, "element");
    return section === "element" ? [`${before}${table},\n  ${title}\n);${AFTER}`, `${before}${table}\n);\nalter table t add ${title};${AFTER}`] : null;
  },
  "a column by ALTER": ({ section, title, before }, dialect) => {
    const table = openTable(dialect, "column");
    return section === "column" ? [`${before}${table},\n  c ${title}\n);${AFTER}`, `${before}${table}\n);\nalter table t add column c ${title}\n;${AFTER}`] : null;
  },
  "a column defined again": ({ section, title, before }, dialect) => {
    const table = openTable(dialect, "column");
    if (section !== "column" || dialect !== "mysql") return null;
    return [`${before}${table},\n  c ${title}\n);${AFTER}`, `${before}${table},\n  c varchar(7) default 'old' comment 'old'\n);\nalter table t modify c ${title}\n;${AFTER}`];
  },
  "a column renamed by its definition": ({ section, title, before }, dialect) => {
    const table = openTable(dialect, "column");
    if (section !== "column" || dialect !== "mysql") return null;
    return [`${before}${table},\n  c ${title}\n);${AFTER}`, `${before}${table},\n  old varchar(7) default 'old' comment 'old'\n);\nalter table t change column old c ${title}\n;${AFTER}`];
  },
  "beside other statements": ({ before, own, after }) => {
    const others = `\ninsert into t2 (id, code) values (7, 'it''s; ('), (8, '--');\n-- it's (\nselect ')', 1;\n`;
    return before ? [before + own + after, before + others + own + others + after] : null;
  },
};

describe("a script means the same with other statements", { timeout: 600_000 }, () => {
  for (const dialect of ["postgresql", "mysql"] as const) {
    it(dialect, async () => {
      const pairs = Object.entries(REWRITINGS).flatMap(([way, rewrite]) => readCatalogue(dialect).flatMap((entry): Pair[] => {
        const scripts = rewrite(entry, dialect);
        return scripts ? [{ way, title: entry.title, sql: scripts[0], other: scripts[1] }] : [];
      }));
      await expectSameDiagrams("rewriting", dialect, pairs, 2000);
    });
  }
});
