import { expect } from "vitest";

type Args = Record<string, unknown>;
export interface Schema {
  type: string;
  properties?: Record<string, Schema>;
  required?: string[];
  additionalProperties?: boolean;
  items?: Schema;
  enum?: unknown[];
  minLength?: number;
  maxLength?: number;
  minItems?: number;
  maxItems?: number;
  minimum?: number;
  maximum?: number;
}

/** Look even in parts of a schema that our examples do not use. */
export function checkSchema(value: unknown, path: string): void {
  if (!value || typeof value !== "object") return;
  for (const [key, child] of Object.entries(value)) {
    expect(["anyOf", "oneOf", "allOf", "$ref"], path).not.toContain(key);
    if (key === "enum") {
      expect(child, path).not.toHaveLength(0);
      expect(child, path).not.toContain("");
    }
    checkSchema(child, path + "." + key);
  }
}

/** Change one field, starting with an example the tool takes. */
function* changes(schema: Schema, example: unknown, path: string): Generator<[string, unknown]> {
  yield [path + " wrong type", schema.type === "string" ? false : "wrong"];
  if (schema.enum) yield [path + " outside enum", "unknown value"];
  if (schema.minLength) yield [path + " too short", ""];
  if (schema.minLength && schema.type === "string") yield [path + " blank", "  "];
  if (schema.maxLength !== undefined) yield [path + " too long", "x".repeat(schema.maxLength + 1)];
  if (schema.minimum !== undefined) yield [path + " too small", schema.minimum - 1];
  if (schema.maximum !== undefined) yield [path + " too large", schema.maximum + 1];
  if (schema.type === "integer") yield [path + " fraction", 0.5];
  if (schema.type === "object" && example) yield* invalidArgs(schema, example as Args, path);
  if (schema.items && Array.isArray(example)) {
    if (schema.minItems) yield [path + " too few", []];
    if (schema.maxItems !== undefined) yield [path + " too many", Array(schema.maxItems + 1).fill(example[0])];
    for (const [why, item] of changes(schema.items, example[0], path + "[0]")) yield [why, [item, ...example.slice(1)]];
  }
}

export function* invalidArgs(schema: Schema, example: Args, path: string): Generator<[string, Args]> {
  for (const field of schema.required ?? []) {
    expect(example, path).toHaveProperty(field);
    const copy = { ...example };
    delete copy[field];
    yield [path + " missing " + field, copy];
  }
  if (schema.additionalProperties === false) yield [path + " unknown field", { ...example, unlisted: true }];
  for (const [key, field] of Object.entries(schema.properties ?? {})) {
    for (const [why, value] of changes(field, example[key], path + "." + key)) yield [why, { ...example, [key]: value }];
  }
}
