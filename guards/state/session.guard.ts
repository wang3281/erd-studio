import { afterAll, beforeAll, describe, it } from "vitest";
import { Browser, Tab, type Trouble } from "./browser";
import { explore, TIME_LIMIT } from "./explore";
import { IDBFactory } from "./world";
import { expectAtLeast, expectOnlyKnown } from "../lib/known";
import { createRandom } from "../lib/random";
import { loadApp, startServer, type App, type Server } from "../product/state";

type Setting = { start: "signed out" | "an editor" | "an account" | "an editor with an account"; answer: "a quick first answer" | "a slow first answer" };
const SETTINGS: Setting[] = (["a quick first answer", "a slow first answer"] as const).flatMap((answer) =>
  (["signed out", "an editor", "an account", "an editor with an account"] as const).map((start) => ({ start, answer })));

interface Session { app: App; browser: Browser; tab: Tab; server: Server; cookies: Map<string, string>; report: (problem: string) => void }

/** What a person can do, where the app has a button for it now, and what the server does by itself. */
const STEPS: Record<string, (session: Session) => Promise<unknown> | void> = {
  "unlock": ({ app, server }) => app.state.isEditor ? undefined : app.unlock(server.passwords.editor),
  "unlock as admin": ({ app, server }) => app.state.isEditor ? undefined : app.unlock(server.passwords.admin),
  "unlock with a wrong password": async ({ app, report }) => { if (!app.state.isEditor && await app.unlock("wrong")) report("a wrong password unlocks"); },
  "lock": ({ app }) => app.state.isEditor ? app.lock() : undefined,
  "sign out": ({ app }) => app.state.authUserEmail ? app.signOut() : undefined,
  "the server forgets the editor": ({ server, cookies }) => server.endSession(cookies, "erd-editor-session"),
  "the server forgets the account": ({ server, cookies }) => server.endSession(cookies, "erd-session"),
  "ask the AI": ({ app }) => app.state.canUseAI ? app.askAI() : undefined,
  "save": ({ app }) => app.save("project"),
  "the slow answer arrives": ({ tab }) => tab.page!.receive(),
};
/** With these, the request never reaches the server, so the browser and the server agree on who is signed in. */
const TROUBLES: Trouble[] = ["no connection", "server down", "too many requests"];

/** What the app thinks that this person may do. */
const readRights = ({ state }: App) => ({
  isEditor: state.isEditor, isAdmin: state.isAdmin, canUseAI: state.canUseAI, account: state.authUserEmail, access: state.aiAccessStatus,
});

describe("Who is signed in", () => {
  let server: Server;
  let now = Date.UTC(2030, 0, 1);
  let editors = 0;
  beforeAll(async () => { server = await startServer(); });
  afterAll(() => server.stop());

  /** What a page shows after some steps is what a page that is opened now shows, with the same cookies. */
  async function run({ start, answer }: Setting, steps: string[]): Promise<Set<string>> {
    const problems = new Set<string>();
    const cookies = new Map<string, string>();
    if (start.includes("editor")) server.addEditorSession(cookies);
    if (start.includes("account")) server.addAccountSession(cookies);
    server.remove("project");
    const browser = new Browser(new IDBFactory(), (path, init) => server.serve(cookies, path, init));
    browser.setClock(now += 3_600_000); // The server counts wrong passwords for a while.
    const open = async (trouble: Trouble | null) => {
      const tab = new Tab();
      let app!: App;
      await browser.load(tab, "/", async (page) => {
        page.trouble = trouble;
        app = await loadApp();
      });
      return { tab, app };
    };
    const { tab, app } = await open(answer === "a slow first answer" ? "slow" : null);
    const session: Session = { app, tab, browser, server, cookies, report: (problem) => problems.add(problem) };
    for (const step of steps) {
      const [name, trouble] = step.split(", but ");
      tab.page!.trouble = trouble as Trouble ?? null;
      await STEPS[name](session);
      await tab.page!.settle();
      tab.page!.trouble = null;
    }
    await tab.page!.receive();
    // An ended session shows with the next request that needs it.
    if (steps.some((step) => step.startsWith("the server forgets"))) {
      if (app.state.canUseAI) await app.askAI();
      if (app.state.isEditor) await app.save("another project");
      await tab.page!.settle();
    }
    // An admin may use the AI without an account, so that no answer tells of its end.
    if (app.state.isAdmin && steps.includes("the server forgets the account")) return problems;
    const shown = Object.entries(readRights(app));
    const { app: fresh } = await open(null);
    if (fresh.state.isEditor) editors++;
    const real = Object.values(readRights(fresh));
    const wrong = shown.flatMap(([name, right], index) => right === real[index] ? [] : [`${name}: ${right || "none"} instead of ${real[index] || "none"}`]);
    if (wrong.length > 0) problems.add(`shows ${wrong.join(", ")}`);
    return problems;
  }

  it("is the same before and after a reload", async () => {
    const random = createRandom(3);
    const found = await explore({
      random, count: 80, length: 4, settings: SETTINGS, run,
      steps: {
        "unlock": 3, "unlock as admin": 2, "unlock with a wrong password": 1, "lock": 2, "sign out": 2,
        "the server forgets the editor": 1, "the server forgets the account": 1, "ask the AI": 2, "save": 1, "the slow answer arrives": 2,
      },
      pickTrouble: (step) => ["unlock", "lock", "sign out"].includes(step) && random.next() < 0.2 ? random.pick(TROUBLES) : null,
    });
    expectAtLeast(20, "visits of an editor", editors);
    await expectOnlyKnown("session", found);
  }, TIME_LIMIT);
});
