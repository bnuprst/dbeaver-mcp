import { PLAIN_LEXER, type Dialect } from "./dialect.js";

/**
 * ClickHouse. Every read is sent with readonly=1, which refuses writes, DDL, setting
 * changes and most table functions; the guard adds the functions that reach other
 * servers or the server's files, in case a user's profile allows them.
 */
export const clickhouseDialect: Dialect = {
  name: "clickhouse",
  paramStyle: "{p1:Type}",
  lexer: {
    ...PLAIN_LEXER,
    // ClickHouse nests /* */ comments, has $tag$ heredocs, backslash escapes and # comments.
    nestedBlockComments: true,
    dollarQuotes: true,
    backslashEscapes: true,
    hashComments: true,
    backtickIdentifiers: true,
  },
  readKeywords: ["select", "with", "show", "describe", "desc", "explain", "exists"],
  txControl: ["begin", "start", "commit", "rollback"],
  // SET/USE would change a session; SYSTEM and KILL act on the server itself.
  blockedStatements: ["set", "use", "kill", "system"],
  blockedPhrases: ["into outfile", "from infile"],
  readOnlyBlocked: [],
  blockedWords: [],
  blockedFunctions: [
    // Other servers, object stores and the server's own files and programs.
    "file",
    "url",
    "urlcluster",
    "s3",
    "s3cluster",
    "gcs",
    "oss",
    "cosn",
    "azureblobstorage",
    "azureblobstoragecluster",
    "hdfs",
    "hdfscluster",
    "remote",
    "remotesecure",
    "mysql",
    "postgresql",
    "mongodb",
    "redis",
    "sqlite",
    "jdbc",
    "odbc",
    "executable",
    "executablepool",
    "iceberg",
    "icebergs3",
    "icebergazure",
    "iceberghdfs",
    "deltalake",
    "hudi",
    "input",
    "sleep",
    "sleepeachrow",
  ],
  // Credentials of external sources.
  blockedRelations: ["system.named_collections"],
};
