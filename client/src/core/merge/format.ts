import type { Relation } from "../model/types";
import { isSuggestion } from "../model/graph";
import type { RelationDiff } from "./types";

function formatActions(relation: Relation | undefined): string {
  const parts = [
    ...(relation?.onDelete ? [`ON DELETE ${relation.onDelete}`] : []),
    ...(relation?.onUpdate ? [`ON UPDATE ${relation.onUpdate}`] : []),
  ];
  return parts.join(" ") || "no action set";
}

/** A suggestion becomes a foreign key when the DDL has it. */
export function formatRelationChange({ currentRelation, incomingRelation, isReversed }: RelationDiff): string {
  const before = formatActions(currentRelation);
  const after = formatActions(incomingRelation);
  const parts = isReversed ? ["turned to the direction in the DDL"] : [];
  if (currentRelation && isSuggestion(currentRelation)) parts.push(`suggested → in the DDL, ${after}`);
  else if (before !== after) parts.push(`${before} → ${after}`);
  return parts.join("; ");
}

export function formatRelKey(key: string): string {
  // key shape: src.col->tgt.col|cardinality
  return key.replaceAll("|", "  ");
}
