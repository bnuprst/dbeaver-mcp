# dbeaver-postgres-mcp

An MCP server that lets AI assistants (Claude Code, Claude Desktop, GitHub Copilot in VS Code, Cursor...) explore your PostgreSQL databases **through the connections you already have in DBeaver**. No second place to keep hosts and passwords.

**Read-only by default.** Every query runs inside `BEGIN TRANSACTION READ ONLY` and is always rolled back, so PostgreSQL itself refuses any write, whatever the SQL looks like.

Works with DBeaver Community Edition. DBeaver does not need to be running.

## What the assistant can do

| Tool | What it does |
|---|---|
| `list_connections` | Your DBeaver connections: name, type (dev/test/prod), host, database, user. Never passwords. |
| `list_schemas` | Schemas with table counts and comments |
| `list_tables` | Tables, views, materialized views with estimated row counts and comments. Partitions are folded into their parent. Filter by name or comment. |
| `describe_table` | Columns (type, nullable, default, comment), primary/unique/foreign keys, tables that reference it, indexes, size, view definition, partition key |
| `find_columns` | Which tables have a column like `policy_id` |
| `run_query` | One `SELECT` / `WITH` / `VALUES` / `SHOW` / `TABLE` statement, with `$1` parameters, row limit and shortened long values |
| `explain_query` | Query plan; `analyze: true` runs it (still read-only) for real timings |
| `execute_sql` | **Only when `DBEAVER_MCP_ALLOW_WRITE=true`**, and never on prod or read-only connections |

## Install and connect

Requires Node.js 20+.

Check first what it sees and whether it can log in:

```bash
npx -y dbeaver-postgres-mcp --check
```

```
workspace: C:\Users\you\AppData\Roaming\DBeaverData\workspace6
- Local Insurance [dev] localhost:5432/insurance user=qa, password saved
    OK: connected as qa, PostgreSQL 16.4
mode: read-only
```

### Claude Code

```bash
claude mcp add dbeaver -- npx -y dbeaver-postgres-mcp
```

On Windows: `claude mcp add dbeaver -- cmd /c npx -y dbeaver-postgres-mcp`

Limit it to some connections:

```bash
claude mcp add dbeaver -e DBEAVER_MCP_CONNECTION_TYPES=dev,test -- npx -y dbeaver-postgres-mcp
```

### GitHub Copilot in VS Code

`.vscode/mcp.json` in your project (or the user-level MCP config):

```json
{
  "servers": {
    "dbeaver": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "dbeaver-postgres-mcp"],
      "env": { "DBEAVER_MCP_CONNECTION_TYPES": "dev,test" }
    }
  }
}
```

Use Copilot Chat in **Agent** mode to call the tools.

### Claude Desktop / Cursor

```json
{
  "mcpServers": {
    "dbeaver": {
      "command": "npx",
      "args": ["-y", "dbeaver-postgres-mcp"]
    }
  }
}
```

Claude Desktop: `claude_desktop_config.json`. Cursor: Settings → MCP.

## Configuration

All settings are environment variables, so they work in any MCP client.

| Variable | Default | |
|---|---|---|
| `DBEAVER_WORKSPACE` | auto | Folder that contains `General`. Auto-detected for Windows, macOS, Linux, Flatpak and Snap installs. |
| `DBEAVER_PROJECTS` | all | Only these DBeaver projects, comma separated |
| `DBEAVER_MCP_CONNECTIONS` | all | Only these connections (name, id, or `project/name`) |
| `DBEAVER_MCP_EXCLUDE` | none | Hide these connections |
| `DBEAVER_MCP_CONNECTION_TYPES` | all | Only these DBeaver connection types, e.g. `dev,test` |
| `DBEAVER_MCP_ALLOW_WRITE` | `false` | `true` adds `execute_sql` |
| `DBEAVER_MCP_DEFAULT_ROWS` | `100` | Rows returned when the model does not ask for a number |
| `DBEAVER_MCP_MAX_ROWS` | `1000` | Hard limit per query |
| `DBEAVER_MCP_TIMEOUT_MS` | `30000` | `statement_timeout` for every query |
| `DBEAVER_MCP_MAX_CELL_CHARS` | `500` | Longer text/JSON values are cut |

The workspace is re-read every few seconds, so a connection you add in DBeaver is visible without restarting.

### What is taken from DBeaver

- Host, port, database (also from the JDBC URL when the connection is saved in URL mode)
- Saved user and password (`credentials-config*.json`)
- Connection type (dev / test / prod, and custom types with "confirm execute")
- The "Read-only connection" checkbox
- SSL settings: `sslmode`, root/client certificates (PEM)
- Default schema (bootstrap setting) as the search path

If a connection has no saved password, or the project uses DBeaver's "secure storage" (OS keychain), the server falls back to the normal PostgreSQL ways: `PGPASSWORD` and `~/.pgpass` (`%APPDATA%\postgresql\pgpass.conf` on Windows).

**Not supported yet:** SSH tunnels and proxies (those connections are listed as unavailable), databases other than PostgreSQL. The driver layer (`src/drivers/types.ts`) is ready for more.

## Safety

Layers, from strongest to weakest:

1. **Read-only transaction, always rolled back.** Writes, DDL, `nextval()`, data-modifying CTEs, `SELECT INTO` all fail inside PostgreSQL.
2. **Static SQL check.** One statement per call; no transaction control; blocks the few things a read-only transaction does not stop: `dblink*` (it opens a second connection), server file access (`pg_read_file`, `lo_import`...), admin functions (`pg_terminate_backend`, `set_config`...), and password tables (`pg_authid`, `pg_shadow`).
3. **Timeouts and limits.** `statement_timeout`, `lock_timeout`, row cap via a server-side cursor (big tables are never pulled into memory).
4. **Write mode is opt-in** and still refuses prod-like and DBeaver read-only connections.

What you should still do:

- **Use a database user with SELECT-only grants** for the connections you expose. That is the only protection that does not depend on this code.
- Remember that query results are sent to your AI provider. Check this is allowed for the data (personal data, client data).
- DBeaver's password file is encrypted with a key that is the same in every installation. This tool reads it the same way DBeaver does, and so can any program running as you. The server never returns passwords to the model.

## Development

```bash
npm install
npm run build
npm test                     # unit tests
npm run inspect              # MCP Inspector UI
```

Integration tests need a PostgreSQL with `test/fixture.sql` loaded:

```bash
psql -h localhost -U postgres -f test/fixture.sql
TEST_PG_HOST=localhost TEST_PG_PORT=5432 npm test
```

Publishing:

```bash
npm login
npm publish            # runs the tests first
```

## License

MIT
