import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { Settings } from "./config.js";
import * as cat from "./drivers/postgres-catalog.js";
import type { Driver, ResultSet } from "./drivers/types.js";
import { formatResultSet, toObjects } from "./format.js";
import { ConnectionRegistry, UserError, type ConnectionView } from "./registry.js";
import { checkSql, SqlRejected } from "./sql/guard.js";

export const VERSION = "0.1.0";

const INSTRUCTIONS = `Explore databases through the user's DBeaver connections.
Start with list_connections, then list_schemas / list_tables / describe_table / find_columns.
Use run_query for SELECT statements; keep result sets small (aggregate, filter, LIMIT).
Every query runs in a read-only transaction that is rolled back.
Prefer describe_table over guessing column names. Connections with type "prod" deserve extra care: avoid heavy scans.`;

function text(value: unknown): CallToolResult {
  return { content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value, null, 1) }] };
}

function errorResult(err: unknown): CallToolResult {
  let message: string;
  if (err instanceof UserError || err instanceof SqlRejected) {
    message = err.message;
  } else {
    const e = err as any;
    // Postgres errors carry useful extra fields; pass the helpful ones on.
    const parts = [e?.message ?? String(err)];
    if (e?.code) parts.push(`SQLSTATE ${e.code}`);
    if (e?.detail) parts.push(`detail: ${e.detail}`);
    if (e?.hint) parts.push(`hint: ${e.hint}`);
    if (e?.position) parts.push(`at character ${e.position}`);
    if (e?.code === "25006") parts.push("this server is read-only; writes are not allowed");
    if (e?.code === "57014") parts.push("the query hit the time limit; narrow it down");
    message = parts.join(" | ");
  }
  return { content: [{ type: "text", text: message }], isError: true };
}

/** Wraps a tool body so every failure becomes a readable tool error instead of a protocol error. */
function safe<A>(fn: (args: A) => Promise<CallToolResult>) {
  return async (args: A): Promise<CallToolResult> => {
    try {
      return await fn(args);
    } catch (err) {
      return errorResult(err);
    }
  };
}

const connectionArg = z
  .string()
  .min(1)
  .describe("DBeaver connection name (as shown in DBeaver), its id, or project/name. See list_connections.");

export function createServer(settings: Settings, drivers: Driver[]): { server: McpServer; registry: ConnectionRegistry } {
  const registry = new ConnectionRegistry(settings, drivers);
  const instructions = settings.allowWrite
    ? INSTRUCTIONS.replace(" that is rolled back", " that is rolled back; execute_sql is available for changes on non-production connections, use it only when the user asks")
    : INSTRUCTIONS;
  const server = new McpServer({ name: "dbeaver-postgres-mcp", version: VERSION }, { instructions });

  const limits = (rows?: number) => ({
    maxRows: Math.min(rows ?? settings.defaultRows, settings.maxRows),
    timeoutMs: settings.timeoutMs,
  });
  const catalogLimits = { maxRows: 5000, timeoutMs: settings.timeoutMs };
  const read = (v: ConnectionView & { driver: Driver }, sql: string, params: unknown[] = []): Promise<ResultSet> =>
    v.driver.readQuery(v.conn, sql, params, catalogLimits);

  server.registerTool(
    "list_connections",
    {
      title: "List DBeaver connections",
      description:
        "Lists the database connections configured in DBeaver that this server may use: name, type (dev/test/prod), host, database, and whether it can be used. Call this first.",
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    safe(async () => {
      const { views, warnings, path } = registry.load(true);
      const connections = views.map(({ conn, unavailable, writeBlocked }) => ({
        name: conn.name,
        id: conn.id,
        ...(conn.project !== "General" && { project: conn.project }),
        ...(conn.folder && { folder: conn.folder }),
        type: conn.type,
        database: conn.database,
        host: conn.host,
        port: conn.port,
        user: conn.user,
        ...(unavailable ? { available: false, reason: unavailable } : { available: true }),
        access: settings.allowWrite && !writeBlocked ? "read-write" : "read-only",
      }));
      return text({ workspace: path, connections, ...(warnings.length && { warnings }) });
    }),
  );

  server.registerTool(
    "list_schemas",
    {
      title: "List schemas",
      description: "Lists schemas in the connection's database with how many tables/views each has.",
      inputSchema: {
        connection: connectionArg,
        include_system: z.boolean().optional().describe("Also show pg_catalog, information_schema, etc. Default false."),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    safe(async ({ connection, include_system }) => {
      const v = registry.resolve(connection);
      const rs = await read(v, cat.LIST_SCHEMAS, [include_system === true]);
      return text(toObjects(rs));
    }),
  );

  server.registerTool(
    "list_tables",
    {
      title: "List tables and views",
      description:
        "Lists tables, views and materialized views with estimated row counts and comments. Partitions are hidden (only the parent is shown). Filter matches table names and comments.",
      inputSchema: {
        connection: connectionArg,
        schema: z.string().optional().describe("Only this schema. Default: all user schemas."),
        filter: z
          .string()
          .optional()
          .describe("Name or comment filter. 'policy' = contains, 'policy*' = starts with, or an ILIKE pattern with %."),
        include_views: z.boolean().optional().describe("Include views and materialized views. Default true."),
        limit: z.number().int().min(1).max(5000).optional().describe("Max relations to return. Default 500."),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    safe(async ({ connection, schema, filter, include_views, limit }) => {
      const v = registry.resolve(connection);
      const kinds = include_views === false ? ["r", "p", "f"] : ["r", "p", "f", "v", "m"];
      const max = limit ?? 500;
      const rs = await read(v, cat.LIST_TABLES, [kinds, schema ?? null, cat.toLikePattern(filter), max + 1]);
      const rows = toObjects(rs);
      const more = rows.length > max;
      return text({ tables: rows.slice(0, max), ...(more && { note: `More than ${max} matches; use schema or filter.` }) });
    }),
  );

  server.registerTool(
    "describe_table",
    {
      title: "Describe a table or view",
      description:
        "Full structure of one table or view: columns (type, nullable, default, comment), primary/unique/foreign keys, tables referencing it, indexes, size, and the view definition.",
      inputSchema: {
        connection: connectionArg,
        table: z.string().min(1).describe("Table or view name, optionally schema-qualified: 'policy' or 'core.policy'."),
        schema: z.string().optional().describe("Schema, if not given in 'table'."),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    safe(async ({ connection, table, schema }) => {
      const v = registry.resolve(connection);
      let name = table.trim();
      let sch = schema?.trim() || null;
      const dot = splitQualified(name);
      if (dot) [sch, name] = dot;

      const found = toObjects(await read(v, cat.FIND_RELATION, [name, sch]));
      if (found.length === 0) {
        throw new UserError(`Table '${table}' not found${sch ? ` in schema '${sch}'` : ""}. Try list_tables with a filter.`);
      }
      const exact = found.filter((r) => r.name === name);
      const candidates = exact.length ? exact : found;
      if (candidates.length > 1 && !sch) {
        const list = candidates.map((r) => `${r.schema}.${r.name}`).join(", ");
        throw new UserError(`'${name}' exists in several schemas: ${list}. Pass the schema.`);
      }
      const rel = candidates[0];
      const oid = String(rel.oid);
      const [info, columns, constraints, referencedBy, indexes] = await Promise.all([
        read(v, cat.RELATION_INFO, [oid]),
        read(v, cat.COLUMNS, [oid]),
        read(v, cat.CONSTRAINTS, [oid]),
        read(v, cat.REFERENCED_BY, [oid]),
        read(v, cat.INDEXES, [oid]),
      ]);
      const meta = toObjects(info, 20_000)[0] ?? {};
      if (meta.partitions === "0") delete meta.partitions;
      return text({
        table: `${rel.schema}.${rel.name}`,
        ...meta,
        columns: toObjects(columns),
        constraints: toObjects(constraints),
        referenced_by: toObjects(referencedBy),
        indexes: toObjects(indexes),
      });
    }),
  );

  server.registerTool(
    "find_columns",
    {
      title: "Find columns by name",
      description:
        "Searches column names (and column comments) across all tables and views, e.g. to find every table that has a 'policy_id' column.",
      inputSchema: {
        connection: connectionArg,
        pattern: z.string().min(1).describe("'policy_id' = contains, 'policy*' = starts with, or an ILIKE pattern with %."),
        schema: z.string().optional().describe("Only this schema."),
        limit: z.number().int().min(1).max(2000).optional().describe("Default 200."),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    safe(async ({ connection, pattern, schema, limit }) => {
      const v = registry.resolve(connection);
      const max = limit ?? 200;
      const rows = toObjects(await read(v, cat.FIND_COLUMNS, [cat.toLikePattern(pattern), schema ?? null, max + 1]));
      return text({ columns: rows.slice(0, max), ...(rows.length > max && { note: `More than ${max} matches.` }) });
    }),
  );

  server.registerTool(
    "run_query",
    {
      title: "Run a read-only query",
      description:
        "Runs one SELECT / WITH / VALUES / SHOW / TABLE statement in a read-only transaction that is always rolled back. " +
        `Returns at most ${settings.maxRows} rows (default ${settings.defaultRows}); long values are shortened. ` +
        "Use $1, $2... with 'params' for values instead of pasting them into the SQL.",
      inputSchema: {
        connection: connectionArg,
        sql: z.string().min(1).describe("One SQL statement."),
        params: z
          .array(z.union([z.string(), z.number(), z.boolean(), z.null()]))
          .optional()
          .describe("Values for $1, $2, ... placeholders."),
        max_rows: z.number().int().min(1).max(settings.maxRows).optional().describe(`Default ${settings.defaultRows}.`),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    safe(async ({ connection, sql, params, max_rows }) => {
      const v = registry.resolve(connection);
      const checked = checkSql(sql);
      const lim = limits(max_rows);
      const rs = await v.driver.readQuery(v.conn, checked, params ?? [], lim);
      return text(formatResultSet(rs, { maxCellChars: settings.maxCellChars, maxRows: lim.maxRows }));
    }),
  );

  server.registerTool(
    "explain_query",
    {
      title: "Explain a query plan",
      description:
        "Shows the PostgreSQL execution plan of a query. analyze=true really runs it (still read-only and rolled back) and reports actual times and buffers.",
      inputSchema: {
        connection: connectionArg,
        sql: z.string().min(1).describe("The query to explain (without EXPLAIN)."),
        params: z.array(z.union([z.string(), z.number(), z.boolean(), z.null()])).optional(),
        analyze: z.boolean().optional().describe("Execute the query to get real timings. Default false."),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    safe(async ({ connection, sql, params, analyze }) => {
      const v = registry.resolve(connection);
      const checked = checkSql(sql);
      if (/^\s*explain\b/i.test(checked)) throw new UserError("Pass the query without EXPLAIN; this tool adds it.");
      const opts = analyze ? "(ANALYZE, BUFFERS, FORMAT TEXT)" : "(FORMAT TEXT)";
      const rs = await v.driver.readQuery(v.conn, `EXPLAIN ${opts} ${checked}`, params ?? [], {
        maxRows: 2000,
        timeoutMs: settings.timeoutMs,
      });
      return text(rs.rows.map((r) => String(r[0])).join("\n"));
    }),
  );

  if (settings.allowWrite) {
    server.registerTool(
      "execute_sql",
      {
        title: "Execute a statement that changes data",
        description:
          "Runs one statement (INSERT, UPDATE, DELETE, DDL...) and commits it. Only on connections that are not production-like and not marked read-only in DBeaver. Use only when the user explicitly asked for a change.",
        inputSchema: {
          connection: connectionArg,
          sql: z.string().min(1).describe("One SQL statement."),
        },
        annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
      },
      safe(async ({ connection, sql }) => {
        const v = registry.resolve(connection);
        if (v.writeBlocked) throw new UserError(`Writes to '${v.conn.name}' are refused: ${v.writeBlocked}.`);
        const checked = checkSql(sql, { allowWrite: true });
        const lim = limits();
        const rs = await v.driver.writeQuery(v.conn, checked, lim);
        return text(formatResultSet(rs, { maxCellChars: settings.maxCellChars, maxRows: lim.maxRows }));
      }),
    );
  }

  return { server, registry };
}

/** "core.policy" -> ["core", "policy"]; handles quoted names like "My Schema"."Policy". */
export function splitQualified(input: string): [string, string] | undefined {
  const m = /^\s*("(?:[^"]|"")+"|[^."]+)\s*\.\s*("(?:[^"]|"")+"|[^."]+)\s*$/.exec(input);
  if (!m) return undefined;
  const unq = (s: string) => (s.startsWith('"') ? s.slice(1, -1).replace(/""/g, '"') : s);
  return [unq(m[1]), unq(m[2])];
}
