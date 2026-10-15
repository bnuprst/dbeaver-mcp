/**
 * Cheap static checks on SQL before it reaches the database.
 *
 * This is NOT the main protection. Read-only mode runs every statement inside
 * `BEGIN TRANSACTION READ ONLY` and always rolls back, so Postgres itself
 * rejects writes. The guard exists to:
 *   - give the model a clear error instead of a confusing database one,
 *   - block the few things a read-only transaction does not stop
 *     (dblink opens a second connection, admin functions, server file access),
 *   - keep it to one statement per call.
 */

export class SqlRejected extends Error {}

/** Statements allowed in read-only mode, by first keyword. */
const READ_KEYWORDS = new Set(["select", "with", "explain", "show", "values", "table"]);

/** Never allowed, in any mode. */
const TX_CONTROL = new Set(["begin", "start", "commit", "end", "rollback", "abort", "savepoint", "release", "prepare"]);

/** Functions that escape the read-only transaction or touch the server itself. */
const BLOCKED_FUNCTIONS = [
  "dblink",
  "dblink_exec",
  "dblink_connect",
  "dblink_connect_u",
  "dblink_send_query",
  "pg_read_file",
  "pg_read_binary_file",
  "pg_ls_dir",
  "pg_stat_file",
  "pg_ls_logdir",
  "pg_ls_waldir",
  "pg_ls_tmpdir",
  "pg_ls_archive_statusdir",
  "lo_import",
  "lo_export",
  "lo_get",
  "lo_from_bytea",
  "pg_terminate_backend",
  "pg_cancel_backend",
  "pg_reload_conf",
  "pg_rotate_logfile",
  "pg_promote",
  "pg_switch_wal",
  "pg_create_restore_point",
  "pg_advisory_lock",
  "pg_advisory_xact_lock",
  "set_config",
  "pg_sleep",
  "pg_sleep_for",
  "pg_sleep_until",
];

/** Tables holding password hashes. Blocked so they never end up in a chat log. */
const BLOCKED_RELATIONS = ["pg_authid", "pg_shadow", "pg_user_mapping", "pg_user_mappings"];

/**
 * Removes comments and string literals, lowercases everything, and unquotes
 * identifiers, so keyword checks cannot be fooled by `"DBLINK"(...)`,
 * `/* ; *\/` or `'; drop table x'`.
 */
export function normalizeSql(sql: string): string {
  let out = "";
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const c = sql[i];
    const next = sql[i + 1];
    // -- line comment
    if (c === "-" && next === "-") {
      while (i < n && sql[i] !== "\n") i++;
      out += " ";
      continue;
    }
    // /* block comment */, nested like Postgres
    if (c === "/" && next === "*") {
      let depth = 1;
      i += 2;
      while (i < n && depth > 0) {
        if (sql[i] === "/" && sql[i + 1] === "*") {
          depth++;
          i += 2;
        } else if (sql[i] === "*" && sql[i + 1] === "/") {
          depth--;
          i += 2;
        } else i++;
      }
      out += " ";
      continue;
    }
    // 'string', E'string' (backslash escapes), '' as escaped quote
    if (c === "'") {
      const prev = sql[i - 1];
      const escapes = prev === "e" || prev === "E";
      i++;
      while (i < n) {
        if (escapes && sql[i] === "\\") {
          i += 2;
          continue;
        }
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            i += 2;
            continue;
          }
          break;
        }
        i++;
      }
      i++;
      out += "''";
      continue;
    }
    // $tag$ dollar quoted $tag$
    if (c === "$") {
      const m = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i));
      if (m) {
        const tag = m[0];
        const end = sql.indexOf(tag, i + tag.length);
        i = end === -1 ? n : end + tag.length;
        out += "''";
        continue;
      }
    }
    // "Quoted Identifier" -> its content, so "DBLINK" is still seen as dblink
    if (c === '"') {
      let ident = "";
      i++;
      while (i < n) {
        if (sql[i] === '"') {
          if (sql[i + 1] === '"') {
            ident += '"';
            i += 2;
            continue;
          }
          break;
        }
        ident += sql[i];
        i++;
      }
      i++;
      out += ` ${ident.toLowerCase()} `;
      continue;
    }
    out += c.toLowerCase();
    i++;
  }
  return out;
}

export interface GuardOptions {
  /** Allow any statement type (write mode). Transaction control and blocked functions stay blocked. */
  allowWrite?: boolean;
}

/** Throws SqlRejected with a model-friendly message, otherwise returns the trimmed SQL. */
export function checkSql(sql: string, opts: GuardOptions = {}): string {
  const trimmed = sql.trim().replace(/;\s*$/, "").trim();
  if (!trimmed) throw new SqlRejected("SQL is empty.");

  const norm = normalizeSql(trimmed);
  if (norm.includes(";")) {
    throw new SqlRejected("Only one SQL statement per call is allowed. Remove the extra ';' and send statements separately.");
  }

  const first = /^[\s(]*([a-z_]+)/.exec(norm)?.[1] ?? "";
  if (TX_CONTROL.has(first)) {
    throw new SqlRejected(`'${first.toUpperCase()}' is not allowed. The server manages transactions itself.`);
  }
  if (!opts.allowWrite && !READ_KEYWORDS.has(first)) {
    throw new SqlRejected(
      `'${first.toUpperCase() || "this statement"}' is not allowed in read-only mode. ` +
        `Allowed: SELECT, WITH, EXPLAIN, SHOW, VALUES, TABLE.`,
    );
  }

  for (const fn of BLOCKED_FUNCTIONS) {
    if (new RegExp(`(^|[^a-z0-9_$])${fn}\\s*\\(`).test(norm)) {
      throw new SqlRejected(`Function ${fn}() is blocked by this server.`);
    }
  }
  for (const rel of BLOCKED_RELATIONS) {
    if (new RegExp(`(^|[^a-z0-9_$])${rel}([^a-z0-9_$]|$)`).test(norm)) {
      throw new SqlRejected(`Access to ${rel} is blocked by this server (it holds credentials).`);
    }
  }
  return trimmed;
}
