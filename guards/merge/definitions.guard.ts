import { describe, it } from "vitest";
import { expectAtLeast, expectOnlyKnown } from "../lib/known";
import { readTables, replaceWith } from "../product/merge";
import { checkExport, checkMerge, describeDiagram, differ, isSame, lawOf } from "./check";

/** Each list holds spellings of one thing. Two lists never mean the same to a database. */
type Groups = string[][];

interface Place {
  groups: Groups;
  /** The whole table with this at the place. */
  create(text: string): string;
  /** The statement that brings a table from any of the others to this one. */
  alter?(text: string): string;
  /** Both databases can hold all of it, so the app's own export has to say it. */
  isPortable?: true;
}

const subsets = (names: string[]): string[] => names.flatMap((name) => [name, ...subsets(names.filter((other) => other !== name)).map((rest) => `${name}, ${rest}`)]);
const KEYS = ["key", "key ON DELETE CASCADE", "key ON DELETE SET NULL", "key ON DELETE CASCADE ON UPDATE CASCADE"];

/** Everything that SQL says about a table and a diagram has a place for. */
const PLACES: Record<string, Place> = {
  "a type": {
    groups: [
      ["INT", "int", " Int "], ["BIGINT"], ["INT UNSIGNED", "int unsigned", "INT  UNSIGNED"], ["VARCHAR(20)", "varchar(20)", "VARCHAR (20)", "VARCHAR( 20 )"], ["VARCHAR(40)"], ["VARCHAR"], ["CHAR(20)"], ["TEXT"],
      ["DECIMAL(8,2)", "decimal(8, 2)", "DECIMAL ( 8 , 2 )"], ["DECIMAL(8,3)"], ["DECIMAL(9,2)"], ["DECIMAL(8)"], ["TIMESTAMP"], ["TIMESTAMP(3)"], ["TIMESTAMP WITH TIME ZONE", "timestamp with  time zone"], ["DOUBLE PRECISION"],
      ["INT[]"], ["INT[][]"], ["ENUM('x','y')", "enum('x','y')", "ENUM('x', 'y')", "ENUM( 'x' , 'y' )"], ["ENUM('X','y')"], ["ENUM('y','x')"], ["ENUM('x','y','z')"], ["ENUM('x y')"], ["ENUM('x  y')"], ["ENUM('x,y')"], ["ENUM('xy')"], ["ENUM('it''s')"],
      ["SET('x','y')"], ["SET('x','Y')"],
    ],
    create: (type) => `CREATE TABLE t (id INT PRIMARY KEY, a ${type}, z INT);`,
    alter: (type) => `ALTER TABLE t MODIFY COLUMN a ${type};`,
  },
  "a default": {
    groups: [
      ["NULL", "null"], ["0"], ["1"], ["-1", "- 1"], ["1.0"], ["'1'"], ["''"], ["'x'"], ["'X'"], ["' x'"], ["'x  y'"], ["'x y'"], ["'NULL'"], ["'it''s'"], ["TRUE", "true"], ["FALSE"],
      ["CURRENT_TIMESTAMP", "current_timestamp"], ["CURRENT_DATE"], ["NOW()", "now()", "now( )"], ["(1 + 2)"], ["(1 - 2)"], ["concat('a', 'b')"], ["concat('a', 'B')"],
    ],
    create: (value) => `CREATE TABLE t (id INT PRIMARY KEY, a TEXT DEFAULT ${value}, z INT);`,
    alter: (value) => `ALTER TABLE t ALTER COLUMN a SET DEFAULT ${value};`,
  },
  // The app takes a comment of several lines and its words in one line for the same, since its export writes that.
  "a comment": {
    groups: ["one", "One", "one ", "one  two", "one\ntwo", "it''s", "\"one\"", "NULL", "null", "0", "; --"].map((text) => [text]),
    create: (text) => `CREATE TABLE t (id INT PRIMARY KEY, a INT, z INT); COMMENT ON COLUMN t.a IS '${text}';`,
    isPortable: true,
  },
  "a comment on the table": {
    groups: ["one", "One", "one  two", "one\ntwo", "it''s", "NULL"].map((text) => [text]),
    create: (text) => `CREATE TABLE t (id INT PRIMARY KEY) COMMENT='${text}';`,
    alter: (text) => `ALTER TABLE t COMMENT='${text}';`,
  },
  "a primary key": {
    groups: subsets(["a", "b", "c"]).map((names) => [names, names.toUpperCase()]),
    create: (names) => `CREATE TABLE t (a INT NOT NULL, b INT NOT NULL, c INT NOT NULL, PRIMARY KEY (${names}));`,
    alter: (names) => `ALTER TABLE t DROP PRIMARY KEY, ADD PRIMARY KEY (${names});`,
    isPortable: true,
  },
  "what a column has to be": {
    groups: [["", "NULL"], ["NOT NULL", "not null"], ["UNIQUE"], ["NOT NULL UNIQUE", "UNIQUE NOT NULL"], ["AUTO_INCREMENT UNIQUE"], ["NOT NULL DEFAULT 1", "DEFAULT 1 NOT NULL"], ["UNIQUE DEFAULT 1"]],
    create: (words) => `CREATE TABLE t (id INT PRIMARY KEY, a INT ${words}, z INT);`,
  },
  "foreign keys": {
    groups: [[""], ...KEYS.map((key) => [key]), ...KEYS.flatMap((one, index) => KEYS.slice(index + 1).map((two) => [`${one}, ${two}`]))],
    create: (keys) => `CREATE TABLE top (id INT PRIMARY KEY); CREATE TABLE t (id INT PRIMARY KEY, a INT${keys && `, ${keys.replaceAll("key", "FOREIGN KEY (a) REFERENCES top (id)")}`});`,
    isPortable: true,
  },
};

/** Collects failures, those with the same faults in one entry. */
class Findings {
  private readonly byFaults = new Map<string, Map<string, string[]>>();

  add(faults: string, to: string, from: string): void {
    const froms = this.byFaults.get(faults) ?? new Map<string, string[]>();
    this.byFaults.set(faults, froms.set(to, [...(froms.get(to) ?? []), from]));
  }

  /** `all` is how many there are to come from. */
  list(all: number): string[] {
    return [...this.byFaults].map(([faults, froms]) => [
      faults,
      ...[...froms].map(([to, from]) => `    ${to} from ${from.length >= all ? "any other" : from.join(" | ")}`),
    ].join("\n"));
  }
}

/**
 * Law: whatever a table was, after a Smart Merge it is what the SQL says, and
 * the app says that nothing changes exactly when the SQL says the same in
 * other letters.
 */
describe("a table becomes what the SQL says", () => {
  for (const [what, { groups, create, alter, isPortable }] of Object.entries(PLACES)) {
    it(what, async () => {
      const findings = new Findings();
      let count = 0;
      const states = groups.map((spellings) => spellings.map((text) => ({ text, expected: describeDiagram(replaceWith(create(text)).diagram) })));
      groups.forEach(([from], index) => {
        const before = replaceWith(create(from)).diagram;
        if (isPortable) for (const problem of checkExport(before)) findings.add(problem, JSON.stringify(from), "itself");
        states.forEach((spellings, other) => spellings.forEach(({ text, expected }) => {
          for (const [form, write] of Object.entries({ CREATE: create, ALTER: alter })) {
            if (!write || text === from) continue;
            count++;
            const { after, saysSame, problems } = checkMerge(before, write(text));
            const faults = problems.map(lawOf);
            if (index === other) {
              if (!saysSame || !isSame(before, after)) faults.push("changes something, although it is only another spelling");
            } else {
              if (saysSame) faults.push("says that nothing changes");
              if (differ(expected, describeDiagram(after)).length > 0) faults.push("makes something else of it");
            }
            if (faults.length > 0) findings.add(`${form}: ${[...new Set(faults)].join(", ")}`, JSON.stringify(text), JSON.stringify(from));
          }
        }));
      });
      expectAtLeast(groups.length * (groups.length - 1), "merges", count);
      await expectOnlyKnown(`definitions-${what.replace(/^an? /, "").replaceAll(" ", "-")}`, findings.list(groups.length - 1));
    });
  }

  /** Law: a default means the same in CREATE TABLE and in ALTER TABLE, and only the next value of a sequence itself makes a column count up. */
  it("a default that is worked out", async () => {
    const next = "nextval('s')";
    const atoms = ["1", "'x'", "now()", next, "nextval('s'::regclass)", "nextval(('s'::text)::regclass)"];
    const calls = atoms.flatMap((atom) => [atom, `abs(${atom})`]);
    const values = [...calls, ...calls.flatMap((one) => calls.flatMap((two) => ["+", "||"].map((sign) => `${one} ${sign} ${two}`)))];
    const byFaults = new Map<string, string[]>();
    const sql = (inline: string) => `CREATE TABLE t (id INT PRIMARY KEY, a BIGINT${inline}, z INT);`;
    const before = replaceWith(sql("")).diagram;
    for (const value of values) {
      const inline = replaceWith(sql(` DEFAULT ${value}`)).diagram;
      const forms = {
        "CREATE and ALTER": replaceWith(`${sql("")} ALTER TABLE t ALTER COLUMN a SET DEFAULT ${value};`).diagram,
        "merged as CREATE": checkMerge(before, sql(` DEFAULT ${value}`)).after,
        "merged as ALTER": checkMerge(before, `ALTER TABLE t ALTER COLUMN a SET DEFAULT ${value};`).after,
      };
      const faults = Object.entries(forms).flatMap(([form, diagram]) => (differ(describeDiagram(inline), describeDiagram(diagram)).length > 0 ? [`${form}: is not the same as in CREATE TABLE`] : []));
      const countsUp = readTables(inline)[0].columns[1].definition.includes("counts up");
      if (countsUp !== (atoms.includes(value) && value.startsWith("nextval"))) faults.push(countsUp ? "counts up" : "does not count up");
      const key = faults.join(", ");
      if (key) byFaults.set(key, [...(byFaults.get(key) ?? []), value]);
    }
    expectAtLeast(100, "defaults", values.length);
    await expectOnlyKnown("definitions-worked-out", [...byFaults].map(([faults, froms]) => [faults, ...froms].join("\n    ")));
  });
});
