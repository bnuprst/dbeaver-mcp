/**
 * Runs SQLite statements off the main thread. node:sqlite is synchronous, so a
 * runaway query would block the whole MCP server; in a worker the driver can
 * simply terminate the thread when the time limit passes.
 */
import { parentPort } from "node:worker_threads";
import { loadNodeSqlite } from "./sqlite-load.js";

export interface SqliteRequest {
  id: number;
  path: string;
  mode: "read" | "write";
  sql: string;
  params: unknown[];
  maxRows: number;
}

export type SqliteResponse =
  | {
      id: number;
      ok: true;
      columns: { name: string; type: string | null }[];
      rows: unknown[][];
      truncated: boolean;
      changes?: number;
    }
  | { id: number; ok: false; error: { message: string; code?: string; errcode?: number; errstr?: string } };

/** Pragmas that only report schema information. Everything else (writable_schema, journal_mode...) is denied. */
const SAFE_PRAGMAS = new Set([
  "table_info",
  "table_xinfo",
  "table_list",
  "index_list",
  "index_info",
  "index_xinfo",
  "foreign_key_list",
  "database_list",
  "collation_list",
  "function_list",
  "compile_options",
]);

const BLOCKED_FUNCTIONS = new Set(["load_extension", "readfile", "writefile", "edit", "fts3_tokenizer"]);

// Authorizer codes from the SQLite C API (fixed numbers; older @types/node does not list them).
const SQLITE_OK = 0;
const SQLITE_DENY = 1;
const SQLITE_PRAGMA = 19;
const SQLITE_ATTACH = 24;
const SQLITE_DETACH = 25;
const SQLITE_FUNCTION = 31;

// The driver only starts this worker when node:sqlite exists.
const { DatabaseSync } = loadNodeSqlite()!;
const handles = new Map<string, InstanceType<typeof DatabaseSync>>();

function open(path: string, mode: "read" | "write") {
  const key = `${mode}:${path}`;
  let db = handles.get(key);
  if (db) return db;
  db = new DatabaseSync(path, { readOnly: mode === "read", allowExtension: false, timeout: 5000 } as any);
  const anyDb = db as any;
  // Defensive mode stops writes to the schema tables and other ways to corrupt the file.
  anyDb.enableDefensive?.(true);
  // The authorizer is checked by SQLite itself while preparing a statement, so it holds whatever the SQL looks like.
  // ATTACH also covers VACUUM INTO, which writes a copy of the database to another file.
  anyDb.setAuthorizer?.((action: number, a1: string | null, a2: string | null) => {
    if (action === SQLITE_ATTACH || action === SQLITE_DETACH) return SQLITE_DENY;
    if (action === SQLITE_PRAGMA && !SAFE_PRAGMAS.has(String(a1).toLowerCase())) return SQLITE_DENY;
    if (action === SQLITE_FUNCTION && BLOCKED_FUNCTIONS.has(String(a2).toLowerCase())) return SQLITE_DENY;
    return SQLITE_OK;
  });
  handles.set(key, db);
  return db;
}

function bindable(v: unknown): any {
  return typeof v === "boolean" ? (v ? 1 : 0) : v;
}

function run(req: SqliteRequest): SqliteResponse {
  const db = open(req.path, req.mode);
  if (req.mode === "write") db.exec("BEGIN");
  let committed = false;
  try {
    const stmt = db.prepare(req.sql);
    stmt.setReadBigInts(true);
    (stmt as any).setReturnArrays?.(true);
    const cols = stmt.columns().map((c) => ({ name: c.name, type: c.type ?? null }));
    const params = req.params.map(bindable);
    const rows: unknown[][] = [];
    let truncated = false;
    let changes: number | undefined;
    if (cols.length) {
      for (const row of stmt.iterate(...params)) {
        if (rows.length === req.maxRows) {
          truncated = true;
          break;
        }
        rows.push(Array.isArray(row) ? row : cols.map((c) => (row as Record<string, unknown>)[c.name]));
      }
    } else {
      changes = Number(stmt.run(...params).changes);
    }
    if (req.mode === "write") {
      db.exec("COMMIT");
      committed = true;
    }
    return { id: req.id, ok: true, columns: cols, rows, truncated, changes };
  } finally {
    if (req.mode === "write" && !committed) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // already rolled back by SQLite
      }
    }
  }
}

parentPort!.on("message", (req: SqliteRequest) => {
  let res: SqliteResponse;
  try {
    res = run(req);
  } catch (err) {
    const e = err as any;
    res = { id: req.id, ok: false, error: { message: e?.message ?? String(err), code: e?.code, errcode: e?.errcode, errstr: e?.errstr } };
  }
  parentPort!.postMessage(res);
});
