import type { SQLDialect } from "../product/merge";

/**
 * A small database that changes, as the migrations of a project change it. It is
 * the judge of a merge: it knows what is there after each change, and it knows
 * nothing about how the app reads SQL. Columns and tables have a number that
 * stays the same when their name changes.
 */
export interface Database {
  tables: Table[];
  keys: Key[];
}

export interface Table {
  uid: number;
  name: string;
  comment?: string;
  columns: Column[];
  /** Columns in the order of the key. */
  primaryKey: Column[];
}

export interface Column {
  uid: number;
  name: string;
  type: string;
  isRequired: boolean;
  isUnique: boolean;
  defaultValue?: string;
  comment?: string;
}

/** A foreign key of one column. */
export interface Key {
  name: string;
  child: Column;
  parent: Column;
  actions: string;
}

export const tableOf = (database: Database, column: Column): Table => database.tables.find(({ columns }) => columns.includes(column))!;
export const findTable = (database: Database, name: string): Table | undefined => database.tables.find((table) => table.name === name);
export const findColumn = (table: Table | undefined, name: string): Column | undefined => table?.columns.find((column) => column.name === name);

let lastUid = 0;
export const createColumn = (name: string, type: string, rest: Partial<Column> = {}): Column => ({ uid: ++lastUid, name, type, isRequired: false, isUnique: false, ...rest });
export function createTable(name: string, columns: Column[]): Table {
  const id = createColumn("id", "INT", { isRequired: true });
  return { uid: ++lastUid, name, columns: [id, ...columns], primaryKey: [id] };
}

// ---- What the database is in SQL ----

const quote = (text: string) => `'${text.replaceAll("'", "''")}'`;

/** `NOT NULL` is left to the primary key where that says it. */
function define(column: Column, dialect: SQLDialect): string {
  return [
    column.name,
    column.type,
    ...(column.isRequired ? ["NOT NULL"] : []),
    ...(column.defaultValue === undefined ? [] : [`DEFAULT ${column.defaultValue}`]),
    ...(column.comment !== undefined && dialect === "mysql" ? [`COMMENT ${quote(column.comment)}`] : []),
  ].join(" ");
}

function commentOn(database: Database, item: Table | Column): string {
  const name = "columns" in item ? `TABLE ${item.name}` : `COLUMN ${tableOf(database, item).name}.${item.name}`;
  return `COMMENT ON ${name} IS ${item.comment === undefined ? "NULL" : quote(item.comment)};`;
}

const defineKey = (database: Database, { name, child, parent, actions }: Key) =>
  `CONSTRAINT ${name} FOREIGN KEY (${child.name}) REFERENCES ${tableOf(database, parent).name} (${parent.name})${actions && ` ${actions}`}`;

/** `CREATE TABLE` with everything that belongs to the table. */
export function writeCreate(database: Database, table: Table, dialect: SQLDialect): string {
  const { name, columns, primaryKey, comment } = table;
  const parts = [
    ...columns.map((column) => define(column, dialect) + (column.isUnique ? " UNIQUE" : "")),
    ...(primaryKey.length > 0 ? [`PRIMARY KEY (${primaryKey.map((column) => column.name).join(", ")})`] : []),
    ...database.keys.filter(({ child }) => columns.includes(child)).map((key) => defineKey(database, key)),
  ];
  const comments = dialect === "mysql" ? [] : [table, ...columns].filter((item) => item.comment !== undefined).map((item) => commentOn(database, item));
  return [`CREATE TABLE ${name} (${parts.join(", ")})${comment !== undefined && dialect === "mysql" ? ` COMMENT=${quote(comment)}` : ""};`, ...comments].join("\n");
}

export const writeKey = (database: Database, key: Key): string => `ALTER TABLE ${tableOf(database, key.child).name} ADD ${defineKey(database, key)};`;

// ---- Changes ----

export interface Change {
  /** Reads like `users: rename a to b`. */
  text: string;
  /** The text without names, to sort changes of one kind together. */
  kind: string;
  /** Changes the database. Returns the statement that does it, or null where the database would refuse it. */
  run(database: Database, dialect: SQLDialect): string | null;
}

const COLUMN_NAMES = ["a", "b", "c", "d"];
const TABLE_NAMES = ["users", "orders", "items"];
/** Types with default values that they accept. Pairs of them differ in the name, a number, a value, the case of a value, or the order of the values. */
const DEFAULTS_BY_TYPE: Record<string, string[]> = {
  "INT": ["1", "2"],
  "BIGINT": ["1", "2"],
  "DECIMAL(8,2)": ["1", "1.5"],
  "VARCHAR(20)": ["'x'", "'X'", "''"],
  "VARCHAR(40)": ["'x'", "'X'", "''"],
  "TIMESTAMP": ["CURRENT_TIMESTAMP"],
  "ENUM('x','y')": ["'x'"],
  "ENUM('x','z')": ["'x'"],
  "ENUM('X','y')": ["'X'"],
  "ENUM('y','x')": ["'x'"],
};
const TYPES = Object.keys(DEFAULTS_BY_TYPE);
const DEFAULTS = [...new Set(Object.values(DEFAULTS_BY_TYPE).flat())];
const COMMENTS = ["one", "One", "it's", "two\nlines"];
const ACTIONS = ["", "ON DELETE CASCADE", "ON DELETE SET NULL", "ON UPDATE CASCADE", "ON DELETE CASCADE ON UPDATE CASCADE"];

/** Whether the database lets the column be the target of a foreign key. */
const canBeParent = ({ primaryKey }: Table, column: Column) => column.isUnique || (primaryKey.length === 1 && primaryKey[0] === column);
const isInKey = ({ keys }: Database, column: Column) => keys.some(({ child, parent }) => child === column || parent === column);

/**
 * Every change that can be named for these tables, with names from small sets, so
 * that a name often comes back. The database refuses some of them (`run` gives null).
 */
export function listChanges(database: Database): Change[] {
  const changes: Change[] = [];
  /** `run` gets the table and returns the end of an ALTER TABLE, or a whole statement with `;`, or null. */
  const change = (tableName: string, kind: string, details: string, run: (table: Table, database: Database, dialect: SQLDialect) => string | null) => {
    changes.push({
      text: `${tableName}: ${kind} ${details}`,
      kind,
      run(db, dialect) {
        const table = findTable(db, tableName);
        const sql = table ? run(table, db, dialect) : null;
        return sql === null || sql.endsWith(";") ? sql : `ALTER TABLE ${tableName} ${sql};`;
      },
    });
  };
  /** The same for one column that has to be there. */
  const changeColumn = (tableName: string, name: string, kind: string, details: string, run: (column: Column, table: Table, database: Database, dialect: SQLDialect) => string | null) =>
    change(tableName, kind, `${name}${details && ` ${details}`}`, (table, db, dialect) => {
      const column = findColumn(table, name);
      return column ? run(column, table, db, dialect) : null;
    });

  for (const { name: tableName, columns } of database.tables) {
    for (const name of COLUMN_NAMES) {
      for (const [details, rest] of [["", {}], ["not null", { isRequired: true }], ["default 1", { defaultValue: "1" }]] as const) {
        change(tableName, "add", `${name} ${details}`.trim(), (table, _, dialect) => {
          if (findColumn(table, name)) return null;
          const column = createColumn(name, "INT", rest);
          table.columns.push(column);
          return `ADD COLUMN ${define(column, dialect)}`;
        });
      }
    }
    for (const { name } of columns) {
      const modify = (column: Column) => `MODIFY COLUMN ${define(column, "mysql")}`;
      changeColumn(tableName, name, "drop", "", (column, table, db) => {
        if (table.primaryKey.includes(column) || db.keys.some(({ parent }) => parent === column)) return null;
        table.columns.splice(table.columns.indexOf(column), 1);
        db.keys = db.keys.filter(({ child }) => child !== column);
        return `DROP COLUMN ${name}`;
      });
      for (const newName of COLUMN_NAMES) {
        changeColumn(tableName, name, "rename", `to ${newName}`, (column, table, _, dialect) => {
          if (findColumn(table, newName)) return null;
          column.name = newName;
          return dialect === "mysql" ? `CHANGE COLUMN ${name} ${define(column, dialect)}` : `RENAME COLUMN ${name} TO ${newName}`;
        });
      }
      for (const type of TYPES) {
        changeColumn(tableName, name, "retype", `as ${type}`, (column, _, db, dialect) => {
          if (column.type === type || isInKey(db, column) || column.defaultValue !== undefined) return null;
          if (dialect === "postgresql" && type.startsWith("ENUM")) return null;
          column.type = type;
          return dialect === "mysql" ? modify(column) : `ALTER COLUMN ${name} TYPE ${type}`;
        });
      }
      changeColumn(tableName, name, "require", "", (column, _, db, dialect) => {
        if (column.isRequired || db.keys.some(({ child, actions }) => child === column && actions.includes("SET NULL"))) return null;
        column.isRequired = true;
        return dialect === "mysql" ? modify(column) : `ALTER COLUMN ${name} SET NOT NULL`;
      });
      changeColumn(tableName, name, "no longer require", "", (column, table, _, dialect) => {
        if (!column.isRequired || table.primaryKey.includes(column)) return null;
        column.isRequired = false;
        return dialect === "mysql" ? modify(column) : `ALTER COLUMN ${name} DROP NOT NULL`;
      });
      for (const value of [...DEFAULTS, undefined]) {
        changeColumn(tableName, name, value === undefined ? "drop default" : "default", value === undefined ? "" : `is ${value}`, (column) => {
          if (column.defaultValue === value || (value !== undefined && !DEFAULTS_BY_TYPE[column.type].includes(value))) return null;
          column.defaultValue = value;
          return `ALTER COLUMN ${name} ${value === undefined ? "DROP DEFAULT" : `SET DEFAULT ${value}`}`;
        });
      }
      for (const comment of COMMENTS) {
        changeColumn(tableName, name, "comment", `is ${JSON.stringify(comment)}`, (column, _, db, dialect) => {
          if (column.comment === comment) return null;
          column.comment = comment;
          return dialect === "mysql" ? modify(column) : commentOn(db, column);
        });
      }
      changeColumn(tableName, name, "make unique", "", (column, table) => {
        if (column.isUnique || table.primaryKey.includes(column)) return null;
        column.isUnique = true;
        return `ADD UNIQUE (${name})`;
      });
      changeColumn(tableName, name, "move first", "", (column, table) => {
        if (table.columns[0] === column) return null;
        table.columns.splice(table.columns.indexOf(column), 1);
        table.columns.unshift(column);
        return `${modify(column)} FIRST`;
      });
      for (const { name: second } of columns) {
        changeColumn(tableName, name, "primary key", second === name ? "" : `with ${second}`, (column, table, db) => {
          const other = findColumn(table, second);
          const key = other && other !== column ? [column, other] : [column];
          if (!other || db.keys.some(({ parent }) => table.columns.includes(parent) && !parent.isUnique)) return null;
          if (db.keys.some(({ child, actions }) => key.includes(child) && actions.includes("SET NULL"))) return null;
          if (table.primaryKey.length === key.length && key.every((item, index) => table.primaryKey[index] === item)) return null;
          const drop = table.primaryKey.length > 0 ? "DROP PRIMARY KEY, " : "";
          table.primaryKey = key;
          for (const item of key) item.isRequired = true;
          return `${drop}ADD PRIMARY KEY (${key.map((item) => item.name).join(", ")})`;
        });
      }
      for (const parentTable of database.tables) {
        for (const { name: parentName } of parentTable.columns) {
          for (const actions of ACTIONS) {
            changeColumn(tableName, name, "refer", `to ${parentTable.name}.${parentName} ${actions.toLowerCase()}`.trim(), (child, _, db) => {
              const target = findTable(db, parentTable.name);
              const parent = findColumn(target, parentName);
              if (!target || !parent || parent === child || !canBeParent(target, parent) || child.type !== parent.type) return null;
              if (actions.includes("SET NULL") && child.isRequired) return null;
              // Two keys on one column are allowed, but not twice the same.
              if (db.keys.some((key) => key.child === child && key.parent === parent && key.actions === actions)) return null;
              const count = db.keys.filter((key) => key.child === child).length;
              const key: Key = { name: `${tableName}_${name}_fk${count > 0 ? count + 1 : ""}`, child, parent, actions };
              if (db.keys.some((other) => other.name === key.name)) return null;
              db.keys.push(key);
              return writeKey(db, key);
            });
          }
        }
      }
    }
    for (const comment of COMMENTS) {
      change(tableName, "comment on table", `is ${JSON.stringify(comment)}`, (table, db, dialect) => {
        if (table.comment === comment) return null;
        table.comment = comment;
        return dialect === "mysql" ? `COMMENT = ${quote(comment)}` : commentOn(db, table);
      });
    }
    change(tableName, "drop table", "", (table, db) => {
      if (db.keys.some(({ child, parent }) => table.columns.includes(parent) && !table.columns.includes(child))) return null;
      db.tables.splice(db.tables.indexOf(table), 1);
      db.keys = db.keys.filter(({ child }) => !table.columns.includes(child));
      return `DROP TABLE ${tableName};`;
    });
  }
  for (const { name, child } of database.keys) {
    const tableName = tableOf(database, child).name;
    change(tableName, "drop key", name, (_, db) => {
      const key = db.keys.find((candidate) => candidate.name === name);
      if (!key) return null;
      db.keys.splice(db.keys.indexOf(key), 1);
      return `DROP CONSTRAINT ${name}`;
    });
  }
  for (const name of TABLE_NAMES) {
    changes.push({
      text: `${name}: create table`,
      kind: "create table",
      run(db, dialect) {
        if (findTable(db, name)) return null;
        const table = createTable(name, [createColumn("a", "INT")]);
        db.tables.push(table);
        return writeCreate(db, table, dialect);
      },
    });
  }
  return changes;
}
