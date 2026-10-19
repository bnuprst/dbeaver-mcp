import { PLAIN_LEXER, type Dialect } from "./dialect.js";

/**
 * Oracle. Reads run in SET TRANSACTION READ ONLY, which refuses DML, but DDL
 * commits implicitly and an autonomous transaction runs outside it, so the
 * guard has to keep those out.
 */
export const oracleDialect: Dialect = {
  name: "oracle",
  paramStyle: ":1",
  lexer: { ...PLAIN_LEXER, qQuotes: true },
  readKeywords: ["select", "with"],
  txControl: ["commit", "rollback", "savepoint"],
  // SET TRANSACTION/ROLE and ALTER SESSION change the state of a pooled session.
  blockedStatements: ["set", "lock", "shutdown", "startup"],
  // WITH FUNCTION declares PL/SQL inside a query, which can use an autonomous transaction.
  blockedPhrases: ["alter session", "alter system", "with function", "with procedure"],
  readOnlyBlocked: [],
  blockedWords: [
    "autonomous_transaction",
    // Files, network, other sessions, jobs, dynamic SQL, waiting.
    "utl_file",
    "utl_http",
    "utl_tcp",
    "utl_smtp",
    "utl_mail",
    "utl_inaddr",
    "httpuritype",
    "dbms_ldap",
    "dbms_lock",
    "dbms_session",
    "dbms_pipe",
    "dbms_alert",
    "dbms_scheduler",
    "dbms_job",
    "dbms_sql",
    "dbms_xmlgen",
    "dbms_xmlquery",
    "dbms_java",
    "dbms_aq",
    "dbms_aqadm",
    "dbms_backup_restore",
    "dbms_cloud",
  ],
  blockedFunctions: [],
  // Password hashes, database link passwords, stored credentials.
  blockedRelations: ["user$", "link$", "default_pwd$", "scheduler$_credential", "dba_users_with_defpwd"],
};
