import { createRequire } from "node:module";
import type { DbeaverConnection } from "../dbeaver/workspace.js";
import { networkUnsupportedReason, sshHandler, SshTunnels } from "../net/ssh.js";
import { oracleDialect } from "../sql/oracle.js";
import { OracleCatalog } from "./oracle-catalog.js";
import type { Column, Driver, QueryLimits, ResultSet } from "./types.js";

// node-oracledb has no bundled types; these are the few parts used here.
interface OraConnection {
  callTimeout: number;
  readonly oracleServerVersionString: string;
  execute(sql: string, binds?: unknown[], options?: Record<string, unknown>): Promise<OraResult>;
  rollback(): Promise<void>;
  commit(): Promise<void>;
  close(options?: { drop?: boolean }): Promise<void>;
}
interface OraResult {
  metaData?: { name: string; dbTypeName?: string }[];
  rows?: unknown[][];
  rowsAffected?: number;
}
interface OraPool {
  getConnection(): Promise<OraConnection>;
  close(drainTime?: number): Promise<void>;
}
interface OracleDb {
  createPool(options: Record<string, unknown>): Promise<OraPool>;
  STRING: unknown;
  BUFFER: unknown;
  SYSDBA: number;
  DB_TYPE_NUMBER: unknown;
  DB_TYPE_DATE: unknown;
  DB_TYPE_TIMESTAMP: unknown;
  DB_TYPE_TIMESTAMP_TZ: unknown;
  DB_TYPE_TIMESTAMP_LTZ: unknown;
  DB_TYPE_INTERVAL_DS: unknown;
  DB_TYPE_INTERVAL_YM: unknown;
  DB_TYPE_CLOB: unknown;
  DB_TYPE_NCLOB: unknown;
  DB_TYPE_BLOB: unknown;
}

/** oracledb is an optional dependency: without it, Oracle connections are listed as unusable. */
const missingModule = (() => {
  try {
    createRequire(import.meta.url).resolve("oracledb");
    return undefined;
  } catch {
    return "install the oracledb package to use Oracle connections (npm install oracledb)";
  }
})();

let oracleModule: OracleDb | undefined;
async function loadOracle(): Promise<OracleDb> {
  if (!oracleModule) {
    const mod: any = await import("oracledb");
    oracleModule = (mod.createPool ? mod : mod.default) as OracleDb;
  }
  return oracleModule;
}

export function isOracle(conn: DbeaverConnection): boolean {
  return conn.provider === "oracle" || /^oracle/i.test(conn.driver);
}

/** DBeaver's "Role" setting; anything but a normal login (SYSDBA, SYSOPER...) is refused. */
function logonAs(conn: DbeaverConnection): string | undefined {
  const role =
    conn.authProperties["oracle.logon-as"] ??
    conn.providerProperties["oracle.logon-as"] ??
    conn.providerProperties["@dbeaver-internal-logon@"] ??
    conn.driverProperties.internal_logon;
  return role && !/^normal$/i.test(role) ? role : undefined;
}

/**
 * Where to connect, from DBeaver's three Oracle modes: Basic (host, port and a service
 * name or SID), TNS (an alias from tnsnames.ora) and Custom (a JDBC URL).
 */
export function oracleConnectString(conn: DbeaverConnection): { connectString: string; configDir?: string } {
  const pp = conn.providerProperties;
  const type = (pp["@dbeaver-connection-type@"] ?? "").toUpperCase();
  const descriptor = (host: string, port: number, sid: string) =>
    `(DESCRIPTION=(ADDRESS=(PROTOCOL=TCP)(HOST=${host})(PORT=${port}))(CONNECT_DATA=(SID=${sid})))`;

  if (type === "TNS") {
    const configDir = pp["@dbeaver-tns-path@"] || process.env.TNS_ADMIN || undefined;
    return { connectString: conn.database ?? "", ...(configDir && { configDir }) };
  }
  if (conn.url && (type === "CUSTOM" || conn.urlMode || !conn.host)) {
    const at = /^jdbc:oracle:thin:[^@]*@(.+)$/i.exec(conn.url.trim())?.[1] ?? "";
    // host:port:SID is JDBC-only; Easy Connect needs a descriptor for it.
    const sid = /^([^:/()]+):(\d+):([^:/?]+)$/.exec(at);
    if (sid) return { connectString: descriptor(sid[1], Number(sid[2]), sid[3]) };
    return { connectString: at.replace(/^\/\//, "") };
  }
  const port = conn.port ?? 1521;
  if (/^sid$/i.test(pp["@dbeaver-sid-service@"] ?? "")) {
    return { connectString: descriptor(conn.host ?? "", port, conn.database ?? "") };
  }
  return { connectString: `${conn.host}:${port}/${conn.database ?? ""}` };
}

function firstKeyword(sql: string): string {
  return /^[\s(]*([A-Za-z_]+)/.exec(sql)?.[1]?.toUpperCase() ?? "";
}

/** Oracle has no boolean before 23ai; numbers keep comparisons like ":1 = 1" working everywhere. */
function binds(params: unknown[]): unknown[] {
  return params.map((p) => (typeof p === "boolean" ? (p ? 1 : 0) : p));
}

/** True when the error means the connection cannot be trusted any more (timeout, lost session). */
function isBroken(err: unknown): boolean {
  const msg = String((err as any)?.message ?? "");
  return /^(DPI-1067|DPI-1080|NJS-123|NJS-500|NJS-501|NJS-003)\b|ORA-03113|ORA-03114|ORA-03135|ORA-01012/.test(msg);
}

/**
 * Oracle through node-oracledb in Thin mode (no Instant Client). Reads run in
 * SET TRANSACTION READ ONLY and are rolled back; the database refuses DML there,
 * the guard keeps DDL (which commits implicitly) and autonomous transactions out.
 */
export class OracleDriver implements Driver {
  readonly name = "oracle";
  readonly dialect = oracleDialect;
  readonly readOnlyEnforcement = "transaction";
  readonly defaultPort = 1521;
  readonly missingPasswordHint = "cannot log in without a password";
  readonly catalog = new OracleCatalog((conn, sql, params, limits) => this.readQuery(conn, sql, params, limits));
  private pools = new Map<string, Promise<OraPool>>();
  private tunnels = new SshTunnels();

  accepts(conn: DbeaverConnection): boolean {
    return isOracle(conn);
  }

  unsupportedReason(conn: DbeaverConnection): string | undefined {
    if (missingModule) return missingModule;
    const network = networkUnsupportedReason(conn);
    if (network) return network;
    if (conn.authModel && !/^(native|oracle_native)$/.test(conn.authModel)) {
      return `authentication '${conn.authModel}' is not supported yet (only database logins)`;
    }
    const role = logonAs(conn);
    if (role) return `logs in as ${role}; use a normal database account`;
    const tns = /^tns$/i.test(conn.providerProperties["@dbeaver-connection-type@"] ?? "");
    if (tns ? !conn.database : !conn.host && !conn.url) return "connection has no host or TNS alias configured";
    const custom = /^custom$/i.test(conn.providerProperties["@dbeaver-connection-type@"] ?? "") || conn.urlMode || !conn.host;
    if (sshHandler(conn) && (tns || custom)) {
      return "through an SSH tunnel only host/port connections work (not TNS aliases or custom URLs)";
    }
    return undefined;
  }

  private key(conn: DbeaverConnection, mode: "read" | "write"): string {
    return JSON.stringify([conn.project, conn.id, mode, conn.host, conn.port, conn.database, conn.url, conn.user, conn.password, conn.providerProperties, conn.defaultSchema, conn.handlers]);
  }

  private pool(conn: DbeaverConnection, mode: "read" | "write"): Promise<OraPool> {
    const key = this.key(conn, mode);
    const existing = this.pools.get(key);
    if (existing) return existing;
    // Drop pools left over from an older version of this connection's settings.
    const prefix = JSON.stringify([conn.project, conn.id, mode]).slice(0, -1);
    for (const [k, p] of this.pools) {
      if (k.startsWith(prefix)) {
        void p.then((pool) => pool.close(0)).catch(() => {});
        this.pools.delete(k);
      }
    }
    const created = (async () => {
      const oracledb = await loadOracle();
      const { connectString, configDir } = oracleConnectString(await this.tunnels.route(conn, this.defaultPort));
      // Dates as text the way they are stored, and the schema DBeaver opens by default.
      const session = [
        "NLS_DATE_FORMAT = 'YYYY-MM-DD HH24:MI:SS'",
        "NLS_TIMESTAMP_FORMAT = 'YYYY-MM-DD HH24:MI:SS.FF'",
        "NLS_TIMESTAMP_TZ_FORMAT = 'YYYY-MM-DD HH24:MI:SS.FF TZH:TZM'",
        "NLS_NUMERIC_CHARACTERS = '.,'",
        ...(conn.defaultSchema ? [`CURRENT_SCHEMA = "${conn.defaultSchema.replace(/"/g, "")}"`] : []),
      ];
      return oracledb.createPool({
        user: conn.user,
        password: conn.password,
        connectString,
        ...(configDir && { configDir }),
        poolMin: 0,
        poolMax: 3,
        poolIncrement: 1,
        poolTimeout: 60,
        queueTimeout: 15_000,
        connectTimeout: 15,
        driverName: "dbeaver-mcp",
        sessionCallback: async (c: OraConnection, _tag: string, done: (err?: Error) => void) => {
          try {
            await c.execute(`ALTER SESSION SET ${session.join(" ")}`);
            done();
          } catch (err) {
            done(err as Error);
          }
        },
      });
    })();
    created.catch(() => {
      if (this.pools.get(key) === created) this.pools.delete(key);
    });
    this.pools.set(key, created);
    return created;
  }

  private async fetchOptions(maxRows: number): Promise<Record<string, unknown>> {
    const db = await loadOracle();
    const asString = new Set([db.DB_TYPE_NUMBER, db.DB_TYPE_DATE, db.DB_TYPE_TIMESTAMP, db.DB_TYPE_TIMESTAMP_TZ,
      db.DB_TYPE_TIMESTAMP_LTZ, db.DB_TYPE_INTERVAL_DS, db.DB_TYPE_INTERVAL_YM, db.DB_TYPE_CLOB, db.DB_TYPE_NCLOB]);
    return {
      maxRows,
      fetchArraySize: Math.min(Math.max(maxRows, 1), 500),
      // NUMBER as text keeps every digit, like PostgreSQL's numeric.
      fetchTypeHandler: (meta: { dbType: unknown }) =>
        asString.has(meta.dbType) ? { type: db.STRING } : meta.dbType === db.DB_TYPE_BLOB ? { type: db.BUFFER } : undefined,
    };
  }

  private columns(r: OraResult): Column[] {
    return (r.metaData ?? []).map((m) => ({ name: m.name, type: (m.dbTypeName ?? "?").toLowerCase() }));
  }

  /** Runs body on a pooled read connection inside SET TRANSACTION READ ONLY, then rolls back. */
  private async inReadOnly<T>(conn: DbeaverConnection, timeoutMs: number, body: (c: OraConnection) => Promise<T>, dropAfter = false): Promise<T> {
    const c = await (await this.pool(conn, "read")).getConnection();
    let broken = dropAfter;
    try {
      c.callTimeout = timeoutMs + 1000;
      await c.execute("SET TRANSACTION READ ONLY");
      c.callTimeout = timeoutMs;
      return await body(c);
    } catch (err) {
      if (isBroken(err)) broken = true;
      throw err;
    } finally {
      if (!broken) {
        try {
          c.callTimeout = 5000;
          await c.rollback();
          c.callTimeout = 0;
        } catch {
          broken = true;
        }
      }
      // A connection that timed out or failed to roll back is dropped instead of going back to the pool.
      await (broken ? c.close({ drop: true }) : c.close()).catch(() => {});
    }
  }

  async readQuery(conn: DbeaverConnection, sql: string, params: unknown[], limits: QueryLimits): Promise<ResultSet> {
    const started = Date.now();
    const opts = await this.fetchOptions(limits.maxRows + 1);
    const r = await this.inReadOnly(conn, limits.timeoutMs, (c) => c.execute(sql, binds(params), opts));
    const rows = r.rows ?? [];
    return {
      columns: this.columns(r),
      rows: rows.slice(0, limits.maxRows),
      truncated: rows.length > limits.maxRows,
      command: firstKeyword(sql),
      durationMs: Date.now() - started,
    };
  }

  async writeQuery(conn: DbeaverConnection, sql: string, limits: QueryLimits): Promise<ResultSet> {
    const started = Date.now();
    const c = await (await this.pool(conn, "write")).getConnection();
    let broken = false;
    let committed = false;
    try {
      c.callTimeout = limits.timeoutMs;
      const r = await c.execute(sql, [], await this.fetchOptions(limits.maxRows + 1));
      c.callTimeout = 5000;
      await c.commit();
      committed = true;
      const rows = r.rows ?? [];
      return {
        columns: this.columns(r),
        rows: rows.slice(0, limits.maxRows),
        truncated: rows.length > limits.maxRows,
        command: firstKeyword(sql),
        rowsAffected: r.rowsAffected,
        durationMs: Date.now() - started,
      };
    } catch (err) {
      if (isBroken(err)) broken = true;
      throw err;
    } finally {
      if (!committed && !broken) {
        try {
          await c.rollback();
        } catch {
          broken = true;
        }
      }
      c.callTimeout = 0;
      await (broken ? c.close({ drop: true }) : c.close()).catch(() => {});
    }
  }

  /**
   * analyze=false: EXPLAIN PLAN, which does not run the query but writes the plan to
   * PLAN_TABLE, so it runs in a normal transaction that is rolled back.
   * analyze=true: runs the query read-only with row statistics on, then reads the
   * actual plan with DBMS_XPLAN.DISPLAY_CURSOR (needs SELECT_CATALOG_ROLE or similar).
   */
  async explain(conn: DbeaverConnection, sql: string, params: unknown[], analyze: boolean, timeoutMs: number): Promise<string> {
    const read = (c: OraConnection, q: string, b: unknown[] = []) =>
      c.execute(q, b, { maxRows: 2000 }).then((r) => (r.rows ?? []).map((row) => String(row[0] ?? "")).join("\n"));
    if (!analyze) {
      const c = await (await this.pool(conn, "read")).getConnection();
      let broken = false;
      try {
        c.callTimeout = timeoutMs;
        const id = `mcp${Date.now().toString(36)}`;
        // The values are not used for the estimate, but every placeholder needs one.
        await c.execute(`EXPLAIN PLAN SET STATEMENT_ID = '${id}' FOR ${sql}`, binds(params));
        return await read(c, "SELECT plan_table_output FROM TABLE(DBMS_XPLAN.DISPLAY('PLAN_TABLE', :1, 'TYPICAL'))", [id]);
      } catch (err) {
        if (isBroken(err)) broken = true;
        throw err;
      } finally {
        if (!broken) await c.rollback().catch(() => (broken = true));
        c.callTimeout = 0;
        await (broken ? c.close({ drop: true }) : c.close()).catch(() => {});
      }
    }
    // The session keeps STATISTICS_LEVEL = ALL, so the connection is dropped afterwards.
    return this.inReadOnly(
      conn,
      timeoutMs,
      async (c) => {
        await c.execute("ALTER SESSION SET STATISTICS_LEVEL = ALL");
        await c.execute(sql, binds(params), await this.fetchOptions(100_000));
        try {
          return await read(c, "SELECT plan_table_output FROM TABLE(DBMS_XPLAN.DISPLAY_CURSOR(NULL, NULL, 'ALLSTATS LAST'))");
        } catch (err) {
          if (/ORA-00942|ORA-01031/.test(String((err as Error).message))) {
            throw new Error("analyze=true needs SELECT_CATALOG_ROLE (to read V$SQL_PLAN); use analyze=false for the estimated plan");
          }
          throw err;
        }
      },
      true,
    );
  }

  formatError(err: unknown): string {
    const e = err as any;
    const msg = String(e?.message ?? err).replace(/\nHelp: https?:\S+/g, "").trim();
    const parts = [msg];
    if (/ORA-01456/.test(msg)) parts.push("this server is read-only; writes are not allowed");
    if (/^(DPI-1067|NJS-123)\b|ORA-01013/.test(msg)) parts.push("the query hit the time limit; narrow it down");
    if (/ORA-00942/.test(msg)) parts.push("unquoted names are stored in UPPERCASE; check the schema and use list_tables");
    if (/NJS-116|NJS-533/.test(msg)) {
      parts.push("Thin mode cannot use this server's password verifier or network encryption; ask the DBA, or see node-oracledb's Thick mode");
    }
    return parts.join(" | ");
  }

  async probe(conn: DbeaverConnection, timeoutMs: number): Promise<{ user: string; version: string }> {
    return this.inReadOnly(conn, timeoutMs, async (c) => {
      const r = await c.execute("SELECT USER FROM dual");
      return { user: String(r.rows?.[0]?.[0]), version: `Oracle ${c.oracleServerVersionString}` };
    });
  }

  async close(): Promise<void> {
    const pools = [...this.pools.values()];
    this.pools.clear();
    await Promise.allSettled(pools.map(async (p) => (await p).close(0)));
    await this.tunnels.close();
  }
}
