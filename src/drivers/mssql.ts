import { existsSync, readFileSync } from "node:fs";
import type { Connection, ConnectionConfiguration } from "tedious";
import { expandPath, urlProperties, type DbeaverConnection } from "../dbeaver/workspace.js";
import { networkUnsupportedReason, sshHandler, SshTunnels } from "../net/ssh.js";
import { tsqlDialect } from "../sql/tsql.js";
import { MssqlCatalog } from "./mssql-catalog.js";
import type { Column, Driver, QueryLimits, ResultSet } from "./types.js";

type Tedious = typeof import("tedious");

/** The parts of tedious column metadata used here. */
interface ColumnMetadata {
  colName: string;
  type: { name: string };
  dataLength?: number;
}

let tediousModule: Tedious | undefined;
async function loadTedious(): Promise<Tedious> {
  if (!tediousModule) {
    const mod: any = await import("tedious");
    tediousModule = (mod.Connection ? mod : mod.default) as Tedious;
  }
  return tediousModule;
}

/** DBeaver authentication models we can log in with: SQL Server logins. */
const SQL_LOGIN_MODELS = new Set(["native", "sqlserver_database"]);

export function isMssql(conn: DbeaverConnection): boolean {
  if (conn.provider === "sqlserver") return true;
  // The "MS SQL Server (Generic)" provider also holds the Sybase drivers.
  return conn.provider === "mssql" && !/sybase|sypase/i.test(conn.driver);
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

/** "host\instance" -> host and instance. */
export function splitInstance(host: string): { server: string; instance?: string } {
  const i = host.indexOf("\\");
  return i === -1 ? { server: host } : { server: host.slice(0, i), instance: host.slice(i + 1) || undefined };
}

/**
 * Connection options from DBeaver's settings: driver properties as the Microsoft JDBC
 * driver reads them (case-insensitive), the URL's own properties, and the SSL tab.
 */
export function mssqlOptionsFor(conn: DbeaverConnection): ConnectionConfiguration["options"] {
  const props: Record<string, string> = {};
  const add = (src: Record<string, string>) => {
    for (const [k, v] of Object.entries(src)) props[k.toLowerCase()] = v;
  };
  const semi = conn.url?.indexOf(";") ?? -1;
  if (semi !== -1) Object.assign(props, urlProperties(conn.url!.slice(semi + 1), ";"));
  add(conn.driverProperties);
  let handlerEnabled = false;
  for (const [id, h] of Object.entries(conn.handlers)) {
    if (/ssl/i.test(id) && h.enabled) {
      handlerEnabled = true;
      add(h.properties);
    }
  }
  const yes = (v: string | undefined) => /^(true|yes|1)$/i.test(v ?? "");
  // The Microsoft driver encrypts by default since 10.2; jTDS only when asked.
  const jtds = /jtds/i.test(conn.driver) || /^jdbc:jtds:/i.test(conn.url ?? "");
  const enc = (props.encrypt ?? (jtds && props.ssl ? String(props.ssl !== "off") : undefined))?.toLowerCase();
  let encrypt: boolean | string = handlerEnabled || (jtds ? enc === "true" || enc === "require" : true);
  if (enc === "false" || enc === "no" || enc === "optional" || enc === "off") encrypt = handlerEnabled;
  if (enc === "strict") encrypt = "strict";
  const ca = readIfExists(props["ssl.ca.cert"] ?? props.servercertificate);

  const { server, instance } = splitInstance(conn.host ?? "");
  const instanceName = props.instancename ?? instance;
  return {
    // A named instance is found through SQL Server Browser unless a port is given.
    ...(instanceName && !conn.port ? { instanceName } : { port: conn.port ?? 1433 }),
    ...(conn.database && { database: conn.database }),
    encrypt,
    trustServerCertificate: yes(props.trustservercertificate) || yes(props.ssltrustservercertificate),
    ...(props.hostnameincertificate && { serverName: props.hostnameincertificate }),
    ...(ca && { cryptoCredentialsDetails: { ca } }),
    ...(/^readonly$/i.test(props.applicationintent ?? "") && { readOnlyIntent: true }),
    ...(server && { serverHost: server }),
  } as ConnectionConfiguration["options"] & { serverHost?: string };
}

/** Readable type names; tedious reports nullable types as IntN, FloatN... with a byte length. */
function typeName(meta: ColumnMetadata): string {
  const name = meta.type.name;
  const len = meta.dataLength;
  switch (name) {
    case "IntN":
      return { 1: "tinyint", 2: "smallint", 4: "int", 8: "bigint" }[len ?? 4] ?? "int";
    case "FloatN":
      return len === 4 ? "real" : "float";
    case "DateTimeN":
      return len === 4 ? "smalldatetime" : "datetime";
    case "MoneyN":
      return len === 4 ? "smallmoney" : "money";
    case "BitN":
      return "bit";
    case "DecimalN":
      return "decimal";
    case "NumericN":
      return "numeric";
    default:
      return name.toLowerCase();
  }
}

function pad(n: number, width = 2): string {
  return String(n).padStart(width, "0");
}

/**
 * tedious reads date and time types as UTC Dates (useUTC), so their UTC fields are
 * the stored wall-clock values. Show them as written, without a time zone.
 */
function convert(value: unknown, type: string): unknown {
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) return value;
  const date = `${value.getUTCFullYear()}-${pad(value.getUTCMonth() + 1)}-${pad(value.getUTCDate())}`;
  const time = `${pad(value.getUTCHours())}:${pad(value.getUTCMinutes())}:${pad(value.getUTCSeconds())}`;
  const ms = value.getUTCMilliseconds() ? `.${pad(value.getUTCMilliseconds(), 3)}` : "";
  switch (type) {
    case "date":
      return date;
    case "time":
      return `${time}${ms}`;
    case "datetimeoffset":
      return value;
    default:
      return `${date} ${time}${ms}`;
  }
}

/** "DECLARE @p1 bigint = 5, @p2 nvarchar(max) = N'x'; " for parameter values. */
export function declareParams(params: unknown[]): string {
  if (!params.length) return "";
  const vars = params.map((v, i) => {
    const name = `@p${i + 1}`;
    if (v === null || v === undefined) return `${name} nvarchar(max) = NULL`;
    if (typeof v === "boolean") return `${name} bit = ${v ? 1 : 0}`;
    if (typeof v === "number" && Number.isFinite(v)) return `${name} ${Number.isSafeInteger(v) ? "bigint" : "float"} = ${v}`;
    return `${name} nvarchar(max) = N'${String(v).replace(/'/g, "''")}'`;
  });
  return `DECLARE ${vars.join(", ")}; `;
}

function firstKeyword(sql: string): string {
  return /^[\s(]*([A-Za-z_]+)/.exec(sql)?.[1]?.toUpperCase() ?? "";
}

interface RunResult {
  columns: Column[];
  rows: unknown[][];
  extra: boolean;
  rowCount?: number;
  /** Every result set, for EXPLAIN-like output that comes in several. */
  sets: { columns: Column[]; rows: unknown[][] }[];
}

interface Pooled {
  c: Connection;
  closed: boolean;
  idleSince?: number;
}

const IDLE_MS = 60_000;
const MAX_IDLE = 3;

/**
 * Microsoft SQL Server and Azure SQL through tedious. SQL Server has no read-only
 * transaction: reads run in a transaction that is always rolled back, and the SQL
 * guard keeps writes out. Use a login that can only read for real protection.
 */
export class MssqlDriver implements Driver {
  readonly name = "sqlserver";
  readonly dialect = tsqlDialect;
  readonly readOnlyEnforcement = "guard-only";
  readonly defaultPort = 1433;
  readonly missingPasswordHint = "logs in with an empty password";
  readonly catalog = new MssqlCatalog((conn, sql, params, limits) => this.readQuery(conn, sql, params, limits));
  private idle = new Map<string, Pooled[]>();
  private all = new Set<Pooled>();
  private sweeper?: NodeJS.Timeout;
  private tunnels = new SshTunnels();

  accepts(conn: DbeaverConnection): boolean {
    return isMssql(conn);
  }

  unsupportedReason(conn: DbeaverConnection): string | undefined {
    const network = networkUnsupportedReason(conn);
    if (network) return network;
    if (conn.authModel && !SQL_LOGIN_MODELS.has(conn.authModel)) {
      return `authentication '${conn.authModel}' is not supported yet (only SQL Server logins)`;
    }
    const integrated = conn.driverProperties.integratedSecurity ?? conn.providerProperties["@dbeaver-connection-windows-auth@"];
    if (/^true$/i.test(integrated ?? "") || /integratedSecurity=true/i.test(conn.url ?? "")) {
      return "Windows authentication is not supported yet (only SQL Server logins)";
    }
    if (!conn.host) return "connection has no host configured";
    const { instance } = splitInstance(conn.host);
    if (sshHandler(conn) && (instance || conn.driverProperties.instanceName) && !conn.port) {
      return "a named instance needs its port number set when it is reached through an SSH tunnel (SQL Server Browser cannot be tunneled)";
    }
    return undefined;
  }

  private key(conn: DbeaverConnection, mode: "read" | "write"): string {
    return JSON.stringify([conn.project, conn.id, mode, conn.host, conn.port, conn.database, conn.url, conn.user, conn.password, conn.driverProperties, conn.handlers]);
  }

  private async open(conn: DbeaverConnection): Promise<Pooled> {
    const { Connection } = await loadTedious();
    let target = conn;
    let tlsServerName: string | undefined;
    if (sshHandler(conn)) {
      // Through an SSH tunnel: connect to its local end (a named instance needs its port), check the certificate against the real host.
      const routed = await this.tunnels.route({ ...conn, host: splitInstance(conn.host ?? "").server }, this.defaultPort);
      target = { ...conn, host: routed.host, port: routed.port };
      tlsServerName = routed.tlsServerName;
    }
    const { serverHost, ...options } = mssqlOptionsFor(target) as any;
    if (tlsServerName && !options.serverName) options.serverName = tlsServerName;
    const c = new Connection({
      server: serverHost,
      authentication: { type: "default", options: { userName: conn.user ?? "", password: conn.password ?? "" } },
      options: {
        ...options,
        appName: "dbeaver-mcp",
        connectTimeout: 15_000,
        // Each request sets its own; this only covers requests that forget to.
        requestTimeout: 30_000,
        cancelTimeout: 5_000,
        useUTC: true,
        // An error aborts the whole transaction instead of leaving half of it.
        abortTransactionOnError: true,
        enableImplicitTransactions: false,
        rowCollectionOnDone: false,
        rowCollectionOnRequestCompletion: false,
      },
    });
    const p: Pooled = { c, closed: false };
    c.on("end", () => {
      p.closed = true;
      this.all.delete(p);
    });
    // An idle connection dying (server restart, network) must not crash the server.
    c.on("error", () => {
      p.closed = true;
    });
    await new Promise<void>((resolve, reject) => c.connect((err) => (err ? reject(err) : resolve())));
    this.all.add(p);
    return p;
  }

  private async acquire(conn: DbeaverConnection, mode: "read" | "write"): Promise<{ p: Pooled; key: string }> {
    const key = this.key(conn, mode);
    // Drop connections left over from an older version of this connection's settings.
    const prefix = JSON.stringify([conn.project, conn.id, mode]).slice(0, -1);
    for (const [k, list] of this.idle) {
      if (k !== key && k.startsWith(prefix)) {
        for (const p of list) p.c.close();
        this.idle.delete(k);
      }
    }
    const list = this.idle.get(key) ?? [];
    while (list.length) {
      const p = list.pop()!;
      if (!p.closed) return { p, key };
    }
    return { p: await this.open(conn), key };
  }

  /** Back to the pool after sp_reset_connection, so no session state leaks into the next call. */
  private async release(p: Pooled, key: string, broken: boolean): Promise<void> {
    if (broken || p.closed) {
      p.c.close();
      return;
    }
    try {
      await new Promise<void>((resolve, reject) => p.c.reset((err) => (err ? reject(err) : resolve())));
    } catch {
      p.c.close();
      return;
    }
    const list = this.idle.get(key) ?? [];
    if (list.length >= MAX_IDLE) {
      p.c.close();
      return;
    }
    p.idleSince = Date.now();
    list.push(p);
    this.idle.set(key, list);
    this.sweeper ??= setInterval(() => this.sweep(), 10_000).unref();
  }

  private sweep(): void {
    const now = Date.now();
    for (const [k, list] of this.idle) {
      const keep = list.filter((p) => !p.closed && now - (p.idleSince ?? now) < IDLE_MS);
      for (const p of list) if (!keep.includes(p)) p.c.close();
      if (keep.length) this.idle.set(k, keep);
      else this.idle.delete(k);
    }
  }

  /**
   * Runs one batch, keeping at most maxRows + 1 rows of the first result set in memory.
   * Parameters go through sp_executesql as @p1, @p2...
   */
  private async run(c: Connection, sql: string, params: unknown[], maxRows: number, timeoutMs: number): Promise<RunResult> {
    const { Request, TYPES } = await loadTedious();
    return new Promise<RunResult>((resolve, reject) => {
      const sets: RunResult["sets"] = [];
      let current: { columns: Column[]; types: string[]; rows: unknown[][] } | undefined;
      let extra = false;
      let cancelled = false;
      const req = new Request(sql, (err, rowCount) => {
        if (err && !(cancelled && /cancel/i.test(err.message))) return reject(err);
        const first = sets[0] ?? { columns: [], rows: [] };
        resolve({ columns: first.columns, rows: first.rows, extra, rowCount, sets });
      });
      req.setTimeout(timeoutMs);
      req.on("columnMetadata", (cols) => {
        const list = (Array.isArray(cols) ? cols : Object.values(cols)) as unknown as ColumnMetadata[];
        const types = list.map(typeName);
        current = { columns: list.map((m, i) => ({ name: m.colName, type: types[i] })), types, rows: [] };
        sets.push(current);
      });
      req.on("row", (cols) => {
        if (!current) return;
        const list = Array.isArray(cols) ? cols : Object.values(cols);
        if (current.rows.length <= maxRows) {
          current.rows.push(list.map((col: any, i: number) => convert(col.value, current!.types[i])));
        } else if (sets.length === 1 && !cancelled) {
          extra = true;
          cancelled = true;
          c.cancel();
        }
      });
      params.forEach((v, i) => {
        const name = `p${i + 1}`;
        if (v === null || v === undefined) req.addParameter(name, TYPES.NVarChar, null);
        else if (typeof v === "boolean") req.addParameter(name, TYPES.Bit, v);
        else if (typeof v === "number" && Number.isInteger(v)) {
          req.addParameter(name, Math.abs(v) <= 2_147_483_647 ? TYPES.Int : TYPES.BigInt, v);
        } else if (typeof v === "number") req.addParameter(name, TYPES.Float, v);
        else req.addParameter(name, TYPES.NVarChar, String(v));
      });
      if (params.length) c.execSql(req);
      else c.execSqlBatch(req);
    });
  }

  private async exec(c: Connection, sql: string, timeoutMs = 10_000): Promise<RunResult> {
    return this.run(c, sql, [], 1000, timeoutMs);
  }

  /** Session settings for the next statement; rowLimit makes the server stop each SELECT after that many rows. */
  private sessionSettings(limits: QueryLimits, rowLimit?: number): string {
    const lockMs = Math.max(1000, Math.min(limits.timeoutMs, 5000));
    return [
      `SET ROWCOUNT ${rowLimit ?? 0}`,
      `SET LOCK_TIMEOUT ${lockMs}`,
      "SET XACT_ABORT ON",
      "SET IMPLICIT_TRANSACTIONS OFF",
      "SET DEADLOCK_PRIORITY LOW",
      "SET TRANSACTION ISOLATION LEVEL READ COMMITTED",
    ].join("; ");
  }

  async readQuery(conn: DbeaverConnection, sql: string, params: unknown[], limits: QueryLimits): Promise<ResultSet> {
    const started = Date.now();
    const r = await this.inReadTransaction(conn, limits, limits.maxRows + 1, (c) => this.run(c, sql, params, limits.maxRows, limits.timeoutMs));
    return {
      columns: r.columns,
      rows: r.rows.slice(0, limits.maxRows),
      truncated: r.rows.length > limits.maxRows || r.extra,
      command: firstKeyword(sql),
      durationMs: Date.now() - started,
    };
  }

  /** BEGIN TRANSACTION ... body ... ROLLBACK, on a pooled read connection. */
  private async inReadTransaction<T>(conn: DbeaverConnection, limits: QueryLimits, rowLimit: number | undefined, body: (c: Connection) => Promise<T>): Promise<T> {
    const { p, key } = await this.acquire(conn, "read");
    let broken = false;
    try {
      await this.exec(p.c, `${this.sessionSettings(limits, rowLimit)}; BEGIN TRANSACTION`);
      return await body(p.c);
    } catch (err) {
      if ((err as any)?.code === "ETIMEOUT" || p.closed) broken = true;
      throw err;
    } finally {
      if (!broken) {
        try {
          // XACT_ABORT may already have rolled back after an error.
          await this.exec(p.c, "IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION; SET ROWCOUNT 0");
        } catch {
          broken = true;
        }
      }
      // A connection that failed to roll back is closed instead of going back to the pool.
      await this.release(p, key, broken);
    }
  }

  async writeQuery(conn: DbeaverConnection, sql: string, limits: QueryLimits): Promise<ResultSet> {
    const started = Date.now();
    const { p, key } = await this.acquire(conn, "write");
    let broken = false;
    try {
      await this.exec(p.c, `${this.sessionSettings(limits)}; BEGIN TRANSACTION`);
      const r = await this.run(p.c, sql, [], limits.maxRows, limits.timeoutMs);
      await this.exec(p.c, "COMMIT TRANSACTION");
      return {
        columns: r.columns,
        rows: r.rows.slice(0, limits.maxRows),
        truncated: r.rows.length > limits.maxRows || r.extra,
        command: firstKeyword(sql),
        rowsAffected: r.rowCount,
        durationMs: Date.now() - started,
      };
    } catch (err) {
      if ((err as any)?.code === "ETIMEOUT" || p.closed) {
        broken = true;
      } else {
        try {
          await this.exec(p.c, "IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION");
        } catch {
          broken = true;
        }
      }
      throw err;
    } finally {
      await this.release(p, key, broken);
    }
  }

  /**
   * SHOWPLAN_TEXT returns the estimated plan without running the query. STATISTICS
   * PROFILE runs it (in the rolled-back transaction) and adds actual row counts.
   */
  async explain(conn: DbeaverConnection, sql: string, params: unknown[], analyze: boolean, timeoutMs: number): Promise<string> {
    const limits = { maxRows: 2000, timeoutMs };
    return this.inReadTransaction(conn, limits, undefined, async (c) => {
      const option = analyze ? "STATISTICS PROFILE" : "SHOWPLAN_TEXT";
      // SET SHOWPLAN must be alone in its batch.
      await this.exec(c, `SET ${option} ON`);
      let failed = false;
      try {
        // SHOWPLAN shows nothing for sp_executesql, so parameters become variables of the batch.
        const r = await this.run(c, `${declareParams(params)}${sql}`, [], 100_000, timeoutMs);
        const plans = analyze ? r.sets.slice(1) : r.sets;
        const lines: string[] = [];
        for (const set of plans) {
          const text = set.columns.findIndex((col) => col.name === "StmtText");
          if (text === -1) continue;
          const rows = set.columns.findIndex((col) => col.name === "Rows");
          const execs = set.columns.findIndex((col) => col.name === "Executes");
          for (const row of set.rows) {
            const stats = analyze && rows !== -1 ? `[rows=${row[rows]} executes=${row[execs]}] ` : "";
            lines.push(`${stats}${String(row[text]).replace(/\s+$/, "")}`);
          }
        }
        return lines.join("\n");
      } catch (err) {
        failed = true;
        throw err;
      } finally {
        try {
          await this.exec(c, `SET ${option} OFF`);
        } catch (offErr) {
          if (!failed) throw offErr;
        }
      }
    });
  }

  formatError(err: unknown): string {
    const e = err as any;
    const parts = [e?.message || e?.code || String(err)];
    if (e?.number) parts.push(`error ${e.number}${e.state !== undefined ? `, state ${e.state}` : ""}`);
    else if (e?.code && e.code !== parts[0]) parts.push(String(e.code));
    if (e?.code === "ETIMEOUT" || e?.number === 1222) parts.push("the query hit the time limit; narrow it down");
    if (e?.code === "ESOCKET" && /certificate|self[- ]signed/i.test(e?.message ?? "")) {
      parts.push("set trustServerCertificate=true in DBeaver's driver properties if this server uses a self-signed certificate");
    }
    return parts.join(" | ");
  }

  /**
   * Reports the login and server, and whether this login could write: reads are only
   * guarded, so a login without write permissions is what really keeps data safe.
   */
  async probe(conn: DbeaverConnection, timeoutMs: number): Promise<{ user: string; version: string; warning?: string }> {
    const rs = await this.readQuery(
      conn,
      `SELECT SUSER_SNAME(), CAST(SERVERPROPERTY('ProductVersion') AS nvarchar(128)), CAST(SERVERPROPERTY('Edition') AS nvarchar(128)),
              CASE WHEN IS_SRVROLEMEMBER('sysadmin') = 1 OR IS_ROLEMEMBER('db_owner') = 1 OR IS_ROLEMEMBER('db_datawriter') = 1
                     OR IS_ROLEMEMBER('db_ddladmin') = 1
                     OR EXISTS (SELECT 1 FROM sys.fn_my_permissions(NULL, 'DATABASE')
                                WHERE permission_name IN ('INSERT', 'UPDATE', 'DELETE', 'ALTER', 'CONTROL', 'CREATE TABLE'))
                     OR EXISTS (SELECT 1 FROM sys.database_permissions dp
                                WHERE dp.grantee_principal_id = DATABASE_PRINCIPAL_ID() AND dp.state IN ('G', 'W')
                                  AND dp.permission_name IN ('INSERT', 'UPDATE', 'DELETE', 'ALTER', 'CONTROL'))
                   THEN 1 ELSE 0 END`,
      [],
      { maxRows: 1, timeoutMs },
    );
    const [user, version, edition, canWrite] = rs.rows[0];
    return {
      user: String(user),
      version: `SQL Server ${version} (${edition})`,
      ...(canWrite ? {
        warning: "this login can write; SQL Server has no read-only transaction, so only the SQL guard and a rollback protect it. Prefer a login with read permissions only.",
      } : {}),
    };
  }

  async close(): Promise<void> {
    clearInterval(this.sweeper);
    this.sweeper = undefined;
    this.idle.clear();
    for (const p of this.all) p.c.close();
    this.all.clear();
    await this.tunnels.close();
  }
}
