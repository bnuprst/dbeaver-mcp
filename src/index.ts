#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadSettings } from "./config.js";
import { createDrivers } from "./drivers/index.js";
import type { Driver } from "./drivers/types.js";
import { sshTunnelConfig } from "./net/ssh.js";
import { createServer, VERSION } from "./server.js";

const HELP = `dbeaver-mcp ${VERSION}
MCP server (stdio) that exposes your DBeaver connections (PostgreSQL and compatible servers, MySQL, MariaDB, SQLite,
SQL Server, Oracle, ClickHouse) to AI assistants.

Usage:
  dbeaver-mcp            start the MCP server (your MCP client runs this)
  dbeaver-mcp --check    print the connections it can see, then exit
  dbeaver-mcp --version

Environment:
  DBEAVER_WORKSPACE              DBeaver workspace folder (auto-detected)
  DBEAVER_PROJECTS               only these projects, comma separated
  DBEAVER_MCP_CONNECTIONS        only these connections (name or id), comma separated
  DBEAVER_MCP_EXCLUDE            hide these connections
  DBEAVER_MCP_CONNECTION_TYPES   only these DBeaver connection types, e.g. dev,test
  DBEAVER_MCP_ALLOW_WRITE        true = add execute_sql tool (never on prod / read-only connections)
  DBEAVER_MCP_REQUIRE_DB_READONLY true = refuse engines that cannot enforce read-only themselves (SQL Server)
  DBEAVER_MCP_DEFAULT_ROWS       rows returned when not asked (100)
  DBEAVER_MCP_MAX_ROWS           hard row limit per query (1000)
  DBEAVER_MCP_TIMEOUT_MS         statement timeout (30000)
  DBEAVER_MCP_MAX_CELL_CHARS     long values are shortened to this (500)
  DBEAVER_MCP_KNOWN_HOSTS        known_hosts file for SSH tunnels (~/.ssh/known_hosts)
  DBEAVER_MCP_SSH_ACCEPT_UNKNOWN_HOSTS  true = accept SSH servers not in known_hosts
`;

const ENFORCEMENT: Record<Driver["readOnlyEnforcement"], string> = {
  database: "the database",
  transaction: "a read-only transaction (DDL is kept out by the SQL guard)",
  "guard-only": "the SQL guard and a rollback only",
};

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
  const drivers = createDrivers();
  const { server, registry } = createServer(settings, drivers);

  if (args.includes("--check")) {
    const { views, warnings, path } = registry.load(true);
    console.log(`workspace: ${path ?? "(not found)"}`);
    for (const w of warnings) console.log(`warning: ${w}`);
    for (const { conn, unavailable, driver } of views) {
      if (!conn.host && conn.database) {
        // File databases (SQLite) have no server or login.
        console.log(`- ${conn.name} [${conn.type}] ${conn.database}`);
      } else {
        const where = `${conn.host ?? "?"}:${conn.port ?? driver?.defaultPort ?? "?"}/${conn.database ?? "?"}`;
        const creds = conn.password
          ? "password saved"
          : `no saved password${driver ? ` (${driver.missingPasswordHint})` : ""}`;
        const ssh = sshTunnelConfig(conn, driver?.defaultPort ?? 0)?.hops.map((h) => `${h.user}@${h.host}:${h.port}`).join(" -> ");
        console.log(`- ${conn.name} [${conn.type}] ${where}${ssh ? ` via SSH ${ssh}` : ""} user=${conn.user ?? "?"}, ${creds}`);
      }
      if (unavailable || !driver) {
        console.log(`    NOT USABLE: ${unavailable}`);
        continue;
      }
      try {
        const { user, version, warning } = await driver.probe(conn, 10_000);
        console.log(`    OK: ${user ? `connected as ${user}, ` : ""}${version}; read-only enforced by: ${ENFORCEMENT[driver.readOnlyEnforcement]}`);
        if (warning) console.log(`    WARNING: ${warning}`);
      } catch (err) {
        console.log(`    FAILED: ${driver.formatError(err)}`);
      }
    }
    console.log(`mode: ${settings.allowWrite ? "read-write (non-prod only)" : "read-only"}`);
    await Promise.all(drivers.map((d) => d.close()));
    return;
  }

  // stdout is the MCP channel; anything for humans goes to stderr.
  const { warnings, views } = registry.load(true);
  for (const w of warnings) console.error(`[dbeaver-mcp] ${w}`);
  console.error(`[dbeaver-mcp] ${views.length} connection(s), ${settings.allowWrite ? "read-write enabled" : "read-only"}`);

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    const forceExit = setTimeout(() => process.exit(0), 5_000).unref();
    await Promise.allSettled([server.close(), ...drivers.map((d) => d.close())]);
    clearTimeout(forceExit);
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  process.stdin.on("end", shutdown);
  process.stdin.on("close", shutdown);

  await server.connect(new StdioServerTransport());
}

main().catch((err) => {
  console.error(`[dbeaver-mcp] fatal: ${err?.stack ?? err}`);
  process.exit(1);
});
