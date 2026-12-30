import { describe, it } from "vitest";
import { expectAtLeast, expectOnlyKnown } from "../lib/known";
import { describeSchema, importSQL, mergeSQL, readSQL, type Schema } from "../product/sql";
import { COMMENTS, QUOTES, TEXTS, WORDS, type TextDialect, type Write } from "./texts";

const inTable = (column: string) => `create table t (\n  a integer,\n  c ${column},\n  z integer\n);`;
const plainTable = inTable("text");

/** More text without a quote than anybody looks through. */
const longTable = `\ncreate table long_one (\n${Array.from({ length: 40 }, (_, index) => `  column_${index} integer not null`).join(",\n")}\n);`;

/** The places of a string, by the manuals. */
const PLACES: Record<TextDialect, Record<string, (string: string) => string>> = {
  postgresql: {
    default: (string) => inTable(`text default ${string}`),
    "a default with a cast": (string) => inTable(`text default ${string}::text not null`),
    "a default of two parts": (string) => inTable(`text default (${string} || 'x')`),
    "check <>": (string) => inTable(`text check (c <> ${string})`),
    "check in": (string) => inTable(`text check (c in (${string}, 'x')) not null`),
    "comment on table": (string) => `${plainTable}\ncomment on table t is ${string};`,
    "comment on column": (string) => `${plainTable}\ncomment on column t.c is ${string};`,
    insert: (string) => `${plainTable}\ninsert into t values (1, ${string}, 2), (1, 'x', 2);`,
    "an insert before a long table": (string) => `${plainTable}\ninsert into t values (1, ${string}, 2);${longTable}`,
    "create type": (string) => `create type kind as enum (${string}, 'x');\n${plainTable}`,
  },
  mysql: {
    default: (string) => inTable(`text default (${string}) not null`),
    comment: (string) => inTable(`text comment ${string}`),
    "the comment of the table": (string) => `${plainTable.slice(0, -1)} comment=${string};`,
    enum: (string) => inTable(`enum(${string}, 'x') not null`),
    "check in": (string) => inTable(`text check (c in (${string}, 'x'))`),
    insert: (string) => `${plainTable}\ninsert into t values (1, ${string}, 2), (1, 'x', 2);`,
    "an insert before a long table": (string) => `${plainTable}\ninsert into t values (1, ${string}, 2);${longTable}`,
  },
  sqlserver: {
    default: (string) => `${inTable(`[nvarchar](max) not null default (${string})`)}\ngo`,
    "a default by ALTER": (string) => `${plainTable}\ngo\nalter table [dbo].[t] add constraint [df_t_c] default (${string}) for [c]\ngo`,
    "check in": (string) => `${inTable(`[varchar](20) check ([c] in (${string}, 'x'))`)}\ngo`,
    "a described column": (string) => `${plainTable}\ngo\nexec sys.sp_addextendedproperty @name=N'MS_Description', @value=${string}, @level0type=N'SCHEMA',@level0name=N'dbo'\ngo`,
    print: (string) => `${plainTable}\ngo\nprint ${string}\ngo`,
    insert: (string) => `${plainTable}\ngo\ninsert [dbo].[t] ([a], [c], [z]) values (1, ${string}, 2)\ngo`,
  },
};

/** What `COPY` reads is not SQL. It ends with a line that holds only `\.`. */
const inRow = (text: string) => text.replace(/[\\\t\n]/g, (sign) => ({ "\\": "\\\\", "\t": "\\t", "\n": "\\n" })[sign]!);
const ROWS: Record<TextDialect, Record<string, Write>> = {
  postgresql: {
    "a row of copy": (text) => `${plainTable}\ncopy t (a, c, z) from stdin;\n1\t${inRow(text)}\t2\n\\.\n`,
    "a row of COPY": (text) => `${plainTable}\nCOPY public.t (a, c, z) FROM stdin;\n1\t${inRow(text)}\t2\n${inRow(text)}\tx\t2\n\\.\n`,
    "a row of COPY with commas": (text) => `${plainTable}\nCopy "t" From STDIN With (Format csv);\n1,"${text.replaceAll("\"", "\"\"")}",2\n\\.\n`,
  },
  mysql: {},
  sqlserver: {},
};

const BEFORE = "create table before_it (id integer primary key);\n";
const AFTER = "\ncreate table after_it (id integer primary key, s text default 'x, ', check (s <> ', (') );\n";

/** Everything but types and defaults, and how many messages there are. The diagram shows a comment on one line. */
function read(sql: string): string {
  const { schema, messages, isBlocked } = readSQL(sql);
  return [...listFacts(schema), `${messages.length} messages`, ...(isBlocked ? ["blocked"] : [])].join("\n");
}

const listFacts = (schema: Schema) => describeSchema(schema).map(({ fact }) => toOneLine(fact));

const toOneLine = (text: string) => text.replace(/\s+/g, " ").replace(/(?: --)? $/, "").replace(/ -- $/, "");

const holdsComment = (place: string) => place.includes("comment");

/** The texts that change what a script means, below the places where they do. */
function findWrongTexts(places: [string, Write][], texts = TEXTS, readAll = read): string[] {
  const found = new Map<string, string[]>();
  for (const [place, write] of places) {
    const plain = readAll(BEFORE + write("plain") + AFTER);
    const isLost = holdsComment(place) && !plain.includes(" -- plain");
    const expectedWith = (text: string) => plain.split("\n").map((line) => toOneLine(line.replace(" -- plain", () => ` -- ${toOneLine(` ${text}`).trimStart()}`))).join("\n");
    const wrong = isLost ? ["every text"] : texts.filter((text) => {
      const script = write(text);
      return script !== null && readAll(BEFORE + script + AFTER) !== expectedWith(text);
    });
    // A text that is wrong is also wrong as a part of others.
    const shortest = wrong.includes("word") ? ["every text"] : wrong.filter((text) => !wrong.some((other) => other !== text && other !== "" && text.includes(other)));
    const list = shortest.map((text) => `    ${JSON.stringify(text.length > 60 ? `${text.slice(0, 30)}… (${text.length})` : text)}`).join("\n");
    if (list) found.set(list, [...(found.get(list) ?? []), place]);
  }
  return [...found].map(([list, places]) => `${places.join("\n")}\n${list}`);
}

/** A diagram with two foreign keys, one of which the scripts do not name. */
const DIAGRAM = importSQL(`${BEFORE}${plainTable}
alter table t add constraint t_z_key foreign key (z) references before_it (id);
create table other (id integer primary key, before_id integer references before_it (id));${AFTER}`).schema;

/** What Smart Merge makes of the script. */
function mergeIntoDiagram(sql: string): string {
  const { schema, leftOut, messages, notes } = mergeSQL(DIAGRAM, sql);
  return [...listFacts(schema), `left out: ${leftOut.join()}`, `${messages.length + notes.length} messages`].join("\n");
}

const DIALECTS = ["postgresql", "mysql", "sqlserver"] as const;
const GAPS: Record<string, RegExp> = { "before a statement": /^/, "after a bracket": /(?<=\()/, "after a comma": /(?<=integer,)/, "after a column": /(?<=text)/, "after a statement": /$/ };

function listStrings(dialect: TextDialect): [string, Write][] {
  const strings = Object.entries(QUOTES[dialect]).flatMap(([way, quote]) => Object.entries(PLACES[dialect]).map(([place, put]): [string, Write] => {
    return [`${way} in ${place}`, (text) => { const string = quote(text); return string === null ? null : put(string); }];
  }));
  return [...strings, ...Object.entries(ROWS[dialect])];
}

const listComments = (dialect: TextDialect) => Object.entries(COMMENTS[dialect]).flatMap(([way, write]) => Object.entries(GAPS).map(([place, gap]): [string, Write] => {
  return [`${way} ${place}`, (text) => { const comment = write(text); return comment === null ? null : plainTable.replace(gap, () => ` ${comment}`); }];
}));

/**
 * Law: whatever stands in a string or a comment is only text. The script means the same as
 * with a plain word there, and a comment of a table or column arrives as it was written.
 */
describe("a text is only a text", () => {
  expectAtLeast(600, "texts", TEXTS.length);
  for (const dialect of DIALECTS) {
    it(`strings of ${dialect}`, async () => {
      await expectOnlyKnown(`texts-strings-${dialect}`, findWrongTexts(listStrings(dialect)));
    });

    it(`comments of ${dialect}`, async () => {
      await expectOnlyKnown(`texts-comments-${dialect}`, findWrongTexts(listComments(dialect)));
    });

    /** Smart Merge looks for keys and tables that the script names, but the import cannot read. */
    it(`words of ${dialect} for Smart Merge`, async () => {
      await expectOnlyKnown(`texts-merging-${dialect}`, findWrongTexts([...listStrings(dialect), ...listComments(dialect)], WORDS, mergeIntoDiagram));
    });
  }
});
