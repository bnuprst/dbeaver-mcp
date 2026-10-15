/**
 * The same tool-level checks against every supported engine: the real server over
 * stdio, a fake DBeaver workspace, and the official MCP client.
 *
 * SQLite always runs (the test builds its own file). The others need a database
 * loaded with the matching fixture and are skipped unless their variable is set:
 *   TEST_PG_HOST=localhost TEST_PG_PORT=5432        test/fixture.sql
 *   TEST_MYSQL=localhost:3306                       test/fixture.mysql.sql (MySQL 8+)
 *   TEST_MARIADB=localhost:3307                     test/fixture.mysql.sql (MariaDB 10.6+)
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
  /** Placeholder for the first parameter. */
  p1: string;
  /** Has table and column comments. */
  comments: boolean;
  /** A query that runs far longer than the 1.5 s limit. */
  slowQuery: string;
  setup?: () => void;
}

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
const mysqlSlow = "select count(*) from information_schema.columns a, information_schema.columns b, information_schema.columns c";

const ENGINES: Engine[] = [
  {
    name: "postgresql",
    skip: !process.env.TEST_PG_HOST && "set TEST_PG_HOST to run",
    provider: "postgresql",
    driver: "postgres-jdbc",
    configuration: () => ({
      host: process.env.TEST_PG_HOST,
      port: process.env.TEST_PG_PORT ?? "5432",
      database: process.env.TEST_PG_DB ?? "postgres",
      bootstrap: { defaultSchema: "core" },
    }),
    engine: "postgresql",
    paramStyle: "$1",
    schema: "core",
    p1: "$1",
    comments: true,
    slowQuery: "select count(*) from generate_series(1, 1000000000)",
  },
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
    setup: () => {
      const { DatabaseSync } = (process as any).getBuiltinModule("node:sqlite");
      const db = new DatabaseSync(sqliteFile);
      db.exec(readFileSync(join(FIXTURES, "fixture.sqlite.sql"), "utf8"));
      db.close();
    },
  },
];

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
      const creds = { "#connection": { user: USER, password: PASSWORD } };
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
      assert.equal(dev.access, "read-write");
      assert.equal(connections.find((c: any) => c.name === "Prod").access, "read-only");
    });

    test("list_schemas and list_tables", async () => {
      const schemas = json(await call("list_schemas", { connection: "Dev" }));
      assert.ok(schemas.some((s: any) => s.schema === e.schema), JSON.stringify(schemas));

      const { tables } = json(await call("list_tables", { connection: "Dev", schema: e.schema }));
      assert.deepEqual(tables.map((t: any) => t.name), ["active_policy", "claim", "customer", "policy", "vehicle"]);
      assert.equal(tables.find((t: any) => t.name === "active_policy").kind, "view");

      const noViews = json(await call("list_tables", { connection: "Dev", schema: e.schema, include_views: false }));
      assert.ok(!noViews.tables.some((t: any) => t.kind === "view"));

      const byName = json(await call("list_tables", { connection: "Dev", filter: "vehic" }));
      assert.deepEqual(byName.tables.map((t: any) => t.name), ["vehicle"]);
      const prefix = json(await call("list_tables", { connection: "Dev", filter: "active*" }));
      assert.deepEqual(prefix.tables.map((t: any) => t.name), ["active_policy"]);
      const limited = json(await call("list_tables", { connection: "Dev", schema: e.schema, limit: 2 }));
      assert.equal(limited.tables.length, 2);
      assert.match(limited.note, /More than 2/);
      if (e.comments) {
        const byComment = json(await call("list_tables", { connection: "Dev", filter: "insurance" }));
        assert.deepEqual(byComment.tables.map((t: any) => t.name), ["policy"]);
      }
    });

    test("describe_table: columns, keys, references, indexes", async () => {
      const d = json(await call("describe_table", { connection: "Dev", table: "policy" }));
      assert.equal(d.table, `${e.schema}.policy`);
      assert.equal(d.kind, "table");
      const status = d.columns.find((c: any) => c.name === "status");
      assert.equal(status.nullable, false);
      assert.match(String(status.default), /ACTIVE/);
      assert.equal(d.columns.find((c: any) => c.name === "valid_to").nullable, true);
      if (e.comments) {
        assert.equal(d.comment, "Motor insurance policies");
        assert.equal(status.comment, "ACTIVE, CANCELLED or EXPIRED");
      }
      assert.ok(d.constraints.some((c: any) => c.type === "primary key" && /\(id\)/.test(c.definition)), JSON.stringify(d.constraints));
      assert.ok(d.constraints.some((c: any) => c.type === "unique" && /policy_no/.test(c.definition)));
      assert.ok(d.constraints.some((c: any) => c.type === "foreign key" && /REFERENCES (\w+\.)?customer\s*\(id\)/.test(c.definition)));
      // PostgreSQL leaves out the schema when it is on the search_path.
      assert.ok(d.referenced_by.some((r: any) => /^(\w+\.)?claim$/.test(r.from_table)), JSON.stringify(d.referenced_by));
      assert.ok(d.indexes.some((i: any) => i.name === "policy_customer_idx"));

      const qualified = json(await call("describe_table", { connection: "Dev", table: `${e.schema}.vehicle` }));
      assert.equal(qualified.table, `${e.schema}.vehicle`);

      const view = json(await call("describe_table", { connection: "Dev", table: "ACTIVE_POLICY" }));
      assert.equal(view.kind, "view");
      assert.deepEqual(view.columns.map((c: any) => c.name), ["policy_no", "full_name", "make", "model", "premium"]);

      const missing = await call("describe_table", { connection: "Dev", table: "nope" });
      assert.ok(missing.isError);
      assert.match(missing.content[0].text, /not found/);
    });

    test("find_columns", async () => {
      const { columns } = json(await call("find_columns", { connection: "Dev", pattern: "policy_id" }));
      assert.deepEqual(columns.map((c: any) => `${c.table}.${c.column}`), ["claim.policy_id"]);
      const prefixed = json(await call("find_columns", { connection: "Dev", pattern: "valid*" }));
      assert.deepEqual(prefixed.columns.map((c: any) => c.column).sort(), ["valid_from", "valid_to"]);
    });

    test("run_query: rows, row cap, parameters, long values", async () => {
      const r = json(await query("select status, count(*) as n from policy group by status order by status"));
      assert.deepEqual(r.rows, [["ACTIVE", "270"], ["CANCELLED", "30"]]);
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
      const raw = parseDataSources(dataSources(e), "General", new Map([["dev", { user: USER, password: PASSWORD }]]));
      const conn = raw.find((c) => c.id === "dev") as DbeaverConnection;
      const drivers = createDrivers();
      const driver = drivers.find((d) => d.accepts(conn))!;
      assert.equal(driver.unsupportedReason(conn), undefined);
      assert.equal(driver.readOnlyEnforcement, "database");
      try {
        for (const sql of ["delete from claim", "create table zz (a int)", "drop table claim", "insert into claim (policy_id, reported_at) values (1, '2026-01-01')"]) {
          await assert.rejects(driver.readQuery(conn, sql, [], { maxRows: 5, timeoutMs: 5000 }), Error, sql);
        }
        const count = await driver.readQuery(conn, "select count(*) from claim", [], { maxRows: 5, timeoutMs: 5000 });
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
        sql: `select * from policy where customer_id = ${e.p1}`,
        params: [5],
      });
      assert.ok(!plan.isError, plan.content[0].text);
      assert.match(plan.content[0].text, /policy/i);
      const analyzed = await call("explain_query", { connection: "Dev", sql: "select count(*) from policy", analyze: true });
      assert.ok(!analyzed.isError, analyzed.content[0].text);
    });

    test("execute_sql works on dev and is refused on prod", async () => {
      const upd = json(await call("execute_sql", { connection: "Dev", sql: "update policy set premium = premium where id = 1" }));
      assert.equal(upd.rows_affected, 1);
      assert.equal(upd.command, "UPDATE");
      const prod = await call("execute_sql", { connection: "Prod", sql: "update policy set premium = premium where id = 1" });
      assert.ok(prod.isError);
      assert.match(prod.content[0].text, /production-like/);
    });
  });
}
