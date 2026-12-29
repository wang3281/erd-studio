import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { DiffPreviewModal } from "../DiffPreviewModal";
import { toggleId } from "../diffPreviewState";
import { diffSchema, type EntityDiff, type RelationDiff, type SchemaDiff } from "../../core/merge";
import { createColumn, createEntity, createRelation, createSchema } from "../../core/model/factory";
import type { Relation } from "../../core/model/types";

function buildDiff(): SchemaDiff {
  const addedEntity = createEntity({
    name: "invoices",
    columns: [createColumn({ name: "id", type: "BIGINT", nullable: false, isPrimaryKey: true })],
  });
  const modifiedCurrent = createEntity({
    name: "users",
    columns: [createColumn({ name: "email", type: "VARCHAR(255)", nullable: false })],
  });
  const modifiedIncoming = {
    ...modifiedCurrent,
    columns: [createColumn({ name: "email", type: "TEXT", nullable: false })],
  };
  const leftOutEntity = createEntity({
    name: "orders",
    columns: [createColumn({ name: "id", type: "BIGINT", nullable: false, isPrimaryKey: true })],
  });

  const entities: EntityDiff[] = [
    {
      kind: "added",
      key: "invoices",
      displayName: "invoices",
      incomingEntity: addedEntity,
      columns: [{ kind: "added", incoming: addedEntity.columns[0] }],
    },
    {
      kind: "modified",
      key: "users",
      displayName: "users",
      currentEntity: modifiedCurrent,
      incomingEntity: modifiedIncoming,
      columns: [{
        kind: "modified",
        current: modifiedCurrent.columns[0],
        incoming: modifiedIncoming.columns[0],
        changedFields: ["type"],
      }],
    },
  ];
  const ends = {
    sourceEntityId: "payments", sourceColumnId: "order_id", targetEntityId: "orders", targetColumnId: "id",
    cardinality: "N:1" as const, source: "ddl" as const,
  };
  const relations: RelationDiff[] = [
    { kind: "added", key: "invoices.user_id->users.id|N:1" },
    { kind: "removed", key: "orders.user_id->users.id|N:1" },
    {
      kind: "modified",
      key: "payments.order_id->orders.id|N:1",
      currentRelation: createRelation({ ...ends, onDelete: "CASCADE" }),
      incomingRelation: createRelation({ ...ends, onUpdate: "SET NULL" }),
    },
  ];

  return {
    mode: "partial",
    entities,
    leftOut: [leftOutEntity],
    relations,
    warnings: ["Duplicate table in DDL: \"users\" - only the first occurrence is used."],
    stats: {
      entitiesAdded: 1,
      entitiesModified: 1,
      entitiesRemoved: 0,
      entitiesUnchanged: 0,
      relationsAdded: 1,
      relationsModified: 1,
      relationsRemoved: 1,
      relationsUnchanged: 0,
    },
  };
}

function renderPreview(diff: SchemaDiff, { schemas = [createSchema({ name: "Current" }), createSchema({ name: "Incoming" })], hasSkippedParts = false } = {}) {
  return renderToStaticMarkup(
    <DiffPreviewModal
      current={schemas[0]}
      incoming={schemas[1]}
      diff={diff}
      hasSkippedParts={hasSkippedParts}
      onCancel={vi.fn()}
      onBack={vi.fn()}
      onApply={vi.fn()}
    />,
  );
}

describe("DiffPreviewModal", () => {
  it("renders section counts and the tables that the DDL leaves out", () => {
    const html = renderPreview(buildDiff());

    expect(html).toContain("Smart Merge");
    expect(html).toContain("Added (1)");
    expect(html).toContain("Modified (1)");
    expect(html).toMatch(/Relations \(\+1 \/ ~1 \/ .1\)/);
    expect(html).toContain("~ payments.order_id-&gt;orders.id  N:1");
    expect(html).toContain("ON DELETE CASCADE → ON UPDATE SET NULL");
    expect(html).toContain("<strong>0</strong> removed");
    expect(html).toContain("<strong>1</strong> not in this DDL, kept");
    expect(html).toContain("Not in this DDL (1)");
    expect(html).toContain('aria-label="Delete orders"');
    expect(html).not.toContain("checked");
    expect(html).toMatch(/<button type="button" class="btn-primary">Apply Smart Merge/);
  });

  it("names the manual relations that go with a removed column", () => {
    const users = createEntity({ name: "users", columns: [createColumn({ name: "id", type: "BIGINT" })] });
    const orders = createEntity({ name: "orders", columns: [createColumn({ name: "user_id", type: "BIGINT" })] });
    const current = {
      ...createSchema({ name: "Current" }),
      entities: [users, orders],
      relations: [createRelation({
        sourceEntityId: orders.id, sourceColumnId: orders.columns[0].id,
        targetEntityId: users.id, targetColumnId: users.columns[0].id,
        cardinality: "N:1", source: "manual",
      })],
    };
    const render = (columns: typeof orders.columns) => {
      const incoming = { ...current, entities: [{ ...orders, columns }], relations: [] };
      return renderPreview(diffSchema(current, incoming, { mode: "partial" }), { schemas: [current, incoming] });
    };

    const lost = render([createColumn({ name: "id", type: "BIGINT" })]);
    expect(lost).toContain("Manual or suggested relations that will be removed (1)");
    expect(lost).toContain("− orders.user_id-&gt;users.id  N:1");
    expect(lost).toContain("will be preserved, except for the relations listed first.");

    const kept = render([createColumn({ name: "user_id", type: "INT" })]);
    expect(kept).toContain("will be preserved.");
    expect(kept).not.toContain("that will be removed");
  });

  it("says that nothing changes and has nothing to apply until a table is chosen", () => {
    const users = createEntity({ name: "users", columns: [createColumn({ name: "id", type: "BIGINT" })] });
    const orders = createEntity({ name: "orders", columns: [createColumn({ name: "id", type: "BIGINT" })] });
    const current = { ...createSchema({ name: "Current" }), entities: [users, orders] };
    const incoming = { ...current, entities: [users] };
    const diff = diffSchema(current, incoming, { mode: "partial", createdEntityKeys: new Set(["users"]) });

    const html = renderPreview(diff, { schemas: [current, incoming] });
    expect(html).toContain("The tables in this DDL already match the diagram.");
    expect(html).toContain("Not in this DDL (1)");
    expect(html).toMatch(/<button type="button" class="btn-primary" disabled="">Apply Smart Merge/);

    const skipped = renderPreview(diff, { schemas: [current, incoming], hasSkippedParts: true });
    expect(skipped).toContain("The DDL changes nothing, but parts of it were skipped. Go back to see them.");
    expect(skipped).not.toContain("already match");

    const warned = renderPreview({ ...diff, warnings: ["ALTER TABLE x: skipped"] }, { schemas: [current, incoming] });
    expect(warned).toContain("The DDL changes nothing, but parts of it were skipped. See the warnings below.");
  });

  it("shows that a foreign key in the DDL confirms a suggested relation", () => {
    const ends = {
      sourceEntityId: "o", sourceColumnId: "u", targetEntityId: "u", targetColumnId: "id", cardinality: "N:1" as const,
    };
    const html = renderPreview({
      ...buildDiff(),
      relations: [{
        kind: "modified",
        key: "orders.user_id->users.id|N:1",
        currentRelation: createRelation({ ...ends, source: "inferred" }),
        incomingRelation: createRelation({ ...ends, source: "ddl", onDelete: "CASCADE" }),
      }],
    });
    expect(html).toContain("suggested → in the DDL, ON DELETE CASCADE");
  });

  it("shows that a 1:1 relation gets turned", () => {
    const relation = (source: "manual" | "ai" | "ddl", onDelete?: "CASCADE") => createRelation({
      sourceEntityId: "u", sourceColumnId: "id", targetEntityId: "p", targetColumnId: "id", cardinality: "1:1", source, onDelete,
    });
    const text = (currentRelation: Relation, incomingRelation: Relation) => {
      const html = renderPreview({
        ...buildDiff(),
        relations: [{ kind: "modified", key: "u.id->p.id|1:1", currentRelation, incomingRelation, isReversed: true }],
      });
      return /~ u\.id-&gt;p\.id {2}1:1<\/span><span class="diff-row-meta">([^<]*)</.exec(html)?.[1];
    };
    expect(text(relation("manual"), relation("ddl"))).toBe("turned to the direction in the DDL");
    expect(text(relation("manual"), relation("ddl", "CASCADE"))).toBe("turned to the direction in the DDL; no action set → ON DELETE CASCADE");
    expect(text(relation("ai"), relation("ddl"))).toBe("turned to the direction in the DDL; suggested → in the DDL, no action set");
  });

  it("toggles ids without mutating the previous selection", () => {
    const initial = new Set(["orders"]);
    const removed = toggleId(initial, "orders");
    const added = toggleId(removed, "users");

    expect(initial.has("orders")).toBe(true);
    expect(removed.has("orders")).toBe(false);
    expect(added.has("users")).toBe(true);
  });

  it("replaces every relation-key delimiter before rendering", () => {
    const html = renderPreview({
      ...buildDiff(),
      relations: [{ kind: "added", key: "invoices.user|region->users.id|N:1" }],
    });

    expect(html).toContain("invoices.user  region-&gt;users.id  N:1");
    expect(html).not.toContain("invoices.user  region-&gt;users.id|N:1");
  });
});
