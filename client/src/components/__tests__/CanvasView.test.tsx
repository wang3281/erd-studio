import { describe, it, expect } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { AppStateContext, AppDispatchContext } from "../../state/context";
import { createInitialState } from "../../state/reducer";
import type { AppState } from "../../state/types";
import { useDiagram } from "../../diagram/useDiagram";
import { CanvasView } from "../CanvasView";
import { createColumn, createEntity, createRelation } from "../../core/model/factory";
import type { Relation } from "../../core/model/types";

function Canvas({ state }: { state: AppState }) {
  const diagram = useDiagram(state);
  return (
    <CanvasView
      diagram={diagram}
      cameraRequest={null}
      onSelectTable={() => {}}
      onPickPathTable={() => {}}
      onLoadSample={() => {}}
    />
  );
}

function renderCanvas(state: AppState): string {
  return renderToStaticMarkup(
    <AppStateContext.Provider value={state}>
      <AppDispatchContext.Provider value={() => {}}>
        <Canvas state={state} />
      </AppDispatchContext.Provider>
    </AppStateContext.Provider>,
  );
}

function renderEmptyCanvas(isEditor: boolean): string {
  return renderCanvas({ ...createInitialState(), isEditor });
}

describe("CanvasView 빈 상태 버튼 권한", () => {
  it("읽기전용 모드에서는 편집 액션 버튼(Add Entity/Import DDL)이 비활성화된다", () => {
    const html = renderEmptyCanvas(false);

    expect(html).toMatch(/<button[^>]*\bdisabled[^>]*>Add Entity<\/button>/);
    expect(html).toMatch(/<button[^>]*\bdisabled[^>]*>Import DDL<\/button>/);
    // 샘플은 서버에 쓰지 않으므로 보기 전용에서도 열 수 있다.
    expect(html).toMatch(/<button(?![^>]*\bdisabled)[^>]*>이커머스 샘플 보기<\/button>/);
    // 서버 연결이 확인되기 전에는 프로젝트 목록 요청을 보내지 않는다.
    expect(html).toMatch(/<button[^>]*\bdisabled[^>]*>Open Project<\/button>/);
  });

  it("편집 모드에서는 모든 빈 상태 버튼이 활성화된다", () => {
    const html = renderEmptyCanvas(true);

    expect(html).not.toMatch(/<button[^>]*\bdisabled[^>]*>Add Entity<\/button>/);
    expect(html).not.toMatch(/<button[^>]*\bdisabled[^>]*>Import DDL<\/button>/);
  });

  it("exposes a read-only schema outline without hundreds of hidden buttons", () => {
    const state = createInitialState();
    const entity = createEntity({ name: "users", columns: [createColumn({ name: "email", type: "TEXT" })] });
    const html = renderCanvas({ ...state, schema: { ...state.schema, entities: [entity] } });

    expect(html).toContain('aria-label="ER diagram schema contents"');
    expect(html).toContain("Table users");
    expect(html).toContain("Column users.email, TEXT");
    expect(html).toMatch(/<canvas[^>]*tabindex="0"/);
    expect(html).not.toContain('tabindex="-1"');
    expect(html).not.toMatch(/<button[^>]*>Table users<\/button>/);
  });

  it("puts each table of a large schema in one piece of text, with its columns and relations", () => {
    const state = createInitialState();
    const entities = Array.from({ length: 201 }, (_, i) => createEntity({
      name: `t${i}`,
      columns: [createColumn({ name: "id", type: "INT" }), createColumn({ name: "parent_id", type: "INT" })],
    }));
    const relate = (source: number, target: number, cardinality: "N:1" | "1:N") => createRelation({
      sourceEntityId: entities[source].id,
      sourceColumnId: entities[source].columns[cardinality === "N:1" ? 1 : 0].id,
      targetEntityId: entities[target].id,
      targetColumnId: entities[target].columns[cardinality === "N:1" ? 0 : 1].id,
      cardinality,
    });
    // Drawn as 1:N, the table at the far end is the one that refers.
    const relations = [relate(2, 0, "N:1"), relate(2, 1, "N:1"), relate(2, 1, "N:1"), relate(2, 3, "1:N")];
    const html = renderCanvas({ ...state, schema: { ...state.schema, entities, relations } });
    const outline = html.slice(html.indexOf('aria-label="ER diagram schema contents"')).split("</nav>")[0];

    expect(outline.match(/<li>/g)).toHaveLength(201);
    expect(outline).toContain("<li>Table t1, 2 columns: id INT, parent_id INT</li>");
    expect(outline).toContain("<li>Table t2, 2 columns: id INT, parent_id INT. Refers to t0, t1</li>");
    expect(outline).toContain("<li>Table t3, 2 columns: id INT, parent_id INT. Refers to t2</li>");
  });

  it("counts columns and relations too, so that few tables with many columns get one piece of text each", () => {
    const state = createInitialState();
    const entities = Array.from({ length: 100 }, (_, i) => createEntity({
      name: `t${i}`,
      columns: Array.from({ length: 39 }, (_, j) => createColumn({ name: `c${j}`, type: "INT" })),
    }));
    const relation = createRelation({
      sourceEntityId: entities[1].id,
      sourceColumnId: entities[1].columns[1].id,
      targetEntityId: entities[0].id,
      targetColumnId: entities[0].columns[0].id,
      cardinality: "N:1",
    });
    const outlineWith = (relations: Relation[]) => {
      const html = renderCanvas({ ...state, schema: { ...state.schema, entities, relations } });
      return html.slice(html.indexOf('aria-label="ER diagram schema contents"')).split("</nav>")[0];
    };

    const detailed = outlineWith([]);
    expect(detailed.match(/<li>/g)).toHaveLength(4000);
    expect(detailed).toContain("<li>Column t99.c38, INT</li>");

    const compact = outlineWith([relation]);
    expect(compact.match(/<li>/g)).toHaveLength(100);
    expect(compact).toMatch(/<li>Table t1, 39 columns: c0 INT, .*, c38 INT\. Refers to t0<\/li>/);
  });
});
