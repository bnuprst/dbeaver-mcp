import type { DbeaverConnection } from "../dbeaver/workspace.js";
import type { Dialect } from "../sql/dialect.js";

export interface Column {
  name: string;
  type: string;
}

export interface ResultSet {
  columns: Column[];
  rows: unknown[][];
  /** More rows existed than were returned. */
  truncated: boolean;
  /** Command tag from the server, e.g. "SELECT 10", "UPDATE 3". */
  command?: string;
  /** Rows affected, for writes. */
  rowsAffected?: number;
  durationMs: number;
}

export interface QueryLimits {
  maxRows: number;
  timeoutMs: number;
}

/** One catalog row as returned to the model. Keys are the field names the model sees. */
export type Row = Record<string, unknown>;

/** A table or view found by name. `key` is whatever the driver needs to describe it later (an OID, a qualified name...). */
export interface RelationRef {
  schema: string;
  name: string;
  key: string;
}

export interface TableDescription {
  /** Kind, comment, size, view definition... spread into the top level of describe_table's result. */
  info: Row;
  columns: Row[];
  constraints: Row[];
  referencedBy: Row[];
  indexes: Row[];
}

export interface ListTablesOptions {
  schema?: string;
  /** Name or comment filter as the user typed it ('policy', 'pol*', '%x%'). */
  filter?: string;
  includeViews: boolean;
  limit: number;
}

/**
 * Schema exploration for one database family. Results are already shaped for
 * the model; the server only adds paging notes around them.
 */
export interface Catalog {
  listSchemas(conn: DbeaverConnection, limits: QueryLimits, includeSystem: boolean): Promise<Row[]>;
  listTables(conn: DbeaverConnection, limits: QueryLimits, opts: ListTablesOptions): Promise<Row[]>;
  /** Exact name matches first, then case-insensitive ones. */
  findRelations(conn: DbeaverConnection, limits: QueryLimits, name: string, schema?: string): Promise<RelationRef[]>;
  describe(conn: DbeaverConnection, limits: QueryLimits, ref: RelationRef): Promise<TableDescription>;
  findColumns(conn: DbeaverConnection, limits: QueryLimits, pattern: string, schema: string | undefined, limit: number): Promise<Row[]>;
}

/**
 * How strongly the database itself refuses writes in read-only mode:
 * - "database": a read-only session/transaction the engine enforces for every statement;
 * - "transaction": a read-only transaction that some statements (DDL) can still escape;
 * - "guard-only": nothing on the database side, only the SQL guard and a rollback.
 */
export type ReadOnlyEnforcement = "database" | "transaction" | "guard-only";

/**
 * One implementation per database family, registered in drivers/index.ts.
 */
export interface Driver {
  readonly name: string;
  readonly dialect: Dialect;
  readonly readOnlyEnforcement: ReadOnlyEnforcement;
  /** Port used when the DBeaver connection does not set one. */
  readonly defaultPort?: number;
  /** What happens when DBeaver has no saved password, for --check. */
  readonly missingPasswordHint: string;
  readonly catalog: Catalog;
  /** True when this driver is the one for the connection's DBeaver provider/driver. */
  accepts(conn: DbeaverConnection): boolean;
  /** For an accepted connection: undefined when it can be used, otherwise the reason it cannot. */
  unsupportedReason(conn: DbeaverConnection): string | undefined;
  /** Runs one statement in a read-only transaction that is always rolled back. */
  readQuery(conn: DbeaverConnection, sql: string, params: unknown[], limits: QueryLimits): Promise<ResultSet>;
  /** Runs one statement in a normal transaction and commits it. */
  writeQuery(conn: DbeaverConnection, sql: string, limits: QueryLimits): Promise<ResultSet>;
  /** Execution plan as text. Undefined when the engine has no safe way to get one. */
  explain?(conn: DbeaverConnection, sql: string, params: unknown[], analyze: boolean, timeoutMs: number): Promise<string>;
  /** Turns a database error into a message for the model, with the engine's useful extra fields. */
  formatError(err: unknown): string;
  /**
   * Logs in and reports who we are (when the engine has users) and what the server is, for --check.
   * warning: something the user should fix, e.g. a login that can write on a guard-only engine.
   */
  probe(conn: DbeaverConnection, timeoutMs: number): Promise<{ user?: string; version: string; warning?: string }>;
  close(): Promise<void>;
}
