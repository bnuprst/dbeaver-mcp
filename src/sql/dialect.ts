/**
 * What the SQL guard needs to know about one SQL dialect: how to lex it,
 * which statements count as reads, and what must never run.
 */
export interface Dialect {
  readonly name: string;
  /** Placeholder syntax for query parameters, e.g. "$1", "?". */
  readonly paramStyle: string;
  readonly lexer: {
    /** /* *\/ comments nest, like PostgreSQL. */
    nestedBlockComments: boolean;
    /** E'...' strings use backslash escapes. */
    escapeStringPrefix: boolean;
    /** Every quoted string uses backslash escapes (MySQL). */
    backslashEscapes: boolean;
    /** $$...$$ and $tag$...$tag$ quoting. */
    dollarQuotes: boolean;
    /** `--` starts a comment only when followed by whitespace (MySQL). */
    dashCommentNeedsSpace: boolean;
    /** # starts a line comment (MySQL). */
    hashComments: boolean;
    /** /*! ... *\/ and /*M! ... *\/ hold code the server runs (MySQL, MariaDB). */
    executableComments: boolean;
    /** `ident` (MySQL, SQLite). */
    backtickIdentifiers: boolean;
    /** [ident] (SQLite, SQL Server). */
    bracketIdentifiers: boolean;
    /** q'[...]' alternative quoting (Oracle). */
    qQuotes: boolean;
    /** U&"..." and U&'...' Unicode escape identifiers/strings (PostgreSQL). */
    unicodeEscapes: boolean;
  };
  /** Statements allowed in read-only mode, by first keyword, in the order shown to the model. */
  readonly readKeywords: string[];
  /** Transaction control, never allowed: the server manages transactions itself. */
  readonly txControl: string[];
  /** Other statements never allowed, by first keyword (session state on pooled connections, server files, admin). */
  readonly blockedStatements: string[];
  /** Word sequences never allowed anywhere in a statement, e.g. "into outfile". */
  readonly blockedPhrases: string[];
  /**
   * Words or word sequences never allowed in read-only mode, anywhere in the statement
   * (quoted identifiers do not count). For engines like SQL Server that run several
   * statements sent without ';' as one batch, these are the other statements' first words.
   */
  readonly readOnlyBlocked: string[];
  /**
   * Names never allowed anywhere, quoted or not, e.g. procedures that do not need
   * parentheses to be called. A trailing * matches any name starting with the rest.
   */
  readonly blockedWords: string[];
  /** Functions that escape the read-only transaction or touch the server itself. */
  readonly blockedFunctions: string[];
  /** Tables that hold credentials. */
  readonly blockedRelations: string[];
}

export const PLAIN_LEXER: Dialect["lexer"] = {
  nestedBlockComments: false,
  escapeStringPrefix: false,
  backslashEscapes: false,
  dollarQuotes: false,
  dashCommentNeedsSpace: false,
  hashComments: false,
  executableComments: false,
  backtickIdentifiers: false,
  bracketIdentifiers: false,
  qQuotes: false,
  unicodeEscapes: false,
};
