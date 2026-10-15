import type { DbeaverConnection } from "../dbeaver/workspace.js";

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

/**
 * One implementation per database family. Only PostgreSQL exists today;
 * another driver (for example a JDBC bridge that reuses DBeaver's own
 * drivers) can be added by implementing this and registering it in
 * drivers/index.ts.
 */
export interface Driver {
  readonly name: string;
  /** Returns undefined when the connection can be used, otherwise the reason it cannot. */
  unsupportedReason(conn: DbeaverConnection): string | undefined;
  /** Runs one statement in a read-only transaction that is always rolled back. */
  readQuery(conn: DbeaverConnection, sql: string, params: unknown[], limits: QueryLimits): Promise<ResultSet>;
  /** Runs one statement in a normal transaction and commits it. */
  writeQuery(conn: DbeaverConnection, sql: string, limits: QueryLimits): Promise<ResultSet>;
  close(): Promise<void>;
}
