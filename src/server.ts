import { createRequire } from "node:module";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import * as z from "zod/v4";
import type { Settings } from "./config.js";
import type { Driver } from "./drivers/types.js";
import { formatResultSet } from "./format.js";
import { ConnectionRegistry, UserError, type ConnectionView } from "./registry.js";
import { checkSql, SqlRejected } from "./sql/guard.js";

export const VERSION: string = (createRequire(import.meta.url)("../package.json") as { version: string }).version;

const INSTRUCTIONS = `Explore databases through the user's DBeaver connections.
Start with list_connections, then list_schemas / list_tables / describe_table / find_columns.
Use run_query for SELECT statements in the connection's SQL dialect (see engine and param_style in list_connections); keep result sets small (aggregate, filter, LIMIT / TOP / FETCH FIRST).
Every query runs in a read-only transaction that is rolled back (on SQL Server, a normal transaction that is rolled back; on ClickHouse, which has no transactions, with readonly=1).
Prefer describe_table over guessing column names. Connections with type "prod" deserve extra care: avoid heavy scans.`;

export const GUARD_ONLY_WARNING =
  "This engine has no read-only transaction: only this server's SQL checks and a rollback keep reads from writing. Use a login that can only read.";

function text(value: unknown): CallToolResult {
  const body =
    typeof value === "string"
      ? value
      : JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 1);
  return { content: [{ type: "text", text: body }] };
}

/** The driver, when one was involved, knows how to explain its own errors. */
function errorResult(err: unknown, driver?: Driver): CallToolResult {
  let message: string;
  if (err instanceof UserError || err instanceof SqlRejected) {
    message = err.message;
  } else if (driver) {
    message = driver.formatError(err);
  } else {
    message = (err as any)?.message ?? String(err);
  }
  return { content: [{ type: "text", text: message }], isError: true };
}

type View = ConnectionView & { driver: Driver };

const connectionArg = z
  .string()
  .min(1)
  .describe("DBeaver connection name (as shown in DBeaver), its id, or project/name. See list_connections.");

const paramsArg = z
  .array(z.union([z.string(), z.number(), z.boolean(), z.null()]))
  .optional()
  .describe("Values for the placeholders, in order.");

export function createServer(settings: Settings, drivers: Driver[]): { server: McpServer; registry: ConnectionRegistry } {
  const registry = new ConnectionRegistry(settings, drivers);
  const instructions = settings.allowWrite
    ? INSTRUCTIONS.replace(" that is rolled back", " that is rolled back; execute_sql is available for changes on non-production connections, use it only when the user asks")
    : INSTRUCTIONS;
  const server = new McpServer({ name: "dbeaver-mcp", version: VERSION }, { instructions });

  const limits = (rows?: number) => ({
    maxRows: Math.min(rows ?? settings.defaultRows, settings.maxRows),
    timeoutMs: settings.timeoutMs,
  });
  // Catalog queries are our own and bounded, but some dictionaries are slow to plan (Oracle's ALL_* views).
  const catalogLimits = { maxRows: 5000, timeoutMs: Math.max(settings.timeoutMs, 15_000) };

  /**
   * Wraps a tool body so every failure becomes a readable tool error instead of a protocol error.
   * The body gets `use` to resolve its connection, which also picks the driver that formats errors.
   */
  function safe<A>(fn: (args: A, use: (ref: string) => View) => Promise<CallToolResult>) {
    return async (args: A): Promise<CallToolResult> => {
      let driver: Driver | undefined;
      const use = (ref: string): View => {
        const v = registry.resolve(ref);
        driver = v.driver;
        return v;
      };
      try {
        return await fn(args, use);
      } catch (err) {
        return errorResult(err, driver);
      }
    };
  }

  server.registerTool(
    "list_connections",
    {
      title: "List DBeaver connections",
      description:
        "Lists the database connections configured in DBeaver that this server may use: name, engine and placeholder style, type (dev/test/prod), host, database, whether it can be used, and how read-only is enforced. Call this first.",
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    safe(async () => {
      const { views, warnings, path } = registry.load(true);
      const connections = views.map(({ conn, driver, unavailable, writeBlocked }) => ({
        name: conn.name,
        id: conn.id,
        ...(driver && { engine: driver.name, param_style: driver.dialect.paramStyle }),
        ...(conn.project !== "General" && { project: conn.project }),
        ...(conn.folder && { folder: conn.folder }),
        type: conn.type,
        database: conn.database,
        host: conn.host,
        port: conn.port,
        user: conn.user,
        ...(unavailable ? { available: false, reason: unavailable } : { available: true }),
        access: settings.allowWrite && !writeBlocked ? "read-write" : "read-only",
        ...(driver && { read_only_enforcement: driver.readOnlyEnforcement }),
        ...(driver?.readOnlyEnforcement === "guard-only" && { warning: GUARD_ONLY_WARNING }),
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
        include_system: z.boolean().optional().describe("Also show system schemas (pg_catalog, information_schema...). Default false."),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    safe(async ({ connection, include_system }, use) => {
      const v = use(connection);
      return text(await v.driver.catalog.listSchemas(v.conn, catalogLimits, include_system === true));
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
          .describe("Name or comment filter. 'policy' = contains, 'policy*' = starts with, or a LIKE pattern with % (case-insensitive)."),
        include_views: z.boolean().optional().describe("Include views and materialized views. Default true."),
        limit: z.number().int().min(1).max(5000).optional().describe("Max relations to return. Default 500."),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    safe(async ({ connection, schema, filter, include_views, limit }, use) => {
      const v = use(connection);
      const max = limit ?? 500;
      const rows = await v.driver.catalog.listTables(v.conn, catalogLimits, {
        schema,
        filter,
        includeViews: include_views !== false,
        limit: max + 1,
      });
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
    safe(async ({ connection, table, schema }, use) => {
      const v = use(connection);
      let name = table.trim();
      let sch = schema?.trim() ? unquoteIdent(schema.trim()) : undefined;
      const dot = splitQualified(name);
      if (dot) [sch, name] = dot;
      else name = unquoteIdent(name);

      const found = await v.driver.catalog.findRelations(v.conn, catalogLimits, name, sch);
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
      const d = await v.driver.catalog.describe(v.conn, catalogLimits, rel);
      return text({
        table: `${rel.schema}.${rel.name}`,
        ...d.info,
        columns: d.columns,
        constraints: d.constraints,
        referenced_by: d.referencedBy,
        indexes: d.indexes,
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
        pattern: z
          .string()
          .min(1)
          .describe("'policy_id' = contains, 'policy*' = starts with, or a LIKE pattern with % (case-insensitive)."),
        schema: z.string().optional().describe("Only this schema."),
        limit: z.number().int().min(1).max(2000).optional().describe("Default 200."),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    safe(async ({ connection, pattern, schema, limit }, use) => {
      const v = use(connection);
      const max = limit ?? 200;
      const rows = await v.driver.catalog.findColumns(v.conn, catalogLimits, pattern, schema, max + 1);
      return text({ columns: rows.slice(0, max), ...(rows.length > max && { note: `More than ${max} matches.` }) });
    }),
  );

  server.registerTool(
    "run_query",
    {
      title: "Run a read-only query",
      description:
        "Runs one read statement (SELECT, WITH; also SHOW, VALUES, TABLE where the engine has them) in a transaction that is always rolled back. " +
        `Returns at most ${settings.maxRows} rows (default ${settings.defaultRows}); long values are shortened. ` +
        "Pass values with 'params' and placeholders instead of pasting them into the SQL: the connection's param_style from list_connections ($1, $2... on PostgreSQL; ? on MySQL, MariaDB and SQLite; @p1, @p2... on SQL Server; :1, :2... on Oracle; typed {p1:String}, {p2:UInt64}... on ClickHouse).",
      inputSchema: {
        connection: connectionArg,
        sql: z.string().min(1).describe("One SQL statement."),
        params: paramsArg,
        max_rows: z.number().int().min(1).max(settings.maxRows).optional().describe(`Default ${settings.defaultRows}.`),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    safe(async ({ connection, sql, params, max_rows }, use) => {
      const v = use(connection);
      const checked = checkSql(sql, { dialect: v.driver.dialect });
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
        "Shows the execution plan of a query. analyze=true really runs it (still read-only and rolled back) and reports actual times (and buffers on PostgreSQL).",
      inputSchema: {
        connection: connectionArg,
        sql: z.string().min(1).describe("The query to explain (without EXPLAIN)."),
        params: paramsArg,
        analyze: z.boolean().optional().describe("Execute the query to get real timings. Default false."),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    safe(async ({ connection, sql, params, analyze }, use) => {
      const v = use(connection);
      if (!v.driver.explain) throw new UserError(`explain_query is not available for ${v.driver.name} connections.`);
      const checked = checkSql(sql, { dialect: v.driver.dialect });
      if (/^\s*explain\b/i.test(checked)) throw new UserError("Pass the query without EXPLAIN; this tool adds it.");
      return text(await v.driver.explain(v.conn, checked, params ?? [], analyze === true, settings.timeoutMs));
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
      safe(async ({ connection, sql }, use) => {
        const v = use(connection);
        if (v.writeBlocked) throw new UserError(`Writes to '${v.conn.name}' are refused: ${v.writeBlocked}.`);
        const checked = checkSql(sql, { allowWrite: true, dialect: v.driver.dialect });
        const lim = limits();
        const rs = await v.driver.writeQuery(v.conn, checked, lim);
        return text(formatResultSet(rs, { maxCellChars: settings.maxCellChars, maxRows: lim.maxRows }));
      }),
    );
  }

  return { server, registry };
}

const IDENT_PART = `"(?:[^"]|"")+"|` + "`(?:[^`]|``)+`" + `|\\[(?:[^\\]]|\\]\\])+\\]|[^."\`[\\]]+`;
const QUALIFIED_RE = new RegExp(`^\\s*(${IDENT_PART})\\s*\\.\\s*(${IDENT_PART})\\s*$`);
const SINGLE_QUOTED_RE = /^("(?:[^"]|"")+"|`(?:[^`]|``)+`|\[(?:[^\]]|\]\])+\])$/;

/** Strips SQL identifier quoting ("x", `x`, [x]) and unescapes doubled closing delimiters. */
export function unquoteIdent(input: string): string {
  const s = input.trim();
  if (!SINGLE_QUOTED_RE.test(s)) return s;
  if (s.startsWith('"')) return s.slice(1, -1).replace(/""/g, '"');
  if (s.startsWith("`")) return s.slice(1, -1).replace(/``/g, "`");
  return s.slice(1, -1).replace(/\]\]/g, "]");
}

/** "core.policy" -> ["core", "policy"]; handles "...", `...` and [...] quoted names. */
export function splitQualified(input: string): [string, string] | undefined {
  const m = QUALIFIED_RE.exec(input);
  if (!m) return undefined;
  return [unquoteIdent(m[1]), unquoteIdent(m[2])];
}
