import { readFileSync } from "node:fs";
import { mapToEnd } from "../lib/ends";
import { readSQL } from "../product/sql";

/** A script of another database, and one for PostgreSQL or MySQL that means the same. */
export interface OtherScript {
  section: string;
  script: string;
  meaning: string;
  /** What ends a statement in the script. */
  end: string;
}

/** The tables that the scripts refer to. */
export const FRAME = ["create table parent (id int primary key, code varchar(20))", "create table t2 (id int primary key)"];

export function readPairs(): OtherScript[] {
  const text = readFileSync(new URL("manual/others.txt", import.meta.url), "utf8");
  const pairs = text.split(/^# /m).slice(1).flatMap((part) => {
    const [section, ...lines] = part.split("\n");
    return lines.filter((line) => !line.startsWith("-- ")).join("\n").trim().split("\n\n").map((entry) => {
      const [script, meaning] = entry.split("\n=> ");
      return { section, script, meaning, end: section === "sqlserver" ? "\ngo\n" : ";\n" };
    });
  });
  mapToEnd(pairs.map(({ script }) => script), readSQL);
  return pairs;
}
