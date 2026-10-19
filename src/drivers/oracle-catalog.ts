/**
 * Catalog for Oracle, from the ALL_* dictionary views (what the login can see).
 * An Oracle schema is a user. Names are as stored, so usually UPPERCASE.
 * Binds are positional: every :n below is its own value, in order of appearance.
 */

import type { DbeaverConnection } from "../dbeaver/workspace.js";
import { toObjects } from "../format.js";
import { prettySize } from "./mysql-catalog.js";
import { toLikePattern } from "./postgres-catalog.js";
import type { Catalog, ListTablesOptions, QueryLimits, RelationRef, ResultSet, Row, TableDescription } from "./types.js";

/** Users created by Oracle itself (SYS, SYSTEM, XDB, MDSYS...) are hidden unless asked for. */
const USER_SCHEMAS = `(SELECT username FROM all_users WHERE oracle_maintained = 'N')`;

const CURRENT_SCHEMA = `SYS_CONTEXT('USERENV', 'CURRENT_SCHEMA')`;

/** VARCHAR2(50 CHAR), NUMBER(10,2), TIMESTAMP(6)... */
const COLUMN_TYPE = `CASE
  WHEN c.data_type IN ('VARCHAR2', 'CHAR') THEN c.data_type || '(' || c.char_length || CASE WHEN c.char_used = 'C' THEN ' CHAR' END || ')'
  WHEN c.data_type IN ('NVARCHAR2', 'NCHAR') THEN c.data_type || '(' || c.char_length || ')'
  WHEN c.data_type = 'RAW' THEN 'RAW(' || c.data_length || ')'
  WHEN c.data_type = 'NUMBER' AND c.data_precision IS NOT NULL
    THEN 'NUMBER(' || c.data_precision || CASE WHEN c.data_scale > 0 THEN ',' || c.data_scale END || ')'
  WHEN c.data_type = 'NUMBER' AND c.data_scale = 0 THEN 'INTEGER'
  ELSE c.data_type END`;

const cols = (owner: string, name: string, alias = "cc") =>
  `(SELECT LISTAGG(${alias}.column_name, ', ') WITHIN GROUP (ORDER BY ${alias}.position) FROM all_cons_columns ${alias}
    WHERE ${alias}.owner = ${owner} AND ${alias}.constraint_name = ${name})`;

/**
 * Tables, materialized views and views, from ALL_OBJECTS: much faster than ALL_TABLES
 * and ALL_VIEWS. A materialized view also has a TABLE entry of the same name; that one is skipped.
 */
const RELATIONS = `
SELECT o.owner, o.object_name AS name,
       CASE o.object_type WHEN 'VIEW' THEN 'view' WHEN 'MATERIALIZED VIEW' THEN 'materialized view' ELSE 'table' END AS kind
FROM all_objects o
WHERE o.object_type IN ('TABLE', 'VIEW', 'MATERIALIZED VIEW')
  AND o.secondary = 'N' AND o.object_name NOT LIKE 'BIN$%'
  AND NOT (o.object_type = 'TABLE' AND EXISTS (SELECT 1 FROM all_objects m
            WHERE m.owner = o.owner AND m.object_name = o.object_name AND m.object_type = 'MATERIALIZED VIEW'))`;

const ESTIMATED_ROWS = `(SELECT t.num_rows FROM all_tables t WHERE t.owner = r.owner AND t.table_name = r.name)`;
const TABLE_COMMENT = `(SELECT tc.comments FROM all_tab_comments tc WHERE tc.owner = r.owner AND tc.table_name = r.name)`;

export const LIST_SCHEMAS = `
SELECT u.username AS "schema",
       (SELECT COUNT(*) FROM all_objects o WHERE o.owner = u.username AND o.object_type IN ('TABLE', 'VIEW')) AS "relations"
FROM all_users u
WHERE :1 = 1
   OR (u.oracle_maintained = 'N'
       AND (u.username = ${CURRENT_SCHEMA}
            OR EXISTS (SELECT 1 FROM all_objects o WHERE o.owner = u.username AND o.object_type IN ('TABLE', 'VIEW'))))
ORDER BY u.username`;

export const LIST_TABLES = `
SELECT r.owner AS "schema", r.name AS "name", r.kind AS "kind", ${ESTIMATED_ROWS} AS "estimated_rows", ${TABLE_COMMENT} AS "comment"
FROM (${RELATIONS}) r
WHERE (:1 = 1 OR r.kind <> 'view')
  AND (r.owner = :2 OR (:3 IS NULL AND r.owner IN ${USER_SCHEMAS}))
  AND (:4 IS NULL OR LOWER(r.name) LIKE LOWER(:5) ESCAPE '\\' OR LOWER(${TABLE_COMMENT}) LIKE LOWER(:6) ESCAPE '\\')
ORDER BY r.owner, r.name
FETCH FIRST :7 ROWS ONLY`;

export const FIND_RELATION = `
SELECT o.owner AS "schema", o.object_name AS "name"
FROM all_objects o
WHERE o.object_type IN ('TABLE', 'VIEW')
  AND (:1 IS NULL OR UPPER(o.owner) = UPPER(:2))
  AND UPPER(o.object_name) = UPPER(:3)
ORDER BY CASE WHEN o.object_name = :4 THEN 0 ELSE 1 END,
         CASE WHEN o.owner = ${CURRENT_SCHEMA} THEN 0 ELSE 1 END, o.owner
FETCH FIRST 20 ROWS ONLY`;

export const RELATION_INFO = `
SELECT r.kind AS "kind", ${TABLE_COMMENT} AS "comment", ${ESTIMATED_ROWS} AS "estimated_rows",
       CASE WHEN r.owner = USER THEN (SELECT SUM(s.bytes) FROM user_segments s WHERE s.segment_name = r.name) END AS "total_bytes"
FROM (${RELATIONS}) r
WHERE r.owner = :1 AND r.name = :2`;

// TEXT and QUERY are LONG columns, so they get a query of their own.
export const VIEW_DEFINITION = `SELECT v.text FROM all_views v WHERE v.owner = :1 AND v.view_name = :2`;
export const MVIEW_DEFINITION = `SELECT m.query FROM all_mviews m WHERE m.owner = :1 AND m.mview_name = :2`;

export const COLUMNS = `
SELECT c.column_name AS "name",
       ${COLUMN_TYPE} AS "type",
       CASE WHEN c.nullable = 'Y' THEN 1 ELSE 0 END AS "nullable",
       c.data_default AS "default",
       c.identity_column AS "identity_column",
       c.virtual_column AS "virtual_column",
       cc.comments AS "comment"
FROM all_tab_cols c
LEFT JOIN all_col_comments cc ON cc.owner = c.owner AND cc.table_name = c.table_name AND cc.column_name = c.column_name
WHERE c.owner = :1 AND c.table_name = :2 AND c.hidden_column = 'NO'
ORDER BY c.column_id`;

export const CONSTRAINTS = `
SELECT c.constraint_name AS "name",
       c.constraint_type AS "type",
       ${cols("c.owner", "c.constraint_name")} AS "cols",
       r.owner AS "ref_schema",
       r.table_name AS "ref_table",
       ${cols("c.r_owner", "c.r_constraint_name", "rc")} AS "ref_cols",
       c.delete_rule AS "on_delete",
       c.search_condition AS "clause"
FROM all_constraints c
LEFT JOIN all_constraints r ON r.owner = c.r_owner AND r.constraint_name = c.r_constraint_name
WHERE c.owner = :1 AND c.table_name = :2 AND c.constraint_type IN ('P', 'U', 'R', 'C')`;

export const REFERENCED_BY = `
SELECT c.owner || '.' || c.table_name AS "from_table",
       c.constraint_name AS "name",
       ${cols("c.owner", "c.constraint_name")} AS "cols",
       ${cols("r.owner", "r.constraint_name", "rc")} AS "ref_cols"
FROM all_constraints c
JOIN all_constraints r ON r.owner = c.r_owner AND r.constraint_name = c.r_constraint_name
WHERE c.constraint_type = 'R' AND r.owner = :1 AND r.table_name = :2
ORDER BY 1, 2`;

export const INDEXES = `
SELECT i.index_name AS "name",
       i.uniqueness AS "uniqueness",
       i.index_type AS "index_type",
       (SELECT LISTAGG(ic.column_name || CASE WHEN ic.descend = 'DESC' THEN ' DESC' END, ', ') WITHIN GROUP (ORDER BY ic.column_position)
          FROM all_ind_columns ic WHERE ic.index_owner = i.owner AND ic.index_name = i.index_name) AS "cols",
       (SELECT MAX(k.constraint_type) FROM all_constraints k
          WHERE k.owner = i.table_owner AND k.table_name = i.table_name AND k.index_name = i.index_name AND k.constraint_type = 'P') AS "pk"
FROM all_indexes i
WHERE i.table_owner = :1 AND i.table_name = :2 AND i.index_type <> 'LOB'
ORDER BY i.index_name`;

export const FIND_COLUMNS = `
SELECT c.owner AS "schema",
       c.table_name AS "table",
       CASE o.object_type WHEN 'VIEW' THEN 'view' ELSE 'table' END AS "kind",
       c.column_name AS "column",
       ${COLUMN_TYPE} AS "type",
       cc.comments AS "comment"
FROM all_tab_columns c
JOIN all_objects o ON o.owner = c.owner AND o.object_name = c.table_name AND o.object_type IN ('TABLE', 'VIEW')
LEFT JOIN all_col_comments cc ON cc.owner = c.owner AND cc.table_name = c.table_name AND cc.column_name = c.column_name
WHERE (c.owner = :1 OR (:2 IS NULL AND c.owner IN ${USER_SCHEMAS}))
  AND c.table_name NOT LIKE 'BIN$%'
  AND (LOWER(c.column_name) LIKE LOWER(:3) ESCAPE '\\' OR LOWER(cc.comments) LIKE LOWER(:4) ESCAPE '\\')
ORDER BY c.owner, c.table_name, c.column_id
FETCH FIRST :5 ROWS ONLY`;

type Reader = (conn: DbeaverConnection, sql: string, params: unknown[], limits: QueryLimits) => Promise<ResultSet>;

/** Oracle keeps a NOT NULL column as a system CHECK constraint; describe shows it as nullable=false instead. */
const NOT_NULL_CHECK = /^\s*"[^"]+"\s+IS\s+NOT\s+NULL\s*$/i;

export class OracleCatalog implements Catalog {
  constructor(private read: Reader) {}

  async listSchemas(conn: DbeaverConnection, limits: QueryLimits, includeSystem: boolean): Promise<Row[]> {
    return toObjects(await this.read(conn, LIST_SCHEMAS, [includeSystem], limits)).map((r) => ({ ...r, relations: Number(r.relations) }));
  }

  async listTables(conn: DbeaverConnection, limits: QueryLimits, opts: ListTablesOptions): Promise<Row[]> {
    const s = opts.schema ?? null;
    const like = toLikePattern(opts.filter);
    const params = [opts.includeViews, s, s, like, like, like, opts.limit];
    return toObjects(await this.read(conn, LIST_TABLES, params, limits)).map(numbers("estimated_rows"));
  }

  async findRelations(conn: DbeaverConnection, limits: QueryLimits, name: string, schema?: string): Promise<RelationRef[]> {
    const s = schema ?? null;
    const rows = toObjects(await this.read(conn, FIND_RELATION, [s, s, name, name], limits));
    return rows.map((r) => ({ schema: String(r.schema), name: String(r.name), key: JSON.stringify([r.schema, r.name]) }));
  }

  async describe(conn: DbeaverConnection, limits: QueryLimits, ref: RelationRef): Promise<TableDescription> {
    const id = [ref.schema, ref.name];
    const [info, columns, constraints, referencedBy, indexes] = await Promise.all(
      [RELATION_INFO, COLUMNS, CONSTRAINTS, REFERENCED_BY, INDEXES].map((sql) => this.read(conn, sql, id, limits)),
    );
    const meta = toObjects(info)[0] ?? {};
    let definition: unknown;
    if (meta.kind === "view" || meta.kind === "materialized view") {
      const def = await this.read(conn, meta.kind === "view" ? VIEW_DEFINITION : MVIEW_DEFINITION, id, limits);
      definition = toObjects(def, 20_000)[0] ? Object.values(toObjects(def, 20_000)[0])[0] : undefined;
    }
    const infoRow: Row = {
      kind: meta.kind,
      comment: meta.comment,
      estimated_rows: meta.estimated_rows !== undefined ? Number(meta.estimated_rows) : undefined,
      total_size: meta.total_bytes !== undefined ? prettySize(Number(meta.total_bytes)) : undefined,
      view_definition: typeof definition === "string" ? definition.trim() : definition,
    };
    for (const k of Object.keys(infoRow)) if (infoRow[k] === undefined) delete infoRow[k];

    const order: Record<string, number> = { P: 0, U: 1, R: 2, C: 3 };
    const keys: Row[] = toObjects(constraints)
      .filter((k) => !(k.type === "C" && NOT_NULL_CHECK.test(String(k.clause ?? ""))))
      .sort((a, b) => order[String(a.type)] - order[String(b.type)] || String(a.name).localeCompare(String(b.name)))
      .map((k) => {
        switch (k.type) {
          case "P":
            return { name: k.name, type: "primary key", definition: `PRIMARY KEY (${k.cols})` };
          case "U":
            return { name: k.name, type: "unique", definition: `UNIQUE (${k.cols})` };
          case "R": {
            const onDelete = k.on_delete && k.on_delete !== "NO ACTION" ? ` ON DELETE ${k.on_delete}` : "";
            return { name: k.name, type: "foreign key", definition: `FOREIGN KEY (${k.cols}) REFERENCES ${k.ref_schema}.${k.ref_table}(${k.ref_cols})${onDelete}` };
          }
          default:
            return { name: k.name, type: "check", definition: `CHECK (${String(k.clause ?? "").trim()})` };
        }
      });

    return {
      info: infoRow,
      columns: toObjects(columns).map((c) => {
        const col: Row = { name: c.name, type: c.type, nullable: Number(c.nullable) === 1 };
        const def = typeof c.default === "string" ? c.default.trim() : undefined;
        if (c.virtual_column === "YES") col.generated = def;
        else if (def && !(c.identity_column === "YES")) col.default = def;
        if (c.identity_column === "YES") col.extra = "identity";
        if (c.comment !== undefined) col.comment = c.comment;
        return col;
      }),
      constraints: keys,
      referencedBy: toObjects(referencedBy).map((r) => ({
        from_table: r.from_table,
        name: r.name,
        definition: `FOREIGN KEY (${r.cols}) REFERENCES ${ref.schema}.${ref.name}(${r.ref_cols})`,
      })),
      indexes: toObjects(indexes).map((i) => {
        const type = String(i.index_type ?? "NORMAL");
        const kind = type === "NORMAL" || type.startsWith("FUNCTION-BASED") ? "" : ` ${type}`;
        const what = i.pk ? "PRIMARY KEY" : `${i.uniqueness === "UNIQUE" ? "UNIQUE " : ""}INDEX ${i.name}`;
        return { name: i.name, definition: `${what}${kind} (${i.cols})` };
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

/** NUMBER comes back as text; counts read better as numbers. */
function numbers(...keys: string[]) {
  return (r: Row): Row => {
    for (const k of keys) if (r[k] !== undefined) r[k] = Number(r[k]);
    return r;
  };
}
