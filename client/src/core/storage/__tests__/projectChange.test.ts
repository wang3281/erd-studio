import { beforeEach, describe, expect, it, vi } from "vitest";
import { createColumn, createEntity, createRelation, createSchema } from "../../model/factory";
import type { ERDSchema, Entity } from "../../model/types";
import {
  deleteProject, loadProject, saveProject, StorageAuthError, StorageConflictError, StorageSizeError,
} from "../index";

interface Sent {
  method: string;
  ifMatch: string | null;
  ifNoneMatch: string | null;
  body: string;
}

/** The requests that wrote something, or tried to. */
let sent: Sent[];
/** Status codes for the next writes. "lost" ends a request without an answer. */
let answers: (number | "lost")[];
/** The answer to every PATCH, if they do not get through to the server. */
let patchAnswer: number | "lost" | undefined;
let stored: { schema: unknown; version: number } | null;

const COLUMNS = 40;

function createProject(name = "shop", tables = 20): ERDSchema {
  const entities = Array.from({ length: tables }, (_, i) => createEntity({
    name: `table_${i}`,
    columns: Array.from({ length: COLUMNS }, (_, j) => createColumn({ name: `column_${j}`, type: "varchar(255)" })),
  }));
  const relations = entities.slice(1).map((entity, i) => createRelation({
    sourceEntityId: entity.id,
    sourceColumnId: entity.columns[0].id,
    targetEntityId: entities[i].id,
    targetColumnId: entities[i].columns[0].id,
    cardinality: "N:1",
  }));
  return { ...createSchema({ name }), entities, relations };
}

function move(schema: ERDSchema, index: number, x: number): ERDSchema {
  return {
    ...schema,
    entities: schema.entities.map((entity, i) => i === index ? { ...entity, position: { x, y: 0 } } : entity),
  };
}

/** What a change says, and a check that it comes with the checksum of the whole project. */
async function changeIn(request: Sent, schema: ERDSchema): Promise<{ entities: unknown[]; relations: unknown[] }> {
  const { change, sha256 } = JSON.parse(request.body) as { change: ERDSchema; sha256: string };
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(schema)));
  expect(sha256).toBe(Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join(""));
  expect({ ...change, entities: [], relations: [] }).toEqual({ ...schema, entities: [], relations: [] });
  return change;
}

function methods(): string[] {
  return sent.map(({ method }) => method);
}

async function open(schema: unknown = createProject()): Promise<ERDSchema> {
  stored = { schema: JSON.parse(JSON.stringify(schema)), version: 1 };
  return (await loadProject("shop"))!;
}

beforeEach(() => {
  sent = [];
  answers = [];
  patchAnswer = undefined;
  stored = null;
  vi.unstubAllGlobals();
  vi.stubGlobal("fetch", vi.fn(async (_path: string, init: RequestInit = {}) => {
    const method = init.method ?? "GET";
    if (method === "GET") return Response.json({ schema: stored!.schema, updatedAt: "t", version: stored!.version });
    const headers = new Headers(init.headers);
    sent.push({
      method,
      ifMatch: headers.get("If-Match"),
      ifNoneMatch: headers.get("If-None-Match"),
      body: String(init.body),
    });
    const answer = (method === "PATCH" ? patchAnswer : undefined) ?? answers.shift() ?? 200;
    if (answer === "lost") throw new TypeError("Failed to fetch");
    if (answer !== 200) return Response.json({ ok: false }, { status: answer });
    stored = { schema: null, version: (stored?.version ?? 0) + 1 };
    return Response.json({ ok: true, updatedAt: "t", version: stored.version });
  }));
});

describe("saving only what changed", () => {
  it("sends a moved table without its columns, against the version that was opened or saved last", async () => {
    const opened = await open();
    const first = move(opened, 7, 300);
    await saveProject(first);
    const second = move(first, 0, 100);
    await saveProject(second);

    expect(methods()).toEqual(["PATCH", "PATCH"]);
    expect(sent.map(({ ifMatch }) => ifMatch)).toEqual(['"t:1"', '"t:2"']);
    expect(await changeIn(sent[0], first)).toMatchObject({
      entities: [[0, 7], { name: "table_7", position: { x: 300, y: 0 }, columns: 7 }, [8, 12]],
      relations: [[0, 19]],
    });
    expect(await changeIn(sent[1], second)).toMatchObject({
      entities: [{ name: "table_0", position: { x: 100, y: 0 }, columns: 0 }, [1, 19]],
      relations: [[0, 19]],
    });
    expect(sent[0].body.length).toBeLessThan(1_000);
  });

  it("describes added, changed, removed and reordered items", async () => {
    const opened = await open();
    const { entities, relations } = opened;
    const added = createEntity({ name: "added", columns: [createColumn({ name: "id", type: "int" })] });
    const wider: Entity = { ...entities[3], columns: [...entities[3].columns, added.columns[0]] };
    const edited: ERDSchema = {
      ...opened,
      entities: [entities[19], ...entities.slice(0, 3), wider, ...entities.slice(5, 10), added, ...entities.slice(10, 19)],
      relations: [{ ...relations[0], cardinality: "1:1" }, ...relations.slice(5)],
    };
    await saveProject(edited);
    await saveProject(opened);

    expect(await changeIn(sent[0], edited)).toMatchObject({
      entities: [[19, 1], [0, 3], { name: "table_3", columns: { length: COLUMNS + 1 } }, [5, 5], { name: "added" }, [10, 9]],
      relations: [{ cardinality: "1:1" }, [5, 14]],
    });
    // Back to the first version, as after undo. The two tables that the server no longer has are sent again.
    expect(await changeIn(sent[1], opened)).toMatchObject({
      entities: [[1, 3], { name: "table_3", columns: { length: COLUMNS } }, { name: "table_4" }, [5, 5], [11, 9], [0, 1]],
    });
  });

  it("sends what had to be cleaned while opening, and nothing else", async () => {
    const project = createProject();
    const [first, second, ...rest] = project.entities;
    const opened = await open({
      ...project,
      unknown: true,
      // Another order of the keys is no difference.
      entities: [{ ...first, junk: 1 }, Object.fromEntries(Object.entries(second).reverse()), ...rest],
      relations: [{ id: "incomplete" }, ...project.relations],
    });
    await saveProject(opened);

    const change = await changeIn(sent[0], opened);
    expect(change).toMatchObject({ entities: [{ id: first.id }, [1, 19]], relations: [[1, 19]] });
    expect(change).not.toHaveProperty("unknown");
    expect(change.entities[0]).not.toHaveProperty("junk");
  });

  it("sends the whole project after an answer that only a change can get", async () => {
    for (const status of [400, 403, 404, 405, 422, 428, 500, 501]) {
      sent = [];
      const opened = await open();
      const edited = move(opened, 1, status);
      answers = [status];
      await saveProject(edited);
      await saveProject(move(edited, 2, status));

      expect(methods()).toEqual(["PATCH", "PUT", "PATCH"]);
      expect(sent.map(({ ifMatch }) => ifMatch)).toEqual(['"t:1"', '"t:1"', '"t:2"']);
      expect(sent[1].body).toBe(JSON.stringify({ schema: edited, expectedUpdatedAt: "t:1" }));
    }
  });

  it("reports what a whole save would report, without a second attempt", async () => {
    const outcomes = [
      [401, StorageAuthError], [409, StorageConflictError], [413, StorageSizeError], ["lost", TypeError],
      // From a busy database, or from a gateway when the server may have stored the change.
      [502, /502/], [503, /503/], [504, /504/],
    ] as const;
    for (const [answer, error] of outcomes) {
      sent = [];
      const edited = move(await open(), 1, 5);
      answers = [answer];
      await expect(saveProject(edited)).rejects.toThrow(error);
      expect(methods()).toEqual(["PATCH"]);
      // Whether the change arrived is not known for sure, so the next save does not build on it.
      await saveProject(edited);
      expect(sent[1].ifMatch).toBe('"t:1"');
      await saveProject(move(edited, 2, 5));
      expect(methods()).toEqual(["PATCH", "PUT", "PATCH"]);
    }
  });

  it("stops sending changes when they do not get through", async () => {
    // The last two may come after the server stored the change, so those saves fail and have to be repeated.
    for (const answer of [404, 503, "lost"] as const) {
      vi.resetModules(); // as after loading the page again
      const page = await import("../index");
      sent = [];
      patchAnswer = answer;
      await open();
      let schema = (await page.loadProject("shop"))!;
      const saved: boolean[] = [];
      for (let i = 0; i < 6; i++) {
        schema = move(schema, 1, i);
        saved.push(await page.saveProject(schema).then(() => true, () => false));
      }
      expect(methods()).toEqual(answer === 404
        ? ["PATCH", "PUT", "PATCH", "PUT", "PUT", "PUT", "PUT", "PUT"]
        : ["PATCH", "PUT", "PATCH", "PUT", "PUT", "PUT"]);
      expect(saved).toEqual(answer === 404 ? Array(6).fill(true) : [false, true, false, true, true, true]);
    }
  });

  it("sends the whole project when a change would save little or cannot be checked", async () => {
    const small = await open(createProject("shop", 2));
    await saveProject(move(small, 0, 1));

    const opened = await open();
    await saveProject({ ...opened, entities: opened.entities.map((entity) => ({ ...entity, columns: [...entity.columns] })) });

    const insecurePage = await open();
    vi.stubGlobal("crypto", {});
    await saveProject(move(insecurePage, 0, 1));
    vi.stubGlobal("crypto", { subtle: { digest: () => Promise.reject(new Error("no checksum")) } });
    await saveProject(move(insecurePage, 0, 2));

    expect(methods()).toEqual(["PUT", "PUT", "PUT", "PUT"]);
  });

  it("creates a project under another name with everything in it", async () => {
    const opened = await open();
    await saveProject({ ...opened, name: "copy" }, { createOnly: true });
    await saveProject({ ...opened, name: "renamed" });
    expect(sent.map(({ method, ifNoneMatch }) => [method, ifNoneMatch])).toEqual([["PUT", "*"], ["PUT", "*"]]);

    // The renamed project was saved last, so a change to it builds on that.
    await saveProject({ ...move(opened, 4, 9), name: "renamed" });
    expect(methods().at(-1)).toBe("PATCH");
  });

  it("does not build on a project that has to be new, and does not create a deleted one", async () => {
    const opened = await open();
    await saveProject(move(opened, 1, 1), { createOnly: true });
    await deleteProject({ name: "shop", updatedAt: "t", version: 2 });
    await saveProject(move(opened, 1, 2));
    expect(sent.map(({ method, ifMatch, ifNoneMatch }) => [method, ifMatch, ifNoneMatch]))
      .toEqual([["PUT", null, "*"], ["DELETE", '"t:2"', null], ["PATCH", '"t:2"', null]]);
  });
});
