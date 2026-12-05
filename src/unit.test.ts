import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { loadSettings } from "./config.js";
import { decryptCredentialsFile, encryptCredentialsFile } from "./dbeaver/credentials.js";
import { expandPath, jdbcUrlQuery, loadWorkspace, parseDataSources, parseJdbcUrl, type DbeaverConnection } from "./dbeaver/workspace.js";
import { toLikePattern } from "./drivers/postgres-catalog.js";
import { createDrivers } from "./drivers/index.js";
import { declareParams, mssqlOptionsFor } from "./drivers/mssql.js";
import { MysqlDriver, mysqlSslFor } from "./drivers/mysql.js";
import { oracleConnectString } from "./drivers/oracle.js";
import { describeVersion, pgFlavorOf, sslFor, type PgFlavor } from "./drivers/postgres.js";
import { catalogSql } from "./drivers/postgres-catalog.js";
import { ClickhouseDriver, clickhouseTlsFor, hasFormatClause } from "./drivers/clickhouse.js";
import { tableClauses } from "./drivers/clickhouse-catalog.js";
import { clickhouseDialect } from "./sql/clickhouse.js";
import { cell, formatResultSet } from "./format.js";
import { ConnectionRegistry } from "./registry.js";
import { createServer, splitQualified, unquoteIdent, VERSION } from "./server.js";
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

test("in URL mode the JDBC URL wins over stale host/port/database fields", () => {
  const cfg = (configurationType: string, url: string) => ({
    connections: {
      c: {
        provider: "postgresql",
        configuration: { configurationType, url, host: "old-host", port: "5432", database: "old_db" },
      },
    },
  });
  const [byUrl] = parseDataSources(cfg("URL", "jdbc:postgresql://new-host:6543/new_db"), "General", new Map());
  assert.deepEqual([byUrl.host, byUrl.port, byUrl.database, byUrl.urlMode], ["new-host", 6543, "new_db", true]);
  // Parts the URL leaves out fall back to driver defaults, not to the stale fields.
  const [bare] = parseDataSources(cfg("URL", "jdbc:postgresql://new-host"), "General", new Map());
  assert.deepEqual([bare.host, bare.port, bare.database], ["new-host", undefined, undefined]);
  // In host/port mode DBeaver also saves a URL; the fields win there.
  const [manual] = parseDataSources(cfg("MANUAL", "jdbc:postgresql://new-host:6543/new_db"), "General", new Map());
  assert.deepEqual([manual.host, manual.port, manual.database, manual.urlMode], ["old-host", 5432, "old_db", false]);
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
  assert.deepEqual(parseJdbcUrl("jdbc:sqlserver://db:1433;databaseName={sales;archive};encrypt=true"), { host: "db", port: 1433, database: "sales;archive" });
  assert.deepEqual(parseJdbcUrl("jdbc:sqlserver://db;databaseName={a}}b} ;encrypt=true"), { host: "db", port: undefined, database: "a}b" });
  assert.deepEqual(parseJdbcUrl("jdbc:jtds:sqlserver://h:1433/db;instance=I"), { host: "h\\I", port: 1433, database: "db" });
  assert.deepEqual(parseJdbcUrl("jdbc:oracle:thin:@//h:1521/svc"), { host: "h", port: 1521, database: "svc" });
  assert.deepEqual(parseJdbcUrl("jdbc:oracle:thin:@h:1521:ORCL"), { host: "h", port: 1521, database: "ORCL" });
  assert.deepEqual(parseJdbcUrl("jdbc:oracle:thin:@(DESCRIPTION=(ADDRESS=(HOST=h)))"), {});
  assert.deepEqual(parseJdbcUrl("jdbc:oracle:thin:@prod_alias"), {});
  assert.deepEqual(parseJdbcUrl("jdbc:clickhouse://ch:8123/core"), { host: "ch", port: 8123, database: "core" });
  assert.deepEqual(parseJdbcUrl("jdbc:clickhouse:https://ch:8443/core?ssl=true"), { host: "ch", port: 8443, database: "core" });
  assert.deepEqual(parseJdbcUrl("jdbc:ch://ch/core"), { host: "ch", port: undefined, database: "core" });
  assert.deepEqual(parseJdbcUrl("jdbc:redshift://c.abc.eu-west-1.redshift.amazonaws.com:5439/dev"), {
    host: "c.abc.eu-west-1.redshift.amazonaws.com",
    port: 5439,
    database: "dev",
  });
  assert.deepEqual(parseJdbcUrl("jdbc:edb://h:5444/edb"), { host: "h", port: 5444, database: "edb" });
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
  assert.equal(opts({ ...base, url: "jdbc:sqlserver://h;databaseName={x;encrypt=false};encrypt=strict" }).encrypt, "strict");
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
  const urlMode = { ...base, urlMode: true, url: "jdbc:oracle:thin:@(DESCRIPTION=(ADDRESS=(HOST=new)(PORT=1521)))" };
  assert.equal(oracleConnectString(urlMode).connectString, "(DESCRIPTION=(ADDRESS=(HOST=new)(PORT=1521)))");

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

test("TLS settings given only in the JDBC URL are honoured", () => {
  const conn = (provider: string, url: string, driverProperties: Record<string, string> = {}) => ({
    ...parseDataSources({ connections: { c: { provider, configuration: { url } } } }, "General", new Map())[0],
    driverProperties,
  });
  assert.deepEqual(jdbcUrlQuery("jdbc:mysql://h/db?sslMode=VERIFY_IDENTITY&x=a%20b&flag"), { sslMode: "VERIFY_IDENTITY", x: "a b", flag: "true" });
  assert.deepEqual(jdbcUrlQuery("jdbc:postgresql://h/db"), {});

  assert.deepEqual(mysqlSslFor(conn("mysql", "jdbc:mysql://db.example/app?sslMode=VERIFY_IDENTITY")), {
    ssl: { rejectUnauthorized: true, verifyIdentity: true },
    fallbackToPlain: false,
  });
  assert.deepEqual(mysqlSslFor(conn("mysql", "jdbc:mysql://db.example/app?useSSL=true&verifyServerCertificate=true")), {
    ssl: { rejectUnauthorized: true },
    fallbackToPlain: false,
  });
  assert.deepEqual(mysqlSslFor(conn("mysql", "jdbc:mysql://h/app?sslmode=disabled")), { fallbackToPlain: false }, "any spelling");
  // Driver properties win over the URL, the SSL tab over both.
  assert.deepEqual(mysqlSslFor(conn("mysql", "jdbc:mysql://h/app?sslMode=DISABLED", { sslMode: "REQUIRED" })).ssl, { rejectUnauthorized: false });

  assert.deepEqual(sslFor(conn("postgresql", "jdbc:postgresql://h/db?sslmode=verify-full")), {
    ssl: { rejectUnauthorized: true },
    fallbackToPlain: false,
  });
  assert.deepEqual(sslFor(conn("postgresql", "jdbc:postgresql://h/db?ssl=true")).ssl, { rejectUnauthorized: false });
  const tab = { postgre_ssl: { enabled: true, properties: { sslMode: "verify-full" } } };
  assert.deepEqual(sslFor({ ...conn("postgresql", "jdbc:postgresql://h/db?sslmode=require"), handlers: tab }).ssl, { rejectUnauthorized: true });

  assert.deepEqual(clickhouseTlsFor(conn("clickhouse", "jdbc:clickhouse://h:8443/db?ssl=true")), { https: true, verify: true });
  assert.deepEqual(clickhouseTlsFor(conn("clickhouse", "jdbc:clickhouse://h:8443/db?ssl=true&sslmode=NONE")), { https: true, verify: false });
});

/** A MysqlDriver with fake pools: getConnection hands out connection(), pool creations and ends are counted. */
function fakeMysql(connection: () => any) {
  const driver = new MysqlDriver();
  const counts = { created: 0, ended: 0 };
  (driver as any).createPool = async () => {
    counts.created++;
    await new Promise((resolve) => setTimeout(resolve, 10));
    return { pool: { getConnection: async () => connection(), end: async () => void counts.ended++ } };
  };
  return { driver, counts };
}

const mysqlConn = parseDataSources(
  { connections: { c: { provider: "mysql", driver: "mysql8", configuration: { host: "h" } } } },
  "General",
  new Map(),
)[0];

test("MySQL: concurrent first calls share one pool, and close ends it", async () => {
  const { driver, counts } = fakeMysql(() => ({
    query: async () => [[["8.4.0"]]],
    release() {},
    destroy() {},
  }));
  const flavors = await Promise.all([1, 2, 3].map(() => driver.flavor(mysqlConn)));
  assert.deepEqual(flavors, ["mysql", "mysql", "mysql"]);
  assert.equal(counts.created, 1);
  await driver.close();
  assert.equal(counts.ended, 1);
});

test("MySQL: a failed version query destroys its connection instead of returning it", async () => {
  const seen = { released: 0, destroyed: 0, timeout: undefined as number | undefined };
  const { driver } = fakeMysql(() => ({
    query: async (q: any) => {
      seen.timeout = q.timeout;
      throw new Error("injected failure");
    },
    release: () => void seen.released++,
    destroy: () => void seen.destroyed++,
  }));
  await assert.rejects(driver.flavor(mysqlConn), /injected failure/);
  await assert.rejects(driver.flavor(mysqlConn), /injected failure/);
  assert.deepEqual(seen, { released: 0, destroyed: 2, timeout: 15_000 });
  await driver.close();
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
      // PostgreSQL-family drivers of DBeaver's postgresql provider (23.1 plugin.xml), and Greenplum's own provider.
      timescale: { provider: "postgresql", driver: "postgres-timescale-jdbc", configuration: { host: "h" } },
      cockroach: { provider: "postgresql", driver: "postgres-cockroach-jdbc", configuration: { host: "h" } },
      yugabyte: { provider: "postgresql", driver: "postgres-yugabytedb-jdbc", configuration: { host: "h" } },
      redshift: { provider: "postgresql", driver: "postgres-redshift-jdbc", configuration: { url: "jdbc:redshift://h:5439/dev" } },
      greenplum: { provider: "greenplum", driver: "postgres-greenplum-jdbc", configuration: { host: "h" } },
      ch: { provider: "clickhouse", driver: "com_clickhouse", configuration: { host: "h" } },
      chLegacy: { provider: "clickhouse", driver: "yandex_clickhouse", configuration: { host: "h" } },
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
    timescale: "postgresql",
    cockroach: "postgresql",
    yugabyte: "postgresql",
    redshift: "postgresql",
    greenplum: "postgresql",
    ch: "clickhouse",
    chLegacy: "clickhouse",
  });
});

test("PostgreSQL-compatible servers are told apart by version()", () => {
  const versions: [string, PgFlavor, string][] = [
    ["PostgreSQL 16.4 on x86_64-pc-linux-musl, compiled by gcc", "postgresql", "PostgreSQL 16.4"],
    ["CockroachDB CCL v25.4.17 (x86_64-pc-linux-gnu, built 2026/09/01 00:00:00, go1.23)", "cockroachdb", "CockroachDB v25.4.17"],
    ["PostgreSQL 15.12-YB-2025.2.7.0-b0 on x86_64-pc-linux-gnu", "yugabytedb", "YugabyteDB 2025.2.7.0 (PostgreSQL 15.12)"],
    [
      "PostgreSQL 8.0.2 on i686-pc-linux-gnu, compiled by GCC gcc (GCC) 3.4.2 20041017 (Red Hat 3.4.2-6.fc3), Redshift 1.0.77467",
      "redshift",
      "Redshift 1.0.77467",
    ],
  ];
  for (const [version, flavor, described] of versions) {
    assert.equal(pgFlavorOf(version), flavor);
    assert.equal(describeVersion(version), described);
  }
  // Redshift's catalog is PostgreSQL 8.0's: the newer columns and functions are left out.
  const redshift = Object.values(catalogSql("redshift")).join("\n");
  for (const missing of ["relispartition", "attidentity", "attgenerated", "pg_total_relation_size", "pg_get_partkeydef", '"char"[]']) {
    assert.ok(!redshift.includes(missing), missing);
  }
  const crdb = catalogSql("cockroachdb");
  assert.match(crdb.LIST_TABLES, /relispartition IS NOT TRUE/);
  assert.match(crdb.LIST_SCHEMAS, /crdb_internal/);
  assert.deepEqual(catalogSql("yugabytedb"), catalogSql("postgresql"));
  const pg = createDrivers().find((d) => d.name === "postgresql")!;
  const gcloud = parseDataSources(
    { connections: { g: { provider: "postgresql", driver: "postgres-gcloud-jdbc", configuration: { host: "proj:region:inst" } } } },
    "General",
    new Map(),
  )[0];
  assert.match(String(pg.unsupportedReason(gcloud)), /Cloud SQL/);
});

test("ClickHouse: HTTP only, TLS from DBeaver settings, indexes and checks from CREATE TABLE", () => {
  const base = parseDataSources(
    { connections: { c: { provider: "clickhouse", driver: "com_clickhouse", configuration: { host: "h", port: "8123" } } } },
    "General",
    new Map(),
  )[0];
  const ch = createDrivers().find((d) => d.name === "clickhouse")!;
  assert.equal(ch.unsupportedReason(base), undefined);
  assert.match(String(ch.unsupportedReason({ ...base, port: 9000 })), /native protocol/);
  assert.deepEqual(clickhouseTlsFor(base), { https: false, verify: true });
  assert.deepEqual(clickhouseTlsFor({ ...base, driverProperties: { ssl: "true", sslmode: "none" } }), { https: true, verify: false });
  assert.equal(clickhouseTlsFor({ ...base, url: "jdbc:clickhouse:https://h:8443/db" }).https, true);

  const create =
    "CREATE TABLE core.vehicle (`id` UInt64, `year` Nullable(Int32), INDEX year_idx year TYPE minmax GRANULARITY 1, " +
    "INDEX `name, odd` lower(model) TYPE bloom_filter(0.01) GRANULARITY 4, CONSTRAINT vehicle_year_check CHECK year > 1950, " +
    "CONSTRAINT c2 ASSUME id IN (1, 2)) ENGINE = MergeTree ORDER BY id SETTINGS index_granularity = 8192";
  assert.deepEqual(tableClauses(create), {
    checks: [
      { name: "vehicle_year_check", type: "check", definition: "CHECK year > 1950" },
      { name: "c2", type: "assume", definition: "ASSUME id IN (1, 2)" },
    ],
    indexes: [
      { name: "year_idx", definition: "INDEX year_idx year TYPE minmax GRANULARITY 1" },
      { name: "name, odd", definition: "INDEX `name, odd` lower(model) TYPE bloom_filter(0.01) GRANULARITY 4" },
    ],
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

test("clickhouse guard: nested comments, heredocs, table functions that leave the server", () => {
  const ok = (sql: string) => checkSql(sql, { dialect: clickhouseDialect });
  const bad = (sql: string, re: RegExp) =>
    assert.throws(() => ok(sql), (e: Error) => e instanceof SqlRejected && re.test(e.message), sql);
  ok("SELECT count() FROM numbers(10)");
  ok("select 1 /* a /* nested */ ; still a comment */");
  ok("select $$it's; fine$$, 'x\\'; y'");
  ok("EXISTS TABLE core.policy");
  ok("SHOW TABLES FROM core");
  ok("select * from policy where policy_no = {p1:String}");
  bad("select 1 /* a /* nested */ */ ; drop table x", /one SQL statement/);
  bad("select * from url('http://169.254.169.254/latest/meta-data', 'TSV')", /url\(\)/);
  bad("select * from remoteSecure('other:9440', db.t, 'u', 'p')", /remotesecure\(\)/);
  bad("SELECT * FROM s3('https://bucket/x.csv')", /s3\(\)/);
  bad("select file('/etc/passwd')", /file\(\)/);
  bad("select * from system.named_collections", /named_collections/);
  bad("SYSTEM DROP DNS CACHE", /blocked/);
  bad("SET readonly = 0", /blocked/);
  bad("INSERT INTO t VALUES (1)", /read-only mode/);
  bad("select 1 into outfile 'x.csv'", /INTO OUTFILE/);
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
  assert.deepEqual(splitQualified("`core`.`policy`"), ["core", "policy"]);
  assert.deepEqual(splitQualified("`a``b`.`c``d`"), ["a`b", "c`d"]);
  assert.deepEqual(splitQualified("[core].[policy]"), ["core", "policy"]);
  assert.deepEqual(splitQualified("[a]]b].[c.d]"), ["a]b", "c.d"]);
  assert.equal(splitQualified("policy"), undefined);
  assert.equal(splitQualified('"my.table"'), undefined);
  assert.equal(unquoteIdent('"my.table"'), "my.table");
  assert.equal(unquoteIdent("`my.table`"), "my.table");
  assert.equal(unquoteIdent("[my.table]"), "my.table");
});

test("cells are shortened and JSON-safe", () => {
  assert.equal(cell("abcdef", 3), "abc…(+3 chars)");
  assert.equal(cell(new Date("2026-01-01T00:00:00Z"), 100), "2026-01-01T00:00:00.000Z");
  assert.equal(cell(Buffer.from([1, 2]), 100), "\\x0102");
  assert.deepEqual(cell({ a: 1 }, 100), { a: 1 });
  assert.deepEqual(cell({ a: 1n, arr: [2n] }, 100), { a: "1", arr: ["2"] });
  assert.equal(typeof cell({ a: "x".repeat(50) }, 10), "string");
  const json = formatResultSet(
    { columns: [{ name: "x", type: "json" }], rows: [[{ a: 1n }]], truncated: false, durationMs: 1 },
    { maxCellChars: 100, maxRows: 10 },
  );
  assert.deepEqual(JSON.parse(json).rows, [[{ a: "1" }]]);
});

test("MCP tool schemas are compatible with Antigravity / Gemini (no multi-type arrays, arrays have items)", async () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(VERSION, pkg.version);

  const { server } = createServer(loadSettings({ DBEAVER_MCP_ALLOW_WRITE: "true" }), createDrivers());
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1.0" });
  await Promise.all([server.connect(st), client.connect(ct)]);
  try {
    const { tools } = await client.listTools();
    const visit = (schema: any, path: string) => {
      if (!schema || typeof schema !== "object") return;
      assert.ok(!Array.isArray(schema.type), `${path} must not use a multi-type array (${JSON.stringify(schema.type)})`);
      if (schema.type === "array") {
        assert.ok(schema.items && typeof schema.items === "object", `${path} array must define items`);
      }
      if (schema.properties) {
        for (const [k, v] of Object.entries(schema.properties)) visit(v, `${path}.${k}`);
      }
      if (schema.items) visit(schema.items, `${path}[]`);
      if (Array.isArray(schema.anyOf)) schema.anyOf.forEach((s: any, i: number) => visit(s, `${path}.anyOf[${i}]`));
    };
    for (const tool of tools) visit(tool.inputSchema, tool.name);

    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    for (const name of ["run_query", "explain_query"]) {
      const params = (byName[name].inputSchema.properties as any).params;
      assert.ok(params.description, `${name}.params should have a description`);
      assert.deepEqual(
        params.items.anyOf.map((s: any) => s.type),
        ["string", "number", "boolean", "null"],
      );
    }
  } finally {
    await client.close();
    await server.close();
  }
});

test("guard: PostgreSQL U& Unicode escapes, wildcard functions, trailing comments after ';', T-SQL RECEIVE", () => {
  // PostgreSQL Unicode delimited identifiers cannot smuggle blocked functions or credential tables.
  for (const sql of [
    'SELECT U&"\\0064blink"(\'conn\', \'DELETE FROM t\')',
    'SELECT U&"#0064blink" UESCAPE \'#\'(\'conn\', \'DELETE FROM t\')',
    'SELECT U&"#0070g_read_file" UESCAPE /* comment */ \'#\'(\'x\')',
    'SELECT U&"#0070g_read_file" /* c1 */ UESCAPE /* outer /* inner */ */ \'#\'(\'x\')',
    'SELECT U&"#0070g_read_file" UESCAPE -- line comment\n \'#\'(\'x\')',
    'SELECT U&"\\+000070g_read_file"(\'/etc/passwd\')',
    'SELECT * FROM U&"\\0070g_authid"',
    "SELECT dblink_open('c', 'SELECT 1')",
    "SELECT lo_write(1, '\\x01')",
    "SELECT pg_file_write('a', 'b', false)",
    "SELECT pg_advisory_lock_shared(1)",
    "SELECT pg_try_advisory_lock(1)",
  ]) {
    assert.throws(() => checkSql(sql, { dialect: postgresDialect }), SqlRejected, sql);
  }
  assert.doesNotThrow(() => checkSql("SELECT U&'\\0061; drop table x'", { dialect: postgresDialect }));

  // Trailing comment after a single trailing semicolon is accepted and stripped cleanly.
  assert.equal(checkSql("SELECT 1; -- done"), "SELECT 1");
  assert.equal(checkSql("SELECT 1; /* done */"), "SELECT 1");
  assert.throws(() => checkSql("SELECT 1;; -- done"), SqlRejected);
  assert.throws(() => checkSql("SELECT 1; SELECT 2; -- done"), SqlRejected);

  // T-SQL Service Broker RECEIVE / SEND / THROW / RAISERROR are blocked in read-only mode.
  for (const sql of [
    "SELECT 1 RECEIVE * FROM dbo.q",
    "SELECT 1 SEND ON CONVERSATION @h MESSAGE TYPE [m]",
    "SELECT 1 THROW 50000, 'err', 1",
    "SELECT 1 RAISERROR('err', 16, 1)",
  ]) {
    assert.throws(() => checkSql(sql, { dialect: tsqlDialect }), SqlRejected, sql);
  }
});

test("expandPath, SQLite file URI decoding, and malformed port handling", () => {
  assert.equal(expandPath("~/a/b"), join(homedir(), "a/b"));
  assert.equal(expandPath("${user.home}/key"), join(homedir(), "key"));
  assert.equal(expandPath("file:/tmp/ca%20cert.pem"), "/tmp/ca cert.pem");
  assert.deepEqual(parseJdbcUrl("jdbc:sqlite:file:/tmp/my%20app.db?mode=ro"), { database: "/tmp/my app.db" });
  assert.deepEqual(parseJdbcUrl("jdbc:sqlite:file:///tmp/app.db"), { database: "/tmp/app.db" });
  assert.deepEqual(parseJdbcUrl("jdbc:sqlite:file:app.db?mode=ro"), { database: "app.db" });
  if (process.platform === "win32") {
    assert.deepEqual(parseJdbcUrl("jdbc:sqlite:file:///C:/data/app.db"), { database: "C:\\data\\app.db" });
    assert.deepEqual(parseJdbcUrl("jdbc:sqlite:file:///C:/data/My%20App.db?mode=ro"), { database: "C:\\data\\My App.db" });
    assert.deepEqual(parseJdbcUrl("jdbc:sqlite:file:/C:/data/app.db"), { database: "C:\\data\\app.db" });
    assert.deepEqual(parseJdbcUrl("jdbc:sqlite:file://fileserver/share/app.db"), { database: "\\\\fileserver\\share\\app.db" });
  }
  const [conn] = parseDataSources(
    {
      connections: {
        c: { provider: "postgresql", configuration: { host: "h", port: "not-a-port", url: "jdbc:postgresql://h:5439/db" } },
      },
    },
    "General",
    new Map(),
  );
  assert.equal(conn.port, 5439);
});

test("PostgreSQL catalog allows explicit system schemas in list_tables and find_columns", () => {
  const sql = catalogSql("postgresql");
  assert.match(sql.LIST_TABLES, /n\.nspname = \$2 OR \(\$2::text IS NULL AND/);
  assert.match(sql.FIND_COLUMNS, /n\.nspname = \$2 OR \(\$2::text IS NULL AND/);
});

test("ClickHouse explain analyze works on read-only profiles without sending wait_end_of_query", async () => {
  const driver = new ClickhouseDriver();
  const seenSettings: Record<string, unknown>[] = [];
  const fakeClient = {
    query: async ({ clickhouse_settings }: any) => {
      seenSettings.push({ ...clickhouse_settings });
      if (Object.keys(clickhouse_settings ?? {}).length) {
        throw new Error("Cannot modify 'readonly' setting in readonly mode");
      }
      return {
        stream: async function* () {
          yield [{ json: () => ["explain"] }, { json: () => ["String"] }, { json: () => ["ReadFromMergeTree"] }];
        },
        close: () => {},
      };
    },
    exec: async ({ clickhouse_settings }: any) => {
      seenSettings.push({ ...clickhouse_settings });
      if (Object.keys(clickhouse_settings ?? {}).length) {
        throw new Error("Cannot modify 'wait_end_of_query' setting in readonly mode");
      }
      return {
        stream: (async function* () {})(),
        summary: { read_rows: "5", read_bytes: "40", result_rows: "1", elapsed_ns: "2000000" },
      };
    },
    close: async () => {},
  };
  (driver as any).client = async () => fakeClient;
  const conn = parseDataSources(
    { connections: { c: { provider: "clickhouse", driver: "com_clickhouse", configuration: { host: "ch", port: "8123" } } } },
    "General",
    new Map(),
  )[0];
  const out = await driver.explain(conn, "SELECT 1", [], true, 5000);
  assert.match(out, /ReadFromMergeTree/);
  assert.match(out, /read 5 rows/);
  assert.deepEqual(seenSettings[seenSettings.length - 1], {}, "exec must not send wait_end_of_query when settingsLocked");

  // Queries with tables/columns named `format` must not be confused with a FORMAT clause.
  assert.equal(hasFormatClause("SELECT * FROM `format` f"), false);
  assert.equal(hasFormatClause('SELECT * FROM "format" f'), false);
  assert.equal(hasFormatClause("SELECT * FROM format f"), false);
  assert.equal(hasFormatClause("SELECT * FROM db.format f"), false);
  assert.equal(hasFormatClause("SELECT * FROM a JOIN format f ON a.id = f.id"), false);
  assert.equal(hasFormatClause("SELECT 1 AS format"), false);
  assert.equal(hasFormatClause("SELECT 1 FORMAT TabSeparated"), true);
  assert.equal(hasFormatClause("SELECT * FROM t FORMAT JSONEachRow -- trailing"), true);
  await assert.doesNotReject(() => driver.explain(conn, "SELECT * FROM `format` f", [], true, 5000));

  // FORMAT clause rejection must happen before sending EXPLAIN to the server.
  const beforeCalls = seenSettings.length;
  await assert.rejects(() => driver.explain(conn, "SELECT 1 FORMAT TabSeparated", [], true, 5000), /FORMAT/);
  assert.equal(seenSettings.length, beforeCalls, "must reject FORMAT before querying ClickHouse");
  await driver.close();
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
