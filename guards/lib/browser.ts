/** What the pure parts of the client ask of a browser: the width of a text, here 7 pixels a character. */
if (typeof document === "undefined") {
  const context = { font: "", measureText: (text: string) => ({ width: text.length * 7 }) };
  const fonts = Object.assign(new Set(), { addEventListener() {} });
  Object.assign(globalThis, { document: { fonts, createElement: () => ({ getContext: () => context }) } });
}
