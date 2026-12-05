import { existsSync, readFileSync } from "node:fs";
import { Agent as HttpsAgent } from "node:https";
import type { ClickHouseClient, ClickHouseSettings } from "@clickhouse/client";
import { expandPath, tlsProperties, type DbeaverConnection } from "../dbeaver/workspace.js";
import { networkUnsupportedReason, SshTunnels } from "../net/ssh.js";
import { clickhouseDialect } from "../sql/clickhouse.js";
import { normalizeSql } from "../sql/guard.js";
import { ClickhouseCatalog } from "./clickhouse-catalog.js";
import type { Column, Driver, QueryLimits, ResultSet } from "./types.js";

type ClickhouseModule = typeof import("@clickhouse/client");

let clickhouseModule: ClickhouseModule | undefined;
async function loadClickhouse(): Promise<ClickhouseModule> {
  if (!clickhouseModule) {
    const mod: any = await import("@clickhouse/client");
    clickhouseModule = (mod.createClient ? mod : mod.default) as ClickhouseModule;
  }
  return clickhouseModule;
}

export function isClickhouse(conn: DbeaverConnection): boolean {
  return conn.provider === "clickhouse" || /clickhouse/i.test(conn.driver);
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

/** HTTPS settings from DBeaver: the JDBC driver's ssl / sslmode / sslrootcert properties or the SSL tab. */
export function clickhouseTlsFor(conn: DbeaverConnection): { https: boolean; verify: boolean; ca?: string } {
  const { props, handlerEnabled } = tlsProperties(conn);
  const https = handlerEnabled || /^true$/i.test(props.ssl ?? "") || /^jdbc:(clickhouse|ch):https:/i.test(conn.url ?? "");
  // The JDBC driver's sslmode: "strict" (the default) checks the certificate, "none" does not.
  const verify = !/^none$/i.test(props.sslmode ?? props["ssl.mode"] ?? "");
  const ca = readIfExists(props.sslrootcert ?? props["ssl.ca.cert"]);
  return { https, verify, ...(ca && { ca }) };
}

/** Positional parameters become ClickHouse query parameters p1, p2... used as {p1:Type}. */
function queryParams(params: unknown[]): Record<string, unknown> {
  return Object.fromEntries(params.map((v, i) => [`p${i + 1}`, v]));
}

function firstKeyword(sql: string): string {
  return /^[\s(]*([A-Za-z_]+)/.exec(sql)?.[1]?.toUpperCase() ?? "";
}

class QueryTimeout extends Error {
  readonly code = "CLIENT_TIMEOUT";
}

/** True when a ClickHouse query ends with a FORMAT <name> clause (not a table/column named "format"). */
export function hasFormatClause(sql: string): boolean {
  // Mask quoted identifiers so `SELECT * FROM \`format\` f` is never confused with a FORMAT clause.
  const norm = normalizeSql(sql, clickhouseDialect, true).trim();
  const m = /(?:^|[\s)])format\s+[a-z][a-z0-9_]*$/i.exec(norm);
  if (!m) return false;
  const before = norm.slice(0, m.index).trimEnd();
  // Unquoted table named `format` with an alias ("FROM format f", "JOIN format f", "db.format f", ", format f").
  if (/(?:^|[\s(])(?:from|join|table|as)$|[.,]$/i.test(before)) return false;
  return true;
}

/** Statements that return rows; everything else is sent as a command. */
const ROW_STATEMENTS = new Set(["SELECT", "WITH", "SHOW", "DESCRIBE", "DESC", "EXPLAIN", "EXISTS", "VALUES"]);

/**
 * ClickHouse over HTTP with @clickhouse/client. Reads are sent with readonly=1, so the
 * server refuses anything that is not a read, including changing settings.
 */
export class ClickhouseDriver implements Driver {
  readonly name = "clickhouse";
  readonly dialect = clickhouseDialect;
  readonly readOnlyEnforcement = "database";
  readonly defaultPort = 8123;
  readonly missingPasswordHint = "logs in without a password";
  readonly catalog = new ClickhouseCatalog((conn, sql, params, limits) => this.readQuery(conn, sql, params, limits));
  private clients = new Map<string, Promise<ClickHouseClient>>();
  /** Users whose profile is already read-only: the server refuses any setting, so none are sent. */
  private settingsLocked = new Set<string>();
  private tunnels = new SshTunnels();

  accepts(conn: DbeaverConnection): boolean {
    return isClickhouse(conn);
  }

  unsupportedReason(conn: DbeaverConnection): string | undefined {
    const network = networkUnsupportedReason(conn);
    if (network) return network;
    if (!conn.host) return "connection has no host configured";
    if (conn.port === 9000 || conn.port === 9440) {
      return `port ${conn.port} is ClickHouse's native protocol; this server uses the HTTP interface (8123, or 8443 with TLS)`;
    }
    return undefined;
  }

  private key(conn: DbeaverConnection): string {
    return JSON.stringify([conn.project, conn.id, conn.host, conn.port, conn.database, conn.url, conn.user, conn.password, conn.driverProperties, conn.handlers]);
  }

  private client(conn: DbeaverConnection): Promise<ClickHouseClient> {
    const key = this.key(conn);
    const existing = this.clients.get(key);
    if (existing) return existing;
    // Drop clients left over from an older version of this connection's settings.
    const prefix = JSON.stringify([conn.project, conn.id]).slice(0, -1);
    for (const [k, c] of this.clients) {
      if (k.startsWith(prefix)) {
        void c.then((client) => client.close()).catch(() => {});
        this.clients.delete(k);
      }
    }
    const created = (async () => {
      const { createClient } = await loadClickhouse();
      const tls = clickhouseTlsFor(conn);
      const target = await this.tunnels.route(conn, this.defaultPort);
      const host = target.host!.includes(":") ? `[${target.host}]` : target.host;
      return createClient({
        url: `${tls.https ? "https" : "http"}://${host}:${target.port ?? this.defaultPort}`,
        username: conn.user ?? "default",
        password: conn.password ?? "",
        database: conn.database ?? conn.defaultSchema ?? "default",
        application: "dbeaver-mcp",
        // Errors reach the model through formatError; stderr stays quiet.
        log: { level: 127 },
        request_timeout: 300_000,
        max_open_connections: 3,
        keep_alive: { enabled: true, idle_socket_ttl: 2_500 },
        // Our own agent, so the certificate is checked against the real host also through a tunnel.
        ...(tls.https && {
          http_agent: new HttpsAgent({
            keepAlive: true,
            maxSockets: 3,
            rejectUnauthorized: tls.verify,
            ...(tls.ca && { ca: tls.ca }),
            ...(target.tlsServerName && { servername: target.tlsServerName }),
          }),
          set_basic_auth_header: true,
        }),
      });
    })();
    created.catch(() => {
      if (this.clients.get(key) === created) this.clients.delete(key);
    });
    this.clients.set(key, created);
    return created;
  }

  /** Limits for one request. readonly=1 refuses writes and any SETTINGS clause in the query. */
  private settings(conn: DbeaverConnection, limits: QueryLimits, readOnly: boolean, capRows: boolean): ClickHouseSettings {
    if (readOnly && this.settingsLocked.has(this.key(conn))) return {};
    return {
      max_execution_time: Number((limits.timeoutMs / 1000).toFixed(3)),
      timeout_overflow_mode: "throw",
      ...(capRows && { max_result_rows: String(limits.maxRows + 1), result_overflow_mode: "break" }),
      // Every digit of 64-bit integers and decimals, as text.
      output_format_json_quote_64bit_integers: 1,
      output_format_json_quote_decimals: 1,
      ...(readOnly ? { readonly: "1" } : { mutations_sync: "2" }),
    } as ClickHouseSettings;
  }

  /** Runs body with an abort signal that fires a little after the server's own time limit. */
  private async timed<T>(timeoutMs: number, body: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const abort = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      abort.abort();
    }, timeoutMs + 2000);
    try {
      return await body(abort.signal);
    } catch (err) {
      if (timedOut) throw new QueryTimeout("query cancelled: it ran longer than the time limit");
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Streams at most maxRows + 1 rows; the first two lines of the format are names and types. */
  private async select(
    conn: DbeaverConnection,
    sql: string,
    params: unknown[],
    limits: QueryLimits,
    readOnly: boolean,
    capRows = true,
  ): Promise<{ columns: Column[]; rows: unknown[][] }> {
    const client = await this.client(conn);
    return this.timed(limits.timeoutMs, async (abort_signal) => {
      const rs = await client.query({
        query: sql,
        format: "JSONCompactEachRowWithNamesAndTypes",
        query_params: queryParams(params),
        clickhouse_settings: this.settings(conn, limits, readOnly, capRows),
        abort_signal,
      });
      const header: unknown[][] = [];
      const rows: unknown[][] = [];
      const stream = rs.stream();
      try {
        for await (const batch of stream) {
          for (const row of batch as { json(): unknown }[]) {
            const values = row.json() as unknown[];
            if (header.length < 2) header.push(values);
            else rows.push(values);
          }
          if (rows.length > limits.maxRows) break;
        }
      } finally {
        rs.close();
      }
      const [names = [], types = []] = header;
      return { columns: names.map((n, i) => ({ name: String(n), type: String(types[i] ?? "?") })), rows };
    });
  }

  /** On a user whose profile is read-only, the server refuses every setting; retry without them. */
  private async withSettingsFallback<T>(conn: DbeaverConnection, run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (err) {
      const key = this.key(conn);
      if (!this.settingsLocked.has(key) && /Cannot modify '[^']+' setting in readonly mode/i.test(String((err as Error).message))) {
        this.settingsLocked.add(key);
        return run();
      }
      throw err;
    }
  }

  async readQuery(conn: DbeaverConnection, sql: string, params: unknown[], limits: QueryLimits): Promise<ResultSet> {
    const started = Date.now();
    const { columns, rows } = await this.withSettingsFallback(conn, () => this.select(conn, sql, params, limits, true));
    return {
      columns,
      rows: rows.slice(0, limits.maxRows),
      truncated: rows.length > limits.maxRows,
      command: firstKeyword(sql),
      durationMs: Date.now() - started,
    };
  }

  async writeQuery(conn: DbeaverConnection, sql: string, limits: QueryLimits): Promise<ResultSet> {
    const started = Date.now();
    const command = firstKeyword(sql);
    if (ROW_STATEMENTS.has(command)) {
      const { columns, rows } = await this.select(conn, sql, [], limits, false, false);
      return { columns, rows: rows.slice(0, limits.maxRows), truncated: rows.length > limits.maxRows, command, durationMs: Date.now() - started };
    }
    const client = await this.client(conn);
    // ClickHouse has no transactions: a write is applied as soon as it runs. mutations_sync waits for ALTER UPDATE/DELETE.
    const r = await this.timed(limits.timeoutMs, (abort_signal) =>
      client.command({ query: sql, clickhouse_settings: { ...this.settings(conn, limits, false, false), wait_end_of_query: 1 }, abort_signal }),
    );
    const written = Number(r.summary?.written_rows ?? 0);
    return {
      columns: [],
      rows: [],
      truncated: false,
      command,
      ...(written > 0 && { rowsAffected: written }),
      durationMs: Date.now() - started,
    };
  }

  /**
   * analyze=false: EXPLAIN with index usage. analyze=true: the same plan, then the query
   * is run read-only (results discarded) and the server's statistics are added.
   */
  async explain(conn: DbeaverConnection, sql: string, params: unknown[], analyze: boolean, timeoutMs: number): Promise<string> {
    if (analyze && hasFormatClause(sql)) {
      throw new Error("Omit the FORMAT clause when using explain_query with analyze=true.");
    }
    const limits = { maxRows: 5000, timeoutMs };
    const plan = await this.withSettingsFallback(conn, () =>
      this.select(conn, `EXPLAIN ${analyze ? "actions = 1, " : ""}indexes = 1 ${sql}`, params, limits, true),
    );
    const text = plan.rows.map((r) => String(r[0])).join("\n");
    if (!analyze) return text;
    const client = await this.client(conn);
    const key = this.key(conn);
    const r = await this.withSettingsFallback(conn, () =>
      this.timed(timeoutMs, async (abort_signal) => {
        const res = await client.exec({
          query: `${sql}\nFORMAT Null`,
          query_params: queryParams(params),
          clickhouse_settings: this.settingsLocked.has(key)
            ? {}
            : { ...this.settings(conn, { maxRows: 0, timeoutMs }, true, false), wait_end_of_query: 1 },
          abort_signal,
        });
        for await (const _ of res.stream) {
          // FORMAT Null sends nothing; drain the response anyway.
        }
        return res;
      }),
    );
    const s = r.summary;
    if (!s) return text;
    const ms = Math.round(Number(s.elapsed_ns ?? 0) / 1e6);
    const stats = [
      `read ${s.read_rows} rows (${s.read_bytes} bytes)`,
      `returned ${s.result_rows} rows`,
      `in ${ms} ms`,
      ...(s.memory_usage ? [`peak memory ${s.memory_usage} bytes`] : []),
    ];
    return `${text}\n\nExecuted: ${stats.join(", ")}`;
  }

  formatError(err: unknown): string {
    const e = err as any;
    // "Code: 159. DB::Exception: Timeout exceeded: ... (TIMEOUT_EXCEEDED) (version 26.3.1.1 (official build))"
    const message = String(e?.message ?? err)
      .replace(/^Code: \d+\. DB::Exception: /, "")
      .replace(/\s*\(version [^)]*\)+\s*$/, "")
      .trim();
    const parts = [message];
    if (e?.code && e.code !== "CLIENT_TIMEOUT") parts.push(`code ${e.code}${e.type ? ` ${e.type}` : ""}`);
    if (e?.type === "READONLY" || e?.code === "164") parts.push("this server is read-only; writes are not allowed");
    if (e?.type === "TIMEOUT_EXCEEDED" || e?.code === "159" || e?.code === "CLIENT_TIMEOUT") {
      parts.push("the query hit the time limit; narrow it down");
    }
    if (e?.code === "456" || e?.type === "UNKNOWN_QUERY_PARAMETER") {
      parts.push("use {p1:Type}, {p2:Type}... placeholders, e.g. {p1:String} or {p1:UInt64}");
    }
    return parts.join(" | ");
  }

  async probe(conn: DbeaverConnection, timeoutMs: number): Promise<{ user: string; version: string }> {
    const rs = await this.readQuery(conn, "SELECT currentUser(), version()", [], { maxRows: 1, timeoutMs });
    return { user: String(rs.rows[0][0]), version: `ClickHouse ${rs.rows[0][1]}` };
  }

  async close(): Promise<void> {
    const clients = [...this.clients.values()];
    this.clients.clear();
    await Promise.allSettled(clients.map((c) => c.then((client) => client.close())));
    await this.tunnels.close();
  }
}
