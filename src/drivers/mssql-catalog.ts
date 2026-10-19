/**
 * Catalog for SQL Server, from the sys catalog views of the connection's database.
 * Comments are MS_Description extended properties, as SSMS and DBeaver write them.
 * Results use the same field names as the PostgreSQL catalog where the concept is the same.
 */

import type { DbeaverConnection } from "../dbeaver/workspace.js";
import { toObjects } from "../format.js";
import { prettySize } from "./mysql-catalog.js";
import { toLikePattern } from "./postgres-catalog.js";
import type { Catalog, ListTablesOptions, QueryLimits, RelationRef, ResultSet, Row, TableDescription } from "./types.js";

/** dbo and user-created schemas; not sys, INFORMATION_SCHEMA, guest or the db_* role schemas. */
const USER_SCHEMA = `(s.schema_id = 1 OR s.schema_id BETWEEN 5 AND 16383)`;

const KIND = `CASE o.type WHEN 'U' THEN 'table' WHEN 'V' THEN 'view' END`;

const COMMENT = (major: string, minor: string) => `(SELECT CAST(ep.value AS nvarchar(4000)) FROM sys.extended_properties ep
  WHERE ep.class = 1 AND ep.major_id = ${major} AND ep.minor_id = ${minor} AND ep.name = 'MS_Description')`;

const ROWS = `(SELECT SUM(p.rows) FROM sys.partitions p WHERE p.object_id = o.object_id AND p.index_id IN (0, 1))`;

/** varchar(50), nvarchar(max), decimal(10,2), datetime2(7)... */
const COLUMN_TYPE = `TYPE_NAME(c.user_type_id) + CASE
  WHEN TYPE_NAME(c.user_type_id) IN ('varchar', 'char', 'varbinary', 'binary')
    THEN '(' + CASE WHEN c.max_length = -1 THEN 'max' ELSE CAST(c.max_length AS varchar(10)) END + ')'
  WHEN TYPE_NAME(c.user_type_id) IN ('nvarchar', 'nchar')
    THEN '(' + CASE WHEN c.max_length = -1 THEN 'max' ELSE CAST(c.max_length / 2 AS varchar(10)) END + ')'
  WHEN TYPE_NAME(c.user_type_id) IN ('decimal', 'numeric')
    THEN '(' + CAST(c.precision AS varchar(10)) + ',' + CAST(c.scale AS varchar(10)) + ')'
  WHEN TYPE_NAME(c.user_type_id) IN ('datetime2', 'time', 'datetimeoffset') AND c.scale <> 7
    THEN '(' + CAST(c.scale AS varchar(10)) + ')'
  ELSE '' END`;

/** Comma-separated list from a subquery that returns one ', name' per row (FOR XML PATH works on SQL Server 2005+). */
const list = (select: string) => `STUFF((${select} FOR XML PATH(''), TYPE).value('.', 'nvarchar(max)'), 1, 2, '')`;

export const LIST_SCHEMAS = `
SELECT s.name AS [schema],
       (SELECT COUNT(*) FROM sys.objects o WHERE o.schema_id = s.schema_id AND o.type IN ('U', 'V')) AS relations
FROM sys.schemas s
WHERE @p1 = 1 OR ${USER_SCHEMA}
ORDER BY s.name`;

export const LIST_TABLES = `
SELECT TOP (@p4) s.name AS [schema],
       o.name AS name,
       ${KIND} AS kind,
       ${ROWS} AS estimated_rows,
       ${COMMENT("o.object_id", "0")} AS comment
FROM sys.objects o
JOIN sys.schemas s ON s.schema_id = o.schema_id
WHERE o.type IN ('U', 'V') AND (@p1 = 1 OR o.type = 'U') AND o.is_ms_shipped = 0
  AND (s.name = @p2 OR (@p2 IS NULL AND ${USER_SCHEMA}))
  AND (@p3 IS NULL OR LOWER(o.name) LIKE LOWER(@p3) ESCAPE '\\' OR LOWER(${COMMENT("o.object_id", "0")}) LIKE LOWER(@p3) ESCAPE '\\')
ORDER BY s.name, o.name`;

export const FIND_RELATION = `
SELECT TOP 20 s.name AS [schema], o.name AS name, o.object_id AS id
FROM sys.objects o
JOIN sys.schemas s ON s.schema_id = o.schema_id
WHERE o.type IN ('U', 'V')
  AND (@p1 IS NULL OR LOWER(s.name) = LOWER(@p1))
  AND LOWER(o.name) = LOWER(@p2)
ORDER BY CASE WHEN o.name = @p2 COLLATE Latin1_General_BIN2 THEN 0 ELSE 1 END,
         CASE WHEN s.name = SCHEMA_NAME() THEN 0 ELSE 1 END, s.name`;

export const RELATION_INFO = `
SELECT ${KIND} AS kind,
       ${COMMENT("o.object_id", "0")} AS comment,
       ${ROWS} AS estimated_rows,
       (SELECT SUM(a.total_pages) * 8192 FROM sys.partitions p
        JOIN sys.allocation_units a ON a.container_id = p.partition_id
        WHERE p.object_id = o.object_id) AS total_bytes,
       CASE WHEN o.type = 'V' THEN OBJECT_DEFINITION(o.object_id) END AS view_definition
FROM sys.objects o
WHERE o.object_id = @p1`;

export const COLUMNS = `
SELECT c.name AS name,
       ${COLUMN_TYPE} AS type,
       c.is_nullable AS nullable,
       dc.definition AS [default],
       CASE WHEN c.is_identity = 1 THEN 'identity(' + CAST(ic.seed_value AS varchar(40)) + ',' + CAST(ic.increment_value AS varchar(40)) + ')' END AS extra,
       cc.definition AS [generated],
       ${COMMENT("c.object_id", "c.column_id")} AS comment
FROM sys.columns c
LEFT JOIN sys.default_constraints dc ON dc.object_id = c.default_object_id
LEFT JOIN sys.computed_columns cc ON cc.object_id = c.object_id AND cc.column_id = c.column_id
LEFT JOIN sys.identity_columns ic ON ic.object_id = c.object_id AND ic.column_id = c.column_id
WHERE c.object_id = @p1
ORDER BY c.column_id`;

export const KEY_CONSTRAINTS = `
SELECT kc.name AS name,
       kc.type AS type,
       ${list(`SELECT ', ' + COL_NAME(ic.object_id, ic.column_id) FROM sys.index_columns ic
         WHERE ic.object_id = kc.parent_object_id AND ic.index_id = kc.unique_index_id AND ic.is_included_column = 0
         ORDER BY ic.key_ordinal`)} AS cols
FROM sys.key_constraints kc
WHERE kc.parent_object_id = @p1`;

export const FOREIGN_KEYS = `
SELECT fk.name AS name,
       ${list(`SELECT ', ' + COL_NAME(fkc.parent_object_id, fkc.parent_column_id) FROM sys.foreign_key_columns fkc
         WHERE fkc.constraint_object_id = fk.object_id ORDER BY fkc.constraint_column_id`)} AS cols,
       OBJECT_SCHEMA_NAME(fk.referenced_object_id) AS ref_schema,
       OBJECT_NAME(fk.referenced_object_id) AS ref_table,
       ${list(`SELECT ', ' + COL_NAME(fkc.referenced_object_id, fkc.referenced_column_id) FROM sys.foreign_key_columns fkc
         WHERE fkc.constraint_object_id = fk.object_id ORDER BY fkc.constraint_column_id`)} AS ref_cols,
       fk.update_referential_action_desc AS on_update,
       fk.delete_referential_action_desc AS on_delete
FROM sys.foreign_keys fk
WHERE fk.parent_object_id = @p1
ORDER BY fk.name`;

export const CHECKS = `
SELECT cc.name AS name, cc.definition AS clause
FROM sys.check_constraints cc
WHERE cc.parent_object_id = @p1
ORDER BY cc.name`;

export const REFERENCED_BY = `
SELECT OBJECT_SCHEMA_NAME(fk.parent_object_id) + '.' + OBJECT_NAME(fk.parent_object_id) AS from_table,
       fk.name AS name,
       ${list(`SELECT ', ' + COL_NAME(fkc.parent_object_id, fkc.parent_column_id) FROM sys.foreign_key_columns fkc
         WHERE fkc.constraint_object_id = fk.object_id ORDER BY fkc.constraint_column_id`)} AS cols,
       ${list(`SELECT ', ' + COL_NAME(fkc.referenced_object_id, fkc.referenced_column_id) FROM sys.foreign_key_columns fkc
         WHERE fkc.constraint_object_id = fk.object_id ORDER BY fkc.constraint_column_id`)} AS ref_cols
FROM sys.foreign_keys fk
WHERE fk.referenced_object_id = @p1
ORDER BY 1, 2`;

export const INDEXES = `
SELECT i.name AS name,
       i.is_primary_key AS is_primary,
       i.is_unique AS is_unique,
       i.type_desc AS index_type,
       ${list(`SELECT ', ' + QUOTENAME(COL_NAME(ic.object_id, ic.column_id)) + CASE WHEN ic.is_descending_key = 1 THEN ' DESC' ELSE '' END
         FROM sys.index_columns ic WHERE ic.object_id = i.object_id AND ic.index_id = i.index_id AND ic.is_included_column = 0
         ORDER BY ic.key_ordinal`)} AS cols,
       ${list(`SELECT ', ' + QUOTENAME(COL_NAME(ic.object_id, ic.column_id))
         FROM sys.index_columns ic WHERE ic.object_id = i.object_id AND ic.index_id = i.index_id AND ic.is_included_column = 1
         ORDER BY ic.index_column_id`)} AS included,
       i.filter_definition AS filter
FROM sys.indexes i
WHERE i.object_id = @p1 AND i.type > 0
ORDER BY i.is_primary_key DESC, i.name`;

export const FIND_COLUMNS = `
SELECT TOP (@p4) s.name AS [schema],
       o.name AS [table],
       ${KIND} AS kind,
       c.name AS [column],
       ${COLUMN_TYPE} AS type,
       ${COMMENT("c.object_id", "c.column_id")} AS comment
FROM sys.columns c
JOIN sys.objects o ON o.object_id = c.object_id
JOIN sys.schemas s ON s.schema_id = o.schema_id
WHERE o.type IN ('U', 'V') AND o.is_ms_shipped = 0
  AND (s.name = @p1 OR (@p1 IS NULL AND ${USER_SCHEMA}))
  AND (LOWER(c.name) LIKE LOWER(@p2) ESCAPE '\\' OR LOWER(${COMMENT("c.object_id", "c.column_id")}) LIKE LOWER(@p3) ESCAPE '\\')
ORDER BY s.name, o.name, c.column_id`;

/** LIKE pattern for SQL Server, where [ starts a character class. */
function likePattern(input: string | undefined): string | null {
  const like = toLikePattern(input);
  return like === null || (input ?? "").includes("%") ? like : like.replace(/\[/g, "\\[");
}

function action(desc: unknown): string | undefined {
  const a = String(desc ?? "").replace(/_/g, " ");
  return a && a !== "NO ACTION" ? a : undefined;
}

type Reader = (conn: DbeaverConnection, sql: string, params: unknown[], limits: QueryLimits) => Promise<ResultSet>;

export class MssqlCatalog implements Catalog {
  constructor(private read: Reader) {}

  async listSchemas(conn: DbeaverConnection, limits: QueryLimits, includeSystem: boolean): Promise<Row[]> {
    return toObjects(await this.read(conn, LIST_SCHEMAS, [includeSystem], limits));
  }

  async listTables(conn: DbeaverConnection, limits: QueryLimits, opts: ListTablesOptions): Promise<Row[]> {
    const params = [opts.includeViews, opts.schema ?? null, likePattern(opts.filter), opts.limit];
    return toObjects(await this.read(conn, LIST_TABLES, params, limits));
  }

  async findRelations(conn: DbeaverConnection, limits: QueryLimits, name: string, schema?: string): Promise<RelationRef[]> {
    const rows = toObjects(await this.read(conn, FIND_RELATION, [schema ?? null, name], limits));
    return rows.map((r) => ({ schema: String(r.schema), name: String(r.name), key: String(r.id) }));
  }

  async describe(conn: DbeaverConnection, limits: QueryLimits, ref: RelationRef): Promise<TableDescription> {
    const id = [Number(ref.key)];
    const [info, columns, keys, fks, checks, referencedBy, indexes] = await Promise.all(
      [RELATION_INFO, COLUMNS, KEY_CONSTRAINTS, FOREIGN_KEYS, CHECKS, REFERENCED_BY, INDEXES].map((sql) => this.read(conn, sql, id, limits)),
    );

    const meta = toObjects(info, 20_000)[0] ?? {};
    const infoRow: Row = {
      kind: meta.kind,
      comment: meta.comment,
      estimated_rows: meta.estimated_rows,
      total_size: meta.total_bytes !== undefined ? prettySize(Number(meta.total_bytes)) : undefined,
      view_definition: meta.view_definition,
    };
    for (const k of Object.keys(infoRow)) if (infoRow[k] === undefined) delete infoRow[k];

    const constraints: Row[] = toObjects(keys)
      .sort((a, b) => (a.type === "PK" ? 0 : 1) - (b.type === "PK" ? 0 : 1) || String(a.name).localeCompare(String(b.name)))
      .map((k) => {
        const type = k.type === "PK" ? "primary key" : "unique";
        return { name: k.name, type, definition: `${type.toUpperCase()} (${k.cols})` };
      });
    for (const f of toObjects(fks)) {
      let definition = `FOREIGN KEY (${f.cols}) REFERENCES ${f.ref_schema}.${f.ref_table}(${f.ref_cols})`;
      const onUpdate = action(f.on_update);
      const onDelete = action(f.on_delete);
      if (onUpdate) definition += ` ON UPDATE ${onUpdate}`;
      if (onDelete) definition += ` ON DELETE ${onDelete}`;
      constraints.push({ name: f.name, type: "foreign key", definition });
    }
    for (const c of toObjects(checks)) constraints.push({ name: c.name, type: "check", definition: `CHECK ${c.clause}` });

    return {
      info: infoRow,
      columns: toObjects(columns),
      constraints,
      referencedBy: toObjects(referencedBy).map((r) => ({
        from_table: r.from_table,
        name: r.name,
        definition: `FOREIGN KEY (${r.cols}) REFERENCES ${ref.schema}.${ref.name}(${r.ref_cols})`,
      })),
      indexes: toObjects(indexes).map((i) => {
        const kind = String(i.index_type);
        const what = i.is_primary ? "PRIMARY KEY" : `${i.is_unique ? "UNIQUE " : ""}INDEX [${i.name}]`;
        let definition = `${what} ${kind}${i.cols ? ` (${i.cols})` : ""}`;
        if (i.included) definition += ` INCLUDE (${i.included})`;
        if (i.filter) definition += ` WHERE ${i.filter}`;
        return { name: i.name, definition };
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
    const like = likePattern(pattern);
    return toObjects(await this.read(conn, FIND_COLUMNS, [schema ?? null, like, like, limit], limits));
  }
}
