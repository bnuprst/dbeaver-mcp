/**
 * Catalog for MySQL and MariaDB, from information_schema. A MySQL "schema" is a
 * database. Results use the same field names as the PostgreSQL catalog where the
 * concept is the same.
 */

import type { DbeaverConnection } from "../dbeaver/workspace.js";
import { toObjects } from "../format.js";
import { toLikePattern } from "./postgres-catalog.js";
import type { Catalog, ListTablesOptions, QueryLimits, RelationRef, ResultSet, Row, TableDescription } from "./types.js";

const SYSTEM_SCHEMAS = `('mysql', 'information_schema', 'performance_schema', 'sys')`;

const KIND = `CASE t.TABLE_TYPE WHEN 'BASE TABLE' THEN 'table' WHEN 'SYSTEM VERSIONED' THEN 'table'
  WHEN 'VIEW' THEN 'view' WHEN 'SYSTEM VIEW' THEN 'system view' ELSE LOWER(t.TABLE_TYPE) END`;

// Views carry the comment 'VIEW' in information_schema.
const TABLE_COMMENT = `NULLIF(NULLIF(t.TABLE_COMMENT, ''), 'VIEW')`;

export const LIST_SCHEMAS = `
SELECT s.SCHEMA_NAME AS \`schema\`,
       (SELECT COUNT(*) FROM information_schema.TABLES t WHERE t.TABLE_SCHEMA = s.SCHEMA_NAME) AS relations
FROM information_schema.SCHEMATA s
WHERE (? OR s.SCHEMA_NAME NOT IN ${SYSTEM_SCHEMAS})
ORDER BY s.SCHEMA_NAME`;

export const LIST_TABLES = `
SELECT t.TABLE_SCHEMA AS \`schema\`,
       t.TABLE_NAME AS name,
       ${KIND} AS kind,
       t.TABLE_ROWS AS estimated_rows,
       ${TABLE_COMMENT} AS comment
FROM information_schema.TABLES t
WHERE t.TABLE_TYPE IN (?)
  AND (t.TABLE_SCHEMA = ? OR (? IS NULL AND t.TABLE_SCHEMA NOT IN ${SYSTEM_SCHEMAS}))
  AND (? IS NULL OR LOWER(t.TABLE_NAME) LIKE LOWER(?) OR LOWER(t.TABLE_COMMENT) LIKE LOWER(?))
ORDER BY t.TABLE_SCHEMA, t.TABLE_NAME
LIMIT ?`;

export const FIND_RELATION = `
SELECT t.TABLE_SCHEMA AS \`schema\`, t.TABLE_NAME AS name
FROM information_schema.TABLES t
WHERE (? IS NULL OR LOWER(t.TABLE_SCHEMA) = LOWER(?))
  AND LOWER(t.TABLE_NAME) = LOWER(?)
ORDER BY (BINARY t.TABLE_NAME = ?) DESC, (t.TABLE_SCHEMA = DATABASE()) DESC, t.TABLE_SCHEMA
LIMIT 20`;

export const RELATION_INFO = `
SELECT ${KIND} AS kind,
       ${TABLE_COMMENT} AS comment,
       t.TABLE_ROWS AS estimated_rows,
       t.DATA_LENGTH + t.INDEX_LENGTH AS total_bytes,
       t.ENGINE AS engine,
       v.VIEW_DEFINITION AS view_definition
FROM information_schema.TABLES t
LEFT JOIN information_schema.VIEWS v ON v.TABLE_SCHEMA = t.TABLE_SCHEMA AND v.TABLE_NAME = t.TABLE_NAME
WHERE t.TABLE_SCHEMA = ? AND t.TABLE_NAME = ?`;

export const COLUMNS = `
SELECT c.COLUMN_NAME AS name,
       c.COLUMN_TYPE AS type,
       c.IS_NULLABLE = 'YES' AS nullable,
       c.COLUMN_DEFAULT AS \`default\`,
       NULLIF(c.EXTRA, '') AS extra,
       NULLIF(c.GENERATION_EXPRESSION, '') AS \`generated\`,
       NULLIF(c.COLUMN_COMMENT, '') AS comment
FROM information_schema.COLUMNS c
WHERE c.TABLE_SCHEMA = ? AND c.TABLE_NAME = ?
ORDER BY c.ORDINAL_POSITION`;

export const KEY_CONSTRAINTS = `
SELECT tc.CONSTRAINT_NAME AS name,
       tc.CONSTRAINT_TYPE AS type,
       GROUP_CONCAT(k.COLUMN_NAME ORDER BY k.ORDINAL_POSITION SEPARATOR ', ') AS cols,
       MAX(k.REFERENCED_TABLE_SCHEMA) AS ref_schema,
       MAX(k.REFERENCED_TABLE_NAME) AS ref_table,
       GROUP_CONCAT(k.REFERENCED_COLUMN_NAME ORDER BY k.ORDINAL_POSITION SEPARATOR ', ') AS ref_cols,
       MAX(rc.UPDATE_RULE) AS on_update,
       MAX(rc.DELETE_RULE) AS on_delete
FROM information_schema.TABLE_CONSTRAINTS tc
JOIN information_schema.KEY_COLUMN_USAGE k
  ON k.CONSTRAINT_SCHEMA = tc.CONSTRAINT_SCHEMA AND k.CONSTRAINT_NAME = tc.CONSTRAINT_NAME
 AND k.TABLE_SCHEMA = tc.TABLE_SCHEMA AND k.TABLE_NAME = tc.TABLE_NAME
LEFT JOIN information_schema.REFERENTIAL_CONSTRAINTS rc
  ON rc.CONSTRAINT_SCHEMA = tc.CONSTRAINT_SCHEMA AND rc.CONSTRAINT_NAME = tc.CONSTRAINT_NAME
 AND rc.TABLE_NAME = tc.TABLE_NAME
WHERE tc.TABLE_SCHEMA = ? AND tc.TABLE_NAME = ? AND tc.CONSTRAINT_TYPE <> 'CHECK'
GROUP BY tc.CONSTRAINT_NAME, tc.CONSTRAINT_TYPE`;

/** CHECK_CONSTRAINTS has TABLE_NAME on MariaDB only; MySQL (8.0.16+) needs the join. */
export const CHECKS_MYSQL = `
SELECT cc.CONSTRAINT_NAME AS name, cc.CHECK_CLAUSE AS clause
FROM information_schema.CHECK_CONSTRAINTS cc
JOIN information_schema.TABLE_CONSTRAINTS tc
  ON tc.CONSTRAINT_SCHEMA = cc.CONSTRAINT_SCHEMA AND tc.CONSTRAINT_NAME = cc.CONSTRAINT_NAME AND tc.CONSTRAINT_TYPE = 'CHECK'
WHERE tc.TABLE_SCHEMA = ? AND tc.TABLE_NAME = ?
ORDER BY cc.CONSTRAINT_NAME`;

export const CHECKS_MARIADB = `
SELECT cc.CONSTRAINT_NAME AS name, cc.CHECK_CLAUSE AS clause
FROM information_schema.CHECK_CONSTRAINTS cc
WHERE cc.CONSTRAINT_SCHEMA = ? AND cc.TABLE_NAME = ?
ORDER BY cc.CONSTRAINT_NAME`;

export const REFERENCED_BY = `
SELECT CONCAT(k.TABLE_SCHEMA, '.', k.TABLE_NAME) AS from_table,
       k.CONSTRAINT_NAME AS name,
       GROUP_CONCAT(k.COLUMN_NAME ORDER BY k.ORDINAL_POSITION SEPARATOR ', ') AS cols,
       GROUP_CONCAT(k.REFERENCED_COLUMN_NAME ORDER BY k.ORDINAL_POSITION SEPARATOR ', ') AS ref_cols
FROM information_schema.KEY_COLUMN_USAGE k
WHERE k.REFERENCED_TABLE_SCHEMA = ? AND k.REFERENCED_TABLE_NAME = ?
GROUP BY k.TABLE_SCHEMA, k.TABLE_NAME, k.CONSTRAINT_NAME
ORDER BY 1, 2`;

export const INDEXES = `
SELECT s.INDEX_NAME AS name,
       MIN(s.NON_UNIQUE) AS non_unique,
       MAX(s.INDEX_TYPE) AS index_type,
       GROUP_CONCAT(CONCAT(IFNULL(s.COLUMN_NAME, '(expression)'), IF(s.SUB_PART IS NULL, '', CONCAT('(', s.SUB_PART, ')')))
                    ORDER BY s.SEQ_IN_INDEX SEPARATOR ', ') AS cols
FROM information_schema.STATISTICS s
WHERE s.TABLE_SCHEMA = ? AND s.TABLE_NAME = ?
GROUP BY s.INDEX_NAME
ORDER BY s.INDEX_NAME = 'PRIMARY' DESC, s.INDEX_NAME`;

export const FIND_COLUMNS = `
SELECT c.TABLE_SCHEMA AS \`schema\`,
       c.TABLE_NAME AS \`table\`,
       ${KIND} AS kind,
       c.COLUMN_NAME AS \`column\`,
       c.COLUMN_TYPE AS type,
       NULLIF(c.COLUMN_COMMENT, '') AS comment
FROM information_schema.COLUMNS c
JOIN information_schema.TABLES t ON t.TABLE_SCHEMA = c.TABLE_SCHEMA AND t.TABLE_NAME = c.TABLE_NAME
WHERE (c.TABLE_SCHEMA = ? OR (? IS NULL AND c.TABLE_SCHEMA NOT IN ${SYSTEM_SCHEMAS}))
  AND (LOWER(c.COLUMN_NAME) LIKE LOWER(?) OR LOWER(c.COLUMN_COMMENT) LIKE LOWER(?))
ORDER BY c.TABLE_SCHEMA, c.TABLE_NAME, c.ORDINAL_POSITION
LIMIT ?`;

/** Like PostgreSQL's pg_size_pretty: "8192 bytes", "424 kB", "13 MB". */
export function prettySize(bytes: number): string {
  const units = ["bytes", "kB", "MB", "GB", "TB", "PB"];
  let size = bytes;
  let unit = 0;
  while (Math.abs(size) >= 10 * 1024 && unit < units.length - 1) {
    size /= 1024;
    unit++;
  }
  return `${Math.round(size)} ${units[unit]}`;
}

function quote(name: unknown): string {
  return `\`${String(name).replace(/`/g, "``")}\``;
}

type Reader = (conn: DbeaverConnection, sql: string, params: unknown[], limits: QueryLimits) => Promise<ResultSet>;

export class MysqlCatalog implements Catalog {
  constructor(
    private read: Reader,
    private flavor: (conn: DbeaverConnection) => Promise<"mysql" | "mariadb">,
  ) {}

  async listSchemas(conn: DbeaverConnection, limits: QueryLimits, includeSystem: boolean): Promise<Row[]> {
    return toObjects(await this.read(conn, LIST_SCHEMAS, [includeSystem], limits));
  }

  async listTables(conn: DbeaverConnection, limits: QueryLimits, opts: ListTablesOptions): Promise<Row[]> {
    const kinds = opts.includeViews ? ["BASE TABLE", "SYSTEM VERSIONED", "VIEW"] : ["BASE TABLE", "SYSTEM VERSIONED"];
    const schema = opts.schema ?? null;
    const like = toLikePattern(opts.filter);
    const params = [kinds, schema, schema, like, like, like, opts.limit];
    return toObjects(await this.read(conn, LIST_TABLES, params, limits));
  }

  async findRelations(conn: DbeaverConnection, limits: QueryLimits, name: string, schema?: string): Promise<RelationRef[]> {
    const s = schema ?? null;
    const rows = toObjects(await this.read(conn, FIND_RELATION, [s, s, name, name], limits));
    return rows.map((r) => ({ schema: String(r.schema), name: String(r.name), key: JSON.stringify([r.schema, r.name]) }));
  }

  async describe(conn: DbeaverConnection, limits: QueryLimits, ref: RelationRef): Promise<TableDescription> {
    const id = [ref.schema, ref.name];
    const flavor = await this.flavor(conn);
    const [info, columns, keys, checks, referencedBy, indexes] = await Promise.all([
      this.read(conn, RELATION_INFO, id, limits),
      this.read(conn, COLUMNS, id, limits),
      this.read(conn, KEY_CONSTRAINTS, id, limits),
      // CHECK constraints need MySQL 8.0.16+ / MariaDB 10.2+; older servers simply have none to show.
      this.read(conn, flavor === "mariadb" ? CHECKS_MARIADB : CHECKS_MYSQL, id, limits).catch(() => undefined),
      this.read(conn, REFERENCED_BY, id, limits),
      this.read(conn, INDEXES, id, limits),
    ]);

    const meta = toObjects(info, 20_000)[0] ?? {};
    if (meta.total_bytes !== undefined) {
      meta.total_size = prettySize(Number(meta.total_bytes));
      delete meta.total_bytes;
    }
    // Keep the field order close to PostgreSQL's: kind, comment, rows, size, then the rest.
    const { kind, comment, estimated_rows, total_size, ...rest } = meta;
    const infoRow: Row = { kind, comment, estimated_rows, total_size, ...rest };
    // Empty when the user may not see the view's source (needs SHOW VIEW).
    if (infoRow.view_definition === "") infoRow.view_definition = undefined;
    for (const k of Object.keys(infoRow)) if (infoRow[k] === undefined) delete infoRow[k];

    const order: Record<string, number> = { "PRIMARY KEY": 0, UNIQUE: 1, "FOREIGN KEY": 2 };
    const constraints: Row[] = toObjects(keys)
      .sort((a, b) => (order[String(a.type)] ?? 3) - (order[String(b.type)] ?? 3) || String(a.name).localeCompare(String(b.name)))
      .map((k) => {
        let definition = `${k.type} (${k.cols})`;
        if (k.type === "FOREIGN KEY") {
          definition += ` REFERENCES ${k.ref_schema}.${k.ref_table}(${k.ref_cols})`;
          if (k.on_update && k.on_update !== "RESTRICT" && k.on_update !== "NO ACTION") definition += ` ON UPDATE ${k.on_update}`;
          if (k.on_delete && k.on_delete !== "RESTRICT" && k.on_delete !== "NO ACTION") definition += ` ON DELETE ${k.on_delete}`;
        }
        return { name: k.name, type: String(k.type).toLowerCase(), definition };
      });
    if (checks) {
      for (const c of toObjects(checks)) constraints.push({ name: c.name, type: "check", definition: `CHECK (${c.clause})` });
    }

    return {
      info: infoRow,
      columns: toObjects(columns).map((c) => {
        const col: Row = { ...c, nullable: Number(c.nullable) === 1 };
        // MariaDB reports "no default" on nullable columns as the text NULL.
        if (flavor === "mariadb" && col.default === "NULL") delete col.default;
        return col;
      }),
      constraints,
      referencedBy: toObjects(referencedBy).map((r) => ({
        from_table: r.from_table,
        name: r.name,
        definition: `FOREIGN KEY (${r.cols}) REFERENCES ${ref.schema}.${ref.name}(${r.ref_cols})`,
      })),
      indexes: toObjects(indexes).map((i) => {
        const what =
          i.name === "PRIMARY" ? "PRIMARY KEY" : `${Number(i.non_unique) === 0 ? "UNIQUE " : ""}INDEX ${quote(i.name)}`;
        const using = i.index_type && i.index_type !== "BTREE" ? ` USING ${i.index_type}` : "";
        return { name: i.name, definition: `${what}${using} (${i.cols})` };
      }),
    };
  }

  async findColumns(
    conn: DbeaverConnection,
    limits: QueryLimits,
    pattern: string,
    schema: string | undefined,
    limit: number,
  ): Promise<Row[]> {
    const s = schema ?? null;
    const like = toLikePattern(pattern);
    return toObjects(await this.read(conn, FIND_COLUMNS, [s, s, like, like, limit], limits));
  }
}
