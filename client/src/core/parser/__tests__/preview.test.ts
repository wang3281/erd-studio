import { describe, expect, it, vi } from "vitest";
import { canApplyDDLImport } from "../../../components/ddlImportState";
import { parseDDL } from "../index";
import { previewDDL, type DDLPreview } from "../preview";

const TABLES = "CREATE TABLE users (id INT PRIMARY KEY);\nCREATE TABLE orders (id INT, user_id INT REFERENCES users(id));\n";

describe("previewDDL", () => {
  it("lists the first 100 warnings and counts all of them", () => {
    const ddl = TABLES + "INSERT INTO users VALUES (1);\n".repeat(250);
    const all = parseDDL(ddl).warnings;
    const preview = previewDDL(ddl);

    expect(all).toHaveLength(250);
    expect(preview.warnings).toEqual(all.slice(0, 100));
    expect(preview.warningCount).toBe(250);
    expect(canApplyDDLImport(true, preview)).toBe(true);
  });

  it("still blocks the import when there are more errors than it lists", () => {
    const preview = previewDDL(TABLES + "CREATE TABLE (;\n".repeat(150));

    expect(preview.errors).toHaveLength(100);
    expect(preview.errorCount).toBeGreaterThan(100);
    expect(canApplyDDLImport(true, preview)).toBe(false);
  });
});

describe("parse worker", () => {
  it("answers with the same schema as the page, under ids that the page cannot make", async () => {
    // Each side has its own copy of the modules, with a counter that starts at 1, in the same millisecond.
    vi.useFakeTimers({ now: 0 });
    vi.resetModules();
    const page = (await import("../preview")).previewDDL(TABLES);
    vi.resetModules();
    const scope = { onmessage: null as ((event: { data: string }) => void) | null, postMessage: vi.fn() };
    vi.stubGlobal("self", scope);
    await import("../parse.worker");
    scope.onmessage!({ data: TABLES });
    vi.unstubAllGlobals();
    vi.useRealTimers();

    const worker = structuredClone(scope.postMessage.mock.calls[0][0]) as DDLPreview;
    const idsOf = ({ schema }: DDLPreview) => [
      ...schema.entities.flatMap((entity) => [entity.id, ...entity.columns.map(({ id }) => id)]),
      ...schema.relations.map(({ id }) => id),
    ];
    const pageIds = idsOf(page);
    const workerIds = idsOf(worker);
    expect(workerIds.filter((id) => pageIds.includes(id))).toEqual([]);
    // As short as those of the page, and in the order of time, because the canvas sorts lines by id.
    expect(workerIds).toEqual(pageIds.map((id) => id.replace("-", "w")));

    const pageIdOf = new Map(workerIds.map((id, i) => [id, pageIds[i]]));
    const renamed = JSON.stringify(worker, (_, value) => pageIdOf.get(value) ?? value);
    expect(JSON.parse(renamed)).toEqual(JSON.parse(JSON.stringify(page)));
  });
});
