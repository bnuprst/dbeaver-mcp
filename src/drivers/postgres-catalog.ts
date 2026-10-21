/**
 * Catalog queries used by the exploration tools. They only read pg_catalog,
 * are fully parameterized, and run through the same read-only path as user SQL.
 */

import type { DbeaverConnection } from "../dbeaver/workspace.js";
import { toObjects } from "../format.js";
import type { PgFlavor } from "./postgres.js";
import type { Catalog, ListTablesOptions, QueryLimits, RelationRef, ResultSet, Row, TableDescription } from "./types.js";

// TimescaleDB keeps its own catalog in _timescaledb_* and timescaledb_* schemas.
const USER_SCHEMAS = `n.nspname NOT IN ('pg_catalog', 'information_schema')
  AND n.nspname NOT LIKE 'pg\\_toast%' AND n.nspname NOT LIKE 'pg\\_temp\\_%'
  AND n.nspname NOT LIKE '\\_timescaledb\\_%' AND n.nspname NOT LIKE 'timescaledb\\_%'`;

const RELKIND_NAME = `CASE c.relkind WHEN 'r' THEN 'table' WHEN 'p' THEN 'partitioned table'
  WHEN 'v' THEN 'view' WHEN 'm' THEN 'materialized view' WHEN 'f' THEN 'foreign table' END`;

export const LIST_SCHEMAS = `
SELECT n.nspname AS schema,
       pg_get_userbyid(n.nspowner) AS owner,
       (SELECT count(*) FROM pg_class c
         WHERE c.relnamespace = n.oid AND c.relkind IN ('r','p','v','m','f') AND NOT c.relispartition) AS relations,
       obj_description(n.oid, 'pg_namespace') AS comment
FROM pg_namespace n
WHERE ($1::bool OR (${USER_SCHEMAS}))
ORDER BY n.nspname`;

export const LIST_TABLES = `
SELECT n.nspname AS schema,
       c.relname AS name,
       ${RELKIND_NAME} AS kind,
       CASE WHEN c.reltuples < 0 THEN NULL ELSE c.reltuples::bigint END AS estimated_rows,
       obj_description(c.oid, 'pg_class') AS comment
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE c.relkind = ANY($1::"char"[])
  AND NOT c.relispartition
  AND ${USER_SCHEMAS}
  AND ($2::text IS NULL OR n.nspname = $2)
  AND ($3::text IS NULL OR c.relname ILIKE $3 OR obj_description(c.oid, 'pg_class') ILIKE $3)
ORDER BY n.nspname, c.relname
LIMIT $4`;

/** Finds a relation by name, exact match first, then case-insensitive. */
export const FIND_RELATION = `
SELECT c.oid::int8 AS oid, n.nspname AS schema, c.relname AS name, c.relkind::text AS relkind
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE c.relkind IN ('r','p','v','m','f')
  AND ($2::text IS NULL OR n.nspname = $2 OR lower(n.nspname) = lower($2))
  AND (c.relname = $1 OR lower(c.relname) = lower($1))
ORDER BY (c.relname = $1) DESC, (n.nspname = current_schema()) DESC, n.nspname
LIMIT 20`;

export const RELATION_INFO = `
SELECT ${RELKIND_NAME} AS kind,
       obj_description(c.oid, 'pg_class') AS comment,
       CASE WHEN c.reltuples < 0 THEN NULL ELSE c.reltuples::bigint END AS estimated_rows,
       pg_size_pretty(pg_total_relation_size(c.oid)) AS total_size,
       CASE WHEN c.relkind IN ('v','m') THEN pg_get_viewdef(c.oid, true) END AS view_definition,
       CASE WHEN c.relkind = 'p' THEN pg_get_partkeydef(c.oid) END AS partition_key,
       (SELECT count(*) FROM pg_inherits i WHERE i.inhparent = c.oid) AS partitions
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE c.oid = $1::int8::oid`;

export const COLUMNS = `
SELECT a.attname AS name,
       format_type(a.atttypid, a.atttypmod) AS type,
       NOT a.attnotnull AS nullable,
       pg_get_expr(d.adbin, d.adrelid) AS "default",
       NULLIF(a.attidentity, '') AS identity,
       NULLIF(a.attgenerated, '') AS generated,
       col_description(a.attrelid, a.attnum) AS comment
FROM pg_attribute a
LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
WHERE a.attrelid = $1::int8::oid AND a.attnum > 0 AND NOT a.attisdropped
ORDER BY a.attnum`;

export const CONSTRAINTS = `
SELECT con.conname AS name,
       CASE con.contype WHEN 'p' THEN 'primary key' WHEN 'u' THEN 'unique' WHEN 'f' THEN 'foreign key'
         WHEN 'c' THEN 'check' WHEN 'x' THEN 'exclusion' ELSE con.contype::text END AS type,
       pg_get_constraintdef(con.oid, true) AS definition
FROM pg_constraint con
WHERE con.conrelid = $1::int8::oid
ORDER BY CASE con.contype WHEN 'p' THEN 0 WHEN 'u' THEN 1 WHEN 'f' THEN 2 ELSE 3 END, con.conname`;

export const REFERENCED_BY = `
SELECT con.conrelid::regclass::text AS from_table,
       con.conname AS name,
       pg_get_constraintdef(con.oid, true) AS definition
FROM pg_constraint con
WHERE con.confrelid = $1::int8::oid AND con.contype = 'f'
ORDER BY 1, 2`;

export const INDEXES = `
SELECT i.relname AS name,
       pg_get_indexdef(x.indexrelid) AS definition
FROM pg_index x
JOIN pg_class i ON i.oid = x.indexrelid
WHERE x.indrelid = $1::int8::oid
ORDER BY x.indisprimary DESC, i.relname`;

export const FIND_COLUMNS = `
SELECT n.nspname AS schema,
       c.relname AS "table",
       ${RELKIND_NAME} AS kind,
       a.attname AS "column",
       format_type(a.atttypid, a.atttypmod) AS type,
       col_description(a.attrelid, a.attnum) AS comment
FROM pg_attribute a
JOIN pg_class c ON c.oid = a.attrelid
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE a.attnum > 0 AND NOT a.attisdropped
  AND c.relkind IN ('r','p','v','m','f')
  AND NOT c.relispartition
  AND ${USER_SCHEMAS}
  AND ($2::text IS NULL OR n.nspname = $2)
  AND (a.attname ILIKE $1 OR col_description(a.attrelid, a.attnum) ILIKE $1)
ORDER BY n.nspname, c.relname, a.attnum
LIMIT $3`;

/**
 * Turns user input into an ILIKE pattern: "policy" -> "%policy%",
 * "policy*" -> "policy%", "%pol_cy%" is used as is.
 */
export function toLikePattern(input: string | undefined): string | null {
  const s = (input ?? "").trim();
  if (!s) return null;
  if (s.includes("%")) return s;
  const escaped = s.replace(/\\/g, "\\\\").replace(/_/g, "\\_");
  if (s.includes("*")) return escaped.replace(/\*/g, "%");
  return `%${escaped}%`;
}

type Reader = (conn: DbeaverConnection, sql: string, params: unknown[], limits: QueryLimits) => Promise<ResultSet>;

/** Rewrites of the PostgreSQL catalog SQL for compatible servers whose pg_catalog differs. */
const VARIANTS: Partial<Record<PgFlavor, (sql: string) => string>> = {
  // pg_catalog is emulated: relispartition is NULL, there are no relation sizes, and two more system schemas.
  cockroachdb: (sql) =>
    sql
      .replace(/NOT c\.relispartition/g, "c.relispartition IS NOT TRUE")
      .replace("pg_size_pretty(pg_total_relation_size(c.oid))", "NULL")
      .replace("NOT IN ('pg_catalog', 'information_schema')", "NOT IN ('pg_catalog', 'information_schema', 'crdb_internal', 'pg_extension')"),
  // PostgreSQL 8.0's catalog: no partitions, identity or generated columns, array parameters or relation sizes.
  redshift: (sql) =>
    sql
      .replace(/NOT c\.relispartition/g, "true")
      .replace(`c.relkind = ANY($1::"char"[])`, "strpos($1::text, c.relkind::text) > 0")
      .replace("NULLIF(a.attidentity, '')", "NULL")
      .replace("NULLIF(a.attgenerated, '')", "NULL")
      .replace("pg_size_pretty(pg_total_relation_size(c.oid))", "NULL")
      .replace("pg_get_partkeydef(c.oid)", "NULL")
      .replace("(SELECT count(*) FROM pg_inherits i WHERE i.inhparent = c.oid)", "0::int8"),
};

/** The catalog SQL for a PostgreSQL-compatible server. */
export function catalogSql(flavor: PgFlavor) {
  const all = { LIST_SCHEMAS, LIST_TABLES, FIND_RELATION, RELATION_INFO, COLUMNS, CONSTRAINTS, REFERENCED_BY, INDEXES, FIND_COLUMNS };
  const rewrite = VARIANTS[flavor];
  if (!rewrite) return all;
  return Object.fromEntries(Object.entries(all).map(([k, v]) => [k, rewrite(v)])) as typeof all;
}

export class PostgresCatalog implements Catalog {
  constructor(
    private read: Reader,
    private flavor: (conn: DbeaverConnection) => Promise<PgFlavor> = async () => "postgresql",
  ) {}

  private async sql(conn: DbeaverConnection) {
    return catalogSql(await this.flavor(conn));
  }

  async listSchemas(conn: DbeaverConnection, limits: QueryLimits, includeSystem: boolean): Promise<Row[]> {
    return toObjects(await this.read(conn, (await this.sql(conn)).LIST_SCHEMAS, [includeSystem], limits));
  }

  async listTables(conn: DbeaverConnection, limits: QueryLimits, opts: ListTablesOptions): Promise<Row[]> {
    const kinds = opts.includeViews ? ["r", "p", "f", "v", "m"] : ["r", "p", "f"];
    const flavor = await this.flavor(conn);
    const params = [flavor === "redshift" ? kinds.join("") : kinds, opts.schema ?? null, toLikePattern(opts.filter), opts.limit];
    return toObjects(await this.read(conn, (await this.sql(conn)).LIST_TABLES, params, limits));
  }

  async findRelations(conn: DbeaverConnection, limits: QueryLimits, name: string, schema?: string): Promise<RelationRef[]> {
    const rows = toObjects(await this.read(conn, (await this.sql(conn)).FIND_RELATION, [name, schema ?? null], limits));
    return rows.map((r) => ({ schema: String(r.schema), name: String(r.name), key: String(r.oid) }));
  }

  async describe(conn: DbeaverConnection, limits: QueryLimits, ref: RelationRef): Promise<TableDescription> {
    const oid = ref.key;
    const { RELATION_INFO, COLUMNS, CONSTRAINTS, REFERENCED_BY, INDEXES } = await this.sql(conn);
    const [info, columns, constraints, referencedBy, indexes] = await Promise.all([
      this.read(conn, RELATION_INFO, [oid], limits),
      this.read(conn, COLUMNS, [oid], limits),
      this.read(conn, CONSTRAINTS, [oid], limits),
      this.read(conn, REFERENCED_BY, [oid], limits),
      this.read(conn, INDEXES, [oid], limits),
    ]);
    const meta = toObjects(info, 20_000)[0] ?? {};
    if (meta.partitions === "0") delete meta.partitions;
    return {
      info: meta,
      columns: toObjects(columns),
      constraints: toObjects(constraints),
      referencedBy: toObjects(referencedBy),
      indexes: toObjects(indexes),
    };
  }

  async findColumns(
    conn: DbeaverConnection,
    limits: QueryLimits,
    pattern: string,
    schema: string | undefined,
    limit: number,
  ): Promise<Row[]> {
    return toObjects(await this.read(conn, (await this.sql(conn)).FIND_COLUMNS, [toLikePattern(pattern), schema ?? null, limit], limits));
  }
}
