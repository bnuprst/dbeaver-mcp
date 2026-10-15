# dbeaver-mcp

An MCP server that lets AI assistants (Claude Code, Claude Desktop, GitHub Copilot in VS Code, Cursor...) explore your databases **through the connections you already have in DBeaver**. No second place to keep hosts and passwords.

Supported engines: **PostgreSQL**, **MySQL**, **MariaDB** and **SQLite**. Other DBeaver connections are listed but marked as unavailable.

**Read-only by default, enforced by the database itself:**

| Engine | How writes are refused |
|---|---|
| PostgreSQL | Every query runs in `BEGIN TRANSACTION READ ONLY` and is always rolled back |
| MySQL, MariaDB | Read-only session and `START TRANSACTION READ ONLY`, always rolled back. The session setting also refuses DDL, which would otherwise commit implicitly. |
| SQLite | The file is opened read-only, and an authorizer inside SQLite denies `ATTACH`, `VACUUM INTO`, writable pragmas and file functions |

Works with DBeaver Community Edition. DBeaver does not need to be running.

> Formerly published as `dbeaver-postgres-mcp`. The `dbeaver-postgres-mcp` command still works as an alias of `dbeaver-mcp`.

## What the assistant can do

| Tool | What it does |
|---|---|
| `list_connections` | Your DBeaver connections: name, engine, placeholder style, type (dev/test/prod), host, database, user. Never passwords. |
| `list_schemas` | Schemas with table counts and comments (MySQL: databases; SQLite: `main`) |
| `list_tables` | Tables and views with estimated row counts and comments. PostgreSQL partitions are folded into their parent. Filter by name or comment. |
| `describe_table` | Columns (type, nullable, default, comment), primary/unique/foreign/check constraints, tables that reference it, indexes, size, view definition |
| `find_columns` | Which tables have a column like `policy_id` |
| `run_query` | One read statement (`SELECT`, `WITH`, `VALUES`, plus `SHOW`/`TABLE` on PostgreSQL and `SHOW`/`DESCRIBE`/`TABLE` on MySQL), with parameters, row limit and shortened long values. Placeholders follow the engine: `$1` on PostgreSQL, `?` on MySQL, MariaDB and SQLite. |
| `explain_query` | Query plan; `analyze: true` runs it (still read-only) for real timings. SQLite has no timings and shows the plan only. |
| `execute_sql` | **Only when `DBEAVER_MCP_ALLOW_WRITE=true`**, and never on prod or read-only connections |

## Install and connect

Requires Node.js 20+. SQLite connections need Node.js 22.13+ (they use Node's built-in `node:sqlite`, so nothing native is installed).

Check first what it sees and whether it can log in:

```bash
npx -y dbeaver-mcp --check
```

```
workspace: C:\Users\you\AppData\Roaming\DBeaverData\workspace6
- Local Insurance [dev] localhost:5432/insurance user=qa, password saved
    OK: connected as qa, PostgreSQL 16.4
- Shop [dev] localhost:3306/shop user=app, password saved
    OK: connected as app@%, MySQL 8.4.6
- Local cache [dev] C:\data\cache.db
    OK: SQLite 3.51.2
- Analytics [prod] warehouse:1521/dwh user=bi, password saved
    NOT USABLE: oracle is not supported yet (supported: postgresql, mysql, sqlite)
mode: read-only
```

### Claude Code

```bash
claude mcp add dbeaver -- npx -y dbeaver-mcp
```

On Windows: `claude mcp add dbeaver -- cmd /c npx -y dbeaver-mcp`

Limit it to some connections:

```bash
claude mcp add dbeaver -e DBEAVER_MCP_CONNECTION_TYPES=dev,test -- npx -y dbeaver-mcp
```

### GitHub Copilot in VS Code

`.vscode/mcp.json` in your project (or the user-level MCP config):

```json
{
  "servers": {
    "dbeaver": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "dbeaver-mcp"],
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
      "args": ["-y", "dbeaver-mcp"]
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
| `DBEAVER_MCP_TIMEOUT_MS` | `30000` | Time limit for every query (`statement_timeout`, `max_execution_time` / `max_statement_time`; SQLite queries are stopped from outside) |
| `DBEAVER_MCP_MAX_CELL_CHARS` | `500` | Longer text/JSON values are cut |

The workspace is re-read every few seconds, so a connection you add in DBeaver is visible without restarting.

### What is taken from DBeaver

- Host, port, database or SQLite file (also from the JDBC URL when the connection is saved in URL mode)
- Saved user and password (`credentials-config*.json`)
- Connection type (dev / test / prod, and custom types with "confirm execute")
- The "Read-only connection" checkbox
- SSL settings with root/client certificates (PEM): PostgreSQL `sslmode`; MySQL `sslMode` / `useSSL` / `verifyServerCertificate` (like Connector/J, TLS is tried first by default)
- Default schema (bootstrap setting): the search path on PostgreSQL, the default database on MySQL

If a PostgreSQL connection has no saved password, or the project uses DBeaver's "secure storage" (OS keychain), the server falls back to the normal PostgreSQL ways: `PGPASSWORD` and `~/.pgpass` (`%APPDATA%\postgresql\pgpass.conf` on Windows). MySQL connections without a saved password log in without one.

**Not supported yet:** SSH tunnels and proxies (those connections are listed as unavailable), and engines other than the four above. See [docs/multi-db-plan.md](docs/multi-db-plan.md) for what comes next; a new engine is one class implementing `Driver` in `src/drivers/types.ts`.

## Safety

Layers, from strongest to weakest:

1. **Read-only in the database, always rolled back** (see the table at the top). Writes, DDL, data-modifying CTEs, `SELECT INTO` all fail inside the engine. The test suite checks this per engine with the SQL check switched off.
2. **Static SQL check**, per dialect. It understands each engine's quoting and comments, including MySQL's `/*! ... */` comments, which the server executes. It allows one statement per call and no transaction control, and it blocks the few things a read-only transaction does not stop:
   - PostgreSQL: `dblink*` (opens a second connection), server files (`pg_read_file`, `lo_import`...), admin functions (`pg_terminate_backend`, `set_config`...), password tables (`pg_authid`, `pg_shadow`)
   - MySQL / MariaDB: `INTO OUTFILE` / `DUMPFILE`, `LOAD DATA`, `LOAD_FILE()`, `SLEEP()` / `BENCHMARK()` / locks, `SET` / `USE` (session state of pooled connections), `KILL`, `mysql.user`
   - SQLite: `ATTACH`, `VACUUM`, `load_extension()` and file functions (SQLite's authorizer also denies them)
3. **Timeouts and limits.** Every query has a time limit and lock timeouts. Row caps stop on the server side: a cursor on PostgreSQL, `sql_select_limit` on MySQL, and stepping the statement on SQLite. Big tables are never pulled into memory.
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

`npm test` always runs the unit tests and the SQLite conformance tests, which build their own database file. Tests for the other engines run when that database is available and loaded with the matching fixture:

```bash
podman run -d --name pg -e POSTGRES_PASSWORD=pw -p 55432:5432 postgres:16
podman run -d --name my -e MYSQL_ROOT_PASSWORD=pw -p 53306:3306 mysql:8.4
podman run -d --name maria -e MARIADB_ROOT_PASSWORD=pw -p 53307:3306 mariadb:11
podman exec -i pg psql -U postgres < test/fixture.sql
podman exec -i my mysql -uroot -ppw < test/fixture.mysql.sql
podman exec -i maria mariadb -uroot -ppw < test/fixture.mysql.sql
TEST_PG_HOST=localhost TEST_PG_PORT=55432 TEST_MYSQL=localhost:53306 TEST_MARIADB=localhost:53307 npm test
```

(`docker` works the same as `podman`.) `src/conformance.test.ts` runs the same checks against every engine; `src/integration.test.ts` has the PostgreSQL-specific ones.

Publishing:

```bash
npm login
npm publish            # runs the tests first
```

## License

MIT
