import { afterEach, describe, expect, it, vi } from "vitest";
import { copyText } from "../clipboard";

afterEach(() => vi.unstubAllGlobals());

describe("copyText", () => {
  it("uses the clipboard API when it is available", async () => {
    const writeText = vi.fn(async () => {});
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    expect(await copyText("hello")).toBe(true);
    expect(writeText).toHaveBeenCalledWith("hello");
  });

  it("falls back to a selection on plain HTTP and cleans up", async () => {
    const field = { style: {}, select: vi.fn(), remove: vi.fn(), value: "" };
    const append = vi.fn();
    vi.stubGlobal("navigator", {});
    vi.stubGlobal("HTMLElement", class {});
    vi.stubGlobal("document", {
      activeElement: null,
      createElement: () => field,
      querySelector: () => null,
      body: { append },
      execCommand: () => true,
    });
    expect(await copyText("hello")).toBe(true);
    expect(field.value).toBe("hello");
    expect(append).toHaveBeenCalledWith(field);
    expect(field.remove).toHaveBeenCalled();
  });
});
