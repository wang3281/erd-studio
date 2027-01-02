/**
 * Only the files of this folder know how ERD Studio is built. If a function
 * moves or changes its form, change it here. The guards stay as they are.
 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { vi } from "vitest";
import { createSuggestedRelation, resolveAISuggestions } from "../../client/src/core/ai/resolve";
import { resolveDomains } from "../../client/src/core/model/domains";
import { createColumn, createEntity, createRelation } from "../../client/src/core/model/factory";
import type { Cardinality, Entity, ERDSchema, Relation } from "../../client/src/core/model/types";
import { exportToJSON, importFromJSON, importFromJSONFile } from "../../client/src/core/storage/index";
import { createArrangedSample } from "../../client/src/diagram/sample";
import { withHistory } from "../../client/src/state/history";
import { createInitialState, reducer } from "../../client/src/state/reducer";
import type { Action, AppState } from "../../client/src/state/types";

export type { Action, AppState, Cardinality, Entity, ERDSchema, Relation };
export { createArrangedSample, createColumn, createEntity, createInitialState, createRelation, exportToJSON, importFromJSON, importFromJSONFile };

/** The configuration that people are told to copy for nginx in front of the server. */
export const readProxyConfig = (): string => readFileSync(new URL("../../deploy/nginx/erd.conf", import.meta.url), "utf8");

/** What the app does with each action, with undo and redo. */
export const reduce = withHistory(reducer);

/** How many steps can be undone. */
export const countSteps = ({ history }: AppState): number => history.length;
/** How many steps that were undone can be done again. */
export const countUndone = ({ future }: AppState): number => future.length;

export const getDomainKeys = (entities: Entity[]): string[] => [...new Set([...resolveDomains(entities).values()].map(({ key }) => key))];

/** The relations that the app draws when a person ticks every suggestion that can be ticked. */
export function acceptSuggestions({ entities, relations }: ERDSchema, pairs: [string, string, string, string][]): Relation[] {
  const suggestions = pairs.map(([sourceEntityName, sourceColumnName, targetEntityName, targetColumnName]) => ({
    sourceEntityName, sourceColumnName, targetEntityName, targetColumnName,
    cardinality: "N:1" as const, reasoning: "", confidence: "high" as const,
  }));
  return resolveAISuggestions(suggestions, entities, relations)
    .filter(({ unresolvable, duplicate }) => !unresolvable && !duplicate)
    .map(createSuggestedRelation);
}

/** What a person is told after they asked for something. */
export type Told = "done" | "sign in first" | "conflict" | "too large" | "not there" | "failed" | "busy" | "not possible now";

/** A server with an empty database, as `npm start` runs it. */
export async function startServer() {
  const { createServerApp } = await import("../../server/src/index");
  const { hashSessionToken } = await import("../../server/src/auth");
  const passwords = { editor: "edit password", admin: "admin password" };
  const { app, db } = await createServerApp({
    dbPath: ":memory:", editPassword: passwords.editor, adminPassword: passwords.admin, logger: false, appBaseUrl: "https://erd.example",
  });
  const serve = async (cookies: Map<string, string>, path: string, init: RequestInit = {}): Promise<Response> => {
    const headers = Object.fromEntries(new Headers(init.headers));
    const answer = await app.inject({
      method: (init.method ?? "GET") as "GET", url: path, payload: init.body as string | undefined,
      headers: { ...headers, origin: "https://erd.example", cookie: [...cookies].map(([name, value]) => `${name}=${value}`).join("; ") },
    });
    for (const line of [answer.headers["set-cookie"] ?? []].flat()) {
      const [, name, value] = /^([^=]+)=([^;]*)/.exec(line)!;
      if (value) cookies.set(name, value);
      else cookies.delete(name);
    }
    const isEmpty = answer.statusCode === 204 || answer.statusCode === 304;
    return new Response(isEmpty ? null : answer.payload, { status: answer.statusCode, headers: answer.headers as Record<string, string> });
  };
  const expires = "2099-01-01T00:00:00.000Z";
  let sessions = 0;
  const addCookie = (cookies: Map<string, string>, name: string, create: (hash: string) => unknown) => {
    const token = `token-${++sessions}`;
    create(hashSessionToken(token));
    cookies.set(name, token);
  };
  return {
    passwords, serve,
    /** The project as it is stored, read past the API. */
    read: (name: string): ERDSchema | null => {
      const row = db.getProject(name);
      return row && (JSON.parse(row.schemaJson) as ERDSchema);
    },
    /** What somebody else does to a project, past the API. */
    write: (name: string, schema: ERDSchema) => db.upsertProject(name, JSON.stringify(schema), {}),
    remove: (name: string) => db.deleteProject(name),
    /** Deletes the project and creates another one with its name. The server tells versions apart by the millisecond, so this waits for the next one. */
    replace: (name: string, schema: ERDSchema) => {
      db.deleteProject(name);
      for (const start = performance.now(); performance.now() - start < 2;);
      db.upsertProject(name, JSON.stringify(schema), {});
    },
    /** Another one for each project that has had this name. Null if there is none now. */
    identify: (name: string): string | null => db.getProjectContent(name)?.uid ?? null,
    addEditorSession: (cookies: Map<string, string>) =>
      addCookie(cookies, "erd-editor-session", (hash) => db.createEditorSession("editor", hash, expires)),
    /** A sign-in with GitHub, for an account that may use the AI. */
    addAccountSession: (cookies: Map<string, string>) => {
      const user = db.upsertOAuthUser({ provider: "github", providerUserId: "1", email: "person@example.com" });
      db.setAIAccessGrant({ userId: user.id, provider: "github", providerGrantId: null, status: "enabled", label: "default", expiresAt: null });
      addCookie(cookies, "erd-session", (hash) => db.createSession(user.id, hash, expires));
    },
    /** The server forgets a sign-in, as after its time is over. The browser is not told. */
    endSession: (cookies: Map<string, string>, name: "erd-editor-session" | "erd-session") => {
      const hash = hashSessionToken(cookies.get(name) ?? "");
      if (name === "erd-session") db.deleteSessionByHash(hash);
      else db.deleteEditorSessionByHash(hash);
    },
    stop: async () => {
      await app.close();
      db.close();
    },
  };
}
export type Server = Awaited<ReturnType<typeof startServer>>;

// The hooks of the app only work with the very same React.
const requireFromClient = createRequire(new URL("../../client/package.json", import.meta.url));
const { createElement: h, useEffect, useLayoutEffect, useReducer, useState } = requireFromClient("react") as typeof import("../../client/node_modules/@types/react/index");
const { flushSync } = requireFromClient("react-dom") as typeof import("../../client/node_modules/@types/react-dom/index");
const { createRoot } = requireFromClient("react-dom/client") as typeof import("../../client/node_modules/@types/react-dom/client");

/** A container for React, which draws nothing in it. */
const createRootElement = () => ({
  nodeType: 1, nodeName: "DIV", tagName: "DIV", namespaceURI: "http://www.w3.org/1999/xhtml", ownerDocument: document,
  addEventListener() {}, removeEventListener() {}, textContent: "",
}) as unknown as Element;

/**
 * Loads the app in the page that is open, without its picture. The state and the
 * hooks are those of the app. What App.tsx and the dialogs do around them when a
 * button is pressed is repeated here in short, without their messages.
 */
export async function loadApp() {
  vi.resetModules();
  const { sendStartupRequests } = await import("../../client/src/core/startup/index");
  sendStartupRequests(window.location.search);
  const { withHistory: addHistory } = await import("../../client/src/state/history");
  const { createInitialState: createState, reducer: reduceState } = await import("../../client/src/state/reducer");
  const { bootstrapSession, handleAuthFailEvent } = await import("../../client/src/state/sessionBootstrap");
  const { useBrowserDraft } = await import("../../client/src/hooks/useBrowserDraft");
  const { useViewUrl } = await import("../../client/src/hooks/useViewUrl");
  const { useServerChanges } = await import("../../client/src/hooks/useServerChanges");
  const { resolveCameraMove } = await import("../../client/src/diagram/camera");
  const { executeLockAction, executeUnlockAction } = await import("../../client/src/components/lockToggleController");
  const { inferRelationsWithAI } = await import("../../client/src/core/ai/client");
  const auth = await import("../../client/src/core/auth/index");
  const storage = await import("../../client/src/core/storage/index");
  type CameraMove = import("../../client/src/diagram/camera").CameraMove;

  /** Is told of each merge with what somebody else has saved. */
  let onMerge = (_before: AppState, _after: AppState): void => {};
  /** Is told when the app lets go of a project that is gone or replaced, or opens the one that has its name now. */
  let onLetGo = (_before: AppState, _after: AppState): void => {};
  const change = addHistory(reduceState);
  const appReducer = (before: AppState, action: Action): AppState => {
    const after = change(before, action);
    if (action.type === "MERGE_SERVER_SCHEMA" && after !== before) onMerge(before, after);
    if ((action.type === "LOSE_PROJECT" || action.type === "REOPEN_PROJECT") && after !== before) onLetGo(before, after);
    return after;
  };
  const size = { width: 1200, height: 800 };
  const getCanvasSize = () => size;
  const messages: string[] = [];
  let listed: Awaited<ReturnType<typeof storage.listProjects>> = [];
  let now!: { state: AppState; dispatch: (action: Action) => void; drafts: ReturnType<typeof useBrowserDraft>; view: ReturnType<typeof useViewUrl>; pull: ReturnType<typeof useServerChanges>; setIsSaveRunning: (isRunning: boolean) => void };

  /** What App.tsx does, down to the save that runs every half a minute. */
  function App() {
    const [state, dispatch] = useReducer(appReducer, undefined, createState);
    const [move, moveCamera] = useState<CameraMove | null>(null);
    const [isSaveRunning, setIsSaveRunning] = useState(false);
    const drafts = useBrowserDraft(state, dispatch);
    const view = useViewUrl({ state, dispatch, getCanvasSize, moveCamera, onMissingTables: (names) => messages.push(...names) });
    useEffect(() => bootstrapSession({ getSessionInfo: auth.getSessionInfo, getSessionGeneration: auth.getSessionGeneration, dispatch }).cancel, []);
    useEffect(() => {
      const listener = (event: Event) => handleAuthFailEvent(event, dispatch, (message) => messages.push(message));
      window.addEventListener("erd-auth-fail", listener);
      return () => window.removeEventListener("erd-auth-fail", listener);
    }, []);
    useEffect(() => {
      if (!move) return;
      const context = { schema: state.schema, hiddenEntityIds: new Set(state.view.hiddenEntityIds), detail: state.view.detail, viewport: state.viewport, ...size };
      const viewport = resolveCameraMove(move, context);
      if (viewport) dispatch({ type: "SET_VIEWPORT", viewport });
      // eslint-disable-next-line react-hooks/exhaustive-deps -- once for each move, as on the canvas
    }, [move]);
    const pull = useServerChanges({ state, dispatch, isPaused: isSaveRunning, onMerged: () => messages.push("merged"), onReplaced: () => messages.push("replaced") });
    const { dirty, hasPersistedProject, serverReachable } = state.persistence;
    const savesItself = state.isEditor && serverReachable === true && hasPersistedProject && dirty;
    useEffect(() => {
      if (!savesItself) return;
      const timer = window.setInterval(() => void save(), 30_000);
      return () => window.clearInterval(timer);
    }, [savesItself]);
    useLayoutEffect(() => { now = { state, dispatch, drafts, view, pull, setIsSaveRunning }; });
    return null;
  }
  createRoot(createRootElement()).render(h(App));

  const nameError = (error: unknown): Told => error instanceof storage.StorageAuthError ? "sign in first"
    : error instanceof storage.StorageConflictError ? "conflict"
      : error instanceof storage.StorageSizeError ? "too large" : "failed";
  let isSaving = false;
  /** App.tsx: saveOpenProject and handleSaveAs. */
  const save = async (newName?: string): Promise<Told> => {
    const { schema, documentGeneration, persistence, isEditor } = now.state;
    if (!isEditor || persistence.serverReachable !== true || (newName === undefined && !persistence.hasPersistedProject)) return "not possible now";
    if (isSaving) return "busy";
    isSaving = true;
    now.setIsSaveRunning(true);
    const isCurrent = () => now.state.documentGeneration === documentGeneration;
    now.dispatch({ type: "SET_SAVE_STATE", saveState: "saving", documentGeneration });
    try {
      let savedSchema = schema;
      if (newName !== undefined) await storage.saveProject({ ...schema, name: newName }, { createOnly: true, isCurrent });
      else for (let attempt = 1; ; attempt++) {
        try {
          await storage.saveProject(savedSchema, { isCurrent });
          break;
        } catch (error) {
          if (!(error instanceof storage.StorageConflictError) || !isCurrent()) throw error;
          await now.pull().catch(() => null);
          if (!isCurrent()) return "not there"; // The banner or the message about the other project says it.
          if (attempt === 3) throw error;
          savedSchema = now.state.schema;
        }
      }
      now.dispatch({ type: "MARK_SAVED", savedSchema, name: newName, documentGeneration });
      return "done";
    } catch (error) {
      now.dispatch({ type: "SET_SAVE_STATE", saveState: "error", documentGeneration });
      return nameError(error);
    } finally {
      isSaving = false;
      now.setIsSaveRunning(false);
    }
  };

  return {
    get state() { return now.state; },
    get offers() { return now.drafts.offers; },
    messages,
    set onMerge(listener: typeof onMerge) { onMerge = listener; },
    set onLetGo(listener: typeof onLetGo) { onLetGo = listener; },
    dispatch: (action: Action) => now.dispatch(action),
    save,
    /** ProjectListModal: handleOpen. With `isWanted` false, the dialog was closed before the answer came. */
    open: async (name: string, isWanted = () => true): Promise<Told> => {
      try {
        const schema = await storage.loadProject(name, { isCurrent: isWanted });
        if (!isWanted()) return "done";
        if (!schema) return "not there";
        flushSync(() => now.dispatch({ type: "LOAD_SCHEMA", schema }));
        return "done";
      } catch (error) {
        return nameError(error);
      }
    },
    list: async () => (listed = await storage.listProjects()),
    /** ProjectListModal: handleDelete. */
    remove: async (name: string): Promise<Told> => {
      const { documentGeneration } = now.state;
      try {
        const project = listed.find((entry) => entry.name === name);
        if (!project) return "not there"; // There is no button for it.
        if (await storage.deleteProject(project)) flushSync(() => now.dispatch({ type: "LOSE_PROJECT", documentGeneration }));
        return "done";
      } catch (error) {
        return nameError(error);
      }
    },
    restore: async (index: number) => {
      const draft = await now.drafts.refresh(now.drafts.offers[index]);
      now.view.expectDraft(draft);
      now.drafts.restore(draft);
    },
    discard: (index: number) => now.drafts.discard(now.drafts.offers[index]),
    getLink: () => now.view.getShareUrl(),
    /** LockToggle. */
    unlock: async (password: string): Promise<boolean> => {
      const controller = new AbortController();
      return executeUnlockAction({
        password, loginFn: auth.login, controller, isCurrentController: () => true, dispatch: now.dispatch,
        onSuccess() {}, setError() {}, onSettled() {},
      });
    },
    lock: () => executeLockAction({ logout: auth.logoutEditorSession, dispatch: now.dispatch, setError() {} }),
    /** Toolbar: handleSignOut. */
    signOut: async () => {
      if (!await auth.logoutSession()) return;
      now.dispatch({ type: "SET_AI_ACCESS", canUseAI: false, hasOAuthAIAccess: false, authUserEmail: null, aiAccessStatus: null });
      now.dispatch({ type: "SET_AUTH", isEditor: false, isAdmin: false });
    },
    askAI: () => inferRelationsWithAI({ apiUrl: "/api/ai", model: "any" }, now.state.schema.entities, []).then(() => true, () => false),
  };
}
export type App = Awaited<ReturnType<typeof loadApp>>;
