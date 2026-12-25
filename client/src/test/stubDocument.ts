import { vi } from "vitest";

/**
 * Text measuring needs a canvas, which Node does not have. Import this before
 * anything that measures cards. Every character is 8px wide.
 */
const context = { font: "", measureText: (text: string) => ({ width: text.length * 8 }) };
vi.stubGlobal("document", {
  createElement: () => ({ width: 1, height: 1, getContext: () => context }),
});
