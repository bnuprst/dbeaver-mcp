import { existsSync } from "node:fs";
import { Worker } from "node:worker_threads";
import { expandPath, type DbeaverConnection } from "../dbeaver/workspace.js";
import { sqliteDialect } from "../sql/sqlite.js";
import { SqliteCatalog } from "./sqlite-catalog.js";
import { loadNodeSqlite } from "./sqlite-load.js";
import type { SqliteRequest, SqliteResponse } from "./sqlite-worker.js";
import type { Driver, QueryLimits, ResultSet } from "./types.js";

export function isSqlite(conn: DbeaverConnection): boolean {
  return conn.provider === "sqlite" || /sqlite/i.test(conn.driver);
}

let available: boolean | undefined;
function sqliteAvailable(): boolean {
  return (available ??= loadNodeSqlite() !== undefined);
}

class SqliteError extends Error {
  constructor(
    message: string,
    readonly code?: string,
    readonly errcode?: number,
    readonly errstr?: string,
  ) {
    super(message);
  }
}

class QueryTimeout extends Error {}

interface Pending {
  resolve: (r: SqliteResponse) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
}

/** Idle SQLite worker threads are closed after this many ms so file handles are not held forever. */
const IDLE_MS = 60_000;

/** One worker thread per database file; it is replaced when a query has to be stopped or after being idle. */
class FileWorker {
  private worker: Worker;
  private pending = new Map<number, Pending>();
  private idleTimer?: NodeJS.Timeout;
  private nextId = 1;
  dead = false;

  constructor() {
    this.worker = new Worker(new URL("./sqlite-worker.js", import.meta.url));
    this.worker.on("message", (res: SqliteResponse) => {
      const p = this.pending.get(res.id);
      if (!p) return;
      this.pending.delete(res.id);
      clearTimeout(p.timer);
      p.resolve(res);
      this.scheduleIdle();
    });
    const fail = (err: Error) => {
      this.dead = true;
      clearTimeout(this.idleTimer);
      for (const p of this.pending.values()) {
        clearTimeout(p.timer);
        p.reject(err);
      }
      this.pending.clear();
    };
    this.worker.on("error", fail);
    this.worker.on("exit", () => fail(new Error("SQLite worker stopped")));
  }

  private scheduleIdle(): void {
    clearTimeout(this.idleTimer);
    if (this.dead || this.pending.size > 0) return;
    this.idleTimer = setTimeout(() => {
      if (this.pending.size === 0) void this.terminate();
    }, IDLE_MS).unref();
  }

  run(req: Omit<SqliteRequest, "id">, timeoutMs: number): Promise<SqliteResponse> {
    clearTimeout(this.idleTimer);
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        // SQLite cannot be interrupted from outside the thread running it, so the thread goes.
        this.pending.delete(id);
        reject(new QueryTimeout("query cancelled: it ran longer than the time limit"));
        void this.terminate();
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.worker.postMessage({ ...req, id });
    });
  }

  async terminate(): Promise<void> {
    this.dead = true;
    clearTimeout(this.idleTimer);
    await this.worker.terminate();
  }
}

/**
 * SQLite through Node's built-in node:sqlite, so nothing native has to be installed.
 * Reads open the file read-only, and an authorizer denies ATTACH, writable pragmas
 * and file functions inside SQLite itself.
 */
export class SqliteDriver implements Driver {
  readonly name = "sqlite";
  readonly dialect = sqliteDialect;
  readonly readOnlyEnforcement = "database";
  readonly missingPasswordHint = "not needed for SQLite";
  readonly catalog = new SqliteCatalog((conn, sql, params, limits) => this.readQuery(conn, sql, params, limits));
  private workers = new Map<string, FileWorker>();

  accepts(conn: DbeaverConnection): boolean {
    return isSqlite(conn);
  }

  unsupportedReason(conn: DbeaverConnection): string | undefined {
    if (!sqliteAvailable()) return `SQLite needs Node.js 22.13 or newer (this is ${process.version})`;
    if (!conn.database) return "connection has no database file configured";
    const file = expandPath(conn.database);
    if (!existsSync(file)) return `database file not found: ${file}`;
    return undefined;
  }

  private worker(path: string): FileWorker {
    let w = this.workers.get(path);
    if (!w || w.dead) {
      w = new FileWorker();
      this.workers.set(path, w);
    }
    return w;
  }

  private async exec(conn: DbeaverConnection, mode: "read" | "write", sql: string, params: unknown[], limits: QueryLimits) {
    const file = expandPath(conn.database!);
    const res = await this.worker(file).run({ path: file, mode, sql, params, maxRows: limits.maxRows }, limits.timeoutMs);
    if (!res.ok) throw new SqliteError(res.error.message, res.error.code, res.error.errcode, res.error.errstr);
    return res;
  }

  async readQuery(conn: DbeaverConnection, sql: string, params: unknown[], limits: QueryLimits): Promise<ResultSet> {
    const started = Date.now();
    const res = await this.exec(conn, "read", sql, params, limits);
    return {
      columns: res.columns.map((c) => ({ name: c.name, type: c.type?.toLowerCase() ?? "any" })),
      rows: res.rows.map(toNodeValues),
      truncated: res.truncated,
      command: firstKeyword(sql),
      durationMs: Date.now() - started,
    };
  }

  async writeQuery(conn: DbeaverConnection, sql: string, limits: QueryLimits): Promise<ResultSet> {
    const started = Date.now();
    const res = await this.exec(conn, "write", sql, [], limits);
    return {
      columns: res.columns.map((c) => ({ name: c.name, type: c.type?.toLowerCase() ?? "any" })),
      rows: res.rows.map(toNodeValues),
      truncated: res.truncated,
      command: firstKeyword(sql),
      rowsAffected: res.changes,
      durationMs: Date.now() - started,
    };
  }

  async explain(conn: DbeaverConnection, sql: string, params: unknown[], analyze: boolean, timeoutMs: number): Promise<string> {
    const rs = await this.readQuery(conn, `EXPLAIN QUERY PLAN ${sql}`, params, { maxRows: 2000, timeoutMs });
    // Rows are (id, parent, notused, detail); indent each step under its parent.
    const depth = new Map<string, number>();
    const lines = rs.rows.map((r) => {
      const d = (depth.get(String(r[1])) ?? -1) + 1;
      depth.set(String(r[0]), d);
      return `${"  ".repeat(d)}${r[3]}`;
    });
    if (analyze) lines.push("(SQLite has no EXPLAIN ANALYZE; this is the plan without timings.)");
    return lines.join("\n");
  }

  formatError(err: unknown): string {
    const e = err as any;
    const parts = [e?.message ?? String(err)];
    if (e?.errstr && e.errstr !== e.message) parts.push(e.errstr);
    // 8: SQLITE_READONLY; 23: SQLITE_AUTH (denied by the authorizer).
    if (e?.errcode === 8) parts.push("this connection is read-only; writes are not allowed");
    if (e?.errcode === 23) parts.push("blocked by this server");
    if (err instanceof QueryTimeout) parts.push("the query hit the time limit; narrow it down");
    return parts.join(" | ");
  }

  async probe(conn: DbeaverConnection, timeoutMs: number): Promise<{ user?: string; version: string }> {
    const rs = await this.readQuery(conn, "SELECT sqlite_version()", [], { maxRows: 1, timeoutMs });
    return { version: `SQLite ${rs.rows[0][0]}` };
  }

  async close(): Promise<void> {
    const workers = [...this.workers.values()];
    this.workers.clear();
    await Promise.allSettled(workers.map((w) => w.terminate()));
  }
}

/** Blobs arrive from the worker as Uint8Array; the formatter knows Buffers. */
function toNodeValues(row: unknown[]): unknown[] {
  return row.map((v) => (v instanceof Uint8Array && !Buffer.isBuffer(v) ? Buffer.from(v.buffer, v.byteOffset, v.byteLength) : v));
}

function firstKeyword(sql: string): string {
  return /^[\s(]*([A-Za-z_]+)/.exec(sql)?.[1]?.toUpperCase() ?? "";
}
