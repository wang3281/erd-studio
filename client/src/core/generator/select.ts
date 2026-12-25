import type { Entity } from "../model/types";
import { normalizeSingleLineText, quoteIdentifier, type SQLDialect } from "./ddl";

const DEFAULT_ROW_LIMIT = 100;

/**
 * SELECT template listing every column, with logical names as trailing
 * comments. Names and comments come from imported DDL or JSON, so identifiers
 * are quoted and comments are collapsed to one line before they are written.
 */
export function generateSelectTemplate(entity: Entity, dialect: SQLDialect = "postgresql"): string {
  const comment = (text: string | undefined) => {
    const clean = text ? normalizeSingleLineText(text).trim() : "";
    return clean ? `-- ${clean}` : "";
  };
  const names = entity.columns.map((column) => quoteIdentifier(column.name, dialect));
  const width = Math.max(0, ...names.map((name) => name.length + 1));

  const lines: string[] = [];
  const title = comment(entity.comment);
  if (title) lines.push(title);
  lines.push("SELECT");
  if (names.length === 0) {
    lines.push("  *");
  } else {
    names.forEach((name, index) => {
      const cell = index < names.length - 1 ? `${name},` : name;
      const note = comment(entity.columns[index].comment);
      lines.push(note ? `  ${cell.padEnd(width)} ${note}` : `  ${cell}`);
    });
  }
  lines.push(`FROM ${quoteIdentifier(entity.name, dialect)}`);
  lines.push(`LIMIT ${DEFAULT_ROW_LIMIT};`);
  return `${lines.join("\n")}\n`;
}
