/**
 * Catalog for ClickHouse, from the system tables. A schema is a database. ClickHouse
 * has no foreign or unique keys: constraints holds the primary key (and CHECK
 * constraints), indexes the data skipping indexes, and the table info the sorting,
 * partition and sampling keys.
 */

import type { DbeaverConnection } from "../dbeaver/workspace.js";
import { toObjects } from "../format.js";
import { toLikePattern } from "./postgres-catalog.js";
import type { Catalog, ListTablesOptions, QueryLimits, RelationRef, ResultSet, Row, TableDescription } from "./types.js";

const SYSTEM_DATABASES = `('system', 'INFORMATION_SCHEMA', 'information_schema')`;

const KIND = `multiIf(t.engine = 'View', 'view', t.engine = 'MaterializedView', 'materialized view',
  t.engine = 'LiveView', 'live view', t.engine = 'WindowView', 'window view', t.engine = 'Dictionary', 'dictionary', 'table')`;

const VIEW_ENGINES = `('View', 'MaterializedView', 'LiveView', 'WindowView')`;

// Parameters are positional: {p1:Type}, {p2:Type}... like the queries the model sends.

export const LIST_SCHEMAS = `
SELECT d.name AS schema,
       d.engine AS engine,
       ifNull(r.relations, 0) AS relations,
       nullIf(d.comment, '') AS comment
FROM system.databases d
LEFT JOIN (SELECT database, count() AS relations FROM system.tables WHERE NOT is_temporary GROUP BY database) r
  ON r.database = d.name
WHERE {p1:Bool} OR d.name NOT IN ${SYSTEM_DATABASES}
ORDER BY d.name`;

export const LIST_TABLES = `
SELECT t.database AS schema,
       t.name AS name,
       ${KIND} AS kind,
       t.total_rows AS estimated_rows,
       nullIf(t.comment, '') AS comment
FROM system.tables t
WHERE NOT t.is_temporary
  AND ({p1:Bool} OR t.engine NOT IN ${VIEW_ENGINES})
  AND (t.database = {p2:Nullable(String)} OR ({p2:Nullable(String)} IS NULL AND t.database NOT IN ${SYSTEM_DATABASES}))
  AND ({p3:Nullable(String)} IS NULL OR t.name ILIKE {p3:Nullable(String)} OR t.comment ILIKE {p3:Nullable(String)})
ORDER BY t.database, t.name
LIMIT {p4:UInt32}`;

export const FIND_RELATION = `
SELECT t.database AS schema, t.name AS name
FROM system.tables t
WHERE NOT t.is_temporary
  AND ({p1:Nullable(String)} IS NULL OR lower(t.database) = lower({p1:Nullable(String)}))
  AND lower(t.name) = lower({p2:String})
ORDER BY t.name = {p2:String} DESC, t.database = currentDatabase() DESC, t.database
LIMIT 20`;

export const RELATION_INFO = `
SELECT ${KIND} AS kind,
       nullIf(t.comment, '') AS comment,
       t.total_rows AS estimated_rows,
       formatReadableSize(t.total_bytes) AS total_size,
       t.engine AS engine,
       nullIf(t.sorting_key, '') AS sorting_key,
       nullIf(t.partition_key, '') AS partition_key,
       nullIf(t.sampling_key, '') AS sampling_key,
       if(t.engine IN ${VIEW_ENGINES}, nullIf(t.as_select, ''), NULL) AS view_definition,
       nullIf(t.primary_key, '') AS primary_key_expr,
       t.create_table_query AS create_table_query
FROM system.tables t
WHERE t.database = {p1:String} AND t.name = {p2:String}`;

export const COLUMNS = `
SELECT c.name AS name,
       c.type AS type,
       startsWith(c.type, 'Nullable(') OR startsWith(c.type, 'LowCardinality(Nullable(') AS nullable,
       nullIf(c.default_expression, '') AS default,
       nullIf(lower(c.default_kind), 'default') AS default_kind,
       nullIf(c.compression_codec, '') AS codec,
       nullIf(c.comment, '') AS comment
FROM system.columns c
WHERE c.database = {p1:String} AND c.table = {p2:String}
ORDER BY c.position`;

export const FIND_COLUMNS = `
SELECT c.database AS schema,
       c.table AS table,
       ${KIND} AS kind,
       c.name AS column,
       c.type AS type,
       nullIf(c.comment, '') AS comment
FROM system.columns c
JOIN system.tables t ON t.database = c.database AND t.name = c.table
WHERE (c.database = {p2:Nullable(String)} OR ({p2:Nullable(String)} IS NULL AND c.database NOT IN ${SYSTEM_DATABASES}))
  AND (c.name ILIKE {p1:String} OR c.comment ILIKE {p1:String})
ORDER BY c.database, c.table, c.position
LIMIT {p3:UInt32}`;

/** Where a clause of the column list that starts at `from` ends: the next top-level comma or the closing parenthesis. */
function clauseEnd(sql: string, from: number): number {
  let depth = 0;
  let quote = "";
  let i = from;
  for (; i < sql.length; i++) {
    const c = sql[i];
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = "";
    } else if (c === "'" || c === "`" || c === '"') quote = c;
    else if (c === "(") depth++;
    else if (c === ")") {
      if (depth === 0) break;
      depth--;
    } else if (c === "," && depth === 0) break;
  }
  return i;
}

/**
 * CONSTRAINT ... CHECK / ASSUME and INDEX ... TYPE clauses, read from the table's CREATE
 * statement (system.data_skipping_indices needs a grant of its own; this does not).
 */
export function tableClauses(createTableQuery: string): { checks: Row[]; indexes: Row[] } {
  const checks: Row[] = [];
  const indexes: Row[] = [];
  const re = /[(,]\s*(CONSTRAINT|INDEX)\s+(`(?:[^`\\]|\\.)+`|\w+)\s+(?:(CHECK|ASSUME)\s+)?/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(createTableQuery))) {
    const end = clauseEnd(createTableQuery, re.lastIndex);
    const body = createTableQuery.slice(re.lastIndex, end).trim();
    const name = m[2].replace(/^`|`$/g, "");
    if (m[1].toUpperCase() === "INDEX") indexes.push({ name, definition: `INDEX ${m[2]} ${body}` });
    else if (m[3]) checks.push({ name, type: m[3].toLowerCase(), definition: `${m[3].toUpperCase()} ${body}` });
    re.lastIndex = end;
  }
  return { checks, indexes };
}

type Reader = (conn: DbeaverConnection, sql: string, params: unknown[], limits: QueryLimits) => Promise<ResultSet>;

export class ClickhouseCatalog implements Catalog {
  constructor(private read: Reader) {}

  async listSchemas(conn: DbeaverConnection, limits: QueryLimits, includeSystem: boolean): Promise<Row[]> {
    return toObjects(await this.read(conn, LIST_SCHEMAS, [includeSystem], limits));
  }

  async listTables(conn: DbeaverConnection, limits: QueryLimits, opts: ListTablesOptions): Promise<Row[]> {
    const params = [opts.includeViews, opts.schema ?? null, toLikePattern(opts.filter), opts.limit];
    return toObjects(await this.read(conn, LIST_TABLES, params, limits));
  }

  async findRelations(conn: DbeaverConnection, limits: QueryLimits, name: string, schema?: string): Promise<RelationRef[]> {
    const rows = toObjects(await this.read(conn, FIND_RELATION, [schema ?? null, name], limits));
    return rows.map((r) => ({ schema: String(r.schema), name: String(r.name), key: JSON.stringify([r.schema, r.name]) }));
  }

  async describe(conn: DbeaverConnection, limits: QueryLimits, ref: RelationRef): Promise<TableDescription> {
    const id = [ref.schema, ref.name];
    const [info, columns] = await Promise.all([this.read(conn, RELATION_INFO, id, limits), this.read(conn, COLUMNS, id, limits)]);
    const { primary_key_expr, create_table_query, ...meta } = toObjects(info, 100_000)[0] ?? {};
    const { checks, indexes } = tableClauses(String(create_table_query ?? ""));
    const constraints: Row[] = [];
    if (primary_key_expr) {
      constraints.push({ name: "PRIMARY KEY", type: "primary key", definition: `PRIMARY KEY (${primary_key_expr})` });
    }
    constraints.push(...checks);
    return {
      info: meta,
      columns: toObjects(columns).map((c) => ({ ...c, nullable: c.nullable === true || Number(c.nullable) === 1 })),
      constraints,
      referencedBy: [],
      indexes,
    };
  }

  async findColumns(
    conn: DbeaverConnection,
    limits: QueryLimits,
    pattern: string,
    schema: string | undefined,
    limit: number,
  ): Promise<Row[]> {
    return toObjects(await this.read(conn, FIND_COLUMNS, [toLikePattern(pattern), schema ?? null, limit], limits));
  }
}
