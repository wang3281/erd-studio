import "../../test/stubDocument";
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { recalcEntityDimensions } from "../../canvas/measure";
import { createEntity } from "../../core/model/factory";
import { createEcommerceSample } from "../../core/samples/ecommerce";
import { useDiagram, type Diagram } from "../../diagram/useDiagram";
import { AppDispatchContext, AppStateContext } from "../../state/context";
import { createInitialState, reducer } from "../../state/reducer";
import type { AppState, Selection } from "../../state/types";
import { AppHeader } from "../AppHeader";
import { ExplorerSidebar } from "../ExplorerSidebar";
import { PathBanner } from "../PathBanner";
import { StatusBar } from "../StatusBar";
import { TableDrawer } from "../TableDrawer";

const noop = () => {};
const sample = createEcommerceSample();
const loaded = reducer(createInitialState(), {
  type: "LOAD_SCHEMA",
  schema: { ...sample, name: "shop", entities: sample.entities.map(recalcEntityDimensions) },
});
const id = (name: string) => loaded.schema.entities.find((entity) => entity.name === name)!.id;
const selected = (name: string): Selection => ({ type: "entity", entityId: id(name) });

function renderWith(state: AppState, children: (diagram: Diagram) => React.ReactNode): string {
  function Harness() {
    return children(useDiagram(state));
  }
  return renderToStaticMarkup(
    <AppStateContext.Provider value={state}>
      <AppDispatchContext.Provider value={noop}><Harness /></AppDispatchContext.Provider>
    </AppStateContext.Provider>,
  );
}

const drawer = (state: AppState) => renderWith(state, (diagram) => (
  <TableDrawer diagram={diagram} onSelectTable={noop} onStartPath={noop} onShare={noop} onCopySelect={noop} onClose={noop} />
));

const header = (state: AppState) => renderWith(state, (diagram) => (
  <AppHeader
    diagram={diagram} members={[]} displayName="" sidebarOpen toolsOpen={false} unlockRequest={0}
    onToggleSidebar={noop} onToggleTools={noop} onOpenNavigator={noop} onShare={noop} onInvite={noop}
    onToggleTheme={noop} onNotify={noop}
  />
));

describe("TableDrawer", () => {
  it("stays closed while nothing is selected", () => {
    expect(drawer(loaded)).toBe("");
  });

  it("shows names, types, key badges and nullability of the selected table", () => {
    const html = drawer({ ...loaded, selection: selected("orders") });
    expect(html).toMatch(/<h2[^>]*><code>orders<\/code><\/h2><p>주문<\/p>/);
    expect(html).toMatch(/<code class="column-name">user_id<\/code><span class="key-badge key-fk">.*?FK<\/span>/);
    expect(html).toMatch(/<code class="column-name">id<\/code><span class="key-badge key-pk">.*?PK<\/span>/);
    expect(html).toContain("NOT NULL");
    expect(html).toContain("이 상태로 링크 복사");
    expect(html).toContain("SELECT 쿼리 복사");
    expect(html).toMatch(/<option value="postgresql" selected="">PostgreSQL<\/option><option value="mysql">MySQL<\/option>/);
  });

  it("offers editing to editors only, and starts there for a table without columns", () => {
    const empty = createEntity({ name: "draft" });
    const state: AppState = {
      ...loaded,
      schema: { ...loaded.schema, entities: [...loaded.schema.entities, empty] },
      selection: { type: "entity", entityId: empty.id },
    };
    expect(drawer({ ...state, isEditor: false })).not.toContain(">편집</button>");
    const editing = drawer({ ...state, isEditor: true });
    expect(editing).toMatch(/aria-selected="true"[^>]*>편집<\/button>/);
    expect(editing).toContain("Delete Entity");
    expect(drawer({ ...loaded, isEditor: true, selection: selected("orders") }))
      .toMatch(/aria-selected="true"[^>]*>컬럼 정보<\/button>/);
  });
});

describe("AppHeader", () => {
  it("shows where the view is as project / domain / table", () => {
    const html = header({ ...loaded, selection: selected("orders") });
    expect(html).toContain(">shop</button>");
    expect(html).toContain("<span>주문/결제</span>");
    expect(html).toContain('aria-current="location"><code>orders</code>');
  });

  it("has nothing to search or share in an empty document", () => {
    const html = header(createInitialState());
    expect(html).toMatch(/<button(?=[^>]*header-share)(?=[^>]*disabled)[^>]*>/);
    expect(html).toMatch(/<button(?=[^>]*header-search)(?=[^>]*disabled)[^>]*>/);
  });

  it("names the theme it switches to", () => {
    expect(header(loaded)).toContain('aria-label="밝은 테마로 전환"');
    expect(header({ ...loaded, theme: "light" })).toContain('aria-label="어두운 테마로 전환"');
  });
});

describe("ExplorerSidebar", () => {
  const sidebar = (hidden: string[], activeDomains: string[]) => renderWith(loaded, (diagram) => (
    <ExplorerSidebar
      groups={diagram.domainGroups} hiddenEntityIds={new Set(hidden)} activeDomains={activeDomains}
      selectedEntityId={id("orders")} theme="dark" onChangeDomains={noop} onChangeHidden={noop} onSelectTable={noop}
      onInvite={noop} onToggleTheme={noop}
    />
  ));

  it("lists every domain with its tables", () => {
    const html = sidebar([], []);
    for (const label of ["전체", "인증/회원", "주문/결제", "상품/재고"]) expect(html).toContain(label);
    expect(html.match(/캔버스에 표시"/g)).toHaveLength(7 + 3);
    expect(html).toMatch(/aria-current="true"[^>]*><code>orders<\/code>/);
  });

  it("narrows the tree to the chosen domains and counts hidden tables", () => {
    const html = sidebar([id("payments")], ["order"]);
    expect(html).not.toContain("<code>users</code>");
    expect(html).toContain('<span class="tree-count">2/3</span>');
    expect(html).toContain("숨긴 1개 모두 표시");
  });
});

describe("PathBanner", () => {
  const banner = (from: string, to: string | null) => {
    const path = { fromId: id(from), toId: to && id(to) };
    return renderWith({ ...loaded, view: { ...loaded.view, path } }, (diagram) => (
      <PathBanner schema={loaded.schema} path={path} joinPath={diagram.joinPath} onSelectTable={noop} onClose={noop} />
    ));
  };

  it("spells out the bridge tables", () => {
    const html = banner("users", "discount_coupons");
    expect(html).toContain("최단 조인 경로 · 조인 3번");
    expect(html.match(/>(users|orders|order_items|discount_coupons)</g)).toHaveLength(4);
  });

  it("asks for the second table", () => {
    expect(banner("users", null)).toContain("도착 테이블을 선택하세요");
  });
});

describe("StatusBar", () => {
  it("says which column a new relation starts from", () => {
    const orders = loaded.schema.entities.find((entity) => entity.name === "orders")!;
    const picking: AppState = { ...loaded, mode: "addRelation", addRelationState: { cardinality: "N:1" } };
    expect(renderWith(picking, () => <StatusBar />)).toContain("click source column, then target column");
    const picked: AppState = {
      ...picking,
      addRelationState: { cardinality: "N:1", sourceEntityId: orders.id, sourceColumnId: orders.columns[0].id },
    };
    expect(renderWith(picked, () => <StatusBar />)).toContain("from orders.id, now click target column");
  });
});
