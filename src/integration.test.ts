/**
 * End-to-end test: a fake DBeaver workspace pointing at a real PostgreSQL,
 * the real server started over stdio, and the official MCP client calling it.
 *
 * Needs a database loaded with test/fixture.sql. Skipped unless TEST_PG_HOST is set:
 *   TEST_PG_HOST=localhost TEST_PG_PORT=5432 TEST_PG_DB=postgres npm test
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { encryptCredentialsFile } from "./dbeaver/credentials.js";

const HOST = process.env.TEST_PG_HOST;
const PORT = process.env.TEST_PG_PORT ?? "5432";
const DB = process.env.TEST_PG_DB ?? "postgres";
const USER = process.env.TEST_PG_USER ?? "app_rw";
const PASSWORD = process.env.TEST_PG_PASSWORD ?? "s3cret pass";
const SERVER = fileURLToPath(new URL("./index.js", import.meta.url));

function makeWorkspace(): string {
  const ws = mkdtempSync(join(tmpdir(), "dbeaver-ws-"));
  const meta = join(ws, "General", ".dbeaver");
  mkdirSync(meta, { recursive: true });
  const pg = (name: string, type: string, extra: Record<string, unknown> = {}) => ({
    provider: "postgresql",
    driver: "postgres-jdbc",
    name,
    "save-password": true,
    configuration: { host: HOST, port: PORT, database: DB, type, "auth-model": "native", ...extra },
  });
  writeFileSync(
    join(meta, "data-sources.json"),
    JSON.stringify({
      "connection-types": { prod: { name: "Production", "confirm-execute": true } },
      connections: {
        "postgres-jdbc-local": pg("Local Insurance", "dev"),
        "postgres-jdbc-prod": pg("Insurance PROD", "prod"),
        "postgres-jdbc-tunnel": pg("Behind tunnel", "dev", {
          handlers: { ssh_tunnel: { type: "TUNNEL", enabled: true, properties: {} } },
        }),
        "mongo-1": { provider: "mongodb", driver: "mongo", name: "Mongo", configuration: { host: "x" } },
      },
    }),
  );
  const creds: Record<string, unknown> = {};
  for (const id of ["postgres-jdbc-local", "postgres-jdbc-prod", "postgres-jdbc-tunnel"]) {
    creds[id] = { "#connection": { user: USER, password: PASSWORD } };
  }
  writeFileSync(join(meta, "credentials-config.json"), encryptCredentialsFile(creds));
  return ws;
}

async function start(ws: string, env: Record<string, string> = {}): Promise<Client> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER],
    env: { ...(process.env as Record<string, string>), DBEAVER_WORKSPACE: ws, ...env },
    stderr: "ignore",
  });
  const client = new Client({ name: "test", version: "1" });
  await client.connect(transport);
  return client;
}

type ToolResult = { isError?: boolean; content: { type: string; text: string }[] };

async function call(client: Client, name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
  return (await client.callTool({ name, arguments: args })) as ToolResult;
}

function json(r: ToolResult): any {
  assert.ok(!r.isError, `unexpected tool error: ${r.content[0]?.text}`);
  return JSON.parse(r.content[0].text);
}

describe("integration", { skip: !HOST && "set TEST_PG_HOST to run" }, () => {
  let ws: string;
  let client: Client;

  before(async () => {
    ws = makeWorkspace();
    client = await start(ws, { DBEAVER_MCP_TIMEOUT_MS: "2000" });
  });
  after(async () => {
    await client?.close();
    rmSync(ws, { recursive: true, force: true });
  });

  test("exposes only read tools by default", async () => {
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name).sort();
    assert.deepEqual(names, [
      "describe_table",
      "explain_query",
      "find_columns",
      "list_connections",
      "list_schemas",
      "list_tables",
      "run_query",
    ]);
    assert.ok(tools.every((t) => t.annotations?.readOnlyHint === true));
  });

  test("list_connections shows DBeaver connections without secrets", async () => {
    const r = await call(client, "list_connections");
    assert.ok(!r.content[0].text.includes(PASSWORD), "password must never be returned");
    const { connections } = json(r);
    const byName = Object.fromEntries(connections.map((c: any) => [c.name, c]));
    assert.equal(byName["Local Insurance"].available, true);
    assert.equal(byName["Local Insurance"].user, USER);
    assert.equal(byName["Local Insurance"].access, "read-only");
    assert.equal(byName["Mongo"].available, false);
    assert.match(byName["Behind tunnel"].reason, /ssh_tunnel/);
  });

  test("list_schemas and list_tables hide system schemas and partitions", async () => {
    const schemas = json(await call(client, "list_schemas", { connection: "local insurance" }));
    const core = schemas.find((s: any) => s.schema === "core");
    assert.equal(core.comment, "Policy administration");
    assert.ok(!schemas.some((s: any) => s.schema === "pg_catalog"));

    const { tables } = json(await call(client, "list_tables", { connection: "Local Insurance", schema: "core" }));
    const names = tables.map((t: any) => t.name);
    assert.deepEqual(names, ["active_policy", "claim", "customer", "policy", "vehicle"]);
    assert.equal(tables.find((t: any) => t.name === "claim").kind, "partitioned table");
    assert.equal(tables.find((t: any) => t.name === "policy").estimated_rows, "300");

    const filtered = json(await call(client, "list_tables", { connection: "Local Insurance", filter: "insurance" }));
    assert.deepEqual(filtered.tables.map((t: any) => t.name), ["policy"], "filter matches comments too");
  });

  test("describe_table returns columns, keys, references and indexes", async () => {
    const d = json(await call(client, "describe_table", { connection: "postgres-jdbc-local", table: "policy" }));
    assert.equal(d.table, "core.policy");
    assert.equal(d.comment, "Motor insurance policies");
    const status = d.columns.find((c: any) => c.name === "status");
    assert.equal(status.type, "text");
    assert.equal(status.nullable, false);
    assert.equal(status.default, "'ACTIVE'::text");
    assert.equal(status.comment, "ACTIVE, CANCELLED or EXPIRED");
    assert.ok(d.constraints.some((c: any) => c.type === "foreign key" && /REFERENCES core\.customer/.test(c.definition)));
    assert.ok(d.referenced_by.some((r: any) => r.from_table === "core.claim"));
    assert.ok(d.indexes.some((i: any) => i.name === "policy_customer_idx"));

    const claim = json(await call(client, "describe_table", { connection: "Local Insurance", table: "core.claim" }));
    assert.equal(claim.partitions, "2");
    assert.match(claim.partition_key, /RANGE \(reported_at\)/);

    const view = json(await call(client, "describe_table", { connection: "Local Insurance", table: "ACTIVE_POLICY" }));
    assert.match(view.view_definition, /status = 'ACTIVE'/);

    const missing = await call(client, "describe_table", { connection: "Local Insurance", table: "nope" });
    assert.ok(missing.isError);
    assert.match(missing.content[0].text, /not found/);
  });

  test("find_columns finds every table with a column", async () => {
    const { columns } = json(await call(client, "find_columns", { connection: "Local Insurance", pattern: "policy_id" }));
    assert.deepEqual(
      columns.map((c: any) => `${c.table}.${c.column}`),
      ["claim.policy_id"],
      "partitions are not repeated",
    );
  });

  test("run_query returns rows, honours limits and shortens long values", async () => {
    const r = json(
      await call(client, "run_query", {
        connection: "Local Insurance",
        sql: "select status, count(*) from core.policy group by status order by status",
      }),
    );
    assert.deepEqual(r.columns, ["status (text)", "count (int8)"]);
    assert.deepEqual(r.rows, [["ACTIVE", "270"], ["CANCELLED", "30"]]);

    const big = json(await call(client, "run_query", { connection: "Local Insurance", sql: "select * from core.customer" }));
    assert.equal(big.row_count, 100);
    assert.equal(big.truncated, true);

    const some = json(
      await call(client, "run_query", { connection: "Local Insurance", sql: "select id from core.customer", max_rows: 5 }),
    );
    assert.equal(some.row_count, 5);

    const params = json(
      await call(client, "run_query", {
        connection: "Local Insurance",
        sql: "select policy_no, details from core.policy where policy_no = $1",
        params: ["POL-7"],
      }),
    );
    assert.equal(params.rows[0][0], "POL-7");
    assert.match(params.rows[0][1], /…\(\+\d+ chars\)$/, "large jsonb is shortened");
  });

  test("writes are refused even though the database user may write", async () => {
    const before = json(await call(client, "run_query", { connection: "Local Insurance", sql: "select count(*) from core.claim" }));

    const attempts = [
      "delete from core.claim",
      "select 1; delete from core.claim",
      "with gone as (delete from core.claim returning 1) select count(*) from gone",
      "select nextval('core.customer_id_seq')",
      "select dblink_exec('dbname=postgres', 'delete from core.claim')",
      "select * into core.stolen from core.customer",
      "select * from pg_authid",
    ];
    for (const sql of attempts) {
      const r = await call(client, "run_query", { connection: "Local Insurance", sql });
      assert.ok(r.isError, `should fail: ${sql}`);
    }
    const cte = await call(client, "run_query", { connection: "Local Insurance", sql: attempts[2] });
    assert.match(cte.content[0].text, /read-only transaction/);

    const after = json(await call(client, "run_query", { connection: "Local Insurance", sql: "select count(*) from core.claim" }));
    assert.deepEqual(after.rows, before.rows);
  });

  test("statement timeout stops runaway queries", async () => {
    const r = await call(client, "run_query", {
      connection: "Local Insurance",
      sql: "select count(*) from generate_series(1, 1000000000)",
    });
    assert.ok(r.isError);
    assert.match(r.content[0].text, /57014|statement timeout/);
    // The pool is still healthy afterwards.
    json(await call(client, "run_query", { connection: "Local Insurance", sql: "select 1" }));
  });

  test("explain_query returns a plan; analyze stays read-only", async () => {
    const plan = await call(client, "explain_query", {
      connection: "Local Insurance",
      sql: "select * from core.policy where customer_id = $1",
      params: [5],
    });
    assert.ok(!plan.isError, plan.content[0].text);
    assert.match(plan.content[0].text, /Scan/);

    const analyzed = await call(client, "explain_query", {
      connection: "Local Insurance",
      sql: "with gone as (delete from core.policy returning 1) select * from gone",
      analyze: true,
    });
    assert.ok(analyzed.isError);
  });

  test("unknown and unusable connections give clear errors", async () => {
    const r = await call(client, "list_tables", { connection: "nope" });
    assert.ok(r.isError);
    assert.match(r.content[0].text, /Available: .*Local Insurance/);
    const m = await call(client, "list_tables", { connection: "Mongo" });
    assert.match(m.content[0].text, /not supported/);
  });

  describe("write mode", () => {
    let rw: Client;
    before(async () => {
      rw = await start(ws, { DBEAVER_MCP_ALLOW_WRITE: "true" });
    });
    after(async () => {
      await rw?.close();
    });

    test("execute_sql works on dev, is refused on prod", async () => {
      const { tools } = await rw.listTools();
      assert.ok(tools.some((t) => t.name === "execute_sql"));

      const upd = json(
        await call(rw, "execute_sql", {
          connection: "Local Insurance",
          sql: "update core.policy set premium = premium where id = 1",
        }),
      );
      assert.equal(upd.rows_affected, 1);
      assert.equal(upd.command, "UPDATE");

      const prod = await call(rw, "execute_sql", {
        connection: "Insurance PROD",
        sql: "update core.policy set premium = premium where id = 1",
      });
      assert.ok(prod.isError);
      assert.match(prod.content[0].text, /production-like/);

      const multi = await call(rw, "execute_sql", { connection: "Local Insurance", sql: "commit" });
      assert.ok(multi.isError);
    });

    test("run_query stays read-only in write mode", async () => {
      const r = await call(rw, "run_query", { connection: "Local Insurance", sql: "delete from core.claim" });
      assert.ok(r.isError);
    });
  });
});
