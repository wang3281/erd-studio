import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sendStartupRequests, takeStartupProject, takeStartupSession } from "../index";
import { login } from "../../auth/index";
import { createSchema } from "../../model/factory";
import { loadProject, saveProject, StorageAuthError } from "../../storage/index";
import { bootstrapSession } from "../../../state/sessionBootstrap";

const requests: string[] = [];
let answerProject: () => Promise<Response>;

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers });
const projectAnswer = (version: number) =>
  json({ schema: createSchema({ name: "shop" }) }, 200, { ETag: `"v${version}"` });

beforeEach(() => {
  requests.length = 0;
  answerProject = async () => projectAnswer(1);
  vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
    const ifMatch = new Headers(init?.headers).get("If-Match");
    requests.push([init?.method ?? "GET", path, ...(ifMatch ? [ifMatch] : [])].join(" "));
    if (path === "/api/auth/me") return json({ ok: true, canEdit: true });
    if (path === "/api/auth/login") return json({ ok: true, role: "editor" });
    return init?.method === "PUT" ? projectAnswer(2) : answerProject();
  }));
});

afterEach(() => {
  void takeStartupSession();
  void takeStartupProject("");
  vi.unstubAllGlobals();
});

describe("startup requests", () => {
  it("asks for the session, and for a project only if the link names one", () => {
    sendStartupRequests("?project=%20my%20shop%20&focus=orders");
    expect(requests).toEqual(["GET /api/auth/me", "GET /api/projects/my%20shop"]);

    for (const search of ["", "?sample=ecommerce", "?project=", `?project=${"x".repeat(300)}`]) {
      requests.length = 0;
      sendStartupRequests(search);
      expect(requests).toEqual(["GET /api/auth/me"]);
    }
  });

  it("uses the session answer once", async () => {
    sendStartupRequests("");
    const getSessionInfo = vi.fn(async () => { throw new Error("offline"); });
    const start = () => {
      const dispatch = vi.fn();
      return bootstrapSession({ getSessionInfo, getSessionGeneration: () => 0, dispatch }).promise.then(() => dispatch);
    };
    expect(await start()).toHaveBeenCalledWith({ type: "SET_AUTH", isEditor: true, isAdmin: false });
    expect(getSessionInfo).not.toHaveBeenCalled();
    await start();
    expect(getSessionInfo).toHaveBeenCalledTimes(1);
    expect(requests).toEqual(["GET /api/auth/me"]);
  });

  it("opens the link with the early answer, and saves with the version in it", async () => {
    sendStartupRequests("?project=shop");
    const schema = await loadProject("shop", { quietAuthFailure: true });
    await saveProject(schema!);
    expect(requests).toEqual(["GET /api/auth/me", "GET /api/projects/shop", 'PUT /api/projects/shop "v1"']);
  });

  it.each([
    ["a connection that dropped", async () => { throw new TypeError("Failed to fetch"); }, TypeError],
    ["a private project", async () => json({}, 401), StorageAuthError],
    ["too many requests", async () => json({}, 429), Error],
  ])("reports %s, and asks again on the next attempt", async (_name, answer, error) => {
    answerProject = answer;
    sendStartupRequests("?project=shop");
    await expect(loadProject("shop", { quietAuthFailure: true })).rejects.toThrow(error);
    expect(requests).toHaveLength(2);

    answerProject = async () => projectAnswer(1);
    expect(await loadProject("shop", { quietAuthFailure: true })).toMatchObject({ name: "shop" });
    expect(requests).toHaveLength(3);
  });

  it("does not use an answer from before the project was unlocked", async () => {
    answerProject = async () => json({}, 401);
    sendStartupRequests("?project=shop");
    await login("secret");
    answerProject = async () => projectAnswer(1);
    expect(await loadProject("shop", { quietAuthFailure: true })).toMatchObject({ name: "shop" });
  });

  it("does not use the answer for a project that is opened from the list, or for another one", async () => {
    sendStartupRequests("?project=shop");
    requests.length = 0;
    await loadProject("shop");
    await loadProject("other", { quietAuthFailure: true });
    expect(requests).toEqual(["GET /api/projects/shop", "GET /api/projects/other"]);
  });
});
