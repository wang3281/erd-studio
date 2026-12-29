import { dropSettledGuesses, isGuess } from "../model/graph";
import type { Cardinality, Column, Entity, ERDSchema } from "../model/types";

// Mermaid erDiagram identifiers must be alphanumeric/underscore; anything else
// is replaced so the diagram still renders (e.g. on GitHub). Empty or
// all-underscore results fall back to a stable placeholder.
function safeIdentifier(name: string): string {
  const cleaned = name
    .replace(/[\r\n\t\u2028\u2029]+/g, "_")
    .replace(/\p{Cc}/gu, "")
    .trim()
    .replace(/[^A-Za-z0-9_]/g, "_");
  if (cleaned.length === 0 || /^_+$/.test(cleaned)) {
    return "unnamed";
  }
  if (/^[0-9]/.test(cleaned)) {
    return `_${cleaned}`;
  }
  return cleaned;
}

const RESERVED_MERMAID_ENTITY_KEYWORDS = new Set([
  "erdiagram",
  "accdescr",
  "acctitle",
  "style",
  "classdef",
  "class",
  "subgraph",
  "end",
  "direction",
  "click",
  "link",
  "call",
  "one",
  "many",
  "to",
]);

function safeEntityIdentifier(name: string): string {
  const id = safeIdentifier(name);
  return RESERVED_MERMAID_ENTITY_KEYWORDS.has(id.toLowerCase()) ? `_${id}` : id;
}

function buildEntityIdentifierMap(entities: Entity[]): Map<string, string> {
  const bases = entities.map((e) => safeEntityIdentifier(e.name));
  // Reserve every entity's natural base name so a colliding entity's `_2` suffix
  // never steals an existing ASCII entity's natural name (e.g. `a`, `a `, `a_2`).
  const reserved = new Set<string>(bases);
  const used = new Set<string>();
  const nextSuffix = new Map<string, number>();
  const map = new Map<string, string>();

  for (let i = 0; i < entities.length; i++) {
    const base = bases[i];
    let candidate = base;
    if (used.has(candidate)) {
      let suffix = nextSuffix.get(base) ?? 2;
      while (used.has(`${base}_${suffix}`) || reserved.has(`${base}_${suffix}`)) {
        suffix++;
      }
      candidate = `${base}_${suffix}`;
      nextSuffix.set(base, suffix + 1);
    }
    used.add(candidate);
    map.set(entities[i].id, candidate);
  }
  return map;
}

// Attribute types render as a single safe token; whitespace, control chars,
// quotes, braces, and directive characters are neutralized.
function safeType(type: string): string {
  const cleaned = type
    .replace(/[\r\n\t\u2028\u2029]+/g, " ")
    .replace(/\p{Cc}/gu, "")
    .trim()
    .replace(/\s+/g, "_")
    .replace(/[^A-Za-z0-9_(),.-]/g, "_")
    .replace(/-{2,}/g, "_");
  if (cleaned.length === 0 || !/[A-Za-z0-9]/.test(cleaned)) {
    return "unknown";
  }
  return /^[A-Za-z_]/.test(cleaned) ? cleaned : `_${cleaned}`;
}

function sanitizeMermaidText(text: string): string {
  return text
    .replace(/[\r\n\t\u2028\u2029]+/g, " ")
    .replace(/\p{Cc}/gu, "")
    .replace(/"/g, "'")
    .replace(/%{2,}/g, "%")
    .replace(/(direction)\s+(TB|BT|RL|LR)/gi, "$1_$2")
    .trim();
}

function attributeLine(col: Column): string {
  const keys: string[] = [];
  if (col.isPrimaryKey) keys.push("PK");
  if (col.isForeignKey) keys.push("FK");
  if (col.isUnique && !col.isPrimaryKey) keys.push("UK");
  const parts = [`    ${safeType(col.type)}`, safeIdentifier(col.name)];
  if (keys.length > 0) parts.push(keys.join(","));
  if (col.comment) {
    const safeComment = sanitizeMermaidText(col.comment);
    if (safeComment.length > 0) parts.push(`"${safeComment}"`);
  }
  return parts.join(" ");
}

// source:target cardinality → mermaid crow's-foot (source side, then target side).
function relationSymbol(cardinality: Cardinality): string {
  const [srcSide, tgtSide] = cardinality.split(":");
  // "1" is the one side; anything else ("N", or "M" in N:M) is a many side.
  const left = srcSide === "1" ? "||" : "}o";
  const right = tgtSide === "1" ? "||" : "o{";
  return `${left}--${right}`;
}

export function generateMermaid(schema: ERDSchema): string {
  const lines: string[] = ["erDiagram"];
  const entityIdMap = buildEntityIdentifierMap(schema.entities);

  for (const entity of schema.entities) {
    const entityId = entityIdMap.get(entity.id) ?? safeEntityIdentifier(entity.name);
    lines.push(`  ${entityId} {`);
    for (const col of entity.columns) {
      lines.push(attributeLine(col));
    }
    lines.push("  }");
  }

  const entityById = new Map<string, Entity>(schema.entities.map((e) => [e.id, e]));
  let guesses = "";
  for (const rel of dropSettledGuesses(schema.relations)) {
    const src = entityById.get(rel.sourceEntityId);
    const tgt = entityById.get(rel.targetEntityId);
    if (!src || !tgt) continue;
    const srcId = entityIdMap.get(src.id) ?? safeEntityIdentifier(src.name);
    const tgtId = entityIdMap.get(tgt.id) ?? safeEntityIdentifier(tgt.name);
    const srcCol = src.columns.find((c) => c.id === rel.sourceColumnId);
    if (isGuess(rel)) {
      // A guess is N:1, so its source is the child.
      const tgtCol = tgt.columns.find((c) => c.id === rel.targetColumnId);
      if (srcCol && tgtCol) {
        guesses += `%% Inferred relation (based on matching column name) left out: ${srcId}.${safeIdentifier(srcCol.name)} and ${tgtId}.${safeIdentifier(tgtCol.name)}\n`;
      }
      continue;
    }
    const rawLabel = rel.name || (srcCol ? srcCol.name : "relates");
    const safeLabel = sanitizeMermaidText(rawLabel) || "relates";
    lines.push(
      `  ${srcId} ${relationSymbol(rel.cardinality)} ${tgtId} : "${safeLabel}"`,
    );
  }

  return lines.join("\n") + "\n" + guesses;
}
