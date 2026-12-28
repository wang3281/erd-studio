import { getDefaultWithoutOnUpdate } from "./ddl";
import { dropSettledGuesses, isGuess } from "../model/graph";
import type { Cardinality, Column, Entity, ERDSchema, ReferentialActions } from "../model/types";

function normalizeDbmlSingleLine(text: string): string {
  return text
    .replace(/[\r\n\t\u2028\u2029]+/g, " ")
    .replace(/\p{Cc}/gu, "");
}

// DBML (dbdiagram.io) identifiers may be quoted when they contain characters
// outside the bare-identifier grammar.
function dbmlIdentifier(name: string): string {
  const cleaned = normalizeDbmlSingleLine(name);
  const safeName = cleaned.trim().length > 0 ? cleaned : "unnamed";
  if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(safeName)) return safeName;
  return `"${safeName.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function escapeNote(text: string): string {
  return text
    .replace(/\\/g, "\\\\")
    .replace(/'/g, "\\'")
    .replace(/\r\n|\r|\n|\u2028|\u2029/g, "\\n")
    .replace(/\t/g, " ")
    .replace(/\p{Cc}/gu, "");
}

function sanitizeDbmlDefault(rawDefault: string): string | null {
  // Strip backticks (for raw-backtick parsers such as @dbml/parse) and escape
  // backslashes (for parsers that interpret \\ and \` inside backtick expressions)
  // after collapsing newlines and stripping control characters.
  const cleaned = normalizeDbmlSingleLine(rawDefault)
    .replace(/`/g, "")
    .trim()
    .replace(/\\/g, "\\\\");
  return cleaned.length > 0 ? cleaned : null;
}

const SAFE_UNQUOTED_DBML_TYPE_RE =
  /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)?(?:\([A-Za-z0-9_]+(?:,[A-Za-z0-9_]+)*\))?$/;

function dbmlType(rawType: string): string {
  const cleaned = normalizeDbmlSingleLine(rawType).trim();
  if (cleaned.length === 0) return "unknown";
  if (SAFE_UNQUOTED_DBML_TYPE_RE.test(cleaned)) return cleaned;
  return `"${cleaned.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function columnLine(col: Column): string {
  const settings: string[] = [];
  if (col.isPrimaryKey) settings.push("pk");
  if (col.isAutoIncrement) settings.push("increment");
  if (!col.nullable && !col.isPrimaryKey) settings.push("not null");
  if (col.isUnique && !col.isPrimaryKey) settings.push("unique");
  // DBML has no ON UPDATE for a column.
  const defaultValue = getDefaultWithoutOnUpdate(col);
  if (defaultValue !== undefined && defaultValue !== "") {
    const safeDefault = sanitizeDbmlDefault(defaultValue);
    if (safeDefault !== null) {
      settings.push(`default: \`${safeDefault}\``);
    }
  }
  if (col.comment) settings.push(`note: '${escapeNote(col.comment)}'`);
  const base = `  ${dbmlIdentifier(col.name)} ${dbmlType(col.type)}`;
  return settings.length > 0 ? `${base} [${settings.join(", ")}]` : base;
}

// source:target cardinality → DBML ref operator (left = source, right = target).
function refOperator(cardinality: Cardinality): string {
  switch (cardinality) {
    case "1:1":
      return "-";
    case "1:N":
      return "<";
    case "N:1":
      return ">";
    case "N:M":
      return "<>";
  }
}

function refSettings({ onDelete, onUpdate }: ReferentialActions): string {
  const settings = [
    ...(onDelete ? [`delete: ${onDelete.toLowerCase()}`] : []),
    ...(onUpdate ? [`update: ${onUpdate.toLowerCase()}`] : []),
  ];
  return settings.length > 0 ? ` [${settings.join(", ")}]` : "";
}

export function generateDBML(schema: ERDSchema): string {
  const blocks: string[] = [];

  for (const entity of schema.entities) {
    const lines = [`Table ${dbmlIdentifier(entity.name)} {`];
    for (const col of entity.columns) {
      lines.push(columnLine(col));
    }
    if (entity.comment) {
      lines.push(`  Note: '${escapeNote(entity.comment)}'`);
    }
    lines.push("}");
    blocks.push(lines.join("\n"));
  }

  const entityById = new Map<string, Entity>(schema.entities.map((e) => [e.id, e]));
  const refs: string[] = [];
  let guesses = "";
  for (const rel of dropSettledGuesses(schema.relations)) {
    const src = entityById.get(rel.sourceEntityId);
    const tgt = entityById.get(rel.targetEntityId);
    if (!src || !tgt) continue;
    const srcCol = src.columns.find((c) => c.id === rel.sourceColumnId);
    const tgtCol = tgt.columns.find((c) => c.id === rel.targetColumnId);
    if (!srcCol || !tgtCol) continue;
    const source = `${dbmlIdentifier(src.name)}.${dbmlIdentifier(srcCol.name)}`;
    const target = `${dbmlIdentifier(tgt.name)}.${dbmlIdentifier(tgtCol.name)}`;
    // A guess is N:1, so its source is the child.
    if (isGuess(rel)) guesses += `// Inferred ref (based on matching column name) left out: ${source} and ${target}\n`;
    else refs.push(`Ref: ${source} ${refOperator(rel.cardinality)} ${target}${refSettings(rel)}`);
  }

  return [...blocks, ...refs].join("\n\n") + "\n" + guesses;
}
