import { describe, it, expect } from "vitest";
import { generateDBML } from "../dbml";
import { createSchema, createEntity, createColumn, createRelation } from "../../model/factory";

describe("generateDBML", () => {
  it("빈 스키마 → 빈 출력", () => {
    expect(generateDBML(createSchema({ name: "empty" })).trim()).toBe("");
  });

  it("Table 블록과 컬럼 설정(pk/not null/unique/default/note)을 방출한다", () => {
    const cols = [
      createColumn({ name: "id", type: "int", isPrimaryKey: true, nullable: false }),
      createColumn({ name: "name", type: "varchar", nullable: false }),
      createColumn({ name: "email", type: "varchar", isUnique: true }),
      createColumn({ name: "role", type: "varchar", defaultValue: "'user'", comment: "권한" }),
    ];
    const schema = createSchema({ name: "s" });
    schema.entities = [createEntity({ name: "users", columns: cols, comment: "사용자" })];

    const out = generateDBML(schema);
    expect(out).toContain("Table users {");
    expect(out).toContain("id int [pk]");
    expect(out).toContain("name varchar [not null]");
    expect(out).toContain("email varchar [unique]");
    expect(out).toContain("role varchar [default: `'user'`, note: '권한']");
    expect(out).toContain("Note: '사용자'");
  });

  it("leaves MySQL's ON UPDATE out of the default value", () => {
    const schema = createSchema({ name: "s" });
    schema.entities = [createEntity({
      name: "t",
      columns: [
        createColumn({ name: "a", type: "datetime", nullable: false, defaultValue: "CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)" }),
        createColumn({ name: "b", type: "datetime", defaultValue: "NULL ON UPDATE NOW()" }),
        createColumn({ name: "c", type: "text", defaultValue: "'set ON UPDATE NOW()'" }),
      ],
    })];
    const out = generateDBML(schema);
    expect(out).toContain("  a datetime [not null, default: `CURRENT_TIMESTAMP(3)`]\n  b datetime\n");
    expect(out).toContain("c text [default: `'set ON UPDATE NOW()'`]");
  });

  it("auto-increment 컬럼은 increment 설정을 갖는다", () => {
    const schema = createSchema({ name: "s" });
    schema.entities = [
      createEntity({
        name: "t",
        columns: [createColumn({ name: "id", type: "int", isPrimaryKey: true, nullable: false, isAutoIncrement: true })],
      }),
    ];

    expect(generateDBML(schema)).toContain("id int [pk, increment]");
  });

  it("비정상 식별자는 따옴표로 감싼다", () => {
    const schema = createSchema({ name: "s" });
    schema.entities = [createEntity({ name: "my table", columns: [createColumn({ name: "full name", type: "text" })] })];
    const out = generateDBML(schema);
    expect(out).toContain('Table "my table" {');
    expect(out).toContain('"full name" text');
  });

  it("인용된 식별자와 note의 역슬래시 및 따옴표를 모두 이스케이프한다", () => {
    const schema = createSchema({ name: "s" });
    schema.entities = [
      createEntity({
        name: String.raw`path\to "quoted"`,
        columns: [
          createColumn({
            name: String.raw`value\part "x"`,
            type: "text",
            comment: String.raw`one\two's`,
          }),
        ],
      }),
    ];

    const out = generateDBML(schema);
    expect(out).toContain(String.raw`Table "path\\to \"quoted\"" {`);
    expect(out).toContain(String.raw`"value\\part \"x\"" text [note: 'one\\two\'s']`);
  });

  it("cardinality를 DBML ref 연산자로 매핑한다 (source:target)", () => {
    const child = createEntity({ name: "child", columns: [createColumn({ name: "pid", type: "int", isForeignKey: true })] });
    const parent = createEntity({ name: "parent", columns: [createColumn({ name: "id", type: "int", isPrimaryKey: true })] });
    const schema = createSchema({ name: "s" });
    schema.entities = [child, parent];
    schema.relations = [
      createRelation({
        sourceEntityId: child.id,
        sourceColumnId: child.columns[0].id,
        targetEntityId: parent.id,
        targetColumnId: parent.columns[0].id,
        cardinality: "N:1",
      }),
    ];
    const out = generateDBML(schema);
    expect(out).toContain("Ref: child.pid > parent.id");
    schema.relations[0].onDelete = "SET NULL";
    schema.relations[0].onUpdate = "CASCADE";
    expect(generateDBML(schema)).toContain("Ref: child.pid > parent.id [delete: set null, update: cascade]");
  });

  it("컬럼이 해석되지 않는 관계는 Ref를 만들지 않는다", () => {
    const schema = createSchema({ name: "s" });
    schema.entities = [createEntity({ name: "a", columns: [createColumn({ name: "id", type: "int" })] })];
    schema.relations = [
      createRelation({
        sourceEntityId: "missing",
        sourceColumnId: "missing",
        targetEntityId: "missing",
        targetColumnId: "missing",
        cardinality: "1:1",
      }),
    ];
    expect(generateDBML(schema)).not.toContain("Ref:");
  });

  it("테이블/컬럼 note의 개행·제어문자 주입을 이스케이프하여 블록 탈출을 차단한다 (SEC-06)", () => {
    const payload = "line1\n}\nTable injected { id int }\r\nend\0\x07\u2028sep";
    const schema = createSchema({ name: "s" });
    schema.entities = [
      createEntity({
        name: "users",
        comment: payload,
        columns: [createColumn({ name: "id", type: "int", comment: payload })],
      }),
    ];

    const out = generateDBML(schema);
    expect(out).not.toContain("\0");
    expect(out).not.toContain("\x07");
    expect(out).not.toContain("\u2028");
    expect(out.match(/^Table /gm)).toHaveLength(1);
    expect(out).toContain("note: 'line1\\n}\\nTable injected { id int }\\nend\\nsep'");
    expect(out).toContain("Note: 'line1\\n}\\nTable injected { id int }\\nend\\nsep'");
  });

  it("defaultValue의 백틱과 개행 탈출 시도를 무력화한다 (SEC-06)", () => {
    const schema = createSchema({ name: "s" });
    schema.entities = [
      createEntity({
        name: "users",
        columns: [
          createColumn({
            name: "a",
            type: "int",
            defaultValue: "0`]\n}\nTable injected { id int }",
          }),
          createColumn({
            name: "b",
            type: "int",
            defaultValue: "`\0\n",
          }),
        ],
      }),
    ];

    const out = generateDBML(schema);
    expect(out).not.toContain("\0");
    expect(out.match(/^Table /gm)).toHaveLength(1);
    const lineA = out.split("\n").find((line) => line.trim().startsWith("a int"))!;
    expect(lineA.match(/`/g)).toHaveLength(2);
    expect(lineA).toContain("default: `0] } Table injected { id int }`");
    const lineB = out.split("\n").find((line) => line.trim().startsWith("b int"))!;
    expect(lineB).not.toContain("default:");
  });

  it("안전하지 않은 공백·괄호·주석·개행 포함 col.type을 단일 행 인용 타입으로 감싼다 (SEC-06)", () => {
    const schema = createSchema({ name: "s" });
    schema.entities = [
      createEntity({
        name: "users",
        columns: [
          createColumn({ name: "simple_int", type: "int" }),
          createColumn({ name: "simple_v", type: "VARCHAR(255)" }),
          createColumn({ name: "simple_d", type: "DECIMAL(10,2)" }),
          createColumn({ name: "simple_s", type: "public.status" }),
          createColumn({ name: "dp", type: "DOUBLE PRECISION" }),
          createColumn({ name: "arr", type: "TEXT[]" }),
          createColumn({ name: "ref_inj", type: "int [pk, ref: > other.id]", isPrimaryKey: true }),
          createColumn({ name: "blk_inj", type: "int\n}\nTable injected { x int }" }),
          createColumn({ name: "quote_inj", type: 'int" }\nTable evil { x int }' }),
          createColumn({ name: "line_cmt", type: "int // comment", isPrimaryKey: true }),
          createColumn({ name: "blk_cmt", type: "int /* x */", isPrimaryKey: true }),
        ],
      }),
    ];

    const out = generateDBML(schema);
    expect(out.match(/^Table /gm)).toHaveLength(1);
    expect(out).toContain("  simple_int int\n");
    expect(out).toContain("  simple_v VARCHAR(255)\n");
    expect(out).toContain("  simple_d DECIMAL(10,2)\n");
    expect(out).toContain("  simple_s public.status\n");
    expect(out).toContain('  dp "DOUBLE PRECISION"\n');
    expect(out).toContain('  arr "TEXT[]"\n');
    expect(out).toContain('  ref_inj "int [pk, ref: > other.id]" [pk]\n');
    expect(out).toContain('  blk_inj "int } Table injected { x int }"\n');
    expect(out).toContain(String.raw`  quote_inj "int\" } Table evil { x int }"` + "\n");
    expect(out).toContain('  line_cmt "int // comment" [pk]\n');
    expect(out).toContain('  blk_cmt "int /* x */" [pk]\n');
  });

  it("식별자의 개행·제어문자를 정제하고 빈 이름은 unnamed로 대체한다", () => {
    const schema = createSchema({ name: "s" });
    schema.entities = [
      createEntity({
        name: "bad\ntable\0",
        columns: [createColumn({ name: "", type: "int" })],
      }),
    ];

    const out = generateDBML(schema);
    expect(out).not.toContain("\0");
    expect(out).toContain('Table "bad table" {');
    expect(out).toContain("  unnamed int");
  });

  it("defaultValue의 끝 역슬래시를 이스케이프하여 DBML v3 백틱 탈출을 차단한다 (SEC-06)", () => {
    const schema = createSchema({ name: "s" });
    schema.entities = [
      createEntity({
        name: "users",
        columns: [
          createColumn({
            name: "id",
            type: "int",
            defaultValue: "0\\",
            comment: "`] } Table injected { id int } //",
          }),
          createColumn({ name: "ws_bs", type: "int", defaultValue: "0\\ " }),
          createColumn({ name: "dbl_bs", type: "int", defaultValue: "0\\\\" }),
          createColumn({ name: "bs_bt", type: "int", defaultValue: "0\\`" }),
          createColumn({ name: "mid_bs", type: "text", defaultValue: "a\\nb" }),
        ],
      }),
    ];

    const out = generateDBML(schema);
    expect(out.match(/^Table /gm)).toHaveLength(1);

    const idLine = out.split("\n").find((line) => line.trim().startsWith("id int"))!;
    expect(idLine).toBe("  id int [default: `0\\\\`, note: '`] } Table injected { id int } //']");
    const defaultMatch = /default: `([^`]*)`/.exec(idLine);
    expect(defaultMatch).not.toBeNull();
    expect(defaultMatch![1]).toBe("0\\\\");

    expect(out).toContain("  ws_bs int [default: `0\\\\`]\n");
    expect(out).toContain("  dbl_bs int [default: `0\\\\\\\\`]\n");
    expect(out).toContain("  bs_bt int [default: `0\\\\`]\n");
    expect(out).toContain("  mid_bs text [default: `a\\\\nb`]\n");
  });
});
