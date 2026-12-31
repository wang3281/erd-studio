import { describe, it } from "vitest";
import { compare } from "../lib/judges";
import { expectAtLeast, expectOnlyKnown } from "../lib/known";
import { describeSchema, readSQL } from "../product/sql";
import { readCatalogue } from "./catalogue";
import { report } from "./reading";
import { compareDiagrams } from "./same";

/** Files that keep the way back beside the way there, by the manuals of the tools, and routines, which only hold what they do. */
const NOT_RUN: Record<string, Record<string, (statement: string) => string>> = {
  "the way back of a migration": {
    goose: (statement) => `-- +goose Down\n${statement}\n-- +goose Up`,
    "goose with a block": (statement) => `-- +goose Down\n-- +goose StatementBegin\n${statement}\n-- +goose StatementEnd\n-- +goose Up`,
    "sql-migrate": (statement) => `-- +migrate Down\n${statement}\n-- +migrate Up`,
    dbmate: (statement) => `-- migrate:down\n${statement}\n-- migrate:up`,
    "dbmate without a transaction": (statement) => `-- migrate:down transaction:false\n${statement}\n-- migrate:up`,
    "node-pg-migrate": (statement) => `-- Down Migration\n${statement}\n-- Up Migration`,
  },
  "a routine": {
    "in dollar quotes": (statement) => `create function r() returns void language plpgsql as $r$\nbegin\n  ${statement}\nend\n$r$;`,
    "in a string": (statement) => `create function r() returns void language plpgsql as '\nbegin\n  ${statement.replaceAll("'", "''")}\nend\n';`,
    "with a delimiter": (statement) => `delimiter ;;\ncreate procedure r()\nbegin\n  ${statement}\nend ;;\ndelimiter ;`,
    "with another delimiter": (statement) => `DELIMITER $$\nCREATE DEFINER=\`root\`@\`localhost\` PROCEDURE \`r\`(in x int)\nBEGIN\n  ${statement}\nEND $$\nDELIMITER ;`,
    "without a delimiter": (statement) => `create procedure r()\nbegin\n  ${statement}\nend;`,
    "between batches": (statement) => `go\ncreate or alter procedure [dbo].[r] @x int as\nbegin\n  ${statement}\nend\ngo`,
    "between slashes": (statement) => `/\ncreate or replace procedure r is\nbegin\n  execute immediate '${statement.replaceAll("'", "''").replace(/;$/, "")}';\nend;\n/`,
  },
};

/** Law: a statement that does not run with the script changes nothing. */
describe("a statement has no effect", () => {
  for (const dialect of ["postgresql", "mysql"] as const) {
    for (const [context, ways] of Object.entries(NOT_RUN)) {
      it(`in ${context} for ${dialect}`, async () => {
        const cases = readCatalogue(dialect).filter(({ section, title }) => section === "statement" && /^(?:alter|comment|create (?:unique|table)|drop)/.test(title) && !title.includes("$$"));
        expectAtLeast(100, "statements", cases.length);
        // Ways that are wrong about the same statements share one list.
        const found = new Map<string, string[]>();
        for (const [way, put] of Object.entries(ways)) {
          const wrong = cases.filter(({ before, own, after }) => {
            const [without, with_] = ["select 1;", own].map((statement) => describeSchema(readSQL(before + put(statement) + after).schema));
            return compare(without, with_).length > 0;
          });
          const titles = wrong.map(({ title }) => `    ${title}`).join("\n");
          if (titles) found.set(titles, [...(found.get(titles) ?? []), way]);
        }
        await expectOnlyKnown(`context-${context.replaceAll(" ", "-")}-${dialect}`, [...found].map(([titles, names]) => `${names.join(", ")}\n${titles}`));
      });
    }
  }
});

/** Lines that are for the tool that runs the script and not for the database, by the manual of each tool. */
const TOOL_LINES: Record<string, string[]> = {
  psql: [
    "\\c shop", "\\connect shop", "\\connect -reuse-previous=on \"dbname='shop'\"", "\\restrict aB3xY", "\\unrestrict aB3xY", "\\echo it's done", "\\echo 'loading (1'", "\\qecho \"half\"", "\\set ON_ERROR_STOP on",
    "\\set name 'it''s'", "\\unset name", "\\i other.sql", "\\ir 'it''s.sql'", "\\timing on", "\\pset pager off", "\\encoding UTF8", "\\copy t from 'rows.csv' with (format csv, header)", "\\! ls it's",
    "\\dt", "\\o out.txt",
  ],
  mysql: ["source other.sql", "\\. other.sql", "\\u shop", "delimiter ;", "DELIMITER ;", "\\! ls", "warnings;", "system ls"],
  sqlcmd: ["go", "GO", "go 5", "Go -- it's", ":setvar name \"it's\"", ":r other.sql", ":on error exit", ":connect server", "!!dir", ":out stdout"],
  "SQL*Plus": [
    "set define off", "SET ECHO ON", "set serveroutput on size unlimited", "prompt it's done", "PROMPT Creating (the) table", "rem it's a remark", "REMARK it's (one", "spool out.log", "spool off", "whenever sqlerror exit sql.sqlcode",
    "@other.sql", "@@other", "define name = 'x'", "undefine name", "accept name prompt 'it''s'", "connect scott/tiger@shop", "show errors", "/", "column a format a20",
  ],
  sqlite3: [".mode csv", ".import it's.csv t", ".headers on", ".output out.txt", ".read other.sql", ".print it's done", ".tables", ".schema t", ".echo on", ".bail on"],
  migrations: ["--liquibase formatted sql", "--changeset it's:1 splitStatements:false", "--rollback drop table t;", "--comment: it's", "-- +goose Up", "-- +goose NO TRANSACTION", "-- +migrate Up", "-- migrate:up", "-- Up Migration", "--> statement-breakpoint", "-- AlterTable"],
};

/** Law: a line for a tool is not SQL, so the statements around it mean what they mean without it. */
describe("a line for a tool", () => {
  const define = (name: string, note: string) => `create table ${name} (\n  id integer primary key,\n  note varchar(20) default '${note}'\n);\n`;
  const parts = [define("first_one", "x"), define("second_one", "it''s, y"), "alter table second_one add column more integer;\n", define("last_one", "z")];
  const places = ["at the start", "between two tables", "before an ALTER", "before a table", "at the end"];

  it("leaves the statements around it as they are", async () => {
    await expectOnlyKnown("context-tools", Object.entries(TOOL_LINES).flatMap(([tool, lines]) => lines.flatMap((line) => places.flatMap((place, at) => {
      return report(`${tool}: ${line} ${place}`, compareDiagrams(parts.join(""), [...parts.slice(0, at), `${line}\n`, ...parts.slice(at)].join("")));
    }))));
  });
});

/** The ways to say in which schema a script goes on, by the manuals. The word `app` stands for the schema. */
const SCHEMA_SWITCHES = [
  "set search_path to app;", "set search_path = app;", "SET search_path = app, public;", "set search_path to 'app';", "set search_path to \"app\", other;", "set search_path to \"$user\", app;",
  "set local search_path to app;", "set session search_path to app;", "set schema 'app';", "set session schema 'app';",
  "select pg_catalog.set_config('search_path', 'app', false);", "alter session set current_schema = app;", "set schema app;", "set current schema app;",
  "use app;", "use `app`;", "USE [app]\nGO", "use schema app;", "use database shop; use schema app;", "use shop.app;", "use shop; set search_path to app;", "\\c shop\nset search_path to app;", "\\connect shop\nset search_path to app;",
  "set search_path to other; set search_path to app;", "set search_path to other;\nreset search_path;\nset search_path to app;",
];
/** The ways back to the schema `public`. */
const SCHEMA_RESETS = ["reset search_path;", "reset all;", "discard all;", "set search_path to default;", "set search_path = default;", "set search_path to public;", "set schema 'public';", "set search_path to \"$user\", public;"];

const names = (schema: string) => ({ users: `${schema}users`, orders: `${schema}orders` });
/** Statements that need to find the right table, among two of the same name. */
const USES: Record<string, (tables: ReturnType<typeof names>) => string> = {
  "a reference": ({ users, orders }) => `create table ${orders} (order_id int primary key, user_id int references ${users} (user_id));`,
  "a reference by ALTER": ({ users, orders }) => `create table ${orders} (order_id int primary key, user_id int);\nalter table ${orders} add constraint fk foreign key (user_id) references ${users} (user_id);`,
  "a key by ALTER": ({ users }) => `alter table ${users} add primary key (user_id);`,
  "a column by ALTER": ({ users }) => `alter table ${users} add column extra int, drop column note;`,
  "a comment": ({ users }) => `comment on table ${users} is 'about it';\ncomment on column ${users}.user_id is 'about the column';`,
  "a unique index": ({ users }) => `create unique index i on ${users} (user_id);`,
};

/** Law: after a script says which schema it means, a name without a schema means the table of that schema. */
describe("the current schema", () => {
  const define = (table: string, column: string) => `create table ${table} (${column} int not null, note int);`;
  const app = names("app.");
  const bare = names("");

  it("counts for names without a schema", async () => {
    const scripts = SCHEMA_SWITCHES.flatMap((change) => Object.entries(USES).flatMap(([use, write]) => [[bare, app], [app, bare], [bare, bare]].map(([defined, used]) => {
      const others = `${define("other.users", "other_id")}\n${define("public.users", "public_id")}\n`;
      return {
        title: `${change.replaceAll("\n", " ")} ${use}, ${defined === app ? "defined with its schema" : used === app ? "used with its schema" : "without a schema"}`,
        script: `${others}${change}\n${define(defined.users, "user_id")}\n${write(used)}`,
        meaning: `${others}${define(app.users, "user_id")}\n${write(app)}`,
      };
    })));
    expectAtLeast(400, "scripts", scripts.length);
    await expectOnlyKnown("context-schema", scripts.flatMap(({ title, script, meaning }) => report(title, compareDiagrams(meaning, script))));
  });

  it("is public again after a reset", async () => {
    const scripts = SCHEMA_RESETS.flatMap((reset) => Object.entries(USES).flatMap(([use, write]) => [names("public."), bare].map((used) => ({
      title: `${reset} ${use}${used === bare ? "" : " with its schema"}`,
      script: `set search_path to app;\n${define("users", "app_id")}\n${reset}\n${define("users", "user_id")}\n${write(used)}`,
      meaning: `${define("app.users", "app_id")}\n${define("public.users", "user_id")}\n${write(names("public."))}`,
    }))));
    await expectOnlyKnown("context-schema-reset", scripts.flatMap(({ title, script, meaning }) => report(title, compareDiagrams(meaning, script))));
  });

  it("does not matter if only the first part of three is different", async () => {
    const scripts = Object.entries(USES).flatMap(([use, write]) => ["", "app.", "shop.app.", "[shop].[app].", "`shop`.`app`.", "\"shop\".\"app\"."].map((used) => ({
      title: `${use} of ${used}users`,
      script: `${define("shop.other.users", "other_id")}\nuse app;\n${define("shop.app.users", "user_id")}\n${write(names(used))}`,
      meaning: `${define("other.users", "other_id")}\n${define(app.users, "user_id")}\n${write(app)}`,
    })));
    await expectOnlyKnown("context-schema-parts", scripts.flatMap(({ title, script, meaning }) => report(title, compareDiagrams(meaning, script))));
  });

  it("is not guessed if several schemas have the table", async () => {
    const found = Object.entries(USES).flatMap(([use, write]) => {
      const start = `${define("one.users", "user_id")}\n${define("two.users", "user_id")}\n`;
      const [with_, without] = [start + write(bare), start].map(readSQL);
      const isSilent = with_.messages.length <= without.messages.length;
      return isSilent ? [`${use}: not a word about it`] : [];
    });
    await expectOnlyKnown("context-schema-several", found);
  });
});
