import { createRequire } from "node:module";
import { Browser, PROXIES, Tab, TROUBLES, type Kind, type Trouble } from "./browser";
import type { createRandom } from "../lib/random";
import { createEntity, loadApp, type App, type AppState, type ERDSchema, type Server, type Told } from "../product/state";

export const { IDBFactory } = createRequire(new URL("../../client/package.json", import.meta.url))("fake-indexeddb") as { IDBFactory: new () => IDBFactory };

/** What is open at the start, what is between the app and the server, and what runs the app. */
export type Setting = { start: "a project" | "a large project" | "a row that somebody copied" | "an empty page and a draft of a tab that was closed"; proxy: string; browser: Kind };

const PLAIN = {
  "edit": (world) => world.edit(),
  "undo": (world) => world.undo(),
  "move the camera": (world) => world.pan(),
  "wait a moment": (world) => world.wait(),
  "reload": (world) => world.reload(),
  "crash": (world) => world.reload({ crash: true }),
  "close and open again": (world) => world.close({ isOpenedAgain: true }),
  "close, and go to the other tab": (world) => world.close(),
  "go to another site and open again": (world) => world.reload({ keep: true }),
  "go back": (world) => world.goBack(),
  "go to the other tab": (world) => world.switchTab(),
  "restore": (world) => world.restore(0),
  "restore the last one": (world) => world.restore(-1),
  "discard": (world) => world.discard(),
  "somebody else saves": (world) => world.changeElsewhere(),
  "somebody else deletes": (world) => world.deleteElsewhere(),
  "somebody else puts another project in its place": (world) => world.replaceElsewhere(),
  "the browser closes the database": (world) => world.closeDatabase(),
  "the disk is full": (world) => world.fillDisk(),
  "the disk has room again": (world) => world.freeDisk(),
} satisfies Record<string, (world: World) => void | Promise<void>>;
const ASKING = {
  "save": (world) => world.save(),
  "save as new": (world) => world.saveAs(`${world.project} copy ${++world.copies}`),
  "save as an existing one": (world) => world.saveAs(world.other),
  "save as the same name": (world) => world.saveAs(world.project),
  "open again": (world) => world.open(world.project),
  "open another": (world) => world.open(world.other),
  "open, and cancel": (world) => world.open(world.project, false),
  "delete": (world) => world.remove(),
  "leave it open for a minute": (world) => world.leaveOpen(),
} satisfies Record<string, (world: World) => Promise<void>>;
type PlainStep = keyof typeof PLAIN;
type AskingStep = keyof typeof ASKING;
export type StepName = PlainStep | AskingStep;
const TROUBLE_NAMES = Object.keys(TROUBLES) as Trouble[];
/** A step, and for the ones that ask the server what goes wrong on the way: `save`, or `save, but answer lost`. */
type Step = StepName | `${AskingStep}, but ${Trouble}`;

/** The work on a canvas or in a draft: what tables there are. Each edit adds one, so no two are the same. */
const workOf = ({ entities }: ERDSchema) => entities.map(({ name }) => name).join();
const tablesOf = (work: string | null): string[] => (work ? work.split(",") : []);
const createProject = (name: string, tables: number): ERDSchema => ({
  version: 1, name, relations: [], viewport: { x: 0, y: 0, zoom: 1 },
  entities: Array.from({ length: tables }, (_, index) =>
    ({ ...createEntity({ name: `start_${index}`, comment: "x".repeat(tables > 1 ? 1_000 : 1) }), id: `e${index}` })),
});

/** The app as it runs in one page. */
interface Visit {
  app: App;
  /** The project on the canvas, by the name that it was opened or saved under. */
  name: string | null;
  /** Which of the projects that had this name it is. Missing if the answer was so slow that nobody knows. */
  uid?: string | null;
  /** The work that had time to be written down. */
  written?: string;
  /** Whether the address named a project, which the view in it belongs to. */
  isLinked: boolean;
}
interface Place {
  tab: Tab;
  visit?: Visit;
  cached?: Visit;
  /** All that was worked on in this tab. */
  own: Set<string>;
}
const createPlace = (): Place => ({ tab: new Tab(), own: new Set() });
let worlds = 0;
/** What all worlds together have seen, so that a guard can tell that it still sees something. */
export const seen = { saves: 0, refusals: 0, offers: 0, losses: 0 };

/**
 * One person with two tabs, somebody else who works on the same project, and
 * the real server. The world keeps its own account of what happened. Whatever the
 * app says or does against it is a problem.
 */
export class World {
  readonly problems = new Set<string>();
  readonly project = `project ${++worlds}`;
  readonly other = `other ${worlds}`;
  copies = 0;
  private edits = 0;
  private readonly browser: Browser;
  private places = [createPlace(), createPlace()];
  private here = this.places[0];
  /** Unsaved work that the app has to keep, as far as it can know. */
  private readonly works = new Set<string>();
  /** Work that was in the browser's storage for a while already. */
  private readonly settled = new Set<string>();
  /** Work that may be offered or not: edits of the last second before a crash, or made on a full disk. */
  private readonly unsure = new Set<string>();
  private readonly restored = new Set<string>();
  /** Work that the back button brings back, although it was offered in the meantime. */
  private readonly doubled = new Set<string>();
  /** All tables that were on a canvas of this person at some time. */
  private readonly shown = new Set<string>();
  /** All tables that were in the project on the server at some time. */
  private readonly published = new Set<string>();
  /** How often the app has brought in what somebody else saved. */
  private merges = 0;
  /** What was on the canvas since a save began, because the app may save again with what it has merged. */
  private readonly merged = new Set<string>();
  /** Which project a table was made for, as a number. All that is there at the start is 0. */
  private readonly origins = new Map<string, number>();
  /** That of the project on the server. */
  private origin = 0;
  /** Whether somebody else changed the project, and this person has not been shown. */
  private isNews = false;
  /** How often the project was changed or deleted other than by a save of this person. */
  private changes = 0;
  private trouble: Trouble | null = null;

  constructor(private readonly server: Server, cookies: Map<string, string>, private readonly setting: Setting) {
    this.browser = new Browser(new IDBFactory(), (path, init) => server.serve(cookies, path, init), setting.browser);
    this.browser.proxy = PROXIES[setting.proxy];
    this.browser.isDiskFull = setting.browser === "a browser that blocks storage";
  }

  private get visit(): Visit { return this.here.visit!; }
  private get app(): App { return this.visit.app; }
  private get work(): string { return workOf(this.app.state.schema); }
  private get stored(): string | null {
    const schema = this.server.read(this.project);
    return schema && workOf(schema);
  }
  private report(problem: string): void { this.problems.add(problem); }
  private originsOf(work: string | null): number[] { return [...new Set(tablesOf(work).map((table) => this.origins.get(table) ?? 0))]; }
  /** Whether the project that is open there is gone, or another one has its name. */
  private isLost({ name, uid }: Visit): boolean { return name === this.project && uid !== undefined && uid !== this.server.identify(name); }

  async begin(): Promise<void> {
    const schema = createProject(this.project, this.setting.start === "a large project" ? 80 : 1);
    this.server.write(this.project, this.setting.start === "a row that somebody copied" ? { ...schema, name: `${this.project} original` } : schema);
    this.server.write(this.other, createProject(this.other, 2));
    if (this.setting.start !== "an empty page and a draft of a tab that was closed") return this.load(this.here, `/?project=${encodeURIComponent(this.project)}`);
    await this.load(this.here, "/");
    await this.edit();
    await this.pan();
    await this.close({ isOpenedAgain: true });
  }

  private async load(place: Place, url: string): Promise<void> {
    this.here = place;
    await this.browser.load(place.tab, url, async () => {
      const app = await loadApp();
      app.onMerge = (before, after) => this.follow(place, before, after);
      app.onLetGo = (before, after) => this.letGo(place, before, after);
      place.visit = { app, name: null, isLinked: url.includes("project=") };
    });
    if (!this.app.state.persistence.hasPersistedProject) return;
    this.visit.name = new URLSearchParams(url.slice(1)).get("project");
    this.visit.uid = this.server.identify(this.visit.name!);
  }

  /** Law: when the app brings in what somebody else saved, it takes all of it, and keeps all that is unsaved here. */
  private follow({ own }: Place, before: AppState, after: AppState): void {
    const [from, to] = [before, after].map(({ schema }) => workOf(schema));
    if (from === to) return;
    const isKept = (table: string) => tablesOf(to).includes(table);
    this.look(from);
    if (tablesOf(from).some((table) => !this.published.has(table) && !isKept(table))) this.report("loses unsaved work when it brings in the work of others");
    if (tablesOf(this.stored).some((table) => !this.shown.has(table) && !isKept(table))) this.report("leaves out what somebody else saved when it brings it in");
    this.look(to);
    this.merges++;
    this.merged.add(to);
    this.isNews = false;
    this.works.delete(from); // It goes on together with the work of others.
    if (!after.persistence.dirty) return;
    this.works.add(to);
    own.add(to);
    if (this.browser.isDiskFull) this.unsure.add(to);
  }
  /** Law: unsaved work stays as it is when its project is gone or replaced. Without any, the app shows what has the name now, and nothing of it gets lost or mixed. */
  private letGo({ visit, own }: Place, before: AppState, after: AppState): void {
    const [from, to] = [before, after].map(({ schema }) => workOf(schema));
    seen.losses++;
    if (visit!.name !== null && visit!.uid && visit!.uid === this.server.identify(visit!.name)) this.report("lets go of a project that is still there");
    this.isNews = false;
    if (after.persistence.hasPersistedProject) {
      if (before.persistence.dirty) this.report("loses unsaved work when another project has the name");
      this.look(to);
      this.merges++;
      // A slow answer can be about an earlier one.
      Object.assign(visit!, { name: this.project, uid: to === this.stored ? this.server.identify(this.project) : undefined });
      return;
    }
    visit!.name = null;
    if (to !== from || after.persistence.dirty !== before.persistence.dirty) this.report("changes what is on the canvas when its project is gone");
    if (!after.persistence.lostProject) this.report("does not say that the project is gone");
    if (after.persistence.dirty) own.add(to);
  }
  /** Law: no work of one project gets into another one with its name, neither on a canvas nor on the server. */
  private checkOrigins(): void {
    const works = this.places.flatMap(({ visit }) => (visit ? [workOf(visit.app.state.schema)] : []));
    if ([this.stored, ...works].some((work) => this.originsOf(work).length > 1)) this.report("mixes a project with another one of the same name");
    for (const { visit } of this.places) {
      if (visit?.name !== this.project || visit.uid === undefined || this.isLost(visit)) continue;
      const [origin] = this.originsOf(workOf(visit.app.state.schema));
      if (origin !== undefined && origin !== this.origin) this.report("shows the work of a project that is gone as the one that has its name");
    }
  }
  private look(work: string): void { tablesOf(work).forEach((table) => this.shown.add(table)); }

  async take(step: Step): Promise<void> {
    this.look(this.work);
    tablesOf(this.stored).forEach((table) => this.published.add(table));
    const { merges } = this;
    const toldBefore = this.app.messages.length;
    const wasGone = this.stored === null;
    const { app } = this;
    const [name, trouble] = step.split(", but ") as [PlainStep | AskingStep, Trouble | undefined];
    const page = this.here.tab.page!;
    await page.pass(100); // Nobody is faster.
    const isWaiting = page.isWaiting;
    this.trouble = trouble ?? null;
    page.trouble = this.trouble;
    await (name in ASKING ? ASKING[name as AskingStep] : PLAIN[name as PlainStep])(this);
    if (this.here.tab.page) this.here.tab.page.trouble = null;
    // A slow answer arrives after the step that follows.
    if (isWaiting && this.here.tab.page === page) await page.receive();
    if (this.merges > merges && this.app === app && app.messages.length === toldBefore) this.report("brings in the work of others without a word");
    if (wasGone && this.stored !== null && !["save as the same name", "somebody else puts another project in its place"].includes(name)) this.report("brings back a project that was deleted, without being asked");
    this.checkOrigins();
  }

  // What the person does.

  private change(act: () => void): Promise<void> {
    if (this.app.state.persistence.dirty) this.works.delete(this.work); // It goes on as something else.
    act();
    return this.here.tab.page!.settle().then(() => this.note());
  }
  /** Counts what is on the canvas as unsaved work, if the app says so. */
  private note(): void {
    if (this.work === "" || !this.app.state.persistence.dirty) return;
    this.works.add(this.work);
    this.here.own.add(this.work);
    if (this.browser.isDiskFull) this.unsure.add(this.work);
  }
  edit(): Promise<void> {
    const name = `edit_${++this.edits}`;
    const [origin = this.visit.name === this.project ? this.origin : this.edits] = this.originsOf(this.work);
    this.origins.set(name, origin);
    return this.change(() => this.app.dispatch({ type: "ADD_ENTITY", entity: createEntity({ name }) }));
  }
  undo(): Promise<void> { return this.change(() => this.app.dispatch({ type: "UNDO" })); }

  async pan(): Promise<void> {
    const { dirty } = this.app.state.persistence;
    this.app.dispatch({ type: "SET_VIEWPORT", viewport: { offsetX: -5 * ++this.edits, offsetY: 7, zoom: 1.5 } });
    await this.here.tab.page!.settle();
    if (this.app.state.persistence.dirty !== dirty) this.report("moving the camera counts as a change");
  }

  async wait(): Promise<void> {
    await this.passTime(3_000);
    this.noteWritten();
  }
  /** What was merged in the last moment needs time to be written down, like an edit. */
  private async passTime(ms: number): Promise<void> {
    let merges;
    do {
      merges = this.merges;
      await this.here.tab.page!.pass(ms);
      ms = 3_000;
    } while (this.merges > merges);
  }
  private noteWritten(): void {
    const { dirty, browserDraftAvailable } = this.app.state.persistence;
    if (!dirty || this.work === "") return;
    if (!this.browser.isDiskFull) {
      this.visit.written = this.work;
      this.settled.add(this.work);
      this.unsure.delete(this.work);
    } else if (this.visit.written !== this.work && browserDraftAvailable) this.report("does not say that the browser keeps no copy");
  }

  /** Runs what asks the server. With a slow answer, `judge` has to wait for it. */
  private async ask(run: () => Promise<Told>, judge: (told: Told) => void): Promise<void> {
    const { app } = this;
    const page = this.here.tab.page!;
    let isDone = false;
    void run().then((told) => {
      isDone = true;
      if (this.app === app) judge(told);
    });
    do await page.settle(); while (!isDone && !page.isWaiting);
  }

  save(): Promise<void> {
    const judge = this.watchSave();
    return this.ask(() => this.app.save(), judge);
  }

  /** The app saves by itself every now and then. */
  async leaveOpen(): Promise<void> {
    const page = this.here.tab.page!;
    const isDue = this.app.state.persistence.dirty && this.app.state.persistence.hasPersistedProject;
    const judge = this.watchSave();
    await this.passTime(60_000);
    this.noteWritten();
    if (this.stored === this.work) this.settleWork(this.work);
    if (!page.isWaiting && this.isLost(this.visit)) this.report("does not notice that the project is gone");
    if (!isDue || page.isWaiting) return;
    // It tries twice in a minute, so on a good day it is done now, or somebody has to decide.
    if (!this.app.state.persistence.hasPersistedProject) judge("not there");
    else if (!this.app.state.persistence.dirty) judge("done");
    else if (this.isNews) judge("conflict");
  }

  /** Remembers how things are before a save. The function that it returns compares them with the outcome. */
  private watchSave(): (told: Told) => void {
    const { work, trouble, stored: before, changes } = this;
    const isProject = this.visit.name === this.project;
    const isLost = this.isLost(this.visit);
    this.merged.clear();
    return (told) => {
      if (told === "not possible now" || told === "busy") return;
      seen[told === "done" ? "saves" : "refusals"]++;
      const isOverlapped = this.changes !== changes; // The answer was slow, and is about how it was before.
      if (isProject && !isOverlapped) {
        const after = this.stored;
        if (tablesOf(before).some((table) => !this.shown.has(table) && !tablesOf(after).includes(table))) this.report("overwrites what somebody else saved, which was never on this canvas");
        else if (told === "done" && after !== work && !this.merged.has(after ?? "")) this.report("says that it is saved, but it is not");
        else if (!trouble && isLost && told !== "not there") this.report(`does not say that somebody else deleted the project, but: ${told}`);
        if (!trouble && !isLost && told !== "done") this.report(`refuses to save (${told}), although nothing is in the way`);
      }
      if (told !== "done") return;
      this.settleWork(work);
      if (this.stored !== null && this.merged.has(this.stored)) this.settleWork(this.stored);
      if (isProject && !isOverlapped) this.isNews = false;
    };
  }

  saveAs(name: string): Promise<void> {
    const { work, trouble, visit, changes } = this;
    const before = this.server.read(name);
    return this.ask(() => this.app.save(name), (told) => {
      if (told === "not possible now" || told === "busy") return;
      // The answer was slow, and is about how it was before.
      const isOverlapped = name === this.project && this.changes !== changes;
      const after = isOverlapped ? null : this.server.read(name);
      if (before && after && workOf(before) !== workOf(after)) this.report("Save As replaces a project that was there");
      if (told === "done" && !isOverlapped && (!after || workOf(after) !== work)) this.report("says that it is saved, but it is not");
      if (!trouble && told !== (before ? "conflict" : "done")) this.report(`Save As ends in: ${told}`);
      if (told !== "done") return;
      this.settleWork(work);
      visit.name = name;
      visit.uid = isOverlapped ? undefined : this.server.identify(name);
      if (name === this.project && !isOverlapped) [this.origin = this.origin] = this.originsOf(work);
    });
  }

  /** Counts work as saved, unless it is waiting in an offer as well. */
  private settleWork(work: string): void {
    if (!this.places.some(({ visit }) => visit?.app.offers.some(({ schema }) => workOf(schema) === work))) this.works.delete(work);
  }

  open(name: string, isWanted = true): Promise<void> {
    const { trouble, visit, changes } = this;
    return this.ask(() => this.app.open(name, () => isWanted), (told) => {
      const stored = this.server.read(name);
      if (!isWanted) return;
      if (told === "done") Object.assign(visit, { name, uid: this.changes === changes ? this.server.identify(name) : undefined });
      if (name === this.project && told === "done") this.isNews = false;
      if (!trouble && told !== (stored ? "done" : "not there")) this.report(`cannot open a project: ${told}`);
    });
  }

  async remove(): Promise<void> {
    const { trouble } = this;
    const isThere = this.stored !== null;
    this.here.tab.page!.trouble = null;
    await this.app.list(); // The dialog shows the list first.
    this.here.tab.page!.trouble = trouble;
    await this.ask(() => this.app.remove(this.project), (told) => {
      if (told === "done" && this.stored !== null) this.report("says that it is deleted, but it is not");
      if (!trouble && isThere && told !== "done") this.report(`cannot delete a project: ${told}`);
      if (told !== "done") return;
      this.changes++;
      this.isNews = false;
    });
  }

  async changeElsewhere(): Promise<void> {
    if (this.stored === null) return;
    this.server.write(this.project, this.createElsewhere());
    this.isNews = true;
    this.changes++;
  }
  private createElsewhere(): ERDSchema {
    const name = `elsewhere_${++this.edits}`;
    this.origins.set(name, this.origin);
    return { ...createProject(this.project, 1), entities: [createEntity({ name })] };
  }
  async replaceElsewhere(): Promise<void> {
    this.origin = this.edits + 1;
    this.server.replace(this.project, this.createElsewhere());
    this.isNews = true;
    this.changes++;
  }
  async deleteElsewhere(): Promise<void> {
    if (this.stored !== null) this.isNews = true;
    this.server.remove(this.project);
    this.changes++;
  }

  async restore(place: number): Promise<void> {
    const offer = this.app.offers.at(place);
    if (!offer) return;
    const offered = workOf(offer.schema);
    await this.app.restore(this.app.offers.indexOf(offer));
    await this.here.tab.page!.settle();
    this.visit.name = null;
    // On a full disk it cannot be moved, so it stays where it is. And another page may have taken it since it was offered here.
    if (this.browser.isDiskFull || this.restored.has(offered)) this.doubled.add(offered);
    this.restored.add(offered);
    if (this.work !== offered) this.report("restores something else than it offered");
    if (!this.app.state.persistence.dirty) this.report("a restored draft counts as saved");
    const { viewport } = this.app.state;
    const { x, y } = offer.schema.viewport;
    const isMoved = viewport.offsetX !== x || viewport.offsetY !== y;
    if (isMoved && !this.visit.isLinked && !this.here.own.has(offered)) this.report("shows the work of another tab with the view of this one");
    this.here.own.add(offered);
  }
  async discard(): Promise<void> {
    if (this.app.offers.length === 0) return;
    const work = workOf(this.app.offers[0].schema);
    this.works.delete(work);
    if (this.doubled.has(work)) this.unsure.add(work);
    this.app.discard(0);
    await this.here.tab.page!.settle();
  }

  private async leave({ crash = false, keep = false } = {}): Promise<void> {
    const { here, work, visit } = this;
    if (visit.written !== work && (crash || this.browser.isDiskFull)) { // Nobody can promise that.
      this.works.delete(work);
      this.unsure.add(work);
      here.own.forEach((earlier) => this.unsure.add(earlier));
    }
    await this.browser.leave(here.tab, { crash, keep });
    if (!keep) return;
    here.cached = visit;
    this.doubled.add(work);
  }

  /** The tab stays, and with it what a browser remembers for a tab. */
  async reload({ crash = false, keep = false } = {}): Promise<void> {
    const { here, work } = this;
    const { search } = here.tab.page!.window.location;
    const shown = JSON.stringify(this.app.state.schema);
    const isUnsaved = this.works.has(work);
    await this.leave({ crash, keep });
    await this.load(here, keep ? "/" : `/${search}`);
    const place = this.app.offers.findIndex(({ schema }) => workOf(schema) === work);
    if (!isUnsaved || place < 0) return;
    if (place > 0) this.report("offers other work before what this tab was working on");
    else if (!crash && !this.browser.isDiskFull && JSON.stringify(this.app.offers[0].schema) !== shown) this.report("offers what this tab was working on in another form");
  }

  async close({ isOpenedAgain = false } = {}): Promise<void> {
    await this.leave();
    const place = createPlace();
    this.places[this.places.indexOf(this.here)] = this.here = place;
    if (isOpenedAgain) await this.load(place, "/");
    else await this.switchTab();
  }

  async goBack(): Promise<void> {
    const { here } = this;
    const { cached } = here;
    if (!cached) return;
    const isLost = this.browser.isDiskFull && this.visit.written !== this.work;
    if (isLost) this.unsure.add(this.work);
    await this.browser.goBack(here.tab);
    [here.visit, here.cached] = [cached, undefined];
    this.note();
  }

  async switchTab(): Promise<void> {
    const next = this.places.find((place) => place !== this.here)!;
    if (next.tab.page) {
      this.here = next;
      this.browser.current = next.tab.page;
    } else await this.load(next, "/");
  }

  async closeDatabase(): Promise<void> {
    for (const database of this.here.tab.page!.databases) {
      database.close();
      const event = { type: "close", initialized: true, eventPath: [] } as unknown as Event; // The form that fake-indexeddb takes.
      database.dispatchEvent(event);
      database.onclose?.(event); // Which it leaves out.
    }
  }
  async fillDisk(): Promise<void> {
    this.browser.isDiskFull = this.browser.localStorage.isFull = true;
    for (const { visit } of this.places) if (visit && visit.written !== workOf(visit.app.state.schema)) this.unsure.add(workOf(visit.app.state.schema));
  }
  async freeDisk(): Promise<void> {
    if (this.setting.browser !== "a browser that blocks storage") this.browser.isDiskFull = this.browser.localStorage.isFull = false;
  }

  /** Laws that hold after every sequence. Somebody who opens the app once more finds all unsaved work. */
  async end(): Promise<void> {
    const places = this.places.filter(({ tab }) => tab.page);
    const visits = places.map(({ visit }) => visit!.app);
    const open = visits.map(({ state }) => workOf(state.schema));
    /** Everything that is or was on a canvas with changes that are not saved. */
    const inUse = places.filter(({ visit }) => visit!.app.state.persistence.dirty).map(({ visit, own }) => [workOf(visit!.app.state.schema), own] as const);
    const listed = visits.flatMap(({ offers }) => offers.map(({ schema }) => workOf(schema)));
    await this.load(createPlace(), "/");
    const offers = this.app.offers.map(({ schema }) => workOf(schema));
    for (const work of this.works) {
      if (![...open, ...listed, ...offers].includes(work) && !this.unsure.has(work)) {
        this.report(this.settled.has(work) ? "unsaved work is gone" : "unsaved work of the last second is gone");
      }
    }
    seen.offers += offers.length;
    for (const work of offers) {
      if (work === "") this.report("offers an empty canvas");
      else if (this.doubled.has(work)) continue;
      else if (inUse.some(([now, own]) => work === now || (own.has(work) && !this.works.has(work)))) this.report("offers what is open in another tab");
      else if (!this.works.has(work) && !this.unsure.has(work)) this.report("offers what was saved or thrown away");
      else if (offers.indexOf(work) !== offers.lastIndexOf(work)) this.report("offers the same work twice");
    }
  }
}

/** For `explore`: takes the steps from the start and returns what was wrong on the way. */
export const runWorld = (server: Server, cookies: Map<string, string>) => async (setting: Setting, steps: string[]): Promise<Set<string>> => {
  const world = new World(server, cookies, setting);
  await world.begin();
  for (const step of steps) await world.take(step as Step);
  await world.end();
  return world.problems;
};

/** For `explore`: of the steps that ask the server, `share` of 100 meet something that can go wrong on the way. */
export const pickTrouble = (random: ReturnType<typeof createRandom>, share: number) => (step: string): string | null =>
  step in ASKING && random.below(100) < share ? random.pick(TROUBLE_NAMES) : null;
