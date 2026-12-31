import { afterAll, beforeAll, describe, it } from "vitest";
import { Browser, Tab, type StoredRecord } from "./browser";
import { damage, describeValue } from "./damage";
import { explore, TIME_LIMIT } from "./explore";
import { IDBFactory, runWorld, seen, type Setting, type StepName } from "./world";
import { expectAtLeast, expectOnlyKnown } from "../lib/known";
import { createRandom } from "../lib/random";
import { createArrangedSample, createEntity, loadApp, startServer, type App, type Server } from "../product/state";

/** Half of the walks are in a browser that has everything. */
const SETTINGS = (["a browser with everything", "a page without HTTPS", "a browser with everything", "a browser that blocks storage"] as const).flatMap((browser) =>
  (["a project", "an empty page and a draft of a tab that was closed"] as const).map((start): Setting => ({ start, browser, proxy: "no proxy" })));

/** Runs the app once in a browser of its own. */
async function visit(server: Server, prepare: (browser: Browser) => Promise<void> | void, act: (app: App, browser: Browser, tab: Tab) => Promise<void>): Promise<void> {
  const browser = new Browser(new IDBFactory(), (path, init) => server.serve(new Map(), path, init));
  await prepare(browser);
  const tab = new Tab();
  let app!: App;
  await browser.load(tab, "/", async () => { app = await loadApp(); });
  await act(app, browser, tab);
}

/** Whether a part of a stored record can still be read and has the tables in it. */
function holdsWork(value: unknown, table: string): boolean {
  if (typeof value === "object" && value !== null) return Object.values(value).some((part) => holdsWork(part, table));
  if (typeof value !== "string" || !value.includes(table)) return false;
  try {
    return typeof JSON.parse(value) === "object";
  } catch {
    return false;
  }
}

describe("Unsaved work in the browser", () => {
  let server: Server;
  beforeAll(async () => { server = await startServer(); });
  afterAll(() => server.stop());

  /** Who opens the app once more finds all work that is neither saved nor thrown away, and nothing else. */
  it("is still there after anything that can happen to a page, and is offered once", async () => {
    const cookies = new Map<string, string>();
    server.addEditorSession(cookies);
    const found = await explore({
      random: createRandom(2), count: 280, length: 12, settings: SETTINGS, run: runWorld(server, cookies),
      steps: {
        "edit": 6, "undo": 1, "move the camera": 1, "wait a moment": 3, "reload": 3, "crash": 2, "close and open again": 1,
        "close, and go to the other tab": 2, "go to the other tab": 2, "go to another site and open again": 3, "go back": 2,
        "restore": 2, "restore the last one": 2, "discard": 1, "open another": 2, "save": 1, "the browser closes the database": 1, "the disk is full": 1, "the disk has room again": 1,
      } satisfies { [Step in StepName]?: number },
    });
    expectAtLeast(200, "drafts", seen.offers);
    await expectOnlyKnown("drafts", found);
  }, TIME_LIMIT);

  /** Another version of the app may be able to read what this one cannot, and there is no other copy. */
  it("stays in the browser when it cannot be opened, and keeps nothing else from being offered", async () => {
    const left: { records: StoredRecord[]; notes: [string, string][] } = { records: [], notes: [] };
    await visit(server, () => {}, async (app, browser, tab) => {
      const { entities: [table] } = createArrangedSample();
      app.dispatch({ type: "ADD_ENTITY", entity: { ...createEntity({ name: "somebodys_work", columns: table.columns }), comment: "note" } });
      await tab.page!.pass(3_000);
      left.records = await browser.readRecords();
      await browser.leave(tab);
      left.notes = Object.entries(browser.localStorage).filter(([, value]) => holdsWork(value, "somebodys_work")) as [string, string][];
    });
    // What a page writes while it works, and what it writes when it is left.
    expectAtLeast(1, "records of a page that was open", left.records.length);
    expectAtLeast(1, "records of a page that was left", left.notes.length);

    const [record] = left.records;
    const [[noteName, note]] = left.notes;
    const other = (value: unknown): unknown => JSON.parse(JSON.stringify(value).replaceAll("somebodys_work", "other_work"));
    const findings = new Map<string, string[]>();
    let count = 0;
    /** A value that JSON is written in is taken apart as well. */
    const variants = function* (whole: object) {
      yield* damage(whole);
      for (const [key, value] of Object.entries(whole)) {
        if (!holdsWork(value, "somebodys_work")) continue;
        const inner = damage(JSON.parse(value as string), (part) => ({ ...whole, [key]: JSON.stringify(part) }));
        for (const one of inner) if ([null, 2, 1e308].includes(one.value as number)) yield { ...one, path: `${key}: ${one.path}` };
      }
    };
    const check = async (place: string, whole: object, prepare: (browser: Browser, damaged: unknown) => Promise<void>) => {
      for (const { path, value, damaged } of variants(whole)) {
        count++;
        await visit(server, (browser) => prepare(browser, damaged), async (app, browser) => {
          const names = app.offers.map(({ schema }) => schema.entities.map(({ name }) => name).join());
          const report = (problem: string) => {
            const text = `${problem}: ${place}, ${path}`;
            findings.set(text, [...findings.get(text) ?? [], describeValue(value)]);
          };
          if (!names.includes("other_work")) report("the other draft is not offered");
          if (names.includes("somebodys_work") || !holdsWork(damaged, "somebodys_work")) return;
          const kept = [...await browser.readRecords(), ...Object.values(browser.localStorage).map((text) => ({ value: JSON.parse(String(text)) as unknown }))];
          if (!kept.some(({ value: stored }) => holdsWork(stored, "somebodys_work"))) report("it is not offered and gone");
        });
      }
    };
    const good = { ...record, key: `${String(record.key)}-other`, value: other(record.value) };
    await check("a draft", record.value as object, (browser, damaged) => browser.writeRecords([good, { ...record, value: damaged }]));
    await check("a draft of a page that was left", JSON.parse(note) as object, async (browser, damaged) => {
      browser.localStorage.setItem(noteName, JSON.stringify(damaged));
      await browser.writeRecords([good]);
    });
    expectAtLeast(250, "damaged drafts", count);
    await expectOnlyKnown("damaged-drafts", [...findings].map(([text, values]) => `${text}\n    ${values.join(", ")}`).sort());
  }, TIME_LIMIT);
});
