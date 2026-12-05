import { existsSync, readFileSync } from "node:fs";
import type { ConnectionOptions } from "node:tls";
import pg from "pg";
import Cursor from "pg-cursor";
import { expandPath, tlsProperties, type DbeaverConnection } from "../dbeaver/workspace.js";
import { networkUnsupportedReason, SshTunnels } from "../net/ssh.js";
import { postgresDialect } from "../sql/postgres.js";
import { PostgresCatalog } from "./postgres-catalog.js";
import type { Column, Driver, QueryLimits, ResultSet } from "./types.js";

const APP_NAME = "dbeaver-mcp";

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

/** DBeaver providers for PostgreSQL and the databases that speak its protocol (drivers postgres-*-jdbc). */
const PG_PROVIDERS = new Set(["postgresql", "greenplum", "redshift", "cockroachdb", "yugabytedb", "timescaledb"]);

export function isPostgres(conn: DbeaverConnection): boolean {
  return PG_PROVIDERS.has(conn.provider) || /postgres|redshift|cockroach|yugabyte|timescale/i.test(conn.driver);
}

/**
 * The PostgreSQL-compatible server behind a connection, detected from version() on
 * first use (a CockroachDB cluster is often opened with the plain PostgreSQL driver).
 * TimescaleDB is an extension, so it reports "postgresql".
 */
export type PgFlavor = "postgresql" | "cockroachdb" | "yugabytedb" | "redshift";

export function pgFlavorOf(version: string): PgFlavor {
  if (/cockroachdb/i.test(version)) return "cockroachdb";
  if (/redshift/i.test(version)) return "redshift";
  if (/-YB-/i.test(version)) return "yugabytedb";
  return "postgresql";
}

function readIfExists(path: string | undefined): string | undefined {
  if (!path) return undefined;
  const resolved = expandPath(path);
  try {
    return existsSync(resolved) ? readFileSync(resolved, "utf8") : undefined;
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
  const { props, handlerEnabled } = tlsProperties(conn);
  const pick = (...keys: string[]) => keys.map((k) => props[k.toLowerCase()]).find((v) => v !== undefined);
  let mode = pick("sslmode", "ssl.mode")?.toLowerCase();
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

interface PoolEntry {
  pool: pg.Pool;
  flavor?: PgFlavor;
  /** sslmode=prefer/allow: key to retry under without SSL. */
  fallbackKey?: string;
}

function poolKey(conn: DbeaverConnection): string {
  return JSON.stringify([conn.project, conn.id, conn.host, conn.port, conn.database, conn.user, conn.password, conn.driverProperties, conn.handlers, conn.url]);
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
  readonly catalog = new PostgresCatalog(
    (conn, sql, params, limits) => this.readQuery(conn, sql, params, limits),
    (conn) => this.flavor(conn),
  );
  private pools = new Map<string, Promise<PoolEntry>>();
  private plainFallback = new Set<string>();
  private tunnels = new SshTunnels();

  accepts(conn: DbeaverConnection): boolean {
    return isPostgres(conn);
  }

  unsupportedReason(conn: DbeaverConnection): string | undefined {
    const network = networkUnsupportedReason(conn);
    if (network) return network;
    if (/gcloud/i.test(conn.driver)) {
      return "Google Cloud SQL connector connections are not supported; connect to the instance's IP address instead";
    }
    if (!conn.host) return "connection has no host configured";
    return undefined;
  }

  private pool(conn: DbeaverConnection): Promise<PoolEntry> {
    const key = poolKey(conn);
    const existing = this.pools.get(key);
    if (existing) return existing;
    // Drop pools left over from an older version of this connection's settings.
    for (const [k, p] of this.pools) {
      if (k.startsWith(JSON.stringify([conn.project, conn.id]).slice(0, -1))) {
        void p.then((e) => e.pool.end()).catch(() => {});
        this.pools.delete(k);
      }
    }
    const created = this.createPool(conn, key);
    created.catch(() => {
      if (this.pools.get(key) === created) this.pools.delete(key);
    });
    this.pools.set(key, created);
    return created;
  }

  private async createPool(conn: DbeaverConnection, key: string): Promise<PoolEntry> {
    const { ssl, fallbackToPlain } = sslFor(conn);
    const target = await this.tunnels.route(conn, this.defaultPort);
    const pool = new pg.Pool({
      host: target.host,
      port: target.port ?? 5432,
      database: conn.database ?? "postgres",
      // When DBeaver has no saved user/password, pg falls back to PGUSER/PGPASSWORD and ~/.pgpass.
      user: conn.user,
      password: conn.password,
      // Through a tunnel the certificate is still checked against the real host name.
      ssl: this.plainFallback.has(key) ? false : ssl && target.tlsServerName ? { ...ssl, servername: target.tlsServerName } : ssl,
      application_name: APP_NAME,
      max: 3,
      idleTimeoutMillis: 60_000,
      connectionTimeoutMillis: 15_000,
    });
    // An idle client dying (server restart, network) must not crash the server.
    pool.on("error", () => {});
    return { pool, ...(fallbackToPlain && { fallbackKey: key }) };
  }

  private async connect(conn: DbeaverConnection): Promise<{ client: pg.PoolClient; flavor: PgFlavor }> {
    const pending = this.pool(conn);
    let entry = await pending;
    let client: pg.PoolClient;
    try {
      client = await entry.pool.connect();
    } catch (err) {
      if (entry.fallbackKey && /does not support SSL/i.test((err as Error).message)) {
        // sslmode=prefer/allow: the server has no SSL, retry in plain text like libpq does.
        this.plainFallback.add(entry.fallbackKey);
        if (this.pools.get(entry.fallbackKey) === pending) this.pools.delete(entry.fallbackKey);
        void entry.pool.end().catch(() => {});
        entry = await this.pool(conn);
        client = await entry.pool.connect();
      } else throw err;
    }
    if (!entry.flavor) {
      try {
        entry.flavor = pgFlavorOf(String((await client.query("SELECT version()")).rows[0]?.version));
      } catch (err) {
        client.release(err as Error);
        throw err;
      }
    }
    return { client, flavor: entry.flavor };
  }

  /** "postgresql", or the compatible server behind the connection. */
  async flavor(conn: DbeaverConnection): Promise<PgFlavor> {
    const existing = this.pools.get(poolKey(conn));
    if (existing) {
      const entry = await existing;
      if (entry.flavor) return entry.flavor;
    }
    const { client, flavor } = await this.connect(conn);
    client.release();
    return flavor;
  }

  /** Starts a transaction and applies statement/lock timeouts in one round trip. Redshift has no lock_timeout. */
  private async beginWithLimits(
    client: pg.PoolClient,
    flavor: PgFlavor,
    conn: DbeaverConnection,
    timeoutMs: number,
    readOnly: boolean,
  ): Promise<void> {
    const stmts = [
      readOnly ? "BEGIN TRANSACTION READ ONLY" : "BEGIN",
      `SET LOCAL statement_timeout = ${Math.floor(timeoutMs)}`,
      ...(flavor !== "redshift" ? [`SET LOCAL lock_timeout = ${Math.min(Math.floor(timeoutMs), 5000)}`] : []),
    ];
    await client.query(stmts.join("; "));
    if (conn.defaultSchema) {
      await client.query("SELECT set_config('search_path', $1, true)", [`${quoteIdent(conn.defaultSchema)}, public`]);
    }
  }

  async readQuery(conn: DbeaverConnection, sql: string, params: unknown[], limits: QueryLimits): Promise<ResultSet> {
    const started = Date.now();
    const { client, flavor } = await this.connect(conn);
    let broken: Error | undefined;
    try {
      await this.beginWithLimits(client, flavor, conn, limits.timeoutMs, true);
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
    const { client, flavor } = await this.connect(conn);
    let broken: Error | undefined;
    let committed = false;
    try {
      await this.beginWithLimits(client, flavor, conn, limits.timeoutMs, false);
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
    const flavor = await this.flavor(conn);
    let opts = analyze ? "(ANALYZE, BUFFERS, FORMAT TEXT)" : "(FORMAT TEXT)";
    // CockroachDB has its own EXPLAIN options; Redshift has the PostgreSQL 8.0 syntax and no ANALYZE.
    if (flavor === "cockroachdb") opts = analyze ? "ANALYZE" : "";
    if (flavor === "redshift") {
      if (analyze) throw new Error("Redshift has no EXPLAIN ANALYZE; run explain_query without analyze");
      opts = "";
    }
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
    const rs = await this.readQuery(conn, "SELECT current_user, version()", [], { maxRows: 1, timeoutMs });
    return { user: String(rs.rows[0][0]), version: describeVersion(String(rs.rows[0][1])) };
  }

  async close(): Promise<void> {
    const pools = [...this.pools.values()];
    this.pools.clear();
    await Promise.allSettled(pools.map((p) => p.then((e) => e.pool.end())));
    await this.tunnels.close();
  }
}

/** "PostgreSQL 16.4", "CockroachDB v25.4.17", "YugabyteDB 2025.2.7.0 (PostgreSQL 15.12)", "Redshift 1.0.1234". */
export function describeVersion(version: string): string {
  const pgVersion = /^PostgreSQL (\S+)/.exec(version)?.[1] ?? version;
  switch (pgFlavorOf(version)) {
    case "cockroachdb":
      return `CockroachDB ${/v\d+\.\d+\.\d+/.exec(version)?.[0] ?? version}`;
    case "redshift":
      return `Redshift ${/Redshift (\S+)/.exec(version)?.[1] ?? ""}`.trim();
    case "yugabytedb": {
      const [pg, yb] = pgVersion.split(/-YB-/i);
      return `YugabyteDB ${(yb ?? "").replace(/-b\d+$/, "")} (PostgreSQL ${pg})`;
    }
    default:
      return `PostgreSQL ${pgVersion}`;
  }
}

export function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}
