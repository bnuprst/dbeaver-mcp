import { existsSync, readFileSync } from "node:fs";
import type { ConnectionOptions } from "node:tls";
import pg from "pg";
import Cursor from "pg-cursor";
import type { DbeaverConnection } from "../dbeaver/workspace.js";
import { postgresDialect } from "../sql/postgres.js";
import { PostgresCatalog } from "./postgres-catalog.js";
import type { Column, Driver, QueryLimits, ResultSet } from "./types.js";

const APP_NAME = "dbeaver-postgres-mcp";

/** Readable names for common type OIDs, so results say "int4" instead of "23". */
const TYPE_NAMES: Record<number, string> = {
  16: "bool", 17: "bytea", 18: "char", 19: "name", 20: "int8", 21: "int2", 23: "int4", 25: "text",
  26: "oid", 114: "json", 142: "xml", 700: "float4", 701: "float8", 790: "money", 1042: "bpchar",
  1043: "varchar", 1082: "date", 1083: "time", 1114: "timestamp", 1184: "timestamptz",
  1186: "interval", 1266: "timetz", 1560: "bit", 1562: "varbit", 1700: "numeric", 2950: "uuid",
  3802: "jsonb", 869: "inet", 650: "cidr", 829: "macaddr", 1000: "bool[]", 1005: "int2[]",
  1007: "int4[]", 1016: "int8[]", 1009: "text[]", 1015: "varchar[]", 1021: "float4[]",
  1022: "float8[]", 1231: "numeric[]", 2951: "uuid[]", 3807: "jsonb[]", 1115: "timestamp[]",
  1185: "timestamptz[]", 1182: "date[]",
};

export function isPostgres(conn: DbeaverConnection): boolean {
  return conn.provider === "postgresql" || /postgres/i.test(conn.driver);
}

function readIfExists(path: string | undefined): string | undefined {
  if (!path) return undefined;
  try {
    return existsSync(path) ? readFileSync(path, "utf8") : undefined;
  } catch {
    return undefined;
  }
}

type SslSetting = false | ConnectionOptions;

/**
 * Maps DBeaver's SSL settings (driver properties or the SSL tab) to node-postgres.
 * Returns the setting plus whether to retry without SSL ("prefer"/"allow").
 */
export function sslFor(conn: DbeaverConnection): { ssl: SslSetting; fallbackToPlain: boolean } {
  const props: Record<string, string> = { ...conn.driverProperties };
  let handlerEnabled = false;
  for (const [id, h] of Object.entries(conn.handlers)) {
    if (/ssl/i.test(id) && h.enabled) {
      handlerEnabled = true;
      Object.assign(props, h.properties);
    }
  }
  const pick = (...keys: string[]) => keys.map((k) => props[k]).find((v) => v !== undefined && v !== "");
  let mode = pick("sslmode", "sslMode", "ssl.mode")?.toLowerCase();
  if (!mode && (handlerEnabled || props.ssl === "true")) mode = "require";
  if (!mode || mode === "disable") return { ssl: false, fallbackToPlain: false };

  const ca = readIfExists(pick("sslrootcert", "sslRootCert", "ssl.ca.cert", "sslRootCertFile"));
  const cert = readIfExists(pick("sslcert", "sslCert", "ssl.client.cert"));
  const key = readIfExists(pick("sslkey", "sslKey", "ssl.client.key"));
  const base: ConnectionOptions = { ...(ca && { ca }), ...(cert && { cert }), ...(key && { key }) };

  switch (mode) {
    case "verify-full":
      return { ssl: { ...base, rejectUnauthorized: true }, fallbackToPlain: false };
    case "verify-ca":
      // Check the chain but not the host name, like libpq.
      return { ssl: { ...base, rejectUnauthorized: true, checkServerIdentity: () => undefined }, fallbackToPlain: false };
    case "allow":
    case "prefer":
      return { ssl: { ...base, rejectUnauthorized: false }, fallbackToPlain: true };
    default: // require
      return { ssl: { ...base, rejectUnauthorized: false }, fallbackToPlain: false };
  }
}

function poolKey(conn: DbeaverConnection): string {
  return JSON.stringify([conn.project, conn.id, conn.host, conn.port, conn.database, conn.user, conn.password, conn.driverProperties, conn.handlers]);
}

function columnsOf(fields: { name: string; dataTypeID: number }[] | undefined): Column[] {
  return (fields ?? []).map((f) => ({ name: f.name, type: TYPE_NAMES[f.dataTypeID] ?? `oid:${f.dataTypeID}` }));
}

export class PostgresDriver implements Driver {
  readonly name = "postgresql";
  readonly dialect = postgresDialect;
  readonly readOnlyEnforcement = "database";
  readonly defaultPort = 5432;
  readonly missingPasswordHint = "PGPASSWORD / .pgpass will be used";
  readonly catalog = new PostgresCatalog((conn, sql, params, limits) => this.readQuery(conn, sql, params, limits));
  private pools = new Map<string, pg.Pool>();
  private plainFallback = new Set<string>();

  unsupportedReason(conn: DbeaverConnection): string | undefined {
    if (!isPostgres(conn)) return `${conn.provider} is not supported yet (PostgreSQL only)`;
    for (const [id, h] of Object.entries(conn.handlers)) {
      if (h.enabled && /ssh|proxy/i.test(id)) return `network handler '${id}' (SSH tunnel / proxy) is not supported yet`;
    }
    if (!conn.host) return "connection has no host configured";
    return undefined;
  }

  private pool(conn: DbeaverConnection): pg.Pool {
    const key = poolKey(conn);
    let pool = this.pools.get(key);
    if (pool) return pool;
    // Drop pools left over from an older version of this connection's settings.
    for (const [k, p] of this.pools) {
      if (k.startsWith(JSON.stringify([conn.project, conn.id]).slice(0, -1))) {
        void p.end().catch(() => {});
        this.pools.delete(k);
      }
    }
    const { ssl, fallbackToPlain } = sslFor(conn);
    pool = new pg.Pool({
      host: conn.host,
      port: conn.port ?? 5432,
      database: conn.database ?? "postgres",
      // When DBeaver has no saved user/password, pg falls back to PGUSER/PGPASSWORD and ~/.pgpass.
      user: conn.user,
      password: conn.password,
      ssl: this.plainFallback.has(key) ? false : ssl,
      application_name: APP_NAME,
      max: 3,
      idleTimeoutMillis: 60_000,
      connectionTimeoutMillis: 15_000,
    });
    // An idle client dying (server restart, network) must not crash the server.
    pool.on("error", () => {});
    if (fallbackToPlain) (pool as any).__fallbackKey = key;
    this.pools.set(key, pool);
    return pool;
  }

  private async connect(conn: DbeaverConnection): Promise<pg.PoolClient> {
    const pool = this.pool(conn);
    try {
      return await pool.connect();
    } catch (err) {
      const fallbackKey = (pool as any).__fallbackKey as string | undefined;
      if (fallbackKey && /does not support SSL/i.test((err as Error).message)) {
        // sslmode=prefer/allow: the server has no SSL, retry in plain text like libpq does.
        this.plainFallback.add(fallbackKey);
        this.pools.delete(fallbackKey);
        void pool.end().catch(() => {});
        return this.pool(conn).connect();
      }
      throw err;
    }
  }

  async readQuery(conn: DbeaverConnection, sql: string, params: unknown[], limits: QueryLimits): Promise<ResultSet> {
    const started = Date.now();
    const client = await this.connect(conn);
    let broken: Error | undefined;
    try {
      await client.query("BEGIN TRANSACTION READ ONLY");
      await client.query(`SET LOCAL statement_timeout = ${Math.floor(limits.timeoutMs)}`);
      await client.query(`SET LOCAL lock_timeout = ${Math.min(Math.floor(limits.timeoutMs), 5000)}`);
      if (conn.defaultSchema) {
        await client.query("SELECT set_config('search_path', $1, true)", [`${quoteIdent(conn.defaultSchema)}, public`]);
      }
      // A cursor reads only maxRows + 1 rows, so a huge table is never pulled into memory.
      const cursor = client.query(new Cursor(sql, params, { rowMode: "array" }));
      const { rows, result } = await new Promise<{ rows: unknown[][]; result: pg.QueryResult }>((resolve, reject) => {
        cursor.read(limits.maxRows + 1, (err, rows, result) => (err ? reject(err) : resolve({ rows: rows as unknown[][], result })));
      });
      await cursor.close();
      const truncated = rows.length > limits.maxRows;
      return {
        columns: columnsOf(result?.fields),
        rows: truncated ? rows.slice(0, limits.maxRows) : rows,
        truncated,
        command: result?.command ?? undefined,
        durationMs: Date.now() - started,
      };
    } finally {
      try {
        await client.query("ROLLBACK");
      } catch (e) {
        broken = e as Error;
      }
      // A client that failed to roll back is destroyed instead of going back to the pool.
      client.release(broken);
    }
  }

  async writeQuery(conn: DbeaverConnection, sql: string, limits: QueryLimits): Promise<ResultSet> {
    const started = Date.now();
    const client = await this.connect(conn);
    let broken: Error | undefined;
    let committed = false;
    try {
      await client.query("BEGIN");
      await client.query(`SET LOCAL statement_timeout = ${Math.floor(limits.timeoutMs)}`);
      await client.query(`SET LOCAL lock_timeout = ${Math.min(Math.floor(limits.timeoutMs), 5000)}`);
      if (conn.defaultSchema) {
        await client.query("SELECT set_config('search_path', $1, true)", [`${quoteIdent(conn.defaultSchema)}, public`]);
      }
      const result = await client.query({ text: sql, rowMode: "array" });
      await client.query("COMMIT");
      committed = true;
      const rows = (result.rows ?? []) as unknown[][];
      return {
        columns: columnsOf(result.fields),
        rows: rows.slice(0, limits.maxRows),
        truncated: rows.length > limits.maxRows,
        command: result.command,
        rowsAffected: result.rowCount ?? undefined,
        durationMs: Date.now() - started,
      };
    } finally {
      if (!committed) {
        try {
          await client.query("ROLLBACK");
        } catch (e) {
          broken = e as Error;
        }
      }
      client.release(broken);
    }
  }

  async explain(conn: DbeaverConnection, sql: string, params: unknown[], analyze: boolean, timeoutMs: number): Promise<string> {
    const opts = analyze ? "(ANALYZE, BUFFERS, FORMAT TEXT)" : "(FORMAT TEXT)";
    const rs = await this.readQuery(conn, `EXPLAIN ${opts} ${sql}`, params, { maxRows: 2000, timeoutMs });
    return rs.rows.map((r) => String(r[0])).join("\n");
  }

  formatError(err: unknown): string {
    const e = err as any;
    // Postgres errors carry useful extra fields; pass the helpful ones on.
    const parts = [e?.message ?? String(err)];
    if (e?.code) parts.push(`SQLSTATE ${e.code}`);
    if (e?.detail) parts.push(`detail: ${e.detail}`);
    if (e?.hint) parts.push(`hint: ${e.hint}`);
    if (e?.position) parts.push(`at character ${e.position}`);
    if (e?.code === "25006") parts.push("this server is read-only; writes are not allowed");
    if (e?.code === "57014") parts.push("the query hit the time limit; narrow it down");
    return parts.join(" | ");
  }

  async probe(conn: DbeaverConnection, timeoutMs: number): Promise<{ user: string; version: string }> {
    const rs = await this.readQuery(conn, "SELECT current_user, split_part(version(), ' ', 2)", [], { maxRows: 1, timeoutMs });
    return { user: String(rs.rows[0][0]), version: `PostgreSQL ${rs.rows[0][1]}` };
  }

  async close(): Promise<void> {
    const pools = [...this.pools.values()];
    this.pools.clear();
    await Promise.allSettled(pools.map((p) => p.end()));
  }
}

export function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}
