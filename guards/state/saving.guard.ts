import { afterAll, beforeAll, describe, it } from "vitest";
import { explore, TIME_LIMIT } from "./explore";
import { PROXIES } from "./browser";
import { pickTrouble, runWorld, seen, type Setting, type StepName } from "./world";
import { expectAtLeast, expectOnlyKnown } from "../lib/known";
import { createRandom } from "../lib/random";
import { startServer, type Server } from "../product/state";

const SETTINGS = Object.keys(PROXIES).flatMap((proxy) =>
  (["a project", "a large project", "a row that somebody copied"] as const).map((start): Setting => ({ start, proxy, browser: "a browser with everything" })));

describe("Projects on the server, with a network that fails and somebody else who edits too", () => {
  let server: Server;
  beforeAll(async () => { server = await startServer(); });
  afterAll(() => server.stop());

  /** The app never says that work is saved when it is not, writes over nothing that it has not shown, tells of each save that was refused, and never takes a project for another one of the same name. */
  it("saves what it says it saved, and nothing over the work of others", async () => {
    const cookies = new Map<string, string>();
    server.addEditorSession(cookies);
    const random = createRandom(1);
    const found = await explore({
      random, count: 160, length: 9, settings: SETTINGS, run: runWorld(server, cookies), pickTrouble: pickTrouble(random, 40),
      steps: {
        "edit": 4, "undo": 1, "save": 5, "save as new": 1, "save as an existing one": 1, "save as the same name": 1, "leave it open for a minute": 2,
        "open again": 2, "open another": 1, "open, and cancel": 2, "delete": 1, "somebody else saves": 2, "somebody else deletes": 1,
        "somebody else puts another project in its place": 2,
      } satisfies { [Step in StepName]?: number },
    });
    expectAtLeast(100, "saves", seen.saves);
    expectAtLeast(30, "saves that were refused", seen.refusals);
    expectAtLeast(30, "open projects that were gone or replaced", seen.losses);
    await expectOnlyKnown("saving", found);
  }, TIME_LIMIT);
});
