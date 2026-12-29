export type ColumnType = string;

/** A table or column name, and how an import wrote it. */
export interface WrittenName {
  name: string;
  /**
   * The name again, if it has capitals and stood in the DDL without quotes.
   * PostgreSQL reads such a name in lower case, so an export must not quote it
   * either. Renaming ends that, because the two names then differ.
   */
  unquotedName?: string;
}

export interface Column extends WrittenName {
  id: string;
  type: ColumnType;
  nullable: boolean;
  isPrimaryKey: boolean;
  /** Place in a composite primary key, from 1. Only set where the key does not follow the column order. */
  primaryKeyPosition?: number;
  isForeignKey: boolean;
  isUnique?: boolean;
  isAutoIncrement?: boolean;
  defaultValue?: string;
  comment?: string;
}

export interface Entity extends WrittenName {
  id: string;
  comment?: string;
  headerColor?: string;
  status?: EntityStatus;
  /** Business domain label (e.g. "주문/결제"). When absent the domain is inferred from the table name. */
  domain?: string;
  columns: Column[];
  position: { x: number; y: number };
  width: number;
  height: number;
}

export type EntityStatus = "new" | "existing" | "modified" | "deprecated";

export type Cardinality = "1:1" | "1:N" | "N:1" | "N:M";

/** What a database does with the child rows. Without one it does nothing, as with NO ACTION. */
export type ReferentialAction = "CASCADE" | "RESTRICT" | "NO ACTION" | "SET NULL" | "SET DEFAULT";

export const REFERENTIAL_ACTIONS: readonly ReferentialAction[] = [
  "CASCADE", "RESTRICT", "NO ACTION", "SET NULL", "SET DEFAULT",
];

export interface ReferentialActions {
  onDelete?: ReferentialAction;
  onUpdate?: ReferentialAction;
}

export interface Relation extends ReferentialActions {
  id: string;
  name?: string;
  /** As in WrittenName, for the name of the constraint. */
  unquotedName?: string;
  sourceEntityId: string;
  sourceColumnId: string;
  targetEntityId: string;
  targetColumnId: string;
  cardinality: Cardinality;
  source: "ddl" | "manual" | "inferred" | "ai";
}

export interface ERDSchema {
  version: number;
  name: string;
  entities: Entity[];
  relations: Relation[];
  viewport: {
    x: number;
    y: number;
    zoom: number;
  };
}

export interface ParseError {
  line: number;
  message: string;
  snippet: string;
}

export interface ParseWarning {
  line: number;
  message: string;
  snippet: string;
}

export type AlterDirective =
  | { kind: "addColumn"; tableName: string; column: Column }
  | { kind: "dropColumn"; tableName: string; columnName: string }
  | { kind: "modifyColumn"; tableName: string; column: Column }
  | { kind: "renameColumn"; tableName: string; from: string; column: Column }
  | { kind: "alterColumn"; tableName: string; columnName: string; changes: ColumnChanges }
  | { kind: "addPrimaryKey"; tableName: string; columnNames: string[] };

/** What one ALTER sets on a column that keeps the rest of its definition. */
export type ColumnChanges = Partial<Pick<Column, "nullable" | "defaultValue" | "isUnique" | "isAutoIncrement">>;

/** A key statement that was not understood, so the import says nothing about these marks of the table. */
export interface UnreadKey {
  tableName: string;
  key: "primary" | "unique" | "foreign";
  /** The columns that hold a foreign key. Absent if they could not be read either. */
  columnNames?: string[];
}

export interface ParsedForeignKey extends ReferentialActions {
  sourceTable: string;
  /** Set if the same text creates the table, which can share its name with others in the text. */
  sourceEntityId?: string;
  sourceColumn: string;
  targetTable: string;
  /** Like sourceEntityId. Null if the text has a table of that name, but in another schema. */
  targetEntityId?: string | null;
  /** Absent in `REFERENCES users`, which means the primary key of that table. */
  targetColumn?: string;
  cardinality: "N:1";
  name?: string;
  unquotedName?: string;
  line: number;
}

export interface ParseResult {
  schema: ERDSchema;
  alters: AlterDirective[];
  foreignKeys: ParsedForeignKey[];
  unreadKeys: UnreadKey[];
  /** Every table that a statement creates, alters, comments or refers to, also where the statement is skipped. */
  namedTables: ReadonlySet<string>;
  errors: ParseError[];
  warnings: ParseWarning[];
}
