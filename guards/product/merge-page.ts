/**
 * How the guards of folder `merge` use the import dialog in a browser, the way a
 * user does it: by the roles and names of buttons and fields. If the dialog
 * changes, change it here.
 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import type { Browser, Page } from "../../client/node_modules/@playwright/test";

const client = new URL("../../client/", import.meta.url);
const fromClient = createRequire(new URL("package.json", client));

/** The parts of the client's own tools that are used here. */
interface DevServer {
  listen(): Promise<unknown>;
  close(): Promise<void>;
  resolvedUrls: { local: string[] } | null;
}

export interface Notice {
  /** All that the dialog says at the end, without the lines that it lists before. */
  text: string;
  /** How many relations it says it guesses, and how many parts of the SQL it says it skips. */
  guesses: number;
  skipped: number;
}

export interface PageUser {
  /** Loads the app, which starts with an empty diagram. */
  open(): Promise<void>;
  /** Fills in the dialog and presses its button, which imports at once or shows the preview. */
  importSQL(sql: string, mode: "Replace" | "Smart Merge"): Promise<Notice>;
  /** What the preview says above its lists. Null if there is no preview. */
  readSummary(): Promise<string | null>;
  /** The relations that the preview lists as removed, such as `orders.a -> users.id`. */
  readRemoved(): Promise<string[]>;
  /** Ticks a table that the SQL leaves out. */
  tick(table: string): Promise<void>;
  apply(): Promise<void>;
  /** Opens a file with SQL in the dialog. Returns the CPU time in milliseconds that the page itself needs until the SQL is read. */
  openFile(sql: string): Promise<number>;
  /** Closes what is open and exports the diagram as JSON. */
  readJSON(): Promise<string>;
  stop(): Promise<void>;
}

const { chromium } = fromClient("@playwright/test") as { chromium: { executablePath(): string; launch(options: { executablePath?: string }): Promise<Browser> } };
/** `CHROME_PATH` names another browser than the one that the client's tests install. */
const executablePath = process.env.CHROME_PATH || undefined;
/**
 * False where nobody has installed a browser. Where one has to be there, starting the page says what is wrong with it.
 * It is started to know, because Playwright names the path of the whole browser even if only its headless shell is installed.
 */
export const hasBrowser = Boolean(process.env.CI || executablePath) || await chromium.launch({ executablePath }).then(async (browser) => {
  await browser.close();
  return true;
}, () => false);

export async function startPage(): Promise<PageUser> {
  const { createServer } = await import(fromClient.resolve("vite")) as { createServer(options: object): Promise<DevServer> };
  const server = await createServer({
    root: client.pathname,
    // A cache of its own, since other guards can run at the same time.
    cacheDir: "node_modules/.vite-guards-merge",
    logLevel: "error",
    server: { port: 0, host: "127.0.0.1", hmr: false },
  });
  await server.listen();
  const browser = await chromium.launch({ executablePath });
  const context = await browser.newContext({ acceptDownloads: true, baseURL: server.resolvedUrls!.local[0] });
  // No server: the app keeps the diagram in the browser.
  await context.route("**/api/**", (route) => route.abort());
  await context.addInitScript(() => localStorage.setItem("erd-tool:welcome-dismissed", "1"));
  context.setDefaultTimeout(100_000);
  const page: Page = await context.newPage();
  const button = (name: string | RegExp) => page.getByRole("button", { name, exact: true });
  const dialog = () => page.getByRole("dialog");
  const close = async () => {
    while (await dialog().count() > 0) await dialog().getByRole("button", { name: "Cancel" }).click();
  };
  // A guard that fails can leave the dialog open, and the next one shall not wait for it in vain.
  const openDialog = async () => {
    await close();
    await button("DDL Import").click();
  };

  return {
    async open() {
      await page.goto("/");
      await button("DDL Import").waitFor();
    },
    async importSQL(sql, mode) {
      await openDialog();
      await dialog().getByRole("textbox").fill(sql);
      await dialog().getByRole("radio", { name: mode === "Replace" ? /^Replace/ : /^Smart merge/i }).check();
      const said = (await dialog().innerText()).split("\n");
      await dialog().getByRole("button", { name: mode === "Replace" ? "Import" : /^Continue/ }).click();
      const statuses = (await dialog().count()) > 0 ? await dialog().getByRole("status").allInnerTexts() : [];
      return {
        text: statuses.join("\n").trim(),
        guesses: Number(/Inferred: (\d+)/.exec(said.join("\n"))?.[1]),
        skipped: said.filter((line) => /^Line \d+:/.test(line)).length,
      };
    },
    async readSummary() {
      const description = await dialog().getAttribute("aria-describedby", { timeout: 1000 }).catch(() => null);
      return description && await button(/^Apply/).count() > 0 ? page.locator(`[id="${description}"]`).innerText() : null;
    },
    async readRemoved() {
      const text = await dialog().innerText();
      return [...text.matchAll(/^\u2212 (.+?)->(.+?)\s+[1N]:[1NM]/gm)].map(([, source, target]) => `${source} -> ${target}`).sort();
    },
    async tick(table) {
      await dialog().getByRole("checkbox", { name: `Delete ${table}`, exact: true }).check();
    },
    async apply() {
      await dialog().getByRole("button", { name: /^Apply/ }).click();
    },
    async openFile(sql) {
      await openDialog();
      const devTools = await context.newCDPSession(page);
      await devTools.send("Performance.enable", { timeDomain: "threadTicks" });
      const readTime = async () => (await devTools.send("Performance.getMetrics")).metrics.find(({ name }) => name === "TaskDuration")!.value * 1000;
      const start = await readTime();
      const choosing = page.waitForEvent("filechooser");
      await dialog().getByRole("button", { name: /^Open/ }).click();
      await (await choosing).setFiles({ name: "large.sql", mimeType: "text/plain", buffer: Buffer.from(sql) });
      await dialog().getByText(/^Tables: [1-9]/).waitFor();
      return await readTime() - start;
    },
    async readJSON() {
      await close();
      const downloading = page.waitForEvent("download");
      await button(/^Export/).click();
      await page.getByRole("menuitem", { name: /JSON/ }).click();
      return readFileSync(await (await downloading).path(), "utf8");
    },
    async stop() {
      await browser.close();
      await server.close();
    },
  };
}
