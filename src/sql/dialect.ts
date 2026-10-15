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
    /** $$...$$ and $tag$...$tag$ quoting. */
    dollarQuotes: boolean;
  };
  /** Statements allowed in read-only mode, by first keyword, in the order shown to the model. */
  readonly readKeywords: string[];
  /** Transaction control, never allowed: the server manages transactions itself. */
  readonly txControl: string[];
  /** Functions that escape the read-only transaction or touch the server itself. */
  readonly blockedFunctions: string[];
  /** Tables that hold credentials. */
  readonly blockedRelations: string[];
}
