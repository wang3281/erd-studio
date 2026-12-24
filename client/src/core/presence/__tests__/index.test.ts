import { afterEach, describe, expect, it, vi } from "vitest";
import { sendPresence } from "../index";

afterEach(() => vi.unstubAllGlobals());

function stubFetch(response: unknown, ok = true) {
  const fetchMock = vi.fn<(url: string, init: RequestInit) => Promise<unknown>>()
    .mockResolvedValue({ ok, json: async () => response });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

describe("sendPresence", () => {
  it("encodes the project name and drops malformed members", async () => {
    const fetchMock = stubFetch({
      members: [{ id: "a", name: "다은", role: "editor", self: true }, { id: "b", role: "root" }, { name: "no id" }, null],
    });
    expect(await sendPresence("쇼핑/몰", { clientId: "x".repeat(16) })).toEqual([
      { id: "a", name: "다은", role: "editor", self: true },
      { id: "b", name: null, role: "viewer", self: false },
    ]);
    expect(fetchMock.mock.calls[0][0]).toBe(`/api/presence/${encodeURIComponent("쇼핑/몰")}`);
  });

  it("is quiet when the server refuses or is away", async () => {
    stubFetch({}, false);
    expect(await sendPresence("p", { clientId: "x".repeat(16) })).toBeNull();
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("offline"); }));
    expect(await sendPresence("p", { clientId: "x".repeat(16) })).toBeNull();
  });
});
