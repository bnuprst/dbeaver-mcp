/**
 * The same tool-level checks against every supported engine: the real server over
 * stdio, a fake DBeaver workspace, and the official MCP client.
 *
 * SQLite always runs (the test builds its own file). The others need a database
 * loaded with the matching fixture and are skipped unless their variable is set:
 *   TEST_PG_HOST=localhost TEST_PG_PORT=5432        test/fixture.sql
 *   TEST_MYSQL=localhost:3306                       test/fixture.mysql.sql (MySQL 8+)
 *   TEST_MARIADB=localhost:3307                     test/fixture.mysql.sql (MariaDB 10.6+)
 *   TEST_MSSQL=localhost:1433                       test/fixture.mssql.sql (SQL Server 2017+)
 *   TEST_ORACLE=localhost:1521                      test/fixture.oracle.sql (Oracle 19c+; service FREEPDB1 or TEST_ORACLE_SERVICE)
 *   TEST_CLICKHOUSE=localhost:8123                  test/fixture.clickhouse.sql (ClickHouse 25.8+, HTTP port)
 *   TEST_TIMESCALE=localhost:5432                   test/fixture.sql (TimescaleDB, database postgres)
 *   TEST_COCKROACH=localhost:26257                  test/fixture.cockroach.sql (CockroachDB, database defaultdb)
 *   TEST_YUGABYTE=localhost:5433                    test/fixture.sql (YugabyteDB YSQL, database yugabyte)
 * With TEST_SSH=localhost:22 each of these that runs in test/compose.yml is tested once
 * more through an SSH tunnel (user "tunnel", password "tunnel pass"), which reaches the
 * database by its compose service name.
 * test/compose.yml starts all of them; the README shows how to load the fixtures.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { encryptCredentialsFile } from "./dbeaver/credentials.js";
import { parseDataSources, type DbeaverConnection } from "./dbeaver/workspace.js";
import { createDrivers } from "./drivers/index.js";
import type { ReadOnlyEnforcement } from "./drivers/types.js";

const SERVER = fileURLToPath(new URL("./index.js", import.meta.url));
const FIXTURES = fileURLToPath(new URL("../test/", import.meta.url));
const USER = "app_rw";
const PASSWORD = "s3cret pass";

interface Engine {
  name: string;
  skip: string | false;
  /** DBeaver connection configuration (without type). */
  provider: string;
  driver: string;
  configuration: () => Record<string, unknown>;
  engine: string;
  paramStyle: string;
  /** Schema holding the fixture. */
  schema: string;
  /** Placeholder for the first parameter, a text value. */
  p1: string;
  /** Placeholder for the first parameter, an integer (ClickHouse placeholders are typed). */
  p1Int?: string;
  /** Has foreign and unique keys. */
  relational?: boolean;
  /** Reports how many rows a write changed. */
  rowsAffected?: boolean;
  /** Address of the database as the compose SSH server sees it. */
  internal?: string;
  /** Saved secrets of the connection's network handlers, as in credentials-config.json. */
  networkSecrets?: Record<string, Record<string, string>>;
  /** Has table and column comments. */
  comments: boolean;
  /** A query that runs far longer than the 1.5 s limit. */
  slowQuery: string;
  enforcement: ReadOnlyEnforcement;
  /** How the engine stores an unquoted name (Oracle: uppercase). */
  id: (name: string) => string;
  setup?: () => void;
}

const asIs = (name: string) => name;

function hostPort(value: string | undefined): { host?: string; port?: string } {
  const [host, port] = (value ?? "").split(":");
  return { host: host || undefined, port };
}

const sqliteDir = mkdtempSync(join(tmpdir(), "dbeaver-mcp-sqlite-"));
const sqliteFile = join(sqliteDir, "insurance.db");
const hasNodeSqlite = (() => {
  try {
    return Boolean((process as any).getBuiltinModule?.("node:sqlite")?.DatabaseSync);
  } catch {
    return false;
  }
})();

const mysql = hostPort(process.env.TEST_MYSQL);
const mariadb = hostPort(process.env.TEST_MARIADB);
const mssql = hostPort(process.env.TEST_MSSQL);
const oracle = hostPort(process.env.TEST_ORACLE);
const clickhouse = hostPort(process.env.TEST_CLICKHOUSE);
const ssh = hostPort(process.env.TEST_SSH);
// The compose SSH server's host key is not in known_hosts.
process.env.DBEAVER_MCP_SSH_ACCEPT_UNKNOWN_HOSTS ??= "true";
const mysqlSlow = "select count(*) from information_schema.columns a, information_schema.columns b, information_schema.columns c";

/** A PostgreSQL-compatible server, served by the PostgreSQL driver. */
function pgEngine(name: string, driver: string, env: string, database: string, internal: string): Engine {
  const addr = hostPort(process.env[env]);
  return {
    name,
    skip: !addr.host && `set ${env}=host:port to run`,
    provider: "postgresql",
    driver,
    configuration: () => ({ host: addr.host, port: addr.port, database, bootstrap: { defaultSchema: "core" } }),
    engine: "postgresql",
    paramStyle: "$1",
    schema: "core",
    p1: "$1",
    comments: true,
    slowQuery: "select count(*) from generate_series(1, 1000000000)",
    enforcement: "database",
    id: asIs,
    internal,
  };
}

const ENGINES: Engine[] = [
  {
    ...pgEngine("postgresql", "postgres-jdbc", "TEST_PG_HOST", process.env.TEST_PG_DB ?? "postgres", "postgres:5432"),
    skip: !process.env.TEST_PG_HOST && "set TEST_PG_HOST to run",
    configuration: () => ({
      host: process.env.TEST_PG_HOST,
      port: process.env.TEST_PG_PORT ?? "5432",
      database: process.env.TEST_PG_DB ?? "postgres",
      bootstrap: { defaultSchema: "core" },
    }),
  },
  pgEngine("timescaledb", "postgres-timescale-jdbc", "TEST_TIMESCALE", "postgres", "timescale:5432"),
  pgEngine("cockroachdb", "postgres-cockroach-jdbc", "TEST_COCKROACH", "defaultdb", "cockroach:26257"),
  pgEngine("yugabytedb", "postgres-yugabytedb-jdbc", "TEST_YUGABYTE", "yugabyte", "yugabyte:5433"),
  {
    name: "mysql",
    skip: !mysql.host && "set TEST_MYSQL=host:port to run",
    provider: "mysql",
    driver: "mysql8",
    configuration: () => ({ host: mysql.host, port: mysql.port ?? "3306", database: "core" }),
    engine: "mysql",
    paramStyle: "?",
    schema: "core",
    p1: "?",
    comments: true,
    slowQuery: mysqlSlow,
    enforcement: "database",
    id: asIs,
    internal: "mysql:3306",
  },
  {
    name: "mariadb",
    skip: !mariadb.host && "set TEST_MARIADB=host:port to run",
    provider: "mysql",
    driver: "mariaDB",
    // URL mode, as DBeaver saves it when the connection was entered as a JDBC URL.
    configuration: () => ({ url: `jdbc:mariadb://${mariadb.host}:${mariadb.port ?? "3306"}/core` }),
    engine: "mysql",
    paramStyle: "?",
    schema: "core",
    p1: "?",
    comments: true,
    slowQuery: mysqlSlow,
    enforcement: "database",
    id: asIs,
    internal: "mariadb:3306",
  },
  {
    name: "sqlite",
    skip: !hasNodeSqlite && "node:sqlite needs Node.js 22.13+",
    provider: "sqlite",
    driver: "sqlite_jdbc",
    configuration: () => ({ database: sqliteFile }),
    engine: "sqlite",
    paramStyle: "?",
    schema: "main",
    p1: "?",
    comments: false,
    slowQuery: "with recursive c(x) as (select 1 union all select x + 1 from c where x < 1000000000) select count(*) from c",
    enforcement: "database",
    id: asIs,
    setup: () => {
      const { DatabaseSync } = (process as any).getBuiltinModule("node:sqlite");
      const db = new DatabaseSync(sqliteFile);
      db.exec(readFileSync(join(FIXTURES, "fixture.sqlite.sql"), "utf8"));
      db.close();
    },
  },
  {
    name: "sqlserver",
    skip: !mssql.host && "set TEST_MSSQL=host:port to run",
    provider: "sqlserver",
    driver: "microsoft",
    // URL mode, with the driver properties in the URL.
    configuration: () => ({ url: `jdbc:sqlserver://${mssql.host}:${mssql.port ?? "1433"};databaseName=insurance;trustServerCertificate=true` }),
    engine: "sqlserver",
    paramStyle: "@p1",
    schema: "core",
    p1: "@p1",
    comments: true,
    slowQuery: "with n as (select 0 as x union all select x + 1 from n where x < 100000000) select count(*) from n option (maxrecursion 0)",
    enforcement: "guard-only",
    id: asIs,
    internal: "mssql:1433",
  },
  {
    name: "oracle",
    skip: !oracle.host && "set TEST_ORACLE=host:port to run",
    provider: "oracle",
    driver: "oracle_thin",
    configuration: () => ({
      host: oracle.host,
      port: oracle.port ?? "1521",
      database: process.env.TEST_ORACLE_SERVICE ?? "FREEPDB1",
      "provider-properties": { "@dbeaver-connection-type@": "BASIC", "@dbeaver-sid-service@": "SERVICE" },
      bootstrap: { defaultSchema: "CORE" },
    }),
    engine: "oracle",
    paramStyle: ":1",
    schema: "CORE",
    p1: ":1",
    comments: true,
    slowQuery: "select count(*) from all_objects a, all_objects b, all_objects c",
    enforcement: "transaction",
    id: (name) => name.toUpperCase(),
    internal: "oracle:1521",
  },
  {
    name: "clickhouse",
    skip: !clickhouse.host && "set TEST_CLICKHOUSE=host:port (HTTP port) to run",
    provider: "clickhouse",
    driver: "com_clickhouse",
    configuration: () => ({ url: `jdbc:clickhouse://${clickhouse.host}:${clickhouse.port ?? "8123"}/core` }),
    engine: "clickhouse",
    paramStyle: "{p1:Type}",
    schema: "core",
    p1: "{p1:String}",
    p1Int: "{p1:UInt64}",
    relational: false,
    rowsAffected: false,
    comments: true,
    slowQuery: "select sum(cityHash64(number)) from numbers(100000000000)",
    enforcement: "database",
    id: asIs,
    internal: "clickhouse:8123",
  },
];

/** The same engine reached through the compose SSH server, by its service name. */
function viaSsh(e: Engine): Engine {
  const [host, port] = e.internal!.split(":");
  return {
    ...e,
    name: `${e.name} via ssh`,
    skip: e.skip || (!ssh.host && "set TEST_SSH=host:port to run"),
    configuration: () => ({
      ...e.configuration(),
      host,
      port,
      handlers: {
        ssh_tunnel: {
          type: "TUNNEL",
          enabled: true,
          "save-password": true,
          properties: { host: ssh.host, port: ssh.port ?? "22", authType: "PASSWORD", implementation: "sshj" },
        },
      },
    }),
    networkSecrets: { "network/ssh_tunnel": { user: "tunnel", password: "tunnel pass" } },
  };
}
ENGINES.push(...ENGINES.filter((e) => e.internal).map(viaSsh));

type ToolResult = { isError?: boolean; content: { type: string; text: string }[] };

function json(r: ToolResult): any {
  assert.ok(!r.isError, `unexpected tool error: ${r.content[0]?.text}`);
  return JSON.parse(r.content[0].text);
}

function dataSources(e: Engine) {
  const conn = (name: string, type: string) => ({
    provider: e.provider,
    driver: e.driver,
    name,
    configuration: { ...e.configuration(), type },
  });
  return {
    "connection-types": { prod: { name: "Production", "confirm-execute": true } },
    connections: { dev: conn("Dev", "dev"), prod: conn("Prod", "prod") },
  };
}

after(() => rmSync(sqliteDir, { recursive: true, force: true }));

for (const e of ENGINES) {
  describe(`conformance: ${e.name}`, { skip: e.skip }, () => {
    let ws: string;
    let client: Client;
    const call = async (name: string, args: Record<string, unknown> = {}) =>
      (await client.callTool({ name, arguments: args })) as ToolResult;
    const query = (sql: string, extra: Record<string, unknown> = {}) => call("run_query", { connection: "Dev", sql, ...extra });

    before(async () => {
      e.setup?.();
      ws = mkdtempSync(join(tmpdir(), "dbeaver-ws-"));
      const meta = join(ws, "General", ".dbeaver");
      mkdirSync(meta, { recursive: true });
      writeFileSync(join(meta, "data-sources.json"), JSON.stringify(dataSources(e)));
      const creds = { "#connection": { user: USER, password: PASSWORD }, ...e.networkSecrets };
      writeFileSync(join(meta, "credentials-config.json"), encryptCredentialsFile({ dev: creds, prod: creds }));
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [SERVER],
        env: {
          ...(process.env as Record<string, string>),
          DBEAVER_WORKSPACE: ws,
          DBEAVER_MCP_ALLOW_WRITE: "true",
          DBEAVER_MCP_TIMEOUT_MS: "1500",
        },
        stderr: "ignore",
      });
      client = new Client({ name: "conformance", version: "1" });
      await client.connect(transport);
    });
    after(async () => {
      await client?.close();
      rmSync(ws, { recursive: true, force: true });
    });

    test("list_connections reports the engine and its placeholder style", async () => {
      const { connections } = json(await call("list_connections"));
      const dev = connections.find((c: any) => c.name === "Dev");
      assert.equal(dev.available, true, dev.reason);
      assert.equal(dev.engine, e.engine);
      assert.equal(dev.param_style, e.paramStyle);
      assert.equal(dev.read_only_enforcement, e.enforcement);
      assert.equal(Boolean(dev.warning), e.enforcement === "guard-only");
      assert.equal(dev.access, "read-write");
      assert.equal(connections.find((c: any) => c.name === "Prod").access, "read-only");
    });

    test("list_schemas and list_tables", async () => {
      const schemas = json(await call("list_schemas", { connection: "Dev" }));
      assert.ok(schemas.some((s: any) => s.schema === e.schema), JSON.stringify(schemas));

      const { tables } = json(await call("list_tables", { connection: "Dev", schema: e.schema }));
      assert.deepEqual(tables.map((t: any) => t.name), ["active_policy", "claim", "customer", "policy", "vehicle"].map(e.id));
      assert.equal(tables.find((t: any) => t.name === e.id("active_policy")).kind, "view");

      const noViews = json(await call("list_tables", { connection: "Dev", schema: e.schema, include_views: false }));
      assert.ok(!noViews.tables.some((t: any) => t.kind === "view"));

      const byName = json(await call("list_tables", { connection: "Dev", filter: "vehic" }));
      assert.deepEqual(byName.tables.map((t: any) => t.name), [e.id("vehicle")]);
      const prefix = json(await call("list_tables", { connection: "Dev", filter: "active*" }));
      assert.deepEqual(prefix.tables.map((t: any) => t.name), [e.id("active_policy")]);
      const limited = json(await call("list_tables", { connection: "Dev", schema: e.schema, limit: 2 }));
      assert.equal(limited.tables.length, 2);
      assert.match(limited.note, /More than 2/);
      if (e.comments) {
        const byComment = json(await call("list_tables", { connection: "Dev", filter: "insurance" }));
        assert.deepEqual(byComment.tables.map((t: any) => t.name), [e.id("policy")]);
      }
    });

    test("describe_table: columns, keys, references, indexes", async () => {
      const d = json(await call("describe_table", { connection: "Dev", table: "policy" }));
      assert.equal(d.table, `${e.schema}.${e.id("policy")}`);
      assert.equal(d.kind, "table");
      const status = d.columns.find((c: any) => c.name === e.id("status"));
      assert.equal(status.nullable, false);
      assert.match(String(status.default), /ACTIVE/);
      assert.equal(d.columns.find((c: any) => c.name === e.id("valid_to")).nullable, true);
      if (e.comments) {
        assert.equal(d.comment, "Motor insurance policies");
        assert.equal(status.comment, "ACTIVE, CANCELLED or EXPIRED");
      }
      assert.ok(d.constraints.some((c: any) => c.type === "primary key" && /\(id( asc)?\)/i.test(c.definition)), JSON.stringify(d.constraints));
      if (e.relational !== false) {
        assert.ok(d.constraints.some((c: any) => c.type === "unique" && /policy_no/i.test(c.definition)));
        assert.ok(d.constraints.some((c: any) => c.type === "foreign key" && /REFERENCES (\w+\.)?customer\s*\(id\)/i.test(c.definition)));
      }
      assert.ok(!d.constraints.some((c: any) => /IS NOT NULL/i.test(c.definition)), "NOT NULL shows as nullable=false, not as a CHECK");
      // PostgreSQL leaves out the schema when it is on the search_path.
      if (e.relational !== false) {
        assert.ok(d.referenced_by.some((r: any) => /^(\w+\.)?claim$/i.test(r.from_table)), JSON.stringify(d.referenced_by));
      }
      assert.ok(d.indexes.some((i: any) => i.name === e.id("policy_customer_idx")), JSON.stringify(d.indexes));

      const qualified = json(await call("describe_table", { connection: "Dev", table: `${e.schema}.vehicle` }));
      assert.equal(qualified.table, `${e.schema}.${e.id("vehicle")}`);

      const view = json(await call("describe_table", { connection: "Dev", table: "ACTIVE_POLICY" }));
      assert.equal(view.kind, "view");
      assert.deepEqual(view.columns.map((c: any) => c.name), ["policy_no", "full_name", "make", "model", "premium"].map(e.id));

      const missing = await call("describe_table", { connection: "Dev", table: "nope" });
      assert.ok(missing.isError);
      assert.match(missing.content[0].text, /not found/);
    });

    test("find_columns", async () => {
      const { columns } = json(await call("find_columns", { connection: "Dev", pattern: "policy_id" }));
      assert.deepEqual(columns.map((c: any) => `${c.table}.${c.column}`), [e.id("claim.policy_id")]);
      const prefixed = json(await call("find_columns", { connection: "Dev", pattern: "valid*" }));
      assert.deepEqual(prefixed.columns.map((c: any) => c.column).sort(), ["valid_from", "valid_to"].map(e.id));
    });

    test("run_query: rows, row cap, parameters, long values", async () => {
      const r = json(await query("select status, count(*) as n from policy group by status order by status"));
      assert.deepEqual(r.rows.map((row: unknown[]) => row.map(String)), [["ACTIVE", "270"], ["CANCELLED", "30"]]);
      assert.equal(r.columns.length, 2);

      const big = json(await query("select * from customer"));
      assert.equal(big.row_count, 100);
      assert.equal(big.truncated, true);
      const five = json(await query("select id from customer", { max_rows: 5 }));
      assert.equal(five.row_count, 5);
      assert.equal(five.truncated, true);

      const p = json(await query(`select policy_no, details from policy where policy_no = ${e.p1}`, { params: ["POL-7"] }));
      assert.equal(p.rows[0][0], "POL-7");
      assert.match(String(p.rows[0][1]), /…\(\+\d+ chars\)$/, "long values are shortened");
    });

    test("read-only: writes are refused and nothing changes", async () => {
      const before = json(await query("select count(*) from claim")).rows;
      for (const sql of ["delete from claim", "drop table claim", "create table zz (a int)", "select 1; delete from claim"]) {
        const r = await query(sql);
        assert.ok(r.isError, `should fail: ${sql}`);
      }
      assert.deepEqual(json(await query("select count(*) from claim")).rows, before);
    });

    test("read-only holds in the database itself, without the SQL guard", async () => {
      const secrets = Object.fromEntries(Object.entries(e.networkSecrets ?? {}).map(([k, v]) => [k.slice("network/".length), v]));
      const raw = parseDataSources(dataSources(e), "General", new Map([["dev", { user: USER, password: PASSWORD, handlers: secrets }]]));
      const conn = raw.find((c) => c.id === "dev") as DbeaverConnection;
      const drivers = createDrivers();
      const driver = drivers.find((d) => d.accepts(conn))!;
      assert.equal(driver.unsupportedReason(conn), undefined);
      assert.equal(driver.readOnlyEnforcement, e.enforcement);
      const limits = { maxRows: 5, timeoutMs: 5000 };
      const dml = ["delete from claim", "insert into claim (policy_id, reported_at) values (1, '2026-01-01')"];
      try {
        if (e.enforcement === "database") {
          for (const sql of [...dml, "create table zz (a int)", "drop table claim"]) {
            await assert.rejects(driver.readQuery(conn, sql, [], limits), Error, sql);
          }
        } else if (e.enforcement === "transaction") {
          // DDL would commit implicitly; keeping it out is the guard's job.
          for (const sql of dml) await assert.rejects(driver.readQuery(conn, sql, [], limits), Error, sql);
        } else {
          // Nothing refuses the write, but the rollback undoes it, DDL included.
          for (const sql of [...dml, "drop table claim"]) await driver.readQuery(conn, sql, [], limits);
        }
        const count = await driver.readQuery(conn, "select count(*) from claim", [], limits);
        assert.equal(String(count.rows[0][0]), "400");
      } finally {
        await Promise.all(drivers.map((d) => d.close()));
      }
    });

    test("the time limit stops runaway queries", async () => {
      const r = await query(e.slowQuery);
      assert.ok(r.isError, "should time out");
      assert.match(r.content[0].text, /time limit/);
      json(await query("select 1"));
    });

    test("explain_query returns a plan", async () => {
      const plan = await call("explain_query", {
        connection: "Dev",
        sql: `select * from policy where customer_id = ${e.p1Int ?? e.p1}`,
        params: [5],
      });
      assert.ok(!plan.isError, plan.content[0].text);
      assert.match(plan.content[0].text, /policy/i);
      const analyzed = await call("explain_query", { connection: "Dev", sql: "select count(*) from policy", analyze: true });
      assert.ok(!analyzed.isError, analyzed.content[0].text);
    });

    test("execute_sql works on dev and is refused on prod", async () => {
      const upd = await call("execute_sql", { connection: "Dev", sql: "update policy set premium = premium where id = 1" });
      assert.ok(!upd.isError, upd.content[0].text);
      if (e.rowsAffected !== false) {
        assert.equal(json(upd).rows_affected, 1);
        assert.equal(json(upd).command, "UPDATE");
      }
      const prod = await call("execute_sql", { connection: "Prod", sql: "update policy set premium = premium where id = 1" });
      assert.ok(prod.isError);
      assert.match(prod.content[0].text, /production-like/);
    });
  });
}
