import { describe, it, expect } from "vitest";
import { generateMermaid } from "../mermaid";
import { createSchema, createEntity, createColumn, createRelation } from "../../model/factory";

describe("generateMermaid", () => {
  it("빈 스키마 → erDiagram 헤더만", () => {
    expect(generateMermaid(createSchema({ name: "empty" })).trim()).toBe("erDiagram");
  });

  it("테이블과 컬럼을 attribute로 방출하고 PK/FK/UK를 표기한다", () => {
    const cols = [
      createColumn({ name: "id", type: "INT", isPrimaryKey: true, nullable: false }),
      createColumn({ name: "email", type: "VARCHAR(255)", isUnique: true }),
      createColumn({ name: "org_id", type: "INT", isForeignKey: true }),
    ];
    const schema = createSchema({ name: "s" });
    schema.entities = [createEntity({ name: "users", columns: cols })];

    const out = generateMermaid(schema);
    expect(out).toContain("erDiagram");
    expect(out).toContain("users {");
    expect(out).toContain("INT id PK");
    expect(out).toContain("VARCHAR(255) email UK");
    expect(out).toContain("INT org_id FK");
  });

  it("공백이 있는 타입과 비정상 식별자를 안전한 토큰으로 정리한다", () => {
    const cols = [createColumn({ name: "full name", type: "double precision" })];
    const schema = createSchema({ name: "s" });
    schema.entities = [createEntity({ name: "my table", columns: cols })];

    const out = generateMermaid(schema);
    expect(out).toContain("my_table {");
    expect(out).toContain("double_precision full_name");
  });

  it("cardinality를 crow's-foot 기호로 매핑한다 (source:target)", () => {
    const parent = createEntity({ name: "parent", columns: [createColumn({ name: "id", type: "INT", isPrimaryKey: true })] });
    const child = createEntity({ name: "child", columns: [createColumn({ name: "pid", type: "INT", isForeignKey: true })] });
    const schema = createSchema({ name: "s" });
    schema.entities = [child, parent];
    schema.relations = [
      createRelation({
        sourceEntityId: child.id,
        sourceColumnId: child.columns[0].id,
        targetEntityId: parent.id,
        targetColumnId: parent.columns[0].id,
        cardinality: "N:1",
        name: "child_parent",
      }),
    ];

    const out = generateMermaid(schema);
    expect(out).toContain(`child }o--|| parent : "child_parent"`);
  });

  it("N:M을 many-to-many crow's-foot로 매핑한다", () => {
    const a = createEntity({ name: "a", columns: [createColumn({ name: "id", type: "INT", isPrimaryKey: true })] });
    const b = createEntity({ name: "b", columns: [createColumn({ name: "id", type: "INT", isPrimaryKey: true })] });
    const schema = createSchema({ name: "s" });
    schema.entities = [a, b];
    schema.relations = [
      createRelation({
        sourceEntityId: a.id,
        sourceColumnId: a.columns[0].id,
        targetEntityId: b.id,
        targetColumnId: b.columns[0].id,
        cardinality: "N:M",
        name: "a_b",
      }),
    ];

    const out = generateMermaid(schema);
    expect(out).toContain(`a }o--o{ b : "a_b"`);
  });

  it("엔티티가 사라진 관계는 건너뛴다", () => {
    const schema = createSchema({ name: "s" });
    schema.entities = [createEntity({ name: "a", columns: [createColumn({ name: "id", type: "INT" })] })];
    schema.relations = [
      createRelation({
        sourceEntityId: "missing-1",
        sourceColumnId: "missing-c",
        targetEntityId: "missing-2",
        targetColumnId: "missing-c2",
        cardinality: "1:N",
      }),
    ];
    const out = generateMermaid(schema);
    expect(out).not.toContain("-->");
    expect(out).not.toContain("missing");
  });

  it("동일 길이의 한국어/유니코드 테이블 이름이 서로 다른 식별자로 중복 제거된다 (BUG-07)", () => {
    const users = createEntity({
      name: "사용자",
      columns: [createColumn({ name: "id", type: "INT", isPrimaryKey: true })],
    });
    const admins = createEntity({
      name: "관리자",
      columns: [createColumn({ name: "user_id", type: "INT", isForeignKey: true })],
    });
    const schema = createSchema({ name: "korean" });
    schema.entities = [users, admins];
    schema.relations = [
      createRelation({
        sourceEntityId: admins.id,
        sourceColumnId: admins.columns[0].id,
        targetEntityId: users.id,
        targetColumnId: users.columns[0].id,
        cardinality: "N:1",
        name: "admin_user",
      }),
    ];

    const out = generateMermaid(schema);
    expect(out).toContain("  unnamed {");
    expect(out).toContain("  unnamed_2 {");
    expect(out).toContain('  unnamed_2 }o--|| unnamed : "admin_user"');
    expect(out).not.toContain("___");
  });

  it("충돌하는 ASCII/밑줄/숫자 시작 엔티티 식별자를 기존 이름 침범 없이 고유하게 매핑한다", () => {
    const make = (name: string) =>
      createEntity({ name, columns: [createColumn({ name: "id", type: "INT", isPrimaryKey: true })] });

    // (a) ["___", "사용자"]
    const s1 = createSchema({ name: "s1" });
    s1.entities = [make("___"), make("사용자")];
    const out1 = generateMermaid(s1);
    expect(out1).toContain("  unnamed {");
    expect(out1).toContain("  unnamed_2 {");

    // (b) ["a", "a ", "a_2"] -> "a_2" keeps its natural name
    const s2 = createSchema({ name: "s2" });
    const [eA, eASpace, eA2] = [make("a"), make("a "), make("a_2")];
    s2.entities = [eA, eASpace, eA2];
    s2.relations = [
      createRelation({
        sourceEntityId: eASpace.id,
        sourceColumnId: eASpace.columns[0].id,
        targetEntityId: eA2.id,
        targetColumnId: eA2.columns[0].id,
        cardinality: "1:1",
        name: "link",
      }),
    ];
    const out2 = generateMermaid(s2);
    expect(out2).toContain("  a {");
    expect(out2).toContain("  a_3 {");
    expect(out2).toContain("  a_2 {");
    expect(out2).toContain('  a_3 ||--|| a_2 : "link"');

    // (c) ["a_2", "a", "a "] -> all distinct, natural "a_2" kept
    const s3 = createSchema({ name: "s3" });
    s3.entities = [make("a_2"), make("a"), make("a ")];
    const out3 = generateMermaid(s3);
    expect(out3).toContain("  a_2 {");
    expect(out3).toContain("  a {");
    expect(out3).toContain("  a_3 {");

    // (d) ["123", "_123"] -> "_123", "_123_2"
    const s4 = createSchema({ name: "s4" });
    s4.entities = [make("123"), make("_123")];
    const out4 = generateMermaid(s4);
    expect(out4).toContain("  _123 {");
    expect(out4).toContain("  _123_2 {");
  });

  it("컬럼 주석과 관계 라벨의 개행·제어문자·지시어 주입을 차단한다 (SEC-06)", () => {
    const payload = 'note\n  }\n  %%{init: {"securityLevel":"loose"}}%%\n  click users "javascript:alert(1)"\0\x07';
    const users = createEntity({
      name: "users",
      columns: [createColumn({ name: "id", type: "INT", isPrimaryKey: true, comment: payload })],
    });
    const orders = createEntity({
      name: "orders",
      columns: [createColumn({ name: "user_id", type: "INT", isForeignKey: true })],
    });
    const schema = createSchema({ name: "s" });
    schema.entities = [users, orders];
    schema.relations = [
      createRelation({
        sourceEntityId: orders.id,
        sourceColumnId: orders.columns[0].id,
        targetEntityId: users.id,
        targetColumnId: users.columns[0].id,
        cardinality: "N:1",
        name: payload,
      }),
    ];

    const out = generateMermaid(schema);
    expect(out).not.toContain("%%{");
    expect(out).not.toContain("}%%");
    expect(out).not.toContain("\0");
    expect(out).not.toContain("\x07");
    expect(out).not.toMatch(/^\s*click\s+/m);
    const lines = out.trim().split("\n");
    const attrLine = lines.find((line) => line.includes("INT id PK"))!;
    expect(attrLine.match(/"/g)).toHaveLength(2);
    const relLine = lines.find((line) => line.includes("orders }o--|| users"))!;
    expect(relLine.match(/"/g)).toHaveLength(2);
  });

  it("단일 행 %%{init:...}%% 및 NUL 우회 전처리기 지시어를 무력화하면서 단일 %는 보존한다", () => {
    const schema = createSchema({ name: "s" });
    schema.entities = [
      createEntity({
        name: "users",
        columns: [
          createColumn({ name: "a", type: "TEXT", comment: "ok %%{init: {'securityLevel':'loose'}}%%" }),
          createColumn({ name: "b", type: "TEXT", comment: "smuggled %\0%{init:{}}%\0%" }),
          createColumn({ name: "c", type: "TEXT", comment: "100% ok" }),
        ],
      }),
    ];

    const out = generateMermaid(schema);
    expect(out).not.toContain("%%{");
    expect(out).not.toContain("}%%");
    expect(out).not.toContain("%%");
    expect(out).toContain('"100% ok"');
  });

  it("악성 col.type의 개행·중괄호·지시어·제어문자를 안전 토큰으로 정제한다 (SEC-06)", () => {
    const schema = createSchema({ name: "s" });
    schema.entities = [
      createEntity({
        name: "users",
        columns: [
          createColumn({ name: "a", type: 'INT\n}\n%%{init:{}}%%\nclick a "javascript:alert(1)"' }),
          createColumn({ name: "b", type: "---" }),
          createColumn({ name: "c", type: "" }),
          createColumn({ name: "d", type: "INT\0" }),
        ],
      }),
    ];

    const out = generateMermaid(schema);
    expect(out).not.toContain("%%{");
    expect(out).not.toContain("}%%");
    expect(out).not.toContain("\0");
    expect(out).not.toMatch(/^\s*click\s+/m);
    expect(out).toContain("    unknown b");
    expect(out).toContain("    unknown c");
    expect(out).toContain("    INT d");
    const lineA = out.split("\n").find((line) => line.endsWith(" a"))!;
    const typeToken = lineA.trim().split(" ")[0];
    expect(typeToken).toMatch(/^[A-Za-z_][A-Za-z0-9_(),.-]*$/);
    expect(typeToken).not.toContain("--");
  });

  it("5,000개 충돌하는 유니코드 및 혼합 엔티티 이름을 O(N) 시간(<500ms) 내에 고유하게 매핑한다 (BUG-07 DoS)", () => {
    const schema = createSchema({ name: "dos_unicode" });
    schema.entities = Array.from({ length: 5000 }, () =>
      createEntity({
        name: "사용자",
        columns: [createColumn({ name: "id", type: "INT", isPrimaryKey: true })],
      }),
    );

    const start = performance.now();
    const out = generateMermaid(schema);
    const elapsedMs = performance.now() - start;

    expect(elapsedMs).toBeLessThan(500);
    const entityIds = [...out.matchAll(/^ {2}([A-Za-z_][A-Za-z0-9_]*) \{$/gm)].map((m) => m[1]);
    expect(entityIds).toHaveLength(5000);
    expect(new Set(entityIds).size).toBe(5000);
    expect(entityIds[0]).toBe("unnamed");
    expect(entityIds[1]).toBe("unnamed_2");
    expect(entityIds[4999]).toBe("unnamed_5000");

    // Mixed adversarial set: ["a", "a_2", ..., "a_500", "a", "a", ...]
    const mixed = createSchema({ name: "dos_mixed" });
    mixed.entities = [
      createEntity({ name: "a", columns: [] }),
      ...Array.from({ length: 499 }, (_, i) => createEntity({ name: `a_${i + 2}`, columns: [] })),
      ...Array.from({ length: 500 }, () => createEntity({ name: "a ", columns: [] })),
    ];
    const startMixed = performance.now();
    const mixedOut = generateMermaid(mixed);
    expect(performance.now() - startMixed).toBeLessThan(500);
    const mixedIds = [...mixedOut.matchAll(/^ {2}([A-Za-z_][A-Za-z0-9_]*) \{$/gm)].map((m) => m[1]);
    expect(mixedIds).toHaveLength(1000);
    expect(new Set(mixedIds).size).toBe(1000);
    expect(mixedIds[500]).toBe("a_501");
  });

  it("관계 라벨·폴백 컬럼명·주석의 direction TB|BT|RL|LR 지시어 주입을 무력화한다 (SEC-06)", () => {
    const payloads = [
      "foo direction LR",
      "foo direction LRbar",
      "redirection TB",
      "direction\tRL",
      "direction\nBT",
      "direction\u00a0LR",
      "direct\0ion L\0R",
    ];

    const users = createEntity({
      name: "users",
      columns: [
        createColumn({ name: "id", type: "INT", isPrimaryKey: true, comment: "user direction" }),
        ...payloads.map((p, idx) => createColumn({ name: `c${idx}`, type: "TEXT", comment: p })),
      ],
    });
    const orders = createEntity({
      name: "orders",
      columns: [
        createColumn({ name: "user_id", type: "INT", isForeignKey: true }),
        createColumn({ name: "direction LR", type: "INT", isForeignKey: true }),
      ],
    });
    const schema = createSchema({ name: "dir_test" });
    schema.entities = [users, orders];
    schema.relations = [
      ...payloads.map((p) =>
        createRelation({
          sourceEntityId: orders.id,
          sourceColumnId: orders.columns[0].id,
          targetEntityId: users.id,
          targetColumnId: users.columns[0].id,
          cardinality: "N:1",
          name: p,
        }),
      ),
      createRelation({
        sourceEntityId: orders.id,
        sourceColumnId: orders.columns[1].id,
        targetEntityId: users.id,
        targetColumnId: users.columns[0].id,
        cardinality: "N:1",
        name: "",
      }),
    ];

    const out = generateMermaid(schema);
    expect(out).not.toMatch(/direction\s+(TB|BT|RL|LR)/i);
    expect(out).toContain('"user direction"');
    const relLines = out.split("\n").filter((l) => l.includes("orders }o--|| users : "));
    expect(relLines).toHaveLength(payloads.length + 1);
    expect(relLines[relLines.length - 1]).toContain('orders }o--|| users : "direction_LR"');
  });

  it("예약된 Mermaid erDiagram 최상위 키워드 엔티티에 _ 접두사를 붙이고 컬럼명은 보존한다 (SEC-06)", () => {
    const reserved = [
      "accDescr",
      "accTitle",
      "style",
      "classDef",
      "class",
      "subgraph",
      "end",
      "erDiagram",
      "direction",
      "click",
      "link",
      "call",
      "one",
      "many",
      "to",
    ];
    const entities = [
      ...reserved.map((name) =>
        createEntity({
          name,
          columns: [
            createColumn({ name: "id", type: "INT", isPrimaryKey: true }),
            createColumn({ name: "end", type: "TIMESTAMP" }),
            createColumn({ name: "to", type: "TEXT" }),
            createColumn({ name: "class", type: "TEXT" }),
            createColumn({ name: "style", type: "TEXT" }),
            createColumn({ name: "link", type: "TEXT" }),
            createColumn({ name: "direction", type: "TEXT" }),
          ],
        }),
      ),
      createEntity({ name: "STYLE", columns: [createColumn({ name: "id", type: "INT", isPrimaryKey: true })] }),
      createEntity({ name: "_style", columns: [createColumn({ name: "id", type: "INT", isPrimaryKey: true })] }),
    ];
    const styleEntity = entities.find((e) => e.name === "style")!;
    const underscoreStyleEntity = entities.find((e) => e.name === "_style")!;
    const accDescrEntity = entities.find((e) => e.name === "accDescr")!;

    const schema = createSchema({ name: "reserved_mermaid" });
    schema.entities = entities;
    schema.relations = [
      createRelation({
        sourceEntityId: underscoreStyleEntity.id,
        sourceColumnId: underscoreStyleEntity.columns[0].id,
        targetEntityId: styleEntity.id,
        targetColumnId: styleEntity.columns[0].id,
        cardinality: "N:1",
        name: "style_ref",
      }),
      createRelation({
        sourceEntityId: styleEntity.id,
        sourceColumnId: styleEntity.columns[0].id,
        targetEntityId: accDescrEntity.id,
        targetColumnId: accDescrEntity.columns[0].id,
        cardinality: "1:1",
        name: "descr_ref",
      }),
    ];

    const out = generateMermaid(schema);
    for (const kw of reserved) {
      expect(out).toContain(`  _${kw} {`);
      expect(out).not.toMatch(new RegExp(`^  ${kw} \\{$`, "m"));
    }
    expect(out).toContain("  _STYLE {");
    expect(out).toContain("  _style_2 {");
    expect(out).toContain('  _style_2 }o--|| _style : "style_ref"');
    expect(out).toContain('  _style ||--|| _accDescr : "descr_ref"');
    // Natural column names inside attribute blocks stay unprefixed
    expect(out).toContain("    TIMESTAMP end");
    expect(out).toContain("    TEXT to");
    expect(out).toContain("    TEXT class");
    expect(out).toContain("    TEXT style");
    expect(out).toContain("    TEXT link");
    expect(out).toContain("    TEXT direction");
  });
});
