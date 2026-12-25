import type { Cardinality, Column, ERDSchema, Entity, Relation } from "../model/types";
import { createColumn, createEntity, createRelation, createSchema } from "../model/factory";

type Key = "pk" | "fk" | "";
type ColumnSpec = [name: string, type: string, comment: string, key?: Key, nullable?: "null"];

interface TableSpec {
  name: string;
  comment: string;
  domain: string;
  columns: ColumnSpec[];
}

const TABLES: TableSpec[] = [
  {
    name: "users",
    comment: "회원",
    domain: "인증/회원",
    columns: [
      ["id", "BIGINT", "회원 ID", "pk"],
      ["email", "VARCHAR(255)", "이메일"],
      ["name", "VARCHAR(100)", "이름"],
      ["phone", "VARCHAR(20)", "휴대폰 번호", "", "null"],
      ["grade", "VARCHAR(20)", "회원 등급"],
      ["status", "VARCHAR(20)", "회원 상태"],
      ["created_at", "TIMESTAMPTZ", "가입 일시"],
    ],
  },
  {
    name: "shipping_addresses",
    comment: "배송지",
    domain: "인증/회원",
    columns: [
      ["id", "BIGINT", "배송지 ID", "pk"],
      ["user_id", "BIGINT", "회원 ID", "fk"],
      ["recipient_name", "VARCHAR(100)", "받는 사람"],
      ["phone", "VARCHAR(20)", "연락처"],
      ["postal_code", "VARCHAR(10)", "우편번호"],
      ["address", "VARCHAR(300)", "주소"],
      ["is_default", "BOOLEAN", "기본 배송지 여부"],
    ],
  },
  {
    name: "orders",
    comment: "주문",
    domain: "주문/결제",
    columns: [
      ["id", "BIGINT", "주문 ID", "pk"],
      ["user_id", "BIGINT", "회원 ID", "fk"],
      ["shipping_address_id", "BIGINT", "배송지 ID", "fk"],
      ["order_number", "VARCHAR(40)", "주문 번호"],
      ["status", "VARCHAR(20)", "주문 상태"],
      ["total_amount", "NUMERIC(12,2)", "총 주문 금액"],
      ["ordered_at", "TIMESTAMPTZ", "주문 일시"],
    ],
  },
  {
    name: "order_items",
    comment: "주문상품",
    domain: "주문/결제",
    columns: [
      ["id", "BIGINT", "주문상품 ID", "pk"],
      ["order_id", "BIGINT", "주문 ID", "fk"],
      ["product_id", "BIGINT", "상품 ID", "fk"],
      ["coupon_id", "BIGINT", "적용 쿠폰 ID", "fk", "null"],
      ["quantity", "INTEGER", "수량"],
      ["unit_price", "NUMERIC(12,2)", "주문 시점 단가"],
    ],
  },
  {
    name: "payments",
    comment: "결제",
    domain: "주문/결제",
    columns: [
      ["id", "BIGINT", "결제 ID", "pk"],
      ["order_id", "BIGINT", "주문 ID", "fk"],
      ["method", "VARCHAR(20)", "결제 수단"],
      ["status", "VARCHAR(20)", "결제 상태"],
      ["amount", "NUMERIC(12,2)", "결제 금액"],
      ["paid_at", "TIMESTAMPTZ", "결제 일시", "", "null"],
    ],
  },
  {
    name: "products",
    comment: "상품",
    domain: "상품/재고",
    columns: [
      ["id", "BIGINT", "상품 ID", "pk"],
      ["sku", "VARCHAR(50)", "상품 코드"],
      ["name", "VARCHAR(200)", "상품명"],
      ["price", "NUMERIC(12,2)", "판매가"],
      ["stock_quantity", "INTEGER", "재고 수량"],
      ["status", "VARCHAR(20)", "판매 상태"],
    ],
  },
  {
    name: "discount_coupons",
    comment: "할인쿠폰",
    domain: "상품/재고",
    columns: [
      ["id", "BIGINT", "쿠폰 ID", "pk"],
      ["code", "VARCHAR(40)", "쿠폰 코드"],
      ["discount_rate", "NUMERIC(5,2)", "할인율(%)"],
      ["valid_from", "DATE", "사용 시작일"],
      ["valid_until", "DATE", "사용 종료일"],
    ],
  },
];

const REFERENCES: Array<[child: string, column: string, parent: string, cardinality?: Cardinality]> = [
  ["shipping_addresses", "user_id", "users"],
  ["orders", "user_id", "users"],
  ["orders", "shipping_address_id", "shipping_addresses"],
  ["order_items", "order_id", "orders"],
  ["order_items", "product_id", "products"],
  ["order_items", "coupon_id", "discount_coupons"],
  ["payments", "order_id", "orders", "1:1"],
];

export const SAMPLE_FOCUS_TABLE = "orders";

/** The seven-table e-commerce schema offered on an empty canvas. */
export function createEcommerceSample(): ERDSchema {
  const entities: Entity[] = TABLES.map(({ name, comment, domain, columns }) =>
    createEntity({
      name,
      comment,
      domain,
      columns: columns.map(([columnName, type, columnComment, key, nullable]): Column =>
        createColumn({
          name: columnName,
          type,
          comment: columnComment,
          nullable: nullable === "null",
          isPrimaryKey: key === "pk",
          isForeignKey: key === "fk",
        })),
    }));

  const find = (tableName: string, columnName: string) => {
    const entity = entities.find((candidate) => candidate.name === tableName)!;
    return { entityId: entity.id, columnId: entity.columns.find((column) => column.name === columnName)!.id };
  };
  const relations: Relation[] = REFERENCES.map(([child, column, parent, cardinality = "N:1"]) => {
    const source = find(child, column);
    const target = find(parent, "id");
    return createRelation({
      sourceEntityId: source.entityId,
      sourceColumnId: source.columnId,
      targetEntityId: target.entityId,
      targetColumnId: target.columnId,
      cardinality,
      source: "ddl",
    });
  });

  return { ...createSchema({ name: "이커머스 샘플 DB" }), entities, relations };
}
