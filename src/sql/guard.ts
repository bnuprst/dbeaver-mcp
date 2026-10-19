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
 * maskIdentifiers turns quoted identifiers into "" instead, for checks on
 * keywords, which a quoted identifier can never be.
 */
export function normalizeSql(sql: string, dialect: Dialect = postgresDialect, maskIdentifiers = false): string {
  const lex = dialect.lexer;
  let out = "";
  let i = 0;
  const n = sql.length;
  // Inside a MySQL /*! ... */ comment, whose content the server executes.
  let inExecutable = false;

  /** Reads a quoted run starting at i (on the opening quote); returns its content and moves i past it. */
  const quoted = (close: string, backslash: boolean): string => {
    let text = "";
    i++;
    while (i < n) {
      if (backslash && sql[i] === "\\") {
        text += sql[i + 1] ?? "";
        i += 2;
        continue;
      }
      if (sql[i] === close) {
        if (sql[i + 1] === close) {
          text += close;
          i += 2;
          continue;
        }
        break;
      }
      text += sql[i];
      i++;
    }
    i++;
    return text;
  };

  while (i < n) {
    const c = sql[i];
    const next = sql[i + 1];
    // -- line comment (MySQL needs whitespace after the dashes), # line comment
    const dash = c === "-" && next === "-" && (!lex.dashCommentNeedsSpace || i + 2 >= n || /\s/.test(sql[i + 2]));
    if (dash || (lex.hashComments && c === "#")) {
      while (i < n && sql[i] !== "\n") i++;
      out += " ";
      continue;
    }
    if (inExecutable && c === "*" && next === "/") {
      inExecutable = false;
      i += 2;
      out += " ";
      continue;
    }
    if (c === "/" && next === "*") {
      // MySQL/MariaDB /*!50100 code */ and /*M!100100 code */: the content is code, not a comment.
      const exec = lex.executableComments ? /^\/\*M?!\d*/.exec(sql.slice(i, i + 12)) : null;
      if (exec && !inExecutable) {
        inExecutable = true;
        i += exec[0].length;
        out += " ";
        continue;
      }
      // /* block comment */, nested in some dialects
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
    // Oracle q'[it's]' and nq'{...}': the string ends at the closing delimiter plus a quote.
    if (lex.qQuotes && (c === "q" || c === "Q") && next === "'" && i + 2 < n && startsQQuote(sql, i)) {
      const close = (Q_CLOSE[sql[i + 2]] ?? sql[i + 2]) + "'";
      const end = sql.indexOf(close, i + 3);
      i = end === -1 ? n : end + 2;
      out += "''";
      continue;
    }
    // 'string', E'string' (backslash escapes), '' as escaped quote
    if (c === "'") {
      const prev = sql[i - 1];
      const escapes = lex.backslashEscapes || (lex.escapeStringPrefix && (prev === "e" || prev === "E"));
      quoted("'", escapes);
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
    // "Quoted Identifier" -> its content, so "DBLINK" is still seen as dblink.
    // MySQL treats "..." as a string unless ANSI_QUOTES is on; reading it as an
    // identifier is the cautious choice, it can only cause false rejections.
    const close = c === '"' ? '"' : lex.backtickIdentifiers && c === "`" ? "`" : lex.bracketIdentifiers && c === "[" ? "]" : "";
    if (close) {
      const name = quoted(close, close === '"' && lex.backslashEscapes);
      out += maskIdentifiers ? ' "" ' : ` ${ident(name)} `;
      continue;
    }
    out += c.toLowerCase();
    i++;
  }
  return out;
}

/** Closing delimiter of Oracle's q'<open>...<close>' quoting; any other character closes itself. */
const Q_CLOSE: Record<string, string> = { "[": "]", "{": "}", "(": ")", "<": ">" };
const IDENT_CHAR = /[A-Za-z0-9_$#]/;

/** The q at i starts q'...' or nq'...', not the end of a name like seq'. */
function startsQQuote(sql: string, i: number): boolean {
  const prev = sql[i - 1] ?? "";
  if (!IDENT_CHAR.test(prev)) return true;
  return (prev === "n" || prev === "N") && !IDENT_CHAR.test(sql[i - 2] ?? "");
}

/** A word or space-separated word sequence, as whole words. */
function hasPhrase(norm: string, phrase: string): boolean {
  const words = phrase.split(" ").map(escapeRegex).join("\\s+");
  return new RegExp(`(^|[^a-z0-9_$#])${words}([^a-z0-9_$#]|$)`).test(norm);
}

/** A quoted identifier's content as the checks see it. It can never end a statement, so ';' is dropped. */
function ident(name: string): string {
  return name.toLowerCase().replace(/;/g, " ");
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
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
  if (dialect.blockedStatements.includes(first)) {
    throw new SqlRejected(`'${first.toUpperCase()}' is blocked by this server.`);
  }
  if (!opts.allowWrite && !dialect.readKeywords.includes(first)) {
    throw new SqlRejected(
      `'${first.toUpperCase() || "this statement"}' is not allowed in read-only mode. ` +
        `Allowed: ${dialect.readKeywords.map((k) => k.toUpperCase()).join(", ")}.`,
    );
  }

  for (const phrase of dialect.blockedPhrases) {
    if (hasPhrase(norm, phrase)) throw new SqlRejected(`'${phrase.toUpperCase()}' is blocked by this server.`);
  }
  if (!opts.allowWrite && dialect.readOnlyBlocked.length) {
    const keywords = normalizeSql(trimmed, dialect, true);
    for (const phrase of dialect.readOnlyBlocked) {
      if (hasPhrase(keywords, phrase)) {
        throw new SqlRejected(
          `'${phrase.toUpperCase()}' is not allowed in read-only mode. Send one SELECT statement (quote identifiers that are keywords).`,
        );
      }
    }
  }
  // `mysql . user` and `"pg_catalog"."pg_authid"` both become plain dotted names.
  const dotted = norm.replace(/\s*\.\s*/g, ".");
  for (const word of dialect.blockedWords) {
    const name = word.endsWith("*") ? `${escapeRegex(word.slice(0, -1))}[a-z0-9_$#]*` : escapeRegex(word);
    const m = new RegExp(`(^|[^a-z0-9_$#])(${name})([^a-z0-9_$#]|$)`).exec(dotted);
    if (m) throw new SqlRejected(`'${m[2]}' is blocked by this server.`);
  }
  for (const fn of dialect.blockedFunctions) {
    if (new RegExp(`(^|[^a-z0-9_$])${escapeRegex(fn)}\\s*\\(`).test(dotted)) {
      throw new SqlRejected(`Function ${fn}() is blocked by this server.`);
    }
  }
  for (const rel of dialect.blockedRelations) {
    if (new RegExp(`(^|[^a-z0-9_$])${escapeRegex(rel)}([^a-z0-9_$]|$)`).test(dotted)) {
      throw new SqlRejected(`Access to ${rel} is blocked by this server (it holds credentials).`);
    }
  }
  return trimmed;
}
