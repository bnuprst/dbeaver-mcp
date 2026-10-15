#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadSettings } from "./config.js";
import { PostgresDriver } from "./drivers/postgres.js";
import { createServer, VERSION } from "./server.js";

const HELP = `dbeaver-postgres-mcp ${VERSION}
MCP server (stdio) that exposes your DBeaver PostgreSQL connections to AI assistants.

Usage:
  dbeaver-postgres-mcp            start the MCP server (your MCP client runs this)
  dbeaver-postgres-mcp --check    print the connections it can see, then exit
  dbeaver-postgres-mcp --version

Environment:
  DBEAVER_WORKSPACE              DBeaver workspace folder (auto-detected)
  DBEAVER_PROJECTS               only these projects, comma separated
  DBEAVER_MCP_CONNECTIONS        only these connections (name or id), comma separated
  DBEAVER_MCP_EXCLUDE            hide these connections
  DBEAVER_MCP_CONNECTION_TYPES   only these DBeaver connection types, e.g. dev,test
  DBEAVER_MCP_ALLOW_WRITE        true = add execute_sql tool (never on prod / read-only connections)
  DBEAVER_MCP_DEFAULT_ROWS       rows returned when not asked (100)
  DBEAVER_MCP_MAX_ROWS           hard row limit per query (1000)
  DBEAVER_MCP_TIMEOUT_MS         statement timeout (30000)
  DBEAVER_MCP_MAX_CELL_CHARS     long values are shortened to this (500)
`;

async function main() {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write(HELP);
    return;
  }
  if (args.includes("--version") || args.includes("-v")) {
    process.stdout.write(`${VERSION}\n`);
    return;
  }

  const settings = loadSettings();
  const drivers = [new PostgresDriver()];
  const { server, registry } = createServer(settings, drivers);

  if (args.includes("--check")) {
    const { views, warnings, path } = registry.load(true);
    console.log(`workspace: ${path ?? "(not found)"}`);
    for (const w of warnings) console.log(`warning: ${w}`);
    for (const { conn, unavailable, driver } of views) {
      const where = `${conn.host ?? "?"}:${conn.port ?? 5432}/${conn.database ?? "?"}`;
      const creds = conn.password ? "password saved" : "no saved password (PGPASSWORD / .pgpass will be used)";
      console.log(`- ${conn.name} [${conn.type}] ${where} user=${conn.user ?? "?"}, ${creds}`);
      if (unavailable || !driver) {
        console.log(`    NOT USABLE: ${unavailable}`);
        continue;
      }
      try {
        const rs = await driver.readQuery(conn, "SELECT current_user, split_part(version(), ' ', 2)", [], {
          maxRows: 1,
          timeoutMs: 10_000,
        });
        console.log(`    OK: connected as ${rs.rows[0][0]}, PostgreSQL ${rs.rows[0][1]}`);
      } catch (err) {
        console.log(`    FAILED: ${(err as Error).message}`);
      }
    }
    console.log(`mode: ${settings.allowWrite ? "read-write (non-prod only)" : "read-only"}`);
    await Promise.all(drivers.map((d) => d.close()));
    return;
  }

  // stdout is the MCP channel; anything for humans goes to stderr.
  const { warnings, views } = registry.load(true);
  for (const w of warnings) console.error(`[dbeaver-postgres-mcp] ${w}`);
  console.error(`[dbeaver-postgres-mcp] ${views.length} connection(s), ${settings.allowWrite ? "read-write enabled" : "read-only"}`);

  const shutdown = async () => {
    await Promise.allSettled(drivers.map((d) => d.close()));
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  process.stdin.on("close", shutdown);

  await server.connect(new StdioServerTransport());
}

main().catch((err) => {
  console.error(`[dbeaver-postgres-mcp] fatal: ${err?.stack ?? err}`);
  process.exit(1);
});
