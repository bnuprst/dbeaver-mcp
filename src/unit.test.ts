import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadSettings } from "./config.js";
import { decryptCredentialsFile, encryptCredentialsFile } from "./dbeaver/credentials.js";
import { loadWorkspace, parseDataSources, parseJdbcUrl, type DbeaverConnection } from "./dbeaver/workspace.js";
import { toLikePattern } from "./drivers/postgres-catalog.js";
import { createDrivers } from "./drivers/index.js";
import { declareParams, mssqlOptionsFor } from "./drivers/mssql.js";
import { mysqlSslFor } from "./drivers/mysql.js";
import { oracleConnectString } from "./drivers/oracle.js";
import { sslFor } from "./drivers/postgres.js";
import { cell } from "./format.js";
import { ConnectionRegistry } from "./registry.js";
import { splitQualified } from "./server.js";
import { PLAIN_LEXER, type Dialect } from "./sql/dialect.js";
import { checkSql, SqlRejected } from "./sql/guard.js";
import { mysqlDialect } from "./sql/mysql.js";
import { oracleDialect } from "./sql/oracle.js";
import { postgresDialect } from "./sql/postgres.js";
import { sqliteDialect } from "./sql/sqlite.js";
import { tsqlDialect } from "./sql/tsql.js";

test("credentials round-trip with DBeaver's key", () => {
  const content = { "postgres-jdbc-1": { "#connection": { user: "qa", password: "p@ss" } } };
  assert.deepEqual(decryptCredentialsFile(encryptCredentialsFile(content)), content);
});

test("decrypts a file produced by DBeaver's algorithm (openssl-compatible)", () => {
  // Same bytes `openssl aes-128-cbc -K babb4a9f774ab853c96c2d653dfe544a -iv 00..00` produces.
  const iv = Buffer.alloc(16);
  const body = Buffer.from("6d838697edff670e2cd5a6cb3219129f", "hex");
  assert.deepEqual(decryptCredentialsFile(Buffer.concat([iv, body])), {});
});

test("parses data-sources.json with saved credentials, URL mode and connection types", () => {
  const json = {
    "connection-types": { prod: { name: "Production", "confirm-execute": true }, uat: { "confirm-execute": true } },
    connections: {
      "postgres-jdbc-a": {
        provider: "postgresql",
        driver: "postgres-jdbc",
        name: "Local",
        folder: "QA",
        configuration: {
          host: "localhost",
          port: "5433",
          database: "ins",
          type: "dev",
          properties: { sslmode: "require" },
          bootstrap: { defaultSchema: "core" },
        },
      },
      "postgres-jdbc-b": {
        provider: "postgresql",
        driver: "postgres-jdbc",
        name: "By URL",
        "read-only": true,
        configuration: { url: "jdbc:postgresql://db.example.com:6543/policies?ssl=true", type: "uat" },
      },
    },
  };
  const creds = new Map([["postgres-jdbc-a", { user: "qa", password: "x" }]]);
  const [a, b] = parseDataSources(json, "General", creds);
  assert.equal(a.user, "qa");
  assert.equal(a.password, "x");
  assert.equal(a.port, 5433);
  assert.equal(a.folder, "QA");
  assert.equal(a.defaultSchema, "core");
  assert.equal(a.confirmExecute, false);
  assert.equal(b.host, "db.example.com");
  assert.equal(b.port, 6543);
  assert.equal(b.database, "policies");
  assert.equal(b.readOnly, true);
  assert.equal(b.confirmExecute, true, "custom type with confirm-execute counts as prod-like");
});

test("each data-sources file uses its own credentials file", () => {
  const ws = mkdtempSync(join(tmpdir(), "dbeaver-ws-"));
  const meta = join(ws, "General", ".dbeaver");
  mkdirSync(meta, { recursive: true });
  const conn = (id: string) => ({ connections: { [id]: { provider: "postgresql", name: id, configuration: { host: "h" } } } });
  writeFileSync(join(meta, "data-sources.json"), JSON.stringify(conn("a")));
  writeFileSync(join(meta, "data-sources-2.json"), JSON.stringify(conn("b")));
  writeFileSync(join(meta, "credentials-config.json"), encryptCredentialsFile({ a: { "#connection": { user: "ua" } } }));
  writeFileSync(join(meta, "credentials-config-2.json"), encryptCredentialsFile({ b: { "#connection": { user: "ub" } } }));
  const { connections, warnings } = loadWorkspace(ws);
  rmSync(ws, { recursive: true, force: true });
  assert.deepEqual(warnings, []);
  assert.deepEqual(connections.map((c) => [c.id, c.user]).sort(), [["a", "ua"], ["b", "ub"]]);
});

test("parseJdbcUrl knows the URL shapes of supported engines", () => {
  assert.deepEqual(parseJdbcUrl("jdbc:postgresql://[::1]/db"), { host: "::1", port: undefined, database: "db" });
  assert.deepEqual(parseJdbcUrl("jdbc:mysql://x/y"), { host: "x", port: undefined, database: "y" });
  assert.deepEqual(parseJdbcUrl("jdbc:mariadb://db.local:3307/core?useSSL=true"), { host: "db.local", port: 3307, database: "core" });
  assert.deepEqual(parseJdbcUrl("jdbc:mysql:loadbalance://h1:3306,h2:3306/app"), { host: "h1", port: 3306, database: "app" });
  assert.deepEqual(parseJdbcUrl("jdbc:mysql://h"), { host: "h", port: undefined, database: undefined });
  assert.deepEqual(parseJdbcUrl("jdbc:sqlite:C:\\data\\app.db"), { database: "C:\\data\\app.db" });
  assert.deepEqual(parseJdbcUrl("jdbc:sqlite:file:/tmp/app.db?mode=ro"), { database: "/tmp/app.db" });
  assert.deepEqual(parseJdbcUrl("jdbc:sqlserver://db.local:1444;databaseName=ins;encrypt=true"), { host: "db.local", port: 1444, database: "ins" });
  assert.deepEqual(parseJdbcUrl("jdbc:sqlserver://h\\SQLEXPRESS;DatabaseName=x"), { host: "h\\SQLEXPRESS", port: undefined, database: "x" });
  assert.deepEqual(parseJdbcUrl("jdbc:sqlserver://;serverName=h;portNumber=1500"), { host: "h", port: 1500, database: undefined });
  assert.deepEqual(parseJdbcUrl("jdbc:jtds:sqlserver://h:1433/db;instance=I"), { host: "h\\I", port: 1433, database: "db" });
  assert.deepEqual(parseJdbcUrl("jdbc:oracle:thin:@//h:1521/svc"), { host: "h", port: 1521, database: "svc" });
  assert.deepEqual(parseJdbcUrl("jdbc:oracle:thin:@h:1521:ORCL"), { host: "h", port: 1521, database: "ORCL" });
  assert.deepEqual(parseJdbcUrl("jdbc:oracle:thin:@(DESCRIPTION=(ADDRESS=(HOST=h)))"), {});
  assert.deepEqual(parseJdbcUrl("jdbc:oracle:thin:@prod_alias"), {});
});

test("SQL Server settings follow the Microsoft JDBC driver", () => {
  const base = parseDataSources(
    { connections: { c: { provider: "sqlserver", driver: "microsoft", configuration: { host: "h", database: "db" } } } },
    "General",
    new Map(),
  )[0];
  const opts = (c: DbeaverConnection) => mssqlOptionsFor(c) as Record<string, unknown>;
  assert.deepEqual(opts(base), { port: 1433, database: "db", encrypt: true, trustServerCertificate: false, serverHost: "h" }, "encrypted by default");
  assert.equal(opts({ ...base, driverProperties: { encrypt: "false" } }).encrypt, false);
  assert.equal(opts({ ...base, driverProperties: { TrustServerCertificate: "TRUE" } }).trustServerCertificate, true);
  assert.equal(opts({ ...base, url: "jdbc:sqlserver://h;trustServerCertificate=true;encrypt=strict" }).encrypt, "strict");
  assert.equal(opts({ ...base, handlers: { mssql_ssl: { enabled: true, properties: { sslTrustServerCertificate: "true" } } } }).trustServerCertificate, true);
  const named = opts({ ...base, host: "h\\SQLEXPRESS" });
  assert.equal(named.instanceName, "SQLEXPRESS");
  assert.equal(named.port, undefined, "a named instance without a port is looked up through SQL Browser");
  assert.equal(opts({ ...base, driver: "jtds" }).encrypt, false, "jTDS does not encrypt unless asked");
  assert.equal(declareParams([5, "it's", null, true]), "DECLARE @p1 bigint = 5, @p2 nvarchar(max) = N'it''s', @p3 nvarchar(max) = NULL, @p4 bit = 1; ");
});

test("Oracle connect strings for DBeaver's Basic, TNS and Custom modes", () => {
  const base = parseDataSources(
    { connections: { c: { provider: "oracle", driver: "oracle_thin", configuration: { host: "h", port: "1522", database: "FREEPDB1" } } } },
    "General",
    new Map(),
  )[0];
  assert.deepEqual(oracleConnectString(base), { connectString: "h:1522/FREEPDB1" });
  const sid = oracleConnectString({ ...base, providerProperties: { "@dbeaver-sid-service@": "SID" } });
  assert.match(sid.connectString, /\(HOST=h\)\(PORT=1522\).*\(SID=FREEPDB1\)/);
  const tns = { "@dbeaver-connection-type@": "TNS", "@dbeaver-tns-path@": "/etc/tns" };
  assert.deepEqual(oracleConnectString({ ...base, database: "PROD", providerProperties: tns }), { connectString: "PROD", configDir: "/etc/tns" });
  const custom = { ...base, host: undefined, url: "jdbc:oracle:thin:@db:1521:ORCL" };
  assert.match(oracleConnectString(custom).connectString, /\(HOST=db\)\(PORT=1521\).*\(SID=ORCL\)/);
  assert.equal(oracleConnectString({ ...custom, url: "jdbc:oracle:thin:@//db:1521/svc" }).connectString, "db:1521/svc");

  const oracle = createDrivers().find((d) => d.name === "oracle")!;
  assert.equal(oracle.unsupportedReason(base), undefined);
  assert.match(String(oracle.unsupportedReason({ ...base, authProperties: { "oracle.logon-as": "SYSDBA" } })), /SYSDBA/);
  assert.match(String(oracle.unsupportedReason({ ...base, authModel: "oracle_os" })), /not supported/);
});

test("SSL settings for MySQL follow Connector/J's sslMode", () => {
  const base = parseDataSources(
    { connections: { c: { provider: "mysql", driver: "mysql8", configuration: { host: "h" } } } },
    "General",
    new Map(),
  )[0];
  assert.deepEqual(mysqlSslFor(base), { ssl: { rejectUnauthorized: false }, fallbackToPlain: true }, "PREFERRED by default");
  assert.deepEqual(mysqlSslFor({ ...base, driverProperties: { useSSL: "false" } }), { fallbackToPlain: false });
  assert.deepEqual(mysqlSslFor({ ...base, driverProperties: { sslMode: "REQUIRED" } }).ssl, { rejectUnauthorized: false });
  assert.deepEqual(mysqlSslFor({ ...base, driverProperties: { sslMode: "VERIFY_IDENTITY" } }).ssl, {
    rejectUnauthorized: true,
    verifyIdentity: true,
  });
  const handler = { mysql_ssl: { enabled: true, properties: { "ssl.verify.server": "true" } } };
  assert.deepEqual(mysqlSslFor({ ...base, handlers: handler }).ssl, { rejectUnauthorized: true });
});

test("each DBeaver connection goes to the driver for its engine", () => {
  const json = {
    connections: {
      pg: { provider: "postgresql", driver: "postgres-jdbc", configuration: { host: "h" } },
      my: { provider: "mysql", driver: "mysql8", configuration: { host: "h" } },
      maria: { provider: "mysql", driver: "mariaDB", configuration: { host: "h" } },
      lite: { provider: "sqlite", driver: "sqlite_jdbc", configuration: { database: "x.db" } },
      oldLite: { provider: "generic", driver: "sqlite_jdbc", configuration: { url: "jdbc:sqlite:x.db" } },
      ora: { provider: "oracle", driver: "oracle_thin", configuration: { host: "h" } },
      ms: { provider: "sqlserver", driver: "microsoft", configuration: { host: "h" } },
      msGeneric: { provider: "mssql", driver: "mssql_jdbc_ms_new", configuration: { host: "h" } },
      sybase: { provider: "mssql", driver: "sybase_jtds", configuration: { host: "h" } },
      db2: { provider: "db2", driver: "db2_iseries", configuration: { host: "h" } },
    },
  };
  const drivers = createDrivers();
  const engine = Object.fromEntries(
    parseDataSources(json, "General", new Map()).map((c) => [c.id, drivers.find((d) => d.accepts(c))?.name]),
  );
  assert.deepEqual(engine, {
    pg: "postgresql",
    my: "mysql",
    maria: "mysql",
    lite: "sqlite",
    oldLite: "sqlite",
    ora: "oracle",
    ms: "sqlserver",
    msGeneric: "sqlserver",
    sybase: undefined,
    db2: undefined,
  });
});

test("SQL Server logins only; guard-only engines can be refused", () => {
  const ws = mkdtempSync(join(tmpdir(), "dbeaver-ws-"));
  const meta = join(ws, "General", ".dbeaver");
  mkdirSync(meta, { recursive: true });
  const ms = (cfg: Record<string, unknown>) => ({ provider: "sqlserver", driver: "microsoft", configuration: { host: "h", ...cfg } });
  writeFileSync(
    join(meta, "data-sources.json"),
    JSON.stringify({
      connections: {
        sql: ms({ "auth-model": "sqlserver_database" }),
        windows: ms({ "auth-model": "sqlserver_windows" }),
        integrated: ms({ properties: { integratedSecurity: "true" } }),
      },
    }),
  );
  const reasons = (env: Record<string, string>) =>
    Object.fromEntries(
      new ConnectionRegistry(loadSettings({ DBEAVER_WORKSPACE: ws, ...env }), createDrivers()).load(true).views.map((v) => [v.conn.id, v.unavailable]),
    );
  const open = reasons({});
  assert.equal(open.sql, undefined);
  assert.match(String(open.windows), /sqlserver_windows.*not supported/);
  assert.match(String(open.integrated), /Windows authentication/);
  assert.match(String(reasons({ DBEAVER_MCP_REQUIRE_DB_READONLY: "true" }).sql), /cannot enforce read-only/);
  rmSync(ws, { recursive: true, force: true });
});

test("SSL settings map like libpq", () => {
  const base = parseDataSources(
    { connections: { c: { provider: "postgresql", configuration: { host: "h" } } } },
    "General",
    new Map(),
  )[0];
  assert.equal(sslFor(base).ssl, false);
  assert.deepEqual(sslFor({ ...base, driverProperties: { sslmode: "require" } }).ssl, { rejectUnauthorized: false });
  assert.equal(sslFor({ ...base, driverProperties: { sslmode: "prefer" } }).fallbackToPlain, true);
  const handler = { postgre_ssl: { enabled: true, properties: { sslMode: "verify-full" } } };
  assert.deepEqual(sslFor({ ...base, handlers: handler }).ssl, { rejectUnauthorized: true });
  assert.deepEqual(sslFor({ ...base, handlers: { postgre_ssl: { enabled: true, properties: {} } } }).ssl, {
    rejectUnauthorized: false,
  });
});

test("guard allows reads", () => {
  for (const sql of [
    "select 1",
    "  SELECT * FROM core.policy;  ",
    "with x as (select 1) select * from x",
    "(select 1) union (select 2)",
    "explain select 1",
    "show search_path",
    "values (1)",
    "table core.policy",
    "select ';' as semicolon, 'dblink(' as text",
    "select $$ ; drop table x $$",
    "select 1 -- ; delete",
    "select /* ; */ 1",
    "select e'it\\'s ; fine'",
    "select my_dblink_helper(1)",
  ]) {
    assert.doesNotThrow(() => checkSql(sql), sql);
  }
});

test("guard rejects writes, multiple statements and escapes", () => {
  for (const sql of [
    "insert into t values (1)",
    "update t set a = 1",
    "delete from t",
    "drop table t",
    "truncate t",
    "copy t to '/tmp/x'",
    "set role postgres",
    "commit",
    "begin",
    "select 1; delete from t",
    "select 1 /* x */ ; select 2",
    "select dblink_exec('dbname=x', 'delete from t')",
    'select "DBLINK_EXEC"(\'x\', \'y\')',
    "select pg_read_file('/etc/passwd')",
    "select pg_terminate_backend(123)",
    "select set_config('default_transaction_read_only', 'off', false)",
    "select * from pg_authid",
    "select rolpassword from pg_catalog.pg_shadow",
    "select pg_sleep(100)",
    "",
    "   ;  ",
  ]) {
    assert.throws(() => checkSql(sql), SqlRejected, sql);
  }
});

test("write mode still blocks transaction control and dangerous functions", () => {
  assert.doesNotThrow(() => checkSql("update t set a = 1", { allowWrite: true }));
  assert.throws(() => checkSql("commit", { allowWrite: true }), SqlRejected);
  assert.throws(() => checkSql("update t set a = 1; delete from t", { allowWrite: true }), SqlRejected);
  assert.throws(() => checkSql("select dblink('x','y')", { allowWrite: true }), SqlRejected);
});

test("guard follows the dialect it is given", () => {
  const plain: Dialect = {
    ...postgresDialect,
    name: "plain",
    lexer: PLAIN_LEXER,
    readKeywords: ["select"],
    blockedFunctions: ["sleep"],
    blockedRelations: [],
  };
  assert.throws(() => checkSql("select $$ ; $$", { dialect: plain }), /one SQL statement/, "no dollar quoting");
  assert.throws(() => checkSql("show tables", { dialect: plain }), /Allowed: SELECT\./);
  assert.throws(() => checkSql("select sleep(5)", { dialect: plain }), /sleep\(\) is blocked/);
  assert.doesNotThrow(() => checkSql("select * from pg_authid", { dialect: plain }));
  assert.doesNotThrow(() => checkSql("select dblink('x')", { dialect: plain }));
});

test("mysql guard: allows reads, sees through MySQL quoting and executable comments", () => {
  const mysql = { dialect: mysqlDialect };
  for (const sql of [
    "select 1",
    "show tables",
    "describe core.policy",
    "desc core.policy",
    "select 'it\\'s ; fine'",
    "select 'a\\'; delete from t; -- '",
    'select "a\\"b"',
    "select 1 # ; delete",
    "select 1 -- ; delete",
    "select 1--1",
    "select `weird;name` from t",
    "select /*+ MAX_EXECUTION_TIME(100) */ 1",
    "select * from mysql_user",
  ]) {
    assert.doesNotThrow(() => checkSql(sql, mysql), sql);
  }
  for (const sql of [
    "insert into t values (1)",
    "set autocommit = 1",
    "use other_db",
    "start transaction",
    "select * from t into outfile '/tmp/x'",
    "select * into   dumpfile '/tmp/x' from t",
    "load data infile '/etc/passwd' into table t",
    "select load_file('/etc/passwd')",
    "select `SLEEP`(10)",
    "select benchmark(1000000000, md5('x'))",
    "select * from mysql.user",
    "select * from `mysql` . `user`",
    "select 1 /*! ; delete from t */",
    "select 1 /*!50000 , sleep(10) */",
    "select 1--1; delete from t",
    "select 'a\\\\'; delete from t; -- '",
  ]) {
    assert.throws(() => checkSql(sql, mysql), SqlRejected, sql);
  }
  assert.doesNotThrow(() => checkSql("update t set a = 1", { ...mysql, allowWrite: true }));
  assert.throws(() => checkSql("set global x = 1", { ...mysql, allowWrite: true }), SqlRejected);
});

test("sqlite guard", () => {
  const sqlite = { dialect: sqliteDialect };
  for (const sql of ["select 1", "select [a;b] from t", "with x as (select 1) select * from x", "explain query plan select 1"]) {
    assert.doesNotThrow(() => checkSql(sql, sqlite), sql);
  }
  for (const sql of [
    "attach database '/tmp/x.db' as x",
    "vacuum into '/tmp/copy.db'",
    "pragma writable_schema = 1",
    "select load_extension('x')",
    "select [load_extension]('x')",
    "begin",
    "delete from t",
  ]) {
    assert.throws(() => checkSql(sql, sqlite), SqlRejected, sql);
  }
  assert.throws(() => checkSql("vacuum into 'x'", { ...sqlite, allowWrite: true }), SqlRejected);
});

test("sql server guard: one SELECT, even without ';' between statements", () => {
  const tsql = { dialect: tsqlDialect };
  for (const sql of [
    "select top 10 * from core.policy",
    "with x as (select 1 as a) select * from x",
    "select [update], [into] from t",
    'select "delete" from t',
    "select * from t order by id offset 10 rows fetch next 5 rows only",
    "select 1 /* nested /* comment */ delete */",
    "select 1 /* /* */ ; delete from t */",
    "select N'it''s; delete' as s",
    "select * from t for json path",
  ]) {
    assert.doesNotThrow(() => checkSql(sql, tsql), sql);
  }
  for (const sql of [
    "select 1 delete from t",
    "select 1\ndrop table t",
    "select * into t2 from t",
    "select 1 exec xp_cmdshell 'dir'",
    "select * from openrowset('SQLNCLI', 'x', 'select 1')",
    "select * from openquery(lnk, 'select 1')",
    "select * from master.dbo.xp_dirtree",
    "select 1 commit",
    "select 1 begin tran",
    "select 1 waitfor delay '00:00:10'",
    "select next value for s",
    "exec('select 1')",
    "set rowcount 0",
    "select * from sys.sql_logins",
    "select * from [sys].[sql_logins]",
  ]) {
    assert.throws(() => checkSql(sql, tsql), SqlRejected, sql);
  }
  const write = { ...tsql, allowWrite: true };
  assert.doesNotThrow(() => checkSql("update t set a = 1", write));
  assert.doesNotThrow(() => checkSql("exec dbo.recalc 5", write));
  for (const sql of ["update t set a = 1 commit", "exec('drop table t')", "exec sp_executesql N'x'", "exec xp_cmdshell 'dir'", "execute as user = 'dbo'", "use master"]) {
    assert.throws(() => checkSql(sql, write), SqlRejected, sql);
  }
});

test("oracle guard: q-quotes, autonomous transactions, PL/SQL packages", () => {
  const ora = { dialect: oracleDialect };
  for (const sql of [
    "select * from core.policy fetch first 10 rows only",
    "select q'[it's; delete]' from dual",
    "select nq'{x;y}' from dual",
    "select seq'x' from dual",
    "select * from all_users",
    "select dbms_xplan.format_number(1) from dual",
  ]) {
    assert.doesNotThrow(() => checkSql(sql, ora), sql);
  }
  for (const sql of [
    "select q'[x]'; delete from t",
    "with function f return number is pragma autonomous_transaction; begin return 1; end; select f from dual",
    "select utl_http.request('http://x') from dual",
    "select dbms_lock.sleep(10) from dual",
    "select * from sys.user$",
    "alter session set current_schema = x",
    "set transaction read write",
    "lock table t in exclusive mode",
    "begin null; end;",
    "delete from t",
  ]) {
    assert.throws(() => checkSql(sql, ora), SqlRejected, sql);
  }
  assert.doesNotThrow(() => checkSql("update t set a = 1", { ...ora, allowWrite: true }));
  assert.throws(() => checkSql("alter session set sql_trace = true", { ...ora, allowWrite: true }), SqlRejected);
});

test("like patterns", () => {
  assert.equal(toLikePattern("policy_id"), "%policy\\_id%");
  assert.equal(toLikePattern("pol*"), "pol%");
  assert.equal(toLikePattern("%x_y%"), "%x_y%");
  assert.equal(toLikePattern("  "), null);
});

test("qualified names", () => {
  assert.deepEqual(splitQualified("core.policy"), ["core", "policy"]);
  assert.deepEqual(splitQualified('"My Schema"."Po.licy"'), ["My Schema", "Po.licy"]);
  assert.equal(splitQualified("policy"), undefined);
});

test("cells are shortened and JSON-safe", () => {
  assert.equal(cell("abcdef", 3), "abc…(+3 chars)");
  assert.equal(cell(new Date("2026-01-01T00:00:00Z"), 100), "2026-01-01T00:00:00.000Z");
  assert.equal(cell(Buffer.from([1, 2]), 100), "\\x0102");
  assert.deepEqual(cell({ a: 1 }, 100), { a: 1 });
  assert.equal(typeof cell({ a: "x".repeat(50) }, 10), "string");
});

test("settings defaults are read-only and bounded", () => {
  const s = loadSettings({});
  assert.equal(s.allowWrite, false);
  assert.equal(s.requireDbReadOnly, false);
  assert.equal(s.defaultRows, 100);
  assert.equal(s.maxRows, 1000);
  const t = loadSettings({ DBEAVER_MCP_ALLOW_WRITE: "true", DBEAVER_MCP_MAX_ROWS: "50", DBEAVER_MCP_CONNECTIONS: "a, b" });
  assert.equal(t.allowWrite, true);
  assert.equal(t.defaultRows, 50);
  assert.deepEqual(t.allowConnections, ["a", "b"]);
});
