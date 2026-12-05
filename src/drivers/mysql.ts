import { existsSync, readFileSync } from "node:fs";
import { createConnection } from "node:net";
import type { FieldPacket, Pool, PoolConnection, ResultSetHeader, SslOptions } from "mysql2/promise";
import { expandPath, tlsProperties, type DbeaverConnection } from "../dbeaver/workspace.js";
import { networkUnsupportedReason, SshTunnels } from "../net/ssh.js";
import { mysqlDialect } from "../sql/mysql.js";
import { MysqlCatalog } from "./mysql-catalog.js";
import type { Column, Driver, QueryLimits, ResultSet } from "./types.js";

type Flavor = "mysql" | "mariadb";

/** MySQL protocol type ids -> readable names. Blob ids become "text" for non-binary character sets. */
const TYPE_NAMES: Record<number, string> = {
  0: "decimal", 1: "tinyint", 2: "smallint", 3: "int", 4: "float", 5: "double", 6: "null", 7: "timestamp",
  8: "bigint", 9: "mediumint", 10: "date", 11: "time", 12: "datetime", 13: "year", 14: "date", 15: "varchar",
  16: "bit", 245: "json", 246: "decimal", 247: "enum", 248: "set", 249: "blob", 250: "blob", 251: "blob",
  252: "blob", 253: "varchar", 254: "char", 255: "geometry",
};
const BINARY_CHARSET = 63;

export function isMysql(conn: DbeaverConnection): boolean {
  return conn.provider === "mysql" || conn.provider === "mariadb" || /^(mysql|maria)/i.test(conn.driver);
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

/**
 * Maps DBeaver's MySQL SSL settings (driver properties like Connector/J's sslMode,
 * or the SSL tab) to mysql2. Connector/J defaults to PREFERRED: try TLS, fall back to plain.
 */
/** mysql2 checks the host name only when asked to. */
type MysqlSsl = SslOptions & { verifyIdentity?: boolean };

export function mysqlSslFor(conn: DbeaverConnection): { ssl?: MysqlSsl; fallbackToPlain: boolean } {
  const { props, handlerEnabled } = tlsProperties(conn);
  const pick = (...keys: string[]) => keys.map((k) => props[k.toLowerCase()]).find((v) => v !== undefined);
  let mode = pick("sslMode")?.toUpperCase();
  if (!mode) {
    const use = pick("useSSL", "ssl.require", "requireSSL");
    if (use === "false" && !handlerEnabled) mode = "DISABLED";
    else if (handlerEnabled || use === "true") {
      const verify = pick("verifyServerCertificate", "ssl.verify.server") === "true";
      mode = verify ? "VERIFY_CA" : "REQUIRED";
    } else mode = "PREFERRED";
  }
  if (mode === "DISABLED") return { fallbackToPlain: false };
  const ca = readIfExists(pick("ssl.ca.cert", "serverSslCert", "trustCertificateKeyStoreUrl"));
  const cert = readIfExists(pick("ssl.client.cert"));
  const key = readIfExists(pick("ssl.client.key"));
  const base: MysqlSsl = { ...(ca && { ca }), ...(cert && { cert }), ...(key && { key }) };
  switch (mode) {
    case "VERIFY_IDENTITY":
      return { ssl: { ...base, rejectUnauthorized: true, verifyIdentity: true }, fallbackToPlain: false };
    case "VERIFY_CA":
      return { ssl: { ...base, rejectUnauthorized: true }, fallbackToPlain: false };
    case "PREFERRED":
      return { ssl: { ...base, rejectUnauthorized: false }, fallbackToPlain: true };
    default: // REQUIRED
      return { ssl: { ...base, rejectUnauthorized: false }, fallbackToPlain: false };
  }
}

function columnsOf(fields: FieldPacket[] | undefined): Column[] {
  return (fields ?? []).map((f) => {
    const id = f.columnType ?? -1;
    let type = TYPE_NAMES[id] ?? `type:${id}`;
    if (type === "blob" && f.characterSet !== BINARY_CHARSET) type = "text";
    if ((type === "varchar" || type === "char") && f.characterSet === BINARY_CHARSET) type = type === "char" ? "binary" : "varbinary";
    return { name: f.name, type };
  });
}

function firstKeyword(sql: string): string {
  return /^[\s(]*([A-Za-z_]+)/.exec(sql)?.[1]?.toUpperCase() ?? "";
}

class QueryTimeout extends Error {
  readonly code = "CLIENT_TIMEOUT";
}

/** Bound on the server version query run on a pool's first connection. */
const VERSION_TIMEOUT_MS = 15_000;

interface PoolEntry {
  pool: Pool;
  flavor?: Flavor;
}

let mysqlModule: typeof import("mysql2/promise") | undefined;
async function loadMysql(): Promise<typeof import("mysql2/promise")> {
  if (!mysqlModule) {
    const mod: any = await import("mysql2/promise");
    mysqlModule = (mod.createPool ? mod : mod.default) as typeof import("mysql2/promise");
  }
  return mysqlModule;
}

/** MySQL and MariaDB through mysql2. Reads run in a read-only session and transaction, always rolled back. */
export class MysqlDriver implements Driver {
  readonly name = "mysql";
  readonly dialect = mysqlDialect;
  // Session-level READ ONLY also covers statements that commit implicitly (DDL).
  readonly readOnlyEnforcement = "database";
  readonly defaultPort = 3306;
  readonly missingPasswordHint = "logs in without a password";
  readonly catalog = new MysqlCatalog(
    (conn, sql, params, limits) => this.readQuery(conn, sql, params, limits),
    (conn) => this.flavor(conn),
  );
  private pools = new Map<string, Promise<PoolEntry>>();
  private plainFallback = new Set<string>();
  private tunnels = new SshTunnels();

  accepts(conn: DbeaverConnection): boolean {
    return isMysql(conn);
  }

  unsupportedReason(conn: DbeaverConnection): string | undefined {
    const network = networkUnsupportedReason(conn);
    if (network) return network;
    if (!conn.host) return "connection has no host configured";
    return undefined;
  }

  private key(conn: DbeaverConnection, mode: "read" | "write"): string {
    return JSON.stringify([conn.project, conn.id, mode, conn.host, conn.port, conn.database, conn.user, conn.password, conn.driverProperties, conn.handlers, conn.url]);
  }

  /** The pool for a connection. The promise is cached at once, so concurrent first calls share one pool. */
  private entry(conn: DbeaverConnection, mode: "read" | "write"): Promise<PoolEntry> {
    const key = this.key(conn, mode);
    const existing = this.pools.get(key);
    if (existing) return existing;
    // Drop pools left over from an older version of this connection's settings.
    const prefix = JSON.stringify([conn.project, conn.id, mode]).slice(0, -1);
    for (const [k, p] of this.pools) {
      if (k.startsWith(prefix)) {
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
    const mysql = await loadMysql();
    const { ssl } = mysqlSslFor(conn);
    const target = await this.tunnels.route(conn, this.defaultPort);
    // mysql2 derives SNI and checkServerIdentity from config.host, so through an SSH tunnel we keep
    // config.host as the real database hostname and dial the local tunnel port via a custom stream factory.
    const transport = target.tlsServerName
      ? {
          host: target.tlsServerName,
          port: conn.port ?? 3306,
          stream: () => {
            const sock = createConnection(target.port ?? 3306, target.host!);
            sock.setNoDelay(true);
            return sock;
          },
        }
      : {
          host: target.host,
          port: target.port ?? 3306,
        };
    const pool = mysql.createPool({
      ...transport,
      user: conn.user,
      password: conn.password,
      database: conn.database ?? conn.defaultSchema,
      ssl: this.plainFallback.has(key) ? undefined : ssl,
      connectionLimit: 3,
      maxIdle: 3,
      idleTimeout: 60_000,
      connectTimeout: 15_000,
      // Never: one statement per call is the whole safety model.
      multipleStatements: false,
      supportBigNumbers: true,
      bigNumberStrings: true,
      // Dates as the server sends them, without time zone conversion.
      dateStrings: true,
      charset: "utf8mb4",
      connectAttributes: { program_name: "dbeaver-mcp" },
    });
    // An idle connection dying (server restart, network) must not crash the server.
    (pool as any).pool?.on?.("error", () => {});
    return { pool };
  }

  private async connect(conn: DbeaverConnection, mode: "read" | "write"): Promise<{ c: PoolConnection; entry: PoolEntry }> {
    const key = this.key(conn, mode);
    const pending = this.entry(conn, mode);
    let entry = await pending;
    let c: PoolConnection;
    try {
      c = await entry.pool.getConnection();
    } catch (err) {
      const { fallbackToPlain } = mysqlSslFor(conn);
      if (fallbackToPlain && !this.plainFallback.has(key) && /ssl|secure connection|tls/i.test(String((err as Error).message))) {
        // sslMode=PREFERRED: the server has no TLS, retry in plain text like Connector/J does.
        this.plainFallback.add(key);
        if (this.pools.get(key) === pending) this.pools.delete(key);
        void entry.pool.end().catch(() => {});
        entry = await this.entry(conn, mode);
        c = await entry.pool.getConnection();
      } else throw err;
    }
    if (!entry.flavor) {
      try {
        const [rows] = await c.query({ sql: "SELECT VERSION()", rowsAsArray: true, timeout: VERSION_TIMEOUT_MS });
        entry.flavor = /mariadb/i.test(String((rows as unknown[][])[0]?.[0])) ? "mariadb" : "mysql";
      } catch (err) {
        // The connection is in an unknown state: never hand it back to the pool.
        c.destroy();
        throw err;
      }
    }
    return { c, entry };
  }

  /** "mysql" or "mariadb", detected from the server version on first use. */
  async flavor(conn: DbeaverConnection): Promise<Flavor> {
    const existing = this.pools.get(this.key(conn, "read"));
    if (existing) {
      const entry = await existing;
      if (entry.flavor) return entry.flavor;
    }
    const { c, entry } = await this.connect(conn, "read");
    c.release();
    return entry.flavor!;
  }

  /** Session limits for the next statement. MariaDB names the timeout differently and counts in seconds. */
  private sessionSettings(flavor: Flavor, limits: QueryLimits, readOnly: boolean, selectLimit?: number): string {
    const lockSeconds = Math.max(1, Math.min(Math.ceil(limits.timeoutMs / 1000), 5));
    const parts = [
      readOnly ? (flavor === "mariadb" ? "tx_read_only = 1" : "transaction_read_only = 1") : undefined,
      selectLimit ? `sql_select_limit = ${selectLimit}` : "sql_select_limit = DEFAULT",
      flavor === "mariadb"
        ? `max_statement_time = ${(limits.timeoutMs / 1000).toFixed(3)}`
        : `max_execution_time = ${Math.floor(limits.timeoutMs)}`,
      `lock_wait_timeout = ${lockSeconds}`,
      `innodb_lock_wait_timeout = ${lockSeconds}`,
    ];
    return `SET SESSION ${parts.filter(Boolean).join(", ")}`;
  }

  /**
   * Runs one statement, keeping at most maxRows + 1 rows in memory. A client-side timer
   * backs up the server's time limit, which MySQL only applies to SELECT.
   */
  private run(c: PoolConnection, sql: string, params: unknown[], maxRows: number, timeoutMs: number) {
    return new Promise<{ fields: FieldPacket[]; rows: unknown[][]; header?: ResultSetHeader; extra: boolean }>((resolve, reject) => {
      const rows: unknown[][] = [];
      let fields: FieldPacket[] = [];
      let header: ResultSetHeader | undefined;
      let extra = false;
      let done = false;
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        c.destroy();
        reject(new QueryTimeout("query cancelled: it ran longer than the time limit"));
      }, timeoutMs + 2000);
      const q = (c as any).connection.query({ sql, values: params, rowsAsArray: true });
      q.on("fields", (f: FieldPacket[]) => {
        if (!fields.length) fields = f;
      });
      q.on("result", (r: unknown) => {
        if (Array.isArray(r)) {
          if (rows.length <= maxRows) rows.push(r);
          else extra = true;
        } else header = r as ResultSetHeader;
      });
      q.on("error", (e: Error) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        reject(e);
      });
      q.on("end", () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve({ fields, rows, header, extra });
      });
    });
  }

  async readQuery(conn: DbeaverConnection, sql: string, params: unknown[], limits: QueryLimits): Promise<ResultSet> {
    return this.read(conn, sql, params, limits, true);
  }

  /** capSelect: let the server stop after maxRows + 1 rows (off for EXPLAIN, where it would show up in the plan). */
  private async read(conn: DbeaverConnection, sql: string, params: unknown[], limits: QueryLimits, capSelect: boolean): Promise<ResultSet> {
    const started = Date.now();
    const { c, entry } = await this.connect(conn, "read");
    let broken = false;
    try {
      await c.query(this.sessionSettings(entry.flavor!, limits, true, capSelect ? limits.maxRows + 1 : undefined));
      await c.query("START TRANSACTION READ ONLY");
      const r = await this.run(c, sql, params, limits.maxRows, limits.timeoutMs);
      const truncated = r.rows.length > limits.maxRows || r.extra;
      return {
        columns: columnsOf(r.fields),
        rows: r.rows.slice(0, limits.maxRows),
        truncated,
        command: firstKeyword(sql),
        durationMs: Date.now() - started,
      };
    } catch (err) {
      if (err instanceof QueryTimeout) broken = true;
      throw err;
    } finally {
      if (!broken) {
        try {
          await c.query("ROLLBACK");
        } catch {
          broken = true;
        }
      }
      // A connection that failed to roll back is destroyed instead of going back to the pool.
      if (broken) c.destroy();
      else c.release();
    }
  }

  async writeQuery(conn: DbeaverConnection, sql: string, limits: QueryLimits): Promise<ResultSet> {
    const started = Date.now();
    const { c, entry } = await this.connect(conn, "write");
    let broken = false;
    let committed = false;
    try {
      await c.query(this.sessionSettings(entry.flavor!, limits, false));
      await c.query("START TRANSACTION");
      const r = await this.run(c, sql, [], limits.maxRows, limits.timeoutMs);
      await c.query("COMMIT");
      committed = true;
      return {
        columns: columnsOf(r.fields),
        rows: r.rows.slice(0, limits.maxRows),
        truncated: r.rows.length > limits.maxRows || r.extra,
        command: firstKeyword(sql),
        rowsAffected: r.header?.affectedRows,
        durationMs: Date.now() - started,
      };
    } catch (err) {
      if (err instanceof QueryTimeout) broken = true;
      throw err;
    } finally {
      if (!committed && !broken) {
        try {
          await c.query("ROLLBACK");
        } catch {
          broken = true;
        }
      }
      if (broken) c.destroy();
      else c.release();
    }
  }

  async explain(conn: DbeaverConnection, sql: string, params: unknown[], analyze: boolean, timeoutMs: number): Promise<string> {
    const flavor = await this.flavor(conn);
    const prefix =
      flavor === "mariadb" ? (analyze ? "ANALYZE FORMAT=JSON" : "EXPLAIN FORMAT=JSON") : analyze ? "EXPLAIN ANALYZE" : "EXPLAIN FORMAT=TREE";
    const rs = await this.read(conn, `${prefix} ${sql}`, params, { maxRows: 2000, timeoutMs }, false);
    return rs.rows.map((r) => String(r[0])).join("\n");
  }

  formatError(err: unknown): string {
    const e = err as any;
    const parts = [e?.sqlMessage || e?.message || e?.code || String(err)];
    if (e?.code && e?.sqlState) parts.push(`${e.code} (SQLSTATE ${e.sqlState})`);
    else if (e?.code && e.code !== parts[0]) parts.push(String(e.code));
    // 1792: read-only transaction; 1290/1836: server or session is read-only.
    if ([1792, 1290, 1836].includes(e?.errno)) parts.push("this server is read-only; writes are not allowed");
    // 3024: MySQL max_execution_time; 1969: MariaDB max_statement_time.
    if ([3024, 1969].includes(e?.errno) || e?.code === "CLIENT_TIMEOUT") {
      parts.push("the query hit the time limit; narrow it down");
    }
    return parts.join(" | ");
  }

  async probe(conn: DbeaverConnection, timeoutMs: number): Promise<{ user: string; version: string }> {
    const rs = await this.readQuery(conn, "SELECT CURRENT_USER(), VERSION()", [], { maxRows: 1, timeoutMs });
    const raw = String(rs.rows[0][1]);
    const version = /mariadb/i.test(raw) ? `MariaDB ${raw.split("-")[0]}` : `MySQL ${raw}`;
    return { user: String(rs.rows[0][0]), version };
  }

  async close(): Promise<void> {
    const pools = [...this.pools.values()];
    this.pools.clear();
    await Promise.allSettled(pools.map((p) => p.then((e) => e.pool.end())));
    await this.tunnels.close();
  }
}
