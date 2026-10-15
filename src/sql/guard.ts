/**
 * Cheap static checks on SQL before it reaches the database.
 *
 * This is NOT the main protection where the database enforces read-only
 * (PostgreSQL runs every statement inside `BEGIN TRANSACTION READ ONLY` and
 * always rolls back, so it rejects writes itself). The guard exists to:
 *   - give the model a clear error instead of a confusing database one,
 *   - block the few things a read-only transaction does not stop
 *     (dblink opens a second connection, admin functions, server file access),
 *   - keep it to one statement per call.
 *
 * What counts as a read and what is blocked comes from the connection's Dialect.
 */

import type { Dialect } from "./dialect.js";
import { postgresDialect } from "./postgres.js";

export class SqlRejected extends Error {}

/**
 * Removes comments and string literals, lowercases everything, and unquotes
 * identifiers, so keyword checks cannot be fooled by `"DBLINK"(...)`,
 * `/* ; *\/` or `'; drop table x'`.
 */
export function normalizeSql(sql: string, dialect: Dialect = postgresDialect): string {
  const lex = dialect.lexer;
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
    // /* block comment */, nested in some dialects
    if (c === "/" && next === "*") {
      let depth = 1;
      i += 2;
      while (i < n && depth > 0) {
        if (lex.nestedBlockComments && sql[i] === "/" && sql[i + 1] === "*") {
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
      const escapes = lex.escapeStringPrefix && (prev === "e" || prev === "E");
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
    if (lex.dollarQuotes && c === "$") {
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
  /** Defaults to PostgreSQL. */
  dialect?: Dialect;
}

/** Throws SqlRejected with a model-friendly message, otherwise returns the trimmed SQL. */
export function checkSql(sql: string, opts: GuardOptions = {}): string {
  const trimmed = sql.trim().replace(/;\s*$/, "").trim();
  if (!trimmed) throw new SqlRejected("SQL is empty.");

  const dialect = opts.dialect ?? postgresDialect;
  const norm = normalizeSql(trimmed, dialect);
  if (norm.includes(";")) {
    throw new SqlRejected("Only one SQL statement per call is allowed. Remove the extra ';' and send statements separately.");
  }

  const first = /^[\s(]*([a-z_]+)/.exec(norm)?.[1] ?? "";
  if (dialect.txControl.includes(first)) {
    throw new SqlRejected(`'${first.toUpperCase()}' is not allowed. The server manages transactions itself.`);
  }
  if (!opts.allowWrite && !dialect.readKeywords.includes(first)) {
    throw new SqlRejected(
      `'${first.toUpperCase() || "this statement"}' is not allowed in read-only mode. ` +
        `Allowed: ${dialect.readKeywords.map((k) => k.toUpperCase()).join(", ")}.`,
    );
  }

  for (const fn of dialect.blockedFunctions) {
    if (new RegExp(`(^|[^a-z0-9_$])${fn}\\s*\\(`).test(norm)) {
      throw new SqlRejected(`Function ${fn}() is blocked by this server.`);
    }
  }
  for (const rel of dialect.blockedRelations) {
    if (new RegExp(`(^|[^a-z0-9_$])${rel}([^a-z0-9_$]|$)`).test(norm)) {
      throw new SqlRejected(`Access to ${rel} is blocked by this server (it holds credentials).`);
    }
  }
  return trimmed;
}
