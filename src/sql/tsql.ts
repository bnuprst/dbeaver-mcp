import { PLAIN_LEXER, type Dialect } from "./dialect.js";

/**
 * Microsoft SQL Server (T-SQL). SQL Server has no read-only transaction, so in
 * read-only mode the guard is the main protection, backed by a transaction that
 * is always rolled back. T-SQL runs statements sent without ';' as one batch
 * ("SELECT 1 DELETE FROM t"), so read-only mode refuses every other statement's
 * first word anywhere in the text.
 */
export const tsqlDialect: Dialect = {
  name: "sqlserver",
  paramStyle: "@p1",
  lexer: { ...PLAIN_LEXER, nestedBlockComments: true, bracketIdentifiers: true },
  readKeywords: ["select", "with"],
  txControl: ["begin", "commit", "rollback", "save"],
  // SET/USE/DECLARE change the state of a pooled session; the rest are admin or wait on purpose.
  blockedStatements: ["set", "use", "declare", "dbcc", "kill", "shutdown", "reconfigure", "backup", "restore", "waitfor", "setuser", "revert", "checkpoint", "bulk"],
  blockedPhrases: ["begin tran", "begin transaction", "begin distributed", "save tran", "save transaction", "execute as", "exec as", "implicit_transactions"],
  readOnlyBlocked: [
    "insert", "update", "delete", "merge", "truncate", "drop", "create", "alter", "into",
    "exec", "execute", "grant", "revoke", "deny", "commit", "rollback", "save", "begin",
    "set", "use", "declare", "dbcc", "kill", "shutdown", "reconfigure", "backup", "restore",
    "waitfor", "bulk", "checkpoint", "setuser", "revert", "enable", "disable",
    "while", "if", "goto", "readtext", "writetext", "updatetext", "next value for",
    "receive", "send", "throw", "raiserror",
  ],
  blockedWords: [
    // OS commands, OLE automation, outgoing mail, external scripts.
    "xp_*",
    "sp_oa*",
    "sp_execute_external_script",
    "sp_send_dbmail",
    // Dynamic SQL hides its text from the guard.
    "sp_executesql",
    "sp_sqlexec",
    // Other servers and files: not covered by our transaction.
    "openrowset",
    "opendatasource",
    "openquery",
    "sp_addlinkedserver",
    "sp_addlinkedsrvlogin",
    "sp_configure",
    "commit",
    "rollback",
  ],
  // EXEC ('...') runs a string as SQL.
  blockedFunctions: ["exec", "execute"],
  // Password hashes and credentials.
  blockedRelations: ["sql_logins", "syslogins", "linked_logins", "sys.credentials", "database_scoped_credentials"],
};
