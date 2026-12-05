/**
 * Catalog for SQLite, from sqlite_schema and the pragma_* table functions.
 * A database file has one schema, "main" (ATTACH is blocked, so there are no others).
 */

import type { DbeaverConnection } from "../dbeaver/workspace.js";
import { toObjects } from "../format.js";
import { toLikePattern } from "./postgres-catalog.js";
import type { Catalog, ListTablesOptions, QueryLimits, RelationRef, ResultSet, Row, TableDescription } from "./types.js";

const KIND = `CASE WHEN m.type = 'view' THEN 'view' WHEN m.sql LIKE 'CREATE VIRTUAL%' THEN 'virtual table' ELSE 'table' END`;
const USER_OBJECTS = `m.type IN ('table', 'view') AND m.name NOT LIKE 'sqlite\\_%' ESCAPE '\\'`;

export const LIST_TABLES = `
SELECT 'main' AS schema, m.name AS name, ${KIND} AS kind
FROM main.sqlite_schema m
WHERE ${USER_OBJECTS}
  AND (? OR m.type = 'table')
  AND (? IS NULL OR m.name LIKE ? ESCAPE '\\')
ORDER BY m.name
LIMIT ?`;

export const FIND_RELATION = `
SELECT 'main' AS schema, m.name AS name
FROM main.sqlite_schema m
WHERE m.type IN ('table', 'view') AND lower(m.name) = lower(?)
ORDER BY m.name = ? DESC
LIMIT 20`;

export const RELATION_INFO = `
SELECT ${KIND} AS kind, m.sql AS sql
FROM main.sqlite_schema m
WHERE m.type IN ('table', 'view') AND m.name = ?`;

export const COLUMNS = `
SELECT p.name, p.type, p."notnull" AS not_null, p.dflt_value AS dflt, p.pk, p.hidden
FROM pragma_table_xinfo(?, 'main') p
ORDER BY p.cid`;

export const FOREIGN_KEYS = `
SELECT f.id, f."table" AS ref_table, f."from" AS col, f."to" AS ref_col, f.on_update, f.on_delete
FROM pragma_foreign_key_list(?, 'main') f
ORDER BY f.id, f.seq`;

export const REFERENCED_BY = `
SELECT m.name AS from_table, f.id, f."from" AS col, f."to" AS ref_col
FROM main.sqlite_schema m, pragma_foreign_key_list(m.name, 'main') f
WHERE m.type = 'table' AND lower(f."table") = lower(?)
ORDER BY m.name, f.id, f.seq`;

export const INDEXES = `
SELECT il.name, il."unique" AS is_unique, il.origin, s.sql,
       (SELECT group_concat(coalesce(ii.name, '(expression)'), ', ') FROM pragma_index_info(il.name, 'main') ii) AS cols
FROM pragma_index_list(?, 'main') il
LEFT JOIN main.sqlite_schema s ON s.type = 'index' AND s.name = il.name
ORDER BY il.origin = 'pk' DESC, il.name`;

export const FIND_COLUMNS = `
SELECT 'main' AS schema, m.name AS "table", ${KIND} AS kind, p.name AS "column", p.type AS type
FROM main.sqlite_schema m, pragma_table_xinfo(m.name, 'main') p
WHERE ${USER_OBJECTS}
  AND p.hidden <> 1
  AND p.name LIKE ? ESCAPE '\\'
ORDER BY m.name, p.cid
LIMIT ?`;

type Reader = (conn: DbeaverConnection, sql: string, params: unknown[], limits: QueryLimits) => Promise<ResultSet>;

function isMain(schema: string | undefined): boolean {
  return schema === undefined || schema.toLowerCase() === "main";
}

/** Groups multi-column foreign keys (one row per column) by their id. */
function groupKeys(rows: Row[], keyOf: (r: Row) => string): Row[][] {
  const groups = new Map<string, Row[]>();
  for (const r of rows) {
    const k = keyOf(r);
    groups.set(k, [...(groups.get(k) ?? []), r]);
  }
  return [...groups.values()];
}

export class SqliteCatalog implements Catalog {
  constructor(private read: Reader) {}

  async listSchemas(conn: DbeaverConnection, limits: QueryLimits): Promise<Row[]> {
    const rs = await this.read(conn, `SELECT count(*) FROM main.sqlite_schema m WHERE ${USER_OBJECTS}`, [], limits);
    return [{ schema: "main", relations: String(rs.rows[0]?.[0] ?? 0), file: conn.database }];
  }

  async listTables(conn: DbeaverConnection, limits: QueryLimits, opts: ListTablesOptions): Promise<Row[]> {
    if (!isMain(opts.schema)) return [];
    const like = toLikePattern(opts.filter);
    return toObjects(await this.read(conn, LIST_TABLES, [opts.includeViews, like, like, opts.limit], limits));
  }

  async findRelations(conn: DbeaverConnection, limits: QueryLimits, name: string, schema?: string): Promise<RelationRef[]> {
    if (!isMain(schema)) return [];
    const rows = toObjects(await this.read(conn, FIND_RELATION, [name, name], limits));
    return rows.map((r) => ({ schema: "main", name: String(r.name), key: String(r.name) }));
  }

  async describe(conn: DbeaverConnection, limits: QueryLimits, ref: RelationRef): Promise<TableDescription> {
    const t = ref.key;
    const [info, columns, fks, referencedBy, indexes] = await Promise.all([
      this.read(conn, RELATION_INFO, [t], limits),
      this.read(conn, COLUMNS, [t], limits),
      this.read(conn, FOREIGN_KEYS, [t], limits),
      this.read(conn, REFERENCED_BY, [t], limits),
      this.read(conn, INDEXES, [t], limits),
    ]);
    const meta = toObjects(info, 20_000)[0] ?? {};
    const infoRow: Row = { kind: meta.kind };
    // SQLite keeps no catalog of CHECK constraints or view queries; the CREATE statement has them.
    if (meta.kind === "view") infoRow.view_definition = meta.sql;
    else if (meta.sql) infoRow.definition = meta.sql;

    const cols = toObjects(columns).filter((c) => Number(c.hidden) !== 1);
    const pk = cols.filter((c) => Number(c.pk) > 0).sort((a, b) => Number(a.pk) - Number(b.pk));
    const constraints: Row[] = [];
    if (pk.length) constraints.push({ type: "primary key", definition: `PRIMARY KEY (${pk.map((c) => c.name).join(", ")})` });
    const idx = toObjects(indexes);
    for (const i of idx.filter((i) => i.origin === "u")) {
      constraints.push({ name: i.name, type: "unique", definition: `UNIQUE (${i.cols})` });
    }
    for (const group of groupKeys(toObjects(fks), (r) => String(r.id))) {
      const f = group[0];
      let definition = `FOREIGN KEY (${group.map((r) => r.col).join(", ")}) REFERENCES ${f.ref_table}`;
      // "to" is empty when the key points at the parent's primary key implicitly.
      if (group.every((r) => r.ref_col)) definition += `(${group.map((r) => r.ref_col).join(", ")})`;
      if (f.on_update && f.on_update !== "NO ACTION") definition += ` ON UPDATE ${f.on_update}`;
      if (f.on_delete && f.on_delete !== "NO ACTION") definition += ` ON DELETE ${f.on_delete}`;
      constraints.push({ type: "foreign key", definition });
    }

    return {
      info: infoRow,
      columns: cols.map((c) => {
        const col: Row = { name: c.name, type: String(c.type || "any").toLowerCase(), nullable: Number(c.not_null) === 0 && Number(c.pk) === 0 };
        if (c.dflt !== undefined) col.default = c.dflt;
        if (Number(c.hidden) === 2) col.generated = "virtual";
        if (Number(c.hidden) === 3) col.generated = "stored";
        return col;
      }),
      constraints,
      referencedBy: groupKeys(toObjects(referencedBy), (r) => `${r.from_table}/${r.id}`).map((group) => ({
        from_table: `main.${group[0].from_table}`,
        definition: `FOREIGN KEY (${group.map((r) => r.col).join(", ")}) REFERENCES ${ref.name}${
          group.every((r) => r.ref_col) ? `(${group.map((r) => r.ref_col).join(", ")})` : ""
        }`,
      })),
      indexes: idx.map((i) => ({
        name: i.name,
        definition: i.sql ?? `${i.origin === "pk" ? "PRIMARY KEY" : Number(i.is_unique) ? "UNIQUE" : "INDEX"} (${i.cols})`,
      })),
    };
  }

  async findColumns(
    conn: DbeaverConnection,
    limits: QueryLimits,
    pattern: string,
    schema: string | undefined,
    limit: number,
  ): Promise<Row[]> {
    if (!isMain(schema)) return [];
    return toObjects(await this.read(conn, FIND_COLUMNS, [toLikePattern(pattern), limit], limits));
  }
}
