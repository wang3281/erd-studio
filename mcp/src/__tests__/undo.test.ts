import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, afterEach, before, describe, it } from "node:test";
import { ErdApi } from "../api";
import { connect, PASSWORD, startErdServer, type ErdServer, type ToolCaller } from "./helpers";

type Send = () => Promise<Response>;

const folder = mkdtempSync(join(tmpdir(), "erd-undo-"));
const realFetch = globalThis.fetch;
let erd: ErdServer;
let database: DatabaseSync;
let ai: ToolCaller;
/** Somebody else, who saves in the browser. */
let person: ErdApi;
/** What happens to the next saves on their way, one for each. */
let network: ((send: Send) => Promise<Response>)[] = [];
/** The saves that were sent since the start of the test. */
let saves = 0;
/** What the server answers without a uid, as older ones do. */
let hidesUid = false;

const cutOff = () => new TypeError("fetch failed", { cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }) });
const loseRequest = async (): Promise<Response> => { throw cutOff(); };
const loseAnswer = async (send: Send): Promise<Response> => { await send(); throw cutOff(); };
/** The client gives up, and the request arrives when the test sends it. */
function delay(): { lose: (send: Send) => Promise<Response>; arrive: () => Promise<number> } {
  let late: Send | undefined;
  return {
    lose: async (send) => { late = send; throw cutOff(); },
    arrive: async () => (await late!()).status,
  };
}
const answer = (status: number, body: string) => async () => new Response(body, { status });

before(async () => {
  const path = join(folder, "erd.db");
  erd = await startErdServer({ DB_PATH: path });
  database = new DatabaseSync(path);
  globalThis.fetch = async (input, init) => {
    const send = () => realFetch(input, init);
    if (init?.method === "PUT") saves += 1;
    const res = await (init?.method === "PUT" ? network.shift() ?? ((next: Send) => next()) : (next: Send) => next())(send);
    if (!hidesUid || !res.ok) return res;
    const { uid: _uid, ...body } = await res.json() as Record<string, unknown>;
    return new Response(JSON.stringify(body), { status: res.status, headers: res.headers });
  };
  person = new ErdApi({ appUrl: erd.url, password: PASSWORD });
});
after(async () => {
  globalThis.fetch = realFetch;
  database.close();
  await erd.stop();
  rmSync(folder, { recursive: true, force: true });
});
afterEach(() => {
  assert.equal(network.length, 0, "a save that the test expects was not sent");
  network = [];
  hidesUid = false;
});

const edit = (project: string, table: string) => ["edit_schema", { project, operations: [{ op: "add_table", table }] }] as const;
const undo = (project: string) => ai.call("undo_last_change", { project });
const personAdds = (project: string, table: string) => person.updateProject(project, (schema) => ({
  ...schema, entities: [...schema.entities, { ...structuredClone(schema.entities[0]), id: table, name: table }],
}));
const readTables = async (project: string) => (await person.loadProject(project)).entities.map(({ name }) => name).join(" ");

/** A project with table "start", to which the AI has added table "first". */
async function begin(project: string): Promise<void> {
  ai = await connect(erd.url);
  await ai.call("create_project", { name: project, sql: "CREATE TABLE start (id INT PRIMARY KEY);" });
  await ai.call(...edit(project, "first"));
  saves = 0;
}

const TAKEN_BACK = /^Taken back\. /;
const NOTHING = /^There is nothing to undo in "/;
const ALREADY = /^Nothing more was taken back\. The last change of ".*" was taken back already/;
const UNKNOWN = /^Nothing was taken back\. The answer to the last change of ".*" was lost, and others have saved since/;
const UNKNOWN_UNDO = /^Nothing was taken back\. The answer to the last undo in ".*" was lost, and others have saved since/;

describe("an undo after a change whose answer was lost", () => {
  it("takes back that change if it was stored", async () => {
    const answers: Record<string, (send: Send) => Promise<Response>> = {
      "cut off": loseAnswer,
      "an error of a proxy": async (send) => { await send(); return new Response("<h1>504</h1>", { status: 504 }); },
      "a 400 without a reason": async (send) => { await send(); return new Response('{"error":" "}', { status: 400 }); },
      "a 500 with an error text": async (send) => { await send(); return new Response('{"error":"It went wrong"}', { status: 500 }); },
      "not readable": async (send) => { const { headers } = await send(); return new Response('{"ok":tr', { headers }); },
      "no ETag": async (send) => new Response(await (await send()).text()),
    };
    for (const [what, lose] of Object.entries(answers)) {
      const project = `lost answer ${what}`;
      await begin(project);
      network = [lose];
      await ai.fail(...edit(project, "second"));
      assert.equal(await readTables(project), "start first second", what);
      assert.match(await undo(project), TAKEN_BACK, what);
      assert.equal(await readTables(project), "start first", what);
      assert.match(await undo(project), TAKEN_BACK, what);
      assert.match(await undo(project), NOTHING, what);
    }
  });

  it("takes back the one before if it was not stored", async () => {
    await begin("lost request");
    network = [loseRequest];
    await ai.fail(...edit("lost request", "second"));
    assert.match(await undo("lost request"), TAKEN_BACK);
    assert.equal(await readTables("lost request"), "start");
    assert.match(await undo("lost request"), NOTHING);
  });

  it("keeps a save that is still on its way from arriving later", async () => {
    await begin("late");
    const { lose, arrive } = delay();
    network = [lose];
    await ai.fail(...edit("late", "second"));
    // Reading and a preview save nothing.
    await ai.call("read_schema", { project: "late" });
    await ai.call("import_sql", { project: "late", sql: "CREATE TABLE more (id INT);", preview: true });
    assert.equal(saves, 1);
    await undo("late");
    assert.equal(await arrive(), 409);
    assert.equal(await readTables("late"), "start");
    // Also if there is nothing else that the undo could take back.
    await undo("late");
    network = [lose];
    await ai.fail(...edit("late", "third"));
    assert.match(await undo("late"), NOTHING);
    assert.equal(await arrive(), 409);
    assert.equal(await readTables("late"), "start");
  });

  it("notices a save that arrives while it looks", async () => {
    await begin("just now");
    const { lose, arrive } = delay();
    network = [lose, async (send) => { assert.equal(await arrive(), 200); return send(); }];
    await ai.fail(...edit("just now", "second"));
    assert.match(await undo("just now"), TAKEN_BACK);
    assert.equal(await readTables("just now"), "start first");
  });

  it("knows that it was refused if somebody else has saved once", async () => {
    await begin("one other");
    network = [loseRequest];
    await ai.fail(...edit("one other", "second"));
    await personAdds("one other", "theirs");
    assert.match(await undo("one other"), TAKEN_BACK);
    assert.equal(await readTables("one other"), "start theirs");
  });

  it("knows its own save by all that is in it, and by its version", async () => {
    const moveCamera = (project: string, x: number) => {
      const row = database.prepare("SELECT schema_json FROM projects WHERE name = ?").get(project)!;
      const schema = { ...JSON.parse(row.schema_json as string), viewport: { x, y: 0, zoom: 1 } };
      database.prepare("UPDATE projects SET schema_json = ?, version = version + 1 WHERE name = ?").run(JSON.stringify(schema), project);
    };
    const comment = { op: "update_table", table: "start", comment: "red" };
    const personComments = (project: string) => person.updateProject(project, (schema) => ({
      ...schema, entities: schema.entities.map((entity) => (entity.name === "start" ? { ...entity, comment: "red" } : entity)),
    }));
    const readComment = async (project: string) => (await person.loadProject(project)).entities[0].comment;
    // Somebody else has written the same, and moved the camera in the same save or in a later one.
    await begin("same words, one save");
    network = [loseRequest];
    await ai.fail("edit_schema", { project: "same words, one save", operations: [comment] });
    await personComments("same words, one save");
    moveCamera("same words, one save", 42);
    database.prepare("UPDATE projects SET version = version - 1 WHERE name = ?").run("same words, one save");
    assert.match(await undo("same words, one save"), TAKEN_BACK);
    assert.equal(await readComment("same words, one save"), "red");
    assert.equal(await readTables("same words, one save"), "start");
    for (const lose of [loseRequest, loseAnswer]) {
      const project = `same words ${lose.name}`;
      await begin(project);
      network = [lose];
      await ai.fail("edit_schema", { project, operations: [comment] });
      if (lose === loseRequest) await personComments(project);
      moveCamera(project, 42);
      for (let time = 0; time < 2; time += 1) assert.match(await undo(project), UNKNOWN);
      assert.equal(await readComment(project), "red");
    }
  });

  it("does nothing if nobody can know, and says so each time", async () => {
    await begin("unknown");
    network = [loseAnswer];
    await ai.fail(...edit("unknown", "second"));
    await personAdds("unknown", "theirs");
    const text = await undo("unknown");
    assert.match(text, UNKNOWN);
    assert.match(text, /read_schema/);
    assert.equal(await undo("unknown"), text);
    // A new change can be taken back, and no more than that.
    await ai.call(...edit("unknown", "third"));
    assert.equal(await readTables("unknown"), "start first second theirs third");
    assert.match(await undo("unknown"), TAKEN_BACK);
    assert.equal(await undo("unknown"), text);
    assert.equal(await readTables("unknown"), "start first second theirs");
  });

  it("goes on when the answer to its own save was lost too", async () => {
    for (const lose of [loseAnswer, loseRequest]) {
      const project = `lost twice ${lose.name}`;
      await begin(project);
      network = [loseRequest, lose];
      await ai.fail(...edit(project, "second"));
      await ai.fail("undo_last_change", { project });
      assert.equal(await readTables(project), "start first");
      assert.match(await undo(project), TAKEN_BACK);
      assert.equal(await readTables(project), "start");
    }
  });

  it("does not count a change that the server has refused", async () => {
    const refusals = [answer(413, "<h1>Too large</h1>"), answer(400, '{"error":"invalid schema"}'), answer(403, '{"error":"origin"}')];
    for (const [index, refuse] of refusals.entries()) {
      const project = `refused ${index}`;
      await begin(project);
      network = [refuse];
      await ai.fail(...edit(project, "second"));
      assert.match(await undo(project), TAKEN_BACK);
      assert.equal(await readTables(project), "start");
      // There was nothing to find out, so nothing more was saved than the undo.
      assert.equal(saves, 2);
    }
  });

  it("does not count a change whose sender could not sign in again", async () => {
    await begin("signed out");
    // The real server has ended the session, and then its proxy is down for one request.
    const { fetch } = globalThis;
    network = [answer(401, '{"error":"editor session required"}')];
    globalThis.fetch = async (input, init) => (String(input).endsWith("/login") ? new Response("", { status: 503 }) : fetch(input, init));
    try {
      await ai.fail(...edit("signed out", "second"));
    } finally {
      globalThis.fetch = fetch;
    }
    await undo("signed out");
    assert.equal(await readTables("signed out"), "start");
    assert.equal(saves, 2);
  });

  it("still goes back 20 changes", async () => {
    for (const lose of [loseAnswer, loseRequest]) {
      const project = `twenty ${lose.name}`;
      await begin(project);
      for (let count = 2; count <= 20; count += 1) await ai.call(...edit(project, `t${count}`));
      network = [lose];
      await ai.fail(...edit(project, "t21"));
      for (let count = 0; count < 20; count += 1) assert.match(await undo(project), TAKEN_BACK);
      assert.match(await undo(project), NOTHING);
      assert.equal(await readTables(project), lose === loseAnswer ? "start first" : "start");
    }
  });

  it("forgets an unknown change that is older than the 20 it goes back", async () => {
    await begin("long ago");
    network = [loseAnswer];
    await ai.fail(...edit("long ago", "second"));
    await personAdds("long ago", "theirs");
    assert.match(await undo("long ago"), UNKNOWN);
    for (let count = 1; count <= 21; count += 1) await ai.call(...edit("long ago", `t${count}`));
    for (let count = 0; count < 20; count += 1) assert.match(await undo("long ago"), TAKEN_BACK);
    assert.match(await undo("long ago"), NOTHING);
    assert.equal(await readTables("long ago"), "start first second theirs t1");
  });
});

describe("an undo after an undo whose answer was lost", () => {
  const beginTwo = async (project: string, lose: (send: Send) => Promise<Response>) => {
    await begin(project);
    await ai.call(...edit(project, "second"));
    network = [lose];
    await ai.fail("undo_last_change", { project });
  };

  it("takes back nothing more if that one was stored", async () => {
    await beginTwo("undone", loseAnswer);
    assert.match(await undo("undone"), ALREADY);
    assert.equal(await readTables("undone"), "start first");
    assert.match(await undo("undone"), TAKEN_BACK);
    assert.equal(await readTables("undone"), "start");
  });

  it("does it again if that one was not stored", async () => {
    await beginTwo("not undone", loseRequest);
    assert.match(await undo("not undone"), TAKEN_BACK);
    assert.equal(await readTables("not undone"), "start first");
    await beginTwo("not undone, others", loseRequest);
    await personAdds("not undone, others", "theirs");
    assert.match(await undo("not undone, others"), TAKEN_BACK);
    assert.equal(await readTables("not undone, others"), "start first theirs");
  });

  it("does nothing if others have changed the project since", async () => {
    await beginTwo("undone, others", loseAnswer);
    await personAdds("undone, others", "theirs");
    for (let time = 0; time < 2; time += 1) assert.match(await undo("undone, others"), UNKNOWN_UNDO);
    assert.equal(await readTables("undone, others"), "start first theirs");
  });

  it("is about a newer change if there is one", async () => {
    await beginTwo("undone, then changed", loseAnswer);
    await ai.call(...edit("undone, then changed", "third"));
    for (const left of ["start first", "start"]) {
      assert.match(await undo("undone, then changed"), TAKEN_BACK);
      assert.equal(await readTables("undone, then changed"), left);
    }
  });
});

describe("an undo in another project than the one that was changed", () => {
  const drop = (project: string) => database.prepare("DELETE FROM projects WHERE name = ?").run(project);
  const read = (project: string) => database.prepare("SELECT schema_json, updated_at, version, uid FROM projects WHERE name = ?").get(project)!;
  /** Somebody deletes the project and stores the same tables under its name. */
  const replace = (project: string) => {
    const { schema_json } = read(project);
    drop(project);
    database.prepare("INSERT INTO projects (name, schema_json) VALUES (?, ?)").run(project, schema_json);
  };

  it("does nothing when a new project has the name", async () => {
    await begin("replaced");
    replace("replaced");
    assert.match(await undo("replaced"), NOTHING);
    assert.equal(await readTables("replaced"), "start first");
    // Also if the last change to the old one was lost.
    await begin("replaced later");
    network = [loseAnswer];
    await ai.fail(...edit("replaced later", "second"));
    replace("replaced later");
    await ai.call(...edit("replaced later", "third"));
    assert.match(await undo("replaced later"), TAKEN_BACK);
    assert.match(await undo("replaced later"), NOTHING);
    assert.equal(await readTables("replaced later"), "start first second");
  });

  it("does nothing when it is replaced while it saves", async () => {
    await begin("replaced now");
    network = [async (send) => { replace("replaced now"); return send(); }];
    assert.match(await undo("replaced now"), NOTHING);
    assert.equal(await readTables("replaced now"), "start first");
  });

  it("does nothing when an older backup was restored", async () => {
    await begin("restored");
    const backup = read("restored");
    await ai.call(...edit("restored", "second"));
    await ai.call(...edit("restored", "third"));
    database.prepare("UPDATE projects SET schema_json = ?, updated_at = ?, version = ? WHERE name = 'restored'").run(backup.schema_json, backup.updated_at, backup.version);
    assert.match(await undo("restored"), NOTHING);
    assert.equal(await readTables("restored"), "start first");
  });

  it("works as before with a server that does not say which project it is", async () => {
    hidesUid = true;
    await begin("without uid");
    replace("without uid");
    assert.match(await undo("without uid"), TAKEN_BACK);
    assert.equal(await readTables("without uid"), "start");
    network = [loseAnswer];
    await ai.fail(...edit("without uid", "second"));
    assert.match(await undo("without uid"), TAKEN_BACK);
    assert.equal(await readTables("without uid"), "start");
  });
});
