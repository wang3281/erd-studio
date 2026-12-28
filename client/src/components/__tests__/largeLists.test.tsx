import "../../test/stubDocument";
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { groupByDomain, type DomainGroup } from "../../core/model/domains";
import { createEntity } from "../../core/model/factory";
import { EntityNavigator } from "../EntityNavigator";
import { ExplorerSidebar } from "../ExplorerSidebar";
import { drawnFolders, folderKey, holdStart, listRows, rowToHold, rowWindow, topWithHeldRow, type DrawnFolder } from "../explorerRows";

const noop = () => {};
const tables = (count: number, folders = 1) => Array.from({ length: count }, (_, index) => createEntity({
  name: `table_${index}`,
  comment: "주문",
  domain: `folder ${String(index % folders).padStart(4, "0")}`,
}));
const count = (html: string, pattern: RegExp) => html.match(pattern)?.length ?? 0;

/** The numbers of the drawn rows, found by adding up gaps and rows from the top as the page does. */
function rowNumbers(folders: DrawnFolder[]): Map<string, number> {
  const numbers = new Map<string, number>();
  let row = -1;
  for (const { group, gap, tables: drawn } of folders) {
    numbers.set(folderKey(group), row += gap + 1);
    for (const table of drawn) numbers.set(table.entity.id, row += table.gap + 1);
  }
  return numbers;
}

function draw(groups: DomainGroup[], top: number, focusedKey: string | null = null, collapsed: string[] = []) {
  const closed = new Set(collapsed);
  const rows = listRows(groups, closed);
  const keys = rows.map((row) => row.key);
  const drawn = rowNumbers(drawnFolders(groups, closed, rows, rowWindow(top, top + 600), focusedKey));
  for (const [key, row] of drawn) expect(keys[row]).toBe(key);
  return { keys, drawn };
}

describe("rows of a large explorer", () => {
  const layouts: Array<[string, DomainGroup[]]> = [
    ["one folder", groupByDomain(tables(2000))],
    ["20 folders", groupByDomain(tables(2000, 20))],
    ["a folder per table", groupByDomain(tables(2000, 2000))],
  ];

  it.each(layouts)("keeps every drawn row in its place and draws what is on screen: %s", (_, groups) => {
    const rowCount = listRows(groups, new Set()).length;
    for (const top of [0, 299, 15_000, rowCount * 30 - 600]) {
      const { keys, drawn } = draw(groups, top);
      expect(drawn.size).toBeLessThan(75);
      expect(keys.slice(Math.floor(top / 30), (top + 600) / 30).filter((key) => !drawn.has(key))).toEqual([]);
      // Tab enters the list from both sides.
      expect(drawn.has(keys[0]) && drawn.has(keys[rowCount - 1])).toBe(true);
    }
  });

  it.each(layouts)("keeps the focused row and its neighbours wherever the list is scrolled: %s", (_, groups) => {
    const { keys } = draw(groups, 0);
    for (const row of [1, 700, 1001, keys.length - 2]) {
      const { drawn } = draw(groups, row < 1000 ? 50_000 : 0, keys[row]);
      expect(keys.slice(row - 1, row + 2).filter((key) => !drawn.has(key))).toEqual([]);
    }
  });

  it("leaves out the tables of closed folders without leaving a gap", () => {
    const groups = groupByDomain(tables(2000, 4));
    const { keys, drawn } = draw(groups, 0, null, groups.slice(0, 3).map(({ domain }) => domain.key));
    expect(keys).toHaveLength(4 + 500);
    expect([...drawn.values()].slice(0, 40)).toEqual(Array.from({ length: 40 }, (_unused, row) => row));
  });
});

describe("the row that stays in its place when the list changes", () => {
  // Four folders with a table each in turn: rows 0 to 100, 101 to 201, 202 to 302 and 303 to 403.
  const entities = tables(400, 4);
  const listOf = (list: typeof entities, closed: string[] = []) => listRows(groupByDomain(list), new Set(closed));
  const without = (...folders: number[]) => listOf(entities.filter((_, index) => !folders.includes(index % 4)));
  /** Moves tables, given by their rows, to the end of the last folder. */
  const moved = (...rows: number[]) => {
    const keys = rows.map((row) => listOf(entities)[row].key);
    return listOf(entities.map((entity) => (keys.includes(entity.id) ? { ...entity, domain: "folder 0003" } : entity)));
  };
  const newTop = (top: number, rows: ReturnType<typeof listOf>) => {
    const held = rowToHold(listOf(entities), { top, bottom: top + 600 }, rows);
    return held && topWithHeldRow(rows, held);
  };

  it.each([
    ["the first one on screen", 150 * 30 + 7, without(0), 49 * 30 + 7],
    ["the next one, if the first went to another folder", 150 * 30 + 7, moved(150), 149 * 30 + 7],
    ["the folder, if it lost all its rows on screen", 199 * 30, moved(50, 199, 200, 201), 198 * 30],
    ["the folder, if it was closed", 199 * 30, listOf(entities, ["folder 0001"]), 199 * 30],
    ["the next folder, if the first is gone", 190 * 30, without(1), 89 * 30],
    ["none, if all are gone", 150 * 30, without(1), undefined],
  ])("is %s", (_, top, rows, expected) => {
    expect(newTop(top, rows)).toBe(expected);
  });

  it("can be the start of the list, whatever rows there are", () => {
    expect(topWithHeldRow(without(1), holdStart(4500))).toBe(4500);
  });
});

describe("what a large diagram draws", () => {
  const sidebar = (entities: ReturnType<typeof tables>) => renderToStaticMarkup(
    <ExplorerSidebar
      groups={groupByDomain(entities)} hiddenEntityIds={new Set()} activeDomains={[]} selectedEntityId={null}
      theme="dark" onChangeDomains={noop} onChangeHidden={noop} onSelectTable={noop} onInvite={noop} onToggleTheme={noop}
    />,
  );
  const search = (entities: ReturnType<typeof tables>) => renderToStaticMarkup(
    <EntityNavigator open entities={entities} onClose={noop} onSelect={noop} />,
  );

  it("draws everything up to 200 rows, without a word about rows left out", () => {
    const [explorer, results] = [sidebar(tables(199)), search(tables(200))];
    expect(count(explorer, /class="tree-table"/g)).toBe(199);
    expect(count(results, /role="option"/g)).toBe(200);
    for (const html of [explorer, results]) expect(html).not.toMatch(/aria-setsize|margin-top|data-partial/);
  });

  it("draws the first rows and the last of 2,000, and says how many there are", () => {
    const explorer = sidebar(tables(2000));
    expect(count(explorer, /class="tree-table"/g)).toBeLessThan(50);
    expect(explorer).toContain('aria-posinset="2000" aria-setsize="2000" style="margin-top:');
    expect(explorer).toMatch(/<span class="tree-count">2000<\/span>/);

    const results = search(tables(2000));
    expect(count(results, /role="option"/g)).toBe(61);
    expect(results).toMatch(/aria-posinset="2000" aria-setsize="2000" style="margin-top:/);
    expect(results).toContain(">2000 tables<");
  });
});
