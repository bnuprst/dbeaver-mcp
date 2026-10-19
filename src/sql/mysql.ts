import { PLAIN_LEXER, type Dialect } from "./dialect.js";

/** MySQL and MariaDB. */
export const mysqlDialect: Dialect = {
  name: "mysql",
  paramStyle: "?",
  lexer: {
    ...PLAIN_LEXER,
    backslashEscapes: true,
    dashCommentNeedsSpace: true,
    hashComments: true,
    executableComments: true,
    backtickIdentifiers: true,
  },
  readKeywords: ["select", "with", "show", "describe", "desc", "explain", "values", "table"],
  txControl: ["begin", "start", "commit", "rollback", "savepoint", "release", "xa", "lock", "unlock"],
  // SET/USE would change session state of a pooled connection; the rest touch the server itself.
  blockedStatements: ["set", "use", "kill", "shutdown", "restart", "install", "uninstall", "load", "flush", "purge", "handler"],
  // A read-only transaction does not stop writing files on the server or reading them.
  blockedPhrases: ["into outfile", "into dumpfile", "load data", "load xml"],
  readOnlyBlocked: [],
  blockedWords: [],
  blockedFunctions: [
    "load_file",
    "sleep",
    "benchmark",
    "get_lock",
    "release_lock",
    "release_all_locks",
    "is_free_lock",
    "is_used_lock",
    "master_pos_wait",
    "source_pos_wait",
    "sys_exec",
    "sys_eval",
  ],
  // Password hashes.
  blockedRelations: ["mysql.user", "mysql.global_priv", "mysql.slave_master_info", "mysql.replication_connection_configuration"],
};
