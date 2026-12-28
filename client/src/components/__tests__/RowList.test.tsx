import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { RowList } from "../RowList";

const names = (count: number) => Array.from({ length: count }, (_, i) => `table_${i}`);

function render(items: string[]) {
  const row = vi.fn((name: string) => <p key={name}>{name}</p>);
  const html = renderToStaticMarkup(<RowList items={items} rowHeight={20} text={(name) => name}>{row}</RowList>);
  return { html, row };
}

describe("RowList", () => {
  it("draws a short list completely and without a wrapper", () => {
    const items = names(200);
    const { html } = render(items);

    expect(html).toBe(items.map((name) => `<p>${name}</p>`).join(""));
  });

  it("draws only the ends of a long list and leaves the text of every other row", () => {
    const items = names(2_010);
    const { html, row } = render(items);

    expect(row).toHaveBeenCalledTimes(50 + 60);
    expect(html.startsWith('<div class="row-group"><p>table_0</p>')).toBe(true);
    expect(html.endsWith("<p>table_2009</p></div>")).toBe(true);
    expect(html.match(/table_\d+/g)).toEqual(items);
  });
});
