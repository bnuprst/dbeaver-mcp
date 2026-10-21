# Plan: support databases other than PostgreSQL

Status: Phases 0–3 done (engine-neutral core, rename to `dbeaver-mcp`, MySQL/MariaDB, SQLite, SQL Server, Oracle, ClickHouse, the PostgreSQL-family variants and SSH tunnels). Phase 4 not started. Where a phase went differently from this proposal, it says so under "Decisions made in Phase 1/2/3" below.

## Where we are

The server is PostgreSQL-only. The PostgreSQL parts are in these places:

| Area | File | PostgreSQL-specific part |
|---|---|---|
| Driver | `src/drivers/postgres.ts` | `pg` pool, `BEGIN TRANSACTION READ ONLY`, `SET LOCAL statement_timeout`, cursor, SSL mapping |
| Catalog | `src/drivers/postgres-catalog.ts` | SQL against `pg_class`, `pg_attribute`, ... imported straight into `server.ts` |
| Tools | `src/server.ts` | uses `cat.*` queries and OIDs directly, `EXPLAIN (ANALYZE, BUFFERS)`, PG error fields (`SQLSTATE`, `hint`, `position`), `$1` placeholders in tool descriptions |
| SQL guard | `src/sql/guard.ts` | PG lexing (dollar quotes, `E''`), PG keyword list, PG-only blocked functions and tables |
| Workspace | `src/dbeaver/workspace.ts` | `parseJdbcUrl` only knows `jdbc:postgresql://` |
| CLI | `src/index.ts` | only creates `PostgresDriver`, `--check` runs `version()`, says `PGPASSWORD / .pgpass` |
| Package | `package.json` | name `dbeaver-postgres-mcp`, `pg` as a required dependency |

The `Driver` interface in `src/drivers/types.ts` was designed so more drivers could be added. It only covers running queries, though, and the catalog tools don't go through it.

## Main design rule: read-only must come from the database, not the guard

PostgreSQL is safe today because the database itself refuses writes inside a `READ ONLY` transaction. The guard only adds checks on top. Each new engine needs its own way to make the database enforce read-only. Where no such mechanism exists, we have to say so clearly:

| Engine | How the database enforces read-only | Strength | Notes |
|---|---|---|---|
| PostgreSQL (+ Timescale, Yugabyte, Cockroach) | `BEGIN TRANSACTION READ ONLY` … `ROLLBACK` | strong | as today; check that the variants accept it |
| MySQL / MariaDB | `SET SESSION transaction_read_only = 1` (`tx_read_only` on MariaDB) + `START TRANSACTION READ ONLY` … `ROLLBACK` | strong | The session setting also refuses DDL, so an implicit commit does not escape it. Verified on MySQL 8.4 and MariaDB 11.8 with the guard switched off (conformance test). `INTO OUTFILE` / `LOAD_FILE` still need the guard (and the FILE privilege). |
| SQL Server | none (`ApplicationIntent=ReadOnly` only affects routing) | weak | `BEGIN TRAN` … `ROLLBACK` undoes most DML/DDL, but not everything (e.g. `xp_cmdshell`, linked servers, `OPENROWSET`). Recommend a read-only login and say so in `--check`. |
| Oracle | `SET TRANSACTION READ ONLY` … `ROLLBACK` | medium | DDL commits implicitly, same as MySQL |
| SQLite | read-only open + SQLite authorizer (denies ATTACH, which also covers `VACUUM INTO`, writable pragmas, file functions) + defensive mode | strong | `VACUUM INTO` works on a read-only handle without the authorizer, so the authorizer is required |
| ClickHouse | `readonly=1` setting on each query | strong | applied per request over HTTP |

To make this visible, each driver reports `readOnlyEnforcement: "database" | "transaction" | "guard-only"`. `list_connections` and `--check` show it. Connections at `guard-only` get a warning, and a new setting `DBEAVER_MCP_REQUIRE_DB_READONLY=true` can hide them.

## Target architecture

### 1. Driver interface grows a dialect and a catalog

```ts
interface Driver {
  readonly name: string;                       // "postgresql", "mysql", ...
  readonly dialect: Dialect;                   // lexing + guard rules + placeholder style
  readonly readOnlyEnforcement: "database" | "transaction" | "guard-only";
  readonly capabilities: { explain: boolean; explainAnalyze: boolean; schemas: boolean };
  unsupportedReason(conn): string | undefined;
  readQuery(conn, sql, params, limits): Promise<ResultSet>;
  writeQuery(conn, sql, limits): Promise<ResultSet>;
  catalog: Catalog;                            // see below
  explain?(conn, sql, params, analyze, limits): Promise<string>;
  formatError(err: unknown): string;           // moves the PG-specific part out of server.ts
  probe(conn): Promise<{ user: string; version: string }>;   // for --check
  close(): Promise<void>;
}

interface Catalog {
  listSchemas(conn, includeSystem): Promise<SchemaInfo[]>;
  listTables(conn, opts): Promise<TableInfo[]>;
  findRelation(conn, name, schema?): Promise<RelationRef[]>;
  describe(conn, ref): Promise<TableDescription>;   // columns, constraints, referenced_by, indexes, extras
  findColumns(conn, pattern, schema?, limit): Promise<ColumnMatch[]>;
}
```

`server.ts` only works with these normalized shapes. The PostgreSQL catalog SQL stays where it is, behind `PostgresCatalog`. MySQL and SQL Server can share an `information_schema` base. Oracle uses `ALL_*` views and SQLite uses `sqlite_schema` + `pragma_*`. `RelationRef` holds an opaque key per driver: an OID for PG, `schema.name` for the others.

For engines with no schemas (SQLite, and MySQL where schema = database), `capabilities.schemas` says so. `list_schemas` then returns databases or attached DBs instead.

### 2. The guard takes a dialect

`normalizeSql` becomes a lexer that each dialect configures:

| Dialect | Extra lexing |
|---|---|
| postgres | `$tag$`, `E''` (as today) |
| mysql | `` `ident` ``, `#` comments, `\'` escapes in strings, `/*! ... */` executable comments (**treat the content as code**, not as a comment) |
| tsql | `[ident]`, `N''` |
| oracle | `q'[...]'` quoting |
| sqlite | `` ` ``, `[ ]`, `"` identifiers |

Each dialect has its own allowed read keywords (e.g. MySQL adds `DESCRIBE`, `DESC`; T-SQL has no `SHOW`), blocked functions/procedures, and blocked tables:

- mysql: `LOAD_FILE`, `SLEEP`, `BENCHMARK`, `GET_LOCK`, `INTO OUTFILE/DUMPFILE`, `mysql.user`
- tsql: `xp_*`, `sp_OA*`, `OPENROWSET`, `OPENDATASOURCE`, `OPENQUERY`, `WAITFOR`, `sys.sql_logins`
- oracle: `DBMS_*` writers, `UTL_FILE`, `UTL_HTTP`, `DBMS_LOCK.SLEEP`, `SYS.USER$`
- sqlite: `ATTACH`, `load_extension`, `PRAGMA` (writable ones; allow-list the read-only `table_info` etc.)

Every guard test runs per dialect.

### 3. Placeholders

`run_query` currently tells the model to use `$1`. Recommendation: accept the **native** placeholder style of the connection (`$1` PG, `?` MySQL/SQLite, `@p1` SQL Server, `:1` Oracle), show it in `list_connections` as `param_style`, and change the tool description to point there. Rewriting `$1` into other styles would mean changing SQL text, which we'd rather avoid.

### 4. Row limits and timeouts per driver

Every driver must stop after `maxRows + 1` rows without loading the full result:

- mysql2: `query().stream()` and destroy after N; timeout with `SET SESSION max_execution_time` (SELECT only) + client-side timeout
- mssql (tedious): `request.stream = true`, cancel after N; `requestTimeout`
- oracledb (thin mode, no Instant Client): `resultSet.getRows(N+1)`; `callTimeout`
- better-sqlite3: `stmt.iterate()` and break; `busy_timeout`, and a progress handler is not available, so fall back to a worker thread + terminate for timeouts
- @clickhouse/client: `max_result_rows` + `result_overflow_mode=break`, `max_execution_time`

### 5. Reading DBeaver connections

- Per-provider JDBC URL parsing (`jdbc:mysql://`, `jdbc:mariadb://`, `jdbc:sqlserver://host:port;databaseName=x`, `jdbc:oracle:thin:@//host:port/service` and `@host:port:SID`, `jdbc:sqlite:path`, `jdbc:clickhouse://`).
- Map DBeaver provider/driver ids to our drivers. **First get real `data-sources.json` samples for each engine**, because the ids are not obvious (for example SQLite is under the `generic` provider). Store them as test fixtures.
- Oracle: read `oracle.logon-as` (SYSDBA), service name vs SID, TNS alias (support needs `TNS_ADMIN`; can come later).
- SQL Server: `authentication` (SQL vs Windows/Kerberos/Entra). Start with SQL logins and report the others as unsupported.

### 6. Dependencies

`pg` stays a normal dependency. The other client libraries are `optionalDependencies` and are loaded with a lazy `import()` inside each driver. A missing library becomes `unsupportedReason: "install mysql2 to use MySQL connections"`, not a crash. This keeps installs small and keeps a failed `better-sqlite3` native build from breaking `npx`. (Another option for SQLite is `node:sqlite`, but that needs Node ≥ 22.13 and the package currently allows Node 20.)

### 7. Naming

The package is named `dbeaver-postgres-mcp`, but the repo folder is already `dbeaver-mcp`. Proposal: publish as `dbeaver-mcp` 0.2.0 and keep a `dbeaver-postgres-mcp` bin alias, so existing MCP client configs keep working. The server name, `APP_NAME`, log prefixes, README and the env var docs change to match.

## Phases

**Phase 0: refactor, no behavior change.** Introduce `Dialect`, `Catalog`, `formatError`, `probe` and `readOnlyEnforcement`. Move the PG code behind them, and give the guard a dialect parameter. Make `server.ts` and `index.ts` engine-neutral. Do the rename. Done means the current unit and integration tests pass unchanged and the tool outputs for PG are byte-identical.

**Phase 1: MySQL/MariaDB + SQLite.** These are the most common engines and have cheap test setups (one Docker image, plus a file). Add a shared **conformance test suite** that loads an equivalent fixture into each engine and runs the same tool-level assertions: list/describe/find, row cap, timeout, write refused in read-only mode, multi-statement refused, and blocked functions.

**Phase 2: SQL Server + Oracle.** Docker images `mcr.microsoft.com/mssql/server` and `gvenzl/oracle-free`. SQL Server ships with the `guard-only` warning. For Oracle, explain is off at first: `EXPLAIN PLAN` writes to `PLAN_TABLE`, so it fails in a read-only transaction. Look into `DBMS_XPLAN.DISPLAY_CURSOR` later.

**Phase 3: ClickHouse, the PG-family variants (Redshift, Cockroach, Yugabyte, Timescale; check `READ ONLY` and the catalog differences), and SSH tunnels.** Tunnels use `ssh2`. All drivers get them through a shared "local forward" helper that reads DBeaver's `ssh_tunnel` handler. This removes the current "SSH not supported" limitation for every engine at once.

**Phase 4 (only if there is demand): JDBC bridge** for the long tail (Snowflake, DB2, Sybase, ...), reusing DBeaver's downloaded drivers. Needs a JVM and a sidecar process, and read-only would be `guard-only`. Out of scope until phases 1–3 are done.

## Testing setup

- `test/compose.yml` with postgres, mysql, mariadb, mssql, oracle-free and clickhouse; `npm run test:integration -- --engine mysql`.
- Integration tests are skipped when the engine's env var (`MCP_TEST_MYSQL_URL`, ...) is not set, so `npm test` keeps working without Docker.
- One fixture per engine (`test/fixture.<engine>.sql`) describing the same logical schema as `test/fixture.sql`.

## Decisions made in Phase 1

- Rename done: the package is `dbeaver-mcp` 0.2.0, and `dbeaver-postgres-mcp` remains a bin alias.
- Since 0.4.0 the npm package is `dbeaver-connections-mcp`, because `dbeaver-mcp` on npm belongs to an unrelated project. The bins `dbeaver-mcp` and `dbeaver-postgres-mcp` stay, plus `dbeaver-connections-mcp` so `npx -y dbeaver-connections-mcp` finds an executable; the MCP server name stays `dbeaver-mcp`.
- Placeholders are native (`$1` on PostgreSQL, `?` elsewhere). `list_connections` shows `engine` and `param_style`.
- `mysql2` is a normal dependency (pure JS, so there's nothing to fail at install time), loaded lazily. It's pinned at 3.24.5.
- SQLite uses Node's built-in `node:sqlite` instead of `better-sqlite3`, so there's no native build. It needs Node 22.13+; on older Node, SQLite connections are listed with that reason. Queries run in a worker thread so the time limit can stop them, because node:sqlite is synchronous.
- The MySQL row cap uses `sql_select_limit` on the server, plus a client-side cap. The time limit is `max_execution_time` (MySQL, SELECT only) or `max_statement_time` (MariaDB), plus a client timer that drops the connection.
- A connection is matched to a driver by `Driver.accepts()` (DBeaver provider/driver id: `mysql` incl. driver `mariaDB`, `sqlite`/`generic`+`sqlite_jdbc`). Ids were read from DBeaver 23.1's plugin.xml.
- The guard lexer gained MySQL syntax (backslash escapes, `#` and `-- ` comments, executable `/*! */` comments, backticks) and SQLite syntax (backticks, `[ ]`). It also gained `blockedStatements` and `blockedPhrases`.

## Decisions made in Phase 2

- SQL Server uses `tedious` directly (pinned at 19.2.2, the last line that supports Node 20; `mssql` would only add a pool we do not need). It is a normal dependency, pure JS, loaded lazily. A small pool per connection keeps up to 3 idle sessions and resets each one (`sp_reset_connection`) before reuse.
- SQL Server is `guard-only`, as planned. Reads run as `SET ROWCOUNT n+1; SET XACT_ABORT ON; ...; BEGIN TRANSACTION` … `ROLLBACK`. Because T-SQL runs statements sent without `;` as one batch, the dialect gained `readOnlyBlocked`: every other statement first word (`INSERT`, `EXEC`, `INTO`, `COMMIT`, `SET`...) is refused anywhere in read-only mode, with quoted identifiers masked so `[update]` still works. `blockedWords` (with `xp_*` style prefixes) blocks procedures that need no parentheses.
- `--check` reports, for SQL Server, whether the login could write (role membership and database permissions) and warns if so.
- Oracle uses `oracledb` 7.0.1 in Thin mode as an `optionalDependency` (it has an install script). If it is missing, Oracle connections are unavailable with an install hint. Oracle is `transaction`: `SET TRANSACTION READ ONLY` refuses DML; the guard blocks DDL, PL/SQL, `WITH FUNCTION`, `AUTONOMOUS_TRANSACTION` and the risky `UTL_*` / `DBMS_*` packages. A stored function that uses an autonomous transaction cannot be detected.
- Oracle explain is **on** after all: `EXPLAIN PLAN` runs in a normal transaction that is rolled back (it only writes `PLAN_TABLE` and does not run the query); `analyze` runs the query read-only with `STATISTICS_LEVEL = ALL` and reads `DBMS_XPLAN.DISPLAY_CURSOR` (needs `SELECT_CATALOG_ROLE`), then drops the session.
- Oracle values: `NUMBER`, dates, timestamps and CLOBs are fetched as text (no precision loss, no time zone shifts); session NLS formats are ISO-like. Catalog aliases are quoted lower case, since Oracle upper-cases unquoted ones. The relation list reads `ALL_OBJECTS`, which is several times faster than `ALL_TABLES` + `ALL_VIEWS`; catalog calls get at least 15 s because the first parse of the `ALL_*` views is slow.
- DBeaver ids (read from DBeaver 23.1 plugin.xml): SQL Server is provider `sqlserver` (drivers `microsoft`, `azure`, `babelfish`, `jtds`) and the old generic provider `mssql` (Sybase drivers there are not accepted). Oracle is provider `oracle`, driver `oracle_thin`; `@dbeaver-connection-type@` (BASIC / TNS / CUSTOM), `@dbeaver-sid-service@` and `@dbeaver-tns-path@` are read from `provider-properties`. Logins other than SQL Server logins / Oracle native ones, and Oracle SYSDBA/SYSOPER, are reported as unsupported.
- `test/compose.yml` starts every engine for the conformance suite (PostgreSQL, MySQL, MariaDB, SQL Server 2022, Oracle 23ai Free).

## Decisions made in Phase 3

- **ClickHouse** uses `@clickhouse/client` 1.24.1 (HTTP, pure JS, a normal dependency loaded lazily). It is `database`: every read is sent with `readonly=1`, which refuses writes, DDL, `SETTINGS` clauses (so the limits cannot be lifted) and most table functions. Sending `readonly=1` together with the limit settings in one request works (checked on 26.3). If the user's profile is already read-only, the server refuses every setting; the driver then retries without settings and relies on the client-side row cap and timer.
- ClickHouse row cap: `max_result_rows = n+1` with `result_overflow_mode=break` stops at a block boundary (up to ~65k rows), so the driver also streams `JSONCompactEachRowWithNamesAndTypes` and stops reading after n+1 rows. Time limit: `max_execution_time` (fractional seconds work) plus an abort a little later. 64-bit integers and decimals are returned as text.
- ClickHouse placeholders are its own typed query parameters: `param_style` is `{p1:Type}`, and positional params are sent as `p1`, `p2`... (`{p1:String}`, `{p1:UInt64}`).
- ClickHouse lexing: `/* */` comments nest (checked), `$tag$` heredocs, backslash escapes, `#` comments, backticks. The guard blocks table functions/functions that leave the server (`url`, `s3`, `remote*`, `mysql`, `postgresql`, `file`, `executable`...) even though `readonly=1` already refuses most of them, plus `SET`/`USE`/`SYSTEM`/`KILL` and `system.named_collections`.
- ClickHouse catalog: `system.databases`/`tables`/`columns`. There are no foreign or unique keys; `describe_table` shows the primary key as a constraint, sorting/partition/sampling keys as table info, and `CHECK`/`ASSUME` constraints and data skipping indexes parsed from `create_table_query` (`system.data_skipping_indices` needs a grant a normal user lacks). `explain` is `EXPLAIN indexes = 1`; `analyze` adds the server's statistics from running the query with `FORMAT Null`. Writes have no transaction and ClickHouse reports no affected-row count for `UPDATE`/`DELETE`; `execute_sql` waits for mutations (`mutations_sync=2`).
- ClickHouse in DBeaver: provider `clickhouse`, drivers `com_clickhouse` and `yandex_clickhouse` (legacy), default port 8123. Connections on the native port 9000/9440 are unavailable with a hint.
- **PostgreSQL family**: in DBeaver 23.1 TimescaleDB, CockroachDB, YugabyteDB, Redshift, Greenplum, Yellowbrick and EDB are *drivers* of the `postgresql` provider (`postgres-<x>-jdbc`), Greenplum also its own provider. They all go to `PostgresDriver` (no subclass): the server behind a connection is detected from `version()` on first use, which also catches a CockroachDB cluster opened with the plain PostgreSQL driver.
  - TimescaleDB 2.30 (PG 17) and YugabyteDB 2025.2 (PG 15) behave like PostgreSQL; the only change is hiding Timescale's `_timescaledb_*` / `timescaledb_*` schemas.
  - CockroachDB 25.4 accepts `BEGIN TRANSACTION READ ONLY`, `SET LOCAL statement_timeout`/`lock_timeout`, `set_config(..., true)` and pg-cursor's partial portal reads; read-only is enforced (the DB-level conformance test passes). Its emulated `pg_catalog` has `relispartition` NULL and no `pg_total_relation_size`, and `crdb_internal`/`pg_extension` are system schemas; the catalog SQL is rewritten for that. `EXPLAIN` has no PostgreSQL options, so it is `EXPLAIN` / `EXPLAIN ANALYZE`. The fixture needs explicit ids (CockroachDB's serial is not 1, 2, 3) and no PG partitions.
  - Redshift (no container, **untested**): documented to accept `BEGIN READ ONLY`; it has no `lock_timeout` (skipped) and a PostgreSQL 8.0 catalog, so the catalog SQL drops partitions, identity/generated columns, array parameters and relation sizes, and `EXPLAIN ANALYZE` is refused with a message.
  - Google Cloud SQL connector connections (`postgres-gcloud-jdbc`, host = instance name) are unavailable with a hint.
- **SSH tunnels**: `src/net/ssh.ts`, `ssh2` 1.17.0 as an `optionalDependency` (it has an install script for an optional native addon; without it the pure JS code is used). Each driver owns an `SshTunnels`; `route(conn)` returns the connection with host/port pointing at a local `127.0.0.1` listener forwarded through the SSH server(s), plus the real host name for TLS checks (pg `servername`, tedious `serverName`, an https agent for ClickHouse; mysql2 cannot check the name through a tunnel). The SSH connection is opened when the first pool is created (and a test channel is opened, so SSH errors are reported as such), and reopened on demand if it drops. `networkUnsupportedReason()` replaces the per-driver "SSH not supported" checks; proxies remain unsupported.
- DBeaver's SSH settings (read from DBeaver 23.1's `SSHImplementationAbstract` and `DataSourceSerializerModern`): handler `ssh_tunnel` with properties `host`, `port`, `authType` (`PASSWORD`, `PUBLIC_KEY`, `AGENT`), `keyPath`, `remoteHost`/`remotePort`, `sshConnectTimeout`, `bypassHostVerification`, and `jumpServer1.*` (`enabled`, `host`, `port`, `name`, `authType`, `keyPath`). The handler's user and password (the key passphrase for `PUBLIC_KEY`) and its secure properties (`keyValue`, `jumpServer1.password`) are in `credentials-config.json` under `<connection id>` → `network/ssh_tunnel`. Network profiles are `network-profiles` in `data-sources.json`, referenced by the connection's `config-profile`; their secrets are under `profile:<id>` → `network/<handler>/profile/<name>`.
- Host keys: checked against `~/.ssh/known_hosts` (plain, hashed, wildcard and negated entries, `@revoked`). A listed host with another key is refused, and a matching `@revoked` entry wins wherever it is in the file; an unlisted host is refused unless `DBEAVER_MCP_SSH_ACCEPT_UNKNOWN_HOSTS=true`, since DBeaver would ask the user and we cannot. `bypassHostVerification` skips the check.
- Testing: `test/compose.yml` adds ClickHouse 26.3, TimescaleDB, CockroachDB, YugabyteDB and an Alpine OpenSSH server. With `TEST_SSH` the conformance suite runs every compose engine a second time through the tunnel (19 configurations, 190 checks). `src/ssh.test.ts` covers password/key/jump-server/known_hosts against in-process ssh2 servers without Docker.
- Through the compose OpenSSH server each round trip takes ~45 ms (vs ~1 ms direct and ~1.5 ms through an ssh2 server): OpenSSH's sshd does not disable Nagle on forwarded connections. Not something the client can change; reads still work, just slower (a read is about six round trips on PostgreSQL). Batching `BEGIN`/`SET LOCAL` into one round trip would help on any slow link.

## Open questions

1. ~~Rename~~ done. 2. ~~Placeholders~~ native. 3. ~~Phase 1 order~~ MySQL/MariaDB + SQLite.
4. ~~Hide `guard-only` engines by default?~~ No: they are listed with `read_only_enforcement: "guard-only"` and a warning, and `DBEAVER_MCP_REQUIRE_DB_READONLY=true` makes them unavailable.
