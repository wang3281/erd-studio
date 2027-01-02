import { parseDDL } from "../../parser/index";
import { describe, it, expect, beforeEach, vi } from "vitest";
import {
  saveProject,
  loadProject,
  checkProject,
  listProjects,
  deleteProject,
  exportToJSON,
  getSizeProblem,
  importFromJSON,
  importFromJSONFile,
  MAX_IMPORT_FILE_BYTES,
  StorageAuthError,
  StorageConflictError,
  StorageSizeError,
} from "../index";
import { createColumn, createEntity, createRelation, createSchema } from "../../model/factory";
import { generateDDL } from "../../generator/ddl";
import { generateDBML } from "../../generator/dbml";
import { generateMermaid } from "../../generator/mermaid";
import type { ERDSchema } from "../../model/types";

const store: Record<string, string> = {};
let projects: Map<string, { schema: ERDSchema; updatedAt: string; version: number; uid?: string }>;
let clock: number;

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

function nextUpdatedAt(): string {
  clock += 1;
  return `t${clock}`;
}

function validatorFor(updatedAt: string, version: number): string {
  return `${updatedAt}:${version}`;
}

function parseExpectedUpdatedAt(init?: RequestInit): string | undefined {
  const headers = new Headers(init?.headers);
  const ifMatch = headers.get("If-Match");
  if (!ifMatch) return undefined;
  return ifMatch.startsWith('"') && ifMatch.endsWith('"') ? ifMatch.slice(1, -1) : ifMatch;
}

function isCreateOnly(init?: RequestInit): boolean {
  return new Headers(init?.headers).get("If-None-Match") === "*";
}

beforeEach(() => {
  Object.keys(store).forEach((k) => delete store[k]);
  projects = new Map();
  clock = 0;
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => store[key] ?? null,
    setItem: (key: string, value: string) => { store[key] = value; },
    removeItem: (key: string) => { delete store[key]; },
  });
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    if (path === "/api/projects" && (init?.method ?? "GET") === "GET") {
      return jsonResponse({
        projects: Array.from(projects.values()).map(({ schema, updatedAt, version }) => ({
          name: schema.name,
          updatedAt,
          version,
        })),
      });
    }

    const match = path.match(/^\/api\/projects\/(.+)$/);
    if (!match) return jsonResponse({ ok: false, error: "not found" }, 404);
    const name = decodeURIComponent(match[1]);
    const method = init?.method ?? "GET";

    if (method === "GET") {
      const project = projects.get(name);
      if (!project) return jsonResponse({ ok: false, error: "not found" }, 404);
      if (new Headers(init?.headers).get("If-None-Match") === `"${validatorFor(project.updatedAt, project.version)}"`) {
        return new Response(null, { status: 304 });
      }
      return jsonResponse(
        { schema: project.schema, updatedAt: project.updatedAt, version: project.version, uid: project.uid },
        200,
        { ETag: `"${validatorFor(project.updatedAt, project.version)}"` },
      );
    }

    if (method === "PUT") {
      const body = JSON.parse(String(init?.body ?? "{}")) as { schema?: ERDSchema; expectedUpdatedAt?: string };
      const schema = body.schema;
      if (!schema) return jsonResponse({ ok: false, error: "schema required" }, 400);
      const expectedValidator = parseExpectedUpdatedAt(init) ?? body.expectedUpdatedAt;
      const current = projects.get(name);
      const currentValidator = current ? validatorFor(current.updatedAt, current.version) : undefined;
      if (isCreateOnly(init) && current) {
        return jsonResponse({
          ok: false,
          error: "project already exists",
          currentUpdatedAt: current.updatedAt,
          currentVersion: current.version,
        }, 409);
      }
      if (expectedValidator !== undefined && currentValidator !== expectedValidator) {
        return jsonResponse({
          ok: false,
          error: "project was modified by another editor",
          currentUpdatedAt: current?.updatedAt ?? null,
          currentVersion: current?.version ?? null,
        }, 409);
      }
      const updatedAt = nextUpdatedAt();
      const version = (current?.version ?? 0) + 1;
      projects.set(name, { schema, updatedAt, version });
      return jsonResponse({ ok: true, updatedAt, version }, 200, { ETag: `"${validatorFor(updatedAt, version)}"` });
    }

    if (method === "DELETE") {
      const current = projects.get(name);
      if (!current) return jsonResponse({ ok: false, error: "not found" }, 404);
      const expectedValidator = parseExpectedUpdatedAt(init);
      if (expectedValidator !== "*" && expectedValidator !== validatorFor(current.updatedAt, current.version)) {
        return jsonResponse({
          ok: false,
          error: "project was modified by another editor",
          currentUpdatedAt: current.updatedAt,
          currentVersion: current.version,
        }, 409);
      }
      projects.delete(name);
      return jsonResponse({ ok: true });
    }

    return jsonResponse({ ok: false, error: "unsupported" }, 405);
  }));
});

describe("storage", () => {
  it("save + load", async () => {
    const schema = createSchema({ name: "test" });
    await saveProject(schema);
    const loaded = await loadProject(schema.name);
    expect(loaded).not.toBeNull();
    expect(loaded!.name).toBe("test");
  });

  it("does not overwrite an existing project that was not loaded into this session", async () => {
    const existing = createSchema({ name: "existing-unloaded" });
    projects.set(existing.name, { schema: existing, updatedAt: "external", version: 1 });

    const replacement = { ...existing, viewport: { x: 999, y: 0, zoom: 1 } };
    await expect(saveProject(replacement)).rejects.toBeInstanceOf(StorageConflictError);
    expect(projects.get(existing.name)?.schema.viewport.x).toBe(0);
  });

  it("listProjects", async () => {
    await saveProject(createSchema({ name: "p1" }));
    await saveProject(createSchema({ name: "p2" }));
    const list = await listProjects();
    expect(list).toHaveLength(2);
  });

  it("deleteProject", async () => {
    const schema = createSchema({ name: "del" });
    await saveProject(schema);
    await deleteProject("del");
    await expect(loadProject("del")).resolves.toBeNull();
  });

  it("loads an exact list validator before deleting an uncached project", async () => {
    const schema = createSchema({ name: "uncached-delete" });
    projects.set(schema.name, { schema, updatedAt: "listed", version: 4 });

    await deleteProject(schema.name);

    expect(projects.has(schema.name)).toBe(false);
  });

  it("does not delete a project changed after its list validator was cached", async () => {
    const schema = createSchema({ name: "delete-race" });
    projects.set(schema.name, { schema, updatedAt: "listed", version: 1 });
    await listProjects();
    projects.set(schema.name, {
      schema: { ...schema, viewport: { x: 200, y: 0, zoom: 1 } },
      updatedAt: "newer",
      version: 2,
    });

    await expect(deleteProject(schema.name)).rejects.toBeInstanceOf(StorageConflictError);
    expect(projects.has(schema.name)).toBe(true);
  });

  it("does not create a project again that was deleted here or elsewhere, unless it has to be new", async () => {
    const schema = createSchema({ name: "recreate" });
    await saveProject(schema);
    await deleteProject(schema.name);
    await expect(saveProject(schema)).rejects.toBeInstanceOf(StorageConflictError);
    await deleteProject(schema.name);
    await expect(loadProject(schema.name)).resolves.toBeNull();
    await expect(saveProject(schema)).rejects.toBeInstanceOf(StorageConflictError);
    expect(projects.size).toBe(0);

    await saveProject(schema, { createOnly: true });
    await saveProject(schema);
    expect(projects.get(schema.name)?.version).toBe(2);
  });

  it("does not take the page of a proxy for the end of a project", async () => {
    await saveProject(createSchema({ name: "del-proxy" }));
    for (const status of [200, 404]) {
      vi.mocked(fetch).mockResolvedValueOnce(new Response("<html></html>", { status }));
      await expect(deleteProject("del-proxy")).rejects.toThrow("Failed to delete project");
    }
    await deleteProject("del-proxy");
    expect(projects.size).toBe(0);
  });

  it("builds the next save on what is on the screen, not on what was only loaded", async () => {
    const schema = createSchema({ name: "cancelled" });
    await saveProject(schema);
    const theirs = { ...schema, viewport: { x: 9, y: 0, zoom: 1 } };
    projects.set(schema.name, { schema: theirs, updatedAt: "external", version: 2 });
    projects.set("other", { schema: createSchema({ name: "other" }), updatedAt: "external", version: 1 });
    await loadProject(schema.name, { isCurrent: () => false });
    await loadProject("other", { isCurrent: () => false });
    await expect(saveProject(schema)).rejects.toBeInstanceOf(StorageConflictError);

    await loadProject("other");
    await saveProject(schema, { createOnly: true, isCurrent: () => false }).catch(() => {});
    await saveProject({ ...schema, name: "copy" }, { createOnly: true, isCurrent: () => false });
    await saveProject({ ...schema, name: "other" });
    expect(projects.get("other")?.version).toBe(2);
    expect(projects.get(schema.name)?.schema).toBe(theirs);
  });

  it("does not count an answer without a version as saved, and keeps the version that it knows", async () => {
    const schema = createSchema({ name: "sign-in" });
    await saveProject(schema);
    vi.mocked(fetch).mockResolvedValueOnce(new Response("<html></html>", { status: 200, headers: { ETag: '"page"' } }));
    await expect(saveProject(schema)).rejects.toThrow("Failed to save project");
    await saveProject(schema);
    expect(projects.get(schema.name)?.version).toBe(2);
  });

  it("opens a project under the name that the server has for it", async () => {
    projects.set("copied", { schema: createSchema({ name: "original" }), updatedAt: "external", version: 1 });
    const opened = (await loadProject("copied"))!;
    expect(opened.name).toBe("copied");
    await saveProject(opened);
    expect([...projects.keys()]).toEqual(["copied"]);
    expect(projects.get("copied")?.version).toBe(2);
  });

  it("uses loaded updatedAt as If-Match and rejects stale saves", async () => {
    const schema = createSchema({ name: "conflict" });
    await saveProject(schema);
    const loaded = await loadProject(schema.name);
    expect(loaded).not.toBeNull();

    projects.set(schema.name, { schema: { ...schema, viewport: { x: 100, y: 0, zoom: 1 } }, updatedAt: "external", version: 2 });

    await expect(saveProject({ ...loaded!, viewport: { x: 1, y: 2, zoom: 1 } })).rejects.toBeInstanceOf(StorageConflictError);
    expect(projects.get(schema.name)?.schema.viewport.x).toBe(100);

    await expect(saveProject({ ...loaded!, viewport: { x: 2, y: 2, zoom: 1 } })).rejects.toBeInstanceOf(StorageConflictError);
    expect(projects.get(schema.name)?.schema.viewport.x).toBe(100);
  });

  describe("checkProject", () => {
    const saveElsewhere = (schema: ERDSchema, x: number) => {
      const version = projects.get(schema.name)!.version + 1;
      projects.set(schema.name, { schema: { ...schema, viewport: { x, y: 0, zoom: 1 } }, updatedAt: `external${version}`, version });
    };
    /** As the app does when the answer gets onto the screen. */
    const follow = async (isLost = false) => {
      const found = await checkProject({ isLost });
      if (found && found.kind !== "gone") found.attach();
      return found;
    };
    const put = (name: string, version: number, uid?: string) =>
      projects.set(name, { schema: createSchema({ name }), updatedAt: `u${version}${uid}`, version, uid });

    it("answers only what somebody else saved, once, and lets the next save build on it", async () => {
      const schema = createSchema({ name: "live" });
      await saveProject(schema);
      expect(await follow()).toBeNull();

      saveElsewhere(schema, 100);
      expect(await follow()).toMatchObject({ kind: "newer", schema: { viewport: { x: 100 } } });
      expect(await follow()).toBeNull();
      await saveProject({ ...schema, viewport: { x: 1, y: 0, zoom: 1 } });
      expect(projects.get("live")?.schema.viewport?.x).toBe(1);
    });

    it("lets no save build on an answer that was not used", async () => {
      const schema = createSchema({ name: "live-unused" });
      await saveProject(schema);
      saveElsewhere(schema, 100);
      expect(await checkProject({ isLost: false })).toMatchObject({ kind: "newer" });
      await expect(saveProject(schema)).rejects.toBeInstanceOf(StorageConflictError);
    });

    it("tells another project, or an older backup, from a newer version", async () => {
      const cases = [
        [["a", 5], ["a", 6], "newer"], [["a", 5], ["a", 5], "newer"], [["a", 5], ["a", 4], "replaced"],
        [["a", 5], ["b", 9], "replaced"], [["a", 5], [undefined, 6], "newer"],
        // A server that does not know uids.
        [[undefined, 5], [undefined, 6], "newer"], [[undefined, 5], [undefined, 1], "replaced"],
      ] as const;
      for (const [[uid, version], [theirUid, theirVersion], kind] of cases) {
        put("identity", version, uid);
        await loadProject("identity");
        projects.set("identity", { ...projects.get("identity")!, updatedAt: "later", version: theirVersion, uid: theirUid });
        expect(await checkProject({ isLost: false })).toMatchObject({ kind });
      }
    });

    it("knows the identity from a save too", async () => {
      vi.mocked(fetch).mockResolvedValueOnce(jsonResponse({ ok: true, updatedAt: "t", version: 1, uid: "a" }));
      await saveProject(createSchema({ name: "saved" }), { createOnly: true });
      put("saved", 2, "b");
      expect(await checkProject({ isLost: false })).toMatchObject({ kind: "replaced" });
    });

    it("says that a project is gone only if the server itself says so", async () => {
      const schema = createSchema({ name: "live-gone" });
      await saveProject(schema);
      for (const answer of [new Response("<html></html>", { status: 404 }), jsonResponse({ ok: false }, 404), jsonResponse({ error: "not found" }, 404), jsonResponse({ ok: false }, 401), new Response("", { status: 502 })]) {
        vi.mocked(fetch).mockResolvedValueOnce(answer);
        expect(await checkProject({ isLost: false })).toBeNull();
      }
      projects.delete(schema.name);
      expect(await checkProject({ isLost: false })).toEqual({ kind: "gone" });
    });

    it("finds a lost project again, also in the version that was known", async () => {
      put("lost", 3, "a");
      await loadProject("lost");
      const project = projects.get("lost")!;
      projects.delete("lost");
      expect(await checkProject({ isLost: true })).toEqual({ kind: "gone" });
      projects.set("lost", project);
      expect(await checkProject({ isLost: true })).toMatchObject({ kind: "back", schema: { name: "lost" } });
      put("lost", 1, "b");
      expect(await checkProject({ isLost: true })).toMatchObject({ kind: "replaced" });
    });

    it("leaves a refused or broken answer to the next save", async () => {
      const schema = createSchema({ name: "live-refused" });
      await saveProject(schema);
      const asked = vi.fn();
      vi.stubGlobal("window", { dispatchEvent: asked });
      const answer = vi.mocked(fetch);
      answer.mockResolvedValueOnce(jsonResponse({ ok: false }, 401));
      expect(await follow()).toBeNull();
      answer.mockResolvedValueOnce(jsonResponse({ schema: { version: 1 }, updatedAt: "x", version: 9 }));
      await expect(follow()).rejects.toThrow("Invalid project schema");
      expect(asked).not.toHaveBeenCalled();

      saveElsewhere(schema, 100);
      await expect(saveProject(schema)).rejects.toBeInstanceOf(StorageConflictError);
    });

    it("drops an answer that a save or another project has overtaken, also that it is gone", async () => {
      const schema = createSchema({ name: "live-late" });
      await saveProject(schema);
      projects.set("next", { schema: createSchema({ name: "next" }), updatedAt: "external", version: 1 });
      const late = [
        () => jsonResponse({ schema, updatedAt: "old", version: 1 }, 200, { ETag: '"old:1"' }),
        () => jsonResponse({ ok: false, error: "not found" }, 404),
      ];
      for (const overtake of [() => saveProject(schema), () => loadProject("next")]) {
        for (const answerLate of late) {
          await loadProject(schema.name);
          let answer: (response: Response) => void = () => {};
          vi.mocked(fetch).mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
          const found = checkProject({ isLost: false });
          await overtake();
          answer(answerLate());
          expect(await found).toBeNull();
        }
      }
    });

    it("does not wait for ever", async () => {
      const schema = createSchema({ name: "live-silent" });
      await saveProject(schema);
      const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(AbortSignal.abort(new Error("too late")));
      vi.mocked(fetch).mockImplementationOnce((_, init) => (init?.signal?.aborted ? Promise.reject(init.signal.reason) : new Promise(() => {})));
      await expect(follow()).rejects.toThrow("too late");
      timeout.mockRestore();
    });
  });

  it("exportToJSON + importFromJSON", () => {
    const schema = createSchema({ name: "exp" });
    const json = exportToJSON(schema);
    const result = importFromJSON(json);
    expect(result.schema.name).toBe("exp");
    expect(result.error).toBeNull();
  });

  it("importFromJSON drops relations with missing entity or column endpoints", () => {
    const sourceColumn = createColumn({ name: "source_id", type: "INT" });
    const targetColumn = createColumn({ name: "target_id", type: "INT" });
    const source = createEntity({ name: "source", columns: [sourceColumn] });
    const target = createEntity({ name: "target", columns: [targetColumn] });
    const schema = createSchema({ name: "relations" });
    schema.entities = [source, target];
    schema.relations = [
      createRelation({
        sourceEntityId: source.id,
        sourceColumnId: sourceColumn.id,
        targetEntityId: target.id,
        targetColumnId: targetColumn.id,
        cardinality: "N:1",
      }),
      createRelation({
        sourceEntityId: source.id,
        sourceColumnId: "missing-column",
        targetEntityId: "missing-entity",
        targetColumnId: targetColumn.id,
        cardinality: "N:1",
      }),
    ];

    const result = importFromJSON(JSON.stringify(schema));

    expect(result.error).toBeNull();
    expect(result.schema.relations).toHaveLength(1);
    expect(result.schema.relations[0].id).toBe(schema.relations[0].id);
  });

  it("importFromJSON keeps key order, actions and names without quotes, and drops what cannot be one", () => {
    const { schema } = parseDDL(`
      CREATE TABLE Users (a INT, userId INT, PRIMARY KEY (userId, a));
      CREATE TABLE orders (id INT REFERENCES Users (a) ON DELETE CASCADE ON UPDATE SET NULL);
    `);
    const reopened = importFromJSON(exportToJSON(schema)).schema!;
    expect(reopened.entities[0].unquotedName).toBe("Users");
    expect(reopened.entities[0].columns.map(({ unquotedName, primaryKeyPosition }) => [unquotedName, primaryKeyPosition]))
      .toEqual([[undefined, 2], ["userId", 1]]);
    expect(reopened.relations[0]).toMatchObject({ onDelete: "CASCADE", onUpdate: "SET NULL" });

    const tampered = JSON.parse(exportToJSON(schema));
    tampered.entities[0].unquotedName = "x; DROP TABLE users";
    tampered.entities[0].columns[0].primaryKeyPosition = 1.5;
    tampered.relations[0].onDelete = "CASCADE; DROP TABLE users";
    const cleaned = importFromJSON(JSON.stringify(tampered)).schema!;
    expect(cleaned.entities[0]).not.toHaveProperty("unquotedName");
    expect(cleaned.entities[0].columns[0]).not.toHaveProperty("primaryKeyPosition");
    expect(cleaned.relations[0]).not.toHaveProperty("onDelete");
  });

  it("importFromJSON keeps a guessed relation a guess, unless somebody has edited it", () => {
    const { schema } = parseDDL("CREATE TABLE users (user_id INT PRIMARY KEY); CREATE TABLE orders (id INT PRIMARY KEY, user_id INT);");
    expect(importFromJSON(exportToJSON(schema)).schema.relations).toMatchObject([{ source: "inferred" }]);

    schema.relations[0].onDelete = "CASCADE";
    const sql = generateDDL(importFromJSON(exportToJSON(schema)).schema, { dialect: "mysql" });
    expect(sql.match(/^ALTER TABLE .*/gm)).toEqual([
      "ALTER TABLE orders ADD CONSTRAINT fk_orders_user_id FOREIGN KEY (user_id) REFERENCES users (user_id) ON DELETE CASCADE;",
    ]);
    expect(sql).not.toContain("left out");
  });

  it("importFromJSON - invalid", () => {
    const result = importFromJSON("not json");
    expect(result.error).not.toBeNull();
  });

  it("rejects duplicate schema identities and malformed entity geometry", () => {
    const first = createEntity({ name: "first", columns: [createColumn({ name: "id", type: "INT" })] });
    const duplicateEntity = createEntity({ name: "second" });
    duplicateEntity.id = first.id;
    const duplicateColumn = createColumn({ name: "other", type: "INT" });
    duplicateColumn.id = first.columns[0].id;

    const duplicateEntities = createSchema({ name: "duplicate-entities" });
    duplicateEntities.entities = [first, duplicateEntity];
    const duplicateColumns = createSchema({ name: "duplicate-columns" });
    duplicateColumns.entities = [{ ...first, columns: [first.columns[0], duplicateColumn] }];
    const malformedGeometry = createSchema({ name: "bad-geometry" });
    malformedGeometry.entities = [{ ...first, width: -1 }];

    expect(importFromJSON(JSON.stringify(duplicateEntities)).error).toMatch(/duplicate entity id/i);
    expect(importFromJSON(JSON.stringify(duplicateColumns)).error).toMatch(/duplicate column id/i);
    expect(importFromJSON(JSON.stringify(malformedGeometry)).error).toMatch(/geometry/i);
  });

  it("rejects duplicate relation identities", () => {
    const source = createEntity({ name: "source", columns: [createColumn({ name: "target_id", type: "INT" })] });
    const target = createEntity({ name: "target", columns: [createColumn({ name: "id", type: "INT" })] });
    const relation = createRelation({
      sourceEntityId: source.id,
      sourceColumnId: source.columns[0].id,
      targetEntityId: target.id,
      targetColumnId: target.columns[0].id,
      cardinality: "N:1",
    });
    const schema = createSchema({ name: "duplicate-relations" });
    schema.entities = [source, target];
    schema.relations = [relation, { ...relation }];

    expect(importFromJSON(JSON.stringify(schema)).error).toMatch(/duplicate relation id/i);
  });

  it("importFromJSON - wrong version", () => {
    const result = importFromJSON(JSON.stringify({ version: 999 }));
    expect(result.error).not.toBeNull();
  });

  it("drops malformed headerColor and unknown status", () => {
    const schema = createSchema({ name: "sanitize" });
    schema.entities = [
      {
        id: "entity-1",
        name: "orders",
        columns: [],
        position: { x: 0, y: 0 },
        width: 220,
        height: 40,
        headerColor: "javascript:alert(1)",
        status: "ghost" as never,
      },
    ];

    const result = importFromJSON(JSON.stringify(schema));

    expect(result.error).toBeNull();
    expect(result.schema.entities[0].headerColor).toBeUndefined();
    expect(result.schema.entities[0].status).toBeUndefined();
  });

  it("preserves valid headerColor and status", () => {
    const schema = createSchema({ name: "valid" });
    schema.entities = [
      {
        id: "entity-1",
        name: "orders",
        columns: [],
        position: { x: 0, y: 0 },
        width: 220,
        height: 40,
        headerColor: "#22DD88",
        status: "new",
      },
    ];

    const result = importFromJSON(JSON.stringify(schema));

    expect(result.error).toBeNull();
    expect(result.schema.entities[0].headerColor).toBe("#22DD88");
    expect(result.schema.entities[0].status).toBe("new");
  });

  it.each([
    ["  물류센터  ", "물류센터"],
    ["가".repeat(200), "가".repeat(40)],
    ["   ", undefined],
    [{ evil: true }, undefined],
  ])("keeps a usable domain and drops the rest: %s", (domain, expected) => {
    const schema = createSchema({ name: "domains" });
    schema.entities = [{
      id: "entity-1", name: "orders", columns: [], position: { x: 0, y: 0 }, width: 220, height: 40,
      domain: domain as never,
    }];
    const result = importFromJSON(JSON.stringify(schema));
    expect(result.error).toBeNull();
    expect(result.schema.entities[0].domain).toBe(expected);
  });

  it("legacy schema without optional entity fields loads unchanged", () => {
    const legacy = {
      version: 1,
      name: "legacy",
      entities: [
        {
          id: "entity-1",
          name: "orders",
          columns: [],
          position: { x: 0, y: 0 },
          width: 220,
          height: 40,
        },
      ],
      relations: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    };

    const result = importFromJSON(JSON.stringify(legacy));

    expect(result.error).toBeNull();
    expect(result.schema.entities[0].name).toBe("orders");
    expect(result.schema.entities[0].headerColor).toBeUndefined();
    expect(result.schema.entities[0].status).toBeUndefined();
  });

  it("preserves boolean isUnique across save and load", async () => {
    const schema = createSchema({ name: "unique" });
    schema.entities = [
      createEntity({
        name: "users",
        columns: [createColumn({ name: "email", type: "VARCHAR(255)", isUnique: true })],
      }),
    ];

    await saveProject(schema);
    const loaded = await loadProject("unique");

    expect(loaded?.entities[0].columns[0].isUnique).toBe(true);
  });

  it("drops malformed column isUnique values on import", () => {
    const schema = createSchema({ name: "bad-unique" });
    schema.entities = [
      {
        id: "entity-1",
        name: "users",
        columns: [
          {
            id: "col-1",
            name: "email",
            type: "VARCHAR(255)",
            nullable: true,
            isPrimaryKey: false,
            isForeignKey: false,
            isUnique: "yes" as never,
          },
        ],
        position: { x: 0, y: 0 },
        width: 220,
        height: 68,
      },
    ];

    const result = importFromJSON(JSON.stringify(schema));

    expect(result.error).toBeNull();
    expect(result.schema.entities[0].columns[0].isUnique).toBeUndefined();
  });

  it("legacy schema without isUnique loads columns unchanged", () => {
    const legacy = {
      version: 1,
      name: "legacy-columns",
      entities: [
        {
          id: "entity-1",
          name: "users",
          columns: [
            {
              id: "col-1",
              name: "email",
              type: "VARCHAR(255)",
              nullable: true,
              isPrimaryKey: false,
              isForeignKey: false,
            },
          ],
          position: { x: 0, y: 0 },
          width: 220,
          height: 68,
        },
      ],
      relations: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    };

    const result = importFromJSON(JSON.stringify(legacy));

    expect(result.error).toBeNull();
    expect(result.schema.entities[0].columns[0].isUnique).toBeUndefined();
  });

  it("names the same size limits before saving as when loading", () => {
    const wide = createEntity({ name: "wide", columns: Array.from({ length: 501 }, (_, i) => createColumn({ name: `c${i}`, type: "INT" })) });
    const many = Array.from({ length: 2_001 }, (_, i) => createEntity({ name: `t${i}` }));
    const deep = Array.from({ length: 81 }, () => createEntity({ name: "deep", columns: wide.columns.slice(0, 500).map((column) => ({ ...column })) }));
    for (const entities of [[wide], many, deep]) {
      const schema = { ...createSchema({ name: "big" }), entities };
      expect(getSizeProblem(schema)).toMatch(/^Too many/);
      expect(importFromJSON(exportToJSON(schema)).error).toBe(getSizeProblem(schema));
    }
    expect(getSizeProblem({ entities: many.slice(1), relations: [] })).toBeNull();
  });

  it("tells a project that is too large for the server from other failures", async () => {
    // From the server as JSON, or from a proxy in front of it as a page.
    for (const body of [JSON.stringify({ ok: false, error: "schema too large" }), "<html>413</html>"]) {
      vi.stubGlobal("fetch", vi.fn(async () => new Response(body, { status: 413 })));
      await expect(saveProject(createSchema({ name: "huge" }))).rejects.toBeInstanceOf(StorageSizeError);
    }
    vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 500 })));
    await expect(saveProject(createSchema({ name: "huge" }))).rejects.not.toBeInstanceOf(StorageSizeError);
  });

  it("imports again what the server can save at the size limits", () => {
    const entities = Array.from({ length: 2_000 }, (_, i) => createEntity({
      name: `table_${i}`,
      comment: "주문 상세 내역",
      columns: Array.from({ length: 20 }, (_, c) => createColumn({
        name: `column_${c}`, type: "VARCHAR(255)", nullable: false, defaultValue: "'none'", comment: "가".repeat(30),
      })),
    }));
    const relations = Array.from({ length: 10_000 }, (_, i) => createRelation({
      sourceEntityId: entities[i % 2_000].id,
      sourceColumnId: entities[i % 2_000].columns[1 + (i % 19)].id,
      targetEntityId: entities[(i * 7) % 2_000].id,
      targetColumnId: entities[(i * 7) % 2_000].columns[0].id,
      cardinality: "N:1",
    }));
    const schema = { ...createSchema({ name: "full" }), entities, relations };
    // Fill up to the 16 MB that the server saves.
    const count = () => new TextEncoder().encode(JSON.stringify(schema)).byteLength;
    entities[0].comment = "a".repeat(16_000_000 - count());
    expect(count()).toBeGreaterThan(15_999_000);

    const file = exportToJSON(schema);
    expect(new TextEncoder().encode(file).byteLength).toBeLessThan(MAX_IMPORT_FILE_BYTES);
    const imported = importFromJSON(file);
    expect(imported.error).toBeNull();
    expect(imported.schema?.entities).toHaveLength(2_000);
    expect(imported.schema?.relations).toHaveLength(10_000);
  });

  it("leaves the spaces out of a JSON file that would be too large to import again", () => {
    const columns = Array.from({ length: 20 }, (_, c) => createColumn({ name: `c${c}`, type: "INT", comment: "가".repeat(120) }));
    const entities = Array.from({ length: 2_000 }, (_, i) => createEntity({ name: `t${i}`, columns }));
    const schema = { ...createSchema({ name: "wordy" }), entities };
    const count = (text: string) => new TextEncoder().encode(text).byteLength;
    expect(count(JSON.stringify(schema, null, 2))).toBeGreaterThan(MAX_IMPORT_FILE_BYTES);

    const file = exportToJSON(schema);
    expect(count(file)).toBeLessThan(MAX_IMPORT_FILE_BYTES);
    expect(importFromJSON(file).schema?.entities).toHaveLength(2_000);
    expect(exportToJSON({ ...schema, entities: entities.slice(0, 1) })).toContain('\n  "entities"');
  });

  it("opens a saved project that is larger than what can be imported", async () => {
    const wide = createEntity({ name: "wide", columns: Array.from({ length: 501 }, (_, i) => createColumn({ name: `c${i}`, type: "INT" })) });
    const schema = {
      ...createSchema({ name: "big" }),
      entities: [wide, ...Array.from({ length: 2_000 }, (_, i) => createEntity({ name: `t${i}` }))],
    };
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ schema, updatedAt: "2026-11-01 00:00:00", version: 1 }))));

    const loaded = await loadProject("big");
    expect(loaded?.entities).toHaveLength(2_001);
    expect(loaded?.entities[0].columns).toHaveLength(501);
  });

  describe("SEC-05 JSON import validation & allowlist sanitization", () => {
    it("rejects viewport: null and invalid viewport shapes cleanly without throwing", async () => {
      const base = createSchema({ name: "vp-test" });

      const nullVp = importFromJSON(JSON.stringify({ ...base, viewport: null }));
      expect(nullVp.error).toBe("Invalid viewport geometry");
      expect(nullVp.schema).toBeNull();

      for (const badViewport of [
        [],
        "bad",
        { x: 0, y: 0, zoom: 0 },
        { x: 0, y: 0, zoom: -1 },
        { x: "0", y: 0, zoom: 1 },
      ]) {
        const res = importFromJSON(JSON.stringify({ ...base, viewport: badViewport }));
        expect(res.error).toMatch(/viewport/i);
        expect(res.schema).toBeNull();
      }

      vi.stubGlobal("fetch", vi.fn(async () =>
        jsonResponse({ schema: { ...base, viewport: null }, updatedAt: "t1", version: 1 }),
      ));
      await expect(loadProject("vp-server-null")).rejects.toThrow(/Invalid project schema:.*viewport/i);

      vi.stubGlobal("fetch", vi.fn(async () =>
        jsonResponse({ schema: { ...base, version: 2 }, updatedAt: "t1", version: 1 }),
      ));
      await expect(loadProject("version-server-bad")).rejects.toThrow(/Invalid project schema:.*version/i);
    });

    it("opens a project whose view, positions or sizes are out of range", async () => {
      const base = createSchema({ name: "far" });
      const near = { x: 0, y: 0, zoom: 1 };
      for (const viewport of [
        // What a link to x=1000000 at 300% leaves behind.
        { x: -2_999_600, y: -2_999_636, zoom: 3 },
        { x: 0, y: 1e7, zoom: 1 },
        { x: 0, y: 0, zoom: 1e9 },
        { x: 0, y: 0, zoom: 1e-320 },
      ]) {
        const { schema, error } = importFromJSON(JSON.stringify({ ...base, viewport }));
        expect(error).toBeNull();
        expect(schema.viewport).toEqual(near);
      }

      const entity = createEntity({ name: "users" });
      const { schema } = importFromJSON(JSON.stringify({
        ...base,
        entities: [{ ...entity, position: { x: 1_000_020, y: -5e300 }, width: 336_023, height: 100_001 }],
      }));
      expect(schema.entities[0]).toMatchObject({ position: { x: 1_000_000, y: -1_000_000 }, width: 100_000, height: 100_000 });

      vi.stubGlobal("fetch", vi.fn(async () =>
        jsonResponse({ schema: { ...base, viewport: { x: -3e6, y: 0, zoom: 3 } }, updatedAt: "t1", version: 1 }),
      ));
      expect((await loadProject("far"))?.viewport).toEqual(near);
    });

    it("rejects root arrays, non-array relations, malformed coordinates/dimensions, and DoS counts", () => {
      expect(importFromJSON("[]").error).toBe("Invalid schema structure");
      expect(importFromJSON("null").error).toBe("Invalid schema structure");

      const base = createSchema({ name: "bounds-test" });
      expect(importFromJSON(JSON.stringify({ ...base, relations: null })).error).toMatch(/relations/i);
      expect(importFromJSON(JSON.stringify({ ...base, relations: "bad" })).error).toMatch(/relations/i);

      const entity = createEntity({ name: "users" });
      for (const badEntity of [
        { ...entity, position: null },
        { ...entity, position: [] },
        { ...entity, position: { x: "1", y: 0 } },
        { ...entity, width: 0 },
        { ...entity, height: null },
      ]) {
        const s = { ...base, entities: [badEntity] };
        expect(importFromJSON(JSON.stringify(s)).error).toMatch(/geometry/i);
      }

      // > 2,000 entities
      const tooManyEntities = {
        ...base,
        entities: Array.from({ length: 2_001 }, (_, i) => ({
          id: `e-${i}`,
          name: `t_${i}`,
          columns: [],
          position: { x: 0, y: 0 },
          width: 200,
          height: 40,
        })),
      };
      expect(importFromJSON(JSON.stringify(tooManyEntities)).error).toMatch(/too many entities/i);

      // > 500 columns in one entity
      const tooManyCols = {
        ...base,
        entities: [{
          id: "e-1",
          name: "wide",
          columns: Array.from({ length: 501 }, (_, i) => ({
            id: `c-${i}`,
            name: `col_${i}`,
            type: "INT",
            nullable: true,
            isPrimaryKey: false,
            isForeignKey: false,
          })),
          position: { x: 0, y: 0 },
          width: 200,
          height: 40,
        }],
      };
      expect(importFromJSON(JSON.stringify(tooManyCols)).error).toMatch(/too many columns/i);

      // > 40,000 total columns across valid per-entity counts (81 * 500 = 40,500)
      const tooManyTotalCols = {
        ...base,
        entities: Array.from({ length: 81 }, (_, ei) => ({
          id: `e-${ei}`,
          name: `t_${ei}`,
          columns: Array.from({ length: 500 }, (_, ci) => ({
            id: `c-${ei}-${ci}`,
            name: `col_${ci}`,
            type: "INT",
            nullable: true,
            isPrimaryKey: false,
            isForeignKey: false,
          })),
          position: { x: 0, y: 0 },
          width: 200,
          height: 40,
        })),
      };
      expect(importFromJSON(JSON.stringify(tooManyTotalCols)).error).toMatch(/too many total columns/i);

      // > 10,000 relations
      const tooManyRels = {
        ...base,
        entities: [entity],
        relations: Array.from({ length: 10_001 }, (_, i) => ({
          id: `r-${i}`,
          sourceEntityId: entity.id,
          sourceColumnId: "c1",
          targetEntityId: entity.id,
          targetColumnId: "c1",
          cardinality: "1:N",
          source: "manual",
        })),
      };
      expect(importFromJSON(JSON.stringify(tooManyRels)).error).toMatch(/too many relations/i);
    });

    it("strips unknown and prototype-pollution keys and coerces/drops malformed optional fields safely for exporters", () => {
      const raw = `{
        "version": 1,
        "name": "strict-sanitize",
        "__proto__": { "pollutedRoot": true },
        "constructor": "evil",
        "extraRoot": 123,
        "viewport": { "x": 10, "y": 20, "zoom": 1.5, "__proto__": { "pollutedVp": true }, "extraVp": true },
        "entities": [
          {
            "id": "e1",
            "name": "users",
            "comment": 12345,
            "headerColor": "#112233",
            "status": "modified",
            "__proto__": { "pollutedEntity": true },
            "extraEntity": "strip-me",
            "position": { "x": 5, "y": 15, "extraPos": 99 },
            "width": 220,
            "height": 80,
            "columns": [
              {
                "id": "c1",
                "name": "id",
                "type": "INT",
                "nullable": "false",
                "isPrimaryKey": "yes",
                "isForeignKey": 1,
                "isUnique": 1,
                "isAutoIncrement": "yes",
                "defaultValue": { "bad": true },
                "comment": 999,
                "__proto__": { "pollutedCol": true },
                "extraCol": "drop-me"
              },
              {
                "id": "c2",
                "name": "email",
                "type": "VARCHAR(255)",
                "nullable": false,
                "isPrimaryKey": false,
                "isForeignKey": false,
                "isUnique": true,
                "isAutoIncrement": false,
                "defaultValue": "none",
                "comment": "User email"
              }
            ]
          },
          {
            "id": "e2",
            "name": "orders",
            "comment": "Customer orders",
            "position": { "x": 300, "y": 15 },
            "width": 220,
            "height": 80,
            "columns": [
              {
                "id": "c3",
                "name": "user_id",
                "type": "INT",
                "nullable": false,
                "isPrimaryKey": false,
                "isForeignKey": true
              }
            ]
          }
        ],
        "relations": [
          null,
          [],
          { "id": "bad-card", "sourceEntityId": "e2", "sourceColumnId": "c3", "targetEntityId": "e1", "targetColumnId": "c1", "cardinality": "9:9", "source": "manual" },
          {
            "id": "r1",
            "name": 999,
            "sourceEntityId": "e2",
            "sourceColumnId": "c3",
            "targetEntityId": "e1",
            "targetColumnId": "c1",
            "cardinality": "N:1",
            "source": "ddl",
            "__proto__": { "pollutedRel": true },
            "extraRel": "strip-me"
          }
        ]
      }`;

      const result = importFromJSON(raw);
      expect(result.error).toBeNull();
      const s = result.schema;

      // No prototype pollution and no extra keys survive
      expect(({} as Record<string, unknown>).pollutedRoot).toBeUndefined();
      expect(Object.keys(s).sort()).toEqual(["entities", "name", "relations", "version", "viewport"]);
      expect(Object.keys(s.viewport).sort()).toEqual(["x", "y", "zoom"]);
      expect(Object.prototype.hasOwnProperty.call(s, "__proto__")).toBe(false);
      expect(Object.prototype.hasOwnProperty.call(s, "constructor")).toBe(false);

      const users = s.entities[0];
      expect(Object.prototype.hasOwnProperty.call(users, "extraEntity")).toBe(false);
      expect(Object.prototype.hasOwnProperty.call(users, "__proto__")).toBe(false);
      expect(Object.keys(users.position).sort()).toEqual(["x", "y"]);
      expect(users.comment).toBeUndefined();
      expect(users.headerColor).toBe("#112233");
      expect(users.status).toBe("modified");
      expect(s.entities[1].comment).toBe("Customer orders");

      const c1 = users.columns[0];
      expect(Object.prototype.hasOwnProperty.call(c1, "extraCol")).toBe(false);
      expect(c1.nullable).toBe(true);
      expect(c1.isPrimaryKey).toBe(false);
      expect(c1.isForeignKey).toBe(false);
      expect(c1.isUnique).toBeUndefined();
      expect(c1.isAutoIncrement).toBeUndefined();
      expect(c1.defaultValue).toBeUndefined();
      expect(c1.comment).toBeUndefined();

      const c2 = users.columns[1];
      expect(c2.nullable).toBe(false);
      expect(c2.isUnique).toBe(true);
      expect(c2.isAutoIncrement).toBe(false);
      expect(c2.defaultValue).toBe("none");
      expect(c2.comment).toBe("User email");

      expect(s.relations).toHaveLength(1);
      expect(s.relations[0].name).toBeUndefined();
      expect(Object.prototype.hasOwnProperty.call(s.relations[0], "extraRel")).toBe(false);
      expect(Object.prototype.hasOwnProperty.call(s.relations[0], "__proto__")).toBe(false);

      // Downstream exporters succeed with zero TypeErrors
      expect(() => generateDDL(s, { dialect: "postgresql" })).not.toThrow();
      expect(() => generateDDL(s, { dialect: "mysql" })).not.toThrow();
      expect(() => generateDBML(s)).not.toThrow();
      expect(() => generateMermaid(s)).not.toThrow();
    });

    it("importFromJSONFile enforces the 25 MB size cap before calling file.text() and catches read errors", async () => {
      const textSpy = vi.fn(async () => JSON.stringify(createSchema({ name: "oversize" })));
      const oversized = await importFromJSONFile({
        size: MAX_IMPORT_FILE_BYTES + 1,
        text: textSpy,
      });
      expect(oversized.error).toMatch(/25 MB size limit/);
      expect(oversized.schema).toBeNull();
      expect(textSpy).not.toHaveBeenCalled();

      const validAtLimit = await importFromJSONFile({
        size: MAX_IMPORT_FILE_BYTES,
        text: async () => JSON.stringify(createSchema({ name: "at-limit" })),
      });
      expect(validAtLimit.error).toBeNull();
      expect(validAtLimit.schema.name).toBe("at-limit");

      const readFailed = await importFromJSONFile({
        size: 128,
        text: async () => { throw new Error("disk read failure"); },
      });
      expect(readFailed.error).toBe("Failed to read file");
      expect(readFailed.schema).toBeNull();
    });

    it("rejects non-finite, negative, or undefined file.size without reading, spoofed small file.size, and maxBytes=NaN", async () => {
      for (const badSize of [Number.NaN, -1, Number.NEGATIVE_INFINITY, undefined]) {
        const textSpy = vi.fn(async () => JSON.stringify(createSchema({ name: "bad-size" })));
        const res = await importFromJSONFile({
          size: badSize as unknown as number,
          text: textSpy,
        });
        expect(res.error).toBe("Invalid file size");
        expect(res.schema).toBeNull();
        expect(textSpy).not.toHaveBeenCalled();
      }

      // Spoofed small file.size whose actual text exceeds 25 MiB UTF-8
      const hugePayload = JSON.stringify({
        ...createSchema({ name: "a".repeat(MAX_IMPORT_FILE_BYTES + 128) }),
      });
      const spoofed = await importFromJSONFile({
        size: 10,
        text: async () => hugePayload,
      });
      expect(spoofed.error).toBe("File exceeds the 25 MB size limit");
      expect(spoofed.schema).toBeNull();

      // Invalid maxBytes falls back to MAX_IMPORT_FILE_BYTES
      const textSpyNaN = vi.fn(async () => JSON.stringify(createSchema({ name: "nan-max" })));
      const nanMaxRes = await importFromJSONFile(
        { size: MAX_IMPORT_FILE_BYTES + 1, text: textSpyNaN },
        Number.NaN,
      );
      expect(nanMaxRes.error).toBe("File exceeds the 25 MB size limit");
      expect(nanMaxRes.schema).toBeNull();
      expect(textSpyNaN).not.toHaveBeenCalled();

      const base = createSchema({ name: "zoom-floor" });
      const tinyValid = importFromJSON(JSON.stringify({ ...base, viewport: { x: 0, y: 0, zoom: 1e-5 } }));
      expect(tinyValid.error).toBeNull();
      expect(tinyValid.schema.viewport.zoom).toBe(1e-5);
    });
  });

  describe("BUG-08 ETag fallback, weak ETags & requested-name cache keying", () => {
    it("preserves :version fallback when reverse proxy strips ETag header on load and save", async () => {
      const schema = createSchema({ name: "no-etag-proxy" });
      projects.set(schema.name, { schema, updatedAt: "t1", version: 3 });

      const baseFetch = globalThis.fetch;
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const res = await baseFetch(input, init);
        const strippedHeaders = new Headers(res.headers);
        strippedHeaders.delete("ETag");
        return new Response(await res.text(), {
          status: res.status,
          headers: strippedHeaders,
        });
      }));

      const loaded = await loadProject(schema.name);
      expect(loaded).not.toBeNull();

      await expect(saveProject({ ...loaded!, viewport: { x: 10, y: 0, zoom: 1 } })).resolves.toBeUndefined();
      expect(projects.get(schema.name)?.version).toBe(4);

      await expect(saveProject({ ...loaded!, viewport: { x: 20, y: 0, zoom: 1 } })).resolves.toBeUndefined();
      expect(projects.get(schema.name)?.version).toBe(5);
    });

    it("unwraps weak W/ ETags cleanly on load and save", async () => {
      const schema = createSchema({ name: "weak-etag-proj" });
      projects.set(schema.name, { schema, updatedAt: "t1", version: 1 });

      const baseFetch = globalThis.fetch;
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const res = await baseFetch(input, init);
        const headers = new Headers(res.headers);
        const etag = headers.get("ETag");
        if (etag) headers.set("ETag", `W/${etag}`);
        return new Response(await res.text(), {
          status: res.status,
          headers,
        });
      }));

      const loaded = await loadProject(schema.name);
      expect(loaded).not.toBeNull();
      await expect(saveProject({ ...loaded!, viewport: { x: 42, y: 0, zoom: 1 } })).resolves.toBeUndefined();
      expect(projects.get(schema.name)?.version).toBe(2);
    });

    it("keys loaded validator by requested project name rather than internal schema.name", async () => {
      const internalSchema = createSchema({ name: "other-internal-name" });
      projects.set("requested-key", { schema: internalSchema, updatedAt: "t-req", version: 1 });
      projects.set("other-internal-name", {
        schema: createSchema({ name: "other-internal-name" }),
        updatedAt: "t-req",
        version: 1,
      });

      const loaded = await loadProject("requested-key");
      expect(loaded).not.toBeNull();

      // Saving back to "requested-key" uses the cached validator and succeeds
      await expect(saveProject({ ...loaded!, name: "requested-key" })).resolves.toBeUndefined();
      expect(projects.get("requested-key")?.version).toBe(2);

      // "other-internal-name" must NOT have received "requested-key"'s validator
      await expect(saveProject(internalSchema)).rejects.toBeInstanceOf(StorageConflictError);
      expect(projects.get("other-internal-name")?.version).toBe(1);
    });

    it("falls back to { updatedAt, version } when ETag is quoted whitespace, wildcard, or malformed", async () => {
      const malformedETags = [
        '"   "',
        'W/"   "',
        '"unterminated',
        '"abc\\"',
        '"a"b"',
        "*",
        "W/bare",
      ];

      const baseFetch = globalThis.fetch;
      for (let i = 0; i < malformedETags.length; i++) {
        const badEtag = malformedETags[i];
        const projName = `malformed-etag-${i}`;
        const schema = createSchema({ name: projName });
        projects.set(projName, { schema, updatedAt: `t-init-${i}`, version: 2 });

        vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          const res = await baseFetch(input, init);
          const headers = new Headers(res.headers);
          headers.set("ETag", badEtag);
          return new Response(await res.text(), {
            status: res.status,
            headers,
          });
        }));

        const loaded = await loadProject(projName);
        expect(loaded).not.toBeNull();

        await expect(
          saveProject({ ...loaded!, viewport: { x: i + 1, y: 0, zoom: 1 } }),
        ).resolves.toBeUndefined();
        expect(projects.get(projName)?.version).toBe(3);
      }
    });

    it("keeps the version it knows when saveProject receives 200 without valid ETag or updatedAt", async () => {
      const schema = createSchema({ name: "no-validator-save" });
      await saveProject(schema);
      const loaded = await loadProject(schema.name);
      expect(loaded).not.toBeNull();

      let observedHeaders: Headers | null = null;
      const baseFetch = globalThis.fetch;
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if ((init?.method ?? "GET") === "PUT") {
          observedHeaders = new Headers(init?.headers);
          if (observedHeaders.has("If-Match")) {
            // Simulate a 200 save response stripped of ETag and updatedAt
            return new Response(JSON.stringify({ ok: true }), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            });
          }
        }
        return baseFetch(input, init);
      }));

      // Nothing says that it was stored, and the next save must not create the project again.
      for (const x of [11, 22]) {
        await expect(saveProject({ ...loaded!, viewport: { x, y: 0, zoom: 1 } })).rejects.toThrow("Failed to save project");
        expect(observedHeaders!.get("If-Match")).toBe('"t1:1"');
        expect(observedHeaders!.get("If-None-Match")).toBeNull();
      }
    });
  });

  describe("BUG-01 separated loaded/listed caches and createOnly saves", () => {
    it("listProjects() never authorizes saveProject() to overwrite an unloaded server project", async () => {
      const existing = createSchema({ name: "listed-only-proj" });
      projects.set(existing.name, { schema: existing, updatedAt: "t1", version: 1 });

      await listProjects();

      const replacement = { ...existing, viewport: { x: 555, y: 0, zoom: 1 } };
      await expect(saveProject(replacement)).rejects.toBeInstanceOf(StorageConflictError);
      expect(projects.get(existing.name)?.schema.viewport.x).toBe(0);
    });

    it("listProjects() never overwrites an already-loaded project validator", async () => {
      const schema = createSchema({ name: "loaded-vs-listed" });
      await saveProject(schema);
      const loaded = await loadProject(schema.name);
      expect(loaded).not.toBeNull();

      // External update happens on server, then user opens project list
      projects.set(schema.name, {
        schema: { ...schema, viewport: { x: 300, y: 0, zoom: 1 } },
        updatedAt: "external",
        version: 2,
      });
      await listProjects();

      // Saving the stale loaded copy must still reject with StorageConflictError
      await expect(saveProject({ ...loaded!, viewport: { x: 99, y: 0, zoom: 1 } })).rejects.toBeInstanceOf(
        StorageConflictError,
      );
      expect(projects.get(schema.name)?.schema.viewport.x).toBe(300);
    });

    it("saveProject with { createOnly: true } rejects existing loaded project without corrupting its loaded validator", async () => {
      const schema = createSchema({ name: "existing-create-only" });
      await saveProject(schema);
      const loaded = await loadProject(schema.name);
      expect(loaded).not.toBeNull();

      // createOnly must send If-None-Match: * and fail with 409 even though it is loaded
      await expect(
        saveProject({ ...loaded!, viewport: { x: 777, y: 0, zoom: 1 } }, { createOnly: true }),
      ).rejects.toBeInstanceOf(StorageConflictError);
      expect(projects.get(schema.name)?.schema.viewport.x).toBe(0);

      // Subsequent normal save still succeeds using the preserved loaded validator
      await expect(
        saveProject({ ...loaded!, viewport: { x: 88, y: 0, zoom: 1 } }),
      ).resolves.toBeUndefined();
      expect(projects.get(schema.name)?.schema.viewport.x).toBe(88);
    });

    it("deletes only the version that the list showed, and a deleted project is only created again on purpose", async () => {
      const schema = createSchema({ name: "sync-and-delete" });
      projects.set(schema.name, { schema, updatedAt: "t0", version: 1 });
      await listProjects();
      const loaded = await loadProject(schema.name);
      expect(loaded).not.toBeNull();

      // Save bumps version to 2
      await saveProject({ ...loaded!, viewport: { x: 12, y: 0, zoom: 1 } });
      await expect(deleteProject(schema.name)).rejects.toBeInstanceOf(StorageConflictError);
      await listProjects();
      await deleteProject(schema.name);
      expect(projects.has(schema.name)).toBe(false);

      await expect(saveProject(schema)).rejects.toBeInstanceOf(StorageConflictError);
      await expect(saveProject(schema, { createOnly: true })).resolves.toBeUndefined();
      expect(projects.get(schema.name)?.version).toBe(1);
    });

    it("deleteProject uses fresh listedProjectVersions after external update while saveProject stays isolated on stale loadedProjectVersions", async () => {
      const schema = createSchema({ name: "projA" });
      projects.set("projA", { schema, updatedAt: "t1", version: 1 });

      const loaded = await loadProject("projA");
      expect(loaded).not.toBeNull();

      // External update bumps projA to v2
      projects.set("projA", {
        schema: { ...schema, viewport: { x: 50, y: 0, zoom: 1 } },
        updatedAt: "t2",
        version: 2,
      });

      // Refresh project list -> listedProjectVersions updates to v2, loadedProjectVersions remains v1
      await listProjects();

      // Saving stale loaded projA MUST still send v1 and fail with 409
      await expect(
        saveProject({ ...loaded!, viewport: { x: 99, y: 0, zoom: 1 } }),
      ).rejects.toBeInstanceOf(StorageConflictError);
      expect(projects.get("projA")?.version).toBe(2);

      // Deleting projA uses fresh listedProjectVersions (v2) and succeeds
      await expect(deleteProject("projA")).resolves.toBe(true);
      expect(projects.has("projA")).toBe(false);
    });

    it("handles null entries in /api/projects cleanly without throwing in listProjects or deleteProject", async () => {
      const okSchema = createSchema({ name: "ok" });
      projects.set("ok", { schema: okSchema, updatedAt: "t1", version: 1 });

      const baseFetch = globalThis.fetch;
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input) === "/api/projects" && (init?.method ?? "GET") === "GET") {
          return jsonResponse({
            projects: [null, { name: "ok", updatedAt: "t1", version: 1 }],
          });
        }
        return baseFetch(input, init);
      }));

      await expect(deleteProject("uncached")).resolves.toBe(false);
      await expect(deleteProject("ok")).resolves.toBe(false);
      expect(projects.has("ok")).toBe(false);
    });

    it("CLI-BUG-02 & CLI-GAP-02: HTTP 401 on saveProject, deleteProject, and listProjects dispatches scope='editor' CustomEvent and preserves cached validators", async () => {
      const dispatchedEvents: Event[] = [];
      const originalWindowDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
      Object.defineProperty(globalThis, "window", {
        configurable: true,
        value: {
          dispatchEvent: (event: Event) => {
            dispatchedEvents.push(event);
            return true;
          },
        },
      });

      try {
        // Seed and load a project so both loadedProjectVersions and listedProjectVersions are populated
        const schema = createSchema({ name: "auth-401-proj" });
        await saveProject(schema);
        await listProjects();
        const loaded = await loadProject(schema.name);
        expect(loaded).not.toBeNull();

        const baseFetch = globalThis.fetch;
        vi.stubGlobal(
          "fetch",
          vi.fn(async () => jsonResponse({ ok: false, error: "editor permission required" }, 401)),
        );

        // 1. saveProject 401 -> StorageAuthError + CustomEvent('erd-auth-fail', { detail: { scope: 'editor' } })
        await expect(
          saveProject({ ...loaded!, viewport: { x: 11, y: 22, zoom: 1 } }),
        ).rejects.toBeInstanceOf(StorageAuthError);

        // 2. deleteProject 401 -> StorageAuthError + CustomEvent('erd-auth-fail', { detail: { scope: 'editor' } })
        await expect(deleteProject(schema.name)).rejects.toBeInstanceOf(StorageAuthError);

        // 3. listProjects 401 -> Error + CustomEvent('erd-auth-fail', { detail: { scope: 'editor' } })
        await expect(listProjects()).rejects.toThrow("Failed to list projects (401)");

        expect(dispatchedEvents).toHaveLength(3);
        for (const event of dispatchedEvents) {
          expect(event).toBeInstanceOf(CustomEvent);
          expect(event.type).toBe("erd-auth-fail");
          expect((event as CustomEvent<{ scope: string }>).detail).toEqual({ scope: "editor" });
        }

        // Restoring healthy server proves cached validators were NOT corrupted by the 401 failures
        vi.stubGlobal("fetch", baseFetch);
        await expect(
          saveProject({ ...loaded!, viewport: { x: 44, y: 55, zoom: 1 } }),
        ).resolves.toBeUndefined();
        expect(projects.get(schema.name)?.schema.viewport.x).toBe(44);
        expect(projects.get(schema.name)?.version).toBe(2);
      } finally {
        if (originalWindowDescriptor) {
          Object.defineProperty(globalThis, "window", originalWindowDescriptor);
        } else {
          Reflect.deleteProperty(globalThis, "window");
        }
      }
    });
  });
});
